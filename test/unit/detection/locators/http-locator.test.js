// Verify: Experimental Layer 2 external HTTP and OpenAI VLM privacy-mask locator, JPEG encoding,
// Bearer auth, fail-safe outage handling, and fallback routing in src/detection/locators/http-locator.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Layer 2 external HTTP privacy-mask locator backend: v1 JSON request serialization,
 * Bearer auth header, AbortSignal timeout, response parsing/validation, episode-gated outage
 * logging with recovery reset, fail-safe hold in PrivacyMaskTracker, and optional fallback
 * delegation (src/detection/locators/http-locator.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {withFreshSrcModules, isModuleCached} = require('../../../helpers/fresh-modules');
const {resolveCameraConfig} = require('../../../../src/infra/config');
const {log} = require('../../../../src/infra/logger');
const {MASK_BOX_STATUSES, PrivacyMaskTracker} = require('../../../../src/detection/tracker');
const {matchDetectionsForMask} = require('../../../../src/detection/mask-matching');
const {SceneShiftMaskLocator, MaskLocatorRegistry} = require('../../../../src/detection/locators/locators');
const {
  HTTP_CONTRACT_VERSION,
  DEFAULT_HTTP_DETECTOR_TIMEOUT_MS,
  HttpMaskLocator,
} = require('../../../../src/detection/locators/http-locator');

const TEST_W = 320;
const TEST_H = 180;
const TEST_YUV_BYTES = (TEST_W * TEST_H * 3) / 2;
const FAKE_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

/**
 * Generates a deterministic textured YUV420p frame with optional distinct variant for pose-change tests.
 *
 * @param {number} [variant=0] - Pattern variant (`0` = room A, `1` = panned room B).
 * @returns {Uint8Array}
 */
function createTestYuvFrame(variant = 0) {
  const buf = new Uint8Array(TEST_YUV_BYTES);
  const ySize = TEST_W * TEST_H;
  buf.fill(128, ySize);
  for (let y = 0; y < TEST_H; y++) {
    const row = y * TEST_W;
    for (let x = 0; x < TEST_W; x++) {
      const val =
        variant === 0
          ? (((x >> 4) + (y >> 4)) % 2 === 0 ? 50 : 195) + (x % 32 < 8 ? 20 : 0)
          : (((x >> 3) + (y >> 5)) % 2 === 0 ? 190 : 45) + (y % 24 < 6 ? 25 : 0);
      buf[row + x] = Math.max(16, Math.min(235, val));
    }
  }
  return buf;
}

/**
 * Builds a minimal Fetch Response stub for unit testing.
 *
 * @param {{ ok: boolean, status: number, json?: () => Promise<unknown>, text?: () => Promise<string> }} opts
 * @returns {Response}
 */
function createMockResponse(opts) {
  return /** @type {Response} */ (/** @type {unknown} */ (opts));
}

/**
 * Builds a sample `MaskLocateRequest` with one boxed mask and one unboxed mask.
 *
 * @param {Uint8Array} [frame] - Optional clean YUV420p frame.
 * @returns {import('../../../../src/detection/locators/contract').MaskLocateRequest}
 */
function createSampleLocateRequest(frame = createTestYuvFrame(0)) {
  const camCfg = resolveCameraConfig({
    name: 'playroom_cam',
    rtsp_url: 'rtsp://192.0.2.21:554/live0',
    privacy_masks: [
      {id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35], min_confidence: 0.45},
      {id: 'hallway_laptop', target: 'laptop', min_confidence: 0.4},
    ],
  });
  return Object.freeze({
    cameraName: camCfg.getName(),
    frame,
    width: TEST_W,
    height: TEST_H,
    masks: camCfg.getPrivacyMasks(),
    lockedBoxes: new Map(),
    now: 10000,
  });
}

