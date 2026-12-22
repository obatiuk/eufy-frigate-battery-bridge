// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation limited-range BT.709 (tv) YUV420p in-feed calibration `debug_overlay` painter
 * (`outline`, `grid`, `full`, polygon/candidate outlines, and per-tracker memoized state pill).
 */
'use strict';

const {W, H, MASK_DEBUG_OVERLAYS, MASK_DEBUG_COLORS} = require('../infra/config');
const {MASK_TRACKER_STATES, MASK_BOX_STATUSES, SCENE_GRID_W, SCENE_GRID_H} = require('../domain/mask-states');
const {boxRectScratch, makeYuvColorStyle, resolveBoxPixelRect, getPolygonScanlineTable} = require('./privacy-geometry');

/** @typedef {import('./privacy-geometry').NormalizedBox} NormalizedBox */
/** @typedef {import('./privacy-geometry').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./privacy-geometry').YuvColorStyle} YuvColorStyle */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   detector: string,
 *   status: string,
 *   coverBox: NormalizedBox,
 *   coverPolygon?: NormalizedPolygon|null,
 *   score: number,
 * }>} DebugActivePrivacyMask
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   box: NormalizedBox,
 *   polygon?: NormalizedPolygon|null,
 *   score: number,
 *   minConfidence: number,
 * }>} DebugCandidatePrivacyMask
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   approxBox: NormalizedBox,
 *   polygon: NormalizedPolygon|null,
 * }>} DebugConfiguredHint
 */

/**
 * @typedef {{
 *   getEffectiveDebugOverlay(now?: number): string,
 *   getDebugColor(): string,
 *   getChangedTiles(): Uint8Array,
 *   getConfiguredHints(): ReadonlyArray<DebugConfiguredHint>,
 *   getState(): string,
 *   getStateChangedAt(): number,
 *   getSettlingRemainingMs(now?: number): number,
 *   getActiveMasks(): ReadonlyArray<DebugActivePrivacyMask>,
 *   getCandidateMasks?(): ReadonlyArray<DebugCandidatePrivacyMask>,
 * }} DebugPrivacyMaskTracker
 */

const HALF_W = W >> 1;
const HALF_H = H >> 1;
const Y_PLANE_BYTES = W * H;
const UV_PLANE_BYTES = HALF_W * HALF_H;
const V_PLANE_OFFSET = Y_PLANE_BYTES + UV_PLANE_BYTES;

const HALF_PIXEL = 0.5;
const CHROMA_ODD_WEIGHT = 0.5;

const DEBUG_YELLOW_R = 250;
const DEBUG_YELLOW_G = 204;
const DEBUG_YELLOW_B = 21;
const DEBUG_AMBER_R = 251;
const DEBUG_AMBER_G = 146;
const DEBUG_AMBER_B = 60;
const DEBUG_MAGENTA_R = 232;
const DEBUG_MAGENTA_G = 121;
const DEBUG_MAGENTA_B = 249;
const DEBUG_CYAN_R = 34;
const DEBUG_CYAN_G = 211;
const DEBUG_CYAN_B = 238;
const DEBUG_SLATE_R = 148;
const DEBUG_SLATE_G = 163;
const DEBUG_SLATE_B = 184;
const DEBUG_SCRIM_R = 10;
const DEBUG_SCRIM_G = 13;
const DEBUG_SCRIM_B = 19;
const DEBUG_HALO_R = 4;
const DEBUG_HALO_G = 5;
const DEBUG_HALO_B = 8;

const DEBUG_OUTLINE_WIDTH_PX = 2;
const DEBUG_DASH_ON_PX = 8;
const DEBUG_DASH_PERIOD_PX = 14;
const DEBUG_HINT_ARM_PX = 14;
const DEBUG_GRID_DIVISIONS = 10;
const DEBUG_GRID_LINE_ALPHA = 0.4;
const DEBUG_TILE_TINT_ALPHA = 0.28;
const DEBUG_TILE_MARKER_MIN_PX = 4;
const DEBUG_TILE_MARKER_FRAC = 3;
const DEBUG_PILL_Y = 6;
const DEBUG_PILL_H = 15;
const DEBUG_PILL_PAD_X = 8;
const DEBUG_PILL_TEXT_OFFSET_Y = 3;
const DEBUG_PILL_SCRIM_ALPHA = 0.82;
const DEBUG_LABEL_MARGIN_Y = 12;
const DEBUG_LABEL_INSIDE_Y = 4;
const DEBUG_LABEL_PAD_X = 3;
const DEBUG_LABEL_BG_ALPHA = 0.65;
const DEBUG_LABEL_BG_H = 11;
const DEBUG_GRID_LABEL_TOP_Y = 4;
const DEBUG_GRID_LABEL_LEFT_X = 4;
const DEBUG_GRID_LABEL_OFFSET = 3;

const MONO_GLYPH_W = 5;
const MONO_GLYPH_H = 9;
const MONO_CHAR_ADVANCE_PX = 6;
const HEX_RADIX = 16;
const HEX_BYTE_LEN = 2;
const ASCII_TABLE_LEN = 128;
const SPACE_CHAR_CODE = 32;
const HALO_SAMPLE_COUNT = 5;
const HALO_ALPHA = 0.82;
const HALO_DX = new Int8Array([-1, 1, 0, 0, 1]);
const HALO_DY = new Int8Array([0, 0, -1, 1, 1]);

