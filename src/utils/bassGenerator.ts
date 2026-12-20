import type {
  BassEventReportEntry,
  BassEventRole,
  BassMidiPitchSource,
  BassPitchResolutionStatus,
  LowFreqBarAnalysis,
  ProvenanceStatus,
  TimelineSection,
  TrackConfig,
} from '../types/analysis';
import { beatsPerBarFromSignature, isSeeMeComingPreset } from './reconstruction';

export interface GeneratedBassNote {
  pitch: number;
  noteName: string;
  /** Musical beat relative to Bar 1.1.1 (0.0 = Bar 1 beat 1) */
  startBeat: number;
  /** Absolute MIDI file beat from audio start 0.000 s (startBeat + audioOffsetBeats) */
  midiBeat: number;
  startTick: number;
  durationBeats: number;
  velocity: number;
  barLabel: string;
  sectionName: string;
  confidence: number;
  role: BassEventRole;
  provenance: ProvenanceStatus;
  pitchResolutionStatus?: BassPitchResolutionStatus;
  pitchSource?: BassMidiPitchSource;
  sourceEvidence: string;
  measuredLowFreqEnergy?: BassEventReportEntry['measuredLowFreqEnergy'];
  detectedHarmonicPitch?: BassEventReportEntry['detectedHarmonicPitch'];
  estimatedMusicalPitch?: BassEventReportEntry['estimatedMusicalPitch'];
  configuredFallbackPitch?: BassEventReportEntry['configuredFallbackPitch'];
}

export interface BassTrackGenerationResult {
  notes: GeneratedBassNote[];
  report: BassEventReportEntry[];
  sourceStatus: ProvenanceStatus;
  confidence: number;
}

