import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Headphones,
  Pause,
  Play,
  RotateCcw,
  Sliders,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { LayerReviewOverride, TrackConfig } from '../types/analysis';
import { DEFAULT_MIDI_DRUM_MAP } from '../data/seeMeComingPreset';
import {
  AbAudioEngine,
  type AbPlaybackMode,
  type LayerMixerState,
} from '../utils/abAudioEngine';
import type { MidiProjectAnalysis } from '../utils/midiExporter';
import { formatTimecode } from '../utils/reconstruction';

interface AbReviewPanelProps {
  config: TrackConfig;
  midiAnalysis: MidiProjectAnalysis;
  onUpdateConfig: (updated: TrackConfig) => void;
}

const DEFAULT_OVERRIDE: LayerReviewOverride = {
  confidenceThreshold: 0,
  classificationMode: 'auto',
};

export const AbReviewPanel: React.FC<AbReviewPanelProps> = ({
  config,
  midiAnalysis,
  onUpdateConfig,
}) => {
  const engineRef = useRef<AbAudioEngine | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [abMode, setAbMode] = useState<AbPlaybackMode>(
    config.audioInfo.sourceUrl ? 'mix' : 'midi'
  );
  const [origGain, setOrigGain] = useState(0.68);
  const [midiGain, setMidiGain] = useState(0.84);
  const [audioStatus, setAudioStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>(
    config.audioInfo.sourceUrl ? 'loading' : 'unavailable'
  );
  const [audioLoadError, setAudioLoadError] = useState<string | null>(null);
  const [layerStates, setLayerStates] = useState<Record<string, LayerMixerState>>({});

  const drumMap = config.midiDrumMap ?? DEFAULT_MIDI_DRUM_MAP;
  const totalDurationSec = Math.max(
    midiAnalysis.audioDurationSec,
    midiAnalysis.totalMidiDurationSec,
    1
  );

  // Initialize default mixer states when tracks change
  useEffect(() => {
    setLayerStates((prev) => {
      const next: Record<string, LayerMixerState> = { ...prev };
      for (const tr of midiAnalysis.tracks) {
        if (!next[tr.id]) {
          next[tr.id] = { muted: false, solo: false, gain: 0.85 };
        }
      }
      return next;
    });
  }, [midiAnalysis.tracks]);

  // Mount & dispose Web Audio A/B Engine
  useEffect(() => {
    const engine = new AbAudioEngine();
    engineRef.current = engine;
    engine.setTimeUpdateCallback((sec, playing) => {
      setCurrentTimeSec(sec);
      setIsPlaying(playing);
    });
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // Load original audio URL whenever sourceUrl changes
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    let cancelled = false;
    if (!config.audioInfo.sourceUrl) {
      setAudioStatus('unavailable');
      setAudioLoadError(null);
      setAbMode('midi');
      void engine.loadOriginalAudio(null);
      return;
    }

    setAudioStatus('loading');
    setAudioLoadError(null);
    void engine.loadOriginalAudio(config.audioInfo.sourceUrl).then((res) => {
      if (cancelled) return;
      if (res.loaded) {
        setAudioStatus('ready');
      } else {
        setAudioStatus('unavailable');
        setAudioLoadError(res.error ?? 'Reference audio unavailable');
      }
    });

    return () => {
      cancelled = true;
    };
  }, [config.audioInfo.sourceUrl]);

  // Keep engine synced with latest MIDI tracks, drum map, A/B mode & layer gains
  useEffect(() => {
    engineRef.current?.setMidiProject(midiAnalysis, drumMap);
  }, [midiAnalysis, drumMap]);

  useEffect(() => {
    engineRef.current?.setMode(abMode);
  }, [abMode]);

  useEffect(() => {
    engineRef.current?.setMasterBalances(origGain, midiGain);
  }, [origGain, midiGain]);

  useEffect(() => {
    engineRef.current?.setLayerStates(layerStates);
  }, [layerStates]);

  const handleTogglePlay = async () => {
    const engine = engineRef.current;
    if (!engine) return;
    if (isPlaying) {
      engine.pause();
      setIsPlaying(false);
    } else {
      await engine.play();
      setIsPlaying(true);
    }
  };

  const handleStop = () => {
    engineRef.current?.stop();
    setIsPlaying(false);
    setCurrentTimeSec(0);
  };

  const handleSeek = async (sec: number) => {
    setCurrentTimeSec(sec);
    await engineRef.current?.seek(sec);
  };

  const toggleMute = (trackId: string) => {
    setLayerStates((prev) => {
      const cur = prev[trackId] ?? { muted: false, solo: false, gain: 0.85 };
      return { ...prev, [trackId]: { ...cur, muted: !cur.muted } };
    });
  };

  const toggleSolo = (trackId: string) => {
    setLayerStates((prev) => {
      const cur = prev[trackId] ?? { muted: false, solo: false, gain: 0.85 };
      return { ...prev, [trackId]: { ...cur, solo: !cur.solo } };
    });
  };

  const setTrackGain = (trackId: string, gain: number) => {
    setLayerStates((prev) => {
      const cur = prev[trackId] ?? { muted: false, solo: false, gain: 0.85 };
      return { ...prev, [trackId]: { ...cur, gain } };
    });
  };

  const updateLayerOverride = (
    trackId: string,
    patch: Partial<LayerReviewOverride>
  ) => {
    const existing = config.layerReviewOverrides ?? {};
    const cur = existing[trackId] ?? DEFAULT_OVERRIDE;
    onUpdateConfig({
      ...config,
      layerReviewOverrides: {
        ...existing,
        [trackId]: { ...cur, ...patch },
      },
    });
  };

  const resetAllOverrides = () => {
    onUpdateConfig({
      ...config,
      preserveMicrotiming: true,
      layerReviewOverrides: {},
    });
    setLayerStates((prev) => {
      const reset: Record<string, LayerMixerState> = {};
      for (const k of Object.keys(prev)) {
        reset[k] = { muted: false, solo: false, gain: 0.85 };
      }
      return reset;
    });
  };

  const activeSectionName = useMemo(() => {
    const secPerBeat = 60 / Math.max(20, midiAnalysis.bpm);
    for (let i = midiAnalysis.sections.length - 1; i >= 0; i--) {
      const s = midiAnalysis.sections[i];
      if (currentTimeSec >= s.midiBeat * secPerBeat - 0.05) {
        return s.name;
      }
    }
    return midiAnalysis.sections[0]?.name ?? 'Pre-Roll';
  }, [midiAnalysis.sections, midiAnalysis.bpm, currentTimeSec]);

  const anyOverridesActive =
    config.preserveMicrotiming === false ||
    Object.values(config.layerReviewOverrides ?? {}).some(
      (o) => o.confidenceThreshold > 0 || o.classificationMode !== 'auto'
    );

  return (
    <div className="space-y-6" data-testid="ab-review-panel">
      {/* Transport & A/B Switcher */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262932] pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Headphones className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                Synchronized A/B Review Player
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#9CA3B2]">
              Compare the original audio against synthesized MIDI reconstruction layers with sample-aligned pre-roll ({midiAnalysis.preRollSeconds.toFixed(3)} s).
            </p>
          </div>

          {/* 3-Way A/B Mode Switcher */}
          <div
            role="group"
            aria-label="A/B Monitoring Mode"
            className="inline-flex rounded-md border border-[#2B2F38] bg-[#141518] p-0.5"
          >
            {(
              [
                ['original', 'A · Original Audio'],
                ['midi', 'B · MIDI Reconstruction'],
                ['mix', 'A+B · Synced Mix'],
              ] as const
            ).map(([modeKey, label]) => {
              const disabled = modeKey === 'original' && audioStatus === 'unavailable';
              const active = abMode === modeKey;
              return (
                <button
                  key={modeKey}
                  type="button"
                  disabled={disabled}
                  onClick={() => setAbMode(modeKey)}
                  className={`h-8 px-3 rounded text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                    active
                      ? 'bg-amber-500 text-[#141518] font-semibold'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Playhead Controls & Level Sliders */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center">
          <div className="lg:col-span-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleTogglePlay()}
              data-testid="ab-play-toggle"
              className="h-10 px-4 inline-flex items-center gap-2 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap"
            >
              {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              <span>{isPlaying ? 'Pause' : 'Play A/B'}</span>
            </button>
            <button
              type="button"
              onClick={handleStop}
              aria-label="Stop playback"
              className="h-10 w-10 inline-flex items-center justify-center rounded-md border border-[#2B2F38] bg-[#141518] text-[#D1D5DB] hover:bg-[#22252C] transition-colors"
            >
              <Square className="w-3.5 h-3.5" />
            </button>
            <div className="ml-1 min-w-0">
              <div className="text-sm font-mono font-semibold tabular-nums text-[#F3F4F6]">
                {formatTimecode(currentTimeSec)}
              </div>
              <div className="text-[11px] text-amber-400/90 truncate">{activeSectionName}</div>
            </div>
          </div>

          <div className="lg:col-span-5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#9CA3B2]">
              <span>Timeline Scrubber</span>
              <span>
                {formatTimecode(currentTimeSec)} / {formatTimecode(totalDurationSec)}
              </span>
            </div>
            <input
              type="range"
              aria-label="Playback position"
              min={0}
              max={totalDurationSec}
              step={0.1}
              value={currentTimeSec}
              onChange={(e) => void handleSeek(Number(e.target.value))}
              className="w-full accent-amber-500 cursor-pointer"
            />
            {audioStatus === 'loading' && (
              <div className="text-[11px] text-[#9CA3B2]">
                Decoding reference audio buffer for sample-accurate A/B sync…
              </div>
            )}
            {audioStatus === 'unavailable' && (
              <div className="text-[11px] text-amber-400/90">
                {audioLoadError
                  ? `Reference audio not loaded (${audioLoadError}). MIDI-only auditioning is active.`
                  : 'Manual metadata mode (no audio file loaded). Upload audio in Configuration for A/B audio comparison; MIDI preview is active.'}
              </div>
            )}
          </div>

          <div className="lg:col-span-4 grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="flex items-center justify-between text-[11px] text-[#9CA3B2]">
                <span>Original (A)</span>
                <span className="font-mono tabular-nums">{Math.round(origGain * 100)}%</span>
              </span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={origGain}
                disabled={audioStatus === 'unavailable'}
                onChange={(e) => setOrigGain(Number(e.target.value))}
                className="w-full accent-amber-500 disabled:opacity-40"
              />
            </label>
            <label className="block space-y-1">
              <span className="flex items-center justify-between text-[11px] text-[#9CA3B2]">
                <span>MIDI Synth (B)</span>
                <span className="font-mono tabular-nums">{Math.round(midiGain * 100)}%</span>
              </span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={midiGain}
                onChange={(e) => setMidiGain(Number(e.target.value))}
                className="w-full accent-amber-500"
              />
            </label>
          </div>
        </div>

        {/* Section Quick-Jump Bar */}
        <div className="pt-2 border-t border-[#262932] space-y-2">
          <div className="flex items-center justify-between text-xs text-[#9CA3B2]">
            <span>Jump to Arrangement Section</span>
            <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-[#D1D5DB]">
              <input
                type="checkbox"
                checked={config.preserveMicrotiming !== false}
                onChange={(e) =>
                  onUpdateConfig({ ...config, preserveMicrotiming: e.target.checked })
                }
                className="accent-amber-500 rounded"
              />
              <span>Preserve Measurable Microtiming</span>
            </label>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {midiAnalysis.sections.map((sec) => {
              const secTime = (sec.midiBeat * 60) / Math.max(20, midiAnalysis.bpm);
              const isActive = activeSectionName === sec.name;
              return (
                <button
                  key={`${sec.name}-${sec.startBar}`}
                  type="button"
                  onClick={() => void handleSeek(secTime)}
                  className={`px-2.5 py-1.5 rounded text-xs font-mono tabular-nums transition-colors border ${
                    isActive
                      ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                      : 'border-[#2B2F38] bg-[#141518] text-[#D1D5DB] hover:bg-[#22252C]'
                  }`}
                >
                  <span className="font-sans font-medium">{sec.name}</span>{' '}
                  <span className="text-[#9CA3B2]">B{sec.startBar} · {formatTimecode(secTime)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Reconstructed Layers Mixer + Confidence & Classification Review Controls */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
        <div className="p-4 border-b border-[#262932] flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Sliders className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                Reconstructed MIDI Layers &amp; Classification Controls
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#9CA3B2]">
              Solo or mute individual layers in real time, and adjust per-layer confidence thresholds or timing classification modes. Changes immediately update MIDI generation and export.
            </p>
          </div>

          {anyOverridesActive && (
            <button
              type="button"
              onClick={resetAllOverrides}
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Overrides</span>
            </button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#262932] bg-[#181A1F] text-xs font-medium text-[#9CA3B2]">
                <th className="py-2.5 px-4">Layer</th>
                <th className="py-2.5 px-3">Solo / Mute</th>
                <th className="py-2.5 px-3">Monitor Level</th>
                <th className="py-2.5 px-3">Events</th>
                <th className="py-2.5 px-3">Confidence Threshold</th>
                <th className="py-2.5 px-4">Classification Mode</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262932] text-xs">
              {midiAnalysis.tracks.map((tr) => {
                const mix = layerStates[tr.id] ?? { muted: false, solo: false, gain: 0.85 };
                const override = config.layerReviewOverrides?.[tr.id] ?? DEFAULT_OVERRIDE;
                return (
                  <tr key={tr.id} className="hover:bg-[#22252C]">
                    <td className="py-3 px-4">
                      <div className="font-mono font-medium text-[#F3F4F6]">{tr.name}</div>
                      <div className="text-[11px] text-[#9CA3B2] mt-0.5">
                        {tr.sourceStatus} · {Math.round(tr.confidence * 100)}% avg conf · {tr.quantizeGrid}
                      </div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => toggleSolo(tr.id)}
                          aria-pressed={mix.solo}
                          aria-label={`Solo ${tr.name}`}
                          className={`h-7 w-7 rounded text-xs font-mono font-semibold border transition-colors ${
                            mix.solo
                              ? 'border-amber-500 bg-amber-500 text-[#141518]'
                              : 'border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6]'
                          }`}
                        >
                          S
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleMute(tr.id)}
                          aria-pressed={mix.muted}
                          aria-label={`Mute ${tr.name}`}
                          className={`h-7 w-7 rounded text-xs font-mono font-semibold border transition-colors ${
                            mix.muted
                              ? 'border-rose-500 bg-rose-500/20 text-rose-300'
                              : 'border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6]'
                          }`}
                        >
                          M
                        </button>
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2 min-w-[120px]">
                        {mix.muted ? (
                          <VolumeX className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5 text-[#9CA3B2] shrink-0" />
                        )}
                        <input
                          type="range"
                          aria-label={`Volume for ${tr.name}`}
                          min={0}
                          max={1}
                          step={0.05}
                          value={mix.gain}
                          onChange={(e) => setTrackGain(tr.id, Number(e.target.value))}
                          className="w-24 accent-amber-500"
                        />
                      </div>
                    </td>
                    <td className="py-3 px-3 font-mono tabular-nums text-[#F3F4F6] whitespace-nowrap">
                      {tr.noteCount}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2 min-w-[140px]">
                        <input
                          type="range"
                          aria-label={`Confidence threshold for ${tr.name}`}
                          min={0}
                          max={0.9}
                          step={0.05}
                          value={override.confidenceThreshold}
                          onChange={(e) =>
                            updateLayerOverride(tr.id, {
                              confidenceThreshold: Number(e.target.value),
                            })
                          }
                          className="w-24 accent-amber-500"
                        />
                        <span className="font-mono tabular-nums text-[#D1D5DB] w-9 text-right">
                          {Math.round(override.confidenceThreshold * 100)}%
                        </span>
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <select
                        aria-label={`Classification mode for ${tr.name}`}
                        value={override.classificationMode}
                        onChange={(e) =>
                          updateLayerOverride(tr.id, {
                            classificationMode: e.target
                              .value as LayerReviewOverride['classificationMode'],
                          })
                        }
                        className="h-8 px-2 rounded border border-[#2B2F38] bg-[#141518] text-xs text-[#F3F4F6] focus:outline-none focus:border-amber-500"
                      >
                        <option value="auto">Auto (DSP Profile)</option>
                        <option value="preserve-microtiming">Preserve Microtiming</option>
                        <option value="quantize-grid">Quantize to Grid</option>
                        <option value="strict-detected">Strict Detected Only</option>
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
