import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { separateAudioBuffer, type SeparatedStemId } from './audioSeparator';
import { separateAudioRefinedDsp } from './refinedDspSeparator';
import {
  computeLeakageMatrix6x6FromReferences,
  computeReconstructionMetrics,
  evaluateStemIsolation,
} from './separationMetrics';
import { TARGET_STEM_IDS, type StereoAudioBufferData } from './separationTypes';

function makeRng(seed = 424242) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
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

function makeTechnoKick(n: number, sr: number, bpm = 155, amp = 0.58): StereoAudioBufferData {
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

function makeSidechainRumble(n: number, sr: number, bpm = 155, amp = 0.28): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(9911);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    // Duck hard during kick attack, swell between beats
    const sc = Math.min(1, Math.max(0.05, 1 - Math.exp(-bp / 0.075)));
    lp += 0.018 * (rng() - lp);
    const tone = 0.72 * Math.sin(2 * Math.PI * 58 * t) + 0.28 * Math.sin(2 * Math.PI * 116 * t);
    const v = amp * sc * (0.75 * tone + 0.45 * lp);
    out.left[i] = v;
    out.right[i] = v * 0.96;
  }
  return out;
}

function makeSnareClap(n: number, sr: number, bpm = 155, amp = 0.34): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(7733);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const barPos = (t / beatSec) % 2;
    const hitPhase = barPos >= 1 ? (barPos - 1) * beatSec : 1;
    // Hits on beats 2 & 4 (simultaneously with kicks!)
    if (hitPhase < 0.095) {
      const env = Math.exp(-hitPhase * 42);
      const snap = Math.sin(2 * Math.PI * 210 * hitPhase) * 0.35 * Math.exp(-hitPhase * 55);
      const noiseL = rng() * env * 0.85;
      const noiseR = rng() * env * 0.85;
      out.left[i] = amp * (snap + noiseL);
      out.right[i] = amp * (snap + noiseR);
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

function makeLowToms(n: number, sr: number, bpm = 155, amp = 0.30): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tp = (t + beatSec * 0.75) % (beatSec * 2);
    if (tp < 0.14) {
      const v = amp * Math.exp(-tp * 26) * Math.sin(2 * Math.PI * 128 * tp);
      out.left[i] = v * 0.82;
      out.right[i] = v * 1.0;
    }
  }
  return out;
}

function makeDeepSynth(n: number, sr: number, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const base = 110;
    // Harmonic saw-like stack starting at 110 Hz
    const sL =
      0.5 * Math.sin(2 * Math.PI * base * t) +
      0.28 * Math.sin(2 * Math.PI * base * 2 * t) +
      0.16 * Math.sin(2 * Math.PI * base * 3 * t) +
      0.09 * Math.sin(2 * Math.PI * base * 4 * t);
    const sR =
      0.5 * Math.sin(2 * Math.PI * (base + 0.4) * t) +
      0.28 * Math.sin(2 * Math.PI * (base * 2 - 0.5) * t) +
      0.16 * Math.sin(2 * Math.PI * (base * 3 + 0.8) * t) +
      0.09 * Math.sin(2 * Math.PI * (base * 4 - 0.6) * t);
    out.left[i] = amp * sL;
    out.right[i] = amp * sR;
  }
  return out;
}

function makeMonoLead(n: number, sr: number, amp = 0.24): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const v =
      amp *
      (0.6 * Math.sin(2 * Math.PI * 523.25 * t) +
        0.3 * Math.sin(2 * Math.PI * 1046.5 * t) +
        0.15 * Math.sin(2 * Math.PI * 1569.75 * t));
    out.left[i] = v;
    out.right[i] = v;
  }
  return out;
}

