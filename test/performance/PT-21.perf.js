// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-21: /api/status + /api/config (6 cams, post-wake).
 */
'use strict';

const {createSixCameraTopology} = require('./harness/fixtures');

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-21',
  title: '/api/status + /api/config (6 cams, post-wake)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 500,
  setup: () => {
    const {buildStatusPayload, buildConfigPayload} = require('../../src/services/api-payloads');
    const {cams, statusOpts} = createSixCameraTopology({postWake: true});
    return {cams, buildStatusPayload, buildConfigPayload, statusOpts};
  },
  run: (
    /**
     * @type {{
     *   cams: import('../../src/domain/camera').Camera[],
     *   buildStatusPayload: typeof import('../../src/services/api-payloads').buildStatusPayload,
     *   buildConfigPayload: typeof import('../../src/services/api-payloads').buildConfigPayload,
     *   statusOpts: ReturnType<typeof createSixCameraTopology>['statusOpts'],
     * }}
     */ ctx
  ) => {
    ctx.buildStatusPayload(ctx.cams, ctx.statusOpts);
    ctx.buildConfigPayload(ctx.cams);
  },
});

module.exports = {SCENARIO};
