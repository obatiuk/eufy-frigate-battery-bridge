// Verify: ha-eufy-sdk-bridge WebSocket transport, hello/ready/auth lifecycle, keepalive ping/pong,
// reconnect backoff, RPC correlation, stale-socket isolation, and bounded HTTP helpers.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ha-eufy-sdk-bridge transport and EufySdkSession
 * (src/adapters/eufy/eufy-sdk/sdk-transport.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

const {flushAsync} = require('../../../../helpers/async');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../../../src/infra/upstream-health');
const {log} = require('../../../../../src/infra/logger');
const {
  SDK_RPC_TIMEOUT_MS,
  SDK_HANDSHAKE_TIMEOUT_MS,
  SDK_PING_INTERVAL_MS,
  SDK_PONG_TIMEOUT_MS,
  SDK_HTTP_TIMEOUT_MS,
  deriveSdkHttpBaseUrl,
  EufySdkSession,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-transport');

/**
 * Minimal controllable WebSocket double for hermetic transport tests.
 */
class StubSdkSocket extends EventEmitter {
  /**
   * @param {string} url - Target WebSocket URL.
   * @param {{handshakeTimeout?: number}} [options] - Optional ws constructor options.
   */
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 1;
    this.pings = 0;
    this.closed = 0;
    this.terminated = 0;
    /** @type {Array<Record<string, unknown>>} */
    this.sent = [];
    /** @type {((s: StubSdkSocket, msg: Record<string, unknown>, cb?: (err?: Error|null) => void) => void)|null} */
    this.sendHandler = null;
    StubSdkSocket.instances.push(this);
    if (StubSdkSocket.onConstruct) {
      StubSdkSocket.onConstruct(this);
    }
  }

  /**
   * @param {string} raw - Serialized JSON command payload.
   * @param {(err?: Error|null) => void} [cb] - Optional send completion callback.
   */
  send(raw, cb) {
    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
    this.sent.push(parsed);
    if (this.sendHandler) {
      this.sendHandler(this, parsed, cb);
      return;
    }
    if (cb) cb(null);
  }

  ping() {
    this.pings += 1;
  }

  close() {
    this.closed += 1;
    this.readyState = 3;
    this.emit('close');
  }

  terminate() {
    this.terminated += 1;
    this.readyState = 3;
    this.emit('close');
  }
}
/** @type {StubSdkSocket[]} */
StubSdkSocket.instances = [];
/** @type {((sock: StubSdkSocket) => void)|null} */
StubSdkSocket.onConstruct = null;

/**
 * Creates a fake camera satisfying UpstreamHealthCamera for service-health flag tracking tests.
 */
function createFakeCamera() {
  /** @type {Array<Record<string, boolean>>} */
  const updates = [];
  return {
    updates,
    getName: () => 'nursery_cam',
    getTelemetry: () => ({
      /**
       * @param {Record<string, boolean>} flags - Upstream health flags.
       * @returns {boolean}
       */
      updateServiceHealth(flags) {
        updates.push(flags);
        return true;
      },
    }),
  };
}

/**
 * Helper returning the latest constructed StubSdkSocket or throwing if none exists.
 *
 * @returns {StubSdkSocket}
 */
function latestSocket() {
  const sock = StubSdkSocket.instances[StubSdkSocket.instances.length - 1];
  assert.ok(sock, 'expected a StubSdkSocket to be created');
  return sock;
}

/**
 * Creates a minimal Response-like object for fake fetch tests.
 *
 * @param {number} status - HTTP status code.
 * @param {string} body - Response body text.
 * @param {Record<string, string>} [headers={}] - Lower-case header map.
 */
function fakeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      /**
       * @param {string} name - Header name.
       * @returns {string|null}
       */
      get(name) {
        return Object.hasOwn(headers, name.toLowerCase()) ? headers[name.toLowerCase()] : null;
      },
    },
    text: async () => body,
  };
}

