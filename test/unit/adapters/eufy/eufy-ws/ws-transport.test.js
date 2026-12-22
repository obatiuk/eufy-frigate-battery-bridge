// Verify: eufy-security-ws WebSocket connection lifecycle, JSON-RPC correlation, wire frame parsing,
// and EufyWsSession state encapsulation in src/adapters/eufy/eufy-ws/ws-transport.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for eufy-security-ws WebSocket connection lifecycle, JSON-RPC correlation, frame parsing,
 * and EufyWsSession state encapsulation (src/adapters/eufy/eufy-ws/ws-transport.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../../helpers/fresh-modules');
const {flushAsync} = require('../../../../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../../helpers/service-mocks');
const {Camera} = require('../../../../../src/domain/camera');
const {StationRegistry} = require('../../../../../src/domain/station');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../../../src/infra/upstream-health');
const {log} = require('../../../../../src/infra/logger');
const {TRACE_ENABLED, getTraceSummary} = require('../../../../../src/infra/trace');
const {
  INBOUND_WS_MESSAGE_KINDS,
  PROPERTY_SYNC_KINDS,
  WS_MSG_TRACE_KINDS,
  WS_RPC_COMMANDS,
  EufyWsSession,
  eufySession,
  resetEufyWsSession,
  configureEufyClientHooks,
  isWsReady,
  isWsSettledForEvents,
  canRunStartupProbeNow,
  parseInboundWsMessage,
  formatRpcError,
  computeWsReconnectDelayMs,
  unpackWsMsgInRecord,
  unpackWsRpcRecord,
  call,
  connectWs,
  stopWsClient,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-transport');
const {stopTelemetryPoller} = require('../../../../../src/adapters/eufy/eufy-ws/telemetry-sync');
const eufyClient = require('../../../../../src/adapters/eufy/eufy-ws');

describe('Eufy WebSocket Transport & Session (src/adapters/eufy/eufy-ws/ws-transport.js)', () => {
  afterEach(() => {
    resetFakeWebSocket();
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
    eufySession.registerSubsystems({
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
      eufySession.registerSubsystems({onEnsureInitialConnected: async () => {}});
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
        configureUpstreamHealthHooks({onRenderCards: () => {}, onPushFrame: () => {}});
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
        resetUpstreamHealthHooks();
        log.error = origError;
        stopWsClient();
      }
    }
  );

  it(
    'encapsulates transport, hook, RPC correlation, and property-sync state in isolated ' + 'EufyWsSession instances',
    async (t) => {
      // Verify EufyWsSession constructs isolated state, resets in one call, and leaves zero module-level let globals
      // or circular require() dependencies across src/adapters/eufy/eufy-ws/*.
      assert.equal(typeof EufyWsSession, 'function');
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
      const tempOverride = async () => {
        throw new Error('temporary override');
      };
      eufySession.registerSubsystems({
        onEnsureInitialConnected: tempOverride,
      });
      configureEufyClientHooks({cams: [isoCam], bySerial: new Map([[isoCam.getSerial(), isoCam]])});
      resetEufyWsSession();
      assert.deepEqual(eufySession.getCams(), []);
      assert.equal(isWsReady(), false);
      assert.notEqual(eufySession.onEnsureInitialConnectedFn, tempOverride);
      assert.equal(eufySession.onEnsureInitialConnectedFn, eufySession.defaultEnsureInitialConnectedFn);
      await assert.doesNotReject(() => eufySession.onEnsureInitialConnectedFn({}));
    }
  );

  it('parses inbound WebSocket frames via parseInboundWsMessage into frozen discriminated kinds', async () => {
    // Verify: narrows raw WebSocket frames once at the wire boundary into frozen version/result/event/invalid
    // objects and guards socket message handling against null or non-object JSON payloads.
    assert.equal(typeof parseInboundWsMessage, 'function');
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

  it('dispatches inbound WebSocket event and result frames synchronously without per-packet Promises', () => {
    // Verify: EufyWsSession attaches a synchronous 'message' listener so high-rate P2P and backfill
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

  it('exports frozen WS_MSG_TRACE_KINDS and WS_RPC_COMMANDS enums and no-ops when TRACE_ENABLED is false', () => {
    // Verify: ws-transport exports frozen WS trace enums/unpackers and emits nothing when TRACE_ENABLED === false.
    assert.equal(TRACE_ENABLED, false);
    assert.equal(Boolean(WS_MSG_TRACE_KINDS) && Object.isFrozen(WS_MSG_TRACE_KINDS), true);
    assert.equal(Boolean(WS_RPC_COMMANDS) && Object.isFrozen(WS_RPC_COMMANDS), true);
    assert.equal(typeof unpackWsMsgInRecord, 'function');
    assert.equal(typeof unpackWsRpcRecord, 'function');
    assert.deepEqual(getTraceSummary(), {ok: true, enabled: false});
  });

  it(
    'traces WS_MSG_IN rawBytes/parseUs/kindCode (+ >= 15ms adaptive trigger) and ' +
      'WS_RPC round-trip and ping/pong RTT',
    async (t) => {
      // Verify: when TRACE_ENABLED is true, ws.on('message') records WS_MSG_IN (rawBytes, parseUs, kindCode across
      // video data, audio data, property changed, result, other) triggering adaptive window on parseUs >= 15_000,
      // and call() + ping/pong record WS_RPC (cmdCode, rttUs, success, inFlightRpcCount).
      t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'ws-trace-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
          let fakeMonoMs = 1_000;
          let nextStepMs = 0;
          t.mock.method(performance, 'now', () => {
            const cur = fakeMonoMs;
            if (nextStepMs > 0) {
              fakeMonoMs += nextStepMs;
              nextStepMs = 0;
            }
            return cur;
          });

          /** @type {typeof import('../../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').EufyWsSession|null} */
          let session = null;
          try {
            isolatedTrace = /** @type {typeof import('../../../../../src/infra/trace')} */ (
              require('../../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../../src/domain/camera')} */ (
              require('../../../../../src/domain/camera')
            );
            const {StationRegistry: IsolatedStationRegistry} =
              /** @type {typeof import('../../../../../src/domain/station')} */ (
                require('../../../../../src/domain/station')
              );
            const isolatedWs = /** @type {typeof import('../../../../../src/adapters/eufy/eufy-ws/ws-transport')} */ (
              require('../../../../../src/adapters/eufy/eufy-ws/ws-transport')
            );

            assert.equal(isolatedTrace.TRACE_ENABLED, true);
            const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;
            const {WS_MSG_TRACE_KINDS: KINDS, WS_RPC_COMMANDS: CMDS} = isolatedWs;

            const cam = new IsolatedCamera({
              serial: 'SN0000000901',
              name: 'patio_ws_cam',
              station_serial: 'SN0000000900',
            });
            cam.getFrames().setTraceCamId(4);

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'adaptive',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            class TraceWs extends EventEmitter {
              /**
               * @param {string} url - Target WS URL.
               */
              constructor(url) {
                super();
                this.url = url;
                this.readyState = 1;
                this.pings = 0;
                /** @type {Array<Record<string, unknown>>} */
                this.sent = [];
                TraceWs.last = this;
              }
              /**
               * @param {string} raw - Outbound JSON command.
               * @param {(err?: Error|null) => void} [cb] - Optional send callback.
               */
              send(raw, cb) {
                const parsed = JSON.parse(raw);
                this.sent.push(parsed);
                if (cb) cb(null);
              }
              ping() {
                this.pings += 1;
              }
              close() {
                this.readyState = 3;
                this.emit('close');
              }
            }
            /** @type {TraceWs|null} */
            TraceWs.last = null;

            session = new isolatedWs.EufyWsSession({
              cams: [cam],
              bySerial: new Map([[cam.getSerial(), cam]]),
              WebSocket: TraceWs,
              stationRegistry: new IsolatedStationRegistry(),
              isShuttingDown: () => false,
              onEvent: () => {},
            });
            session.connect();
            const sock = /** @type {TraceWs|null} */ (TraceWs.last);
            assert.ok(sock);
            sock.emit('open');
            sock.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
            await flushAsync(2);
            const schemaMsgId = String(sock.sent[sock.sent.length - 1].messageId);
            sock.emit('message', JSON.stringify({type: 'result', messageId: schemaMsgId, success: true, result: {}}));
            await flushAsync(2);
            const listenMsgId = String(sock.sent[sock.sent.length - 1].messageId);
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: listenMsgId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
            await flushAsync(4);
            assert.equal(session.isReady(), true);

            // 1. Inbound messages below 15ms stay in the adaptive pre-wake ring without opening the window.
            const videoFrameBuf = Buffer.from(
              JSON.stringify({
                type: 'event',
                event: {source: 'device', event: 'livestream video data', serialNumber: 'SN0000000901'},
              }),
              'utf8'
            );
            fakeMonoMs = 1_100;
            nextStepMs = 0.25;
            sock.emit('message', videoFrameBuf);

            const audioFrameStr = JSON.stringify({
              type: 'event',
              event: {source: 'device', event: 'download audio data', serialNumber: 'SN0000000901'},
            });
            fakeMonoMs = 1_200;
            nextStepMs = 0.15;
            sock.emit('message', audioFrameStr);

            const propFrameStr = JSON.stringify({
              type: 'event',
              event: {
                source: 'device',
                event: 'property changed',
                serialNumber: 'SN0000000901',
                name: 'wifiRssi',
                value: -62,
              },
            });
            fakeMonoMs = 1_300;
            nextStepMs = 14.5;
            sock.emit('message', propFrameStr);

            const otherEventStr = JSON.stringify({
              type: 'event',
              event: {source: 'device', event: 'motion detected', serialNumber: 'SN0000000901', state: true},
            });
            fakeMonoMs = 1_400;
            nextStepMs = 0.1;
            sock.emit('message', otherEventStr);

            const preWindowSummary = isolatedTrace.getTraceSummary(fakeMonoMs);
            assert.equal(
              preWindowSummary.enabled && preWindowSummary.window_active,
              false,
              'parseUs < 15_000 must not trigger the adaptive trace window'
            );

            // 2. Outbound JSON-RPC round-trips (concurrent in-flight RPCs + 20s timeout) and giant result frame.
            fakeMonoMs = 2_000;
            const pollPromise = session.call({command: 'driver.poll_refresh'});
            const pollMsgId = String(sock.sent[sock.sent.length - 1].messageId);
            // Giant result payload taking 16.5ms (>= 15_000us) to JSON.parse triggers the adaptive window!
            fakeMonoMs = 2_008.5;
            nextStepMs = 16.5;
            const giantResultStr = JSON.stringify({
              type: 'result',
              messageId: pollMsgId,
              success: true,
              result: {pad: 'x'.repeat(256)},
            });
            sock.emit('message', giantResultStr);
            const pollRes = await pollPromise;
            assert.equal(pollRes.success, true);
            const postWindowSummary = isolatedTrace.getTraceSummary(fakeMonoMs);
            assert.equal(
              postWindowSummary.enabled && postWindowSummary.window_active,
              true,
              'parseUs >= 15_000 must trigger the adaptive trace window'
            );

            // Exercise all tracked RPC commands + concurrent in-flight count.
            const rpcSpecs = [
              {payload: {command: 'station.connect', serialNumber: 'SN0000000900'}, rttMs: 3.2},
              {payload: {command: 'device.start_livestream', serialNumber: 'SN0000000901'}, rttMs: 12.4},
              {payload: {command: 'device.start_rtsp_livestream', serialNumber: 'SN0000000901'}, rttMs: 9.1},
              {payload: {command: 'device.start_download', serialNumber: 'SN0000000901'}, rttMs: 11.0},
              {payload: {command: 'device.get_properties', serialNumber: 'SN0000000901'}, rttMs: 2.5},
              {payload: {command: 'device.set_property', serialNumber: 'SN0000000901'}, rttMs: 5.5},
            ];
            for (const spec of rpcSpecs) {
              fakeMonoMs += 10;
              const p = session.call(spec.payload);
              const id = String(sock.sent[sock.sent.length - 1].messageId);
              fakeMonoMs += spec.rttMs;
              sock.emit('message', JSON.stringify({type: 'result', messageId: id, success: true, result: {}}));
              await p;
            }

            // Two concurrent database_query_* calls in flight simultaneously -> first completion observes inFlight >= 2
            fakeMonoMs = 3_000;
            const dbByDatePromise = session.call({
              command: 'station.database_query_by_date',
              serialNumber: 'SN0000000900',
            });
            const dbByDateId = String(sock.sent[sock.sent.length - 1].messageId);
            const dbLatestPromise = session.call({
              command: 'station.database_query_latest_info',
              serialNumber: 'SN0000000900',
            });
            const dbLatestId = String(sock.sent[sock.sent.length - 1].messageId);
            fakeMonoMs = 3_006;
            sock.emit('message', JSON.stringify({type: 'result', messageId: dbByDateId, success: true, result: {}}));
            fakeMonoMs = 3_009;
            sock.emit(
              'message',
              JSON.stringify({type: 'result', messageId: dbLatestId, success: false, errorCode: 'busy'})
            );
            await Promise.all([dbByDatePromise, dbLatestPromise]);

            // 3. WebSocket keepalive ping -> intervening message -> pong RTT.
            fakeMonoMs = 31_000;
            t.mock.timers.tick(30_000);
            assert.equal(sock.pings, 1);
            // Intervening inbound message before 'pong' must NOT drop the pending ping -> pong RTT measurement.
            fakeMonoMs = 31_001;
            sock.emit(
              'message',
              JSON.stringify({
                type: 'event',
                event: {source: 'station', event: 'connect', serialNumber: 'SN0000000900'},
              })
            );
            fakeMonoMs = 31_004.25;
            sock.emit('pong');

            // 4. RPC timeout (20_000ms -> no_reply, success=0).
            fakeMonoMs = 40_000;
            const timeoutRpcPromise = session.call({command: 'device.get_properties', serialNumber: 'SN0000000901'});
            fakeMonoMs = 60_000;
            t.mock.timers.tick(20_000);
            const timeoutRes = await timeoutRpcPromise;
            assert.equal(timeoutRes.success, false);
            assert.equal(timeoutRes.errorCode, 'no_reply');

            session.stop();
            session = null;
            await isolatedTrace.closeTraceSession();
            isolatedTrace = null;

            const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
            const headerLen = ebtrBuf.readUInt32LE(8);
            const recordsOffset = 12 + headerLen;
            /**
             * @type {Array<{
             *   monoMs: number,
             *   eventId: number,
             *   camId: number,
             *   flags: number,
             *   corrId: number,
             *   v0: number,
             *   v1: number,
             *   v2: number,
             *   v3: number,
             * }>}
             */
            const records = [];
            for (let off = recordsOffset; off < ebtrBuf.length; off += 32) {
              records.push({
                monoMs: ebtrBuf.readDoubleLE(off),
                eventId: ebtrBuf.readUInt16LE(off + 8),
                camId: ebtrBuf.readUInt8(off + 10),
                flags: ebtrBuf.readUInt8(off + 11),
                corrId: ebtrBuf.readUInt32LE(off + 12),
                v0: ebtrBuf.readInt32LE(off + 16),
                v1: ebtrBuf.readInt32LE(off + 20),
                v2: ebtrBuf.readInt32LE(off + 24),
                v3: ebtrBuf.readInt32LE(off + 28),
              });
            }

            const msgRecs = records.filter((r) => r.eventId === TRACE_EVENTS.WS_MSG_IN);
            const unpackedMsgs = msgRecs.map((r) => isolatedWs.unpackWsMsgInRecord(r));

            // Pre-wake video/audio/property/other frames flushed chronologically ahead of the 16.5ms result frame.
            const videoMsg = unpackedMsgs.find((m) => m.kindCode === KINDS.VIDEO_DATA);
            assert.ok(videoMsg);
            assert.equal(videoMsg.rawBytes, videoFrameBuf.byteLength);
            assert.equal(videoMsg.parseUs, 250);
            assert.equal(videoMsg.slowParse, false);

            const audioMsg = unpackedMsgs.find((m) => m.kindCode === KINDS.AUDIO_DATA);
            assert.ok(audioMsg);
            assert.equal(audioMsg.rawBytes, Buffer.byteLength(audioFrameStr, 'utf8'));
            assert.equal(audioMsg.parseUs, 150);

            const propMsg = unpackedMsgs.find((m) => m.kindCode === KINDS.PROPERTY_CHANGED);
            assert.ok(propMsg);
            assert.equal(propMsg.parseUs, 14_500);
            assert.equal(propMsg.slowParse, false);

            const otherMsg = unpackedMsgs.find((m) => m.kindCode === KINDS.OTHER);
            assert.ok(otherMsg);

            const slowResultIdx = msgRecs.findIndex(
              (r) => isolatedWs.unpackWsMsgInRecord(r).kindCode === KINDS.RESULT && r.v1 === 16_500
            );
            const firstVideoIdx = msgRecs.findIndex(
              (r) => isolatedWs.unpackWsMsgInRecord(r).kindCode === KINDS.VIDEO_DATA
            );
            assert.ok(firstVideoIdx >= 0 && slowResultIdx > firstVideoIdx);
            assert.ok((msgRecs[slowResultIdx].flags & TRACE_FLAGS.ANOMALY) !== 0);
            assert.equal(msgRecs[slowResultIdx].v0, Buffer.byteLength(giantResultStr, 'utf8'));
            assert.equal(msgRecs[firstVideoIdx].camId, 4);

            const rpcRecs = records.filter((r) => r.eventId === TRACE_EVENTS.WS_RPC);
            const unpackedRpcs = rpcRecs.map((r) => isolatedWs.unpackWsRpcRecord(r));

            const pollRpc = unpackedRpcs.find((r) => r.cmdCode === CMDS.DRIVER_POLL_REFRESH);
            assert.ok(pollRpc);
            assert.equal(pollRpc.rttUs, 25_000); // 2008.5 + 16.5 parse - 2000 = 25.0ms
            assert.equal(pollRpc.success, 1);

            for (const expectedCmd of [
              CMDS.STATION_CONNECT,
              CMDS.START_LIVESTREAM,
              CMDS.START_RTSP_LIVESTREAM,
              CMDS.START_DOWNLOAD,
              CMDS.GET_PROPERTIES,
              CMDS.SET_PROPERTY,
              CMDS.DATABASE_QUERY_BY_DATE,
              CMDS.DATABASE_QUERY_LATEST_INFO,
              CMDS.PING,
            ]) {
              assert.equal(
                unpackedRpcs.some((r) => r.cmdCode === expectedCmd),
                true,
                'Expected WS_RPC record for cmdCode ' + expectedCmd
              );
            }

            const dbDateRpc = unpackedRpcs.find((r) => r.cmdCode === CMDS.DATABASE_QUERY_BY_DATE);
            const dbLatestRpc = unpackedRpcs.find((r) => r.cmdCode === CMDS.DATABASE_QUERY_LATEST_INFO);
            assert.ok(dbDateRpc && dbLatestRpc);
            assert.equal(dbDateRpc.inFlightRpcCount, 2);
            assert.equal(dbDateRpc.success, 1);
            assert.equal(dbLatestRpc.inFlightRpcCount, 1);
            assert.equal(dbLatestRpc.success, 0);

            const pingRpc = unpackedRpcs.find((r) => r.cmdCode === CMDS.PING);
            assert.ok(pingRpc);
            assert.equal(pingRpc.rttUs, 4_250);
            assert.equal(pingRpc.success, 1);

            const timedOutGetProps = rpcRecs.find(
              (r) => isolatedWs.unpackWsRpcRecord(r).cmdCode === CMDS.GET_PROPERTIES && r.v2 === 0
            );
            assert.ok(timedOutGetProps);
            assert.equal(timedOutGetProps.camId, 4);
            assert.equal(timedOutGetProps.v1, 20_000_000);
            assert.ok((timedOutGetProps.flags & TRACE_FLAGS.ANOMALY) !== 0);
          } finally {
            if (session) {
              session.stop();
            }
            if (isolatedTrace) {
              await isolatedTrace.closeTraceSession();
            }
            t.mock.timers.reset();
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it('ignores stale closed-socket and superseded-socket frames in handleSocketMessage', async () => {
    // Verify: handleSocketMessage returns immediately when socket !== this.ws so late frames never fire
    // onEvent, resolve pending RPCs, clear awaitingPong, log malformed warnings, or start handshakes.
    /** @type {Array<Record<string, unknown>>} */
    const events = [];
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    /** @type {FakeWebSocket[]} */
    const sockets = [];
    class TrackingWs extends FakeWebSocket {
      /**
       * @param {string} url - Target WebSocket URL.
       */
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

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
      configureEufyClientHooks({
        cams: [],
        bySerial: new Map(),
        WebSocket: TrackingWs,
        isShuttingDown: () => false,
        onEvent: (ev) => events.push(ev),
      });
      connectWs();
      const firstSock = sockets[0];
      assert.ok(firstSock);

      // Supersede firstSock with secondSock.
      connectWs();
      const secondSock = sockets[1];
      assert.ok(secondSock);
      secondSock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.equal(isWsReady(), true);

      // Start a pending RPC on secondSock and mark awaitingPong true.
      const pendingRpc = call({command: 'driver.is_connected'});
      const pendingId = String(secondSock.sent[secondSock.sent.length - 1].messageId);
      eufySession.awaitingPong = true;
      const sentBefore = secondSock.sent.length;

      // Late frames arriving on superseded firstSock must all be ignored.
      firstSock.emit('message', JSON.stringify({type: 'event', event: {source: 'device', event: 'rings'}}));
      firstSock.emit(
        'message',
        JSON.stringify({type: 'result', messageId: pendingId, success: true, result: {connected: true}})
      );
      firstSock.emit('message', 'null');
      firstSock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(2);

      assert.equal(events.length, 0);
      assert.equal(warnings.length, 0);
      assert.equal(eufySession.awaitingPong, true);
      assert.equal(secondSock.sent.length, sentBefore);

      // Close secondSock and verify late frames on the closed socket are also ignored.
      secondSock.close();
      const rpcAfterClose = await pendingRpc;
      assert.equal(rpcAfterClose.success, false);
      assert.equal(rpcAfterClose.errorCode, 'ws_closed');
      warnings.length = 0;

      secondSock.emit('message', JSON.stringify({type: 'event', event: {source: 'device', event: 'rings'}}));
      secondSock.emit('message', 'null');
      await flushAsync(2);
      assert.equal(events.length, 0);
      assert.equal(warnings.length, 0);
    } finally {
      log.warn = origWarn;
      stopWsClient();
    }
  });

  it('exposes monotonic read-only connectionEpoch on EufyWsSession across socket lifecycle', () => {
    // Verify: connectionEpoch increments on new socket creation, close, supersede, and stop,
    // stays monotonic across reset(), and rejects direct writes.
    const session = new EufyWsSession({
      cams: [],
      bySerial: new Map(),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
    });
    const e0 = session.connectionEpoch;
    assert.equal(typeof e0, 'number');
    assert.throws(() => {
      // @ts-expect-error -- verifying read-only getter throws on assignment in strict mode.
      session.connectionEpoch = e0 + 99;
    }, TypeError);

    session.connect();
    const sock1 = FakeWebSocket.lastInstance;
    assert.ok(sock1);
    const e1 = session.connectionEpoch;
    assert.equal(e1 > e0, true, 'connect() must increment connectionEpoch');

    sock1.close();
    const e2 = session.connectionEpoch;
    assert.equal(e2 > e1, true, 'close must increment connectionEpoch');

    session.connect();
    const e3 = session.connectionEpoch;
    assert.equal(e3 > e2, true, 'reconnect must increment connectionEpoch');

    session.connect();
    const e4 = session.connectionEpoch;
    assert.equal(e4 > e3, true, 'superseding an active socket must increment connectionEpoch');

    session.stop();
    const e5 = session.connectionEpoch;
    assert.equal(e5 > e4, true, 'stop() must increment connectionEpoch');

    session.reset();
    assert.equal(session.connectionEpoch >= e5, true, 'reset() must keep connectionEpoch monotonic');
  });

  it('aborts stale handleVersionMessage awaits without applying devices or arming retry timer', async (t) => {
    // Verify: disconnect or reconnect during handleVersionMessage awaits skips failHandshakeAndScheduleReconnect,
    // subsequent awaits, stateSnapshot.devices application, and initialTelemetryRetryTimer arming.
    t.mock.timers.enable({apis: ['setTimeout']});
    const cam = new Camera({serial: 'SN0000000841', name: 'epoch_handshake_cam', station_serial: 'SN0000000840'});

    /** @type {Array<Record<string, unknown>>} */
    const appliedDevices = [];
    let fetchCalls = 0;
    /** @type {(() => void)|null} */
    let releaseEnsure = null;
    /** @type {(() => void)|null} */
    let releaseFetch = null;
    let pauseEnsure = false;
    let pauseFetch = false;
    /** @type {Array<{sock: FakeWebSocket, msg: Record<string, unknown>}>} */
    const heldSchemaRpcs = [];
    let holdSchema = false;

    class HandshakeWs extends FakeWebSocket {
      /**
       * @param {string} url - Target WebSocket URL.
       */
      constructor(url) {
        super(url);
      }
    }

    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'set_api_schema') {
        if (holdSchema) {
          heldSchemaRpcs.push({sock, msg});
          return;
        }
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      } else if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {
              state: {
                driver: {connected: true},
                stations: [],
                devices: [{serialNumber: cam.getSerial(), battery: {value: 77}, state: {value: 1}}],
              },
            },
          })
        );
      }
    };

    const session = new EufyWsSession({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      WebSocket: HandshakeWs,
      isShuttingDown: () => false,
      onEnsureInitialConnected: async () => {
        if (pauseEnsure) {
          pauseEnsure = false;
          await new Promise((resolve) => {
            releaseEnsure = /** @type {() => void} */ (resolve);
          });
        }
      },
      onFetchAllTelemetry: async () => {
        fetchCalls += 1;
        if (pauseFetch) {
          pauseFetch = false;
          await new Promise((resolve) => {
            releaseFetch = /** @type {() => void} */ (resolve);
          });
        }
      },
      onApplyDeviceProperties: (_c, dev) => {
        appliedDevices.push(dev);
      },
    });

    try {
      // Case 1: reconnect during set_api_schema must not clobber the new socket's ready state.
      holdSchema = true;
      session.connect();
      const sock1 = FakeWebSocket.lastInstance;
      assert.ok(sock1);
      sock1.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(2);
      assert.equal(heldSchemaRpcs.length, 1);

      holdSchema = false;
      session.connect();
      const sock2 = FakeWebSocket.lastInstance;
      assert.ok(sock2);
      sock2.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.equal(session.isReady(), true);

      // Late failure from superseded sock1 must be ignored.
      const held = heldSchemaRpcs[0];
      held.sock.emit(
        'message',
        JSON.stringify({type: 'result', messageId: held.msg.messageId, success: false, errorCode: 'ws_closed'})
      );
      await flushAsync(4);
      assert.equal(session.isReady(), true, 'stale set_api_schema failure must not reset new socket readiness');

      // Case 2: reconnect during onEnsureInitialConnected skips onFetchAllTelemetry, devices, and retry timer.
      appliedDevices.length = 0;
      fetchCalls = 0;
      pauseEnsure = true;
      session.connect();
      const sock3 = FakeWebSocket.lastInstance;
      assert.ok(sock3);
      sock3.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.ok(releaseEnsure);
      session.connect();
      const releaseEnsureFn = /** @type {() => void} */ (releaseEnsure);
      releaseEnsureFn();
      await flushAsync(4);
      assert.equal(fetchCalls, 0);
      assert.equal(appliedDevices.length, 0);

      // Case 3: reconnect during onFetchAllTelemetry skips old stateSnapshot.devices and retry timer.
      appliedDevices.length = 0;
      fetchCalls = 0;
      pauseFetch = true;
      const sock4 = FakeWebSocket.lastInstance;
      assert.ok(sock4);
      sock4.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.equal(fetchCalls, 1);
      assert.ok(releaseFetch);
      // Close and reconnect sock5 without sending version so retry timer would only come from sock4.
      session.connect();
      const releaseFetchFn = /** @type {() => void} */ (releaseFetch);
      releaseFetchFn();
      await flushAsync(4);
      assert.equal(appliedDevices.length, 0, 'stale stateSnapshot.devices must not be applied after reconnect');
      t.mock.timers.tick(11_000);
      assert.equal(fetchCalls, 1, 'stale handshake must not arm initialTelemetryRetryTimer');
    } finally {
      session.stop();
    }
  });

  it('re-exports WS trace enums and unpackers directly from src/infra/trace/codecs.js', () => {
    // Verify: ws-transport.js preserves export identity with shared codecs in src/infra/trace/codecs.js.
    const traceCodecs = require('../../../../../src/infra/trace/codecs');
    assert.equal(WS_MSG_TRACE_KINDS, traceCodecs.WS_MSG_TRACE_KINDS);
    assert.equal(WS_RPC_COMMANDS, traceCodecs.WS_RPC_COMMANDS);
    assert.equal(unpackWsMsgInRecord, traceCodecs.unpackWsMsgInRecord);
    assert.equal(unpackWsRpcRecord, traceCodecs.unpackWsRpcRecord);
  });

  it('invokes injected onRenderCards and onPushFrame hooks on health changes and WS close', () => {
    // Verify: EufyWsSession invokes onRenderCards and onPushFrame hooks with (cam) on health changes and WS close.
    const cam = new Camera({serial: 'SN0000000911', name: 'hook_ws_cam', station_serial: 'SN0000000910'});
    cam.attachEncoder({kill() {}});
    /** @type {Camera[]} */
    const renderCalls = [];
    /** @type {Camera[]} */
    const pushCalls = [];
    /** @type {Camera[]} */
    const wsClosedStops = [];
    /** @type {Camera[]} */
    const onlineResumes = [];

    const session = new EufyWsSession({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
      onRenderCards: (target) => renderCalls.push(target),
      onPushFrame: (target) => pushCalls.push(target),
      onWsClosedStop: (target) => wsClosedStops.push(target),
      onDeviceOnlineResume: (target) => onlineResumes.push(target),
    });

    try {
      session.ensureCameraEncodersStarted({wsConnected: false});
      assert.equal(renderCalls.length, 1);
      assert.equal(renderCalls[0], cam);
      assert.equal(pushCalls.length, 1);
      assert.equal(pushCalls[0], cam);

      renderCalls.length = 0;
      pushCalls.length = 0;
      cam.getTelemetry().updateServiceHealth({wsConnected: true});
      session.connect();
      const sock = FakeWebSocket.lastInstance;
      assert.ok(sock);
      sock.close();

      assert.equal(renderCalls.length, 1);
      assert.equal(renderCalls[0], cam);
      assert.equal(pushCalls.length, 1);
      assert.equal(pushCalls[0], cam);
      assert.equal(wsClosedStops.length, 0);

      // Without an attached encoder on an online camera, WS close renders card and resumes encoder.
      renderCalls.length = 0;
      pushCalls.length = 0;
      cam.attachEncoder(null);
      cam.getTelemetry().updateServiceHealth({wsConnected: true});
      session.connect();
      const sock2 = FakeWebSocket.lastInstance;
      assert.ok(sock2);
      sock2.close();

      assert.equal(renderCalls.length, 1);
      assert.equal(renderCalls[0], cam);
      assert.equal(pushCalls.length, 0);
      assert.equal(onlineResumes.length, 1);
      assert.equal(onlineResumes[0], cam);
    } finally {
      cam.attachEncoder(null);
      session.stop();
    }
  });

  it('Verify: handshake timer terminates stalled socket at 10s and clears when version arrives', (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    let terminateCalls = 0;
    let closeCalls = 0;
    class TerminatableWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
      }
      terminate() {
        terminateCalls += 1;
        this.close();
      }
    }
    class CloseOnlyWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
      }
      close() {
        closeCalls += 1;
        super.close();
      }
    }
    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: TerminatableWs, isShuttingDown: () => false});
      connectWs();
      t.mock.timers.tick(9_999);
      assert.equal(terminateCalls, 0);
      t.mock.timers.tick(1);
      assert.equal(terminateCalls, 1);
      assert.equal(
        warnings.some((w) => w.includes('version handshake timed out after 10 s')),
        true
      );

      // Sockets without terminate() fall back to close().
      stopWsClient();
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: CloseOnlyWs, isShuttingDown: () => false});
      connectWs();
      t.mock.timers.tick(10_000);
      assert.equal(closeCalls, 1);

      // Receiving a version frame before 10s clears the handshake watchdog.
      stopWsClient();
      terminateCalls = 0;
      FakeWebSocket.onSend = (sock, msg) => {
        const result =
          msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
      };
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: TerminatableWs, isShuttingDown: () => false});
      connectWs();
      const okSock = FakeWebSocket.lastInstance;
      assert.ok(okSock);
      okSock.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      t.mock.timers.tick(10_000);
      assert.equal(terminateCalls, 0);
    } finally {
      log.warn = origWarn;
      t.mock.timers.reset();
      stopWsClient();
    }
  });

  it('Verify: keepalive loop terminates on 10s pong timeout and synchronous socket.ping() throw', (t) => {
    t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    let terminateCalls = 0;
    let shouldThrowPing = false;
    class PingWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
        this.pings = 0;
      }
      ping() {
        this.pings += 1;
        if (shouldThrowPing) {
          throw new Error('ping write failed');
        }
      }
      terminate() {
        terminateCalls += 1;
        this.close();
      }
    }
    try {
      FakeWebSocket.onSend = (sock, msg) => {
        const result =
          msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
      };
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: PingWs, isShuttingDown: () => false});
      connectWs();
      const sock1 = /** @type {PingWs} */ (FakeWebSocket.lastInstance);
      assert.ok(sock1);
      sock1.emit('open');
      sock1.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      t.mock.timers.tick(30_000);
      assert.equal(sock1.pings, 1);
      assert.equal(terminateCalls, 0);
      t.mock.timers.tick(10_000);
      assert.equal(terminateCalls, 1);
      assert.equal(
        warnings.some((w) => w.includes('keepalive ping timed out after 10 s')),
        true
      );

      // Sync throw in socket.ping() terminates cleanly without throwing uncaught.
      terminateCalls = 0;
      shouldThrowPing = true;
      connectWs();
      const sock2 = /** @type {PingWs} */ (FakeWebSocket.lastInstance);
      assert.ok(sock2);
      sock2.emit('open');
      sock2.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      assert.doesNotThrow(() => t.mock.timers.tick(30_000));
      assert.equal(sock2.pings, 1);
      assert.equal(terminateCalls, 1);
    } finally {
      log.warn = origWarn;
      t.mock.timers.reset();
      stopWsClient();
    }
  });

  it('Verify: runCoalescedTelemetryFetch runs one forced follow-up pass when requested mid-flight', async () => {
    const session = new EufyWsSession({
      cams: [],
      bySerial: new Map(),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
    });
    FakeWebSocket.onSend = (sock, msg) => {
      const result =
        msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };
    try {
      session.connect();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.equal(session.isReady(), true);

      /** @type {boolean[]} */
      const executed = [];
      /** @type {(() => void)|null} */
      let releaseFirst = null;
      const runner = async (/** @type {boolean} */ runForced) => {
        executed.push(runForced);
        if (executed.length === 1) {
          await new Promise((resolve) => {
            releaseFirst = /** @type {() => void} */ (resolve);
          });
        }
      };

      const p1 = session.runCoalescedTelemetryFetch(false, runner);
      const p2 = session.runCoalescedTelemetryFetch(true, runner);
      const p3 = session.runCoalescedTelemetryFetch(false, runner);
      assert.deepEqual(executed, [false]);
      const releaseFn = /** @type {(() => void)|null} */ (releaseFirst);
      assert.ok(releaseFn);
      releaseFn();
      await Promise.all([p1, p2, p3]);
      assert.deepEqual(executed, [false, true]);
    } finally {
      session.reset();
    }
  });

  it('Verify: call() resolves async send callback errors and clears pending RPC entries', async () => {
    class AsyncSendErrWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
      }
      /**
       * @param {string} raw
       * @param {(err?: Error|null) => void} [cb]
       */
      send(raw, cb) {
        this.sent.push(JSON.parse(raw));
        setImmediate(() => {
          if (cb) {
            cb(new Error('EPIPE broken pipe'));
          }
        });
      }
    }
    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: AsyncSendErrWs, isShuttingDown: () => false});
      connectWs();
      const res = await call({command: 'driver.is_connected'});
      assert.deepEqual(res, {success: false, errorCode: 'EPIPE broken pipe'});
      assert.equal(eufySession.pendingRpcMap.size, 0);
    } finally {
      stopWsClient();
    }
  });

  it('Verify: start_listening failure aborts readiness, logs error, and schedules reconnect', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {string[]} */
    const errors = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
    let socketsCreated = 0;
    class CountingWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
        socketsCreated += 1;
      }
    }
    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'set_api_schema') {
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      } else if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'server_busy'})
        );
      }
    };
    try {
      configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: CountingWs, isShuttingDown: () => false});
      connectWs();
      assert.equal(socketsCreated, 1);
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      assert.equal(isWsReady(), false);
      assert.equal(
        errors.some((line) => line.includes('start_listening failed (server_busy)')),
        true
      );
      t.mock.timers.tick(11_000);
      assert.equal(socketsCreated, 2);
    } finally {
      log.error = origError;
      t.mock.timers.reset();
      stopWsClient();
    }
  });

  it(
    'Verify: stateSnapshot.devices fallback applies missing battery telemetry ' +
      'and initialTelemetryRetryTimer fires after 10s',
    async (t) => {
      t.mock.timers.enable({apis: ['setTimeout']});
      const eufyCam = new Camera({serial: 'SN0000000971', name: 'snap_dev_cam', station_serial: 'SN0000000970'});
      const directCam = new Camera({name: 'snap_direct_cam', rtsp_url: 'rtsp://192.0.2.71/live0'});
      /** @type {Array<{cam: Camera, dev: Record<string, unknown>, rebuild: boolean|undefined}>} */
      const applied = [];
      let fetchCalls = 0;
      const session = new EufyWsSession({
        cams: [eufyCam, directCam],
        bySerial: new Map([[eufyCam.getSerial(), eufyCam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
        onFetchAllTelemetry: async () => {
          fetchCalls += 1;
          if (fetchCalls >= 2) {
            throw new Error('retry fetch failed');
          }
        },
        onApplyDeviceProperties: (cam, dev, rebuild) => {
          applied.push({cam, dev, rebuild});
        },
      });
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
              result: {
                state: {
                  driver: {connected: true},
                  stations: [],
                  devices: [
                    {serialNumber: 'SN0000000971', battery: {value: 66}, state: {value: 1}},
                    {serialNumber: 'UNKNOWN', battery: {value: 99}},
                    'not-an-object',
                  ],
                },
              },
            })
          );
        }
      };
      try {
        session.connect();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);
        assert.equal(fetchCalls, 1);
        assert.equal(applied.length, 1);
        assert.equal(applied[0].cam, eufyCam);
        assert.equal(applied[0].rebuild, true);
        assert.deepEqual(applied[0].dev, {serialNumber: 'SN0000000971', battery: {value: 66}, state: {value: 1}});

        // Retry timer fires after 10s because eufyCam still lacks a battery reading, catching rejections cleanly.
        t.mock.timers.tick(10_000);
        await flushAsync(4);
        assert.equal(fetchCalls, 2);
      } finally {
        t.mock.timers.reset();
        session.reset();
      }
    }
  );

  it('Verify: catches synchronous throws from onEvent without crashing message dispatch', () => {
    /** @type {string[]} */
    const errors = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
    try {
      configureEufyClientHooks({
        cams: [],
        bySerial: new Map(),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
        onEvent: () => {
          throw new Error('event handler crash');
        },
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      assert.doesNotThrow(() => {
        FakeWebSocket.lastInstance?.emit(
          'message',
          JSON.stringify({type: 'event', event: {source: 'device', event: 'rings'}})
        );
      });
      assert.equal(
        errors.some((line) => line.includes('unhandled error in onEvent') && line.includes('event handler crash')),
        true
      );
    } finally {
      log.error = origError;
      stopWsClient();
    }
  });

  it('Verify: skips WebSocket connection and marks telemetry loaded when all cameras use direct rtsp_url', () => {
    const directCam = new Camera({name: 'only_direct_cam', rtsp_url: 'rtsp://192.0.2.72/live0'});
    /** @type {string[]} */
    const infos = [];
    /** @type {Camera[]} */
    const resumed = [];
    let socketsCreated = 0;
    const origInfo = log.info;
    log.info = (_scope, ...args) => infos.push(args.join(' '));
    class NeverCalledWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
        socketsCreated += 1;
      }
    }
    try {
      configureEufyClientHooks({
        cams: [directCam],
        bySerial: new Map(),
        WebSocket: NeverCalledWs,
        isShuttingDown: () => false,
        onDeviceOnlineResume: (c) => resumed.push(c),
      });
      connectWs();
      assert.equal(socketsCreated, 0);
      assert.equal(eufySession.isInitialTelemetryLoaded(), true);
      assert.deepEqual(resumed, [directCam]);
      assert.equal(
        infos.some((line) => line.includes('skipping eufy-security-ws connection')),
        true
      );
    } finally {
      log.info = origInfo;
      stopWsClient();
    }
  });

  it('Verify: connects eufy-security-ws when a hybrid direct rtsp_url + serial camera uses PTZ', () => {
    const hybridCam = new Camera({
      name: 'hybrid_ws_ptz',
      serial: 'T8352P0000000913',
      rtsp_url: 'rtsp://127.0.0.1:8554/hybrid_ws_ptz',
      ptz: {enabled: true},
    });
    let socketsCreated = 0;
    class TrackingWs extends FakeWebSocket {
      /** @param {string} url */
      constructor(url) {
        super(url);
        socketsCreated += 1;
      }
    }
    try {
      configureEufyClientHooks({
        cams: [hybridCam],
        bySerial: new Map(),
        WebSocket: TrackingWs,
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
      });
      connectWs();
      assert.equal(socketsCreated, 1);
    } finally {
      stopWsClient();
    }
  });

  it('Verify: catches new WebSocket() constructor throws, gates repeat logs, and schedules reconnect', (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const debugs = [];
    const origError = log.error;
    const origDebug = log.debug;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
    log.debug = (_scope, ...args) => debugs.push(args.join(' '));
    let attempts = 0;
    class ThrowingWs {
      constructor() {
        attempts += 1;
        throw new Error('invalid ws url');
      }
    }
    try {
      const cam = new Camera({serial: 'SN0000000973', name: 'ctor_fail_cam', station_serial: 'SN0000000970'});
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: /** @type {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ThrowingWs)
        ),
        isShuttingDown: () => false,
      });
      assert.doesNotThrow(() => connectWs());
      assert.equal(attempts, 1);
      assert.equal(isWsReady(), false);
      assert.equal(
        errors.some((line) => line.includes('connect failed (invalid ws url)')),
        true
      );
      t.mock.timers.tick(11_000);
      assert.equal(attempts, 2);
      assert.equal(
        debugs.some((line) => line.includes('connect failed (invalid ws url)')),
        true
      );
    } finally {
      log.error = origError;
      log.debug = origDebug;
      t.mock.timers.reset();
      stopWsClient();
    }
  });
});
