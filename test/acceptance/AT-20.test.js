// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-20`: Dynamic Privacy Masks, In-Stream Covers, Frigate Mask Sync,
 * Mask HTTP API & Box Picker (docs/acceptance/AT-20.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-20.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {PassThrough} = require('node:stream');

require('../helpers/test-env');
const {createScenarioDriver} = require('./helpers/scenario-driver');
const {initCameras, buildHttpServerHooks, resetBridgeShutdownForTests} = require('../../src/app');
const {Camera} = require('../../src/domain/camera');
const {createPrivacyMaskTracker} = require('../../src/detection');
const {renderCameraCards, renderLiveFrameWithCard} = require('../../src/overlay/card-renderer');
const {syncFrigateMotionMasks, resetFrigateMaskSyncState} = require('../../src/adapters/frigate/masks');
const {createHttpRequestHandler} = require('../../src/api/http-server');
const {HttpMaskLocator} = require('../../src/detection/locators/http-locator');
const {log} = require('../../src/infra/logger');
const {runHousekeepingTick} = require('../../src/session/housekeeping');

/**
 * @typedef {{
 *   update_topic: string,
 *   config_data: {
 *     cameras: Record<string, Record<string, { mask: Record<string, unknown> }>>
 *   }
 * }} MaskPutBody
 */

/**
 * Builds a deterministic high-contrast 1280x720 YUV420p frame for a scene variant so unmasked cells have
 * strong structural variance and distinct variants reliably exceed the 25% pose-change threshold.
 *
 * @param {number} variant - Scene layout index (`0`, `1`, or `2`).
 * @returns {Buffer}
 */
function buildStructuredFrame(variant) {
  const width = 1280;
  const height = 720;
  const ySize = width * height;
  const uvSize = (width >> 1) * (height >> 1);
  const buf = Buffer.alloc(ySize + uvSize * 2);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const bandY = Math.floor(y / 60);
    for (let x = 0; x < width; x++) {
      const bandX = Math.floor(x / 80);
      let luma;
      if (variant === 0) {
        luma = (bandX + bandY) % 2 === 0 ? 48 : 204;
      } else if (variant === 1) {
        luma = bandX % 3 === 0 ? 210 : 44;
      } else {
        luma = bandY % 3 === 0 ? 214 : 40;
      }
      buf[rowOff + x] = luma;
    }
  }
  buf.fill(110, ySize, ySize + uvSize);
  buf.fill(146, ySize + uvSize);
  return buf;
}

/**
 * Returns a copy of `frame` with luma overwritten inside a normalized `[x, y, w, h]` rectangle.
 *
 * @param {Buffer} frame - Source 1280x720 YUV420p frame.
 * @param {readonly [number, number, number, number]} box - Normalized box.
 * @param {number} luma - Replacement luma byte.
 * @returns {Buffer}
 */
function copyWithRectLuma(frame, box, luma) {
  const width = 1280;
  const height = 720;
  const out = Buffer.from(frame);
  const x0 = Math.max(0, Math.floor(box[0] * width));
  const y0 = Math.max(0, Math.floor(box[1] * height));
  const x1 = Math.min(width, Math.ceil((box[0] + box[2]) * width));
  const y1 = Math.min(height, Math.ceil((box[1] + box[3]) * height));
  for (let y = y0; y < y1; y++) {
    out.fill(luma, y * width + x0, y * width + x1);
  }
  return out;
}

/**
 * Returns a uniformly dimmed copy of `frame` (`round(Y * gain + bias)`), simulating dark-IR exposure shift
 * with unchanged background geometry.
 *
 * @param {Buffer} frame - Source 1280x720 YUV420p frame.
 * @param {number} gain - Contrast scale factor.
 * @param {number} bias - Luma floor offset.
 * @returns {Buffer}
 */
function copyDimmedFrame(frame, gain, bias) {
  const out = Buffer.from(frame);
  const ySize = 1280 * 720;
  for (let i = 0; i < ySize; i++) {
    const val = Math.round(frame[i] * gain + bias);
    out[i] = val < 16 ? 16 : val > 235 ? 235 : val;
  }
  return out;
}

/**
 * Sends a synthetic HTTP request into `createHttpRequestHandler` and collects status, headers, raw bytes,
 * UTF-8 text, and parsed JSON (when `content-type` is JSON).
 *
 * @param {ReturnType<typeof createHttpRequestHandler>} handler - HTTP request listener.
 * @param {string} method - HTTP verb.
 * @param {string} url - Origin-form request path and query.
 * @param {{ headers?: Record<string, string>, body?: string|null }} [opts={}] - Optional headers and body.
 */
async function invokeHttp(handler, method, url, opts = {}) {
  const body = opts.body !== undefined ? opts.body : null;
  /** @type {Record<string, string>} */
  const reqHeaders = {};
  if (body !== null) {
    reqHeaders['content-type'] = 'application/json';
  }
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      reqHeaders[k.toLowerCase()] = v;
    }
  }
  const req = Object.assign(new PassThrough(), {method, url, headers: reqHeaders});
  /** @type {Record<string, string>} */
  const headers = {};
  /** @type {Buffer[]} */
  const chunks = [];
  let status = 0;

  await new Promise((resolve) => {
    const res = {
      setHeader(/** @type {string} */ key, /** @type {string} */ val) {
        headers[String(key).toLowerCase()] = String(val);
      },
      writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ hdrs = {}) {
        status = code;
        for (const [key, val] of Object.entries(hdrs)) {
          headers[String(key).toLowerCase()] = String(val);
        }
      },
      end(/** @type {string|Buffer} */ chunk = '') {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
        }
        resolve(undefined);
      },
    };
    void handler(
      /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
      /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
    );
    req.end(body !== null ? body : undefined);
  });

  const raw = Buffer.concat(chunks);
  const text = raw.toString('utf8');
  const ct = headers['content-type'] || '';
  /** @type {Record<string, unknown>} */
  const json = ct.includes('application/json') && text ? JSON.parse(text) : {};
  return {status, headers, raw, text, json};
}

/**
 * Extracts the maximum normalized Y coordinate from a Frigate comma-separated polygon string.
 *
 * @param {string} coordinates - Comma-separated `x0,y0,x1,y1,...` polygon.
 * @returns {number}
 */
function maxPolygonY(coordinates) {
  const parts = coordinates.split(',').map((n) => Number(n));
  let maxY = 0;
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i] > maxY) {
      maxY = parts[i];
    }
  }
  return maxY;
}

/**
 * Builds a `LoadedSnapshotResult`-compatible stub object for `initCameras()`.
 *
 * @param {Buffer} frame - Clean raw YUV420p snapshot buffer.
 */
function makeLoadedSnapshot(frame) {
  return Object.freeze({frame, lastSeen: '12:00', fileName: '', filePath: '', takenAtMs: 0});
}

