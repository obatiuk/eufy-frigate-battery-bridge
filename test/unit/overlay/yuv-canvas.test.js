// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for YUV420p pixel blending, rectangle fills, separable box blur, Smoked Obsidian crystal and HUD
 * surfaces, background canvas preparation, and haloed 5x9 monospace text (src/overlay/yuv-canvas.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  FRAME,
  W,
  H,
  COLOR_WHITE,
  COLOR_RED,
  COLOR_GREY,
  COLOR_GREEN,
  COLOR_BLUE,
  COLOR_YELLOW,
  COLOR_PURPLE,
} = require('../../../src/config');
const {Camera} = require('../../../src/domain/camera');
const {
  blendYuvPixel,
  fillYuvRect,
  extractBlurredRegion,
  drawCrystalSurface,
  drawHudSurface,
  prepareBackgroundCanvas,
  drawMonospaceText,
} = require('../../../src/overlay/yuv-canvas');

describe('YUV420p Canvas, Blur & Crystal/HUD Surfaces (src/overlay/yuv-canvas.js)', () => {
  it(
    'respects sleep_screen ("snapshot", "slate", "black") for startup snapshot probing and YUV ' + 'canvas rendering',
    () => {
      // Verify: respects sleep_screen ("snapshot", "slate", "black") for startup snapshot probing and YUV canvas
      // rendering.
      const snapCamNoCache = new Camera(
        {serial: 'T8161T0000000000', sleep_screen: 'snapshot'},
        {frame: null, lastSeen: ''}
      );
      const snapCamWithCache = new Camera(
        {serial: 'T8161T0000000000', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x50), lastSeen: '12:00'}
      );
      const blackCam = new Camera({serial: 'T8161T1111111111', sleep_screen: 'black'}, {frame: null, lastSeen: ''});
      const slateCam = new Camera({serial: 'T8161T2222222222', sleep_screen: 'slate'}, {frame: null, lastSeen: ''});

      assert.equal(snapCamNoCache.requiresStartupSnapshot(), true);
      assert.equal(snapCamWithCache.requiresStartupSnapshot(), false);
      assert.equal(blackCam.requiresStartupSnapshot(), false);
      assert.equal(slateCam.requiresStartupSnapshot(), false);

      const blackBg = prepareBackgroundCanvas(
        blackCam.getCard().getConfig(),
        snapCamWithCache.getFrames().getLastFrame()
      );
      assert.equal(blackBg.hasBackground, false);
      assert.equal(blackBg.baseCanvas[0], 0x10);

      const slateBg = prepareBackgroundCanvas(
        slateCam.getCard().getConfig(),
        snapCamWithCache.getFrames().getLastFrame()
      );
      assert.equal(slateBg.hasBackground, false);
      assert.equal(slateBg.baseCanvas[0], 0x22);

      const snapBg = prepareBackgroundCanvas(
        snapCamWithCache.getCard().getConfig(),
        snapCamWithCache.getFrames().getLastFrame()
      );
      assert.equal(snapBg.hasBackground, true);
      assert.equal(snapBg.baseCanvas[0], 0x50);
    }
  );

  it('reuses blurred-region and background descriptors and caches HUD surface masks in yuv-canvas', () => {
    // Verify: extractBlurredRegion and prepareBackgroundCanvas reuse scratch/frozen descriptors, and
    // drawCrystalSurface / drawHudSurface produce deterministic byte-identical surfaces.
    const rawFrame = Buffer.alloc(FRAME, 0x48);
    rawFrame.fill(0x80, 1280 * 720);

    const blurA = extractBlurredRegion(rawFrame, 24, 24, 140, 44);
    const blurB = extractBlurredRegion(rawFrame, 24, 24, 140, 44);
    assert.equal(blurA, blurB, 'extractBlurredRegion must reuse its module-level scratch descriptor');

    const bgSnapA = prepareBackgroundCanvas(
      {theme: 'glance', position: 'bottom-left', sleepScreen: 'snapshot'},
      rawFrame
    );
    const bgSnapB = prepareBackgroundCanvas(
      {theme: 'glance', position: 'bottom-left', sleepScreen: 'snapshot'},
      rawFrame
    );
    assert.equal(Object.isFrozen(bgSnapA), true);
    assert.equal(bgSnapA, bgSnapB, 'prepareBackgroundCanvas must return pre-frozen shared result descriptors');

    const crystalDefaultBuf = Buffer.from(rawFrame);
    const crystalEmptyOptsBuf = Buffer.from(rawFrame);
    drawCrystalSurface(crystalDefaultBuf, {boxX: 24, boxY: 24, boxW: 140, boxH: 44});
    drawCrystalSurface(crystalEmptyOptsBuf, {boxX: 24, boxY: 24, boxW: 140, boxH: 44}, {});
    assert.equal(crystalDefaultBuf.equals(crystalEmptyOptsBuf), true);

    const hudSurfaceBounds = Object.freeze({boxX: 24, boxY: 620, boxW: 832, boxH: 76});
    const hudSurfaceFirstBuf = Buffer.from(rawFrame);
    const hudSurfaceCachedMaskBuf = Buffer.from(rawFrame);
    drawHudSurface(hudSurfaceFirstBuf, hudSurfaceBounds, true);
    drawHudSurface(hudSurfaceCachedMaskBuf, hudSurfaceBounds, true);
    assert.equal(hudSurfaceFirstBuf.equals(hudSurfaceCachedMaskBuf), true);
  });

  it('blends pixels, fills clipped rectangles, and renders plain and syntax-highlighted monospace text', () => {
    // Verify: blendYuvPixel, fillYuvRect, unblurred surface options, and drawMonospaceText mutate YUV planes
    // in bounds and ignore out-of-bounds or zero-alpha calls.
    const canvas = Buffer.alloc(FRAME, 0x20);
    canvas.fill(0x80, W * H);
    const untouched = Buffer.from(canvas);

    blendYuvPixel(canvas, -1, 0, 255, 0, 0, 1);
    blendYuvPixel(canvas, 0, H, 255, 0, 0, 1);
    blendYuvPixel(canvas, 10, 10, 255, 0, 0, 0);
    fillYuvRect(canvas, 10, 10, 0, 12, 255, 255, 255, 1);
    fillYuvRect(canvas, 10, 10, 12, 12, 255, 255, 255, 0);
    assert.equal(canvas.equals(untouched), true);

    blendYuvPixel(canvas, 12, 14, 255, 255, 255, 1);
    assert.ok(canvas[14 * W + 12] > 0xc0);
    fillYuvRect(canvas, -4, -4, 16, 16, 239, 68, 68, 0.85);
    assert.notEqual(canvas[0], untouched[0]);

    drawCrystalSurface(
      canvas,
      {boxX: 32, boxY: 32, boxW: 44, boxH: 44},
      {blurBackdrop: false, jewelRgb: [239, 68, 68], jewelAlpha: 0.6, whiteFrostAlpha: 0}
    );
    drawHudSurface(canvas, {boxX: 24, boxY: 560, boxW: 320, boxH: 76}, false);

    const plainBuf = Buffer.from(untouched);
    const syntaxBuf = Buffer.from(untouched);
    drawMonospaceText(plainBuf, {x: 40, y: 40}, 'WS:OK | BAT:85%');
    drawMonospaceText(syntaxBuf, {x: 40, y: 40, syntaxHighlight: true}, 'WS:OK | BAT:85%');
    assert.equal(plainBuf.equals(untouched), false);
    assert.equal(plainBuf.equals(syntaxBuf), false);
  });

  it('encodes all 7 semantic COLOR_* swatches in limited-range ITU-R BT.709 within +-2 RGB channels', () => {
    // Verify: fillYuvRect and blendYuvPixel use limited-range BT.709 (tv) RGB->YUV coefficients matching withH264Codec
    // VUI metadata so all 7 semantic COLOR_* swatches invert back within +-2 per RGB channel under ITU-R BT.709 tv.
    const swatches = /** @type {const} */ ([
      ['COLOR_WHITE', COLOR_WHITE],
      ['COLOR_RED', COLOR_RED],
      ['COLOR_GREY', COLOR_GREY],
      ['COLOR_GREEN', COLOR_GREEN],
      ['COLOR_BLUE', COLOR_BLUE],
      ['COLOR_YELLOW', COLOR_YELLOW],
      ['COLOR_PURPLE', COLOR_PURPLE],
    ]);

    const canvas = Buffer.alloc(FRAME, 0x10);
    canvas.fill(0x80, W * H);
    const swatchSize = 64;
    const swatchTop = 64;
    const swatchStepX = 128;
    const yLen = W * H;
    const uLen = (W >> 1) * (H >> 1);

    /**
     * Converts limited-range ITU-R BT.709 YCbCr (16..235 / 16..240) back to clamped 8-bit RGB.
     *
     * @param {number} yVal
     * @param {number} uVal
     * @param {number} vVal
     * @returns {[number, number, number]}
     */
    const bt709TvToRgb = (yVal, uVal, vVal) => {
      const yNorm = (yVal - 16) / 219;
      const cb = (uVal - 128) / 224;
      const cr = (vVal - 128) / 224;
      const r = Math.max(0, Math.min(255, Math.round((yNorm + 1.5748 * cr) * 255)));
      const g = Math.max(0, Math.min(255, Math.round((yNorm - 0.187324 * cb - 0.468124 * cr) * 255)));
      const b = Math.max(0, Math.min(255, Math.round((yNorm + 1.8556 * cb) * 255)));
      return [r, g, b];
    };

    for (let idx = 0; idx < swatches.length; idx++) {
      const [name, expectedRgb] = swatches[idx];
      const sx = 64 + idx * swatchStepX;
      fillYuvRect(canvas, sx, swatchTop, swatchSize, swatchSize, expectedRgb[0], expectedRgb[1], expectedRgb[2], 1);
      const blendCheck = Buffer.alloc(FRAME, 0x10);
      blendCheck.fill(0x80, W * H);
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          blendYuvPixel(blendCheck, sx + px, swatchTop + py, expectedRgb[0], expectedRgb[1], expectedRgb[2], 1);
        }
      }
      const cx = sx + (swatchSize >> 1);
      const cy = swatchTop + (swatchSize >> 1);
      const cIdx = (cy >> 1) * (W >> 1) + (cx >> 1);
      const yVal = canvas[cy * W + cx];
      const uVal = canvas[yLen + cIdx];
      const vVal = canvas[yLen + uLen + cIdx];

      const bIdx = (swatchTop >> 1) * (W >> 1) + (sx >> 1);
      assert.equal(blendCheck[swatchTop * W + sx], yVal);
      assert.equal(blendCheck[yLen + bIdx], uVal);
      assert.equal(blendCheck[yLen + uLen + bIdx], vVal);

      const actualRgb = bt709TvToRgb(yVal, uVal, vVal);
      for (let ch = 0; ch < 3; ch++) {
        assert.equal(
          Math.abs(actualRgb[ch] - expectedRgb[ch]) <= 2,
          true,
          name +
            ' channel ' +
            ch +
            ' shifted under BT.709 tv inverse: expected [' +
            expectedRgb.join(',') +
            '], got [' +
            actualRgb.join(',') +
            ']'
        );
      }
    }
  });
});
