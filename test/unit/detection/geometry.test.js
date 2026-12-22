// Verify: Pure 2D privacy-mask box, polygon, IoU, projection, expansion, clamping, EMA blending,
// and distance comparator helpers in src/detection/geometry.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure 2D privacy-mask box, polygon, IoU, projection, expansion, clamping,
 * EMA blending, hint containment, and distance comparator helpers (src/detection/geometry.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  HALF_DIVISOR,
  MIN_BOX_EXTENT,
  clampUnit,
  normalizeBox,
  boxToPolygon,
  computePolygonArea,
  normalizePolygon,
  computePolygonBounds,
  translatePolygon,
  projectPolygonToBox,
  expandPolygon,
  computeBoxIoU,
  computeMaxEdgeDelta,
  computeCenterDistSq,
  expandNormalizedBox,
  blendBoxEma,
  isInsideHintRegion,
  comparePairsByDistance,
} = require('../../../src/detection/geometry');

const FLOAT_EPS = 1e-9;

/**
 * Asserts two numbers are equal within floating-point tolerance.
 *
 * @param {number} actual - Computed value.
 * @param {number} expected - Expected literal value.
 * @param {number} [eps=FLOAT_EPS] - Tolerance.
 */
function assertClose(actual, expected, eps = FLOAT_EPS) {
  assert.ok(Math.abs(actual - expected) <= eps, 'expected ' + String(actual) + ' ~= ' + String(expected));
}

