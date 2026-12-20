import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeStereoWav, separateAudioBuffer, type SeparatedStemId } from './audioSeparator';
import { separateAudioRefinedDsp } from './refinedDspSeparator';
import {
  computeLeakageMatrix6x6FromReferences,
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
  computeStereoCorrelation,
  evaluateStemIsolation,
  findBestLagSamples,
  isBufferSilent,
} from './separationMetrics';
import {
  TARGET_STEM_IDS,
  type LeakageMatrix6x6,
  type StereoAudioBufferData,
} from './separationTypes';

const EPS = 1e-12;

// ============================================================================
// Deterministic Fixtures Helpers (never altered per algorithm)
// ============================================================================

function makeRng(seed: number) {
  let s = seed >>> 0;
  if (s === 0) s = 1234567;
  return () => {
    s = (Math.imul(s, 16807) % 2147483647) >>> 0;
    return (s / 2147483647) * 2 - 1;
  };
}

function emptyStereo(n: number, sr: number): StereoAudioBufferData {
  return { left: new Float32Array(n), right: new Float32Array(n), sampleRate: sr };
}

function sumStereo(parts: StereoAudioBufferData[], sr: number): StereoAudioBufferData {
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

function cloneStereo(b: StereoAudioBufferData): StereoAudioBufferData {
  return { left: b.left.slice(), right: b.right.slice(), sampleRate: b.sampleRate };
}

function bufferEnergy(b: StereoAudioBufferData): number {
  let e = 0;
  for (let i = 0; i < b.left.length; i++) e += b.left[i] * b.left[i] + b.right[i] * b.right[i];
  return e;
}

function captureRatioPct(ref: StereoAudioBufferData, est: StereoAudioBufferData): number | null {
  const rE = bufferEnergy(ref);
  if (rE <= EPS) return null;
  let dot = 0;
  for (let i = 0; i < ref.left.length; i++) {
    dot += est.left[i] * ref.left[i] + est.right[i] * ref.right[i];
  }
  return Number(((dot / rE) * 100).toFixed(1));
}

function residualShareForRefPct(ref: StereoAudioBufferData, residual: StereoAudioBufferData): number | null {
  const rE = bufferEnergy(ref);
  if (rE <= EPS) return null;
  let dot = 0;
  for (let i = 0; i < ref.left.length; i++) {
    dot += residual.left[i] * ref.left[i] + residual.right[i] * ref.right[i];
  }
  return Number(Math.max(0, (dot / rE) * 100).toFixed(1));
}

function checksumStereo(b: StereoAudioBufferData): number {
  let s = 0;
  for (let i = 0; i < b.left.length; i += 32) {
    s += b.left[i] * 0.7 + b.right[i] * 0.3;
  }
  return Number(s.toFixed(6));
}

function stemsToMap(
  stems: Array<{ id: SeparatedStemId; left: Float32Array; right: Float32Array }>,
  sr: number
): Record<SeparatedStemId, StereoAudioBufferData> {
  const map = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  for (const s of stems) map[s.id] = { left: s.left, right: s.right, sampleRate: sr };
  return map;
}

function fmtDb(v: number | null): string {
  return v === null ? '  n/a ' : `${v.toFixed(1).padStart(5)}d`;
}

function printMatrix6x6(title: string, m: LeakageMatrix6x6) {
  console.log(`  [${title} | mode=${m.mode}] rows=estimate, cols=source (dB):`);
  const hdr = '            ' + m.stemOrder.map((c) => c.slice(0, 7).padStart(7)).join(' ');
  console.log(hdr);
  m.stemOrder.forEach((r, ri) => {
    const cells = m.db[ri]
      .map((val, ci) => (m.valid[ri][ci] ? `${val.toFixed(1)}`.padStart(7) : '    n/a'))
      .join(' ');
    console.log(`    ${r.slice(0, 8).padEnd(8)} ${cells}`);
  });
}

// ============================================================================
// Standard Fixture Generators (48 kHz, deterministic seeds)
// ============================================================================

function makeKick(n: number, sr: number, bpm = 155, amp = 0.56): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    if (bp < 0.16) {
      const f = 52 + 220 * Math.exp(-bp * 58);
      const body = amp * Math.exp(-bp * 20) * Math.sin(2 * Math.PI * f * bp);
      const click = bp < 0.014 ? amp * 0.42 * Math.exp(-bp * 260) * Math.sin(2 * Math.PI * 1950 * bp) : 0;
      out.left[i] = body + click;
      out.right[i] = body + click;
    }
  }
  return out;
}

