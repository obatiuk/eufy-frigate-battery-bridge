// Verify: IT-05 real loopback Layer 2 HTTP mask detector end-to-end with real FFmpeg JPEG encoding and fallbacks.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-05: real loopback 127.0.0.1:0 Layer 2 HTTP mask detector end-to-end with real FFmpeg JPEG
 * encoding, v1 JSON contract, Bearer auth, timeout/5xx fail-safe hold with lock-reference preservation and recovery
 * snap, and fallback_detector routing (src/detection/locators/http-locator.js).
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_CACHE_DIR} = require('../helpers/test-env');
const {W, H, FRAME, resolveCameraConfig} = require('../../src/infra/config');
const {log} = require('../../src/infra/logger');
const {initCameras, resetBridgeShutdownForTests} = require('../../src/app');
const {MASK_BOX_STATUSES} = require('../../src/detection/tracker');
const {HttpMaskLocator} = require('../../src/detection/locators/http-locator');

const LOOPBACK_TOKEN = 'it05-loopback-secret';
const WRONG_TOKEN = 'it05-wrong-secret';

/**
 * Builds a deterministic high-contrast 1280x720 YUV420p frame with distinct structural edges per scene variant.
 *
 * @param {number} variant - Scene index (`0` = initial room, `1` = panned room).
 * @returns {Buffer}
 */
function buildStructuredFrame(variant) {
  const ySize = W * H;
  const uvSize = (W >> 1) * (H >> 1);
  const buf = Buffer.alloc(FRAME);

  for (let y = 0; y < H; y++) {
    const rowOff = y * W;
    const bandY = Math.floor(y / 60);
    for (let x = 0; x < W; x++) {
      const bandX = Math.floor(x / 80);
      let luma;
      if (variant === 0) {
        luma = (bandX + bandY) % 2 === 0 ? 48 : 204;
        if (x >= 120 && x < 240 && y >= 140 && y < 380) {
          luma = 160;
        } else if (x >= 960 && x < 1120 && y >= 420 && y < 620) {
          luma = 96;
        }
      } else {
        luma = bandX % 3 === 0 ? 210 : 44;
      }
      buf[rowOff + x] = luma;
    }
  }
  buf.fill(110, ySize, ySize + uvSize);
  buf.fill(146, ySize + uvSize);
  return buf;
}

/**
 * Shifts a 1280x720 YUV420p frame horizontally by `shiftPx` pixels (positive shifts image right) to simulate a pan.
 *
 * @param {Buffer} src - Source 1280x720 YUV420p frame.
 * @param {number} shiftPx - Horizontal pixel shift (even integer).
 * @returns {Buffer}
 */
function shiftFrameHorizontal(src, shiftPx) {
  const out = Buffer.from(src);
  for (let y = 0; y < H; y++) {
    const rowOff = y * W;
    for (let x = 0; x < W; x++) {
      const srcX = Math.max(0, Math.min(W - 1, x - shiftPx));
      out[rowOff + x] = src[rowOff + srcX];
    }
  }
  return out;
}

