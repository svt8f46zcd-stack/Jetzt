import type {
  ArrangementFeatureFrame,
  AudioFileInfo,
  BassHarmonicRelation,
  BassPitchResolutionStatus,
  DetectedOnsetEvent,
  EnergyProgressionType,
  KickAnalysisProfile,
  KickEventAnalysis,
  KickSectionVariationSummary,
  KickTransitionEvent,
  KickVariationClass,
  LowFreqBarAnalysis,
  MusicalAnalysisBundle,
  PercussionGrooveEvent,
  PercussionGrooveProfile,
  PercussionInstrumentClass,
  ProvenanceStatus,
  ReconstructionComparisonReport,
  SectionEnergyProfile,
  SubRumbleBarClassification,
  SubRumbleCategory,
  SubRumbleProfile,
  SynthHarmonicProfile,
  SynthHarmonicSegment,
  SynthMotifCandidate,
  SynthTextureClass,
  TimelineSection,
} from '../types/analysis';
import { fftRadix2 } from './dspCore';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function midiToName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  return `${NOTE_NAMES[clamped % 12]}${Math.floor(clamped / 12) - 1}`;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  if (denom < 1e-9) return 0;
  return Number(clamp(num / denom, -1, 1).toFixed(3));
}

function cosineSimilarity(a: Float64Array, b: Float64Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na * nb);
  return denom > 1e-12 ? dot / denom : 0;
}

function safeAt(arr: Float32Array, idx: number): number {
  const v = arr[idx];
  return Number.isFinite(v) ? v : 0;
}

function rmsDbMono(
  chL: Float32Array,
  chR: Float32Array,
  isStereo: boolean,
  startIdx: number,
  endIdx: number
): number {
  const lo = Math.max(0, startIdx);
  const hi = Math.min(isStereo ? Math.min(chL.length, chR.length) : chL.length, endIdx);
  if (hi <= lo) return -96;
  let sumSq = 0;
  for (let i = lo; i < hi; i++) {
    const l = safeAt(chL, i);
    if (isStereo) {
      const r = safeAt(chR, i);
      sumSq += 0.5 * (l * l + r * r);
    } else {
      sumSq += l * l;
    }
  }
  return 20 * Math.log10(Math.sqrt(sumSq / (hi - lo)) + 1e-12);
}

function peakDbMono(
  chL: Float32Array,
  chR: Float32Array,
  isStereo: boolean,
  startIdx: number,
  endIdx: number
): number {
  const lo = Math.max(0, startIdx);
  const hi = Math.min(isStereo ? Math.min(chL.length, chR.length) : chL.length, endIdx);
  if (hi <= lo) return -96;
  let pk = 0;
  for (let i = lo; i < hi; i++) {
    const l = Math.abs(safeAt(chL, i));
    const r = isStereo ? Math.abs(safeAt(chR, i)) : l;
    const m = l > r ? l : r;
    if (m > pk) pk = m;
  }
  return 20 * Math.log10(pk + 1e-12);
}

function sectionNameAtTime(timeSec: number, timeline?: TimelineSection[]): string {
  if (!timeline || timeline.length === 0) return 'Arrangement';
  const match = timeline.find((s) => timeSec >= s.startSec && timeSec < s.endSec);
  return match?.name ?? timeline[timeline.length - 1]?.name ?? 'Arrangement';
}

// ============================================================================
// 1. KICK VARIATION & TRANSITION ANALYZER (Mixed Stereo Master)
// ============================================================================

