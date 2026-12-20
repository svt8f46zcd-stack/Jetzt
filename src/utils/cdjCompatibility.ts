import type { TimelineSection } from '../types/analysis';

export type CdjModelId = 'cdj-3000' | 'cdj-2000nxs2' | 'cdj-2000nxs';

export interface CdjHardwareProfile {
  id: CdjModelId;
  label: string;
  shortLabel: string;
  supportedExtensions: string[];
  maxSampleRateHz: number;
  maxBitDepthPcm: number;
  allowsFloatWav: boolean;
  allowsFlac: boolean;
  allowsAlac: boolean;
  notes: string;
}

export const CDJ_HARDWARE_PROFILES: Record<CdjModelId, CdjHardwareProfile> = {
  'cdj-3000': {
    id: 'cdj-3000',
    label: 'Pioneer CDJ-3000',
    shortLabel: 'CDJ-3000',
    supportedExtensions: ['.wav', '.aiff', '.aif', '.mp3', '.aac', '.m4a', '.flac'],
    maxSampleRateHz: 96000,
    maxBitDepthPcm: 24,
    allowsFloatWav: false,
    allowsFlac: true,
    allowsAlac: true,
    notes: 'Supports WAV/AIFF/FLAC/ALAC up to 24-bit / 96 kHz, MP3, AAC. 32-bit float WAV is NOT supported.',
  },
  'cdj-2000nxs2': {
    id: 'cdj-2000nxs2',
    label: 'CDJ-2000NXS2 / XDJ-1000MK2 / XDJ-RX3',
    shortLabel: 'NXS2 / XDJ',
    supportedExtensions: ['.wav', '.aiff', '.aif', '.mp3', '.aac', '.m4a', '.flac'],
    maxSampleRateHz: 96000,
    maxBitDepthPcm: 24,
    allowsFloatWav: false,
    allowsFlac: true,
    allowsAlac: true,
    notes: 'Supports WAV/AIFF/FLAC/ALAC up to 24-bit / 96 kHz, MP3, AAC. 32-bit float WAV is NOT supported.',
  },
  'cdj-2000nxs': {
    id: 'cdj-2000nxs',
    label: 'CDJ-2000NXS / CDJ-900NXS (Legacy)',
    shortLabel: 'NXS (Legacy)',
    supportedExtensions: ['.wav', '.aiff', '.aif', '.mp3', '.aac', '.m4a'],
    maxSampleRateHz: 48000,
    maxBitDepthPcm: 24,
    allowsFloatWav: false,
    allowsFlac: false,
    allowsAlac: false,
    notes: 'No FLAC/ALAC and max 48 kHz / 24-bit PCM WAV/AIFF. Convert FLAC or 96 kHz files for guaranteed playback.',
  },
};

export interface ParsedAudioHeader {
  format: 'WAV' | 'AIFF' | 'FLAC' | 'MP3' | 'M4A/AAC' | 'UNKNOWN';
  codecLabel: string;
  sampleRateHz: number | null;
  channels: number | null;
  bitDepth: number | null;
  bitrateKbps: number | null;
  isFloatPcm: boolean;
  isExtensibleWav: boolean;
}

export type CompatibilitySeverity = 'ok' | 'warning' | 'error';

export interface CompatibilityCheckIssue {
  severity: CompatibilitySeverity;
  code: string;
  message: string;
}

export interface CdjCompatibilityResult {
  status: 'compatible' | 'warning' | 'incompatible';
  issues: CompatibilityCheckIssue[];
}

export interface CdjCuePoint {
  name: string;
  timeSec: number;
  category: TimelineSection['category'];
  hotCueIndex: number; // 0=A, 1=B, 2=C...
  colorRgb: [number, number, number];
}

export interface UsbTrackEntry {
  id: string;
  fileName: string;
  relativePath: string;
  extension: string;
  sizeBytes: number;
  header: ParsedAudioHeader;
  compatibility: CdjCompatibilityResult;
  // Populated after running full DSP analysis on the track
  analyzed: boolean;
  durationSec: number | null;
  bpm: number | null;
  bpmConfidence: number | null;
  downbeatOffsetSec: number | null;
  keyLabel: string | null;
  camelotKey: string | null;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  stereoCorrelation: number | null;
  cues: CdjCuePoint[];
}

