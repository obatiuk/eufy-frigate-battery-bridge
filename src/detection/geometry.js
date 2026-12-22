// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure 2D normalized geometry helpers for privacy masks: clamping, box/polygon normalization,
 * shoelace area, bounds, translation, affine projection, expansion, IoU, edge delta, distance,
 * EMA blending, hint-region containment, and deterministic pair ordering.
 */
'use strict';

/** @typedef {import('../infra/config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./locators/contract').NormalizedBox} NormalizedBox */

const HALF_DIVISOR = 2;
const BOX_COORDINATE_COUNT = 4;
const MIN_POLYGON_POINTS = 3;
const POINT_COORDINATE_COUNT = 2;
const MIN_POLYGON_AREA = 1e-6;
const MIN_BOX_EXTENT = 1e-4;
const HINT_REGION_MARGIN = 0.15;

/**
 * Clamps a numeric coordinate into `[0, 1]`.
 *
 * @param {number} val - Raw coordinate.
 * @returns {number}
 */
function clampUnit(val) {
  return val <= 0 ? 0 : val >= 1 ? 1 : val;
}

/**
 * Validates and clamps a candidate `[x, y, w, h]` box into `[0, 1]`, returning a frozen tuple or `null` if degenerate.
 *
 * @param {unknown} rawBox - Candidate normalized rectangle.
 * @returns {NormalizedBox|null}
 */
function normalizeBox(rawBox) {
  if (!Array.isArray(rawBox) || rawBox.length !== BOX_COORDINATE_COUNT) {
    return null;
  }
  const rx = Number(rawBox[0]);
  const ry = Number(rawBox[1]);
  const rw = Number(rawBox[2]);
  const rh = Number(rawBox[3]);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) {
    return null;
  }
  const x1 = clampUnit(rx);
  const y1 = clampUnit(ry);
  const w = rx >= 0 && rx + rw <= 1 ? rw : clampUnit(rx + rw) - x1;
  const h = ry >= 0 && ry + rh <= 1 ? rh : clampUnit(ry + rh) - y1;
  return w > MIN_BOX_EXTENT && h > MIN_BOX_EXTENT ? Object.freeze([x1, y1, w, h]) : null;
}

/**
 * Converts a normalized `[x, y, w, h]` rectangle into a frozen 4-corner clockwise polygon.
 *
 * @param {NormalizedBox} box - Normalized bounding box.
 * @returns {NormalizedPolygon}
 */
function boxToPolygon(box) {
  const x1 = box[0];
  const y1 = box[1];
  const x2 = clampUnit(x1 + box[2]);
  const y2 = clampUnit(y1 + box[3]);
  /** @type {Array<readonly [number, number]>} */
  const pts = [Object.freeze([x1, y1]), Object.freeze([x1, y2]), Object.freeze([x2, y2]), Object.freeze([x2, y1])];
  return Object.freeze(pts);
}

/**
 * Computes the unsigned shoelace area of a closed normalized polygon.
 *
 * @param {ReadonlyArray<readonly [number, number]>} points - Polygon vertices.
 * @returns {number}
 */
function computePolygonArea(points) {
  let doubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    const next = points[(i + 1) % points.length];
    doubleArea += curr[0] * next[1] - next[0] * curr[1];
  }
  return Math.abs(doubleArea) / HALF_DIVISOR;
}

/**
 * Validates and clamps a candidate N-point normalized polygon, returning a deeply frozen polygon or `null`.
 *
 * @param {unknown} rawPoly - Candidate polygon array.
 * @returns {NormalizedPolygon|null}
 */
function normalizePolygon(rawPoly) {
  if (!Array.isArray(rawPoly) || rawPoly.length < MIN_POLYGON_POINTS) {
    return null;
  }
  /** @type {Array<readonly [number, number]>} */
  const points = [];
  for (let i = 0; i < rawPoly.length; i++) {
    const pt = rawPoly[i];
    if (!Array.isArray(pt) || pt.length !== POINT_COORDINATE_COUNT) {
      return null;
    }
    const rx = Number(pt[0]);
    const ry = Number(pt[1]);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) {
      return null;
    }
    points.push(Object.freeze([clampUnit(rx), clampUnit(ry)]));
  }
  return computePolygonArea(points) > MIN_POLYGON_AREA ? Object.freeze(points) : null;
}

