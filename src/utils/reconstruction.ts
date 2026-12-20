import type {
  AbletonReconstructionPlan,
  AbletonResetCue,
  AbletonTrackSpec,
  AnalysisModuleId,
  DawCompatibilityReport,
  MasteringProfile,
  ProvenanceStatus,
  TimelineSection,
  TimeSignatureOption,
  TrackConfig,
  ValidationErrors,
} from '../types/analysis';
import { DEFAULT_MIDI_DRUM_MAP } from '../data/seeMeComingPreset';
import { detectArrangementSections } from './arrangementDetector';
import {
  DEFAULT_DAW_EDITION,
  findIncompatibleDevicesInStrings,
  getDawProfile,
  resolveEditionDevices,
} from './dawRegistry';

export const ALL_MODULE_META: Array<{
  id: AnalysisModuleId;
  label: string;
  description: string;
}> = [
  {
    id: 'arrangement',
    label: 'Arrangement & Locators',
    description: 'Bar-accurate timeline markers, section durations, and pre-roll alignment',
  },
  {
    id: 'kick-bass',
    label: 'Kick & Bass Microstructure',
    description: 'Attack/tok, body, tail pitch envelopes, and sub-bass layering',
  },
  {
    id: 'drums-percussion',
    label: 'Drums & 16th-Note Percussion',
    description: 'Backbeat claps, offbeat open hats/rides, crashes, and build-up rolls',
  },
  {
    id: 'vocals',
    label: 'Vocals & Chop Routing',
    description: 'Formant/pitch layers, dry pre-drop cuts, and gated vocal slice chains',
  },
  {
    id: 'synths-sounddesign',
    label: 'Synths, Drones & Screeches',
    description: 'Harmonic pads, pitch-bend screeches, industrial stabs, and FX risers',
  },
  {
    id: 'automation-fx',
    label: 'Automation & Reset Cues',
    description: 'HPF build sweeps, hard reverb mutes, stereo width narrowing, and sidechain',
  },
  {
    id: 'mastering-dynamics',
    label: 'Master Bus & Loudness Target',
    description: 'Mid/Side low-cut, bus compression, soft clipping, and brickwall limiting plan',
  },
];

export const MASTERING_PROFILES: Record<
  MasteringProfile,
  {
    label: string;
    targetLufs: number;
    truePeakCeiling: number;
    description: string;
  }
> = {
  'pre-master': {
    label: 'Pre-Master (Headroom)',
    targetLufs: -12.0,
    truePeakCeiling: -3.0,
    description: 'Clean -4 to -2 dBTP headroom for external mastering with no aggressive limiting.',
  },
  'club-master': {
    label: 'Club Master (Recommended)',
    targetLufs: -8.0,
    truePeakCeiling: -1.0,
    description: 'Warehouse / club playback target (-8.0 LUFS, -1.0 dBTP true-peak ceiling).',
  },
  'streaming-master': {
    label: 'Streaming Master',
    targetLufs: -14.0,
    truePeakCeiling: -1.0,
    description: 'Streaming platform loudness normalization target (-14.0 LUFS, -1.0 dBTP).',
  },
  custom: {
    label: 'Custom Target',
    targetLufs: -8.0,
    truePeakCeiling: -1.0,
    description: 'User-defined loudness and true-peak ceiling targets.',
  },
};

export const MASTERING_PLAN_DISCLAIMER =
  'Settings plan only: TrackSpec Studio recommends Ableton device parameters and target metering ceilings; it does not render, limit, or export mastered audio files.';

export function isSeeMeComingPreset(config: TrackConfig): boolean {
  return (
    config.id === 'preset-see-me-coming' ||
    config.audioInfo.measurementSource === 'reference-dsp'
  );
}

/**
 * Safely migrates legacy saved TrackConfig objects from localStorage so older presets
 * keep working seamlessly after the TrackSpec Studio upgrade.
 */
export function migrateTrackConfig(raw: Partial<TrackConfig> & { id: string }): TrackConfig {
  const audioRaw = raw.audioInfo ?? ({} as TrackConfig['audioInfo']);
  const dawEdition = raw.dawEdition ?? DEFAULT_DAW_EDITION;
  const masteringProfile: MasteringProfile = raw.masteringProfile ?? 'club-master';
  const samplePeakDbfs =
    typeof audioRaw.samplePeakDbfs === 'number'
      ? audioRaw.samplePeakDbfs
      : typeof audioRaw.peakDbfs === 'number'
        ? audioRaw.peakDbfs
        : -1.0;

  return {
    id: raw.id,
    trackTitle: raw.trackTitle ?? 'Untitled Track',
    artistOrProject: raw.artistOrProject ?? '',
    referenceNotes: raw.referenceNotes ?? '',
    bpm: typeof raw.bpm === 'number' && Number.isFinite(raw.bpm) ? raw.bpm : 155,
    preRollSeconds:
      typeof raw.preRollSeconds === 'number' && Number.isFinite(raw.preRollSeconds)
        ? raw.preRollSeconds
        : 0,
    timeSignature: raw.timeSignature ?? '4/4',
    keyRoot: raw.keyRoot ?? 'B',
    keyScale: raw.keyScale ?? 'Minor',
    gridSubdivision: raw.gridSubdivision ?? '1/16 Straight',
    dawEdition,
    sampleRate: raw.sampleRate ?? 48000,
    bitDepth: raw.bitDepth ?? '24-bit',
    instrumentEngine: raw.instrumentEngine ?? 'ableton-stock',
    kickStrategy: raw.kickStrategy ?? 'two-layer-tok-tail',
    masteringProfile,
    targetLufs:
      typeof raw.targetLufs === 'number' && Number.isFinite(raw.targetLufs)
        ? raw.targetLufs
        : MASTERING_PROFILES[masteringProfile].targetLufs,
    truePeakCeiling:
      typeof raw.truePeakCeiling === 'number' && Number.isFinite(raw.truePeakCeiling)
        ? raw.truePeakCeiling
        : MASTERING_PROFILES[masteringProfile].truePeakCeiling,
    strictnessMode: raw.strictnessMode ?? 'exact-reconstruction',
    includeReferenceAudioTrack: Boolean(raw.includeReferenceAudioTrack),
    midiDrumMap: {
      ...DEFAULT_MIDI_DRUM_MAP,
      ...(raw.midiDrumMap ?? {}),
    },
    customTimeline: raw.customTimeline,
    aiInterpretation: raw.aiInterpretation ?? null,
    modules: {
      arrangement: true,
      'kick-bass': true,
      'drums-percussion': true,
      vocals: true,
      'synths-sounddesign': true,
      'automation-fx': true,
      'mastering-dynamics': true,
      ...(raw.modules ?? {}),
    },
    audioInfo: {
      fileName: audioRaw.fileName ?? 'manual-spec.wav',
      sourceUrl: audioRaw.sourceUrl ?? null,
      fileSizeBytes: audioRaw.fileSizeBytes ?? 0,
      mimeType: audioRaw.mimeType ?? 'audio/wav',
      durationSec:
        typeof audioRaw.durationSec === 'number' && audioRaw.durationSec > 0
          ? audioRaw.durationSec
          : 240,
      sampleRate: audioRaw.sampleRate ?? 48000,
      channels: audioRaw.channels ?? 2,
      bitrateKbps: audioRaw.bitrateKbps,
      peakDbfs: samplePeakDbfs,
      samplePeakDbfs,
      truePeakDbtp:
        typeof audioRaw.truePeakDbtp === 'number' || audioRaw.truePeakDbtp === null
          ? audioRaw.truePeakDbtp
          : null,
      rmsDbfs: typeof audioRaw.rmsDbfs === 'number' ? audioRaw.rmsDbfs : -12.0,
      integratedLufs:
        typeof audioRaw.integratedLufs === 'number' || audioRaw.integratedLufs === null
          ? audioRaw.integratedLufs
          : null,
      loudnessRangeLu:
        typeof audioRaw.loudnessRangeLu === 'number' || audioRaw.loudnessRangeLu === null
          ? audioRaw.loudnessRangeLu
          : null,
      loudnessMethod: audioRaw.loudnessMethod,
      loudnessProvenance:
        audioRaw.loudnessProvenance ??
        (audioRaw.measurementSource === 'reference-dsp'
          ? 'Reference Preset'
          : audioRaw.measurementSource === 'web-audio-decoded'
            ? 'Measured DSP'
            : 'Not Measured'),
      stereoCorrelation:
        typeof audioRaw.stereoCorrelation === 'number' ? audioRaw.stereoCorrelation : 0.7,
      measurementSource: audioRaw.measurementSource ?? 'manual-metadata',
      provenance:
        audioRaw.provenance ??
        (audioRaw.measurementSource === 'reference-dsp'
          ? 'Reference Preset'
          : audioRaw.measurementSource === 'web-audio-decoded'
            ? 'Measured DSP'
            : 'Manually Configured'),
      analyzedFullDuration: audioRaw.analyzedFullDuration,
      waveformPeaks: Array.isArray(audioRaw.waveformPeaks) ? audioRaw.waveformPeaks : [],
      spectralBands: Array.isArray(audioRaw.spectralBands) ? audioRaw.spectralBands : [],
      spectralMeta: audioRaw.spectralMeta,
      tempoAnalysis: audioRaw.tempoAnalysis,
      keyEstimate: audioRaw.keyEstimate,
      detectedOnsets: audioRaw.detectedOnsets,
      featureFrames: audioRaw.featureFrames,
      detectedOnsetGrid: audioRaw.detectedOnsetGrid,
      uploadedStems: audioRaw.uploadedStems ?? [],
    },
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
  };
}

export function beatsPerBarFromSignature(sig: TimeSignatureOption): number {
  if (sig === '3/4') return 3;
  if (sig === '6/8') return 3;
  return 4;
}

