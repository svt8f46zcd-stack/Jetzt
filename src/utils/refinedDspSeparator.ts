import {
  SEPARATION_PRESETS,
  SeparationCancelledError,
  type SeparatedStemId,
  type SeparatedStemOutput,
  type SeparatedStemStats,
  type SeparationOptions,
  type SeparationPresetId,
} from './audioSeparator';
import { fftRadix2 } from './dspCore';
import {
  buildStemConfidenceScore,
  classifyTimeFrequencyCell,
  DEFAULT_RESIDUAL_DECISION_CONFIG,
  summarizeResidualChannel,
} from './isolationRefinement';
import {
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
} from './separationMetrics';
import {
  TARGET_STEM_IDS,
  type RefinedSeparationResult,
  type ResidualDecisionConfig,
  type StemConfidenceScore,
  type StereoAudioBufferData,
} from './separationTypes';

const EPS = 1e-10;

export interface RefinedDspOptions extends SeparationOptions {
  residualConfig?: Partial<ResidualDecisionConfig>;
}

export interface RefinedDspDetailedResult extends RefinedSeparationResult {
  lowResidual: StereoAudioBufferData;
  midHighResidual: StereoAudioBufferData;
  diagnostics: {
    onsetHopMs: number;
    lowFftSize: number;
    highFftSize: number;
    detectedKickOnsets: number;
    lowUnassignedEnergyPct: number;
    midHighAmbiguousEnergyPct: number;
    processingTimeMs: number;
    estimatedPeakWorkingBytes: number;
  };
}

const STEM_META_REFINED: Record<SeparatedStemId, { label: string; roleDescription: string }> = {
  kick: {
    label: 'Kick (Sub + Tok)',
    roleDescription: 'High-res onset & falling pitch-sweep kick body plus brief centered attack click',
  },
  bass: {
    label: 'Bass / Sub-Rumble',
    roleDescription: 'Sustained non-kick low-end baseline, sidechain rumble & bass harmonics',
  },
  drums: {
    label: 'Drums & Percussion',
    roleDescription: 'Unpitched broadband percussive transients (claps, snares, hats, metal)',
  },
  vocals: {
    label: 'Vocals / Samples',
    roleDescription: 'DSP proxy (formant envelope + harmonicity + 3–8 Hz modulation; not neural)',
  },
  synths: {
    label: 'Synths / Leads',
    roleDescription: 'Tonal pads, leads, arps, acid lines & percussive harmonic synths',
  },
  ambience: {
    label: 'FX / Atmosphere',
    roleDescription: 'Risers, filter sweeps, broadband noise & diffuse stereo reverb tails',
  },
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Fast odd-length median on a reusable scratch buffer (zero heap allocation). */
function insertionMedian(buf: Float32Array, len: number): number {
  for (let i = 1; i < len; i++) {
    const key = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > key) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = key;
  }
  return buf[len >> 1];
}

/** Exact inverse radix-2 FFT via conjugation. */
function ifftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fftRadix2(re, im);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    re[i] *= invN;
    im[i] = -im[i] * invN;
  }
}

/** Zero-phase 4th-order Butterworth low-pass (forward + backward 2nd-order). */
function zeroPhaseButterworthLowpass(
  input: Float32Array,
  sampleRate: number,
  cutoffHz: number
): Float32Array {
  const n = input.length;
  if (n < 16) return new Float32Array(input);
  const fc = clamp(cutoffHz, 30, sampleRate * 0.35);
  const K = Math.tan((Math.PI * fc) / sampleRate);
  const Q = Math.SQRT1_2;
  const norm = 1 / (1 + K / Q + K * K);
  const b0 = K * K * norm;
  const b1 = 2 * b0;
  const b2 = b0;
  const a1 = 2 * (K * K - 1) * norm;
  const a2 = (1 - K / Q + K * K) * norm;

  const out = new Float32Array(n);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) {
    const raw = input[i];
    const x = Number.isFinite(raw) ? raw : 0;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = Number.isFinite(y) ? y : 0;
    out[i] = y1;
  }
  x1 = 0; x2 = 0; y1 = 0; y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const x = out[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = Number.isFinite(y) ? y : 0;
    out[i] = y1;
  }
  return out;
}

/** Sine window for exact 50% overlap COLA: w[n]^2 + w[n + N/2]^2 === 1. */
function makeSineWindow(fftSize: number): Float64Array {
  const w = new Float64Array(fftSize);
  for (let n = 0; n < fftSize; n++) {
    w[n] = Math.sin((Math.PI * (n + 0.5)) / fftSize);
  }
  return w;
}

function overlapAddStereoFrame(
  reL: Float64Array,
  imL: Float64Array,
  reR: Float64Array,
  imR: Float64Array,
  win: Float64Array,
  outL: Float32Array,
  outR: Float32Array,
  offset: number,
  pad: number,
  origLen: number
): void {
  const n = reL.length;
  const half = n >> 1;
  for (let k = 1; k < half; k++) {
    reL[n - k] = reL[k];
    imL[n - k] = -imL[k];
    reR[n - k] = reR[k];
    imR[n - k] = -imR[k];
  }
  imL[0] = 0; imL[half] = 0;
  imR[0] = 0; imR[half] = 0;
  ifftRadix2(reL, imL);
  ifftRadix2(reR, imR);
  const startI = Math.max(0, pad - offset);
  const endI = Math.min(n, origLen + pad - offset);
  for (let i = startI; i < endI; i++) {
    const idx = offset + i - pad;
    const w = win[i];
    outL[idx] += reL[i] * w;
    outR[idx] += reR[i] * w;
  }
}

interface HighResOnsetFeatures {
  hopSamples: number;
  hopSec: number;
  numFrames: number;
  /** Adaptive kick-body envelope [0..1] tracking actual onset + sub decay (not a fixed 140 ms gate) */
  kickBodyEnv: Float32Array;
  /** Tight attack-only envelope [0..1] (~12–20 ms) for Kick Tok vs Snare/Clap protection */
  kickAttackEnv: Float32Array;
  /** Pitch-drop evidence [0..1] from falling zero-crossing frequency contour */
  pitchDropScore: Float32Array;
  /** Snare / clap dominance [0..1] preventing high-click percussion from leaking into Kick Tok */
  snareDominance: Float32Array;
  /** Sidechain / inter-kick rumble activity [0..1] */
  rumbleEnv: Float32Array;
  /** Number of detected kick attacks */
  detectedKickOnsets: number;
}

/**
 * High-resolution time-domain onset & pitch-contour analyzer (~2.5 ms hop @ 48 kHz,
 * ~17x finer temporal resolution than the legacy 4096-pt STFT low gate).
 */
