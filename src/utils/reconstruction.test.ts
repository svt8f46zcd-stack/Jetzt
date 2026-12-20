import test from 'node:test';
import assert from 'node:assert/strict';
import {
  barsToSeconds,
  computeTimelineForConfig,
  exportPlanToMarkdown,
  formatTimecode,
  generateAbletonAiPrompt,
  generateAbletonPlan,
  hasValidationErrors,
  validateTrackConfig,
} from './reconstruction';
import {
  DEFAULT_SEE_ME_COMING_CONFIG,
  SEE_ME_COMING_TIMELINE,
} from '../data/seeMeComingPreset';

test('formatTimecode formats exact millisecond timestamps', () => {
  assert.equal(formatTimecode(0), '00:00.000');
  assert.equal(formatTimecode(0.75), '00:00.750');
  assert.equal(formatTimecode(84.75), '01:24.750');
  assert.equal(formatTimecode(256.512), '04:16.512');
});

test('barsToSeconds matches exact 160 BPM 4/4 geometry', () => {
  assert.equal(barsToSeconds(1, 160, '4/4'), 1.5);
  assert.equal(barsToSeconds(32, 160, '4/4'), 48);
  assert.equal(barsToSeconds(56, 160, '4/4') + 0.75, 84.75);
});

test('validateTrackConfig catches empty title, out-of-range BPM, and zero modules', () => {
  const validErrors = validateTrackConfig(DEFAULT_SEE_ME_COMING_CONFIG);
  assert.equal(hasValidationErrors(validErrors), false);

  const badConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    trackTitle: ' ',
    bpm: 310,
    preRollSeconds: -1,
    modules: {
      arrangement: false,
      'kick-bass': false,
      'drums-percussion': false,
      vocals: false,
      'synths-sounddesign': false,
      'automation-fx': false,
      'mastering-dynamics': false,
    },
  };
  const errs = validateTrackConfig(badConfig);
  assert.equal(hasValidationErrors(errs), true);
  assert.ok(errs.trackTitle);
  assert.ok(errs.bpm);
  assert.ok(errs.preRollSeconds);
  assert.ok(errs.modules);
});

test('computeTimelineForConfig preserves Reference Preset timestamps and recomputes for custom BPM', () => {
  const refTimeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );
  const drop1 = refTimeline.find((s) => s.id === 'drop-1a');
  assert.ok(drop1);
  assert.equal(drop1.startSec, 84.75);
  assert.equal(drop1.timeStatus, 'Reference Preset');

  const customConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    bpm: 150,
    preRollSeconds: 0,
  };
  const scaled = computeTimelineForConfig(customConfig, SEE_ME_COMING_TIMELINE);
  const scaledIntro = scaled.find((s) => s.id === 'intro-1');
  assert.ok(scaledIntro);
  assert.equal(scaledIntro.startSec, 0);
  // 16 bars at 150 BPM = 16 * 1.6s = 25.6s
  assert.equal(scaledIntro.durationSec, 25.6);
  assert.equal(scaledIntro.timeStatus, 'Computed Template');
});

