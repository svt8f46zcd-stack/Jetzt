export interface CdjWaveformData {
  /** Number of columns across the entire track duration. */
  bins: number;
  durationSec: number;
  /** Normalized peak envelope [0..1] for each column. */
  overall: Float32Array;
  /** Normalized low-band (< 220 Hz: kick/sub) energy [0..1]. */
  low: Float32Array;
  /** Normalized mid-band (220 Hz - 2.5 kHz: vocals/snare/synths) energy [0..1]. */
  mid: Float32Array;
  /** Normalized high-band (> 2.5 kHz: hats/claps/air) energy [0..1]. */
  high: Float32Array;
}

export interface CdjWaveformPhrase {
  name: string;
  category: 'Intro' | 'Break' | 'Build-up' | 'Drop' | 'Outro';
  startSec: number;
  endSec: number;
  startBar: number;
  lengthBars: number;
}

/**
 * Computes a high-resolution Pioneer CDJ-3000 / rekordbox-style 3-band waveform directly
 * from decoded stereo PCM buffers using a cascaded 1-pole crossover (zero FFT overhead).
 *
 * Bands:
 * - low:  < 220 Hz (kick & sub-bass)
 * - mid:  220 Hz – 2.5 kHz (vocals, snare body, synths, leads)
 * - high: > 2.5 kHz (hi-hats, claps, metallic percussion, air)
 */
export function buildCdjWaveform(
  chL: Float32Array,
  chR: Float32Array | undefined,
  sampleRate: number,
  targetBins = 480
): CdjWaveformData {
  const numFrames = chL.length;
  const safeBins = Math.max(16, Math.min(32768, Math.floor(targetBins)));
  const overall = new Float32Array(safeBins);
  const low = new Float32Array(safeBins);
  const mid = new Float32Array(safeBins);
  const high = new Float32Array(safeBins);

  if (numFrames === 0 || sampleRate <= 0) {
    return { bins: safeBins, durationSec: 0, overall, low, mid, high };
  }

  const right = chR && chR.length === numFrames ? chR : chL;
  const durationSec = numFrames / sampleRate;

  // Cascaded 2nd-order-style 1-pole low-pass coefficients at 220 Hz and 2500 Hz
  const dt = 1 / sampleRate;
  const rcLow = 1 / (2 * Math.PI * 220);
  const aLow = dt / (rcLow + dt);
  const rcHigh = 1 / (2 * Math.PI * 2500);
  const aHigh = dt / (rcHigh + dt);

  let lpLowL1 = 0;
  let lpLowL2 = 0;
  let lpMidL1 = 0;
  let lpMidL2 = 0;
  let lpLowR1 = 0;
  let lpLowR2 = 0;
  let lpMidR1 = 0;
  let lpMidR2 = 0;

  const isStereo = right !== chL;
  const samplesPerBin = numFrames / safeBins;
  const stride = numFrames > 24_000_000 ? 2 : 1;
  const aLowS = stride === 1 ? aLow : (dt * stride) / (rcLow + dt * stride);
  const aHighS = stride === 1 ? aHigh : (dt * stride) / (rcHigh + dt * stride);

  let maxOverall = 0;
  let maxLow = 0;
  let maxMid = 0;
  let maxHigh = 0;

  for (let b = 0; b < safeBins; b++) {
    const start = Math.floor(b * samplesPerBin);
    const end = Math.min(numFrames, Math.max(start + 1, Math.floor((b + 1) * samplesPerBin)));

    let peak = 0;
    let sumLow2 = 0;
    let sumMid2 = 0;
    let sumHigh2 = 0;
    let count = 0;

    for (let i = start; i < end; i += stride) {
      const rawL = chL[i];
      const rawR = isStereo ? right[i] : rawL;
      const l = Number.isFinite(rawL) ? rawL : 0;
      const r = Number.isFinite(rawR) ? rawR : 0;

      const absL = l < 0 ? -l : l;
      const absR = r < 0 ? -r : r;
      const abs = absL > absR ? absL : absR;
      if (abs > peak) peak = abs;

      // Two-stage low-pass per channel for true stereo band energy (zero anti-phase cancellation)
      lpLowL1 += aLowS * (l - lpLowL1);
      lpLowL2 += aLowS * (lpLowL1 - lpLowL2);
      const sLowL = lpLowL2;
      lpMidL1 += aHighS * (l - lpMidL1);
      lpMidL2 += aHighS * (lpMidL1 - lpMidL2);
      const sMidL = lpMidL2 - sLowL;
      const sHighL = l - lpMidL2;

      if (isStereo) {
        lpLowR1 += aLowS * (r - lpLowR1);
        lpLowR2 += aLowS * (lpLowR1 - lpLowR2);
        const sLowR = lpLowR2;
        lpMidR1 += aHighS * (r - lpMidR1);
        lpMidR2 += aHighS * (lpMidR1 - lpMidR2);
        const sMidR = lpMidR2 - sLowR;
        const sHighR = r - lpMidR2;

        sumLow2 += 0.5 * (sLowL * sLowL + sLowR * sLowR);
        sumMid2 += 0.5 * (sMidL * sMidL + sMidR * sMidR);
        sumHigh2 += 0.5 * (sHighL * sHighL + sHighR * sHighR);
      } else {
        sumLow2 += sLowL * sLowL;
        sumMid2 += sMidL * sMidL;
        sumHigh2 += sHighL * sHighL;
      }
      count++;
    }

    const inv = count > 0 ? 1 / count : 0;
    const rLow = Math.sqrt(sumLow2 * inv);
    const rMid = Math.sqrt(sumMid2 * inv);
    const rHigh = Math.sqrt(sumHigh2 * inv);

    overall[b] = peak;
    low[b] = rLow;
    mid[b] = rMid;
    high[b] = rHigh;

    if (peak > maxOverall) maxOverall = peak;
    if (rLow > maxLow) maxLow = rLow;
    if (rMid > maxMid) maxMid = rMid;
    if (rHigh > maxHigh) maxHigh = rHigh;
  }

  // Normalize each band with gentle perceptual gamma so quiet breakdowns remain visually readable
  // Keep silent tracks strictly at 0 without amplifying numerical noise/denormals.
  if (maxOverall > 1e-9) {
    for (let b = 0; b < safeBins; b++) {
      overall[b] = Math.min(1, overall[b] / maxOverall);
      low[b] = maxLow > 1e-9 ? Math.min(1, Math.pow(low[b] / maxLow, 0.85)) : 0;
      mid[b] = maxMid > 1e-9 ? Math.min(1, Math.pow(mid[b] / maxMid, 0.85)) : 0;
      high[b] = maxHigh > 1e-9 ? Math.min(1, Math.pow(high[b] / maxHigh, 0.85)) : 0;
    }
  } else {
    overall.fill(0);
    low.fill(0);
    mid.fill(0);
    high.fill(0);
  }

  return { bins: safeBins, durationSec, overall, low, mid, high };
}

