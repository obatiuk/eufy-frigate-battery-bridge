// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-06: Idle dynamic hud overlay.
 */
'use strict';

const {IDLE_TICK_MS, createIdleCamera} = require('./harness/fixtures');

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-06',
  title: 'Idle dynamic hud overlay',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 100,
  iterations: 20,
  setup: () => {
    const {renderLiveFrameWithCard} = require('../../src/overlay/card-renderer');
    const idle = createIdleCamera({theme: 'hud', attachEncoder: true});
    return {
      cam: idle.cam,
      asleepBuf: idle.cam.getAsleepCardBuffer(),
      startNow: idle.startNow,
      renderLiveFrameWithCard,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   asleepBuf: Uint8Array,
     *   startNow: number,
     *   renderLiveFrameWithCard: typeof import('../../src/overlay/card-renderer').renderLiveFrameWithCard,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.renderLiveFrameWithCard(ctx.cam, ctx.asleepBuf, ctx.startNow + i * IDLE_TICK_MS);
  },
});

module.exports = {SCENARIO};
