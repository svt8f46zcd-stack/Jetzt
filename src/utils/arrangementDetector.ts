import type {
  ArrangementFeatureFrame,
  SectionCategory,
  TimelineSection,
  TimeSignatureOption,
} from '../types/analysis';

function beatsPerBarLocal(sig: TimeSignatureOption): number {
  if (sig === '3/4' || sig === '6/8') return 3;
  return 4;
}

function barsToSecLocal(bars: number, bpm: number, sig: TimeSignatureOption): number {
  return bars * beatsPerBarLocal(sig) * (60 / bpm);
}

interface BarStats {
  barNumber: number; // 1-based
  startSec: number;
  endSec: number;
  meanRmsDb: number;
  meanLow: number;
  meanMid: number;
  meanHigh: number;
  meanTransients: number;
  meanFlux: number;
}

interface FrameInterval {
  startSec: number;
  endSec: number;
  frame: ArrangementFeatureFrame;
}

function buildFrameIntervals(
  frames: ArrangementFeatureFrame[],
  durationSec: number
): FrameInterval[] {
  if (frames.length === 0) return [];
  const sorted = [...frames]
    .filter((f) => Number.isFinite(f.timeSec))
    .sort((a, b) => a.timeSec - b.timeSec);
  if (sorted.length === 0) return [];

  // Estimate nominal frame step from median positive timestamp delta (fallback 1.0 s)
  const deltas: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i].timeSec - sorted[i - 1].timeSec;
    if (d > 1e-6) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const nominalStep =
    deltas.length > 0 ? deltas[Math.floor(deltas.length / 2)] : Math.max(0.1, durationSec);

  const intervals: FrameInterval[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const startSec = Math.max(0, sorted[i].timeSec);
    const nextStart =
      i + 1 < sorted.length ? sorted[i + 1].timeSec : startSec + nominalStep;
    const endSec = Math.min(durationSec, Math.max(startSec + 1e-6, nextStart));
    if (startSec < durationSec) {
      intervals.push({ startSec, endSec, frame: sorted[i] });
    }
  }
  return intervals;
}

