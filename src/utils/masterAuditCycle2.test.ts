import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeLowFrequencyBassProfile,
  analyzeMultiResolutionSpectrum,
} from './dspCore';
import {
  analyzeKickVariations,
  analyzePercussionAndGroove,
  analyzeSubAndRumble,
  analyzeSynthAndHarmonics,
  buildReconstructionComparisonReport,
} from './musicalAnalyzer';
import { separateAudioBuffer } from './audioSeparator';
import { separateAudioRefinedDsp } from './refinedDspSeparator';
import { inspectUploadedAudioFile } from './audioInspector';
import { AbAudioEngine } from './abAudioEngine';

function makeSynthFixture(sampleRate: number, durationSec: number, antiPhase = false) {
  const n = Math.round(sampleRate * durationSec);
  const chL = new Float32Array(n);
  const chR = new Float32Array(n);
  const beatSec = 60 / 150;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const posInBeat = t % beatSec;
    const kickEnv = Math.exp(-posInBeat / 0.025);
    const kick = 0.65 * kickEnv * Math.sin(2 * Math.PI * (55 + 100 * Math.exp(-posInBeat / 0.015)) * posInBeat);
    const pad = 0.18 * Math.sin(2 * Math.PI * 440 * t) + 0.12 * Math.sin(2 * Math.PI * 660 * t);
    const hatEnv = posInBeat > beatSec * 0.48 && posInBeat < beatSec * 0.56 ? Math.exp(-(posInBeat - beatSec * 0.48) / 0.012) : 0;
    const hat = 0.28 * hatEnv * Math.sin(2 * Math.PI * 7500 * t);
    const s = kick + pad + hat;
    chL[i] = s;
    chR[i] = antiPhase ? -s : s;
  }
  return { chL, chR };
}

test('Cycle 2: analyzeMultiResolutionSpectrum and analyzeLowFrequencyBassProfile resist NaN/Infinity poisoning', () => {
  const sr = 48000;
  const { chL, chR } = makeSynthFixture(sr, 4.0);
  chL[500] = Number.NaN;
  chR[1200] = Number.POSITIVE_INFINITY;
  chL[15000] = Number.NEGATIVE_INFINITY;

  const spec = analyzeMultiResolutionSpectrum(chL, chR, sr, true);
  assert.equal(spec.spectralBands.length, 6);
  for (const band of spec.spectralBands) {
    assert.ok(Number.isFinite(band.midDb), `Non-finite midDb in ${band.id}`);
    assert.ok(Number.isFinite(band.sideDb), `Non-finite sideDb in ${band.id}`);
    assert.ok(Number.isFinite(band.smRatioDb), `Non-finite smRatioDb in ${band.id}`);
  }
  assert.ok(Number.isFinite(spec.keyEstimate.confidence));

  const bass = analyzeLowFrequencyBassProfile(chL, chR, sr, true, 150, 0, 4);
  assert.ok(bass.length >= 2);
  for (const bar of bass) {
    assert.ok(Number.isFinite(bar.subRmsDb));
    assert.ok(Number.isFinite(bar.modulationCv));
    assert.ok(Number.isFinite(bar.harmonicMarginDb));
    assert.ok(Number.isFinite(bar.sustainedSubRmsDb ?? 0));
    assert.ok(Number.isFinite(bar.transientSubRmsDb ?? 0));
  }
});