const MS_PER_SECOND = 1000;
const TENTHS_PER_SECOND = 10;
const MS_PER_TENTH = 100;
const MAX_PILL_SECS = 999;
const PAD_TWO_DIGIT = 10;
const BOX_DECIMALS = 2;
const SCORE_DECIMALS = 2;
const SETTLE_DECIMALS = 1;
const BOX_COORD_X = 0;
const BOX_COORD_Y = 1;
const BOX_COORD_W = 2;
const BOX_COORD_H = 3;
const MIN_POLYGON_VERTICES = 3;

const HALO_YUV = makeYuvColorStyle([DEBUG_HALO_R, DEBUG_HALO_G, DEBUG_HALO_B], HALO_ALPHA);
const PILL_SCRIM_YUV = makeYuvColorStyle([DEBUG_SCRIM_R, DEBUG_SCRIM_G, DEBUG_SCRIM_B], DEBUG_PILL_SCRIM_ALPHA);
const LABEL_SCRIM_YUV = makeYuvColorStyle([DEBUG_SCRIM_R, DEBUG_SCRIM_G, DEBUG_SCRIM_B], DEBUG_LABEL_BG_ALPHA);

const DEBUG_YELLOW_SOLID = makeYuvColorStyle([DEBUG_YELLOW_R, DEBUG_YELLOW_G, DEBUG_YELLOW_B], 1);
const DEBUG_YELLOW_GRID = makeYuvColorStyle([DEBUG_YELLOW_R, DEBUG_YELLOW_G, DEBUG_YELLOW_B], DEBUG_GRID_LINE_ALPHA);
const DEBUG_MAGENTA_SOLID = makeYuvColorStyle([DEBUG_MAGENTA_R, DEBUG_MAGENTA_G, DEBUG_MAGENTA_B], 1);
const DEBUG_MAGENTA_GRID = makeYuvColorStyle(
  [DEBUG_MAGENTA_R, DEBUG_MAGENTA_G, DEBUG_MAGENTA_B],
  DEBUG_GRID_LINE_ALPHA
);
const DEBUG_CYAN_SOLID = makeYuvColorStyle([DEBUG_CYAN_R, DEBUG_CYAN_G, DEBUG_CYAN_B], 1);
const DEBUG_CYAN_GRID = makeYuvColorStyle([DEBUG_CYAN_R, DEBUG_CYAN_G, DEBUG_CYAN_B], DEBUG_GRID_LINE_ALPHA);
const DEBUG_AMBER_SOLID = makeYuvColorStyle([DEBUG_AMBER_R, DEBUG_AMBER_G, DEBUG_AMBER_B], 1);
const DEBUG_AMBER_TILE = makeYuvColorStyle([DEBUG_AMBER_R, DEBUG_AMBER_G, DEBUG_AMBER_B], DEBUG_TILE_TINT_ALPHA);
const DEBUG_SLATE_SOLID = makeYuvColorStyle([DEBUG_SLATE_R, DEBUG_SLATE_G, DEBUG_SLATE_B], 1);

/** @type {Readonly<Record<string, Readonly<{ solid: YuvColorStyle, grid: YuvColorStyle }>>>} */
const DEBUG_PALETTE_BY_COLOR = Object.freeze({
  [MASK_DEBUG_COLORS.YELLOW]: Object.freeze({solid: DEBUG_YELLOW_SOLID, grid: DEBUG_YELLOW_GRID}),
  [MASK_DEBUG_COLORS.MAGENTA]: Object.freeze({solid: DEBUG_MAGENTA_SOLID, grid: DEBUG_MAGENTA_GRID}),
  [MASK_DEBUG_COLORS.CYAN]: Object.freeze({solid: DEBUG_CYAN_SOLID, grid: DEBUG_CYAN_GRID}),
});

/** @type {Readonly<Record<string, string>>} */
const MASK_STATUS_SHORT_TAG = Object.freeze({
  [MASK_BOX_STATUSES.LOCKED]: 'LOCK',
  [MASK_BOX_STATUSES.PROVISIONAL]: 'PROV',
  [MASK_BOX_STATUSES.GRACE]: 'GRACE',
  [MASK_BOX_STATUSES.UNINITIALIZED]: 'INIT',
  [MASK_BOX_STATUSES.CLEARED]: 'CLR',
});

