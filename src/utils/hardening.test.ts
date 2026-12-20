import test from 'node:test';
import assert from 'node:assert/strict';
import { detectArrangementSections } from './arrangementDetector';
import { analyzeLowFrequencyBassProfile } from './dspCore';
import { generateBassTrackEvents } from './bassGenerator';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  validateExportedMidiBytes,
} from './midiExporter';
import {
  findIncompatibleDevicesInStrings,
  getDawProfile,
  isDeviceAllowedInEdition,
} from './dawRegistry';
import {
  computeTimelineForConfig,
  generateAbletonPlan,
} from './reconstruction';
import {
  classifyGeminiApiError,
  FixedWindowRateLimiter,
  sanitizeSecretFromText,
  validateGeminiInterpretationResponse,
} from './geminiValidator';
import {
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';
import type {
  ArrangementFeatureFrame,
  KickLayerStrategy,
  MasteringProfile,
  TrackConfig,
} from '../types/analysis';

// ============================================================================
// Independent binary SMF Type 1 parser (zero reliance on midiExporter validator)
// ============================================================================
function independentParseMidi(bytes: Uint8Array) {
  let off = 0;
  const readStr = (n: number) => {
    const s = Buffer.from(bytes.slice(off, off + n)).toString('latin1');
    off += n;
    return s;
  };
  const readU32 = () => {
    const v =
      ((bytes[off] << 24) |
        (bytes[off + 1] << 16) |
        (bytes[off + 2] << 8) |
        bytes[off + 3]) >>>
      0;
    off += 4;
    return v;
  };
  const readU16 = () => {
    const v = (bytes[off] << 8) | bytes[off + 1];
    off += 2;
    return v;
  };
  const readVlq = () => {
    let v = 0;
    while (true) {
      const b = bytes[off++];
      v = (v << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return v;
  };

  const hdr = readStr(4);
  const hdrLen = readU32();
  const format = readU16();
  const ntrks = readU16();
  const ppq = readU16();
  off = 8 + hdrLen;

  let tempoBpm: number | null = null;
  let timeSig: string | null = null;
  const markers: Array<{ tick: number; text: string }> = [];
  let noteOnCount = 0;
  let noteOffCount = 0;
  let unclosedNotes = 0;
  let strayNoteOffs = 0;
  let duplicateNotes = 0;
  let overlappingSamePitch = 0;
  let maxEndTick = 0;
  let firstNoteTick: number | null = null;

  for (let t = 0; t < ntrks; t++) {
    const id = readStr(4);
    assert.equal(id, 'MTrk');
    const len = readU32();
    const end = off + len;
    let tick = 0;
    let runningStatus = 0;
    const active = new Map<string, number>();
    const seenOn = new Set<string>();

    while (off < end) {
      tick += readVlq();
      let status = bytes[off];
      if (status < 0x80) {
        status = runningStatus;
      } else {
        off++;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        const metaType = bytes[off++];
        const mLen = readVlq();
        const data = bytes.slice(off, off + mLen);
        off += mLen;
        if (metaType === 0x06) {
          markers.push({ tick, text: Buffer.from(data).toString('latin1') });
        } else if (metaType === 0x51 && mLen === 3) {
          const us = (data[0] << 16) | (data[1] << 8) | data[2];
          tempoBpm = Number((60_000_000 / us).toFixed(4));
        } else if (metaType === 0x58 && mLen >= 2) {
          timeSig = `${data[0]}/${Math.pow(2, data[1])}`;
        }
      } else if (status === 0xf0 || status === 0xf7) {
        const sLen = readVlq();
        off += sLen;
      } else {
        const type = status & 0xf0;
        const ch = status & 0x0f;
        if (type === 0x90 || type === 0x80) {
          const pitch = bytes[off++];
          const vel = bytes[off++];
          const key = `${ch}:${pitch}`;
          if (type === 0x90 && vel > 0) {
            noteOnCount++;
            if (firstNoteTick === null || tick < firstNoteTick) firstNoteTick = tick;
            const dupKey = `${tick}:${key}`;
            if (seenOn.has(dupKey)) duplicateNotes++;
            seenOn.add(dupKey);
            const cur = active.get(key) ?? 0;
            if (cur > 0) overlappingSamePitch++;
            active.set(key, cur + 1);
          } else {
            noteOffCount++;
            const cur = active.get(key) ?? 0;
            if (cur <= 0) strayNoteOffs++;
            else if (cur === 1) active.delete(key);
            else active.set(key, cur - 1);
          }
        } else if (type === 0xc0 || type === 0xd0) {
          off += 1;
        } else {
          off += 2;
        }
      }
      if (tick > maxEndTick) maxEndTick = tick;
    }

    for (const c of active.values()) unclosedNotes += c;
  }

  return {
    hdr,
    format,
    ntrks,
    ppq,
    tempoBpm,
    timeSig,
    markers,
    noteOnCount,
    noteOffCount,
    unclosedNotes,
    strayNoteOffs,
    duplicateNotes,
    overlappingSamePitch,
    maxEndTick,
    firstNoteTick,
  };
}

// ============================================================================
// 2. ARRANGEMENT DETECTION PRECISION TESTS
// ============================================================================
test('Arrangement detector: fractional BPM (157.5) + non-zero pre-roll (0.735s) preserves exact phase, non-integer boundaries, zero gaps/overlaps & exact duration', () => {
  const bpm = 157.5;
  const preRoll = 0.735;
  const barSec = (4 * 60) / bpm; // 1.52380952... s
  const durationSec = 92.418;

  // Build sub-second (0.25s) feature frames with clear Intro -> Build -> Drop -> Break -> Drop -> Outro contour
  const frames: ArrangementFeatureFrame[] = [];
  for (let t = 0; t < durationSec; t += 0.25) {
    const bar = Math.floor((t - preRoll) / barSec) + 1;
    let rmsDb = -18;
    let low = 0.25;
    let tr = 1.5;
    let flux = 0.2;

    if (bar >= 9 && bar <= 16) {
      // Build-up
      rmsDb = -13;
      low = 0.45;
      tr = 4.2;
      flux = 0.55;
    } else if (bar >= 17 && bar <= 32) {
      // Drop 1
      rmsDb = -6.2;
      low = 0.95;
      tr = 6.5;
      flux = 0.75;
    } else if (bar >= 33 && bar <= 40) {
      // Break
      rmsDb = -20.5;
      low = 0.12;
      tr = 0.8;
      flux = 0.15;
    } else if (bar >= 41 && bar <= 52) {
      // Drop 2
      rmsDb = -6.0;
      low = 0.96;
      tr = 6.8;
      flux = 0.8;
    } else if (bar >= 53) {
      // Outro
      rmsDb = -23.0;
      low = 0.08;
      tr = 0.4;
      flux = 0.1;
    }

    frames.push({
      timeSec: Number(t.toFixed(3)),
      rmsDb,
      lowEnergy: low,
      midEnergy: 0.5,
      highEnergy: 0.4,
      transientDensity: tr,
      spectralFlux: flux,
    });
  }

  const sections = detectArrangementSections(frames, bpm, preRoll, '4/4', durationSec);
  assert.ok(sections.length >= 4, `Expected >=4 detected sections, got ${sections.length}`);

  // Pre-Roll preserved with exact phase
  assert.equal(sections[0].id, 'preroll');
  assert.equal(sections[0].startSec, 0);
  assert.equal(sections[0].endSec, 0.735);
  assert.equal(sections[1].startBar, 1);
  assert.equal(sections[1].startSec, 0.735);

  // Boundaries must NOT be rounded to whole seconds (fractional BPM + fractional pre-roll!)
  const nonIntegerBoundaries = sections.filter(
    (s) => Math.abs(s.endSec - Math.round(s.endSec)) > 0.01
  );
  assert.ok(
    nonIntegerBoundaries.length >= 3,
    'Section boundaries must preserve exact fractional bar timestamps, not whole seconds'
  );

  // Zero artificial gaps and zero overlaps across entire timeline
  for (let i = 1; i < sections.length; i++) {
    assert.equal(
      sections[i].startSec,
      sections[i - 1].endSec,
      `Gap/overlap between ${sections[i - 1].name} (${sections[i - 1].endSec}) and ${sections[i].name} (${sections[i].startSec})`
    );
    assert.ok(sections[i].endSec > sections[i].startSec, `Section ${sections[i].name} must have positive span`);
    assert.equal(
      sections[i].durationSec,
      Number((sections[i].endSec - sections[i].startSec).toFixed(3))
    );
  }

  // Exact original audio duration preserved
  assert.equal(sections[sections.length - 1].endSec, durationSec);

  // Every bar-aligned interior boundary matches exact (preRoll + (startBar - 1) * barSec) within 1 ms
  for (let i = 1; i < sections.length; i++) {
    const expectedStart = Number((preRoll + (sections[i].startBar - 1) * barSec).toFixed(3));
    assert.ok(
      Math.abs(sections[i].startSec - expectedStart) <= 0.002,
      `Bar ${sections[i].startBar} expected at ${expectedStart}s, got ${sections[i].startSec}s`
    );
  }
});

// ============================================================================
// 3. BASS DETECTION RELIABILITY & 3-LAYER PROVENANCE TESTS
// ============================================================================
test('Bass DSP & generator: separates transient kick decays from sustained drones/pulses, rejects weak pitches, lowers ambiguous confidence, never fabricates in empty/kick-only sections', () => {
  const sr = 24000;
  const bpm = 160;
  const beatSec = 60 / bpm; // 0.375 s
  const barSec = beatSec * 4; // 1.5 s
  const preRoll = 0.75;
  const totalBars = 20;
  const totalSec = preRoll + totalBars * barSec;
  const n = Math.floor(totalSec * sr);
  const chL = new Float32Array(n);
  const chR = new Float32Array(n);

  const b1Hz = 61.7354; // B1 (MIDI 35)
  const e2Hz = 82.4069; // E2 (MIDI 40)

  // Deterministic pseudo-random generator for broadband sub noise (ambiguous section)
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (t < preRoll) continue;
    const rel = t - preRoll;
    const bar = Math.floor(rel / barSec) + 1;
    const posInBeat = rel % beatSec;

    let sample = 0;
    if (bar >= 1 && bar <= 4) {
      // Bars 1–4: Clean sustained B1 sub-drone (flat amplitude across beat, pure harmonic tone)
      sample = 0.45 * Math.sin(2 * Math.PI * b1Hz * rel);
    } else if (bar >= 5 && bar <= 8) {
      // Bars 5–8: Dry punchy kick-only (rapidly decaying 45ms pitch-swept thump, NO bass tail!)
      const env = Math.exp(-posInBeat / 0.022);
      const kickFreq = 58 + 130 * Math.exp(-posInBeat / 0.015);
      sample = 0.55 * env * Math.sin(2 * Math.PI * kickFreq * posInBeat);
    } else if (bar >= 9 && bar <= 12) {
      // Bars 9–12: Completely silent break
      sample = 0;
    } else if (bar >= 13 && bar <= 16) {
      // Bars 13–16: Rhythmic bass pulse in E2 (modulated per beat with real sustain energy)
      const pulseEnv = posInBeat < beatSec * 0.65 ? Math.sin((Math.PI * posInBeat) / (beatSec * 0.65)) : 0.05;
      sample = 0.48 * pulseEnv * Math.sin(2 * Math.PI * e2Hz * rel);
    } else if (bar >= 17 && bar <= 20) {
      // Bars 17–20: Broadband noisy rumble + kick (strong sub energy, NO clear tonal pitch)
      const kickEnv = Math.exp(-posInBeat / 0.035);
      const kick = 0.4 * kickEnv * Math.sin(2 * Math.PI * (65 + 90 * Math.exp(-posInBeat / 0.018)) * posInBeat);
      const rumble = 0.25 * (Math.sin(2 * Math.PI * 46 * rel) + Math.sin(2 * Math.PI * 52 * rel) + Math.sin(2 * Math.PI * 58 * rel) + nextRand() * 0.6);
      sample = kick + rumble * 0.45;
    }

    chL[i] = sample;
    chR[i] = sample;
  }

  const profile = analyzeLowFrequencyBassProfile(chL, chR, sr, true, bpm, preRoll, 4);
  assert.equal(profile.length, totalBars);

  // Bars 1–4: Sustained sub-drone with clear B pitch
  for (const bar of profile.slice(0, 4)) {
    assert.equal(bar.classifiedRole, 'sustained-sub-drone');
    assert.equal(bar.kickBassAmbiguity, 'clear');
    assert.equal(bar.pitchAccepted, true);
    assert.equal(bar.estimatedPitchClass, 'B');
    assert.ok((bar.sustainedSubRmsDb ?? -96) > -18);
  }

  // Bars 5–8: Dry kick-only decaying tail -> detected as kick decay, NOT fabricated as bass!
  for (const bar of profile.slice(4, 8)) {
    assert.equal(bar.kickDecayDetected, true, `Bar ${bar.barNumber} should detect decaying kick tail`);
    assert.ok((bar.sustainToTransientDb ?? 0) <= -8, `Bar ${bar.barNumber} sustainToTransientDb should be strongly negative`);
    assert.equal(bar.classifiedRole, 'none', `Dry kick-only Bar ${bar.barNumber} must not fabricate bass`);
  }

  // Bars 9–12: Silent break -> none
  for (const bar of profile.slice(8, 12)) {
    assert.equal(bar.hasIdentifiableBass, false);
    assert.equal(bar.classifiedRole, 'none');
  }

  // Bars 13–16: Rhythmic bass pulses in E2
  for (const bar of profile.slice(12, 16)) {
    assert.equal(bar.hasIdentifiableBass, true);
    assert.equal(bar.classifiedRole, 'rhythmic-bass-pulse');
    assert.equal(bar.pitchAccepted, true);
    assert.equal(bar.estimatedPitchClass, 'E');
  }

  // Bars 17–20: Ambiguous noisy rumble + kick -> weak pitch rejected, lowered confidence
  const ambigBars = profile.slice(16, 20);
  assert.ok(
    ambigBars.some((b) => b.kickBassAmbiguity === 'ambiguous' || b.pitchAccepted === false),
    'Noisy multi-frequency rumble + kick must trigger ambiguity or weak pitch rejection'
  );
  const avgDronePitchConf =
    profile.slice(0, 4).reduce((a, b) => a + (b.pitchConfidence ?? 0), 0) / 4;
  const avgAmbigPitchConf =
    ambigBars.reduce((a, b) => a + (b.pitchConfidence ?? 0), 0) / ambigBars.length;
  assert.ok(
    avgAmbigPitchConf < avgDronePitchConf - 0.15,
    `Ambiguous pitch confidence (${avgAmbigPitchConf}) must be significantly lower than clear drone (${avgDronePitchConf})`
  );

  // Now generate MIDI bass track from this profile and verify 3-layer provenance + zero fabrication!
  const cfg: TrackConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'custom-bass-test',
    trackTitle: 'Bass Separation Test',
    bpm,
    preRollSeconds: preRoll,
    keyRoot: 'B',
    keyScale: 'Minor',
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      durationSec: totalSec,
      measurementSource: 'web-audio-decoded',
      lowFreqBassProfile: profile,
    },
  };
  const timeline = [
    { id: 's1', name: 'Intro Drone', category: 'Intro' as const, startBar: 1, lengthBars: 4, startSec: preRoll, endSec: preRoll + 4 * barSec, durationSec: 4 * barSec, lufs: -10, timeStatus: 'Audio-Detected' as const, summary: '' },
    { id: 's2', name: 'Dry Kick Only', category: 'Drop' as const, startBar: 5, lengthBars: 4, startSec: preRoll + 4 * barSec, endSec: preRoll + 8 * barSec, durationSec: 4 * barSec, lufs: -12, timeStatus: 'Audio-Detected' as const, summary: '' },
    { id: 's3', name: 'Silent Break', category: 'Break' as const, startBar: 9, lengthBars: 4, startSec: preRoll + 8 * barSec, endSec: preRoll + 12 * barSec, durationSec: 4 * barSec, lufs: -60, timeStatus: 'Audio-Detected' as const, summary: '' },
    { id: 's4', name: 'Rhythmic Bass', category: 'Drop' as const, startBar: 13, lengthBars: 4, startSec: preRoll + 12 * barSec, endSec: preRoll + 16 * barSec, durationSec: 4 * barSec, lufs: -9, timeStatus: 'Audio-Detected' as const, summary: '' },
    { id: 's5', name: 'Ambiguous Rumble', category: 'Drop' as const, startBar: 17, lengthBars: 4, startSec: preRoll + 16 * barSec, endSec: preRoll + 20 * barSec, durationSec: 4 * barSec, lufs: -10, timeStatus: 'Audio-Detected' as const, summary: '' },
  ];

  const gen = generateBassTrackEvents(cfg, timeline, 4, (preRoll * bpm) / 60, 480);

  // Zero notes fabricated in Dry Kick Only (bars 5–8) and Silent Break (bars 9–12)!
  const notesInEmptyOrKickOnly = gen.report.filter((e) => e.bar >= 5 && e.bar <= 12);
  assert.equal(notesInEmptyOrKickOnly.length, 0, 'Must NEVER fabricate bass notes in kick-only or silent sections');

  // Drone event exists in bars 1–4 as a single seamless 4-bar B1 note
  const droneEntries = gen.report.filter((e) => e.bar >= 1 && e.bar <= 4);
  assert.equal(droneEntries.length, 1);
  assert.equal(droneEntries[0].pitch, 35); // B1
  assert.equal(droneEntries[0].durationBars, 4);

  // Explicit 3-layer separation verified on every report entry
  for (const entry of gen.report) {
    assert.ok(entry.measuredLowFreqEnergy, 'Missing Layer 1: measuredLowFreqEnergy');
    assert.equal(entry.measuredLowFreqEnergy?.provenance, 'Measured DSP');
    assert.ok(entry.estimatedMusicalPitch, 'Missing Layer 2: estimatedMusicalPitch');
    assert.equal(entry.estimatedMusicalPitch?.provenance, 'Estimated');
    assert.ok(entry.generatedMidiNote, 'Missing Layer 3: generatedMidiNote');
    assert.equal(entry.generatedMidiNote?.provenance, 'Audio-Detected');
    assert.equal(entry.generatedMidiNote?.pitch, entry.pitch);
  }
});

