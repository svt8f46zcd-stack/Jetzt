import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Download,
  FileCode2,
  Headphones,
  Music,
} from 'lucide-react';
import type { BassEventRole, TrackConfig } from '../types/analysis';
import { DEFAULT_MIDI_DRUM_MAP } from '../data/seeMeComingPreset';
import {
  downloadMidiBytes,
  encodeMidiFile,
  encodeSingleTrackMidi,
  midiNumberToName,
  validateExportedMidiBytes,
  type MidiProjectAnalysis,
  type MidiTrackAnalysis,
} from '../utils/midiExporter';
import { beatsPerBarFromSignature, formatTimecode } from '../utils/reconstruction';
import { AbReviewPanel } from './AbReviewPanel';
import { MusicalQualityPanel } from './MusicalQualityPanel';

interface MidiAnalysisViewProps {
  config: TrackConfig;
  midiAnalysis: MidiProjectAnalysis;
  onEditConfig: () => void;
  onUpdateConfig: (updated: TrackConfig) => void;
}

type MidiSubView = 'piano-roll' | 'ab-review' | 'musical-quality';

export const MidiAnalysisView: React.FC<MidiAnalysisViewProps> = ({
  config,
  midiAnalysis,
  onEditConfig,
  onUpdateConfig,
}) => {
  const [activeSubView, setActiveSubView] = useState<MidiSubView>('piano-roll');
  const [selectedTrackId, setSelectedTrackId] = useState<string>(
    midiAnalysis.tracks[0]?.id ?? ''
  );
  const [sectionFilter, setSectionFilter] = useState<string>('ALL');
  const [bassRoleFilter, setBassRoleFilter] = useState<'ALL' | BassEventRole>('ALL');
  const [showAllBassEvents, setShowAllBassEvents] = useState<boolean>(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const drumMap = config.midiDrumMap ?? DEFAULT_MIDI_DRUM_MAP;

  const selectedTrack: MidiTrackAnalysis | undefined = useMemo(() => {
    return (
      midiAnalysis.tracks.find((t) => t.id === selectedTrackId) ??
      midiAnalysis.tracks[0]
    );
  }, [midiAnalysis.tracks, selectedTrackId]);

  useEffect(() => {
    if (selectedTrack && selectedTrack.id !== selectedTrackId) {
      setSelectedTrackId(selectedTrack.id);
      setSectionFilter('ALL');
    }
  }, [selectedTrack, selectedTrackId]);

  const filteredNotes = useMemo(() => {
    if (!selectedTrack) return [];
    if (sectionFilter === 'ALL') return selectedTrack.notes;
    return selectedTrack.notes.filter((n) => n.sectionName === sectionFilter);
  }, [selectedTrack, sectionFilter]);

  const filteredBassReport = useMemo(() => {
    if (bassRoleFilter === 'ALL') return midiAnalysis.bassEventReport;
    return midiAnalysis.bassEventReport.filter((e) => e.role === bassRoleFilter);
  }, [midiAnalysis.bassEventReport, bassRoleFilter]);

  const bassRoleCounts = useMemo(() => {
    let drone = 0;
    let pulse = 0;
    let impact = 0;
    for (const e of midiAnalysis.bassEventReport) {
      if (e.role === 'sustained-sub-drone') drone++;
      else if (e.role === 'rhythmic-bass-pulse') pulse++;
      else impact++;
    }
    return { drone, pulse, impact };
  }, [midiAnalysis.bassEventReport]);

  const slug =
    midiAnalysis.trackTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'track_midi';

  const handleDownloadFullMidi = () => {
    const bytes = encodeMidiFile(midiAnalysis);
    const check = validateExportedMidiBytes(bytes);
    if (check.valid) {
      downloadMidiBytes(bytes, `${slug}_ableton_full.mid`);
    }
  };

  const handleDownloadTrackMidi = (track: MidiTrackAnalysis) => {
    const bytes = encodeSingleTrackMidi(midiAnalysis, track.id);
    const check = validateExportedMidiBytes(bytes);
    if (check.valid) {
      const trackSlug = track.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      downloadMidiBytes(bytes, `${slug}_${trackSlug}.mid`);
    }
  };

  const handleDownloadBassReportCsv = () => {
    const header = [
      'Index',
      'Bar',
      'Beat',
      'BarLabel',
      'StartTick',
      'EndTick',
      'PitchMIDI',
      'NoteName',
      'PitchStatus',
      'PitchSource',
      'DetectedHarmonicPitch',
      'EstimatedMusicalPitch',
      'FallbackUsed',
      'DurationBeats',
      'DurationBars',
      'Velocity',
      'Role',
      'Section',
      'Provenance',
      'Confidence',
      'SourceEvidence',
    ];
    const escapeCsv = (val: string | number) => {
      const s = String(val);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = midiAnalysis.bassEventReport.map((e) =>
      [
        e.index,
        e.bar,
        e.beat,
        e.barLabel,
        e.startTick,
        e.endTick,
        e.pitch,
        e.noteName,
        e.pitchResolutionStatus ?? 'unresolved',
        e.generatedMidiNote?.pitchSource ?? 'unknown',
        e.detectedHarmonicPitch?.pitchClass ?? 'none',
        e.estimatedMusicalPitch?.pitchClass ?? 'unresolved',
        e.configuredFallbackPitch?.used ? 'yes' : 'no',
        e.durationBeats,
        e.durationBars,
        e.velocity,
        e.role,
        e.sectionName,
        e.provenance,
        `${Math.round(e.confidence * 100)}%`,
        e.sourceEvidence,
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csv = [header.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}_bass_event_report.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadMidiJson = () => {
    const blob = new Blob([JSON.stringify(midiAnalysis, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}_midi_analysis.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Draw Piano-Roll preview for selected track
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !selectedTrack) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 900;
    const height = canvas.clientHeight || 210;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#141518';
    ctx.fillRect(0, 0, width, height);

    const gutterLeft = 56;
    const rulerTop = 24;
    const plotW = Math.max(100, width - gutterLeft - 12);
    const plotH = Math.max(60, height - rulerTop - 12);

    const notesToDraw = filteredNotes;
    const beatsPerBar = beatsPerBarFromSignature(midiAnalysis.timeSignature);

    let startBeat = 0;
    let endBeat = Math.max(beatsPerBar * 4, midiAnalysis.totalBeats);
    if (sectionFilter !== 'ALL' && notesToDraw.length > 0) {
      const sec = midiAnalysis.sections.find((s) => s.name === sectionFilter);
      if (sec) {
        startBeat = sec.startBeat;
        endBeat = sec.startBeat + sec.lengthBars * beatsPerBar;
      } else {
        startBeat = Math.max(0, notesToDraw[0].startBeat - beatsPerBar);
        const last = notesToDraw[notesToDraw.length - 1];
        endBeat = Math.max(startBeat + beatsPerBar * 4, last.startBeat + last.durationBeats);
      }
    }
    const spanBeats = Math.max(beatsPerBar, endBeat - startBeat);

    const minPitch =
      notesToDraw.length > 0
        ? Math.max(0, Math.min(...notesToDraw.map((n) => n.pitch)) - 2)
        : 34;
    const maxPitch =
      notesToDraw.length > 0
        ? Math.min(127, Math.max(...notesToDraw.map((n) => n.pitch)) + 2)
        : 48;
    const pitchSpan = Math.max(6, maxPitch - minPitch + 1);
    const rowH = plotH / pitchSpan;

    for (let p = minPitch; p <= maxPitch; p++) {
      const y = rulerTop + (maxPitch - p) * rowH;
      const isBlackKey = [1, 3, 6, 8, 10].includes(p % 12);
      ctx.fillStyle = isBlackKey ? '#17191E' : '#1B1D22';
      ctx.fillRect(gutterLeft, y, plotW, Math.max(1, rowH - 0.5));
    }

    const startBar = Math.floor(startBeat / beatsPerBar);
    const endBar = Math.ceil(endBeat / beatsPerBar);
    const totalBarsVisible = Math.max(1, endBar - startBar);
    const labelEvery =
      totalBarsVisible > 96 ? 16 : totalBarsVisible > 40 ? 8 : totalBarsVisible > 16 ? 4 : 1;

    ctx.font = '10px "JetBrains Mono", monospace';
    for (let b = startBar; b <= endBar; b++) {
      const beatPos = b * beatsPerBar;
      const x = gutterLeft + ((beatPos - startBeat) / spanBeats) * plotW;
      if (x < gutterLeft || x > gutterLeft + plotW) continue;
      const isMajor = b % labelEvery === 0;
      ctx.strokeStyle = isMajor ? '#2E333E' : '#1F222A';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, rulerTop);
      ctx.lineTo(x, rulerTop + plotH);
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = '#6B7280';
        ctx.fillText(`B${b + 1}`, x + 3, 15);
      }
    }

    ctx.fillStyle = '#181A1F';
    ctx.fillRect(0, rulerTop, gutterLeft, plotH);
    ctx.strokeStyle = '#2B2F38';
    ctx.beginPath();
    ctx.moveTo(gutterLeft, 0);
    ctx.lineTo(gutterLeft, height);
    ctx.stroke();

    const labelPitches = Array.from(
      new Set([
        maxPitch,
        Math.round((minPitch + maxPitch) / 2),
        minPitch,
        ...(notesToDraw.length > 0 ? [selectedTrack.pitchMin, selectedTrack.pitchMax] : []),
      ])
    ).filter((p) => p >= minPitch && p <= maxPitch);

    ctx.fillStyle = '#9CA3B2';
    for (const p of labelPitches) {
      const y = rulerTop + (maxPitch - p) * rowH + Math.min(rowH * 0.72, 11);
      ctx.fillText(midiNumberToName(p), 8, y);
    }

    for (const n of notesToDraw) {
      const x0 = gutterLeft + ((n.startBeat - startBeat) / spanBeats) * plotW;
      const w = Math.max(2.5, (n.durationBeats / spanBeats) * plotW);
      const y = rulerTop + (maxPitch - n.pitch) * rowH + 1;
      const h = Math.max(4, rowH - 2);
      if (x0 + w < gutterLeft || x0 > gutterLeft + plotW) continue;

      const alpha = 0.45 + (n.velocity / 127) * 0.55;
      ctx.fillStyle = `rgba(245, 158, 11, ${alpha.toFixed(2)})`;
      ctx.fillRect(Math.max(gutterLeft, x0), y, w, h);
    }
  }, [selectedTrack, filteredNotes, midiAnalysis, sectionFilter, activeSubView]);

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            MIDI Track Analysis &amp; Export: {midiAnalysis.trackTitle}
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2]">
            {midiAnalysis.tracks.length} canonical MIDI tracks ·{' '}
            {midiAnalysis.totalNotes.toLocaleString()} notes · {midiAnalysis.bpm} BPM ·{' '}
            {midiAnalysis.keyRoot} {midiAnalysis.keyScale} · Edition-independent .mid (Live 12 Lite, Standard &amp; Suite)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onEditConfig}
            className="h-9 px-3 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
          >
            Edit Drum Map &amp; Grid
          </button>
          <button
            type="button"
            onClick={handleDownloadMidiJson}
            className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#1B1D22] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            <span>Export MIDI JSON</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadFullMidi}
            disabled={midiAnalysis.tracks.length === 0}
            className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Full Ableton .mid</span>
          </button>
        </div>
      </div>

      {/* 4-Column Metric Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 rounded-lg border border-[#2B2F38] bg-[#1B1D22] divide-y lg:divide-y-0 lg:divide-x divide-[#262932]">
        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Pre-Roll &amp; Bar 1 Alignment</div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-amber-400">
            Tick {midiAnalysis.bar1Tick.toLocaleString()}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            Pre-roll {midiAnalysis.preRollSeconds.toFixed(3)} s ({midiAnalysis.audioOffsetBeats.toFixed(2)} beats)
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Full Audio End Span</div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
            Tick {midiAnalysis.totalMidiTicks.toLocaleString()}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            {formatTimecode(midiAnalysis.audioDurationSec)} · {midiAnalysis.ppq} PPQ
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Total Notes &amp; Tracks</div>
          <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
            {midiAnalysis.totalNotes.toLocaleString()}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            {midiAnalysis.tracks.length} MIDI tracks + 1 Conductor ({midiAnalysis.sections.length} markers)
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-[#9CA3B2]">Post-Export Binary Validation</div>
          <div className="mt-1 text-base font-semibold flex items-center gap-1.5 text-emerald-400">
            {midiAnalysis.validation.valid && midiAnalysis.binaryValidation.valid ? (
              <>
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>SMF Type 1 Valid</span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                <span className="text-rose-400">Validation Issues</span>
              </>
            )}
          </div>
          <div className="mt-0.5 text-xs text-[#6B7280] font-mono tabular-nums">
            On/Off {midiAnalysis.binaryValidation.noteOnCount}/
            {midiAnalysis.binaryValidation.noteOffCount} ·{' '}
            {midiAnalysis.binaryValidation.unclosedNotes} unclosed ·{' '}
            {midiAnalysis.binaryValidation.overlappingSamePitchNotes} overlaps
          </div>
        </div>
      </div>

      {/* Drum Map & Alignment Reference Bar */}
      <div className="rounded-md border border-[#262932] bg-[#181A1F] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#9CA3B2]">
        <span>
          <strong className="text-[#E5E7EB]">Active Drum Map:</strong>{' '}
          <span className="font-mono text-[#D1D5DB]">
            Kick {midiNumberToName(drumMap.kickMain)}({drumMap.kickMain}) · Alt{' '}
            {midiNumberToName(drumMap.kickAlt)}({drumMap.kickAlt}) · Snare{' '}
            {midiNumberToName(drumMap.snare)}({drumMap.snare}) · Clap{' '}
            {midiNumberToName(drumMap.clap)}({drumMap.clap}) · OpenHat{' '}
            {midiNumberToName(drumMap.openHat)}({drumMap.openHat})
          </span>
        </span>
        <span className="font-mono text-[#6B7280]">
          Audio 0.000s = Tick 0 · Bar 1 = Tick {midiAnalysis.bar1Tick} · Audio End = Tick{' '}
          {midiAnalysis.totalMidiTicks}
        </span>
      </div>

      {/* Phase 2 Sub-View Navigation Tabs */}
      <div
        role="tablist"
        aria-label="MIDI analysis sub-views"
        className="flex flex-wrap items-center gap-1.5 border-b border-[#2B2F38] pb-3"
      >
        {(
          [
            {
              id: 'piano-roll' as const,
              label: 'Piano Roll & Tracks',
              icon: Music,
            },
            {
              id: 'ab-review' as const,
              label: 'A/B Review Player',
              icon: Headphones,
            },
            {
              id: 'musical-quality' as const,
              label: `Musical Quality & Comparison (${midiAnalysis.comparisonReport.overallMusicalFidelityScore}%)`,
              icon: BarChart3,
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeSubView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`midi-subtab-${tab.id}`}
              onClick={() => setActiveSubView(tab.id)}
              className={`h-9 px-3.5 inline-flex items-center gap-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'bg-amber-500 text-[#141518] font-semibold'
                  : 'border border-[#2B2F38] bg-[#1B1D22] text-[#9CA3B2] hover:text-[#F3F4F6] hover:bg-[#22252C]'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {activeSubView === 'ab-review' ? (
        <AbReviewPanel
          config={config}
          midiAnalysis={midiAnalysis}
          onUpdateConfig={onUpdateConfig}
        />
      ) : activeSubView === 'musical-quality' ? (
        <MusicalQualityPanel
          config={config}
          midiAnalysis={midiAnalysis}
          onUpdateConfig={onUpdateConfig}
        />
      ) : midiAnalysis.tracks.length === 0 ? (
        <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-8 text-center">
          <p className="text-sm text-[#9CA3B2]">
            No MIDI tracks are active in your current configuration. Enable Kick &amp; Bass, Drums, or Synths in Configuration to analyze and export MIDI tracks.
          </p>
        </section>
      ) : (
        <>
          {/* Interactive Piano-Roll Inspector */}
          {selectedTrack && (
            <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262932] pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <Music className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                    <h2 className="text-base font-semibold text-[#F3F4F6]">
                      Piano-Roll &amp; Note Breakdown: {selectedTrack.name}
                    </h2>
                  </div>
                  <p className="mt-0.5 text-xs text-[#9CA3B2] font-mono tabular-nums">
                    {selectedTrack.sourceStatus} ({Math.round(selectedTrack.confidence * 100)}% conf) ·
                    Ch {selectedTrack.channel + 1} · {selectedTrack.noteCount} notes · Range{' '}
                    {selectedTrack.pitchRangeLabel} · First {selectedTrack.firstNoteLabel} · Last{' '}
                    {selectedTrack.lastNoteLabel}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <label htmlFor="midi-section-filter" className="sr-only">
                    Filter piano roll by section
                  </label>
                  <select
                    id="midi-section-filter"
                    value={sectionFilter}
                    onChange={(e) => setSectionFilter(e.target.value)}
                    className="h-9 px-2.5 rounded-md border border-[#2B2F38] bg-[#141518] text-xs text-[#F3F4F6] focus:outline-none focus:border-amber-500"
                  >
                    <option value="ALL">All Sections ({selectedTrack.noteCount} notes)</option>
                    {selectedTrack.activeSections.map((secName) => (
                      <option key={secName} value={secName}>
                        {secName}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => handleDownloadTrackMidi(selectedTrack)}
                    className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Track .mid</span>
                  </button>
                </div>
              </div>

              <div className="rounded-md border border-[#2B2F38] overflow-hidden bg-[#141518]">
                <canvas
                  ref={canvasRef}
                  data-testid="midi-piano-roll-canvas"
                  aria-label={`Piano roll visualization for ${selectedTrack.name}`}
                  className="w-full h-[210px] block"
                />
              </div>

              {/* Concrete Note Events Preview */}
              <div className="overflow-x-auto rounded-md border border-[#262932]">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#262932] bg-[#181A1F] text-xs font-medium text-[#9CA3B2]">
                      <th className="py-2 px-3">Bar.Beat.16th</th>
                      <th className="py-2 px-3">Note</th>
                      <th className="py-2 px-3">MIDI #</th>
                      <th className="py-2 px-3">MIDI Tick</th>
                      <th className="py-2 px-3">Length (Beats)</th>
                      <th className="py-2 px-3">Velocity</th>
                      <th className="py-2 px-3">Section</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262932] text-xs font-mono tabular-nums">
                    {filteredNotes.slice(0, 24).map((n, i) => (
                      <tr key={`${n.startTick}-${n.pitch}-${i}`} className="hover:bg-[#22252C]">
                        <td className="py-2 px-3 text-amber-400">{n.barLabel}</td>
                        <td className="py-2 px-3 text-[#F3F4F6] font-medium">{n.noteName}</td>
                        <td className="py-2 px-3 text-[#9CA3B2]">{n.pitch}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{n.startTick.toLocaleString()}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{n.durationBeats.toFixed(2)}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{n.velocity}</td>
                        <td className="py-2 px-3 font-sans text-[#9CA3B2]">{n.sectionName}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {filteredNotes.length > 24 && (
                  <div className="px-3 py-2 bg-[#181A1F] border-t border-[#262932] text-xs text-[#6B7280] font-mono tabular-nums">
                    Showing first 24 of {filteredNotes.length.toLocaleString()} notes (all notes + full audio end marker are encoded in the exported .mid file).
                  </div>
                )}
              </div>
            </section>
          )}

          {/* All Analyzed MIDI Tracks Table */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
            <div className="p-4 border-b border-[#262932] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[#F3F4F6]">
                  Analyzed MIDI Tracks ({midiAnalysis.tracks.length})
                </h2>
                <p className="text-xs text-[#9CA3B2] mt-0.5">
                  Select a track to inspect its piano roll, provenance, confidence, and note range, or download individual .mid clips.
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#262932] bg-[#181A1F] text-xs font-medium text-[#9CA3B2]">
                    <th className="py-2.5 px-4">Track Name</th>
                    <th className="py-2.5 px-3">Ch</th>
                    <th className="py-2.5 px-3">Notes</th>
                    <th className="py-2.5 px-3">Range</th>
                    <th className="py-2.5 px-3">First → Last</th>
                    <th className="py-2.5 px-3">Provenance</th>
                    <th className="py-2.5 px-3">Conf.</th>
                    <th className="py-2.5 px-4 text-right">MIDI File</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#262932] text-xs">
                  {midiAnalysis.tracks.map((tr) => {
                    const isSelected = tr.id === selectedTrack?.id;
                    return (
                      <tr
                        key={tr.id}
                        className={`transition-colors ${
                          isSelected ? 'bg-[#262A34]' : 'hover:bg-[#22252C]'
                        }`}
                      >
                        <td className="py-3 px-4 font-mono whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedTrackId(tr.id);
                              setSectionFilter('ALL');
                            }}
                            className={`text-left font-medium hover:underline ${
                              isSelected ? 'text-amber-400' : 'text-[#F3F4F6]'
                            }`}
                          >
                            {tr.name}
                          </button>
                        </td>
                        <td className="py-3 px-3 font-mono text-[#9CA3B2] whitespace-nowrap">
                          Ch {tr.channel + 1}
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums text-[#F3F4F6]">
                          {tr.noteCount}
                        </td>
                        <td className="py-3 px-3 font-mono text-[#D1D5DB] whitespace-nowrap">
                          {tr.pitchRangeLabel}
                        </td>
                        <td className="py-3 px-3 font-mono text-[11px] tabular-nums text-[#9CA3B2] whitespace-nowrap">
                          {tr.firstNoteLabel} → {tr.lastNoteLabel}
                        </td>
                        <td className="py-3 px-3 text-amber-400/90 whitespace-nowrap">
                          {tr.sourceStatus}
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                          {Math.round(tr.confidence * 100)}%
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleDownloadTrackMidi(tr)}
                            aria-label={`Download MIDI for ${tr.name}`}
                            className="h-7 px-2.5 inline-flex items-center gap-1 rounded border border-[#2B2F38] bg-[#141518] text-[11px] font-medium text-[#D1D5DB] hover:bg-[#2A2E38] hover:text-white transition-colors"
                          >
                            <Download className="w-3 h-3" />
                            <span>.mid</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Bass Event Analysis Report (Bar, Beat, Pitch, Duration, Velocity, Evidence & Confidence) */}
          {midiAnalysis.bassEventReport.length > 0 && (
            <section
              data-testid="bass-event-report-section"
              className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]"
            >
              <div className="p-4 border-b border-[#262932] flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                    <h2 className="text-base font-semibold text-[#F3F4F6]">
                      Bass Event Analysis Report ({midiAnalysis.bassTrackId ?? 'Sub Bass'})
                    </h2>
                  </div>
                  <p className="text-xs text-[#9CA3B2] mt-0.5">
                    {midiAnalysis.bassEventReport.length} total bass events ·{' '}
                    {bassRoleCounts.drone} sustained drones ·{' '}
                    {bassRoleCounts.pulse} rhythmic pulses ·{' '}
                    {bassRoleCounts.impact} decaying impacts ·{' '}
                    Bars without identifiable bass remain silent.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      ['ALL', `All (${midiAnalysis.bassEventReport.length})`],
                      ['sustained-sub-drone', `Sustained Drone (${bassRoleCounts.drone})`],
                      ['rhythmic-bass-pulse', `Rhythmic Pulse (${bassRoleCounts.pulse})`],
                      ['sub-impact-decay', `Sub Impact (${bassRoleCounts.impact})`],
                    ] as const
                  ).map(([roleKey, label]) => (
                    <button
                      key={roleKey}
                      type="button"
                      onClick={() => {
                        setBassRoleFilter(roleKey);
                        setShowAllBassEvents(false);
                      }}
                      className={`h-7 px-2.5 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                        bassRoleFilter === roleKey
                          ? 'bg-amber-500 text-[#141518]'
                          : 'border border-[#2B2F38] bg-[#141518] text-[#9CA3B2] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}

                  <button
                    type="button"
                    onClick={handleDownloadBassReportCsv}
                    className="h-7 px-2.5 inline-flex items-center gap-1 rounded border border-[#2B2F38] bg-[#141518] text-xs font-medium text-[#D1D5DB] hover:bg-[#22252C] transition-colors whitespace-nowrap"
                  >
                    <Download className="w-3 h-3" />
                    <span>Export Report CSV</span>
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#262932] bg-[#181A1F] text-xs font-medium text-[#9CA3B2]">
                      <th className="py-2.5 px-3">Bar</th>
                      <th className="py-2.5 px-2.5">Beat</th>
                      <th className="py-2.5 px-2.5">Pitch</th>
                      <th className="py-2.5 px-2.5">Role</th>
                      <th className="py-2.5 px-2.5">Duration</th>
                      <th className="py-2.5 px-2.5">Vel</th>
                      <th className="py-2.5 px-2.5">Section</th>
                      <th className="py-2.5 px-3">Source Evidence</th>
                      <th className="py-2.5 px-2.5">Provenance</th>
                      <th className="py-2.5 px-3 text-right">Conf.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262932] text-xs">
                    {(showAllBassEvents
                      ? filteredBassReport
                      : filteredBassReport.slice(0, 32)
                    ).map((ev) => (
                      <tr key={ev.index} className="hover:bg-[#22252C]">
                        <td className="py-2 px-3 font-mono tabular-nums text-amber-400 whitespace-nowrap">
                          {ev.bar}
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                          {ev.beat.toFixed(2)}
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-[#F3F4F6] font-medium whitespace-nowrap">
                          <span>
                            {ev.noteName} ({ev.pitch})
                          </span>
                          {ev.configuredFallbackPitch?.used && (
                            <span className="block text-[10px] font-sans font-normal text-amber-400/90">
                              Unresolved · Key Fallback
                            </span>
                          )}
                          {!ev.configuredFallbackPitch?.used &&
                            ev.pitchResolutionStatus === 'estimated' && (
                              <span className="block text-[10px] font-sans font-normal text-sky-400/90">
                                Estimated Pitch
                              </span>
                            )}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          <span
                            className={`text-[11px] font-medium ${
                              ev.role === 'sustained-sub-drone'
                                ? 'text-sky-400'
                                : ev.role === 'sub-impact-decay'
                                  ? 'text-violet-400'
                                  : 'text-amber-300'
                            }`}
                          >
                            {ev.role === 'sustained-sub-drone'
                              ? 'Sustained Drone'
                              : ev.role === 'sub-impact-decay'
                                ? 'Sub Impact'
                                : 'Rhythmic Pulse'}
                          </span>
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                          {ev.durationBeats.toFixed(2)}b ({ev.durationBars.toFixed(2)} bar)
                        </td>
                        <td className="py-2 px-2.5 font-mono tabular-nums text-[#D1D5DB]">
                          {ev.velocity}
                        </td>
                        <td className="py-2 px-2.5 text-[#D1D5DB] whitespace-nowrap">
                          {ev.sectionName}
                        </td>
                        <td className="py-2 px-3 text-[#9CA3B2] max-w-md">
                          {ev.sourceEvidence}
                        </td>
                        <td className="py-2 px-2.5 text-amber-400/90 whitespace-nowrap">
                          {ev.provenance}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-[#F3F4F6] text-right whitespace-nowrap">
                          {Math.round(ev.confidence * 100)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {filteredBassReport.length > 32 && (
                  <div className="px-4 py-2.5 bg-[#181A1F] border-t border-[#262932] flex items-center justify-between text-xs text-[#9CA3B2]">
                    <span className="font-mono tabular-nums">
                      Showing {showAllBassEvents ? filteredBassReport.length : 32} of{' '}
                      {filteredBassReport.length} bass events
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowAllBassEvents((v) => !v)}
                      className="text-amber-400 hover:text-amber-300 font-medium"
                    >
                      {showAllBassEvents
                        ? 'Show compact preview (32)'
                        : `Show all ${filteredBassReport.length} events`}
                    </button>
                  </div>
                )}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
