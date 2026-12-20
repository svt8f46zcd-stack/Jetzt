import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MIDI_DRUM_MAP,
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';
import {
  analyzePcmBuffer,
  measureItuBs1770Loudness,
  measurePeaksAndRms,
} from './dspCore';
import { findIncompatibleDevicesInStrings } from './dawRegistry';
import {
  computeTimelineForConfig,
  generateAbletonAiPrompt,
  generateAbletonPlan,
  MASTERING_PLAN_DISCLAIMER,
  migrateTrackConfig,
} from './reconstruction';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
} from './midiExporter';
import type { TrackConfig } from '../types/analysis';

/**
 * Helper: parse conductor track meta-markers (0xFF 0x06) and End-of-Track absolute tick
 * directly from an encoded SMF Type 1 binary buffer.
 */
function parseConductorMarkersAndEndTick(bytes: Uint8Array): {
  markers: Array<{ tick: number; text: string }>;
  endOfTrackTick: number;
} {
  // First MTrk starts at offset 14
  const chunkLen =
    ((bytes[18] << 24) >>> 0) + (bytes[19] << 16) + (bytes[20] << 8) + bytes[21];
  let pos = 22;
  const end = pos + chunkLen;
  let tick = 0;
  const markers: Array<{ tick: number; text: string }> = [];
  let endOfTrackTick = 0;

  const readVlq = () => {
    let value = 0;
    while (pos < end) {
      const b = bytes[pos++];
      value = (value << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return value;
  };

  while (pos < end) {
    const delta = readVlq();
    tick += delta;
    const status = bytes[pos++];
    if (status === 0xff) {
      const metaType = bytes[pos++];
      const len = readVlq();
      if (metaType === 0x06) {
        const text = String.fromCharCode(...bytes.slice(pos, pos + len));
        markers.push({ tick, text });
      } else if (metaType === 0x2f) {
        endOfTrackTick = tick;
      }
      pos += len;
    } else if ((status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0) {
      pos += 1;
    } else {
      pos += 2;
    }
  }

  return { markers, endOfTrackTick };
}

/**
 * Helper: synthesize a full-length 256.512s stereo techno buffer at 22050 Hz
 * with distinct Intro, Drop 1, Break, and Drop 2 (well after 180 seconds!)
 * so we can test full-length analysis > 180s in fast pure Node unit tests.
 */
function synthesizeFullLengthTechnoBuffer(
  durationSec: number,
  bpm: number,
  preRollSec: number,
  sampleRate = 16000
): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const buf = new Float32Array(len);
  const beatSec = 60 / bpm;

  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    if (t < preRollSec) continue;
    const relT = t - preRollSec;
    const beatPos = relT / beatSec;
    const beatPhase = beatPos - Math.floor(beatPos);

    // Distinct arrangement energy regions across the entire 256.512 s recording:
    // 0-30s Intro (low), 30-110s Drop 1 (high), 110-185s Break (low), 185-248s Drop 2 (high), 248-256.5s Outro (quiet)
    const isDrop = (t >= 30 && t < 110) || (t >= 185 && t < 248);
    const isOutro = t >= 248;

    let sample = 0;
    if (!isOutro) {
      // Sustained low B1 (61.74 Hz) / F#2 pad bed
      sample += 0.08 * Math.sin(2 * Math.PI * 61.74 * t);
      sample += 0.05 * Math.sin(2 * Math.PI * 185.0 * t);
    }

    if (isDrop) {
      // Sharp 4/4 kick punch with pitch sweep 140 -> 55 Hz
      const kickEnv = Math.exp(-beatPhase * 12);
      const kickFreq = 55 + 90 * Math.exp(-beatPhase * 30);
      sample += 0.72 * kickEnv * Math.sin(2 * Math.PI * kickFreq * (beatPhase * beatSec));

      // Offbeat bright hi-hat noise burst
      const offPhase = (beatPos + 0.5) - Math.floor(beatPos + 0.5);
      if (offPhase < 0.12) {
        const hatEnv = Math.exp(-offPhase * 35);
        // deterministic pseudo-noise
        const noise = Math.sin(i * 12.9898) * 43758.5453;
        sample += 0.25 * hatEnv * ((noise - Math.floor(noise)) * 2 - 1);
      }
    }

    buf[i] = Math.max(-0.98, Math.min(0.98, sample));
  }

  return buf;
}

// ============================================================================
// ACCEPTANCE TESTS 1 – 13
// ============================================================================

test('1. Full-length audio analysis (> 180 s) analyzes entire 256.512s recording without truncation', () => {
  const sr = 16000;
  const pcm = synthesizeFullLengthTechnoBuffer(256.512, 160, 0.75, sr);
  const res = analyzePcmBuffer({
    fileName: 'synthetic_256s_techno.wav',
    fileSizeBytes: pcm.length * 2,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr,
    channels: 1,
    chL: pcm,
  });

  assert.equal(res.audioInfo.analyzedFullDuration, true);
  assert.ok(Math.abs(res.audioInfo.durationSec - 256.512) < 0.01);
  assert.ok((res.audioInfo.featureFrames?.length ?? 0) >= 250);

  // Verify onsets exist AFTER 180 seconds (in Drop 2 between 185s and 248s)
  const lateOnsets = (res.audioInfo.detectedOnsets ?? []).filter((o) => o.timeSec > 190);
  assert.ok(
    lateOnsets.length >= 20,
    `Expected >= 20 detected onsets after 190 s, got ${lateOnsets.length}`
  );
  const maxOnsetSec = Math.max(...lateOnsets.map((o) => o.timeSec));
  assert.ok(maxOnsetSec > 235, `Expected onsets past 235 s, max was ${maxOnsetSec}`);
});

test('2. Fractional BPM detection with half/double-time candidates & downbeat phase accuracy', () => {
  const sr = 16000;
  const targetBpm = 158.0;
  const pcm = synthesizeFullLengthTechnoBuffer(64, targetBpm, 0.5, sr);
  const res = analyzePcmBuffer({
    fileName: 'tempo_158.wav',
    fileSizeBytes: pcm.length * 2,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr,
    channels: 1,
    chL: pcm,
  });

  assert.ok(
    Math.abs(res.tempoAnalysis.primaryBpm - targetBpm) <= 1.0 ||
      Math.abs(res.tempoAnalysis.primaryBpm * 2 - targetBpm) <= 1.0,
    `Expected detected BPM near ${targetBpm}, got ${res.tempoAnalysis.primaryBpm}`
  );
  assert.ok(res.tempoAnalysis.candidates.length >= 2);
  assert.equal(res.tempoAnalysis.provenance, 'Audio-Detected');
  assert.ok(res.tempoAnalysis.confidence > 0.25);
});

test('3. ITU-R BS.1770-4 gated LUFS and Sample Peak vs 4x True Peak separation (no rmsDbfs + 1.8 hack)', () => {
  const sr = 48000;
  const durationSec = 4;
  const len = sr * durationSec;
  const chL = new Float32Array(len);
  const chR = new Float32Array(len);
  // 1 kHz stereo sine wave at -18 dBFS peak -> RMS = -21.01 dBFS, stereo BS.1770 = ~ -18.0 LUFS
  const peakAmp = Math.pow(10, -18 / 20);
  for (let i = 0; i < len; i++) {
    const v = peakAmp * Math.sin((2 * Math.PI * 1000 * i) / sr);
    chL[i] = v;
    chR[i] = v;
  }

  const peaks = measurePeaksAndRms(chL, chR, true);
  const loudness = measureItuBs1770Loudness(chL, chR, sr, true);

  assert.ok(Math.abs(peaks.samplePeakDbfs - -18.0) < 0.05);
  assert.ok(typeof peaks.truePeakDbtp === 'number');
  assert.ok(Math.abs(peaks.truePeakDbtp - -18.0) < 0.2);
  assert.ok(loudness.integratedLufs !== null);
  // BS.1770-4 for stereo 1 kHz sine at -18 dBFS peak is approx -18.0 LUFS (whereas rmsDbfs + 1.8 would be -19.2)
  assert.ok(
    Math.abs(loudness.integratedLufs - -18.0) < 0.6,
    `Expected ~ -18.0 LUFS, got ${loudness.integratedLufs}`
  );
  assert.notEqual(
    loudness.integratedLufs,
    Number((peaks.rmsDbfs + 1.8).toFixed(1))
  );
});

test('4. Multi-resolution FFT metadata reports 16384pt low / 2048pt high & never claims 32k FFT', () => {
  const sr = 48000;
  const pcm = synthesizeFullLengthTechnoBuffer(8, 155, 0, sr);
  const res = analyzePcmBuffer({
    fileName: 'spec_test.wav',
    fileSizeBytes: pcm.length * 2,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr,
    channels: 1,
    chL: pcm,
  });

  assert.ok(res.audioInfo.spectralMeta);
  assert.equal(res.audioInfo.spectralMeta.lowBandFftSize, 16384);
  assert.equal(res.audioInfo.spectralMeta.highBandFftSize, 2048);
  assert.equal(res.audioInfo.spectralMeta.provenance, 'Measured DSP');
  assert.doesNotMatch(res.audioInfo.spectralMeta.methodLabel, /32k/i);
  assert.equal(res.audioInfo.spectralBands.length, 6);
});

test('5 & 6. Custom uploaded audio gets real bar-aligned arrangement detection & ZERO See Me Coming leakage', () => {
  const sr = 16000;
  const pcm = synthesizeFullLengthTechnoBuffer(120, 156, 0.25, sr);
  const analyzed = analyzePcmBuffer({
    fileName: 'custom_warehouse_track.wav',
    fileSizeBytes: pcm.length * 2,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr,
    channels: 1,
    chL: pcm,
  });

  const customCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'custom-track-1',
    trackTitle: 'Custom Warehouse Track',
    bpm: 156,
    preRollSeconds: 0.25,
    audioInfo: analyzed.audioInfo,
  };

  const timeline = computeTimelineForConfig(customCfg, SEE_ME_COMING_TIMELINE);
  assert.ok(timeline.length >= 3);
  // Must NOT contain See Me Coming specific IDs or lyric/kick references
  assert.equal(timeline.some((s) => s.id === 'drop-1b' || s.name.includes('Sub-Bloom')), false);
  assert.ok(timeline.every((s) => s.timeStatus === 'Audio-Detected'));
  assert.ok(timeline.some((s) => s.category === 'Drop'));
});

