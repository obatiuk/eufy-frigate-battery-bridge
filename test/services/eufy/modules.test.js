/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for split Eufy WebSocket client modules:
 * src/services/eufy/{ws-transport,telemetry-sync,station-recovery}.js and src/services/eufy-client.js re-exports.
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');

const {
  INBOUND_WS_MESSAGE_KINDS,
  PROPERTY_SYNC_KINDS,
  EufyWsSession,
  eufySession,
  resetEufyWsSession,
  registerEufySubsystems,
  configureEufyClientHooks,
  isWsReady,
  isWsSettledForEvents,
  canRunStartupProbeNow,
  parseInboundWsMessage,
  formatRpcError,
  computeWsReconnectDelayMs,
  call,
  connectWs,
  stopWsClient,
} = require('../../../src/services/eufy/ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  runEpochGuardedSync,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  stopTelemetryPoller,
  extractRecognizedPerson,
} = require('../../../src/services/eufy/telemetry-sync');
const {Camera} = require('../../../src/domain/camera');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {Telemetry} = require('../../../src/domain/telemetry');
const {
  isStationRecycling,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
} = require('../../../src/services/eufy/station-recovery');
const eufyClient = require('../../../src/services/eufy-client');
const {StationRegistry, stations} = require('../../../src/domain/station');
const {log} = require('../../../src/logger');

/**
 * Minimal deterministic WebSocket fake for testing JSON-RPC and handshake frames.
 */
class FakeWebSocket extends EventEmitter {
  /**
   * @param {string} url - Target WebSocket URL.
   */
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1;
    /** @type {Array<Record<string, unknown>>} */
    this.sent = [];
    FakeWebSocket.lastInstance = this;
  }

  /**
   * @param {string} raw - Serialized JSON command frame.
   * @param {(err?: Error|null) => void} [cb] - Send completion callback.
   */
  send(raw, cb) {
    const parsed = JSON.parse(raw);
    this.sent.push(parsed);
    if (cb) {
      cb(null);
    }
    if (FakeWebSocket.onSend) {
      FakeWebSocket.onSend(this, parsed);
    }
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}
/** @type {FakeWebSocket|null} */
FakeWebSocket.lastInstance = null;
/** @type {((sock: FakeWebSocket, msg: Record<string, unknown>) => void)|null} */
FakeWebSocket.onSend = null;

