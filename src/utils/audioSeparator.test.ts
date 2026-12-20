import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encodeStereoWav, separateAudioBuffer } from './audioSeparator';

function snrDb(refL: Float32Array, refR: Float32Array, estL: Float32Array, estR: Float32Array): number {
  let sig = 0;
  let err = 0;
  for (let i = 0; i < refL.length; i++) {
    sig += refL[i] * refL[i] + refR[i] * refR[i];
    const dl = refL[i] - estL[i];
    const dr = refR[i] - estR[i];
    err += dl * dl + dr * dr;
  }
  return 10 * Math.log10((sig + 1e-18) / (err + 1e-18));
}

function energyRatioPct(
  stemL: Float32Array,
  stemR: Float32Array,
  targetL: Float32Array,
  targetR: Float32Array
): number {
  let dot = 0;
  let tE = 0;
  for (let i = 0; i < targetL.length; i++) {
    dot += stemL[i] * targetL[i] + stemR[i] * targetR[i];
    tE += targetL[i] * targetL[i] + targetR[i] * targetR[i];
  }
  return (dot / (tE + 1e-18)) * 100;
}

test('AudioSeparator: mathematically exact reconstruction (sum of 6 stems === original < -80 dB) & valid 24-bit WAV', () => {
  const sr = 48000;
  const durSec = 4;
  const n = sr * durSec;
  const L = new Float32Array(n);
  const R = new Float32Array(n);

  // Complex stereo test signal: sub sine + mid chord + transient impulses + stereo noise
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const sub = 0.35 * Math.sin(2 * Math.PI * 55 * t);
    const padL = 0.14 * Math.sin(2 * Math.PI * 440 * t) + 0.08 * Math.sin(2 * Math.PI * 660 * t);
    const padR = 0.14 * Math.sin(2 * Math.PI * 442 * t) - 0.08 * Math.sin(2 * Math.PI * 658 * t);
    const hitPhase = t % 0.375;
    const hit = hitPhase < 0.09 ? 0.45 * Math.exp(-hitPhase * 42) * Math.sin(2 * Math.PI * (65 + 140 * Math.exp(-hitPhase * 65)) * hitPhase) : 0;
    const noiseL = ((Math.sin(i * 12.9898) * 43758.5453) % 1) * 0.04;
    const noiseR = ((Math.sin(i * 78.233) * 43758.5453) % 1) * 0.04;
    L[i] = sub + padL + hit + noiseL;
    R[i] = sub + padR + hit + noiseR;
  }

  const res = separateAudioBuffer(L, R, sr, { preset: 'hard-techno' });
  assert.equal(res.stems.length, 6);
  assert.ok(
    res.metrics.reconstructionResidualDb < -80,
    `Expected lossless residual < -80 dB, got ${res.metrics.reconstructionResidualDb} dB`
  );

  const wav = encodeStereoWav(res.stems[0].left, res.stems[0].right, sr, 24);
  assert.equal(Buffer.from(wav.slice(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(wav.slice(8, 12)).toString('ascii'), 'WAVE');
  assert.equal(wav.byteLength, 44 + n * 2 * 3);

  const wav16 = encodeStereoWav(res.stems[1].left, res.stems[1].right, sr, 16);
  assert.equal(wav16.byteLength, 44 + n * 2 * 2);
});

test('AudioSeparator: synthetic ground-truth Hard Techno mix separates Kick, Bass, Drums, and Wide Stereo Synth Pad', () => {
  const sr = 48000;
  const n = sr * 6; // 6 s (16 beats @ 160 BPM)
  const beatSec = 60 / 160;

  const kickL = new Float32Array(n);
  const kickR = new Float32Array(n);
  const bassL = new Float32Array(n);
  const bassR = new Float32Array(n);
  const hatL = new Float32Array(n);
  const hatR = new Float32Array(n);
  const padL = new Float32Array(n);
  const padR = new Float32Array(n);
  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);

  let rng = 1234567;
  const nextRand = () => {
    rng = (rng * 16807) % 2147483647;
    return (rng / 2147483647) * 2 - 1;
  };

  for (let i = 0; i < n; i++) {
    const t = i / sr;

    // Kick: sharp pitch-swept mono techno kick every beat (with punchy click + decaying body)
    const bp = t % beatSec;
    if (bp < 0.14) {
      const f = 56 + 210 * Math.exp(-bp * 60);
      const body = 0.55 * Math.exp(-bp * 22) * Math.sin(2 * Math.PI * f * bp);
      const click = bp < 0.014 ? 0.25 * Math.exp(-bp * 260) * Math.sin(2 * Math.PI * 1850 * bp) : 0;
      kickL[i] = body + click;
      kickR[i] = body + click;
    }

    // Bass: sustained B1 (61.74 Hz) mono sub-drone
    bassL[i] = 0.24 * Math.sin(2 * Math.PI * 61.74 * t);
    bassR[i] = bassL[i];

    // Hi-hats: crisp offbeat broadband transients (> 3 kHz)
    const hp = (t + beatSec * 0.5) % beatSec;
    if (hp < 0.035) {
      const raw = nextRand() * Math.exp(-hp * 120) * 0.22;
      hatL[i] = raw * 0.9;
      hatR[i] = raw;
    }

    // Wide stereo synth pad (180-deg detuned chord around 880 / 1320 Hz)
    padL[i] = 0.12 * Math.sin(2 * Math.PI * 880 * t) + 0.08 * Math.sin(2 * Math.PI * 1318.5 * t);
    padR[i] = -0.11 * Math.sin(2 * Math.PI * 880.5 * t) + 0.08 * Math.sin(2 * Math.PI * 1319.5 * t);

    mixL[i] = kickL[i] + bassL[i] + hatL[i] + padL[i];
    mixR[i] = kickR[i] + bassR[i] + hatR[i] + padR[i];
  }

  const res = separateAudioBuffer(mixL, mixR, sr, { preset: 'hard-techno' });
  const get = (id: string) => res.stems.find((s) => s.id === id)!;

  const estKick = get('kick');
  const estBass = get('bass');
  const estDrums = get('drums');
  const estSynths = get('synths');

  const bassCapturePct = energyRatioPct(estBass.left, estBass.right, bassL, bassR);
  const kickCapturePct = energyRatioPct(estKick.left, estKick.right, kickL, kickR);
  const drumsCapturePct = energyRatioPct(estDrums.left, estDrums.right, hatL, hatR);
  const synthCapturePct = energyRatioPct(estSynths.left, estSynths.right, padL, padR);

  const bassSdr = snrDb(bassL, bassR, estBass.left, estBass.right);
  const mixBassSdr = snrDb(bassL, bassR, mixL, mixR);

  console.log(
    `[Ground-Truth] Residual=${res.metrics.reconstructionResidualDb}dB | Time=${res.metrics.processingTimeMs}ms | ` +
      `KickCapture=${kickCapturePct.toFixed(1)}% (Crest=${estKick.crestFactorDb}dB) | ` +
      `BassCapture=${bassCapturePct.toFixed(1)}% (Crest=${estBass.crestFactorDb}dB, SDR=${bassSdr.toFixed(1)}dB vs mix ${mixBassSdr.toFixed(1)}dB) | ` +
      `DrumsCapture=${drumsCapturePct.toFixed(1)}% | SynthCapture=${synthCapturePct.toFixed(1)}%`
  );

  assert.ok(res.metrics.reconstructionResidualDb < -80);
  assert.ok(estKick.crestFactorDb > estBass.crestFactorDb, `Kick crest (${estKick.crestFactorDb}) should exceed Bass crest (${estBass.crestFactorDb})`);
  assert.ok(bassCapturePct > 55, `Expected bass capture > 55%, got ${bassCapturePct.toFixed(1)}%`);
  assert.ok(kickCapturePct > 50, `Expected kick capture > 50%, got ${kickCapturePct.toFixed(1)}%`);
  assert.ok(drumsCapturePct > 50, `Expected drums capture > 50%, got ${drumsCapturePct.toFixed(1)}%`);
  assert.ok(synthCapturePct > 65, `Expected synth pad capture > 65%, got ${synthCapturePct.toFixed(1)}%`);
  assert.ok(bassSdr > mixBassSdr + 5, `Expected Bass SDR (${bassSdr.toFixed(1)}) to beat raw mix (${mixBassSdr.toFixed(1)}) by > 5 dB`);
});