function analyzeHighResKickAndBassFeatures(
  srcL: Float32Array,
  srcR: Float32Array,
  lowInL: Float32Array,
  lowInR: Float32Array,
  sampleRate: number,
  isStereo: boolean,
  kickOnsetTimesSec?: number[]
): HighResOnsetFeatures {
  const n = srcL.length;
  const hopSamples = Math.max(32, Math.round(sampleRate * 0.0025)); // 2.5 ms hop
  const numFrames = Math.max(1, Math.ceil(n / hopSamples));

  const envSub = new Float32Array(numFrames);
  const envSubMono = new Float32Array(numFrames);
  const envClick = new Float32Array(numFrames);
  const zcFreq = new Float32Array(numFrames);

  // Simple 1-pole high-pass (~1.8 kHz) for fast snare/hat/click detection without extra big buffer allocation
  const alphaClick = Math.exp((-2 * Math.PI * 1800) / Math.max(4000, sampleRate));
  let hpPrevIn = 0;
  let hpPrevOut = 0;
  let prevSub = 0;

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSamples;
    const end = Math.min(n, start + hopSamples);
    const len = Math.max(1, end - start);

    let sumSubSq = 0;
    let sumMidSq = 0;
    let sumSideSq = 0;
    let sumClickSq = 0;
    let zc = 0;

    for (let i = start; i < end; i++) {
      const ll = lowInL[i];
      const lr = lowInR[i];
      const subM = 0.5 * (ll + lr);
      const subS = isStereo ? 0.5 * (ll - lr) : 0;
      sumSubSq += 0.5 * (ll * ll + lr * lr);
      sumMidSq += subM * subM;
      sumSideSq += subS * subS;

      if ((prevSub <= 0 && subM > 0) || (prevSub >= 0 && subM < 0)) zc++;
      prevSub = subM;

      const xm = 0.5 * (srcL[i] + srcR[i]);
      const hp = alphaClick * (hpPrevOut + xm - hpPrevIn);
      hpPrevIn = xm;
      hpPrevOut = hp;
      sumClickSq += hp * hp;
    }

    envSub[f] = Math.sqrt(sumSubSq / len);
    envSubMono[f] = sumMidSq / (sumMidSq + sumSideSq + EPS);
    envClick[f] = Math.sqrt(sumClickSq / len);
    // Estimate effective low-band frequency via zero crossings (Hz)
    zcFreq[f] = (0.5 * zc * sampleRate) / len;
  }

  // Smooth sub envelope over ~12.5 ms for crisp transient rise tracking,
  // and ~20 ms (~1 full period at 50 Hz) for ripple-free decay tracking.
  const hopSec = hopSamples / sampleRate;
  const smoothFastWin = Math.max(3, Math.round(0.012 / hopSec));
  const smoothWin = Math.max(3, Math.round(0.020 / hopSec));
  const envSubFast = new Float32Array(numFrames);
  const envSubSmooth = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const f0 = Math.max(0, f - (smoothFastWin >> 1));
    const f1 = Math.min(numFrames - 1, f + (smoothFastWin >> 1));
    let sqFast = 0;
    for (let j = f0; j <= f1; j++) sqFast += envSub[j] * envSub[j];
    envSubFast[f] = Math.sqrt(sqFast / (f1 - f0 + 1));

    const w0 = Math.max(0, f - (smoothWin >> 1));
    const w1 = Math.min(numFrames - 1, f + (smoothWin >> 1));
    let sq = 0;
    for (let j = w0; j <= w1; j++) sq += envSub[j] * envSub[j];
    envSubSmooth[f] = Math.sqrt(sq / (w1 - w0 + 1));
  }

  // Detect sharp positive impulse rises over 10 ms (distinguishes kick hits from slow 60–150 ms sidechain swells)
  const riseLag = Math.max(2, Math.round(0.010 / hopSec));
  const preFloorLag = Math.max(4, Math.round(0.022 / hopSec));
  const subRise = new Float32Array(numFrames);
  let meanSub = 0;
  let maxSub = 1e-6;
  let meanRise = 0;
  let maxRise = 1e-6;
  let maxClick = 1e-6;

  for (let f = 0; f < numFrames; f++) {
    meanSub += envSubSmooth[f];
    if (envSubSmooth[f] > maxSub) maxSub = envSubSmooth[f];
    if (envClick[f] > maxClick) maxClick = envClick[f];
    if (f >= riseLag) {
      const d = envSubFast[f] - envSubFast[f - riseLag];
      const r = d > 0 ? d : 0;
      subRise[f] = r;
      meanRise += r;
      if (r > maxRise) maxRise = r;
    }
  }
  meanSub /= numFrames;
  meanRise /= Math.max(1, numFrames - riseLag);

  // Estimate falling pitch contour over a forward 55 ms window (classic kick pitch sweep!)
  // Smooth zcFreq lightly to reject distorted-sub zero-crossing jitter.
  const zcSmooth = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const a = Math.max(0, f - 1);
    const b = Math.min(numFrames - 1, f + 1);
    let sum = 0;
    for (let j = a; j <= b; j++) sum += zcFreq[j];
    zcSmooth[f] = sum / (b - a + 1);
  }
  const dropLookahead = Math.max(4, Math.round(0.055 / hopSec));
  const pitchDropScore = new Float32Array(numFrames);
  const snareDominance = new Float32Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const fStart = zcSmooth[f];
    const fEndIdx = Math.min(numFrames - 1, f + dropLookahead);
    let minLater = fStart;
    for (let j = f + 2; j <= fEndIdx; j++) {
      if (envSubSmooth[j] > maxSub * 0.12 && zcSmooth[j] < minLater) {
        minLater = zcSmooth[j];
      }
    }
    const dropHz = fStart - minLater;
    // Reward clear downward sweep from ~80–260 Hz down toward 38–85 Hz
    const inKickSweepRange = smoothstep(65, 110, fStart) * (1 - smoothstep(250, 420, fStart));
    pitchDropScore[f] = clamp(smoothstep(12, 52, dropHz) * inKickSweepRange, 0, 1);

    // Snare/clap ratio: strong high click energy without proportional low sub energy
    const clickRatio = envClick[f] / (envSub[f] + envClick[f] + EPS);
    snareDominance[f] = smoothstep(0.45, 0.78, clickRatio);
  }

  // Impulsive kick candidate detector:
  // A genuine kick must exhibit:
  //   (a) a steep 10 ms rise above local floor,
  //   (b) coherent mono sub energy (or clear pitch sweep),
  //   (c) impulse shape verification: either decays after peaking within ~180 ms OR has a brief click/pitch sweep.
  // This decisively rejects slow sidechained rumble swells that contain ZERO kicks (e.g., HT-3)!
  const minGapFrames = Math.max(5, Math.round(0.24 / hopSec));
  const riseThresh = Math.max(meanRise * 2.5, maxRise * 0.30, maxSub * 0.085);

  const isImpulseKickAt = (onsetF: number): boolean => {
    const peakSearch = Math.min(numFrames - 1, onsetF + Math.max(4, Math.round(0.036 / hopSec)));
    let peakSub = 0;
    let peakF = onsetF;
    for (let j = onsetF; j <= peakSearch; j++) {
      if (envSubSmooth[j] > peakSub) {
        peakSub = envSubSmooth[j];
        peakF = j;
      }
    }
    if (peakSub < maxSub * 0.25) return false;

    // Pre-onset sub baseline (look back 10..25 ms before onset)
    let preSub = 0;
    let preCnt = 0;
    const p0 = Math.max(0, onsetF - preFloorLag);
    const p1 = Math.max(0, onsetF - 1);
    for (let j = p0; j <= p1; j++) {
      preSub += envSubSmooth[j];
      preCnt++;
    }
    preSub = preCnt > 0 ? preSub / preCnt : 0;

    // Check high-frequency click burst aligned with onset (-2..+6 frames => -5..+15 ms)
    let clickPeak = 0;
    const c0 = Math.max(0, onsetF - 2);
    const c1 = Math.min(numFrames - 1, onsetF + Math.max(3, Math.round(0.015 / hopSec)));
    for (let j = c0; j <= c1; j++) {
      if (envClick[j] > clickPeak) clickPeak = envClick[j];
    }
    const clickBefore = onsetF >= 4 ? envClick[onsetF - 4] : 0;
    const hasKickClick =
      clickPeak > Math.max(maxClick * 0.20, peakSub * 0.14) &&
      clickPeak > clickBefore * 1.65;

    // Check pitch sweep right around attack
    let maxSweep = 0;
    const s0 = Math.max(0, onsetF - 1);
    const s1 = Math.min(numFrames - 1, peakF + 2);
    for (let j = s0; j <= s1; j++) {
      if (pitchDropScore[j] > maxSweep) maxSweep = pitchDropScore[j];
    }
    const hasSweep = maxSweep >= 0.28;

    // Verify impulsive decay using post-peak MEAN (not single-frame min!)
    // so brief phase dips inside a sidechained rumble swell NEVER fake kick decay (HT-3).
    const lateStart = Math.min(numFrames - 1, peakF + Math.round(0.070 / hopSec));
    const lateEnd = Math.min(numFrames - 1, peakF + Math.round(0.145 / hopSec));
    let lateSum = 0;
    let lateCnt = 0;
    let laterMax = peakSub;
    for (let j = lateStart; j <= lateEnd; j++) {
      lateSum += envSubSmooth[j];
      lateCnt++;
      if (envSubSmooth[j] > laterMax) laterMax = envSubSmooth[j];
    }
    const lateMean = lateCnt > 0 ? lateSum / lateCnt : peakSub;
    const jump = Math.max(EPS, peakSub - preSub);
    // Dimensionless excess decay: how much of its own pre-to-peak attack jump decays within 70–145 ms.
    // Handles both clean kicks and bus-compressed club drops with heavy rumble underneath,
    // while decisively rejecting sustained sidechained rumble swells (HT-3).
    const excessDecayFrac = (peakSub - lateMean) / jump;
    // Cleanly reject non-decaying swells (HT-3), while accepting:
    //  (a) standard impulsive kicks (lateMean <= 0.78 * peakSub), OR
    //  (b) bus-compressed loud club kicks sitting over a high rumble floor (strong peak + >= 30% excess decay + balanced click).
    const balancedKickClick = hasKickClick && clickPeak <= peakSub * 1.35;
    const isCompressedClubKick =
      peakSub >= maxSub * 0.45 &&
      peakSub >= preSub * 1.42 &&
      excessDecayFrac >= 0.30 &&
      (balancedKickClick || hasSweep);
    const doesDecay =
      peakF < numFrames - 8
        ? lateMean <= peakSub * 0.78 || isCompressedClubKick
        : true;
    const keepsClimbingSwell = laterMax > peakSub * 1.10 && !(balancedKickClick && hasSweep);
    if (keepsClimbingSwell) return false;

    // Attack steepness relative to jump from pre-onset floor to peak
    const isSteepJump =
      onsetF === 0
        ? peakSub >= maxSub * 0.45 && (doesDecay || (balancedKickClick && hasSweep))
        : peakSub >= preSub * 1.40 && jump >= maxSub * 0.18;

    // Reject pure gradual swells lacking steep jump, click, and pitch sweep
    if (!isSteepJump && !(balancedKickClick && hasSweep)) return false;
    // Reject non-decaying swells unless BOTH balanced kick click AND falling pitch sweep confirm a kick
    if (!doesDecay && !(balancedKickClick && hasSweep)) return false;

    // Reject pure snare/clap unless it actually carries a real sub peak jump
    const notPureSnare = snareDominance[peakF] < 0.72 || peakSub >= maxSub * 0.45;
    const monoOk = envSubMono[peakF] >= 0.56 || envSubMono[onsetF] >= 0.56;
    return (monoOk || hasSweep) && notPureSnare;
  };

  const kickOnsetFrames: number[] = [];
  let lastOnset = -minGapFrames;
  // Beat 1 at t=0 only if it actually behaves like a kick impulse (NOT a sustained rumble or rolling bass!)
  if (envSubSmooth[0] >= maxSub * 0.45 && isImpulseKickAt(0)) {
    kickOnsetFrames.push(0);
    lastOnset = 0;
  }
  for (let f = riseLag; f < numFrames - 1; f++) {
    const isPeak =
      subRise[f] >= riseThresh &&
      subRise[f] >= subRise[f - 1] &&
      subRise[f] >= subRise[f + 1];
    if (!isPeak || f - lastOnset < minGapFrames) continue;

    // Step back to true onset start (where the steep 10 ms rise began)
    const onsetF = Math.max(0, f - (riseLag >> 1));
    if (isImpulseKickAt(onsetF)) {
      kickOnsetFrames.push(onsetF);
      lastOnset = f;
    }
  }

  // Merge caller-supplied kick onset hints if present
  if (kickOnsetTimesSec && kickOnsetTimesSec.length > 0) {
    for (const sec of kickOnsetTimesSec) {
      const idx = clamp(Math.round(sec / hopSec), 0, numFrames - 1);
      if (!kickOnsetFrames.some((existing) => Math.abs(existing - idx) < Math.max(3, Math.round(0.05 / hopSec)))) {
        kickOnsetFrames.push(idx);
      }
    }
    kickOnsetFrames.sort((a, b) => a - b);
  }

  // Estimate global sustained sub baseline (28th percentile of active smoothed sub frames)
  const activeSubs: number[] = [];
  for (let f = 0; f < numFrames; f += 2) {
    if (envSubSmooth[f] > 1e-4) activeSubs.push(envSubSmooth[f]);
  }
  activeSubs.sort((a, b) => a - b);
  const subFloorEst = activeSubs.length > 0 ? activeSubs[Math.floor(activeSubs.length * 0.28)] : 0;

  // Build adaptive Kick Attack (~20 ms) & Kick Body envelopes on RIPPLE-FREE envSubSmooth!
  const kickAttackEnv = new Float32Array(numFrames);
  const kickBodyEnv = new Float32Array(numFrames);
  const attackTailFrames = Math.max(4, Math.round(0.020 / hopSec)); // ~20 ms crisp click window
  const maxBodyFrames = Math.max(12, Math.round(0.20 / hopSec)); // upper safety cap 200 ms

  for (let oIdx = 0; oIdx < kickOnsetFrames.length; oIdx++) {
    const startF = kickOnsetFrames[oIdx];
    const nextOnset = oIdx + 1 < kickOnsetFrames.length ? kickOnsetFrames[oIdx + 1] : numFrames;

    // Look slightly ahead to align peak crest
    let peakSub = envSubSmooth[startF];
    let peakF = startF;
    const peakSearch = Math.min(numFrames - 1, startF + Math.max(3, Math.round(0.032 / hopSec)));
    for (let j = startF; j <= peakSearch; j++) {
      if (envSubSmooth[j] > peakSub) {
        peakSub = envSubSmooth[j];
        peakF = j;
      }
    }

    // Tight attack window centered on onset -> peak + 20 ms
    const atkStart = Math.max(0, startF - 2);
    const atkEnd = Math.min(numFrames - 1, peakF + attackTailFrames);
    const atkStrength = clamp(
      (0.75 + 0.25 * pitchDropScore[startF]) * (1 - 0.50 * snareDominance[startF]),
      0.35,
      1.0
    );
    for (let j = atkStart; j <= atkEnd; j++) {
      const dist = j <= peakF ? 0 : (j - peakF) / Math.max(1, attackTailFrames);
      const w = atkStrength * (1 - dist * dist);
      if (w > kickAttackEnv[j]) kickAttackEnv[j] = w;
    }

    // Adaptive body decay: follows actual ripple-free sub energy drop back toward floor / sidechain swell!
    const bodyEnd = Math.min(numFrames - 1, Math.min(nextOnset - 1, peakF + maxBodyFrames));
    const stopFloor = Math.max(subFloorEst * 1.12, peakSub * 0.16);
    const minHoldFrames = Math.max(8, Math.round(0.068 / hopSec)); // hold at least ~68 ms around kick peak
    let minSeen = peakSub;
    let bodyActive = 1.0;
    const fastRelease = Math.exp(-hopSec / 0.028); // ~28 ms smooth release on sidechain swell / rolling bass reentry
    const tailDecay = Math.exp(-hopSec / 0.052);   // ~52 ms smooth tail drop below floor

    for (let j = Math.max(0, startF - 2); j <= bodyEnd; j++) {
      if (j > peakF) {
        const cur = envSubSmooth[j];
        if (cur < minSeen) minSeen = cur;
        const pastHold = j - peakF >= minHoldFrames;
        // Detect rumble / rolling bass swelling back up after kick dip
        if (pastHold && cur > minSeen * 1.20 && cur > stopFloor) {
          bodyActive *= fastRelease;
        } else if (cur <= stopFloor) {
          bodyActive *= tailDecay;
        } else {
          const aboveFloor = clamp((cur - subFloorEst * 0.70) / (peakSub - subFloorEst * 0.70 + EPS), 0, 1);
          bodyActive = Math.max(0.24, Math.min(bodyActive, 0.34 + 0.66 * aboveFloor));
        }
      }
      // Sub-band kick body MUST NOT be suppressed by high-frequency snare/clap click!
      const w = bodyActive * clamp(envSubMono[j] * 1.12, 0, 1);
      if (w > kickBodyEnv[j]) kickBodyEnv[j] = w;
    }
  }

  // Rumble / sustained bass activity on ripple-free envSubSmooth
  const rumbleEnv = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const subPresence = smoothstep(Math.max(1e-5, meanSub * 0.15), Math.max(2e-5, meanSub * 0.75), envSubSmooth[f]);
    rumbleEnv[f] = clamp(subPresence * (1 - 0.88 * kickBodyEnv[f]), 0, 1);
  }

  return {
    hopSamples,
    hopSec,
    numFrames,
    kickBodyEnv,
    kickAttackEnv,
    pitchDropScore,
    snareDominance,
    rumbleEnv,
    detectedKickOnsets: kickOnsetFrames.length,
  };
}

