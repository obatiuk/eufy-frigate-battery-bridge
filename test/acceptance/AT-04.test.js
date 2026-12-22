// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-04`: `"backfill"` Mode on `P2P`-Only Cameras & Doorbells - Human Frigate Live
 * View, `/api/wake` & Stray `RTSP` Recovery (docs/acceptance/AT-04.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-04.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('./helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {stop} = require('../../src/session');

describe('Locked Acceptance Criterion AT-04 (docs/acceptance/AT-04.md)', () => {
  it(
    'AT-04: "backfill" mode on non-RTSP doorbell (use_rtsp: false) blocks Live View and keeps backfill-only on ' +
      '/api/wake while BackfillJob is active, wakes live P2P on /api/wake or Live View when no BackfillJob is ' +
      'active, and recovers once from stray HomeBase RTSP start',
    async (t) => {
      const doorbellBf = new Camera({
        serial: 'T8214T0000000004',
        name: 'doorbell',
        mode: 'backfill',
        use_rtsp: false,
        station_serial: 'T8030P0000000001',
      });
      const doorbellIdleWakeBf = new Camera({
        serial: 'T8214T0000000041',
        name: 'doorbell_idle_wake',
        mode: 'backfill',
        use_rtsp: false,
        station_serial: 'T8030P0000000041',
      });
      const driver = await createScenarioDriver(t, [doorbellBf, doorbellIdleWakeBf], {now: 100000});

      await driver.givenDeviceProperties(
        doorbellBf,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          battery: {value: 80},
          state: {value: 1},
        },
        false
      );
      assert.equal(driver.setPropCalls.includes('rtspStream=false'), true);
      assert.equal(doorbellBf.isRtspCapable(), false);

      driver.clearCaptures();

      // 1. While a Eufy hardware trigger / BackfillJob is active, both POST /api/wake and Frigate Live View stay IDLE
      const tRing = driver.now();
      driver.emitDeviceEvent(doorbellBf, 'rings', {state: true});
      const activeBackfillWakeRes = driver.wakeCamera(doorbellBf, {
        durationMs: 25000,
        reason: 'api-doorbell-while-ringing',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(activeBackfillWakeRes.status, 'backfill');
      assert.equal(doorbellBf.getStoredSessionState(), 'idle');
      assert.equal(doorbellBf.isSessionActive(), false);
      assert.equal(doorbellBf.hasPendingBackfill(), true);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);

      driver.setViewers({
        [doorbellBf.getName()]: [{id: 'viewer-db-blocked', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();
      assert.equal(
        doorbellBf.isSessionActive(),
        false,
        'AT-04: Frigate Live View on doorbell must be blocked while BackfillJob is pending'
      );
      driver.emitDeviceEvent(doorbellBf, 'rings', {state: false});
      driver.setViewers({});
      await driver.pollViewers();
      await driver.playBackfillClip(doorbellBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tRing,
        slug: 'at04_sec1',
      });
      assert.equal(doorbellBf.hasPendingBackfill(), false);

      // 2. POST /api/wake while IDLE with no active Eufy trigger/BackfillJob wakes live P2P
      driver.clearCaptures();
      const idleWakeRes = driver.wakeCamera(doorbellIdleWakeBf, {
        durationMs: 25000,
        reason: 'api-doorbell-test',
        createEvent: true,
        delayMs: 0,
      });
      await driver.flush();
      assert.equal(idleWakeRes.status, 'waking');
      assert.equal(doorbellIdleWakeBf.getStoredSessionState(), 'waking_p2p');
      assert.equal(doorbellIdleWakeBf.getActiveMode(), 'p2p');
      assert.equal(doorbellIdleWakeBf.isEventActive(), true);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), true);
      driver.pushDecodedFrame(doorbellIdleWakeBf, 0x52);
      await driver.advance(1200, {stepMs: 200});
      assert.equal(driver.frigateEventPosts.length, 1);
      assert.equal(driver.frigateEventPosts[0].camera, 'doorbell_idle_wake');
      stop(doorbellIdleWakeBf, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});

      // 3. Human Frigate Live View when no BackfillJob is pending wakes live P2P
      driver.clearCaptures();
      driver.setViewers({
        [doorbellBf.getName()]: [{id: 'viewer-db-1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();
      assert.equal(doorbellBf.getStoredSessionState(), 'waking_p2p');
      assert.equal(doorbellBf.getActiveMode(), 'p2p');
      assert.equal(doorbellBf.isEventActive(), false);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), true);

      // 4. Stray "rtsp livestream started" during WAKING_P2P stops RTSP, disables rtspStream, and restarts P2P
      //    at most once per session
      driver.clearCaptures();
      driver.emitDeviceEvent(doorbellBf, 'rtsp livestream started');
      await driver.flush();
      assert.equal(driver.setPropCalls.includes('rtspStream=false'), true);
      assert.equal(driver.sentCommands.includes('device.stop_rtsp_livestream'), true);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), true);

      driver.clearCaptures();
      driver.emitDeviceEvent(doorbellBf, 'rtsp livestream started');
      await driver.flush();
      assert.equal(driver.sentCommands.includes('device.stop_rtsp_livestream'), false);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);
      stop(doorbellBf, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  );
});
