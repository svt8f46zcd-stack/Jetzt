import {
  separateAudioBuffer,
  type SeparatedStemId,
} from './audioSeparator';
import {
  buildStemConfidenceScore,
  summarizeResidualChannel,
} from './isolationRefinement';
import { separateAudioRefinedDsp } from './refinedDspSeparator';
import {
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
} from './separationMetrics';
import {
  TARGET_STEM_IDS,
  type BackendCapabilities,
  type ResolvedSeparationBackend,
  type SeparationAdapterOptions,
  type SeparationBackendMode,
  type StemConfidenceScore,
  type StereoAudioBufferData,
  type RefinedSeparationResult,
  type SeparationDiagnostics,
  type SeparationIsolationReport,
} from './separationTypes';

/**
 * Honest baseline capability snapshot for the current runtime.
 * - `legacyDspAvailable`: true (existing `separateAudioBuffer()` works locally).
 * - `dspRefinedAvailable`: false until Phase 2 implements the refined DSP pipeline.
 * - `neuralServiceConfigured`/`Reachable`: false until a real local/LAN PyTorch service is probed.
 */
export function getDefaultBackendCapabilities(): BackendCapabilities {
  return {
    legacyDspAvailable: true,
    dspRefinedAvailable: true,
    neuralServiceConfigured: false,
    neuralServiceReachable: false,
    neuralModelsAvailable: [],
    hardwareSummary: 'Local browser/Node DSP runtime (no local PyTorch/CUDA weights loaded).',
    notes: [
      'Legacy 6-stem DSP is the default baseline backend and remains fully intact.',
      'Refined 6-stem DSP (Beta) with decoupled masks and explicit low/mid-high residual r(t) is available via explicit selection.',
      'No neural separation model (BS-RoFormer, SCNet, HTDemucs) is claimed active without live weights & health probe.',
    ],
  };
}

/**
 * Deterministic backend mode resolver with explicit fallback transparency.
 */
export function resolveSeparationBackend(
  requestedMode: SeparationBackendMode,
  capabilities: BackendCapabilities
): {
  resolvedMode: ResolvedSeparationBackend;
  fallbackUsed: boolean;
  fallbackReason: string | null;
} {
  const neuralReady =
    capabilities.neuralServiceConfigured &&
    capabilities.neuralServiceReachable &&
    capabilities.neuralModelsAvailable.length > 0;

  if (requestedMode === 'legacy-dsp') {
    return { resolvedMode: 'legacy-dsp', fallbackUsed: false, fallbackReason: null };
  }

  if (requestedMode === 'neural-hybrid') {
    if (neuralReady) {
      return { resolvedMode: 'neural-hybrid', fallbackUsed: false, fallbackReason: null };
    }
    return {
      resolvedMode: 'legacy-dsp',
      fallbackUsed: true,
      fallbackReason: 'Neural separation service is not configured or reachable with loaded weights; fell back to legacy-dsp.',
    };
  }

  if (requestedMode === 'dsp-refined') {
    if (capabilities.dspRefinedAvailable) {
      return { resolvedMode: 'dsp-refined', fallbackUsed: false, fallbackReason: null };
    }
    return {
      resolvedMode: 'legacy-dsp',
      fallbackUsed: true,
      fallbackReason: 'dsp-refined engine is not available; fell back to legacy-dsp.',
    };
  }

  // 'auto': prefer live neural-hybrid only; never silently switch existing users to Refined DSP (Beta).
  if (neuralReady) {
    return { resolvedMode: 'neural-hybrid', fallbackUsed: false, fallbackReason: null };
  }
  return {
    resolvedMode: 'legacy-dsp',
    fallbackUsed: true,
    fallbackReason: 'No live neural service available; staying on default legacy-dsp backend (select Refined DSP explicitly to opt in).',
  };
}