test('Cycle 2: musicalAnalyzer resists NaN/Infinity, handles anti-phase stereo kicks/hats, non-finite BPM, and 96 kHz FFT scaling', () => {
  const sr48 = 48000;
  const anti = makeSynthFixture(sr48, 4.0, true);
  anti.chL[300] = Number.NaN;
  anti.chR[900] = Number.POSITIVE_INFINITY;

  const onsets = [
    { timeSec: 0.0, band: 'sub-low' as const, candidateClass: 'kick-candidate' as const, strength: 0.9, confidence: 0.85 },
    { timeSec: 0.4, band: 'sub-low' as const, candidateClass: 'kick-candidate' as const, strength: 0.9, confidence: 0.85 },
    { timeSec: 0.2, band: 'high-air' as const, candidateClass: 'hat-candidate' as const, strength: 0.7, confidence: 0.8 },
    { timeSec: 0.6, band: 'high-air' as const, candidateClass: 'hat-candidate' as const, strength: 0.7, confidence: 0.8 },
  ];

  const kicks = analyzeKickVariations(anti.chL, anti.chR, sr48, true, 150, 0, onsets);
  assert.equal(kicks.totalKickEvents, 2);
  // Anti-phase kick attack peak must NOT collapse to -96 dB!
  assert.ok(kicks.events[0].attackPeakDb > -30, `Anti-phase kick attackPeakDb collapsed to ${kicks.events[0].attackPeakDb}`);
  assert.ok(Number.isFinite(kicks.events[0].bodyRmsDb));
  assert.ok(Number.isFinite(kicks.events[0].tailRmsDb));

  const bass = analyzeLowFrequencyBassProfile(anti.chL, anti.chR, sr48, true, 150, 0, 4);
  const sub = analyzeSubAndRumble(anti.chL, anti.chR, sr48, true, bass);
  for (const bar of sub.bars) {
    assert.ok(Number.isFinite(bar.spectralCentroidHz));
    assert.ok(Number.isFinite(bar.confidence));
  }

  const perc = analyzePercussionAndGroove(anti.chL, anti.chR, sr48, true, Number.NaN, 0, onsets);
  assert.equal(perc.events.length, 2);
  for (const ev of perc.events) {
    assert.ok(Number.isFinite(ev.spectralCentroidHz));
    assert.ok(Number.isFinite(ev.microtimingMs));
    assert.ok(Number.isFinite(ev.confidence));
  }

  const synth = analyzeSynthAndHarmonics(anti.chL, anti.chR, sr48, true, 150, 0, bass);
  for (const seg of synth.segments) {
    assert.ok(Number.isFinite(seg.measuredSpectralEvidence.midHighRmsDb));
    assert.ok(Number.isFinite(seg.measuredSpectralEvidence.spectralCentroidHz));
    assert.ok(Number.isFinite(seg.measuredSpectralEvidence.spectralFlatness));
  }

  // 96 kHz sample-rate execution across all musicalAnalyzer modules
  const sr96 = 96000;
  const f96 = makeSynthFixture(sr96, 4.0, false);
  const bass96 = analyzeLowFrequencyBassProfile(f96.chL, f96.chR, sr96, true, 150, 0, 4);
  const sub96 = analyzeSubAndRumble(f96.chL, f96.chR, sr96, true, bass96);
  const perc96 = analyzePercussionAndGroove(f96.chL, f96.chR, sr96, true, 150, 0, onsets);
  const synth96 = analyzeSynthAndHarmonics(f96.chL, f96.chR, sr96, true, 150, 0, bass96);
  assert.ok(sub96.bars.length >= 2);
  assert.equal(perc96.events.length, 2);
  assert.ok(synth96.segments.length >= 1);

  // buildReconstructionComparisonReport must guard non-finite BPM cleanly
  const report = buildReconstructionComparisonReport({
    bpm: Number.NaN,
    preRollSeconds: 0,
    beatsPerBar: 4,
    tracks: [],
    bassReport: [],
    audioInfo: {
      fileName: 'test.wav',
      sourceUrl: null,
      fileSizeBytes: 0,
      mimeType: 'audio/wav',
      durationSec: 4,
      sampleRate: sr48,
      channels: 2,
      peakDbfs: -1,
      rmsDbfs: -12,
      stereoCorrelation: 1,
      waveformPeaks: [0],
      spectralBands: [],
      measurementSource: 'web-audio-decoded',
      provenance: 'Measured DSP',
      detectedOnsets: onsets,
    },
    timeline: [],
  });
  assert.ok(Number.isFinite(report.overallMusicalFidelityScore));
  assert.ok(Number.isFinite(report.rhythmicDensity.referenceOnsetsPerBar));
});