/**
 * Generates visible beatgrid ticks inside a time window [windowStartSec, windowEndSec].
 * Used by the scrolling Pioneer CDJ-3000 waveform renderer.
 */
export function computeBeatTicksInWindow(
  bpm: number | null,
  downbeatOffsetSec: number | null,
  windowStartSec: number,
  windowEndSec: number,
  durationSec: number
): Array<{ timeSec: number; isBar: boolean; barNumber: number; beatInBar: number }> {
  if (!bpm || bpm <= 0 || !Number.isFinite(bpm)) return [];
  const beatDur = 60 / bpm;
  const anchor = downbeatOffsetSec ?? 0;
  const firstBeatIdx = Math.floor((Math.max(0, windowStartSec) - anchor) / beatDur);
  const lastBeatIdx = Math.ceil((Math.min(durationSec, windowEndSec) - anchor) / beatDur);

  const ticks: Array<{ timeSec: number; isBar: boolean; barNumber: number; beatInBar: number }> = [];
  for (let idx = firstBeatIdx; idx <= lastBeatIdx; idx++) {
    const t = anchor + idx * beatDur;
    if (t < 0 || t > durationSec) continue;
    const beatMod = ((idx % 4) + 4) % 4;
    const isBar = beatMod === 0;
    const barNumber = Math.floor(idx / 4) + 1;
    ticks.push({ timeSec: t, isBar, barNumber, beatInBar: beatMod + 1 });
  }
  return ticks;
}