export function barsToSeconds(
  bars: number,
  bpm: number,
  timeSignature: TimeSignatureOption = '4/4'
): number {
  const beatsPerBar = beatsPerBarFromSignature(timeSignature);
  const secondsPerBeat = 60 / bpm;
  return bars * beatsPerBar * secondsPerBeat;
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const wholeSecs = Math.floor(secs);
  const ms = Math.round((secs - wholeSecs) * 1000);
  const carrySec = ms === 1000 ? 1 : 0;
  const finalMs = ms === 1000 ? 0 : ms;
  const totalWhole = wholeSecs + carrySec;
  const finalMin = mins + Math.floor(totalWhole / 60);
  const finalSec = totalWhole % 60;
  return `${String(finalMin).padStart(2, '0')}:${String(finalSec).padStart(2, '0')}.${String(finalMs).padStart(3, '0')}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateTrackConfig(config: TrackConfig): ValidationErrors {
  const errors: ValidationErrors = {};

  if (!config.trackTitle || config.trackTitle.trim().length < 2) {
    errors.trackTitle = 'Track title is required (minimum 2 characters).';
  }

  if (!Number.isFinite(config.bpm) || config.bpm < 40 || config.bpm > 240) {
    errors.bpm = 'BPM must be a number between 40 and 240.';
  }

  if (
    !Number.isFinite(config.preRollSeconds) ||
    config.preRollSeconds < 0 ||
    config.preRollSeconds > 30
  ) {
    errors.preRollSeconds = 'Pre-roll offset must be between 0.000 s and 30.000 s.';
  }

  if (
    !Number.isFinite(config.targetLufs) ||
    config.targetLufs < -24 ||
    config.targetLufs > -2
  ) {
    errors.targetLufs = 'Target loudness must be between -24.0 LUFS and -2.0 LUFS.';
  }

  const enabledCount = Object.values(config.modules).filter(Boolean).length;
  if (enabledCount === 0) {
    errors.modules = 'Select at least one reconstruction module.';
  }

  if (
    !Number.isFinite(config.audioInfo.durationSec) ||
    config.audioInfo.durationSec <= 0
  ) {
    errors.audioDuration = 'Audio duration must be greater than 0 seconds.';
  }

  return errors;
}

export function hasValidationErrors(errors: ValidationErrors): boolean {
  return Object.keys(errors).length > 0;
}

function buildGenericTechnoTemplateTimeline(config: TrackConfig): TimelineSection[] {
  const barSec = barsToSeconds(1, config.bpm, config.timeSignature);
  const preRoll = Math.max(0, config.preRollSeconds);
  const maxDuration = config.audioInfo.durationSec;

  const template: Array<{
    id: string;
    name: string;
    category: TimelineSection['category'];
    bars: number;
    summary: string;
  }> = [
    { id: 'tmpl-intro', name: 'Intro', category: 'Intro', bars: 16, summary: 'Computed template intro section (edit bars or upload audio to detect actual boundaries)' },
    { id: 'tmpl-build-1', name: 'Build-up 1', category: 'Build-up', bars: 16, summary: 'Computed template tension build into Drop 1' },
    { id: 'tmpl-drop-1', name: 'Drop 1', category: 'Drop', bars: 32, summary: 'Computed template primary drop groove' },
    { id: 'tmpl-break', name: 'Break', category: 'Break', bars: 16, summary: 'Computed template mid-track breakdown' },
    { id: 'tmpl-build-2', name: 'Build-up 2', category: 'Build-up', bars: 16, summary: 'Computed template second tension build' },
    { id: 'tmpl-drop-2', name: 'Drop 2', category: 'Drop', bars: 32, summary: 'Computed template climax drop section' },
    { id: 'tmpl-outro', name: 'Outro', category: 'Outro', bars: 16, summary: 'Computed template outro decay' },
  ];

  const out: TimelineSection[] = [];
  if (preRoll > 0.005) {
    out.push({
      id: 'preroll',
      name: 'Pre-Roll Offset',
      category: 'Intro',
      startBar: 0,
      lengthBars: Number((preRoll / barSec).toFixed(2)),
      startSec: 0,
      endSec: Number(preRoll.toFixed(3)),
      durationSec: Number(preRoll.toFixed(3)),
      lufs: null,
      timeStatus: 'Manually Configured',
      summary: `${preRoll.toFixed(3)} s manual pre-roll offset before Bar 1`,
    });
  }

  let cursorSec = preRoll;
  let cursorBar = 1;
  for (const item of template) {
    if (cursorSec >= maxDuration - 0.1) break;
    const rawDur = item.bars * barSec;
    const endSec = Math.min(maxDuration, cursorSec + rawDur);
    const actualDur = Math.max(0.1, endSec - cursorSec);
    const actualBars = Number((actualDur / barSec).toFixed(2));
    out.push({
      id: item.id,
      name: item.name,
      category: item.category,
      startBar: cursorBar,
      lengthBars: actualBars,
      startSec: Number(cursorSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      durationSec: Number(actualDur.toFixed(3)),
      lufs: null,
      timeStatus: 'Computed Template',
      summary: item.summary,
    });
    cursorSec = endSec;
    cursorBar += item.bars;
  }

  return out;
}

export function recalculateTimelineTimings(
  sections: TimelineSection[],
  bpm: number,
  preRollSeconds: number,
  timeSignature: TimeSignatureOption,
  maxDurationSec: number
): TimelineSection[] {
  const barSec = barsToSeconds(1, bpm, timeSignature);
  const preRoll = Math.max(0, preRollSeconds);
  const out: TimelineSection[] = [];

  for (const sec of sections) {
    if (sec.startBar === 0) {
      out.push({
        ...sec,
        startSec: 0,
        endSec: Number(preRoll.toFixed(3)),
        durationSec: Number(preRoll.toFixed(3)),
        lengthBars: Number((preRoll / barSec).toFixed(2)),
      });
    } else {
      const startSec = preRoll + (sec.startBar - 1) * barSec;
      const endSec = Math.min(maxDurationSec, startSec + sec.lengthBars * barSec);
      const durationSec = Math.max(0.1, endSec - startSec);
      out.push({
        ...sec,
        startSec: Number(startSec.toFixed(3)),
        endSec: Number(endSec.toFixed(3)),
        durationSec: Number(durationSec.toFixed(3)),
      });
    }
  }
  return out;
}

export function computeTimelineForConfig(
  config: TrackConfig,
  referenceSections: TimelineSection[]
): TimelineSection[] {
  // 1. User-edited custom timeline always takes priority
  if (config.customTimeline && config.customTimeline.length > 0) {
    return recalculateTimelineTimings(
      config.customTimeline,
      config.bpm,
      config.preRollSeconds,
      config.timeSignature,
      config.audioInfo.durationSec
    );
  }

  // 2. Uploaded custom audio -> use real full-length arrangement detector (NEVER copy See Me Coming!)
  if (config.audioInfo.measurementSource === 'web-audio-decoded') {
    if (config.audioInfo.featureFrames && config.audioInfo.featureFrames.length > 0) {
      return detectArrangementSections(
        config.audioInfo.featureFrames,
        config.bpm,
        config.preRollSeconds,
        config.timeSignature,
        config.audioInfo.durationSec
      );
    }
    return buildGenericTechnoTemplateTimeline(config);
  }

  // 3. See Me Coming reference preset ONLY
  if (isSeeMeComingPreset(config)) {
    const isExactPresetTiming =
      config.bpm === 160 &&
      Math.abs(config.preRollSeconds - 0.75) < 0.001 &&
      config.timeSignature === '4/4';

    if (isExactPresetTiming) {
      return referenceSections;
    }

    const barSec = barsToSeconds(1, config.bpm, config.timeSignature);
    const preRoll = Math.max(0, config.preRollSeconds);
    const computed: TimelineSection[] = [];
    if (preRoll > 0.005) {
      computed.push({
        id: 'preroll',
        name: 'Pre-Roll / Pickup Riser',
        category: 'Intro',
        startBar: 0,
        lengthBars: Number((preRoll / barSec).toFixed(2)),
        startSec: 0,
        endSec: Number(preRoll.toFixed(3)),
        durationSec: Number(preRoll.toFixed(3)),
        lufs: null,
        timeStatus: 'Computed Template',
        summary: `${preRoll.toFixed(3)} s pickup offset aligning Bar 1.1.1 to ${formatTimecode(preRoll)}`,
      });
    }

    let cursorSec = preRoll;
    let cursorBar = 1;
    const maxDuration = config.audioInfo.durationSec;

    for (const sec of referenceSections) {
      if (sec.id === 'preroll') continue;
      if (cursorSec >= maxDuration - 0.1) break;
      const rawDur = sec.lengthBars * barSec;
      const endSec = Math.min(maxDuration, cursorSec + rawDur);
      const actualDur = Math.max(0.1, endSec - cursorSec);
      const actualBars = Number((actualDur / barSec).toFixed(2));
      computed.push({
        ...sec,
        startBar: cursorBar,
        lengthBars: actualBars,
        startSec: Number(cursorSec.toFixed(3)),
        endSec: Number(endSec.toFixed(3)),
        durationSec: Number(actualDur.toFixed(3)),
        timeStatus: 'Computed Template',
      });
      cursorSec = endSec;
      cursorBar += sec.lengthBars;
    }

    return computed;
  }

  // 4. Manual metadata project (not See Me Coming, no uploaded audio) -> generic computed template
  return buildGenericTechnoTemplateTimeline(config);
}

function buildLiteTracks(
  config: TrackConfig,
  keyLabel: string
): AbletonTrackSpec[] {
  const tracks: AbletonTrackSpec[] = [];
  let idx = 1;
  const maxTracks = 8;

  // Optional reference audio track counts against Live 12 Lite's 8-track limit!
  if (config.includeReferenceAudioTrack) {
    tracks.push({
      index: idx++,
      group: 'REFERENCE',
      trackType: 'Audio',
      name: '00_Reference_Audio',
      moduleId: 'reference',
      sourceInstrument: 'Audio Track (Unwarped Reference, Routed to Ext. Out)',
      nativeDevices: ['Utility'],
      midiPattern: `Place ${config.audioInfo.fileName} at 1.1.1 (Bar 1 downbeat at ${formatTimecode(config.preRollSeconds)})`,
      fxChain: ['Utility (Gain 0 dB, Bypass Master Chain via Ext. Out)'],
      stereoRule: 'Original stereo reference (muted during export)',
    });
  }

  if (config.modules['kick-bass']) {
    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '01_Kick_Main',
      moduleId: 'kick-bass',
      sourceInstrument: 'Drum Rack (Kick Layers: Main / Build / Tight / Sub-Bloom Pads)',
      nativeDevices: ['Drum Rack', 'Channel EQ', 'Saturator', 'Utility'],
      midiPattern: `4/4 kick triggers @ ${config.bpm} BPM (MIDI ${config.midiDrumMap.kickMain}/${config.midiDrumMap.kickAlt}); switch pads per drop`,
      fxChain: [
        'Channel EQ (Low +1.5 dB, Mid Cut 300 Hz, High +2.0 dB for tok)',
        'Saturator (Soft Clip ON, Drive +4.0 dB)',
        'Utility (Bass Mono ON <150 Hz, Width 0%)',
      ],
      stereoRule: 'Strictly mono centered',
    });

    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '02_Sub_Rumble_Bass',
      moduleId: 'kick-bass',
      sourceInstrument: 'Drift (Mono Sub / Industrial Rumble Layer)',
      nativeDevices: ['Drift', 'Saturator', 'EQ Three', 'Compressor', 'Utility'],
      midiPattern: `Sustained ${keyLabel} pedal drone in Intro/Breaks + sidechained rumble in Drops`,
      fxChain: [
        'Saturator (Drive +6.0 dB, Soft Clip ON)',
        'EQ Three (Kill Highs, Low Freq 150 Hz)',
        'Compressor (Sidechain from 01_Kick_Main, Ratio 6:1)',
        'Utility (Bass Mono ON <140 Hz)',
      ],
      stereoRule: 'Sub <140 Hz mono, upper saturation moderate width',
    });
  }

  if (config.modules['drums-percussion']) {
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '03_Drums_Kit_Rack',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack (Clap, Build Snare, Offbeat Open Hat, Ride & Percs)',
      nativeDevices: ['Drum Rack', 'Channel EQ', 'Auto Filter', 'Overdrive', 'Compressor'],
      midiPattern: `Clap (${config.midiDrumMap.clap}) on 2 & 4, Snare (${config.midiDrumMap.snare}) rolls, Open Hat (${config.midiDrumMap.openHat}) offbeats`,
      fxChain: [
        'Channel EQ (HPF 180 Hz, High Shelf +2.0 dB)',
        'Auto Filter (HPF Sweep Automation for Build-ups)',
        'Overdrive (Drive 20%, Dry/Wet 25%)',
        'Compressor (Sidechain Ducking from Kick)',
      ],
      stereoRule: 'Clap/Snare centered, hats & rides controlled stereo',
    });
  }

  if (config.modules['synths-sounddesign']) {
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '04_Synths_Pads_Screech',
      moduleId: 'synths-sounddesign',
      sourceInstrument: 'Drift (Dark Unison Pad / Harmonic Texture)',
      nativeDevices: ['Drift', 'Auto Filter', 'Reverb', 'Utility'],
      midiPattern: `${keyLabel} sustained chords & dark warehouse atmosphere`,
      fxChain: [
        'Auto Filter (LPF 1.2 kHz → 5.0 kHz Automation)',
        'Reverb (Decay 4.2 s, Dry/Wet 42%)',
        'Utility (Width 125%, Bass Mono <140 Hz)',
      ],
      stereoRule: 'Wide stereo pad above 150 Hz',
    });
  }

  if (config.modules.vocals && tracks.length < maxTracks) {
    tracks.push({
      index: idx++,
      group: 'VOCALS',
      trackType: 'Audio',
      name: '05_Vocals_Audio',
      moduleId: 'vocals',
      sourceInstrument: 'Audio Track (Formant / Dry Pre-Drop / Gated Chops via Clip Automation)',
      nativeDevices: ['Channel EQ', 'Gate', 'Compressor', 'Overdrive', 'Reverb'],
      midiPattern: 'Manual audio clip placement for hooks, dry pre-drop cuts, and 16th chops',
      fxChain: [
        'Channel EQ (HPF 160 Hz, Mid +2.5 dB)',
        'Gate (Automate ON for rhythmic vocal chops)',
        'Compressor (Ratio 4:1)',
        'Reverb (Automate Wet 0% on dry pre-drop cuts)',
      ],
      stereoRule: 'Dry vocal center, automated reverb throws wide',
    });
  }

  if (config.modules['automation-fx'] && tracks.length < maxTracks) {
    tracks.push({
      index: idx++,
      group: 'FX',
      trackType: 'Audio',
      name: '06_FX_Risers_Impacts',
      moduleId: 'automation-fx',
      sourceInstrument: 'Audio Track (Pre-Roll Riser, Impacts, Crashes & Outro Delay)',
      nativeDevices: ['Auto Filter', 'Saturator', 'Delay', 'Reverb', 'Utility'],
      midiPattern: `Pre-Roll (${formatTimecode(0)}–${formatTimecode(config.preRollSeconds)}), section impacts & outro echo`,
      fxChain: [
        'Auto Filter (Sweeps)',
        'Saturator (Drive +3.0 dB)',
        'Delay (Ping-Pong Mode ON for Outro)',
        'Utility (Hard Mute Automation before Drops)',
      ],
      stereoRule: 'Wide cinematic sweeps and stereo outro decay',
    });
  }

  // If budget allows (<= 8 total tracks), give the lead/screech its own dedicated MIDI track!
  if (config.modules['synths-sounddesign'] && tracks.length < maxTracks) {
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '07_Screech_Lead',
      moduleId: 'synths-sounddesign',
      sourceInstrument: 'Drift (Detuned Saw / Cross-Mod Glide Screech)',
      nativeDevices: ['Drift', 'Saturator', 'Overdrive', 'Channel EQ', 'Compressor'],
      midiPattern: `${keyLabel} high-tension glide & siren stabs in Pre-Build and Drops`,
      fxChain: [
        'Saturator (Drive +9.0 dB, Soft Clip ON)',
        'Overdrive (Drive 35%, Tone 60%)',
        'Channel EQ (HPF 250 Hz, Mid +3.0 dB)',
        'Compressor (Kick Sidechain Ducking)',
      ],
      stereoRule: 'Focused center-mid punch',
    });
  }

  return tracks.slice(0, maxTracks).map((t, i) => ({ ...t, index: i + 1 }));
}

function buildStandardTracks(
  config: TrackConfig,
  keyLabel: string
): AbletonTrackSpec[] {
  const isStockOnly = config.instrumentEngine === 'ableton-stock';
  const synthMainLabel = isStockOnly ? 'Drift' : 'Serum / Vital (or Drift)';
  const fmSynthLabel = isStockOnly ? 'Drift' : 'Phase Plant / Drift';
  const isPreset = isSeeMeComingPreset(config);

  const tracks: AbletonTrackSpec[] = [];
  let idx = 1;

  if (config.includeReferenceAudioTrack) {
    tracks.push({
      index: idx++,
      group: 'REFERENCE',
      trackType: 'Audio',
      name: '00_Reference_Audio',
      moduleId: 'reference',
      sourceInstrument: 'Audio Track (Unwarped Reference, Routed to Ext. Out)',
      nativeDevices: ['Utility'],
      midiPattern: `Place ${config.audioInfo.fileName} at 1.1.1 (Bar 1 downbeat at ${formatTimecode(config.preRollSeconds)})`,
      fxChain: ['Utility (Gain 0 dB, Bypass Master Chain via Ext. Out)'],
      stereoRule: 'Original stereo reference (muted during export)',
    });
  }

  if (config.modules['kick-bass']) {
    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '01_Sub_Drone_Bass',
      moduleId: 'kick-bass',
      sourceInstrument: `${synthMainLabel} (Mono Sub & Harmonic Drone Layer)`,
      nativeDevices: ['Drift', 'Saturator', 'EQ Eight', 'Compressor', 'Utility'],
      midiPattern: `Sustained pedal & rhythmic low-end movement in ${keyLabel}`,
      fxChain: [
        'Saturator (Soft Sine, Drive +4.5 dB)',
        'EQ Eight (LPF 260 Hz Sub Focus + Side Low-Cut 140 Hz)',
        'Compressor (Sidechain from Kick, Ratio 5:1)',
        'Utility (Bass Mono <140 Hz)',
      ],
      stereoRule: 'Sub <140 Hz mono, upper saturation moderate width',
    });

    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '02_Kick_Buildup',
      moduleId: 'kick-bass',
      sourceInstrument: 'Drum Rack / Simpler (Punchy 909 Kick)',
      nativeDevices: ['Drum Rack', 'Drum Buss', 'Auto Filter'],
      midiPattern: `4/4 quarter notes (${config.bpm} BPM) in Build-up sections`,
      fxChain: ['Drum Buss (Drive 18%, Boom OFF)', 'Auto Filter (HPF Sweep 30→450 Hz)'],
      stereoRule: 'Mono centered',
    });

    if (config.kickStrategy === 'two-layer-tok-tail') {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03A_Kick_Main_Tok_Punch',
        moduleId: 'kick-bass',
        sourceInstrument: 'Simpler (0–45 ms Transient Layer)',
        nativeDevices: ['Simpler', 'EQ Eight', 'Drum Buss', 'Utility'],
        midiPattern: '4/4 primary drop kicks (mute on 8-bar fill resets)',
        fxChain: [
          'EQ Eight (HPF 120 Hz, Peak +3 dB @ 1.9 kHz)',
          'Drum Buss (Transients +0.35, Crunch 15%)',
          'Utility (Width 0%)',
        ],
        stereoRule: 'Mono centered',
      });
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03B_Kick_Main_Crunch_Tail',
        moduleId: 'kick-bass',
        sourceInstrument: isStockOnly
          ? 'Drift / Simpler (45–375 ms Distorted Sub Tail)'
          : 'Kick 2 / Resampled Tail (or Simpler)',
        nativeDevices: ['Simpler', 'Dynamic Tube', 'EQ Eight', 'Saturator', 'Utility'],
        midiPattern: `4/4 aligned to Tok; low-end body tuned to ${config.keyRoot}1`,
        fxChain: [
          'Dynamic Tube (Type B, Drive +5.0 dB)',
          'EQ Eight (Mid Scoop 250–400 Hz, Sub Trim 30 Hz)',
          'Saturator (Hard Clip / Soft Clip ON)',
          'Utility (Bass Mono)',
        ],
        stereoRule: 'Strictly mono',
      });
    } else if (config.kickStrategy === 'drum-synth-roar') {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03_Kick_Main_Synth_Drive',
        moduleId: 'kick-bass',
        sourceInstrument: 'Drift + Drum Buss / Saturator (Standard Stock Kick Chain)',
        nativeDevices: ['Drift', 'Drum Buss', 'Saturator', 'EQ Eight', 'Utility'],
        midiPattern: `4/4 quarter notes tuned to ${config.keyRoot}1 with pitch envelope`,
        fxChain: [
          'Drum Buss (Hard Drive 28%, Boom tuned to Root)',
          'Saturator (Waveshaper / Soft Clip ON)',
          'EQ Eight (Tok & Sub Body Shaping)',
          'Utility (Bass Mono <150 Hz)',
        ],
        stereoRule: 'Strictly mono',
      });
    } else {
      const beatMs = Math.round(60000 / config.bpm);
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'Audio',
        name: '03_Kick_Main_Resampled',
        moduleId: 'kick-bass',
        sourceInstrument: 'Audio Track (Resampled 1-Beat Kick Stem)',
        nativeDevices: ['EQ Eight', 'Drum Buss', 'Saturator', 'Utility'],
        midiPattern: `Audio grid placement on every beat (${beatMs} ms @ ${config.bpm} BPM)`,
        fxChain: [
          'EQ Eight (Sub & Scoop Trim)',
          'Drum Buss (Transients +0.2)',
          'Saturator (Soft Clip ON)',
          'Utility (Bass Mono)',
        ],
        stereoRule: 'Strictly mono',
      });
    }

    if (isPreset) {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '04_Kick_Drop1B_SubBloom',
        moduleId: 'kick-bass',
        sourceInstrument: 'Audio Effect Rack (Drift + Delayed Sub Bloom)',
        nativeDevices: ['Drift', 'Chorus-Ensemble', 'Saturator', 'EQ Eight', 'Utility'],
        midiPattern: 'Drop 1B syncopated sub-bloom pattern tuned to 5th degree with chop cutouts',
        fxChain: [
          'Chorus-Ensemble (Mid Band Width)',
          'Saturator (Drive +6.0 dB)',
          'EQ Eight (M/S Low-Cut Side 140 Hz)',
          'Utility (Sub <120 Hz Mono)',
        ],
        stereoRule: 'Wide mid gap collapsing to pure mono sub tail',
      });

      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '05_Kick_Drop2AB_Tight',
        moduleId: 'kick-bass',
        sourceInstrument: 'Simpler (Tight Raw Kick Layer)',
        nativeDevices: ['Simpler', 'Drum Buss', 'EQ Eight', 'Saturator', 'Utility'],
        midiPattern: 'Drop 2A & 2B 4/4 with 1-beat cuts on beat 4 of every 4th bar',
        fxChain: [
          'Drum Buss (Medium Drive, Damp 4 kHz)',
          'EQ Eight (HPF 45 Hz, Body 60–76 Hz)',
          'Saturator (Soft Clip ON)',
          'Utility (Mono)',
        ],
        stereoRule: 'Ultra-tight mono',
      });
    }
  }

  if (config.modules['drums-percussion']) {
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '06_Clap_Backbeat',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack (Layered 909 / Industrial Clap)',
      nativeDevices: ['Drum Rack', 'EQ Eight', 'Glue Compressor'],
      midiPattern: `Beats 2 & 4 (MIDI ${config.midiDrumMap.clap}) in Build-ups and Drops`,
      fxChain: ['EQ Eight (HPF 250 Hz, +3 dB @ 3.5 kHz)', 'Glue Compressor (Soft Clip ON, 3 dB GR)'],
      stereoRule: 'Moderate stereo width',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '07_Snare_Buildup_Roll',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack / Simpler (Build Snare)',
      nativeDevices: ['Drum Rack', 'Auto Filter', 'Beat Repeat', 'Overdrive'],
      midiPattern: `Quarter → 8th → ${config.gridSubdivision} roll (MIDI ${config.midiDrumMap.snare})`,
      fxChain: [
        'Auto Filter (HPF Sweep 120 Hz → 1.4 kHz)',
        'Beat Repeat (Optional 1/16–1/32 Fill Stutter)',
        'Overdrive (Drive 25%)',
      ],
      stereoRule: 'Centered',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '08_OpenHat_Ride_Offbeat',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack (909 Open Hat + Bright Ride Layer)',
      nativeDevices: ['Drum Rack', 'EQ Eight', 'Auto Pan', 'Compressor'],
      midiPattern: `Offbeats (MIDI ${config.midiDrumMap.openHat}) in climax drop sections`,
      fxChain: [
        'EQ Eight (HPF 4.5 kHz, Shelf +2 dB @ 10 kHz)',
        'Auto Pan (Subtle 15% Stereo Motion, 1/8 Sync)',
        'Compressor (Kick Sidechain)',
      ],
      stereoRule: 'Controlled stereo air',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'Audio',
      name: '09_Crashes_Industrial_Hits',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Audio Track (Crashes + Metallic Impacts)',
      nativeDevices: ['Saturator', 'Reverb', 'EQ Eight'],
      midiPattern: 'Downbeat crashes & section transition impacts',
      fxChain: ['Saturator (Drive +5.0 dB)', 'Reverb (Dark Hall 4.5 s, High Cut)', 'EQ Eight (HPF 220 Hz)'],
      stereoRule: 'Wide stereo impact',
    });
  }

  if (config.modules.vocals) {
    tracks.push({
      index: idx++,
      group: 'VOCALS',
      trackType: 'Audio',
      name: '10_Vocal_Deep_Formant',
      moduleId: 'vocals',
      sourceInstrument: isStockOnly
        ? 'Audio Track (Warp: Complex Pro, -4 ST, Formants 35%)'
        : 'Audio Track + Little AlterBoy (-4 ST / Formant Shift)',
      nativeDevices: ['EQ Eight', 'Compressor', 'Reverb'],
      midiPattern: 'Atmospheric pitched vocal phrases in Intro & Breaks',
      fxChain: ['EQ Eight (HPF 120 Hz, De-Mud 320 Hz)', 'Compressor (4:1)', 'Reverb (Wet 48%, muted on drops)'],
      stereoRule: 'Dry vocal center, wet reverb wide',
    });
    tracks.push({
      index: idx++,
      group: 'VOCALS',
      trackType: 'Audio',
      name: '11_Vocal_Main_Dry_PreDrop',
      moduleId: 'vocals',
      sourceInstrument: 'Audio Track (Natural Pitch, High-Presence Hook)',
      nativeDevices: ['EQ Eight', 'Multiband Dynamics', 'Limiter'],
      midiPattern: 'Build-up hooks, Pre-Drop dry cuts, and 1-bar fill cues',
      fxChain: ['EQ Eight (HPF 200 Hz, +3 dB @ 2.5 kHz)', 'Multiband Dynamics (OTT 30%)', 'Limiter'],
      stereoRule: 'Tight center focus',
    });
    if (isPreset) {
      tracks.push({
        index: idx++,
        group: 'VOCALS',
        trackType: 'Audio',
        name: '12_Vocal_Chops_Drop1B',
        moduleId: 'vocals',
        sourceInstrument: 'Simpler (Slice Mode — 16th Stutter Chops)',
        nativeDevices: ['Simpler', 'Gate', 'EQ Eight', 'Overdrive'],
        midiPattern: 'Syncopated vocal slices aligned to Drop 1B kick cutouts',
        fxChain: ['Gate (Hard Chop)', 'EQ Eight (Band Focus 400 Hz–6 kHz)', 'Overdrive (Subtle)'],
        stereoRule: 'Centered with brief stereo slap',
      });
    }
  }

  if (config.modules['synths-sounddesign']) {
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '13_Dark_Cinematic_Pads',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${synthMainLabel} (Dark Unison Pad)`,
      nativeDevices: ['Drift', 'Auto Filter', 'Auto Pan', 'Reverb', 'Utility'],
      midiPattern: `${keyLabel} sustained chord progression in Intro & Breaks`,
      fxChain: [
        'Auto Filter (LPF 1.2 kHz → 5 kHz)',
        'Auto Pan (Slow 1/2-bar Stereo Drift, 20%)',
        'Reverb (Decay 4.8 s, Wet 42%)',
        'Utility (Width 130%, Bass Mono <150 Hz)',
      ],
      stereoRule: 'Wide cinematic stereo',
    });
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '14_Screech_1_RawPitchBend',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${fmSynthLabel} (Detuned Saw / Cross-Mod Glide)`,
      nativeDevices: ['Drift', 'Saturator', 'Overdrive', 'EQ Eight', 'Reverb', 'Compressor'],
      midiPattern: `${keyLabel} downward pitch-bend screech phrase in Pre-Build / Drop 1`,
      fxChain: [
        'Saturator (Hard Curve +8.0 dB, Soft Clip ON)',
        'Overdrive (Drive 35%, Tone 60%)',
        'EQ Eight (HPF 250 Hz, Boost 520 Hz)',
        'Reverb (Short Metallic 0.8 s)',
        'Compressor (4/4 Kick Sidechain)',
      ],
      stereoRule: 'Mid-wide with mono core',
    });
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '15_Screech_2_HighSiren',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${fmSynthLabel} (High Siren / Acid Lead)`,
      nativeDevices: ['Drift', 'Dynamic Tube', 'Saturator', 'EQ Eight', 'Compressor'],
      midiPattern: `${keyLabel} high tension stabs in Drop 2`,
      fxChain: [
        'Dynamic Tube (Type C, Drive +6.0 dB)',
        'Saturator (Soft Clip ON)',
        'EQ Eight (HPF 350 Hz, Peak 1.03 kHz)',
        'Compressor (Kick Sidechain)',
      ],
      stereoRule: 'Focused center-mid',
    });
  }

  if (config.modules['automation-fx']) {
    tracks.push({
      index: idx++,
      group: 'FX',
      trackType: 'Audio',
      name: '16_Risers_Fakeout_OutroFX',
      moduleId: 'automation-fx',
      sourceInstrument: 'Audio Track (Pickup Riser, Noise Uplifters, Fakeout Stabs, Outro Delay)',
      nativeDevices: ['Auto Filter', 'Delay', 'Auto Pan', 'Utility'],
      midiPattern: `Pre-Roll (${formatTimecode(0)}–${formatTimecode(config.preRollSeconds)}), Build sweeps, Outro stereo delay`,
      fxChain: [
        'Auto Filter (Riser Sweeps)',
        'Delay (Ping-Pong Outro, Feedback 48%)',
        'Auto Pan (Sweep Width)',
        'Utility (Mute Automation before Drops)',
      ],
      stereoRule: 'Wide sweeps & stereo outro decay',
    });
  }

  return tracks;
}

