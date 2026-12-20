import test from 'node:test';
import assert from 'node:assert/strict';
import type { SeparatedStemId } from './audioSeparator';
import {
  classifyTimeFrequencyCell,
  NEURAL_STAGE1_TO_STAGE2_MAPPING,
} from './isolationRefinement';
import {
  getDefaultBackendCapabilities,
  resolveSeparationBackend,
  runSeparationAdapter,
} from './separationAdapter';
import {
  alignStereoBuffersByLag,
  computeBssDecomposition,
  computeLeakageMatrix6x6FromReferences,
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
  computeSdrDb,
  computeSiSdrDb,
  computeStereoCorrelationError,
  computeTransientPreservation,
  evaluateStemIsolation,
  findBestLagSamples,
} from './separationMetrics';
import { TARGET_STEM_IDS, type StereoAudioBufferData } from './separationTypes';

function makeSineStereo(
  length: number,
  sr: number,
  freqHz: number,
  ampL: number,
  ampR: number,
  phaseR = 0
): StereoAudioBufferData {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sr;
    left[i] = ampL * Math.sin(2 * Math.PI * freqHz * t);
    right[i] = ampR * Math.sin(2 * Math.PI * freqHz * t + phaseR);
  }
  return { left, right, sampleRate: sr };
}

function makeSilent(length: number, sr: number): StereoAudioBufferData {
  return { left: new Float32Array(length), right: new Float32Array(length), sampleRate: sr };
}

test('Phase 1 Metrics: SI-SDR is scale-invariant, SDR is level-sensitive, and BSS-Eval separates SIR vs SAR', () => {
  const sr = 48000;
  const n = 48000; // 1.0 s -> integer cycles for 100 Hz, 300 Hz, 700 Hz (orthogonal!)
  const target = makeSineStereo(n, sr, 100, 0.5, 0.5);
  const interferer = makeSineStereo(n, sr, 300, 0.5, 0.5);
  const artifact = makeSineStereo(n, sr, 700, 0.5, 0.5);

  // Scaled clean target (0.25x): SI-SDR should be near +120 dB, raw SDR should reflect scale mismatch
  const scaled = makeSineStereo(n, sr, 100, 0.125, 0.125);
  const siSdrScaled = computeSiSdrDb(target, scaled);
  const sdrScaled = computeSdrDb(target, scaled);
  assert.ok(siSdrScaled !== null && siSdrScaled > 100, `Expected near-infinite SI-SDR, got ${siSdrScaled}`);
  assert.ok(sdrScaled !== null && Math.abs(sdrScaled - 2.5) < 0.2, `Expected raw SDR ~2.5 dB for 0.25x scale, got ${sdrScaled}`);

  // Exact mixture: target + 0.1 * interferer (ratio = 10 -> +20 dB SIR, near-infinite SAR)
  const estInterfOnly: StereoAudioBufferData = {
    left: new Float32Array(n),
    right: new Float32Array(n),
    sampleRate: sr,
  };
  for (let i = 0; i < n; i++) {
    estInterfOnly.left[i] = target.left[i] + 0.1 * interferer.left[i];
    estInterfOnly.right[i] = target.right[i] + 0.1 * interferer.right[i];
  }
  const bssInterf = computeBssDecomposition(target, estInterfOnly, [interferer]);
  assert.ok(bssInterf.sirDb !== null && Math.abs(bssInterf.sirDb - 20.0) < 0.3, `Expected SIR ~20 dB, got ${bssInterf.sirDb}`);
  assert.ok(bssInterf.siSdrDb !== null && Math.abs(bssInterf.siSdrDb - 20.0) < 0.3, `Expected SI-SDR ~20 dB, got ${bssInterf.siSdrDb}`);
  assert.ok(bssInterf.sarDb !== null && bssInterf.sarDb > 90, `Expected SAR > 90 dB with zero artifact, got ${bssInterf.sarDb}`);
  assert.ok(
    bssInterf.leakageRatioDb !== null && Math.abs(bssInterf.leakageRatioDb - (-20.04)) < 0.3,
    `Expected Leakage Ratio ~ -20 dB, got ${bssInterf.leakageRatioDb}`
  );

  // Target + 0.1 * artifact (orthogonal to both target & interferer -> high SIR, ~20 dB SAR)
  const estArtifOnly: StereoAudioBufferData = {
    left: new Float32Array(n),
    right: new Float32Array(n),
    sampleRate: sr,
  };
  for (let i = 0; i < n; i++) {
    estArtifOnly.left[i] = target.left[i] + 0.1 * artifact.left[i];
    estArtifOnly.right[i] = target.right[i] + 0.1 * artifact.right[i];
  }
  const bssArtif = computeBssDecomposition(target, estArtifOnly, [interferer]);
  assert.ok(bssArtif.sirDb !== null && bssArtif.sirDb > 90, `Expected SIR > 90 dB with zero interferer, got ${bssArtif.sirDb}`);
  assert.ok(bssArtif.sarDb !== null && Math.abs(bssArtif.sarDb - 20.0) < 0.3, `Expected SAR ~20 dB, got ${bssArtif.sarDb}`);
  assert.ok(bssArtif.leakageRatioDb !== null && bssArtif.leakageRatioDb < -90, `Expected leakage < -90 dB, got ${bssArtif.leakageRatioDb}`);
});