/**
 * Computes the tight frozen normalized bounding box `[minX, minY, w, h]` enclosing `polygon`.
 *
 * @param {NormalizedPolygon} polygon - Valid normalized polygon.
 * @returns {NormalizedBox}
 */
function computePolygonBounds(polygon) {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < polygon.length; i++) {
    const [px, py] = polygon[i];
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }
  return Object.freeze([minX, minY, Math.max(MIN_BOX_EXTENT, maxX - minX), Math.max(MIN_BOX_EXTENT, maxY - minY)]);
}

/**
 * Translates every vertex of `polygon` by `(dx, dy)` clamped to `[0, 1]`.
 *
 * @param {NormalizedPolygon} polygon - Source polygon.
 * @param {number} dx - Horizontal shift in normalized coordinates.
 * @param {number} dy - Vertical shift in normalized coordinates.
 * @returns {NormalizedPolygon}
 */
function translatePolygon(polygon, dx, dy) {
  if (dx === 0 && dy === 0) {
    return polygon;
  }
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < polygon.length; i++) {
    out.push(Object.freeze([clampUnit(polygon[i][0] + dx), clampUnit(polygon[i][1] + dy)]));
  }
  return Object.freeze(out);
}

/**
 * Affinely projects `sourcePolygon`'s normalized shape coordinates `(relU, relV)` relative to its enclosing
 * bounding box into `targetBox`.
 *
 * @param {NormalizedPolygon} sourcePolygon - Configured polygon template.
 * @param {NormalizedBox} targetBox - Newly detected normalized bounding box.
 * @returns {NormalizedPolygon}
 */
function projectPolygonToBox(sourcePolygon, targetBox) {
  const [bx, by, bw, bh] = computePolygonBounds(sourcePolygon);
  const [nx, ny, nw, nh] = targetBox;
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < sourcePolygon.length; i++) {
    const relU = (sourcePolygon[i][0] - bx) / bw;
    const relV = (sourcePolygon[i][1] - by) / bh;
    out.push(Object.freeze([clampUnit(nx + relU * nw), clampUnit(ny + relV * nh)]));
  }
  return Object.freeze(out);
}

/**
 * Expands `polygon` outward from its bounding-box center by `padFraction` and shifts lower-half vertices
 * downward by `extraBottomPad * bh` (preserving exact rectangle parity with `expandNormalizedBox`).
 *
 * @param {NormalizedPolygon} polygon - Base normalized polygon.
 * @param {number} padFraction - Outward proportional padding (`0..0.5`).
 * @param {number} extraBottomPad - Additional downward padding for Frigate `objects` masks (`0..0.5`).
 * @returns {NormalizedPolygon}
 */
