// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation limited-range BT.709 (tv) YUV420p frosted-glass Smoked Obsidian privacy cover pipeline
 * (`8x` strided downsample, 2-pass separable box blur, tint + top-lit sheen, per-camera temporal EMA damping,
 * and unrolled bilinear upsample across rectangles and arbitrary N-point scanline polygons).
 */
'use strict';

const {W, H} = require('../infra/config');
const {boxRectScratch, makeYuvColorStyle, resolveBoxPixelRect, getPolygonScanlineTable} = require('./privacy-geometry');

/** @typedef {import('./privacy-geometry').NormalizedBox} NormalizedBox */
/** @typedef {import('./privacy-geometry').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./privacy-geometry').PolygonScanlineTable} PolygonScanlineTable */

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

const HALF_W = W >> 1;
const HALF_H = H >> 1;
const Y_PLANE_BYTES = W * H;
const UV_PLANE_BYTES = HALF_W * HALF_H;
const V_PLANE_OFFSET = Y_PLANE_BYTES + UV_PLANE_BYTES;

const HALF_PIXEL = 0.5;
const MAX_CHANNEL_BYTE = 255;
const NEUTRAL_CHROMA = 128;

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

const OBSIDIAN_YUV = makeYuvColorStyle([FROST_OBSIDIAN_R, FROST_OBSIDIAN_G, FROST_OBSIDIAN_B], 1);
const WHITE_YUV = makeYuvColorStyle([MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE], 1);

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
const frostGeomScratch = {x0: 0, y0: 0, x1: 0, y1: 0, rw: 0, rh: 0, dw: 0, dh: 0};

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
 * Paints a frosted-glass Smoked Obsidian cover (`8x` downsample -> 2-pass separable box blur -> tint -> optional
 * temporal damping -> `8x` bilinear upsample) into `canvas` with zero per-frame allocations.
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

module.exports = {
  FrostTemporalCache,
  paintFrostPolygonCover,
  paintFrostCover,
};
