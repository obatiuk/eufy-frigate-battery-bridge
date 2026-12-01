// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-GC in-memory microbenchmark sampler:
 *   - Runs warmup iterations first, flushes nursery and old space with global.gc() twice, and tracks
 *     any V8 garbage collections during the measured loop with a PerformanceObserver.
 *   - Halves iterations up to 3 retries when gcs > 0, marking byte metrics as a lower bound if GCs
 *     still fire after all retries.
 */
'use strict';

const {PerformanceObserver} = require('node:perf_hooks');

const SAMPLER_FLAGS = Object.freeze(['--expose-gc', '--min-semi-space-size=64', '--max-semi-space-size=64']);
const DEFAULT_WARMUP = 400;
const DEFAULT_ITERATIONS = 300;
const MAX_GC_RETRIES = 3;
const BYTES_PER_KB = 1024;
const NS_PER_US = 1000;
const HALVING_DIVISOR = 2;
const ROUND_TWO_DECIMALS = 2;

/**
 * @typedef {{
 *   gc: () => void,
 *   settle: () => Promise<void>,
 *   resetGcs: () => void,
 *   readGcs: () => number,
 *   heapUsed: () => number,
 *   cpuUsage: (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage,
 *   hrtimeNs: () => bigint,
 *   dispose?: () => void,
 * }} SamplerHooks
 */

/**
 * @typedef {Readonly<{
 *   iterations: number,
 *   warmup: number,
 *   bytesPerIter: number,
 *   totalKB: number,
 *   usPerIter: number,
 *   cpuUsPerIter: number,
 *   gcs: number,
 *   retries: number,
 *   lowerBound: boolean,
 * }>} SampleResult
 */

/**
 * @typedef {Readonly<{
 *   median: number,
 *   min: number,
 *   max: number,
 * }>} MetricSummary
 */

const SAMPLE_METRIC_KEYS = Object.freeze(['bytesPerIter', 'totalKB', 'usPerIter', 'cpuUsPerIter']);

/**
 * Yields one macrotask turn via setImmediate so queued PerformanceObserver GC entries are delivered.
 *
 * @returns {Promise<void>}
 */
function nextImmediateTurn() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Flushes two consecutive V8 garbage-collection passes using the supplied or global GC hook.
 *
 * @param {(() => void)|undefined} [gcFn=global.gc] - Explicit V8 GC callback from --expose-gc.
 */
function runGcTwice(gcFn = global.gc) {
  if (typeof gcFn !== 'function') {
    throw new Error('Zero-GC sampler requires Node.js --expose-gc (global.gc is unavailable)');
  }
  gcFn();
  gcFn();
}

/**
 * Creates default V8 process and PerformanceObserver hooks for a live --expose-gc child run.
 *
 * @returns {SamplerHooks}
 */
function createDefaultSamplerHooks() {
  let gcCount = 0;
  const observer = new PerformanceObserver((list) => {
    gcCount += list.getEntries().length;
  });
  observer.observe({entryTypes: ['gc']});

  return {
    gc: () => {
      runGcTwice(global.gc);
    },
    settle: async () => {
      await nextImmediateTurn();
      await nextImmediateTurn();
    },
    resetGcs: () => {
      gcCount = 0;
    },
    readGcs: () => gcCount,
    heapUsed: () => process.memoryUsage().heapUsed,
    cpuUsage: (prev) => process.cpuUsage(prev),
    hrtimeNs: () => process.hrtime.bigint(),
    dispose: () => {
      observer.disconnect();
    },
  };
}

/**
 * Executes N loop iterations synchronously (avoiding per-iteration Promise allocations) or asynchronously.
 *
 * @template TContext
 * @param {(ctx: TContext, index: number) => unknown} runFn - Scenario step callback.
 * @param {TContext} ctx - Scenario fixture context.
 * @param {{ offset: number, count: number, isAsync: boolean }} loopSpec - Offset, count, and async mode.
 * @returns {Promise<void>}
 */
async function executeIterations(runFn, ctx, loopSpec) {
  const {offset, count, isAsync} = loopSpec;
  if (isAsync) {
    for (let i = 0; i < count; i++) {
      await runFn(ctx, offset + i);
    }
    return;
  }
  for (let i = 0; i < count; i++) {
    runFn(ctx, offset + i);
  }
}

/**
 * Measures per-iteration heap bytes, wall microseconds, and CPU microseconds with automatic
 * iteration halving (up to maxRetries) whenever V8 GC fires inside the measured window.
 *
 * @template [TContext=undefined]
 * @param {(ctx: TContext, index: number) => unknown} runFn - Scenario callback under measurement.
 * @param {{
 *   ctx?: TContext,
 *   iterations?: number,
 *   warmup?: number,
 *   maxRetries?: number,
 *   isAsync?: boolean,
 *   hooks?: SamplerHooks,
 * }} [opts={}] - Warmup/iteration counts, context, and optional deterministic test hooks.
 * @returns {Promise<SampleResult>}
 */