function buildLegacyProxyConfidenceScores(): Record<SeparatedStemId, StemConfidenceScore> {
  return {
    kick: buildStemConfidenceScore({
      stemId: 'kick',
      spectralClarity: 0.55,
      temporalClarity: 0.5,
      ambiguityFraction: 0.35,
      isProxyBased: true,
      limitations: [
        'Legacy 4096-pt low STFT (42.7 ms hop) smears sharp kick transients.',
        'Repetitive 4-on-the-floor kicks can bleed into bass under the 17-frame median.',
      ],
    }),
    bass: buildStemConfidenceScore({
      stemId: 'bass',
      spectralClarity: 0.5,
      temporalClarity: 0.45,
      ambiguityFraction: 0.4,
      isProxyBased: true,
      limitations: [
        'Legacy low-residual (lowIn - kick - bass) is force-assigned directly into bass.',
        'No dedicated sidechain/rumble separation vs. kick tail.',
      ],
    }),
    drums: buildStemConfidenceScore({
      stemId: 'drums',
      spectralClarity: 0.6,
      temporalClarity: 0.55,
      ambiguityFraction: 0.3,
      isProxyBased: true,
      limitations: [
        'Percussive synths can leak into drums via HPSS.',
        'Kick gate (140 ms decay) can steal centered snare/clap attack energy.',
      ],
    }),
    vocals: buildStemConfidenceScore({
      stemId: 'vocals',
      spectralClarity: 0.25,
      temporalClarity: 0.3,
      ambiguityFraction: 0.6,
      isProxyBased: true,
      limitations: [
        'DSP proxy only (150–7600 Hz + Mid/Side center ratio) — NOT a neural vocal detector.',
        'Centered mono synths/leads can leak into vocals; wide stereo vocals can leak into synths.',
      ],
    }),
    synths: buildStemConfidenceScore({
      stemId: 'synths',
      spectralClarity: 0.45,
      temporalClarity: 0.4,
      ambiguityFraction: 0.4,
      isProxyBased: true,
      limitations: [
        'Legacy mask uses forced complement (remH - mVocals).',
        'Tonal percussion can leak into synths; percussive synths can leak into drums.',
      ],
    }),
    ambience: buildStemConfidenceScore({
      stemId: 'ambience',
      spectralClarity: 0.2,
      temporalClarity: 0.25,
      ambiguityFraction: 0.7,
      isProxyBased: true,
      limitations: [
        'Legacy ambience mask is a catch-all complement (1 - sum(other 5 masks)).',
        'Contains unassigned overlapping transients, wide hi-hats, and residual energy.',
      ],
    }),
  };
}

/**
 * Unified Phase 1 separation backend adapter.
 * Wraps the untouched existing `separateAudioBuffer()` legacy DSP engine while returning
 * normalized residual r(t), separated reconstruction metrics, honest confidence scores,
 * and a clearly labeled reference-free 6x6 proxy matrix.
 *
 * Never uploads audio to external cloud services.
 */
