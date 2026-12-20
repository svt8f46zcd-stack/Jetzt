import { fftRadix2 } from './dspCore';

export type SeparatedStemId = 'kick' | 'bass' | 'drums' | 'vocals' | 'synths' | 'ambience';

export type SeparationPresetId = 'hard-techno' | 'balanced' | 'vocal-harmonic';

export class SeparationCancelledError extends Error {
  constructor(message = 'Audio separation cancelled.') {
    super(message);
    this.name = 'SeparationCancelledError';
  }
}

export interface SeparationOptions {
  preset?: SeparationPresetId;
  /** Zero-phase crossover splitting dedicated low-end (kick/bass) STFT from full-band STFT (Hz) */
  lowSplitHz?: number;
  /** Driedger 3-way HPSS margin (>= 1.0). Higher = more energy routed to diffuse/residual FX stem */
  hpssMargin?: number;
  /** Soft Wiener exponent (1.0 - 4.0). Higher = sharper masks */
  wienerPower?: number;
  /** Optional known kick onset timestamps (seconds) to sharpen kick vs. bass transient separation */
  kickOnsetTimesSec?: number[];
  /** Optional progress callback (0..100) */
  onProgress?: (percent: number, stage: string) => void;
  /** Optional cancellation check invoked periodically during frame processing */
  shouldCancel?: () => boolean;
}

export interface SeparatedStemStats {
  id: SeparatedStemId;
  label: string;
  roleDescription: string;
  rmsDbfs: number;
  peakDbfs: number;
  crestFactorDb: number;
  energySharePct: number;
  stereoCorrelation: number;
  lowBandRatioPct: number;
  highBandRatioPct: number;
  waveformPeaks: number[];
}

export interface SeparatedStemOutput extends SeparatedStemStats {
  left: Float32Array;
  right: Float32Array;
}

export interface SeparationQualityMetrics {
  /** 20*log10(RMS(original - sum(stems)) / RMS(original)). Lower is better (< -80 dB = mathematically lossless) */
  reconstructionResidualDb: number;
  /** Processing time in milliseconds */
  processingTimeMs: number;
  sampleRate: number;
  durationSec: number;
  channels: number;
  lowFftSize: number;
  highFftSize: number;
  lowFreqResolutionHz: number;
  highFreqResolutionHz: number;
  lowSplitHz: number;
  hpssMargin: number;
  wienerPower: number;
  preset: SeparationPresetId;
  kickVsBassCrestDeltaDb: number;
  kickLowSharePct: number;
  bassLowSharePct: number;
}

export interface AudioSeparationResult {
  stems: SeparatedStemOutput[];
  metrics: SeparationQualityMetrics;
  methodSummary: string;
  honestyNotice: string;
}

export const SEPARATION_PRESETS: Record<
  SeparationPresetId,
  {
    label: string;
    description: string;
    lowSplitHz: number;
    hpssMargin: number;
    wienerPower: number;
    lowHarmonicFrames: number;
    highHarmonicFrames: number;
    percBinsHigh: number;
    kickLowBoost: number;
  }
> = {
  'hard-techno': {
    label: 'Hard Techno / Club',
    description: 'Tight 150 Hz low-end split, stronger kick attack/body isolation, and clean rumble/FX separation.',
    lowSplitHz: 150,
    hpssMargin: 1.75,
    wienerPower: 2.2,
    lowHarmonicFrames: 17,
    highHarmonicFrames: 15,
    percBinsHigh: 19,
    kickLowBoost: 0.72,
  },
  balanced: {
    label: 'Balanced Mix',
    description: 'Even harmonic, percussive, vocal-band, and ambient separation for general electronic tracks.',
    lowSplitHz: 165,
    hpssMargin: 1.65,
    wienerPower: 2.0,
    lowHarmonicFrames: 15,
    highHarmonicFrames: 13,
    percBinsHigh: 17,
    kickLowBoost: 0.55,
  },
  'vocal-harmonic': {
    label: 'Vocal & Harmonic Focus',
    description: 'Preserves vocal phrasing and sustained harmonic layers while keeping transients separated.',
    lowSplitHz: 140,
    hpssMargin: 1.45,
    wienerPower: 1.8,
    lowHarmonicFrames: 11,
    highHarmonicFrames: 11,
    percBinsHigh: 15,
    kickLowBoost: 0.45,
  },
};