const CAMELOT_MINOR: Record<string, string> = {
  'G#': '1A', 'Ab': '1A',
  'D#': '2A', 'Eb': '2A',
  'A#': '3A', 'Bb': '3A',
  'F': '4A',
  'C': '5A',
  'G': '6A',
  'D': '7A',
  'A': '8A',
  'E': '9A',
  'B': '10A',
  'F#': '11A', 'Gb': '11A',
  'C#': '12A', 'Db': '12A',
};

const CAMELOT_MAJOR: Record<string, string> = {
  'B': '1B',
  'F#': '2B', 'Gb': '2B',
  'C#': '3B', 'Db': '3B',
  'G#': '4B', 'Ab': '4B',
  'D#': '5B', 'Eb': '5B',
  'A#': '6B', 'Bb': '6B',
  'F': '7B',
  'C': '8B',
  'G': '9B',
  'D': '10B',
  'A': '11B',
  'E': '12B',
};

export function toCamelotKey(root: string, scale: string): string | null {
  const cleanRoot = root.trim();
  const isMinor = scale.toLowerCase().includes('min');
  const map = isMinor ? CAMELOT_MINOR : CAMELOT_MAJOR;
  return map[cleanRoot] ?? null;
}

function readAscii(view: DataView, offset: number, len: number): string {
  let s = '';
  const max = Math.min(view.byteLength, offset + len);
  for (let i = offset; i < max; i++) {
    s += String.fromCharCode(view.getUint8(i));
  }
  return s;
}

/** Parses 80-bit IEEE 754 extended float (used for AIFF sample rate). */
function readIeee80Extended(view: DataView, offset: number): number {
  if (offset + 10 > view.byteLength) return 0;
  const exp = ((view.getUint8(offset) & 0x7f) << 8) | view.getUint8(offset + 1);
  const hiMant = view.getUint32(offset + 2, false);
  const loMant = view.getUint32(offset + 6, false);
  if (exp === 0x7fff) return 0; // NaN / Infinity
  if (exp === 0 && hiMant === 0 && loMant === 0) return 0;
  const exponent = exp - 16383;
  const f = hiMant * Math.pow(2, exponent - 31) + loMant * Math.pow(2, exponent - 63);
  if (!Number.isFinite(f) || f <= 0 || f > 384000) return 0;
  return Math.round(f);
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SR_V1 = [44100, 48000, 32000, 0];
const MP3_SR_V2 = [22050, 24000, 16000, 0];
const MP3_SR_V25 = [11025, 12000, 8000, 0];

/** Returns the byte offset right after an ID3v2 header (including optional footer), or null if none. */
export function readId3v2EndOffset(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 10) return null;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null; // "ID3"
  const flags = bytes[5];
  const size =
    ((bytes[6] & 0x7f) << 21) |
    ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) |
    (bytes[9] & 0x7f);
  const footer = (flags & 0x10) !== 0 ? 10 : 0;
  return 10 + size + footer;
}

/**
 * Parses an MPEG Layer III frame header starting from the beginning of `bytes`.
 * Used both by inspectAudioHeaderBytes and when jumping past oversized ID3v2 album art.
 */
export function parseMp3FrameHeader(bytes: Uint8Array, startOff = 0): ParsedAudioHeader | null {
  const scanLimit = Math.min(bytes.byteLength - 4, startOff + 32768);
  for (let i = Math.max(0, startOff); i < scanLimit; i++) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
      const verBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      const brIdx = (b2 >> 4) & 0x0f;
      const srIdx = (b2 >> 2) & 0x03;
      const chMode = (b3 >> 6) & 0x03;
      if (verBits === 1 || layerBits !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) {
        continue;
      }
      const bitrateKbps =
        verBits === 3 ? MP3_BITRATES_V1_L3[brIdx] : MP3_BITRATES_V2_L3[brIdx];
      const sampleRateHz =
        verBits === 3 ? MP3_SR_V1[srIdx] : verBits === 2 ? MP3_SR_V2[srIdx] : MP3_SR_V25[srIdx];
      const channels = chMode === 3 ? 1 : 2;
      return {
        format: 'MP3',
        codecLabel: `MP3 ${bitrateKbps} kbps`,
        sampleRateHz,
        channels,
        bitDepth: null,
        bitrateKbps,
        isFloatPcm: false,
        isExtensibleWav: false,
      };
    }
  }
  return null;
}

/**
 * Fast zero-decode binary header inspector for WAV, AIFF, FLAC, MP3, and M4A/AAC.
 * Reads only the initial header bytes (~64 KB max) so scanning large USB sticks is near-instant.
 */
