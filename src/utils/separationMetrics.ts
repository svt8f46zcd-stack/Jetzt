import type { SeparatedStemId } from './audioSeparator';
import {
  TARGET_STEM_IDS,
  type LeakageMatrix6x6,
  type ReconstructionMetrics,
  type StemIsolationMetrics,
  type StereoAudioBufferData,
  type TransientPreservationMetrics,
} from './separationTypes';

const EPS = 1e-12;
const DB_FLOOR = -120;
const DB_CEIL = 120;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function powerRatioToDb(numPower: number, denPower: number): number {
  if (!Number.isFinite(numPower) || !Number.isFinite(denPower)) return 0;
  if (denPower <= EPS) return numPower <= EPS ? 0 : DB_CEIL;
  if (numPower <= EPS) return DB_FLOOR;
  return clamp(10 * Math.log10(numPower / denPower), DB_FLOOR, DB_CEIL);
}

function round1(v: number): number {
  return Number(v.toFixed(1));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function flattenStereo(buf: StereoAudioBufferData): Float64Array {
  const n = Math.min(buf.left.length, buf.right.length);
  const out = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[i] = buf.left[i];
    out[n + i] = buf.right[i];
  }
  return out;
}

function toMono(buf: StereoAudioBufferData): Float64Array {
  const n = Math.min(buf.left.length, buf.right.length);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.5 * (buf.left[i] + buf.right[i]);
  }
  return out;
}

function dotVec(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

function normSqVec(a: Float64Array): number {
  return dotVec(a, a);
}

/** Returns true when stereo buffer energy is below practical silence (-100 dBFS RMS). */
export function isBufferSilent(buf: StereoAudioBufferData, silenceThresholdRms = 1e-5): boolean {
  const n = Math.min(buf.left.length, buf.right.length);
  if (n === 0) return true;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const l = buf.left[i];
    const r = buf.right[i];
    sum += l * l + r * r;
  }
  const rms = Math.sqrt(sum / (2 * n));
  return !Number.isFinite(rms) || rms < silenceThresholdRms;
}

/** Computes stereo L/R Pearson correlation, or null when either channel is silent. */
export function computeStereoCorrelation(buf: StereoAudioBufferData): number | null {
  const n = Math.min(buf.left.length, buf.right.length);
  if (n < 2) return null;
  let sumL2 = 0;
  let sumR2 = 0;
  let sumLR = 0;
  for (let i = 0; i < n; i++) {
    const l = buf.left[i];
    const r = buf.right[i];
    sumL2 += l * l;
    sumR2 += r * r;
    sumLR += l * r;
  }
  if (sumL2 <= EPS || sumR2 <= EPS) return null;
  return round3(clamp(sumLR / Math.sqrt(sumL2 * sumR2), -1, 1));
}

/** Computes absolute stereo correlation error |corr(est) - corr(ref)|, null if either is silent. */
export function computeStereoCorrelationError(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData
): {
  error: number | null;
  referenceCorrelation: number | null;
  estimateCorrelation: number | null;
} {
  const refCorr = computeStereoCorrelation(reference);
  const estCorr = computeStereoCorrelation(estimate);
  if (refCorr === null || estCorr === null) {
    return { error: null, referenceCorrelation: refCorr, estimateCorrelation: estCorr };
  }
  return {
    error: round3(Math.abs(estCorr - refCorr)),
    referenceCorrelation: refCorr,
    estimateCorrelation: estCorr,
  };
}

/**
 * Estimates integer lag (in samples) that maximizes normalized cross-correlation
 * of `estimate` shifted against `reference`. Positive lag means `estimate` is delayed.
 */