function makeRumble(n: number, sr: number, bpm = 155, amp = 0.28): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(9911);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bp = t % beatSec;
    const sc = Math.min(1, Math.max(0.06, 1 - Math.exp(-bp / 0.075)));
    lp += 0.018 * (rng() - lp);
    const tone = 0.72 * Math.sin(2 * Math.PI * 58 * t) + 0.28 * Math.sin(2 * Math.PI * 116 * t);
    const v = amp * sc * (0.75 * tone + 0.45 * lp);
    out.left[i] = v;
    out.right[i] = v * 0.96;
  }
  return out;
}

function makeLowPercussion(n: number, sr: number, bpm = 155, amp = 0.30): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tp = (t + beatSec * 0.75) % (beatSec * 2);
    if (tp < 0.14) {
      const v = amp * Math.exp(-tp * 26) * Math.sin(2 * Math.PI * 128 * tp);
      out.left[i] = v * 0.82;
      out.right[i] = v;
    }
  }
  return out;
}

function makeOpenHats(n: number, sr: number, bpm = 155, amp = 0.22): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const beatSec = 60 / bpm;
  const rng = makeRng(3344);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const hp = (t + beatSec * 0.5) % beatSec;
    const raw = rng();
    const hpNoise = raw - prev;
    prev = raw;
    if (hp < 0.045) {
      const env = Math.exp(-hp * 85);
      out.left[i] = amp * hpNoise * env * 0.9;
      out.right[i] = amp * hpNoise * env;
    }
  }
  return out;
}

function makeSynthLead(n: number, sr: number, baseHz = 110, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    out.left[i] =
      amp *
      (0.5 * Math.sin(2 * Math.PI * baseHz * t) +
        0.28 * Math.sin(2 * Math.PI * baseHz * 2 * t) +
        0.16 * Math.sin(2 * Math.PI * baseHz * 3 * t));
    out.right[i] =
      amp *
      (0.5 * Math.sin(2 * Math.PI * (baseHz + 0.5) * t) +
        0.28 * Math.sin(2 * Math.PI * (baseHz * 2 - 0.6) * t) +
        0.16 * Math.sin(2 * Math.PI * (baseHz * 3 + 0.8) * t));
  }
  return out;
}

function makeVocal(n: number, sr: number, amp = 0.28, wideStereo = false): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syll = 0.45 + 0.55 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t));
    const f0 = 260 + 6 * Math.sin(2 * Math.PI * 5.2 * t);
    const l =
      0.55 * Math.sin(2 * Math.PI * f0 * t) +
      0.42 * Math.sin(2 * Math.PI * f0 * 2.5 * t) +
      0.24 * Math.sin(2 * Math.PI * f0 * 4 * t);
    const r = wideStereo
      ? -0.5 * Math.sin(2 * Math.PI * (f0 + 1.2) * t) +
        0.4 * Math.sin(2 * Math.PI * (f0 * 2.5 + 2.0) * t) -
        0.22 * Math.sin(2 * Math.PI * (f0 * 4 - 1.5) * t)
      : l;
    out.left[i] = amp * syll * l;
    out.right[i] = amp * syll * r;
  }
  return out;
}

function makeFxRiser(n: number, sr: number, amp = 0.26): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(5511);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < n; i++) {
    const frac = i / Math.max(1, n - 1);
    const gain = 0.15 + 0.85 * frac;
    const alpha = 0.04 + 0.65 * frac * frac;
    lpL += alpha * (rng() - lpL);
    lpR += alpha * (rng() - lpR);
    out.left[i] = amp * gain * lpL;
    out.right[i] = amp * gain * lpR;
  }
  return out;
}

