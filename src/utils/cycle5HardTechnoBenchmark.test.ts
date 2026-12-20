import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SeparatedStemId } from './audioSeparator';
import { buildHardTechnoBenchmarkScenarios } from './hardTechnoFixtures';
import { runSeparationAdapter } from './separationAdapter';
import {
  computeLeakageMatrix6x6FromReferences,
  computeLeakageProxyMatrix6x6,
  computeReconstructionMetrics,
  computeStereoCorrelation,
  evaluateStemIsolation,
} from './separationMetrics';
import { TARGET_STEM_IDS, type StereoAudioBufferData } from './separationTypes';

function toStemMap(
  stems: Array<{ id: SeparatedStemId; left: Float32Array; right: Float32Array }>,
  sampleRate: number
): Record<SeparatedStemId, StereoAudioBufferData> {
  const out = {} as Record<SeparatedStemId, StereoAudioBufferData>;
  for (const s of stems) {
    out[s.id] = { left: s.left, right: s.right, sampleRate };
  }
  return out;
}

/**
 * Hard quality gates for Industrial Hard Techno (145–160 BPM) separation.
 * Tests FAIL immediately if any engine regresses below these verifiable floors.
 */
const QUALITY_GATES: Record<
  'legacy-dsp' | 'dsp-refined',
  Record<string, Partial<Record<SeparatedStemId, { minSiSdrDb: number; minSirDb: number }>>>
> = {
  'legacy-dsp': {
    'HT-1': {
      kick: { minSiSdrDb: 5.5, minSirDb: 13.0 },
      bass: { minSiSdrDb: 3.0, minSirDb: 6.5 },
    },
    'HT-2': {
      kick: { minSiSdrDb: 6.0, minSirDb: 16.0 },
      // HT-2 GT is 92.5% distorted kick vs 7.4% rolling bass (-11 dB SIR starting point);
      // gate catches regressions below Legacy's real baseline (-6.0 / -3.6 dB).
      bass: { minSiSdrDb: -7.0, minSirDb: -5.0 },
    },
    'HT-3': {
      bass: { minSiSdrDb: 12.0, minSirDb: 20.0 },
    },
    'HT-4': {
      drums: { minSiSdrDb: 18.0, minSirDb: 35.0 },
      synths: { minSiSdrDb: 4.0, minSirDb: 40.0 },
    },
    'HT-6': {
      kick: { minSiSdrDb: 4.5, minSirDb: 12.0 },
      bass: { minSiSdrDb: 2.0, minSirDb: 5.0 },
    },
  },
  'dsp-refined': {
    'HT-1': {
      kick: { minSiSdrDb: 5.0, minSirDb: 16.0 },
      bass: { minSiSdrDb: 6.0, minSirDb: 12.0 },
    },
    'HT-2': {
      kick: { minSiSdrDb: 6.5, minSirDb: 15.0 },
      // Locks in Refined DSP's verified +5.5 dB SI-SDR / +12.5 dB SIR gain over Legacy on HT-2.bass
      bass: { minSiSdrDb: -1.5, minSirDb: 6.0 },
    },
    'HT-3': {
      bass: { minSiSdrDb: 11.5, minSirDb: 15.0 },
    },
    'HT-4': {
      drums: { minSiSdrDb: 18.0, minSirDb: 35.0 },
      synths: { minSiSdrDb: 6.0, minSirDb: 40.0 },
    },
    'HT-6': {
      kick: { minSiSdrDb: 4.5, minSirDb: 15.0 },
      bass: { minSiSdrDb: 4.0, minSirDb: 8.5 },
    },
  },
};