function sampleEnv(env: Float32Array, hopSec: number, timeSec: number): number {
  if (env.length === 0) return 0;
  const pos = timeSec / hopSec;
  const i0 = clamp(Math.floor(pos), 0, env.length - 1);
  const i1 = Math.min(env.length - 1, i0 + 1);
  const frac = clamp(pos - i0, 0, 1);
  return env[i0] * (1 - frac) + env[i1] * frac;
}

function computeWaveformPeaks(l: Float32Array, r: Float32Array, buckets = 160): number[] {
  const len = l.length;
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
      const m = 0.5 * (l[i] + r[i]);
      sum += m * m;
      cnt++;
    }
    const v = Math.sqrt(sum / Math.max(1, cnt));
    if (v > maxVal) maxVal = v;
    raw.push(v);
  }
  return raw.map((v) => Number(clamp(v / maxVal, 0, 1).toFixed(3)));
}

function computeStemStats(
  id: SeparatedStemId,
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  origEnergy: number
): SeparatedStemStats {
  const n = left.length;
  let sumL2 = 0, sumR2 = 0, sumLR = 0, peak = 0;
  const alphaLow = 1 - Math.exp((-2 * Math.PI * 160) / Math.max(1000, sampleRate));
  const alphaHigh = 1 - Math.exp((-2 * Math.PI * 2000) / Math.max(1000, sampleRate));
  let lp1 = 0, hp1 = 0, lowE = 0, highE = 0, monoE = 0;

  for (let i = 0; i < n; i++) {
    const l = left[i], r = right[i];
    const al = Math.abs(l), ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
    sumL2 += l * l;
    sumR2 += r * r;
    sumLR += l * r;
    const m = 0.5 * (l + r);
    monoE += m * m;
    lp1 += alphaLow * (m - lp1);
    hp1 += alphaHigh * (m - hp1);
    const hi = m - hp1;
    lowE += lp1 * lp1;
    highE += hi * hi;
  }

  const rms = Math.sqrt((sumL2 + sumR2) / (2 * Math.max(1, n)));
  const rmsDbfs = Number(Math.max(-120, 20 * Math.log10(rms + 1e-12)).toFixed(1));
  const peakDbfs = Number(Math.max(-120, 20 * Math.log10(peak + 1e-12)).toFixed(1));
  const crestFactorDb = Number(Math.max(0, peakDbfs - rmsDbfs).toFixed(1));
  const corr = sumL2 > EPS && sumR2 > EPS ? sumLR / Math.sqrt(sumL2 * sumR2) : 0;
  // Strictly normalized against ORIGINAL track energy (never inflated by hiding residual!)
  const energySharePct = Number(
    clamp(((sumL2 + sumR2) / Math.max(EPS, origEnergy)) * 100, 0, 100).toFixed(1)
  );

  return {
    id,
    label: STEM_META_REFINED[id].label,
    roleDescription: STEM_META_REFINED[id].roleDescription,
    rmsDbfs,
    peakDbfs,
    crestFactorDb,
    energySharePct,
    stereoCorrelation: Number(clamp(corr, -1, 1).toFixed(2)),
    lowBandRatioPct: Number(clamp((lowE / (monoE + EPS)) * 100, 0, 100).toFixed(1)),
    highBandRatioPct: Number(clamp((highE / (monoE + EPS)) * 100, 0, 100).toFixed(1)),
    waveformPeaks: computeWaveformPeaks(left, right),
  };
}

/**
 * Computes harmonic comb strength at bin `k` by checking integer overtone / sub-harmonic alignment.
 * Distinguishes tonal & percussive synths (plucks, FM stabs, acid) from unpitched noise/drums.
 */
function computeHarmonicCombAtBin(mag: Float32Array, k: number, maxBin: number): number {
  const mk = mag[k];
  if (mk < 1e-6) return 0;

  let localSum = 0;
  let localCnt = 0;
  const lo = Math.max(1, k - 4);
  const hi = Math.min(maxBin - 1, k + 4);
  for (let i = lo; i <= hi; i++) {
    if (i !== k) {
      localSum += mag[i];
      localCnt++;
    }
  }
  const localMean = localSum / Math.max(1, localCnt);
  // Tonal peak prominence relative to immediate neighbors
  const prominence = smoothstep(1.35, 3.8, mk / (localMean + EPS));

  // Verify at least one harmonic (2k, 3k) or sub-harmonic (k/2, k/3) co-occurs
  let support = 0;
  let checks = 0;
  for (const mult of [2, 3, 0.5, 1 / 3]) {
    const tk = Math.round(k * mult);
    if (tk >= 2 && tk < maxBin - 1) {
      const nbPeak = Math.max(mag[tk - 1], mag[tk], mag[tk + 1]);
      if (nbPeak > localMean * 1.15) support += smoothstep(1.15, 2.8, nbPeak / (localMean + EPS));
      checks++;
    }
  }
  const comb = checks > 0 ? support / checks : 0;
  return clamp(0.55 * prominence + 0.45 * comb, 0, 1);
}

