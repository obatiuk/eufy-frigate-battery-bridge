// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for dynamic Eufy PTZ capability discovery (zero serial-prefix heuristics) and Schema 21
 * pan/tilt, preset, and calibrate RPC dispatch (src/adapters/eufy/eufy-ws/ptz-control.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../../helpers/test-env');
const {Camera} = require('../../../../../src/domain/camera');
const {EUFY_ERROR_CODES, PTZ_DIRECTIONS} = require('../../../../../src/adapters/eufy/contract');
const {
  PTZ_DIRECTION_CODES,
  discoverPtzCapabilities,
  syncPtzCapabilitiesFromProperties,
  ptzMove,
  ptzGotoPreset,
  ptzSavePreset,
  ptzDeletePreset,
  ptzCalibrate,
} = require('../../../../../src/adapters/eufy/eufy-ws/ptz-control');

/** @typedef {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').RpcResponse} RpcResponse */
/** @typedef {import('../../../../../src/adapters/eufy/eufy-ws/ptz-control').RpcCallerPort} RpcCallerPort */

describe('Eufy WS PTZ Control & Dynamic Discovery (src/adapters/eufy/eufy-ws/ptz-control.js)', () => {
  it('discovers PTZ capabilities from properties, presets, and command lists without serial-prefix heuristics', () => {
    const fixedCam = new Camera({serial: 'SN0000001001', name: 'fixed_cam', mode: 'p2p', startup_snapshot: false});
    syncPtzCapabilitiesFromProperties(fixedCam, {state: {value: 1}, battery: {value: 92}}, true);
    assert.equal(fixedCam.getPtz().isSupported(), false);

    const ptzCam = new Camera({serial: 'SN0000001002', name: 'ptz_cam', mode: 'p2p', startup_snapshot: false});
    syncPtzCapabilitiesFromProperties(
      ptzCam,
      {
        panAndTilt: {value: true},
        autoCalibration: {value: false},
        presetPositions: {
          value: [
            {position: 1, name: 'Driveway'},
            {position: 2, name: 'Side Gate'},
          ],
        },
      },
      true
    );
    assert.equal(ptzCam.getPtz().isSupported(), true);
    assert.equal(ptzCam.getPtz().canCalibrate(), true);
    assert.equal(ptzCam.getPtz().canSavePresets(), true);
    assert.deepEqual(ptzCam.getPtz().getEffectivePresets(), [
      {token: '1', name: 'Driveway'},
      {token: '2', name: 'Side Gate'},
    ]);

    const cmdCaps = discoverPtzCapabilities({
      commands: ['start_livestream', 'pan_and_tilt', 'calibrate', 'save_preset_position'],
    });
    assert.equal(cmdCaps.supported, true);
    assert.equal(cmdCaps.canCalibrate, true);
    assert.equal(cmdCaps.canSavePresets, true);

    const noPtzCmdCaps = discoverPtzCapabilities({commands: ['start_livestream', 'stop_livestream']});
    assert.equal(noPtzCmdCaps.supported, false);
    assert.equal(noPtzCmdCaps.authoritative, true);
  });

  it('dispatches Schema 21 pan_and_tilt, preset_position, save/delete preset, and calibrate RPCs', async () => {
    assert.deepEqual(PTZ_DIRECTION_CODES, {
      rotate360: 0,
      left: 1,
      right: 2,
      up: 3,
      down: 4,
    });

    const cam = new Camera({
      serial: 'SN0000001003',
      name: 'deck_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, expose_calibrate: true},
    });
    /** @type {Array<Record<string, unknown>>} */
    const sent = [];
    /** @type {RpcCallerPort} */
    const fakeSession = {
      async call(payload) {
        sent.push(payload);
        return {success: true, result: {}};
      },
    };

    assert.deepEqual(await ptzMove(fakeSession, cam, PTZ_DIRECTIONS.LEFT), {ok: true});
    assert.deepEqual(await ptzMove(fakeSession, cam, PTZ_DIRECTIONS.RIGHT), {ok: true});
    assert.deepEqual(await ptzMove(fakeSession, cam, PTZ_DIRECTIONS.UP), {ok: true});
    assert.deepEqual(await ptzMove(fakeSession, cam, PTZ_DIRECTIONS.DOWN), {ok: true});
    assert.deepEqual(await ptzMove(fakeSession, cam, PTZ_DIRECTIONS.ROTATE_360), {ok: true});
    assert.deepEqual(
      sent.map((m) => ({command: m.command, serialNumber: m.serialNumber, direction: m.direction})),
      [
        {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 1},
        {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 2},
        {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 3},
        {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 4},
        {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 0},
      ]
    );

    const badDir = await ptzMove(fakeSession, cam, 'diagonal');
    assert.equal(badDir.ok, false);
    assert.equal(badDir.errorCode, EUFY_ERROR_CODES.INVALID_VALUE);

    sent.length = 0;
    assert.deepEqual(await ptzGotoPreset(fakeSession, cam, '2'), {ok: true});
    assert.deepEqual(await ptzGotoPreset(fakeSession, cam, 'calibrate'), {ok: true});
    assert.deepEqual(await ptzGotoPreset(fakeSession, cam, 'rotate360'), {ok: true});
    assert.deepEqual(await ptzSavePreset(fakeSession, cam, '3'), {ok: true});
    assert.deepEqual(await ptzDeletePreset(fakeSession, cam, '3'), {ok: true});
    assert.deepEqual(await ptzCalibrate(fakeSession, cam), {ok: true});
    assert.deepEqual(sent, [
      {command: 'device.preset_position', serialNumber: 'SN0000001003', position: 2},
      {command: 'device.calibrate', serialNumber: 'SN0000001003'},
      {command: 'device.pan_and_tilt', serialNumber: 'SN0000001003', direction: 0},
      {command: 'device.save_preset_position', serialNumber: 'SN0000001003', position: 3},
      {command: 'device.delete_preset_position', serialNumber: 'SN0000001003', position: 3},
      {command: 'device.calibrate', serialNumber: 'SN0000001003'},
    ]);

    const badPreset = await ptzGotoPreset(fakeSession, cam, '99');
    assert.equal(badPreset.ok, false);
    assert.equal(badPreset.errorCode, EUFY_ERROR_CODES.INVALID_VALUE);

    /** @type {RpcCallerPort} */
    const unsupportedSession = {
      async call() {
        return {success: false, errorCode: 'device_not_supported'};
      },
    };
    const rejected = await ptzCalibrate(unsupportedSession, cam);
    assert.deepEqual(rejected, {
      ok: false,
      errorCode: EUFY_ERROR_CODES.NOT_SUPPORTED,
      detail: 'device_not_supported',
      permanentRejection: true,
    });
  });
});
