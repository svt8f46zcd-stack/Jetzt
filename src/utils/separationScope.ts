export type SeparationScope = 'full' | 'preview30';

/**
 * Mandatory default processing scope: always process the complete track without automatic truncation.
 * Users can still explicitly opt into `preview30` for fast 30-second peak previewing.
 */
export const DEFAULT_SEPARATION_SCOPE: SeparationScope = 'full';

export const PREVIEW_WINDOW_SEC = 30;

export interface SeparationRangeSelection {
  scope: SeparationScope;
  sampleRate: number;
  originalFrames: number;
  originalDurationSec: number;
  sliceStartFrame: number;
  sliceLengthFrames: number;
  sliceStartSec: number;
  processedDurationSec: number;
  wasSliced: boolean;
}

/**
 * Selects the exact PCM frame range to process for a separation run.
 * - In `'full'` mode (default): NEVER truncates the track regardless of length (30s, 60s, 3m, 6m, 10m+).
 * - In `'preview30'` mode: slices a 30-second window centered on the highest-RMS section
 *   only when the track is strictly longer than 30 seconds.
 */
export function selectSeparationRange(
  channel0: Float32Array | null,
  totalFrames: number,
  sampleRate: number,
  scope: SeparationScope = DEFAULT_SEPARATION_SCOPE
): SeparationRangeSelection {
  const safeSr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(totalFrames) ? totalFrames : 0));
  const originalDurationSec = Number((safeTotal / safeSr).toFixed(3));

  if (scope === 'full' || safeTotal === 0) {
    return {
      scope: 'full',
      sampleRate: safeSr,
      originalFrames: safeTotal,
      originalDurationSec,
      sliceStartFrame: 0,
      sliceLengthFrames: safeTotal,
      sliceStartSec: 0,
      processedDurationSec: originalDurationSec,
      wasSliced: false,
    };
  }

  const targetFrames = Math.round(safeSr * PREVIEW_WINDOW_SEC);
  if (safeTotal <= targetFrames) {
    return {
      scope: 'preview30',
      sampleRate: safeSr,
      originalFrames: safeTotal,
      originalDurationSec,
      sliceStartFrame: 0,
      sliceLengthFrames: safeTotal,
      sliceStartSec: 0,
      processedDurationSec: originalDurationSec,
      wasSliced: false,
    };
  }

  let bestStart = Math.min(Math.max(0, safeTotal - targetFrames), Math.floor(safeTotal * 0.35));
  if (channel0 && channel0.length >= safeTotal) {
    let bestEnergy = -1;
    const step = Math.max(1, Math.round(safeSr * 5));
    const stride = 64;
    for (let s = 0; s + targetFrames <= safeTotal; s += step) {
      let sum = 0;
      const end = s + targetFrames;
      for (let i = s; i < end; i += stride) {
        const v = channel0[i];
        if (Number.isFinite(v)) sum += v * v;
      }
      if (sum > bestEnergy) {
        bestEnergy = sum;
        bestStart = s;
      }
    }
  }

  const sliceStartSec = Number((bestStart / safeSr).toFixed(3));
  const processedDurationSec = Number((targetFrames / safeSr).toFixed(3));

  return {
    scope: 'preview30',
    sampleRate: safeSr,
    originalFrames: safeTotal,
    originalDurationSec,
    sliceStartFrame: bestStart,
    sliceLengthFrames: targetFrames,
    sliceStartSec,
    processedDurationSec,
    wasSliced: true,
  };
}

export interface SeparationRunTracker {
  /** Starts a new run generation and invalidates any previous in-flight run. */
  startRun(): number;
  /** Cancels the currently active run (if any) and advances the generation token. */
  cancelActiveRun(): number;
  /** Returns true only if `runId` is still the active, uncancelled run. */
  isCurrent(runId: number): boolean;
  /** Returns the active run ID, or null when idle/cancelled. */
  getActiveRunId(): number | null;
}

/**
 * Generation-based lifecycle guard preventing async fetch/decode/worker race conditions
 * when cancelling a separation run and immediately restarting another run.
 */
export function createSeparationRunTracker(): SeparationRunTracker {
  let seq = 0;
  let activeRunId: number | null = null;

  return {
    startRun() {
      seq += 1;
      activeRunId = seq;
      return activeRunId;
    },
    cancelActiveRun() {
      seq += 1;
      activeRunId = null;
      return seq;
    },
    isCurrent(runId: number) {
      return activeRunId !== null && activeRunId === runId;
    },
    getActiveRunId() {
      return activeRunId;
    },
  };
}
