import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  encodeStereoWav,
  SeparationCancelledError,
  type SeparatedStemId,
} from './audioSeparator';
import {
  computeLeakageMatrix6x6FromReferences,
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
  computeStereoCorrelation,
  evaluateStemIsolation,
} from './separationMetrics';
import { runSeparationAdapter } from './separationAdapter';
import {
  createSeparationRunTracker,
  DEFAULT_SEPARATION_SCOPE,
  PREVIEW_WINDOW_SEC,
  selectSeparationRange,
} from './separationScope';
import {
  TARGET_STEM_IDS,
  type StereoAudioBufferData,
} from './separationTypes';
import { executeSeparatorRequest } from '../workers/separator.worker';

function readWavHeader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (off: number, len: number) =>
    String.fromCharCode(...bytes.slice(off, off + len));
  return {
    riff: str(0, 4),
    wave: str(8, 4),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bitDepth: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
  };
}

function assertAllFinite(arr: Float32Array, label: string) {
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) {
      assert.fail(`${label} contains non-finite sample at index ${i}: ${arr[i]}`);
    }
  }
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  if (s === 0) s = 1234567;
  return () => {
    s = (Math.imul(s, 16807) % 2147483647) >>> 0;
    return (s / 2147483647) * 2 - 1;
  };
}

function emptyStereo(n: number, sr: number): StereoAudioBufferData {
  return { left: new Float32Array(n), right: new Float32Array(n), sampleRate: sr };
}

function sumStereo(parts: StereoAudioBufferData[], sr: number): StereoAudioBufferData {
  const n = parts[0].left.length;
  const out = emptyStereo(n, sr);
  for (const p of parts) {
    for (let i = 0; i < n; i++) {
      out.left[i] += p.left[i];
      out.right[i] += p.right[i];
    }
  }
  return out;
}

function makeKick(n: number, sr: number, bpm = 155, amp = 0.56): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    if (bp < 0.16) {
      const f = 52 + 220 * Math.exp(-bp * 58);
      const body = amp * Math.exp(-bp * 20) * Math.sin(2 * Math.PI * f * bp);
      const click = bp < 0.014 ? amp * 0.42 * Math.exp(-bp * 260) * Math.sin(2 * Math.PI * 1950 * bp) : 0;
      out.left[i] = body + click;
      out.right[i] = body + click;
    }
  }
  return out;
}

function makeRumble(n: number, sr: number, bpm = 155, amp = 0.28): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(9911);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    const sc = Math.min(1, Math.max(0.06, 1 - Math.exp(-bp / 0.075)));
    lp += 0.018 * (rng() - lp);
    const tone = 0.72 * Math.sin(2 * Math.PI * 58 * t) + 0.28 * Math.sin(2 * Math.PI * 116 * t);
    const v = amp * sc * (0.75 * tone + 0.45 * lp);
    out.left[i] = v;
    out.right[i] = v * 0.96;
  }
  return out;
}

function makeLowPercussion(n: number, sr: number, bpm = 155, amp = 0.30): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tp = (t + beatSec * 0.75) % (beatSec * 2);
    if (tp < 0.14) {
      const v = amp * Math.exp(-tp * 26) * Math.sin(2 * Math.PI * 128 * tp);
      out.left[i] = v * 0.82;
      out.right[i] = v;
    }
  }
  return out;
}

function makeOpenHats(n: number, sr: number, bpm = 155, amp = 0.22): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(3344);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const hp = (t + beatSec * 0.5) % beatSec;
    const raw = rng();
    const hpNoise = raw - prev;
    prev = raw;
    if (hp < 0.045) {
      const env = Math.exp(-hp * 85);
      out.left[i] = amp * hpNoise * env * 0.9;
      out.right[i] = amp * hpNoise * env;
    }
  }
  return out;
}

