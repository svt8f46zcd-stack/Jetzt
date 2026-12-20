import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCdjCompatibility,
  generateRekordboxXml,
  inspectAudioHeaderBytes,
  type UsbTrackEntry,
} from './cdjCompatibility';
import { downmixToStereo } from './cdjConverter';
import { buildCdjWaveform, snapGridToTransient } from './cdjWaveform';
import { detectArrangementSections } from './arrangementDetector';
import {
  analyzeFullLengthRhythmAndFeatures,
  analyzePcmBuffer,
  measureItuBs1770Loudness,
  measurePeaksAndRms,
} from './dspCore';

function makeAiffHeader(
  sampleRateHz: number,
  channels: number,
  bitDepth: number,
  formType: 'AIFF' | 'AIFC' = 'AIFF',
  compType = 'NONE',
  rawExp?: number
): Uint8Array {
  const bytes = new Uint8Array(46);
  const dv = new DataView(bytes.buffer);
  const putStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  putStr(0, 'FORM');
  dv.setUint32(4, 38, false);
  putStr(8, formType);
  putStr(12, 'COMM');
  dv.setUint32(16, 22, false);
  dv.setUint16(20, channels, false);
  dv.setUint16(26, bitDepth, false);

  if (rawExp !== undefined) {
    dv.setUint16(28, rawExp, false);
    dv.setUint32(30, 0x80000000, false);
  } else if (sampleRateHz === 48000) {
    dv.setUint16(28, 0x400e, false);
    dv.setUint32(30, 0xbb800000, false);
  } else {
    // 44100 Hz
    dv.setUint16(28, 0x400e, false);
    dv.setUint32(30, 0xac440000, false);
  }

  if (formType === 'AIFC') {
    putStr(38, compType);
  }
  return bytes;
}

function makeKickTrack(sampleRate: number, durationSec: number, bpm: number, antiPhase = false) {
  const len = Math.round(sampleRate * durationSec);
  const chL = new Float32Array(len);
  const chR = new Float32Array(len);
  const beatSec = 60 / bpm;
  for (let b = 0; b * beatSec < durationSec; b++) {
    const startIdx = Math.round((0.15 + b * beatSec) * sampleRate);
    const hitLen = Math.round(0.09 * sampleRate);
    for (let k = 0; k < hitLen && startIdx + k < len; k++) {
      const env = Math.exp(-k / (0.018 * sampleRate));
      const s = 0.85 * env * Math.sin((2 * Math.PI * (55 + 90 * Math.exp(-k / (0.012 * sampleRate))) * k) / sampleRate);
      chL[startIdx + k] += s;
      chR[startIdx + k] += antiPhase ? -s : s;
    }
  }
  return { chL, chR };
}

test('Master audit: snapGridToTransient does NOT shift silent tracks by -60 ms and snaps anti-phase kicks', () => {
  const sr = 48000;
  const silent = new Float32Array(sr * 4);
  const resSilent = snapGridToTransient(silent, silent, sr, 150, 0.25, 0.06);
  assert.equal(resSilent.shiftMs, 0);
  assert.equal(resSilent.snappedOffsetSec, 0.25);

  const { chL, chR } = makeKickTrack(sr, 6, 150, true);
  // First kick starts at 0.150s; drift by +30ms to 0.180s
  const resAnti = snapGridToTransient(chL, chR, sr, 150, 0.18, 0.06);
  assert.ok(
    Math.abs(resAnti.snappedOffsetSec - 0.15) <= 0.01,
    `Expected anti-phase kick grid snap near 0.150s, got ${resAnti.snappedOffsetSec}s (shift ${resAnti.shiftMs}ms)`
  );
});

test('Master audit: buildCdjWaveform handles silence, anti-phase stereo, and NaN/Infinity samples cleanly', () => {
  const sr = 48000;
  const silent = new Float32Array(sr * 1);
  const wfSilent = buildCdjWaveform(silent, silent, sr, 32);
  for (let i = 0; i < wfSilent.bins; i++) {
    assert.equal(wfSilent.overall[i], 0);
    assert.equal(wfSilent.low[i], 0);
    assert.equal(wfSilent.mid[i], 0);
    assert.equal(wfSilent.high[i], 0);
  }

  // Anti-phase stereo sine at 100 Hz (L = -R)
  const chL = new Float32Array(sr);
  const chR = new Float32Array(sr);
  for (let i = 0; i < sr; i++) {
    const v = 0.75 * Math.sin((2 * Math.PI * 100 * i) / sr);
    chL[i] = v;
    chR[i] = -v;
  }
  // Inject NaN and Infinity samples
  chL[100] = Number.NaN;
  chR[250] = Number.POSITIVE_INFINITY;
  chL[500] = Number.NEGATIVE_INFINITY;

  const wfAnti = buildCdjWaveform(chL, chR, sr, 32);
  assert.ok(wfAnti.overall[16] > 0.9, 'Anti-phase stereo peak must remain visible');
  assert.ok(wfAnti.low[16] > 0.8, 'Anti-phase stereo low band must remain visible');
  for (let i = 0; i < wfAnti.bins; i++) {
    assert.ok(Number.isFinite(wfAnti.overall[i]));
    assert.ok(Number.isFinite(wfAnti.low[i]));
    assert.ok(Number.isFinite(wfAnti.mid[i]));
    assert.ok(Number.isFinite(wfAnti.high[i]));
  }
});

