import type {
  ArrangementFeatureFrame,
  AudioFileInfo,
  BpmCandidate,
  DetectedOnsetEvent,
  KeyEstimate,
  LowFreqBarAnalysis,
  OnsetCandidateClass,
  SpectralAnalysisMeta,
  SpectralBand,
  TempoAnalysisResult,
} from '../types/analysis';
import { detectArrangementSections } from './arrangementDetector';
import { runPhase2MusicalAnalysis } from './musicalAnalyzer';

// ============================================================================
// Pure Radix-2 FFT (zero external deps, works in Node tests & Browser)
// ============================================================================

export function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + len / 2] * wRe - im[i + j + len / 2] * wIm;
        const vIm = re[i + j + len / 2] * wIm + im[i + j + len / 2] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

// ============================================================================
// ITU-R BS.1770-4 K-Weighting Filter & Gated Integrated LUFS / LRA
// ============================================================================

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * Computes exact ITU-R BS.1770-4 K-weighting Stage 1 (pre-filter high-shelf)
 * and Stage 2 (RLB high-pass) biquad coefficients for arbitrary sample rates
 * using the bilinear transform (matches BS.1770-4 Table 1 at 48 kHz).
 */
export function computeKWeightingCoeffs(sampleRate: number): {
  stage1: BiquadCoeffs;
  stage2: BiquadCoeffs;
} {
  // Stage 1: High-shelf (+3.999843853973347 dB, fc = 1681.974450955533 Hz, Q = 0.7071752369554196)
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0_1 = 1 + K / Q + K * K;
  const stage1: BiquadCoeffs = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0_1,
    b1: (2 * (K * K - Vh)) / a0_1,
    b2: (Vh - (Vb * K) / Q + K * K) / a0_1,
    a1: (2 * (K * K - 1)) / a0_1,
    a2: (1 - K / Q + K * K) / a0_1,
  };

  // Stage 2: Revised Low-frequency B-weighting (RLB) high-pass (fc = 38.13547087602444 Hz, Q = 0.5003270373238773)
  const f0_2 = 38.13547087602444;
  const Q_2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0_2) / sampleRate);
  const a0_2 = 1 + K2 / Q_2 + K2 * K2;
  const stage2: BiquadCoeffs = {
    b0: 1 / a0_2,
    b1: -2 / a0_2,
    b2: 1 / a0_2,
    a1: (2 * (K2 * K2 - 1)) / a0_2,
    a2: (1 - K2 / Q_2 + K2 * K2) / a0_2,
  };

  return { stage1, stage2 };
}

export interface ItuLoudnessMeasurement {
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  method: string;
}

/**
 * Full-length ITU-R BS.1770-4 gated Integrated Loudness (LUFS) & EBU R128 LRA.
 * Uses streaming chunked biquad filtering so full 5+ minute stereo tracks run in O(1) memory.
 */
export function measureItuBs1770Loudness(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean
): ItuLoudnessMeasurement {
  const length = chL.length;
  const durationSec = length / sampleRate;
  if (durationSec < 0.4 || sampleRate < 8000) {
    return {
      integratedLufs: null,
      loudnessRangeLu: null,
      method: 'Not Measured (duration < 400 ms)',
    };
  }

  const { stage1, stage2 } = computeKWeightingCoeffs(sampleRate);
  const stepSamples = Math.max(1, Math.round(sampleRate * 0.1)); // 100 ms sub-blocks (75% overlap for 400 ms)
  const totalSubBlocks = Math.floor(length / stepSamples);
  if (totalSubBlocks < 4) {
    return {
      integratedLufs: null,
      loudnessRangeLu: null,
      method: 'Not Measured (insufficient blocks)',
    };
  }

  // Per-100ms mean-square K-weighted energy (sum of L and R for stereo, or L only for mono)
  const subBlockEnergy = new Float64Array(totalSubBlocks);

  // Biquad states for L and R
  let l1x1 = 0, l1x2 = 0, l1y1 = 0, l1y2 = 0;
  let l2x1 = 0, l2x2 = 0, l2y1 = 0, l2y2 = 0;
  let r1x1 = 0, r1x2 = 0, r1y1 = 0, r1y2 = 0;
  let r2x1 = 0, r2x2 = 0, r2y1 = 0, r2y2 = 0;

  for (let blk = 0; blk < totalSubBlocks; blk++) {
    const start = blk * stepSamples;
    const end = start + stepSamples;
    let sumSq = 0;

    for (let i = start; i < end; i++) {
      const rawL = chL[i];
      const xl = Number.isFinite(rawL) ? rawL : 0;
      const yl1 =
        stage1.b0 * xl + stage1.b1 * l1x1 + stage1.b2 * l1x2 - stage1.a1 * l1y1 - stage1.a2 * l1y2;
      l1x2 = l1x1; l1x1 = xl; l1y2 = l1y1; l1y1 = yl1;

      const yl2 =
        stage2.b0 * yl1 + stage2.b1 * l2x1 + stage2.b2 * l2x2 - stage2.a1 * l2y1 - stage2.a2 * l2y2;
      l2x2 = l2x1; l2x1 = yl1; l2y2 = l2y1; l2y1 = yl2;

      sumSq += yl2 * yl2;

      if (isStereo) {
        const rawR = chR[i];
        const xr = Number.isFinite(rawR) ? rawR : 0;
        const yr1 =
          stage1.b0 * xr + stage1.b1 * r1x1 + stage1.b2 * r1x2 - stage1.a1 * r1y1 - stage1.a2 * r1y2;
        r1x2 = r1x1; r1x1 = xr; r1y2 = r1y1; r1y1 = yr1;

        const yr2 =
          stage2.b0 * yr1 + stage2.b1 * r2x1 + stage2.b2 * r2x2 - stage2.a1 * r2y1 - stage2.a2 * r2y2;
        r2x2 = r2x1; r2x1 = yr1; r2y2 = r2y1; r2y1 = yr2;

        sumSq += yr2 * yr2;
      }
    }

    subBlockEnergy[blk] = sumSq / stepSamples;
  }

  // 400 ms overlapping blocks (4 consecutive 100 ms sub-blocks)
  const blockCount = totalSubBlocks - 3;
  const blockMeanSq = new Float64Array(blockCount);
  const blockLufs = new Float64Array(blockCount);

  // Absolute gate (-70 LKFS)
  let absSum = 0;
  let absCount = 0;
  for (let j = 0; j < blockCount; j++) {
    const z =
      (subBlockEnergy[j] +
        subBlockEnergy[j + 1] +
        subBlockEnergy[j + 2] +
        subBlockEnergy[j + 3]) *
      0.25;
    blockMeanSq[j] = z;
    const l = -0.691 + 10 * Math.log10(z + 1e-18);
    blockLufs[j] = l;
    if (l > -70.0) {
      absSum += z;
      absCount++;
    }
  }

  if (absCount === 0) {
    return {
      integratedLufs: null,
      loudnessRangeLu: null,
      method: 'Not Measured (signal below -70 LUFS gate)',
    };
  }

  const gammaA = -0.691 + 10 * Math.log10(absSum / absCount);
  const relThreshold = gammaA - 10.0;

  let relSum = 0;
  let relCount = 0;
  for (let j = 0; j < blockCount; j++) {
    if (blockLufs[j] > -70.0 && blockLufs[j] > relThreshold) {
      relSum += blockMeanSq[j];
      relCount++;
    }
  }

  const integratedLufs =
    relCount > 0
      ? Number((-0.691 + 10 * Math.log10(relSum / relCount)).toFixed(1))
      : null;

  // EBU R128 Loudness Range (3-second short-term blocks = 30 sub-blocks)
  let loudnessRangeLu: number | null = null;
  if (totalSubBlocks >= 35) {
    const stCount = totalSubBlocks - 29;
    const stEnergy = new Float64Array(stCount);
    const stLufs = new Float64Array(stCount);
    let winSum = 0;
    for (let k = 0; k < 30; k++) winSum += subBlockEnergy[k];

    let stAbsSum = 0;
    let stAbsCount = 0;
    for (let j = 0; j < stCount; j++) {
      if (j > 0) {
        winSum += subBlockEnergy[j + 29] - subBlockEnergy[j - 1];
      }
      const z = winSum / 30;
      stEnergy[j] = z;
      const l = -0.691 + 10 * Math.log10(z + 1e-18);
      stLufs[j] = l;
      if (l > -70.0) {
        stAbsSum += z;
        stAbsCount++;
      }
    }

    if (stAbsCount >= 4) {
      const stGamma = -0.691 + 10 * Math.log10(stAbsSum / stAbsCount);
      const stRelThresh = stGamma - 20.0;
      const gated: number[] = [];
      for (let j = 0; j < stCount; j++) {
        if (stLufs[j] > -70.0 && stLufs[j] > stRelThresh) {
          gated.push(stLufs[j]);
        }
      }
      if (gated.length >= 4) {
        gated.sort((a, b) => a - b);
        const p10 = gated[Math.floor(gated.length * 0.1)];
        const p95 = gated[Math.min(gated.length - 1, Math.floor(gated.length * 0.95))];
        loudnessRangeLu = Number(Math.max(0, p95 - p10).toFixed(1));
      }
    }
  }

  return {
    integratedLufs,
    loudnessRangeLu,
    method: 'ITU-R BS.1770-4 K-weighted gated (400 ms blocks)',
  };
}

