// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-03: real loopback TCP 127.0.0.1:0 HTTP routing, method guards, and shutdown drain
 * (src/services/http-server.js).
 */
'use strict';

const http = require('node:http');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {Camera} = require('../../src/domain/camera');
const {configureEufyClientHooks, connectWs, resetEufyWsSession} = require('../../src/services/eufy-client');
const {createHttpRequestHandler} = require('../../src/services/http-server');

installDefaultFetchStub();

/**
 * Issues a real loopback HTTP request against 127.0.0.1:<port> and returns status, headers, and body.
 *
 * @param {number} port - Bound loopback TCP port.
 * @param {string} method - HTTP method.
 * @param {string} reqPath - Request target path and query.
 * @param {string} [body=''] - Optional request payload.
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function sendLoopbackRequest(port, method, reqPath, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: body
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            }
          : undefined,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({status: res.statusCode || 0, headers: res.headers, body: raw});
        });
      }
    );
    req.once('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

describe('Loopback TCP HTTP Server Integration (src/services/http-server.js)', () => {
  it(
    'IT-03: Loopback TCP 127.0.0.1:0 HTTP Routing, Method Guards & ' + 'Shutdown Drain (src/services/http-server.js)',
    async () => {
      // Verify: createHttpRequestHandler bound on a real 127.0.0.1:0 TCP socket serves GET/HEAD liveness, config,
      // status, JSON POST/GET wake requests, Allow headers on 405, 503 during shutdown, and closes keep-alive sockets.
      const driveway = new Camera({serial: 'SN0000000301', name: 'driveway', title: 'Front Driveway', mode: 'rtsp'});
      const crib = new Camera({name: 'crib', rtsp_url: 'rtsp://viewer:changeme@192.0.2.10:554/live0'});
      driveway.applyTelemetryProperties({state: 1, battery: 90}, false, 10_000);

      class ReadyMockWs {
        constructor() {
          this.readyState = 1;
          /** @type {Map<string, (...args: unknown[]) => unknown>} */
          this.handlers = new Map();
          ReadyMockWs.last = this;
        }
        on(/** @type {string} */ ev, /** @type {(...args: unknown[]) => unknown} */ fn) {
          this.handlers.set(ev, fn);
        }
        send(/** @type {string} */ raw, /** @type {(() => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          if (cb) cb();
          const onMsg = this.handlers.get('message');
          if (onMsg) {
            queueMicrotask(() => {
              const result = msg.command === 'start_listening' ? {state: {stations: [], devices: []}} : {};
              onMsg(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
            });
          }
        }
        close() {}
      }
      /** @type {ReadyMockWs|null} */
      ReadyMockWs.last = null;

      configureEufyClientHooks({
        cams: [driveway, crib],
        bySerial: new Map([[driveway.getSerial(), driveway]]),
        isShuttingDown: () => false,
        WebSocket: /** @type {import('../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ReadyMockWs)
        ),
      });
      connectWs();
      const wsInst = /** @type {ReadyMockWs|null} */ (ReadyMockWs.last);
      assert.ok(wsInst);
      const onWsMessage = wsInst.handlers.get('message');
      assert.ok(onWsMessage);
      await onWsMessage(JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));

      /** @type {Array<{ name: string, durationMs: number, reason: string, createEvent: boolean }>} */
      const wakes = [];
      let shuttingDown = false;
      const server = http.createServer(
        createHttpRequestHandler([driveway, crib], {
          wakeCameraExternal: (cam, req) => {
            wakes.push({
              name: cam.getName(),
              durationMs: req.durationMs,
              reason: req.reason,
              createEvent: req.createEvent,
            });
            return {camera: cam.getName(), status: 'waking', mode: 'rtsp'};
          },
          isShuttingDown: () => shuttingDown,
        })
      );

      await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
      const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

      try {
        const getHealth = await sendLoopbackRequest(port, 'GET', '/healthz');
        assert.equal(getHealth.status, 200);
        assert.equal(getHealth.body, '{"ok":true}');
        assert.equal(getHealth.headers['content-length'], '11');

        const headHealth = await sendLoopbackRequest(port, 'HEAD', '/health?probe=1');
        assert.equal(headHealth.status, 200);
        assert.equal(headHealth.body, '');
        assert.equal(headHealth.headers['content-length'], '11');

        const getCfg = await sendLoopbackRequest(port, 'GET', '/api/config');
        assert.equal(getCfg.status, 200);
        const parsedCfg = JSON.parse(getCfg.body);
        assert.equal(parsedCfg.cameras.length, 2);
        assert.equal(parsedCfg.cameras[1].rtsp_url, 'rtsp://***@192.0.2.10:554/live0');

        const headStatus = await sendLoopbackRequest(port, 'HEAD', '/api/status');
        assert.equal(headStatus.status, 200);
        assert.equal(headStatus.body, '');

        const getStatus = await sendLoopbackRequest(port, 'GET', '/api/status');
        assert.equal(getStatus.status, 200);
        assert.equal(JSON.parse(getStatus.body).ok, true);

        const postWake = await sendLoopbackRequest(
          port,
          'POST',
          '/api/wake/all',
          JSON.stringify({duration: 45, reason: 'loopback test', create_event: false})
        );
        assert.equal(postWake.status, 200);
        const parsedWake = JSON.parse(postWake.body);
        assert.equal(parsedWake.ok, true);
        assert.equal(wakes.length, 1);
        assert.deepEqual(wakes[0], {
          name: 'driveway',
          durationMs: 45_000,
          reason: 'loopback test',
          createEvent: false,
        });

        const postStatus = await sendLoopbackRequest(port, 'POST', '/api/status');
        assert.equal(postStatus.status, 405);
        assert.equal(postStatus.headers.allow, 'GET, HEAD');

        const patchWake = await sendLoopbackRequest(port, 'PATCH', '/api/wake/driveway');
        assert.equal(patchWake.status, 405);
        assert.equal(patchWake.headers.allow, 'POST, GET');

        const missingRoute = await sendLoopbackRequest(port, 'GET', '/api/does-not-exist');
        assert.equal(missingRoute.status, 404);

        shuttingDown = true;
        const downHealth = await sendLoopbackRequest(port, 'GET', '/healthz');
        assert.equal(downHealth.status, 503);
        assert.equal(downHealth.body, '{"ok":false}');

        const downStatus = await sendLoopbackRequest(port, 'GET', '/api/status');
        assert.equal(downStatus.status, 503);
        assert.equal(JSON.parse(downStatus.body).shutting_down, true);
      } finally {
        resetEufyWsSession();
        server.closeAllConnections();
        await /** @type {Promise<void>} */ (new Promise((resolve) => server.close(() => resolve())));
      }
    }
  );
});
