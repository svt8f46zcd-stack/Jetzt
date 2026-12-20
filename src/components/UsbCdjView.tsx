import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Disc3,
  Download,
  ExternalLink,
  FileAudio,
  FileSpreadsheet,
  FolderOpen,
  HardDrive,
  Loader2,
  Play,
  Trash2,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { TrackConfig } from '../types/analysis';
import { inspectUploadedAudioFile } from '../utils/audioInspector';
import { detectArrangementSections } from '../utils/arrangementDetector';
import {
  buildCuesFromTimeline,
  CDJ_HARDWARE_PROFILES,
  evaluateCdjCompatibility,
  generateCdjReportCsv,
  generateM3u8Playlist,
  generateRekordboxXml,
  inspectAudioHeaderBytes,
  parseMp3FrameHeader,
  readId3v2EndOffset,
  toCamelotKey,
  type CdjCuePoint,
  type CdjModelId,
  type UsbTrackEntry,
} from '../utils/cdjCompatibility';
import { convertAudioFileToCdjWav, type CdjWavBitDepth } from '../utils/cdjConverter';
import type { CdjWaveformData, CdjWaveformPhrase } from '../utils/cdjWaveform';
import { CdjDeckPanel } from './CdjDeckPanel';

interface UsbCdjViewProps {
  baseConfig: TrackConfig;
  onLoadTrackIntoStudio: (config: TrackConfig) => void;
  onOpenTrackInStemSplit?: (file: File) => void;
}

const ALL_AUDIO_EXT_RE = /\.(wav|aiff|aif|aifc|mp3|flac|m4a|aac|ogg|opus|wma)$/i;
const SKIP_DIRS = new Set([
  'System Volume Information',
  '$RECYCLE.BIN',
  '.Spotlight-V100',
  '.Trashes',
  '.fseventsd',
  '__MACOSX',
]);

interface ScannedUsbItem {
  entry: UsbTrackEntry;
  file: File;
  waveform?: CdjWaveformData;
  phrases?: CdjWaveformPhrase[];
  convertedBlob?: Blob;
  convertedFrom?: string;
}

interface DirectoryHandleLike {
  name: string;
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
    createWritable(): Promise<{
      write(data: string | Uint8Array): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}

interface CollectResult {
  files: Array<{ file: File; relativePath: string }>;
  hasPioneerFolder: boolean;
  skippedCount: number;
}

function detectIsEmbeddedIframe(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec < 0) return '—';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Compact rekordbox-style 3-band mini-waveform rendered inline for every library row. */
const MiniWaveformCanvas: React.FC<{
  waveform?: CdjWaveformData;
  cues: CdjCuePoint[];
}> = ({ waveform, cues }) => {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const w = 136;
    const h = 26;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0D0F13';
    ctx.fillRect(0, 0, w, h);

    if (!waveform || waveform.bins === 0) {
      ctx.fillStyle = 'rgba(156, 163, 178, 0.2)';
      ctx.fillRect(0, h / 2, w, 1);
      return;
    }

    const baseY = h - 2;
    for (let px = 0; px < w; px++) {
      const bin = Math.min(waveform.bins - 1, Math.floor((px / w) * waveform.bins));
      const hLow = waveform.low[bin] * (h - 5);
      const hMid = waveform.mid[bin] * (h - 8);
      const hHigh = waveform.high[bin] * (h - 11);

      ctx.fillStyle = 'rgba(37, 99, 235, 0.9)';
      ctx.fillRect(px, baseY - hLow, 1, hLow);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
      ctx.fillRect(px, baseY - hMid, 1, hMid);
      ctx.fillStyle = 'rgba(243, 244, 246, 0.8)';
      ctx.fillRect(px, baseY - hHigh, 1, hHigh);
    }

    if (waveform.durationSec > 0) {
      for (const c of cues) {
        const x = (c.timeSec / waveform.durationSec) * w;
        ctx.fillStyle = `rgb(${c.colorRgb[0]}, ${c.colorRgb[1]}, ${c.colorRgb[2]})`;
        ctx.fillRect(x, 0, 1.5, h);
      }
    }
  }, [waveform, cues]);

  return (
    <canvas
      ref={ref}
      className="w-[136px] h-[26px] rounded border border-[#262A33] block"
    />
  );
};

async function collectFilesFromDirectoryHandle(
  dir: DirectoryHandleLike,
  prefix = ''
): Promise<CollectResult> {
  const files: Array<{ file: File; relativePath: string }> = [];
  let hasPioneerFolder = false;
  let skippedCount = 0;

  try {
    for await (const [name, handle] of dir.entries()) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') {
        if (name.toUpperCase() === 'PIONEER') {
          hasPioneerFolder = true;
          continue;
        }
        const sub = await collectFilesFromDirectoryHandle(
          handle as unknown as DirectoryHandleLike,
          relPath
        );
        files.push(...sub.files);
        if (sub.hasPioneerFolder) hasPioneerFolder = true;
        skippedCount += sub.skippedCount;
      } else if (handle.kind === 'file' && ALL_AUDIO_EXT_RE.test(name)) {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          files.push({ file, relativePath: relPath });
        } catch {
          skippedCount++;
        }
      }
    }
  } catch {
    skippedCount++;
  }

  return { files, hasPioneerFolder, skippedCount };
}

interface WebKitEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (success: (f: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebKitEntryLike[]) => void,
      error?: (err: unknown) => void
    ) => void;
  };
}

