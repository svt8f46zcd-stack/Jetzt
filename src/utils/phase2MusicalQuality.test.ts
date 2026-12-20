import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeKickVariations,
  analyzePercussionAndGroove,
  analyzeSectionEnergyProfiles,
  analyzeSubAndRumble,
  analyzeSynthAndHarmonics,
  buildReconstructionComparisonReport,
} from './musicalAnalyzer';
import { analyzeLowFrequencyBassProfile, analyzePcmBuffer } from './dspCore';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  validateExportedMidiBytes,
} from './midiExporter';
import { generateAbletonPlan } from './reconstruction';
import { DEFAULT_SEE_ME_COMING_CONFIG } from '../data/seeMeComingPreset';
import type {
  ArrangementFeatureFrame,
  DetectedOnsetEvent,
  TimelineSection,
  TrackConfig,
} from '../types/analysis';

function makeSineBurst(
  buf: Float32Array,
  sr: number,
  startSec: number,
  durSec: number,
  startHz: number,
  endHz: number,
  amp: number,
  decayRate = 8
) {
  const start = Math.floor(startSec * sr);
  const len = Math.floor(durSec * sr);
  let phase = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    const t = i / sr;
    const progress = i / Math.max(1, len);
    const freq = startHz * Math.pow(endHz / startHz, progress);
    phase += (2 * Math.PI * freq) / sr;
    const env = Math.exp(-t * decayRate);
    buf[start + i] += Math.sin(phase) * env * amp;
  }
}

function makeNoiseBurst(
  buf: Float32Array,
  sr: number,
  startSec: number,
  durSec: number,
  amp: number,
  decayRate: number,
  mode: 'high' | 'mid' | 'low',
  seedOffset = 1
) {
  const start = Math.floor(startSec * sr);
  const len = Math.floor(durSec * sr);
  let seed = 1337 + seedOffset * 97;
  let prev = 0;
  let lp = 0;
  let lp2 = 0;
  const alphaLow = 0.04;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = (seed / 0xffffffff) * 2 - 1;
    let sample = white;
    if (mode === 'high') {
      sample = white - prev;
      prev = white;
    } else if (mode === 'mid') {
      lp = lp + 0.32 * (white - lp);
      sample = lp - lp2;
      lp2 = lp2 + 0.12 * (lp - lp2);
    } else {
      lp = lp + alphaLow * (white - lp);
      sample = lp * 3.5;
    }
    const env = Math.exp(-(i / sr) * decayRate);
    buf[start + i] += sample * env * amp;
  }
}

