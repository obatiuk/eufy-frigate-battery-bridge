// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-33: Flight recorder traceEmit + hashYuvFrame64 hot loop.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {PerformanceObserver} = require('node:perf_hooks');

const {createBackdropFrame} = require('./helpers/fixtures');

const ROOT = path.resolve(__dirname, '..', '..');
const WARMUP_ITERS = 400;
const MEASURED_ITERS = 1000;
const HASH_PAIR_LEN = 2;
const TRACE_VEC_LEN = 7;
const MUTATION_OFFSET_MASK = 1023;
const BYTE_MASK = 0xff;
const BYTE_SHIFT_8 = 8;
const INTER_FRAME_US = 66667;
const OVERLAY_RENDER_US = 120;
const BASE_MONO_MS = 1000;
const MONO_STEP_MS = 67;
const MONO_WRITE_OFFSET_MS = 1;

/**
 * Initializes an isolated adaptive flight recorder session and hot-loop scratch buffers.
 *
 * @returns {Promise<{
 *   frame: Buffer,
 *   lumaBytes: number,
 *   hashPair: Int32Array,
 *   vec: Int32Array,
 *   decEventId: number,
 *   encEventId: number,
 *   okFlag: number,
 *   rawLiveTag: number,
 *   hashYuvFrame64: typeof import('../../src/trace').hashYuvFrame64,
 *   traceEmit: typeof import('../../src/trace').traceEmit,
 *   closeTraceSession: typeof import('../../src/trace').closeTraceSession,
 *   traceDir: string,
 *   gcObserver: PerformanceObserver,
 *   measuredGcs: number,
 * }>}
 */
async function setupTracerHotLoop() {
  const {W, H} = require('../../src/config');
  const {
    TRACE_EVENTS,
    TRACE_FLAGS,
    SCENE_TAGS,
    hashYuvFrame64,
    traceEmit,
    initTraceSession,
    closeTraceSession,
  } = require('../../src/trace');

  const tmpParent = path.join(ROOT, '.tmp');
  fs.mkdirSync(tmpParent, {recursive: true});
  const traceDir = fs.mkdtempSync(path.join(tmpParent, 'perf-pt33-'));
  await initTraceSession([{id: 0, name: 'cam_0', mode: 'p2p'}], {
    traceDir,
    mode: 'adaptive',
    redact: 'strict',
    autoProbes: false,
  });

  const ctx = {
    frame: createBackdropFrame(),
    lumaBytes: W * H,
    hashPair: new Int32Array(HASH_PAIR_LEN),
    vec: new Int32Array(TRACE_VEC_LEN),
    decEventId: TRACE_EVENTS.DEC_FRAME_OUT,
    encEventId: TRACE_EVENTS.ENC_STDIN_WRITE,
    okFlag: TRACE_FLAGS.OK,
    rawLiveTag: SCENE_TAGS.RAW_LIVE,
    hashYuvFrame64,
    traceEmit,
    closeTraceSession,
    traceDir,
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
  id: 'PT-33',
  title: 'Flight recorder traceEmit + hashYuvFrame64 hot loop',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: WARMUP_ITERS,
  iterations: MEASURED_ITERS,
  setup: () => setupTracerHotLoop(),
  run: (/** @type {Awaited<ReturnType<typeof setupTracerHotLoop>>} */ ctx, /** @type {number} */ i) => {
    if (i === WARMUP_ITERS) {
      ctx.measuredGcs = 0;
    }
    ctx.frame[i & MUTATION_OFFSET_MASK] = i & BYTE_MASK;
    ctx.hashYuvFrame64(ctx.frame, ctx.lumaBytes, ctx.hashPair);

    const monoMs = BASE_MONO_MS + i * MONO_STEP_MS;
    const vec = ctx.vec;
    vec[0] = 0;
    vec[1] = ctx.okFlag;
    vec[2] = 1;
    vec[3] = ctx.hashPair[0];
    vec[4] = ctx.hashPair[1];
    vec[5] = INTER_FRAME_US;
    vec[6] = 1;
    ctx.traceEmit(ctx.decEventId, vec, monoMs);

    vec[4] = INTER_FRAME_US;
    vec[5] = ctx.rawLiveTag | ((ctx.hashPair[1] & BYTE_MASK) << BYTE_SHIFT_8);
    vec[6] = OVERLAY_RENDER_US;
    ctx.traceEmit(ctx.encEventId, vec, monoMs + MONO_WRITE_OFFSET_MS);
  },
  teardown: async (/** @type {Awaited<ReturnType<typeof setupTracerHotLoop>>} */ ctx) => {
    ctx.gcObserver.disconnect();
    const observedGcs = ctx.measuredGcs;
    await ctx.closeTraceSession();
    fs.rmSync(ctx.traceDir, {recursive: true, force: true});
    assert.equal(observedGcs, 0, 'Expected 0 GCs during PT-33 measured window');
  },
});

module.exports = {SCENARIO};
