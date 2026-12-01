// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-04: Live overlay (pebbles).
 */
'use strict';

const {LIVE_TICK_MS, createLiveP2pCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-04',
  title: 'Live overlay (pebbles)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 300,
  setup: () => {
    const {renderLiveFrameWithCard} = require('../../src/overlay/card-renderer');
    const live = createLiveP2pCamera({theme: 'pebbles', withFirstFrame: true});
    return {
      cam: live.cam,
      backdropFrame: live.backdropFrame,
      startNow: live.startNow,
      renderLiveFrameWithCard,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   backdropFrame: Buffer,
     *   startNow: number,
     *   renderLiveFrameWithCard: typeof import('../../src/overlay/card-renderer').renderLiveFrameWithCard,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.renderLiveFrameWithCard(ctx.cam, ctx.backdropFrame, ctx.startNow + i * LIVE_TICK_MS);
  },
});

module.exports = {SCENARIO};