function makeLongReverbAtmosphere(n: number, sr: number, amp = 0.20): StereoAudioBufferData {
  const out = emptyStereo(n, sr);
  const rng = makeRng(8822);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const swell = 0.55 + 0.45 * Math.sin(2 * Math.PI * 0.25 * t);
    lpL += 0.26 * (rng() - lpL);
    lpR += 0.26 * (rng() - lpR);
    out.left[i] = amp * swell * lpL;
    out.right[i] = amp * swell * (lpR - 0.4 * lpL);
  }
  return out;
}

// ============================================================================
// Optional Real Reference WAV Folder Loader (MUSDB18 + Studio 6-Stem Compatible)
// ============================================================================

const STRICT_SIX_STEM_FILENAMES: Record<SeparatedStemId, string[]> = {
  kick: ['kick.wav'],
  bass: ['bass.wav'],
  drums: ['drums.wav'],
  vocals: ['vocals.wav'],
  synths: ['synths.wav', 'synth.wav', 'leads.wav'],
  ambience: ['ambience.wav', 'fx.wav', 'atmosphere.wav'],
};

const MUSDB18_BASE_FILENAMES = ['vocals.wav', 'drums.wav', 'bass.wav', 'other.wav'] as const;

export interface ParsedWavInfo {
  sampleRate: number;
  channels: number;
  bitDepth: number;
  audioFormat: number;
  buffer: StereoAudioBufferData;
}

export interface LoadedReferenceDataset {
  status: 'skipped' | 'loaded-6stem' | 'loaded-musdb18-4stem-incompatible' | 'invalid';
  directory: string;
  sampleRate: number | null;
  referenceStems: Partial<Record<SeparatedStemId, StereoAudioBufferData>>;
  missingStems: string[];
  issues: string[];
  musdb18CompatibilityNote?: string;
}

/** Minimal strict RIFF/WAVE reader (16/24-bit integer PCM & 32-bit float PCM). Never mutates source file. */
export function parseWavFileBuffer(bytes: Uint8Array): ParsedWavInfo {
  if (bytes.byteLength < 44) throw new Error('WAV file too short (< 44 bytes).');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (off: number, len: number) =>
    Buffer.from(bytes.buffer, bytes.byteOffset + off, len).toString('ascii');
  if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header.');
  }

  let off = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (off + 8 <= bytes.byteLength) {
    const id = str(off, 4);
    const sz = view.getUint32(off + 4, true);
    if (id === 'fmt ') {
      audioFormat = view.getUint16(off + 8, true);
      channels = view.getUint16(off + 10, true);
      sampleRate = view.getUint32(off + 12, true);
      bitDepth = view.getUint16(off + 22, true);
    } else if (id === 'data') {
      dataOffset = off + 8;
      dataSize = Math.min(sz, bytes.byteLength - dataOffset);
      break;
    }
    off += 8 + sz + (sz % 2);
  }

  if (dataOffset < 0 || channels < 1 || sampleRate < 1000) {
    throw new Error('Missing valid fmt or data chunk in WAV.');
  }
  const bytesPerSample = bitDepth / 8;
  const frameAlign = channels * bytesPerSample;
  if (frameAlign <= 0) throw new Error(`Unsupported bit depth: ${bitDepth}`);
  const numFrames = Math.floor(dataSize / frameAlign);
  const left = new Float32Array(numFrames);
  const right = new Float32Array(numFrames);

  const readSample = (pos: number): number => {
    if (audioFormat === 3 && bitDepth === 32) return view.getFloat32(pos, true);
    if (audioFormat === 1 && bitDepth === 16) return view.getInt16(pos, true) / 32768;
    if (audioFormat === 1 && bitDepth === 24) {
      const b0 = bytes[pos];
      const b1 = bytes[pos + 1];
      const b2 = bytes[pos + 2];
      let v = b0 | (b1 << 8) | (b2 << 16);
      if (v & 0x800000) v -= 0x1000000;
      return v / 8388608;
    }
    throw new Error(`Unsupported WAV format=${audioFormat}, bitDepth=${bitDepth}`);
  };

  for (let i = 0; i < numFrames; i++) {
    const base = dataOffset + i * frameAlign;
    const l = readSample(base);
    const r = channels >= 2 ? readSample(base + bytesPerSample) : l;
    left[i] = l;
    right[i] = r;
  }

  return {
    sampleRate,
    channels,
    bitDepth,
    audioFormat,
    buffer: { left, right, sampleRate },
  };
}

