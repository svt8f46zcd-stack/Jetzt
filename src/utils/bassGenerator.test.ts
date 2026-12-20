import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';
import { analyzeLowFrequencyBassProfile } from './dspCore';
import { computeTimelineForConfig, generateAbletonPlan } from './reconstruction';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  encodeSingleTrackMidi,
  validateExportedMidiBytes,
} from './midiExporter';

test('01_Sub_Drone_Bass covers complete arrangement (Intro, Break, Build 1 & 2, Drop 1 & 2, Outro) with verified timing & zero gaps between consecutive drones', () => {
  const suiteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite' as const,
  };
  const timeline = computeTimelineForConfig(suiteConfig, SEE_ME_COMING_TIMELINE);
  const plan = generateAbletonPlan(suiteConfig, timeline);
  const midi = buildMidiProjectAnalysis(suiteConfig, plan, timeline);

  // Preserve verified timing properties
  assert.equal(midi.bpm, 160);
  assert.equal(midi.timeSignature, '4/4');
  assert.equal(midi.ppq, 480);
  assert.equal(midi.preRollSeconds, 0.75);
  assert.equal(midi.bar1Tick, 960);
  assert.equal(midi.totalMidiTicks, 328335);

  const subTrack = midi.tracks.find((t) => t.name === '01_Sub_Drone_Bass');
  assert.ok(subTrack, '01_Sub_Drone_Bass track must exist');
  assert.equal(midi.bassTrackId, '01_Sub_Drone_Bass');
  assert.equal(midi.bassEventReport.length, subTrack.notes.length);

  // First downbeat at exact tick 960 (0.750 s pre-roll applied ONCE)
  assert.equal(subTrack.notes[0].startTick, 960);
  assert.equal(subTrack.notes[0].barLabel, '1.1.1');

  // Must generate across Intro, Build 1 & 2, Drop 1 & 2, and Outro (NOT just 17 naive 4-bar notes)
  assert.ok(subTrack.notes.length > 100);
  assert.ok(subTrack.activeSections.some((s) => s.includes('Intro Part 1')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Intro Part 2')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Build-up 1')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Drop 1A')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Drop 1B')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Break 2')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Build-up 2')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Drop 2A')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Drop 2C')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Drop 2D')));
  assert.ok(subTrack.activeSections.some((s) => s.includes('Outro')));

  // Must distinguish sustained sub-drones, rhythmic pulses, and decaying sub impacts
  const roles = new Set(midi.bassEventReport.map((e) => e.role));
  assert.ok(roles.has('sustained-sub-drone'));
  assert.ok(roles.has('rhythmic-bass-pulse'));
  assert.ok(roles.has('sub-impact-decay'));

  // Zero unnecessary gaps between consecutive sustained notes in Intro 1 & Intro 2 (Bars 1–32)
  const introDrones = midi.bassEventReport.filter(
    (e) => e.role === 'sustained-sub-drone' && e.bar >= 1 && e.bar <= 32
  );
  assert.equal(introDrones.length, 10);
  for (let i = 0; i < introDrones.length - 1; i++) {
    assert.equal(
      introDrones[i].endTick,
      introDrones[i + 1].startTick,
      `Sustained drone note #${i + 1} must connect seamlessly with zero gap`
    );
  }

  // Zero unnecessary gaps between consecutive sustained notes in Break 2 (Bars 89–118)
  const break2Drones = midi.bassEventReport.filter(
    (e) => e.role === 'sustained-sub-drone' && e.bar >= 89 && e.bar <= 118
  );
  assert.equal(break2Drones.length, 10);
  for (let i = 0; i < break2Drones.length - 1; i++) {
    assert.equal(
      break2Drones[i].endTick,
      break2Drones[i + 1].startTick,
      `Break 2 sustained drone note #${i + 1} must connect seamlessly with zero gap`
    );
  }

  // Verify real harmonic progression (NOT repeating a 4-bar loop): Bar 1 B1 (8b), Bar 9 G2 (2b), Bar 11 E2 (2b), Bar 13 B1 (4b), Bar 17 G2 (2b)
  assert.equal(introDrones[0].pitch, 35); // B1
  assert.equal(introDrones[0].durationBars, 8);
  assert.equal(introDrones[1].bar, 9);
  assert.equal(introDrones[1].pitch, 43); // G2
  assert.equal(introDrones[1].durationBars, 2);
  assert.equal(introDrones[2].bar, 11);
  assert.equal(introDrones[2].pitch, 40); // E2
  assert.equal(introDrones[2].durationBars, 2);
  assert.equal(introDrones[4].bar, 17);
  assert.equal(introDrones[4].pitch, 43); // Intro 2 starts on G2

  // Verify G2 (43) & E2 (40) are ONLY placed in supported drone sections (Intro/Break 2), never invented in Drops/Builds/Outro
  const nonDroneGE = midi.bassEventReport.filter(
    (e) => e.role !== 'sustained-sub-drone' && (e.pitch === 43 || e.pitch === 40)
  );
  assert.equal(nonDroneGE.length, 0);

  // Verify NO bassline is invented in verified silent/bass-absent bars
  const silentBars = [35, 36, 38, 42, 44, 51, 52, 55, 56, 64, 72, 80, 88, 119, 120, 127, 128, 131, 132, 148, 156, 164, 166, 167, 168, 169, 170, 171];
  for (const barNum of silentBars) {
    const eventsInSilentBar = midi.bassEventReport.filter((e) => e.bar === barNum);
    assert.equal(
      eventsInSilentBar.length,
      0,
      `Bar ${barNum} has no identifiable bass in reference audio and must remain silent`
    );
  }

  // Verify Outro has ONLY the single Bar 165 downbeat sub-impact
  const outroEvents = midi.bassEventReport.filter((e) => e.sectionName.includes('Outro'));
  assert.equal(outroEvents.length, 1);
  assert.equal(outroEvents[0].bar, 165);
  assert.equal(outroEvents[0].beat, 1);
  assert.equal(outroEvents[0].role, 'sub-impact-decay');

  // Verify section-dependent duration & velocity (Drop 2A tighter 0.75b vs Drop 2C fuller 0.92b, Break 1 softer vel 78 vs Drop 2C peak vel 126)
  const drop2aEvent = midi.bassEventReport.find((e) => e.sectionName.includes('Drop 2A'));
  const drop2cEvent = midi.bassEventReport.find((e) => e.sectionName.includes('Drop 2C'));
  const break1Event = midi.bassEventReport.find((e) => e.sectionName.includes('Break 1'));
  assert.ok(drop2aEvent && drop2cEvent && break1Event);
  assert.ok(drop2aEvent.durationBeats < drop2cEvent.durationBeats);
  assert.ok(break1Event.velocity < drop2aEvent.velocity);
  assert.ok(drop2cEvent.velocity > drop2aEvent.velocity);

  // Verify honest provenance: Reference Preset notes must NEVER be labeled Audio-Detected!
  assert.equal(subTrack.sourceStatus, 'Reference Preset');
  for (const ev of midi.bassEventReport) {
    assert.equal(ev.provenance, 'Reference Preset');
    assert.notEqual(ev.provenance, 'Audio-Detected');
    assert.ok(ev.sourceEvidence.length > 10);
    assert.ok(ev.confidence > 0 && ev.confidence <= 1);
  }
});

