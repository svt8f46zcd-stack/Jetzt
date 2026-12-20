import type { SeparatedStemId } from './audioSeparator';
import { TARGET_STEM_IDS, type StereoAudioBufferData } from './separationTypes';

/**
 * Deterministic, physically modeled Industrial Hard Techno (145–160 BPM) reference stem generators.
 *
 * IMPORTANT HONESTY NOTE:
 * These are reproducible procedural test stems with exact ground truth for SI-SDR / SIR / Leakage
 * regression testing. They are NOT studio-recorded commercial music stems and must never be
 * presented as real-world music separation quality proofs.
 */

export function makeRng(seed: number): () => number {
  let s = Math.abs(Math.trunc(seed)) % 2147483647;
  if (s === 0) s = 1234567;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s / 2147483647) * 2 - 1;
  };
}

export function emptyStereo(n: number, sr: number): StereoAudioBufferData {
  return { left: new Float32Array(n), right: new Float32Array(n), sampleRate: sr };
}

export function sumStereo(parts: StereoAudioBufferData[], sr: number): StereoAudioBufferData {
  const n = parts[0].left.length;
  const out = emptyStereo(n, sr);
  for (const p of parts) {
    for (let i = 0; i < n; i++) {
      out.left[i] += p.left[i];
      out.right[i] += p.right[i];
    }
  }
  return out;
}

/** Clean punchy 909-inspired Hard Techno kick with exponential pitch envelope & tok transient. */
export function makeHardTechnoKick(n: number, sr: number, bpm = 155, amp = 0.62): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  let phase = 0;
  let lastBeat = -1;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const beatIdx = Math.floor(t / beatSec);
    if (beatIdx !== lastBeat) {
      phase = 0;
      lastBeat = beatIdx;
    }
    const bp = t - beatIdx * beatSec;
    if (bp < 0.165) {
      const f = 50 + 235 * Math.exp(-bp * 54);
      phase += (2 * Math.PI * f) / sr;
      const bodyEnv = Math.exp(-bp * 18.5);
      const body = Math.tanh(1.55 * Math.sin(phase) * bodyEnv);
      const click =
        bp < 0.015
          ? 0.45 * Math.exp(-bp * 240) * (0.7 * Math.sin(2 * Math.PI * 1850 * bp) + 0.3 * Math.sin(2 * Math.PI * 3400 * bp))
          : 0;
      const v = amp * (0.85 * body + click);
      out.left[i] = v;
      out.right[i] = v;
    }
  }
  return out;
}

/** Heavily distorted rawstyle/industrial kick (wavefolder/hard-clip tail + aggressive upper-mid crunch). */
export function makeDistortedKick(n: number, sr: number, bpm = 148, amp = 0.58): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  let phase = 0;
  let lastBeat = -1;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const beatIdx = Math.floor(t / beatSec);
    if (beatIdx !== lastBeat) {
      phase = 0;
      lastBeat = beatIdx;
    }
    const bp = t - beatIdx * beatSec;
    if (bp < 0.21) {
      const f = 46 + 310 * Math.exp(-bp * 48);
      phase += (2 * Math.PI * f) / sr;
      const env = Math.exp(-bp * 14);
      const raw = Math.sin(phase) * env * 3.8;
      // Soft clip + mild wavefold for characteristic distorted hard-kick harmonics
      const shaped = Math.tanh(raw + 0.32 * Math.sin(raw * 2.2));
      const tok = bp < 0.012 ? 0.38 * Math.exp(-bp * 260) * Math.sin(2 * Math.PI * 2400 * bp) : 0;
      const v = amp * (0.78 * shaped + tok);
      out.left[i] = v;
      out.right[i] = v;
    }
  }
  return out;
}