function makeSynthLead(n: number, sr: number, baseHz = 110, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    out.left[i] =
      amp *
      (0.5 * Math.sin(2 * Math.PI * baseHz * t) +
        0.28 * Math.sin(2 * Math.PI * baseHz * 2 * t) +
        0.16 * Math.sin(2 * Math.PI * baseHz * 3 * t));
    out.right[i] =
      amp *
      (0.5 * Math.sin(2 * Math.PI * (baseHz + 0.5) * t) +
        0.28 * Math.sin(2 * Math.PI * (baseHz * 2 - 0.6) * t) +
        0.16 * Math.sin(2 * Math.PI * (baseHz * 3 + 0.8) * t));
  }
  return out;
}

function makeVocal(n: number, sr: number, amp = 0.28): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syll = 0.45 + 0.55 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t));
    const f0 = 260 + 6 * Math.sin(2 * Math.PI * 5.2 * t);
    const l =
      0.55 * Math.sin(2 * Math.PI * f0 * t) +
      0.42 * Math.sin(2 * Math.PI * f0 * 2.5 * t) +
      0.24 * Math.sin(2 * Math.PI * f0 * 4 * t);
    out.left[i] = amp * syll * l;
    out.right[i] = amp * syll * l;
  }
  return out;
}

function makeFxRiser(n: number, sr: number, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(5511);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < n; i++) {
    const frac = i / Math.max(1, n - 1);
    const gain = 0.15 + 0.85 * frac;
    const alpha = 0.04 + 0.65 * frac * frac;
    lpL += alpha * (rng() - lpL);
    lpR += alpha * (rng() - lpR);
    out.left[i] = amp * gain * lpL;
    out.right[i] = amp * gain * lpR;
  }
  return out;
}

function makeLongReverbAtmosphere(n: number, sr: number, amp = 0.20): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(8822);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const swell = 0.55 + 0.45 * Math.sin(2 * Math.PI * 0.25 * t);
    lpL += 0.26 * (rng() - lpL);
    lpR += 0.26 * (rng() - lpR);
    out.left[i] = amp * swell * lpL;
    out.right[i] = amp * swell * (lpR - 0.4 * lpL);
  }
  return out;
}

function makeSyntheticTrack(durationSec: number, sampleRate: number, peakCenterSec?: number) {
  const n = Math.round(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const peakStart = peakCenterSec !== undefined ? Math.max(0, Math.round((peakCenterSec - 15) * sampleRate)) : -1;
  const peakEnd = peakCenterSec !== undefined ? Math.min(n, Math.round((peakCenterSec + 15) * sampleRate)) : -1;

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = i >= peakStart && i < peakEnd ? 0.85 : 0.12;
    const bass = Math.sin(2 * Math.PI * 60 * t);
    const leadL = Math.sin(2 * Math.PI * 330 * t);
    const leadR = Math.sin(2 * Math.PI * 331.5 * t);
    left[i] = env * (0.6 * bass + 0.4 * leadL);
    right[i] = env * (0.6 * bass + 0.4 * leadR);
  }
  return { left, right, sampleRate };
}

