import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Layers,
  Loader2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Wrench,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { CdjCuePoint, UsbTrackEntry } from '../utils/cdjCompatibility';
import {
  buildCdjWaveform,
  computeBeatTicksInWindow,
  snapGridToTransient,
  type CdjWaveformData,
  type CdjWaveformPhrase,
} from '../utils/cdjWaveform';

export interface CdjDeckTrack {
  entry: UsbTrackEntry;
  file: File;
  waveform?: CdjWaveformData;
  phrases?: CdjWaveformPhrase[];
  convertedBlob?: Blob;
}

interface CdjDeckPanelProps {
  track: CdjDeckTrack;
  isAnalyzing: boolean;
  isConverting: boolean;
  onFixWav: () => void;
  onOpenInStudio: () => void;
  onOpenInStemSplit: () => void;
  onSetHotCue: (slotIndex: number, timeSec: number) => void;
  onUpdateBeatgrid: (bpm: number, downbeatOffsetSec: number) => void;
}

const HOT_CUE_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const DEFAULT_CUE_COLORS: Array<[number, number, number]> = [
  [40, 226, 20],
  [230, 40, 40],
  [255, 165, 0],
  [48, 90, 255],
  [180, 60, 255],
  [20, 200, 220],
  [245, 210, 40],
  [240, 80, 170],
];

const PHRASE_COLORS: Record<CdjWaveformPhrase['category'], string> = {
  Intro: '#22C55E',
  Break: '#3B82F6',
  'Build-up': '#F59E0B',
  Drop: '#EF4444',
  Outro: '#6B7280',
};

const ZOOM_WINDOWS_SEC = [4, 8, 16, 32];

function formatDeckTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const s = safe - m * 60;
  return `${String(m).padStart(2, '0')}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

function bandColors(mode: '3band' | 'rgb') {
  if (mode === 'rgb') {
    return {
      low: 'rgba(239, 68, 68, 0.88)',     // Red low
      mid: 'rgba(34, 197, 94, 0.78)',     // Green mid
      high: 'rgba(56, 189, 248, 0.82)',   // Blue high
    };
  }
  return {
    low: 'rgba(37, 99, 235, 0.92)',       // Pioneer 3Band Blue low
    mid: 'rgba(245, 158, 11, 0.86)',      // Pioneer 3Band Amber mid
    high: 'rgba(243, 244, 246, 0.82)',    // Pioneer 3Band White high
  };
}

function setupHighDpiCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export const CdjDeckPanel: React.FC<CdjDeckPanelProps> = ({
  track,
  isAnalyzing,
  isConverting,
  onFixWav,
  onOpenInStudio,
  onOpenInStemSplit,
  onSetHotCue,
  onUpdateBeatgrid,
}) => {
  const zoomCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lowLaneRef = useRef<HTMLCanvasElement | null>(null);
  const midLaneRef = useRef<HTMLCanvasElement | null>(null);
  const highLaneRef = useRef<HTMLCanvasElement | null>(null);

  // Web Audio 3-band real-time crossover graph
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioBufferRef = useRef<AudioBuffer | null>(null);
  const loadedTrackIdRef = useRef<string | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const lowGainRef = useRef<GainNode | null>(null);
  const midGainRef = useRef<GainNode | null>(null);
  const highGainRef = useRef<GainNode | null>(null);
  const playStartCtxTimeRef = useRef(0);
  const offsetRef = useRef(0);
  const isPlayingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const cueAnchorRef = useRef(0);
  const autoSnappedTrackIdRef = useRef<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [hiResWaveform, setHiResWaveform] = useState<CdjWaveformData | null>(null);
  const [gridSnapNote, setGridSnapNote] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [waveformMode, setWaveformMode] = useState<'3band' | 'rgb'>('3band');
  const [zoomIdx, setZoomIdx] = useState(1); // 8s default window
  const [bandMute, setBandMute] = useState({ low: false, mid: false, high: false });
  const [bandSolo, setBandSolo] = useState({ low: false, mid: false, high: false });
  const [audioError, setAudioError] = useState<string | null>(null);

  const duration = hiResWaveform?.durationSec ?? track.entry.durationSec ?? track.waveform?.durationSec ?? 0;
  const zoomWindowSec = ZOOM_WINDOWS_SEC[zoomIdx];

  const computeEffectiveGains = (
    mute: { low: boolean; mid: boolean; high: boolean },
    solo: { low: boolean; mid: boolean; high: boolean }
  ) => {
    const anySolo = solo.low || solo.mid || solo.high;
    return {
      low: anySolo ? (solo.low ? 1 : 0) : mute.low ? 0 : 1,
      mid: anySolo ? (solo.mid ? 1 : 0) : mute.mid ? 0 : 1,
      high: anySolo ? (solo.high ? 1 : 0) : mute.high ? 0 : 1,
    };
  };

  useEffect(() => {
    const g = computeEffectiveGains(bandMute, bandSolo);
    const ctx = audioCtxRef.current;
    const now = ctx?.currentTime ?? 0;
    if (lowGainRef.current && ctx) lowGainRef.current.gain.setTargetAtTime(g.low, now, 0.015);
    if (midGainRef.current && ctx) midGainRef.current.gain.setTargetAtTime(g.mid, now, 0.015);
    if (highGainRef.current && ctx) highGainRef.current.gain.setTargetAtTime(g.high, now, 0.015);
  }, [bandMute, bandSolo]);

  const stopSource = (keepOffset = true) => {
    if (sourceRef.current) {
      try {
        sourceRef.current.onended = null;
        sourceRef.current.stop();
        sourceRef.current.disconnect();
      } catch {
        // already stopped
      }
      sourceRef.current = null;
    }
    if (keepOffset && isPlayingRef.current && audioCtxRef.current) {
      const elapsed = audioCtxRef.current.currentTime - playStartCtxTimeRef.current;
      offsetRef.current = Math.max(0, Math.min(duration || 99999, offsetRef.current + elapsed));
      setCurrentTime(offsetRef.current);
    }
    isPlayingRef.current = false;
    setIsPlaying(false);
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  // Reset playback state and build high-res (~10 ms/bin) waveform when switching loaded deck track
  useEffect(() => {
    stopSource(false);
    loadedTrackIdRef.current = null;
    audioBufferRef.current = null;
    setHiResWaveform(null);
    setGridSnapNote(null);
    const startCue = track.entry.downbeatOffsetSec ?? 0;
    cueAnchorRef.current = startCue;
    offsetRef.current = 0;
    setCurrentTime(0);
    setAudioError(null);
    setBandMute({ low: false, mid: false, high: false });
    setBandSolo({ low: false, mid: false, high: false });

    const prebuilt = track.waveform;
    const isAlreadyHiRes = Boolean(
      prebuilt &&
      prebuilt.durationSec > 0 &&
      prebuilt.bins >= Math.min(32768, Math.max(720, Math.round(prebuilt.durationSec * 85)))
    );
    if (isAlreadyHiRes && prebuilt) {
      setHiResWaveform(prebuilt);
      if (track.entry.analyzed) {
        autoSnappedTrackIdRef.current = track.entry.id;
      }
      return;
    }

    let cancelled = false;
    const decodeHiRes = async () => {
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const tempCtx = new AudioCtx();
        try {
          const blob = track.convertedBlob ?? track.file;
          const ab = await blob.arrayBuffer();
          if (cancelled) return;
          const decoded = await tempCtx.decodeAudioData(ab);
          if (cancelled) return;

          const chL = decoded.getChannelData(0);
          const chR = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : chL;
          // ~10 ms per bin (capped cleanly at 32768 bins) so kick transients align pixel-exact with beatgrid lines
          const targetBins = Math.max(720, Math.min(32768, Math.round(decoded.duration * 100)));
          const hiWf = buildCdjWaveform(chL, chR, decoded.sampleRate, targetBins);
          audioBufferRef.current = decoded;
          loadedTrackIdRef.current = track.entry.id;
          setHiResWaveform(hiWf);
        } finally {
          void tempCtx.close().catch(() => {});
        }
      } catch {
        // Fallback smoothly to overview track.waveform if browser cannot decode
      }
    };
    void decodeHiRes();
    return () => {
      cancelled = true;
    };
  }, [track.entry.id, track.convertedBlob]);

  // Promote hi-res waveform arriving from single-pass USB analysis without interrupting active playback
  useEffect(() => {
    const prebuilt = track.waveform;
    if (
      prebuilt &&
      prebuilt.durationSec > 0 &&
      prebuilt.bins >= Math.min(32768, Math.max(720, Math.round(prebuilt.durationSec * 85)))
    ) {
      setHiResWaveform(prebuilt);
      if (track.entry.analyzed) {
        autoSnappedTrackIdRef.current = track.entry.id;
      }
    }
  }, [track.waveform, track.entry.id, track.entry.analyzed]);

  // Automatically snap beatgrid phase onto real kick transients once analysis finishes for the loaded track
  useEffect(() => {
    if (
      !hiResWaveform ||
      !audioBufferRef.current ||
      loadedTrackIdRef.current !== track.entry.id ||
      !track.entry.analyzed ||
      !track.entry.bpm ||
      autoSnappedTrackIdRef.current === track.entry.id
    ) {
      return;
    }
    autoSnappedTrackIdRef.current = track.entry.id;
    const buf = audioBufferRef.current;
    const chL = buf.getChannelData(0);
    const chR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : chL;
    const res = snapGridToTransient(
      chL,
      chR,
      buf.sampleRate,
      track.entry.bpm,
      track.entry.downbeatOffsetSec ?? 0,
      0.06
    );
    if (Math.abs(res.shiftMs) >= 2) {
      cueAnchorRef.current = res.snappedOffsetSec;
      onUpdateBeatgrid(track.entry.bpm, res.snappedOffsetSec);
      setGridSnapNote(`Grid snapped ${res.shiftMs > 0 ? '+' : ''}${res.shiftMs} ms to kick transient`);
    }
  }, [hiResWaveform, track.entry.id, track.entry.analyzed, track.entry.bpm, track.entry.downbeatOffsetSec]);

  // Clean up AudioContext on unmount
  useEffect(() => {
    return () => {
      stopSource(false);
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, []);

  const ensureAudioBuffer = async (): Promise<{ ctx: AudioContext; buffer: AudioBuffer } | null> => {
    try {
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;

      if (loadedTrackIdRef.current !== track.entry.id || !audioBufferRef.current) {
        setIsLoadingAudio(true);
        const blob = track.convertedBlob ?? track.file;
        const ab = await blob.arrayBuffer();
        const decoded = await ctx.decodeAudioData(ab);
        audioBufferRef.current = decoded;
        loadedTrackIdRef.current = track.entry.id;
        setIsLoadingAudio(false);
      }

      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      if (ctx.state !== 'running') {
        setAudioError('Audio output was blocked by the browser. Click Play again.');
        return null;
      }
      return { ctx, buffer: audioBufferRef.current };
    } catch (err) {
      setIsLoadingAudio(false);
      setAudioError(err instanceof Error ? `Cannot play audio: ${err.message}` : 'Cannot decode track for deck playback.');
      return null;
    }
  };

  const startPlaybackFrom = async (startSec: number) => {
    setAudioError(null);
    const ready = await ensureAudioBuffer();
    if (!ready) return;

    const { ctx, buffer } = ready;
    stopSource(false);

    const clampedStart = Math.max(0, Math.min(buffer.duration - 0.01, startSec));
    const src = ctx.createBufferSource();
    src.buffer = buffer;

    // 3-band parallel crossover: Low (< 220 Hz), Mid (220 Hz - 2.5 kHz), High (> 2.5 kHz)
    const lpLow1 = ctx.createBiquadFilter();
    lpLow1.type = 'lowpass';
    lpLow1.frequency.value = 220;
    lpLow1.Q.value = 0.707;
    const lpLow2 = ctx.createBiquadFilter();
    lpLow2.type = 'lowpass';
    lpLow2.frequency.value = 220;
    lpLow2.Q.value = 0.707;

    const hpMid = ctx.createBiquadFilter();
    hpMid.type = 'highpass';
    hpMid.frequency.value = 220;
    hpMid.Q.value = 0.707;
    const lpMid = ctx.createBiquadFilter();
    lpMid.type = 'lowpass';
    lpMid.frequency.value = 2500;
    lpMid.Q.value = 0.707;

    const hpHigh1 = ctx.createBiquadFilter();
    hpHigh1.type = 'highpass';
    hpHigh1.frequency.value = 2500;
    hpHigh1.Q.value = 0.707;
    const hpHigh2 = ctx.createBiquadFilter();
    hpHigh2.type = 'highpass';
    hpHigh2.frequency.value = 2500;
    hpHigh2.Q.value = 0.707;

    const gLow = ctx.createGain();
    const gMid = ctx.createGain();
    const gHigh = ctx.createGain();
    const eff = computeEffectiveGains(bandMute, bandSolo);
    gLow.gain.value = eff.low;
    gMid.gain.value = eff.mid;
    gHigh.gain.value = eff.high;

    src.connect(lpLow1);
    lpLow1.connect(lpLow2);
    lpLow2.connect(gLow);
    gLow.connect(ctx.destination);

    src.connect(hpMid);
    hpMid.connect(lpMid);
    lpMid.connect(gMid);
    gMid.connect(ctx.destination);

    src.connect(hpHigh1);
    hpHigh1.connect(hpHigh2);
    hpHigh2.connect(gHigh);
    gHigh.connect(ctx.destination);

    lowGainRef.current = gLow;
    midGainRef.current = gMid;
    highGainRef.current = gHigh;
    sourceRef.current = src;

    playStartCtxTimeRef.current = ctx.currentTime;
    offsetRef.current = clampedStart;
    isPlayingRef.current = true;
    setIsPlaying(true);

    src.onended = () => {
      if (sourceRef.current === src) {
        stopSource(false);
        offsetRef.current = 0;
        setCurrentTime(0);
      }
    };

    src.start(0, clampedStart);

    const tick = () => {
      if (!isPlayingRef.current || !audioCtxRef.current) return;
      const nowPos = offsetRef.current + (audioCtxRef.current.currentTime - playStartCtxTimeRef.current);
      setCurrentTime(Math.min(buffer.duration, nowPos));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const togglePlay = () => {
    if (isPlayingRef.current) {
      stopSource(true);
    } else {
      void startPlaybackFrom(offsetRef.current);
    }
  };

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(duration || 0, sec));
    offsetRef.current = clamped;
    setCurrentTime(clamped);
    if (isPlayingRef.current) {
      void startPlaybackFrom(clamped);
    }
  };

  const handleCueButton = () => {
    const target = cueAnchorRef.current || 0;
    if (isPlayingRef.current) {
      stopSource(false);
      offsetRef.current = target;
      setCurrentTime(target);
    } else {
      cueAnchorRef.current = offsetRef.current;
      seekTo(offsetRef.current);
    }
  };

  const beatJumpBars = (bars: number) => {
    const bpm = track.entry.bpm ?? 128;
    const deltaSec = bars * 4 * (60 / bpm);
    seekTo(currentTime + deltaSec);
  };

  const handleAutoSnapGrid = () => {
    const buf = audioBufferRef.current;
    const bpm = track.entry.bpm;
    if (!buf || !bpm || bpm <= 0) return;
    const chL = buf.getChannelData(0);
    const chR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : chL;
    const res = snapGridToTransient(
      chL,
      chR,
      buf.sampleRate,
      bpm,
      track.entry.downbeatOffsetSec ?? 0,
      0.08
    );
    cueAnchorRef.current = res.snappedOffsetSec;
    onUpdateBeatgrid(bpm, res.snappedOffsetSec);
    setGridSnapNote(
      res.shiftMs === 0
        ? 'Grid already locked on kick transient'
        : `Snapped ${res.shiftMs > 0 ? '+' : ''}${res.shiftMs} ms to kick transient`
    );
  };

  const handleShiftGrid = (deltaSec: number) => {
    const bpm = track.entry.bpm;
    if (!bpm || bpm <= 0) return;
    const barSec = (60 / bpm) * 4;
    let next = (track.entry.downbeatOffsetSec ?? 0) + deltaSec;
    while (next < 0) next += barSec;
    next = Number(next.toFixed(4));
    cueAnchorRef.current = next;
    onUpdateBeatgrid(bpm, next);
    setGridSnapNote(`Grid offset: ${next.toFixed(3)} s`);
  };

  const handleSetDownbeatHere = () => {
    const bpm = track.entry.bpm ?? 128;
    const next = Number(Math.max(0, currentTime).toFixed(4));
    cueAnchorRef.current = next;
    onUpdateBeatgrid(bpm, next);
    setGridSnapNote(`Bar 1.1 set at ${next.toFixed(3)} s`);
  };

  const handleAdjustBpm = (nextBpm: number) => {
    const clamped = Number(Math.max(50, Math.min(240, nextBpm)).toFixed(2));
    onUpdateBeatgrid(clamped, track.entry.downbeatOffsetSec ?? 0);
    setGridSnapNote(`BPM: ${clamped.toFixed(2)}`);
  };

  // Draw all canvases whenever playhead, waveform, zoom, colors, or cues update
  useEffect(() => {
    const wf = hiResWaveform ?? track.waveform;
    const colors = bandColors(waveformMode);
    const cues = track.entry.cues;
    const phrases = track.phrases ?? [];
    const totalDur = wf?.durationSec || duration || 1;
    const halfWin = zoomWindowSec / 2;
    const winStart = currentTime - halfWin;
    const winEnd = currentTime + halfWin;

    // 1. Zoomed Scrolling CDJ-3000 Beatgrid Waveform
    if (zoomCanvasRef.current) {
      const setup = setupHighDpiCanvas(zoomCanvasRef.current);
      if (setup) {
        const { ctx, w, h } = setup;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#0D0F13';
        ctx.fillRect(0, 0, w, h);

        const cx = w / 2;
        const midY = Math.floor(h * 0.56);
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, midY + 0.5);
        ctx.lineTo(w, midY + 0.5);
        ctx.stroke();

        // Waveform columns using EXACT inverse coordinate mapping of beatgrid lines
        if (wf && wf.bins > 0 && wf.durationSec > 0) {
          const maxAmp = h * 0.36;
          const secPerPx = zoomWindowSec / w;
          for (let px = 0; px < w; px++) {
            const t0 = currentTime + (px - cx) * secPerPx;
            const t1 = t0 + secPerPx;
            if (t1 < 0 || t0 > wf.durationSec) continue;

            const b0 = Math.max(0, Math.min(wf.bins - 1, Math.floor((Math.max(0, t0) / wf.durationSec) * wf.bins)));
            const b1 = Math.max(b0, Math.min(wf.bins - 1, Math.floor((Math.min(wf.durationSec, t1) / wf.durationSec) * wf.bins)));

            // Take MAX within the pixel's time slice so sharp kick transients are NEVER skipped or smeared
            let vLow = 0;
            let vMid = 0;
            let vHigh = 0;
            for (let b = b0; b <= b1; b++) {
              if (wf.low[b] > vLow) vLow = wf.low[b];
              if (wf.mid[b] > vMid) vMid = wf.mid[b];
              if (wf.high[b] > vHigh) vHigh = wf.high[b];
            }

            const hLow = vLow * maxAmp;
            const hMid = vMid * maxAmp * 0.85;
            const hHigh = vHigh * maxAmp * 0.65;

            ctx.fillStyle = colors.low;
            ctx.fillRect(px, midY - hLow, 1, hLow * 2);

            ctx.fillStyle = colors.mid;
            ctx.fillRect(px, midY - hMid, 1, hMid * 2);

            ctx.fillStyle = colors.high;
            ctx.fillRect(px, midY - hHigh, 1, hHigh * 2);
          }
        }

        // Sub-pixel-exact Beatgrid & Bar numbers
        const ticks = computeBeatTicksInWindow(
          track.entry.bpm,
          track.entry.downbeatOffsetSec,
          winStart,
          winEnd,
          totalDur
        );
        const halfBeatSec = track.entry.bpm ? 30 / track.entry.bpm : 0;
        ctx.font = '10px "JetBrains Mono", monospace';
        for (const tk of ticks) {
          const x = Math.round(cx + ((tk.timeSec - currentTime) / zoomWindowSec) * w) + 0.5;
          if (tk.isBar) {
            const isPreRoll = tk.barNumber < 1;
            ctx.strokeStyle = isPreRoll ? 'rgba(248, 113, 113, 0.35)' : 'rgba(239, 68, 68, 0.92)';
            ctx.lineWidth = isPreRoll ? 1 : 2;
            ctx.beginPath();
            ctx.moveTo(x, 14);
            ctx.lineTo(x, h);
            ctx.stroke();

            if (!isPreRoll) {
              ctx.fillStyle = '#FCA5A5';
              ctx.fillText(String(tk.barNumber), x + 4, 11);
            }
          } else {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, 18);
            ctx.lineTo(x, h);
            ctx.stroke();
          }

          // Subtle 1/2-beat offbeat guides at maximum zoom (4s window)
          if (zoomWindowSec <= 4 && halfBeatSec > 0) {
            const xHalf = Math.round(cx + ((tk.timeSec + halfBeatSec - currentTime) / zoomWindowSec) * w) + 0.5;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(xHalf, h - 18);
            ctx.lineTo(xHalf, h);
            ctx.stroke();
          }
        }

        // Hot Cue pins
        for (const cue of cues) {
          if (cue.timeSec < winStart || cue.timeSec > winEnd) continue;
          const x = ((cue.timeSec - winStart) / zoomWindowSec) * w;
          const col = `rgb(${cue.colorRgb[0]}, ${cue.colorRgb[1]}, ${cue.colorRgb[2]})`;
          ctx.strokeStyle = col;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
          ctx.stroke();

          ctx.fillStyle = col;
          ctx.fillRect(x, 0, 15, 13);
          ctx.fillStyle = '#0D0F13';
          ctx.font = 'bold 9px "JetBrains Mono", monospace';
          ctx.fillText(HOT_CUE_LETTERS[cue.hotCueIndex] ?? '?', x + 4, 10);
        }

        // Center CDJ Playhead Needle (exact same cx coordinate as beatgrid ticks)
        const needleX = Math.round(cx) + 0.5;
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(needleX, 0);
        ctx.lineTo(needleX, h);
        ctx.stroke();
        ctx.fillStyle = '#EF4444';
        ctx.beginPath();
        ctx.moveTo(needleX - 5, 0);
        ctx.lineTo(needleX + 5, 0);
        ctx.lineTo(needleX, 7);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 2. Full-Track Overview Waveform + Arrangement Phrase Strip
    if (overviewCanvasRef.current) {
      const setup = setupHighDpiCanvas(overviewCanvasRef.current);
      if (setup) {
        const { ctx, w, h } = setup;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#0D0F13';
        ctx.fillRect(0, 0, w, h);

        const waveH = h - 18;
        const baseY = waveH - 2;

        if (wf && wf.bins > 0) {
          for (let px = 0; px < w; px++) {
            const bin = Math.min(wf.bins - 1, Math.floor((px / w) * wf.bins));
            const hLow = wf.low[bin] * (waveH - 10);
            const hMid = wf.mid[bin] * (waveH - 14);
            const hHigh = wf.high[bin] * (waveH - 20);

            ctx.fillStyle = colors.low;
            ctx.fillRect(px, baseY - hLow, 1, hLow);
            ctx.fillStyle = colors.mid;
            ctx.fillRect(px, baseY - hMid, 1, hMid);
            ctx.fillStyle = colors.high;
            ctx.fillRect(px, baseY - hHigh, 1, hHigh);
          }
        }

        // Phrase bar strip at bottom (authentic rekordbox phrase analysis bar)
        const phraseY = h - 16;
        if (phrases.length > 0 && totalDur > 0) {
          for (const ph of phrases) {
            const x0 = Math.max(0, (ph.startSec / totalDur) * w);
            const x1 = Math.min(w, (ph.endSec / totalDur) * w);
            const segW = Math.max(1, x1 - x0);
            ctx.fillStyle = PHRASE_COLORS[ph.category] ?? '#6B7280';
            ctx.fillRect(x0, phraseY, segW - 1, 14);
            if (segW > 38) {
              ctx.fillStyle = '#0D0F13';
              ctx.font = 'bold 9px sans-serif';
              ctx.fillText(ph.name, x0 + 4, phraseY + 10);
            }
          }
        } else {
          ctx.fillStyle = '#1E222A';
          ctx.fillRect(0, phraseY, w, 14);
        }

        // Hot cue flags on overview
        for (const cue of cues) {
          if (totalDur <= 0) break;
          const x = (cue.timeSec / totalDur) * w;
          const col = `rgb(${cue.colorRgb[0]}, ${cue.colorRgb[1]}, ${cue.colorRgb[2]})`;
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, waveH);
          ctx.stroke();
        }

        // Highlight current zoom window
        if (totalDur > 0) {
          const rx0 = Math.max(0, (winStart / totalDur) * w);
          const rx1 = Math.min(w, (winEnd / totalDur) * w);
          ctx.fillStyle = 'rgba(255,255,255,0.08)';
          ctx.fillRect(rx0, 0, Math.max(2, rx1 - rx0), waveH);

          const pxPlay = (currentTime / totalDur) * w;
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(pxPlay, 0);
          ctx.lineTo(pxPlay, h);
          ctx.stroke();
        }
      }
    }

    // 3. Synchronized 3-Band Frequency Lanes (Low / Mid / High)
    const drawLane = (
      canvas: HTMLCanvasElement | null,
      data: Float32Array | undefined,
      color: string,
      dimmed: boolean
    ) => {
      if (!canvas) return;
      const setup = setupHighDpiCanvas(canvas);
      if (!setup) return;
      const { ctx, w, h } = setup;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0D0F13';
      ctx.fillRect(0, 0, w, h);

      const midY = h / 2;
      if (data && data.length > 0) {
        ctx.fillStyle = dimmed ? 'rgba(107, 114, 128, 0.25)' : color;
        for (let px = 0; px < w; px += 1.5) {
          const bin = Math.min(data.length - 1, Math.floor((px / w) * data.length));
          const amp = Math.max(1, data[bin] * (h * 0.44));
          ctx.fillRect(px, midY - amp, 1.2, amp * 2);
        }
      }

      if (totalDur > 0) {
        const x = (currentTime / totalDur) * w;
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
    };

    const eff = computeEffectiveGains(bandMute, bandSolo);
    drawLane(lowLaneRef.current, wf?.low, colors.low, eff.low === 0);
    drawLane(midLaneRef.current, wf?.mid, colors.mid, eff.mid === 0);
    drawLane(highLaneRef.current, wf?.high, colors.high, eff.high === 0);
  }, [hiResWaveform, track.waveform, track.entry, track.phrases, currentTime, waveformMode, zoomWindowSec, duration, bandMute, bandSolo]);

  const handleZoomClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    const target = currentTime + (frac - 0.5) * zoomWindowSec;
    seekTo(target);
  };

  const handleOverviewClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(frac * duration);
  };

  const cueBySlot = new Map<number, CdjCuePoint>();
  for (const c of track.entry.cues) {
    cueBySlot.set(c.hotCueIndex, c);
  }

  const tr = track.entry;
  const remaining = Math.max(0, duration - currentTime);
  const needsFix = tr.compatibility.status !== 'compatible';

  return (
    <section className="rounded-lg border border-[#2B2F38] bg-[#121419] overflow-hidden">
      {/* Top Hardware Display Header */}
      <div className="px-4 py-3 border-b border-[#262A33] bg-[#161920] flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 max-w-xl">
          <div className="flex items-center gap-2">
            {tr.compatibility.status === 'compatible' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : tr.compatibility.status === 'warning' ? (
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <h2 className="text-sm font-semibold text-[#F3F4F6] truncate">{tr.fileName}</h2>
          </div>
          <div className="mt-0.5 text-[11px] text-[#9CA3B2] font-mono">
            {tr.header.codecLabel}
            {tr.header.sampleRateHz ? ` · ${(tr.header.sampleRateHz / 1000).toFixed(1)} kHz` : ''}
            {tr.header.channels ? ` · ${tr.header.channels}ch` : ''}
            {' · '}
            {tr.compatibility.status === 'compatible'
              ? 'CDJ Ready'
              : tr.compatibility.status === 'warning'
              ? 'CDJ Warning'
              : 'Needs PCM WAV conversion'}
          </div>
        </div>

        {/* Authentic Pioneer Numeric Readout Strip */}
        <div className="flex flex-wrap items-center gap-5 font-mono tabular-nums">
          <div>
            <div className="text-[10px] text-[#6B7280]">BPM</div>
            <div className="text-lg font-semibold leading-none text-[#F3F4F6]">
              {isAnalyzing ? '…' : tr.bpm !== null ? tr.bpm.toFixed(2) : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[#6B7280]">Key</div>
            <div className="text-lg font-semibold leading-none text-amber-400">
              {tr.camelotKey ?? '—'}
              {tr.keyLabel && (
                <span className="text-[11px] font-normal text-[#9CA3B2] ml-1">{tr.keyLabel}</span>
              )}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[#6B7280]">LUFS / TP</div>
            <div className="text-sm font-semibold leading-tight text-[#D1D5DB]">
              {tr.integratedLufs !== null ? tr.integratedLufs.toFixed(1) : '—'}
              <span className="text-[10px] font-normal text-[#6B7280] ml-1">
                {tr.truePeakDbtp !== null ? `${tr.truePeakDbtp.toFixed(1)} TP` : ''}
              </span>
            </div>
          </div>
          <div className="text-right">
            <div className="text-[10px] text-[#6B7280]">Time / Remain</div>
            <div className="text-sm font-semibold leading-tight text-[#F3F4F6]">
              {formatDeckTime(currentTime)}
              <span className="text-[#6B7280] ml-1.5">-{formatDeckTime(remaining)}</span>
            </div>
          </div>
        </div>
      </div>

      {audioError && (
        <div className="mx-4 mt-3 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
          {audioError}
        </div>
      )}

      {/* Waveform Display Controls */}
      <div className="px-4 pt-3 pb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1.5 text-[#9CA3B2]">
          <span className="font-medium text-[#D1D5DB]">Scrolling Waveform</span>
          <span aria-hidden="true">·</span>
          <span>Click anywhere to scrub beatgrid</span>
          {isAnalyzing && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-amber-300">
                <Loader2 className="w-3 h-3 animate-spin" />
                Analyzing waveform…
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="inline-flex rounded border border-[#2B2F38] overflow-hidden">
            <button
              type="button"
              onClick={() => setWaveformMode('3band')}
              className={`px-2 py-1 text-[10px] font-medium ${
                waveformMode === '3band' ? 'bg-amber-500 text-[#141518]' : 'bg-[#181B22] text-[#9CA3B2]'
              }`}
            >
              3Band
            </button>
            <button
              type="button"
              onClick={() => setWaveformMode('rgb')}
              className={`px-2 py-1 text-[10px] font-medium ${
                waveformMode === 'rgb' ? 'bg-amber-500 text-[#141518]' : 'bg-[#181B22] text-[#9CA3B2]'
              }`}
            >
              RGB
            </button>
          </div>
          <button
            type="button"
            onClick={() => setZoomIdx((i) => Math.max(0, i - 1))}
            title="Zoom in waveform"
            className="h-6 w-6 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 inline-flex items-center justify-center"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono text-[10px] text-[#9CA3B2] w-7 text-center">{zoomWindowSec}s</span>
          <button
            type="button"
            onClick={() => setZoomIdx((i) => Math.min(ZOOM_WINDOWS_SEC.length - 1, i + 1))}
            title="Zoom out waveform"
            className="h-6 w-6 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 inline-flex items-center justify-center"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Scrolling Beatgrid Waveform */}
      <div className="px-4 space-y-2">
        <canvas
          ref={zoomCanvasRef}
          onClick={handleZoomClick}
          className="w-full h-[108px] rounded border border-[#262A33] cursor-pointer block"
        />

        {/* Full-Track Overview Waveform + Phrase Strip */}
        <canvas
          ref={overviewCanvasRef}
          onClick={handleOverviewClick}
          className="w-full h-[64px] rounded border border-[#262A33] cursor-pointer block"
        />

        {/* Pioneer Beatgrid Alignment / Edit Bar */}
        <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5 font-mono">
            <span className="text-[#9CA3B2] font-sans font-medium mr-1">Beatgrid:</span>
            <button
              type="button"
              onClick={handleAutoSnapGrid}
              disabled={!audioBufferRef.current || !track.entry.bpm}
              title="Automatically align grid phase to the sharpest low-frequency kick transient"
              className="h-6 px-2 rounded border border-amber-500/50 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 disabled:opacity-40 font-sans text-[10px] font-medium"
            >
              Auto Snap
            </button>
            <button
              type="button"
              onClick={handleSetDownbeatHere}
              title="Place Bar 1.1 downbeat at current playhead"
              className="h-6 px-2 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 text-[10px]"
            >
              Set 1.1
            </button>
            <button
              type="button"
              onClick={(e) => handleShiftGrid(e.shiftKey ? -0.001 : -0.01)}
              title="Shift grid left 10 ms (Shift-click: 1 ms)"
              className="h-6 px-2 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 text-[10px]"
            >
              ◄ 10ms
            </button>
            <button
              type="button"
              onClick={(e) => handleShiftGrid(e.shiftKey ? 0.001 : 0.01)}
              title="Shift grid right 10 ms (Shift-click: 1 ms)"
              className="h-6 px-2 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 text-[10px]"
            >
              10ms ►
            </button>
            {track.entry.bpm !== null && (
              <>
                <span className="text-[#4B5563] mx-0.5">|</span>
                <button
                  type="button"
                  onClick={() => handleAdjustBpm((track.entry.bpm ?? 128) - 0.01)}
                  title="Decrease BPM by 0.01"
                  className="h-6 px-1.5 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 text-[10px]"
                >
                  −
                </button>
                <button
                  type="button"
                  onClick={() => handleAdjustBpm((track.entry.bpm ?? 128) + 0.01)}
                  title="Increase BPM by 0.01"
                  className="h-6 px-1.5 rounded border border-[#2B2F38] bg-[#181B22] text-[#D1D5DB] hover:border-amber-500/60 text-[10px]"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => handleAdjustBpm((track.entry.bpm ?? 128) / 2)}
                  title="Halve BPM"
                  className="h-6 px-1.5 rounded border border-[#2B2F38] bg-[#181B22] text-[#9CA3B2] hover:text-[#F3F4F6] text-[10px]"
                >
                  ÷2
                </button>
                <button
                  type="button"
                  onClick={() => handleAdjustBpm((track.entry.bpm ?? 128) * 2)}
                  title="Double BPM"
                  className="h-6 px-1.5 rounded border border-[#2B2F38] bg-[#181B22] text-[#9CA3B2] hover:text-[#F3F4F6] text-[10px]"
                >
                  ×2
                </button>
              </>
            )}
          </div>
          <div className="font-mono text-[10px] text-[#9CA3B2]">
            {hiResWaveform ? '10ms hi-res grid' : 'overview'}
            {' · '}
            Inizio{' '}
            <span className="text-[#F3F4F6]">
              {(track.entry.downbeatOffsetSec ?? 0).toFixed(3)} s
            </span>
            {gridSnapNote && (
              <span className="text-emerald-400 ml-2">{gridSnapNote}</span>
            )}
          </div>
        </div>
      </div>

      {/* Synchronized 3-Band Live Crossover Lanes (Low / Mid / High) */}
      <div className="px-4 pt-3 space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-[#9CA3B2]">
          <span className="font-medium text-[#D1D5DB]">
            Frequency Band Lanes (real-time crossover Mute / Solo)
          </span>
          <button
            type="button"
            onClick={onOpenInStemSplit}
            className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 whitespace-nowrap"
          >
            <Layers className="w-3 h-3" />
            <span>Open 6-Stem Separation</span>
          </button>
        </div>

        {(
          [
            { key: 'low', label: 'Low · Kick / Sub (< 220 Hz)', ref: lowLaneRef },
            { key: 'mid', label: 'Mid · Vocal / Synth (220 Hz–2.5 kHz)', ref: midLaneRef },
            { key: 'high', label: 'High · Hats / Perc (> 2.5 kHz)', ref: highLaneRef },
          ] as const
        ).map((lane) => {
          const isMuted = bandMute[lane.key];
          const isSolo = bandSolo[lane.key];
          return (
            <div key={lane.key} className="flex items-center gap-2">
              <div className="w-48 shrink-0 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-[#9CA3B2] truncate">{lane.label}</span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setBandMute((prev) => ({ ...prev, [lane.key]: !prev[lane.key] }))
                    }
                    className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border ${
                      isMuted
                        ? 'border-rose-500 bg-rose-500/20 text-rose-300'
                        : 'border-[#2B2F38] bg-[#181B22] text-[#9CA3B2] hover:text-[#F3F4F6]'
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setBandSolo((prev) => ({ ...prev, [lane.key]: !prev[lane.key] }))
                    }
                    className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border ${
                      isSolo
                        ? 'border-amber-500 bg-amber-500/25 text-amber-300'
                        : 'border-[#2B2F38] bg-[#181B22] text-[#9CA3B2] hover:text-[#F3F4F6]'
                    }`}
                  >
                    S
                  </button>
                </div>
              </div>
              <canvas
                ref={lane.ref}
                onClick={handleOverviewClick}
                className="flex-1 h-[28px] rounded border border-[#22262F] cursor-pointer block"
              />
            </div>
          );
        })}
      </div>

      {/* Bottom Transport + Pioneer Hot Cue Pads A–H */}
      <div className="mt-3 px-4 py-3 border-t border-[#262A33] bg-[#161920] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCueButton}
            className="h-9 px-3.5 rounded-md border border-amber-500/60 bg-amber-500/10 text-amber-300 text-xs font-mono font-semibold hover:bg-amber-500/20"
          >
            CUE
          </button>
          <button
            type="button"
            disabled={isLoadingAudio}
            onClick={togglePlay}
            className="h-9 px-4 rounded-md bg-emerald-500 text-[#141518] text-xs font-semibold hover:bg-emerald-400 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {isLoadingAudio ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current" />
            )}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <div className="flex items-center gap-1 pl-1">
            <button
              type="button"
              onClick={() => beatJumpBars(-4)}
              title="Jump back 4 bars"
              className="h-8 px-2 rounded border border-[#2B2F38] bg-[#1B1D22] text-[11px] font-mono text-[#D1D5DB] hover:border-amber-500/60 inline-flex items-center gap-0.5"
            >
              <SkipBack className="w-3 h-3" />
              <span>4</span>
            </button>
            <button
              type="button"
              onClick={() => beatJumpBars(-1)}
              title="Jump back 1 bar"
              className="h-8 px-2 rounded border border-[#2B2F38] bg-[#1B1D22] text-[11px] font-mono text-[#D1D5DB] hover:border-amber-500/60"
            >
              -1
            </button>
            <button
              type="button"
              onClick={() => beatJumpBars(1)}
              title="Jump forward 1 bar"
              className="h-8 px-2 rounded border border-[#2B2F38] bg-[#1B1D22] text-[11px] font-mono text-[#D1D5DB] hover:border-amber-500/60"
            >
              +1
            </button>
            <button
              type="button"
              onClick={() => beatJumpBars(4)}
              title="Jump forward 4 bars"
              className="h-8 px-2 rounded border border-[#2B2F38] bg-[#1B1D22] text-[11px] font-mono text-[#D1D5DB] hover:border-amber-500/60 inline-flex items-center gap-0.5"
            >
              <span>4</span>
              <SkipForward className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Hot Cue Pads A–H */}
        <div className="flex flex-wrap items-center gap-1.5">
          {HOT_CUE_LETTERS.map((letter, idx) => {
            const cue = cueBySlot.get(idx);
            const col = cue
              ? `rgb(${cue.colorRgb[0]}, ${cue.colorRgb[1]}, ${cue.colorRgb[2]})`
              : `rgb(${DEFAULT_CUE_COLORS[idx][0]}, ${DEFAULT_CUE_COLORS[idx][1]}, ${DEFAULT_CUE_COLORS[idx][2]})`;
            return (
              <button
                key={letter}
                type="button"
                onClick={() => {
                  if (cue) {
                    cueAnchorRef.current = cue.timeSec;
                    seekTo(cue.timeSec);
                  } else {
                    onSetHotCue(idx, currentTime);
                  }
                }}
                title={cue ? `Jump to Hot Cue ${letter}: ${cue.name} (${formatDeckTime(cue.timeSec)})` : `Set Hot Cue ${letter} at current playhead`}
                className={`h-9 min-w-[54px] px-2 rounded border text-left font-mono transition-colors ${
                  cue
                    ? 'bg-[#1D2028] text-[#F3F4F6] hover:bg-[#262A34]'
                    : 'border-[#2B2F38] bg-[#14161B] text-[#6B7280] hover:border-[#4B5563]'
                }`}
                style={cue ? { borderColor: col } : undefined}
              >
                <div className="flex items-center justify-between gap-1 leading-none">
                  <span className="text-[11px] font-bold" style={cue ? { color: col } : undefined}>
                    {letter}
                  </span>
                  <span className="text-[9px] text-[#9CA3B2]">
                    {cue ? formatDeckTime(cue.timeSec) : '+'}
                  </span>
                </div>
                <div className="text-[9px] text-[#9CA3B2] truncate max-w-[60px] mt-0.5 leading-none">
                  {cue ? cue.name : 'Set'}
                </div>
              </button>
            );
          })}
        </div>

        {/* Deck Actions */}
        <div className="flex items-center gap-1.5">
          {needsFix && (
            <button
              type="button"
              disabled={isConverting}
              onClick={onFixWav}
              className="h-9 px-3 rounded-md bg-emerald-500 text-[#141518] text-xs font-semibold hover:bg-emerald-400 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              {isConverting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wrench className="w-3.5 h-3.5" />
              )}
              <span>Fix WAV</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenInStudio}
            className="h-9 px-3 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-amber-300 hover:bg-[#2B303A] inline-flex items-center gap-1 whitespace-nowrap"
          >
            <span>Studio</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </section>
  );
};
