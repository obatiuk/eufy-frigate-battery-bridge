// Verify: Shared BT.709 YUV color styles, even-aligned YUV420p box bounds, and cached polygon scanline span tables.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for shared BT.709 (tv) YUV color styles, even-aligned YUV420p box clamping, and WeakMap-cached
 * even-odd polygon scanline span tables (src/overlay/privacy-geometry.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {W, H} = require('../../../src/infra/config');
const {
  boxRectScratch,
  makeYuvColorStyle,
  resolveBoxPixelRect,
  isAxisAlignedRectPolygon,
  buildPlaneScanlineSpans,
  getPolygonScanlineTable,
} = require('../../../src/overlay/privacy-geometry');

describe('Shared Privacy Overlay Geometry & BT.709 Styles (src/overlay/privacy-geometry.js)', () => {
  it('converts RGB tuples into frozen limited-range BT.709 (tv) YuvColorStyle records', () => {
    // Verify: makeYuvColorStyle maps black [0,0,0] to Y=16/U=128/V=128, white [255,255,255] to Y=235/U=128/V=128,
    // preserves alpha, and freezes the returned style object.
    const black = makeYuvColorStyle([0, 0, 0]);
    assert.equal(Object.isFrozen(black), true);
    assert.deepEqual(black, {y: 16, u: 128, v: 128, alpha: 1});

    const white = makeYuvColorStyle([255, 255, 255], 0.54);
    assert.equal(Object.isFrozen(white), true);
    assert.deepEqual(white, {y: 235, u: 128, v: 128, alpha: 0.54});

    const blue = makeYuvColorStyle([0, 0, 255], 0.82);
    assert.equal(blue.y, 32);
    assert.equal(blue.u, 240);
    assert.equal(blue.v, 118);
    assert.equal(blue.alpha, 0.82);
  });

  it('resolves normalized boxes into clamped even-aligned YUV420p pixel rectangles in boxRectScratch', () => {
    // Verify: resolveBoxPixelRect clamps to [0, W] x [0, H], aligns edges outward to even 2x2 chroma boundaries,
    // and rejects empty, negative, or out-of-frame boxes.
    assert.equal(resolveBoxPixelRect([0.25, 0.25, 0.25, 0.25]), true);
    assert.deepEqual(boxRectScratch, {x0: 320, y0: 180, x1: 640, y1: 360, rw: 320, rh: 180});

    assert.equal(resolveBoxPixelRect([101 / W, 51 / H, 100 / W, 60 / H]), true);
    assert.equal(boxRectScratch.x0, 100);
    assert.equal(boxRectScratch.y0, 50);
    assert.equal(boxRectScratch.x1, 202);
    assert.equal(boxRectScratch.y1, 112);
    assert.equal(boxRectScratch.x0 & 1, 0);
    assert.equal(boxRectScratch.y0 & 1, 0);
    assert.equal(boxRectScratch.x1 & 1, 0);
    assert.equal(boxRectScratch.y1 & 1, 0);

    assert.equal(resolveBoxPixelRect([-0.1, -0.1, 1.5, 1.5]), true);
    assert.deepEqual(boxRectScratch, {x0: 0, y0: 0, x1: W, y1: H, rw: W, rh: H});

    assert.equal(resolveBoxPixelRect([0.2, 0.2, 0, 0.3]), false);
    assert.equal(resolveBoxPixelRect([0.2, 0.2, 0.3, -0.1]), false);
    assert.equal(resolveBoxPixelRect([1.1, 0.2, 0.2, 0.2]), false);
  });

  it('detects axis-aligned 4-corner rectangles and builds cached luma/chroma scanline span tables', () => {
    // Verify: isAxisAlignedRectPolygon distinguishes 4-corner rectangles from skewed/concave shapes,
    // buildPlaneScanlineSpans emits clamped luma/chroma horizontal spans, and getPolygonScanlineTable
    // memoizes frozen tables per polygon reference in polygonScanlineCache.
    const rectPts = Float64Array.from([100, 80, 420, 80, 420, 260, 100, 260]);
    assert.equal(isAxisAlignedRectPolygon(rectPts, {x0: 100, y0: 80, x1: 420, y1: 260}), true);

    const trapPts = Float64Array.from([100, 80, 400, 80, 420, 260, 100, 260]);
    assert.equal(isAxisAlignedRectPolygon(trapPts, {x0: 100, y0: 80, x1: 420, y1: 260}), false);

    const triPts = Float64Array.from([100, 80, 420, 80, 100, 260]);
    assert.equal(isAxisAlignedRectPolygon(triPts, {x0: 100, y0: 80, x1: 420, y1: 260}), false);

    const lumaSpans = buildPlaneScanlineSpans(rectPts, {yStart: 80, yEnd: 84, xMin: 100, xMax: 420, scale: 1});
    assert.deepEqual([...lumaSpans.rowOffsets], [0, 2, 4, 6, 8]);
    assert.deepEqual([...lumaSpans.spans], [100, 420, 100, 420, 100, 420, 100, 420]);

    const chromaSpans = buildPlaneScanlineSpans(rectPts, {yStart: 40, yEnd: 42, xMin: 50, xMax: 210, scale: 2});
    assert.deepEqual([...chromaSpans.rowOffsets], [0, 2, 4]);
    assert.deepEqual([...chromaSpans.spans], [50, 210, 50, 210]);

    assert.equal(getPolygonScanlineTable(null), null);
    assert.equal(
      getPolygonScanlineTable(Object.freeze([/** @type {const} */ ([0.1, 0.1]), /** @type {const} */ ([0.2, 0.2])])),
      null
    );

    /** @type {ReadonlyArray<readonly [number, number]>} */
    const rectPoly = Object.freeze([
      /** @type {const} */ ([0.25, 0.25]),
      /** @type {const} */ ([0.5, 0.25]),
      /** @type {const} */ ([0.5, 0.5]),
      /** @type {const} */ ([0.25, 0.5]),
    ]);
    const rectTable = getPolygonScanlineTable(rectPoly);
    assert.ok(rectTable);
    assert.equal(Object.isFrozen(rectTable), true);
    assert.equal(rectTable.isAxisAlignedRect, true);
    assert.equal(rectTable.spans.length, 0);
    assert.equal(rectTable.chromaSpans.length, 0);
    assert.equal(getPolygonScanlineTable(rectPoly), rectTable, 'Repeated lookup must return cached WeakMap instance');

    /** @type {ReadonlyArray<readonly [number, number]>} */
    const lPoly = Object.freeze([
      /** @type {const} */ ([0.1, 0.1]),
      /** @type {const} */ ([0.25, 0.1]),
      /** @type {const} */ ([0.25, 0.35]),
      /** @type {const} */ ([0.5, 0.35]),
      /** @type {const} */ ([0.5, 0.5]),
      /** @type {const} */ ([0.1, 0.5]),
    ]);
    const lTable = getPolygonScanlineTable(lPoly);
    assert.ok(lTable);
    assert.equal(lTable.isAxisAlignedRect, false);
    assert.equal(lTable.x0, 128);
    assert.equal(lTable.y0, 72);
    assert.equal(lTable.x1, 640);
    assert.equal(lTable.y1, 360);
    // Top arm row (ly = 10 -> y = 82) spans only [128, 320), excluding concave notch [320, 640)
    const topStart = lTable.rowOffsets[10];
    const topEnd = lTable.rowOffsets[11];
    assert.deepEqual([...lTable.spans.slice(topStart, topEnd)], [128, 320]);
    // Bottom arm row (ly = 220 -> y = 292) spans full [128, 640)
    const botStart = lTable.rowOffsets[220];
    const botEnd = lTable.rowOffsets[221];
    assert.deepEqual([...lTable.spans.slice(botStart, botEnd)], [128, 640]);
    assert.equal(getPolygonScanlineTable(lPoly), lTable);
  });
});
