// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-10: Idle encoder tick 5 fps (hud).
 */
'use strict';

const {IDLE_TICK_MS, createIdleCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-10',
  title: 'Idle encoder tick 5 fps (hud)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 100,
  iterations: 20,
  setup: () => {
    const {pushFrameToEncoder} = require('../../src/media/encoder');
    const idle = createIdleCamera({theme: 'hud', attachEncoder: true});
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
