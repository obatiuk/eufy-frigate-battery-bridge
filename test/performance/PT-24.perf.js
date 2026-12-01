// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-24: Idle runHousekeepingTick (6 cams, 500ms).
 */
'use strict';

const {createSixCameraTopology} = require('./harness/fixtures');

const HOUSEKEEPING_STEP_MS = 500;

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-24',
  title: 'Idle runHousekeepingTick (6 cams, 500ms)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 300,
  setup: () => {
    const {initOrchestrator, resetOrchestratorContext} = require('../../src/services/stream-orchestrator');
    const {runHousekeepingTick, resetHousekeepingErrorState} = require('../../src/services/orchestrator/housekeeping');
    const {cams, bySerial, statusOpts} = createSixCameraTopology({postWake: false});
    initOrchestrator(cams, bySerial, () => false);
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
     *   runHousekeepingTick: typeof import('../../src/services/orchestrator/housekeeping').runHousekeepingTick,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.runHousekeepingTick(ctx.startNow + i * HOUSEKEEPING_STEP_MS);
  },
  teardown: (
    /**
     * @type {{
     *   resetOrchestratorContext: typeof import('../../src/services/stream-orchestrator').resetOrchestratorContext,
     *   resetHousekeepingErrorState:
     *     typeof import('../../src/services/orchestrator/housekeeping').resetHousekeepingErrorState,
     * }}
     */ ctx
  ) => {
    ctx.resetOrchestratorContext();
    ctx.resetHousekeepingErrorState();
  },
});

module.exports = {SCENARIO};