test('Phase 1 Metrics: silence, collinear interferers, lag alignment, stereo error, and transient preservation', () => {
  const sr = 48000;
  const n = 24000;
  const silent = makeSilent(n, sr);
  const sig = makeSineStereo(n, sr, 200, 0.4, 0.4);

  // Silence handling (never NaN/Infinity)
  assert.equal(computeSiSdrDb(silent, sig), null);
  assert.equal(computeSiSdrDb(sig, silent), null);
  const silentEval = evaluateStemIsolation('kick', silent, sig, []);
  assert.equal(silentEval.valid, false);
  assert.equal(silentEval.referenceSilent, true);

  // Collinear interferer identical to target should not crash or explode numerically
  const bssCollinear = computeBssDecomposition(sig, sig, [sig]);
  assert.ok(bssCollinear.siSdrDb !== null && bssCollinear.siSdrDb > 90);
  assert.equal(bssCollinear.sirDb, null);

  // Lag alignment on delayed impulse burst
  const refPulse = makeSilent(n, sr);
  const estDelayed = makeSilent(n, sr);
  for (let i = 0; i < 64; i++) {
    const v = Math.sin((Math.PI * i) / 64);
    refPulse.left[4000 + i] = v;
    refPulse.right[4000 + i] = v;
    estDelayed.left[4037 + i] = v; // +37 sample delay
    estDelayed.right[4037 + i] = v;
  }
  const lag = findBestLagSamples(refPulse, estDelayed, 128);
  assert.equal(lag.lagSamples, 37);
  const aligned = alignStereoBuffersByLag(refPulse, estDelayed, lag.lagSamples);
  const alignedSdr = computeSdrDb(aligned.refAligned, aligned.estAligned);
  assert.ok(alignedSdr !== null && alignedSdr > 90);

  // Stereo correlation error
  const wide = makeSineStereo(n, sr, 220, 0.4, 0.4, Math.PI); // corr = -1
  const corrErr = computeStereoCorrelationError(sig, wide);
  assert.equal(corrErr.referenceCorrelation, 1);
  assert.equal(corrErr.estimateCorrelation, -1);
  assert.equal(corrErr.error, 2);
  assert.equal(computeStereoCorrelationError(silent, sig).error, null);

  // Transient preservation on repeated drum hits
  const hitRef = makeSilent(n, sr);
  const hitEst = makeSilent(n, sr);
  for (const pos of [2400, 12000, 19200]) {
    for (let i = 0; i < 1200; i++) {
      const env = Math.exp(-i / 180);
      const val = env * Math.sin((2 * Math.PI * 180 * i) / sr);
      hitRef.left[pos + i] = val;
      hitRef.right[pos + i] = val;
      // Attenuate estimate by -6 dB (0.5x)
      hitEst.left[pos + i] = val * 0.5;
      hitEst.right[pos + i] = val * 0.5;
    }
  }
  const tp = computeTransientPreservation(hitRef, hitEst);
  assert.equal(tp.valid, true);
  assert.equal(tp.onsetCount, 3);
  assert.equal(tp.matchedOnsetFraction, 1);
  assert.ok(Math.abs(tp.medianAttackDeltaDb - (-6.0)) < 0.4, `Expected ~ -6 dB attack delta, got ${tp.medianAttackDeltaDb}`);
  assert.equal(tp.medianTimingDriftMs, 0);

  // Flat sine has no transients -> valid: false
  assert.equal(computeTransientPreservation(sig, sig).valid, false);
});

