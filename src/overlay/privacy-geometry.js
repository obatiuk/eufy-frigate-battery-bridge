// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation limited-range BT.709 (tv) YUV420p color style helpers, even-aligned pixel box clamping, and
 * WeakMap-cached even-odd polygon scanline horizontal span tables shared across privacy cover and debug painters.
 */
'use strict';

const {W, H} = require('../infra/config');

/** @typedef {readonly [number, number, number, number]} NormalizedBox */
/** @typedef {import('../infra/config/camera-config').NormalizedPolygon} NormalizedPolygon */

/**
 * @typedef {Readonly<{
 *   x0: number,
 *   y0: number,
 *   x1: number,
 *   y1: number,
 *   rw: number,
 *   rh: number,
 *   isAxisAlignedRect: boolean,
 *   rowOffsets: Int32Array,
 *   spans: Int16Array,
 *   chromaRowOffsets: Int32Array,
 *   chromaSpans: Int16Array,
 * }>} PolygonScanlineTable
 */

/**
 * @typedef {Readonly<{
 *   y: number,
 *   u: number,
 *   v: number,
 *   alpha: number,
 * }>} YuvColorStyle
 */

const HALF_PIXEL = 0.5;
const MAX_CHANNEL_BYTE = 255;
const BLACK_TV_LUMA = 16;
const NEUTRAL_CHROMA = 128;

const BT709_KR = 0.2126;
const BT709_KG = 0.7152;
const BT709_KB = 0.0722;
const TV_LUMA_SPAN = 219;
const TV_CHROMA_HALF_SPAN = 112;
const LUMA_COEFF_R = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KR;
const LUMA_COEFF_G = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KG;
const LUMA_COEFF_B = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KB;
const CHROMA_U_R = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KR / (1 - BT709_KB));
const CHROMA_U_G = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KG / (1 - BT709_KB));
const CHROMA_U_B = TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE;
const CHROMA_V_R = TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE;
const CHROMA_V_G = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KG / (1 - BT709_KR));
const CHROMA_V_B = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KB / (1 - BT709_KR));

const BOX_COORD_X = 0;
const BOX_COORD_Y = 1;
const BOX_COORD_W = 2;
const BOX_COORD_H = 3;
const MIN_POLYGON_VERTICES = 3;
const RECT_VERTEX_COUNT = 4;
const RECT_CORNER_EPS_PX = 0.75;
const RECT_CORNER_ALL_BITS = 15;
const CORNER_BIT_TL = 1;
const CORNER_BIT_TR = 2;
const CORNER_BIT_BL = 4;
const CORNER_BIT_BR = 8;

// Pre-allocated module-level hot-path scratch bounds and WeakMap scanline cache (zero per-frame heap allocations).
const boxRectScratch = {x0: 0, y0: 0, x1: 0, y1: 0, rw: 0, rh: 0};
/** @type {WeakMap<NormalizedPolygon, PolygonScanlineTable>} */
const polygonScanlineCache = new WeakMap();

/**
 * Converts limited-range BT.709 (tv) RGB channels plus opacity into a frozen `YuvColorStyle`.
 *
 * @param {readonly [number, number, number]} rgb - `[r, g, b]` tuple in `0..255`.
 * @param {number} [alpha=1] - Blend opacity in `0..1`.
 * @returns {YuvColorStyle}
 */
function makeYuvColorStyle(rgb, alpha = 1) {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  return Object.freeze({
    y: (LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + BLACK_TV_LUMA + HALF_PIXEL) | 0,
    u: (CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + NEUTRAL_CHROMA + HALF_PIXEL) | 0,
    v: (CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + NEUTRAL_CHROMA + HALF_PIXEL) | 0,
    alpha,
  });
}

/**
 * Resolves a normalized `[x, y, w, h]` rectangle into even-aligned `YUV420p` bounds inside `boxRectScratch`.
 *
 * @param {NormalizedBox} normBox - Normalized `[x, y, w, h]` box in `[0, 1]`.
 * @returns {boolean} True when the clamped box covers a non-empty area.
 */
function resolveBoxPixelRect(normBox) {
  if (!normBox) {
    return false;
  }
  const nx = normBox[BOX_COORD_X];
  const ny = normBox[BOX_COORD_Y];
  const nw = normBox[BOX_COORD_W];
  const nh = normBox[BOX_COORD_H];
  if (nw <= 0 || nh <= 0) {
    return false;
  }
  const x0 = Math.max(0, Math.floor(nx * W) & ~1);
  const y0 = Math.max(0, Math.floor(ny * H) & ~1);
  const x1 = Math.min(W, (Math.ceil((nx + nw) * W) + 1) & ~1);
  const y1 = Math.min(H, (Math.ceil((ny + nh) * H) + 1) & ~1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) {
    return false;
  }
  boxRectScratch.x0 = x0;
  boxRectScratch.y0 = y0;
  boxRectScratch.x1 = x1;
  boxRectScratch.y1 = y1;
  boxRectScratch.rw = rw;
  boxRectScratch.rh = rh;
  return true;
}

/**
 * Returns true when `pxPts` represents an axis-aligned 4-corner rectangle matching `(x0, y0)-(x1, y1)`.
 *
 * @param {Float64Array} pxPts - Interleaved `[x0, y0, x1, y1, ...]` pixel-space vertices.
 * @param {{ x0: number, y0: number, x1: number, y1: number }} bounds - Even-aligned pixel bounds.
 * @returns {boolean}
 */
