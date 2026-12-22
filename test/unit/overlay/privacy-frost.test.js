// Verify: Zero-allocation YUV420p frosted-glass Smoked Obsidian cover pipeline and per-camera temporal damping.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the 8x-downsampled Smoked Obsidian frosted-glass YUV420p cover pipeline, polygon scanline frost
 * upsampling, and `FrostTemporalCache` damping (src/overlay/privacy-frost.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {W, H, FRAME} = require('../../../src/infra/config');
const {FrostTemporalCache, paintFrostPolygonCover, paintFrostCover} = require('../../../src/overlay/privacy-frost');

const HALF_W = W >> 1;
const Y_SIZE = W * H;
const UV_SIZE = HALF_W * (H >> 1);

/**
 * Creates a clean YUV420p frame with high-frequency checkerboard pattern inside a bright top half and darker bottom
 * half so blur and frost effects can be measured quantitatively.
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

describe('Zero-Allocation Frosted Privacy Cover Pipeline (src/overlay/privacy-frost.js)', () => {
  it('paints 4x-downsampled frosted covers with Smoked Obsidian tint and temporal damping', () => {
    // Verify: paintFrostCover smooths high-frequency detail via downsample + separable blur + Smoked
    // Obsidian tint, keeps outside pixels untouched, and damps sudden scene cuts smoothly via FrostTemporalCache.
    const brightChecker = createCheckerYuvFrame(220, 60, 100, 170);
    const darkUniform = createCheckerYuvFrame(24, 24, 128, 128);
    /** @type {readonly [number, number, number, number]} */
    const box = Object.freeze([0.25, 0.25, 0.25, 0.25]); // 320..640, 180..360

    const beforeStats = measureLumaRegion(brightChecker, 340, 200, 620, 340);
    assert.ok(beforeStats.std > 60, 'Precondition: source checker must have high spatial variance');

    // Undamped single-frame frost (sleeping snapshot mode: cache = null)
    const undampedCanvas = Buffer.from(brightChecker);
    paintFrostCover(undampedCanvas, box, null);
    const frostedStats = measureLumaRegion(undampedCanvas, 340, 200, 620, 340);
    assert.ok(frostedStats.std < 8, 'Frosted cover must eliminate high-frequency interior detail');
    assert.ok(
      frostedStats.mean < beforeStats.mean - 30,
      'Smoked Obsidian tint must smoke bright scene down noticeably'
    );
    assert.equal(undampedCanvas[50 * W + 50], brightChecker[50 * W + 50], 'Outside pixels must stay untouched');

    // Temporal damping across a sudden bright -> dark scene cut
    const cache = new FrostTemporalCache();
    const slot = cache.acquire('living_tv');
    const frame1 = Buffer.from(brightChecker);
    paintFrostCover(frame1, box, slot);
    const mean1 = measureLumaRegion(frame1, 340, 200, 620, 340).mean;

    // Immediate undamped dark target for comparison
    const undampedDark = Buffer.from(darkUniform);
    paintFrostCover(undampedDark, box, null);
    const targetDarkMean = measureLumaRegion(undampedDark, 340, 200, 620, 340).mean;
    assert.ok(mean1 - targetDarkMean > 25, 'Precondition: bright and dark frosted targets must differ clearly');

    // Frame 2: damped output should stay close to Frame 1 (moving gently toward targetDarkMean)
    const frame2 = Buffer.from(darkUniform);
    paintFrostCover(frame2, box, slot);
    const mean2 = measureLumaRegion(frame2, 340, 200, 620, 340).mean;
    assert.ok(mean2 < mean1 && mean2 > targetDarkMean + (mean1 - targetDarkMean) * 0.75);

    // After 25 frames of steady dark, damped output should converge strongly toward targetDarkMean
    let meanAfter = mean2;
    for (let i = 0; i < 25; i++) {
      const f = Buffer.from(darkUniform);
      paintFrostCover(f, box, slot);
      meanAfter = measureLumaRegion(f, 340, 200, 620, 340).mean;
    }
    assert.ok(meanAfter < mean2 - 15, 'Temporal damping must converge smoothly toward new scene over time');

    // If the box moves, temporal slot snaps cleanly to the new geometry without blending stale coordinates
    /** @type {readonly [number, number, number, number]} */
    const movedBox = Object.freeze([0.5, 0.25, 0.25, 0.25]);
    const movedFrame = Buffer.from(brightChecker);
    paintFrostCover(movedFrame, movedBox, slot);
    const movedMean = measureLumaRegion(movedFrame, 660, 200, 940, 340).mean;
    assert.ok(Math.abs(movedMean - mean1) < 3, 'Moving box must reset temporal accumulator to avoid stale bleed');
  });

  it('paints polygon-clipped frost covers strictly inside concave spans and resets slots on clear()', () => {
    // Verify: paintFrostPolygonCover blurs and tints pixels inside concave polygon arms while leaving notch pixels
    // untouched, and FrostTemporalCache.clear() drops cached slots so subsequent acquire() starts fresh.
    /** @type {ReadonlyArray<readonly [number, number]>} */
    const lPoly = Object.freeze([
      /** @type {const} */ ([0.1, 0.1]),
      /** @type {const} */ ([0.25, 0.1]),
      /** @type {const} */ ([0.25, 0.35]),
      /** @type {const} */ ([0.5, 0.35]),
      /** @type {const} */ ([0.5, 0.5]),
      /** @type {const} */ ([0.1, 0.5]),
    ]);
    const src = createCheckerYuvFrame(200, 60, 100, 160);
    const frostBuf = Buffer.from(src);
    const cache = new FrostTemporalCache();
    const firstSlot = cache.acquire('l_frost');

    paintFrostPolygonCover(frostBuf, lPoly, firstSlot);

    const armStats = measureLumaRegion(frostBuf, 150, 100, 290, 220);
    assert.ok(armStats.std < 12 && armStats.mean < 105, 'Frost must smooth and darken inside polygon');
    assert.equal(
      countDiffLumaPixels(frostBuf, src, 360, 90, 600, 220),
      0,
      'Concave notch inside bbox must stay untouched on frost polygon cover'
    );
    const notchChromaIdx = (150 >> 1) * HALF_W + (480 >> 1);
    assert.equal(frostBuf[Y_SIZE + notchChromaIdx], src[Y_SIZE + notchChromaIdx], 'Notch U chroma untouched on frost');

    cache.clear();
    const freshSlot = cache.acquire('l_frost');
    assert.notEqual(freshSlot, firstSlot);
    assert.equal(freshSlot.initialized, false);
  });
});
