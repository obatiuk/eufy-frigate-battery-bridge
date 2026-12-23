// Regression: ha-eufy-sdk-bridge 0.8.0 nests runtime telemetry in dev.state (with systemVersion,
// workingMode, recordDuration, and recordAutoStop aliases) and returns empty PTZ slots with raw.enable=0.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test RT-87: normalize nested dev.state telemetry payloads, ignore schema-array
 * properties metadata, avoid guessing powerSourceInfo enums, and skip disabled preset.list slots.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Camera} = require('../../src/domain/camera');
const {
  isSdkTrackedPropertyEvent,
  normalizeSdkDeviceProperties,
  fetchSdkDevicesInventory,
  refreshSdkCameraProperties,
} = require('../../src/adapters/eufy/eufy-sdk/sdk-telemetry');
const {parseSdkPresetList, sdkPtzListPresets} = require('../../src/adapters/eufy/eufy-sdk/sdk-ptz');

describe('RT-87: Eufy SDK dev.state telemetry and empty PTZ preset slots', () => {
  it('RT-87: reads nested dev.state telemetry, preserves scalar state, skips powerSourceInfo', async () => {
    assert.equal(isSdkTrackedPropertyEvent('systemVersion'), true);
    assert.equal(isSdkTrackedPropertyEvent('workingMode'), true);
    assert.equal(isSdkTrackedPropertyEvent('recordDuration'), true);
    assert.equal(isSdkTrackedPropertyEvent('recordAutoStop'), true);

    const normalized = normalizeSdkDeviceProperties({
      sn: 'SN0000000161',
      model: 'T8161',
      stationSn: 'SN0000000030',
      state: {
        battery: 100,
        charging: false,
        powerSource: 0,
        wifiRssi: -72,
        batteryTemperature: 18,
        light: false,
        rtspStream: true,
        motionDetection: true,
        systemVersion: '3.4.3.0',
        workingMode: 0,
        recordDuration: 60,
        recordAutoStop: false,
      },
      decodedState: {
        battery: {level: 100},
      },
    });
    assert.equal(normalized.battery, 100);
    assert.equal(normalized.batteryIsCharging, false);
    assert.equal(normalized.powerSource, 0);
    assert.equal(normalized.wifiRssi, -72);
    assert.equal(normalized.batteryTemperature, 18);
    assert.equal(normalized.light, false);
    assert.equal(normalized.rtspStream, true);
    assert.equal(normalized.motionDetection, true);
    assert.equal(normalized.softwareVersion, '3.4.3.0');
    assert.equal(normalized.powerWorkingMode, 0);
    assert.equal(normalized.recordingClipLength, 60);
    assert.equal(normalized.recordingEndClipMotionStops, false);
    assert.equal('state' in normalized, false);
    assert.equal('decodedState' in normalized, false);

    // Do not map unverified powerSourceInfo.power_source (e.g. 1 on a battery doorbell) into powerSource.
    const doorbellProps = normalizeSdkDeviceProperties({
      sn: 'SN0000000214',
      model: 'T8214',
      state: {
        battery: 90,
        powerSourceInfo: {power_source: 1},
      },
    });
    assert.equal('powerSource' in doorbellProps, false);

    // Scalar state values (e.g. offline/online codes) still pass through unchanged.
    assert.equal(normalizeSdkDeviceProperties({state: 3, battery: 4}).state, 3);

    // Inventory sync populates camera telemetry from dev.state, while schema-array properties are ignored.
    const cam = new Camera({
      serial: 'SN0000000161',
      name: 'storage_sdk_cam',
      station_serial: 'SN0000000030',
      mode: 'rtsp',
    });
    const invRes = await fetchSdkDevicesInventory(
      {
        async call() {
          return {
            ok: true,
            response: {
              devices: [
                {
                  sn: 'SN0000000161',
                  model: 'T8161',
                  stationSn: 'SN0000000030',
                  state: {
                    battery: 93,
                    charging: false,
                    powerSource: 0,
                    wifiRssi: -67,
                    batteryTemperature: 18,
                    light: true,
                    rtspStream: true,
                    motionDetection: true,
                    systemVersion: '3.4.3.0',
                    workingMode: 0,
                    recordDuration: 30,
                    recordAutoStop: true,
                  },
                },
              ],
            },
          };
        },
      },
      new Map([['SN0000000161', cam]])
    );
    assert.deepEqual(invRes, {ok: true, matchedCount: 1});
    const summary = cam.getTelemetry().toStatusSummary();
    assert.ok(summary !== null);
    assert.equal(summary.battery_pct, 93);
    assert.equal(summary.rssi_dbm, -67);
    assert.equal(summary.temperature_c, 18);
    assert.equal(summary.firmware, '3.4.3.0');
    assert.equal(summary.light_on, true);
    assert.equal(summary.hardware_settings.power_working_mode, 0);
    // Preset workingMode=0 mirrors 20s / end_early=true (AT-10), overriding recordDuration/recordAutoStop in status.
    assert.equal(summary.hardware_settings.recording_clip_length, 20);
    assert.equal(summary.hardware_settings.recording_end_early, true);

    // Customize Recording (workingMode=2) exposes recordDuration and recordAutoStop directly.
    cam.getTelemetry().applyProperties(
      normalizeSdkDeviceProperties({
        state: {
          workingMode: 2,
          recordDuration: 30,
          recordAutoStop: true,
        },
      })
    );
    const customSummary = cam.getTelemetry().toStatusSummary();
    assert.ok(customSummary !== null);
    assert.equal(customSummary.hardware_settings.power_working_mode, 2);
    assert.equal(customSummary.hardware_settings.recording_clip_length, 30);
    assert.equal(customSummary.hardware_settings.recording_end_early, true);

    await refreshSdkCameraProperties(
      {
        async call() {
          return {
            ok: true,
            response: {
              sn: 'SN0000000161',
              properties: [{name: 'battery', type: 'number', reported: true}],
              decodedProperties: {bound: true, details: []},
            },
          };
        },
      },
      cam
    );
    assert.equal(cam.getTelemetry().getBatteryPct(), 93);
  });

  it('RT-87: ignores disabled empty PTZ preset slots reported with raw.enable=0', async () => {
    const allEmpty = {
      result: Array.from({length: 10}, (_, idx) => ({
        id: idx,
        raw: {index: idx, enable: 0, zoom: 1, isdefault: 0},
      })),
    };
    assert.equal(parseSdkPresetList(allEmpty), undefined);

    const mixed = {
      result: [
        {id: 0, raw: {index: 0, enable: 0, zoom: 1, isdefault: 0}},
        {id: 1, name: 'Door', raw: {index: 1, enable: 1, zoom: 1, isdefault: 1}},
        {id: 2, raw: {index: 2, enable: false}},
        {id: 3, raw: {index: 3, enable: true}},
      ],
    };
    assert.deepEqual(parseSdkPresetList(mixed), [
      {token: '1', name: 'Door'},
      {token: '3', name: 'Preset 3'},
    ]);

    const cam = new Camera({
      serial: 'SN0000000352',
      name: 'indoor_ptz',
      rtsp_url: 'rtsp://127.0.0.1:554/live0',
      ptz: {enabled: true},
    });
    const res = await sdkPtzListPresets(
      {
        async call() {
          return {ok: true, response: allEmpty};
        },
      },
      cam
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.presets, []);
    // When no enabled presets are discovered, PtzState falls back to default Preset 1..Preset 4 slots.
    assert.deepEqual(cam.getPtz().getEffectivePresets(), [
      {token: '1', name: 'Preset 1'},
      {token: '2', name: 'Preset 2'},
      {token: '3', name: 'Preset 3'},
      {token: '4', name: 'Preset 4'},
    ]);

    const mixedRes = await sdkPtzListPresets(
      {
        async call() {
          return {ok: true, response: mixed};
        },
      },
      cam
    );
    assert.equal(mixedRes.ok, true);
    assert.deepEqual(mixedRes.presets, [
      {token: '1', name: 'Door'},
      {token: '3', name: 'Preset 3'},
    ]);
    assert.deepEqual(cam.getPtz().getEffectivePresets(), [
      {token: '1', name: 'Door'},
      {token: '3', name: 'Preset 3'},
    ]);
  });
});
