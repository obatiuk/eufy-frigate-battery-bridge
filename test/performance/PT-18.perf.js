// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-18: Backfill frame buffering + paced playback.
 */
'use strict';

const {LIVE_TICK_MS, createBackfillCamera} = require('./harness/fixtures');

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-18',
  title: 'Backfill frame buffering + paced playback',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 200,
  iterations: 200,
  extraMetricKeys: Object.freeze(['poolSize']),
  setup: () => {
    const {handleDecodedP2pFrame} = require('../../src/media/decoder');
    const {pushFrameToEncoder} = require('../../src/media/encoder');
    const bf = createBackfillCamera({theme: 'minimal'});
    return {
      cam: bf.cam,
      backdropFrame: bf.backdropFrame,
      encoderStats: bf.encoderStats,
      startNow: bf.startNow,
      handleDecodedP2pFrame,
      pushFrameToEncoder,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   backdropFrame: Buffer,
     *   startNow: number,
     *   handleDecodedP2pFrame: typeof import('../../src/media/decoder').handleDecodedP2pFrame,
     *   pushFrameToEncoder: typeof import('../../src/media/encoder').pushFrameToEncoder,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    const now = ctx.startNow + (i + 1) * LIVE_TICK_MS;
    ctx.handleDecodedP2pFrame(ctx.cam, ctx.backdropFrame, now);
    ctx.pushFrameToEncoder(ctx.cam, now);
  },
  collectExtraMetrics: (/** @type {{ cam: import('../../src/domain/camera').Camera }} */ ctx) => ({
    poolSize: ctx.cam.getFrames().getDownloadFramePoolCount(),
  }),
});

module.exports = {SCENARIO};
