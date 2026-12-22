// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-01: real FFmpeg live P2P video + standalone AAC audio pipe decoding (src/media/decoder/).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const {afterEach, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO, RATE} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureDecoderHooks, onAudio, onVideo, stopDecoder} = require('../../src/media/decoder');

/**
 * Generates an Annex-B H.264 stream at the requested dimensions via real ffmpeg.
 *
 * @param {string} size - Frame size (`WxH`).
 * @param {number} durationSecs - Segment duration in seconds at 15 fps.
 * @returns {Buffer}
 */
function generateH264AnnexB(size, durationSecs) {
  return execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=' + size + ':rate=15:duration=' + String(durationSecs),
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-g',
    '15',
    '-bf',
    '0',
    '-f',
    'h264',
    'pipe:1',
  ]);
}

/**
 * Splits a raw Annex-B H.264 byte buffer into access-unit packets ending on each VCL slice NAL.
 *
 * @param {Buffer} h264Buf - Raw Annex-B H.264 bitstream.
 * @returns {Buffer[]}
 */
function splitAnnexBPackets(h264Buf) {
  /** @type {number[]} */
  const startOffsets = [];
  for (let i = 0; i < h264Buf.length - 4; i++) {
    if (h264Buf[i] === 0 && h264Buf[i + 1] === 0 && h264Buf[i + 2] === 0 && h264Buf[i + 3] === 1) {
      startOffsets.push(i);
      i += 3;
    } else if (h264Buf[i] === 0 && h264Buf[i + 1] === 0 && h264Buf[i + 2] === 1) {
      startOffsets.push(i);
      i += 2;
    }
  }
  /** @type {Buffer[]} */
  const videoPackets = [];
  /** @type {Buffer[]} */
  let pendingNals = [];
  for (let idx = 0; idx < startOffsets.length; idx++) {
    const start = startOffsets[idx];
    const end = idx + 1 < startOffsets.length ? startOffsets[idx + 1] : h264Buf.length;
    const nal = h264Buf.subarray(start, end);
    const nalType = nal[nal[2] === 1 ? 3 : 4] & 0x1f;
    pendingNals.push(nal);
    if (nalType === 1 || nalType === 5) {
      videoPackets.push(Buffer.concat(pendingNals));
      pendingNals = [];
    }
  }
  return videoPackets;
}

/**
 * Yields one event-loop turn so piped child stdio callbacks can progress without fixed wall-clock sleeps.
 *
 * @returns {Promise<void>}
 */
function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  configureDecoderHooks({spawn: null});
});