async function measureSample(runFn, opts = {}) {
  const warmup = Math.max(0, Math.trunc(opts.warmup ?? DEFAULT_WARMUP));
  let currentIterations = Math.max(1, Math.trunc(opts.iterations ?? DEFAULT_ITERATIONS));
  const maxRetries = Math.max(0, Math.trunc(opts.maxRetries ?? MAX_GC_RETRIES));
  const isAsync = Boolean(opts.isAsync);
  const ctx = /** @type {TContext} */ (opts.ctx);
  const hooks = opts.hooks || createDefaultSamplerHooks();

  try {
    if (warmup > 0) {
      await executeIterations(runFn, ctx, {offset: 0, count: warmup, isAsync});
    }

    let iterOffset = warmup;
    /** @type {SampleResult|null} */
    let lastSample = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      hooks.gc();
      await hooks.settle();
      hooks.resetGcs();

      const heapStart = hooks.heapUsed();
      const cpuStart = hooks.cpuUsage();
      const wallStartNs = hooks.hrtimeNs();

      await executeIterations(runFn, ctx, {offset: iterOffset, count: currentIterations, isAsync});
      iterOffset += currentIterations;

      const wallEndNs = hooks.hrtimeNs();
      const cpuDelta = hooks.cpuUsage(cpuStart);
      const heapEnd = hooks.heapUsed();
      await hooks.settle();
      const gcs = hooks.readGcs();

      const rawHeapDelta = heapEnd - heapStart;
      const heapDelta = gcs > 0 ? Math.max(0, rawHeapDelta) : rawHeapDelta;
      const wallElapsedNs = wallEndNs >= wallStartNs ? wallEndNs - wallStartNs : 0n;

      lastSample = Object.freeze({
        iterations: currentIterations,
        warmup,
        bytesPerIter: Math.round(heapDelta / currentIterations),
        totalKB: Number((heapDelta / BYTES_PER_KB).toFixed(1)),
        usPerIter: Number((Number(wallElapsedNs) / NS_PER_US / currentIterations).toFixed(ROUND_TWO_DECIMALS)),
        cpuUsPerIter: Number(((cpuDelta.user + cpuDelta.system) / currentIterations).toFixed(ROUND_TWO_DECIMALS)),
        gcs,
        retries: attempt,
        lowerBound: gcs > 0,
      });

      if (gcs === 0) {
        return lastSample;
      }

      const nextIterations = Math.floor(currentIterations / HALVING_DIVISOR);
      if (attempt >= maxRetries || nextIterations < 1) {
        return lastSample;
      }
      currentIterations = nextIterations;
    }

    return /** @type {SampleResult} */ (lastSample);
  } finally {
    if (hooks.dispose) {
      hooks.dispose();
    }
  }
}

/**
 * Computes the median of a non-empty numeric array without mutating the caller's array.
 *
 * @param {readonly number[]} values - Sample values.
 * @returns {number}
 */
function computeMedian(values) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / HALVING_DIVISOR);
  if (sorted.length % HALVING_DIVISOR === 1) {
    return sorted[mid];
  }
  return Number(((sorted[mid - 1] + sorted[mid]) / HALVING_DIVISOR).toFixed(ROUND_TWO_DECIMALS));
}

/**
 * Summarizes numeric metric keys across multiple child-process samples into median, min, and max.
 *
 * @param {ReadonlyArray<Record<string, unknown>>} samples - Raw per-run sample records.
 * @param {readonly string[]} metricKeys - Metric property names to aggregate.
 * @returns {Readonly<Record<string, MetricSummary>>}
 */
function summarizeMetricSamples(samples, metricKeys) {
  /** @type {Record<string, MetricSummary>} */
  const summary = {};
  for (const key of metricKeys) {
    const nums = samples.map((sample) => Number(sample[key] ?? 0));
    summary[key] = Object.freeze({
      median: computeMedian(nums),
      min: nums.length > 0 ? Math.min(...nums) : 0,
      max: nums.length > 0 ? Math.max(...nums) : 0,
    });
  }
  return Object.freeze(summary);
}

/**
 * Rolls up multi-run SampleResult records for one in-memory scenario into a frozen report entry.
 *
 * @param {readonly SampleResult[]} samples - Sequential child-process sample outputs.
 * @param {{ warmup?: number, iterations?: number }} [opts={}] - Configured warmup/iterations defaults.
 * @returns {Readonly<{
 *   runs: number,
 *   iterations: number,
 *   warmup: number,
 *   maxGcs: number,
 *   lowerBound: boolean,
 *   metrics: Readonly<Record<string, MetricSummary>>,
 *   samples: readonly SampleResult[],
 * }>}
 */
function aggregateScenarioRuns(samples, opts = {}) {
  const maxGcs = samples.length > 0 ? Math.max(...samples.map((s) => s.gcs)) : 0;
  const lowerBound = samples.some((s) => s.lowerBound || s.gcs > 0);
  const iterations =
    samples.length > 0 ? computeMedian(samples.map((s) => s.iterations)) : (opts.iterations ?? DEFAULT_ITERATIONS);
  const warmup = samples.length > 0 ? samples[0].warmup : (opts.warmup ?? DEFAULT_WARMUP);
  return Object.freeze({
    runs: samples.length,
    iterations,
    warmup,
    maxGcs,
    lowerBound,
    metrics: summarizeMetricSamples(samples, SAMPLE_METRIC_KEYS),
    samples: Object.freeze([...samples]),
  });
}

module.exports = {
  SAMPLER_FLAGS,
  runGcTwice,
  measureSample,
  summarizeMetricSamples,
  aggregateScenarioRuns,
};
