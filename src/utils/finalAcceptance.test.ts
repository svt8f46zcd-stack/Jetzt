import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { detectArrangementSections } from './arrangementDetector';
import { analyzeLowFrequencyBassProfile } from './dspCore';
import { generateBassTrackEvents } from './bassGenerator';
import { FixedWindowRateLimiter } from './geminiValidator';
import { DEFAULT_SEE_ME_COMING_CONFIG } from '../data/seeMeComingPreset';
import type {
  ArrangementFeatureFrame,
  TimelineSection,
  TrackConfig,
} from '../types/analysis';

// ============================================================================
// Helper: deterministic PRNG for reproducible mixed-audio noise tests
// ============================================================================
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSimpleTimeline(bpm: number, totalBars: number, preRoll = 0): TimelineSection[] {
  const barSec = (4 * 60) / bpm;
  return [
    {
      id: 'sec-main',
      name: 'Main Section',
      category: 'Drop',
      startBar: 1,
      lengthBars: totalBars,
      startSec: preRoll,
      endSec: Number((preRoll + totalBars * barSec).toFixed(3)),
      durationSec: Number((totalBars * barSec).toFixed(3)),
      lufs: -7.5,
      timeStatus: 'Audio-Detected',
      summary: 'Synthetic test section',
    },
  ];
}

