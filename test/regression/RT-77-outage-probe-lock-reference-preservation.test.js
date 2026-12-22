// Regression: preserve scene-change lock reference across failed detector probes so post-outage pans snap and clear.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-77 (docs/regression/RT-77-outage-probe-lock-reference-preservation.md).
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
 * Generates a deterministic color YUV420p frame with distinct structural edges per variant.
 *
 * @param {number} variant - Scene pattern index (0 = pre-pan, 1 = post-pan).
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
      const val =
        variant === 0
          ? (((x >> 4) + (y >> 4)) % 2 === 0 ? 50 : 195) + (x % 32 < 8 ? 20 : 0)
          : (((x >> 3) + (y >> 5)) % 2 === 0 ? 190 : 45) + (y % 24 < 6 ? 25 : 0);
      buf[row + x] = Math.max(16, Math.min(235, val));
    }
  }
  return buf;
}

/** @type {readonly [number, number, number, number]} */
const INITIAL_BOX = Object.freeze([0.5, 0.15, 0.32, 0.3]);
/** @type {readonly [number, number, number, number]} */
const RECOVERED_BOX = Object.freeze([0.48, 0.16, 0.32, 0.3]);

describe('Regression RT-77: Outage Probe Lock-Reference Preservation', () => {
  it('RT-77: preserves lock reference across failed probes so recovery snaps instead of EMA-blending', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt77_snap_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt77_snap',
      mask_tracking: {miss_threshold: 2, settle_secs: 1, probe_interval_secs: 2},
      privacy_masks: [{id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35]}],
    });
    const detectorName = camCfg.getPrivacyMasks()[0].detector;
    let mode = 'initial';
    const backend = {
      name: detectorName,
      async locate() {
        if (mode === 'initial') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([Object.freeze({target: 'tv', box: INITIAL_BOX, score: 0.91})]),
            durationMs: 1,
            ok: true,
          });
        }
        if (mode === 'outage') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([]),
            durationMs: 1,
            ok: false,
            error: 'detector unavailable',
          });
        }
        return Object.freeze({
          detector: detectorName,
          detections: Object.freeze([Object.freeze({target: 'tv', box: RECOVERED_BOX, score: 0.93})]),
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
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.15, 0.32, 0.3]);

    // Camera pans to frameB while detector is in outage
    tracker.evaluateFrame(frameB, 3000);
    tracker.evaluateFrame(frameB, 4000);
    mode = 'outage';
    await tracker.runProbe(frameB, 6000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.15, 0.32, 0.3]);

    // Detector recovers on frameB: preserved pose change must snap directly to [0.48, 0.16, 0.32, 0.3]
    mode = 'recovered';
    await tracker.runProbe(frameB, 8000);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.48, 0.16, 0.32, 0.3]);
  });

  it('RT-77: clears a panned-away mask after outage recovery instead of holding a phantom box forever', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt77_clear_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt77_clear',
      mask_tracking: {miss_threshold: 2, settle_secs: 1, probe_interval_secs: 2},
      privacy_masks: [{id: 'wall_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35]}],
    });
    const detectorName = camCfg.getPrivacyMasks()[0].detector;
    let mode = 'initial';
    const backend = {
      name: detectorName,
      async locate() {
        if (mode === 'initial') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([Object.freeze({target: 'tv', box: INITIAL_BOX, score: 0.91})]),
            durationMs: 1,
            ok: true,
          });
        }
        if (mode === 'outage') {
          return Object.freeze({
            detector: detectorName,
            detections: Object.freeze([]),
            durationMs: 1,
            ok: false,
            error: 'detector unavailable',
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

    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 2000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);

    // Camera pans completely away from the TV during a detector outage
    tracker.evaluateFrame(frameB, 3000);
    tracker.evaluateFrame(frameB, 4000);
    mode = 'outage';
    await tracker.runProbe(frameB, 6000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[0].missCount, 0);

    // Detector recovers with 0 detections on frameB: preserved pose change must advance grace -> cleared
    mode = 'empty';
    await tracker.runProbe(frameB, 8000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 1);

    await tracker.runProbe(frameB, 10000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getActiveMasks().length, 0);
  });
});