// ============================================================================
// Sample Peak dBFS vs. 4x Oversampled True Peak dBTP (Catmull-Rom Cubic)
// ============================================================================

export function measurePeaksAndRms(
  chL: Float32Array,
  chR: Float32Array,
  isStereo: boolean
): {
  samplePeakDbfs: number;
  truePeakDbtp: number;
  rmsDbfs: number;
  stereoCorrelation: number;
} {
  const n = chL.length;
  let samplePeak = 0;
  let truePeak = 0;
  let sumL2 = 0;
  let sumR2 = 0;
  let sumLR = 0;

  // Evaluate 4x cubic interpolation only around samples near peak or >= 0.72 * running peak for fast full-file pass
  for (let i = 0; i < n; i++) {
    const rawL = chL[i];
    const l = Number.isFinite(rawL) ? rawL : 0;
    const rawR = isStereo ? chR[i] : l;
    const r = Number.isFinite(rawR) ? rawR : 0;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > samplePeak) samplePeak = al;
    if (ar > samplePeak) samplePeak = ar;
    sumL2 += l * l;
    sumR2 += r * r;
    sumLR += l * r;
  }

  truePeak = samplePeak;
  const checkThreshold = samplePeak * 0.72;
  const safeAt = (arr: Float32Array, idx: number): number => {
    const v = arr[idx];
    return Number.isFinite(v) ? v : 0;
  };
  const interpMax = (arr: Float32Array, idx: number): number => {
    if (idx < 1 || idx + 2 >= arr.length) return Math.abs(safeAt(arr, idx));
    const y0 = safeAt(arr, idx - 1);
    const y1 = safeAt(arr, idx);
    const y2 = safeAt(arr, idx + 1);
    const y3 = safeAt(arr, idx + 2);
    let localMax = Math.max(Math.abs(y1), Math.abs(y2));
    for (const t of [0.25, 0.5, 0.75]) {
      const t2 = t * t;
      const t3 = t2 * t;
      const val =
        0.5 *
        (2 * y1 +
          (-y0 + y2) * t +
          (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
          (-y0 + 3 * y1 - 3 * y2 + y3) * t3);
      const av = Math.abs(val);
      if (av > localMax) localMax = av;
    }
    return localMax;
  };

  if (samplePeak > 1e-6) {
    for (let i = 1; i < n - 2; i++) {
      if (Math.abs(safeAt(chL, i)) >= checkThreshold) {
        const tp = interpMax(chL, i);
        if (tp > truePeak) truePeak = tp;
      }
      if (isStereo && Math.abs(safeAt(chR, i)) >= checkThreshold) {
        const tp = interpMax(chR, i);
        if (tp > truePeak) truePeak = tp;
      }
    }
  }

  const rms = Math.sqrt((sumL2 + sumR2) / (2 * Math.max(1, n)));
  return {
    samplePeakDbfs: Number((20 * Math.log10(samplePeak + 1e-12)).toFixed(2)),
    truePeakDbtp: Number((20 * Math.log10(truePeak + 1e-12)).toFixed(2)),
    rmsDbfs: Number((20 * Math.log10(rms + 1e-12)).toFixed(2)),
    stereoCorrelation: Number(
      (sumLR / (Math.sqrt(sumL2 * sumR2) + 1e-12)).toFixed(2)
    ),
  };
}

// ============================================================================
// Multi-Resolution Mid/Side Spectral Analysis & Chroma Key Estimation
// ============================================================================

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// Krumhansl-Schmuckler profiles
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];

function runWindowedPsd(
  chL: Float32Array,
  chR: Float32Array,
  isStereo: boolean,
  fftSize: number,
  maxFrames: number
): { psdM: Float64Array; psdS: Float64Array; framesUsed: number } {
  const length = chL.length;
  const psdM = new Float64Array(fftSize / 2);
  const psdS = new Float64Array(fftSize / 2);
  if (length < fftSize) {
    return { psdM, psdS, framesUsed: 0 };
  }

  const reM = new Float64Array(fftSize);
  const imM = new Float64Array(fftSize);
  const reS = new Float64Array(fftSize);
  const imS = new Float64Array(fftSize);
  const hann = new Float64Array(fftSize);
  let winNorm = 0;
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    winNorm += hann[i] * hann[i];
  }

  const usable = length - fftSize;
  const framesUsed = Math.min(maxFrames, Math.max(1, Math.floor(length / fftSize)));

  for (let f = 0; f < framesUsed; f++) {
    const pos =
      framesUsed === 1 ? 0 : Math.floor((f / (framesUsed - 1)) * usable);
    for (let i = 0; i < fftSize; i++) {
      const rawL = chL[pos + i];
      const l = Number.isFinite(rawL) ? rawL : 0;
      const rawR = isStereo ? chR[pos + i] : l;
      const r = Number.isFinite(rawR) ? rawR : 0;
      reM[i] = 0.5 * (l + r) * hann[i];
      imM[i] = 0;
      reS[i] = 0.5 * (l - r) * hann[i];
      imS[i] = 0;
    }
    fftRadix2(reM, imM);
    fftRadix2(reS, imS);
    const scale = 1 / (fftSize * winNorm * framesUsed);
    for (let k = 0; k < fftSize / 2; k++) {
      psdM[k] += (reM[k] * reM[k] + imM[k] * imM[k]) * scale;
      psdS[k] += (reS[k] * reS[k] + imS[k] * imS[k]) * scale;
    }
  }

  return { psdM, psdS, framesUsed };
}

