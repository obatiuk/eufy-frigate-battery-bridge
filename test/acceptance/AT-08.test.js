// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-08`: Post-Sleep `3s` Guard, Idle Wedged `P2P` Radio Recovery & Service
 * Disruption Resilience (docs/acceptance/AT-08.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-08.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('./helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {buildHealthPayload} = require('../../src/api/http-server');
const {stop} = require('../../src/session');

describe('Locked Acceptance Criterion AT-08 (docs/acceptance/AT-08.md)', () => {
  it(
    'AT-08: Enforces 3s post-sleep guard, sends only device.stop_livestream for wedged idle radios, ' +
      'and handles service disruptions cleanly',
    async (t) => {
      const cam = new Camera({
        serial: 'T8214T0000000010',
        name: 'doorbell',
        mode: 'p2p',
        station_serial: 'T8030P0000000010',
      });
      const driver = await createScenarioDriver(t, [cam], {now: 100_000});

      await driver.givenDeviceProperties(
        cam,
        {
          stationSerialNumber: {value: 'T8030P0000000010'},
          state: {value: 1},
          battery: {value: 85},
          wifiRssi: {value: -60},
        },
        false
      );

      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(cam, 'livestream started');
      driver.pushDecodedFrame(cam, 0x42);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      stop(cam, 'hold expired', {preemptedByViewer: false, initiator: 'bridge-timer'});
      await driver.advance(500);
      driver.clearCaptures();

      // 1. Within 3s post-sleep window: trailing video data or livestream started is ignored
      assert.equal(cam.canAdoptExternalWake(driver.now(), 3000), false);
      driver.emitDeviceEvent(cam, 'livestream started');
      driver.emitDeviceEvent(cam, 'livestream video data', {
        buffer: {data: [0, 0, 0, 1, 0x65]},
      });
      await driver.flush();
      assert.equal(cam.isSessionActive(), false);
      assert.equal(driver.sentCommands.includes('device.stop_livestream'), false);

      // 2. Past 3s post-sleep window: unsolicited video data sends device.stop_livestream without adopting a wake
      await driver.advance(5000);
      driver.clearCaptures();
      driver.emitDeviceEvent(cam, 'livestream video data', {
        buffer: {data: [0, 0, 0, 1, 0x65]},
      });
      await driver.flush();
      assert.equal(cam.isSessionActive(), false);
      assert.equal(driver.sentCommands.includes('device.stop_livestream'), true);

      // 3. 4 idle wifiRssi changes > 15s after sleep sends only device.stop_livestream (never station.disconnect)
      await driver.advance(25000);
      driver.clearCaptures();
      for (const rssi of [-65, -66, -65, -66]) {
        driver.emitDeviceEvent(cam, 'property changed', {
          name: 'wifiRssi',
          value: rssi,
        });
      }
      await driver.advance(500);
      assert.equal(driver.sentCommands.includes('device.stop_livestream'), true);
      assert.equal(driver.sentCommands.includes('station.disconnect'), false);
      assert.equal(driver.sentCommands.includes('device.cancel_download'), false);

      // 4. Service disruption resilience: ws_closed terminates active sessions, keeps /healthz strictly {ok: true}
      //    (omitting eufy_connected and all external service fields) during external outages, returns {ok: false} only
      //    on shutdown, and marks camera serviceDisrupted until reconnected
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.flush();
      assert.equal(cam.isSessionActive(), true);
      driver.disconnectWs();
      await driver.flush();
      assert.equal(cam.isSessionActive(), false);
      const healthResp = await driver.requestHttp('GET', '/healthz');
      assert.deepEqual(healthResp.json, {ok: true});
      assert.equal('eufy_connected' in healthResp.json, false);
      assert.equal('ws_connected' in healthResp.json, false);
      assert.deepEqual(buildHealthPayload(true), {ok: false});
      assert.equal(cam.hasServiceDisruption(), true);
      await driver.reconnectWs();
      assert.equal(cam.hasServiceDisruption(), false);
    }
  );
});