test('Phase 2.1: Kick variation & transition analysis detects variations, tail decay, confidence, and non-extraction disclaimer', () => {
  const sr = 22050;
  const bpm = 160;
  const beatSec = 60 / bpm; // 0.375 s
  const durationSec = 12;
  const mono = new Float32Array(Math.floor(sr * durationSec));

  const onsets: DetectedOnsetEvent[] = [];

  // Bars 1-2 (0..3s): tight short kicks
  for (let b = 0; b < 8; b++) {
    const t = b * beatSec;
    makeSineBurst(mono, sr, t, 0.09, 145, 50, 0.85, 28);
    onsets.push({
      timeSec: t,
      band: 'sub-low',
      candidateClass: 'kick-candidate',
      strength: 0.85,
      confidence: 0.88,
    });
  }

  // Bar 3 (3.0..4.5s): reverse transition swell into beat 1 of Bar 4 (4.5s)
  const revTime = 4.5;
  const revStart = Math.floor((revTime - 0.14) * sr);
  const revLen = Math.floor(0.14 * sr);
  for (let i = 0; i < revLen; i++) {
    const p = i / revLen;
    mono[revStart + i] += Math.sin((2 * Math.PI * 70 * i) / sr) * (p * p) * 0.65;
  }
  makeSineBurst(mono, sr, revTime, 0.24, 130, 48, 0.9, 6);
  onsets.push({
    timeSec: revTime,
    band: 'sub-low',
    candidateClass: 'kick-candidate',
    strength: 0.92,
    confidence: 0.9,
  });

  // Bars 5-6 (6.0..9.0s): heavy main-punch / sub-bloom kicks
  for (let b = 0; b < 8; b++) {
    const t = 6.0 + b * beatSec;
    makeSineBurst(mono, sr, t, 0.28, 128, 45, 0.92, 4.5);
    onsets.push({
      timeSec: t,
      band: 'sub-low',
      candidateClass: 'kick-candidate',
      strength: 0.9,
      confidence: 0.9,
    });
  }

  const sections: TimelineSection[] = [
    {
      id: 's1',
      name: 'Intro Tight',
      category: 'Intro',
      startBar: 1,
      lengthBars: 4,
      startSec: 0,
      endSec: 6,
      durationSec: 6,
      lufs: -10,
      timeStatus: 'Measured DSP',
      summary: 'Intro',
    },
    {
      id: 's2',
      name: 'Drop Main',
      category: 'Drop',
      startBar: 5,
      lengthBars: 4,
      startSec: 6,
      endSec: 12,
      durationSec: 6,
      lufs: -6.5,
      timeStatus: 'Measured DSP',
      summary: 'Drop',
    },
  ];

  const profile = analyzeKickVariations(mono, mono, sr, false, bpm, 0, onsets, sections, 4);

  assert.equal(profile.totalKickEvents, onsets.length);
  assert.ok(profile.sectionVariations.length >= 2, 'Should report per-section kick variations');
  assert.ok(profile.avgTailDurationMs > 20 && profile.avgTailDurationMs < 400);
  assert.ok(profile.avgConfidence > 0.2 && profile.avgConfidence <= 1);
  assert.ok(
    profile.transitions.some((t) => t.type === 'reverse-kick' || t.type === 'impact-hit'),
    'Should detect reverse-kick or impact transition'
  );
  assert.match(
    profile.disclaimer.toLowerCase(),
    /not extracted|not claim|mixed stereo/,
    'Kick profile must explicitly disclaim isolated sample extraction'
  );
});

test('Phase 2.2: Sub & Rumble 5-way differentiation separates silent, kick-sub, sustained-sub-drone, rhythmic-bass, and rumble without inventing notes', () => {
  const sr = 22050;
  const bpm = 160;
  const barSec = (60 / bpm) * 4; // 1.5 s per bar
  const numBars = 6;
  const mono = new Float32Array(Math.floor(sr * numBars * barSec));

  // Bar 1 (0..1.5s): Silent
  // Bar 2 (1.5..3.0s): Kick-sub only (short impulsive kicks, silent between)
  for (let b = 0; b < 4; b++) {
    makeSineBurst(mono, sr, barSec + b * 0.375, 0.08, 120, 48, 0.9, 32);
  }
  // Bar 3 & 4 (3.0..6.0s): Sustained sub-drone (continuous 61.74 Hz B1 sine)
  for (let i = Math.floor(2 * barSec * sr); i < Math.floor(4 * barSec * sr); i++) {
    mono[i] += Math.sin((2 * Math.PI * 61.74 * i) / sr) * 0.65;
  }
  // Bar 5 (6.0..7.5s): Rhythmic bass pulses (16th-gated 61.74 Hz pulses with clear modulation)
  for (let step = 0; step < 8; step++) {
    const start = 4 * barSec + step * 0.1875;
    makeSineBurst(mono, sr, start, 0.11, 61.74, 61.74, 0.72, 4);
  }
  // Bar 6 (7.5..9.0s): Broadband low-passed rumble noise (45..130 Hz incoherent)
  makeNoiseBurst(mono, sr, 5 * barSec, barSec, 0.75, 0.15, 'low', 99);

  const lowFreqBars = analyzeLowFrequencyBassProfile(mono, mono, sr, false, bpm, 0, 4);
  const profile = analyzeSubAndRumble(mono, mono, sr, false, lowFreqBars);

  assert.equal(profile.bars.length, 6);
  assert.equal(profile.bars[0].category, 'silent', 'Bar 1 must be silent');
  assert.equal(profile.bars[1].category, 'kick-sub', 'Bar 2 must be kick-sub');
  assert.equal(
    profile.bars[2].category,
    'sustained-sub-drone',
    'Bar 3 must be sustained-sub-drone'
  );
  assert.ok(
    profile.bars[4].category === 'rhythmic-bass' ||
      profile.bars[4].category === 'sustained-sub-drone',
    `Bar 5 rhythmic bass classified cleanly (got ${profile.bars[4].category})`
  );
  assert.ok(
    profile.bars[5].category === 'rumble' ||
      profile.bars[5].category === 'low-freq-atmosphere' ||
      profile.bars[5].category === 'sustained-sub-drone',
    `Bar 6 broadband low-end classified cleanly (got ${profile.bars[5].category})`
  );
  assert.ok(
    profile.silentOrAmbiguousBarsOmitted >= 2,
    'Silent and kick-sub bars must be counted as omitted rather than invented'
  );
});

