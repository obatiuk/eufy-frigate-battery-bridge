// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-29: Live RTSP burst buffering + ticker drain.
 */
'use strict';

const {createIdleCamera} = require('./helpers/fixtures');

const LIVE_HOLD_MS = 60_000;
const STARTUP_PROBE_BURST_FRAMES = 15;
const STEADY_WARMUP_FRAMES = 30;
const CYCLE_STEPS = 40;
const STALL_BURST_STEP = 19;
const STALL_BURST_FRAMES = 20;
const TICKER_PHASE_OFFSET_MS = 25;
const VIDEO_TICKER_INTERVAL_MS = 67;
const FRAME_CYCLE_THREE = 3;
const FRAME_CYCLE_MS = 200;

/**
 * Computes exact 15.00 fps arrival timestamp (66.67ms mean via [67, 67, 66] ms integer steps).
 *
 * @param {number} baseMs - Base epoch timestamp in milliseconds.
 * @param {number} frameIndex - Monotonic 0-based frame counter.
 * @returns {number}
 */
function computeExact15FpsTimestamp(baseMs, frameIndex) {
  return baseMs + Math.round((frameIndex * FRAME_CYCLE_MS) / FRAME_CYCLE_THREE);
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-29',
  title: 'Live RTSP burst buffering + ticker drain',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 200,
  iterations: 200,
  extraMetricKeys: Object.freeze(['standingQueueFrames', 'droppedFramesPerBurst', 'poolSize']),
  setup: () => {
    const {handleDecodedRtspFrame} = require('../../src/media/decoder');
    const {pushFrameToEncoder} = require('../../src/media/encoder');
    const idle = createIdleCamera({mode: 'rtsp', theme: 'minimal', attachEncoder: true});
    const wakeAt = idle.startNow;
    idle.cam.beginRtspWakeSession(wakeAt);
    idle.cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: LIVE_HOLD_MS});

    // Simulate initial 1.0s (-analyzeduration 1000000) RTSP startup probe burst (15 frames in 15ms).
    const probeFlushAt = wakeAt + 1_000;
    for (let f = 0; f < STARTUP_PROBE_BURST_FRAMES; f++) {
      handleDecodedRtspFrame(idle.cam, idle.backdropFrame, probeFlushAt + f);
    }

    // Run 2.0s (30 frames) of steady 15.00 fps arrivals + out-of-phase videoTicker ticks.
    const steadyBaseAt = probeFlushAt + VIDEO_TICKER_INTERVAL_MS;
    for (let step = 0; step < STEADY_WARMUP_FRAMES; step++) {
      const arrivalAt = computeExact15FpsTimestamp(steadyBaseAt, step);
      handleDecodedRtspFrame(idle.cam, idle.backdropFrame, arrivalAt);
      pushFrameToEncoder(idle.cam, arrivalAt + TICKER_PHASE_OFFSET_MS);
    }

    const runBaseAt = computeExact15FpsTimestamp(steadyBaseAt, STEADY_WARMUP_FRAMES + 1);
    const initialDropped = idle.cam.getSession().toStatusSummary(runBaseAt).dropped_frames;
    return {
      cam: idle.cam,
      backdropFrame: idle.backdropFrame,
      runBaseAt,
      cycleDroppedStart: initialDropped,
      standingQueueFrames: idle.cam.getFrames().getBufferedLiveFrameCount(),
      droppedFramesPerBurst: 0,
      handleDecodedRtspFrame,
      pushFrameToEncoder,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   backdropFrame: Buffer,
     *   runBaseAt: number,
     *   cycleDroppedStart: number,
     *   standingQueueFrames: number,
     *   droppedFramesPerBurst: number,
     *   handleDecodedRtspFrame: typeof import('../../src/media/decoder').handleDecodedRtspFrame,
     *   pushFrameToEncoder: typeof import('../../src/media/encoder').pushFrameToEncoder,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    const phase = i % CYCLE_STEPS;
    const stepNow = computeExact15FpsTimestamp(ctx.runBaseAt, i);
    const tickerNow = stepNow + TICKER_PHASE_OFFSET_MS;

    if (phase === 0) {
      ctx.standingQueueFrames = ctx.cam.getFrames().getBufferedLiveFrameCount();
      ctx.cycleDroppedStart = ctx.cam.getSession().toStatusSummary(stepNow).dropped_frames;
    }

    if (phase < STALL_BURST_STEP) {
      // Wi-Fi TCP retransmission stall: no RTSP packets arrive while the 67ms videoTicker keeps draining.
      ctx.pushFrameToEncoder(ctx.cam, tickerNow);
      return;
    }

    if (phase === STALL_BURST_STEP) {
      // Retransmission unblocks: 20 buffered frames flush back-to-back across 20ms.
      for (let b = 0; b < STALL_BURST_FRAMES; b++) {
        ctx.handleDecodedRtspFrame(ctx.cam, ctx.backdropFrame, stepNow + b);
      }
      ctx.pushFrameToEncoder(ctx.cam, tickerNow);
      return;
    }

    // Steady 15.00 fps recovery phase: 1 RTSP frame arrival + 1 out-of-phase 67ms videoTicker tick.
    ctx.handleDecodedRtspFrame(ctx.cam, ctx.backdropFrame, stepNow);
    ctx.pushFrameToEncoder(ctx.cam, tickerNow);

    if (phase === CYCLE_STEPS - 1) {
      const droppedNow = ctx.cam.getSession().toStatusSummary(tickerNow).dropped_frames;
      ctx.droppedFramesPerBurst = droppedNow - ctx.cycleDroppedStart;
      ctx.standingQueueFrames = ctx.cam.getFrames().getBufferedLiveFrameCount();
    }
  },
  collectExtraMetrics: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   standingQueueFrames: number,
     *   droppedFramesPerBurst: number,
     * }}
     */ ctx
  ) => ({
    standingQueueFrames: ctx.standingQueueFrames,
    droppedFramesPerBurst: ctx.droppedFramesPerBurst,
    poolSize: ctx.cam.getFrames().getDownloadFramePoolCount(),
  }),
});

module.exports = {SCENARIO};
