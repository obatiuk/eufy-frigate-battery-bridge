// Regression: shutdownBridge must await real FFmpeg encoder and decoder child exits before calling process.exit.
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-85: Bounded Graceful Shutdown Reaping for FFmpeg Children
 * (docs/regression/RT-85-shutdown-reaps-ffmpeg-children.md).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {AUDIO, FRAME} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureEncoderHooks, startEncoder} = require('../../src/media/encoder');
const {configureDecoderHooks, onAudio, onVideo} = require('../../src/media/decoder');
const {initOrchestrator} = require('../../src/session');
const {shutdownBridge, resetBridgeShutdownForTests} = require('../../src/app');

afterEach(() => {
  resetBridgeShutdownForTests();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
  configureDecoderHooks({spawn: null});
  initOrchestrator([], new Map(), () => true, buildRealSessionPorts());
});

/**
 * Generates a minimal real H.264 Annex-B keyframe and ADTS AAC packet via local FFmpeg.
 *
 * @returns {{ h264Keyframe: Buffer, adtsPacket: Buffer }}
 */
function generateSampleMediaPackets() {
  const h264Keyframe = execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=160x120:r=15:d=0.1',
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-bf',
    '0',
    '-f',
    'h264',
    'pipe:1',
  ]);
  const adtsPacket = execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono',
    '-t',
    '0.1',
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
  return {h264Keyframe, adtsPacket};
}

/**
 * Returns true once a real Node ChildProcess has terminated (`exitCode` or `signalCode` set).
 *
 * @param {import('node:child_process').ChildProcess} proc - Spawned child process.
 * @returns {boolean}
 */
function hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * Delays forwarding real OS signals on a real ChildProcess so tests deterministically catch premature shutdown exit.
 *
 * @param {import('node:child_process').ChildProcess} child - Real spawned FFmpeg child process.
 * @param {number} delayMs - Milliseconds to delay forwarding the real signal.
 */
function delayChildKill(child, delayMs) {
  const origKill = child.kill.bind(child);
  child.kill = /** @type {typeof child.kill} */ (
    (sig) => {
      const timer = setTimeout(() => {
        if (!hasExited(child)) {
          origKill(sig);
        }
      }, delayMs);
      timer.unref();
      return true;
    }
  );
}

describe('RT-85: Bounded Graceful Shutdown Reaping for FFmpeg Children', () => {
  it('RT-85: awaits real FFmpeg encoder and decoder child exits before shutdownBridge resolves', async (t) => {
    // Regression: shutdownBridge called stop() and cam.stopEncoderProcess() fire-and-forget and immediately called
    // process.exit(0) once other drain tasks settled, leaving live FFmpeg encoder and decoder children behind.
    const {h264Keyframe, adtsPacket} = generateSampleMediaPackets();
    /** @type {import('node:child_process').ChildProcess[]} */
    const spawnedEncoderChildren = [];
    /** @type {import('node:child_process').ChildProcess[]} */
    const spawnedDecoderChildren = [];
    let shuttingDown = false;

    configureEncoderHooks({
      isShuttingDown: () => shuttingDown,
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            const pipeArgs = [...args];
            const rtspIdx = pipeArgs.indexOf('rtsp');
            if (rtspIdx > 0 && pipeArgs[rtspIdx - 1] === '-f') {
              pipeArgs.splice(rtspIdx - 1, 5, '-f', 'mpegts', 'pipe:1');
            }
            const child = spawn(cmd, pipeArgs, {
              ...opts,
              stdio: ['pipe', 'ignore', 'ignore', AUDIO ? 'pipe' : 'ignore'],
            });
            delayChildKill(child, 150);
            spawnedEncoderChildren.push(child);
            return child;
          }
        )
      ),
    });

    configureDecoderHooks({
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            const child = spawn(cmd, args, opts);
            delayChildKill(child, 150);
            spawnedDecoderChildren.push(child);
            return child;
          }
        )
      ),
    });

    const cam = new Camera(
      {serial: 'SN0000000855', name: 'shutdown_reap_cam', mode: 'p2p', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
      renderCameraCards
    );
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    initOrchestrator(cams, bySerial, () => shuttingDown, buildRealSessionPorts());

    startEncoder(cam);
    cam.beginSession('p2p', Date.now(), true);
    onVideo(cam, {buffer: h264Keyframe, metadata: {videoCodec: 'H264', videoWidth: 160, videoHeight: 120}});
    onAudio(cam, {buffer: adtsPacket});

    const allChildren = [...spawnedEncoderChildren, ...spawnedDecoderChildren];
    try {
      assert.equal(spawnedEncoderChildren.length, 1, 'Expected 1 real FFmpeg encoder child');
      assert.equal(
        spawnedDecoderChildren.length,
        AUDIO ? 2 : 1,
        'Expected real FFmpeg P2P video (+ audio) decoder children'
      );
      for (const child of allChildren) {
        assert.equal(typeof child.pid === 'number' && child.pid > 0, true, 'FFmpeg child must have a live PID');
        assert.equal(hasExited(child), false, 'FFmpeg child must still be running before shutdownBridge');
      }

      /** @type {Array<string|number|null|undefined>} */
      const exitCodes = [];
      t.mock.method(process, 'exit', (/** @type {string|number|null|undefined} */ code) => {
        exitCodes.push(code);
        return /** @type {never} */ (undefined);
      });

      const startedAt = Date.now();
      const shutdownPromise = shutdownBridge(cams, 0);
      shuttingDown = true;
      await shutdownPromise;
      const elapsedMs = Date.now() - startedAt;

      assert.deepEqual(exitCodes, [0]);
      for (const child of allChildren) {
        assert.equal(
          hasExited(child),
          true,
          'Real FFmpeg child pid=' + child.pid + ' must have exited before shutdownBridge resolved'
        );
      }
      assert.equal(
        elapsedMs >= 140 && elapsedMs < 4500,
        true,
        'shutdownBridge should wait for real FFmpeg exits without hitting 5s drain, took ' + elapsedMs + 'ms'
      );
    } finally {
      for (const child of allChildren) {
        if (!hasExited(child)) {
          process.kill(/** @type {number} */ (child.pid), 'SIGKILL');
        }
      }
    }
  });
});
