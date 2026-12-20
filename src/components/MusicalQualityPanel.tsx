import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Cpu,
  Disc3,
  Layers,
  Loader2,
  Waves,
} from 'lucide-react';
import type { TrackConfig } from '../types/analysis';
import { inspectAudioUrl } from '../utils/audioInspector';
import type { MidiProjectAnalysis } from '../utils/midiExporter';

interface MusicalQualityPanelProps {
  config: TrackConfig;
  midiAnalysis: MidiProjectAnalysis;
  onUpdateConfig: (updated: TrackConfig) => void;
}

export const MusicalQualityPanel: React.FC<MusicalQualityPanelProps> = ({
  config,
  midiAnalysis,
  onUpdateConfig,
}) => {
  const [analyzingAudio, setAnalyzingAudio] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);

  const report = midiAnalysis.comparisonReport;
  const musical = config.audioInfo.musicalAnalysis;
  const sectionProfiles = midiAnalysis.sectionEnergyProfiles;

  const handleRunFullAudioAnalysis = async () => {
    if (!config.audioInfo.sourceUrl) return;
    setAnalyzingAudio(true);
    setAnalyzeError(null);
    try {
      const inspected = await inspectAudioUrl(
        config.audioInfo.sourceUrl,
        config.audioInfo.fileName,
        config.audioInfo.mimeType
      );
      onUpdateConfig({
        ...config,
        audioInfo: {
          ...inspected.audioInfo,
          uploadedStems: config.audioInfo.uploadedStems ?? [],
        },
      });
    } catch (err) {
      setAnalyzeError(
        err instanceof Error ? err.message : 'Failed to decode reference audio for DSP analysis.'
      );
    } finally {
      setAnalyzingAudio(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="musical-quality-panel">
      {/* Honesty Disclaimer & Composite Comparison Header */}
      <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#262932] pb-4">
          <div className="space-y-1 max-w-3xl">
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                Reconstruction Comparison &amp; Musical Quality Report
              </h2>
            </div>
            <p className="text-xs text-[#9CA3B2] leading-relaxed">
              {report.disclaimer}
            </p>
          </div>

          <div className="flex flex-col items-end shrink-0">
            <div className="text-[11px] text-[#9CA3B2] uppercase tracking-wider">
              Composite Alignment
            </div>
            <div className="text-2xl font-mono font-bold tabular-nums text-amber-400">
              {report.overallMusicalFidelityScore}%
            </div>
            <div className="text-[11px] font-mono text-[#6B7280]">{report.provenance}</div>
          </div>
        </div>

        {/* Optional CTA to run live full-PCM Phase 2 DSP on bundled reference audio */}
        {!musical && config.audioInfo.sourceUrl && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-[#D1D5DB] max-w-2xl">
              <strong className="text-amber-300">Reference Preset Mode:</strong> Full-PCM Phase 2 analyzers (Kick Variations, 5-Way Sub/Rumble, Percussion Microtiming, Synth Harmonic Evidence) require decoding the full audio file.
            </div>
            <button
              type="button"
              disabled={analyzingAudio}
              onClick={() => void handleRunFullAudioAnalysis()}
              data-testid="run-phase2-dsp-btn"
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              {analyzingAudio ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Analyzing Full Audio…</span>
                </>
              ) : (
                <>
                  <Cpu className="w-3.5 h-3.5" />
                  <span>Run Full DSP Musical Analysis</span>
                </>
              )}
            </button>
            {analyzeError && (
              <p className="w-full text-xs text-rose-400">{analyzeError}</p>
            )}
          </div>
        )}

        {/* 6-Axis Comparison Metric Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">1. Onset Alignment (±{report.onsetAlignment.toleranceMs} ms)</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              {report.onsetAlignment.matchedPct}% matched
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              Mean |Δ| {report.onsetAlignment.meanAbsOffsetMs} ms · Median {report.onsetAlignment.medianOffsetMs} ms ({report.onsetAlignment.evaluatedOnsets} onsets)
            </div>
          </div>

          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">2. Rhythmic Density Match</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              r = {report.rhythmicDensity.correlation.toFixed(2)}
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              Ref {report.rhythmicDensity.referenceOnsetsPerBar}/bar · MIDI {report.rhythmicDensity.midiNotesPerBar}/bar ({report.rhythmicDensity.densityRatio}×)
            </div>
          </div>

          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">3. Low-Freq Envelope</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              {report.lowFreqEnvelope.activeBarOverlapPct}% overlap
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              Silence respect {report.lowFreqEnvelope.silenceRespectPct}% · r = {report.lowFreqEnvelope.correlation.toFixed(2)}
            </div>
          </div>

          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">4. Section Energy Correlation</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              r = {report.sectionEnergy.correlation.toFixed(2)}
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              Across {report.sectionEnergy.perSection.length} arrangement sections
            </div>
          </div>

          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">5. Pitch Resolution Confidence</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              {Math.round(report.pitchConfidence.avgConfidence * 100)}% avg
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              Detected {report.pitchConfidence.detectedPct}% · Est. {report.pitchConfidence.estimatedPct}% · Unres. {report.pitchConfidence.unresolvedPct}%
            </div>
          </div>

          <div className="rounded-md border border-[#262932] bg-[#141518] p-3.5">
            <div className="text-xs text-[#9CA3B2]">6. Event Timing Deviation</div>
            <div className="mt-1 text-lg font-mono font-semibold tabular-nums text-[#F3F4F6]">
              {report.eventTimingDeviation.meanAbsMs} ms avg
            </div>
            <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[#6B7280]">
              {report.eventTimingDeviation.preservedMicrotimingEvents} microtimed · {report.eventTimingDeviation.quantizedEvents} quantized (max {report.eventTimingDeviation.maxAbsMs} ms)
            </div>
          </div>
        </div>
      </section>

      {/* Section Arrangement Energy & MIDI Density Alignment */}
      {sectionProfiles.length > 0 && (
        <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22]">
          <div className="p-4 border-b border-[#262932]">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <h2 className="text-base font-semibold text-[#F3F4F6]">
                Section-Dependent Energy &amp; MIDI Variation Profile
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#9CA3B2]">
              Rhythmic density, low-frequency intensity, brightness, build-up slope, drop impact, and breakdown contrast driving section-specific MIDI variation.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#262932] bg-[#181A1F] text-xs font-medium text-[#9CA3B2]">
                  <th className="py-2.5 px-4">Section</th>
                  <th className="py-2.5 px-3">Bars</th>
                  <th className="py-2.5 px-3">Progression</th>
                  <th className="py-2.5 px-3">Low-End</th>
                  <th className="py-2.5 px-3">Density/Bar</th>
                  <th className="py-2.5 px-3">Build Slope</th>
                  <th className="py-2.5 px-3">Drop / Contrast</th>
                  <th className="py-2.5 px-4">MIDI Variation Strategy</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262932] text-xs">
                {sectionProfiles.map((sp) => (
                  <tr key={sp.sectionId} className="hover:bg-[#22252C]">
                    <td className="py-2.5 px-4 font-medium text-[#F3F4F6] whitespace-nowrap">
                      {sp.sectionName}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-[#9CA3B2] whitespace-nowrap">
                      B{sp.startBar} ({Number(sp.lengthBars.toFixed(1))}b)
                    </td>
                    <td className="py-2.5 px-3 font-mono text-amber-400 whitespace-nowrap">
                      {sp.energyProgression}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sp.lowFreqIntensityDb.toFixed(1)} dB
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sp.rhythmicDensityPerBar.toFixed(1)}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-[#D1D5DB] whitespace-nowrap">
                      {sp.buildUpSlopeDbPerBar >= 0 ? '+' : ''}
                      {sp.buildUpSlopeDbPerBar.toFixed(2)} dB/b
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-[#9CA3B2] whitespace-nowrap">
                      {sp.dropImpactDeltaDb > 0
                        ? `+${sp.dropImpactDeltaDb.toFixed(1)} dB impact`
                        : sp.breakdownContrastDb < 0
                          ? `${sp.breakdownContrastDb.toFixed(1)} dB drop`
                          : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-[#9CA3B2] max-w-sm">
                      {sp.suggestedMidiVariation}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Full-PCM Phase 2 Detail Cards (rendered when musicalAnalysis is present) */}
      {musical && (
        <>
          {/* 1. Kick Reconstruction & Variations */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#262932] pb-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <Disc3 className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                  <h2 className="text-base font-semibold text-[#F3F4F6]">
                    Kick Variations &amp; Transition Analysis ({musical.kickProfile.totalKickEvents} events)
                  </h2>
                </div>
                <p className="mt-1 text-xs text-[#9CA3B2]">
                  {musical.kickProfile.disclaimer}
                </p>
              </div>
              <div className="text-right text-xs font-mono tabular-nums text-[#D1D5DB] shrink-0">
                <div>Avg Tail: {musical.kickProfile.avgTailDurationMs} ms</div>
                <div className="text-[#9CA3B2]">
                  Decay: {musical.kickProfile.avgDecayDbPer100ms} dB/100ms · Conf{' '}
                  {Math.round(musical.kickProfile.avgConfidence * 100)}%
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs font-mono tabular-nums">
              {(Object.entries(musical.kickProfile.variationCounts) as Array<[string, number]>).map(
                ([cls, count]) => (
                  <div
                    key={cls}
                    className="rounded border border-[#262932] bg-[#141518] px-3 py-2"
                  >
                    <div className="text-[11px] text-[#9CA3B2] truncate">{cls}</div>
                    <div className="text-sm font-semibold text-[#F3F4F6] mt-0.5">{count}</div>
                  </div>
                )
              )}
            </div>

            {musical.kickProfile.sectionVariations.length > 0 && (
              <div className="overflow-x-auto rounded border border-[#262932]">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#262932] bg-[#181A1F] text-[#9CA3B2]">
                      <th className="py-2 px-3">Section</th>
                      <th className="py-2 px-3">Dominant Kick Variation</th>
                      <th className="py-2 px-3">Events</th>
                      <th className="py-2 px-3">Avg Tail (ms)</th>
                      <th className="py-2 px-3">Decay (dB/100ms)</th>
                      <th className="py-2 px-3">Transient Sharpness</th>
                      <th className="py-2 px-3 text-right">Conf.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262932] font-mono tabular-nums">
                    {musical.kickProfile.sectionVariations.map((sv) => (
                      <tr key={sv.sectionName} className="hover:bg-[#22252C]">
                        <td className="py-2 px-3 font-sans text-[#F3F4F6]">{sv.sectionName}</td>
                        <td className="py-2 px-3 text-amber-400">{sv.dominantVariation}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{sv.eventCount}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{sv.avgTailDurationMs}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{sv.avgDecayDbPer100ms}</td>
                        <td className="py-2 px-3 text-[#D1D5DB]">{sv.avgTransientSharpness}</td>
                        <td className="py-2 px-3 text-right text-[#F3F4F6]">
                          {Math.round(sv.confidence * 100)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {musical.kickProfile.transitions.length > 0 && (
              <div className="text-xs text-[#9CA3B2]">
                <span className="font-medium text-[#E5E7EB]">
                  Detected Reverse / Impact Transitions ({musical.kickProfile.transitions.length}):
                </span>{' '}
                {musical.kickProfile.transitions
                  .slice(0, 8)
                  .map(
                    (t) =>
                      `B${t.barNumber} (${t.type}, ${t.tailDurationMs}ms, ${Math.round(t.confidence * 100)}%)`
                  )
                  .join(' · ')}
              </div>
            )}
          </section>

          {/* 2. Sub/Rumble 5-Way Differentiation + 3. Percussion & Groove Microtiming */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-3">
              <div className="flex items-center gap-2 border-b border-[#262932] pb-3">
                <Waves className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="text-base font-semibold text-[#F3F4F6]">
                    Sub &amp; Rumble 5-Way Differentiation
                  </h2>
                  <p className="text-xs text-[#9CA3B2]">
                    {musical.subRumbleProfile.bars.length} bars classified ·{' '}
                    {musical.subRumbleProfile.silentOrAmbiguousBarsOmitted} silent/kick-only bars left uninvented
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs font-mono tabular-nums">
                {(
                  Object.entries(musical.subRumbleProfile.categoryCounts) as Array<[string, number]>
                ).map(([cat, count]) => (
                  <div
                    key={cat}
                    className="rounded border border-[#262932] bg-[#141518] px-3 py-2"
                  >
                    <div className="text-[11px] text-[#9CA3B2] truncate">{cat}</div>
                    <div className="text-sm font-semibold text-[#F3F4F6] mt-0.5">{count} bars</div>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-3">
              <div className="flex items-center gap-2 border-b border-[#262932] pb-3">
                <Activity className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="text-base font-semibold text-[#F3F4F6]">
                    Percussion &amp; Groove Microtiming
                  </h2>
                  <p className="text-xs text-[#9CA3B2]">
                    Swing {(musical.percussionGroove.swingRatio * 100).toFixed(1)}% · Mean Δ{' '}
                    {musical.percussionGroove.avgMicrotimingMs} ms (σ{' '}
                    {musical.percussionGroove.stdMicrotimingMs} ms) · Offbeat{' '}
                    {Math.round(musical.percussionGroove.offbeatRatio * 100)}% · Syncopation{' '}
                    {Math.round(musical.percussionGroove.syncopationIndex * 100)}%
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs font-mono tabular-nums">
                {(
                  Object.entries(musical.percussionGroove.instrumentCounts) as Array<
                    [string, number]
                  >
                ).map(([inst, count]) => (
                  <div
                    key={inst}
                    className="rounded border border-[#262932] bg-[#141518] px-3 py-2"
                  >
                    <div className="text-[11px] text-[#9CA3B2] truncate">{inst}</div>
                    <div className="text-sm font-semibold text-[#F3F4F6] mt-0.5">{count} hits</div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* 4. Synth & Harmonic Reconstruction (Measured Spectral Evidence vs Estimated Pitch) */}
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#262932] pb-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold text-[#F3F4F6]">
                  Synth &amp; Harmonic Reconstruction ({musical.synthHarmonic.segments.length} windows)
                </h2>
                <p className="mt-0.5 text-xs text-[#9CA3B2]">
                  {musical.synthHarmonic.disclaimer}
                </p>
              </div>
              <div className="text-xs font-mono tabular-nums text-[#9CA3B2] text-right shrink-0">
                <div>Repeating Motifs: {musical.synthHarmonic.repeatingMotifs.length}</div>
                <div>Harmonic Changes: {musical.synthHarmonic.harmonicChangeBars.length} bars</div>
              </div>
            </div>

            <div className="overflow-x-auto rounded border border-[#262932]">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#262932] bg-[#181A1F] text-[#9CA3B2]">
                    <th className="py-2 px-3">Bars</th>
                    <th className="py-2 px-3">Section</th>
                    <th className="py-2 px-3">Texture Class</th>
                    <th className="py-2 px-3">Measured Spectral Evidence</th>
                    <th className="py-2 px-3">Estimated MIDI Pitch</th>
                    <th className="py-2 px-3">Bass Relation</th>
                    <th className="py-2 px-3 text-right">Conf.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#262932] font-mono tabular-nums">
                  {musical.synthHarmonic.segments
                    .filter((s) => s.textureClass !== 'none')
                    .slice(0, 18)
                    .map((seg) => (
                      <tr key={`${seg.barStart}-${seg.barEnd}`} className="hover:bg-[#22252C]">
                        <td className="py-2 px-3 text-amber-400 whitespace-nowrap">
                          B{seg.barStart}–{seg.barEnd}
                        </td>
                        <td className="py-2 px-3 font-sans text-[#D1D5DB] whitespace-nowrap">
                          {seg.sectionName}
                        </td>
                        <td className="py-2 px-3 text-[#F3F4F6] whitespace-nowrap">
                          {seg.textureClass}
                        </td>
                        <td className="py-2 px-3 text-[#9CA3B2] whitespace-nowrap">
                          {seg.measuredSpectralEvidence.midHighRmsDb} dB ·{' '}
                          {seg.measuredSpectralEvidence.spectralCentroidHz} Hz · flat{' '}
                          {seg.measuredSpectralEvidence.spectralFlatness}
                        </td>
                        <td className="py-2 px-3 text-sky-400 whitespace-nowrap">
                          {seg.estimatedPitchNames.length > 0
                            ? `${seg.estimatedPitchNames.join(', ')} (${seg.pitchResolutionStatus})`
                            : 'Unpitched / Unresolved'}
                        </td>
                        <td className="py-2 px-3 text-[#D1D5DB] whitespace-nowrap">
                          {seg.bassRelationship}
                        </td>
                        <td className="py-2 px-3 text-right text-[#F3F4F6]">
                          {Math.round(seg.confidence * 100)}%
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {/* Honest limitation footer */}
      <div className="rounded-md border border-[#262932] bg-[#181A1F] px-4 py-3 flex items-start gap-2.5 text-xs text-[#9CA3B2]">
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          <strong className="text-[#E5E7EB]">Boundary of Stereo Master Analysis:</strong> Technical MIDI validity (balanced note-on/note-off, zero overlaps, exact bar/pre-roll sync) does not guarantee exact musical reconstruction. All pitch estimates, kick variations, and synth motifs derived from mixed stereo audio remain editable approximations intended for DAW review.
        </span>
      </div>
    </div>
  );
};
