import type { DawEdition, VerifiedDawDevice } from '../types/analysis';

export interface DawEditionProfile {
  edition: DawEdition;
  shortLabel: string;
  maxTracks: number | null; // null = unlimited
  maxReturnTracks: number | null; // 2 in Lite, unlimited in Standard/Suite
  verifiedDevices: Set<string>;
  verifiedInstruments: Set<string>;
  notes: string;
  workflowSummary: string;
}

export const LIVE_12_EDITIONS: DawEdition[] = [
  'Ableton Live 12 Lite',
  'Ableton Live 12 Standard',
  'Ableton Live 12 Suite',
];

export const DEFAULT_DAW_EDITION: DawEdition = 'Ableton Live 12 Standard';

const ALL_EDITIONS: DawEdition[] = [
  'Ableton Live 12 Lite',
  'Ableton Live 12 Standard',
  'Ableton Live 12 Suite',
  'Ableton Live 11 Suite',
];

const STANDARD_AND_SUITE: DawEdition[] = [
  'Ableton Live 12 Standard',
  'Ableton Live 12 Suite',
  'Ableton Live 11 Suite',
];

const SUITE_11_AND_12: DawEdition[] = [
  'Ableton Live 12 Suite',
  'Ableton Live 11 Suite',
];

const SUITE_12_ONLY: DawEdition[] = ['Ableton Live 12 Suite'];

const SRC_COMPARE = 'Ableton Live 12 Compare Editions (ableton.com/en/live/compare-editions/)';
const SRC_LITE = 'Ableton Live 12 Lite Feature Sheet (ableton.com/en/products/live-lite/features/)';
const SRC_LIVE12_MANUAL = 'Ableton Live 12 Reference Manual — Built-In Devices';

/**
 * Verified Ableton Live 12 edition-aware device compatibility registry.
 * Each entry explicitly records category, supported editions, MIDI/Audio compatibility,
 * relevant production parameters, availability status, and verification source.
 */
