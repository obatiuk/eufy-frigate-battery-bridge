// Verify: Encoder frame selection, live/idle/backfill pacing, and stdin backpressure guard
// in src/media/encoder/frame-pump.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for encoder frame selection, pacing, and backpressure guard (src/media/encoder/frame-pump.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {FRAME, IDLE_FPS, LIVE_FPS} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
} = require('../../../../src/media/encoder/frame-pump');

describe('Encoder Frame Pump (src/media/encoder/frame-pump.js)', () => {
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
    cam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 30000);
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
    'skips unwritable encoder stdin, advances download and live burst queues, bursts only non-live ' +
      'changes, and composites overlays',
    () => {
      // Verify: pushFrameToEncoder returns early when stdin is missing/unwritable, consumes queued download and live
      // frames at LIVE_FPS pacing, triggers keyframe burst only on non-live state changes, and calls
      // renderLiveFrameWithCard when live or dynamic overlays are active.
      const t0 = Date.now() + 5000;
      const idleCam = new Camera(
        {serial: 'T8161T0000000061', name: 'unwritable_cam', mode: 'p2p', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      pushFrameToEncoder(idleCam, t0);
      assert.equal(idleCam.getFrames().getLastSentFrame(), null);

      let writes = 0;
      idleCam.attachEncoder(
        {
          stdin: {
            writable: false,
            writableNeedDrain: false,
            write() {
              writes++;
            },
          },
        },
        t0
      );
      pushFrameToEncoder(idleCam, t0 + 500);
      assert.equal(writes, 0, 'Must return early when encoder stdin is not writable');

      // Non-live state change triggers keyframe burst; live frame change does not.
      const writtenBytes = [];
      /** @type {Array<Uint8Array>} */
      const writtenBufs = [];
      idleCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ chunk) {
              writtenBytes.push(chunk[0]);
              writtenBufs.push(chunk);
            },
          },
        },
        t0
      );
      pushFrameToEncoder(idleCam, t0 + 100);
      assert.equal(idleCam.getFrames().isInKeyframeBurst(t0 + 110), true);

      // Live burst queue dispatch advances buffered live frames at 15 fps pacing without starting a burst.
      const liveCam = new Camera(
        {serial: 'T8161T0000000062', name: 'live_pump_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x10), lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {number[]} */
      const liveWritten = [];
      liveCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ chunk) {
              liveWritten.push(chunk[0]);
            },
          },
        },
        t0
      );
      liveCam.beginSession('rtsp', t0, false);
      const liveAt = t0 + 10_000;
      liveCam.markRtspFrameReceived(liveAt);
      const live0 = Buffer.alloc(FRAME, 0x41);
      const live1 = Buffer.alloc(FRAME, 0x42);
      liveCam.recordDecodedFrame(live0, live0, {now: liveAt, lastSeenHm: '12:00'});
      pushFrameToEncoder(liveCam, liveAt);
      assert.equal(liveCam.getFrames().isInKeyframeBurst(liveAt + 5), false);
      assert.equal(liveCam.bufferLiveFrame(live1, liveAt + 10), true);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 1);
      pushFrameToEncoder(liveCam, liveAt + 67);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 0);
      assert.deepEqual(liveWritten, [0x41, 0x42]);

      // Download playback queue dispatch advances buffered backfill frames.
      const bfCam = new Camera(
        {serial: 'T8214T0000000063', name: 'bf_pump_cam', mode: 'backfill', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x12), lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {number[]} */
      const bfWritten = [];
      bfCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ chunk) {
              bfWritten.push(chunk[0]);
            },
          },
        },
        t0
      );
      bfCam.beginBackfillDownload(
        {storagePath: '/zx/pump.zxvideo', cipherId: 0, event: 'motion', personName: '', reason: 'motion'},
        t0
      );
      const bf0 = Buffer.alloc(FRAME, 0x51);
      const bf1 = Buffer.alloc(FRAME, 0x52);
      bfCam.recordDecodedFrame(bf0, bf0, {now: t0, lastSeenHm: '12:00'});
      pushFrameToEncoder(bfCam, t0);
      bfCam.bufferDownloadFrame(bf1, 100);
      pushFrameToEncoder(bfCam, t0 + 3200);
      assert.equal(bfCam.getBackfill().getPlayback().getBufferedFrames().length, 0);
      assert.deepEqual(bfWritten, [0x51, 0x52]);

      // Live overlay and dynamic HUD overlay invoke renderLiveFrameWithCard without mutating source frame.
      const rawLive = Buffer.alloc(FRAME, 0x40);
      const overlayCam = new Camera(
        {serial: 'T8161T0000000064', name: 'overlay_pump_cam', card_theme: 'glance', card_show_on_live: true},
        {frame: rawLive, lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {Uint8Array[]} */
      const overlayWrites = [];
      overlayCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ chunk) {
              overlayWrites.push(chunk);
            },
          },
        },
        t0
      );
      overlayCam.beginSession('p2p', t0, false);
      overlayCam.recordDecodedFrame(rawLive, rawLive, {now: t0, lastSeenHm: '12:00'});
      pushFrameToEncoder(overlayCam, t0);
      assert.equal(overlayWrites.length, 1);
      assert.notEqual(overlayWrites[0], rawLive);
      assert.equal(rawLive[0], 0x40);

      const hudCam = new Camera(
        {serial: 'T8161T0000000065', name: 'hud_pump_cam', card_theme: 'hud', card_show_on_live: false},
        {frame: rawLive, lastSeen: '12:00'},
        renderCameraCards
      );
      /** @type {Uint8Array[]} */
      const hudWrites = [];
      hudCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ chunk) {
              hudWrites.push(chunk);
            },
          },
        },
        t0
      );
      pushFrameToEncoder(hudCam, t0);
      assert.equal(hudWrites.length, 1);
      assert.notEqual(hudWrites[0], hudCam.getAsleepCardBuffer());
    }
  );
});
