// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for application bootstrap, privacy-mask locator wiring, persisted-box startup restore,
 * HTTP mask probe/debug hook wiring, and graceful shutdown drain (src/app.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {TEST_CACHE_DIR} = require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
const {FRAME, W, H, resolveCameraConfig} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../src/domain/privacy-mask');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {resetFrigateMaskSyncState} = require('../../src/services/frigate-masks');
const {createHttpRequestHandler} = require('../../src/services/http-server');
const {
  initCameras,
  buildHttpServerHooks,
  logStartupPrivacyMasks,
  shutdownBridge,
  resetBridgeShutdownForTests,
} = require('../../src/app');
const {log} = require('../../src/logger');

/**
 * Builds a clean solid-luma YUV420p frame Buffer (`FRAME` bytes).
 *
 * @param {number} [luma=200] - Uniform Y plane value.
 * @returns {Buffer}
 */
function createCleanYuvFrame(luma = 200) {
  const buf = Buffer.alloc(FRAME);
  buf.fill(luma, 0, W * H);
  buf.fill(128, W * H);
  return buf;
}

/**
 * Reads the Y luma value at normalized `(nx, ny)` in a raw YUV420p frame buffer.
 *
 * @param {Uint8Array} frame - YUV420p buffer.
 * @param {number} nx - Normalized X coordinate in `[0, 1]`.
 * @param {number} ny - Normalized Y coordinate in `[0, 1]`.
 * @returns {number}
 */
function sampleLumaAt(frame, nx, ny) {
  const x = Math.min(W - 1, Math.max(0, Math.floor(nx * W)));
  const y = Math.min(H - 1, Math.max(0, Math.floor(ny * H)));
  return frame[y * W + x];
}

/**
 * Invokes an HTTP request handler in-process and captures status, headers, and parsed JSON body.
 *
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler -
 *   Request listener returned by `createHttpRequestHandler`.
 * @param {{ method: string, url: string, body?: unknown }} reqSpec - Synthetic HTTP request details.
 * @returns {Promise<{ statusCode: number, json: Record<string, unknown> }>}
 */
async function invokeJsonRoute(handler, reqSpec) {
  const payloadText = reqSpec.body !== undefined ? JSON.stringify(reqSpec.body) : '';
  const req = /** @type {import('node:http').IncomingMessage} */ (
    /** @type {unknown} */ (
      Object.assign(new EventEmitter(), {
        method: reqSpec.method,
        url: reqSpec.url,
        headers: payloadText ? {'content-type': 'application/json'} : {},
        socket: {destroySoon() {}},
      })
    )
  );
  let statusCode = 0;
  let bodyText = '';
  const resEmitter = new EventEmitter();
  const res = /** @type {import('node:http').ServerResponse} */ (
    /** @type {unknown} */ (
      Object.assign(resEmitter, {
        headersSent: false,
        writableEnded: false,
        setHeader() {},
        writeHead(/** @type {number} */ code) {
          statusCode = code;
          this.headersSent = true;
        },
        end(/** @type {Buffer|string|undefined} */ chunk) {
          if (chunk !== undefined) {
            bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          }
          this.writableEnded = true;
          resEmitter.emit('finish');
        },
      })
    )
  );

  const pending = Promise.resolve(handler(req, res));
  queueMicrotask(() => {
    if (payloadText) {
      req.emit('data', Buffer.from(payloadText, 'utf8'));
    }
    req.emit('end');
  });
  await pending;
  return {statusCode, json: bodyText ? JSON.parse(bodyText) : {}};
}

describe('Application Bootstrap, Privacy-Mask Wiring & Shutdown (src/app.js)', () => {
  afterEach(() => {
    resetBridgeShutdownForTests();
    resetFrigateMaskSyncState();
  });

  it('skips ONNX locator instantiation when unused and shares one ONNX locator across ONNX cameras', async () => {
    // Verify: initCameras creates zero ONNX locators when no camera uses onnx (disabled or static/scene_shift only),
    // and instantiates exactly one shared ONNX locator when multiple cameras enable onnx privacy masks.
    let onnxFactoryCalls = 0;
    /** @type {number[]} */
    const receivedIdleUnloadMs = [];
    /** @type {string[]} */
    const locatedCameras = [];
    /** @type {import('../../src/domain/privacy-mask').NormalizedBox} */
    const tvBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
    const fakeOnnxLocator = {
      name: 'onnx',
      async locate(/** @type {import('../../src/domain/privacy-mask').MaskLocateRequest} */ req) {
        locatedCameras.push(req.cameraName);
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: tvBox, score: 0.9})]),
          durationMs: 5,
          ok: true,
        });
      },
      async shutdown() {},
    };
    const createOnnxLocator = (/** @type {{ idleUnloadMs: number }} */ opts) => {
      onnxFactoryCalls += 1;
      receivedIdleUnloadMs.push(opts.idleUnloadMs);
      return fakeOnnxLocator;
    };
    const noSnapshot = async () => Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});

    // 1. Disabled privacy masks -> 0 ONNX factory calls
    /** @type {Camera[]} */
    const disabledCams = [];
    await initCameras(disabledCams, {
      cameras: [resolveCameraConfig({name: 'plain_cam', rtsp_url: 'rtsp://127.0.0.1:8554/plain'})],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
    });
    assert.equal(disabledCams.length, 1);
    assert.equal(disabledCams[0].hasPrivacyMasks(), false);
    assert.equal(onnxFactoryCalls, 0);

    // 2. Static + scene_shift only -> 0 ONNX factory calls, zero-ML locators wired and working
    /** @type {Camera[]} */
    const zeroMlCams = [];
    await initCameras(zeroMlCams, {
      cameras: [
        resolveCameraConfig({
          name: 'shift_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/shift',
          privacy_masks: [
            {id: 'win', target: 'region', detector: 'scene_shift', approx_box: [0.1, 0.1, 0.2, 0.2], cover: 'black'},
          ],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
    });
    assert.equal(onnxFactoryCalls, 0);
    const shiftTracker = zeroMlCams[0].getPrivacyMasks();
    assert.ok(shiftTracker);
    const shiftRes = await shiftTracker.runProbe(createCleanYuvFrame(180), 10_000);
    assert.equal(shiftRes.applied, true);
    assert.equal(shiftTracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);

    // 3. Multiple ONNX cameras -> single shared ONNX locator with max workerIdleUnloadMs
    /** @type {Camera[]} */
    const onnxCams = [];
    await initCameras(onnxCams, {
      cameras: [
        resolveCameraConfig({
          name: 'nursery_a',
          rtsp_url: 'rtsp://127.0.0.1:8554/a',
          mask_tracking: {worker_idle_unload_secs: 120},
          privacy_masks: [{id: 'tv_a', target: 'tv', detector: 'onnx', cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'nursery_b',
          rtsp_url: 'rtsp://127.0.0.1:8554/b',
          mask_tracking: {worker_idle_unload_secs: 240},
          privacy_masks: [{id: 'tv_b', target: 'tv', detector: 'onnx', cover: 'black'}],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
    });
    assert.equal(onnxFactoryCalls, 1);
    assert.deepEqual(receivedIdleUnloadMs, [240_000]);

    const trackerA = onnxCams[0].getPrivacyMasks();
    const trackerB = onnxCams[1].getPrivacyMasks();
    assert.ok(trackerA && trackerB);
    await trackerA.runProbe(createCleanYuvFrame(180), 20_000);
    await trackerB.runProbe(createCleanYuvFrame(180), 20_500);
    assert.deepEqual(locatedCameras, ['nursery_a', 'nursery_b']);
  });

  it('restores persisted privacy-mask boxes on startup before rendering initial sleeping cards', async () => {
    // Verify: initCameras awaits loadPersistedBoxes() before calling renderCameraCards so initial sleeping cards
    // already paint persisted covers while leaving clean cached snapshots untouched.
    const camCfg = resolveCameraConfig({
      name: 'persisted_boot_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/persisted_boot',
      sleep_screen: 'snapshot',
      card_theme: 'none',
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'tv',
          detector: 'onnx',
          cover: 'black',
          padding: 0,
        },
      ],
    });
    const cacheFile = path.join(TEST_CACHE_DIR, 'persisted_boot_cam_privacy_masks.json');
    const cleanSnapshot = createCleanYuvFrame(200);

    try {
      /** @type {import('../../src/domain/privacy-mask').NormalizedBox} */
      const persistedBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
      // Seed a valid fingerprint-matched persisted box on disk via PrivacyMaskTracker
      const seeder = new PrivacyMaskTracker(camCfg, {
        cacheDir: TEST_CACHE_DIR,
        locators: {
          onnx: {
            name: 'onnx',
            async locate() {
              return Object.freeze({
                detector: 'onnx',
                detections: Object.freeze([
                  Object.freeze({target: 'tv', box: persistedBox, score: 0.92, detector: 'onnx'}),
                ]),
                durationMs: 4,
                ok: true,
              });
            },
          },
        },
      });
      await seeder.runProbe(cleanSnapshot, 100_000);
      await seeder.waitForPendingSaves();
      assert.equal(fs.existsSync(cacheFile), true);

      /** @type {Array<{ activeCount: number, status: string|null }>} */
      const observedDuringRender = [];
      /** @type {Camera[]} */
      const cams = [];
      await initCameras(cams, {
        cameras: [camCfg],
        loadCachedFrame: async () =>
          Object.freeze({
            frame: Buffer.from(cleanSnapshot),
            lastSeen: '12:00',
            fileName: '',
            filePath: '',
            takenAtMs: 0,
          }),
        renderCameraCards: (cam) => {
          const tracker = cam.getPrivacyMasks();
          const active = tracker ? tracker.getActiveMasks() : [];
          observedDuringRender.push({
            activeCount: active.length,
            status: active[0] ? active[0].status : null,
          });
          renderCameraCards(cam);
        },
        createOnnxLocator: () => ({
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 0, ok: true});
          },
          async shutdown() {},
        }),
      });

      assert.equal(observedDuringRender.length, 1, 'Initial sleeping card must render once after restore');
      assert.deepEqual(observedDuringRender[0], {activeCount: 1, status: MASK_BOX_STATUSES.LOCKED});

      const asleepBuf = cams[0].getCard().getAsleepBuffer();
      assert.ok(asleepBuf);
      // Inside persisted black cover [0.5, 0.2, 0.3, 0.3] -> BT.709 black Y=16
      assert.equal(sampleLumaAt(asleepBuf, 0.65, 0.35), 16);
      // Outside cover -> original bright snapshot Y=200
      assert.equal(sampleLumaAt(asleepBuf, 0.1, 0.1), 200);
      // Clean cached snapshot remains completely untouched
      const lastFrame = cams[0].getFrames().getLastFrame();
      assert.ok(lastFrame);
      assert.equal(sampleLumaAt(lastFrame, 0.65, 0.35), 200);
    } finally {
      fs.rmSync(cacheFile, {force: true});
    }
  });

  it('awaits pending privacy-mask saves and stops the shared ONNX worker during graceful shutdown', async (t) => {
    // Verify: shutdownBridge(cams, 0) waits for tracker.waitForPendingSaves() and shared ONNX locator shutdown()
    // before invoking process.exit(0).
    /** @type {() => void} */
    let releaseSave = () => {};
    const saveGate = new Promise((resolve) => {
      releaseSave = () => resolve(undefined);
    });
    /** @type {() => void} */
    let releaseOnnxShutdown = () => {};
    const onnxShutdownGate = new Promise((resolve) => {
      releaseOnnxShutdown = () => resolve(undefined);
    });
    let onnxShutdownCalls = 0;

    /** @type {Camera[]} */
    const cams = [];
    await initCameras(cams, {
      cameras: [
        resolveCameraConfig({
          name: 'shutdown_mask_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/shutdown_mask',
          privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'frost'}],
        }),
      ],
      loadCachedFrame: async () => Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0}),
      createOnnxLocator: () => ({
        name: 'onnx',
        async locate() {
          return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 0, ok: true});
        },
        async shutdown() {
          onnxShutdownCalls += 1;
          await onnxShutdownGate;
        },
      }),
    });

    const tracker = cams[0].getPrivacyMasks();
    assert.ok(tracker);
    t.mock.method(tracker, 'waitForPendingSaves', () => saveGate);

    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });

    const shutdownPromise = shutdownBridge(cams, 0);
    await flushAsync(6);
    assert.equal(onnxShutdownCalls, 1, 'Shared ONNX locator shutdown must be triggered during shutdown');
    assert.deepEqual(exitCodes, [], 'Must not exit while privacy-mask save and ONNX shutdown are pending');

    releaseSave();
    await flushAsync(6);
    assert.deepEqual(exitCodes, [], 'Must wait until shared ONNX worker shutdown completes');

    releaseOnnxShutdown();
    await shutdownPromise;
    assert.deepEqual(exitCodes, [0]);
  });

  it('wires probeCameraMasks and rerenderSleepingCards HTTP hooks for /probe and /debug', async () => {
    // Verify: buildHttpServerHooks wires POST /api/masks/:camera/probe (runs probe, refreshes sleeping cards, triggers
    // Frigate mask sync on box changes, returns 503 when no frame) and POST /api/masks/:camera/debug (re-renders
    // sleeping cards immediately).
    const cleanSnapshot = createCleanYuvFrame(200);
    /** @type {import('../../src/domain/privacy-mask').NormalizedBox} */
    const detectedTvBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
    const fakeOnnxLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: detectedTvBox, score: 0.88, detector: 'onnx'})]),
          durationMs: 7,
          ok: true,
        });
      },
      async shutdown() {},
    };

    const camWithFrameCfg = resolveCameraConfig({
      name: 'http_mask_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/http_mask',
      sleep_screen: 'snapshot',
      card_theme: 'none',
      card_frigate_mask: false,
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          cover: 'black',
          frigate_mask: 'motion',
          padding: 0,
        },
      ],
    });
    const camWithoutFrameCfg = resolveCameraConfig({
      name: 'no_frame_mask_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/no_frame_mask',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'black'}],
    });
    const cacheFile = path.join(TEST_CACHE_DIR, 'http_mask_cam_privacy_masks.json');

    /** @type {Camera[]} */
    const cams = [];
    await initCameras(cams, {
      cameras: [camWithFrameCfg, camWithoutFrameCfg],
      loadCachedFrame: async (rawCam) =>
        rawCam.getName() === 'http_mask_cam'
          ? Object.freeze({
              frame: Buffer.from(cleanSnapshot),
              lastSeen: '12:00',
              fileName: '',
              filePath: '',
              takenAtMs: 0,
            })
          : Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0}),
      createOnnxLocator: () => fakeOnnxLocator,
    });

    /** @type {Array<{ url: string, method: string, body: string }>} */
    const fetchCalls = [];
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url, init) => {
        const method = init && init.method ? String(init.method) : 'GET';
        const body = init && typeof init.body === 'string' ? init.body : '';
        fetchCalls.push({url: String(url), method, body});
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return {cameras: {http_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
            },
            async text() {
              return '';
            },
          })
        );
      }
    );

    try {
      const handler = createHttpRequestHandler(cams, buildHttpServerHooks(cams));
      const cam = cams[0];

      // Before probe: uninitialized mask -> sleeping card has bright Y=200 inside TV box
      assert.equal(sampleLumaAt(cam.getCard().getAsleepBuffer(), 0.65, 0.35), 200);

      // 1. POST /api/masks/http_mask_cam/probe -> locks box, refreshes sleeping card, syncs Frigate mask
      const probeRes = await invokeJsonRoute(handler, {method: 'POST', url: '/api/masks/http_mask_cam/probe'});
      await flushAsync(8);
      assert.equal(probeRes.statusCode, 200);
      assert.equal(probeRes.json.ok, true);
      assert.equal(probeRes.json.applied, true);
      assert.equal(probeRes.json.boxes_changed, true);
      assert.equal(sampleLumaAt(cam.getCard().getAsleepBuffer(), 0.65, 0.35), 16);
      assert.equal(
        fetchCalls.some((c) => c.method === 'PUT' && c.body.includes('eufy_bridge_mask_living_tv')),
        true,
        'Box change from HTTP probe must trigger Frigate privacy mask sync'
      );

      // 2. POST /api/masks/no_frame_mask_cam/probe -> 503 SNAPSHOT_UNAVAILABLE
      const missingRes = await invokeJsonRoute(handler, {method: 'POST', url: '/api/masks/no_frame_mask_cam/probe'});
      assert.equal(missingRes.statusCode, 503);
      assert.equal(missingRes.json.ok, false);
      assert.equal(missingRes.json.error_code, 'SNAPSHOT_UNAVAILABLE');

      // 3. POST /api/masks/http_mask_cam/debug -> re-renders sleeping card immediately with debug outline/pill
      const beforeDebug = Buffer.from(cam.getCard().getAsleepBuffer());
      const debugRes = await invokeJsonRoute(handler, {
        method: 'POST',
        url: '/api/masks/http_mask_cam/debug',
        body: {mode: 'outline', ttl_secs: 120},
      });
      assert.equal(debugRes.statusCode, 200);
      assert.equal(debugRes.json.ok, true);
      assert.equal(debugRes.json.mode, 'outline');
      assert.equal(
        Buffer.compare(beforeDebug, cam.getCard().getAsleepBuffer()) !== 0,
        true,
        'POST /api/masks/:camera/debug must immediately re-render sleeping card'
      );

      const tracker = cam.getPrivacyMasks();
      if (tracker) {
        await tracker.waitForPendingSaves();
      }
    } finally {
      global.fetch = origFetch;
      fs.rmSync(cacheFile, {force: true});
    }
  });

  it('logs loaded privacy mask summary and per-mask configuration details at INFO on startup', (t) => {
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const infoLogs = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      infoLogs.push({scope, msg: String(msg)});
    });

    const plainCam = new Camera(
      resolveCameraConfig({
        name: 'plain_boot_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/plain',
      })
    );
    const maskedCam = new Camera(
      resolveCameraConfig({
        name: 'masked_boot_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/masked',
        mask_tracking: {settle_secs: 4, probe_interval_secs: 600, miss_threshold: 2, debug_overlay: 'outline'},
        privacy_masks: [
          {
            id: 'living_tv',
            target: 'tv',
            detector: 'onnx',
            min_confidence: 0.45,
            cover: 'frost',
            frigate_mask: 'objects',
            search_scope: 'full_frame',
            max_instances: 1,
            padding: 0.05,
            polygon: [
              [0.1, 0.2],
              [0.5, 0.2],
              [0.5, 0.6],
              [0.1, 0.6],
            ],
          },
          {
            id: 'window_box',
            target: 'region',
            detector: 'static',
            cover: 'black',
            frigate_mask: 'motion',
            approx_box: [0.6, 0.1, 0.3, 0.2],
          },
        ],
      })
    );

    logStartupPrivacyMasks([plainCam, maskedCam]);

    assert.equal(infoLogs.length, 3, 'Expected 1 summary + 2 per-mask INFO lines for masked camera only');
    assert.equal(infoLogs[0].scope, maskedCam);
    assert.match(
      infoLogs[0].msg,
      /loaded 2 privacy masks \(settle=4s, probe=10m, miss=2, ir=boost\(\+0\.15\), debug_overlay=outline, cache=cold\)/
    );
    assert.equal(
      infoLogs[1].msg,
      'privacy mask "living_tv": target=tv, detector=onnx, min_confidence=0.45, cover=frost, ' +
        'frigate=objects, scope=full_frame, max_instances=1, padding=0.05, shape=polygon(4 pts), status=provisional'
    );
    assert.equal(
      infoLogs[2].msg,
      'privacy mask "window_box": target=region, detector=static, min_confidence=0.40, cover=black, ' +
        'frigate=motion, scope=full_frame, max_instances=1, padding=0.04, ' +
        'shape=box[0.600,0.100,0.300,0.200], status=locked'
    );
  });
});
