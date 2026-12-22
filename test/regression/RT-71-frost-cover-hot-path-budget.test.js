// Regression: paintFrostCover exceeded 0.5 ms on 500x302 TV boxes and debug overlays rebuilt labels every frame.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-71 (docs/regression/RT-71-frost-cover-hot-path-budget.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {W, H, FRAME, resolveCameraConfig} = require('../../src/infra/config');
const {PrivacyMaskTracker} = require('../../src/detection/tracker');
const {FrostTemporalCache, paintFrostCover} = require('../../src/overlay/privacy-frost');
const {paintPrivacyDebugOverlay} = require('../../src/overlay/privacy-debug');

/** @type {readonly [number, number, number, number]} */
const TV_BOX = Object.freeze([0.5, 0.2, 0.39, 0.42]);

/**
 * Creates a deterministic 1280x720 YUV420p frame with high-frequency interior texture.
 *
 * @returns {Buffer}
 */
function createTexturedFrame() {
  const buf = Buffer.allocUnsafe(FRAME);
  const ySize = W * H;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      buf[row + x] = ((x >> 2) ^ (y >> 2)) & 1 ? 210 : 50;
    }
  }
  buf.fill(108, ySize, ySize + (ySize >> 2));
  buf.fill(152, ySize + (ySize >> 2));
  return buf;
}

describe('Regression RT-71: Frost Privacy Cover 0.5 ms Hot-Path Budget & Debug Label Memoization', () => {
  it('RT-71: uses the compact 8x frost grid (<= 2400 cells) and keeps memoized debug pills accurate', () => {
    const src = createTexturedFrame();
    const canvas = Buffer.from(src);
    const cache = new FrostTemporalCache();
    const slot = cache.acquire('eufy_bridge_mask_tv');

    paintFrostCover(canvas, TV_BOX, slot);

    // 500x302 TV box downsamples 8x to 63x38 = 2394 cells (4x smaller than 125x76 = 9500)
    assert.equal(slot.dw, 63);
    assert.equal(slot.dh, 38);
    assert.equal(slot.yBuf.length, 2394);
    assert.equal(canvas[10 * W + 10], src[10 * W + 10], 'RT-71: Outside pixels must stay untouched');

    // Verify interior frost smoothing eliminates checkerboard variance while damping bright scenes
    let sum = 0;
    let sumSq = 0;
    let n = 0;
    for (let y = 180; y < 400; y++) {
      const row = y * W;
      for (let x = 680; x < 1100; x++) {
        const v = canvas[row + x];
        sum += v;
        sumSq += v * v;
        n += 1;
      }
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    assert.ok(std < 8, 'RT-71: 8x frosted interior must stay smooth');
    assert.ok(mean < 95, 'RT-71: Smoked Obsidian tint must darken bright texture');

    // Verify memoized debug overlay pill updates cleanly across second boundaries without stale cache bleed
    const camCfg = resolveCameraConfig({
      name: 'rt71_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt71_cam',
      mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow'},
      privacy_masks: [
        {id: 'living_tv', target: 'region', detector: 'static', approx_box: [0.5, 0.2, 0.39, 0.42], cover: 'frost'},
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {cacheDir: ''});
    tracker.transitionTo('moving', 'test', 10_000);
    tracker.transitionTo('settling', 'test', 11_000);
    tracker.transitionTo('probing', 'test', 13_000);
    tracker.transitionTo('stable', 'test', 14_000);

    const frameAt14sA = Buffer.from(src);
    const frameAt14sB = Buffer.from(src);
    const frameAt15s = Buffer.from(src);
    paintPrivacyDebugOverlay(frameAt14sA, tracker, 14_200);
    paintPrivacyDebugOverlay(frameAt14sB, tracker, 14_800);
    paintPrivacyDebugOverlay(frameAt15s, tracker, 15_100);

    assert.equal(frameAt14sA.equals(frameAt14sB), true, 'RT-71: Same-second memoized debug render must be identical');
    assert.equal(frameAt14sA.equals(frameAt15s), false, 'RT-71: Next-second state pill must invalidate cache cleanly');
  });
});