test('Cycle 4 Ziel 1: Full Track is default scope with zero truncation across 30s, 60s, 3m, 6m, and 10m', () => {
  assert.equal(DEFAULT_SEPARATION_SCOPE, 'full');
  assert.equal(PREVIEW_WINDOW_SEC, 30);

  const durationsSec = [30, 60, 180, 360, 600];

  // Verify range selection at standard studio sample rates (44.1 kHz & 48 kHz)
  for (const sr of [44100, 48000]) {
    for (const dur of durationsSec) {
      const totalFrames = dur * sr;

      // Default omitted scope -> MUST be Full Track without truncation
      const defRange = selectSeparationRange(null, totalFrames, sr);
      assert.equal(defRange.scope, 'full');
      assert.equal(defRange.wasSliced, false);
      assert.equal(defRange.sliceStartFrame, 0);
      assert.equal(defRange.sliceLengthFrames, totalFrames);
      assert.equal(defRange.originalDurationSec, dur);
      assert.equal(defRange.processedDurationSec, dur);

      // Explicit full scope -> MUST match identical full length
      const fullRange = selectSeparationRange(null, totalFrames, sr, 'full');
      assert.equal(fullRange.wasSliced, false);
      assert.equal(fullRange.sliceLengthFrames, totalFrames);
      assert.equal(fullRange.processedDurationSec, dur);

      // Explicit preview30 scope -> slices ONLY when strictly longer than 30s
      const previewRange = selectSeparationRange(null, totalFrames, sr, 'preview30');
      assert.equal(previewRange.scope, 'preview30');
      assert.equal(previewRange.originalDurationSec, dur);
      if (dur <= 30) {
        assert.equal(previewRange.wasSliced, false);
        assert.equal(previewRange.sliceLengthFrames, totalFrames);
        assert.equal(previewRange.processedDurationSec, dur);
      } else {
        assert.equal(previewRange.wasSliced, true);
        assert.equal(previewRange.sliceLengthFrames, 30 * sr);
        assert.equal(previewRange.processedDurationSec, 30);
        assert.ok(previewRange.sliceStartFrame + previewRange.sliceLengthFrames <= totalFrames);
      }
    }
  }

  // Verify preview30 peak finder locates the loudest 30s section on a 3-minute buffer with NaN safety
  const peakSr = 2000;
  const peakTrack = makeSyntheticTrack(180, peakSr, 125);
  peakTrack.left[100] = Number.NaN;
  peakTrack.left[200] = Number.POSITIVE_INFINITY;
  const peakPreview = selectSeparationRange(peakTrack.left, peakTrack.left.length, peakSr, 'preview30');
  assert.equal(peakPreview.wasSliced, true);
  assert.equal(peakPreview.processedDurationSec, 30);
  assert.equal(peakPreview.originalDurationSec, 180);
  assert.ok(
    peakPreview.sliceStartSec >= 100 && peakPreview.sliceStartSec <= 120,
    `Expected peak preview window around drop (110s), got ${peakPreview.sliceStartSec}s`
  );
});

test('Cycle 4 Ziel 1 & 4: End-to-end separation & WAV export preserve exact full length for 30s, 60s, 3m, 6m, 10m and explicit preview30', () => {
  // Use valid 2000 Hz PCM buffers so all 5 real durations (up to 10 min = 600s) run end-to-end quickly
  const sr = 2000;
  const durationsSec = [30, 60, 180, 360, 600];

  for (const dur of durationsSec) {
    const track = makeSyntheticTrack(dur, sr, Math.min(dur - 15, dur * 0.6));
    const fullRange = selectSeparationRange(track.left, track.left.length, sr); // default = full
    assert.equal(fullRange.scope, 'full');
    assert.equal(fullRange.wasSliced, false);

    const sliceL = track.left.slice(fullRange.sliceStartFrame, fullRange.sliceStartFrame + fullRange.sliceLengthFrames);
    const sliceR = track.right.slice(fullRange.sliceStartFrame, fullRange.sliceStartFrame + fullRange.sliceLengthFrames);

    const { message } = executeSeparatorRequest({
      left: sliceL,
      right: sliceR,
      sampleRate: sr,
      options: { preset: 'hard-techno' },
    });

    assert.equal(message.engineMode, 'legacy-dsp');
    assert.equal(message.stems.length, 6);
    assert.equal(message.metrics.sampleRate, sr);
    assert.equal(message.metrics.durationSec, dur);

    for (const stem of message.stems) {
      assert.equal(stem.left.length, dur * sr, `${dur}s ${stem.id} left length mismatch`);
      assert.equal(stem.right.length, dur * sr, `${dur}s ${stem.id} right length mismatch`);
    }

    // Export WAV for kick stem and confirm exact full-duration PCM payload bytes (24-bit stereo)
    const wavBytes = encodeStereoWav(message.stems[0].left, message.stems[0].right, sr, 24);
    const hdr = readWavHeader(wavBytes);
    assert.equal(hdr.sampleRate, sr);
    assert.equal(hdr.channels, 2);
    assert.equal(hdr.bitDepth, 24);
    assert.equal(hdr.dataBytes, dur * sr * 2 * 3);
  }

  // Verify explicit preview30 on a 3-minute track processes ONLY 30s and exports 30s WAV
  const track3m = makeSyntheticTrack(180, sr, 110);
  const prevRange = selectSeparationRange(track3m.left, track3m.left.length, sr, 'preview30');
  assert.equal(prevRange.wasSliced, true);
  assert.equal(prevRange.processedDurationSec, 30);
  const pL = track3m.left.slice(prevRange.sliceStartFrame, prevRange.sliceStartFrame + prevRange.sliceLengthFrames);
  const pR = track3m.right.slice(prevRange.sliceStartFrame, prevRange.sliceStartFrame + prevRange.sliceLengthFrames);
  const { message: prevMsg } = executeSeparatorRequest({
    left: pL,
    right: pR,
    sampleRate: sr,
    options: { preset: 'hard-techno' },
  });
  assert.equal(prevMsg.metrics.durationSec, 30);
  for (const s of prevMsg.stems) {
    assert.equal(s.left.length, 30 * sr);
    assert.equal(s.right.length, 30 * sr);
  }
  const prevWav = encodeStereoWav(prevMsg.stems[0].left, prevMsg.stems[0].right, sr, 16);
  assert.equal(readWavHeader(prevWav).dataBytes, 30 * sr * 2 * 2);
});

