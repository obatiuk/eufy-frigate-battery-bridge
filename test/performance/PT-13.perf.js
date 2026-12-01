// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-13: Status card repaint asleep/waking/busy (pebbles).
 */
'use strict';

const {createIdleCamera} = require('./harness/fixtures');

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-13',
  title: 'Status card repaint asleep/waking/busy (pebbles)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 40,
  iterations: 30,
  setup: () => {
    const {renderCameraCards} = require('../../src/overlay/card-renderer');
    const idle = createIdleCamera({theme: 'pebbles', initializeAllCardStates: true});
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
