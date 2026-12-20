import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Headphones,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Square,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { StemAnalysisEntry, TrackConfig } from '../types/analysis';
import {
  encodeStereoWav,
  SEPARATION_PRESETS,
  type AudioSeparationResult,
  type SeparatedStemId,
  type SeparationPresetId,
} from '../utils/audioSeparator';
import {
  analyzeFullLengthRhythmAndFeatures,
  measureItuBs1770Loudness,
  measurePeaksAndRms,
} from '../utils/dspCore';
import {
  getDefaultBackendCapabilities,
} from '../utils/separationAdapter';
import type {
  SeparationBackendMode,
} from '../utils/separationTypes';
import {
  createSeparationRunTracker,
  DEFAULT_SEPARATION_SCOPE,
  selectSeparationRange,
  type SeparationRangeSelection,
  type SeparationScope,
} from '../utils/separationScope';
import type {
  SeparatorWorkerDoneMessage,
  SeparatorWorkerMessage,
  SeparatorWorkerRequest,
} from '../workers/separator.worker';

interface StemSeparatorViewProps {
  config: TrackConfig;
  onUpdateConfig: (updated: TrackConfig) => void;
  initialSourceFile?: File | null;
}

const STEM_IDS: SeparatedStemId[] = ['kick', 'bass', 'drums', 'vocals', 'synths', 'ambience'];

const STEM_COLORS: Record<SeparatedStemId, string> = {
  kick: '#F59E0B',
  bass: '#F97316',
  drums: '#38BDF8',
  vocals: '#E879F9',
  synths: '#34D399',
  ambience: '#94A3B8',
};

const STEM_TO_ANALYSIS_ROLE: Record<SeparatedStemId, StemAnalysisEntry['role']> = {
  kick: 'kick',
  bass: 'bass',
  drums: 'drums',
  vocals: 'vocals',
  synths: 'synths',
  ambience: 'other',
};

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
}

function slugify(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'track'
  );
}

/** Computes transparent auto-level makeup gain (capped at +18 dB) so quiet stems are clearly audible when soloed. */
function computeAutoSoloMakeupGain(peakDbfs: number): number {
  if (!Number.isFinite(peakDbfs) || peakDbfs < -75) return 1;
  const targetPeakDb = -3.0;
  const boostDb = Math.max(0, Math.min(18, targetPeakDb - peakDbfs));
  return Math.pow(10, boostDb / 20);
}

function makeStereoAudioBuffer(
  ctx: AudioContext,
  left: Float32Array,
  right: Float32Array,
  sampleRate: number
): AudioBuffer {
  const buf = ctx.createBuffer(2, left.length, sampleRate);
  buf.getChannelData(0).set(left);
  buf.getChannelData(1).set(right);
  return buf;
}