/**
 * Refined 6-Stem DSP Separator with decoupled evidence scores and explicit Residual channel r(t).
 *
 * Guarantees:
 * - `original = kick + bass + drums + vocals + synths + ambience + residual`
 * - `residual = lowResidual + midHighResidual` (never blindly dumped into bass or ambience!)
 * - Identical sample count, sample rate, stereo channel alignment, zero extra latency.
 * - Fixed reusable Float32Array working buffers & O(1) sliding ring buffer for full-track efficiency.
 */
export function separateAudioRefinedDsp(
  chL: Float32Array,
  chR: Float32Array | undefined,
  sampleRate: number,
  options: RefinedDspOptions = {}
): RefinedDspDetailedResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const isStereo = Boolean(chR && chR.length === chL.length);
  const origLen = chL.length;
  let hasNonFiniteL = false;
  let hasNonFiniteR = false;
  for (let i = 0; i < origLen; i++) {
    if (!Number.isFinite(chL[i])) {
      hasNonFiniteL = true;
      break;
    }
  }
  if (isStereo && chR) {
    for (let i = 0; i < origLen; i++) {
      if (!Number.isFinite(chR[i])) {
        hasNonFiniteR = true;
        break;
      }
    }
  }
  let srcL = chL;
  if (hasNonFiniteL) {
    srcL = new Float32Array(origLen);
    for (let i = 0; i < origLen; i++) srcL[i] = Number.isFinite(chL[i]) ? chL[i] : 0;
  }
  let srcR = isStereo && chR ? chR : srcL;
  if (isStereo && chR && hasNonFiniteR) {
    srcR = new Float32Array(origLen);
    for (let i = 0; i < origLen; i++) srcR[i] = Number.isFinite(chR[i]) ? chR[i] : 0;
  }

  const presetId: SeparationPresetId = options.preset ?? 'hard-techno';
  const preset = SEPARATION_PRESETS[presetId];
  const lowSplitHz = clamp(options.lowSplitHz ?? preset.lowSplitHz, 90, 240);
  const hpssMargin = clamp(options.hpssMargin ?? preset.hpssMargin, 1.05, 3.5);
  const wienerPower = clamp(options.wienerPower ?? preset.wienerPower, 1.0, 4.0);
  const resCfg: ResidualDecisionConfig = {
    minConfidence: options.residualConfig?.minConfidence ?? DEFAULT_RESIDUAL_DECISION_CONFIG.minConfidence,
    minMargin: options.residualConfig?.minMargin ?? DEFAULT_RESIDUAL_DECISION_CONFIG.minMargin,
    softSlope: options.residualConfig?.softSlope ?? DEFAULT_RESIDUAL_DECISION_CONFIG.softSlope,
  };
  const report = options.onProgress ?? (() => {});
  const shouldCancel = options.shouldCancel;
  const checkCancelled = () => {
    if (shouldCancel?.()) throw new SeparationCancelledError();
  };
  checkCancelled();

  const kickL = new Float32Array(origLen);
  const kickR = new Float32Array(origLen);
  const bassL = new Float32Array(origLen);
  const bassR = new Float32Array(origLen);
  const drumsL = new Float32Array(origLen);
  const drumsR = new Float32Array(origLen);
  const vocalsL = new Float32Array(origLen);
  const vocalsR = new Float32Array(origLen);
  const synthsL = new Float32Array(origLen);
  const synthsR = new Float32Array(origLen);
  const ambienceL = new Float32Array(origLen);
  const ambienceR = new Float32Array(origLen);
  const lowResL = new Float32Array(origLen);
  const lowResR = new Float32Array(origLen);
  const midHighResL = new Float32Array(origLen);
  const midHighResR = new Float32Array(origLen);

  let origTotalEnergy = 0;
  for (let i = 0; i < origLen; i++) {
    origTotalEnergy += srcL[i] * srcL[i] + srcR[i] * srcR[i];
  }

  // Handle ultra-short buffers cleanly by routing to residual (honest unassigned)
  if (origLen < 256 || origTotalEnergy < 1e-12) {
    lowResL.set(srcL);
    lowResR.set(srcR);
    return finalizeRefinedResult({
      srcL, srcR, sampleRate, isStereo, origTotalEnergy,
      kickL, kickR, bassL, bassR, drumsL, drumsR, vocalsL, vocalsR, synthsL, synthsR, ambienceL, ambienceR,
      lowResL, lowResR, midHighResL, midHighResR,
      lowFft: 1024, highFft: 1024, lowSplitHz, hpssMargin, wienerPower, presetId,
      detectedKickOnsets: 0, onsetHopMs: 2.5, startMs: t0,
      stemConfAccum: zeroConfAccum(),
      estimatedPeakWorkingBytes: origLen * 4 * 16,
    });
  }

  report(5, 'Zero-phase crossover & high-resolution onset analysis...');

  // 1. Exact zero-phase crossover: lowIn + highIn === src bit-tight
  const lowInL = zeroPhaseButterworthLowpass(srcL, sampleRate, lowSplitHz);
  const lowInR = isStereo ? zeroPhaseButterworthLowpass(srcR, sampleRate, lowSplitHz) : lowInL;
  const highInL = new Float32Array(origLen);
  const highInR = isStereo ? new Float32Array(origLen) : highInL;
  for (let i = 0; i < origLen; i++) {
    highInL[i] = srcL[i] - lowInL[i];
    if (isStereo) highInR[i] = srcR[i] - lowInR[i];
  }

  // 2. High-resolution time-domain kick/onset/pitch-sweep/rumble analyzer (~2.5 ms hop!)
  const hr = analyzeHighResKickAndBassFeatures(
    srcL, srcR, lowInL, lowInR, sampleRate, isStereo, options.kickOnsetTimesSec
  );

  // Decoupled STFT resolutions:
  // - Low-band: 4096-pt (11.7 Hz spacing @ 48 kHz) resolves 52 Hz kick vs 58 Hz rumble!
  // - High-band: 2048-pt (23.4 Hz spacing, 21.3 ms hop @ 48 kHz) keeps mid/high transients crisp.
  const lowFft = origLen >= 4096 ? 4096 : origLen >= 2048 ? 2048 : 1024;
  const highFft = origLen >= 2048 ? 2048 : 1024;
  const lowHop = lowFft >> 1;
  const highHop = highFft >> 1;
  const lowWin = makeSineWindow(lowFft);
  const win = makeSineWindow(highFft);
  const lowPad = lowHop;
  const pad = highHop;
  const lowTotalPadded = origLen + 2 * lowPad;
  const lowNumFrames = Math.max(1, Math.ceil((lowTotalPadded - lowFft) / lowHop) + 1);
  const totalPadded = origLen + 2 * pad;
  const numFrames = Math.max(1, Math.ceil((totalPadded - highFft) / highHop) + 1);
  const lowBins = (lowFft >> 1) + 1;
  const lowDf = sampleRate / lowFft;
  const bins = (highFft >> 1) + 1;
  const df = sampleRate / highFft;

  const lowActiveBins = Math.min(lowBins, Math.max(12, Math.ceil((lowSplitHz * 2.2) / lowDf)));

  // O(1) sliding ring buffer for low-band: 17 frames (~725 ms @ 4096/48 kHz) spans ~1.8–2.0 beats at 145–160 BPM
  const lhLow = 17;
  const halfLhLow = lhLow >> 1;
  const lpLow = 7;
  const halfLpLow = lpLow >> 1;

  const lowRingReL = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingImL = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingReR = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingImR = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingMag = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingCtr = Array.from({ length: lhLow }, () => new Float32Array(lowActiveBins));
  const lowRingKickBody = new Float32Array(lhLow);
  const lowRingRumble = new Float32Array(lhLow);

  const lfReL = new Float64Array(lowFft);
  const lfImL = new Float64Array(lowFft);
  const lfReR = new Float64Array(lowFft);
  const lfImR = new Float64Array(lowFft);
  const loReL = new Float64Array(lowFft);
  const loImL = new Float64Array(lowFft);
  const loReR = new Float64Array(lowFft);
  const loImR = new Float64Array(lowFft);

  const fReL = new Float64Array(highFft);
  const fImL = new Float64Array(highFft);
  const fReR = new Float64Array(highFft);
  const fImR = new Float64Array(highFft);
  const oReL = new Float64Array(highFft);
  const oImL = new Float64Array(highFft);
  const oReR = new Float64Array(highFft);
  const oImR = new Float64Array(highFft);

  const scratchLow = new Float32Array(Math.max(lhLow, lpLow));
  const mKickLow = new Float32Array(lowActiveBins);
  const mBassLow = new Float32Array(lowActiveBins);
  const mResLow = new Float32Array(lowActiveBins);

  // Per-stem energy-weighted confidence accumulators
  const stemConfAccum = zeroConfAccum();

  report(20, 'Low-band refined separation (4096-pt kick vs. rumble vs. lowResidual)...');

  const analyzeLowSlot = (frameIdx: number, slot: number) => {
    const offset = frameIdx * lowHop;
    const rL = lowRingReL[slot];
    const iL = lowRingImL[slot];
    const rR = lowRingReR[slot];
    const iR = lowRingImR[slot];
    const mag = lowRingMag[slot];
    const ctr = lowRingCtr[slot];
    if (frameIdx < 0 || frameIdx >= lowNumFrames) {
      rL.fill(0); iL.fill(0); rR.fill(0); iR.fill(0); mag.fill(0); ctr.fill(0);
      lowRingKickBody[slot] = 0;
      lowRingRumble[slot] = 0;
      return;
    }
    for (let i = 0; i < lowFft; i++) {
      const idx = offset + i - lowPad;
      const w = lowWin[i];
      if (idx >= 0 && idx < origLen) {
        lfReL[i] = lowInL[idx] * w;
        lfReR[i] = lowInR[idx] * w;
      } else {
        lfReL[i] = 0;
        lfReR[i] = 0;
      }
      lfImL[i] = 0;
      lfImR[i] = 0;
    }
    fftRadix2(lfReL, lfImL);
    fftRadix2(lfReR, lfImR);
    const frameTimeSec = (offset + lowHop - lowPad) / sampleRate;
    const kb = sampleEnv(hr.kickBodyEnv, hr.hopSec, frameTimeSec);
    const rb = sampleEnv(hr.rumbleEnv, hr.hopSec, frameTimeSec);
    lowRingKickBody[slot] = kb;
    lowRingRumble[slot] = rb;

    for (let k = 0; k < lowActiveBins; k++) {
      const rl = lfReL[k], il = lfImL[k], rr = lfReR[k], ir = lfImR[k];
      rL[k] = rl; iL[k] = il; rR[k] = rr; iR[k] = ir;
      const m = Math.sqrt(0.5 * (rl * rl + il * il + rr * rr + ir * ir));
      mag[k] = m;
      const mRe = 0.5 * (rl + rr), mIm = 0.5 * (il + ir);
      const sRe = 0.5 * (rl - rr), sIm = 0.5 * (il - ir);
      const pM = mRe * mRe + mIm * mIm;
      const pS = sRe * sRe + sIm * sIm;
      ctr[k] = pM / (pM + pS + EPS);
    }
  };

  for (let i = 0; i < lhLow; i++) {
    analyzeLowSlot(i - halfLhLow, i);
  }

  for (let t = 0; t < lowNumFrames; t++) {
    if ((t & 15) === 0) checkCancelled();
    const cSlot = (t + halfLhLow) % lhLow;
    const rL = lowRingReL[cSlot];
    const iL = lowRingImL[cSlot];
    const rR = lowRingReR[cSlot];
    const iR = lowRingImR[cSlot];
    const cMag = lowRingMag[cSlot];
    const cCtr = lowRingCtr[cSlot];
    const frameTimeSec = (t * lowHop + lowHop - lowPad) / sampleRate;
    const gKickBody = sampleEnv(hr.kickBodyEnv, hr.hopSec, frameTimeSec);
    const gKickAtk = sampleEnv(hr.kickAttackEnv, hr.hopSec, frameTimeSec);
    const gPitchDrop = sampleEnv(hr.pitchDropScore, hr.hopSec, frameTimeSec);
    const gRumble = sampleEnv(hr.rumbleEnv, hr.hopSec, frameTimeSec);

    // Compute per-bin low-band independent Kick vs Bass scores + explicit lowResidual
    // Coherent mono low-end is softly partitioned between Kick and Bass (zero double-punishment dump!);
    // lowResidual strictly captures diffuse stereo / genuinely unclassifiable low-end energy.
    for (let k = 0; k < lowActiveBins; k++) {
      const f = k * lowDf;
      const mNow = cMag[k];

      // Strict off-kick baseline median: exclude kick-body frames so 4-on-the-floor kicks NEVER contaminate H!
      let cntH = 0;
      for (let s = 0; s < lhLow; s++) {
        if (lowRingKickBody[s] < 0.38) {
          scratchLow[cntH++] = lowRingMag[s][k];
        }
      }
      const H = cntH > 0 ? insertionMedian(scratchLow, cntH) : mNow * 0.45;

      let cntP = 0;
      const k0 = Math.max(0, k - halfLpLow);
      const k1 = Math.min(lowActiveBins - 1, k + halfLpLow);
      for (let kk = k0; kk <= k1; kk++) scratchLow[cntP++] = cMag[kk];
      const P = insertionMedian(scratchLow, cntP);

      const hpssPerc = Math.pow(P + EPS, wienerPower) / (Math.pow(H + EPS, wienerPower) + Math.pow(P + EPS, wienerPower) + EPS);
      const hpssHarm = 1 - hpssPerc;

      const ctr = cCtr[k];
      const monoOk = isStereo ? smoothstep(0.32, 0.78, ctr) : 1.0;

      const localFloorRatio = clamp(H / (mNow + EPS), 0, 1);
      const localExcessRatio = clamp((mNow - H * 0.88) / (mNow + EPS), 0, 1);
      const kickDominance = clamp(Math.max(gKickBody, gKickAtk), 0, 1);

      // Kick low evidence: preserve full punchy body + upper kick punch up to ~250 Hz
      const kickBand = smoothstep(22, 38, f) * (1 - smoothstep(160, 260, f));
      const kickRaw =
        0.52 * kickDominance +
        0.24 * Math.max(localExcessRatio, hpssPerc) +
        0.14 * gKickAtk +
        0.10 * gPitchDrop;
      const kickScore = clamp(kickBand * monoOk * kickRaw, 0, 1);

      // Bass / Rumble low evidence: continuous outside kick body, smoothly suppressed during active kick!
      const bassBand = smoothstep(20, 34, f) * (1 - smoothstep(Math.max(135, lowSplitHz * 1.05), lowSplitHz * 1.85, f));
      const highLowTomPenalty = f > 105 && gRumble < 0.22 && hpssPerc > 0.56 && localFloorRatio < 0.30 ? 0.45 : 1.0;
      const bassRaw =
        (1 - 0.82 * kickDominance) *
        (0.42 * hpssHarm + 0.34 * Math.max(gRumble, 1 - kickDominance) + 0.24 * localFloorRatio);
      const bassScore = clamp(bassBand * bassRaw * highLowTomPenalty, 0, 1);

      const pairSum = kickScore + bassScore;
      let wKick = 0;
      let wBass = 0;
      let wRes = 0;
      let cellConf = 0;

      if (pairSum > EPS && (kickBand > 0.01 || bassBand > 0.01)) {
        // Reserve lowResidual for genuinely diffuse stereo (< 150 Hz wide FX) or very low evidence
        const bandSupport = Math.max(kickBand, bassBand);
        const coherenceGate = isStereo ? smoothstep(0.20, 0.55, ctr) : 1.0;
        const wk = Math.pow(kickScore + EPS, wienerPower);
        const wb = Math.pow(bassScore + EPS, wienerPower);
        const normSum = wk + wb + EPS;
        const rKick = wk / normSum;
        const rBass = wb / normSum;
        const sepMargin = Math.abs(rKick - rBass);
        cellConf = clamp(0.55 * Math.max(rKick, rBass) + 0.45 * coherenceGate * bandSupport, 0, 1);
        // Only route a small soft fraction to lowResidual when mono coherence fails OR kick/bass are nearly dead-tied
        const tieAmb = (1 - smoothstep(0.05, 0.24, sepMargin)) * kickDominance * 0.28;
        const keepMono = clamp(coherenceGate * (1 - tieAmb), 0, 1);
        wKick = rKick * keepMono;
        wBass = rBass * keepMono;
        wRes = clamp(1 - (wKick + wBass), 0, 1);
      } else {
        wRes = 1;
        cellConf = 0;
      }

      mKickLow[k] = wKick;
      mBassLow[k] = wBass;
      mResLow[k] = wRes;

      const binPower = mNow * mNow;
      if (binPower > 1e-10) {
        accumConf(stemConfAccum.kick, binPower * mKickLow[k], cellConf, kickDominance, wRes);
        accumConf(stemConfAccum.bass, binPower * mBassLow[k], cellConf, 1 - kickDominance, wRes);
      }
    }

    const offset = t * lowHop;
    applyLowMask(rL, iL, rR, iR, mKickLow, lowActiveBins, loReL, loImL, loReR, loImR, lowWin, kickL, kickR, offset, lowPad, origLen);
    applyLowMask(rL, iL, rR, iR, mBassLow, lowActiveBins, loReL, loImL, loReR, loImR, lowWin, bassL, bassR, offset, lowPad, origLen);
    applyLowMask(rL, iL, rR, iR, mResLow, lowActiveBins, loReL, loImL, loReR, loImR, lowWin, lowResL, lowResR, offset, lowPad, origLen);

    analyzeLowSlot(t + halfLhLow + 1, t % lhLow);
  }

  // Exact sample-level accounting: ANY remainder in lowIn (e.g., > lowActiveBins) goes to lowResidual, NOT bass!
  for (let i = 0; i < origLen; i++) {
    lowResL[i] += lowInL[i] - (kickL[i] + bassL[i] + lowResL[i]);
    if (isStereo) {
      lowResR[i] += lowInR[i] - (kickR[i] + bassR[i] + lowResR[i]);
    } else {
      lowResR[i] = lowResL[i];
    }
  }

  // ============================================================================
  // 3. MID/HIGH-BAND REFINED SEPARATION (6 Independent Evidence Scores + Residual!)
  // ============================================================================
  report(50, 'Mid/high-band classification (independent 6-stem evidence + residual)...');

  const lhHigh = 11; // ~235 ms @ 48 kHz (crisper for arps, vocal phrasing, stabs)
  const halfLhHigh = lhHigh >> 1;
  const lpHigh = Math.max(5, Math.min(bins - 2, 15) | 1);
  const halfLpHigh = lpHigh >> 1;

  const ringReL = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringImL = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringReR = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringImR = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringMag = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringCtr = Array.from({ length: lhHigh }, () => new Float32Array(bins));
  const ringVocalBandRms = new Float32Array(lhHigh);
  const ringHiCentroid = new Float32Array(lhHigh);

  const scratchHigh = new Float32Array(Math.max(lhHigh, lpHigh));
  const mKickTok = new Float32Array(bins);
  const mBassHarm = new Float32Array(bins);
  const mDrums = new Float32Array(bins);
  const mVocals = new Float32Array(bins);
  const mSynths = new Float32Array(bins);
  const mAmb = new Float32Array(bins);
  const mResHigh = new Float32Array(bins);

  // Precomputed smooth spectral shapes (no flat box windows!)
  const kickTokCurve = new Float32Array(bins);
  const bassHarmCurve = new Float32Array(bins);
  const vocalFormantCurve = new Float32Array(bins);
  for (let k = 0; k < bins; k++) {
    const f = k * df;
    kickTokCurve[k] = smoothstep(130, 260, f) * (1 - smoothstep(2200, 4600, f));
    bassHarmCurve[k] = smoothstep(Math.max(90, lowSplitHz * 0.8), lowSplitHz * 1.15, f) * (1 - smoothstep(240, 390, f));
    // Smooth formant-centered envelope peaking around 450–2600 Hz (still only one feature among 4!)
    vocalFormantCurve[k] = smoothstep(160, 340, f) * (1 - smoothstep(3200, 5800, f));
  }

  const analyzeHighSlot = (frameIdx: number, slot: number) => {
    const offset = frameIdx * highHop;
    const rL = ringReL[slot];
    const iL = ringImL[slot];
    const rR = ringReR[slot];
    const iR = ringImR[slot];
    const mag = ringMag[slot];
    const ctr = ringCtr[slot];
    if (frameIdx < 0 || frameIdx >= numFrames) {
      rL.fill(0); iL.fill(0); rR.fill(0); iR.fill(0); mag.fill(0); ctr.fill(0);
      ringVocalBandRms[slot] = 0;
      ringHiCentroid[slot] = 0;
      return;
    }
    for (let i = 0; i < highFft; i++) {
      const idx = offset + i - pad;
      const w = win[i];
      if (idx >= 0 && idx < origLen) {
        fReL[i] = highInL[idx] * w;
        fReR[i] = highInR[idx] * w;
      } else {
        fReL[i] = 0;
        fReR[i] = 0;
      }
      fImL[i] = 0;
      fImR[i] = 0;
    }
    fftRadix2(fReL, fImL);
    fftRadix2(fReR, fImR);

    let vocEnergy = 0;
    let hiNum = 0;
    let hiDen = 0;
    for (let k = 0; k < bins; k++) {
      const rl = fReL[k], il = fImL[k], rr = fReR[k], ir = fImR[k];
      rL[k] = rl; iL[k] = il; rR[k] = rr; iR[k] = ir;
      const m = Math.sqrt(0.5 * (rl * rl + il * il + rr * rr + ir * ir));
      mag[k] = m;
      const mRe = 0.5 * (rl + rr), mIm = 0.5 * (il + ir);
      const sRe = 0.5 * (rl - rr), sIm = 0.5 * (il - ir);
      const pM = mRe * mRe + mIm * mIm;
      const pS = sRe * sRe + sIm * sIm;
      ctr[k] = pM / (pM + pS + EPS);

      const f = k * df;
      if (f >= 300 && f <= 3400) vocEnergy += m * m;
      if (f >= 900) {
        hiNum += f * m;
        hiDen += m;
      }
    }
    ringVocalBandRms[slot] = Math.sqrt(vocEnergy);
    ringHiCentroid[slot] = hiDen > EPS ? hiNum / hiDen : 0;
  };

  for (let i = 0; i < lhHigh; i++) {
    analyzeHighSlot(i - halfLhHigh, i);
  }

  let lastPct = 50;
  const frameScores: Record<SeparatedStemId, number> = {
    kick: 0, bass: 0, drums: 0, vocals: 0, synths: 0, ambience: 0,
  };

  for (let t = 0; t < numFrames; t++) {
    if ((t & 15) === 0) checkCancelled();
    const cSlot = (t + halfLhHigh) % lhHigh;
    const cReL = ringReL[cSlot];
    const cImL = ringImL[cSlot];
    const cReR = ringReR[cSlot];
    const cImR = ringImR[cSlot];
    const cMag = ringMag[cSlot];
    const cCtr = ringCtr[cSlot];

    const frameTimeSec = (t * highHop + highHop - pad) / sampleRate;
    const gKickAtk = sampleEnv(hr.kickAttackEnv, hr.hopSec, frameTimeSec);
    const gKickBody = sampleEnv(hr.kickBodyEnv, hr.hopSec, frameTimeSec);
    const gSnare = sampleEnv(hr.snareDominance, hr.hopSec, frameTimeSec);
    const gRumble = sampleEnv(hr.rumbleEnv, hr.hopSec, frameTimeSec);

    // Compute frame-level FX riser trend (upward centroid movement + rising vocal-independent broadband level)
    const prevSlot = (t + halfLhHigh - 3 + lhHigh) % lhHigh;
    const nextSlot = (t + halfLhHigh + 3) % lhHigh;
    const centroidSlope = ringHiCentroid[nextSlot] - ringHiCentroid[prevSlot];
    const riserTrend = smoothstep(80, 650, centroidSlope);

    // Compute vocal-band envelope modulation depth over ~235 ms window (speech/singing exhibits ~3–8 Hz modulation!)
    let vMean = 0;
    let vMax = 0;
    let vMin = Infinity;
    for (let s = 0; s < lhHigh; s++) {
      const v = ringVocalBandRms[s];
      vMean += v;
      if (v > vMax) vMax = v;
      if (v < vMin) vMin = v;
    }
    vMean /= lhHigh;
    const modDepth = vMean > 1e-6 ? clamp((vMax - vMin) / (vMean * 1.8 + EPS), 0, 1) : 0;
    // Sweet spot for syllabic modulation (flat drone ~ 0, impulse hit >> 1.5 capped)
    const syllabicModScore = smoothstep(0.14, 0.45, modDepth) * (1 - smoothstep(1.35, 2.2, (vMax / (vMean + EPS)) - 1));

    // Frame-level high-band spectral flatness (geomMean / arithMean) -> genuine noise/FX indicator
    let logSum = 0;
    let linSum = 0;
    let flatCnt = 0;
    const fFlatStart = Math.max(1, Math.floor(800 / df));
    const fFlatEnd = Math.min(bins - 1, Math.ceil(12000 / df));
    for (let k = fFlatStart; k <= fFlatEnd; k++) {
      const m = cMag[k] + 1e-7;
      logSum += Math.log(m);
      linSum += m;
      flatCnt++;
    }
    const frameFlatness = flatCnt > 0 ? clamp(Math.exp(logSum / flatCnt) / (linSum / flatCnt + EPS), 0, 1) : 0;

    for (let k = 0; k < bins; k++) {
      const f = k * df;
      const mNow = cMag[k];

      // Local horizontal (harmonic) & vertical (percussive) medians
      for (let s = 0; s < lhHigh; s++) scratchHigh[s] = ringMag[s][k];
      const H = insertionMedian(scratchHigh, lhHigh);

      let cntP = 0;
      const k0 = Math.max(0, k - halfLpHigh);
      const k1 = Math.min(bins - 1, k + halfLpHigh);
      for (let kk = k0; kk <= k1; kk++) scratchHigh[cntP++] = cMag[kk];
      const P = insertionMedian(scratchHigh, cntP);

      const hp = Math.pow(H + EPS, wienerPower);
      const pp = Math.pow(P + EPS, wienerPower);
      const harmRatio = hp / (hp + pp + EPS);
      const percRatio = pp / (hp + pp + EPS);
      const domRatio = H >= P ? (H + EPS) / (P + epsGuard(P)) : (P + EPS) / (H + epsGuard(H));
      const hpssClarity = smoothstep(1.05, hpssMargin, domRatio);

      // Local neighborhood flatness (distinguishes tonal peak from broadband noise/reverb at bin k)
      let lLog = 0, lLin = 0, lCnt = 0;
      const fn0 = Math.max(1, k - 4);
      const fn1 = Math.min(bins - 1, k + 4);
      for (let kk = fn0; kk <= fn1; kk++) {
        const mv = cMag[kk] + 1e-7;
        lLog += Math.log(mv);
        lLin += mv;
        lCnt++;
      }
      const localFlatness = lCnt > 0 ? clamp(Math.exp(lLog / lCnt) / (lLin / lCnt + EPS), 0, 1) : 0;

      // Per-bin temporal modulation depth across ring frames!
      // Steady mono leads have binModDepth ≈ 0 (stay in synths); syllabic/vibrato vocals pulse strongly!
      let bSum = 0;
      let bMax = 0;
      let bMin = Infinity;
      let activeFrames = 0;
      const activeThresh = Math.max(1e-6, mNow * 0.35);
      for (let s = 0; s < lhHigh; s++) {
        const mv = ringMag[s][k];
        bSum += mv;
        if (mv > bMax) bMax = mv;
        if (mv < bMin) bMin = mv;
        if (mv >= activeThresh) activeFrames++;
      }
      const bMean = bSum / lhHigh;
      const binModDepth = bMean > 1e-6 ? clamp((bMax - bMin) / (bMean + EPS), 0, 3.0) : 0;
      // Sweet spot for syllabic/vibrato vocal modulation (~0.35..1.8), strongly rejects steady leads (< 0.25)
      const binSyllabicScore =
        smoothstep(0.24, 0.72, binModDepth) * (1 - smoothstep(1.9, 2.8, binModDepth));
      const persistence = activeFrames / lhHigh;

      const ctr = cCtr[k];
      const sideWidth = isStereo ? clamp(1 - ctr, 0, 1) : 0;
      const harmComb = computeHarmonicCombAtBin(cMag, k, bins);

      // 1. KICK (Tok click only during tight ~18 ms verified kick attack, suppressed on snares!)
      frameScores.kick = clamp(
        gKickAtk *
          (isStereo ? smoothstep(0.55, 0.90, ctr) : 1.0) *
          kickTokCurve[k] *
          (0.45 + 0.55 * percRatio) *
          (1 - 0.85 * gSnare),
        0,
        1
      );

      // 2. BASS (Upper harmonics 2nd–4th only, strictly suppressed during kick attack & body!)
      const kickBodySuppress = Math.max(gKickAtk, gKickBody * 0.85);
      frameScores.bass = clamp(
        bassHarmCurve[k] *
          harmRatio *
          (0.35 + 0.65 * gRumble) *
          (1 - 0.82 * kickBodySuppress) *
          (isStereo ? smoothstep(0.42, 0.82, ctr) : 1.0),
        0,
        1
      );

      // 3. DRUMS & PERCUSSION (short, unpitched broadband percussive transients; excludes tonal/vibrato synths & sustained FX risers!)
      const shortDecayBonus = 1 - smoothstep(0.52, 0.85, persistence);
      const nonHarmonicBonus = 1 - 0.82 * harmComb;
      const notRiser = 1 - 0.78 * (riserTrend * smoothstep(0.48, 0.75, localFlatness) * persistence);
      const notKickTok = 1 - 0.85 * frameScores.kick;
      const snareBroadband = gSnare * smoothstep(0.24, 0.56, localFlatness);
      frameScores.drums = clamp(
        percRatio *
          (0.35 + 0.65 * shortDecayBonus) *
          nonHarmonicBonus *
          notRiser *
          notKickTok *
          (0.22 + 0.78 * smoothstep(0.18, 0.52, localFlatness) + 0.30 * snareBroadband),
        0,
        1
      );

      // 4. VOCALS / SAMPLES (honest DSP proxy using PER-BIN syllabic modulation so steady leads don't leak!)
      const stereoVocalPrior = isStereo ? 0.72 + 0.28 * smoothstep(0.28, 0.78, ctr) : 0.78;
      const effectiveMod = 0.75 * binSyllabicScore + 0.25 * syllabicModScore;
      frameScores.vocals = clamp(
        vocalFormantCurve[k] *
          harmRatio *
          effectiveMod *
          (1 - 0.65 * localFlatness) *
          (1 - 0.55 * gKickAtk) *
          stereoVocalPrior *
          (presetId === 'vocal-harmonic' ? 1.1 : 0.96),
        0,
        1
      );

      // 5. SYNTHS / LEADS (tonal steady harmonic ridges, vibrato/detuned tonal peaks OR percussive harmonic plucks/stabs/acid!)
      const percussiveSynthCue = smoothstep(0.30, 0.70, harmComb) * (1 - localFlatness * 0.85);
      const tonalPeakCue =
        (1 - smoothstep(0.18, 0.48, localFlatness)) *
        smoothstep(0.26, 0.68, persistence) *
        (0.55 + 0.45 * harmComb) *
        (1 - 0.35 * binSyllabicScore);
      const tonalRidgeCue =
        harmRatio *
        (1 - 0.55 * localFlatness) *
        smoothstep(0.30, 0.70, persistence) *
        (1 - 0.55 * binSyllabicScore);
      const notBassHarm = 1 - 0.65 * frameScores.bass;
      frameScores.synths = clamp(
        Math.max(tonalRidgeCue, percussiveSynthCue * 0.94, tonalPeakCue * 0.82) *
          (0.78 + 0.22 * sideWidth) *
          notBassHarm *
          (1 - 0.45 * frameScores.vocals),
        0,
        1
      );

      // 6. FX / ATMOSPHERE (INDEPENDENT evidence ONLY: risers, sweeps, sustained noise, diffuse stereo tails!)
      const sustainedNoiseCue = smoothstep(0.40, 0.70, localFlatness) * smoothstep(0.44, 0.82, persistence);
      const sweepCue = riserTrend * smoothstep(0.28, 0.60, frameFlatness) * smoothstep(0.32, 0.72, persistence);
      const diffuseStereoTail = isStereo
        ? smoothstep(0.36, 0.82, sideWidth) * smoothstep(0.42, 0.78, persistence) * (0.5 + 0.5 * localFlatness)
        : 0;
      frameScores.ambience = clamp(
        Math.max(sustainedNoiseCue * 0.94, sweepCue * 0.98, diffuseStereoTail * 0.90) *
          (1 - 0.5 * gKickAtk) *
          (1 - 0.45 * shortDecayBonus * percRatio),
        0,
        1
      );

      // Explicit Ambiguity / Residual Decision Gate -> NEVER dumps uncertain energy into bass or ambience!
      const cell = classifyTimeFrequencyCell(frameScores, resCfg);
      mKickTok[k] = cell.stemWeights.kick;
      mBassHarm[k] = cell.stemWeights.bass;
      mDrums[k] = cell.stemWeights.drums;
      mVocals[k] = cell.stemWeights.vocals;
      mSynths[k] = cell.stemWeights.synths;
      mAmb[k] = cell.stemWeights.ambience;
      mResHigh[k] = cell.residualWeight;

      const bp = mNow * mNow;
      if (bp > 1e-10) {
        accumConf(stemConfAccum.kick, bp * mKickTok[k], cell.confidence, 1 - gSnare, cell.residualWeight);
        accumConf(stemConfAccum.bass, bp * mBassHarm[k], cell.confidence, 1 - gKickAtk, cell.residualWeight);
        accumConf(stemConfAccum.drums, bp * mDrums[k], cell.confidence, shortDecayBonus, cell.residualWeight);
        accumConf(stemConfAccum.vocals, bp * mVocals[k], cell.confidence, syllabicModScore, cell.residualWeight);
        accumConf(stemConfAccum.synths, bp * mSynths[k], cell.confidence, hpssClarity, cell.residualWeight);
        accumConf(stemConfAccum.ambience, bp * mAmb[k], cell.confidence, Math.max(sustainedNoiseCue, sweepCue, diffuseStereoTail), cell.residualWeight);
      }
    }

    const offset = t * highHop;
    applyFullMask(cReL, cImL, cReR, cImR, mKickTok, bins, oReL, oImL, oReR, oImR, win, kickL, kickR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mBassHarm, bins, oReL, oImL, oReR, oImR, win, bassL, bassR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mDrums, bins, oReL, oImL, oReR, oImR, win, drumsL, drumsR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mVocals, bins, oReL, oImL, oReR, oImR, win, vocalsL, vocalsR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mSynths, bins, oReL, oImL, oReR, oImR, win, synthsL, synthsR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mAmb, bins, oReL, oImL, oReR, oImR, win, ambienceL, ambienceR, offset, pad, origLen);
    applyFullMask(cReL, cImL, cReR, cImR, mResHigh, bins, oReL, oImL, oReR, oImR, win, midHighResL, midHighResR, offset, pad, origLen);

    analyzeHighSlot(t + halfLhHigh + 1, t % lhHigh);

    const pct = 50 + Math.floor(((t + 1) / numFrames) * 44);
    if (pct >= lastPct + 6) {
      lastPct = pct;
      report(pct, `Refining frame ${t + 1} / ${numFrames}...`);
    }
  }

  // Exact sample-level accounting: keep any boundary precision drift strictly in midHighResidual!
  for (let i = 0; i < origLen; i++) {
    const sumL = kickL[i] + bassL[i] + drumsL[i] + vocalsL[i] + synthsL[i] + ambienceL[i] + lowResL[i] + midHighResL[i];
    midHighResL[i] += srcL[i] - sumL;
    if (isStereo) {
      const sumR = kickR[i] + bassR[i] + drumsR[i] + vocalsR[i] + synthsR[i] + ambienceR[i] + lowResR[i] + midHighResR[i];
      midHighResR[i] += srcR[i] - sumR;
    } else {
      midHighResR[i] = midHighResL[i];
    }
  }

  report(96, 'Computing residual breakdown, confidence scores & reconstruction...');

  // Approximate peak heap working set (buffers + ring buffers) for transparency
  const stemOutputBytes = origLen * 4 * 16; // 6 stems + lowRes + midHighRes stereo Float32
  const ringBytes = (lhLow * lowActiveBins * 6 + lhHigh * bins * 6) * 4;
  const estimatedPeakWorkingBytes = stemOutputBytes + ringBytes;

  return finalizeRefinedResult({
    srcL, srcR, sampleRate, isStereo, origTotalEnergy,
    kickL, kickR, bassL, bassR, drumsL, drumsR, vocalsL, vocalsR, synthsL, synthsR, ambienceL, ambienceR,
    lowResL, lowResR, midHighResL, midHighResR,
    lowFft, highFft, lowSplitHz, hpssMargin, wienerPower, presetId,
    detectedKickOnsets: hr.detectedKickOnsets,
    onsetHopMs: Number((hr.hopSec * 1000).toFixed(2)),
    startMs: t0,
    stemConfAccum,
    estimatedPeakWorkingBytes,
  });
}

