// Regression: RT-91 - ha-eufy-sdk-bridge WS event frames carrying deviceSn or device_sn must route
// triggers, propertyChanged, batteryLevel, and ptzNotify instead of being silently dropped.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-91: Eufy SDK event serial extraction for deviceSn and device_sn payloads.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
const {Camera} = require('../../src/domain/camera');
const {EufySdkPlatform} = require('../../src/adapters/eufy/eufy-sdk');

/**
 * Creates a Camera instance for RT-91 event routing checks.
 *
 * @param {string} serial - Synthetic device serial.
 * @param {string} name - Camera identifier.
 * @returns {Camera}
 */
function makeCamera(serial, name) {
  return new Camera({
    serial,
    name,
    station_serial: 'SN0000000030',
  });
}

describe('Regression RT-91: Eufy SDK WS event deviceSn / device_sn routing', () => {
  it('RT-91: routes trigger, property, battery, and ptz events with deviceSn/device_sn', async () => {
    const yardCam = makeCamera('SN0000000161', 'yard_sdk_cam');
    const doorbell = makeCamera('SN0000000214', 'front_doorbell');
    /** @type {Array<{serial: string, trigger: string, payload: Record<string, unknown>}>} */
    const triggers = [];
    /** @type {Array<{serial: string, payload: Record<string, unknown>}>} */
    const ptzEvents = [];
    /** @type {Array<Record<string, unknown>>} */
    const sentCommands = [];

    class StubWs extends EventEmitter {
      /** @param {string} url - Target WS URL. */
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        StubWs.last = this;
      }
      /**
       * @param {string} raw - Serialized JSON command.
       * @param {(err?: Error|null) => void} [cb] - Optional send callback.
       */
      send(raw, cb) {
        const parsed = JSON.parse(raw);
        sentCommands.push(parsed);
        if (cb) cb(null);
        if (parsed.cmd === 'devices.list') {
          this.emit(
            'message',
            JSON.stringify({
              id: parsed.id,
              ok: true,
              devices: [
                {sn: 'SN0000000161', battery: 90, state: 1},
                {sn: 'SN0000000214', battery: 88, state: 1},
              ],
            })
          );
        }
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    /** @type {StubWs|null} */
    StubWs.last = null;

    const platform = new EufySdkPlatform({
      wsUrl: 'ws://127.0.0.1:3000/ws',
      cams: [yardCam, doorbell],
      WebSocket: /** @type {any} */ (StubWs),
      onTriggerEvent(cam, trigger, payload) {
        triggers.push({serial: cam.getSerial(), trigger, payload});
      },
      onPtzNotify(cam, payload) {
        ptzEvents.push({serial: cam.getSerial(), payload});
      },
    });

    try {
      await platform.start();
      const sock = /** @type {StubWs|null} */ (StubWs.last);
      assert.ok(sock);

      sock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}));
      await flushAsync(4);

      sock.emit(
        'message',
        JSON.stringify({event: 'personDetected', deviceSn: 'SN0000000214', eventType: 3102, channel: 0})
      );
      sock.emit('message', JSON.stringify({event: 'doorbellPress', device_sn: 'SN0000000214', channel: 0}));
      sock.emit(
        'message',
        JSON.stringify({event: 'motion', sn: '   ', deviceSn: 'SN0000000161', device_sn: 'SN0000000161'})
      );
      sock.emit('message', JSON.stringify({event: 'personDetected', serialNumber: 'SN0000000161', eventType: 3102}));
      sock.emit('message', JSON.stringify({event: 'personDetected', deviceSn: 'SN9999999999', eventType: 3102}));
      sock.emit(
        'message',
        JSON.stringify({event: 'propertyChanged', deviceSn: 'SN0000000161', name: 'battery', value: 77})
      );
      sock.emit('message', JSON.stringify({event: 'batteryLevel', device_sn: 'SN0000000214', level: 82}));
      sock.emit('message', JSON.stringify({event: 'ptzNotify', deviceSn: 'SN0000000161', moving: true}));

      assert.deepEqual(
        triggers.map((entry) => ({serial: entry.serial, trigger: entry.trigger})),
        [
          {serial: 'SN0000000214', trigger: 'person detected'},
          {serial: 'SN0000000214', trigger: 'rings'},
          {serial: 'SN0000000161', trigger: 'motion detected'},
          {serial: 'SN0000000161', trigger: 'person detected'},
        ]
      );
      assert.equal(yardCam.getTelemetry().getBatteryPct(), 77);
      assert.equal(doorbell.getTelemetry().getBatteryPct(), 82);
      assert.equal(ptzEvents.length, 1);
      assert.equal(ptzEvents[0].serial, 'SN0000000161');
      assert.ok(sentCommands.some((cmd) => cmd.cmd === 'devices.list'));
    } finally {
      await platform.stop();
    }
  });
});