export function analyzeMultiResolutionSpectrum(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean
): {
  spectralBands: SpectralBand[];
  spectralMeta: SpectralAnalysisMeta;
  keyEstimate: KeyEstimate;
} {
  // Long window (16384) for low-frequency resolution (~2.93 Hz @ 48 kHz)
  const lowFftSize = chL.length >= 16384 ? 16384 : chL.length >= 4096 ? 4096 : 1024;
  // Short window (2048) for transient/upper-band resolution (~23.4 Hz @ 48 kHz)
  const highFftSize = chL.length >= 2048 ? 2048 : 1024;

  const lowRes = runWindowedPsd(chL, chR, isStereo, lowFftSize, 40);
  const highRes = runWindowedPsd(chL, chR, isStereo, highFftSize, 64);

  const dfLow = sampleRate / lowFftSize;
  const dfHigh = sampleRate / highFftSize;

  const bandDefs = [
    { id: 'sub', label: 'Subbass', rangeHz: '20 – 60 Hz', f0: 20, f1: 60, useLow: true },
    { id: 'bass', label: 'Bass', rangeHz: '60 – 150 Hz', f0: 60, f1: 150, useLow: true },
    { id: 'low-mids', label: 'Low-Mids', rangeHz: '150 – 400 Hz', f0: 150, f1: 400, useLow: true },
    { id: 'mids', label: 'Mids', rangeHz: '400 Hz – 2 kHz', f0: 400, f1: 2000, useLow: false },
    { id: 'high-mids', label: 'High-Mids', rangeHz: '2 – 6 kHz', f0: 2000, f1: 6000, useLow: false },
    { id: 'highs', label: 'Highs', rangeHz: '6 – 20 kHz', f0: 6000, f1: 20000, useLow: false },
  ];

  const spectralBands: SpectralBand[] = bandDefs.map((b) => {
    const psdM = b.useLow ? lowRes.psdM : highRes.psdM;
    const psdS = b.useLow ? lowRes.psdS : highRes.psdS;
    const df = b.useLow ? dfLow : dfHigh;
    const nHalf = psdM.length;
    const k0 = Math.max(1, Math.floor(b.f0 / df));
    const k1 = Math.min(nHalf - 1, Math.ceil(b.f1 / df));

    let eM = 0;
    let eS = 0;
    for (let k = k0; k <= k1; k++) {
      eM += 2 * psdM[k];
      eS += 2 * psdS[k];
    }
    const midDb = Number((10 * Math.log10(eM + 1e-12)).toFixed(1));
    const sideDb = Number((10 * Math.log10(eS + 1e-12)).toFixed(1));
    const smRatioDb = Number((10 * Math.log10((eS + 1e-12) / (eM + 1e-12))).toFixed(1));

    return {
      id: b.id,
      label: b.label,
      rangeHz: b.rangeHz,
      midDb,
      sideDb,
      smRatioDb,
      fftWindowSize: b.useLow ? lowFftSize : highFftSize,
      freqResolutionHz: Number(df.toFixed(2)),
      provenance: 'Measured DSP',
      note:
        smRatioDb < -10
          ? 'Tightly mono-centered band'
          : smRatioDb > -3
            ? 'Wide stereo presence'
            : 'Balanced Mid/Side spread',
    };
  });

  // Chroma-based key estimation from long-window PSD (55 Hz – 2200 Hz)
  const chroma = new Float64Array(12);
  for (let k = 1; k < lowRes.psdM.length; k++) {
    const freq = k * dfLow;
    if (freq < 55 || freq > 2200) continue;
    const mag = Math.sqrt(lowRes.psdM[k]);
    const midi = 69 + 12 * Math.log2(freq / 440);
    const pc = ((Math.round(midi) % 12) + 12) % 12;
    chroma[pc] += mag;
  }

  const correlateProfile = (profile: number[], rootIdx: number): number => {
    let meanC = 0;
    let meanP = 0;
    for (let i = 0; i < 12; i++) {
      meanC += chroma[(rootIdx + i) % 12];
      meanP += profile[i];
    }
    meanC /= 12;
    meanP /= 12;
    let num = 0;
    let denC = 0;
    let denP = 0;
    for (let i = 0; i < 12; i++) {
      const dc = chroma[(rootIdx + i) % 12] - meanC;
      const dp = profile[i] - meanP;
      num += dc * dp;
      denC += dc * dc;
      denP += dp * dp;
    }
    return num / (Math.sqrt(denC * denP) + 1e-12);
  };

  let bestRoot = 'B';
  let bestScale: KeyEstimate['scale'] = 'Minor';
  let bestCorr = -2;
  let secondCorr = -2;

  for (let r = 0; r < 12; r++) {
    const minC = correlateProfile(MINOR_PROFILE, r);
    const majC = correlateProfile(MAJOR_PROFILE, r);
    for (const cand of [
      { corr: minC, scale: 'Minor' as const },
      { corr: majC, scale: 'Major' as const },
    ]) {
      if (cand.corr > bestCorr) {
        secondCorr = bestCorr;
        bestCorr = cand.corr;
        bestRoot = NOTE_NAMES[r];
        bestScale = cand.scale;
      } else if (cand.corr > secondCorr) {
        secondCorr = cand.corr;
      }
    }
  }

  const chromaSum = chroma.reduce((a, b) => a + b, 0);
  const hasTonalEvidence =
    lowRes.framesUsed > 0 &&
    Number.isFinite(chromaSum) &&
    chromaSum > 1e-6;

  const keyEstimate: KeyEstimate = hasTonalEvidence
    ? {
        root: bestRoot,
        scale: bestScale,
        confidence: Number(
          Math.max(0.15, Math.min(0.92, (bestCorr + 0.1) * 0.6 + Math.max(0, bestCorr - secondCorr) * 1.4)).toFixed(2)
        ),
        method: `Chroma correlation (${lowFftSize}-pt FFT, 55–2200 Hz)`,
        provenance: 'Estimated',
      }
    : {
        root: '—',
        scale: 'Unknown',
        confidence: 0,
        method: `Chroma correlation unavailable (no usable energy in 55–2200 Hz; ${lowFftSize}-pt FFT)`,
        provenance: 'Not Measured',
      };

  return {
    spectralBands,
    spectralMeta: {
      lowBandFftSize: lowFftSize,
      lowBandResolutionHz: Number(dfLow.toFixed(2)),
      highBandFftSize: highFftSize,
      highBandResolutionHz: Number(dfHigh.toFixed(2)),
      framesAnalyzed: lowRes.framesUsed + highRes.framesUsed,
      methodLabel: `Multi-res Hann FFT (${lowFftSize}pt low @ ${dfLow.toFixed(2)} Hz / ${highFftSize}pt high @ ${dfHigh.toFixed(1)} Hz)`,
      provenance: 'Measured DSP',
    },
    keyEstimate,
  };
}

// ============================================================================
// Full-Length Multi-Band Spectral Flux, Onsets, Fractional BPM & Feature Frames
// ============================================================================

