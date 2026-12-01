// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-09: Idle encoder tick 5 fps (pebbles).
 */
'use strict';

const {IDLE_TICK_MS, createIdleCamera} = require('./harness/fixtures');

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-09',
  title: 'Idle encoder tick 5 fps (pebbles)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 300,
  setup: () => {
    const {pushFrameToEncoder} = require('../../src/media/encoder');
    const idle = createIdleCamera({theme: 'pebbles', attachEncoder: true});
    return {
      cam: idle.cam,
      encoderStats: idle.encoderStats,
      startNow: idle.startNow,
      pushFrameToEncoder,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   startNow: number,
     *   pushFrameToEncoder: typeof import('../../src/media/encoder').pushFrameToEncoder,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.pushFrameToEncoder(ctx.cam, ctx.startNow + i * IDLE_TICK_MS);
  },
});

module.exports = {SCENARIO};