/**
 * Loads an optional folder of real reference stems strictly without fuzzy filename guessing.
 * - Never fabricates missing stems.
 * - Rejects mismatched sample rates.
 * - Detects MUSDB18 4-stem layout and explicitly flags that 4 stems !== 6 TrackSpec target stems.
 */
export function loadRealReferenceFolder(dirPath: string): LoadedReferenceDataset {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return {
      status: 'skipped',
      directory: dirPath,
      sampleRate: null,
      referenceStems: {},
      missingStems: [...TARGET_STEM_IDS],
      issues: ['No real reference stem directory configured or path does not exist (clean skip).'],
    };
  }

  const entries = fs.readdirSync(dirPath);
  const lowerMap = new Map<string, string>();
  for (const name of entries) lowerMap.set(name.toLowerCase(), name);

  // Detect MUSDB18 4-stem folder explicitly (DO NOT rename 4 stems into 6!)
  const hasMusdb4 = MUSDB18_BASE_FILENAMES.every((f) => lowerMap.has(f));
  const hasExtraTrackSpec =
    lowerMap.has('kick.wav') || lowerMap.has('synths.wav') || lowerMap.has('ambience.wav') || lowerMap.has('fx.wav');
  if (hasMusdb4 && !hasExtraTrackSpec) {
    return {
      status: 'loaded-musdb18-4stem-incompatible',
      directory: dirPath,
      sampleRate: null,
      referenceStems: {},
      missingStems: ['kick', 'synths', 'ambience'],
      issues: [
        'MUSDB18 4-stem layout detected (vocals, drums, bass, other). Incompatible as 6-stem TrackSpec ground truth without renaming/faking.',
      ],
      musdb18CompatibilityNote:
        'MUSDB18 contains only 4 stems (vocals, drums, bass, other). It cannot directly evaluate Kick vs Drums or Synths vs FX without separate reference tracks.',
    };
  }

  const issues: string[] = [];
  const missingStems: string[] = [];
  const loaded: Partial<Record<SeparatedStemId, ParsedWavInfo>> = {};
  let refSr: number | null = null;
  let minLen = Infinity;
  let maxLen = 0;

  for (const stemId of TARGET_STEM_IDS) {
    const candidates = STRICT_SIX_STEM_FILENAMES[stemId];
    const matchName = candidates.map((c) => lowerMap.get(c)).find(Boolean);
    if (!matchName) {
      missingStems.push(stemId);
      continue;
    }
    const raw = fs.readFileSync(path.join(dirPath, matchName));
    const parsed = parseWavFileBuffer(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    if (refSr === null) {
      refSr = parsed.sampleRate;
    } else if (parsed.sampleRate !== refSr) {
      issues.push(`Sample rate mismatch on ${matchName}: ${parsed.sampleRate} Hz vs ${refSr} Hz.`);
    }
    minLen = Math.min(minLen, parsed.buffer.left.length);
    maxLen = Math.max(maxLen, parsed.buffer.left.length);
    loaded[stemId] = parsed;
  }

  if (missingStems.length > 0) {
    issues.push(`Missing exact reference stem WAV(s): ${missingStems.join(', ')}.`);
  }
  if (Object.keys(loaded).length > 1 && maxLen - minLen > 0) {
    issues.push(`Length mismatch across reference WAVs: min=${minLen} frames, max=${maxLen} frames.`);
  }

  const hasFatal = issues.some((m) => m.includes('Sample rate mismatch')) || Object.keys(loaded).length === 0;
  const referenceStems: Partial<Record<SeparatedStemId, StereoAudioBufferData>> = {};
  if (!hasFatal) {
    for (const [id, info] of Object.entries(loaded) as Array<[SeparatedStemId, ParsedWavInfo]>) {
      referenceStems[id] = {
        left: info.buffer.left.subarray(0, minLen),
        right: info.buffer.right.subarray(0, minLen),
        sampleRate: info.sampleRate,
      };
    }
  }

  return {
    status: hasFatal || missingStems.length > 0 ? 'invalid' : 'loaded-6stem',
    directory: dirPath,
    sampleRate: refSr,
    referenceStems,
    missingStems,
    issues,
  };
}

