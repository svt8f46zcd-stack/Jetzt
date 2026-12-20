export type DawEdition =
  | 'Ableton Live 12 Lite'
  | 'Ableton Live 12 Standard'
  | 'Ableton Live 12 Suite'
  | 'Ableton Live 11 Suite';

export type SampleRateOption = 44100 | 48000 | 96000;
export type BitDepthOption = '16-bit' | '24-bit' | '32-bit float';
export type TimeSignatureOption = '4/4' | '3/4' | '6/8';
export type GridSubdivision = '1/16 Straight' | '1/16 Swing' | '1/8 Triplet';

export type InstrumentEngine = 'ableton-stock' | 'hybrid-stock-third-party';
export type KickLayerStrategy =
  | 'two-layer-tok-tail'
  | 'single-resampled-audio'
  | 'drum-synth-roar';

export type ReconstructionStrictness = 'exact-reconstruction' | 'creative-template';

export type MasteringProfile =
  | 'pre-master'
  | 'club-master'
  | 'streaming-master'
  | 'custom';

export type ProvenanceStatus =
  | 'Measured DSP'
  | 'Audio-Detected'
  | 'Estimated'
  | 'Reference Preset'
  | 'Computed Template'
  | 'Manually Configured'
  | 'AI-Suggested'
  | 'Not Measured';

export type AnalysisModuleId =
  | 'arrangement'
  | 'kick-bass'
  | 'drums-percussion'
  | 'vocals'
  | 'synths-sounddesign'
  | 'automation-fx'
  | 'mastering-dynamics';

export interface MidiDrumMap {
  kickMain: number;
  kickAlt: number;
  snare: number;
  clap: number;
  openHat: number;
  closedHat: number;
}

export interface BpmCandidate {
  bpm: number;
  confidence: number;
  relation: 'primary' | 'half-time' | 'double-time' | 'alternative';
}

export interface TempoAnalysisResult {
  primaryBpm: number;
  confidence: number;
  downbeatOffsetSec: number;
  downbeatConfidence: number;
  candidates: BpmCandidate[];
  provenance: ProvenanceStatus;
}

export interface KeyEstimate {
  root: string;
  scale: 'Minor' | 'Major' | 'Phrygian' | 'Dorian' | 'Unknown';
  confidence: number;
  method: string;
  provenance: ProvenanceStatus;
}

export type OnsetCandidateClass =
  | 'kick-candidate'
  | 'percussion-candidate'
  | 'hat-candidate'
  | 'transient-candidate';

export interface DetectedOnsetEvent {
  timeSec: number;
  band: 'sub-low' | 'low-mid' | 'mid-presence' | 'high-air';
  candidateClass: OnsetCandidateClass;
  strength: number;
  confidence: number;
}

export interface ArrangementFeatureFrame {
  timeSec: number;
  rmsDb: number;
  lowEnergy: number;
  midEnergy: number;
  highEnergy: number;
  transientDensity: number;
  spectralFlux: number;
}

export type BassEventRole =
  | 'sustained-sub-drone'
  | 'rhythmic-bass-pulse'
  | 'sub-impact-decay';

export type KickBassAmbiguity = 'clear' | 'moderate' | 'ambiguous';

