// Regression: Eufy SDK HomeBase RTSP initial wakes and mid-session re-wakes skipped cycling rtspStream
// until the 10s retry watchdog fired, adding ~10s of avoidable 404 Stream Not Found delay on every wake.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression tests for RT-96: eufy-sdk attempt-0 rtspStream cycle and per-wave retry deduplication.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Camera} = require('../../src/domain/camera');
const {EufySdkPlatform} = require('../../src/adapters/eufy/eufy-sdk');

/**
 * Creates a Camera instance configured for HomeBase RTSP or hybrid direct RTSP.
 *
 * @param {Record<string, unknown>} [overrides={}] - Camera config overrides.
 * @returns {Camera}
 */
function makeCamera(overrides = {}) {
  return new Camera({
    serial: 'SN0000000161',
    name: 'storage_sdk_cam',
    station_serial: 'SN0000000030',
    mode: 'rtsp',
    ...overrides,
  });
}

/**
 * Creates a mutable SessionAttempt stub.
 *
 * @param {boolean} [current=true] - Initial currency flag.
 */
function makeAttempt(current = true) {
  let active = current;
  return {
    isCurrent: () => active,
    cancel: () => {
      active = false;
    },
  };
}

/**
 * Creates a fake EufySdkSession recording all RPCs in order.
 */
function makeFakeSession() {
  /** @type {Array<{cmd: string, params?: Record<string, unknown>, opts?: {timeoutMs?: number}}>} */
  const calls = [];
  let ready = true;
  /** @type {(cmd: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} */
  let handler = async (cmd) =>
    cmd === 'device.rtspUrl'
      ? {ok: true, response: {rtspUrl: 'rtsp://127.0.0.1:554/live1-refreshed'}}
      : {ok: true, response: {}};
  return {
    calls,
    setHandler(/** @type {(cmd: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} */ fn) {
      handler = fn;
    },
    connect() {
      ready = true;
    },
    stop() {
      ready = false;
    },
    isReady: () => ready,
    isInitialTelemetryLoaded: () => true,
    isSettledForEvents: () => true,
    canRunStartupProbeNow: () => true,
    getHttpBaseUrl: () => 'http://127.0.0.1:3000',
    fetchRecordings: async () => ({ok: true, status: 200, records: []}),
    /**
     * @param {string} cmd - RPC command name.
     * @param {Record<string, unknown>} [params] - Optional RPC parameters.
     * @param {{timeoutMs?: number}} [opts] - Optional call options.
     */
    async call(cmd, params, opts) {
      calls.push({cmd, params, opts});
      return handler(cmd, params);
    },
  };
}

