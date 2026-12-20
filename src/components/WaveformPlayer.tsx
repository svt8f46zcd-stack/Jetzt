import React, { useEffect, useRef, useState } from 'react';
import { Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react';
import type { AudioFileInfo, TimelineSection } from '../types/analysis';
import { formatFileSize, formatTimecode } from '../utils/reconstruction';

interface WaveformPlayerProps {
  audioInfo: AudioFileInfo;
  timeline: TimelineSection[];
  seekTargetSec: number | null;
  onSeekHandled?: () => void;
}

export const WaveformPlayer: React.FC<WaveformPlayerProps> = ({
  audioInfo,
  timeline,
  seekTargetSec,
  onSeekHandled,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);

  const duration = Math.max(0.1, audioInfo.durationSec);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setAudioError(null);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
  }, [audioInfo.sourceUrl, audioInfo.fileName]);

  useEffect(() => {
    if (seekTargetSec === null || !Number.isFinite(seekTargetSec)) return;
    const clamped = Math.max(0, Math.min(duration, seekTargetSec));
    setCurrentTime(clamped);
    if (audioRef.current && audioInfo.sourceUrl) {
      audioRef.current.currentTime = clamped;
    }
    onSeekHandled?.();
  }, [seekTargetSec, duration, audioInfo.sourceUrl, onSeekHandled]);

  // Render crisp canvas waveform with section dividers and playhead
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 800;
    const height = canvas.clientHeight || 88;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.scale(dpr, dpr);

    ctx.clearRect(0, 0, width, height);

    // Background grid
    ctx.fillStyle = '#141518';
    ctx.fillRect(0, 0, width, height);

    // Center axis hairline
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    // Section markers
    for (const sec of timeline) {
      if (sec.startSec <= 0) continue;
      const x = (sec.startSec / duration) * width;
      ctx.strokeStyle =
        sec.category === 'Drop'
          ? 'rgba(245, 158, 11, 0.35)'
          : 'rgba(156, 163, 178, 0.16)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }

    // Waveform bars
    const peaks = audioInfo.waveformPeaks.length > 0 ? audioInfo.waveformPeaks : [0.2];
    const barGap = 1;
    const barWidth = Math.max(1.5, width / peaks.length - barGap);
    const playProgress = currentTime / duration;

    for (let i = 0; i < peaks.length; i++) {
      const x = (i / peaks.length) * width;
      const amp = Math.max(0.04, Math.min(1, peaks[i]));
      const barH = amp * (height - 16);
      const y = (height - barH) / 2;
      const ratio = i / peaks.length;
      ctx.fillStyle = ratio <= playProgress ? '#F59E0B' : '#4B5262';
      ctx.fillRect(x, y, barWidth, barH);
    }

    // Playhead cursor
    const playX = Math.max(0, Math.min(width - 1, playProgress * width));
    ctx.fillStyle = '#FBBF24';
    ctx.fillRect(playX, 0, 2, height);
  }, [audioInfo.waveformPeaks, timeline, currentTime, duration]);

  const togglePlay = async () => {
    if (!audioRef.current || !audioInfo.sourceUrl) return;
    setAudioError(null);
    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      try {
        await audioRef.current.play();
        setIsPlaying(true);
      } catch {
        setAudioError('Playback could not start in this browser context.');
        setIsPlaying(false);
      }
    }
  };

  const toggleMute = () => {
    if (!audioRef.current) return;
    const next = !isMuted;
    audioRef.current.muted = next;
    setIsMuted(next);
  };

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(duration, sec));
    setCurrentTime(clamped);
    if (audioRef.current && audioInfo.sourceUrl) {
      audioRef.current.currentTime = clamped;
    }
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(ratio * duration);
  };

  const jumpSection = (dir: -1 | 1) => {
    if (timeline.length === 0) return;
    if (dir === 1) {
      const next = timeline.find((s) => s.startSec > currentTime + 0.4);
      seekTo(next ? next.startSec : 0);
    } else {
      const prevs = timeline.filter((s) => s.startSec < currentTime - 0.8);
      seekTo(prevs.length > 0 ? prevs[prevs.length - 1].startSec : 0);
    }
  };

  const activeSection =
    timeline.find((s) => currentTime >= s.startSec && currentTime < s.endSec) ??
    timeline[0];

  return (
    <div className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-4">
      {audioInfo.sourceUrl && (
        <audio
          ref={audioRef}
          src={audioInfo.sourceUrl}
          preload="metadata"
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onEnded={() => setIsPlaying(false)}
          onError={() => setAudioError('Audio stream unavailable for playback.')}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-[#F3F4F6] truncate">
            <span className="truncate">{audioInfo.fileName}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#9CA3B2] font-mono tabular-nums">
            <span>{audioInfo.sampleRate.toLocaleString()} Hz</span>
            <span aria-hidden="true">·</span>
            <span>{audioInfo.channels === 2 ? 'Stereo' : `${audioInfo.channels} ch`}</span>
            {audioInfo.bitrateKbps ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{audioInfo.bitrateKbps} kbps</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span>{formatFileSize(audioInfo.fileSizeBytes)}</span>
            {activeSection ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-amber-400 font-sans">{activeSection.name}</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => jumpSection(-1)}
            aria-label="Previous section"
            className="h-9 w-9 inline-flex items-center justify-center rounded-md border border-[#2B2F38] bg-[#22252C] text-[#D1D5DB] hover:bg-[#2A2E37] hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-amber-500"
          >
            <SkipBack className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={togglePlay}
            disabled={!audioInfo.sourceUrl}
            aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
            className="h-9 px-3.5 inline-flex items-center gap-2 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <button
            type="button"
            onClick={() => jumpSection(1)}
            aria-label="Next section"
            className="h-9 w-9 inline-flex items-center justify-center rounded-md border border-[#2B2F38] bg-[#22252C] text-[#D1D5DB] hover:bg-[#2A2E37] hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-amber-500"
          >
            <SkipForward className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={toggleMute}
            disabled={!audioInfo.sourceUrl}
            aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            className="h-9 w-9 inline-flex items-center justify-center rounded-md border border-[#2B2F38] bg-[#22252C] text-[#D1D5DB] hover:bg-[#2A2E37] hover:text-white disabled:opacity-40 transition-colors focus-visible:outline-2 focus-visible:outline-amber-500"
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>

          <div className="ml-2 font-mono text-xs tabular-nums text-[#E5E7EB] whitespace-nowrap">
            {formatTimecode(currentTime)}{' '}
            <span className="text-[#6B7280]">/ {formatTimecode(duration)}</span>
          </div>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        data-testid="waveform-canvas"
        onClick={handleCanvasClick}
        aria-label="Interactive audio waveform timeline"
        className="w-full h-[84px] rounded border border-[#262932] cursor-pointer block"
      />

      {audioError && (
        <p role="alert" className="mt-2 text-xs text-rose-400">
          {audioError}
        </p>
      )}
    </div>
  );
};