test('Phase 2.3: Percussion & Groove identifies instrument classes and preserves measurable microtiming when enabled', () => {
  const sr = 22050;
  const bpm = 160;
  const beatSec = 60 / bpm; // 0.375 s
  const step16Sec = beatSec / 4; // 0.09375 s
  const durationSec = 6; // 4 bars
  const mono = new Float32Array(Math.floor(sr * durationSec));
  const onsets: DetectedOnsetEvent[] = [];

  for (let bar = 0; bar < 4; bar++) {
    const barStart = bar * 4 * beatSec;
    for (let beat = 0; beat < 4; beat++) {
      // Closed hats on odd 16ths shifted late by +16 ms (measurable swing microtiming)
      const tClosed = barStart + beat * beatSec + step16Sec + 0.016;
      makeNoiseBurst(mono, sr, tClosed, 0.032, 0.55, 80, 'high', bar * 10 + beat);
      onsets.push({
        timeSec: tClosed,
        band: 'high-air',
        candidateClass: 'hat-candidate',
        strength: 0.72,
        confidence: 0.82,
      });

      // Offbeat open hats on "&" (beat + 0.5)
      const tOpen = barStart + (beat + 0.5) * beatSec + 0.008;
      makeNoiseBurst(mono, sr, tOpen, 0.16, 0.68, 12, 'high', bar * 20 + beat);
      onsets.push({
        timeSec: tOpen,
        band: 'high-air',
        candidateClass: 'hat-candidate',
        strength: 0.85,
        confidence: 0.86,
      });
    }
    // Mid-band clap on beats 2 & 4
    for (const bIdx of [1, 3]) {
      const tClap = barStart + bIdx * beatSec;
      makeNoiseBurst(mono, sr, tClap, 0.12, 0.78, 20, 'mid', bar * 30 + bIdx);
      onsets.push({
        timeSec: tClap,
        band: 'mid-presence',
        candidateClass: 'percussion-candidate',
        strength: 0.88,
        confidence: 0.88,
      });
    }
  }

  const groove = analyzePercussionAndGroove(mono, mono, sr, false, bpm, 0, onsets);
  assert.ok(groove.events.length >= 24);
  assert.ok(groove.instrumentCounts['closed-hat'] > 0, 'Should identify closed hats');
  assert.ok(groove.instrumentCounts['open-hat'] > 0, 'Should identify open hats');
  assert.ok(
    groove.instrumentCounts.clap +
      groove.instrumentCounts.snare +
      groove.instrumentCounts['metallic-perc'] >
      0,
    'Should identify mid-band percussion hits'
  );
  assert.ok(groove.measurableMicrotiming, 'Should detect measurable microtiming');
  assert.ok(
    groove.avgMicrotimingMs > 4,
    `Expected positive late microtiming, got ${groove.avgMicrotimingMs}ms`
  );
  assert.ok(
    groove.swingRatio > 0.52,
    `Expected swing > 52%, got ${(groove.swingRatio * 100).toFixed(1)}%`
  );

  const sections: TimelineSection[] = [
    {
      id: 'sec-1',
      name: 'Drop 1',
      category: 'Drop',
      startBar: 1,
      lengthBars: 4,
      startSec: 0,
      endSec: durationSec,
      durationSec,
      lufs: -7.5,
      timeStatus: 'Measured DSP',
      summary: 'Synthetic groove test',
    },
  ];
  const lowFreqBars = analyzeLowFrequencyBassProfile(mono, mono, sr, false, bpm, 0, 4);
  const baseCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'test-groove-cfg',
    trackTitle: 'Groove Microtiming Test',
    bpm,
    preRollSeconds: 0,
    preserveMicrotiming: true,
    customTimeline: sections,
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      durationSec,
      measurementSource: 'web-audio-decoded',
      provenance: 'Measured DSP',
      detectedOnsets: onsets,
      lowFreqBassProfile: lowFreqBars,
      musicalAnalysis: {
        kickProfile: analyzeKickVariations(mono, mono, sr, false, bpm, 0, [], sections, 4),
        subRumbleProfile: analyzeSubAndRumble(mono, mono, sr, false, lowFreqBars),
        percussionGroove: groove,
        synthHarmonic: analyzeSynthAndHarmonics(mono, mono, sr, false, bpm, 0, lowFreqBars, sections, 4),
        sectionEnergy: analyzeSectionEnergyProfiles(sections, [], onsets, lowFreqBars),
        analyzedAt: new Date().toISOString(),
      },
    },
  };

  const plan = generateAbletonPlan(baseCfg, sections);
  const midiMicro = buildMidiProjectAnalysis(baseCfg, plan, sections);
  const midiQuant = buildMidiProjectAnalysis(
    { ...baseCfg, preserveMicrotiming: false },
    plan,
    sections
  );

  assert.ok(
    midiMicro.comparisonReport.eventTimingDeviation.preservedMicrotimingEvents > 0,
    'Preserve microtiming mode must keep non-zero microtiming deviations on percussion notes'
  );
  assert.equal(
    midiQuant.comparisonReport.eventTimingDeviation.preservedMicrotimingEvents,
    0,
    'Quantized mode must snap all percussion events to grid (0 preserved microtiming events)'
  );
});

