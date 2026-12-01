// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-01: Cold module load + retained heap.
 */
'use strict';

const path = require('node:path');
const v8 = require('node:v8');
const {runGcTwice} = require('./helpers/measure');

const SRC_DIR = path.resolve(__dirname, '..', '..', 'src');
const BYTES_PER_KB = 1024;
const NS_PER_MS = 1_000_000;
const TWO_DECIMALS = 2;

const CORE_STARTUP_MODULES = Object.freeze([
  'config',
  'domain/camera',
  'overlay/card-renderer',
  'media/encoder',
  'media/decoder',
  'services/api-payloads',
  'services/stream-orchestrator',
  'services/http-server',
  'services/eufy-client',
]);

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-01',
  title: 'Cold module load + retained heap',
  group: 'startup',
  kind: 'startup',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze(['loadMs', 'heapUsedKB', 'oldSpaceKB', 'codeSpaceKB']),
  runStartup: () => {
    const t0 = process.hrtime.bigint();
    for (const relModule of CORE_STARTUP_MODULES) {
      require(path.join(SRC_DIR, relModule));
    }
    const t1 = process.hrtime.bigint();
    const loadMs = Number((Number(t1 - t0) / NS_PER_MS).toFixed(TWO_DECIMALS));
    runGcTwice(global.gc);
    const spaces = v8.getHeapSpaceStatistics();
    const oldSpace = spaces.find((s) => s.space_name === 'old_space');
    const codeSpace = spaces.find((s) => s.space_name === 'code_space');
    return {
      loadMs,
      heapUsedKB: Math.round(process.memoryUsage().heapUsed / BYTES_PER_KB),
      oldSpaceKB: Math.round((oldSpace ? oldSpace.space_used_size : 0) / BYTES_PER_KB),
      codeSpaceKB: Math.round((codeSpace ? codeSpace.space_used_size : 0) / BYTES_PER_KB),
    };
  },
});

module.exports = {SCENARIO};