test('Cycle 2: separateAudioBuffer resists NaN/Infinity samples in input buffers', () => {
  const sr = 48000;
  const { chL, chR } = makeSynthFixture(sr, 1.5);
  chL[100] = Number.NaN;
  chR[400] = Number.POSITIVE_INFINITY;
  chL[2000] = Number.NEGATIVE_INFINITY;

  const res = separateAudioBuffer(chL, chR, sr, { preset: 'hard-techno' });
  assert.equal(res.stems.length, 6);
  for (const stem of res.stems) {
    assert.ok(Number.isFinite(stem.rmsDbfs), `Non-finite rmsDbfs in ${stem.id}`);
    assert.ok(Number.isFinite(stem.peakDbfs), `Non-finite peakDbfs in ${stem.id}`);
    assert.ok(Number.isFinite(stem.energySharePct), `Non-finite energySharePct in ${stem.id}`);
    for (let i = 0; i < stem.left.length; i++) {
      assert.ok(Number.isFinite(stem.left[i]), `NaN/Inf in ${stem.id}.left[${i}]`);
      assert.ok(Number.isFinite(stem.right[i]), `NaN/Inf in ${stem.id}.right[${i}]`);
    }
  }

  const refRes = separateAudioRefinedDsp(chL, chR, sr, { preset: 'hard-techno' });
  assert.equal(refRes.stems.length, 6);
  for (const stem of refRes.stems) {
    assert.ok(Number.isFinite(stem.rmsDbfs), `Refined non-finite rmsDbfs in ${stem.id}`);
    for (let i = 0; i < stem.left.length; i++) {
      assert.ok(Number.isFinite(stem.left[i]), `Refined NaN/Inf in ${stem.id}.left[${i}]`);
      assert.ok(Number.isFinite(stem.right[i]), `Refined NaN/Inf in ${stem.id}.right[${i}]`);
    }
  }
  for (let i = 0; i < refRes.residual.left.length; i++) {
    assert.ok(Number.isFinite(refRes.residual.left[i]));
    assert.ok(Number.isFinite(refRes.residual.right[i]));
  }
});

test('Cycle 2: inspectUploadedAudioFile revokes objectUrl on decode failure', async () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  const revoked: string[] = [];
  let closedCount = 0;

  (globalThis as { window?: unknown }).window = {
    AudioContext: class FakeAudioContext {
      async decodeAudioData() {
        throw new Error('corrupt audio stream');
      }
      async close() {
        closedCount++;
      }
    },
  };
  URL.createObjectURL = () => 'blob:mock-track-123';
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };

  try {
    const fakeFile = new File([new Uint8Array([1, 2, 3, 4])], 'broken.wav', { type: 'audio/wav' });
    await assert.rejects(() => inspectUploadedAudioFile(fakeFile), /corrupt audio stream/);
    assert.deepEqual(revoked, ['blob:mock-track-123'], 'objectUrl must be revoked when decodeAudioData fails');
    assert.equal(closedCount, 1, 'AudioContext must always be closed in finally');
  } finally {
    (globalThis as { window?: unknown }).window = origWindow;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test('Cycle 2: AbAudioEngine guards non-finite BPM and disposes cleanly', () => {
  const engine = new AbAudioEngine();
  engine.setMidiProject(
    {
      trackTitle: 'Edge',
      bpm: Number.NaN,
      timeSignature: '4/4',
      keyRoot: 'B',
      keyScale: 'Minor',
      ppq: 480,
      audioDurationSec: 0.01,
      preRollSeconds: 0,
      audioOffsetBeats: 0,
      bar1Tick: 0,
      totalMidiTicks: 480,
      totalMidiDurationSec: 0.01,
      totalBars: 1,
      totalBeats: 4,
      totalNotes: 0,
      sections: [],
      tracks: [],
      bassTrackId: null,
      bassEventReport: [],
      sectionEnergyProfiles: [],
      comparisonReport: {} as never,
      validation: {} as never,
      binaryValidation: {} as never,
    },
    { kickMain: 36, kickAlt: 37, snare: 38, clap: 39, closedHat: 42, openHat: 46 }
  );
  assert.equal(engine.isPlaying(), false);
  assert.ok(Number.isFinite(engine.getCurrentTime()));
  engine.dispose();
  assert.equal(engine.isPlaying(), false);
});