export function runSeparationAdapter(
  chL: Float32Array,
  chR: Float32Array | undefined,
  sampleRate: number,
  options: SeparationAdapterOptions = {}
): RefinedSeparationResult {
  const requestedMode: SeparationBackendMode = options.mode ?? 'legacy-dsp';
  const capabilities = options.capabilities ?? getDefaultBackendCapabilities();
  const resolution = resolveSeparationBackend(requestedMode, capabilities);

  const rawR = chR && chR.length === chL.length ? chR : chL;
  let hasNonFiniteL = false;
  let hasNonFiniteR = false;
  for (let i = 0; i < chL.length; i++) {
    if (!Number.isFinite(chL[i])) {
      hasNonFiniteL = true;
      break;
    }
  }
  if (rawR !== chL) {
    for (let i = 0; i < rawR.length; i++) {
      if (!Number.isFinite(rawR[i])) {
        hasNonFiniteR = true;
        break;
      }
    }
  } else {
    hasNonFiniteR = hasNonFiniteL;
  }
  let safeL = chL;
  if (hasNonFiniteL) {
    safeL = new Float32Array(chL.length);
    for (let i = 0; i < chL.length; i++) safeL[i] = Number.isFinite(chL[i]) ? chL[i] : 0;
  }
  let safeR = rawR === chL ? safeL : rawR;
  if (rawR !== chL && hasNonFiniteR) {
    safeR = new Float32Array(rawR.length);
    for (let i = 0; i < rawR.length; i++) safeR[i] = Number.isFinite(rawR[i]) ? rawR[i] : 0;
  }
  const origBuf: StereoAudioBufferData = { left: safeL, right: safeR, sampleRate };

  // Execute refined DSP only when explicitly resolved
  if (resolution.resolvedMode === 'dsp-refined') {
    const refined = separateAudioRefinedDsp(chL, chR, sampleRate, {
      preset: options.preset,
      lowSplitHz: options.lowSplitHz,
      hpssMargin: options.hpssMargin,
      wienerPower: options.wienerPower,
      kickOnsetTimesSec: options.kickOnsetTimesSec,
      onProgress: options.onProgress,
      shouldCancel: options.shouldCancel,
      residualConfig: options.residualConfig,
    });
    const diagnostics: SeparationDiagnostics = { ...refined.diagnostics };
    const isolationReport: SeparationIsolationReport = {
      engineMode: 'dsp-refined',
      requestedMode,
      fallbackUsed: resolution.fallbackUsed,
      fallbackReason: resolution.fallbackReason,
      hasGroundTruth: false,
      leakageMode: refined.leakageMatrix.mode,
      residualEnergySharePct: refined.residual.energyShareVsOriginalPct,
      lowUnassignedEnergyPct: refined.diagnostics.lowUnassignedEnergyPct,
      midHighAmbiguousEnergyPct: refined.diagnostics.midHighAmbiguousEnergyPct,
      reconstructionWithoutRDb: refined.reconstruction.residualWithoutRDb,
      reconstructionWithRDb: refined.reconstruction.residualWithRDb,
      processingTimeMs: refined.diagnostics.processingTimeMs,
      estimatedPeakWorkingBytes: refined.diagnostics.estimatedPeakWorkingBytes,
      confidenceLabel: 'Heuristische Confidence',
    };
    return {
      stems: refined.stems,
      residual: refined.residual,
      lowResidual: refined.lowResidual,
      midHighResidual: refined.midHighResidual,
      metrics: refined.metrics,
      reconstruction: refined.reconstruction,
      confidence: refined.confidence,
      leakageMatrix: refined.leakageMatrix,
      requestedMode,
      resolvedMode: 'dsp-refined',
      fallbackUsed: resolution.fallbackUsed,
      fallbackReason: resolution.fallbackReason,
      methodSummary: refined.methodSummary,
      honestyNotice:
        resolution.fallbackUsed && resolution.fallbackReason
          ? `${resolution.fallbackReason} ${refined.honestyNotice}`
          : refined.honestyNotice,
      diagnostics,
      isolationReport,
    };
  }

  // If neural-hybrid is resolved without a live local runner, fall back honestly to legacy-dsp
  const effectiveFallbackUsed = resolution.resolvedMode === 'neural-hybrid' ? true : resolution.fallbackUsed;
  const effectiveFallbackReason =
    resolution.resolvedMode === 'neural-hybrid'
      ? 'No local neural inference runner attached to adapter; fell back to legacy-dsp.'
      : resolution.fallbackReason;
  const effectiveResolvedMode: ResolvedSeparationBackend =
    resolution.resolvedMode === 'neural-hybrid' ? 'legacy-dsp' : resolution.resolvedMode;

  // Fallback / explicit legacy-dsp path (untouched existing engine)
  const legacyResult = separateAudioBuffer(chL, chR, sampleRate, {
    preset: options.preset,
    lowSplitHz: options.lowSplitHz,
    hpssMargin: options.hpssMargin,
    wienerPower: options.wienerPower,
    kickOnsetTimesSec: options.kickOnsetTimesSec,
    onProgress: options.onProgress,
    shouldCancel: options.shouldCancel,
  });

  // Compute exact measured residual buffer r(t) = x(t) - sum(s1..s6) on sanitized inputs
  const n = safeL.length;
  const resL = new Float32Array(n);
  const resR = new Float32Array(n);
  let origEnergy = 0;

  for (let i = 0; i < n; i++) {
    let sl = 0;
    let sr = 0;
    for (let s = 0; s < legacyResult.stems.length; s++) {
      sl += legacyResult.stems[s].left[i];
      sr += legacyResult.stems[s].right[i];
    }
    resL[i] = safeL[i] - sl;
    resR[i] = safeR[i] - sr;
    origEnergy += safeL[i] * safeL[i] + safeR[i] * safeR[i];
  }

  const residual = summarizeResidualChannel(resL, resR, origEnergy, {
    lowBandUnassignedRatio: 0,
    midHighAmbiguousRatio: 0,
    neuralResidualRatio: 0,
    numericalRemainderRatio: 1,
  });

  const stemBufMap = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  const stemBufList: StereoAudioBufferData[] = [];
  for (const s of legacyResult.stems) {
    const sb: StereoAudioBufferData = { left: s.left, right: s.right, sampleRate };
    stemBufMap[s.id] = sb;
    stemBufList.push(sb);
  }

  const reconstruction = computeReconstructionMetrics(
    origBuf,
    stemBufList,
    { left: residual.left, right: residual.right, sampleRate }
  );

  // Reference-free proxy matrix only (never labeled as true SIR/leakage)
  const leakageMatrix = computeLeakageProxyMatrix6x6(stemBufMap);

  const confidence = buildLegacyProxyConfidenceScores();
  // Sanity-check all 6 target stem confidence entries are populated
  for (const id of TARGET_STEM_IDS) {
    if (!confidence[id]) {
      throw new Error(`Missing confidence metadata for target stem: ${id}`);
    }
  }

  const legacyRingBytes = 15 * ((legacyResult.metrics.highFftSize >> 1) + 1) * 6 * 4;
  const legacyPeakWorkingBytes = n * 4 * 12 + legacyRingBytes;

  const diagnostics: SeparationDiagnostics = {
    lowFftSize: legacyResult.metrics.lowFftSize,
    highFftSize: legacyResult.metrics.highFftSize,
    lowUnassignedEnergyPct: 0,
    midHighAmbiguousEnergyPct: 0,
    processingTimeMs: legacyResult.metrics.processingTimeMs,
    estimatedPeakWorkingBytes: legacyPeakWorkingBytes,
  };

  const isolationReport: SeparationIsolationReport = {
    engineMode: effectiveResolvedMode,
    requestedMode,
    fallbackUsed: effectiveFallbackUsed,
    fallbackReason: effectiveFallbackReason,
    hasGroundTruth: false,
    leakageMode: leakageMatrix.mode,
    residualEnergySharePct: residual.energyShareVsOriginalPct,
    lowUnassignedEnergyPct: 0,
    midHighAmbiguousEnergyPct: 0,
    reconstructionWithoutRDb: reconstruction.residualWithoutRDb,
    reconstructionWithRDb: reconstruction.residualWithRDb,
    processingTimeMs: legacyResult.metrics.processingTimeMs,
    estimatedPeakWorkingBytes: legacyPeakWorkingBytes,
    confidenceLabel: 'Heuristische Confidence',
  };

  return {
    stems: legacyResult.stems,
    residual,
    metrics: legacyResult.metrics,
    reconstruction,
    confidence,
    leakageMatrix,
    requestedMode,
    resolvedMode: effectiveResolvedMode,
    fallbackUsed: effectiveFallbackUsed,
    fallbackReason: effectiveFallbackReason,
    methodSummary: legacyResult.methodSummary,
    honestyNotice:
      effectiveFallbackUsed && effectiveFallbackReason
        ? `${effectiveFallbackReason} ${legacyResult.honestyNotice}`
        : legacyResult.honestyNotice,
    diagnostics,
    isolationReport,
  };
}

/** Collects unique ArrayBuffers from Float32Arrays so postMessage transferables never duplicate a buffer. */
export function collectUniqueTransferables(arrays: Array<Float32Array | undefined>): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const arr of arrays) {
    if (!arr) continue;
    const buf = arr.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
  return out;
}
