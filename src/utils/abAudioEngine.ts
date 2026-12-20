import type { MidiDrumMap } from '../types/analysis';
import type { MidiProjectAnalysis, MidiTrackAnalysis } from './midiExporter';

export type AbPlaybackMode = 'original' | 'midi' | 'mix';

export interface LayerMixerState {
  muted: boolean;
  solo: boolean;
  gain: number; // 0..1
}

interface ScheduledNote {
  trackId: string;
  trackName: string;
  group: MidiTrackAnalysis['group'];
  channel: number;
  startSec: number;
  durationSec: number;
  pitch: number;
  velocity: number;
}

function midiPitchToFreq(pitch: number): number {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

/**
 * Synchronized Web Audio A/B Playback Engine
 *
 * Plays the original reference audio (decoded into an AudioBuffer) sample-accurately
 * alongside real-time synthesized MIDI reconstruction layers with independent
 * Solo, Mute, and per-layer GainNodes.
 */
export class AbAudioEngine {
  private ctx: AudioContext | null = null;
  private originalBuffer: AudioBuffer | null = null;
  private loadedUrl: string | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private masterGain: GainNode | null = null;
  private originalGain: GainNode | null = null;
  private midiMasterGain: GainNode | null = null;
  private trackGains = new Map<string, GainNode>();
  private originalSource: AudioBufferSourceNode | null = null;

  private mode: AbPlaybackMode = 'mix';
  private origLevel = 0.72;
  private midiLevel = 0.82;
  private layerStates: Record<string, LayerMixerState> = {};

  private scheduledNotes: ScheduledNote[] = [];
  private drumMap: MidiDrumMap = {
    kickMain: 36,
    kickAlt: 37,
    snare: 38,
    clap: 39,
    closedHat: 42,
    openHat: 46,
  };
  private durationSec = 0;

  private playing = false;
  private startCtxTime = 0;
  private offsetSec = 0;
  private nextNoteIdx = 0;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private rafId: number | null = null;
  private onTimeUpdate: ((sec: number, playing: boolean) => void) | null = null;

  public setTimeUpdateCallback(cb: (sec: number, playing: boolean) => void) {
    this.onTimeUpdate = cb;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.9;
      this.masterGain.connect(this.ctx.destination);

      this.originalGain = this.ctx.createGain();
      this.originalGain.connect(this.masterGain);

      this.midiMasterGain = this.ctx.createGain();
      this.midiMasterGain.connect(this.masterGain);

      // Build reusable 1.0s white noise buffer for hats/claps/snares
      const len = this.ctx.sampleRate;
      const nb = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = nb.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = nb;
      this.applyGains();
    }
    return this.ctx;
  }

  public async loadOriginalAudio(url: string | null): Promise<{ loaded: boolean; error?: string }> {
    if (!url) {
      this.originalBuffer = null;
      this.loadedUrl = null;
      return { loaded: false };
    }
    if (this.loadedUrl === url && this.originalBuffer) {
      return { loaded: true };
    }
    try {
      const ctx = this.ensureContext();
      const resp = await fetch(url);
      if (!resp.ok) {
        return { loaded: false, error: `HTTP ${resp.status} loading reference audio` };
      }
      const arr = await resp.arrayBuffer();
      this.originalBuffer = await ctx.decodeAudioData(arr.slice(0));
      this.loadedUrl = url;
      return { loaded: true };
    } catch (err) {
      this.originalBuffer = null;
      this.loadedUrl = null;
      return {
        loaded: false,
        error: err instanceof Error ? err.message : 'Failed to decode reference audio',
      };
    }
  }

  public setMidiProject(midi: MidiProjectAnalysis, drumMap: MidiDrumMap) {
    this.drumMap = drumMap;
    this.durationSec = Math.max(midi.audioDurationSec, midi.totalMidiDurationSec, 1);
    const safeBpm = Number.isFinite(midi.bpm) && midi.bpm > 0 ? Math.max(20, midi.bpm) : 120;
    const secPerBeat = 60 / safeBpm;

    const flat: ScheduledNote[] = [];
    for (const track of midi.tracks) {
      for (const n of track.notes) {
        const startSec = n.midiBeat * secPerBeat;
        const durationSec = Math.max(0.03, n.durationBeats * secPerBeat);
        flat.push({
          trackId: track.id,
          trackName: track.name,
          group: track.group,
          channel: track.channel,
          startSec,
          durationSec,
          pitch: n.pitch,
          velocity: n.velocity,
        });
      }
    }
    flat.sort((a, b) => a.startSec - b.startSec);
    this.scheduledNotes = flat;

    if (this.ctx && this.midiMasterGain) {
      for (const track of midi.tracks) {
        if (!this.trackGains.has(track.id)) {
          const g = this.ctx.createGain();
          g.connect(this.midiMasterGain);
          this.trackGains.set(track.id, g);
        }
      }
      this.applyGains();
    }

    if (this.playing) {
      const current = this.getCurrentTime();
      this.nextNoteIdx = this.findNoteIndexAt(current);
    }
  }

  public setMode(mode: AbPlaybackMode) {
    this.mode = mode;
    this.applyGains();
  }

  public setMasterBalances(originalGain: number, midiGain: number) {
    this.origLevel = Math.max(0, Math.min(1, originalGain));
    this.midiLevel = Math.max(0, Math.min(1, midiGain));
    this.applyGains();
  }

  public setLayerStates(states: Record<string, LayerMixerState>) {
    this.layerStates = states;
    this.applyGains();
  }

  private applyGains() {
    if (!this.ctx || !this.originalGain || !this.midiMasterGain) return;
    const now = this.ctx.currentTime;

    const targetOrig = this.mode === 'midi' ? 0 : this.origLevel;
    const targetMidi = this.mode === 'original' ? 0 : this.midiLevel;
    this.originalGain.gain.setTargetAtTime(targetOrig, now, 0.015);
    this.midiMasterGain.gain.setTargetAtTime(targetMidi, now, 0.015);

    const anySolo = Object.values(this.layerStates).some((s) => s.solo);
    for (const [trackId, gainNode] of this.trackGains.entries()) {
      const st = this.layerStates[trackId] ?? { muted: false, solo: false, gain: 0.85 };
      const audible = !st.muted && (!anySolo || st.solo);
      const val = audible ? Math.max(0, Math.min(1.2, st.gain)) : 0;
      gainNode.gain.setTargetAtTime(val, now, 0.012);
    }
  }

  private getOrCreateTrackGain(trackId: string): GainNode {
    const ctx = this.ensureContext();
    let node = this.trackGains.get(trackId);
    if (!node && this.midiMasterGain) {
      node = ctx.createGain();
      node.connect(this.midiMasterGain);
      this.trackGains.set(trackId, node);
      this.applyGains();
    }
    return node!;
  }

  private findNoteIndexAt(sec: number): number {
    let lo = 0;
    let hi = this.scheduledNotes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.scheduledNotes[mid].startSec < sec - 0.005) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  public getCurrentTime(): number {
    if (!this.playing || !this.ctx) return this.offsetSec;
    return Math.min(this.durationSec, this.offsetSec + (this.ctx.currentTime - this.startCtxTime));
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public async play(fromSec?: number): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    if (typeof fromSec === 'number' && Number.isFinite(fromSec)) {
      const maxStart = Math.max(0, this.durationSec - 0.05);
      this.offsetSec = Math.max(0, Math.min(maxStart, fromSec));
    }

    this.stopSourcesOnly();
    this.playing = true;
    this.startCtxTime = ctx.currentTime;
    this.nextNoteIdx = this.findNoteIndexAt(this.offsetSec);
    this.applyGains();

    if (this.originalBuffer && this.originalGain && this.offsetSec < this.originalBuffer.duration) {
      const src = ctx.createBufferSource();
      src.buffer = this.originalBuffer;
      src.connect(this.originalGain);
      src.start(this.startCtxTime, this.offsetSec);
      this.originalSource = src;
    }

    const scheduleAheadSec = 0.14;
    this.schedulerTimer = setInterval(() => {
      if (!this.playing || !this.ctx) return;
      const elapsed = this.offsetSec + (this.ctx.currentTime - this.startCtxTime);
      const horizon = elapsed + scheduleAheadSec;

      while (
        this.nextNoteIdx < this.scheduledNotes.length &&
        this.scheduledNotes[this.nextNoteIdx].startSec <= horizon
      ) {
        const note = this.scheduledNotes[this.nextNoteIdx];
        const when = this.startCtxTime + (note.startSec - this.offsetSec);
        if (when >= this.ctx.currentTime - 0.02) {
          this.triggerSynthVoice(note, Math.max(this.ctx.currentTime, when));
        }
        this.nextNoteIdx++;
      }

      if (elapsed >= this.durationSec) {
        this.stop();
      }
    }, 25);

    const tickUi = () => {
      if (!this.playing) return;
      this.onTimeUpdate?.(this.getCurrentTime(), true);
      this.rafId = requestAnimationFrame(tickUi);
    };
    this.rafId = requestAnimationFrame(tickUi);
  }

  public pause() {
    if (!this.playing) return;
    this.offsetSec = this.getCurrentTime();
    this.stopSourcesOnly();
    this.playing = false;
    this.onTimeUpdate?.(this.offsetSec, false);
  }

  public stop() {
    this.stopSourcesOnly();
    this.playing = false;
    this.offsetSec = 0;
    this.nextNoteIdx = 0;
    this.onTimeUpdate?.(0, false);
  }

  public async seek(sec: number): Promise<void> {
    const clamped = Math.max(0, Math.min(this.durationSec, sec));
    if (this.playing) {
      await this.play(clamped);
    } else {
      this.offsetSec = clamped;
      this.nextNoteIdx = this.findNoteIndexAt(clamped);
      this.onTimeUpdate?.(clamped, false);
    }
  }

  private stopSourcesOnly() {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.originalSource) {
      try {
        this.originalSource.stop();
      } catch {
        // already stopped
      }
      this.originalSource.disconnect();
      this.originalSource = null;
    }
  }

  private triggerSynthVoice(note: ScheduledNote, when: number) {
    if (!this.ctx) return;
    const dest = this.getOrCreateTrackGain(note.trackId);
    const vel = Math.max(0.08, Math.min(1, note.velocity / 127));
    const lowerName = note.trackName.toLowerCase();

    // 1. Kick Voice
    if (
      lowerName.includes('kick') ||
      (note.channel === 9 && (note.pitch === this.drumMap.kickMain || note.pitch === this.drumMap.kickAlt))
    ) {
      const isAlt = note.pitch === this.drumMap.kickAlt;
      const decay = isAlt ? 0.14 : Math.min(0.28, Math.max(0.16, note.durationSec * 0.9));
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(isAlt ? 155 : 138, when);
      osc.frequency.exponentialRampToValueAtTime(48, when + 0.055);
      osc.frequency.exponentialRampToValueAtTime(38, when + decay);

      gain.gain.setValueAtTime(0.001, when);
      gain.gain.linearRampToValueAtTime(0.65 * vel, when + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.001, when + decay);

      osc.connect(gain);
      gain.connect(dest);
      osc.start(when);
      osc.stop(when + decay + 0.02);

      // Short transient click ("tok")
      if (this.noiseBuffer) {
        const click = this.ctx.createBufferSource();
        click.buffer = this.noiseBuffer;
        const bp = this.ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = isAlt ? 2400 : 1850;
        bp.Q.value = 2.0;
        const cg = this.ctx.createGain();
        cg.gain.setValueAtTime(0.22 * vel, when);
        cg.gain.exponentialRampToValueAtTime(0.001, when + 0.018);
        click.connect(bp);
        bp.connect(cg);
        cg.connect(dest);
        click.start(when);
        click.stop(when + 0.025);
      }
      return;
    }

    // 2. Percussion / Drum Rack Voice (channel 9 or DRUMS group)
    if (note.channel === 9 || note.group === 'DRUMS') {
      this.triggerDrumHit(note.pitch, vel, when, dest);
      return;
    }

    // 3. Sub / Bass Voice
    if (lowerName.includes('sub') || lowerName.includes('bass') || note.group === 'LOW END') {
      const freq = midiPitchToFreq(note.pitch);
      const dur = Math.min(8, Math.max(0.08, note.durationSec));
      const oscSub = this.ctx.createOscillator();
      const oscHarm = this.ctx.createOscillator();
      const filter = this.ctx.createBiquadFilter();
      const gain = this.ctx.createGain();

      oscSub.type = 'sine';
      oscSub.frequency.setValueAtTime(freq, when);
      oscHarm.type = 'sawtooth';
      oscHarm.frequency.setValueAtTime(freq, when);

      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(Math.min(260, freq * 3.2), when);
      filter.Q.value = 1.4;

      const harmGain = this.ctx.createGain();
      harmGain.gain.value = 0.25;

      gain.gain.setValueAtTime(0.001, when);
      gain.gain.linearRampToValueAtTime(0.38 * vel, when + 0.015);
      gain.gain.setValueAtTime(0.32 * vel, Math.max(when + 0.02, when + dur - 0.04));
      gain.gain.exponentialRampToValueAtTime(0.001, when + dur + 0.02);

      oscSub.connect(filter);
      oscHarm.connect(harmGain);
      harmGain.connect(filter);
      filter.connect(gain);
      gain.connect(dest);

      oscSub.start(when);
      oscHarm.start(when);
      oscSub.stop(when + dur + 0.04);
      oscHarm.stop(when + dur + 0.04);
      return;
    }

    // 4. Synth / Pad / Screech / Vocal Guide Voice
    const freq = midiPitchToFreq(note.pitch);
    const dur = Math.min(8, Math.max(0.07, note.durationSec));
    const isPad = lowerName.includes('pad') || dur >= 1.2;
    const isScreech = lowerName.includes('screech') || lowerName.includes('acid');

    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();

    osc1.type = 'sawtooth';
    osc2.type = isScreech ? 'square' : 'sawtooth';
    osc1.frequency.setValueAtTime(freq, when);
    osc2.frequency.setValueAtTime(freq * (isScreech ? 1.006 : 1.004), when);

    filter.type = isScreech ? 'bandpass' : 'lowpass';
    filter.frequency.setValueAtTime(isScreech ? 1600 : isPad ? 900 : 1400, when);
    if (isScreech) {
      filter.frequency.exponentialRampToValueAtTime(520, when + Math.min(0.28, dur));
      filter.Q.value = 4.5;
    } else {
      filter.Q.value = 1.6;
    }

    const attack = isPad ? Math.min(0.18, dur * 0.25) : 0.008;
    const peakGain = (isPad ? 0.14 : 0.19) * vel;
    gain.gain.setValueAtTime(0.001, when);
    gain.gain.linearRampToValueAtTime(peakGain, when + attack);
    gain.gain.exponentialRampToValueAtTime(0.001, when + dur + 0.03);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    osc1.start(when);
    osc2.start(when);
    osc1.stop(when + dur + 0.05);
    osc2.stop(when + dur + 0.05);
  }

  private triggerDrumHit(pitch: number, vel: number, when: number, dest: GainNode) {
    if (!this.ctx || !this.noiseBuffer) return;

    const isOpenHat = pitch === this.drumMap.openHat;
    const isClosedHat = pitch === this.drumMap.closedHat;
    const isClap = pitch === this.drumMap.clap;
    const isSnare = pitch === this.drumMap.snare;
    const isMetal = pitch === 49 || pitch === 51 || pitch === this.drumMap.openHat + 1;

    if (isClosedHat || isOpenHat) {
      const dur = isOpenHat ? 0.16 : 0.042;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const hp = this.ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = isOpenHat ? 6200 : 7800;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.2 * vel, when);
      g.gain.exponentialRampToValueAtTime(0.001, when + dur);
      src.connect(hp);
      hp.connect(g);
      g.connect(dest);
      src.start(when);
      src.stop(when + dur + 0.01);
      return;
    }

    if (isClap || isSnare) {
      const dur = isClap ? 0.13 : 0.15;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = isClap ? 1550 : 2100;
      bp.Q.value = isClap ? 1.8 : 1.0;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.28 * vel, when);
      g.gain.exponentialRampToValueAtTime(0.001, when + dur);
      src.connect(bp);
      bp.connect(g);
      g.connect(dest);
      src.start(when);
      src.stop(when + dur + 0.01);

      if (isSnare) {
        const body = this.ctx.createOscillator();
        const bg = this.ctx.createGain();
        body.type = 'triangle';
        body.frequency.setValueAtTime(210, when);
        body.frequency.exponentialRampToValueAtTime(110, when + 0.06);
        bg.gain.setValueAtTime(0.22 * vel, when);
        bg.gain.exponentialRampToValueAtTime(0.001, when + 0.09);
        body.connect(bg);
        bg.connect(dest);
        body.start(when);
        body.stop(when + 0.1);
      }
      return;
    }

    if (isMetal) {
      const osc = this.ctx.createOscillator();
      const bp = this.ctx.createBiquadFilter();
      const g = this.ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(640, when);
      bp.type = 'bandpass';
      bp.frequency.value = 3400;
      bp.Q.value = 6.0;
      g.gain.setValueAtTime(0.18 * vel, when);
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.085);
      osc.connect(bp);
      bp.connect(g);
      g.connect(dest);
      osc.start(when);
      osc.stop(when + 0.095);
      return;
    }

    // Generic percussive tick fallback
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3200;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.16 * vel, when);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
    src.connect(bp);
    bp.connect(g);
    g.connect(dest);
    src.start(when);
    src.stop(when + 0.06);
  }

  public dispose() {
    this.stopSourcesOnly();
    this.playing = false;
    this.originalBuffer = null;
    this.noiseBuffer = null;
    this.loadedUrl = null;
    this.masterGain = null;
    this.originalGain = null;
    this.midiMasterGain = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.trackGains.clear();
  }
}