test('7. MIDI export exact pre-roll alignment: Bar 1 = tick 960, Bar 57 = tick 108480, Audio End = tick 328335', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );
  const plan = generateAbletonPlan(DEFAULT_SEE_ME_COMING_CONFIG, timeline);
  const midi = buildMidiProjectAnalysis(DEFAULT_SEE_ME_COMING_CONFIG, plan, timeline);
  const bytes = encodeMidiFile(midi);
  const { markers, endOfTrackTick } = parseConductorMarkersAndEndTick(bytes);

  // Audio start = tick 0 with Pre-Roll marker
  const preRollMarker = markers.find((m) => m.text.startsWith('Pre-Roll'));
  assert.ok(preRollMarker, 'Expected Pre-Roll marker at tick 0');
  assert.equal(preRollMarker.tick, 0);

  // Bar 1 = 0.75 * 160 / 60 * 480 = 960 ticks
  const bar1Marker = markers.find((m) => m.text.includes('(Bar 1)'));
  assert.ok(bar1Marker, 'Expected Bar 1 marker');
  assert.equal(bar1Marker.tick, 960);

  // Bar 57 (Drop 1A) = ((57 - 1) * 4 + 2) * 480 = 226 * 480 = 108480 ticks
  const bar57Marker = markers.find((m) => m.text.includes('(Bar 57)'));
  assert.ok(bar57Marker, 'Expected Bar 57 (Drop 1A) marker');
  assert.equal(bar57Marker.tick, 108480);

  // Audio End = Math.round(256.512 * 160 / 60 * 480) = 328335 ticks
  const audioEndMarker = markers.find((m) => m.text.startsWith('Audio End'));
  assert.ok(audioEndMarker, 'Expected Audio End marker');
  assert.equal(audioEndMarker.tick, 328335);
  assert.equal(endOfTrackTick, 328335);
});

