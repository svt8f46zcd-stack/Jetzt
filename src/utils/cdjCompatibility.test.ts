import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCuesFromTimeline,
  evaluateCdjCompatibility,
  generateM3u8Playlist,
  generateRekordboxXml,
  inspectAudioHeaderBytes,
  parseMp3FrameHeader,
  readId3v2EndOffset,
  toCamelotKey,
  type UsbTrackEntry,
} from './cdjCompatibility';
import { encodeStereoWav } from './audioSeparator';
import { downmixToStereo, makeCdjWavFileName, pickCdjSampleRate } from './cdjConverter';
import { buildCdjWaveform, computeBeatTicksInWindow, snapGridToTransient } from './cdjWaveform';

function makeWavHeader(sampleRate: number, channels: number, bitDepth: number, audioFormat: number): Uint8Array {
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + 44100 * 4, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, audioFormat, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, (sampleRate * channels * bitDepth) / 8, true);
  v.setUint16(32, (channels * bitDepth) / 8, true);
  v.setUint16(34, bitDepth, true);
  str(36, 'data');
  v.setUint32(40, 44100 * 4, true);
  return new Uint8Array(buf);
}

test('CDJ compatibility: flags 32-bit float WAV and FLAC on legacy NXS while allowing 24-bit 48kHz PCM', () => {
  const goodWav = inspectAudioHeaderBytes(makeWavHeader(48000, 2, 24, 1), 'track_ok.wav');
  assert.equal(goodWav.format, 'WAV');
  assert.equal(goodWav.sampleRateHz, 48000);
  assert.equal(goodWav.bitDepth, 24);
  assert.equal(goodWav.isFloatPcm, false);
  const okRes = evaluateCdjCompatibility('track_ok.wav', 'Sets/track_ok.wav', 50_000_000, goodWav, 'cdj-3000');
  assert.equal(okRes.status, 'compatible');

  const floatWav = inspectAudioHeaderBytes(makeWavHeader(48000, 2, 32, 3), 'float_master.wav');
  assert.equal(floatWav.isFloatPcm, true);
  const errRes = evaluateCdjCompatibility('float_master.wav', 'Sets/float_master.wav', 60_000_000, floatWav, 'cdj-3000');
  assert.equal(errRes.status, 'incompatible');

  // FLAC header (96 kHz, 2ch, 24-bit)
  const flacBytes = new Uint8Array(42);
  flacBytes.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0);
  // SR = 96000 (0x17700) in bytes 18..20 high nibble
  flacBytes[18] = 0x17;
  flacBytes[19] = 0x70;
  flacBytes[20] = 0x03; // ch=2 ((1<<1)+1), bps top bit=1
  flacBytes[21] = 0x70; // bps low nibble=7 -> 23+1=24 bit
  const flacHeader = inspectAudioHeaderBytes(flacBytes, 'club.flac');
  assert.equal(flacHeader.format, 'FLAC');
  assert.equal(flacHeader.sampleRateHz, 96000);
  assert.equal(flacHeader.bitDepth, 24);
  assert.equal(
    evaluateCdjCompatibility('club.flac', 'club.flac', 40_000_000, flacHeader, 'cdj-3000').status,
    'warning'
  );
  assert.equal(
    evaluateCdjCompatibility('club.flac', 'club.flac', 40_000_000, flacHeader, 'cdj-2000nxs').status,
    'incompatible'
  );
});

