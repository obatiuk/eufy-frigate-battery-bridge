// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation limited-range BT.709 (tv) YUV420p privacy cover painters (`black`, `frost` via 4x downsample,
 * 3-pass separable box blur, Smoked Obsidian tint, temporal damping, and bilinear upsample, and `pixelate` 16x16
 * block average) plus in-feed calibration `debug_overlay` (`outline`, `grid`, `full`, and state pill).
 */
'use strict';

const {W, H, MASK_COVERS, MASK_DEBUG_OVERLAYS, MASK_DEBUG_COLORS} = require('../config');
const {MASK_TRACKER_STATES, MASK_BOX_STATUSES, SCENE_GRID_W, SCENE_GRID_H} = require('../domain/privacy-mask');

/** @typedef {import('../config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('../domain/privacy-mask').NormalizedBox} NormalizedBox */
/** @typedef {import('../domain/privacy-mask').PrivacyMaskTracker} PrivacyMaskTracker */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   frigateKey: string,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   coverBox: NormalizedBox,
 *   coverPolygon?: NormalizedPolygon|null,
 * }>} PaintablePrivacyMask
 */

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
 * @typedef {{
 *   x0: number,
 *   y0: number,
 *   rw: number,
 *   rh: number,
 *   dw: number,
 *   dh: number,
 *   initialized: boolean,
 *   yBuf: Float32Array,
 *   uBuf: Float32Array,
 *   vBuf: Float32Array,
 * }} FrostTemporalSlot
 */

/**
 * @typedef {Readonly<{
 *   y: number,
 *   u: number,
 *   v: number,
 *   alpha: number,
 * }>} YuvColorStyle
 */

const HALF_W = W >> 1;
const HALF_H = H >> 1;
const Y_PLANE_BYTES = W * H;
const UV_PLANE_BYTES = HALF_W * HALF_H;
const V_PLANE_OFFSET = Y_PLANE_BYTES + UV_PLANE_BYTES;

const HALF_PIXEL = 0.5;
const MAX_CHANNEL_BYTE = 255;
const BLACK_TV_LUMA = 16;
const NEUTRAL_CHROMA = 128;
const CHROMA_ODD_WEIGHT = 0.5;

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

const PIXELATE_BLOCK_PX = 16;
const PIXELATE_CHROMA_BLOCK_PX = 8;

