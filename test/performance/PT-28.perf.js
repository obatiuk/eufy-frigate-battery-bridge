// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-28: Real ffmpeg resource footprint.
 */
'use strict';

const {DEFAULT_CLIP_DURATION_SEC} = require('./helpers/media-fixtures');
const {runP2pDecodeBenchmark} = require('./helpers/p2p-decode-runner');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-28',
  title: 'Real ffmpeg resource footprint',
  group: 'media',
  kind: 'media',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze(['peakPssMB', 'peakThreads', 'peakVideoThreads', 'cpuSec', 'cpuMs', 'processCount']),
  runMedia: () =>
    runP2pDecodeBenchmark({
      pacing: 'backfill',
      clipDurationSec: DEFAULT_CLIP_DURATION_SEC,
      maxSeconds: DEFAULT_CLIP_DURATION_SEC,
      collectFootprint: true,
    }),
});

module.exports = {SCENARIO};