function makeVocalProxy(n: number, sr: number, amp = 0.28, wideStereo = false): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // Syllabic 4.5 Hz amplitude modulation + gentle vibrato over formant harmonics
    const syll = 0.45 + 0.55 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t));
    const f0 = 260 + 6 * Math.sin(2 * Math.PI * 5.2 * t);
    const sigL =
      0.55 * Math.sin(2 * Math.PI * f0 * t) +
      0.42 * Math.sin(2 * Math.PI * f0 * 2.5 * t) +
      0.24 * Math.sin(2 * Math.PI * f0 * 4 * t);
    const sigR = wideStereo
      ? -0.5 * Math.sin(2 * Math.PI * (f0 + 1.2) * t) +
        0.4 * Math.sin(2 * Math.PI * (f0 * 2.5 + 2.0) * t) -
        0.22 * Math.sin(2 * Math.PI * (f0 * 4 - 1.5) * t)
      : sigL;
    out.left[i] = amp * syll * sigL;
    out.right[i] = amp * syll * sigR;
  }
  return out;
}

function makeWideSynthPad(n: number, sr: number, amp = 0.22): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    out.left[i] = amp * (0.55 * Math.sin(2 * Math.PI * 880 * t) + 0.45 * Math.sin(2 * Math.PI * 1318.5 * t));
    out.right[i] = amp * (-0.55 * Math.sin(2 * Math.PI * 880.6 * t) + 0.45 * Math.sin(2 * Math.PI * 1319.4 * t));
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

function makeReverbAtmosphere(n: number, sr: number, amp = 0.18): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(8822);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const swell = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.4 * t);
    lpL += 0.28 * (rng() - lpL);
    lpR += 0.28 * (rng() - lpR);
    out.left[i] = amp * swell * lpL;
    out.right[i] = amp * swell * (lpR - 0.35 * lpL);
  }
  return out;
}

function stemsToMap(
  stems: Array<{ id: SeparatedStemId; left: Float32Array; right: Float32Array }>,
  sr: number
): Record<SeparatedStemId, StereoAudioBufferData> {
  const m = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  for (const s of stems) m[s.id] = { left: s.left, right: s.right, sampleRate: sr };
  return m;
}

function fmt(v: number | null): string {
  return v === null ? 'n/a' : `${v.toFixed(1)}dB`;
}

function runPairComparison(
  label: string,
  refs: Record<SeparatedStemId, StereoAudioBufferData>,
  focusIds: SeparatedStemId[],
  sr: number
) {
  const activeParts = TARGET_STEM_IDS.map((id) => refs[id]);
  const mix = sumStereo(activeParts, sr);

  const legacy = separateAudioBuffer(mix.left, mix.right, sr, { preset: 'hard-techno' });
  const refined = separateAudioRefinedDsp(mix.left, mix.right, sr, { preset: 'hard-techno' });

  const legacyMap = stemsToMap(legacy.stems, sr);
  const refinedMap = stemsToMap(refined.stems, sr);

  // Sample-level exact accounting verification on refined DSP
  assert.equal(refined.stems.length, 6);
  assert.equal(refined.metrics.sampleRate, sr);
  assert.equal(refined.residual.left.length, mix.left.length);
  assert.equal(refined.lowResidual.left.length, mix.left.length);
  assert.equal(refined.midHighResidual.left.length, mix.left.length);

  const reconWithR = computeReconstructionMetrics(
    mix,
    TARGET_STEM_IDS.map((id) => refinedMap[id]),
    { left: refined.residual.left, right: refined.residual.right, sampleRate: sr }
  );
  assert.ok(
    reconWithR.residualWithRDb !== null && reconWithR.residualWithRDb < -100,
    `${label}: Expected sum(6)+r === original < -100 dB, got ${reconWithR.residualWithRDb} dB`
  );

  // Print honest side-by-side metrics
  console.log(`\n[Phase 2 Scenario] ${label}`);
  console.log(
    `  Refined Recon(noR)=${reconWithR.residualWithoutRDb}dB | Recon(+R)=${reconWithR.residualWithRDb}dB | ` +
      `Residual=${refined.residual.energyShareVsOriginalPct}% (low=${refined.diagnostics.lowUnassignedEnergyPct}%, midHigh=${refined.diagnostics.midHighAmbiguousEnergyPct}%) | ` +
      `Time: legacy=${legacy.metrics.processingTimeMs}ms refined=${refined.diagnostics.processingTimeMs}ms`
  );

  for (const id of focusIds) {
    const interferers = TARGET_STEM_IDS.filter((k) => k !== id).map((k) => refs[k]);
    const legEval = evaluateStemIsolation(id, refs[id], legacyMap[id], interferers);
    const refEval = evaluateStemIsolation(id, refs[id], refinedMap[id], interferers);
    console.log(
      `  ${id.padEnd(8)} LEGACY  SI-SDR=${fmt(legEval.siSdrDb).padStart(7)} SDR=${fmt(legEval.sdrDb).padStart(7)} SIR=${fmt(legEval.sirDb).padStart(7)} SAR=${fmt(legEval.sarDb).padStart(7)} Leak=${fmt(legEval.leakageRatioDb).padStart(7)} CorrErr=${String(legEval.stereoCorrelationError ?? 'n/a').padStart(5)} TransΔ=${legEval.transientPreservation.valid ? `${legEval.transientPreservation.medianAttackDeltaDb}dB` : 'n/a'}`
    );
    console.log(
      `  ${id.padEnd(8)} REFINED SI-SDR=${fmt(refEval.siSdrDb).padStart(7)} SDR=${fmt(refEval.sdrDb).padStart(7)} SIR=${fmt(refEval.sirDb).padStart(7)} SAR=${fmt(refEval.sarDb).padStart(7)} Leak=${fmt(refEval.leakageRatioDb).padStart(7)} CorrErr=${String(refEval.stereoCorrelationError ?? 'n/a').padStart(5)} TransΔ=${refEval.transientPreservation.valid ? `${refEval.transientPreservation.medianAttackDeltaDb}dB` : 'n/a'}`
    );
  }

  return { legacy, refined, reconWithR, refMatrix: computeLeakageMatrix6x6FromReferences(refinedMap, refs) };
}