function epsGuard(v: number): number {
  return v > EPS ? 0 : EPS;
}

function applyLowMask(
  rL: Float32Array, iL: Float32Array, rR: Float32Array, iR: Float32Array,
  mask: Float32Array, activeBins: number,
  oReL: Float64Array, oImL: Float64Array, oReR: Float64Array, oImR: Float64Array,
  win: Float64Array, outL: Float32Array, outR: Float32Array,
  offset: number, pad: number, origLen: number
): void {
  oReL.fill(0); oImL.fill(0); oReR.fill(0); oImR.fill(0);
  for (let k = 0; k < activeBins; k++) {
    const m = mask[k];
    oReL[k] = rL[k] * m;
    oImL[k] = iL[k] * m;
    oReR[k] = rR[k] * m;
    oImR[k] = iR[k] * m;
  }
  overlapAddStereoFrame(oReL, oImL, oReR, oImR, win, outL, outR, offset, pad, origLen);
}

function applyFullMask(
  rL: Float32Array, iL: Float32Array, rR: Float32Array, iR: Float32Array,
  mask: Float32Array, bins: number,
  oReL: Float64Array, oImL: Float64Array, oReR: Float64Array, oImR: Float64Array,
  win: Float64Array, outL: Float32Array, outR: Float32Array,
  offset: number, pad: number, origLen: number
): void {
  for (let k = 0; k < bins; k++) {
    const m = mask[k];
    oReL[k] = rL[k] * m;
    oImL[k] = iL[k] * m;
    oReR[k] = rR[k] * m;
    oImR[k] = iR[k] * m;
  }
  overlapAddStereoFrame(oReL, oImL, oReR, oImR, win, outL, outR, offset, pad, origLen);
}