test('Post-export binary SMF validator verifies every Note-On and Note-Off pair in full & single-track .mid files', () => {
  const suiteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite' as const,
  };
  const timeline = computeTimelineForConfig(suiteConfig, SEE_ME_COMING_TIMELINE);
  const plan = generateAbletonPlan(suiteConfig, timeline);
  const midi = buildMidiProjectAnalysis(suiteConfig, plan, timeline);

  // Full multi-track .mid validation
  assert.equal(midi.binaryValidation.valid, true);
  assert.equal(midi.binaryValidation.ppq, 480);
  assert.equal(midi.binaryValidation.detectedBpm, 160);
  assert.equal(midi.binaryValidation.noteOnCount, midi.binaryValidation.noteOffCount);
  assert.equal(midi.binaryValidation.unclosedNotes, 0);
  assert.equal(midi.binaryValidation.strayNoteOffs, 0);
  assert.equal(midi.binaryValidation.overlappingSamePitchNotes, 0);
  assert.equal(midi.binaryValidation.maxTrackEndTick, 328335);

  // Single-track 01_Sub_Drone_Bass.mid binary validation
  const bassOnlyBytes = encodeSingleTrackMidi(midi, '01_Sub_Drone_Bass');
  const bassCheck = validateExportedMidiBytes(bassOnlyBytes);
  assert.equal(bassCheck.valid, true);
  assert.equal(bassCheck.trackChunkCount, 2); // Conductor + 01_Sub_Drone_Bass
  assert.equal(bassCheck.ppq, 480);
  assert.equal(bassCheck.detectedBpm, 160);
  assert.equal(bassCheck.firstNoteTick, 960);
  assert.equal(bassCheck.noteOnCount, midi.bassEventReport.length);
  assert.equal(bassCheck.noteOffCount, midi.bassEventReport.length);
  assert.equal(bassCheck.unclosedNotes, 0);
  assert.equal(bassCheck.strayNoteOffs, 0);
  assert.equal(bassCheck.overlappingSamePitchNotes, 0);
  assert.equal(bassCheck.maxTrackEndTick, 328335);

  // Full encoded bytes directly checked
  const fullBytes = encodeMidiFile(midi);
  const fullCheck = validateExportedMidiBytes(fullBytes);
  assert.equal(fullCheck.valid, true);
  assert.equal(fullCheck.noteOnCount, fullCheck.noteOffCount);
});

