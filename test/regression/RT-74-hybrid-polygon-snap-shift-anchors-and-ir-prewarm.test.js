// Regression: hybrid custom polygon snap, cold-start shift anchor loss, sibling rebase clobber, and IR ONNX prewarm.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-74 (docs/regression/RT-74-hybrid-polygon-snap-shift-anchors-and-ir-prewarm.md).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const {MASK_DETECTORS, MASK_IR_MODES, resolveCameraConfig} = require('../../src/config');
const {PrivacyMaskTracker, MASK_BOX_STATUSES, MASK_TRACKER_STATES} = require('../../src/domain/privacy-mask');
const {createDefaultMaskLocators} = require('../../src/services/mask-detector/locators');

const W = 192;
const H = 108;

/**
 * Generates a deterministic textured YUV420p frame with optional spatial shift and monochrome IR chroma.
 *
 * @param {{ shiftX?: number, shiftY?: number, isIr?: boolean }} [opts={}] - Frame options.
 * @returns {Uint8Array}
 */
function createSceneFrame(opts = {}) {
  const shiftX = opts.shiftX ?? 0;
  const shiftY = opts.shiftY ?? 0;
  const isIr = opts.isIr ?? false;
  const ySize = W * H;
  const uvSize = (W >> 1) * (H >> 1);
  const buf = new Uint8Array(ySize + uvSize * 2);
  const rects = [
    [12, 10, 36, 70, 195],
    [60, 18, 28, 46, 45],
    [95, 58, 48, 36, 210],
    [146, 14, 32, 54, 50],
    [16, 86, 66, 16, 175],
  ];
  for (let y = 0; y < H; y++) {
    const wy = y - shiftY;
    const rowOff = y * W;
    for (let x = 0; x < W; x++) {
      const wx = x - shiftX;
      let val = 110 + ((wx >> 3) + (wy >> 3)) * 2;
      for (const r of rects) {
        if (wx >= r[0] && wx < r[0] + r[2] && wy >= r[1] && wy < r[1] + r[3]) {
          val = r[4];
        }
      }
      buf[rowOff + x] = Math.max(16, Math.min(235, val));
    }
  }
  buf.fill(isIr ? 128 : 104, ySize, ySize + uvSize);
  buf.fill(isIr ? 128 : 152, ySize + uvSize);
  return buf;
}

