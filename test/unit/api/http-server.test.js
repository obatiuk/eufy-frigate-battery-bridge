// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HTTP wake target resolution and /api/config + /api/status payload builders
 * (src/api/http-server.js, payloads.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');
const {TEST_TMP_DIR} = require('../../helpers/test-env');
const {withFreshSrcModules} = require('../../helpers/fresh-modules');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {FRAME, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {MASK_UI_HANDLERS} = require('../../../src/detection');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {
  TRACE_EVENTS,
  traceEmit,
  triggerTraceWindow,
  initTraceSession,
  closeTraceSession,
} = require('../../../src/infra/trace');
const {
  normalizeLookupKey,
  resolveTargetCameras,
  buildHealthPayload,
  buildConfigPayload,
  buildStatusPayload,
  buildMasksPayload,
  createHttpRequestHandler,
} = require('../../../src/api/http-server');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('HTTP Wake Target Resolution & Server Endpoints (src/api/http-server.js)', () => {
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
    assert.equal(cfgPayload.version, '0.0.7');
    assert.equal(cfgPayload.commit, 'dev');
    assert.equal(cfgPayload.log_level, 'error');
    assert.equal(cfgPayload.live_fps, 15);
    assert.equal(cfgPayload.idle_fps, 5);
    assert.equal(cfgPayload.backfill_enabled, true);
    assert.equal(cfgPayload.track_stuck_spotlight, false);
    assert.equal(cfgPayload.view_has_priority, true);
    assert.equal(cfgPayload.snapshot_capture_delay_secs, 3);
    assert.equal(cfgPayload.view_cooldown_secs, 5);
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
      assert.equal('eufy_connected' in minHealth, false);
      assert.equal('ws_connected' in minHealth, false);
      assert.equal('uptime_secs' in minHealth, false);
      assert.equal('active_cameras' in minHealth, false);
      assert.equal('offline_cameras' in minHealth, false);

      // 2. buildStatusPayload includes services, stations, summary counts, and all 5 cameras
      const status = buildStatusPayload(cams, {shuttingDown: false, startMs: t0 - 60000, now: t0});
      assert.equal(status.ok, true);
      assert.equal(status.shutting_down, false);
      assert.equal(status.version, '0.0.7');
      assert.equal(status.commit, 'dev');
      assert.equal(status.uptime_secs, 60);
      assert.equal(status.services.eufy_connected, false);
      assert.equal(status.services.initial_telemetry_loaded, false);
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

      // 3. Direct-RTSP-only configuration sets eufy_connected/initial_telemetry_loaded to null and stations to []
      const directOnlyStatus = buildStatusPayload([directLiveCam], {shuttingDown: false, startMs: t0 - 5000, now: t0});
      assert.equal(directOnlyStatus.services.eufy_connected, null);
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

describe('HTTP API Payload Builders (src/api/payloads.js)', () => {
  it('builds the config and status payloads in api-payloads.js and keeps http-server.js exporting them', () => {
    // Verify: the read-only /api/config and /api/status payload builders live in their own module, and
    // http-server.js re-exports the identical functions so existing imports keep working.
    const payloads = require('../../../src/api/payloads');
    const server = require('../../../src/api/http-server');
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
    const {startHttpServer, stopHttpServer} = require('../../../src/api/http-server');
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
    const {HTTP_ROUTE_SPECS} = require('../../../src/api/http-server');

    assert.equal(Array.isArray(HTTP_ROUTE_SPECS), true);
    assert.equal(Object.isFrozen(HTTP_ROUTE_SPECS), true);
    assert.equal(HTTP_ROUTE_SPECS.length, 12);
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
      maskUi: MASK_UI_HANDLERS,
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
      maskUi: MASK_UI_HANDLERS,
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
        maskUi: MASK_UI_HANDLERS,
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
    const payloads = require('../../../src/api/payloads');
    const server = require('../../../src/api/http-server');
    assert.equal(server.buildMasksPayload, payloads.buildMasksPayload);

    const maskedCfg = {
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
    };
    const maskedCam = new Camera(maskedCfg, {
      frame: Buffer.alloc(FRAME, 0x22),
      lastSeen: '10:00',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(maskedCfg)),
    });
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

  it('returns 400 INVALID_REQUEST on malformed URL and 500 INTERNAL_ERROR on uncaught handler throw', async (t) => {
    // Verify: malformed URLs produce 400 INVALID_REQUEST and unexpected route errors log and return 500.
    const {PassThrough} = require('node:stream');
    const {log} = require('../../../src/infra/logger');
    /** @type {string[]} */
    const errorLogs = [];
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errorLogs.push(String(msg));
    });

    const handler = createHttpRequestHandler([], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      maskUi: {
        isMaskUiPathname: () => {
          throw new Error('boom-route-handler');
        },
        writeMaskUiResponse: () => false,
      },
    });
    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader() {},
          writeHead(/** @type {number} */ code) {
            status = code;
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
      return {status, json: body ? JSON.parse(body) : {}};
    };

    const badUrl = await invoke('GET', 'http://[invalid-url');
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.json.ok, false);
    assert.equal(badUrl.json.error_code, 'INVALID_REQUEST');
    assert.equal(badUrl.json.error, 'Malformed request URL');

    const internalErr = await invoke('GET', '/anything');
    assert.equal(internalErr.status, 500);
    assert.equal(internalErr.json.ok, false);
    assert.equal(internalErr.json.error_code, 'INTERNAL_ERROR');
    assert.equal(internalErr.json.error, 'Internal server error');
    assert.equal(
      errorLogs.some((m) => m.includes('HTTP request handler error:') && m.includes('boom-route-handler')),
      true
    );
  });

  it('guards startHttpServer for port<=0, double start, error before/after listening, and Bearer log', (t) => {
    // Verify: startHttpServer skips port<=0, ignores double starts, exits(1) only on pre-listen errors,
    // logs post-listen errors without exiting, and logs Bearer auth notice when httpToken is configured.
    const http = require('node:http');
    const {EventEmitter} = require('node:events');
    const {log} = require('../../../src/infra/logger');
    const {startHttpServer, stopHttpServer} = require('../../../src/api/http-server');

    /** @type {string[]} */
    const infoLogs = [];
    /** @type {string[]} */
    const errorLogs = [];
    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infoLogs.push(String(msg));
    });
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errorLogs.push(String(msg));
    });
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });

    let createCalls = 0;
    /** @type {Array<EventEmitter & { listenCalls: number, onListen: (() => void)|null }>} */
    const createdServers = [];
    t.mock.method(http, 'createServer', () => {
      createCalls += 1;
      const srv = Object.assign(new EventEmitter(), {
        listenCalls: 0,
        onListen: /** @type {(() => void)|null} */ (null),
        listen(/** @type {number} */ _port, /** @type {string} */ _host, /** @type {() => void} */ cb) {
          this.listenCalls += 1;
          this.onListen = cb;
        },
        close() {},
        closeAllConnections() {},
      });
      createdServers.push(srv);
      return srv;
    });

    // 1. Pre-listen error calls process.exit(1); double-start is ignored.
    startHttpServer([], {wakeCameraExternal: () => ({}), httpToken: 'secret-token'});
    startHttpServer([], {wakeCameraExternal: () => ({}), httpToken: 'secret-token'});
    assert.equal(createCalls, 1);
    assert.equal(createdServers[0].listenCalls, 1);

    createdServers[0].emit('error', new Error('EADDRINUSE'));
    assert.deepEqual(exitCodes, [1]);
    assert.equal(
      errorLogs.some((m) => m.includes('EADDRINUSE')),
      true
    );

    // 2. Listening logs Bearer auth notice; post-listen error logs without calling process.exit.
    assert.ok(createdServers[0].onListen);
    createdServers[0].onListen();
    assert.equal(
      infoLogs.some((m) => m.includes('; Bearer auth enabled on /api/*')),
      true
    );
    exitCodes.length = 0;
    createdServers[0].emit('error', new Error('ECONNRESET'));
    assert.deepEqual(exitCodes, []);
    assert.equal(
      errorLogs.some((m) => m.includes('ECONNRESET')),
      true
    );
    stopHttpServer();

    // 3. No token omits Bearer auth notice.
    infoLogs.length = 0;
    startHttpServer([], {wakeCameraExternal: () => ({}), httpToken: ''});
    assert.ok(createdServers[1].onListen);
    createdServers[1].onListen();
    assert.equal(
      infoLogs.some((m) => m.includes('Bearer auth enabled')),
      false
    );
    stopHttpServer();

    // 4. HTTP_PORT <= 0 skips server creation completely.
    withFreshSrcModules({BRIDGE_HTTP_PORT: '0'}, () => {
      const disabledHttp = require('../../../src/api/http-server');
      const beforeCalls = createCalls;
      disabledHttp.startHttpServer([], {wakeCameraExternal: () => ({})});
      assert.equal(createCalls, beforeCalls);
    });
  });

  it('serves /healthz immediately and binds/clears detection handlers via setDetectionHandlers', async (t) => {
    // Verify: startHttpServer answers /healthz immediately before setDetectionHandlers() binds probeCamera and maskUi,
    // returns 404 for /ui/masks before binding and after clearing with null, dispatches /ui/masks and /probe after
    // binding, and ignores setDetectionHandlers() safely when no server is active.
    const http = require('node:http');
    const {PassThrough} = require('node:stream');
    const {startHttpServer, stopHttpServer, setDetectionHandlers} = require('../../../src/api/http-server');

    /** @type {((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown)|null} */
    let capturedHandler = null;
    t.mock.method(
      http,
      'createServer',
      (
        /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} */ fn
      ) => {
        capturedHandler = fn;
        return {
          on() {},
          listen() {},
          close() {},
          closeAllConnections() {},
        };
      }
    );

    // Safe no-op before startHttpServer()
    assert.doesNotThrow(() => {
      setDetectionHandlers(null);
    });

    const maskedCfg = resolveCameraConfig({
      name: 'late_bind_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/late_bind',
      privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const maskedCam = new Camera(maskedCfg, {
      frame: Buffer.alloc(FRAME, 0x22),
      lastSeen: '12:00',
      privacyMasks: new PrivacyMaskTracker(maskedCfg),
    });
    /** @type {Camera[]} */
    const cams = [];
    startHttpServer(cams, {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
    });
    assert.ok(capturedHandler);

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
        if (capturedHandler) {
          void capturedHandler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        }
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    try {
      // Before initCameras() / setDetectionHandlers(): /healthz is 200, /ui/masks is 404, /api/masks is 200
      const healthBefore = await invoke('GET', '/healthz');
      assert.equal(healthBefore.status, 200);
      assert.equal(healthBefore.body, '{"ok":true}');
      assert.equal((await invoke('GET', '/ui/masks')).status, 404);
      const masksBefore = await invoke('GET', '/api/masks');
      assert.equal(masksBefore.status, 200);
      assert.deepEqual(JSON.parse(masksBefore.body).cameras, []);

      cams.push(maskedCam);
      let probeCalls = 0;
      setDetectionHandlers({
        probeCamera: async () => {
          probeCalls += 1;
          return {applied: true, boxesChanged: false, stale: false};
        },
        maskUi: MASK_UI_HANDLERS,
      });

      const uiAfter = await invoke('GET', '/ui/masks');
      assert.equal(uiAfter.status, 200);
      assert.equal(uiAfter.headers['content-type'], 'text/html; charset=utf-8');

      const probeAfter = await invoke('POST', '/api/masks/late_bind_cam/probe');
      assert.equal(probeAfter.status, 200);
      assert.equal(probeCalls, 1);
      assert.equal(JSON.parse(probeAfter.body).applied, true);

      // Clearing with null (e.g. privacy masks disabled) unbinds /ui/masks and probeCamera
      setDetectionHandlers(null);
      assert.equal((await invoke('GET', '/ui/masks')).status, 404);
      const probeCleared = await invoke('POST', '/api/masks/late_bind_cam/probe');
      assert.equal(probeCleared.status, 200);
      assert.equal(probeCalls, 1);
    } finally {
      stopHttpServer();
    }
  });

  it('respects explicit maskUi null and static MASK_UI_HANDLERS overrides across setDetectionHandlers', async (t) => {
    // Verify: explicit maskUi: null stays 404 even when setDetectionHandlers binds maskUi, and explicit
    // maskUi: MASK_UI_HANDLERS stays 200 even after setDetectionHandlers(null) clears late-bound handlers.
    const http = require('node:http');
    const {PassThrough} = require('node:stream');
    const {startHttpServer, stopHttpServer, setDetectionHandlers} = require('../../../src/api/http-server');

    /** @type {((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown)|null} */
    let capturedHandler = null;
    t.mock.method(
      http,
      'createServer',
      (
        /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} */ fn
      ) => {
        capturedHandler = fn;
        return {on() {}, listen() {}, close() {}, closeAllConnections() {}};
      }
    );

    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
      let status = 0;
      const done = new Promise((resolve) => {
        const res = {
          setHeader() {},
          writeHead(/** @type {number} */ code) {
            status = code;
          },
          end() {
            resolve(null);
          },
        };
        if (capturedHandler) {
          void capturedHandler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        }
      });
      req.end();
      await done;
      return status;
    };

    startHttpServer([], {wakeCameraExternal: () => ({}), isShuttingDown: () => false, maskUi: null});
    try {
      setDetectionHandlers({
        probeCamera: async () => ({applied: true}),
        maskUi: MASK_UI_HANDLERS,
      });
      assert.equal(await invoke('GET', '/ui/masks'), 404);
    } finally {
      stopHttpServer();
    }

    startHttpServer([], {wakeCameraExternal: () => ({}), isShuttingDown: () => false, maskUi: MASK_UI_HANDLERS});
    try {
      setDetectionHandlers(null);
      assert.equal(await invoke('GET', '/ui/masks'), 200);
    } finally {
      stopHttpServer();
    }
  });

  it(
    'binds and clears late-initialized StatusSources via setStatusSources ' + 'across status, masks, and wake',
    async (t) => {
      // Verify: startHttpServer uses DISCONNECTED_STATUS_SOURCES before setStatusSources() binds live probes,
      // forwards bound StatusSources to /api/status, /api/masks, and /api/wake, and resets on setStatusSources(null).
      const http = require('node:http');
      const {PassThrough} = require('node:stream');
      const serverMod = /** @type {typeof import('../../../src/api/http-server')} */ (
        require('../../../src/api/http-server')
      );
      const {startHttpServer, stopHttpServer, setStatusSources} = serverMod;
      assert.equal(typeof setStatusSources, 'function');

      /** @type {import('node:http').RequestListener|null} */
      let capturedHandler = null;
      t.mock.method(http, 'createServer', (/** @type {import('node:http').RequestListener} */ fn) => {
        capturedHandler = fn;
        return {on() {}, listen() {}, close() {}, closeAllConnections() {}};
      });

      const maskedCfg = resolveCameraConfig({
        serial: 'T8161T0000000199',
        name: 'status_port_cam',
        mode: 'p2p',
        privacy_masks: [
          {id: 'shelf', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2], cover: 'black', frigate_mask: 'motion'},
        ],
      });
      const cam = new Camera(maskedCfg, {
        frame: Buffer.alloc(FRAME, 0x22),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(maskedCfg),
      });
      const cams = [cam];
      let wakeCalls = 0;

      const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
        const req = Object.assign(new PassThrough(), {method, url, headers: {}});
        let status = 0;
        let body = '';
        const done = new Promise((resolve) => {
          const res = {
            setHeader() {},
            writeHead(/** @type {number} */ code) {
              status = code;
            },
            end(/** @type {unknown} */ chunk = '') {
              body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              resolve(null);
            },
          };
          if (capturedHandler) {
            void capturedHandler(
              /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
              /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
            );
          }
        });
        req.end();
        await done;
        return {status, json: body ? JSON.parse(body) : {}};
      };

      // Safe no-op when server is not started
      setStatusSources(null);

      startHttpServer(cams, {
        wakeCameraExternal: (target) => {
          wakeCalls += 1;
          return {camera: target.getName(), status: 'waking'};
        },
        isShuttingDown: () => false,
      });

      try {
        const earlyStatus = await invoke('GET', '/api/status');
        assert.equal(earlyStatus.status, 200);
        assert.equal(earlyStatus.json.services.eufy_connected, false);
        assert.equal(earlyStatus.json.services.initial_telemetry_loaded, false);

        const earlyMasks = await invoke('GET', '/api/masks');
        assert.equal(earlyMasks.status, 200);
        assert.equal(earlyMasks.json.cameras[0].frigate_sync.connected, false);

        const earlyWake = await invoke('POST', '/api/wake/status_port_cam');
        assert.equal(earlyWake.status, 503);
        assert.equal(earlyWake.json.error_code, 'EUFY_DISCONNECTED');
        assert.equal(wakeCalls, 0);

        setStatusSources(
          Object.freeze({
            isEufyReady: () => true,
            isEufyTelemetryLoaded: () => true,
            isFrigateConnected: () => true,
            isGo2rtcConnected: () => true,
            getCameraPrivacyMaskSyncSummary: () =>
              Object.freeze({
                connected: true,
                motionCount: 1,
                objectsCount: 0,
                lastPushAt: 1_700_000_099_000,
              }),
          })
        );

        const boundStatus = await invoke('GET', '/api/status');
        assert.equal(boundStatus.json.services.eufy_connected, true);
        assert.equal(boundStatus.json.services.initial_telemetry_loaded, true);

        const boundMasks = await invoke('GET', '/api/masks');
        assert.deepEqual(boundMasks.json.cameras[0].frigate_sync, {
          connected: true,
          configured_count: 1,
          motion_count: 1,
          objects_count: 0,
          synced: true,
          last_push_at: 1_700_000_099_000,
        });

        const boundWake = await invoke('POST', '/api/wake/status_port_cam');
        assert.equal(boundWake.status, 200);
        assert.equal(wakeCalls, 1);

        setStatusSources(null);
        const clearedWake = await invoke('POST', '/api/wake/status_port_cam');
        assert.equal(clearedWake.status, 503);
        assert.equal(clearedWake.json.error_code, 'EUFY_DISCONNECTED');
      } finally {
        stopHttpServer();
      }
    }
  );

  it('mounts /onvif/* SOAP (outside /api/* Bearer auth) and Bearer-protected POST /api/ptz/:camera', async () => {
    const {PassThrough} = require('node:stream');
    const {setPtzHandlers} = require('../../../src/api/http-server');
    assert.equal(typeof setPtzHandlers, 'function');

    const cam = new Camera({
      serial: 'SN0000003201',
      name: 'mux_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    let movedDir = '';
    const handler = createHttpRequestHandler([cam], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      httpToken: 'changeme',
      ptzHandlers: {
        startContinuousMove: async () => ({ok: true, code: 'OK'}),
        stopMove: () => ({ok: true, code: 'OK'}),
        moveStep: async (_c, dir) => {
          movedDir = dir;
          return {ok: true, code: 'OK'};
        },
        moveRelative: async () => ({ok: true, code: 'OK'}),
        gotoPreset: async () => ({ok: true, code: 'OK'}),
        savePreset: async () => ({ok: true, code: 'OK'}),
        deletePreset: async () => ({ok: true, code: 'OK'}),
        calibrate: async () => ({ok: true, code: 'OK'}),
        gotoHome: async () => ({ok: true, code: 'OK'}),
        setHomePosition: async () => ({ok: true, code: 'OK'}),
      },
    });

    const invoke = async (
      /** @type {string} */ method,
      /** @type {string} */ url,
      /** @type {{ headers?: Record<string, string>, body?: string }} */ opts = {}
    ) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: opts.headers || {}});
      let status = 0;
      let body = '';
      const done = new Promise((resolve) => {
        const res = {
          setHeader() {},
          writeHead(/** @type {number} */ code) {
            status = code;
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
      req.end(opts.body || '');
      await done;
      return {status, body};
    };

    // Unauthenticated ONVIF GetSystemDateAndTime succeeds even when httpToken='changeme'.
    const onvifTime = await invoke('POST', '/onvif/device_service', {
      headers: {'content-type': 'application/soap+xml'},
      body:
        '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
        'xmlns:tds="http://www.onvif.org/ver10/device/wsdl">' +
        '<s:Body><tds:GetSystemDateAndTime/></s:Body></s:Envelope>',
    });
    assert.equal(onvifTime.status, 200);
    assert.equal(onvifTime.body.includes('GetSystemDateAndTimeResponse'), true);

    // POST /api/ptz/:camera requires Bearer token when httpToken='changeme'.
    const unauthRest = await invoke('POST', '/api/ptz/mux_ptz', {
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({action: 'move', direction: 'right'}),
    });
    assert.equal(unauthRest.status, 401);

    const authedRest = await invoke('POST', '/api/ptz/mux_ptz', {
      headers: {authorization: 'Bearer changeme', 'content-type': 'application/json'},
      body: JSON.stringify({action: 'move', direction: 'right'}),
    });
    assert.equal(authedRest.status, 200);
    assert.equal(movedDir, 'right');
  });
});
