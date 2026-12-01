// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-15: HUD model build (cam.buildDebugHud).
 */
'use strict';

const {IDLE_TICK_MS, createLiveP2pCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-15',
  title: 'HUD model build (cam.buildDebugHud)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 300,
  setup: () => {
    const live = createLiveP2pCamera({theme: 'hud', withFirstFrame: true});
    return {cam: live.cam, startNow: live.startNow};
  },
  run: (
    /** @type {{ cam: import('../../src/domain/camera').Camera, startNow: number }} */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.cam.buildDebugHud(ctx.startNow + i * IDLE_TICK_MS);
  },
});

module.exports = {SCENARIO};