export function analyzeFullLengthRhythmAndFeatures(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean
): {
  tempoAnalysis: TempoAnalysisResult;
  detectedOnsets: DetectedOnsetEvent[];
  featureFrames: ArrangementFeatureFrame[];
  waveformPeaks: number[];
} {
  const length = chL.length;
  const durationSec = length / sampleRate;

  // 1) Full-recording waveform peaks (240 buckets across complete track)
  const bucketCount = 240;
  const samplesPerBucket = Math.max(1, Math.floor(length / bucketCount));
  const rawPeaks: number[] = [];
  let maxBucket = 1e-6;
  for (let b = 0; b < bucketCount; b++) {
    const start = b * samplesPerBucket;
    const end = Math.min(length, start + samplesPerBucket);
    let sum = 0;
    const stride = Math.max(1, Math.floor((end - start) / 256));
    let n = 0;
    for (let i = start; i < end; i += stride) {
      const rawL = chL[i];
      const l = Number.isFinite(rawL) ? rawL : 0;
      if (isStereo) {
        const rawR = chR[i];
        const r = Number.isFinite(rawR) ? rawR : 0;
        sum += 0.5 * (l * l + r * r);
      } else {
        sum += l * l;
      }
      n++;
    }
    const val = Math.sqrt(sum / Math.max(1, n));
    if (val > maxBucket) maxBucket = val;
    rawPeaks.push(val);
  }
  const waveformPeaks = rawPeaks.map((v) => Number(Math.min(1, v / maxBucket).toFixed(3)));

  // 2) Full-length STFT multi-band spectral flux (NO 180-second limit!)
  // Keep consistent ~94 Hz/bin resolution at 44.1/48 kHz (512 pt) and 88.2/96+ kHz (1024 pt)
  const fftN = sampleRate >= 80000 ? 1024 : 512;
  const hop = Math.max(256, Math.round(sampleRate * 0.01)); // ~10 ms hop
  const totalFrames = Math.max(1, Math.floor((length - fftN) / hop));
  const frameDurationSec = hop / sampleRate;
  const df = sampleRate / fftN;

  const hann = new Float64Array(fftN);
  for (let i = 0; i < fftN; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftN));
  }

  const re = new Float64Array(fftN);
  const im = new Float64Array(fftN);
  const prevMag = new Float64Array(fftN / 2);

  // Band bin ranges
  const bSubEnd = Math.min(fftN / 2 - 1, Math.max(2, Math.ceil(150 / df)));
  const bLowMidEnd = Math.min(fftN / 2 - 1, Math.max(bSubEnd + 1, Math.ceil(800 / df)));
  const bMidEnd = Math.min(fftN / 2 - 1, Math.max(bLowMidEnd + 1, Math.ceil(4000 / df)));
  const bHighEnd = Math.min(fftN / 2 - 1, Math.max(bMidEnd + 1, Math.ceil(16000 / df)));

  const fluxSub = new Float32Array(totalFrames);
  const fluxLowMid = new Float32Array(totalFrames);
  const fluxMid = new Float32Array(totalFrames);
  const fluxHigh = new Float32Array(totalFrames);
  const fluxTotal = new Float32Array(totalFrames);

  // 1-second feature accumulators across ENTIRE recording
  const totalSeconds = Math.max(1, Math.ceil(durationSec));
  const secRmsSum = new Float64Array(totalSeconds);
  const secLowSum = new Float64Array(totalSeconds);
  const secMidSum = new Float64Array(totalSeconds);
  const secHighSum = new Float64Array(totalSeconds);
  const secFluxSum = new Float64Array(totalSeconds);
  const secFrameCount = new Uint32Array(totalSeconds);
  const secOnsetCount = new Uint32Array(totalSeconds);

  for (let f = 0; f < totalFrames; f++) {
    const start = f * hop;
    let frameRmsSq = 0;
    let midSq = 0;
    let sideSq = 0;
    if (isStereo) {
      for (let i = 0; i < fftN; i++) {
        const rawL = chL[start + i];
        const rawR = chR[start + i];
        const l = Number.isFinite(rawL) ? rawL : 0;
        const r = Number.isFinite(rawR) ? rawR : 0;
        const m = 0.5 * (l + r);
        const s = 0.5 * (l - r);
        midSq += m * m;
        sideSq += s * s;
      }
    }
    const useSide = isStereo && sideSq > midSq * 4;
    for (let i = 0; i < fftN; i++) {
      const rawL = chL[start + i];
      const l = Number.isFinite(rawL) ? rawL : 0;
      let sample = l;
      if (isStereo) {
        const rawR = chR[start + i];
        const r = Number.isFinite(rawR) ? rawR : 0;
        sample = useSide ? 0.5 * (l - r) : 0.5 * (l + r);
      }
      frameRmsSq += sample * sample;
      re[i] = sample * hann[i];
      im[i] = 0;
    }
    fftRadix2(re, im);

    let fSub = 0;
    let fLowMid = 0;
    let fMid = 0;
    let fHigh = 0;
    let eLow = 0;
    let eMid = 0;
    let eHigh = 0;

    for (let k = 1; k <= bHighEnd; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      // Log compression stabilizes loud drops vs quiet breaks
      const logMag = Math.log1p(12 * mag);
      const diff = f > 0 ? Math.max(0, logMag - prevMag[k]) : 0;
      prevMag[k] = logMag;

      if (k <= bSubEnd) {
        fSub += diff;
        eLow += mag;
      } else if (k <= bLowMidEnd) {
        fLowMid += diff;
        eMid += mag;
      } else if (k <= bMidEnd) {
        fMid += diff;
        eMid += mag;
      } else {
        fHigh += diff;
        eHigh += mag;
      }
    }

    fluxSub[f] = fSub;
    fluxLowMid[f] = fLowMid;
    fluxMid[f] = fMid;
    fluxHigh[f] = fHigh;
    // Weighted onset strength emphasizing low-end kick pulse + broadband transients
    fluxTotal[f] = fSub * 1.8 + fLowMid * 1.0 + fMid * 0.7 + fHigh * 0.45;

    const secIdx = Math.min(totalSeconds - 1, Math.floor((f * frameDurationSec)));
    secRmsSum[secIdx] += Math.sqrt(frameRmsSq / fftN);
    secLowSum[secIdx] += eLow;
    secMidSum[secIdx] += eMid;
    secHighSum[secIdx] += eHigh;
    secFluxSum[secIdx] += fluxTotal[f];
    secFrameCount[secIdx]++;
  }

  // 3) Multi-band adaptive threshold peak-picking with refractory period (preserving unquantized timestamps!)
  const detectedOnsets: DetectedOnsetEvent[] = [];

  const pickBandOnsets = (
    flux: Float32Array,
    band: DetectedOnsetEvent['band'],
    candidateClass: OnsetCandidateClass,
    refractorySec: number,
    thresholdK: number,
    minAbsFloorRatio: number
  ) => {
    const winRadius = Math.max(8, Math.round(0.4 / frameDurationSec)); // +/- 400 ms local adaptive window
    let globalSum = 0;
    let globalMax = 1e-6;
    for (let i = 0; i < flux.length; i++) {
      globalSum += flux[i];
      if (flux[i] > globalMax) globalMax = flux[i];
    }
    const globalMean = globalSum / Math.max(1, flux.length);
    const absFloor = globalMean * minAbsFloorRatio;

    // Prefix sums for O(N) adaptive mean and std
    const pref = new Float64Array(flux.length + 1);
    const pref2 = new Float64Array(flux.length + 1);
    for (let i = 0; i < flux.length; i++) {
      pref[i + 1] = pref[i] + flux[i];
      pref2[i + 1] = pref2[i] + flux[i] * flux[i];
    }

    let lastTime = -refractorySec;
    for (let i = 2; i < flux.length - 2; i++) {
      const val = flux[i];
      if (val < absFloor) continue;
      if (val < flux[i - 1] || val < flux[i + 1]) continue;

      const lo = Math.max(0, i - winRadius);
      const hi = Math.min(flux.length, i + winRadius + 1);
      const cnt = hi - lo;
      const localMean = (pref[hi] - pref[lo]) / cnt;
      const localVar = Math.max(0, (pref2[hi] - pref2[lo]) / cnt - localMean * localMean);
      const localStd = Math.sqrt(localVar);
      const adaptiveThresh = localMean + thresholdK * localStd;

      if (val > adaptiveThresh) {
        // Parabolic sub-frame timestamp refinement
        const y0 = flux[i - 1];
        const y1 = val;
        const y2 = flux[i + 1];
        const denom = y0 - 2 * y1 + y2;
        const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
        const timeSec = Number(Math.max(0, (i + delta) * frameDurationSec).toFixed(4));

        if (timeSec - lastTime >= refractorySec) {
          lastTime = timeSec;
          const strength = Number(Math.min(1, val / globalMax).toFixed(3));
          const snr = (val - localMean) / (localStd + 1e-6);
          const confidence = Number(Math.max(0.25, Math.min(0.95, snr / (thresholdK * 2.2))).toFixed(2));
          detectedOnsets.push({
            timeSec,
            band,
            candidateClass,
            strength,
            confidence,
          });
          const secIdx = Math.min(totalSeconds - 1, Math.floor(timeSec));
          secOnsetCount[secIdx]++;
        }
      }
    }
  };

  pickBandOnsets(fluxSub, 'sub-low', 'kick-candidate', 0.22, 1.35, 1.15);
  pickBandOnsets(fluxLowMid, 'low-mid', 'percussion-candidate', 0.24, 1.65, 1.3);
  pickBandOnsets(fluxHigh, 'high-air', 'hat-candidate', 0.13, 1.55, 1.25);

  detectedOnsets.sort((a, b) => a.timeSec - b.timeSec);

  // 4) Full-recording fractional BPM detection (autocorrelation + parabolic peak + half/double-time checks)
  const tempoAnalysis = estimateFractionalTempoAndDownbeat(
    fluxTotal,
    fluxSub,
    frameDurationSec,
    durationSec
  );

  // 5) Build normalized 1-second feature frames across the ENTIRE recording
  let maxLow = 1e-6;
  let maxMid = 1e-6;
  let maxHigh = 1e-6;
  let maxFlux = 1e-6;
  for (let s = 0; s < totalSeconds; s++) {
    const c = Math.max(1, secFrameCount[s]);
    if (secLowSum[s] / c > maxLow) maxLow = secLowSum[s] / c;
    if (secMidSum[s] / c > maxMid) maxMid = secMidSum[s] / c;
    if (secHighSum[s] / c > maxHigh) maxHigh = secHighSum[s] / c;
    if (secFluxSum[s] / c > maxFlux) maxFlux = secFluxSum[s] / c;
  }

  const featureFrames: ArrangementFeatureFrame[] = [];
  for (let s = 0; s < totalSeconds; s++) {
    const c = Math.max(1, secFrameCount[s]);
    const avgRms = secRmsSum[s] / c;
    featureFrames.push({
      timeSec: s,
      rmsDb: Number((20 * Math.log10(avgRms + 1e-9)).toFixed(1)),
      lowEnergy: Number(((secLowSum[s] / c) / maxLow).toFixed(3)),
      midEnergy: Number(((secMidSum[s] / c) / maxMid).toFixed(3)),
      highEnergy: Number(((secHighSum[s] / c) / maxHigh).toFixed(3)),
      transientDensity: secOnsetCount[s],
      spectralFlux: Number(((secFluxSum[s] / c) / maxFlux).toFixed(3)),
    });
  }

  return {
    tempoAnalysis,
    detectedOnsets,
    featureFrames,
    waveformPeaks,
  };
}