/** Classic sidechained Berlin/Industrial techno rumble bass (low-passed diffuse tail + sub fundamental). */
export function makeRumbleBass(n: number, sr: number, bpm = 155, amp = 0.34, seed = 9911): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(seed);
  let lp1L = 0;
  let lp2L = 0;
  let lp1R = 0;
  let lp2R = 0;
  const alpha = 1 - Math.exp((-2 * Math.PI * 118) / sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    // Deep sidechain duck during kick attack, smooth swell into offbeat rumble
    const sc = Math.min(1, Math.max(0.05, Math.pow(Math.min(1, bp / (beatSec * 0.42)), 1.7)));
    const rawL = rng();
    const rawR = 0.88 * rawL + 0.12 * rng();
    lp1L += alpha * (rawL - lp1L);
    lp2L += alpha * (lp1L - lp2L);
    lp1R += alpha * (rawR - lp1R);
    lp2R += alpha * (lp1R - lp2R);
    const subTone = 0.68 * Math.sin(2 * Math.PI * 58 * t) + 0.28 * Math.sin(2 * Math.PI * 116 * t);
    out.left[i] = amp * sc * (0.68 * subTone + 0.95 * lp2L);
    out.right[i] = amp * sc * (0.68 * subTone + 0.95 * lp2R);
  }
  return out;
}

/** 16th-note rolling offbeat techno bassline (sidechained on downbeat, saw-like low harmonics). */
export function makeRollingBass(n: number, sr: number, bpm = 148, amp = 0.30): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const sixteenthSec = beatSec / 4;
  let lpL = 0;
  let lpR = 0;
  const alpha = 1 - Math.exp((-2 * Math.PI * 210) / sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const stepIdx = Math.floor(t / sixteenthSec) % 4;
    const sp = t % sixteenthSec;
    // Skip 1st 16th (kick space), emphasize 16ths 2, 3, 4
    const gate = stepIdx === 0 ? 0.08 : Math.exp(-sp * 16) * (stepIdx === 2 ? 1.0 : 0.78);
    const f = 55; // A1
    const saw =
      0.65 * Math.sin(2 * Math.PI * f * t) +
      0.34 * Math.sin(2 * Math.PI * f * 2 * t) +
      0.18 * Math.sin(2 * Math.PI * f * 3 * t) +
      0.1 * Math.sin(2 * Math.PI * f * 4 * t);
    lpL += alpha * (saw - lpL);
    lpR += alpha * (saw * 0.98 - lpR);
    out.left[i] = amp * gate * lpL;
    out.right[i] = amp * gate * lpR;
  }
  return out;
}

/** Industrial metallic percussion + syncopated low tom hits. */
export function makeIndustrialPercussion(n: number, sr: number, bpm = 152, amp = 0.32): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // Syncopated low tom on dotted offbeat
    const tomPos = (t + beatSec * 0.75) % (beatSec * 2);
    let tom = 0;
    if (tomPos < 0.14) {
      tom = 0.75 * Math.exp(-tomPos * 26) * Math.sin(2 * Math.PI * 132 * tomPos);
    }
    // Metallic FM clang on offbeat 16ths
    const clangPos = (t + beatSec * 0.25) % beatSec;
    let clang = 0;
    if (clangPos < 0.09) {
      const mod = 2.4 * Math.exp(-clangPos * 45) * Math.sin(2 * Math.PI * 1410 * clangPos);
      clang = 0.55 * Math.exp(-clangPos * 38) * Math.sin(2 * Math.PI * 820 * clangPos + mod);
    }
    out.left[i] = amp * (tom * 0.85 + clang);
    out.right[i] = amp * (tom + clang * 0.72);
  }
  return out;
}