function aggregateBarStats(
  frames: ArrangementFeatureFrame[],
  bpm: number,
  preRollSeconds: number,
  timeSignature: TimeSignatureOption,
  durationSec: number
): BarStats[] {
  const barSec = barsToSecLocal(1, bpm, timeSignature);
  const safePreRoll = Math.max(0, Math.min(durationSec, preRollSeconds));
  const usableDur = Math.max(0, durationSec - safePreRoll);
  if (usableDur <= 1e-4) return [];

  const intervals = buildFrameIntervals(frames, durationSec);
  const totalBars = Math.max(1, Math.ceil(usableDur / barSec));
  const bars: BarStats[] = [];

  for (let b = 0; b < totalBars; b++) {
    const startSec = safePreRoll + b * barSec;
    if (startSec >= durationSec - 1e-4) break;
    // Avoid creating a degenerate micro-tail (< 0.05 s) as a separate bar; fold it into the previous bar instead
    if (b > 0 && durationSec - startSec < 0.05) {
      bars[bars.length - 1].endSec = durationSec;
      break;
    }
    const endSec = Math.min(durationSec, safePreRoll + (b + 1) * barSec);

    // Exact temporal overlap weighting across actual frame timestamps (zero integer-second rounding)
    let weightSum = 0;
    let rmsSum = 0;
    let lowSum = 0;
    let midSum = 0;
    let highSum = 0;
    let trSum = 0;
    let fluxSum = 0;

    for (const iv of intervals) {
      if (iv.endSec <= startSec) continue;
      if (iv.startSec >= endSec) break;
      const overlap = Math.min(iv.endSec, endSec) - Math.max(iv.startSec, startSec);
      if (overlap <= 0) continue;
      const f = iv.frame;
      weightSum += overlap;
      rmsSum += f.rmsDb * overlap;
      lowSum += f.lowEnergy * overlap;
      midSum += f.midEnergy * overlap;
      highSum += f.highEnergy * overlap;
      trSum += f.transientDensity * overlap;
      fluxSum += f.spectralFlux * overlap;
    }

    if (weightSum <= 0) {
      // Sparse fallback: pick nearest frame by midpoint timestamp if frames exist
      if (intervals.length > 0) {
        const midBar = 0.5 * (startSec + endSec);
        let nearest = intervals[0];
        let bestDist = Math.abs(0.5 * (nearest.startSec + nearest.endSec) - midBar);
        for (let k = 1; k < intervals.length; k++) {
          const dist = Math.abs(0.5 * (intervals[k].startSec + intervals[k].endSec) - midBar);
          if (dist < bestDist) {
            bestDist = dist;
            nearest = intervals[k];
          }
        }
        const f = nearest.frame;
        bars.push({
          barNumber: b + 1,
          startSec,
          endSec,
          meanRmsDb: f.rmsDb,
          meanLow: f.lowEnergy,
          meanMid: f.midEnergy,
          meanHigh: f.highEnergy,
          meanTransients: f.transientDensity,
          meanFlux: f.spectralFlux,
        });
      } else {
        bars.push({
          barNumber: b + 1,
          startSec,
          endSec,
          meanRmsDb: -60,
          meanLow: 0,
          meanMid: 0,
          meanHigh: 0,
          meanTransients: 0,
          meanFlux: 0,
        });
      }
      continue;
    }

    bars.push({
      barNumber: b + 1,
      startSec,
      endSec,
      meanRmsDb: rmsSum / weightSum,
      meanLow: lowSum / weightSum,
      meanMid: midSum / weightSum,
      meanHigh: highSum / weightSum,
      meanTransients: trSum / weightSum,
      meanFlux: fluxSum / weightSum,
    });
  }

  // Guarantee exact final boundary matches original audio duration
  if (bars.length > 0) {
    bars[bars.length - 1].endSec = durationSec;
  }

  return bars;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

/**
 * Full-length bar-aligned arrangement detector for uploaded audio tracks.
 * Uses exact frame timestamps (overlap-weighted per bar), preserves detected downbeat phase,
 * produces continuous gap-free/overlap-free boundaries, and preserves original audio duration.
 */
export function detectArrangementSections(
  frames: ArrangementFeatureFrame[],
  bpm: number,
  preRollSeconds: number,
  timeSignature: TimeSignatureOption,
  durationSec: number
): TimelineSection[] {
  if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
    return [];
  }
  const barSec = barsToSecLocal(1, bpm, timeSignature);
  if (!Number.isFinite(barSec) || barSec <= 0) return [];
  const exactDuration = Math.max(0, durationSec);
  const safePreRoll = Number.isFinite(preRollSeconds) ? preRollSeconds : 0;
  const preRoll = Math.max(0, Math.min(exactDuration, safePreRoll));
  const preRollRounded = Number(preRoll.toFixed(3));
  const exactDurationRounded = Number(exactDuration.toFixed(3));
  const result: TimelineSection[] = [];

  if (preRoll > 0.0005) {
    result.push({
      id: 'preroll',
      name: 'Pre-Roll / Pickup',
      category: 'Intro',
      startBar: 0,
      lengthBars: Number((preRoll / barSec).toFixed(3)),
      startSec: 0,
      endSec: preRollRounded,
      durationSec: preRollRounded,
      lufs: null,
      timeStatus: 'Audio-Detected',
      confidence: 0.72,
      summary: `${preRoll.toFixed(3)} s audio pre-roll before Bar 1 downbeat`,
    });
  }

  const barStats = aggregateBarStats(frames, bpm, preRoll, timeSignature, exactDuration);
  if (barStats.length === 0) {
    return result;
  }

  // Build phrase blocks: base 4-bar resolution on short tracks; on >=48-bar tracks use 8-bar phrases
  // EXCEPT split into two 4-bar blocks whenever an abrupt break/transition jump occurs mid-phrase.
  interface Block {
    startBar: number;
    endBar: number; // exclusive
    startSec: number;
    endSec: number;
    rmsDb: number;
    low: number;
    high: number;
    transients: number;
    flux: number;
    rawCategory: SectionCategory;
  }

  const rmsAll = barStats.map((b) => b.meanRmsDb);
  const lowAll = barStats.map((b) => b.meanLow);
  const trAll = barStats.map((b) => b.meanTransients);

  const p90Rms = percentile(rmsAll, 90);
  const p70Rms = percentile(rmsAll, 70);
  const p35Rms = percentile(rmsAll, 35);
  const p90Low = percentile(lowAll, 90);
  const p65Low = percentile(lowAll, 65);
  const p35Low = percentile(lowAll, 35);
  const p55Tr = percentile(trAll, 55);

  const makeBlock = (slice: BarStats[]): Block => {
    const n = slice.length;
    return {
      startBar: slice[0].barNumber,
      endBar: slice[slice.length - 1].barNumber + 1,
      startSec: slice[0].startSec,
      endSec: slice[slice.length - 1].endSec,
      rmsDb: slice.reduce((a, b) => a + b.meanRmsDb, 0) / n,
      low: slice.reduce((a, b) => a + b.meanLow, 0) / n,
      high: slice.reduce((a, b) => a + b.meanHigh, 0) / n,
      transients: slice.reduce((a, b) => a + b.meanTransients, 0) / n,
      flux: slice.reduce((a, b) => a + b.meanFlux, 0) / n,
      rawCategory: 'Drop',
    };
  };

  const baseBlockSize = barStats.length >= 48 ? 8 : 4;
  const blocks: Block[] = [];
  for (let i = 0; i < barStats.length; i += baseBlockSize) {
    const slice = barStats.slice(i, Math.min(barStats.length, i + baseBlockSize));
    if (baseBlockSize === 8 && slice.length > 4) {
      const firstHalf = makeBlock(slice.slice(0, 4));
      const secondHalf = makeBlock(slice.slice(4));
      const abruptRmsShift = Math.abs(firstHalf.rmsDb - secondHalf.rmsDb) >= 4.0;
      const abruptLowShift = Math.abs(firstHalf.low - secondHalf.low) >= 0.28;
      if (abruptRmsShift || abruptLowShift) {
        blocks.push(firstHalf, secondHalf);
        continue;
      }
    }
    blocks.push(makeBlock(slice));
  }

  // Anchor high-energy classification against p90 as well as p70 so recordings with long quiet
  // passages (where >=70% of bars are quiet) never mislabel quiet ambient passages as Drops.
  const highRmsThreshold = Math.max(-26, Math.max(p70Rms - 1.5, p90Rms - 4.0));
  const highLowThreshold = Math.max(0.18, Math.max(p65Low * 0.82, p90Low * 0.65));
  const lowRmsThreshold = Math.min(highRmsThreshold - 2.5, Math.max(p35Rms + 0.8, p90Rms - 8.5));
  const lowEnergyThreshold = Math.min(highLowThreshold * 0.85, Math.max(p35Low * 0.9, p90Low * 0.35));
  const trackIsUniformlyQuiet = p90Rms < -28 || p90Low < 0.15;

  // Classify each phrase block using relative energy, low-end presence, and novelty slopes
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const next = blocks[i + 1];
    const prev = blocks[i - 1];
    const isFirst = i === 0;
    const isLast = i === blocks.length - 1;

    if (trackIsUniformlyQuiet) {
      b.rawCategory = isFirst ? 'Intro' : isLast ? 'Outro' : 'Break';
      continue;
    }

    const isHighEnergy = b.rmsDb >= highRmsThreshold && b.low >= highLowThreshold;
    const isLowEnergy = b.rmsDb <= lowRmsThreshold || b.low <= lowEnergyThreshold;
    const risesIntoDrop =
      next &&
      next.rmsDb >= highRmsThreshold &&
      next.rmsDb - b.rmsDb >= 1.6 &&
      next.low > b.low * 1.15 &&
      (b.transients >= p55Tr * 0.8 || b.flux >= (prev?.flux ?? 0));

    if (isFirst && !isHighEnergy) {
      b.rawCategory = 'Intro';
    } else if (isLast && (b.rmsDb < highRmsThreshold - 1.0 || b.low < highLowThreshold * 0.85)) {
      b.rawCategory = 'Outro';
    } else if (risesIntoDrop && !isHighEnergy) {
      b.rawCategory = 'Build-up';
    } else if (isHighEnergy) {
      b.rawCategory = 'Drop';
    } else if (isLowEnergy) {
      b.rawCategory = i <= 1 ? 'Intro' : 'Break';
    } else {
      if (next && next.rmsDb >= highRmsThreshold && next.low > b.low * 1.1) {
        b.rawCategory = 'Build-up';
      } else if (prev && prev.rawCategory === 'Intro' && i <= 2) {
        b.rawCategory = 'Intro';
      } else if (b.rmsDb >= highRmsThreshold - 1.2 && b.low >= highLowThreshold * 0.9 && b.transients >= p55Tr * 0.85) {
        b.rawCategory = 'Drop';
      } else {
        b.rawCategory = 'Break';
      }
    }
  }

  // Merge adjacent blocks of identical category (unless a large internal contrast jump occurs)
  const merged: Array<{
    category: SectionCategory;
    startBar: number;
    endBar: number;
    startSec: number;
    endSec: number;
    rmsDb: number;
    low: number;
    high: number;
    transients: number;
    count: number;
  }> = [];

  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    const largeEnergyJump = prev && Math.abs(prev.rmsDb - b.rmsDb) > 3.5;
    if (prev && prev.category === b.rawCategory && !largeEnergyJump) {
      const totalCount = prev.count + 1;
      prev.rmsDb = (prev.rmsDb * prev.count + b.rmsDb) / totalCount;
      prev.low = (prev.low * prev.count + b.low) / totalCount;
      prev.high = (prev.high * prev.count + b.high) / totalCount;
      prev.transients = (prev.transients * prev.count + b.transients) / totalCount;
      prev.endBar = b.endBar;
      prev.endSec = b.endSec;
      prev.count = totalCount;
    } else {
      merged.push({
        category: b.rawCategory,
        startBar: b.startBar,
        endBar: b.endBar,
        startSec: b.startSec,
        endSec: b.endSec,
        rmsDb: b.rmsDb,
        low: b.low,
        high: b.high,
        transients: b.transients,
        count: 1,
      });
    }
  }

  // Number sections per category cleanly while enforcing exact continuity (zero gaps/overlaps)
  const catCounts: Record<SectionCategory, number> = {
    Intro: 0,
    Break: 0,
    'Build-up': 0,
    Drop: 0,
    Outro: 0,
  };

  merged.forEach((m, idx) => {
    catCounts[m.category] += 1;
    const n = catCounts[m.category];
    const isLastSection = idx === merged.length - 1;

    // Exact continuity with previous section's endSec (eliminates any 0.001 s rounding gap/overlap)
    const startSecRounded =
      result.length > 0 ? result[result.length - 1].endSec : Number(m.startSec.toFixed(3));
    const endSecRounded = isLastSection
      ? exactDurationRounded
      : Math.max(startSecRounded, Number(m.endSec.toFixed(3)));
    const exactDur = Math.max(0, Number((endSecRounded - startSecRounded).toFixed(3)));
    const lengthBars = Number((exactDur / barSec).toFixed(3));

    const energySpread = Math.max(1, p90Rms - p35Rms);
    const conf = Number(
      Math.max(
        0.4,
        Math.min(
          0.85,
          0.5 + (Math.abs(m.rmsDb - (p90Rms + p35Rms) * 0.5) / energySpread) * 0.25
        )
      ).toFixed(2)
    );

    const catSlug = m.category.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const name =
      m.category === 'Intro' || m.category === 'Outro'
        ? n === 1
          ? `${m.category} (Detected)`
          : `${m.category} ${n} (Detected)`
        : `${m.category} ${n}`;

    result.push({
      id: `detected-${catSlug}-${idx + 1}`,
      name,
      category: m.category,
      startBar: m.startBar,
      lengthBars,
      startSec: startSecRounded,
      endSec: endSecRounded,
      durationSec: exactDur,
      lufs: Number(m.rmsDb.toFixed(1)),
      timeStatus: 'Audio-Detected',
      confidence: conf,
      summary: `Audio-detected ${m.category.toLowerCase()} (bar-grid estimated, verify musically) · mean RMS ${m.rmsDb.toFixed(1)} dBFS · transient density ${m.transients.toFixed(1)}/s`,
    });
  });

  return result;
}