test('CDJ rekordbox XML export escapes special characters and embeds tempo beatgrid, Camelot key, and hot cues', () => {
  assert.equal(toCamelotKey('B', 'Minor'), '10A');
  assert.equal(toCamelotKey('G', 'Major'), '9B');

  const cues = buildCuesFromTimeline([
    {
      id: 'intro',
      name: 'Intro',
      startBar: 1,
      lengthBars: 16,
      startSec: 0.75,
      endSec: 24.75,
      durationSec: 24.0,
      lufs: -12.0,
      timeStatus: 'Measured DSP',
      category: 'Intro',
      summary: 'Intro section',
    },
    {
      id: 'drop',
      name: 'Drop 1 <Main>',
      startBar: 17,
      lengthBars: 16,
      startSec: 24.75,
      endSec: 48.75,
      durationSec: 24.0,
      lufs: -8.0,
      timeStatus: 'Measured DSP',
      category: 'Drop',
      summary: 'Main drop section',
    },
  ]);

  const sample: UsbTrackEntry = {
    id: '1',
    fileName: 'DJ A & B - "Test" Track.wav',
    relativePath: 'Techno/DJ A & B - "Test" Track.wav',
    extension: '.wav',
    sizeBytes: 30_000_000,
    header: inspectAudioHeaderBytes(makeWavHeader(48000, 2, 24, 1), 'DJ A & B - "Test" Track.wav'),
    compatibility: { status: 'compatible', issues: [] },
    analyzed: true,
    durationSec: 240.5,
    bpm: 160.0,
    bpmConfidence: 0.94,
    downbeatOffsetSec: 0.75,
    keyLabel: 'B Minor',
    camelotKey: '10A',
    integratedLufs: -8.2,
    truePeakDbtp: -0.9,
    samplePeakDbfs: -1.0,
    stereoCorrelation: 0.78,
    cues,
  };

  const xml = generateRekordboxXml([sample], 'Warehouse Set');
  assert.ok(xml.includes('<DJ_PLAYLISTS Version="1.0.0">'));
  assert.ok(xml.includes('AverageBpm="160.00"'));
  assert.ok(xml.includes('Tonality="10A"'));
  assert.ok(xml.includes('Inizio="0.750"'));
  assert.ok(xml.includes('DJ A &amp; B'));
  assert.ok(xml.includes('&quot;Test&quot;'));
  assert.ok(xml.includes('Drop 1 &lt;Main&gt;'));
  assert.ok(!xml.includes('Drop 1 <Main>'));

  const m3u = generateM3u8Playlist([sample]);
  assert.ok(m3u.startsWith('#EXTM3U'));
  assert.ok(m3u.includes('Techno/DJ A & B - "Test" Track.wav'));
});

test('CDJ header parser handles oversized ID3v2 artwork offsets, AIFC float audio, and flags OGG as incompatible', () => {
  // ID3v2 header claiming 131072 bytes (0x08 << 14 = 131072 synchsafe)
  const id3 = new Uint8Array(10);
  id3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00]);
  assert.equal(readId3v2EndOffset(id3), 10 + 131072);

  // Valid MPEG-1 Layer III 320 kbps, 44.1 kHz, Joint Stereo frame header: FF FB E0 64
  const mp3Frame = new Uint8Array([0xff, 0xfb, 0xe0, 0x64, 0x00, 0x00]);
  const parsedMp3 = parseMp3FrameHeader(mp3Frame, 0);
  assert.ok(parsedMp3);
  assert.equal(parsedMp3.format, 'MP3');
  assert.equal(parsedMp3.bitrateKbps, 320);
  assert.equal(parsedMp3.sampleRateHz, 44100);
  assert.equal(parsedMp3.channels, 2);

  // AIFC with fl32 compression -> must be marked float & incompatible on CDJs
  const aifc = new Uint8Array(46);
  const dv = new DataView(aifc.buffer);
  const putStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  putStr(0, 'FORM');
  dv.setUint32(4, 38, false);
  putStr(8, 'AIFC');
  putStr(12, 'COMM');
  dv.setUint32(16, 22, false);
  dv.setUint16(20, 2, false); // 2 channels
  dv.setUint16(26, 32, false); // 32-bit
  // 48000 Hz in 80-bit IEEE extended: exp=0x400E, hiMant=0xBB800000
  dv.setUint16(28, 0x400e, false);
  dv.setUint32(30, 0xbb800000, false);
  putStr(38, 'fl32');
  const aifcHeader = inspectAudioHeaderBytes(aifc, 'float_master.aifc');
  assert.equal(aifcHeader.format, 'AIFF');
  assert.equal(aifcHeader.isFloatPcm, true);
  assert.equal(
    evaluateCdjCompatibility('float_master.aifc', 'float_master.aifc', 20_000_000, aifcHeader, 'cdj-3000').status,
    'incompatible'
  );

  // OGG file must be flagged as incompatible
  const oggHeader = inspectAudioHeaderBytes(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), 'set.ogg');
  assert.equal(
    evaluateCdjCompatibility('set.ogg', 'set.ogg', 5_000_000, oggHeader, 'cdj-3000').status,
    'incompatible'
  );
});