test('Cycle 5 Hard Techno Benchmark (145–160 BPM): Legacy DSP vs Refined DSP with strict quality gates', () => {
  const sr = 48000;
  const scenarios = buildHardTechnoBenchmarkScenarios(4, sr);

  console.log('\n=== CYCLE 5 INDUSTRIAL HARD TECHNO BENCHMARK (PROCEDURAL GROUND TRUTH — NOT REAL RECORDINGS) ===');

  const gateFailures: string[] = [];

  for (const sc of scenarios) {
    for (const id of sc.active) {
      const ref = sc.refs[id];
      let sumL = 0;
      let sumR = 0;
      for (let i = 0; i < ref.left.length; i++) {
        assert.ok(Number.isFinite(ref.left[i]) && Number.isFinite(ref.right[i]), `${sc.id}.${id} non-finite fixture sample`);
        sumL += ref.left[i];
        sumR += ref.right[i];
      }
      const meanL = Math.abs(sumL / ref.left.length);
      const meanR = Math.abs(sumR / ref.right.length);
      assert.ok(meanL < 0.02 && meanR < 0.02, `${sc.id}.${id} excessive fixture DC offset (${meanL.toFixed(4)}, ${meanR.toFixed(4)})`);
    }
    const leg = runSeparationAdapter(sc.mix.left.slice(), sc.mix.right.slice(), sr, {
      mode: 'legacy-dsp',
      preset: 'hard-techno',
    });
    const ref = runSeparationAdapter(sc.mix.left.slice(), sc.mix.right.slice(), sr, {
      mode: 'dsp-refined',
      preset: 'hard-techno',
    });

    const legMap = toStemMap(leg.stems, sr);
    const refMap = toStemMap(ref.stems, sr);
    const legRecon = computeReconstructionMetrics(sc.mix, TARGET_STEM_IDS.map((id) => legMap[id]));
    const refRecon = computeReconstructionMetrics(
      sc.mix,
      TARGET_STEM_IDS.map((id) => refMap[id]),
      { left: ref.residual.left, right: ref.residual.right, sampleRate: sr }
    );
    const legMat = computeLeakageMatrix6x6FromReferences(legMap, sc.refs);
    const refMat = computeLeakageMatrix6x6FromReferences(refMap, sc.refs);

    assert.ok(legRecon.residualWithoutRDb < -80, `${sc.id} Legacy exact reconstruction failed`);
    assert.ok(
      refRecon.residualWithRDb !== null && refRecon.residualWithRDb < -100,
      `${sc.id} Refined (+R) lossless reconstruction failed`
    );
    assert.equal(legMat.mode, 'reference-based');
    assert.equal(refMat.mode, 'reference-based');

    console.log(
      `\n[${sc.id}] ${sc.name}\n` +
        `  LEG: ReconNoR=${legRecon.residualWithoutRDb}dB Time=${leg.metrics.processingTimeMs}ms EstBuf=${((leg.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1)}MB\n` +
        `  REF: ReconNoR=${refRecon.residualWithoutRDb}dB Recon+R=${refRecon.residualWithRDb}dB Res=${ref.residual.energyShareVsOriginalPct}% (low=${ref.diagnostics?.lowUnassignedEnergyPct}% midHi=${ref.diagnostics?.midHighAmbiguousEnergyPct}%) Time=${ref.metrics.processingTimeMs}ms EstBuf=${((ref.diagnostics?.estimatedPeakWorkingBytes ?? 0) / (1024 * 1024)).toFixed(1)}MB`
    );

    for (const id of sc.active) {
      const interferers = sc.active.filter((k) => k !== id).map((k) => sc.refs[k]);
      const le = evaluateStemIsolation(id, sc.refs[id], legMap[id], interferers);
      const re = evaluateStemIsolation(id, sc.refs[id], refMap[id], interferers);
      assert.equal(le.valid, true, `${sc.id} Legacy ${id} invalid evaluation`);
      assert.equal(re.valid, true, `${sc.id} Refined ${id} invalid evaluation`);

      console.log(
        `  ${id.padEnd(8)} LEG SI-SDR=${le.siSdrDb} SIR=${le.sirDb} Leak=${le.leakageRatioDb} CorrE=${le.stereoCorrelationError} Tr=${le.transientPreservation.valid ? `${le.transientPreservation.medianAttackDeltaDb}d/${le.transientPreservation.matchedOnsetFraction}/${le.transientPreservation.medianTimingDriftMs}ms` : 'n/a'} | ` +
          `REF SI-SDR=${re.siSdrDb} SIR=${re.sirDb} Leak=${re.leakageRatioDb} CorrE=${re.stereoCorrelationError} Tr=${re.transientPreservation.valid ? `${re.transientPreservation.medianAttackDeltaDb}d/${re.transientPreservation.matchedOnsetFraction}/${re.transientPreservation.medianTimingDriftMs}ms` : 'n/a'}`
      );

      const legGate = QUALITY_GATES['legacy-dsp'][sc.id]?.[id];
      if (legGate) {
        if ((le.siSdrDb ?? -999) < legGate.minSiSdrDb) {
          gateFailures.push(`LEGACY ${sc.id}.${id} SI-SDR=${le.siSdrDb}dB < min ${legGate.minSiSdrDb}dB`);
        }
        if ((le.sirDb ?? -999) < legGate.minSirDb) {
          gateFailures.push(`LEGACY ${sc.id}.${id} SIR=${le.sirDb}dB < min ${legGate.minSirDb}dB`);
        }
      }
      const refGate = QUALITY_GATES['dsp-refined'][sc.id]?.[id];
      if (refGate) {
        if ((re.siSdrDb ?? -999) < refGate.minSiSdrDb) {
          gateFailures.push(`REFINED ${sc.id}.${id} SI-SDR=${re.siSdrDb}dB < min ${refGate.minSiSdrDb}dB`);
        }
        if ((re.sirDb ?? -999) < refGate.minSirDb) {
          gateFailures.push(`REFINED ${sc.id}.${id} SIR=${re.sirDb}dB < min ${refGate.minSirDb}dB`);
        }
      }
    }
  }

  // Real MP3 drop (PROXY ONLY — NO GROUND TRUTH)
  const mp3Path = path.resolve(process.cwd(), 'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3');
  if (fs.existsSync(mp3Path)) {
    const rawPcm = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-ss', '90', '-t', '30', '-i', mp3Path, '-f', 'f32le', '-ac', '2', '-ar', '48000', 'pipe:1'],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    const floats = new Float32Array(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength / 4);
    const frames = Math.floor(floats.length / 2);
    const L = new Float32Array(frames);
    const R = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      L[i] = floats[i * 2];
      R[i] = floats[i * 2 + 1];
    }
    const orig = { left: L, right: R, sampleRate: 48000 };
    const leg = runSeparationAdapter(L.slice(), R.slice(), 48000, { mode: 'legacy-dsp', preset: 'hard-techno' });
    const ref = runSeparationAdapter(L.slice(), R.slice(), 48000, { mode: 'dsp-refined', preset: 'hard-techno' });
    const legProxy = computeLeakageProxyMatrix6x6(toStemMap(leg.stems, 48000));
    const refProxy = computeLeakageProxyMatrix6x6(toStemMap(ref.stems, 48000));
    assert.equal(legProxy.mode, 'proxy-envelope');
    assert.equal(refProxy.mode, 'proxy-envelope');
    console.log(
      `\n[HT-REAL — See_Me_Coming_cec6bc1e.mp3 30s Drop | PROXY ONLY — NO GROUND TRUTH]\n` +
        `  OrigCorr=${computeStereoCorrelation(orig)} | ` +
        `LEG ReconNoR=${leg.metrics.reconstructionResidualDb}dB Time=${leg.metrics.processingTimeMs}ms | ` +
        `REF ReconNoR=${ref.reconstruction.residualWithoutRDb}dB Recon+R=${ref.reconstruction.residualWithRDb}dB Res=${ref.residual.energyShareVsOriginalPct}% (low=${ref.diagnostics?.lowUnassignedEnergyPct}% midHi=${ref.diagnostics?.midHighAmbiguousEnergyPct}%) Time=${ref.metrics.processingTimeMs}ms`
    );
  }

  assert.equal(
    gateFailures.length,
    0,
    `Hard Techno separation quality gates failed:\n  - ${gateFailures.join('\n  - ')}`
  );
});
