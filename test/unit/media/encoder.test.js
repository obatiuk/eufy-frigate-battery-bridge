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
const {
  buildEncoderArgs,
  configureEncoderHooks,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  seedOfflineCameraSnapshot,
  stopEncoder,
} = require('../../../src/media/encoder');

afterEach(() => {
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

  it('starts and stops periodic video and audio media tickers cleanly via stopMediaTickers', () => {
    // Verify startMediaTickers stores unref'd interval handles and stopMediaTickers clears them idempotently.
    const encoderMod = require('../../../src/media/encoder');
    assert.equal(typeof encoderMod.stopMediaTickers, 'function');
    encoderMod.startMediaTickers([]);
    encoderMod.stopMediaTickers();
    encoderMod.stopMediaTickers();
  });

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
});