const STEM_META: Record<SeparatedStemId, { label: string; roleDescription: string }> = {
  kick: {
    label: 'Kick (Sub + Tok)',
    roleDescription: 'Transient low-end kick body plus centered attack click',
  },
  bass: {
    label: 'Bass / Sub-Rumble',
    roleDescription: 'Sustained low-frequency harmonic drone, sub-bass & upper warmth',
  },
  drums: {
    label: 'Drums & Percussion',
    roleDescription: 'Broadband percussive transients (claps, snares, hats, metal)',
  },
  vocals: {
    label: 'Vocals / Center Band',
    roleDescription: 'Mono-centered harmonic content in the vocal formant range',
  },
  synths: {
    label: 'Synths / Harmonic',
    roleDescription: 'Melodic pads, leads, acid sequences & stereo harmonic layers',
  },
  ambience: {
    label: 'FX / Reverb / Diffuse',
    roleDescription: 'Residual diffuse tails, atmosphere, noise risers & side FX',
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

/** Fast odd-length median on a scratch buffer using insertion sort (zero heap allocation). */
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

/** Exact inverse FFT built on top of forward radix-2 FFT via conjugation. */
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

/**
 * Zero-phase 4th-order Butterworth low-pass (forward + backward 2nd-order Butterworth).
 * Pairing `high[n] = x[n] - low[n]` guarantees ZERO phase distortion and exact
 * mathematically complementary reconstruction `low + high === x`.
 */
function zeroPhaseButterworthLowpass(
  input: Float32Array,
  sampleRate: number,
  cutoffHz: number
): Float32Array {
  const n = input.length;
  if (n < 16) return new Float32Array(input);

  const fc = clamp(cutoffHz, 35, sampleRate * 0.35);
  const K = Math.tan((Math.PI * fc) / sampleRate);
  const Q = Math.SQRT1_2;
  const norm = 1 / (1 + K / Q + K * K);
  const b0 = K * K * norm;
  const b1 = 2 * b0;
  const b2 = b0;
  const a1 = 2 * (K * K - 1) * norm;
  const a2 = (1 - K / Q + K * K) * norm;

  const fwd = new Float32Array(n);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < n; i++) {
    const raw = input[i];
    const x = Number.isFinite(raw) ? raw : 0;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    fwd[i] = Number.isFinite(y) ? y : 0;
  }

  const out = new Float32Array(n);
  x1 = 0;
  x2 = 0;
  y1 = 0;
  y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const x = fwd[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

/** Sine analysis/synthesis window satisfying exact 50% overlap COLA: w[n]^2 + w[n+N/2]^2 === 1. */
function makeSineWindow(fftSize: number): Float64Array {
  const w = new Float64Array(fftSize);
  for (let n = 0; n < fftSize; n++) {
    w[n] = Math.sin((Math.PI * (n + 0.5)) / fftSize);
  }
  return w;
}

/** Mirror conjugate bins and overlap-add one stereo frame into target arrays. */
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
  imL[0] = 0;
  imL[half] = 0;
  imR[0] = 0;
  imR[half] = 0;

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

/** Build a smooth [0..1] kick-attack envelope per frame directly from low-band transient flux + optional onsets. */
function computeFrameKickGate(
  lowMagFrames: Float32Array[],
  hop: number,
  sampleRate: number,
  numFrames: number,
  lowBinsActive: number,
  kickOnsetTimesSec?: number[]
): Float32Array {
  const gate = new Float32Array(numFrames);
  if (numFrames < 4) return gate;

  // Compute low-band positive log-flux across frames
  const flux = new Float32Array(numFrames);
  const frameEnergy = new Float32Array(numFrames);
  let maxFlux = 1e-6;
  let meanFlux = 0;
  for (let t = 0; t < numFrames; t++) {
    const mag = lowMagFrames[t];
    let e = 0;
    let f = 0;
    for (let k = 1; k < lowBinsActive; k++) {
      const m = mag[k];
      e += m * m;
      if (t > 0) {
        const diff = Math.log1p(25 * m) - Math.log1p(25 * lowMagFrames[t - 1][k]);
        if (diff > 0) f += diff;
      }
    }
    frameEnergy[t] = Math.sqrt(e / Math.max(1, lowBinsActive - 1));
    flux[t] = f;
    meanFlux += f;
    if (f > maxFlux) maxFlux = f;
  }
  meanFlux /= numFrames;

  const frameDur = hop / sampleRate;
  // Adaptive peak threshold for automatic kick attack detection
  const decayPerFrame = Math.exp(-frameDur / 0.14); // ~140 ms exponential kick body tail

  // Track peak-detected attack impulses
  const thresh = Math.max(meanFlux * 1.45, maxFlux * 0.22);
  let env = 0;
  const minGapFrames = Math.max(1, Math.round(0.18 / frameDur));
  let lastHit = -minGapFrames;

  for (let t = 0; t < numFrames; t++) {
    const isPeak =
      flux[t] >= thresh &&
      (t === 0 || flux[t] >= flux[t - 1]) &&
      (t + 1 === numFrames || flux[t] >= flux[t + 1]);

    if (isPeak && t - lastHit >= minGapFrames) {
      lastHit = t;
      env = Math.max(env, clamp(flux[t] / (maxFlux * 0.65), 0.55, 1.0));
    } else {
      env *= decayPerFrame;
    }
    gate[t] = env;
  }

  // Reinforce with known kick onset positions if supplied by caller
  if (kickOnsetTimesSec && kickOnsetTimesSec.length > 0) {
    for (const sec of kickOnsetTimesSec) {
      const fCenter = Math.round((sec * sampleRate) / hop);
      const decaySteps = Math.max(4, Math.round(0.24 / frameDur));
      for (let d = -1; d <= decaySteps; d++) {
        const idx = fCenter + d;
        if (idx < 0 || idx >= numFrames) continue;
        const v = d < 0 ? 0.55 : Math.exp(-(d * frameDur) / 0.13);
        if (v > gate[idx]) gate[idx] = v;
      }
    }
  }

  return gate;
}

/**
 * Separates a stereo (or mono) PCM buffer into 6 phase-coherent stems using:
 * - Zero-phase 4th-order Butterworth crossover (exact complement `low + high === original`)
 * - High-resolution low-end STFT (4096-pt) HPSS + adaptive kick-transient envelope for Kick vs Bass
 * - Full-band STFT (2048-pt) Driedger 3-way soft Wiener HPSS + Mid/Side center masking
 * - Exact sine-window COLA 50% overlap-add with mathematical partition of unity (`sum(stems) === original`)
 */
export function separateAudioBuffer(
  chL: Float32Array,
  chR: Float32Array | undefined,
  sampleRate: number,
  options: SeparationOptions = {}
): AudioSeparationResult {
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
  const durationSec = origLen / Math.max(1, sampleRate);

  const presetId: SeparationPresetId = options.preset ?? 'hard-techno';
  const preset = SEPARATION_PRESETS[presetId];
  const lowSplitHz = clamp(options.lowSplitHz ?? preset.lowSplitHz, 90, 240);
  const hpssMargin = clamp(options.hpssMargin ?? preset.hpssMargin, 1.05, 3.5);
  const wienerPower = clamp(options.wienerPower ?? preset.wienerPower, 1.0, 4.0);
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

  // Guard ultra-short or empty buffers safely
  if (origLen < 128) {
    synthsL.set(srcL);
    synthsR.set(srcR);
    return finalizeSeparationResult(
      srcL,
      srcR,
      { kickL, kickR, bassL, bassR, drumsL, drumsR, vocalsL, vocalsR, synthsL, synthsR, ambienceL, ambienceR },
      sampleRate,
      isStereo ? 2 : 1,
      1024,
      1024,
      lowSplitHz,
      hpssMargin,
      wienerPower,
      presetId,
      t0
    );
  }

  // Adaptive FFT sizes for very short clips vs normal full-length songs
  const lowFft = origLen >= 4096 ? 4096 : origLen >= 2048 ? 2048 : 1024;
  const highFft = origLen >= 2048 ? 2048 : 1024;
  const lowHop = lowFft >> 1;
  const highHop = highFft >> 1;

  report(5, 'Splitting low-end and full-band with zero-phase crossover...');

  // Step 1: Exact zero-phase 4th-order Butterworth crossover (low + high === original bit-tight)
  const lowInL = zeroPhaseButterworthLowpass(srcL, sampleRate, lowSplitHz);
  const lowInR = isStereo ? zeroPhaseButterworthLowpass(srcR, sampleRate, lowSplitHz) : lowInL;

  const highInL = new Float32Array(origLen);
  const highInR = isStereo ? new Float32Array(origLen) : highInL;
  for (let i = 0; i < origLen; i++) {
    highInL[i] = srcL[i] - lowInL[i];
    if (isStereo) highInR[i] = srcR[i] - lowInR[i];
  }

  // ============================================================================
  // Step 2: HIGH-RESOLUTION LOW-END STFT (4096-pt) -> Kick Low vs Bass/Sub
  // ============================================================================
  report(18, 'Analyzing high-resolution sub & kick spectrum...');

  const lowWin = makeSineWindow(lowFft);
  const lowPad = lowHop;
  const lowTotalPadded = origLen + 2 * lowPad;
  const lowNumFrames = Math.max(1, Math.ceil((lowTotalPadded - lowFft) / lowHop) + 1);
  const lowHalf = lowFft >> 1;
  const lowDf = sampleRate / lowFft;
  // Only run median filtering up to ~2.2x crossover (where energy actually lives!)
  const lowActiveBins = Math.min(lowHalf + 1, Math.max(8, Math.ceil((lowSplitHz * 2.4) / lowDf)));

  // Store only active bins for memory efficiency on long tracks
  const lowSpecReL = new Array<Float32Array>(lowNumFrames);
  const lowSpecImL = new Array<Float32Array>(lowNumFrames);
  const lowSpecReR = new Array<Float32Array>(lowNumFrames);
  const lowSpecImR = new Array<Float32Array>(lowNumFrames);
  const lowMagFrames = new Array<Float32Array>(lowNumFrames);
  const lowFrameCenterSec = new Float32Array(lowNumFrames);

  const fftReL = new Float64Array(lowFft);
  const fftImL = new Float64Array(lowFft);
  const fftReR = new Float64Array(lowFft);
  const fftImR = new Float64Array(lowFft);

  for (let t = 0; t < lowNumFrames; t++) {
    const offset = t * lowHop;
    lowFrameCenterSec[t] = (offset + lowHop - lowPad) / sampleRate;
    for (let i = 0; i < lowFft; i++) {
      const idx = offset + i - lowPad;
      const w = lowWin[i];
      if (idx >= 0 && idx < origLen) {
        fftReL[i] = lowInL[idx] * w;
        fftReR[i] = lowInR[idx] * w;
      } else {
        fftReL[i] = 0;
        fftReR[i] = 0;
      }
      fftImL[i] = 0;
      fftImR[i] = 0;
    }
    fftRadix2(fftReL, fftImL);
    fftRadix2(fftReR, fftImR);

    const reL = new Float32Array(lowActiveBins);
    const imL = new Float32Array(lowActiveBins);
    const reR = new Float32Array(lowActiveBins);
    const imR = new Float32Array(lowActiveBins);
    const mag = new Float32Array(lowActiveBins);
    for (let k = 0; k < lowActiveBins; k++) {
      const rl = fftReL[k];
      const il = fftImL[k];
      const rr = fftReR[k];
      const ir = fftImR[k];
      reL[k] = rl;
      imL[k] = il;
      reR[k] = rr;
      imR[k] = ir;
      mag[k] = Math.sqrt(0.5 * (rl * rl + il * il + rr * rr + ir * ir));
    }
    lowSpecReL[t] = reL;
    lowSpecImL[t] = imL;
    lowSpecReR[t] = reR;
    lowSpecImR[t] = imR;
    lowMagFrames[t] = mag;
  }

  // Compute kick attack/decay gate directly on low-band STFT
  const kickGateLow = computeFrameKickGate(
    lowMagFrames,
    lowHop,
    sampleRate,
    lowNumFrames,
    lowActiveBins,
    options.kickOnsetTimesSec
  );

  // Median-filter HPSS in low band to separate sustained sub-drone from vertical kick punch
  report(34, 'Separating kick body from sustained bass/sub-rumble...');

  const lhLow = Math.max(5, preset.lowHarmonicFrames | 1);
  const lpLow = Math.max(5, Math.min(lowActiveBins - 2, 7) | 1);
  const halfLhLow = lhLow >> 1;
  const halfLpLow = lpLow >> 1;
  const scratchLow = new Float32Array(Math.max(lhLow, lpLow));

  const eps = 1e-10;
  for (let t = 0; t < lowNumFrames; t++) {
    if ((t & 15) === 0) checkCancelled();
    const magT = lowMagFrames[t];
    const reL = lowSpecReL[t];
    const imL = lowSpecImL[t];
    const reR = lowSpecReR[t];
    const imR = lowSpecImR[t];
    const gKick = kickGateLow[t];

    fftReL.fill(0);
    fftImL.fill(0);
    fftReR.fill(0);
    fftImR.fill(0);

    // Mask only active low bins; route exact complement (1 - mKick) to bassL/bassR
    const maskKick = new Float32Array(lowActiveBins);

    for (let k = 0; k < lowActiveBins; k++) {
      // Harmonic median across time
      let cntH = 0;
      const tStart = Math.max(0, t - halfLhLow);
      const tEnd = Math.min(lowNumFrames - 1, t + halfLhLow);
      for (let tt = tStart; tt <= tEnd; tt++) {
        scratchLow[cntH++] = lowMagFrames[tt][k];
      }
      const H = insertionMedian(scratchLow, cntH);

      // Percussive median across frequency
      let cntP = 0;
      const kStart = Math.max(0, k - halfLpLow);
      const kEnd = Math.min(lowActiveBins - 1, k + halfLpLow);
      for (let kk = kStart; kk <= kEnd; kk++) {
        scratchLow[cntP++] = magT[kk];
      }
      const P = insertionMedian(scratchLow, cntP);

      const hp = Math.pow(H + eps, wienerPower);
      const pp = Math.pow(P + eps, wienerPower);
      const mPerc = pp / (hp + pp + eps);

      // Sub-harmonic vs kick punch bias: keep very low sustained tonal ridges strongly in bass
      // when kick gate is low; boost kick share during sharp kick attacks.
      const freq = k * lowDf;
      const kickBodyBias = freq >= 48 && freq <= 145 ? 1.0 : 0.72;
      const blend = preset.kickLowBoost;
      const rawKick = clamp((1 - blend) * mPerc + blend * (0.55 * mPerc + 0.45 * gKick * kickBodyBias), 0, 1);

      // Smoothly protect clear sustained tonal sub notes between kick hits
      const sustainProtection = gKick < 0.25 && H > P * 1.45 ? 0.35 : 1.0;
      maskKick[k] = clamp(rawKick * sustainProtection, 0, 1);
    }

    // Reconstruct kick low
    for (let k = 0; k < lowActiveBins; k++) {
      const m = maskKick[k];
      fftReL[k] = reL[k] * m;
      fftImL[k] = imL[k] * m;
      fftReR[k] = reR[k] * m;
      fftImR[k] = imR[k] * m;
    }
    overlapAddStereoFrame(fftReL, fftImL, fftReR, fftImR, lowWin, kickL, kickR, t * lowHop, lowPad, origLen);

    // Exact residual low = lowIn - kickLow computed directly per frame guarantees zero sum error!
    fftReL.fill(0);
    fftImL.fill(0);
    fftReR.fill(0);
    fftImR.fill(0);
    for (let k = 0; k < lowActiveBins; k++) {
      const mb = 1 - maskKick[k];
      fftReL[k] = reL[k] * mb;
      fftImL[k] = imL[k] * mb;
      fftReR[k] = reR[k] * mb;
      fftImR[k] = imR[k] * mb;
    }
    overlapAddStereoFrame(fftReL, fftImL, fftReR, fftImR, lowWin, bassL, bassR, t * lowHop, lowPad, origLen);
  }

  // Eliminate any sub-1e-6 residual beyond `lowActiveBins` in lowIn by assigning directly to bass
  // so `kickLow + bassLow === lowIn` exactly across the entire bandwidth!
  for (let i = 0; i < origLen; i++) {
    const lowResidualL = lowInL[i] - (kickL[i] + bassL[i]);
    bassL[i] += lowResidualL;
    if (isStereo) {
      const lowResidualR = lowInR[i] - (kickR[i] + bassR[i]);
      bassR[i] += lowResidualR;
    } else {
      bassR[i] = bassL[i];
    }
  }

  // Free low-band spectrogram memory before processing full-band STFT
  lowSpecReL.length = 0;
  lowSpecImL.length = 0;
  lowSpecReR.length = 0;
  lowSpecImR.length = 0;
  lowMagFrames.length = 0;

  // ============================================================================
  // Step 3: FULL-BAND STFT (2048-pt) -> Kick Tok, Bass Harmonics, Drums, Vocals, Synths, Ambience
  // ============================================================================
  report(52, 'Running full-band harmonic-percussive & stereo M/S separation...');

  const highWin = makeSineWindow(highFft);
  const highPad = highHop;
  const highTotalPadded = origLen + 2 * highPad;
  const highNumFrames = Math.max(1, Math.ceil((highTotalPadded - highFft) / highHop) + 1);
  const highBins = (highFft >> 1) + 1;
  const highDf = sampleRate / highFft;

  // Precompute frequency-dependent smooth weighting curves (zero per-frame math!)
  const kickTokWeight = new Float32Array(highBins);
  const bassHarmWeight = new Float32Array(highBins);
  const vocalBandWeight = new Float32Array(highBins);
  for (let k = 0; k < highBins; k++) {
    const f = k * highDf;
    // Kick click/knock ("tok") lives primarily between 140 Hz and 4.5 kHz
    kickTokWeight[k] =
      smoothstep(100, 220, f) * (1 - smoothstep(2600, 5200, f));
    // Bass upper harmonics (2nd-4th harmonics / growl) live between lowSplitHz and ~380 Hz
    bassHarmWeight[k] =
      smoothstep(Math.max(80, lowSplitHz * 0.75), lowSplitHz * 1.15, f) *
      (1 - smoothstep(260, 440, f));
    // Vocal formant core: 180 Hz – 6.2 kHz
    vocalBandWeight[k] =
      smoothstep(150, 280, f) * (1 - smoothstep(4200, 7600, f));
  }

  // Sliding ring-buffer spectrogram for O(1) memory horizontal median filtering!
  const lhHigh = Math.max(5, preset.highHarmonicFrames | 1);
  const halfLhHigh = lhHigh >> 1;
  const lpHigh = Math.max(5, Math.min(highBins - 2, preset.percBinsHigh) | 1);
  const halfLpHigh = lpHigh >> 1;

  // Ring buffers hold [lhHigh] frames for causal-centered streaming separation
  const ringReL = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringImL = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringReR = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringImR = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringMag = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringCenter = Array.from({ length: lhHigh }, () => new Float32Array(highBins));
  const ringKickGate = new Float32Array(lhHigh);

  const hReL = new Float64Array(highFft);
  const hImL = new Float64Array(highFft);
  const hReR = new Float64Array(highFft);
  const hImR = new Float64Array(highFft);
  const sReL = new Float64Array(highFft);
  const sImL = new Float64Array(highFft);
  const sReR = new Float64Array(highFft);
  const sImR = new Float64Array(highFft);
  const scratchHigh = new Float32Array(Math.max(lhHigh, lpHigh));

  // Reusable per-frame masks (exact partition of unity = 1.0)
  const mKickTok = new Float32Array(highBins);
  const mBassHarm = new Float32Array(highBins);
  const mDrums = new Float32Array(highBins);
  const mVocals = new Float32Array(highBins);
  const mSynths = new Float32Array(highBins);
  const mAmbience = new Float32Array(highBins);

  // Sample kickGateLow smoothly at any high-band frame timestamp
  const sampleLowKickGate = (timeSec: number): number => {
    if (lowNumFrames <= 1) return 0;
    const pos = ((timeSec + lowPad / sampleRate) * sampleRate - lowHop) / lowHop;
    const i0 = clamp(Math.floor(pos), 0, lowNumFrames - 1);
    const i1 = Math.min(lowNumFrames - 1, i0 + 1);
    const frac = clamp(pos - i0, 0, 1);
    return kickGateLow[i0] * (1 - frac) + kickGateLow[i1] * frac;
  };

  const analyzeIntoSlot = (frameIdx: number, slot: number) => {
    const offset = frameIdx * highHop;
    const rL = ringReL[slot];
    const iL = ringImL[slot];
    const rR = ringReR[slot];
    const iR = ringImR[slot];
    const mag = ringMag[slot];
    const ctr = ringCenter[slot];

    if (frameIdx < 0 || frameIdx >= highNumFrames) {
      rL.fill(0);
      iL.fill(0);
      rR.fill(0);
      iR.fill(0);
      mag.fill(0);
      ctr.fill(0);
      ringKickGate[slot] = 0;
      return;
    }

    for (let i = 0; i < highFft; i++) {
      const idx = offset + i - highPad;
      const w = highWin[i];
      if (idx >= 0 && idx < origLen) {
        hReL[i] = highInL[idx] * w;
        hReR[i] = highInR[idx] * w;
      } else {
        hReL[i] = 0;
        hReR[i] = 0;
      }
      hImL[i] = 0;
      hImR[i] = 0;
    }
    fftRadix2(hReL, hImL);
    fftRadix2(hReR, hImR);

    for (let k = 0; k < highBins; k++) {
      const rl = hReL[k];
      const il = hImL[k];
      const rr = hReR[k];
      const ir = hImR[k];
      rL[k] = rl;
      iL[k] = il;
      rR[k] = rr;
      iR[k] = ir;

      const pL = rl * rl + il * il;
      const pR = rr * rr + ir * ir;
      mag[k] = Math.sqrt(0.5 * (pL + pR));

      // Stereo Mid/Side ratio: 1 = pure mono center, 0 = pure wide side
      const mRe = 0.5 * (rl + rr);
      const mIm = 0.5 * (il + ir);
      const sRe = 0.5 * (rl - rr);
      const sIm = 0.5 * (il - ir);
      const pM = mRe * mRe + mIm * mIm;
      const pS = sRe * sRe + sIm * sIm;
      ctr[k] = pM / (pM + pS + eps);
    }

    const frameTimeSec = (offset + highHop - highPad) / sampleRate;
    ringKickGate[slot] = sampleLowKickGate(frameTimeSec);
  };

  const applyMaskAndAdd = (
    cReL: Float32Array,
    cImL: Float32Array,
    cReR: Float32Array,
    cImR: Float32Array,
    mask: Float32Array,
    outL: Float32Array,
    outR: Float32Array,
    offset: number
  ) => {
    for (let k = 0; k < highBins; k++) {
      const m = mask[k];
      sReL[k] = cReL[k] * m;
      sImL[k] = cImL[k] * m;
      sReR[k] = cReR[k] * m;
      sImR[k] = cImR[k] * m;
    }
    overlapAddStereoFrame(sReL, sImL, sReR, sImR, highWin, outL, outR, offset, highPad, origLen);
  };

  // Pre-fill ring buffer around frame 0
  for (let i = 0; i < lhHigh; i++) {
    const fIdx = i - halfLhHigh;
    analyzeIntoSlot(fIdx, i);
  }

  let lastReportedPct = 52;
  for (let t = 0; t < highNumFrames; t++) {
    if ((t & 15) === 0) checkCancelled();
    const centerSlot = (t + halfLhHigh) % lhHigh;
    const cReL = ringReL[centerSlot];
    const cImL = ringImL[centerSlot];
    const cReR = ringReR[centerSlot];
    const cImR = ringImR[centerSlot];
    const cMag = ringMag[centerSlot];
    const cCtr = ringCenter[centerSlot];
    const gKick = ringKickGate[centerSlot];

    // Only genuinely ambiguous energy (H ≈ P) goes to the diffuse/residual FX stem.
    // Clean harmonic ridges (wide stereo synth pads, vocals) and sharp transients stay isolated.
    for (let k = 0; k < highBins; k++) {
      // Horizontal (time) median = Harmonic component
      for (let s = 0; s < lhHigh; s++) {
        scratchHigh[s] = ringMag[s][k];
      }
      const H = insertionMedian(scratchHigh, lhHigh);

      // Vertical (frequency) median = Percussive component
      let cntP = 0;
      const k0 = Math.max(0, k - halfLpHigh);
      const k1 = Math.min(highBins - 1, k + halfLpHigh);
      for (let kk = k0; kk <= k1; kk++) {
        scratchHigh[cntP++] = cMag[kk];
      }
      const P = insertionMedian(scratchHigh, cntP);

      // Driedger 3-way soft Wiener mask (exact sum mH + mP + mR === 1.0)
      const hp = Math.pow(H + eps, wienerPower);
      const pp = Math.pow(P + eps, wienerPower);
      const domRatio = H >= P ? (H + eps) / (P + eps) : (P + eps) / (H + eps);
      const mResBase = 1 - smoothstep(1.0, hpssMargin, domRatio);

      // Keep strong harmonic ridges & clear transients cleanly separated; allow residual on diffuse blends
      const hpDenom = hp + pp + eps;
      const mH = (1 - mResBase * 0.85) * (hp / hpDenom);
      const mP = (1 - mResBase * 0.85) * (pp / hpDenom);

      const ctrRatio = cCtr[k];

      // 1. Kick Tok (centered percussive attack energy aligned with low-end kick hits)
      const kickClickShare = gKick * smoothstep(0.45, 0.85, ctrRatio) * kickTokWeight[k] * 0.72;
      const kt = mP * kickClickShare;
      mKickTok[k] = kt;

      // 2. Remaining percussive energy -> Drums & Percussion (claps, snares, hats, metal)
      const sideDrumToAmb = isStereo ? smoothstep(0.28, 0.04, ctrRatio) * 0.12 : 0;
      mDrums[k] = (mP - kt) * (1 - sideDrumToAmb);

      // 3. Harmonic split -> Bass Upper Harmonics / Vocals Center / Synths Stereo
      const bhShare = (1 - gKick * 0.45) * smoothstep(0.5, 0.88, ctrRatio) * bassHarmWeight[k] * 0.65;
      const bh = mH * bhShare;
      mBassHarm[k] = bh;

      const remH = mH - bh;
      // Local tonal clarity per bin (H vs P) instead of global band flatness so busy hi-hats never mute vocals
      const localTonality = smoothstep(0.85, 1.65, (H + eps) / (P + eps));
      const centerFocus = isStereo ? smoothstep(0.52, 0.82, ctrRatio) : 0.75;
      const vShare =
        vocalBandWeight[k] *
        centerFocus *
        (0.45 + 0.55 * localTonality) *
        (presetId === 'vocal-harmonic' ? 0.92 : 0.84);
      const vx = remH * vShare;
      mVocals[k] = vx;

      // Remaining clean harmonic content (including WIDE stereo pads & detuned leads!) stays in Synths
      mSynths[k] = remH - vx;

      // 4. Residual / Diffuse / FX / Reverb (exact complement guaranteeing sum === 1.0!)
      mAmbience[k] = Math.max(0, 1 - (mKickTok[k] + mBassHarm[k] + mDrums[k] + mVocals[k] + mSynths[k]));
    }

    const offset = t * highHop;
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mKickTok, kickL, kickR, offset);
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mBassHarm, bassL, bassR, offset);
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mDrums, drumsL, drumsR, offset);
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mVocals, vocalsL, vocalsR, offset);
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mSynths, synthsL, synthsR, offset);
    applyMaskAndAdd(cReL, cImL, cReR, cImR, mAmbience, ambienceL, ambienceR, offset);

    // Advance ring buffer by 1 frame
    const nextFrameIdx = t + halfLhHigh + 1;
    const overwriteSlot = t % lhHigh;
    analyzeIntoSlot(nextFrameIdx, overwriteSlot);

    // Throttled progress updates (52% -> 94%)
    const pct = 52 + Math.floor(((t + 1) / highNumFrames) * 42);
    if (pct >= lastReportedPct + 4) {
      lastReportedPct = pct;
      report(pct, `Separating frame ${t + 1} / ${highNumFrames}...`);
    }
  }

  report(96, 'Verifying reconstruction & computing per-stem metrics...');

  return finalizeSeparationResult(
    srcL,
    srcR,
    { kickL, kickR, bassL, bassR, drumsL, drumsR, vocalsL, vocalsR, synthsL, synthsR, ambienceL, ambienceR },
    sampleRate,
    isStereo ? 2 : 1,
    lowFft,
    highFft,
    lowSplitHz,
    hpssMargin,
    wienerPower,
    presetId,
    t0
  );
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
  totalOrigEnergy: number
): SeparatedStemStats {
  const n = left.length;
  let sumL2 = 0;
  let sumR2 = 0;
  let sumLR = 0;
  let peak = 0;
  // Simple 1-pole energy split (~160 Hz low vs >2 kHz high) for transparent leakage telemetry
  const alphaLow = 1 - Math.exp((-2 * Math.PI * 160) / Math.max(1000, sampleRate));
  const alphaHigh = 1 - Math.exp((-2 * Math.PI * 2000) / Math.max(1000, sampleRate));
  let lp1 = 0;
  let hp1 = 0;
  let lowE = 0;
  let highE = 0;
  let monoE = 0;

  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    const al = Math.abs(l);
    const ar = Math.abs(r);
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

  const meanSq = (sumL2 + sumR2) / (2 * Math.max(1, n));
  const rms = Math.sqrt(meanSq);
  const rmsDbfs = Number((20 * Math.log10(rms + 1e-12)).toFixed(1));
  const peakDbfs = Number((20 * Math.log10(peak + 1e-12)).toFixed(1));
  const crestFactorDb = Number(Math.max(0, peakDbfs - rmsDbfs).toFixed(1));
  const corr = sumLR / (Math.sqrt(sumL2 * sumR2) + 1e-12);
  const energySharePct = Number(
    clamp(((sumL2 + sumR2) / Math.max(1e-12, totalOrigEnergy)) * 100, 0, 100).toFixed(1)
  );
  const lowBandRatioPct = Number(clamp((lowE / (monoE + 1e-12)) * 100, 0, 100).toFixed(1));
  const highBandRatioPct = Number(clamp((highE / (monoE + 1e-12)) * 100, 0, 100).toFixed(1));

  return {
    id,
    label: STEM_META[id].label,
    roleDescription: STEM_META[id].roleDescription,
    rmsDbfs,
    peakDbfs,
    crestFactorDb,
    energySharePct,
    stereoCorrelation: Number(clamp(corr, -1, 1).toFixed(2)),
    lowBandRatioPct,
    highBandRatioPct,
    waveformPeaks: computeWaveformPeaks(left, right),
  };
}