test('Master audit: CDJ compatibility rejects 32-bit int AIFF, warns M4A on legacy NXS, guards IEEE-80 NaN/Inf, and sanitizes XML', () => {
  const int32Aiff = inspectAudioHeaderBytes(makeAiffHeader(48000, 2, 32, 'AIFF'), 'master32.aiff');
  assert.equal(int32Aiff.format, 'AIFF');
  assert.equal(int32Aiff.bitDepth, 32);
  assert.equal(int32Aiff.isFloatPcm, false);
  const aiffCheck = evaluateCdjCompatibility('master32.aiff', 'master32.aiff', 40_000_000, int32Aiff, 'cdj-3000');
  assert.equal(aiffCheck.status, 'incompatible');
  assert.ok(aiffCheck.issues.some((i) => i.code === 'bit-depth-unsupported'));

  // IEEE-80 exponent 0x7fff (Infinity / NaN) must parse safely to null sampleRateHz
  const badSrAiff = inspectAudioHeaderBytes(makeAiffHeader(48000, 2, 24, 'AIFF', 'NONE', 0x7fff), 'bad_sr.aiff');
  assert.equal(badSrAiff.sampleRateHz, null);

  // M4A on legacy CDJ-2000NXS must warn about possible ALAC incompatibility
  const m4aBytes = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]);
  const m4aHeader = inspectAudioHeaderBytes(m4aBytes, 'track.m4a');
  const legacyM4a = evaluateCdjCompatibility('track.m4a', 'track.m4a', 8_000_000, m4aHeader, 'cdj-2000nxs');
  assert.equal(legacyM4a.status, 'warning');
  assert.ok(legacyM4a.issues.some((i) => i.code === 'alac-possible-unsupported'));

  // rekordbox XML must NOT fabricate SampleRate=48000 when unknown, and must sanitize NaN/negative BPM/Inizio
  const entry: UsbTrackEntry = {
    id: 'm1',
    fileName: 'BadMeta.m4a',
    relativePath: 'BadMeta.m4a',
    extension: '.m4a',
    sizeBytes: 1_000_000,
    header: m4aHeader,
    compatibility: legacyM4a,
    analyzed: true,
    durationSec: Number.NaN,
    bpm: Number.NaN,
    bpmConfidence: null,
    downbeatOffsetSec: -1.5,
    keyLabel: null,
    camelotKey: null,
    integratedLufs: null,
    truePeakDbtp: null,
    samplePeakDbfs: null,
    stereoCorrelation: null,
    cues: [],
  };
  const xml = generateRekordboxXml([entry], 'Audit');
  assert.ok(!xml.includes('SampleRate="48000"'), 'Unknown sample rate must not be fabricated as 48000');
  assert.ok(xml.includes('TotalTime="0"'));
  assert.ok(xml.includes('AverageBpm="0.00"'));
  assert.ok(!xml.includes('<TEMPO '), 'Non-finite BPM must not emit invalid <TEMPO> tag');
});

test('Master audit: downmixToStereo routes 5.1 LFE equally to L/R, guards mismatched lengths and NaN', () => {
  // 5.1 order: [L, R, C, LFE, Ls, Rs]
  const ch51 = [
    new Float32Array([0, 0, 0]), // L
    new Float32Array([0, 0, 0]), // R
    new Float32Array([0, 0, 0]), // C
    new Float32Array([0.8, Number.NaN, -0.8]), // LFE only!
    new Float32Array([0, 0]), // Ls shorter (mismatched length = 2)
    new Float32Array([0, 0, 0]), // Rs
  ];
  const st = downmixToStereo(ch51);
  assert.equal(st.left.length, 2, 'Should clamp safely to shortest channel length');
  assert.equal(st.right.length, 2);
  assert.ok(st.left[0] > 0 && st.right[0] > 0);
  assert.ok(Math.abs(st.left[0] - st.right[0]) < 1e-6, '5.1 LFE must fold down equally into L and R');
  assert.equal(st.left[1], 0, 'NaN sample must be sanitized to 0');
  assert.equal(st.right[1], 0);
});