test('Phase 1 Metrics: strictly separated reconstruction vs residual and 6x6 leakage matrices', () => {
  const sr = 48000;
  const n = 48000;
  const freqs = [60, 120, 240, 480, 960, 1920];
  const refs = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  const ests = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  const orig = makeSilent(n, sr);

  TARGET_STEM_IDS.forEach((id, idx) => {
    refs[id] = makeSineStereo(n, sr, freqs[idx], 0.15, 0.15);
    ests[id] = makeSineStereo(n, sr, freqs[idx], 0.15, 0.15);
    for (let i = 0; i < n; i++) {
      orig.left[i] += refs[id].left[i];
      orig.right[i] += refs[id].right[i];
    }
  });

  // Intentionally hold back `ambience` into residual r(t)
  const residual: StereoAudioBufferData = {
    left: ests.ambience.left.slice(),
    right: ests.ambience.right.slice(),
    sampleRate: sr,
  };
  ests.ambience = makeSilent(n, sr);

  const recon = computeReconstructionMetrics(
    orig,
    TARGET_STEM_IDS.map((id) => ests[id]),
    residual
  );
  assert.equal(recon.isExactWithoutResidual, false, 'Without r(t), reconstruction must NOT appear lossless');
  assert.ok(recon.residualWithoutRDb > -15, `Expected visible missing energy without r(t), got ${recon.residualWithoutRDb}`);
  assert.equal(recon.isLosslessWithResidual, true, 'With r(t), sum(s1..s6)+r(t) must reconstruct x(t) losslessly');
  assert.ok(recon.residualWithRDb !== null && recon.residualWithRDb < -100);

  // Inject deliberate bleed: 0.25x of bass into kick estimate
  for (let i = 0; i < n; i++) {
    ests.kick.left[i] += 0.25 * refs.bass.left[i];
    ests.kick.right[i] += 0.25 * refs.bass.right[i];
  }
  const refMatrix = computeLeakageMatrix6x6FromReferences(ests, refs);
  assert.equal(refMatrix.mode, 'reference-based');
  assert.equal(refMatrix.db.length, 6);
  assert.equal(refMatrix.db[0].length, 6);
  // Row 0 = kick, Col 1 = bass: bleed energy = 0.25^2 / (1 + 0.25^2) = 0.0588 -> -12.3 dB
  assert.ok(Math.abs(refMatrix.db[0][1] - (-12.3)) < 0.3, `Expected kick<-bass bleed ~ -12.3 dB, got ${refMatrix.db[0][1]}`);
  // Row 1 = bass, Col 0 = kick: zero bleed
  assert.ok(refMatrix.db[1][0] < -90);

  const proxyMatrix = computeLeakageProxyMatrix6x6(ests);
  assert.equal(proxyMatrix.mode, 'proxy-envelope');
  assert.equal(proxyMatrix.db.length, 6);
  assert.equal(proxyMatrix.db[0].length, 6);
});