function finalizeSeparationResult(
  srcL: Float32Array,
  srcR: Float32Array,
  bufs: {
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
  },
  sampleRate: number,
  channels: number,
  lowFftSize: number,
  highFftSize: number,
  lowSplitHz: number,
  hpssMargin: number,
  wienerPower: number,
  preset: SeparationPresetId,
  startMs: number
): AudioSeparationResult {
  const n = srcL.length;
  let origE = 0;
  let resE = 0;

  for (let i = 0; i < n; i++) {
    const sl =
      bufs.kickL[i] +
      bufs.bassL[i] +
      bufs.drumsL[i] +
      bufs.vocalsL[i] +
      bufs.synthsL[i] +
      bufs.ambienceL[i];
    const sr =
      bufs.kickR[i] +
      bufs.bassR[i] +
      bufs.drumsR[i] +
      bufs.vocalsR[i] +
      bufs.synthsR[i] +
      bufs.ambienceR[i];
    const dl = srcL[i] - sl;
    const dr = srcR[i] - sr;
    origE += srcL[i] * srcL[i] + srcR[i] * srcR[i];
    resE += dl * dl + dr * dr;
  }

  const reconstructionResidualDb =
    origE < 1e-12
      ? -120
      : Number(Math.max(-140, 10 * Math.log10((resE + 1e-24) / origE)).toFixed(1));

  const sumBufEnergy = (l: Float32Array, r: Float32Array) => {
    let e = 0;
    for (let i = 0; i < l.length; i++) e += l[i] * l[i] + r[i] * r[i];
    return e;
  };
  const totalStemEnergy =
    sumBufEnergy(bufs.kickL, bufs.kickR) +
    sumBufEnergy(bufs.bassL, bufs.bassR) +
    sumBufEnergy(bufs.drumsL, bufs.drumsR) +
    sumBufEnergy(bufs.vocalsL, bufs.vocalsR) +
    sumBufEnergy(bufs.synthsL, bufs.synthsR) +
    sumBufEnergy(bufs.ambienceL, bufs.ambienceR);
  const shareDenom = totalStemEnergy > 1e-12 ? totalStemEnergy : origE;

  const stems: SeparatedStemOutput[] = [
    { ...computeStemStats('kick', bufs.kickL, bufs.kickR, sampleRate, shareDenom), left: bufs.kickL, right: bufs.kickR },
    { ...computeStemStats('bass', bufs.bassL, bufs.bassR, sampleRate, shareDenom), left: bufs.bassL, right: bufs.bassR },
    { ...computeStemStats('drums', bufs.drumsL, bufs.drumsR, sampleRate, shareDenom), left: bufs.drumsL, right: bufs.drumsR },
    { ...computeStemStats('vocals', bufs.vocalsL, bufs.vocalsR, sampleRate, shareDenom), left: bufs.vocalsL, right: bufs.vocalsR },
    { ...computeStemStats('synths', bufs.synthsL, bufs.synthsR, sampleRate, shareDenom), left: bufs.synthsL, right: bufs.synthsR },
    { ...computeStemStats('ambience', bufs.ambienceL, bufs.ambienceR, sampleRate, shareDenom), left: bufs.ambienceL, right: bufs.ambienceR },
  ];

  const kickStats = stems[0];
  const bassStats = stems[1];
  const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    stems,
    metrics: {
      reconstructionResidualDb,
      processingTimeMs: Math.round(endMs - startMs),
      sampleRate,
      durationSec: Number((n / Math.max(1, sampleRate)).toFixed(3)),
      channels,
      lowFftSize,
      highFftSize,
      lowFreqResolutionHz: Number((sampleRate / lowFftSize).toFixed(2)),
      highFreqResolutionHz: Number((sampleRate / highFftSize).toFixed(2)),
      lowSplitHz,
      hpssMargin,
      wienerPower,
      preset,
      kickVsBassCrestDeltaDb: Number((kickStats.crestFactorDb - bassStats.crestFactorDb).toFixed(1)),
      kickLowSharePct: kickStats.lowBandRatioPct,
      bassLowSharePct: bassStats.lowBandRatioPct,
    },
    methodSummary: `Zero-phase 4th-order Butterworth crossover (${lowSplitHz} Hz) + dual-resolution STFT (${lowFftSize}-pt low / ${highFftSize}-pt full-band, exact sine-window COLA) + Driedger 3-way soft Wiener HPSS (margin ${hpssMargin.toFixed(2)}, p=${wienerPower.toFixed(1)}) + Mid/Side spatial masking.`,
    honestyNotice:
      'Signal-processing source separation (STFT HPSS + Mid/Side + transient gating). The 6 stems sum phase-coherently back to the original audio with minimal residual, without inventing sounds. Note that heavily limited masters can still share overlapping spectral content across stems compared to neural stem-separation models.',
  };
}

