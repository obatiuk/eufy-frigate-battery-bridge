// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Low-level YUV420p planar pixel blending, Smoked Obsidian Crystal surfaces,
 * high-contrast diagnostic HUD matte scrim + haloed monospace text, separable
 * box blur, and region copying.
 */
'use strict';

const {W, H, FRAME, SLEEP_SCREENS} = require('../config');

const FROSTED_BLUR_PASSES = 3;
const FROSTED_LUMA_BLUR_RADIUS = 12;
const FROSTED_CHROMA_BLUR_RADIUS = 6;
const ROUNDED_BOX_BLUR_PAD_PX = 28;
const HALF_PIXEL = 0.5;
const MAX_CHANNEL_BYTE = 255;
const BLACK_BG_LUMA = 0x10;
const SLATE_BG_LUMA = 0x22;
const NEUTRAL_CHROMA = 0x80;

const SMOKED_OBSIDIAN_R = 8;
const SMOKED_OBSIDIAN_G = 11;
const SMOKED_OBSIDIAN_B = 18;
const SMOKED_OBSIDIAN_ALPHA = 0.54;
const CRYSTAL_CHROMA_DAMP = 0.82;
const CRYSTAL_FROST_ALPHA = 0.11;
const CRYSTAL_FROST_GRAD_DROP = 0.65;
const CRYSTAL_AA_RADIUS = 0.82;
const CRYSTAL_TANGENT_INSET = 0.5;
const CRYSTAL_SSAA_GRID = 4;
const CRYSTAL_SSAA_SAMPLES = 16;
const SMOOTHSTEP_A = 3;
const SMOOTHSTEP_B = 2;
const CHROMA_ODD_WEIGHT = 0.5;
const CHROMA_QUAD_AVG = 0.25;
const BT709_KR = 0.2126;
const BT709_KG = 0.7152;
const BT709_KB = 0.0722;
const TV_LUMA_SPAN = 219;
const TV_CHROMA_HALF_SPAN = 112;
const LUMA_COEFF_R = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KR;
const LUMA_COEFF_G = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KG;
const LUMA_COEFF_B = (TV_LUMA_SPAN / MAX_CHANNEL_BYTE) * BT709_KB;
const LUMA_OFFSET = 16;
const CHROMA_U_R = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KR / (1 - BT709_KB));
const CHROMA_U_G = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KG / (1 - BT709_KB));
const CHROMA_U_B = TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE;
const CHROMA_V_R = TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE;
const CHROMA_V_G = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KG / (1 - BT709_KR));
const CHROMA_V_B = (-TV_CHROMA_HALF_SPAN / MAX_CHANNEL_BYTE) * (BT709_KB / (1 - BT709_KR));
const CHROMA_OFFSET = 128;

const HUD_CORNER_RADIUS_PX = 6;
const HUD_MAX_BLUR_LUMA = 60;
const HUD_LUMA_SCALE = 0.25;
const HUD_LUMA_LIFT = 12;
const HUD_CHROMA_DAMP = 0.08;
const HUD_SCRIM_R = 10;
const HUD_SCRIM_G = 13;
const HUD_SCRIM_B = 19;
const HUD_SCRIM_ALPHA = 0.86;
const HUD_BORDER_ALPHA = 0.22;
const HUD_RIM_WIDTH_PX = 1;
const HUD_BAND_OFFSET_X = 48;
const HUD_BAND_RIGHT_INSET = 54;
const HUD_BAND_ROW1_Y = 21;
const HUD_BAND_ROW3_Y = 51;
const HUD_BAND_HEIGHT = 14;
const HUD_BAND_ALPHA = 0.045;
const HUD_DIVIDER_X = 45;
const HUD_DIVIDER_PAD_Y = 8;
const HUD_DIVIDER_ALPHA = 0.14;

const MONO_CHAR_ADVANCE_PX = 7;
const MONO_GLYPH_W = 5;
const MONO_GLYPH_H = 9;
const HUD_HALO_R = 4;
const HUD_HALO_G = 5;
const HUD_HALO_B = 8;
const HUD_HALO_SIDE_WEIGHT = 0.65;
const HUD_HALO_TRAIL_WEIGHT = 0.85;
const HUD_PIPE_HALO_ALPHA = 0.45;
const HUD_KEY_HALO_ALPHA = 0.75;
const HUD_VAL_HALO_ALPHA = 0.88;
const HUD_PLAIN_HALO_ALPHA = 0.8;
const HUD_PIPE_RGB = Object.freeze([105, 110, 120]);
const HUD_KEY_RGB = Object.freeze([176, 182, 192]);
const HUD_VAL_RGB = Object.freeze([255, 255, 255]);
const ASCII_TABLE_LEN = 128;
const SPACE_CHAR_CODE = 32;
const COLON_CHAR_CODE = 58;
const PIPE_CHAR_CODE = 124;
const YUV_FLOAT_CHANNELS = 3;

// Reusable scratch buffers for separable box-blur passes, blurred sub-regions, and base backdrop canvas.
let blurScratch = Buffer.allocUnsafe(0);
let regionScratch = Buffer.allocUnsafe(0);
const blurredRegionScratch = {buf: regionScratch, lumaSize: 0, chromaSize: 0, cw: 0};
const bgCanvasScratch = Buffer.allocUnsafe(FRAME);
const BG_CANVAS_SNAPSHOT = Object.freeze({baseCanvas: bgCanvasScratch, hasBackground: true});
const BG_CANVAS_SOLID = Object.freeze({baseCanvas: bgCanvasScratch, hasBackground: false});

/**
 * Blends an RGB pixel with opacity alpha (0..1) into a raw YUV420p frame buffer at (x, y).
 *
 * @param {Uint8Array} yuvBuf - Target YUV420p frame buffer of length FRAME.
 * @param {number} x - Horizontal pixel coordinate (0..W-1).
 * @param {number} y - Vertical pixel coordinate (0..H-1).
 * @param {number} r - Red component (0..255).
 * @param {number} g - Green component (0..255).
 * @param {number} b - Blue component (0..255).
 * @param {number} alpha - Opacity from 0.0 (transparent) to 1.0 (opaque).
 */
