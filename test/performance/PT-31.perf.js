// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-31: Real ffmpeg persistent RTSP encoder pacing + mux jitter.
 */
'use strict';

const {runRtspEncoderPacingBenchmark} = require('./helpers/rtsp-pipeline-runner');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-31',
  title: 'Real ffmpeg persistent RTSP encoder pacing + mux jitter',
  group: 'media',
  kind: 'media',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze([
    'firstFrameMs',
    'maxSteadyGapMs',
    'maxGapMs',
    'p99GapMs',
    'rtpStepJitterMs',
    'fastForwardFrames',
    'clumpedFrames',
    'nonMonotonicDtsCount',
    'framesOut',
  ]),
  runMedia: () => runRtspEncoderPacingBenchmark(),
});

module.exports = {SCENARIO};
