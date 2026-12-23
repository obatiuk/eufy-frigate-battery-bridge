// Verify: Application bootstrap, privacy-mask locator wiring, persisted-box startup restore,
// and HTTP mask probe/debug hook wiring in src/app/bootstrap.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for application bootstrap, privacy-mask locator wiring, persisted-box startup restore,
 * and HTTP mask probe/debug hook wiring (src/app/bootstrap.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');

const {TEST_CACHE_DIR} = require('../../helpers/test-env');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {flushAsync} = require('../../helpers/async');
const {
  FRAME,
  W,
  H,
  MASK_DETECTOR_URL,
  MASK_DETECTOR_MODEL,
  MASK_DETECTOR_TOKEN,
  MASK_DETECTOR_TIMEOUT_MS,
  resolveCameraConfig,
} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {MASK_UI_HANDLERS} = require('../../../src/detection');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../../src/detection/tracker');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {resetFrigateMaskSyncState} = require('../../../src/adapters/frigate/masks');
const {
  createHttpRequestHandler,
  startHttpServer,
  stopHttpServer,
  setDetectionHandlers,
} = require('../../../src/api/http-server');
const {initCameras, buildHttpServerHooks, logStartupPrivacyMasks} = require('../../../src/app/bootstrap');
const {shutdownBridge, resetBridgeShutdownForTests} = require('../../../src/app/shutdown');
const {resetOrchestratorContext, orchestratorContext} = require('../../../src/session/context');
const {log} = require('../../../src/infra/logger');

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

describe('Application Bootstrap & Privacy-Mask Wiring (src/app/bootstrap.js)', () => {
  afterEach(() => {
    resetOrchestratorContext();
    resetBridgeShutdownForTests();
    resetFrigateMaskSyncState();
  });

  it('does not install a privacy-mask inspector during initCameras', async () => {
    // Verify: initCameras leaves orchestratorContext.setPrivacyMaskInspector untouched (housekeeping inspector
    // is wired once by sessionManager.attach() inside wireServices()).
    resetOrchestratorContext();
    let inspectorSetterCalls = 0;
    const origSetter = orchestratorContext.setPrivacyMaskInspector.bind(orchestratorContext);
    orchestratorContext.setPrivacyMaskInspector = (fn) => {
      inspectorSetterCalls += 1;
      origSetter(fn);
    };
    try {
      /** @type {Camera[]} */
      const cams = [];
      await initCameras(cams, {
        cameras: [
          resolveCameraConfig({
            name: 'no_boot_inspector_cam',
            rtsp_url: 'rtsp://127.0.0.1:8554/no_boot_inspector',
            privacy_masks: [{id: 'wall_tv', target: 'tv', detector: 'onnx', cover: 'black'}],
          }),
        ],
        loadCachedFrame: async () =>
          Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0}),
        createOnnxLocator: () => ({
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 0, ok: true});
          },
          async shutdown() {},
        }),
      });
      assert.equal(inspectorSetterCalls, 0);
      assert.equal(orchestratorContext.getPrivacyMaskInspector(), null);
    } finally {
      orchestratorContext.setPrivacyMaskInspector = origSetter;
    }
  });

  it('does not install a global privacy-mask factory on Camera when bootstrap loads', () => {
    // Verify: loading src/app/bootstrap registers no global tracker factory on Camera, so constructing Camera
    // with privacy_masks enabled and no explicit cachedSnapshot.privacyMasks leaves tracking unattached.
    const camCfg = resolveCameraConfig({
      name: 'no_global_factory_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/no_global_factory',
      privacy_masks: [{id: 'wall_tv', target: 'region', detector: 'static', approx_box: [0.2, 0.2, 0.3, 0.3]}],
    });
    const cam = new Camera(camCfg);
    assert.equal(cam.hasPrivacyMasks(), false);
    assert.equal(cam.getPrivacyMasks(), null);
    assert.equal(cam.hasActivePrivacyOverlay(10_000), false);
  });

  it('skips ONNX locator instantiation when unused and shares one ONNX locator across ONNX cameras', async () => {
    // Verify: initCameras creates zero ONNX locators when no camera uses onnx (disabled or static/scene_shift only),
    // and instantiates exactly one shared ONNX locator when multiple cameras enable onnx privacy masks.
    let onnxFactoryCalls = 0;
    /** @type {number[]} */
    const receivedIdleUnloadMs = [];
    /** @type {string[]} */
    const locatedCameras = [];
    /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
    const tvBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
    const fakeOnnxLocator = {
      name: 'onnx',
      async locate(/** @type {import('../../../src/detection/locators/contract').MaskLocateRequest} */ req) {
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
      /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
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

  it('wires probeCameraMasks and rerenderSleepingCards HTTP hooks for /probe and /debug', async () => {
    // Verify: buildHttpServerHooks wires POST /api/masks/:camera/probe (runs probe, refreshes sleeping cards, triggers
    // Frigate mask sync on box changes, returns 503 when no frame) and POST /api/masks/:camera/debug (re-renders
    // sleeping cards immediately).
    const cleanSnapshot = createCleanYuvFrame(200);
    /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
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
    const maskedCfg = resolveCameraConfig({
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
    });
    const maskedCam = new Camera(maskedCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(maskedCfg),
    });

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

  it('skips unused HTTP/ONNX locators and wires shared HTTP and lazy ONNX fallbacks per camera', async (t) => {
    // Verify: initCameras skips HttpMaskLocator and OnnxMaskLocator when unused, wires HttpMaskLocator with
    // MASK_DETECTOR_URL/TOKEN/TIMEOUT_MS and per-camera fallback_detector (none, scene_shift, onnx), lazily
    // instantiates one shared OnnxMaskLocator only when needed, and shuts it down cleanly on shutdownBridge.
    let onnxFactoryCalls = 0;
    let onnxShutdownCalls = 0;
    /** @type {number[]} */
    const receivedIdleUnloadMs = [];
    /** @type {Array<{
     *   url: string,
     *   model: string,
     *   token: string,
     *   timeoutMs: number,
     *   fallbackLocator: import('../../../src/detection/locators/contract').MaskLocatorBackend|null,
     * }>} */
    const httpFactoryOpts = [];

    const fakeOnnxLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 2, ok: true});
      },
      async shutdown() {
        onnxShutdownCalls += 1;
      },
    };
    const createOnnxLocator = (/** @type {{ idleUnloadMs: number }} */ opts) => {
      onnxFactoryCalls += 1;
      receivedIdleUnloadMs.push(opts.idleUnloadMs);
      return fakeOnnxLocator;
    };
    const createHttpLocator = (
      /** @type {{
       *   url: string,
       *   model: string,
       *   token: string,
       *   timeoutMs: number,
       *   fallbackLocator: import('../../../src/detection/locators/contract').MaskLocatorBackend|null,
       * }} */ opts
    ) => {
      httpFactoryOpts.push(opts);
      return {
        name: 'http',
        async locate() {
          return Object.freeze({detector: 'http', detections: Object.freeze([]), durationMs: 3, ok: true});
        },
      };
    };
    const noSnapshot = async () => Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});

    // 1. Disabled HTTP camera + non-HTTP camera with inherited fallback_detector: onnx -> 0 HTTP, 0 ONNX
    /** @type {Camera[]} */
    const unusedCams = [];
    await initCameras(unusedCams, {
      cameras: [
        resolveCameraConfig({
          name: 'disabled_http_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/disabled_http',
          mask_tracking: {enabled: false, detector: 'http', fallback_detector: 'onnx'},
          privacy_masks: [{id: 'tv', target: 'tv', cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'static_only_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/static_only',
          mask_tracking: {fallback_detector: 'onnx'},
          privacy_masks: [
            {id: 'win', target: 'region', detector: 'static', approx_box: [0.1, 0.1, 0.2, 0.2], cover: 'black'},
          ],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
      createHttpLocator,
    });
    assert.equal(httpFactoryOpts.length, 0, 'Must not instantiate HttpMaskLocator when no camera uses detector: http');
    assert.equal(onnxFactoryCalls, 0, 'Must not instantiate OnnxMaskLocator when fallback_detector is unused');

    // 2. HTTP cameras with fallback_detector none + scene_shift only -> uses config defaults, 0 ONNX
    /** @type {Camera[]} */
    const httpNoOnnxCams = [];
    await initCameras(httpNoOnnxCams, {
      cameras: [
        resolveCameraConfig({
          name: 'http_none_default',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_none_default',
          mask_tracking: {detector: 'http', fallback_detector: 'none'},
          privacy_masks: [{id: 'tv', target: 'television screen', cover: 'frost'}],
        }),
        resolveCameraConfig({
          name: 'http_shift_default',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_shift_default',
          mask_tracking: {detector: 'http', fallback_detector: 'scene_shift'},
          privacy_masks: [{id: 'mirror', target: 'wall mirror', approx_box: [0.1, 0.1, 0.2, 0.2], cover: 'black'}],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
      createHttpLocator,
    });
    assert.equal(onnxFactoryCalls, 0, 'Must not instantiate OnnxMaskLocator for none/scene_shift fallbacks');
    assert.equal(httpFactoryOpts.length, 2, 'Expected one HttpMaskLocator per distinct fallback mode');
    assert.equal(httpFactoryOpts[0].url, MASK_DETECTOR_URL);
    assert.equal(httpFactoryOpts[0].model, MASK_DETECTOR_MODEL);
    assert.equal(httpFactoryOpts[0].token, MASK_DETECTOR_TOKEN);
    assert.equal(httpFactoryOpts[0].timeoutMs, MASK_DETECTOR_TIMEOUT_MS);
    assert.equal(httpFactoryOpts[0].fallbackLocator, null);
    assert.ok(httpFactoryOpts[1].fallbackLocator);
    assert.equal(httpFactoryOpts[1].fallbackLocator.name, 'scene_shift');

    // 3. Mixed HTTP cameras (none + scene_shift + two onnx fallbacks) -> 1 shared ONNX, 3 HTTP locators
    httpFactoryOpts.length = 0;
    /** @type {Camera[]} */
    const mixedHttpCams = [];
    await initCameras(mixedHttpCams, {
      cameras: [
        resolveCameraConfig({
          name: 'http_none_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_none',
          mask_tracking: {detector: 'http', fallback_detector: 'none'},
          privacy_masks: [{id: 'tv', target: 'tv', cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'http_shift_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_shift',
          mask_tracking: {detector: 'http', fallback_detector: 'scene_shift'},
          privacy_masks: [{id: 'win', target: 'window', approx_box: [0.2, 0.2, 0.2, 0.2], cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'http_onnx_a',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_onnx_a',
          mask_tracking: {detector: 'http', fallback_detector: 'onnx', worker_idle_unload_secs: 150},
          privacy_masks: [{id: 'tv_a', target: 'tv', cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'http_onnx_b',
          rtsp_url: 'rtsp://127.0.0.1:8554/http_onnx_b',
          mask_tracking: {detector: 'http', fallback_detector: 'onnx', worker_idle_unload_secs: 360},
          privacy_masks: [{id: 'tv_b', target: 'tv', cover: 'black'}],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator,
      createHttpLocator,
      maskDetectorUrl: 'http://192.0.2.80:8090/detect',
      maskDetectorModel: 'qwen3-vl:8b',
      maskDetectorToken: 'test-token-123',
      maskDetectorTimeoutMs: 3200,
    });

    assert.equal(onnxFactoryCalls, 1, 'Expected one shared OnnxMaskLocator across HTTP cameras using onnx fallback');
    assert.deepEqual(receivedIdleUnloadMs, [360_000]);
    assert.equal(httpFactoryOpts.length, 3, 'Expected one shared HttpMaskLocator per distinct fallback mode');
    assert.equal(httpFactoryOpts[0].url, 'http://192.0.2.80:8090/detect');
    assert.equal(httpFactoryOpts[0].model, 'qwen3-vl:8b');
    assert.equal(httpFactoryOpts[0].token, 'test-token-123');
    assert.equal(httpFactoryOpts[0].timeoutMs, 3200);
    assert.equal(httpFactoryOpts[0].fallbackLocator, null);
    assert.ok(httpFactoryOpts[1].fallbackLocator);
    assert.equal(httpFactoryOpts[1].fallbackLocator.name, 'scene_shift');
    assert.equal(httpFactoryOpts[2].fallbackLocator, fakeOnnxLocator);

    // Graceful shutdown must tear down the lazily instantiated ONNX fallback worker
    t.mock.method(process, 'exit', () => {});
    await shutdownBridge(mixedHttpCams, 0);
    assert.equal(onnxShutdownCalls, 1, 'Shared ONNX fallback worker must shut down during shutdownBridge');
  });

  it('wires default HttpMaskLocator instances honoring per-camera fallback_detector modes', async (t) => {
    // Verify: initCameras constructs real HttpMaskLocator instances when createHttpLocator is omitted and
    // routes outages per camera to strict hold (none), shared SceneShiftMaskLocator (scene_shift), or shared
    // OnnxMaskLocator (onnx).
    t.mock.method(log, 'warn', () => {});
    let onnxLocateCalls = 0;
    /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
    const onnxTvBox = Object.freeze([0.4, 0.2, 0.3, 0.3]);
    const fakeOnnxLocator = {
      name: 'onnx',
      async locate() {
        onnxLocateCalls += 1;
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: onnxTvBox, score: 0.91, detector: 'onnx'})]),
          durationMs: 4,
          ok: true,
        });
      },
      async shutdown() {},
    };
    const noSnapshot = async () => Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});

    /** @type {Camera[]} */
    const cams = [];
    await initCameras(cams, {
      cameras: [
        resolveCameraConfig({
          name: 'real_http_none',
          rtsp_url: 'rtsp://127.0.0.1:8554/real_http_none',
          mask_tracking: {detector: 'http', fallback_detector: 'none'},
          privacy_masks: [{id: 'tv_none', target: 'tv', approx_box: [0.5, 0.2, 0.3, 0.3], cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'real_http_shift',
          rtsp_url: 'rtsp://127.0.0.1:8554/real_http_shift',
          mask_tracking: {detector: 'http', fallback_detector: 'scene_shift'},
          privacy_masks: [{id: 'win_shift', target: 'window', approx_box: [0.1, 0.1, 0.2, 0.2], cover: 'black'}],
        }),
        resolveCameraConfig({
          name: 'real_http_onnx',
          rtsp_url: 'rtsp://127.0.0.1:8554/real_http_onnx',
          mask_tracking: {detector: 'http', fallback_detector: 'onnx'},
          privacy_masks: [{id: 'tv_onnx', target: 'tv', cover: 'black'}],
        }),
      ],
      loadCachedFrame: noSnapshot,
      createOnnxLocator: () => fakeOnnxLocator,
      maskDetectorUrl: '',
    });

    const cleanFrame = createCleanYuvFrame(180);

    // 1. fallback_detector: none -> strict hold on HTTP failure, 0 ONNX calls
    const noneTracker = cams[0].getPrivacyMasks();
    assert.ok(noneTracker);
    const noneProbe = await noneTracker.runProbe(cleanFrame, 10_000);
    assert.equal(noneProbe.applied, true);
    assert.ok(noneProbe.error, 'HTTP failure with fallback_detector: none must report outage error');
    assert.equal(noneTracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
    assert.equal(onnxLocateCalls, 0);

    // 2. fallback_detector: scene_shift -> delegates to shared SceneShiftMaskLocator, 0 ONNX calls
    const shiftTracker = cams[1].getPrivacyMasks();
    assert.ok(shiftTracker);
    const shiftProbe = await shiftTracker.runProbe(cleanFrame, 10_500);
    assert.equal(shiftProbe.applied, true);
    assert.equal(shiftTracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(shiftTracker.getActiveMasks()[0].detector, 'scene_shift');
    assert.equal(onnxLocateCalls, 0);

    // 3. fallback_detector: onnx -> delegates to shared OnnxMaskLocator
    const onnxTracker = cams[2].getPrivacyMasks();
    assert.ok(onnxTracker);
    const onnxProbe = await onnxTracker.runProbe(cleanFrame, 11_000);
    assert.equal(onnxProbe.applied, true);
    assert.equal(onnxTracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(onnxTracker.getActiveMasks()[0].detector, 'onnx');
    assert.equal(onnxLocateCalls, 1);
  });

  it('logs experimental Layer 2 HTTP detector startup summary with masked credentials and zero token leakage', (t) => {
    // Verify: logStartupPrivacyMasks logs an experimental Layer 2 HTTP summary with masked URL credentials
    // and token status (never leaking raw credentials or Bearer tokens), warns when URL is unset, and stays
    // silent for non-HTTP cameras.
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const infoLogs = [];
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const warnLogs = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      infoLogs.push({scope, msg: String(msg)});
    });
    t.mock.method(log, 'warn', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      warnLogs.push({scope, msg: String(msg)});
    });

    const onnxCfg = resolveCameraConfig({
      name: 'onnx_only_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/onnx_only',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'frost'}],
    });
    const onnxCam = new Camera(onnxCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(onnxCfg),
    });
    const httpNoneCfg = resolveCameraConfig({
      name: 'playroom_http',
      rtsp_url: 'rtsp://127.0.0.1:8554/playroom_http',
      mask_tracking: {detector: 'http', fallback_detector: 'none'},
      privacy_masks: [{id: 'wall_tv', target: 'television screen', cover: 'frost'}],
    });
    const httpCamNone = new Camera(httpNoneCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(httpNoneCfg),
    });
    const httpOnnxCfg = resolveCameraConfig({
      name: 'nursery_http',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery_http',
      mask_tracking: {detector: 'http', fallback_detector: 'onnx'},
      privacy_masks: [{id: 'mirror', target: 'wall mirror', cover: 'black'}],
    });
    const httpCamOnnx = new Camera(httpOnnxCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(httpOnnxCfg),
    });

    const rawPassword = 'super-secret-url-password';
    const rawToken = 'raw-bearer-token-987654';
    logStartupPrivacyMasks([onnxCam, httpCamNone, httpCamOnnx], {
      maskDetectorUrl: 'http://detector_user:' + rawPassword + '@192.0.2.80:8090/detect',
      maskDetectorToken: rawToken,
      maskDetectorTimeoutMs: 4200,
    });

    assert.equal(warnLogs.length, 0);
    const bridgeLines = infoLogs.filter((entry) => entry.scope === 'bridge').map((entry) => entry.msg);
    assert.equal(bridgeLines.length, 1, 'Expected one bridge-level INFO line for experimental Layer 2 HTTP detector');
    assert.match(bridgeLines[0], /experimental/i);
    assert.match(bridgeLines[0], /Layer 2 HTTP/i);
    assert.match(bridgeLines[0], /mode=v1/);
    assert.match(bridgeLines[0], /url=http:\/\/\*\*\*@192\.0\.2\.80:8090\/detect/);
    assert.match(bridgeLines[0], /timeout=4200ms/);
    assert.match(bridgeLines[0], /token=configured/);
    assert.match(bridgeLines[0], /playroom_http\(fallback=none\)/);
    assert.match(bridgeLines[0], /nursery_http\(fallback=onnx\)/);
    assert.equal(bridgeLines[0].includes('onnx_only_cam'), false);
    for (const entry of infoLogs) {
      assert.equal(entry.msg.includes(rawPassword), false, 'URL password must never appear in startup logs');
      assert.equal(entry.msg.includes('detector_user'), false, 'URL username must never appear in startup logs');
      assert.equal(entry.msg.includes(rawToken), false, 'Raw Bearer token must never appear in startup logs');
    }

    // URL without token logs token=none
    infoLogs.length = 0;
    logStartupPrivacyMasks([httpCamNone], {
      maskDetectorUrl: 'http://192.0.2.80:8090/detect',
      maskDetectorToken: '',
      maskDetectorTimeoutMs: 5000,
    });
    const noTokenBridge = infoLogs.find((entry) => entry.scope === 'bridge');
    assert.ok(noTokenBridge);
    assert.match(noTokenBridge.msg, /token=none/);

    // OpenAI VLM mode logs mode=openai(model=...) in configured-URL INFO
    infoLogs.length = 0;
    logStartupPrivacyMasks([httpCamNone], {
      maskDetectorUrl: 'http://192.0.2.80:11434/v1',
      maskDetectorModel: 'qwen3-vl:8b',
      maskDetectorToken: '',
      maskDetectorTimeoutMs: 15000,
    });
    const openaiInfoBridge = infoLogs.find((entry) => entry.scope === 'bridge');
    assert.ok(openaiInfoBridge);
    assert.match(openaiInfoBridge.msg, /mode=openai\(model=qwen3-vl:8b\)/);
    assert.match(openaiInfoBridge.msg, /timeout=15000ms/);
    assert.match(openaiInfoBridge.msg, /token=none/);

    // Missing URL emits experimental WARN with mode=v1 / mode=openai(model=...) without leaking token
    infoLogs.length = 0;
    warnLogs.length = 0;
    logStartupPrivacyMasks([httpCamOnnx], {
      maskDetectorUrl: '',
      maskDetectorToken: rawToken,
      maskDetectorTimeoutMs: 5000,
    });
    assert.equal(warnLogs.length, 1, 'Missing BRIDGE_MASK_DETECTOR_URL must log one bridge WARN');
    assert.equal(warnLogs[0].scope, 'bridge');
    assert.match(warnLogs[0].msg, /experimental/i);
    assert.match(warnLogs[0].msg, /BRIDGE_MASK_DETECTOR_URL/);
    assert.match(warnLogs[0].msg, /mode=v1/);
    assert.match(warnLogs[0].msg, /token=configured/);
    assert.match(warnLogs[0].msg, /nursery_http\(fallback=onnx\)/);
    assert.equal(warnLogs[0].msg.includes(rawToken), false, 'Raw Bearer token must never leak in missing-URL WARN');

    warnLogs.length = 0;
    logStartupPrivacyMasks([httpCamOnnx], {
      maskDetectorUrl: '',
      maskDetectorModel: 'qwen3-vl:8b',
      maskDetectorToken: rawToken,
      maskDetectorTimeoutMs: 15000,
    });
    assert.equal(warnLogs.length, 1, 'Missing URL in OpenAI VLM mode must log one bridge WARN');
    assert.match(warnLogs[0].msg, /mode=openai\(model=qwen3-vl:8b\)/);
    assert.match(warnLogs[0].msg, /timeout=15000ms/);
    assert.equal(warnLogs[0].msg.includes(rawToken), false, 'Raw Bearer token must never leak in OpenAI WARN');
  });

  it('bootstraps HTTP first, marks ready, catches trace errors, and starts direct-RTSP vs Eufy', async (t) => {
    // Verify: bootstrap() wires signal handlers, HTTP server, readiness PID marker (swallowing write errors),
    // initCameras, wireServices, active platform, and startServices for both eufyPlatform === null (direct RTSP)
    // and eufyPlatform !== null (Eufy WS), while catching initTraceSession startup failures.
    const bootstrapPath = require.resolve('../../../src/app/bootstrap');
    const stubPaths = {
      snapshotCache: require.resolve('../../../src/infra/snapshot-cache'),
      cardRenderer: require.resolve('../../../src/overlay/card-renderer'),
      encoder: require.resolve('../../../src/media/encoder'),
      frigate: require.resolve('../../../src/adapters/frigate'),
      go2rtcViewers: require.resolve('../../../src/adapters/go2rtc/viewers'),
      eufyWs: require.resolve('../../../src/adapters/eufy/eufy-ws'),
      session: require.resolve('../../../src/session'),
      httpServer: require.resolve('../../../src/api/http-server'),
      serviceVersions: require.resolve('../../../src/infra/service-versions'),
      trace: require.resolve('../../../src/infra/trace'),
      shutdown: require.resolve('../../../src/app/shutdown'),
      wiring: require.resolve('../../../src/app/wiring'),
    };

    /** @type {string[]} */
    const callOrder = [];
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const infoLogs = [];
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const warnLogs = [];
    /** @type {Array<Record<string, unknown>>} */
    const httpHooksCalls = [];
    /** @type {Array<{ file: unknown, data: unknown, enc: unknown }>} */
    const readyWrites = [];
    /** @type {Array<Record<string, unknown>>} */
    const encoderStartOpts = [];
    /** @type {Array<unknown>} */
    const activePlatforms = [];
    /** @type {Array<{ intervalMs: number, onTick: () => void }>} */
    const viewerPolls = [];
    let failReadyWrite = false;
    let initTraceError = /** @type {Error|null} */ (null);
    let telemetryLoadedCalls = 0;
    let telemetryPollerCalls = 0;
    let platformStartCalls = 0;
    let mediaTickerCalls = 0;
    let housekeepingCalls = 0;
    let versionVerifyCalls = 0;
    let frigateSyncCalls = 0;
    let pollViewersCalls = 0;
    /** @type {import('../../../src/adapters/eufy/eufy-ws').EufyWsPlatform|null} */
    let wiredPlatform = null;

    t.mock.method(log, 'info', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      infoLogs.push({scope, msg: String(msg)});
    });
    t.mock.method(log, 'warn', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      warnLogs.push({scope, msg: String(msg)});
    });
    t.mock.method(
      fs,
      'writeFileSync',
      (/** @type {unknown} */ file, /** @type {unknown} */ data, /** @type {unknown} */ enc) => {
        callOrder.push('markBridgeReady');
        if (failReadyWrite) {
          throw new Error('EROFS: read-only file system');
        }
        readyWrites.push({file, data, enc});
      }
    );

    await withModuleStubs(
      {
        [stubPaths.snapshotCache]: {
          loadCachedFrame: async () => {
            callOrder.push('loadCachedFrame');
            return Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});
          },
          formatLoadedSnapshotLog: (/** @type {{ fileName?: string }|null|undefined} */ snap) =>
            snap && snap.fileName ? 'loaded ' + snap.fileName : '',
        },
        [stubPaths.cardRenderer]: {renderCameraCards: () => {}},
        [stubPaths.encoder]: {
          startMediaTickers: () => {
            mediaTickerCalls += 1;
          },
        },
        [stubPaths.frigate]: {
          syncFrigateMotionMasks: async () => {
            frigateSyncCalls += 1;
          },
        },
        [stubPaths.go2rtcViewers]: {
          pollViewers: async () => {
            pollViewersCalls += 1;
          },
        },
        [stubPaths.eufyWs]: {
          eufySession: {
            markInitialTelemetryLoaded: () => {
              telemetryLoadedCalls += 1;
            },
          },
          ensureCameraEncodersStarted: (/** @type {Record<string, unknown>} */ opts) => {
            encoderStartOpts.push(opts);
          },
          startTelemetryPoller: () => {
            telemetryPollerCalls += 1;
          },
          fetchAllCameraTelemetry: async () => {},
        },
        [stubPaths.session]: {
          wakeCameraExternal: () => ({}),
          trigger: () => {},
          stop: () => {},
          startHousekeepingLoop: () => {
            housekeepingCalls += 1;
          },
        },
        [stubPaths.httpServer]: {
          startHttpServer: (/** @type {unknown} */ _cams, /** @type {Record<string, unknown>} */ hooks) => {
            callOrder.push('startHttpServer');
            httpHooksCalls.push(hooks);
          },
        },
        [stubPaths.serviceVersions]: {
          verifyUpstreamServiceVersions: async () => {
            versionVerifyCalls += 1;
          },
        },
        [stubPaths.trace]: {
          initTraceSession: async () => {
            if (initTraceError) {
              throw initTraceError;
            }
          },
        },
        [stubPaths.shutdown]: {
          isShuttingDown: () => false,
          setActiveEufyPlatform: (/** @type {unknown} */ platform) => {
            callOrder.push('setActiveEufyPlatform');
            activePlatforms.push(platform);
          },
          setSharedOnnxMaskLocator: () => {},
          startViewerPollTimer: (/** @type {number} */ intervalMs, /** @type {() => void} */ onTick) => {
            viewerPolls.push({intervalMs, onTick});
          },
          registerSignalHandlers: () => {
            callOrder.push('registerSignalHandlers');
          },
        },
        [stubPaths.wiring]: {
          wireServices: () => {
            callOrder.push('wireServices');
            return {eufyPlatform: wiredPlatform};
          },
        },
      },
      async () => {
        const freshBootstrap = require('../../../src/app/bootstrap');

        // 1. Direct-RTSP branch (eufyPlatform === null) + initTraceSession error catch + ready marker PID write
        initTraceError = new Error('trace disk full');
        wiredPlatform = null;
        await freshBootstrap.bootstrap();
        await flushAsync(4);

        assert.deepEqual(callOrder, [
          'registerSignalHandlers',
          'startHttpServer',
          'markBridgeReady',
          'loadCachedFrame',
          'wireServices',
          'setActiveEufyPlatform',
        ]);
        assert.equal(httpHooksCalls.length, 1);
        assert.equal(httpHooksCalls[0].probeCameraMasks, undefined);
        assert.equal(httpHooksCalls[0].maskUi, MASK_UI_HANDLERS);
        assert.equal(readyWrites.length, 1);
        assert.equal(readyWrites[0].data, String(process.pid));
        assert.equal(readyWrites[0].enc, 'utf8');
        assert.deepEqual(activePlatforms, [null]);
        assert.equal(
          warnLogs.some((e) => e.msg.includes('flight recorder startup skipped: trace disk full')),
          true
        );
        assert.equal(
          infoLogs.some((e) =>
            e.msg.includes('skipping Eufy backend connection (all cameras specify direct rtsp_url)')
          ),
          true
        );
        assert.deepEqual(encoderStartOpts, [{wsConnected: false}, {rtspDirectOnly: true}]);
        assert.equal(telemetryLoadedCalls, 1);
        assert.equal(telemetryPollerCalls, 0);
        assert.equal(mediaTickerCalls, 1);
        assert.equal(housekeepingCalls, 1);
        assert.equal(versionVerifyCalls, 1);
        assert.equal(frigateSyncCalls, 1);
        assert.equal(viewerPolls.length, 1);
        assert.equal(viewerPolls[0].intervalMs, 750);
        viewerPolls[0].onTick();
        assert.equal(pollViewersCalls, 1);

        // 2. Eufy platform branch (eufyPlatform !== null) + read-only ready marker error swallowed
        callOrder.length = 0;
        infoLogs.length = 0;
        warnLogs.length = 0;
        encoderStartOpts.length = 0;
        activePlatforms.length = 0;
        telemetryLoadedCalls = 0;
        telemetryPollerCalls = 0;
        failReadyWrite = true;
        initTraceError = null;
        const mockPlatform = /** @type {import('../../../src/adapters/eufy/eufy-ws').EufyWsPlatform} */ (
          /** @type {unknown} */ ({
            start: async () => {
              platformStartCalls += 1;
            },
          })
        );
        wiredPlatform = mockPlatform;

        await freshBootstrap.bootstrap();
        await flushAsync(4);

        assert.deepEqual(activePlatforms, [mockPlatform]);
        assert.equal(telemetryPollerCalls, 1);
        assert.equal(platformStartCalls, 1);
        assert.equal(telemetryLoadedCalls, 0);
        assert.deepEqual(encoderStartOpts, [{wsConnected: false}]);
        assert.equal(
          infoLogs.some((e) => e.msg.includes('skipping Eufy backend connection')),
          false
        );
        assert.equal(warnLogs.length, 0);
      },
      {unload: [bootstrapPath]}
    );
  });

  it('Verify: eufy-sdk bootstrap skips eufy-ws helpers, starts encoders, and refreshes via platform', async (t) => {
    const bootstrapPath = require.resolve('../../../src/app/bootstrap');
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const stubPaths = {
      snapshotCache: require.resolve('../../../src/infra/snapshot-cache'),
      cardRenderer: require.resolve('../../../src/overlay/card-renderer'),
      encoder: require.resolve('../../../src/media/encoder'),
      frigate: require.resolve('../../../src/adapters/frigate'),
      go2rtcViewers: require.resolve('../../../src/adapters/go2rtc/viewers'),
      eufyWs: require.resolve('../../../src/adapters/eufy/eufy-ws'),
      session: require.resolve('../../../src/session'),
      httpServer: require.resolve('../../../src/api/http-server'),
      serviceVersions: require.resolve('../../../src/infra/service-versions'),
      trace: require.resolve('../../../src/infra/trace'),
      shutdown: require.resolve('../../../src/app/shutdown'),
      wiring: require.resolve('../../../src/app/wiring'),
    };
    let eufyWsEncoderStarts = 0;
    let eufyWsPollerStarts = 0;
    let directEncoderStarts = 0;
    let platformStarts = 0;
    let platformTelemetryRefreshes = 0;
    /** @type {Array<{onTick: () => void}>} */
    const viewerPolls = [];
    /** @type {Array<{intervalMs: unknown, onTick: () => void}>} */
    const sdkTelemetryPolls = [];
    /** @type {Array<Record<string, unknown>>} */
    const pollOptsList = [];
    t.mock.method(fs, 'writeFileSync', () => {});
    t.mock.method(log, 'info', () => {});
    const sdkCamCfg = realConfig.resolveCameraConfig({serial: 'T8352P0000000930', name: 'sdk_boot_cam', mode: 'rtsp'});
    const sdkPlatform = {
      start: async () => {
        platformStarts += 1;
      },
      refreshAllTelemetry: async (/** @type {boolean} */ force) => {
        assert.equal(force, false);
        platformTelemetryRefreshes += 1;
      },
    };
    await withModuleStubs(
      {
        [configPath]: {
          ...realConfig,
          cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk', cameras: Object.freeze([sdkCamCfg])}),
        },
        [stubPaths.snapshotCache]: {
          loadCachedFrame: async () =>
            Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0}),
          formatLoadedSnapshotLog: () => '',
        },
        [stubPaths.cardRenderer]: {renderCameraCards: () => {}},
        [stubPaths.encoder]: {
          startMediaTickers: () => {},
          startEncoder: () => {
            directEncoderStarts += 1;
          },
          pushFrameToEncoder: () => {},
        },
        [stubPaths.frigate]: {syncFrigateMotionMasks: async () => {}},
        [stubPaths.go2rtcViewers]: {
          pollViewers: async (/** @type {unknown} */ _cams, /** @type {Record<string, unknown>} */ opts) => {
            pollOptsList.push(opts);
            const fn = /** @type {() => Promise<void>} */ (opts.fetchAllCameraTelemetry);
            await fn();
          },
        },
        [stubPaths.eufyWs]: {
          eufySession: {markInitialTelemetryLoaded: () => {}},
          isWsReady: () => false,
          isInitialTelemetryLoaded: () => false,
          ensureCameraEncodersStarted: () => {
            eufyWsEncoderStarts += 1;
          },
          startTelemetryPoller: () => {
            eufyWsPollerStarts += 1;
          },
        },
        [stubPaths.session]: {
          wakeCameraExternal: () => ({}),
          trigger: () => {},
          stop: () => {},
          startHousekeepingLoop: () => {},
        },
        [stubPaths.httpServer]: {startHttpServer: () => {}},
        [stubPaths.serviceVersions]: {verifyUpstreamServiceVersions: async () => {}},
        [stubPaths.trace]: {initTraceSession: async () => {}},
        [stubPaths.shutdown]: {
          isShuttingDown: () => false,
          setActiveEufyPlatform: () => {},
          setSharedOnnxMaskLocator: () => {},
          startViewerPollTimer: (/** @type {unknown} */ _ms, /** @type {() => void} */ onTick) => {
            viewerPolls.push({onTick});
          },
          startSdkTelemetryPoller: (/** @type {unknown} */ intervalMs, /** @type {() => void} */ onTick) => {
            sdkTelemetryPolls.push({intervalMs, onTick});
          },
          registerSignalHandlers: () => {},
        },
        [stubPaths.wiring]: {wireServices: () => ({eufyPlatform: sdkPlatform})},
      },
      async () => {
        const freshBootstrap = require('../../../src/app/bootstrap');
        await freshBootstrap.bootstrap();
        await flushAsync(4);
        assert.equal(eufyWsEncoderStarts, 0);
        assert.equal(eufyWsPollerStarts, 0);
        assert.equal(directEncoderStarts, 1);
        assert.equal(platformStarts, 1);
        assert.equal(viewerPolls.length, 1);
        viewerPolls[0].onTick();
        await flushAsync(4);
        assert.equal(platformTelemetryRefreshes, 1);
        assert.equal(sdkTelemetryPolls.length, 1);
        assert.equal(sdkTelemetryPolls[0].intervalMs, realConfig.TELEMETRY_POLL_MS);
        sdkTelemetryPolls[0].onTick();
        await flushAsync(4);
        assert.equal(platformTelemetryRefreshes, 2);
      },
      {unload: [bootstrapPath]}
    );
  });

  it('serves /ui/masks assets when privacy masks are disabled and after setDetectionHandlers(null)', async (t) => {
    // Regression: buildHttpServerHooks(cams, null) and standalone buildHttpServerHooks(cams) must keep serving
    // /ui/masks static assets (200) when zero cameras enable privacy_masks and after setDetectionHandlers(null)
    // runs in wiring.js, while keeping /healthz immediate, returning 422 UNSUPPORTED_OPERATION on /probe for
    // cameras without privacy masks, and still late-binding probeCamera when detection is enabled.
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

    const invoke = async (
      /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} */ fn,
      /** @type {string} */ method,
      /** @type {string} */ url
    ) => {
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
        void fn(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    /** @type {Camera[]} */
    const cams = [];
    startHttpServer(cams, buildHttpServerHooks(cams, null));
    assert.ok(capturedHandler);
    try {
      // Early startup (before initCameras / wireServices): /healthz and /ui/masks assets return 200
      assert.equal((await invoke(capturedHandler, 'GET', '/healthz')).status, 200);
      for (const assetPath of ['/ui/masks', '/ui/masks/styles.css', '/ui/masks/app.js']) {
        const res = await invoke(capturedHandler, 'GET', assetPath);
        assert.equal(res.status, 200, assetPath + ' must return 200 during early startup');
      }

      // After wireServices() calls setDetectionHandlers(null) with zero masked cameras
      const plainCam = new Camera(
        resolveCameraConfig({name: 'plain_ui_cam', rtsp_url: 'rtsp://127.0.0.1:8554/plain_ui'})
      );
      cams.push(plainCam);
      setDetectionHandlers(null);
      for (const assetPath of ['/ui/masks', '/ui/masks/styles.css', '/ui/masks/app.js']) {
        const res = await invoke(capturedHandler, 'GET', assetPath);
        assert.equal(res.status, 200, assetPath + ' must return 200 when detection is null');
      }
      const plainProbe = await invoke(capturedHandler, 'POST', '/api/masks/plain_ui_cam/probe');
      assert.equal(plainProbe.status, 422);
      assert.equal(JSON.parse(plainProbe.body).error_code, 'UNSUPPORTED_OPERATION');

      // Standalone buildHttpServerHooks(cams) with zero masked cameras also serves /ui/masks and returns 422 on probe
      const standaloneHandler = createHttpRequestHandler([plainCam], buildHttpServerHooks([plainCam]));
      for (const assetPath of ['/ui/masks', '/ui/masks/styles.css', '/ui/masks/app.js']) {
        const res = await invoke(standaloneHandler, 'GET', assetPath);
        assert.equal(res.status, 200, assetPath + ' must return 200 from standalone hooks');
      }
      const standaloneProbe = await invoke(standaloneHandler, 'POST', '/api/masks/plain_ui_cam/probe');
      assert.equal(standaloneProbe.status, 422);
      assert.equal(JSON.parse(standaloneProbe.body).error_code, 'UNSUPPORTED_OPERATION');

      // When detection IS bound, probeCamera late-binds cleanly while /ui/masks stays 200
      const maskedCfg = resolveCameraConfig({
        name: 'late_masked_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/late_masked',
        privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      });
      cams.push(
        new Camera(maskedCfg, {
          frame: Buffer.alloc(FRAME, 0x22),
          lastSeen: '12:00',
          privacyMasks: new PrivacyMaskTracker(maskedCfg),
        })
      );
      let probeCalls = 0;
      setDetectionHandlers({
        probeCamera: async () => {
          probeCalls += 1;
          return {applied: true, boxesChanged: false, stale: false};
        },
        maskUi: MASK_UI_HANDLERS,
      });
      assert.equal((await invoke(capturedHandler, 'GET', '/ui/masks')).status, 200);
      const maskedProbe = await invoke(capturedHandler, 'POST', '/api/masks/late_masked_cam/probe');
      assert.equal(maskedProbe.status, 200);
      assert.equal(probeCalls, 1);
    } finally {
      stopHttpServer();
    }
  });

  it('wires ptzHandlers on standalone buildHttpServerHooks while deferring during early null-detection boot', () => {
    // Verify: early-boot buildHttpServerHooks(cams, null) omits ptzHandlers until wireServices() runs,
    // whereas standalone buildHttpServerHooks(cams) includes frozen session ptzHandlers.
    const cam = new Camera(
      resolveCameraConfig({
        serial: 'SN0000000921',
        name: 'boot_ptz_cam',
        mode: 'p2p',
        ptz: {enabled: true},
      })
    );
    const earlyHooks = buildHttpServerHooks([cam], null);
    assert.equal(earlyHooks.ptzHandlers, undefined);

    const standaloneHooks = buildHttpServerHooks([cam]);
    assert.ok(standaloneHooks.ptzHandlers);
    assert.equal(Object.isFrozen(standaloneHooks.ptzHandlers), true);
    assert.equal(typeof standaloneHooks.ptzHandlers.startContinuousMove, 'function');
    assert.equal(typeof standaloneHooks.ptzHandlers.stopMove, 'function');
    assert.equal(typeof standaloneHooks.ptzHandlers.gotoPreset, 'function');
  });
});