function noTempoResult(): TempoAnalysisResult {
  return {
    // Zero is the explicit "not measured" sentinel; no default BPM is fabricated.
    primaryBpm: 0,
    confidence: 0,
    downbeatOffsetSec: 0,
    downbeatConfidence: 0,
    candidates: [],
    provenance: 'Not Measured',
  };
}

function estimateFractionalTempoAndDownbeat(
  fluxTotal: Float32Array,
  fluxSub: Float32Array,
  frameDurationSec: number,
  durationSec: number
): TempoAnalysisResult {
  const n = fluxTotal.length;
  if (durationSec < 3 || n < 200) {
    return noTempoResult();
  }

  // Zero-mean onset strength envelope for clean autocorrelation
  let mean = 0;
  for (let i = 0; i < n; i++) mean += fluxTotal[i];
  mean /= n;
  const centered = new Float32Array(n);
  let energy0 = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, fluxTotal[i] - mean * 0.65);
    centered[i] = v;
    energy0 += v * v;
  }

  // Silence / flat envelope contains no measurable tempo or downbeat
  if (!Number.isFinite(energy0) || energy0 <= 1e-10) {
    return noTempoResult();
  }

  const minLag = Math.max(10, Math.floor((60 / 210) / frameDurationSec));
  const maxLag = Math.min(n - 1, Math.ceil((60 / 68) / frameDurationSec));
  const ac = new Float64Array(maxLag + 2);

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      sum += centered[i] * centered[i + lag];
    }
    ac[lag] = sum / (energy0 + 1e-12);
  }

  // Score candidate lags with harmonic reinforcement (1x + 0.5 * 2x + 0.25 * 4x)
  const combScore = new Float64Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = ac[lag];
    if (lag * 2 <= maxLag) s += 0.45 * ac[lag * 2];
    if (lag * 4 <= maxLag) s += 0.25 * ac[lag * 4];
    const bpm = 60 / (lag * frameDurationSec);
    // Mild tempo prior centered around club/techno range (115–175 BPM) without overriding strong periodicity
    const prior =
      bpm >= 115 && bpm <= 178 ? 1.08 : bpm >= 85 && bpm <= 195 ? 1.0 : 0.88;
    combScore[lag] = s * prior;
  }

  // Collect local peaks in combScore
  const peaks: Array<{ lag: number; bpm: number; score: number }> = [];
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (combScore[lag] >= combScore[lag - 1] && combScore[lag] >= combScore[lag + 1]) {
      // Parabolic interpolation for fractional lag / fractional BPM precision
      const y0 = combScore[lag - 1];
      const y1 = combScore[lag];
      const y2 = combScore[lag + 1];
      const denom = y0 - 2 * y1 + y2;
      const delta =
        Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
      const refinedLag = lag + delta;
      const refinedBpm = Number((60 / (refinedLag * frameDurationSec)).toFixed(2));
      if (refinedBpm >= 70 && refinedBpm <= 205) {
        peaks.push({ lag: refinedLag, bpm: refinedBpm, score: y1 });
      }
    }
  }

  peaks.sort((a, b) => b.score - a.score);
  const top = peaks[0];
  if (!top) return noTempoResult();

  // Refine fractional BPM over exact beat-phase folding across full track (±0.6 BPM in 0.02 BPM steps)
  let bestFineBpm = top.bpm;
  let bestFinePower = -1;
  let bestPhaseBeatSec = 0;

  const evalPhasePower = (candidateBpm: number): { power: number; phaseSec: number } => {
    const beatSec = 60 / candidateBpm;
    const bins = 24;
    const hist = new Float64Array(bins);
    for (let i = 0; i < n; i++) {
      const t = i * frameDurationSec;
      const phase = ((t % beatSec) / beatSec);
      const bIdx = Math.min(bins - 1, Math.floor(phase * bins));
      hist[bIdx] += fluxSub[i] * 1.4 + fluxTotal[i] * 0.6;
    }
    let maxVal = 0;
    let maxIdx = 0;
    let sumVal = 0;
    for (let b = 0; b < bins; b++) {
      const smoothed =
        hist[(b - 1 + bins) % bins] * 0.2 + hist[b] * 0.6 + hist[(b + 1) % bins] * 0.2;
      sumVal += hist[b];
      if (smoothed > maxVal) {
        maxVal = smoothed;
        maxIdx = b;
      }
    }
    const ratio = maxVal / (sumVal / bins + 1e-12);
    return { power: ratio, phaseSec: (maxIdx / bins) * beatSec };
  };

  for (let deltaBpm = -0.8; deltaBpm <= 0.801; deltaBpm += 0.04) {
    const testBpm = Number((top.bpm + deltaBpm).toFixed(2));
    if (testBpm < 65 || testBpm > 210) continue;
    const res = evalPhasePower(testBpm);
    if (res.power > bestFinePower) {
      bestFinePower = res.power;
      bestFineBpm = testBpm;
      bestPhaseBeatSec = res.phaseSec;
    }
  }

  // Octave disambiguation: when autocorrelation locks onto a half-time period (< 105 BPM),
  // check whether the double-time grid (e.g. 160 BPM) has strong sub-band kick pulses on BOTH
  // even and odd beats (true 4/4 club/techno quarter-note pulse) vs half-time only.
  if (bestFineBpm < 105 && bestFineBpm * 2 <= 188) {
    const dblCandidate = Number((bestFineBpm * 2).toFixed(2));
    let bestDblBpm = dblCandidate;
    let bestDblPower = -1;
    let bestDblPhase = 0;
    for (let d = -0.6; d <= 0.601; d += 0.04) {
      const tBpm = Number((dblCandidate + d).toFixed(2));
      const res = evalPhasePower(tBpm);
      if (res.power > bestDblPower) {
        bestDblPower = res.power;
        bestDblBpm = tBpm;
        bestDblPhase = res.phaseSec;
      }
    }
    const dblBeatSec = 60 / bestDblBpm;
    let evenSub = 0;
    let oddSub = 0;
    let beatIdx = 0;
    for (let t = bestDblPhase; t < durationSec; t += dblBeatSec, beatIdx++) {
      const center = Math.round(t / frameDurationSec);
      let peak = 0;
      for (let k = Math.max(0, center - 1); k <= Math.min(n - 1, center + 1); k++) {
        if (fluxSub[k] > peak) peak = fluxSub[k];
      }
      if (beatIdx % 2 === 0) evenSub += peak;
      else oddSub += peak;
    }
    const minHalf = Math.min(evenSub, oddSub);
    const maxHalf = Math.max(evenSub, oddSub);
    const oddEvenBalance = maxHalf > 1e-9 ? minHalf / maxHalf : 0;
    if (oddEvenBalance >= 0.72 && bestDblPower >= bestFinePower * 0.68) {
      bestFineBpm = bestDblBpm;
      bestFinePower = bestDblPower;
      bestPhaseBeatSec = bestDblPhase;
    }
  }

  // Estimate bar-level downbeat phase across the 4 beats of a bar
  const beatSec = 60 / bestFineBpm;
  const barSec = beatSec * 4;
  const beatScores = [0, 0, 0, 0];
  for (let b = 0; b < 4; b++) {
    const offset = bestPhaseBeatSec + b * beatSec;
    let s = 0;
    let cnt = 0;
    for (let t = offset; t < durationSec; t += barSec) {
      const idx = Math.round(t / frameDurationSec);
      if (idx >= 0 && idx < n) {
        s += fluxSub[idx] + fluxTotal[idx] * 0.5;
        cnt++;
      }
    }
    beatScores[b] = s / Math.max(1, cnt);
  }
  let bestBarBeat = 0;
  for (let b = 1; b < 4; b++) {
    if (beatScores[b] > beatScores[bestBarBeat]) bestBarBeat = b;
  }
  const rawDownbeat = Number(
    ((bestPhaseBeatSec + bestBarBeat * beatSec) % barSec).toFixed(3)
  );
  const downbeatOffsetSec = rawDownbeat >= barSec ? 0 : Math.max(0, rawDownbeat);
  const avgBeatScore = beatScores.reduce((a, b) => a + b, 0) / 4;
  const downbeatConfidence = Number(
    Math.max(0.2, Math.min(0.92, (beatScores[bestBarBeat] / (avgBeatScore + 1e-9) - 0.85) * 2.2)).toFixed(2)
  );

  // Build candidate list including half-time / double-time interpretations
  const primaryConf = Number(
    Math.max(0.2, Math.min(0.97, (bestFinePower - 1.0) * 0.35 + top.score * 0.65)).toFixed(2)
  );

  const candidates: BpmCandidate[] = [
    { bpm: bestFineBpm, confidence: primaryConf, relation: 'primary' },
  ];

  const halfBpm = Number((bestFineBpm / 2).toFixed(2));
  if (halfBpm >= 60) {
    candidates.push({
      bpm: halfBpm,
      confidence: Number((primaryConf * 0.72).toFixed(2)),
      relation: 'half-time',
    });
  }
  const doubleBpm = Number((bestFineBpm * 2).toFixed(2));
  if (doubleBpm <= 220) {
    candidates.push({
      bpm: doubleBpm,
      confidence: Number((primaryConf * 0.68).toFixed(2)),
      relation: 'double-time',
    });
  }

  for (const p of peaks.slice(1, 5)) {
    const close = candidates.some((c) => Math.abs(c.bpm - p.bpm) < 2.5);
    if (!close) {
      candidates.push({
        bpm: p.bpm,
        confidence: Number(Math.max(0.15, Math.min(0.85, (p.score / (top.score + 1e-9)) * primaryConf)).toFixed(2)),
        relation: 'alternative',
      });
    }
  }

  return {
    primaryBpm: bestFineBpm,
    confidence: primaryConf,
    downbeatOffsetSec,
    downbeatConfidence,
    candidates: candidates.slice(0, 4),
    provenance: 'Audio-Detected',
  };
}