function isAxisAlignedRectPolygon(pxPts, bounds) {
  const count = pxPts.length >> 1;
  if (count !== RECT_VERTEX_COUNT) {
    return false;
  }
  let mask = 0;
  for (let i = 0; i < count; i++) {
    const px = pxPts[i << 1];
    const py = pxPts[(i << 1) + 1];
    const onLeft = Math.abs(px - bounds.x0) <= RECT_CORNER_EPS_PX;
    const onRight = Math.abs(px - bounds.x1) <= RECT_CORNER_EPS_PX;
    const onTop = Math.abs(py - bounds.y0) <= RECT_CORNER_EPS_PX;
    const onBottom = Math.abs(py - bounds.y1) <= RECT_CORNER_EPS_PX;
    if ((!onLeft && !onRight) || (!onTop && !onBottom)) {
      return false;
    }
    mask |= onLeft ? (onTop ? CORNER_BIT_TL : CORNER_BIT_BL) : onTop ? CORNER_BIT_TR : CORNER_BIT_BR;
  }
  return mask === RECT_CORNER_ALL_BITS;
}

/**
 * Precomputes flattened even-odd scanline horizontal `[xLeft, xRight)` span pairs for one plane (`scale = 1`
 * luma or `scale = 2` chroma). Runs only when polygon geometry changes, never per frame.
 *
 * @param {Float64Array} pxPts - Interleaved pixel-space vertices `[x0, y0, ...]`.
 * @param {{ yStart: number, yEnd: number, xMin: number, xMax: number, scale: number }} spec - Plane bounds & scale.
 * @returns {{ rowOffsets: Int32Array, spans: Int16Array }}
 */
function buildPlaneScanlineSpans(pxPts, spec) {
  const {yStart, yEnd, xMin, xMax, scale} = spec;
  const rows = Math.max(0, yEnd - yStart);
  const rowOffsets = new Int32Array(rows + 1);
  const vertCount = pxPts.length >> 1;
  /** @type {number[]} */
  const rawSpans = [];
  /** @type {number[]} */
  const xs = [];

  for (let r = 0; r < rows; r++) {
    rowOffsets[r] = rawSpans.length;
    const py = scale === 1 ? yStart + r + HALF_PIXEL : (yStart + r) * scale + 1;
    xs.length = 0;
    for (let i = 0, j = vertCount - 1; i < vertCount; j = i++) {
      const ay = pxPts[(j << 1) + 1];
      const by = pxPts[(i << 1) + 1];
      if ((ay <= py && by > py) || (by <= py && ay > py)) {
        const ax = pxPts[j << 1];
        const bx = pxPts[i << 1];
        const ix = ax + ((py - ay) / (by - ay)) * (bx - ax);
        xs.push(scale === 1 ? ix : ix / scale);
      }
    }
    for (let a = 1; a < xs.length; a++) {
      const key = xs[a];
      let b = a - 1;
      while (b >= 0 && xs[b] > key) {
        xs[b + 1] = xs[b];
        b -= 1;
      }
      xs[b + 1] = key;
    }
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xL = Math.max(xMin, Math.min(xMax, Math.floor(xs[k])));
      const xR = Math.max(xMin, Math.min(xMax, Math.ceil(xs[k + 1])));
      if (xL < xR) {
        rawSpans.push(xL, xR);
      }
    }
  }
  rowOffsets[rows] = rawSpans.length;
  return {rowOffsets, spans: Int16Array.from(rawSpans)};
}

/**
 * Returns the cached scanline horizontal span table for a frozen normalized polygon, building it once per
 * polygon reference and storing it in `polygonScanlineCache` for zero per-frame heap allocations.
 *
 * @param {NormalizedPolygon|null|undefined} polygon - Frozen normalized polygon.
 * @returns {PolygonScanlineTable|null}
 */
function getPolygonScanlineTable(polygon) {
  if (!polygon || polygon.length < MIN_POLYGON_VERTICES) {
    return null;
  }
  const cached = polygonScanlineCache.get(polygon);
  if (cached) {
    return cached;
  }
  const n = polygon.length;
  const pxPts = new Float64Array(n << 1);
  let minX = W;
  let minY = H;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < n; i++) {
    const px = polygon[i][0] * W;
    const py = polygon[i][1] * H;
    pxPts[i << 1] = px;
    pxPts[(i << 1) + 1] = py;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const x0 = Math.max(0, Math.floor(minX) & ~1);
  const y0 = Math.max(0, Math.floor(minY) & ~1);
  const x1 = Math.min(W, (Math.ceil(maxX) + 1) & ~1);
  const y1 = Math.min(H, (Math.ceil(maxY) + 1) & ~1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) {
    return null;
  }
  const isRect = isAxisAlignedRectPolygon(pxPts, {x0: minX, y0: minY, x1: maxX, y1: maxY});
  const lumaSpans = isRect
    ? {rowOffsets: new Int32Array(0), spans: new Int16Array(0)}
    : buildPlaneScanlineSpans(pxPts, {yStart: y0, yEnd: y1, xMin: x0, xMax: x1, scale: 1});
  const chromaSpans = isRect
    ? {rowOffsets: new Int32Array(0), spans: new Int16Array(0)}
    : buildPlaneScanlineSpans(pxPts, {yStart: y0 >> 1, yEnd: y1 >> 1, xMin: x0 >> 1, xMax: x1 >> 1, scale: 2});
  const table = Object.freeze({
    x0,
    y0,
    x1,
    y1,
    rw,
    rh,
    isAxisAlignedRect: isRect,
    rowOffsets: lumaSpans.rowOffsets,
    spans: lumaSpans.spans,
    chromaRowOffsets: chromaSpans.rowOffsets,
    chromaSpans: chromaSpans.spans,
  });
  polygonScanlineCache.set(polygon, table);
  return table;
}

module.exports = {
  boxRectScratch,
  makeYuvColorStyle,
  resolveBoxPixelRect,
  isAxisAlignedRectPolygon,
  buildPlaneScanlineSpans,
  getPolygonScanlineTable,
};
