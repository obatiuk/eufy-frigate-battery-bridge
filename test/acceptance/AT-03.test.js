// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-03`: `"backfill"` Mode on `RTSP`-Capable Cameras - Human Frigate Live View vs.
 * `/api/wake` (docs/acceptance/AT-03.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-03.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {stop} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-03 (docs/acceptance/AT-03.md)', () => {
  it(
    'AT-03: "backfill" mode on RTSP-capable camera (T8161) enables rtspStream=true, blocks Frigate Live View ' +
      'while BackfillJob is pending, wakes live RTSP on Live View or /api/wake when no Eufy trigger/backfill ' +
      'is active, and keeps backfill-only on /api/wake when a Eufy trigger/backfill is active',
    async (t) => {
      const garageRtspBf = new Camera({
        serial: 'T8161T0000000003',
        name: 'garage',
        mode: 'backfill',
        station_serial: 'T8030P0000000001',
      });
      const garageIdleWakeBf = new Camera({
        serial: 'T8161T0000000031',
        name: 'garage_idle_wake',
        mode: 'backfill',
        station_serial: 'T8030P0000000031',
      });
      const driver = await createScenarioDriver(t, [garageRtspBf, garageIdleWakeBf], {now: 100000});

      await driver.givenDeviceProperties(
        garageIdleWakeBf,
        {
          stationSerialNumber: {value: 'T8030P0000000031'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://127.0.0.1:8554/T8161T0000000031'},
          battery: {value: 85},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      await driver.givenDeviceProperties(
        garageRtspBf,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: false},
          battery: {value: 85},
          state: {value: 1},
        },
        false
      );
      assert.equal(driver.setPropCalls.includes('rtspStream=true'), true);
      assert.equal(garageRtspBf.isRtspCapable(), true);

      // 1. While a Eufy hardware trigger / BackfillJob is active, both Frigate Live View and POST /api/wake
      //    are blocked from waking live
      driver.clearCaptures();
      const tMotion = driver.now();
      driver.emitDeviceEvent(garageRtspBf, 'motion detected', {state: true});
      assert.equal(garageRtspBf.hasPendingBackfill(), true);

      const activeBackfillWakeRes = driver.wakeCamera(garageRtspBf, {
        durationMs: 30000,
        reason: 'garage door opening while Eufy recording',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(activeBackfillWakeRes.status, 'backfill');
      assert.equal(garageRtspBf.isSessionActive(), false);
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), false);

      driver.setViewers({
        [garageRtspBf.getName()]: [{id: 'viewer-blocked-1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();
      assert.equal(
        garageRtspBf.isSessionActive(),
        false,
        'AT-03: Frigate Live View must be blocked while a BackfillJob is pending'
      );
      assert.equal(
        garageRtspBf.hasPendingBackfill(),
        true,
        'AT-03: Pending BackfillJob must not be canceled by blocked Live View connection'
      );
      driver.emitDeviceEvent(garageRtspBf, 'motion detected', {state: false});
      driver.setViewers({});
      await driver.pollViewers();
      await driver.playBackfillClip(garageRtspBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tMotion,
        slug: 'at03_sec1',
      });
      assert.equal(garageRtspBf.hasPendingBackfill(), false);

      // 2. POST /api/wake while IDLE with no active Eufy trigger/BackfillJob wakes live RTSP and creates Frigate event
      driver.clearCaptures();
      const idleWakeRes = driver.wakeCamera(garageIdleWakeBf, {
        durationMs: 30000,
        reason: 'garage door opening',
        createEvent: true,
        delayMs: 0,
      });
      await driver.flush();
      assert.equal(idleWakeRes.status, 'waking');
      assert.equal(garageIdleWakeBf.getStoredSessionState(), 'waking_rtsp');
      assert.equal(garageIdleWakeBf.getActiveMode(), 'rtsp');
      assert.equal(garageIdleWakeBf.isEventActive(), true);
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), true);
      driver.pushDecodedFrame(garageIdleWakeBf, 0x51);
      await driver.advance(1200, {stepMs: 200});
      assert.equal(driver.frigateEventPosts.length, 1);
      assert.equal(driver.frigateEventPosts[0].camera, 'garage_idle_wake');
      stop(garageIdleWakeBf, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});

      // 3. Human Frigate Live View when no BackfillJob is pending wakes via RTSP, and /api/wake while already
      //    live extends the hold
      driver.clearCaptures();
      driver.setViewers({
        [garageRtspBf.getName()]: [{id: 'viewer-1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();

      assert.equal(garageRtspBf.getStoredSessionState(), 'waking_rtsp');
      assert.equal(garageRtspBf.getActiveMode(), 'rtsp');
      assert.equal(garageRtspBf.isEventActive(), false);
      assert.equal(driver.frigateEventPosts.length, 0);
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), true);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);

      const liveWakeRes = driver.wakeCamera(garageRtspBf, {
        durationMs: 45000,
        reason: 'garage door open while viewing',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(liveWakeRes.status, 'extended');
      assert.equal(garageRtspBf.isActiveLiveSession(), true);
      stop(garageRtspBf, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  );
});