function buildSuiteTracks(
  config: TrackConfig,
  keyLabel: string
): AbletonTrackSpec[] {
  const dev = resolveEditionDevices(config.dawEdition);
  const isStockOnly = config.instrumentEngine === 'ableton-stock';
  const isSuite12 = dev.isSuite12;
  const synthMainLabel = isStockOnly ? 'Wavetable' : 'Serum / Vital (or Wavetable)';
  const fmSynthLabel = isStockOnly ? 'Operator' : 'Phase Plant / Operator';
  const driveDevice = isSuite12 ? 'Roar' : 'Saturator';
  const isPreset = isSeeMeComingPreset(config);

  const tracks: AbletonTrackSpec[] = [];
  let idx = 1;

  if (config.includeReferenceAudioTrack) {
    tracks.push({
      index: idx++,
      group: 'REFERENCE',
      trackType: 'Audio',
      name: '00_Reference_Audio',
      moduleId: 'reference',
      sourceInstrument: 'Audio Track (Unwarped Reference, Routed to Ext. Out)',
      nativeDevices: ['Utility'],
      midiPattern: `Place ${config.audioInfo.fileName} at 1.1.1 (Bar 1 downbeat at ${formatTimecode(config.preRollSeconds)})`,
      fxChain: ['Utility (Gain 0 dB, Bypass Master Chain via Ext. Out)'],
      stereoRule: 'Original stereo reference (muted during export)',
    });
  }

  if (config.modules['kick-bass']) {
    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '01_Sub_Drone_Bass',
      moduleId: 'kick-bass',
      sourceInstrument: `${synthMainLabel} (Sub Osc + Morphing Harmonic Drone)`,
      nativeDevices: ['Wavetable', driveDevice, 'EQ Eight', 'Compressor', 'Utility'],
      midiPattern: `Sustained pedal & progression in ${keyLabel} (Intro, Breaks & Drop Sub Support)`,
      fxChain: [
        isSuite12
          ? 'Roar (Multiband Mode — Clean Sub <110 Hz, Saturated Mid Harmonics)'
          : 'Saturator (Soft Sine, Drive +4.5 dB)',
        'EQ Eight (LPF 280 Hz Sub / M-S Side Cut <140 Hz)',
        'Compressor (Sidechain from Kick, Ratio 6:1)',
        'Utility (Bass Mono <140 Hz)',
      ],
      stereoRule: 'Sub <140 Hz mono, upper wavetable harmonics wide',
    });

    tracks.push({
      index: idx++,
      group: 'LOW END',
      trackType: 'MIDI',
      name: '02_Kick_Buildup',
      moduleId: 'kick-bass',
      sourceInstrument: 'DS Kick / Drum Rack (Punchy Build Kick)',
      nativeDevices: ['DS Kick', 'Drum Rack', 'Drum Buss', 'Auto Filter'],
      midiPattern: `4/4 quarter notes (${config.bpm} BPM) in Build-up sections`,
      fxChain: ['Drum Buss (Drive 20%, Transients +0.2)', 'Auto Filter (HPF Sweep 30→450 Hz)'],
      stereoRule: 'Mono centered',
    });

    if (config.kickStrategy === 'two-layer-tok-tail') {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03A_Kick_Main_Tok_Punch',
        moduleId: 'kick-bass',
        sourceInstrument: 'Sampler (0–45 ms Transient Layer with Pitch Env)',
        nativeDevices: ['Sampler', 'EQ Eight', 'Drum Buss', 'Utility'],
        midiPattern: '4/4 primary drop kicks (mute on 8-bar fill resets)',
        fxChain: [
          'EQ Eight (HPF 120 Hz, Peak +3 dB @ 1.9 kHz)',
          'Drum Buss (Transients +0.35, Crunch 15%)',
          'Utility (Width 0%)',
        ],
        stereoRule: 'Mono centered',
      });
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03B_Kick_Main_Crunch_Tail',
        moduleId: 'kick-bass',
        sourceInstrument: isStockOnly
          ? 'Operator (4-Op FM Kick Tail 45–375 ms)'
          : 'Kick 2 / Resampled Tail (or Operator)',
        nativeDevices: ['Operator', driveDevice, 'EQ Eight', 'Saturator', 'Utility'],
        midiPattern: `4/4 aligned to Tok; low-end body tuned to ${config.keyRoot}1`,
        fxChain: [
          isSuite12
            ? 'Roar (Serial 2-Stage Saturation + Feedback Filter on Mid-Body)'
            : 'Saturator (Waveshaper Drive +7.0 dB)',
          'EQ Eight (Mid Scoop 250–400 Hz)',
          'Saturator (Hard Clip)',
          'Utility (Bass Mono)',
        ],
        stereoRule: 'Strictly mono',
      });
    } else if (config.kickStrategy === 'drum-synth-roar') {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '03_Kick_Main_Synth_Roar',
        moduleId: 'kick-bass',
        sourceInstrument: isSuite12
          ? 'DS Kick / Operator + Roar'
          : 'DS Kick / Operator + Saturator',
        nativeDevices: ['DS Kick', 'Operator', driveDevice, 'EQ Eight', 'Utility'],
        midiPattern: `4/4 quarter notes tuned to ${config.keyRoot}1 with pitch envelope`,
        fxChain: [
          isSuite12
            ? 'Roar (Multiband Stage Saturation — Tight Sub + Aggressive Mid Crunch)'
            : 'Saturator (Waveshaper + Soft Clip ON)',
          'EQ Eight (Tok & Sub Body Shaping)',
          'Utility (Bass Mono <150 Hz)',
        ],
        stereoRule: 'Strictly mono',
      });
    } else {
      const beatMs = Math.round(60000 / config.bpm);
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'Audio',
        name: '03_Kick_Main_Resampled',
        moduleId: 'kick-bass',
        sourceInstrument: 'Audio Track (Resampled 1-Beat Kick Stem)',
        nativeDevices: ['EQ Eight', driveDevice, 'Saturator', 'Utility'],
        midiPattern: `Audio grid placement on every beat (${beatMs} ms @ ${config.bpm} BPM)`,
        fxChain: [
          'EQ Eight (Sub & Scoop Trim)',
          isSuite12 ? 'Roar (Subtle Multiband Warmth)' : 'Saturator (Hard Clip)',
          'Utility (Bass Mono)',
        ],
        stereoRule: 'Strictly mono',
      });
    }

    if (isPreset) {
      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '04_Kick_Drop1B_SubBloom',
        moduleId: 'kick-bass',
        sourceInstrument: 'Audio Effect Rack (Operator + Delayed Sub Bloom)',
        nativeDevices: ['Operator', 'Chorus-Ensemble', driveDevice, 'EQ Eight', 'Utility'],
        midiPattern: 'Drop 1B syncopated sub-bloom pattern tuned to 5th degree with chop cutouts',
        fxChain: [
          'Chorus-Ensemble (Mid Band)',
          isSuite12 ? 'Roar (Parallel Drive + High-Pass Feedback)' : 'Saturator (Drive +6.0 dB)',
          'EQ Eight (M/S Side Low-Cut 130 Hz)',
          'Utility (Sub <120 Hz Mono)',
        ],
        stereoRule: 'Wide mid gap collapsing to pure mono sub tail',
      });

      tracks.push({
        index: idx++,
        group: 'LOW END',
        trackType: 'MIDI',
        name: '05_Kick_Drop2AB_Tight',
        moduleId: 'kick-bass',
        sourceInstrument: 'DS Kick / Sampler (Tight Raw Kick)',
        nativeDevices: ['DS Kick', 'Sampler', 'EQ Eight', 'Saturator', 'Utility'],
        midiPattern: 'Drop 2A & 2B 4/4 with 1-beat cuts on beat 4 of every 4th bar',
        fxChain: ['EQ Eight (HPF 45 Hz, Body 60–76 Hz)', 'Saturator (Hard Clip)', 'Utility (Mono)'],
        stereoRule: 'Ultra-tight mono',
      });
    }
  }

  if (config.modules['drums-percussion']) {
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '06_Clap_Backbeat',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack (Layered 909 / Industrial Clap)',
      nativeDevices: ['Drum Rack', 'EQ Eight', 'Glue Compressor'],
      midiPattern: `Beats 2 & 4 (MIDI ${config.midiDrumMap.clap}) in Build-ups and Drops`,
      fxChain: ['EQ Eight (HPF 250 Hz, +3 dB @ 3.5 kHz)', 'Glue Compressor (Soft Clip ON)'],
      stereoRule: 'Moderate stereo width',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '07_Snare_Buildup_Roll',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack / Sampler (Velocity-Layered Build Snare)',
      nativeDevices: ['Drum Rack', 'Sampler', 'Auto Filter', 'Beat Repeat', 'Overdrive'],
      midiPattern: `Quarter → 8th → ${config.gridSubdivision} roll (MIDI ${config.midiDrumMap.snare})`,
      fxChain: ['Auto Filter (HPF Sweep)', 'Beat Repeat (Build Stutter)', 'Overdrive'],
      stereoRule: 'Centered',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'MIDI',
      name: '08_OpenHat_Ride_Offbeat',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Drum Rack (909 Open Hat + Bright Ride Layer)',
      nativeDevices: ['Drum Rack', 'EQ Eight', 'Auto Pan', 'Compressor'],
      midiPattern: `Offbeats (MIDI ${config.midiDrumMap.openHat}) in climax drop sections`,
      fxChain: [
        'EQ Eight (HPF 4.5 kHz, Shelf +2 dB @ 10 kHz)',
        'Auto Pan (Subtle Stereo Motion 15%)',
        'Compressor (Kick Sidechain)',
      ],
      stereoRule: 'Controlled stereo air',
    });
    tracks.push({
      index: idx++,
      group: 'DRUMS',
      trackType: 'Audio',
      name: '09_Crashes_Industrial_Hits',
      moduleId: 'drums-percussion',
      sourceInstrument: 'Audio Track (Crashes + Metallic Impacts)',
      nativeDevices: [driveDevice, 'Hybrid Reverb', 'EQ Eight'],
      midiPattern: 'Downbeat crashes & section transition impacts',
      fxChain: [
        isSuite12 ? 'Roar (Metallic Feedback Shaper)' : 'Saturator (Drive +5.0 dB)',
        'Hybrid Reverb (Dark Hall + Warehouse IR, Decay 4.5 s)',
        'EQ Eight (HPF 220 Hz)',
      ],
      stereoRule: 'Wide stereo impact',
    });
  }

  if (config.modules.vocals) {
    tracks.push({
      index: idx++,
      group: 'VOCALS',
      trackType: 'Audio',
      name: '10_Vocal_Deep_Formant',
      moduleId: 'vocals',
      sourceInstrument: isStockOnly
        ? 'Audio Track (Warp: Complex Pro, -4 ST, Formants 35%)'
        : 'Audio Track + Little AlterBoy (-4 ST / Formant Shift)',
      nativeDevices: ['EQ Eight', 'Compressor', 'Hybrid Reverb', 'Echo'],
      midiPattern: 'Atmospheric pitched vocal phrases in Intro & Breaks',
      fxChain: [
        'EQ Eight (HPF 120 Hz)',
        'Compressor',
        'Hybrid Reverb (Dark Hall Wet 48%, muted on drops)',
        'Echo (1/4 Dotted Throw, Ducking ON)',
      ],
      stereoRule: 'Dry vocal center, wet reverb & echo wide',
    });
    tracks.push({
      index: idx++,
      group: 'VOCALS',
      trackType: 'Audio',
      name: '11_Vocal_Main_Dry_PreDrop',
      moduleId: 'vocals',
      sourceInstrument: 'Audio Track (Natural Pitch, High-Presence Hook)',
      nativeDevices: ['EQ Eight', 'Multiband Dynamics', 'Limiter'],
      midiPattern: 'Build-up hooks, Pre-Drop dry cuts, and 1-bar fill cues',
      fxChain: ['EQ Eight (HPF 200 Hz, +3 dB @ 2.5 kHz)', 'Multiband Dynamics (OTT 30%)', 'Limiter'],
      stereoRule: 'Tight center focus',
    });
    if (isPreset) {
      tracks.push({
        index: idx++,
        group: 'VOCALS',
        trackType: 'Audio',
        name: '12_Vocal_Chops_Drop1B',
        moduleId: 'vocals',
        sourceInstrument: 'Sampler (Multi-Zone 16th Stutter Chop Zones)',
        nativeDevices: ['Sampler', 'Gate', 'EQ Eight', 'Overdrive'],
        midiPattern: 'Syncopated vocal slices aligned to Drop 1B kick cutouts',
        fxChain: ['Gate (Hard Chop)', 'EQ Eight', 'Overdrive (Subtle)'],
        stereoRule: 'Centered with brief stereo slap',
      });
    }
  }

  if (config.modules['synths-sounddesign']) {
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '13_Dark_Cinematic_Pads',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${synthMainLabel} (Dark Unison Wavetable Pad)`,
      nativeDevices: ['Wavetable', 'Auto Filter', 'Hybrid Reverb', 'Utility'],
      midiPattern: `${keyLabel} sustained chord progression in Intro & Breaks`,
      fxChain: [
        'Auto Filter (LPF 1.2 kHz → 5 kHz)',
        'Hybrid Reverb (Shimmer / Dark Hall Blend, Decay 5.2 s)',
        'Utility (Width 130%, Bass Mono <150 Hz)',
      ],
      stereoRule: 'Wide cinematic stereo',
    });
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '14_Screech_1_RawPitchBend',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${fmSynthLabel} (4-Op FM Pitch-Bend Screech)`,
      nativeDevices: ['Operator', driveDevice, 'EQ Eight', 'Hybrid Reverb', 'Compressor'],
      midiPattern: `${keyLabel} downward pitch-bend screech phrase in Pre-Build / Drop 1`,
      fxChain: [
        isSuite12 ? 'Roar (Serial 2-Stage + Mid-Side Shaper)' : 'Saturator (Analog Clip +9.0 dB)',
        'EQ Eight (HPF 250 Hz, Boost 520 Hz)',
        'Hybrid Reverb (Short Metallic Convolution 0.7 s)',
        'Compressor (4/4 Kick Sidechain)',
      ],
      stereoRule: 'Mid-wide with mono core',
    });
    tracks.push({
      index: idx++,
      group: 'SYNTHS',
      trackType: 'MIDI',
      name: '15_Screech_2_HighSiren',
      moduleId: 'synths-sounddesign',
      sourceInstrument: `${fmSynthLabel} (FM High Siren / Industrial Lead)`,
      nativeDevices: ['Operator', driveDevice, 'EQ Eight', 'Echo', 'Compressor'],
      midiPattern: `${keyLabel} high tension stabs in Drop 2`,
      fxChain: [
        isSuite12 ? 'Roar (Feedback Shaper + Bandpass)' : 'Saturator (Drive +8.0 dB)',
        'EQ Eight (HPF 350 Hz, Peak 1.03 kHz)',
        'Echo (Short Slap 1/16, Wet 18%)',
        'Compressor (Kick Sidechain)',
      ],
      stereoRule: 'Focused center-mid',
    });
  }

  if (config.modules['automation-fx']) {
    tracks.push({
      index: idx++,
      group: 'FX',
      trackType: 'Audio',
      name: '16_Risers_Fakeout_OutroFX',
      moduleId: 'automation-fx',
      sourceInstrument: 'Audio Track (Pickup Riser, Noise Uplifters, Fakeout Stabs, Outro Echo)',
      nativeDevices: ['Auto Filter', 'Echo', 'Hybrid Reverb', 'Utility'],
      midiPattern: `Pre-Roll (${formatTimecode(0)}–${formatTimecode(config.preRollSeconds)}), Build sweeps, Outro modulated tape echo`,
      fxChain: [
        'Auto Filter (Riser Sweeps)',
        'Echo (Ping-Pong Outro, Feedback 52%, Tape Wobble)',
        'Hybrid Reverb (Outro Tail Freeze)',
        'Utility (Hard Mute Automation before Drops)',
      ],
      stereoRule: 'Wide sweeps & stereo outro decay',
    });
  }

  return tracks;
}