describe('Regression RT-74: Hybrid Polygon Geometry, Shift Anchors, Sibling Rebase & IR Prewarm', () => {
  it('RT-74: preserves cache-restored hybrid polygon on cold IR scene_shift and deadband/pan fallbacks', async (t) => {
    const cacheDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt74-'));
    t.after(() => {
      fs.rmSync(cacheDir, {recursive: true, force: true});
    });

    const camCfg = resolveCameraConfig({
      name: 'rt74_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt74_cam',
      mask_tracking: {ir_mode: MASK_IR_MODES.SCENE_SHIFT, settle_secs: 1, probe_interval_secs: 5},
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: MASK_DETECTORS.HYBRID,
          polygon: [
            [0.08, 0.09],
            [0.224, 0.1],
            [0.224, 0.29],
            [0.08, 0.28],
          ],
          cover: 'frost',
          frigate_mask: 'both',
          padding: 0.04,
          frigate_bottom_pad: 0.05,
        },
      ],
    });

    // Session 1 (daylight): ONNX locks tighter box [0.0909, 0.0949, 0.1281, 0.1939] and persists to cache
    const dayLocators = createDefaultMaskLocators();
    dayLocators.register(MASK_DETECTORS.ONNX, {
      name: MASK_DETECTORS.ONNX,
      async locate() {
        return Object.freeze({
          detector: MASK_DETECTORS.ONNX,
          ok: true,
          durationMs: 2,
          detections: Object.freeze([
            Object.freeze({
              target: 'tv',
              box: /** @type {const} */ ([0.0909, 0.0949, 0.1281, 0.1939]),
              score: 0.84,
              detector: MASK_DETECTORS.ONNX,
            }),
          ]),
        });
      },
    });
    const dayTracker = new PrivacyMaskTracker(camCfg, {locators: dayLocators, cacheDir, width: W, height: H});
    await dayTracker.runProbe(createSceneFrame({isIr: false}), 1000);
    await dayTracker.waitForPendingSaves();
    const persistedMask = dayTracker.getActiveMasks()[0];
    assert.deepEqual(persistedMask.box, [0.0909, 0.0949, 0.1281, 0.1939]);

    // Session 2 (cold restart at night under monochrome IR): restore cache, then run two scene_shift probes
    let irOnnxPrewarms = 0;
    let irOnnxCalls = 0;
    const nightLocators = createDefaultMaskLocators();
    nightLocators.register(MASK_DETECTORS.ONNX, {
      name: MASK_DETECTORS.ONNX,
      prewarm() {
        irOnnxPrewarms += 1;
      },
      async locate() {
        irOnnxCalls += 1;
        return Object.freeze({detector: MASK_DETECTORS.ONNX, ok: true, durationMs: 2, detections: Object.freeze([])});
      },
    });
    const nightTracker = new PrivacyMaskTracker(camCfg, {locators: nightLocators, cacheDir, width: W, height: H});
    const restored = await nightTracker.loadPersistedBoxes();
    assert.equal(restored, true);

    const irFrame0 = createSceneFrame({shiftX: 0, shiftY: 0, isIr: true});
    nightTracker.evaluateFrame(irFrame0, 5000);
    await nightTracker.runProbe(irFrame0, 5000);
    await nightTracker.runProbe(irFrame0, 10000);

    // Must NOT drag back toward approx_box [0.08, 0.09, 0.144, 0.2] or snap polygon width to 0.144
    const nightMask = nightTracker.getActiveMasks()[0];
    assert.equal(irOnnxCalls, 0);
    assert.equal(nightMask.status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(nightMask.box, persistedMask.box);
    assert.deepEqual(nightMask.polygon, persistedMask.polygon);
    assert.deepEqual(nightMask.coverBox, persistedMask.coverBox);
    assert.deepEqual(nightMask.frigatePolygon, persistedMask.frigatePolygon);

    // Monochrome IR pan triggers MOVING without prewarming ONNX, and scene_shift translates polygon at 0.1281 width
    const irPanned = createSceneFrame({shiftX: 24, shiftY: 10, isIr: true});
    const evMove = nightTracker.evaluateFrame(irPanned, 11000);
    assert.equal(evMove.state, MASK_TRACKER_STATES.MOVING);
    assert.equal(irOnnxPrewarms, 0, 'monochrome IR scene_change under ir_mode=scene_shift must not prewarm ONNX');
    nightTracker.evaluateFrame(irPanned, 12000);
    nightTracker.evaluateFrame(irPanned, 13500);
    await nightTracker.runProbe(irPanned, 13500);

    const shiftedMask = nightTracker.getActiveMasks()[0];
    const xs = shiftedMask.polygon.map((pt) => pt[0]);
    const polyW = Math.max(...xs) - Math.min(...xs);
    assert.ok(shiftedMask.box[0] > 0.18, 'expected panned box x > 0.18, got ' + String(shiftedMask.box[0]));
    assert.ok(Math.abs(polyW - 0.1281) < 1e-3, 'expected translated polygon width ~0.1281, got ' + String(polyW));
  });

  it('RT-74: preserves sibling scene_shift mask anchor across hybrid daylight ONNX rebase', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt74_sibling_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt74_sibling_cam',
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: MASK_DETECTORS.HYBRID,
          approx_box: [0.1, 0.1, 0.14, 0.18],
          min_confidence: 0.4,
        },
        {
          id: 'wall_sign',
          target: 'region',
          detector: MASK_DETECTORS.SCENE_SHIFT,
          approx_box: [0.62, 0.22, 0.14, 0.16],
        },
      ],
    });

    const locators = createDefaultMaskLocators();
    /** @type {readonly [number, number, number, number]} */
    let onnxBox = [0.1, 0.1, 0.13, 0.17];
    locators.register(MASK_DETECTORS.ONNX, {
      name: MASK_DETECTORS.ONNX,
      async locate() {
        return Object.freeze({
          detector: MASK_DETECTORS.ONNX,
          ok: true,
          durationMs: 2,
          detections: Object.freeze([
            Object.freeze({target: 'tv', box: onnxBox, score: 0.85, detector: MASK_DETECTORS.ONNX}),
          ]),
        });
      },
    });

    const tracker = new PrivacyMaskTracker(camCfg, {locators, cacheDir: '', width: W, height: H});
    const baseFrame = createSceneFrame({shiftX: 0, shiftY: 0, isIr: false});
    const pannedFrame = createSceneFrame({shiftX: 24, shiftY: 12, isIr: false});

    // Initial lock
    await tracker.runProbe(baseFrame, 1000);
    // Pan right (+24px => +0.125) and confirm TV with ONNX (triggers rebaseReference)
    onnxBox = [0.225, 0.21, 0.13, 0.17];
    await tracker.runProbe(pannedFrame, 2000);
    const signPostPan = tracker.getActiveMasks().find((m) => m.id === 'wall_sign');
    assert.ok(signPostPan);
    assert.ok(signPostPan.box[0] > 0.71, 'expected wall_sign shifted >0.71, got ' + String(signPostPan.box[0]));

    // Subsequent steady probe after rebase: wall_sign must NOT snap back to approx_box 0.62
    await tracker.runProbe(pannedFrame, 3000);
    const signPostRebase = tracker.getActiveMasks().find((m) => m.id === 'wall_sign');
    assert.ok(signPostRebase);
    assert.ok(
      Math.abs(signPostRebase.box[0] - signPostPan.box[0]) < 0.02,
      'expected wall_sign to stay anchored at ' + String(signPostPan.box[0]) + ', got ' + String(signPostRebase.box[0])
    );
  });
});