test('Cycle 4 Ziel 4: Sample-rate preservation (44.1 / 48 / 96 kHz), NaN/Infinity safety, and Cancel + Restart lifecycle', () => {
  // 1. Sample rate preservation across 44.1 kHz, 48 kHz, 96 kHz
  for (const sr of [44100, 48000, 96000]) {
    const dur = 0.5;
    const mix = makeSyntheticTrack(dur, sr);
    for (const mode of ['legacy-dsp', 'dsp-refined'] as const) {
      const res = runSeparationAdapter(mix.left, mix.right, sr, { mode, preset: 'hard-techno' });
      assert.equal(res.metrics.sampleRate, sr);
      assert.equal(res.stems.length, 6);
      for (const s of res.stems) {
        assert.equal(s.left.length, mix.left.length);
        assert.equal(s.right.length, mix.right.length);
      }
      assert.equal(res.residual.left.length, mix.left.length);
      assert.equal(res.residual.right.length, mix.right.length);
    }
  }

  // 2. NaN and +/-Infinity never crash or contaminate outputs in either engine
  const badSr = 48000;
  const badMix = makeSyntheticTrack(0.5, badSr);
  badMix.left[0] = Number.NaN;
  badMix.left[512] = Number.POSITIVE_INFINITY;
  badMix.right[1024] = Number.NEGATIVE_INFINITY;
  badMix.right[badMix.right.length - 1] = Number.NaN;

  for (const mode of ['legacy-dsp', 'dsp-refined'] as const) {
    const res = runSeparationAdapter(badMix.left, badMix.right, badSr, { mode, preset: 'hard-techno' });
    assert.equal(res.stems.length, 6);
    assert.ok(Number.isFinite(res.metrics.reconstructionResidualDb));
    for (const s of res.stems) {
      assertAllFinite(s.left, `${mode}:${s.id}:L`);
      assertAllFinite(s.right, `${mode}:${s.id}:R`);
      assert.ok(Number.isFinite(s.rmsDbfs));
      assert.ok(Number.isFinite(s.peakDbfs));
    }
    assertAllFinite(res.residual.left, `${mode}:residual:L`);
    assertAllFinite(res.residual.right, `${mode}:residual:R`);
  }

  // 3. Cancellation tracker prevents async decode/worker race on cancel + immediate restart
  const tracker = createSeparationRunTracker();
  const run1 = tracker.startRun();
  assert.equal(tracker.isCurrent(run1), true);
  tracker.cancelActiveRun();
  assert.equal(tracker.isCurrent(run1), false);
  assert.equal(tracker.getActiveRunId(), null);
  const run2 = tracker.startRun();
  assert.equal(tracker.isCurrent(run1), false);
  assert.equal(tracker.isCurrent(run2), true);

  // 4. Mid-run worker execution cancellation followed by clean restart for BOTH engines
  const cancelMix = makeSyntheticTrack(1.0, 48000);
  for (const engineMode of ['legacy-dsp', 'dsp-refined'] as const) {
    let calls = 0;
    assert.throws(
      () =>
        executeSeparatorRequest(
          {
            left: cancelMix.left,
            right: cancelMix.right,
            sampleRate: 48000,
            engineMode,
            options: { preset: 'hard-techno' },
          },
          undefined,
          () => {
            calls += 1;
            return calls >= 2;
          }
        ),
      (err: unknown) => err instanceof SeparationCancelledError
    );

    // Immediate restart after cancel must succeed cleanly with full consistent output
    const { message } = executeSeparatorRequest({
      left: cancelMix.left,
      right: cancelMix.right,
      sampleRate: 48000,
      engineMode,
      options: { preset: 'hard-techno' },
    });
    assert.equal(message.type, 'done');
    assert.equal(message.engineMode, engineMode);
    assert.equal(message.stems.length, 6);
    for (const s of message.stems) {
      assert.equal(s.left.length, cancelMix.left.length);
      assert.equal(s.right.length, cancelMix.right.length);
    }
  }
});

