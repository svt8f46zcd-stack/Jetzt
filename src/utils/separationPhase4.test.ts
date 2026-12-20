import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeStereoWav } from './audioSeparator';
import {
  collectUniqueTransferables,
  getDefaultBackendCapabilities,
  resolveSeparationBackend,
  runSeparationAdapter,
} from './separationAdapter';
import { TARGET_STEM_IDS } from './separationTypes';
import {
  executeSeparatorRequest,
  type SeparatorWorkerDoneMessage,
} from '../workers/separator.worker';

function makeTestMix(durationSec = 1.5, sampleRate = 48000) {
  const n = Math.floor(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const bp = t % 0.4;
    const kick = bp < 0.14 ? 0.55 * Math.exp(-bp * 22) * Math.sin(2 * Math.PI * (55 + 180 * Math.exp(-bp * 50)) * bp) : 0;
    const bass = 0.22 * Math.sin(2 * Math.PI * 58 * t);
    const padL = 0.14 * Math.sin(2 * Math.PI * 440 * t);
    const padR = 0.14 * Math.sin(2 * Math.PI * 442 * t);
    left[i] = kick + bass + padL;
    right[i] = kick + bass + padR;
  }
  return { left, right, sampleRate };
}

function readWavHeader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (off: number, len: number) =>
    String.fromCharCode(...bytes.slice(off, off + len));
  return {
    riff: str(0, 4),
    wave: str(8, 4),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bitDepth: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
  };
}

test('Phase 4 Regression 1 & 9: Legacy DSP is strict default; auto & unavailable Neural Hybrid never silently switch to Refined DSP', () => {
  const caps = getDefaultBackendCapabilities();
  assert.equal(caps.legacyDspAvailable, true);
  assert.equal(caps.neuralServiceConfigured, false);
  assert.equal(caps.neuralServiceReachable, false);
  assert.deepEqual(caps.neuralModelsAvailable, []);

  assert.equal(resolveSeparationBackend('legacy-dsp', caps).resolvedMode, 'legacy-dsp');
  assert.equal(resolveSeparationBackend('auto', caps).resolvedMode, 'legacy-dsp');
  assert.equal(resolveSeparationBackend('auto', caps).fallbackUsed, true);
  assert.equal(resolveSeparationBackend('neural-hybrid', caps).resolvedMode, 'legacy-dsp');
  assert.equal(resolveSeparationBackend('neural-hybrid', caps).fallbackUsed, true);

  // Calling adapter with omitted mode MUST execute legacy-dsp
  const mix = makeTestMix(1.0);
  const resDefault = runSeparationAdapter(mix.left, mix.right, mix.sampleRate, { preset: 'hard-techno' });
  assert.equal(resDefault.requestedMode, 'legacy-dsp');
  assert.equal(resDefault.resolvedMode, 'legacy-dsp');
  assert.equal(resDefault.fallbackUsed, false);
  assert.equal(resDefault.stems.length, 6);
});

test('Phase 4 Regression 2, 4, 5 & 8: Explicit Refined DSP worker execution emits exactly 6 stems, separate residual, proxy-only leakage, heuristic confidence, and unique transferables', () => {
  const mix = makeTestMix(1.2);
  const progressEvents: number[] = [];

  const { message, transferables } = executeSeparatorRequest(
    {
      left: mix.left,
      right: mix.right,
      sampleRate: mix.sampleRate,
      engineMode: 'dsp-refined',
      options: { preset: 'hard-techno' },
    },
    (pct) => progressEvents.push(pct)
  );

  // Exactly 6 target stems, residual strictly separate
  assert.equal(message.type, 'done');
  assert.equal(message.engineMode, 'dsp-refined');
  assert.equal(message.requestedMode, 'dsp-refined');
  assert.equal(message.fallbackUsed, false);
  assert.equal(message.stems.length, 6);
  assert.deepEqual(
    message.stems.map((s) => s.id),
    [...TARGET_STEM_IDS]
  );

  // Additive residual buffers & diagnostics
  assert.ok(message.residual);
  assert.equal(message.residual.id, 'residual');
  assert.equal(message.residual.left.length, mix.left.length);
  assert.equal(message.residual.right.length, mix.right.length);
  assert.ok(message.lowResidual);
  assert.ok(message.midHighResidual);
  assert.ok(message.diagnostics);
  assert.ok(progressEvents.length > 0);

  // No duplicate ArrayBuffers in transferables list
  const uniqueSet = new Set(transferables);
  assert.equal(uniqueSet.size, transferables.length);
  // 6 stems * 2 + combined residual * 2 + lowResidual * 2 + midHighResidual * 2 = 18 unique buffers
  assert.equal(transferables.length, 18);

  // Explicit proxy-only / no-ground-truth labeling
  assert.ok(message.leakageMatrix);
  assert.equal(message.leakageMatrix.mode, 'proxy-envelope');
  assert.ok(message.isolationReport);
  assert.equal(message.isolationReport.hasGroundTruth, false);
  assert.equal(message.isolationReport.leakageMode, 'proxy-envelope');
  assert.equal(message.isolationReport.confidenceLabel, 'Heuristische Confidence');

  assert.ok(message.confidence);
  for (const id of TARGET_STEM_IDS) {
    assert.equal(message.confidence[id].isProxyBased, true);
    assert.ok(message.confidence[id].overall >= 0 && message.confidence[id].overall <= 1);
    assert.ok(message.confidence[id].limitations.length > 0);
  }
});

