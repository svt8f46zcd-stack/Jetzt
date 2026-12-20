import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFullLengthRhythmAndFeatures, analyzePcmBuffer } from './dspCore';

const SAMPLE_RATE = 22050;

test('tempo analysis reports no measurement instead of inventing 155 BPM for short or silent audio', () => {
  const shortSilence = new Float32Array(SAMPLE_RATE * 2);
  const shortResult = analyzeFullLengthRhythmAndFeatures(
    shortSilence,
    shortSilence,
    SAMPLE_RATE,
    false
  ).tempoAnalysis;

  assert.equal(shortResult.primaryBpm, 0);
  assert.equal(shortResult.confidence, 0);
  assert.equal(shortResult.downbeatConfidence, 0);
  assert.deepEqual(shortResult.candidates, []);
  assert.equal(shortResult.provenance, 'Not Measured');

  const fullLengthSilence = new Float32Array(SAMPLE_RATE * 5);
  const silentResult = analyzeFullLengthRhythmAndFeatures(
    fullLengthSilence,
    fullLengthSilence,
    SAMPLE_RATE,
    false
  ).tempoAnalysis;

  assert.equal(silentResult.primaryBpm, 0);
  assert.equal(silentResult.confidence, 0);
  assert.deepEqual(silentResult.candidates, []);
  assert.equal(silentResult.provenance, 'Not Measured');
});

test('PCM analysis does not generate a beat grid or phase-2 rhythm report without a detected tempo', () => {
  const silence = new Float32Array(SAMPLE_RATE * 5);
  const result = analyzePcmBuffer({
    fileName: 'silence.wav',
    fileSizeBytes: 0,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: SAMPLE_RATE,
    channels: 1,
    chL: silence,
  });

  assert.equal(result.tempoAnalysis.primaryBpm, 0);
  assert.equal(result.audioInfo.detectedOnsetGrid, undefined);
  assert.deepEqual(result.audioInfo.lowFreqBassProfile, []);
  assert.equal(result.audioInfo.musicalAnalysis, undefined);
});
