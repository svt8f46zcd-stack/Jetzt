import React, { useMemo, useState } from 'react';
import {
  Check,
  Edit3,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  SEE_ME_COMING_KICKS,
  SEE_ME_COMING_VOCALS,
} from '../data/seeMeComingPreset';
import type {
  AiTrackInterpretation,
  SectionCategory,
  TimelineSection,
  TrackConfig,
} from '../types/analysis';
import {
  formatTimecode,
  isSeeMeComingPreset,
  recalculateTimelineTimings,
} from '../utils/reconstruction';
import { WaveformPlayer } from './WaveformPlayer';

interface TrackAnalysisViewProps {
  config: TrackConfig;
  timeline: TimelineSection[];
  onEditConfig: () => void;
  onUpdateConfig: (updated: TrackConfig) => void;
}

const CATEGORY_FILTERS: Array<'All' | SectionCategory> = [
  'All',
  'Intro',
  'Break',
  'Build-up',
  'Drop',
  'Outro',
];

const EDITABLE_CATEGORIES: SectionCategory[] = [
  'Intro',
  'Break',
  'Build-up',
  'Drop',
  'Outro',
];

export const TrackAnalysisView: React.FC<TrackAnalysisViewProps> = ({
  config,
  timeline,
  onEditConfig,
  onUpdateConfig,
}) => {
  const [categoryFilter, setCategoryFilter] = useState<'All' | SectionCategory>('All');
  const [detailTab, setDetailTab] = useState<'spectral' | 'kicks' | 'vocals' | 'ai'>('spectral');
  const [seekTargetSec, setSeekTargetSec] = useState<number | null>(null);
  const [editingTimeline, setEditingTimeline] = useState(false);
  const [draftSections, setDraftSections] = useState<TimelineSection[]>(timeline);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const isPreset = isSeeMeComingPreset(config);
  const samplePeak = config.audioInfo.samplePeakDbfs ?? config.audioInfo.peakDbfs;

  const filteredTimeline =
    categoryFilter === 'All'
      ? timeline
      : timeline.filter((s) => s.category === categoryFilter);

  const onsetStats = useMemo(() => {
    const list = config.audioInfo.detectedOnsets ?? [];
    let kickCandidates = 0;
    let percussionCandidates = 0;
    let hatCandidates = 0;
    let maxTimeSec = 0;
    for (const o of list) {
      if (o.candidateClass === 'kick-candidate') kickCandidates++;
      else if (o.candidateClass === 'percussion-candidate') percussionCandidates++;
      else if (o.candidateClass === 'hat-candidate') hatCandidates++;
      if (o.timeSec > maxTimeSec) maxTimeSec = o.timeSec;
    }
    return {
      total: list.length,
      kickCandidates,
      percussionCandidates,
      hatCandidates,
      maxTimeSec,
    };
  }, [config.audioInfo.detectedOnsets]);

  const startEditingTimeline = () => {
    setDraftSections(timeline.map((s) => ({ ...s })));
    setEditingTimeline(true);
  };

  const updateDraftSection = (
    id: string,
    patch: Partial<TimelineSection>
  ) => {
    setDraftSections((prev) =>
      prev.map((sec) =>
        sec.id === id
          ? { ...sec, ...patch, timeStatus: 'Manually Configured' }
          : sec
      )
    );
  };

  const addDraftSection = () => {
    const active = draftSections.filter((s) => s.startBar > 0);
    const last = active[active.length - 1];
    const nextStartBar = last ? Math.round(last.startBar + last.lengthBars) : 1;
    setDraftSections((prev) => [
      ...prev,
      {
        id: `custom-sec-${Date.now()}`,
        name: `Section ${active.length + 1}`,
        category: 'Drop',
        startBar: nextStartBar,
        lengthBars: 8,
        startSec: 0,
        endSec: 0,
        durationSec: 0,
        lufs: null,
        timeStatus: 'Manually Configured',
        summary: 'User-defined arrangement section',
      },
    ]);
  };

  const saveEditedTimeline = () => {
    const recalculated = recalculateTimelineTimings(
      draftSections,
      config.bpm,
      config.preRollSeconds,
      config.timeSignature,
      config.audioInfo.durationSec
    );
    onUpdateConfig({
      ...config,
      customTimeline: recalculated,
    });
    setEditingTimeline(false);
  };

  const resetCustomTimeline = () => {
    onUpdateConfig({
      ...config,
      customTimeline: undefined,
    });
    setEditingTimeline(false);
  };

  const runGeminiInterpretation = async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const frames = config.audioInfo.featureFrames ?? [];
      const stride = Math.max(1, Math.ceil(frames.length / 48));
      const energyContour = frames.filter((_, idx) => idx % stride === 0).slice(0, 48);

      const res = await fetch('/api/analyze-track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackTitle: config.trackTitle,
          bpm: config.bpm,
          preRollSeconds: config.preRollSeconds,
          durationSec: config.audioInfo.durationSec,
          keyLabel: `${config.keyRoot} ${config.keyScale}`,
          dawEdition: config.dawEdition,
          referenceNotes: config.referenceNotes,
          measurementSource: config.audioInfo.measurementSource,
          spectralBands: config.audioInfo.spectralBands,
          timeline,
          onsetStats,
          loudness: {
            integratedLufs: config.audioInfo.integratedLufs ?? null,
            loudnessRangeLu: config.audioInfo.loudnessRangeLu ?? null,
            samplePeakDbfs: samplePeak,
            truePeakDbtp: config.audioInfo.truePeakDbtp ?? null,
            stereoCorrelation: config.audioInfo.stereoCorrelation,
          },
          energyContour,
        }),
      });

      const data = (await res.json()) as {
        interpretation?: AiTrackInterpretation;
        error?: string;
      };
      if (!res.ok || !data.interpretation) {
        throw new Error(data.error || `Server responded with status ${res.status}`);
      }

      onUpdateConfig({
        ...config,
        aiInterpretation: data.interpretation,
      });
    } catch (err) {
      setAiError(
        err instanceof Error
          ? err.message
          : 'Optional Gemini track interpretation request failed.'
      );
    } finally {
      setAiLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            {config.trackTitle}
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2]">
            {config.artistOrProject || 'Technical Audio Analysis'} · Provenance:{' '}
            <span className="text-amber-400 font-medium">
              {config.audioInfo.provenance ??
                (isPreset
                  ? 'Reference Preset'
                  : config.audioInfo.measurementSource === 'web-audio-decoded'
                    ? 'Measured DSP'
                    : 'Manually Configured')}
            </span>
          </p>
        </div>
        <button
          type="button"
          onClick={onEditConfig}
          className="h-9 px-3.5 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#E5E7EB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
        >
          Edit Configuration
        </button>
      </div>

      {/* 4-Column Flat Metric Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 rounded-lg border border-[#2B2F38] bg-[#1B1D22] divide-y lg:divide-y-0 lg:divide-x divide-[#262932]">
        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Exact Duration</div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {formatTimecode(config.audioInfo.durationSec)}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            Pre-roll {config.preRollSeconds.toFixed(3)} s
            {config.audioInfo.analyzedFullDuration ? ' · 100% analyzed' : ''}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Tempo &amp; Downbeat</div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {config.bpm.toFixed(2)} BPM
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono">
            {config.audioInfo.tempoAnalysis
              ? config.audioInfo.tempoAnalysis.primaryBpm > 0
                ? `Detected ${config.audioInfo.tempoAnalysis.primaryBpm.toFixed(2)} BPM (${Math.round(
                    config.audioInfo.tempoAnalysis.confidence * 100
                  )}% · +${config.audioInfo.tempoAnalysis.downbeatOffsetSec.toFixed(3)}s)`
                : 'No reliable tempo detected'
              : `${config.timeSignature} · ${config.gridSubdivision}`}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Tonality &amp; Key Estimate</div>
          <div className="mt-1 text-lg font-semibold text-[#F3F4F6]">
            {config.keyRoot} {config.keyScale}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280]">
            {config.audioInfo.keyEstimate
              ? config.audioInfo.keyEstimate.provenance === 'Not Measured'
                ? 'No reliable audio key detected'
                : `${config.audioInfo.keyEstimate.provenance}: ${config.audioInfo.keyEstimate.root} ${config.audioInfo.keyEstimate.scale} (${Math.round(
                    config.audioInfo.keyEstimate.confidence * 100
                  )}%)`
              : 'Manually Configured'}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">
            Loudness &amp; Peaks ({config.audioInfo.loudnessProvenance ?? 'Not Measured'})
          </div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {typeof config.audioInfo.integratedLufs === 'number'
              ? `${config.audioInfo.integratedLufs.toFixed(1)} LUFS`
              : 'Not Measured'}
            {typeof config.audioInfo.loudnessRangeLu === 'number' && (
              <span className="text-xs text-[#9CA3B2] ml-1.5">
                LRA {config.audioInfo.loudnessRangeLu.toFixed(1)} LU
              </span>
            )}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            SP {samplePeak.toFixed(2)} dBFS · TP{' '}
            {typeof config.audioInfo.truePeakDbtp === 'number'
              ? `${config.audioInfo.truePeakDbtp.toFixed(2)} dBTP`
              : 'N/A'}{' '}
            · Corr {config.audioInfo.stereoCorrelation.toFixed(2)}
          </div>
        </div>
      </div>

      {/* Playable Waveform */}
      <WaveformPlayer
        audioInfo={config.audioInfo}
        timeline={timeline}
        seekTargetSec={seekTargetSec}
        onSeekHandled={() => setSeekTargetSec(null)}
      />

      {/* Arrangement Timeline Table (with inline editing support) */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-[#262932]">
          <div>
            <h2 className="text-base font-semibold text-[#F3F4F6]">
              Arrangement &amp; Section Timeline
            </h2>
            <p className="text-xs text-[#9CA3B2] mt-0.5">
              {editingTimeline
                ? 'Edit section names, categories, start bars, and lengths. Saving updates the MIDI markers and Ableton locators.'
                : 'Click any section row to seek the audio transport to its exact downbeat.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!editingTimeline && (
              <div
                role="group"
                aria-label="Filter arrangement sections"
                className="flex flex-wrap items-center gap-1 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
              >
                {CATEGORY_FILTERS.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategoryFilter(cat)}
                    aria-pressed={categoryFilter === cat}
                    className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                      categoryFilter === cat
                        ? 'bg-[#262A34] text-amber-400'
                        : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            )}

            {editingTimeline ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={addDraftSection}
                  className="h-8 px-2.5 inline-flex items-center gap-1 rounded border border-[#2B2F38] bg-[#141518] text-xs text-[#D1D5DB] hover:text-white"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Section</span>
                </button>
                {config.customTimeline && (
                  <button
                    type="button"
                    onClick={resetCustomTimeline}
                    className="h-8 px-2.5 inline-flex items-center gap-1 rounded border border-[#2B2F38] bg-[#141518] text-xs text-[#9CA3B2] hover:text-white"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset Auto</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditingTimeline(false)}
                  className="h-8 px-2.5 rounded text-xs text-[#9CA3B2] hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveEditedTimeline}
                  className="h-8 px-3 inline-flex items-center gap-1 rounded bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Save Sections</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={startEditingTimeline}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C]"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit Sections</span>
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          {editingTimeline ? (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#262932] text-xs font-medium text-[#9CA3B2] bg-[#181A1F]">
                  <th className="py-2.5 px-4">Label</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3">Start Bar</th>
                  <th className="py-2.5 px-3">Length (Bars)</th>
                  <th className="py-2.5 px-3">Notes</th>
                  <th className="py-2.5 px-3 text-right">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262932] text-xs">
                {draftSections.map((sec) => (
                  <tr key={sec.id}>
                    <td className="py-2 px-4">
                      <input
                        type="text"
                        value={sec.name}
                        onChange={(e) => updateDraftSection(sec.id, { name: e.target.value })}
                        className="w-full min-w-[160px] h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 text-xs text-[#F3F4F6]"
                      />
                    </td>
                    <td className="py-2 px-3">
                      <select
                        value={sec.category}
                        onChange={(e) =>
                          updateDraftSection(sec.id, {
                            category: e.target.value as SectionCategory,
                          })
                        }
                        className="h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 text-xs text-[#F3F4F6]"
                      >
                        {EDITABLE_CATEGORIES.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2 px-3">
                      <input
                        type="number"
                        min={0}
                        step={1}
                        disabled={sec.startBar === 0}
                        value={sec.startBar}
                        onChange={(e) =>
                          updateDraftSection(sec.id, {
                            startBar: Math.max(1, Number(e.target.value) || 1),
                          })
                        }
                        className="w-20 h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 font-mono text-xs text-[#F3F4F6] disabled:opacity-50"
                      />
                    </td>
                    <td className="py-2 px-3">
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        disabled={sec.startBar === 0}
                        value={sec.lengthBars}
                        onChange={(e) =>
                          updateDraftSection(sec.id, {
                            lengthBars: Math.max(0.5, Number(e.target.value) || 4),
                          })
                        }
                        className="w-20 h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 font-mono text-xs text-[#F3F4F6] disabled:opacity-50"
                      />
                    </td>
                    <td className="py-2 px-3">
                      <input
                        type="text"
                        value={sec.summary}
                        onChange={(e) =>
                          updateDraftSection(sec.id, { summary: e.target.value })
                        }
                        className="w-full min-w-[200px] h-8 rounded border border-[#2B2F38] bg-[#141518] px-2 text-xs text-[#D1D5DB]"
                      />
                    </td>
                    <td className="py-2 px-3 text-right">
                      {sec.startBar !== 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setDraftSections((prev) => prev.filter((x) => x.id !== sec.id))
                          }
                          aria-label={`Delete section ${sec.name}`}
                          className="p-1.5 text-[#9CA3B2] hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#262932] text-xs font-medium text-[#9CA3B2] bg-[#181A1F]">
                  <th className="py-2.5 px-4">Section</th>
                  <th className="py-2.5 px-3 text-right">Bars</th>
                  <th className="py-2.5 px-3 text-right">Start</th>
                  <th className="py-2.5 px-3 text-right">End</th>
                  <th className="py-2.5 px-3 text-right">Duration</th>
                  <th className="py-2.5 px-3 text-right">Level</th>
                  <th className="py-2.5 px-3">Provenance</th>
                  <th className="py-2.5 px-4">Technical Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262932] text-sm">
                {filteredTimeline.map((sec) => (
                  <tr
                    key={sec.id}
                    onClick={() => setSeekTargetSec(sec.startSec)}
                    className="hover:bg-[#22252C] cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 px-4 font-medium text-[#F3F4F6] whitespace-nowrap">
                      {sec.name}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sec.startBar === 0 ? 'Pre' : `${sec.startBar} (${sec.lengthBars}b)`}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-amber-400 whitespace-nowrap">
                      {formatTimecode(sec.startSec)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#9CA3B2] whitespace-nowrap">
                      {formatTimecode(sec.endSec)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sec.durationSec.toFixed(3)} s
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sec.lufs !== null ? sec.lufs.toFixed(1) : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-xs text-[#9CA3B2] whitespace-nowrap">
                      {sec.timeStatus}
                      {typeof sec.confidence === 'number' && (
                        <span className="ml-1 font-mono text-[#6B7280]">
                          ({Math.round(sec.confidence * 100)}%)
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-xs text-[#9CA3B2] max-w-md">
                      {sec.summary}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Deep Inspection Sub-Tabs */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-[#262932]">
          <h2 className="text-base font-semibold text-[#F3F4F6]">
            Spectral, Onsets, Stems &amp; Optional AI Interpretation
          </h2>
          <div
            role="tablist"
            aria-label="Detailed analysis tabs"
            className="flex flex-wrap items-center gap-1 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
          >
            {(
              [
                { id: 'spectral', label: '6-Band Spectrum' },
                { id: 'kicks', label: isPreset ? 'Kick Microstructure' : 'Candidate Onsets' },
                { id: 'vocals', label: isPreset ? 'Vocal Cues' : 'Vocals & Stems' },
                { id: 'ai', label: 'AI Interpretation' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={detailTab === tab.id}
                onClick={() => setDetailTab(tab.id)}
                className={`px-3 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  detailTab === tab.id
                    ? 'bg-[#262A34] text-amber-400'
                    : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab 1: Multi-Resolution 6-Band Spectrum */}
        {detailTab === 'spectral' && (
          <div className="p-4 space-y-4">
            {config.audioInfo.spectralMeta && (
              <div className="rounded-md border border-[#262932] bg-[#141518] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#9CA3B2]">
                <span>
                  <strong className="text-[#E5E7EB]">Method:</strong>{' '}
                  {config.audioInfo.spectralMeta.methodLabel}
                </span>
                <span className="font-mono tabular-nums text-[#D1D5DB]">
                  Low FFT: {config.audioInfo.spectralMeta.lowBandFftSize}pt (
                  {config.audioInfo.spectralMeta.lowBandResolutionHz} Hz/bin) · High FFT:{' '}
                  {config.audioInfo.spectralMeta.highBandFftSize}pt (
                  {config.audioInfo.spectralMeta.highBandResolutionHz} Hz/bin) ·{' '}
                  {config.audioInfo.spectralMeta.provenance}
                </span>
              </div>
            )}

            {config.audioInfo.spectralBands.length === 0 ? (
              <p className="text-sm text-[#9CA3B2] py-6 text-center">
                No spectral measurements yet. Upload an audio file in Configuration to compute real multi-resolution Mid/Side FFT bands.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#262932] text-xs font-medium text-[#9CA3B2]">
                      <th className="py-2 pr-4">Band</th>
                      <th className="py-2 px-3">Range</th>
                      <th className="py-2 px-3 text-right">Mid (dB)</th>
                      <th className="py-2 px-3 text-right">Side (dB)</th>
                      <th className="py-2 px-3 text-right">S/M Ratio</th>
                      <th className="py-2 px-3 w-40">Relative Mid Energy</th>
                      <th className="py-2 px-3">Provenance</th>
                      <th className="py-2 pl-3">Observation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262932] text-sm">
                    {config.audioInfo.spectralBands.map((b) => {
                      const barPct = Math.max(8, Math.min(100, ((b.midDb + 40) / 34) * 100));
                      return (
                        <tr key={b.id}>
                          <td className="py-2.5 pr-4 font-medium text-[#F3F4F6] whitespace-nowrap">
                            {b.label}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-xs tabular-nums text-[#9CA3B2] whitespace-nowrap">
                            {b.rangeHz}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#F3F4F6]">
                            {b.midDb.toFixed(1)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-[#9CA3B2]">
                            {b.sideDb.toFixed(1)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-xs tabular-nums text-amber-400">
                            {b.smRatioDb.toFixed(1)} dB
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="h-2 w-full rounded bg-[#141518] overflow-hidden">
                              <div
                                className="h-full rounded bg-amber-500"
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-xs text-[#9CA3B2] whitespace-nowrap">
                            {b.provenance ?? (isPreset ? 'Reference Preset' : 'Measured DSP')}
                          </td>
                          <td className="py-2.5 pl-3 text-xs text-[#9CA3B2]">{b.note}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Kicks (Reference Preset ONLY) OR Candidate Onsets (Custom Audio) */}
        {detailTab === 'kicks' && (
          <div className="p-4 space-y-4">
            {isPreset ? (
              <>
                <p className="text-xs text-[#9CA3B2]">
                  Provenance: <strong className="text-amber-400">Reference Preset</strong> — curated 4-kick microstructure breakdown for the &ldquo;See Me Coming&rdquo; reference track.
                </p>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {SEE_ME_COMING_KICKS.map((kick) => (
                    <div
                      key={kick.id}
                      className="rounded-md border border-[#262932] bg-[#141518] p-4 space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold text-[#F3F4F6]">{kick.name}</h3>
                          <p className="text-xs text-[#9CA3B2] mt-0.5">
                            {kick.sections} · Sampled at{' '}
                            <span className="font-mono">{kick.timestamp}</span>
                          </p>
                        </div>
                        <span className="font-mono text-xs tabular-nums text-amber-400 whitespace-nowrap">
                          {kick.bodyPeakDb.toFixed(1)} dB peak
                        </span>
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-xs border-y border-[#262932] py-2">
                        <div>
                          <span className="text-[#9CA3B2]">Fundamental: </span>
                          <span className="font-mono text-[#E5E7EB]">{kick.fundamentalHz}</span>
                        </div>
                        <div>
                          <span className="text-[#9CA3B2]">Tok Peak: </span>
                          <span className="font-mono text-[#E5E7EB]">{kick.tokPeakHz}</span>
                        </div>
                        <div className="col-span-2">
                          <span className="text-[#9CA3B2]">Stereo S/M: </span>
                          <span className="font-mono text-[#E5E7EB]">{kick.stereoSmDb}</span>
                        </div>
                      </div>

                      <table className="w-full text-xs font-mono tabular-nums">
                        <thead>
                          <tr className="text-[#6B7280] border-b border-[#22252C]">
                            <th className="py-1 text-left">Slice (ms)</th>
                            <th className="py-1 text-right">RMS</th>
                            <th className="py-1 text-right">Low Pk</th>
                            <th className="py-1 text-right">Mid Pk</th>
                            <th className="py-1 text-right">Sub/Bas %</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1E2128] text-[#D1D5DB]">
                          {kick.slices.map((sl) => (
                            <tr key={sl.windowMs}>
                              <td className="py-1">{sl.windowMs}</td>
                              <td className="py-1 text-right">{sl.rmsDb.toFixed(1)} dB</td>
                              <td className="py-1 text-right">{sl.lowPeakHz} Hz</td>
                              <td className="py-1 text-right">{sl.midPeakHz} Hz</td>
                              <td className="py-1 text-right">
                                {sl.subPct}% / {sl.bassPct}%
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              </>
            ) : onsetStats.total > 0 ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="text-xs text-[#9CA3B2]">Kick Candidates</div>
                    <div className="mt-1 text-lg font-mono font-semibold text-amber-400">
                      {onsetStats.kickCandidates}
                    </div>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="text-xs text-[#9CA3B2]">Percussion Candidates</div>
                    <div className="mt-1 text-lg font-mono font-semibold text-[#F3F4F6]">
                      {onsetStats.percussionCandidates}
                    </div>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="text-xs text-[#9CA3B2]">Hat Candidates</div>
                    <div className="mt-1 text-lg font-mono font-semibold text-[#F3F4F6]">
                      {onsetStats.hatCandidates}
                    </div>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="text-xs text-[#9CA3B2]">Last Detected Onset</div>
                    <div className="mt-1 text-lg font-mono font-semibold text-emerald-400">
                      {formatTimecode(onsetStats.maxTimeSec)}
                    </div>
                  </div>
                </div>
                <p className="text-xs text-[#9CA3B2]">
                  Provenance: <strong className="text-amber-400">Audio-Detected</strong> — multi-band spectral flux candidate transients detected across the entire recording (unquantized raw timestamps preserved; mapped to musical beats in MIDI Analysis).
                </p>
                <div className="overflow-x-auto rounded border border-[#262932]">
                  <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-[#262932] bg-[#181A1F] text-[#9CA3B2]">
                        <th className="py-2 px-3">Raw Time</th>
                        <th className="py-2 px-3">Band</th>
                        <th className="py-2 px-3">Candidate Class</th>
                        <th className="py-2 px-3 text-right">Strength</th>
                        <th className="py-2 px-3 text-right">Confidence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#262932]">
                      {(config.audioInfo.detectedOnsets ?? []).slice(0, 20).map((o, idx) => (
                        <tr
                          key={`${o.timeSec}-${o.band}-${idx}`}
                          onClick={() => setSeekTargetSec(o.timeSec)}
                          className="hover:bg-[#22252C] cursor-pointer"
                        >
                          <td className="py-1.5 px-3 text-amber-400">
                            {formatTimecode(o.timeSec)}
                          </td>
                          <td className="py-1.5 px-3 text-[#D1D5DB]">{o.band}</td>
                          <td className="py-1.5 px-3 text-[#F3F4F6]">{o.candidateClass}</td>
                          <td className="py-1.5 px-3 text-right text-[#D1D5DB]">
                            {o.strength.toFixed(2)}
                          </td>
                          <td className="py-1.5 px-3 text-right text-[#9CA3B2]">
                            {Math.round(o.confidence * 100)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <p className="text-sm text-[#9CA3B2] py-6 text-center">
                No audio-detected onsets available yet. Upload an audio recording in Configuration to extract multi-band kick, percussion, and hat candidates.
              </p>
            )}
          </div>
        )}

        {/* Tab 3: Vocals (Reference Preset ONLY) & Uploaded Stems */}
        {detailTab === 'vocals' && (
          <div className="p-4 space-y-4">
            {isPreset ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#262932] text-xs font-medium text-[#9CA3B2] bg-[#181A1F]">
                      <th className="py-2.5 px-4">Timestamp</th>
                      <th className="py-2.5 px-3">Provenance</th>
                      <th className="py-2.5 px-3">Transcription / Chop</th>
                      <th className="py-2.5 px-4">Observed Processing</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262932] text-sm">
                    {SEE_ME_COMING_VOCALS.map((v) => (
                      <tr key={v.timeRange}>
                        <td className="py-2.5 px-4 font-mono text-xs tabular-nums text-amber-400 whitespace-nowrap">
                          {v.timeRange}
                        </td>
                        <td className="py-2.5 px-3 text-xs text-[#9CA3B2] whitespace-nowrap">
                          {v.status}
                        </td>
                        <td className="py-2.5 px-3 text-xs text-[#F3F4F6] font-medium">
                          {v.lyric}
                        </td>
                        <td className="py-2.5 px-4 text-xs text-[#9CA3B2]">{v.processing}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-md border border-[#262932] bg-[#141518] p-4 text-xs text-[#9CA3B2] leading-relaxed">
                  <strong className="text-[#F3F4F6]">Stereo-Mix Limitation:</strong> Local DSP
                  does not fabricate lyric transcriptions or claim vocal stem separation from a
                  full stereo mix. Upload a pre-separated vocal stem in Configuration for measured
                  stem analysis, or run optional Gemini AI Interpretation for arrangement cue
                  hypotheses.
                </div>

                {(config.audioInfo.uploadedStems?.length ?? 0) > 0 && (
                  <div className="overflow-x-auto rounded border border-[#262932]">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#262932] bg-[#181A1F] text-[#9CA3B2]">
                          <th className="py-2 px-3">Role</th>
                          <th className="py-2 px-3">Stem File</th>
                          <th className="py-2 px-3 text-right">ITU LUFS</th>
                          <th className="py-2 px-3 text-right">Sample / True Peak</th>
                          <th className="py-2 px-3 text-right">Onsets</th>
                          <th className="py-2 px-3 text-right">Corr</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#262932] font-mono tabular-nums">
                        {config.audioInfo.uploadedStems!.map((st) => (
                          <tr key={st.id}>
                            <td className="py-2 px-3 text-amber-400 uppercase">{st.role}</td>
                            <td className="py-2 px-3 font-sans text-[#F3F4F6]">{st.fileName}</td>
                            <td className="py-2 px-3 text-right text-[#D1D5DB]">
                              {st.integratedLufs !== null
                                ? `${st.integratedLufs.toFixed(1)} LUFS`
                                : 'N/A'}
                            </td>
                            <td className="py-2 px-3 text-right text-[#D1D5DB]">
                              {st.samplePeakDbfs.toFixed(1)} /{' '}
                              {st.truePeakDbtp !== null ? `${st.truePeakDbtp.toFixed(1)}` : 'N/A'}
                            </td>
                            <td className="py-2 px-3 text-right text-[#D1D5DB]">{st.onsetCount}</td>
                            <td className="py-2 px-3 text-right text-[#9CA3B2]">
                              {st.stereoCorrelation.toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Tab 4: Optional Server-Side Gemini AI Track Interpretation */}
        {detailTab === 'ai' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#262932] bg-[#141518] p-4">
              <div className="max-w-2xl">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  <h3 className="text-sm font-semibold text-[#F3F4F6]">
                    Optional Gemini AI Track Interpretation (Server-Side)
                  </h3>
                </div>
                <p className="text-xs text-[#9CA3B2] mt-1 leading-relaxed">
                  Sends only DSP summary metrics, spectral balance, onset stats, and energy
                  contour to the server-side Gemini endpoint. Results are strictly labeled{' '}
                  <strong className="text-amber-400">AI-Suggested</strong> and never replace
                  DSP measurements or claim stem separation.
                </p>
              </div>
              <button
                type="button"
                disabled={aiLoading}
                onClick={runGeminiInterpretation}
                className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>
                  {aiLoading ? 'Interpreting Track...' : 'Run Gemini AI Interpretation'}
                </span>
              </button>
            </div>

            {aiError && (
              <div
                role="alert"
                className="rounded-md border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
              >
                {aiError}
              </div>
            )}

            {config.aiInterpretation ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9CA3B2] border-b border-[#262932] pb-2">
                  <span>
                    Provenance:{' '}
                    <strong className="text-amber-400">
                      {config.aiInterpretation.provenance}
                    </strong>{' '}
                    · Model: <span className="font-mono">{config.aiInterpretation.model}</span>
                  </span>
                  <span className="text-[#6B7280]">{config.aiInterpretation.disclaimer}</span>
                </div>

                <p className="text-sm text-[#E5E7EB] leading-relaxed">
                  {config.aiInterpretation.overallSummary}
                </p>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="font-semibold text-[#F3F4F6] mb-1">Kick Behavior</div>
                    <p className="text-[#9CA3B2] leading-relaxed">
                      {config.aiInterpretation.kickBehavior}
                    </p>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="font-semibold text-[#F3F4F6] mb-1">Bass &amp; Rumble</div>
                    <p className="text-[#9CA3B2] leading-relaxed">
                      {config.aiInterpretation.bassRumbleBehavior}
                    </p>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="font-semibold text-[#F3F4F6] mb-1">Percussion Entries</div>
                    <p className="text-[#9CA3B2] leading-relaxed">
                      {config.aiInterpretation.percussionEntries}
                    </p>
                  </div>
                  <div className="rounded border border-[#262932] bg-[#141518] p-3">
                    <div className="font-semibold text-[#F3F4F6] mb-1">
                      Synths, Atmosphere &amp; Transitions
                    </div>
                    <p className="text-[#9CA3B2] leading-relaxed">
                      {config.aiInterpretation.synthAtmosphere}{' '}
                      {config.aiInterpretation.transitionsAndFills}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-[#6B7280] text-center py-4">
                No AI interpretation generated yet for this track. Click &ldquo;Run Gemini AI
                Interpretation&rdquo; above if you want AI-Suggested structural hypotheses.
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