export interface LowFreqBarAnalysis {
  barNumber: number;
  startSec: number;
  endSec: number;
  /** Measured full-bar low-frequency (<120 Hz) RMS energy in dBFS */
  subRmsDb: number;
  /** Measured per-beat low-frequency RMS energy in dBFS */
  beatSubRmsDb: number[];
  /** Measured low-frequency attack/transient window RMS (first ~75 ms of each beat) in dBFS */
  transientSubRmsDb?: number;
  /** Measured sustained harmonic/body window RMS (25%–92% of each beat) in dBFS */
  sustainedSubRmsDb?: number;
  /** Difference (sustainedSubRmsDb - transientSubRmsDb); very negative values indicate dry kick punch without sustained bass */
  sustainToTransientDb?: number;
  /** True when monotonic beat attack -> early tail -> late tail decay matches a decaying kick tail */
  kickDecayDetected?: boolean;
  /** Explicit separation clarity between kick and bass low-frequency energy */
  kickBassAmbiguity?: KickBassAmbiguity;
  /** Coefficient of variation across 16th-note sub-band energy steps (low = sustained drone, high = rhythmic pulse/decay) */
  modulationCv: number;
  dominantPitchClass: string;
  dominantMidi: number;
  dominantPeakDb: number;
  runnerUpPitchClass: string;
  runnerUpPeakDb: number;
  /** Margin in dB between dominant bass pitch class and 2nd-strongest pitch class */
  harmonicMarginDb: number;
  /** Estimated musical pitch MIDI note, or null when estimate is weak/ambiguous and rejected */
  estimatedPitchMidi?: number | null;
  /** Estimated musical pitch class, or null when estimate is weak/ambiguous and rejected */
  estimatedPitchClass?: string | null;
  /** Whether the pitch estimate met harmonic margin & clarity criteria */
  pitchAccepted?: boolean;
  /** Confidence (0..1) in estimated musical pitch, lowered when kick/bass separation is ambiguous */
  pitchConfidence?: number;
  hasIdentifiableBass: boolean;
  classifiedRole: BassEventRole | 'none';
}

export type BassPitchResolutionStatus = 'detected' | 'estimated' | 'unresolved';

export type BassMidiPitchSource =
  | 'detected-harmonic'
  | 'estimated-musical'
  | 'configured-fallback'
  | 'reference-preset'
  | 'computed-template';

export interface BassEventReportEntry {
  index: number;
  bar: number;
  beat: number;
  barLabel: string;
  startTick: number;
  endTick: number;
  pitch: number;
  noteName: string;
  durationBeats: number;
  durationBars: number;
  velocity: number;
  role: BassEventRole;
  sectionName: string;
  provenance: ProvenanceStatus;
  pitchResolutionStatus?: BassPitchResolutionStatus;
  sourceEvidence: string;
  confidence: number;
  /** Explicit separation Layer 1: Measured low-frequency energy from DSP / reference profile */
  measuredLowFreqEnergy?: {
    subRmsDb: number | null;
    transientSubRmsDb: number | null;
    sustainedSubRmsDb: number | null;
    modulationCv: number | null;
    kickDecayDetected: boolean;
    kickBassAmbiguity: KickBassAmbiguity | 'unknown';
    provenance: ProvenanceStatus;
  };
  /** Explicit separation Layer 2: Raw detected harmonic pitch candidate from DSP before acceptance/fallback */
  detectedHarmonicPitch?: {
    pitchClass: string | null;
    midi: number | null;
    dominantPeakDb: number | null;
    runnerUpPitchClass: string | null;
    harmonicMarginDb: number | null;
    accepted: boolean;
    rejectionReason: string | null;
    provenance: ProvenanceStatus;
  };
  /** Explicit separation Layer 3: Estimated musical pitch (null & 'unresolved' when weak/ambiguous; NEVER configured key fallback) */
  estimatedMusicalPitch?: {
    pitchClass: string | null;
    midi: number | null;
    harmonicMarginDb: number | null;
    accepted: boolean;
    status: BassPitchResolutionStatus;
    confidence: number;
    provenance: ProvenanceStatus;
  };
  /** Explicit separation Layer 4: Configured key root fallback pitch (explicitly marked used=true when audio pitch is unresolved) */
  configuredFallbackPitch?: {
    pitchClass: string;
    midi: number;
    noteName: string;
    used: boolean;
    reason: string | null;
    provenance: 'Manually Configured';
  };
  /** Explicit separation Layer 5: Generated MIDI note emitted to the .mid file */
  generatedMidiNote?: {
    pitch: number;
    noteName: string;
    startTick: number;
    endTick: number;
    velocity: number;
    role: BassEventRole;
    pitchSource: BassMidiPitchSource;
    pitchResolutionStatus: BassPitchResolutionStatus;
    provenance: ProvenanceStatus;
  };
}

