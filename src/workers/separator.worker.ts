import {
  SeparationCancelledError,
  type SeparatedStemId,
  type SeparatedStemStats,
  type SeparationOptions,
  type SeparationQualityMetrics,
} from '../utils/audioSeparator';
import {
  collectUniqueTransferables,
  runSeparationAdapter,
} from '../utils/separationAdapter';
import type {
  LeakageMatrix6x6,
  ReconstructionMetrics,
  ResidualChannelOutput,
  ResolvedSeparationBackend,
  SeparationBackendMode,
  SeparationDiagnostics,
  SeparationIsolationReport,
  StemConfidenceScore,
  StereoAudioBufferData,
} from '../utils/separationTypes';

export interface SeparatorWorkerRequest {
  left: Float32Array;
  right?: Float32Array;
  sampleRate: number;
  options: Omit<SeparationOptions, 'onProgress'> & { mode?: SeparationBackendMode };
  /** Optional explicit backend mode; omitted defaults strictly to 'legacy-dsp'. */
  engineMode?: SeparationBackendMode;
  /** Optional control message for clean cancellation. */
  type?: 'separate' | 'cancel';
}

export type SeparatorWorkerDoneMessage = {
  type: 'done';
  stems: Array<SeparatedStemStats & { left: Float32Array; right: Float32Array }>;
  metrics: SeparationQualityMetrics;
  methodSummary: string;
  honestyNotice: string;
  // Additive Phase 4 optional fields (legacy consumers can ignore these safely)
  engineMode?: ResolvedSeparationBackend;
  requestedMode?: SeparationBackendMode;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  residual?: ResidualChannelOutput;
  lowResidual?: StereoAudioBufferData;
  midHighResidual?: StereoAudioBufferData;
  reconstruction?: ReconstructionMetrics;
  confidence?: Record<SeparatedStemId, StemConfidenceScore>;
  leakageMatrix?: LeakageMatrix6x6;
  isolationReport?: SeparationIsolationReport;
  diagnostics?: SeparationDiagnostics;
};

export type SeparatorWorkerMessage =
  | { type: 'progress'; percent: number; stage: string }
  | SeparatorWorkerDoneMessage
  | { type: 'cancelled' }
  | { type: 'error'; message: string };

/**
 * Pure request executor shared by the Web Worker runtime and Node regression tests.
 * Always keeps `stems` strictly at the 6 target stems and puts residual separately.
 */
export function executeSeparatorRequest(
  request: SeparatorWorkerRequest,
  onProgress?: (percent: number, stage: string) => void,
  shouldCancel?: () => boolean
): { message: SeparatorWorkerDoneMessage; transferables: ArrayBuffer[] } {
  const { left, right, sampleRate, options, engineMode } = request;
  if (!left || left.length === 0) {
    throw new Error('Cannot separate empty audio buffer.');
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sample rate: ${sampleRate}`);
  }

  // Legacy DSP MUST remain the strict default when no engine mode is explicitly provided.
  const requestedMode: SeparationBackendMode = engineMode ?? options?.mode ?? 'legacy-dsp';

  const result = runSeparationAdapter(left, right, sampleRate, {
    ...options,
    mode: requestedMode,
    onProgress,
    shouldCancel: shouldCancel ?? options?.shouldCancel,
  });

  if (result.stems.length !== 6) {
    throw new Error(`Expected exactly 6 target stems, received ${result.stems.length}.`);
  }

  const arraysToTransfer: Array<Float32Array | undefined> = [];
  for (const s of result.stems) {
    arraysToTransfer.push(s.left, s.right);
  }
  arraysToTransfer.push(result.residual?.left, result.residual?.right);
  arraysToTransfer.push(result.lowResidual?.left, result.lowResidual?.right);
  arraysToTransfer.push(result.midHighResidual?.left, result.midHighResidual?.right);

  const transferables = collectUniqueTransferables(arraysToTransfer);

  const message: SeparatorWorkerDoneMessage = {
    type: 'done',
    stems: result.stems,
    metrics: result.metrics,
    methodSummary: result.methodSummary,
    honestyNotice: result.honestyNotice,
    engineMode: result.resolvedMode,
    requestedMode: result.requestedMode,
    fallbackUsed: result.fallbackUsed,
    fallbackReason: result.fallbackReason,
    residual: result.residual,
    lowResidual: result.lowResidual,
    midHighResidual: result.midHighResidual,
    reconstruction: result.reconstruction,
    confidence: result.confidence,
    leakageMatrix: result.leakageMatrix,
    isolationReport: result.isolationReport,
    diagnostics: result.diagnostics,
  };

  return { message, transferables };
}

let cancelled = false;

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (event: MessageEvent<SeparatorWorkerRequest>) => {
    const data = event.data;
    if (data?.type === 'cancel') {
      cancelled = true;
      const cancelMsg: SeparatorWorkerMessage = { type: 'cancelled' };
      self.postMessage(cancelMsg);
      return;
    }

    cancelled = false;
    try {
      const { message, transferables } = executeSeparatorRequest(
        data,
        (percent, stage) => {
          if (cancelled) return;
          const msg: SeparatorWorkerMessage = { type: 'progress', percent, stage };
          self.postMessage(msg);
        },
        () => cancelled
      );

      if (cancelled) {
        const cancelMsg: SeparatorWorkerMessage = { type: 'cancelled' };
        self.postMessage(cancelMsg);
        return;
      }

      (self as unknown as Worker).postMessage(message, transferables);
    } catch (err) {
      if (cancelled || err instanceof SeparationCancelledError) {
        const cancelMsg: SeparatorWorkerMessage = { type: 'cancelled' };
        self.postMessage(cancelMsg);
        return;
      }
      const msg: SeparatorWorkerMessage = {
        type: 'error',
        message: err instanceof Error ? err.message : 'Audio separation failed.',
      };
      self.postMessage(msg);
    }
  };
}
