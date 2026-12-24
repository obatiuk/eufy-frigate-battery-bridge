// Regression: EufySdkSession.fetchRecordings inherited SDK_HTTP_TIMEOUT_MS (5000ms), aborting ~15s
// ha-eufy-sdk-bridge readDatabase calls silently and burning all 10 backfill query attempts in 50s.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test RT-95: ensure Eufy SDK /recordings queries wait up to 30000ms while /healthz
 * stays at 5000ms, respect explicit timeoutMs overrides, and log a warning when queryRecordings fails.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {flushAsync} = require('../helpers/async');
const {log} = require('../../src/infra/logger');
const {Camera} = require('../../src/domain/camera');
const {EufySdkSession} = require('../../src/adapters/eufy/eufy-sdk/sdk-transport');
const {EufySdkPlatform} = require('../../src/adapters/eufy/eufy-sdk');

/**
 * Builds a minimal Eufy SDK Camera instance for adapter regression checks.
 *
 * @returns {Camera}
 */
function makeDoorbell() {
  return new Camera({
    name: 'front_doorbell',
    title: 'Front Doorbell',
    serial: 'SN0000000161',
    stationSerial: 'SN0000000001',
    mode: 'backfill',
    useRtsp: false,
    backfillEnabled: true,
    backfillOnly: true,
    holdSecs: 30,
    priority: 10,
    rtspUrl: '',
  });
}

describe('RT-95: Eufy SDK recordings query timeout and failure warning', () => {
  it('RT-95: waits past 16s on /recordings up to 30s while /healthz times out at 5s', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let healthAborted = false;
    let recordingsAborted = false;
    let slowRecordingsAborted = false;
    let overrideAborted = false;

    const session = new EufySdkSession({
      wsUrl: 'ws://127.0.0.1:3000/ws',
      fetch: /** @type {any} */ (
        (/** @type {string} */ url, /** @type {{ signal?: AbortSignal }} */ init) =>
          new Promise((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              if (url.endsWith('/healthz')) {
                healthAborted = true;
              } else if (url.endsWith('/SN0000000161')) {
                recordingsAborted = true;
              } else if (url.endsWith('/SN0000000162')) {
                slowRecordingsAborted = true;
              } else if (url.endsWith('/SN0000000163')) {
                overrideAborted = true;
              }
              reject(new Error('aborted'));
            });
            if (url.endsWith('/SN0000000161')) {
              setTimeout(() => {
                resolve({
                  ok: true,
                  status: 200,
                  headers: {get: () => null},
                  text: async () =>
                    JSON.stringify({
                      recordings: [{name: 'clip-1.mp4', cipherId: 7, start: 1766400000, end: 1766400015}],
                    }),
                });
              }, 16_000);
            }
          })
      ),
    });

    try {
      const healthPromise = session.fetchHealth();
      const recPromise = session.fetchRecordings('SN0000000161');
      const slowPromise = session.fetchRecordings('SN0000000162');
      const overridePromise = session.fetchRecordings('SN0000000163', {timeoutMs: 2_000});

      t.mock.timers.tick(2_000);
      await flushAsync(2);
      const overrideRes = await overridePromise;
      assert.equal(overrideAborted, true);
      assert.equal(overrideRes.ok, false);
      assert.equal(overrideRes.errorCode, 'timeout');
      assert.equal(healthAborted, false);
      assert.equal(recordingsAborted, false);

      // At 5.5s, /healthz must time out while /recordings waits for ~15s HomeBase readDatabase calls.
      t.mock.timers.tick(3_500);
      await flushAsync(2);
      const healthRes = await healthPromise;
      assert.equal(healthAborted, true);
      assert.equal(healthRes.ok, false);
      assert.equal(healthRes.errorCode, 'timeout');
      assert.equal(recordingsAborted, false);
      assert.equal(slowRecordingsAborted, false);

      // A recording query completing at 16s must succeed instead of aborting early.
      t.mock.timers.tick(10_500);
      await flushAsync(4);
      const recRes = await recPromise;
      assert.equal(recordingsAborted, false);
      assert.equal(recRes.ok, true);
      assert.equal(recRes.records.length, 1);
      assert.equal(slowRecordingsAborted, false);

      // A hung /recordings call times out cleanly once 30s elapses.
      t.mock.timers.tick(14_000);
      await flushAsync(2);
      const slowRes = await slowPromise;
      assert.equal(slowRecordingsAborted, true);
      assert.equal(slowRes.ok, false);
      assert.equal(slowRes.errorCode, 'timeout');
      assert.equal(slowRes.error, 'request timed out after 30000ms');
    } finally {
      session.stop();
    }
  });

  it('RT-95: logs a warning when EufySdkPlatform.queryRecordings fails', async () => {
    const cam = makeDoorbell();
    const fakeSession = {
      fetchRecordings: async () => ({
        ok: false,
        status: 0,
        error: 'request timed out after 30000ms',
        errorCode: 'timeout',
        records: [],
      }),
      isReady: () => true,
      isInitialTelemetryLoaded: () => true,
      getHttpBaseUrl: () => 'http://127.0.0.1:3000',
      stop() {},
    };
    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (fakeSession),
    });

    /** @type {Array<{scope: unknown, msg: string}>} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (scope, msg) => {
      warnings.push({scope, msg: String(msg)});
    };
    try {
      const res = await platform.queryRecordings(cam, {startDate: '20261224', endDate: '20261225'}, true);
      assert.deepEqual(res, {
        ok: false,
        errorCode: 'timeout',
        detail: 'request timed out after 30000ms',
      });
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].scope, cam);
      assert.equal(warnings[0].msg.includes('request timed out after 30000ms'), true);
    } finally {
      log.warn = origWarn;
      await platform.stop();
    }
  });
});