const FROST_DOWNSAMPLE_SHIFT = 3;
const FROST_DOWNSAMPLE_STEP = 8;
const FROST_DOWNSAMPLE_MASK = 7;
const FROST_SAMPLE_LO_OFFSET = 2;
const FROST_SAMPLE_HI_OFFSET = 6;
const FROST_AVG_SHIFT = 2;
const FROST_AVG_ROUND = 2;
const FROST_CHROMA_SHIFT = 2;
const FROST_CHROMA_STEP = 4;
const FROST_CHROMA_MASK = 3;
const FROST_CHROMA_CENTER_OFFSET = 2;
const FROST_BLUR_PASSES = 2;
const FROST_BLUR_RADIUS = 2;
const FROST_BLUR_DIAM = FROST_BLUR_RADIUS * 2 + 1;
const FROST_BLUR_INV_DIAM = 1 / FROST_BLUR_DIAM;
const FROST_BLUR_INIT_WEIGHT = FROST_BLUR_RADIUS + 1;
const FROST_BLUR_RIGHT_STEP = FROST_BLUR_RADIUS + 1;
const FROST_OBSIDIAN_R = 8;
const FROST_OBSIDIAN_G = 11;
const FROST_OBSIDIAN_B = 18;
const FROST_OBSIDIAN_ALPHA = 0.54;
const FROST_CHROMA_DAMP = 0.82;
const FROST_SHEEN_ALPHA = 0.08;
const FROST_SHEEN_GRAD_DROP = 0.65;
const FROST_TEMPORAL_ALPHA = 0.08;
const FROST_BILINEAR_SHIFT = 6;
const FROST_BILINEAR_ROUND = 32;
const FROST_CHROMA_BILINEAR_SHIFT = 4;
const FROST_CHROMA_BILINEAR_ROUND = 8;
const FROST_ROW_STRIDE = 2;
const MAX_FROST_W = (W + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT;
const MAX_FROST_H = (H + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT;
const MAX_FROST_CELLS = MAX_FROST_W * MAX_FROST_H;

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
const RECT_VERTEX_COUNT = 4;
const RECT_CORNER_EPS_PX = 0.75;
const RECT_CORNER_ALL_BITS = 15;
const CORNER_BIT_TL = 1;
const CORNER_BIT_TR = 2;
const CORNER_BIT_BL = 4;
const CORNER_BIT_BR = 8;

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

const OBSIDIAN_YUV = makeYuvColorStyle([FROST_OBSIDIAN_R, FROST_OBSIDIAN_G, FROST_OBSIDIAN_B], 1);
const WHITE_YUV = makeYuvColorStyle([MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE], 1);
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

// Pre-allocated module-level hot-path scratch buffers (zero per-frame heap allocations).
const frostY = new Uint8Array(MAX_FROST_CELLS);
const frostU = new Uint8Array(MAX_FROST_CELLS);
const frostV = new Uint8Array(MAX_FROST_CELLS);
const frostBlurTmp = new Uint8Array(MAX_FROST_CELLS);
const frostRowY = new Int32Array(MAX_FROST_W + 1);
const frostRowU = new Int32Array(MAX_FROST_W + 1);
const frostRowV = new Int32Array(MAX_FROST_W + 1);
const frostLineY = new Uint8Array(W);
const frostLineU = new Uint8Array(HALF_W);
const frostLineV = new Uint8Array(HALF_W);
const boxRectScratch = {x0: 0, y0: 0, x1: 0, y1: 0, rw: 0, rh: 0};
const frostGeomScratch = {x0: 0, y0: 0, x1: 0, y1: 0, rw: 0, rh: 0, dw: 0, dh: 0};
const rectScratch = {x0: 0, y0: 0, x1: 0, y1: 0};
const segScratch = {x0: 0, y0: 0, x1: 0, y1: 0, dashed: false};
const debugMaskCtxScratch = {solid: DEBUG_YELLOW_SOLID, isReacquiring: false};
const polyOutlineCtxScratch = {style: DEBUG_YELLOW_SOLID, dashed: false};
const textPosScratch = {x: 0, y: 0};
const TENTHS_PER_SECOND = 10;
const MS_PER_TENTH = 100;
/** @type {WeakMap<NormalizedPolygon, PolygonScanlineTable>} */
const polygonScanlineCache = new WeakMap();
/** @type {WeakMap<object, { stable: string, reacquiring: string }>} */
const maskBoxLabelCache = new WeakMap();
/** @type {WeakMap<object, string>} */
const candidateLabelCache = new WeakMap();
let cachedStableAgeSecs = -1;
let cachedStablePill = 'MASK:STABLE 00s';
let cachedSettleTenths = -1;
let cachedSettlePill = 'MASK:SETTLE 0.0s';

/**
 * Per-camera reusable temporal frost damping cache storing `Float32Array` accumulators keyed by mask identifier
 * so steady frames allocate zero heap buffers and never bleed across cameras or moved rectangles.
 */
class FrostTemporalCache {
  constructor() {
    /** @type {Map<string, FrostTemporalSlot>} */
    this._slots = new Map();
  }

  /**
   * Returns the reusable temporal accumulator slot for `key`, creating one lazily on first use.
   *
   * @param {string} key - Stable per-mask identifier (such as `mask.frigateKey`).
   * @returns {FrostTemporalSlot}
   */
  acquire(key) {
    let slot = this._slots.get(key);
    if (!slot) {
      slot = {
        x0: 0,
        y0: 0,
        rw: 0,
        rh: 0,
        dw: 0,
        dh: 0,
        initialized: false,
        yBuf: new Float32Array(0),
        uBuf: new Float32Array(0),
        vBuf: new Float32Array(0),
      };
      this._slots.set(key, slot);
    }
    return slot;
  }

  /**
   * Resets all cached temporal frost accumulators so the next render snaps cleanly.
   */
  clear() {
    this._slots.clear();
  }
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

/**
 * Paints a solid limited-range BT.709 `tv` black region (`Y=16, U=128, V=128`) into `canvas`,
 * clipping strictly to polygon scanline spans when an arbitrary N-point `polygon` is supplied.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedBox} normBox - Normalized `[x, y, w, h]` box.
 * @param {NormalizedPolygon|null} [polygon=null] - Optional normalized N-point polygon.
 */
function paintBlackCover(canvas, normBox, polygon = null) {
  const polyTable = polygon ? getPolygonScanlineTable(polygon) : null;
  if (polyTable && !polyTable.isAxisAlignedRect) {
    const {y0, rh, rowOffsets, spans, chromaRowOffsets, chromaSpans} = polyTable;
    for (let ly = 0; ly < rh; ly++) {
      const rowOff = (y0 + ly) * W;
      for (let s = rowOffsets[ly], sEnd = rowOffsets[ly + 1]; s < sEnd; s += 2) {
        canvas.fill(BLACK_TV_LUMA, rowOff + spans[s], rowOff + spans[s + 1]);
      }
    }
    const cy0 = y0 >> 1;
    for (let lcy = 0, ch = rh >> 1; lcy < ch; lcy++) {
      const cRow = (cy0 + lcy) * HALF_W;
      for (let s = chromaRowOffsets[lcy], sEnd = chromaRowOffsets[lcy + 1]; s < sEnd; s += 2) {
        canvas.fill(NEUTRAL_CHROMA, Y_PLANE_BYTES + cRow + chromaSpans[s], Y_PLANE_BYTES + cRow + chromaSpans[s + 1]);
        canvas.fill(NEUTRAL_CHROMA, V_PLANE_OFFSET + cRow + chromaSpans[s], V_PLANE_OFFSET + cRow + chromaSpans[s + 1]);
      }
    }
    return;
  }
  if (!resolveBoxPixelRect(normBox)) {
    return;
  }
  const {x0, y0, x1, y1} = boxRectScratch;
  for (let y = y0; y < y1; y++) {
    canvas.fill(BLACK_TV_LUMA, y * W + x0, y * W + x1);
  }
  const cx0 = x0 >> 1;
  const cx1 = x1 >> 1;
  for (let cy = y0 >> 1; cy < y1 >> 1; cy++) {
    const cRow = cy * HALF_W;
    canvas.fill(NEUTRAL_CHROMA, Y_PLANE_BYTES + cRow + cx0, Y_PLANE_BYTES + cRow + cx1);
    canvas.fill(NEUTRAL_CHROMA, V_PLANE_OFFSET + cRow + cx0, V_PLANE_OFFSET + cRow + cx1);
  }
}

/**
 * Paints `16x16` block-averaged pixelate luma strictly inside polygon scanline spans.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 */
function paintPixelatePolygonLuma(canvas, table) {
  const {x0, y0, x1, y1, rowOffsets, spans} = table;
  for (let by = y0; by < y1; by += PIXELATE_BLOCK_PX) {
    const byEnd = Math.min(y1, by + PIXELATE_BLOCK_PX);
    for (let bx = x0; bx < x1; bx += PIXELATE_BLOCK_PX) {
      const bxEnd = Math.min(x1, bx + PIXELATE_BLOCK_PX);
      let sumY = 0;
      let countY = 0;
      for (let y = by; y < byEnd; y++) {
        const ly = y - y0;
        const rowOff = y * W;
        const sStart = rowOffsets[ly];
        const sEnd = rowOffsets[ly + 1];
        for (let s = sStart; s < sEnd; s += 2) {
          const sL = spans[s] > bx ? spans[s] : bx;
          const sR = spans[s + 1] < bxEnd ? spans[s + 1] : bxEnd;
          if (sL < sR) {
            for (let x = sL; x < sR; x++) {
              sumY += canvas[rowOff + x];
            }
            countY += sR - sL;
          }
        }
      }
      if (countY === 0) {
        continue;
      }
      const avgY = (sumY / countY + HALF_PIXEL) | 0;
      for (let y = by; y < byEnd; y++) {
        const ly = y - y0;
        const rowOff = y * W;
        const sStart = rowOffsets[ly];
        const sEnd = rowOffsets[ly + 1];
        for (let s = sStart; s < sEnd; s += 2) {
          const sL = spans[s] > bx ? spans[s] : bx;
          const sR = spans[s + 1] < bxEnd ? spans[s + 1] : bxEnd;
          if (sL < sR) {
            canvas.fill(avgY, rowOff + sL, rowOff + sR);
          }
        }
      }
    }
  }
}

/**
 * Paints `8x8` block-averaged pixelate chroma strictly inside polygon scanline spans.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 */
function paintPixelatePolygonChroma(canvas, table) {
  const cx0 = table.x0 >> 1;
  const cy0 = table.y0 >> 1;
  const cx1 = table.x1 >> 1;
  const cy1 = table.y1 >> 1;
  const {chromaRowOffsets, chromaSpans} = table;
  for (let cby = cy0; cby < cy1; cby += PIXELATE_CHROMA_BLOCK_PX) {
    const cbyEnd = Math.min(cy1, cby + PIXELATE_CHROMA_BLOCK_PX);
    for (let cbx = cx0; cbx < cx1; cbx += PIXELATE_CHROMA_BLOCK_PX) {
      const cbxEnd = Math.min(cx1, cbx + PIXELATE_CHROMA_BLOCK_PX);
      let sumU = 0;
      let sumV = 0;
      let countC = 0;
      for (let cy = cby; cy < cbyEnd; cy++) {
        const lcy = cy - cy0;
        const uRow = Y_PLANE_BYTES + cy * HALF_W;
        const vRow = V_PLANE_OFFSET + cy * HALF_W;
        const sStart = chromaRowOffsets[lcy];
        const sEnd = chromaRowOffsets[lcy + 1];
        for (let s = sStart; s < sEnd; s += 2) {
          const sL = chromaSpans[s] > cbx ? chromaSpans[s] : cbx;
          const sR = chromaSpans[s + 1] < cbxEnd ? chromaSpans[s + 1] : cbxEnd;
          if (sL < sR) {
            for (let cx = sL; cx < sR; cx++) {
              sumU += canvas[uRow + cx];
              sumV += canvas[vRow + cx];
            }
            countC += sR - sL;
          }
        }
      }
      if (countC === 0) {
        continue;
      }
      const avgU = (sumU / countC + HALF_PIXEL) | 0;
      const avgV = (sumV / countC + HALF_PIXEL) | 0;
      for (let cy = cby; cy < cbyEnd; cy++) {
        const lcy = cy - cy0;
        const uRow = Y_PLANE_BYTES + cy * HALF_W;
        const vRow = V_PLANE_OFFSET + cy * HALF_W;
        const sStart = chromaRowOffsets[lcy];
        const sEnd = chromaRowOffsets[lcy + 1];
        for (let s = sStart; s < sEnd; s += 2) {
          const sL = chromaSpans[s] > cbx ? chromaSpans[s] : cbx;
          const sR = chromaSpans[s + 1] < cbxEnd ? chromaSpans[s + 1] : cbxEnd;
          if (sL < sR) {
            canvas.fill(avgU, uRow + sL, uRow + sR);
            canvas.fill(avgV, vRow + sL, vRow + sR);
          }
        }
      }
    }
  }
}

/**
 * Paints a `16x16` block-averaged pixelate cover into `canvas`, clipping strictly to polygon scanline spans
 * when an arbitrary N-point `polygon` is supplied.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedBox} normBox - Normalized `[x, y, w, h]` box.
 * @param {NormalizedPolygon|null} [polygon=null] - Optional normalized N-point polygon.
 */
function paintPixelateCover(canvas, normBox, polygon = null) {
  const polyTable = polygon ? getPolygonScanlineTable(polygon) : null;
  if (polyTable && !polyTable.isAxisAlignedRect) {
    paintPixelatePolygonLuma(canvas, polyTable);
    paintPixelatePolygonChroma(canvas, polyTable);
    return;
  }
  if (!resolveBoxPixelRect(normBox)) {
    return;
  }
  const {x0, y0, x1, y1} = boxRectScratch;

  for (let by = y0; by < y1; by += PIXELATE_BLOCK_PX) {
    const byEnd = Math.min(y1, by + PIXELATE_BLOCK_PX);
    for (let bx = x0; bx < x1; bx += PIXELATE_BLOCK_PX) {
      const bxEnd = Math.min(x1, bx + PIXELATE_BLOCK_PX);
      let sumY = 0;
      const countY = (byEnd - by) * (bxEnd - bx);
      for (let y = by; y < byEnd; y++) {
        const rowOff = y * W;
        for (let x = bx; x < bxEnd; x++) {
          sumY += canvas[rowOff + x];
        }
      }
      const avgY = (sumY / countY + HALF_PIXEL) | 0;
      for (let y = by; y < byEnd; y++) {
        const rowOff = y * W;
        canvas.fill(avgY, rowOff + bx, rowOff + bxEnd);
      }
    }
  }

  const cx0 = x0 >> 1;
  const cy0 = y0 >> 1;
  const cx1 = x1 >> 1;
  const cy1 = y1 >> 1;
  for (let cby = cy0; cby < cy1; cby += PIXELATE_CHROMA_BLOCK_PX) {
    const cbyEnd = Math.min(cy1, cby + PIXELATE_CHROMA_BLOCK_PX);
    for (let cbx = cx0; cbx < cx1; cbx += PIXELATE_CHROMA_BLOCK_PX) {
      const cbxEnd = Math.min(cx1, cbx + PIXELATE_CHROMA_BLOCK_PX);
      let sumU = 0;
      let sumV = 0;
      const countC = (cbyEnd - cby) * (cbxEnd - cbx);
      for (let cy = cby; cy < cbyEnd; cy++) {
        const uRow = Y_PLANE_BYTES + cy * HALF_W;
        const vRow = V_PLANE_OFFSET + cy * HALF_W;
        for (let cx = cbx; cx < cbxEnd; cx++) {
          sumU += canvas[uRow + cx];
          sumV += canvas[vRow + cx];
        }
      }
      const avgU = (sumU / countC + HALF_PIXEL) | 0;
      const avgV = (sumV / countC + HALF_PIXEL) | 0;
      for (let cy = cby; cy < cbyEnd; cy++) {
        const uRow = Y_PLANE_BYTES + cy * HALF_W;
        const vRow = V_PLANE_OFFSET + cy * HALF_W;
        canvas.fill(avgU, uRow + cbx, uRow + cbxEnd);
        canvas.fill(avgV, vRow + cbx, vRow + cbxEnd);
      }
    }
  }
}

/**
 * Downsamples the target box in `canvas` by `8x` (`4`-point strided luma average + center chroma sample per cell)
 * into module-level `frostY`, `frostU`, and `frostV` planes with zero divisions or inner loops.
 *
 * @param {Uint8Array} canvas - Source YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Even-aligned pixel and `8x`-downsampled grid geometry.
 */
function downsampleFrostPlanes(canvas, geom) {
  const {x0, y0, x1, y1, dw, dh} = geom;
  const cx0 = x0 >> 1;
  const cy0 = y0 >> 1;
  const maxX = x1 - 1;
  const maxY = y1 - 1;
  const maxCx = (x1 >> 1) - 1;
  const maxCy = (y1 >> 1) - 1;

  for (let dy = 0; dy < dh; dy++) {
    const baseY = y0 + (dy << FROST_DOWNSAMPLE_SHIFT);
    const syA = baseY + FROST_SAMPLE_LO_OFFSET < maxY ? baseY + FROST_SAMPLE_LO_OFFSET : maxY;
    const syB = baseY + FROST_SAMPLE_HI_OFFSET < maxY ? baseY + FROST_SAMPLE_HI_OFFSET : maxY;
    const rowA = syA * W;
    const rowB = syB * W;
    const rawCy = cy0 + (dy << FROST_CHROMA_SHIFT) + FROST_CHROMA_CENTER_OFFSET;
    const csy = rawCy < maxCy ? rawCy : maxCy;
    const uRow = Y_PLANE_BYTES + csy * HALF_W;
    const vRow = V_PLANE_OFFSET + csy * HALF_W;
    const dstRow = dy * dw;

    for (let dx = 0; dx < dw; dx++) {
      const baseX = x0 + (dx << FROST_DOWNSAMPLE_SHIFT);
      const sxA = baseX + FROST_SAMPLE_LO_OFFSET < maxX ? baseX + FROST_SAMPLE_LO_OFFSET : maxX;
      const sxB = baseX + FROST_SAMPLE_HI_OFFSET < maxX ? baseX + FROST_SAMPLE_HI_OFFSET : maxX;
      const sumY = canvas[rowA + sxA] + canvas[rowA + sxB] + canvas[rowB + sxA] + canvas[rowB + sxB];
      frostY[dstRow + dx] = (sumY + FROST_AVG_ROUND) >> FROST_AVG_SHIFT;

      const rawCx = cx0 + (dx << FROST_CHROMA_SHIFT) + FROST_CHROMA_CENTER_OFFSET;
      const csx = rawCx < maxCx ? rawCx : maxCx;
      frostU[dstRow + dx] = canvas[uRow + csx];
      frostV[dstRow + dx] = canvas[vRow + csx];
    }
  }
}

/**
 * Runs one horizontal + vertical sliding-window box blur pass in place on a compact `dw x dh` plane.
 *
 * @param {Uint8Array} plane - Compact plane buffer (`frostY`, `frostU`, or `frostV`).
 * @param {number} width - Plane width in cells.
 * @param {number} height - Plane height in cells.
 */
function boxBlurSmallPlane(plane, width, height) {
  const maxX = width - 1;
  const maxY = height - 1;
  const x1 = 1 < maxX ? 1 : maxX;
  const x2 = FROST_BLUR_RADIUS < maxX ? FROST_BLUR_RADIUS : maxX;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let sum = plane[rowOff] * FROST_BLUR_INIT_WEIGHT + plane[rowOff + x1] + plane[rowOff + x2];
    for (let x = 0; x < width; x++) {
      frostBlurTmp[rowOff + x] = (sum * FROST_BLUR_INV_DIAM) | 0;
      const leftIdx = x > FROST_BLUR_RADIUS ? x - FROST_BLUR_RADIUS : 0;
      const rightIdx = x + FROST_BLUR_RIGHT_STEP < maxX ? x + FROST_BLUR_RIGHT_STEP : maxX;
      sum += plane[rowOff + rightIdx] - plane[rowOff + leftIdx];
    }
  }

  const y1Off = (1 < maxY ? 1 : maxY) * width;
  const y2Off = (FROST_BLUR_RADIUS < maxY ? FROST_BLUR_RADIUS : maxY) * width;
  for (let x = 0; x < width; x++) {
    let sum = frostBlurTmp[x] * FROST_BLUR_INIT_WEIGHT + frostBlurTmp[y1Off + x] + frostBlurTmp[y2Off + x];
    for (let y = 0; y < height; y++) {
      plane[y * width + x] = (sum * FROST_BLUR_INV_DIAM) | 0;
      const topIdx = y > FROST_BLUR_RADIUS ? y - FROST_BLUR_RADIUS : 0;
      const botIdx = y + FROST_BLUR_RIGHT_STEP < maxY ? y + FROST_BLUR_RIGHT_STEP : maxY;
      sum += frostBlurTmp[botIdx * width + x] - frostBlurTmp[topIdx * width + x];
    }
  }
}

/**
 * Applies chroma damping, Smoked Obsidian `#080b12` tint, and subtle top-lit frost sheen to `frostY`/`frostU`/`frostV`.
 *
 * @param {number} dw - Downsampled grid width.
 * @param {number} dh - Downsampled grid height.
 */
function tintFrostPlanes(dw, dh) {
  const invObsidian = 1 - FROST_OBSIDIAN_ALPHA;
  const obsYTerm = OBSIDIAN_YUV.y * FROST_OBSIDIAN_ALPHA;
  const obsUTerm = OBSIDIAN_YUV.u * FROST_OBSIDIAN_ALPHA;
  const obsVTerm = OBSIDIAN_YUV.v * FROST_OBSIDIAN_ALPHA;
  const denomH = Math.max(1, dh);

  for (let dy = 0; dy < dh; dy++) {
    const grad = Math.max(0, 1 - FROST_SHEEN_GRAD_DROP * (dy / denomH));
    const sheenA = FROST_SHEEN_ALPHA * grad;
    const invSheenA = 1 - sheenA;
    const whiteYTerm = WHITE_YUV.y * sheenA;
    const neutralChromaTerm = NEUTRAL_CHROMA * sheenA;
    const rowOff = dy * dw;

    for (let dx = 0; dx < dw; dx++) {
      const idx = rowOff + dx;
      const rawY = frostY[idx];
      const dampU = NEUTRAL_CHROMA + (frostU[idx] - NEUTRAL_CHROMA) * FROST_CHROMA_DAMP;
      const dampV = NEUTRAL_CHROMA + (frostV[idx] - NEUTRAL_CHROMA) * FROST_CHROMA_DAMP;

      const tintedY = rawY * invObsidian + obsYTerm;
      const tintedU = dampU * invObsidian + obsUTerm;
      const tintedV = dampV * invObsidian + obsVTerm;

      frostY[idx] = (tintedY * invSheenA + whiteYTerm + HALF_PIXEL) | 0;
      frostU[idx] = (tintedU * invSheenA + neutralChromaTerm + HALF_PIXEL) | 0;
      frostV[idx] = (tintedV * invSheenA + neutralChromaTerm + HALF_PIXEL) | 0;
    }
  }
}

/**
 * Applies temporal EMA damping (`alpha = 0.08`) to `frostY`/`frostU`/`frostV` using a reusable `FrostTemporalSlot`,
 * snapping cleanly on first frame or whenever the box geometry changes.
 *
 * @param {FrostTemporalSlot} slot - Per-mask temporal accumulator.
 * @param {typeof frostGeomScratch} geom - Current box pixel and downsampled grid geometry.
 */
function applyFrostTemporalDamping(slot, geom) {
  const cells = geom.dw * geom.dh;
  const sameGeom =
    slot.initialized &&
    slot.x0 === geom.x0 &&
    slot.y0 === geom.y0 &&
    slot.rw === geom.rw &&
    slot.rh === geom.rh &&
    slot.dw === geom.dw &&
    slot.dh === geom.dh;

  if (slot.yBuf.length < cells) {
    slot.yBuf = new Float32Array(cells);
    slot.uBuf = new Float32Array(cells);
    slot.vBuf = new Float32Array(cells);
  }

  const {yBuf, uBuf, vBuf} = slot;
  if (!sameGeom) {
    for (let i = 0; i < cells; i++) {
      yBuf[i] = frostY[i];
      uBuf[i] = frostU[i];
      vBuf[i] = frostV[i];
    }
    slot.x0 = geom.x0;
    slot.y0 = geom.y0;
    slot.rw = geom.rw;
    slot.rh = geom.rh;
    slot.dw = geom.dw;
    slot.dh = geom.dh;
    slot.initialized = true;
    return;
  }

  const alpha = FROST_TEMPORAL_ALPHA;
  const invAlpha = 1 - alpha;
  for (let i = 0; i < cells; i++) {
    const ny = yBuf[i] * invAlpha + frostY[i] * alpha;
    const nu = uBuf[i] * invAlpha + frostU[i] * alpha;
    const nv = vBuf[i] * invAlpha + frostV[i] * alpha;
    yBuf[i] = ny;
    uBuf[i] = nu;
    vBuf[i] = nv;
    frostY[i] = (ny + HALF_PIXEL) | 0;
    frostU[i] = (nu + HALF_PIXEL) | 0;
    frostV[i] = (nv + HALF_PIXEL) | 0;
  }
}

/**
 * Expands `frostRowY` across `geom.rw` pixels into `dstBuf` starting at `dstOff` via unrolled `8px` stepping.
 *
 * @param {Uint8Array} dstBuf - Target luma buffer (`canvas` or `frostLineY`).
 * @param {number} dstOff - Starting byte offset inside `dstBuf`.
 * @param {typeof frostGeomScratch} geom - Even-aligned pixel and `8x`-downsampled grid geometry.
 */
function expandFrostLumaRow(dstBuf, dstOff, geom) {
  const {rw, dw} = geom;
  const maxDx = dw - 1;
  const fullCellsX = rw >> FROST_DOWNSAMPLE_SHIFT;
  const remStart = fullCellsX << FROST_DOWNSAMPLE_SHIFT;
  let dst = dstOff;
  for (let dx = 0; dx < fullCellsX; dx++) {
    const a = frostRowY[dx];
    const step = frostRowY[dx + 1] - a;
    let acc = (a << FROST_DOWNSAMPLE_SHIFT) + FROST_BILINEAR_ROUND;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
  }
  if (remStart < rw) {
    const a = frostRowY[fullCellsX];
    const nextIdx = fullCellsX + 1 < dw ? fullCellsX + 1 : maxDx;
    const step = frostRowY[nextIdx] - a;
    let acc = (a << FROST_DOWNSAMPLE_SHIFT) + FROST_BILINEAR_ROUND;
    for (let lx = remStart; lx < rw; lx++) {
      dstBuf[dst++] = acc >> FROST_BILINEAR_SHIFT;
      acc += step;
    }
  }
}

/**
 * Expands one chroma row (`frostRowU` or `frostRowV`) across `cw` samples into `dstBuf` at `dstOff` (`4px` unrolled).
 *
 * @param {Uint8Array} dstBuf - Target chroma buffer (`canvas` or `frostLineU`/`frostLineV`).
 * @param {number} dstOff - Starting byte offset inside `dstBuf`.
 * @param {Int32Array} rowSrc - Vertically interpolated chroma row (`frostRowU` or `frostRowV`).
 */
function expandFrostChromaRow(dstBuf, dstOff, rowSrc) {
  const cw = frostGeomScratch.rw >> 1;
  const dw = frostGeomScratch.dw;
  const maxDx = dw - 1;
  const fullCellsC = cw >> FROST_CHROMA_SHIFT;
  const remC = fullCellsC << FROST_CHROMA_SHIFT;
  let dst = dstOff;
  for (let dx = 0; dx < fullCellsC; dx++) {
    const a = rowSrc[dx];
    const step = rowSrc[dx + 1] - a;
    let acc = (a << FROST_CHROMA_SHIFT) + FROST_CHROMA_BILINEAR_ROUND;
    dstBuf[dst++] = acc >> FROST_CHROMA_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_CHROMA_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_CHROMA_BILINEAR_SHIFT;
    acc += step;
    dstBuf[dst++] = acc >> FROST_CHROMA_BILINEAR_SHIFT;
  }
  if (remC < cw) {
    const nextIdx = fullCellsC + 1 < dw ? fullCellsC + 1 : maxDx;
    const a = rowSrc[fullCellsC];
    const step = rowSrc[nextIdx] - a;
    let acc = (a << FROST_CHROMA_SHIFT) + FROST_CHROMA_BILINEAR_ROUND;
    for (let lcx = remC; lcx < cw; lcx++) {
      dstBuf[dst++] = acc >> FROST_CHROMA_BILINEAR_SHIFT;
      acc += step;
    }
  }
}

/**
 * Interpolates one vertical luma row of `frostY` at offset `ly` into `frostRowY`.
 *
 * @param {number} ly - Row offset inside bbox (`0..rh-1`).
 * @param {typeof frostGeomScratch} geom - Frost geometry.
 */
function interpFrostLumaRow(ly, geom) {
  const {dw, dh} = geom;
  const maxDx = dw - 1;
  const maxDy = dh - 1;
  const dy0 = ly >> FROST_DOWNSAMPLE_SHIFT;
  const dy1 = dy0 < maxDy ? dy0 + 1 : maxDy;
  const fy = ly & FROST_DOWNSAMPLE_MASK;
  const wy0 = FROST_DOWNSAMPLE_STEP - fy;
  const row0 = dy0 * dw;
  const row1 = dy1 * dw;
  for (let dx = 0; dx < dw; dx++) {
    frostRowY[dx] = frostY[row0 + dx] * wy0 + frostY[row1 + dx] * fy;
  }
  frostRowY[dw] = frostRowY[maxDx];
}

/**
 * Interpolates one vertical chroma row of `frostU`/`frostV` at offset `lcy` into `frostRowU`/`frostRowV`.
 *
 * @param {number} lcy - Chroma row offset inside bbox (`0..ch-1`).
 * @param {typeof frostGeomScratch} geom - Frost geometry.
 */
function interpFrostChromaRow(lcy, geom) {
  const {dw, dh} = geom;
  const maxDx = dw - 1;
  const maxDy = dh - 1;
  const dy0 = lcy >> FROST_CHROMA_SHIFT;
  const dy1 = dy0 < maxDy ? dy0 + 1 : maxDy;
  const fy = lcy & FROST_CHROMA_MASK;
  const wy0 = FROST_CHROMA_STEP - fy;
  const row0 = dy0 * dw;
  const row1 = dy1 * dw;
  for (let dx = 0; dx < dw; dx++) {
    frostRowU[dx] = frostU[row0 + dx] * wy0 + frostU[row1 + dx] * fy;
    frostRowV[dx] = frostV[row0 + dx] * wy0 + frostV[row1 + dx] * fy;
  }
  frostRowU[dw] = frostRowU[maxDx];
  frostRowV[dw] = frostRowV[maxDx];
}

/**
 * Bilinearly upsamples the `8x`-downsampled frosted luma plane into `canvas` using unrolled `8px` horizontal
 * linear stepping and native `copyWithin` row pairing to stay under the `0.5 ms` frame budget.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Even-aligned pixel and `8x`-downsampled grid geometry.
 */
function upsampleFrostLuma(canvas, geom) {
  const {x0, y0, rw, rh} = geom;
  for (let ly = 0; ly < rh; ly += FROST_ROW_STRIDE) {
    interpFrostLumaRow(ly, geom);
    const rowStart = (y0 + ly) * W + x0;
    expandFrostLumaRow(canvas, rowStart, geom);
    if (ly + 1 < rh) {
      canvas.copyWithin(rowStart + W, rowStart, rowStart + rw);
    }
  }
}

/**
 * Bilinearly upsamples the `8x`-downsampled frosted `U`/`V` chroma planes into `canvas` using unrolled `4px`
 * horizontal linear stepping and native `copyWithin` row pairing.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Even-aligned pixel and `8x`-downsampled grid geometry.
 */
function upsampleFrostChroma(canvas, geom) {
  const cx0 = geom.x0 >> 1;
  const cy0 = geom.y0 >> 1;
  const cw = geom.rw >> 1;
  const ch = geom.rh >> 1;
  for (let lcy = 0; lcy < ch; lcy += FROST_ROW_STRIDE) {
    interpFrostChromaRow(lcy, geom);
    const uStart = Y_PLANE_BYTES + (cy0 + lcy) * HALF_W + cx0;
    const vStart = V_PLANE_OFFSET + (cy0 + lcy) * HALF_W + cx0;
    expandFrostChromaRow(canvas, uStart, frostRowU);
    expandFrostChromaRow(canvas, vStart, frostRowV);
    if (lcy + 1 < ch) {
      canvas.copyWithin(uStart + HALF_W, uStart, uStart + cw);
      canvas.copyWithin(vStart + HALF_W, vStart, vStart + cw);
    }
  }
}

/**
 * Bilinearly upsamples the `8x`-downsampled frosted planes back into the target `YUV420p` rectangle in `canvas`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Even-aligned pixel and `8x`-downsampled grid geometry.
 */
function upsampleFrostPlanes(canvas, geom) {
  upsampleFrostLuma(canvas, geom);
  upsampleFrostChroma(canvas, geom);
}

/**
 * Copies one upsampled luma scanline from `frostLineY` into `canvas` strictly within the polygon spans of row `ly`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 * @param {number} ly - Row index relative to `table.y0`.
 */
function writePolygonFrostLumaRow(canvas, table, ly) {
  const sStart = table.rowOffsets[ly];
  const sEnd = table.rowOffsets[ly + 1];
  if (sStart === sEnd) {
    return;
  }
  const rowOff = (table.y0 + ly) * W;
  const x0 = table.x0;
  const spans = table.spans;
  for (let s = sStart; s < sEnd; s += 2) {
    const xL = spans[s];
    const xR = spans[s + 1];
    for (let x = xL; x < xR; x++) {
      canvas[rowOff + x] = frostLineY[x - x0];
    }
  }
}

/**
 * Bilinearly upsamples `frostY` into `frostLineY` and writes strictly inside polygon scanline spans (zero allocs).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Enclosing bbox frost geometry.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 */
function upsampleFrostPolygonLuma(canvas, geom, table) {
  const {rh} = geom;
  for (let ly = 0; ly < rh; ly += FROST_ROW_STRIDE) {
    const hasRow0 = table.rowOffsets[ly] < table.rowOffsets[ly + 1];
    const hasRow1 = ly + 1 < rh && table.rowOffsets[ly + 1] < table.rowOffsets[ly + 2];
    if (!hasRow0 && !hasRow1) {
      continue;
    }
    interpFrostLumaRow(ly, geom);
    expandFrostLumaRow(frostLineY, 0, geom);
    if (hasRow0) {
      writePolygonFrostLumaRow(canvas, table, ly);
    }
    if (hasRow1) {
      writePolygonFrostLumaRow(canvas, table, ly + 1);
    }
  }
}

/**
 * Copies one upsampled `U`/`V` chroma scanline from `frostLineU`/`frostLineV` into `canvas` inside polygon spans.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 * @param {number} lcy - Chroma row index relative to `table.y0 >> 1`.
 */
function writePolygonFrostChromaRow(canvas, table, lcy) {
  const sStart = table.chromaRowOffsets[lcy];
  const sEnd = table.chromaRowOffsets[lcy + 1];
  if (sStart === sEnd) {
    return;
  }
  const cRow = ((table.y0 >> 1) + lcy) * HALF_W;
  const uRow = Y_PLANE_BYTES + cRow;
  const vRow = V_PLANE_OFFSET + cRow;
  const cx0 = table.x0 >> 1;
  const spans = table.chromaSpans;
  for (let s = sStart; s < sEnd; s += 2) {
    const cxL = spans[s];
    const cxR = spans[s + 1];
    for (let cx = cxL; cx < cxR; cx++) {
      const lx = cx - cx0;
      canvas[uRow + cx] = frostLineU[lx];
      canvas[vRow + cx] = frostLineV[lx];
    }
  }
}

/**
 * Bilinearly upsamples `frostU`/`frostV` into scratch lines and writes strictly inside polygon chroma spans.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Enclosing bbox frost geometry.
 * @param {PolygonScanlineTable} table - Precomputed polygon scanline table.
 */
function upsampleFrostPolygonChroma(canvas, geom, table) {
  const ch = geom.rh >> 1;
  for (let lcy = 0; lcy < ch; lcy += FROST_ROW_STRIDE) {
    const hasRow0 = table.chromaRowOffsets[lcy] < table.chromaRowOffsets[lcy + 1];
    const hasRow1 = lcy + 1 < ch && table.chromaRowOffsets[lcy + 1] < table.chromaRowOffsets[lcy + 2];
    if (!hasRow0 && !hasRow1) {
      continue;
    }
    interpFrostChromaRow(lcy, geom);
    expandFrostChromaRow(frostLineU, 0, frostRowU);
    expandFrostChromaRow(frostLineV, 0, frostRowV);
    if (hasRow0) {
      writePolygonFrostChromaRow(canvas, table, lcy);
    }
    if (hasRow1) {
      writePolygonFrostChromaRow(canvas, table, lcy + 1);
    }
  }
}

/**
 * Runs the shared `8x` downsample -> 2-pass blur -> tint -> optional temporal damping pipeline into `frostY/U/V`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {typeof frostGeomScratch} geom - Even-aligned bbox and grid geometry.
 * @param {FrostTemporalSlot|null} frostSlot - Optional temporal accumulator.
 */
function prepareFrostPlanes(canvas, geom, frostSlot) {
  const {dw, dh} = geom;
  downsampleFrostPlanes(canvas, geom);
  for (let pass = 0; pass < FROST_BLUR_PASSES; pass++) {
    boxBlurSmallPlane(frostY, dw, dh);
    boxBlurSmallPlane(frostU, dw, dh);
    boxBlurSmallPlane(frostV, dw, dh);
  }
  tintFrostPlanes(dw, dh);
  if (frostSlot) {
    applyFrostTemporalDamping(frostSlot, geom);
  }
}

/**
 * Paints a frosted-glass Smoked Obsidian cover inside an arbitrary N-point `polygon` (downsampling/blurring
 * the enclosing bbox, then writing back strictly inside polygon scanline spans so outside pixels stay untouched).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedPolygon} polygon - Frozen normalized polygon.
 * @param {FrostTemporalSlot|null} [frostSlot=null] - Optional temporal accumulator.
 */
function paintFrostPolygonCover(canvas, polygon, frostSlot = null) {
  const table = getPolygonScanlineTable(polygon);
  if (!table) {
    return;
  }
  const dw = Math.max(1, (table.rw + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT);
  const dh = Math.max(1, (table.rh + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT);
  frostGeomScratch.x0 = table.x0;
  frostGeomScratch.y0 = table.y0;
  frostGeomScratch.x1 = table.x1;
  frostGeomScratch.y1 = table.y1;
  frostGeomScratch.rw = table.rw;
  frostGeomScratch.rh = table.rh;
  frostGeomScratch.dw = dw;
  frostGeomScratch.dh = dh;

  prepareFrostPlanes(canvas, frostGeomScratch, frostSlot);
  if (table.isAxisAlignedRect) {
    upsampleFrostPlanes(canvas, frostGeomScratch);
    return;
  }
  upsampleFrostPolygonLuma(canvas, frostGeomScratch, table);
  upsampleFrostPolygonChroma(canvas, frostGeomScratch, table);
}

/**
 * Paints a frosted-glass Smoked Obsidian cover (`4x` downsample -> 3-pass separable box blur -> tint -> optional
 * temporal damping -> `4x` bilinear upsample) into `canvas` with zero per-frame allocations.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {NormalizedBox} normBox - Normalized `[x, y, w, h]` box.
 * @param {FrostTemporalSlot|null} [frostSlot=null] - Optional temporal accumulator (`null` disables temporal damping).
 */
function paintFrostCover(canvas, normBox, frostSlot = null) {
  if (!resolveBoxPixelRect(normBox)) {
    return;
  }
  const {x0, y0, x1, y1, rw, rh} = boxRectScratch;
  const dw = Math.max(1, (rw + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT);
  const dh = Math.max(1, (rh + FROST_DOWNSAMPLE_MASK) >> FROST_DOWNSAMPLE_SHIFT);
  frostGeomScratch.x0 = x0;
  frostGeomScratch.y0 = y0;
  frostGeomScratch.x1 = x1;
  frostGeomScratch.y1 = y1;
  frostGeomScratch.rw = rw;
  frostGeomScratch.rh = rh;
  frostGeomScratch.dw = dw;
  frostGeomScratch.dh = dh;

  prepareFrostPlanes(canvas, frostGeomScratch, frostSlot);
  upsampleFrostPlanes(canvas, frostGeomScratch);
}

/**
 * Paints all active privacy covers (`black`, `frost`, `pixelate`; skipping `none`) onto `canvas` in order,
 * using `coverPolygon` when available and falling back to `coverBox`.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {ReadonlyArray<PaintablePrivacyMask>} activeMasks - Active privacy mask instances.
 * @param {FrostTemporalCache|null} [frostCache=null] - Per-camera temporal frost cache (`null` on sleeping cards).
 */
function paintPrivacyCovers(canvas, activeMasks, frostCache = null) {
  for (let i = 0; i < activeMasks.length; i++) {
    const mask = activeMasks[i];
    const poly = mask.coverPolygon || null;
    switch (mask.cover) {
      case MASK_COVERS.BLACK:
        paintBlackCover(canvas, mask.coverBox, poly);
        break;
      case MASK_COVERS.PIXELATE:
        paintPixelateCover(canvas, mask.coverBox, poly);
        break;
      case MASK_COVERS.FROST: {
        const slot = frostCache ? frostCache.acquire(mask.frigateKey) : null;
        if (poly) {
          paintFrostPolygonCover(canvas, poly, slot);
        } else {
          paintFrostCover(canvas, mask.coverBox, slot);
        }
        break;
      }
      case MASK_COVERS.NONE:
      default:
        break;
    }
  }
}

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
 * Formats the compact top-center state pill (`MASK:STABLE 04s`, `MASK:MOVING`, `MASK:SETTLE 1.4s`, `MASK:PROBE`).
 *
 * @param {PrivacyMaskTracker} tracker - Camera privacy-mask tracker.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function formatDebugStatePill(tracker, now) {
  const state = tracker.getState();
  if (state === MASK_TRACKER_STATES.MOVING) {
    return 'MASK:MOVING';
  }
  if (state === MASK_TRACKER_STATES.SETTLING) {
    const tenths = Math.round(tracker.getSettlingRemainingMs(now) / MS_PER_TENTH);
    if (tenths !== cachedSettleTenths) {
      cachedSettleTenths = tenths;
      cachedSettlePill = 'MASK:SETTLE ' + (tenths / TENTHS_PER_SECOND).toFixed(SETTLE_DECIMALS) + 's';
    }
    return cachedSettlePill;
  }
  if (state === MASK_TRACKER_STATES.PROBING) {
    return 'MASK:PROBE';
  }
  const changedAt = tracker.getStateChangedAt();
  const elapsedSecs = changedAt > 0 ? Math.max(0, Math.floor((now - changedAt) / MS_PER_SECOND)) : 0;
  const ageSecs = Math.min(MAX_PILL_SECS, elapsedSecs);
  if (ageSecs !== cachedStableAgeSecs) {
    cachedStableAgeSecs = ageSecs;
    const ageTag = ageSecs < PAD_TWO_DIGIT ? '0' + String(ageSecs) : String(ageSecs);
    cachedStablePill = 'MASK:STABLE ' + ageTag + 's';
  }
  return cachedStablePill;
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
 * @param {import('../domain/privacy-mask').ActivePrivacyMask} mask - Active tracked mask.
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
 * @param {import('../domain/privacy-mask').ActivePrivacyMask} mask - Active tracked mask.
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
 * @param {import('../domain/privacy-mask').CandidatePrivacyMask} cand - Sub-threshold candidate record.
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
 * @param {PrivacyMaskTracker} tracker - Camera privacy-mask tracker.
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
  FrostTemporalCache,
  paintBlackCover,
  paintPixelateCover,
  paintFrostCover,
  paintPrivacyCovers,
  paintPrivacyDebugOverlay,
};
