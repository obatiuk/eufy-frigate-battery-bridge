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
const {
  eufySession,
  configureEufyClientHooks,
  connectWs,
  isInitialTelemetryLoaded,
  stopWsClient,
} = require('../../../../src/services/eufy/ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  runEpochGuardedSync,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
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

  it(
    'loads cached telemetry on non-timeout driver_not_connected ' + 'and suppresses unforced cloud polls',
    async () => {
      // Verify: driver_not_connected still loads cached device.get_properties for non-offline cameras without
      // clearing wakeTimedOutOffline, marks initial telemetry loaded, and skips unforced driver.poll_refresh.
      const onlineCam = new Camera({
        serial: 'SN0000000831',
        name: 'lan_rtsp_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000831',
        startup_snapshot: false,
      });
      const offlineCam = new Camera({
        serial: 'SN0000000832',
        name: 'dead_battery_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000831',
        startup_snapshot: false,
      });
      offlineCam.beginSession('p2p', 1_000, false);
      offlineCam.terminateSession(20_000, 'watchdog', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      assert.equal(offlineCam.isDeviceOffline(), true);

      const cams = [onlineCam, offlineCam];
      const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));
      /** @type {string[]} */
      const sentCommands = [];
      let failPollRefresh = true;

      FakeWebSocket.onSend = (sock, msg) => {
        sentCommands.push(msg.command + (msg.serialNumber ? ':' + msg.serialNumber : ''));
        if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {state: {driver: {connected: false}, stations: [], devices: []}},
            })
          );
          return;
        }
        if (msg.command === 'driver.poll_refresh' && failPollRefresh) {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: false,
              errorCode: 'driver_not_connected',
            })
          );
          return;
        }
        if (msg.command === 'device.get_properties') {
          const props =
            msg.serialNumber === onlineCam.getSerial()
              ? {
                  stationSerialNumber: {value: 'T8030P0000000831'},
                  rtspStreamUrl: {value: 'rtsp://192.0.2.10/live0'},
                  battery: {value: 81},
                  state: {value: 1},
                }
              : {
                  stationSerialNumber: {value: 'T8030P0000000831'},
                  battery: {value: 50},
                  state: {value: 1},
                };
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {properties: props}})
          );
          return;
        }
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
        );
      };

      const origDateNow = Date.now;
      let fakeNow = 1_800_000_000_000;
      Date.now = () => fakeNow;
      try {
        configureEufyClientHooks({
          cams,
          bySerial,
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
          onDeviceOnlineResume: () => {},
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        await fetchAllCameraTelemetry(false);

        assert.equal(isInitialTelemetryLoaded(), true, 'Initial telemetry must complete on driver_not_connected');
        assert.equal(onlineCam.getRtspUrl(), 'rtsp://192.0.2.10/live0');
        assert.equal(onlineCam.getTelemetry().battery, 81);
        assert.equal(
          offlineCam.isDeviceOffline(),
          true,
          'Cached fallback must not clear wakeTimedOutOffline on offline cameras'
        );

        // Even after 60m cooldown elapses, unforced poll skips driver.poll_refresh while cloud driver is offline.
        fakeNow += 3_700_000;
        sentCommands.length = 0;
        await fetchAllCameraTelemetry(false);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          false,
          'Unforced poll must skip driver.poll_refresh while cloud driver is offline'
        );

        // Explicit forced refresh still attempts driver.poll_refresh even while cloud driver is offline.
        sentCommands.length = 0;
        await fetchAllCameraTelemetry(true);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          true,
          'Forced poll must still run driver.poll_refresh'
        );

        // noteCloudDriverConnected restores unforced offline poll_refresh once cooldown elapses.
        noteCloudDriverConnected();
        fakeNow += 3_700_000;
        sentCommands.length = 0;
        failPollRefresh = false;
        await fetchAllCameraTelemetry(false);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          true,
          'noteCloudDriverConnected must restore unforced driver.poll_refresh'
        );

        // noteCloudDriverDisconnected suppresses unforced offline poll_refresh again.
        noteCloudDriverDisconnected();
        fakeNow += 3_700_000;
        sentCommands.length = 0;
        await fetchAllCameraTelemetry(false);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          false,
          'noteCloudDriverDisconnected must suppress unforced driver.poll_refresh'
        );
      } finally {
        Date.now = origDateNow;
        stopWsClient();
      }
    }
  );

  it('ignores ws_closed during driver.poll_refresh when all Eufy cameras are offline', async () => {
    // Verify: ws_closed while driver.poll_refresh is in flight leaves cloudDriverOffline false,
    // keeps isInitialTelemetryLoaded() false, and does not fire onInitialTelemetryLoaded.
    const offlineCam = new Camera({
      serial: 'SN0000000833',
      name: 'ws_close_offline_cam',
      mode: 'p2p',
      station_serial: 'T8030P0000000833',
      startup_snapshot: false,
    });
    offlineCam.beginSession('p2p', 1_000, false);
    offlineCam.terminateSession(20_000, 'watchdog', {
      preemptedByViewer: false,
      initiator: 'error/watchdog-timeout',
    });
    assert.equal(offlineCam.isDeviceOffline(), true);

    /** @type {string[]} */
    const sentCommands = [];
    let initialTelemetryLoadedCount = 0;

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      if (msg.command === 'set_api_schema') {
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        return;
      }
      if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {state: {driver: {connected: true}, stations: [], devices: []}},
          })
        );
        return;
      }
      if (msg.command === 'driver.poll_refresh') {
        // Keep driver.poll_refresh in flight until the WebSocket closes.
        return;
      }
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
    };

    try {
      configureEufyClientHooks({
        cams: [offlineCam],
        bySerial: new Map([[offlineCam.getSerial(), offlineCam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
        onInitialTelemetryLoaded: () => {
          initialTelemetryLoadedCount += 1;
        },
      });
      connectWs();
      const sock = FakeWebSocket.lastInstance;
      assert.ok(sock);
      sock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(sentCommands.includes('driver.poll_refresh'), true);

      const inFlightFetch = fetchAllCameraTelemetry(false);
      sock.emit('close');
      await inFlightFetch;

      assert.equal(
        eufySession.isCloudDriverOffline(),
        false,
        'ws_closed during driver.poll_refresh must not latch cloudDriverOffline'
      );
      assert.equal(
        isInitialTelemetryLoaded(),
        false,
        'ws_closed during driver.poll_refresh must not mark initial telemetry loaded'
      );
      assert.equal(initialTelemetryLoadedCount, 0, 'onInitialTelemetryLoaded must not fire while disconnected');
    } finally {
      stopWsClient();
    }
  });

  it(
    'dispatches driver.poll_refresh immediately on WAN recovery within 60m ' + 'without reading stale state: 1',
    async () => {
      // Verify: failed driver_not_connected poll does not burn the 60m cooldown, so WAN recovery within <60m
      // dispatches driver.poll_refresh immediately instead of reading stale cached state: 1.
      const offlineCam = new Camera({
        serial: 'SN0000000834',
        name: 'wan_recovery_offline_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000834',
        startup_snapshot: false,
      });
      offlineCam.beginSession('p2p', 1_000, false);
      offlineCam.terminateSession(20_000, 'watchdog', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      assert.equal(offlineCam.isDeviceOffline(), true);

      /** @type {string[]} */
      const sentCommands = [];
      let wanOnline = false;
      let pollRefreshedAfterRecovery = false;

      FakeWebSocket.onSend = (sock, msg) => {
        sentCommands.push(String(msg.command || ''));
        if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {state: {driver: {connected: wanOnline}, stations: [], devices: []}},
            })
          );
          return;
        }
        if (msg.command === 'driver.poll_refresh') {
          if (!wanOnline) {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: false,
                errorCode: 'driver_not_connected',
              })
            );
            return;
          }
          pollRefreshedAfterRecovery = true;
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          return;
        }
        if (msg.command === 'device.get_properties') {
          const props = pollRefreshedAfterRecovery
            ? {stationSerialNumber: {value: 'T8030P0000000834'}, battery: {value: 0}, state: {value: 0}}
            : {stationSerialNumber: {value: 'T8030P0000000834'}, battery: {value: 55}, state: {value: 1}};
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {properties: props}})
          );
          return;
        }
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      };

      const origDateNow = Date.now;
      let fakeNow = 1_850_000_000_000;
      Date.now = () => fakeNow;
      try {
        configureEufyClientHooks({
          cams: [offlineCam],
          bySerial: new Map([[offlineCam.getSerial(), offlineCam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
          onDeviceOnlineResume: () => {},
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        await fetchAllCameraTelemetry(false);
        assert.equal(eufySession.isCloudDriverOffline(), true);
        assert.equal(offlineCam.isDeviceOffline(), true);

        // WAN recovers 5m later (< 60m cooldown): unforced poll must dispatch driver.poll_refresh immediately.
        fakeNow += 300_000;
        wanOnline = true;
        pollRefreshedAfterRecovery = false;
        sentCommands.length = 0;
        noteCloudDriverConnected();
        await fetchAllCameraTelemetry(false);

        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          true,
          'WAN recovery within 60m must immediately dispatch driver.poll_refresh'
        );
        assert.equal(
          offlineCam.isDeviceOffline(),
          true,
          'Offline camera must not be resurrected by stale cached state: 1'
        );

        // After a successful driver.poll_refresh, the 60m unforced cooldown must still apply.
        fakeNow += 300_000;
        sentCommands.length = 0;
        await fetchAllCameraTelemetry(false);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          false,
          '60m cooldown must remain active after a successful driver.poll_refresh'
        );
      } finally {
        Date.now = origDateNow;
        stopWsClient();
      }
    }
  );
});