/**
 * Aligns a beatgrid phase (`currentOffsetSec`) onto the real sharpest low-frequency
 * kick transient attack across the track (within ±`maxShiftSec`, default ±60 ms).
 * Preserves the exact bar index (only shifts sub-beat phase error caused by encoder padding
 * or coarse FFT hops) so every red Bar line sits dead-on the kick transient.
 */
export function snapGridToTransient(
  chL: Float32Array,
  chR: Float32Array | undefined,
  sampleRate: number,
  bpm: number,
  currentOffsetSec: number,
  maxShiftSec = 0.06
): { snappedOffsetSec: number; shiftMs: number } {
  if (!bpm || bpm <= 0 || !Number.isFinite(bpm) || !Number.isFinite(currentOffsetSec) || sampleRate <= 0 || chL.length === 0) {
    return { snappedOffsetSec: Number.isFinite(currentOffsetSec) ? currentOffsetSec : 0, shiftMs: 0 };
  }

  const right = chR && chR.length === chL.length ? chR : chL;
  const isStereo = right !== chL;
  const durationSec = chL.length / sampleRate;
  const beatSec = 60 / bpm;

  // Build fast 2 ms resolution low-passed onset envelope over up to 180 seconds from active section
  const stepSec = 0.002;
  const stepSamples = Math.max(1, Math.round(sampleRate * stepSec));
  const maxFrames = Math.min(chL.length, Math.round(sampleRate * 180));
  const envLen = Math.floor(maxFrames / stepSamples);
  if (envLen < 10) return { snappedOffsetSec: currentOffsetSec, shiftMs: 0 };

  const env = new Float32Array(envLen);
  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * 180);
  const alpha = dt / (rc + dt);
  let lpL = 0;
  let lpR = 0;

  for (let e = 0; e < envLen; e++) {
    const start = e * stepSamples;
    const end = Math.min(maxFrames, start + stepSamples);
    let energy = 0;
    for (let i = start; i < end; i++) {
      const l = Number.isFinite(chL[i]) ? chL[i] : 0;
      lpL += alpha * (l - lpL);
      if (isStereo) {
        const r = Number.isFinite(right[i]) ? right[i] : 0;
        lpR += alpha * (r - lpR);
        energy += 0.5 * (lpL * lpL + lpR * lpR);
      } else {
        energy += lpL * lpL;
      }
    }
    env[e] = Math.sqrt(energy / Math.max(1, end - start));
  }

  // Positive first derivative highlights the exact rising edge (transient start) of every kick
  const onset = new Float32Array(envLen);
  let maxOnset = 0;
  for (let e = 1; e < envLen; e++) {
    const d = env[e] - env[e - 1];
    if (d > 0) {
      onset[e] = d;
      if (d > maxOnset) maxOnset = d;
    }
  }

  // Do NOT shift silent or flat tracks away from currentOffsetSec
  if (maxOnset <= 1e-8) {
    return { snappedOffsetSec: Number(currentOffsetSec.toFixed(4)), shiftMs: 0 };
  }

  const maxShiftSteps = Math.round(Math.max(0, maxShiftSec) / stepSec);
  const maxTimeSec = Math.min(durationSec - stepSec, envLen * stepSec);
  let bestShift = 0;
  let bestScore = 0;

  for (let s = -maxShiftSteps; s <= maxShiftSteps; s++) {
    const shiftSec = s * stepSec;
    let score = 0;
    let count = 0;
    for (let t = currentOffsetSec + shiftSec; t < maxTimeSec; t += beatSec) {
      if (t < 0) continue;
      const idx = Math.round(t / stepSec);
      if (idx >= 1 && idx < envLen - 1) {
        // Sharp local kernel centered on the exact beat tick
        score += onset[idx] * 0.6 + onset[idx - 1] * 0.25 + onset[idx + 1] * 0.15;
        count++;
      }
    }
    const avg = count > 0 ? score / count : 0;
    if (avg > bestScore) {
      bestScore = avg;
      bestShift = shiftSec;
    }
  }

  if (bestScore <= 1e-8) {
    return { snappedOffsetSec: Number(currentOffsetSec.toFixed(4)), shiftMs: 0 };
  }

  const barSec = beatSec * 4;
  let snapped = currentOffsetSec + bestShift;
  while (snapped < 0) snapped += barSec;
  return {
    snappedOffsetSec: Number(snapped.toFixed(4)),
    shiftMs: Math.round(bestShift * 1000),
  };
}
