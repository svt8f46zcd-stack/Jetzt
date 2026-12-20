import React, { useRef, useState } from 'react';
import {
  AudioLines,
  Check,
  FileAudio,
  Layers,
  RotateCcw,
  Save,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AnalysisModuleId,
  BitDepthOption,
  DawEdition,
  GridSubdivision,
  InstrumentEngine,
  KeyEstimate,
  KickLayerStrategy,
  MasteringProfile,
  MidiDrumMap,
  ReconstructionStrictness,
  SampleRateOption,
  StemAnalysisEntry,
  TempoAnalysisResult,
  TimeSignatureOption,
  TrackConfig,
  ValidationErrors,
} from '../types/analysis';
import {
  DEFAULT_MIDI_DRUM_MAP,
  DEFAULT_SEE_ME_COMING_CONFIG,
} from '../data/seeMeComingPreset';
import {
  inspectUploadedAudioFile,
  inspectUploadedStemFile,
} from '../utils/audioInspector';
import {
  getDawProfile,
  getDevicesForEdition,
  LIVE_12_EDITIONS,
} from '../utils/dawRegistry';
import { midiNumberToName } from '../utils/midiExporter';
import {
  ALL_MODULE_META,
  formatFileSize,
  formatTimecode,
  hasValidationErrors,
  MASTERING_PLAN_DISCLAIMER,
  MASTERING_PROFILES,
  validateTrackConfig,
} from '../utils/reconstruction';

interface TrackConfigFormProps {
  draft: TrackConfig;
  onDraftChange: (next: TrackConfig) => void;
  onApplyAndBuild: (config: TrackConfig) => void;
  onSavePresetOnly: (config: TrackConfig) => void;
  onResetToReference: () => void;
  savedPresets: TrackConfig[];
  onLoadPreset: (preset: TrackConfig) => void;
  onDeletePreset: (id: string) => void;
}

const KEY_ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KEY_SCALES: Array<TrackConfig['keyScale']> = ['Minor', 'Major', 'Phrygian', 'Dorian'];
const DAW_EDITIONS: DawEdition[] = [
  'Ableton Live 12 Lite',
  'Ableton Live 12 Standard',
  'Ableton Live 12 Suite',
  'Ableton Live 11 Suite',
];
const SAMPLE_RATES: SampleRateOption[] = [44100, 48000, 96000];
const BIT_DEPTHS: BitDepthOption[] = ['16-bit', '24-bit', '32-bit float'];
const TIME_SIGNATURES: TimeSignatureOption[] = ['4/4', '3/4', '6/8'];
const GRID_SUBDIVISIONS: GridSubdivision[] = ['1/16 Straight', '1/16 Swing', '1/8 Triplet'];
const CEILING_PRESETS = [-3.0, -1.0, -0.3];
const STEM_ROLES: Array<{ id: StemAnalysisEntry['role']; label: string }> = [
  { id: 'kick', label: 'Kick' },
  { id: 'bass', label: 'Bass / Rumble' },
  { id: 'drums', label: 'Drums / Tops' },
  { id: 'vocals', label: 'Vocals' },
  { id: 'synths', label: 'Synths / Screech' },
  { id: 'other', label: 'FX / Other' },
];

