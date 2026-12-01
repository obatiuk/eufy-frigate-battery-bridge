// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-17: Decoded live P2P frame ingest.
 */
'use strict';

const {LIVE_TICK_MS, createLiveP2pCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-17',
  title: 'Decoded live P2P frame ingest',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 200,
  iterations: 200,
  setup: () => {
    const {handleDecodedP2pFrame} = require('../../src/media/decoder');
    const live = createLiveP2pCamera({theme: 'minimal', withFirstFrame: false});
    live.cam.markP2pVideoPacketReceived(live.startNow);
    return {
      cam: live.cam,
      backdropFrame: live.backdropFrame,
      encoderStats: live.encoderStats,
      startNow: live.startNow,
      handleDecodedP2pFrame,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   backdropFrame: Buffer,
     *   startNow: number,
     *   handleDecodedP2pFrame: typeof import('../../src/media/decoder').handleDecodedP2pFrame,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.handleDecodedP2pFrame(ctx.cam, ctx.backdropFrame, ctx.startNow + i * LIVE_TICK_MS);
  },
});

module.exports = {SCENARIO};