export const StemSeparatorView: React.FC<StemSeparatorViewProps> = ({
  config,
  onUpdateConfig,
  initialSourceFile,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  // Cached decoded AudioBuffers (allocated ONCE per separation — never re-allocated on Play/Seek!)
  const cachedOrigBufferRef = useRef<AudioBuffer | null>(null);
  const cachedStemBuffersRef = useRef<Partial<Record<SeparatedStemId, AudioBuffer>>>({});
  const cachedResidualBufferRef = useRef<AudioBuffer | null>(null);

  const sourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const gainNodesRef = useRef<Partial<Record<SeparatedStemId, GainNode>>>({});
  const analysersRef = useRef<Partial<Record<SeparatedStemId, AnalyserNode>>>({});
  const residualGainNodeRef = useRef<GainNode | null>(null);
  const residualAnalyserRef = useRef<AnalyserNode | null>(null);
  const analyserDataRef = useRef<Uint8Array<ArrayBuffer>>(new Uint8Array(new ArrayBuffer(128)));
  const origGainRef = useRef<GainNode | null>(null);
  const masterLimiterRef = useRef<DynamicsCompressorNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const playStartCtxTimeRef = useRef(0);
  const playOffsetRef = useRef(0);
  const isPlayingRef = useRef(false);

  const [sourceFile, setSourceFile] = useState<File | null>(initialSourceFile ?? null);
  const [sourceLabel, setSourceLabel] = useState<string>(initialSourceFile?.name ?? config.audioInfo.fileName);

  useEffect(() => {
    if (initialSourceFile) {
      setSourceFile(initialSourceFile);
      setSourceLabel(initialSourceFile.name);
      setError(null);
    }
  }, [initialSourceFile]);
  const capabilities = useMemo(() => getDefaultBackendCapabilities(), []);
  const neuralAvailable =
    capabilities.neuralServiceConfigured &&
    capabilities.neuralServiceReachable &&
    capabilities.neuralModelsAvailable.length > 0;

  // Legacy DSP MUST stay the default engine for all users.
  const [engineMode, setEngineMode] = useState<Extract<SeparationBackendMode, 'legacy-dsp' | 'dsp-refined'>>('legacy-dsp');
  const [showLeakageMatrix, setShowLeakageMatrix] = useState(false);

  const [preset, setPreset] = useState<SeparationPresetId>('hard-techno');
  const [lowSplitHz, setLowSplitHz] = useState<number>(SEPARATION_PRESETS['hard-techno'].lowSplitHz);
  const [hpssMargin, setHpssMargin] = useState<number>(SEPARATION_PRESETS['hard-techno'].hpssMargin);
  const [wienerPower, setWienerPower] = useState<number>(SEPARATION_PRESETS['hard-techno'].wienerPower);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [scope, setScope] = useState<SeparationScope>(DEFAULT_SEPARATION_SCOPE);
  const [bitDepth, setBitDepth] = useState<16 | 24>(24);
  const [autoLevelSolo, setAutoLevelSolo] = useState(true);
  const runTrackerRef = useRef(createSeparationRunTracker());

  const [isProcessing, setIsProcessing] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const [result, setResult] = useState<AudioSeparationResult | null>(null);
  const [processedRange, setProcessedRange] = useState<SeparationRangeSelection | null>(null);
  const [activeMeta, setActiveMeta] = useState<Omit<
    SeparatorWorkerDoneMessage,
    'type' | 'stems' | 'metrics' | 'methodSummary' | 'honestyNotice'
  > | null>(null);
  const [origStereo, setOrigStereo] = useState<{
    left: Float32Array;
    right: Float32Array;
    sampleRate: number;
  } | null>(null);

  // Per-stem native HTML5 WAV preview URLs (infallible fallback player)
  const [nativePreviewUrls, setNativePreviewUrls] = useState<Partial<Record<SeparatedStemId, string>>>({});
  const nativePreviewUrlsRef = useRef<Partial<Record<SeparatedStemId, string>>>({});
  const [residualPreviewUrl, setResidualPreviewUrl] = useState<string | null>(null);
  const residualPreviewUrlRef = useRef<string | null>(null);

  // Playback / Mixer state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [abMode, setAbMode] = useState<'stems' | 'original'>('stems');
  const [stemLevels, setStemLevels] = useState<Record<SeparatedStemId, number>>({
    kick: 0,
    bass: 0,
    drums: 0,
    vocals: 0,
    synths: 0,
    ambience: 0,
  });
  const [soloSet, setSoloSet] = useState<Record<SeparatedStemId, boolean>>({
    kick: false,
    bass: false,
    drums: false,
    vocals: false,
    synths: false,
    ambience: false,
  });
  const [muteSet, setMuteSet] = useState<Record<SeparatedStemId, boolean>>({
    kick: false,
    bass: false,
    drums: false,
    vocals: false,
    synths: false,
    ambience: false,
  });
  const [gains, setGains] = useState<Record<SeparatedStemId, number>>({
    kick: 1,
    bass: 1,
    drums: 1,
    vocals: 1,
    synths: 1,
    ambience: 1,
  });
  const [residualSolo, setResidualSolo] = useState(false);
  const [residualMute, setResidualMute] = useState(false);
  const [residualGain, setResidualGain] = useState(1);
  const [residualLevel, setResidualLevel] = useState(0);
  const [sentToAnalysisMsg, setSentToAnalysisMsg] = useState<string | null>(null);
  const [isSendingToAnalysis, setIsSendingToAnalysis] = useState(false);

  const hasAnySolo = useMemo(
    () => Object.values(soloSet).some(Boolean) || residualSolo,
    [soloSet, residualSolo]
  );

  const stemPeakMap = useMemo(() => {
    const map: Partial<Record<SeparatedStemId, number>> = {};
    if (result) {
      for (const s of result.stems) map[s.id] = s.peakDbfs;
    }
    return map;
  }, [result]);

  const computeEffectiveGain = (id: SeparatedStemId): number => {
    const audible = abMode === 'stems' && (hasAnySolo ? soloSet[id] : !muteSet[id]);
    if (!audible) return 0;
    const base = gains[id];
    // Apply auto-level makeup ONLY when soloing individual stems (keeps A/B full sum exact!)
    const activeSoloCount = STEM_IDS.filter((k) => soloSet[k]).length + (residualSolo ? 1 : 0);
    if (autoLevelSolo && activeSoloCount === 1 && soloSet[id]) {
      return base * computeAutoSoloMakeupGain(stemPeakMap[id] ?? -6);
    }
    return base;
  };

  const computeResidualEffectiveGain = (): number => {
    if (!activeMeta?.residual) return 0;
    const audible = abMode === 'stems' && (hasAnySolo ? residualSolo : !residualMute);
    if (!audible) return 0;
    const activeSoloCount = STEM_IDS.filter((k) => soloSet[k]).length + (residualSolo ? 1 : 0);
    if (autoLevelSolo && activeSoloCount === 1 && residualSolo) {
      return residualGain * computeAutoSoloMakeupGain(activeMeta.residual.peakDbfs);
    }
    return residualGain;
  };

  // Update AudioContext gain nodes dynamically with zero click/drift when toggling Solo/Mute/AB/Volume
  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const now = ctx.currentTime;
    if (origGainRef.current) {
      origGainRef.current.gain.setTargetAtTime(abMode === 'original' ? 1 : 0, now, 0.012);
    }
    for (const id of STEM_IDS) {
      const node = gainNodesRef.current[id];
      if (!node) continue;
      node.gain.setTargetAtTime(computeEffectiveGain(id), now, 0.012);
    }
    if (residualGainNodeRef.current) {
      residualGainNodeRef.current.gain.setTargetAtTime(computeResidualEffectiveGain(), now, 0.012);
    }
  });

  const revokeNativePreviewUrls = () => {
    for (const url of Object.values(nativePreviewUrlsRef.current)) {
      if (url) URL.revokeObjectURL(url);
    }
    nativePreviewUrlsRef.current = {};
    setNativePreviewUrls({});
    if (residualPreviewUrlRef.current) {
      URL.revokeObjectURL(residualPreviewUrlRef.current);
      residualPreviewUrlRef.current = null;
      setResidualPreviewUrl(null);
    }
  };

  const stopPlayback = (resetOffset = false) => {
    isPlayingRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    for (const src of sourcesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    sourcesRef.current = [];
    residualGainNodeRef.current = null;
    residualAnalyserRef.current = null;
    setStemLevels({ kick: 0, bass: 0, drums: 0, vocals: 0, synths: 0, ambience: 0 });
    setResidualLevel(0);
    if (resetOffset) {
      playOffsetRef.current = 0;
      setCurrentTime(0);
    }
    setIsPlaying(false);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      runTrackerRef.current.cancelActiveRun();
      stopPlayback(false);
      revokeNativePreviewUrls();
      workerRef.current?.terminate();
      workerRef.current = null;
      cachedOrigBufferRef.current = null;
      cachedStemBuffersRef.current = {};
      cachedResidualBufferRef.current = null;
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
        audioCtxRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!sourceFile) {
      setSourceLabel(config.audioInfo.fileName);
    }
  }, [config.audioInfo.fileName, sourceFile]);

  const handlePresetChange = (nextPreset: SeparationPresetId) => {
    setPreset(nextPreset);
    const p = SEPARATION_PRESETS[nextPreset];
    setLowSplitHz(p.lowSplitHz);
    setHpssMargin(p.hpssMargin);
    setWienerPower(p.wienerPower);
  };

  const ensureAudioContext = (): AudioContext => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      // Transparent safety limiter on output so Auto-Level Solo boosts can never clip speakers
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1.5;
      limiter.knee.value = 3;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.08;
      limiter.connect(ctx.destination);
      masterLimiterRef.current = limiter;
      audioCtxRef.current = ctx;
    }
    return audioCtxRef.current;
  };

  const ensureCachedBuffers = (
    ctx: AudioContext,
    res: AudioSeparationResult,
    orig: { left: Float32Array; right: Float32Array; sampleRate: number },
    residualBuf?: { left: Float32Array; right: Float32Array } | null
  ) => {
    if (!cachedOrigBufferRef.current) {
      cachedOrigBufferRef.current = makeStereoAudioBuffer(ctx, orig.left, orig.right, orig.sampleRate);
    }
    for (const s of res.stems) {
      if (!cachedStemBuffersRef.current[s.id]) {
        cachedStemBuffersRef.current[s.id] = makeStereoAudioBuffer(
          ctx,
          s.left,
          s.right,
          res.metrics.sampleRate
        );
      }
    }
    if (residualBuf && !cachedResidualBufferRef.current) {
      cachedResidualBufferRef.current = makeStereoAudioBuffer(
        ctx,
        residualBuf.left,
        residualBuf.right,
        res.metrics.sampleRate
      );
    }
  };

  const startPlaybackAt = async (
    offsetSec: number,
    overrideSoloId?: SeparatedStemId | 'original' | 'residual'
  ) => {
    if (!result || !origStereo) return;
    setPlaybackError(null);
    stopPlayback(false);

    try {
      const ctx = ensureAudioContext();
      // CRITICAL: MUST await resume() before scheduling start(), otherwise iframes stay silently frozen at t=0!
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      if (ctx.state !== 'running') {
        setPlaybackError(
          'Browser blocked Web Audio playback. Click the "WAV Preview" button on any stem below to play with the native audio player.'
        );
        return;
      }

      ensureCachedBuffers(ctx, result, origStereo, activeMeta?.residual ?? null);
      const destNode = masterLimiterRef.current ?? ctx.destination;
      const duration = result.metrics.durationSec;
      const clampedOffset = Math.max(0, Math.min(Math.max(0, duration - 0.05), offsetSec));

      const nextAbMode = overrideSoloId === 'original' ? 'original' : overrideSoloId ? 'stems' : abMode;
      const nextSoloSet =
        overrideSoloId && overrideSoloId !== 'original'
          ? {
              kick: overrideSoloId === 'kick',
              bass: overrideSoloId === 'bass',
              drums: overrideSoloId === 'drums',
              vocals: overrideSoloId === 'vocals',
              synths: overrideSoloId === 'synths',
              ambience: overrideSoloId === 'ambience',
            }
          : soloSet;
      const nextResidualSolo =
        overrideSoloId === 'residual' ? true : overrideSoloId ? false : residualSolo;

      if (overrideSoloId === 'original') {
        setAbMode('original');
      } else if (overrideSoloId) {
        setAbMode('stems');
        setSoloSet(nextSoloSet);
        setResidualSolo(nextResidualSolo);
      }

      const newSources: AudioBufferSourceNode[] = [];
      const newGains: Partial<Record<SeparatedStemId, GainNode>> = {};
      const newAnalysers: Partial<Record<SeparatedStemId, AnalyserNode>> = {};

      // Original track source
      const origBuf = cachedOrigBufferRef.current!;
      const origSrc = ctx.createBufferSource();
      origSrc.buffer = origBuf;
      const origGain = ctx.createGain();
      origGain.gain.value = nextAbMode === 'original' ? 1 : 0;
      origSrc.connect(origGain).connect(destNode);
      origGainRef.current = origGain;
      newSources.push(origSrc);

      const overrideAnySolo = Object.values(nextSoloSet).some(Boolean) || nextResidualSolo;
      const overrideSingleSoloCount =
        STEM_IDS.filter((k) => nextSoloSet[k]).length + (nextResidualSolo ? 1 : 0);

      // All 6 separated stems started on the exact same audio clock instant
      for (const stem of result.stems) {
        const buf = cachedStemBuffersRef.current[stem.id];
        if (!buf) continue;
        const src = ctx.createBufferSource();
        src.buffer = buf;

        const g = ctx.createGain();
        const audible =
          nextAbMode === 'stems' && (overrideAnySolo ? nextSoloSet[stem.id] : !muteSet[stem.id]);
        const makeup =
          autoLevelSolo && overrideSingleSoloCount === 1 && nextSoloSet[stem.id]
            ? computeAutoSoloMakeupGain(stem.peakDbfs)
            : 1;
        g.gain.value = audible ? gains[stem.id] * makeup : 0;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;

        src.connect(g).connect(analyser).connect(destNode);
        newGains[stem.id] = g;
        newAnalysers[stem.id] = analyser;
        newSources.push(src);
      }

      // Separate synchronized Residual r(t) source (never mixed into the 6 target stems!)
      if (activeMeta?.residual && cachedResidualBufferRef.current) {
        const resSrc = ctx.createBufferSource();
        resSrc.buffer = cachedResidualBufferRef.current;

        const rg = ctx.createGain();
        const resAudible =
          nextAbMode === 'stems' && (overrideAnySolo ? nextResidualSolo : !residualMute);
        const resMakeup =
          autoLevelSolo && overrideSingleSoloCount === 1 && nextResidualSolo
            ? computeAutoSoloMakeupGain(activeMeta.residual.peakDbfs)
            : 1;
        rg.gain.value = resAudible ? residualGain * resMakeup : 0;

        const ran = ctx.createAnalyser();
        ran.fftSize = 128;

        resSrc.connect(rg).connect(ran).connect(destNode);
        residualGainNodeRef.current = rg;
        residualAnalyserRef.current = ran;
        newSources.push(resSrc);
      }

      gainNodesRef.current = newGains;
      analysersRef.current = newAnalysers;
      sourcesRef.current = newSources;

      const startAt = ctx.currentTime + 0.02;
      playStartCtxTimeRef.current = startAt;
      playOffsetRef.current = clampedOffset;
      isPlayingRef.current = true;
      setIsPlaying(true);

      for (const s of newSources) {
        s.start(startAt, clampedOffset);
      }

      const dataBuf = analyserDataRef.current;
      let frameCounter = 0;
      const tick = () => {
        if (!isPlayingRef.current) return;
        const c = audioCtxRef.current;
        if (!c) return;
        const elapsed = Math.max(0, c.currentTime - playStartCtxTimeRef.current);
        const nextTime = playOffsetRef.current + elapsed;
        if (nextTime >= duration) {
          stopPlayback(true);
          return;
        }
        setCurrentTime(nextTime);

        // Update real-time RMS meter levels (~20 Hz) so user visually sees audible energy
        frameCounter++;
        if (frameCounter % 3 === 0) {
          const levels: Record<SeparatedStemId, number> = {
            kick: 0,
            bass: 0,
            drums: 0,
            vocals: 0,
            synths: 0,
            ambience: 0,
          };
          for (const id of STEM_IDS) {
            const an = analysersRef.current[id];
            if (!an) continue;
            an.getByteTimeDomainData(dataBuf);
            let sumSq = 0;
            for (let i = 0; i < dataBuf.length; i++) {
              const v = (dataBuf[i] - 128) / 128;
              sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / dataBuf.length);
            levels[id] = Math.min(1, rms * 3.2);
          }
          setStemLevels(levels);

          if (residualAnalyserRef.current) {
            residualAnalyserRef.current.getByteTimeDomainData(dataBuf);
            let sumSq = 0;
            for (let i = 0; i < dataBuf.length; i++) {
              const v = (dataBuf[i] - 128) / 128;
              sumSq += v * v;
            }
            setResidualLevel(Math.min(1, Math.sqrt(sumSq / dataBuf.length) * 3.2));
          }
        }

        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      stopPlayback(false);
      setPlaybackError(
        err instanceof Error
          ? `Playback error: ${err.message}. Use "WAV Preview" on any stem for native playback.`
          : 'Could not start audio playback. Use "WAV Preview" on any stem.'
      );
    }
  };

  const handleTogglePlay = () => {
    if (isPlaying) {
      const c = audioCtxRef.current;
      if (c) {
        playOffsetRef.current += Math.max(0, c.currentTime - playStartCtxTimeRef.current);
      }
      stopPlayback(false);
    } else {
      void startPlaybackAt(currentTime);
    }
  };

  const handleAuditionStem = (id: SeparatedStemId) => {
    const isAlreadySoloPlaying =
      isPlaying &&
      abMode === 'stems' &&
      !residualSolo &&
      soloSet[id] &&
      STEM_IDS.every((k) => k === id || !soloSet[k]);
    if (isAlreadySoloPlaying) {
      const c = audioCtxRef.current;
      if (c) {
        playOffsetRef.current += Math.max(0, c.currentTime - playStartCtxTimeRef.current);
      }
      stopPlayback(false);
      return;
    }
    void startPlaybackAt(currentTime, id);
  };

  const handleAuditionResidual = () => {
    const isAlreadySoloPlaying =
      isPlaying &&
      abMode === 'stems' &&
      residualSolo &&
      STEM_IDS.every((k) => !soloSet[k]);
    if (isAlreadySoloPlaying) {
      const c = audioCtxRef.current;
      if (c) {
        playOffsetRef.current += Math.max(0, c.currentTime - playStartCtxTimeRef.current);
      }
      stopPlayback(false);
      return;
    }
    void startPlaybackAt(currentTime, 'residual');
  };

  const handleSeek = (targetSec: number) => {
    const dur = result?.metrics.durationSec ?? 0;
    const clamped = Math.max(0, Math.min(dur, targetSec));
    setCurrentTime(clamped);
    playOffsetRef.current = clamped;
    if (isPlaying) {
      void startPlaybackAt(clamped);
    }
  };

  const runSeparation = async () => {
    const runId = runTrackerRef.current.startRun();
    setError(null);
    setPlaybackError(null);
    setSentToAnalysisMsg(null);
    stopPlayback(true);
    revokeNativePreviewUrls();
    cachedOrigBufferRef.current = null;
    cachedStemBuffersRef.current = {};
    cachedResidualBufferRef.current = null;
    setResidualSolo(false);
    setResidualMute(false);
    setActiveMeta(null);

    let arrayBuffer: ArrayBuffer;
    let chosenName = config.audioInfo.fileName;

    try {
      if (sourceFile) {
        setIsProcessing(true);
        setProgressPct(2);
        setProgressStage('Reading audio file...');
        arrayBuffer = await sourceFile.arrayBuffer();
        chosenName = sourceFile.name;
      } else if (config.audioInfo.sourceUrl) {
        setIsProcessing(true);
        setProgressPct(2);
        setProgressStage('Loading source audio...');
        const resp = await fetch(config.audioInfo.sourceUrl);
        if (!runTrackerRef.current.isCurrent(runId)) return;
        if (!resp.ok) {
          throw new Error(`Could not load audio file (${resp.status}). Upload a file directly below.`);
        }
        arrayBuffer = await resp.arrayBuffer();
      } else {
        setError('No audio source loaded. Upload an audio file (.wav, .mp3, .flac, .aiff) to separate.');
        return;
      }
    } catch (err) {
      if (!runTrackerRef.current.isCurrent(runId)) return;
      setIsProcessing(false);
      setError(err instanceof Error ? err.message : 'Failed to load audio.');
      return;
    }

    if (!runTrackerRef.current.isCurrent(runId)) return;

    setIsProcessing(true);
    setProgressPct(4);
    setProgressStage('Decoding audio PCM...');

    const ctx = ensureAudioContext();
    let decoded: AudioBuffer;
    try {
      decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      if (!runTrackerRef.current.isCurrent(runId)) return;
      setIsProcessing(false);
      setError('Could not decode this audio file in Web Audio. Try WAV, MP3, FLAC, or M4A.');
      return;
    }

    if (!runTrackerRef.current.isCurrent(runId)) return;

    const sr = decoded.sampleRate;
    const fullLen = decoded.length;
    const isStereo = decoded.numberOfChannels > 1;
    const ch0 = decoded.getChannelData(0);

    // Full Track is default (zero automatic truncation); preview30 slices only when explicitly selected
    const rangeSelection = selectSeparationRange(ch0, fullLen, sr, scope);
    const sliceStart = rangeSelection.sliceStartFrame;
    const sliceLen = rangeSelection.sliceLengthFrames;

    const leftCopy = ch0.slice(sliceStart, sliceStart + sliceLen);
    const rightCopy = isStereo
      ? decoded.getChannelData(1).slice(sliceStart, sliceStart + sliceLen)
      : leftCopy.slice();

    const origCopy = {
      left: leftCopy.slice(),
      right: rightCopy.slice(),
      sampleRate: sr,
    };
    setOrigStereo(origCopy);
    setSourceLabel(chosenName);

    const sliceStartSec = rangeSelection.sliceStartSec;
    const sliceEndSec = rangeSelection.sliceStartSec + rangeSelection.processedDurationSec;
    const kickOnsets = (config.audioInfo.detectedOnsets ?? [])
      .filter(
        (o) =>
          o.candidateClass === 'kick-candidate' &&
          o.timeSec >= sliceStartSec &&
          o.timeSec <= sliceEndSec
      )
      .map((o) => o.timeSec - sliceStartSec);

    workerRef.current?.terminate();
    const worker = new Worker(new URL('../workers/separator.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<SeparatorWorkerMessage>) => {
      if (!runTrackerRef.current.isCurrent(runId)) return;
      const msg = event.data;
      if (msg.type === 'progress') {
        setProgressPct(msg.percent);
        setProgressStage(msg.stage);
      } else if (msg.type === 'done') {
        const finalRes: AudioSeparationResult = {
          stems: msg.stems,
          metrics: msg.metrics,
          methodSummary: msg.methodSummary,
          honestyNotice: msg.honestyNotice,
        };
        setResult(finalRes);
        setProcessedRange(rangeSelection);
        setActiveMeta({
          engineMode: msg.engineMode,
          requestedMode: msg.requestedMode,
          fallbackUsed: msg.fallbackUsed,
          fallbackReason: msg.fallbackReason,
          residual: msg.residual,
          lowResidual: msg.lowResidual,
          midHighResidual: msg.midHighResidual,
          reconstruction: msg.reconstruction,
          confidence: msg.confidence,
          leakageMatrix: msg.leakageMatrix,
          isolationReport: msg.isolationReport,
          diagnostics: msg.diagnostics,
        });
        // Pre-warm AudioBuffer cache immediately once so Play/Solo responds instantaneously
        try {
          const warmCtx = ensureAudioContext();
          ensureCachedBuffers(warmCtx, finalRes, origCopy, msg.residual ?? null);
        } catch {
          // Will create on user Play gesture
        }
        setProgressPct(100);
        setProgressStage('Complete');
        setIsProcessing(false);
        setAbMode('stems');
        worker.terminate();
        workerRef.current = null;
      } else if (msg.type === 'cancelled') {
        setProgressStage('Cancelled');
        setIsProcessing(false);
        worker.terminate();
        workerRef.current = null;
      } else if (msg.type === 'error') {
        setError(msg.message);
        setIsProcessing(false);
        worker.terminate();
        workerRef.current = null;
      }
    };

    worker.onerror = () => {
      if (!runTrackerRef.current.isCurrent(runId)) return;
      setError('Audio separation worker encountered an unexpected error.');
      setIsProcessing(false);
      worker.terminate();
      workerRef.current = null;
    };

    const payload: SeparatorWorkerRequest = {
      type: 'separate',
      left: leftCopy,
      right: rightCopy,
      sampleRate: sr,
      engineMode,
      options: {
        preset,
        lowSplitHz,
        hpssMargin,
        wienerPower,
        kickOnsetTimesSec: !sourceFile && kickOnsets.length > 0 ? kickOnsets : undefined,
        mode: engineMode,
      },
    };
    worker.postMessage(payload, [leftCopy.buffer, rightCopy.buffer]);
  };

  const handleCancelSeparation = () => {
    runTrackerRef.current.cancelActiveRun();
    const w = workerRef.current;
    if (w) {
      try {
        w.postMessage({ type: 'cancel' });
      } catch {
        // ignore postMessage errors on closing worker
      }
      w.terminate();
      workerRef.current = null;
    }
    setIsProcessing(false);
    setProgressStage('Cancelled');
  };

  /** Creates a peak-normalized native HTML5 <audio> WAV preview for infallible auditioning. */
  const toggleNativePreview = (stemId: SeparatedStemId) => {
    if (!result) return;
    const existing = nativePreviewUrlsRef.current[stemId];
    if (existing) {
      URL.revokeObjectURL(existing);
      const next = { ...nativePreviewUrlsRef.current };
      delete next[stemId];
      nativePreviewUrlsRef.current = next;
      setNativePreviewUrls(next);
      return;
    }

    const stem = result.stems.find((s) => s.id === stemId);
    if (!stem) return;

    // Stop Web Audio while using native player so they don't overlap
    if (isPlaying) stopPlayback(false);

    const makeup = autoLevelSolo ? computeAutoSoloMakeupGain(stem.peakDbfs) : 1;
    let outL = stem.left;
    let outR = stem.right;
    if (makeup > 1.05) {
      outL = new Float32Array(stem.left.length);
      outR = new Float32Array(stem.right.length);
      for (let i = 0; i < stem.left.length; i++) {
        outL[i] = Math.max(-0.98, Math.min(0.98, stem.left[i] * makeup));
        outR[i] = Math.max(-0.98, Math.min(0.98, stem.right[i] * makeup));
      }
    }

    const bytes = encodeStereoWav(outL, outR, result.metrics.sampleRate, 16);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const url = URL.createObjectURL(new Blob([ab], { type: 'audio/wav' }));
    const next = { ...nativePreviewUrlsRef.current, [stemId]: url };
    nativePreviewUrlsRef.current = next;
    setNativePreviewUrls(next);
  };

  const downloadStemWav = (stemId: SeparatedStemId) => {
    if (!result) return;
    const stem = result.stems.find((s) => s.id === stemId);
    if (!stem) return;
    // Exports always keep exact unboosted linear levels so re-imported stems sum identically to original
    const bytes = encodeStereoWav(stem.left, stem.right, result.metrics.sampleRate, bitDepth);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const blob = new Blob([ab], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slugify(sourceLabel)}_${stem.id}_${bitDepth}bit.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const toggleResidualNativePreview = () => {
    const resCh = activeMeta?.residual;
    if (!result || !resCh) return;
    if (residualPreviewUrlRef.current) {
      URL.revokeObjectURL(residualPreviewUrlRef.current);
      residualPreviewUrlRef.current = null;
      setResidualPreviewUrl(null);
      return;
    }
    if (isPlaying) stopPlayback(false);
    const makeup = autoLevelSolo ? computeAutoSoloMakeupGain(resCh.peakDbfs) : 1;
    let outL = resCh.left;
    let outR = resCh.right;
    if (makeup > 1.05) {
      outL = new Float32Array(resCh.left.length);
      outR = new Float32Array(resCh.right.length);
      for (let i = 0; i < resCh.left.length; i++) {
        outL[i] = Math.max(-0.98, Math.min(0.98, resCh.left[i] * makeup));
        outR[i] = Math.max(-0.98, Math.min(0.98, resCh.right[i] * makeup));
      }
    }
    const bytes = encodeStereoWav(outL, outR, result.metrics.sampleRate, 16);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const url = URL.createObjectURL(new Blob([ab], { type: 'audio/wav' }));
    residualPreviewUrlRef.current = url;
    setResidualPreviewUrl(url);
  };

  const downloadResidualWav = (variant: 'combined' | 'low' | 'midHigh' = 'combined') => {
    if (!result || !activeMeta) return;
    const buf =
      variant === 'low'
        ? activeMeta.lowResidual
        : variant === 'midHigh'
          ? activeMeta.midHighResidual
          : activeMeta.residual;
    if (!buf) return;
    const bytes = encodeStereoWav(buf.left, buf.right, result.metrics.sampleRate, bitDepth);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const blob = new Blob([ab], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const suffix =
      variant === 'low' ? 'residual_low' : variant === 'midHigh' ? 'residual_midhigh' : 'residual';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slugify(sourceLabel)}_${suffix}_${bitDepth}bit.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const downloadAllStems = () => {
    if (!result) return;
    result.stems.forEach((s, idx) => {
      setTimeout(() => downloadStemWav(s.id), idx * 250);
    });
  };

  const handleSendToAnalysis = () => {
    if (!result) return;
    setIsSendingToAnalysis(true);
    setSentToAnalysisMsg(null);
    setTimeout(() => {
      try {
        const sr = result.metrics.sampleRate;
        const measuredStems: StemAnalysisEntry[] = result.stems.map((s) => {
          const peaks = measurePeaksAndRms(s.left, s.right, true);
          const loudness = measureItuBs1770Loudness(s.left, s.right, sr, true);
          const rhythm = analyzeFullLengthRhythmAndFeatures(s.left, s.right, sr, true);
          return {
            id: `sep-${s.id}-${Date.now()}`,
            label: `${s.label} (Separated)`,
            role: STEM_TO_ANALYSIS_ROLE[s.id],
            fileName: `${slugify(sourceLabel)}_${s.id}.wav`,
            durationSec: result.metrics.durationSec,
            sampleRate: sr,
            channels: 2,
            rmsDbfs: peaks.rmsDbfs,
            samplePeakDbfs: peaks.samplePeakDbfs,
            truePeakDbtp: peaks.truePeakDbtp,
            integratedLufs: loudness.integratedLufs,
            stereoCorrelation: peaks.stereoCorrelation,
            onsetCount: rhythm.detectedOnsets.length,
            provenance: 'Measured DSP',
          };
        });

        onUpdateConfig({
          ...config,
          audioInfo: {
            ...config.audioInfo,
            uploadedStems: measuredStems,
          },
        });
        setSentToAnalysisMsg('All 6 separated stems were measured and attached to Track Analysis.');
      } finally {
        setIsSendingToAnalysis(false);
      }
    }, 20);
  };

  const durationSec = result?.metrics.durationSec ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            Audio Separation (6-Stem DSP)
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2] max-w-2xl">
            Click Play directly on any stem row to solo and audition it immediately (with optional Auto-Level boost for quiet stems), or toggle WAV Preview for native browser playback.
          </p>
        </div>
        {result && (
          <div className="flex items-center gap-2">
            <select
              aria-label="Export bit depth"
              value={bitDepth}
              onChange={(e) => setBitDepth(Number(e.target.value) as 16 | 24)}
              className="h-9 rounded-md border border-[#2B2F38] bg-[#1B1D22] px-2.5 text-xs font-mono text-[#F3F4F6]"
            >
              <option value={24}>24-bit WAV</option>
              <option value={16}>16-bit WAV</option>
            </select>
            <button
              type="button"
              onClick={downloadAllStems}
              className="h-9 px-3 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download All (6)</span>
            </button>
          </div>
        )}
      </div>

      {/* Controls Panel */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-5">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-end">
          <div className="lg:col-span-4 space-y-1.5">
            <label className="block text-xs font-medium text-[#D1D5DB]">Source Audio</label>
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0 h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 flex items-center text-xs text-[#F3F4F6] truncate">
                {sourceFile ? sourceFile.name : sourceLabel || 'No audio loaded'}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.flac,.aiff,.ogg,.m4a"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    setSourceFile(f);
                    setSourceLabel(f.name);
                    setError(null);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-10 px-3 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center gap-1.5 shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-3 space-y-1.5">
            <label htmlFor="sep-preset" className="block text-xs font-medium text-[#D1D5DB]">
              Separation Profile
            </label>
            <select
              id="sep-preset"
              value={preset}
              onChange={(e) => handlePresetChange(e.target.value as SeparationPresetId)}
              className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-xs text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
            >
              {(Object.keys(SEPARATION_PRESETS) as SeparationPresetId[]).map((id) => (
                <option key={id} value={id}>
                  {SEPARATION_PRESETS[id].label}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-2 space-y-1.5">
            <label htmlFor="sep-scope" className="block text-xs font-medium text-[#D1D5DB]">
              Range
            </label>
            <select
              id="sep-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as SeparationScope)}
              className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-xs text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
            >
              <option value="full">Full Track (Standard)</option>
              <option value="preview30">30s Peak Preview</option>
            </select>
          </div>

          <div className="lg:col-span-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
              className={`h-10 px-3 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                showAdvanced
                  ? 'border-amber-500/60 bg-amber-500/10 text-amber-400'
                  : 'border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6]'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Tune</span>
            </button>
            <button
              type="button"
              disabled={isProcessing}
              onClick={() => void runSeparation()}
              className="flex-1 h-10 px-4 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-50 inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
            >
              {isProcessing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Separating…</span>
                </>
              ) : (
                <>
                  <Scissors className="w-4 h-4" />
                  <span>Separate Audio</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[#262932]">
          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor="sep-engine" className="text-xs font-medium text-[#D1D5DB]">
              Engine
            </label>
            <select
              id="sep-engine"
              value={engineMode}
              onChange={(e) =>
                setEngineMode(e.target.value as 'legacy-dsp' | 'dsp-refined')
              }
              className="h-9 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-xs text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
            >
              <option value="legacy-dsp">Legacy DSP (Standard)</option>
              <option value="dsp-refined">Refined DSP (Beta)</option>
              <option value="neural-hybrid" disabled={!neuralAvailable}>
                {neuralAvailable
                  ? 'Neural Hybrid'
                  : 'Neural Hybrid (nicht verfügbar)'}
              </option>
            </select>
            <span className="text-[11px] text-[#6B7280]">
              {engineMode === 'legacy-dsp'
                ? 'Standard-Engine (bewährte 6-Stem-Basis).'
                : 'Beta: getrennte Masken + separates Residual r(t) (Low / Mid-High).'}
            </span>
          </div>
          <p className="text-[11px] text-[#6B7280]">{SEPARATION_PRESETS[preset].description}</p>
        </div>

        {showAdvanced && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-4 border-t border-[#262932]">
            <label className="space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-[#D1D5DB]">Kick / Bass Split Crossover</span>
                <span className="font-mono text-amber-400">{lowSplitHz} Hz</span>
              </div>
              <input
                type="range"
                min={90}
                max={220}
                step={5}
                value={lowSplitHz}
                onChange={(e) => setLowSplitHz(Number(e.target.value))}
                className="w-full accent-amber-500"
              />
              <span className="block text-[11px] text-[#6B7280]">
                {engineMode === 'dsp-refined'
                  ? 'Zero-phase 24 dB/oct crossover feeding the refined 2048-pt STFT + onset analyzer.'
                  : 'Zero-phase 24 dB/oct crossover separating the dedicated 4096-pt low STFT.'}
              </span>
            </label>

            <label className="space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-[#D1D5DB]">HPSS Residual Margin (β)</span>
                <span className="font-mono text-amber-400">{hpssMargin.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={1.1}
                max={3.0}
                step={0.05}
                value={hpssMargin}
                onChange={(e) => setHpssMargin(Number(e.target.value))}
                className="w-full accent-amber-500"
              />
              <span className="block text-[11px] text-[#6B7280]">
                Higher values isolate more reverb, rumble, and noise into FX / Diffuse.
              </span>
            </label>

            <label className="space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-[#D1D5DB]">Wiener Mask Sharpness (p)</span>
                <span className="font-mono text-amber-400">{wienerPower.toFixed(1)}</span>
              </div>
              <input
                type="range"
                min={1.0}
                max={3.5}
                step={0.1}
                value={wienerPower}
                onChange={(e) => setWienerPower(Number(e.target.value))}
                className="w-full accent-amber-500"
              />
              <span className="block text-[11px] text-[#6B7280]">
                Lower = smoother blends; higher = stronger rejection between stems.
              </span>
            </label>
          </div>
        )}

        {isProcessing && (
          <div className="space-y-2 pt-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-[#D1D5DB]">{progressStage}</span>
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-amber-400">{progressPct}%</span>
                <button
                  type="button"
                  onClick={handleCancelSeparation}
                  className="px-2 py-0.5 rounded border border-[#383E4A] bg-[#141518] text-[11px] text-[#9CA3B2] hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </div>
            <div className="h-2 rounded-full bg-[#141518] border border-[#2B2F38] overflow-hidden">
              <div
                className="h-full bg-amber-500 transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            {error}
          </div>
        )}
      </section>

      {result && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9CA3B2]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[#6B7280]">Aktive Engine:</span>
              <span className="px-2 py-0.5 rounded border border-[#383E4A] bg-[#1B1D22] font-mono text-[11px] text-[#F3F4F6]">
                {activeMeta?.engineMode === 'dsp-refined'
                  ? 'Refined DSP (Beta)'
                  : activeMeta?.engineMode === 'neural-hybrid'
                    ? 'Neural Hybrid'
                    : 'Legacy DSP (Standard)'}
              </span>
              {activeMeta?.fallbackUsed && activeMeta.fallbackReason && (
                <span className="text-[11px] text-amber-300">
                  Fallback: {activeMeta.fallbackReason}
                </span>
              )}
              {processedRange && (
                <span className="px-2 py-0.5 rounded border border-[#2B2F38] bg-[#141518] font-mono text-[11px] text-[#D1D5DB]">
                  {processedRange.wasSliced
                    ? `30s Preview (@ ${formatTime(processedRange.sliceStartSec)}) · Verarbeitet ${formatTime(result.metrics.durationSec)} / Original ${formatTime(processedRange.originalDurationSec)}`
                    : `Full Track · Verarbeitet ${formatTime(result.metrics.durationSec)} / Original ${formatTime(processedRange.originalDurationSec)}`}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShowLeakageMatrix((v) => !v)}
              aria-expanded={showLeakageMatrix}
              className="px-2.5 py-1 rounded border border-[#2B2F38] bg-[#1B1D22] text-[11px] text-[#D1D5DB] hover:bg-[#22252C]"
            >
              {showLeakageMatrix ? 'Leakage & Diagnose ausblenden' : 'Leakage-Übersicht & Diagnose'}
            </button>
          </div>

          <section className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3.5">
              <div className="text-[11px] text-[#9CA3B2]">
                {activeMeta?.reconstruction ? 'Rekonstruktion (+R)' : 'Sum-to-Original Residual'}
              </div>
              <div className="mt-1 text-lg font-mono font-semibold text-emerald-400">
                {activeMeta?.reconstruction?.residualWithRDb ?? result.metrics.reconstructionResidualDb} dB
              </div>
              <div className="text-[11px] text-[#6B7280]">
                {activeMeta?.reconstruction
                  ? `Ohne R: ${activeMeta.reconstruction.residualWithoutRDb} dB · R: ${activeMeta.residual?.energyShareVsOriginalPct ?? 0}%`
                  : 'Phase-coherent exact sum'}
              </div>
            </div>
            <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3.5">
              <div className="text-[11px] text-[#9CA3B2]">Low / High Resolution</div>
              <div className="mt-1 text-lg font-mono font-semibold text-[#F3F4F6]">
                {result.metrics.lowFreqResolutionHz} / {result.metrics.highFreqResolutionHz} Hz
              </div>
              <div className="text-[11px] text-[#6B7280]">
                {result.metrics.lowFftSize}-pt / {result.metrics.highFftSize}-pt STFT
              </div>
            </div>
            <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3.5">
              <div className="text-[11px] text-[#9CA3B2]">Kick vs Bass Crest Δ</div>
              <div className="mt-1 text-lg font-mono font-semibold text-amber-400">
                {result.metrics.kickVsBassCrestDeltaDb >= 0 ? '+' : ''}
                {result.metrics.kickVsBassCrestDeltaDb} dB
              </div>
              <div className="text-[11px] text-[#6B7280]">Transient punch separation</div>
            </div>
            <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3.5">
              <div className="text-[11px] text-[#9CA3B2]">Sub/Low Retention</div>
              <div className="mt-1 text-lg font-mono font-semibold text-[#F3F4F6]">
                {result.metrics.kickLowSharePct}% / {result.metrics.bassLowSharePct}%
              </div>
              <div className="text-[11px] text-[#6B7280]">Kick / Bass below 160 Hz</div>
            </div>
            <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-3.5">
              <div className="text-[11px] text-[#9CA3B2]">Verarbeitet / Original</div>
              <div className="mt-1 text-lg font-mono font-semibold text-[#F3F4F6]">
                {formatTime(result.metrics.durationSec)}
                {processedRange && (
                  <span className="text-xs font-normal text-[#9CA3B2]">
                    {' '}
                    / {formatTime(processedRange.originalDurationSec)}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[#6B7280]">
                {processedRange?.wasSliced
                  ? `30s Preview · ${(result.metrics.processingTimeMs / 1000).toFixed(1)}s`
                  : `Full Track · ${(result.metrics.processingTimeMs / 1000).toFixed(1)}s`}
              </div>
            </div>
          </section>

          {/* Master Synchronized Transport & A/B Switch */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleTogglePlay}
                className="h-10 w-10 rounded-md bg-amber-500 text-[#141518] hover:bg-amber-400 inline-flex items-center justify-center transition-colors shrink-0"
                aria-label={isPlaying ? 'Pause synchronized playback' : 'Play synchronized stems'}
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => handleSeek(0)}
                aria-label="Restart playback"
                className="h-10 w-10 rounded-md border border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6] inline-flex items-center justify-center shrink-0"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <div className="text-xs font-mono tabular-nums text-[#D1D5DB]">
                {formatTime(currentTime)} / {formatTime(durationSec)}
              </div>
            </div>

            <div className="flex-1 min-w-[160px] max-w-sm">
              <input
                type="range"
                aria-label="Seek timeline"
                min={0}
                max={Math.max(0.1, durationSec)}
                step={0.1}
                value={currentTime}
                onChange={(e) => handleSeek(Number(e.target.value))}
                className="w-full accent-amber-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setAutoLevelSolo((v) => !v)}
                aria-pressed={autoLevelSolo}
                title="Boosts quiet soloed stems up to -3 dBFS peak for clear monitoring (never alters exported WAVs)"
                className={`h-9 px-2.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap ${
                  autoLevelSolo
                    ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                    : 'border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6]'
                }`}
              >
                Auto-Level Solo
              </button>

              <div
                role="group"
                aria-label="A/B monitor mode"
                className="grid grid-cols-2 p-0.5 rounded-md bg-[#141518] border border-[#2B2F38]"
              >
                <button
                  type="button"
                  onClick={() => setAbMode('stems')}
                  aria-pressed={abMode === 'stems'}
                  className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                    abMode === 'stems'
                      ? 'bg-[#262A34] text-amber-400'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                  }`}
                >
                  Stems
                </button>
                <button
                  type="button"
                  onClick={() => setAbMode('original')}
                  aria-pressed={abMode === 'original'}
                  className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${
                    abMode === 'original'
                      ? 'bg-[#262A34] text-amber-400'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                  }`}
                >
                  Original
                </button>
              </div>

              {hasAnySolo && (
                <button
                  type="button"
                  onClick={() => {
                    setSoloSet({
                      kick: false,
                      bass: false,
                      drums: false,
                      vocals: false,
                      synths: false,
                      ambience: false,
                    });
                    setResidualSolo(false);
                  }}
                  className="h-9 px-2.5 rounded-md border border-[#383E4A] bg-[#141518] text-xs text-[#9CA3B2] hover:text-white"
                >
                  Clear Solo
                </button>
              )}

              <button
                type="button"
                disabled={isSendingToAnalysis}
                onClick={handleSendToAnalysis}
                className="h-9 px-3 rounded-md border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 text-xs font-medium hover:bg-emerald-500/20 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{isSendingToAnalysis ? 'Measuring…' : 'Use in Track Analysis'}</span>
              </button>
            </div>
          </section>

          {playbackError && (
            <div
              role="alert"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
            >
              {playbackError}
            </div>
          )}

          {sentToAnalysisMsg && (
            <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              {sentToAnalysisMsg}
            </div>
          )}

          {/* 6 Stem Lanes with 1-Click Audition, Live Level Meter & Optional Native WAV Preview */}
          <section className="space-y-2.5">
            {result.stems.map((stem) => {
              const color = STEM_COLORS[stem.id];
              const isSolo = soloSet[stem.id];
              const isMute = muteSet[stem.id];
              const audible = abMode === 'stems' && (hasAnySolo ? isSolo : !isMute);
              const isThisSoloPlaying =
                isPlaying &&
                abMode === 'stems' &&
                !residualSolo &&
                isSolo &&
                STEM_IDS.every((k) => k === stem.id || !soloSet[k]);
              const progressRatio = durationSec > 0 ? Math.min(1, currentTime / durationSec) : 0;
              const liveMeter = stemLevels[stem.id];
              const nativeUrl = nativePreviewUrls[stem.id];
              const stemConfidence = activeMeta?.confidence?.[stem.id];

              return (
                <div
                  key={stem.id}
                  className={`rounded-lg border bg-[#1B1D22] p-3.5 space-y-2.5 transition-opacity ${
                    audible ? 'border-[#2B2F38]' : 'border-[#23262E] opacity-60'
                  }`}
                >
                  <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-center">
                    {/* 1-Click Play, Label & S/M */}
                    <div className="xl:col-span-4 flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => handleAuditionStem(stem.id)}
                          title={isThisSoloPlaying ? `Stop ${stem.label}` : `Play only ${stem.label}`}
                          aria-label={isThisSoloPlaying ? `Stop ${stem.label}` : `Play only ${stem.label}`}
                          className={`w-9 h-9 rounded-md border inline-flex items-center justify-center shrink-0 transition-colors ${
                            isThisSoloPlaying
                              ? 'border-amber-400 bg-amber-500 text-[#141518]'
                              : 'border-[#383E4A] bg-[#141518] text-[#F3F4F6] hover:border-amber-500/70 hover:text-amber-400'
                          }`}
                        >
                          {isThisSoloPlaying ? (
                            <Square className="w-3.5 h-3.5 fill-current" />
                          ) : (
                            <Play className="w-3.5 h-3.5 ml-0.5 fill-current" />
                          )}
                        </button>

                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span
                              className="w-2.5 h-2.5 rounded-sm shrink-0"
                              style={{ backgroundColor: color }}
                              aria-hidden="true"
                            />
                            <span className="text-sm font-semibold text-[#F3F4F6] truncate">
                              {stem.label}
                            </span>
                          </div>
                          <div className="text-[11px] text-[#6B7280] mt-0.5 truncate">
                            {stem.roleDescription}
                          </div>
                          {stemConfidence && (
                            <div
                              className="text-[10px] font-mono text-[#9CA3B2] mt-0.5 truncate"
                              title={`Heuristische Confidence (DSP-Schätzwert, keine kalibrierte Wahrscheinlichkeit) | Spektral: ${Math.round(stemConfidence.spectralClarity * 100)}% | Zeitlich: ${Math.round(stemConfidence.temporalClarity * 100)}% | Ambiguität: ${Math.round(stemConfidence.ambiguityFraction * 100)}% | ${stemConfidence.limitations.join(' ')}`}
                            >
                              Heuristische Confidence: {Math.round(stemConfidence.overall * 100)}%
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setSoloSet((prev) => ({ ...prev, [stem.id]: !prev[stem.id] }))
                          }
                          aria-pressed={isSolo}
                          title={`Solo ${stem.label}`}
                          className={`w-7 h-7 rounded text-xs font-bold border transition-colors ${
                            isSolo
                              ? 'border-amber-400 bg-amber-500 text-[#141518]'
                              : 'border-[#383E4A] bg-[#141518] text-[#9CA3B2] hover:text-white'
                          }`}
                        >
                          S
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setMuteSet((prev) => ({ ...prev, [stem.id]: !prev[stem.id] }))
                          }
                          aria-pressed={isMute}
                          title={`Mute ${stem.label}`}
                          className={`w-7 h-7 rounded text-xs font-bold border transition-colors ${
                            isMute
                              ? 'border-rose-500 bg-rose-500/80 text-white'
                              : 'border-[#383E4A] bg-[#141518] text-[#9CA3B2] hover:text-white'
                          }`}
                        >
                          M
                        </button>
                      </div>
                    </div>

                    {/* Interactive Waveform + Live Meter Bar */}
                    <div className="xl:col-span-5 space-y-1">
                      <div
                        role="button"
                        tabIndex={0}
                        aria-label={`Seek in ${stem.label} stem`}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                          handleSeek(ratio * durationSec);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowRight') handleSeek(currentTime + 2);
                          if (e.key === 'ArrowLeft') handleSeek(currentTime - 2);
                        }}
                        className="h-11 rounded bg-[#141518] border border-[#262932] px-1.5 flex items-center gap-[1px] relative overflow-hidden cursor-pointer"
                      >
                        {stem.waveformPeaks.map((pk, idx) => (
                          <div
                            key={idx}
                            className="flex-1 rounded-[1px]"
                            style={{
                              height: `${Math.max(6, Math.round(pk * 88))}%`,
                              backgroundColor: color,
                              opacity: idx / stem.waveformPeaks.length <= progressRatio ? 0.95 : 0.35,
                            }}
                          />
                        ))}
                        <div
                          className="absolute inset-y-0 w-[1.5px] bg-white/80 pointer-events-none"
                          style={{ left: `${progressRatio * 100}%` }}
                        />
                      </div>
                      <div className="h-1 rounded-full bg-[#141518] overflow-hidden">
                        <div
                          className="h-full transition-all duration-75"
                          style={{
                            width: `${Math.round(liveMeter * 100)}%`,
                            backgroundColor: color,
                          }}
                        />
                      </div>
                    </div>

                    {/* Gain, Metrics, Native Preview & WAV Download */}
                    <div className="xl:col-span-3 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {gains[stem.id] === 0 ? (
                          <VolumeX className="w-3.5 h-3.5 text-[#6B7280] shrink-0" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5 text-[#9CA3B2] shrink-0" />
                        )}
                        <input
                          type="range"
                          aria-label={`${stem.label} volume`}
                          min={0}
                          max={1.5}
                          step={0.05}
                          value={gains[stem.id]}
                          onChange={(e) =>
                            setGains((prev) => ({
                              ...prev,
                              [stem.id]: Number(e.target.value),
                            }))
                          }
                          className="w-14 accent-amber-500"
                        />
                      </div>

                      <div className="text-right font-mono text-[11px] leading-tight text-[#9CA3B2] shrink-0">
                        <div className="text-[#F3F4F6]">
                          {stem.energySharePct.toFixed(1)}% · {stem.rmsDbfs} dB
                        </div>
                        <div className="text-[#6B7280]">
                          Pk {stem.peakDbfs} · Cr {stem.crestFactorDb}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => toggleNativePreview(stem.id)}
                          title={`Toggle native audio player for ${stem.label}`}
                          aria-label={`Native audio preview for ${stem.label}`}
                          className={`h-8 w-8 rounded border inline-flex items-center justify-center transition-colors ${
                            nativeUrl
                              ? 'border-amber-400 bg-amber-500/20 text-amber-300'
                              : 'border-[#383E4A] bg-[#22252C] text-[#9CA3B2] hover:text-white'
                          }`}
                        >
                          <Headphones className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => downloadStemWav(stem.id)}
                          title={`Download ${stem.label} (${bitDepth}-bit WAV)`}
                          aria-label={`Download ${stem.label} WAV`}
                          className="h-8 w-8 rounded border border-[#383E4A] bg-[#22252C] text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center justify-center"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {nativeUrl && (
                    <div className="pt-2 border-t border-[#262932]">
                      <audio controls src={nativeUrl} className="w-full h-9" />
                    </div>
                  )}
                </div>
              );
            })}
          </section>

          {/* Optional Separate Residual r(t) Lane (never merged into the 6 target stems) */}
          {activeMeta?.residual && (() => {
            const res = activeMeta.residual;
            const resAudible = abMode === 'stems' && (hasAnySolo ? residualSolo : !residualMute);
            const isResSoloPlaying =
              isPlaying &&
              abMode === 'stems' &&
              residualSolo &&
              STEM_IDS.every((k) => !soloSet[k]);
            const progressRatio = durationSec > 0 ? Math.min(1, currentTime / durationSec) : 0;
            const lowPct = activeMeta.diagnostics?.lowUnassignedEnergyPct;
            const midHighPct = activeMeta.diagnostics?.midHighAmbiguousEnergyPct;

            return (
              <section
                aria-label="Residual track"
                className={`rounded-lg border border-dashed bg-[#181A1F] p-3.5 space-y-2.5 transition-opacity ${
                  resAudible ? 'border-[#383E4A]' : 'border-[#262932] opacity-60'
                }`}
              >
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-center">
                  <div className="xl:col-span-4 flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <button
                        type="button"
                        onClick={handleAuditionResidual}
                        title={isResSoloPlaying ? 'Stop Residual' : 'Play only Residual'}
                        aria-label={isResSoloPlaying ? 'Stop Residual' : 'Play only Residual'}
                        className={`w-9 h-9 rounded-md border inline-flex items-center justify-center shrink-0 transition-colors ${
                          isResSoloPlaying
                            ? 'border-amber-400 bg-amber-500 text-[#141518]'
                            : 'border-[#383E4A] bg-[#141518] text-[#F3F4F6] hover:border-amber-500/70 hover:text-amber-400'
                        }`}
                      >
                        {isResSoloPlaying ? (
                          <Square className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Play className="w-3.5 h-3.5 ml-0.5 fill-current" />
                        )}
                      </button>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className="w-2.5 h-2.5 rounded-sm shrink-0 bg-[#64748B]"
                            aria-hidden="true"
                          />
                          <span className="text-sm font-semibold text-[#D1D5DB] truncate">
                            Residual r(t) (separat)
                          </span>
                        </div>
                        <div className="text-[11px] text-[#6B7280] mt-0.5 truncate">
                          Nicht zugeordnete / mehrdeutige Energie (nicht in den 6 Ziel-Stems)
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setResidualSolo((v) => !v)}
                        aria-pressed={residualSolo}
                        title="Solo Residual"
                        className={`w-7 h-7 rounded text-xs font-bold border transition-colors ${
                          residualSolo
                            ? 'border-amber-400 bg-amber-500 text-[#141518]'
                            : 'border-[#383E4A] bg-[#141518] text-[#9CA3B2] hover:text-white'
                        }`}
                      >
                        S
                      </button>
                      <button
                        type="button"
                        onClick={() => setResidualMute((v) => !v)}
                        aria-pressed={residualMute}
                        title="Mute Residual"
                        className={`w-7 h-7 rounded text-xs font-bold border transition-colors ${
                          residualMute
                            ? 'border-rose-500 bg-rose-500/80 text-white'
                            : 'border-[#383E4A] bg-[#141518] text-[#9CA3B2] hover:text-white'
                        }`}
                      >
                        M
                      </button>
                    </div>
                  </div>

                  <div className="xl:col-span-5 space-y-1">
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label="Seek in Residual track"
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                        handleSeek(ratio * durationSec);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowRight') handleSeek(currentTime + 2);
                        if (e.key === 'ArrowLeft') handleSeek(currentTime - 2);
                      }}
                      className="h-11 rounded bg-[#141518] border border-[#262932] px-1.5 flex items-center gap-[1px] relative overflow-hidden cursor-pointer"
                    >
                      {res.waveformPeaks.map((pk, idx) => (
                        <div
                          key={idx}
                          className="flex-1 rounded-[1px] bg-[#64748B]"
                          style={{
                            height: `${Math.max(4, Math.round(pk * 88))}%`,
                            opacity: idx / Math.max(1, res.waveformPeaks.length) <= progressRatio ? 0.9 : 0.3,
                          }}
                        />
                      ))}
                      <div
                        className="absolute inset-y-0 w-[1.5px] bg-white/80 pointer-events-none"
                        style={{ left: `${progressRatio * 100}%` }}
                      />
                    </div>
                    <div className="h-1 rounded-full bg-[#141518] overflow-hidden">
                      <div
                        className="h-full bg-[#64748B] transition-all duration-75"
                        style={{ width: `${Math.round(residualLevel * 100)}%` }}
                      />
                    </div>
                  </div>

                  <div className="xl:col-span-3 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      {residualGain === 0 ? (
                        <VolumeX className="w-3.5 h-3.5 text-[#6B7280] shrink-0" />
                      ) : (
                        <Volume2 className="w-3.5 h-3.5 text-[#9CA3B2] shrink-0" />
                      )}
                      <input
                        type="range"
                        aria-label="Residual volume"
                        min={0}
                        max={1.5}
                        step={0.05}
                        value={residualGain}
                        onChange={(e) => setResidualGain(Number(e.target.value))}
                        className="w-14 accent-amber-500"
                      />
                    </div>

                    <div className="text-right font-mono text-[11px] leading-tight text-[#9CA3B2] shrink-0">
                      <div className="text-[#F3F4F6]">
                        {res.energyShareVsOriginalPct.toFixed(2)}% · {res.rmsDbfs} dB
                      </div>
                      <div className="text-[#6B7280]">
                        {typeof lowPct === 'number' && typeof midHighPct === 'number'
                          ? `Low ${lowPct}% · M/H ${midHighPct}%`
                          : `Pk ${res.peakDbfs} dB`}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={toggleResidualNativePreview}
                        title="Toggle native audio player for Residual"
                        aria-label="Native audio preview for Residual"
                        className={`h-8 w-8 rounded border inline-flex items-center justify-center transition-colors ${
                          residualPreviewUrl
                            ? 'border-amber-400 bg-amber-500/20 text-amber-300'
                            : 'border-[#383E4A] bg-[#22252C] text-[#9CA3B2] hover:text-white'
                        }`}
                      >
                        <Headphones className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadResidualWav('combined')}
                        title={`Download Residual (${bitDepth}-bit WAV)`}
                        aria-label="Download Residual WAV"
                        className="h-8 w-8 rounded border border-[#383E4A] bg-[#22252C] text-[#F3F4F6] hover:bg-[#2B303A] inline-flex items-center justify-center"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {(activeMeta.lowResidual || activeMeta.midHighResidual) && (
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#262932] text-[11px] text-[#9CA3B2]">
                    <span>Einzel-Export ({bitDepth}-bit WAV):</span>
                    {activeMeta.lowResidual && (
                      <button
                        type="button"
                        onClick={() => downloadResidualWav('low')}
                        className="px-2 py-0.5 rounded border border-[#383E4A] bg-[#22252C] text-[#D1D5DB] hover:bg-[#2B303A] inline-flex items-center gap-1"
                      >
                        <Download className="w-3 h-3" />
                        <span>Low-Residual ({activeMeta.diagnostics?.lowUnassignedEnergyPct ?? 0}%)</span>
                      </button>
                    )}
                    {activeMeta.midHighResidual && (
                      <button
                        type="button"
                        onClick={() => downloadResidualWav('midHigh')}
                        className="px-2 py-0.5 rounded border border-[#383E4A] bg-[#22252C] text-[#D1D5DB] hover:bg-[#2B303A] inline-flex items-center gap-1"
                      >
                        <Download className="w-3 h-3" />
                        <span>Mid/High-Residual ({activeMeta.diagnostics?.midHighAmbiguousEnergyPct ?? 0}%)</span>
                      </button>
                    )}
                  </div>
                )}

                {residualPreviewUrl && (
                  <div className="pt-2 border-t border-[#262932]">
                    <audio controls src={residualPreviewUrl} className="w-full h-9" />
                  </div>
                )}
              </section>
            );
          })()}

          {/* Collapsible Leakage Overview & Diagnostics */}
          {showLeakageMatrix && activeMeta?.leakageMatrix && (
            <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[#F3F4F6]">
                    Leakage-Übersicht &amp; Diagnose (6×6)
                  </h2>
                  <p className="text-[11px] text-[#9CA3B2]">
                    {activeMeta.leakageMatrix.mode === 'reference-based'
                      ? 'Reference-based Leakage: gemessen gegen echte isolierte Referenz-Stems.'
                      : 'Proxy-Envelope: Nur eine referenzfreie Hüllkurven-Näherung ohne Ground Truth — keine echte Leakage-, SIR- oder SDR-Messung.'}
                  </p>
                </div>
                <span className="px-2 py-0.5 rounded border border-[#383E4A] bg-[#141518] font-mono text-[10px] text-[#D1D5DB]">
                  {activeMeta.leakageMatrix.mode === 'reference-based'
                    ? 'reference-based'
                    : 'proxy-envelope (keine Ground Truth)'}
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead>
                    <tr className="text-[#9CA3B2] border-b border-[#262932]">
                      <th className="py-1.5 pr-2 text-left font-medium">Schätzung \ Vergleich</th>
                      {activeMeta.leakageMatrix.stemOrder.map((col) => (
                        <th key={col} className="py-1.5 px-2 text-right font-medium">
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {activeMeta.leakageMatrix.stemOrder.map((row, ri) => (
                      <tr key={row} className="border-b border-[#23262E]">
                        <td className="py-1.5 pr-2 text-[#D1D5DB]">{row}</td>
                        {activeMeta.leakageMatrix!.db[ri].map((val, ci) => {
                          const isValid = activeMeta.leakageMatrix!.valid[ri][ci];
                          return (
                            <td
                              key={`${row}-${ci}`}
                              className={`py-1.5 px-2 text-right ${
                                ri === ci ? 'text-amber-300 font-semibold' : 'text-[#9CA3B2]'
                              }`}
                            >
                              {isValid ? `${val.toFixed(1)} dB` : 'n/a'}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {activeMeta.diagnostics && (
                <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] font-mono text-[#9CA3B2] pt-1">
                  <span>Laufzeit: {activeMeta.diagnostics.processingTimeMs} ms</span>
                  {typeof activeMeta.diagnostics.estimatedPeakWorkingBytes === 'number' && (
                    <span>
                      Est. Peak RAM:{' '}
                      {(activeMeta.diagnostics.estimatedPeakWorkingBytes / (1024 * 1024)).toFixed(1)} MB
                    </span>
                  )}
                  {typeof activeMeta.diagnostics.detectedKickOnsets === 'number' && (
                    <span>Erkannte Kicks: {activeMeta.diagnostics.detectedKickOnsets}</span>
                  )}
                  <span>
                    Low-Residual: {activeMeta.diagnostics.lowUnassignedEnergyPct}% · Mid/High-Residual:{' '}
                    {activeMeta.diagnostics.midHighAmbiguousEnergyPct}%
                  </span>
                </div>
              )}

              <p className="text-[11px] text-[#6B7280]">
                Confidence-Werte in den Spuren sind ausschließlich DSP-basierte Heuristiken („Heuristische Confidence“), keine kalibrierten Wahrscheinlichkeiten und keine garantierte Trennqualität.
              </p>
            </section>
          )}

          <div className="rounded-md border border-[#262932] bg-[#181A1F] p-3.5 text-[11px] text-[#9CA3B2] space-y-1">
            <div>
              <strong className="text-[#D1D5DB]">Method:</strong> {result.methodSummary}
            </div>
            <div>{result.honestyNotice}</div>
          </div>
        </>
      )}
    </div>
  );
};
