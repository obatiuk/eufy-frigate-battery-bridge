// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-12`: Default `end_early: true` Clean End, `RTSP` Clip Continuation,
 * `end_early: false` Re-Wake & Session Caps (docs/acceptance/AT-12.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-12.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('./helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {runHousekeepingTick, stop} = require('../../src/session');

describe('Locked Acceptance Criterion AT-12 (docs/acceptance/AT-12.md)', () => {
  it(
    'AT-12: Defaults to end_early=true (30s live / 20s backfill) with clean post-motion RTSP/P2P end and ' +
      'active viewer/detection RTSP continuation, re-wakes mid-hold drops when end_early=false, and enforces ' +
      'stream_max_secs, view_max_secs, idle_timeout_secs, and direct rtsp_url bypasses',
    async (t) => {
      const initSnap = {frame: Buffer.alloc(1382400, 0x22), lastSeen: '12:00'};
      const defaultLiveRtspCam = new Camera(
        {
          serial: 'T8161T0000000014',
          name: 'storage_default',
          mode: 'rtsp',
        },
        initSnap
      );
      const defaultBackfillCam = new Camera(
        {
          serial: 'T8214T0000000014',
          name: 'doorbell_default',
          mode: 'backfill',
        },
        initSnap
      );
      const fullHoldCam = new Camera(
        {
          serial: 'T8161T0000000015',
          name: 'driveway',
          mode: 'rtsp',
          hold_secs: 60,
          stream_max_secs: 120,
          end_early: false,
        },
        initSnap
      );
      const earlyEndCam = new Camera(
        {
          serial: 'T8161T0000000016',
          name: 'porch',
          mode: 'custom',
          hold_secs: 60,
          idle_timeout_secs: 15,
          end_early: true,
        },
        initSnap
      );
      const backfillCapCam = new Camera(
        {
          serial: 'T8214T0000000097',
          name: 'backfill_cap_check',
          mode: 'backfill',
          hold_secs: 30,
          stream_max_secs: 60,
          view_max_secs: 45,
        },
        initSnap
      );
      const directCam = new Camera({
        name: 'baby_cam_timeout_check',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/baby_cam',
        hold_secs: 10,
        stream_max_secs: 20,
        view_linger_secs: 5,
        view_max_secs: 15,
        idle_timeout_secs: 10,
      });

      const driver = await createScenarioDriver(
        t,
        [defaultLiveRtspCam, defaultBackfillCam, fullHoldCam, earlyEndCam, backfillCapCam, directCam],
        {now: 1_000_000}
      );

      await driver.givenDeviceProperties(
        defaultLiveRtspCam,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.50/live0'},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      await driver.givenDeviceProperties(
        fullHoldCam,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.50/live1'},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      await driver.givenDeviceProperties(
        earlyEndCam,
        {
          stationSerialNumber: {value: 'T8030P0000000002'},
          rtspStream: {value: false},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      await driver.givenDeviceProperties(
        backfillCapCam,
        {
          stationSerialNumber: {value: 'T8030P0000000003'},
          rtspStream: {value: false},
          battery: {value: 85},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      assert.equal(defaultLiveRtspCam.getEventHoldMs(), 30000, 'Live modes default to 30s hold_secs');
      assert.equal(defaultBackfillCam.getEventHoldMs(), 20000, '"backfill" mode defaults to 20s hold_secs');
      assert.equal(defaultLiveRtspCam.shouldLetEufyDecideEnd(), true, 'end_early defaults to true across all modes');

      // 1. Default end_early=true on RTSP: sleeps cleanly once motion cleared and no viewer/object is active,
      //    yet re-wakes across clip boundaries while Eufy triggers, Frigate objects, or a waking viewer stay active
      const t1 = driver.now();
      driver.emitDeviceEvent(defaultLiveRtspCam, 'motion detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(defaultLiveRtspCam, 'rtsp livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(defaultLiveRtspCam, 0x41);
      assert.equal(
        defaultLiveRtspCam.shouldRewakeRtspOnDrop(t1 + 20000),
        true,
        'AT-12: Active Eufy trigger re-wakes RTSP across hardware clip boundary under end_early=true'
      );

      await driver.advance(11000);
      driver.emitDeviceEvent(defaultLiveRtspCam, 'motion detected', {state: false});
      assert.equal(defaultLiveRtspCam.getMotionUntil(), t1 + 17000);
      assert.equal(
        defaultLiveRtspCam.shouldRewakeRtspOnDrop(t1 + 15000),
        false,
        'AT-12: Cleared motion with no viewer or Frigate object sleeps cleanly without second cold RTSP wake'
      );

      await driver.advance(2000);
      driver.setFrigateState({
        events: [
          {
            id: 'evt-at12-live-obj',
            camera: 'storage_default',
            label: 'person',
            data: {type: 'object'},
            start_time: (t1 + 2000) / 1000,
            end_time: null,
          },
        ],
      });
      driver.pushDecodedFrame(defaultLiveRtspCam, 0x41);
      runHousekeepingTick(t1 + 14000);
      await driver.flush();
      driver.setFrigateState({events: []});
      assert.equal(
        defaultLiveRtspCam.shouldRewakeRtspOnDrop(t1 + 15000),
        true,
        'AT-12: Recent Frigate tracked object re-wakes RTSP across clip boundary under end_early=true'
      );
      stop(defaultLiveRtspCam, 'section 1 complete', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(1000, {stepMs: 100});

      // 2. Explicit end_early=false re-wakes mid-session hardware cutoffs before hold_secs expires
      const t2 = driver.now();
      driver.emitDeviceEvent(fullHoldCam, 'motion detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(fullHoldCam, 'rtsp livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(fullHoldCam, 0x42);
      await driver.advance(9000);
      driver.emitDeviceEvent(fullHoldCam, 'motion detected', {state: false});

      await driver.advance(25000);
      assert.equal(fullHoldCam.shouldRewakeRtspOnDrop(t2 + 35000), true);
      const extHold = driver.wakeCamera(fullHoldCam, {
        durationMs: 55000,
        reason: 'api-view-hold',
        createEvent: false,
        delayMs: 0,
      });
      assert.equal(extHold.status, 'extended');
      assert.equal(fullHoldCam.shouldRewakeRtspOnDrop(t2 + 65000), false);
      assert.equal(fullHoldCam.hasReachedMaxDuration(t2 + 119999), false);
      assert.equal(
        fullHoldCam.hasReachedMaxDuration(t2 + 120000),
        true,
        'AT-12: Live session reaches stream_max_secs (120s) hard cap at 120000ms'
      );
      stop(fullHoldCam, 'section 2 complete', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(1000, {stepMs: 100});

      // 3. STREAM_MODES.DOWNLOAD backfill playback must never be cut off by stream_max_secs or view_max_secs
      const tBfTrigger = driver.now();
      driver.emitDeviceEvent(backfillCapCam, 'person detected', {state: true});
      driver.emitDeviceEvent(backfillCapCam, 'person detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000003', 'database query by date', {
        data: [
          {
            device_sn: backfillCapCam.getSerial(),
            storage_path: '/zx/long_120s.zxvideo',
            cipher_id: 1,
            start_time: new Date(tBfTrigger + 500).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(backfillCapCam.getActiveMode(), 'download');
      const tDl = backfillCapCam.getSessionStartedAt();
      driver.pushDecodedFrame(backfillCapCam, 0x43);
      await driver.advance(114000);
      driver.emitDeviceEvent(backfillCapCam, 'download video data', {
        buffer: {data: [0, 0, 0, 1, 0x41, 0x9a]},
        metadata: {videoCodec: 'H264'},
      });
      await driver.advance(1000);
      assert.equal(
        backfillCapCam.hasReachedMaxDuration(tDl + 115000),
        false,
        'AT-12: stream_max_secs (60s) must never truncate active STREAM_MODES.DOWNLOAD playback at 115s'
      );
      assert.equal(backfillCapCam.hasReachedViewMaxDuration(tDl + 115000), false);
      runHousekeepingTick(tDl + 115000);
      assert.equal(backfillCapCam.isSessionActive(), true);
      assert.equal(backfillCapCam.getActiveMode(), 'download');
      driver.emitDeviceEvent(backfillCapCam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(backfillCapCam.isSessionActive(), false);

      // 4. end_early=true on P2P + idle_timeout_secs = 15s early-sleep
      const t4 = driver.now();
      driver.emitDeviceEvent(earlyEndCam, 'motion detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(earlyEndCam, 'livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(earlyEndCam, 0x45);
      await driver.advance(14000);
      driver.emitDeviceEvent(earlyEndCam, 'motion detected', {state: false});
      assert.equal(driver.getSessionStatus(earlyEndCam).hold_remaining_secs, 5);
      assert.equal(earlyEndCam.getMotionUntil(), t4 + 20000);
      assert.equal(earlyEndCam.didEufyEndEventCleanly(t4 + 16000, 8000), true);

      assert.equal(earlyEndCam.canSleepEarlyOnIdle(t4 + 8000, 10000), false);
      assert.deepEqual(earlyEndCam.checkEarlySleepDue(t4 + 10000, {pollIntervalMs: 3000, settleMs: 4000}), {
        due: false,
        clearedByEufy: false,
      });
      assert.equal(earlyEndCam.canSleepEarlyOnIdle(t4 + 17000, 10000), true);
      assert.deepEqual(earlyEndCam.checkEarlySleepDue(t4 + 19500, {pollIntervalMs: 3000, settleMs: 4000}), {
        due: true,
        clearedByEufy: true,
      });
      stop(earlyEndCam, 'section 4 complete', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(1000, {stepMs: 250});

      // 5. Direct rtsp_url camera bypasses all session hold, max duration, viewer linger, viewer cooldown,
      //    Frigate hold poll, and idle_timeout_secs timeouts so active streams flow continuously
      stop(directCam, 'reset direct before section 5', {preemptedByViewer: false, initiator: 'rtsp-direct-probe'});
      await driver.advance(5000);
      const t5 = driver.now();
      driver.setViewers({
        [directCam.getName()]: [{id: 'v-direct', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();
      driver.setViewers({});
      await driver.pollViewers();
      await driver.advance(500);
      driver.pushDecodedFrame(directCam, 0x46);
      await driver.advance(99500);
      driver.pushDecodedFrame(directCam, 0x47);
      assert.equal(directCam.hasExpiredLiveHold(t5 + 100000), false);
      assert.equal(directCam.hasReachedMaxDuration(t5 + 100000), false);
      assert.equal(directCam.hasReachedViewMaxDuration(t5 + 100000), false);
      assert.equal(directCam.canSleepEarlyOnIdle(t5 + 100000, 10000), false);
      assert.deepEqual(directCam.checkEarlySleepDue(t5 + 100000, {pollIntervalMs: 3000, settleMs: 4000}), {
        due: false,
        clearedByEufy: false,
      });
      assert.equal(directCam.shouldPollFrigateForHoldOrBackfill(t5 + 9000, {checkWindowMs: 12000}).shouldPoll, false);
      stop(directCam, 'direct stream ended', {preemptedByViewer: false, initiator: 'eufy/rtsp-end'});
      await driver.advance(1000);
      assert.equal(directCam.isInViewerCooldown(t5 + 101000), false);
    }
  );
});
