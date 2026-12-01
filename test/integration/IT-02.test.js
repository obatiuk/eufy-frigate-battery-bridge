// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-02: real FFmpeg persistent YUV420p + PCM audio pipe encoding (src/media/encoder.js).
 */
'use strict';

const {spawn} = require('node:child_process');
const {afterEach, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO, AUDIO_CHUNK, FRAME, RATE, SILENCE} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureEncoderHooks, pushFrameToEncoder, startEncoder} = require('../../src/media/encoder');

afterEach(() => {
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
});

describe('Real FFmpeg Encoder Integration (src/media/encoder.js)', () => {
  it('IT-02: Real FFmpeg Persistent YUV420p & PCM Audio Pipe Encoding (src/media/encoder.js)', async () => {
    // Verify: startEncoder spawns real ffmpeg with raw YUV420p pipe:0 and s16le pipe:3 inputs, encodes bursty P2P
    // frames and sparse audio ticks without pipe stalls, and reaps the ffmpeg child cleanly on stopEncoderProcess.
    /** @type {import('node:child_process').ChildProcess[]} */
    const spawnedChildren = [];
    let muxedBytes = 0;
    /** @type {number} */
    let firstMuxByte = -1;

    configureEncoderHooks({
      isShuttingDown: () => false,
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            assert.equal(cmd, 'ffmpeg');
            assert.deepEqual(args.slice(-5, -1), ['-f', 'rtsp', '-rtsp_transport', 'tcp']);
            assert.equal(String(args[args.length - 1]).endsWith('/real_ffmpeg_enc'), true);
            const pipeArgs = [
              ...args.slice(0, -5),
              '-flush_packets',
              '1',
              '-muxdelay',
              '0',
              '-muxpreload',
              '0',
              '-f',
              'mpegts',
              'pipe:1',
            ];
            const child = spawn(cmd, pipeArgs, {
              ...opts,
              stdio: ['pipe', 'pipe', 'pipe', AUDIO ? 'pipe' : 'ignore'],
            });
            if (child.stdout) {
              child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
                if (firstMuxByte === -1 && chunk.length > 0) {
                  firstMuxByte = chunk[0];
                }
                muxedBytes += chunk.length;
              });
            }
            spawnedChildren.push(child);
            return child;
          }
        )
      ),
    });

    const cam = new Camera(
      {serial: 'SN0000000101', name: 'real_ffmpeg_enc', mode: 'p2p', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x2a), lastSeen: '12:00'},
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

    startEncoder(cam);
    assert.equal(spawnedChildren.length, 1);
    assert.equal(cam.getFrames().hasEncoderProcess(), true);
    assert.equal(cam.toStatusSummary().encoder.codec, 'libx264');

    const t0 = Date.now();
    cam.beginSession('p2p', t0, true);
    try {
      const frameA = Buffer.alloc(FRAME, 0x42);
      const frameB = Buffer.alloc(FRAME, 0x5c);
      const pcmTone = Buffer.alloc(AUDIO_CHUNK, 0x12);
      let simNow = t0 + 100;
      let tickIdx = 0;
      const pumpDeadline = Date.now() + 6000;

      while (muxedBytes < 752 && Date.now() < pumpDeadline) {
        simNow += 70;
        const srcFrame = (tickIdx & 1) === 0 ? frameA : frameB;
        if (tickIdx % 4 === 0) {
          cam.recordDecodedFrame(srcFrame, srcFrame, {now: simNow, lastSeenHm: '12:01', cancelBackfillMs: 5000});
          cam.bufferLiveFrame(frameB, simNow + 5);
        } else {
          cam.recordDecodedFrame(srcFrame, srcFrame, {now: simNow, lastSeenHm: '12:01', cancelBackfillMs: 5000});
        }
        if (AUDIO && tickIdx % 5 === 0) {
          cam.appendAudioChunk(pcmTone, RATE * 2, RATE * 240);
        }
        pushFrameToEncoder(cam, simNow);
        if (AUDIO) {
          cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
        }
        tickIdx++;
        await delay(30);
      }

      assert.equal(
        muxedBytes >= 752,
        true,
        'Real ffmpeg encoder must mux H.264 + AAC output from bursty video and sparse audio pipes, got ' + muxedBytes
      );
      assert.equal(firstMuxByte, 0x47, 'MPEG-TS output from real ffmpeg must start with 0x47 sync byte');
    } finally {
      configureEncoderHooks({isShuttingDown: () => true, spawn: null});
      cam.stopEncoderProcess();
    }

    const exitedCleanly = await waitUntil(() =>
      spawnedChildren.every((proc) => proc.exitCode !== null || proc.signalCode !== null)
    );
    assert.equal(exitedCleanly, true, 'Real ffmpeg encoder child must terminate cleanly on stopEncoderProcess');
  });
});