describe('src/services/eufy split modules', () => {
  afterEach(() => {
    if (FakeWebSocket.lastInstance && FakeWebSocket.lastInstance.readyState === 1) {
      configureEufyClientHooks({isShuttingDown: () => true});
      FakeWebSocket.lastInstance.close();
    }
    FakeWebSocket.lastInstance = null;
    FakeWebSocket.onSend = null;
    configureEufyClientHooks({cams: [], bySerial: new Map(), isShuttingDown: () => false});
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('handles RPC formatting, readiness windows, and JSON-RPC correlation in ws-transport.js', async () => {
    // Verify ws-transport formats compound RPC errors, returns ws_closed when disconnected, and correlates replies.
    assert.equal(formatRpcError({errorCode: 'unknown_error', message: 'timeout'}), 'unknown_error (timeout)');
    assert.equal(formatRpcError({errorCode: 'station_not_connected'}), 'station_not_connected');
    assert.equal(formatRpcError(null), 'unknown');

    assert.deepEqual(await call({command: 'driver.is_connected'}), {success: false, errorCode: 'ws_closed'});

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
      } else if (msg.command === 'driver.is_connected') {
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
        );
      }
    };

    configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
    connectWs();
    assert.ok(FakeWebSocket.lastInstance);
    FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(isWsReady(), true);
    const futureNow = Date.now() + 10_000;
    assert.equal(isWsSettledForEvents(futureNow, 5_000), true);
    assert.equal(canRunStartupProbeNow(futureNow, 6_000), true);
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

  it('reconnects disconnected HomeBase stations and tracks activity in station-recovery.js', async () => {
    // Verify station-recovery sends station.connect when station.is_connected reports connected=false.
    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'set_api_schema' || msg.command === 'station.connect') {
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
      } else if (msg.command === 'station.is_connected') {
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: false}})
        );
      }
    };

    configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
    connectWs();
    assert.ok(FakeWebSocket.lastInstance);
    FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(isStationRecycling('SN0000000010'), false);
    const recovered = await recoverUnresponsiveStation('SN0000000010', 'wake_timeout', false);
    assert.equal(recovered, true);
    assert.equal(stations.get('SN0000000010').disconnected, false);
    noteStationActivity('SN0000000010');
    assert.equal(stations.get('SN0000000010').known, true);
  });

  it('re-exports the split module API unchanged from src/services/eufy-client.js', () => {
    // Verify existing callers importing src/services/eufy-client.js receive the exact same function references.
    assert.equal(eufyClient.configureEufyClientHooks, configureEufyClientHooks);
    assert.equal(eufyClient.call, call);
    assert.equal(eufyClient.connectWs, connectWs);
    assert.equal(eufyClient.isTrackedPropertyEvent, isTrackedPropertyEvent);
    assert.equal(eufyClient.resolvePropertyTriggerEvent, resolvePropertyTriggerEvent);
    assert.equal(eufyClient.extractRecognizedPerson, extractRecognizedPerson);
    assert.equal(eufyClient.recoverUnresponsiveStation, recoverUnresponsiveStation);
    assert.equal(eufyClient.noteStationActivity, noteStationActivity);
  });

  it('logs a soft warning on outdated eufy-security-ws version handshake while continuing listening', async () => {
    // Verify ws-transport warns when serverVersion < 1.9.9 or maxSchemaVersion < 18 without blocking startup.
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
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
      }
    };

    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit(
        'message',
        JSON.stringify({type: 'version', serverVersion: '1.9.8', maxSchemaVersion: 17})
      );
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(isWsReady(), true);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('1.9.8') && warnings[0].includes('1.9.9'), true);
      assert.equal(warnings[0].includes('17') && warnings[0].includes('18'), true);
    } finally {
      log.warn = origWarn;
    }
  });

  it('catches async message handler rejections and exposes stopWsClient / stopTelemetryPoller', async () => {
    // Verify socket.on('message') catches async version handshake errors and stop helpers clean up background timers.
    assert.equal(typeof stopWsClient, 'function');
    assert.equal(typeof stopTelemetryPoller, 'function');
    assert.equal(eufyClient.stopWsClient, stopWsClient);
    assert.equal(eufyClient.stopTelemetryPoller, stopTelemetryPoller);

    /** @type {string[]} */
    const errors = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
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
      }
    };
    registerEufySubsystems({
      onEnsureInitialConnected: async () => {
        throw new Error('simulated handshake boom');
      },
    });
    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(
        errors.some((line) => line.includes('simulated handshake boom')),
        true
      );
      stopWsClient();
      assert.equal(isWsReady(), false);
    } finally {
      log.error = origError;
      registerEufySubsystems({onEnsureInitialConnected: async () => {}});
    }
  });

  it('computes bounded exponential reconnect backoff with jitter in computeWsReconnectDelayMs', () => {
    // Verify initial reconnect stays around 10s while consecutive failures back off with jitter up to 60s max.
    assert.equal(typeof computeWsReconnectDelayMs, 'function');
    const firstMin = computeWsReconnectDelayMs(0, () => 0);
    const firstMax = computeWsReconnectDelayMs(0, () => 1);
    assert.equal(Math.round(firstMin / 1000), 10);
    assert.equal(Math.round(firstMax / 1000), 10);
    assert.equal(firstMax > firstMin, true, 'attempt 0 still applies sub-second jitter');

    const secondLow = computeWsReconnectDelayMs(1, () => 0);
    const secondHigh = computeWsReconnectDelayMs(1, () => 1);
    assert.equal(secondLow >= 16_000 && secondLow <= 20_000, true);
    assert.equal(secondHigh >= 20_000 && secondHigh <= 24_000, true);
    assert.equal(secondHigh > secondLow, true);

    const capped = computeWsReconnectDelayMs(8, () => 1);
    assert.equal(capped <= 60_000, true);
    assert.equal(capped >= 48_000, true);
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

  it(
    'resolves call() cleanly when ws.send throws synchronously and aborts ' + 'handshake when set_api_schema fails',
    async (t) => {
      // Verify call() catches synchronous ws.send throws and set_api_schema failure skips start_listening.
      t.mock.timers.enable({apis: ['setTimeout']});
      /** @type {string[]} */
      const errors = [];
      const origError = log.error;
      log.error = (_scope, ...args) => errors.push(args.join(' '));

      let socketsCreated = 0;
      class SchemaFailWs extends FakeWebSocket {
        constructor(/** @type {string} */ url) {
          super(url);
          socketsCreated += 1;
        }
      }

      FakeWebSocket.onSend = (sock, msg) => {
        if (msg.command === 'set_api_schema') {
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'schema_incompatible'})
          );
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
        }
      };

      try {
        const cam = new Camera({serial: 'T8161T0000000098', name: 'side_yard', station_serial: 'T8030P0000000010'});
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: SchemaFailWs,
          isShuttingDown: () => false,
          onDeviceOnlineResume: () => {},
        });
        connectWs();
        assert.equal(socketsCreated, 1);
        const firstSock = FakeWebSocket.lastInstance;
        assert.ok(firstSock);

        firstSock.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        assert.deepEqual(
          firstSock.sent.map((m) => m.command),
          ['set_api_schema']
        );
        assert.equal(isWsReady(), false);
        assert.equal(
          errors.some((line) => line.includes('set_api_schema failed') && line.includes('schema_incompatible')),
          true
        );

        // Synchronous throw from ws.send inside call() must resolve {success: false} without rejecting
        firstSock.send = () => {
          throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
        };
        const sendThrowRes = await call({command: 'driver.is_connected'});
        assert.equal(sendThrowRes.success, false);
        assert.equal(sendThrowRes.errorCode, 'WebSocket is not open: readyState 2 (CLOSING)');

        // Scheduled reconnect timer from failed set_api_schema reconnects after ~10s
        t.mock.timers.tick(11_000);
        assert.equal(socketsCreated, 2);
      } finally {
        log.error = origError;
        stopWsClient();
      }
    }
  );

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

  it('passes 2-arg (cam, attempt) SessionAttempt guards through station-recovery.js helpers', async () => {
    // Verify station-recovery RTSP/P2P wake helpers take (cam, attempt) instead of 3-arg triples and abort when stale.
    assert.equal(ensureStationReadyForP2pRetry.length, 2);
    assert.equal(prepareRtspWakeAttempt.length, 2);
    assert.equal(ensureRtspUrlAfterWakeStart.length, 2);
    assert.equal(refreshMissingRtspUrlOnStart.length, 2);

    const cam = new Camera({
      serial: 'SN0000000804',
      name: 'rtsp_attempt_cam',
      mode: 'rtsp',
      station_serial: 'SN0000000800',
    });
    cam.beginSession('rtsp', 1_000, true);
    const staleAttempt = cam.captureSessionAttempt('rtsp');
    cam.endSession(2_000, {hadVideo: false, closedMode: 'rtsp'});

    FakeWebSocket.onSend = (sock, msg) => {
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
    };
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
    FakeWebSocket.lastInstance.sent.length = 0;

    await prepareRtspWakeAttempt(cam, staleAttempt);
    await ensureRtspUrlAfterWakeStart(cam, staleAttempt);
    await ensureStationReadyForP2pRetry(cam, staleAttempt);
    assert.deepEqual(FakeWebSocket.lastInstance.sent, []);
  });

  it(
    'encapsulates transport, hook, RPC correlation, and property-sync state in isolated ' + 'EufyWsSession instances',
    async (t) => {
      // Verify EufyWsSession constructs isolated state, resets in one call, and leaves zero module-level let globals
      // or circular require() dependencies across src/services/eufy/*.
      assert.equal(typeof EufyWsSession, 'function');
      assert.equal(eufyClient.EufyWsSession, EufyWsSession);
      assert.equal(eufyClient.resetEufyWsSession, resetEufyWsSession);
      assert.equal(eufySession instanceof EufyWsSession, true);
      assert.deepEqual(PROPERTY_SYNC_KINDS, {QUALITY: 'quality', RECORDING: 'recording', RTSP: 'rtsp'});
      assert.equal(Object.isFrozen(PROPERTY_SYNC_KINDS), true);

      t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
      /** @type {Array<Record<string, unknown>>} */
      const isolatedEvents = [];
      const isoCam = new Camera({serial: 'SN0000000811', name: 'iso_eufy_cam', station_serial: 'SN0000000810'});
      const isoStations = new StationRegistry();

      class IsolatedWs extends EventEmitter {
        /**
         * @param {string} url - Target WebSocket URL.
         */
        constructor(url) {
          super();
          this.url = url;
          this.readyState = 1;
          /** @type {Array<Record<string, unknown>>} */
          this.sent = [];
          IsolatedWs.last = this;
        }
        /**
         * @param {string} raw - Outbound JSON command.
         * @param {(err?: Error|null) => void} [cb] - Send callback.
         */
        send(raw, cb) {
          const parsed = JSON.parse(raw);
          this.sent.push(parsed);
          if (cb) cb(null);
          setImmediate(() => {
            const result =
              parsed.command === 'start_listening'
                ? {state: {driver: {connected: true}, stations: [], devices: []}}
                : {connected: true};
            this.emit('message', JSON.stringify({type: 'result', messageId: parsed.messageId, success: true, result}));
          });
        }
        close() {
          this.readyState = 3;
          this.emit('close');
        }
      }
      /** @type {IsolatedWs|null} */
      IsolatedWs.last = null;

      const session = new EufyWsSession({
        cams: [isoCam],
        bySerial: new Map([[isoCam.getSerial(), isoCam]]),
        WebSocket: IsolatedWs,
        stationRegistry: isoStations,
        isShuttingDown: () => false,
        onEvent: (ev) => isolatedEvents.push(ev),
      });

      // Isolated session connects and correlates RPCs while default module facade stays disconnected and empty.
      assert.equal(isWsReady(), false);
      assert.deepEqual(eufySession.getCams(), []);
      session.connect();
      const isoSock = /** @type {IsolatedWs|null} */ (IsolatedWs.last);
      assert.ok(isoSock);
      isoSock.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      assert.equal(session.isReady(), true);
      assert.equal(isWsReady(), false, 'isolated EufyWsSession must not mutate default eufySession readiness');
      assert.equal(session.findCameraBySerial('SN0000000811'), isoCam);
      assert.equal(session.isSettledForEvents(Date.now() + 10_000, 5_000), true);

      const rpcRes = await session.call({command: 'driver.is_connected'});
      assert.equal(rpcRes.success, true);

      isoSock.emit('message', JSON.stringify({type: 'event', event: {source: 'device', event: 'rings'}}));
      assert.equal(isolatedEvents.length, 1);

      // Property-sync chains, in-flight maps, poll-refresh cooldown, coalesced fetches, and poller live on session.
      const writeRes = await session.enqueuePropertyWrite('SN0000000811', async () =>
        Object.freeze({ok: true, permanentRejection: false})
      );
      assert.equal(writeRes.ok, true);
      assert.equal(session.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.QUALITY, 'SN0000000811'), false);
      const qualityMap = session.getPropertySyncMap(PROPERTY_SYNC_KINDS.QUALITY);
      qualityMap.set('SN0000000811', {});
      assert.equal(session.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.QUALITY, 'SN0000000811'), true);

      assert.equal(session.isOfflinePollRefreshDue(100_000, 60_000), true);
      session.markPollRefreshed(100_000);
      assert.equal(session.isOfflinePollRefreshDue(120_000, 60_000), false);
      assert.equal(session.isOfflinePollRefreshDue(160_000, 60_000), true);

      let passRuns = 0;
      await Promise.all([
        session.runCoalescedTelemetryFetch(false, async () => {
          passRuns += 1;
          await flushAsync(2);
        }),
        session.runCoalescedTelemetryFetch(false, async () => {
          passRuns += 1;
        }),
      ]);
      assert.equal(passRuns, 1);

      let pollTicks = 0;
      session.startTelemetryPoller(1_000, () => {
        pollTicks += 1;
      });
      t.mock.timers.tick(2_500);
      assert.equal(pollTicks, 2);

      // Single-call reset clears transport, hooks, RPC correlation, timers, and property-sync state.
      session.reset();
      assert.equal(session.isReady(), false);
      assert.equal(session.isInitialTelemetryLoaded(), false);
      assert.deepEqual(session.getCams(), []);
      assert.equal(session.findCameraBySerial('SN0000000811'), undefined);
      assert.equal(session.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.QUALITY, 'SN0000000811'), false);
      assert.equal(session.isOfflinePollRefreshDue(120_000, 60_000), true);
      t.mock.timers.tick(2_000);
      assert.equal(pollTicks, 2, 'reset() must stop the session telemetry poller');

      // Default facade resetEufyWsSession() resets default session and restores wired subsystems in one call.
      registerEufySubsystems({
        onEnsureInitialConnected: async () => {
          throw new Error('temporary override');
        },
      });
      configureEufyClientHooks({cams: [isoCam], bySerial: new Map([[isoCam.getSerial(), isoCam]])});
      resetEufyWsSession();
      assert.deepEqual(eufySession.getCams(), []);
      assert.equal(isWsReady(), false);

      // Structural checks: zero module-level let globals, no import-time registerEufySubsystems in leaf modules,
      // and zero circular require() dependencies across src/.
      const repoRoot = path.resolve(__dirname, '../../..');
      for (const rel of [
        'src/services/eufy-client.js',
        'src/services/eufy/ws-transport.js',
        'src/services/eufy/telemetry-sync.js',
        'src/services/eufy/station-recovery.js',
      ]) {
        const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.equal(/^let\s+/m.test(code), false, rel + ' must not declare module-level let state');
      }
      for (const leafRel of ['src/services/eufy/telemetry-sync.js', 'src/services/eufy/station-recovery.js']) {
        const leafCode = fs.readFileSync(path.join(repoRoot, leafRel), 'utf8');
        assert.equal(
          leafCode.includes('registerEufySubsystems('),
          false,
          leafRel + ' must not perform import-time registerEufySubsystems() side effects'
        );
      }

      const srcRoot = path.join(repoRoot, 'src');
      /** @param {string} dir @returns {string[]} */
      const listJs = (dir) =>
        fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
          const abs = path.join(dir, entry.name);
          return entry.isDirectory() ? listJs(abs) : abs.endsWith('.js') ? [abs] : [];
        });
      const allSrc = new Set(listJs(srcRoot));
      /** @param {string} fromFile @param {string} spec @returns {string|null} */
      const resolveLocal = (fromFile, spec) => {
        if (!spec.startsWith('.')) return null;
        const base = path.resolve(path.dirname(fromFile), spec);
        for (const cand of [base, base + '.js', path.join(base, 'index.js')]) {
          if (allSrc.has(cand)) return cand;
        }
        return null;
      };
      const visiting = new Set();
      const visited = new Set();
      /** @type {string[]} */
      const cycles = [];
      /** @param {string} file @param {string[]} stack */
      const dfs = (file, stack) => {
        if (visiting.has(file)) {
          cycles.push([...stack, file].map((p) => path.relative(repoRoot, p)).join(' -> '));
          return;
        }
        if (visited.has(file)) return;
        visiting.add(file);
        const src = fs.readFileSync(file, 'utf8');
        for (const m of src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          const target = resolveLocal(file, m[1]);
          if (target) dfs(target, [...stack, file]);
        }
        visiting.delete(file);
        visited.add(file);
      };
      for (const file of [...allSrc].sort()) {
        dfs(file, []);
      }
      assert.deepEqual(cycles, [], 'Circular require() dependencies detected: ' + cycles.join('; '));
    }
  );

  it('parses inbound WebSocket frames via parseInboundWsMessage into frozen discriminated kinds', async () => {
    // Verify R-08e narrows raw WebSocket frames once at the wire boundary into frozen version/result/event/invalid
    // objects and guards socket message handling against null or non-object JSON payloads.
    assert.equal(typeof parseInboundWsMessage, 'function');
    assert.equal(eufyClient.parseInboundWsMessage, parseInboundWsMessage);
    assert.deepEqual(INBOUND_WS_MESSAGE_KINDS, {
      VERSION: 'version',
      RESULT: 'result',
      EVENT: 'event',
      INVALID: 'invalid',
    });
    assert.equal(Object.isFrozen(INBOUND_WS_MESSAGE_KINDS), true);

    const verMsg = parseInboundWsMessage(
      Buffer.from(JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}), 'utf8')
    );
    assert.equal(Object.isFrozen(verMsg), true);
    assert.equal(verMsg.kind, 'version');
    if (verMsg.kind === 'version') {
      assert.equal(verMsg.serverVersion, '1.9.9');
      assert.equal(verMsg.maxSchemaVersion, 21);
      assert.equal(verMsg.message.type, 'version');
    }

    const resMsg = parseInboundWsMessage(
      JSON.stringify({type: 'result', messageId: 'b7', success: true, result: {connected: true}})
    );
    assert.equal(Object.isFrozen(resMsg), true);
    assert.equal(resMsg.kind, 'result');
    if (resMsg.kind === 'result') {
      assert.equal(resMsg.messageId, 'b7');
      assert.equal(resMsg.response.success, true);
    }

    const evMsg = parseInboundWsMessage(
      JSON.stringify({type: 'event', event: {source: 'device', event: 'person detected', serialNumber: 'SN0000000812'}})
    );
    assert.equal(Object.isFrozen(evMsg), true);
    assert.equal(evMsg.kind, 'event');
    if (evMsg.kind === 'event') {
      assert.equal(evMsg.event.event, 'person detected');
    }

    const emptyEvMsg = parseInboundWsMessage(JSON.stringify({type: 'event', event: null}));
    assert.equal(emptyEvMsg.kind, 'event');
    if (emptyEvMsg.kind === 'event') {
      assert.deepEqual(emptyEvMsg.event, {});
    }

    const badJson = parseInboundWsMessage('{truncated');
    assert.equal(Object.isFrozen(badJson), true);
    assert.equal(badJson.kind, 'invalid');
    if (badJson.kind === 'invalid') {
      assert.equal(badJson.malformedJson, true);
      assert.equal(badJson.error.length > 0, true);
    }

    for (const nonObjRaw of ['null', '[]', '42', '"hello"']) {
      const nonObj = parseInboundWsMessage(nonObjRaw);
      assert.equal(nonObj.kind, 'invalid');
      if (nonObj.kind === 'invalid') {
        assert.equal(nonObj.malformedJson, true);
      }
    }

    const missingId = parseInboundWsMessage(JSON.stringify({type: 'result', success: true}));
    assert.equal(missingId.kind, 'invalid');
    if (missingId.kind === 'invalid') {
      assert.equal(missingId.malformedJson, false);
    }

    const unknownType = parseInboundWsMessage(JSON.stringify({type: 'custom_notice'}));
    assert.equal(unknownType.kind, 'invalid');
    if (unknownType.kind === 'invalid') {
      assert.equal(unknownType.malformedJson, false);
    }

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', 'null');
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'custom_notice'}));
      await flushAsync(2);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('ignoring malformed eufy-security-ws message'), true);
    } finally {
      log.warn = origWarn;
    }
  });

  it('skips trigger warning scans on partial sensor updates while checking fullSync and toggles', (t) => {
    // Verify R-11 Slice 2: applyDeviceProperties skips consumeTriggerDetectionWarning() on partial wifiRssi, battery,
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

  it('dispatches inbound WebSocket event and result frames synchronously without per-packet Promises', () => {
    // Verify R-11 Slice 3: EufyWsSession attaches a synchronous 'message' listener so high-rate P2P and backfill
    // event frames do not allocate a Promise per packet.
    /** @type {Array<Record<string, unknown>>} */
    const received = [];
    configureEufyClientHooks({
      cams: [],
      bySerial: new Map(),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
      onEvent: (ev) => received.push(ev),
    });
    connectWs();
    const sock = FakeWebSocket.lastInstance;
    assert.ok(sock);
    const msgListeners = sock.listeners('message');
    assert.equal(msgListeners.length, 1);
    assert.equal(msgListeners[0].constructor.name, 'Function', 'WebSocket message listener must be synchronous');

    const ret = msgListeners[0](
      JSON.stringify({type: 'event', event: {source: 'device', event: 'livestream video data'}})
    );
    assert.equal(ret, undefined, 'Synchronous message listener must not allocate or return a Promise');
    assert.equal(received.length, 1);
    assert.equal(received[0].event, 'livestream video data');
  });

  it('routes station-recovery.js and telemetry-sync.js session checks via Camera.getSession()', async (t) => {
    // Verify station-recovery.js and telemetry-sync.js reach StreamSession directly via Camera.getSession() (R-15 B7).
    const cam = new Camera({
      serial: 'SN0000000840',
      name: 'station_active_cam',
      station_serial: 'T8030P0000000840',
      startup_snapshot: false,
    });
    const getSessionSpy = t.mock.method(Camera.prototype, 'getSession');
    const activeVideoSpy = t.mock.method(StreamSession.prototype, 'hasActiveVideoFlow');

    FakeWebSocket.onSend = (sock, msg) => {
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : {connected: true};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      cam.beginSession('p2p', 1_000, true);
      cam.getSession().setGotVideo(true);

      const beforeRecoveryCalls = getSessionSpy.mock.callCount();
      const recycled = await recoverUnresponsiveStation('T8030P0000000840', 'test_active_video', true);
      assert.equal(recycled, false, 'Station with active video flow must not be recycled');
      assert.equal(activeVideoSpy.mock.callCount(), 1);
      assert.equal(getSessionSpy.mock.callCount() > beforeRecoveryCalls, true);

      const beforeSyncCalls = getSessionSpy.mock.callCount();
      applyDeviceProperties(cam, {stationSerialNumber: 'T8030P0000000840', state: 1, battery: 85}, false);
      assert.equal(getSessionSpy.mock.callCount() > beforeSyncCalls, true);
    } finally {
      cam.endSession(2_000, {hadVideo: true, closedMode: 'p2p'});
      stopWsClient();
    }
  });
});
