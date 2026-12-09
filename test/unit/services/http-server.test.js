// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HTTP wake target resolution and /api/config + /api/status payload builders
 * (src/services/http-server.js, api-payloads.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');
const {TEST_TMP_DIR} = require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {FRAME} = require('../../../src/config');
const {Camera} = require('../../../src/domain/camera');
const {
  TRACE_EVENTS,
  traceEmit,
  triggerTraceWindow,
  initTraceSession,
  closeTraceSession,
} = require('../../../src/trace');
const {
  normalizeLookupKey,
  resolveTargetCameras,
  buildHealthPayload,
  buildConfigPayload,
  buildStatusPayload,
  buildMasksPayload,
  encodeCleanFrameToJpeg,
  createHttpRequestHandler,
} = require('../../../src/services/http-server');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('HTTP Wake Target Resolution & Server Endpoints (src/services/http-server.js)', () => {
  it('resolves "all", comma-separated names, hardware serials, and slugified titles without duplicates', () => {
    // Verify: resolves "all", comma-separated names, hardware serials, and slugified titles without duplicates.
    const cam1 = new Camera({serial: 'T8161T0000000000', name: 'driveway', title: 'Front Driveway'});
    const cam2 = new Camera({serial: 'T8214T2222222222', name: 'doorbell', title: 'Main Entrance Doorbell'});
    const cams = [cam1, cam2];

    assert.equal(normalizeLookupKey('Front Driveway'), 'front_driveway');
    assert.deepEqual(resolveTargetCameras('all', cams), [cam1, cam2]);
    assert.deepEqual(resolveTargetCameras('T8214T2222222222', cams), [cam2]);
    assert.deepEqual(resolveTargetCameras('front-driveway,doorbell,driveway', cams), [cam1, cam2]);
    assert.deepEqual(resolveTargetCameras('nonexistent_cam', cams), []);

    const health = buildHealthPayload(false);
    assert.deepEqual(health, {ok: true});
    assert.equal('ws_connected' in health, false);
    assert.equal('uptime_secs' in health, false);
    assert.equal('version' in health, false);
    assert.equal('commit' in health, false);

    cam1.updateDiscoveredRtspConfig('T8030P0000000000', 'rtsp://admin:secret@192.168.1.50/live0');
    const cfgPayload = buildConfigPayload(cams);
    assert.equal(typeof cfgPayload.version, 'string');
    assert.ok(cfgPayload.version && cfgPayload.version.length > 0);
    assert.equal(typeof cfgPayload.commit, 'string');
    assert.ok(cfgPayload.commit && cfgPayload.commit.length > 0);
    assert.equal(typeof cfgPayload.log_level, 'string');
    assert.equal(typeof cfgPayload.live_fps, 'number');
    assert.equal(typeof cfgPayload.idle_fps, 'number');
    assert.equal(typeof cfgPayload.backfill_enabled, 'boolean');
    assert.equal(cfgPayload.track_stuck_spotlight, false);
    assert.equal(typeof cfgPayload.view_has_priority, 'boolean');
    assert.equal(typeof cfgPayload.snapshot_capture_delay_secs, 'number');
    assert.equal(typeof cfgPayload.view_cooldown_secs, 'number');
    assert.equal(Array.isArray(cfgPayload.cameras), true);
    assert.equal(cfgPayload.cameras.length, 2);
    assert.equal(cfgPayload.cameras[0].name, 'driveway');
    assert.equal(cfgPayload.cameras[0].track_stuck_spotlight, false);
    assert.equal('homebase_rtsp_url' in cfgPayload.cameras[0], false);
    assert.equal(cfgPayload.cameras[0].rtsp_url, 'rtsp://***@192.168.1.50/live0');
    assert.equal(cfgPayload.cameras[0].hold_secs, 30);
    assert.equal(cfgPayload.cameras[1].name, 'doorbell');
    assert.equal(cfgPayload.cameras[1].rtsp_url, null);

    // Verify direct rtsp_url camera is rejected by canServeWakeRequest while /healthz remains ok
    const directOnlyPayload = buildConfigPayload([
      new Camera({name: 'baby_crib', rtsp_url: 'rtsp://192.168.1.50/live0', card_theme: 'none'}),
    ]);
    assert.equal(directOnlyPayload.use_rtsp, null);
    assert.equal(directOnlyPayload.backfill_enabled, null);
    assert.equal(directOnlyPayload.telemetry_poll_secs, null);
    assert.equal(directOnlyPayload.low_battery_threshold, null);
    assert.equal(directOnlyPayload.card_show_on_live, null);
  });

  it(
    'keeps /healthz minimal for frequent container probes and exposes full runtime details on ' +
      'GET/HEAD /api/status',
    async () => {
      // Verify /healthz omits camera arrays to minimize per-probe overhead, while /api/status
      // exposes upstream services, stations, summary counts, and every configured camera's state/telemetry.
      const {PassThrough} = require('node:stream');
      const t0 = 200000;

      const directLiveCam = new Camera(
        {
          name: 'play_mat_camera',
          title: 'Play Mat Camera',
          mode: 'rtsp',
          rtsp_url: 'rtsp://user:pass@192.0.2.51/live0',
        },
        {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '19:27'}
      );
      directLiveCam.beginSession('rtsp', t0 - 20000, true);
      directLiveCam.markRtspFrameReceived(t0 - 19500);

      const directDownCam = new Camera({
        name: 'kids_room_camera',
        title: 'Kids Room Camera',
        mode: 'rtsp',
        rtsp_url: 'rtsp://user:pass@192.0.2.52/live0',
      });
      directDownCam.recordRtspDirectProbeFailure('Connection refused');

      const sleepingEufyCam = new Camera({
        serial: 'T8161T0000000031',
        name: 'storage_cam',
        title: 'Storage Room Camera',
        station_serial: 'T8030T0000000030',
        mode: 'auto',
      });
      sleepingEufyCam.applyTelemetryProperties(
        {
          state: 1,
          model: 'T8161',
          softwareVersion: '3.4.3.0',
          battery: 96,
          chargingStatus: 2,
          wifiSignalLevel: 3,
          wifiRssi: -70,
          temperature: 20,
        },
        false,
        t0 - 10000
      );

      const waitingBfCam = new Camera({
        serial: 'T8214T0000000032',
        name: 'front_doorbell',
        title: 'Front Doorbell',
        station_serial: 'T8030T0000000030',
        mode: 'backfill',
      });
      waitingBfCam.applyTelemetryProperties(
        {state: 1, model: 'T8214', softwareVersion: '3.2.7.2', battery: 22, chargingStatus: 2},
        false,
        t0 - 10000
      );
      waitingBfCam.queueEventBackfill(t0 - 5000, {
        eventName: 'person detected',
        personName: '',
        reason: 'person',
        evPriority: 100,
        recordingActive: true,
      });

      const offlineEufyCam = new Camera({
        serial: 'T8161T0000000033',
        name: 'shed_cam',
        title: 'Shed Camera',
        station_serial: 'T8030T0000000030',
        mode: 'p2p',
      });
      offlineEufyCam.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2}, false, t0 - 10000);

      const cams = [directLiveCam, directDownCam, sleepingEufyCam, waitingBfCam, offlineEufyCam];

      // 1. /healthz payload is strictly {ok: true}/{ok: false} with zero external dependency or camera fields
      const minHealth = buildHealthPayload(false);
      assert.deepEqual(Object.keys(minHealth), ['ok']);
      assert.deepEqual(minHealth, {ok: true});
      assert.deepEqual(buildHealthPayload(true), {ok: false});
      assert.equal('ws_connected' in minHealth, false);
      assert.equal('uptime_secs' in minHealth, false);
      assert.equal('active_cameras' in minHealth, false);
      assert.equal('offline_cameras' in minHealth, false);

      // 2. buildStatusPayload includes services, stations, summary counts, and all 5 cameras
      const status = buildStatusPayload(cams, {shuttingDown: false, startMs: t0 - 60000, now: t0});
      assert.equal(status.ok, true);
      assert.equal(status.shutting_down, false);
      assert.equal(typeof status.version, 'string');
      assert.equal(typeof status.commit, 'string');
      assert.equal(status.uptime_secs, 60);
      assert.equal(typeof status.services.ws_connected, 'boolean');
      assert.equal(typeof status.services.initial_telemetry_loaded, 'boolean');
      assert.equal(status.services.frigate_connected, true);
      assert.equal(status.services.go2rtc_connected, true);
      assert.equal(status.stations.length, 1);
      assert.equal(status.stations[0].serial, 'T8030T0000000030');
      assert.deepEqual(status.stations[0].cameras, ['storage_cam', 'front_doorbell', 'shed_cam']);
      assert.equal(status.stations[0].p2p_busy, false);
      assert.equal(status.stations[0].active_p2p_camera, null);

      assert.equal(status.summary.total_cameras, 5);
      assert.equal(status.summary.streaming_cameras, 1);
      assert.equal(status.summary.waiting_cameras, 1);
      assert.equal(status.summary.sleeping_cameras, 1);
      assert.equal(status.summary.offline_cameras, 1);
      assert.equal(status.summary.low_battery_cameras, 1);
      assert.equal(status.summary.pending_backfills, 1);
      assert.equal(status.cameras.length, 5);
      assert.deepEqual(
        status.cameras.map((c) => [c.name, c.status]),
        [
          ['play_mat_camera', 'live'],
          ['kids_room_camera', 'disconnected'],
          ['storage_cam', 'asleep'],
          ['front_doorbell', 'waiting'],
          ['shed_cam', 'disconnected'],
        ]
      );
      assert.equal(status.cameras[0].rtsp_url, 'rtsp://***@192.0.2.51/live0');
      assert.equal(status.cameras[2].telemetry?.battery_pct, 96);
      assert.equal(status.cameras[4].offline, true);
      assert.equal(status.cameras[4].offline_reason, 'offline (low battery)');

      // 3. Direct-RTSP-only configuration sets ws_connected/initial_telemetry_loaded to null and stations to []
      const directOnlyStatus = buildStatusPayload([directLiveCam], {shuttingDown: false, startMs: t0 - 5000, now: t0});
      assert.equal(directOnlyStatus.services.ws_connected, null);
      assert.equal(directOnlyStatus.services.initial_telemetry_loaded, null);
      assert.deepEqual(directOnlyStatus.stations, []);

      // 4. HTTP handler serves GET/HEAD /api/status, HEAD /healthz (empty body), 405 on POST, and 503 on shutdown
      let shuttingDown = false;
      const handler = createHttpRequestHandler(cams, {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => shuttingDown,
      });

      const invokeRaw = async (/** @type {string} */ method, /** @type {string} */ url) => {
        const req = Object.assign(new PassThrough(), {method, url});
        /** @type {Record<string, string>} */
        const resHeaders = {};
        let statusCode = 0;
        let rawBody = '';
        const done = new Promise((resolve) => {
          const res = {
            setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
              resHeaders[String(k).toLowerCase()] = String(v);
            },
            writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
              statusCode = code;
              for (const [k, v] of Object.entries(hdrs)) {
                resHeaders[String(k).toLowerCase()] = String(v);
              }
            },
            end(/** @type {unknown} */ chunk = '') {
              rawBody += String(chunk || '');
              resolve(null);
            },
          };
          void handler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        });
        req.end();
        await done;
        return {status: statusCode, headers: resHeaders, body: rawBody};
      };

      const getStatusRes = await invokeRaw('GET', '/api/status');
      assert.equal(getStatusRes.status, 200);
      const parsedStatus = JSON.parse(getStatusRes.body);
      assert.equal(parsedStatus.ok, true);
      assert.equal(parsedStatus.cameras.length, 5);

      const headStatusRes = await invokeRaw('HEAD', '/api/status');
      assert.equal(headStatusRes.status, 200);
      assert.equal(headStatusRes.body, '');

      const headHealthRes = await invokeRaw('HEAD', '/healthz');
      assert.equal(headHealthRes.status, 200);
      assert.equal(headHealthRes.body, '');
      assert.equal(headHealthRes.headers['content-length'], '11');
      assert.equal(headHealthRes.headers.connection, 'close');

      const aliasHealthRes = await invokeRaw('GET', '/health?probe=1');
      assert.equal(aliasHealthRes.status, 200);
      assert.equal(aliasHealthRes.body, '{"ok":true}');

      const postHealthRes = await invokeRaw('POST', '/healthz');
      assert.equal(postHealthRes.status, 405);
      assert.equal(postHealthRes.headers.allow, 'GET, HEAD');
      assert.equal(JSON.parse(postHealthRes.body).error_code, 'METHOD_NOT_ALLOWED');

      const postStatusRes = await invokeRaw('POST', '/api/status');
      assert.equal(postStatusRes.status, 405);
      assert.equal(postStatusRes.headers.allow, 'GET, HEAD');
      assert.equal(JSON.parse(postStatusRes.body).error_code, 'METHOD_NOT_ALLOWED');

      shuttingDown = true;
      const downStatusRes = await invokeRaw('GET', '/api/status');
      assert.equal(downStatusRes.status, 503);
      const parsedDown = JSON.parse(downStatusRes.body);
      assert.equal(parsedDown.ok, false);
      assert.equal(parsedDown.shutting_down, true);
    }
  );
});