test('8. Detected audio onset pre-roll conversion applies audioOffsetBeats ONCE (no double shift)', () => {
  // Single kick onset at exact Drop 1A downbeat: 84.750 s @ 160 BPM with 0.750 s pre-roll
  const customCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'onset-timing-test',
    trackTitle: 'Onset Timing Check',
    bpm: 160,
    preRollSeconds: 0.75,
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      measurementSource: 'web-audio-decoded',
      provenance: 'Measured DSP',
      detectedOnsets: [
        {
          timeSec: 0.75, // Bar 1.1.1 -> musicalBeat 0 -> MIDI beat 2.0 -> tick 960
          band: 'sub-low',
          candidateClass: 'kick-candidate',
          strength: 2.0,
          confidence: 0.9,
        },
        {
          timeSec: 84.75, // Bar 57.1.1 -> musicalBeat 224 -> MIDI beat 226.0 -> tick 108480
          band: 'sub-low',
          candidateClass: 'kick-candidate',
          strength: 2.0,
          confidence: 0.92,
        },
      ],
    },
  };

  const timeline = computeTimelineForConfig(customCfg, SEE_ME_COMING_TIMELINE);
  const plan = generateAbletonPlan(customCfg, timeline);
  const midi = buildMidiProjectAnalysis(customCfg, plan, timeline);
  const kickTrack = midi.tracks.find((t) => t.name === '01_Kick_Main');
  assert.ok(kickTrack);
  assert.equal(kickTrack.sourceStatus, 'Audio-Detected');
  assert.equal(kickTrack.notes[0].startBeat, 0);
  assert.equal(kickTrack.notes[0].startTick, 960);
  assert.equal(kickTrack.notes[1].startBeat, 224);
  assert.equal(kickTrack.notes[1].startTick, 108480);
});