export const VERIFIED_ABLETON_DEVICE_REGISTRY: VerifiedDawDevice[] = [
  // ---- Instruments (MIDI) ----
  {
    name: 'Drift',
    category: 'Instrument',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['Osc 1/2 Shape', 'Detune', 'Drift', 'LP/HP Filter', 'Env 1/2', 'Mono/Unison'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Simpler',
    category: 'Instrument',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['Classic/1-Shot/Slice Mode', 'Start/Length', 'Filter Freq/Res', 'Pitch Env', 'Warp'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Drum Rack',
    category: 'Instrument',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['128 Pad Chains', 'Choke Groups', 'Pad Volume/Pan', 'Internal Return Chains'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Impulse',
    category: 'Instrument',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['8 Drum Slots', 'Transpose', 'Stretch', 'Filter', 'Drive', 'Decay'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Instrument Rack',
    category: 'Utility & Rack',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['Chains', 'Key/Vel Zones', 'Chain Selector', 'Macro Controls'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'External Instrument',
    category: 'Instrument',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'MIDI & Audio',
    relevantParameters: ['MIDI To', 'Audio From', 'Hardware Latency', 'Gain'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Operator',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['4 FM Oscillators (A-D)', 'Algorithm Routing', 'Coarse/Fine', 'Pitch Env', 'Filter Drive'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Wavetable',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Osc 1/2 Position', 'Warp/Fold/FM Effect', 'Sub Osc', 'Dual Filters', 'Mod Matrix', 'Unison'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Sampler',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Multi-Sample Zone Editor', 'Filter/Shaper', 'Pitch/Osc FM', '3 LFOs', 'Aux Env'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Analog',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Dual VCO', 'Dual Filter', 'Noise', 'Unison', 'Vibrato'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Meld',
    category: 'Instrument',
    supportedEditions: SUITE_12_ONLY,
    compatibility: 'MIDI',
    relevantParameters: ['Dual Macro Engines A/B', 'Scale-Aware Pitch', 'Swarm/FM/Noisy Engines', 'Filter/LFO Matrix'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Granulator III',
    category: 'Instrument',
    supportedEditions: SUITE_12_ONLY,
    compatibility: 'MIDI',
    relevantParameters: ['Grain Size', 'FilePos', 'Spray', 'Capture Mode', 'MPE Pitch/Slide'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Requires Max for Live (bundled with Ableton Live 12 Suite).',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'DS Kick',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Pitch', 'Decay', 'Drive', 'Click', 'Bend Time', 'Tone'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Drum Synth device via Max for Live (bundled with Live Suite).',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Collision',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Mallet', 'Noise', 'Dual Resonators', 'Decay', 'Material'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Electric',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Mallet', 'Fork', 'Damper', 'Pickup'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Tension',
    category: 'Instrument',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI',
    relevantParameters: ['Excitator', 'String Decay', 'Damper', 'Body'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },

  // ---- EQ & Filter (Audio) ----
  {
    name: 'Channel EQ',
    category: 'EQ & Filter',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['80 Hz HPF Toggle', 'Low Gain', 'Mid Freq/Gain', 'High Gain', 'Output'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'EQ Three',
    category: 'EQ & Filter',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['GainLo/Mid/Hi', 'FreqLo', 'FreqHi', 'Kill Switches', '24/48 dB Slope'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Available in Core Library / Audio Effects across Lite, Standard, and Suite; use Channel EQ or Auto Filter when single-band surgical filtering is needed in Lite.',
    verificationSource: SRC_LIVE12_MANUAL,
  },
  {
    name: 'Auto Filter',
    category: 'EQ & Filter',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Filter Type (LP/HP/BP/Notch)', 'Frequency', 'Resonance', 'Circuit Drive', 'LFO', 'Envelope', 'Sidechain'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'EQ Eight',
    category: 'EQ & Filter',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['8 Parametric Bands', 'Stereo / L-R / M-S Mode', '12/48 dB/oct Cuts', 'Adaptive Q', 'Oversampling'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },

  // ---- Dynamics (Audio) ----
  {
    name: 'Compressor',
    category: 'Dynamics',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Threshold', 'Ratio', 'Attack/Release', 'Sidechain EQ', 'Peak/RMS', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Gate',
    category: 'Dynamics',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Threshold', 'Return', 'Attack/Hold/Release', 'Floor', 'Sidechain', 'Flip'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Limiter',
    category: 'Dynamics',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Gain', 'Ceiling', 'Release / Auto', 'Lookahead', 'True Peak / Maximizer (Live 12.1+)'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Glue Compressor',
    category: 'Dynamics',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Threshold', 'Ratio (2/4/10)', 'Attack', 'Release (Auto)', 'Makeup', 'Soft Clip', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Multiband Dynamics',
    category: 'Dynamics',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Low/Mid/High Split Freqs', 'Above/Below Thresholds & Ratios', 'Time', 'Amount (OTT)'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },

  // ---- Drive & Color (Audio) ----
  {
    name: 'Saturator',
    category: 'Drive & Color',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Drive', 'Curve (Analog Clip/Soft Sine/Digital Clip/Waveshaper)', 'Base/Freq/Width', 'Soft Clip', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Overdrive',
    category: 'Drive & Color',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Bandpass Freq/Width', 'Drive', 'Tone', 'Dynamics', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Redux',
    category: 'Drive & Color',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Sample Rate', 'Bit Depth', 'Jitter', 'Shape', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Erosion',
    category: 'Drive & Color',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Mode (Sine/Noise/Wide Noise)', 'Frequency', 'Width', 'Amount'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Drum Buss',
    category: 'Drive & Color',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Drive Type (Soft/Med/Hard)', 'Crunch', 'Damp', 'Transients', 'Boom Freq/Decay', 'Comp'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Dynamic Tube',
    category: 'Drive & Color',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Tube Type (A/B/C)', 'Drive', 'Bias', 'Tone', 'Envelope', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Vinyl Distortion',
    category: 'Drive & Color',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Tracing Model', 'Pinch', 'Drive', 'Crackle'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Roar',
    category: 'Drive & Color',
    supportedEditions: SUITE_12_ONLY,
    compatibility: 'Audio',
    relevantParameters: ['Routing (Single/Serial/Parallel/Multiband/Mid-Side/Feedback)', 'Stage 1-3 Shapers', 'Drive', 'Bias', 'Feedback Filter', 'Mod Matrix'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Pedal',
    category: 'Drive & Color',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Type (OD/Distort/Fuzz)', 'Gain', 'Bass/Mid/Treble', 'Sub', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Amp',
    category: 'Drive & Color',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Amp Model', 'Gain', 'Bass/Mid/Treble', 'Presence', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Cabinet',
    category: 'Drive & Color',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Speaker Size', 'Microphone', 'Mic Position', 'Dual/Mono', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },

  // ---- Time & Space (Audio) ----
  {
    name: 'Reverb',
    category: 'Time & Space',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Input Filter', 'Pre-Delay', 'Size', 'Decay Time', 'Diffusion High/Low', 'Stereo', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Delay',
    category: 'Time & Space',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['L/R Sync Time', 'Feedback', 'Filter Freq/Width', 'Ping Pong', 'Modulation', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Beat Repeat',
    category: 'Time & Space',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Interval', 'Offset', 'Grid', 'Variation', 'Gate', 'Pitch Decay', 'Mix Mode'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Hybrid Reverb',
    category: 'Time & Space',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Convolution IR', 'Algorithm (Dark Hall/Quartz/Shimmer/Tides/Prism)', 'Routing (Serial/Parallel/Algo/Conv)', 'Blend', 'Decay', 'EQ', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Echo',
    category: 'Time & Space',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['L/R Delay Time', 'Mode (Stereo/Ping Pong/Mid-Side)', 'Feedback', 'Filter', 'Reverb', 'Wobble/Noise', 'Ducking'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Convolution Reverb',
    category: 'Time & Space',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['IR Sample', 'Decay', 'Size', 'Pre-Delay', 'EQ', 'Dry/Wet'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Max for Live Convolution Reverb Pack (included in Live Suite).',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Spectral Time',
    category: 'Time & Space',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Freeze', 'Time', 'Feedback', 'Tilt', 'Spray', 'Shift', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },

  // ---- Modulation (Audio) ----
  {
    name: 'Auto Pan',
    category: 'Modulation',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Amount', 'Rate (Hz/Sync)', 'Phase (0° = Tremolo / 180° = Pan)', 'Shape', 'Waveform', 'Offset'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Chorus-Ensemble',
    category: 'Modulation',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Mode (Classic/Ensemble/Vibrato)', 'Rate', 'Amount', 'Warmth', 'HPF', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Phaser-Flanger',
    category: 'Modulation',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Mode (Phaser/Flanger/Doubler)', 'Notches/Delay', 'Rate', 'Feedback', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Auto Shift',
    category: 'Modulation',
    supportedEditions: STANDARD_AND_SUITE,
    compatibility: 'Audio',
    relevantParameters: ['Scale Lock', 'Strength', 'Smooth', 'Formant Shift', 'MIDI Sidechain'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Introduced in Live 12.1 update (Standard & Suite).',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Corpus',
    category: 'Modulation',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Resonator Type', 'Tune', 'Decay', 'Material', 'Radius', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Spectral Resonator',
    category: 'Modulation',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'Audio',
    relevantParameters: ['Frequency/MIDI Mode', 'Decay', 'HF Damp', 'Mod Rate', 'Dry/Wet'],
    availabilityStatus: 'verified',
    verificationSource: SRC_COMPARE,
  },
  {
    name: 'Shaper',
    category: 'Modulation',
    supportedEditions: SUITE_11_AND_12,
    compatibility: 'MIDI & Audio',
    relevantParameters: ['Modulation Envelope Curve', 'Rate/Sync', 'Depth', 'Map Target'],
    availabilityStatus: 'version-dependent',
    availabilityNotes: 'Max for Live modulator device (included in Live Suite).',
    verificationSource: SRC_COMPARE,
  },

  // ---- Utility & Racks ----
  {
    name: 'Utility',
    category: 'Utility & Rack',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Gain', 'Width', 'Mono', 'Bass Mono + Freq', 'Phase Invert L/R', 'DC Filter', 'Mute'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Tuner',
    category: 'Utility & Rack',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Reference Hz (440 Hz)', 'Cents Deviation Display'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'Audio Effect Rack',
    category: 'Utility & Rack',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'Audio',
    relevantParameters: ['Parallel Chains', 'Chain Selector', 'Macro Controls', 'Wet/Dry Splitting'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
  {
    name: 'MIDI Effect Rack',
    category: 'Utility & Rack',
    supportedEditions: ALL_EDITIONS,
    compatibility: 'MIDI',
    relevantParameters: ['Parallel MIDI Chains', 'Key/Vel Splits', 'Macro Controls'],
    availabilityStatus: 'verified',
    verificationSource: `${SRC_LITE}; ${SRC_COMPARE}`,
  },
];

const REGISTRY_BY_NAME = new Map<string, VerifiedDawDevice>(
  VERIFIED_ABLETON_DEVICE_REGISTRY.map((d) => [d.name, d])
);

function buildEditionSets(edition: DawEdition): {
  devices: Set<string>;
  instruments: Set<string>;
} {
  const devices = new Set<string>();
  const instruments = new Set<string>();
  for (const entry of VERIFIED_ABLETON_DEVICE_REGISTRY) {
    if (entry.supportedEditions.includes(edition)) {
      devices.add(entry.name);
      if (entry.category === 'Instrument' || entry.name === 'Instrument Rack') {
        instruments.add(entry.name);
      }
    }
  }
  return { devices, instruments };
}

const liteSets = buildEditionSets('Ableton Live 12 Lite');
const stdSets = buildEditionSets('Ableton Live 12 Standard');
const suite11Sets = buildEditionSets('Ableton Live 11 Suite');
const suite12Sets = buildEditionSets('Ableton Live 12 Suite');

export const DAW_EDITION_PROFILES: Record<DawEdition, DawEditionProfile> = {
  'Ableton Live 12 Lite': {
    edition: 'Ableton Live 12 Lite',
    shortLabel: 'Live 12 Lite',
    maxTracks: 8,
    maxReturnTracks: 2,
    verifiedInstruments: liteSets.instruments,
    verifiedDevices: liteSets.devices,
    workflowSummary:
      'Consolidated ≤8-track layout using Drum Rack, Drift, Simpler, Channel EQ, Auto Filter, Saturator, Compressor, Auto Pan, Reverb, Delay, Limiter, and Utility.',
    notes:
      'Maximum 8 total Audio + MIDI tracks (including any reference audio track) and 2 Return tracks. Uses Live 12 Lite-verified stock devices only; excludes Standard/Suite devices (EQ Eight, Glue Compressor, Drum Buss, Multiband Dynamics, Beat Repeat, Operator, Wavetable, Sampler, Roar, Hybrid Reverb, Echo).',
  },
  'Ableton Live 12 Standard': {
    edition: 'Ableton Live 12 Standard',
    shortLabel: 'Live 12 Standard',
    maxTracks: null,
    maxReturnTracks: null,
    verifiedInstruments: stdSets.instruments,
    verifiedDevices: stdSets.devices,
    workflowSummary:
      'Unlimited tracks with independent low-end, drum, vocal, synth, and FX separation powered by EQ Eight, Glue Compressor, Drum Buss, Multiband Dynamics, Drift, and Simpler.',
    notes:
      'Unlimited Audio, MIDI, and Return tracks. Unlocks EQ Eight (M/S), Glue Compressor, Drum Buss, Multiband Dynamics, Dynamic Tube, Beat Repeat, and External Instrument alongside Drift and Simpler. Excludes Suite-only devices (Roar, Wavetable, Operator, Sampler, Hybrid Reverb, Echo, Analog, Meld, DS Kick).',
  },
  'Ableton Live 12 Suite': {
    edition: 'Ableton Live 12 Suite',
    shortLabel: 'Live 12 Suite',
    maxTracks: null,
    maxReturnTracks: null,
    verifiedInstruments: suite12Sets.instruments,
    verifiedDevices: suite12Sets.devices,
    workflowSummary:
      'Full unlimited studio workflow unlocking Roar multi-stage saturation, Wavetable, Operator FM, Sampler multi-zone slicing, Hybrid Reverb, Echo, and DS Kick.',
    notes:
      'Unlimited Audio, MIDI, and Return tracks with the complete Live 12 Suite instrument and effect library (Roar, Meld, Granulator III, Wavetable, Operator, Sampler, Analog, Hybrid Reverb, Echo, DS Kick, EQ Eight, Glue Compressor, Drum Buss).',
  },
  'Ableton Live 11 Suite': {
    edition: 'Ableton Live 11 Suite',
    shortLabel: 'Live 11 Suite',
    maxTracks: null,
    maxReturnTracks: null,
    verifiedInstruments: suite11Sets.instruments,
    verifiedDevices: suite11Sets.devices,
    workflowSummary:
      'Unlimited Live 11 Suite workflow with Wavetable, Operator, Sampler, Hybrid Reverb, Echo, EQ Eight, Glue Compressor, and Drum Buss (without Live 12-only Roar/Meld).',
    notes:
      'Unlimited tracks with Live 11 Suite devices (Analog, Wavetable, Operator, Sampler, Hybrid Reverb, Echo, EQ Eight, Glue Compressor). Excludes Live 12-only Roar, Meld, and Granulator III.',
  },
};

export const SUITE_ONLY_DEVICES = new Set<string>(
  VERIFIED_ABLETON_DEVICE_REGISTRY.filter(
    (d) =>
      !d.supportedEditions.includes('Ableton Live 12 Lite') &&
      !d.supportedEditions.includes('Ableton Live 12 Standard')
  ).map((d) => d.name)
);

export const STANDARD_OR_HIGHER_DEVICES = new Set<string>(
  VERIFIED_ABLETON_DEVICE_REGISTRY.filter(
    (d) =>
      !d.supportedEditions.includes('Ableton Live 12 Lite') &&
      d.supportedEditions.includes('Ableton Live 12 Standard')
  ).map((d) => d.name)
);

export function getDawProfile(edition: DawEdition): DawEditionProfile {
  return DAW_EDITION_PROFILES[edition] ?? DAW_EDITION_PROFILES[DEFAULT_DAW_EDITION];
}

export function getDeviceRegistryEntry(deviceName: string): VerifiedDawDevice | undefined {
  const baseName = deviceName.split('(')[0].trim();
  return REGISTRY_BY_NAME.get(baseName);
}

export function getDevicesForEdition(edition: DawEdition): VerifiedDawDevice[] {
  return VERIFIED_ABLETON_DEVICE_REGISTRY.filter((d) =>
    d.supportedEditions.includes(edition)
  );
}

export function getUnavailableDevicesForEdition(edition: DawEdition): VerifiedDawDevice[] {
  return VERIFIED_ABLETON_DEVICE_REGISTRY.filter(
    (d) => !d.supportedEditions.includes(edition)
  );
}

export function isDeviceAllowedInEdition(deviceName: string, edition: DawEdition): boolean {
  const profile = getDawProfile(edition);
  const baseName = deviceName.split('(')[0].trim();
  if (profile.verifiedDevices.has(baseName)) return true;
  if (/^(Audio Track|MIDI Track)$/i.test(baseName)) return true;
  return false;
}

const CASE_SENSITIVE_SINGLE_WORD_DEVICES = new Set([
  'Analog',
  'Collision',
  'Electric',
  'Tension',
  'Echo',
  'Pedal',
  'Shaper',
  'Amp',
  'Cabinet',
  'Corpus',
  'Sampler',
  'Operator',
  'Roar',
  'Meld',
]);

export function findIncompatibleDevicesInStrings(
  deviceTexts: string[],
  edition: DawEdition
): string[] {
  const profile = getDawProfile(edition);
  const forbidden = new Set<string>();
  const allKnown = [
    ...SUITE_ONLY_DEVICES,
    ...STANDARD_OR_HIGHER_DEVICES,
  ];
  const joined = deviceTexts.join(' | ');
  for (const dev of allKnown) {
    if (!profile.verifiedDevices.has(dev)) {
      const escaped = dev.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const flags = CASE_SENSITIVE_SINGLE_WORD_DEVICES.has(dev) ? '' : 'i';
      const re = new RegExp(`\\b${escaped}\\b`, flags);
      if (re.test(joined)) {
        forbidden.add(dev);
      }
    }
  }
  return Array.from(forbidden);
}

export function resolveEditionDevices(edition: DawEdition) {
  const isLite = edition === 'Ableton Live 12 Lite';
  const isStandard = edition === 'Ableton Live 12 Standard';
  const isSuite12 = edition === 'Ableton Live 12 Suite';
  const isSuite = isSuite12 || edition === 'Ableton Live 11 Suite';

  return {
    isLite,
    isStandard,
    isSuite,
    isSuite12,
    maxTracks: getDawProfile(edition).maxTracks,
    eq: isLite ? 'Channel EQ' : 'EQ Eight',
    splitEq: isLite ? 'EQ Three' : 'EQ Eight',
    distortion: isSuite12 ? 'Roar' : 'Saturator',
    reverb: isSuite ? 'Hybrid Reverb' : 'Reverb',
    delay: isSuite ? 'Echo' : 'Delay',
    busCompressor: isLite ? 'Compressor' : 'Glue Compressor',
    drumProcessor: isLite ? 'Saturator' : 'Drum Buss',
    synthMain: isSuite ? 'Wavetable' : 'Drift',
    fmSynth: isSuite ? 'Operator' : 'Drift',
    sampler: isSuite ? 'Sampler' : 'Simpler',
    kickSynth: isSuite ? 'DS Kick' : 'Simpler',
    modulation: 'Auto Pan',
    limiter: 'Limiter',
  };
}