describe('HTTP API Payload Builders (src/services/api-payloads.js)', () => {
  it('builds the config and status payloads in api-payloads.js and keeps http-server.js exporting them', () => {
    // Verify: the read-only /api/config and /api/status payload builders live in their own module, and
    // http-server.js re-exports the identical functions so existing imports keep working.
    const payloads = require('../../../src/services/api-payloads');
    const server = require('../../../src/services/http-server');
    const payloadsMap = /** @type {Record<string, unknown>} */ (payloads);
    const serverMap = /** @type {Record<string, unknown>} */ (server);
    for (const name of ['buildConfigPayload', 'buildStatusPayload']) {
      assert.equal(typeof payloadsMap[name], 'function', name + ' must be exported by api-payloads.js');
      assert.equal(serverMap[name], payloadsMap[name], name + ' must be re-exported unchanged by http-server.js');
    }
    const emptyConfig = payloads.buildConfigPayload([]);
    assert.ok(Object.isFrozen(emptyConfig));
    assert.deepEqual(emptyConfig.cameras, []);
    const emptyStatus = payloads.buildStatusPayload([], {shuttingDown: true, startMs: 1000, now: 61000});
    assert.equal(emptyStatus.ok, false);
    assert.equal(emptyStatus.shutting_down, true);
    assert.equal(emptyStatus.uptime_secs, 60);
    assert.deepEqual(emptyStatus.stations, []);
    assert.equal(emptyStatus.summary.total_cameras, 0);
  });

  it('closes all active keep-alive connections in stopHttpServer during shutdown', (t) => {
    // Verify stopHttpServer invokes both server.close() and server.closeAllConnections().
    const http = require('node:http');
    const {startHttpServer, stopHttpServer} = require('../../../src/services/http-server');
    let closedCalled = false;
    let closedAllCalled = false;
    t.mock.method(http, 'createServer', () => ({
      on() {},
      listen() {},
      close() {
        closedCalled = true;
      },
      closeAllConnections() {
        closedAllCalled = true;
      },
    }));

    startHttpServer([], {wakeCameraExternal: () => ({}), isShuttingDown: () => false});
    stopHttpServer();
    assert.equal(closedCalled, true);
    assert.equal(closedAllCalled, true);
  });

  it('dispatches all HTTP endpoints and 405 Allow headers from frozen HTTP_ROUTE_SPECS', async () => {
    // Verify: declarative HTTP_ROUTE_SPECS table is deeply frozen and enforces consistent Allow / 405 responses
    // across /healthz, /health, /api/config, /api/status, and /api/wake.
    const {PassThrough} = require('node:stream');
    const {HTTP_ROUTE_SPECS} = require('../../../src/services/http-server');

    assert.equal(Array.isArray(HTTP_ROUTE_SPECS), true);
    assert.equal(Object.isFrozen(HTTP_ROUTE_SPECS), true);
    assert.equal(HTTP_ROUTE_SPECS.length, 10);
    for (const route of HTTP_ROUTE_SPECS) {
      assert.equal(Object.isFrozen(route), true);
      assert.equal(typeof route.id, 'string');
      assert.equal(typeof route.match, 'function');
      assert.equal(route.methods instanceof Set, true);
      assert.equal(typeof route.allowHeader, 'string');
      assert.equal(typeof route.methodHint, 'string');
      assert.equal(typeof route.handle, 'function');
      assert.deepEqual(Object.keys(route).sort(), ['allowHeader', 'handle', 'id', 'match', 'methodHint', 'methods']);
    }

    const handler = createHttpRequestHandler([], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
    });
    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk = '') {
            body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
            resolve(null);
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    const headConfig = await invoke('HEAD', '/api/config');
    assert.equal(headConfig.status, 200);
    assert.equal(headConfig.body, '');

    const postConfig = await invoke('POST', '/api/config');
    assert.equal(postConfig.status, 405);
    assert.equal(postConfig.headers.allow, 'GET, HEAD');
    assert.equal(JSON.parse(postConfig.body).error, 'Method not allowed; use GET or HEAD /api/config');

    const putAbsHealth = await invoke('PUT', 'http://127.0.0.1:8080/health');
    assert.equal(putAbsHealth.status, 405);
    assert.equal(putAbsHealth.headers.allow, 'GET, HEAD');
    assert.equal(JSON.parse(putAbsHealth.body).error, 'Method not allowed; use GET or HEAD /healthz');

    const deleteStatus = await invoke('DELETE', '/api/status');
    assert.equal(deleteStatus.status, 405);
    assert.equal(deleteStatus.headers.allow, 'GET, HEAD');

    const patchWake = await invoke('PATCH', '/api/wake/all');
    assert.equal(patchWake.status, 405);
    assert.equal(patchWake.headers.allow, 'POST, GET');
    assert.equal(JSON.parse(patchWake.body).error, 'Method not allowed; use POST or GET /api/wake/:cameras');

    const postTraceSummary = await invoke('POST', '/api/trace/summary');
    assert.equal(postTraceSummary.status, 405);
    assert.equal(postTraceSummary.headers.allow, 'GET, HEAD');
    assert.equal(JSON.parse(postTraceSummary.body).error, 'Method not allowed; use GET or HEAD /api/trace/summary');

    const postMasks = await invoke('POST', '/api/masks');
    assert.equal(postMasks.status, 405);
    assert.equal(postMasks.headers.allow, 'GET, HEAD');

    const postMaskSnap = await invoke('POST', '/api/masks/nursery/snapshot.jpg');
    assert.equal(postMaskSnap.status, 405);
    assert.equal(postMaskSnap.headers.allow, 'GET, HEAD');

    const getMaskProbe = await invoke('GET', '/api/masks/nursery/probe');
    assert.equal(getMaskProbe.status, 405);
    assert.equal(getMaskProbe.headers.allow, 'POST');

    const getMaskDebug = await invoke('GET', '/api/masks/nursery/debug');
    assert.equal(getMaskDebug.status, 405);
    assert.equal(getMaskDebug.headers.allow, 'POST');

    const postMaskUi = await invoke('POST', '/ui/masks');
    assert.equal(postMaskUi.status, 405);
    assert.equal(postMaskUi.headers.allow, 'GET, HEAD');

    const postMaskUiScript = await invoke('POST', '/ui/masks/app.js');
    assert.equal(postMaskUiScript.status, 405);
    assert.equal(postMaskUiScript.headers.allow, 'GET, HEAD');

    const unknownMaskAsset = await invoke('GET', '/ui/masks/unknown.js');
    assert.equal(unknownMaskAsset.status, 404);

    const traversalMaskAsset = await invoke('GET', '/ui/masks/../mask-ui.js');
    assert.equal(traversalMaskAsset.status, 404);

    const unknownRes = await invoke('GET', '/api/unknown');
    assert.equal(unknownRes.status, 404);
  });

  it('serves GET/HEAD /api/trace/summary across disabled and enabled flight recorder sessions', async () => {
    // Verify: GET/HEAD /api/trace/summary returns {ok: true, enabled: false} when disabled and live recorder
    // counters when enabled, while rejecting mutating methods with 405 Allow: GET, HEAD.
    const {PassThrough} = require('node:stream');
    const handler = createHttpRequestHandler([], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
    });
    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk = '') {
            body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
            resolve(null);
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    const disabledGet = await invoke('GET', '/api/trace/summary');
    assert.equal(disabledGet.status, 200);
    assert.deepEqual(JSON.parse(disabledGet.body), {ok: true, enabled: false});

    const disabledHead = await invoke('HEAD', '/api/trace/summary');
    assert.equal(disabledHead.status, 200);
    assert.equal(disabledHead.body, '');

    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'http-trace-summary-'));
    try {
      await initTraceSession([{name: 'driveway', mode: 'p2p'}], {
        traceDir,
        mode: 'adaptive',
        maxMb: 4,
        redact: 'default',
      });
      triggerTraceWindow(performance.now(), 30_000);
      traceEmit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1});

      const enabledGet = await invoke('GET', '/api/trace/summary');
      assert.equal(enabledGet.status, 200);
      const summary = JSON.parse(enabledGet.body);
      assert.equal(summary.ok, true);
      assert.equal(summary.enabled, true);
      assert.equal(summary.active, true);
      assert.equal(summary.mode, 'adaptive');
      assert.equal(summary.redact, 'default');
      assert.equal(summary.dir, traceDir);
      assert.equal(summary.active_error, null);
      assert.equal(typeof summary.records_written, 'number');
      assert.equal(typeof summary.dropped_records, 'number');
      assert.equal(typeof summary.rotations, 'number');
      assert.equal(summary.window_active, true);
      assert.equal(typeof summary.anomalies, 'number');

      const enabledHead = await invoke('HEAD', '/api/trace/summary');
      assert.equal(enabledHead.status, 200);
      assert.equal(enabledHead.body, '');
    } finally {
      await closeTraceSession();
      fs.rmSync(traceDir, {recursive: true, force: true});
    }

    const afterCloseGet = await invoke('GET', '/api/trace/summary');
    assert.equal(afterCloseGet.status, 200);
    assert.deepEqual(JSON.parse(afterCloseGet.body), {ok: true, enabled: false});
  });

  it('enforces Bearer token auth on /api/* when BRIDGE_HTTP_TOKEN is set while keeping /healthz open', async () => {
    // Verify: Bearer token auth protects all /api/* routes when configured while leaving /healthz and /health open.
    const {PassThrough} = require('node:stream');
    let wakeCalls = 0;
    const prevToken = process.env.BRIDGE_HTTP_TOKEN;
    process.env.BRIDGE_HTTP_TOKEN = 'unit-secret-token-42';
    /** @type {ReturnType<typeof createHttpRequestHandler>} */
    let handler;
    try {
      handler = createHttpRequestHandler([], {
        wakeCameraExternal: () => {
          wakeCalls += 1;
          return {status: 'waking'};
        },
        isShuttingDown: () => false,
      });
    } finally {
      if (prevToken === undefined) {
        delete process.env.BRIDGE_HTTP_TOKEN;
      } else {
        process.env.BRIDGE_HTTP_TOKEN = prevToken;
      }
    }

    /**
     * @param {string} method - HTTP method.
     * @param {string} url - Request URL.
     * @param {Record<string, string>} [reqHeaders={}] - Request headers.
     */
    const invoke = async (method, url, reqHeaders = {}) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: reqHeaders});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk = '') {
            body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
            resolve(null);
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    // Liveness probes and /ui/masks HTML shell remain unauthenticated (zero secrets or camera data)
    assert.equal((await invoke('GET', '/healthz')).status, 200);
    assert.equal((await invoke('HEAD', '/health')).status, 200);
    assert.equal((await invoke('GET', 'http://127.0.0.1:8080/health')).status, 200);
    const uiGet = await invoke('GET', '/ui/masks');
    assert.equal(uiGet.status, 200);
    assert.equal(uiGet.headers['content-type'], 'text/html; charset=utf-8');
    assert.ok(uiGet.body.includes('<canvas'));
    assert.equal(uiGet.body.includes('unit-secret-token-42'), false);
    const uiHead = await invoke('HEAD', '/ui/masks');
    assert.equal(uiHead.status, 200);
    assert.equal(uiHead.body, '');

    const cssGet = await invoke('GET', '/ui/masks/styles.css');
    assert.equal(cssGet.status, 200);
    assert.equal(cssGet.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(cssGet.body.includes('unit-secret-token-42'), false);
    const jsGet = await invoke('GET', '/ui/masks/app.js');
    assert.equal(jsGet.status, 200);
    assert.equal(jsGet.headers['content-type'], 'application/javascript; charset=utf-8');
    assert.equal(jsGet.body.includes('unit-secret-token-42'), false);
    const jsHead = await invoke('HEAD', '/ui/masks/app.js');
    assert.equal(jsHead.status, 200);
    assert.equal(jsHead.body, '');

    // Unauthenticated /api/* endpoints fail with 401 + WWW-Authenticate: Bearer before route/method dispatch
    for (const [method, url] of [
      ['GET', '/api/config'],
      ['GET', '/api/status'],
      ['GET', '/api/trace/summary'],
      ['GET', '/api/masks'],
      ['GET', '/api/masks/nursery/snapshot.jpg'],
      ['POST', '/api/masks/nursery/probe'],
      ['POST', '/api/masks/nursery/debug'],
      ['POST', '/api/wake/all'],
      ['POST', '/api/status'],
      ['GET', '/api/unknown'],
    ]) {
      const unauth = await invoke(method, url);
      assert.equal(unauth.status, 401, method + ' ' + url + ' must require Bearer auth');
      assert.equal(unauth.headers['www-authenticate'], 'Bearer');
      assert.equal(JSON.parse(unauth.body).error_code, 'UNAUTHORIZED');
    }

    const unauthHead = await invoke('HEAD', '/api/status');
    assert.equal(unauthHead.status, 401);
    assert.equal(unauthHead.headers['www-authenticate'], 'Bearer');
    assert.equal(unauthHead.body, '');

    // Wrong scheme, empty token, trailing tokens, and wrong token values all return 401
    for (const authHeader of [
      'Basic dXNlcjpwYXNz',
      'Bearer',
      'Bearer ',
      'Bearer unit-secret-token-42 extra',
      'Bearer wrong-token',
      'Bearer unit-secret-token-4',
    ]) {
      const badAuth = await invoke('GET', '/api/config', {authorization: authHeader});
      assert.equal(badAuth.status, 401, 'Must reject Authorization: ' + authHeader);
    }
    assert.equal(wakeCalls, 0);

    // Valid Bearer token (case-insensitive scheme) grants access to /api/*
    const okCfg = await invoke('GET', '/api/config', {authorization: 'Bearer unit-secret-token-42'});
    assert.equal(okCfg.status, 200);
    const okStatus = await invoke('GET', '/api/status', {authorization: 'bearer unit-secret-token-42'});
    assert.equal(okStatus.status, 200);
    const okTrace = await invoke('GET', '/api/trace/summary', {authorization: 'BEARER unit-secret-token-42'});
    assert.equal(okTrace.status, 200);
    const okMasks = await invoke('GET', '/api/masks', {authorization: 'Bearer unit-secret-token-42'});
    assert.equal(okMasks.status, 200);
  });

  it('serves GET/HEAD /api/masks with FSM state, tracked boxes, scores, backends, debug mode, and hints', async () => {
    // Verify: GET /api/masks exposes per-camera privacy mask FSM state, tracked boxes, scores, detector backend,
    // active debug mode, and configured approx_box hints, while re-exporting buildMasksPayload from api-payloads.js.
    const {PassThrough} = require('node:stream');
    const payloads = require('../../../src/services/api-payloads');
    const server = require('../../../src/services/http-server');
    assert.equal(server.buildMasksPayload, payloads.buildMasksPayload);

    const maskedCam = new Camera(
      {
        name: 'nursery_cam',
        title: 'Nursery Baby Cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.20:554/live0',
        privacy_masks: [
          {
            id: 'living_tv',
            target: 'tv',
            approx_box: [0.55, 0.15, 0.35, 0.35],
            cover: 'frost',
            frigate_mask: 'motion',
          },
          {
            id: 'wall_poster',
            target: 'region',
            approx_box: [0.05, 0.1, 0.2, 0.25],
            cover: 'black',
          },
        ],
      },
      {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '10:00'}
    );
    const tracker = maskedCam.getPrivacyMasks();
    assert.ok(tracker);
    tracker.setDebugOverlayOverride('outline', 600000, 100000);

    const plainCam = new Camera({
      serial: 'T8161T0000000099',
      name: 'driveway',
      title: 'Front Driveway',
      mode: 'rtsp',
    });

    const summary = buildMasksPayload([maskedCam, plainCam], {now: 105000});
    assert.equal(Object.isFrozen(summary), true);
    assert.equal(summary.ok, true);
    assert.equal(typeof summary.width, 'number');
    assert.equal(typeof summary.height, 'number');
    assert.equal(summary.cameras.length, 2);

    const c0 = summary.cameras[0];
    assert.equal(c0.name, 'nursery_cam');
    assert.equal(c0.title, 'Nursery Baby Cam');
    assert.equal(c0.enabled, true);
    assert.equal(c0.has_snapshot, true);
    assert.equal(c0.state, 'stable');
    assert.equal(c0.debug_overlay, 'outline');
    assert.equal(c0.debug_color, 'yellow');
    assert.equal(c0.backend, 'onnx');
    assert.deepEqual(c0.backends, ['onnx', 'static']);
    assert.equal(c0.hints.length, 2);
    assert.deepEqual(c0.hints[0], {id: 'living_tv', approx_box: [0.55, 0.15, 0.35, 0.35]});
    assert.equal(c0.masks.length, 2);
    assert.equal(c0.masks[0].id, 'living_tv');
    assert.equal(c0.masks[0].backend, 'onnx');
    assert.equal(c0.masks[0].detector, 'onnx');
    assert.equal(c0.masks[0].score, 0);
    assert.deepEqual(c0.masks[0].box, [0.55, 0.15, 0.35, 0.35]);
    assert.equal(c0.masks[1].id, 'wall_poster');
    assert.equal(c0.masks[1].backend, 'static');
    assert.equal(c0.masks[1].score, 1);

    const c1 = summary.cameras[1];
    assert.equal(c1.name, 'driveway');
    assert.equal(c1.enabled, false);
    assert.equal(c1.has_snapshot, false);
    assert.equal(c1.state, null);
    assert.equal(c1.debug_overlay, null);
    assert.equal(c1.backend, null);
    assert.deepEqual(c1.backends, []);
    assert.deepEqual(c1.hints, []);
    assert.deepEqual(c1.masks, []);

    const handler = createHttpRequestHandler([maskedCam, plainCam], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      now: () => 105000,
    });
    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk = '') {
            body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
            resolve(null);
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    const getRes = await invoke('GET', '/api/masks');
    assert.equal(getRes.status, 200);
    const parsed = JSON.parse(getRes.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.cameras.length, 2);
    assert.equal(parsed.cameras[0].debug_overlay, 'outline');

    const headRes = await invoke('HEAD', '/api/masks');
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, '');
  });

  it('serves clean rate-limited/deduped JPEGs on GET /api/masks/:camera/snapshot.jpg and handles errors', async (t) => {
    // Verify: GET /api/masks/:camera/snapshot.jpg encodes clean lastFrame (deduping concurrent calls and
    // rate-limiting rapid repeats), returns 404 on unknown camera, 400 on bad encoding, and 503 when unavailable.
    const childProcess = require('node:child_process');
    const {PassThrough} = require('node:stream');
    const {createFakeFfmpegProcess, finishFakeFfmpegProcess} = require('../../helpers/media-mocks');

    const cleanFrame = Buffer.alloc(FRAME, 0x3a);
    const camWithFrame = new Camera(
      {name: 'nursery_cam', title: 'Nursery Cam', mode: 'rtsp', rtsp_url: 'rtsp://192.0.2.20/live0'},
      {frame: cleanFrame, lastSeen: '10:00'}
    );
    const camNoFrame = new Camera({
      name: 'empty_cam',
      title: 'Empty Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.21/live0',
    });

    let clockMs = 50000;
    let shuttingDown = false;
    let encodeCalls = 0;
    /** @type {Array<{ resolve: (buf: Buffer|null) => void, frameCopy: Uint8Array }>} */
    const pendingEncodes = [];
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    const handler = createHttpRequestHandler([camWithFrame, camNoFrame], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => shuttingDown,
      now: () => clockMs,
      encodeSnapshotJpeg: (frameCopy) => {
        encodeCalls += 1;
        return new Promise((resolve) => {
          pendingEncodes.push({resolve, frameCopy});
        });
      },
    });

    const invokeBuf = (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk) {
            if (chunk) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            resolve({status, headers, body: Buffer.concat(chunks)});
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      return done;
    };

    // Unknown camera -> 404, malformed URI -> 400, no clean frame -> 503
    const notFound = await invokeBuf('GET', '/api/masks/missing_cam/snapshot.jpg');
    assert.equal(notFound.status, 404);
    assert.equal(JSON.parse(notFound.body.toString('utf8')).error_code, 'CAMERA_NOT_FOUND');

    const badUri = await invokeBuf('GET', '/api/masks/%E0%A4%A/snapshot.jpg');
    assert.equal(badUri.status, 400);
    assert.equal(JSON.parse(badUri.body.toString('utf8')).error_code, 'INVALID_TARGET_ENCODING');

    const noFrame = await invokeBuf('GET', '/api/masks/empty_cam/snapshot.jpg');
    assert.equal(noFrame.status, 503);
    assert.equal(JSON.parse(noFrame.body.toString('utf8')).error_code, 'SNAPSHOT_UNAVAILABLE');

    // HEAD checks frame readiness without invoking FFmpeg encoder
    const headOk = await invokeBuf('HEAD', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(headOk.status, 200);
    assert.equal(headOk.headers['content-type'], 'image/jpeg');
    assert.equal(headOk.body.length, 0);
    assert.equal(encodeCalls, 0);

    // Two concurrent GET requests deduplicate into a single encode pass using a private copy of clean lastFrame
    const p1 = invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    const p2 = invokeBuf('GET', '/api/masks/Nursery%20Cam/snapshot.jpg');
    await new Promise((r) => setImmediate(r));
    assert.equal(encodeCalls, 1);
    assert.equal(pendingEncodes.length, 1);
    assert.notEqual(pendingEncodes[0].frameCopy, cleanFrame, 'Encoder must receive an isolated copy of lastFrame');
    assert.equal(pendingEncodes[0].frameCopy[0], 0x3a);
    pendingEncodes.shift()?.resolve(fakeJpeg);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.headers['content-type'], 'image/jpeg');
    assert.equal(r1.headers['cache-control'], 'no-store');
    assert.deepEqual(r1.body, fakeJpeg);
    assert.deepEqual(r2.body, fakeJpeg);

    // Follow-up within rate-limit window serves cached JPEG without re-encoding
    clockMs += 500;
    const rCached = await invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(rCached.status, 200);
    assert.deepEqual(rCached.body, fakeJpeg);
    assert.equal(encodeCalls, 1);

    // After rate-limit window elapses, re-encodes; encoder failure returns 503
    clockMs += 2000;
    const pFail = invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    await new Promise((r) => setImmediate(r));
    assert.equal(encodeCalls, 2);
    pendingEncodes.shift()?.resolve(null);
    const rFail = await pFail;
    assert.equal(rFail.status, 503);
    assert.equal(JSON.parse(rFail.body.toString('utf8')).error_code, 'SNAPSHOT_UNAVAILABLE');

    // Shutdown returns 503 BRIDGE_SHUTTING_DOWN
    shuttingDown = true;
    const rDown = await invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(rDown.status, 503);
    assert.equal(JSON.parse(rDown.body.toString('utf8')).error_code, 'BRIDGE_SHUTTING_DOWN');

    // Default async FFmpeg encoder helper uses single-thread MJPEG pipe args and collects stdout bytes cleanly
    /** @type {string[]} */
    let capturedArgs = [];
    const fakeProc = createFakeFfmpegProcess();
    t.mock.method(childProcess, 'spawn', (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      capturedArgs = [...args];
      setImmediate(() => {
        finishFakeFfmpegProcess(fakeProc, {status: 0, stdout: fakeJpeg});
      });
      return fakeProc;
    });
    const encoded = await encodeCleanFrameToJpeg(cleanFrame);
    assert.deepEqual(encoded, fakeJpeg);
    assert.ok(capturedArgs.includes('-f') && capturedArgs.includes('mjpeg') && capturedArgs.includes('pipe:1'));
    assert.ok(capturedArgs.includes('-threads') && capturedArgs.includes('1'));
  });

  it('handles POST /api/masks/:camera/probe and POST /api/masks/:camera/debug with full validation', async () => {
    // Verify: POST /api/masks/:camera/probe triggers injected or tracker probe (404 unknown, 422 unmasked,
    // 413 oversized, 503 missing frame), and POST /api/masks/:camera/debug validates mode/ttl_secs (default 600),
    // updates setDebugOverlayOverride, and invokes the sleeping-card re-render hook.
    const {PassThrough} = require('node:stream');
    const cleanFrame = Buffer.alloc(FRAME, 0x44);
    const maskedCam = new Camera(
      {
        name: 'nursery_cam',
        title: 'Nursery Cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.20/live0',
        privacy_masks: [
          {
            id: 'living_tv',
            target: 'region',
            approx_box: [0.5, 0.15, 0.3, 0.3],
            cover: 'frost',
          },
        ],
      },
      {frame: cleanFrame, lastSeen: '10:00'}
    );
    const unmaskedCam = new Camera({
      name: 'porch_cam',
      title: 'Porch Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.22/live0',
    });

    let clockMs = 100000;
    let shuttingDown = false;
    /** @type {Camera[]} */
    const probeTargets = [];
    /** @type {Camera[]} */
    const rerenderedCams = [];

    const createInvoker = (/** @type {ReturnType<typeof createHttpRequestHandler>} */ handler) => {
      /**
       * @param {string} method - HTTP method.
       * @param {string} url - Request path.
       * @param {string} [bodyText=''] - Raw body text.
       * @param {Record<string, string>} [reqHeaders={}] - Request headers.
       */
      return async (method, url, bodyText = '', reqHeaders = {}) => {
        const req = Object.assign(new PassThrough(), {method, url, headers: reqHeaders});
        /** @type {Record<string, string>} */
        const headers = {};
        let status = 0;
        let body = '';
        const done = new Promise((resolve) => {
          const res = {
            setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
              headers[String(k).toLowerCase()] = String(v);
            },
            writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
              status = code;
              for (const [k, v] of Object.entries(hdrs)) {
                headers[String(k).toLowerCase()] = String(v);
              }
            },
            end(/** @type {unknown} */ chunk = '') {
              body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              resolve(null);
            },
          };
          void handler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        });
        req.end(bodyText);
        await done;
        return {status, headers, body};
      };
    };

    const invoke = createInvoker(
      createHttpRequestHandler([maskedCam, unmaskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => shuttingDown,
        now: () => clockMs,
        probeCameraMasks: async (cam) => {
          probeTargets.push(cam);
          return {applied: true, boxesChanged: true, stale: false};
        },
        rerenderSleepingCards: (cam) => {
          rerenderedCams.push(cam);
        },
      })
    );

    // Probe validation: 404 unknown, 400 malformed URI, 422 unmasked, 413 oversized
    assert.equal((await invoke('POST', '/api/masks/unknown_cam/probe')).status, 404);
    assert.equal((await invoke('POST', '/api/masks/%E0%A4%A/probe')).status, 400);
    const unmaskedProbe = await invoke('POST', '/api/masks/porch_cam/probe');
    assert.equal(unmaskedProbe.status, 422);
    assert.equal(JSON.parse(unmaskedProbe.body).error_code, 'UNSUPPORTED_OPERATION');

    const hugeBody = JSON.stringify({pad: 'x'.repeat(20000)});
    const probeTooLarge = await invoke('POST', '/api/masks/nursery_cam/probe', hugeBody, {
      'content-type': 'application/json',
    });
    assert.equal(probeTooLarge.status, 413);

    // Probe success via injected callback
    const probeOk = await invoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(probeOk.status, 200);
    const probeJson = JSON.parse(probeOk.body);
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.camera, 'nursery_cam');
    assert.equal(probeJson.applied, true);
    assert.equal(probeJson.boxes_changed, true);
    assert.equal(probeJson.stale, false);
    assert.equal('error' in probeJson, false);
    assert.equal('top_scores' in probeJson, false);
    assert.equal(probeTargets.length, 1);
    assert.equal(probeTargets[0], maskedCam);

    // Probe forwards optional error and top_scores diagnostics when returned by probeCameraMasks
    const diagInvoke = createInvoker(
      createHttpRequestHandler([maskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => false,
        now: () => clockMs,
        probeCameraMasks: async () => ({
          applied: false,
          boxesChanged: false,
          stale: false,
          error: 'onnx timeout',
          topScores: {tv: 0.31},
        }),
      })
    );
    const diagProbe = await diagInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(diagProbe.status, 200);
    const diagJson = JSON.parse(diagProbe.body);
    assert.equal(diagJson.error, 'onnx timeout');
    assert.deepEqual(diagJson.top_scores, {tv: 0.31});

    // Debug validation: 404 unknown, 422 unmasked, 400 invalid mode/ttl, 413 oversized
    const jsonHeaders = {'content-type': 'application/json'};
    assert.equal((await invoke('POST', '/api/masks/unknown_cam/debug', '{"mode":"outline"}', jsonHeaders)).status, 404);
    assert.equal((await invoke('POST', '/api/masks/porch_cam/debug', '{"mode":"outline"}', jsonHeaders)).status, 422);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{}', jsonHeaders)).status, 400);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"bogus"}', jsonHeaders)).status, 400);
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":-5}', jsonHeaders)).status,
      400
    );
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":true}', jsonHeaders)).status,
      400
    );
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":999999}', jsonHeaders))
        .status,
      400
    );
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', hugeBody, jsonHeaders)).status, 413);

    // Debug default TTL (600s) updates tracker override and triggers sleeping-card re-render hook
    const debugOutline = await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline"}', jsonHeaders);
    assert.equal(debugOutline.status, 200);
    const debugOutlineJson = JSON.parse(debugOutline.body);
    assert.equal(debugOutlineJson.ok, true);
    assert.equal(debugOutlineJson.camera, 'nursery_cam');
    assert.equal(debugOutlineJson.mode, 'outline');
    assert.equal(debugOutlineJson.ttl_secs, 600);
    assert.equal(debugOutlineJson.expires_at, clockMs + 600000);
    const tracker = maskedCam.getPrivacyMasks();
    assert.ok(tracker);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 599999), 'outline');
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 600000), 'off');
    assert.equal(rerenderedCams.length, 1);
    assert.equal(rerenderedCams[0], maskedCam);

    // Explicit TTL and off mode
    const debugGrid = await invoke(
      'POST',
      '/api/masks/nursery_cam/debug',
      '{"mode":"grid","ttl_secs":120}',
      jsonHeaders
    );
    assert.equal(debugGrid.status, 200);
    assert.equal(JSON.parse(debugGrid.body).expires_at, clockMs + 120000);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 119999), 'grid');
    assert.equal(rerenderedCams.length, 2);

    const debugOff = await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"off"}', jsonHeaders);
    assert.equal(debugOff.status, 200);
    const debugOffJson = JSON.parse(debugOff.body);
    assert.equal(debugOffJson.mode, 'off');
    assert.equal(debugOffJson.ttl_secs, 0);
    assert.equal(debugOffJson.expires_at, null);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs), 'off');
    assert.equal(rerenderedCams.length, 3);

    // Fallback tracker probe when probeCameraMasks hook is omitted (uses tracker.runProbe directly)
    const fallbackInvoke = createInvoker(
      createHttpRequestHandler([maskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => false,
        now: () => clockMs,
      })
    );
    const fallbackProbe = await fallbackInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(fallbackProbe.status, 200);
    assert.equal(JSON.parse(fallbackProbe.body).applied, true);

    maskedCam.getFrames().setLastFrame(null);
    const fallbackNoFrame = await fallbackInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(fallbackNoFrame.status, 503);
    assert.equal(JSON.parse(fallbackNoFrame.body).error_code, 'SNAPSHOT_UNAVAILABLE');

    // Shutdown blocks both probe and debug with 503
    shuttingDown = true;
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/probe')).status, 503);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"full"}', jsonHeaders)).status, 503);
  });
});