export interface BinaryMidiValidationResult {
  valid: boolean;
  trackChunkCount: number;
  ppq: number;
  detectedBpm: number | null;
  noteOnCount: number;
  noteOffCount: number;
  unclosedNotes: number;
  strayNoteOffs: number;
  overlappingSamePitchNotes: number;
  firstNoteTick: number | null;
  lastNoteOffTick: number | null;
  maxTrackEndTick: number;
  errors: string[];
}

export interface SpectralBand {
  id: string;
  label: string;
  rangeHz: string;
  midDb: number;
  sideDb: number;
  smRatioDb: number;
  note: string;
  fftWindowSize?: number;
  freqResolutionHz?: number;
  provenance?: ProvenanceStatus;
}

export interface SpectralAnalysisMeta {
  lowBandFftSize: number;
  lowBandResolutionHz: number;
  highBandFftSize: number;
  highBandResolutionHz: number;
  framesAnalyzed: number;
  methodLabel: string;
  provenance: ProvenanceStatus;
}

export interface StemAnalysisEntry {
  id: string;
  label: string;
  role: 'kick' | 'bass' | 'drums' | 'vocals' | 'synths' | 'other';
  fileName: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  rmsDbfs: number;
  samplePeakDbfs: number;
  truePeakDbtp: number | null;
  integratedLufs: number | null;
  stereoCorrelation: number;
  onsetCount: number;
  provenance: ProvenanceStatus;
}

export interface AiArrangementSuggestion {
  startSec: number;
  endSec: number;
  label: string;
  category: SectionCategory;
  energyNote: string;
  confidence: number;
}

export interface AiTrackInterpretation {
  model: string;
  generatedAt: string;
  provenance: 'AI-Suggested';
  overallSummary: string;
  arrangementSuggestions: AiArrangementSuggestion[];
  kickBehavior: string;
  bassRumbleBehavior: string;
  percussionEntries: string;
  vocalCues: Array<{ timeRange: string; observation: string; confidence: number }>;
  synthAtmosphere: string;
  transitionsAndFills: string;
  disclaimer: string;
}

// ============================================================================
// Phase 2 — Musical Reconstruction Quality, Comparison & A/B Review Types
// ============================================================================

export type KickVariationClass =
  | 'main-punch'
  | 'tight-short'
  | 'sub-bloom'
  | 'build-filtered'
  | 'reverse-transition'
  | 'impact-hit';

export interface KickEventAnalysis {
  timeSec: number;
  barNumber: number;
  beatInBar: number;
  sectionName: string;
  attackPeakDb: number;
  bodyRmsDb: number;
  tailRmsDb: number;
  tailDurationMs: number;
  lowFreqDecayDbPer100ms: number;
  transientSharpness: number;
  preOnsetRiseDb: number;
  variationClass: KickVariationClass;
  confidence: number;
}

export interface KickSectionVariationSummary {
  sectionName: string;
  dominantVariation: KickVariationClass;
  eventCount: number;
  avgTailDurationMs: number;
  avgDecayDbPer100ms: number;
  avgTransientSharpness: number;
  confidence: number;
}

export interface KickTransitionEvent {
  timeSec: number;
  barNumber: number;
  type: 'reverse-kick' | 'impact-hit';
  preRiseDb: number;
  tailDurationMs: number;
  confidence: number;
}

export interface KickAnalysisProfile {
  totalKickEvents: number;
  events: KickEventAnalysis[];
  sectionVariations: KickSectionVariationSummary[];
  transitions: KickTransitionEvent[];
  variationCounts: Record<KickVariationClass, number>;
  avgTailDurationMs: number;
  avgDecayDbPer100ms: number;
  avgConfidence: number;
  provenance: ProvenanceStatus;
  disclaimer: string;
}

export type SubRumbleCategory =
  | 'kick-sub'
  | 'sustained-sub-drone'
  | 'rhythmic-bass'
  | 'rumble'
  | 'low-freq-atmosphere'
  | 'silent';