test('Live PCM DSP low-frequency analyzer distinguishes sustained drone vs rhythmic pulse vs silent bars and labels ONLY live audio as Audio-Detected', () => {
  const sr = 24000;
  const bpm = 160;
  const preRoll = 0.75;
  const beatSec = 60 / bpm; // 0.375 s
  const barSec = beatSec * 4; // 1.5 s
  // 8 bars total after 0.75s pre-roll = 12.75 s
  // Bars 1-2: sustained B1 (61.74 Hz) drone
  // Bars 3-4: sustained G1 (49.00 Hz) drone
  // Bars 5-6: SILENT break (zero energy)
  // Bars 7-8: rhythmic 4/4 pulses at B1 (short decaying envelopes on beats 1,2,3; beat 4 silent on bar 8!)
  const totalSec = preRoll + 8 * barSec;
  const pcm = new Float32Array(Math.floor(totalSec * sr));

  const fillSine = (startSec: number, durSec: number, freq: number, amp: number, decayRate = 0) => {
    const s0 = Math.floor(startSec * sr);
    const len = Math.floor(durSec * sr);
    for (let i = 0; i < len && s0 + i < pcm.length; i++) {
      const t = i / sr;
      const env = decayRate > 0 ? Math.exp(-t * decayRate) : 1.0;
      pcm[s0 + i] += Math.sin(2 * Math.PI * freq * t) * amp * env;
    }
  };

  // Bars 1-2: sustained B1 drone
  fillSine(preRoll + 0 * barSec, 2 * barSec, 61.735, 0.55, 0);
  // Bars 3-4: sustained G1 drone
  fillSine(preRoll + 2 * barSec, 2 * barSec, 48.999, 0.55, 0);
  // Bars 5-6: silent break (no bass)
  // Bars 7-8: rhythmic pulses (Bar 7 beats 1-4; Bar 8 beats 1-3, beat 4 silent)
  for (let b = 0; b < 4; b++) {
    fillSine(preRoll + 6 * barSec + b * beatSec, beatSec * 0.65, 61.735, 0.7, 9);
  }
  for (let b = 0; b < 3; b++) {
    fillSine(preRoll + 7 * barSec + b * beatSec, beatSec * 0.65, 61.735, 0.7, 9);
  }

  const profile = analyzeLowFrequencyBassProfile(pcm, pcm, sr, false, bpm, preRoll, 4);
  assert.equal(profile.length, 8);

  // Bars 1-2 detected as sustained B drone
  assert.equal(profile[0].hasIdentifiableBass, true);
  assert.equal(profile[0].classifiedRole, 'sustained-sub-drone');
  assert.equal(profile[0].dominantPitchClass, 'B');

  // Bars 3-4 detected as sustained G drone
  assert.equal(profile[2].hasIdentifiableBass, true);
  assert.equal(profile[2].classifiedRole, 'sustained-sub-drone');
  assert.equal(profile[2].dominantPitchClass, 'G');

  // Bars 5-6 detected as NO identifiable bass
  assert.equal(profile[4].hasIdentifiableBass, false);
  assert.equal(profile[4].classifiedRole, 'none');
  assert.equal(profile[5].hasIdentifiableBass, false);
  assert.equal(profile[5].classifiedRole, 'none');

  // Bars 7-8 detected as rhythmic bass pulses
  assert.equal(profile[6].hasIdentifiableBass, true);
  assert.equal(profile[6].classifiedRole, 'rhythmic-bass-pulse');

  // Wire into custom uploaded audio config and verify Audio-Detected MIDI output & report
  const customAudioConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'custom-live-bass',
    trackTitle: 'Live Bass Detection Test',
    dawEdition: 'Ableton Live 12 Suite' as const,
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      fileName: 'live_bass_test.wav',
      durationSec: totalSec,
      measurementSource: 'web-audio-decoded' as const,
      provenance: 'Measured DSP' as const,
      lowFreqBassProfile: profile,
    },
    customTimeline: [
      {
        id: 'intro',
        name: 'Intro Drone',
        category: 'Intro' as const,
        startBar: 1,
        lengthBars: 4,
        startSec: preRoll,
        endSec: preRoll + 4 * barSec,
        durationSec: 4 * barSec,
        lufs: -9,
        timeStatus: 'Audio-Detected' as const,
        summary: 'Test drone',
      },
      {
        id: 'break',
        name: 'Silent Break',
        category: 'Break' as const,
        startBar: 5,
        lengthBars: 2,
        startSec: preRoll + 4 * barSec,
        endSec: preRoll + 6 * barSec,
        durationSec: 2 * barSec,
        lufs: -60,
        timeStatus: 'Audio-Detected' as const,
        summary: 'Silent break',
      },
      {
        id: 'drop',
        name: 'Pulse Drop',
        category: 'Drop' as const,
        startBar: 7,
        lengthBars: 2,
        startSec: preRoll + 6 * barSec,
        endSec: preRoll + 8 * barSec,
        durationSec: 2 * barSec,
        lufs: -7,
        timeStatus: 'Audio-Detected' as const,
        summary: 'Rhythmic pulse drop',
      },
    ],
  };

  const timeline = computeTimelineForConfig(customAudioConfig, []);
  const plan = generateAbletonPlan(customAudioConfig, timeline);
  const midi = buildMidiProjectAnalysis(customAudioConfig, plan, timeline);
  const subTrack = midi.tracks.find((t) => t.name === '01_Sub_Drone_Bass');
  assert.ok(subTrack);
  assert.equal(subTrack.sourceStatus, 'Audio-Detected');
  assert.equal(midi.binaryValidation.valid, true);

  // Two merged seamless sustained drones (Bars 1-2 B1, Bars 3-4 G2) with zero gap!
  const drones = midi.bassEventReport.filter((e) => e.role === 'sustained-sub-drone');
  assert.equal(drones.length, 2);
  assert.equal(drones[0].pitch, 35); // B1
  assert.equal(drones[0].endTick, drones[1].startTick); // Zero gap!
  assert.equal(drones[1].pitch, 43); // G2

  // Zero notes invented during silent break (Bars 5-6)!
  assert.equal(midi.bassEventReport.filter((e) => e.bar === 5 || e.bar === 6).length, 0);

  // Bar 7 has 4 pulses, Bar 8 has 3 pulses (beat 4 silent dropout respected!)
  assert.equal(midi.bassEventReport.filter((e) => e.bar === 7).length, 4);
  assert.equal(midi.bassEventReport.filter((e) => e.bar === 8).length, 3);
});
