// Verify: In-feed privacy debug overlay modes, polygon/candidate outlines, and per-tracker state pill isolation.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for in-feed calibration `debug_overlay` (`outline`, `grid`, `full`, polygon/candidate outlines,
 * and per-tracker state pill isolation) (src/overlay/privacy-debug.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {W, H, FRAME, resolveCameraConfig} = require('../../../src/infra/config');
const {MASK_TRACKER_STATES} = require('../../../src/domain/mask-states');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {paintPrivacyDebugOverlay} = require('../../../src/overlay/privacy-debug');

const HALF_W = W >> 1;
const Y_SIZE = W * H;
const UV_SIZE = HALF_W * (H >> 1);

/**
 * Creates a clean YUV420p frame with high-frequency checkerboard pattern.
 *
 * @param {number} [baseY=180] - Base luma for high squares.
 * @param {number} [altY=40] - Alternate luma for low squares.
 * @param {number} [uVal=100] - Constant U chroma.
 * @param {number} [vVal=160] - Constant V chroma.
 * @returns {Buffer}
 */
function createCheckerYuvFrame(baseY = 180, altY = 40, uVal = 100, vVal = 160) {
  const buf = Buffer.allocUnsafe(FRAME);
  for (let y = 0; y < H; y++) {
    const rowOff = y * W;
    const ty = (y >> 2) & 1;
    for (let x = 0; x < W; x++) {
      const tx = (x >> 2) & 1;
      buf[rowOff + x] = (tx ^ ty) === 0 ? baseY : altY;
    }
  }
  buf.fill(uVal, Y_SIZE, Y_SIZE + UV_SIZE);
  buf.fill(vVal, Y_SIZE + UV_SIZE, FRAME);
  return buf;
}

/**
 * Counts how many luma pixels differ between two YUV420p frames inside a rectangle `[x0, x1) x [y0, y1)`.
 *
 * @param {Uint8Array} bufA - First YUV420p buffer.
 * @param {Uint8Array} bufB - Second YUV420p buffer.
 * @param {number} x0 - Left X.
 * @param {number} y0 - Top Y.
 * @param {number} x1 - Right X (exclusive).
 * @param {number} y1 - Bottom Y (exclusive).
 * @returns {number}
 */
function countDiffLumaPixels(bufA, bufB, x0, y0, x1, y1) {
  let diff = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * W;
    for (let x = x0; x < x1; x++) {
      if (bufA[row + x] !== bufB[row + x]) {
        diff += 1;
      }
    }
  }
  return diff;
}

