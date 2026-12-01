/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the persistent FFmpeg RTSP encoder pipeline and frame pacing (src/media/encoder.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');
const {FRAME, IDLE_FPS, LIVE_FPS} = require('../../../src/config');
const {Camera} = require('../../../src/domain/camera');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {handleDecodedP2pFrame, handleDecodedRtspFrame} = require('../../../src/media/decoder');
const {
  buildEncoderArgs,
  configureEncoderHooks,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  seedOfflineCameraSnapshot,
  startEncoder,
  startMediaTickers,
  stopEncoder,
  stopMediaTickers,
} = require('../../../src/media/encoder');

afterEach(() => {
  stopMediaTickers();
  mock.timers.reset();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
});

describe('Persistent FFmpeg Encoder Pipeline (src/media/encoder.js)', () => {
  it('selects asleep, busy, waking, and live frames and kills wedged encoder stdin pipes after 10s drain stall', () => {
    // Verify: selects asleep, busy, waking, and live frames and kills wedged encoder stdin pipes after 10s drain
    // stall.
    const cam = new Camera(
      {serial: 'T8161T0000000000', mode: 'p2p'},
      {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
      renderCameraCards
    );

    const t0 = 50000;
    // Sleeping state selects card.asleep
    assert.equal(selectEncoderFrame(cam, t0).frame === cam.getAsleepCardBuffer(), true);
    assert.equal(selectEncoderFrame(cam, t0).isLive, false);

    // Waiting for station slot while motionUntil is active selects card.busy
    cam.getSession().setMotionUntil(t0 + 30000);
    assert.equal(selectEncoderFrame(cam, t0 + 100).frame === cam.getBusyCardBuffer(), true);

    // Waking state before first frame selects card.waking
    cam.beginSession('p2p', t0 + 200, false);
    const wakingSelected = selectEncoderFrame(cam, t0 + 300).frame;
    assert.notEqual(wakingSelected, cam.getAsleepCardBuffer());
    assert.notEqual(wakingSelected, cam.getBusyCardBuffer());
    assert.equal(selectEncoderFrame(cam, t0 + 350).frame, wakingSelected);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 300, {isLive: false, stateChanged: true, inBurst: true}), true);

    // Backpressure handling: when writableNeedDrain is true for > 10s, kills wedged encoder process
    /** @type {NodeJS.Signals|number|string} */
    let killedSignal = '';
    cam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: true,
          write() {
            throw new Error('Should not write while writableNeedDrain is true');
          },
        },
        kill(sig) {
          killedSignal = sig || '';
        },
      },
      t0
    );
    cam.getFrames().setLastWriteAt(t0);
    pushFrameToEncoder(cam, t0 + 5000);
    assert.equal(killedSignal, '', 'Must not kill encoder before 10s drain stall threshold');
    pushFrameToEncoder(cam, t0 + 11000);
    assert.equal(killedSignal, 'SIGKILL', 'Must SIGKILL wedged encoder when stdin drain stalls > 10s');
  });

  it(
    'throttles asleep frames to idle_fps (5 fps) while streaming active frames at live_fps ' +
      '(15 fps) and supports clean event thumbnail injection',
    () => {
      // Verify: throttles asleep frames to idle_fps (5 fps) while streaming active frames at live_fps (15 fps) and
      // supports clean event thumbnail injection.
      const cleanSnapshot = Buffer.alloc(FRAME, 0x38);
      const cam = new Camera(
        {serial: 'T8161T0000000000', mode: 'p2p', card_theme: 'glance', card_position: 'bottom-left'},
        {frame: cleanSnapshot, lastSeen: '11:30'},
        renderCameraCards
      );

      const t0 = 80000;
      const liveTickMs = Math.floor(1000 / LIVE_FPS);
      const idleIntervalMs = Math.ceil(1000 / IDLE_FPS);
      cam.getFrames().setLastWriteAt(t0);

      // Sleeping camera (isLive=false, waking=false, changed=false): skips 66ms tick, writes
      // once 1000/IDLE_FPS (200ms) elapses
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + liveTickMs, {isLive: false, stateChanged: false, inBurst: false}),
        false
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + idleIntervalMs, {isLive: false, stateChanged: false, inBurst: false}),
        true
      );

      // Active camera (isLive=true, frameNew=true): writes on every 15 fps tick,
      // and never floods duplicate frames during keyframe bursts when frameNew=false
      cam.getFrames().setFrameNew(true);
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + liveTickMs, {isLive: true, stateChanged: false, inBurst: false}),
        true
      );
      cam.getFrames().setFrameNew(false);
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 10, {isLive: true, stateChanged: false, inBurst: true}),
        false,
        'Live stream must NOT write duplicate frames during inBurst when frameNew is false'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 66, {isLive: true, stateChanged: false, inBurst: true}),
        false,
        'Live inBurst must not preempt steady 66ms 15 fps decodes with a duplicate frame'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 67, {isLive: true, stateChanged: false, inBurst: true}),
        true,
        'Live inBurst still writes at 67ms on VFR/static streams'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 10, {isLive: false, stateChanged: false, inBurst: true}),
        false,
        'Sleeping keyframe burst must pace writes by livePaceMs instead of writing back-to-back'
      );
      assert.equal(shouldWriteEncoderFrame(cam, t0 + 62, {isLive: false, stateChanged: false, inBurst: true}), true);

      // Clean event thumbnail fallback (instant_event_snapshot: true): while waking before live video arrives,
      // suppressing the waking status card causes selectEncoderFrame to emit clean cam.lastFrame
      cam.beginSession('p2p', t0 + 500, false);
      assert.equal(cam.canInjectCleanEventSnapshot(true), true);
      assert.equal(cam.canInjectCleanEventSnapshot(false), false);
      const wakingBeforeSuppress = selectEncoderFrame(cam, t0 + 600).frame;
      assert.notEqual(wakingBeforeSuppress, cleanSnapshot);
      assert.notEqual(wakingBeforeSuppress, cam.getAsleepCardBuffer());

      cam.getCard().setLiveCardSuppressed(true);
      const suppressedSelection = selectEncoderFrame(cam, t0 + 650);
      assert.equal(
        suppressedSelection.frame === cleanSnapshot,
        true,
        'Must emit clean lastFrame without "Waking Up..." status card during instant_event_snapshot capture'
      );
      cam.getCard().setLiveCardSuppressed(false);
    }
  );

  it('requires an options object in shouldWriteEncoderFrame', () => {
    // Verify: shouldWriteEncoderFrame(cam, now, state) requires a state options object and evaluates live, burst,
    // and custom idleFps/liveFps overrides accurately.
    const cam = new Camera(
      {serial: 'T8161T0000000057', name: 'strict_opts_cam', mode: 'p2p'},
      {frame: Buffer.alloc(FRAME, 0x24), lastSeen: '12:00'},
      renderCameraCards
    );
    const t0 = 80000;
    cam.getFrames().setLastWriteAt(t0);
    cam.getFrames().setFrameNew(false);

    const untypedShouldWrite = /** @type {(...args: unknown[]) => boolean} */ (
      /** @type {unknown} */ (shouldWriteEncoderFrame)
    );
    assert.throws(() => untypedShouldWrite(cam, t0 + 200, null), TypeError);
    assert.throws(() => untypedShouldWrite(cam, t0 + 200, undefined), TypeError);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 10, {isLive: false, stateChanged: true, inBurst: false}), true);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 67, {isLive: true, stateChanged: false, inBurst: true}), true);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 150, {isLive: true, stateChanged: false, inBurst: false}), false);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 200, {isLive: true, stateChanged: false, inBurst: false}), true);
    assert.equal(
      shouldWriteEncoderFrame(cam, t0 + 100, {
        isLive: false,
        stateChanged: false,
        inBurst: false,
        liveFps: 15,
        idleFps: 10,
      }),
      true
    );
  });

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
    'starts and stops periodic video, mid-tick liveCatchupTimer, and 64ms audio tickers ' + 'deterministically',
    (t) => {
      // Verify: startMediaTickers schedules mid-tick liveCatchupTimer drains when >=2 burst frames are queued or a
      // sub-tick frame is deferred, and stopMediaTickers clears all three timers cleanly.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 50000});
      const cam = new Camera(
        {serial: 'T8161T0000000058', name: 'catchup_ticker_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      let videoWrites = 0;
      let audioWrites = 0;
      const stdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          videoWrites++;
          return true;
        },
      };
      const audioPipe = {
        writable: true,
        writableNeedDrain: false,
        write() {
          audioWrites++;
          return true;
        },
      };
      cam.attachEncoder({stdin, stdio: [stdin, null, null, audioPipe]}, 50000);
      cam.beginRtspWakeSession(50000);
      cam.applyMotionTrigger(50000, {reason: 'motion detected', ms: 60000});

      startMediaTickers([cam]);

      // Deliver a 6-frame TCP burst within 5ms, then pause incoming frames so only startMediaTickers drains the queue
      const sample = Buffer.alloc(FRAME, 0x41);
      for (let i = 0; i < 6; i++) {
        sample[0] = 0x41 + i;
        handleDecodedRtspFrame(cam, sample, 50000 + i);
      }
      assert.equal(videoWrites, 1, 'Frame 0 encodes immediately on burst arrival');
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 5, 'Frames 1..5 queue in liveFrames');

      // First 67ms videoTicker tick drains 1 frame (leaving 4 queued >= 2) and arms liveCatchupTimer (+33ms)
      t.mock.timers.tick(67);
      assert.equal(videoWrites, 2);
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 4);
      assert.equal(audioWrites, 1, '64ms audioTicker writes one 2048-byte chunk during the first 67ms');

      // Mid-tick +33ms catchupDelayMs fires liveCatchupTimer without any new decoded frame arriving
      t.mock.timers.tick(33);
      assert.equal(videoWrites, 3, 'liveCatchupTimer must drain a second frame mid-tick at +33ms');
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 3);

      // Next videoTicker tick (+34ms -> 134ms total) drains 1 frame (leaving 2 >= 2) and re-arms liveCatchupTimer
      t.mock.timers.tick(34);
      assert.equal(videoWrites, 4);
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 2);
      assert.equal(audioWrites, 2);

      // Calling stopMediaTickers while liveCatchupTimer is armed must cancel pending mid-tick and periodic timers
      stopMediaTickers();
      stopMediaTickers();
      t.mock.timers.tick(500);
      assert.equal(videoWrites, 4, 'stopMediaTickers must cancel armed liveCatchupTimer and videoTickerTimer');
      assert.equal(audioWrites, 2, 'stopMediaTickers must cancel audioTickerTimer');
    }
  );

  it(
    'defers sub-tick stateChanged/frameNew writes and stalled stdin drains without dropping ' + 'transition frames',
    (t) => {
      // Verify: back-to-back writes closer than ceil(1500 / rawInputFps) ms (17ms at 15 fps) are deferred without
      // losing frameNew/stateChanged, and stalled RTSP handshake stdin drains enforce minimum post-drain spacing.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 70000});
      const {EventEmitter} = require('node:events');
      const cam = new Camera(
        {serial: 'T8161T0000000059', name: 'subtick_guard_cam', mode: 'rtsp', card_show_on_live: false},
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
      cam.applyMotionTrigger(Date.now(), {reason: 'motion detected', ms: 60000});
      pushFrameToEncoder(cam, Date.now());
      assert.equal(writtenFrames.length, 2, 'Waking Up... card writes after 100ms');

      // 2ms later (< 17ms minWriteIntervalMs), Frame 0 decodes: must defer write without losing Frame 0
      t.mock.timers.tick(2);
      const frame0 = Buffer.alloc(FRAME, 0x61);
      cam.recordDecodedFrame(frame0, frame0, {now: Date.now(), lastSeenHm: '12:01'});
      pushFrameToEncoder(cam, Date.now());
      assert.equal(
        writtenFrames.length,
        2,
        'Sub-tick Frame 0 arriving 2ms after Waking Up... must wait for minWriteIntervalMs instead of colliding on PTS'
      );
      assert.equal(cam.getFrames().isFrameNew(), true, 'Deferred sub-tick Frame 0 must remain marked frameNew');

      // Once 17ms total has elapsed since the Waking Up... write (+15ms more), Frame 0 flushes cleanly
      t.mock.timers.tick(15);
      pushFrameToEncoder(cam, Date.now());
      assert.equal(writtenFrames.length, 3, 'Deferred Frame 0 must write once minWriteIntervalMs elapses');
      assert.equal(writtenFrames[2][0], 0x61);
      assert.equal(cam.getFrames().isFrameNew(), false);

      // Simulate stalled RTSP handshake backpressure: Frame 1 writes at +67ms with writableNeedDrain=true,
      // Frame 2 queues while backpressured, and stdin drains 133ms later (+200ms).
      t.mock.timers.tick(67);
      backpressureOnNextWrite = true;
      const frame1 = Buffer.alloc(FRAME, 0x62);
      const frame2 = Buffer.alloc(FRAME, 0x63);
      handleDecodedRtspFrame(cam, frame1, Date.now());
      pushFrameToEncoder(cam, Date.now());
      assert.equal(writtenFrames.length, 4);
      assert.equal(writtenFrames[3][0], 0x62);

      t.mock.timers.tick(20);
      handleDecodedRtspFrame(cam, frame2, Date.now());
      assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 1);

      // 113ms later (133ms after Frame 1 write), ffmpeg finishes RTSP RECORD and drains Frame 1
      t.mock.timers.tick(113);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      assert.equal(
        writtenFrames.length,
        4,
        'stdin drain after a 133ms handshake stall must not immediately slam Frame 2 into pipe:0 <1ms after Frame 1'
      );

      // Exactly minWriteIntervalMs (17ms at 15 fps) after stalled drain, post-drain timer flushes Frame 2 automatically
      t.mock.timers.tick(17);
      assert.equal(
        writtenFrames.length,
        5,
        'stalled stdin drain must arm a post-drain wakeup so queued live frames flush as soon as spacing clears'
      );
      assert.equal(writtenFrames[4][0], 0x63);

      // Fast 2ms stdin drain with >=2 queued burst frames must schedule catch-up flush at LIVE_BURST_CATCHUP_PACE_MS
      // (20ms at 15 fps) instead of waiting 62ms DEFAULT_LIVE_FRAME_PACE_MS or stranding the pipe idle.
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

      // Drain arrives 2ms after write (< 20ms catch-up pace): must wait remaining 18ms, then flush burstB at +20ms
      t.mock.timers.tick(1);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      assert.equal(writtenFrames.length, 6);
      t.mock.timers.tick(18);
      assert.equal(
        writtenFrames.length,
        7,
        'fast stdin drain with >=2 queued burst frames must flush at 20ms catch-up pace without waiting 62ms'
      );
      assert.equal(writtenFrames[6][0], 0x65);

      // When burstB write returns true (no backpressure/drain event) and >=2 frames remain queued (burstC, burstD),
      // encoder must continue pumping burstC 20ms later without stalling until the coarse ticker.
      t.mock.timers.tick(20);
      assert.equal(
        writtenFrames.length,
        8,
        'non-backpressured burst write with >=2 remaining frames must self-pace next catch-up write at 20ms'
      );
      assert.equal(writtenFrames[7][0], 0x66);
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
    'bounds mux interleave delta to 1us, tags rawvideo BT.709 tv, and paces backfill on exact wallclock deadlines ' +
      'across fast 3ms and late 55ms stdin drains',
    (t) => {
      // Verify: buildEncoderArgs sets -max_interleave_delta 1 (not 0 = unlimited hold in mux.c) and pipe:0 BT.709 tv,
      // and backfill playback hits exact 15.00 fps wallclock deadlines without dropping ticks after 55ms drains.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000});
      const {EventEmitter} = require('node:events');
      const cam = new Camera(
        {serial: 'T8214T0000000065', name: 'doorbell_bf_pace', mode: 'backfill', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );

      const args = buildEncoderArgs(cam, '');
      const midIdx = args.indexOf('-max_interleave_delta');
      assert.notEqual(midIdx, -1);
      assert.equal(
        args[midIdx + 1],
        '1',
        'buildEncoderArgs must set -max_interleave_delta 1 so mux.c never holds 2 video frames across 128ms AAC ticks'
      );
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
});