async function readAllDirectoryEntries(entry: WebKitEntryLike): Promise<WebKitEntryLike[]> {
  if (!entry.createReader) return [];
  const reader = entry.createReader();
  const all: WebKitEntryLike[] = [];
  while (true) {
    const batch = await new Promise<WebKitEntryLike[]>((resolve) => {
      try {
        reader.readEntries(resolve, () => resolve([]));
      } catch {
        resolve([]);
      }
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function collectFilesFromDroppedEntry(
  entry: WebKitEntryLike,
  prefix = ''
): Promise<CollectResult> {
  const files: Array<{ file: File; relativePath: string }> = [];
  let hasPioneerFolder = false;
  let skippedCount = 0;

  if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) {
    return { files, hasPioneerFolder, skippedCount };
  }

  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

  if (entry.isDirectory) {
    if (entry.name.toUpperCase() === 'PIONEER') {
      return { files: [], hasPioneerFolder: true, skippedCount: 0 };
    }
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      const sub = await collectFilesFromDroppedEntry(child, relPath);
      files.push(...sub.files);
      if (sub.hasPioneerFolder) hasPioneerFolder = true;
      skippedCount += sub.skippedCount;
    }
  } else if (entry.isFile && ALL_AUDIO_EXT_RE.test(entry.name) && entry.file) {
    try {
      const file = await new Promise<File>((resolve, reject) => {
        entry.file!(resolve, reject);
      });
      files.push({ file, relativePath: relPath });
    } catch {
      skippedCount++;
    }
  }

  return { files, hasPioneerFolder, skippedCount };
}

async function readAudioHeaderWithId3Hop(file: File) {
  const headLen = Math.min(file.size, 65536);
  const headBuf = await file.slice(0, headLen).arrayBuffer();
  const headBytes = new Uint8Array(headBuf);
  let header = inspectAudioHeaderBytes(headBytes, file.name);

  if (header.format === 'MP3' && header.sampleRateHz === null) {
    const id3End = readId3v2EndOffset(headBytes);
    if (id3End !== null && id3End >= headLen && id3End < file.size) {
      const frameEnd = Math.min(file.size, id3End + 32768);
      const frameBuf = await file.slice(id3End, frameEnd).arrayBuffer();
      const parsed = parseMp3FrameHeader(new Uint8Array(frameBuf), 0);
      if (parsed) header = parsed;
    }
  }

  return header;
}

function downloadBlobFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function downloadTextFile(content: string, filename: string, mimeType: string) {
  downloadBlobFile(new Blob([content], { type: mimeType }), filename);
}

const CUSTOM_CUE_COLORS: Array<[number, number, number]> = [
  [40, 226, 20],
  [230, 40, 40],
  [255, 165, 0],
  [48, 90, 255],
  [180, 60, 255],
  [20, 200, 220],
  [245, 210, 40],
  [240, 80, 170],
];

export const UsbCdjView: React.FC<UsbCdjViewProps> = ({
  baseConfig,
  onLoadTrackIntoStudio,
  onOpenTrackInStemSplit,
}) => {
  const folderInputId = useId();
  const filesInputId = useId();
  const dirHandleRef = useRef<DirectoryHandleLike | null>(null);
  const cancelBatchRef = useRef(false);

  const isEmbedded = useMemo(() => detectIsEmbeddedIframe(), []);
  const canUseDirectUsbPicker = useMemo(() => {
    if (typeof window === 'undefined' || isEmbedded) return false;
    return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
  }, [isEmbedded]);

  const [targetModel, setTargetModel] = useState<CdjModelId>('cdj-3000');
  const [targetBitDepth, setTargetBitDepth] = useState<CdjWavBitDepth>(24);
  const [driveLabel, setDriveLabel] = useState<string | null>(null);
  const [hasPioneerFolder, setHasPioneerFolder] = useState(false);
  const [hasWriteAccess, setHasWriteAccess] = useState(false);
  const [items, setItems] = useState<ScannedUsbItem[]>([]);
  const [activeDeckId, setActiveDeckId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const [analyzingId, setAnalyzingId] = useState<string | null>(null);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [isBatchAnalyzing, setIsBatchAnalyzing] = useState(false);
  const [isBatchConverting, setIsBatchConverting] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'compatible' | 'warning' | 'incompatible'>('all');

  useEffect(() => {
    return () => {
      cancelBatchRef.current = true;
    };
  }, []);

  const reevaluatedItems = useMemo(() => {
    return items.map((item) => ({
      ...item,
      entry: {
        ...item.entry,
        compatibility: evaluateCdjCompatibility(
          item.entry.fileName,
          item.entry.relativePath,
          item.entry.sizeBytes,
          item.entry.header,
          targetModel
        ),
      },
    }));
  }, [items, targetModel]);

  const activeDeckItem = useMemo(() => {
    if (reevaluatedItems.length === 0) return null;
    return reevaluatedItems.find((it) => it.entry.id === activeDeckId) ?? reevaluatedItems[0];
  }, [reevaluatedItems, activeDeckId]);

  const counts = useMemo(() => {
    let compatible = 0;
    let warning = 0;
    let incompatible = 0;
    let analyzed = 0;
    for (const it of reevaluatedItems) {
      if (it.entry.compatibility.status === 'compatible') compatible++;
      else if (it.entry.compatibility.status === 'warning') warning++;
      else incompatible++;
      if (it.entry.analyzed) analyzed++;
    }
    return {
      total: reevaluatedItems.length,
      compatible,
      warning,
      incompatible,
      needFix: warning + incompatible,
      analyzed,
    };
  }, [reevaluatedItems]);

  const filteredItems = useMemo(() => {
    if (filter === 'all') return reevaluatedItems;
    return reevaluatedItems.filter((it) => it.entry.compatibility.status === filter);
  }, [reevaluatedItems, filter]);

  const analyzeItemDirect = async (target: ScannedUsbItem, clearBanner = false): Promise<string | null> => {
    setAnalyzingId(target.entry.id);
    if (clearBanner) setError(null);
    try {
      const inspected = await inspectUploadedAudioFile(target.file, {
        buildWaveform: true,
        waveformBins: 'auto-hires',
        snapGrid: true,
      });
      const bpm = inspected.estimatedBpm ?? inspected.tempoAnalysis.primaryBpm;
      const preRoll = inspected.tempoAnalysis.downbeatOffsetSec;
      const timeline = detectArrangementSections(
        inspected.audioInfo.featureFrames ?? [],
        bpm,
        preRoll,
        '4/4',
        inspected.audioInfo.durationSec
      );
      const cues = buildCuesFromTimeline(timeline);
      const phrases: CdjWaveformPhrase[] = timeline.map((s) => ({
        name: s.name,
        category: s.category,
        startSec: s.startSec,
        endSec: s.endSec,
        startBar: s.startBar,
        lengthBars: s.lengthBars,
      }));
      const keyLabel = `${inspected.keyEstimate.root} ${inspected.keyEstimate.scale}`;
      const camelotKey = toCamelotKey(inspected.keyEstimate.root, inspected.keyEstimate.scale);

      setItems((prev) =>
        prev.map((it) =>
          it.entry.id !== target.entry.id
            ? it
            : {
                ...it,
                waveform: inspected.waveform,
                phrases,
                entry: {
                  ...it.entry,
                  analyzed: true,
                  durationSec: inspected.audioInfo.durationSec,
                  bpm,
                  bpmConfidence: inspected.tempoAnalysis.confidence,
                  downbeatOffsetSec: preRoll,
                  keyLabel,
                  camelotKey,
                  integratedLufs: inspected.audioInfo.integratedLufs ?? null,
                  truePeakDbtp: inspected.audioInfo.truePeakDbtp ?? null,
                  samplePeakDbfs: inspected.audioInfo.samplePeakDbfs ?? null,
                  stereoCorrelation: inspected.audioInfo.stereoCorrelation ?? null,
                  cues,
                },
              }
        )
      );
      return null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unsupported codec or corrupt file';
      const msg = `${target.entry.fileName} (${reason})`;
      if (clearBanner) setError(`Could not decode ${msg}`);
      return msg;
    } finally {
      setAnalyzingId(null);
    }
  };

  const runBatchAnalysis = async (targets: ScannedUsbItem[], labelForSummary: string) => {
    if (targets.length === 0) return;
    cancelBatchRef.current = false;
    setIsBatchAnalyzing(true);
    setBatchProgress({ done: 0, total: targets.length });

    const failures: string[] = [];
    let processed = 0;

    for (let i = 0; i < targets.length; i++) {
      if (cancelBatchRef.current) break;
      const failMsg = await analyzeItemDirect(targets[i], false);
      if (failMsg) failures.push(failMsg);
      processed++;
      setBatchProgress({ done: processed, total: targets.length });
    }

    setIsBatchAnalyzing(false);
    setBatchProgress(null);

    const okCount = processed - failures.length;
    if (cancelBatchRef.current) {
      setStatusMessage(`Stopped analysis after ${okCount}/${targets.length} tracks from "${labelForSummary}".`);
    } else {
      setStatusMessage(
        `Analyzed ${okCount}/${targets.length} track${targets.length === 1 ? '' : 's'} from "${labelForSummary}" — waveforms, beatgrids, Camelot keys, LUFS & Hot Cues ready.`
      );
    }
    if (failures.length > 0) {
      setError(
        `Could not decode ${failures.length} track${failures.length === 1 ? '' : 's'}: ${failures.slice(0, 3).join(' · ')}${failures.length > 3 ? ` (+${failures.length - 3} more)` : ''}`
      );
    }
  };

  const scanFileList = async (
    rawFiles: Array<{ file: File; relativePath: string }>,
    label: string,
    pioneerDetected: boolean,
    skippedOnTraverse = 0
  ) => {
    cancelBatchRef.current = true;
    setIsScanning(true);
    setScanProgress({ done: 0, total: rawFiles.length });
    setError(null);
    setStatusMessage(null);
    let skippedOnRead = skippedOnTraverse;
    const scanned: ScannedUsbItem[] = [];

    try {
      for (let i = 0; i < rawFiles.length; i++) {
        const { file, relativePath } = rawFiles[i];
        try {
          const header = await readAudioHeaderWithId3Hop(file);
          const compatibility = evaluateCdjCompatibility(
            file.name,
            relativePath,
            file.size,
            header,
            targetModel
          );
          const ext = file.name.slice(Math.max(0, file.name.lastIndexOf('.'))).toLowerCase();
          scanned.push({
            file,
            entry: {
              id: `usb-${Date.now()}-${i}-${file.name}`,
              fileName: file.name,
              relativePath,
              extension: ext,
              sizeBytes: file.size,
              header,
              compatibility,
              analyzed: false,
              durationSec: null,
              bpm: null,
              bpmConfidence: null,
              downbeatOffsetSec: null,
              keyLabel: null,
              camelotKey: null,
              integratedLufs: null,
              truePeakDbtp: null,
              samplePeakDbfs: null,
              stereoCorrelation: null,
              cues: [],
            },
          });
        } catch {
          skippedOnRead++;
        }

        if (i % 10 === 9 || i === rawFiles.length - 1) {
          setScanProgress({ done: i + 1, total: rawFiles.length });
        }
      }

      scanned.sort((a, b) => a.entry.relativePath.localeCompare(b.entry.relativePath));
      setItems(scanned);
      setActiveDeckId(scanned[0]?.entry.id ?? null);
      setDriveLabel(label);
      setHasPioneerFolder(pioneerDetected);
      setFilter('all');

      if (scanned.length === 0) {
        setStatusMessage(
          `No audio files (WAV, AIFF, FLAC, MP3, M4A, AAC, OGG, WMA) found in "${label}".`
        );
      } else {
        const skipNote = skippedOnRead > 0 ? ` (${skippedOnRead} unreadable skipped)` : '';
        const pioneerNote = pioneerDetected ? ' · PIONEER folder detected' : '';
        setStatusMessage(
          `Loaded ${scanned.length} track${scanned.length === 1 ? '' : 's'} from "${label}"${pioneerNote}${skipNote}. Building waveforms & beatgrids…`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read audio files from the folder.');
    } finally {
      setIsScanning(false);
      setScanProgress(null);
    }

    if (scanned.length > 0) {
      await runBatchAnalysis(scanned, label);
    }
  };

  const handleDirectUsbConnect = async () => {
    setError(null);
    const win = window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<DirectoryHandleLike>;
    };
    if (typeof win.showDirectoryPicker !== 'function') {
      setError('Direct USB write mode is not supported in this browser. Use "Select USB Folder" or "Select Files".');
      return;
    }

    let handle: DirectoryHandleLike | null = null;
    let writable = false;
    try {
      handle = await win.showDirectoryPicker({ mode: 'readwrite' });
      writable = true;
    } catch (err: unknown) {
      const name = typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
      if (name === 'AbortError') return;
      try {
        handle = await win.showDirectoryPicker({ mode: 'read' });
        writable = false;
      } catch (err2: unknown) {
        const name2 =
          typeof err2 === 'object' && err2 !== null && 'name' in err2 ? String((err2 as { name: unknown }).name) : '';
        if (name2 === 'AbortError') return;
        const msg = err2 instanceof Error ? err2.message : 'Browser blocked direct folder picker.';
        setError(`${msg} Use "Select USB Folder", "Select Files", or drag & drop below.`);
        return;
      }
    }

    dirHandleRef.current = writable ? handle : null;
    setHasWriteAccess(writable);
    setIsScanning(true);
    const { files, hasPioneerFolder: foundPioneer, skippedCount } = await collectFilesFromDirectoryHandle(handle);
    await scanFileList(files, handle.name, foundPioneer, skippedCount);
  };

  const handleFolderInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (fileList.length === 0) return;

    dirHandleRef.current = null;
    setHasWriteAccess(false);

    const pioneerDetected = fileList.some((f) => {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      return /(^|\/)PIONEER(\/|$)/i.test(rel);
    });

    const audioFiles = fileList
      .filter((f) => {
        const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
        if (/(^|\/)PIONEER\//i.test(rel)) return false;
        if (rel.split('/').some((seg) => seg.startsWith('.') || SKIP_DIRS.has(seg))) return false;
        return ALL_AUDIO_EXT_RE.test(f.name);
      })
      .map((f) => ({
        file: f,
        relativePath: (
          (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
        ).replace(/\\/g, '/'),
      }));

    const firstRel = (fileList[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const rootName = firstRel.includes('/') ? firstRel.split('/')[0] : 'Selected Folder';
    await scanFileList(audioFiles, rootName, pioneerDetected);
  };

  const handleFilesInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (fileList.length === 0) return;

    dirHandleRef.current = null;
    setHasWriteAccess(false);

    const audioFiles = fileList
      .filter((f) => ALL_AUDIO_EXT_RE.test(f.name) || f.type.startsWith('audio/'))
      .map((f) => ({
        file: f,
        relativePath: f.name,
      }));

    await scanFileList(
      audioFiles,
      audioFiles.length === 1 ? audioFiles[0].file.name : `${audioFiles.length} Selected Files`,
      false
    );
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    dirHandleRef.current = null;
    setHasWriteAccess(false);

    const dtItems = Array.from(e.dataTransfer.items ?? []);
    const entries: WebKitEntryLike[] = [];
    for (const item of dtItems) {
      const getEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => WebKitEntryLike | null })
        .webkitGetAsEntry;
      if (typeof getEntry === 'function') {
        const entry = getEntry.call(item);
        if (entry) entries.push(entry);
      }
    }

    if (entries.length > 0) {
      setIsScanning(true);
      const files: Array<{ file: File; relativePath: string }> = [];
      let foundPioneer = false;
      let skipped = 0;

      for (const entry of entries) {
        const res = await collectFilesFromDroppedEntry(entry);
        files.push(...res.files);
        if (res.hasPioneerFolder) foundPioneer = true;
        skipped += res.skippedCount;
      }

      const label = entries.length === 1 ? entries[0].name : `Dropped (${entries.length} items)`;
      await scanFileList(files, label, foundPioneer, skipped);
      return;
    }

    const droppedFiles = Array.from(e.dataTransfer.files ?? [])
      .filter((f) => ALL_AUDIO_EXT_RE.test(f.name) || f.type.startsWith('audio/'))
      .map((f) => ({ file: f, relativePath: f.name }));

    await scanFileList(droppedFiles, 'Dropped Files', false);
  };

  const handleSetHotCue = (trackId: string, slotIndex: number, timeSec: number) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.entry.id !== trackId) return it;
        const filtered = it.entry.cues.filter((c) => c.hotCueIndex !== slotIndex);
        const newCue: CdjCuePoint = {
          name: `Cue ${String.fromCharCode(65 + slotIndex)}`,
          timeSec: Number(Math.max(0, timeSec).toFixed(3)),
          category: 'Drop',
          hotCueIndex: slotIndex,
          colorRgb: CUSTOM_CUE_COLORS[slotIndex % CUSTOM_CUE_COLORS.length],
        };
        const updated = [...filtered, newCue].sort((a, b) => a.hotCueIndex - b.hotCueIndex);
        return { ...it, entry: { ...it.entry, cues: updated } };
      })
    );
  };

  const handleUpdateBeatgrid = (trackId: string, bpm: number, downbeatOffsetSec: number) => {
    setItems((prev) =>
      prev.map((it) =>
        it.entry.id !== trackId
          ? it
          : {
              ...it,
              entry: {
                ...it.entry,
                bpm: Number(bpm.toFixed(2)),
                downbeatOffsetSec: Number(downbeatOffsetSec.toFixed(4)),
              },
            }
      )
    );
  };

  const convertItemToCdjWav = async (
    target: ScannedUsbItem,
    autoSave = true
  ): Promise<string | null> => {
    setConvertingId(target.entry.id);
    try {
      const converted = await convertAudioFileToCdjWav(target.file, {
        bitDepth: targetBitDepth,
      });
      const verifiedHeader = inspectAudioHeaderBytes(converted.wavBytes.slice(0, 64), converted.fileName);
      const slash = target.entry.relativePath.lastIndexOf('/');
      const newRelPath =
        slash >= 0
          ? `${target.entry.relativePath.slice(0, slash)}/${converted.fileName}`
          : converted.fileName;
      const verifiedCompat = evaluateCdjCompatibility(
        converted.fileName,
        newRelPath,
        converted.wavBytes.byteLength,
        verifiedHeader,
        targetModel
      );
      const convertedFile = new File([converted.blob], converted.fileName, { type: 'audio/wav' });

      setItems((prev) =>
        prev.map((it) =>
          it.entry.id !== target.entry.id
            ? it
            : {
                ...it,
                file: convertedFile,
                convertedBlob: converted.blob,
                convertedFrom: it.convertedFrom ?? it.entry.fileName,
                entry: {
                  ...it.entry,
                  fileName: converted.fileName,
                  relativePath: newRelPath,
                  extension: '.wav',
                  sizeBytes: converted.wavBytes.byteLength,
                  header: verifiedHeader,
                  compatibility: verifiedCompat,
                  durationSec: it.entry.durationSec ?? converted.durationSec,
                },
              }
        )
      );

      if (autoSave) {
        if (dirHandleRef.current && hasWriteAccess) {
          try {
            const fh = await dirHandleRef.current.getFileHandle(converted.fileName, { create: true });
            const writable = await fh.createWritable();
            await writable.write(converted.wavBytes);
            await writable.close();
            setStatusMessage(
              `Converted & saved "${converted.fileName}" (${converted.bitDepth}-bit / ${(converted.sampleRateHz / 1000).toFixed(1)} kHz PCM WAV) directly to USB.`
            );
            return null;
          } catch {
            // fall through to download
          }
        }
        downloadBlobFile(converted.blob, converted.fileName);
        setStatusMessage(
          `Converted "${target.entry.fileName}" → "${converted.fileName}" (${converted.bitDepth}-bit / ${(converted.sampleRateHz / 1000).toFixed(1)} kHz PCM WAV — CDJ Ready).`
        );
      }
      return null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'conversion failed';
      return `${target.entry.fileName} (${reason})`;
    } finally {
      setConvertingId(null);
    }
  };

  const handleMakeAllCompatible = async () => {
    const needFix = reevaluatedItems.filter(
      (it) => it.entry.compatibility.status !== 'compatible'
    );
    if (needFix.length === 0) return;

    cancelBatchRef.current = false;
    setIsBatchConverting(true);
    setError(null);
    setBatchProgress({ done: 0, total: needFix.length });

    const failures: string[] = [];
    for (let i = 0; i < needFix.length; i++) {
      if (cancelBatchRef.current) break;
      const fail = await convertItemToCdjWav(needFix[i], true);
      if (fail) failures.push(fail);
      setBatchProgress({ done: i + 1, total: needFix.length });
    }

    setIsBatchConverting(false);
    setBatchProgress(null);

    const okCount = needFix.length - failures.length;
    setStatusMessage(
      `Converted ${okCount}/${needFix.length} track${needFix.length === 1 ? '' : 's'} to standard ${targetBitDepth}-bit PCM WAV (CDJ Ready).`
    );
    if (failures.length > 0) {
      setError(`Could not convert ${failures.length} track${failures.length === 1 ? '' : 's'}: ${failures.slice(0, 3).join(' · ')}`);
    }
  };

  const handleOpenInStudio = async (item: ScannedUsbItem) => {
    setAnalyzingId(item.entry.id);
    setError(null);
    try {
      const inspected = await inspectUploadedAudioFile(item.file);
      const bpm = inspected.estimatedBpm ?? inspected.tempoAnalysis.primaryBpm;
      const preRoll = inspected.tempoAnalysis.downbeatOffsetSec;
      const timeline = detectArrangementSections(
        inspected.audioInfo.featureFrames ?? [],
        bpm,
        preRoll,
        '4/4',
        inspected.audioInfo.durationSec
      );
      const title = item.entry.fileName.replace(/\.[^.]+$/, '');
      const nextConfig: TrackConfig = {
        ...baseConfig,
        id: `usb-${Date.now()}`,
        trackTitle: title,
        artistOrProject: driveLabel ? `USB: ${driveLabel}` : '',
        bpm,
        preRollSeconds: preRoll,
        keyRoot: inspected.keyEstimate.root,
        keyScale: inspected.keyEstimate.scale === 'Major' ? 'Major' : 'Minor',
        audioInfo: inspected.audioInfo,
        customTimeline: timeline,
        updatedAt: new Date().toISOString(),
      };
      onLoadTrackIntoStudio(nextConfig);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'decode failed';
      setError(`Could not open "${item.entry.fileName}" in TrackSpec Studio (${reason}).`);
    } finally {
      setAnalyzingId(null);
    }
  };

  const writeOrDownload = async (content: string, fileName: string, mimeType: string) => {
    if (dirHandleRef.current && hasWriteAccess) {
      try {
        const fh = await dirHandleRef.current.getFileHandle(fileName, { create: true });
        const writable = await fh.createWritable();
        await writable.write(content);
        await writable.close();
        setStatusMessage(`Saved "${fileName}" directly to USB drive "${dirHandleRef.current.name}".`);
        return;
      } catch {
        // fall through
      }
    }
    downloadTextFile(content, fileName, mimeType);
    setStatusMessage(`Downloaded "${fileName}". Copy it onto your USB drive or import into rekordbox.`);
  };

  const handleClear = () => {
    cancelBatchRef.current = true;
    dirHandleRef.current = null;
    setHasWriteAccess(false);
    setItems([]);
    setActiveDeckId(null);
    setDriveLabel(null);
    setHasPioneerFolder(false);
    setError(null);
    setStatusMessage(null);
    setFilter('all');
  };

  const entriesForExport = reevaluatedItems.map((it) => it.entry);
  const isBusyBatch = isBatchAnalyzing || isBatchConverting;

  return (
    <div
      className="space-y-5"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      <input
        id={folderInputId}
        type="file"
        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        multiple
        className="sr-only"
        onChange={(e) => void handleFolderInputChange(e)}
      />
      <input
        id={filesInputId}
        type="file"
        accept="audio/*,.wav,.aiff,.aif,.aifc,.mp3,.flac,.m4a,.aac,.ogg,.opus,.wma"
        multiple
        className="sr-only"
        onChange={(e) => void handleFilesInputChange(e)}
      />

      {/* Top Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            USB &amp; Pioneer CDJ Prep
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2] max-w-2xl">
            Pioneer CDJ-3000 &amp; rekordbox-style analysis deck: full 3-band / RGB beatgrid waveforms, Hot Cues A–H, live Low/Mid/High lanes, 1-click PCM WAV conversion, and rekordbox XML export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Target Pioneer CDJ model"
            value={targetModel}
            onChange={(e) => setTargetModel(e.target.value as CdjModelId)}
            className="h-9 rounded-md border border-[#2B2F38] bg-[#1B1D22] px-3 text-xs text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
          >
            {(Object.keys(CDJ_HARDWARE_PROFILES) as CdjModelId[]).map((id) => (
              <option key={id} value={id}>
                {CDJ_HARDWARE_PROFILES[id].label}
              </option>
            ))}
          </select>

          <label
            htmlFor={folderInputId}
            className={`h-9 px-3.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer select-none ${
              isScanning ? 'opacity-50 pointer-events-none' : ''
            }`}
          >
            {isScanning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>
                  {scanProgress ? `Scanning ${scanProgress.done}/${scanProgress.total}…` : 'Scanning…'}
                </span>
              </>
            ) : (
              <>
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Select USB Folder</span>
              </>
            )}
          </label>

          <label
            htmlFor={filesInputId}
            className={`h-9 px-3 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer select-none ${
              isScanning ? 'opacity-50 pointer-events-none' : ''
            }`}
          >
            <FileAudio className="w-3.5 h-3.5 text-amber-400" />
            <span>Select Files</span>
          </label>

          {canUseDirectUsbPicker && (
            <button
              type="button"
              disabled={isScanning}
              onClick={() => void handleDirectUsbConnect()}
              className="h-9 px-3 rounded-md border border-emerald-500/40 bg-emerald-500/10 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>Direct Write USB</span>
            </button>
          )}
        </div>
      </div>

      {/* Info strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[#9CA3B2]">
        <div className="flex items-start gap-2 max-w-3xl">
          <Disc3 className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <span>{CDJ_HARDWARE_PROFILES[targetModel].notes}</span>
            {isEmbedded && (
              <>
                {' · '}
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-amber-300 hover:text-amber-200 underline inline-flex items-center gap-1"
                >
                  <span>Open standalone tab for direct USB write</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </>
            )}
          </div>
        </div>

        {driveLabel && (
          <div className="flex items-center gap-2 text-[#D1D5DB] shrink-0">
            <HardDrive className="w-3.5 h-3.5 text-amber-400" />
            <span className="font-medium">{driveLabel}</span>
            {hasPioneerFolder && <span className="text-[#9CA3B2]">· PIONEER detected</span>}
            {hasWriteAccess && <span className="text-emerald-400">· Write ready</span>}
            <button
              type="button"
              onClick={handleClear}
              title="Clear loaded tracks"
              className="p-1 rounded text-[#6B7280] hover:text-rose-300 hover:bg-[#22252C]"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
        >
          {error}
        </div>
      )}

      {statusMessage && (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          {statusMessage}
        </div>
      )}

      {reevaluatedItems.length === 0 ? (
        <div
          className={`rounded-lg border border-dashed p-12 text-center space-y-4 transition-colors ${
            isDragging ? 'border-amber-400 bg-amber-500/10' : 'border-[#383E4A] bg-[#1B1D22]'
          }`}
        >
          <Upload className={`w-8 h-8 mx-auto ${isDragging ? 'text-amber-300' : 'text-amber-400'}`} />
          <div className="text-sm font-medium text-[#F3F4F6]">
            {isDragging ? 'Drop USB folder or tracks to open on the deck' : 'Load your USB stick or tracks into the CDJ Deck'}
          </div>
          <p className="text-xs text-[#9CA3B2] max-w-lg mx-auto">
            Select or drag &amp; drop a USB folder or audio files. Every track is immediately analyzed with full 3-band/RGB waveforms, beatgrid, phrase markers, Hot Cues A–H, Camelot key, LUFS, and Pioneer CDJ compatibility checks.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <label
              htmlFor={folderInputId}
              className="h-9 px-4 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 inline-flex items-center gap-1.5 cursor-pointer select-none"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Select USB Folder</span>
            </label>
            <label
              htmlFor={filesInputId}
              className="h-9 px-4 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1.5 cursor-pointer select-none"
            >
              <FileAudio className="w-3.5 h-3.5 text-amber-400" />
              <span>Select Audio Files</span>
            </label>
          </div>
        </div>
      ) : (
        <>
          {/* Authentic Pioneer CDJ-3000 / rekordbox Analysis Deck */}
          {activeDeckItem && (
            <CdjDeckPanel
              track={activeDeckItem}
              isAnalyzing={analyzingId === activeDeckItem.entry.id}
              isConverting={convertingId === activeDeckItem.entry.id}
              onFixWav={() => void convertItemToCdjWav(activeDeckItem, true)}
              onOpenInStudio={() => void handleOpenInStudio(activeDeckItem)}
              onOpenInStemSplit={() => {
                if (onOpenTrackInStemSplit) {
                  onOpenTrackInStemSplit(activeDeckItem.file);
                }
              }}
              onSetHotCue={(slotIdx, sec) => handleSetHotCue(activeDeckItem.entry.id, slotIdx, sec)}
              onUpdateBeatgrid={(bpm, offset) =>
                handleUpdateBeatgrid(activeDeckItem.entry.id, bpm, offset)
              }
            />
          )}

          {/* Library Filter + Batch & Export Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: `All (${counts.total})` },
                  { id: 'compatible', label: `CDJ Ready (${counts.compatible})` },
                  { id: 'warning', label: `Warnings (${counts.warning})` },
                  { id: 'incompatible', label: `Fix (${counts.incompatible})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`h-8 px-3 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                    filter === tab.id
                      ? 'bg-[#2B303A] text-[#F3F4F6] border border-amber-500/60'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6] border border-transparent'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
              <span className="ml-2 text-[11px] font-mono text-[#6B7280]">
                {counts.analyzed}/{counts.total} analyzed
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isBusyBatch ? (
                <button
                  type="button"
                  onClick={() => {
                    cancelBatchRef.current = true;
                  }}
                  className="h-8 px-3 rounded border border-rose-500/50 bg-rose-500/15 text-rose-200 text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>
                    {isBatchConverting
                      ? `Converting ${batchProgress?.done ?? 0}/${batchProgress?.total ?? 0}`
                      : `Analyzing ${batchProgress?.done ?? 0}/${batchProgress?.total ?? 0}`}
                    {' '}· Stop
                  </span>
                </button>
              ) : (
                <>
                  {counts.analyzed < counts.total && (
                    <button
                      type="button"
                      onClick={() =>
                        void runBatchAnalysis(
                          items.filter((it) => !it.entry.analyzed),
                          driveLabel || 'USB'
                        )
                      }
                      className="h-8 px-3 rounded bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 inline-flex items-center gap-1.5"
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>Analyze Remaining</span>
                    </button>
                  )}

                  {counts.needFix > 0 && (
                    <>
                      <select
                        aria-label="CDJ WAV bit depth"
                        value={targetBitDepth}
                        onChange={(e) => setTargetBitDepth(Number(e.target.value) as CdjWavBitDepth)}
                        className="h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 text-xs text-[#D1D5DB]"
                      >
                        <option value={24}>24-bit WAV</option>
                        <option value={16}>16-bit WAV</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void handleMakeAllCompatible()}
                        className="h-8 px-3 rounded bg-emerald-500 text-[#141518] text-xs font-semibold hover:bg-emerald-400 inline-flex items-center gap-1.5"
                      >
                        <Wrench className="w-3 h-3" />
                        <span>Fix All ({counts.needFix})</span>
                      </button>
                    </>
                  )}
                </>
              )}

              <button
                type="button"
                onClick={() =>
                  void writeOrDownload(
                    generateRekordboxXml(entriesForExport, driveLabel || 'TrackSpec CDJ Prep'),
                    'rekordbox_collection.xml',
                    'application/xml;charset=utf-8'
                  )
                }
                className="h-8 px-3 rounded border border-amber-500/50 bg-amber-500/10 text-amber-300 text-xs font-medium hover:bg-amber-500/20 inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Download className="w-3 h-3" />
                <span>{hasWriteAccess ? 'Write XML' : 'rekordbox XML'}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void writeOrDownload(
                    generateM3u8Playlist(entriesForExport),
                    'TrackSpec_Playlist.m3u8',
                    'audio/x-mpegurl;charset=utf-8'
                  )
                }
                className="h-8 px-2.5 rounded border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1"
              >
                <Download className="w-3 h-3" />
                <span>M3U8</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    generateCdjReportCsv(entriesForExport),
                    'cdj_compatibility_report.csv',
                    'text/csv;charset=utf-8'
                  )
                }
                className="h-8 px-2.5 rounded border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1"
              >
                <FileSpreadsheet className="w-3 h-3" />
                <span>CSV</span>
              </button>
            </div>
          </div>

          {/* rekordbox-style Track Browser with Inline Mini-Waveforms */}
          <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#2B2F38] bg-[#16181E] text-[#9CA3B2]">
                  <th className="py-2 px-3">Track</th>
                  <th className="py-2 px-2">Waveform</th>
                  <th className="py-2 px-2">CDJ</th>
                  <th className="py-2 px-2">Format</th>
                  <th className="py-2 px-2 text-right">Time</th>
                  <th className="py-2 px-2 text-right">BPM</th>
                  <th className="py-2 px-2">Key</th>
                  <th className="py-2 px-2 text-right">LUFS / TP</th>
                  <th className="py-2 px-2 text-right">Cues</th>
                  <th className="py-2 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#252932]">
                {filteredItems.map((item) => {
                  const tr = item.entry;
                  const isLoaded = activeDeckItem?.entry.id === tr.id;
                  const isBusy = analyzingId === tr.id;
                  const isConverting = convertingId === tr.id;
                  const needsFix = tr.compatibility.status !== 'compatible';

                  return (
                    <tr
                      key={tr.id}
                      onClick={() => setActiveDeckId(tr.id)}
                      className={`cursor-pointer transition-colors ${
                        isLoaded ? 'bg-amber-500/10' : 'hover:bg-[#22252C]/70'
                      }`}
                    >
                      <td className="py-2 px-3 align-middle max-w-[260px]">
                        <div className="font-medium text-[#F3F4F6] truncate">
                          {isLoaded && <span className="text-amber-400 mr-1.5">▸</span>}
                          {tr.fileName}
                        </div>
                        <div className="text-[11px] text-[#6B7280] truncate">
                          {item.convertedFrom ? `Converted from ${item.convertedFrom}` : tr.relativePath}
                        </div>
                      </td>
                      <td className="py-2 px-2 align-middle">
                        <MiniWaveformCanvas waveform={item.waveform} cues={tr.cues} />
                      </td>
                      <td className="py-2 px-2 align-middle whitespace-nowrap">
                        {tr.compatibility.status === 'compatible' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{item.convertedBlob ? 'WAV' : 'OK'}</span>
                          </span>
                        ) : tr.compatibility.status === 'warning' ? (
                          <span className="inline-flex items-center gap-1 text-amber-400 font-medium">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            <span>Warn</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-rose-400 font-medium">
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Fix</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2 align-middle font-mono text-[#D1D5DB] whitespace-nowrap">
                        <div>{tr.header.codecLabel}</div>
                        <div className="text-[10px] text-[#6B7280]">
                          {tr.header.sampleRateHz ? `${(tr.header.sampleRateHz / 1000).toFixed(1)} kHz` : '—'}
                          {tr.header.channels ? ` · ${tr.header.channels}ch` : ''}
                        </div>
                      </td>
                      <td className="py-2 px-2 align-middle text-right font-mono tabular-nums text-[#9CA3B2] whitespace-nowrap">
                        {formatDuration(tr.durationSec)}
                      </td>
                      <td className="py-2 px-2 align-middle text-right font-mono tabular-nums whitespace-nowrap">
                        {isBusy ? (
                          <Loader2 className="w-3 h-3 animate-spin text-amber-300 inline" />
                        ) : tr.bpm !== null ? (
                          <span className="text-[#F3F4F6]">{tr.bpm.toFixed(2)}</span>
                        ) : (
                          <span className="text-[#6B7280]">—</span>
                        )}
                      </td>
                      <td className="py-2 px-2 align-middle font-mono whitespace-nowrap">
                        {tr.camelotKey ? (
                          <span className="text-amber-400 font-semibold">{tr.camelotKey}</span>
                        ) : (
                          <span className="text-[#6B7280]">—</span>
                        )}
                      </td>
                      <td className="py-2 px-2 align-middle text-right font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                        {tr.integratedLufs !== null ? tr.integratedLufs.toFixed(1) : '—'}
                        {tr.truePeakDbtp !== null && (
                          <div className="text-[10px] text-[#6B7280]">
                            {tr.truePeakDbtp.toFixed(1)} TP
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 align-middle text-right font-mono text-[#9CA3B2]">
                        {tr.cues.length > 0 ? tr.cues.length : '—'}
                      </td>
                      <td
                        className="py-2 px-3 align-middle text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1.5">
                          {needsFix ? (
                            <button
                              type="button"
                              disabled={isConverting || isBusyBatch}
                              onClick={() => void convertItemToCdjWav(item, true)}
                              className="h-7 px-2 rounded bg-emerald-500 text-[#141518] text-[11px] font-semibold hover:bg-emerald-400 disabled:opacity-50 inline-flex items-center gap-1"
                            >
                              {isConverting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
                              <span>Fix WAV</span>
                            </button>
                          ) : item.convertedBlob ? (
                            <button
                              type="button"
                              onClick={() => downloadBlobFile(item.convertedBlob!, tr.fileName)}
                              className="h-7 px-2 rounded border border-emerald-500/40 bg-emerald-500/10 text-[11px] text-emerald-300 hover:bg-emerald-500/20 inline-flex items-center gap-1"
                            >
                              <Download className="w-3 h-3" />
                              <span>WAV</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={isBusy || isConverting}
                            onClick={() => void handleOpenInStudio(item)}
                            className="h-7 px-2 rounded border border-[#383E4A] bg-[#22252C] text-[11px] text-amber-300 hover:bg-[#2B303A] inline-flex items-center gap-1"
                          >
                            <span>Studio</span>
                            <ArrowUpRight className="w-3 h-3" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};
