// Regression: RT-83 stale WebSocket frame filtering and reconnect epoch guards.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-83: Stale WebSocket Frames & Reconnect Epoch Guards
 * (docs/regression/RT-83-stale-ws-frame-and-reconnect-epoch.md).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../helpers/service-mocks');
const {Camera} = require('../../src/domain/camera');
const {
  EufyWsSession,
  configureEufyClientHooks,
  connectWs,
  isInitialTelemetryLoaded,
  stopWsClient,
} = require('../../src/adapters/eufy/eufy-ws/ws-transport');
const {fetchAllCameraTelemetry} = require('../../src/adapters/eufy/eufy-ws/telemetry-sync');

describe('RT-83: Stale WebSocket frames and reconnect epoch guards', () => {
  afterEach(() => {
    resetFakeWebSocket();
  });

  it(
    'RT-83: ignores stale closed-socket frames and aborts handshake/telemetry passes ' + 'on reconnect epoch change',
    async (t) => {
      // Regression: stale closed-socket message frames must be ignored, reconnect during handleVersionMessage
      // awaits must not apply old stateSnapshot.devices or arm initialTelemetryRetryTimer, and reconnect during
      // runTelemetryFetchPass 2s settle sleep must abort the stale pass.
      t.mock.timers.enable({apis: ['setTimeout']});
      const cam = new Camera({
        serial: 'SN0000000843',
        name: 'rt83_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000843',
        startup_snapshot: false,
      });

      /** @type {Array<Record<string, unknown>>} */
      const receivedEvents = [];
      /** @type {Array<Record<string, unknown>>} */
      const appliedDevices = [];
      let fetchCalls = 0;
      /** @type {(() => void)|null} */
      let releaseFetch = null;
      let pauseFetch = true;

      FakeWebSocket.onSend = (sock, msg) => {
        if (msg.command === 'set_api_schema') {
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        } else if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {
                state: {
                  driver: {connected: true},
                  stations: [],
                  devices: [{serialNumber: cam.getSerial(), battery: {value: 66}, state: {value: 1}}],
                },
              },
            })
          );
        } else if (msg.command === 'driver.poll_refresh') {
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        } else if (msg.command === 'device.get_properties') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {properties: {state: {value: 1}, battery: {value: 88}}},
            })
          );
        }
      };

      // (a) Stale closed-socket frame ignored & (b) reconnect during handleVersionMessage await.
      const session = new EufyWsSession({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
        onEvent: (ev) => receivedEvents.push(ev),
        onFetchAllTelemetry: async () => {
          fetchCalls += 1;
          if (pauseFetch) {
            pauseFetch = false;
            await new Promise((resolve) => {
              releaseFetch = /** @type {() => void} */ (resolve);
            });
          }
        },
        onApplyDeviceProperties: (_c, dev) => appliedDevices.push(dev),
      });

      try {
        const epochBefore = session.connectionEpoch;
        session.connect();
        const staleSock = FakeWebSocket.lastInstance;
        assert.ok(staleSock);
        assert.equal(session.connectionEpoch > epochBefore, true);

        staleSock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(4);
        assert.equal(fetchCalls, 1);

        // Reconnect while handleVersionMessage is suspended in onFetchAllTelemetry.
        const epochBeforeReconnect = session.connectionEpoch;
        session.connect();
        const activeSock = FakeWebSocket.lastInstance;
        assert.ok(activeSock);
        assert.equal(session.connectionEpoch > epochBeforeReconnect, true);

        // Stale frame on superseded socket must be ignored completely.
        staleSock.emit('message', JSON.stringify({type: 'event', event: {source: 'device', event: 'motion detected'}}));
        assert.equal(receivedEvents.length, 0);

        // Release stale handshake await: must not apply old stateSnapshot.devices or arm retry timer.
        const releaseFn = /** @type {(() => void)|null} */ (releaseFetch);
        assert.ok(releaseFn);
        releaseFn();
        await flushAsync(4);
        assert.equal(appliedDevices.length, 0);
        t.mock.timers.tick(11_000);
        assert.equal(fetchCalls, 1);
      } finally {
        session.stop();
      }

      // (c) Reconnect during runTelemetryFetchPass 2s settle sleep aborts the stale pass.
      /** @type {FakeWebSocket[]} */
      const sockets = [];
      class Rt83Ws extends FakeWebSocket {
        /**
         * @param {string} url - Target WebSocket URL.
         */
        constructor(url) {
          super(url);
          sockets.push(this);
        }
      }
      try {
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: Rt83Ws,
          isShuttingDown: () => false,
          onDeviceOnlineResume: () => {},
        });
        connectWs();
        const sock1 = sockets[0];
        assert.ok(sock1);
        sock1.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(4);

        const stalePass = fetchAllCameraTelemetry(true);
        await flushAsync(4);
        connectWs();
        const sock2 = sockets[1];
        assert.ok(sock2);
        sock2.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(4);
        sock2.sent.length = 0;

        t.mock.timers.tick(2_000);
        await stalePass;
        assert.equal(sock2.sent.filter((m) => m.command === 'device.get_properties').length, 0);
        assert.equal(isInitialTelemetryLoaded(), false);
      } finally {
        stopWsClient();
      }
    }
  );
});