test('Phase 4 Regression 3: Legacy worker message shape remains compatible without new optional fields', () => {
  const mix = makeTestMix(1.0);
  const { message } = executeSeparatorRequest({
    left: mix.left,
    right: mix.right,
    sampleRate: mix.sampleRate,
    options: { preset: 'hard-techno' },
  });

  // Simulate an older consumer that only reads the legacy 4 fields
  const legacyConsumerView = {
    type: message.type,
    stems: message.stems,
    metrics: message.metrics,
    methodSummary: message.methodSummary,
    honestyNotice: message.honestyNotice,
  } satisfies SeparatorWorkerDoneMessage;

  assert.equal(legacyConsumerView.type, 'done');
  assert.equal(legacyConsumerView.stems.length, 6);
  assert.equal(message.engineMode, 'legacy-dsp');
  assert.equal(message.lowResidual, undefined);
  assert.equal(message.midHighResidual, undefined);

  // Verify shared ArrayBuffer deduplication helper directly
  const shared = new Float32Array(128);
  const dupTransferables = collectUniqueTransferables([shared, shared, undefined]);
  assert.equal(dupTransferables.length, 1);

  // Empty buffer & invalid sampleRate error cleanly
  assert.throws(() =>
    executeSeparatorRequest({
      left: new Float32Array(0),
      sampleRate: 48000,
      options: { preset: 'hard-techno' },
    })
  );
  assert.throws(() =>
    executeSeparatorRequest({
      left: new Float32Array(64),
      sampleRate: 0,
      options: { preset: 'hard-techno' },
    })
  );
});

test('Phase 4 Regression 6 & 7 & 10: Synchronized residual reconstruction & 16/24-bit WAV export compatibility', () => {
  const mix = makeTestMix(1.0);
  const { message } = executeSeparatorRequest({
    left: mix.left,
    right: mix.right,
    sampleRate: mix.sampleRate,
    engineMode: 'dsp-refined',
    options: { preset: 'hard-techno' },
  });

  assert.ok(message.residual);
  const n = mix.left.length;

  // All 6 stems + residual share exact length & sample rate for clock-locked Web Audio playback
  for (const s of message.stems) {
    assert.equal(s.left.length, n);
    assert.equal(s.right.length, n);
  }
  assert.equal(message.residual.left.length, n);
  assert.equal(message.residual.right.length, n);

  // Sum(6 stems) + residual reconstructs original sample-accurately
  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    let sumL = message.residual.left[i];
    let sumR = message.residual.right[i];
    for (const s of message.stems) {
      sumL += s.left[i];
      sumR += s.right[i];
    }
    maxErr = Math.max(maxErr, Math.abs(mix.left[i] - sumL), Math.abs(mix.right[i] - sumR));
  }
  assert.ok(maxErr < 1e-4, `Expected lossless sum(6 stems)+residual, maxErr=${maxErr}`);

  // Optional Residual WAV export works cleanly at both 16-bit and 24-bit with untouched encodeStereoWav()
  const wav16 = encodeStereoWav(message.residual.left, message.residual.right, mix.sampleRate, 16);
  const h16 = readWavHeader(wav16);
  assert.equal(h16.riff, 'RIFF');
  assert.equal(h16.wave, 'WAVE');
  assert.equal(h16.channels, 2);
  assert.equal(h16.sampleRate, 48000);
  assert.equal(h16.bitDepth, 16);
  assert.equal(h16.dataBytes, n * 2 * 2);

  const wav24 = encodeStereoWav(message.residual.left, message.residual.right, mix.sampleRate, 24);
  const h24 = readWavHeader(wav24);
  assert.equal(h24.riff, 'RIFF');
  assert.equal(h24.wave, 'WAVE');
  assert.equal(h24.channels, 2);
  assert.equal(h24.sampleRate, 48000);
  assert.equal(h24.bitDepth, 24);
  assert.equal(h24.dataBytes, n * 2 * 3);

  // Existing stem WAV export also stays exact and separate
  const kickWav24 = encodeStereoWav(message.stems[0].left, message.stems[0].right, mix.sampleRate, 24);
  const kh24 = readWavHeader(kickWav24);
  assert.equal(kh24.bitDepth, 24);
  assert.equal(kh24.dataBytes, n * 2 * 3);
});
