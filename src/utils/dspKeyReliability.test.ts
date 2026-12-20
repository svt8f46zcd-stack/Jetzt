import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMultiResolutionSpectrum } from './dspCore';

const SAMPLE_RATE = 48000;

test('key analysis reports no measured key for complete silence instead of defaulting to B minor', () => {
  const silence = new Float32Array(SAMPLE_RATE * 5);
  const result = analyzeMultiResolutionSpectrum(silence, silence, SAMPLE_RATE, false);

  assert.equal(result.keyEstimate.root, '—');
  assert.equal(result.keyEstimate.scale, 'Unknown');
  assert.equal(result.keyEstimate.confidence, 0);
  assert.equal(result.keyEstimate.provenance, 'Not Measured');
});

test('key analysis reports no measured key when the signal is shorter than the minimum FFT window', () => {
  const shortSignal = new Float32Array(512);
  shortSignal[0] = 0.5;
  const result = analyzeMultiResolutionSpectrum(shortSignal, shortSignal, SAMPLE_RATE, false);

  assert.equal(result.keyEstimate.root, '—');
  assert.equal(result.keyEstimate.scale, 'Unknown');
  assert.equal(result.keyEstimate.confidence, 0);
  assert.equal(result.keyEstimate.provenance, 'Not Measured');
});