describe('Eufy SDK Transport & Session (src/adapters/eufy/eufy-sdk/sdk-transport.js)', () => {
  /** @type {EufySdkSession[]} */
  const activeSessions = [];

  /**
   * Tracks a session for deterministic teardown in afterEach.
   *
   * @param {EufySdkSession} session - Session instance to stop/reset after the test.
   * @returns {EufySdkSession}
   */
  function trackSession(session) {
    activeSessions.push(session);
    return session;
  }

  afterEach(() => {
    while (activeSessions.length > 0) {
      const s = activeSessions.pop();
      if (s) s.reset();
    }
    StubSdkSocket.instances = [];
    StubSdkSocket.onConstruct = null;
    resetUpstreamHealthHooks();
  });

  it('Verify: exports expected transport timeout constants', () => {
    assert.equal(SDK_RPC_TIMEOUT_MS, 20_000);
    assert.equal(SDK_HANDSHAKE_TIMEOUT_MS, 10_000);
    assert.equal(SDK_PING_INTERVAL_MS, 30_000);
    assert.equal(SDK_PONG_TIMEOUT_MS, 10_000);
    assert.equal(SDK_HTTP_TIMEOUT_MS, 5_000);
  });

  it('Verify: deriveSdkHttpBaseUrl converts ws/wss URLs, preserves prefixes, and rejects invalid URLs', () => {
    assert.equal(deriveSdkHttpBaseUrl('ws://127.0.0.1:3000/ws'), 'http://127.0.0.1:3000');
    assert.equal(deriveSdkHttpBaseUrl('wss://sdk.example.test:8443/ws'), 'https://sdk.example.test:8443');
    assert.equal(deriveSdkHttpBaseUrl('wss://sdk.example.test/eufy/ws/'), 'https://sdk.example.test/eufy');
    assert.equal(deriveSdkHttpBaseUrl('ws://127.0.0.1:3000/prefix///'), 'http://127.0.0.1:3000/prefix');
    assert.equal(deriveSdkHttpBaseUrl('ws://127.0.0.1:3000/'), 'http://127.0.0.1:3000');
    assert.equal(deriveSdkHttpBaseUrl('ws://127.0.0.1:3000'), 'http://127.0.0.1:3000');
    assert.equal(deriveSdkHttpBaseUrl('ws://[::1]:3000/ws'), 'http://[::1]:3000');
    assert.equal(deriveSdkHttpBaseUrl('  ws://127.0.0.1:3000/ws?token=ignore  '), 'http://127.0.0.1:3000');

    for (const badUrl of ['', '   ', 'not-a-url', 'http://127.0.0.1:3000/ws', 'https://127.0.0.1:3000/ws']) {
      assert.equal(deriveSdkHttpBaseUrl(badUrl), '');
    }
    assert.equal(deriveSdkHttpBaseUrl(/** @type {string} */ (/** @type {unknown} */ (null))), '');
  });

  it('Verify: connect() handles hello, ready, auth events, health flags, and callback errors', async () => {
    configureUpstreamHealthHooks({onRenderCards: () => {}, onPushFrame: () => {}});
    const cam = createFakeCamera();
    /** @type {Array<Record<string, unknown>>} */
    const hellos = [];
    /** @type {Array<{name: string, payload: Record<string, unknown>}>} */
    const events = [];
    /** @type {boolean[]} */
    const loadedCalls = [];
    /** @type {string[]} */
    const errorLogs = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errorLogs.push(args.join(' '));

    try {
      const session = trackSession(
        new EufySdkSession({
          wsUrl: 'ws://127.0.0.1:3000/ws',
          cams: [cam],
          WebSocket: /** @type {any} */ (StubSdkSocket),
          onHello(info) {
            hellos.push(info);
            throw new Error('hello callback boom');
          },
          onEvent(name, payload) {
            events.push({name, payload});
            if (name === 'boom') throw new Error('event callback boom');
          },
          onInitialTelemetryLoaded() {
            loadedCalls.push(true);
          },
        })
      );

      assert.equal(session.getHttpBaseUrl(), 'http://127.0.0.1:3000');
      assert.equal(session.isReady(), false);
      assert.equal(session.isBridgeReady(), false);
      assert.equal(session.isInitialTelemetryLoaded(), false);
      assert.equal(session.getHelloInfo(), null);
      assert.equal(session.getAuthState(), '');

      session.connect();
      const sock = latestSocket();
      assert.equal(sock.options && sock.options.handshakeTimeout, SDK_HANDSHAKE_TIMEOUT_MS);

      sock.emit(
        'message',
        JSON.stringify({
          event: 'hello',
          schemaVersion: 1,
          bridgeId: 'sdk-bridge-01',
          auth: {state: 'pending'},
        })
      );

      assert.equal(session.isReady(), true);
      assert.equal(session.isBridgeReady(), false);
      assert.equal(session.getAuthState(), 'pending');
      assert.deepEqual(session.getHelloInfo(), {
        schemaVersion: 1,
        bridgeId: 'sdk-bridge-01',
        authState: 'pending',
      });
      assert.equal(Object.isFrozen(session.getHelloInfo()), true);
      assert.equal(hellos.length, 1);
      assert.deepEqual(cam.updates[0], {wsConnected: true});

      sock.emit('message', JSON.stringify({event: 'ready'}));
      assert.equal(session.isBridgeReady(), true);

      sock.emit('message', JSON.stringify({event: 'auth', state: 'authenticated'}));
      assert.equal(session.getAuthState(), 'authenticated');

      sock.emit('message', JSON.stringify({event: 'auth', auth: {state: 'expired'}}));
      assert.equal(session.getAuthState(), 'expired');

      sock.emit('message', JSON.stringify({event: 'boom'}));
      assert.equal(events.length, 4);

      assert.equal(session.isSettledForEvents(Date.now() + 5_001, 5_000), true);
      assert.equal(session.canRunStartupProbeNow(Date.now() + 10_000, 5_000), false);
      session.markInitialTelemetryLoaded();
      session.markInitialTelemetryLoaded();
      assert.equal(session.isInitialTelemetryLoaded(), true);
      assert.equal(loadedCalls.length, 1);
      assert.equal(session.canRunStartupProbeNow(Date.now() + 10_000, 5_000), true);

      assert.equal(
        errorLogs.some((line) => line.includes('hello callback boom')),
        true
      );
      assert.equal(
        errorLogs.some((line) => line.includes('event callback boom')),
        true
      );
    } finally {
      log.error = origError;
    }
  });

  it('Verify: connect() is a no-op when shutting down or wsUrl is blank', () => {
    const shutdownSession = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        isShuttingDown: () => true,
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );
    shutdownSession.connect();
    assert.equal(StubSdkSocket.instances.length, 0);

    const blankUrlSession = trackSession(
      new EufySdkSession({
        wsUrl: '   ',
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );
    blankUrlSession.connect();
    assert.equal(StubSdkSocket.instances.length, 0);
  });

  it('Verify: handshake timeout terminates socket if hello frame does not arrive within 10s', (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );

    session.connect();
    const firstSock = latestSocket();
    assert.equal(firstSock.terminated, 0);

    t.mock.timers.tick(SDK_HANDSHAKE_TIMEOUT_MS - 1);
    assert.equal(firstSock.terminated, 0);

    t.mock.timers.tick(1);
    assert.equal(firstSock.terminated, 1);
    assert.equal(session.isReady(), false);
  });

  it('Verify: keepalive ping/pong keeps socket open, inbound frames clear awaitingPong, and timeout closes', (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );

    session.connect();
    const sock = latestSocket();
    sock.emit('open');
    sock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}));

    // Cycle 1: pong satisfies keepalive.
    t.mock.timers.tick(SDK_PING_INTERVAL_MS);
    assert.equal(sock.pings, 1);
    sock.emit('pong');
    t.mock.timers.tick(SDK_PONG_TIMEOUT_MS + 100);
    assert.equal(sock.terminated, 0);

    // Cycle 2: any inbound message satisfies keepalive.
    t.mock.timers.tick(SDK_PING_INTERVAL_MS - SDK_PONG_TIMEOUT_MS - 100);
    assert.equal(sock.pings, 2);
    sock.emit('message', JSON.stringify({event: 'ready'}));
    t.mock.timers.tick(SDK_PONG_TIMEOUT_MS + 100);
    assert.equal(sock.terminated, 0);

    // Cycle 3: missing pong and inbound frame terminates socket.
    t.mock.timers.tick(SDK_PING_INTERVAL_MS - SDK_PONG_TIMEOUT_MS - 100);
    assert.equal(sock.pings, 3);
    t.mock.timers.tick(SDK_PONG_TIMEOUT_MS);
    assert.equal(sock.terminated, 1);
  });

  it('Verify: reconnect backs off on close and sync constructor throw, and logs warnings/errors properly', (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    configureUpstreamHealthHooks({onRenderCards: () => {}, onPushFrame: () => {}});
    const cam = createFakeCamera();
    /** @type {number[]} */
    const closeRetries = [];
    /** @type {string[]} */
    const errorLogs = [];
    /** @type {string[]} */
    const warnLogs = [];
    const origError = log.error;
    const origWarn = log.warn;
    log.error = (_scope, ...args) => errorLogs.push(args.join(' '));
    log.warn = (_scope, ...args) => warnLogs.push(args.join(' '));

    let attempts = 0;
    class FlakySocket extends StubSdkSocket {
      /**
       * @param {string} url - Target URL.
       * @param {{handshakeTimeout?: number}} [options] - Constructor options.
       */
      constructor(url, options) {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('sync connect failure');
        }
        super(url, options);
      }
    }

    try {
      const session = trackSession(
        new EufySdkSession({
          wsUrl: 'ws://127.0.0.1:3000/ws',
          cams: [cam],
          WebSocket: /** @type {any} */ (FlakySocket),
          onClose(retrySecs) {
            closeRetries.push(retrySecs);
            throw new Error('close callback boom');
          },
        })
      );

      session.connect();
      assert.equal(attempts, 1);
      assert.deepEqual(cam.updates[0], {wsConnected: false});
      assert.equal(
        errorLogs.some((line) => line.includes('sync connect failure')),
        true
      );

      // Reconnect #1 fires after ~10s (attempt 0 delay is [10_000, 10_400]).
      t.mock.timers.tick(10_500);
      assert.equal(attempts, 2);
      const sock = latestSocket();
      sock.emit('error', new Error('socket boom'));
      sock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}));
      sock.emit('message', 'null');
      assert.equal(
        warnLogs.some((line) => line.includes('ignoring malformed')),
        true
      );

      sock.emit('close');
      assert.equal(session.isReady(), false);
      assert.equal(closeRetries.length, 1);
      assert.equal(closeRetries[0] >= 10 && closeRetries[0] <= 11, true);
      assert.equal(
        errorLogs.some((line) => line.includes('close callback boom')),
        true
      );

      t.mock.timers.tick(10_500);
      assert.equal(attempts, 3);
    } finally {
      log.error = origError;
      log.warn = origWarn;
    }
  });

  it('Verify: stale events from a superseded socket are ignored after reconnect', () => {
    /** @type {string[]} */
    const events = [];
    let closes = 0;
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        WebSocket: /** @type {any} */ (StubSdkSocket),
        onEvent: (name) => events.push(name),
        onClose: () => {
          closes += 1;
        },
      })
    );

    session.connect();
    const firstSock = latestSocket();
    const firstEpoch = session.connectionEpoch;
    assert.equal(firstEpoch, 1);

    session.connect();
    const secondSock = latestSocket();
    assert.equal(firstSock.closed, 1);
    assert.equal(session.connectionEpoch > firstEpoch, true);

    firstSock.emit('message', JSON.stringify({event: 'motion'}));
    firstSock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'old', auth: {state: 'ok'}}));
    firstSock.emit('close');

    assert.equal(events.length, 0);
    assert.equal(session.isReady(), false);
    assert.equal(closes, 0);

    secondSock.emit('message', JSON.stringify({event: 'ready'}));
    assert.deepEqual(events, ['ready']);
  });

  it('Verify: call() correlates ok/error, handles closed/timeout/send errors, and rejects blank cmd', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );

    await assert.rejects(() => session.call('   '), TypeError);

    const closedRes = await session.call('devices.list');
    assert.equal(Object.isFrozen(closedRes), true);
    assert.deepEqual(closedRes, {
      ok: false,
      response: {},
      error: 'ws_closed',
      errorCode: 'closed',
    });

    session.connect();
    const sock = latestSocket();
    sock.sendHandler = (s, msg, cb) => {
      if (cb) cb(null);
      if (msg.cmd === 'devices.list') {
        s.emit('message', JSON.stringify({id: msg.id, ok: true, devices: [{sn: 'SN0000000001'}]}));
      } else if (msg.cmd === 'device.set') {
        s.emit('message', JSON.stringify({id: msg.id, ok: false, error: 'invalid value for rotationSpeed'}));
      } else if (msg.cmd === 'send.cb.fail') {
        if (cb) cb(new Error('socket closed during send'));
      } else if (msg.cmd === 'send.sync.throw') {
        throw new Error('WebSocket is not open');
      }
    };

    const okRes = await session.call('devices.list');
    assert.equal(Object.isFrozen(okRes), true);
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.response.devices, [{sn: 'SN0000000001'}]);

    const errRes = await session.call('device.set', {sn: 'SN0000000001', name: 'rotationSpeed', value: 99});
    assert.equal(Object.isFrozen(errRes), true);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.error, 'invalid value for rotationSpeed');
    assert.equal(errRes.errorCode, 'invalid_value');

    sock.sendHandler = (_s, msg, cb) => {
      if (msg.cmd === 'send.cb.fail' && cb) {
        cb(new Error('socket closed during send'));
      } else if (msg.cmd === 'send.sync.throw') {
        throw new Error('WebSocket is not open');
      }
    };

    const cbFailRes = await session.call('send.cb.fail');
    assert.equal(cbFailRes.ok, false);
    assert.equal(cbFailRes.error, 'socket closed during send');
    assert.equal(cbFailRes.errorCode, 'closed');

    const syncThrowRes = await session.call('send.sync.throw');
    assert.equal(syncThrowRes.ok, false);
    assert.equal(syncThrowRes.error, 'WebSocket is not open');
    assert.equal(syncThrowRes.errorCode, 'failed');

    const timeoutPromise = session.call('never.answers', {}, {timeoutMs: 250});
    t.mock.timers.tick(250);
    const timeoutRes = await timeoutPromise;
    assert.equal(Object.isFrozen(timeoutRes), true);
    assert.deepEqual(timeoutRes, {
      ok: false,
      response: {},
      error: 'no_reply',
      errorCode: 'timeout',
    });
  });

  it('Verify: stop() and reset() fail pending RPCs, clear timers, and reset readiness state', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        WebSocket: /** @type {any} */ (StubSdkSocket),
      })
    );

    session.connect();
    const sock = latestSocket();
    sock.emit('open');
    sock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}));
    sock.emit('message', JSON.stringify({event: 'ready'}));
    session.markInitialTelemetryLoaded();

    const pending = session.call('hang.forever');
    session.stop();
    const failed = await pending;
    assert.deepEqual(failed, {
      ok: false,
      response: {},
      error: 'ws_closed',
      errorCode: 'closed',
    });
    assert.equal(session.isReady(), false);
    assert.equal(session.isBridgeReady(), false);
    assert.equal(session.getHelloInfo(), null);
    assert.equal(session.getAuthState(), '');

    const socketsBeforeTick = StubSdkSocket.instances.length;
    t.mock.timers.tick(120_000);
    assert.equal(StubSdkSocket.instances.length, socketsBeforeTick);

    session.reset();
    assert.equal(session.isInitialTelemetryLoaded(), false);
    assert.equal(session.isSettledForEvents(Date.now() + 60_000, 1_000), false);
  });

  it('Verify: fetchJson handles ok, HTTP snippets, bad JSON, timeout, size limits, and path guards', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {Array<{url: string, signal?: AbortSignal}>} */
    const requests = [];
    /** @type {(url: string, init?: {signal?: AbortSignal}) => Promise<unknown>} */
    let handler = async () => fakeResponse(200, JSON.stringify({ok: true}));

    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/eufy/ws',
        fetch: /** @type {any} */ (
          (/** @type {string} */ url, /** @type {{signal?: AbortSignal}} */ init) => {
            requests.push({url, signal: init ? init.signal : undefined});
            return handler(url, init);
          }
        ),
      })
    );

    const okRes = await session.fetchJson('/healthz');
    assert.equal(Object.isFrozen(okRes), true);
    assert.deepEqual(okRes, {ok: true, status: 200, data: {ok: true}});
    assert.equal(requests[0].url, 'http://127.0.0.1:3000/eufy/healthz');

    handler = async () => fakeResponse(503, '  driver offline  ');
    const httpErr = await session.fetchJson('/healthz');
    assert.equal(Object.isFrozen(httpErr), true);
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.status, 503);
    assert.equal(httpErr.errorCode, 'driver_offline');
    assert.equal(typeof httpErr.error === 'string' && httpErr.error.includes('driver offline'), true);

    handler = async () => fakeResponse(200, '{not-json');
    const badJson = await session.fetchJson('/healthz');
    assert.equal(badJson.ok, false);
    assert.equal(badJson.status, 200);
    assert.equal(badJson.errorCode, 'failed');

    handler = async () => fakeResponse(200, '{}', {'content-length': '1048577'});
    const oversizedHeader = await session.fetchJson('/healthz');
    assert.equal(oversizedHeader.ok, false);
    assert.equal(oversizedHeader.status, 200);
    assert.equal(oversizedHeader.errorCode, 'failed');

    handler = async () => fakeResponse(200, 'x'.repeat(1_048_577));
    const oversizedBody = await session.fetchJson('/healthz');
    assert.equal(oversizedBody.ok, false);
    assert.equal(oversizedBody.status, 200);
    assert.equal(oversizedBody.errorCode, 'failed');

    handler = (_url, init) =>
      new Promise((_resolve, reject) => {
        if (init && init.signal) {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }
      });
    const timeoutPromise = session.fetchJson('/healthz', {timeoutMs: 100});
    t.mock.timers.tick(100);
    await flushAsync(2);
    const timeoutRes = await timeoutPromise;
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, 0);
    assert.equal(timeoutRes.errorCode, 'timeout');

    for (const badPath of ['//evil.example/x', 'http://evil.example/x', '/\\evil.example', '/../secret', 'healthz']) {
      const escaped = await session.fetchJson(badPath);
      assert.equal(escaped.ok, false);
      assert.equal(escaped.status, 0);
      assert.equal(escaped.errorCode, 'invalid_value');
    }

    const noBaseSession = trackSession(
      new EufySdkSession({
        wsUrl: '',
        fetch: /** @type {any} */ (async () => fakeResponse(200, '{}')),
      })
    );
    const noBaseRes = await noBaseSession.fetchJson('/healthz');
    assert.equal(noBaseRes.ok, false);
    assert.equal(noBaseRes.status, 0);
    assert.equal(noBaseRes.errorCode, 'invalid_value');
  });

  it('Verify: fetchHealth and fetchRecordings handle valid payloads, blank serial, and error passthrough', async () => {
    /** @type {string[]} */
    const seenUrls = [];
    /** @type {unknown} */
    let nextResponse = fakeResponse(200, JSON.stringify({ok: true, schemaVersion: 1}));
    const session = trackSession(
      new EufySdkSession({
        wsUrl: 'ws://127.0.0.1:3000/ws',
        fetch: /** @type {any} */ (
          async (/** @type {string} */ url) => {
            seenUrls.push(url);
            return nextResponse;
          }
        ),
      })
    );

    const healthRes = await session.fetchHealth();
    assert.deepEqual(healthRes, {ok: true, status: 200, data: {ok: true, schemaVersion: 1}});
    assert.equal(seenUrls[0], 'http://127.0.0.1:3000/healthz');

    const blankRes = await session.fetchRecordings('   ');
    assert.equal(Object.isFrozen(blankRes), true);
    assert.deepEqual(blankRes, {
      ok: false,
      status: 0,
      error: 'missing serial',
      errorCode: 'invalid_value',
      records: [],
    });

    nextResponse = fakeResponse(
      200,
      JSON.stringify({
        recordings: [{name: 'clip-1.mp4', cipherId: 7, start: 1766400000, end: 1766400015}],
      })
    );
    const recRes = await session.fetchRecordings('SN0000000001/a');
    assert.equal(Object.isFrozen(recRes), true);
    assert.equal(seenUrls[1], 'http://127.0.0.1:3000/recordings/SN0000000001%2Fa');
    assert.deepEqual(recRes, {
      ok: true,
      status: 200,
      records: [{storagePath: 'clip-1.mp4', cipherId: 7, clipMs: 1766400000000}],
    });

    nextResponse = fakeResponse(404, 'not found');
    const missingRecRes = await session.fetchRecordings('SN0000000002');
    assert.equal(Object.isFrozen(missingRecRes), true);
    assert.equal(missingRecRes.ok, false);
    assert.equal(missingRecRes.status, 404);
    assert.deepEqual(missingRecRes.records, []);
  });
});