// ============================================================================
// Benchmark Suite Tests
// ============================================================================

test('Phase 3 Benchmark: 6 standardized scenarios (Legacy DSP vs Refined DSP + full 6x6 matrices)', () => {
  const sr = 48000;
  const n = sr * 4;
  const z = () => emptyStereo(n, sr);

  const scenarios: Array<{
    name: string;
    refs: Record<SeparatedStemId, StereoAudioBufferData>;
    active: SeparatedStemId[];
  }> = [
    {
      name: '1. Kick vs Rumble',
      refs: { kick: makeKick(n, sr), bass: makeRumble(n, sr), drums: z(), vocals: z(), synths: z(), ambience: z() },
      active: ['kick', 'bass'],
    },
    {
      name: '2. Kick vs Synth',
      refs: { kick: makeKick(n, sr), bass: z(), drums: z(), vocals: z(), synths: makeSynthLead(n, sr, 110), ambience: z() },
      active: ['kick', 'synths'],
    },
    {
      name: '3. Bass vs Percussion',
      refs: { kick: z(), bass: makeRumble(n, sr), drums: makeLowPercussion(n, sr), vocals: z(), synths: z(), ambience: z() },
      active: ['bass', 'drums'],
    },
    {
      name: '4. Vocal vs Synth',
      refs: { kick: z(), bass: z(), drums: z(), vocals: makeVocal(n, sr, 0.28, false), synths: makeSynthLead(n, sr, 523.25, 0.24), ambience: z() },
      active: ['vocals', 'synths'],
    },
    {
      name: '5. FX vs Drums',
      refs: { kick: z(), bass: z(), drums: makeOpenHats(n, sr), vocals: z(), synths: z(), ambience: makeFxRiser(n, sr) },
      active: ['ambience', 'drums'],
    },
    {
      name: '6. Atmosphere vs All Others',
      refs: {
        kick: makeKick(n, sr, 155, 0.45),
        bass: makeRumble(n, sr, 155, 0.22),
        drums: makeOpenHats(n, sr, 155, 0.18),
        vocals: makeVocal(n, sr, 0.2, false),
        synths: makeSynthLead(n, sr, 880, 0.16),
        ambience: makeLongReverbAtmosphere(n, sr, 0.20),
      },
      active: [...TARGET_STEM_IDS],
    },
  ];

  for (const sc of scenarios) {
    // Snapshot reference checksums to prove fixtures are NEVER modified
    const beforeChecksums = Object.fromEntries(
      TARGET_STEM_IDS.map((id) => [id, checksumStereo(sc.refs[id])])
    );

    const mix = sumStereo(TARGET_STEM_IDS.map((id) => sc.refs[id]), sr);
    const mixCopyLegacy = cloneStereo(mix);
    const mixCopyRefined = cloneStereo(mix);

    // Run both engines on IDENTICAL inputs, sample rate, gain, start offset
    const legacy = separateAudioBuffer(mixCopyLegacy.left, mixCopyLegacy.right, sr, { preset: 'hard-techno' });
    const refined = separateAudioRefinedDsp(mixCopyRefined.left, mixCopyRefined.right, sr, { preset: 'hard-techno' });

    for (const id of TARGET_STEM_IDS) {
      assert.equal(checksumStereo(sc.refs[id]), beforeChecksums[id], `Reference stem ${id} was mutated!`);
    }

    const legMap = stemsToMap(legacy.stems, sr);
    const refMap = stemsToMap(refined.stems, sr);
    const legRecon = computeReconstructionMetrics(mix, TARGET_STEM_IDS.map((id) => legMap[id]));
    const refRecon = computeReconstructionMetrics(
      mix,
      TARGET_STEM_IDS.map((id) => refMap[id]),
      { left: refined.residual.left, right: refined.residual.right, sampleRate: sr }
    );

    assert.ok(legRecon.residualWithoutRDb < -80, `${sc.name}: Legacy reconstruction failed`);
    assert.ok(refRecon.residualWithRDb !== null && refRecon.residualWithRDb < -100, `${sc.name}: Refined(+R) reconstruction failed`);

    const legMatrix = computeLeakageMatrix6x6FromReferences(legMap, sc.refs);
    const refMatrix = computeLeakageMatrix6x6FromReferences(refMap, sc.refs);

    console.log(`\n=== ${sc.name} ===`);
    console.log(
      `  LEGACY : ReconNoR=${legRecon.residualWithoutRDb}dB | Time=${legacy.metrics.processingTimeMs}ms`
    );
    console.log(
      `  REFINED: ReconNoR=${refRecon.residualWithoutRDb}dB | ReconWithR=${refRecon.residualWithRDb}dB | ` +
        `Residual=${refined.residual.energyShareVsOriginalPct}% (low=${refined.diagnostics.lowUnassignedEnergyPct}% midHi=${refined.diagnostics.midHighAmbiguousEnergyPct}%) | ` +
        `Time=${refined.diagnostics.processingTimeMs}ms | EstPeakRAM=${(refined.diagnostics.estimatedPeakWorkingBytes / (1024 * 1024)).toFixed(1)}MB`
    );

    for (const id of sc.active) {
      const interferers = TARGET_STEM_IDS.filter((k) => k !== id && sc.active.includes(k)).map((k) => sc.refs[k]);
      const lEv = evaluateStemIsolation(id, sc.refs[id], legMap[id], interferers);
      const rEv = evaluateStemIsolation(id, sc.refs[id], refMap[id], interferers);
      const lCap = captureRatioPct(sc.refs[id], legMap[id]);
      const rCap = captureRatioPct(sc.refs[id], refMap[id]);
      const rRes = residualShareForRefPct(sc.refs[id], { left: refined.residual.left, right: refined.residual.right, sampleRate: sr });
      console.log(
        `  ${id.padEnd(8)} LEG  SI-SDR=${fmtDb(lEv.siSdrDb)} SDR=${fmtDb(lEv.sdrDb)} SIR=${fmtDb(lEv.sirDb)} SAR=${fmtDb(lEv.sarDb)} Leak=${fmtDb(lEv.leakageRatioDb)} Cap=${String(lCap).padStart(5)}% CorrE=${String(lEv.stereoCorrelationError ?? 'n/a').padStart(5)} Trans=${lEv.transientPreservation.valid ? `${lEv.transientPreservation.medianAttackDeltaDb}d` : 'n/a'}`
      );
      console.log(
        `  ${id.padEnd(8)} REF  SI-SDR=${fmtDb(rEv.siSdrDb)} SDR=${fmtDb(rEv.sdrDb)} SIR=${fmtDb(rEv.sirDb)} SAR=${fmtDb(rEv.sarDb)} Leak=${fmtDb(rEv.leakageRatioDb)} Cap=${String(rCap).padStart(5)}% Res=${String(rRes).padStart(4)}% CorrE=${String(rEv.stereoCorrelationError ?? 'n/a').padStart(5)} Trans=${rEv.transientPreservation.valid ? `${rEv.transientPreservation.medianAttackDeltaDb}d` : 'n/a'}`
      );
    }

    printMatrix6x6(`${sc.name} LEGACY`, legMatrix);
    printMatrix6x6(`${sc.name} REFINED`, refMatrix);
  }
});