test('Phase 2 Refined DSP: targeted 8-scenario isolation comparison (Legacy vs Refined + Residual)', () => {
  const sr = 48000;
  const n = sr * 4; // 4 s deterministic fixtures
  const zero = () => emptyStereo(n, sr);

  // 1. Kick vs Rumble
  const s1 = runPairComparison(
    '1. Kick vs Rumble (155 BPM overlapping 52–120 Hz)',
    { kick: makeTechnoKick(n, sr, 155), bass: makeSidechainRumble(n, sr, 155), drums: zero(), vocals: zero(), synths: zero(), ambience: zero() },
    ['kick', 'bass'],
    sr
  );
  assert.ok(s1.refined.diagnostics.detectedKickOnsets >= 8, `Expected >= 8 detected kicks, got ${s1.refined.diagnostics.detectedKickOnsets}`);

  // 2. Kick vs Snare/Clap (simultaneous hits on beats 2 & 4!)
  runPairComparison(
    '2. Kick vs Snare/Clap (simultaneous hits on beats 2 & 4)',
    { kick: makeTechnoKick(n, sr, 155), bass: zero(), drums: makeSnareClap(n, sr, 155), vocals: zero(), synths: zero(), ambience: zero() },
    ['kick', 'drums'],
    sr
  );

  // 3. Kick vs deep Synth
  runPairComparison(
    '3. Kick vs Deep Synth (110 Hz saw stack)',
    { kick: makeTechnoKick(n, sr, 155), bass: zero(), drums: zero(), vocals: zero(), synths: makeDeepSynth(n, sr), ambience: zero() },
    ['kick', 'synths'],
    sr
  );

  // 4. Bass vs Low Percussion (toms @ 128 Hz)
  runPairComparison(
    '4. Bass vs Low Percussion (58 Hz rumble + 128 Hz toms)',
    { kick: zero(), bass: makeSidechainRumble(n, sr, 155), drums: makeLowToms(n, sr, 155), vocals: zero(), synths: zero(), ambience: zero() },
    ['bass', 'drums'],
    sr
  );

  // 5. Vocal vs Mono Lead
  runPairComparison(
    '5. Vocal (DSP Proxy) vs Mono Lead (523 Hz steady saw)',
    { kick: zero(), bass: zero(), drums: zero(), vocals: makeVocalProxy(n, sr, 0.28, false), synths: makeMonoLead(n, sr), ambience: zero() },
    ['vocals', 'synths'],
    sr
  );

  // 6. Vocal (Wide Stereo) vs Wide Stereo Synth Pad
  runPairComparison(
    '6. Wide Stereo Vocal vs Wide Stereo Synth Pad',
    { kick: zero(), bass: zero(), drums: zero(), vocals: makeVocalProxy(n, sr, 0.28, true), synths: makeWideSynthPad(n, sr), ambience: zero() },
    ['vocals', 'synths'],
    sr
  );

  // 7. FX Riser vs Open Hi-Hats
  runPairComparison(
    '7. FX Riser vs Open Hi-Hats',
    { kick: zero(), bass: zero(), drums: makeOpenHats(n, sr, 155), vocals: zero(), synths: zero(), ambience: makeFxRiser(n, sr) },
    ['ambience', 'drums'],
    sr
  );

  // 8. Reverb Atmosphere over all other simultaneous sources
  const s8 = runPairComparison(
    '8. Reverb Atmosphere over Kick + Bass + Drums + Vocal + Synth',
    {
      kick: makeTechnoKick(n, sr, 155, 0.45),
      bass: makeSidechainRumble(n, sr, 155, 0.22),
      drums: makeOpenHats(n, sr, 155, 0.18),
      vocals: makeVocalProxy(n, sr, 0.2, false),
      synths: makeWideSynthPad(n, sr, 0.18),
      ambience: makeReverbAtmosphere(n, sr, 0.2),
    },
    ['kick', 'bass', 'drums', 'vocals', 'synths', 'ambience'],
    sr
  );
  // Guarantee residual is explicitly measured & never zero-hidden when 6 sources overlap heavily
  assert.ok(s8.refined.residual.energyShareVsOriginalPct > 0, 'Overlapping 6-source mix should surface non-zero residual r(t)');
});