// ============================================================================
// Low-Frequency Sub-Bass Energy, Modulation & Harmonic Pitch Analysis
// ============================================================================

const BASS_PITCH_CANDIDATES: Array<{ name: string; midis: number[] }> = [
  { name: 'C', midis: [24, 36] },
  { name: 'C#', midis: [25, 37] },
  { name: 'D', midis: [26, 38] },
  { name: 'D#', midis: [27, 39] },
  { name: 'E', midis: [28, 40] },
  { name: 'F', midis: [29, 41] },
  { name: 'F#', midis: [30, 42] },
  { name: 'G', midis: [31, 43] },
  { name: 'G#', midis: [32, 44] },
  { name: 'A', midis: [33, 45] },
  { name: 'A#', midis: [34, 46] },
  { name: 'B', midis: [23, 35] },
];

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Analyzes low-frequency energy (< 120 Hz), per-beat sub RMS, 16th-step envelope
 * modulation (distinguishing sustained sub-drones from rhythmic pulses & decays),
 * and Goertzel harmonic bass pitch-class prominence across every bar of the full recording.
 */
export function analyzeLowFrequencyBassProfile(
  chL: Float32Array,
  chR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  bpm: number,
  preRollSeconds: number,
  beatsPerBar = 4
): LowFreqBarAnalysis[] {
  const length = chL.length;
  const durationSec = length / sampleRate;
  if (durationSec < 1.0 || bpm < 50 || bpm > 240) return [];

  // Downsample mono signal by integer factor to ~3000–4000 Hz (Nyquist ~1500–2000 Hz)
  // for super-fast, exact low-frequency Goertzel & 120 Hz biquad LPF across full 5+ min tracks.
  const decim = Math.max(1, Math.floor(sampleRate / 3200));
  const dsSr = sampleRate / decim;
  const dsLen = Math.floor(length / decim);
  const dsMono = new Float32Array(dsLen);

  // Simple boxcar anti-alias average per decimation bucket (with NaN/Infinity sanitization)
  for (let i = 0; i < dsLen; i++) {
    let sum = 0;
    const base = i * decim;
    for (let j = 0; j < decim; j++) {
      const idx = base + j;
      const rawL = chL[idx];
      const l = Number.isFinite(rawL) ? rawL : 0;
      if (isStereo) {
        const rawR = chR[idx];
        const r = Number.isFinite(rawR) ? rawR : 0;
        sum += 0.5 * (l + r);
      } else {
        sum += l;
      }
    }
    dsMono[i] = sum / decim;
  }

  // 2nd-order Butterworth LPF at 120 Hz for pure sub/bass envelope measurement
  const lp = new Float32Array(dsLen);
  const fc = Math.min(120, dsSr * 0.35);
  const K = Math.tan((Math.PI * fc) / dsSr);
  const Q = 0.70710678;
  const norm = 1 / (1 + K / Q + K * K);
  const b0 = K * K * norm;
  const b1 = 2 * b0;
  const b2 = b0;
  const a1 = 2 * (K * K - 1) * norm;
  const a2 = (1 - K / Q + K * K) * norm;

  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < dsLen; i++) {
    const rawX = dsMono[i];
    const x = Number.isFinite(rawX) ? rawX : 0;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    lp[i] = Number.isFinite(y) ? y : 0;
  }

  const goertzelDb = (
    startIdx: number,
    len: number,
    freq: number,
    beatSamplesForMask: number,
    attenuateAttack: boolean
  ): number => {
    const w = (2 * Math.PI * freq) / dsSr;
    const coeff = 2 * Math.cos(w);
    let s0 = 0, s1 = 0, s2 = 0;
    const invLen = 1 / len;
    const attackMaskSamples = Math.min(Math.floor(dsSr * 0.05), Math.floor(beatSamplesForMask * 0.18));
    let weightEnergy = 0;
    for (let i = 0; i < len; i++) {
      let win = 0.5 * (1 - Math.cos(2 * Math.PI * i * invLen));
      if (attenuateAttack && beatSamplesForMask > 16) {
        const posInBeat = i % beatSamplesForMask;
        if (posInBeat < attackMaskSamples) {
          win *= 0.25;
        }
      }
      weightEnergy += win;
      s0 = dsMono[startIdx + i] * win + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const normDenom = Math.max(1, weightEnergy * weightEnergy * 0.5);
    const power = (s1 * s1 + s2 * s2 - coeff * s1 * s2) / normDenom;
    return 10 * Math.log10(power + 1e-14);
  };

  const beatSec = 60 / bpm;
  const barSec = beatSec * beatsPerBar;
  const safePreRoll = Math.max(0, preRollSeconds);
  const totalBars = Math.max(1, Math.ceil((durationSec - safePreRoll) / barSec));

  const rawBars: Array<{
    barNumber: number;
    startSec: number;
    endSec: number;
    subRmsDb: number;
    beatSubRmsDb: number[];
    transientSubRmsDb: number;
    sustainedSubRmsDb: number;
    sustainToTransientDb: number;
    kickDecayDetected: boolean;
    modulationCv: number;
    dominantPitchClass: string;
    dominantMidi: number;
    dominantPeakDb: number;
    runnerUpPitchClass: string;
    runnerUpPeakDb: number;
    harmonicMarginDb: number;
  }> = [];

  for (let bar = 1; bar <= totalBars; bar++) {
    const startSec = safePreRoll + (bar - 1) * barSec;
    if (startSec >= durationSec - 0.15) break;
    const endSec = Math.min(durationSec, startSec + barSec);
    const s0 = Math.floor(startSec * dsSr);
    const len = Math.min(Math.floor((endSec - startSec) * dsSr), dsLen - s0);
    if (len < 64) break;

    // Overall bar sub-RMS and 16th-note modulation CV
    const subSteps = beatsPerBar * 4;
    const stepLen = Math.max(1, Math.floor(len / subSteps));
    const stepRms: number[] = [];
    let totalSq = 0;
    let totalCnt = 0;
    for (let st = 0; st < subSteps; st++) {
      const stStart = s0 + st * stepLen;
      const stEnd = Math.min(s0 + len, stStart + stepLen);
      let sq = 0;
      for (let i = stStart; i < stEnd; i++) {
        const v = lp[i];
        sq += v * v;
      }
      const cnt = Math.max(1, stEnd - stStart);
      totalSq += sq;
      totalCnt += cnt;
      stepRms.push(Math.sqrt(sq / cnt));
    }
    const subRmsDb = 20 * Math.log10(Math.sqrt(totalSq / Math.max(1, totalCnt)) + 1e-12);
    const meanStep = stepRms.reduce((a, b) => a + b, 0) / Math.max(1, stepRms.length);
    const varStep =
      stepRms.reduce((a, b) => a + (b - meanStep) * (b - meanStep), 0) /
      Math.max(1, stepRms.length);
    const modulationCv = Math.sqrt(varStep) / (meanStep + 1e-9);

    // Per-beat sub-RMS PLUS transient attack vs sustained body/tail separation
    const beatSubRmsDb: number[] = [];
    const beatSamples = Math.max(1, Math.floor(beatSec * dsSr));
    let transSqSum = 0;
    let transCntSum = 0;
    let sustSqSum = 0;
    let sustCntSum = 0;
    let kickDecayBeats = 0;
    let measuredBeats = 0;

    const rmsRangeDb = (a: number, b: number): number => {
      if (b <= a) return -96;
      let sq = 0;
      for (let i = a; i < b; i++) sq += lp[i] * lp[i];
      return 20 * Math.log10(Math.sqrt(sq / (b - a)) + 1e-12);
    };

    for (let b = 0; b < beatsPerBar; b++) {
      const bStart = s0 + b * beatSamples;
      const bEnd = Math.min(s0 + len, bStart + beatSamples);
      if (bEnd <= bStart) {
        beatSubRmsDb.push(-96);
        continue;
      }
      const bLen = bEnd - bStart;
      let sq = 0;
      for (let i = bStart; i < bEnd; i++) sq += lp[i] * lp[i];
      beatSubRmsDb.push(Number((20 * Math.log10(Math.sqrt(sq / bLen) + 1e-12)).toFixed(1)));

      // Attack / transient window: first ~75 ms or 22% of beat
      const atkEnd = Math.min(bEnd, bStart + Math.max(4, Math.min(Math.floor(dsSr * 0.075), Math.floor(bLen * 0.22))));
      // Early tail: 22%..55% of beat; Late tail: 58%..94% of beat
      const earlyStart = atkEnd;
      const earlyEnd = Math.min(bEnd, bStart + Math.floor(bLen * 0.55));
      const lateStart = Math.min(bEnd, bStart + Math.floor(bLen * 0.58));
      const lateEnd = Math.min(bEnd, bStart + Math.floor(bLen * 0.94));
      // Sustained harmonic window: 24%..92% of beat
      const sustStart = Math.min(bEnd, bStart + Math.floor(bLen * 0.24));
      const sustEnd = Math.min(bEnd, bStart + Math.floor(bLen * 0.92));

      for (let i = bStart; i < atkEnd; i++) {
        transSqSum += lp[i] * lp[i];
        transCntSum++;
      }
      for (let i = sustStart; i < sustEnd; i++) {
        sustSqSum += lp[i] * lp[i];
        sustCntSum++;
      }

      const atkDb = rmsRangeDb(bStart, atkEnd);
      const earlyDb = rmsRangeDb(earlyStart, earlyEnd);
      const lateDb = rmsRangeDb(lateStart, lateEnd);
      measuredBeats++;
      // Monotonic exponential drop across attack -> early tail -> late tail characterizes a decaying kick tail
      if (atkDb - earlyDb >= 2.8 && earlyDb - lateDb >= 3.0 && atkDb - lateDb >= 8.0) {
        kickDecayBeats++;
      }
    }

    const transientSubRmsDb = Number(
      (20 * Math.log10(Math.sqrt(transSqSum / Math.max(1, transCntSum)) + 1e-12)).toFixed(1)
    );
    const sustainedSubRmsDb = Number(
      (20 * Math.log10(Math.sqrt(sustSqSum / Math.max(1, sustCntSum)) + 1e-12)).toFixed(1)
    );
    const sustainToTransientDb = Number((sustainedSubRmsDb - transientSubRmsDb).toFixed(1));
    const kickDecayDetected =
      measuredBeats > 0 &&
      (kickDecayBeats >= Math.max(1, Math.ceil(measuredBeats * 0.5)) || sustainToTransientDb <= -9.0);

    // When strong percussive transients dominate, attenuate beat-attack click during harmonic pitch estimation
    const attenuateAttack = sustainToTransientDb <= -4.5;

    // Goertzel low-frequency pitch-class scoring across B0–A#2 (30.9–116.5 Hz)
    const scores = BASS_PITCH_CANDIDATES.map((pc) => {
      let lin = 0;
      let bestMidi = pc.midis[pc.midis.length - 1];
      let bestDb = -120;
      for (const m of pc.midis) {
        const db = goertzelDb(s0, len, midiToHz(m), beatSamples, attenuateAttack);
        lin += Math.pow(10, db / 10);
        if (db > bestDb) {
          bestDb = db;
          bestMidi = m;
        }
      }
      // Represent MIDI in playable Ableton bass octave (B1=35 .. A#2=46)
      const normalizedMidi = bestMidi < 35 ? bestMidi + 12 : bestMidi;
      return {
        name: pc.name,
        db: 10 * Math.log10(lin + 1e-14),
        midi: normalizedMidi,
      };
    });
    scores.sort((a, b) => b.db - a.db);
    const top = scores[0];
    const second = scores[1];
    const harmonicMarginDb = Number((top.db - second.db).toFixed(1));

    rawBars.push({
      barNumber: bar,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      subRmsDb: Number(subRmsDb.toFixed(1)),
      beatSubRmsDb,
      transientSubRmsDb,
      sustainedSubRmsDb,
      sustainToTransientDb,
      kickDecayDetected,
      modulationCv: Number(modulationCv.toFixed(2)),
      dominantPitchClass: top.name,
      dominantMidi: top.midi,
      dominantPeakDb: Number(top.db.toFixed(1)),
      runnerUpPitchClass: second.name,
      runnerUpPeakDb: Number(second.db.toFixed(1)),
      harmonicMarginDb,
    });
  }

  if (rawBars.length === 0) return [];

  // Adaptive track-level sub-bass reference level (90th percentile of bar subRmsDb)
  const sortedRms = rawBars.map((b) => b.subRmsDb).sort((a, b) => a - b);
  const p90Rms = sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.9))];
  const presenceFloorDb = Math.max(-36, p90Rms - 12.5);

  return rawBars.map((b) => {
    const activeBeats = b.beatSubRmsDb.filter((db) => db >= presenceFloorDb).length;

    // A genuine single-bar decaying sub-impact peaks on beat 1 and drops monotonically across the bar
    const isDecayingHit =
      b.beatSubRmsDb.length >= 4 &&
      b.beatSubRmsDb[0] >= presenceFloorDb &&
      b.beatSubRmsDb[0] - b.beatSubRmsDb[1] >= 2.2 &&
      b.beatSubRmsDb[0] - b.beatSubRmsDb[b.beatSubRmsDb.length - 1] >= 6.0;

    // Detect dry kick-only bars:
    // (a) sharp per-beat decaying kick tail whose sustain window is >14 dB below attack with non-tonal/swept harmonic margin (<6 dB), OR
    // (b) moderate kick tail decay (<= -9.5 dB) with sub sustain below track floor and weak tonal margin (<3.5 dB).
    const isDryKickOnly =
      b.kickDecayDetected &&
      !isDecayingHit &&
      ((b.sustainToTransientDb <= -14.0 && b.harmonicMarginDb < 6.0) ||
        (b.sustainToTransientDb <= -9.5 &&
          b.sustainedSubRmsDb < presenceFloorDb - 1.5 &&
          b.harmonicMarginDb < 3.5));

    // Assess kick vs bass separation clarity
    let kickBassAmbiguity: LowFreqBarAnalysis['kickBassAmbiguity'] = 'clear';
    if (
      (b.kickDecayDetected && b.harmonicMarginDb < 4.0) ||
      (b.sustainToTransientDb <= -7.5 && b.harmonicMarginDb < 4.0) ||
      b.harmonicMarginDb < 2.2
    ) {
      kickBassAmbiguity = 'ambiguous';
    } else if (b.sustainToTransientDb <= -3.5 || b.harmonicMarginDb < 3.8 || b.kickDecayDetected) {
      kickBassAmbiguity = 'moderate';
    }

    // Require BOTH real low-frequency energy AND non-kick-only sustain/harmonic presence
    const hasIdentifiableBass =
      !isDryKickOnly &&
      (b.subRmsDb >= presenceFloorDb || b.beatSubRmsDb[0] >= presenceFloorDb + 2.0) &&
      activeBeats >= 1 &&
      (b.harmonicMarginDb >= 1.2 || b.sustainedSubRmsDb >= p90Rms - 6.5 || b.subRmsDb >= p90Rms - 5.5);

    let classifiedRole: LowFreqBarAnalysis['classifiedRole'] = 'none';
    if (hasIdentifiableBass) {
      if (isDecayingHit) {
        classifiedRole = 'sub-impact-decay';
      } else if (
        b.harmonicMarginDb >= 4.5 &&
        b.modulationCv <= 0.30 &&
        b.sustainToTransientDb >= -3.5 &&
        activeBeats >= beatsPerBar
      ) {
        classifiedRole = 'sustained-sub-drone';
      } else {
        classifiedRole = 'rhythmic-bass-pulse';
      }
    }

    // Reject weak or ambiguous musical pitch estimates (never present noisy estimates as confirmed pitches)
    const pitchAccepted =
      hasIdentifiableBass &&
      b.harmonicMarginDb >= 3.0 &&
      !(kickBassAmbiguity === 'ambiguous' && b.harmonicMarginDb < 4.5);

    const basePitchConf = Math.min(0.95, 0.35 + Math.max(0, b.harmonicMarginDb) / 14);
    const ambiguityPenalty =
      kickBassAmbiguity === 'ambiguous' ? 0.25 : kickBassAmbiguity === 'moderate' ? 0.1 : 0;
    const pitchConfidence = Number(
      Math.max(
        0.1,
        Math.min(pitchAccepted ? 0.95 : 0.35, basePitchConf - ambiguityPenalty)
      ).toFixed(2)
    );

    return {
      ...b,
      kickBassAmbiguity,
      estimatedPitchMidi: pitchAccepted ? b.dominantMidi : null,
      estimatedPitchClass: pitchAccepted ? b.dominantPitchClass : null,
      pitchAccepted,
      pitchConfidence,
      hasIdentifiableBass,
      classifiedRole,
    };
  });
}