test('CDJ converter produces standard integer PCM WAV compatible with CDJ-3000, NXS2, and legacy NXS', () => {
  assert.equal(pickCdjSampleRate(44100), 44100);
  assert.equal(pickCdjSampleRate(48000), 48000);
  assert.equal(pickCdjSampleRate(96000), 48000);
  assert.equal(pickCdjSampleRate(22050), 44100);

  // Downmix 4-channel surround -> stereo without overflow
  const ch = [
    new Float32Array([0.8, -0.8]),
    new Float32Array([0.8, -0.8]),
    new Float32Array([0.6, -0.6]),
    new Float32Array([0.5, -0.5]),
  ];
  const st = downmixToStereo(ch);
  assert.equal(st.left.length, 2);
  assert.equal(st.right.length, 2);
  assert.ok(Math.abs(st.left[0]) <= 1.0);
  assert.ok(Math.abs(st.right[0]) <= 1.0);

  // Encoded 24-bit 48 kHz WAV must pass ALL three Pioneer CDJ hardware profiles
  const wav = encodeStereoWav(st.left, st.right, 48000, 24);
  const outName = makeCdjWavFileName('My Float Master 96k.wav', 48000, 24);
  assert.equal(outName, 'My Float Master 96k_CDJ_24bit_48k.wav');

  const parsed = inspectAudioHeaderBytes(wav, outName);
  assert.equal(parsed.format, 'WAV');
  assert.equal(parsed.isFloatPcm, false);
  assert.equal(parsed.isExtensibleWav, false);
  assert.equal(parsed.bitDepth, 24);
  assert.equal(parsed.sampleRateHz, 48000);
  assert.equal(parsed.channels, 2);

  for (const model of ['cdj-3000', 'cdj-2000nxs2', 'cdj-2000nxs'] as const) {
    assert.equal(
      evaluateCdjCompatibility(outName, outName, wav.byteLength, parsed, model).status,
      'compatible',
      `Expected converted WAV to be compatible with ${model}`
    );
  }
});

test('CDJ 3-band waveform separates low/mid/high energy and computes exact 160 BPM beatgrid ticks', () => {
  const sr = 48000;
  const len = sr * 2; // 2 seconds
  const ch = new Float32Array(len);
  // First second: 80 Hz sub bass; second second: 6000 Hz hi-hat tone
  for (let i = 0; i < sr; i++) ch[i] = 0.8 * Math.sin((2 * Math.PI * 80 * i) / sr);
  for (let i = sr; i < len; i++) ch[i] = 0.8 * Math.sin((2 * Math.PI * 6000 * i) / sr);

  const wf = buildCdjWaveform(ch, ch, sr, 64);
  assert.equal(wf.bins, 64);
  assert.equal(wf.durationSec, 2);
  // Low band dominates first half, high band dominates second half
  assert.ok(wf.low[12] > 0.7 && wf.high[12] < 0.25);
  assert.ok(wf.high[48] > 0.7 && wf.low[48] < 0.25);

  // At 160 BPM (0.375s/beat) with downbeat at 0.75s, bar 1 is at 0.75s, bar 2 is at 2.25s
  const ticks = computeBeatTicksInWindow(160, 0.75, 0, 3, 10);
  const bar1 = ticks.find((t) => t.isBar && t.barNumber === 1);
  assert.ok(bar1);
  assert.ok(Math.abs(bar1.timeSec - 0.75) < 1e-6);

  // Verify transient auto-snap pulls a +36ms drifted grid right back onto real 160 BPM kick hits
  const kickSr = 48000;
  const kickLen = kickSr * 6;
  const kickBuf = new Float32Array(kickLen);
  const beatSec = 60 / 160;
  for (let b = 0; b < 14; b++) {
    const startIdx = Math.round((0.75 + b * beatSec) * kickSr);
    for (let k = 0; k < Math.round(0.08 * kickSr) && startIdx + k < kickLen; k++) {
      const env = Math.exp(-k / (0.015 * kickSr));
      kickBuf[startIdx + k] += 0.9 * env * Math.sin((2 * Math.PI * 55 * k) / kickSr);
    }
  }
  const driftedOffset = 0.786; // +36 ms off the beat
  const snapped = snapGridToTransient(kickBuf, kickBuf, kickSr, 160, driftedOffset, 0.06);
  assert.ok(
    Math.abs(snapped.snappedOffsetSec - 0.75) <= 0.008,
    `Expected grid to snap to ~0.750s, got ${snapped.snappedOffsetSec}s (shift ${snapped.shiftMs}ms)`
  );
});
