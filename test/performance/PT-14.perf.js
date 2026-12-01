// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-14: Status card repaint asleep/waking/busy (hud).
 */
'use strict';

const {createIdleCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-14',
  title: 'Status card repaint asleep/waking/busy (hud)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 30,
  iterations: 10,
  setup: () => {
    const {renderCameraCards} = require('../../src/overlay/card-renderer');
    const idle = createIdleCamera({theme: 'hud', initializeAllCardStates: true});
    return {cam: idle.cam, renderCameraCards};
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   renderCameraCards: typeof import('../../src/overlay/card-renderer').renderCameraCards,
     * }}
     */ ctx
  ) => {
    ctx.renderCameraCards(ctx.cam);
  },
});

module.exports = {SCENARIO};
