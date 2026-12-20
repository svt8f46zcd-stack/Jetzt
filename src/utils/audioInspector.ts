import type {
  AudioFileInfo,
  KeyEstimate,
  StemAnalysisEntry,
  TempoAnalysisResult,
} from '../types/analysis';
import {
  analyzeFullLengthRhythmAndFeatures,
  analyzePcmBuffer,
  measureItuBs1770Loudness,
  measurePeaksAndRms,
} from './dspCore';

import { buildCdjWaveform, snapGridToTransient, type CdjWaveformData } from './cdjWaveform';

export interface DecodedAudioInspection {
  audioInfo: AudioFileInfo;
  estimatedBpm: number | null;
  tempoAnalysis: TempoAnalysisResult;
  keyEstimate: KeyEstimate;
  waveform?: CdjWaveformData;
  gridSnapShiftMs?: number;
}

export async function inspectUploadedAudioFile(
  file: File,
  options?: { buildWaveform?: boolean; waveformBins?: number | 'auto-hires'; snapGrid?: boolean }
): Promise<DecodedAudioInspection> {
  const arrayBuffer = await file.arrayBuffer();
  const objectUrl = URL.createObjectURL(file);

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;

  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    const sr = decoded.sampleRate;
    const channels = decoded.numberOfChannels;
    const chL = decoded.getChannelData(0);
    const chR = channels > 1 ? decoded.getChannelData(1) : undefined;

    const result = analyzePcmBuffer({
      fileName: file.name,
      fileSizeBytes: file.size,
      mimeType: file.type || 'audio/unknown',
      sourceUrl: objectUrl,
      sampleRate: sr,
      channels,
      chL,
      chR,
    });

    let tempoAnalysis = result.tempoAnalysis;
    let gridSnapShiftMs = 0;
    if (options?.snapGrid && tempoAnalysis.primaryBpm > 0 && tempoAnalysis.confidence >= 0.2) {
      const snapped = snapGridToTransient(
        chL,
        chR,
        sr,
        tempoAnalysis.primaryBpm,
        tempoAnalysis.downbeatOffsetSec,
        0.06
      );
      gridSnapShiftMs = snapped.shiftMs;
      if (Math.abs(snapped.shiftMs) >= 2) {
        tempoAnalysis = {
          ...tempoAnalysis,
          downbeatOffsetSec: snapped.snappedOffsetSec,
        };
      }
    }

    const targetBins =
      options?.waveformBins === 'auto-hires'
        ? Math.max(720, Math.min(32768, Math.round(decoded.duration * 100)))
        : options?.waveformBins ?? 720;

    const waveform = options?.buildWaveform
      ? buildCdjWaveform(chL, chR, sr, targetBins)
      : undefined;

    return {
      audioInfo: { ...result.audioInfo, tempoAnalysis },
      estimatedBpm:
        tempoAnalysis.confidence >= 0.2 ? tempoAnalysis.primaryBpm : null,
      tempoAnalysis,
      keyEstimate: result.keyEstimate,
      waveform,
      gridSnapShiftMs,
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function inspectUploadedStemFile(
  file: File,
  role: StemAnalysisEntry['role'],
  customLabel?: string
): Promise<StemAnalysisEntry> {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;

  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const sr = decoded.sampleRate;
    const channels = decoded.numberOfChannels;
    const chL = decoded.getChannelData(0);
    const rawR = channels > 1 ? decoded.getChannelData(1) : undefined;
    const isStereo = Boolean(rawR) && rawR!.length === chL.length;
    const chR = isStereo ? rawR! : chL;

    const peaks = measurePeaksAndRms(chL, chR, isStereo);
    const loudness = measureItuBs1770Loudness(chL, chR, sr, isStereo);
    const rhythm = analyzeFullLengthRhythmAndFeatures(chL, chR, sr, isStereo);

    return {
      id: `stem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label: customLabel?.trim() || `${role.toUpperCase()} Stem`,
      role,
      fileName: file.name,
      durationSec: Number(decoded.duration.toFixed(3)),
      sampleRate: sr,
      channels,
      rmsDbfs: peaks.rmsDbfs,
      samplePeakDbfs: peaks.samplePeakDbfs,
      truePeakDbtp: peaks.truePeakDbtp,
      integratedLufs: loudness.integratedLufs,
      stereoCorrelation: peaks.stereoCorrelation,
      onsetCount: rhythm.detectedOnsets.length,
      provenance: 'Measured DSP',
    };
  } finally {
    await ctx.close();
  }
}

export async function inspectAudioUrl(
  url: string,
  fileName: string,
  mimeType = 'audio/mpeg'
): Promise<DecodedAudioInspection> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not fetch audio (${response.status})`);
  }
  const arrayBuffer = await response.arrayBuffer();

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;

  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const sr = decoded.sampleRate;
    const channels = decoded.numberOfChannels;
    const chL = decoded.getChannelData(0);
    const chR = channels > 1 ? decoded.getChannelData(1) : undefined;

    const result = analyzePcmBuffer({
      fileName,
      fileSizeBytes: arrayBuffer.byteLength,
      mimeType,
      sourceUrl: url,
      sampleRate: sr,
      channels,
      chL,
      chR,
    });

    return {
      audioInfo: result.audioInfo,
      estimatedBpm:
        result.tempoAnalysis.confidence >= 0.2 ? result.tempoAnalysis.primaryBpm : null,
      tempoAnalysis: result.tempoAnalysis,
      keyEstimate: result.keyEstimate,
    };
  } finally {
    await ctx.close();
  }
}