describe('detection geometry helpers', () => {
  it('exports shared math constants and clamps unit coordinates', () => {
    // Verify: HALF_DIVISOR, MIN_BOX_EXTENT, and clampUnit enforce [0, 1] bounds.
    assert.equal(HALF_DIVISOR, 2);
    assert.equal(MIN_BOX_EXTENT, 1e-4);
    assert.equal(clampUnit(-0.5), 0);
    assert.equal(clampUnit(0), 0);
    assert.equal(clampUnit(0.42), 0.42);
    assert.equal(clampUnit(1), 1);
    assert.equal(clampUnit(1.75), 1);
  });

  it('normalizes boxes, clamps edges into [0, 1], freezes tuples, and rejects invalid input', () => {
    // Verify: normalizeBox filters malformed/degenerate boxes and freezes valid normalized boxes.
    assert.equal(normalizeBox(null), null);
    assert.equal(normalizeBox([0.1, 0.2, 0.3]), null);
    assert.equal(normalizeBox([NaN, 0.2, 0.3, 0.4]), null);
    assert.equal(normalizeBox([0.1, 0.2, Infinity, 0.4]), null);
    assert.equal(normalizeBox([0.1, 0.2, 0, 0.4]), null);
    assert.equal(normalizeBox([0.1, 0.2, 1e-4, 0.4]), null);

    const interior = normalizeBox([0.1, 0.2, 0.3, 0.4]);
    assert.ok(interior);
    assert.deepEqual(interior, [0.1, 0.2, 0.3, 0.4]);
    assert.equal(Object.isFrozen(interior), true);

    const clamped = normalizeBox([-0.1, 0.8, 0.5, 0.4]);
    assert.ok(clamped);
    assertClose(clamped[0], 0);
    assertClose(clamped[1], 0.8);
    assertClose(clamped[2], 0.4);
    assertClose(clamped[3], 0.2);

    const fullyOutside = normalizeBox([1.2, 0.2, 0.2, 0.2]);
    assert.equal(fullyOutside, null);
  });

  it('converts boxes to deeply frozen clockwise 4-corner polygons', () => {
    // Verify: boxToPolygon maps [x, y, w, h] clockwise starting at top-left and clamps overflow.
    const poly = boxToPolygon([0.1, 0.2, 0.3, 0.4]);
    assert.equal(poly.length, 4);
    assertClose(poly[0][0], 0.1);
    assertClose(poly[0][1], 0.2);
    assertClose(poly[1][0], 0.1);
    assertClose(poly[1][1], 0.6);
    assertClose(poly[2][0], 0.4);
    assertClose(poly[2][1], 0.6);
    assertClose(poly[3][0], 0.4);
    assertClose(poly[3][1], 0.2);
    assert.equal(Object.isFrozen(poly), true);
    for (const pt of poly) {
      assert.equal(Object.isFrozen(pt), true);
    }

    const clamped = boxToPolygon([0.8, 0.9, 0.5, 0.5]);
    assert.deepEqual(clamped, [
      [0.8, 0.9],
      [0.8, 1],
      [1, 1],
      [1, 0.9],
    ]);
  });

  it('computes unsigned polygon area and validates/normalizes polygons', () => {
    // Verify: computePolygonArea ignores winding order and normalizePolygon rejects degenerate input.
    assertClose(
      computePolygonArea([
        [0, 0],
        [0, 0.5],
        [0.4, 0.5],
        [0.4, 0],
      ]),
      0.2
    );
    assertClose(
      computePolygonArea([
        [0, 0],
        [0.4, 0],
        [0, 0.5],
      ]),
      0.1
    );
    assertClose(
      computePolygonArea([
        [0.1, 0.1],
        [0.5, 0.5],
        [0.9, 0.9],
      ]),
      0
    );

    assert.equal(normalizePolygon('bad'), null);
    assert.equal(
      normalizePolygon([
        [0, 0],
        [1, 1],
      ]),
      null
    );
    assert.equal(normalizePolygon([[0, 0], [0.5], [0.5, 0.5]]), null);
    assert.equal(
      normalizePolygon([
        [0, 0],
        [NaN, 0.5],
        [0.5, 0.5],
      ]),
      null
    );
    assert.equal(
      normalizePolygon([
        [0.1, 0.1],
        [0.2, 0.2],
        [0.3, 0.3],
      ]),
      null
    );

    const tri = normalizePolygon([
      [-0.2, 0.1],
      [0.5, 1.4],
      [0.6, 0.2],
    ]);
    assert.ok(tri);
    assert.deepEqual(tri, [
      [0, 0.1],
      [0.5, 1],
      [0.6, 0.2],
    ]);
    assert.equal(Object.isFrozen(tri), true);
    assert.equal(Object.isFrozen(tri[0]), true);
  });

  it('computes polygon bounds, translates with clamping, projects shapes, and expands with bottom pad', () => {
    // Verify: polygon transform helpers preserve shape, clamp to [0, 1], and avoid allocations on no-ops.
    const poly = Object.freeze([
      Object.freeze(/** @type {const} */ ([0.2, 0.2])),
      Object.freeze(/** @type {const} */ ([0.2, 0.6])),
      Object.freeze(/** @type {const} */ ([0.6, 0.6])),
      Object.freeze(/** @type {const} */ ([0.4, 0.2])),
    ]);
    const bounds = computePolygonBounds(poly);
    assertClose(bounds[0], 0.2);
    assertClose(bounds[1], 0.2);
    assertClose(bounds[2], 0.4);
    assertClose(bounds[3], 0.4);
    assert.equal(Object.isFrozen(bounds), true);

    assert.equal(translatePolygon(poly, 0, 0), poly);
    const shifted = translatePolygon(poly, 0.5, -0.3);
    assertClose(shifted[0][0], 0.7);
    assertClose(shifted[0][1], 0);
    assertClose(shifted[2][0], 1);
    assertClose(shifted[2][1], 0.3);

    const projected = projectPolygonToBox(poly, [0.1, 0.3, 0.2, 0.4]);
    assertClose(projected[0][0], 0.1);
    assertClose(projected[0][1], 0.3);
    assertClose(projected[2][0], 0.3);
    assertClose(projected[2][1], 0.7);
    assertClose(projected[3][0], 0.2);
    assertClose(projected[3][1], 0.3);

    assert.equal(expandPolygon(poly, 0, 0), poly);
    const expanded = expandPolygon(poly, 0.1, 0.25);
    assertClose(expanded[0][0], 0.16);
    assertClose(expanded[0][1], 0.16);
    assertClose(expanded[1][1], 0.74);
    assertClose(expanded[2][0], 0.64);
    assertClose(expanded[2][1], 0.74);
  });

  it('computes IoU, max edge delta, center distance squared, expanded boxes, and EMA blending', () => {
    // Verify: box metric and smoothing helpers match exact geometric definitions and clamp edges.
    assert.equal(computeBoxIoU([0, 0, 0.2, 0.2], [0.5, 0.5, 0.2, 0.2]), 0);
    assert.equal(computeBoxIoU([0, 0, 0.2, 0.2], [0.2, 0, 0.2, 0.2]), 0);
    assertClose(computeBoxIoU([0.1, 0.2, 0.3, 0.4], [0.1, 0.2, 0.3, 0.4]), 1);
    assertClose(computeBoxIoU([0, 0, 0.4, 0.4], [0.2, 0, 0.4, 0.4]), 1 / 3);

    assertClose(computeMaxEdgeDelta([0.1, 0.2, 0.3, 0.4], [0.1, 0.2, 0.3, 0.4]), 0);
    assertClose(computeMaxEdgeDelta([0.1, 0.2, 0.3, 0.4], [0.14, 0.2, 0.3, 0.4]), 0.04);
    assertClose(computeMaxEdgeDelta([0.1, 0.2, 0.3, 0.4], [0.1, 0.12, 0.3, 0.4]), 0.08);
    assertClose(computeMaxEdgeDelta([0.1, 0.2, 0.3, 0.4], [0.1, 0.2, 0.42, 0.4]), 0.12);
    assertClose(computeMaxEdgeDelta([0.1, 0.2, 0.3, 0.4], [0.1, 0.2, 0.3, 0.25]), 0.15);

    assertClose(computeCenterDistSq([0, 0, 0.2, 0.2], [0.3, 0.4, 0.2, 0.2]), 0.25);

    /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
    const base = Object.freeze([0.2, 0.2, 0.4, 0.4]);
    assert.equal(expandNormalizedBox(base, 0, 0), base);
    const expanded = expandNormalizedBox(base, 0.1, 0.25);
    assertClose(expanded[0], 0.16);
    assertClose(expanded[1], 0.16);
    assertClose(expanded[2], 0.48);
    assertClose(expanded[3], 0.58);
    assert.equal(Object.isFrozen(expanded), true);

    const blended = blendBoxEma([0.2, 0.2, 0.2, 0.2], [0.4, 0.6, 0.4, 0.2], 0.5);
    assertClose(blended[0], 0.3);
    assertClose(blended[1], 0.4);
    assertClose(blended[2], 0.3);
    assertClose(blended[3], 0.2);
    assert.equal(Object.isFrozen(blended), true);
  });

  it('checks hint-region containment with 0.15 margin and compares distance pairs deterministically', () => {
    // Verify: isInsideHintRegion uses 0.15 margin; comparePairsByDistance breaks ties by score.
    /** @type {import('../../../src/detection/locators/contract').NormalizedBox} */
    const approx = Object.freeze([0.3, 0.3, 0.2, 0.2]);
    assert.equal(isInsideHintRegion([0.35, 0.35, 0.1, 0.1], approx), true);
    assert.equal(isInsideHintRegion([0.1, 0.35, 0.12, 0.1], approx), true);
    assert.equal(isInsideHintRegion([0.0, 0.35, 0.1, 0.1], approx), false);
    assert.equal(isInsideHintRegion([0.35, 0.66, 0.1, 0.1], approx), false);

    assert.ok(comparePairsByDistance({distSq: 0.01, score: 0.5}, {distSq: 0.04, score: 0.9}) < 0);
    assert.ok(comparePairsByDistance({distSq: 0.04, score: 0.5}, {distSq: 0.01, score: 0.9}) > 0);
    assert.ok(comparePairsByDistance({distSq: 0.02, score: 0.8}, {distSq: 0.02, score: 0.6}) < 0);
    assert.equal(comparePairsByDistance({distSq: 0.02, score: 0.7}, {distSq: 0.02, score: 0.7}), 0);
  });
});