export function findBestLagSamples(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData,
  maxLagSamples = 512
): { lagSamples: number; peakCorrelation: number } {
  const ref = toMono(reference);
  const est = toMono(estimate);
  const n = Math.min(ref.length, est.length);
  const limit = Math.max(0, Math.min(Math.floor(maxLagSamples), Math.floor(n / 4)));
  if (n < 16 || limit === 0) return { lagSamples: 0, peakCorrelation: 0 };

  let bestLag = 0;
  let bestCorr = -Infinity;

  for (let lag = -limit; lag <= limit; lag++) {
    const refStart = lag < 0 ? -lag : 0;
    const estStart = lag > 0 ? lag : 0;
    const len = n - Math.abs(lag);
    let dot = 0;
    let eRef = 0;
    let eEst = 0;
    for (let i = 0; i < len; i++) {
      const rv = ref[refStart + i];
      const ev = est[estStart + i];
      dot += rv * ev;
      eRef += rv * rv;
      eEst += ev * ev;
    }
    if (eRef <= EPS || eEst <= EPS) continue;
    const corr = dot / Math.sqrt(eRef * eEst);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  return {
    lagSamples: bestLag,
    peakCorrelation: Number.isFinite(bestCorr) ? round3(clamp(bestCorr, -1, 1)) : 0,
  };
}

/** Aligns two equal-rate stereo buffers by integer sample lag, returning overlapping slices. */
export function alignStereoBuffersByLag(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData,
  lagSamples: number
): { refAligned: StereoAudioBufferData; estAligned: StereoAudioBufferData } {
  const n = Math.min(reference.left.length, reference.right.length, estimate.left.length, estimate.right.length);
  const absLag = Math.min(Math.abs(Math.round(lagSamples)), Math.max(0, n - 1));
  const refStart = lagSamples < 0 ? absLag : 0;
  const estStart = lagSamples > 0 ? absLag : 0;
  const len = Math.max(0, n - absLag);

  return {
    refAligned: {
      left: reference.left.subarray(refStart, refStart + len),
      right: reference.right.subarray(refStart, refStart + len),
      sampleRate: reference.sampleRate,
    },
    estAligned: {
      left: estimate.left.subarray(estStart, estStart + len),
      right: estimate.right.subarray(estStart, estStart + len),
      sampleRate: estimate.sampleRate,
    },
  };
}

/**
 * Scale-Invariant SDR (SI-SDR, Le Roux et al.):
 *   s_target = (<est, ref> / ||ref||^2) * ref
 *   e_noise  = est - s_target
 *   SI-SDR   = 10 * log10(||s_target||^2 / ||e_noise||^2)
 */
export function computeSiSdrDb(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData
): number | null {
  if (isBufferSilent(reference) || isBufferSilent(estimate)) return null;
  const ref = flattenStereo(reference);
  const est = flattenStereo(estimate);
  const refE = normSqVec(ref);
  if (refE <= EPS) return null;

  const alpha = dotVec(est, ref) / refE;
  let targetE = 0;
  let noiseE = 0;
  for (let i = 0; i < ref.length; i++) {
    const st = alpha * ref[i];
    const en = est[i] - st;
    targetE += st * st;
    noiseE += en * en;
  }
  return round1(powerRatioToDb(targetE, noiseE));
}

/** Raw (non-scale-invariant) waveform SDR/SNR in dB: 10*log10(||ref||^2 / ||est - ref||^2). */
export function computeSdrDb(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData
): number | null {
  if (isBufferSilent(reference)) return null;
  const ref = flattenStereo(reference);
  const est = flattenStereo(estimate);
  const refE = normSqVec(ref);
  if (refE <= EPS) return null;

  let errE = 0;
  for (let i = 0; i < ref.length; i++) {
    const d = est[i] - ref[i];
    errE += d * d;
  }
  return round1(powerRatioToDb(refE, errE));
}

/**
 * Gram-Schmidt orthonormalization producing a numerically stable basis for
 * `span{target, ...interferers}`. First vector (if non-zero) always spans `target`.
 */
function buildOrthonormalBasis(target: Float64Array, interferers: Float64Array[]): {
  targetUnit: Float64Array | null;
  interfBasis: Float64Array[];
} {
  const n = target.length;
  const tNorm = Math.sqrt(normSqVec(target));
  if (tNorm <= EPS) return { targetUnit: null, interfBasis: [] };

  const targetUnit = new Float64Array(n);
  const invT = 1 / tNorm;
  for (let i = 0; i < n; i++) targetUnit[i] = target[i] * invT;

  const basis: Float64Array[] = [targetUnit];
  const interfBasis: Float64Array[] = [];

  for (const vec of interferers) {
    const vNormOrig = Math.sqrt(normSqVec(vec));
    if (vNormOrig <= 1e-9) continue;

    const cand = new Float64Array(n);
    for (let i = 0; i < n; i++) cand[i] = vec[i];

    // Modified Gram-Schmidt twice for numerical stability
    for (let pass = 0; pass < 2; pass++) {
      for (const b of basis) {
        const proj = dotVec(cand, b);
        for (let i = 0; i < n; i++) cand[i] -= proj * b[i];
      }
    }

    const cNorm = Math.sqrt(normSqVec(cand));
    // Skip vectors that are virtually collinear with existing subspace
    if (cNorm > vNormOrig * 1e-5 && cNorm > 1e-9) {
      const invC = 1 / cNorm;
      for (let i = 0; i < n; i++) cand[i] *= invC;
      basis.push(cand);
      interfBasis.push(cand);
    }
  }

  return { targetUnit, interfBasis };
}

/**
 * Exact orthogonal BSSEval decomposition (Vincent et al.) using Gram-Schmidt subspace projection:
 *   est = s_target + e_interf + e_artif
 * Returns SI-SDR (scale-invariant), SIR, SAR, and Leakage Ratio (dB).
 */
export function computeBssDecomposition(
  targetRef: StereoAudioBufferData,
  estimate: StereoAudioBufferData,
  interfererRefs: StereoAudioBufferData[]
): {
  siSdrDb: number | null;
  sirDb: number | null;
  sarDb: number | null;
  leakageRatioDb: number | null;
} {
  if (isBufferSilent(targetRef) || isBufferSilent(estimate)) {
    return { siSdrDb: null, sirDb: null, sarDb: null, leakageRatioDb: null };
  }

  const target = flattenStereo(targetRef);
  const est = flattenStereo(estimate);
  const interfVecs = interfererRefs.map(flattenStereo);
  const estE = normSqVec(est);
  if (estE <= EPS) {
    return { siSdrDb: null, sirDb: null, sarDb: null, leakageRatioDb: null };
  }

  const { targetUnit, interfBasis } = buildOrthonormalBasis(target, interfVecs);
  if (!targetUnit) {
    return { siSdrDb: null, sirDb: null, sarDb: null, leakageRatioDb: null };
  }

  const cTarget = dotVec(est, targetUnit);
  const sTargetE = cTarget * cTarget;

  let eInterfE = 0;
  for (const b of interfBasis) {
    const c = dotVec(est, b);
    eInterfE += c * c;
  }

  const projAllE = sTargetE + eInterfE;
  const eArtifE = Math.max(0, estE - projAllE);
  const eTotalNoiseE = Math.max(0, estE - sTargetE);

  return {
    siSdrDb: round1(powerRatioToDb(sTargetE, eTotalNoiseE)),
    sirDb: interfBasis.length > 0 ? round1(powerRatioToDb(sTargetE, eInterfE)) : null,
    sarDb: round1(powerRatioToDb(projAllE, eArtifE)),
    leakageRatioDb: interfBasis.length > 0 ? round1(powerRatioToDb(eInterfE, estE)) : null,
  };
}

/**
 * Measures transient preservation by comparing positive RMS-envelope flux peaks
 * (5 ms window, 2.5 ms hop) of `estimate` against `reference` onsets.
 */
export function computeTransientPreservation(
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData
): TransientPreservationMetrics {
  const sr = reference.sampleRate;
  if (isBufferSilent(reference) || isBufferSilent(estimate) || sr < 1000) {
    return {
      valid: false,
      onsetCount: 0,
      matchedOnsetFraction: 0,
      medianAttackDeltaDb: 0,
      medianTimingDriftMs: 0,
      note: 'Silent buffer or invalid sample rate for transient measurement.',
    };
  }

  const ref = toMono(reference);
  const est = toMono(estimate);
  const n = Math.min(ref.length, est.length);
  const win = Math.max(16, Math.round(sr * 0.005));
  const hop = Math.max(8, Math.round(sr * 0.0025));
  const numFrames = Math.floor((n - win) / hop) + 1;
  if (numFrames < 6) {
    return {
      valid: false,
      onsetCount: 0,
      matchedOnsetFraction: 0,
      medianAttackDeltaDb: 0,
      medianTimingDriftMs: 0,
      note: 'Buffer too short for transient preservation analysis.',
    };
  }

  const refEnv = new Float64Array(numFrames);
  const estEnv = new Float64Array(numFrames);
  for (let t = 0; t < numFrames; t++) {
    const start = t * hop;
    let rs = 0;
    let es = 0;
    for (let i = 0; i < win; i++) {
      const rv = ref[start + i];
      const ev = est[start + i];
      rs += rv * rv;
      es += ev * ev;
    }
    refEnv[t] = Math.sqrt(rs / win);
    estEnv[t] = Math.sqrt(es / win);
  }

  const refFlux = new Float64Array(numFrames);
  let meanFlux = 0;
  let maxFlux = 0;
  for (let t = 1; t < numFrames; t++) {
    const d = refEnv[t] - refEnv[t - 1];
    const pos = d > 0 ? d : 0;
    refFlux[t] = pos;
    meanFlux += pos;
    if (pos > maxFlux) maxFlux = pos;
  }
  meanFlux /= numFrames;

  if (maxFlux <= 1e-4) {
    return {
      valid: false,
      onsetCount: 0,
      matchedOnsetFraction: 0,
      medianAttackDeltaDb: 0,
      medianTimingDriftMs: 0,
      note: 'No significant transients detected in reference stem.',
    };
  }

  const thresh = Math.max(meanFlux * 3.0, maxFlux * 0.25);
  const minGapFrames = Math.max(2, Math.round(0.08 * sr / hop));
  const onsetFrames: number[] = [];
  let last = -minGapFrames;
  for (let t = 1; t < numFrames - 1; t++) {
    if (
      refFlux[t] >= thresh &&
      refFlux[t] >= refFlux[t - 1] &&
      refFlux[t] >= refFlux[t + 1] &&
      t - last >= minGapFrames
    ) {
      onsetFrames.push(t);
      last = t;
    }
  }

  if (onsetFrames.length === 0) {
    return {
      valid: false,
      onsetCount: 0,
      matchedOnsetFraction: 0,
      medianAttackDeltaDb: 0,
      medianTimingDriftMs: 0,
      note: 'No distinct onset peaks exceeded adaptive threshold.',
    };
  }

  const searchRadiusFrames = Math.max(1, Math.round(0.025 * sr / hop)); // ±25 ms
  const attackDeltasDb: number[] = [];
  const driftsMs: number[] = [];
  let matched = 0;

  for (const f of onsetFrames) {
    const w0 = Math.max(0, f - 1);
    const w1 = Math.min(numFrames - 1, f + searchRadiusFrames);
    let refPeak = 0;
    let refPeakIdx = f;
    let estPeak = 0;
    let estPeakIdx = f;
    for (let k = w0; k <= w1; k++) {
      if (refEnv[k] > refPeak) {
        refPeak = refEnv[k];
        refPeakIdx = k;
      }
      if (estEnv[k] > estPeak) {
        estPeak = estEnv[k];
        estPeakIdx = k;
      }
    }
    const deltaDb = clamp(20 * Math.log10((estPeak + EPS) / (refPeak + EPS)), DB_FLOOR, DB_CEIL);
    attackDeltasDb.push(deltaDb);
    const driftMs = (Math.abs(estPeakIdx - refPeakIdx) * hop * 1000) / sr;
    driftsMs.push(driftMs);
    if (deltaDb >= -9.0 && driftMs <= 15.0) matched++;
  }

  const median = (arr: number[]) => {
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
  };

  return {
    valid: true,
    onsetCount: onsetFrames.length,
    matchedOnsetFraction: round3(matched / onsetFrames.length),
    medianAttackDeltaDb: round1(median(attackDeltasDb)),
    medianTimingDriftMs: round1(median(driftsMs)),
  };
}

/**
 * Strictly separates reconstruction accuracy from isolation quality:
 * - residualWithoutRDb compares sum(s1..s6) vs original x
 * - residualWithRDb compares sum(s1..s6) + r vs original x
 */
export function computeReconstructionMetrics(
  original: StereoAudioBufferData,
  stems: StereoAudioBufferData[],
  residual?: StereoAudioBufferData | null
): ReconstructionMetrics {
  const n = Math.min(
    original.left.length,
    original.right.length,
    ...stems.map((s) => Math.min(s.left.length, s.right.length)),
    ...(residual ? [Math.min(residual.left.length, residual.right.length)] : [])
  );

  let origE = 0;
  let sumStemsE = 0;
  let resE = 0;
  let errNoRE = 0;
  let errWithRE = 0;

  for (let i = 0; i < n; i++) {
    const ol = original.left[i];
    const or = original.right[i];
    origE += ol * ol + or * or;

    let sl = 0;
    let sr = 0;
    for (let s = 0; s < stems.length; s++) {
      sl += stems[s].left[i];
      sr += stems[s].right[i];
    }
    sumStemsE += sl * sl + sr * sr;

    const dl = ol - sl;
    const dr = or - sr;
    errNoRE += dl * dl + dr * dr;

    if (residual) {
      const rl = residual.left[i];
      const rr = residual.right[i];
      resE += rl * rl + rr * rr;
      const dlR = ol - (sl + rl);
      const drR = or - (sr + rr);
      errWithRE += dlR * dlR + drR * drR;
    }
  }

  const residualWithoutRDb = origE <= EPS ? DB_FLOOR : round1(powerRatioToDb(errNoRE, origE));
  const residualWithRDb = residual
    ? origE <= EPS
      ? DB_FLOOR
      : round1(powerRatioToDb(errWithRE, origE))
    : null;

  return {
    residualWithoutRDb,
    residualWithRDb,
    sumStemsEnergyRatio: origE <= EPS ? 0 : round3(sumStemsE / origE),
    residualEnergyRatio: residual && origE > EPS ? round3(resE / origE) : 0,
    isExactWithoutResidual: residualWithoutRDb < -80,
    isLosslessWithResidual: residualWithRDb === null ? null : residualWithRDb < -80,
  };
}

/**
 * Evaluates full isolation metrics for one stem against its ground-truth reference
 * and all other active reference stems (with optional integer lag alignment).
 */
export function evaluateStemIsolation(
  stemId: SeparatedStemId,
  reference: StereoAudioBufferData,
  estimate: StereoAudioBufferData,
  interfererRefs: StereoAudioBufferData[],
  options: { autoAlignLag?: boolean; maxLagSamples?: number } = {}
): StemIsolationMetrics {
  const refSilent = isBufferSilent(reference);
  const estSilent = isBufferSilent(estimate);

  if (refSilent || estSilent) {
    return {
      stemId,
      valid: false,
      referenceSilent: refSilent,
      estimateSilent: estSilent,
      alignedLagSamples: 0,
      siSdrDb: null,
      sdrDb: null,
      sirDb: null,
      sarDb: null,
      leakageRatioDb: null,
      stereoCorrelationError: null,
      referenceStereoCorrelation: computeStereoCorrelation(reference),
      estimateStereoCorrelation: computeStereoCorrelation(estimate),
      transientPreservation: {
        valid: false,
        onsetCount: 0,
        matchedOnsetFraction: 0,
        medianAttackDeltaDb: 0,
        medianTimingDriftMs: 0,
        note: refSilent ? 'Reference stem is silent.' : 'Estimated stem is silent.',
      },
      invalidReason: refSilent
        ? 'Reference stem is silent; isolation ratio is undefined.'
        : 'Estimated stem is silent; target energy was completely dropped.',
    };
  }

  let lag = 0;
  let refUse = reference;
  let estUse = estimate;
  let interfUse = interfererRefs;

  if (options.autoAlignLag) {
    const lagResult = findBestLagSamples(reference, estimate, options.maxLagSamples ?? 512);
    lag = lagResult.lagSamples;
    if (lag !== 0) {
      const aligned = alignStereoBuffersByLag(reference, estimate, lag);
      refUse = aligned.refAligned;
      estUse = aligned.estAligned;
      interfUse = interfererRefs.map((ir) => alignStereoBuffersByLag(ir, estimate, lag).refAligned);
    }
  }

  const sdrDb = computeSdrDb(refUse, estUse);
  const bss = computeBssDecomposition(refUse, estUse, interfUse);
  const corr = computeStereoCorrelationError(refUse, estUse);
  const transients = computeTransientPreservation(refUse, estUse);

  return {
    stemId,
    valid: true,
    referenceSilent: false,
    estimateSilent: false,
    alignedLagSamples: lag,
    siSdrDb: bss.siSdrDb,
    sdrDb,
    sirDb: bss.sirDb,
    sarDb: bss.sarDb,
    leakageRatioDb: bss.leakageRatioDb,
    stereoCorrelationError: corr.error,
    referenceStereoCorrelation: corr.referenceCorrelation,
    estimateStereoCorrelation: corr.estimateCorrelation,
    transientPreservation: transients,
  };
}

/**
 * Builds a ground-truth 6x6 leakage matrix [estimateRow][sourceCol]:
 * Entry (i, j) = energy of reference stem j projected onto estimated stem i, divided by ||est_i||^2.
 */
export function computeLeakageMatrix6x6FromReferences(
  estimates: Record<SeparatedStemId, StereoAudioBufferData>,
  references: Record<SeparatedStemId, StereoAudioBufferData>
): LeakageMatrix6x6 {
  const flatRef = {} as Record<SeparatedStemId, Float64Array>;
  const refNormSq = {} as Record<SeparatedStemId, number>;
  for (const id of TARGET_STEM_IDS) {
    flatRef[id] = flattenStereo(references[id]);
    refNormSq[id] = normSqVec(flatRef[id]);
  }

  const db: number[][] = [];
  const linearRatio: number[][] = [];
  const valid: boolean[][] = [];

  for (const estId of TARGET_STEM_IDS) {
    const estVec = flattenStereo(estimates[estId]);
    const estE = normSqVec(estVec);
    const dbRow: number[] = [];
    const ratioRow: number[] = [];
    const validRow: boolean[] = [];

    for (const refId of TARGET_STEM_IDS) {
      const rE = refNormSq[refId];
      if (estE <= EPS || rE <= EPS) {
        dbRow.push(DB_FLOOR);
        ratioRow.push(0);
        validRow.push(false);
      } else {
        const dot = dotVec(estVec, flatRef[refId]);
        const projE = (dot * dot) / rE;
        const ratio = clamp(projE / estE, 0, 1);
        dbRow.push(round1(powerRatioToDb(projE, estE)));
        ratioRow.push(round3(ratio));
        validRow.push(true);
      }
    }

    db.push(dbRow);
    linearRatio.push(ratioRow);
    valid.push(validRow);
  }

  return {
    mode: 'reference-based',
    stemOrder: TARGET_STEM_IDS,
    db,
    linearRatio,
    valid,
    note: 'Reference-based 6x6 projection leakage matrix [estimateRow][sourceCol]. Diagonal = target capture; off-diagonal = cross-stem bleed (lower dB is better).',
  };
}

/**
 * Reference-free 6x6 envelope-overlap proxy for real mixed tracks without ground-truth stems.
 * Explicitly marked `mode: 'proxy-envelope'` so it is never confused with true reference SIR/leakage.
 */
export function computeLeakageProxyMatrix6x6(
  estimates: Record<SeparatedStemId, StereoAudioBufferData>,
  envelopeBuckets = 240
): LeakageMatrix6x6 {
  const envelopes: number[][] = [];
  const norms: number[] = [];

  for (const id of TARGET_STEM_IDS) {
    const buf = estimates[id];
    const n = Math.min(buf.left.length, buf.right.length);
    const buckets = Math.max(1, Math.min(envelopeBuckets, n));
    const step = Math.max(1, Math.floor(n / buckets));
    const env = new Array<number>(buckets).fill(0);
    let sq = 0;

    for (let b = 0; b < buckets; b++) {
      const s = b * step;
      const e = b === buckets - 1 ? n : Math.min(n, s + step);
      let sum = 0;
      for (let i = s; i < e; i++) {
        sum += buf.left[i] * buf.left[i] + buf.right[i] * buf.right[i];
      }
      const v = Math.sqrt(sum / Math.max(1, 2 * (e - s)));
      env[b] = v;
      sq += v * v;
    }

    envelopes.push(env);
    norms.push(Math.sqrt(sq));
  }

  const db: number[][] = [];
  const linearRatio: number[][] = [];
  const valid: boolean[][] = [];

  for (let i = 0; i < TARGET_STEM_IDS.length; i++) {
    const dbRow: number[] = [];
    const ratioRow: number[] = [];
    const validRow: boolean[] = [];

    for (let j = 0; j < TARGET_STEM_IDS.length; j++) {
      if (norms[i] <= EPS || norms[j] <= EPS) {
        dbRow.push(DB_FLOOR);
        ratioRow.push(0);
        validRow.push(false);
        continue;
      }
      let dot = 0;
      const len = Math.min(envelopes[i].length, envelopes[j].length);
      for (let k = 0; k < len; k++) dot += envelopes[i][k] * envelopes[j][k];
      const cosine = clamp(dot / (norms[i] * norms[j]), 0, 1);
      dbRow.push(round1(powerRatioToDb(cosine * cosine, 1)));
      ratioRow.push(round3(cosine));
      validRow.push(true);
    }

    db.push(dbRow);
    linearRatio.push(ratioRow);
    valid.push(validRow);
  }

  return {
    mode: 'proxy-envelope',
    stemOrder: TARGET_STEM_IDS,
    db,
    linearRatio,
    valid,
    note: 'Reference-free RMS envelope cosine similarity proxy (NOT true SIR/leakage). Use reference stems to measure actual instrument bleed.',
  };
}