export function inspectAudioHeaderBytes(bytes: Uint8Array, fileName: string): ParsedAudioHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ext = fileName.slice(Math.max(0, fileName.lastIndexOf('.'))).toLowerCase();

  // WAV (RIFF / WAVE)
  if (bytes.byteLength >= 44 && readAscii(view, 0, 4) === 'RIFF' && readAscii(view, 8, 4) === 'WAVE') {
    let off = 12;
    while (off + 8 <= view.byteLength) {
      const chunkId = readAscii(view, off, 4);
      const chunkSize = view.getUint32(off + 4, true);
      if (chunkId === 'fmt ' && off + 24 <= view.byteLength) {
        const audioFormat = view.getUint16(off + 8, true);
        const channels = view.getUint16(off + 10, true);
        const sampleRateHz = view.getUint32(off + 12, true);
        const byteRate = view.getUint32(off + 16, true);
        const bitDepth = view.getUint16(off + 22, true);
        let isFloat = audioFormat === 3;
        const isExt = audioFormat === 65534;
        if (isExt && chunkSize >= 40 && off + 34 <= view.byteLength) {
          const subFormat = view.getUint16(off + 32, true);
          if (subFormat === 3) isFloat = true;
        }
        return {
          format: 'WAV',
          codecLabel: isFloat ? `WAV ${bitDepth}-bit Float` : `WAV ${bitDepth}-bit PCM`,
          sampleRateHz,
          channels,
          bitDepth,
          bitrateKbps: byteRate > 0 ? Math.round((byteRate * 8) / 1000) : null,
          isFloatPcm: isFloat,
          isExtensibleWav: isExt,
        };
      }
      off += 8 + chunkSize + (chunkSize % 2);
      if (chunkSize === 0) break;
    }
  }

  // AIFF / AIFC (FORM)
  if (bytes.byteLength >= 30 && readAscii(view, 0, 4) === 'FORM') {
    const formType = readAscii(view, 8, 4);
    if (formType === 'AIFF' || formType === 'AIFC') {
      let off = 12;
      while (off + 8 <= view.byteLength) {
        const chunkId = readAscii(view, off, 4);
        const chunkSize = view.getUint32(off + 4, false);
        if (chunkId === 'COMM' && off + 26 <= view.byteLength) {
          const channels = view.getUint16(off + 8, false);
          const bitDepth = view.getUint16(off + 14, false);
          const sampleRateHz = readIeee80Extended(view, off + 16);
          const compType =
            formType === 'AIFC' && off + 30 <= view.byteLength ? readAscii(view, off + 26, 4) : '';
          const isFloat = compType === 'fl32' || compType === 'FL32' || compType === 'fl64' || compType === 'FL64';
          const bitrateKbps =
            sampleRateHz && channels && bitDepth
              ? Math.round((sampleRateHz * channels * bitDepth) / 1000)
              : null;
          return {
            format: 'AIFF',
            codecLabel: isFloat ? `${formType} ${bitDepth}-bit Float` : `${formType} ${bitDepth}-bit`,
            sampleRateHz: sampleRateHz || null,
            channels,
            bitDepth,
            bitrateKbps,
            isFloatPcm: isFloat,
            isExtensibleWav: false,
          };
        }
        off += 8 + chunkSize + (chunkSize % 2);
        if (chunkSize === 0) break;
      }
    }
  }

  // FLAC (fLaC STREAMINFO)
  if (bytes.byteLength >= 42 && readAscii(view, 0, 4) === 'fLaC') {
    const sr =
      (view.getUint8(18) << 12) |
      (view.getUint8(19) << 4) |
      ((view.getUint8(20) & 0xf0) >> 4);
    const channels = ((view.getUint8(20) & 0x0e) >> 1) + 1;
    const bitDepth =
      (((view.getUint8(20) & 0x01) << 4) | ((view.getUint8(21) & 0xf0) >> 4)) + 1;
    return {
      format: 'FLAC',
      codecLabel: `FLAC ${bitDepth}-bit`,
      sampleRateHz: sr || null,
      channels,
      bitDepth,
      bitrateKbps: null,
      isFloatPcm: false,
      isExtensibleWav: false,
    };
  }

  // M4A / AAC (MP4 box)
  if (bytes.byteLength >= 12 && readAscii(view, 4, 4) === 'ftyp') {
    const brand = readAscii(view, 8, 4).trim();
    return {
      format: 'M4A/AAC',
      codecLabel: brand === 'M4A' ? 'M4A (AAC/ALAC)' : `MP4 Audio (${brand})`,
      sampleRateHz: null,
      channels: null,
      bitDepth: null,
      bitrateKbps: null,
      isFloatPcm: false,
      isExtensibleWav: false,
    };
  }

  // MP3 (skip ID3v2 tag if present, find MPEG frame sync)
  if (ext === '.mp3' || (bytes.byteLength >= 4 && readAscii(view, 0, 3) === 'ID3')) {
    const id3End = readId3v2EndOffset(bytes);
    const startOff = id3End ?? 0;
    const parsed = parseMp3FrameHeader(bytes, startOff);
    if (parsed) return parsed;
    return {
      format: 'MP3',
      codecLabel: 'MP3',
      sampleRateHz: null,
      channels: null,
      bitDepth: null,
      bitrateKbps: null,
      isFloatPcm: false,
      isExtensibleWav: false,
    };
  }

  return {
    format: 'UNKNOWN',
    codecLabel: ext ? ext.toUpperCase().replace('.', '') : 'Unknown',
    sampleRateHz: null,
    channels: null,
    bitDepth: null,
    bitrateKbps: null,
    isFloatPcm: false,
    isExtensibleWav: false,
  };
}

