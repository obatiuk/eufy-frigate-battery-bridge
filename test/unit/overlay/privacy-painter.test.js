// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for zero-allocation YUV420p privacy cover painters (`none`, `black`, `frost` with 4x downsample and
 * temporal damping, `pixelate` 16x16 blocks) and in-feed calibration `debug_overlay` (`outline`, `grid`, `full`,
 * state pill) (src/overlay/privacy-painter.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {W, H, FRAME, resolveCameraConfig} = require('../../../src/config');
const {PrivacyMaskTracker, MASK_TRACKER_STATES} = require('../../../src/domain/privacy-mask');
const {
  FrostTemporalCache,
  paintBlackCover,
  paintPixelateCover,
  paintFrostCover,
  paintPrivacyCovers,
  paintPrivacyDebugOverlay,
} = require('../../../src/overlay/privacy-painter');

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

describe('Zero-Allocation Privacy Cover & Debug Painters (src/overlay/privacy-painter.js)', () => {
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

  it('paints 4x-downsampled frosted covers with Smoked Obsidian tint and temporal damping', () => {
    // Verify: paintFrostCover smooths high-frequency detail via 4x downsample + 3-pass separable blur + Smoked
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

  it('renders debug_overlay modes (off/outline/grid/full), state pill, hints, and distinct colors', async () => {
    // Verify: paintPrivacyDebugOverlay is a no-op for "off", draws 2px outline + label + state pill + approx_box
    // corner L hints for "outline", adds 10x10 normalized coordinate ruler for "grid", highlights 48x27 changed
    // scene tiles for "full", and switches colors for LOCKED vs SETTLING/MOVING vs GRACE.
    const camCfg = resolveCameraConfig({
      name: 'nursery_cam',
      rtsp_url: 'rtsp://192.0.2.20:554/live0',
      mask_tracking: {
        debug_overlay: 'off',
        debug_color: 'yellow',
        settle_secs: 2,
      },
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.5, 0.2, 0.3, 0.3],
          cover: 'none',
        },
      ],
    });
    const mockLocator = {
      name: 'onnx',
      locate: async () =>
        Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([
            Object.freeze({target: 'tv', box: /** @type {const} */ ([0.52, 0.22, 0.28, 0.28]), score: 0.91}),
          ]),
          durationMs: 12,
          ok: true,
        }),
    };
    const tracker = new PrivacyMaskTracker(camCfg, {locators: {onnx: mockLocator}, cacheDir: ''});
    const base = Buffer.alloc(FRAME, 0x30);
    base.fill(0x80, Y_SIZE);

    await tracker.runProbe(base, 5000);

    // 1. "off" modifies zero pixels
    const offBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(offBuf, tracker, 9000);
    assert.equal(offBuf.equals(base), true, 'debug_overlay="off" must modify zero pixels');

    // 2. "outline" draws yellow box outline, label, approx_box hint corner L's, and top-center state pill
    tracker.setDebugOverlayOverride('outline', 60_000, 9000);
    const outlineBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(outlineBuf, tracker, 9000);
    assert.equal(outlineBuf.equals(base), false, 'debug_overlay="outline" must paint debug chrome');
    // Top-center state pill area must be painted
    assert.ok(countDiffLumaPixels(outlineBuf, base, W / 2 - 80, 4, W / 2 + 80, 24) > 50, 'State pill must be drawn');
    // Box outline edge must be painted (approx x0 around 0.50*W..0.52*W)
    const activeBox = tracker.getActiveMasks()[0].coverBox;
    const bx0 = Math.floor(activeBox[0] * W) & ~1;
    const by0 = Math.floor(activeBox[1] * H) & ~1;
    assert.ok(
      countDiffLumaPixels(outlineBuf, base, bx0, by0, bx0 + 40, by0 + 4) > 20,
      'Active box top outline must be drawn'
    );
    // Interior of empty region (0.1..0.3, 0.5..0.7) has no grid lines in outline mode
    const emptyRegionOutlineDiff = countDiffLumaPixels(outlineBuf, base, 120, 350, 260, 450);
    assert.equal(emptyRegionOutlineDiff, 0, 'outline mode must NOT draw coordinate grid lines');

    // 3. "grid" adds 10x10 normalized coordinate ruler lines (0.1..0.9 -> x=128, 256... y=72, 144, 360...)
    tracker.setDebugOverlayOverride('grid', 60_000, 9000);
    const gridBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(gridBuf, tracker, 9000);
    const gridDiffVsOutline = countDiffLumaPixels(gridBuf, outlineBuf, 120, 350, 260, 450);
    assert.ok(gridDiffVsOutline > 40, 'grid mode must draw normalized 0.1..0.9 coordinate grid lines');

    // 4. "full" adds changed 48x27 scene-change tile markers when tiles changed
    const movedScene = createCheckerYuvFrame(210, 40, 128, 128);
    tracker.evaluateFrame(base, 9500);
    tracker.evaluateFrame(movedScene, 10_000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    tracker.setDebugOverlayOverride('full', 60_000, 10_000);
    const fullBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(fullBuf, tracker, 10_000);

    // Compare against grid mode in the same MOVING state
    tracker.setDebugOverlayOverride('grid', 60_000, 10_000);
    const movingGridBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(movingGridBuf, tracker, 10_000);
    assert.ok(
      countDiffLumaPixels(fullBuf, movingGridBuf, 0, 0, W, H) > 100,
      'full mode must render changed 48x27 scene-change tile markers on top of grid'
    );

    // MOVING outline uses Amber-Orange dashed line instead of solid Yellow locked outline
    tracker.setDebugOverlayOverride('outline', 60_000, 10_000);
    const movingOutlineBuf = Buffer.from(base);
    paintPrivacyDebugOverlay(movingOutlineBuf, tracker, 10_000);
    assert.equal(
      movingOutlineBuf.equals(outlineBuf),
      false,
      'MOVING state must render distinct Amber-Orange dashed outline and MOVING state pill'
    );
  });

  it('paints black, pixelate, frost inside concave polygons and strokes polygon/candidate debug edges', async () => {
    // Verify: scanline span painting covers pixels inside concave L-shapes and triangles while leaving bbox pixels
    // outside the polygon completely untouched (luma & chroma), and debug_overlay strokes polygon edges.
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

    // 4. Debug overlay strokes actual triangle edges (diagonal hypotenuse painted, outside bbox corner untouched)
    const camCfg = resolveCameraConfig({
      name: 'tri_cam',
      rtsp_url: 'rtsp://192.0.2.21:554/live0',
      mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow'},
      privacy_masks: [
        {
          id: 'tri_zone',
          target: 'region',
          detector: 'static',
          polygon: [
            [0.2, 0.2],
            [0.6, 0.2],
            [0.2, 0.6],
          ],
          cover: 'none',
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {cacheDir: ''});
    const dbgBase = Buffer.alloc(FRAME, 0x30);
    dbgBase.fill(0x80, Y_SIZE);
    const dbgBuf = Buffer.from(dbgBase);
    paintPrivacyDebugOverlay(dbgBuf, tracker, 1000);

    // Hypotenuse goes from (0.6, 0.2) = (768, 144) to (0.2, 0.6) = (256, 432); midpoint = (512, 288)
    assert.ok(
      countDiffLumaPixels(dbgBuf, dbgBase, 504, 280, 520, 296) > 5,
      'Debug overlay must stroke the actual diagonal polygon hypotenuse'
    );
    // Bottom-right corner of the bounding box (0.6, 0.6) = (768, 432) is outside the triangle and must NOT be stroked
    assert.equal(
      countDiffLumaPixels(dbgBuf, dbgBase, 740, 410, 772, 436),
      0,
      'Debug overlay must not draw a rectangular corner outside a triangle polygon'
    );

    // 5. Sub-threshold candidate preview paints dashed amber outline in debug_overlay
    const candCfg = resolveCameraConfig({
      name: 'cand_dbg_cam',
      rtsp_url: 'rtsp://192.0.2.22:554/live0',
      mask_tracking: {debug_overlay: 'outline', debug_color: 'yellow'},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', min_confidence: 0.4, cover: 'frost'}],
    });
    const candTracker = new PrivacyMaskTracker(candCfg, {
      cacheDir: '',
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([]),
              candidates: Object.freeze([
                Object.freeze({
                  target: 'tv',
                  box: /** @type {const} */ ([0.4, 0.3, 0.2, 0.2]),
                  score: 0.29,
                  detector: 'onnx',
                }),
              ]),
            });
          },
        },
      },
    });
    await candTracker.runProbe(dbgBase, 1000);
    assert.equal(candTracker.getActiveMasks().length, 0);
    assert.equal(candTracker.getCandidateMasks().length, 1);

    const candDbgBuf = Buffer.from(dbgBase);
    paintPrivacyDebugOverlay(candDbgBuf, candTracker, 1000);
    // Top edge of candidate box [0.4, 0.3, 0.2, 0.2] -> x in [512, 768], y = 216
    assert.ok(
      countDiffLumaPixels(candDbgBuf, dbgBase, 512, 214, 768, 220) > 20,
      'Debug overlay must paint dashed outline for sub-threshold candidate preview'
    );
  });
});
