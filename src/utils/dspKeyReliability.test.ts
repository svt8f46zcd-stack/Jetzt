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

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function makeKrumhanslProfileSignal(rootIndex: number, profile: number[]): Float32Array {
  const durationSec = 4;
  const samples = new Float32Array(SAMPLE_RATE * durationSec);
  const totalWeight = profile.reduce((sum, weight) => sum + weight, 0);
  const frequencies = profile.map((_, interval) => {
    const midi = 48 + ((rootIndex + interval) % 12);
    return 440 * 2 ** ((midi - 69) / 12);
  });
  const phases = new Float64Array(12);
  const increments = frequencies.map((frequency) => (2 * Math.PI * frequency) / SAMPLE_RATE);
  const amplitudes = profile.map((weight) => (0.35 * weight) / totalWeight);

  for (let i = 0; i < samples.length; i++) {
    let value = 0;
    for (let note = 0; note < 12; note++) {
      value += amplitudes[note] * Math.sin(phases[note]);
      phases[note] += increments[note];
      if (phases[note] >= 2 * Math.PI) phases[note] -= 2 * Math.PI;
    }
    samples[i] = value;
  }
  return samples;
}

test('key analysis matches known synthetic Krumhansl major and minor profile references', () => {
  const cases = [
    { rootIndex: 0, profile: MAJOR_PROFILE, expectedRoot: 'C', expectedScale: 'Major' },
    { rootIndex: 6, profile: MAJOR_PROFILE, expectedRoot: 'F#', expectedScale: 'Major' },
    { rootIndex: 9, profile: MINOR_PROFILE, expectedRoot: 'A', expectedScale: 'Minor' },
    { rootIndex: 3, profile: MINOR_PROFILE, expectedRoot: 'D#', expectedScale: 'Minor' },
  ] as const;

  for (const reference of cases) {
    const signal = makeKrumhanslProfileSignal(reference.rootIndex, [...reference.profile]);
    const result = analyzeMultiResolutionSpectrum(signal, signal, SAMPLE_RATE, false);

    assert.equal(result.keyEstimate.root, reference.expectedRoot);
    assert.equal(result.keyEstimate.scale, reference.expectedScale);
    assert.equal(result.keyEstimate.provenance, 'Estimated');
    assert.ok(result.keyEstimate.confidence > 0);
  }
});