/**
 * Evaluates a track against official Pioneer CDJ/XDJ compatibility rules.
 */
export function evaluateCdjCompatibility(
  fileName: string,
  relativePath: string,
  sizeBytes: number,
  header: ParsedAudioHeader,
  modelId: CdjModelId
): CdjCompatibilityResult {
  const profile = CDJ_HARDWARE_PROFILES[modelId];
  const ext = fileName.slice(Math.max(0, fileName.lastIndexOf('.'))).toLowerCase();
  const issues: CompatibilityCheckIssue[] = [];

  if (!profile.supportedExtensions.includes(ext)) {
    issues.push({
      severity: 'error',
      code: 'unsupported-format',
      message: `${ext || 'Format'} is not supported on ${profile.shortLabel}.`,
    });
  }

  if (header.format === 'FLAC' && !profile.allowsFlac) {
    issues.push({
      severity: 'error',
      code: 'flac-unsupported',
      message: `FLAC is not playable on ${profile.shortLabel}. Convert to WAV/AIFF (16/24-bit, 44.1/48 kHz).`,
    });
  }

  if ((header.format === 'M4A/AAC' || ext === '.m4a') && !profile.allowsAlac) {
    issues.push({
      severity: 'warning',
      code: 'alac-possible-unsupported',
      message: `.m4a may contain Apple Lossless (ALAC), which is not playable on ${profile.shortLabel}. Convert to WAV/AIFF (16/24-bit) or verify AAC encoding.`,
    });
  }

  if (
    header.isFloatPcm ||
    ((header.format === 'WAV' || header.format === 'AIFF') &&
      header.bitDepth !== null &&
      header.bitDepth > 24)
  ) {
    issues.push({
      severity: 'error',
      code: 'bit-depth-unsupported',
      message: `${header.codecLabel} is NOT supported on Pioneer CDJs. Re-export as 16-bit or 24-bit PCM.`,
    });
  }

  if (header.sampleRateHz !== null) {
    if (header.sampleRateHz > profile.maxSampleRateHz) {
      issues.push({
        severity: 'error',
        code: 'sample-rate-unsupported',
        message: `${(header.sampleRateHz / 1000).toFixed(1)} kHz exceeds ${profile.shortLabel} limit (${profile.maxSampleRateHz / 1000} kHz).`,
      });
    } else if (header.sampleRateHz !== 44100 && header.sampleRateHz !== 48000) {
      issues.push({
        severity: 'warning',
        code: 'sample-rate-nonstandard',
        message: `${(header.sampleRateHz / 1000).toFixed(1)} kHz works on ${profile.shortLabel}, but 44.1/48 kHz is safest across all club rigs.`,
      });
    }
  }

  if (header.channels !== null && header.channels > 2) {
    issues.push({
      severity: 'error',
      code: 'multichannel-unsupported',
      message: `${header.channels}-channel audio is not supported on CDJs (stereo or mono only).`,
    });
  }

  if (header.format === 'MP3' && header.bitrateKbps !== null && header.bitrateKbps < 192) {
    issues.push({
      severity: 'warning',
      code: 'low-bitrate',
      message: `Low MP3 bitrate (${header.bitrateKbps} kbps). 320 kbps CBR or lossless WAV/AIFF recommended for club PA systems.`,
    });
  }

  if (header.isExtensibleWav) {
    issues.push({
      severity: 'warning',
      code: 'wav-extensible',
      message: 'WAVE_FORMAT_EXTENSIBLE header detected — some older CDJs prefer standard PCM WAV/AIFF headers.',
    });
  }

  // FAT32 single-file limit (4 GiB - 1)
  if (sizeBytes >= 4 * 1024 * 1024 * 1024 - 1) {
    issues.push({
      severity: 'error',
      code: 'fat32-size',
      message: 'File exceeds the 4 GB FAT32 USB drive limit.',
    });
  }

  if (relativePath.length > 220) {
    issues.push({
      severity: 'warning',
      code: 'path-length',
      message: 'File path is longer than 220 characters; shorten folder/file names for older CDJs.',
    });
  }

  const hasError = issues.some((i) => i.severity === 'error');
  const hasWarning = issues.some((i) => i.severity === 'warning');
  return {
    status: hasError ? 'incompatible' : hasWarning ? 'warning' : 'compatible',
    issues,
  };
}

