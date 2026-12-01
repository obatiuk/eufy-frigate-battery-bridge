// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-30: Real ffmpeg live RTSP pull decode + burst/resync.
 */
'use strict';

const {runRtspPullDecodeBenchmark} = require('./helpers/rtsp-pipeline-runner');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-30',
  title: 'Real ffmpeg live RTSP pull decode + burst/resync',
  group: 'media',
  kind: 'media',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze([
    'firstFrameMs',
    'maxGapMs',
    'p99GapMs',
    'framesOut',
    'expectedFrames',
    'burstDroppedFrames',
    'filterDroppedFrames',
    'standingQueueFrames',
  ]),
  runMedia: () => runRtspPullDecodeBenchmark(),
});

module.exports = {SCENARIO};