/** @type {Readonly<Record<string, string>>} */
const DEBUG_FONT_5X9_HEX = Object.freeze({
  0: '0e111113151911110e',
  1: '040c1404040404041f',
  2: '0e110102040810111f',
  3: '0e110101060101110e',
  4: '02060a12121f020202',
  5: '1f10101e010101110e',
  6: '060810101e1111110e',
  7: '1f1101020404080808',
  8: '0e1111110e1111110e',
  9: '0e1111110f0101020c',
  A: '040a11111f11111111',
  B: '1e1111111e1111111e',
  C: '0e111010101010110e',
  D: '1c121111111111121c',
  E: '1f1010101e1010101f',
  F: '1f1010101e10101010',
  G: '0e111010171111110f',
  H: '111111111f11111111',
  I: '0e040404040404040e',
  J: '07020202020212120c',
  K: '111214181814121111',
  L: '10101010101010101f',
  M: '111b15151111111111',
  N: '111919151513131111',
  O: '0e111111111111110e',
  P: '1e1111111e10101010',
  Q: '0e1111111115130e01',
  R: '1e1111111e14121111',
  S: '0e111008060101110e',
  T: '1f0404040404040404',
  U: '11111111111111110e',
  V: '1111111111110a0a04',
  W: '111111111115151b11',
  X: '11110a0404040a1111',
  Y: '11110a0a0404040404',
  Z: '1f010204040810101f',
  ':': '00000c0c000c0c0000',
  '.': '000000000000000c0c',
  ',': '000000000000040408',
  '-': '000000001f00000000',
  _: '00000000000000001f',
  '[': '0e080808080808080e',
  ']': '0e020202020202020e',
  '/': '010102020408081010',
});

/**
 * Decodes an 18-char hex bitmap string into a 9-byte `Uint8Array` glyph row table once at module startup.
 *
 * @param {string} hex - Packed 9-byte hex string.
 * @returns {Uint8Array}
 */
function decodeHexGlyph(hex) {
  const rows = new Uint8Array(MONO_GLYPH_H);
  for (let r = 0; r < MONO_GLYPH_H; r++) {
    rows[r] = parseInt(hex.slice(r * HEX_BYTE_LEN, (r + 1) * HEX_BYTE_LEN), HEX_RADIX);
  }
  return rows;
}

/**
 * Builds a 128-entry ASCII lookup table mapping uppercase and lowercase codes to 5x9 glyphs.
 *
 * @returns {ReadonlyArray<Uint8Array|null>}
 */
function buildDebugGlyphTable() {
  /** @type {Array<Uint8Array|null>} */
  const table = new Array(ASCII_TABLE_LEN).fill(null);
  for (const [ch, hex] of Object.entries(DEBUG_FONT_5X9_HEX)) {
    const rows = decodeHexGlyph(hex);
    const upperCode = ch.charCodeAt(0);
    if (upperCode < ASCII_TABLE_LEN) {
      table[upperCode] = rows;
    }
    const lowerCode = ch.toLowerCase().charCodeAt(0);
    if (lowerCode < ASCII_TABLE_LEN) {
      table[lowerCode] = rows;
    }
  }
  return Object.freeze(table);
}

const DEBUG_GLYPH_BY_CODE = buildDebugGlyphTable();
const GRID_EDGE_LABELS = Object.freeze(['0.1', '0.2', '0.3', '0.4', '0.5', '0.6', '0.7', '0.8', '0.9']);

const rectScratch = {x0: 0, y0: 0, x1: 0, y1: 0};
const segScratch = {x0: 0, y0: 0, x1: 0, y1: 0, dashed: false};
const debugMaskCtxScratch = {solid: DEBUG_YELLOW_SOLID, isReacquiring: false};
const polyOutlineCtxScratch = {style: DEBUG_YELLOW_SOLID, dashed: false};
const textPosScratch = {x: 0, y: 0};
/**
 * @typedef {{
 *   stableAgeSecs: number,
 *   stablePill: string,
 *   settleTenths: number,
 *   settlePill: string,
 * }} TrackerStatePillCache
 */

/** @type {WeakMap<object, { stable: string, reacquiring: string }>} */
const maskBoxLabelCache = new WeakMap();
/** @type {WeakMap<object, string>} */
const candidateLabelCache = new WeakMap();
/** @type {WeakMap<DebugPrivacyMaskTracker, TrackerStatePillCache>} */
const statePillCache = new WeakMap();

/**
 * Blends a clipped rectangle (`rectScratch`) onto `canvas` using a pre-computed `YuvColorStyle`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof rectScratch} rect - Clipped `[x0, x1) x [y0, y1)` rectangle.
 * @param {YuvColorStyle} style - Pre-computed YUV color and alpha.
 */