export function analyzeKickVariations(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  bpm: number,
  preRollSeconds: number,
  detectedOnsets: DetectedOnsetEvent[],
  timeline?: TimelineSection[],
  beatsPerBar = 4
): KickAnalysisProfile {
  const disclaimer =
    'Kick transient, body, tail, and transition characteristics are estimated from time/frequency windows of the mixed stereo master; separate kick audio samples are NOT extracted.';

  const emptyCounts: Record<KickVariationClass, number> = {
    'main-punch': 0,
    'tight-short': 0,
    'sub-bloom': 0,
    'build-filtered': 0,
    'reverse-transition': 0,
    'impact-hit': 0,
  };

  const kickOnsets = detectedOnsets.filter((o) => o.candidateClass === 'kick-candidate');
  if (kickOnsets.length === 0 || chL.length < sampleRate * 0.2) {
    return {
      totalKickEvents: 0,
      events: [],
      sectionVariations: [],
      transitions: [],
      variationCounts: emptyCounts,
      avgTailDurationMs: 0,
      avgDecayDbPer100ms: 0,
      avgConfidence: 0,
      provenance: 'Audio-Detected',
      disclaimer,
    };
  }

  const beatSec = 60 / Math.max(40, bpm);
  const maxTailSec = Math.min(0.36, beatSec * 0.92);
  const events: KickEventAnalysis[] = [];
  const transitions: KickTransitionEvent[] = [];
  const variationCounts: Record<KickVariationClass, number> = { ...emptyCounts };

  // Compute global reference body RMS across kicks so filtered/build kicks stand out cleanly
  const sampleBodyDbs: number[] = [];
  const stride = Math.max(1, Math.floor(kickOnsets.length / 200));
  for (let i = 0; i < kickOnsets.length; i += stride) {
    const idx = Math.round(kickOnsets[i].timeSec * sampleRate);
    sampleBodyDbs.push(
      rmsDbMono(
        chL,
        chR,
        isStereo,
        idx + Math.round(0.012 * sampleRate),
        idx + Math.round(0.075 * sampleRate)
      )
    );
  }
  sampleBodyDbs.sort((a, b) => a - b);
  const p75BodyDb =
    sampleBodyDbs[Math.min(sampleBodyDbs.length - 1, Math.floor(sampleBodyDbs.length * 0.75))] ??
    -12;

  for (let i = 0; i < kickOnsets.length; i++) {
    const o = kickOnsets[i];
    const idx = Math.round(o.timeSec * sampleRate);
    const nextGapSec =
      i + 1 < kickOnsets.length ? Math.max(0.08, kickOnsets[i + 1].timeSec - o.timeSec) : beatSec;

    // Pre-onset windows for reverse-kick swell detection
    const farPreDb = rmsDbMono(
      chL,
      chR,
      isStereo,
      idx - Math.round(0.14 * sampleRate),
      idx - Math.round(0.07 * sampleRate)
    );
    const nearPreDb = rmsDbMono(
      chL,
      chR,
      isStereo,
      idx - Math.round(0.055 * sampleRate),
      idx - Math.round(0.006 * sampleRate)
    );
    const preOnsetRiseDb = Number((nearPreDb - farPreDb).toFixed(1));

    // Attack (0..15ms), Body (15..80ms), Tail (80..240ms)
    const attackPeakDb = Number(
      peakDbMono(chL, chR, isStereo, idx, idx + Math.round(0.015 * sampleRate)).toFixed(1)
    );
    const bodyRmsDb = Number(
      rmsDbMono(
        chL,
        chR,
        isStereo,
        idx + Math.round(0.015 * sampleRate),
        idx + Math.round(0.08 * sampleRate)
      ).toFixed(1)
    );
    const tailEndSec = Math.min(maxTailSec, nextGapSec * 0.88);
    const tailRmsDb = Number(
      rmsDbMono(
        chL,
        chR,
        isStereo,
        idx + Math.round(0.08 * sampleRate),
        idx + Math.round(Math.max(0.11, tailEndSec) * sampleRate)
      ).toFixed(1)
    );

    // Measure tail duration in 15 ms steps until envelope drops >= 14 dB below body (or reaches tailEndSec)
    const stepMs = 15;
    let tailDurationMs = Math.round(tailEndSec * 1000);
    const thresholdDb = bodyRmsDb - 14.0;
    for (let ms = 30; ms <= Math.round(tailEndSec * 1000); ms += stepMs) {
      const s0 = idx + Math.round((ms / 1000) * sampleRate);
      const s1 = s0 + Math.round((stepMs / 1000) * sampleRate);
      const stepDb = rmsDbMono(chL, chR, isStereo, s0, s1);
      if (stepDb <= thresholdDb) {
        tailDurationMs = ms;
        break;
      }
    }

    // Low-frequency decay rate (dB per 100 ms) from body center (~45ms) to late tail (~180ms)
    const earlyBodyDb = rmsDbMono(
      chL,
      chR,
      isStereo,
      idx + Math.round(0.02 * sampleRate),
      idx + Math.round(0.07 * sampleRate)
    );
    const lateTailStart = idx + Math.round(Math.min(0.14, tailEndSec * 0.55) * sampleRate);
    const lateTailEnd = idx + Math.round(Math.min(0.24, tailEndSec) * sampleRate);
    const lateTailDb = rmsDbMono(chL, chR, isStereo, lateTailStart, Math.max(lateTailStart + 32, lateTailEnd));
    const dt100ms = Math.max(0.5, ((lateTailStart - (idx + 0.02 * sampleRate)) / sampleRate) * 10);
    const lowFreqDecayDbPer100ms = Number(
      clamp((earlyBodyDb - lateTailDb) / dt100ms, -6, 36).toFixed(1)
    );

    const transientSharpness = Number(clamp(attackPeakDb - bodyRmsDb, 0, 24).toFixed(1));

    // Musical bar & beat coordinates
    const musicalBeat = ((o.timeSec - preRollSeconds) * bpm) / 60;
    const barNumber = musicalBeat < 0 ? 0 : Math.floor(musicalBeat / beatsPerBar) + 1;
    const beatInBar =
      musicalBeat < 0
        ? 1
        : Number((((musicalBeat % beatsPerBar) + beatsPerBar) % beatsPerBar + 1).toFixed(2));
    const sectionName = sectionNameAtTime(o.timeSec, timeline);

    // Classify kick variation from actual acoustic measurements
    let variationClass: KickVariationClass = 'main-punch';
    let classConfidence = o.confidence;

    const isIsolatedLongHit = nextGapSec >= beatSec * 2.2 && tailDurationMs >= 210;
    if (preOnsetRiseDb >= 7.5 && nearPreDb > -30) {
      variationClass = 'reverse-transition';
      classConfidence = clamp(0.55 + Math.min(0.35, (preOnsetRiseDb - 6) / 22), 0.35, 0.92);
      transitions.push({
        timeSec: o.timeSec,
        barNumber,
        type: 'reverse-kick',
        preRiseDb: preOnsetRiseDb,
        tailDurationMs,
        confidence: Number(classConfidence.toFixed(2)),
      });
    } else if (isIsolatedLongHit) {
      variationClass = 'impact-hit';
      classConfidence = clamp(0.58 + Math.min(0.32, tailDurationMs / 900), 0.4, 0.91);
      transitions.push({
        timeSec: o.timeSec,
        barNumber,
        type: 'impact-hit',
        preRiseDb: preOnsetRiseDb,
        tailDurationMs,
        confidence: Number(classConfidence.toFixed(2)),
      });
    } else if (bodyRmsDb < p75BodyDb - 4.8) {
      variationClass = 'build-filtered';
      classConfidence = clamp(0.5 + Math.min(0.34, (p75BodyDb - bodyRmsDb - 4) / 14), 0.35, 0.88);
    } else if (tailDurationMs <= 135 && lowFreqDecayDbPer100ms >= 8.0) {
      variationClass = 'tight-short';
      classConfidence = clamp(0.56 + Math.min(0.32, lowFreqDecayDbPer100ms / 32), 0.4, 0.9);
    } else if (tailRmsDb >= bodyRmsDb - 3.8 && lowFreqDecayDbPer100ms <= 3.2) {
      variationClass = 'sub-bloom';
      classConfidence = clamp(0.55 + Math.min(0.3, (4.0 - Math.max(0, lowFreqDecayDbPer100ms)) / 10), 0.4, 0.88);
    } else {
      variationClass = 'main-punch';
      classConfidence = clamp(0.52 + o.confidence * 0.38, 0.4, 0.93);
    }

    variationCounts[variationClass]++;
    events.push({
      timeSec: o.timeSec,
      barNumber,
      beatInBar,
      sectionName,
      attackPeakDb,
      bodyRmsDb,
      tailRmsDb,
      tailDurationMs,
      lowFreqDecayDbPer100ms,
      transientSharpness,
      preOnsetRiseDb,
      variationClass,
      confidence: Number(classConfidence.toFixed(2)),
    });
  }

  // Group into section-dependent kick variation summaries
  const bySection = new Map<string, KickEventAnalysis[]>();
  for (const ev of events) {
    const arr = bySection.get(ev.sectionName) ?? [];
    arr.push(ev);
    bySection.set(ev.sectionName, arr);
  }

  const sectionVariations: KickSectionVariationSummary[] = [];
  for (const [secName, secEvents] of bySection.entries()) {
    const counts: Record<KickVariationClass, number> = { ...emptyCounts };
    let tailSum = 0;
    let decSum = 0;
    let sharpSum = 0;
    let confSum = 0;
    for (const ev of secEvents) {
      counts[ev.variationClass]++;
      tailSum += ev.tailDurationMs;
      decSum += ev.lowFreqDecayDbPer100ms;
      sharpSum += ev.transientSharpness;
      confSum += ev.confidence;
    }
    const dominant = (Object.entries(counts) as Array<[KickVariationClass, number]>).sort(
      (a, b) => b[1] - a[1]
    )[0][0];
    const purity = counts[dominant] / Math.max(1, secEvents.length);
    sectionVariations.push({
      sectionName: secName,
      dominantVariation: dominant,
      eventCount: secEvents.length,
      avgTailDurationMs: Math.round(tailSum / secEvents.length),
      avgDecayDbPer100ms: Number((decSum / secEvents.length).toFixed(1)),
      avgTransientSharpness: Number((sharpSum / secEvents.length).toFixed(1)),
      confidence: Number(clamp((confSum / secEvents.length) * (0.7 + 0.3 * purity), 0.25, 0.94).toFixed(2)),
    });
  }

  const avgTailDurationMs = Math.round(
    events.reduce((a, b) => a + b.tailDurationMs, 0) / Math.max(1, events.length)
  );
  const avgDecayDbPer100ms = Number(
    (events.reduce((a, b) => a + b.lowFreqDecayDbPer100ms, 0) / Math.max(1, events.length)).toFixed(1)
  );
  const avgConfidence = Number(
    (events.reduce((a, b) => a + b.confidence, 0) / Math.max(1, events.length)).toFixed(2)
  );

  return {
    totalKickEvents: events.length,
    events,
    sectionVariations,
    transitions,
    variationCounts,
    avgTailDurationMs,
    avgDecayDbPer100ms,
    avgConfidence,
    provenance: 'Audio-Detected',
    disclaimer,
  };
}

// ============================================================================
// 2. SUB & RUMBLE 5-WAY DIFFERENTIATION ANALYZER
// ============================================================================