test('generateAbletonPlan adapts track list, kick layering, edition, and master chain to configuration', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );

  // Default Ableton Live 12 Standard is NOT restricted to 8 tracks and uses 100% verified Standard devices
  const stdPlan = generateAbletonPlan(DEFAULT_SEE_ME_COMING_CONFIG, timeline);
  assert.equal(stdPlan.projectHeader.dawEdition, 'Ableton Live 12 Standard');
  assert.equal(stdPlan.compatibility.maxTracks, null);
  assert.ok(stdPlan.tracks.length > 8);
  assert.equal(stdPlan.compatibility.withinTrackLimit, true);
  assert.equal(stdPlan.compatibility.allDevicesVerified, true);
  assert.equal(stdPlan.enabledModuleCount, 7);

  // Explicit Ableton Live 12 Lite stays strictly <= 8 tracks with 100% verified Lite devices
  const liteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Lite' as const,
  };
  const litePlan = generateAbletonPlan(liteConfig, timeline);
  assert.ok(litePlan.tracks.length <= 8);
  assert.equal(litePlan.compatibility.withinTrackLimit, true);
  assert.equal(litePlan.compatibility.allDevicesVerified, true);
  assert.equal(litePlan.enabledModuleCount, 7);

  // Suite edition with two-layer kick strategy creates both 03A Tok and 03B Tail
  const suiteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Suite' as const,
  };
  const twoLayerPlan = generateAbletonPlan(suiteConfig, timeline);
  assert.ok(twoLayerPlan.tracks.some((t) => t.name === '03A_Kick_Main_Tok_Punch'));
  assert.ok(twoLayerPlan.tracks.some((t) => t.name === '03B_Kick_Main_Crunch_Tail'));

  // Single resampled strategy + disabled vocals + custom LUFS
  const customConfig = {
    ...suiteConfig,
    trackTitle: 'Warehouse Protocol',
    bpm: 155,
    keyRoot: 'F',
    kickStrategy: 'single-resampled-audio' as const,
    masteringProfile: 'custom' as const,
    targetLufs: -6.0,
    modules: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.modules,
      vocals: false,
    },
  };
  const customPlan = generateAbletonPlan(customConfig, timeline);
  assert.ok(customPlan.tracks.some((t) => t.name === '03_Kick_Main_Resampled'));
  assert.equal(
    customPlan.tracks.some((t) => t.group === 'VOCALS'),
    false
  );
  assert.match(customPlan.masterChain[3].settings, /-6\.0 LUFS/);

  const md = exportPlanToMarkdown(customConfig, customPlan, timeline);
  assert.match(md, /# Ableton Reconstruction Plan: Warehouse Protocol/);
  assert.match(md, /155 BPM/);
  assert.match(md, /F Minor/);
  assert.match(md, /## 7\. Ableton Live 12 Suite AI Execution Prompt \(DE\)/);
});

test('generateAbletonAiPrompt respects target edition and Live-API executable actions (DE/EN)', () => {
  const timeline = computeTimelineForConfig(
    DEFAULT_SEE_ME_COMING_CONFIG,
    SEE_ME_COMING_TIMELINE
  );
  const liteConfig = {
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    dawEdition: 'Ableton Live 12 Lite' as const,
  };
  const plan = generateAbletonPlan(liteConfig, timeline);

  const dePrompt = generateAbletonAiPrompt(
    liteConfig,
    plan,
    timeline,
    'de'
  );
  assert.match(dePrompt, /STRIKTER AUSFÜHRUNGSRAHMEN/);
  assert.match(dePrompt, /Ableton Live 12 Lite/);
  assert.match(dePrompt, /Tempo setzen: 160 BPM/);
  assert.match(dePrompt, /Root B \| Skala Minor/);
  assert.match(dePrompt, /SESSION-VIEW SZENEN/);
  // Must NOT command non-API hardware changes or Suite-only devices in Lite
  assert.doesNotMatch(dePrompt, /48000 Hz/);
  assert.doesNotMatch(dePrompt, /24-bit/);
  assert.doesNotMatch(dePrompt, /\bRoar\b/);
  assert.doesNotMatch(dePrompt, /\bEQ Eight\b/);
  assert.doesNotMatch(dePrompt, /\bGlue Compressor\b/);
  assert.doesNotMatch(dePrompt, /\bWavetable\b/);

  const enPrompt = generateAbletonAiPrompt(
    liteConfig,
    plan,
    timeline,
    'en'
  );
  assert.match(enPrompt, /STRICT EXECUTION SCOPE/);
  assert.match(enPrompt, /Set Tempo: 160 BPM/);
  assert.match(enPrompt, /Root Note: B \| Scale: Minor/);
  assert.match(enPrompt, /SESSION VIEW SCENES/);
  assert.doesNotMatch(enPrompt, /48000 Hz/);
  assert.doesNotMatch(enPrompt, /\bRoar\b/);
});