// ============================================================================
// 4. MIDI VALIDATION ROUND-TRIP TESTS (FRACTIONAL BPM, TIME SIGS, DUPLICATES, OVERLAPS)
// ============================================================================
test('MIDI round-trip validation: matched note-on/off, duplicate & overlap elimination, exact pre-roll, fractional BPM, and 4/4 + 3/4 + 6/8 time signatures', () => {
  // 4A. Reference preset full round-trip check via independent binary parser
  const refCfg: TrackConfig = { ...DEFAULT_SEE_ME_COMING_CONFIG };
  const refTimeline = computeTimelineForConfig(refCfg, SEE_ME_COMING_TIMELINE);
  const refPlan = generateAbletonPlan(refCfg, refTimeline);
  const refMidi = buildMidiProjectAnalysis(refCfg, refPlan, refTimeline);
  const refBytes = encodeMidiFile(refMidi);
  const parsed = independentParseMidi(refBytes);

  assert.equal(parsed.hdr, 'MThd');
  assert.equal(parsed.format, 1);
  assert.equal(parsed.ppq, 480);
  assert.equal(parsed.tempoBpm, 160);
  assert.equal(parsed.timeSig, '4/4');
  assert.equal(parsed.noteOnCount, parsed.noteOffCount);
  assert.equal(parsed.unclosedNotes, 0);
  assert.equal(parsed.strayNoteOffs, 0);
  assert.equal(parsed.duplicateNotes, 0);
  assert.equal(parsed.overlappingSamePitch, 0);
  assert.equal(parsed.firstNoteTick, 960); // 0.750s pre-roll applied ONCE
  assert.equal(parsed.maxEndTick, 328335); // 256.512s exact full audio end
  assert.ok(parsed.markers.some((m) => m.tick === 0 && /Pre-Roll/i.test(m.text)));
  assert.ok(parsed.markers.some((m) => m.tick === 960 && /Bar 1/.test(m.text)));
  assert.ok(parsed.markers.some((m) => m.tick === 108480 && /Bar 57/.test(m.text)));
  assert.ok(parsed.markers.some((m) => m.tick === 328335 && /Audio End/.test(m.text)));

  // 4B. Deliberate duplicate & same-pitch overlap injection -> encoder MUST sanitize both!
  const corruptedMidi = structuredClone(refMidi);
  const firstTrack = corruptedMidi.tracks[0];
  const sampleNote = { ...firstTrack.notes[0] };
  // Inject exact duplicate + overlapping same-pitch note starting 0.25 beats later
  firstTrack.notes.push(
    { ...sampleNote },
    {
      ...sampleNote,
      startBeat: sampleNote.startBeat + 0.25,
      midiBeat: sampleNote.midiBeat + 0.25,
      durationBeats: 2.0,
    }
  );
  const sanitizedBytes = encodeMidiFile(corruptedMidi);
  const sanitizedParsed = independentParseMidi(sanitizedBytes);
  const internalCheck = validateExportedMidiBytes(sanitizedBytes);
  assert.equal(internalCheck.valid, true);
  assert.equal(sanitizedParsed.duplicateNotes, 0, 'Encoder must remove duplicate note-ons at same tick/pitch');
  assert.equal(sanitizedParsed.overlappingSamePitch, 0, 'Encoder must resolve overlapping same-pitch notes');
  assert.equal(sanitizedParsed.unclosedNotes, 0);
  assert.equal(sanitizedParsed.strayNoteOffs, 0);

  // 4C. Fractional BPM (153.75 BPM) & non-zero pre-roll (0.625 s) across 4/4, 3/4, and 6/8
  for (const sig of ['4/4', '3/4', '6/8'] as const) {
    const fracBpm = 153.75;
    const preRollSec = 0.625;
    const durSec = 64.5;
    const expectedBar1Tick = Math.round(((preRollSec * fracBpm) / 60) * 480);
    const expectedEndTick = Math.round(((durSec * fracBpm) / 60) * 480);

    const fracCfg: TrackConfig = {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      id: `frac-${sig}`,
      trackTitle: `Fractional ${sig}`,
      bpm: fracBpm,
      preRollSeconds: preRollSec,
      timeSignature: sig,
      audioInfo: {
        ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
        durationSec: durSec,
        measurementSource: 'manual-metadata',
      },
    };
    const tl = computeTimelineForConfig(fracCfg, SEE_ME_COMING_TIMELINE);
    const plan = generateAbletonPlan(fracCfg, tl);
    const midi = buildMidiProjectAnalysis(fracCfg, plan, tl);
    const bytes = encodeMidiFile(midi);
    const p = independentParseMidi(bytes);

    assert.equal(p.timeSig, sig, `SMF must encode exact time signature ${sig}`);
    assert.ok(
      p.tempoBpm !== null && Math.abs(p.tempoBpm - fracBpm) <= 0.005,
      `Fractional BPM ${fracBpm} round-trip mismatch: got ${p.tempoBpm}`
    );
    assert.equal(p.noteOnCount, p.noteOffCount);
    assert.equal(p.unclosedNotes, 0);
    assert.equal(p.strayNoteOffs, 0);
    assert.equal(p.duplicateNotes, 0);
    assert.equal(p.overlappingSamePitch, 0);
    assert.ok(p.markers.some((m) => m.tick === expectedBar1Tick && /Bar 1/.test(m.text)));
    assert.equal(p.maxEndTick, expectedEndTick);
  }
});