// ============================================================================
// TASK 2 — BASS 5-LAYER PROVENANCE & KICK / SUSTAINED-SUB / AMBIGUOUS MIX TESTS
// ============================================================================
test('Task 2: Bass classification strictly separates 5 pitch provenance layers across kick-heavy, sustained-sub, and ambiguous mixed-audio cases', () => {
  const sr = 24000;
  const bpm = 160;
  const beatSec = 60 / bpm; // 0.375 s
  const barSec = beatSec * 4; // 1.5 s

  // Helper to synthesize a track segment of N bars
  const makeConfig = (keyRoot: string, profile: ReturnType<typeof analyzeLowFrequencyBassProfile>): TrackConfig => ({
    ...DEFAULT_SEE_ME_COMING_CONFIG,
    id: 'bass-acceptance-test',
    trackTitle: 'Bass Acceptance Synthetic',
    bpm,
    preRollSeconds: 0,
    keyRoot,
    keyScale: 'Minor',
    audioInfo: {
      ...DEFAULT_SEE_ME_COMING_CONFIG.audioInfo,
      fileName: 'synthetic_bass_test.wav',
      measurementSource: 'web-audio-decoded',
      lowFreqBassProfile: profile,
    },
  });

  // --- CASE A: Kick-heavy dry decaying 4/4 kicks (NO bass) ---
  {
    const bars = 8;
    const pcm = new Float32Array(Math.round(bars * barSec * sr));
    for (let beat = 0; beat < bars * 4; beat++) {
      const start = Math.round(beat * beatSec * sr);
      const kickLen = Math.round(0.11 * sr);
      for (let i = 0; i < kickLen && start + i < pcm.length; i++) {
        const t = i / sr;
        const env = Math.exp(-t * 40);
        const f = 52 + 120 * Math.exp(-t * 60);
        pcm[start + i] += 0.85 * env * Math.sin(2 * Math.PI * f * t);
      }
    }
    const profile = analyzeLowFrequencyBassProfile(pcm, pcm, sr, false, bpm, 0, 4);
    const res = generateBassTrackEvents(makeConfig('B', profile), makeSimpleTimeline(bpm, bars), 4, 0, 480);
    assert.equal(
      res.notes.length,
      0,
      `Kick-heavy dry percussion must not fabricate bass notes (got ${res.notes.length})`
    );
  }

  // --- CASE B: Clean sustained E1 (41.203 Hz) sub-drone while configured keyRoot is B ---
  {
    const bars = 8;
    const pcm = new Float32Array(Math.round(bars * barSec * sr));
    const e1Hz = 41.2034;
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      pcm[i] = 0.55 * Math.sin(2 * Math.PI * e1Hz * t);
    }
    const profile = analyzeLowFrequencyBassProfile(pcm, pcm, sr, false, bpm, 0, 4);
    const res = generateBassTrackEvents(makeConfig('B', profile), makeSimpleTimeline(bpm, bars), 4, 0, 480);
    assert.ok(res.notes.length >= 1, 'Sustained E1 sub-drone must produce bass note');
    const ev = res.report[0];
    assert.equal(ev.role, 'sustained-sub-drone');
    assert.equal(ev.pitchResolutionStatus, 'detected');
    assert.equal(ev.provenance, 'Audio-Detected');
    // Layer 1: Measured energy
    assert.equal(ev.measuredLowFreqEnergy?.provenance, 'Measured DSP');
    assert.ok((ev.measuredLowFreqEnergy?.subRmsDb ?? -100) > -20);
    // Layer 2: Detected harmonic pitch
    assert.equal(ev.detectedHarmonicPitch?.accepted, true);
    assert.equal(ev.detectedHarmonicPitch?.pitchClass, 'E');
    // Layer 3: Estimated musical pitch
    assert.equal(ev.estimatedMusicalPitch?.accepted, true);
    assert.equal(ev.estimatedMusicalPitch?.status, 'detected');
    assert.equal(ev.estimatedMusicalPitch?.pitchClass, 'E');
    // Layer 4: Configured fallback NOT used
    assert.equal(ev.configuredFallbackPitch?.used, false);
    assert.equal(ev.configuredFallbackPitch?.pitchClass, 'B');
    // Layer 5: Generated MIDI pitch = E2 (40) from detected harmonic pitch
    assert.equal(ev.generatedMidiNote?.pitch, 40);
    assert.equal(ev.generatedMidiNote?.pitchSource, 'detected-harmonic');
    assert.equal(ev.generatedMidiNote?.pitchResolutionStatus, 'detected');
  }

  // --- CASE C: Ambiguous mixed audio (4/4 kicks + dense non-pitched low-frequency rumble noise) ---
  // Configured key root is 'B' (B1 = 35): must NEVER be presented as audio-measured or audio-detected!
  {
    const bars = 8;
    const pcm = new Float32Array(Math.round(bars * barSec * sr));
    const rng = mulberry32(20261215);
    let lp1 = 0;
    let lp2 = 0;
    const alpha = 0.025; // ~95 Hz 2-pole low-pass noise (dense unpitched warehouse rumble)
    for (let i = 0; i < pcm.length; i++) {
      const white = rng() * 2 - 1;
      lp1 += alpha * (white - lp1);
      lp2 += alpha * (lp1 - lp2);
      pcm[i] = lp2 * 2.4;
    }
    // Layer heavy 4/4 kicks on top so beat energy is high and kick/bass is genuinely mixed & ambiguous
    for (let beat = 0; beat < bars * 4; beat++) {
      const start = Math.round(beat * beatSec * sr);
      const kickLen = Math.round(0.14 * sr);
      for (let i = 0; i < kickLen && start + i < pcm.length; i++) {
        const t = i / sr;
        const env = Math.exp(-t * 24);
        const f = 54 + 95 * Math.exp(-t * 48);
        pcm[start + i] += 0.65 * env * Math.sin(2 * Math.PI * f * t);
      }
    }

    const profile = analyzeLowFrequencyBassProfile(pcm, pcm, sr, false, bpm, 0, 4);
    const res = generateBassTrackEvents(makeConfig('B', profile), makeSimpleTimeline(bpm, bars), 4, 0, 480);

    // Every emitted note on unpitched/ambiguous mixed audio MUST mark pitch as unresolved or estimated,
    // and whenever configured key root fallback is used, NEVER label it Audio-Detected or Measured DSP!
    assert.ok(res.report.length > 0, 'Ambiguous kick+rumble mix should detect low-end rumble events');
    const unresolvedEvents = res.report.filter((e) => e.configuredFallbackPitch?.used);
    assert.ok(
      unresolvedEvents.length > 0,
      'Unpitched rumble+kick mix must trigger unresolved/configured-fallback pitch separation'
    );

    for (const ev of unresolvedEvents) {
      // Layer 1: Energy WAS measured
      assert.equal(ev.measuredLowFreqEnergy?.provenance, 'Measured DSP');
      // Layer 2: Raw harmonic candidate rejected
      assert.equal(ev.detectedHarmonicPitch?.accepted, false);
      assert.ok(ev.detectedHarmonicPitch?.rejectionReason, 'Rejection reason must be populated');
      // Layer 3: Estimated musical pitch MUST be null / unresolved (NEVER configured key root 'B'!)
      assert.equal(ev.estimatedMusicalPitch?.pitchClass, null);
      assert.equal(ev.estimatedMusicalPitch?.midi, null);
      assert.equal(ev.estimatedMusicalPitch?.accepted, false);
      assert.equal(ev.estimatedMusicalPitch?.status, 'unresolved');
      assert.notEqual(ev.estimatedMusicalPitch?.provenance, 'Audio-Detected');
      assert.notEqual(ev.estimatedMusicalPitch?.provenance, 'Measured DSP');
      // Layer 4: Configured fallback explicitly flagged as Manually Configured
      assert.equal(ev.configuredFallbackPitch?.used, true);
      assert.equal(ev.configuredFallbackPitch?.pitchClass, 'B');
      assert.equal(ev.configuredFallbackPitch?.provenance, 'Manually Configured');
      // Layer 5: Generated MIDI note explicitly attributed to configured-fallback, never Audio-Detected
      assert.equal(ev.generatedMidiNote?.pitchSource, 'configured-fallback');
      assert.equal(ev.generatedMidiNote?.pitchResolutionStatus, 'unresolved');
      assert.notEqual(ev.provenance, 'Audio-Detected');
      assert.notEqual(ev.provenance, 'Measured DSP');
      assert.ok(ev.confidence <= 0.55, `Expected lowered confidence <= 0.55 on unresolved pitch, got ${ev.confidence}`);
    }
  }
});

