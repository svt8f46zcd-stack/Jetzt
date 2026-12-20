import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeLowFrequencyBassProfile, analyzePcmBuffer } from './dspCore';
import { detectArrangementSections } from './arrangementDetector';
import { findIncompatibleDevicesInStrings, isDeviceAllowedInEdition } from './dawRegistry';
import {
  buildMidiProjectAnalysis,
  encodeMidiFile,
  validateExportedMidiBytes,
} from './midiExporter';
import { generateAbletonPlan } from './reconstruction';
import { DEFAULT_SEE_ME_COMING_CONFIG } from '../data/seeMeComingPreset';
import type { TrackConfig } from '../types/analysis';

/**
 * Independent binary SMF Type 1 parser reading directly from raw .mid bytes reopened from disk.
 */
function parseSmfFromBytes(bytes: Uint8Array) {
  let off = 0;
  const readStr = (n: number) => {
    const s = Buffer.from(bytes.slice(off, off + n)).toString('latin1');
    off += n;
    return s;
  };
  const readU32 = () => {
    const v =
      ((bytes[off] << 24) |
        (bytes[off + 1] << 16) |
        (bytes[off + 2] << 8) |
        bytes[off + 3]) >>>
      0;
    off += 4;
    return v;
  };
  const readU16 = () => {
    const v = (bytes[off] << 8) | bytes[off + 1];
    off += 2;
    return v;
  };
  const readVlq = () => {
    let v = 0;
    while (true) {
      const b = bytes[off++];
      v = (v << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return v;
  };

  const headerId = readStr(4);
  const headerLen = readU32();
  const format = readU16();
  const trackCount = readU16();
  const ppq = readU16();
  off = 8 + headerLen;

  let bpm: number | null = null;
  let timeSignature: string | null = null;
  const markers: Array<{ tick: number; text: string }> = [];
  const tracks: Array<{
    name: string;
    noteOn: number;
    noteOff: number;
    unclosed: number;
    strayOff: number;
    duplicates: number;
    overlaps: number;
    firstNoteTick: number | null;
    endTick: number;
  }> = [];

  for (let t = 0; t < trackCount; t++) {
    const chunkId = readStr(4);
    assert.equal(chunkId, 'MTrk', `Chunk ${t} must be MTrk`);
    const len = readU32();
    const end = off + len;
    let tick = 0;
    let runningStatus = 0;
    let name = '';
    let noteOn = 0;
    let noteOff = 0;
    let strayOff = 0;
    let duplicates = 0;
    let overlaps = 0;
    let firstNoteTick: number | null = null;
    const active = new Map<string, number>();
    const seenOn = new Set<string>();

    while (off < end) {
      tick += readVlq();
      let status = bytes[off];
      if (status < 0x80) {
        status = runningStatus;
      } else {
        off++;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        const metaType = bytes[off++];
        const mLen = readVlq();
        const data = bytes.slice(off, off + mLen);
        off += mLen;
        if (metaType === 0x03) {
          name = Buffer.from(data).toString('latin1');
        } else if (metaType === 0x06) {
          markers.push({ tick, text: Buffer.from(data).toString('latin1') });
        } else if (metaType === 0x51 && mLen === 3) {
          const usPerQuarter = (data[0] << 16) | (data[1] << 8) | data[2];
          bpm = Number((60_000_000 / usPerQuarter).toFixed(4));
        } else if (metaType === 0x58 && mLen >= 2) {
          timeSignature = `${data[0]}/${Math.pow(2, data[1])}`;
        }
      } else if (status === 0xf0 || status === 0xf7) {
        off += readVlq();
      } else {
        const type = status & 0xf0;
        const ch = status & 0x0f;
        if (type === 0x90 || type === 0x80) {
          const pitch = bytes[off++];
          const vel = bytes[off++];
          const key = `${ch}:${pitch}`;
          if (type === 0x90 && vel > 0) {
            noteOn++;
            if (firstNoteTick === null) firstNoteTick = tick;
            const dupKey = `${tick}:${key}`;
            if (seenOn.has(dupKey)) duplicates++;
            seenOn.add(dupKey);
            const cur = active.get(key) ?? 0;
            if (cur > 0) overlaps++;
            active.set(key, cur + 1);
          } else {
            noteOff++;
            const cur = active.get(key) ?? 0;
            if (cur <= 0) strayOff++;
            else if (cur === 1) active.delete(key);
            else active.set(key, cur - 1);
          }
        } else if (type === 0xc0 || type === 0xd0) {
          off += 1;
        } else {
          off += 2;
        }
      }
    }

    let unclosed = 0;
    for (const c of active.values()) unclosed += c;

    tracks.push({
      name,
      noteOn,
      noteOff,
      unclosed,
      strayOff,
      duplicates,
      overlaps,
      firstNoteTick,
      endTick: tick,
    });
  }

  return {
    headerId,
    format,
    trackCount,
    ppq,
    bpm,
    timeSignature,
    markers,
    tracks,
  };
}

const realAudioReferenceMp3Path = path.resolve(
  process.cwd(),
  'public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3'
);

test(
  'Real Audio Verification (See_Me_Coming_cec6bc1e.mp3): full-length DSP, arrangement, bass provenance, disk-reopened MIDI sync & Live 12 Lite <=8-track device compliance',
  { skip: !fs.existsSync(realAudioReferenceMp3Path) ? 'Reference MP3 is not included in this repository checkout' : false },
  () => {
  const mp3Path = realAudioReferenceMp3Path;
  assert.ok(fs.existsSync(mp3Path), `Bundled reference MP3 must exist at ${mp3Path}`);
  const stat = fs.statSync(mp3Path);
  assert.ok(stat.size > 5_000_000, 'Expected full bundled MP3 (> 5 MB)');

  // 1. Load & decode complete original stereo MP3 (NO synthetic signal, NO truncation)
  const rawBuf = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', mp3Path, '-f', 'f32le', '-ac', '2', '-ar', '48000', 'pipe:1'],
    { maxBuffer: 256 * 1024 * 1024 }
  );
  const interleaved = new Float32Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength / 4);
  const sampleCount = Math.floor(interleaved.length / 2);
  const chL = new Float32Array(sampleCount);
  const chR = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    chL[i] = interleaved[i * 2];
    chR[i] = interleaved[i * 2 + 1];
  }

  // 2–4. Analyze full duration, tempo/downbeat, loudness, spectrum, onsets & low-frequency bass profile
  const analysis = analyzePcmBuffer({
    fileName: 'See_Me_Coming_cec6bc1e.mp3',
    fileSizeBytes: stat.size,
    mimeType: 'audio/mpeg',
    sourceUrl: '/assets/aistudio/See_Me_Coming_cec6bc1e.mp3',
    sampleRate: 48000,
    channels: 2,
    chL,
    chR,
  });

  const ai = analysis.audioInfo;
  assert.ok(Math.abs(ai.durationSec - 256.512) < 0.05, `Expected ~256.512s duration, got ${ai.durationSec}`);
  assert.equal(ai.analyzedFullDuration, true);
  assert.equal(analysis.tempoAnalysis.primaryBpm, 160, 'Real audio BPM must auto-detect 160 BPM');
  assert.ok(
    Math.abs(analysis.tempoAnalysis.downbeatOffsetSec - 0.75) < 0.02,
    `Real audio downbeat pre-roll must detect ~0.750s, got ${analysis.tempoAnalysis.downbeatOffsetSec}`
  );
  assert.equal(analysis.keyEstimate.root, 'B');
  assert.equal(analysis.keyEstimate.scale, 'Minor');
  assert.ok(ai.integratedLufs !== null && ai.integratedLufs !== undefined && ai.integratedLufs < -4 && ai.integratedLufs > -10);
  assert.ok((ai.detectedOnsets?.length ?? 0) > 1500, 'Expected real detected multi-band onsets');

  const detectedBpm = analysis.tempoAnalysis.primaryBpm;
  const detectedPreRoll = analysis.tempoAnalysis.downbeatOffsetSec;

  // 5. Detect arrangement sections directly from real audio feature frames
  const detectedSections = detectArrangementSections(
    ai.featureFrames ?? [],
    detectedBpm,
    detectedPreRoll,
    '4/4',
    ai.durationSec
  );
  assert.ok(detectedSections.length >= 6, `Expected >= 6 arrangement sections, got ${detectedSections.length}`);
  assert.equal(detectedSections[0].id, 'preroll');
  assert.equal(detectedSections[0].endSec, Number(detectedPreRoll.toFixed(3)));
  assert.equal(
    detectedSections[detectedSections.length - 1].endSec,
    Number(ai.durationSec.toFixed(3)),
    'Final arrangement boundary must preserve exact 256.512s audio duration'
  );
  for (let i = 1; i < detectedSections.length; i++) {
    assert.equal(detectedSections[i].startSec, detectedSections[i - 1].endSec, 'Zero gaps/overlaps allowed');
  }

  // Re-run bar-aligned low-frequency bass profile using detected BPM & downbeat
  const bassProfile = analyzeLowFrequencyBassProfile(chL, chR, 48000, true, detectedBpm, detectedPreRoll, 4);
  const silentOrDryKickBars = bassProfile.filter((b) => !b.hasIdentifiableBass);
  assert.ok(
    silentOrDryKickBars.length >= 10,
    `Real audio must keep silent/dry-kick bars empty (found ${silentOrDryKickBars.length})`
  );

  // 6. Verify Ableton Live 12 Lite compliance (both without and WITH reference audio track!)
  for (const includeReferenceAudioTrack of [false, true]) {
    const liveConfig: TrackConfig = {
      ...DEFAULT_SEE_ME_COMING_CONFIG,
      id: `real-audio-lite-ref-${includeReferenceAudioTrack}`,
      dawEdition: 'Ableton Live 12 Lite',
      bpm: detectedBpm,
      preRollSeconds: detectedPreRoll,
      includeReferenceAudioTrack,
      customTimeline: detectedSections,
      audioInfo: {
        ...ai,
        lowFreqBassProfile: bassProfile,
      },
    };

    const plan = generateAbletonPlan(liveConfig, detectedSections);
    const audioTrackCount = plan.tracks.filter((t) => t.trackType === 'Audio').length;
    const midiTrackCount = plan.tracks.filter((t) => t.trackType === 'MIDI').length;
    assert.equal(audioTrackCount + midiTrackCount, plan.tracks.length);
    assert.ok(
      plan.tracks.length <= 8,
      `Live 12 Lite (includeRef=${includeReferenceAudioTrack}) must not exceed 8 total tracks (got ${plan.tracks.length})`
    );
    assert.equal(plan.compatibility.withinTrackLimit, true);
    assert.equal(plan.compatibility.allDevicesVerified, true);
    assert.deepEqual(plan.compatibility.incompatibleDevices, []);

    if (includeReferenceAudioTrack) {
      assert.ok(
        plan.tracks.some((t) => t.group === 'REFERENCE' && t.trackType === 'Audio'),
        'Reference audio track must be included when enabled'
      );
    }

    // Independently check EVERY single recommended device across all tracks & master chain
    for (const tr of plan.tracks) {
      for (const dev of tr.nativeDevices) {
        assert.equal(
          isDeviceAllowedInEdition(dev, 'Ableton Live 12 Lite'),
          true,
          `Track "${tr.name}" device "${dev}" must be valid in Live 12 Lite`
        );
      }
      const badStrings = findIncompatibleDevicesInStrings(
        [tr.sourceInstrument, ...tr.nativeDevices, ...tr.fxChain],
        'Ableton Live 12 Lite'
      );
      assert.deepEqual(badStrings, [], `Track "${tr.name}" referenced incompatible Lite devices: ${badStrings.join(', ')}`);
    }
    for (const mc of plan.masterChain) {
      assert.equal(
        isDeviceAllowedInEdition(mc.device, 'Ableton Live 12 Lite'),
        true,
        `Master chain device "${mc.device}" must be valid in Live 12 Lite`
      );
    }

    // 7–8. Export complete MIDI to an actual file on disk, reopen it, and independently verify!
    if (includeReferenceAudioTrack) {
      const midiAnalysis = buildMidiProjectAnalysis(liveConfig, plan, detectedSections);
      const midiBytes = encodeMidiFile(midiAnalysis);

      const tmpMidiPath = path.join(os.tmpdir(), `trackspec_see_me_coming_real_${process.pid}.mid`);
      fs.writeFileSync(tmpMidiPath, midiBytes);
      try {
        const reopened = new Uint8Array(fs.readFileSync(tmpMidiPath));
        assert.equal(reopened.length, midiBytes.length);

        const builtInVal = validateExportedMidiBytes(reopened);
        assert.equal(builtInVal.valid, true, `Built-in validator errors: ${builtInVal.errors.join('; ')}`);

        const parsed = parseSmfFromBytes(reopened);
        assert.equal(parsed.headerId, 'MThd');
        assert.equal(parsed.format, 1);
        assert.equal(parsed.ppq, 480);
        assert.equal(parsed.bpm, 160);
        assert.equal(parsed.timeSignature, '4/4');
        assert.equal(parsed.trackCount, 1 + midiAnalysis.tracks.length);

        // Exact MIDI synchronization checks directly from the reopened .mid file
        const preRollMarker = parsed.markers.find((m) => m.tick === 0 && m.text.includes('0.750'));
        assert.ok(preRollMarker, 'Reopened MIDI must contain Pre-Roll (0.750s) marker at tick 0');

        const bar1Marker = parsed.markers.find((m) => m.tick === 960 && m.text.includes('(Bar 1)'));
        assert.ok(bar1Marker, 'Reopened MIDI must place Bar 1 at exact tick 960');

        const bar57Marker = parsed.markers.find((m) => m.tick === 108480 && m.text.includes('(Bar 57)'));
        assert.ok(
          bar57Marker,
          `Reopened MIDI must place Bar 57 at exact tick 108480 (markers: ${parsed.markers.map((m) => `${m.text}@${m.tick}`).join(', ')})`
        );

        const audioEndMarker = parsed.markers.find(
          (m) => m.text.includes('Audio End') && m.text.includes('256.512')
        );
        assert.ok(audioEndMarker, 'Reopened MIDI must contain Audio End (256.512s) marker');
        assert.ok(
          Math.abs(audioEndMarker!.tick - 328335) <= 2,
          `Audio End marker must be at ~tick 328335, got ${audioEndMarker!.tick}`
        );

        let totalOn = 0;
        let totalOff = 0;
        for (const tr of parsed.tracks) {
          assert.equal(tr.noteOn, tr.noteOff, `Track "${tr.name}" note-on/off mismatch`);
          assert.equal(tr.unclosed, 0, `Track "${tr.name}" has unclosed notes`);
          assert.equal(tr.strayOff, 0, `Track "${tr.name}" has stray note-offs`);
          assert.equal(tr.duplicates, 0, `Track "${tr.name}" has duplicate note-ons`);
          assert.equal(tr.overlaps, 0, `Track "${tr.name}" has same-pitch overlaps`);
          assert.ok(
            Math.abs(tr.endTick - 328335) <= 2,
            `Track "${tr.name}" End-of-Track must reach ~tick 328335, got ${tr.endTick}`
          );
          totalOn += tr.noteOn;
          totalOff += tr.noteOff;
        }
        assert.equal(totalOn, totalOff);
        assert.ok(totalOn > 1000, `Expected >1000 real-audio exported notes, got ${totalOn}`);

        // Verify bass provenance honesty on real audio
        const detectedBass = midiAnalysis.bassEventReport.filter((e) => e.pitchResolutionStatus === 'detected');
        const unresolvedBass = midiAnalysis.bassEventReport.filter((e) => e.pitchResolutionStatus === 'unresolved');
        assert.ok(detectedBass.length > 0, 'Real audio intro/break drones should yield reliably detected bass pitches');
        assert.ok(unresolvedBass.length > 0, 'Real audio mixed kick+rumble drops should honestly mark ambiguous pitches as unresolved');
        for (const ev of unresolvedBass) {
          assert.equal(ev.estimatedMusicalPitch?.pitchClass, null);
          assert.equal(ev.configuredFallbackPitch?.used, true);
          assert.notEqual(ev.provenance, 'Audio-Detected');
        }
      } finally {
        if (fs.existsSync(tmpMidiPath)) fs.unlinkSync(tmpMidiPath);
      }
    }
  }
});