describe('Locked Acceptance Criterion AT-20 (docs/acceptance/AT-20.md)', () => {
  it(
    'AT-20: Enforces disabled zero-overhead fast path, startup persisted box restore, mask-excluded pan ' +
      'tracking with dark-IR hold and miss_threshold clear, cover/debug paint order beneath StatusCard, ' +
      'dynamic Frigate eufy_bridge_mask_* sync, /api/masks* + /ui/masks auth/probe/TTL expiry, and ' +
      'experimental Layer 2 HTTP detector outage hold, recovery & fallback_detector routing',
    async (t) => {
      const cacheDir = process.env.BRIDGE_CACHE_DIR || '';
      /** @type {string[]} */
      const cacheFilesToClean = [
        path.join(cacheDir, 'at20_restore_cam_privacy_masks.json'),
        path.join(cacheDir, 'at20_track_cam_privacy_masks.json'),
        path.join(cacheDir, 'at20_sync_cam_privacy_masks.json'),
        path.join(cacheDir, 'at20_api_cam_privacy_masks.json'),
        path.join(cacheDir, 'at20_http_none_privacy_masks.json'),
        path.join(cacheDir, 'at20_http_shift_privacy_masks.json'),
        path.join(cacheDir, 'at20_http_onnx_privacy_masks.json'),
      ];
      t.after(() => {
        resetFrigateMaskSyncState();
        resetBridgeShutdownForTests();
        for (const filePath of cacheFilesToClean) {
          fs.rmSync(filePath, {force: true});
        }
      });
      for (const filePath of cacheFilesToClean) {
        fs.rmSync(filePath, {force: true});
      }

      const frameA = buildStructuredFrame(0);
      const framePanned = buildStructuredFrame(1);
      const frameAway = buildStructuredFrame(2);
      const frameACopy = Buffer.from(frameA);

      // 1. Zero-overhead disabled fast path (no privacy_masks or mask_tracking.enabled=false)
      let disabledOnnxFactoryCalls = 0;
      /** @type {Camera[]} */
      const disabledCams = [];
      await initCameras(disabledCams, {
        cameras: [
          {
            name: 'at20_disabled_default',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_disabled_default',
            card_theme: 'minimal',
            card_show_on_live: false,
          },
          {
            name: 'at20_disabled_explicit',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_disabled_explicit',
            card_theme: 'minimal',
            card_show_on_live: false,
            mask_tracking: {enabled: false},
            privacy_masks: [
              {
                id: 'off_tv',
                target: 'tv',
                detector: 'onnx',
                approx_box: [0.5, 0.2, 0.3, 0.25],
              },
            ],
          },
        ],
        loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(frameA)),
        renderCameraCards,
        createOnnxLocator: () => {
          disabledOnnxFactoryCalls += 1;
          return {
            name: 'onnx',
            locate: async () => ({detector: 'onnx', detections: [], durationMs: 0, ok: true}),
            shutdown: async () => {},
          };
        },
      });
      assert.equal(disabledOnnxFactoryCalls, 0);
      const disabledDefaultCam = disabledCams[0];
      const disabledExplicitCam = disabledCams[1];
      assert.equal(disabledDefaultCam.hasPrivacyMasks(), false);
      assert.equal(disabledDefaultCam.getPrivacyMasks(), null);
      assert.equal(disabledDefaultCam.hasActivePrivacyOverlay(500000), false);
      assert.equal(disabledExplicitCam.hasPrivacyMasks(), false);
      assert.equal(disabledExplicitCam.getPrivacyMasks(), null);
      assert.equal(renderLiveFrameWithCard(disabledDefaultCam, frameA, 500000), frameA);
      assert.equal(renderLiveFrameWithCard(disabledExplicitCam, frameA, 500000), frameA);

      // 2. Persisted-box startup restore before sleeping-card render (plus solid screen skip & fingerprint mismatch)
      const brightSnap = copyWithRectLuma(frameA, [0.5, 0.2, 0.3, 0.25], 190);
      const brightSnapRef = Buffer.from(brightSnap);
      const restoreRawCfg = {
        name: 'at20_restore_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/at20_restore_cam',
        sleep_screen: 'snapshot',
        card_theme: 'minimal',
        privacy_masks: [
          {
            id: 'living_tv',
            target: 'tv',
            detector: 'onnx',
            cover: 'black',
            padding: 0,
          },
        ],
      };

      /** @type {Camera[]} */
      const seedCams = [];
      await initCameras(seedCams, {
        cameras: [restoreRawCfg],
        loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(brightSnap)),
        renderCameraCards,
        createOnnxLocator: () => ({
          name: 'onnx',
          locate: async () => ({
            detector: 'onnx',
            detections: [{target: 'tv', box: [0.5, 0.2, 0.3, 0.25], score: 0.92, detector: 'onnx'}],
            durationMs: 2,
            ok: true,
          }),
          shutdown: async () => {},
        }),
      });
      const seedTracker = seedCams[0].getPrivacyMasks();
      assert.ok(seedTracker);
      const seedProbe = await seedTracker.runProbe(brightSnap, 410000);
      assert.equal(seedProbe.applied, true);
      assert.equal(seedProbe.boxesChanged, true);
      await seedTracker.waitForPendingSaves();

      // Restart: verify initCameras() restores persisted box BEFORE renderCameraCards() runs
      let activeCountAtInitialRender = -1;
      let statusAtInitialRender = '';
      /** @type {Camera[]} */
      const restoredCams = [];
      await initCameras(restoredCams, {
        cameras: [restoreRawCfg],
        loadCachedFrame: async () => makeLoadedSnapshot(brightSnap),
        renderCameraCards: (cam) => {
          const tr = cam.getPrivacyMasks();
          assert.ok(tr);
          activeCountAtInitialRender = tr.getActiveMasks().length;
          statusAtInitialRender = tr.getMaskStates()[0].status;
          renderCameraCards(cam);
        },
        createOnnxLocator: () => ({
          name: 'onnx',
          locate: async () => ({detector: 'onnx', detections: [], durationMs: 0, ok: true}),
          shutdown: async () => {},
        }),
      });
      assert.equal(activeCountAtInitialRender, 1);
      assert.equal(statusAtInitialRender, 'locked');
      const restoredAsleep = restoredCams[0].getAsleepCardBuffer();
      const tvCenterX = 832;
      const tvCenterY = 234;
      const tvChromaIdx = (tvCenterY >> 1) * 640 + (tvCenterX >> 1);
      assert.equal(restoredAsleep[tvCenterY * 1280 + tvCenterX], 16);
      assert.equal(restoredAsleep[921600 + tvChromaIdx], 128);
      assert.equal(restoredAsleep[921600 + 230400 + tvChromaIdx], 128);
      assert.equal(brightSnap.equals(brightSnapRef), true);

      // Solid sleep_screen ('slate') must skip painting privacy covers over the solid backdrop
      const slateCamCfg = {
        name: 'at20_slate_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/at20_slate_cam',
        sleep_screen: 'slate',
        card_theme: 'none',
        privacy_masks: [
          {
            id: 'solid_tv',
            target: 'region',
            detector: 'static',
            approx_box: [0.5, 0.2, 0.3, 0.25],
            cover: 'black',
          },
        ],
      };
      const slateCam = new Camera(
        slateCamCfg,
        {frame: Buffer.from(brightSnap), lastSeen: '12:00', privacyMasks: createPrivacyMaskTracker(slateCamCfg)},
        renderCameraCards
      );
      assert.ok(slateCam.getAsleepCardBuffer()[tvCenterY * 1280 + tvCenterX] > 25);

      // Changed config fingerprint must not restore stale persisted TV box
      /** @type {Camera[]} */
      const mismatchedCams = [];
      await initCameras(mismatchedCams, {
        cameras: [
          {
            name: 'at20_restore_cam',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_restore_cam',
            sleep_screen: 'snapshot',
            card_theme: 'minimal',
            privacy_masks: [
              {
                id: 'living_tv',
                target: 'laptop',
                detector: 'onnx',
                approx_box: [0.1, 0.1, 0.2, 0.2],
                cover: 'black',
              },
            ],
          },
        ],
        loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(brightSnap)),
        renderCameraCards,
        createOnnxLocator: () => ({
          name: 'onnx',
          locate: async () => ({detector: 'onnx', detections: [], durationMs: 0, ok: true}),
          shutdown: async () => {},
        }),
      });
      const mismatchTracker = mismatchedCams[0].getPrivacyMasks();
      assert.ok(mismatchTracker);
      assert.equal(mismatchTracker.getMaskStates()[0].status, 'provisional');
      assert.deepEqual(mismatchTracker.getActiveMasks()[0].box, [0.1, 0.1, 0.2, 0.2]);

      // 3. Mask-excluded STABLE -> MOVING -> SETTLING -> PROBING pan tracking, dark-IR hold & miss_threshold clear
      /** @type {Array<{ target: string, box: readonly [number, number, number, number], score: number }>} */
      let scriptedDetections = [{target: 'tv', box: [0.5, 0.2, 0.3, 0.25], score: 0.91}];
      let prewarmCalls = 0;
      /** @type {{ release: (() => void)|null }} */
      const deferredProbeRef = {release: null};
      let deferNextLocate = false;

      /** @type {Camera[]} */
      const trackedCams = [];
      await initCameras(trackedCams, {
        cameras: [
          {
            name: 'at20_track_cam',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_track_cam',
            sleep_screen: 'snapshot',
            card_theme: 'minimal',
            mask_tracking: {
              probe_interval_secs: 5,
              settle_secs: 2,
              miss_threshold: 3,
            },
            privacy_masks: [
              {
                id: 'living_tv',
                target: 'tv',
                detector: 'onnx',
                cover: 'frost',
                padding: 0.04,
                frigate_mask: 'both',
                frigate_bottom_pad: 0.05,
              },
            ],
          },
        ],
        loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(frameA)),
        renderCameraCards,
        createOnnxLocator: () => ({
          name: 'onnx',
          prewarm: () => {
            prewarmCalls += 1;
          },
          locate: async () => {
            if (deferNextLocate) {
              deferNextLocate = false;
              await new Promise((resolve) => {
                deferredProbeRef.release = () => resolve(undefined);
              });
            }
            return {
              detector: 'onnx',
              detections: scriptedDetections.map((d) => ({...d, detector: 'onnx'})),
              durationMs: 3,
              ok: true,
            };
          },
          shutdown: async () => {},
        }),
      });
      const trackCam = trackedCams[0];
      const tracker = trackCam.getPrivacyMasks();
      assert.ok(tracker);

      const tTrack0 = 500000;
      const initEval = tracker.evaluateFrame(frameA, tTrack0);
      assert.equal(initEval.state, 'stable');
      assert.equal(initEval.moved, false);
      assert.equal(initEval.shouldProbe, true);
      const lockRes = await tracker.runProbe(frameA, tTrack0);
      assert.equal(lockRes.applied, true);
      assert.equal(tracker.getState(), 'stable');
      assert.equal(tracker.getMaskStates()[0].status, 'locked');
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);

      // Flickering video strictly inside the masked TV rectangle must NOT trip camera movement
      const frameAFlicker = copyWithRectLuma(frameA, [0.51, 0.21, 0.28, 0.23], 235);
      const flickerEval = tracker.evaluateFrame(frameAFlicker, tTrack0 + 1000);
      assert.equal(flickerEval.moved, false);
      assert.equal(flickerEval.state, 'stable');
      assert.equal(prewarmCalls, 0);

      // Dark-IR uniform dimming with 0 detections must HOLD the locked box when background pose is unchanged
      const frameADarkIr = copyDimmedFrame(frameA, 0.45, 16);
      scriptedDetections = [];
      const darkEval = tracker.evaluateFrame(frameADarkIr, tTrack0 + 5000);
      assert.equal(darkEval.moved, false);
      assert.equal(darkEval.state, 'stable');
      assert.equal(darkEval.shouldProbe, true);
      await tracker.runProbe(frameADarkIr, tTrack0 + 5000);
      assert.equal(tracker.getMaskStates()[0].status, 'locked');
      assert.equal(tracker.getMaskStates()[0].missCount, 0);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);

      // Pan camera -> STABLE -> MOVING (pre-warm + hold) -> SETTLING (2s hold) -> PROBING -> STABLE (snap)
      const moveEval = tracker.evaluateFrame(framePanned, tTrack0 + 6000);
      assert.equal(moveEval.moved, true);
      assert.equal(moveEval.state, 'moving');
      assert.equal(prewarmCalls, 1);
      assert.equal(tracker.getActiveMasks().length, 1);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);

      const settleStartEval = tracker.evaluateFrame(framePanned, tTrack0 + 6500);
      assert.equal(settleStartEval.moved, false);
      assert.equal(settleStartEval.state, 'settling');
      assert.equal(settleStartEval.shouldProbe, false);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);

      const settleMidEval = tracker.evaluateFrame(framePanned, tTrack0 + 7500);
      assert.equal(settleMidEval.state, 'settling');
      assert.equal(settleMidEval.shouldProbe, false);

      const settleDoneEval = tracker.evaluateFrame(framePanned, tTrack0 + 8500);
      assert.equal(settleDoneEval.state, 'settling');
      assert.equal(settleDoneEval.shouldProbe, true);

      scriptedDetections = [{target: 'tv', box: [0.15, 0.22, 0.3, 0.25], score: 0.88}];
      deferNextLocate = true;
      const panProbePromise = tracker.runProbe(framePanned, tTrack0 + 8500);
      assert.equal(tracker.getState(), 'probing');
      assert.ok(deferredProbeRef.release);
      deferredProbeRef.release();
      const panProbeRes = await panProbePromise;
      assert.equal(panProbeRes.applied, true);
      assert.equal(panProbeRes.boxesChanged, true);
      assert.equal(tracker.getState(), 'stable');
      assert.equal(tracker.getMaskStates()[0].status, 'locked');
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.15, 0.22, 0.3, 0.25]);

      // Confirmed pose change away from TV with 3 consecutive misses clears the box (locked -> grace -> cleared)
      scriptedDetections = [];
      assert.equal(tracker.evaluateFrame(frameAway, tTrack0 + 10000).state, 'moving');
      assert.equal(tracker.evaluateFrame(frameAway, tTrack0 + 10500).state, 'settling');
      assert.equal(tracker.evaluateFrame(frameAway, tTrack0 + 12500).shouldProbe, true);

      await tracker.runProbe(frameAway, tTrack0 + 12500);
      assert.equal(tracker.getMaskStates()[0].status, 'grace');
      assert.equal(tracker.getMaskStates()[0].missCount, 1);
      assert.equal(tracker.getActiveMasks().length, 1);

      await tracker.runProbe(frameAway, tTrack0 + 17500);
      assert.equal(tracker.getMaskStates()[0].status, 'grace');
      assert.equal(tracker.getMaskStates()[0].missCount, 2);
      assert.equal(tracker.getActiveMasks().length, 1);

      await tracker.runProbe(frameAway, tTrack0 + 22500);
      assert.equal(tracker.getMaskStates()[0].status, 'cleared');
      assert.equal(tracker.getMaskStates()[0].missCount, 3);
      assert.equal(tracker.getActiveMasks().length, 0);
      await tracker.waitForPendingSaves();

      // 4. black/frost/pixelate cover + debug overlay paint order beneath StatusCard with clean lastFrame
      const coverBaseSnap = copyWithRectLuma(frameA, [0.4, 0.2, 0.25, 0.25], 210);
      const coverBaseRef = Buffer.from(coverBaseSnap);
      const coverCamCfg = {
        name: 'at20_cover_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/at20_cover_cam',
        card_theme: 'glance',
        card_position: 'bottom-left',
        card_show_on_live: true,
        sleep_screen: 'snapshot',
        mask_tracking: {
          debug_overlay: 'outline',
          debug_color: 'yellow',
        },
        privacy_masks: [
          {
            id: 'corner_black',
            target: 'region',
            detector: 'static',
            approx_box: [0.0, 0.8, 0.35, 0.2],
            cover: 'black',
          },
          {
            id: 'mid_frost',
            target: 'region',
            detector: 'static',
            approx_box: [0.4, 0.2, 0.25, 0.25],
            cover: 'frost',
          },
          {
            id: 'right_pix',
            target: 'region',
            detector: 'static',
            approx_box: [0.72, 0.2, 0.2, 0.25],
            cover: 'pixelate',
          },
        ],
      };
      const coverCam = new Camera(
        coverCamCfg,
        {frame: coverBaseSnap, lastSeen: '12:00', privacyMasks: createPrivacyMaskTracker(coverCamCfg)},
        renderCameraCards
      );

      const liveRaw1 = Buffer.from(coverBaseSnap);
      const liveRaw1Ref = Buffer.from(liveRaw1);
      const liveOut1 = Buffer.from(renderLiveFrameWithCard(coverCam, liveRaw1, 600000));
      assert.equal(liveRaw1.equals(liveRaw1Ref), true);
      assert.equal(coverBaseSnap.equals(coverBaseRef), true);

      // Black cover outside StatusCard bounds is exact BT.709 limited-range black (Y=16, U=128, V=128)
      const blackProbeX = 400;
      const blackProbeY = 640;
      const blackChromaIdx = (blackProbeY >> 1) * 640 + (blackProbeX >> 1);
      assert.equal(liveOut1[blackProbeY * 1280 + blackProbeX], 16);
      assert.equal(liveOut1[921600 + blackChromaIdx], 128);
      assert.equal(liveOut1[921600 + 230400 + blackChromaIdx], 128);

      // StatusCard overlapping the black cover at bottom-left must paint ON TOP of the cover
      const cardBounds = coverCam.getCard().getBounds();
      assert.ok(cardBounds);
      let nonBlackPixelsInsideCard = 0;
      for (let py = cardBounds.boxY; py < cardBounds.boxY + cardBounds.boxH; py++) {
        for (let px = cardBounds.boxX; px < cardBounds.boxX + cardBounds.boxW; px++) {
          if (liveOut1[py * 1280 + px] !== 16) {
            nonBlackPixelsInsideCard += 1;
          }
        }
      }
      assert.ok(nonBlackPixelsInsideCard > 50);

      // Pixelate cover produces uniform 16x16 luma blocks anchored to box origin (x0=920, y0=144 -> tile 952..967)
      const pixBaseX = 952;
      const pixBaseY = 176;
      const pixTileLuma = liveOut1[pixBaseY * 1280 + pixBaseX];
      assert.equal(liveOut1[(pixBaseY + 7) * 1280 + (pixBaseX + 7)], pixTileLuma);
      assert.equal(liveOut1[(pixBaseY + 15) * 1280 + (pixBaseX + 15)], pixTileLuma);
      assert.notEqual(pixTileLuma, 48);
      assert.notEqual(pixTileLuma, 204);

      // Frost cover applies Smoked Obsidian damping and temporally damps abrupt brightness flips on live frames
      const frostProbeX = 640;
      const frostProbeY = 230;
      const frostLuma1 = liveOut1[frostProbeY * 1280 + frostProbeX];
      assert.ok(frostLuma1 < 180);
      assert.ok(frostLuma1 > 30);
      const liveRaw2 = copyWithRectLuma(coverBaseSnap, [0.4, 0.2, 0.25, 0.25], 24);
      const liveOut2 = Buffer.from(renderLiveFrameWithCard(coverCam, liveRaw2, 600067));
      const frostLuma2 = liveOut2[frostProbeY * 1280 + frostProbeX];
      assert.ok(Math.abs(frostLuma1 - frostLuma2) < 20);

      // Debug overlay paints the top-center state pill (y=6..20) on both live and sleeping snapshot cards
      const asleepWithDebug = coverCam.getAsleepCardBuffer();
      let pillChangedPixels = 0;
      for (let py = 6; py < 21; py++) {
        for (let px = 590; px < 690; px++) {
          if (asleepWithDebug[py * 1280 + px] !== coverBaseSnap[py * 1280 + px]) {
            pillChangedPixels += 1;
          }
        }
      }
      assert.ok(pillChangedPixels > 100);

      // 5. Dynamic Frigate eufy_bridge_mask_* sync: deadband, >= 15s cooldown, orphan cleanup independent of card mask
      resetFrigateMaskSyncState();
      /** @type {Array<{ target: string, box: readonly [number, number, number, number], score: number }>} */
      let syncDetections = [{target: 'tv', box: [0.5, 0.2, 0.3, 0.25], score: 0.93}];
      /** @type {Camera[]} */
      const syncCams = [];
      await initCameras(syncCams, {
        cameras: [
          {
            name: 'at20_sync_cam',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_sync_cam',
            card_theme: 'glance',
            card_frigate_mask: false,
            privacy_masks: [
              {
                id: 'living_tv',
                target: 'tv',
                detector: 'onnx',
                cover: 'frost',
                padding: 0.04,
                frigate_mask: 'both',
                frigate_bottom_pad: 0.05,
              },
            ],
          },
        ],
        loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(frameA)),
        renderCameraCards,
        createOnnxLocator: () => ({
          name: 'onnx',
          locate: async () => ({
            detector: 'onnx',
            detections: syncDetections.map((d) => ({...d, detector: 'onnx'})),
            durationMs: 1,
            ok: true,
          }),
          shutdown: async () => {},
        }),
      });
      const syncCam = syncCams[0];
      const syncTracker = syncCam.getPrivacyMasks();
      assert.ok(syncTracker);
      await syncTracker.runProbe(frameA, 700000);

      const driver = await createScenarioDriver(t, [syncCam, disabledDefaultCam], {now: 700000});
      driver.setFrigateState({
        config: {
          cameras: {
            at20_sync_cam: {
              motion: {
                mask: {
                  eufy_bridge_card: {enabled: true, coordinates: '0,0,0,0.1,0.1,0.1,0.1,0'},
                  eufy_bridge_mask_stale_tv: {enabled: true, coordinates: '0.1,0.1,0.1,0.2,0.2,0.2,0.2,0.1'},
                  user_trees: {enabled: true, coordinates: '0.8,0.8,0.8,1,1,1,1,0.8'},
                },
              },
              objects: {
                mask: {
                  eufy_bridge_card: {enabled: true, coordinates: '0,0,0,0.1,0.1,0.1,0.1,0'},
                  eufy_bridge_mask_stale_tv: {enabled: true, coordinates: '0.1,0.1,0.1,0.2,0.2,0.2,0.2,0.1'},
                  user_road: {enabled: true, coordinates: '0.2,0.2,0.2,0.4,0.4,0.4,0.4,0.2'},
                },
              },
            },
          },
        },
      });
      driver.clearCaptures();

      await syncFrigateMotionMasks([syncCam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate:5000',
        now: 700000,
      });
      const firstPuts = /** @type {MaskPutBody[]} */ (driver.frigateMaskPuts.map((item) => item.body));
      assert.equal(firstPuts.length, 2);
      assert.equal(firstPuts[0].update_topic, 'config/cameras/at20_sync_cam/motion');
      assert.equal(firstPuts[1].update_topic, 'config/cameras/at20_sync_cam/objects');

      const motionMaskPatch = firstPuts[0].config_data.cameras.at20_sync_cam.motion.mask;
      const objectsMaskPatch = firstPuts[1].config_data.cameras.at20_sync_cam.objects.mask;
      const syncedMotionEntry = /** @type {{ enabled: boolean, coordinates: string }} */ (
        motionMaskPatch.eufy_bridge_mask_living_tv
      );
      const syncedObjectsEntry = /** @type {{ enabled: boolean, coordinates: string }} */ (
        objectsMaskPatch.eufy_bridge_mask_living_tv
      );
      assert.equal(syncedMotionEntry.enabled, true);
      assert.equal(syncedObjectsEntry.enabled, true);
      assert.ok(maxPolygonY(syncedObjectsEntry.coordinates) > maxPolygonY(syncedMotionEntry.coordinates));
      assert.equal(motionMaskPatch.eufy_bridge_mask_stale_tv, '');
      assert.equal(objectsMaskPatch.eufy_bridge_mask_stale_tv, '');
      assert.equal(motionMaskPatch.eufy_bridge_card, undefined);
      assert.equal(objectsMaskPatch.eufy_bridge_card, undefined);
      assert.equal(motionMaskPatch.user_trees, undefined);
      assert.equal(objectsMaskPatch.user_road, undefined);

      // Update Frigate state to match the applied masks, then verify deadband (< 2.5% edge delta) skips writes
      driver.setFrigateState({
        config: {
          cameras: {
            at20_sync_cam: {
              motion: {mask: {eufy_bridge_mask_living_tv: syncedMotionEntry}},
              objects: {mask: {eufy_bridge_mask_living_tv: syncedObjectsEntry}},
            },
          },
        },
      });
      driver.clearCaptures();
      syncDetections = [{target: 'tv', box: [0.505, 0.2, 0.3, 0.25], score: 0.93}];
      await syncTracker.runProbe(frameA, 720000);
      await syncFrigateMotionMasks([syncCam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate:5000',
        now: 720000,
      });
      assert.equal(driver.frigateMaskPuts.length, 0);

      // Verify >= 15s cooldown defers a large (>= 2.5%) box move at +10s, then pushes at +15s
      syncDetections = [{target: 'tv', box: [0.2, 0.25, 0.3, 0.25], score: 0.94}];
      await syncTracker.runProbe(framePanned, 710000);
      await syncFrigateMotionMasks([syncCam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate:5000',
        now: 710000,
      });
      assert.equal(driver.frigateMaskPuts.length, 0);

      await syncFrigateMotionMasks([syncCam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate:5000',
        now: 715000,
      });
      assert.equal(driver.frigateMaskPuts.length, 2);
      await syncTracker.waitForPendingSaves();

      // 6. /api/masks* + /ui/masks Bearer auth, clean snapshot, probe, and debug TTL expiry + sleeping card re-render
      const apiBaseSnap = Buffer.from(frameA);
      const apiBaseRef = Buffer.from(apiBaseSnap);
      /** @type {Camera[]} */
      const apiCams = [];
      await initCameras(apiCams, {
        cameras: [
          {
            name: 'at20_api_cam',
            title: 'Nursery Monitor',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/at20_api_cam',
            sleep_screen: 'snapshot',
            card_theme: 'minimal',
            privacy_masks: [
              {
                id: 'nursery_tv',
                target: 'tv',
                detector: 'onnx',
                approx_box: [0.5, 0.2, 0.3, 0.25],
                cover: 'frost',
              },
            ],
          },
        ],
        loadCachedFrame: async () => makeLoadedSnapshot(apiBaseSnap),
        renderCameraCards,
        createOnnxLocator: () => ({
          name: 'onnx',
          locate: async () => ({
            detector: 'onnx',
            detections: [{target: 'tv', box: [0.48, 0.18, 0.32, 0.26], score: 0.95, detector: 'onnx'}],
            durationMs: 2,
            ok: true,
          }),
          shutdown: async () => {},
        }),
      });
      const apiCam = apiCams[0];
      const noSnapCam = new Camera({
        name: 'at20_nosnap_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/at20_nosnap_cam',
        sleep_screen: 'snapshot',
        card_theme: 'minimal',
      });

      const httpCams = [apiCam, disabledDefaultCam, noSnapCam];
      driver.dispose();
      const apiDriver = await createScenarioDriver(t, httpCams, {now: 800000});
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
      const authToken = 'at20-bearer-secret';
      const authHeader = {authorization: 'Bearer ' + authToken};
      const httpHandler = createHttpRequestHandler(httpCams, {
        ...buildHttpServerHooks(httpCams),
        httpToken: authToken,
        now: () => apiDriver.now(),
        encodeSnapshotJpeg: async () => fakeJpeg,
      });

      // /ui/masks serves static HTML shell openly with zero camera names or secrets
      const uiRes = await invokeHttp(httpHandler, 'GET', '/ui/masks');
      assert.equal(uiRes.status, 200);
      assert.equal(uiRes.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(uiRes.text.includes('at20_api_cam'), false);
      assert.equal(uiRes.text.includes('Nursery Monitor'), false);
      assert.equal(uiRes.text.includes(authToken), false);
      assert.equal(uiRes.text.includes('sessionStorage'), true);
      assert.equal(uiRes.text.includes('/api/masks'), true);

      // /api/masks* rejects unauthenticated requests with 401 + WWW-Authenticate: Bearer
      const unauthList = await invokeHttp(httpHandler, 'GET', '/api/masks');
      assert.equal(unauthList.status, 401);
      assert.equal(unauthList.headers['www-authenticate'], 'Bearer');
      assert.equal(unauthList.json.error_code, 'UNAUTHORIZED');

      const unauthSnap = await invokeHttp(httpHandler, 'GET', '/api/masks/at20_api_cam/snapshot.jpg');
      assert.equal(unauthSnap.status, 401);

      // Authorized GET /api/masks reports enabled/disabled cameras and hints
      const masksRes = await invokeHttp(httpHandler, 'GET', '/api/masks', {headers: authHeader});
      assert.equal(masksRes.status, 200);
      assert.equal(masksRes.json.ok, true);
      assert.equal(masksRes.json.width, 1280);
      assert.equal(masksRes.json.height, 720);
      const maskCamList = /** @type {Array<Record<string, unknown>>} */ (masksRes.json.cameras);
      assert.equal(maskCamList.length, 3);
      assert.equal(maskCamList[0].name, 'at20_api_cam');
      assert.equal(maskCamList[0].enabled, true);
      assert.equal(maskCamList[0].debug_overlay, 'off');
      assert.equal(maskCamList[1].name, 'at20_disabled_default');
      assert.equal(maskCamList[1].enabled, false);

      // Authorized snapshot endpoint returns clean JPEG or 503 when unavailable
      const snapRes = await invokeHttp(httpHandler, 'GET', '/api/masks/at20_api_cam/snapshot.jpg', {
        headers: authHeader,
      });
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.headers['content-type'], 'image/jpeg');
      assert.equal(snapRes.raw.equals(fakeJpeg), true);

      const missingSnapRes = await invokeHttp(httpHandler, 'GET', '/api/masks/at20_nosnap_cam/snapshot.jpg', {
        headers: authHeader,
      });
      assert.equal(missingSnapRes.status, 503);
      assert.equal(missingSnapRes.json.error_code, 'SNAPSHOT_UNAVAILABLE');

      // Authorized POST /api/masks/:camera/probe runs probe (422 when masks disabled)
      const disabledProbeRes = await invokeHttp(httpHandler, 'POST', '/api/masks/at20_disabled_default/probe', {
        headers: authHeader,
      });
      assert.equal(disabledProbeRes.status, 422);
      assert.equal(disabledProbeRes.json.error_code, 'UNSUPPORTED_OPERATION');

      const probeRes = await invokeHttp(httpHandler, 'POST', '/api/masks/at20_api_cam/probe', {
        headers: authHeader,
      });
      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.json.ok, true);
      assert.equal(probeRes.json.applied, true);
      assert.equal(probeRes.json.boxes_changed, true);
      const probedMasks = /** @type {Array<Record<string, unknown>>} */ (probeRes.json.masks);
      assert.deepEqual(probedMasks[0].box, [0.48, 0.18, 0.32, 0.26]);

      // Authorized POST /api/masks/:camera/debug toggles timed override, re-renders sleeping card, and expires cleanly
      const asleepBeforeDebug = Buffer.from(apiCam.getAsleepCardBuffer());
      const tDebugStart = apiDriver.now();
      const debugOnRes = await invokeHttp(httpHandler, 'POST', '/api/masks/at20_api_cam/debug', {
        headers: authHeader,
        body: '{"mode": "outline", "ttl_secs": 30}',
      });
      assert.equal(debugOnRes.status, 200);
      assert.equal(debugOnRes.json.ok, true);
      assert.equal(debugOnRes.json.mode, 'outline');
      assert.equal(debugOnRes.json.ttl_secs, 30);
      assert.equal(debugOnRes.json.expires_at, tDebugStart + 30000);
      assert.notEqual(Buffer.compare(apiCam.getAsleepCardBuffer(), asleepBeforeDebug), 0);
      assert.equal(apiBaseSnap.equals(apiBaseRef), true);

      const masksDebugOn = await invokeHttp(httpHandler, 'GET', '/api/masks', {headers: authHeader});
      const debugOnCam = /** @type {Array<Record<string, unknown>>} */ (masksDebugOn.json.cameras)[0];
      assert.equal(debugOnCam.debug_overlay, 'outline');

      // Advance past the 30s TTL and run housekeeping -> override expires and sleeping card strips debug chrome
      await apiDriver.advance(30500, {stepMs: 5000});
      runHousekeepingTick(apiDriver.now());
      const masksDebugOff = await invokeHttp(httpHandler, 'GET', '/api/masks', {headers: authHeader});
      const debugOffCam = /** @type {Array<Record<string, unknown>>} */ (masksDebugOff.json.cameras)[0];
      assert.equal(debugOffCam.debug_overlay, 'off');
      assert.equal(Buffer.compare(apiCam.getAsleepCardBuffer(), asleepBeforeDebug), 0);
      assert.equal(frameA.equals(frameACopy), true);

      const apiTracker = apiCam.getPrivacyMasks();
      assert.ok(apiTracker);
      await apiTracker.waitForPendingSaves();

      // 7. Experimental Layer 2 detector: "http" detection, fail-safe outage hold, recovery & fallback_detector routing
      /** @type {string[]} */
      const l2Warnings = [];
      const origWarn = log.warn;
      log.warn = (_scope, ...args) => l2Warnings.push(args.join(' '));
      try {
        /** @type {'healthy'|'timeout'|'http_503'|'malformed'|'recovered_pan'|'empty'} */
        let l2Phase = 'healthy';
        /** @type {Array<{
         *   url: string,
         *   method: string,
         *   headers: Record<string, string>,
         *   body: Record<string, unknown>,
         *   hasSignal: boolean,
         * }>} */
        const l2Requests = [];

        /**
         * In-memory fetch responder for Layer 2 HTTP detector acceptance verification.
         *
         * @param {string|URL|Request} url - Request URL.
         * @param {RequestInit} [init] - Request options.
         * @returns {Promise<Response>}
         */
        const l2FetchFn = async (url, init) => {
          const reqHeaders = /** @type {Record<string, string>} */ (init && init.headers ? init.headers : {});
          const parsedBody = /** @type {Record<string, unknown>} */ (
            JSON.parse(String(init && init.body ? init.body : '{}'))
          );
          l2Requests.push({
            url: String(url),
            method: String(init && init.method ? init.method : ''),
            headers: reqHeaders,
            body: parsedBody,
            hasSignal: Boolean(init && init.signal instanceof AbortSignal),
          });
          if (l2Phase === 'timeout') {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
          }
          if (l2Phase === 'http_503') {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: false,
                status: 503,
                async text() {
                  return 'detector unavailable';
                },
              })
            );
          }
          if (l2Phase === 'malformed') {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {version: 2, detections: []};
                },
              })
            );
          }
          const camName = String(parsedBody.camera || '');
          /** @type {Array<Record<string, unknown>>} */
          let detections = [];
          if (l2Phase === 'healthy') {
            if (camName === 'at20_http_none') {
              detections = [
                {id: 'wall_tv', target: 'television screen', box: [0.5, 0.18, 0.32, 0.28], score: 0.91},
                {target: 'wall mirror', box: [0.06, 0.12, 0.16, 0.44], score: 0.84},
              ];
            } else if (camName === 'at20_http_shift') {
              detections = [{id: 'living_window', target: 'bedroom window', box: [0.25, 0.2, 0.2, 0.25], score: 0.88}];
            } else if (camName === 'at20_http_onnx') {
              detections = [{id: 'living_tv', target: 'tv', box: [0.5, 0.2, 0.3, 0.25], score: 0.92}];
            }
          } else if (l2Phase === 'recovered_pan') {
            detections = [{id: 'wall_tv', target: 'television screen', box: [0.16, 0.22, 0.32, 0.28], score: 0.94}];
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {version: 1, model: 'at20-mock-v1', inference_ms: 5, detections};
              },
            })
          );
        };

        // 7a. HTTP cameras with fallback_detector 'none' and 'scene_shift' must NEVER instantiate shared ONNX locator
        let l2NoOnnxFactoryCalls = 0;
        /** @type {Camera[]} */
        const l2NoOnnxCams = [];
        await initCameras(l2NoOnnxCams, {
          cameras: [
            {
              name: 'at20_http_none',
              mode: 'rtsp',
              rtsp_url: 'rtsp://127.0.0.1:8554/at20_http_none',
              mask_tracking: {
                detector: 'http',
                fallback_detector: 'none',
                miss_threshold: 2,
                settle_secs: 1,
                probe_interval_secs: 2,
              },
              privacy_masks: [
                {
                  id: 'wall_tv',
                  target: 'television screen',
                  approx_box: [0.55, 0.15, 0.35, 0.35],
                  min_confidence: 0.45,
                  cover: 'frost',
                },
                {
                  id: 'hallway_mirror',
                  target: 'wall mirror',
                  approx_box: [0.05, 0.1, 0.18, 0.5],
                  min_confidence: 0.4,
                  cover: 'black',
                },
              ],
            },
            {
              name: 'at20_http_shift',
              mode: 'rtsp',
              rtsp_url: 'rtsp://127.0.0.1:8554/at20_http_shift',
              mask_tracking: {
                detector: 'http',
                fallback_detector: 'scene_shift',
                miss_threshold: 2,
                settle_secs: 1,
                probe_interval_secs: 2,
              },
              privacy_masks: [
                {
                  id: 'living_window',
                  target: 'bedroom window',
                  approx_box: [0.25, 0.2, 0.2, 0.25],
                  cover: 'black',
                },
              ],
            },
          ],
          loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(frameA)),
          renderCameraCards,
          maskDetectorUrl: 'http://127.0.0.1:8090/detect',
          maskDetectorToken: 'at20-l2-secret',
          maskDetectorTimeoutMs: 4000,
          createOnnxLocator: () => {
            l2NoOnnxFactoryCalls += 1;
            return {
              name: 'onnx',
              locate: async () => ({detector: 'onnx', detections: [], durationMs: 0, ok: true}),
              shutdown: async () => {},
            };
          },
          createHttpLocator: (opts) =>
            new HttpMaskLocator({
              ...opts,
              encodeFrameToJpeg: async () => fakeJpeg,
              fetchFn: l2FetchFn,
            }),
        });
        assert.equal(l2NoOnnxFactoryCalls, 0);

        const l2NoneTracker = l2NoOnnxCams[0].getPrivacyMasks();
        const l2ShiftTracker = l2NoOnnxCams[1].getPrivacyMasks();
        assert.ok(l2NoneTracker && l2ShiftTracker);

        // Verify v1 JSON POST payload, Bearer auth header, and id-bound + target-only open-vocab locking
        l2NoneTracker.evaluateFrame(frameA, 900000);
        const l2InitRes = await l2NoneTracker.runProbe(frameA, 901000);
        assert.equal(l2InitRes.applied, true);
        assert.equal(l2Requests.length, 1);
        assert.equal(l2Requests[0].url, 'http://127.0.0.1:8090/detect');
        assert.equal(l2Requests[0].method, 'POST');
        assert.equal(l2Requests[0].hasSignal, true);
        assert.equal(l2Requests[0].headers['Content-Type'], 'application/json');
        assert.equal(l2Requests[0].headers.Accept, 'application/json');
        assert.equal(l2Requests[0].headers.Authorization, 'Bearer at20-l2-secret');
        assert.deepEqual(l2Requests[0].body, {
          version: 1,
          camera: 'at20_http_none',
          width: 1280,
          height: 720,
          image_jpeg_base64: fakeJpeg.toString('base64'),
          targets: [
            {id: 'wall_tv', target: 'television screen', approx_box: [0.55, 0.15, 0.35, 0.35], min_confidence: 0.45},
            {id: 'hallway_mirror', target: 'wall mirror', approx_box: [0.05, 0.1, 0.18, 0.5], min_confidence: 0.4},
          ],
        });
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'locked');
        assert.equal(l2NoneTracker.getMaskStates()[1].status, 'locked');
        assert.deepEqual(l2NoneTracker.getActiveMasks()[0].box, [0.5, 0.18, 0.32, 0.28]);
        assert.deepEqual(l2NoneTracker.getActiveMasks()[1].box, [0.06, 0.12, 0.16, 0.44]);
        assert.equal(l2Warnings.length, 0);

        // Outage during camera pan (timeout -> 503 -> malformed JSON > miss_threshold=2): strictly holds locked box,
        // emits one episode-gated WARN without token leakage, and preserves lock reference for direct recovery snap
        l2NoneTracker.evaluateFrame(framePanned, 902000);
        l2NoneTracker.evaluateFrame(framePanned, 903000);

        l2Phase = 'timeout';
        await l2NoneTracker.runProbe(framePanned, 905000);
        l2Phase = 'http_503';
        await l2NoneTracker.runProbe(framePanned, 907000);
        l2Phase = 'malformed';
        await l2NoneTracker.runProbe(framePanned, 909000);

        assert.equal(l2Warnings.length, 1);
        assert.equal(l2Warnings[0].includes('at20-l2-secret'), false);
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'locked');
        assert.equal(l2NoneTracker.getMaskStates()[0].missCount, 0);
        assert.deepEqual(l2NoneTracker.getActiveMasks()[0].box, [0.5, 0.18, 0.32, 0.28]);

        l2Phase = 'recovered_pan';
        await l2NoneTracker.runProbe(framePanned, 911000);
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'locked');
        assert.deepEqual(l2NoneTracker.getActiveMasks()[0].box, [0.16, 0.22, 0.32, 0.28]);

        // Pan away during fresh outage -> holds during outage, then clears after recovery + miss_threshold (2) misses
        l2NoneTracker.evaluateFrame(frameAway, 912000);
        l2NoneTracker.evaluateFrame(frameAway, 913000);
        l2Phase = 'http_503';
        await l2NoneTracker.runProbe(frameAway, 915000);
        assert.equal(l2Warnings.length, 2);
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'locked');
        assert.equal(l2NoneTracker.getMaskStates()[0].missCount, 0);

        l2Phase = 'empty';
        await l2NoneTracker.runProbe(frameAway, 917000);
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'grace');
        assert.equal(l2NoneTracker.getMaskStates()[0].missCount, 1);
        await l2NoneTracker.runProbe(frameAway, 919000);
        assert.equal(l2NoneTracker.getMaskStates()[0].status, 'cleared');
        assert.equal(l2NoneTracker.getMaskStates()[0].missCount, 2);
        assert.equal(l2NoneTracker.getActiveMasks().length, 0);

        // 7b. fallback_detector: 'scene_shift' uses HTTP when healthy and delegates to zero-ML scene_shift on outage
        l2Phase = 'healthy';
        l2ShiftTracker.evaluateFrame(frameA, 920000);
        await l2ShiftTracker.runProbe(frameA, 921000);
        assert.equal(l2ShiftTracker.getActiveMasks()[0].detector, 'http');
        assert.deepEqual(l2ShiftTracker.getActiveMasks()[0].box, [0.25, 0.2, 0.2, 0.25]);

        l2Phase = 'http_503';
        await l2ShiftTracker.runProbe(frameA, 923000);
        assert.equal(l2ShiftTracker.getActiveMasks()[0].detector, 'scene_shift');
        assert.equal(l2ShiftTracker.getMaskStates()[0].status, 'locked');
        assert.deepEqual(l2ShiftTracker.getActiveMasks()[0].box, [0.25, 0.2, 0.2, 0.25]);
        assert.equal(l2NoOnnxFactoryCalls, 0);

        // 7c. fallback_detector: 'onnx' lazily creates one shared ONNX locator, skips it on 200 OK, and routes on 503
        let l2OnnxFactoryCalls = 0;
        let l2OnnxLocateCalls = 0;
        /** @type {Camera[]} */
        const l2OnnxCams = [];
        await initCameras(l2OnnxCams, {
          cameras: [
            {
              name: 'at20_http_onnx',
              mode: 'rtsp',
              rtsp_url: 'rtsp://127.0.0.1:8554/at20_http_onnx',
              mask_tracking: {
                detector: 'http',
                fallback_detector: 'onnx',
                miss_threshold: 2,
                settle_secs: 1,
                probe_interval_secs: 2,
              },
              privacy_masks: [
                {
                  id: 'living_tv',
                  target: 'tv',
                  approx_box: [0.5, 0.2, 0.3, 0.25],
                  cover: 'frost',
                },
              ],
            },
          ],
          loadCachedFrame: async () => makeLoadedSnapshot(Buffer.from(frameA)),
          renderCameraCards,
          maskDetectorUrl: 'http://127.0.0.1:8090/detect',
          maskDetectorToken: 'at20-l2-secret',
          maskDetectorTimeoutMs: 4000,
          createOnnxLocator: () => {
            l2OnnxFactoryCalls += 1;
            return {
              name: 'onnx',
              locate: async () => {
                l2OnnxLocateCalls += 1;
                return {
                  detector: 'onnx',
                  detections: [{target: 'tv', box: [0.38, 0.22, 0.3, 0.25], score: 0.89, detector: 'onnx'}],
                  durationMs: 2,
                  ok: true,
                };
              },
              shutdown: async () => {},
            };
          },
          createHttpLocator: (opts) =>
            new HttpMaskLocator({
              ...opts,
              encodeFrameToJpeg: async () => fakeJpeg,
              fetchFn: l2FetchFn,
            }),
        });
        assert.equal(l2OnnxFactoryCalls, 1);

        const l2OnnxTracker = l2OnnxCams[0].getPrivacyMasks();
        assert.ok(l2OnnxTracker);
        l2Phase = 'healthy';
        l2OnnxTracker.evaluateFrame(frameA, 930000);
        await l2OnnxTracker.runProbe(frameA, 931000);
        assert.equal(l2OnnxTracker.getActiveMasks()[0].detector, 'http');
        assert.deepEqual(l2OnnxTracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);
        assert.equal(l2OnnxLocateCalls, 0);

        l2OnnxTracker.evaluateFrame(framePanned, 932000);
        l2OnnxTracker.evaluateFrame(framePanned, 933000);
        l2Phase = 'http_503';
        await l2OnnxTracker.runProbe(framePanned, 935000);
        assert.equal(l2OnnxLocateCalls, 1);
        assert.equal(l2OnnxTracker.getActiveMasks()[0].detector, 'onnx');
        assert.deepEqual(l2OnnxTracker.getActiveMasks()[0].box, [0.38, 0.22, 0.3, 0.25]);

        await Promise.all([
          l2NoneTracker.waitForPendingSaves(),
          l2ShiftTracker.waitForPendingSaves(),
          l2OnnxTracker.waitForPendingSaves(),
        ]);
      } finally {
        log.warn = origWarn;
      }
    }
  );
});
