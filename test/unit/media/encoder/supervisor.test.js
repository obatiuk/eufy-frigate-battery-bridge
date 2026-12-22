// Verify: Encoder process supervision, bounded stop Promises, drain timers, and offline seeding
// in src/media/encoder/supervisor.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for encoder process supervision, drain timers, and offline seeding (src/media/encoder/supervisor.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {flushAsync} = require('../../../helpers/async');
const {AUDIO, AUDIO_CHUNK, FRAME, SILENCE} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {handleDecodedP2pFrame, handleDecodedRtspFrame} = require('../../../../src/media/decoder');
const {pushFrameToEncoder} = require('../../../../src/media/encoder/frame-pump');
const {
  buildEncoderArgs,
  configureEncoderHooks,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  stopEncoder,
} = require('../../../../src/media/encoder/supervisor');
const {startMediaTickers, stopMediaTickers} = require('../../../../src/media/encoder/tickers');

afterEach(() => {
  stopMediaTickers();
  mock.timers.reset();
  configureEncoderHooks({spawn: null, onEncoderDrop: null, isShuttingDown: () => false});
});

describe('Encoder Supervisor (src/media/encoder/supervisor.js)', () => {
  it(
    'stops the encoder when a camera goes offline, and seeds the cached snapshot before ' +
      'stopping if already offline on startup or Frigate reload (only when ' +
      'sleep_screen="snapshot" and snapshot is available)',
    async () => {
      // Verify: stops the encoder when a camera goes offline, and seeds the cached snapshot before stopping if
      // already offline on startup or Frigate reload (only when sleep_screen="snapshot" and snapshot is available).
      const camWithSnap = new Camera(
        {serial: 'T8214T2222222222', name: 'doorbell', mode: 'backfill', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
        renderCameraCards
      );
      const camBlackScreen = new Camera(
        {serial: 'T8161T0000000000', name: 'driveway', mode: 'p2p', sleep_screen: 'black'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
        renderCameraCards
      );
      const camNoCache = new Camera(
        {serial: 'T8161T1111111111', name: 'backyard', mode: 'p2p', sleep_screen: 'snapshot'},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );

      const attachMockEncoder = (/** @type {Camera} */ targetCam) => {
        /** @type {{ killedSignal: NodeJS.Signals|number|string, writtenCount: number }} */
        const state = {killedSignal: '', writtenCount: 0};
        targetCam.attachEncoder(
          {
            stdin: {
              writable: true,
              writableNeedDrain: false,
              write() {
                state.writtenCount++;
              },
            },
            kill(sig) {
              state.killedSignal = sig || '';
            },
          },
          1000
        );
        return state;
      };

      // 1. When sleep_screen="black" or no cached snapshot exists, seedOfflineCameraSnapshot
      // stops immediately without seeding
      const blackEnc = attachMockEncoder(camBlackScreen);
      camBlackScreen.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      assert.equal(seedOfflineCameraSnapshot(camBlackScreen, 25), 'stopped');
      assert.equal(blackEnc.killedSignal, 'SIGKILL');
      assert.equal(camBlackScreen.getFrames().hasEncoderProcess(), false);
      assert.equal(camBlackScreen.isSeedingOfflineSnapshot(), false);

      const noCacheEnc = attachMockEncoder(camNoCache);
      camNoCache.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      assert.equal(seedOfflineCameraSnapshot(camNoCache, 25), 'stopped');
      assert.equal(noCacheEnc.killedSignal, 'SIGKILL');
      assert.equal(camNoCache.getFrames().hasEncoderProcess(), false);

      // 2. When sleep_screen="snapshot" and a cached snapshot is available,
      // seedOfflineCameraSnapshot pushes the snapshot and stops after seedDurationMs
      const snapEnc = attachMockEncoder(camWithSnap);
      camWithSnap.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      mock.timers.enable({apis: ['setTimeout']});
      assert.equal(seedOfflineCameraSnapshot(camWithSnap, 25), 'seeded');
      assert.equal(camWithSnap.isSeedingOfflineSnapshot(), true);
      assert.equal(
        camWithSnap.getFrames().hasEncoderProcess(),
        true,
        'Encoder stays alive during brief snapshot seed window'
      );
      assert.equal(snapEnc.writtenCount, 1, 'Cached snapshot frame is pushed to encoder immediately');

      mock.timers.tick(25);
      mock.timers.reset();
      await flushAsync();
      assert.equal(
        snapEnc.killedSignal,
        'SIGKILL',
        'Encoder is stopped automatically after seeding snapshot to Frigate'
      );
      assert.equal(camWithSnap.getFrames().hasEncoderProcess(), false);
      assert.equal(camWithSnap.isSeedingOfflineSnapshot(), false);

      pushFrameToEncoder(camWithSnap, 2000);
      assert.equal(snapEnc.writtenCount, 1, 'Detached offline encoder must not stream idle frames');
      assert.equal(stopEncoder(camWithSnap), false, 'Repeated stopEncoder call returns false when already detached');
    }
  );

  it(
    'flushes Frame 0 and post-drain frames without 17ms blackout, honors 1ms-early drain timers, ' +
      'and retires 20ms sprints',
    (t) => {
      // Verify: startEncoder seeds audio before video, Frame 0 writes immediately (0ms wake latency) under CFR
      // grid-snap, stalled drains (>=62ms) flush immediately without a 17ms blackout, armEncoderDrainTimer passes
      // Math.max(Date.now(), targetAt) for 1ms-early timer wakeups, and 20ms (50 fps) catch-up sprints are retired.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 70_000});
      const {EventEmitter} = require('node:events');
      const cam = new Camera(
        {serial: 'SN0000000659', name: 'drain_clock_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x18), lastSeen: '12:00'},
        renderCameraCards
      );

      /** @type {string[]} */
      const seedOrder = [];
      /** @type {Uint8Array[]} */
      const writtenFrames = [];
      let backpressureOnNextWrite = false;
      const fakeStdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          seedOrder.push('video');
          writtenFrames.push(chunk);
          if (backpressureOnNextWrite) {
            this.writableNeedDrain = true;
            backpressureOnNextWrite = false;
          }
          return !this.writableNeedDrain;
        },
      });
      const fakeStderr = new EventEmitter();
      let audioSeedWrites = 0;
      const fakeAudio = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write() {
          seedOrder.push('audio');
          audioSeedWrites++;
          return true;
        },
      });
      const fakeEnc = /** @type {import('node:child_process').ChildProcess} */ (
        /** @type {unknown} */ (
          Object.assign(new EventEmitter(), {
            pid: 4300,
            exitCode: null,
            signalCode: null,
            stdin: fakeStdin,
            stderr: fakeStderr,
            stdio: [fakeStdin, null, fakeStderr, fakeAudio],
            kill() {
              return true;
            },
          })
        )
      );
      const fakeSpawn = /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (() => fakeEnc)
      );
      configureEncoderHooks({spawn: fakeSpawn});
      startEncoder(cam);
      assert.equal(writtenFrames.length, 1, 'Initial asleep frame writes immediately when lastSent is null');
      assert.equal(
        audioSeedWrites,
        1,
        'startEncoder must seed pipe:3 audio at spawn so FFmpeg video and audio wallclock start_time align'
      );
      assert.deepEqual(
        seedOrder.slice(0, 2),
        ['audio', 'video'],
        'startEncoder must seed 2 KB pipe:3 audio before 1.38 MB pipe:0 video so pipe:3 is ready when probing finishes'
      );

      // Advance 100ms and transition to Waking Up... card
      t.mock.timers.tick(100);
      cam.beginRtspWakeSession(Date.now());
      cam.applyMotionTrigger(Date.now(), {reason: 'motion detected', ms: 60_000});
      pushFrameToEncoder(cam, Date.now());
      assert.equal(writtenFrames.length, 2, 'Waking Up... card writes after 100ms');

      // 2ms later, Frame 0 decodes: writes immediately (0ms wake latency) without 17ms rawvideo spacing deferral
      t.mock.timers.tick(2);
      const frame0 = Buffer.alloc(FRAME, 0x61);
      handleDecodedRtspFrame(cam, frame0, Date.now());
      assert.equal(writtenFrames.length, 3, 'Frame 0 arriving 2ms after Waking Up... must write with 0ms wake latency');
      assert.equal(writtenFrames[2][0], 0x61);
      assert.equal(cam.getFrames().isFrameNew(), false);

      // Stalled RTSP handshake backpressure: Frame 1 writes at +67ms with writableNeedDrain=true, Frame 2 queues while
      // backpressured, and stdin drains 133ms later (>=62ms): flushes Frame 2 immediately without 17ms blackout!
      t.mock.timers.tick(67);
      backpressureOnNextWrite = true;
      const frame1 = Buffer.alloc(FRAME, 0x62);
      const frame2 = Buffer.alloc(FRAME, 0x63);
      handleDecodedRtspFrame(cam, frame1, Date.now());
      assert.equal(writtenFrames.length, 4);
      assert.equal(writtenFrames[3][0], 0x62);

      t.mock.timers.tick(20);
      handleDecodedRtspFrame(cam, frame2, Date.now());
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 1);

      t.mock.timers.tick(113);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      assert.equal(
        writtenFrames.length,
        5,
        'stdin drain >=62ms after write must flush queued Frame 2 immediately with 0ms post-drain blackout'
      );
      assert.equal(writtenFrames[4][0], 0x63);

      // Fast 2ms stdin drain with 3 queued live burst frames must NOT sprint at 20ms (50 fps) AND must NOT arm a
      // competing 62ms (16.13 fps) drainTimer ahead of the unified 66.67ms (15.00 fps) stepVideoTicker!
      t.mock.timers.tick(67);
      backpressureOnNextWrite = true;
      const burstA = Buffer.alloc(FRAME, 0x64);
      const burstB = Buffer.alloc(FRAME, 0x65);
      const burstC = Buffer.alloc(FRAME, 0x66);
      const burstD = Buffer.alloc(FRAME, 0x67);
      handleDecodedRtspFrame(cam, burstA, Date.now());
      assert.equal(writtenFrames.length, 6);
      t.mock.timers.tick(1);
      handleDecodedRtspFrame(cam, burstB, Date.now());
      handleDecodedRtspFrame(cam, burstC, Date.now());
      handleDecodedRtspFrame(cam, burstD, Date.now());
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 3);

      // Drain arrives 2ms after burstA write: must NOT arm a competing 62ms live drainTimer
      t.mock.timers.tick(1);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      assert.equal(writtenFrames.length, 6);
      t.mock.timers.tick(65);
      assert.equal(
        writtenFrames.length,
        6,
        'Routine 2ms live stdin drain must not arm a competing 62ms drainTimer (stepVideoTicker owns live pacing)'
      );
      assert.equal(cam.resolveEncoderWakeDelayMs(Date.now()), 0);

      // Verify armEncoderDrainTimer passes Math.max(Date.now(), targetAt) on wallclock-anchored backfill deadlines
      // so 1ms-early libuv timer wakeups flush cleanly without stranding buffered backfill frames.
      const bfCam = new Camera(
        {serial: 'SN0000000660', name: 'drain_bf_cam', mode: 'backfill', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {Buffer[]} */
      const bfWritten = [];
      let bfBpNext = false;
      const bfStdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          bfWritten.push(Buffer.from(chunk));
          if (bfBpNext) {
            bfBpNext = false;
            this.writableNeedDrain = true;
            return false;
          }
          return true;
        },
      });
      configureEncoderHooks({
        isShuttingDown: () => false,
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            () =>
              Object.assign(new EventEmitter(), {
                pid: 45124,
                stdin: bfStdin,
                stderr: new EventEmitter(),
                stdio: [bfStdin, null, null, null],
                kill() {},
              })
          )
        ),
      });
      startEncoder(bfCam);
      t.mock.timers.tick(100);
      bfCam.beginBackfillDownload(
        {
          storagePath: '/zx/drain_early.zxvideo',
          cipherId: 1,
          clipMs: Date.now() - 5000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        Date.now()
      );
      bfCam.markP2pVideoPacketReceived(Date.now(), 15);
      bfBpNext = true;
      const bf0 = Buffer.alloc(FRAME, 0x71);
      const bf1 = Buffer.alloc(FRAME, 0x72);
      bfCam.recordDecodedFrame(bf0, bf0, {now: Date.now(), lastSeenHm: '12:00'});
      pushFrameToEncoder(bfCam, Date.now());
      const bfCountAfter0 = bfWritten.length;
      bfCam.bufferDownloadFrame(bf1, 100);
      // Fast 2ms drain arms backfill drainTimer for 65ms (targetAt = bf0 + 67ms)
      t.mock.timers.tick(2);
      bfStdin.writableNeedDrain = false;
      bfStdin.emit('drain');
      assert.equal(bfWritten.length, bfCountAfter0);
      t.mock.timers.tick(64);
      const mockedDateNow = Date.now;
      Date.now = () => mockedDateNow() - 1;
      try {
        t.mock.timers.tick(1);
      } finally {
        Date.now = mockedDateNow;
      }
      assert.equal(
        bfWritten.length,
        bfCountAfter0 + 1,
        'armEncoderDrainTimer must pass Math.max(Date.now(), targetAt) so 1ms-early backfill wakeups flush cleanly'
      );
      assert.equal(bfWritten[bfWritten.length - 1][0], 0x72);
      stopEncoder(bfCam);
    }
  );

  it('preserves literal replacement tokens in buildEncoderArgs and escalates stopEncoderProcess to SIGKILL', (t) => {
    // Verify buildEncoderArgs uses a function replacer for {name} and stopEncoderProcess escalates wedged encoders.
    t.mock.timers.enable({apis: ['setTimeout']});
    const fakeCam = /** @type {Camera} */ (/** @type {unknown} */ ({getName: () => 'patio_$&_$$'}));
    const args = buildEncoderArgs(fakeCam, '');
    assert.equal(args[args.length - 1].endsWith('/patio_$&_$$'), true);

    const {EventEmitter} = require('node:events');
    const cam = new Camera({serial: 'T8161T0000000055', name: 'patio'});
    const wedgedProc = Object.assign(new EventEmitter(), {
      pid: 4100,
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {string|null} */ (null),
      signals: /** @type {Array<NodeJS.Signals|number|undefined>} */ ([]),
      kill(/** @type {NodeJS.Signals|number|undefined} */ sig) {
        this.signals.push(sig);
      },
    });
    cam.attachEncoder(wedgedProc, 1000);
    cam.stopEncoderProcess();
    assert.deepEqual(wedgedProc.signals, ['SIGTERM']);

    t.mock.timers.tick(2000);
    assert.deepEqual(wedgedProc.signals, ['SIGTERM', 'SIGKILL']);

    const cleanProc = Object.assign(new EventEmitter(), {
      pid: 4101,
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {string|null} */ (null),
      signals: /** @type {Array<NodeJS.Signals|number|undefined>} */ ([]),
      kill(/** @type {NodeJS.Signals|number|undefined} */ sig) {
        this.signals.push(sig);
      },
    });
    cam.attachEncoder(cleanProc, 2000);
    cam.stopEncoderProcess();
    cleanProc.exitCode = 0;
    cleanProc.emit('exit', 0, null);
    t.mock.timers.tick(2000);
    assert.deepEqual(cleanProc.signals, ['SIGTERM']);
  });

  it(
    'sets -max_delay 0 unbatched RTSP muxing, tags rawvideo BT.709 tv at 15 fps CFR, and paces backfill on exact ' +
      'wallclock deadlines across fast 3ms and late 55ms stdin drains',
    (t) => {
      // Verify: buildEncoderArgs sets -max_delay 0 before -f rtsp (without -max_interleave_delta 1 or aresample),
      // tags pipe:0 BT.709 tv at 15 fps CFR, and backfill playback hits exact 15.00 fps wallclock deadlines.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000});
      const {EventEmitter} = require('node:events');
      const cam = new Camera(
        {serial: 'T8214T0000000065', name: 'doorbell_bf_pace', mode: 'backfill', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );

      const args = buildEncoderArgs(cam, '');
      assert.equal(
        args.includes('-max_interleave_delta'),
        false,
        'buildEncoderArgs must omit -max_interleave_delta 1 so FFmpeg uses default 10s DTS interleaving'
      );
      assert.equal(args.includes('-af'), false, 'buildEncoderArgs must omit -af aresample=async=1');
      const maxDelayIdx = args.indexOf('-max_delay');
      const rtspFmtIdx = args.lastIndexOf('-f');
      assert.equal(
        maxDelayIdx > 0 && maxDelayIdx < rtspFmtIdx && args[maxDelayIdx + 1] === '0',
        true,
        'buildEncoderArgs must set -max_delay 0 before -f rtsp for unbatched RFC 3640 AAC RTP'
      );
      assert.equal(args[args.indexOf('-framerate') + 1], '15');
      assert.equal(args[args.indexOf('-r') + 1], '15');
      assert.equal(args[args.indexOf('-fps_mode') + 1], 'cfr');
      const pipe0Idx = args.indexOf('pipe:0');
      const inRangeIdx = args.indexOf('-color_range');
      const inSpaceIdx = args.indexOf('-colorspace');
      assert.equal(inRangeIdx > 0 && inRangeIdx < pipe0Idx && args[inRangeIdx + 1] === 'tv', true);
      assert.equal(inSpaceIdx > 0 && inSpaceIdx < pipe0Idx && args[inSpaceIdx + 1] === 'bt709', true);

      /** @type {Array<{ byte: number, at: number }>} */
      const writes = [];
      const fakeStdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          writes.push({byte: chunk[0], at: Date.now()});
          this.writableNeedDrain = true;
          return false;
        },
      });
      const fakeAudio = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write() {
          return true;
        },
      });
      const fakeEnc = /** @type {import('node:child_process').ChildProcess} */ (
        /** @type {unknown} */ (
          Object.assign(new EventEmitter(), {
            pid: 4400,
            exitCode: null,
            signalCode: null,
            stdin: fakeStdin,
            stderr: new EventEmitter(),
            stdio: [fakeStdin, null, null, fakeAudio],
            kill() {
              return true;
            },
          })
        )
      );
      configureEncoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => fakeEnc)),
      });
      startEncoder(cam);
      startMediaTickers([cam]);
      // Drain initial asleep frame write
      t.mock.timers.tick(5);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      t.mock.timers.tick(95);
      if (fakeStdin.writableNeedDrain) {
        fakeStdin.writableNeedDrain = false;
        fakeStdin.emit('drain');
        t.mock.timers.tick(20);
      }
      writes.length = 0;

      // Start backfill at t = 100_100 and decode 16 frames (Frame 0 .. Frame 15 = 1.000s at 15.00 fps)
      const bfStart = Date.now();
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/pace15.zxvideo',
          cipherId: 1,
          clipMs: bfStart - 10_000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        bfStart
      );
      const raw = Buffer.alloc(FRAME, 0);
      for (let i = 0; i < 16; i++) {
        raw.fill(0x80 + i);
        handleDecodedP2pFrame(cam, raw, bfStart);
      }
      assert.equal(writes.length, 1, 'Frame 0 writes immediately at bfStart');
      assert.equal(writes[0].at, bfStart);

      // Alternate fast 3ms drains and late 55ms drains across the 1.000s clip:
      // Frame 0 drains late at +55ms (leaving only 12ms < 17ms before a +67ms ticker!), then fast 3ms drains.
      t.mock.timers.tick(55);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');

      for (let step = 0; step < 200 && writes.length < 16; step++) {
        t.mock.timers.tick(5);
        if (fakeStdin.writableNeedDrain) {
          fakeStdin.writableNeedDrain = false;
          fakeStdin.emit('drain');
        }
      }

      assert.equal(writes.length, 16, 'All 16 backfill frames must emit without stalling');
      const totalSpanMs = writes[15].at - writes[0].at;
      assert.equal(
        totalSpanMs >= 995 && totalSpanMs <= 1010,
        true,
        '15 intervals at 15.00 fps must span ~1000ms without 14.1 fps slow-motion drift or 16.1 fps 62ms rush (got ' +
          totalSpanMs +
          'ms)'
      );
      for (let i = 1; i < writes.length; i++) {
        const gap = writes[i].at - writes[i - 1].at;
        assert.equal(gap <= 80, true, 'Late 55ms drain must never skip a 67ms tick into a 134ms gap (got ' + gap + ')');
      }
    }
  );

  it('streams bursty P2P H.264 video and sparse AAC audio through real FFmpeg encoder -progress pipe:4', async () => {
    // Verify: real FFmpeg decoder + real FFmpeg encoder with -stats_period 0.5 -progress pipe:4 emit ENC_SPAWN,
    // ENC_STDIN_WRITE, ENC_PROGRESS, and ENC_EXIT without PassThrough stubs or network sockets.
    const fs = require('node:fs');
    const path = require('node:path');
    const {execFileSync, spawn: realSpawn} = require('node:child_process');

    const h264Buf = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=10:duration=0.6',
      '-threads',
      '1',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-g',
      '6',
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
      'sine=frequency=440:sample_rate=16000:duration=0.3',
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

    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'enc-trace-real-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        /** @type {typeof import('../../../../src/media/encoder')|null} */
        let isolatedEncoder = null;
        /** @type {import('node:child_process').ChildProcess|null} */
        let spawnedRealEnc = null;
        try {
          isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
            require('../../../../src/infra/trace')
          );
          const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
            require('../../../../src/domain/camera')
          );
          const {renderCameraCards: isolatedRenderCards} =
            /** @type {typeof import('../../../../src/overlay/card-renderer')} */ (
              require('../../../../src/overlay/card-renderer')
            );
          const isolatedDecoder = /** @type {typeof import('../../../../src/media/decoder')} */ (
            require('../../../../src/media/decoder')
          );
          isolatedEncoder = /** @type {typeof import('../../../../src/media/encoder')} */ (
            require('../../../../src/media/encoder')
          );

          const {TRACE_EVENTS} = isolatedTrace;
          const cam = new IsolatedCamera(
            {serial: 'T8161T0000000409', name: 'real_ffmpeg_enc_cam', mode: 'backfill', card_show_on_live: false},
            {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
            isolatedRenderCards
          );
          cam.getFrames().setTraceCamId(1);

          await isolatedTrace.initTraceSession([cam], {
            traceDir,
            mode: 'full',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          isolatedEncoder.configureEncoderHooks({
            spawn: /** @type {typeof import('node:child_process').spawn} */ (
              /** @type {unknown} */ (
                (
                  /** @type {string} */ cmd,
                  /** @type {readonly string[]} */ args,
                  /** @type {import('node:child_process').SpawnOptions} */ opts
                ) => {
                  const patched = [...args];
                  const rtspIdx = patched.indexOf('rtsp');
                  if (rtspIdx > 0 && patched[rtspIdx - 1] === '-f') {
                    // Replace ['-f', 'rtsp', '-rtsp_transport', 'tcp', 'rtsp://...'] with hermetic ['-f', 'mpegts', '-']
                    patched.splice(rtspIdx - 1, 5, '-f', 'mpegts', 'pipe:1');
                  }
                  const proc = realSpawn(cmd, patched, opts);
                  spawnedRealEnc = proc;
                  return proc;
                }
              )
            ),
          });

          isolatedEncoder.startEncoder(cam);
          assert.ok(spawnedRealEnc, 'Expected real FFmpeg encoder child to spawn');

          const t0 = Date.now();
          cam.beginBackfillDownload(
            {
              storagePath: '/zx/real_enc_trace.zxvideo',
              cipherId: 1,
              clipMs: t0 - 5000,
              event: 'person detected',
              personName: '',
              reason: 'person detected',
            },
            t0
          );
          isolatedDecoder.onAudio(cam, {buffer: adtsBuf});
          isolatedDecoder.onVideo(cam, {
            buffer: h264Buf,
            metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240, videoFPS: 10},
          });
          isolatedDecoder.flushDecoderInput(cam);

          const decDeadline = Date.now() + 5000;
          while (cam.getSession().hasDecoderProcess() && Date.now() < decDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }

          // Push buffered backfill frames and sparse audio ticks into the real FFmpeg encoder, then close pipes cleanly
          for (let step = 0; step < 6; step++) {
            await new Promise((resolve) => setTimeout(resolve, 70));
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
            if (AUDIO) {
              cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
            }
          }

          if (spawnedRealEnc) {
            isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
            const encProc = /** @type {import('node:child_process').ChildProcess} */ (spawnedRealEnc);
            await new Promise((resolve) => {
              encProc.once('exit', () => resolve(null));
              if (encProc.stdin) {
                encProc.stdin.end();
              }
              const audioIn = encProc.stdio ? encProc.stdio[3] : null;
              if (audioIn && 'end' in audioIn && typeof audioIn.end === 'function') {
                audioIn.end();
              }
            });
          }

          await isolatedTrace.closeTraceSession();
          isolatedTrace = null;

          const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
          const headerLen = ebtrBuf.readUInt32LE(8);
          const recordsOffset = 12 + headerLen;
          /**
           * @type {Array<{
           *   eventId: number,
           *   camId: number,
           *   flags: number,
           *   corrId: number,
           *   v0: number,
           *   v1: number,
           * }>}
           */
          const records = [];
          for (let off = recordsOffset; off < ebtrBuf.length; off += 32) {
            records.push({
              eventId: ebtrBuf.readUInt16LE(off + 8),
              camId: ebtrBuf.readUInt8(off + 10),
              flags: ebtrBuf.readUInt8(off + 11),
              corrId: ebtrBuf.readUInt32LE(off + 12),
              v0: ebtrBuf.readInt32LE(off + 16),
              v1: ebtrBuf.readInt32LE(off + 20),
            });
          }

          assert.ok(records.some((r) => r.eventId === TRACE_EVENTS.ENC_SPAWN && r.camId === 1));
          assert.ok(records.some((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE && r.camId === 1));
          const encProgress = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_PROGRESS && r.camId === 1);
          assert.ok(encProgress.length >= 1, 'Expected real FFmpeg encoder -progress pipe:4 record');
          assert.ok(encProgress[encProgress.length - 1].v0 >= 2, 'Expected >=2 encoded frames in ENC_PROGRESS');
          assert.ok(records.some((r) => r.eventId === TRACE_EVENTS.ENC_EXIT && r.camId === 1));
        } finally {
          const leakedEnc = /** @type {import('node:child_process').ChildProcess|null} */ (spawnedRealEnc);
          if (leakedEnc && leakedEnc.exitCode === null) {
            leakedEnc.kill('SIGKILL');
          }
          if (isolatedEncoder) {
            isolatedEncoder.stopMediaTickers();
            isolatedEncoder.configureEncoderHooks({spawn: null});
          }
          if (isolatedTrace) {
            await isolatedTrace.closeTraceSession();
          }
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });

  it(
    'filters idle CFR duplicate and Mesa amdgpu stderr boilerplate ' +
      'and tags post-EOF backfill hold as SNAPSHOT_FALLBACK',
    async () => {
      // Verify: (1) attachEncoderStderrTracer suppresses expected idle CFR "More than 1000/10000 frames duplicated"
      // and Mesa amdgpu init warnings while retaining real encoder errors; (2) post-EOF backfill hold writes tag
      // SCENE_TAGS.SNAPSHOT_FALLBACK instead of LIVE_CARD.
      const {EventEmitter} = require('node:events');
      const fs = require('node:fs');
      const path = require('node:path');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'enc-rt68-noise-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
          /** @type {typeof import('../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {typeof import('../../../../src/media/encoder')|null} */
          let isolatedEncoder = null;

          try {
            isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
              require('../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
              require('../../../../src/domain/camera')
            );
            const {renderCameraCards: isolatedRenderCards} =
              /** @type {typeof import('../../../../src/overlay/card-renderer')} */ (
                require('../../../../src/overlay/card-renderer')
              );
            isolatedEncoder = /** @type {typeof import('../../../../src/media/encoder')} */ (
              require('../../../../src/media/encoder')
            );
            const {TRACE_EVENTS, SCENE_TAGS} = isolatedTrace;

            const cam = new IsolatedCamera(
              {serial: 'SN0000000684', name: 'enc_noise_cam', mode: 'backfill', card_show_on_live: true},
              {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
              isolatedRenderCards
            );
            cam.getFrames().setTraceCamId(0);
            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'full',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            const fakeStdin = Object.assign(new EventEmitter(), {
              writable: true,
              writableNeedDrain: false,
              write() {
                return true;
              },
            });
            const fakeStderr = new EventEmitter();
            isolatedEncoder.configureEncoderHooks({
              isShuttingDown: () => false,
              spawn: /** @type {typeof import('node:child_process').spawn} */ (
                /** @type {unknown} */ (
                  () =>
                    Object.assign(new EventEmitter(), {
                      pid: 45125,
                      stdin: fakeStdin,
                      stderr: fakeStderr,
                      stdio: [fakeStdin, null, fakeStderr, null, null],
                      kill() {},
                    })
                )
              ),
            });

            isolatedEncoder.startEncoder(cam);
            fakeStderr.emit(
              'data',
              Buffer.from(
                "amdgpu: os_same_file_description couldn't determine if two DRM fds " +
                  'reference the same file description.\n' +
                  'If they do, bad things may happen!\n' +
                  '[vf#0:0] More than 1000 frames duplicated\n' +
                  '[vf#0:0] More than 10000 frames duplicated\n' +
                  '[h264_vaapi] Non-monotonic DTS in output stream 0:0\n'
              )
            );

            const t0 = Date.now() + 500;
            cam.beginBackfillDownload(
              {
                storagePath: '/zx/hold_tag.zxvideo',
                cipherId: 1,
                clipMs: t0 - 5000,
                event: 'person detected',
                personName: '',
                reason: 'person detected',
              },
              t0
            );
            const bfFrame = Buffer.alloc(FRAME, 0x55);
            cam.recordDecodedFrame(bfFrame, bfFrame, {now: t0 + 10, lastSeenHm: '12:00'});
            isolatedEncoder.pushFrameToEncoder(cam, t0 + 10);
            // Mark download finished with 0 buffered frames -> subsequent hold write at +250ms (< 2000ms fresh age)
            cam.markDownloadFinished(t0 + 20);
            isolatedEncoder.pushFrameToEncoder(cam, t0 + 260);

            await isolatedTrace.closeTraceSession();
            isolatedTrace = null;

            const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
            const headerLen = ebtrBuf.readUInt32LE(8);
            const records = [];
            for (let off = 12 + headerLen; off + 32 <= ebtrBuf.length; off += 32) {
              records.push({
                eventId: ebtrBuf.readUInt16LE(off + 8),
                v0: ebtrBuf.readInt32LE(off + 16),
                v2: ebtrBuf.readInt32LE(off + 24),
              });
            }
            const stderrRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDERR);
            assert.equal(
              stderrRecs.length,
              1,
              'Only the real Non-monotonic DTS line must be recorded in ENC_STDERR, got ' + stderrRecs.length
            );

            const writeRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE);
            const lastWriteScene = writeRecs[writeRecs.length - 1].v2 & 0xff;
            assert.equal(
              lastWriteScene,
              SCENE_TAGS.SNAPSHOT_FALLBACK,
              'Post-EOF backfill hold write must tag SNAPSHOT_FALLBACK instead of LIVE_CARD'
            );
          } finally {
            if (isolatedEncoder) isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
            if (isolatedTrace) await isolatedTrace.closeTraceSession();
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it('keeps replacement encoder drainTimer active when a superseded encoder stderr closes late', (t) => {
    // Verify: delayed stderr.close from superseded encoder enc1 must not clear enc2 drainTimer.
    t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 90_000});
    const {EventEmitter} = require('node:events');
    const cam = new Camera(
      {serial: 'SN0000000661', name: 'superseded_enc_cam', mode: 'backfill', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x15), lastSeen: '12:00'},
      renderCameraCards
    );

    const makeFakeEncoder = (/** @type {number} */ pid, /** @type {boolean} */ bpOnWrite) => {
      /** @type {number[]} */
      const writtenFirstBytes = [];
      let nextBp = bpOnWrite;
      const stdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          writtenFirstBytes.push(chunk[0]);
          if (nextBp) {
            nextBp = false;
            this.writableNeedDrain = true;
            return false;
          }
          return true;
        },
      });
      const stderr = Object.assign(new EventEmitter(), {
        readableEnded: false,
        destroyed: false,
      });
      const proc = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null,
        signalCode: null,
        stdin,
        stderr,
        stdio: [stdin, null, stderr, null],
        writtenFirstBytes,
        kill() {
          return true;
        },
      });
      return proc;
    };

    const enc1 = makeFakeEncoder(5101, false);
    const enc2 = makeFakeEncoder(5102, false);
    const spawnQueue = [enc1, enc2];
    configureEncoderHooks({
      isShuttingDown: () => false,
      spawn: /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (() => spawnQueue.shift())
      ),
    });

    startEncoder(cam);
    assert.equal(cam.getFrames().hasEncoderProcess(), true);

    // enc1 exits, waiting on open stderr.close before running handleEncoderTerminated.
    enc1.emit('exit', 1);

    // enc1 is detached and replaced by enc2 before enc1's stderr finishes closing.
    cam.getFrames().detachEncoderIfMatch(enc1);
    startEncoder(cam);
    t.mock.timers.tick(100);

    // Start backfill playback on enc2, write bf0 with backpressure, buffer bf1, and arm drainTimer on drain.
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/superseded_drain.zxvideo',
        cipherId: 1,
        clipMs: Date.now() - 5000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      Date.now()
    );
    cam.markP2pVideoPacketReceived(Date.now(), 15);
    const bf0 = Buffer.alloc(FRAME, 0x71);
    const bf1 = Buffer.alloc(FRAME, 0x72);
    cam.recordDecodedFrame(bf0, bf0, {now: Date.now(), lastSeenHm: '12:00'});
    const origWrite = enc2.stdin.write.bind(enc2.stdin);
    enc2.stdin.write = (/** @type {Uint8Array} */ chunk) => {
      enc2.stdin.writableNeedDrain = true;
      origWrite(chunk);
      return false;
    };
    pushFrameToEncoder(cam, Date.now());
    enc2.stdin.write = origWrite;
    const countAfterBf0 = enc2.writtenFirstBytes.length;
    cam.bufferDownloadFrame(bf1, 100);

    t.mock.timers.tick(2);
    enc2.stdin.writableNeedDrain = false;
    enc2.stdin.emit('drain');
    assert.equal(enc2.writtenFirstBytes.length, countAfterBf0);

    // Delayed stderr.close from superseded enc1 fires while enc2's drainTimer is armed.
    enc1.stderr.readableEnded = true;
    enc1.stderr.emit('close');

    // enc2's drainTimer must still fire at +65ms and emit bf1.
    t.mock.timers.tick(65);
    assert.equal(enc2.writtenFirstBytes.length, countAfterBf0 + 1);
    assert.equal(enc2.writtenFirstBytes[enc2.writtenFirstBytes.length - 1], 0x72);
    assert.equal(cam.getFrames().hasEncoderProcess(), true);
    stopEncoder(cam);
  });

  it('Verify: configureEncoderHooks({onEncoderDrop: null}) clears a previously registered drop callback', (t) => {
    // Verify: passing onEncoderDrop: null unregisters the previous callback so subsequent healthy-uptime exits do
    // not invoke stale handlers across tests or reconfigurations.
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 200_000});
    const {EventEmitter} = require('node:events');
    const cam = new Camera(
      {serial: 'SN0000000699', name: 'drop_reset_cam', mode: 'rtsp'},
      {frame: Buffer.alloc(FRAME, 0x10), lastSeen: '12:00'},
      renderCameraCards
    );
    /** @type {Array<EventEmitter>} */
    const procs = [];
    const fakeSpawn = /** @type {typeof import('node:child_process').spawn} */ (
      /** @type {unknown} */ (
        () => {
          const stdin = Object.assign(new EventEmitter(), {
            writable: true,
            writableNeedDrain: false,
            write: () => true,
          });
          const stderr = new EventEmitter();
          const audio = new EventEmitter();
          const proc = Object.assign(new EventEmitter(), {
            pid: 5200 + procs.length,
            exitCode: null,
            signalCode: null,
            stdin,
            stderr,
            stdio: [stdin, null, stderr, audio],
            kill: () => true,
          });
          procs.push(proc);
          return proc;
        }
      )
    );

    let dropCalls = 0;
    configureEncoderHooks({
      spawn: fakeSpawn,
      isShuttingDown: () => false,
      onEncoderDrop: () => {
        dropCalls++;
      },
    });
    t.after(() => {
      configureEncoderHooks({onEncoderDrop: null, spawn: null, isShuttingDown: () => false});
    });

    startEncoder(cam);
    t.mock.timers.tick(11_000);
    procs[0].emit('exit', 1);
    assert.equal(dropCalls, 1);

    configureEncoderHooks({onEncoderDrop: null});
    t.mock.timers.tick(3_000);
    assert.equal(procs.length, 2);
    t.mock.timers.tick(11_000);
    procs[1].emit('exit', 1);
    assert.equal(dropCalls, 1, 'onEncoderDrop must not fire after clearing with null');
    stopEncoder(cam);
  });

  it(
    'backs off sync spawn throws and pre-attach errors, resets backoff after >10s uptime, ' +
      'and skips waiting on destroyed stderr',
    (t) => {
      // Verify: sync spawn throw schedules 3s retry, enc 'error' before attach enters 6s backoff without attaching
      // or firing onEncoderDrop, >10s exit fires onEncoderDrop and resets backoff to 3s, <=10s exit keeps backoff
      // escalating without onEncoderDrop, and destroyed stderr settles immediately on exit.
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 220_000});
      const {EventEmitter} = require('node:events');
      const cam = new Camera(
        {serial: 'SN0000000701', name: 'backoff_reset_cam', mode: 'rtsp'},
        {frame: Buffer.alloc(FRAME, 0x10), lastSeen: '12:00'},
        renderCameraCards
      );

      let attempt = 0;
      /** @type {Array<{proc: EventEmitter, stderr: EventEmitter & {readableEnded: boolean, destroyed: boolean}}>} */
      const procs = [];
      let dropCalls = 0;
      configureEncoderHooks({
        isShuttingDown: () => false,
        onEncoderDrop: () => {
          dropCalls++;
        },
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            () => {
              attempt++;
              if (attempt === 1) {
                throw new Error('sync spawn EAGAIN');
              }
              const stdin = Object.assign(new EventEmitter(), {
                writable: true,
                writableNeedDrain: false,
                write: () => true,
              });
              const stderr = Object.assign(new EventEmitter(), {
                readableEnded: false,
                destroyed: false,
              });
              const proc = Object.assign(new EventEmitter(), {
                pid: 5300 + attempt,
                exitCode: null,
                signalCode: null,
                stdin,
                stderr,
                stdio: [stdin, null, stderr, null],
                kill: () => true,
              });
              if (attempt === 2) {
                const origOn = stdin.on.bind(stdin);
                stdin.on = (/** @type {string|symbol} */ ev, /** @type {(...args: unknown[]) => void} */ fn) => {
                  const res = origOn(ev, fn);
                  if (ev === 'drain') {
                    proc.emit('error', new Error('pre-attach ENOENT'));
                  }
                  return res;
                };
              }
              procs.push({proc, stderr});
              return proc;
            }
          )
        ),
      });

      // Attempt 1: sync spawn throw -> schedules retry at 3000ms.
      startEncoder(cam);
      assert.equal(attempt, 1);
      assert.equal(cam.getFrames().hasEncoderProcess(), false);
      t.mock.timers.tick(2999);
      assert.equal(attempt, 1);

      // Attempt 2: emits 'error' synchronously before attach -> not attached, no drop callback, backoff 6000ms.
      t.mock.timers.tick(1);
      assert.equal(attempt, 2);
      assert.equal(cam.getFrames().hasEncoderProcess(), false);
      assert.equal(dropCalls, 0);
      t.mock.timers.tick(5999);
      assert.equal(attempt, 2);

      // Attempt 3: healthy uptime (> 10000ms) -> fires onEncoderDrop and resets backoff to 3000ms.
      t.mock.timers.tick(1);
      assert.equal(attempt, 3);
      assert.equal(cam.getFrames().hasEncoderProcess(), true);
      t.mock.timers.tick(10_001);
      procs[1].stderr.readableEnded = true;
      procs[1].proc.emit('exit', 1);
      assert.equal(dropCalls, 1);
      t.mock.timers.tick(2999);
      assert.equal(attempt, 3);

      // Attempt 4: exact 10000ms uptime (not > 10000ms) with destroyed stderr settles immediately, skips
      // onEncoderDrop, and escalates retry delay to 6000ms.
      t.mock.timers.tick(1);
      assert.equal(attempt, 4);
      t.mock.timers.tick(10_000);
      procs[2].stderr.destroyed = true;
      procs[2].proc.emit('exit', 1);
      assert.equal(cam.getFrames().hasEncoderProcess(), false, 'Destroyed stderr must not defer exit handling');
      assert.equal(dropCalls, 1);
      t.mock.timers.tick(5999);
      assert.equal(attempt, 4);
      t.mock.timers.tick(1);
      assert.equal(attempt, 5);
      stopEncoder(cam);
    }
  );

  it(
    'returns online for online cameras in seedOfflineCameraSnapshot and seeds only offline snapshot ' +
      'cameras in seedOfflineCameraSnapshots',
    (t) => {
      // Verify: seedOfflineCameraSnapshot returns 'online' for online cameras; seedOfflineCameraSnapshots handles
      // non-arrays/null items and seeds only offline cameras with sleep_screen='snapshot' and a cached frame.
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 240_000});
      const {EventEmitter} = require('node:events');
      let spawnCount = 0;
      configureEncoderHooks({
        isShuttingDown: () => false,
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            () => {
              spawnCount++;
              const stdin = Object.assign(new EventEmitter(), {
                writable: true,
                writableNeedDrain: false,
                write: () => true,
              });
              return Object.assign(new EventEmitter(), {
                pid: 5400 + spawnCount,
                exitCode: null,
                signalCode: null,
                stdin,
                stderr: new EventEmitter(),
                stdio: [stdin, null, null, null],
                kill: () => true,
              });
            }
          )
        ),
      });

      const onlineCam = new Camera(
        {serial: 'SN0000000702', name: 'online_cam', mode: 'rtsp', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      const offlineSnapCam = new Camera(
        {serial: 'SN0000000703', name: 'off_snap_cam', mode: 'p2p', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      const offlineBlackCam = new Camera(
        {serial: 'SN0000000704', name: 'off_black_cam', mode: 'p2p', sleep_screen: 'black'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      offlineSnapCam.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      offlineBlackCam.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);

      assert.equal(seedOfflineCameraSnapshot(onlineCam), 'online');
      seedOfflineCameraSnapshots(/** @type {Camera[]} */ (/** @type {unknown} */ (null)));
      seedOfflineCameraSnapshots(/** @type {Camera[]} */ ([onlineCam, offlineSnapCam, offlineBlackCam, null]), 40);
      assert.equal(spawnCount, 1);
      assert.equal(offlineSnapCam.isSeedingOfflineSnapshot(), true);
      assert.equal(offlineBlackCam.isSeedingOfflineSnapshot(), false);

      t.mock.timers.tick(40);
      assert.equal(offlineSnapCam.isSeedingOfflineSnapshot(), false);
      assert.equal(offlineSnapCam.getFrames().hasEncoderProcess(), false);
    }
  );

  it('bails out of armed drain timers when shutting down or after the encoder detaches', (t) => {
    // Verify: armEncoderDrainTimer does not push frames when isShuttingDown() becomes true or when the encoder has
    // already detached before the wakeup fires.
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 260_000});
    const {EventEmitter} = require('node:events');

    const setupArmedBackfill = (/** @type {string} */ serial) => {
      const cam = new Camera(
        {serial, name: 'bail_' + serial, mode: 'backfill', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {number[]} */
      const writtenBytes = [];
      let nextBp = false;
      const stdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          writtenBytes.push(chunk[0]);
          if (nextBp) {
            nextBp = false;
            this.writableNeedDrain = true;
            return false;
          }
          return true;
        },
      });
      const proc = Object.assign(new EventEmitter(), {
        pid: 5500,
        stdin,
        stderr: new EventEmitter(),
        stdio: [stdin, null, null, null],
        kill: () => true,
      });
      configureEncoderHooks({
        isShuttingDown: () => false,
        spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => proc)),
      });
      startEncoder(cam);
      t.mock.timers.tick(100);
      cam.beginBackfillDownload(
        {storagePath: '/zx/bail.zxvideo', cipherId: 1, event: 'motion', personName: '', reason: 'motion'},
        Date.now()
      );
      cam.markP2pVideoPacketReceived(Date.now(), 15);
      nextBp = true;
      const bf0 = Buffer.alloc(FRAME, 0x71);
      const bf1 = Buffer.alloc(FRAME, 0x72);
      cam.recordDecodedFrame(bf0, bf0, {now: Date.now(), lastSeenHm: '12:00'});
      pushFrameToEncoder(cam, Date.now());
      cam.bufferDownloadFrame(bf1, 100);
      t.mock.timers.tick(2);
      stdin.writableNeedDrain = false;
      stdin.emit('drain');
      return {cam, proc, writtenBytes, countAfterBf0: writtenBytes.length};
    };

    const shutdownCase = setupArmedBackfill('SN0000000705');
    configureEncoderHooks({isShuttingDown: () => true});
    t.mock.timers.tick(70);
    assert.equal(shutdownCase.writtenBytes.length, shutdownCase.countAfterBf0);
    stopEncoder(shutdownCase.cam);

    const detachCase = setupArmedBackfill('SN0000000706');
    detachCase.cam.getFrames().detachEncoderIfMatch(detachCase.proc);
    t.mock.timers.tick(70);
    assert.equal(detachCase.writtenBytes.length, detachCase.countAfterBf0);
  });
});