describe('In-Feed Privacy Debug Overlay Painter (src/overlay/privacy-debug.js)', () => {
  it('renders debug_overlay modes (off/outline/grid/full), state pill, hints, and distinct colors', async () => {
    // Verify: paintPrivacyDebugOverlay is a no-op for "off", draws 2px outline + label + state pill + approx_box
    // corner L hints for "outline", adds 10x10 normalized coordinate ruler for "grid", highlights 48x27 changed
    // scene tiles for "full", and switches colors for LOCKED vs SETTLING/MOVING vs GRACE.
    const camCfg = resolveCameraConfig({
      name: 'nursery_cam',
      rtsp_url: 'rtsp://192.0.2.20:554/live0',
      mask_tracking: {
        debug_overlay: 'off',
        debug_color: 'yellow',
        settle_secs: 2,
      },
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.5, 0.2, 0.3, 0.3],
          cover: 'none',
        },
      ],
    });
    const mockLocator = {
      name: 'onnx',
      locate: async () =>
        Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([
            Object.freeze({target: 'tv', box: /** @type {const} */ ([0.52, 0.22, 0.28, 0.28]), score: 0.91}),
          ]),
          durationMs: 12,
          ok: true,
        }),
    };
    const tracker = new PrivacyMaskTracker(camCfg, {locators: {onnx: mockLocator}, cacheDir: ''});
    const base = Buffer.alloc(FRAME, 0x30);
    base.fill(0x80, Y_SIZE);

    await tracker.runProbe(base, 5000);

    // 1. "off" modifies zero pixels
    const offBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(offBuf, tracker, 9000);
    assert.equal(offBuf.equals(base), true, 'debug_overlay="off" must modify zero pixels');

    // 2. "outline" draws yellow box outline, label, approx_box hint corner L's, and top-center state pill
    tracker.setDebugOverlayOverride('outline', 60_000, 9000);
    const outlineBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(outlineBuf, tracker, 9000);
    assert.equal(outlineBuf.equals(base), false, 'debug_overlay="outline" must paint debug chrome');
    // Top-center state pill area must be painted
    assert.ok(countDiffLumaPixels(outlineBuf, base, W / 2 - 80, 4, W / 2 + 80, 24) > 50, 'State pill must be drawn');
    // Box outline edge must be painted (approx x0 around 0.50*W..0.52*W)
    const activeBox = tracker.getActiveMasks()[0].coverBox;
    const bx0 = Math.floor(activeBox[0] * W) & ~1;
    const by0 = Math.floor(activeBox[1] * H) & ~1;
    assert.ok(
      countDiffLumaPixels(outlineBuf, base, bx0, by0, bx0 + 40, by0 + 4) > 20,
      'Active box top outline must be drawn'
    );
    // Interior of empty region (0.1..0.3, 0.5..0.7) has no grid lines in outline mode
    const emptyRegionOutlineDiff = countDiffLumaPixels(outlineBuf, base, 120, 350, 260, 450);
    assert.equal(emptyRegionOutlineDiff, 0, 'outline mode must NOT draw coordinate grid lines');

    // 3. "grid" adds 10x10 normalized coordinate ruler lines (0.1..0.9 -> x=128, 256... y=72, 144, 360...)
    tracker.setDebugOverlayOverride('grid', 60_000, 9000);
    const gridBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(gridBuf, tracker, 9000);
    const gridDiffVsOutline = countDiffLumaPixels(gridBuf, outlineBuf, 120, 350, 260, 450);
    assert.ok(gridDiffVsOutline > 40, 'grid mode must draw normalized 0.1..0.9 coordinate grid lines');

    // 4. "full" adds changed 48x27 scene-change tile markers when tiles changed
    const movedScene = createCheckerYuvFrame(210, 40, 128, 128);
    tracker.evaluateFrame(base, 9500);
    tracker.evaluateFrame(movedScene, 10_000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    tracker.setDebugOverlayOverride('full', 60_000, 10_000);
    const fullBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(fullBuf, tracker, 10_000);

    // Compare against grid mode in the same MOVING state
    tracker.setDebugOverlayOverride('grid', 60_000, 10_000);
    const movingGridBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(movingGridBuf, tracker, 10_000);
    assert.ok(
      countDiffLumaPixels(fullBuf, movingGridBuf, 0, 0, W, H) > 100,
      'full mode must render changed 48x27 scene-change tile markers on top of grid'
    );

    // MOVING outline uses Amber-Orange dashed line instead of solid Yellow locked outline
    tracker.setDebugOverlayOverride('outline', 60_000, 10_000);
    const movingOutlineBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(movingOutlineBuf, tracker, 10_000);
    assert.equal(
      movingOutlineBuf.equals(outlineBuf),
      false,
      'MOVING state must render distinct Amber-Orange dashed outline and MOVING state pill'
    );
  });

  it('strokes polygon and sub-threshold candidate debug edges without rectangular bbox bleed', async () => {
    // Verify: debug_overlay strokes actual polygon edges without drawing outside bbox corners and paints dashed
    // amber outlines for sub-threshold candidate previews.
    const dbgBase = Buffer.alloc(FRAME, 0x30);
    dbgBase.fill(0x80, Y_SIZE);

    // 1. Debug overlay strokes actual triangle edges (diagonal hypotenuse painted, outside bbox corner untouched)
    const camCfg = resolveCameraConfig({
      name: 'tri_cam',
      rtsp_url: 'rtsp://192.0.2.21:554/live0',
      mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow'},
      privacy_masks: [
        {
          id: 'tri_zone',
          target: 'region',
          detector: 'static',
          polygon: [
            [0.2, 0.2],
            [0.6, 0.2],
            [0.2, 0.6],
          ],
          cover: 'none',
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {cacheDir: ''});
    const dbgBuf = Buffer.from(dbgBase);
    paintPrivacyDebugOverlay(dbgBuf, tracker, 1000);

    // Hypotenuse goes from (0.6, 0.2) = (768, 144) to (0.2, 0.6) = (256, 432); midpoint = (512, 288)
    assert.ok(
      countDiffLumaPixels(dbgBuf, dbgBase, 504, 280, 520, 296) > 5,
      'Debug overlay must stroke the actual diagonal polygon hypotenuse'
    );
    // Bottom-right corner of the bounding box (0.6, 0.6) = (768, 432) is outside the triangle and must NOT be stroked
    assert.equal(
      countDiffLumaPixels(dbgBuf, dbgBase, 740, 410, 772, 436),
      0,
      'Debug overlay must not draw a rectangular corner outside a triangle polygon'
    );

    // 2. Sub-threshold candidate preview paints dashed amber outline in debug_overlay
    const candCfg = resolveCameraConfig({
      name: 'cand_dbg_cam',
      rtsp_url: 'rtsp://192.0.2.22:554/live0',
      mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow'},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', min_confidence: 0.4, cover: 'frost'}],
    });
    const candTracker = new PrivacyMaskTracker(candCfg, {
      cacheDir: '',
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([]),
              candidates: Object.freeze([
                Object.freeze({
                  target: 'tv',
                  box: /** @type {const} */ ([0.4, 0.3, 0.2, 0.2]),
                  score: 0.29,
                  detector: 'onnx',
                }),
              ]),
            });
          },
        },
      },
    });
    await candTracker.runProbe(dbgBase, 1000);
    assert.equal(candTracker.getActiveMasks().length, 0);
    assert.equal(candTracker.getCandidateMasks().length, 1);

    const candDbgBuf = Buffer.from(dbgBase);
    paintPrivacyDebugOverlay(candDbgBuf, candTracker, 1000);
    // Top edge of candidate box [0.4, 0.3, 0.2, 0.2] -> x in [512, 768], y = 216
    assert.ok(
      countDiffLumaPixels(candDbgBuf, dbgBase, 512, 214, 768, 220) > 20,
      'Debug overlay must paint dashed outline for sub-threshold candidate preview'
    );
  });

  it('draws alternating trackers in STABLE vs SETTLING states with isolated pill text and zero cross-talk', () => {
    // Verify: two trackers in different states (MASK:STABLE 12s vs MASK:SETTLE 1.4s) drawn alternately each render
    // their own exact state pill pixels without cross-talk across trackers or timestamps.
    const makeTracker = (/** @type {string} */ name) =>
      new PrivacyMaskTracker(
        resolveCameraConfig({
          name,
          rtsp_url: 'rtsp://192.0.2.23:554/' + name,
          mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow', settle_secs: 2},
          privacy_masks: [
            {id: 'zone', target: 'region', detector: 'static', approx_box: [0.3, 0.3, 0.2, 0.2], cover: 'none'},
          ],
        }),
        {cacheDir: ''}
      );

    const base = Buffer.alloc(FRAME, 0x30);
    base.fill(0x80, Y_SIZE);
    const movedScene = createCheckerYuvFrame(210, 40, 128, 128);

    const stableTracker = makeTracker('pill_stable_cam');
    stableTracker.transitionTo('moving', 'test', 8000);
    stableTracker.transitionTo('settling', 'test', 8500);
    stableTracker.transitionTo('probing', 'test', 9500);
    stableTracker.transitionTo('stable', 'test', 10_000);

    const settleTracker = makeTracker('pill_settle_cam');
    settleTracker.evaluateFrame(base, 20_000);
    settleTracker.evaluateFrame(movedScene, 21_000);
    settleTracker.evaluateFrame(movedScene, 21_800);
    assert.equal(settleTracker.getState(), MASK_TRACKER_STATES.SETTLING);

    const now = 22_400; // stableTracker = MASK:STABLE 12s; settleTracker = MASK:SETTLE 1.4s
    assert.equal(settleTracker.getSettlingRemainingMs(now), 1400);

    const refStable12 = Buffer.from(base);
    paintPrivacyDebugOverlay(refStable12, stableTracker, now);

    const refStable05 = Buffer.from(base);
    paintPrivacyDebugOverlay(refStable05, stableTracker, 15_400);
    assert.ok(
      countDiffLumaPixels(refStable12, refStable05, W / 2 - 80, 4, W / 2 + 80, 24) > 0,
      'Precondition: MASK:STABLE 12s and MASK:STABLE 05s must render distinct pill glyph pixels'
    );
    // Restore stableTracker to 12s reference before alternating
    const restoredStable12 = Buffer.from(base);
    paintPrivacyDebugOverlay(restoredStable12, stableTracker, now);
    assert.equal(restoredStable12.equals(refStable12), true);

    const refSettle14 = Buffer.from(base);
    paintPrivacyDebugOverlay(refSettle14, settleTracker, now);

    const refSettle07 = Buffer.from(base);
    paintPrivacyDebugOverlay(refSettle07, settleTracker, 23_100);
    assert.ok(
      countDiffLumaPixels(refSettle14, refSettle07, W / 2 - 80, 4, W / 2 + 80, 24) > 0,
      'Precondition: MASK:SETTLE 1.4s and MASK:SETTLE 0.7s must render distinct pill glyph pixels'
    );
    assert.ok(
      countDiffLumaPixels(refStable12, refSettle14, W / 2 - 80, 4, W / 2 + 80, 24) > 10,
      'Precondition: MASK:STABLE 12s and MASK:SETTLE 1.4s must render distinct pill text and accent'
    );

    const otherStableTracker = makeTracker('pill_other_stable_cam');
    otherStableTracker.transitionTo('moving', 'test', 15_000);
    otherStableTracker.transitionTo('settling', 'test', 16_000);
    otherStableTracker.transitionTo('probing', 'test', 16_500);
    otherStableTracker.transitionTo('stable', 'test', 17_000); // MASK:STABLE 05s at now = 22_400

    const otherSettleTracker = makeTracker('pill_other_settle_cam');
    otherSettleTracker.evaluateFrame(base, 20_000);
    otherSettleTracker.evaluateFrame(movedScene, 20_500);
    otherSettleTracker.evaluateFrame(movedScene, 21_100); // MASK:SETTLE 0.7s at now = 22_400
    assert.equal(otherSettleTracker.getSettlingRemainingMs(now), 700);

    const refOtherStable05 = Buffer.from(base);
    paintPrivacyDebugOverlay(refOtherStable05, otherStableTracker, now);
    const refOtherSettle07 = Buffer.from(base);
    paintPrivacyDebugOverlay(refOtherSettle07, otherSettleTracker, now);

    // Alternate rendering across trackers in different states and ages and verify byte-exact isolation on every pass
    for (let pass = 0; pass < 4; pass++) {
      const altStable = Buffer.from(base);
      paintPrivacyDebugOverlay(altStable, stableTracker, now);
      assert.equal(
        altStable.equals(refStable12),
        true,
        'Alternating pass ' + pass + ': stableTracker must keep exact MASK:STABLE 12s output without cross-talk'
      );

      const altSettle = Buffer.from(base);
      paintPrivacyDebugOverlay(altSettle, settleTracker, now);
      assert.equal(
        altSettle.equals(refSettle14),
        true,
        'Alternating pass ' + pass + ': settleTracker must keep exact MASK:SETTLE 1.4s output without cross-talk'
      );

      const altOtherStable = Buffer.from(base);
      paintPrivacyDebugOverlay(altOtherStable, otherStableTracker, now);
      assert.equal(altOtherStable.equals(refOtherStable05), true);

      const altOtherSettle = Buffer.from(base);
      paintPrivacyDebugOverlay(altOtherSettle, otherSettleTracker, now);
      assert.equal(altOtherSettle.equals(refOtherSettle07), true);
    }
  });
});