/** Offbeat 909-style open hi-hat + stereo backbeat clap. */
export function makeHatsAndClaps(n: number, sr: number, bpm = 155, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(3344);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const raw = rng();
    const hpNoise = raw - prev;
    prev = raw;

    // Offbeat open hat
    const hp = (t + beatSec * 0.5) % beatSec;
    let hatL = 0;
    let hatR = 0;
    if (hp < 0.065) {
      const env = Math.exp(-hp * 58);
      hatL = hpNoise * env * 0.86;
      hatR = hpNoise * env;
    }

    // Backbeat clap on beats 2 & 4
    const cp = (t + beatSec) % (beatSec * 2);
    let clap = 0;
    if (cp < 0.075) {
      const burst = cp < 0.025 ? 0.55 + 0.45 * Math.abs(Math.sin(2 * Math.PI * 115 * cp)) : 1.0;
      clap = burst * Math.exp(-cp * 55) * hpNoise * 1.15;
    }

    out.left[i] = amp * (hatL + clap * 0.92);
    out.right[i] = amp * (hatR + clap);
  }
  return out;
}

/** Aggressive detuned stereo hard-techno screech / saw lead. */
export function makeAggressiveSynth(n: number, sr: number, baseHz = 440, amp = 0.24): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  let phaseL = 0;
  let phaseR = 0.65;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const vibr = 1 + 0.012 * Math.sin(2 * Math.PI * 2.2 * t);
    const fL = baseHz * vibr;
    const fR = baseHz * 1.008 * vibr;
    phaseL += (2 * Math.PI * fL) / sr;
    phaseR += (2 * Math.PI * fR) / sr;
    const sawL =
      0.5 * Math.sin(phaseL) +
      0.28 * Math.sin(phaseL * 2) +
      0.16 * Math.sin(phaseL * 3) +
      0.08 * Math.sin(phaseL * 4);
    const sawR =
      0.5 * Math.sin(phaseR) +
      0.28 * Math.sin(phaseR * 2 - 0.3) +
      0.16 * Math.sin(phaseR * 3 - 0.8) +
      0.08 * Math.sin(phaseR * 4 - 0.2);
    out.left[i] = amp * Math.tanh(1.5 * sawL);
    out.right[i] = amp * Math.tanh(1.5 * sawR);
  }
  return out;
}

/** Formant-like syllabic vocal phrase with subtle stereo vocal FX throw. */
export function makeVocalWithFx(n: number, sr: number, amp = 0.28): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const dry = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syll = Math.pow(Math.max(0, Math.sin(2 * Math.PI * 2.4 * t)), 0.7);
    const f0 = 240 + 18 * Math.sin(2 * Math.PI * 1.1 * t) + 5 * Math.sin(2 * Math.PI * 5.8 * t);
    phase += (2 * Math.PI * f0) / sr;
    const sig =
      0.52 * Math.sin(phase) +
      0.44 * Math.sin(phase * 3.0) +
      0.26 * Math.sin(phase * 5.0);
    dry[i] = amp * syll * sig;
  }
  const delayL = Math.round(sr * 0.14);
  const delayR = Math.round(sr * 0.21);
  for (let i = 0; i < n; i++) {
    const wetL = i >= delayL ? dry[i - delayL] * 0.28 : 0;
    const wetR = i >= delayR ? dry[i - delayR] * 0.24 : 0;
    out.left[i] = dry[i] + wetL;
    out.right[i] = dry[i] + wetR;
  }
  return out;
}

/** Dark industrial atmosphere (wide stereo diffuse reverb tail + filtered riser sweep). */
export function makeAtmosphereAndReverb(n: number, sr: number, amp = 0.22): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(8822);
  let lpL = 0;
  let lpR = 0;
  let hpPrevL = 0;
  let hpPrevR = 0;
  for (let i = 0; i < n; i++) {
    const frac = i / Math.max(1, n - 1);
    const t = i / sr;
    const swell = 0.45 + 0.55 * Math.sin(2 * Math.PI * 0.22 * t + 0.3);
    const alpha = 0.06 + 0.42 * frac * frac;
    lpL += alpha * (rng() - lpL);
    lpR += alpha * (rng() - lpR);
    // High-pass above ~180 Hz so pure FX atmosphere stays out of sub-rumble band
    const hpL = lpL - hpPrevL;
    hpPrevL += 0.024 * hpL;
    const hpR = lpR - hpPrevR;
    hpPrevR += 0.024 * hpR;
    out.left[i] = amp * swell * hpL;
    out.right[i] = amp * swell * (hpR - 0.35 * hpL);
  }
  return out;
}

