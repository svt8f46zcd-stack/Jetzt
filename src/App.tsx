/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  AudioWaveform,
  FileSliders,
  FileText,
  HardDrive,
  Layers,
  LogIn,
  LogOut,
  Menu,
  Music,
  Plus,
  Scissors,
  X,
} from 'lucide-react';
import { useAuth } from './components/AuthContext';
import { TrackConfigForm } from './components/TrackConfigForm';

const AbletonPlanView = lazy(() =>
  import('./components/AbletonPlanView').then((module) => ({
    default: module.AbletonPlanView,
  }))
);
const DocAnalysisView = lazy(() =>
  import('./components/DocAnalysisView').then((module) => ({
    default: module.DocAnalysisView,
  }))
);
const MidiAnalysisView = lazy(() =>
  import('./components/MidiAnalysisView').then((module) => ({
    default: module.MidiAnalysisView,
  }))
);
const StemSeparatorView = lazy(() =>
  import('./components/StemSeparatorView').then((module) => ({
    default: module.StemSeparatorView,
  }))
);
const TrackAnalysisView = lazy(() =>
  import('./components/TrackAnalysisView').then((module) => ({
    default: module.TrackAnalysisView,
  }))
);
const UsbCdjView = lazy(() =>
  import('./components/UsbCdjView').then((module) => ({
    default: module.UsbCdjView,
  }))
);
import {
  DEFAULT_MIDI_DRUM_MAP,
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from './data/seeMeComingPreset';
import { authFetch } from './lib/firebase';
import type { DawEdition, TrackConfig } from './types/analysis';
import { DEFAULT_DAW_EDITION } from './utils/dawRegistry';
import { buildMidiProjectAnalysis } from './utils/midiExporter';
import {
  computeTimelineForConfig,
  exportPlanToMarkdown,
  generateAbletonPlan,
  migrateTrackConfig,
} from './utils/reconstruction';

type WorkspaceView =
  | 'configuration'
  | 'analysis'
  | 'stem-separation'
  | 'usb-cdj'
  | 'midi-analysis'
  | 'ableton-plan'
  | 'doc-analysis';

const STORAGE_KEY_PRESETS = 'trackspec_studio_presets_v1';
const STORAGE_KEY_ACTIVE = 'trackspec_studio_active_id_v1';

function loadSavedPresets(): TrackConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PRESETS);
    if (!raw) return [DEFAULT_SEE_ME_COMING_CONFIG];
    const parsed = JSON.parse(raw) as Array<Partial<TrackConfig> & { id: string }>;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [DEFAULT_SEE_ME_COMING_CONFIG];
    }
    const migrated = parsed.map((p) => {
      if (p.id === DEFAULT_SEE_ME_COMING_CONFIG.id) {
        return {
          ...DEFAULT_SEE_ME_COMING_CONFIG,
          ...migrateTrackConfig(p),
          audioInfo: {
            ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
            ...migrateTrackConfig(p).audioInfo,
            spectralMeta: DEFAULT_SEE_ME_COMING_CONFIG.audioInfo.spectralMeta,
            loudnessProvenance: 'Reference Preset' as const,
            provenance: 'Reference Preset' as const,
          },
        };
      }
      return migrateTrackConfig(p);
    });
    const hasDefault = migrated.some((p) => p.id === DEFAULT_SEE_ME_COMING_CONFIG.id);
    return hasDefault ? migrated : [DEFAULT_SEE_ME_COMING_CONFIG, ...migrated];
  } catch {
    return [DEFAULT_SEE_ME_COMING_CONFIG];
  }
}

function loadInitialActive(presets: TrackConfig[]): TrackConfig {
  try {
    const activeId = localStorage.getItem(STORAGE_KEY_ACTIVE);
    if (activeId) {
      const found = presets.find((p) => p.id === activeId);
      if (found) return found;
    }
  } catch {
    // ignore storage read error
  }
  return presets[0] ?? DEFAULT_SEE_ME_COMING_CONFIG;
}

function toSerializableConfig(p: TrackConfig): TrackConfig {
  return {
    ...p,
    audioInfo: {
      ...p.audioInfo,
      sourceUrl: p.audioInfo.sourceUrl?.startsWith('blob:')
        ? null
        : p.audioInfo.sourceUrl,
      // Keep serialized footprint reasonable if onset/event arrays are huge
      detectedOnsets: p.audioInfo.detectedOnsets?.slice(0, 2500),
      featureFrames: p.audioInfo.featureFrames?.slice(0, 1200),
      musicalAnalysis: p.audioInfo.musicalAnalysis
        ? {
            ...p.audioInfo.musicalAnalysis,
            kickProfile: {
              ...p.audioInfo.musicalAnalysis.kickProfile,
              events: p.audioInfo.musicalAnalysis.kickProfile.events.slice(0, 300),
            },
            percussionGroove: {
              ...p.audioInfo.musicalAnalysis.percussionGroove,
              events: p.audioInfo.musicalAnalysis.percussionGroove.events.slice(0, 400),
            },
          }
        : undefined,
    },
  };
}

