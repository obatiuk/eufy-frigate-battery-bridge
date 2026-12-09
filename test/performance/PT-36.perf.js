// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-36: SceneChangeGate 48x27 mask-excluded evaluation.
 */
'use strict';

const assert = require('node:assert/strict');
const {PerformanceObserver} = require('node:perf_hooks');

const {createBackdropFrame} = require('./helpers/fixtures');

const WARMUP_ITERS = 400;
const MEASURED_ITERS = 1000;
const BYTE_MASK = 0xff;
const TV_PIXEL_X = 760;
const TV_PIXEL_Y = 260;

/** @type {readonly [number, number, number, number]} */
const EXCLUDE_BOX = Object.freeze([0.5, 0.2, 0.39, 0.42]);
/** @type {ReadonlyArray<readonly [number, number, number, number]>} */
const EXCLUDE_BOXES = Object.freeze([EXCLUDE_BOX]);

/**
 * Initializes a primed 48x27 mask-excluded SceneChangeGate and deterministic YUV420p frame.
 */
function setupSceneGateHotLoop() {
  const {W, H} = require('../../src/config');
  const {SceneChangeGate} = require('../../src/domain/privacy-mask');

  const frame = createBackdropFrame();
  const gate = new SceneChangeGate(W, H);
  gate.evaluate(frame, EXCLUDE_BOXES);
  gate.captureLockReference();

  const ctx = {
    frame,
    gate,
    tvPixelOffset: TV_PIXEL_Y * W + TV_PIXEL_X,
    gcObserver: /** @type {PerformanceObserver} */ (/** @type {unknown} */ (null)),
    measuredGcs: 0,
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
  id: 'PT-36',
  title: 'SceneChangeGate 48x27 mask-excluded evaluation',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: WARMUP_ITERS,
  iterations: MEASURED_ITERS,
  setup: () => setupSceneGateHotLoop(),
  run: (/** @type {ReturnType<typeof setupSceneGateHotLoop>} */ ctx, /** @type {number} */ i) => {
    if (i === WARMUP_ITERS) {
      ctx.measuredGcs = 0;
    }
    ctx.frame[ctx.tvPixelOffset] = i & BYTE_MASK;
    ctx.gate.evaluate(ctx.frame, EXCLUDE_BOXES);
  },
  teardown: (/** @type {ReturnType<typeof setupSceneGateHotLoop>} */ ctx) => {
    ctx.gcObserver.disconnect();
    assert.equal(ctx.measuredGcs, 0, 'Expected 0 GCs during PT-36 measured window');
  },
});

module.exports = {SCENARIO};