function buildMasterChain(config: TrackConfig): Array<{ device: string; settings: string }> {
  if (!config.modules['mastering-dynamics']) {
    return [
      {
        device: 'Master Bus Bypassed',
        settings: 'Enable "Master Bus & Loudness Target" in Configuration to generate a mastering settings plan.',
      },
    ];
  }

  const dev = resolveEditionDevices(config.dawEdition);
  const profile = config.masteringProfile;
  const ceiling = config.truePeakCeiling.toFixed(1);
  const lufs = config.targetLufs.toFixed(1);

  if (profile === 'pre-master') {
    return [
      {
        device: dev.isLite ? 'Channel EQ' : 'EQ Eight (M/S Mode)',
        settings: dev.isLite
          ? 'Gentle sub cleanup (Low -0.5 dB if muddy) — leave full dynamic headroom for mastering engineer'
          : 'Mid Low-Cut 24 Hz (24 dB/oct) · Side Low-Cut 130 Hz (12 dB/oct) for mono sub translation',
      },
      {
        device: 'Utility',
        settings: 'Bass Mono ON (<140 Hz) · Keep peak headroom between -4.0 and -2.0 dBTP (no bus clipping)',
      },
      {
        device: 'Limiter (Safety Only)',
        settings: `Ceiling ${ceiling} dBTP · Gain 0.0 dB (protective catch only, target ~${lufs} LUFS pre-master)`,
      },
    ];
  }

  if (dev.isLite) {
    const satDrive = profile === 'streaming-master' ? '+1.0 dB' : '+2.5 dB';
    return [
      {
        device: 'Utility',
        settings: 'Bass Mono ON (140 Hz) to keep club sub-bass mono-coherent across PA systems',
      },
      {
        device: 'Channel EQ',
        settings: 'Subtle tonal balance trim (avoid heavy master EQ; fix mud on individual tracks)',
      },
      {
        device: 'Compressor',
        settings: 'Attack 30 ms · Release Auto · Ratio 2:1 · 1.0–2.0 dB gentle bus glue',
      },
      {
        device: 'Saturator',
        settings: `Soft Clip ON · Drive ${satDrive} to tame sharp kick transients before limiting`,
      },
      {
        device: 'Limiter',
        settings: `Ceiling ${ceiling} dBTP · Target ${lufs} LUFS (${MASTERING_PROFILES[profile].label}) · Lookahead 1.5 ms`,
      },
    ];
  }

  const satDrive =
    profile === 'streaming-master' || config.targetLufs > -10
      ? '+1.2 dB (Soft Sine)'
      : '+2.8 dB (Digital Clip / Soft Clip ON)';

  return [
    {
      device: 'EQ Eight (M/S Mode)',
      settings: 'Mid Low-Cut 26 Hz (48 dB/oct) · Side Low-Cut 145 Hz (24 dB/oct) to lock bass correlation >0.88',
    },
    {
      device: 'Glue Compressor',
      settings: 'Attack 30 ms · Release Auto · Ratio 2:1 · 1.5–2.0 dB GR for bus cohesion',
    },
    {
      device: dev.isSuite12 ? 'Roar (Mid/Side Pre-Clip)' : 'Saturator',
      settings: dev.isSuite12
        ? `Mid/Side Mode · Gentle Soft Shaper (${satDrive}) to control kick transient peaks while preserving stereo width`
        : `Soft Clip ON · Drive ${satDrive} to shave peak kick spikes cleanly`,
    },
    {
      device:
        config.instrumentEngine === 'ableton-stock'
          ? 'Limiter (Maximizer Mode)'
          : 'FabFilter Pro-L 2 / Limiter',
      settings: `Ceiling ${ceiling} dBTP · Target ${lufs} LUFS (${MASTERING_PROFILES[profile].label}) · Lookahead 1.5 ms`,
    },
  ];
}

