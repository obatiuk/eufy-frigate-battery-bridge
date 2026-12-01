// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-11`: Mid-Stream Hold Extensions Across All Modes & Signal Sources
 * (docs/acceptance/AT-11.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-11.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {stop} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-11 (docs/acceptance/AT-11.md)', () => {
  it(
    'AT-11: Extends active live streams across all modes (including "backfill" cameras streaming Live View ' +
      'or /api/wake) on new triggers, /api/wake, mid-stream stream-started events, and active Frigate/Eufy ' +
      'detections up to configured stream_max_secs',
    async (t) => {
      const garageBf = new Camera({
        serial: 'T8161T0000000014',
        name: 'garage_bf',
        mode: 'backfill',
        hold_secs: 30,
        stream_max_secs: 90,
        station_serial: 'T8030P0000000001',
      });
      const driver = await createScenarioDriver(t, [garageBf], {now: 100_000});

      await driver.givenDeviceProperties(
        garageBf,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.50/live0'},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      // Start an active live RTSP stream on the "backfill" camera via /api/wake and advance 20s into its 30s hold
      const initialWake = driver.wakeCamera(garageBf, {
        durationMs: 30000,
        reason: 'initial-wake',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(initialWake.status, 'waking');
      await driver.flush();
      driver.emitDeviceEvent(garageBf, 'rtsp livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(garageBf, 0x41);
      await driver.advance(19000);

      // 1. Eufy motion/person trigger arriving while the "backfill" camera is ALREADY streaming live
      //    must extend the live hold!
      const holdBeforeTrigger = garageBf.getMotionUntil();
      driver.emitDeviceEvent(garageBf, 'person detected', {state: true});
      assert.ok(
        garageBf.getMotionUntil() > holdBeforeTrigger,
        'AT-11: Motion/person trigger arriving while a "backfill" camera is already streaming live must ' +
          'extend the active stream'
      );
      assert.equal(garageBf.isEventActive(), true);

      // 2. Mid-stream "rtsp livestream started" re-trigger (>5s after lastStartAt) extends the active RTSP stream
      await driver.advance(15000);
      const nowRetrigger = driver.now();
      driver.emitDeviceEvent(garageBf, 'rtsp livestream started');
      assert.ok(
        garageBf.getMotionUntil() >= nowRetrigger + 30000,
        'AT-11: Mid-stream "rtsp livestream started" must extend the active RTSP hold'
      );

      // 3. POST /api/wake on an already-active stream extends hold, clamped to configured max_secs (90s from startedAt)
      const wakeExt = driver.wakeCamera(garageBf, {
        durationMs: 500000,
        reason: 'extend-api',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(wakeExt.status, 'extended');
      assert.equal(
        garageBf.getMotionUntil(),
        garageBf.getSessionStartedAt() + 90000,
        'AT-11: Hold extensions must clamp to the camera configured max_secs (90s)'
      );
      stop(garageBf, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  );
});
