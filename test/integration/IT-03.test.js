// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-03: real loopback TCP 127.0.0.1:0 HTTP routing, method guards, and shutdown drain
 * (src/api/http-server.js).
 */
'use strict';

const http = require('node:http');
const {after, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {installDefaultFetchStub, restoreFetchStub} = require('../helpers/service-mocks');
const {FRAME} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {
  configureEufyClientHooks,
  connectWs,
  resetEufyWsSession,
  isWsReady,
  isInitialTelemetryLoaded,
} = require('../../src/adapters/eufy/eufy-ws');
const {isFrigateConnected, getCameraPrivacyMaskSyncSummary} = require('../../src/adapters/frigate');
const {isGo2rtcConnected} = require('../../src/adapters/go2rtc/viewers');
const maskUi = require('../../src/detection/ui/mask-ui');
const {createHttpRequestHandler} = require('../../src/api/http-server');

const LOOPBACK_TIMEOUT_MS = 5000;
/** @type {import('../../src/api/payloads').StatusSources} */
const LOOPBACK_STATUS_SOURCES = Object.freeze({
  isEufyReady: isWsReady,
  isEufyTelemetryLoaded: isInitialTelemetryLoaded,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  isGo2rtcConnected,
});

/**
 * Awaits a promise with a bounded timeout so stalled loopback operations fail fast.
 *
 * @template T
 * @param {Promise<T>} promise - Promise to settle.
 * @param {string} description - Failure context label.
 * @param {number} [timeoutMs=LOOPBACK_TIMEOUT_MS] - Timeout in milliseconds.
 * @returns {Promise<T>}
 */
function withTimeout(promise, description, timeoutMs = LOOPBACK_TIMEOUT_MS) {
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Timed out after ' + String(timeoutMs) + 'ms waiting for ' + description));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

installDefaultFetchStub();
after(() => {
  restoreFetchStub();
});

/**
 * Issues a real loopback HTTP request against 127.0.0.1:<port> and returns status, headers, and body.
 *
 * @param {number} port - Bound loopback TCP port.
 * @param {string} method - HTTP method.
 * @param {string} reqPath - Request target path and query.
 * @param {string} [body=''] - Optional request payload.
 * @param {{ headers?: Record<string, string>, omitDefaultContentType?: boolean }} [opts={}] - Request header overrides.
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function sendLoopbackRequest(port, method, reqPath, body = '', opts = {}) {
  return new Promise((resolve, reject) => {
    /** @type {Record<string, string|number>} */
    const reqHeaders = {};
    if (body) {
      if (!opts.omitDefaultContentType) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    if (opts.headers) {
      Object.assign(reqHeaders, opts.headers);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        timeout: LOOPBACK_TIMEOUT_MS,
        headers: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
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
    req.once('timeout', () => {
      req.destroy(new Error('Loopback request timed out: ' + method + ' ' + reqPath));
    });
    req.once('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

describe('Loopback TCP HTTP Server Integration (src/api/http-server.js)', () => {
  it(
    'IT-03: Loopback TCP 127.0.0.1:0 HTTP Routing, Method Guards & Shutdown Drain ' + '(src/api/http-server.js)',
    async () => {
      // Verify: createHttpRequestHandler bound on a real 127.0.0.1:0 TCP socket serves GET/HEAD liveness, config,
      // status, masks, /ui/masks, JSON POST/GET wake requests, Allow headers on 405, 503 during shutdown, and drains
      // an in-flight request before closing.
      const driveway = new Camera({serial: 'SN0000000301', name: 'driveway', title: 'Front Driveway', mode: 'rtsp'});
      const crib = new Camera({name: 'crib', rtsp_url: 'rtsp://viewer:changeme@192.0.2.10:554/live0'});
      driveway.applyTelemetryProperties({state: 1, battery: 90}, false, 10_000);

      class ReadyMockWs {
        constructor() {
          this.readyState = 1;
          this.closed = false;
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
        close() {
          if (this.closed) {
            return;
          }
          this.closed = true;
          this.readyState = 3;
          const onClose = this.handlers.get('close');
          this.handlers.clear();
          if (onClose) {
            onClose();
          }
        }
      }
      /** @type {ReadyMockWs|null} */
      ReadyMockWs.last = null;

      configureEufyClientHooks({
        cams: [driveway, crib],
        bySerial: new Map([[driveway.getSerial(), driveway]]),
        isShuttingDown: () => false,
        WebSocket: /** @type {import('../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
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
          maskUi,
          statusSources: LOOPBACK_STATUS_SOURCES,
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

        const getMasks = await sendLoopbackRequest(port, 'GET', '/api/masks');
        assert.equal(getMasks.status, 200);
        const parsedMasks = JSON.parse(getMasks.body);
        assert.equal(parsedMasks.ok, true);
        assert.equal(parsedMasks.cameras.length, 2);
        assert.equal(parsedMasks.cameras[0].name, 'driveway');
        assert.equal(parsedMasks.cameras[1].name, 'crib');

        const postMasks = await sendLoopbackRequest(port, 'POST', '/api/masks');
        assert.equal(postMasks.status, 405);
        assert.equal(postMasks.headers.allow, 'GET, HEAD');

        const getMaskUi = await sendLoopbackRequest(port, 'GET', '/ui/masks');
        assert.equal(getMaskUi.status, 200);
        assert.equal(String(getMaskUi.headers['content-type'] || '').includes('text/html'), true);
        assert.ok(getMaskUi.headers['content-security-policy']);
        assert.equal(getMaskUi.body.includes('<canvas'), true);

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

        const plainWake = await sendLoopbackRequest(port, 'POST', '/api/wake/all', JSON.stringify({duration: 30}), {
          headers: {'Content-Type': 'text/plain'},
        });
        assert.equal(plainWake.status, 415);
        assert.equal(JSON.parse(plainWake.body).error_code, 'UNSUPPORTED_MEDIA_TYPE');
        assert.equal(wakes.length, 1);

        const missingCtWake = await sendLoopbackRequest(port, 'POST', '/api/wake/all', JSON.stringify({duration: 30}), {
          omitDefaultContentType: true,
        });
        assert.equal(missingCtWake.status, 415);
        assert.equal(JSON.parse(missingCtWake.body).error_code, 'UNSUPPORTED_MEDIA_TYPE');
        assert.equal(wakes.length, 1);

        const charsetWake = await sendLoopbackRequest(port, 'POST', '/api/wake/all', JSON.stringify({duration: 30}), {
          headers: {'Content-Type': 'application/json; charset=utf-8'},
        });
        assert.equal(charsetWake.status, 200);
        assert.equal(wakes.length, 2);

        const emptyPostWake = await sendLoopbackRequest(port, 'POST', '/api/wake/all');
        assert.equal(emptyPostWake.status, 200);
        assert.equal(wakes.length, 3);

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

        // Verify optional Bearer token auth keeps /healthz and /ui/masks open and guards /api/*
        const authServer = http.createServer(
          createHttpRequestHandler([driveway, crib], {
            wakeCameraExternal: (cam) => ({camera: cam.getName(), status: 'waking', mode: 'rtsp'}),
            isShuttingDown: () => false,
            httpToken: 'loopback-secret-token',
            maskUi,
            statusSources: LOOPBACK_STATUS_SOURCES,
          })
        );
        await /** @type {Promise<void>} */ (
          new Promise((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()))
        );
        const authPort = /** @type {import('node:net').AddressInfo} */ (authServer.address()).port;
        try {
          const authHealth = await sendLoopbackRequest(authPort, 'GET', '/healthz');
          assert.equal(authHealth.status, 200);
          assert.equal(authHealth.body, '{"ok":true}');

          const authMaskUi = await sendLoopbackRequest(authPort, 'GET', '/ui/masks');
          assert.equal(authMaskUi.status, 200);

          const unauthMasks = await sendLoopbackRequest(authPort, 'GET', '/api/masks');
          assert.equal(unauthMasks.status, 401);
          assert.equal(unauthMasks.headers['www-authenticate'], 'Bearer');

          const unauthCfg = await sendLoopbackRequest(authPort, 'GET', '/api/config');
          assert.equal(unauthCfg.status, 401);
          assert.equal(unauthCfg.headers['www-authenticate'], 'Bearer');
          assert.equal(JSON.parse(unauthCfg.body).error_code, 'UNAUTHORIZED');

          const unauthWake = await sendLoopbackRequest(
            authPort,
            'POST',
            '/api/wake/all',
            JSON.stringify({duration: 20})
          );
          assert.equal(unauthWake.status, 401);
          assert.equal(unauthWake.headers['www-authenticate'], 'Bearer');

          const wrongTokenStatus = await sendLoopbackRequest(authPort, 'GET', '/api/status', '', {
            headers: {Authorization: 'Bearer wrong-token'},
          });
          assert.equal(wrongTokenStatus.status, 401);

          const authedCfg = await sendLoopbackRequest(authPort, 'GET', '/api/config', '', {
            headers: {Authorization: 'Bearer loopback-secret-token'},
          });
          assert.equal(authedCfg.status, 200);

          const authedWake = await sendLoopbackRequest(
            authPort,
            'POST',
            '/api/wake/all',
            JSON.stringify({duration: 20}),
            {headers: {Authorization: 'Bearer loopback-secret-token'}}
          );
          assert.equal(authedWake.status, 200);
        } finally {
          authServer.closeAllConnections();
          await /** @type {Promise<void>} */ (new Promise((resolve) => authServer.close(() => resolve())));
        }

        // Verify shutdown drain: new requests get 503 while an in-flight snapshot finishes cleanly before close()
        const inFlightCam = new Camera(
          {serial: 'SN0000000302', name: 'driveway', title: 'Front Driveway', mode: 'rtsp'},
          {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'}
        );
        let inFlightShuttingDown = false;
        let encodeStarted = () => {};
        /** @type {(jpeg: Buffer|null) => void} */
        let releaseEncode = () => {};
        const encodeStartedPromise = new Promise((resolve) => {
          encodeStarted = () => resolve(undefined);
        });
        const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const inFlightServer = http.createServer(
          createHttpRequestHandler([inFlightCam], {
            wakeCameraExternal: (cam) => ({camera: cam.getName(), status: 'waking', mode: 'rtsp'}),
            isShuttingDown: () => inFlightShuttingDown,
            encodeSnapshotJpeg: () =>
              new Promise((resolve) => {
                releaseEncode = resolve;
                encodeStarted();
              }),
            statusSources: LOOPBACK_STATUS_SOURCES,
          })
        );
        await /** @type {Promise<void>} */ (
          new Promise((resolve) => inFlightServer.listen(0, '127.0.0.1', () => resolve()))
        );
        const inFlightPort = /** @type {import('node:net').AddressInfo} */ (inFlightServer.address()).port;
        let inFlightClosed = false;
        try {
          const inFlightReqPromise = sendLoopbackRequest(inFlightPort, 'GET', '/api/masks/driveway/snapshot.jpg', '', {
            headers: {Connection: 'close'},
          });
          await withTimeout(encodeStartedPromise, 'in-flight snapshot encode start');

          inFlightShuttingDown = true;
          const drainHealth = await sendLoopbackRequest(inFlightPort, 'GET', '/healthz', '', {
            headers: {Connection: 'close'},
          });
          assert.equal(drainHealth.status, 503);
          assert.equal(drainHealth.body, '{"ok":false}');

          const drainSnap = await sendLoopbackRequest(inFlightPort, 'GET', '/api/masks/driveway/snapshot.jpg', '', {
            headers: {Connection: 'close'},
          });
          assert.equal(drainSnap.status, 503);
          assert.equal(JSON.parse(drainSnap.body).error_code, 'BRIDGE_SHUTTING_DOWN');

          const closePromise = new Promise((resolve) => {
            inFlightServer.close(() => {
              inFlightClosed = true;
              resolve(undefined);
            });
          });
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(inFlightClosed, false, 'server.close() must wait for the in-flight snapshot response');

          releaseEncode(fakeJpeg);
          const inFlightRes = await withTimeout(inFlightReqPromise, 'in-flight snapshot response');
          assert.equal(inFlightRes.status, 200);
          assert.equal(inFlightRes.headers['content-type'], 'image/jpeg');
          assert.equal(inFlightRes.headers['content-length'], String(fakeJpeg.byteLength));
          await withTimeout(closePromise, 'in-flight server drain close');
          assert.equal(inFlightClosed, true);
        } finally {
          releaseEncode(null);
          if (!inFlightClosed) {
            inFlightServer.closeAllConnections();
            await /** @type {Promise<void>} */ (new Promise((resolve) => inFlightServer.close(() => resolve())));
          }
        }
      } finally {
        resetEufyWsSession();
        assert.equal(wsInst.closed, true, 'resetEufyWsSession must close the active WebSocket');
        server.closeAllConnections();
        await /** @type {Promise<void>} */ (new Promise((resolve) => server.close(() => resolve())));
      }
    }
  );
});
