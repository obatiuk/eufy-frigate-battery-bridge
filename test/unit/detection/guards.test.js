// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure privacy-mask IR detection, shape drift filters, hybrid arbitration, and startup log formatting
 * (src/detection/guards.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {MASK_DETECTORS, MASK_IR_MODES} = require('../../../src/infra/config/constants');
const {BridgeConfigBuilder} = require('../../../src/infra/config/builder');
const {
  isMonochromeIrFrame,
  resolveEffectiveMinConfidence,
  matchesShapeConstraints,
  dispatchDetectorGroup,
  formatMaskStartupLogs,
} = require('../../../src/detection/guards');

/**
 * Builds a raw YUV420p frame buffer with uniform Y, U, and V plane fill values.
 *
 * @param {number} width - Frame width.
 * @param {number} height - Frame height.
 * @param {number} yVal - Luma fill value.
 * @param {number} uVal - U chroma fill value.
 * @param {number} vVal - V chroma fill value.
 * @returns {Uint8Array}
 */
function makeYuvFrame(width, height, yVal, uVal, vVal) {
  const yBytes = width * height;
  const uvBytes = Math.floor(yBytes / 4);
  const buf = new Uint8Array(yBytes + uvBytes * 2);
  buf.fill(yVal, 0, yBytes);
  buf.fill(uVal, yBytes, yBytes + uvBytes);
  buf.fill(vVal, yBytes + uvBytes);
  return buf;
}

/**
 * Builds a resolved camera configuration with the given privacy mask and tracking options.
 *
 * @param {Record<string, unknown>} [overrides={}] - Camera config overrides.
 * @returns {import('../../../src/infra/config/camera-config').CameraConfig}
 */
function buildCamCfg(overrides = {}) {
  return new BridgeConfigBuilder({
    cameras: [
      {
        name: 'nursery',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.20:554/live0',
        ...overrides,
      },
    ],
  }).build().cameras[0];
}

describe('Privacy Mask Guards & Arbitration (src/detection/guards.js)', () => {
  it('detects monochrome IR frames from neutral chroma planes and rejects color or undersized buffers', () => {
    // Verify: neutral U/V=128 frames classify as monochrome IR while colorful or invalid frames return false
    const irFrame = makeYuvFrame(64, 36, 90, 128, 129);
    const colorFrame = makeYuvFrame(64, 36, 90, 100, 160);
    const shortFrame = new Uint8Array(10);

    assert.equal(isMonochromeIrFrame(irFrame, 64, 36), true);
    assert.equal(isMonochromeIrFrame(colorFrame, 64, 36), false);
    assert.equal(isMonochromeIrFrame(shortFrame, 64, 36), false);
    assert.equal(isMonochromeIrFrame(irFrame, 0, 36), false);
  });

  it('boosts min_confidence only on monochrome IR frames for ONNX/hybrid masks under ir_mode="boost"', () => {
    // Verify: IR boost adds irConfidenceBoost capped at 0.99 only for ONNX/hybrid masks when irMode is boost
    const cam = buildCamCfg({
      mask_tracking: {ir_mode: MASK_IR_MODES.BOOST, ir_confidence_boost: 0.2},
      privacy_masks: [
        {id: 'tv', target: 'tv', detector: MASK_DETECTORS.ONNX, min_confidence: 0.4},
        {id: 'high_tv', target: 'tv', detector: MASK_DETECTORS.HYBRID, min_confidence: 0.9},
        {id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]},
      ],
    });
    const tracking = cam.getMaskTracking();
    const [tv, highTv, win] = cam.getPrivacyMasks();

    assert.equal(resolveEffectiveMinConfidence(tv, tracking, false), 0.4);
    assert.ok(Math.abs(resolveEffectiveMinConfidence(tv, tracking, true) - 0.6) < 1e-9);
    assert.equal(resolveEffectiveMinConfidence(highTv, tracking, true), 0.99);
    assert.equal(resolveEffectiveMinConfidence(win, tracking, true), 0.4);
  });

  it('enforces symmetric aspect-ratio and area drift bounds against configured approx_box in pixels', () => {
    // Verify: candidate boxes exceeding aspect or area drift are rejected unless the drift bound is 0
    const cam = buildCamCfg({
      privacy_masks: [
        {
          id: 'tv',
          target: 'tv',
          approx_box: [0.5, 0.2, 0.2, 0.2],
          max_aspect_ratio_drift: 1.5,
          max_area_ratio_drift: 2.0,
        },
        {
          id: 'free_tv',
          target: 'tv',
          approx_box: [0.5, 0.2, 0.2, 0.2],
          max_aspect_ratio_drift: 0,
          max_area_ratio_drift: 0,
        },
      ],
    });
    const [tv, freeTv] = cam.getPrivacyMasks();
    const dims = {width: 1280, height: 720};

    assert.equal(matchesShapeConstraints([0.48, 0.18, 0.21, 0.2], tv, dims), true);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.4, 0.1], tv, dims), false);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.45, 0.45], tv, dims), false);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.45, 0.45], freeTv, dims), true);
  });

  it('enforces shape drift constraints on detector "http" masks with approx_box or polygon (0 disables)', () => {
    // Verify: detector "http" enforces max_aspect_ratio_drift and max_area_ratio_drift against approx_box/polygon,
    // skips checks when approx_box is absent or drift is 0, and leaves static/scene_shift unconstrained.
    const cam = buildCamCfg({
      mask_tracking: {detector: MASK_DETECTORS.HTTP},
      privacy_masks: [
        {
          id: 'http_box',
          target: 'television screen',
          approx_box: [0.5, 0.2, 0.2, 0.2],
          max_aspect_ratio_drift: 1.5,
          max_area_ratio_drift: 2.0,
        },
        {
          id: 'http_poly',
          target: 'wall mirror',
          polygon: [
            [0.05, 0.1],
            [0.25, 0.1],
            [0.25, 0.5],
            [0.05, 0.5],
          ],
        },
        {
          id: 'http_free',
          target: 'television screen',
          approx_box: [0.5, 0.2, 0.2, 0.2],
          max_aspect_ratio_drift: 0,
          max_area_ratio_drift: 0,
        },
        {
          id: 'http_no_hint',
          target: 'wall mirror',
        },
      ],
    });
    const [httpBox, httpPoly, httpFree, httpNoHint] = cam.getPrivacyMasks();
    const dims = {width: 1280, height: 720};

    assert.equal(matchesShapeConstraints([0.49, 0.19, 0.21, 0.2], httpBox, dims), true);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.4, 0.1], httpBox, dims), false);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.45, 0.45], httpBox, dims), false);
    assert.equal(matchesShapeConstraints([0.05, 0.1, 0.2, 0.38], httpPoly, dims), true);
    assert.equal(matchesShapeConstraints([0.05, 0.1, 0.6, 0.2], httpPoly, dims), false);
    assert.equal(matchesShapeConstraints([0.1, 0.1, 0.45, 0.45], httpFree, dims), true);
    assert.equal(matchesShapeConstraints([0.01, 0.01, 0.9, 0.1], httpNoHint, dims), true);
  });

  it('dispatches IR hold/scene_shift overrides and hybrid arbitration with daylight reference rebasing', async () => {
    // Verify: IR hold skips ONNX, IR scene_shift routes to scene_shift, and hybrid prefers agreed/strong ONNX
    const cam = buildCamCfg({
      mask_tracking: {ir_mode: MASK_IR_MODES.HOLD},
      privacy_masks: [{id: 'tv', target: 'tv', detector: MASK_DETECTORS.HYBRID, approx_box: [0.5, 0.2, 0.3, 0.3]}],
    });
    const tracking = cam.getMaskTracking();
    const records = [{config: cam.getPrivacyMasks()[0]}];
    const dims = {width: 1280, height: 720};
    /** @type {import('../../../src/detection/locators/contract').MaskLocateRequest} */
    const req = Object.freeze({
      cameraName: 'nursery',
      frame: makeYuvFrame(16, 16, 80, 128, 128),
      width: 16,
      height: 16,
      masks: cam.getPrivacyMasks(),
      lockedBoxes: new Map(),
      now: 1000,
    });
    let onnxCalls = 0;
    let shiftCalls = 0;
    /** @type {import('../../../src/detection/locators/contract').MaskLocatorBackend} */
    const shiftBackend = {
      name: MASK_DETECTORS.SCENE_SHIFT,
      locate: async () => {
        shiftCalls += 1;
        return Object.freeze({
          detector: MASK_DETECTORS.SCENE_SHIFT,
          detections: Object.freeze([
            Object.freeze({
              id: 'tv',
              target: 'tv',
              box: Object.freeze(/** @type {[number, number, number, number]} */ ([0.5, 0.2, 0.3, 0.3])),
              score: 0.9,
              detector: MASK_DETECTORS.SCENE_SHIFT,
            }),
          ]),
          durationMs: 2,
          ok: true,
        });
      },
      rebaseReference: () => {},
    };
    /** @type {import('../../../src/detection/locators/contract').MaskLocatorBackend} */
    const onnxBackend = {
      name: MASK_DETECTORS.ONNX,
      locate: async () => {
        onnxCalls += 1;
        return Object.freeze({
          detector: MASK_DETECTORS.ONNX,
          detections: Object.freeze([
            Object.freeze({
              target: 'tv',
              box: Object.freeze(/** @type {[number, number, number, number]} */ ([0.51, 0.2, 0.3, 0.3])),
              score: 0.72,
              detector: MASK_DETECTORS.ONNX,
            }),
          ]),
          durationMs: 12,
          ok: true,
        });
      },
    };
    /** @param {string} name */
    const resolveLocator = (name) =>
      name === MASK_DETECTORS.SCENE_SHIFT ? shiftBackend : name === MASK_DETECTORS.ONNX ? onnxBackend : undefined;
    /**
     * @param {import('../../../src/detection/locators/contract').MaskLocatorBackend} b
     * @param {import('../../../src/detection/locators/contract').MaskLocateRequest} r
     */
    const invokeLocator = (b, r) => b.locate(r);

    const irHold = await dispatchDetectorGroup(MASK_DETECTORS.HYBRID, records, {
      isIr: true,
      tracking,
      dims,
      req,
      resolveLocator,
      invokeLocator,
      filterFn: () => true,
      warnMissing: () => {},
    });
    assert.equal(irHold.holdOnly, true);
    assert.equal(onnxCalls, 0);
    assert.equal(shiftCalls, 0);

    const dayHybrid = await dispatchDetectorGroup(MASK_DETECTORS.HYBRID, records, {
      isIr: false,
      tracking,
      dims,
      req,
      resolveLocator,
      invokeLocator,
      filterFn: () => true,
      warnMissing: () => {},
    });
    assert.equal(dayHybrid.holdOnly, false);
    assert.equal(dayHybrid.rebaseShiftBackend, shiftBackend);
    assert.ok(dayHybrid.result && dayHybrid.result.detections.length === 1);
    assert.equal(dayHybrid.result.detections[0].detector, MASK_DETECTORS.ONNX);
  });

  it('formats concise startup INFO summary and per-mask detail lines for polygon, box, and auto shapes', () => {
    // Verify: formatMaskStartupLogs summarizes tracking timers, IR mode, cache restore count, and per-mask geometry
    const cam = buildCamCfg({
      mask_tracking: {ir_mode: MASK_IR_MODES.BOOST, ir_confidence_boost: 0.15},
      privacy_masks: [
        {id: 'tv', target: 'tv'},
        {
          id: 'win',
          target: 'region',
          polygon: [
            [0.05, 0.05],
            [0.25, 0.05],
            [0.2, 0.3],
          ],
        },
      ],
    });
    const masks = cam.getPrivacyMasks();
    const out = formatMaskStartupLogs(
      cam.getMaskTracking(),
      [
        {config: masks[0], status: 'locked'},
        {config: masks[1], status: 'locked'},
      ],
      1
    );

    assert.match(out.summary, /loaded 2 privacy masks .*ir=boost\(\+0\.15\).*cache=restored \(1\/2\)/);
    assert.equal(out.details.length, 2);
    assert.match(out.details[0], /privacy mask "tv": target=tv, detector=onnx, .*shape=auto, status=locked/);
    assert.match(
      out.details[1],
      /privacy mask "win": target=region, detector=static, .*shape=polygon\(3 pts\), status=locked/
    );

    const eventOnlyCam = buildCamCfg({
      mask_tracking: {probe_interval_secs: 0, settle_secs: 2},
      privacy_masks: [{id: 'tv', target: 'tv'}],
    });
    const eventOnlyOut = formatMaskStartupLogs(
      eventOnlyCam.getMaskTracking(),
      [{config: eventOnlyCam.getPrivacyMasks()[0], status: 'uninitialized'}],
      0
    );
    assert.match(eventOnlyOut.summary, /probe=off \(scene-change only\)/);
    assert.equal(eventOnlyOut.summary.includes('probe=0s'), false);
  });
});