// ============================================================================
// 5. GEMINI SCHEMA, TIMESTAMP, STEM-CLAIM, RATE-LIMIT & SECRET REDACTION TESTS
// ============================================================================
test('Gemini validator: enforces schema, rejects invalid timestamps/impossible boundaries/stem claims, classifies rate limits, and redacts API keys', () => {
  const validPayload = {
    overallSummary: 'Industrial techno track at 160 BPM with strong low-end drive.',
    arrangementSuggestions: [
      { startSec: 0, endSec: 24.75, label: 'Intro', category: 'Intro', energyNote: 'Low sub drone', confidence: 0.72 },
      { startSec: 24.75, endSec: 84.75, label: 'Build', category: 'Build-up', energyNote: 'Rising transients', confidence: 0.75 },
      { startSec: 84.75, endSec: 132.75, label: 'Drop 1', category: 'Drop', energyNote: 'Full kick energy', confidence: 0.85 },
    ],
    kickBehavior: 'Dense 4/4 kick transients detected in sub-low band.',
    bassRumbleBehavior: 'Mono-centered low end below 150 Hz.',
    percussionEntries: 'Offbeat hi-hat energy rises in drop sections.',
    vocalCues: [{ timeRange: '30.0-42.0s', observation: 'Mid-range presence; verify vocal by ear.', confidence: 0.45 }],
    synthAtmosphere: 'Wide stereo mid-range texture in breaks.',
    transitionsAndFills: 'Energy dips precede main drops.',
  };

  // Valid payload passes
  const okRes = validateGeminiInterpretationResponse(JSON.stringify(validPayload), {
    durationSec: 256.512,
    model: 'gemini-4-hydrogen',
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.interpretation.provenance, 'AI-Suggested');
    assert.match(okRes.interpretation.disclaimer, /NOT perform audio stem separation/i);
  }

  // Malformed JSON rejected
  assert.equal(
    validateGeminiInterpretationResponse('{not json', { durationSec: 200, model: 'm' }).ok,
    false
  );

  // Negative timestamp rejected
  const neg = structuredClone(validPayload);
  neg.arrangementSuggestions[0].startSec = -1.5;
  assert.equal(
    validateGeminiInterpretationResponse(JSON.stringify(neg), { durationSec: 256.512, model: 'm' }).ok,
    false
  );

  // Timestamp exceeding audio duration rejected
  const overDur = structuredClone(validPayload);
  overDur.arrangementSuggestions[2].endSec = 300;
  assert.equal(
    validateGeminiInterpretationResponse(JSON.stringify(overDur), { durationSec: 256.512, model: 'm' }).ok,
    false
  );

  // Impossible inverted section boundary (endSec <= startSec) rejected
  const inverted = structuredClone(validPayload);
  inverted.arrangementSuggestions[1].endSec = 24.75;
  assert.equal(
    validateGeminiInterpretationResponse(JSON.stringify(inverted), { durationSec: 256.512, model: 'm' }).ok,
    false
  );

  // Impossible overlapping section boundary rejected
  const overlapping = structuredClone(validPayload);
  overlapping.arrangementSuggestions[2].startSec = 50;
  assert.equal(
    validateGeminiInterpretationResponse(JSON.stringify(overlapping), { durationSec: 256.512, model: 'm' }).ok,
    false
  );

  // False stem separation claim rejected
  const fakeStem = structuredClone(validPayload);
  fakeStem.vocalCues[0].observation = 'Extracted from isolated vocal stem after stem separation completed.';
  const fakeStemRes = validateGeminiInterpretationResponse(JSON.stringify(fakeStem), {
    durationSec: 256.512,
    model: 'm',
  });
  assert.equal(fakeStemRes.ok, false);

  // Rate limit, service unavailable, and secret redaction
  const fakeSecret = 'AIzaSyFakeSecretKeyValue1234567890';
  const rateErr = classifyGeminiApiError(new Error(`429 RESOURCE_EXHAUSTED for key=${fakeSecret}`), fakeSecret);
  assert.equal(rateErr.status, 429);
  assert.ok(rateErr.retryAfterSec && rateErr.retryAfterSec > 0);
  assert.ok(!rateErr.error.includes(fakeSecret));

  const authErr = classifyGeminiApiError(new Error(`403 API_KEY_INVALID: ${fakeSecret}`), fakeSecret);
  assert.equal(authErr.status, 502);
  assert.ok(!authErr.error.includes(fakeSecret));
  assert.ok(!sanitizeSecretFromText(`Error using ${fakeSecret}`, fakeSecret).includes('AIza'));

  // Server-side fixed-window rate limiter
  const limiter = new FixedWindowRateLimiter(2, 60_000);
  assert.equal(limiter.check('127.0.0.1', 1000).allowed, true);
  assert.equal(limiter.check('127.0.0.1', 2000).allowed, true);
  const blocked = limiter.check('127.0.0.1', 3000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 57);
  assert.equal(limiter.check('127.0.0.1', 62_000).allowed, true);
});