/** Builds Pioneer-style hot/memory cues directly from detected arrangement sections. */
export function buildCuesFromTimeline(timeline: TimelineSection[]): CdjCuePoint[] {
  const cues: CdjCuePoint[] = [];
  const active = timeline.filter((s) => s.startBar > 0);
  const colorByCat: Record<TimelineSection['category'], [number, number, number]> = {
    Intro: [40, 226, 20],
    Break: [48, 90, 255],
    'Build-up': [255, 165, 0],
    Drop: [230, 40, 40],
    Outro: [160, 160, 160],
  };

  for (let i = 0; i < Math.min(8, active.length); i++) {
    const sec = active[i];
    cues.push({
      name: sec.name,
      timeSec: Number(Math.max(0, sec.startSec).toFixed(3)),
      category: sec.category,
      hotCueIndex: i,
      colorRgb: colorByCat[sec.category] ?? [245, 158, 11],
    });
  }
  return cues;
}

/** Strict XML text/attribute escaping preventing broken XML or injection from filenames. */
export function escapeXml(val: string): string {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeRekordboxLocation(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://localhost/${encoded}`;
}

function rekordboxKindForFormat(format: ParsedAudioHeader['format']): string {
  switch (format) {
    case 'WAV': return 'WAV File';
    case 'AIFF': return 'AIFF File';
    case 'FLAC': return 'FLAC File';
    case 'M4A/AAC': return 'M4A File';
    case 'MP3':
    default:
      return 'MP3 File';
  }
}

/**
 * Generates an official Pioneer rekordbox XML collection (`rekordbox_collection.xml`)
 * importable via rekordbox -> Preferences -> Advanced -> rekordbox xml -> Import Playlist.
 * Includes BPM, exact downbeat beatgrid (<TEMPO>), Camelot/Musical Key, Hot Cues, and Memory Cues.
 */
export function generateRekordboxXml(
  tracks: UsbTrackEntry[],
  playlistName = 'TrackSpec CDJ Prep'
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<DJ_PLAYLISTS Version="1.0.0">',
    '  <PRODUCT Name="TrackSpec Studio" Version="2.0.0" Company="TrackSpec"/>',
    `  <COLLECTION Entries="${tracks.length}">`,
  ];

  tracks.forEach((tr, idx) => {
    const trackId = idx + 1;
    const baseName = tr.fileName.replace(/\.[^.]+$/, '');
    const parts = baseName.split(' - ');
    const artist = parts.length >= 2 ? parts[0].trim() : '';
    const title = parts.length >= 2 ? parts.slice(1).join(' - ').trim() : baseName.trim();
    const totalTime =
      tr.durationSec !== null && Number.isFinite(tr.durationSec) && tr.durationSec >= 0
        ? Math.round(tr.durationSec)
        : 0;
    const srAttr =
      tr.header.sampleRateHz !== null &&
      Number.isFinite(tr.header.sampleRateHz) &&
      tr.header.sampleRateHz > 0
        ? ` SampleRate="${Math.round(tr.header.sampleRateHz)}"`
        : '';
    const br =
      tr.header.bitrateKbps !== null && Number.isFinite(tr.header.bitrateKbps) && tr.header.bitrateKbps >= 0
        ? Math.round(tr.header.bitrateKbps)
        : 0;
    const safeBpm = tr.bpm !== null && Number.isFinite(tr.bpm) && tr.bpm > 0 ? tr.bpm : null;
    const bpm = safeBpm !== null ? safeBpm.toFixed(2) : '0.00';
    const tonality = tr.camelotKey || tr.keyLabel || '';
    const inizio =
      tr.downbeatOffsetSec !== null && Number.isFinite(tr.downbeatOffsetSec) && tr.downbeatOffsetSec >= 0
        ? tr.downbeatOffsetSec.toFixed(3)
        : '0.000';
    const comments = [
      tr.integratedLufs !== null ? `LUFS ${tr.integratedLufs.toFixed(1)}` : null,
      tr.truePeakDbtp !== null ? `TP ${tr.truePeakDbtp.toFixed(1)}dBTP` : null,
      `CDJ:${tr.compatibility.status}`,
    ]
      .filter(Boolean)
      .join(' | ');

    lines.push(
      `    <TRACK TrackID="${trackId}" Name="${escapeXml(title)}" Artist="${escapeXml(artist)}" Kind="${escapeXml(
        rekordboxKindForFormat(tr.header.format)
      )}" Size="${tr.sizeBytes}" TotalTime="${totalTime}" BitRate="${br}"${srAttr} AverageBpm="${bpm}" Tonality="${escapeXml(
        tonality
      )}" Comments="${escapeXml(comments)}" Location="${escapeXml(
        encodeRekordboxLocation(tr.relativePath)
      )}">`
    );
    if (safeBpm !== null) {
      lines.push(`      <TEMPO Inizio="${inizio}" Bpm="${bpm}" Metro="4/4" Battito="1"/>`);
    }
    for (const cue of tr.cues) {
      const [r, g, b] = cue.colorRgb;
      // Memory cue (Num="-1") + Hot Cue (Num="0..7") for immediate CDJ-3000 / NXS2 usability
      lines.push(
        `      <POSITION_MARK Name="${escapeXml(cue.name)}" Type="0" Start="${cue.timeSec.toFixed(3)}" Num="${cue.hotCueIndex}" Red="${r}" Green="${g}" Blue="${b}"/>`
      );
      lines.push(
        `      <POSITION_MARK Name="${escapeXml(cue.name)}" Type="0" Start="${cue.timeSec.toFixed(3)}" Num="-1"/>`
      );
    }
    lines.push('    </TRACK>');
  });

  lines.push('  </COLLECTION>');
  lines.push('  <PLAYLISTS>');
  lines.push('    <NODE Type="0" Name="ROOT" Count="1">');
  lines.push(
    `      <NODE Name="${escapeXml(playlistName)}" Type="1" KeyType="0" Entries="${tracks.length}">`
  );
  tracks.forEach((_tr, idx) => {
    lines.push(`        <TRACK Key="${idx + 1}"/>`);
  });
  lines.push('      </NODE>');
  lines.push('    </NODE>');
  lines.push('  </PLAYLISTS>');
  lines.push('</DJ_PLAYLISTS>');

  return lines.join('\n');
}