export function analyzeSubAndRumble(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  lowFreqBassProfile: LowFreqBarAnalysis[]
): SubRumbleProfile {
  const emptyCounts: Record<SubRumbleCategory, number> = {
    'kick-sub': 0,
    'sustained-sub-drone': 0,
    'rhythmic-bass': 0,
    rumble: 0,
    'low-freq-atmosphere': 0,
    silent: 0,
  };

  if (lowFreqBassProfile.length === 0) {
    return {
      bars: [],
      categoryCounts: emptyCounts,
      silentOrAmbiguousBarsOmitted: 0,
      provenance: 'Measured DSP',
    };
  }

  const fftN = sampleRate >= 80000 ? 4096 : 2048;
  const hann = new Float64Array(fftN);
  for (let i = 0; i < fftN; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftN));
  }
  const re = new Float64Array(fftN);
  const im = new Float64Array(fftN);
  const df = sampleRate / fftN;
  const kMin = Math.max(1, Math.floor(20 / df));
  const kMax = Math.min(fftN / 2 - 1, Math.ceil(160 / df));

  const sortedRms = lowFreqBassProfile.map((b) => b.subRmsDb).sort((a, b) => a - b);
  const p90Rms =
    sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))] ?? -10;
  const silenceFloor = Math.max(-38, p90Rms - 14.5);

  const bars: SubRumbleBarClassification[] = [];
  const categoryCounts: Record<SubRumbleCategory, number> = { ...emptyCounts };
  let silentOrAmbiguousBarsOmitted = 0;

  for (let i = 0; i < lowFreqBassProfile.length; i++) {
    const b = lowFreqBassProfile[i];
    const midSample = Math.floor(((b.startSec + b.endSec) * 0.5) * sampleRate);
    const startIdx = clamp(midSample - fftN / 2, 0, Math.max(0, chL.length - fftN));

    // Low-band (20–160 Hz) spectral centroid
    let weightedFreq = 0;
    let magSum = 0;
    if (chL.length >= fftN) {
      for (let j = 0; j < fftN; j++) {
        const l = safeAt(chL, startIdx + j);
        const m = isStereo ? 0.5 * (l + safeAt(chR, startIdx + j)) : l;
        re[j] = m * hann[j];
        im[j] = 0;
      }
      fftRadix2(re, im);
      for (let k = kMin; k <= kMax; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        weightedFreq += k * df * mag;
        magSum += mag;
      }
    }
    const spectralCentroidHz = Number((magSum > 1e-9 ? weightedFreq / magSum : 65).toFixed(1));

    // Harmonic continuity across adjacent bars (0..1)
    const prev = i > 0 ? lowFreqBassProfile[i - 1] : null;
    const next = i + 1 < lowFreqBassProfile.length ? lowFreqBassProfile[i + 1] : null;
    let neighborMatches = 0;
    let neighborCount = 0;
    if (prev && prev.hasIdentifiableBass) {
      neighborCount++;
      if (prev.dominantPitchClass === b.dominantPitchClass) neighborMatches++;
    }
    if (next && next.hasIdentifiableBass) {
      neighborCount++;
      if (next.dominantPitchClass === b.dominantPitchClass) neighborMatches++;
    }
    const harmonicContinuity = Number(
      clamp(
        (neighborCount > 0 ? neighborMatches / neighborCount : 0.3) * 0.55 +
          clamp(b.harmonicMarginDb / 10, 0, 1) * 0.45,
        0,
        1
      ).toFixed(2)
    );

    const sustToTrans = b.sustainToTransientDb ?? -2;
    const decayRateDbPer100ms = Number(clamp(-sustToTrans * 1.15, 0, 28).toFixed(1));

    let category: SubRumbleCategory = 'silent';
    let confidence = 0.7;
    let evidence = '';

    if (b.subRmsDb < silenceFloor && !b.hasIdentifiableBass) {
      category = 'silent';
      confidence = 0.9;
      evidence = `Sub energy ${b.subRmsDb.toFixed(1)} dBFS below presence floor (${silenceFloor.toFixed(1)} dBFS); omitted.`;
      silentOrAmbiguousBarsOmitted++;
    } else if (!b.hasIdentifiableBass && b.kickDecayDetected) {
      category = 'kick-sub';
      confidence = clamp(0.66 + Math.min(0.24, Math.abs(sustToTrans) / 28), 0.5, 0.92);
      evidence = `Dry kick sub decay (sustain/transient ${sustToTrans.toFixed(1)} dB, decay ${decayRateDbPer100ms} dB/100ms); no bass note invented.`;
      silentOrAmbiguousBarsOmitted++;
    } else if (
      b.classifiedRole === 'sustained-sub-drone' &&
      b.harmonicMarginDb >= 4.2 &&
      harmonicContinuity >= 0.45
    ) {
      category = 'sustained-sub-drone';
      confidence = clamp(0.68 + harmonicContinuity * 0.24, 0.55, 0.94);
      evidence = `Sustained tonal drone (${b.dominantPitchClass}, +${b.harmonicMarginDb.toFixed(1)} dB margin, CV ${b.modulationCv.toFixed(2)}, continuity ${harmonicContinuity}).`;
    } else if (
      b.subRmsDb < p90Rms - 6.5 &&
      b.modulationCv <= 0.42 &&
      !b.kickDecayDetected &&
      b.harmonicMarginDb < 4.5
    ) {
      category = 'low-freq-atmosphere';
      confidence = clamp(0.55 + (1 - Math.min(1, b.modulationCv)) * 0.25, 0.42, 0.84);
      evidence = `Low-level atmospheric wash (${b.subRmsDb.toFixed(1)} dBFS, centroid ${spectralCentroidHz} Hz, smooth envelope CV ${b.modulationCv.toFixed(2)}).`;
    } else if (
      b.kickBassAmbiguity === 'ambiguous' ||
      (b.harmonicMarginDb < 3.0 && (b.sustainedSubRmsDb ?? b.subRmsDb) >= p90Rms - 9.0)
    ) {
      category = 'rumble';
      confidence = clamp(0.58 + Math.min(0.28, (3.5 - Math.min(3.5, b.harmonicMarginDb)) / 6), 0.45, 0.88);
      evidence = `Broadband techno rumble (${b.subRmsDb.toFixed(1)} dBFS, centroid ${spectralCentroidHz} Hz, low tonal margin +${b.harmonicMarginDb.toFixed(1)} dB; pitch unresolved).`;
    } else if (b.kickDecayDetected && sustToTrans <= -8.0 && b.harmonicMarginDb < 4.0) {
      category = 'kick-sub';
      confidence = 0.72;
      evidence = `Kick-dominated sub body (sustain/transient ${sustToTrans.toFixed(1)} dB, centroid ${spectralCentroidHz} Hz).`;
    } else {
      category = 'rhythmic-bass';
      confidence = clamp(0.6 + Math.min(0.28, b.harmonicMarginDb / 14), 0.48, 0.9);
      evidence = `Rhythmic bass pulse (${b.subRmsDb.toFixed(1)} dBFS, CV ${b.modulationCv.toFixed(2)}, tonal peak ${b.dominantPitchClass} +${b.harmonicMarginDb.toFixed(1)} dB).`;
    }

    categoryCounts[category]++;
    bars.push({
      barNumber: b.barNumber,
      startSec: b.startSec,
      endSec: b.endSec,
      category,
      subRmsDb: b.subRmsDb,
      decayRateDbPer100ms,
      spectralCentroidHz,
      harmonicContinuity,
      confidence: Number(confidence.toFixed(2)),
      evidence,
    });
  }

  return {
    bars,
    categoryCounts,
    silentOrAmbiguousBarsOmitted,
    provenance: 'Measured DSP',
  };
}

// ============================================================================
// 3. PERCUSSION, SWING & MICROTIMING GROOVE ANALYZER
// ============================================================================