interface ConfAccum {
  weight: number;
  spectralSum: number;
  temporalSum: number;
  ambiguitySum: number;
}

function zeroConfAccum(): Record<SeparatedStemId, ConfAccum> {
  return {
    kick: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
    bass: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
    drums: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
    vocals: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
    synths: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
    ambience: { weight: 0, spectralSum: 0, temporalSum: 0, ambiguitySum: 0 },
  };
}

function accumConf(acc: ConfAccum, w: number, spectral: number, temporal: number, ambiguity: number): void {
  if (w <= 0) return;
  acc.weight += w;
  acc.spectralSum += w * spectral;
  acc.temporalSum += w * temporal;
  acc.ambiguitySum += w * ambiguity;
}

function sumStereoEnergy(l: Float32Array, r: Float32Array): number {
  let e = 0;
  for (let i = 0; i < l.length; i++) e += l[i] * l[i] + r[i] * r[i];
  return e;
}

function finalizeRefinedResult(p: {
  srcL: Float32Array;
  srcR: Float32Array;
  sampleRate: number;
  isStereo: boolean;
  origTotalEnergy: number;
  kickL: Float32Array;
  kickR: Float32Array;
  bassL: Float32Array;
  bassR: Float32Array;
  drumsL: Float32Array;
  drumsR: Float32Array;
  vocalsL: Float32Array;
  vocalsR: Float32Array;
  synthsL: Float32Array;
  synthsR: Float32Array;
  ambienceL: Float32Array;
  ambienceR: Float32Array;
  lowResL: Float32Array;
  lowResR: Float32Array;
  midHighResL: Float32Array;
  midHighResR: Float32Array;
  lowFft: number;
  highFft: number;
  lowSplitHz: number;
  hpssMargin: number;
  wienerPower: number;
  presetId: SeparationPresetId;
  detectedKickOnsets: number;
  onsetHopMs: number;
  startMs: number;
  stemConfAccum: Record<SeparatedStemId, ConfAccum>;
  estimatedPeakWorkingBytes: number;
}): RefinedDspDetailedResult {
  const n = p.srcL.length;
  const combinedResL = new Float32Array(n);
  const combinedResR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    combinedResL[i] = p.lowResL[i] + p.midHighResL[i];
    combinedResR[i] = p.lowResR[i] + p.midHighResR[i];
  }

  const lowResE = sumStereoEnergy(p.lowResL, p.lowResR);
  const midHighResE = sumStereoEnergy(p.midHighResL, p.midHighResR);
  const totalResE = lowResE + midHighResE;

  const residual = summarizeResidualChannel(combinedResL, combinedResR, p.origTotalEnergy, {
    lowBandUnassignedRatio: totalResE > EPS ? Number((lowResE / totalResE).toFixed(4)) : 0,
    midHighAmbiguousRatio: totalResE > EPS ? Number((midHighResE / totalResE).toFixed(4)) : 0,
    neuralResidualRatio: 0,
    numericalRemainderRatio: 0,
  });

  const stems: SeparatedStemOutput[] = [
    { ...computeStemStats('kick', p.kickL, p.kickR, p.sampleRate, p.origTotalEnergy), left: p.kickL, right: p.kickR },
    { ...computeStemStats('bass', p.bassL, p.bassR, p.sampleRate, p.origTotalEnergy), left: p.bassL, right: p.bassR },
    { ...computeStemStats('drums', p.drumsL, p.drumsR, p.sampleRate, p.origTotalEnergy), left: p.drumsL, right: p.drumsR },
    { ...computeStemStats('vocals', p.vocalsL, p.vocalsR, p.sampleRate, p.origTotalEnergy), left: p.vocalsL, right: p.vocalsR },
    { ...computeStemStats('synths', p.synthsL, p.synthsR, p.sampleRate, p.origTotalEnergy), left: p.synthsL, right: p.synthsR },
    { ...computeStemStats('ambience', p.ambienceL, p.ambienceR, p.sampleRate, p.origTotalEnergy), left: p.ambienceL, right: p.ambienceR },
  ];

  const stemBufMap = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  const stemBufList: StereoAudioBufferData[] = [];
  for (const s of stems) {
    const sb: StereoAudioBufferData = { left: s.left, right: s.right, sampleRate: p.sampleRate };
    stemBufMap[s.id] = sb;
    stemBufList.push(sb);
  }

  const reconstruction = computeReconstructionMetrics(
    { left: p.srcL, right: p.srcR, sampleRate: p.sampleRate },
    stemBufList,
    { left: combinedResL, right: combinedResR, sampleRate: p.sampleRate }
  );

  const leakageMatrix = computeLeakageProxyMatrix6x6(stemBufMap);

  const limitationsByStem: Record<SeparatedStemId, string[]> = {
    kick: ['DSP pitch-sweep/onset detector only; overlapping sub-heavy low toms can share energy.'],
    bass: ['Off-kick low baseline avoids forcing lowResidual into bass; heavily distorted upper bass overlaps synths.'],
    drums: ['Harmonic comb protects percussive synths; dry tonal percussion may route partly to residual.'],
    vocals: ['DSP proxy only (formant + harmonicity + 3–8 Hz modulation) — NOT a neural vocal detector.'],
    synths: ['Overlapping vocal harmonies and dense pads share mid-band bins with vocals/residual.'],
    ambience: ['Classified independently (riser/sweep/noise/diffuse tail); NOT a catch-all for leftover signal.'],
  };

  const confidence = {} as Record<SeparatedStemId, StemConfidenceScore>;
  for (const id of TARGET_STEM_IDS) {
    const acc = p.stemConfAccum[id];
    const hasEnergy = acc.weight > 1e-8;
    confidence[id] = buildStemConfidenceScore({
      stemId: id,
      spectralClarity: hasEnergy ? acc.spectralSum / acc.weight : 0,
      temporalClarity: hasEnergy ? acc.temporalSum / acc.weight : 0,
      ambiguityFraction: hasEnergy ? acc.ambiguitySum / acc.weight : 1,
      isProxyBased: true,
      limitations: limitationsByStem[id],
    });
  }

  const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const processingTimeMs = Math.round(endMs - p.startMs);

  return {
    stems,
    residual,
    lowResidual: { left: p.lowResL, right: p.lowResR, sampleRate: p.sampleRate },
    midHighResidual: { left: p.midHighResL, right: p.midHighResR, sampleRate: p.sampleRate },
    metrics: {
      reconstructionResidualDb: reconstruction.residualWithRDb ?? -120,
      processingTimeMs,
      sampleRate: p.sampleRate,
      durationSec: Number((n / Math.max(1, p.sampleRate)).toFixed(3)),
      channels: p.isStereo ? 2 : 1,
      lowFftSize: p.lowFft,
      highFftSize: p.highFft,
      lowFreqResolutionHz: Number((p.sampleRate / p.lowFft).toFixed(2)),
      highFreqResolutionHz: Number((p.sampleRate / p.highFft).toFixed(2)),
      lowSplitHz: p.lowSplitHz,
      hpssMargin: p.hpssMargin,
      wienerPower: p.wienerPower,
      preset: p.presetId,
      kickVsBassCrestDeltaDb: Number((stems[0].crestFactorDb - stems[1].crestFactorDb).toFixed(1)),
      kickLowSharePct: stems[0].lowBandRatioPct,
      bassLowSharePct: stems[1].lowBandRatioPct,
    },
    reconstruction,
    confidence,
    leakageMatrix,
    requestedMode: 'dsp-refined',
    resolvedMode: 'dsp-refined',
    fallbackUsed: false,
    fallbackReason: null,
    methodSummary: `Refined 6-stem DSP: zero-phase Butterworth (${p.lowSplitHz} Hz) + ${p.onsetHopMs} ms impulse onset/pitch-sweep kick detector + decoupled STFT (${p.lowFft}/${p.highFft}) + 6 independent evidence scores + explicit low/mid-high residual r(t).`,
    honestyNotice:
      'Refined signal-processing separation (no neural model loaded). Unassigned/ambiguous energy is isolated in residual r(t) rather than forced into bass or ambience. Vocal separation remains a DSP proxy.',
    diagnostics: {
      onsetHopMs: p.onsetHopMs,
      lowFftSize: p.lowFft,
      highFftSize: p.highFft,
      detectedKickOnsets: p.detectedKickOnsets,
      lowUnassignedEnergyPct: p.origTotalEnergy > EPS ? Number(((lowResE / p.origTotalEnergy) * 100).toFixed(2)) : 0,
      midHighAmbiguousEnergyPct: p.origTotalEnergy > EPS ? Number(((midHighResE / p.origTotalEnergy) * 100).toFixed(2)) : 0,
      processingTimeMs,
      estimatedPeakWorkingBytes: p.estimatedPeakWorkingBytes,
    },
  };
}