// ============================================================================
// 6. ABLETON LIVE 12 LITE REGISTRY & EXHAUSTIVE PLAN BUDGET AUDIT
// ============================================================================
test('Ableton Live 12 Lite registry & plans: verifies accurate device availability and strictly enforces <= 8 total tracks across all configurations', () => {
  const lite = getDawProfile('Ableton Live 12 Lite');
  assert.equal(lite.maxTracks, 8);

  // Devices NOT in Live 12 Lite must be rejected
  for (const forbidden of [
    'Beat Repeat',
    'EQ Eight',
    'Glue Compressor',
    'Drum Buss',
    'Multiband Dynamics',
    'Analog',
    'Operator',
    'Wavetable',
    'Hybrid Reverb',
    'Roar',
    'Meld',
    'DS Kick',
    'Echo',
    'Pedal',
    'Amp',
    'Cabinet',
    'Sampler',
  ]) {
    assert.equal(
      isDeviceAllowedInEdition(forbidden, 'Ableton Live 12 Lite'),
      false,
      `${forbidden} must NOT be allowed in Live 12 Lite`
    );
    assert.ok(
      findIncompatibleDevicesInStrings([forbidden], 'Ableton Live 12 Lite').includes(forbidden),
      `findIncompatibleDevicesInStrings must flag ${forbidden} for Live 12 Lite`
    );
  }

  // Analog is Suite-only and must NOT be allowed in Standard
  assert.equal(isDeviceAllowedInEdition('Analog', 'Ableton Live 12 Standard'), false);
  assert.equal(isDeviceAllowedInEdition('Analog', 'Ableton Live 12 Suite'), true);
  assert.equal(isDeviceAllowedInEdition('Beat Repeat', 'Ableton Live 12 Standard'), true);

  // Core Live 12 Lite devices MUST be allowed
  for (const allowed of [
    'Drift',
    'Simpler',
    'Impulse',
    'Drum Rack',
    'Channel EQ',
    'EQ Three',
    'Auto Filter',
    'Compressor',
    'Saturator',
    'Overdrive',
    'Gate',
    'Reverb',
    'Delay',
    'Limiter',
    'Utility',
  ]) {
    assert.equal(
      isDeviceAllowedInEdition(allowed, 'Ableton Live 12 Lite'),
      true,
      `${allowed} must be allowed in Live 12 Lite`
    );
  }

  // Exhaustive plan generation across configurations for Live 12 Lite
  const kickStrategies: KickLayerStrategy[] = ['two-layer-tok-tail', 'single-resampled-audio', 'drum-synth-roar'];
  const masterProfiles: MasteringProfile[] = ['pre-master', 'club-master', 'streaming-master', 'custom'];

  for (const includeReferenceAudioTrack of [false, true]) {
    for (const kickStrategy of kickStrategies) {
      for (const masteringProfile of masterProfiles) {
        const cfg: TrackConfig = {
          ...DEFAULT_SEE_ME_COMING_CONFIG,
          dawEdition: 'Ableton Live 12 Lite',
          includeReferenceAudioTrack,
          kickStrategy,
          masteringProfile,
        };
        const tl = computeTimelineForConfig(cfg, SEE_ME_COMING_TIMELINE);
        const plan = generateAbletonPlan(cfg, tl);

        assert.ok(
          plan.tracks.length <= 8,
          `Live 12 Lite exceeded 8 tracks (${plan.tracks.length}) for ref=${includeReferenceAudioTrack}, kick=${kickStrategy}`
        );
        assert.equal(plan.compatibility.withinTrackLimit, true);
        assert.equal(plan.compatibility.allDevicesVerified, true);
        assert.deepEqual(plan.compatibility.incompatibleDevices, []);

        for (const t of plan.tracks) {
          for (const d of t.nativeDevices) {
            assert.equal(
              isDeviceAllowedInEdition(d, 'Ableton Live 12 Lite'),
              true,
              `Track ${t.name} contains unverified Live 12 Lite device "${d}"`
            );
          }
        }
      }
    }
  }
});