test('Phase 3 Benchmark: real MP3 reference-free proxy diagnosis (See_Me_Coming_cec6bc1e.mp3)', () => {
  const mp3Path = path.resolve(process.cwd(), 'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3');
  if (!fs.existsSync(mp3Path)) return;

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

  const orig = { left: L, right: R, sampleRate: 48000 };
  const leg = separateAudioBuffer(L, R, 48000, { preset: 'hard-techno' });
  const ref = separateAudioRefinedDsp(L, R, 48000, { preset: 'hard-techno' });

  const legMap = stemsToMap(leg.stems, 48000);
  const refMap = stemsToMap(ref.stems, 48000);

  // Strictly reference-free proxy matrices ONLY (NO SI-SDR/SDR/SIR/SAR without ground truth!)
  const legProxy = computeLeakageProxyMatrix6x6(legMap);
  const refProxy = computeLeakageProxyMatrix6x6(refMap);
  assert.equal(legProxy.mode, 'proxy-envelope');
  assert.equal(refProxy.mode, 'proxy-envelope');

  console.log('\n=== Real MP3 30s Drop [PROXY / REFERENCE-FREE — NO GROUND TRUTH] ===');
  console.log(`  LEGACY : ReconNoR=${leg.metrics.reconstructionResidualDb}dB | Time=${leg.metrics.processingTimeMs}ms | StereoCorrOrig=${computeStereoCorrelation(orig)}`);
  console.log(`  REFINED: ReconNoR=${ref.reconstruction.residualWithoutRDb}dB | ReconWithR=${ref.reconstruction.residualWithRDb}dB | Residual=${ref.residual.energyShareVsOriginalPct}% (low=${ref.diagnostics.lowUnassignedEnergyPct}% midHi=${ref.diagnostics.midHighAmbiguousEnergyPct}%) | Time=${ref.diagnostics.processingTimeMs}ms | EstPeakRAM=${(ref.diagnostics.estimatedPeakWorkingBytes / (1024 * 1024)).toFixed(1)}MB`);
  printMatrix6x6('REAL MP3 LEGACY [PROXY]', legProxy);
  printMatrix6x6('REAL MP3 REFINED [PROXY]', refProxy);
});

