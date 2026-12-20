import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  DawEdition,
  KickLayerStrategy,
  MasteringProfile,
  TrackConfig,
} from '../types/analysis';
import {
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';
import {
  DEFAULT_DAW_EDITION,
  findIncompatibleDevicesInStrings,
  getDawProfile,
  getDeviceRegistryEntry,
  getDevicesForEdition,
  isDeviceAllowedInEdition,
  LIVE_12_EDITIONS,
  SUITE_ONLY_DEVICES,
  VERIFIED_ABLETON_DEVICE_REGISTRY,
} from './dawRegistry';
import {
  computeTimelineForConfig,
  generateAbletonAiPrompt,
  generateAbletonPlan,
  migrateTrackConfig,
} from './reconstruction';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  encodeSingleTrackMidi,
} from './midiExporter';
import { analyzePcmBuffer } from './dspCore';

test('Multi-Edition 1: All three Live 12 editions are selectable and Live Lite is NOT the default', () => {
  assert.deepEqual(LIVE_12_EDITIONS, [
    'Ableton Live 12 Lite',
    'Ableton Live 12 Standard',
    'Ableton Live 12 Suite',
  ]);
  assert.notEqual(DEFAULT_DAW_EDITION, 'Ableton Live 12 Lite');
  assert.equal(DEFAULT_DAW_EDITION, 'Ableton Live 12 Standard');
  assert.notEqual(DEFAULT_SEE_ME_COMING_CONFIG.dawEdition, 'Ableton Live 12 Lite');
  assert.equal(DEFAULT_SEE_ME_COMING_CONFIG.dawEdition, 'Ableton Live 12 Standard');

  for (const edition of LIVE_12_EDITIONS) {
    const profile = getDawProfile(edition);
    assert.equal(profile.edition, edition);
    assert.ok(profile.shortLabel.length > 0);
    assert.ok(profile.workflowSummary.length > 10);
    assert.ok(getDevicesForEdition(edition).length >= 20);
  }
});

test('Multi-Edition 2: Selected edition persists cleanly across JSON serialization and config migration', () => {
  for (const edition of LIVE_12_EDITIONS) {
    const saved: TrackConfig = {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      id: `project-${edition.toLowerCase().replace(/\s+/g, '-')}`,
      dawEdition: edition,
    };
    const serialized = JSON.stringify(saved);
    const parsed = JSON.parse(serialized) as TrackConfig;
    const restored = migrateTrackConfig(parsed);
    assert.equal(restored.dawEdition, edition);
  }
});

