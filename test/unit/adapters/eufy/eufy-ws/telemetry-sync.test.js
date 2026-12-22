// Verify: Eufy device property classification, epoch-guarded sync, coalesced telemetry fetches,
// and face name extraction in src/adapters/eufy/eufy-ws/telemetry-sync.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Eufy device property classification, epoch-guarded sync, coalesced telemetry fetches,
 * and face name extraction (src/adapters/eufy/eufy-ws/telemetry-sync.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../../helpers/test-env');
const {flushAsync} = require('../../../../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../../helpers/service-mocks');
const {FRAME, TELEMETRY_POLL_MS} = require('../../../../../src/infra/config');
const {Camera} = require('../../../../../src/domain/camera');
const {stopEncoder, seedOfflineCameraSnapshot} = require('../../../../../src/media/encoder');
const {Telemetry} = require('../../../../../src/domain/telemetry');
const {log} = require('../../../../../src/infra/logger');
const {
  eufySession,
  call,
  configureEufyClientHooks,
  connectWs,
  isInitialTelemetryLoaded,
  stopWsClient,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  runEpochGuardedSync,
  setRtspToggleInFlight,
  isRtspToggleInFlight,
  waitForRtspStreamEnabled,
  setCameraProperty,
  setCameraPropertyDetailed,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
} = require('../../../../../src/adapters/eufy/eufy-ws/telemetry-sync');

describe('Eufy Telemetry & Property Sync (src/adapters/eufy/eufy-ws/telemetry-sync.js)', () => {
  afterEach(() => {
    resetFakeWebSocket();
  });

  it('classifies tracked properties, detection triggers, and face names in telemetry-sync.js', () => {
    // Verify telemetry-sync maps detection properties and filters unknown/stranger face placeholders.
    assert.equal(isTrackedPropertyEvent('battery'), true);
    assert.equal(isTrackedPropertyEvent('panAndTilt'), true);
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

  it('latches rtspEnabledChecked on rtspStream=true and suppresses auto-enable while toggle is in flight', async () => {
    // Verify: syncCameraRtspProperties latches rtspEnabledChecked on rtspStream=true for RTSP-capable cameras
    // (preserving disable behavior on P2P-only cameras) and suppresses auto-enable while toggle is in flight.
    const rtspCam = new Camera({
      serial: 'SN0000000835',
      name: 'rtsp_latch_cam',
      mode: 'rtsp',
      station_serial: 'T8030P0000000835',
    });
    const p2pCam = new Camera({
      serial: 'SN0000000836',
      name: 'p2p_disable_cam',
      mode: 'p2p',
      station_serial: 'T8030P0000000835',
    });

    /** @type {string[]} */
    const setProps = [];
    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'device.set_property') {
        setProps.push(msg.serialNumber + ':' + msg.name + '=' + msg.value);
      }
      const result =
        msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      configureEufyClientHooks({
        cams: [rtspCam, p2pCam],
        bySerial: new Map([
          [rtspCam.getSerial(), rtspCam],
          [p2pCam.getSerial(), p2pCam],
        ]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      setProps.length = 0;
      applyDeviceProperties(
        rtspCam,
        {
          stationSerialNumber: {value: 'T8030P0000000835'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.83/live0'},
        },
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(rtspCam.hasRtspPropertyChecked(), true);

      // P2P-only camera must NOT latch rtspEnabledChecked on rtspStream=true so disable still runs.
      applyDeviceProperties(
        p2pCam,
        {stationSerialNumber: {value: 'T8030P0000000835'}, rtspStream: {value: true}},
        {allowCardRebuild: false, fullSync: true}
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(setProps.includes(p2pCam.getSerial() + ':rtspStream=false'), true);

      // Toggle-in-flight guard suppresses auto-enable even when rtspEnabledChecked is false and clears on WS close.
      rtspCam.setRtspPropertyChecked(false);
      setProps.length = 0;
      assert.equal(typeof setRtspToggleInFlight, 'function');
      assert.equal(typeof isRtspToggleInFlight, 'function');
      setRtspToggleInFlight(rtspCam.getSerial(), true);
      assert.equal(isRtspToggleInFlight(rtspCam.getSerial()), true);
      applyDeviceProperties(rtspCam, {rtspStream: false}, {allowCardRebuild: false, fullSync: false});
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(setProps, [], 'Must suppress auto-enable while rtspStream toggle is in flight');

      FakeWebSocket.lastInstance.emit('close');
      assert.equal(
        isRtspToggleInFlight(rtspCam.getSerial()),
        false,
        'Toggle-in-flight guard must clear when WS closes'
      );
    } finally {
      setRtspToggleInFlight(rtspCam.getSerial(), false);
      stopWsClient();
    }
  });

  it(
    'confirms rtspStream=true immediately, via event wake, or times ' + 'out cleanly in waitForRtspStreamEnabled',
    async (t) => {
      // Verify: waitForRtspStreamEnabled returns true at 0ms when true or omitted, wakes early on property changed,
      // aborts when shouldAbort() returns true, and returns false on timeout.
      let fakeNow = 1_860_000_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000837',
        name: 'rtsp_wait_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000837',
      });

      /** @type {'true'|'omitted'|'false'} */
      let propMode = 'true';
      FakeWebSocket.onSend = (sock, msg) => {
        queueMicrotask(() => {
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
          if (msg.command === 'device.get_properties') {
            const result =
              propMode === 'omitted'
                ? {}
                : {
                    properties: {
                      stationSerialNumber: {value: 'T8030P0000000837'},
                      rtspStream: {value: propMode === 'true'},
                    },
                  };
            sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
            return;
          }
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        });
      };

      try {
        assert.equal(typeof waitForRtspStreamEnabled, 'function');
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        // 1. 0ms fast-path on rtspStream: true and on omitted rtspStream
        propMode = 'true';
        assert.equal(await waitForRtspStreamEnabled(cam), true);
        propMode = 'omitted';
        assert.equal(await waitForRtspStreamEnabled(cam), true);

        // 2. Wakes immediately on property changed rtspStream=true without advancing 500ms
        propMode = 'false';
        const eventWait = waitForRtspStreamEnabled(cam);
        await new Promise((resolve) => setImmediate(resolve));
        applyDeviceProperties(cam, {rtspStream: true}, {allowCardRebuild: false, fullSync: false});
        assert.equal(await eventWait, true);

        // 3. Aborts early when shouldAbort returns true
        let abortNow = false;
        const abortWait = waitForRtspStreamEnabled(cam, {shouldAbort: () => abortNow});
        await new Promise((resolve) => setImmediate(resolve));
        abortNow = true;
        advanceClock(500);
        assert.equal(await abortWait, false);

        // 4. Returns false when rtspStream remains false past 3000ms timeout
        const timeoutWait = waitForRtspStreamEnabled(cam);
        await new Promise((resolve) => setImmediate(resolve));
        for (let i = 0; i < 6; i++) {
          advanceClock(500);
          await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(await timeoutWait, false);
      } finally {
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );

  it('aborts runTelemetryFetchPass when socket closes or reconnects during the 2s settle sleep', async (t) => {
    // Verify: capturing connectionEpoch before the 2s settle sleep aborts stale passes after close or reconnect
    // so zero device.get_properties RPCs run on the new socket and initial telemetry stays unloaded.
    t.mock.timers.enable({apis: ['setTimeout']});
    const cam = new Camera({
      serial: 'SN0000000842',
      name: 'sleep_epoch_cam',
      mode: 'p2p',
      station_serial: 'T8030P0000000842',
      startup_snapshot: false,
    });
    /** @type {FakeWebSocket[]} */
    const sockets = [];
    class SleepEpochWs extends FakeWebSocket {
      /**
       * @param {string} url - Target WebSocket URL.
       */
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }
    let initialLoadedCount = 0;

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
      } else if (msg.command === 'driver.poll_refresh') {
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      } else if (msg.command === 'device.get_properties') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {properties: {state: {value: 1}, battery: {value: 80}}},
          })
        );
      }
    };

    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: SleepEpochWs,
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
        onInitialTelemetryLoaded: () => {
          initialLoadedCount += 1;
        },
      });
      connectWs();
      const sock1 = sockets[0];
      assert.ok(sock1);
      sock1.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(isInitialTelemetryLoaded(), false);

      // Start forced fetch -> driver.poll_refresh succeeds -> enters 2s settle sleep.
      const stalePass = fetchAllCameraTelemetry(true);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        sock1.sent.some((m) => m.command === 'driver.poll_refresh'),
        true
      );

      // Reconnect while sleeping so isWsReady() is true again on a brand-new socket with a higher epoch.
      connectWs();
      const sock2 = sockets[1];
      assert.ok(sock2);
      sock2.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      sock2.sent.length = 0;

      // Finish the 2s settle sleep from sock1's pass.
      t.mock.timers.tick(2_000);
      await stalePass;

      assert.equal(
        sock2.sent.filter((m) => m.command === 'device.get_properties').length,
        0,
        'stale telemetry pass must not query device.get_properties on the new socket'
      );
      assert.equal(isInitialTelemetryLoaded(), false);
      assert.equal(initialLoadedCount, 0);

      // Closing without reconnecting during the 2s settle sleep must also abort cleanly.
      const closedPass = fetchAllCameraTelemetry(true);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      sock2.close();
      t.mock.timers.tick(2_000);
      await closedPass;
      assert.equal(
        sock2.sent.filter((m) => m.command === 'device.get_properties').length,
        0,
        'closed socket during settle sleep must abort without device.get_properties'
      );
      assert.equal(isInitialTelemetryLoaded(), false);
    } finally {
      t.mock.timers.reset();
      stopWsClient();
    }
  });

  it('invokes injected overlay and media hooks during applyDeviceProperties lifecycle transitions', () => {
    // Verify: telemetry-sync invokes onStopDecoder, onStartRtspDecoder, onRenderCards, onPushFrame,
    // onStopEncoder, and onSeedOfflineSnapshot with (cam) instead of importing overlay/ or media/.
    /** @type {Camera[]} */
    const renderCalls = [];
    /** @type {Camera[]} */
    const pushCalls = [];
    /** @type {Camera[]} */
    const stopEncoderCalls = [];
    /** @type {Camera[]} */
    const seedOfflineCalls = [];
    /** @type {Camera[]} */
    const startRtspDecoderCalls = [];
    /** @type {Camera[]} */
    const stopDecoderCalls = [];

    configureEufyClientHooks({
      onRenderCards: (cam) => {
        renderCalls.push(cam);
      },
      onPushFrame: (cam) => {
        pushCalls.push(cam);
      },
      onStopEncoder: (cam) => {
        stopEncoderCalls.push(cam);
      },
      onSeedOfflineSnapshot: (cam) => {
        seedOfflineCalls.push(cam);
      },
      onStartRtspDecoder: (cam) => {
        startRtspDecoderCalls.push(cam);
      },
      onStopDecoder: (cam) => {
        stopDecoderCalls.push(cam);
      },
      onDeviceOnlineResume: () => {},
    });

    try {
      // 1. RTSP URL discovery while active unestablished RTSP has a decoder -> stops stale decoder.
      const rtspStopCam = new Camera({
        serial: 'SN0000000912',
        name: 'rtsp_hook_stop_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000910',
        startup_snapshot: false,
      });
      rtspStopCam.beginSession('rtsp', 1_000, true);
      rtspStopCam
        .getSession()
        .getDecoder()
        .attach({kill() {}});
      applyDeviceProperties(
        rtspStopCam,
        {stationSerialNumber: 'T8030P0000000910', rtspStreamUrl: 'rtsp://192.0.2.91/live0', rtspStream: true},
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(stopDecoderCalls.length, 1);
      assert.equal(stopDecoderCalls[0], rtspStopCam);
      assert.equal(startRtspDecoderCalls.length, 0);
      rtspStopCam.getSession().getDecoder().detach();
      rtspStopCam.endSession(2_000, {hadVideo: false, closedMode: 'rtsp'});

      // 2. RTSP URL discovery while active RTSP has no decoder -> starts RTSP decoder.
      const rtspStartCam = new Camera({
        serial: 'SN0000000913',
        name: 'rtsp_hook_start_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000910',
        startup_snapshot: false,
      });
      rtspStartCam.beginSession('rtsp', 1_000, true);
      applyDeviceProperties(
        rtspStartCam,
        {stationSerialNumber: 'T8030P0000000910', rtspStreamUrl: 'rtsp://192.0.2.92/live0', rtspStream: true},
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(startRtspDecoderCalls.length, 1);
      assert.equal(startRtspDecoderCalls[0], rtspStartCam);
      rtspStartCam.endSession(2_000, {hadVideo: false, closedMode: 'rtsp'});

      // 3. Initial offline camera with cached snapshot -> renders card and seeds offline snapshot.
      renderCalls.length = 0;
      const offlineSnapCam = new Camera(
        {serial: 'SN0000000914', name: 'offline_hook_cam', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '08:00'}
      );
      applyDeviceProperties(
        offlineSnapCam,
        {state: 3, battery: 0, chargingStatus: 2},
        {allowCardRebuild: true, fullSync: true}
      );
      assert.equal(renderCalls.length, 1);
      assert.equal(renderCalls[0], offlineSnapCam);
      assert.equal(seedOfflineCalls.length, 1);
      assert.equal(seedOfflineCalls[0], offlineSnapCam);

      // 4. Online camera rebuilds card and pushes frame; subsequent offline transition stops encoder.
      renderCalls.length = 0;
      pushCalls.length = 0;
      const onlineCam = new Camera({
        serial: 'SN0000000915',
        name: 'online_hook_cam',
        startup_snapshot: false,
      });
      applyDeviceProperties(onlineCam, {state: 1, battery: 80}, {allowCardRebuild: true, fullSync: true});
      assert.equal(renderCalls.length, 1);
      assert.equal(renderCalls[0], onlineCam);
      assert.equal(pushCalls.length, 1);
      assert.equal(pushCalls[0], onlineCam);

      applyDeviceProperties(onlineCam, {state: 3, battery: 0}, {allowCardRebuild: false, fullSync: true});
      assert.equal(stopEncoderCalls.length, 1);
      assert.equal(stopEncoderCalls[0], onlineCam);
    } finally {
      eufySession.reset();
    }
  });

  it('synchronizes initial device properties without latching unconfirmed writes when WS is closed', async () => {
    // Verify: initial applyDeviceProperties discovers RTSP URL, title, charging/solar telemetry, leaves unconfirmed
    // writes unlatched when WS is closed, stops attached encoders on offline transition, and seeds offline snapshots.
    const closedRes = await call({command: 'device.get_properties', serialNumber: 'T8161T0000000000'});
    assert.deepEqual(closedRes, {success: false, errorCode: 'ws_closed'});

    const autoCam = new Camera({
      serial: 'T8161T0000000000',
      name: 'garage',
      mode: 'auto',
      power_mode: 'surveillance',
      streaming_quality: 'medium',
    });
    const doorbellCam = new Camera({serial: 'T8214T2222222222', mode: 'backfill'});

    applyDeviceProperties(
      autoCam,
      {
        name: {value: 'Garage S350'},
        model: {value: 'T8161'},
        softwareVersion: {value: '3.2.1'},
        stationSerialNumber: {value: 'T8030T0000000000'},
        rtspStreamUrl: {value: 'rtsp://user:pass@192.0.2.50/live0'},
        rtspStream: {value: false},
        videoStreamingQuality: {value: 0},
        powerWorkingMode: {value: 0},
        recordingClipLength: {value: 20},
        recordingEndClipMotionStops: {value: true},
        recordingRetriggerInterval: {value: 5},
        battery: {value: 88},
        chargingStatus: {value: 4},
        wifiSignalLevel: {value: 4},
        wifiRssi: {value: -58},
        batteryTemperature: {value: 21},
      },
      {allowCardRebuild: false, fullSync: true}
    );

    const autoSummary = autoCam.toStatusSummary();
    assert.equal(autoCam.isRtspCapable(), true);
    assert.equal(autoCam.getStationSerial(), 'T8030T0000000000');
    assert.equal(autoCam.getDisplayTitle(), 'Garage S350');
    assert.equal(autoCam.getTelemetry().getBatteryPct(), 88);
    assert.equal(autoSummary.telemetry?.charging, true);
    assert.equal(autoSummary.telemetry?.power_source, 'solar');
    assert.equal(autoCam.getTelemetry().needsQualityMetadataLookup(), true);
    assert.equal(
      autoCam.getTelemetry().evaluateRecordingModeChanges({
        powerWorkingMode: {value: 0},
        recordingClipLength: {value: 20},
        recordingEndClipMotionStops: {value: true},
        recordingRetriggerInterval: {value: 5},
      }).length > 0,
      true
    );
    assert.equal(autoCam.hasRtspPropertyChecked(), false);

    configureEufyClientHooks({
      onStopEncoder: stopEncoder,
      onSeedOfflineSnapshot: seedOfflineCameraSnapshot,
    });
    try {
      applyDeviceProperties(
        doorbellCam,
        {
          name: {value: 'Front Doorbell E340'},
          model: {value: 'T8214'},
          stationSerialNumber: {value: 'T8030T0000000000'},
          battery: {value: 64},
        },
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(doorbellCam.isRtspCapable(), false);
      assert.equal(doorbellCam.hasRtspPropertyChecked(), false);

      let encKilled = false;
      doorbellCam.attachEncoder({
        kill() {
          encKilled = true;
        },
      });
      applyDeviceProperties(
        doorbellCam,
        {state: {value: 3}, battery: {value: 0}, chargingStatus: {value: 2}},
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(doorbellCam.isDeviceOffline(), true);
      assert.equal(encKilled, true);
      assert.equal(doorbellCam.getFrames().hasEncoderProcess(), false);

      applyDeviceProperties(
        doorbellCam,
        {state: {value: 1}, battery: {value: 85}},
        {allowCardRebuild: true, fullSync: true}
      );
      assert.equal(doorbellCam.isDeviceOffline(), false);
      assert.equal(doorbellCam.shouldResumeOfflineEncoder(), true);

      const startupOfflineSnapCam = new Camera(
        {serial: 'T8214T9999999999', name: 'offline_doorbell', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '09:30'}
      );
      let startupSnapWritten = 0;
      startupOfflineSnapCam.attachEncoder({
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write() {
            startupSnapWritten++;
          },
        },
        kill() {},
      });
      applyDeviceProperties(
        startupOfflineSnapCam,
        {state: {value: 3}, battery: {value: 0}, chargingStatus: {value: 2}},
        {allowCardRebuild: true, fullSync: true}
      );
      assert.equal(startupOfflineSnapCam.isDeviceOffline(), true);
      assert.equal(startupOfflineSnapCam.isSeedingOfflineSnapshot(), true);
      assert.equal(startupSnapWritten > 0, true);
      startupOfflineSnapCam.stopEncoderProcess();
    } finally {
      eufySession.reset();
    }
  });

  it('skips driver.poll_refresh during background fetchAllCameraTelemetry(false) in low-battery mode', async () => {
    // Verify: background fetchAllCameraTelemetry(false) avoids waking low-battery cameras via driver.poll_refresh.
    const lowBatDoorbell = new Camera({
      serial: 'T8214T2222222222',
      title: 'Front Doorbell',
      mode: 'backfill',
    });
    lowBatDoorbell.applyTelemetryProperties({battery: 9, wifiRssi: -26}, false);
    assert.equal(lowBatDoorbell.toStatusSummary().telemetry?.low_battery, true);

    /** @type {string[]} */
    const sentCommands = [];
    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      queueMicrotask(() => {
        if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {state: {devices: []}},
            })
          );
        } else {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {properties: {battery: {value: 9}, wifiRssi: {value: -26}}},
            })
          );
        }
      });
    };

    configureEufyClientHooks({
      cams: [lowBatDoorbell],
      bySerial: new Map([[lowBatDoorbell.getSerial(), lowBatDoorbell]]),
      isShuttingDown: () => false,
      WebSocket: /** @type {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
        /** @type {unknown} */ (FakeWebSocket)
      ),
    });
    connectWs();
    configureEufyClientHooks({isShuttingDown: () => true});

    const activeWs = FakeWebSocket.lastInstance;
    assert.ok(activeWs);
    activeWs.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await flushAsync();

    sentCommands.length = 0;
    await fetchAllCameraTelemetry(false);
    assert.equal(sentCommands.includes('driver.poll_refresh'), false);
    assert.deepEqual(sentCommands, ['device.get_properties']);
  });

  it(
    'Verify: checkStreamingQuality handles metadata lookup, permanent/transient metadata errors, ' +
      'numeric targets, and disconnected socket',
    async () => {
      const metaCam = new Camera({
        serial: 'SN0000000851',
        name: 'qual_meta_cam',
        mode: 'p2p',
        streaming_quality: 'medium',
        station_serial: 'T8030P0000000850',
      });
      const permCam = new Camera({
        serial: 'SN0000000852',
        name: 'qual_perm_cam',
        mode: 'p2p',
        streaming_quality: 'medium',
        station_serial: 'T8030P0000000850',
      });
      const transCam = new Camera({
        serial: 'SN0000000853',
        name: 'qual_trans_cam',
        mode: 'p2p',
        streaming_quality: 'medium',
        station_serial: 'T8030P0000000850',
      });
      const numCam = new Camera({
        serial: 'SN0000000854',
        name: 'qual_num_cam',
        mode: 'custom',
        streaming_quality: 2,
        station_serial: 'T8030P0000000850',
      });

      // Disconnected socket skips metadata lookup cleanly.
      applyDeviceProperties(metaCam, {videoStreamingQuality: {value: 0}}, {allowCardRebuild: false, fullSync: true});
      assert.equal(metaCam.getTelemetry().needsQualityMetadataLookup(), true);

      /** @type {Array<{command: string, serialNumber?: string, name?: string, value?: unknown}>} */
      const sent = [];
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push({
          command: String(msg.command || ''),
          serialNumber: typeof msg.serialNumber === 'string' ? msg.serialNumber : undefined,
          name: typeof msg.name === 'string' ? msg.name : undefined,
          value: msg.value,
        });
        queueMicrotask(() => {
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
          if (msg.command === 'device.get_properties_metadata') {
            if (msg.serialNumber === metaCam.getSerial()) {
              sock.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    properties: {
                      videoStreamingQuality: {states: {0: 'Auto', 1: 'Low', 2: 'Medium', 3: 'High'}},
                    },
                  },
                })
              );
              return;
            }
            if (msg.serialNumber === permCam.getSerial()) {
              sock.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: false,
                  errorCode: 'device_not_supported',
                })
              );
              return;
            }
            sock.emit(
              'message',
              JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'no_reply'})
            );
            return;
          }
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        });
      };

      try {
        const cams = [metaCam, permCam, transCam, numCam];
        configureEufyClientHooks({
          cams,
          bySerial: new Map(cams.map((c) => [c.getSerial(), c])),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        sent.length = 0;
        applyDeviceProperties(metaCam, {videoStreamingQuality: {value: 0}}, {allowCardRebuild: false, fullSync: true});
        applyDeviceProperties(permCam, {videoStreamingQuality: {value: 0}}, {allowCardRebuild: false, fullSync: true});
        applyDeviceProperties(transCam, {videoStreamingQuality: {value: 0}}, {allowCardRebuild: false, fullSync: true});
        applyDeviceProperties(numCam, {videoStreamingQuality: {value: 2}}, {allowCardRebuild: false, fullSync: true});
        await flushAsync(10);

        // metaCam resolves states and writes value 2; permCam falls back after permanent error; transCam skips write.
        assert.equal(
          sent.some(
            (m) =>
              m.command === 'device.set_property' &&
              m.serialNumber === metaCam.getSerial() &&
              m.name === 'videoStreamingQuality' &&
              m.value === 2
          ),
          true
        );
        assert.equal(metaCam.getTelemetry().needsQualityMetadataLookup(), false);
        assert.equal(permCam.getTelemetry().needsQualityMetadataLookup(), false);
        assert.equal(transCam.getTelemetry().needsQualityMetadataLookup(), true);
        assert.equal(
          sent.some((m) => m.command === 'device.set_property' && m.serialNumber === transCam.getSerial()),
          false
        );
        assert.equal(
          sent.some((m) => m.command === 'device.set_property' && m.serialNumber === numCam.getSerial()),
          false
        );

        // Mismatched numeric target warns and updates directly without metadata lookup.
        sent.length = 0;
        const numCamMismatch = new Camera({
          serial: 'SN0000000855',
          name: 'qual_num_mismatch',
          mode: 'custom',
          streaming_quality: 3,
          station_serial: 'T8030P0000000850',
        });
        applyDeviceProperties(
          numCamMismatch,
          {videoStreamingQuality: {value: 1}},
          {allowCardRebuild: false, fullSync: true}
        );
        await flushAsync(8);
        assert.equal(
          sent.some(
            (m) =>
              m.command === 'device.set_property' &&
              m.serialNumber === numCamMismatch.getSerial() &&
              m.name === 'videoStreamingQuality' &&
              m.value === 3
          ),
          true
        );
        assert.equal(
          sent.some((m) => m.command === 'device.get_properties_metadata'),
          false
        );
      } finally {
        stopWsClient();
      }
    }
  );

  it(
    'Verify: checkHardwareRecordingSettings updates mismatched props, skips aligned props, ' +
      'and deduplicates concurrent runs',
    async () => {
      const cam = new Camera({
        serial: 'SN0000000856',
        name: 'rec_settings_cam',
        mode: 'p2p',
        power_mode: 'surveillance',
        station_serial: 'T8030P0000000856',
      });
      const alignedCam = new Camera({
        serial: 'SN0000000857',
        name: 'rec_aligned_cam',
        mode: 'p2p',
        power_mode: 'surveillance',
        station_serial: 'T8030P0000000856',
      });
      /** @type {Array<{command: string, serialNumber?: string, name?: string, value?: unknown}>} */
      const sent = [];
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push({
          command: String(msg.command || ''),
          serialNumber: typeof msg.serialNumber === 'string' ? msg.serialNumber : undefined,
          name: typeof msg.name === 'string' ? msg.name : undefined,
          value: msg.value,
        });
        queueMicrotask(() => {
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      };
      try {
        const cams = [cam, alignedCam];
        configureEufyClientHooks({
          cams,
          bySerial: new Map(cams.map((c) => [c.getSerial(), c])),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        sent.length = 0;
        applyDeviceProperties(cam, {powerWorkingMode: {value: 0}}, {allowCardRebuild: false, fullSync: true});
        // Immediate duplicate call while recording sync is in flight is deduplicated.
        applyDeviceProperties(cam, {powerWorkingMode: {value: 0}}, {allowCardRebuild: false, fullSync: true});
        applyDeviceProperties(alignedCam, {powerWorkingMode: {value: 1}}, {allowCardRebuild: false, fullSync: true});
        await flushAsync(10);

        const camWrites = sent.filter((m) => m.command === 'device.set_property' && m.serialNumber === cam.getSerial());
        assert.equal(camWrites.length, 1);
        assert.equal(camWrites[0].name, 'powerWorkingMode');
        assert.equal(camWrites[0].value, 1);
        assert.equal(
          sent.some((m) => m.command === 'device.set_property' && m.serialNumber === alignedCam.getSerial()),
          false
        );
      } finally {
        stopWsClient();
      }
    }
  );

  it(
    'Verify: setCameraPropertyDetailed serializes writes, guards socket rotation, ' +
      'classifies permanent rejections, catches throws, and refreshes missing RTSP URL',
    async (t) => {
      const cam = new Camera({
        serial: 'SN0000000858',
        name: 'set_prop_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000858',
      });
      /** @type {FakeWebSocket[]} */
      const sockets = [];
      class TrackingWs extends FakeWebSocket {
        /** @param {string} url */
        constructor(url) {
          super(url);
          sockets.push(this);
        }
      }
      /** @type {string[]} */
      const events = [];
      /** @type {Array<() => void>} */
      const held = [];
      let holdNextWrite = false;
      /** @type {string|null} */
      let failCode = null;
      let replyRtspUrl = '';
      /** @type {string[]} */
      const warnings = [];
      const origWarn = log.warn;
      log.warn = (_scope, ...args) => warnings.push(args.join(' '));

      FakeWebSocket.onSend = (sock, msg) => {
        if (msg.command === 'device.set_property') {
          events.push('send:' + msg.name + '=' + msg.value);
          if (holdNextWrite) {
            holdNextWrite = false;
            held.push(() => {
              sock.emit(
                'message',
                JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}})
              );
            });
            return;
          }
          queueMicrotask(() => {
            sock.emit(
              'message',
              JSON.stringify(
                failCode
                  ? {type: 'result', messageId: msg.messageId, success: false, errorCode: failCode}
                  : {type: 'result', messageId: msg.messageId, success: true, result: {}}
              )
            );
          });
          return;
        }
        queueMicrotask(() => {
          const result =
            msg.command === 'start_listening'
              ? {state: {driver: {connected: true}, stations: [], devices: []}}
              : msg.command === 'device.get_properties'
                ? {
                    properties: {
                      stationSerialNumber: {value: 'T8030P0000000858'},
                      rtspStream: {value: true},
                      rtspStreamUrl: {value: replyRtspUrl},
                    },
                  }
                : {};
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      };

      try {
        // Closed socket returns failed write immediately.
        assert.deepEqual(await setCameraPropertyDetailed(cam, 'light', true), {
          ok: false,
          permanentRejection: false,
        });

        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: TrackingWs,
          isShuttingDown: () => false,
        });
        connectWs();
        sockets[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // Serialization: second write starts only after first settles.
        holdNextWrite = true;
        const w1 = setCameraPropertyDetailed(cam, 'light', false);
        const w2 = setCameraPropertyDetailed(cam, 'light', true);
        await flushAsync(4);
        assert.deepEqual(events, ['send:light=false']);
        held.shift()?.();
        const [r1, r2] = await Promise.all([w1, w2]);
        assert.deepEqual(r1, {ok: true, permanentRejection: false});
        assert.deepEqual(r2, {ok: true, permanentRejection: false});
        assert.deepEqual(events, ['send:light=false', 'send:light=true']);

        // Socket rotation guard: write queued on sock1 skips sending once sock2 replaces it.
        events.length = 0;
        holdNextWrite = true;
        const stale1 = setCameraPropertyDetailed(cam, 'light', false);
        const stale2 = setCameraPropertyDetailed(cam, 'light', true);
        await flushAsync(4);
        assert.deepEqual(events, ['send:light=false']);
        connectWs();
        sockets[1].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);
        const [sr1, sr2] = await Promise.all([stale1, stale2]);
        assert.deepEqual(sr1, {ok: false, permanentRejection: false});
        assert.deepEqual(sr2, {ok: false, permanentRejection: false});
        assert.equal(events.length, 1);

        // Permanent rejections set permanentRejection: true and log unsupported message.
        for (const code of ['device_invalid_property', 'device_not_supported', 'read_only_property']) {
          failCode = code;
          warnings.length = 0;
          const res = await setCameraPropertyDetailed(cam, 'videoStreamingQuality', 2);
          assert.deepEqual(res, {ok: false, permanentRejection: true});
          assert.equal(
            warnings.some((w) => w.includes('unsupported by device, skipping retries')),
            true
          );
        }
        assert.equal(await setCameraProperty(cam, 'light', false), false);

        // Post-enable rtspStream=true refreshes missing RTSP URL via device.get_properties.
        failCode = null;
        replyRtspUrl = 'rtsp://192.0.2.58/live0';
        assert.equal(cam.getRtspUrl(), '');
        assert.equal(await setCameraProperty(cam, 'rtspStream', true), true);
        assert.equal(cam.getRtspUrl(), 'rtsp://192.0.2.58/live0');

        // Thrown error inside session.call is caught, warned, and returned as failed outcome.
        t.mock.method(eufySession, 'call', async () => {
          throw new Error('rpc boom');
        });
        warnings.length = 0;
        const thrownRes = await setCameraPropertyDetailed(cam, 'light', true);
        assert.deepEqual(thrownRes, {ok: false, permanentRejection: false});
        assert.equal(
          warnings.some((w) => w.includes('rpc boom')),
          true
        );
      } finally {
        log.warn = origWarn;
        stopWsClient();
      }
    }
  );

  it(
    'Verify: startTelemetryPoller polls periodically until stopTelemetryPoller, ' +
      'and no_reply keeps cloudDriverOffline false and skips device.get_properties',
    async (t) => {
      t.mock.timers.enable({apis: ['setInterval', 'setTimeout', 'Date'], now: 1_900_000_000_000});
      const onlineCam = new Camera({
        serial: 'SN0000000859',
        name: 'poller_online_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000859',
        startup_snapshot: false,
      });
      /** @type {string[]} */
      const sent = [];
      /** @type {Camera[]} */
      const resumed = [];
      let failPollNoReply = false;
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push(String(msg.command || ''));
        queueMicrotask(() => {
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
          if (msg.command === 'driver.poll_refresh' && failPollNoReply) {
            sock.emit(
              'message',
              JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'no_reply'})
            );
            return;
          }
          if (msg.command === 'device.get_properties') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {properties: {state: {value: 1}, battery: {value: 80}}},
              })
            );
            return;
          }
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
          );
        });
      };

      try {
        configureEufyClientHooks({
          cams: [onlineCam],
          bySerial: new Map([[onlineCam.getSerial(), onlineCam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
          onDeviceOnlineResume: (c) => resumed.push(c),
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // startTelemetryPoller triggers device.get_properties on interval; stopTelemetryPoller halts ticks.
        sent.length = 0;
        startTelemetryPoller();
        t.mock.timers.tick(TELEMETRY_POLL_MS);
        await flushAsync(6);
        assert.equal(sent.filter((c) => c === 'device.get_properties').length, 1);

        stopTelemetryPoller();
        sent.length = 0;
        t.mock.timers.tick(TELEMETRY_POLL_MS * 2);
        await flushAsync(6);
        assert.equal(sent.length, 0);

        // no_reply on forced driver.poll_refresh leaves cloudDriverOffline false, skips get_properties, resumes cam.
        sent.length = 0;
        resumed.length = 0;
        failPollNoReply = true;
        await fetchAllCameraTelemetry(true);
        assert.equal(eufySession.isCloudDriverOffline(), false);
        assert.equal(sent.includes('device.get_properties'), false);
        assert.equal(resumed.includes(onlineCam), true);
      } finally {
        stopTelemetryPoller();
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );

  it(
    'Verify: rtspStream=false clears observed-true latch and re-enables RTSP, ' +
      'while explicit check latch stays intact',
    async () => {
      const observedCam = new Camera({
        serial: 'SN0000000860',
        name: 'observed_clear_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000860',
      });
      const explicitCam = new Camera({
        serial: 'SN0000000861',
        name: 'explicit_keep_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000860',
      });
      explicitCam.setRtspPropertyChecked(true);
      /** @type {string[]} */
      const setProps = [];
      FakeWebSocket.onSend = (sock, msg) => {
        if (msg.command === 'device.set_property') {
          setProps.push(msg.serialNumber + ':' + msg.name + '=' + msg.value);
        }
        queueMicrotask(() => {
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      };
      try {
        const cams = [observedCam, explicitCam];
        configureEufyClientHooks({
          cams,
          bySerial: new Map(cams.map((c) => [c.getSerial(), c])),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        applyDeviceProperties(
          observedCam,
          {rtspStream: true, rtspStreamUrl: 'rtsp://192.0.2.60/live0'},
          {allowCardRebuild: false, fullSync: false}
        );
        assert.equal(observedCam.hasRtspPropertyChecked(), true);
        assert.equal(eufySession.isRtspCheckedByObservedTrue(observedCam), true);

        setProps.length = 0;
        applyDeviceProperties(observedCam, {rtspStream: false}, {allowCardRebuild: false, fullSync: false});
        applyDeviceProperties(explicitCam, {rtspStream: false}, {allowCardRebuild: false, fullSync: false});
        await flushAsync(8);

        assert.equal(eufySession.isRtspCheckedByObservedTrue(observedCam), false);
        assert.deepEqual(setProps, [observedCam.getSerial() + ':rtspStream=true']);
        assert.equal(explicitCam.hasRtspPropertyChecked(), true);
      } finally {
        stopWsClient();
      }
    }
  );

  it('populates Camera PtzState when applyDeviceProperties observes PTZ properties', () => {
    const cam = new Camera({serial: 'SN0000001090', name: 'sync_ptz_cam', mode: 'p2p', startup_snapshot: false});
    assert.equal(cam.getPtz().isSupported(), false);
    applyDeviceProperties(
      cam,
      {state: {value: 1}, battery: {value: 80}, panTilt: {value: true}},
      {allowCardRebuild: false, fullSync: true}
    );
    assert.equal(cam.getPtz().isSupported(), true);
  });

  it('Verify: skips missing opted-in power_mode/streaming_quality props with one-time WARN', () => {
    const cam = new Camera({
      serial: 'SN0000001099',
      name: 'missing_tuning_props',
      mode: 'p2p',
      power_mode: 'battery',
      streaming_quality: 'high',
    });
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      applyDeviceProperties(cam, {state: {value: 1}, battery: {value: 80}}, {allowCardRebuild: false, fullSync: true});
      applyDeviceProperties(cam, {state: {value: 1}, battery: {value: 79}}, {allowCardRebuild: false, fullSync: true});
    } finally {
      log.warn = origWarn;
    }
    assert.equal(warns.filter((m) => m.includes('power_mode') && m.includes('powerWorkingMode')).length, 1);
    assert.equal(warns.filter((m) => m.includes('streaming_quality') && m.includes('videoStreamingQuality')).length, 1);
    assert.equal(cam.hasServiceDisruption(), false);
  });
});
