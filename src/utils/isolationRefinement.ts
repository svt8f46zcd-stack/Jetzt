import type { SeparatedStemId } from './audioSeparator';
import {
  RESIDUAL_STEM_ID,
  TARGET_STEM_IDS,
  type AmbiguityCellDecision,
  type NeuralStage1MappingSpec,
  type ResidualChannelOutput,
  type ResidualDecisionConfig,
  type ResidualReasonBreakdown,
  type StemConfidenceScore,
} from './separationTypes';

const EPS = 1e-12;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Default ambiguity / residual routing thresholds.
 * Energy that fails confidence or margin checks is sent to residual r(t),
 * never forced blindly into bass or ambience.
 */
export const DEFAULT_RESIDUAL_DECISION_CONFIG: ResidualDecisionConfig = {
  minConfidence: 0.35,
  minMargin: 0.12,
  softSlope: 0.15,
};

/**
 * Honest 2-stage mapping specification for future neural Stage-1 4-stem models.
 * Enforces that 4 base stems are NEVER renamed into 6 TrackSpec target stems.
 */
export const NEURAL_STAGE1_TO_STAGE2_MAPPING: readonly NeuralStage1MappingSpec[] = [
  {
    sourceModelStem: 'drums',
    targetTrackSpecStems: ['kick', 'drums'],
    requiresStage2Separation: true,
    neverRename4To6: true,
    notes: 'Stage 2 splits Kick (attack + pitch-sweep + sub body) from Drums/Percussion (hats, claps, snares, toms) plus r_drums.',
  },
  {
    sourceModelStem: 'bass',
    targetTrackSpecStems: ['bass'],
    requiresStage2Separation: true,
    neverRename4To6: true,
    notes: 'Stage 2 cleans residual kick-attack bleed from bass/rumble and routes uncertain low energy to r_bass.',
  },
  {
    sourceModelStem: 'vocals',
    targetTrackSpecStems: ['vocals'],
    requiresStage2Separation: true,
    neverRename4To6: true,
    notes: 'Stage 2 verifies vocal/sample regions and preserves chops while routing non-vocal bleed to r_vocals.',
  },
  {
    sourceModelStem: 'other',
    targetTrackSpecStems: ['synths', 'ambience'],
    requiresStage2Separation: true,
    neverRename4To6: true,
    notes: 'Stage 2 separates tonal/percussive Synths & Leads from FX/Atmosphere (risers, sweeps, noise, reverb tails) plus r_other.',
  },
] as const;

/**
 * Explicit 6-stem + residual time-frequency cell decision gate.
 * Guarantees:
 *   1. No forced complement into `bass` or `ambience`.
 *   2. Exact partition over 7 outputs: sum(stemWeights) + residualWeight === 1.0.
 *   3. Smooth gating when confidence or top1-vs-top2 margin drops below threshold.
 */
export function classifyTimeFrequencyCell(
  rawScores: Record<SeparatedStemId, number>,
  config: Partial<ResidualDecisionConfig> = {}
): AmbiguityCellDecision {
  const cfg: ResidualDecisionConfig = {
    minConfidence: clamp(config.minConfidence ?? DEFAULT_RESIDUAL_DECISION_CONFIG.minConfidence, 0.05, 0.99),
    minMargin: clamp(config.minMargin ?? DEFAULT_RESIDUAL_DECISION_CONFIG.minMargin, 0.01, 0.95),
    softSlope: clamp(config.softSlope ?? DEFAULT_RESIDUAL_DECISION_CONFIG.softSlope, 0.01, 0.5),
  };

  const stemWeights: Record<SeparatedStemId, number> = {
    kick: 0,
    bass: 0,
    drums: 0,
    vocals: 0,
    synths: 0,
    ambience: 0,
  };

  let topStem: SeparatedStemId | null = null;
  let topScore = 0;
  let secondScore = 0;
  let sumScores = 0;

  for (const id of TARGET_STEM_IDS) {
    const s = Number.isFinite(rawScores[id]) ? Math.max(0, rawScores[id]) : 0;
    sumScores += s;
    if (s > topScore) {
      secondScore = topScore;
      topScore = s;
      topStem = id;
    } else if (s > secondScore) {
      secondScore = s;
    }
  }

  // Zero or degenerate evidence -> 100% unassigned residual
  if (topStem === null || sumScores <= EPS || topScore <= EPS) {
    return {
      topStem: null,
      topScore: 0,
      secondScore: 0,
      margin: 0,
      confidence: 0,
      isAmbiguous: true,
      stemWeights,
      residualWeight: 1,
    };
  }

  // Normalized confidence in [0..1] combines top score share and absolute capped evidence strength
  const dominance = topScore / sumScores;
  const strength = clamp(topScore, 0, 1);
  const confidence = clamp(0.5 * dominance + 0.5 * strength, 0, 1);
  const margin = clamp((topScore - secondScore) / (topScore + EPS), 0, 1);

  const confGate = smoothstep(cfg.minConfidence - cfg.softSlope, cfg.minConfidence + cfg.softSlope, confidence);
  const marginGate = smoothstep(cfg.minMargin - cfg.softSlope, cfg.minMargin + cfg.softSlope, margin);
  const keepRatio = clamp(confGate * marginGate, 0, 1);
  const isAmbiguous = confidence < cfg.minConfidence || margin < cfg.minMargin;

  // Preserve soft distribution among active candidates scaled by keepRatio; remainder ALWAYS goes to r(t)
  const invSum = 1 / sumScores;
  let assignedSum = 0;
  for (const id of TARGET_STEM_IDS) {
    const s = Number.isFinite(rawScores[id]) ? Math.max(0, rawScores[id]) : 0;
    const w = s * invSum * keepRatio;
    stemWeights[id] = w;
    assignedSum += w;
  }
  const residualWeight = clamp(1 - assignedSum, 0, 1);

  return {
    topStem,
    topScore: Number(topScore.toFixed(4)),
    secondScore: Number(secondScore.toFixed(4)),
    margin: Number(margin.toFixed(4)),
    confidence: Number(confidence.toFixed(4)),
    isAmbiguous,
    stemWeights,
    residualWeight: Number(residualWeight.toFixed(6)),
  };
}

