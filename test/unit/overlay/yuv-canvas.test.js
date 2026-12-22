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
} = require('../../../src/infra/config');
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

  it(
    'verifies unblurred jewel crystal and HUD scrim pixels, clipping/alpha clamp, monospace ' +
      'syntax luminance, blur smoothing and scratch growth, and snapshot fallback canvas',
    () => {
      // Verify: real pixel outputs for unblurred crystal/HUD surfaces, bottom-right fillYuvRect clipping and alpha>1
      // clamp, monospace right-edge clipping/unknown glyphs/pipe-key-value luminance, extractBlurredRegion smoothing
      // and scratch buffer growth, and prepareBackgroundCanvas fallback for null/wrong-length snapshots.
      const stepFrame = Buffer.alloc(FRAME, 0x20);
      stepFrame.fill(0x80, W * H);
      for (let y = 0; y < H; y++) {
        for (let x = 62; x < W; x++) {
          stepFrame[y * W + x] = 0xc0;
        }
      }

      // 1. Unblurred jewel crystal with whiteFrostAlpha=0 keeps a crisp step edge and equal top/bottom luma.
      const crystalBuf = Buffer.from(stepFrame);
      drawCrystalSurface(
        crystalBuf,
        {boxX: 40, boxY: 40, boxW: 44, boxH: 44},
        {blurBackdrop: false, jewelRgb: [239, 68, 68], jewelAlpha: 0.6, whiteFrostAlpha: 0}
      );
      assert.equal(crystalBuf[62 * W + 60], 76);
      assert.equal(crystalBuf[62 * W + 64], 140);
      assert.equal(
        crystalBuf[48 * W + 64],
        crystalBuf[76 * W + 64],
        'whiteFrostAlpha=0 must remove top-lit frost gradient'
      );
      const crystalVIdx = W * H + (W >> 1) * (H >> 1) + (62 >> 1) * (W >> 1) + (64 >> 1);
      assert.ok(crystalBuf[crystalVIdx] > 155, 'Red jewel tint must elevate V chroma');

      // 2. Unblurred HUD scrim preserves crisp step edge at y=boxY+12 (outside row bands and divider).
      const hudStepFrame = Buffer.alloc(FRAME, 0x20);
      hudStepFrame.fill(0x80, W * H);
      for (let y = 0; y < H; y++) {
        for (let x = 120; x < W; x++) {
          hudStepFrame[y * W + x] = 0xc0;
        }
      }
      drawHudSurface(hudStepFrame, {boxX: 40, boxY: 120, boxW: 200, boxH: 76}, false);
      assert.equal(hudStepFrame[132 * W + 118], 28);
      assert.equal(hudStepFrame[132 * W + 122], 50);
      assert.equal(hudStepFrame[132 * W + 38], 0x20, 'Pixels outside HUD box must stay untouched');

      // 3. fillYuvRect bottom-right clipping, out-of-rect untouched, and alpha > 1 clamp to BT.709 white (235).
      const clipBuf = Buffer.alloc(FRAME, 0x20);
      clipBuf.fill(0x80, W * H);
      fillYuvRect(clipBuf, W - 4, H - 4, 20, 20, 255, 255, 255, 2.5);
      assert.equal(clipBuf[(H - 1) * W + (W - 1)], 235);
      assert.equal(clipBuf[(H - 1) * W + (W - 5)], 0x20);
      assert.equal(clipBuf[(H - 5) * W + (W - 1)], 0x20);
      const beforeOob = Buffer.from(clipBuf);
      fillYuvRect(clipBuf, W + 10, H + 10, 20, 20, 255, 255, 255, 1);
      assert.equal(clipBuf.equals(beforeOob), true);

      // 4. drawMonospaceText right-edge clipping, unknown/non-ASCII glyphs, and pipe < key < value luminance.
      const textBase = Buffer.alloc(FRAME, 0x20);
      textBase.fill(0x80, W * H);
      const textClip = Buffer.from(textBase);
      drawMonospaceText(textClip, {x: W - 5, y: 20}, 'AAA');
      assert.equal(textClip.equals(textBase), true, 'Glyph touching right edge must clip cleanly');
      drawMonospaceText(textClip, {x: 40, y: 40}, '~©?');
      assert.equal(textClip.equals(textBase), true, 'Unknown and non-ASCII glyphs must be ignored cleanly');

      const syntaxBuf = Buffer.from(textBase);
      drawMonospaceText(syntaxBuf, {x: 40, y: 40, syntaxHighlight: true}, 'K:V |');
      const keyY = syntaxBuf[40 * W + 40];
      const valY = syntaxBuf[40 * W + 54];
      const pipeY = syntaxBuf[40 * W + 70];
      assert.equal(pipeY, 110);
      assert.equal(keyY, 172);
      assert.equal(valY, 235);
      assert.ok(pipeY < keyY && keyY < valY);

      // 5. extractBlurredRegion smooths sharp luma/chroma edges and grows reusable scratch buffers.
      const blurSrc = Buffer.alloc(FRAME, 16);
      blurSrc.fill(60, W * H, W * H + (W >> 1) * (H >> 1));
      blurSrc.fill(0x80, W * H + (W >> 1) * (H >> 1));
      for (let y = 0; y < H; y++) {
        for (let x = 140; x < W; x++) {
          blurSrc[y * W + x] = 235;
        }
      }
      for (let cy = 0; cy < H >> 1; cy++) {
        for (let cx = 70; cx < W >> 1; cx++) {
          blurSrc[W * H + cy * (W >> 1) + cx] = 200;
        }
      }
      const smallBlur = extractBlurredRegion(blurSrc, 100, 100, 80, 40);
      assert.ok(smallBlur.buf[20 * 80 + 38] > 30 && smallBlur.buf[20 * 80 + 41] < 220);
      assert.ok(
        smallBlur.buf[smallBlur.lumaSize + 10 * 40 + 18] > 70 && smallBlur.buf[smallBlur.lumaSize + 10 * 40 + 21] < 190
      );
      const largeBlur = extractBlurredRegion(blurSrc, 0, 0, 640, 360);
      assert.ok(largeBlur.buf.length >= 640 * 360 + 320 * 180 * 2);
      const largeBufRef = largeBlur.buf;
      assert.equal(extractBlurredRegion(blurSrc, 0, 0, 640, 360).buf, largeBufRef);

      // 6. prepareBackgroundCanvas falls back to solid slate when snapshot frame is null or wrong length.
      const snapCfg = {theme: 'glance', position: 'bottom-left', sleepScreen: 'snapshot'};
      const nullSnapBg = prepareBackgroundCanvas(snapCfg, null);
      assert.equal(nullSnapBg.hasBackground, false);
      assert.equal(nullSnapBg.baseCanvas[0], 0x22);
      assert.equal(nullSnapBg.baseCanvas[W * H], 0x80);

      const shortSnapBg = prepareBackgroundCanvas(snapCfg, Buffer.alloc(FRAME - 1, 0x55));
      assert.equal(shortSnapBg.hasBackground, false);
      assert.equal(shortSnapBg.baseCanvas[0], 0x22);
    }
  );
});