test('Multi-Edition 3: Verified device registry covers all required Ableton stock devices with full metadata', () => {
  const requiredDevices = [
    'EQ Eight',
    'Compressor',
    'Glue Compressor',
    'Saturator',
    'Drum Buss',
    'Roar',
    'Operator',
    'Wavetable',
    'Drift',
    'Simpler',
    'Sampler',
    'Auto Filter',
    'Auto Pan',
    'Utility',
    'Reverb',
    'Hybrid Reverb',
    'Echo',
    'Delay',
    'Limiter',
  ];

  for (const name of requiredDevices) {
    const entry = getDeviceRegistryEntry(name);
    assert.ok(entry, `Missing required device in registry: ${name}`);
    assert.ok(entry.category.length > 0);
    assert.ok(entry.supportedEditions.length > 0);
    assert.ok(['MIDI', 'Audio', 'MIDI & Audio'].includes(entry.compatibility));
    assert.ok(entry.relevantParameters.length >= 2);
    assert.ok(['verified', 'version-dependent', 'uncertain'].includes(entry.availabilityStatus));
    assert.ok(entry.verificationSource.length > 10);
  }

  // Verify tier boundaries accurately
  assert.equal(isDeviceAllowedInEdition('Drift', 'Ableton Live 12 Lite'), true);
  assert.equal(isDeviceAllowedInEdition('Auto Pan', 'Ableton Live 12 Lite'), true);
  assert.equal(isDeviceAllowedInEdition('EQ Eight', 'Ableton Live 12 Lite'), false);
  assert.equal(isDeviceAllowedInEdition('Glue Compressor', 'Ableton Live 12 Lite'), false);
  assert.equal(isDeviceAllowedInEdition('Drum Buss', 'Ableton Live 12 Lite'), false);

  assert.equal(isDeviceAllowedInEdition('EQ Eight', 'Ableton Live 12 Standard'), true);
  assert.equal(isDeviceAllowedInEdition('Glue Compressor', 'Ableton Live 12 Standard'), true);
  assert.equal(isDeviceAllowedInEdition('Drum Buss', 'Ableton Live 12 Standard'), true);
  assert.equal(isDeviceAllowedInEdition('Roar', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Operator', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Wavetable', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Sampler', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Hybrid Reverb', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Echo', 'Ableton Live 12 Standard'), false);

  assert.equal(isDeviceAllowedInEdition('Roar', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Operator', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Wavetable', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Sampler', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Hybrid Reverb', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Echo', 'Ableton Live 12 Suite'), true);

  // Version-dependent / M4L items must be explicitly tagged rather than falsely marked unreserved
  const dsKick = getDeviceRegistryEntry('DS Kick');
  assert.equal(dsKick?.availabilityStatus, 'version-dependent');
  assert.ok(VERIFIED_ABLETON_DEVICE_REGISTRY.length >= 40);
});

test('Multi-Edition 4: Track limits apply ONLY to Live 12 Lite; Standard and Suite are unrestricted with explicit Audio+MIDI counts', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  for (const includeRef of [false, true]) {
    const litePlan = generateAbletonPlan(
      {
        ...DEFAULT_SEE_ME_COMING_CONFIG,
        dawEdition: 'Ableton Live 12 Lite',
        includeReferenceAudioTrack: includeRef,
      },
      timeline
    );
    assert.equal(litePlan.compatibility.maxTracks, 8);
    assert.ok(litePlan.compatibility.requiredTracks <= 8);
    assert.equal(litePlan.compatibility.withinTrackLimit, true);
    assert.equal(
      litePlan.compatibility.audioTrackCount + litePlan.compatibility.midiTrackCount,
      litePlan.compatibility.requiredTracks
    );
    assert.ok(litePlan.compatibility.audioTrackCount >= (includeRef ? 3 : 2));
    assert.ok(litePlan.compatibility.midiTrackCount >= 4);

    const stdPlan = generateAbletonPlan(
      {
        ...DEFAULT_SEE_ME_COMING_CONFIG,
        dawEdition: 'Ableton Live 12 Standard',
        includeReferenceAudioTrack: includeRef,
      },
      timeline
    );
    assert.equal(stdPlan.compatibility.maxTracks, null);
    assert.ok(stdPlan.compatibility.requiredTracks > 8, 'Standard must NOT be capped at 8 tracks');
    assert.equal(stdPlan.compatibility.withinTrackLimit, true);
    assert.equal(
      stdPlan.compatibility.audioTrackCount + stdPlan.compatibility.midiTrackCount,
      stdPlan.compatibility.requiredTracks
    );

    const suitePlan = generateAbletonPlan(
      {
        ...DEFAULT_SEE_ME_COMING_CONFIG,
        dawEdition: 'Ableton Live 12 Suite',
        includeReferenceAudioTrack: includeRef,
      },
      timeline
    );
    assert.equal(suitePlan.compatibility.maxTracks, null);
    assert.ok(suitePlan.compatibility.requiredTracks > 8, 'Suite must NOT be capped at 8 tracks');
    assert.equal(suitePlan.compatibility.withinTrackLimit, true);
    assert.equal(
      suitePlan.compatibility.audioTrackCount + suitePlan.compatibility.midiTrackCount,
      suitePlan.compatibility.requiredTracks
    );
  }
});

test('Multi-Edition 5: Zero incompatible devices across full matrix (3 editions x 3 kick strategies x 3 mastering profiles) and Suite uses verified Suite-only devices', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );
  const strategies: KickLayerStrategy[] = [
    'two-layer-tok-tail',
    'drum-synth-roar',
    'single-resampled-audio',
  ];
  const masteringProfiles: MasteringProfile[] = [
    'pre-master',
    'club-master',
    'streaming-master',
  ];

  for (const edition of LIVE_12_EDITIONS) {
    for (const kickStrategy of strategies) {
      for (const masteringProfile of masteringProfiles) {
        const cfg: TrackConfig = {
          ...DEFAULT_SEE_ME_COMING_CONFIG,
          dawEdition: edition,
          kickStrategy,
          masteringProfile,
        };
        const plan = generateAbletonPlan(cfg, timeline);
        assert.equal(
          plan.compatibility.allDevicesVerified,
          true,
          `Incompatible devices in ${edition} / ${kickStrategy} / ${masteringProfile}: ${plan.compatibility.incompatibleDevices.join(', ')}`
        );
        assert.deepEqual(plan.compatibility.incompatibleDevices, []);

        const promptEn = generateAbletonAiPrompt(cfg, plan, timeline, 'en');
        const promptDe = generateAbletonAiPrompt(cfg, plan, timeline, 'de');
        const promptViolations = findIncompatibleDevicesInStrings([promptEn, promptDe], edition);
        assert.deepEqual(
          promptViolations,
          [],
          `Incompatible devices leaked into ${edition} prompt: ${promptViolations.join(', ')}`
        );
      }
    }
  }

  // Standard must use Standard-tier stock devices and zero Suite-only devices
  const stdPlan = generateAbletonPlan(
    { ...DEFAULT_SEE_ME_COMING_CONFIG, dawEdition: 'Ableton Live 12 Standard' },
    timeline
  );
  const stdAllDevices = new Set<string>([
    ...stdPlan.tracks.flatMap((t) => t.nativeDevices),
    ...stdPlan.masterChain.map((m) => m.device.split('(')[0].trim()),
  ]);
  assert.ok(stdAllDevices.has('EQ Eight'));
  assert.ok(stdAllDevices.has('Glue Compressor'));
  assert.ok(stdAllDevices.has('Drum Buss'));
  assert.ok(stdAllDevices.has('Multiband Dynamics'));
  assert.ok(stdAllDevices.has('Drift'));
  assert.ok(stdAllDevices.has('Simpler'));
  for (const suiteDev of SUITE_ONLY_DEVICES) {
    assert.equal(
      stdAllDevices.has(suiteDev),
      false,
      `Standard plan must not emit Suite-only device ${suiteDev}`
    );
  }

  // Suite must use verified Suite-only devices (not artificially simplified!)
  const suitePlan = generateAbletonPlan(
    { ...DEFAULT_SEE_ME_COMING_CONFIG, dawEdition: 'Ableton Live 12 Suite' },
    timeline
  );
  const suiteAllDevices = new Set<string>([
    ...suitePlan.tracks.flatMap((t) => t.nativeDevices),
    ...suitePlan.masterChain.map((m) => m.device.split('(')[0].trim()),
  ]);
  for (const expectedSuiteDevice of [
    'Roar',
    'Wavetable',
    'Operator',
    'Sampler',
    'Hybrid Reverb',
    'Echo',
    'DS Kick',
  ]) {
    assert.ok(
      suiteAllDevices.has(expectedSuiteDevice),
      `Live 12 Suite plan should leverage verified Suite device: ${expectedSuiteDevice}`
    );
  }
});

test('Multi-Edition 6: Audio analysis, arrangement detection, and MIDI generation are 100% edition-independent', () => {
  // 1) Reference preset comparison across all 3 editions
  const configs: Record<DawEdition, TrackConfig> = {
    'Ableton Live 12 Lite': {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      dawEdition: 'Ableton Live 12 Lite',
    },
    'Ableton Live 12 Standard': {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      dawEdition: 'Ableton Live 12 Standard',
    },
    'Ableton Live 12 Suite': {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      dawEdition: 'Ableton Live 12 Suite',
    },
    'Ableton Live 11 Suite': {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      dawEdition: 'Ableton Live 11 Suite',
    },
  };

  const liteTimeline = computeTimelineForConfig(
    configs['Ableton Live 12 Lite'],
    SEE_ME_COMING_TIMELINE
  );
  const stdTimeline = computeTimelineForConfig(
    configs['Ableton Live 12 Standard'],
    SEE_ME_COMING_TIMELINE
  );
  const suiteTimeline = computeTimelineForConfig(
    configs['Ableton Live 12 Suite'],
    SEE_ME_COMING_TIMELINE
  );

  assert.deepEqual(liteTimeline, stdTimeline);
  assert.deepEqual(stdTimeline, suiteTimeline);

  const liteMidi = buildMidiProjectAnalysis(
    configs['Ableton Live 12 Lite'],
    generateAbletonPlan(configs['Ableton Live 12 Lite'], liteTimeline),
    liteTimeline
  );
  const stdMidi = buildMidiProjectAnalysis(
    configs['Ableton Live 12 Standard'],
    generateAbletonPlan(configs['Ableton Live 12 Standard'], stdTimeline),
    stdTimeline
  );
  const suiteMidi = buildMidiProjectAnalysis(
    configs['Ableton Live 12 Suite'],
    generateAbletonPlan(configs['Ableton Live 12 Suite'], suiteTimeline),
    suiteTimeline
  );

  assert.deepEqual(liteMidi, stdMidi);
  assert.deepEqual(stdMidi, suiteMidi);
  assert.deepEqual(encodeMidiFile(liteMidi), encodeMidiFile(stdMidi));
  assert.deepEqual(encodeMidiFile(stdMidi), encodeMidiFile(suiteMidi));

  // Verify every single individual track .mid export is byte-identical too
  for (const track of liteMidi.tracks) {
    assert.deepEqual(
      encodeSingleTrackMidi(liteMidi, track.id),
      encodeSingleTrackMidi(stdMidi, track.id)
    );
    assert.deepEqual(
      encodeSingleTrackMidi(stdMidi, track.id),
      encodeSingleTrackMidi(suiteMidi, track.id)
    );
  }

  // 2) Real PCM DSP audio analysis path is also 100% edition-independent
  const sr = 16000;
  const durSec = 16;
  const totalSamples = sr * durSec;
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const beatSec = 60 / 160;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const beatPos = t % beatSec;
    const kick = Math.exp(-beatPos * 22) * Math.sin(2 * Math.PI * (55 + 110 * Math.exp(-beatPos * 45)) * beatPos) * 0.7;
    const sub = Math.sin(2 * Math.PI * 61.735 * t) * 0.25; // B1
    const sample = kick + sub;
    left[i] = sample;
    right[i] = sample;
  }

  const dsp = analyzePcmBuffer({
    fileName: 'synthetic_techno_160.wav',
    fileSizeBytes: totalSamples * 4,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr,
    channels: 2,
    chL: left,
    chR: right,
  });

  const baseAudioCfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'custom-audio-test',
    trackTitle: 'Synthetic Warehouse 160',
    bpm: 160,
    preRollSeconds: 0,
    audioInfo: dsp.audioInfo,
  };

  const decodedResults = LIVE_12_EDITIONS.map((edition) => {
    const cfg = { ...baseAudioCfg, dawEdition: edition };
    const tl = computeTimelineForConfig(cfg, SEE_ME_COMING_TIMELINE);
    const plan = generateAbletonPlan(cfg, tl);
    const midi = buildMidiProjectAnalysis(cfg, plan, tl);
    return { tl, midi, bytes: encodeMidiFile(midi) };
  });

  assert.deepEqual(decodedResults[0].tl, decodedResults[1].tl);
  assert.deepEqual(decodedResults[1].tl, decodedResults[2].tl);
  assert.deepEqual(decodedResults[0].midi, decodedResults[1].midi);
  assert.deepEqual(decodedResults[1].midi, decodedResults[2].midi);
  assert.deepEqual(decodedResults[0].bytes, decodedResults[1].bytes);
  assert.deepEqual(decodedResults[1].bytes, decodedResults[2].bytes);
});