const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function midiToNameLocal(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = clamped % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES_SHARP[pc]}${oct}`;
}

function rootToBassMidi(root: string): number {
  const idx = NOTE_NAMES_SHARP.indexOf(root.toUpperCase());
  const semitone = idx >= 0 ? idx : 11; // default B
  // Keep root in playable bass octave: B1 = 35, F1 = 29, C2 = 36, etc.
  return (1 + 1) * 12 + semitone; // octave 1 -> 24..35
}

function getScaleIntervalsLocal(scale: TrackConfig['keyScale']): number[] {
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

function formatBarBeatLocal(startBeat: number, beatsPerBar: number): string {
  if (startBeat < 0) return `Pre (${startBeat.toFixed(2)}b)`;
  const bar = Math.floor(startBeat / beatsPerBar) + 1;
  const beatInBar = startBeat - (bar - 1) * beatsPerBar;
  const wholeBeat = Math.floor(beatInBar) + 1;
  const sixteenth = Math.round((beatInBar - Math.floor(beatInBar)) * 4) + 1;
  return `${bar}.${wholeBeat}.${Math.min(4, Math.max(1, sixteenth))}`;
}

function findSectionForBar(barNumber: number, timeline: TimelineSection[]): TimelineSection | undefined {
  return timeline.find(
    (s) => s.startBar > 0 && barNumber >= s.startBar && barNumber < s.startBar + s.lengthBars
  );
}

/**
 * Generates bass events from live Audio-Detected low-frequency bar analysis (uploaded PCM audio).
 * - Only emits notes where the source audio actually has identifiable low-frequency energy.
 * - Merges consecutive sustained drone bars of the same pitch with zero gap.
 * - Emits per-beat pulses only on active beats (preserving fills/cutouts).
 * - Preserves non-root harmonic shifts only when harmonic prominence exceeds >= 4.0 dB margin.
 */
function generateFromAudioLowFreqProfile(
  profile: LowFreqBarAnalysis[],
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): BassTrackGenerationResult {
  const notes: GeneratedBassNote[] = [];
  const rootBass = rootToBassMidi(config.keyRoot);
  const intervals = getScaleIntervalsLocal(config.keyScale);
  const scalePitchClasses = new Set(intervals.map((iv) => (rootBass + iv) % 12));

  const sortedRms = profile.map((b) => b.subRmsDb).sort((a, b) => a - b);
  const p90Rms =
    sortedRms.length > 0
      ? sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))]
      : -12;
  const beatFloorDb = Math.max(-36, p90Rms - 11.5);

  const rootBassName = midiToNameLocal(rootBass);

  interface ResolvedBarPitch {
    midiPitch: number;
    pitchSource: BassMidiPitchSource;
    status: BassPitchResolutionStatus;
    noteProvenance: ProvenanceStatus;
    detectedHarmonicPitch: NonNullable<BassEventReportEntry['detectedHarmonicPitch']>;
    estimatedMusicalPitch: NonNullable<BassEventReportEntry['estimatedMusicalPitch']>;
    configuredFallbackPitch: NonNullable<BassEventReportEntry['configuredFallbackPitch']>;
    supported: boolean;
    rejectionReason: string | null;
  }

  const pushEvent = (
    resolved: ResolvedBarPitch,
    musicalStartBeat: number,
    durationBeats: number,
    velocity: number,
    sectionName: string,
    role: BassEventRole,
    sourceEvidence: string,
    confidence: number,
    measuredLowFreqEnergy: BassEventReportEntry['measuredLowFreqEnergy']
  ) => {
    const safePitch = Math.max(24, Math.min(55, Math.round(resolved.midiPitch)));
    const safeVel = Math.max(30, Math.min(127, Math.round(velocity)));
    const safeStart = Number(musicalStartBeat.toFixed(4));
    const midiBeat = Number((safeStart + audioOffsetBeats).toFixed(4));
    if (midiBeat < 0) return;
    const startTick = Math.max(0, Math.round(midiBeat * ppq));
    const safeDur = Math.max(0.125, Number(durationBeats.toFixed(4)));
    notes.push({
      pitch: safePitch,
      noteName: midiToNameLocal(safePitch),
      startBeat: safeStart,
      midiBeat,
      startTick,
      durationBeats: safeDur,
      velocity: safeVel,
      barLabel: formatBarBeatLocal(safeStart, beatsPerBar),
      sectionName,
      confidence: Number(Math.max(0.18, Math.min(0.96, confidence)).toFixed(2)),
      role,
      provenance: resolved.noteProvenance,
      pitchResolutionStatus: resolved.status,
      pitchSource: resolved.pitchSource,
      sourceEvidence,
      measuredLowFreqEnergy,
      detectedHarmonicPitch: resolved.detectedHarmonicPitch,
      estimatedMusicalPitch: {
        ...resolved.estimatedMusicalPitch,
        confidence: Number(Math.max(0.1, Math.min(0.95, resolved.estimatedMusicalPitch.confidence)).toFixed(2)),
      },
      configuredFallbackPitch: resolved.configuredFallbackPitch,
    });
  };

  // Resolve pitch for a bar with strict 5-layer separation:
  // A configured key root is NEVER presented as an audio-measured or detected pitch when actual pitch is ambiguous.
  const resolveBarPitch = (bar: LowFreqBarAnalysis): ResolvedBarPitch => {
    const pitchAccepted = bar.pitchAccepted ?? bar.harmonicMarginDb >= 3.0;
    const candidateMidi = bar.estimatedPitchMidi !== undefined ? bar.estimatedPitchMidi : bar.dominantMidi;
    const candidateClass =
      bar.estimatedPitchClass !== undefined ? bar.estimatedPitchClass : bar.dominantPitchClass;
    const ambiguity = bar.kickBassAmbiguity ?? 'moderate';

    const buildFallback = (rejectionReason: string): ResolvedBarPitch => ({
      midiPitch: rootBass,
      pitchSource: 'configured-fallback',
      status: 'unresolved',
      // Unresolved fallback MIDI notes must NEVER carry 'Audio-Detected' or 'Measured DSP' provenance
      noteProvenance: 'Estimated',
      detectedHarmonicPitch: {
        pitchClass: bar.dominantPitchClass || null,
        midi: Number.isFinite(bar.dominantMidi) ? bar.dominantMidi : null,
        dominantPeakDb: Number.isFinite(bar.dominantPeakDb) ? bar.dominantPeakDb : null,
        runnerUpPitchClass: bar.runnerUpPitchClass || null,
        harmonicMarginDb: Number.isFinite(bar.harmonicMarginDb) ? bar.harmonicMarginDb : null,
        accepted: false,
        rejectionReason,
        provenance: 'Measured DSP',
      },
      estimatedMusicalPitch: {
        pitchClass: null,
        midi: null,
        harmonicMarginDb: Number.isFinite(bar.harmonicMarginDb) ? bar.harmonicMarginDb : null,
        accepted: false,
        status: 'unresolved',
        confidence: Math.min(0.35, bar.pitchConfidence ?? 0.25),
        provenance: 'Not Measured',
      },
      configuredFallbackPitch: {
        pitchClass: config.keyRoot,
        midi: rootBass,
        noteName: rootBassName,
        used: true,
        reason: rejectionReason,
        provenance: 'Manually Configured',
      },
      supported: false,
      rejectionReason,
    });

    if (ambiguity === 'ambiguous') {
      return buildFallback(
        `kick/bass ambiguity (margin +${bar.harmonicMarginDb.toFixed(1)} dB, sustain/transient ${(bar.sustainToTransientDb ?? 0).toFixed(1)} dB)`
      );
    }

    if (!pitchAccepted || candidateMidi === null) {
      return buildFallback(
        `weak harmonic margin (+${bar.harmonicMarginDb.toFixed(1)} dB < acceptance threshold)`
      );
    }

    const pc = candidateMidi % 12;
    const isStrongHarmonic = bar.harmonicMarginDb >= 4.0;
    const isInScale = scalePitchClasses.has(pc);
    if ((isStrongHarmonic && isInScale) || bar.harmonicMarginDb >= 6.5) {
      let mapped = candidateMidi;
      while (mapped < rootBass) mapped += 12;
      while (mapped >= rootBass + 12) mapped -= 12;
      const mappedClass = candidateClass ?? midiToNameLocal(mapped).replace(/\d+$/, '');
      const isClear = ambiguity === 'clear';

      return {
        midiPitch: mapped,
        pitchSource: isClear ? 'detected-harmonic' : 'estimated-musical',
        status: isClear ? 'detected' : 'estimated',
        noteProvenance: isClear ? 'Audio-Detected' : 'Estimated',
        detectedHarmonicPitch: {
          pitchClass: bar.dominantPitchClass || mappedClass,
          midi: bar.dominantMidi,
          dominantPeakDb: Number.isFinite(bar.dominantPeakDb) ? bar.dominantPeakDb : null,
          runnerUpPitchClass: bar.runnerUpPitchClass || null,
          harmonicMarginDb: bar.harmonicMarginDb,
          accepted: true,
          rejectionReason: null,
          provenance: isClear ? 'Audio-Detected' : 'Estimated',
        },
        estimatedMusicalPitch: {
          pitchClass: mappedClass,
          midi: mapped,
          harmonicMarginDb: bar.harmonicMarginDb,
          accepted: true,
          status: isClear ? 'detected' : 'estimated',
          confidence: bar.pitchConfidence ?? (isClear ? 0.82 : 0.64),
          provenance: 'Estimated',
        },
        configuredFallbackPitch: {
          pitchClass: config.keyRoot,
          midi: rootBass,
          noteName: rootBassName,
          used: false,
          reason: null,
          provenance: 'Manually Configured',
        },
        supported: true,
        rejectionReason: null,
      };
    }

    return buildFallback(
      `harmonic candidate ${bar.dominantPitchClass} (+${bar.harmonicMarginDb.toFixed(1)} dB) insufficient or out-of-scale`
    );
  };

  const applyAmbiguityAdjustment = (rawConf: number, bar: LowFreqBarAnalysis, supported: boolean): number => {
    let c = rawConf;
    if (bar.kickBassAmbiguity === 'ambiguous') {
      c = Math.min(0.5, c - 0.28);
    } else if (bar.kickBassAmbiguity === 'moderate') {
      c -= 0.08;
    }
    if (!supported) {
      c = Math.min(c, 0.55);
    }
    return Math.max(0.2, Math.min(0.95, c));
  };

  // Walk bars, grouping consecutive sustained-sub-drone bars of matching pitch & resolution status into seamless legato notes
  let i = 0;
  while (i < profile.length) {
    const bar = profile[i];
    if (!bar.hasIdentifiableBass || bar.classifiedRole === 'none') {
      i++;
      continue;
    }

    const sec = findSectionForBar(bar.barNumber, timeline);
    const secName = sec?.name ?? 'Arrangement';
    const secCat = sec?.category ?? 'Drop';
    const resolved = resolveBarPitch(bar);

    if (bar.classifiedRole === 'sustained-sub-drone') {
      const startBar = bar.barNumber;
      let endBar = bar.barNumber;
      let rmsSum = bar.subRmsDb;
      let transSum = bar.transientSubRmsDb ?? bar.subRmsDb;
      let sustSum = bar.sustainedSubRmsDb ?? bar.subRmsDb;
      let marginSum = bar.harmonicMarginDb;
      let cvSum = bar.modulationCv;
      let count = 1;

      while (i + 1 < profile.length) {
        const next = profile[i + 1];
        if (!next.hasIdentifiableBass || next.classifiedRole !== 'sustained-sub-drone') break;
        const nextSec = findSectionForBar(next.barNumber, timeline);
        const nextResolved = resolveBarPitch(next);
        if (nextResolved.midiPitch !== resolved.midiPitch || nextResolved.status !== resolved.status) break;
        if (nextSec && sec && nextSec.category !== sec.category) break;
        i++;
        endBar = next.barNumber;
        rmsSum += next.subRmsDb;
        transSum += next.transientSubRmsDb ?? next.subRmsDb;
        sustSum += next.sustainedSubRmsDb ?? next.subRmsDb;
        marginSum += next.harmonicMarginDb;
        cvSum += next.modulationCv;
        count++;
      }

      const avgRms = rmsSum / count;
      const avgTrans = transSum / count;
      const avgSust = sustSum / count;
      const avgMargin = marginSum / count;
      const avgCv = cvSum / count;
      const spanBars = endBar - startBar + 1;
      const relEnergy = Math.max(0, Math.min(1, (avgRms - (p90Rms - 14)) / 14));
      const baseVel = secCat === 'Break' ? 102 : 104;
      const velocity = Math.round(baseVel + relEnergy * 14);
      const rawConf = Math.min(0.94, 0.62 + Math.min(0.24, avgMargin / 35) + (1 - Math.min(1, avgCv)) * 0.08);
      const conf = applyAmbiguityAdjustment(rawConf, bar, resolved.supported);

      const pitchDesc = resolved.supported
        ? `${resolved.status === 'detected' ? 'Detected' : 'Estimated'} Pitch: ${resolved.estimatedMusicalPitch.pitchClass} (+${avgMargin.toFixed(1)} dB)`
        : `Pitch Unresolved (${resolved.rejectionReason}); Configured Fallback: ${rootBassName} (not audio-measured)`;

      pushEvent(
        {
          ...resolved,
          detectedHarmonicPitch: {
            ...resolved.detectedHarmonicPitch,
            harmonicMarginDb: Number(avgMargin.toFixed(1)),
          },
          estimatedMusicalPitch: {
            ...resolved.estimatedMusicalPitch,
            harmonicMarginDb: Number(avgMargin.toFixed(1)),
          },
        },
        (startBar - 1) * beatsPerBar,
        spanBars * beatsPerBar,
        velocity,
        secName,
        'sustained-sub-drone',
        `Measured Energy (Bars ${startBar}–${endBar}): sub ${avgRms.toFixed(1)} dBFS (sustain ${avgSust.toFixed(1)} / transient ${avgTrans.toFixed(1)} dBFS, CV ${avgCv.toFixed(2)}) | ${pitchDesc} | Generated MIDI: ${midiToNameLocal(resolved.midiPitch)}`,
        conf,
        {
          subRmsDb: Number(avgRms.toFixed(1)),
          transientSubRmsDb: Number(avgTrans.toFixed(1)),
          sustainedSubRmsDb: Number(avgSust.toFixed(1)),
          modulationCv: Number(avgCv.toFixed(2)),
          kickDecayDetected: Boolean(bar.kickDecayDetected),
          kickBassAmbiguity: bar.kickBassAmbiguity ?? 'clear',
          provenance: 'Measured DSP',
        }
      );
      i++;
      continue;
    }

    if (bar.classifiedRole === 'sub-impact-decay') {
      let activeSpan = 1;
      for (let b = 1; b < bar.beatSubRmsDb.length; b++) {
        if (bar.beatSubRmsDb[b] >= beatFloorDb - 2.0) {
          activeSpan = b + 1;
        } else {
          break;
        }
      }
      const relEnergy = Math.max(0, Math.min(1, (bar.beatSubRmsDb[0] - (p90Rms - 14)) / 14));
      const velocity = Math.round(82 + relEnergy * 30);
      const rawConf = Math.min(0.88, 0.58 + relEnergy * 0.25);
      const conf = applyAmbiguityAdjustment(rawConf, bar, resolved.supported);

      const pitchDesc = resolved.supported
        ? `${resolved.status === 'detected' ? 'Detected' : 'Estimated'} Pitch: ${resolved.estimatedMusicalPitch.pitchClass} (+${bar.harmonicMarginDb.toFixed(1)} dB)`
        : `Pitch Unresolved (${resolved.rejectionReason}); Configured Fallback: ${rootBassName} (not audio-measured)`;

      pushEvent(
        resolved,
        (bar.barNumber - 1) * beatsPerBar,
        activeSpan,
        velocity,
        secName,
        'sub-impact-decay',
        `Measured Energy (Bar ${bar.barNumber}): beat 1 ${bar.beatSubRmsDb[0].toFixed(1)} dBFS -> ${bar.beatSubRmsDb[bar.beatSubRmsDb.length - 1].toFixed(1)} dBFS | ${pitchDesc} | Generated MIDI: ${midiToNameLocal(resolved.midiPitch)}`,
        conf,
        {
          subRmsDb: bar.subRmsDb,
          transientSubRmsDb: bar.transientSubRmsDb ?? null,
          sustainedSubRmsDb: bar.sustainedSubRmsDb ?? null,
          modulationCv: bar.modulationCv,
          kickDecayDetected: Boolean(bar.kickDecayDetected),
          kickBassAmbiguity: bar.kickBassAmbiguity ?? 'moderate',
          provenance: 'Measured DSP',
        }
      );
      i++;
      continue;
    }

    // Rhythmic bass pulse: emit ONLY on beats with real sub-band energy (preserving fills & dropouts!)
    const barStartBeat = (bar.barNumber - 1) * beatsPerBar;
    const pulseDur = secCat === 'Build-up' ? 0.72 : secCat === 'Drop' ? 0.85 : 0.78;
    const pitchDesc = resolved.supported
      ? `${resolved.status === 'detected' ? 'Detected' : 'Estimated'} Pitch: ${resolved.estimatedMusicalPitch.pitchClass} (+${bar.harmonicMarginDb.toFixed(1)} dB)`
      : `Pitch Unresolved (${resolved.rejectionReason}); Configured Fallback: ${rootBassName} (not audio-measured)`;

    for (let b = 0; b < Math.min(beatsPerBar, bar.beatSubRmsDb.length); b++) {
      const bDb = bar.beatSubRmsDb[b];
      if (bDb < beatFloorDb) continue;
      const relBeat = Math.max(0, Math.min(1, (bDb - (p90Rms - 12)) / 12));
      const vel = Math.round((b === 0 ? 106 : 100) + relBeat * 20);
      const rawConf = Math.min(0.92, 0.55 + relBeat * 0.28 + Math.min(0.08, bar.harmonicMarginDb / 40));
      const conf = applyAmbiguityAdjustment(rawConf, bar, resolved.supported);

      pushEvent(
        resolved,
        barStartBeat + b,
        pulseDur,
        vel,
        secName,
        'rhythmic-bass-pulse',
        `Measured Energy (Bar ${bar.barNumber}.${b + 1}): beat sub ${bDb.toFixed(1)} dBFS, sustain ${(bar.sustainedSubRmsDb ?? bDb).toFixed(1)} dBFS (${bar.kickBassAmbiguity ?? 'moderate'}) | ${pitchDesc} | Generated MIDI: ${midiToNameLocal(resolved.midiPitch)}`,
        conf,
        {
          subRmsDb: bDb,
          transientSubRmsDb: bar.transientSubRmsDb ?? null,
          sustainedSubRmsDb: bar.sustainedSubRmsDb ?? null,
          modulationCv: bar.modulationCv,
          kickDecayDetected: Boolean(bar.kickDecayDetected),
          kickBassAmbiguity: bar.kickBassAmbiguity ?? 'moderate',
          provenance: 'Measured DSP',
        }
      );
    }
    i++;
  }

  const hasAnyDetectedPitch = notes.some((n) => n.pitchResolutionStatus === 'detected');
  const trackProvenance: ProvenanceStatus =
    notes.length === 0 || hasAnyDetectedPitch ? 'Audio-Detected' : 'Estimated';

  return finalizeBassResult(notes, beatsPerBar, ppq, trackProvenance, config.keyRoot, rootBass);
}

/**
 * Generates bass events for the verified `See Me Coming` Reference Preset using the
 * bar-by-bar acoustic measurements of See_Me_Coming_cec6bc1e.mp3 (160 BPM, 4/4, 0.750 s pre-roll).
 * - Provenance is strictly 'Reference Preset' (never falsely labeled 'Audio-Detected').
 * - Distinguishes sustained sub-drones (Intro 1/2 & Break 2), decaying impacts (Break 1, Pre-Build, Outro),
 *   and section-dependent rhythmic pulses (Build 1/2, Drop 1A/1A2/1B/1C, Drop 2A/2B/2C/2D).
 * - Preserves B1 (35), G2 (43), E2 (40) only in harmonic drone sections where supported,
 *   F#2 (42) in Drop 1B sub-bloom, and leaves every verified bass-absent bar silent.
 */
function generateSeeMeComingReferenceBass(
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): BassTrackGenerationResult {
  const notes: GeneratedBassNote[] = [];
  const intervals = getScaleIntervalsLocal(config.keyScale);
  const rootBass = rootToBassMidi(config.keyRoot); // B1 = 35 when B Minor
  const fourthBass = rootBass + intervals[3];      // E2 = 40 when B Minor
  const fifthBass = rootBass + intervals[4];       // F#2 = 42 when B Minor
  const sixthBass = rootBass + intervals[5];       // G2 = 43 when B Minor

  const pushRef = (
    pitch: number,
    musicalStartBeat: number,
    durationBeats: number,
    velocity: number,
    sectionName: string,
    role: BassEventRole,
    sourceEvidence: string,
    confidence: number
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
      noteName: midiToNameLocal(safePitch),
      startBeat: safeStart,
      midiBeat,
      startTick,
      durationBeats: safeDur,
      velocity: safeVel,
      barLabel: formatBarBeatLocal(safeStart, beatsPerBar),
      sectionName,
      confidence: Number(confidence.toFixed(2)),
      role,
      provenance: 'Reference Preset',
      sourceEvidence,
    });
  };

  const activeSections = timeline.filter((s) => s.startBar > 0);

  for (const sec of activeSections) {
    const secStartBeat = (sec.startBar - 1) * beatsPerBar;
    const wholeBars = Math.max(1, Math.floor(sec.lengthBars));
    const id = sec.id;

    // 1. INTRO PART 1 (Bars 1–16): Verified harmonic drone B(8b) -> G(2b) -> E(2b) -> B(4b), ZERO gaps!
    if (id === 'intro-1') {
      const phrase: Array<{ offsetBars: number; lenBars: number; pitch: number; vel: number; ev: string; conf: number }> = [
        {
          offsetBars: 0,
          lenBars: Math.min(8, wholeBars),
          pitch: rootBass,
          vel: 106,
          ev: 'Ref low-freq profile (Bars 1–8): sustained B0/B1 drone (-6.8 to -11.1 dBFS, CV 0.13–0.25, B peak +14 dB over 2nd)',
          conf: 0.92,
        },
        {
          offsetBars: 8,
          lenBars: 2,
          pitch: sixthBass,
          vel: 108,
          ev: 'Ref low-freq profile (Bars 9–10): sustained G1/G2 harmonic shift (-7.7 to -9.2 dBFS, G peak +10–20 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 10,
          lenBars: 2,
          pitch: fourthBass,
          vel: 108,
          ev: 'Ref low-freq profile (Bars 11–12): sustained E1/E2 harmonic shift (-8.7 to -9.0 dBFS, E peak +22 dB over 2nd)',
          conf: 0.91,
        },
        {
          offsetBars: 12,
          lenBars: 4,
          pitch: rootBass,
          vel: 110,
          ev: 'Ref low-freq profile (Bars 13–16): sustained B0/B1 return drone (-7.4 to -11.0 dBFS, seamless into Intro 2)',
          conf: 0.91,
        },
      ];
      for (const seg of phrase) {
        if (seg.offsetBars >= wholeBars) break;
        const lenBars = Math.min(seg.lenBars, wholeBars - seg.offsetBars);
        pushRef(
          seg.pitch,
          secStartBeat + seg.offsetBars * beatsPerBar,
          lenBars * beatsPerBar, // exact seamless legato duration (zero gap)
          seg.vel,
          sec.name,
          'sustained-sub-drone',
          seg.ev,
          seg.conf
        );
      }
      continue;
    }

    // 2. INTRO PART 2 (Bars 17–32): Verified harmonic drone G(2b) -> E(2b) -> B(4b) -> G(2b) -> E(2b) -> B(4b), ZERO gaps!
    if (id === 'intro-2') {
      const phrase: Array<{ offsetBars: number; lenBars: number; pitch: number; vel: number; ev: string; conf: number }> = [
        {
          offsetBars: 0,
          lenBars: 2,
          pitch: sixthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 17–18): Intro 2 opens on G1/G2 drone (-7.8 to -9.3 dBFS, G peak +10 dB over 2nd)',
          conf: 0.91,
        },
        {
          offsetBars: 2,
          lenBars: 2,
          pitch: fourthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 19–20): sustained E1/E2 drone (-8.9 to -9.8 dBFS, E peak +10–13 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 4,
          lenBars: 4,
          pitch: rootBass,
          vel: 116,
          ev: 'Ref low-freq profile (Bars 21–24): full-weight B0/B1 drone (-8.1 to -10.7 dBFS, B peak +15 dB over 2nd)',
          conf: 0.92,
        },
        {
          offsetBars: 8,
          lenBars: 2,
          pitch: sixthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 25–26): second G1/G2 cycle (-8.7 to -9.3 dBFS, G peak +12 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 10,
          lenBars: 2,
          pitch: fourthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 27–28): second E1/E2 cycle (-8.5 to -10.1 dBFS, E peak +14 dB over 2nd)',
          conf: 0.91,
        },
        {
          offsetBars: 12,
          lenBars: 4,
          pitch: rootBass,
          vel: 104,
          ev: 'Ref low-freq profile (Bars 29–32): B0/B1 drone tapering at Bar 32 (-13.5 dBFS) into Break 1 reset',
          conf: 0.89,
        },
      ];
      for (const seg of phrase) {
        if (seg.offsetBars >= wholeBars) break;
        const lenBars = Math.min(seg.lenBars, wholeBars - seg.offsetBars);
        pushRef(
          seg.pitch,
          secStartBeat + seg.offsetBars * beatsPerBar,
          lenBars * beatsPerBar,
          seg.vel,
          sec.name,
          'sustained-sub-drone',
          seg.ev,
          seg.conf
        );
      }
      continue;
    }

    // 3. BREAK 1 (Bars 33–36): Only 2-bar fading sub tail (Bars 33–34); Bars 35–36 are silent (-21 to -41 dBFS)
    if (id === 'break-1') {
      const tailBars = Math.min(2, wholeBars);
      pushRef(
        rootBass,
        secStartBeat,
        tailBars * beatsPerBar,
        78,
        sec.name,
        'sub-impact-decay',
        'Ref low-freq profile (Bars 33–34): residual B sub-drone decay (-12.0 to -15.5 dBFS); Bars 35–36 drop to -35 dBFS (no bass invented)',
        0.84
      );
      continue;
    }

    // 4. PRE-BUILD (Bars 37–44): Measured 2-bar sub-impacts (Bars 37, 39, 41, 43) + Bar 40.4 pickup; Bars 38/40b1-3/42/44 silent
    if (id === 'pre-build') {
      const impactBars = [0, 2, 4, 6];
      for (const offsetBar of impactBars) {
        if (offsetBar >= wholeBars) break;
        const absBar = sec.startBar + offsetBar;
        const isLastImpact = offsetBar === 6;
        pushRef(
          rootBass,
          secStartBeat + offsetBar * beatsPerBar,
          3.5,
          isLastImpact ? 102 : 110,
          sec.name,
          'sub-impact-decay',
          `Ref low-freq profile (Bar ${absBar}): downbeat B sub-impact (-7.4 to -8.9 dBFS beat 1 fading to -13.5 dBFS; resting Bar ${absBar + 1} drops to -29 dBFS)`,
          0.86
        );
        // Measured beat-4 pickup impact on Bar 40.4 (-9.5 dBFS leading into Bar 41 downbeat)
        if (offsetBar === 2 && offsetBar + 1 < wholeBars && beatsPerBar >= 4) {
          pushRef(
            rootBass,
            secStartBeat + (offsetBar + 1) * beatsPerBar + (beatsPerBar - 1),
            1.0,
            100,
            sec.name,
            'sub-impact-decay',
            `Ref low-freq profile (Bar ${absBar + 1}.4): 1-beat sub pickup impact (-9.5 dBFS) following -34 dBFS silent gap`,
            0.83
          );
        }
      }
      continue;
    }

    // 5. BUILD-UP 1 (Bars 45–56) & BUILD-UP 2 (Bars 121–132):
    // Bars 1–4 driving pulses -> Bars 5–6 HPF taper -> Bars 7–8 HPF silence -> Bars 9–10 fakeout pulse -> Bars 11–12 dry vocal silence
    if (id === 'build-1' || id === 'build-2') {
      const isBuild2 = id === 'build-2';
      // Bars 1–4: driving build pulses locked to kick
      for (let bar = 0; bar < Math.min(4, wholeBars); bar++) {
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          const vel = (isBuild2 ? 106 : 104) + bar * 3 + (beat === 0 ? 4 : 0);
          pushRef(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.78,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): driving build bass pulse (-5.3 to -9.4 dBFS, B0/B1 anchor)`,
            0.85
          );
        }
      }
      // Bars 5–6: tapering pulses as HPF sweeps up
      for (let bar = 4; bar < Math.min(6, wholeBars); bar++) {
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          const step = (bar - 4) * beatsPerBar + beat;
          const vel = Math.max(78, 100 - step * 3);
          pushRef(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.7,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): HPF-swept tapering pulse (-5.5 tapering to -12.8 dBFS before Bars ${sec.startBar + 6}–${sec.startBar + 7} HPF cutout)`,
            0.8
          );
        }
      }
      // Bars 7–8 (offsets 6–7): SILENT (HPF cut -15 to -38 dBFS)
      // Bars 9–10 (offsets 8–9): Fakeout re-entry sub-pulses
      if (wholeBars >= 9) {
        const fakeBar1 = sec.startBar + 8;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          pushRef(
            rootBass,
            secStartBeat + 8 * beatsPerBar + beat,
            0.75,
            isBuild2 ? 90 : 92,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${fakeBar1}.${beat + 1}): fakeout re-entry B1 sub-pulse (-11.3 to -14.7 dBFS)`,
            0.79
          );
        }
      }
      if (wholeBars >= 10) {
        const fakeBar2 = sec.startBar + 9;
        // Build 1 fades after beat 1 (-11.6 -> -29 dBFS); Build 2 sustains across bar 130 (-12.4 to -12.7 dBFS)
        const fakeBeats = isBuild2 ? beatsPerBar : 1;
        for (let beat = 0; beat < fakeBeats; beat++) {
          pushRef(
            rootBass,
            secStartBeat + 9 * beatsPerBar + beat,
            0.72,
            88,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${fakeBar2}.${beat + 1}): fakeout tail pulse prior to dry vocal pre-drop cutout (-34 to -52 dBFS)`,
            0.77
          );
        }
      }
      // Bars 11–12 (offsets 10–11): SILENT (dry vocal / percussion fill cutout)
      continue;
    }

    // 6. DROP 1A, 1A2, 1C (Main Crunch-Tail Drops): Bars 1–7 active 4/4 rhythmic pulses; Bar 8 SILENT vocal reset!
    if (id === 'drop-1a' || id === 'drop-1a2' || id === 'drop-1c') {
      const isClimax = id === 'drop-1c';
      for (let bar = 0; bar < wholeBars; bar++) {
        // Measured -7 to -8 dB drop on every 8th bar (Bars 64, 72, 88) -> vocal fill reset (NO bass)
        if ((bar + 1) % 8 === 0) continue;
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          const vel = (isClimax ? 124 : 122) - (beat === 0 ? 0 : 4);
          pushRef(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.9,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): main drop rhythmic sub-rumble pulse (-5.0 to -6.2 dBFS, B1 -18.5 to -19.5 dB; Bar ${sec.startBar + 7} omitted for vocal reset)`,
            0.88
          );
        }
      }
      continue;
    }

    // 7. DROP 1B (Bars 73–80): Syncopated F#2 (46.8 Hz sub-bloom) pulses with exact verified cutouts!
    if (id === 'drop-1b') {
      for (let bar = 0; bar < wholeBars; bar++) {
        // Bar 80 (offset 7) drops to -10.2..-21.4 dBFS transition -> silent
        if (bar === 7) continue;
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          // Exact measured cutouts: Bar 76 beat 4 (-17.5 dBFS) & Bar 79 beat 3 (-10.1 dBFS stutter)
          if (bar === 3 && beat === 3) continue;
          if (bar === 6 && beat === 2) continue;
          const vel = beat === 0 ? 120 : 114;
          pushRef(
            fifthBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.85,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): gated F# sub-bloom pulse (46.2–46.8 Hz, -5.7 to -6.5 dBFS; syncopated cutouts at Bar 76.4, 79.3, and Bar 80)`,
            0.86
          );
        }
      }
      continue;
    }

    // 8. BREAK 2 (Bars 89–120): Verified harmonic drone mirroring Intro, ZERO gaps, tapering at Bar 117–118.3, Bars 119–120 SILENT
    if (id === 'break-2') {
      const phrase: Array<{ offsetBars: number; lenBars: number; pitch: number; vel: number; ev: string; conf: number }> = [
        {
          offsetBars: 0,
          lenBars: 8,
          pitch: rootBass,
          vel: 108,
          ev: 'Ref low-freq profile (Bars 89–96): Break 2 B0/B1 atmospheric drone (-7.4 to -12.0 dBFS, B peak +15 dB over 2nd)',
          conf: 0.92,
        },
        {
          offsetBars: 8,
          lenBars: 2,
          pitch: sixthBass,
          vel: 112,
          ev: 'Ref low-freq profile (Bars 97–98): G1/G2 harmonic shift (-8.0 dBFS, G peak +6–10 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 10,
          lenBars: 2,
          pitch: fourthBass,
          vel: 112,
          ev: 'Ref low-freq profile (Bars 99–100): E1/E2 harmonic shift (-8.9 dBFS, E peak +11.7 dB over 2nd)',
          conf: 0.91,
        },
        {
          offsetBars: 12,
          lenBars: 4,
          pitch: rootBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 101–104): B0/B1 sustained drone (-10.3 to -11.1 dBFS, B peak +12 dB over 2nd)',
          conf: 0.91,
        },
        {
          offsetBars: 16,
          lenBars: 2,
          pitch: sixthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 105–106): second G1/G2 cycle (-8.7 dBFS, G peak +10.1 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 18,
          lenBars: 2,
          pitch: fourthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 107–108): second E1/E2 cycle (-9.8 dBFS, E peak +10.2 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 20,
          lenBars: 4,
          pitch: rootBass,
          vel: 116,
          ev: 'Ref low-freq profile (Bars 109–112): B0/B1 peak atmospheric drone (-8.9 to -9.2 dBFS, B peak +14.9 dB over 2nd)',
          conf: 0.92,
        },
        {
          offsetBars: 24,
          lenBars: 2,
          pitch: sixthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 113–114): third G1/G2 cycle (-8.7 dBFS, G peak +7.2 dB over 2nd)',
          conf: 0.89,
        },
        {
          offsetBars: 26,
          lenBars: 2,
          pitch: fourthBass,
          vel: 114,
          ev: 'Ref low-freq profile (Bars 115–116): third E1/E2 cycle (-9.2 dBFS, E peak +10.3 dB over 2nd)',
          conf: 0.9,
        },
        {
          offsetBars: 28,
          lenBars: 1.75, // Bars 117–118.3 (stops cleanly at Bar 118 beat 4 HPF drop to -21.1 dBFS)
          pitch: rootBass,
          vel: 96,
          ev: 'Ref low-freq profile (Bars 117–118.3): B drone HPF taper (-6.5 -> -14.8 dBFS); Bar 118.4–120 cut/riser omitted',
          conf: 0.85,
        },
      ];
      for (const seg of phrase) {
        if (seg.offsetBars >= wholeBars) break;
        const lenBars = Math.min(seg.lenBars, wholeBars - seg.offsetBars);
        pushRef(
          seg.pitch,
          secStartBeat + seg.offsetBars * beatsPerBar,
          lenBars * beatsPerBar,
          seg.vel,
          sec.name,
          'sustained-sub-drone',
          seg.ev,
          seg.conf
        );
      }
      continue;
    }

    // 9. DROP 2A & DROP 2B (Bars 133–148): Tighter rhythmic bass pulses (0.75 beats), exact fill & vocal cutouts!
    if (id === 'drop-2a' || id === 'drop-2b') {
      const is2A = id === 'drop-2a';
      for (let bar = 0; bar < wholeBars; bar++) {
        // Drop 2B Bar 148 (offset 7) is a full-bar vocal reset (-11.8 to -13.1 dBFS, no B1)
        if (!is2A && (bar + 1) % 8 === 0) continue;
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          // Drop 2A measured 1-beat fills on Bar 136 beat 4 (-9.6 dBFS) & Bar 140 beat 4 (-14.6 dBFS)
          if (is2A && (bar + 1) % 4 === 0 && beat === beatsPerBar - 1) continue;
          const vel = beat === 0 ? 122 : 118;
          pushRef(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.75, // tighter articulation matching Drop 2A/2B tight 59 Hz mono kick
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): Drop 2 tight rhythmic bass pulse (-5.1 to -6.4 dBFS, B1 -20.4 to -21.7 dB; tighter 0.75b gate)`,
            0.87
          );
        }
      }
      continue;
    }

    // 10. DROP 2C & DROP 2D (Bars 149–164): Full-weight final climax rhythmic pulses (0.92 beats), Bar 156 & 164 vocal resets!
    if (id === 'drop-2c' || id === 'drop-2d') {
      for (let bar = 0; bar < wholeBars; bar++) {
        // Measured vocal fill resets on Bar 156 & Bar 164 (-11.8 to -13.0 dBFS, no B1)
        if ((bar + 1) % 8 === 0) continue;
        const absBar = sec.startBar + bar;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          const vel = beat === 0 ? 126 : 122;
          pushRef(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.92,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Ref low-freq profile (Bar ${absBar}.${beat + 1}): final climax full-weight B1 sub-pulse (-5.5 to -6.4 dBFS, B1 -18.3 to -19.0 dB; Bar ${sec.startBar + 7} vocal reset silent)`,
            0.89
          );
        }
      }
      continue;
    }

    // 11. OUTRO (Bars 165–171): Single downbeat sub-impact on Bar 165 ONLY; Bars 166–171 are pure reverb decay/silence!
    if (id === 'outro') {
      pushRef(
        rootBass,
        secStartBeat,
        beatsPerBar, // 4.0 beats (1 bar decaying impact)
        100,
        sec.name,
        'sub-impact-decay',
        'Ref low-freq profile (Bar 165): single downbeat sub-impact (-7.0 -> -16.6 dBFS); Bars 166–171 decay to -240 dBFS silence (no bass invented)',
        0.87
      );
      continue;
    }
  }

  return finalizeBassResult(notes, beatsPerBar, ppq, 'Reference Preset', config.keyRoot, rootBass);
}