export function analyzePercussionAndGroove(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  bpm: number,
  preRollSeconds: number,
  detectedOnsets: DetectedOnsetEvent[]
): PercussionGrooveProfile {
  const emptyCounts: Record<PercussionInstrumentClass, number> = {
    'closed-hat': 0,
    'open-hat': 0,
    clap: 0,
    snare: 0,
    'metallic-perc': 0,
  };

  const percOnsets = detectedOnsets.filter(
    (o) => o.candidateClass === 'percussion-candidate' || o.candidateClass === 'hat-candidate'
  );

  if (percOnsets.length === 0 || chL.length < 512) {
    return {
      events: [],
      instrumentCounts: emptyCounts,
      swingRatio: 0.5,
      avgMicrotimingMs: 0,
      stdMicrotimingMs: 0,
      offbeatRatio: 0,
      syncopationIndex: 0,
      measurableMicrotiming: false,
      provenance: 'Audio-Detected',
    };
  }

  const fftN = sampleRate >= 80000 ? 1024 : 512;
  const hann = new Float64Array(fftN);
  for (let i = 0; i < fftN; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftN));
  }
  const re = new Float64Array(fftN);
  const im = new Float64Array(fftN);
  const df = sampleRate / fftN;

  const beatSec = 60 / Math.max(40, Number.isFinite(bpm) ? bpm : 120);
  const sixteenthSec = beatSec / 4;

  const events: PercussionGrooveEvent[] = [];
  const instrumentCounts: Record<PercussionInstrumentClass, number> = { ...emptyCounts };
  const microtimingList: number[] = [];
  const even16Offsets: number[] = [];
  const odd16Offsets: number[] = [];
  let offbeatCount = 0;
  let syncopatedCount = 0;

  for (const o of percOnsets) {
    const idx = clamp(Math.round(o.timeSec * sampleRate), 0, Math.max(0, chL.length - fftN));

    // Short-window spectrum of transient (first ~10.7 ms @ 48/96 kHz)
    for (let j = 0; j < fftN; j++) {
      const l = safeAt(chL, idx + j);
      const m = isStereo ? 0.5 * (l + safeAt(chR, idx + j)) : l;
      re[j] = m * hann[j];
      im[j] = 0;
    }
    fftRadix2(re, im);

    let eBody = 0; // 150..650 Hz (snare body)
    let eMid = 0; // 650..2600 Hz (clap/snare snap)
    let eMetal = 0; // 2600..6000 Hz (metallic perc / clap crack)
    let eAir = 0; // 6000..18000 Hz (hats)
    let numFreq = 0;
    let denMag = 0;
    let logMagSum = 0;
    let flatBins = 0;

    for (let k = 1; k < fftN / 2; k++) {
      const freq = k * df;
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      numFreq += freq * mag;
      denMag += mag;
      if (freq >= 150 && freq < 650) eBody += mag;
      else if (freq >= 650 && freq < 2600) eMid += mag;
      else if (freq >= 2600 && freq < 6000) {
        eMetal += mag;
        logMagSum += Math.log(mag + 1e-12);
        flatBins++;
      } else if (freq >= 6000 && freq <= 18000) {
        eAir += mag;
      }
    }
    const spectralCentroidHz = Number((denMag > 1e-9 ? numFreq / denMag : 3000).toFixed(0));
    const metalArith = eMetal / Math.max(1, flatBins);
    const metalFlatness =
      flatBins > 0 ? Math.exp(logMagSum / flatBins) / (metalArith + 1e-12) : 0.5;

    // High-pass filtered RMS helper (1st-order differentiator strips <2 kHz kick/bass bed
    // so closed vs open hat decay is measured accurately even in dense mixed stereo masters)
    const highPassedRmsDb = (startIdx: number, endIdx: number): number => {
      const maxLen = isStereo ? Math.min(chL.length, chR.length) : chL.length;
      const s = clamp(Math.floor(startIdx), 1, Math.max(1, maxLen - 1));
      const e = clamp(Math.floor(endIdx), s + 1, maxLen);
      let sumSq = 0;
      let prevL = safeAt(chL, s - 1);
      let prevR = isStereo ? safeAt(chR, s - 1) : prevL;
      for (let j = s; j < e; j++) {
        const curL = safeAt(chL, j);
        const hpL = curL - prevL;
        prevL = curL;
        if (isStereo) {
          const curR = safeAt(chR, j);
          const hpR = curR - prevR;
          prevR = curR;
          sumSq += 0.5 * (hpL * hpL + hpR * hpR);
        } else {
          sumSq += hpL * hpL;
        }
      }
      return 20 * Math.log10(Math.max(1e-7, Math.sqrt(sumSq / Math.max(1, e - s))));
    };

    // High-band decay duration: compare attack (0..22 ms) vs early tail (38..78 ms) vs late tail (85..145 ms)
    const atkDb = rmsDbMono(chL, chR, isStereo, idx, idx + Math.round(0.025 * sampleRate));
    const hpAtkDb = highPassedRmsDb(idx, idx + Math.round(0.022 * sampleRate));
    const hpEarlyTailDb = highPassedRmsDb(
      idx + Math.round(0.038 * sampleRate),
      idx + Math.round(0.078 * sampleRate)
    );
    const hpLateTailDb = highPassedRmsDb(
      idx + Math.round(0.085 * sampleRate),
      idx + Math.round(0.145 * sampleRate)
    );
    const dropFast = hpAtkDb - hpEarlyTailDb;
    const dropLate = hpAtkDb - hpLateTailDb;
    const decayMs = Math.round(
      dropFast >= 7.5 ? 36 : dropFast >= 3.8 ? 64 : dropLate >= 7 ? 115 : 165
    );

    // Sub-beat position & signed microtiming deviation (ms) from nearest 16th grid
    const relSec = o.timeSec - preRollSeconds;
    const rawSixteenths = relSec / sixteenthSec;
    const nearestSixteenth = Math.round(rawSixteenths);
    const microtimingMs = Number(((rawSixteenths - nearestSixteenth) * sixteenthSec * 1000).toFixed(1));
    const posInBeat16 = ((nearestSixteenth % 4) + 4) % 4; // 0=onbeat, 1=e, 2=offbeat(&), 3=a
    const isOffbeat = posInBeat16 === 2;
    const isSyncopated = posInBeat16 === 1 || posInBeat16 === 3;

    if (isOffbeat) offbeatCount++;
    if (isSyncopated) syncopatedCount++;
    if (Math.abs(microtimingMs) <= 45) {
      microtimingList.push(microtimingMs);
      if (posInBeat16 === 0 || posInBeat16 === 2) even16Offsets.push(microtimingMs);
      else odd16Offsets.push(microtimingMs);
    }

    // Classify percussion instrument
    let instrument: PercussionInstrumentClass;
    let conf = o.confidence;

    if (o.candidateClass === 'hat-candidate' || (eAir > eMid * 1.15 && spectralCentroidHz >= 4500)) {
      if (decayMs >= 95 || (isOffbeat && dropFast < 4.5)) {
        instrument = 'open-hat';
        conf = clamp(0.55 + o.confidence * 0.35, 0.38, 0.92);
      } else {
        instrument = 'closed-hat';
        conf = clamp(0.58 + o.confidence * 0.34, 0.4, 0.93);
      }
    } else if (
      eMetal > eBody * 1.35 &&
      eMetal > eMid * 0.7 &&
      metalFlatness < 0.72 &&
      spectralCentroidHz >= 2100
    ) {
      instrument = 'metallic-perc';
      conf = clamp(0.5 + (0.76 - metalFlatness) * 0.65, 0.35, 0.87);
    } else if (eMid + eMetal > eBody * 1.25 && (posInBeat16 === 0 || isOffbeat)) {
      // Check multi-transient clap spread (pre-burst energy 12..38 ms after attack)
      const clapSpreadDb =
        rmsDbMono(
          chL,
          chR,
          isStereo,
          idx + Math.round(0.012 * sampleRate),
          idx + Math.round(0.038 * sampleRate)
        ) - atkDb;
      if (clapSpreadDb > -5.5 && eMid > eBody * 1.3) {
        instrument = 'clap';
        conf = clamp(0.52 + o.confidence * 0.34, 0.38, 0.9);
      } else {
        instrument = 'snare';
        conf = clamp(0.5 + o.confidence * 0.34, 0.36, 0.89);
      }
    } else {
      instrument = 'snare';
      conf = clamp(0.48 + o.confidence * 0.34, 0.35, 0.88);
    }

    instrumentCounts[instrument]++;
    events.push({
      timeSec: o.timeSec,
      instrument,
      strength: o.strength,
      decayMs,
      spectralCentroidHz,
      microtimingMs,
      isOffbeat,
      isSyncopated,
      confidence: Number(conf.toFixed(2)),
    });
  }

  const avgMicrotimingMs =
    microtimingList.length > 0
      ? Number((microtimingList.reduce((a, b) => a + b, 0) / microtimingList.length).toFixed(1))
      : 0;
  const varMicro =
    microtimingList.length > 0
      ? microtimingList.reduce((a, b) => a + (b - avgMicrotimingMs) ** 2, 0) / microtimingList.length
      : 0;
  const stdMicrotimingMs = Number(Math.sqrt(varMicro).toFixed(1));

  // Swing ratio from odd 16th average shift relative to even 16ths (0.50 = straight, ~0.58–0.66 = swung)
  const avgEven =
    even16Offsets.length > 0 ? even16Offsets.reduce((a, b) => a + b, 0) / even16Offsets.length : 0;
  const avgOdd =
    odd16Offsets.length > 0 ? odd16Offsets.reduce((a, b) => a + b, 0) / odd16Offsets.length : 0;
  const swingShiftRatio = (avgOdd - avgEven) / (sixteenthSec * 2000);
  const swingRatio = Number(clamp(0.5 + swingShiftRatio, 0.45, 0.68).toFixed(3));

  const offbeatRatio = Number((offbeatCount / Math.max(1, events.length)).toFixed(3));
  const syncopationIndex = Number((syncopatedCount / Math.max(1, events.length)).toFixed(3));
  const measurableMicrotiming =
    microtimingList.length >= 4 && (stdMicrotimingMs >= 2.0 || Math.abs(avgMicrotimingMs) >= 2.0);

  return {
    events,
    instrumentCounts,
    swingRatio,
    avgMicrotimingMs,
    stdMicrotimingMs,
    offbeatRatio,
    syncopationIndex,
    measurableMicrotiming,
    provenance: 'Audio-Detected',
  };
}

