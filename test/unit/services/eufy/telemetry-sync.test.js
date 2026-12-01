// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Eufy device property classification, epoch-guarded sync, coalesced telemetry fetches,
 * and face name extraction (src/services/eufy/telemetry-sync.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../helpers/service-mocks');
const {Camera} = require('../../../../src/domain/camera');
const {Telemetry} = require('../../../../src/domain/telemetry');
const {log} = require('../../../../src/logger');
const {configureEufyClientHooks, connectWs} = require('../../../../src/services/eufy/ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  runEpochGuardedSync,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  extractRecognizedPerson,
} = require('../../../../src/services/eufy/telemetry-sync');

describe('Eufy Telemetry & Property Sync (src/services/eufy/telemetry-sync.js)', () => {
  afterEach(() => {
    resetFakeWebSocket();
  });

  it('classifies tracked properties, detection triggers, and face names in telemetry-sync.js', () => {
    // Verify telemetry-sync maps detection properties and filters unknown/stranger face placeholders.
    assert.equal(isTrackedPropertyEvent('battery'), true);
    assert.equal(isTrackedPropertyEvent('untrackedProp'), false);
    assert.equal(resolvePropertyTriggerEvent('personDetected'), 'person detected');
    assert.equal(resolvePropertyTriggerEvent('ringing'), 'rings');
    assert.equal(resolvePropertyTriggerEvent('battery'), '');

    assert.equal(extractRecognizedPerson({person: ' Alice '}, true), 'Alice');
    assert.equal(extractRecognizedPerson({person: 'Unknown'}, true), '');
    assert.equal(extractRecognizedPerson({personName: 'Stranger'}, true), '');
    assert.equal(extractRecognizedPerson({person: 'Alice'}, false), '');
  });

  it('serializes concurrent fetchAllCameraTelemetry calls in telemetry-sync.js', async () => {
    // Verify concurrent telemetry polls coalesce into a single device.get_properties pass per camera.
    const cam = new Camera({serial: 'T8161T0000000099', name: 'patio', station_serial: 'T8030P0000000010'});
    cam.applyTelemetryProperties({state: 1, battery: 90, chargingStatus: 2, wifiRssi: -60}, false);

    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'set_api_schema') {
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      } else if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {state: {driver: {connected: true}, stations: [], devices: []}},
          })
        );
      } else if (msg.command === 'device.get_properties') {
        setImmediate(() => {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {properties: {state: {value: 1}, battery: {value: 90}, wifiRssi: {value: -60}}},
            })
          );
        });
      }
    };

    configureEufyClientHooks({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
      onDeviceOnlineResume: () => {},
    });
    connectWs();
    const syncSock = FakeWebSocket.lastInstance;
    assert.ok(syncSock);
    syncSock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    syncSock.sent.length = 0;
    await Promise.all([fetchAllCameraTelemetry(false), fetchAllCameraTelemetry(false), fetchAllCameraTelemetry(false)]);
    assert.equal(syncSock.sent.filter((m) => m.command === 'device.get_properties').length, 1);
  });

  it('guards in-flight property syncs with token and sync-epoch checks in runEpochGuardedSync', async () => {
    // Verify runEpochGuardedSync blocks concurrent runs per serial, invalidates on epoch reset, and cleans up safely.
    assert.equal(typeof runEpochGuardedSync, 'function');
    const cam = new Camera({serial: 'SN0000000803', name: 'epoch_sync_cam', station_serial: 'SN0000000800'});
    /** @type {Map<string, object>} */
    const inFlight = new Map();
    /** @type {(() => void)|null} */
    let releaseFirst = null;
    /** @type {boolean[]} */
    const validityLog = [];

    const p1 = runEpochGuardedSync(inFlight, cam, async (isCurrentEpoch) => {
      validityLog.push(isCurrentEpoch());
      await new Promise((resolve) => {
        releaseFirst = /** @type {() => void} */ (resolve);
      });
      validityLog.push(isCurrentEpoch());
    });
    assert.equal(inFlight.has('SN0000000803'), true);

    // Concurrent call for the same camera serial returns false without running taskFn.
    let secondRan = false;
    const p2 = await runEpochGuardedSync(inFlight, cam, async () => {
      secondRan = true;
    });
    assert.equal(p2, false);
    assert.equal(secondRan, false);

    // Station sync flag reset increments propertySyncEpoch and invalidates the in-flight check.
    cam.resetStationSyncFlags();
    const releaseFn = /** @type {(() => void)|null} */ (releaseFirst);
    if (releaseFn) {
      releaseFn();
    }
    assert.equal(await p1, true);
    assert.deepEqual(validityLog, [true, false]);
    assert.equal(inFlight.has('SN0000000803'), false);
  });

  it('skips trigger warning scans on partial sensor updates while checking fullSync and toggles', (t) => {
    // Verify: applyDeviceProperties skips consumeTriggerDetectionWarning() on partial wifiRssi, battery,
    // temperature, and light updates unless motion-detection keys are present or fullSync is true.
    const cam = new Camera({
      serial: 'SN0000000830',
      name: 'partial_sync_cam',
      station_serial: 'SN0000000810',
      trigger_events: ['person'],
    });
    cam.applyTelemetryProperties({state: 1, battery: 90, motionDetection: true, motionDetectionTypeHuman: true}, false);

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    const warnCheckSpy = t.mock.method(Telemetry.prototype, 'consumeTriggerDetectionWarning');
    try {
      applyDeviceProperties(cam, {wifiRssi: -64}, {allowCardRebuild: false, fullSync: false});
      applyDeviceProperties(cam, {battery: 89}, {allowCardRebuild: false, fullSync: false});
      applyDeviceProperties(cam, {batteryTemperature: 22}, {allowCardRebuild: false, fullSync: false});
      applyDeviceProperties(cam, {light: false}, {allowCardRebuild: false, fullSync: false});
      assert.equal(
        warnCheckSpy.mock.callCount(),
        0,
        'Partial sensor updates must not invoke consumeTriggerDetectionWarning()'
      );

      applyDeviceProperties(cam, {motionDetection: false}, {allowCardRebuild: false, fullSync: false});
      assert.equal(warnCheckSpy.mock.callCount(), 1, 'Partial motion-detection updates must evaluate warnings');
      assert.equal(
        warnings.some((w) => w.includes('motionDetection=false')),
        true
      );

      applyDeviceProperties(cam, {battery: 88, wifiRssi: -63});
      assert.equal(warnCheckSpy.mock.callCount(), 2, 'fullSync=true must evaluate trigger detection warnings');
    } finally {
      log.warn = origWarn;
    }
  });
});