test('Phase 3 Benchmark: edge cases (silence, collinear sources, overlap, mono/stereo, wide vocals, short transients, long tails)', () => {
  const sr = 48000;
  const n = sr * 2;

  // 1. Silence must NEVER count as passed isolation
  const silent = emptyStereo(n, sr);
  const silentRes = separateAudioRefinedDsp(silent.left, silent.right, sr);
  assert.equal(isBufferSilent(silent), true);
  const silentEval = evaluateStemIsolation('kick', silent, { left: silentRes.stems[0].left, right: silentRes.stems[0].right, sampleRate: sr }, []);
  assert.equal(silentEval.valid, false);

  // 2. Nearly identical / collinear sources
  const toneA = makeSynthLead(n, sr, 440, 0.25);
  const toneB = makeSynthLead(n, sr, 440.01, 0.25);
  const lagIdent = findBestLagSamples(toneA, toneB, 128);
  assert.ok(lagIdent.peakCorrelation > 0.9, 'Nearly identical sources must show high correlation');

  // 3. Mono input (chR = undefined) & Stereo input
  const monoKick = makeKick(n, sr);
  const monoRes = separateAudioRefinedDsp(monoKick.left, undefined, sr);
  assert.equal(monoRes.metrics.channels, 1);
  assert.equal(monoRes.reconstruction.isLosslessWithResidual, true);

  // 4. Wide stereo vocals vs wide stereo pad
  const wideVoc = makeVocal(n, sr, 0.25, true);
  const widePad = makeSynthLead(n, sr, 880, 0.2);
  const wideMix = sumStereo([wideVoc, widePad], sr);
  const wideRes = separateAudioRefinedDsp(wideMix.left, wideMix.right, sr);
  assert.equal(wideRes.reconstruction.isLosslessWithResidual, true);
  const wvEval = evaluateStemIsolation('vocals', wideVoc, { left: wideRes.stems[3].left, right: wideRes.stems[3].right, sampleRate: sr }, [widePad]);
  assert.equal(wvEval.valid, true);

  // 5. Very short 3 ms transient
  const shortTr = emptyStereo(n, sr);
  for (const pos of [4800, 24000, 48000, 72000]) {
    for (let i = 0; i < Math.round(sr * 0.003); i++) {
      shortTr.left[pos + i] = Math.exp(-i / 30) * 0.7;
      shortTr.right[pos + i] = Math.exp(-i / 30) * 0.7;
    }
  }
  const stRes = separateAudioRefinedDsp(shortTr.left, shortTr.right, sr);
  assert.equal(stRes.reconstruction.isLosslessWithResidual, true);

  // 6. Long decaying reverb tail (> 1 s)
  const tail = emptyStereo(n, sr);
  const rng = makeRng(112233);
  for (let i = 0; i < n; i++) {
    const env = Math.exp(-(i / sr) * 1.4);
    tail.left[i] = env * rng() * 0.3;
    tail.right[i] = env * rng() * 0.3;
  }
  const tailRes = separateAudioRefinedDsp(tail.left, tail.right, sr);
  assert.equal(tailRes.reconstruction.isLosslessWithResidual, true);
});