// ============================================================================
// 4. SYNTH & HARMONIC RECONSTRUCTION ANALYZER
// ============================================================================

export function analyzeSynthAndHarmonics(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  bpm: number,
  preRollSeconds: number,
  lowFreqBassProfile: LowFreqBarAnalysis[],
  timeline?: TimelineSection[],
  beatsPerBar = 4
): SynthHarmonicProfile {
  const disclaimer =
    'Spectral brightness, flatness, and chroma features are measured from the mixed stereo master (180–6000 Hz); synth MIDI pitches are estimated hypotheses separated from raw spectral evidence.';

  const emptyCounts: Record<SynthTextureClass, number> = {
    'acid-sequence': 0,
    'repeating-motif': 0,
    'sustained-pad': 0,
    'atmospheric-texture': 0,
    none: 0,
  };

  const durationSec = chL.length / sampleRate;
  const barSec = (beatsPerBar * 60) / Math.max(40, bpm);
  const totalBars = Math.max(1, Math.floor((durationSec - Math.max(0, preRollSeconds)) / barSec));
  if (totalBars < 1 || chL.length < 2048) {
    return {
      segments: [],
      repeatingMotifs: [],
      harmonicChangeBars: [],
      textureCounts: emptyCounts,
      provenance: 'Estimated',
      disclaimer,
    };
  }

  const fftN = sampleRate >= 80000 ? 4096 : 2048;
  if (chL.length < fftN) {
    return {
      segments: [],
      repeatingMotifs: [],
      harmonicChangeBars: [],
      textureCounts: emptyCounts,
      provenance: 'Estimated',
      disclaimer,
    };
  }
  const hann = new Float64Array(fftN);
  for (let i = 0; i < fftN; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftN));
  }
  const re = new Float64Array(fftN);
  const im = new Float64Array(fftN);
  const df = sampleRate / fftN;
  const kLo = Math.max(1, Math.floor(180 / df));
  const kHi = Math.min(fftN / 2 - 1, Math.ceil(6000 / df));

  const bassByBar = new Map<number, LowFreqBarAnalysis>();
  for (const b of lowFreqBassProfile) bassByBar.set(b.barNumber, b);

  // Step in 2-bar windows for crisp musical phrase detection & fast full-track execution
  const segStepBars = 2;
  const segChromas: Float64Array[] = [];
  const segments: SynthHarmonicSegment[] = [];
  const harmonicChangeBars: number[] = [];
  const textureCounts: Record<SynthTextureClass, number> = { ...emptyCounts };

  for (let barStart = 1; barStart <= totalBars; barStart += segStepBars) {
    const barEnd = Math.min(totalBars, barStart + segStepBars - 1);
    const startSec = Number((Math.max(0, preRollSeconds) + (barStart - 1) * barSec).toFixed(3));
    const endSec = Number(Math.min(durationSec, Math.max(0, preRollSeconds) + barEnd * barSec).toFixed(3));
    const s0 = Math.floor(startSec * sampleRate);
    const s1 = Math.min(chL.length, Math.floor(endSec * sampleRate));
    if (s1 - s0 < fftN) break;

    // Sample 8 evenly spaced frames inside the 2-bar segment to capture both tonal spectrum & 16th-level modulation
    const frames = 8;
    const chroma = new Float64Array(12);
    const frameEnergies: number[] = [];
    let centroidNum = 0;
    let centroidDen = 0;
    let flatnessSum = 0;
    let midHighEnergySum = 0;

    for (let f = 0; f < frames; f++) {
      const pos = s0 + Math.floor((f / frames) * (s1 - s0 - fftN));
      for (let j = 0; j < fftN; j++) {
        const l = safeAt(chL, pos + j);
        const m = isStereo ? 0.5 * (l + safeAt(chR, pos + j)) : l;
        re[j] = m * hann[j];
        im[j] = 0;
      }
      fftRadix2(re, im);

      let fEnergy = 0;
      let fLogSum = 0;
      let fMagSum = 0;
      let fBins = 0;
      for (let k = kLo; k <= kHi; k++) {
        const freq = k * df;
        const pwr = re[k] * re[k] + im[k] * im[k];
        const mag = Math.sqrt(pwr);
        fEnergy += pwr;
        fMagSum += mag;
        fLogSum += Math.log(mag + 1e-12);
        fBins++;
        centroidNum += freq * mag;
        centroidDen += mag;

        if (freq >= 180 && freq <= 2600) {
          const midi = 69 + 12 * Math.log2(freq / 440);
          const pc = ((Math.round(midi) % 12) + 12) % 12;
          chroma[pc] += mag;
        }
      }
      const normEnergy = fEnergy / (fftN * fftN);
      midHighEnergySum += normEnergy;
      frameEnergies.push(Math.sqrt(normEnergy));
      const arith = fMagSum / Math.max(1, fBins);
      flatnessSum += Math.exp(fLogSum / Math.max(1, fBins)) / (arith + 1e-12);
    }

    const midHighRmsDb = Number((10 * Math.log10(midHighEnergySum / frames + 1e-12)).toFixed(1));
    const spectralCentroidHz = Number((centroidDen > 1e-9 ? centroidNum / centroidDen : 1000).toFixed(0));
    const spectralFlatness = Number(clamp(flatnessSum / frames, 0, 1).toFixed(3));
    const meanFE = frameEnergies.reduce((a, b) => a + b, 0) / frames;
    const varFE = frameEnergies.reduce((a, b) => a + (b - meanFE) ** 2, 0) / frames;
    const fluxModulation = Number((Math.sqrt(varFE) / (meanFE + 1e-9)).toFixed(3));

    // Normalize chroma & identify strongest pitch classes
    let chromaSum = 0;
    for (let c = 0; c < 12; c++) chromaSum += chroma[c];
    const ranked = Array.from({ length: 12 }, (_, pc) => ({
      pc,
      share: chromaSum > 1e-9 ? chroma[pc] / chromaSum : 0,
    })).sort((a, b) => b.share - a.share);

    const topShare = ranked[0].share;
    const chromaPeakStrength = Number(clamp((topShare - 1 / 12) / 0.28, 0, 1).toFixed(2));

    // Detect harmonic shift compared to previous segment
    let harmonicChangeDetected = false;
    if (segChromas.length > 0) {
      const sim = cosineSimilarity(segChromas[segChromas.length - 1], chroma);
      if (sim < 0.84 && midHighRmsDb > -48) {
        harmonicChangeDetected = true;
        harmonicChangeBars.push(barStart);
      }
    }
    segChromas.push(chroma);

    // Separate measured spectral evidence from estimated MIDI pitches
    let pitchResolutionStatus: BassPitchResolutionStatus = 'unresolved';
    let estimatedMidiPitches: number[] = [];
    if (midHighRmsDb > -46 && chromaPeakStrength >= 0.42 && spectralFlatness < 0.55) {
      pitchResolutionStatus = 'detected';
      estimatedMidiPitches = ranked
        .slice(0, spectralFlatness < 0.32 ? 3 : 2)
        .filter((r) => r.share >= 0.1)
        .map((r) => 60 + r.pc); // Octave 4 playable synth range
    } else if (midHighRmsDb > -48 && chromaPeakStrength >= 0.22 && spectralFlatness < 0.68) {
      pitchResolutionStatus = 'estimated';
      estimatedMidiPitches = [60 + ranked[0].pc];
    }

    // Bass-note interval relationship
    const bassBar = bassByBar.get(barStart);
    let bassRelationship: BassHarmonicRelation = 'unpitched';
    if (estimatedMidiPitches.length > 0 && bassBar && bassBar.hasIdentifiableBass) {
      const bassPc = bassBar.dominantMidi % 12;
      const leadPc = estimatedMidiPitches[0] % 12;
      const semitoneDist = ((leadPc - bassPc) % 12 + 12) % 12;
      if (semitoneDist === 0) bassRelationship = 'unison-root';
      else if (semitoneDist === 7 || semitoneDist === 5) bassRelationship = 'fifth-tension';
      else if (semitoneDist === 3 || semitoneDist === 4 || semitoneDist === 8 || semitoneDist === 9) {
        bassRelationship = 'minor-third-color';
      } else {
        bassRelationship = 'dissonant-industrial';
      }
    }

    // Classify synth texture
    let textureClass: SynthTextureClass = 'none';
    let confidence = 0.4;
    if (midHighRmsDb < -52) {
      textureClass = 'none';
      confidence = 0.85;
    } else if (fluxModulation >= 0.32 && spectralCentroidHz >= 700 && spectralFlatness < 0.62) {
      textureClass = 'acid-sequence';
      confidence = clamp(0.5 + chromaPeakStrength * 0.25 + Math.min(0.2, fluxModulation * 0.3), 0.42, 0.88);
    } else if (spectralFlatness >= 0.52 || chromaPeakStrength < 0.22) {
      textureClass = 'atmospheric-texture';
      confidence = clamp(0.52 + spectralFlatness * 0.3, 0.42, 0.87);
    } else if (fluxModulation < 0.26 && chromaPeakStrength >= 0.28) {
      textureClass = 'sustained-pad';
      confidence = clamp(0.56 + chromaPeakStrength * 0.3, 0.45, 0.9);
    } else {
      textureClass = 'repeating-motif';
      confidence = clamp(0.48 + chromaPeakStrength * 0.32, 0.4, 0.86);
    }

    textureCounts[textureClass]++;
    segments.push({
      barStart,
      barEnd,
      startSec,
      endSec,
      sectionName: sectionNameAtTime(startSec + 0.05, timeline),
      textureClass,
      measuredSpectralEvidence: {
        midHighRmsDb,
        spectralCentroidHz,
        spectralFlatness,
        fluxModulation,
        chromaPeakStrength,
      },
      estimatedMidiPitches,
      estimatedPitchNames: estimatedMidiPitches.map(midiToName),
      pitchResolutionStatus,
      bassRelationship,
      harmonicChangeDetected,
      confidence: Number(confidence.toFixed(2)),
    });
  }

  // Detect repeating synth motifs via cross-segment chroma similarity (period 2, 4, or 8 bars)
  const repeatingMotifs: SynthMotifCandidate[] = [];
  for (const periodSegs of [1, 2, 4]) {
    if (segments.length <= periodSegs * 2) continue;
    let runStart = -1;
    let simSum = 0;
    let runLen = 0;

    for (let i = periodSegs; i < segments.length; i++) {
      const sim = cosineSimilarity(segChromas[i], segChromas[i - periodSegs]);
      const audible = segments[i].measuredSpectralEvidence.midHighRmsDb > -46;
      if (audible && sim >= 0.91 && segments[i].estimatedMidiPitches.length > 0) {
        if (runStart < 0) runStart = i - periodSegs;
        simSum += sim;
        runLen++;
      } else {
        if (runLen >= 2 && runStart >= 0) {
          const avgSim = simSum / runLen;
          const seg0 = segments[runStart];
          const segLast = segments[i - 1];
          repeatingMotifs.push({
            id: `motif-${periodSegs * segStepBars}b-${seg0.barStart}`,
            periodBars: periodSegs * segStepBars,
            similarity: Number(avgSim.toFixed(3)),
            startBar: seg0.barStart,
            endBar: segLast.barEnd,
            estimatedPitches: seg0.estimatedMidiPitches,
            confidence: Number(clamp(avgSim * 0.88, 0.45, 0.9).toFixed(2)),
          });
          // Tag segments belonging to a strong repeating motif (unless already acid-sequence)
          for (let k = runStart; k < i; k++) {
            if (segments[k].textureClass === 'sustained-pad' && segments[k].measuredSpectralEvidence.fluxModulation >= 0.16) {
              textureCounts[segments[k].textureClass] = Math.max(0, textureCounts[segments[k].textureClass] - 1);
              segments[k].textureClass = 'repeating-motif';
              textureCounts['repeating-motif']++;
            }
          }
        }
        runStart = -1;
        simSum = 0;
        runLen = 0;
      }
    }
    if (runLen >= 2 && runStart >= 0) {
      const avgSim = simSum / runLen;
      const seg0 = segments[runStart];
      const segLast = segments[segments.length - 1];
      repeatingMotifs.push({
        id: `motif-${periodSegs * segStepBars}b-${seg0.barStart}`,
        periodBars: periodSegs * segStepBars,
        similarity: Number(avgSim.toFixed(3)),
        startBar: seg0.barStart,
        endBar: segLast.barEnd,
        estimatedPitches: seg0.estimatedMidiPitches,
        confidence: Number(clamp(avgSim * 0.88, 0.45, 0.9).toFixed(2)),
      });
    }
  }

  return {
    segments,
    repeatingMotifs: repeatingMotifs.slice(0, 12),
    harmonicChangeBars,
    textureCounts,
    provenance: 'Estimated',
    disclaimer,
  };
}