function fillStyledRect(canvas, rect, style) {
  const x0 = Math.max(0, rect.x0 | 0);
  const y0 = Math.max(0, rect.y0 | 0);
  const x1 = Math.min(W, rect.x1 | 0);
  const y1 = Math.min(H, rect.y1 | 0);
  if (x0 >= x1 || y0 >= y1 || style.alpha <= 0) {
    return;
  }
  const a = style.alpha >= 1 ? 1 : style.alpha;
  const invA = 1 - a;
  const oddA = a * CHROMA_ODD_WEIGHT;
  const invOddA = 1 - oddA;
  const yTerm = style.y * a;
  const uEvenTerm = style.u * a;
  const vEvenTerm = style.v * a;
  const uOddTerm = style.u * oddA;
  const vOddTerm = style.v * oddA;

  for (let y = y0; y < y1; y++) {
    const rowOff = y * W;
    const cRowOff = (y >> 1) * HALF_W;
    const yEven = (y & 1) === 0;
    for (let x = x0; x < x1; x++) {
      const yIdx = rowOff + x;
      canvas[yIdx] = a === 1 ? style.y : (canvas[yIdx] * invA + yTerm + HALF_PIXEL) | 0;
      const cIdx = cRowOff + (x >> 1);
      const uIdx = Y_PLANE_BYTES + cIdx;
      const vIdx = V_PLANE_OFFSET + cIdx;
      if (yEven && (x & 1) === 0) {
        canvas[uIdx] = a === 1 ? style.u : (canvas[uIdx] * invA + uEvenTerm + HALF_PIXEL) | 0;
        canvas[vIdx] = a === 1 ? style.v : (canvas[vIdx] * invA + vEvenTerm + HALF_PIXEL) | 0;
      } else {
        canvas[uIdx] = (canvas[uIdx] * invOddA + uOddTerm + HALF_PIXEL) | 0;
        canvas[vIdx] = (canvas[vIdx] * invOddA + vOddTerm + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Updates horizontal bounds of the shared `rectScratch` buffer in place.
 *
 * @param {number} x0 - Left pixel X (inclusive).
 * @param {number} x1 - Right pixel X (exclusive).
 */
function setRectX(x0, x1) {
  rectScratch.x0 = x0;
  rectScratch.x1 = x1;
}

/**
 * Updates vertical bounds of the shared `rectScratch` buffer in place.
 *
 * @param {number} y0 - Top pixel Y (inclusive).
 * @param {number} y1 - Bottom pixel Y (exclusive).
 */
function setRectY(y0, y1) {
  rectScratch.y0 = y0;
  rectScratch.y1 = y1;
}

/**
 * Draws a solid rectangular border of thickness `t` around `box` onto `canvas`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof boxRectScratch} box - Pixel bounds `{x0, y0, x1, y1}`.
 * @param {YuvColorStyle} style - Border YUV color.
 */
function drawSolidOutline(canvas, box, style) {
  const t = DEBUG_OUTLINE_WIDTH_PX;
  setRectX(box.x0, box.x1);
  setRectY(box.y0, Math.min(box.y1, box.y0 + t));
  fillStyledRect(canvas, rectScratch, style);
  setRectY(Math.max(box.y0, box.y1 - t), box.y1);
  fillStyledRect(canvas, rectScratch, style);
  setRectY(box.y0 + t, box.y1 - t);
  setRectX(box.x0, Math.min(box.x1, box.x0 + t));
  fillStyledRect(canvas, rectScratch, style);
  setRectX(Math.max(box.x0, box.x1 - t), box.x1);
  fillStyledRect(canvas, rectScratch, style);
}

/**
 * Draws a dashed `2px` rectangular border around `box` onto `canvas`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof boxRectScratch} box - Pixel bounds `{x0, y0, x1, y1}`.
 * @param {YuvColorStyle} style - Border YUV color.
 */
function drawDashedOutline(canvas, box, style) {
  const t = DEBUG_OUTLINE_WIDTH_PX;
  for (let x = box.x0; x < box.x1; x += DEBUG_DASH_PERIOD_PX) {
    setRectX(x, Math.min(box.x1, x + DEBUG_DASH_ON_PX));
    setRectY(box.y0, Math.min(box.y1, box.y0 + t));
    fillStyledRect(canvas, rectScratch, style);
    setRectY(Math.max(box.y0, box.y1 - t), box.y1);
    fillStyledRect(canvas, rectScratch, style);
  }
  for (let y = box.y0; y < box.y1; y += DEBUG_DASH_PERIOD_PX) {
    setRectY(y, Math.min(box.y1, y + DEBUG_DASH_ON_PX));
    setRectX(box.x0, Math.min(box.x1, box.x0 + t));
    fillStyledRect(canvas, rectScratch, style);
    setRectX(Math.max(box.x0, box.x1 - t), box.x1);
    fillStyledRect(canvas, rectScratch, style);
  }
}

/**
 * Draws Soft Slate corner L brackets around a configured `approx_box` hint rectangle.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedBox} normBox - Configured `approx_box`.
 */
function drawApproxHintCorners(canvas, normBox) {
  if (!resolveBoxPixelRect(normBox)) {
    return;
  }
  const {x0, y0, x1, y1, rw, rh} = boxRectScratch;
  const armX = Math.min(DEBUG_HINT_ARM_PX, rw >> 1);
  const armY = Math.min(DEBUG_HINT_ARM_PX, rh >> 1);
  const t = DEBUG_OUTLINE_WIDTH_PX;

  setRectY(y0, y0 + t);
  setRectX(x0, x0 + armX);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);
  setRectX(x1 - armX, x1);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);

  setRectY(y0, y0 + armY);
  setRectX(x0, x0 + t);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);
  setRectX(x1 - t, x1);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);

  setRectY(y1 - t, y1);
  setRectX(x0, x0 + armX);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);
  setRectX(x1 - armX, x1);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);

  setRectY(y1 - armY, y1);
  setRectX(x0, x0 + t);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);
  setRectX(x1 - t, x1);
  fillStyledRect(canvas, rectScratch, DEBUG_SLATE_SOLID);
}

/**
 * Strokes one `2px` solid or dashed line segment (`segScratch`) onto `canvas` with zero allocations.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof segScratch} seg - Pixel endpoints and dash flag.
 * @param {YuvColorStyle} style - Line YUV color.
 */