/**
 * Generates section-dependent template bass events when no audio PCM was analyzed and the
 * track is not the See Me Coming reference preset. Marked strictly as 'Computed Template'.
 */
function generateComputedTemplateBass(
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): BassTrackGenerationResult {
  const notes: GeneratedBassNote[] = [];
  const rootBass = rootToBassMidi(config.keyRoot);

  const pushTpl = (
    pitch: number,
    musicalStartBeat: number,
    durationBeats: number,
    velocity: number,
    sectionName: string,
    role: BassEventRole,
    sourceEvidence: string,
    confidence: number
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
      noteName: midiToNameLocal(safePitch),
      startBeat: safeStart,
      midiBeat,
      startTick,
      durationBeats: safeDur,
      velocity: safeVel,
      barLabel: formatBarBeatLocal(safeStart, beatsPerBar),
      sectionName,
      confidence: Number(confidence.toFixed(2)),
      role,
      provenance: 'Computed Template',
      sourceEvidence,
    });
  };

  const activeSections = timeline.filter((s) => s.startBar > 0);

  for (const sec of activeSections) {
    const secStartBeat = (sec.startBar - 1) * beatsPerBar;
    const wholeBars = Math.max(1, Math.floor(sec.lengthBars));
    const cat = sec.category;

    if (cat === 'Intro' || cat === 'Break') {
      // Conservative root sustained pedal (do NOT invent arbitrary chord changes without audio evidence)
      const activeBars = cat === 'Break' && wholeBars >= 4 ? wholeBars - 1 : wholeBars;
      pushTpl(
        rootBass,
        secStartBeat,
        activeBars * beatsPerBar,
        cat === 'Intro' ? 104 : 98,
        sec.name,
        'sustained-sub-drone',
        `Computed template (${cat}): seamless ${config.keyRoot}1 root pedal (${activeBars} bars); upload audio to detect harmonic shifts`,
        0.55
      );
    } else if (cat === 'Build-up') {
      // Driving pulses on first half of build; leave final 2 bars clean for HPF/vocal tension
      const activeBuildBars = Math.max(1, wholeBars - 2);
      for (let bar = 0; bar < activeBuildBars; bar++) {
        for (let beat = 0; beat < beatsPerBar; beat++) {
          const vel = Math.min(118, 96 + bar * 3 + (beat === 0 ? 4 : 0));
          pushTpl(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.75,
            vel,
            sec.name,
            'rhythmic-bass-pulse',
            `Computed template (Build-up): rhythmic ${config.keyRoot}1 pulse escalating into HPF cutout`,
            0.55
          );
        }
      }
    } else if (cat === 'Drop') {
      for (let bar = 0; bar < wholeBars; bar++) {
        // Leave every 8th bar clear for fill/transition
        if (wholeBars >= 8 && (bar + 1) % 8 === 0) continue;
        for (let beat = 0; beat < beatsPerBar; beat++) {
          pushTpl(
            rootBass,
            secStartBeat + bar * beatsPerBar + beat,
            0.88,
            beat === 0 ? 122 : 116,
            sec.name,
            'rhythmic-bass-pulse',
            `Computed template (Drop): 4/4 rhythmic ${config.keyRoot}1 rumble pulse (8th bar fill reset omitted)`,
            0.6
          );
        }
      }
    } else if (cat === 'Outro') {
      // Single downbeat impact only; do not invent bassline over decaying outro tail
      pushTpl(
        rootBass,
        secStartBeat,
        beatsPerBar,
        96,
        sec.name,
        'sub-impact-decay',
        `Computed template (Outro): single downbeat ${config.keyRoot}1 impact decay (tail left clear)`,
        0.55
      );
    }
  }

  return finalizeBassResult(notes, beatsPerBar, ppq, 'Computed Template', config.keyRoot, rootBass);
}