/**
 * Encodes stereo Float32Array audio buffers into a standard 16-bit or 24-bit PCM WAV byte array.
 * Applies transparent safety clamping at -0.0 dBFS so exported stems never wrap/distort.
 */
export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitDepth: 16 | 24 = 24
): Uint8Array {
  const numFrames = Math.min(left.length, right.length);
  const numChannels = 2;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  if (bitDepth === 16) {
    for (let i = 0; i < numFrames; i++) {
      const sl = clamp(left[i], -1, 1);
      const sr = clamp(right[i], -1, 1);
      view.setInt16(pos, sl < 0 ? Math.round(sl * 32768) : Math.round(sl * 32767), true);
      view.setInt16(pos + 2, sr < 0 ? Math.round(sr * 32768) : Math.round(sr * 32767), true);
      pos += 4;
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      const sl = clamp(left[i], -1, 1);
      const sr = clamp(right[i], -1, 1);
      const il = Math.max(-8388608, Math.min(8388607, Math.round(sl * 8388607)));
      const ir = Math.max(-8388608, Math.min(8388607, Math.round(sr * 8388607)));
      view.setUint8(pos, il & 0xff);
      view.setUint8(pos + 1, (il >> 8) & 0xff);
      view.setUint8(pos + 2, (il >> 16) & 0xff);
      view.setUint8(pos + 3, ir & 0xff);
      view.setUint8(pos + 4, (ir >> 8) & 0xff);
      view.setUint8(pos + 5, (ir >> 16) & 0xff);
      pos += 6;
    }
  }

  return new Uint8Array(buffer);
}