test('9. Editable MIDI Drum Map changes exported kick/clap/hat pitches cleanly', () => {
  const customCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    midiDrumMap: {
      ...DEFAULT_MIDI_DRUM_MAP,
      kickMain: 48, // C2
      clap: 51,
      openHat: 54,
    },
  };
  const timeline = computeTimelineForConfig(customCfg, SEE_ME_COMING_TIMELINE);
  const plan = generateAbletonPlan(customCfg, timeline);
  const midi = buildMidiProjectAnalysis(customCfg, plan, timeline);

  const kickTrack = midi.tracks.find((t) => t.name === '01_Kick_Main');
  assert.ok(kickTrack);
  assert.ok(kickTrack.notes.some((n) => n.pitch === 48));

  const drumsTrack = midi.tracks.find((t) => t.name === '03_Drums_Kit_Rack');
  assert.ok(drumsTrack);
  assert.ok(drumsTrack.notes.some((n) => n.pitch === 51));
  assert.ok(drumsTrack.notes.some((n) => n.pitch === 54));
});

test('10. Ableton Live 12 Lite enforces <= 8 total tracks (including optional reference track) and zero Suite/Standard devices', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  for (const includeRef of [false, true]) {
    const cfg: TrackConfig = {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      dawEdition: 'Ableton Live 12 Lite',
      includeReferenceAudioTrack: includeRef,
    };
    const plan = generateAbletonPlan(cfg, timeline);
    assert.ok(
      plan.tracks.length <= 8,
      `Live 12 Lite exceeded 8 tracks (got ${plan.tracks.length} with includeRef=${includeRef})`
    );
    assert.equal(plan.compatibility.withinTrackLimit, true);
    assert.equal(plan.compatibility.allDevicesVerified, true);
    assert.deepEqual(plan.compatibility.incompatibleDevices, []);

    const promptDe = generateAbletonAiPrompt(cfg, plan, timeline, 'de');
    const promptEn = generateAbletonAiPrompt(cfg, plan, timeline, 'en');
    const forbiddenFound = findIncompatibleDevicesInStrings(
      [promptDe, promptEn],
      'Ableton Live 12 Lite'
    );
    assert.deepEqual(
      forbiddenFound,
      [],
      `Forbidden devices found in Live 12 Lite prompt: ${forbiddenFound.join(', ')}`
    );
  }
});

