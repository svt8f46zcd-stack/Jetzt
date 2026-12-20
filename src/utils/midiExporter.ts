import type {
  AbletonReconstructionPlan,
  AbletonTrackSpec,
  BassEventReportEntry,
  BassEventRole,
  BassMidiPitchSource,
  BassPitchResolutionStatus,
  BinaryMidiValidationResult,
  DetectedOnsetEvent,
  ProvenanceStatus,
  ReconstructionComparisonReport,
  SectionEnergyProfile,
  TimelineSection,
  TimeSignatureOption,
  TrackConfig,
} from '../types/analysis';
import { DEFAULT_MIDI_DRUM_MAP } from '../data/seeMeComingPreset';
import { beatsPerBarFromSignature, isSeeMeComingPreset } from './reconstruction';
import { generateBassTrackEvents } from './bassGenerator';
import {
  analyzeSectionEnergyProfiles,
  buildReconstructionComparisonReport,
} from './musicalAnalyzer';

export interface MidiNoteEvent {
  pitch: number;
  noteName: string;
  /** Musical beat relative to Bar 1.1.1 (0.0 = Bar 1 beat 1; negative means pre-roll) */
  startBeat: number;
  /** Absolute MIDI file beat from audio start 0.000 s (startBeat + audioOffsetBeats) */
  midiBeat: number;
  /** Exact MIDI tick = Math.round(midiBeat * ppq) */
  startTick: number;
  durationBeats: number;
  velocity: number;
  barLabel: string;
  sectionName: string;
  /** Signed microtiming deviation from nearest 16th grid in milliseconds (0 = quantized) */
  microtimingMs?: number;
  confidence?: number;
  role?: BassEventRole;
  provenance?: ProvenanceStatus;
  pitchResolutionStatus?: BassPitchResolutionStatus;
  pitchSource?: BassMidiPitchSource;
  sourceEvidence?: string;
  measuredLowFreqEnergy?: BassEventReportEntry['measuredLowFreqEnergy'];
  detectedHarmonicPitch?: BassEventReportEntry['detectedHarmonicPitch'];
  estimatedMusicalPitch?: BassEventReportEntry['estimatedMusicalPitch'];
  configuredFallbackPitch?: BassEventReportEntry['configuredFallbackPitch'];
}

export interface MidiTrackAnalysis {
  id: string;
  name: string;
  group: AbletonTrackSpec['group'];
  channel: number;
  instrument: string;
  sourceStatus: ProvenanceStatus;
  confidence: number;
  quantizeGrid: string;
  noteCount: number;
  pitchMin: number;
  pitchMax: number;
  pitchRangeLabel: string;
  velocityMin: number;
  velocityMax: number;
  velocityAvg: number;
  firstNoteLabel: string;
  lastNoteLabel: string;
  activeBars: number;
  densityNotesPerBar: number;
  activeSections: string[];
  notes: MidiNoteEvent[];
}

export interface MidiValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  noteOnCount: number;
  noteOffCount: number;
  duplicatesRemoved: number;
  overlapsFixed: number;
  bar1Tick: number;
  audioEndTick: number;
  firstNoteTick: number | null;
  lastNoteTick: number | null;
}

export interface MidiProjectAnalysis {
  trackTitle: string;
  bpm: number;
  timeSignature: TimeSignatureOption;
  keyRoot: string;
  keyScale: TrackConfig['keyScale'];
  ppq: number;
  audioDurationSec: number;
  preRollSeconds: number;
  /** Pre-roll expressed in MIDI beats: preRollSeconds * bpm / 60 */
  audioOffsetBeats: number;
  bar1Tick: number;
  totalMidiTicks: number;
  totalMidiDurationSec: number;
  totalBars: number;
  totalBeats: number;
  totalNotes: number;
  sections: Array<{
    name: string;
    startBeat: number;
    midiBeat: number;
    startTick: number;
    startBar: number;
    lengthBars: number;
  }>;
  tracks: MidiTrackAnalysis[];
  bassTrackId: string | null;
  bassEventReport: BassEventReportEntry[];
  sectionEnergyProfiles: SectionEnergyProfile[];
  comparisonReport: ReconstructionComparisonReport;
  validation: MidiValidationReport;
  binaryValidation: BinaryMidiValidationResult;
}