export function generateAbletonPlan(
  config: TrackConfig,
  timeline: TimelineSection[]
): AbletonReconstructionPlan {
  const profile = getDawProfile(config.dawEdition);
  const dev = resolveEditionDevices(config.dawEdition);
  const keyLabel = `${config.keyRoot} ${config.keyScale}`;

  const tracks = dev.isLite
    ? buildLiteTracks(config, keyLabel)
    : dev.isSuite
      ? buildSuiteTracks(config, keyLabel)
      : buildStandardTracks(config, keyLabel);

  const masterChain = buildMasterChain(config);

  // Build reset cues dynamically from actual timeline sections
  const resetCues: AbletonResetCue[] = [];
  for (const sec of timeline) {
    if (sec.startBar === 0) continue;
    let action = sec.summary;
    if (sec.category === 'Drop') {
      action = `Hard-mute reverb returns before downbeat; engage main kick & low-end groove (target ${config.targetLufs.toFixed(1)} LUFS)`;
    } else if (sec.category === 'Build-up') {
      action = 'Engage HPF sweep (30→450 Hz) and rising snare/percussion tension into next downbeat';
    } else if (sec.category === 'Break') {
      action = 'Cut kick sub drive; open stereo pads/reverb tail for atmospheric contrast';
    } else if (sec.category === 'Outro') {
      action = 'Single downbeat impact; decay stereo delay/reverb tail cleanly to silence';
    }

    resetCues.push({
      timeSec: sec.startSec,
      timecode: formatTimecode(sec.startSec),
      barLabel: `Bar ${sec.startBar}.1`,
      label: sec.name,
      action,
      provenance: sec.timeStatus,
    });
  }

  // Compatibility validation against target DAW edition
  const allDeviceTexts: string[] = [];
  for (const t of tracks) {
    allDeviceTexts.push(t.sourceInstrument, ...t.nativeDevices, ...t.fxChain);
  }
  for (const m of masterChain) {
    allDeviceTexts.push(m.device, m.settings);
  }

  const incompatibleDevices = findIncompatibleDevicesInStrings(
    allDeviceTexts,
    config.dawEdition
  );
  const audioTrackCount = tracks.filter((t) => t.trackType === 'Audio').length;
  const midiTrackCount = tracks.filter((t) => t.trackType === 'MIDI').length;
  const requiredTracks = audioTrackCount + midiTrackCount;
  const withinTrackLimit =
    profile.maxTracks === null || requiredTracks <= profile.maxTracks;

  const warnings: string[] = [];
  if (dev.isLite) {
    if (config.includeReferenceAudioTrack) {
      warnings.push(
        `Live 12 Lite 8-track budget active: ${requiredTracks}/8 tracks used (${audioTrackCount} Audio + ${midiTrackCount} MIDI, including 00_Reference_Audio). Drum & synth layers are consolidated to fit within Lite's limit.`
      );
    } else {
      warnings.push(
        `Live 12 Lite 8-track budget active: ${requiredTracks}/8 tracks used (${audioTrackCount} Audio + ${midiTrackCount} MIDI). Enable "Include Reference Audio Track" in Configuration if you plan to load reference audio inside the same Live Lite set.`
      );
    }
    if (config.instrumentEngine === 'hybrid-stock-third-party') {
      warnings.push(
        'Hybrid third-party plugins require manual VST3/AU loading in Live 12 Lite; stock devices remain strictly Lite-verified.'
      );
    }
  }

  if (!withinTrackLimit && profile.maxTracks !== null) {
    warnings.push(
      `Track count (${requiredTracks}) exceeds ${config.dawEdition} maximum (${profile.maxTracks}).`
    );
  }

  const manualActionsRequired: string[] = [
    `Set audio interface sample rate (${config.sampleRate} Hz) and recording bit depth (${config.bitDepth}) manually in Ableton Preferences.`,
    `Import reference audio (${config.audioInfo.fileName}) unwarped at 1.1.1; Bar 1 aligns at ${formatTimecode(config.preRollSeconds)} (pre-roll ${config.preRollSeconds.toFixed(3)} s).`,
    'Load real audio samples/vocals onto Drum Rack pads and Audio Tracks (MIDI files contain timing/pitch notes only, not audio samples).',
    'Verify true peak (dBTP) and ITU-R BS.1770 integrated loudness with a metering plugin on the Master bus before rendering.',
  ];

  const compatibility: DawCompatibilityReport = {
    edition: config.dawEdition,
    maxTracks: profile.maxTracks,
    requiredTracks,
    audioTrackCount,
    midiTrackCount,
    withinTrackLimit,
    allDevicesVerified: incompatibleDevices.length === 0,
    incompatibleDevices,
    warnings,
    manualActionsRequired,
  };

  return {
    projectHeader: {
      trackTitle: config.trackTitle.trim(),
      dawEdition: config.dawEdition,
      bpm: config.bpm,
      timeSignature: config.timeSignature,
      keyLabel,
      sampleRate: config.sampleRate,
      bitDepth: config.bitDepth,
      preRollSeconds: config.preRollSeconds,
      bar1StartTimecode: formatTimecode(config.preRollSeconds),
      audioDurationSec: config.audioInfo.durationSec,
      masteringProfile: config.masteringProfile,
      targetLufs: config.targetLufs,
      truePeakCeiling: config.truePeakCeiling,
      strictnessLabel:
        config.strictnessMode === 'exact-reconstruction'
          ? 'Exact Reconstruction (Provenance-Separated)'
          : 'Creative Production Template',
    },
    compatibility,
    tracks,
    masterChain,
    masterDisclaimer: MASTERING_PLAN_DISCLAIMER,
    resetCues,
    enabledModuleCount: Object.values(config.modules).filter(Boolean).length,
  };
}