function hydrateRemoteConfig(raw: Partial<TrackConfig> & { id: string }): TrackConfig {
  const migrated = migrateTrackConfig(raw);
  if (migrated.id === DEFAULT_SEE_ME_COMING_CONFIG.id) {
    return {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      ...migrated,
      audioInfo: {
        ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
        ...migrated.audioInfo,
        spectralMeta: DEFAULT_SEE_ME_COMING_CONFIG.audioInfo.spectralMeta,
        loudnessProvenance: 'Reference Preset' as const,
        provenance: 'Reference Preset' as const,
      },
    };
  }
  return migrated;
}

export default function App() {
  const { user, authReady, authError, isSigningIn, signIn, signOutUser, clearAuthError } = useAuth();
  const [savedPresets, setSavedPresets] = useState<TrackConfig[]>(() => loadSavedPresets());
  const [activeConfig, setActiveConfig] = useState<TrackConfig>(() =>
    loadInitialActive(loadSavedPresets())
  );
  const [draftConfig, setDraftConfig] = useState<TrackConfig>(() => activeConfig);
  const [stemSourceFile, setStemSourceFile] = useState<File | null>(null);
  const [activeView, setActiveView] = useState<WorkspaceView>('configuration');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [activeView]);

  // Load saved cloud projects when a user signs in
  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;
    const syncFromAccount = async () => {
      try {
        const res = await authFetch('/api/projects');
        if (!res.ok) return;
        const data = (await res.json()) as {
          projects?: Array<{ clientId: string; configJson: Partial<TrackConfig> & { id?: string } }>;
        };
        if (cancelled || !Array.isArray(data.projects) || data.projects.length === 0) return;

        const remoteConfigs = data.projects
          .filter((row) => row && row.configJson && typeof row.configJson === 'object')
          .map((row) =>
            hydrateRemoteConfig({
              ...row.configJson,
              id: row.clientId || row.configJson.id || `preset-${Date.now()}`,
            })
          );

        setSavedPresets((prev) => {
          const byId = new Map<string, TrackConfig>();
          byId.set(DEFAULT_SEE_ME_COMING_CONFIG.id, DEFAULT_SEE_ME_COMING_CONFIG);
          for (const item of prev) {
            byId.set(item.id, item);
          }
          for (const remote of remoteConfigs) {
            byId.set(remote.id, remote);
          }
          return Array.from(byId.values());
        });
      } catch {
        // Keep local projects intact on transient read error
      }
    };
    void syncFromAccount();
    return () => {
      cancelled = true;
    };
  }, [authReady, user]);

  // Persist presets & active config ID cleanly (strip transient blob URLs before saving)
  useEffect(() => {
    try {
      const serializable = savedPresets.map(toSerializableConfig);
      localStorage.setItem(STORAGE_KEY_PRESETS, JSON.stringify(serializable));
      localStorage.setItem(STORAGE_KEY_ACTIVE, activeConfig.id);
    } catch {
      // ignore quota errors
    }
  }, [savedPresets, activeConfig.id]);

  const timeline = useMemo(
    () => computeTimelineForConfig(activeConfig, SEE_ME_COMING_TIMELINE),
    [activeConfig]
  );

  const abletonPlan = useMemo(
    () => generateAbletonPlan(activeConfig, timeline),
    [activeConfig, timeline]
  );

  const midiAnalysis = useMemo(
    () => buildMidiProjectAnalysis(activeConfig, abletonPlan, timeline),
    [activeConfig, abletonPlan, timeline]
  );

  const syncProjectToAccount = (cfg: TrackConfig) => {
    if (!user) return;
    const payload = toSerializableConfig(cfg);
    void authFetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: payload.id,
        trackTitle: payload.trackTitle || 'Untitled Track',
        artistOrProject: payload.artistOrProject || '',
        bpm: payload.bpm,
        keyRoot: payload.keyRoot,
        keyScale: payload.keyScale,
        dawEdition: payload.dawEdition,
        configJson: payload,
      }),
    }).catch(() => {
      // Keep local save working seamlessly
    });
  };

  const upsertPreset = (cfg: TrackConfig): TrackConfig => {
    const isModifiedDefault =
      cfg.id === DEFAULT_SEE_ME_COMING_CONFIG.id &&
      cfg.trackTitle.trim() !== DEFAULT_SEE_ME_COMING_CONFIG.trackTitle;

    const finalCfg: TrackConfig = isModifiedDefault
      ? { ...cfg, id: `preset-${Date.now()}` }
      : cfg;

    setSavedPresets((prev) => {
      const idx = prev.findIndex((p) => p.id === finalCfg.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = finalCfg;
        return copy;
      }
      return [finalCfg, ...prev];
    });
    syncProjectToAccount(finalCfg);
    return finalCfg;
  };

  const handleApplyAndBuild = (cfg: TrackConfig) => {
    const stored = upsertPreset(cfg);
    setActiveConfig(stored);
    setDraftConfig(stored);
    setActiveView('ableton-plan');
  };

  const handleSavePresetOnly = (cfg: TrackConfig) => {
    const stored = upsertPreset(cfg);
    setActiveConfig(stored);
    setDraftConfig(stored);
  };

  const handleUpdateActiveConfig = (updated: TrackConfig) => {
    const stamped = { ...updated, updatedAt: new Date().toISOString() };
    const stored = upsertPreset(stamped);
    setActiveConfig(stored);
    setDraftConfig(stored);
  };

  const handleLoadPreset = (preset: TrackConfig) => {
    setActiveConfig(preset);
    setDraftConfig(preset);
  };

  const handleDeletePreset = (id: string) => {
    if (id === DEFAULT_SEE_ME_COMING_CONFIG.id) return;
    setSavedPresets((prev) => prev.filter((p) => p.id !== id));
    if (activeConfig.id === id) {
      setActiveConfig(DEFAULT_SEE_ME_COMING_CONFIG);
      setDraftConfig(DEFAULT_SEE_ME_COMING_CONFIG);
    }
    if (user) {
      void authFetch(`/api/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {
        // local delete already applied
      });
    }
  };

  const handleNewConfiguration = () => {
    const fresh: TrackConfig = {
      id: `preset-${Date.now()}`,
      trackTitle: '',
      artistOrProject: '',
      referenceNotes: '',
      bpm: 155,
      preRollSeconds: 0,
      timeSignature: '4/4',
      keyRoot: 'B',
      keyScale: 'Minor',
      gridSubdivision: '1/16 Straight',
      dawEdition: DEFAULT_DAW_EDITION,
      sampleRate: 48000,
      bitDepth: '24-bit',
      instrumentEngine: 'ableton-stock',
      kickStrategy: 'two-layer-tok-tail',
      masteringProfile: 'club-master',
      targetLufs: -8.0,
      truePeakCeiling: -1.0,
      strictnessMode: 'exact-reconstruction',
      includeReferenceAudioTrack: false,
      midiDrumMap: { ...DEFAULT_MIDI_DRUM_MAP },
      customTimeline: undefined,
      aiInterpretation: null,
      modules: {
        arrangement: true,
        'kick-bass': true,
        'drums-percussion': true,
        vocals: true,
        'synths-sounddesign': true,
        'automation-fx': true,
        'mastering-dynamics': true,
      },
      audioInfo: {
        fileName: 'No file uploaded (manual metadata mode)',
        sourceUrl: null,
        fileSizeBytes: 0,
        mimeType: 'audio/wav',
        durationSec: 240,
        sampleRate: 48000,
        channels: 2,
        peakDbfs: -1.0,
        samplePeakDbfs: -1.0,
        truePeakDbtp: null,
        rmsDbfs: -12.0,
        integratedLufs: null,
        loudnessRangeLu: null,
        loudnessProvenance: 'Not Measured',
        stereoCorrelation: 0.7,
        measurementSource: 'manual-metadata',
        provenance: 'Manually Configured',
        analyzedFullDuration: false,
        waveformPeaks: [],
        spectralBands: [],
        uploadedStems: [],
      },
      updatedAt: new Date().toISOString(),
    };
    setDraftConfig(fresh);
    setActiveView('configuration');
    setMobileMenuOpen(false);
  };

  const handleQuickExport = () => {
    const md = exportPlanToMarkdown(activeConfig, abletonPlan, timeline);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const slug =
      activeConfig.trackTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '') || 'track';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}_ableton_plan.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const navItems: Array<{
    id: WorkspaceView;
    label: string;
    icon: typeof FileSliders;
  }> = [
    { id: 'configuration', label: 'Configuration', icon: FileSliders },
    { id: 'analysis', label: 'Track Analysis', icon: AudioWaveform },
    { id: 'stem-separation', label: 'Stem Separation', icon: Scissors },
    { id: 'usb-cdj', label: 'USB / CDJ Prep', icon: HardDrive },
    { id: 'midi-analysis', label: 'MIDI Analysis', icon: Music },
    { id: 'ableton-plan', label: 'Ableton Plan', icon: Layers },
    { id: 'doc-analysis', label: 'Doc Analysis', icon: FileText },
  ];

  const viewTitle =
    activeView === 'configuration'
      ? 'Configuration'
      : activeView === 'analysis'
        ? 'Track Analysis'
        : activeView === 'stem-separation'
          ? 'Stem Separation'
          : activeView === 'usb-cdj'
            ? 'USB / CDJ Prep'
            : activeView === 'midi-analysis'
              ? 'MIDI Analysis'
              : activeView === 'doc-analysis'
                ? 'Doc Analysis'
                : 'Ableton Plan';

  return (
    <div className="min-h-screen bg-[#141518] text-[#F3F4F6] flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Sidebar (256px) */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 border-r border-[#2B2F38] bg-[#181A1F] flex flex-col transition-transform duration-150 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 px-5 border-b border-[#2B2F38] flex items-center justify-between shrink-0">
          <span className="font-display text-base font-bold tracking-tight text-[#F3F4F6] whitespace-nowrap">
            TrackSpec Studio
          </span>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation menu"
            className="lg:hidden h-8 w-8 inline-flex items-center justify-center rounded text-[#9CA3B2] hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav aria-label="Workspace navigation" className="p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveView(item.id);
                  setMobileMenuOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className={`w-full h-10 px-3 rounded-md flex items-center gap-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-[#22252C] text-amber-400'
                    : 'text-[#9CA3B2] hover:bg-[#1E2128] hover:text-[#F3F4F6]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="mt-4 px-3 pt-4 border-t border-[#262932] flex-1 overflow-y-auto">
          <div className="px-2 mb-2 flex items-center justify-between">
            <span className="text-xs font-medium text-[#9CA3B2]">Saved Tracks</span>
            <button
              type="button"
              onClick={handleNewConfiguration}
              aria-label="New track configuration"
              className="h-6 px-2 inline-flex items-center gap-1 rounded text-xs text-amber-400 hover:bg-amber-500/10 transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New</span>
            </button>
          </div>
          <ul className="space-y-1">
            {savedPresets.map((preset) => {
              const isCurrent = preset.id === activeConfig.id;
              return (
                <li key={preset.id}>
                  <button
                    type="button"
                    onClick={() => {
                      handleLoadPreset(preset);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full text-left px-2.5 py-2 rounded-md transition-colors ${
                      isCurrent
                        ? 'bg-[#22252C] text-[#F3F4F6]'
                        : 'text-[#9CA3B2] hover:bg-[#1E2128] hover:text-[#F3F4F6]'
                    }`}
                  >
                    <div className="text-xs font-medium truncate">
                      {preset.trackTitle || 'Untitled Track'}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-[#6B7280] mt-0.5 truncate">
                      {preset.bpm} BPM · {preset.keyRoot} {preset.keyScale}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="p-3 border-t border-[#262932] space-y-2.5">
          {authError && (
            <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-start justify-between gap-1.5">
              <span>{authError}</span>
              <button
                type="button"
                onClick={clearAuthError}
                aria-label="Dismiss sign-in error"
                className="text-rose-200/80 hover:text-white shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {user ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-[#262932] bg-[#141518] px-2.5 py-2">
              <div className="flex items-center gap-2 min-w-0">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="w-7 h-7 rounded-full object-cover shrink-0"
                  />
                ) : (
                  <div className="w-7 h-7 rounded-full bg-amber-500/20 text-amber-400 text-xs font-semibold flex items-center justify-center shrink-0">
                    {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#F3F4F6] truncate">
                    {user.displayName || 'Account'}
                  </div>
                  <div className="text-[11px] text-[#6B7280] truncate">
                    {user.email || 'Synced to your account'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void signOutUser()}
                title="Sign out"
                aria-label="Sign out"
                className="p-1.5 rounded text-[#9CA3B2] hover:text-white hover:bg-[#22252C] transition-colors shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void signIn()}
              disabled={isSigningIn || !authReady}
              className="w-full h-9 px-3 rounded-md border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#F3F4F6] hover:border-amber-500/60 hover:text-amber-400 disabled:opacity-50 inline-flex items-center justify-center gap-2 transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>{isSigningIn ? 'Signing in…' : 'Sign in with Google'}</span>
            </button>
          )}

          <div className="px-1 text-xs text-[#6B7280] font-mono tabular-nums">
            <div className="text-[#D1D5DB]">{activeConfig.dawEdition}</div>
            {abletonPlan.compatibility.maxTracks !== null ? (
              <div className="text-[11px] text-amber-400/90 mt-0.5">
                {abletonPlan.compatibility.requiredTracks}/{abletonPlan.compatibility.maxTracks} tracks (
                {abletonPlan.compatibility.audioTrackCount}A + {abletonPlan.compatibility.midiTrackCount}M)
              </div>
            ) : (
              <div className="text-[11px] text-[#9CA3B2] mt-0.5">
                {abletonPlan.compatibility.requiredTracks} tracks (
                {abletonPlan.compatibility.audioTrackCount}A + {abletonPlan.compatibility.midiTrackCount}M · unlimited)
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-4 sm:px-6 border-b border-[#2B2F38] bg-[#141518] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden h-9 w-9 inline-flex items-center justify-center rounded-md border border-[#2B2F38] bg-[#1B1D22] text-[#D1D5DB] hover:text-white shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>

            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-[#6B7280] hidden sm:inline whitespace-nowrap">
                Workspace
              </span>
              <span className="text-[#4B5262] hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="text-[#9CA3B2] truncate max-w-[160px] sm:max-w-[240px]">
                {activeConfig.trackTitle || 'Untitled Track'}
              </span>
              <span className="text-[#4B5262]" aria-hidden="true">
                /
              </span>
              <span className="font-medium text-[#F3F4F6] whitespace-nowrap">
                {viewTitle}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleQuickExport}
            className="h-9 px-3.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
          >
            Export Plan
          </button>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1320px] w-full mx-auto">
          <Suspense
            fallback={
              <div
                className="rounded-md border border-[#2B2F38] bg-[#181A1F] px-4 py-6 text-sm text-[#9CA3B2]"
                role="status"
                aria-live="polite"
              >
                Loading workspace view…
              </div>
            }
          >
          {activeView === 'configuration' && (
            <TrackConfigForm
              draft={draftConfig}
              onDraftChange={setDraftConfig}
              onApplyAndBuild={handleApplyAndBuild}
              onSavePresetOnly={handleSavePresetOnly}
              onResetToReference={() => {
                setActiveConfig(DEFAULT_SEE_ME_COMING_CONFIG);
                setDraftConfig(DEFAULT_SEE_ME_COMING_CONFIG);
              }}
              savedPresets={savedPresets}
              onLoadPreset={handleLoadPreset}
              onDeletePreset={handleDeletePreset}
            />
          )}

          {activeView === 'analysis' && (
            <TrackAnalysisView
              config={activeConfig}
              timeline={timeline}
              onEditConfig={() => {
                setDraftConfig(activeConfig);
                setActiveView('configuration');
              }}
              onUpdateConfig={handleUpdateActiveConfig}
            />
          )}

          {activeView === 'midi-analysis' && (
            <MidiAnalysisView
              config={activeConfig}
              midiAnalysis={midiAnalysis}
              onEditConfig={() => {
                setDraftConfig(activeConfig);
                setActiveView('configuration');
              }}
              onUpdateConfig={handleUpdateActiveConfig}
            />
          )}

          {activeView === 'ableton-plan' && (
            <AbletonPlanView
              config={activeConfig}
              plan={abletonPlan}
              timeline={timeline}
              midiAnalysis={midiAnalysis}
              onEditConfig={() => {
                setDraftConfig(activeConfig);
                setActiveView('configuration');
              }}
              onChangeEdition={(edition: DawEdition) =>
                handleUpdateActiveConfig({
                  ...activeConfig,
                  dawEdition: edition,
                })
              }
            />
          )}

          {activeView === 'stem-separation' && (
            <StemSeparatorView
              config={activeConfig}
              onUpdateConfig={handleUpdateActiveConfig}
              initialSourceFile={stemSourceFile}
            />
          )}

          {activeView === 'usb-cdj' && (
            <UsbCdjView
              baseConfig={activeConfig}
              onLoadTrackIntoStudio={(nextCfg) => {
                const stored = upsertPreset(nextCfg);
                setActiveConfig(stored);
                setDraftConfig(stored);
                setActiveView('analysis');
              }}
              onOpenTrackInStemSplit={(file) => {
                setStemSourceFile(file);
                setActiveView('stem-separation');
              }}
            />
          )}

          {activeView === 'doc-analysis' && <DocAnalysisView />}
          </Suspense>
        </main>
      </div>
    </div>
  );
}