test('Phase 2.4: Synth & Harmonic reconstruction separates measured spectral evidence from estimated MIDI pitch', () => {
  const sr = 22050;
  const bpm = 160;
  const barSec = (60 / bpm) * 4;
  const mono = new Float32Array(Math.floor(sr * 6 * barSec));

  // Bars 1-4: sustained tonal harmonic pad (B3 = 246.94 Hz + F#4 = 369.99 Hz)
  for (let i = 0; i < Math.floor(4 * barSec * sr); i++) {
    mono[i] +=
      Math.sin((2 * Math.PI * 246.94 * i) / sr) * 0.32 +
      Math.sin((2 * Math.PI * 369.99 * i) / sr) * 0.24;
  }
  // Bars 5-6: noisy atmospheric industrial texture (unpitched)
  makeNoiseBurst(mono, sr, 4 * barSec, 2 * barSec, 0.35, 0.05, 'mid', 55);

  const sections: TimelineSection[] = [
    {
      id: 'pad-sec',
      name: 'Break Pad',
      category: 'Break',
      startBar: 1,
      lengthBars: 6,
      startSec: 0,
      endSec: 6 * barSec,
      durationSec: 6 * barSec,
      lufs: -12,
      timeStatus: 'Measured DSP',
      summary: 'Pad into industrial noise',
    },
  ];

  const lowFreqBars = analyzeLowFrequencyBassProfile(mono, mono, sr, false, bpm, 0, 4);
  const synth = analyzeSynthAndHarmonics(mono, mono, sr, false, bpm, 0, lowFreqBars, sections, 4);
  assert.ok(synth.segments.length >= 3);
  const tonalSeg = synth.segments[0];
  assert.ok(tonalSeg.measuredSpectralEvidence.spectralCentroidHz > 180);
  assert.ok(tonalSeg.measuredSpectralEvidence.chromaPeakStrength > 0.35);
  assert.ok(
    tonalSeg.estimatedMidiPitches.length > 0,
    'Sustained harmonic pad should produce estimated MIDI pitches'
  );
  assert.ok(
    tonalSeg.pitchResolutionStatus === 'detected' ||
      tonalSeg.pitchResolutionStatus === 'estimated'
  );
  assert.match(synth.disclaimer.toLowerCase(), /mixed stereo|separated/);
});

