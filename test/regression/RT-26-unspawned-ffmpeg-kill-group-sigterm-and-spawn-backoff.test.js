/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-26: Unspawned FFmpeg Process-Group SIGTERM, Spawn-Error Detach & Reporter IPC Crash
 * (docs/regression/RT-26-unspawned-ffmpeg-kill-group-sigterm-and-spawn-backoff.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {configureDecoderHooks, startRtspDecoder, onVideo, stopDecoder} = require('../../src/media/decoder');
const {configureEncoderHooks, startEncoder} = require('../../src/media/encoder');

describe('RT-26: Unspawned FFmpeg Process-Group SIGTERM, Spawn-Error Detach & Reporter IPC Crash', () => {
  it(
    'RT-26: detaches encoder and decoders and schedules backoff retries when FFmpeg fails to spawn ' +
      'without emitting exit',
    () => {
      // Regression: when spawn('ffmpeg') emits 'error' without 'exit' (such as ENOENT in a minimal
      // container or EAGAIN), encoder and decoder handles must detach immediately instead of wedging
      // hasEncoderProcess/hasDecoderProcess/isWakingRtspOnStation
      const {EventEmitter} = require('node:events');
      const createMockFfmpegProcess = () => {
        const stdin = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write: () => true,
          end: () => {},
        });
        const stdout = Object.assign(new EventEmitter(), {
          pause: () => {},
          resume: () => {},
        });
        const stderr = new EventEmitter();
        const audioPipe = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write: () => true,
          end: () => {},
        });
        return Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, audioPipe, new EventEmitter()],
          kill: () => true,
        });
      };

      const origSetTimeout = global.setTimeout;
      const origDateNow = Date.now;
      let fakeNow = 100000;
      /** @type {number[]} */
      const scheduledDelays = [];
      /** @type {Array<{fn: (...args: unknown[]) => void, ms: number, rest: unknown[], unref: () => unknown}>} */
      const scheduledTimers = [];
      Date.now = () => fakeNow;
      global.setTimeout = /** @type {typeof setTimeout} */ (
        /** @type {unknown} */ (
          (
            /** @type {(...args: unknown[]) => void} */ fn,
            /** @type {number|undefined} */ ms,
            /** @type {unknown[]} */ ...rest
          ) => {
            scheduledDelays.push(Number(ms) || 0);
            const handle = {
              fn,
              ms: Number(ms) || 0,
              rest,
              unref() {
                return this;
              },
            };
            scheduledTimers.push(handle);
            return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ (handle));
          }
        )
      );

      const encCam = new Camera({serial: 'T8161T0000000041', name: 'enc_enoent_cam'});
      const rtspCam = new Camera({
        serial: 'T8161T0000000042',
        name: 'rtsp_enoent_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000040',
      });
      rtspCam.updateDiscoveredRtspConfig('T8030P0000000040', 'rtsp://127.0.0.1:1/live0');
      const p2pCam = new Camera({serial: 'T8161T0000000043', name: 'p2p_enoent_cam', mode: 'p2p'});

      /** @type {Array<ReturnType<typeof createMockFfmpegProcess>>} */
      const spawnedProcs = [];
      let throwSyncSpawn = false;
      const mockSpawn = /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (
          () => {
            if (throwSyncSpawn) {
              throw Object.assign(new Error('spawn ffmpeg EAGAIN'), {code: 'EAGAIN'});
            }
            const proc = createMockFfmpegProcess();
            spawnedProcs.push(proc);
            return proc;
          }
        )
      );

      try {
        assert.equal(typeof configureDecoderHooks, 'function');
        configureEncoderHooks({spawn: mockSpawn, isShuttingDown: () => false});
        configureDecoderHooks({spawn: mockSpawn});

        // 1. Encoder emits 'error' (ENOENT) without 'exit' -> detaches immediately and backs off 3000ms -> 6000ms
        scheduledDelays.length = 0;
        startEncoder(encCam);
        assert.equal(encCam.getFrames().hasEncoderProcess(), true);
        spawnedProcs[0].emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), {code: 'ENOENT'}));
        assert.equal(
          encCam.getFrames().hasEncoderProcess(),
          false,
          'Encoder error without exit must immediately detach cam.enc so hasEncoderProcess() is not stuck true'
        );
        assert.equal(scheduledDelays.at(-1), 3000, 'First encoder spawn failure must schedule 3000ms retry');

        // Synchronous spawn throw (EAGAIN) on retry increments backoff to 6000ms without throwing out of startEncoder
        throwSyncSpawn = true;
        fakeNow += 3000;
        startEncoder(encCam);
        assert.equal(encCam.getFrames().hasEncoderProcess(), false);
        assert.equal(scheduledDelays.at(-1), 6000, 'Second consecutive encoder spawn failure must back off to 6000ms');
        throwSyncSpawn = false;

        // 2. RTSP decoder emits 'error' (ENOENT) without 'exit' -> detaches cam.dec &
        // decSpawnedAt and backs off 750ms -> 1500ms
        scheduledDelays.length = 0;
        spawnedProcs.length = 0;
        rtspCam.beginSession('rtsp', fakeNow, false);
        startRtspDecoder(rtspCam);
        assert.equal(rtspCam.getSession().hasDecoderProcess(), true);
        spawnedProcs[0].emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), {code: 'ENOENT'}));
        assert.equal(
          rtspCam.getSession().hasDecoderProcess(),
          false,
          'RTSP decoder error without exit must immediately detach cam.dec'
        );
        assert.equal(
          rtspCam.getSession().evaluateRtspHealth(fakeNow + 2000, {
            quietSince: fakeNow,
            handshakeMinMs: 1500,
            decStallMs: 15000,
            retryMs: 500,
            maxRetries: 5,
            timeoutMs: 30000,
          }).action,
          'retry',
          'RTSP decoder error must reset decSpawnedAt so station handshake never wedges'
        );
        assert.equal(scheduledDelays.at(-1), 750);

        fakeNow += 750;
        startRtspDecoder(rtspCam);
        spawnedProcs[1].emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), {code: 'ENOENT'}));
        assert.equal(rtspCam.getSession().hasDecoderProcess(), false);
        assert.equal(
          scheduledDelays.at(-1),
          1500,
          'Second consecutive RTSP decoder spawn error must back off to 1500ms'
        );

        // 3. P2P decoder spawned via onVideo emits 'error' without 'exit' -> detaches
        // immediately, stops any paired audio child, and throttles re-spawns
        const expectedPerAttempt = AUDIO ? 2 : 1;
        spawnedProcs.length = 0;
        p2pCam.beginSession('p2p', fakeNow, true);
        const spsKeyframe = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]);
        onVideo(p2pCam, {buffer: spsKeyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
        assert.equal(spawnedProcs.length, expectedPerAttempt);
        assert.equal(p2pCam.getSession().hasDecoderProcess(), true);
        spawnedProcs[0].emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), {code: 'ENOENT'}));
        assert.equal(p2pCam.getSession().hasDecoderProcess(), false);

        // Next keyframe 50ms later within backoff window must not hammer-spawn FFmpeg
        fakeNow += 50;
        onVideo(p2pCam, {buffer: spsKeyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
        assert.equal(
          spawnedProcs.length,
          expectedPerAttempt,
          'P2P onVideo must honor spawn backoff window after FFmpeg spawn error'
        );

        // Advancing past initial 1000ms P2P decoder spawn backoff allows a retry
        fakeNow += 1000;
        onVideo(p2pCam, {buffer: spsKeyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
        assert.equal(
          spawnedProcs.length,
          expectedPerAttempt * 2,
          'P2P onVideo must retry spawning FFmpeg once spawn backoff expires'
        );
        spawnedProcs[expectedPerAttempt].emit(
          'error',
          Object.assign(new Error('spawn ffmpeg ENOENT'), {code: 'ENOENT'})
        );

        // 4. Stopping a decoder or encoder before ENOENT nextTick (pid === undefined / 0) must
        // NEVER invoke proc.kill(), which in libuv calls kill(0, SIGTERM) and terminates the
        // entire process group (including parent node --test!)
        /** @type {string[]} */
        const unspawnedSignals = [];
        rtspCam
          .getSession()
          .getDecoder()
          .attach({
            pid: undefined,
            stdin: {end() {}},
            kill(sig) {
              unspawnedSignals.push('dec:' + sig);
              return true;
            },
          });
        stopDecoder(rtspCam);
        for (const timer of scheduledTimers) {
          if (timer.ms === 2000) {
            timer.fn();
          }
        }
        encCam.attachEncoder({
          pid: undefined,
          kill(sig) {
            unspawnedSignals.push('enc:' + sig);
          },
        });
        encCam.stopEncoderProcess();
        encCam.getFrames().killWedgedEncoder();
        encCam.pauseEncoderForOffline();
        assert.deepEqual(
          unspawnedSignals,
          [],
          'Must never call .kill() on an unspawned ChildProcess (pid === undefined/0) to avoid ' +
            'POSIX kill(0, sig) process-group kills'
        );
      } finally {
        global.setTimeout = origSetTimeout;
        Date.now = origDateNow;
        encCam.stopEncoderProcess();
        rtspCam.getSession().clearRtspRetryTimer();
        rtspCam.endSession(fakeNow + 5000);
        p2pCam.endSession(fakeNow + 5000);
        configureEncoderHooks({spawn: null, isShuttingDown: () => false});
        if (typeof configureDecoderHooks === 'function') {
          configureDecoderHooks({spawn: null});
        }
      }
    }
  );
});