test('Cycle 4 Ziel 2 & 3: Objective Legacy DSP vs Refined DSP comparison report (identical inputs & parameters)', () => {
  const sr = 48000;
  const n = sr * 4;
  const z = () => emptyStereo(n, sr);

  const scenarios: Array<{
    name: string;
    refs: Record<SeparatedStemId, StereoAudioBufferData>;
    active: SeparatedStemId[];
  }> = [
    {
      name: '1. Kick vs Rumble',
      refs: { kick: makeKick(n, sr), bass: makeRumble(n, sr), drums: z(), vocals: z(), synths: z(), ambience: z() },
      active: ['kick', 'bass'],
    },
    {
      name: '2. Kick vs Synth',
      refs: { kick: makeKick(n, sr), bass: z(), drums: z(), vocals: z(), synths: makeSynthLead(n, sr, 110), ambience: z() },
      active: ['kick', 'synths'],
    },
    {
      name: '3. Bass vs Percussion',
      refs: { kick: z(), bass: makeRumble(n, sr), drums: makeLowPercussion(n, sr), vocals: z(), synths: z(), ambience: z() },
      active: ['bass', 'drums'],
    },
    {
      name: '4. Vocal vs Synth',
      refs: { kick: z(), bass: z(), drums: z(), vocals: makeVocal(n, sr, 0.28), synths: makeSynthLead(n, sr, 523.25, 0.24), ambience: z() },
      active: ['vocals', 'synths'],
    },
    {
      name: '5. FX vs Drums',
      refs: { kick: z(), bass: z(), drums: makeOpenHats(n, sr), vocals: z(), synths: z(), ambience: makeFxRiser(n, sr) },
      active: ['ambience', 'drums'],
    },
    {
      name: '6. Atmosphere vs All Others',
      refs: {
        kick: makeKick(n, sr, 155, 0.45),
        bass: makeRumble(n, sr, 155, 0.22),
        drums: makeOpenHats(n, sr, 155, 0.18),
        vocals: makeVocal(n, sr, 0.2),
        synths: makeSynthLead(n, sr, 880, 0.16),
        ambience: makeLongReverbAtmosphere(n, sr, 0.2),
      },
      active: [...TARGET_STEM_IDS],
    },
  ];

  const toMap = (stems: Array<{ id: SeparatedStemId; left: Float32Array; right: Float32Array }>) => {
    const m = {} as Record<SeparatedStemId, StereoAudioBufferData>;
    for (const s of stems) m[s.id] = { left: s.left, right: s.right, sampleRate: sr };
    return m;
  };

  const maxOffDiagDb = (mat: { db: number[][]; valid: boolean[][] }) => {
    let worst = -120;
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        if (r !== c && mat.valid[r][c] && mat.db[r][c] > worst) worst = mat.db[r][c];
      }
    }
    return Number(worst.toFixed(1));
  };

  console.log('\n=== CYCLE 4 OBJECTIVE ENGINE COMPARISON (IDENTICAL INPUTS & PRESET=hard-techno) ===');

  for (const sc of scenarios) {
    const mix = sumStereo(TARGET_STEM_IDS.map((id) => sc.refs[id]), sr);

    const legMemBefore = process.memoryUsage();
    const leg = runSeparationAdapter(mix.left.slice(), mix.right.slice(), sr, { mode: 'legacy-dsp', preset: 'hard-techno' });
    const legMemAfter = process.memoryUsage();

    const refMemBefore = process.memoryUsage();
    const ref = runSeparationAdapter(mix.left.slice(), mix.right.slice(), sr, { mode: 'dsp-refined', preset: 'hard-techno' });
    const refMemAfter = process.memoryUsage();

    const legMap = toMap(leg.stems);
    const refMap = toMap(ref.stems);

    const legRecon = computeReconstructionMetrics(mix, TARGET_STEM_IDS.map((id) => legMap[id]));
    const refRecon = computeReconstructionMetrics(
      mix,
      TARGET_STEM_IDS.map((id) => refMap[id]),
      { left: ref.residual.left, right: ref.residual.right, sampleRate: sr }
    );
    const legMat = computeLeakageMatrix6x6FromReferences(legMap, sc.refs);
    const refMat = computeLeakageMatrix6x6FromReferences(refMap, sc.refs);

    const legPeakMb = ((leg.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1);
    const refPeakMb = ((ref.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1);
    const legRssMb = (Math.max(legMemBefore.rss, legMemAfter.rss) / (1024 * 1024)).toFixed(1);
    const refRssMb = (Math.max(refMemBefore.rss, refMemAfter.rss) / (1024 * 1024)).toFixed(1);

    console.log(
      `[SCEN] ${sc.name} | LEG: ReconNoR=${legRecon.residualWithoutRDb}dB WorstOffDiag=${maxOffDiagDb(legMat)}dB Time=${leg.metrics.processingTimeMs}ms EstBuf=${legPeakMb}MB RSS=${legRssMb}MB | ` +
        `REF: ReconNoR=${refRecon.residualWithoutRDb}dB Recon+R=${refRecon.residualWithRDb}dB Res=${ref.residual.energyShareVsOriginalPct}% WorstOffDiag=${maxOffDiagDb(refMat)}dB Time=${ref.metrics.processingTimeMs}ms EstBuf=${refPeakMb}MB RSS=${refRssMb}MB`
    );

    for (const id of sc.active) {
      const interferers = sc.active.filter((k) => k !== id).map((k) => sc.refs[k]);
      const le = evaluateStemIsolation(id, sc.refs[id], legMap[id], interferers);
      const re = evaluateStemIsolation(id, sc.refs[id], refMap[id], interferers);
      assert.equal(le.valid, true);
      assert.equal(re.valid, true);
      console.log(
        `  ${id.padEnd(8)} | LEG SI-SDR=${le.siSdrDb} SIR=${le.sirDb} Leak=${le.leakageRatioDb} Corr=${le.estimateStereoCorrelation}(d=${le.stereoCorrelationError}) Tr=${le.transientPreservation.valid ? `${le.transientPreservation.medianAttackDeltaDb}d/${le.transientPreservation.matchedOnsetFraction}/${le.transientPreservation.medianTimingDriftMs}ms` : 'n/a'} | ` +
          `REF SI-SDR=${re.siSdrDb} SIR=${re.sirDb} Leak=${re.leakageRatioDb} Corr=${re.estimateStereoCorrelation}(d=${re.stereoCorrelationError}) Tr=${re.transientPreservation.valid ? `${re.transientPreservation.medianAttackDeltaDb}d/${re.transientPreservation.matchedOnsetFraction}/${re.transientPreservation.medianTimingDriftMs}ms` : 'n/a'}`
      );
    }
  }

  // Real MP3 30s drop (strictly marked PROXY — NO GROUND TRUTH)
  const mp3Path = path.resolve(process.cwd(), 'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3');
  if (fs.existsSync(mp3Path)) {
    const rawPcm = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-ss', '90', '-t', '30', '-i', mp3Path, '-f', 'f32le', '-ac', '2', '-ar', '48000', 'pipe:1'],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    const floats = new Float32Array(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength / 4);
    const frames = Math.floor(floats.length / 2);
    const L = new Float32Array(frames);
    const R = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      L[i] = floats[i * 2];
      R[i] = floats[i * 2 + 1];
    }

    const orig = { left: L, right: R, sampleRate: 48000 };
    const legMemBefore = process.memoryUsage();
    const leg = runSeparationAdapter(L.slice(), R.slice(), 48000, { mode: 'legacy-dsp', preset: 'hard-techno' });
    const legMemAfter = process.memoryUsage();

    const refMemBefore = process.memoryUsage();
    const ref = runSeparationAdapter(L.slice(), R.slice(), 48000, { mode: 'dsp-refined', preset: 'hard-techno' });
    const refMemAfter = process.memoryUsage();

    const legProxy = computeLeakageProxyMatrix6x6(toMap(leg.stems));
    const refProxy = computeLeakageProxyMatrix6x6(toMap(ref.stems));
    assert.equal(legProxy.mode, 'proxy-envelope');
    assert.equal(refProxy.mode, 'proxy-envelope');

    console.log(
      `[REAL MP3 30s — PROXY ONLY / NO GROUND TRUTH] OrigCorr=${computeStereoCorrelation(orig)} | ` +
        `LEG: ReconNoR=${leg.metrics.reconstructionResidualDb}dB ProxyMaxOffDiag=${maxOffDiagDb(legProxy)}dB Time=${leg.metrics.processingTimeMs}ms EstBuf=${((leg.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1)}MB RSS=${(Math.max(legMemBefore.rss, legMemAfter.rss) / (1024 * 1024)).toFixed(1)}MB | ` +
        `REF: ReconNoR=${ref.reconstruction.residualWithoutRDb}dB Recon+R=${ref.reconstruction.residualWithRDb}dB Res=${ref.residual.energyShareVsOriginalPct}% ProxyMaxOffDiag=${maxOffDiagDb(refProxy)}dB Time=${ref.metrics.processingTimeMs}ms EstBuf=${((ref.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1)}MB RSS=${(Math.max(refMemBefore.rss, refMemAfter.rss) / (1024 * 1024)).toFixed(1)}MB`
    );
  }

  // Ziel 3 assertion: Default engine remains legacy-dsp (Refined DSP did NOT replace default blindly)
  const checkMix = makeSyntheticTrack(0.5, 48000);
  const defRes = runSeparationAdapter(checkMix.left, checkMix.right, 48000, { preset: 'hard-techno' });
  assert.equal(defRes.resolvedMode, 'legacy-dsp');
  const autoRes = runSeparationAdapter(checkMix.left, checkMix.right, 48000, { mode: 'auto', preset: 'hard-techno' });
  assert.equal(autoRes.resolvedMode, 'legacy-dsp');
});