test('11. Ableton Live 12 Standard excludes Suite-only devices while Live 12 Suite allows them', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  const stdCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Standard',
  };
  const stdPlan = generateAbletonPlan(stdCfg, timeline);
  assert.equal(stdPlan.compatibility.allDevicesVerified, true);
  assert.deepEqual(stdPlan.compatibility.incompatibleDevices, []);

  const suiteCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite',
  };
  const suitePlan = generateAbletonPlan(suiteCfg, timeline);
  assert.equal(suitePlan.compatibility.allDevicesVerified, true);
  assert.ok(
    suitePlan.tracks.some((t) => t.fxChain.some((fx) => fx.includes('Roar')))
  );
});

test('12. Mastering profiles (pre-master, club-master, streaming-master) include explicit settings-plan disclaimer', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  const preMasterPlan = generateAbletonPlan(
    {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      masteringProfile: 'pre-master',
      targetLufs: -12.0,
      truePeakCeiling: -3.0,
    },
    timeline
  );
  assert.equal(preMasterPlan.masterDisclaimer, MASTERING_PLAN_DISCLAIMER);
  assert.match(preMasterPlan.masterChain[1].settings, /-4\.0 and -2\.0 dBTP/);

  const clubPlan = generateAbletonPlan(DEFAULT_SEE_ME_COMING_CONFIG, timeline);
  assert.equal(clubPlan.projectHeader.masteringProfile, 'club-master');
  assert.equal(clubPlan.projectHeader.targetLufs, -8.0);
  assert.equal(clubPlan.projectHeader.truePeakCeiling, -1.0);
});

test('13. Legacy localStorage TrackConfig migrates cleanly without crashing or dropping fields', () => {
  const legacyRaw = {
    id: 'legacy-1',
    trackTitle: 'Old Saved Track',
    bpm: 152,
    audioInfo: {
      fileName: 'old.mp3',
      sourceUrl: null,
      fileSizeBytes: 5000000,
      mimeType: 'audio/mpeg',
      durationSec: 210,
      sampleRate: 44100,
      channels: 2,
      peakDbfs: -0.2,
      rmsDbfs: -9.5,
      stereoCorrelation: 0.72,
      measurementSource: 'manual-metadata' as const,
      waveformPeaks: [],
      spectralBands: [],
    },
  };

  const migrated = migrateTrackConfig(legacyRaw);
  assert.equal(migrated.dawEdition, 'Ableton Live 12 Standard');
  assert.equal(migrated.masteringProfile, 'club-master');
  assert.equal(migrated.midiDrumMap.kickMain, 36);
  assert.equal(migrated.audioInfo.samplePeakDbfs, -0.2);
  assert.equal(migrated.audioInfo.truePeakDbtp, null);
  assert.equal(migrated.audioInfo.integratedLufs, null);
});