// ============================================================================
// TASK 3 — COMPREHENSIVE ARRANGEMENT VALIDATION MATRIX
// ============================================================================
test('Task 3: Arrangement detector maintains exact continuous boundaries & duration across 160/155/fractional BPM, 0.750s/0s pre-roll, varied durations, abrupt breaks, and long quiet recordings', () => {
  const verifyContinuity = (
    sections: TimelineSection[],
    durationSec: number,
    preRollSec: number,
    label: string
  ) => {
    assert.ok(sections.length >= 1, `${label}: expected >= 1 section`);
    if (preRollSec > 0.0005) {
      assert.equal(sections[0].id, 'preroll', `${label}: expected preroll section`);
      assert.equal(sections[0].startSec, 0, `${label}: preroll startSec must be 0`);
      assert.equal(
        sections[0].endSec,
        Number(preRollSec.toFixed(3)),
        `${label}: preroll endSec must match preRoll`
      );
      assert.equal(sections[1].startBar, 1, `${label}: Bar 1 must immediately follow preroll`);
      assert.equal(sections[1].startSec, sections[0].endSec, `${label}: Bar 1 must touch preroll`);
    } else {
      assert.notEqual(sections[0].id, 'preroll', `${label}: zero pre-roll must not emit preroll section`);
      assert.equal(sections[0].startSec, 0, `${label}: first section must start at 0`);
      assert.equal(sections[0].startBar, 1, `${label}: first section must be Bar 1`);
    }

    for (let i = 1; i < sections.length; i++) {
      assert.equal(
        sections[i].startSec,
        sections[i - 1].endSec,
        `${label}: gap/overlap between ${sections[i - 1].name} and ${sections[i].name}`
      );
      assert.ok(sections[i].endSec >= sections[i].startSec, `${label}: inverted boundary`);
      assert.ok(
        sections[i].summary.includes('bar-grid estimated'),
        `${label}: summary must clarify mathematical bar-grid estimation vs manual musical verification`
      );
    }

    const last = sections[sections.length - 1];
    assert.equal(
      last.endSec,
      Number(durationSec.toFixed(3)),
      `${label}: final endSec must equal original audio duration`
    );
  };

  const buildStandardFrames = (bpm: number, preRoll: number, durationSec: number): ArrangementFeatureFrame[] => {
    const barSec = (4 * 60) / bpm;
    const totalBars = Math.max(12, Math.floor((durationSec - preRoll) / barSec));
    const frames: ArrangementFeatureFrame[] = [];
    for (let t = 0; t < durationSec; t += 0.5) {
      const bar = Math.floor((t - preRoll) / barSec) + 1;
      const frac = bar / totalBars;
      let rmsDb = -19;
      let low = 0.22;
      let tr = 1.4;
      let flux = 0.2;
      if (frac >= 0.15 && frac < 0.25) {
        rmsDb = -13;
        low = 0.45;
        tr = 4.0;
        flux = 0.55;
      } else if (frac >= 0.25 && frac < 0.55) {
        rmsDb = -6.2;
        low = 0.95;
        tr = 6.5;
        flux = 0.78;
      } else if (frac >= 0.55 && frac < 0.68) {
        rmsDb = -21;
        low = 0.14;
        tr = 0.9;
        flux = 0.18;
      } else if (frac >= 0.68 && frac < 0.88) {
        rmsDb = -6.0;
        low = 0.96;
        tr = 6.8;
        flux = 0.82;
      } else if (frac >= 0.88) {
        rmsDb = -25;
        low = 0.08;
        tr = 0.4;
        flux = 0.08;
      }
      frames.push({
        timeSec: Number(t.toFixed(3)),
        rmsDb,
        lowEnergy: low,
        midEnergy: 0.45,
        highEnergy: 0.35,
        transientDensity: tr,
        spectralFlux: flux,
      });
    }
    return frames;
  };

  // Matrix: 160 BPM, 155 BPM, fractional BPMs, 0.750s & 0s pre-roll, short/medium/long durations
  const matrix: Array<{ label: string; bpm: number; preRoll: number; durationSec: number }> = [
    { label: '160 BPM + 0.750s pre-roll (256.512s)', bpm: 160, preRoll: 0.75, durationSec: 256.512 },
    { label: '155 BPM + 0s pre-roll (184.250s)', bpm: 155, preRoll: 0, durationSec: 184.25 },
    { label: '153.75 fractional BPM + 0.750s pre-roll (96.421s)', bpm: 153.75, preRoll: 0.75, durationSec: 96.421 },
    { label: '158.33 fractional BPM + 0s pre-roll (38.712s short)', bpm: 158.33, preRoll: 0, durationSec: 38.712 },
    { label: '161.67 fractional BPM + 0.312s pre-roll (412.875s long)', bpm: 161.67, preRoll: 0.312, durationSec: 412.875 },
  ];

  for (const c of matrix) {
    const frames = buildStandardFrames(c.bpm, c.preRoll, c.durationSec);
    const secs = detectArrangementSections(frames, c.bpm, c.preRoll, '4/4', c.durationSec);
    verifyContinuity(secs, c.durationSec, c.preRoll, c.label);
    assert.ok(secs.some((s) => s.category === 'Drop'), `${c.label}: expected at least one Drop`);
  }

  // Case: Abrupt 4-bar silent break in the middle of a 64-bar track (Bars 29-32 inside an 8-bar block)
  {
    const bpm = 160;
    const preRoll = 0.75;
    const barSec = 1.5;
    const durationSec = Number((preRoll + 64 * barSec).toFixed(3));
    const frames: ArrangementFeatureFrame[] = [];
    for (let t = 0; t < durationSec; t += 0.25) {
      const bar = Math.floor((t - preRoll) / barSec) + 1;
      const isAbruptBreak = bar >= 29 && bar <= 32;
      const isIntro = bar <= 8;
      const isOutro = bar >= 57;
      frames.push({
        timeSec: Number(t.toFixed(3)),
        rmsDb: isAbruptBreak ? -34 : isIntro || isOutro ? -20 : -6.0,
        lowEnergy: isAbruptBreak ? 0.04 : isIntro || isOutro ? 0.22 : 0.95,
        midEnergy: isAbruptBreak ? 0.1 : 0.5,
        highEnergy: isAbruptBreak ? 0.12 : 0.45,
        transientDensity: isAbruptBreak ? 0.2 : isIntro || isOutro ? 1.5 : 6.4,
        spectralFlux: isAbruptBreak ? 0.05 : 0.7,
      });
    }
    const secs = detectArrangementSections(frames, bpm, preRoll, '4/4', durationSec);
    verifyContinuity(secs, durationSec, preRoll, 'Abrupt 4-bar break');
    const abruptBreakSec = secs.find((s) => s.category === 'Break' && s.startBar === 29);
    assert.ok(
      abruptBreakSec,
      `Expected abrupt 4-bar break starting at Bar 29 to be isolated (got sections: ${secs.map((s) => `${s.category}@B${s.startBar}`).join(', ')})`
    );
    assert.equal(Math.round(abruptBreakSec!.lengthBars), 4, 'Abrupt break should span 4 bars');
  }

  // Case: Recording with long quiet sections (75% quiet ambient at -35 dBFS, 25% drop at -6.5 dBFS)
  {
    const bpm = 155;
    const preRoll = 0;
    const barSec = (4 * 60) / bpm;
    const durationSec = Number((48 * barSec).toFixed(3));
    const frames: ArrangementFeatureFrame[] = [];
    for (let t = 0; t < durationSec; t += 0.5) {
      const bar = Math.floor(t / barSec) + 1;
      const isDrop = bar >= 25 && bar <= 36; // only 25% of track is loud!
      frames.push({
        timeSec: Number(t.toFixed(3)),
        rmsDb: isDrop ? -6.5 : -35.0,
        lowEnergy: isDrop ? 0.94 : 0.05,
        midEnergy: isDrop ? 0.55 : 0.12,
        highEnergy: isDrop ? 0.5 : 0.1,
        transientDensity: isDrop ? 6.2 : 0.3,
        spectralFlux: isDrop ? 0.72 : 0.06,
      });
    }
    const secs = detectArrangementSections(frames, bpm, preRoll, '4/4', durationSec);
    verifyContinuity(secs, durationSec, preRoll, 'Long quiet sections (75% quiet)');
    const drops = secs.filter((s) => s.category === 'Drop');
    assert.equal(drops.length, 1, `Only the actual loud section should be classified as Drop, got ${drops.length}`);
    assert.ok(drops[0].startBar >= 24 && drops[0].startBar <= 26, `Drop should begin around Bar 25, got Bar ${drops[0].startBar}`);
    for (const s of secs) {
      if (s.category !== 'Drop') {
        assert.ok((s.lufs ?? 0) < -25, 'Quiet non-drop sections must remain quiet');
      }
    }
  }

  // Case: Uniformly quiet ambient recording (-36 dBFS throughout) must produce zero hallucinated Drops
  {
    const bpm = 155;
    const durationSec = 90.5;
    const frames: ArrangementFeatureFrame[] = [];
    for (let t = 0; t < durationSec; t += 0.5) {
      frames.push({
        timeSec: Number(t.toFixed(3)),
        rmsDb: -36.0,
        lowEnergy: 0.04,
        midEnergy: 0.1,
        highEnergy: 0.08,
        transientDensity: 0.2,
        spectralFlux: 0.04,
      });
    }
    const secs = detectArrangementSections(frames, bpm, 0, '4/4', durationSec);
    verifyContinuity(secs, durationSec, 0, 'Uniformly quiet ambient');
    assert.equal(
      secs.filter((s) => s.category === 'Drop').length,
      0,
      'Uniformly quiet recording must not hallucinate any Drop'
    );
  }
});

