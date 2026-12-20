import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';
import {
  computeTimelineForConfig,
  generateAbletonPlan,
} from './reconstruction';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  encodeSingleTrackMidi,
} from './midiExporter';

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + len));
}

test('buildMidiProjectAnalysis generates exact pre-roll-aligned edition-independent MIDI for See Me Coming (Lite, Standard & Suite)', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  const liteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Lite' as const,
  };
  const stdConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Standard' as const,
  };
  const suiteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite' as const,
  };

  const liteMidi = buildMidiProjectAnalysis(
    liteConfig,
    generateAbletonPlan(liteConfig, timeline),
    timeline
  );
  const stdMidi = buildMidiProjectAnalysis(
    stdConfig,
    generateAbletonPlan(stdConfig, timeline),
    timeline
  );
  const suiteMidi = buildMidiProjectAnalysis(
    suiteConfig,
    generateAbletonPlan(suiteConfig, timeline),
    timeline
  );

  assert.equal(liteMidi.bpm, 160);
  assert.equal(liteMidi.ppq, 480);
  assert.equal(liteMidi.bar1Tick, 960);
  assert.equal(liteMidi.totalMidiTicks, 328335);
  assert.equal(liteMidi.validation.valid, true);
  assert.equal(liteMidi.tracks.length, 5);
  assert.ok(liteMidi.totalNotes > 400);

  // Edition-independent canonical MIDI: identical bytes across Lite, Standard, and Suite
  assert.deepEqual(encodeMidiFile(liteMidi), encodeMidiFile(stdMidi));
  assert.deepEqual(encodeMidiFile(stdMidi), encodeMidiFile(suiteMidi));

  // Generated MIDI must NEVER claim Exact Measured
  for (const t of liteMidi.tracks) {
    assert.notEqual(t.sourceStatus, 'Exact Measured');
    assert.equal(t.sourceStatus, 'Reference Preset');
  }

  const subTrack = suiteMidi.tracks.find((t) => t.name === '01_Sub_Drone_Bass');
  assert.ok(subTrack);
  assert.equal(subTrack.sourceStatus, 'Reference Preset');
  assert.ok(subTrack.notes.some((n) => n.noteName === 'B1' && n.pitch === 35));

  const drumRack = suiteMidi.tracks.find((t) => t.name === '03_Drums_Kit_Rack');
  assert.ok(drumRack);
  const snareNotes = drumRack.notes.filter((n) => n.pitch === DEFAULT_SEE_ME_COMING_CONFIG.midiDrumMap.snare);
  assert.ok(snareNotes.length > 0);
  const snareVels = snareNotes.map((n) => n.velocity);
  assert.ok(Math.max(...snareVels) > Math.min(...snareVels));

  const openHatNotes = drumRack.notes.filter((n) => n.pitch === DEFAULT_SEE_ME_COMING_CONFIG.midiDrumMap.openHat);
  assert.ok(openHatNotes.length > 0);
  assert.ok(openHatNotes.every((n) => Math.abs((n.startBeat % 1) - 0.5) < 0.01));
});

test('buildMidiProjectAnalysis transposes pitches and adapts tracks to custom config', () => {
  const customConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite' as const,
    trackTitle: 'Acid Vault',
    bpm: 150,
    keyRoot: 'F',
    keyScale: 'Minor' as const,
    kickStrategy: 'single-resampled-audio' as const,
    modules: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.modules,
      'drums-percussion': false,
    },
  };
  const timeline = computeTimelineForConfig(customConfig, SEE_ME_COMING_TIMELINE);
  const plan = generateAbletonPlan(customConfig, timeline);
  const midi = buildMidiProjectAnalysis(customConfig, plan, timeline);

  assert.equal(midi.tracks.some((t) => t.group === 'DRUMS'), false);
  assert.equal(midi.tracks.some((t) => t.name === '03_Kick_Main_Resampled'), false);

  const subTrack = midi.tracks.find((t) => t.name === '01_Sub_Drone_Bass');
  assert.ok(subTrack);
  assert.ok(subTrack.notes.some((n) => n.noteName === 'F1' && n.pitch === 29));
});

test('encodeMidiFile produces a valid binary SMF Type 1 (.mid) file with exact tempo & MTrk chunks', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );
  const plan = generateAbletonPlan(DEFAULT_SEE_ME_COMING_CONFIG, timeline);
  const midi = buildMidiProjectAnalysis(DEFAULT_SEE_ME_COMING_CONFIG, plan, timeline);
  const bytes = encodeMidiFile(midi);

  assert.equal(readAscii(bytes, 0, 4), 'MThd');
  assert.equal(readUint32BE(bytes, 4), 6);
  assert.equal(readUint16BE(bytes, 8), 1); // Type 1
  assert.equal(readUint16BE(bytes, 10), 1 + midi.tracks.length); // Conductor + N tracks
  assert.equal(readUint16BE(bytes, 12), 480); // PPQ

  let offset = 14;
  let chunkCount = 0;
  let foundTempo = false;
  const expectedUsPerQuarter = Math.round(60_000_000 / 160);

  while (offset < bytes.length) {
    assert.equal(readAscii(bytes, offset, 4), 'MTrk');
    const chunkLen = readUint32BE(bytes, offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLen;
    assert.ok(chunkEnd <= bytes.length);

    assert.equal(bytes[chunkEnd - 3], 0xff);
    assert.equal(bytes[chunkEnd - 2], 0x2f);
    assert.equal(bytes[chunkEnd - 1], 0x00);

    if (chunkCount === 0) {
      for (let i = chunkStart; i < chunkEnd - 5; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0x51 && bytes[i + 2] === 0x03) {
          const us = (bytes[i + 3] << 16) | (bytes[i + 4] << 8) | bytes[i + 5];
          assert.equal(us, expectedUsPerQuarter);
          foundTempo = true;
        }
      }
    }

    offset = chunkEnd;
    chunkCount++;
  }

  assert.equal(offset, bytes.length);
  assert.equal(chunkCount, 1 + midi.tracks.length);
  assert.equal(foundTempo, true);

  const singleBytes = encodeSingleTrackMidi(midi, midi.tracks[0].id);
  assert.equal(readAscii(singleBytes, 0, 4), 'MThd');
  assert.equal(readUint16BE(singleBytes, 10), 2);
});
