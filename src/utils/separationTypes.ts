import type {
  SeparatedStemId,
  SeparatedStemOutput,
  SeparationOptions,
  SeparationQualityMetrics,
} from './audioSeparator';

export const TARGET_STEM_IDS: readonly SeparatedStemId[] = [
  'kick',
  'bass',
  'drums',
  'vocals',
  'synths',
  'ambience',
] as const;

export const RESIDUAL_STEM_ID = 'residual' as const;

export type SeparationBackendMode = 'auto' | 'legacy-dsp' | 'dsp-refined' | 'neural-hybrid';

export type ResolvedSeparationBackend = 'legacy-dsp' | 'dsp-refined' | 'neural-hybrid';

export interface StereoAudioBufferData {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

export interface ResidualReasonBreakdown {
  /** Low-band energy (< lowSplitHz) that could not be confidently assigned to Kick or Bass */
  lowBandUnassignedRatio: number;
  /** Mid/high-band time-frequency cells routed to residual due to low confidence or small margin */
  midHighAmbiguousRatio: number;
  /** Residual explicitly returned by an upstream neural model (0 when DSP-only) */
  neuralResidualRatio: number;
  /** Any numerical difference between original and reconstructed stems + residual */
  numericalRemainderRatio: number;
}

export interface ResidualChannelOutput {
  id: typeof RESIDUAL_STEM_ID;
  label: string;
  description: string;
  left: Float32Array;
  right: Float32Array;
  rmsDbfs: number;
  peakDbfs: number;
  /** Residual energy divided by ORIGINAL track energy (0..100%) */
  energyShareVsOriginalPct: number;
  waveformPeaks: number[];
  reasons: ResidualReasonBreakdown;
}

export interface StemConfidenceScore {
  stemId: SeparatedStemId;
  /** Aggregate confidence score in [0..1] */
  overall: number;
  /** Spectral separation clarity in [0..1] */
  spectralClarity: number;
  /** Temporal / transient alignment clarity in [0..1] */
  temporalClarity: number;
  /** Fraction of candidate energy routed to residual due to ambiguity in [0..1] */
  ambiguityFraction: number;
  /** True when the classifier relies on DSP heuristics rather than a dedicated neural detector */
  isProxyBased: boolean;
  /** Explicit engineering limitations for this stem's current classification */
  limitations: string[];
}

export type LeakageMatrixMode = 'reference-based' | 'proxy-envelope';

export interface LeakageMatrix6x6 {
  mode: LeakageMatrixMode;
  stemOrder: readonly SeparatedStemId[];
  /**
   * 6x6 matrix [estimateRow][sourceCol] in dB.
   * - In 'reference-based' mode: energy of reference stem `sourceCol` projected into estimated stem `estimateRow`
   *   divided by total estimated stem energy (diagonal ≈ 0 dB = clean capture; off-diagonal << 0 dB = low bleed).
   * - In 'proxy-envelope' mode (no ground truth): normalized cross-envelope/spectral overlap proxy in dB (0 dB = identical, -40 dB = low overlap).
   *   Never confuse proxy values with true reference-based SIR or leakage.
   */
  db: number[][];
  /** Linear ratios corresponding to `db` in [0..1] (clamped at 1.0 for numerical safety) */
  linearRatio: number[][];
  /** Null if a matrix entry was undefined due to silence */
  valid: boolean[][];
  note: string;
}

export interface ResidualDecisionConfig {
  /** Minimum top-1 normalized confidence required to keep energy out of residual (0..1) */
  minConfidence: number;
  /** Minimum relative margin (top1 - top2) / top1 required to avoid ambiguity routing (0..1) */
  minMargin: number;
  /** Transition width for soft ambiguity gating to reduce musical noise (> 0) */
  softSlope: number;
}

export interface AmbiguityCellDecision {
  topStem: SeparatedStemId | null;
  topScore: number;
  secondScore: number;
  margin: number;
  confidence: number;
  isAmbiguous: boolean;
  /** Mask weights per target stem; guaranteed sum(stemWeights) + residualWeight === 1 */
  stemWeights: Record<SeparatedStemId, number>;
  /** Residual share in [0..1] routed to r(t) instead of forced into bass or ambience */
  residualWeight: number;
}

export interface ReconstructionMetrics {
  /** 10*log10(||x - sum(s1..s6)||^2 / ||x||^2). High values are EXPECTED when r(t) holds unassigned energy. */
  residualWithoutRDb: number;
  /** 10*log10(||x - (sum(s1..s6) + r)||^2 / ||x||^2). Should be very low (< -80 dB) for exact decomposition. */
  residualWithRDb: number | null;
  /** Ratio of ||sum(s1..s6)||^2 to ||x||^2 */
  sumStemsEnergyRatio: number;
  /** Ratio of ||r||^2 to ||x||^2 */
  residualEnergyRatio: number;
  /** Whether sum(s1..s6) alone matches x within -80 dB */
  isExactWithoutResidual: boolean;
  /** Whether sum(s1..s6) + r matches x within -80 dB */
  isLosslessWithResidual: boolean | null;
}

export interface TransientPreservationMetrics {
  valid: boolean;
  onsetCount: number;
  /** Fraction of reference onsets matched in estimate within tolerance window (0..1) */
  matchedOnsetFraction: number;
  /** Median peak gain difference at reference onsets in dB (0 dB = exact preservation, negative = attenuated) */
  medianAttackDeltaDb: number;
  /** Median absolute peak timing error in ms */
  medianTimingDriftMs: number;
  note?: string;
}

export interface StemIsolationMetrics {
  stemId: SeparatedStemId;
  valid: boolean;
  referenceSilent: boolean;
  estimateSilent: boolean;
  alignedLagSamples: number;
  /** Scale-invariant SDR (BSSEval orthogonal projection) in dB */
  siSdrDb: number | null;
  /** Non-scale-invariant raw waveform SDR/SNR in dB */
  sdrDb: number | null;
  /** Signal-to-Interference Ratio (Gram-Schmidt projection onto interferer subspace) in dB */
  sirDb: number | null;
  /** Signal-to-Artifacts Ratio in dB */
  sarDb: number | null;
  /** Energy of interfering components projected into estimate divided by estimate energy (dB; lower is better) */
  leakageRatioDb: number | null;
  /** Absolute difference in L/R Pearson correlation between estimate and reference */
  stereoCorrelationError: number | null;
  referenceStereoCorrelation: number | null;
  estimateStereoCorrelation: number | null;
  transientPreservation: TransientPreservationMetrics;
  invalidReason?: string;
}

export interface BackendCapabilities {
  legacyDspAvailable: boolean;
  dspRefinedAvailable: boolean;
  neuralServiceConfigured: boolean;
  neuralServiceReachable: boolean;
  /** Only models actually loaded and verified by a live service probe may appear here */
  neuralModelsAvailable: string[];
  hardwareSummary: string;
  notes: string[];
}

export interface SeparationAdapterOptions extends SeparationOptions {
  mode?: SeparationBackendMode;
  residualConfig?: Partial<ResidualDecisionConfig>;
  /** Optional externally probed capability snapshot (never assumed or fabricated) */
  capabilities?: BackendCapabilities;
}

export interface NeuralStage1MappingSpec {
  sourceModelStem: 'drums' | 'bass' | 'vocals' | 'other';
  targetTrackSpecStems: SeparatedStemId[];
  requiresStage2Separation: boolean;
  neverRename4To6: true;
  notes: string;
}

export interface SeparationDiagnostics {
  onsetHopMs?: number;
  lowFftSize: number;
  highFftSize: number;
  detectedKickOnsets?: number;
  lowUnassignedEnergyPct: number;
  midHighAmbiguousEnergyPct: number;
  processingTimeMs: number;
  estimatedPeakWorkingBytes?: number;
}

export interface SeparationIsolationReport {
  engineMode: ResolvedSeparationBackend;
  requestedMode: SeparationBackendMode;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  hasGroundTruth: false;
  leakageMode: LeakageMatrixMode;
  residualEnergySharePct: number;
  lowUnassignedEnergyPct: number;
  midHighAmbiguousEnergyPct: number;
  reconstructionWithoutRDb: number;
  reconstructionWithRDb: number | null;
  processingTimeMs: number;
  estimatedPeakWorkingBytes?: number;
  confidenceLabel: 'Heuristische Confidence';
}

export interface RefinedSeparationResult {
  stems: SeparatedStemOutput[];
  residual: ResidualChannelOutput;
  lowResidual?: StereoAudioBufferData;
  midHighResidual?: StereoAudioBufferData;
  metrics: SeparationQualityMetrics;
  reconstruction: ReconstructionMetrics;
  confidence: Record<SeparatedStemId, StemConfidenceScore>;
  leakageMatrix: LeakageMatrix6x6;
  requestedMode: SeparationBackendMode;
  resolvedMode: ResolvedSeparationBackend;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  methodSummary: string;
  honestyNotice: string;
  diagnostics?: SeparationDiagnostics;
  isolationReport?: SeparationIsolationReport;
}
