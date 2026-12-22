// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation limited-range BT.709 (tv) YUV420p privacy cover painters (`black` fill, `pixelate` 16x16 luma /
 * 8x8 chroma block average, and the `paintPrivacyCovers` dispatcher routing `frost` to `./privacy-frost`).
 */
'use strict';

const {W, H, MASK_COVERS} = require('../infra/config');
const {boxRectScratch, resolveBoxPixelRect, getPolygonScanlineTable} = require('./privacy-geometry');
const {paintFrostPolygonCover, paintFrostCover} = require('./privacy-frost');

/** @typedef {import('./privacy-geometry').NormalizedBox} NormalizedBox */
/** @typedef {import('./privacy-geometry').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./privacy-geometry').PolygonScanlineTable} PolygonScanlineTable */
/** @typedef {import('./privacy-frost').FrostTemporalCache} FrostTemporalCache */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   frigateKey: string,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   coverBox: NormalizedBox,
 *   coverPolygon?: NormalizedPolygon|null,
 * }>} PaintablePrivacyMask
 */

const HALF_W = W >> 1;
const HALF_H = H >> 1;
const Y_PLANE_BYTES = W * H;
const UV_PLANE_BYTES = HALF_W * HALF_H;
const V_PLANE_OFFSET = Y_PLANE_BYTES + UV_PLANE_BYTES;

const HALF_PIXEL = 0.5;
const BLACK_TV_LUMA = 16;
const NEUTRAL_CHROMA = 128;

const PIXELATE_BLOCK_PX = 16;
const PIXELATE_CHROMA_BLOCK_PX = 8;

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

module.exports = {
  paintBlackCover,
  paintPixelateCover,
  paintPrivacyCovers,
};