// ============================================================================
// Unified Full-Length PCM Analyzer (used by Browser Web Audio & Node Tests)
// ============================================================================

export interface PcmAnalysisInput {
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  sourceUrl: string | null;
  sampleRate: number;
  channels: number;
  chL: Float32Array;
  chR?: Float32Array;
}

export interface PcmAnalysisOutput {
  audioInfo: AudioFileInfo;
  tempoAnalysis: TempoAnalysisResult;
  keyEstimate: KeyEstimate;
}

export function analyzePcmBuffer(input: PcmAnalysisInput): PcmAnalysisOutput {
  const chL = input.chL;
  const isStereo =
    input.channels > 1 && Boolean(input.chR) && input.chR!.length === chL.length;
  const chR = isStereo && input.chR ? input.chR : chL;
  const sr = Number.isFinite(input.sampleRate) && input.sampleRate > 0 ? input.sampleRate : 48000;
  const durationSec = Number((chL.length / sr).toFixed(3));

  const peaks = measurePeaksAndRms(chL, chR, isStereo);
  const loudness = measureItuBs1770Loudness(chL, chR, sr, isStereo);
  const spec = analyzeMultiResolutionSpectrum(chL, chR, sr, isStereo);
  const rhythm = analyzeFullLengthRhythmAndFeatures(chL, chR, sr, isStereo);

  const bpm = rhythm.tempoAnalysis.primaryBpm;
  const hasDetectedTempo =
    Number.isFinite(bpm) &&
    bpm >= 65 &&
    bpm <= 210 &&
    rhythm.tempoAnalysis.confidence > 0;

  const lowFreqBassProfile = hasDetectedTempo
    ? analyzeLowFrequencyBassProfile(
        chL,
        chR,
        sr,
        isStereo,
        bpm,
        rhythm.tempoAnalysis.downbeatOffsetSec,
        4
      )
    : [];
  const kickBeats = hasDetectedTempo
    ? rhythm.detectedOnsets
    .filter((o) => o.candidateClass === 'kick-candidate')
    .map((o) => Number((Math.round(((o.timeSec * bpm) / 60) * 4) / 4).toFixed(4)))
    : [];
  const snareBeats = hasDetectedTempo
    ? rhythm.detectedOnsets
    .filter((o) => o.candidateClass === 'percussion-candidate')
    .map((o) => Number((Math.round(((o.timeSec * bpm) / 60) * 4) / 4).toFixed(4)))
    : [];
  const hatBeats = hasDetectedTempo
    ? rhythm.detectedOnsets
    .filter((o) => o.candidateClass === 'hat-candidate')
    .map((o) => Number((Math.round(((o.timeSec * bpm) / 60) * 4) / 4).toFixed(4)))
    : [];

  const bitrateKbps =
    durationSec > 0 && input.fileSizeBytes > 0
      ? Math.round((input.fileSizeBytes * 8) / durationSec / 1000)
      : undefined;

  const detectedTimeline = hasDetectedTempo
    ? detectArrangementSections(
        rhythm.featureFrames,
        bpm,
        rhythm.tempoAnalysis.downbeatOffsetSec,
        '4/4',
        durationSec
      )
    : [];

  const musicalAnalysis = hasDetectedTempo
    ? runPhase2MusicalAnalysis({
        chL,
        chR,
        sampleRate: sr,
        isStereo,
        bpm,
        preRollSeconds: rhythm.tempoAnalysis.downbeatOffsetSec,
        detectedOnsets: rhythm.detectedOnsets,
        featureFrames: rhythm.featureFrames,
        lowFreqBassProfile,
        timeline: detectedTimeline,
        beatsPerBar: 4,
      })
    : undefined;

  const audioInfo: AudioFileInfo = {
    fileName: input.fileName,
    sourceUrl: input.sourceUrl,
    fileSizeBytes: input.fileSizeBytes,
    mimeType: input.mimeType,
    durationSec,
    sampleRate: sr,
    channels: isStereo ? 2 : 1,
    bitrateKbps,
    peakDbfs: peaks.samplePeakDbfs,
    samplePeakDbfs: peaks.samplePeakDbfs,
    truePeakDbtp: peaks.truePeakDbtp,
    rmsDbfs: peaks.rmsDbfs,
    integratedLufs: loudness.integratedLufs,
    loudnessRangeLu: loudness.loudnessRangeLu,
    loudnessMethod: loudness.method,
    loudnessProvenance: loudness.integratedLufs !== null ? 'Measured DSP' : 'Not Measured',
    stereoCorrelation: peaks.stereoCorrelation,
    measurementSource: 'web-audio-decoded',
    provenance: 'Measured DSP',
    analyzedFullDuration: true,
    waveformPeaks: rhythm.waveformPeaks,
    spectralBands: spec.spectralBands,
    spectralMeta: spec.spectralMeta,
    tempoAnalysis: rhythm.tempoAnalysis,
    keyEstimate: spec.keyEstimate,
    detectedOnsets: rhythm.detectedOnsets,
    featureFrames: rhythm.featureFrames,
    lowFreqBassProfile,
    detectedOnsetGrid:
      kickBeats.length + snareBeats.length + hatBeats.length > 0
        ? { kickBeats, snareBeats, hatBeats, sourceBpm: bpm }
        : undefined,
    musicalAnalysis,
  };

  return {
    audioInfo,
    tempoAnalysis: rhythm.tempoAnalysis,
    keyEstimate: spec.keyEstimate,
  };
}