export interface SubRumbleBarClassification {
  barNumber: number;
  startSec: number;
  endSec: number;
  category: SubRumbleCategory;
  subRmsDb: number;
  decayRateDbPer100ms: number;
  spectralCentroidHz: number;
  harmonicContinuity: number;
  confidence: number;
  evidence: string;
}

export interface SubRumbleProfile {
  bars: SubRumbleBarClassification[];
  categoryCounts: Record<SubRumbleCategory, number>;
  silentOrAmbiguousBarsOmitted: number;
  provenance: ProvenanceStatus;
}

export type PercussionInstrumentClass =
  | 'closed-hat'
  | 'open-hat'
  | 'clap'
  | 'snare'
  | 'metallic-perc';

export interface PercussionGrooveEvent {
  timeSec: number;
  instrument: PercussionInstrumentClass;
  strength: number;
  decayMs: number;
  spectralCentroidHz: number;
  microtimingMs: number;
  isOffbeat: boolean;
  isSyncopated: boolean;
  confidence: number;
}

export interface PercussionGrooveProfile {
  events: PercussionGrooveEvent[];
  instrumentCounts: Record<PercussionInstrumentClass, number>;
  swingRatio: number;
  avgMicrotimingMs: number;
  stdMicrotimingMs: number;
  offbeatRatio: number;
  syncopationIndex: number;
  measurableMicrotiming: boolean;
  provenance: ProvenanceStatus;
}

export type SynthTextureClass =
  | 'acid-sequence'
  | 'repeating-motif'
  | 'sustained-pad'
  | 'atmospheric-texture'
  | 'none';

export type BassHarmonicRelation =
  | 'unison-root'
  | 'fifth-tension'
  | 'minor-third-color'
  | 'dissonant-industrial'
  | 'unpitched';

export interface SynthHarmonicSegment {
  barStart: number;
  barEnd: number;
  startSec: number;
  endSec: number;
  sectionName: string;
  textureClass: SynthTextureClass;
  measuredSpectralEvidence: {
    midHighRmsDb: number;
    spectralCentroidHz: number;
    spectralFlatness: number;
    fluxModulation: number;
    chromaPeakStrength: number;
  };
  estimatedMidiPitches: number[];
  estimatedPitchNames: string[];
  pitchResolutionStatus: BassPitchResolutionStatus;
  bassRelationship: BassHarmonicRelation;
  harmonicChangeDetected: boolean;
  confidence: number;
}

export interface SynthMotifCandidate {
  id: string;
  periodBars: number;
  similarity: number;
  startBar: number;
  endBar: number;
  estimatedPitches: number[];
  confidence: number;
}

export interface SynthHarmonicProfile {
  segments: SynthHarmonicSegment[];
  repeatingMotifs: SynthMotifCandidate[];
  harmonicChangeBars: number[];
  textureCounts: Record<SynthTextureClass, number>;
  provenance: ProvenanceStatus;
  disclaimer: string;
}

export type EnergyProgressionType = 'rising' | 'steady' | 'falling' | 'peak' | 'valley';

export interface SectionEnergyProfile {
  sectionId: string;
  sectionName: string;
  category: SectionCategory;
  startBar: number;
  lengthBars: number;
  rhythmicDensityPerBar: number;
  lowFreqIntensityDb: number;
  spectralBrightness: number;
  transientDensityPerSec: number;
  energyProgression: EnergyProgressionType;
  buildUpSlopeDbPerBar: number;
  dropImpactDeltaDb: number;
  breakdownContrastDb: number;
  suggestedMidiVariation: string;
}

export interface MusicalAnalysisBundle {
  kickProfile: KickAnalysisProfile;
  subRumbleProfile: SubRumbleProfile;
  percussionGroove: PercussionGrooveProfile;
  synthHarmonic: SynthHarmonicProfile;
  sectionEnergy: SectionEnergyProfile[];
  analyzedAt: string;
}