function finalizeBassResult(
  notes: GeneratedBassNote[],
  beatsPerBar: number,
  ppq: number,
  sourceStatus: ProvenanceStatus,
  configKeyRoot: string,
  configRootBassMidi: number
): BassTrackGenerationResult {
  notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  const configRootNoteName = midiToNameLocal(configRootBassMidi);

  const report: BassEventReportEntry[] = notes.map((n, idx) => {
    const bar = Math.max(1, Math.floor(n.startBeat / beatsPerBar) + 1);
    const beatInBar = Number(((n.startBeat - (bar - 1) * beatsPerBar) + 1).toFixed(2));
    const endTick = Math.max(n.startTick + 1, Math.round((n.midiBeat + n.durationBeats) * ppq));
    const isRefPreset = sourceStatus === 'Reference Preset';
    const isTemplate = sourceStatus === 'Computed Template';

    const pitchResolutionStatus: BassPitchResolutionStatus =
      n.pitchResolutionStatus ?? (isRefPreset ? 'detected' : 'unresolved');
    const pitchSource: BassMidiPitchSource =
      n.pitchSource ?? (isRefPreset ? 'reference-preset' : 'computed-template');

    const measuredLowFreqEnergy: BassEventReportEntry['measuredLowFreqEnergy'] =
      n.measuredLowFreqEnergy ?? {
        subRmsDb: null,
        transientSubRmsDb: null,
        sustainedSubRmsDb: null,
        modulationCv: null,
        kickDecayDetected: n.role === 'sub-impact-decay',
        kickBassAmbiguity: isRefPreset ? 'clear' : 'unknown',
        provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
      };

    const detectedHarmonicPitch: BassEventReportEntry['detectedHarmonicPitch'] =
      n.detectedHarmonicPitch ?? {
        pitchClass: isRefPreset ? n.noteName.replace(/\d+$/, '') : null,
        midi: isRefPreset ? n.pitch : null,
        dominantPeakDb: null,
        runnerUpPitchClass: null,
        harmonicMarginDb: null,
        accepted: isRefPreset,
        rejectionReason: isTemplate ? 'No audio PCM uploaded (computed template)' : null,
        provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
      };

    const estimatedMusicalPitch: BassEventReportEntry['estimatedMusicalPitch'] =
      n.estimatedMusicalPitch ?? {
        pitchClass: isRefPreset ? n.noteName.replace(/\d+$/, '') : null,
        midi: isRefPreset ? n.pitch : null,
        harmonicMarginDb: null,
        accepted: isRefPreset,
        status: pitchResolutionStatus,
        confidence: n.confidence,
        provenance: isRefPreset ? 'Reference Preset' : 'Not Measured',
      };

    const configuredFallbackPitch: BassEventReportEntry['configuredFallbackPitch'] =
      n.configuredFallbackPitch ?? {
        pitchClass: configKeyRoot,
        midi: configRootBassMidi,
        noteName: configRootNoteName,
        used: isTemplate,
        reason: isTemplate ? 'Computed template anchored to configured key root' : null,
        provenance: 'Manually Configured',
      };

    const generatedMidiNote: BassEventReportEntry['generatedMidiNote'] = {
      pitch: n.pitch,
      noteName: n.noteName,
      startTick: n.startTick,
      endTick,
      velocity: n.velocity,
      role: n.role,
      pitchSource,
      pitchResolutionStatus,
      provenance:
        pitchSource === 'configured-fallback' ? 'Manually Configured' : n.provenance,
    };

    return {
      index: idx + 1,
      bar,
      beat: beatInBar,
      barLabel: n.barLabel,
      startTick: n.startTick,
      endTick,
      pitch: n.pitch,
      noteName: n.noteName,
      durationBeats: Number(n.durationBeats.toFixed(2)),
      durationBars: Number((n.durationBeats / beatsPerBar).toFixed(2)),
      velocity: n.velocity,
      role: n.role,
      sectionName: n.sectionName,
      provenance: n.provenance,
      pitchResolutionStatus,
      sourceEvidence: n.sourceEvidence,
      confidence: n.confidence,
      measuredLowFreqEnergy,
      detectedHarmonicPitch,
      estimatedMusicalPitch,
      configuredFallbackPitch,
      generatedMidiNote,
    };
  });

  const avgConf =
    notes.length > 0
      ? Number((notes.reduce((acc, n) => acc + n.confidence, 0) / notes.length).toFixed(2))
      : 0.5;

  return {
    notes,
    report,
    sourceStatus,
    confidence: avgConf,
  };
}

