// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-12: Status card repaint asleep/waking/busy (glance).
 */
'use strict';

const {createIdleCamera} = require('./helpers/fixtures');

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-12',
  title: 'Status card repaint asleep/waking/busy (glance)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 40,
  iterations: 30,
  setup: () => {
    const {renderCameraCards} = require('../../src/overlay/card-renderer');
    const idle = createIdleCamera({theme: 'glance', initializeAllCardStates: true});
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