export interface ReconstructionComparisonReport {
  onsetAlignment: {
    matchedPct: number;
    meanAbsOffsetMs: number;
    medianOffsetMs: number;
    evaluatedOnsets: number;
    toleranceMs: number;
  };
  rhythmicDensity: {
    referenceOnsetsPerBar: number;
    midiNotesPerBar: number;
    densityRatio: number;
    correlation: number;
  };
  lowFreqEnvelope: {
    activeBarOverlapPct: number;
    silenceRespectPct: number;
    correlation: number;
  };
  sectionEnergy: {
    correlation: number;
    perSection: Array<{
      sectionName: string;
      category: SectionCategory;
      refEnergyNorm: number;
      midiDensityNorm: number;
      delta: number;
    }>;
  };
  pitchConfidence: {
    detectedPct: number;
    estimatedPct: number;
    unresolvedPct: number;
    avgConfidence: number;
  };
  eventTimingDeviation: {
    meanAbsMs: number;
    maxAbsMs: number;
    preservedMicrotimingEvents: number;
    quantizedEvents: number;
  };
  overallMusicalFidelityScore: number;
  provenance: ProvenanceStatus;
  disclaimer: string;
}

export interface LayerReviewOverride {
  confidenceThreshold: number;
  classificationMode: 'auto' | 'strict-detected' | 'preserve-microtiming' | 'quantize-grid';
  muted?: boolean;
  gain?: number;
}

export interface AudioFileInfo {
  fileName: string;
  sourceUrl: string | null;
  fileSizeBytes: number;
  mimeType: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitrateKbps?: number;
  /** Sample Peak in dBFS (legacy alias peakDbfs kept synchronized for migration safety) */
  peakDbfs: number;
  samplePeakDbfs?: number;
  /** Oversampled True Peak in dBTP, or null when not measured */
  truePeakDbtp?: number | null;
  rmsDbfs: number;
  /** ITU-R BS.1770 gated Integrated LUFS, or null/undefined when not measured */
  integratedLufs?: number | null;
  loudnessRangeLu?: number | null;
  loudnessMethod?: string;
  loudnessProvenance?: ProvenanceStatus;
  stereoCorrelation: number;
  measurementSource: 'reference-dsp' | 'web-audio-decoded' | 'manual-metadata';
  provenance?: ProvenanceStatus;
  analyzedFullDuration?: boolean;
  waveformPeaks: number[];
  spectralBands: SpectralBand[];
  spectralMeta?: SpectralAnalysisMeta;
  tempoAnalysis?: TempoAnalysisResult;
  keyEstimate?: KeyEstimate;
  detectedOnsets?: DetectedOnsetEvent[];
  featureFrames?: ArrangementFeatureFrame[];
  lowFreqBassProfile?: LowFreqBarAnalysis[];
  detectedOnsetGrid?: {
    kickBeats: number[];
    snareBeats: number[];
    hatBeats: number[];
    sourceBpm: number;
  };
  uploadedStems?: StemAnalysisEntry[];
  /** Phase 2 musical quality analyses (kick variations, sub/rumble, percussion/groove, synth/harmonics, section energy) */
  musicalAnalysis?: MusicalAnalysisBundle;
}

export interface TrackConfig {
  id: string;
  trackTitle: string;
  artistOrProject: string;
  referenceNotes: string;
  bpm: number;
  preRollSeconds: number;
  timeSignature: TimeSignatureOption;
  keyRoot: string;
  keyScale: 'Minor' | 'Major' | 'Phrygian' | 'Dorian';
  gridSubdivision: GridSubdivision;
  dawEdition: DawEdition;
  sampleRate: SampleRateOption;
  bitDepth: BitDepthOption;
  instrumentEngine: InstrumentEngine;
  kickStrategy: KickLayerStrategy;
  masteringProfile: MasteringProfile;
  targetLufs: number;
  truePeakCeiling: number;
  strictnessMode: ReconstructionStrictness;
  includeReferenceAudioTrack?: boolean;
  /** Preserve measurable microtiming deviations on audio-detected percussion/kicks instead of hard quantization */
  preserveMicrotiming?: boolean;
  /** Per-layer A/B review confidence thresholds and classification overrides */
  layerReviewOverrides?: Record<string, LayerReviewOverride>;
  midiDrumMap: MidiDrumMap;
  customTimeline?: TimelineSection[];
  aiInterpretation?: AiTrackInterpretation | null;
  modules: Record<AnalysisModuleId, boolean>;
  audioInfo: AudioFileInfo;
  updatedAt: string;
}