function strokeDebugSegment(canvas, seg, style) {
  const dx = seg.x1 - seg.x0;
  const dy = seg.y1 - seg.y0;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  if (steps === 0) {
    return;
  }
  const stepX = dx / steps;
  const stepY = dy / steps;
  const t = DEBUG_OUTLINE_WIDTH_PX;
  for (let s = 0; s <= steps; s++) {
    if (seg.dashed && s % DEBUG_DASH_PERIOD_PX >= DEBUG_DASH_ON_PX) {
      continue;
    }
    const px = (seg.x0 + stepX * s + HALF_PIXEL) | 0;
    const py = (seg.y0 + stepY * s + HALF_PIXEL) | 0;
    rectScratch.x0 = px;
    rectScratch.y0 = py;
    rectScratch.x1 = px + t;
    rectScratch.y1 = py + t;
    fillStyledRect(canvas, rectScratch, style);
  }
}

/**
 * Strokes every closed edge of an arbitrary N-point `polygon` onto `canvas`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedPolygon} polygon - Normalized polygon vertices.
 * @param {{ style: YuvColorStyle, dashed: boolean }} opts - Stroke color and dash style.
 */
function drawPolygonOutline(canvas, polygon, opts) {
  const n = polygon.length;
  if (n < MIN_POLYGON_VERTICES) {
    return;
  }
  segScratch.dashed = opts.dashed;
  for (let i = 0; i < n; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    segScratch.x0 = Math.min(W - 1, Math.max(0, Math.round(a[0] * W)));
    segScratch.y0 = Math.min(H - 1, Math.max(0, Math.round(a[1] * H)));
    segScratch.x1 = Math.min(W - 1, Math.max(0, Math.round(b[0] * W)));
    segScratch.y1 = Math.min(H - 1, Math.max(0, Math.round(b[1] * H)));
    strokeDebugSegment(canvas, segScratch, opts.style);
  }
}

/**
 * Draws a single 5x9 monospace glyph with a 5-sample dark halo and colored foreground at `textPosScratch`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {Uint8Array} glyph - 9-row bitmask glyph.
 * @param {YuvColorStyle} style - Foreground YUV color.
 */
