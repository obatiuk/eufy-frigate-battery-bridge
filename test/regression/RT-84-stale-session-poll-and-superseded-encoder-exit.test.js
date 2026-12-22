// Regression: RT-84 stale session housekeeping polls, superseded encoder exit handling, and bounded clip queue.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-84: Stale Session Housekeeping Polls, Superseded Encoder Exit & Bounded Clip Queue
 * (docs/regression/RT-84-stale-session-poll-and-superseded-encoder-exit.md).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {FRAME} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {BackfillState} = require('../../src/domain/camera/backfill-state');
const {log} = require('../../src/infra/logger');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureEncoderHooks, pushFrameToEncoder, startEncoder, stopEncoder} = require('../../src/media/encoder');
const {runHousekeepingTick} = require('../../src/session/housekeeping');
const {stop} = require('../../src/session/wake');
const orchestrator = require('../../src/session');

describe('RT-84: Stale session polls, superseded encoder exits, and bounded clip queue', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    configureEncoderHooks({spawn: null, isShuttingDown: () => false});
  });

  it('RT-84: guards stale housekeeping polls, superseded encoder stderr.close, and caps clipQueue at 64', async (t) => {
    // Regression: Session 1 slow isFrigateCameraIdle replies must not touch Session 2 extendCheckInFlight/hold/state,
    // delayed stderr.close from superseded enc1 must leave enc2 drainTimer active, and clipQueue must never exceed 64.
    const t0 = 1_890_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: t0});

    // (a) Stale Session 1 isFrigateCameraIdle replies during Session 2.
    const holdCam = new Camera({
      serial: 'SN0000000844',
      name: 'rt84_hold_cam',
      mode: 'p2p',
      hold_secs: 30,
      startup_snapshot: false,
    });
    const sleepCam = new Camera({
      serial: 'SN0000000845',
      name: 'rt84_sleep_cam',
      mode: 'p2p',
      hold_secs: 60,
      idle_timeout_secs: 15,
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator(
      [holdCam, sleepCam],
      new Map([
        [holdCam.getSerial(), holdCam],
        [sleepCam.getSerial(), sleepCam],
      ]),
      () => false,
      buildRealSessionPorts()
    );

    /** @type {Array<(events: Array<Record<string, unknown>>) => void>} */
    const replies = [];
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      (url) => {
        if (!String(url).includes('/api/events')) {
          return Promise.resolve(
            /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {cameras: {}};
                },
                async text() {
                  return '';
                },
              })
            )
          );
        }
        return new Promise((resolve) => {
          replies.push((events) =>
            resolve(
              /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return events;
                  },
                })
              )
            )
          );
        });
      }
    );

    try {
      const frameBuf = Buffer.alloc(FRAME, 0x22);
      holdCam.beginSession('p2p', t0, true);
      holdCam.getSession().setGotVideo(true);
      holdCam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 30_000);
      holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 28_500, lastSeenHm: '04:00'});
      t.mock.timers.setTime(t0 + 29_500);
      runHousekeepingTick(t0 + 29_500);
      assert.equal(replies.length, 1);

      stop(holdCam, 'preempt', {initiator: 'bridge'});
      const t1 = t0 + 30_000;
      t.mock.timers.setTime(t1);
      holdCam.beginSession('p2p', t1, true);
      holdCam.queueEventBackfill(t1, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: false,
      });
      holdCam.getSession().setGotVideo(true);
      holdCam
        .getSession()
        .getHold()
        .setMotionUntil(t1 + 30_000);
      holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: t1 + 28_500, lastSeenHm: '04:01'});
      t.mock.timers.setTime(t1 + 29_500);
      runHousekeepingTick(t1 + 29_500);
      assert.equal(replies.length, 2);
      assert.notEqual(holdCam.getBackfill().getPendingJob(), null);

      replies[0]([{id: 's1-obj', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null}]);
      await flushAsync(6);
      assert.equal(holdCam.isExtendCheckInFlight(), true);
      assert.equal(holdCam.getMotionUntil(), t1 + 30_000);
      assert.equal(holdCam.hasInProgressFrigateObject(t0 + 29_500), false);
      assert.equal(holdCam.frigateActivity.hasSawObject(), false);
      assert.notEqual(holdCam.getBackfill().getPendingJob(), null);
      replies[1]([]);
      await flushAsync(6);
      assert.equal(holdCam.isExtendCheckInFlight(), false);

      const sBase = t1 + 60_000;
      replies.length = 0;
      t.mock.timers.setTime(sBase);
      sleepCam.beginSession('p2p', sBase, true);
      sleepCam.applyMotionTrigger(sBase, {reason: 'motion detected', ms: 60_000});
      sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: sBase + 1_000, lastSeenHm: '04:02'});
      sleepCam
        .getSession()
        .getHold()
        .recordMotionCleared(sBase + 12_000);
      t.mock.timers.setTime(sBase + 20_000);
      runHousekeepingTick(sBase + 20_000);
      assert.equal(replies.length, 1);

      stop(sleepCam, 'preempt', {initiator: 'bridge'});
      const s2Start = sBase + 21_000;
      t.mock.timers.setTime(s2Start);
      sleepCam.beginSession('p2p', s2Start, true);
      sleepCam.applyMotionTrigger(s2Start, {reason: 'motion detected', ms: 60_000});
      sleepCam.queueEventBackfill(s2Start, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: false,
      });
      sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: s2Start + 1_000, lastSeenHm: '04:03'});
      sleepCam
        .getSession()
        .getHold()
        .recordMotionCleared(s2Start + 12_000);
      t.mock.timers.setTime(s2Start + 18_000);
      assert.notEqual(sleepCam.getBackfill().getPendingJob(), null);

      replies[0]([
        {id: 's1-sleep-obj', label: 'person', data: {type: 'object'}, start_time: sBase / 1000, end_time: null},
      ]);
      await flushAsync(6);
      assert.equal(sleepCam.isSessionActive(), true);
      assert.equal(sleepCam.hasInProgressFrigateObject(s2Start + 18_000), false);
      assert.equal(sleepCam.frigateActivity.hasSawObject(), false);
      assert.notEqual(sleepCam.getBackfill().getPendingJob(), null);
    } finally {
      global.fetch = origFetch;
      stop(holdCam, 'cleanup', {initiator: 'bridge'});
      stop(sleepCam, 'cleanup', {initiator: 'bridge'});
    }

    // (b) Delayed stderr.close from superseded encoder leaves replacement encoder drainTimer active.
    const encCam = new Camera(
      {serial: 'SN0000000846', name: 'rt84_enc_cam', mode: 'backfill', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '04:00'},
      renderCameraCards
    );
    const makeProc = (/** @type {number} */ pid) => {
      /** @type {number[]} */
      const bytes = [];
      const stdin = Object.assign(new EventEmitter(), {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          bytes.push(chunk[0]);
          return Boolean(chunk.length);
        },
      });
      const stderr = Object.assign(new EventEmitter(), {readableEnded: false, destroyed: false});
      return Object.assign(new EventEmitter(), {
        pid,
        exitCode: null,
        signalCode: null,
        stdin,
        stderr,
        stdio: [stdin, null, stderr, null],
        bytes,
        kill() {
          return true;
        },
      });
    };
    const enc1 = makeProc(8401);
    const enc2 = makeProc(8402);
    const procs = [enc1, enc2];
    configureEncoderHooks({
      isShuttingDown: () => false,
      spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => procs.shift())),
    });
    startEncoder(encCam);
    enc1.emit('exit', 1);
    encCam.getFrames().detachEncoderIfMatch(enc1);
    startEncoder(encCam);
    t.mock.timers.tick(100);
    encCam.beginBackfillDownload(
      {
        storagePath: '/zx/rt84.zxvideo',
        cipherId: 1,
        clipMs: Date.now() - 5000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      Date.now()
    );
    encCam.markP2pVideoPacketReceived(Date.now(), 15);
    const origWrite = enc2.stdin.write.bind(enc2.stdin);
    enc2.stdin.write = (/** @type {Uint8Array} */ chunk) => {
      enc2.stdin.writableNeedDrain = true;
      origWrite(chunk);
      return false;
    };
    const f0 = Buffer.alloc(FRAME, 0x81);
    const f1 = Buffer.alloc(FRAME, 0x82);
    encCam.recordDecodedFrame(f0, f0, {now: Date.now(), lastSeenHm: '04:00'});
    pushFrameToEncoder(encCam, Date.now());
    enc2.stdin.write = origWrite;
    const afterF0 = enc2.bytes.length;
    encCam.bufferDownloadFrame(f1, 100);
    t.mock.timers.tick(2);
    enc2.stdin.writableNeedDrain = false;
    enc2.stdin.emit('drain');
    enc1.stderr.readableEnded = true;
    enc1.stderr.emit('close');
    t.mock.timers.tick(65);
    assert.equal(enc2.bytes.length, afterF0 + 1);
    assert.equal(enc2.bytes[enc2.bytes.length - 1], 0x82);
    stopEncoder(encCam);

    // (c) BackfillState.clipQueue hard cap at 64.
    const bf = new BackfillState({
      name: 'rt84_bf_cam',
      priority: 100,
      holdMs: 30000,
      alwaysBackfill: true,
      backfillDownloads: true,
    });
    bf.queueEvent(1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    try {
      for (let i = 0; i < 70; i++) {
        bf.tryMatchCandidate({
          devSn: 'SN0000000847',
          storagePath: '/rt84_clip_' + i + '.zxvideo',
          cipherId: i + 1,
          clipMs: 1000 + i * 1000,
        });
      }
    } finally {
      log.warn = origWarn;
    }
    const bfJob = bf.getPendingJob();
    assert.ok(bfJob);
    assert.equal(bf.clipQueue.length, 64);
    assert.equal(bf.clip?.storagePath, '/rt84_clip_6.zxvideo');
    assert.deepEqual(
      bfJob.getMatchedClipPaths(),
      bf.clipQueue.map((c) => c.storagePath)
    );
    assert.equal(warnings.length, 6);
    let nextClip = bf.getNextClip();
    let drained = 0;
    while (nextClip) {
      bf.prepareDownload(nextClip, 100_000 + drained * 1000);
      bf.finalizeDownloadEnd(100_500 + drained * 1000, true, false);
      drained += 1;
      nextClip = bf.getNextClip();
    }
    assert.equal(drained, 64);
    assert.equal(bfJob.hasMatchedClips(), false);
    assert.equal(bfJob.getState(), 'completed');
  });
});