function expandPolygon(polygon, padFraction, extraBottomPad) {
  if (padFraction <= 0 && extraBottomPad <= 0) {
    return polygon;
  }
  const bounds = computePolygonBounds(polygon);
  const cx = bounds[0] + bounds[2] / HALF_DIVISOR;
  const cy = bounds[1] + bounds[3] / HALF_DIVISOR;
  const scale = 1 + HALF_DIVISOR * padFraction;
  const bottomShift = bounds[3] * extraBottomPad;
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < polygon.length; i++) {
    const px = polygon[i][0];
    const py = polygon[i][1];
    const nx = clampUnit(cx + (px - cx) * scale);
    const ny = clampUnit(cy + (py - cy) * scale + (py > cy ? bottomShift : 0));
    out.push(Object.freeze([nx, ny]));
  }
  return Object.freeze(out);
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two normalized boxes `[x, y, w, h]`.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeBoxIoU(boxA, boxB) {
  const ix1 = Math.max(boxA[0], boxB[0]);
  const iy1 = Math.max(boxA[1], boxB[1]);
  const ix2 = Math.min(boxA[0] + boxA[2], boxB[0] + boxB[2]);
  const iy2 = Math.min(boxA[1] + boxA[3], boxB[1] + boxB[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) {
    return 0;
  }
  const union = boxA[2] * boxA[3] + boxB[2] * boxB[3] - inter;
  return union > 0 ? clampUnit(inter / union) : 0;
}

/**
 * Computes the maximum absolute edge delta across left, top, right, and bottom normalized edges.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeMaxEdgeDelta(boxA, boxB) {
  const dLeft = Math.abs(boxA[0] - boxB[0]);
  const dTop = Math.abs(boxA[1] - boxB[1]);
  const dRight = Math.abs(boxA[0] + boxA[2] - (boxB[0] + boxB[2]));
  const dBottom = Math.abs(boxA[1] + boxA[3] - (boxB[1] + boxB[3]));
  return Math.max(dLeft, dTop, dRight, dBottom);
}

/**
 * Computes squared Euclidean distance between the centers of two normalized boxes.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeCenterDistSq(boxA, boxB) {
  const dx = boxA[0] + boxA[2] / HALF_DIVISOR - (boxB[0] + boxB[2] / HALF_DIVISOR);
  const dy = boxA[1] + boxA[3] / HALF_DIVISOR - (boxB[1] + boxB[3] / HALF_DIVISOR);
  return dx * dx + dy * dy;
}

/**
 * Expands a normalized box proportionally by `padFraction` on all sides plus `extraBottomPad` downward.
 *
 * @param {NormalizedBox} box - Base normalized box.
 * @param {number} padFraction - Relative padding fraction (`0..0.5`).
 * @param {number} extraBottomPad - Additional bottom margin fraction (`0..0.5`).
 * @returns {NormalizedBox}
 */
function expandNormalizedBox(box, padFraction, extraBottomPad) {
  if (padFraction <= 0 && extraBottomPad <= 0) {
    return box;
  }
  const padX = box[2] * padFraction;
  const padY = box[3] * padFraction;
  const x1 = clampUnit(box[0] - padX);
  const y1 = clampUnit(box[1] - padY);
  const x2 = clampUnit(box[0] + box[2] + padX);
  const y2 = clampUnit(box[1] + box[3] + padY + box[3] * extraBottomPad);
  return Object.freeze([x1, y1, Math.max(MIN_BOX_EXTENT, x2 - x1), Math.max(MIN_BOX_EXTENT, y2 - y1)]);
}

/**
 * Blends two normalized boxes via exponential moving average (`prev * (1 - alpha) + next * alpha`).
 *
 * @param {NormalizedBox} prevBox - Previously tracked box.
 * @param {NormalizedBox} nextBox - Newly detected box.
 * @param {number} alpha - Blend weight for `nextBox` in `(0, 1]`.
 * @returns {NormalizedBox}
 */
function blendBoxEma(prevBox, nextBox, alpha) {
  const keep = 1 - alpha;
  const x = clampUnit(prevBox[0] * keep + nextBox[0] * alpha);
  const y = clampUnit(prevBox[1] * keep + nextBox[1] * alpha);
  const x2 = clampUnit((prevBox[0] + prevBox[2]) * keep + (nextBox[0] + nextBox[2]) * alpha);
  const y2 = clampUnit((prevBox[1] + prevBox[3]) * keep + (nextBox[1] + nextBox[3]) * alpha);
  return Object.freeze([x, y, Math.max(MIN_BOX_EXTENT, x2 - x), Math.max(MIN_BOX_EXTENT, y2 - y)]);
}

/**
 * Returns true when `box` center falls inside `approxBox` expanded by `HINT_REGION_MARGIN`.
 *
 * @param {NormalizedBox} box - Candidate detection box.
 * @param {NormalizedBox} approxBox - Configured hint box.
 * @returns {boolean}
 */
function isInsideHintRegion(box, approxBox) {
  const cx = box[0] + box[2] / HALF_DIVISOR;
  const cy = box[1] + box[3] / HALF_DIVISOR;
  const minX = clampUnit(approxBox[0] - HINT_REGION_MARGIN);
  const minY = clampUnit(approxBox[1] - HINT_REGION_MARGIN);
  const maxX = clampUnit(approxBox[0] + approxBox[2] + HINT_REGION_MARGIN);
  const maxY = clampUnit(approxBox[1] + approxBox[3] + HINT_REGION_MARGIN);
  return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
}

/**
 * Compares candidate-to-previous-box pairs by squared center distance ascending, breaking ties by score descending.
 *
 * @param {{ distSq: number, score: number }} a - First pair.
 * @param {{ distSq: number, score: number }} b - Second pair.
 * @returns {number}
 */
function comparePairsByDistance(a, b) {
  return a.distSq !== b.distSq ? a.distSq - b.distSq : b.score - a.score;
}

module.exports = {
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
};
