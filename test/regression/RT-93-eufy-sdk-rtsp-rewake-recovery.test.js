// Regression: Eufy SDK HomeBase RTSP re-wake short-circuited on cached rtspUrl instead of
// cycling rtspStream and refreshing device.rtspUrl on retry and wake timeout.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression tests for RT-93: eufy-sdk HomeBase RTSP re-wake/retry recovery and retry log wording.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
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
    setReady(/** @type {boolean} */ value) {
      ready = value;
    },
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

describe('RT-93: eufy-sdk HomeBase RTSP re-wake and retry recovery', () => {
  it('RT-93: cycles rtspStream (false -> true) and refreshes device.rtspUrl on retry 1 and wake timeout', async () => {
    const cam = makeCamera();
    cam.updateDiscoveredRtspConfig('SN0000000030', 'rtsp://127.0.0.1:554/live1', true);
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      rtspToggleSettleMs: 1,
    });
    const attempt = makeAttempt(true);

    // Move session into mid-session re-wake retry 1 (matching housekeeping retry transition).
    const startMs = 10000;
    cam.beginSession('rtsp', startMs, false);
    cam.markRtspFrameReceived(startMs + 100);
    cam.beginRtspRewake(startMs + 4000, 20000);
    const retryCheck = cam.getSession().evaluateRtspHealth(startMs + 15000);
    assert.equal(retryCheck.action, 'retry');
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
    assert.equal(cam.getRtspUrl(), 'rtsp://127.0.0.1:554/live1-refreshed');

    // startRtspStream on retry refreshes device.rtspUrl instead of returning stale cached URL.
    session.calls.length = 0;
    const startRes = await platform.startRtspStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(startRes, {ok: true});
    assert.deepEqual(
      session.calls.map((c) => c.cmd),
      ['device.rtspUrl']
    );

    // stopRtspStream on error/rtsp-wake-timeout cycles rtspStream (false -> true) and refreshes URL.
    session.calls.length = 0;
    const timeoutStop = await platform.stopRtspStream(cam, 'error/rtsp-wake-timeout');
    assert.deepEqual(timeoutStop, {ok: true});
    assert.deepEqual(
      session.calls.map((c) => [c.cmd, c.params]),
      [
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
        ['device.rtspUrl', {sn: 'SN0000000161'}],
      ]
    );

    // Normal stopRtspStream stays a no-op.
    session.calls.length = 0;
    assert.deepEqual(await platform.stopRtspStream(cam, 'idle'), {ok: true});
    assert.equal(session.calls.length, 0);
  });

  it('RT-93: always re-enables rtspStream if attempt cancels mid-toggle and blocks racing auto-enable', async () => {
    const cam = makeCamera();
    cam.updateDiscoveredRtspConfig('SN0000000030', 'rtsp://127.0.0.1:554/live1', true);
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      rtspToggleSettleMs: 15,
    });
    const attempt = makeAttempt(true);
    cam.beginSession('rtsp', 1000, false);
    cam.getSession().evaluateRtspHealth(12000);
    assert.equal(cam.getSession().getRestartCount(), 1);

    // While toggle is in settle pause after rtspStream=false, propertyChanged(false) must not race.
    session.setHandler(async (cmd, params) => {
      if (cmd === 'device.set' && params && params.value === false) {
        queueMicrotask(() => {
          platform.handleSdkEvent('propertyChanged', {sn: 'SN0000000161', name: 'rtspStream', value: false});
          attempt.cancel();
        });
      }
      return cmd === 'device.rtspUrl'
        ? {ok: true, response: {rtspUrl: 'rtsp://127.0.0.1:554/live1'}}
        : {ok: true, response: {}};
    });
    await platform.prepareRtspWake(cam, /** @type {any} */ (attempt));
    await flushAsync(4);
    assert.deepEqual(
      session.calls.map((c) => [c.cmd, c.params]),
      [
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: false}],
        ['device.set', {sn: 'SN0000000161', name: 'rtspStream', value: true}],
      ]
    );
  });

  it('RT-93: hybrid direct RTSP cameras never toggle rtspStream on retry or wake timeout', async () => {
    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({
      cams: [hybridCam],
      session: /** @type {any} */ (session),
      rtspToggleSettleMs: 1,
    });
    const attempt = makeAttempt(true);
    hybridCam.beginSession('rtsp', 1000, false);
    await platform.prepareRtspWake(hybridCam, /** @type {any} */ (attempt));
    await platform.stopRtspStream(hybridCam, 'error/rtsp-wake-timeout');
    assert.equal(session.calls.length, 0);
  });

  it('RT-93: evaluateRtspHealth accepts adapter-specific retryAction text', () => {
    const cam = makeCamera();
    cam.beginSession('rtsp', 1000, false);
    const out = cam.getSession().evaluateRtspHealth(12000, {
      retryAction: 'cycling rtspStream and refreshing RTSP URL',
    });
    assert.equal(out.action, 'retry');
    assert.equal(out.logMsg.includes('cycling rtspStream and refreshing RTSP URL'), true);
    assert.equal(out.logMsg.includes('start_rtsp_livestream'), false);
  });
});
