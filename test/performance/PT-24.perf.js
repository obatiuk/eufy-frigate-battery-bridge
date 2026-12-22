// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-24: Idle runHousekeepingTick (6 cams, 500ms).
 */
'use strict';

const {createSixCameraTopology} = require('./helpers/fixtures');

const HOUSEKEEPING_STEP_MS = 500;

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-24',
  title: 'Idle runHousekeepingTick (6 cams, 500ms)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 300,
  setup: () => {
    const {buildRealSessionPorts} = require('../helpers/session-ports');
    const {initOrchestrator, resetOrchestratorContext} = require('../../src/session');
    const {runHousekeepingTick, resetHousekeepingErrorState} = require('../../src/session/housekeeping');
    const {cams, bySerial, statusOpts} = createSixCameraTopology({postWake: false});
    initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
    return {
      cams,
      startNow: statusOpts.now,
      runHousekeepingTick,
      resetOrchestratorContext,
      resetHousekeepingErrorState,
    };
  },
  run: (
    /**
     * @type {{
     *   startNow: number,
     *   runHousekeepingTick: typeof import('../../src/session/housekeeping').runHousekeepingTick,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.runHousekeepingTick(ctx.startNow + i * HOUSEKEEPING_STEP_MS);
  },
  teardown: (
    /**
     * @type {{
     *   resetOrchestratorContext: typeof import('../../src/session').resetOrchestratorContext,
     *   resetHousekeepingErrorState:
     *     typeof import('../../src/session/housekeeping').resetHousekeepingErrorState,
     * }}
     */ ctx
  ) => {
    ctx.resetOrchestratorContext();
    ctx.resetHousekeepingErrorState();
  },
});

module.exports = {SCENARIO};
