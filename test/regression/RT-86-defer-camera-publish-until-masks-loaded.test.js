// Regression: initCameras must not publish cameras into live cams before loadPersistedBoxes() finishes.
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-86: Defer Camera Publication Until Persisted Privacy Masks Load
 * (docs/regression/RT-86-defer-camera-publish-until-masks-loaded.md).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {TEST_CACHE_DIR} = require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
const {FRAME, W, H, resolveCameraConfig} = require('../../src/infra/config');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../src/detection/tracker');
const {createHttpRequestHandler} = require('../../src/api/http-server');
const {initCameras, buildHttpServerHooks} = require('../../src/app/bootstrap');
const {resetBridgeShutdownForTests} = require('../../src/app/shutdown');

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
 * Invokes an HTTP request handler in-process and captures status code and parsed JSON body.
 *
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler -
 *   Request listener returned by `createHttpRequestHandler`.
 * @param {{ method: string, url: string }} reqSpec - Synthetic HTTP request details.
 * @returns {Promise<{ statusCode: number, json: Record<string, unknown> }>}
 */
async function invokeJsonRoute(handler, reqSpec) {
  const req = /** @type {import('node:http').IncomingMessage} */ (
    /** @type {unknown} */ (
      Object.assign(new EventEmitter(), {
        method: reqSpec.method,
        url: reqSpec.url,
        headers: {},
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
  queueMicrotask(() => req.emit('end'));
  await pending;
  return {statusCode, json: bodyText ? JSON.parse(bodyText) : {}};
}

describe('RT-86: Defer Camera Publication Until Persisted Privacy Masks Load', () => {
  afterEach(() => {
    resetBridgeShutdownForTests();
  });

  it('RT-86: keeps cams unpublished while loadPersistedBoxes() is pending so /probe cannot race it', async (t) => {
    const camCfg = resolveCameraConfig({
      name: 'boot_race_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/boot_race',
      sleep_screen: 'snapshot',
      card_theme: 'none',
      privacy_masks: [{id: 'wall_tv', target: 'tv', detector: 'onnx', cover: 'black', padding: 0}],
    });
    const cacheFile = path.join(TEST_CACHE_DIR, 'boot_race_cam_privacy_masks.json');
    const cleanSnapshot = createCleanYuvFrame(200);
    /** @type {import('../../src/detection/locators/contract').NormalizedBox} */
    const persistedBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);

    try {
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
                durationMs: 2,
                ok: true,
              });
            },
          },
        },
      });
      await seeder.runProbe(cleanSnapshot, 100_000);
      await seeder.waitForPendingSaves();
      const persistedJson = fs.readFileSync(cacheFile, 'utf8');

      /** @type {() => void} */
      let releaseRead = () => {};
      let readStarted = false;
      const deferredRead = new Promise((resolve) => {
        releaseRead = () => resolve(persistedJson);
      });
      const origReadFile = fs.promises.readFile.bind(fs.promises);
      t.mock.method(fs.promises, 'readFile', (/** @type {unknown} */ targetPath, /** @type {unknown} */ enc) => {
        if (String(targetPath) === cacheFile) {
          readStarted = true;
          return deferredRead;
        }
        return origReadFile(
          /** @type {Parameters<typeof fs.promises.readFile>[0]} */ (targetPath),
          /** @type {Parameters<typeof fs.promises.readFile>[1]} */ (enc)
        );
      });

      let locateCalls = 0;
      let renderCalls = 0;
      /** @type {import('../../src/domain/camera').Camera[]} */
      const cams = [];
      const handler = createHttpRequestHandler(cams, buildHttpServerHooks(cams, null));

      const initPromise = initCameras(cams, {
        cameras: [camCfg],
        loadCachedFrame: async () =>
          Object.freeze({
            frame: Buffer.from(cleanSnapshot),
            lastSeen: '12:00',
            fileName: '',
            filePath: '',
            takenAtMs: 0,
          }),
        renderCameraCards: () => {
          renderCalls += 1;
        },
        createOnnxLocator: () => ({
          name: 'onnx',
          async locate() {
            locateCalls += 1;
            return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 0, ok: true});
          },
          async shutdown() {},
        }),
      });

      await flushAsync(4);
      assert.equal(readStarted, true, 'loadPersistedBoxes() read must be in flight');
      assert.equal(cams.length, 0, 'cams must remain empty until loadPersistedBoxes() completes');
      assert.equal(renderCalls, 0, 'initial card render must wait until loadPersistedBoxes() completes');

      const probeDuringBoot = await invokeJsonRoute(handler, {method: 'POST', url: '/api/masks/boot_race_cam/probe'});
      assert.equal(probeDuringBoot.statusCode, 404);
      assert.equal(probeDuringBoot.json.error_code, 'CAMERA_NOT_FOUND');
      assert.equal(locateCalls, 0, 'HTTP fallback probe must not run while loadPersistedBoxes() is pending');

      releaseRead();
      await initPromise;

      assert.equal(cams.length, 1);
      assert.equal(renderCalls, 1);
      const tracker = cams[0].getPrivacyMasks();
      assert.ok(tracker);
      const active = tracker.getActiveMasks();
      assert.equal(active.length, 1);
      assert.equal(active[0].status, MASK_BOX_STATUSES.LOCKED);
      assert.deepEqual(active[0].box, persistedBox);
    } finally {
      fs.rmSync(cacheFile, {force: true});
    }
  });
});