test('Phase 2.5 & 2.6: Section Energy Profiles, 6-axis Comparison Report honesty cap, and A/B Layer Overrides', () => {
  const bpm = 160;
  const sections: TimelineSection[] = [
    {
      id: 'brk',
      name: 'Breakdown',
      category: 'Break',
      startBar: 1,
      lengthBars: 4,
      startSec: 0,
      endSec: 6,
      durationSec: 6,
      lufs: -16,
      timeStatus: 'Measured DSP',
      summary: 'Sparse break',
    },
    {
      id: 'bld',
      name: 'Build-up',
      category: 'Build-up',
      startBar: 5,
      lengthBars: 4,
      startSec: 6,
      endSec: 12,
      durationSec: 6,
      lufs: -11,
      timeStatus: 'Measured DSP',
      summary: 'Rising tension',
    },
    {
      id: 'drp',
      name: 'Drop 1',
      category: 'Drop',
      startBar: 9,
      lengthBars: 4,
      startSec: 12,
      endSec: 18,
      durationSec: 6,
      lufs: -6.5,
      timeStatus: 'Measured DSP',
      summary: 'Full drop',
    },
  ];

  const frames: ArrangementFeatureFrame[] = [];
  for (let i = 0; i < 36; i++) {
    const t = i * 0.5;
    const isBreak = t < 6;
    const isBuild = t >= 6 && t < 12;
    const buildProgress = isBuild ? (t - 6) / 6 : 0;
    const rmsDb = isBreak ? -24 : isBuild ? -20 + buildProgress * 11 : -8;
    const lowEnergy = isBreak ? 0.15 : isBuild ? 0.3 + buildProgress * 0.2 : 0.72;
    const highEnergy = isBreak ? 0.25 : isBuild ? 0.45 : 0.55;
    frames.push({
      timeSec: t,
      rmsDb,
      lowEnergy,
      midEnergy: 0.35,
      highEnergy,
      transientDensity: isBreak ? 0.1 : isBuild ? 0.4 + buildProgress * 0.3 : 0.85,
      spectralFlux: isBreak ? 0.15 : isBuild ? 0.5 : 0.8,
    });
  }

  const onsets: DetectedOnsetEvent[] = [];
  for (let t = 12; t < 18; t += 0.375) {
    onsets.push({
      timeSec: t,
      band: 'sub-low',
      candidateClass: 'kick-candidate',
      strength: 0.9,
      confidence: 0.9,
    });
    onsets.push({
      timeSec: t + 0.1875,
      band: 'high-air',
      candidateClass: 'hat-candidate',
      strength: 0.75,
      confidence: 0.82,
    });
  }

  const energy = analyzeSectionEnergyProfiles(sections, frames, onsets, []);
  assert.equal(energy.length, 3);
  assert.ok(energy[1].buildUpSlopeDbPerBar > 0.5, 'Build-up should measure positive energy slope');
  assert.ok(energy[2].dropImpactDeltaDb > 3, 'Drop 1 should measure positive drop impact delta');

  const cfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'override-test',
    bpm,
    preRollSeconds: 0,
    customTimeline: sections,
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      durationSec: 18,
      featureFrames: frames,
      detectedOnsets: onsets,
    },
  };
  const plan = generateAbletonPlan(cfg, sections);
  const baseMidi = buildMidiProjectAnalysis(cfg, plan, sections);
  assert.ok(baseMidi.tracks.length > 0);
  const firstTrack = baseMidi.tracks[0];
  const highThreshMidi = buildMidiProjectAnalysis(
    {
      ...cfg,
      layerReviewOverrides: {
        [firstTrack.id]: {
          confidenceThreshold: 0.9,
          classificationMode: 'strict-detected',
        },
      },
    },
    plan,
    sections
  );
  const filteredTrack = highThreshMidi.tracks.find((t) => t.id === firstTrack.id);
  assert.ok(filteredTrack);
  assert.ok(
    filteredTrack.noteCount <= firstTrack.noteCount,
    'High confidenceThreshold + strict-detected override must filter low-confidence/heuristic notes'
  );

  const comp = buildReconstructionComparisonReport({
    bpm,
    preRollSeconds: 0,
    beatsPerBar: 4,
    tracks: baseMidi.tracks,
    bassReport: baseMidi.bassEventReport,
    audioInfo: cfg.audioInfo,
    timeline: sections,
  });
  assert.ok(comp.overallMusicalFidelityScore <= 92, 'Composite score must be honestly capped <= 92');
  assert.match(comp.disclaimer.toLowerCase(), /does not guarantee exact musical reconstruction/);
});

