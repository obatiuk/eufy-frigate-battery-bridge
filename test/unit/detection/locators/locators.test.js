// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pluggable zero-ML privacy-mask locator backends (`static` and `scene_shift` Sobel-edge
 * background registration) and locator registry (src/detection/locators/locators.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {resolveCameraConfig} = require('../../../../src/infra/config');
const {
  StaticMaskLocator,
  SceneShiftMaskLocator,
  MaskLocatorRegistry,
  createDefaultMaskLocators,
} = require('../../../../src/detection/locators/locators');

const FRAME_W = 384;
const FRAME_H = 216;

/**
 * Generates a rich non-periodic YUV420p synthetic room scene shifted by `(shiftX, shiftY)` pixels.
 * Uses distinct asymmetric architectural blocks (doorframe, window frame, bookcase, horizon line) so
 * Sobel-edge registration has a unique unambiguous global peak.
 *
 * @param {{
 *   width?: number,
 *   height?: number,
 *   shiftX?: number,
 *   shiftY?: number,
 *   gain?: number,
 *   offset?: number,
 *   variant?: number,
 * }} [opts={}] - Scene parameters.
 * @returns {Uint8Array}
 */
function createRoomSceneYuv(opts = {}) {
  const width = opts.width ?? FRAME_W;
  const height = opts.height ?? FRAME_H;
  const shiftX = opts.shiftX ?? 0;
  const shiftY = opts.shiftY ?? 0;
  const gain = opts.gain ?? 1;
  const offset = opts.offset ?? 0;
  const variant = opts.variant ?? 0;
  const ySize = width * height;
  const buf = new Uint8Array((ySize * 3) / 2);
  buf.fill(128, ySize);

  // Asymmetric static room landmarks in world coordinates
  const rects =
    variant === 0
      ? [
          [20, 15, 70, 150, 195],
          [110, 30, 50, 90, 45],
          [180, 120, 95, 70, 210],
          [295, 25, 65, 110, 50],
          [25, 175, 130, 28, 170],
          [240, 145, 120, 55, 60],
          [135, 140, 35, 50, 200],
        ]
      : [
          [10, 10, 360, 20, 220],
          [10, 180, 360, 25, 30],
          [160, 40, 60, 120, 215],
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
      const scaled = Math.round(val * gain + offset);
      buf[rowOff + x] = Math.max(16, Math.min(235, scaled));
    }
  }
  return buf;
}

/**
 * Overwrites a normalized rectangle `[x, y, w, h]` in the luma plane with a fixed luma level.
 *
 * @param {Uint8Array} frame - YUV420p buffer to mutate.
 * @param {number} width - Frame width.
 * @param {number} height - Frame height.
 * @param {readonly [number, number, number, number]} box - Normalized box `[x, y, w, h]`.
 * @param {number} luma - Fill luma (`0..255`).
 */
function fillNormalizedBox(frame, width, height, box, luma) {
  const x0 = Math.max(0, Math.floor(box[0] * width));
  const y0 = Math.max(0, Math.floor(box[1] * height));
  const x1 = Math.min(width, Math.ceil((box[0] + box[2]) * width));
  const y1 = Math.min(height, Math.ceil((box[1] + box[3]) * height));
  for (let y = y0; y < y1; y++) {
    frame.fill(luma, y * width + x0, y * width + x1);
  }
}

