// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-01: real FFmpeg live P2P video + standalone AAC audio pipe decoding (src/media/decoder.js).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const {afterEach, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO, RATE} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureDecoderHooks, onAudio, onVideo, stopDecoder} = require('../../src/media/decoder');

afterEach(() => {
  configureDecoderHooks({spawn: null});
});

describe('Real FFmpeg P2P Decoder Integration (src/media/decoder.js)', () => {
  it('IT-01: Real FFmpeg Live P2P Video & Standalone AAC Audio Pipe Decoding (src/media/decoder.js)', async () => {
    // Verify: onVideo and onAudio spawn real video + audio ffmpeg children on the first keyframe, decode bursty
    // HomeBase 3 P2P video and sparse AAC audio with in-band resolution updates, and reap both children on stopDecoder.
    const h264Buf = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=15:duration=2',
      '-threads',
      '1',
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
      for (let i = 0; i < 6 && i < audioPackets.length; i++) {
        onAudio(cam, {buffer: audioPackets[i]});
      }
      for (let i = 0; i < videoPackets.length; i++) {
        const width = i >= 15 ? 640 : 320;
        const height = i >= 15 ? 360 : 240;
        onVideo(cam, {buffer: videoPackets[i], metadata: {videoCodec: 'H264', videoWidth: width, videoHeight: height}});
        if (i % 8 === 7 && 6 + i < audioPackets.length) {
          await delay(40);
          onAudio(cam, {buffer: audioPackets[6 + i]});
        }
      }
      for (let i = 6; i < 24 && i < audioPackets.length; i++) {
        onAudio(cam, {buffer: audioPackets[i]});
      }

      const ready = await waitUntil(() => decodedFrames >= 20 && (!AUDIO || decodedPcmBytes >= RATE));
      assert.equal(ready, true, 'Real ffmpeg must decode bursty live P2P video and sparse AAC audio');
      assert.equal(spawnedChildren.length, AUDIO ? 2 : 1);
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