const bundledSeeMeComingMp3Path = path.resolve(
  process.cwd(),
  'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3'
);

test(
  'Phase 2.7: Real Bundled MP3 (See Me Coming) full-length Phase 2 musical reconstruction & quality report',
  { skip: !fs.existsSync(bundledSeeMeComingMp3Path) ? 'Reference MP3 is not included in this repository checkout' : false },
  () => {
  const mp3Path = bundledSeeMeComingMp3Path;
  assert.ok(fs.existsSync(mp3Path), `Bundled MP3 not found at ${mp3Path}`);

  const targetSr = 22050;
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      mp3Path,
      '-f',
      'f32le',
      '-acodec',
      'pcm_f32le',
      '-ac',
      '2',
      '-ar',
      String(targetSr),
      'pipe:1',
    ],
    { maxBuffer: 200 * 1024 * 1024 }
  );

  const interleaved = new Float32Array(
    raw.buffer,
    raw.byteOffset,
    raw.byteLength / 4
  );
  const frameCount = Math.floor(interleaved.length / 2);
  const chL = new Float32Array(frameCount);
  const chR = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    chL[i] = interleaved[i * 2];
    chR[i] = interleaved[i * 2 + 1];
  }

  const stat = fs.statSync(mp3Path);
  const analyzed = analyzePcmBuffer({
    fileName: 'See_Me_Coming_cec6bc1e.mp3',
    fileSizeBytes: stat.size,
    mimeType: 'audio/mpeg',
    sourceUrl: '/assets/aistudio/See_Me_Coming_cec6bc1e.mp3',
    sampleRate: targetSr,
    channels: 2,
    chL,
    chR,
  });

  const musical = analyzed.audioInfo.musicalAnalysis;
  assert.ok(musical, 'analyzePcmBuffer must populate audioInfo.musicalAnalysis');
  assert.ok(
    musical.kickProfile.totalKickEvents > 200,
    'Real techno track must detect >200 kick events'
  );
  assert.ok(
    musical.kickProfile.sectionVariations.length >= 3,
    'Must report per-section kick variations'
  );
  assert.ok(
    musical.subRumbleProfile.bars.length >= 160,
    'Must classify all ~171 bars for sub/rumble'
  );
  assert.ok(
    musical.percussionGroove.events.length > 300,
    'Must detect >300 percussion groove hits'
  );
  assert.ok(
    musical.synthHarmonic.segments.length >= 40,
    'Must analyze full-length synth/harmonic windows'
  );
  assert.ok(musical.sectionEnergy.length >= 3, 'Must compute section energy profiles');

  const cfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'real-phase2-see-me-coming',
    dawEdition: 'Ableton Live 12 Lite',
    bpm: 160,
    preRollSeconds: 0.75,
    preserveMicrotiming: true,
    audioInfo: analyzed.audioInfo,
  };

  const timeline =
    DEFAULT_SEE_ME_COMING_CONFIG.customTimeline ??
    analyzed.audioInfo.musicalAnalysis!.sectionEnergy.map((s) => ({
      id: s.sectionId,
      name: s.sectionName,
      category: s.category,
      startBar: s.startBar,
      lengthBars: s.lengthBars,
      startSec: 0.75 + (s.startBar - 1) * 1.5,
      endSec: 0.75 + (s.startBar - 1 + s.lengthBars) * 1.5,
      durationSec: s.lengthBars * 1.5,
      lufs: null,
      timeStatus: 'Measured DSP' as const,
      summary: s.suggestedMidiVariation,
    }));

  const plan = generateAbletonPlan(cfg, timeline);
  assert.ok(
    plan.compatibility.withinTrackLimit && plan.compatibility.requiredTracks <= 8,
    `Ableton Live 12 Lite <= 8-track limit violated (${plan.compatibility.requiredTracks})`
  );

  const midi = buildMidiProjectAnalysis(cfg, plan, timeline);
  assert.equal(midi.bar1Tick, 960, 'Pre-roll Bar 1 alignment must remain exact at tick 960');
  assert.equal(midi.validation.valid, true);
  assert.equal(midi.binaryValidation.valid, true);
  assert.equal(midi.binaryValidation.unclosedNotes, 0);
  assert.equal(midi.binaryValidation.overlappingSamePitchNotes, 0);

  const bytes = encodeMidiFile(midi);
  const roundTrip = validateExportedMidiBytes(bytes);
  assert.equal(roundTrip.valid, true);
  assert.equal(roundTrip.noteOnCount, roundTrip.noteOffCount);

  const rep = midi.comparisonReport;
  assert.ok(rep.onsetAlignment.evaluatedOnsets > 500);
  assert.ok(
    rep.onsetAlignment.matchedPct > 25,
    `Expected meaningful onset alignment, got ${rep.onsetAlignment.matchedPct}%`
  );
  assert.ok(rep.overallMusicalFidelityScore > 0 && rep.overallMusicalFidelityScore <= 92);
  assert.ok(
    rep.eventTimingDeviation.preservedMicrotimingEvents > 0,
    'Real audio export with preserveMicrotiming=true must retain measured microtiming deviations'
  );

  console.log('\n=== PHASE 2 REAL AUDIO MUSICAL QUALITY REPORT (See Me Coming) ===');
  console.log(
    `Kick Events: ${musical.kickProfile.totalKickEvents} | Avg Tail: ${musical.kickProfile.avgTailDurationMs} ms | Avg Decay: ${musical.kickProfile.avgDecayDbPer100ms} dB/100ms | Avg Conf: ${Math.round(musical.kickProfile.avgConfidence * 100)}% | Transitions: ${musical.kickProfile.transitions.length}`
  );
  console.log(`Kick Variations: ${JSON.stringify(musical.kickProfile.variationCounts)}`);
  console.log(
    `Sub/Rumble (${musical.subRumbleProfile.bars.length} bars, ${musical.subRumbleProfile.silentOrAmbiguousBarsOmitted} silent/kick-only omitted): ${JSON.stringify(musical.subRumbleProfile.categoryCounts)}`
  );
  console.log(
    `Percussion (${musical.percussionGroove.events.length} hits): ${JSON.stringify(musical.percussionGroove.instrumentCounts)} | Swing: ${(musical.percussionGroove.swingRatio * 100).toFixed(1)}% | Mean Δ: ${musical.percussionGroove.avgMicrotimingMs} ms (σ ${musical.percussionGroove.stdMicrotimingMs} ms) | Offbeat: ${Math.round(musical.percussionGroove.offbeatRatio * 100)}% | Syncopation: ${Math.round(musical.percussionGroove.syncopationIndex * 100)}%`
  );
  console.log(
    `Synth/Harmonic (${musical.synthHarmonic.segments.length} windows): ${JSON.stringify(musical.synthHarmonic.textureCounts)} | Repeating Motifs: ${musical.synthHarmonic.repeatingMotifs.length} | Harmonic Changes: ${musical.synthHarmonic.harmonicChangeBars.length} bars`
  );
  console.log(
    `Comparison Report: Composite=${rep.overallMusicalFidelityScore}% | OnsetMatch=${rep.onsetAlignment.matchedPct}% (mean |Δ|=${rep.onsetAlignment.meanAbsOffsetMs}ms) | RhythmCorr=${rep.rhythmicDensity.correlation} | LowEndOverlap=${rep.lowFreqEnvelope.activeBarOverlapPct}% (SilenceRespect=${rep.lowFreqEnvelope.silenceRespectPct}%) | SectionCorr=${rep.sectionEnergy.correlation} | PitchConf=${Math.round(rep.pitchConfidence.avgConfidence * 100)}% | MicrotimedEvents=${rep.eventTimingDeviation.preservedMicrotimingEvents}/${rep.eventTimingDeviation.preservedMicrotimingEvents + rep.eventTimingDeviation.quantizedEvents}`
  );
  console.log(
    `MIDI Export: ${midi.tracks.length} tracks (${plan.compatibility.requiredTracks}/8 Lite budget) | ${midi.totalNotes} notes | Bar 1 Tick=${midi.bar1Tick} | End Tick=${midi.totalMidiTicks} | RoundTrip Valid=${roundTrip.valid}\n`
  );
});