export interface HardTechnoScenario {
  id: string;
  name: string;
  bpm: number;
  refs: Record<SeparatedStemId, StereoAudioBufferData>;
  active: SeparatedStemId[];
  mix: StereoAudioBufferData;
}

export function buildHardTechnoBenchmarkScenarios(durationSec = 4, sampleRate = 48000): HardTechnoScenario[] {
  const n = Math.round(durationSec * sampleRate);
  const z = () => emptyStereo(n, sampleRate);

  const defs: Array<{ id: string; name: string; bpm: number; refs: Record<SeparatedStemId, StereoAudioBufferData>; active: SeparatedStemId[] }> = [
    {
      id: 'HT-1',
      name: 'HT-1: Hard Kick vs Sidechained Rumble (155 BPM)',
      bpm: 155,
      refs: {
        kick: makeHardTechnoKick(n, sampleRate, 155, 0.62),
        bass: makeRumbleBass(n, sampleRate, 155, 0.34),
        drums: z(),
        vocals: z(),
        synths: z(),
        ambience: z(),
      },
      active: ['kick', 'bass'],
    },
    {
      id: 'HT-2',
      name: 'HT-2: Distorted Kick vs Rolling Bass (148 BPM)',
      bpm: 148,
      refs: {
        kick: makeDistortedKick(n, sampleRate, 148, 0.58),
        bass: makeRollingBass(n, sampleRate, 148, 0.30),
        drums: z(),
        vocals: z(),
        synths: z(),
        ambience: z(),
      },
      active: ['kick', 'bass'],
    },
    {
      id: 'HT-3',
      name: 'HT-3: Rumble vs Industrial Percussion (152 BPM)',
      bpm: 152,
      refs: {
        kick: z(),
        bass: makeRumbleBass(n, sampleRate, 152, 0.34, 4421),
        drums: makeIndustrialPercussion(n, sampleRate, 152, 0.32),
        vocals: z(),
        synths: z(),
        ambience: z(),
      },
      active: ['bass', 'drums'],
    },
    {
      id: 'HT-4',
      name: 'HT-4: Hats/Claps vs Aggressive Synth (150 BPM)',
      bpm: 150,
      refs: {
        kick: z(),
        bass: z(),
        drums: makeHatsAndClaps(n, sampleRate, 150, 0.28),
        vocals: z(),
        synths: makeAggressiveSynth(n, sampleRate, 440, 0.24),
        ambience: z(),
      },
      active: ['drums', 'synths'],
    },
    {
      id: 'HT-5',
      name: 'HT-5: Vocal+FX vs Aggressive Synth (155 BPM)',
      bpm: 155,
      refs: {
        kick: z(),
        bass: z(),
        drums: z(),
        vocals: makeVocalWithFx(n, sampleRate, 0.28),
        synths: makeAggressiveSynth(n, sampleRate, 523.25, 0.24),
        ambience: z(),
      },
      active: ['vocals', 'synths'],
    },
    {
      id: 'HT-6',
      name: 'HT-6: Full 6-Stem Industrial Drop (155 BPM)',
      bpm: 155,
      refs: {
        kick: makeHardTechnoKick(n, sampleRate, 155, 0.52),
        bass: makeRumbleBass(n, sampleRate, 155, 0.28),
        drums: makeHatsAndClaps(n, sampleRate, 155, 0.22),
        vocals: makeVocalWithFx(n, sampleRate, 0.20),
        synths: makeAggressiveSynth(n, sampleRate, 660, 0.17),
        ambience: makeAtmosphereAndReverb(n, sampleRate, 0.20),
      },
      active: [...TARGET_STEM_IDS],
    },
  ];

  return defs.map((d) => ({
    ...d,
    mix: sumStereo(TARGET_STEM_IDS.map((id) => d.refs[id]), sampleRate),
  }));
}
