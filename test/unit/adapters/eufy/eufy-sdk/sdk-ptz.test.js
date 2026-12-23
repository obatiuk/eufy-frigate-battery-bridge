// Verify: ha-eufy-sdk-bridge PTZ capability discovery, preset list parsing, fast-ACK step dispatch
// with benign command 1700 timeout suppression, preset recall, disabled save/delete, and calibration.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ha-eufy-sdk-bridge PTZ controls (src/adapters/eufy/eufy-sdk/sdk-ptz.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../../helpers/test-env');
const {flushAsync} = require('../../../../helpers/async');
const {Camera} = require('../../../../../src/domain/camera');
const {log} = require('../../../../../src/infra/logger');
const {
  SDK_PTZ_STEP_ACK_WAIT_MS,
  SDK_PTZ_STEP_RPC_TIMEOUT_MS,
  MIN_SDK_PRESET_SLOT,
  MAX_SDK_PRESET_SLOT,
  parseSdkPresetList,
  discoverSdkPtzCapabilities,
  syncSdkPtzCapabilities,
  sdkPtzListPresets,
  sdkPtzMove,
  sdkPtzGotoPreset,
  sdkPtzSavePreset,
  sdkPtzDeletePreset,
  sdkPtzCalibrate,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-ptz');

/**
 * Creates a Camera instance with explicit optional serial/rtsp_url for PTZ tests.
 *
 * @param {Record<string, unknown>} [overrides={}] - Raw camera config overrides.
 * @returns {Camera}
 */
function makeCamera(overrides = {}) {
  return new Camera({
    serial: 'SN0000000352',
    name: 'nursery_ptz',
    station_serial: 'SN0000000352',
    ...overrides,
  });
}

describe('Eufy SDK PTZ Controls (src/adapters/eufy/eufy-sdk/sdk-ptz.js)', () => {
  it('Verify: exports expected PTZ timing and preset slot constants', () => {
    assert.equal(SDK_PTZ_STEP_ACK_WAIT_MS, 250);
    assert.equal(SDK_PTZ_STEP_RPC_TIMEOUT_MS, 35_000);
    assert.equal(MIN_SDK_PRESET_SLOT, 0);
    assert.equal(MAX_SDK_PRESET_SLOT, 9);
  });

  it('Verify: parseSdkPresetList parses nested shapes, validates slots 0..9, deduplicates, and freezes', () => {
    assert.equal(parseSdkPresetList(null), undefined);
    assert.equal(parseSdkPresetList({}), undefined);
    assert.equal(parseSdkPresetList([]), undefined);
    assert.equal(parseSdkPresetList([10, -1, 'bad', {slot: 12}]), undefined);

    const fromArray = parseSdkPresetList([0, '2', {slot: 2, name: 'Duplicate'}, {index: 3, label: ' Crib '}]);
    assert.equal(Object.isFrozen(fromArray), true);
    assert.deepEqual(fromArray, [
      {token: '0', name: 'Preset 0'},
      {token: '2', name: 'Preset 2'},
      {token: '3', name: 'Crib'},
    ]);
    assert.equal(fromArray && Object.isFrozen(fromArray[0]), true);

    assert.deepEqual(parseSdkPresetList({presets: [{position: 1, name: 'Door'}]}), [{token: '1', name: 'Door'}]);
    assert.deepEqual(parseSdkPresetList({slots: [4, 9]}), [
      {token: '4', name: 'Preset 4'},
      {token: '9', name: 'Preset 9'},
    ]);
    assert.deepEqual(parseSdkPresetList({result: [{id: 5, name: 'Window'}]}), [{token: '5', name: 'Window'}]);
    assert.deepEqual(parseSdkPresetList({result: {presets: [{token: '6', name: 'Chair'}]}}), [
      {token: '6', name: 'Chair'},
    ]);
    assert.deepEqual(parseSdkPresetList({result: {slots: [7]}}), [{token: '7', name: 'Preset 7'}]);
  });

  it('Verify: discoverSdkPtzCapabilities and syncSdkPtzCapabilities apply authoritative flags safely', () => {
    const emptyCaps = discoverSdkPtzCapabilities({});
    assert.equal(emptyCaps.supported, undefined);
    assert.equal(emptyCaps.canSavePresets, false);
    assert.equal(emptyCaps.canCalibrate, false);

    const noPtzCaps = discoverSdkPtzCapabilities({capabilities: ['rtsp', 'battery']});
    assert.equal(noPtzCaps.supported, false);
    assert.equal(noPtzCaps.authoritative, true);
    assert.equal(noPtzCaps.canSavePresets, false);
    assert.equal(noPtzCaps.canCalibrate, false);

    const ptzCaps = discoverSdkPtzCapabilities({
      capabilities: ['ptz', 'rtsp'],
      presets: [{slot: 0, name: 'Home'}],
    });
    assert.equal(ptzCaps.supported, true);
    assert.equal(ptzCaps.authoritative, true);
    assert.equal(ptzCaps.canSavePresets, true);
    assert.equal(ptzCaps.canCalibrate, false);
    assert.deepEqual(ptzCaps.presets, [{token: '0', name: 'Home'}]);

    const cam = makeCamera();
    syncSdkPtzCapabilities(cam, {capabilities: ['ptz', 'rtsp'], presets: [{slot: 0, name: 'Home'}]});
    assert.equal(cam.getPtz().getDiscoveredSupported(), true);
    assert.equal(cam.getPtz().canSavePresets(), true);
    assert.deepEqual(cam.getPtz().getEffectivePresets(), [{token: '0', name: 'Home'}]);

    syncSdkPtzCapabilities(cam, {capabilities: ['rtsp']});
    assert.equal(cam.getPtz().getDiscoveredSupported(), false);
    assert.equal(cam.getPtz().canSavePresets(), false);
  });

  it('Verify: sdkPtzListPresets fetches preset.list, updates camera presets, and normalizes failures', async () => {
    const cam = makeCamera();
    /** @type {Array<{cmd: string, params?: Record<string, unknown>}>} */
    const calls = [];
    const okSession = {
      /**
       * @param {string} cmd - Command name.
       * @param {Record<string, unknown>} [params] - Command params.
       */
      async call(cmd, params) {
        calls.push({cmd, params});
        return {
          ok: true,
          response: {
            presets: [
              {slot: 0, name: 'Crib'},
              {slot: 1, name: 'Door'},
            ],
          },
        };
      },
    };
    const res = await sdkPtzListPresets(okSession, cam);
    assert.equal(Object.isFrozen(res), true);
    assert.deepEqual(calls, [{cmd: 'device.action', params: {sn: 'SN0000000352', action: 'preset.list'}}]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.presets, [
      {token: '0', name: 'Crib'},
      {token: '1', name: 'Door'},
    ]);
    assert.deepEqual(cam.getPtz().getEffectivePresets(), [
      {token: '0', name: 'Crib'},
      {token: '1', name: 'Door'},
    ]);

    const failSession = {
      async call() {
        return {ok: false, response: {error: 'not supported'}, error: 'not supported'};
      },
    };
    const failRes = await sdkPtzListPresets(failSession, cam);
    assert.equal(Object.isFrozen(failRes), true);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.errorCode, 'not_supported');
    assert.equal(failRes.permanentRejection, true);
    assert.deepEqual(failRes.presets, []);
  });

  it('Verify: sdkPtzMove validates direction, fast-ACKs slow calls, and suppresses benign 1700 timeout', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const cam = makeCamera();
    /** @type {string[]} */
    const debugLogs = [];
    /** @type {string[]} */
    const warnLogs = [];
    const origDebug = log.debug;
    const origWarn = log.warn;
    log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));
    log.warn = (_scope, ...args) => warnLogs.push(args.join(' '));

    try {
      let called = 0;
      const missingMoveRes = await sdkPtzMove(
        {
          async call() {
            called += 1;
            return {ok: true, response: {}};
          },
        },
        cam,
        /** @type {any} */ (null)
      );
      assert.equal(called, 0);
      assert.equal(missingMoveRes.ok, false);
      assert.equal(missingMoveRes.errorCode, 'invalid_value');

      const invalidRes = await sdkPtzMove(
        {
          async call() {
            called += 1;
            return {ok: true, response: {}};
          },
        },
        cam,
        {direction: 'diagonal'}
      );
      assert.equal(called, 0);
      assert.equal(invalidRes.ok, false);
      assert.equal(invalidRes.errorCode, 'invalid_value');

      // Case 1: fast RPC success before ackWaitMs.
      /** @type {Array<{cmd: string, params?: Record<string, unknown>, opts?: {timeoutMs?: number}}>} */
      const seen = [];
      const fastOk = await sdkPtzMove(
        {
          async call(cmd, params, opts) {
            seen.push({cmd, params, opts});
            return {ok: true, response: {}};
          },
        },
        cam,
        {direction: 'left'}
      );
      assert.deepEqual(fastOk, {ok: true});
      assert.deepEqual(seen[0], {
        cmd: 'device.action',
        params: {sn: 'SN0000000352', action: 'left'},
        opts: {timeoutMs: SDK_PTZ_STEP_RPC_TIMEOUT_MS},
      });

      // Case 2: fast benign command 1700 timeout resolves ok: true and logs debug.
      const benignErr = 'CommandResultError: SN0000000352 did not answer command 1700 within 30000ms';
      const fastBenign = await sdkPtzMove(
        {
          async call() {
            return {ok: false, response: {error: benignErr}, error: benignErr, errorCode: 'timeout'};
          },
        },
        cam,
        {direction: 'right'}
      );
      assert.deepEqual(fastBenign, {ok: true});
      assert.equal(
        debugLogs.some((line) => line.includes('command 1700')),
        true
      );

      // Case 3: fast non-benign error returns ok: false.
      const fastFail = await sdkPtzMove(
        {
          async call() {
            return {ok: false, response: {error: 'driver offline'}, error: 'driver offline'};
          },
        },
        cam,
        {direction: 'up'}
      );
      assert.equal(fastFail.ok, false);
      assert.equal(fastFail.errorCode, 'driver_offline');

      // Case 4: slow RPC resolves ok: true at ackWaitMs; background benign timeout logs debug only.
      /** @type {(res: {ok: boolean, response: Record<string, unknown>, error?: string}) => void} */
      let finishSlow = () => {};
      const slowPromise = sdkPtzMove(
        {
          call: () =>
            new Promise((resolve) => {
              finishSlow = resolve;
            }),
        },
        cam,
        {direction: 'down'}
      );
      t.mock.timers.tick(SDK_PTZ_STEP_ACK_WAIT_MS);
      const slowRes = await slowPromise;
      assert.deepEqual(slowRes, {ok: true});
      finishSlow({ok: false, response: {error: benignErr}, error: benignErr});
      await flushAsync(2);
      assert.equal(warnLogs.length, 0);

      // Case 5: slow RPC with non-benign error logs warn after fast ACK without throwing.
      /** @type {(res: {ok: boolean, response: Record<string, unknown>, error?: string}) => void} */
      let finishWarn = () => {};
      const warnPromise = sdkPtzMove(
        {
          call: () =>
            new Promise((resolve) => {
              finishWarn = resolve;
            }),
        },
        cam,
        {direction: 'left', ackWaitMs: 100}
      );
      t.mock.timers.tick(100);
      assert.deepEqual(await warnPromise, {ok: true});
      finishWarn({ok: false, response: {error: 'motor fault'}, error: 'motor fault'});
      await flushAsync(2);
      assert.equal(
        warnLogs.some((line) => line.includes('motor fault')),
        true
      );
    } finally {
      log.debug = origDebug;
      log.warn = origWarn;
    }
  });

  it('Verify: sdkPtzGotoPreset, save, delete use positional args and calibrate returns not_supported', async () => {
    const cam = makeCamera();
    /** @type {Array<{cmd: string, params?: Record<string, unknown>}>} */
    const calls = [];
    const session = {
      /**
       * @param {string} cmd - Command name.
       * @param {Record<string, unknown>} [params] - Command params.
       */
      async call(cmd, params) {
        calls.push({cmd, params});
        return {ok: true, response: {}};
      },
    };

    const gotoOk = await sdkPtzGotoPreset(session, cam, '0');
    assert.deepEqual(gotoOk, {ok: true});
    assert.deepEqual(calls[0], {
      cmd: 'device.action',
      params: {sn: 'SN0000000352', action: 'preset.goto', args: [0]},
    });

    const calViaGoto = await sdkPtzGotoPreset(session, cam, 'calibrate');
    assert.equal(calViaGoto.ok, false);
    assert.equal(calViaGoto.errorCode, 'not_supported');
    assert.equal(calViaGoto.permanentRejection, true);

    const rotOk = await sdkPtzGotoPreset(session, cam, 'rotate360');
    assert.deepEqual(rotOk, {ok: true});
    assert.deepEqual(calls[1], {cmd: 'device.action', params: {sn: 'SN0000000352', action: 'rotate360'}});

    const directCal = await sdkPtzCalibrate(session, cam);
    assert.equal(directCal.ok, false);
    assert.equal(directCal.errorCode, 'not_supported');
    assert.equal(directCal.permanentRejection, true);

    const invalidToken = await sdkPtzGotoPreset(session, cam, '10');
    assert.equal(invalidToken.ok, false);
    assert.equal(invalidToken.errorCode, 'invalid_value');

    const badSave = await sdkPtzSavePreset(session, cam, '10');
    assert.equal(badSave.ok, false);
    assert.equal(badSave.errorCode, 'invalid_value');

    const saveOk = await sdkPtzSavePreset(session, cam, '1');
    assert.deepEqual(saveOk, {ok: true});
    assert.deepEqual(calls[2], {
      cmd: 'device.action',
      params: {sn: 'SN0000000352', action: 'preset.save', args: [1]},
    });

    const badDelete = await sdkPtzDeletePreset(session, cam, '-1');
    assert.equal(badDelete.ok, false);
    assert.equal(badDelete.errorCode, 'invalid_value');

    const deleteOk = await sdkPtzDeletePreset(session, cam, '1');
    assert.deepEqual(deleteOk, {ok: true});
    assert.deepEqual(calls[3], {
      cmd: 'device.action',
      params: {sn: 'SN0000000352', action: 'preset.delete', args: [1]},
    });

    assert.equal(calls.length, 4);
  });
});
