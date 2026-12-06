// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for eufy-security-ws WebSocket connection lifecycle, JSON-RPC correlation, frame parsing,
 * and EufyWsSession state encapsulation (src/services/eufy/ws-transport.js).
 */
'use strict';

const {describe, it, afterEach, mock} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../../helpers/test-env');
const {flushAsync} = require('../../../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../helpers/service-mocks');
const {Camera} = require('../../../../src/domain/camera');
const {StationRegistry} = require('../../../../src/domain/station');
const {log} = require('../../../../src/logger');
const {TRACE_ENABLED, getTraceSummary} = require('../../../../src/trace');
const {
  INBOUND_WS_MESSAGE_KINDS,
  PROPERTY_SYNC_KINDS,
  WS_MSG_TRACE_KINDS,
  WS_RPC_COMMANDS,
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
  unpackWsMsgInRecord,
  unpackWsRpcRecord,
  call,
  connectWs,
  stopWsClient,
} = require('../../../../src/services/eufy/ws-transport');
const {stopTelemetryPoller} = require('../../../../src/services/eufy/telemetry-sync');
const eufyClient = require('../../../../src/services/eufy-client');

describe('Eufy WebSocket Transport & Session (src/services/eufy/ws-transport.js)', () => {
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
      const repoRoot = path.resolve(__dirname, '../../../..');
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
    // Verify: narrows raw WebSocket frames once at the wire boundary into frozen version/result/event/invalid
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
      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
      const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
      process.env.BRIDGE_TRACE_DIR = traceDir;
      process.env.BRIDGE_TRACE_MODE = 'adaptive';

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

      /** @type {typeof import('../../../../src/trace')|null} */
      let isolatedTrace = null;
      /** @type {import('../../../../src/services/eufy/ws-transport').EufyWsSession|null} */
      let session = null;
      try {
        isolatedTrace = /** @type {typeof import('../../../../src/trace')} */ (require('../../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
          require('../../../../src/domain/camera')
        );
        const {StationRegistry: IsolatedStationRegistry} =
          /** @type {typeof import('../../../../src/domain/station')} */ (require('../../../../src/domain/station'));
        const isolatedWs = /** @type {typeof import('../../../../src/services/eufy/ws-transport')} */ (
          require('../../../../src/services/eufy/ws-transport')
        );

        assert.equal(isolatedTrace.TRACE_ENABLED, true);
        const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;
        const {WS_MSG_TRACE_KINDS: KINDS, WS_RPC_COMMANDS: CMDS} = isolatedWs;

        const cam = new IsolatedCamera({serial: 'SN0000000901', name: 'patio_ws_cam', station_serial: 'SN0000000900'});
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

        // 2. Outbound JSON-RPC round-trips (including concurrent in-flight RPCs + 20s timeout) and giant result frame.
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

        // Two concurrent database_query_* calls in flight simultaneously -> first completion observes inFlight >= 2.
        fakeMonoMs = 3_000;
        const dbByDatePromise = session.call({command: 'station.database_query_by_date', serialNumber: 'SN0000000900'});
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
          JSON.stringify({type: 'event', event: {source: 'station', event: 'connect', serialNumber: 'SN0000000900'}})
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
        const firstVideoIdx = msgRecs.findIndex((r) => isolatedWs.unpackWsMsgInRecord(r).kindCode === KINDS.VIDEO_DATA);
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
        mock.timers.reset();
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) {
            delete require.cache[key];
          }
        }
        for (const [key, mod] of savedCache) {
          require.cache[key] = mod;
        }
        if (prevTraceDir === undefined) {
          delete process.env.BRIDGE_TRACE_DIR;
        } else {
          process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        }
        if (prevTraceMode === undefined) {
          delete process.env.BRIDGE_TRACE_MODE;
        } else {
          process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        }
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );
});