const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiNumberToName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pitchClass = clamped % 12;
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES_SHARP[pitchClass]}${octave}`;
}

export function rootNoteToMidi(root: string, octave: number): number {
  const idx = NOTE_NAMES_SHARP.indexOf(root.toUpperCase());
  const semitone = idx >= 0 ? idx : 11;
  return (octave + 1) * 12 + semitone;
}

function getScaleIntervals(scale: TrackConfig['keyScale']): number[] {
  switch (scale) {
    case 'Major':
      return [0, 2, 4, 5, 7, 9, 11];
    case 'Phrygian':
      return [0, 1, 3, 5, 7, 8, 10];
    case 'Dorian':
      return [0, 2, 3, 5, 7, 9, 10];
    case 'Minor':
    default:
      return [0, 2, 3, 5, 7, 8, 10];
  }
}

function formatBarBeat(startBeat: number, beatsPerBar: number): string {
  if (startBeat < 0) {
    return `Pre (${startBeat.toFixed(2)}b)`;
  }
  const bar = Math.floor(startBeat / beatsPerBar) + 1;
  const beatInBar = startBeat - (bar - 1) * beatsPerBar;
  const wholeBeat = Math.floor(beatInBar) + 1;
  const sixteenth = Math.round((beatInBar - Math.floor(beatInBar)) * 4) + 1;
  return `${bar}.${wholeBeat}.${Math.min(4, Math.max(1, sixteenth))}`;
}

function quantizeMusicalBeat(beat: number, grid: TrackConfig['gridSubdivision']): number {
  const div = grid === '1/8 Triplet' ? 3 : 4;
  return Math.round(beat * div) / div;
}

function keySignatureMetaBytes(
  keyRoot: string,
  keyScale: TrackConfig['keyScale']
): [number, number] {
  const isMinor = keyScale !== 'Major';
  const majorSf: Record<string, number> = {
    C: 0,
    G: 1,
    D: 2,
    A: 3,
    E: 4,
    B: 5,
    'F#': 6,
    'C#': 7,
    F: -1,
    'A#': -2,
    'D#': -3,
    'G#': -4,
  };
  const minorSf: Record<string, number> = {
    A: 0,
    E: 1,
    B: 2,
    'F#': 3,
    'C#': 4,
    'G#': 5,
    'D#': 6,
    'A#': 7,
    D: -1,
    G: -2,
    C: -3,
    F: -4,
  };
  const sf = isMinor ? (minorSf[keyRoot] ?? 2) : (majorSf[keyRoot] ?? 0);
  return [sf & 0xff, isMinor ? 1 : 0];
}

function sectionNameForMusicalBeat(
  musicalBeat: number,
  beatsPerBar: number,
  timeline: TimelineSection[]
): string {
  if (musicalBeat < 0) return 'Pre-Roll';
  const barNum = Math.floor(musicalBeat / beatsPerBar) + 1;
  const sec = timeline.find(
    (s) => s.startBar > 0 && barNum >= s.startBar && barNum < s.startBar + s.lengthBars
  );
  return sec?.name ?? timeline[timeline.length - 1]?.name ?? 'Arrangement';
}

function sanitizeTrackNotes(
  rawNotes: MidiNoteEvent[],
  ppq: number,
  maxMidiTicks: number
): { notes: MidiNoteEvent[]; duplicatesRemoved: number; overlapsFixed: number } {
  const sorted = [...rawNotes].sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  const seen = new Set<string>();
  const deduped: MidiNoteEvent[] = [];
  let duplicatesRemoved = 0;

  for (const n of sorted) {
    if (n.startTick < 0 || n.startTick >= maxMidiTicks) continue;
    const key = `${n.pitch}@${n.startTick}`;
    if (seen.has(key)) {
      duplicatesRemoved++;
      continue;
    }
    seen.add(key);
    deduped.push({ ...n });
  }

  // Prevent same-pitch note overlaps by clamping previous note duration before next startTick
  let overlapsFixed = 0;
  const lastByPitch = new Map<number, MidiNoteEvent>();
  for (const n of deduped) {
    const prev = lastByPitch.get(n.pitch);
    if (prev) {
      const prevEndTick = Math.round((prev.midiBeat + prev.durationBeats) * ppq);
      if (prevEndTick > n.startTick) {
        const clampedTicks = Math.max(1, n.startTick - prev.startTick - 1);
        prev.durationBeats = Number((clampedTicks / ppq).toFixed(4));
        overlapsFixed++;
      }
    }
    // Also clamp note end within total audio duration
    const endTick = Math.round((n.midiBeat + n.durationBeats) * ppq);
    if (endTick > maxMidiTicks) {
      const clampedTicks = Math.max(1, maxMidiTicks - n.startTick);
      n.durationBeats = Number((clampedTicks / ppq).toFixed(4));
    }
    lastByPitch.set(n.pitch, n);
  }

  return { notes: deduped, duplicatesRemoved, overlapsFixed };
}

function convertDetectedOnsetsToNotes(
  onsets: DetectedOnsetEvent[],
  pitch: number,
  durationBeats: number,
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): MidiNoteEvent[] {
  const notes: MidiNoteEvent[] = [];
  const bpm = config.bpm;
  const preRoll = config.preRollSeconds;

  for (const o of onsets) {
    // Convert raw onset time (from audio start 0.000 s) into musical beats relative to Bar 1
    const rawMusicalBeat = ((o.timeSec - preRoll) * bpm) / 60;
    const qMusicalBeat = quantizeMusicalBeat(rawMusicalBeat, config.gridSubdivision);
    // Apply pre-roll audioOffsetBeats ONCE when mapping musical beat -> MIDI file beat
    const midiBeat = qMusicalBeat + audioOffsetBeats;
    if (midiBeat < 0) continue;

    const startTick = Math.max(0, Math.round(midiBeat * ppq));
    const velocity = Math.max(
      40,
      Math.min(127, Math.round(72 + Math.min(1, o.strength / 2.2) * 55))
    );

    notes.push({
      pitch,
      noteName: midiNumberToName(pitch),
      startBeat: Number(qMusicalBeat.toFixed(4)),
      midiBeat: Number(midiBeat.toFixed(4)),
      startTick,
      durationBeats: Number(durationBeats.toFixed(4)),
      velocity,
      barLabel: formatBarBeat(qMusicalBeat, beatsPerBar),
      sectionName: sectionNameForMusicalBeat(qMusicalBeat, beatsPerBar, timeline),
      confidence: o.confidence,
    });
  }

  return notes;
}

function generateNotesForTrack(
  spec: AbletonTrackSpec,
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): { notes: MidiNoteEvent[]; sourceStatus: ProvenanceStatus; confidence: number } {
  const notes: MidiNoteEvent[] = [];
  const drumMap = config.midiDrumMap ?? DEFAULT_MIDI_DRUM_MAP;
  const intervals = getScaleIntervals(config.keyScale);
  const rootBass = rootNoteToMidi(config.keyRoot, 1);
  const fourthBass = rootBass + intervals[3];
  const fifthBass = rootBass + intervals[4];
  const sixthBass = rootBass + intervals[5];

  const rootPad = rootNoteToMidi(config.keyRoot, 3);
  const padTriad = [rootPad, rootPad + intervals[2], rootPad + intervals[4]];
  const screech1Phrase = [
    rootNoteToMidi(config.keyRoot, 4) + intervals[1],
    rootNoteToMidi(config.keyRoot, 4),
    rootNoteToMidi(config.keyRoot, 4) - 1,
    rootNoteToMidi(config.keyRoot, 4) + 1,
  ];
  const screech2High = rootNoteToMidi(config.keyRoot, 5);

  const pushNote = (
    pitch: number,
    musicalStartBeat: number,
    durationBeats: number,
    velocity: number,
    sectionName: string
  ) => {
    const safePitch = Math.max(0, Math.min(127, Math.round(pitch)));
    const safeVel = Math.max(1, Math.min(127, Math.round(velocity)));
    const safeStart = Number(musicalStartBeat.toFixed(4));
    const midiBeat = Number((safeStart + audioOffsetBeats).toFixed(4));
    if (midiBeat < 0) return;
    const startTick = Math.max(0, Math.round(midiBeat * ppq));
    const safeDur = Math.max(0.0625, Number(durationBeats.toFixed(4)));
    notes.push({
      pitch: safePitch,
      noteName: midiNumberToName(safePitch),
      startBeat: safeStart,
      midiBeat,
      startTick,
      durationBeats: safeDur,
      velocity: safeVel,
      barLabel: formatBarBeat(safeStart, beatsPerBar),
      sectionName,
    });
  };

  // 0) Dedicated evidence-driven bass generator for 01_Sub_Drone_Bass & 02_Sub_Rumble_Bass
  if (spec.name === '01_Sub_Drone_Bass' || spec.name === '02_Sub_Rumble_Bass') {
    const bassResult = generateBassTrackEvents(
      config,
      timeline,
      beatsPerBar,
      audioOffsetBeats,
      ppq
    );
    return {
      notes: bassResult.notes,
      sourceStatus: bassResult.sourceStatus,
      confidence: bassResult.confidence,
    };
  }

  // 1) If uploaded custom audio produced real full-length detected onsets / Phase 2 musicalAnalysis, use them directly!
  const rawOnsets = config.audioInfo.detectedOnsets;
  const musical = config.audioInfo.musicalAnalysis;
  const layerOverride = config.layerReviewOverrides?.[spec.name];
  const confFloor = layerOverride?.confidenceThreshold ?? 0;
  const forceQuantize =
    layerOverride?.classificationMode === 'quantize-grid' ||
    config.preserveMicrotiming === false;
  const preserveTiming =
    !forceQuantize &&
    (layerOverride?.classificationMode === 'preserve-microtiming' ||
      config.preserveMicrotiming === true ||
      Boolean(musical?.percussionGroove.measurableMicrotiming));

  const resolveAudioBeat = (
    timeSec: number,
    preserveMicro: boolean
  ): { musicalBeat: number; midiBeat: number; microtimingMs: number } => {
    const rawMusicalBeat = ((timeSec - config.preRollSeconds) * config.bpm) / 60;
    const qMusicalBeat = quantizeMusicalBeat(rawMusicalBeat, config.gridSubdivision);
    const secPerBeat = 60 / config.bpm;
    const rawDevMs = (rawMusicalBeat - qMusicalBeat) * secPerBeat * 1000;
    if (preserveMicro && Math.abs(rawDevMs) >= 1.5 && Math.abs(rawDevMs) <= 38) {
      return {
        musicalBeat: Number(rawMusicalBeat.toFixed(4)),
        midiBeat: Number((rawMusicalBeat + audioOffsetBeats).toFixed(4)),
        microtimingMs: Number(rawDevMs.toFixed(1)),
      };
    }
    return {
      musicalBeat: Number(qMusicalBeat.toFixed(4)),
      midiBeat: Number((qMusicalBeat + audioOffsetBeats).toFixed(4)),
      microtimingMs: 0,
    };
  };

  if (
    config.audioInfo.measurementSource === 'web-audio-decoded' &&
    rawOnsets &&
    rawOnsets.length > 0
  ) {
    if (
      spec.name === '01_Kick_Main' ||
      spec.name === '03A_Kick_Main_Tok_Punch' ||
      spec.name === '03_Kick_Main_Synth_Roar'
    ) {
      if (musical && musical.kickProfile.events.length > 0) {
        const kickNotes: MidiNoteEvent[] = [];
        const filtered = musical.kickProfile.events.filter((e) => e.confidence >= confFloor);
        for (const ev of filtered) {
          const { musicalBeat, midiBeat, microtimingMs } = resolveAudioBeat(ev.timeSec, preserveTiming);
          if (midiBeat < 0) continue;
          const isAltKick =
            ev.variationClass === 'tight-short' ||
            ev.variationClass === 'build-filtered' ||
            ev.variationClass === 'sub-bloom';
          const pitch = isAltKick ? drumMap.kickAlt : drumMap.kickMain;
          const durBeats = Math.max(
            0.2,
            Math.min(0.85, (ev.tailDurationMs / 1000) * (config.bpm / 60))
          );
          const relBody = Math.max(0, Math.min(1, (ev.bodyRmsDb + 26) / 22));
          const vel = Math.max(58, Math.min(127, Math.round(78 + relBody * 49)));
          kickNotes.push({
            pitch,
            noteName: midiNumberToName(pitch),
            startBeat: musicalBeat,
            midiBeat,
            startTick: Math.max(0, Math.round(midiBeat * ppq)),
            durationBeats: Number(durBeats.toFixed(4)),
            velocity: vel,
            barLabel: formatBarBeat(musicalBeat, beatsPerBar),
            sectionName: sectionNameForMusicalBeat(musicalBeat, beatsPerBar, timeline),
            microtimingMs,
            confidence: ev.confidence,
            provenance: 'Audio-Detected',
            sourceEvidence: `Kick ${ev.variationClass} (tail ${ev.tailDurationMs} ms, decay ${ev.lowFreqDecayDbPer100ms} dB/100ms, sharp ${ev.transientSharpness} dB)`,
          });
        }
        if (kickNotes.length > 0) {
          const avgConf =
            filtered.reduce((a, b) => a + b.confidence, 0) / Math.max(1, filtered.length);
          return {
            notes: kickNotes,
            sourceStatus: 'Audio-Detected',
            confidence: Number(avgConf.toFixed(2)),
          };
        }
      }

      const kicks = rawOnsets.filter(
        (o) => o.candidateClass === 'kick-candidate' && o.confidence >= confFloor
      );
      if (kicks.length > 0) {
        const converted = convertDetectedOnsetsToNotes(
          kicks,
          drumMap.kickMain,
          0.45,
          config,
          timeline,
          beatsPerBar,
          audioOffsetBeats,
          ppq
        );
        const avgConf =
          kicks.reduce((a, b) => a + b.confidence, 0) / Math.max(1, kicks.length);
        return {
          notes: converted,
          sourceStatus: 'Audio-Detected',
          confidence: Number(avgConf.toFixed(2)),
        };
      }
    }

    if (
      spec.name === '03_Drums_Kit_Rack' ||
      spec.name === '06_Clap_Backbeat' ||
      spec.name === '08_OpenHat_Ride_Offbeat' ||
      spec.name === '07_Snare_Buildup_Roll'
    ) {
      if (musical && musical.percussionGroove.events.length > 0) {
        const grooveEvents = musical.percussionGroove.events.filter((e) => {
          if (e.confidence < confFloor) return false;
          if (spec.name === '06_Clap_Backbeat') return e.instrument === 'clap' || e.instrument === 'metallic-perc';
          if (spec.name === '07_Snare_Buildup_Roll') return e.instrument === 'snare';
          if (spec.name === '08_OpenHat_Ride_Offbeat') return e.instrument === 'open-hat' || e.instrument === 'closed-hat';
          return true;
        });

        const percNotes: MidiNoteEvent[] = [];
        for (const ev of grooveEvents) {
          const { musicalBeat, midiBeat, microtimingMs } = resolveAudioBeat(ev.timeSec, preserveTiming);
          if (midiBeat < 0) continue;
          const pitch =
            ev.instrument === 'closed-hat'
              ? drumMap.closedHat
              : ev.instrument === 'open-hat'
                ? drumMap.openHat
                : ev.instrument === 'clap'
                  ? drumMap.clap
                  : ev.instrument === 'snare'
                    ? drumMap.snare
                    : Math.min(127, drumMap.closedHat + 3);
          const durBeats =
            ev.instrument === 'open-hat'
              ? 0.38
              : ev.instrument === 'closed-hat'
                ? 0.16
                : 0.25;
          const vel = Math.max(
            42,
            Math.min(127, Math.round(68 + Math.min(1, ev.strength / 1.8) * 57))
          );
          percNotes.push({
            pitch,
            noteName: midiNumberToName(pitch),
            startBeat: musicalBeat,
            midiBeat,
            startTick: Math.max(0, Math.round(midiBeat * ppq)),
            durationBeats: durBeats,
            velocity: vel,
            barLabel: formatBarBeat(musicalBeat, beatsPerBar),
            sectionName: sectionNameForMusicalBeat(musicalBeat, beatsPerBar, timeline),
            microtimingMs,
            confidence: ev.confidence,
            provenance: 'Audio-Detected',
            sourceEvidence: `${ev.instrument} (centroid ${ev.spectralCentroidHz} Hz, decay ${ev.decayMs} ms, microtiming ${ev.microtimingMs > 0 ? '+' : ''}${ev.microtimingMs} ms)`,
          });
        }

        if (percNotes.length > 0) {
          const avgConf =
            grooveEvents.reduce((a, b) => a + b.confidence, 0) / Math.max(1, grooveEvents.length);
          return {
            notes: percNotes,
            sourceStatus: 'Audio-Detected',
            confidence: Number(avgConf.toFixed(2)),
          };
        }
      }

      if (spec.name === '03_Drums_Kit_Rack') {
        const percs = rawOnsets.filter(
          (o) => o.candidateClass === 'percussion-candidate' && o.confidence >= confFloor
        );
        const hats = rawOnsets.filter(
          (o) => o.candidateClass === 'hat-candidate' && o.confidence >= confFloor
        );
        const combined = [
          ...convertDetectedOnsetsToNotes(
            percs,
            drumMap.clap,
            0.25,
            config,
            timeline,
            beatsPerBar,
            audioOffsetBeats,
            ppq
          ),
          ...convertDetectedOnsetsToNotes(
            hats,
            drumMap.openHat,
            0.35,
            config,
            timeline,
            beatsPerBar,
            audioOffsetBeats,
            ppq
          ),
        ];
        if (combined.length > 0) {
          const allEv = [...percs, ...hats];
          const avgConf =
            allEv.reduce((a, b) => a + b.confidence, 0) / Math.max(1, allEv.length);
          return {
            notes: combined,
            sourceStatus: 'Audio-Detected',
            confidence: Number(avgConf.toFixed(2)),
          };
        }
      }

      if (spec.name === '06_Clap_Backbeat') {
        const percs = rawOnsets.filter(
          (o) => o.candidateClass === 'percussion-candidate' && o.confidence >= confFloor
        );
        if (percs.length > 0) {
          const converted = convertDetectedOnsetsToNotes(
            percs,
            drumMap.clap,
            0.25,
            config,
            timeline,
            beatsPerBar,
            audioOffsetBeats,
            ppq
          );
          const avgConf =
            percs.reduce((a, b) => a + b.confidence, 0) / Math.max(1, percs.length);
          return {
            notes: converted,
            sourceStatus: 'Audio-Detected',
            confidence: Number(avgConf.toFixed(2)),
          };
        }
      }

      if (spec.name === '08_OpenHat_Ride_Offbeat') {
        const hats = rawOnsets.filter(
          (o) => o.candidateClass === 'hat-candidate' && o.confidence >= confFloor
        );
        if (hats.length > 0) {
          const converted = convertDetectedOnsetsToNotes(
            hats,
            drumMap.openHat,
            0.35,
            config,
            timeline,
            beatsPerBar,
            audioOffsetBeats,
            ppq
          );
          const avgConf =
            hats.reduce((a, b) => a + b.confidence, 0) / Math.max(1, hats.length);
          return {
            notes: converted,
            sourceStatus: 'Audio-Detected',
            confidence: Number(avgConf.toFixed(2)),
          };
        }
      }
    }

    // Spectral-evidence-driven Synth / Pad / Acid / Screech generation on real decoded audio
    if (
      musical &&
      musical.synthHarmonic.segments.length > 0 &&
      (spec.name === '04_Synths_Pads_Screech' ||
        spec.name === '13_Dark_Cinematic_Pads' ||
        spec.name === '07_Screech_Lead' ||
        spec.name === '14_Screech_1_RawPitchBend' ||
        spec.name === '15_Screech_2_HighSiren')
    ) {
      const isPadTrack =
        spec.name === '04_Synths_Pads_Screech' || spec.name === '13_Dark_Cinematic_Pads';
      const synthNotes: MidiNoteEvent[] = [];
      let confSum = 0;
      let segUsed = 0;

      for (const seg of musical.synthHarmonic.segments) {
        if (seg.confidence < confFloor) continue;
        if (seg.textureClass === 'none' || seg.estimatedMidiPitches.length === 0) continue;
        if (
          layerOverride?.classificationMode === 'strict-detected' &&
          seg.pitchResolutionStatus !== 'detected'
        ) {
          continue;
        }
        const matchesTrackRole = isPadTrack
          ? seg.textureClass === 'sustained-pad' || seg.textureClass === 'repeating-motif'
          : seg.textureClass === 'acid-sequence' || seg.textureClass === 'repeating-motif';
        if (!matchesTrackRole) continue;

        const segStartBeat = (seg.barStart - 1) * beatsPerBar;
        const segBars = Math.max(1, seg.barEnd - seg.barStart + 1);
        const relLevel = Math.max(
          0,
          Math.min(1, (seg.measuredSpectralEvidence.midHighRmsDb + 48) / 28)
        );
        const baseVel = Math.round(72 + relLevel * 44);
        segUsed++;
        confSum += seg.confidence;

        if (isPadTrack && seg.textureClass === 'sustained-pad') {
          for (const p of seg.estimatedMidiPitches) {
            const midiBeat = segStartBeat + audioOffsetBeats;
            if (midiBeat < 0) continue;
            synthNotes.push({
              pitch: p,
              noteName: midiNumberToName(p),
              startBeat: Number(segStartBeat.toFixed(4)),
              midiBeat: Number(midiBeat.toFixed(4)),
              startTick: Math.max(0, Math.round(midiBeat * ppq)),
              durationBeats: Number((segBars * beatsPerBar - 0.1).toFixed(4)),
              velocity: baseVel,
              barLabel: formatBarBeat(segStartBeat, beatsPerBar),
              sectionName: sectionNameForMusicalBeat(segStartBeat, beatsPerBar, timeline),
              microtimingMs: 0,
              confidence: seg.confidence,
              provenance: 'Estimated',
              pitchResolutionStatus: seg.pitchResolutionStatus,
              sourceEvidence: `Measured spectral pad (centroid ${seg.measuredSpectralEvidence.spectralCentroidHz} Hz, flatness ${seg.measuredSpectralEvidence.spectralFlatness}, bass relation ${seg.bassRelationship})`,
            });
          }
        } else if (seg.textureClass === 'acid-sequence') {
          // 16th-note accented acid motif cycling across estimated pitches
          const steps = [0, 0.75, 1.5, 2.25, 3.0, 3.5];
          for (let b = 0; b < segBars; b++) {
            for (let sIdx = 0; sIdx < steps.length; sIdx++) {
              const p = seg.estimatedMidiPitches[sIdx % seg.estimatedMidiPitches.length] + (sIdx === 3 ? 12 : 0);
              const sb = segStartBeat + b * beatsPerBar + steps[sIdx];
              const midiBeat = sb + audioOffsetBeats;
              if (midiBeat < 0) continue;
              synthNotes.push({
                pitch: Math.min(96, p),
                noteName: midiNumberToName(Math.min(96, p)),
                startBeat: Number(sb.toFixed(4)),
                midiBeat: Number(midiBeat.toFixed(4)),
                startTick: Math.max(0, Math.round(midiBeat * ppq)),
                durationBeats: 0.35,
                velocity: Math.min(124, baseVel + (sIdx % 3 === 0 ? 12 : 0)),
                barLabel: formatBarBeat(sb, beatsPerBar),
                sectionName: sectionNameForMusicalBeat(sb, beatsPerBar, timeline),
                microtimingMs: 0,
                confidence: seg.confidence,
                provenance: 'Estimated',
                pitchResolutionStatus: seg.pitchResolutionStatus,
                sourceEvidence: `Measured acid flux (${seg.measuredSpectralEvidence.fluxModulation}, centroid ${seg.measuredSpectralEvidence.spectralCentroidHz} Hz); estimated pitch`,
              });
            }
          }
        } else {
          // Repeating motif: rhythmic half-bar / syncopated hits varying per section energy
          for (let b = 0; b < segBars; b++) {
            const p0 = seg.estimatedMidiPitches[b % seg.estimatedMidiPitches.length];
            const sb = segStartBeat + b * beatsPerBar + (b % 2 === 1 ? 0.5 : 0);
            const midiBeat = sb + audioOffsetBeats;
            if (midiBeat < 0) continue;
            synthNotes.push({
              pitch: Math.min(96, p0),
              noteName: midiNumberToName(Math.min(96, p0)),
              startBeat: Number(sb.toFixed(4)),
              midiBeat: Number(midiBeat.toFixed(4)),
              startTick: Math.max(0, Math.round(midiBeat * ppq)),
              durationBeats: 1.5,
              velocity: baseVel,
              barLabel: formatBarBeat(sb, beatsPerBar),
              sectionName: sectionNameForMusicalBeat(sb, beatsPerBar, timeline),
              microtimingMs: 0,
              confidence: seg.confidence,
              provenance: 'Estimated',
              pitchResolutionStatus: seg.pitchResolutionStatus,
              sourceEvidence: `Repeating harmonic motif (chroma peak ${seg.measuredSpectralEvidence.chromaPeakStrength}, relation ${seg.bassRelationship})`,
            });
          }
        }
      }

      if (synthNotes.length > 0) {
        return {
          notes: synthNotes,
          sourceStatus: 'Estimated',
          confidence: Number((confSum / Math.max(1, segUsed)).toFixed(2)),
        };
      }
    }
  }

  // 2) Reference Preset or Computed Template MIDI generation — NEVER claims 'Exact Measured'!
  const isPreset = isSeeMeComingPreset(config);
  const baseStatus: ProvenanceStatus =
    isPreset && config.bpm === 160 && config.timeSignature === '4/4'
      ? 'Reference Preset'
      : 'Computed Template';
  const baseConfidence = baseStatus === 'Reference Preset' ? 0.85 : 0.6;

  const activeTimeline = timeline.filter((s) => s.startBar > 0);
  const swingOffset = config.gridSubdivision === '1/16 Swing' ? 0.06 : 0;

  for (const sec of activeTimeline) {
    const secStartBeat = (sec.startBar - 1) * beatsPerBar;
    const wholeBars = Math.max(1, Math.floor(sec.lengthBars));
    const id = sec.id;
    const cat = sec.category;

    switch (spec.name) {
      case '01_Kick_Main': {
        // Compact Live 12 Lite consolidated kick track: covers Build-up kicks + all Drops
        if (cat === 'Build-up') {
          const activeBuildBars = Math.min(wholeBars, 6);
          for (let bar = 0; bar < activeBuildBars; bar++) {
            for (let beat = 0; beat < beatsPerBar; beat++) {
              pushNote(
                drumMap.kickAlt,
                secStartBeat + bar * beatsPerBar + beat,
                0.5,
                114 + Math.min(12, bar * 2),
                sec.name
              );
            }
          }
        } else if (cat === 'Drop') {
          const isDrop1B = id === 'drop-1b';
          const isDrop2AB = id === 'drop-2a' || id === 'drop-2b';
          const pitch = isDrop1B || isDrop2AB ? drumMap.kickAlt : drumMap.kickMain;
          for (let bar = 0; bar < wholeBars; bar++) {
            const isEighthBar = (bar + 1) % 8 === 0;
            const isFourthBar = (bar + 1) % 4 === 0;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              if (!isDrop1B && !isDrop2AB && isEighthBar && beat >= beatsPerBar - 2) continue;
              if ((isDrop1B || isDrop2AB) && isFourthBar && beat === beatsPerBar - 1) continue;
              pushNote(pitch, secStartBeat + bar * beatsPerBar + beat, 0.72, 127, sec.name);
            }
          }
        }
        break;
      }

      case '02_Sub_Rumble_Bass':
      case '01_Sub_Drone_Bass': {
        // Handled above by evidence-driven generateBassTrackEvents()
        break;
      }

      case '03_Drums_Kit_Rack': {
        // Consolidated Lite Drum Rack: Backbeat Claps + Build Snare Rolls + Offbeat Hats
        const hasClap =
          cat === 'Build-up' ||
          id === 'drop-1a2' ||
          id === 'drop-1c' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop');

        if (hasClap) {
          const clapBeats = beatsPerBar >= 4 ? [1, 3] : [1];
          for (let bar = 0; bar < wholeBars; bar++) {
            for (const b of clapBeats) {
              pushNote(drumMap.clap, secStartBeat + bar * beatsPerBar + b, 0.25, 118, sec.name);
            }
          }
        }

        if (cat === 'Build-up' && id !== 'pre-build') {
          const rollStartBar = Math.max(0, wholeBars - 4);
          const rollBars = wholeBars - rollStartBar;
          const totalSubSteps = rollBars * beatsPerBar;
          let stepIndex = 0;
          for (let relBar = 0; relBar < rollBars; relBar++) {
            const absBarStart = secStartBeat + (rollStartBar + relBar) * beatsPerBar;
            const subdiv =
              relBar === 0
                ? 1
                : relBar === 1
                  ? 2
                  : config.gridSubdivision === '1/8 Triplet'
                    ? 3
                    : 4;
            const stepLen = 1 / subdiv;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              for (let s = 0; s < subdiv; s++) {
                if (relBar === rollBars - 1 && beat === beatsPerBar - 1) continue;
                const progress = Math.min(1, stepIndex / Math.max(1, totalSubSteps * 2.5));
                const vel = Math.round(70 + progress * 57);
                const swing = subdiv === 4 && s % 2 === 1 ? swingOffset : 0;
                pushNote(
                  drumMap.snare,
                  absBarStart + beat + s * stepLen + swing,
                  stepLen * 0.8,
                  vel,
                  sec.name
                );
                stepIndex++;
              }
            }
          }
        }

        const hasHat =
          id === 'drop-1c' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop');
        if (hasHat) {
          for (let bar = 0; bar < wholeBars; bar++) {
            for (let beat = 0; beat < beatsPerBar; beat++) {
              pushNote(
                drumMap.openHat,
                secStartBeat + bar * beatsPerBar + beat + 0.5 + swingOffset * 0.5,
                0.4,
                beat % 2 === 1 ? 114 : 104,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '04_Synths_Pads_Screech':
      case '13_Dark_Cinematic_Pads': {
        if (cat === 'Intro' || cat === 'Break') {
          const rootOffsets = [0, intervals[5] - 12, intervals[3] - 12, 0];
          for (let b = 0; b < wholeBars; b += 4) {
            const chunkBars = Math.min(4, wholeBars - b);
            const shift = rootOffsets[Math.floor(b / 4) % rootOffsets.length];
            for (const chordTone of padTriad) {
              pushNote(
                chordTone + shift,
                secStartBeat + b * beatsPerBar,
                chunkBars * beatsPerBar - 0.15,
                88,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '07_Screech_Lead': {
        if (id === 'pre-build' || id === 'drop-1c') {
          for (let bar = 0; bar < wholeBars; bar++) {
            const pitch = screech1Phrase[bar % screech1Phrase.length];
            pushNote(pitch, secStartBeat + bar * beatsPerBar, beatsPerBar * 0.75, 116, sec.name);
          }
        } else if (
          id === 'drop-2a' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop')
        ) {
          for (let bar = 0; bar < wholeBars; bar++) {
            const isAlt = bar % 2 === 1;
            pushNote(
              isAlt ? screech2High + 1 : screech2High,
              secStartBeat + bar * beatsPerBar,
              0.75,
              114,
              sec.name
            );
            if (beatsPerBar >= 4) {
              pushNote(
                isAlt ? screech2High + 3 : screech2High + 1,
                secStartBeat + bar * beatsPerBar + 2.5,
                0.75,
                108,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '02_Kick_Buildup': {
        if (cat === 'Build-up' && id !== 'pre-build') {
          const activeBuildBars = Math.min(wholeBars, 6);
          for (let bar = 0; bar < activeBuildBars; bar++) {
            for (let beat = 0; beat < beatsPerBar; beat++) {
              pushNote(
                drumMap.kickMain,
                secStartBeat + bar * beatsPerBar + beat,
                0.5,
                114 + Math.min(12, bar * 2),
                sec.name
              );
            }
          }
        }
        break;
      }

      case '03A_Kick_Main_Tok_Punch':
      case '03B_Kick_Main_Crunch_Tail':
      case '03_Kick_Main_Synth_Roar': {
        const isMainDrop =
          id === 'drop-1a' ||
          id === 'drop-1a2' ||
          id === 'drop-1c' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop');
        if (isMainDrop) {
          const pitch = spec.name === '03A_Kick_Main_Tok_Punch' ? drumMap.kickMain : rootBass;
          const dur = spec.name === '03A_Kick_Main_Tok_Punch' ? 0.25 : 0.92;
          for (let bar = 0; bar < wholeBars; bar++) {
            const isEighthBar = (bar + 1) % 8 === 0;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              if (isEighthBar && beat >= beatsPerBar - 2) continue;
              pushNote(pitch, secStartBeat + bar * beatsPerBar + beat, dur, 127, sec.name);
            }
          }
        }
        break;
      }

      case '04_Kick_Drop1B_SubBloom': {
        if (id === 'drop-1b') {
          for (let bar = 0; bar < wholeBars; bar++) {
            const isCutBar = (bar + 1) % 4 === 0;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              if (isCutBar && beat === beatsPerBar - 1) continue;
              pushNote(
                fifthBass,
                secStartBeat + bar * beatsPerBar + beat,
                0.85,
                beat === 0 ? 127 : 120,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '05_Kick_Drop2AB_Tight': {
        if (id === 'drop-2a' || id === 'drop-2b') {
          for (let bar = 0; bar < wholeBars; bar++) {
            const isFourthBar = (bar + 1) % 4 === 0;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              if (isFourthBar && beat === beatsPerBar - 1) continue;
              pushNote(drumMap.kickAlt, secStartBeat + bar * beatsPerBar + beat, 0.72, 126, sec.name);
            }
          }
        }
        break;
      }

      case '06_Clap_Backbeat': {
        const hasClap =
          cat === 'Build-up' ||
          id === 'drop-1a2' ||
          id === 'drop-1c' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop');
        if (hasClap && id !== 'pre-build') {
          const clapBeats = beatsPerBar >= 4 ? [1, 3] : [1];
          for (let bar = 0; bar < wholeBars; bar++) {
            for (const b of clapBeats) {
              pushNote(drumMap.clap, secStartBeat + bar * beatsPerBar + b, 0.25, 118, sec.name);
            }
          }
        }
        break;
      }

      case '07_Snare_Buildup_Roll': {
        if (cat === 'Build-up' && id !== 'pre-build') {
          const rollStartBar = Math.max(0, wholeBars - 4);
          const rollBars = wholeBars - rollStartBar;
          const totalSubSteps = rollBars * beatsPerBar;
          let stepIndex = 0;
          for (let relBar = 0; relBar < rollBars; relBar++) {
            const absBarStart = secStartBeat + (rollStartBar + relBar) * beatsPerBar;
            const subdiv =
              relBar === 0
                ? 1
                : relBar === 1
                  ? 2
                  : config.gridSubdivision === '1/8 Triplet'
                    ? 3
                    : 4;
            const stepLen = 1 / subdiv;
            for (let beat = 0; beat < beatsPerBar; beat++) {
              for (let s = 0; s < subdiv; s++) {
                if (relBar === rollBars - 1 && beat === beatsPerBar - 1) continue;
                const progress = Math.min(1, stepIndex / Math.max(1, totalSubSteps * 2.5));
                const vel = Math.round(70 + progress * 57);
                const swing = subdiv === 4 && s % 2 === 1 ? swingOffset : 0;
                pushNote(
                  drumMap.snare,
                  absBarStart + beat + s * stepLen + swing,
                  stepLen * 0.8,
                  vel,
                  sec.name
                );
                stepIndex++;
              }
            }
          }
        }
        break;
      }

      case '08_OpenHat_Ride_Offbeat': {
        const hasHat =
          id === 'drop-1c' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop');
        if (hasHat) {
          for (let bar = 0; bar < wholeBars; bar++) {
            for (let beat = 0; beat < beatsPerBar; beat++) {
              pushNote(
                drumMap.openHat,
                secStartBeat + bar * beatsPerBar + beat + 0.5 + swingOffset * 0.5,
                0.4,
                beat % 2 === 1 ? 114 : 104,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '14_Screech_1_RawPitchBend': {
        if (id === 'pre-build' || id === 'drop-1c' || (!isPreset && cat === 'Build-up')) {
          for (let bar = 0; bar < wholeBars; bar++) {
            const pitch = screech1Phrase[bar % screech1Phrase.length];
            pushNote(pitch, secStartBeat + bar * beatsPerBar, beatsPerBar * 0.75, 116, sec.name);
            if (beatsPerBar >= 4) {
              pushNote(
                pitch + 1,
                secStartBeat + bar * beatsPerBar + 3.0,
                0.75,
                108,
                sec.name
              );
            }
          }
        }
        break;
      }

      case '15_Screech_2_HighSiren': {
        if (
          id === 'drop-2a' ||
          id === 'drop-2b' ||
          id === 'drop-2c' ||
          id === 'drop-2d' ||
          (!isPreset && cat === 'Drop')
        ) {
          for (let bar = 0; bar < wholeBars; bar++) {
            const isAlt = bar % 2 === 1;
            pushNote(
              isAlt ? screech2High + 1 : screech2High,
              secStartBeat + bar * beatsPerBar,
              0.75,
              114,
              sec.name
            );
            if (beatsPerBar >= 4) {
              pushNote(
                isAlt ? screech2High + 3 : screech2High + 1,
                secStartBeat + bar * beatsPerBar + 2.5,
                0.75,
                108,
                sec.name
              );
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  return { notes, sourceStatus: baseStatus, confidence: baseConfidence };
}

/**
 * Edition-independent canonical MIDI track specifications derived purely from
 * enabled musical modules and kick strategy — NEVER from the selected Ableton
 * Live edition. Ensures the exact same MIDI files work identically across
 * Live 12 Lite, Standard, and Suite.
 */
export function buildCanonicalMidiTrackSpecs(config: TrackConfig): AbletonTrackSpec[] {
  const keyLabel = `${config.keyRoot} ${config.keyScale}`;
  const specs: AbletonTrackSpec[] = [];
  let idx = 1;

  if (config.modules['kick-bass']) {
    specs.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '01_Sub_Drone_Bass',
      moduleId: 'kick-bass',
      sourceInstrument: 'Canonical Sub & Bass Synth (Edition-Independent)',
      nativeDevices: [],
      midiPattern: `Sub-drone & low-end harmonic events in ${keyLabel}`,
      fxChain: [],
      stereoRule: 'Mono sub <140 Hz',
    });

    if (config.kickStrategy !== 'single-resampled-audio') {
      specs.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '01_Kick_Main',
        moduleId: 'kick-bass',
        sourceInstrument: 'Canonical Kick Trigger Layer (Edition-Independent)',
        nativeDevices: [],
        midiPattern: `4/4 kick triggers @ ${config.bpm} BPM (MIDI ${config.midiDrumMap.kickMain}/${config.midiDrumMap.kickAlt})`,
        fxChain: [],
        stereoRule: 'Strictly mono',
      });
    }
  }

  if (config.modules['drums-percussion']) {
    specs.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '03_Drums_Kit_Rack',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Canonical Drum Kit Rack (Clap, Snare, Hats & Percs)',
      nativeDevices: [],
      midiPattern: `Clap (${config.midiDrumMap.clap}), Snare (${config.midiDrumMap.snare}), Hats (${config.midiDrumMap.closedHat}/${config.midiDrumMap.openHat})`,
      fxChain: [],
      stereoRule: 'Centered snare/clap, controlled stereo hats',
    });
  }

  if (config.modules['synths-sounddesign']) {
    specs.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '04_Synths_Pads_Screech',
      moduleId: 'synths-sounddesign',
      sourceInstrument: 'Canonical Harmonic Pad & Atmosphere Layer',
      nativeDevices: [],
      midiPattern: `${keyLabel} harmonic pad progression & atmosphere`,
      fxChain: [],
      stereoRule: 'Wide stereo above 150 Hz',
    });

    specs.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '07_Screech_Lead',
      moduleId: 'synths-sounddesign',
      sourceInstrument: 'Canonical Industrial Screech & Acid Lead Layer',
      nativeDevices: [],
      midiPattern: `${keyLabel} high-tension lead, glide & acid motifs`,
      fxChain: [],
      stereoRule: 'Focused center-mid',
    });
  }

  return specs;
}

export function buildMidiProjectAnalysis(
  config: TrackConfig,
  _plan: AbletonReconstructionPlan,
  timeline: TimelineSection[]
): MidiProjectAnalysis {
  const ppq = 480;
  const bpm = config.bpm;
  const beatsPerBar = beatsPerBarFromSignature(config.timeSignature);
  const preRollSeconds = Math.max(0, config.preRollSeconds);
  const audioDurationSec = Math.max(1, config.audioInfo.durationSec);

  // Audio start = tick 0. Pre-roll offset applied ONCE!
  const audioOffsetBeats = (preRollSeconds * bpm) / 60;
  const bar1Tick = Math.round(audioOffsetBeats * ppq);
  const totalAudioBeats = (audioDurationSec * bpm) / 60;
  const totalMidiTicks = Math.max(bar1Tick + ppq, Math.round(totalAudioBeats * ppq));
  const totalMidiDurationSec = Number(((totalMidiTicks / ppq) * (60 / bpm)).toFixed(3));

  const activeSections = timeline.filter((s) => s.startBar > 0);
  const totalBars = activeSections.reduce((acc, s) => acc + s.lengthBars, 0);
  const totalBeats = totalBars * beatsPerBar;

  // Canonical MIDI tracks are strictly edition-independent (same .mid across Lite, Standard & Suite)
  const midiSpecs = buildCanonicalMidiTrackSpecs(config);
  const tracks: MidiTrackAnalysis[] = [];
  let synthChan = 0;
  let totalDuplicatesRemoved = 0;
  let totalOverlapsFixed = 0;
  let globalFirstTick: number | null = null;
  let globalLastTick: number | null = null;

  for (const spec of midiSpecs) {
    const isDrum = spec.group === 'DRUMS' || spec.name.includes('Kick');
    const channel = isDrum ? 9 : synthChan === 9 ? ++synthChan : synthChan++;
    const safeChannel = channel % 16;

    const generated = generateNotesForTrack(
      spec,
      config,
      timeline,
      beatsPerBar,
      audioOffsetBeats,
      ppq
    );
    const trackReviewOverride = config.layerReviewOverrides?.[spec.name];
    const filteredGeneratedNotes = trackReviewOverride
      ? generated.notes.filter((n) => {
          if (
            trackReviewOverride.confidenceThreshold > 0 &&
            (n.confidence ?? generated.confidence) < trackReviewOverride.confidenceThreshold
          ) {
            return false;
          }
          if (
            trackReviewOverride.classificationMode === 'strict-detected' &&
            n.pitchResolutionStatus &&
            n.pitchResolutionStatus !== 'detected'
          ) {
            return false;
          }
          return true;
        })
      : generated.notes;

    const { notes, duplicatesRemoved, overlapsFixed } = sanitizeTrackNotes(
      filteredGeneratedNotes,
      ppq,
      totalMidiTicks
    );
    totalDuplicatesRemoved += duplicatesRemoved;
    totalOverlapsFixed += overlapsFixed;

    const uniqueSections = Array.from(new Set(notes.map((n) => n.sectionName)));
    const uniqueBars = new Set(
      notes.map((n) => Math.max(1, Math.floor(n.startBeat / beatsPerBar) + 1))
    );

    let pitchMin = 127;
    let pitchMax = 0;
    let velMin = 127;
    let velMax = 0;
    let velSum = 0;
    for (const n of notes) {
      if (n.pitch < pitchMin) pitchMin = n.pitch;
      if (n.pitch > pitchMax) pitchMax = n.pitch;
      if (n.velocity < velMin) velMin = n.velocity;
      if (n.velocity > velMax) velMax = n.velocity;
      velSum += n.velocity;
      if (globalFirstTick === null || n.startTick < globalFirstTick) {
        globalFirstTick = n.startTick;
      }
      const endTick = Math.round((n.midiBeat + n.durationBeats) * ppq);
      if (globalLastTick === null || endTick > globalLastTick) {
        globalLastTick = endTick;
      }
    }

    const noteCount = notes.length;
    const activeBars = uniqueBars.size;
    const pitchRangeLabel =
      noteCount === 0
        ? '—'
        : pitchMin === pitchMax
          ? `${midiNumberToName(pitchMin)} (${pitchMin})`
          : `${midiNumberToName(pitchMin)}–${midiNumberToName(pitchMax)}`;

    const firstNoteLabel =
      noteCount > 0 ? `${notes[0].barLabel} (tick ${notes[0].startTick})` : '—';
    const lastNote = noteCount > 0 ? notes[noteCount - 1] : null;
    const lastNoteLabel = lastNote
      ? `${lastNote.barLabel} (tick ${lastNote.startTick})`
      : '—';

    tracks.push({
      id: spec.name,
      name: spec.name,
      group: spec.group,
      channel: safeChannel,
      instrument: spec.sourceInstrument,
      sourceStatus: generated.sourceStatus,
      confidence: generated.confidence,
      quantizeGrid: config.gridSubdivision,
      noteCount,
      pitchMin: noteCount > 0 ? pitchMin : 0,
      pitchMax: noteCount > 0 ? pitchMax : 0,
      pitchRangeLabel,
      velocityMin: noteCount > 0 ? velMin : 0,
      velocityMax: noteCount > 0 ? velMax : 0,
      velocityAvg: noteCount > 0 ? Math.round(velSum / noteCount) : 0,
      firstNoteLabel,
      lastNoteLabel,
      activeBars,
      densityNotesPerBar: activeBars > 0 ? Number((noteCount / activeBars).toFixed(2)) : 0,
      activeSections: uniqueSections,
      notes,
    });
  }

  const totalNotes = tracks.reduce((sum, t) => sum + t.noteCount, 0);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (totalNotes === 0) {
    warnings.push('No MIDI notes generated for the currently enabled modules.');
  }
  if (totalDuplicatesRemoved > 0) {
    warnings.push(`${totalDuplicatesRemoved} duplicate simultaneous notes deduplicated.`);
  }
  if (totalOverlapsFixed > 0) {
    warnings.push(`${totalOverlapsFixed} overlapping same-pitch notes clamped cleanly.`);
  }

  const validation: MidiValidationReport = {
    valid: errors.length === 0,
    errors,
    warnings,
    noteOnCount: totalNotes,
    noteOffCount: totalNotes,
    duplicatesRemoved: totalDuplicatesRemoved,
    overlapsFixed: totalOverlapsFixed,
    bar1Tick,
    audioEndTick: totalMidiTicks,
    firstNoteTick: globalFirstTick,
    lastNoteTick: globalLastTick,
  };

  // Build exact synchronized Bass Event Report from final sanitized bass track notes
  const bassTrack = tracks.find(
    (t) => t.name === '01_Sub_Drone_Bass' || t.name === '02_Sub_Rumble_Bass'
  );
  const bassEventReport: BassEventReportEntry[] = bassTrack
    ? bassTrack.notes.map((n, idx) => {
        const bar = Math.max(1, Math.floor(n.startBeat / beatsPerBar) + 1);
        const beat = Number(((n.startBeat - (bar - 1) * beatsPerBar) + 1).toFixed(2));
        const endTick = Math.min(
          totalMidiTicks,
          Math.max(n.startTick + 1, Math.round((n.midiBeat + n.durationBeats) * ppq))
        );
        const isRefPreset = bassTrack.sourceStatus === 'Reference Preset';
        const isTemplate = bassTrack.sourceStatus === 'Computed Template';
        const pitchResolutionStatus: BassPitchResolutionStatus =
          n.pitchResolutionStatus ?? (isRefPreset ? 'detected' : 'unresolved');
        const pitchSource: BassMidiPitchSource =
          n.pitchSource ?? (isRefPreset ? 'reference-preset' : 'computed-template');
        const noteProvenance = n.provenance ?? bassTrack.sourceStatus;
        const role = n.role ?? 'sustained-sub-drone';

        return {
          index: idx + 1,
          bar,
          beat,
          barLabel: n.barLabel,
          startTick: n.startTick,
          endTick,
          pitch: n.pitch,
          noteName: n.noteName,
          durationBeats: Number(n.durationBeats.toFixed(2)),
          durationBars: Number((n.durationBeats / beatsPerBar).toFixed(2)),
          velocity: n.velocity,
          role,
          sectionName: n.sectionName,
          provenance: noteProvenance,
          pitchResolutionStatus,
          sourceEvidence: n.sourceEvidence ?? `${bassTrack.sourceStatus} bass event`,
          confidence: n.confidence ?? bassTrack.confidence,
          measuredLowFreqEnergy: n.measuredLowFreqEnergy ?? {
            subRmsDb: null,
            transientSubRmsDb: null,
            sustainedSubRmsDb: null,
            modulationCv: null,
            kickDecayDetected: role === 'sub-impact-decay',
            kickBassAmbiguity: isRefPreset ? 'clear' : 'unknown',
            provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
          },
          detectedHarmonicPitch: n.detectedHarmonicPitch ?? {
            pitchClass: isRefPreset ? n.noteName.replace(/\d+$/, '') : null,
            midi: isRefPreset ? n.pitch : null,
            dominantPeakDb: null,
            runnerUpPitchClass: null,
            harmonicMarginDb: null,
            accepted: isRefPreset,
            rejectionReason: isTemplate ? 'No audio PCM uploaded (computed template)' : null,
            provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
          },
          estimatedMusicalPitch: n.estimatedMusicalPitch ?? {
            pitchClass: isRefPreset ? n.noteName.replace(/\d+$/, '') : null,
            midi: isRefPreset ? n.pitch : null,
            harmonicMarginDb: null,
            accepted: isRefPreset,
            status: pitchResolutionStatus,
            confidence: n.confidence ?? bassTrack.confidence,
            provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
          },
          configuredFallbackPitch: n.configuredFallbackPitch ?? {
            pitchClass: config.keyRoot,
            midi: n.pitch,
            noteName: n.noteName,
            used: isTemplate,
            reason: isTemplate ? 'Computed template anchored to configured key root' : null,
            provenance: 'Manually Configured',
          },
          generatedMidiNote: {
            pitch: n.pitch,
            noteName: n.noteName,
            startTick: n.startTick,
            endTick,
            velocity: n.velocity,
            role,
            pitchSource,
            pitchResolutionStatus,
            provenance:
              pitchSource === 'configured-fallback' ? 'Manually Configured' : noteProvenance,
          },
        };
      })
    : [];

  const sectionEnergyProfiles =
    config.audioInfo.musicalAnalysis?.sectionEnergy &&
    config.audioInfo.musicalAnalysis.sectionEnergy.length > 0
      ? config.audioInfo.musicalAnalysis.sectionEnergy
      : analyzeSectionEnergyProfiles(
          timeline,
          config.audioInfo.featureFrames ?? [],
          config.audioInfo.detectedOnsets ?? [],
          config.audioInfo.lowFreqBassProfile ?? []
        );

  const comparisonReport = buildReconstructionComparisonReport({
    bpm,
    preRollSeconds,
    beatsPerBar,
    tracks: tracks.map((t) => ({
      id: t.id,
      name: t.name,
      group: t.group,
      notes: t.notes,
    })),
    bassReport: bassEventReport.map((e) => ({
      bar: e.bar,
      pitchResolutionStatus: e.pitchResolutionStatus,
      confidence: e.confidence,
    })),
    audioInfo: config.audioInfo,
    timeline,
  });

  const draftAnalysis: MidiProjectAnalysis = {
    trackTitle: config.trackTitle.trim(),
    bpm,
    timeSignature: config.timeSignature,
    keyRoot: config.keyRoot,
    keyScale: config.keyScale,
    ppq,
    audioDurationSec,
    preRollSeconds,
    audioOffsetBeats: Number(audioOffsetBeats.toFixed(6)),
    bar1Tick,
    totalMidiTicks,
    totalMidiDurationSec,
    totalBars: Number(totalBars.toFixed(2)),
    totalBeats: Number(totalBeats.toFixed(2)),
    totalNotes,
    sections: activeSections.map((s) => {
      const startBeat = (s.startBar - 1) * beatsPerBar;
      const midiBeat = startBeat + audioOffsetBeats;
      return {
        name: s.name,
        startBar: s.startBar,
        lengthBars: s.lengthBars,
        startBeat: Number(startBeat.toFixed(4)),
        midiBeat: Number(midiBeat.toFixed(4)),
        startTick: Math.round(midiBeat * ppq),
      };
    }),
    tracks,
    bassTrackId: bassTrack?.id ?? null,
    bassEventReport,
    sectionEnergyProfiles,
    comparisonReport,
    validation,
    binaryValidation: {
      valid: true,
      trackChunkCount: 1 + tracks.length,
      ppq,
      detectedBpm: bpm,
      noteOnCount: totalNotes,
      noteOffCount: totalNotes,
      unclosedNotes: 0,
      strayNoteOffs: 0,
      overlappingSamePitchNotes: 0,
      firstNoteTick: globalFirstTick,
      lastNoteOffTick: globalLastTick,
      maxTrackEndTick: totalMidiTicks,
      errors: [],
    },
  };

  // Run genuine post-export binary SMF Note-On / Note-Off validation on the encoded bytes
  const encodedBytes = encodeMidiFile(draftAnalysis);
  const binaryValidation = validateExportedMidiBytes(encodedBytes);
  draftAnalysis.binaryValidation = binaryValidation;
  if (!binaryValidation.valid) {
    draftAnalysis.validation = {
      ...draftAnalysis.validation,
      valid: false,
      errors: [...draftAnalysis.validation.errors, ...binaryValidation.errors],
    };
  } else {
    draftAnalysis.validation = {
      ...draftAnalysis.validation,
      noteOnCount: binaryValidation.noteOnCount,
      noteOffCount: binaryValidation.noteOffCount,
    };
  }

  return draftAnalysis;
}

// ============================================================================
// Standard MIDI File (SMF Type 1) Binary Encoder — Ableton Live Ready (.mid)
// ============================================================================

function encodeVlq(value: number): number[] {
  let v = Math.max(0, Math.round(value));
  const bytes: number[] = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function asciiBytes(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out.push(code <= 0x7f ? code : 0x3f);
  }
  return out;
}

function uint16BE(val: number): number[] {
  return [(val >> 8) & 0xff, val & 0xff];
}

function uint32BE(val: number): number[] {
  return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
}

interface RawMidiEvent {
  tick: number;
  order: number;
  bytes: number[];
}

function buildTrackChunk(events: RawMidiEvent[], endOfTrackMinTick = 0): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let prevTick = 0;

  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    body.push(...encodeVlq(delta), ...ev.bytes);
  }

  // Extend End-of-Track to endOfTrackMinTick (e.g. full audio duration on conductor track)
  const eotDelta = Math.max(0, endOfTrackMinTick - prevTick);
  body.push(...encodeVlq(eotDelta), 0xff, 0x2f, 0x00);

  return [...asciiBytes('MTrk'), ...uint32BE(body.length), ...body];
}

function buildConductorTrack(analysis: MidiProjectAnalysis): number[] {
  const events: RawMidiEvent[] = [];

  // Track Name (strict 7-bit ASCII for universal DAW / SMF parser compatibility)
  const titleBytes = asciiBytes(`${analysis.trackTitle} - Tempo & Markers`);
  events.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x03, ...encodeVlq(titleBytes.length), ...titleBytes],
  });

  // Set Tempo (microseconds per quarter note)
  const usPerQuarter = Math.max(1, Math.round(60_000_000 / analysis.bpm));
  events.push({
    tick: 0,
    order: 1,
    bytes: [
      0xff,
      0x51,
      0x03,
      (usPerQuarter >> 16) & 0xff,
      (usPerQuarter >> 8) & 0xff,
      usPerQuarter & 0xff,
    ],
  });

  // Time Signature (nn, dd power of 2, cc, bb)
  const [nn, ddPow] =
    analysis.timeSignature === '3/4'
      ? [3, 2]
      : analysis.timeSignature === '6/8'
        ? [6, 3]
        : [4, 2];
  events.push({
    tick: 0,
    order: 2,
    bytes: [0xff, 0x58, 0x04, nn, ddPow, 24, 8],
  });

  // Key Signature
  const [sf, mi] = keySignatureMetaBytes(analysis.keyRoot, analysis.keyScale);
  events.push({
    tick: 0,
    order: 3,
    bytes: [0xff, 0x59, 0x02, sf, mi],
  });

  // Explicit Pre-Roll marker at tick 0 when pre-roll > 0
  if (analysis.preRollSeconds > 0.0005) {
    const preBytes = asciiBytes(`Pre-Roll (${analysis.preRollSeconds.toFixed(3)}s)`);
    events.push({
      tick: 0,
      order: 4,
      bytes: [0xff, 0x06, ...encodeVlq(preBytes.length), ...preBytes],
    });
  }

  // Explicit Bar 1 marker at bar1Tick if not already covered cleanly
  const hasBar1Section = analysis.sections.some((s) => s.startBar === 1);
  if (!hasBar1Section) {
    const bar1Bytes = asciiBytes('Bar 1');
    events.push({
      tick: analysis.bar1Tick,
      order: 4,
      bytes: [0xff, 0x06, ...encodeVlq(bar1Bytes.length), ...bar1Bytes],
    });
  }

  // Arrangement Section Markers (0xFF 0x06) with pre-roll offset applied
  for (const sec of analysis.sections) {
    const labelBytes = asciiBytes(`${sec.name} (Bar ${sec.startBar})`);
    events.push({
      tick: sec.startTick,
      order: 5,
      bytes: [0xff, 0x06, ...encodeVlq(labelBytes.length), ...labelBytes],
    });
  }

  // Explicit Audio End marker at full audio duration tick
  const endBytes = asciiBytes(`Audio End (${analysis.audioDurationSec.toFixed(3)}s)`);
  events.push({
    tick: analysis.totalMidiTicks,
    order: 6,
    bytes: [0xff, 0x06, ...encodeVlq(endBytes.length), ...endBytes],
  });

  return buildTrackChunk(events, analysis.totalMidiTicks);
}

function buildMidiNoteTrack(
  track: MidiTrackAnalysis,
  ppq: number,
  totalMidiTicks: number
): number[] {
  const events: RawMidiEvent[] = [];

  const nameBytes = asciiBytes(track.name);
  events.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x03, ...encodeVlq(nameBytes.length), ...nameBytes],
  });

  const instBytes = asciiBytes(track.instrument);
  events.push({
    tick: 0,
    order: 1,
    bytes: [0xff, 0x04, ...encodeVlq(instBytes.length), ...instBytes],
  });

  const ch = track.channel & 0x0f;
  // Normalize, deduplicate (startTick, pitch), and resolve any same-pitch overlaps right at encode time
  const normalized: Array<{ startTick: number; endTick: number; pitch: number; vel: number }> = [];
  for (const note of track.notes) {
    const startTick = Math.max(0, Math.round(note.midiBeat * ppq));
    if (startTick >= totalMidiTicks) continue;
    const endTick = Math.min(
      totalMidiTicks,
      Math.max(startTick + 1, Math.round((note.midiBeat + note.durationBeats) * ppq))
    );
    normalized.push({
      startTick,
      endTick,
      pitch: note.pitch & 0x7f,
      vel: Math.max(1, Math.min(127, Math.round(note.velocity))),
    });
  }
  normalized.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch || b.vel - a.vel);

  // Deduplicate exact (startTick, pitch) collisions and trim overlapping same-pitch notes
  const lastByPitch = new Map<number, { startTick: number; endTick: number; pitch: number; vel: number }>();
  const cleanNotes: Array<{ startTick: number; endTick: number; pitch: number; vel: number }> = [];
  for (const n of normalized) {
    const prev = lastByPitch.get(n.pitch);
    if (prev) {
      if (prev.startTick === n.startTick) {
        // Exact duplicate at identical tick & pitch: keep stronger velocity / longer span
        if (n.vel > prev.vel) prev.vel = n.vel;
        if (n.endTick > prev.endTick) prev.endTick = n.endTick;
        continue;
      }
      if (prev.endTick > n.startTick) {
        prev.endTick = Math.max(prev.startTick + 1, n.startTick);
      }
    }
    cleanNotes.push(n);
    lastByPitch.set(n.pitch, n);
  }

  for (const note of cleanNotes) {
    // Note Off gets order 2 so simultaneous re-triggers close cleanly before new Note On (order 3)
    events.push({
      tick: note.startTick,
      order: 3,
      bytes: [0x90 | ch, note.pitch, note.vel],
    });
    events.push({
      tick: note.endTick,
      order: 2,
      bytes: [0x80 | ch, note.pitch, 0],
    });
  }

  return buildTrackChunk(events, totalMidiTicks);
}

export function encodeMidiFile(analysis: MidiProjectAnalysis): Uint8Array {
  const trackChunks: number[][] = [
    buildConductorTrack(analysis),
    ...analysis.tracks.map((t) => buildMidiNoteTrack(t, analysis.ppq, analysis.totalMidiTicks)),
  ];

  const header: number[] = [
    ...asciiBytes('MThd'),
    ...uint32BE(6),
    ...uint16BE(1), // SMF Type 1 (multi-track)
    ...uint16BE(trackChunks.length),
    ...uint16BE(analysis.ppq),
  ];

  const totalLength = header.length + trackChunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(totalLength);
  let offset = 0;
  out.set(header, offset);
  offset += header.length;
  for (const chunk of trackChunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function encodeSingleTrackMidi(
  analysis: MidiProjectAnalysis,
  trackId: string
): Uint8Array {
  const target = analysis.tracks.find((t) => t.id === trackId);
  if (!target) {
    return encodeMidiFile({ ...analysis, tracks: [] });
  }
  return encodeMidiFile({
    ...analysis,
    tracks: [target],
  });
}

/**
 * Genuine post-export binary Standard MIDI File (SMF Type 1) parser & validator.
 * Verifies every MTrk chunk, Tempo meta event, End-of-Track marker, and every single
 * Note-On / Note-Off pair (ensuring zero unclosed notes, zero stray Note-Offs,
 * and zero overlapping active same-pitch notes).
 */
export function validateExportedMidiBytes(bytes: Uint8Array): BinaryMidiValidationResult {
  const errors: string[] = [];
  let noteOnCount = 0;
  let noteOffCount = 0;
  let unclosedNotes = 0;
  let strayNoteOffs = 0;
  let overlappingSamePitchNotes = 0;
  let firstNoteTick: number | null = null;
  let lastNoteOffTick: number | null = null;
  let maxTrackEndTick = 0;
  let detectedBpm: number | null = null;

  const readU16 = (pos: number) => (bytes[pos] << 8) | bytes[pos + 1];
  const readU32 = (pos: number) =>
    ((bytes[pos] << 24) >>> 0) +
    (bytes[pos + 1] << 16) +
    (bytes[pos + 2] << 8) +
    bytes[pos + 3];
  const readStr = (pos: number, len: number) =>
    String.fromCharCode(...bytes.slice(pos, pos + len));

  if (bytes.length < 14 || readStr(0, 4) !== 'MThd') {
    return {
      valid: false,
      trackChunkCount: 0,
      ppq: 0,
      detectedBpm: null,
      noteOnCount: 0,
      noteOffCount: 0,
      unclosedNotes: 0,
      strayNoteOffs: 0,
      overlappingSamePitchNotes: 0,
      firstNoteTick: null,
      lastNoteOffTick: null,
      maxTrackEndTick: 0,
      errors: ['Invalid or truncated SMF header (missing MThd).'],
    };
  }

  const headerLen = readU32(4);
  const format = readU16(8);
  const expectedTracks = readU16(10);
  const ppq = readU16(12);
  if (headerLen !== 6) errors.push(`Unexpected MThd length ${headerLen}`);
  if (format !== 1 && format !== 0) errors.push(`Unsupported SMF format ${format}`);

  let offset = 8 + headerLen;
  let trackChunkCount = 0;

  const readVlq = (pos: number, limit: number): { value: number; nextPos: number } => {
    let val = 0;
    let p = pos;
    for (let k = 0; k < 4 && p < limit; k++) {
      const b = bytes[p++];
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { value: val, nextPos: p };
  };

  while (offset + 8 <= bytes.length) {
    const tag = readStr(offset, 4);
    const chunkLen = readU32(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLen;
    if (tag !== 'MTrk') {
      errors.push(`Unexpected chunk tag "${tag}" at byte ${offset}`);
      break;
    }
    if (chunkEnd > bytes.length) {
      errors.push(`Track ${trackChunkCount} truncated past EOF`);
      break;
    }

    let p = chunkStart;
    let tick = 0;
    let runningStatus = 0;
    let sawEot = false;
    const activeNotes = new Map<string, number>();

    while (p < chunkEnd) {
      const deltaRes = readVlq(p, chunkEnd);
      tick += deltaRes.value;
      p = deltaRes.nextPos;
      if (p >= chunkEnd) break;

      let status = bytes[p];
      if (status < 0x80) {
        status = runningStatus;
      } else {
        p++;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        const metaType = bytes[p++];
        const lenRes = readVlq(p, chunkEnd);
        const metaLen = lenRes.value;
        p = lenRes.nextPos;
        if (metaType === 0x51 && metaLen === 3 && p + 3 <= chunkEnd) {
          const usPerQuarter = (bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2];
          if (usPerQuarter > 0) {
            detectedBpm = Number((60_000_000 / usPerQuarter).toFixed(2));
          }
        } else if (metaType === 0x2f) {
          sawEot = true;
        }
        p += metaLen;
      } else if (status === 0xf0 || status === 0xf7) {
        const lenRes = readVlq(p, chunkEnd);
        p = lenRes.nextPos + lenRes.value;
      } else {
        const cmd = status & 0xf0;
        const ch = status & 0x0f;
        if (cmd === 0xc0 || cmd === 0xd0) {
          p += 1;
        } else if (
          cmd === 0x80 ||
          cmd === 0x90 ||
          cmd === 0xa0 ||
          cmd === 0xb0 ||
          cmd === 0xe0
        ) {
          const d1 = bytes[p++];
          const d2 = bytes[p++];
          const key = `${ch}:${d1}`;
          if (cmd === 0x90 && d2 > 0) {
            noteOnCount++;
            if (firstNoteTick === null || tick < firstNoteTick) firstNoteTick = tick;
            if (activeNotes.has(key)) {
              overlappingSamePitchNotes++;
            }
            activeNotes.set(key, tick);
          } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
            noteOffCount++;
            if (lastNoteOffTick === null || tick > lastNoteOffTick) lastNoteOffTick = tick;
            if (!activeNotes.has(key)) {
              strayNoteOffs++;
            } else {
              activeNotes.delete(key);
            }
          }
        } else {
          errors.push(`Unknown MIDI status 0x${status.toString(16)} in track ${trackChunkCount}`);
          break;
        }
      }
    }

    if (!sawEot) {
      errors.push(`Track ${trackChunkCount} missing End-of-Track (FF 2F 00)`);
    }
    if (activeNotes.size > 0) {
      unclosedNotes += activeNotes.size;
      errors.push(`Track ${trackChunkCount} has ${activeNotes.size} unclosed Note-On event(s)`);
    }
    if (tick > maxTrackEndTick) maxTrackEndTick = tick;

    trackChunkCount++;
    offset = chunkEnd;
  }

  if (trackChunkCount !== expectedTracks) {
    errors.push(`Header declares ${expectedTracks} tracks, parsed ${trackChunkCount}`);
  }
  if (noteOnCount !== noteOffCount) {
    errors.push(`Note-On (${noteOnCount}) does not match Note-Off (${noteOffCount})`);
  }
  if (strayNoteOffs > 0) {
    errors.push(`Detected ${strayNoteOffs} stray Note-Off event(s)`);
  }
  if (overlappingSamePitchNotes > 0) {
    errors.push(`Detected ${overlappingSamePitchNotes} overlapping same-pitch Note-On event(s)`);
  }

  return {
    valid: errors.length === 0,
    trackChunkCount,
    ppq,
    detectedBpm,
    noteOnCount,
    noteOffCount,
    unclosedNotes,
    strayNoteOffs,
    overlappingSamePitchNotes,
    firstNoteTick,
    lastNoteOffTick,
    maxTrackEndTick,
    errors,
  };
}

export function downloadMidiBytes(bytes: Uint8Array, fileName: string): void {
  const safeCopy = new Uint8Array(bytes.byteLength);
  safeCopy.set(bytes);
  const blob = new Blob([safeCopy.buffer], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