// ============================================================================
// TASK 4 — EXPRESS /api/health & /api/analyze-track INTEGRATION SUITE
// ============================================================================
test('Task 4: Express Gemini endpoints enforce missing-key 503, valid-key 200 + failover, invalid response/timestamp/boundary 502, rate-limit 429, server error redaction, and zero secret exposure', async () => {
  process.env.TRACKSPEC_NO_LISTEN = '1';
  const { createApp, GEMINI_MODEL, GEMINI_FALLBACK_MODEL } = await import('../../server');

  assert.equal(GEMINI_MODEL, 'gemini-4-hydrogen');
  assert.equal(GEMINI_FALLBACK_MODEL, 'gemini-3.5-flash-lite');

  const requestJson = async (
    baseUrl: string,
    pathName: string,
    method: 'GET' | 'POST',
    body?: unknown
  ) => {
    const res = await fetch(`${baseUrl}${pathName}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    return { status: res.status, headers: res.headers, text, json };
  };

  const withServer = async (
    opts: Parameters<typeof createApp>[0],
    fn: (baseUrl: string) => Promise<void>
  ) => {
    const app = await createApp({ ...opts, disableStaticMiddleware: true });
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };

  const validPayload = {
    trackTitle: 'See Me Coming',
    bpm: 160,
    preRollSeconds: 0.75,
    durationSec: 256.512,
    keyLabel: 'B Minor',
    dawEdition: 'Ableton Live 12 Lite',
    measurementSource: 'web-audio-decoded',
  };

  const validGeminiJson = JSON.stringify({
    overallSummary: 'Industrial hard techno structure with sustained intro drone and dual drops.',
    arrangementSuggestions: [
      { startSec: 0.75, endSec: 48.75, label: 'Intro', category: 'Intro', energyNote: 'Sub drone', confidence: 0.8 },
      { startSec: 48.75, endSec: 84.75, label: 'Build', category: 'Build-up', energyNote: 'Rising tension', confidence: 0.75 },
      { startSec: 84.75, endSec: 132.75, label: 'Drop 1', category: 'Drop', energyNote: 'Heavy kick/rumble', confidence: 0.85 },
    ],
    kickBehavior: '4/4 punchy industrial kick with distorted tail.',
    bassRumbleBehavior: 'Low-end sub drone in breaks shifting to rhythmic rumble in drops.',
    percussionEntries: 'Offbeat hats and metallic percussion layered in main drops.',
    vocalCues: [{ timeRange: '01:20-01:25', observation: 'Verify vocal hook directly on audio file.', confidence: 0.45 }],
    synthAtmosphere: 'Dark industrial drone and risers.',
    transitionsAndFills: '8-bar reset gaps prior to drop impacts.',
  });

  // 1) Missing API key -> /api/health false, /api/analyze-track 503
  await withServer({ apiKeyProvider: () => '' }, async (url) => {
    const h = await requestJson(url, '/api/health', 'GET');
    assert.equal(h.status, 200);
    assert.equal(h.json.geminiConfigured, false);
    assert.ok(!h.text.includes('AIza'));

    const r = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
    assert.equal(r.status, 503);
    assert.match(String(r.json.error), /GEMINI_API_KEY/i);
  });

  // 2) Valid API key + primary 503 failover to gemini-3.5-flash-lite -> 200 validated JSON
  const fakeKey = 'AIzaSyTestSecretKey9876543210ABCDEF';
  await withServer(
    {
      apiKeyProvider: () => fakeKey,
      generateContentFn: async ({ model }) => {
        if (model === GEMINI_MODEL) {
          const e = new Error('503 UNAVAILABLE high demand') as Error & { status?: number };
          e.status = 503;
          throw e;
        }
        assert.equal(model, GEMINI_FALLBACK_MODEL);
        return { text: validGeminiJson };
      },
    },
    async (url) => {
      const r = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
      assert.equal(r.status, 200);
      const interp = r.json.interpretation as Record<string, unknown>;
      assert.equal(interp.model, GEMINI_FALLBACK_MODEL);
      assert.equal(interp.provenance, 'AI-Suggested');
      assert.match(String(interp.disclaimer), /does NOT perform audio stem separation/i);
      assert.ok(!r.text.includes(fakeKey), 'API key must never appear in response');
    }
  );

  // 3) Invalid JSON, invalid timestamps (> durationSec), invalid section boundaries (overlapping) -> HTTP 502
  for (const badCase of [
    { name: 'Malformed JSON', text: '{not-valid-json' },
    {
      name: 'Invalid timestamp (> durationSec)',
      text: JSON.stringify({
        ...JSON.parse(validGeminiJson),
        arrangementSuggestions: [
          { startSec: 0, endSec: 999, label: 'Overflow', category: 'Drop', energyNote: 'Too long', confidence: 0.7 },
        ],
      }),
    },
    {
      name: 'Invalid overlapping section boundaries',
      text: JSON.stringify({
        ...JSON.parse(validGeminiJson),
        arrangementSuggestions: [
          { startSec: 0, endSec: 60, label: 'A', category: 'Intro', energyNote: 'A', confidence: 0.7 },
          { startSec: 40, endSec: 90, label: 'B', category: 'Drop', energyNote: 'Overlap', confidence: 0.7 },
        ],
      }),
    },
  ]) {
    await withServer(
      {
        apiKeyProvider: () => fakeKey,
        generateContentFn: async () => ({ text: badCase.text }),
      },
      async (url) => {
        const r = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
        assert.equal(r.status, 502, `${badCase.name} must be rejected with HTTP 502`);
        assert.match(String(r.json.error), /schema validation/i);
      }
    );
  }

  // 4) Rate limit -> HTTP 429 + Retry-After header
  await withServer(
    {
      apiKeyProvider: () => fakeKey,
      rateLimiter: new FixedWindowRateLimiter(1, 60_000),
      generateContentFn: async () => ({ text: validGeminiJson }),
    },
    async (url) => {
      const r1 = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
      assert.equal(r1.status, 200);
      const r2 = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
      assert.equal(r2.status, 429);
      assert.ok(Number(r2.headers.get('retry-after')) >= 1);
    }
  );

  // 5) Upstream server error containing secret key -> redacted, zero credential exposure
  await withServer(
    {
      apiKeyProvider: () => fakeKey,
      generateContentFn: async () => {
        throw new Error(`Upstream internal failure using key=${fakeKey}`);
      },
    },
    async (url) => {
      const r = await requestJson(url, '/api/analyze-track', 'POST', validPayload);
      assert.equal(r.status, 502);
      assert.ok(!r.text.includes(fakeKey), 'Secret key must be stripped from error response');
      assert.ok(!r.text.includes('AIza'), 'API key prefix must be stripped from error response');
    }
  );
});