describe('Real FFmpeg P2P Decoder Integration (src/media/decoder/)', () => {
  it('IT-01: Real FFmpeg Live P2P Video & Standalone AAC Audio Pipe Decoding (src/media/decoder/)', async () => {
    // Verify: onVideo and onAudio spawn real video + audio ffmpeg children on the first keyframe, decode bursty
    // HomeBase 3 P2P video across a real in-band H.264 SPS resolution shift (320x240 -> 640x360) without restarting,
    // decode sparse AAC audio, and reap both children on stopDecoder.
    const videoPackets320 = splitAnnexBPackets(generateH264AnnexB('320x240', 1));
    const videoPackets640 = splitAnnexBPackets(generateH264AnnexB('640x360', 1));
    assert.ok(videoPackets320.length >= 10, 'Expected at least 10 320x240 H.264 access units');
    assert.ok(videoPackets640.length >= 10, 'Expected at least 10 640x360 H.264 access units');

    const adtsBuf = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=16000:duration=2',
      '-c:a',
      'aac',
      '-b:a',
      '16k',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-f',
      'adts',
      'pipe:1',
    ]);

    /** @type {Buffer[]} */
    const audioPackets = [];
    let adtsOff = 0;
    while (adtsOff + 7 <= adtsBuf.length && adtsBuf[adtsOff] === 0xff && (adtsBuf[adtsOff + 1] & 0xf0) === 0xf0) {
      const len = ((adtsBuf[adtsOff + 3] & 0x03) << 11) | (adtsBuf[adtsOff + 4] << 3) | (adtsBuf[adtsOff + 5] >> 5);
      if (len < 7 || adtsOff + len > adtsBuf.length) {
        break;
      }
      audioPackets.push(adtsBuf.subarray(adtsOff, adtsOff + len));
      adtsOff += len;
    }

    /** @type {import('node:child_process').ChildProcess[]} */
    const spawnedChildren = [];
    configureDecoderHooks({
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            const child = spawn(cmd, args, opts);
            spawnedChildren.push(child);
            return child;
          }
        )
      ),
    });

    const cam = new Camera(
      {serial: 'SN0000000202', name: 'real_ffmpeg_dec', mode: 'p2p', card_show_on_live: false},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    const waitUntil = async (/** @type {() => boolean} */ pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) {
          return true;
        }
        await delay(20);
      }
      return pred();
    };

    let decodedFrames = 0;
    let decodedPcmBytes = 0;
    const origRecordFrame = cam.recordDecodedFrame.bind(cam);
    const origBufferLive = cam.bufferLiveFrame.bind(cam);
    const origAppendAudio = cam.appendAudioChunk.bind(cam);
    cam.recordDecodedFrame = function (frame, last, opts) {
      decodedFrames++;
      return origRecordFrame(frame, last, opts);
    };
    cam.bufferLiveFrame = function (rawBuf, now) {
      decodedFrames++;
      return origBufferLive(rawBuf, now);
    };
    cam.appendAudioChunk = function (chunk, maxLive, maxDownload) {
      decodedPcmBytes += chunk.length;
      return origAppendAudio(chunk, maxLive, maxDownload);
    };

    cam.beginSession('p2p', Date.now(), true);
    try {
      let audioIdx = 0;
      for (; audioIdx < 6 && audioIdx < audioPackets.length; audioIdx++) {
        onAudio(cam, {buffer: audioPackets[audioIdx]});
      }
      for (let i = 0; i < videoPackets320.length; i++) {
        onVideo(cam, {buffer: videoPackets320[i], metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240}});
        if (i % 5 === 4 && audioIdx < audioPackets.length) {
          await yieldEventLoop();
          onAudio(cam, {buffer: audioPackets[audioIdx++]});
        }
      }
      const initialReady = await waitUntil(() => decodedFrames >= 8);
      assert.equal(initialReady, true, 'Real ffmpeg must decode initial 320x240 H.264 frames before resolution shift');
      assert.equal(cam.toStatusSummary().session.resolution, '320x240');
      assert.equal(spawnedChildren.length, AUDIO ? 2 : 1);

      // Feed a genuine second H.264 bitstream carrying 640x360 SPS/PPS/IDR into the live decoder pipe.
      for (let i = 0; i < videoPackets640.length; i++) {
        onVideo(cam, {buffer: videoPackets640[i], metadata: {videoCodec: 'H264', videoWidth: 640, videoHeight: 360}});
        if (i % 5 === 4 && audioIdx < audioPackets.length) {
          await yieldEventLoop();
          onAudio(cam, {buffer: audioPackets[audioIdx++]});
        }
      }
      for (; audioIdx < 24 && audioIdx < audioPackets.length; audioIdx++) {
        onAudio(cam, {buffer: audioPackets[audioIdx]});
      }

      const minFramesAfterShift = videoPackets320.length + 5;
      const ready = await waitUntil(() => decodedFrames >= minFramesAfterShift && (!AUDIO || decodedPcmBytes >= RATE));
      assert.equal(
        ready,
        true,
        'Real ffmpeg must decode past the 640x360 SPS shift and sparse AAC audio (frames=' +
          String(decodedFrames) +
          ', pcm=' +
          String(decodedPcmBytes) +
          ')'
      );
      assert.equal(spawnedChildren.length, AUDIO ? 2 : 1, 'In-band resolution shift must not restart ffmpeg');
      assert.equal(cam.getSession().hasDecoderProcess(), true);
      assert.equal(
        spawnedChildren.every((proc) => proc.exitCode === null && proc.signalCode === null),
        true,
        'Both decoder children must remain alive after the in-band resolution shift'
      );
      assert.equal(cam.getSession().hasGotVideo(), true);
      const summary = cam.toStatusSummary();
      assert.equal(summary.session.video_codec, 'H264');
      assert.equal(summary.session.resolution, '640x360');
    } finally {
      stopDecoder(cam);
    }

    assert.equal(cam.getSession().hasDecoderProcess(), false);
    const reaped = await waitUntil(() =>
      spawnedChildren.every((proc) => proc.exitCode !== null || proc.signalCode !== null)
    );
    assert.equal(reaped, true, 'Both video and audio ffmpeg children must exit cleanly on stopDecoder');
  });
});
