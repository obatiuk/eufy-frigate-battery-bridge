// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-07`: Offline Detection, Deep-Standby Protection & Battery-Swap Recovery
 * (docs/acceptance/AT-07.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-07.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {fetchAllCameraTelemetry} = require('../../src/services/eufy-client');
const {stop} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-07 (docs/acceptance/AT-07.md)', () => {
  it(
    'AT-07: Deep-standby battery cameras (state=0) are never marked offline when healthy, genuinely offline ' +
      'cameras pause their encoder, Low-Battery Economy Mode and manually disabled cameras (state=2/4/5) skip ' +
      'poll_refresh, unforced offline polls enforce a 60m cooldown, and battery swaps auto-recover',
    async (t) => {
      const cam = new Camera({
        serial: 'T8214T0000000009',
        name: 'doorbell',
        mode: 'backfill',
        hold_secs: 30,
        station_serial: 'T8030P0000000001',
      });
      const liveEcoCam = new Camera({
        serial: 'T8214T0000000079',
        name: 'patio_live',
        mode: 'p2p',
        hold_secs: 30,
        station_serial: 'T8030P0000000002',
      });
      const driver = await createScenarioDriver(t, [cam, liveEcoCam], {now: 1_000_000, startEncoders: true});

      // 1. Healthy deep standby (state=0, battery=85%, rssi=-70 dBm) is online
      await driver.givenDeviceProperties(cam, {state: 0, battery: 85, wifiRssi: -70, wifiSignalLevel: 3}, false);
      await driver.givenDeviceProperties(liveEcoCam, {state: 1, battery: 85, chargingStatus: 2, wifiRssi: -68}, false);
      assert.equal(cam.isDeviceOffline(), false);

      // 2. Low-battery economy mode (30% unplugged, default threshold 30%, state=1 online) shortens hold
      //    to 20s and skips driver.poll_refresh
      await driver.givenDeviceProperties(cam, {state: 1, battery: 30, chargingStatus: 2, wifiRssi: -68}, false);
      await driver.givenDeviceProperties(liveEcoCam, {state: 1, battery: 30, chargingStatus: 2, wifiRssi: -68}, false);
      const lowBatTelemetry = driver.getTelemetryStatus(cam);
      assert.equal(lowBatTelemetry.low_battery, true);
      assert.equal(lowBatTelemetry.critical_battery, false);
      assert.equal(cam.getEventHoldMs(), 20000);
      driver.emitDeviceEvent(liveEcoCam, 'motion detected', {state: true});
      await driver.flush();
      assert.equal(driver.getSessionStatus(liveEcoCam).hold_remaining_secs, 20);
      stop(liveEcoCam, 'eco hold verified', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.givenDeviceProperties(liveEcoCam, {state: 1, battery: 85, chargingStatus: 2, wifiRssi: -68}, false);

      await driver.givenDeviceProperties(cam, {state: 1, battery: 5, chargingStatus: 2, wifiRssi: -68}, false);
      assert.equal(driver.getTelemetryStatus(cam).critical_battery, true);
      driver.clearCaptures();
      await fetchAllCameraTelemetry(false);
      assert.equal(
        driver.sentCommands.includes('driver.poll_refresh'),
        false,
        'AT-07: Online camera in Low-Battery Economy Mode must not invoke driver.poll_refresh on background poll'
      );

      // 2b. Manually disabled / unpaired states (state=2/4/5) mark camera offline but never trigger driver.poll_refresh
      for (const disabledState of [2, 4, 5]) {
        driver.clearCaptures();
        await driver.givenDeviceProperties(
          cam,
          {state: disabledState, battery: 80, chargingStatus: 2, wifiRssi: -68},
          false
        );
        assert.equal(cam.isDeviceOffline(), true);
        await fetchAllCameraTelemetry(false);
        assert.equal(
          driver.sentCommands.includes('driver.poll_refresh'),
          false,
          'AT-07: Camera in state=' + disabledState + ' must never trigger background driver.poll_refresh'
        );
      }

      // 3. Explicit OFFLINE_LOWBAT (state=3) marks camera offline, pauses encoder, and enforces 60m poll cooldown
      await driver.givenDeviceProperties(cam, {state: 1, battery: 80, chargingStatus: 2, wifiRssi: -68}, false);
      const doorEncoders = () => driver.spawnedEncoders.filter((p) => p.cameraName === cam.getName());
      const activeEncoder = doorEncoders()[doorEncoders().length - 1];
      await driver.givenDeviceProperties(cam, {state: 3, battery: 2, chargingStatus: 2, wifiRssi: -100}, false);
      assert.equal(cam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(cam).paused_for_offline, true);
      assert.equal(activeEncoder.killed, true);

      driver.clearCaptures();
      const firstOfflinePoll = fetchAllCameraTelemetry(false);
      await driver.advance(2000);
      await firstOfflinePoll;
      assert.equal(driver.sentCommands.filter((c) => c === 'driver.poll_refresh').length, 1);

      driver.clearCaptures();
      await driver.advance(1_800_000); // 30 minutes (< 60m cooldown)
      await fetchAllCameraTelemetry(false);
      assert.equal(
        driver.sentCommands.includes('driver.poll_refresh'),
        false,
        'AT-07: Unforced offline background poll must skip driver.poll_refresh inside the 60-minute cooldown'
      );

      await driver.advance(1_800_000); // 60 minutes total (>= 3600s cooldown)
      const secondOfflinePoll = fetchAllCameraTelemetry(false);
      await driver.advance(2000);
      await secondOfflinePoll;
      assert.equal(driver.sentCommands.filter((c) => c === 'driver.poll_refresh').length, 1);

      // 4. Battery swap to 100% clears offline state even if stale state=3 is still reported
      const encodersBeforeSwap = doorEncoders().length;
      await driver.givenDeviceProperties(cam, {state: 3, battery: 100, chargingStatus: 2, wifiRssi: -72}, false);
      assert.equal(cam.isDeviceOffline(), false);
      const swappedEncoder = driver.getEncoderStatus(cam);
      assert.equal(swappedEncoder.paused_for_offline, false);
      assert.equal(swappedEncoder.running, true);
      assert.equal(doorEncoders().length > encodersBeforeSwap, true);
    }
  );
});