export type PromptLanguage = 'de' | 'en';

export function generateAbletonAiPrompt(
  config: TrackConfig,
  plan: AbletonReconstructionPlan,
  timeline: TimelineSection[],
  lang: PromptLanguage = 'de'
): string {
  const h = plan.projectHeader;
  const dev = resolveEditionDevices(config.dawEdition);
  const sceneSections = timeline.filter((s) => s.startBar > 0);
  const sceneLines = sceneSections.map(
    (s, i) => `  ${String(i + 1).padStart(2, '0')}. "${s.name} (${s.lengthBars} Bars)" [${s.category}]`
  );

  const includeReturns =
    config.modules['automation-fx'] ||
    config.modules['synths-sounddesign'] ||
    config.modules.vocals ||
    config.modules['drums-percussion'];

  const returnEq = dev.eq;
  const returnReverb = dev.reverb;
  const returnDelay = dev.delay;
  const maxTracksNote =
    plan.compatibility.maxTracks !== null
      ? ` (MAX ${plan.compatibility.maxTracks} TOTAL AUDIO+MIDI TRACKS)`
      : ' (UNLIMITED TRACKS)';

  if (lang === 'en') {
    const trackBlocks = plan.tracks.map((t, i) => {
      const num = String(i + 1).padStart(2, '0');
      const inst = t.trackType === 'MIDI' ? t.nativeDevices[0] ?? 'Drift' : null;
      const lines = [
        `  ${num}. Create ${t.trackType} Track: "[${t.group}] ${t.name}"`,
        ...(inst ? [`      - Load Native Instrument: ${inst}`] : []),
        `      - Load Native FX in order: ${t.fxChain.join(' -> ')}`,
        ...(t.trackType === 'MIDI' ? [`      - Pattern Role: ${t.midiPattern}`] : []),
      ];
      return lines.join('\n');
    });

    return [
      `STRICT EXECUTION SCOPE (${h.dawEdition}${maxTracksNote} — LIVE API / MCP ONLY)`,
      `Execute ONLY direct ${h.dawEdition} API-controllable actions (Tempo, Time Signature, Scale Mode, MIDI/Audio/Return Tracks, Edition-Verified Native Devices, Device Parameters, Mixer/Sends, Session MIDI Clips, and Session Scenes). Do NOT load devices unavailable in ${h.dawEdition}, ${plan.compatibility.maxTracks ? `do NOT exceed ${plan.compatibility.maxTracks} total Audio+MIDI tracks, ` : ''}do NOT change OS audio hardware settings, and do NOT attempt audio file importing or acoustic LUFS metering.`,
      ``,
      `1. GLOBAL SONG SETTINGS`,
      `- Set Tempo: ${h.bpm} BPM`,
      `- Set Time Signature: ${h.timeSignature}`,
      `- Set Scale Mode: ON | Root Note: ${config.keyRoot} | Scale: ${config.keyScale}`,
      `- Pre-Roll Reference Note: MIDI export places audio start at tick 0 and Bar 1 at ${h.bar1StartTimecode} (${h.preRollSeconds.toFixed(3)} s offset).`,
      ``,
      `2. TRACKS & EDITION-VERIFIED DEVICES (${plan.tracks.length} TRACKS: ${plan.compatibility.audioTrackCount} AUDIO + ${plan.compatibility.midiTrackCount} MIDI)`,
      ...(trackBlocks.length > 0 ? trackBlocks : ['  - No tracks enabled in current configuration.']),
      ...(includeReturns
        ? [
            ``,
            `3. RETURN TRACKS`,
            `  - Return A ("A_Dark_Hall"): Load ${returnReverb} (Dry/Wet 100%, Decay 4.5 s) -> ${returnEq} (HPF 220 Hz)`,
            `  - Return B ("B_Outro_Delay"): Load ${returnDelay} (Dry/Wet 100%, Ping-Pong ON, Feedback 45%) -> ${returnEq} (HPF 300 Hz)`,
          ]
        : []),
      ``,
      `${includeReturns ? '4' : '3'}. MASTER TRACK SETTINGS PLAN (${MASTERING_PROFILES[config.masteringProfile].label})`,
      ...plan.masterChain.map((m, i) => `  ${i + 1}. ${m.device} — ${m.settings}`),
      ...(config.modules.arrangement && sceneLines.length > 0
        ? [
            ``,
            `${includeReturns ? '5' : '4'}. SESSION VIEW SCENES (${sceneLines.length} SCENES)`,
            ...sceneLines,
          ]
        : []),
      ``,
      `FINAL RESPONSE RULE`,
      `Report only the exact tracks, verified native devices, MIDI clips, and scenes created, and flag any parameter that could not be set via the Live API.`,
    ].join('\n');
  }

  const trackBlocksDe = plan.tracks.map((t, i) => {
    const num = String(i + 1).padStart(2, '0');
    const inst = t.trackType === 'MIDI' ? t.nativeDevices[0] ?? 'Drift' : null;
    const lines = [
      `  ${num}. ${t.trackType}-Spur erstellen: "[${t.group}] ${t.name}"`,
      ...(inst ? [`      - Natives Instrument laden: ${inst}`] : []),
      `      - Native FX in Reihenfolge laden: ${t.fxChain.join(' -> ')}`,
      ...(t.trackType === 'MIDI' ? [`      - Pattern-Rolle: ${t.midiPattern}`] : []),
    ];
    return lines.join('\n');
  });

  return [
    `STRIKTER AUSFÜHRUNGSRAHMEN (${h.dawEdition}${maxTracksNote} — NUR DIREKTE LIVE-API-/MCP-AKTIONEN)`,
    `Führe AUSSCHLIESSLICH direkt in ${h.dawEdition} steuerbare Aktionen aus (Tempo, Taktart, Scale-Mode, MIDI-/Audio-/Return-Spuren, für diese Edition verifizierte native Live-Devices, Device-Parameter, Mixer/Sends, Session-MIDI-Clips und Session-Szenen). Lade KEINE Devices, die in ${h.dawEdition} fehlen, ${plan.compatibility.maxTracks ? `überschreite NICHT das Spurlimit (${plan.compatibility.maxTracks} Audio+MIDI Spuren), ` : ''}ändere KEINE Audio-Treiber-Settings und führe KEINE Audio-Importe oder akustische LUFS-Messungen durch.`,
    ``,
    `1. GLOBALE SONG-EINSTELLUNGEN`,
    `- Tempo setzen: ${h.bpm} BPM`,
    `- Taktart setzen: ${h.timeSignature}`,
    `- Scale-Mode aktivieren: Root ${config.keyRoot} | Skala ${config.keyScale}`,
    `- Pre-Roll-Hinweis: Der MIDI-Export legt Audio-Start auf Tick 0 und Takt 1 auf ${h.bar1StartTimecode} (${h.preRollSeconds.toFixed(3)} s Offset).`,
    ``,
    `2. SPUREN & VERIFIZIERTE NATIVE DEVICES (${plan.tracks.length} SPUREN: ${plan.compatibility.audioTrackCount} AUDIO + ${plan.compatibility.midiTrackCount} MIDI)`,
    ...(trackBlocksDe.length > 0 ? trackBlocksDe : ['  - Keine Spuren in der aktuellen Konfiguration aktiviert.']),
    ...(includeReturns
      ? [
          ``,
          `3. RETURN-SPUREN`,
          `  - Return A ("A_Dark_Hall"): ${returnReverb} laden (Dry/Wet 100%, Decay 4.5 s) -> ${returnEq} (HPF 220 Hz)`,
          `  - Return B ("B_Outro_Delay"): ${returnDelay} laden (Dry/Wet 100%, Ping-Pong ON, Feedback 45%) -> ${returnEq} (HPF 300 Hz)`,
        ]
      : []),
    ``,
    `${includeReturns ? '4' : '3'}. MASTER-SPUR SETTINGS-PLAN (${MASTERING_PROFILES[config.masteringProfile].label})`,
    ...plan.masterChain.map((m, i) => `  ${i + 1}. ${m.device} — ${m.settings}`),
    ...(config.modules.arrangement && sceneLines.length > 0
      ? [
          ``,
          `${includeReturns ? '5' : '4'}. SESSION-VIEW SZENEN (${sceneLines.length} SZENEN)`,
          ...sceneLines,
        ]
      : []),
    ``,
    `ABSCHLUSSREGEL`,
    `Bestätige nur die tatsächlich erstellten Spuren, verifizierten Devices, MIDI-Clips und Szenen und melde jeden Parameter, den die Live-API nicht setzen konnte.`,
  ].join('\n');
}