test('Master audit: arrangementDetector guards invalid BPM, duration, and preRollSeconds', () => {
  assert.deepEqual(detectArrangementSections([], 0, 0, '4/4', 120), []);
  assert.deepEqual(detectArrangementSections([], Number.NaN, 0, '4/4', 120), []);
  assert.deepEqual(detectArrangementSections([], -120, 0, '4/4', 120), []);
  assert.deepEqual(detectArrangementSections([], 140, 0, '4/4', 0), []);
  assert.deepEqual(detectArrangementSections([], 140, Number.NaN, '4/4', -5), []);
});

test('Master audit: dspCore handles NaN poisoning, silence provenance, anti-phase rhythm, shorter chR, and 96 kHz FFT scaling', () => {
  const sr48 = 48000;
  const corruptL = new Float32Array(sr48 * 2);
  const corruptR = new Float32Array(sr48 * 2);
  for (let i = 0; i < corruptL.length; i++) {
    const v = 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr48);
    corruptL[i] = v;
    corruptR[i] = v;
  }
  corruptL[1000] = Number.NaN;
  corruptR[2500] = Number.POSITIVE_INFINITY;

  const peaks = measurePeaksAndRms(corruptL, corruptR, true);
  assert.ok(Number.isFinite(peaks.samplePeakDbfs));
  assert.ok(Number.isFinite(peaks.truePeakDbtp));
  assert.ok(Number.isFinite(peaks.rmsDbfs));
  assert.ok(Number.isFinite(peaks.stereoCorrelation));

  const loud = measureItuBs1770Loudness(corruptL, corruptR, sr48, true);
  assert.ok(loud.integratedLufs !== null && Number.isFinite(loud.integratedLufs));

  // Complete silence (>= 4 s) must NOT claim Audio-Detected tempo
  const silent = new Float32Array(sr48 * 5);
  const silentRes = analyzePcmBuffer({
    fileName: 'silence.wav',
    fileSizeBytes: 0,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr48,
    channels: 2,
    chL: silent,
    chR: silent,
  });
  assert.equal(silentRes.tempoAnalysis.provenance, 'Not Measured');
  assert.equal(silentRes.tempoAnalysis.primaryBpm, 0);
  assert.equal(silentRes.tempoAnalysis.confidence, 0);
  assert.deepEqual(silentRes.tempoAnalysis.candidates, []);
  assert.equal(silentRes.audioInfo.integratedLufs, null);
  assert.ok(Number.isFinite(silentRes.audioInfo.samplePeakDbfs ?? Number.NaN));

  // Anti-phase stereo kick track must keep non-zero waveform peaks & detected onsets
  const anti = makeKickTrack(sr48, 6, 150, true);
  const antiRhythm = analyzeFullLengthRhythmAndFeatures(anti.chL, anti.chR, sr48, true);
  assert.ok(antiRhythm.waveformPeaks.some((p) => p > 0.5), 'Anti-phase waveform must not collapse to silence');
  assert.ok(antiRhythm.detectedOnsets.length >= 6, 'Anti-phase kicks must still produce detected onsets');

  // Shorter chR must fall back cleanly to mono without NaN
  const shortR = new Float32Array(100);
  const mismatchRes = analyzePcmBuffer({
    fileName: 'mismatch.wav',
    fileSizeBytes: 0,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: sr48,
    channels: 2,
    chL: anti.chL.subarray(0, sr48 * 2),
    chR: shortR,
  });
  assert.equal(mismatchRes.audioInfo.channels, 1);
  assert.ok(Number.isFinite(mismatchRes.audioInfo.samplePeakDbfs ?? Number.NaN));

  // 96 kHz vs 48 kHz synthetic 140 BPM kick track consistency
  const k48 = makeKickTrack(48000, 10, 140, false);
  const k96 = makeKickTrack(96000, 10, 140, false);
  const r48 = analyzePcmBuffer({
    fileName: 'k48.wav',
    fileSizeBytes: 0,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: 48000,
    channels: 2,
    chL: k48.chL,
    chR: k48.chR,
  });
  const r96 = analyzePcmBuffer({
    fileName: 'k96.wav',
    fileSizeBytes: 0,
    mimeType: 'audio/wav',
    sourceUrl: null,
    sampleRate: 96000,
    channels: 2,
    chL: k96.chL,
    chR: k96.chR,
  });
  assert.ok(Math.abs(r48.tempoAnalysis.primaryBpm - 140) <= 1.5, `48k BPM=${r48.tempoAnalysis.primaryBpm}`);
  assert.ok(Math.abs(r96.tempoAnalysis.primaryBpm - 140) <= 1.5, `96k BPM=${r96.tempoAnalysis.primaryBpm}`);
  assert.ok(
    Math.abs((r48.audioInfo.integratedLufs ?? 0) - (r96.audioInfo.integratedLufs ?? 0)) <= 1.0,
    `LUFS mismatch 48k=${r48.audioInfo.integratedLufs} vs 96k=${r96.audioInfo.integratedLufs}`
  );
});
