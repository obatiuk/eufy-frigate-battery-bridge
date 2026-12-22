// Verify: Zero-allocation YUV420p privacy cover painters (black, pixelate, frost, and polygon scanlines).
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for zero-allocation YUV420p privacy cover painters (`none`, `black`, `frost` with 8x downsample and
 * temporal damping, `pixelate` 16x16 blocks, and concave polygon scanline clipping) (src/overlay/privacy-painter.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {W, H, FRAME} = require('../../../src/infra/config');
const {FrostTemporalCache} = require('../../../src/overlay/privacy-frost');
const {paintBlackCover, paintPixelateCover, paintPrivacyCovers} = require('../../../src/overlay/privacy-painter');

const HALF_W = W >> 1;
const Y_SIZE = W * H;
const UV_SIZE = HALF_W * (H >> 1);

/**
 * Creates a clean YUV420p frame with high-frequency checkerboard pattern inside a bright top half and darker bottom
 * half so blur, pixelate, and frost effects can be measured quantitatively.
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
 * Computes standard deviation of luma samples inside a pixel rectangle `[x0, x1) x [y0, y1)`.
 *
 * @param {Uint8Array} buf - YUV420p buffer.
 * @param {number} x0 - Left X.
 * @param {number} y0 - Top Y.
 * @param {number} x1 - Right X (exclusive).
 * @param {number} y1 - Bottom Y (exclusive).
 * @returns {{ mean: number, std: number }}
 */
function measureLumaRegion(buf, x0, y0, x1, y1) {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * W;
    for (let x = x0; x < x1; x++) {
      const v = buf[row + x];
      sum += v;
      sumSq += v * v;
      n += 1;
    }
  }
  const mean = sum / n;
  return {mean, std: Math.sqrt(Math.max(0, sumSq / n - mean * mean))};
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

describe('Zero-Allocation Privacy Cover Painters (src/overlay/privacy-painter.js)', () => {
  it('paints BT.709 tv-range black covers without touching outside pixels', () => {
    // Verify: paintBlackCover fills the even-aligned normalized box with Y=16, U=128, V=128 and leaves all
    // outside luma and chroma pixels completely unmodified.
    const src = createCheckerYuvFrame(190, 70, 96, 168);
    const canvas = Buffer.from(src);
    /** @type {readonly [number, number, number, number]} */
    const box = Object.freeze([0.25, 0.25, 0.25, 0.25]); // x: 320..640, y: 180..360

    paintBlackCover(canvas, box);

    for (let y = 180; y < 360; y += 17) {
      for (let x = 320; x < 640; x += 23) {
        assert.equal(canvas[y * W + x], 16, 'Black cover luma must be BT.709 tv black (16)');
        const cIdx = (y >> 1) * HALF_W + (x >> 1);
        assert.equal(canvas[Y_SIZE + cIdx], 128, 'Black cover U chroma must be neutral (128)');
        assert.equal(canvas[Y_SIZE + UV_SIZE + cIdx], 128, 'Black cover V chroma must be neutral (128)');
      }
    }
    assert.equal(canvas[100 * W + 100], src[100 * W + 100], 'Pixels outside box must stay untouched');
    assert.equal(canvas[178 * W + 320], src[178 * W + 320], 'Row above box must stay untouched');
    assert.equal(canvas[362 * W + 638], src[362 * W + 638], 'Row below box must stay untouched');
  });

  it('paints 16x16 block-averaged pixelate covers preserving ambient luma while flattening blocks', () => {
    // Verify: paintPixelateCover averages 16x16 luma and 8x8 chroma blocks uniformly, preserves ambient brightness
    // between bright and dark halves, and leaves pixels outside the box untouched.
    const src = createCheckerYuvFrame(200, 60, 110, 150);
    // Make left half bright (200/160) and right half dark (60/40) inside the target box
    for (let y = 160; y < 320; y++) {
      const row = y * W;
      for (let x = 320; x < 480; x++) {
        src[row + x] = ((x ^ y) & 1) === 0 ? 210 : 170;
      }
      for (let x = 480; x < 640; x++) {
        src[row + x] = ((x ^ y) & 1) === 0 ? 70 : 30;
      }
    }
    const canvas = Buffer.from(src);
    /** @type {readonly [number, number, number, number]} */
    const box = Object.freeze([320 / W, 160 / H, 320 / W, 160 / H]);

    paintPixelateCover(canvas, box);

    // Every pixel within a single 16x16 block must be identical
    const blockVal = canvas[160 * W + 320];
    for (let dy = 0; dy < 16; dy++) {
      for (let dx = 0; dx < 16; dx++) {
        assert.equal(canvas[(160 + dy) * W + (320 + dx)], blockVal, '16x16 block pixels must be uniform');
      }
    }
    const leftBlockVal = canvas[200 * W + 360];
    const rightBlockVal = canvas[200 * W + 520];
    assert.ok(leftBlockVal >= 180 && leftBlockVal <= 200, 'Bright half block average must stay near 190');
    assert.ok(rightBlockVal >= 40 && rightBlockVal <= 60, 'Dark half block average must stay near 50');
    assert.equal(canvas[100 * W + 100], src[100 * W + 100], 'Outside pixels must stay untouched');
  });

  it('dispatches mixed cover modes (none/black/frost/pixelate) in paintPrivacyCovers', () => {
    // Verify: paintPrivacyCovers skips cover="none" and paints black, frost, and pixelate boxes cleanly in one pass.
    const src = createCheckerYuvFrame(190, 70, 100, 160);
    const canvas = Buffer.from(src);
    const cache = new FrostTemporalCache();
    const masks = Object.freeze([
      Object.freeze({
        id: 'm_none',
        frigateKey: 'eufy_bridge_mask_m_none',
        cover: /** @type {const} */ ('none'),
        coverBox: /** @type {const} */ ([0.05, 0.05, 0.15, 0.15]),
      }),
      Object.freeze({
        id: 'm_black',
        frigateKey: 'eufy_bridge_mask_m_black',
        cover: /** @type {const} */ ('black'),
        coverBox: /** @type {const} */ ([0.25, 0.05, 0.15, 0.15]),
      }),
      Object.freeze({
        id: 'm_pixel',
        frigateKey: 'eufy_bridge_mask_m_pixel',
        cover: /** @type {const} */ ('pixelate'),
        coverBox: /** @type {const} */ ([0.5, 0.05, 0.15, 0.15]),
      }),
      Object.freeze({
        id: 'm_frost',
        frigateKey: 'eufy_bridge_mask_m_frost',
        cover: /** @type {const} */ ('frost'),
        coverBox: /** @type {const} */ ([0.75, 0.05, 0.15, 0.15]),
      }),
    ]);

    paintPrivacyCovers(canvas, masks, cache);

    // none region untouched
    assert.equal(countDiffLumaPixels(canvas, src, 64, 36, 256, 144), 0, 'cover="none" must modify zero pixels');
    // black region = 16
    assert.equal(canvas[60 * W + 360], 16, 'cover="black" must paint TV black luma');
    // pixelate region flattened inside 16x16 block
    const pixVal = canvas[64 * W + 656];
    assert.equal(canvas[65 * W + 657], pixVal, 'cover="pixelate" must flatten 16x16 blocks');
    // frost region smoothed & darkened
    const frostStats = measureLumaRegion(canvas, 980, 48, 1130, 130);
    assert.ok(frostStats.std < 10 && frostStats.mean < 100, 'cover="frost" must blur and tint');
  });

  it('paints black, pixelate, and frost covers inside concave polygons without touching outside pixels', () => {
    // Verify: scanline span painting covers pixels inside concave L-shapes while leaving bbox pixels
    // outside the polygon completely untouched (luma & chroma).
    /** @type {ReadonlyArray<readonly [number, number]>} */
    const lPoly = Object.freeze([
      /** @type {const} */ ([0.1, 0.1]),
      /** @type {const} */ ([0.25, 0.1]),
      /** @type {const} */ ([0.25, 0.35]),
      /** @type {const} */ ([0.5, 0.35]),
      /** @type {const} */ ([0.5, 0.5]),
      /** @type {const} */ ([0.1, 0.5]),
    ]);
    /** @type {readonly [number, number, number, number]} */
    const lBox = Object.freeze([0.1, 0.1, 0.4, 0.4]);
    const src = createCheckerYuvFrame(200, 60, 100, 160);

    // 1. Black cover on concave L-shape
    const blackBuf = Buffer.from(src);
    paintPrivacyCovers(blackBuf, [
      Object.freeze({
        id: 'l_black',
        frigateKey: 'eufy_bridge_mask_l_black',
        cover: /** @type {const} */ ('black'),
        coverBox: lBox,
        coverPolygon: lPoly,
      }),
    ]);
    assert.equal(blackBuf[150 * W + 200], 16, 'Left arm interior must be black');
    assert.equal(blackBuf[310 * W + 500], 16, 'Bottom arm interior must be black');
    assert.equal(
      countDiffLumaPixels(blackBuf, src, 360, 90, 600, 220),
      0,
      'Concave notch inside bbox must stay untouched on black polygon cover'
    );
    const notchChromaIdx = (150 >> 1) * (W >> 1) + (480 >> 1);
    assert.equal(blackBuf[Y_SIZE + notchChromaIdx], src[Y_SIZE + notchChromaIdx], 'Notch U chroma untouched');

    // 2. Frost cover on concave L-shape
    const frostBuf = Buffer.from(src);
    const frostCache = new FrostTemporalCache();
    paintPrivacyCovers(
      frostBuf,
      [
        Object.freeze({
          id: 'l_frost',
          frigateKey: 'eufy_bridge_mask_l_frost',
          cover: /** @type {const} */ ('frost'),
          coverBox: lBox,
          coverPolygon: lPoly,
        }),
      ],
      frostCache
    );
    const armStats = measureLumaRegion(frostBuf, 150, 100, 290, 220);
    assert.ok(armStats.std < 12 && armStats.mean < 105, 'Frost must smooth and darken inside polygon');
    assert.equal(
      countDiffLumaPixels(frostBuf, src, 360, 90, 600, 220),
      0,
      'Concave notch inside bbox must stay untouched on frost polygon cover'
    );
    assert.equal(frostBuf[Y_SIZE + notchChromaIdx], src[Y_SIZE + notchChromaIdx], 'Notch U chroma untouched on frost');

    // 3. Pixelate cover on concave L-shape
    const pixBuf = Buffer.from(src);
    paintPrivacyCovers(pixBuf, [
      Object.freeze({
        id: 'l_pix',
        frigateKey: 'eufy_bridge_mask_l_pix',
        cover: /** @type {const} */ ('pixelate'),
        coverBox: lBox,
        coverPolygon: lPoly,
      }),
    ]);
    assert.equal(pixBuf[144 * W + 192], pixBuf[145 * W + 193], 'Pixelate must flatten inside polygon arm');
    assert.equal(
      countDiffLumaPixels(pixBuf, src, 360, 90, 600, 220),
      0,
      'Concave notch inside bbox must stay untouched on pixelate polygon cover'
    );
  });
});