describe('Zero-ML Mask Locators (static & scene_shift) & Registry', () => {
  it('StaticMaskLocator emits exact configured approx_box and skips entries without approx_box', async () => {
    // Verify: StaticMaskLocator emits exact approx_box detections with score=1 and omits unboxed entries.
    const camCfg = resolveCameraConfig({
      name: 'driveway_cam',
      rtsp_url: 'rtsp://192.0.2.25:554/live0',
      privacy_masks: [
        {id: 'sidewalk', target: 'region', approx_box: [0.0, 0.0, 1.0, 0.22], cover: 'black'},
        {id: 'unboxed', target: 'tv', detector: 'static'},
      ],
    });
    const locator = new StaticMaskLocator();
    const frame = createRoomSceneYuv();
    const res = await locator.locate({
      cameraName: camCfg.getName(),
      frame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.detector, 'static');
    assert.equal(res.detections.length, 1);
    assert.equal(res.detections[0].id, 'sidewalk');
    assert.equal(res.detections[0].score, 1);
    assert.deepEqual(res.detections[0].box, [0.0, 0.0, 1.0, 0.22]);
  });

  it('SceneShiftMaskLocator tracks multi-axis shifts while ignoring masked-box changes and dimming', async () => {
    // Verify: SceneShiftMaskLocator registers Sobel edges against the initial reference frame, shifts anchored
    // region boxes across pans/tilts, ignores content inside the masked box, and stays accurate under dimming.
    const camCfg = resolveCameraConfig({
      name: 'patio_cam',
      rtsp_url: 'rtsp://192.0.2.26:554/live0',
      mask_tracking: {detector: 'scene_shift'},
      privacy_masks: [{id: 'neighbor_window', target: 'region', approx_box: [0.4, 0.3, 0.2, 0.25], cover: 'black'}],
    });
    const locator = new SceneShiftMaskLocator();
    const refFrame = createRoomSceneYuv({shiftX: 0, shiftY: 0});

    // First probe captures reference and returns exact anchor box
    const r0 = await locator.locate({
      cameraName: camCfg.getName(),
      frame: refFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });
    assert.equal(r0.ok, true);
    assert.equal(r0.detections.length, 1);
    assert.deepEqual(r0.detections[0].box, [0.4, 0.3, 0.2, 0.25]);

    // Shift scene by (+48px, +24px) => (+0.125, +0.1111) normalized, with dimmed lighting and bright flicker inside box
    const shifted1 = createRoomSceneYuv({shiftX: 48, shiftY: 24, gain: 0.65, offset: 15});
    fillNormalizedBox(shifted1, FRAME_W, FRAME_H, [0.525, 0.411, 0.2, 0.25], 235);
    const r1 = await locator.locate({
      cameraName: camCfg.getName(),
      frame: shifted1,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 3000,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.detections.length, 1);
    assert.ok(r1.detections[0].score >= 0.5, 'expected strong ZNCC score, got ' + r1.detections[0].score);
    assert.ok(Math.abs(r1.detections[0].box[0] - 0.525) <= 0.025, 'x mismatch: ' + r1.detections[0].box[0]);
    assert.ok(Math.abs(r1.detections[0].box[1] - 0.411) <= 0.03, 'y mismatch: ' + r1.detections[0].box[1]);
    assert.ok(Math.abs(r1.detections[0].box[2] - 0.2) <= 0.01);
    assert.ok(Math.abs(r1.detections[0].box[3] - 0.25) <= 0.01);

    // Shift back to negative offset (-40px, -16px) => (-0.1042, -0.0741) with zero cumulative drift
    const shifted2 = createRoomSceneYuv({shiftX: -40, shiftY: -16});
    const r2 = await locator.locate({
      cameraName: camCfg.getName(),
      frame: shifted2,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 6000,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.detections.length, 1);
    assert.ok(Math.abs(r2.detections[0].box[0] - (0.4 - 40 / FRAME_W)) <= 0.025);
    assert.ok(Math.abs(r2.detections[0].box[1] - (0.3 - 16 / FRAME_H)) <= 0.03);
  });

  it('SceneShiftMaskLocator clips edge-shifted boxes and drops detections on uncorrelated scenes', async () => {
    // Verify: SceneShiftMaskLocator clips boxes shifted across frame edges and returns empty detections when scene
    // does not match the reference frame.
    const camCfg = resolveCameraConfig({
      name: 'edge_cam',
      rtsp_url: 'rtsp://192.0.2.27:554/live0',
      mask_tracking: {detector: 'scene_shift'},
      privacy_masks: [{id: 'edge_zone', target: 'region', approx_box: [0.04, 0.1, 0.16, 0.2], cover: 'black'}],
    });
    const locator = new SceneShiftMaskLocator();
    const refFrame = createRoomSceneYuv({shiftX: 0, shiftY: 0});
    await locator.locate({
      cameraName: camCfg.getName(),
      frame: refFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });

    // Shift left by -38px (-0.099 normalized) -> box x moves from 0.04 to -0.059 -> clipped to x=0, w~0.101
    const edgeShifted = createRoomSceneYuv({shiftX: -38, shiftY: 0});
    const rEdge = await locator.locate({
      cameraName: camCfg.getName(),
      frame: edgeShifted,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 2000,
    });
    assert.equal(rEdge.ok, true);
    assert.equal(rEdge.detections.length, 1);
    assert.equal(rEdge.detections[0].box[0], 0);
    assert.ok(rEdge.detections[0].box[2] > 0.05 && rEdge.detections[0].box[2] < 0.14);

    // Completely unrelated flat/different room -> low correlation -> returns empty detections
    const flatBlack = new Uint8Array((FRAME_W * FRAME_H * 3) / 2);
    flatBlack.fill(16, 0, FRAME_W * FRAME_H);
    flatBlack.fill(128, FRAME_W * FRAME_H);
    const rUnrelated = await locator.locate({
      cameraName: camCfg.getName(),
      frame: flatBlack,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 4000,
    });
    assert.equal(rUnrelated.ok, true);
    assert.equal(rUnrelated.detections.length, 0);

    // Reset clears cached reference for the camera
    locator.reset(camCfg.getName());
  });

  it('SceneShiftMaskLocator skips cold capture without anchors and rebases references onto locked boxes', async () => {
    // Verify: SceneShiftMaskLocator returns empty detections without caching a reference when no approxBox or
    // lockedBoxes exist, and rebaseReference() updates both edge reference and anchor boxes for subsequent shifts.
    const camCfg = resolveCameraConfig({
      name: 'hybrid_cam',
      rtsp_url: 'rtsp://192.0.2.28:554/live0',
      mask_tracking: {detector: 'hybrid'},
      privacy_masks: [{id: 'living_tv', target: 'tv', cover: 'frost'}],
    });
    const locator = new SceneShiftMaskLocator();
    const frame0 = createRoomSceneYuv({shiftX: 0, shiftY: 0});

    // No approx_box and no lockedBoxes -> returns empty without storing a reference
    const coldEmpty = await locator.locate({
      cameraName: camCfg.getName(),
      frame: frame0,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });
    assert.equal(coldEmpty.ok, true);
    assert.equal(coldEmpty.detections.length, 0);

    // Rebase reference onto a confirmed daylight detection on a shifted frame (+24px, +12px)
    const rebasedFrame = createRoomSceneYuv({shiftX: 24, shiftY: 12});
    const lockedBox = Object.freeze(/** @type {[number, number, number, number]} */ ([0.5, 0.35, 0.2, 0.22]));
    const lockedBoxes = new Map([['living_tv', Object.freeze([lockedBox])]]);
    locator.rebaseReference(camCfg.getName(), {
      cameraName: camCfg.getName(),
      frame: rebasedFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes,
      now: 2000,
    });

    // Subsequent shift by (+32px, +16px) from rebasedFrame (+56px, +28px total) => (+0.0833, +0.0741) from lockedBox
    const nextFrame = createRoomSceneYuv({shiftX: 56, shiftY: 28});
    const shifted = await locator.locate({
      cameraName: camCfg.getName(),
      frame: nextFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes,
      now: 3000,
    });
    assert.equal(shifted.ok, true);
    assert.equal(shifted.detections.length, 1);
    assert.equal(shifted.detections[0].id, 'living_tv');
    assert.ok(Math.abs(shifted.detections[0].box[0] - (0.5 + 32 / FRAME_W)) <= 0.025);
    assert.ok(Math.abs(shifted.detections[0].box[1] - (0.35 + 16 / FRAME_H)) <= 0.03);
  });

  it('MaskLocatorRegistry exposes static/scene_shift locators and accepts pluggable custom backends', () => {
    // Verify: createDefaultMaskLocators returns a MaskLocatorRegistry with static and scene_shift and supports plugins.
    const registry = createDefaultMaskLocators();
    assert.equal(registry instanceof MaskLocatorRegistry, true);
    assert.equal(registry.has('static'), true);
    assert.equal(registry.has('scene_shift'), true);
    assert.equal(registry.has('onnx'), false);
    assert.ok(registry.get('static') instanceof StaticMaskLocator);
    assert.ok(registry.get('scene_shift') instanceof SceneShiftMaskLocator);

    const custom = {
      name: 'onnx',
      async locate() {
        return Object.freeze({detector: 'onnx', ok: true, durationMs: 1, detections: Object.freeze([])});
      },
    };
    registry.register('onnx', custom);
    assert.equal(registry.has('onnx'), true);
    assert.equal(registry.get('onnx'), custom);
  });

  it('SceneShiftMaskLocator prefers restored lockedBoxes over approx_box on cold start', async () => {
    // Verify: On cold start (!existingRef), SceneShiftMaskLocator anchors on req.lockedBoxes when present
    // instead of reverting to mask.approxBox, while falling back to approxBox for unlocked masks.
    const camCfg = resolveCameraConfig({
      name: 'cold_restore_cam',
      rtsp_url: 'rtsp://192.0.2.29:554/live0',
      privacy_masks: [
        {id: 'restored_tv', target: 'tv', detector: 'hybrid', approx_box: [0.08, 0.08, 0.144, 0.2]},
        {id: 'fresh_sign', target: 'region', detector: 'scene_shift', approx_box: [0.6, 0.2, 0.15, 0.15]},
      ],
    });
    const locator = new SceneShiftMaskLocator();
    const frame = createRoomSceneYuv({shiftX: 0, shiftY: 0});
    const restoredBox = Object.freeze(
      /** @type {[number, number, number, number]} */ ([0.0909, 0.0949, 0.1281, 0.1939])
    );
    const lockedBoxes = new Map([['restored_tv', Object.freeze([restoredBox])]]);

    const res = await locator.locate({
      cameraName: camCfg.getName(),
      frame,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes,
      now: 1000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.detections.length, 2);
    const tvDet = res.detections.find((d) => d.id === 'restored_tv');
    const signDet = res.detections.find((d) => d.id === 'fresh_sign');
    assert.ok(tvDet);
    assert.ok(signDet);
    assert.deepEqual(tvDet.box, [0.0909, 0.0949, 0.1281, 0.1939]);
    assert.deepEqual(signDet.box, [0.6, 0.2, 0.15, 0.15]);
  });

  it('SceneShiftMaskLocator rebaseReference preserves sibling mask anchors when called with a subset', async () => {
    // Verify: rebaseReference() for one group (e.g. hybrid) preserves existing sibling mask anchors (preferring
    // latest lockedBoxes when provided) instead of dropping them from _references.
    const camCfg = resolveCameraConfig({
      name: 'sibling_rebase_cam',
      rtsp_url: 'rtsp://192.0.2.30:554/live0',
      privacy_masks: [
        {id: 'living_tv', target: 'tv', detector: 'hybrid', approx_box: [0.1, 0.1, 0.15, 0.2]},
        {id: 'wall_sign', target: 'region', detector: 'scene_shift', approx_box: [0.6, 0.2, 0.14, 0.18]},
      ],
    });
    const locator = new SceneShiftMaskLocator();
    const frame0 = createRoomSceneYuv({shiftX: 0, shiftY: 0});
    await locator.locate({
      cameraName: camCfg.getName(),
      frame: frame0,
      width: FRAME_W,
      height: FRAME_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });

    // Rebase with only [living_tv] in req.masks while wall_sign has moved to [0.72, 0.25, 0.14, 0.18]
    const pannedFrame = createRoomSceneYuv({shiftX: 46, shiftY: 11});
    const tvLocked = Object.freeze(/** @type {[number, number, number, number]} */ ([0.22, 0.15, 0.14, 0.19]));
    const signLocked = Object.freeze(/** @type {[number, number, number, number]} */ ([0.72, 0.25, 0.14, 0.18]));
    locator.rebaseReference(camCfg.getName(), {
      cameraName: camCfg.getName(),
      frame: pannedFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: [camCfg.privacyMasks[0]],
      lockedBoxes: new Map([
        ['living_tv', Object.freeze([tvLocked])],
        ['wall_sign', Object.freeze([signLocked])],
      ]),
      now: 2000,
    });

    // Subsequent locate for wall_sign on the same panned frame must return [0.72, 0.25, ...], not approx_box 0.60
    const nextRes = await locator.locate({
      cameraName: camCfg.getName(),
      frame: pannedFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: [camCfg.privacyMasks[1]],
      lockedBoxes: new Map([['wall_sign', Object.freeze([signLocked])]]),
      now: 3000,
    });
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.detections.length, 1);
    assert.equal(nextRes.detections[0].id, 'wall_sign');
    assert.ok(
      Math.abs(nextRes.detections[0].box[0] - 0.72) <= 0.015,
      'expected preserved sibling anchor ~0.72, got ' + String(nextRes.detections[0].box[0])
    );
  });

  it('SceneShiftMaskLocator falls back to req.lockedBoxes for unboxed http masks on mixed cameras', async () => {
    // Verify: on a mixed scene_shift + http camera where _references was captured only for scene_shift masks,
    // an unboxed http mask (no approx_box) with a lockedBoxes entry produces a shifted fallback detection instead
    // of empty detections.
    const camCfg = resolveCameraConfig({
      name: 'mixed_shift_http_cam',
      rtsp_url: 'rtsp://192.0.2.31:554/live0',
      mask_tracking: {fallback_detector: 'scene_shift'},
      privacy_masks: [
        {id: 'wall_sign', target: 'region', detector: 'scene_shift', approx_box: [0.6, 0.2, 0.14, 0.18]},
        {id: 'wall_tv', target: 'tv', detector: 'http'},
      ],
    });
    const signMask = camCfg.privacyMasks[0];
    const httpMask = camCfg.privacyMasks[1];
    assert.equal(httpMask.approxBox, null);

    const locator = new SceneShiftMaskLocator();
    const frame0 = createRoomSceneYuv({shiftX: 0, shiftY: 0});

    // Step 1: scene_shift group captures camera reference containing only wall_sign in anchors
    const initRes = await locator.locate({
      cameraName: camCfg.getName(),
      frame: frame0,
      width: FRAME_W,
      height: FRAME_H,
      masks: [signMask],
      lockedBoxes: new Map(),
      now: 1000,
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.detections.length, 1);

    // Step 2: shifted frame (+48px, +24px => +0.125, +0.1111) falls back for unboxed httpMask using req.lockedBoxes
    const shiftedFrame = createRoomSceneYuv({shiftX: 48, shiftY: 24});
    const tvLocked = Object.freeze(/** @type {[number, number, number, number]} */ ([0.2, 0.25, 0.22, 0.24]));
    const fallbackRes = await locator.locate({
      cameraName: camCfg.getName(),
      frame: shiftedFrame,
      width: FRAME_W,
      height: FRAME_H,
      masks: [httpMask],
      lockedBoxes: new Map([['wall_tv', Object.freeze([tvLocked])]]),
      now: 2000,
    });

    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.detector, 'scene_shift');
    assert.equal(fallbackRes.detections.length, 1);
    assert.equal(fallbackRes.detections[0].id, 'wall_tv');
    assert.ok(
      Math.abs(fallbackRes.detections[0].box[0] - (0.2 + 48 / FRAME_W)) <= 0.025,
      'expected shifted wall_tv x ~0.325, got ' + String(fallbackRes.detections[0].box[0])
    );
    assert.ok(
      Math.abs(fallbackRes.detections[0].box[1] - (0.25 + 24 / FRAME_H)) <= 0.03,
      'expected shifted wall_tv y ~0.3611, got ' + String(fallbackRes.detections[0].box[1])
    );
  });
});