// ============================================================================
// 5. ARRANGEMENT & SECTION ENERGY PROFILER
// ============================================================================

export function analyzeSectionEnergyProfiles(
  timeline: TimelineSection[],
  featureFrames: ArrangementFeatureFrame[],
  detectedOnsets: DetectedOnsetEvent[],
  lowFreqBassProfile: LowFreqBarAnalysis[]
): SectionEnergyProfile[] {
  const activeSections = timeline.filter((s) => s.startBar > 0);
  if (activeSections.length === 0) return [];

  const rawStats = activeSections.map((sec) => {
    const frames = featureFrames.filter(
      (f) => f.timeSec >= sec.startSec && f.timeSec < sec.endSec
    );
    const onsets = detectedOnsets.filter(
      (o) => o.timeSec >= sec.startSec && o.timeSec < sec.endSec
    );
    const bars = lowFreqBassProfile.filter(
      (b) => b.barNumber >= sec.startBar && b.barNumber < sec.startBar + sec.lengthBars
    );

    const dur = Math.max(0.5, sec.endSec - sec.startSec);
    const rhythmicDensityPerBar = Number((onsets.length / Math.max(1, sec.lengthBars)).toFixed(2));
    const transientDensityPerSec = Number((onsets.length / dur).toFixed(2));

    const lowFreqIntensityDb =
      bars.length > 0
        ? Number((bars.reduce((a, b) => a + b.subRmsDb, 0) / bars.length).toFixed(1))
        : sec.lufs !== null
          ? Number((sec.lufs - 3).toFixed(1))
          : -18;

    const avgRmsDb =
      frames.length > 0
        ? frames.reduce((a, b) => a + b.rmsDb, 0) / frames.length
        : sec.lufs ?? -14;

    const spectralBrightness =
      frames.length > 0
        ? Number(
            clamp(
              frames.reduce((a, b) => a + b.highEnergy / (b.lowEnergy + b.midEnergy + b.highEnergy + 1e-6), 0) /
                frames.length,
              0,
              1
            ).toFixed(3)
          )
        : 0.25;

    // Linear slope across section frames (dB per bar)
    let buildUpSlopeDbPerBar = 0;
    if (frames.length >= 2) {
      const firstQ = frames.slice(0, Math.max(1, Math.floor(frames.length / 3)));
      const lastQ = frames.slice(Math.floor((frames.length * 2) / 3));
      const startDb = firstQ.reduce((a, b) => a + b.rmsDb, 0) / firstQ.length;
      const endDb = lastQ.reduce((a, b) => a + b.rmsDb, 0) / lastQ.length;
      buildUpSlopeDbPerBar = Number(((endDb - startDb) / Math.max(1, sec.lengthBars)).toFixed(2));
    }

    return {
      sec,
      avgRmsDb,
      rhythmicDensityPerBar,
      lowFreqIntensityDb,
      spectralBrightness,
      transientDensityPerSec,
      buildUpSlopeDbPerBar,
    };
  });

  const maxRms = Math.max(...rawStats.map((r) => r.avgRmsDb));
  const minRms = Math.min(...rawStats.map((r) => r.avgRmsDb));

  return rawStats.map((r, idx) => {
    const prev = idx > 0 ? rawStats[idx - 1] : null;
    const dropImpactDeltaDb =
      prev && r.sec.category === 'Drop'
        ? Number((r.avgRmsDb - prev.avgRmsDb).toFixed(1))
        : 0;
    const breakdownContrastDb =
      prev && (r.sec.category === 'Break' || r.sec.category === 'Outro')
        ? Number((prev.avgRmsDb - r.avgRmsDb).toFixed(1))
        : 0;

    let energyProgression: EnergyProgressionType = 'steady';
    if (r.avgRmsDb >= maxRms - 1.5 && r.sec.category === 'Drop') {
      energyProgression = 'peak';
    } else if (r.avgRmsDb <= minRms + 2.5 && (r.sec.category === 'Break' || r.sec.category === 'Outro')) {
      energyProgression = 'valley';
    } else if (r.buildUpSlopeDbPerBar >= 0.22) {
      energyProgression = 'rising';
    } else if (r.buildUpSlopeDbPerBar <= -0.22) {
      energyProgression = 'falling';
    }

    let suggestedMidiVariation = 'Standard bar-locked pattern';
    if (r.sec.category === 'Build-up') {
      suggestedMidiVariation = `Escalating velocity ramp (+${Math.max(0, r.buildUpSlopeDbPerBar).toFixed(2)} dB/bar) with final-bar HPF cutout`;
    } else if (r.sec.category === 'Drop') {
      suggestedMidiVariation =
        r.spectralBrightness >= 0.28
          ? `Full-weight kick/rumble + bright offbeat hats & upper synth accents (impact +${dropImpactDeltaDb} dB)`
          : `Heavy low-end kick/rumble focus with restrained top percussion (low ${r.lowFreqIntensityDb} dBFS)`;
    } else if (r.sec.category === 'Break') {
      suggestedMidiVariation = `Contrast breakdown (-${breakdownContrastDb} dB): sustained sub-drone/pad focus, percussion stripped`;
    } else if (r.sec.category === 'Intro') {
      suggestedMidiVariation = `Sparse rhythmic entry (${r.rhythmicDensityPerBar} onsets/bar), anchored low-end drone`;
    } else {
      suggestedMidiVariation = `Decaying outro tail (slope ${r.buildUpSlopeDbPerBar} dB/bar), no fabricated end fills`;
    }

    return {
      sectionId: r.sec.id,
      sectionName: r.sec.name,
      category: r.sec.category,
      startBar: r.sec.startBar,
      lengthBars: r.sec.lengthBars,
      rhythmicDensityPerBar: r.rhythmicDensityPerBar,
      lowFreqIntensityDb: r.lowFreqIntensityDb,
      spectralBrightness: r.spectralBrightness,
      transientDensityPerSec: r.transientDensityPerSec,
      energyProgression,
      buildUpSlopeDbPerBar: r.buildUpSlopeDbPerBar,
      dropImpactDeltaDb,
      breakdownContrastDb,
      suggestedMidiVariation,
    };
  });
}

