// Regression: preserve scene-change lock reference while any sibling mask remains in grace so multi-mask clears finish.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-78 (docs/regression/RT-78-multi-mask-grace-lock-reference-preservation.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {resolveCameraConfig} = require('../../src/infra/config');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../src/detection/tracker');
const {MaskLocatorRegistry} = require('../../src/detection/locators/locators');

const W = 192;
const H = 108;

/**
 * Generates a deterministic color YUV420p frame with distinct structural edges per scene variant.
 *
 * @param {number} variant - Scene index (`0` = room A, `1` = panned room B, `2` = panned-away room C).
 * @returns {Uint8Array}
 */
function createSceneFrame(variant) {
  const ySize = W * H;
  const uvSize = (W >> 1) * (H >> 1);
  const buf = new Uint8Array(ySize + uvSize * 2);
  buf.fill(104, ySize, ySize + uvSize);
  buf.fill(152, ySize + uvSize);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let val;
      if (variant === 0) {
        val = (((x >> 4) + (y >> 4)) % 2 === 0 ? 50 : 195) + (x % 32 < 8 ? 20 : 0);
      } else if (variant === 1) {
        val = (((x >> 3) + (y >> 5)) % 2 === 0 ? 190 : 45) + (y % 24 < 6 ? 25 : 0);
      } else {
        val = ((y >> 4) % 3 === 0 ? 210 : 40) + (x % 24 < 6 ? 18 : 0);
      }
      buf[row + x] = Math.max(16, Math.min(235, val));
    }
  }
  return buf;
}

/** @type {readonly [number, number, number, number]} */
const TV_BOX_A = Object.freeze([0.5, 0.15, 0.32, 0.3]);
/** @type {readonly [number, number, number, number]} */
const MIRROR_BOX_A = Object.freeze([0.05, 0.1, 0.18, 0.45]);
/** @type {readonly [number, number, number, number]} */
const TV_BOX_B = Object.freeze([0.16, 0.2, 0.32, 0.3]);

describe('Regression RT-78: Multi-Mask Grace Lock-Reference Preservation', () => {
  it('RT-78: preserves lock reference while a sibling mask is in grace when another mask locks or clears', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt78_multi_mask_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt78_multi',
      mask_tracking: {miss_threshold: 2, settle_secs: 1, probe_interval_secs: 2},
      privacy_masks: [
        {id: 'wall_tv', target: 'tv', approx_box: [0.5, 0.15, 0.32, 0.3]},
        {id: 'hallway_mirror', target: 'laptop', approx_box: [0.05, 0.1, 0.18, 0.45]},
      ],
    });
    const detectorName = camCfg.getPrivacyMasks()[0].detector;
    let phase = 'both';
    const backend = {
      name: detectorName,
      async locate() {
        if (phase === 'both') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([
              Object.freeze({target: 'tv', box: TV_BOX_A, score: 0.92}),
              Object.freeze({target: 'laptop', box: MIRROR_BOX_A, score: 0.88}),
            ]),
            durationMs: 1,
            ok: true,
          });
        }
        if (phase === 'tv_only') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([Object.freeze({target: 'tv', box: TV_BOX_B, score: 0.94})]),
            durationMs: 1,
            ok: true,
          });
        }
        return Object.freeze({
          detector: detectorName,
          detections: Object.freeze([]),
          durationMs: 1,
          ok: true,
        });
      },
    };
    const registry = new MaskLocatorRegistry().register(detectorName, backend);
    const tracker = new PrivacyMaskTracker(camCfg, {locators: registry, cacheDir: '', width: W, height: H});

    const frameA = createSceneFrame(0);
    const frameB = createSceneFrame(1);
    const frameC = createSceneFrame(2);

    // 1. Lock both masks on initial scene
    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 2000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[1].status, MASK_BOX_STATUSES.LOCKED);

    // 2. Pan to frameB where wall_tv locks at a new box while hallway_mirror pans out of frame (enters grace)
    tracker.evaluateFrame(frameB, 3000);
    tracker.evaluateFrame(frameB, 4000);
    phase = 'tv_only';
    await tracker.runProbe(frameB, 6000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.16, 0.2, 0.32, 0.3]);
    assert.equal(tracker.getMaskStates()[1].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[1].missCount, 1);

    // 3. Pan away to frameC while hallway_mirror is at miss 1 and wall_tv is locked:
    //    Probe 1 clears hallway_mirror (miss 2) and puts wall_tv into grace (miss 1);
    //    Probe 2 must still see confirmed pose change so wall_tv finishes clearing (miss 2) instead of stranding.
    tracker.evaluateFrame(frameC, 7000);
    tracker.evaluateFrame(frameC, 8000);
    phase = 'empty';
    await tracker.runProbe(frameC, 10000);
    assert.equal(tracker.getMaskStates()[1].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 1);

    await tracker.runProbe(frameC, 12000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getMaskStates()[0].missCount, 2);
    assert.equal(tracker.getActiveMasks().length, 0);
  });

  it('RT-78: clears a single panned-out sibling mask while another sibling stays locked on the new scene', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt78_sibling_lock_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt78_sibling_lock',
      mask_tracking: {miss_threshold: 2, settle_secs: 1, probe_interval_secs: 2},
      privacy_masks: [
        {id: 'wall_tv', target: 'tv', approx_box: [0.5, 0.15, 0.32, 0.3]},
        {id: 'hallway_mirror', target: 'laptop', approx_box: [0.05, 0.1, 0.18, 0.45]},
      ],
    });
    const detectorName = camCfg.getPrivacyMasks()[0].detector;
    let phase = 'both';
    const backend = {
      name: detectorName,
      async locate() {
        if (phase === 'both') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([
              Object.freeze({target: 'tv', box: TV_BOX_A, score: 0.92}),
              Object.freeze({target: 'laptop', box: MIRROR_BOX_A, score: 0.88}),
            ]),
            durationMs: 1,
            ok: true,
          });
        }
        return Object.freeze({
          detector: detectorName,
          detections: Object.freeze([Object.freeze({target: 'tv', box: TV_BOX_B, score: 0.94})]),
          durationMs: 1,
          ok: true,
        });
      },
    };
    const registry = new MaskLocatorRegistry().register(detectorName, backend);
    const tracker = new PrivacyMaskTracker(camCfg, {locators: registry, cacheDir: '', width: W, height: H});

    const frameA = createSceneFrame(0);
    const frameB = createSceneFrame(1);

    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 2000);

    // Pan to frameB: wall_tv stays visible (locks at TV_BOX_B), hallway_mirror panned out of frame
    tracker.evaluateFrame(frameB, 3000);
    tracker.evaluateFrame(frameB, 4000);
    phase = 'tv_only';
    await tracker.runProbe(frameB, 6000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[1].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[1].missCount, 1);

    // Follow-up probe on the same panned frame must clear hallway_mirror instead of stranding it in grace
    await tracker.runProbe(frameB, 8000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[1].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getMaskStates()[1].missCount, 2);
    assert.equal(tracker.getActiveMasks().length, 1);
  });
});