test('Phase 2 Refined DSP: real bundled MP3 30s drop comparison (Legacy vs Refined + Residual)', () => {
  const mp3Path = path.resolve(process.cwd(), 'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3');
  if (!fs.existsSync(mp3Path)) return;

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

  const leg = separateAudioBuffer(L, R, 48000, { preset: 'hard-techno' });
  const ref = separateAudioRefinedDsp(L, R, 48000, { preset: 'hard-techno' });

  console.log(`\n[Phase 2 Real MP3 30s Drop]`);
  console.log(
    `  LEGACY : Recon=${leg.metrics.reconstructionResidualDb}dB | Time=${leg.metrics.processingTimeMs}ms | ` +
      leg.stems.map((s) => `${s.id}=${s.energySharePct}%`).join(' ')
  );
  console.log(
    `  REFINED: Recon(noR)=${ref.reconstruction.residualWithoutRDb}dB Recon(+R)=${ref.reconstruction.residualWithRDb}dB | ` +
      `Residual=${ref.residual.energyShareVsOriginalPct}% (low=${ref.diagnostics.lowUnassignedEnergyPct}% midHi=${ref.diagnostics.midHighAmbiguousEnergyPct}%) | ` +
      `Kicks=${ref.diagnostics.detectedKickOnsets} | Time=${ref.diagnostics.processingTimeMs}ms | ` +
      `EstPeakRAM=${(ref.diagnostics.estimatedPeakWorkingBytes / (1024 * 1024)).toFixed(1)}MB`
  );
  console.log(
    `  REFINED STEMS: ` +
      ref.stems.map((s) => `${s.id}=${s.energySharePct}%(conf=${ref.confidence[s.id].overall})`).join(' ')
  );

  assert.equal(ref.reconstruction.isLosslessWithResidual, true);
  assert.ok(ref.diagnostics.detectedKickOnsets > 30, 'Expected real 30s techno drop to detect >30 kick onsets');
  assert.ok(ref.diagnostics.estimatedPeakWorkingBytes < 150 * 1024 * 1024, 'Peak working memory must stay bounded');
});