// ============================================================================
// UNIFIED PHASE 2 MUSICAL ANALYSIS BUNDLE RUNNER
// ============================================================================

export function runPhase2MusicalAnalysis(params: {
  chL: Float32Array;
  chR: Float32Array;
  sampleRate: number;
  isStereo: boolean;
  bpm: number;
  preRollSeconds: number;
  detectedOnsets: DetectedOnsetEvent[];
  featureFrames: ArrangementFeatureFrame[];
  lowFreqBassProfile: LowFreqBarAnalysis[];
  timeline?: TimelineSection[];
  beatsPerBar?: number;
}): MusicalAnalysisBundle {
  const beatsPerBar = params.beatsPerBar ?? 4;

  const kickProfile = analyzeKickVariations(
    params.chL,
    params.chR,
    params.sampleRate,
    params.isStereo,
    params.bpm,
    params.preRollSeconds,
    params.detectedOnsets,
    params.timeline,
    beatsPerBar
  );

  const subRumbleProfile = analyzeSubAndRumble(
    params.chL,
    params.chR,
    params.sampleRate,
    params.isStereo,
    params.lowFreqBassProfile
  );

  const percussionGroove = analyzePercussionAndGroove(
    params.chL,
    params.chR,
    params.sampleRate,
    params.isStereo,
    params.bpm,
    params.preRollSeconds,
    params.detectedOnsets
  );

  const synthHarmonic = analyzeSynthAndHarmonics(
    params.chL,
    params.chR,
    params.sampleRate,
    params.isStereo,
    params.bpm,
    params.preRollSeconds,
    params.lowFreqBassProfile,
    params.timeline,
    beatsPerBar
  );

  const sectionEnergy = analyzeSectionEnergyProfiles(
    params.timeline ?? [],
    params.featureFrames,
    params.detectedOnsets,
    params.lowFreqBassProfile
  );

  return {
    kickProfile,
    subRumbleProfile,
    percussionGroove,
    synthHarmonic,
    sectionEnergy,
    analyzedAt: new Date().toISOString(),
  };
}

// ============================================================================
// 6. RECONSTRUCTION COMPARISON REPORT (Generated MIDI vs. Reference Audio)
// ============================================================================

export interface ComparisonMidiNoteLite {
  midiBeat: number;
  startBeat: number;
  sectionName: string;
  microtimingMs?: number;
  confidence?: number;
  pitchResolutionStatus?: BassPitchResolutionStatus;
}

export interface ComparisonMidiTrackLite {
  id: string;
  name: string;
  group: string;
  notes: ComparisonMidiNoteLite[];
}

