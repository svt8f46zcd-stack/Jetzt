import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  Music,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type {
  AbletonReconstructionPlan,
  AbletonTrackSpec,
  DawEdition,
  TimelineSection,
  TrackConfig,
} from '../types/analysis';
import {
  getDawProfile,
  getDevicesForEdition,
  getUnavailableDevicesForEdition,
  LIVE_12_EDITIONS,
} from '../utils/dawRegistry';
import {
  downloadMidiBytes,
  encodeMidiFile,
  type MidiProjectAnalysis,
} from '../utils/midiExporter';
import {
  exportPlanToMarkdown,
  generateAbletonAiPrompt,
  MASTERING_PROFILES,
  type PromptLanguage,
} from '../utils/reconstruction';

interface AbletonPlanViewProps {
  config: TrackConfig;
  plan: AbletonReconstructionPlan;
  timeline: TimelineSection[];
  midiAnalysis: MidiProjectAnalysis;
  onEditConfig: () => void;
  onChangeEdition: (edition: DawEdition) => void;
}

const GROUP_FILTERS: Array<'ALL' | AbletonTrackSpec['group']> = [
  'ALL',
  'REFERENCE',
  'LOW END',
  'DRUMS',
  'VOCALS',
  'SYNTHS',
  'FX',
];

export const AbletonPlanView: React.FC<AbletonPlanViewProps> = ({
  config,
  plan,
  timeline,
  midiAnalysis,
  onEditConfig,
  onChangeEdition,
}) => {
  const [groupFilter, setGroupFilter] = useState<'ALL' | AbletonTrackSpec['group']>('ALL');
  const [copied, setCopied] = useState(false);
  const [promptLang, setPromptLang] = useState<PromptLanguage>('de');
  const [promptCopied, setPromptCopied] = useState(false);
  const [showDeviceRegistry, setShowDeviceRegistry] = useState(false);

  const activeProfile = useMemo(() => getDawProfile(config.dawEdition), [config.dawEdition]);
  const supportedDevices = useMemo(
    () => getDevicesForEdition(config.dawEdition),
    [config.dawEdition]
  );
  const unavailableDevices = useMemo(
    () => getUnavailableDevicesForEdition(config.dawEdition),
    [config.dawEdition]
  );

  const visibleTracks =
    groupFilter === 'ALL'
      ? plan.tracks
      : plan.tracks.filter((t) => t.group === groupFilter);

  const aiPromptText = useMemo(
    () => generateAbletonAiPrompt(config, plan, timeline, promptLang),
    [config, plan, timeline, promptLang]
  );

  const downloadFile = (content: string, fileName: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const slug =
    plan.projectHeader.trackTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'track_plan';

  const handleDownloadMarkdown = () => {
    const md = exportPlanToMarkdown(config, plan, timeline, promptLang);
    downloadFile(md, `${slug}_ableton_plan.md`, 'text/markdown;charset=utf-8');
  };

  const handleDownloadJson = () => {
    const payload = JSON.stringify(
      { config, plan, timeline, abletonAiPrompt: { lang: promptLang, text: aiPromptText } },
      null,
      2
    );
    downloadFile(payload, `${slug}_ableton_config.json`, 'application/json');
  };

  const handleCopyMarkdown = async () => {
    const md = exportPlanToMarkdown(config, plan, timeline, promptLang);
    try {
      await navigator.clipboard.writeText(md);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(aiPromptText);
      setPromptCopied(true);
      setTimeout(() => setPromptCopied(false), 2000);
    } catch {
      setPromptCopied(false);
    }
  };

  const handleDownloadPromptTxt = () => {
    downloadFile(
      aiPromptText,
      `${slug}_ableton_ai_prompt_${promptLang}.txt`,
      'text/plain;charset=utf-8'
    );
  };

  const handleDownloadMidi = () => {
    const bytes = encodeMidiFile(midiAnalysis);
    downloadMidiBytes(bytes, `${slug}_ableton_full.mid`);
  };

  const compat = plan.compatibility;

  return (
    <div className="space-y-6">
      {/* Header & Export Bar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            Ableton Reconstruction Plan: {plan.projectHeader.trackTitle}
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2]">
            {plan.projectHeader.dawEdition} · {plan.projectHeader.strictnessLabel} ·{' '}
            {compat.requiredTracks}
            {compat.maxTracks !== null ? ` / ${compat.maxTracks}` : ''} tracks across{' '}
            {plan.enabledModuleCount} active modules
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onEditConfig}
            className="h-9 px-3 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
          >
            Adjust Parameters
          </button>
          <button
            type="button"
            onClick={handleCopyMarkdown}
            className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>{copied ? 'Copied' : 'Copy Spec'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadJson}
            className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            <span>Export JSON</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadMidi}
            disabled={midiAnalysis.tracks.length === 0}
            className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            <Music className="w-3.5 h-3.5 text-amber-400" />
            <span>Download .mid</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadMarkdown}
            className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Markdown</span>
          </button>
        </div>
      </div>

      {/* DAW Edition Selector & Compatibility Verification Panel */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {compat.allDevicesVerified && compat.withinTrackLimit ? (
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <h2 className="text-sm font-semibold text-[#F3F4F6]">
              {compat.edition} Compatibility Verification
            </h2>
          </div>

          <div
            role="group"
            aria-label="Select Ableton Live 12 Edition"
            className="flex flex-wrap items-center gap-1 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
          >
            {LIVE_12_EDITIONS.map((ed) => {
              const prof = getDawProfile(ed);
              const isSelected = config.dawEdition === ed;
              return (
                <button
                  key={ed}
                  type="button"
                  onClick={() => onChangeEdition(ed)}
                  aria-pressed={isSelected}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                    isSelected
                      ? 'bg-amber-500 text-[#141518] font-semibold'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6] hover:bg-[#1E2128]'
                  }`}
                >
                  {prof.shortLabel}
                </button>
              );
            })}
            {config.dawEdition === 'Ableton Live 11 Suite' && (
              <span className="px-2.5 py-1 rounded text-xs font-semibold bg-[#262A34] text-amber-400 whitespace-nowrap">
                Live 11 Suite
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs font-mono tabular-nums border-t border-[#262932] pt-3">
          <div className="flex flex-wrap items-center gap-4">
            <span
              className={
                compat.withinTrackLimit ? 'text-emerald-400' : 'text-rose-400'
              }
            >
              Tracks: {compat.requiredTracks}
              {compat.maxTracks !== null ? ` / ${compat.maxTracks} max` : ' (unlimited)'} ·{' '}
              {compat.audioTrackCount} Audio + {compat.midiTrackCount} MIDI
            </span>
            <span
              className={
                compat.allDevicesVerified ? 'text-emerald-400' : 'text-rose-400'
              }
            >
              Devices:{' '}
              {compat.allDevicesVerified
                ? `100% Verified (${supportedDevices.length} stock devices in registry)`
                : `Incompatible: ${compat.incompatibleDevices.join(', ')}`}
            </span>
          </div>
          <span className="text-[#9CA3B2]">
            Canonical MIDI (edition-independent): Bar 1 @ Tick {midiAnalysis.bar1Tick} · End @ Tick{' '}
            {midiAnalysis.totalMidiTicks}
          </span>
        </div>

        <p className="text-xs text-[#9CA3B2] leading-relaxed">
          {activeProfile.workflowSummary}
        </p>

        {compat.warnings.length > 0 && (
          <div className="space-y-1">
            {compat.warnings.map((w) => (
              <p key={w} className="text-xs text-amber-300/90 leading-relaxed">
                • {w}
              </p>
            ))}
          </div>
        )}

        <div className="border-t border-[#262932] pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
            <div className="text-xs font-medium text-[#D1D5DB]">
              Manual Actions Required in {compat.edition}
            </div>
            <button
              type="button"
              onClick={() => setShowDeviceRegistry((v) => !v)}
              aria-expanded={showDeviceRegistry}
              className="inline-flex items-center gap-1 text-xs text-amber-400 hover:underline whitespace-nowrap"
            >
              <span>
                {showDeviceRegistry
                  ? 'Hide Verified Device Registry'
                  : `Inspect Verified Device Registry (${supportedDevices.length} available · ${unavailableDevices.length} excluded)`}
              </span>
              {showDeviceRegistry ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 text-xs text-[#9CA3B2]">
            {compat.manualActionsRequired.map((action) => (
              <li key={action} className="flex items-start gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#6B7280] mt-0.5 shrink-0" />
                <span>{action}</span>
              </li>
            ))}
          </ul>
        </div>

        {showDeviceRegistry && (
          <div className="border-t border-[#262932] pt-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[#F3F4F6]">
                Verified Stock Device Compatibility Registry — {compat.edition}
              </div>
              {unavailableDevices.length > 0 && (
                <div className="text-[11px] text-[#9CA3B2]">
                  Excluded in {activeProfile.shortLabel}:{' '}
                  <span className="font-mono text-[#D1D5DB]">
                    {unavailableDevices.map((d) => d.name).join(', ')}
                  </span>
                </div>
              )}
            </div>
            <div className="overflow-x-auto max-h-72 overflow-y-auto rounded border border-[#262932]">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-[#181A1F] border-b border-[#262932] text-[#9CA3B2]">
                  <tr>
                    <th className="py-2 px-3">Device</th>
                    <th className="py-2 px-3">Category</th>
                    <th className="py-2 px-3">Signal</th>
                    <th className="py-2 px-3">Key Parameters</th>
                    <th className="py-2 px-3">Status</th>
                    <th className="py-2 px-3">Verification Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#262932]">
                  {supportedDevices.map((dev) => (
                    <tr key={dev.name} className="hover:bg-[#22252C]">
                      <td className="py-2 px-3 font-mono font-medium text-[#F3F4F6] whitespace-nowrap">
                        {dev.name}
                      </td>
                      <td className="py-2 px-3 text-[#9CA3B2] whitespace-nowrap">
                        {dev.category}
                      </td>
                      <td className="py-2 px-3 font-mono text-[#D1D5DB] whitespace-nowrap">
                        {dev.compatibility}
                      </td>
                      <td className="py-2 px-3 text-[#9CA3B2] min-w-[200px]">
                        {dev.relevantParameters.join(' · ')}
                      </td>
                      <td className="py-2 px-3 font-mono whitespace-nowrap">
                        <span
                          className={
                            dev.availabilityStatus === 'verified'
                              ? 'text-emerald-400'
                              : 'text-amber-400'
                          }
                          title={dev.availabilityNotes}
                        >
                          {dev.availabilityStatus}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-[11px] text-[#6B7280] min-w-[180px]">
                        {dev.availabilityNotes
                          ? `${dev.availabilityNotes} (${dev.verificationSource})`
                          : dev.verificationSource}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* DAW Project Header Parameters Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 rounded-lg border border-[#2B2F38] bg-[#1B1D22] divide-y lg:divide-y-0 lg:divide-x divide-[#262932]">
        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Tempo &amp; Meter</div>
          <div className="mt-1 text-base font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {plan.projectHeader.bpm} BPM · {plan.projectHeader.timeSignature}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280]">{config.gridSubdivision}</div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Key Signature</div>
          <div className="mt-1 text-base font-semibold text-[#F3F4F6]">
            {plan.projectHeader.keyLabel}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280]">
            {config.instrumentEngine === 'ableton-stock'
              ? 'Ableton Stock Only'
              : 'Hybrid + 3rd Party'}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Bar 1.1.1 Alignment</div>
          <div className="mt-1 text-base font-mono font-semibold tabular-nums text-amber-400">
            {plan.projectHeader.bar1StartTimecode}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            {plan.projectHeader.preRollSeconds.toFixed(3)} s · Tick {midiAnalysis.bar1Tick}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Audio Engine</div>
          <div className="mt-1 text-base font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {plan.projectHeader.sampleRate.toLocaleString()} Hz
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono">
            {plan.projectHeader.bitDepth}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">
            {MASTERING_PROFILES[plan.projectHeader.masteringProfile].label}
          </div>
          <div className="mt-1 text-base font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {plan.projectHeader.targetLufs.toFixed(1)} LUFS
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            Ceiling {plan.projectHeader.truePeakCeiling.toFixed(1)} dBTP (plan only)
          </div>
        </div>
      </div>

      {/* Track Routing & FX Chains */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-[#262932]">
          <div>
            <h2 className="text-base font-semibold text-[#F3F4F6]">
              Session Track Routing &amp; Verified Device Chains
            </h2>
            <p className="text-xs text-[#9CA3B2] mt-0.5">
              Generated strictly for {plan.projectHeader.dawEdition} from active scope modules.
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter Ableton tracks by group"
            className="flex flex-wrap items-center gap-1 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
          >
            {GROUP_FILTERS.filter(
              (grp) => grp !== 'REFERENCE' || Boolean(config.includeReferenceAudioTrack)
            ).map((grp) => (
              <button
                key={grp}
                type="button"
                onClick={() => setGroupFilter(grp)}
                aria-pressed={groupFilter === grp}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  groupFilter === grp
                    ? 'bg-[#262A34] text-amber-400'
                    : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                }`}
              >
                {grp === 'ALL' ? 'All Groups' : grp}
              </button>
            ))}
          </div>
        </div>

        {visibleTracks.length === 0 ? (
          <div className="p-8 text-center">
            <p className="text-sm text-[#9CA3B2]">
              No tracks match this group filter with your current module selection.
            </p>
            <button
              type="button"
              onClick={() => setGroupFilter('ALL')}
              className="mt-3 px-3 py-1.5 rounded-md border border-[#2B2F38] bg-[#22252C] text-xs font-medium text-[#F3F4F6] hover:bg-[#2A2E37]"
            >
              Show All Configured Tracks
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#262932] text-xs font-medium text-[#9CA3B2] bg-[#181A1F]">
                  <th className="py-2.5 px-4">Track Name</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Group</th>
                  <th className="py-2.5 px-3">Source / Instrument</th>
                  <th className="py-2.5 px-3">MIDI / Pattern</th>
                  <th className="py-2.5 px-3">FX Chain</th>
                  <th className="py-2.5 px-4">Stereo Rule</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262932] text-xs">
                {visibleTracks.map((tr) => (
                  <tr key={tr.name} className="hover:bg-[#22252C] transition-colors">
                    <td className="py-3 px-4 font-mono font-medium text-[#F3F4F6] whitespace-nowrap">
                      {tr.name}
                    </td>
                    <td className="py-3 px-3 font-mono text-[#9CA3B2] whitespace-nowrap">
                      {tr.trackType}
                    </td>
                    <td className="py-3 px-3 font-mono text-amber-400 whitespace-nowrap">
                      {tr.group}
                    </td>
                    <td className="py-3 px-3 text-[#E5E7EB] min-w-[180px]">
                      {tr.sourceInstrument}
                    </td>
                    <td className="py-3 px-3 text-[#9CA3B2] min-w-[200px]">
                      {tr.midiPattern}
                    </td>
                    <td className="py-3 px-3 font-mono text-[#D1D5DB] min-w-[210px]">
                      {tr.fxChain.join(' -> ')}
                    </td>
                    <td className="py-3 px-4 text-[#9CA3B2] min-w-[160px]">
                      {tr.stereoRule}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Bottom 2-Column Split: Master Chain + Reset Cues */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-5 rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-3">
          <div className="border-b border-[#262932] pb-3">
            <h2 className="text-base font-semibold text-[#F3F4F6]">
              Master Bus Settings Plan
            </h2>
            <p className="text-[11px] text-[#9CA3B2] mt-0.5">{plan.masterDisclaimer}</p>
          </div>
          <ol className="divide-y divide-[#262932]">
            {plan.masterChain.map((stage, i) => (
              <li key={stage.device} className="py-3 first:pt-1 last:pb-0">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs text-amber-400 tabular-nums">
                    0{i + 1}.
                  </span>
                  <span className="text-sm font-medium text-[#F3F4F6]">
                    {stage.device}
                  </span>
                </div>
                <p className="mt-1 pl-6 text-xs text-[#9CA3B2] leading-relaxed">
                  {stage.settings}
                </p>
              </li>
            ))}
          </ol>
        </section>

        <section className="lg:col-span-7 rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5">
          <div className="flex items-center justify-between border-b border-[#262932] pb-3 mb-3">
            <h2 className="text-base font-semibold text-[#F3F4F6]">
              Automation &amp; Reset-Point Locators
            </h2>
            <span className="text-xs font-mono tabular-nums text-[#9CA3B2]">
              {plan.resetCues.length} locators
            </span>
          </div>
          <div className="divide-y divide-[#262932]">
            {plan.resetCues.map((cue) => (
              <div
                key={`${cue.timecode}-${cue.label}`}
                className="py-2.5 first:pt-1 last:pb-0 grid grid-cols-1 sm:grid-cols-12 gap-2 items-baseline"
              >
                <div className="sm:col-span-3 font-mono text-xs tabular-nums text-amber-400 whitespace-nowrap">
                  {cue.timecode}{' '}
                  <span className="text-[#6B7280]">({cue.barLabel})</span>
                </div>
                <div className="sm:col-span-4 text-xs font-medium text-[#F3F4F6]">
                  {cue.label}
                  <span className="block text-[10px] font-normal text-[#6B7280]">
                    {cue.provenance}
                  </span>
                </div>
                <div className="sm:col-span-5 text-xs text-[#9CA3B2]">{cue.action}</div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* End-of-Plan Ableton AI Execution Prompt */}
      <section
        aria-labelledby="ableton-ai-prompt-heading"
        className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#262932] pb-4 mb-4">
          <div>
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <h2
                id="ableton-ai-prompt-heading"
                className="text-base font-semibold text-[#F3F4F6]"
              >
                {plan.projectHeader.dawEdition} AI Execution Prompt
              </h2>
            </div>
            <p className="mt-1 text-xs text-[#9CA3B2]">
              Edition-verified, API-strict prompt containing only actions directly executable in{' '}
              {plan.projectHeader.dawEdition} without exceeding track limits or unsupported devices.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              role="group"
              aria-label="Prompt language"
              className="flex items-center gap-1 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
            >
              <button
                type="button"
                onClick={() => setPromptLang('de')}
                aria-pressed={promptLang === 'de'}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  promptLang === 'de'
                    ? 'bg-[#262A34] text-amber-400'
                    : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                }`}
              >
                Deutsch
              </button>
              <button
                type="button"
                onClick={() => setPromptLang('en')}
                aria-pressed={promptLang === 'en'}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  promptLang === 'en'
                    ? 'bg-[#262A34] text-amber-400'
                    : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                }`}
              >
                English
              </button>
            </div>

            <button
              type="button"
              onClick={handleDownloadPromptTxt}
              className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .txt</span>
            </button>

            <button
              type="button"
              onClick={handleCopyPrompt}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0"
            >
              {promptCopied ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span>{promptCopied ? 'Prompt Copied' : 'Copy Prompt'}</span>
            </button>
          </div>
        </div>

        <label htmlFor="ableton-ai-prompt-output" className="sr-only">
          Ableton AI execution prompt text
        </label>
        <textarea
          id="ableton-ai-prompt-output"
          readOnly
          value={aiPromptText}
          rows={16}
          spellCheck={false}
          className="w-full rounded-md border border-[#2B2F38] bg-[#141518] p-4 font-mono text-xs leading-relaxed text-[#E5E7EB] focus:outline-none focus:border-amber-500 resize-y"
        />

        <div className="mt-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-[#6B7280]">
          <span>
            Manual only (excluded from AI prompt): audio driver sample rate/bit depth, external audio/vocal file import &amp; warping, Arrangement automation curves, and LUFS metering.
          </span>
          <span className="font-mono tabular-nums shrink-0">
            {plan.tracks.length} tracks · {timeline.filter((s) => s.startBar > 0).length} scenes ·{' '}
            {aiPromptText.length.toLocaleString()} chars
          </span>
        </div>
      </section>
    </div>
  );
};