describe('RT-96: eufy-sdk attempt-0 rtspStream cycle on HomeBase RTSP wakes', () => {
  it(
    'RT-96: cycles rtspStream on attempt 0 once, skips re-cycling on retry 1, ' + 'and cycles again on re-wake',
    async () => {
      const cam = makeCamera();
      cam.updateDiscoveredRtspConfig('SN0000000030', 'rtsp://127.0.0.1:554/live1', true);
      const session = makeFakeSession();
      const platform = new EufySdkPlatform({
        cams: [cam],
        session: /** @type {any} */ (session),
        rtspToggleSettleMs: 1,
      });
      const attempt = makeAttempt(true);

      // Initial wake (session 1, rewake 0, restart 0): prepareRtspWake is a no-op; startRtspStream cycles once.
      const startMs = 10000;
      cam.beginSession('rtsp', startMs, false);
      await platform.prepareRtspWake(cam, /** @type {any} */ (attempt));
      assert.equal(session.calls.length, 0);

      const startRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
      assert.deepEqual(startRes, {ok: true});
      assert.deepEqual(
        session.calls.map((c) => [c.cmd, c.params]),
        [
          ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
          ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
          ['device.rtspUrl', {sn: 'SN0000000161'}],
        ]
      );
      assert.equal(cam.getRtspUrl(), 'rtsp://127.0.0.1:554/live1-refreshed');

      // Retry 1 in the same wave (10s later) must not re-cycle rtspStream and interrupt a 12s HomeBase wake.
      session.calls.length = 0;
      const retryCheck = cam.getSession().evaluateRtspHealth(startMs + 11000);
      assert.equal(retryCheck.action, 'retry');
      assert.equal(cam.getSession().getRestartCount(), 1);

      await platform.prepareRtspWake(cam, /** @type {any} */ (attempt));
      assert.equal(session.calls.length, 0);
      const retryStartRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
      assert.deepEqual(retryStartRes, {ok: true});
      assert.deepEqual(
        session.calls.map((c) => c.cmd),
        ['device.rtspUrl']
      );

      // Mid-session drop -> new re-wake wave (rewake 1, restart 0): attempt 0 cycles rtspStream again.
      session.calls.length = 0;
      cam.markRtspFrameReceived(startMs + 12000);
      cam.beginRtspRewake(startMs + 20000, 20000);
      const rewakeRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
      assert.deepEqual(rewakeRes, {ok: true});
      assert.deepEqual(
        session.calls.map((c) => [c.cmd, c.params]),
        [
          ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
          ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
          ['device.rtspUrl', {sn: 'SN0000000161'}],
        ]
      );
    }
  );

  it('RT-96: clears wave dedupe when attempt 0 URL refresh fails so retry 1 can re-cycle', async () => {
    const cam = makeCamera();
    cam.updateDiscoveredRtspConfig('SN0000000030', 'rtsp://127.0.0.1:554/live1', true);
    const session = makeFakeSession();
    let urlCalls = 0;
    session.setHandler(async (cmd) => {
      if (cmd === 'device.rtspUrl') {
        urlCalls += 1;
        return urlCalls === 1
          ? {ok: true, response: {rtspUrl: null}}
          : {ok: true, response: {rtspUrl: 'rtsp://127.0.0.1:554/live1-recovered'}};
      }
      return {ok: true, response: {}};
    });
    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      rtspToggleSettleMs: 1,
    });
    const attempt = makeAttempt(true);

    const startMs = 10000;
    cam.beginSession('rtsp', startMs, false);
    const firstRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.errorCode, 'failed');

    session.calls.length = 0;
    cam.getSession().evaluateRtspHealth(startMs + 11000);
    assert.equal(cam.getSession().getRestartCount(), 1);
    await platform.prepareRtspWake(cam, /** @type {any} */ (attempt));
    assert.deepEqual(
      session.calls.map((c) => [c.cmd, c.params]),
      [
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
        ['device.rtspUrl', {sn: 'SN0000000161'}],
      ]
    );
    assert.equal(cam.getRtspUrl(), 'rtsp://127.0.0.1:554/live1-recovered');
  });

  it('RT-96: re-enables rtspStream when attempt cancels mid-settle and never touches hybrid cameras', async () => {
    const cam = makeCamera();
    cam.updateDiscoveredRtspConfig('SN0000000030', 'rtsp://127.0.0.1:554/live1', true);
    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    const session = makeFakeSession();
    const attempt = makeAttempt(true);
    session.setHandler(async (cmd, params) => {
      if (cmd === 'device.set' && params && params.value === false) {
        queueMicrotask(() => attempt.cancel());
      }
      return cmd === 'device.rtspUrl'
        ? {ok: true, response: {rtspUrl: 'rtsp://127.0.0.1:554/live1'}}
        : {ok: true, response: {}};
    });
    const platform = new EufySdkPlatform({
      cams: [cam, hybridCam],
      session: /** @type {any} */ (session),
      rtspToggleSettleMs: 15,
    });

    cam.beginSession('rtsp', 1000, false);
    const cancelledRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(cancelledRes, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});
    assert.deepEqual(
      session.calls.map((c) => [c.cmd, c.params]),
      [
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
      ]
    );

    session.calls.length = 0;
    hybridCam.beginSession('rtsp', 1000, false);
    const hybridRes = await platform.startRtspStream(hybridCam, /** @type {any} */ (makeAttempt(true)));
    assert.equal(hybridRes.ok, false);
    assert.equal(hybridRes.errorCode, 'not_supported');
    assert.equal(session.calls.length, 0);
  });
});