test('Phase 1 Refinement Gate: explicit ambiguity routing to residual r(t) without forced bass/ambience catch-all', () => {
  const zero = classifyTimeFrequencyCell({
    kick: 0,
    bass: 0,
    drums: 0,
    vocals: 0,
    synths: 0,
    ambience: 0,
  });
  assert.equal(zero.isAmbiguous, true);
  assert.equal(zero.residualWeight, 1);
  assert.equal(zero.stemWeights.bass, 0);
  assert.equal(zero.stemWeights.ambience, 0);

  const clearKick = classifyTimeFrequencyCell({
    kick: 0.92,
    bass: 0.04,
    drums: 0.02,
    vocals: 0,
    synths: 0,
    ambience: 0,
  });
  assert.equal(clearKick.topStem, 'kick');
  assert.equal(clearKick.isAmbiguous, false);
  assert.equal(clearKick.residualWeight, 0);
  const clearSum = TARGET_STEM_IDS.reduce((acc, id) => acc + clearKick.stemWeights[id], 0) + clearKick.residualWeight;
  assert.ok(Math.abs(clearSum - 1) < 1e-5);

  // Ambiguous tie between vocal and synth -> must route heavily into residualWeight, NOT ambience or bass
  const tie = classifyTimeFrequencyCell({
    kick: 0,
    bass: 0,
    drums: 0,
    vocals: 0.42,
    synths: 0.41,
    ambience: 0,
  });
  assert.equal(tie.isAmbiguous, true);
  assert.ok(tie.residualWeight > 0.7, `Expected ambiguous tie routed to residual, got ${tie.residualWeight}`);
  assert.equal(tie.stemWeights.bass, 0);
  assert.equal(tie.stemWeights.ambience, 0);
  const tieSum = TARGET_STEM_IDS.reduce((acc, id) => acc + tie.stemWeights[id], 0) + tie.residualWeight;
  assert.ok(Math.abs(tieSum - 1) < 1e-5);

  // Confirm honest 4-to-6 neural mapping contract
  assert.equal(NEURAL_STAGE1_TO_STAGE2_MAPPING.length, 4);
  for (const spec of NEURAL_STAGE1_TO_STAGE2_MAPPING) {
    assert.equal(spec.neverRename4To6, true);
    assert.equal(spec.requiresStage2Separation, true);
  }
});

test('Phase 1 Adapter: honest capability reporting, fallback resolution, and dsp-refined / legacy-dsp execution', () => {
  const caps = getDefaultBackendCapabilities();
  assert.equal(caps.legacyDspAvailable, true);
  assert.equal(caps.dspRefinedAvailable, true);
  assert.equal(caps.neuralServiceReachable, false);
  assert.deepEqual(caps.neuralModelsAvailable, []);

  // Without neural service, auto & neural-hybrid honestly stay on legacy-dsp (never silent switch to Refined Beta)
  for (const mode of ['auto', 'neural-hybrid'] as const) {
    const r = resolveSeparationBackend(mode, caps);
    assert.equal(r.resolvedMode, 'legacy-dsp');
    assert.equal(r.fallbackUsed, true);
    assert.ok(Boolean(r.fallbackReason));
  }
  const explicitRefined = resolveSeparationBackend('dsp-refined', caps);
  assert.equal(explicitRefined.resolvedMode, 'dsp-refined');
  assert.equal(explicitRefined.fallbackUsed, false);

  const explicitLegacy = resolveSeparationBackend('legacy-dsp', caps);
  assert.equal(explicitLegacy.resolvedMode, 'legacy-dsp');
  assert.equal(explicitLegacy.fallbackUsed, false);

  // Simulated live neural capability enables neural-hybrid cleanly
  const liveNeuralCaps = {
    ...caps,
    neuralServiceConfigured: true,
    neuralServiceReachable: true,
    neuralModelsAvailable: ['bs-roformer-4stem'],
  };
  assert.equal(resolveSeparationBackend('neural-hybrid', liveNeuralCaps).resolvedMode, 'neural-hybrid');
  assert.equal(resolveSeparationBackend('auto', liveNeuralCaps).resolvedMode, 'neural-hybrid');

  // Run adapter on short stereo test buffer (auto & omitted -> legacy-dsp, explicit dsp-refined -> refined)
  const sr = 48000;
  const sig = makeSineStereo(sr * 2, sr, 110, 0.3, 0.3);
  const res = runSeparationAdapter(sig.left, sig.right, sr, { mode: 'auto', preset: 'hard-techno' });
  assert.equal(res.stems.length, 6);
  assert.equal(res.residual.id, 'residual');
  assert.equal(res.resolvedMode, 'legacy-dsp');
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.reconstruction.isLosslessWithResidual, true);
  assert.equal(res.leakageMatrix.mode, 'proxy-envelope');
  assert.equal(res.confidence.vocals.isProxyBased, true);
  assert.ok(res.confidence.ambience.limitations.length > 0);

  const refRes = runSeparationAdapter(sig.left, sig.right, sr, { mode: 'dsp-refined', preset: 'hard-techno' });
  assert.equal(refRes.resolvedMode, 'dsp-refined');
  assert.equal(refRes.fallbackUsed, false);
  assert.equal(refRes.stems.length, 6);
  assert.equal(refRes.reconstruction.isLosslessWithResidual, true);
  assert.equal(refRes.leakageMatrix.mode, 'proxy-envelope');
});
