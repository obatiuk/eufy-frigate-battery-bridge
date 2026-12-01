// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-26: Real ffmpeg backfill-paced P2P decode.
 */
'use strict';

const {DEFAULT_CLIP_DURATION_SEC} = require('./helpers/media-fixtures');
const {runP2pDecodeBenchmark} = require('./helpers/p2p-decode-runner');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-26',
  title: 'Real ffmpeg backfill-paced P2P decode',
  group: 'media',
  kind: 'media',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze([
    'firstFrameMs',
    'firstPcmMs',
    'maxGapMs',
    'p99GapMs',
    'framesOut',
    'framesBeforeEof',
    'eofTailMs',
    'pcmBytes',
    'expectedPcmBytes',
  ]),
  runMedia: () =>
    runP2pDecodeBenchmark({
      pacing: 'backfill',
      clipDurationSec: DEFAULT_CLIP_DURATION_SEC,
      maxSeconds: DEFAULT_CLIP_DURATION_SEC,
      collectFootprint: false,
    }),
});

module.exports = {SCENARIO};