function blendYuvPixel(yuvBuf, x, y, r, g, b, alpha) {
  if (x < 0 || x >= W || y < 0 || y >= H || alpha <= 0) {
    return;
  }
  const a = alpha > 1 ? 1 : alpha;
  const invA = 1 - a;

  const yVal = (LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + LUMA_OFFSET + HALF_PIXEL) | 0;
  const yIdx = y * W + x;
  yuvBuf[yIdx] = (yuvBuf[yIdx] * invA + yVal * a + HALF_PIXEL) | 0;

  const chromaA = (x & 1) === 0 && (y & 1) === 0 ? a : a * CHROMA_ODD_WEIGHT;
  const invChromaA = 1 - chromaA;
  const uVal = (CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0;
  const vVal = (CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0;
  const chromaOffset = (y >> 1) * (W >> 1) + (x >> 1);
  const uIdx = W * H + chromaOffset;
  const vIdx = uIdx + (W >> 1) * (H >> 1);
  yuvBuf[uIdx] = (yuvBuf[uIdx] * invChromaA + uVal * chromaA + HALF_PIXEL) | 0;
  yuvBuf[vIdx] = (yuvBuf[vIdx] * invChromaA + vVal * chromaA + HALF_PIXEL) | 0;
}

/**
 * Draws a filled rectangle onto a YUV420p frame buffer with alpha blending.
 *
 * @param {Uint8Array} yuvBuf - Target YUV420p frame buffer.
 * @param {number} rx - Left X coordinate.
 * @param {number} ry - Top Y coordinate.
 * @param {number} rw - Rectangle width in pixels.
 * @param {number} rh - Rectangle height in pixels.
 * @param {number} r - Red component (0..255).
 * @param {number} g - Green component (0..255).
 * @param {number} b - Blue component (0..255).
 * @param {number} alpha - Opacity (0..1).
 */
function fillYuvRect(yuvBuf, rx, ry, rw, rh, r, g, b, alpha) {
  if (alpha <= 0) {
    return;
  }
  const x0 = Math.max(0, Math.round(rx));
  const y0 = Math.max(0, Math.round(ry));
  const x1 = Math.min(W, Math.round(rx + rw));
  const y1 = Math.min(H, Math.round(ry + rh));
  if (x0 >= x1 || y0 >= y1) {
    return;
  }
  const a = alpha > 1 ? 1 : alpha;
  const invA = 1 - a;
  const oddChromaA = a * CHROMA_ODD_WEIGHT;
  const invOddChromaA = 1 - oddChromaA;
  const yVal = (LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + LUMA_OFFSET + HALF_PIXEL) | 0;
  const uVal = (CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0;
  const vVal = (CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0;
  const yTerm = yVal * a;
  const uEvenTerm = uVal * a;
  const vEvenTerm = vVal * a;
  const uOddTerm = uVal * oddChromaA;
  const vOddTerm = vVal * oddChromaA;
  const halfW = W >> 1;
  const lumaBytes = W * H;
  const chromaBytes = halfW * (H >> 1);

  for (let y = y0; y < y1; y++) {
    const rowOff = y * W;
    const chromaRowOff = lumaBytes + (y >> 1) * halfW;
    const yEven = (y & 1) === 0;
    for (let x = x0; x < x1; x++) {
      const yIdx = rowOff + x;
      yuvBuf[yIdx] = (yuvBuf[yIdx] * invA + yTerm + HALF_PIXEL) | 0;

      const uIdx = chromaRowOff + (x >> 1);
      const vIdx = uIdx + chromaBytes;
      if (yEven && (x & 1) === 0) {
        yuvBuf[uIdx] = (yuvBuf[uIdx] * invA + uEvenTerm + HALF_PIXEL) | 0;
        yuvBuf[vIdx] = (yuvBuf[vIdx] * invA + vEvenTerm + HALF_PIXEL) | 0;
      } else {
        yuvBuf[uIdx] = (yuvBuf[uIdx] * invOddChromaA + uOddTerm + HALF_PIXEL) | 0;
        yuvBuf[vIdx] = (yuvBuf[vIdx] * invOddChromaA + vOddTerm + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Performs a single horizontal + vertical sliding-window box blur pass on a planar Y, U, or V buffer.
 *
 * @param {Uint8Array} buf - Target YUV420p region buffer.
 * @param {number} offset - Byte offset where the plane starts.
 * @param {number} width - Plane width in pixels.
 * @param {number} height - Plane height in pixels.
 * @param {number} radius - Blur kernel radius in pixels.
 */
function boxBlurPlane(buf, offset, width, height, radius) {
  const planeLen = width * height;
  if (blurScratch.length < planeLen) {
    blurScratch = Buffer.allocUnsafe(planeLen);
  }
  const diam = radius * 2 + 1;

  for (let y = 0; y < height; y++) {
    const rowOff = offset + y * width;
    const tmpRow = y * width;
    let sum = buf[rowOff] * (radius + 1);
    for (let i = 1; i <= radius; i++) {
      sum += buf[rowOff + Math.min(width - 1, i)];
    }
    for (let x = 0; x < width; x++) {
      blurScratch[tmpRow + x] = (sum / diam) | 0;
      const leftIdx = Math.max(0, x - radius);
      const rightIdx = Math.min(width - 1, x + radius + 1);
      sum += buf[rowOff + rightIdx] - buf[rowOff + leftIdx];
    }
  }

  for (let x = 0; x < width; x++) {
    let sum = blurScratch[x] * (radius + 1);
    for (let i = 1; i <= radius; i++) {
      sum += blurScratch[Math.min(height - 1, i) * width + x];
    }
    for (let y = 0; y < height; y++) {
      buf[offset + y * width + x] = (sum / diam) | 0;
      const topIdx = Math.max(0, y - radius);
      const botIdx = Math.min(height - 1, y + radius + 1);
      sum += blurScratch[botIdx * width + x] - blurScratch[topIdx * width + x];
    }
  }
}

/**
 * Extracts and blurs a rectangular sub-region of a YUV420p frame buffer using a 3-pass
 * separable box blur to produce a frosted-glass backdrop behind status cards.
 *
 * @param {Uint8Array} canvas - Source YUV420p frame buffer of length FRAME.
 * @param {number} rx0 - Even-aligned left X coordinate of the region.
 * @param {number} ry0 - Even-aligned top Y coordinate of the region.
 * @param {number} rw - Even-aligned width of the region.
 * @param {number} rh - Even-aligned height of the region.
 * @returns {{ buf: Uint8Array, lumaSize: number, chromaSize: number, cw: number }}
 */
function extractBlurredRegion(canvas, rx0, ry0, rw, rh) {
  const cw = rw >> 1;
  const ch = rh >> 1;
  const lumaSize = rw * rh;
  const chromaSize = cw * ch;
  const totalBytes = lumaSize + chromaSize * 2;
  if (regionScratch.length < totalBytes) {
    regionScratch = Buffer.allocUnsafe(totalBytes);
    blurredRegionScratch.buf = regionScratch;
  }
  const regionBuf = regionScratch;

  for (let y = 0; y < rh; y++) {
    const srcOff = (ry0 + y) * W + rx0;
    const dstOff = y * rw;
    for (let x = 0; x < rw; x++) {
      regionBuf[dstOff + x] = canvas[srcOff + x];
    }
  }

  const fullCw = W >> 1;
  const fullChromaSize = fullCw * (H >> 1);
  for (let cy = 0; cy < ch; cy++) {
    const srcU = W * H + ((ry0 >> 1) + cy) * fullCw + (rx0 >> 1);
    const srcV = srcU + fullChromaSize;
    const dstU = lumaSize + cy * cw;
    const dstV = dstU + chromaSize;
    for (let cx = 0; cx < cw; cx++) {
      regionBuf[dstU + cx] = canvas[srcU + cx];
      regionBuf[dstV + cx] = canvas[srcV + cx];
    }
  }

  for (let pass = 0; pass < FROSTED_BLUR_PASSES; pass++) {
    boxBlurPlane(regionBuf, 0, rw, rh, FROSTED_LUMA_BLUR_RADIUS);
    boxBlurPlane(regionBuf, lumaSize, cw, ch, FROSTED_CHROMA_BLUR_RADIUS);
    boxBlurPlane(regionBuf, lumaSize + chromaSize, cw, ch, FROSTED_CHROMA_BLUR_RADIUS);
  }

  blurredRegionScratch.lumaSize = lumaSize;
  blurredRegionScratch.chromaSize = chromaSize;
  blurredRegionScratch.cw = cw;
  return blurredRegionScratch;
}

/**
 * Converts RGB (0..255) to floating-point limited-range BT.709 (tv) [y, u, v] values.
 *
 * @param {number} r - Red component.
 * @param {number} g - Green component.
 * @param {number} b - Blue component.
 * @returns {readonly [number, number, number]}
 */
function rgbToYuvFloat(r, g, b) {
  return Object.freeze([
    LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + LUMA_OFFSET,
    CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + CHROMA_OFFSET,
    CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + CHROMA_OFFSET,
  ]);
}

/**
 * Evaluates a cubic Hermite smoothstep from edge0 (0.0) to edge1 (1.0).
 *
 * @param {number} edge0 - Lower edge.
 * @param {number} edge1 - Upper edge.
 * @param {number} x - Sample value.
 * @returns {number}
 */
function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (SMOOTHSTEP_A - SMOOTHSTEP_B * t);
}

/**
 * Computes 4x4 subpixel Gaussian/smoothstep anti-aliased capsule coverage (0..1) at (px, py).
 *
 * @param {number} px - Capsule-relative X.
 * @param {number} py - Capsule-relative Y.
 * @param {{ hx: number, hy: number, innerHalfW: number, innerHalfH: number, rSafe: number }} geom - Capsule geometry.
 * @returns {number}
 */
function computeSmoothCapsuleCov(px, py, geom) {
  const {hx, hy, innerHalfW, innerHalfH, rSafe} = geom;
  const qxCenter = Math.abs(px + HALF_PIXEL - hx) - innerHalfW;
  const qyCenter = Math.abs(py + HALF_PIXEL - hy) - innerHalfH;
  const qxCenterPos = Math.max(qxCenter, 0);
  const qyCenterPos = Math.max(qyCenter, 0);
  const sdfCenter =
    Math.sqrt(qxCenterPos * qxCenterPos + qyCenterPos * qyCenterPos) +
    Math.min(Math.max(qxCenter, qyCenter), 0) -
    rSafe;

  const fastMargin = CRYSTAL_AA_RADIUS + HALF_PIXEL;
  if (sdfCenter <= -fastMargin) {
    return 1;
  }
  if (sdfCenter >= fastMargin) {
    return 0;
  }

  const invGrid = 1 / CRYSTAL_SSAA_GRID;
  let sum = 0;
  for (let sy = 0; sy < CRYSTAL_SSAA_GRID; sy++) {
    const yf = py + (sy + HALF_PIXEL) * invGrid;
    const qy = Math.abs(yf - hy) - innerHalfH;
    const qyPos = Math.max(qy, 0);
    const qyPosSq = qyPos * qyPos;
    for (let sx = 0; sx < CRYSTAL_SSAA_GRID; sx++) {
      const xf = px + (sx + HALF_PIXEL) * invGrid;
      const qx = Math.abs(xf - hx) - innerHalfW;
      const qxPos = Math.max(qx, 0);
      const d = Math.sqrt(qxPos * qxPos + qyPosSq) + Math.min(Math.max(qx, qy), 0) - rSafe;
      sum += smoothstep(CRYSTAL_AA_RADIUS, -CRYSTAL_AA_RADIUS, d);
    }
  }
  return sum / CRYSTAL_SSAA_SAMPLES;
}

const OBSIDIAN_YUV = rgbToYuvFloat(SMOKED_OBSIDIAN_R, SMOKED_OBSIDIAN_G, SMOKED_OBSIDIAN_B);
const WHITE_YUV = rgbToYuvFloat(MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE, MAX_CHANNEL_BYTE);
const DEFAULT_CRYSTAL_OPTS = Object.freeze({});
const crystalGeomScratch = {hx: 0, hy: 0, innerHalfW: 0, innerHalfH: 0, rSafe: 0};
const crystalJewelYuvScratch = new Float64Array(YUV_FLOAT_CHANNELS);
/**
 * @type {{
 *   canvas: Uint8Array,
 *   boxX: number,
 *   boxY: number,
 *   boxH: number,
 *   rx0: number,
 *   ry0: number,
 *   rw: number,
 *   rh: number,
 *   blurred: { buf: Uint8Array, lumaSize: number, chromaSize: number, cw: number }|null,
 *   geom: { hx: number, hy: number, innerHalfW: number, innerHalfH: number, rSafe: number },
 *   hasJewel: boolean,
 *   jewelYuv: ArrayLike<number>,
 *   jewelAlpha: number,
 *   frostAlpha: number
 * }}
 */
const crystalCtxScratch = {
  canvas: bgCanvasScratch,
  boxX: 0,
  boxY: 0,
  boxH: 0,
  rx0: 0,
  ry0: 0,
  rw: 0,
  rh: 0,
  blurred: null,
  geom: crystalGeomScratch,
  hasJewel: false,
  jewelYuv: OBSIDIAN_YUV,
  jewelAlpha: 0,
  frostAlpha: CRYSTAL_FROST_ALPHA,
};
const crystalP00 = new Float64Array(YUV_FLOAT_CHANNELS);
const crystalP10 = new Float64Array(YUV_FLOAT_CHANNELS);
const crystalP01 = new Float64Array(YUV_FLOAT_CHANNELS);
const crystalP11 = new Float64Array(YUV_FLOAT_CHANNELS);

/**
 * Evaluates the composite YUV target color at one pixel (gx, gy) into `out` using `crystalCtxScratch`.
 *
 * @param {number} gx - Frame X coordinate.
 * @param {number} gy - Frame Y coordinate.
 * @param {Float64Array} out - Pre-allocated 3-element YUV scratch pixel slot.
 */
function evalCrystalPixelTarget(gx, gy, out) {
  const ctx = crystalCtxScratch;
  const {canvas} = ctx;
  const halfW = W >> 1;
  const uOff = W * H;
  const vOff = uOff + halfW * (H >> 1);
  const bgY = canvas[gy * W + gx];
  const cIdx = (gy >> 1) * halfW + (gx >> 1);
  const bgU = canvas[uOff + cIdx];
  const bgV = canvas[vOff + cIdx];

  const px = gx - ctx.boxX;
  const py = gy - ctx.boxY;
  if (px < 0 || px >= ctx.geom.hx * 2 || py < 0 || py >= ctx.boxH) {
    out[0] = bgY;
    out[1] = bgU;
    out[2] = bgV;
    return;
  }
  const cov = computeSmoothCapsuleCov(px, py, ctx.geom);
  if (cov <= 0) {
    out[0] = bgY;
    out[1] = bgU;
    out[2] = bgV;
    return;
  }

  let intY = bgY;
  let intU = bgU;
  let intV = bgV;
  if (ctx.blurred) {
    const lx = Math.max(0, Math.min(ctx.rw - 1, gx - ctx.rx0));
    const ly = Math.max(0, Math.min(ctx.rh - 1, gy - ctx.ry0));
    intY = ctx.blurred.buf[ly * ctx.rw + lx];
    const rOff = (ly >> 1) * ctx.blurred.cw + (lx >> 1);
    intU = NEUTRAL_CHROMA + (ctx.blurred.buf[ctx.blurred.lumaSize + rOff] - NEUTRAL_CHROMA) * CRYSTAL_CHROMA_DAMP;
    intV =
      NEUTRAL_CHROMA +
      (ctx.blurred.buf[ctx.blurred.lumaSize + ctx.blurred.chromaSize + rOff] - NEUTRAL_CHROMA) * CRYSTAL_CHROMA_DAMP;
  }

  if (!ctx.hasJewel) {
    intY = intY * (1 - SMOKED_OBSIDIAN_ALPHA) + OBSIDIAN_YUV[0] * SMOKED_OBSIDIAN_ALPHA;
    intU = intU * (1 - SMOKED_OBSIDIAN_ALPHA) + OBSIDIAN_YUV[1] * SMOKED_OBSIDIAN_ALPHA;
    intV = intV * (1 - SMOKED_OBSIDIAN_ALPHA) + OBSIDIAN_YUV[2] * SMOKED_OBSIDIAN_ALPHA;
  } else {
    intY = intY * (1 - ctx.jewelAlpha) + ctx.jewelYuv[0] * ctx.jewelAlpha;
    intU = intU * (1 - ctx.jewelAlpha) + ctx.jewelYuv[1] * ctx.jewelAlpha;
    intV = intV * (1 - ctx.jewelAlpha) + ctx.jewelYuv[2] * ctx.jewelAlpha;
  }

  if (ctx.frostAlpha > 0) {
    const grad = Math.max(0, 1 - CRYSTAL_FROST_GRAD_DROP * (py / Math.max(1, ctx.boxH)));
    const fAlpha = ctx.frostAlpha * grad;
    intY = intY * (1 - fAlpha) + WHITE_YUV[0] * fAlpha;
    intU = intU * (1 - fAlpha) + NEUTRAL_CHROMA * fAlpha;
    intV = intV * (1 - fAlpha) + NEUTRAL_CHROMA * fAlpha;
  }

  out[0] = bgY * (1 - cov) + intY * cov;
  out[1] = bgU * (1 - cov) + intU * cov;
  out[2] = bgV * (1 - cov) + intV * cov;
}

/**
 * Populates module-level `crystalCtxScratch` and `crystalGeomScratch` in place for one crystal surface draw.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ boxX: number, boxY: number, boxW: number, boxH: number }} bounds - Card bounds.
 * @param {{
 *   radius?: number,
 *   blurBackdrop?: boolean,
 *   jewelRgb?: readonly number[]|null,
 *   jewelAlpha?: number,
 *   whiteFrostAlpha?: number
 * }} opts - Surface options.
 */
function populateCrystalContext(canvas, bounds, opts) {
  const {boxX, boxY, boxW, boxH} = bounds;
  const hx = boxW / 2;
  const hy = boxH / 2;
  const radius = opts.radius === undefined ? hy : opts.radius;
  const blurBackdrop = opts.blurBackdrop !== false;
  const jewelRgb = opts.jewelRgb || null;
  const jewelAlpha = opts.jewelAlpha || 0;
  const frostAlpha = opts.whiteFrostAlpha === undefined ? CRYSTAL_FROST_ALPHA : opts.whiteFrostAlpha;

  const pad = ROUNDED_BOX_BLUR_PAD_PX;
  const rx0 = Math.max(0, (boxX - pad) & ~1);
  const ry0 = Math.max(0, (boxY - pad) & ~1);
  const rx1 = Math.min(W, (boxX + boxW + pad + 1) & ~1);
  const ry1 = Math.min(H, (boxY + boxH + pad + 1) & ~1);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  const blurred = blurBackdrop ? extractBlurredRegion(canvas, rx0, ry0, rw, rh) : null;

  const rSafe = Math.max(1, Math.min(radius, hx, hy) - CRYSTAL_TANGENT_INSET);
  crystalGeomScratch.hx = hx;
  crystalGeomScratch.hy = hy;
  crystalGeomScratch.innerHalfW = Math.max(0, hx - CRYSTAL_TANGENT_INSET - rSafe);
  crystalGeomScratch.innerHalfH = Math.max(0, hy - CRYSTAL_TANGENT_INSET - rSafe);
  crystalGeomScratch.rSafe = rSafe;

  const hasJewel = Boolean(jewelRgb && jewelAlpha > 0);
  if (hasJewel && jewelRgb) {
    const r = jewelRgb[0];
    const g = jewelRgb[1];
    const b = jewelRgb[2];
    crystalJewelYuvScratch[0] = LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + LUMA_OFFSET;
    crystalJewelYuvScratch[1] = CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + CHROMA_OFFSET;
    crystalJewelYuvScratch[2] = CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + CHROMA_OFFSET;
  }

  crystalCtxScratch.canvas = canvas;
  crystalCtxScratch.boxX = boxX;
  crystalCtxScratch.boxY = boxY;
  crystalCtxScratch.boxH = boxH;
  crystalCtxScratch.rx0 = rx0;
  crystalCtxScratch.ry0 = ry0;
  crystalCtxScratch.rw = rw;
  crystalCtxScratch.rh = rh;
  crystalCtxScratch.blurred = blurred;
  crystalCtxScratch.hasJewel = hasJewel;
  crystalCtxScratch.jewelYuv = hasJewel && jewelRgb ? crystalJewelYuvScratch : OBSIDIAN_YUV;
  crystalCtxScratch.jewelAlpha = jewelAlpha;
  crystalCtxScratch.frostAlpha = frostAlpha;
}

/**
 * Renders the borderless, hairline-free Smoked Obsidian Crystal surface using 16x subpixel
 * Gaussian/smoothstep anti-aliasing and 2x2 YUV420p chroma averaging:
 * - 3-pass video blur with 0.82 chroma damping
 * - 54% Smoked Obsidian (#080b12) tint on non-jewel capsules
 * - 11% top-lit white frost sheen
 * - Strictly 0px border rim and 0px outer hairline
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer of length FRAME.
 * @param {{ boxX: number, boxY: number, boxW: number, boxH: number }} bounds - Card bounds.
 * @param {{
 *   radius?: number,
 *   blurBackdrop?: boolean,
 *   jewelRgb?: readonly number[]|null,
 *   jewelAlpha?: number,
 *   whiteFrostAlpha?: number
 * }} [opts=DEFAULT_CRYSTAL_OPTS] - Surface options.
 */
function drawCrystalSurface(canvas, bounds, opts = DEFAULT_CRYSTAL_OPTS) {
  populateCrystalContext(canvas, bounds, opts);
  const {boxX, boxY, boxW, boxH} = bounds;
  const xStart = Math.max(0, boxX & ~1);
  const yStart = Math.max(0, boxY & ~1);
  const xEnd = Math.min(W, (boxX + boxW + 1) & ~1);
  const yEnd = Math.min(H, (boxY + boxH + 1) & ~1);
  const halfW = W >> 1;
  const uOff = W * H;
  const vOff = uOff + halfW * (H >> 1);

  for (let gy = yStart; gy < yEnd; gy += 2) {
    for (let gx = xStart; gx < xEnd; gx += 2) {
      evalCrystalPixelTarget(gx, gy, crystalP00);
      evalCrystalPixelTarget(gx + 1, gy, crystalP10);
      evalCrystalPixelTarget(gx, gy + 1, crystalP01);
      evalCrystalPixelTarget(gx + 1, gy + 1, crystalP11);

      canvas[gy * W + gx] = (crystalP00[0] + HALF_PIXEL) | 0;
      canvas[gy * W + gx + 1] = (crystalP10[0] + HALF_PIXEL) | 0;
      canvas[(gy + 1) * W + gx] = (crystalP01[0] + HALF_PIXEL) | 0;
      canvas[(gy + 1) * W + gx + 1] = (crystalP11[0] + HALF_PIXEL) | 0;

      const cIdx = (gy >> 1) * halfW + (gx >> 1);
      canvas[uOff + cIdx] =
        ((crystalP00[1] + crystalP10[1] + crystalP01[1] + crystalP11[1]) * CHROMA_QUAD_AVG + HALF_PIXEL) | 0;
      canvas[vOff + cIdx] =
        ((crystalP00[2] + crystalP10[2] + crystalP01[2] + crystalP11[2]) * CHROMA_QUAD_AVG + HALF_PIXEL) | 0;
    }
  }
}

const HUD_MASK_OUTSIDE = 0;
const HUD_MASK_INTERIOR = 1;
const HUD_MASK_EDGE = 2;
const HUD_SCRIM_Y =
  (LUMA_COEFF_R * HUD_SCRIM_R + LUMA_COEFF_G * HUD_SCRIM_G + LUMA_COEFF_B * HUD_SCRIM_B + LUMA_OFFSET + HALF_PIXEL) | 0;
const HUD_SCRIM_U =
  (CHROMA_U_R * HUD_SCRIM_R + CHROMA_U_G * HUD_SCRIM_G + CHROMA_U_B * HUD_SCRIM_B + CHROMA_OFFSET + HALF_PIXEL) | 0;
const HUD_SCRIM_V =
  (CHROMA_V_R * HUD_SCRIM_R + CHROMA_V_G * HUD_SCRIM_G + CHROMA_V_B * HUD_SCRIM_B + CHROMA_OFFSET + HALF_PIXEL) | 0;
const HUD_SCRIM_INV_ALPHA = 1 - HUD_SCRIM_ALPHA;
const HUD_SCRIM_ODD_ALPHA = HUD_SCRIM_ALPHA * CHROMA_ODD_WEIGHT;
const HUD_SCRIM_INV_ODD_ALPHA = 1 - HUD_SCRIM_ODD_ALPHA;
const HUD_SCRIM_Y_TERM = HUD_SCRIM_Y * HUD_SCRIM_ALPHA;
const HUD_SCRIM_U_EVEN_TERM = HUD_SCRIM_U * HUD_SCRIM_ALPHA;
const HUD_SCRIM_V_EVEN_TERM = HUD_SCRIM_V * HUD_SCRIM_ALPHA;
const HUD_SCRIM_U_ODD_TERM = HUD_SCRIM_U * HUD_SCRIM_ODD_ALPHA;
const HUD_SCRIM_V_ODD_TERM = HUD_SCRIM_V * HUD_SCRIM_ODD_ALPHA;
const HUD_WHITE_Y =
  (LUMA_COEFF_R * MAX_CHANNEL_BYTE +
    LUMA_COEFF_G * MAX_CHANNEL_BYTE +
    LUMA_COEFF_B * MAX_CHANNEL_BYTE +
    LUMA_OFFSET +
    HALF_PIXEL) |
  0;
const HUD_WHITE_U =
  (CHROMA_U_R * MAX_CHANNEL_BYTE +
    CHROMA_U_G * MAX_CHANNEL_BYTE +
    CHROMA_U_B * MAX_CHANNEL_BYTE +
    CHROMA_OFFSET +
    HALF_PIXEL) |
  0;
const HUD_WHITE_V =
  (CHROMA_V_R * MAX_CHANNEL_BYTE +
    CHROMA_V_G * MAX_CHANNEL_BYTE +
    CHROMA_V_B * MAX_CHANNEL_BYTE +
    CHROMA_OFFSET +
    HALF_PIXEL) |
  0;

/**
 * @typedef {Readonly<{
 *   boxX: number,
 *   boxY: number,
 *   boxW: number,
 *   boxH: number,
 *   rx0: number,
 *   ry0: number,
 *   rw: number,
 *   rh: number,
 *   kinds: Uint8Array,
 *   edgeAlphas: Float64Array
 * }>} HudSurfaceMask
 */

/** @type {WeakMap<object, HudSurfaceMask>} */
const hudSurfaceMaskByBounds = new WeakMap();

/**
 * Pre-computes the rounded-rectangle pixel coverage classification and exact edge anti-aliasing weights for a HUD box.
 *
 * @param {{ boxX: number, boxY: number, boxW: number, boxH: number }} bounds - HUD bounding box.
 * @returns {HudSurfaceMask}
 */
function buildHudSurfaceMask(bounds) {
  const {boxX, boxY, boxW, boxH} = bounds;
  const pad = ROUNDED_BOX_BLUR_PAD_PX;
  const rx0 = Math.max(0, (boxX - pad) & ~1);
  const ry0 = Math.max(0, (boxY - pad) & ~1);
  const rx1 = Math.min(W, (boxX + boxW + pad + 1) & ~1);
  const ry1 = Math.min(H, (boxY + boxH + pad + 1) & ~1);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const hx = boxW / 2;
  const hy = boxH / 2;
  const rSafe = Math.min(HUD_CORNER_RADIUS_PX, hx, hy);
  const innerHalfW = hx - rSafe;
  const innerHalfH = hy - rSafe;
  const kinds = new Uint8Array(boxW * boxH);
  /** @type {number[]} */
  const edgePairs = [];

  for (let py = 0; py < boxH; py++) {
    const qy = Math.abs(py + HALF_PIXEL - hy) - innerHalfH;
    const qyPos = Math.max(qy, 0);
    const qyPosSq = qyPos * qyPos;
    const rowOff = py * boxW;
    const gy = boxY + py;
    for (let px = 0; px < boxW; px++) {
      const gx = boxX + px;
      const idx = rowOff + px;
      if (gx < rx0 || gx >= rx1 || gy < ry0 || gy >= ry1) {
        kinds[idx] = HUD_MASK_OUTSIDE;
        continue;
      }
      const qx = Math.abs(px + HALF_PIXEL - hx) - innerHalfW;
      const qxPos = Math.max(qx, 0);
      const sdf = Math.sqrt(qxPos * qxPos + qyPosSq) + Math.min(Math.max(qx, qy), 0) - rSafe;
      const cov = Math.min(1, Math.max(0, HALF_PIXEL - sdf));
      if (cov <= 0) {
        kinds[idx] = HUD_MASK_OUTSIDE;
        continue;
      }
      const innerCov = Math.min(1, Math.max(0, HALF_PIXEL - (sdf + HUD_RIM_WIDTH_PX)));
      const rimCov = cov - innerCov;
      if (cov === 1 && rimCov === 0) {
        kinds[idx] = HUD_MASK_INTERIOR;
      } else {
        kinds[idx] = HUD_MASK_EDGE;
        edgePairs.push(cov, rimCov);
      }
    }
  }

  return Object.freeze({
    boxX,
    boxY,
    boxW,
    boxH,
    rx0,
    ry0,
    rw,
    rh,
    kinds,
    edgeAlphas: new Float64Array(edgePairs),
  });
}

/**
 * Returns the cached pre-computed HUD surface coverage mask for bounds, building it on first use.
 *
 * @param {{ boxX: number, boxY: number, boxW: number, boxH: number }} bounds - HUD bounding box.
 * @returns {HudSurfaceMask}
 */
function getHudSurfaceMask(bounds) {
  let mask = hudSurfaceMaskByBounds.get(bounds);
  if (!mask) {
    mask = buildHudSurfaceMask(bounds);
    hudSurfaceMaskByBounds.set(bounds, mask);
  }
  return mask;
}

/**
 * Composites the normalized blurred backdrop, deep-slate matte scrim, and 1px white border onto canvas without
 * per-pixel HeapNumber boxing.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {HudSurfaceMask} mask - Pre-computed HUD coverage mask.
 * @param {{ buf: Uint8Array, lumaSize: number, chromaSize: number, cw: number }|null} blurred - Optional blur planes.
 */
function paintHudSurfaceScrim(canvas, mask, blurred) {
  const {boxX, boxY, boxW, boxH, rx0, ry0, rw, kinds, edgeAlphas} = mask;
  const halfW = W >> 1;
  const lumaBytes = W * H;
  const chromaBytes = halfW * (H >> 1);
  let edgeCursor = 0;

  for (let py = 0; py < boxH; py++) {
    const gy = boxY + py;
    const ly = gy - ry0;
    const yRowOff = gy * W;
    const cRowOff = lumaBytes + (gy >> 1) * halfW;
    const maskRowOff = py * boxW;
    const yEven = (gy & 1) === 0;
    for (let px = 0; px < boxW; px++) {
      const kind = kinds[maskRowOff + px];
      if (kind === HUD_MASK_OUTSIDE) {
        continue;
      }
      const gx = boxX + px;
      const yIdx = yRowOff + gx;
      const uIdx = cRowOff + (gx >> 1);
      const vIdx = uIdx + chromaBytes;
      const isEven = yEven && (gx & 1) === 0;

      if (kind === HUD_MASK_INTERIOR) {
        if (blurred) {
          const lx = gx - rx0;
          const rawY = blurred.buf[ly * rw + lx];
          const normY = Math.min(HUD_MAX_BLUR_LUMA, rawY * HUD_LUMA_SCALE + HUD_LUMA_LIFT);
          canvas[yIdx] = (normY + HALF_PIXEL) | 0;
          if (isEven) {
            const rOff = (ly >> 1) * blurred.cw + (lx >> 1);
            const bU = NEUTRAL_CHROMA + (blurred.buf[blurred.lumaSize + rOff] - NEUTRAL_CHROMA) * HUD_CHROMA_DAMP;
            const bV =
              NEUTRAL_CHROMA +
              (blurred.buf[blurred.lumaSize + blurred.chromaSize + rOff] - NEUTRAL_CHROMA) * HUD_CHROMA_DAMP;
            canvas[uIdx] = (bU + HALF_PIXEL) | 0;
            canvas[vIdx] = (bV + HALF_PIXEL) | 0;
          }
        }
        canvas[yIdx] = (canvas[yIdx] * HUD_SCRIM_INV_ALPHA + HUD_SCRIM_Y_TERM + HALF_PIXEL) | 0;
        if (isEven) {
          canvas[uIdx] = (canvas[uIdx] * HUD_SCRIM_INV_ALPHA + HUD_SCRIM_U_EVEN_TERM + HALF_PIXEL) | 0;
          canvas[vIdx] = (canvas[vIdx] * HUD_SCRIM_INV_ALPHA + HUD_SCRIM_V_EVEN_TERM + HALF_PIXEL) | 0;
        } else {
          canvas[uIdx] = (canvas[uIdx] * HUD_SCRIM_INV_ODD_ALPHA + HUD_SCRIM_U_ODD_TERM + HALF_PIXEL) | 0;
          canvas[vIdx] = (canvas[vIdx] * HUD_SCRIM_INV_ODD_ALPHA + HUD_SCRIM_V_ODD_TERM + HALF_PIXEL) | 0;
        }
        continue;
      }

      const cov = edgeAlphas[edgeCursor];
      const rimCov = edgeAlphas[edgeCursor + 1];
      edgeCursor += 2;
      if (blurred) {
        const lx = gx - rx0;
        const invCov = 1 - cov;
        const rawY = blurred.buf[ly * rw + lx];
        const normY = Math.min(HUD_MAX_BLUR_LUMA, rawY * HUD_LUMA_SCALE + HUD_LUMA_LIFT);
        canvas[yIdx] = (canvas[yIdx] * invCov + normY * cov + HALF_PIXEL) | 0;
        if (isEven) {
          const rOff = (ly >> 1) * blurred.cw + (lx >> 1);
          const bU = NEUTRAL_CHROMA + (blurred.buf[blurred.lumaSize + rOff] - NEUTRAL_CHROMA) * HUD_CHROMA_DAMP;
          const bV =
            NEUTRAL_CHROMA +
            (blurred.buf[blurred.lumaSize + blurred.chromaSize + rOff] - NEUTRAL_CHROMA) * HUD_CHROMA_DAMP;
          canvas[uIdx] = (canvas[uIdx] * invCov + bU * cov + HALF_PIXEL) | 0;
          canvas[vIdx] = (canvas[vIdx] * invCov + bV * cov + HALF_PIXEL) | 0;
        }
      }

      const sA = HUD_SCRIM_ALPHA * cov;
      const invSA = 1 - sA;
      const sChromaA = isEven ? sA : sA * CHROMA_ODD_WEIGHT;
      const invSChromaA = 1 - sChromaA;
      canvas[yIdx] = (canvas[yIdx] * invSA + HUD_SCRIM_Y * sA + HALF_PIXEL) | 0;
      canvas[uIdx] = (canvas[uIdx] * invSChromaA + HUD_SCRIM_U * sChromaA + HALF_PIXEL) | 0;
      canvas[vIdx] = (canvas[vIdx] * invSChromaA + HUD_SCRIM_V * sChromaA + HALF_PIXEL) | 0;

      if (rimCov > 0) {
        const rA = HUD_BORDER_ALPHA * rimCov;
        const invRA = 1 - rA;
        const rChromaA = isEven ? rA : rA * CHROMA_ODD_WEIGHT;
        const invRChromaA = 1 - rChromaA;
        canvas[yIdx] = (canvas[yIdx] * invRA + HUD_WHITE_Y * rA + HALF_PIXEL) | 0;
        canvas[uIdx] = (canvas[uIdx] * invRChromaA + HUD_WHITE_U * rChromaA + HALF_PIXEL) | 0;
        canvas[vIdx] = (canvas[vIdx] * invRChromaA + HUD_WHITE_V * rChromaA + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Renders the high-contrast diagnostic HUD surface (6px rounded deep-slate matte scrim,
 * normalized backdrop luma, 92% chroma desaturation, 1px crisp white border, alternating
 * subtle row bands, and left status divider).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer of length FRAME.
 * @param {{ boxX: number, boxY: number, boxW: number, boxH: number }} bounds - HUD bounding box.
 * @param {boolean} [blurBackdrop=true] - Whether to blur and normalize the underlying video region.
 */
function drawHudSurface(canvas, bounds, blurBackdrop = true) {
  const mask = getHudSurfaceMask(bounds);
  const {boxX, boxY, boxW, boxH, rx0, ry0, rw, rh} = mask;
  const blurred = blurBackdrop ? extractBlurredRegion(canvas, rx0, ry0, rw, rh) : null;
  paintHudSurfaceScrim(canvas, mask, blurred);

  fillYuvRect(
    canvas,
    boxX + HUD_BAND_OFFSET_X,
    boxY + HUD_BAND_ROW1_Y,
    boxW - HUD_BAND_RIGHT_INSET,
    HUD_BAND_HEIGHT,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    HUD_BAND_ALPHA
  );
  fillYuvRect(
    canvas,
    boxX + HUD_BAND_OFFSET_X,
    boxY + HUD_BAND_ROW3_Y,
    boxW - HUD_BAND_RIGHT_INSET,
    HUD_BAND_HEIGHT,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    HUD_BAND_ALPHA
  );
  fillYuvRect(
    canvas,
    boxX + HUD_DIVIDER_X,
    boxY + HUD_DIVIDER_PAD_Y,
    1,
    boxH - HUD_DIVIDER_PAD_Y * 2,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    MAX_CHANNEL_BYTE,
    HUD_DIVIDER_ALPHA
  );
}

/**
 * Prepares the base YUV420p sleeping screen canvas once per renderCameraCards() cycle so it can be
 * shared across the asleep, waking, and busy cards without repeating full-frame pixel loops.
 *
 * @param {{ theme: string, position: string, sleepScreen: string }} cardCfg - Resolved card config.
 * @param {Uint8Array|null} bgFrame - Last captured YUV420p video frame for this camera.
 * @returns {{ baseCanvas: Uint8Array, hasBackground: boolean }}
 */
function prepareBackgroundCanvas(cardCfg, bgFrame) {
  const baseCanvas = bgCanvasScratch;
  const hasBackground =
    cardCfg.sleepScreen === SLEEP_SCREENS.SNAPSHOT && Buffer.isBuffer(bgFrame) && bgFrame.length === FRAME;

  if (hasBackground) {
    bgFrame.copy(baseCanvas);
    return BG_CANVAS_SNAPSHOT;
  }
  baseCanvas.fill(NEUTRAL_CHROMA, W * H);
  baseCanvas.fill(cardCfg.sleepScreen === SLEEP_SCREENS.BLACK ? BLACK_BG_LUMA : SLATE_BG_LUMA, 0, W * H);
  return BG_CANVAS_SOLID;
}

/**
 * Fixed-width 5x9 monospace bitmap glyph table for zero-subprocess diagnostic HUD text rendering.
 *
 * @type {Readonly<Record<string, ReadonlyArray<number>>>}
 */
const MONO_FONT_5X9 = Object.freeze({
  0: [0x0e, 0x11, 0x11, 0x13, 0x15, 0x19, 0x11, 0x11, 0x0e],
  1: [0x04, 0x0c, 0x14, 0x04, 0x04, 0x04, 0x04, 0x04, 0x1f],
  2: [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x10, 0x11, 0x1f],
  3: [0x0e, 0x11, 0x01, 0x01, 0x06, 0x01, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x12, 0x1f, 0x02, 0x02, 0x02],
  5: [0x1f, 0x10, 0x10, 0x1e, 0x01, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x0e],
  7: [0x1f, 0x11, 0x01, 0x02, 0x04, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  9: [0x0e, 0x11, 0x11, 0x11, 0x0f, 0x01, 0x01, 0x02, 0x0c],
  A: [0x04, 0x0a, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x10, 0x17, 0x11, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x18, 0x14, 0x12, 0x11, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x19, 0x15, 0x15, 0x13, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x15, 0x13, 0x0e, 0x01],
  R: [0x1e, 0x11, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11, 0x11],
  S: [0x0e, 0x11, 0x10, 0x08, 0x06, 0x01, 0x01, 0x11, 0x0e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x0a, 0x04, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x04, 0x08, 0x10, 0x10, 0x1f],
  ':': [0x00, 0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00, 0x00],
  '/': [0x01, 0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10, 0x10],
  '-': [0x00, 0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x00],
  '+': [0x00, 0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00, 0x00],
  '>': [0x00, 0x10, 0x08, 0x04, 0x02, 0x04, 0x08, 0x10, 0x00],
  _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  '%': [0x19, 0x19, 0x02, 0x04, 0x04, 0x08, 0x13, 0x13, 0x00],
  '*': [0x00, 0x04, 0x15, 0x0e, 0x1f, 0x0e, 0x15, 0x04, 0x00],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x0a, 0x0a, 0x1f, 0x0a, 0x0a],
});

/**
 * Builds a 128-entry ASCII lookup table mapping uppercase and lowercase codes to 5x9 glyphs.
 *
 * @returns {ReadonlyArray<ReadonlyArray<number>|null>}
 */
function buildMonoGlyphByCode() {
  /** @type {Array<ReadonlyArray<number>|null>} */
  const table = new Array(ASCII_TABLE_LEN).fill(null);
  for (const [ch, rows] of Object.entries(MONO_FONT_5X9)) {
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

const HALO_SAMPLE_COUNT = 5;
const HALO_DX = new Int8Array([-1, 1, 0, 0, 1]);
const HALO_DY = new Int8Array([0, 0, -1, 1, 1]);
const HUD_HALO_Y =
  (LUMA_COEFF_R * HUD_HALO_R + LUMA_COEFF_G * HUD_HALO_G + LUMA_COEFF_B * HUD_HALO_B + LUMA_OFFSET + HALF_PIXEL) | 0;
const HUD_HALO_U =
  (CHROMA_U_R * HUD_HALO_R + CHROMA_U_G * HUD_HALO_G + CHROMA_U_B * HUD_HALO_B + CHROMA_OFFSET + HALF_PIXEL) | 0;
const HUD_HALO_V =
  (CHROMA_V_R * HUD_HALO_R + CHROMA_V_G * HUD_HALO_G + CHROMA_V_B * HUD_HALO_B + CHROMA_OFFSET + HALF_PIXEL) | 0;

/**
 * @typedef {Readonly<{
 *   fgY: number,
 *   fgU: number,
 *   fgV: number,
 *   haloAlphas: Float64Array
 * }>} HudTextStyle
 */

/**
 * Pre-computes YUV foreground channels and unboxed 5-sample halo alphas for a HUD text style.
 *
 * @param {readonly number[]} rgb - Foreground [r, g, b].
 * @param {number} haloAlpha - Base halo alpha (0..1).
 * @returns {HudTextStyle}
 */
function makeHudTextStyle(rgb, haloAlpha) {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  return Object.freeze({
    fgY: (LUMA_COEFF_R * r + LUMA_COEFF_G * g + LUMA_COEFF_B * b + LUMA_OFFSET + HALF_PIXEL) | 0,
    fgU: (CHROMA_U_R * r + CHROMA_U_G * g + CHROMA_U_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0,
    fgV: (CHROMA_V_R * r + CHROMA_V_G * g + CHROMA_V_B * b + CHROMA_OFFSET + HALF_PIXEL) | 0,
    haloAlphas: new Float64Array([
      haloAlpha * HUD_HALO_SIDE_WEIGHT,
      haloAlpha * HUD_HALO_TRAIL_WEIGHT,
      haloAlpha * HUD_HALO_SIDE_WEIGHT,
      haloAlpha * HUD_HALO_TRAIL_WEIGHT,
      haloAlpha,
    ]),
  });
}

const MONO_GLYPH_BY_CODE = buildMonoGlyphByCode();
const HUD_PLAIN_STYLE = makeHudTextStyle(HUD_VAL_RGB, HUD_PLAIN_HALO_ALPHA);
const HUD_PIPE_STYLE = makeHudTextStyle(HUD_PIPE_RGB, HUD_PIPE_HALO_ALPHA);
const HUD_KEY_STYLE = makeHudTextStyle(HUD_KEY_RGB, HUD_KEY_HALO_ALPHA);
const HUD_VAL_STYLE = makeHudTextStyle(HUD_VAL_RGB, HUD_VAL_HALO_ALPHA);
/** @type {{ x: number, y: number, glyph: ReadonlyArray<number>|null }} */
const monoGlyphScratch = {x: 0, y: 0, glyph: null};

/**
 * Blends the 5-sample dark luma/chroma halo around every lit stroke pixel of a 5x9 glyph without HeapNumber boxing.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, y: number, glyph: ReadonlyArray<number>|null }} cell - Character position and resolved glyph.
 * @param {Float64Array} haloAlphas - Pre-computed 5-sample halo alpha weights.
 */
function drawGlyphHaloPass(canvas, cell, haloAlphas) {
  const glyph = /** @type {ReadonlyArray<number>} */ (cell.glyph);
  const halfW = W >> 1;
  const lumaBytes = W * H;
  const chromaBytes = halfW * (H >> 1);
  for (let row = 0; row < MONO_GLYPH_H; row++) {
    const bits = glyph[row];
    if (!bits) {
      continue;
    }
    const gy = cell.y + row;
    for (let col = 0; col < MONO_GLYPH_W; col++) {
      if ((bits & (1 << (MONO_GLYPH_W - 1 - col))) === 0) {
        continue;
      }
      const gx = cell.x + col;
      for (let k = 0; k < HALO_SAMPLE_COUNT; k++) {
        const hx = gx + HALO_DX[k];
        const hy = gy + HALO_DY[k];
        if (hx < 0 || hx >= W || hy < 0 || hy >= H) {
          continue;
        }
        const a = haloAlphas[k];
        const invA = 1 - a;
        const yIdx = hy * W + hx;
        canvas[yIdx] = (canvas[yIdx] * invA + HUD_HALO_Y * a + HALF_PIXEL) | 0;

        const chromaA = (hx & 1) === 0 && (hy & 1) === 0 ? a : a * CHROMA_ODD_WEIGHT;
        const invChromaA = 1 - chromaA;
        const uIdx = lumaBytes + (hy >> 1) * halfW + (hx >> 1);
        const vIdx = uIdx + chromaBytes;
        canvas[uIdx] = (canvas[uIdx] * invChromaA + HUD_HALO_U * chromaA + HALF_PIXEL) | 0;
        canvas[vIdx] = (canvas[vIdx] * invChromaA + HUD_HALO_V * chromaA + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Paints the opaque foreground stroke pixels of a 5x9 glyph directly in YUV420p without function-call overhead.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, y: number, glyph: ReadonlyArray<number>|null }} cell - Character position and resolved glyph.
 * @param {HudTextStyle} style - Pre-computed foreground YUV channels.
 */
function drawGlyphFgPass(canvas, cell, style) {
  const glyph = /** @type {ReadonlyArray<number>} */ (cell.glyph);
  const {fgY, fgU, fgV} = style;
  const fgUOddTerm = fgU * CHROMA_ODD_WEIGHT;
  const fgVOddTerm = fgV * CHROMA_ODD_WEIGHT;
  const halfW = W >> 1;
  const lumaBytes = W * H;
  const chromaBytes = halfW * (H >> 1);
  for (let row = 0; row < MONO_GLYPH_H; row++) {
    const bits = glyph[row];
    if (!bits) {
      continue;
    }
    const gy = cell.y + row;
    if (gy < 0 || gy >= H) {
      continue;
    }
    const yRowOff = gy * W;
    const cRowOff = lumaBytes + (gy >> 1) * halfW;
    const yEven = (gy & 1) === 0;
    for (let col = 0; col < MONO_GLYPH_W; col++) {
      if ((bits & (1 << (MONO_GLYPH_W - 1 - col))) === 0) {
        continue;
      }
      const gx = cell.x + col;
      if (gx < 0 || gx >= W) {
        continue;
      }
      canvas[yRowOff + gx] = fgY;
      const uIdx = cRowOff + (gx >> 1);
      const vIdx = uIdx + chromaBytes;
      if (yEven && (gx & 1) === 0) {
        canvas[uIdx] = fgU;
        canvas[vIdx] = fgV;
      } else {
        canvas[uIdx] = (canvas[uIdx] * CHROMA_ODD_WEIGHT + fgUOddTerm + HALF_PIXEL) | 0;
        canvas[vIdx] = (canvas[vIdx] * CHROMA_ODD_WEIGHT + fgVOddTerm + HALF_PIXEL) | 0;
      }
    }
  }
}

/**
 * Draws a single 5x9 monospace glyph with a 5-sample dark luma halo so H.264 4:2:0 subsampling
 * never washes out 1px strokes over bright live video.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, y: number, glyph: ReadonlyArray<number>|null }} cell - Character position and resolved glyph.
 * @param {HudTextStyle} style - Pre-computed foreground YUV and halo alphas.
 */
function drawHaloMonoChar(canvas, cell, style) {
  if (!cell.glyph || cell.x + MONO_GLYPH_W >= W) {
    return;
  }
  drawGlyphHaloPass(canvas, cell, style.haloAlphas);
  drawGlyphFgPass(canvas, cell, style);
}

/**
 * Resolves the 5x9 bitmap glyph for character `i` of `text`.
 *
 * @param {string} text - Source string.
 * @param {number} index - Character index.
 * @param {number} code - UTF-16 code unit at `index`.
 * @returns {ReadonlyArray<number>|null}
 */
function resolveMonoGlyph(text, index, code) {
  if (code < ASCII_TABLE_LEN) {
    return MONO_GLYPH_BY_CODE[code];
  }
  return MONO_FONT_5X9[text[index].toUpperCase()] || null;
}

/**
 * Renders fixed-width 5x9 monospace text onto a YUV420p canvas using neutral-luma
 * hierarchy (muted '|' pipes, silver 'KEY:' labels, crisp white values) or uniform white.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, y: number, syntaxHighlight?: boolean }} pos - Top-left cell coordinates.
 * @param {string|{ text: string, syntaxHighlight?: boolean }} textOrOpts - Text string or options bag.
 */
function drawMonospaceText(canvas, pos, textOrOpts) {
  const isStr = typeof textOrOpts === 'string';
  const text = isStr ? textOrOpts : textOrOpts.text;
  const syntaxHighlight = isStr ? Boolean(pos.syntaxHighlight) : Boolean(textOrOpts.syntaxHighlight);
  const len = text.length;
  monoGlyphScratch.y = pos.y;
  if (!syntaxHighlight) {
    for (let i = 0; i < len; i++) {
      const code = text.charCodeAt(i);
      if (code !== SPACE_CHAR_CODE) {
        monoGlyphScratch.x = pos.x + i * MONO_CHAR_ADVANCE_PX;
        monoGlyphScratch.glyph = resolveMonoGlyph(text, i, code);
        drawHaloMonoChar(canvas, monoGlyphScratch, HUD_PLAIN_STYLE);
      }
    }
    return;
  }

  let inKey = true;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === SPACE_CHAR_CODE) {
      const nextSpace = text.indexOf(' ', i + 1);
      const nextColon = text.indexOf(':', i + 1);
      inKey = nextColon !== -1 && (nextSpace === -1 || nextColon < nextSpace);
      continue;
    }
    monoGlyphScratch.x = pos.x + i * MONO_CHAR_ADVANCE_PX;
    monoGlyphScratch.glyph = resolveMonoGlyph(text, i, code);
    if (code === PIPE_CHAR_CODE) {
      drawHaloMonoChar(canvas, monoGlyphScratch, HUD_PIPE_STYLE);
      inKey = true;
      continue;
    }
    if (inKey) {
      drawHaloMonoChar(canvas, monoGlyphScratch, HUD_KEY_STYLE);
      if (code === COLON_CHAR_CODE) {
        inKey = false;
      }
    } else {
      drawHaloMonoChar(canvas, monoGlyphScratch, HUD_VAL_STYLE);
    }
  }
}

module.exports = {
  blendYuvPixel,
  fillYuvRect,
  extractBlurredRegion,
  drawCrystalSurface,
  drawHudSurface,
  prepareBackgroundCanvas,
  drawMonospaceText,
};
