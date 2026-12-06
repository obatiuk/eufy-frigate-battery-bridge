/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the persistent FFmpeg RTSP encoder pipeline and frame pacing (src/media/encoder.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');
const {AUDIO, AUDIO_CHUNK, FRAME, H, IDLE_FPS, LIVE_FPS, SILENCE, W} = require('../../../src/config');
const {Camera} = require('../../../src/domain/camera');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {handleDecodedP2pFrame, handleDecodedRtspFrame} = require('../../../src/media/decoder');
const {
  buildEncoderArgs,
  configureEncoderHooks,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
  unpackEncStdinWriteRecord,
  unpackEncProgressRecord,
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
    'paces fractional 66.6667ms video and 64ms audio deadline clocks with bidirectional jump reset ' + 'and clean stop',
    (t) => {
      // Verify: startMediaTickers steps video deadlines by 1000/LIVE_FPS (150 live / 50 idle writes per 10s without
      // 33ms liveCatchupTimer) and audio deadlines by 64ms with bidirectional >2x jump resets and clean stop.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 50_000});
      const liveCam = new Camera(
        {serial: 'SN0000000658', name: 'deadline_live_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      const idleCam = new Camera(
        {serial: 'SN0000000657', name: 'deadline_idle_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x21), lastSeen: '12:00'},
        renderCameraCards
      );
      let liveWrites = 0;
      let idleWrites = 0;
      let audioWrites = 0;
      const liveStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          liveWrites++;
          return true;
        },
      };
      const idleStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          idleWrites++;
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
      liveCam.attachEncoder({stdin: liveStdin, stdio: [liveStdin, null, null, audioPipe]}, 50_000);
      idleCam.attachEncoder({stdin: idleStdin, stdio: [idleStdin, null, null, null]}, 50_000);
      pushFrameToEncoder(idleCam, 50_000);
      idleWrites = 0;
      idleCam.getFrames().configureSessionBurst(true, 50_000);
      idleCam.getFrames().setLastWriteAt(50_000);
      liveCam.beginRtspWakeSession(50_000);
      liveCam.applyMotionTrigger(50_000, {reason: 'motion detected', ms: 60_000});

      startMediaTickers([liveCam, idleCam]);

      // Deliver a 6-frame TCP burst within 5ms: Frame 0 encodes immediately; Frames 1..5 queue without 33ms mid-tick
      const sample = Buffer.alloc(FRAME, 0x41);
      for (let i = 0; i < 6; i++) {
        sample[0] = 0x41 + i;
        handleDecodedRtspFrame(liveCam, sample, 50_000 + i);
      }
      assert.equal(liveWrites, 1, 'Frame 0 encodes immediately on burst arrival');
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 5, 'Frames 1..5 queue in liveFrames');

      // At +33ms: retired liveCatchupTimer must NOT fire mid-tick
      t.mock.timers.tick(33);
      assert.equal(liveWrites, 1, 'Retired 33ms liveCatchupTimer must not drain burst frames mid-tick');
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 5);

      // At +67ms (50_067): first video deadline drains 1 frame; 64ms audio deadline wrote 1 chunk
      t.mock.timers.tick(34);
      assert.equal(liveWrites, 2);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 4);
      assert.equal(audioWrites, 1);

      // Next two fractional steps (+66ms -> 50_133, +67ms -> 50_200) hit exact 200ms 5 fps idle boundary
      t.mock.timers.tick(66);
      assert.equal(liveWrites, 3);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 3);
      assert.equal(audioWrites, 2);
      assert.equal(idleWrites, 0);

      t.mock.timers.tick(67);
      assert.equal(liveWrites, 4);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 2);
      assert.equal(idleWrites, 1, '3 fractional video steps (67+66+67 = 200ms) must hit exact 5 fps idle boundary');

      // Drain remaining 2 burst frames and advance past 1.5s startup burst to measure 10s steady 50 / 150 frame counts
      t.mock.timers.tick(1800);
      const idleBefore10s = idleWrites;
      const liveBefore10s = liveWrites;
      const windowStart = Date.now();
      for (let i = 1; i <= 150; i++) {
        sample[0] = 0x50 + (i & 0x1f);
        handleDecodedRtspFrame(liveCam, sample, Date.now());
        const targetAt = windowStart + Math.round((i * 10_000) / 150);
        t.mock.timers.tick(targetAt - Date.now());
      }
      assert.equal(idleWrites - idleBefore10s, 50, 'Fractional video clock must write exact 50 idle frames over 10s');
      assert.equal(liveWrites - liveBefore10s, 150, 'Fractional video clock must write exact 150 live frames over 10s');

      // Sub-128ms audio slip (+80ms <= 2 * 64ms on CLOCK_REALTIME) catches up early instead of resetting deadline
      let wallOffsetMs = 0;
      const mockedDateNow = Date.now;
      Date.now = () => mockedDateNow() + wallOffsetMs;
      try {
        const audioBeforeSlip = audioWrites;
        wallOffsetMs = 80;
        t.mock.timers.tick(64);
        const afterSlipTick = audioWrites;
        assert.equal(afterSlipTick >= audioBeforeSlip + 1, true);
        t.mock.timers.tick(20);
        assert.equal(audioWrites, afterSlipTick + 1, 'Sub-128ms audio lag must schedule early catch-up (< 64ms)');

        // Forward (> +2x) and backward (< -2x) wallclock jumps reset deadlines cleanly without bursts or 500ms hangs
        wallOffsetMs += 500;
        t.mock.timers.tick(67);
        const audioAfterFwdJump = audioWrites;
        t.mock.timers.tick(10);
        assert.equal(audioWrites, audioAfterFwdJump, '>128ms forward clock jump must reset nextAudioDeadlineAt');

        wallOffsetMs -= 1000;
        t.mock.timers.tick(67);
        const audioAfterBackJump = audioWrites;
        t.mock.timers.tick(64);
        assert.equal(
          audioWrites,
          audioAfterBackJump + 1,
          '<-128ms backward clock jump must reset without stalling 500ms'
        );
      } finally {
        Date.now = mockedDateNow;
      }

      stopMediaTickers();
      stopMediaTickers();
      const liveAtStop = liveWrites;
      const audioAtStop = audioWrites;
      t.mock.timers.tick(500);
      assert.equal(liveWrites, liveAtStop, 'stopMediaTickers must cancel stepVideoTicker');
      assert.equal(audioWrites, audioAtStop, 'stopMediaTickers must cancel stepAudioTicker');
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

  it('keeps default buildEncoderArgs unchanged when trace is disabled and parses -progress chunks in place', () => {
    // Verify: TRACE_ENABLED === false adds 0 CLI arguments to buildEncoderArgs, and consumeEncoderProgressChunk
    // parses fragmented FFmpeg -progress blocks (frame, out_time_us, total_size, qTenths, dup/drop) in place.
    const {TRACE_ENABLED} = require('../../../src/trace');
    assert.equal(TRACE_ENABLED, false);

    const cam = new Camera({serial: 'T8161T0000000401', name: 'enc_args_untouched', mode: 'rtsp'});
    const defaultArgs = buildEncoderArgs(cam, '');
    assert.equal(defaultArgs.includes('-progress'), false);
    assert.equal(defaultArgs.includes('-stats_period'), false);
    assert.equal(defaultArgs[defaultArgs.length - 1].endsWith('/enc_args_untouched'), true);

    assert.equal(typeof createEncoderProgressState, 'function');
    assert.equal(typeof consumeEncoderProgressChunk, 'function');

    const state = createEncoderProgressState();
    /**
     * @type {Array<{
     *   frame: number,
     *   outTimeMs: number,
     *   totalSizeKB: number,
     *   qTenths: number,
     *   dupDropPacked: number,
     * }>}
     */
    const blocks = [];
    const rawProgress = Buffer.from(
      'frame=  15\r\n' +
        'fps=15.00\r\n' +
        'stream_0_0_q=23.4\r\n' +
        'bitrate= 128.0kbits/s\r\n' +
        'total_size=65536\r\n' +
        'out_time_us=1000400\r\n' +
        'dup_frames=3\r\n' +
        'drop_frames=1\r\n' +
        'progress=continue\r\n' +
        'frame=30\n' +
        'stream_0_0_q=-1.0\n' +
        'total_size=N/A\n' +
        'out_time_us=N/A\n' +
        'dup_frames=0\n' +
        'drop_frames=0\n' +
        'progress=end\n',
      'ascii'
    );
    const onBlock = (/** @type {typeof state} */ snap) => {
      blocks.push({
        frame: snap.frame,
        outTimeMs: snap.outTimeMs,
        totalSizeKB: snap.totalSizeKB,
        qTenths: snap.qTenths,
        dupDropPacked: snap.dupDropPacked,
      });
    };

    const secondBlockOffset = rawProgress.indexOf('frame=30');
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(0, 29), state, onBlock), 0);
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(29, secondBlockOffset), state, onBlock), 1);
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(secondBlockOffset), state, onBlock), 1);
    assert.deepEqual(blocks, [
      {
        frame: 15,
        outTimeMs: 1000,
        totalSizeKB: 64,
        qTenths: 234,
        dupDropPacked: ((3 << 16) | 1) >>> 0,
      },
      {
        frame: 30,
        outTimeMs: 0,
        totalSizeKB: 0,
        qTenths: -10,
        dupDropPacked: 0,
      },
    ]);
  });

  it(
    'emits ENC_STDIN_WRITE (interWriteDeltaUs/sceneTag/frameHash32), ENC_STDIN_DRAIN (blockedUs), ' +
      'AUDIO_TICK_OUT drift, ticker jitter, and ENC_STDERR when TRACE_ENABLED is true',
    async (t) => {
      // Verify: enabled trace records ENC_STDIN_WRITE interWriteDeltaUs/sceneTag/frameHash32/backpressured,
      // ENC_FRAME_SKIP, ENC_STDIN_DRAIN blockedUs, AUDIO_TICK_OUT audioMediaMs vs wallclock drift, and ENC_STDERR.
      const fs = require('node:fs');
      const path = require('node:path');
      const {EventEmitter} = require('node:events');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'enc-trace-unit-'));
      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
      const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
      process.env.BRIDGE_TRACE_DIR = traceDir;
      process.env.BRIDGE_TRACE_MODE = 'full';

      /** @type {typeof import('../../../src/trace')|null} */
      let isolatedTrace = null;
      /** @type {typeof import('../../../src/media/encoder')|null} */
      let isolatedEncoder = null;
      try {
        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const {renderCameraCards: isolatedRenderCards} =
          /** @type {typeof import('../../../src/overlay/card-renderer')} */ (
            require('../../../src/overlay/card-renderer')
          );
        isolatedEncoder = /** @type {typeof import('../../../src/media/encoder')} */ (
          require('../../../src/media/encoder')
        );

        assert.equal(isolatedTrace.TRACE_ENABLED, true);
        const {TRACE_EVENTS, TRACE_FLAGS, SCENE_TAGS, hashYuvFrame64} = isolatedTrace;

        let fakeNowMs = 50_000;
        t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: fakeNowMs});
        t.mock.method(performance, 'now', () => fakeNowMs);
        const advanceClock = (/** @type {number} */ deltaMs) => {
          fakeNowMs += deltaMs;
          t.mock.timers.tick(deltaMs);
        };

        const cleanSnap = Buffer.alloc(FRAME, 0x32);
        const cam = new IsolatedCamera(
          {
            serial: 'T8161T0000000402',
            name: 'trace_enc_cam',
            mode: 'p2p',
            card_theme: 'glance',
            card_position: 'bottom-left',
            card_show_on_live: true,
          },
          {frame: cleanSnap, lastSeen: '12:00'},
          isolatedRenderCards
        );
        assert.equal(cam.getFrames().setTraceCamId(4), true);

        const enabledArgs = isolatedEncoder.buildEncoderArgs(cam, '');
        assert.deepEqual(enabledArgs.slice(-4), ['-stats_period', '0.5', '-progress', 'pipe:4']);

        await isolatedTrace.initTraceSession([cam], {
          traceDir,
          mode: 'full',
          maxMb: 4,
          redact: 'default',
          autoProbes: false,
        });

        let backpressureNextWrite = false;
        /** @type {Uint8Array[]} */
        const writtenFrames = [];
        const fakeStdin = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write(/** @type {Uint8Array} */ chunk) {
            writtenFrames.push(Buffer.from(chunk));
            if (backpressureNextWrite) {
              this.writableNeedDrain = true;
              backpressureNextWrite = false;
            }
            return !this.writableNeedDrain;
          },
        });
        const fakeAudio = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
        });
        const fakeStderr = new EventEmitter();
        const fakeProgress = new EventEmitter();
        /** @type {import('node:child_process').StdioOptions|undefined} */
        let capturedStdio;
        const fakeEnc = /** @type {import('node:child_process').ChildProcess} */ (
          /** @type {unknown} */ (
            Object.assign(new EventEmitter(), {
              pid: 5100,
              exitCode: null,
              signalCode: null,
              stdin: fakeStdin,
              stderr: fakeStderr,
              stdio: [fakeStdin, null, fakeStderr, fakeAudio, fakeProgress],
              kill() {
                return true;
              },
            })
          )
        );
        isolatedEncoder.configureEncoderHooks({
          spawn: /** @type {typeof import('node:child_process').spawn} */ (
            /** @type {unknown} */ (
              (
                /** @type {string} */ _cmd,
                /** @type {readonly string[]} */ _args,
                /** @type {{ stdio?: import('node:child_process').StdioOptions }} */ opts
              ) => {
                capturedStdio = opts ? opts.stdio : undefined;
                return fakeEnc;
              }
            )
          ),
        });

        // 1. Spawn encoder -> writes initial CARD_ASLEEP frame (interWriteDeltaUs = 0)
        isolatedEncoder.startEncoder(cam);
        assert.equal(Array.isArray(capturedStdio) && capturedStdio[4] === 'pipe', true);

        // 2. Waiting for slot -> CARD_BUSY
        advanceClock(40);
        cam.getSession().setMotionUntil(Date.now() + 30_000);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        // 3. Begin P2P wake -> CARD_WAKING, then suppressLiveCard -> CARD_SUPPRESSED
        advanceClock(40);
        cam.beginSession('p2p', Date.now(), false);
        const activeSessionId = cam.getSession().getId();
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        advanceClock(40);
        cam.getCard().setLiveCardSuppressed(true);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());
        cam.getCard().setLiveCardSuppressed(false);

        // 4. Live frame with overlay (LIVE_CARD), sub-tick skip (ENC_FRAME_SKIP), then RAW_LIVE with backpressure
        advanceClock(40);
        cam.markP2pVideoPacketReceived(Date.now());
        const liveBuf1 = Buffer.alloc(FRAME, 0x54);
        cam.recordDecodedFrame(liveBuf1, liveBuf1, {now: Date.now(), lastSeenHm: '12:01'});
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        // Unaligned 5ms tick with no new frame -> skipped for pace (ENC_FRAME_SKIP)
        advanceClock(5);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        // Suppress live overlay -> writes RAW_LIVE at +25ms (25000 us) & backpressures stdin
        advanceClock(20);
        const liveBuf2 = Buffer.alloc(FRAME, 0x68);
        cam.recordDecodedFrame(liveBuf2, liveBuf2, {now: Date.now(), lastSeenHm: '12:01'});
        cam.getCard().setLiveCardSuppressed(true);
        backpressureNextWrite = true;
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());
        cam.getCard().setLiveCardSuppressed(false);

        // <50ms backpressured tick (+30ms) skips trace; >=50ms tick (+60ms) emits BACKPRESSURED | ANOMALY
        advanceClock(30);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());
        advanceClock(30);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        // Drain 135ms after RAW_LIVE write (+75ms more) -> ENC_STDIN_DRAIN records blockedUs = 135000
        fakeNowMs += 75;
        fakeStdin.writableNeedDrain = false;
        fakeStdin.emit('drain');

        // 5. Stale live frame (> 2000ms without fresh frame while gotVideo holds lastFrame) -> SNAPSHOT_FALLBACK
        fakeNowMs += 2100;
        t.mock.timers.setTime(fakeNowMs);
        isolatedEncoder.pushFrameToEncoder(cam, Date.now());

        // 6. Start media tickers: first 64ms tick emits SILENCE, then queue 3072B PCM and simulate +180ms clock slip
        isolatedEncoder.startMediaTickers([cam]);
        advanceClock(64);
        cam.appendAudioChunk(Buffer.alloc(AUDIO_CHUNK + 1024, 0x11), 32_000, 32_000);
        fakeNowMs += 180;
        advanceClock(64);

        // 7. Emit encoder -progress block on pipe:4 and Non-monotonic DTS warning on stderr
        fakeProgress.emit(
          'data',
          Buffer.from(
            'frame=42\nout_time_us=2800000\ntotal_size=131072\nstream_0_0_q=21.5\ndup_frames=2\ndrop_frames=1\n' +
              'progress=continue\n',
            'ascii'
          )
        );
        fakeStderr.emit(
          'data',
          Buffer.from(
            '   frame=   42 fps= 15 q=21.5 size=     128KiB time=00:00:02.80 bitrate= 374.5kbits/s\r' +
              '   size=     128KiB time=00:00:02.80 bitrate= 374.5kbits/s\n' +
              '[rtsp @ 0x100] Non-monotonic DTS in output stream 0:0; previous: 9000, current: 9000\n' +
              '[tcp @ 0x100] Connection to tcp://127.0.0.1:8554 failed: Connection refused\n' +
              'Error opening output file rtsp://127.0.0.1:8554/trace_enc_cam.\n' +
              'Error opening output files: Connection refused\n' +
              'Error opening input file pipe:0.\n' +
              '[out#0/rtsp @ 0x100] Error muxing a packet\n' +
              '[vost#0:0/libx264 @ 0x100] Error submitting a packet to the muxer\n' +
              '[vost#0:0/h264_vaapi @ 0x100] Could not open encoder before EOF\n' +
              '[vost#0:0/libx264 @ 0x100] Task finished with error code: -5 (Input/output error)\n' +
              '[out#0/rtsp @ 0x100] Terminating thread with return code 0 (success)\n' +
              'Conversion failed!\n',
            'utf8'
          )
        );

        isolatedEncoder.stopMediaTickers();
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
         *   v2: number,
         *   v3: number,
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
            v2: ebtrBuf.readInt32LE(off + 24),
            v3: ebtrBuf.readInt32LE(off + 28),
          });
        }

        const writeRecs = records
          .filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE)
          .map((r) => unpackEncStdinWriteRecord(r));
        assert.ok(writeRecs.length >= 7);
        assert.equal(writeRecs[0].interWriteDeltaUs, 0, 'First encoder frame write has 0 interWriteDeltaUs');
        assert.equal(writeRecs[0].sceneTag, SCENE_TAGS.CARD_ASLEEP);
        const expectedFrame0Hash = hashYuvFrame64(writtenFrames[0], W * H, new Int32Array(2));
        assert.equal(writeRecs[0].frameHash32, expectedFrame0Hash[0]);
        assert.equal(writeRecs[0].meanY, expectedFrame0Hash[1]);

        const observedTags = new Set(writeRecs.map((w) => w.sceneTag));
        for (const expectedTag of [
          SCENE_TAGS.CARD_ASLEEP,
          SCENE_TAGS.CARD_BUSY,
          SCENE_TAGS.CARD_WAKING,
          SCENE_TAGS.CARD_SUPPRESSED,
          SCENE_TAGS.LIVE_CARD,
          SCENE_TAGS.RAW_LIVE,
          SCENE_TAGS.SNAPSHOT_FALLBACK,
        ]) {
          assert.equal(observedTags.has(expectedTag), true, 'Expected sceneTag ' + expectedTag + ' in ENC_STDIN_WRITE');
        }

        const bpWrite = writeRecs.find((w) => w.backpressured);
        assert.ok(bpWrite, 'Expected backpressured ENC_STDIN_WRITE record');
        assert.equal(bpWrite.sceneTag, SCENE_TAGS.RAW_LIVE);
        assert.equal(bpWrite.interWriteDeltaUs, 25_000);
        assert.equal(bpWrite.sessionId, activeSessionId);

        const skipRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_FRAME_SKIP);
        const paceSkips = skipRecs.filter((r) => r.v3 === 3);
        const bpSkips = skipRecs.filter((r) => r.v3 === 1);
        assert.ok(paceSkips.length >= 1, 'Expected SKIP_REASON_PACE (3) on unaligned active tick');
        assert.equal(paceSkips[0].camId, 4);
        assert.equal(bpSkips.length, 1, 'Expected 1 >=50ms backpressure skip (30ms tick gated out)');
        assert.equal(bpSkips[0].camId, 4);
        assert.equal(
          bpSkips[0].flags,
          TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.ANOMALY,
          '>=50ms backpressure skip must stamp BACKPRESSURED | ANOMALY'
        );

        const drainRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN);
        assert.equal(drainRecs.length, 1);
        assert.equal(drainRecs[0].camId, 4);
        assert.equal(drainRecs[0].v0, 135_000, 'ENC_STDIN_DRAIN must record exact blockedUs (135000 us)');
        assert.ok((drainRecs[0].flags & TRACE_FLAGS.ANOMALY) !== 0);

        if (AUDIO) {
          const audioRecs = records.filter((r) => r.eventId === TRACE_EVENTS.AUDIO_TICK_OUT);
          assert.ok(audioRecs.length >= 2);
          const silentTick = audioRecs[0];
          assert.equal(silentTick.camId, 4);
          assert.ok((silentTick.flags & TRACE_FLAGS.SILENCE) !== 0);

          const pcmTick = audioRecs[audioRecs.length - 1];
          assert.equal(pcmTick.camId, 4);
          assert.equal((pcmTick.flags & TRACE_FLAGS.SILENCE) === 0, true, 'Real PCM tick must clear SILENCE flag');
          assert.equal(pcmTick.v3, 1024, 'AUDIO_TICK_OUT must report remaining queuedAudioBytes (1024)');
          assert.equal(pcmTick.v2, pcmTick.v0 - pcmTick.v1, 'driftMs must equal audioMediaMs - wallElapsedMs');
          assert.ok(pcmTick.v2 <= -180, 'AUDIO_TICK_OUT must capture negative audioMediaMs lag after clock slip');
        }

        const audioTickJitterRecs = records.filter((r) => r.eventId === TRACE_EVENTS.TICK_AUDIO);
        assert.ok(audioTickJitterRecs.length >= 2);
        assert.equal(audioTickJitterRecs[0].v0, 0);
        assert.equal(audioTickJitterRecs[1].v0, 180_000);
        assert.ok((audioTickJitterRecs[1].flags & TRACE_FLAGS.ANOMALY) !== 0);

        const progressRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_PROGRESS);
        assert.equal(progressRecs.length, 1);
        const unpackedProg = unpackEncProgressRecord(progressRecs[0]);
        assert.deepEqual(unpackedProg, {
          frame: 42,
          outTimeMs: 2800,
          totalSizeKB: 128,
          qTenths: 215,
          dupDropPacked: ((2 << 16) | 1) >>> 0,
          dupFrames: 2,
          dropFrames: 1,
        });

        const stderrRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDERR);
        assert.equal(stderrRecs.length, 2, 'Expected only root-cause ENC_STDERR lines without wrappers/boilerplate');
        assert.ok((stderrRecs[0].flags & TRACE_FLAGS.ANOMALY) !== 0);
        assert.equal((stderrRecs[1].flags & TRACE_FLAGS.ANOMALY) === 0, true);
        const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
        assert.equal(stringsText.includes('Non-monotonic DTS'), true);
        assert.equal(stringsText.includes('Connection refused'), true);
        assert.equal(stringsText.includes('Conversion failed'), false);
        assert.equal(stringsText.includes('Error opening'), false);
        assert.equal(stringsText.includes('Task finished with error code'), false);
        assert.equal(stringsText.includes('Terminating thread'), false);
        assert.equal(stringsText.includes('Error muxing a packet'), false);
        assert.equal(stringsText.includes('Could not open encoder before EOF'), false);
        assert.equal(stringsText.includes('bitrate='), false);
      } finally {
        if (isolatedEncoder) {
          isolatedEncoder.stopMediaTickers();
          isolatedEncoder.configureEncoderHooks({spawn: null});
        }
        if (isolatedTrace) {
          await isolatedTrace.closeTraceSession();
        }
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) {
            delete require.cache[key];
          }
        }
        for (const [key, mod] of savedCache) {
          require.cache[key] = mod;
        }
        if (prevTraceDir === undefined) {
          delete process.env.BRIDGE_TRACE_DIR;
        } else {
          process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        }
        if (prevTraceMode === undefined) {
          delete process.env.BRIDGE_TRACE_MODE;
        } else {
          process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        }
        fs.rmSync(traceDir, {recursive: true, force: true});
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
    const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
    /** @type {Array<[string, NodeModule]>} */
    const savedCache = [];
    for (const [key, mod] of Object.entries(require.cache)) {
      if (key.startsWith(srcPrefix) && mod) {
        savedCache.push([key, mod]);
        delete require.cache[key];
      }
    }
    const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
    const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
    process.env.BRIDGE_TRACE_DIR = traceDir;
    process.env.BRIDGE_TRACE_MODE = 'full';

    /** @type {typeof import('../../../src/trace')|null} */
    let isolatedTrace = null;
    /** @type {typeof import('../../../src/media/encoder')|null} */
    let isolatedEncoder = null;
    /** @type {import('node:child_process').ChildProcess|null} */
    let spawnedRealEnc = null;
    try {
      isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
      const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
        require('../../../src/domain/camera')
      );
      const {renderCameraCards: isolatedRenderCards} =
        /** @type {typeof import('../../../src/overlay/card-renderer')} */ (
          require('../../../src/overlay/card-renderer')
        );
      const isolatedDecoder = /** @type {typeof import('../../../src/media/decoder')} */ (
        require('../../../src/media/decoder')
      );
      isolatedEncoder = /** @type {typeof import('../../../src/media/encoder')} */ (
        require('../../../src/media/encoder')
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
        false,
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
      /** @type {Array<{ eventId: number, camId: number, flags: number, corrId: number, v0: number, v1: number }>} */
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
      for (const key of Object.keys(require.cache)) {
        if (key.startsWith(srcPrefix)) {
          delete require.cache[key];
        }
      }
      for (const [key, mod] of savedCache) {
        require.cache[key] = mod;
      }
      if (prevTraceDir === undefined) {
        delete process.env.BRIDGE_TRACE_DIR;
      } else {
        process.env.BRIDGE_TRACE_DIR = prevTraceDir;
      }
      if (prevTraceMode === undefined) {
        delete process.env.BRIDGE_TRACE_MODE;
      } else {
        process.env.BRIDGE_TRACE_MODE = prevTraceMode;
      }
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });

  it(
    'falls back across real FFmpeg h264_vaapi VBR -> QP 24 -> software libx264 (<5s exits) ' +
      'and publishes 15 fps CFR RTSP + unbatched AAC RTP with 0 Non-monotonic DTS',
    async () => {
      // Verify: when BRIDGE_HWACCEL=vaapi, <5s VBR rate-control rejection latches vaapiCqpFallback=true, logs WARN,
      // and restarts with -qp 24 after 1s; a second <5s failure disables hwaccel -> libx264, which streams 15 fps CFR
      // SPS VUI (1/30, fix=1) and 1-frame RFC 3640 AAC RTP with 0 Non-monotonic DTS.
      const path = require('node:path');
      const net = require('node:net');
      const {spawn: realSpawn, spawnSync} = require('node:child_process');
      const {setTimeout: delay} = require('node:timers/promises');

      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevHwaccel = process.env.BRIDGE_HWACCEL;
      const prevHwDevice = process.env.BRIDGE_HWACCEL_DEVICE;
      process.env.BRIDGE_HWACCEL = 'vaapi';
      process.env.BRIDGE_HWACCEL_DEVICE = __filename;

      /** @type {Array<{ args: string[], proc: import('node:child_process').ChildProcess }>} */
      const spawned = [];
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      /** @type {number[]} */
      const videoRtpTs = [];
      /** @type {number[]} */
      const audioAuHdrBits = [];
      /** @type {Buffer[]} */
      const videoNals = [];
      let announceSdp = '';
      let videoCh = 0;
      let audioCh = 2;
      let markRecord = () => {};
      const recordReady = new Promise((resolve) => {
        markRecord = () => resolve(undefined);
      });

      const sink = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('error', () => {});
        let buf = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            if (buf[0] === 0x24) {
              if (buf.length < 4) break;
              const ch = buf[1];
              const len = buf.readUInt16BE(2);
              if (buf.length < 4 + len) break;
              const rtp = buf.subarray(4, 4 + len);
              buf = buf.subarray(4 + len);
              if (ch === videoCh && rtp.length > 12) {
                const payload = rtp.subarray(12);
                const nalType = payload[0] & 0x1f;
                if (nalType >= 1 && nalType <= 23 && videoNals.length < 4) {
                  videoNals.push(Buffer.from(payload));
                }
                if ((rtp[1] & 0x80) !== 0) {
                  videoRtpTs.push(rtp.readUInt32BE(4));
                }
              } else if (ch === audioCh && rtp.length >= 16) {
                audioAuHdrBits.push(rtp.readUInt16BE(12));
              }
            } else {
              const end = buf.indexOf('\r\n\r\n');
              if (end < 0) break;
              const lines = buf.subarray(0, end).toString('utf8').split('\r\n');
              const [method, uri] = (lines[0] || '').split(' ');
              const cseq = (((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1') + '').trim();
              const cl = lines.find((l) => /^content-length:/i.test(l));
              const bodyLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
              if (buf.length < end + 4 + bodyLen) break;
              const body = buf.subarray(end + 4, end + 4 + bodyLen).toString('utf8');
              buf = buf.subarray(end + 4 + bodyLen);
              if (method === 'ANNOUNCE') announceSdp = body;
              if (method === 'SETUP') {
                const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                const m = tr.match(/interleaved=(\d+-\d+)/i);
                const inter = m ? m[1] : '0-1';
                if ((uri || '').includes('streamid=0')) videoCh = Number(inter.split('-')[0]);
                if ((uri || '').includes('streamid=1')) audioCh = Number(inter.split('-')[0]);
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' +
                    cseq +
                    '\r\nSession: 5\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 5\r\n\r\n');
                if (method === 'RECORD') markRecord();
              }
            }
          }
        });
      });

      const port = await new Promise((resolve, reject) => {
        sink.once('error', reject);
        sink.listen(0, '127.0.0.1', () => {
          const addr = sink.address();
          resolve(addr && typeof addr === 'object' ? addr.port : 0);
        });
      });

      /** @type {typeof import('../../../src/media/encoder')|null} */
      let isolatedEncoder = null;
      /** @type {typeof import('../../../src/logger')|null} */
      let isolatedLogger = null;
      /** @type {(() => void)|null} */
      let restoreWarn = null;
      /** @type {string[]} */
      const warnMessages = [];
      /** @type {import('../../../src/domain/camera').Camera|null} */
      let fallbackCam = null;
      let swStderr = '';

      try {
        isolatedLogger = /** @type {typeof import('../../../src/logger')} */ (require('../../../src/logger'));
        const origWarn = isolatedLogger.log.warn;
        isolatedLogger.log.warn = (_scope, ...parts) => {
          warnMessages.push(parts.join(' '));
        };
        restoreWarn = () => {
          if (isolatedLogger) {
            isolatedLogger.log.warn = origWarn;
          }
        };

        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const {renderCameraCards: isolatedRenderCards} =
          /** @type {typeof import('../../../src/overlay/card-renderer')} */ (
            require('../../../src/overlay/card-renderer')
          );
        isolatedEncoder = /** @type {typeof import('../../../src/media/encoder')} */ (
          require('../../../src/media/encoder')
        );

        const cam = new IsolatedCamera(
          {serial: 'SN0000000505', name: 'vaapi_fallback_cam', mode: 'rtsp', card_show_on_live: false},
          {frame: Buffer.alloc(FRAME, 0x24), lastSeen: '12:00'},
          isolatedRenderCards
        );
        fallbackCam = cam;

        isolatedEncoder.configureEncoderHooks({
          isShuttingDown: () => false,
          spawn: /** @type {typeof import('node:child_process').spawn} */ (
            /** @type {unknown} */ (
              (
                /** @type {string} */ cmd,
                /** @type {readonly string[]} */ args,
                /** @type {import('node:child_process').SpawnOptions} */ opts
              ) => {
                const origArgs = [...args];
                const patched = [...args];
                patched[patched.length - 1] = 'rtsp://127.0.0.1:' + port + '/vaapi_fallback_cam';
                if (patched.includes('-rc_mode')) {
                  // Trigger a real FFmpeg h264_vaapi rc_mode rate-control rejection at ost_add before hwdevice open
                  const hwInitIdx = patched.indexOf('-init_hw_device');
                  if (hwInitIdx !== -1) {
                    patched.splice(hwInitIdx, 4);
                  }
                  const vfIdx = patched.indexOf('-vf');
                  if (vfIdx !== -1) {
                    patched[vfIdx + 1] = patched[vfIdx + 1].replace(',format=nv12,hwupload', ',format=vaapi');
                  }
                  patched[patched.indexOf('-rc_mode') + 1] = 'UNSUPPORTED_VBR';
                } else if (patched.includes('h264_vaapi')) {
                  // Tier 2 (-qp 24): point init_hw_device at a non-DRM node so real FFmpeg fails VAAPI initialization
                  const hwInitIdx = patched.indexOf('-init_hw_device');
                  if (hwInitIdx !== -1) {
                    patched[hwInitIdx + 1] = 'vaapi=va:/nonexistent/dri/renderD999';
                  }
                }
                const proc = realSpawn(cmd, patched, opts);
                if (origArgs.includes('libx264') && proc.stderr) {
                  proc.stderr.on('data', (d) => {
                    swStderr += String(d);
                  });
                }
                spawned.push({args: origArgs, proc});
                return proc;
              }
            )
          ),
        });

        isolatedEncoder.startEncoder(cam);
        isolatedEncoder.startMediaTickers([cam]);

        // Wait for Tier 1 (vaapi VBR) -> 1s -> Tier 2 (vaapi -qp 24) -> 1s -> Tier 3 (libx264) RTSP RECORD
        const fallbackDeadline = Date.now() + 3800;
        while (spawned.length < 3 && Date.now() < fallbackDeadline) {
          await delay(40);
        }
        assert.equal(spawned.length, 3, 'Expected VBR -> QP 24 -> libx264 three-stage spawn sequence');

        // Stage 1: h264_vaapi with VBR 2500k/3500k
        assert.equal(spawned[0].args.includes('h264_vaapi'), true);
        assert.equal(spawned[0].args[spawned[0].args.indexOf('-rc_mode') + 1], 'VBR');
        assert.equal(spawned[0].args[spawned[0].args.indexOf('-b:v') + 1], '2500k');
        assert.equal(spawned[0].args[spawned[0].args.indexOf('-maxrate') + 1], '3500k');
        assert.equal(spawned[0].args[spawned[0].args.indexOf('-bufsize') + 1], '3500k');

        // Stage 2: h264_vaapi with Constant QP (-qp 24)
        assert.equal(spawned[1].args.includes('h264_vaapi'), true);
        assert.equal(spawned[1].args[spawned[1].args.indexOf('-qp') + 1], '24');
        assert.equal(spawned[1].args.includes('-rc_mode'), false);

        // Stage 3: software libx264 CFR
        assert.equal(spawned[2].args.includes('libx264'), true);
        assert.equal(spawned[2].args.includes('-x264-params'), false);
        assert.equal(cam.toStatusSummary().encoder.codec, 'libx264');
        assert.equal(cam.toStatusSummary().encoder.hwaccel_fallback, true);
        assert.equal(warnMessages.length >= 2, true, 'Expected WARN logs for VBR->QP24 and QP24->libx264 fallbacks');

        await Promise.race([recordReady, delay(2000)]);
        // Stream 400ms of 5 fps idle via startMediaTickers, then wake into 15 fps live frames
        await delay(420);
        const wakeNow = Date.now();
        cam.beginRtspWakeSession(wakeNow);
        cam.applyMotionTrigger(wakeNow, {reason: 'motion detected', ms: 60_000});
        const liveBuf = Buffer.alloc(FRAME, 0x52);
        for (let i = 0; i < 8; i++) {
          await delay(67);
          liveBuf[0] = 0x52 + i;
          cam.recordDecodedFrame(liveBuf, liveBuf, {now: Date.now(), lastSeenHm: '12:05'});
          isolatedEncoder.pushFrameToEncoder(cam, Date.now());
        }
        await delay(200);

        isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
        isolatedEncoder.stopMediaTickers();
        const swProc = spawned[2].proc;
        if (swProc.stdin) swProc.stdin.end();
        const audIn = swProc.stdio ? swProc.stdio[3] : null;
        if (audIn && 'end' in audIn && typeof audIn.end === 'function') audIn.end();
        await Promise.race([new Promise((r) => swProc.once('close', r)), delay(1500)]);

        assert.equal((swStderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Expected 0 Non-monotonic DTS');
        assert.equal(videoRtpTs.length >= 10, true, 'Expected >=10 RTP video packets on fallback libx264 stream');
        for (let i = 1; i < videoRtpTs.length; i++) {
          assert.equal((videoRtpTs[i] - videoRtpTs[i - 1]) >>> 0, 6000);
        }
        assert.equal(audioAuHdrBits.length >= 8, true);
        assert.equal(
          audioAuHdrBits.every((bits) => bits === 16),
          true
        );

        const sprop = /sprop-parameter-sets=([A-Za-z0-9+/=]+),([A-Za-z0-9+/=]+)/.exec(announceSdp);
        assert.ok(sprop);
        const sc = Buffer.from([0, 0, 0, 1]);
        const traceOut = spawnSync(
          'ffmpeg',
          ['-hide_banner', '-f', 'h264', '-i', 'pipe:0', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'],
          {
            input: Buffer.concat([
              sc,
              Buffer.from(sprop[1], 'base64'),
              sc,
              Buffer.from(sprop[2], 'base64'),
              ...videoNals.flatMap((n) => [sc, n]),
            ]),
            encoding: 'utf8',
          }
        );
        assert.match(traceOut.stderr, /num_units_in_tick\s+[01]+\s*=\s*1\b/);
        assert.match(traceOut.stderr, /time_scale\s+[01]+\s*=\s*30\b/);
        assert.match(traceOut.stderr, /fixed_frame_rate_flag\s+1\s*=\s*1\b/);
      } finally {
        if (isolatedEncoder) {
          isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
          isolatedEncoder.stopMediaTickers();
          if (fallbackCam) {
            isolatedEncoder.stopEncoder(fallbackCam);
          }
        }
        for (const entry of spawned) {
          if (entry.proc.exitCode === null) entry.proc.kill('SIGKILL');
        }
        await Promise.all(
          spawned.map((entry) =>
            entry.proc.exitCode !== null ? Promise.resolve() : new Promise((r) => entry.proc.once('close', r))
          )
        );
        if (isolatedEncoder) {
          isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
        }
        if (restoreWarn) restoreWarn();
        for (const s of sockets) s.destroy();
        sink.close();
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) delete require.cache[key];
        }
        for (const [key, mod] of savedCache) {
          require.cache[key] = mod;
        }
        if (prevHwaccel === undefined) delete process.env.BRIDGE_HWACCEL;
        else process.env.BRIDGE_HWACCEL = prevHwaccel;
        if (prevHwDevice === undefined) delete process.env.BRIDGE_HWACCEL_DEVICE;
        else process.env.BRIDGE_HWACCEL_DEVICE = prevHwDevice;
      }
    }
  );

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
      const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'enc-rt68-noise-'));
      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
      const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
      process.env.BRIDGE_TRACE_DIR = traceDir;
      process.env.BRIDGE_TRACE_MODE = 'full';

      /** @type {typeof import('../../../src/trace')|null} */
      let isolatedTrace = null;
      /** @type {typeof import('../../../src/media/encoder')|null} */
      let isolatedEncoder = null;

      try {
        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const {renderCameraCards: isolatedRenderCards} =
          /** @type {typeof import('../../../src/overlay/card-renderer')} */ (
            require('../../../src/overlay/card-renderer')
          );
        isolatedEncoder = /** @type {typeof import('../../../src/media/encoder')} */ (
          require('../../../src/media/encoder')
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
        // Mark download finished with 0 buffered frames left -> subsequent hold write at +250ms (< 2000ms fresh age)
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
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) delete require.cache[key];
        }
        for (const [key, mod] of savedCache) require.cache[key] = mod;
        if (prevTraceDir === undefined) delete process.env.BRIDGE_TRACE_DIR;
        else process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        if (prevTraceMode === undefined) delete process.env.BRIDGE_TRACE_MODE;
        else process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );
});
