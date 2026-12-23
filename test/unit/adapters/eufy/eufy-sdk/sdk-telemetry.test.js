// Verify: ha-eufy-sdk-bridge telemetry normalization, tracked properties, trigger delegation,
// hybrid direct-RTSP rtspStream write refusal, capability sync, property refresh, and inventory loading.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ha-eufy-sdk-bridge telemetry helpers (src/adapters/eufy/eufy-sdk/sdk-telemetry.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../../helpers/test-env');
const {Camera} = require('../../../../../src/domain/camera');
const {log} = require('../../../../../src/infra/logger');
const {
  SDK_TRACKED_PROPERTY_NAMES,
  isSdkTrackedPropertyEvent,
  resolveSdkEventTrigger,
  normalizeSdkDeviceProperties,
  setSdkCameraProperty,
  applySdkDeviceProperties,
  refreshSdkCameraProperties,
  fetchSdkDevicesInventory,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-telemetry');

/**
 * Creates a Camera instance for SDK telemetry tests.
 *
 * @param {Record<string, unknown>} [overrides={}] - Raw camera config overrides.
 * @returns {Camera}
 */
function makeCamera(overrides = {}) {
  return new Camera({
    serial: 'SN0000000161',
    name: 'yard_sdk_cam',
    station_serial: 'SN0000000030',
    ...overrides,
  });
}

describe('Eufy SDK Telemetry Helpers (src/adapters/eufy/eufy-sdk/sdk-telemetry.js)', () => {
  it('Verify: tracks expected property names and delegates trigger event resolution', () => {
    assert.equal(Object.isFrozen(SDK_TRACKED_PROPERTY_NAMES), true);
    for (const key of [
      'state',
      'battery',
      'batteryLevel',
      'charging',
      'chargingStatus',
      'batteryIsCharging',
      'powerSource',
      'wifiSignalLevel',
      'wifiRssi',
      'temperature',
      'batteryTemperature',
      'rtspStream',
      'rtspStreamUrl',
      'rtspUrl',
      'light',
      'streamingQuality',
      'videoStreamingQuality',
      'powerWorkingMode',
      'motionDetection',
      'soundDetection',
      'cryingDetection',
      'p2pReachable',
      'stationSn',
      'stationSerialNumber',
    ]) {
      assert.equal(isSdkTrackedPropertyEvent(key), true);
    }
    assert.equal(isSdkTrackedPropertyEvent('untrackedProp'), false);
    assert.equal(resolveSdkEventTrigger('motion'), 'motion detected');
    assert.equal(resolveSdkEventTrigger('doorbellPress'), 'rings');
    assert.equal(resolveSdkEventTrigger('ptzNotify'), '');
  });

  it('Verify: normalizeSdkDeviceProperties unwraps {value}, merges inner props, and maps aliases safely', () => {
    assert.deepEqual(normalizeSdkDeviceProperties(null), {});

    const normalized = normalizeSdkDeviceProperties({
      stationSn: 'SN0000000030',
      rtspUrl: 'rtsp://127.0.0.1:554/live0',
      charging: true,
      streamingQuality: 'high',
      battery: 88,
      properties: {
        battery: {value: 92},
        wifiRssi: {value: -61},
        rtspStream: {value: true},
      },
    });
    assert.equal(normalized.stationSerialNumber, 'SN0000000030');
    assert.equal(normalized.rtspStreamUrl, 'rtsp://127.0.0.1:554/live0');
    assert.equal(normalized.batteryIsCharging, true);
    assert.equal(normalized.videoStreamingQuality, 'high');
    assert.equal(normalized.battery, 92);
    assert.equal(normalized.wifiRssi, -61);
    assert.equal(normalized.rtspStream, true);

    const noOverwrite = normalizeSdkDeviceProperties({
      stationSn: 'OLD',
      rtspUrl: 'rtsp://old/live',
      charging: 'unknown',
      props: {
        stationSerialNumber: {value: 'NEW'},
        rtspStreamUrl: {value: 'rtsp://new/live'},
        videoStreamingQuality: 5,
      },
    });
    assert.equal(noOverwrite.stationSerialNumber, 'NEW');
    assert.equal(noOverwrite.rtspStreamUrl, 'rtsp://new/live');
    assert.equal(noOverwrite.videoStreamingQuality, 5);
    assert.equal('batteryIsCharging' in noOverwrite, false);
  });

  it('Verify: setSdkCameraProperty blocks rtspStream on hybrid direct RTSP cams and maps errors', async () => {
    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    let called = 0;

    try {
      const missingProp = await setSdkCameraProperty(
        {
          async call() {
            called += 1;
            return {ok: true, response: {}};
          },
        },
        hybridCam,
        /** @type {any} */ (null)
      );
      assert.equal(called, 0);
      assert.equal(missingProp.ok, false);
      assert.equal(missingProp.errorCode, 'invalid_value');

      const blocked = await setSdkCameraProperty(
        {
          async call() {
            called += 1;
            return {ok: true, response: {}};
          },
        },
        hybridCam,
        {name: 'rtspStream', value: true}
      );
      assert.equal(called, 0);
      assert.equal(Object.isFrozen(blocked), true);
      assert.equal(blocked.ok, false);
      assert.equal(blocked.errorCode, 'not_supported');
      assert.equal(blocked.permanentRejection, true);
      assert.equal(
        warnings.some((line) => line.includes('rtspStream')),
        true
      );

      const blankProp = await setSdkCameraProperty(
        {
          async call() {
            called += 1;
            return {ok: true, response: {}};
          },
        },
        hybridCam,
        {name: '   ', value: 1}
      );
      assert.equal(called, 0);
      assert.equal(blankProp.ok, false);
      assert.equal(blankProp.errorCode, 'invalid_value');

      const okCam = makeCamera();
      /** @type {Array<{cmd: string, params?: Record<string, unknown>}>} */
      const calls = [];
      const okRes = await setSdkCameraProperty(
        {
          /**
           * @param {string} cmd - Command name.
           * @param {Record<string, unknown>} [params] - Command params.
           */
          async call(cmd, params) {
            calls.push({cmd, params});
            return {ok: true, response: {}};
          },
        },
        okCam,
        {name: 'rotationSpeed', value: 3}
      );
      assert.deepEqual(okRes, {ok: true});
      assert.deepEqual(calls, [{cmd: 'device.set', params: {sn: 'SN0000000161', name: 'rotationSpeed', value: 3}}]);

      const invalidValRes = await setSdkCameraProperty(
        {
          async call() {
            return {ok: false, response: {error: 'invalid value'}, error: 'invalid value', errorCode: 'invalid_value'};
          },
        },
        okCam,
        {name: 'rotationSpeed', value: 99}
      );
      assert.equal(invalidValRes.ok, false);
      assert.equal(invalidValRes.errorCode, 'invalid_value');
      assert.equal(invalidValRes.permanentRejection, true);
    } finally {
      log.warn = origWarn;
    }
  });

  it('Verify: applySdkDeviceProperties preserves hybrid direct RTSP isolation while syncing PTZ capabilities', () => {
    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    let sideEffects = 0;
    applySdkDeviceProperties(
      hybridCam,
      {
        capabilities: ['ptz', 'rtsp'],
        presets: [{slot: 0, name: 'Crib'}],
        rtspStream: false,
        rtspUrl: 'rtsp://127.0.0.1:554/should-ignore',
        state: 3,
      },
      {
        fullSync: true,
        onRegisterStation: () => {
          sideEffects += 1;
        },
        onStartRtspDecoder: () => {
          sideEffects += 1;
        },
        onEnsureRtspEnabled: () => {
          sideEffects += 1;
        },
        onOfflineStop: () => {
          sideEffects += 1;
        },
        onSeedOfflineSnapshot: () => {
          sideEffects += 1;
        },
      }
    );

    assert.equal(hybridCam.getPtz().getDiscoveredSupported(), true);
    assert.deepEqual(hybridCam.getPtz().getEffectivePresets(), [{token: '0', name: 'Crib'}]);
    assert.equal(hybridCam.getRtspUrl(), 'rtsp://127.0.0.1:554/direct');
    assert.equal(sideEffects, 0);
  });

  it('Verify: applySdkDeviceProperties discovers RTSP URL, routes callbacks, and delegates rtspStream enable', () => {
    const cam = makeCamera({mode: 'rtsp'});
    /** @type {unknown[]} */
    const stationsSeen = [];
    /** @type {boolean[]} */
    const ensureRtspCalls = [];
    let rendered = 0;
    let pushed = 0;
    let resumed = 0;
    let decoderStarted = 0;

    applySdkDeviceProperties(
      cam,
      {
        stationSn: 'SN0000000030',
        rtspUrl: 'rtsp://127.0.0.1:554/live0',
        rtspStream: false,
        battery: 80,
        state: 1,
        wifiRssi: -60,
      },
      {
        fullSync: true,
        allowCardRebuild: true,
        onRegisterStation: (sn) => stationsSeen.push(sn),
        onStartRtspDecoder: () => {
          decoderStarted += 1;
        },
        onEnsureRtspEnabled: (_c, target) => ensureRtspCalls.push(target),
        onRenderCards: () => {
          rendered += 1;
        },
        onPushFrame: () => {
          pushed += 1;
        },
        onOnlineResume: () => {
          resumed += 1;
        },
      }
    );

    assert.deepEqual(stationsSeen, ['SN0000000030']);
    assert.equal(cam.getRtspUrl(), 'rtsp://127.0.0.1:554/live0');
    assert.equal(decoderStarted >= 0, true);
    assert.deepEqual(ensureRtspCalls, [true]);
    assert.equal(rendered, 1);
    assert.equal(pushed, 1);
    assert.equal(resumed, 1);

    // Blocked RTSP sync skips onEnsureRtspEnabled.
    applySdkDeviceProperties(
      cam,
      {rtspStream: false},
      {
        isRtspSyncBlocked: true,
        onEnsureRtspEnabled: (_c, target) => ensureRtspCalls.push(target),
      }
    );
    assert.deepEqual(ensureRtspCalls, [true]);

    // Offline camera routes to onStopEncoder once initial telemetry exists.
    let stoppedEncoder = 0;
    applySdkDeviceProperties(
      cam,
      {state: 3},
      {
        onStopEncoder: () => {
          stoppedEncoder += 1;
        },
      }
    );
    assert.equal(cam.getTelemetry().isDeviceOffline(), true);
    assert.equal(stoppedEncoder, 1);
  });

  it('Verify: refreshSdkCameraProperties and fetchSdkDevicesInventory apply matched cameras only', async () => {
    const camA = makeCamera({serial: 'SN0000000161', name: 'cam_a'});
    const camB = makeCamera({serial: 'SN0000000214', name: 'cam_b'});
    const bySerial = new Map([
      ['SN0000000161', camA],
      ['SN0000000214', camB],
    ]);

    /** @type {Array<{cmd: string, params?: Record<string, unknown>}>} */
    const refreshCalls = [];
    const refreshOk = await refreshSdkCameraProperties(
      {
        /**
         * @param {string} cmd - Command name.
         * @param {Record<string, unknown>} [params] - Command params.
         */
        async call(cmd, params) {
          refreshCalls.push({cmd, params});
          return {
            ok: true,
            response: {
              device: {
                sn: 'SN0000000161',
                state: {battery: 77, workingMode: 2, recordDuration: 30, recordAutoStop: true},
              },
            },
          };
        },
      },
      camA
    );
    assert.deepEqual(refreshCalls, [{cmd: 'device.state', params: {sn: 'SN0000000161'}}]);
    assert.deepEqual(refreshOk, {ok: true});
    assert.equal(camA.getTelemetry().getBatteryPct(), 77);

    // Flat device payloads remain supported for compatibility with simpler responses.
    const flatOk = await refreshSdkCameraProperties(
      {
        async call() {
          return {ok: true, response: {battery: 82, state: 1}};
        },
      },
      camA
    );
    assert.deepEqual(flatOk, {ok: true});
    assert.equal(camA.getTelemetry().getBatteryPct(), 82);

    const refreshFail = await refreshSdkCameraProperties(
      {
        async call() {
          return {ok: false, response: {error: 'timeout'}, error: 'timeout', errorCode: 'timeout'};
        },
      },
      camA
    );
    assert.equal(refreshFail.ok, false);
    assert.equal(refreshFail.errorCode, 'timeout');

    const invOk = await fetchSdkDevicesInventory(
      {
        async call() {
          return {
            ok: true,
            response: {
              devices: [
                {sn: 'SN0000000161', battery: 65, state: 1},
                {sn: 'SN0000008340', battery: 90, state: 1},
                {sn: '   ', battery: 50},
                null,
                {sn: 'SN0000000214', battery: 45, state: 1, capabilities: ['rtsp', 'doorbell']},
              ],
            },
          };
        },
      },
      bySerial
    );
    assert.deepEqual(invOk, {ok: true, matchedCount: 2});
    assert.equal(camA.getTelemetry().getBatteryPct(), 65);
    assert.equal(camB.getTelemetry().getBatteryPct(), 45);

    const invFail = await fetchSdkDevicesInventory(
      {
        async call() {
          return {ok: false, response: {error: 'ws_closed'}, error: 'ws_closed', errorCode: 'closed'};
        },
      },
      bySerial
    );
    assert.deepEqual(invFail, {ok: false, errorCode: 'closed', detail: 'ws_closed', matchedCount: 0});
  });
});