export function buildReconstructionComparisonReport(params: {
  bpm: number;
  preRollSeconds: number;
  beatsPerBar: number;
  tracks: ComparisonMidiTrackLite[];
  bassReport: Array<{
    bar: number;
    pitchResolutionStatus?: BassPitchResolutionStatus;
    confidence: number;
  }>;
  audioInfo: AudioFileInfo;
  timeline: TimelineSection[];
}): ReconstructionComparisonReport {
  const { bpm, preRollSeconds, beatsPerBar, tracks, bassReport, audioInfo, timeline } = params;
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? Math.max(40, bpm) : 120;
  const secPerBeat = 60 / safeBpm;
  const barSec = secPerBeat * Math.max(1, beatsPerBar);
  const toleranceMs = 45;

  // Gather all MIDI event timestamps in seconds (audio timeline: 0.000 s = tick 0)
  const allMidiTimesSec: number[] = [];
  let preservedMicrotimingEvents = 0;
  let quantizedEvents = 0;
  const absDeviationsMs: number[] = [];

  for (const tr of tracks) {
    for (const n of tr.notes) {
      const tSec = n.midiBeat * secPerBeat;
      allMidiTimesSec.push(tSec);
      const devMs =
        typeof n.microtimingMs === 'number'
          ? Math.abs(n.microtimingMs)
          : Math.abs((n.startBeat * 4 - Math.round(n.startBeat * 4)) * (secPerBeat / 4) * 1000);
      absDeviationsMs.push(devMs);
      if (devMs >= 1.5) preservedMicrotimingEvents++;
      else quantizedEvents++;
    }
  }
  allMidiTimesSec.sort((a, b) => a - b);

  // 1) Onset alignment against detected audio onsets (binary search nearest MIDI note)
  const refOnsets = audioInfo.detectedOnsets ?? [];
  const offsetsMs: number[] = [];
  let matchedOnsets = 0;

  const findNearestSec = (target: number): number | null => {
    if (allMidiTimesSec.length === 0) return null;
    let lo = 0;
    let hi = allMidiTimesSec.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (allMidiTimesSec[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    let best = Math.abs(allMidiTimesSec[lo] - target);
    if (lo > 0) best = Math.min(best, Math.abs(allMidiTimesSec[lo - 1] - target));
    return best;
  };

  for (const o of refOnsets) {
    const diffSec = findNearestSec(o.timeSec);
    if (diffSec !== null) {
      const ms = diffSec * 1000;
      if (ms <= toleranceMs) {
        matchedOnsets++;
        offsetsMs.push(ms);
      } else {
        offsetsMs.push(Math.min(250, ms));
      }
    }
  }

  offsetsMs.sort((a, b) => a - b);
  const matchedPct =
    refOnsets.length > 0 ? Number(((matchedOnsets / refOnsets.length) * 100).toFixed(1)) : 0;
  const meanAbsOffsetMs =
    offsetsMs.length > 0
      ? Number((offsetsMs.reduce((a, b) => a + b, 0) / offsetsMs.length).toFixed(1))
      : 0;
  const medianOffsetMs =
    offsetsMs.length > 0 ? Number(offsetsMs[Math.floor(offsetsMs.length / 2)].toFixed(1)) : 0;

  // 2) Rhythmic density per bar (reference onsets vs generated MIDI notes)
  const totalBars = Math.max(
    1,
    Math.ceil((Math.max(1, audioInfo.durationSec) - Math.max(0, preRollSeconds)) / barSec)
  );
  const refPerBar = new Array<number>(totalBars).fill(0);
  const midiPerBar = new Array<number>(totalBars).fill(0);

  for (const o of refOnsets) {
    const bIdx = Math.floor((o.timeSec - preRollSeconds) / barSec);
    if (bIdx >= 0 && bIdx < totalBars) refPerBar[bIdx]++;
  }
  for (const t of allMidiTimesSec) {
    const bIdx = Math.floor((t - preRollSeconds) / barSec);
    if (bIdx >= 0 && bIdx < totalBars) midiPerBar[bIdx]++;
  }

  const refOnsetsPerBar = Number((refOnsets.length / totalBars).toFixed(2));
  const midiNotesPerBar = Number((allMidiTimesSec.length / totalBars).toFixed(2));
  const densityRatio =
    refOnsetsPerBar > 0 ? Number((midiNotesPerBar / refOnsetsPerBar).toFixed(2)) : 0;
  const densityCorr = pearsonCorrelation(refPerBar, midiPerBar);

  // 3) Low-frequency envelope comparison (bass profile vs generated bass bars)
  const bassProfile = audioInfo.lowFreqBassProfile ?? [];
  const bassMidiBars = new Set(bassReport.map((e) => e.bar));
  let refActiveBars = 0;
  let overlapActiveBars = 0;
  let refSilentBars = 0;
  let respectedSilentBars = 0;
  const refSubVec: number[] = [];
  const midiBassVec: number[] = [];

  for (const b of bassProfile) {
    const hasMidi = bassMidiBars.has(b.barNumber);
    refSubVec.push(Math.max(0, b.subRmsDb + 45));
    midiBassVec.push(hasMidi ? 1 : 0);
    if (b.hasIdentifiableBass) {
      refActiveBars++;
      if (hasMidi) overlapActiveBars++;
    } else {
      refSilentBars++;
      if (!hasMidi) respectedSilentBars++;
    }
  }

  const activeBarOverlapPct =
    refActiveBars > 0 ? Number(((overlapActiveBars / refActiveBars) * 100).toFixed(1)) : 0;
  const silenceRespectPct =
    refSilentBars > 0 ? Number(((respectedSilentBars / refSilentBars) * 100).toFixed(1)) : 100;
  const lowFreqCorr = pearsonCorrelation(refSubVec, midiBassVec);

  // 4) Section energy vs MIDI density comparison
  const activeSections = timeline.filter((s) => s.startBar > 0);
  const rawSecRef: number[] = [];
  const rawSecMidi: number[] = [];

  for (const sec of activeSections) {
    const frames = (audioInfo.featureFrames ?? []).filter(
      (f) => f.timeSec >= sec.startSec && f.timeSec < sec.endSec
    );
    const refDb =
      frames.length > 0
        ? frames.reduce((a, b) => a + b.rmsDb, 0) / frames.length
        : sec.lufs ?? -14;
    const secMidiCount = allMidiTimesSec.filter(
      (t) => t >= sec.startSec && t < sec.endSec
    ).length;
    rawSecRef.push(Math.max(0, refDb + 45));
    rawSecMidi.push(secMidiCount / Math.max(1, sec.lengthBars));
  }

  const maxRef = Math.max(1e-6, ...rawSecRef);
  const maxMidi = Math.max(1e-6, ...rawSecMidi);
  const perSection = activeSections.map((sec, idx) => {
    const refEnergyNorm = Number((rawSecRef[idx] / maxRef).toFixed(2));
    const midiDensityNorm = Number((rawSecMidi[idx] / maxMidi).toFixed(2));
    return {
      sectionName: sec.name,
      category: sec.category,
      refEnergyNorm,
      midiDensityNorm,
      delta: Number((midiDensityNorm - refEnergyNorm).toFixed(2)),
    };
  });
  const sectionEnergyCorr = pearsonCorrelation(rawSecRef, rawSecMidi);

  // 5) Pitch confidence breakdown across bass & synth reports
  let detectedCnt = 0;
  let estimatedCnt = 0;
  let unresolvedCnt = 0;
  let confSum = 0;
  for (const e of bassReport) {
    confSum += e.confidence;
    if (e.pitchResolutionStatus === 'detected') detectedCnt++;
    else if (e.pitchResolutionStatus === 'estimated') estimatedCnt++;
    else unresolvedCnt++;
  }
  const pitchTotal = Math.max(1, bassReport.length);
  const detectedPct = bassReport.length > 0 ? Number(((detectedCnt / pitchTotal) * 100).toFixed(1)) : 0;
  const estimatedPct = bassReport.length > 0 ? Number(((estimatedCnt / pitchTotal) * 100).toFixed(1)) : 0;
  const unresolvedPct = bassReport.length > 0 ? Number(((unresolvedCnt / pitchTotal) * 100).toFixed(1)) : 0;
  const avgPitchConf =
    bassReport.length > 0 ? Number((confSum / bassReport.length).toFixed(2)) : 0;

  // 6) Event timing deviation metrics
  const meanAbsDevMs =
    absDeviationsMs.length > 0
      ? Number((absDeviationsMs.reduce((a, b) => a + b, 0) / absDeviationsMs.length).toFixed(1))
      : 0;
  const maxAbsDevMs =
    absDeviationsMs.length > 0 ? Number(Math.max(...absDeviationsMs).toFixed(1)) : 0;

  // Calibrated composite musical fidelity score (honestly bounded <= 92% for mixed stereo masters)
  const alignScore = refOnsets.length > 0 ? matchedPct * 0.3 : 18;
  const densityScore = Math.max(0, densityCorr) * 20;
  const lowEndScore =
    bassProfile.length > 0 ? (activeBarOverlapPct * 0.6 + silenceRespectPct * 0.4) * 0.25 : 15;
  const secScore = Math.max(0, sectionEnergyCorr) * 15;
  const pitchScore = avgPitchConf * 10;
  const overallMusicalFidelityScore = Math.round(
    clamp(alignScore + densityScore + lowEndScore + secScore + pitchScore, 0, 92)
  );

  const provenance: ProvenanceStatus =
    audioInfo.measurementSource === 'web-audio-decoded'
      ? 'Measured DSP'
      : audioInfo.measurementSource === 'reference-dsp'
        ? 'Reference Preset'
        : 'Computed Template';

  return {
    onsetAlignment: {
      matchedPct,
      meanAbsOffsetMs,
      medianOffsetMs,
      evaluatedOnsets: refOnsets.length,
      toleranceMs,
    },
    rhythmicDensity: {
      referenceOnsetsPerBar: refOnsetsPerBar,
      midiNotesPerBar,
      densityRatio,
      correlation: densityCorr,
    },
    lowFreqEnvelope: {
      activeBarOverlapPct,
      silenceRespectPct,
      correlation: lowFreqCorr,
    },
    sectionEnergy: {
      correlation: sectionEnergyCorr,
      perSection,
    },
    pitchConfidence: {
      detectedPct,
      estimatedPct,
      unresolvedPct,
      avgConfidence: avgPitchConf,
    },
    eventTimingDeviation: {
      meanAbsMs: meanAbsDevMs,
      maxAbsMs: maxAbsDevMs,
      preservedMicrotimingEvents,
      quantizedEvents,
    },
    overallMusicalFidelityScore,
    provenance,
    disclaimer:
      'Technical SMF MIDI validity does NOT guarantee exact musical reconstruction. Scores measure alignment against mixed-stereo DSP envelopes and require producer A/B listening verification.',
  };
}