test('Phase 3 Benchmark: real reference WAV folder loader & MUSDB18 compatibility checks', () => {
  // 1. Optional env folder skips cleanly if absent
  const envDir = process.env.TRACKSPEC_REF_STEMS_DIR ?? '';
  if (!envDir) {
    const skipped = loadRealReferenceFolder('');
    assert.equal(skipped.status, 'skipped');
  } else {
    const loaded = loadRealReferenceFolder(envDir);
    console.log(`[Real Ref Loader] status=${loaded.status} issues=${loaded.issues.join(' | ')}`);
  }

  // 2. Temporary verification of WAV loader edge cases (mismatched sample rate, missing stems, MUSDB18 4-stem rejection)
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'trackspec-bench-'));
  try {
    const buf48 = encodeStereoWav(new Float32Array(2048), new Float32Array(2048), 48000, 16);
    const buf44 = encodeStereoWav(new Float32Array(2048), new Float32Array(2048), 44100, 16);

    // MUSDB18 4-stem directory must be flagged incompatible (never renamed to 6 stems!)
    const musdbDir = path.join(tmpBase, 'musdb4');
    fs.mkdirSync(musdbDir);
    for (const f of ['vocals.wav', 'drums.wav', 'bass.wav', 'other.wav']) {
      fs.writeFileSync(path.join(musdbDir, f), buf48);
    }
    const musdbCheck = loadRealReferenceFolder(musdbDir);
    assert.equal(musdbCheck.status, 'loaded-musdb18-4stem-incompatible');
    assert.ok(musdbCheck.missingStems.includes('kick'));
    assert.ok(musdbCheck.missingStems.includes('synths'));
    assert.ok(musdbCheck.missingStems.includes('ambience'));

    // Mismatched sample rates & missing stems must be flagged invalid
    const badSrDir = path.join(tmpBase, 'bad-sr');
    fs.mkdirSync(badSrDir);
    fs.writeFileSync(path.join(badSrDir, 'kick.wav'), buf48);
    fs.writeFileSync(path.join(badSrDir, 'bass.wav'), buf44);
    const badSrCheck = loadRealReferenceFolder(badSrDir);
    assert.equal(badSrCheck.status, 'invalid');
    assert.ok(badSrCheck.issues.some((i) => i.includes('Sample rate mismatch')));
    assert.ok(badSrCheck.missingStems.length === 4);

    // Valid 6-stem directory loads cleanly (length-matched)
    const okDir = path.join(tmpBase, 'ok6');
    fs.mkdirSync(okDir);
    for (const f of ['kick.wav', 'bass.wav', 'drums.wav', 'vocals.wav', 'synths.wav', 'ambience.wav']) {
      fs.writeFileSync(path.join(okDir, f), buf48);
    }
    const okCheck = loadRealReferenceFolder(okDir);
    assert.equal(okCheck.status, 'loaded-6stem');
    assert.equal(okCheck.sampleRate, 48000);
    assert.equal(okCheck.missingStems.length, 0);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