function drawDebugGlyph(canvas, glyph, style) {
  const gx0 = textPosScratch.x;
  const gy0 = textPosScratch.y;
  const haloInv = 1 - HALO_YUV.alpha;
  const haloYTerm = HALO_YUV.y * HALO_YUV.alpha;

  for (let row = 0; row < MONO_GLYPH_H; row++) {
    const bits = glyph[row];
    if (!bits) {
      continue;
    }
    const gy = gy0 + row;
    for (let col = 0; col < MONO_GLYPH_W; col++) {
      if ((bits & (1 << (MONO_GLYPH_W - 1 - col))) === 0) {
        continue;
      }
      const gx = gx0 + col;
      for (let k = 0; k < HALO_SAMPLE_COUNT; k++) {
        const hx = gx + HALO_DX[k];
        const hy = gy + HALO_DY[k];
        if (hx >= 0 && hx < W && hy >= 0 && hy < H) {
          const yIdx = hy * W + hx;
          canvas[yIdx] = (canvas[yIdx] * haloInv + haloYTerm + HALF_PIXEL) | 0;
        }
      }
    }
  }

  const fgUOddTerm = style.u * CHROMA_ODD_WEIGHT;
  const fgVOddTerm = style.v * CHROMA_ODD_WEIGHT;
  for (let row = 0; row < MONO_GLYPH_H; row++) {
    const bits = glyph[row];
    if (!bits) {
      continue;
    }
    const gy = gy0 + row;
    if (gy < 0 || gy >= H) {
      continue;
    }
    const rowOff = gy * W;
    const cRowOff = (gy >> 1) * HALF_W;
    const yEven = (gy & 1) === 0;
    for (let col = 0; col < MONO_GLYPH_W; col++) {
      if ((bits & (1 << (MONO_GLYPH_W - 1 - col))) === 0) {
        continue;
      }
      const gx = gx0 + col;
      if (gx < 0 || gx >= W) {
        continue;
      }
      canvas[rowOff + gx] = style.y;
      const cIdx = cRowOff + (gx >> 1);
      const uIdx = Y_PLANE_BYTES + cIdx;
      const vIdx = V_PLANE_OFFSET + cIdx;
      if (yEven && (gx & 1) === 0) {
        canvas[uIdx] = style.u;
        canvas[vIdx] = style.v;
      } else {
        canvas[uIdx] = (canvas[uIdx] * CHROMA_ODD_WEIGHT + fgUOddTerm + HALF_PIXEL) | 0;
        canvas[vIdx] = (canvas[vIdx] * CHROMA_ODD_WEIGHT + fgVOddTerm + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Draws a single-line compact `5x9` haloed string at `textPosScratch` in `style`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {string} text - Label text.
 * @param {YuvColorStyle} style - Foreground YUV color.
 */
function drawDebugText(canvas, text, style) {
  const startX = textPosScratch.x;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === SPACE_CHAR_CODE) {
      continue;
    }
    const glyph = code < ASCII_TABLE_LEN ? DEBUG_GLYPH_BY_CODE[code] : null;
    if (glyph) {
      textPosScratch.x = startX + i * MONO_CHAR_ADVANCE_PX;
      drawDebugGlyph(canvas, glyph, style);
    }
  }
  textPosScratch.x = startX;
}

/**
 * Draws the `48x27` changed scene-change tile markers for `debug_overlay: "full"`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {Uint8Array} changedTiles - `48x27` binary changed-tile bitmap from `SceneChangeGate`.
 */
function drawChangedSceneTiles(canvas, changedTiles) {
  const cellW = Math.floor(W / SCENE_GRID_W);
  const cellH = Math.floor(H / SCENE_GRID_H);
  const markerW = Math.max(DEBUG_TILE_MARKER_MIN_PX, Math.floor(cellW / DEBUG_TILE_MARKER_FRAC));
  const markerH = Math.max(DEBUG_TILE_MARKER_MIN_PX, Math.floor(cellH / DEBUG_TILE_MARKER_FRAC));
  const padX = (cellW - markerW) >> 1;
  const padY = (cellH - markerH) >> 1;

  let idx = 0;
  for (let gy = 0; gy < SCENE_GRID_H; gy++) {
    const y0 = Math.floor((gy * H) / SCENE_GRID_H) + padY;
    for (let gx = 0; gx < SCENE_GRID_W; gx++) {
      if (changedTiles[idx] !== 0) {
        rectScratch.x0 = Math.floor((gx * W) / SCENE_GRID_W) + padX;
        rectScratch.y0 = y0;
        rectScratch.x1 = rectScratch.x0 + markerW;
        rectScratch.y1 = y0 + markerH;
        fillStyledRect(canvas, rectScratch, DEBUG_AMBER_TILE);
      }
      idx += 1;
    }
  }
}

/**
 * Draws the `10x10` normalized coordinate ruler (`0.1..0.9`) with edge labels for `debug_overlay: "grid" | "full"`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {Readonly<{ solid: YuvColorStyle, grid: YuvColorStyle }>} palette - Primary debug color palette.
 */
function drawCoordinateGrid(canvas, palette) {
  for (let i = 1; i < DEBUG_GRID_DIVISIONS; i++) {
    const x = Math.round((i * W) / DEBUG_GRID_DIVISIONS);
    rectScratch.x0 = x;
    rectScratch.y0 = 0;
    rectScratch.x1 = x + 1;
    rectScratch.y1 = H;
    fillStyledRect(canvas, rectScratch, palette.grid);

    const labelWidth = MONO_CHAR_ADVANCE_PX * GRID_EDGE_LABELS[i - 1].length;
    textPosScratch.x = Math.min(W - labelWidth, x + DEBUG_GRID_LABEL_OFFSET);
    textPosScratch.y = DEBUG_GRID_LABEL_TOP_Y;
    drawDebugText(canvas, GRID_EDGE_LABELS[i - 1], palette.solid);

    const y = Math.round((i * H) / DEBUG_GRID_DIVISIONS);
    rectScratch.x0 = 0;
    rectScratch.y0 = y;
    rectScratch.x1 = W;
    rectScratch.y1 = y + 1;
    fillStyledRect(canvas, rectScratch, palette.grid);

    textPosScratch.x = DEBUG_GRID_LABEL_LEFT_X;
    textPosScratch.y = Math.max(0, y - MONO_GLYPH_H - 1);
    drawDebugText(canvas, GRID_EDGE_LABELS[i - 1], palette.solid);
  }
}

/**
 * Returns the memoized state-pill cache entry for `tracker`, creating it once per tracker instance.
 *
 * @param {DebugPrivacyMaskTracker} tracker - Camera privacy-mask tracker.
 * @returns {TrackerStatePillCache}
 */
function getTrackerStatePillCache(tracker) {
  let cached = statePillCache.get(tracker);
  if (!cached) {
    cached = {
      stableAgeSecs: -1,
      stablePill: 'MASK:STABLE 00s',
      settleTenths: -1,
      settlePill: 'MASK:SETTLE 0.0s',
    };
    statePillCache.set(tracker, cached);
  }
  return cached;
}

/**
 * Formats the compact top-center state pill (`MASK:STABLE 04s`, `MASK:MOVING`, `MASK:SETTLE 1.4s`, `MASK:PROBE`).
 *
 * @param {DebugPrivacyMaskTracker} tracker - Camera privacy-mask tracker.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function formatDebugStatePill(tracker, now) {
  const state = tracker.getState();
  if (state === MASK_TRACKER_STATES.MOVING) {
    return 'MASK:MOVING';
  }
  if (state === MASK_TRACKER_STATES.PROBING) {
    return 'MASK:PROBE';
  }
  const cached = getTrackerStatePillCache(tracker);
  if (state === MASK_TRACKER_STATES.SETTLING) {
    const tenths = Math.round(tracker.getSettlingRemainingMs(now) / MS_PER_TENTH);
    if (tenths !== cached.settleTenths) {
      cached.settleTenths = tenths;
      cached.settlePill = 'MASK:SETTLE ' + (tenths / TENTHS_PER_SECOND).toFixed(SETTLE_DECIMALS) + 's';
    }
    return cached.settlePill;
  }
  const changedAt = tracker.getStateChangedAt();
  const elapsedSecs = changedAt > 0 ? Math.max(0, Math.floor((now - changedAt) / MS_PER_SECOND)) : 0;
  const ageSecs = Math.min(MAX_PILL_SECS, elapsedSecs);
  if (ageSecs !== cached.stableAgeSecs) {
    cached.stableAgeSecs = ageSecs;
    const ageTag = ageSecs < PAD_TWO_DIGIT ? '0' + String(ageSecs) : String(ageSecs);
    cached.stablePill = 'MASK:STABLE ' + ageTag + 's';
  }
  return cached.stablePill;
}

/**
 * Draws the compact top-center state pill (`y = 6`, height `15`, above `y = 24` card margin).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {string} label - Formatted state pill text.
 * @param {YuvColorStyle} accent - Border and text YUV color.
 */
function drawStatePill(canvas, label, accent) {
  const textW = label.length * MONO_CHAR_ADVANCE_PX;
  const pillW = textW + DEBUG_PILL_PAD_X * 2;
  const pillX = Math.max(0, ((W - pillW) >> 1) & ~1);
  const pillX1 = Math.min(W, pillX + pillW);
  const pillY1 = DEBUG_PILL_Y + DEBUG_PILL_H;

  setRectX(pillX, pillX1);
  setRectY(DEBUG_PILL_Y, pillY1);
  fillStyledRect(canvas, rectScratch, PILL_SCRIM_YUV);
  setRectY(DEBUG_PILL_Y, DEBUG_PILL_Y + 1);
  fillStyledRect(canvas, rectScratch, accent);
  setRectY(pillY1 - 1, pillY1);
  fillStyledRect(canvas, rectScratch, accent);
  setRectY(DEBUG_PILL_Y, pillY1);
  setRectX(pillX, pillX + 1);
  fillStyledRect(canvas, rectScratch, accent);
  setRectX(pillX1 - 1, pillX1);
  fillStyledRect(canvas, rectScratch, accent);

  textPosScratch.x = pillX + DEBUG_PILL_PAD_X;
  textPosScratch.y = DEBUG_PILL_Y + DEBUG_PILL_TEXT_OFFSET_Y;
  drawDebugText(canvas, label, accent);
}

/**
 * Formats one active mask's compact calibration label (`id [x,y,w,h] score DET STATUS`).
 *
 * @param {DebugActivePrivacyMask} mask - Active tracked mask.
 * @param {boolean} isReacquiring - Whether the tracker is moving, settling, or probing.
 * @returns {string}
 */
function formatMaskBoxLabel(mask, isReacquiring) {
  let cached = maskBoxLabelCache.get(mask);
  if (!cached) {
    const b = mask.coverBox;
    const coords =
      `[${b[BOX_COORD_X].toFixed(BOX_DECIMALS)},${b[BOX_COORD_Y].toFixed(BOX_DECIMALS)},` +
      `${b[BOX_COORD_W].toFixed(BOX_DECIMALS)},${b[BOX_COORD_H].toFixed(BOX_DECIMALS)}]`;
    const prefix =
      mask.id + ' ' + coords + ' ' + mask.score.toFixed(SCORE_DECIMALS) + ' ' + mask.detector.toUpperCase();
    const stableTag = MASK_STATUS_SHORT_TAG[mask.status] || 'LOCK';
    cached = {
      stable: prefix + ' ' + stableTag,
      reacquiring: prefix + ' STTL',
    };
    maskBoxLabelCache.set(mask, cached);
  }
  return isReacquiring ? cached.reacquiring : cached.stable;
}

/**
 * Draws a compact scrim-backed debug label directly above (or inside) `boxRectScratch`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {string} label - Compact label text.
 * @param {YuvColorStyle} style - Accent color style.
 */
function drawDebugLabelForBox(canvas, label, style) {
  const labelW = label.length * MONO_CHAR_ADVANCE_PX + DEBUG_LABEL_PAD_X * 2;
  const lx = Math.max(0, Math.min(W - labelW, boxRectScratch.x0));
  const ly =
    boxRectScratch.y0 >= DEBUG_LABEL_MARGIN_Y + 2
      ? boxRectScratch.y0 - DEBUG_LABEL_MARGIN_Y
      : boxRectScratch.y0 + DEBUG_LABEL_INSIDE_Y;
  rectScratch.x0 = lx;
  rectScratch.y0 = Math.max(0, ly - 1);
  rectScratch.x1 = Math.min(W, lx + labelW);
  rectScratch.y1 = Math.min(H, ly - 1 + DEBUG_LABEL_BG_H);
  fillStyledRect(canvas, rectScratch, LABEL_SCRIM_YUV);
  textPosScratch.x = lx + DEBUG_LABEL_PAD_X;
  textPosScratch.y = ly;
  drawDebugText(canvas, label, style);
}

/**
 * Draws either a polygon outline or axis-aligned box outline for the current `boxRectScratch`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedPolygon|null|undefined} polygon - Optional normalized polygon.
 * @param {typeof polyOutlineCtxScratch} opts - Pre-populated style and dashed flag.
 */
function drawDebugShapeOutline(canvas, polygon, opts) {
  const polyTable = polygon ? getPolygonScanlineTable(polygon) : null;
  if (polygon && polyTable && !polyTable.isAxisAlignedRect) {
    drawPolygonOutline(canvas, polygon, opts);
  } else if (opts.dashed) {
    drawDashedOutline(canvas, boxRectScratch, opts.style);
  } else {
    drawSolidOutline(canvas, boxRectScratch, opts.style);
  }
}

/**
 * Draws one active privacy mask's debug outline (rectangle or arbitrary N-point polygon) and compact label.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {DebugActivePrivacyMask} mask - Active tracked mask.
 * @param {{ solid: YuvColorStyle, isReacquiring: boolean }} ctx - Palette primary color and tracker state flag.
 */
function drawDebugMaskEntry(canvas, mask, ctx) {
  if (!resolveBoxPixelRect(mask.coverBox)) {
    return;
  }
  const isGrace = mask.status === MASK_BOX_STATUSES.GRACE;
  const style = ctx.isReacquiring ? DEBUG_AMBER_SOLID : isGrace ? DEBUG_MAGENTA_SOLID : ctx.solid;
  polyOutlineCtxScratch.style = style;
  polyOutlineCtxScratch.dashed = ctx.isReacquiring || isGrace;
  drawDebugShapeOutline(canvas, mask.coverPolygon, polyOutlineCtxScratch);
  drawDebugLabelForBox(canvas, formatMaskBoxLabel(mask, ctx.isReacquiring), style);
}

/**
 * Draws one sub-threshold candidate preview outline (dashed amber) and cached score label on debug overlays.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {DebugCandidatePrivacyMask} cand - Sub-threshold candidate record.
 */
function drawDebugCandidateEntry(canvas, cand) {
  if (!resolveBoxPixelRect(cand.box)) {
    return;
  }
  polyOutlineCtxScratch.style = DEBUG_AMBER_SOLID;
  polyOutlineCtxScratch.dashed = true;
  drawDebugShapeOutline(canvas, cand.polygon, polyOutlineCtxScratch);
  let label = candidateLabelCache.get(cand);
  if (!label) {
    label = `CAND:${cand.id} ${cand.score.toFixed(SCORE_DECIMALS)}/${cand.minConfidence.toFixed(SCORE_DECIMALS)}`;
    candidateLabelCache.set(cand, label);
  }
  drawDebugLabelForBox(canvas, label, DEBUG_AMBER_SOLID);
}

/**
 * Paints the in-feed privacy-mask calibration debug overlay (`off`, `outline`, `grid`, or `full`) onto `canvas`
 * using visually distinct non-Frigate colors and zero per-frame buffer allocations.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {DebugPrivacyMaskTracker} tracker - Camera privacy-mask tracker.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function paintPrivacyDebugOverlay(canvas, tracker, now = Date.now()) {
  const mode = tracker.getEffectiveDebugOverlay(now);
  if (mode === MASK_DEBUG_OVERLAYS.OFF) {
    return;
  }
  const palette = DEBUG_PALETTE_BY_COLOR[tracker.getDebugColor()] || DEBUG_PALETTE_BY_COLOR[MASK_DEBUG_COLORS.YELLOW];

  if (mode === MASK_DEBUG_OVERLAYS.FULL) {
    drawChangedSceneTiles(canvas, tracker.getChangedTiles());
  }
  if (mode === MASK_DEBUG_OVERLAYS.GRID || mode === MASK_DEBUG_OVERLAYS.FULL) {
    drawCoordinateGrid(canvas, palette);
  }

  const hints = tracker.getConfiguredHints();
  for (let i = 0; i < hints.length; i++) {
    const hint = hints[i];
    const hintPolyTable = hint.polygon ? getPolygonScanlineTable(hint.polygon) : null;
    if (hint.polygon && hintPolyTable && !hintPolyTable.isAxisAlignedRect) {
      polyOutlineCtxScratch.style = DEBUG_SLATE_SOLID;
      polyOutlineCtxScratch.dashed = true;
      drawPolygonOutline(canvas, hint.polygon, polyOutlineCtxScratch);
    } else {
      drawApproxHintCorners(canvas, hint.approxBox);
    }
  }

  const trackerState = tracker.getState();
  const isReacquiring =
    trackerState === MASK_TRACKER_STATES.MOVING ||
    trackerState === MASK_TRACKER_STATES.SETTLING ||
    trackerState === MASK_TRACKER_STATES.PROBING;
  const activeMasks = tracker.getActiveMasks();
  debugMaskCtxScratch.solid = palette.solid;
  debugMaskCtxScratch.isReacquiring = isReacquiring;
  for (let i = 0; i < activeMasks.length; i++) {
    drawDebugMaskEntry(canvas, activeMasks[i], debugMaskCtxScratch);
  }
  const candidates = typeof tracker.getCandidateMasks === 'function' ? tracker.getCandidateMasks() : null;
  if (candidates) {
    for (let i = 0; i < candidates.length; i++) {
      drawDebugCandidateEntry(canvas, candidates[i]);
    }
  }

  const pillAccent = isReacquiring ? DEBUG_AMBER_SOLID : palette.solid;
  drawStatePill(canvas, formatDebugStatePill(tracker, now), pillAccent);
}

module.exports = {
  paintPrivacyDebugOverlay,
};