export const TrackConfigForm: React.FC<TrackConfigFormProps> = ({
  draft,
  onDraftChange,
  onApplyAndBuild,
  onSavePresetOnly,
  onResetToReference,
  savedPresets,
  onLoadPreset,
  onDeletePreset,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stemInputRef = useRef<HTMLInputElement | null>(null);
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [isDragging, setIsDragging] = useState(false);
  const [isInspecting, setIsInspecting] = useState(false);
  const [isInspectingStem, setIsInspectingStem] = useState(false);
  const [stemRole, setStemRole] = useState<StemAnalysisEntry['role']>('kick');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [detectedTempo, setDetectedTempo] = useState<TempoAnalysisResult | null>(null);
  const [detectedKey, setDetectedKey] = useState<KeyEstimate | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [manualAudioEdit, setManualAudioEdit] = useState(false);
  const [showDrumMap, setShowDrumMap] = useState(false);

  const dawProfile = getDawProfile(draft.dawEdition);
  const drumMap = draft.midiDrumMap ?? DEFAULT_MIDI_DRUM_MAP;

  const updateField = <K extends keyof TrackConfig>(key: K, value: TrackConfig[K]) => {
    const next = { ...draft, [key]: value };
    onDraftChange(next);
    if (Object.keys(errors).length > 0) {
      setErrors(validateTrackConfig(next));
    }
    if (saveNotice) setSaveNotice(null);
  };

  const updateDrumMapKey = (key: keyof MidiDrumMap, midiVal: number) => {
    const clamped = Math.max(0, Math.min(127, Math.round(midiVal) || 0));
    updateField('midiDrumMap', { ...drumMap, [key]: clamped });
  };

  const applyMasteringProfile = (profile: MasteringProfile) => {
    const preset = MASTERING_PROFILES[profile];
    const next: TrackConfig = {
      ...draft,
      masteringProfile: profile,
      targetLufs: profile === 'custom' ? draft.targetLufs : preset.targetLufs,
      truePeakCeiling: profile === 'custom' ? draft.truePeakCeiling : preset.truePeakCeiling,
    };
    onDraftChange(next);
    if (Object.keys(errors).length > 0) {
      setErrors(validateTrackConfig(next));
    }
  };

  const toggleModule = (id: AnalysisModuleId) => {
    const nextModules = { ...draft.modules, [id]: !draft.modules[id] };
    updateField('modules', nextModules);
  };

  const setModulePreset = (preset: 'all' | 'core') => {
    if (preset === 'all') {
      updateField('modules', {
        arrangement: true,
        'kick-bass': true,
        'drums-percussion': true,
        vocals: true,
        'synths-sounddesign': true,
        'automation-fx': true,
        'mastering-dynamics': true,
      });
    } else {
      updateField('modules', {
        arrangement: true,
        'kick-bass': true,
        'drums-percussion': true,
        vocals: false,
        'synths-sounddesign': false,
        'automation-fx': true,
        'mastering-dynamics': true,
      });
    }
  };

  const processAudioFile = async (file: File) => {
    setUploadError(null);
    setDetectedTempo(null);
    setDetectedKey(null);
    setIsInspecting(true);
    try {
      const result = await inspectUploadedAudioFile(file);
      const inferredTitle =
        !draft.trackTitle.trim() ||
        draft.trackTitle === DEFAULT_SEE_ME_COMING_CONFIG.trackTitle
          ? file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim()
          : draft.trackTitle;
      const nextSampleRate: SampleRateOption =
        result.audioInfo.sampleRate === 96000
          ? 96000
          : result.audioInfo.sampleRate === 44100
            ? 44100
            : 48000;

      // Preserve manually configured BPM & pre-roll — ask user before applying detected values!
      const updated: TrackConfig = {
        ...draft,
        id:
          draft.id === DEFAULT_SEE_ME_COMING_CONFIG.id
            ? `preset-${Date.now()}`
            : draft.id,
        trackTitle: inferredTitle || draft.trackTitle,
        sampleRate: nextSampleRate,
        customTimeline: undefined,
        aiInterpretation: null,
        audioInfo: {
          ...result.audioInfo,
          uploadedStems: draft.audioInfo.uploadedStems ?? [],
        },
      };
      onDraftChange(updated);
      setDetectedTempo(result.tempoAnalysis.primaryBpm > 0 ? result.tempoAnalysis : null);
      setDetectedKey(result.keyEstimate.scale === 'Unknown' ? null : result.keyEstimate);
      setSaveNotice(
        `Full-length DSP analysis complete for "${file.name}" (${formatTimecode(
          result.audioInfo.durationSec
        )}, ${result.audioInfo.detectedOnsets?.length ?? 0} candidate onsets). Any measured tempo/key is shown below; manual settings remain unchanged until confirmed.`
      );
    } catch {
      const fallback: TrackConfig = {
        ...draft,
        audioInfo: {
          ...draft.audioInfo,
          fileName: file.name,
          sourceUrl: URL.createObjectURL(file),
          fileSizeBytes: file.size,
          mimeType: file.type || 'audio/unknown',
          measurementSource: 'manual-metadata',
          provenance: 'Manually Configured',
          integratedLufs: null,
          truePeakDbtp: null,
          loudnessProvenance: 'Not Measured',
          spectralBands: [],
          waveformPeaks: [],
        },
      };
      onDraftChange(fallback);
      setUploadError(
        'Audio codec could not be decoded in browser Web Audio; file metadata was attached and can be edited manually below.'
      );
    } finally {
      setIsInspecting(false);
    }
  };

  const processStemFile = async (file: File) => {
    setIsInspectingStem(true);
    setUploadError(null);
    try {
      const stem = await inspectUploadedStemFile(file, stemRole);
      const nextStems = [...(draft.audioInfo.uploadedStems ?? []), stem];
      updateField('audioInfo', { ...draft.audioInfo, uploadedStems: nextStems });
      setSaveNotice(
        `Analyzed separated ${stem.role} stem "${file.name}" (${stem.onsetCount} onsets, ${
          stem.integratedLufs !== null ? `${stem.integratedLufs.toFixed(1)} LUFS` : 'LUFS N/A'
        }).`
      );
    } catch {
      setUploadError('Could not decode uploaded stem audio in browser Web Audio.');
    } finally {
      setIsInspectingStem(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void processAudioFile(file);
    e.target.value = '';
  };

  const handleStemFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void processStemFile(file);
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void processAudioFile(file);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validateTrackConfig(draft);
    setErrors(validation);
    if (hasValidationErrors(validation)) return;
    onApplyAndBuild({
      ...draft,
      trackTitle: draft.trackTitle.trim(),
      updatedAt: new Date().toISOString(),
    });
  };

  const handleSaveOnly = () => {
    const validation = validateTrackConfig(draft);
    setErrors(validation);
    if (hasValidationErrors(validation)) return;
    const stamped: TrackConfig = {
      ...draft,
      trackTitle: draft.trackTitle.trim(),
      updatedAt: new Date().toISOString(),
    };
    onSavePresetOnly(stamped);
    setSaveNotice(`Saved configuration "${stamped.trackTitle}" to local workspace.`);
  };

  const enabledModulesCount = Object.values(draft.modules).filter(Boolean).length;
  const samplePeak = draft.audioInfo.samplePeakDbfs ?? draft.audioInfo.peakDbfs;

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6">
      {/* Intro Heading Row */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            Track Analysis &amp; Ableton Reconstruction Configuration
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2] max-w-2xl">
            Configure track metadata, run full-length DSP inspection on uploaded audio or pre-separated stems, and target Ableton Live 12 Lite, Standard, or Suite.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              onResetToReference();
              setErrors({});
              setDetectedTempo(null);
              setDetectedKey(null);
              setUploadError(null);
              setSaveNotice('Restored reference preset "See Me Coming".');
            }}
            className="h-9 px-3.5 inline-flex items-center gap-2 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Load See Me Coming</span>
          </button>
        </div>
      </div>

      {saveNotice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-300"
        >
          <Check className="w-4 h-4 shrink-0" />
          <span>{saveNotice}</span>
        </div>
      )}

      {hasValidationErrors(errors) && (
        <div
          role="alert"
          className="rounded-md border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
        >
          Please fix the highlighted configuration errors before generating the reconstruction plan.
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN (7/12): Track Info, Audio Upload, Tempo & Key, Scope */}
        <div className="xl:col-span-7 space-y-6">
          {/* 1. Track Metadata & Audio Upload */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 border-b border-[#262932] pb-3">
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                1. Track Identity &amp; Audio Source
              </h2>
              <span className="text-xs font-mono text-amber-400 whitespace-nowrap">
                Provenance: {draft.audioInfo.provenance ?? (
                  draft.audioInfo.measurementSource === 'reference-dsp'
                    ? 'Reference Preset'
                    : draft.audioInfo.measurementSource === 'web-audio-decoded'
                      ? 'Measured DSP'
                      : 'Manually Configured'
                )}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="track-title"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Track Title <span className="text-amber-400">*</span>
                </label>
                <input
                  id="track-title"
                  name="trackTitle"
                  type="text"
                  required
                  value={draft.trackTitle}
                  onChange={(e) => updateField('trackTitle', e.target.value)}
                  placeholder="e.g. Warehouse Hammer 158"
                  aria-invalid={Boolean(errors.trackTitle)}
                  aria-describedby={errors.trackTitle ? 'track-title-error' : undefined}
                  className={`w-full h-10 rounded-md border px-3 text-sm bg-[#141518] text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:ring-2 focus:ring-amber-500/70 ${
                    errors.trackTitle ? 'border-rose-500' : 'border-[#2B2F38]'
                  }`}
                />
                {errors.trackTitle && (
                  <p id="track-title-error" role="alert" className="mt-1 text-xs text-rose-400">
                    {errors.trackTitle}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="artist-project"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Artist / Project Reference
                </label>
                <input
                  id="artist-project"
                  name="artistOrProject"
                  type="text"
                  value={draft.artistOrProject}
                  onChange={(e) => updateField('artistOrProject', e.target.value)}
                  placeholder="e.g. Industrial Hard Techno / 156 BPM"
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="reference-notes"
                className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
              >
                Analysis &amp; Mix Notes
              </label>
              <textarea
                id="reference-notes"
                rows={2}
                value={draft.referenceNotes}
                onChange={(e) => updateField('referenceNotes', e.target.value)}
                placeholder="Notes on kick switches, stereo imaging, vocal cues, or transition resets..."
                className="w-full rounded-md border border-[#2B2F38] bg-[#141518] px-3 py-2 text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
              />
            </div>

            {/* Audio File Upload Zone */}
            <div>
              <span className="block text-xs font-medium text-[#D1D5DB] mb-1.5">
                Full-Length Audio File Upload &amp; DSP Inspection
              </span>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={`rounded-md border border-dashed p-4 transition-colors ${
                  isDragging
                    ? 'border-amber-500 bg-amber-500/10'
                    : 'border-[#383E4A] bg-[#141518]'
                }`}
              >
                <input
                  ref={fileInputRef}
                  id="audio-file-input"
                  type="file"
                  accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a"
                  onChange={handleFileChange}
                  className="sr-only"
                />
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-10 w-10 rounded-md bg-[#22252C] border border-[#2B2F38] flex items-center justify-center text-amber-400 shrink-0">
                      <FileAudio className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-[#F3F4F6] truncate">
                        {isInspecting
                          ? 'Analyzing full recording (BS.1770 LUFS, 16k/2k FFT, spectral flux, tempo)...'
                          : draft.audioInfo.fileName}
                      </p>
                      <p className="text-xs text-[#9CA3B2] font-mono tabular-nums mt-0.5">
                        {formatTimecode(draft.audioInfo.durationSec)} ·{' '}
                        {draft.audioInfo.sampleRate.toLocaleString()} Hz ·{' '}
                        {draft.audioInfo.channels === 2
                          ? 'Stereo'
                          : `${draft.audioInfo.channels} ch`}{' '}
                        · {formatFileSize(draft.audioInfo.fileSizeBytes)}
                        {draft.audioInfo.analyzedFullDuration ? ' · Full Duration' : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isInspecting}
                      className="h-9 px-3.5 inline-flex items-center gap-2 rounded-md border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Upload Audio File</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setManualAudioEdit((v) => !v)}
                      className="h-9 px-3 rounded-md text-xs font-medium text-[#9CA3B2] hover:text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0"
                    >
                      {manualAudioEdit ? 'Hide Edit' : 'Edit Info'}
                    </button>
                  </div>
                </div>

                {uploadError && (
                  <p role="alert" className="mt-3 text-xs text-amber-300">
                    {uploadError}
                  </p>
                )}

                {/* Detected Tempo & Key Confirmation Banner (NEVER auto-overwrites manual BPM) */}
                {(detectedTempo || detectedKey) && (
                  <div className="mt-3 space-y-2.5 border-t border-[#262932] pt-3 text-xs text-[#D1D5DB]">
                    {detectedTempo && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-[#9CA3B2]">Audio-Detected Tempo: </span>
                          <strong className="font-mono text-amber-400">
                            {detectedTempo.primaryBpm.toFixed(2)} BPM
                          </strong>
                          <span className="text-[#9CA3B2] font-mono">
                            {' '}
                            ({Math.round(detectedTempo.confidence * 100)}% conf · downbeat{' '}
                            {detectedTempo.downbeatOffsetSec.toFixed(3)} s)
                          </span>
                          <span className="ml-1.5 text-[#6B7280]">
                            — manual BPM ({draft.bpm}) retained until confirmed
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {detectedTempo.candidates.map((cand) => (
                            <button
                              key={`${cand.relation}-${cand.bpm}`}
                              type="button"
                              onClick={() => {
                                updateField('bpm', cand.bpm);
                                setSaveNotice(
                                  `Confirmed tempo ${cand.bpm.toFixed(2)} BPM (${cand.relation}).`
                                );
                              }}
                              className="px-2.5 py-1 rounded bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 font-mono transition-colors"
                            >
                              Use {cand.bpm.toFixed(2)} ({cand.relation})
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => {
                              updateField('preRollSeconds', detectedTempo.downbeatOffsetSec);
                              setSaveNotice(
                                `Applied detected downbeat offset ${detectedTempo.downbeatOffsetSec.toFixed(3)} s.`
                              );
                            }}
                            className="px-2.5 py-1 rounded border border-[#383E4A] bg-[#22252C] text-[#D1D5DB] hover:text-white font-mono transition-colors"
                          >
                            Use Offset {detectedTempo.downbeatOffsetSec.toFixed(3)}s
                          </button>
                          <button
                            type="button"
                            onClick={() => setDetectedTempo(null)}
                            className="px-2 py-1 rounded text-[#9CA3B2] hover:text-white"
                          >
                            Keep Manual
                          </button>
                        </div>
                      </div>
                    )}

                    {detectedKey && detectedKey.scale !== 'Unknown' && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-[#9CA3B2]">Audio-Detected Key: </span>
                          <strong className="text-amber-400">
                            {detectedKey.root} {detectedKey.scale}
                          </strong>
                          <span className="text-[#9CA3B2] font-mono">
                            {' '}
                            ({Math.round(detectedKey.confidence * 100)}% conf · {detectedKey.method})
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              if (detectedKey.scale === 'Unknown') {
                                setDetectedKey(null);
                                return;
                              }
                              onDraftChange({
                                ...draft,
                                keyRoot: detectedKey.root,
                                keyScale: detectedKey.scale,
                              });
                              setDetectedKey(null);
                            }}
                            className="px-2.5 py-1 rounded bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 font-medium transition-colors"
                          >
                            Apply {detectedKey.root} {detectedKey.scale}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDetectedKey(null)}
                            className="px-2 py-1 rounded text-[#9CA3B2] hover:text-white"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {manualAudioEdit && (
                  <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3 border-t border-[#262932] pt-4">
                    <div>
                      <label
                        htmlFor="manual-filename"
                        className="block text-xs text-[#9CA3B2] mb-1"
                      >
                        File Name
                      </label>
                      <input
                        id="manual-filename"
                        type="text"
                        value={draft.audioInfo.fileName}
                        onChange={(e) =>
                          updateField('audioInfo', {
                            ...draft.audioInfo,
                            fileName: e.target.value,
                            measurementSource: 'manual-metadata',
                            provenance: 'Manually Configured',
                          })
                        }
                        className="w-full h-9 rounded border border-[#2B2F38] bg-[#1B1D22] px-2.5 text-xs font-mono text-[#F3F4F6]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="manual-duration"
                        className="block text-xs text-[#9CA3B2] mb-1"
                      >
                        Duration (seconds)
                      </label>
                      <input
                        id="manual-duration"
                        type="number"
                        step="0.001"
                        min="1"
                        value={draft.audioInfo.durationSec}
                        onChange={(e) =>
                          updateField('audioInfo', {
                            ...draft.audioInfo,
                            durationSec: parseFloat(e.target.value) || 0,
                            measurementSource: 'manual-metadata',
                            provenance: 'Manually Configured',
                          })
                        }
                        className="w-full h-9 rounded border border-[#2B2F38] bg-[#1B1D22] px-2.5 text-xs font-mono tabular-nums text-[#F3F4F6]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="manual-channels"
                        className="block text-xs text-[#9CA3B2] mb-1"
                      >
                        Channels
                      </label>
                      <select
                        id="manual-channels"
                        value={draft.audioInfo.channels}
                        onChange={(e) =>
                          updateField('audioInfo', {
                            ...draft.audioInfo,
                            channels: Number(e.target.value),
                            measurementSource: 'manual-metadata',
                            provenance: 'Manually Configured',
                          })
                        }
                        className="w-full h-9 rounded border border-[#2B2F38] bg-[#1B1D22] px-2.5 text-xs text-[#F3F4F6]"
                      >
                        <option value={2}>2 (Stereo)</option>
                        <option value={1}>1 (Mono)</option>
                      </select>
                    </div>
                  </div>
                )}

                {/* Truthful Measured Audio Metrics Row (Sample Peak, True Peak, ITU LUFS, Stereo Corr) */}
                <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3 border-t border-[#262932] pt-3">
                  <div>
                    <div className="text-xs text-[#9CA3B2]">Sample Peak</div>
                    <div className="mt-0.5 text-sm font-mono tabular-nums text-[#F3F4F6]">
                      {samplePeak >= 0 ? '+' : ''}
                      {samplePeak.toFixed(2)} dBFS
                    </div>
                    <div className="text-[11px] text-[#6B7280] font-mono">
                      RMS {draft.audioInfo.rmsDbfs.toFixed(2)} dBFS
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[#9CA3B2]">True Peak (4x)</div>
                    <div className="mt-0.5 text-sm font-mono tabular-nums text-[#F3F4F6]">
                      {typeof draft.audioInfo.truePeakDbtp === 'number'
                        ? `${draft.audioInfo.truePeakDbtp >= 0 ? '+' : ''}${draft.audioInfo.truePeakDbtp.toFixed(2)} dBTP`
                        : 'Not Measured'}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[#9CA3B2]">ITU-R BS.1770 LUFS</div>
                    <div className="mt-0.5 text-sm font-mono tabular-nums text-[#F3F4F6]">
                      {typeof draft.audioInfo.integratedLufs === 'number'
                        ? `${draft.audioInfo.integratedLufs.toFixed(1)} LUFS`
                        : 'Not Measured'}
                    </div>
                    {typeof draft.audioInfo.loudnessRangeLu === 'number' && (
                      <div className="text-[11px] text-[#6B7280] font-mono">
                        LRA {draft.audioInfo.loudnessRangeLu.toFixed(1)} LU
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="text-xs text-[#9CA3B2]">Stereo Corr.</div>
                    <div className="mt-0.5 text-sm font-mono tabular-nums text-[#F3F4F6]">
                      {draft.audioInfo.stereoCorrelation.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-[#6B7280]">
                      {draft.audioInfo.loudnessProvenance ?? 'Not Measured'}
                    </div>
                  </div>
                </div>
              </div>
              {errors.audioDuration && (
                <p role="alert" className="mt-1 text-xs text-rose-400">
                  {errors.audioDuration}
                </p>
              )}
            </div>

            {/* Optional Pre-Separated Stems Upload */}
            <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-medium text-[#D1D5DB] flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-amber-400" />
                    Pre-Separated Stems (Optional — Real Per-Stem DSP)
                  </span>
                  <p className="text-[11px] text-[#6B7280] mt-0.5">
                    Upload pre-separated stems, or open Stem Separation in the sidebar to run 6-stem STFT/HPSS separation and send the measured stems back here.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="Stem role"
                    value={stemRole}
                    onChange={(e) =>
                      setStemRole(e.target.value as StemAnalysisEntry['role'])
                    }
                    className="h-8 rounded border border-[#2B2F38] bg-[#1B1D22] px-2 text-xs text-[#F3F4F6]"
                  >
                    {STEM_ROLES.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  <input
                    ref={stemInputRef}
                    type="file"
                    accept="audio/*,.wav,.mp3,.flac,.aiff"
                    onChange={handleStemFileChange}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    disabled={isInspectingStem}
                    onClick={() => stemInputRef.current?.click()}
                    className="h-8 px-2.5 rounded border border-[#383E4A] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2B303A] whitespace-nowrap"
                  >
                    {isInspectingStem ? 'Analyzing...' : 'Upload Stem'}
                  </button>
                </div>
              </div>

              {(draft.audioInfo.uploadedStems?.length ?? 0) > 0 && (
                <ul className="divide-y divide-[#262932] text-xs">
                  {draft.audioInfo.uploadedStems!.map((st) => (
                    <li
                      key={st.id}
                      className="py-2 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <span className="font-mono text-amber-400 uppercase mr-2">
                          [{st.role}]
                        </span>
                        <span className="text-[#F3F4F6] font-medium">{st.fileName}</span>
                        <span className="text-[#9CA3B2] font-mono ml-2">
                          {st.integratedLufs !== null
                            ? `${st.integratedLufs.toFixed(1)} LUFS`
                            : `${st.rmsDbfs.toFixed(1)} dBFS`}{' '}
                          · {st.onsetCount} onsets · Corr {st.stereoCorrelation.toFixed(2)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          updateField('audioInfo', {
                            ...draft.audioInfo,
                            uploadedStems: (draft.audioInfo.uploadedStems ?? []).filter(
                              (x) => x.id !== st.id
                            ),
                          })
                        }
                        aria-label={`Remove stem ${st.fileName}`}
                        className="p-1 text-[#9CA3B2] hover:text-rose-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* 2. Timing, Grid & Tonality */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-[#262932] pb-3">
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                2. Tempo, Pre-Roll &amp; Tonality
              </h2>
              <span className="text-xs font-mono tabular-nums text-[#9CA3B2]">
                1 Bar ={' '}
                {draft.bpm > 0
                  ? ((60 / draft.bpm) * (draft.timeSignature === '4/4' ? 4 : 3)).toFixed(3)
                  : '0.000'}{' '}
                s
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label
                  htmlFor="bpm-input"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Tempo (BPM) <span className="text-amber-400">*</span>
                </label>
                <input
                  id="bpm-input"
                  name="bpm"
                  type="number"
                  step="0.01"
                  min={40}
                  max={240}
                  value={Number.isNaN(draft.bpm) ? '' : draft.bpm}
                  onChange={(e) => updateField('bpm', parseFloat(e.target.value))}
                  aria-invalid={Boolean(errors.bpm)}
                  className={`w-full h-10 rounded-md border px-3 text-sm font-mono tabular-nums bg-[#141518] text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70 ${
                    errors.bpm ? 'border-rose-500' : 'border-[#2B2F38]'
                  }`}
                />
                {errors.bpm && (
                  <p role="alert" className="mt-1 text-xs text-rose-400">
                    {errors.bpm}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="preroll-input"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Pre-Roll Offset (s)
                </label>
                <input
                  id="preroll-input"
                  name="preRollSeconds"
                  type="number"
                  step="0.005"
                  min={0}
                  max={30}
                  value={Number.isNaN(draft.preRollSeconds) ? '' : draft.preRollSeconds}
                  onChange={(e) => updateField('preRollSeconds', parseFloat(e.target.value))}
                  aria-invalid={Boolean(errors.preRollSeconds)}
                  className={`w-full h-10 rounded-md border px-3 text-sm font-mono tabular-nums bg-[#141518] text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70 ${
                    errors.preRollSeconds ? 'border-rose-500' : 'border-[#2B2F38]'
                  }`}
                />
                {errors.preRollSeconds && (
                  <p role="alert" className="mt-1 text-xs text-rose-400">
                    {errors.preRollSeconds}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="time-signature"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Time Signature
                </label>
                <select
                  id="time-signature"
                  value={draft.timeSignature}
                  onChange={(e) =>
                    updateField('timeSignature', e.target.value as TimeSignatureOption)
                  }
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm font-mono text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {TIME_SIGNATURES.map((sig) => (
                    <option key={sig} value={sig}>
                      {sig}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label
                  htmlFor="key-root"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Key Root
                </label>
                <select
                  id="key-root"
                  value={draft.keyRoot}
                  onChange={(e) => updateField('keyRoot', e.target.value)}
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {KEY_ROOTS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="key-scale"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Scale / Mode
                </label>
                <select
                  id="key-scale"
                  value={draft.keyScale}
                  onChange={(e) =>
                    updateField('keyScale', e.target.value as TrackConfig['keyScale'])
                  }
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {KEY_SCALES.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="grid-subdivision"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  MIDI Quantize Grid
                </label>
                <select
                  id="grid-subdivision"
                  value={draft.gridSubdivision}
                  onChange={(e) =>
                    updateField('gridSubdivision', e.target.value as GridSubdivision)
                  }
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {GRID_SUBDIVISIONS.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Editable MIDI Drum Mapping */}
            <div className="border-t border-[#262932] pt-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#9CA3B2]">
                  MIDI Drum Rack Note Map:{' '}
                  <span className="font-mono text-[#D1D5DB]">
                    Kick {midiNumberToName(drumMap.kickMain)}({drumMap.kickMain}) · Clap{' '}
                    {midiNumberToName(drumMap.clap)}({drumMap.clap}) · Snare{' '}
                    {midiNumberToName(drumMap.snare)}({drumMap.snare}) · OpenHat{' '}
                    {midiNumberToName(drumMap.openHat)}({drumMap.openHat})
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setShowDrumMap((v) => !v)}
                  className="text-xs text-amber-400 hover:underline whitespace-nowrap"
                >
                  {showDrumMap ? 'Hide Drum Map' : 'Edit Drum Map'}
                </button>
              </div>

              {showDrumMap && (
                <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-3 bg-[#141518] p-3 rounded border border-[#262932]">
                  {(
                    [
                      ['kickMain', 'Main Kick'],
                      ['kickAlt', 'Alt / Build Kick'],
                      ['snare', 'Snare Roll'],
                      ['clap', 'Backbeat Clap'],
                      ['openHat', 'Open Hat / Ride'],
                      ['closedHat', 'Closed Hat'],
                    ] as Array<[keyof MidiDrumMap, string]>
                  ).map(([k, label]) => (
                    <div key={k}>
                      <label
                        htmlFor={`drummap-${k}`}
                        className="block text-[11px] text-[#9CA3B2] mb-1"
                      >
                        {label} ({midiNumberToName(drumMap[k])})
                      </label>
                      <input
                        id={`drummap-${k}`}
                        type="number"
                        min={0}
                        max={127}
                        value={drumMap[k]}
                        onChange={(e) => updateDrumMapKey(k, Number(e.target.value))}
                        className="w-full h-8 rounded border border-[#2B2F38] bg-[#1B1D22] px-2 text-xs font-mono text-[#F3F4F6]"
                      />
                    </div>
                  ))}
                  <div className="col-span-2 sm:col-span-3 flex justify-end">
                    <button
                      type="button"
                      onClick={() => updateField('midiDrumMap', { ...DEFAULT_MIDI_DRUM_MAP })}
                      className="text-xs text-[#9CA3B2] hover:text-white"
                    >
                      Reset to GM Defaults
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* 3. Reconstruction Scope Modules */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#262932] pb-3">
              <div>
                <h2 className="text-base font-semibold text-[#F3F4F6]">
                  3. Reconstruction Scope Modules
                </h2>
                <p className="text-xs text-[#9CA3B2] mt-0.5">
                  {enabledModulesCount} of {ALL_MODULE_META.length} stems &amp; DSP modules included in Ableton plan
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setModulePreset('all')}
                  className="px-2.5 py-1 rounded border border-[#2B2F38] bg-[#22252C] text-xs text-[#D1D5DB] hover:text-white transition-colors whitespace-nowrap"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={() => setModulePreset('core')}
                  className="px-2.5 py-1 rounded border border-[#2B2F38] bg-[#22252C] text-xs text-[#D1D5DB] hover:text-white transition-colors whitespace-nowrap"
                >
                  Core Low End + Drums
                </button>
              </div>
            </div>

            <fieldset>
              <legend className="sr-only">Ableton reconstruction modules</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {ALL_MODULE_META.map((mod) => {
                  const checked = draft.modules[mod.id];
                  return (
                    <label
                      key={mod.id}
                      htmlFor={`mod-${mod.id}`}
                      className={`flex items-start gap-3 rounded-md border p-3 cursor-pointer transition-colors ${
                        checked
                          ? 'border-amber-500/50 bg-amber-500/5'
                          : 'border-[#262932] bg-[#141518] hover:border-[#383E4A]'
                      }`}
                    >
                      <input
                        id={`mod-${mod.id}`}
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleModule(mod.id)}
                        className="mt-0.5 h-4 w-4 rounded border-[#4B5262] bg-[#141518] text-amber-500 focus:ring-amber-500"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-[#F3F4F6]">
                          {mod.label}
                        </span>
                        <span className="block text-xs text-[#9CA3B2] mt-0.5 leading-relaxed">
                          {mod.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {errors.modules && (
              <p role="alert" className="text-xs text-rose-400">
                {errors.modules}
              </p>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN (5/12): Ableton Live Parameters + Saved Presets */}
        <div className="xl:col-span-5 space-y-6">
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-5">
            <div className="flex items-center justify-between border-b border-[#262932] pb-3">
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                4. Ableton Live Parameters
              </h2>
              <Sliders className="w-4 h-4 text-[#9CA3B2]" aria-hidden="true" />
            </div>

            <div className="space-y-4">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="daw-edition"
                    className="block text-xs font-medium text-[#D1D5DB]"
                  >
                    Target Ableton Live Edition
                  </label>
                  <span className="text-[11px] font-mono text-[#9CA3B2] tabular-nums">
                    {dawProfile.maxTracks !== null
                      ? `≤${dawProfile.maxTracks} tracks max`
                      : 'Unlimited tracks'}
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="Ableton Live 12 Editions"
                  className="grid grid-cols-3 gap-2"
                >
                  {LIVE_12_EDITIONS.map((ed) => {
                    const prof = getDawProfile(ed);
                    const devCount = getDevicesForEdition(ed).length;
                    const active = draft.dawEdition === ed;
                    return (
                      <button
                        key={ed}
                        type="button"
                        onClick={() => updateField('dawEdition', ed)}
                        aria-pressed={active}
                        className={`rounded-md border p-2.5 text-left transition-colors ${
                          active
                            ? 'border-amber-500/70 bg-amber-500/10 text-[#F3F4F6]'
                            : 'border-[#262932] bg-[#141518] text-[#9CA3B2] hover:border-[#383E4A] hover:text-[#F3F4F6]'
                        }`}
                      >
                        <div className="text-xs font-semibold">{prof.shortLabel}</div>
                        <div className="mt-0.5 text-[10px] font-mono text-[#9CA3B2] tabular-nums">
                          {prof.maxTracks !== null ? `≤${prof.maxTracks} trk` : 'Unlimited'} ·{' '}
                          {devCount} dev
                        </div>
                      </button>
                    );
                  })}
                </div>

                <select
                  id="daw-edition"
                  value={draft.dawEdition}
                  onChange={(e) => updateField('dawEdition', e.target.value as DawEdition)}
                  className="w-full h-9 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-xs text-[#D1D5DB] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {DAW_EDITIONS.map((ed) => (
                    <option key={ed} value={ed}>
                      {ed}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-[#D1D5DB] leading-relaxed">
                  {dawProfile.workflowSummary}
                </p>
                <p className="text-[11px] text-[#9CA3B2] leading-relaxed">
                  {dawProfile.notes}
                </p>
              </div>

              <label
                htmlFor="include-ref-track"
                className="flex items-start gap-2.5 rounded-md border border-[#262932] bg-[#141518] p-2.5 cursor-pointer"
              >
                <input
                  id="include-ref-track"
                  type="checkbox"
                  checked={Boolean(draft.includeReferenceAudioTrack)}
                  onChange={(e) =>
                    updateField('includeReferenceAudioTrack', e.target.checked)
                  }
                  className="mt-0.5 h-4 w-4 rounded border-[#4B5262] bg-[#141518] text-amber-500 focus:ring-amber-500"
                />
                <span className="text-xs text-[#D1D5DB]">
                  Include Reference Audio Track in Ableton Set
                  <span className="block text-[11px] text-[#6B7280]">
                    Counts as 1 of 8 tracks when targeting Ableton Live 12 Lite.
                  </span>
                </span>
              </label>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="sample-rate"
                    className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                  >
                    Project Sample Rate
                  </label>
                  <select
                    id="sample-rate"
                    value={draft.sampleRate}
                    onChange={(e) =>
                      updateField('sampleRate', Number(e.target.value) as SampleRateOption)
                    }
                    className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm font-mono text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                  >
                    {SAMPLE_RATES.map((sr) => (
                      <option key={sr} value={sr}>
                        {sr.toLocaleString()} Hz
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="bit-depth"
                    className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                  >
                    Render Bit Depth
                  </label>
                  <select
                    id="bit-depth"
                    value={draft.bitDepth}
                    onChange={(e) => updateField('bitDepth', e.target.value as BitDepthOption)}
                    className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm font-mono text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                  >
                    {BIT_DEPTHS.map((bd) => (
                      <option key={bd} value={bd}>
                        {bd}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Instrument Engine Segmented Control */}
              <div>
                <span className="block text-xs font-medium text-[#D1D5DB] mb-1.5">
                  Instrument &amp; Device Engine
                </span>
                <div className="grid grid-cols-2 gap-1.5 p-1 rounded-md bg-[#141518] border border-[#2B2F38]">
                  {(
                    [
                      { id: 'ableton-stock', label: 'Ableton Stock Only' },
                      { id: 'hybrid-stock-third-party', label: 'Hybrid + 3rd Party' },
                    ] as Array<{ id: InstrumentEngine; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateField('instrumentEngine', opt.id)}
                      aria-pressed={draft.instrumentEngine === opt.id}
                      className={`h-9 px-2.5 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                        draft.instrumentEngine === opt.id
                          ? 'bg-[#262A34] text-amber-400 border border-[#383E4A]'
                          : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Kick Layering Strategy */}
              <div>
                <label
                  htmlFor="kick-strategy"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Kick &amp; Tail Reconstruction Strategy
                </label>
                <select
                  id="kick-strategy"
                  value={draft.kickStrategy}
                  onChange={(e) =>
                    updateField('kickStrategy', e.target.value as KickLayerStrategy)
                  }
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  <option value="two-layer-tok-tail">
                    2-Layer Split (Tok Transient + Sub Tail)
                  </option>
                  <option value="drum-synth-roar">
                    Synthesized Kick (Edition-Appropriate Synth + Distortion)
                  </option>
                  <option value="single-resampled-audio">
                    Single Resampled Audio Stem (1-Beat Grid)
                  </option>
                </select>
              </div>

              {/* Mastering Target Profile */}
              <div>
                <label
                  htmlFor="mastering-profile"
                  className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                >
                  Mastering Target Profile (Settings Plan Only)
                </label>
                <select
                  id="mastering-profile"
                  value={draft.masteringProfile}
                  onChange={(e) =>
                    applyMasteringProfile(e.target.value as MasteringProfile)
                  }
                  className="w-full h-10 rounded-md border border-[#2B2F38] bg-[#141518] px-3 text-sm text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70"
                >
                  {(Object.keys(MASTERING_PROFILES) as MasteringProfile[]).map((key) => (
                    <option key={key} value={key}>
                      {MASTERING_PROFILES[key].label}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-[#9CA3B2]">
                  {MASTERING_PROFILES[draft.masteringProfile].description}
                </p>
              </div>

              {/* Loudness & Ceiling */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="target-lufs"
                    className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
                  >
                    Loudness Target (LUFS)
                  </label>
                  <input
                    id="target-lufs"
                    type="number"
                    step="0.1"
                    min={-24}
                    max={-2}
                    value={Number.isNaN(draft.targetLufs) ? '' : draft.targetLufs}
                    onChange={(e) =>
                      onDraftChange({
                        ...draft,
                        masteringProfile: 'custom',
                        targetLufs: parseFloat(e.target.value),
                      })
                    }
                    className={`w-full h-10 rounded-md border px-3 text-sm font-mono tabular-nums bg-[#141518] text-[#F3F4F6] focus:outline-none focus:ring-2 focus:ring-amber-500/70 ${
                      errors.targetLufs ? 'border-rose-500' : 'border-[#2B2F38]'
                    }`}
                  />
                  {errors.targetLufs && (
                    <p role="alert" className="mt-1 text-xs text-rose-400">
                      {errors.targetLufs}
                    </p>
                  )}
                </div>

                <div>
                  <span className="block text-xs font-medium text-[#D1D5DB] mb-1.5">
                    True Peak Ceiling (dBTP)
                  </span>
                  <div className="grid grid-cols-3 gap-1.5 p-1 rounded-md bg-[#141518] border border-[#2B2F38]">
                    {CEILING_PRESETS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() =>
                          onDraftChange({
                            ...draft,
                            masteringProfile: 'custom',
                            truePeakCeiling: c,
                          })
                        }
                        aria-pressed={draft.truePeakCeiling === c}
                        className={`h-8 rounded text-xs font-mono tabular-nums transition-colors ${
                          draft.truePeakCeiling === c
                            ? 'bg-[#262A34] text-amber-400 border border-[#383E4A]'
                            : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                        }`}
                      >
                        {c.toFixed(1)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <p className="text-[11px] text-[#6B7280] leading-relaxed">
                {MASTERING_PLAN_DISCLAIMER}
              </p>

              {/* Strictness Mode */}
              <div>
                <span className="block text-xs font-medium text-[#D1D5DB] mb-1.5">
                  Analysis Fidelity Mode
                </span>
                <div className="grid grid-cols-2 gap-1.5 p-1 rounded-md bg-[#141518] border border-[#2B2F38]">
                  {(
                    [
                      { id: 'exact-reconstruction', label: 'Exact Reconstruction' },
                      { id: 'creative-template', label: 'Creative Template' },
                    ] as Array<{ id: ReconstructionStrictness; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateField('strictnessMode', opt.id)}
                      aria-pressed={draft.strictnessMode === opt.id}
                      className={`h-9 px-2.5 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                        draft.strictnessMode === opt.id
                          ? 'bg-[#262A34] text-amber-400 border border-[#383E4A]'
                          : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Form Primary & Secondary Actions */}
            <div className="pt-4 border-t border-[#262932] flex flex-col gap-2.5">
              <button
                type="submit"
                className="w-full h-11 px-4 inline-flex items-center justify-center gap-2 rounded-md bg-amber-500 text-[#141518] text-sm font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
              >
                <AudioLines className="w-4 h-4" />
                <span>Apply Configuration &amp; Build Plan</span>
              </button>
              <button
                type="button"
                onClick={handleSaveOnly}
                className="w-full h-10 px-4 inline-flex items-center justify-center gap-2 rounded-md border border-[#2B2F38] bg-[#22252C] text-xs font-medium text-[#E5E7EB] hover:bg-[#2A2E37] transition-colors whitespace-nowrap"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Save Configuration Preset</span>
              </button>
            </div>
          </section>

          {/* Saved Configurations List */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5">
            <div className="flex items-center justify-between border-b border-[#262932] pb-3 mb-3">
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                Saved Track Configurations
              </h2>
              <span className="text-xs font-mono tabular-nums text-[#9CA3B2]">
                {savedPresets.length} saved
              </span>
            </div>

            <ul className="divide-y divide-[#262932]">
              {savedPresets.map((preset) => {
                const isSelected = preset.id === draft.id;
                return (
                  <li
                    key={preset.id}
                    className="py-3 first:pt-1 last:pb-1 flex items-center justify-between gap-3"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onLoadPreset(preset);
                        setErrors({});
                        setDetectedTempo(null);
                        setDetectedKey(null);
                        setSaveNotice(`Loaded preset "${preset.trackTitle}".`);
                      }}
                      className="text-left min-w-0 flex-1 group"
                    >
                      <div
                        className={`text-sm font-medium truncate transition-colors ${
                          isSelected
                            ? 'text-amber-400'
                            : 'text-[#F3F4F6] group-hover:text-amber-300'
                        }`}
                      >
                        {preset.trackTitle || 'Untitled Track'}
                      </div>
                      <div className="text-xs font-mono tabular-nums text-[#9CA3B2] mt-0.5 truncate">
                        {preset.bpm} BPM · {preset.dawEdition} · {preset.targetLufs.toFixed(1)} LUFS
                      </div>
                    </button>

                    {preset.id !== DEFAULT_SEE_ME_COMING_CONFIG.id && (
                      <button
                        type="button"
                        onClick={() => onDeletePreset(preset.id)}
                        aria-label={`Delete preset ${preset.trackTitle}`}
                        className="px-2.5 py-1 rounded text-xs text-[#9CA3B2] hover:text-rose-400 hover:bg-rose-500/10 transition-colors shrink-0"
                      >
                        Remove
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      </div>
    </form>
  );
};