export function exportPlanToMarkdown(
  config: TrackConfig,
  plan: AbletonReconstructionPlan,
  timeline: TimelineSection[],
  promptLang: PromptLanguage = 'de'
): string {
  const aiPrompt = generateAbletonAiPrompt(config, plan, timeline, promptLang);
  const lines: string[] = [
    `# Ableton Reconstruction Plan: ${plan.projectHeader.trackTitle}`,
    '',
    '## 1. Project Configuration & Compatibility',
    `- **Target DAW:** ${plan.projectHeader.dawEdition} (${plan.compatibility.requiredTracks}${plan.compatibility.maxTracks ? ` / ${plan.compatibility.maxTracks}` : ''} tracks · Devices Verified: ${plan.compatibility.allDevicesVerified ? 'YES' : 'NO'})`,
    `- **Tempo / Grid:** ${plan.projectHeader.bpm} BPM · ${plan.projectHeader.timeSignature} · ${config.gridSubdivision}`,
    `- **Key:** ${plan.projectHeader.keyLabel}`,
    `- **Audio Settings:** ${plan.projectHeader.sampleRate} Hz · ${plan.projectHeader.bitDepth}`,
    `- **Pre-Roll Offset:** ${plan.projectHeader.preRollSeconds.toFixed(3)} s (Bar 1.1.1 at ${plan.projectHeader.bar1StartTimecode})`,
    `- **Source File:** ${config.audioInfo.fileName} (${formatTimecode(config.audioInfo.durationSec)}, ${config.audioInfo.channels} ch, Provenance: ${config.audioInfo.provenance ?? config.audioInfo.measurementSource})`,
    `- **Mastering Profile:** ${MASTERING_PROFILES[plan.projectHeader.masteringProfile].label} (${plan.projectHeader.targetLufs.toFixed(1)} LUFS / ${plan.projectHeader.truePeakCeiling.toFixed(1)} dBTP)`,
    `- **Disclaimer:** ${plan.masterDisclaimer}`,
    '',
    '## 2. Arrangement Timeline',
    '| Section | Bars | Start | End | Duration | Level (LUFS/RMS) | Provenance |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...timeline.map(
      (s) =>
        `| ${s.name} | ${s.startBar === 0 ? 'Pre-Roll' : `${s.startBar} (${s.lengthBars}b)`} | ${formatTimecode(s.startSec)} | ${formatTimecode(s.endSec)} | ${s.durationSec.toFixed(3)} s | ${s.lufs !== null ? s.lufs.toFixed(1) : 'Not Measured'} | ${s.timeStatus} |`
    ),
    '',
    '## 3. Ableton Track Routing & FX Chains',
    ...plan.tracks.map(
      (t) =>
        `- **${t.name}** [${t.group} · ${t.trackType}] — *${t.sourceInstrument}*\n  - Pattern: ${t.midiPattern}\n  - Chain: ${t.fxChain.join(' -> ')}\n  - Stereo: ${t.stereoRule}`
    ),
    '',
    '## 4. Master Bus Settings Plan',
    ...plan.masterChain.map((m, i) => `${i + 1}. **${m.device}**: ${m.settings}`),
    '',
    '## 5. Automation & Reset Cues',
    ...plan.resetCues.map(
      (c) => `- **${c.timecode} (${c.barLabel}) — ${c.label}** [${c.provenance}]: ${c.action}`
    ),
    '',
    '## 6. Manual Steps Required in Ableton Live',
    ...plan.compatibility.manualActionsRequired.map((a) => `- ${a}`),
    '',
    `## 7. ${plan.projectHeader.dawEdition} AI Execution Prompt (${promptLang.toUpperCase()})`,
    '```text',
    aiPrompt,
    '```',
    '',
  ];

  return lines.join('\n');
}
