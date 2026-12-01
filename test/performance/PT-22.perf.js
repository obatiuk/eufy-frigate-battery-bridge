// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-22: Partial property changed (wifiRssi).
 */
'use strict';

const {createIdleCamera} = require('./helpers/fixtures');

const TELEMETRY_STEP_MS = 1_000;
const BASE_WIFI_RSSI = -60;
const WIFI_RSSI_STEP_MASK = 3;

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-22',
  title: 'Partial property changed (wifiRssi)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 500,
  setup: () => {
    const idle = createIdleCamera({theme: 'minimal', attachEncoder: true});
    return {cam: idle.cam, startNow: idle.startNow};
  },
  run: (
    /** @type {{ cam: import('../../src/domain/camera').Camera, startNow: number }} */ ctx,
    /** @type {number} */ i
  ) => {
    ctx.cam.applyTelemetryProperties(
      {wifiRssi: BASE_WIFI_RSSI - (i & WIFI_RSSI_STEP_MASK)},
      false,
      ctx.startNow + i * TELEMETRY_STEP_MS
    );
  },
});

module.exports = {SCENARIO};