/**
 * Reads a full UTF-8 HTTP request body from an IncomingMessage stream.
 *
 * @param {http.IncomingMessage} req - Incoming loopback HTTP request.
 * @returns {Promise<string>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.once('end', () => resolve(raw));
    req.once('error', reject);
  });
}

describe('Loopback Layer 2 HTTP Mask Detector Integration (src/detection/locators/http-locator.js)', () => {
  it(
    'IT-05: Loopback 127.0.0.1:0 Layer 2 HTTP Mask Detector, Auth, Outage Hold & Fallbacks ' +
      '(src/detection/locators/http-locator.js)',
    async () => {
      // Verify: real HttpMaskLocator + PrivacyMaskTracker over a real 127.0.0.1:0 loopback HTTP server with real
      // FFmpeg JPEG encoding, v1 JSON contract, Bearer auth verification, timeout/5xx fail-safe hold preserving lock
      // reference for clean recovery snap, and fallback_detector ('scene_shift' / 'onnx') routing.
      const cacheFiles = [
        path.join(TEST_CACHE_DIR, 'it05_http_none_privacy_masks.json'),
        path.join(TEST_CACHE_DIR, 'it05_http_shift_privacy_masks.json'),
        path.join(TEST_CACHE_DIR, 'it05_http_onnx_privacy_masks.json'),
        path.join(TEST_CACHE_DIR, 'it05_http_vlm_privacy_masks.json'),
      ];
      for (const file of cacheFiles) {
        fs.rmSync(file, {force: true});
      }

      /** @type {string[]} */
      const warnings = [];
      /** @type {string[]} */
      const recoveryInfos = [];
      const origWarn = log.warn;
      const origInfo = log.info;
      log.warn = (_scope, ...args) => warnings.push(args.join(' '));
      log.info = (_scope, ...args) => {
        const msg = args.join(' ');
        if (msg.includes('HTTP mask detector recovered')) {
          recoveryInfos.push(msg);
        }
      };

      /** @type {'healthy'|'timeout'|'http_503'|'recovered_pan'} */
      let serverMode = 'healthy';
      /** @type {Array<{
       *   method: string,
       *   url: string,
       *   headers: http.IncomingHttpHeaders,
       *   body: Record<string, unknown>,
       *   jpeg: Buffer,
       * }>} */
      const receivedRequests = [];
      /** @type {Array<{
       *   method: string,
       *   url: string,
       *   headers: http.IncomingHttpHeaders,
       *   body: Record<string, unknown>,
       *   imageDataUri: string,
       *   jpeg: Buffer,
       * }>} */
      const receivedVlmRequests = [];
      /** @type {Set<http.ServerResponse>} */
      const hungResponses = new Set();

      const server = http.createServer(async (req, res) => {
        const rawBody = await readRequestBody(req);
        const authHeader = req.headers.authorization || '';
        if (authHeader !== 'Bearer ' + LOOPBACK_TOKEN) {
          res.writeHead(401, {'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer'});
          res.end(JSON.stringify({error: 'unauthorized'}));
          return;
        }

        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawBody));
        if ((req.url || '').endsWith('/chat/completions')) {
          const messages = /** @type {Array<Record<string, unknown>>} */ (
            Array.isArray(parsed.messages) ? parsed.messages : []
          );
          const userContent = /** @type {Array<Record<string, unknown>>} */ (
            Array.isArray(messages[1]?.content) ? messages[1].content : []
          );
          const imagePart = /** @type {{ image_url?: { url?: string } }|undefined} */ (userContent[1]);
          const imageDataUri = String(imagePart?.image_url?.url || '');
          const base64Marker = 'data:image/jpeg;base64,';
          const jpeg = imageDataUri.startsWith(base64Marker)
            ? Buffer.from(imageDataUri.slice(base64Marker.length), 'base64')
            : Buffer.alloc(0);
          receivedVlmRequests.push({
            method: req.method || '',
            url: req.url || '',
            headers: req.headers,
            body: parsed,
            imageDataUri,
            jpeg,
          });
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      detections: [
                        {id: 0, bbox_2d: [640, 180, 1152, 540], score: 85},
                        {id: 'hallway_mirror', bbox_2d: [60, 120, 220, 560], score: 0.84},
                      ],
                    }),
                  },
                },
              ],
            })
          );
          return;
        }

        const jpeg = Buffer.from(String(parsed.image_jpeg_base64 || ''), 'base64');
        receivedRequests.push({
          method: req.method || '',
          url: req.url || '',
          headers: req.headers,
          body: parsed,
          jpeg,
        });

        if (serverMode === 'timeout') {
          hungResponses.add(res);
          res.once('close', () => hungResponses.delete(res));
          return;
        }

        if (serverMode === 'http_503') {
          res.writeHead(503, {'Content-Type': 'text/plain'});
          res.end('detector warming up');
          return;
        }

        const cameraName = String(parsed.camera || '');
        /** @type {Array<Record<string, unknown>>} */
        let detections = [];
        if (serverMode === 'healthy') {
          if (cameraName === 'it05_http_none') {
            detections = [
              {id: 'wall_tv', target: 'television screen', box: [0.5, 0.18, 0.32, 0.28], score: 0.91},
              {target: 'wall mirror', box: [0.06, 0.12, 0.16, 0.44], score: 0.84},
            ];
          } else if (cameraName === 'it05_http_shift') {
            detections = [{id: 'living_window', target: 'bedroom window', box: [0.25, 0.2, 0.2, 0.25], score: 0.88}];
          } else if (cameraName === 'it05_http_onnx') {
            detections = [{id: 'living_tv', target: 'tv', box: [0.5, 0.2, 0.3, 0.25], score: 0.9}];
          }
        } else if (serverMode === 'recovered_pan') {
          detections = [{id: 'wall_tv', target: 'television screen', box: [0.16, 0.22, 0.32, 0.28], score: 0.94}];
        }

        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({version: 1, model: 'loopback-mock-v1', inference_ms: 4, detections}));
      });

      await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
      const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      const detectorUrl = 'http://127.0.0.1:' + String(port) + '/detect';

      const frameA = buildStructuredFrame(0);
      const frameARef = Buffer.from(frameA);
      const framePanned = buildStructuredFrame(1);
      const frameShifted = shiftFrameHorizontal(frameA, 64);

      try {
        let onnxFallbackCalls = 0;
        /** @type {import('../../src/detection/locators/contract').NormalizedBox} */
        const onnxFallbackBox = Object.freeze([0.42, 0.2, 0.3, 0.25]);
        /** @type {import('../../src/domain/camera').Camera[]} */
        const cams = [];
        const noSnapshot = async () =>
          Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});

        const noneCamCfg = resolveCameraConfig({
          name: 'it05_http_none',
          rtsp_url: 'rtsp://127.0.0.1:8554/it05_http_none',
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
        });

        await initCameras(cams, {
          cameras: [
            noneCamCfg,
            resolveCameraConfig({
              name: 'it05_http_shift',
              rtsp_url: 'rtsp://127.0.0.1:8554/it05_http_shift',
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
            }),
            resolveCameraConfig({
              name: 'it05_http_onnx',
              rtsp_url: 'rtsp://127.0.0.1:8554/it05_http_onnx',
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
            }),
          ],
          loadCachedFrame: noSnapshot,
          createOnnxLocator: () => ({
            name: 'onnx',
            async locate() {
              onnxFallbackCalls += 1;
              return Object.freeze({
                detector: 'onnx',
                detections: Object.freeze([
                  Object.freeze({target: 'tv', box: onnxFallbackBox, score: 0.87, detector: 'onnx'}),
                ]),
                durationMs: 3,
                ok: true,
              });
            },
            async shutdown() {},
          }),
          maskDetectorUrl: detectorUrl,
          maskDetectorToken: LOOPBACK_TOKEN,
          maskDetectorTimeoutMs: 250,
        });

        const noneTracker = cams[0].getPrivacyMasks();
        const shiftTracker = cams[1].getPrivacyMasks();
        const onnxTracker = cams[2].getPrivacyMasks();
        assert.ok(noneTracker && shiftTracker && onnxTracker);

        // 1. Real FFmpeg JPEG encoding, v1 JSON wire contract, Bearer auth, and id + target-only locking
        noneTracker.evaluateFrame(frameA, 1000);
        const initRes = await noneTracker.runProbe(frameA, 2000);
        assert.equal(initRes.applied, true);
        assert.equal(frameA.equals(frameARef), true, 'Clean raw YUV420p frame must remain unmutated');
        assert.equal(receivedRequests.length, 1);

        const req0 = receivedRequests[0];
        assert.equal(req0.method, 'POST');
        assert.equal(req0.url, '/detect');
        assert.equal(req0.headers['content-type'], 'application/json');
        assert.equal(req0.headers.accept, 'application/json');
        assert.equal(req0.headers.authorization, 'Bearer ' + LOOPBACK_TOKEN);
        assert.equal(req0.body.version, 1);
        assert.equal(req0.body.camera, 'it05_http_none');
        assert.equal(req0.body.width, W);
        assert.equal(req0.body.height, H);
        assert.deepEqual(req0.body.targets, [
          {id: 'wall_tv', target: 'television screen', approx_box: [0.55, 0.15, 0.35, 0.35], min_confidence: 0.45},
          {id: 'hallway_mirror', target: 'wall mirror', approx_box: [0.05, 0.1, 0.18, 0.5], min_confidence: 0.4},
        ]);
        assert.ok(req0.jpeg.byteLength > 1000, 'Expected real FFmpeg-encoded JPEG payload');
        assert.equal(req0.jpeg[0], 0xff);
        assert.equal(req0.jpeg[1], 0xd8);
        assert.equal(req0.jpeg[req0.jpeg.byteLength - 2], 0xff);
        assert.equal(req0.jpeg[req0.jpeg.byteLength - 1], 0xd9);

        assert.equal(noneTracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
        assert.equal(noneTracker.getMaskStates()[1].status, MASK_BOX_STATUSES.LOCKED);
        assert.deepEqual(noneTracker.getActiveMasks()[0].box, [0.5, 0.18, 0.32, 0.28]);
        assert.deepEqual(noneTracker.getActiveMasks()[1].box, [0.06, 0.12, 0.16, 0.44]);
        assert.equal(warnings.length, 0);
        assert.equal(onnxFallbackCalls, 0);

        // 2. Bearer auth rejection (401) returns fail-safe {ok: false} and never leaks secret tokens into warnings
        const badAuthLocator = new HttpMaskLocator({
          url: detectorUrl,
          token: WRONG_TOKEN,
          timeoutMs: 250,
        });
        const badAuthRes = await badAuthLocator.locate({
          cameraName: 'it05_bad_auth',
          frame: frameA,
          width: W,
          height: H,
          masks: noneCamCfg.getPrivacyMasks(),
          lockedBoxes: new Map(),
          now: 2500,
        });
        assert.equal(badAuthRes.ok, false);
        assert.equal(badAuthRes.detector, 'http');
        assert.equal(badAuthRes.detections.length, 0);
        const badAuthError = String(badAuthRes.error || '');
        assert.equal(badAuthError.includes('HTTP 401'), true);
        assert.equal(
          badAuthError.includes(WRONG_TOKEN) || badAuthError.includes(LOOPBACK_TOKEN),
          false,
          'Auth error message must never leak raw Bearer tokens'
        );
        assert.equal(
          warnings.some((line) => line.includes(WRONG_TOKEN) || line.includes(LOOPBACK_TOKEN)),
          false,
          'Auth warnings must never leak raw Bearer tokens'
        );
        warnings.length = 0;

        // 3. Pan camera during timeout + 503 outage -> strict fail-safe hold preserving lock reference -> clean snap
        noneTracker.evaluateFrame(framePanned, 3000);
        noneTracker.evaluateFrame(framePanned, 4000);

        serverMode = 'timeout';
        await noneTracker.runProbe(framePanned, 6000);
        assert.equal(noneTracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
        assert.equal(noneTracker.getMaskStates()[0].missCount, 0);
        assert.deepEqual(noneTracker.getActiveMasks()[0].box, [0.5, 0.18, 0.32, 0.28]);

        serverMode = 'http_503';
        await noneTracker.runProbe(framePanned, 8000);
        assert.equal(noneTracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
        assert.equal(noneTracker.getMaskStates()[0].missCount, 0);
        assert.deepEqual(noneTracker.getActiveMasks()[0].box, [0.5, 0.18, 0.32, 0.28]);
        assert.equal(warnings.length, 1, 'Consecutive outage probes must emit strictly one episode-gated WARN');

        serverMode = 'recovered_pan';
        await noneTracker.runProbe(framePanned, 10000);
        assert.equal(recoveryInfos.length, 1, 'Recovery must emit one INFO log');
        assert.equal(noneTracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
        assert.deepEqual(
          noneTracker.getActiveMasks()[0].box,
          [0.16, 0.22, 0.32, 0.28],
          'Preserved lock reference across outage must snap directly to the recovered pan box'
        );
        assert.equal(noneTracker.getMaskStates()[1].status, MASK_BOX_STATUSES.GRACE);
        assert.equal(noneTracker.getMaskStates()[1].missCount, 1);

        // 4. fallback_detector: 'scene_shift' and 'onnx' stay on HTTP while healthy, then route on 503 outage
        serverMode = 'healthy';
        shiftTracker.evaluateFrame(frameA, 11000);
        await shiftTracker.runProbe(frameA, 12000);
        assert.equal(shiftTracker.getActiveMasks()[0].detector, 'http');
        assert.deepEqual(shiftTracker.getActiveMasks()[0].box, [0.25, 0.2, 0.2, 0.25]);

        onnxTracker.evaluateFrame(frameA, 11000);
        await onnxTracker.runProbe(frameA, 12000);
        assert.equal(onnxTracker.getActiveMasks()[0].detector, 'http');
        assert.deepEqual(onnxTracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);
        assert.equal(onnxFallbackCalls, 0, 'Healthy HTTP responses must not invoke ONNX fallback');

        // Trigger HTTP 503 outage -> scene_shift fallback anchors and tracks real +64px (+0.05) frame shift
        serverMode = 'http_503';
        await shiftTracker.runProbe(frameA, 14000);
        assert.equal(shiftTracker.getActiveMasks()[0].detector, 'scene_shift');
        assert.deepEqual(shiftTracker.getActiveMasks()[0].box, [0.25, 0.2, 0.2, 0.25]);

        shiftTracker.evaluateFrame(frameShifted, 15000);
        shiftTracker.evaluateFrame(frameShifted, 16000);
        await shiftTracker.runProbe(frameShifted, 18000);
        assert.equal(shiftTracker.getActiveMasks()[0].detector, 'scene_shift');
        const shiftedX = shiftTracker.getActiveMasks()[0].box[0];
        assert.ok(
          shiftedX > 0.28 && shiftedX < 0.32,
          'Expected scene_shift fallback to track +0.05 horizontal shift, got x=' + String(shiftedX)
        );

        // Trigger HTTP 503 outage on onnx-fallback camera -> delegates to shared ONNX locator and updates box
        onnxTracker.evaluateFrame(framePanned, 15000);
        onnxTracker.evaluateFrame(framePanned, 16000);
        await onnxTracker.runProbe(framePanned, 18000);
        assert.equal(onnxFallbackCalls, 1);
        assert.equal(onnxTracker.getActiveMasks()[0].detector, 'onnx');
        assert.deepEqual(onnxTracker.getActiveMasks()[0].box, [0.42, 0.2, 0.3, 0.25]);

        // 5. Direct OpenAI-compatible VLM mode (model set) over loopback HTTP + real FFmpeg JPEG encoding
        /** @type {import('../../src/domain/camera').Camera[]} */
        const vlmCams = [];
        await initCameras(vlmCams, {
          cameras: [
            resolveCameraConfig({
              name: 'it05_http_vlm',
              rtsp_url: 'rtsp://127.0.0.1:8554/it05_http_vlm',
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
                  approx_box: [0.48, 0.22, 0.42, 0.48],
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
            }),
          ],
          loadCachedFrame: noSnapshot,
          maskDetectorUrl: 'http://127.0.0.1:' + String(port) + '/v1',
          maskDetectorModel: 'qwen3-vl:8b',
          maskDetectorToken: LOOPBACK_TOKEN,
          maskDetectorTimeoutMs: 500,
        });

        const vlmTracker = vlmCams[0].getPrivacyMasks();
        assert.ok(vlmTracker);
        vlmTracker.evaluateFrame(frameA, 20000);
        const vlmRes = await vlmTracker.runProbe(frameA, 21000);
        assert.equal(vlmRes.applied, true);
        assert.equal(receivedVlmRequests.length, 1);

        const vlmReq = receivedVlmRequests[0];
        assert.equal(vlmReq.method, 'POST');
        assert.equal(vlmReq.url.endsWith('/chat/completions'), true);
        assert.equal(vlmReq.headers.authorization, 'Bearer ' + LOOPBACK_TOKEN);
        assert.equal(vlmReq.body.model, 'qwen3-vl:8b');
        assert.equal(vlmReq.body.temperature, 0);
        assert.equal(vlmReq.body.max_tokens, 512);
        assert.equal(vlmReq.body.reasoning_effort, 'none');
        assert.deepEqual(vlmReq.body.response_format, {type: 'json_object'});
        assert.equal(vlmReq.imageDataUri.startsWith('data:image/jpeg;base64,'), true);
        assert.ok(vlmReq.jpeg.byteLength > 1000, 'Expected real FFmpeg-encoded JPEG in OpenAI VLM data URI');
        assert.equal(vlmReq.jpeg[0], 0xff);
        assert.equal(vlmReq.jpeg[1], 0xd8);
        assert.equal(vlmReq.jpeg[vlmReq.jpeg.byteLength - 2], 0xff);
        assert.equal(vlmReq.jpeg[vlmReq.jpeg.byteLength - 1], 0xd9);

        assert.equal(vlmTracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
        assert.equal(vlmTracker.getMaskStates()[1].status, MASK_BOX_STATUSES.LOCKED);
        assert.deepEqual(vlmTracker.getActiveMasks()[0].box, [0.5, 0.25, 0.4, 0.5]);
        assert.equal(vlmTracker.getActiveMasks()[0].score, 0.85);
        assert.deepEqual(vlmTracker.getActiveMasks()[1].box, [0.06, 0.12, 0.16, 0.44]);
        assert.equal(vlmTracker.getActiveMasks()[1].score, 0.84);

        await Promise.all([
          noneTracker.waitForPendingSaves(),
          shiftTracker.waitForPendingSaves(),
          onnxTracker.waitForPendingSaves(),
          vlmTracker.waitForPendingSaves(),
        ]);
      } finally {
        log.warn = origWarn;
        log.info = origInfo;
        resetBridgeShutdownForTests();
        for (const res of hungResponses) {
          res.destroy();
        }
        hungResponses.clear();
        server.closeAllConnections();
        await /** @type {Promise<void>} */ (new Promise((resolve) => server.close(() => resolve())));
        for (const file of cacheFiles) {
          fs.rmSync(file, {force: true});
        }
      }
    }
  );
});