test('AudioSeparator: real bundled MP3 (See_Me_Coming_cec6bc1e.mp3) 30s drop excerpt separates cleanly & losslessly', () => {
  const mp3Path = path.resolve(process.cwd(), 'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3');
  if (!fs.existsSync(mp3Path)) return;

  // Decode 30 s drop excerpt starting at 01:30 (90s) where kick, rumble, hats, synths & vocals overlap heavily
  const rawPcm = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-ss', '90', '-t', '30', '-i', mp3Path, '-f', 'f32le', '-ac', '2', '-ar', '48000', 'pipe:1'],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  const floats = new Float32Array(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength / 4);
  const frames = Math.floor(floats.length / 2);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    L[i] = floats[i * 2];
    R[i] = floats[i * 2 + 1];
  }

  const res = separateAudioBuffer(L, R, 48000, { preset: 'hard-techno' });
  console.log(
    `[Real MP3 30s Drop] Residual=${res.metrics.reconstructionResidualDb}dB | Time=${res.metrics.processingTimeMs}ms`
  );
  for (const s of res.stems) {
    console.log(
      `  ${s.id.padEnd(9)} share=${String(s.energySharePct).padStart(5)}% rms=${String(s.rmsDbfs).padStart(6)}dB crest=${String(s.crestFactorDb).padStart(4)}dB low=${String(s.lowBandRatioPct).padStart(5)}% hi=${String(s.highBandRatioPct).padStart(5)}% corr=${s.stereoCorrelation}`
    );
  }

  assert.ok(res.metrics.reconstructionResidualDb < -80, `Residual must be < -80 dB, got ${res.metrics.reconstructionResidualDb}`);
  const kick = res.stems.find((s) => s.id === 'kick')!;
  const bass = res.stems.find((s) => s.id === 'bass')!;
  const drums = res.stems.find((s) => s.id === 'drums')!;
  const ambience = res.stems.find((s) => s.id === 'ambience')!;

  assert.ok(kick.energySharePct > 5, 'Kick stem must capture meaningful drop energy');
  assert.ok(bass.energySharePct > 5, 'Bass stem must capture meaningful drop energy');
  assert.ok(drums.highBandRatioPct > kick.highBandRatioPct, 'Drums stem should carry more high-band energy than Kick');
  assert.ok(ambience.stereoCorrelation <= kick.stereoCorrelation + 0.15, 'Ambience stem should not be narrower than mono kick');
});