export type SectionCategory =
  | 'Intro'
  | 'Break'
  | 'Build-up'
  | 'Drop'
  | 'Outro';

export interface TimelineSection {
  id: string;
  name: string;
  category: SectionCategory;
  startBar: number;
  lengthBars: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  lufs: number | null;
  timeStatus: ProvenanceStatus;
  confidence?: number;
  summary: string;
}

export interface KickMicroProfile {
  id: string;
  name: string;
  sections: string;
  timestamp: string;
  fundamentalHz: string;
  tokPeakHz: string;
  bodyPeakDb: number;
  tailBehavior: string;
  stereoSmDb: string;
  provenance: ProvenanceStatus;
  slices: Array<{
    windowMs: string;
    rmsDb: number;
    lowPeakHz: number;
    midPeakHz: number;
    subPct: number;
    bassPct: number;
  }>;
}

export interface VocalCue {
  timeRange: string;
  status: ProvenanceStatus;
  lyric: string;
  processing: string;
}

export interface AbletonTrackSpec {
  index: number;
  group: 'LOW END' | 'DRUMS' | 'VOCALS' | 'SYNTHS' | 'FX' | 'MASTER' | 'REFERENCE';
  trackType: 'MIDI' | 'Audio';
  name: string;
  moduleId: AnalysisModuleId | 'reference';
  sourceInstrument: string;
  nativeDevices: string[];
  midiPattern: string;
  fxChain: string[];
  stereoRule: string;
}

export interface AbletonResetCue {
  timeSec: number;
  timecode: string;
  barLabel: string;
  label: string;
  action: string;
  provenance: ProvenanceStatus;
}

export type DawDeviceCategory =
  | 'Instrument'
  | 'EQ & Filter'
  | 'Dynamics'
  | 'Drive & Color'
  | 'Time & Space'
  | 'Modulation'
  | 'Utility & Rack';

export type DawDeviceCompatibility = 'MIDI' | 'Audio' | 'MIDI & Audio';

export type DeviceAvailabilityStatus =
  | 'verified'
  | 'version-dependent'
  | 'uncertain';

export interface VerifiedDawDevice {
  name: string;
  category: DawDeviceCategory;
  supportedEditions: DawEdition[];
  compatibility: DawDeviceCompatibility;
  relevantParameters: string[];
  availabilityStatus: DeviceAvailabilityStatus;
  availabilityNotes?: string;
  verificationSource: string;
}

export interface DawCompatibilityReport {
  edition: DawEdition;
  maxTracks: number | null;
  requiredTracks: number;
  audioTrackCount: number;
  midiTrackCount: number;
  withinTrackLimit: boolean;
  allDevicesVerified: boolean;
  incompatibleDevices: string[];
  warnings: string[];
  manualActionsRequired: string[];
}

export interface AbletonReconstructionPlan {
  projectHeader: {
    trackTitle: string;
    dawEdition: DawEdition;
    bpm: number;
    timeSignature: TimeSignatureOption;
    keyLabel: string;
    sampleRate: SampleRateOption;
    bitDepth: BitDepthOption;
    preRollSeconds: number;
    bar1StartTimecode: string;
    audioDurationSec: number;
    masteringProfile: MasteringProfile;
    targetLufs: number;
    truePeakCeiling: number;
    strictnessLabel: string;
  };
  compatibility: DawCompatibilityReport;
  tracks: AbletonTrackSpec[];
  masterChain: Array<{ device: string; settings: string }>;
  masterDisclaimer: string;
  resetCues: AbletonResetCue[];
  enabledModuleCount: number;
}

export interface ValidationErrors {
  trackTitle?: string;
  bpm?: string;
  preRollSeconds?: string;
  targetLufs?: string;
  modules?: string;
  audioDuration?: string;
}
