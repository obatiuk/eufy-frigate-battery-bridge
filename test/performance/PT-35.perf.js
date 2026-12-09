// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-35: Privacy covers (black/frost/pixelate) + debug paint.
 */
'use strict';

const assert = require('node:assert/strict');
const {PerformanceObserver} = require('node:perf_hooks');

const {BASE_NOW_MS, LIVE_TICK_MS, createBackdropFrame} = require('./helpers/fixtures');

const WARMUP_ITERS = 400;
const MEASURED_ITERS = 300;
const FROST_BUDGET_US = 500;
const US_PER_MS = 1000;
const ROUND_TWO_DECIMALS = 2;
const BYTE_MASK = 0xff;
const FROST_PIXEL_X = 760;
const FROST_PIXEL_Y = 260;

/** @type {readonly [number, number, number, number]} */
const BLACK_BOX = Object.freeze([0.04, 0.12, 0.22, 0.25]);
/** @type {readonly [number, number, number, number]} */
const FROST_BOX = Object.freeze([0.5, 0.2, 0.39, 0.42]);
/** @type {readonly [number, number, number, number]} */
const PIXELATE_BOX = Object.freeze([0.04, 0.46, 0.22, 0.25]);

/**
 * Initializes pre-allocated privacy-cover canvas, temporal frost slot, and calibration tracker.
 */
function setupPrivacyPaintHotLoop() {
  const {W} = require('../../src/config');
  const {Camera} = require('../../src/domain/camera');
  const {
    FrostTemporalCache,
    paintBlackCover,
    paintFrostCover,
    paintPixelateCover,
    paintPrivacyDebugOverlay,
  } = require('../../src/overlay/privacy-painter');

  const canvas = createBackdropFrame();
  const frostCache = new FrostTemporalCache();
  const frostSlot = frostCache.acquire('eufy_bridge_mask_tv');
  const cam = new Camera({
    name: 'perf_privacy_paint',
    mode: 'rtsp',
    rtsp_url: 'rtsp://127.0.0.1:8554/perf_privacy_paint',
    mask_tracking: {
      debug_overlay: 'outline',
      debug_color: 'yellow',
    },
    privacy_masks: [
      {
        id: 'living_tv',
        target: 'region',
        detector: 'static',
        approx_box: [0.5, 0.2, 0.39, 0.42],
        cover: 'frost',
      },
    ],
  });
  const tracker = cam.getPrivacyMasks();
  assert.ok(tracker, 'Expected PrivacyMaskTracker on perf_privacy_paint camera');

  const ctx = {
    canvas,
    frostSlot,
    tracker,
    frostPixelOffset: FROST_PIXEL_Y * W + FROST_PIXEL_X,
    paintBlackCover,
    paintFrostCover,
    paintPixelateCover,
    paintPrivacyDebugOverlay,
    gcObserver: /** @type {PerformanceObserver} */ (/** @type {unknown} */ (null)),
    measuredGcs: 0,
    frostMsTotal: 0,
    frostIters: 0,
  };

  const gcObserver = new PerformanceObserver((list) => {
    ctx.measuredGcs += list.getEntries().length;
  });
  gcObserver.observe({entryTypes: ['gc']});
  ctx.gcObserver = gcObserver;
  return ctx;
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-35',
  title: 'Privacy covers (black/frost/pixelate) + debug paint',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: WARMUP_ITERS,
  iterations: MEASURED_ITERS,
  extraMetricKeys: Object.freeze(['frostUsPerIter']),
  setup: () => setupPrivacyPaintHotLoop(),
  run: (/** @type {ReturnType<typeof setupPrivacyPaintHotLoop>} */ ctx, /** @type {number} */ i) => {
    if (i === WARMUP_ITERS) {
      ctx.measuredGcs = 0;
      ctx.frostMsTotal = 0;
      ctx.frostIters = 0;
    }
    ctx.canvas[ctx.frostPixelOffset] = i & BYTE_MASK;
    ctx.paintBlackCover(ctx.canvas, BLACK_BOX);
    const frostStart = performance.now();
    ctx.paintFrostCover(ctx.canvas, FROST_BOX, ctx.frostSlot);
    if (i >= WARMUP_ITERS) {
      ctx.frostMsTotal += performance.now() - frostStart;
      ctx.frostIters += 1;
    }
    ctx.paintPixelateCover(ctx.canvas, PIXELATE_BOX);
    ctx.paintPrivacyDebugOverlay(ctx.canvas, ctx.tracker, BASE_NOW_MS + i * LIVE_TICK_MS);
  },
  collectExtraMetrics: (/** @type {ReturnType<typeof setupPrivacyPaintHotLoop>} */ ctx) => {
    const frostUs = ctx.frostIters > 0 ? (ctx.frostMsTotal * US_PER_MS) / ctx.frostIters : 0;
    return {
      frostUsPerIter: Number(frostUs.toFixed(ROUND_TWO_DECIMALS)),
    };
  },
  teardown: (/** @type {ReturnType<typeof setupPrivacyPaintHotLoop>} */ ctx) => {
    ctx.gcObserver.disconnect();
    const observedGcs = ctx.measuredGcs;
    const frostUs = ctx.frostIters > 0 ? (ctx.frostMsTotal * US_PER_MS) / ctx.frostIters : 0;
    assert.equal(observedGcs, 0, 'Expected 0 GCs during PT-35 measured window');
    assert.ok(
      frostUs < FROST_BUDGET_US,
      'Expected PT-35 frost cover < ' + FROST_BUDGET_US + ' us/iter (< 0.5 ms), observed ' + frostUs.toFixed(2) + ' us'
    );
  },
});

module.exports = {SCENARIO};