describe('Layer 2 HttpMaskLocator (src/detection/locators/http-locator.js)', () => {
  it('serializes v1 JSON contract with base64 JPEG, optional Bearer auth, and AbortSignal timeout', async () => {
    // Verify: HttpMaskLocator encodes clean YUV420p frames to JPEG, POSTs the v1 JSON contract with optional
    // Authorization Bearer header and AbortSignal, and skips encoding/fetch on empty masks or invalid frame sizes.
    assert.equal(HTTP_CONTRACT_VERSION, 1);
    assert.equal(DEFAULT_HTTP_DETECTOR_TIMEOUT_MS, 5000);

    /** @type {Array<{ url: unknown, init: RequestInit|undefined }>} */
    const calls = [];
    let encodeCount = 0;
    /** @type {Buffer|null} */
    let encodedFrameRef = null;

    const frame = createTestYuvFrame(0);
    const frameSnapshot = Buffer.from(frame);

    const locatorWithAuth = new HttpMaskLocator({
      url: 'http://192.0.2.80:8090/detect',
      token: 'secret-detector-token',
      timeoutMs: 3500,
      encodeFrameToJpeg: async (buf) => {
        encodeCount += 1;
        encodedFrameRef = buf;
        return FAKE_JPEG_BYTES;
      },
      fetchFn: async (url, init) => {
        calls.push({url, init});
        return createMockResponse({
          ok: true,
          status: 200,
          json: async () => ({version: 1, model: 'yolov8s-worldv2', inference_ms: 42, detections: []}),
        });
      },
    });

    assert.equal(locatorWithAuth.name, 'http');

    const req = createSampleLocateRequest(frame);
    const res = await locatorWithAuth.locate(req);

    assert.equal(res.ok, true);
    assert.equal(res.detector, 'http');
    assert.equal(res.detections.length, 0);
    assert.equal(encodeCount, 1);
    assert.ok(Buffer.isBuffer(encodedFrameRef));
    assert.notEqual(encodedFrameRef, frame);
    assert.deepEqual(Buffer.from(frame), frameSnapshot);
    assert.equal(calls.length, 1);

    const firstCall = calls[0];
    assert.equal(firstCall.url, 'http://192.0.2.80:8090/detect');
    assert.equal(firstCall.init?.method, 'POST');
    assert.ok(firstCall.init?.signal instanceof AbortSignal);
    const headers = /** @type {Record<string, string>} */ (firstCall.init?.headers);
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers.Accept, 'application/json');
    assert.equal(headers.Authorization, 'Bearer secret-detector-token');

    const parsedBody = JSON.parse(String(firstCall.init?.body || '{}'));
    assert.deepEqual(parsedBody, {
      version: 1,
      camera: 'playroom_cam',
      width: TEST_W,
      height: TEST_H,
      image_jpeg_base64: FAKE_JPEG_BYTES.toString('base64'),
      targets: [
        {id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35], min_confidence: 0.45},
        {id: 'hallway_laptop', target: 'laptop', approx_box: null, min_confidence: 0.4},
      ],
    });

    // Without token: Authorization header must be omitted completely
    /** @type {Record<string, string>|null} */
    let unauthHeaders = null;
    const locatorNoAuth = new HttpMaskLocator({
      url: 'http://192.0.2.80:8090/detect',
      token: '   ',
      encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
      fetchFn: async (_url, init) => {
        unauthHeaders = /** @type {Record<string, string>} */ (init?.headers || {});
        return createMockResponse({
          ok: true,
          status: 200,
          json: async () => ({version: 1, detections: []}),
        });
      },
    });
    const noAuthRes = await locatorNoAuth.locate(req);
    assert.equal(noAuthRes.ok, true);
    assert.equal(Object.hasOwn(unauthHeaders || {}, 'Authorization'), false);

    // Empty masks and invalid frame size must short-circuit without calling encoder or fetch
    const emptyMasksRes = await locatorWithAuth.locate({...req, masks: []});
    assert.equal(emptyMasksRes.ok, true);
    assert.equal(emptyMasksRes.detections.length, 0);
    assert.equal(encodeCount, 1);
    assert.equal(calls.length, 1);

    const badFrameRes = await locatorWithAuth.locate({...req, frame: new Uint8Array(16)});
    assert.equal(badFrameRes.ok, false);
    assert.equal(badFrameRes.detections.length, 0);
    assert.equal(encodeCount, 1);
    assert.equal(calls.length, 1);
  });

  it('parses 200 OK detections (with and without id) into frozen entries and rejects malformed payloads', async () => {
    // Verify: Valid 200 OK payloads parse id-bound and target-only detections into frozen MaskDetection tuples,
    // clamp tiny edge overhangs, and reject malformed JSON/schema/box/score payloads cleanly.
    const req = createSampleLocateRequest();
    const validLocator = new HttpMaskLocator({
      url: 'http://192.0.2.81:8090/detect',
      encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
      fetchFn: async () =>
        createMockResponse({
          ok: true,
          status: 200,
          json: async () => ({
            version: 1,
            model: 'yolov8s-worldv2',
            inference_ms: 84,
            detections: [
              {id: 'wall_tv', target: 'TV', box: [0.541, 0.162, 0.338, 0.326], score: 0.89},
              {target: '  Laptop  ', box: [-0.01, 0.2, 0.25, 0.3], score: 0.76},
            ],
          }),
        }),
    });

    const validRes = await validLocator.locate(req);
    assert.equal(validRes.ok, true);
    assert.equal(validRes.detector, 'http');
    assert.equal(Object.isFrozen(validRes), true);
    assert.equal(Object.isFrozen(validRes.detections), true);
    assert.equal(validRes.detections.length, 2);

    const detWithId = validRes.detections[0];
    assert.equal(Object.isFrozen(detWithId), true);
    assert.equal(Object.isFrozen(detWithId.box), true);
    assert.deepEqual(detWithId, {
      id: 'wall_tv',
      target: 'tv',
      box: [0.541, 0.162, 0.338, 0.326],
      score: 0.89,
      detector: 'http',
    });

    const detWithoutId = validRes.detections[1];
    assert.equal(Object.isFrozen(detWithoutId), true);
    assert.equal(Object.isFrozen(detWithoutId.box), true);
    assert.equal(Object.hasOwn(detWithoutId, 'id'), false);
    assert.equal(detWithoutId.target, 'laptop');
    assert.equal(detWithoutId.score, 0.76);
    assert.equal(detWithoutId.detector, 'http');
    assert.equal(detWithoutId.box[0], 0);
    assert.equal(detWithoutId.box[1], 0.2);
    assert.ok(Math.abs(detWithoutId.box[2] - 0.24) < 1e-9);
    assert.equal(detWithoutId.box[3], 0.3);

    // Confirm PrivacyMaskTracker's matcher binds both id-tagged and target-only detections cleanly
    assert.equal(matchDetectionsForMask(req.masks[0], validRes.detections).length, 1);
    assert.equal(matchDetectionsForMask(req.masks[1], validRes.detections).length, 1);

    // Malformed payloads must be rejected cleanly with ok: false
    /** @type {Array<{ label: string, json: () => Promise<unknown> }>} */
    const malformedCases = [
      {
        label: 'invalid JSON syntax',
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      },
      {label: 'null body', json: async () => null},
      {label: 'array body', json: async () => []},
      {label: 'missing detections array', json: async () => ({version: 1})},
      {label: 'non-array detections', json: async () => ({version: 1, detections: 'bad'})},
      {label: 'unsupported version', json: async () => ({version: 2, detections: []})},
      {
        label: 'detection missing id and target',
        json: async () => ({version: 1, detections: [{box: [0.1, 0.1, 0.2, 0.2], score: 0.8}]}),
      },
      {
        label: 'out-of-range score',
        json: async () => ({version: 1, detections: [{target: 'tv', box: [0.1, 0.1, 0.2, 0.2], score: 1.5}]}),
      },
      {
        label: 'pixel-space box instead of normalized [0..1]',
        json: async () => ({version: 1, detections: [{target: 'tv', box: [0, 0, 1280, 720], score: 0.9}]}),
      },
      {
        label: 'degenerate zero-width box',
        json: async () => ({version: 1, detections: [{target: 'tv', box: [0.1, 0.1, 0, 0.2], score: 0.9}]}),
      },
      {
        label: 'NaN coordinate',
        json: async () => ({version: 1, detections: [{target: 'tv', box: [Number.NaN, 0.1, 0.2, 0.2], score: 0.9}]}),
      },
    ];

    const origWarn = log.warn;
    log.warn = () => {};
    try {
      for (const testCase of malformedCases) {
        const badLocator = new HttpMaskLocator({
          url: 'http://192.0.2.81:8090/detect',
          encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
          fetchFn: async () => createMockResponse({ok: true, status: 200, json: testCase.json}),
        });
        const badRes = await badLocator.locate(req);
        assert.equal(badRes.ok, false, 'Expected malformed payload rejection for: ' + testCase.label);
        assert.equal(badRes.detections.length, 0);
        assert.equal(typeof badRes.error, 'string');
      }
    } finally {
      log.warn = origWarn;
    }
  });

  it('episode-gates outage warnings, holds locked boxes fail-safe across outages, and resets on recovery', async () => {
    // Verify: Timeout, network error, and HTTP 5xx log strictly one episode-gated WARN (never leaking token),
    // hold existing locked boxes in PrivacyMaskTracker across pose changes, and re-arm warnings after 200 OK recovery.
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const infos = [];
    const origWarn = log.warn;
    const origInfo = log.info;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    log.info = (_scope, ...args) => {
      const msg = args.join(' ');
      if (msg.includes('HTTP mask detector')) {
        infos.push(msg);
      }
    };

    let phase = 'healthy_initial';
    const httpLocator = new HttpMaskLocator({
      url: 'http://192.0.2.82:8090/detect',
      token: 'super-secret-bearer-token',
      timeoutMs: 2500,
      encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
      fetchFn: async () => {
        if (phase === 'healthy_initial') {
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              detections: [{id: 'wall_tv', target: 'tv', box: [0.5, 0.15, 0.32, 0.3], score: 0.91}],
            }),
          });
        }
        if (phase === 'timeout') {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        if (phase === 'http_503') {
          return createMockResponse({
            ok: false,
            status: 503,
            text: async () => 'detector warming up',
          });
        }
        if (phase === 'network_err') {
          throw new Error('connect ECONNREFUSED 192.0.2.82:8090');
        }
        if (phase === 'recovered') {
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              detections: [{id: 'wall_tv', target: 'tv', box: [0.48, 0.16, 0.32, 0.3], score: 0.93}],
            }),
          });
        }
        return createMockResponse({
          ok: false,
          status: 500,
          text: async () => 'internal worker crash',
        });
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'nursery_cam',
      rtsp_url: 'rtsp://192.0.2.22:554/live0',
      mask_tracking: {miss_threshold: 2, settle_secs: 1, probe_interval_secs: 2},
      privacy_masks: [{id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35]}],
    });
    // Wire httpLocator into the registry for this camera's dynamic detector group
    const registry = new MaskLocatorRegistry().register(camCfg.getPrivacyMasks()[0].detector, httpLocator);
    const tracker = new PrivacyMaskTracker(camCfg, {locators: registry, cacheDir: '', width: TEST_W, height: TEST_H});

    const frameA = createTestYuvFrame(0);
    const frameB = createTestYuvFrame(1);

    try {
      // 1. Initial healthy probe locks the box silently (no WARN, no recovery INFO)
      tracker.evaluateFrame(frameA, 1000);
      await tracker.runProbe(frameA, 2000);
      assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.15, 0.32, 0.3]);
      assert.equal(warnings.length, 0);
      assert.equal(infos.length, 0);

      // Simulate confirmed background pose change so zero-detection probes would normally clear after miss_threshold=2
      tracker.evaluateFrame(frameB, 3000);
      tracker.evaluateFrame(frameB, 4000);

      // 2. Outage episode: timeout -> HTTP 503 -> ECONNREFUSED (3 probes > miss_threshold=2)
      phase = 'timeout';
      await tracker.runProbe(frameB, 6000);
      phase = 'http_503';
      await tracker.runProbe(frameB, 8000);
      phase = 'network_err';
      await tracker.runProbe(frameB, 10000);

      // Strictly ONE episode-gated WARN across all 3 consecutive failures, with zero token leakage
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('super-secret-bearer-token'), false);

      // Fail-safe hold: locked box is preserved untouched with missCount === 0
      assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
      assert.equal(tracker.getMaskStates()[0].missCount, 0);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.15, 0.32, 0.3]);

      // 3. Recovery: 200 OK updates the box, logs recovery once, and resets the episode gate
      phase = 'recovered';
      await tracker.runProbe(frameB, 12000);
      assert.equal(infos.length, 1);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.48, 0.16, 0.32, 0.3]);

      // Subsequent steady-state healthy probe emits no extra recovery INFO
      await tracker.runProbe(frameB, 14000);
      assert.equal(infos.length, 1);

      // 4. New outage after recovery emits a fresh WARN
      phase = 'http_500';
      await tracker.runProbe(frameB, 16000);
      assert.equal(warnings.length, 2);
      assert.equal(warnings[1].includes('HTTP 500'), true);
      assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    } finally {
      log.warn = origWarn;
      log.info = origInfo;
    }
  });

  it('delegates to optional fallbackLocator (onnx or scene_shift) on failure and holds when none is set', async () => {
    // Verify: fallback_detector='none' (default) returns fail-safe {ok: false}; configured onnx or scene_shift
    // fallback is skipped on HTTP success, delegated on HTTP outage, and safely handled if fallback throws.
    const req = createSampleLocateRequest();
    const origWarn = log.warn;
    log.warn = () => {};

    try {
      // 1. Default (none): HTTP outage returns fail-safe {ok: false}
      const noFallbackLocator = new HttpMaskLocator({
        url: 'http://192.0.2.83:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async () => createMockResponse({ok: false, status: 502, text: async () => 'bad gateway'}),
      });
      const holdRes = await noFallbackLocator.locate(req);
      assert.equal(holdRes.ok, false);
      assert.equal(holdRes.detector, 'http');
      assert.equal(holdRes.detections.length, 0);

      // 2. ONNX fallback: skipped on 200 OK, delegated on HTTP outage
      let onnxCalls = 0;
      let onnxResetArg = '';
      /** @type {import('../../../../src/detection/locators/contract').NormalizedBox} */
      const onnxBox = Object.freeze([0.52, 0.14, 0.34, 0.33]);
      /** @type {import('../../../../src/detection/locators/contract').MaskLocatorBackend} */
      const onnxStub = {
        name: 'onnx',
        async locate() {
          onnxCalls += 1;
          return Object.freeze({
            detector: 'onnx',
            detections: Object.freeze([
              Object.freeze({
                target: 'tv',
                box: onnxBox,
                score: 0.82,
                detector: 'onnx',
              }),
            ]),
            durationMs: 18,
            ok: true,
          });
        },
        reset(cameraName) {
          onnxResetArg = String(cameraName || '');
        },
      };

      let shouldFail = false;
      const withOnnxFallback = new HttpMaskLocator({
        url: 'http://192.0.2.83:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fallbackLocator: onnxStub,
        fetchFn: async () => {
          if (shouldFail) {
            throw new Error('connect ETIMEDOUT');
          }
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              detections: [{id: 'wall_tv', target: 'tv', box: [0.55, 0.15, 0.35, 0.35], score: 0.9}],
            }),
          });
        },
      });

      const okRes = await withOnnxFallback.locate(req);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.detector, 'http');
      assert.equal(onnxCalls, 0);

      shouldFail = true;
      const onnxRes = await withOnnxFallback.locate(req);
      assert.equal(onnxRes.ok, true);
      assert.equal(onnxRes.detector, 'onnx');
      assert.equal(onnxRes.detections.length, 1);
      assert.equal(onnxRes.detections[0].detector, 'onnx');
      assert.equal(onnxCalls, 1);

      withOnnxFallback.reset('playroom_cam');
      assert.equal(onnxResetArg, 'playroom_cam');

      // 3. SceneShiftMaskLocator fallback on JPEG encode failure or missing URL
      const sceneShift = new SceneShiftMaskLocator();
      const withSceneShiftFallback = new HttpMaskLocator({
        url: '',
        encodeFrameToJpeg: async () => null,
        fallbackLocator: sceneShift,
      });
      const shiftRes = await withSceneShiftFallback.locate(req);
      assert.equal(shiftRes.ok, true);
      assert.equal(shiftRes.detector, 'scene_shift');
      assert.equal(shiftRes.detections.length, 1);
      assert.equal(shiftRes.detections[0].id, 'wall_tv');
      assert.deepEqual(shiftRes.detections[0].box, [0.55, 0.15, 0.35, 0.35]);

      // 4. Throwing fallback locator is caught cleanly and returns fail-safe {ok: false}
      const throwingFallback = new HttpMaskLocator({
        url: 'http://192.0.2.83:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async () => createMockResponse({ok: false, status: 503, text: async () => 'down'}),
        fallbackLocator: {
          name: 'onnx',
          async locate() {
            throw new Error('worker crashed');
          },
        },
      });
      const fbFailRes = await throwingFallback.locate(req);
      assert.equal(fbFailRes.ok, false);
      assert.equal(fbFailRes.detector, 'http');
      assert.equal(fbFailRes.detections.length, 0);
      assert.equal(String(fbFailRes.error || '').includes('worker crashed'), true);
    } finally {
      log.warn = origWarn;
    }
  });

  it('calls OpenAI /chat/completions directly when model is set, parses bbox_2d and logs probes', async () => {
    // Verify: setting `model` switches HttpMaskLocator to direct OpenAI-compatible VLM mode
    // (/chat/completions URL normalization, bbox_2d 0..1000 & normalized box parsing, markdown fence stripping,
    // malformed-entry drop tolerance, and structured per-probe INFO logging on both OpenAI and v1 modes).
    const req = createSampleLocateRequest();
    /** @type {Array<{ url: unknown, init: RequestInit|undefined }>} */
    const calls = [];
    /** @type {string[]} */
    const infoLogs = [];
    const origInfo = log.info;
    const origWarn = log.warn;
    log.info = (_scope, msg) => infoLogs.push(String(msg));
    log.warn = () => {};

    try {
      const vlmLocator = new HttpMaskLocator({
        url: 'http://192.0.2.30:11434/v1/',
        model: 'qwen3-vl:8b',
        token: 'vlm-secret',
        timeoutMs: 15000,
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async (url, init) => {
          calls.push({url, init});
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    content:
                      '```json\n' +
                      JSON.stringify({
                        detections: [
                          {id: 'wall_tv', bbox_2d: [540, 160, 880, 490], score: 0.91},
                          {target: 'Laptop', box: [0.1, 0.2, 0.25, 0.3]},
                          {id: 'broken', bbox_2d: [900, 900, 100, 100], score: 0.9},
                        ],
                      }) +
                      '\n```',
                  },
                },
              ],
            }),
          });
        },
      });

      const res = await vlmLocator.locate(req);
      assert.equal(res.ok, true);
      assert.equal(res.detector, 'http');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'http://192.0.2.30:11434/v1/chat/completions');
      const headers = /** @type {Record<string, string>} */ (calls[0].init?.headers);
      assert.equal(headers.Authorization, 'Bearer vlm-secret');

      const body = JSON.parse(String(calls[0].init?.body || '{}'));
      assert.equal(body.model, 'qwen3-vl:8b');
      assert.equal(body.temperature, 0);
      assert.equal(body.max_tokens, 512);
      assert.equal(body.reasoning_effort, 'none');
      assert.deepEqual(body.response_format, {type: 'json_object'});
      assert.equal(Array.isArray(body.messages), true);
      assert.equal(body.messages.length, 2);
      const userParts = body.messages[1].content;
      assert.equal(userParts[1].image_url.url, 'data:image/jpeg;base64,' + FAKE_JPEG_BYTES.toString('base64'));
      assert.equal(String(userParts[0].text).includes('[550,150,900,500]'), true);

      assert.equal(res.detections.length, 2);
      assert.deepEqual(res.detections[0], {
        id: 'wall_tv',
        target: 'tv',
        box: [0.54, 0.16, 0.34, 0.33],
        score: 0.91,
        detector: 'http',
      });
      assert.deepEqual(res.detections[1], {
        target: 'laptop',
        box: [0.1, 0.2, 0.25, 0.3],
        score: 0.8,
        detector: 'http',
      });

      assert.equal(
        infoLogs.some(
          (line) =>
            line.includes('mode=openai') &&
            line.includes('model=qwen3-vl:8b') &&
            line.includes('wall_tv=[0.540,0.160,0.340,0.330]@0.91') &&
            line.includes('dropped=1')
        ),
        true
      );

      // URL ending in /chat/completions must not double-append; pixel bbox_2d (> 1000) converts via width/height,
      // and out-of-range VLM scores (< 0 or > 100) are dropped instead of clamped.
      let secondUrl = '';
      const pixelLocator = new HttpMaskLocator({
        url: 'http://192.0.2.30:11434/v1/chat/completions',
        model: 'qwen2.5vl:7b',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async (url) => {
          secondUrl = String(url);
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      detections: [
                        {id: 0, bbox_2d: [640, 180, 1152, 540], score: 85},
                        {id: 'hallway_laptop', bbox_2d: [100, 200, 300, 400], score: -0.2},
                        {id: 'hallway_laptop', bbox_2d: [100, 200, 300, 400], score: 150},
                      ],
                    }),
                  },
                },
              ],
            }),
          });
        },
      });
      const pixelRes = await pixelLocator.locate({
        ...req,
        width: 1280,
        height: 720,
        frame: new Uint8Array((1280 * 720 * 3) / 2),
      });
      assert.equal(secondUrl, 'http://192.0.2.30:11434/v1/chat/completions');
      assert.equal(pixelRes.ok, true);
      assert.equal(pixelRes.detections.length, 1);
      assert.deepEqual(pixelRes.detections[0], {
        id: 'wall_tv',
        target: 'tv',
        box: [0.5, 0.25, 0.4, 0.5],
        score: 0.85,
        detector: 'http',
      });
      assert.equal(
        infoLogs.some((line) => line.includes('model=qwen2.5vl:7b') && line.includes('dropped=2')),
        true
      );

      // Invalid JSON from upstream VLM fails safely so existing masks hold
      const badVlmLocator = new HttpMaskLocator({
        url: 'http://192.0.2.30:11434/v1',
        model: 'qwen3-vl:8b',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async () =>
          createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({choices: [{message: {content: 'I cannot see any TV here.'}}]}),
          }),
      });
      const badRes = await badVlmLocator.locate(req);
      assert.equal(badRes.ok, false);
      assert.equal(badRes.detections.length, 0);
    } finally {
      log.info = origInfo;
      log.warn = origWarn;
    }
  });

  it('rebases scene_shift fallback reference on successful HTTP probes after pan and recovery', async () => {
    // Verify: after outage #1 on room A -> pan to room B -> HTTP 200 recovery with moved id-bound and target-only
    // boxes -> outage #2 on shifted room B, scene_shift fallback tracks from room B's confirmed boxes and retains
    // prior lockedBoxes for unmatched sibling masks.
    const width = 384;
    const height = 216;
    const ySize = width * height;
    /**
     * Builds an asymmetric non-periodic synthetic room frame shifted by `(shiftX, shiftY)`.
     *
     * @param {number} variant - Room landmark layout (`0` = room A, `1` = panned room B).
     * @param {number} [shiftX=0] - Horizontal pixel shift.
     * @param {number} [shiftY=0] - Vertical pixel shift.
     * @returns {Uint8Array}
     */
    const buildRoomFrame = (variant, shiftX = 0, shiftY = 0) => {
      const buf = new Uint8Array((ySize * 3) / 2);
      buf.fill(128, ySize);
      const rects =
        variant === 0
          ? [
              [20, 15, 70, 150, 195],
              [110, 30, 50, 90, 45],
              [180, 120, 95, 70, 210],
              [295, 25, 65, 110, 50],
              [25, 175, 130, 28, 170],
            ]
          : [
              [15, 20, 140, 32, 220],
              [210, 15, 65, 130, 40],
              [35, 95, 85, 85, 205],
              [145, 140, 195, 48, 52],
              [295, 60, 70, 60, 215],
            ];
      for (let y = 0; y < height; y++) {
        const wy = y - shiftY;
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
          const wx = x - shiftX;
          let val = 110 + ((wx >> 4) + (wy >> 4)) * 2;
          for (const r of rects) {
            if (wx >= r[0] && wx < r[0] + r[2] && wy >= r[1] && wy < r[1] + r[3]) {
              val = r[4];
            }
          }
          buf[rowOff + x] = Math.max(16, Math.min(235, val));
        }
      }
      return buf;
    };

    const camCfg = resolveCameraConfig({
      name: 'rebase_pan_cam',
      rtsp_url: 'rtsp://192.0.2.23:554/live0',
      mask_tracking: {detector: 'http', fallback_detector: 'scene_shift'},
      privacy_masks: [
        {id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35], min_confidence: 0.45},
        {id: 'hallway_laptop', target: 'laptop', min_confidence: 0.4},
        {id: 'wall_sign', target: 'region', detector: 'scene_shift', approx_box: [0.72, 0.65, 0.14, 0.16]},
      ],
    });
    const httpMasks = camCfg.getPrivacyMasks().filter((m) => m.detector === 'http');
    const signMask = camCfg.getPrivacyMasks().filter((m) => m.id === 'wall_sign');
    const sceneShift = new SceneShiftMaskLocator();
    let httpUp = false;

    const origWarn = log.warn;
    const origInfo = log.info;
    log.warn = () => {};
    log.info = () => {};
    try {
      const locator = new HttpMaskLocator({
        url: 'http://192.0.2.84:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fallbackLocator: sceneShift,
        fetchFn: async () => {
          if (!httpUp) {
            return createMockResponse({ok: false, status: 503, text: async () => 'outage'});
          }
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              detections: [
                {id: 'wall_tv', target: 'tv', box: [0.12, 0.22, 0.28, 0.3], score: 0.92},
                {target: 'laptop', box: [0.62, 0.45, 0.18, 0.2], score: 0.84},
              ],
            }),
          });
        },
      });

      const frameA = buildRoomFrame(0, 0, 0);
      const frameB = buildRoomFrame(1, 0, 0);
      const frameBShifted = buildRoomFrame(1, 24, 12);
      const siblingBox = Object.freeze(/** @type {[number, number, number, number]} */ ([0.7, 0.62, 0.14, 0.16]));

      // 1. Outage #1 on room A seeds scene_shift with stale room A reference and wall_tv approx_box
      const outage1 = await locator.locate({
        cameraName: camCfg.getName(),
        frame: frameA,
        width,
        height,
        masks: httpMasks,
        lockedBoxes: new Map([['wall_sign', Object.freeze([siblingBox])]]),
        now: 1000,
      });
      assert.equal(outage1.ok, true);
      assert.equal(outage1.detector, 'scene_shift');
      assert.equal(outage1.detections.length, 1);
      assert.deepEqual(outage1.detections[0].box, [0.55, 0.15, 0.35, 0.35]);

      // 2. Pan to room B and recover over HTTP 200 -> must rebase scene_shift onto room B and confirmed boxes
      httpUp = true;
      const recovered = await locator.locate({
        cameraName: camCfg.getName(),
        frame: frameB,
        width,
        height,
        masks: httpMasks,
        lockedBoxes: new Map([['wall_sign', Object.freeze([siblingBox])]]),
        now: 3000,
      });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.detector, 'http');
      assert.equal(recovered.detections.length, 2);

      // 3. Outage #2 on shifted room B (+24px, +12px => +0.0625, +0.0556) tracks from room B's confirmed boxes
      httpUp = false;
      const outage2 = await locator.locate({
        cameraName: camCfg.getName(),
        frame: frameBShifted,
        width,
        height,
        masks: httpMasks,
        lockedBoxes: new Map([['wall_sign', Object.freeze([siblingBox])]]),
        now: 5000,
      });
      assert.equal(outage2.ok, true);
      assert.equal(outage2.detector, 'scene_shift');
      assert.equal(outage2.detections.length, 2);
      const tvDet = outage2.detections.find((d) => d.id === 'wall_tv');
      const laptopDet = outage2.detections.find((d) => d.id === 'hallway_laptop');
      assert.ok(tvDet);
      assert.ok(laptopDet);
      assert.ok(
        Math.abs(tvDet.box[0] - (0.12 + 24 / width)) <= 0.025,
        'expected rebased wall_tv x ~0.1825, got ' + String(tvDet.box[0])
      );
      assert.ok(
        Math.abs(tvDet.box[1] - (0.22 + 12 / height)) <= 0.03,
        'expected rebased wall_tv y ~0.2756, got ' + String(tvDet.box[1])
      );
      assert.ok(
        Math.abs(laptopDet.box[0] - (0.62 + 24 / width)) <= 0.025,
        'expected rebased hallway_laptop x ~0.6825, got ' + String(laptopDet.box[0])
      );
      assert.ok(
        Math.abs(laptopDet.box[1] - (0.45 + 12 / height)) <= 0.03,
        'expected rebased hallway_laptop y ~0.5056, got ' + String(laptopDet.box[1])
      );

      // Sibling mask anchor from prior req.lockedBoxes was preserved across rebase
      const signRes = await sceneShift.locate({
        cameraName: camCfg.getName(),
        frame: frameB,
        width,
        height,
        masks: signMask,
        lockedBoxes: new Map([['wall_sign', Object.freeze([siblingBox])]]),
        now: 6000,
      });
      assert.equal(signRes.ok, true);
      assert.equal(signRes.detections.length, 1);
      assert.deepEqual(signRes.detections[0].box, [0.7, 0.62, 0.14, 0.16]);
    } finally {
      log.warn = origWarn;
      log.info = origInfo;
    }
  });

  it('deduplicates unchanged steady-state probe INFO logs to DEBUG and re-emits on change or recovery', async () => {
    // Verify: probe 1 logs at INFO, identical probe 2 logs at DEBUG (no second INFO), changed box probe 3 logs at
    // INFO, outage + recovery probe 4 with same box re-emits at INFO, and reset() clears cached steady-state.
    const req = createSampleLocateRequest();
    /** @type {string[]} */
    const probeInfos = [];
    /** @type {string[]} */
    const recoveryInfos = [];
    /** @type {string[]} */
    const probeDebugs = [];
    /** @type {string[]} */
    const warnings = [];
    const origInfo = log.info;
    const origDebug = log.debug;
    const origWarn = log.warn;
    log.info = (_scope, ...args) => {
      const msg = args.join(' ');
      if (msg.includes('HTTP mask probe:')) {
        probeInfos.push(msg);
      } else if (msg.includes('HTTP mask detector recovered')) {
        recoveryInfos.push(msg);
      }
    };
    log.debug = (_scope, ...args) => {
      const msg = args.join(' ');
      if (msg.includes('HTTP mask probe:')) {
        probeDebugs.push(msg);
      }
    };
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    let mode = 'box_a';
    try {
      const locator = new HttpMaskLocator({
        url: 'http://192.0.2.85:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async () => {
          if (mode === 'outage') {
            return createMockResponse({ok: false, status: 503, text: async () => 'unavailable'});
          }
          const box = mode === 'box_a' ? [0.5, 0.15, 0.32, 0.3] : [0.42, 0.18, 0.32, 0.3];
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              detections: [{id: 'wall_tv', target: 'tv', box, score: 0.91}],
            }),
          });
        },
      });

      // Probe 1 -> INFO
      await locator.locate(req);
      assert.equal(probeInfos.length, 1);
      assert.equal(probeDebugs.length, 0);

      // Identical probe 2 -> DEBUG (no second INFO)
      await locator.locate(req);
      assert.equal(probeInfos.length, 1);
      assert.equal(probeDebugs.length, 1);

      // Changed box probe 3 -> INFO
      mode = 'box_b';
      await locator.locate(req);
      assert.equal(probeInfos.length, 2);
      assert.equal(probeDebugs.length, 1);

      // Outage + recovery probe 4 with same box_b -> INFO (plus recovery INFO)
      mode = 'outage';
      await locator.locate(req);
      assert.equal(warnings.length, 1);

      mode = 'box_b';
      await locator.locate(req);
      assert.equal(recoveryInfos.length, 1);
      assert.equal(probeInfos.length, 3);
      assert.equal(probeDebugs.length, 1);

      // Steady-state probe 5 after recovery -> DEBUG
      await locator.locate(req);
      assert.equal(probeInfos.length, 3);
      assert.equal(probeDebugs.length, 2);

      // Reset clears per-camera cached probe outcome -> next identical probe logs at INFO
      locator.reset(req.cameraName);
      await locator.locate(req);
      assert.equal(probeInfos.length, 4);
    } finally {
      log.info = origInfo;
      log.debug = origDebug;
      log.warn = origWarn;
    }
  });

  it('omits pixel dims from 0..1000 VLM prompt, accepts label/empty id, and debug-logs partial misses', async () => {
    // Verify: OpenAI VLM user prompt omits pixel dimensions and frames approx_bbox_2d as a soft hint,
    // parser accepts Qwen3-VL label fallback and empty string id when target/label is valid, and
    // _logProbeOutcome logs raw VLM snippets at DEBUG on partial misses (detections.length < req.masks.length).
    const req = createSampleLocateRequest();
    /** @type {string[]} */
    const prompts = [];
    /** @type {string[]} */
    const debugLogs = [];
    const origInfo = log.info;
    const origDebug = log.debug;
    log.info = () => {};
    log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));

    /** @type {Record<string, unknown>} */
    let payload = {
      detections: [
        {id: '', label: '  Laptop  ', bbox_2d: [100, 200, 350, 500], score: 0.82},
        {id: '', label: '   ', bbox_2d: [100, 200, 350, 500], score: 0.82},
      ],
    };

    try {
      const locator = new HttpMaskLocator({
        url: 'http://192.0.2.86:11434/v1',
        model: 'qwen3-vl:8b',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fetchFn: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body || '{}'));
          prompts.push(String(parsed.messages?.[1]?.content?.[0]?.text || ''));
          return createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({choices: [{message: {content: JSON.stringify(payload)}}]}),
          });
        },
      });

      const res1 = await locator.locate(req);
      assert.equal(res1.ok, true);
      assert.equal(res1.detections.length, 1);
      assert.equal(Object.hasOwn(res1.detections[0], 'id'), false);
      assert.equal(res1.detections[0].target, 'laptop');
      assert.deepEqual(res1.detections[0].box, [0.1, 0.2, 0.25, 0.3]);

      assert.equal(prompts[0].includes(String(TEST_W) + 'x' + String(TEST_H)), false);
      assert.equal(/\bpixels\b/i.test(prompts[0]), false);
      assert.equal(prompts[0].includes('0..1000'), true);
      assert.match(prompts[0], /hint/i);
      assert.match(prompts[0], /pan/i);

      // Partial miss with 0 dropped entries still emits raw VLM snippet at DEBUG
      debugLogs.length = 0;
      payload = {
        detections: [{id: '   ', label: 'tv', bbox_2d: [550, 150, 900, 500], score: 0.9}],
      };
      const res2 = await locator.locate(req);
      assert.equal(res2.ok, true);
      assert.equal(res2.detections.length, 1);
      assert.equal(res2.detections[0].target, 'tv');
      assert.equal(
        debugLogs.some((line) => line.includes('HTTP mask VLM raw response:')),
        true
      );

      // All requested masks returned with 0 dropped entries does NOT log raw VLM snippet
      debugLogs.length = 0;
      payload = {
        detections: [
          {id: 'wall_tv', label: 'tv', bbox_2d: [550, 150, 900, 500], score: 0.9},
          {id: '', label: 'laptop', bbox_2d: [100, 200, 350, 500], score: 0.85},
        ],
      };
      const res3 = await locator.locate(req);
      assert.equal(res3.ok, true);
      assert.equal(res3.detections.length, 2);
      assert.equal(
        debugLogs.some((line) => line.includes('HTTP mask VLM raw response:')),
        false
      );
    } finally {
      log.info = origInfo;
      log.debug = origDebug;
    }
  });

  it('Verify HttpMaskLocator imports encodeCleanFrameToJpeg from snapshot-cache without loading http-server', () => {
    const httpServerPath = require.resolve('../../../../src/api/http-server');
    const httpLocatorPath = require.resolve('../../../../src/detection/locators/http-locator');
    withFreshSrcModules({}, () => {
      const isolatedHttpLocatorMod = require(httpLocatorPath);
      const snapshotCache = require('../../../../src/infra/snapshot-cache');
      assert.equal(isModuleCached(httpServerPath), false, 'http-locator.js must not import from http-server.js');
      assert.equal(typeof snapshotCache.encodeCleanFrameToJpeg, 'function');
      const defaultLocator = new isolatedHttpLocatorMod.HttpMaskLocator({url: 'http://192.0.2.88:8090/detect'});
      assert.equal(defaultLocator._encodeFrameToJpeg, snapshotCache.encodeCleanFrameToJpeg);
    });
  });

  it('skips scene_shift fallback rebase when standalone HTTP detections fail hint_region or shape drift', async () => {
    // Verify: HttpMaskLocator._rebaseFallbackReference enforces full matchesMaskCriteria (hint_region + shape drift)
    // and skips calling rebaseReference when no HTTP detections qualify.
    const camCfg = resolveCameraConfig({
      name: 'rebase_filter_cam',
      rtsp_url: 'rtsp://192.0.2.24:554/live0',
      mask_tracking: {detector: 'http', fallback_detector: 'scene_shift'},
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'tv',
          approx_box: [0.55, 0.15, 0.3, 0.3],
          search_scope: 'hint_region',
          max_aspect_ratio_drift: 1.8,
          max_area_ratio_drift: 2.8,
          min_confidence: 0.45,
        },
      ],
    });
    let rebaseCalls = 0;
    /** @type {import('../../../../src/detection/locators/contract').MaskLocatorBackend} */
    const shiftSpy = {
      name: 'scene_shift',
      async locate() {
        return Object.freeze({detector: 'scene_shift', detections: Object.freeze([]), durationMs: 0, ok: true});
      },
      rebaseReference() {
        rebaseCalls += 1;
      },
    };

    /** @type {Array<Record<string, unknown>>} */
    let detections = [{id: 'wall_tv', target: 'tv', box: [0.02, 0.65, 0.3, 0.3], score: 0.95}];
    const origInfo = log.info;
    log.info = () => {};
    try {
      const locator = new HttpMaskLocator({
        url: 'http://192.0.2.87:8090/detect',
        encodeFrameToJpeg: async () => FAKE_JPEG_BYTES,
        fallbackLocator: shiftSpy,
        fetchFn: async () =>
          createMockResponse({
            ok: true,
            status: 200,
            json: async () => ({version: 1, detections}),
          }),
      });
      const req = Object.freeze({
        cameraName: camCfg.getName(),
        frame: createTestYuvFrame(0),
        width: TEST_W,
        height: TEST_H,
        masks: camCfg.getPrivacyMasks(),
        lockedBoxes: new Map(),
        now: 10000,
      });

      // Out-of-hint detection -> must NOT rebase
      await locator.locate(req);
      assert.equal(rebaseCalls, 0);

      // Shape-drift violation inside hint -> must NOT rebase
      detections = [{id: 'wall_tv', target: 'tv', box: [0.55, 0.15, 0.45, 0.08], score: 0.95}];
      await locator.locate(req);
      assert.equal(rebaseCalls, 0);

      // Valid detection inside hint and shape bounds -> MUST rebase
      detections = [{id: 'wall_tv', target: 'tv', box: [0.54, 0.16, 0.3, 0.3], score: 0.95}];
      await locator.locate(req);
      assert.equal(rebaseCalls, 1);
    } finally {
      log.info = origInfo;
    }
  });
});