function computeWaveformPeaks(left: Float32Array, right: Float32Array, buckets = 160): number[] {
  const len = Math.min(left.length, right.length);
  if (len === 0) return [];
  const step = Math.max(1, Math.floor(len / buckets));
  const raw: number[] = [];
  let maxVal = 1e-6;
  for (let b = 0; b < buckets; b++) {
    const start = b * step;
    const end = Math.min(len, start + step);
    const stride = Math.max(1, Math.floor((end - start) / 128));
    let sum = 0;
    let cnt = 0;
    for (let i = start; i < end; i += stride) {
      const m = 0.5 * (left[i] + right[i]);
      sum += m * m;
      cnt++;
    }
    const v = Math.sqrt(sum / Math.max(1, cnt));
    if (v > maxVal) maxVal = v;
    raw.push(v);
  }
  return raw.map((v) => Number(clamp(v / maxVal, 0, 1).toFixed(3)));
}

/** Creates an empty zero-filled residual buffer of a given length. */
export function createEmptyResidualOutput(length: number): ResidualChannelOutput {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  return {
    id: RESIDUAL_STEM_ID,
    label: 'Residual (Unassigned)',
    description: 'Uncertain, overlapping, or unassigned signal energy kept separate from all 6 stems.',
    left,
    right,
    rmsDbfs: -120,
    peakDbfs: -120,
    energyShareVsOriginalPct: 0,
    waveformPeaks: new Array<number>(length > 0 ? Math.min(160, length) : 0).fill(0),
    reasons: {
      lowBandUnassignedRatio: 0,
      midHighAmbiguousRatio: 0,
      neuralResidualRatio: 0,
      numericalRemainderRatio: 0,
    },
  };
}

/** Summarizes a stereo residual buffer r(t) strictly against the original track energy. */
export function summarizeResidualChannel(
  left: Float32Array,
  right: Float32Array,
  originalTotalEnergy: number,
  reasons: ResidualReasonBreakdown
): ResidualChannelOutput {
  const n = Math.min(left.length, right.length);
  let sumL2 = 0;
  let sumR2 = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    sumL2 += l * l;
    sumR2 += r * r;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  const rms = Math.sqrt((sumL2 + sumR2) / (2 * Math.max(1, n)));
  const rmsDbfs = Number(Math.max(-120, 20 * Math.log10(rms + 1e-12)).toFixed(1));
  const peakDbfs = Number(Math.max(-120, 20 * Math.log10(peak + 1e-12)).toFixed(1));
  const resEnergy = sumL2 + sumR2;
  const energyShareVsOriginalPct =
    originalTotalEnergy > EPS
      ? Number(clamp((resEnergy / originalTotalEnergy) * 100, 0, 100).toFixed(2))
      : 0;

  return {
    id: RESIDUAL_STEM_ID,
    label: 'Residual (Unassigned)',
    description: 'Uncertain, overlapping, or unassigned signal energy kept separate from all 6 stems.',
    left,
    right,
    rmsDbfs,
    peakDbfs,
    energyShareVsOriginalPct,
    waveformPeaks: computeWaveformPeaks(left, right),
    reasons,
  };
}

/** Constructs an honest, typed confidence score for one target stem. */
export function buildStemConfidenceScore(params: {
  stemId: SeparatedStemId;
  spectralClarity: number;
  temporalClarity: number;
  ambiguityFraction: number;
  isProxyBased: boolean;
  limitations?: string[];
}): StemConfidenceScore {
  const spectral = clamp(params.spectralClarity, 0, 1);
  const temporal = clamp(params.temporalClarity, 0, 1);
  const ambiguity = clamp(params.ambiguityFraction, 0, 1);
  const overall = clamp((0.45 * spectral + 0.35 * temporal + 0.2 * (1 - ambiguity)) * (params.isProxyBased ? 0.85 : 1), 0, 1);

  return {
    stemId: params.stemId,
    overall: Number(overall.toFixed(3)),
    spectralClarity: Number(spectral.toFixed(3)),
    temporalClarity: Number(temporal.toFixed(3)),
    ambiguityFraction: Number(ambiguity.toFixed(3)),
    isProxyBased: params.isProxyBased,
    limitations: params.limitations ?? [],
  };
}

/**
 * Interface contract for Phase 2 refined DSP & cross-stem leakage processors.
 * Phase 1 defines this contract without mutating the existing legacy DSP engine.
 */
export interface IsolationRefinementContract {
  readonly id: string;
  readonly version: string;
  readonly supportsSeparateResidual: boolean;
  classifyCell(
    rawScores: Record<SeparatedStemId, number>,
    config?: Partial<ResidualDecisionConfig>
  ): AmbiguityCellDecision;
}

export const PHASE1_REFINEMENT_CONTRACT: IsolationRefinementContract = {
  id: 'trackspec-ambiguity-gate',
  version: '1.0.0',
  supportsSeparateResidual: true,
  classifyCell: classifyTimeFrequencyCell,
};