/**
 * Unified entry point for `01_Sub_Drone_Bass` (Standard/Suite) and `02_Sub_Rumble_Bass` (Lite).
 * Routes strictly by real provenance:
 * 1) Uploaded & decoded PCM audio -> Audio-Detected low-frequency bass profile
 * 2) See Me Coming Reference Preset -> Reference Preset (verified low-freq acoustic profile)
 * 3) Manual / custom configuration -> Computed Template
 */
export function generateBassTrackEvents(
  config: TrackConfig,
  timeline: TimelineSection[],
  beatsPerBar: number,
  audioOffsetBeats: number,
  ppq: number
): BassTrackGenerationResult {
  const liveProfile = config.audioInfo.lowFreqBassProfile;
  if (
    config.audioInfo.measurementSource === 'web-audio-decoded' &&
    liveProfile &&
    liveProfile.length > 0
  ) {
    return generateFromAudioLowFreqProfile(
      liveProfile,
      config,
      timeline,
      beatsPerBar,
      audioOffsetBeats,
      ppq
    );
  }

  if (isSeeMeComingPreset(config)) {
    return generateSeeMeComingReferenceBass(
      config,
      timeline,
      beatsPerBar,
      audioOffsetBeats,
      ppq
    );
  }

  return generateComputedTemplateBass(
    config,
    timeline,
    beatsPerBar,
    audioOffsetBeats,
    ppq
  );
}