export function generateM3u8Playlist(tracks: UsbTrackEntry[]): string {
  const lines = ['#EXTM3U'];
  for (const tr of tracks) {
    const dur = tr.durationSec !== null ? Math.round(tr.durationSec) : -1;
    const title = tr.fileName.replace(/\.[^.]+$/, '');
    lines.push(`#EXTINF:${dur},${title}`);
    lines.push(tr.relativePath.replace(/\\/g, '/'));
  }
  return lines.join('\n');
}

export function generateCdjReportCsv(tracks: UsbTrackEntry[]): string {
  const csvEsc = (v: unknown) => {
    const s = String(v ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = [
    'File',
    'Path',
    'Format',
    'SampleRateHz',
    'BitDepth',
    'BitrateKbps',
    'CDJStatus',
    'BPM',
    'Key',
    'Camelot',
    'LUFS',
    'TruePeak_dBTP',
    'DurationSec',
    'Issues',
  ];
  const rows = tracks.map((t) => [
    t.fileName,
    t.relativePath,
    t.header.codecLabel,
    t.header.sampleRateHz ?? '',
    t.header.bitDepth ?? '',
    t.header.bitrateKbps ?? '',
    t.compatibility.status,
    t.bpm !== null ? t.bpm.toFixed(2) : '',
    t.keyLabel ?? '',
    t.camelotKey ?? '',
    t.integratedLufs !== null ? t.integratedLufs.toFixed(1) : '',
    t.truePeakDbtp !== null ? t.truePeakDbtp.toFixed(2) : '',
    t.durationSec !== null ? t.durationSec.toFixed(2) : '',
    t.compatibility.issues.map((i) => i.message).join(' | '),
  ]);
  return [header, ...rows].map((r) => r.map(csvEsc).join(',')).join('\n');
}
