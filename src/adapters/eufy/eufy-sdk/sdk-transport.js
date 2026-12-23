// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * ha-eufy-sdk-bridge 0.8.0 WebSocket connection lifecycle, hello/ready/auth handling, keepalive
 * ping/pong, request correlation, bounded HTTP helpers, and encapsulated EufySdkSession state.
 */
'use strict';

const {ManagedTimer} = require('../../../infra/timers');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {UpstreamHealthTracker, EpisodeLogGate, readHttpErrorSnippet} = require('../../../infra/upstream-health');
const {EUFY_ERROR_CODES} = require('../contract');
const {
  INBOUND_SDK_MESSAGE_KINDS,
  computeSdkReconnectDelayMs,
  parseInboundSdkMessage,
  buildSdkCommand,
  formatSdkError,
  mapSdkErrorCode,
  parseSdkRecordingsResponse,
} = require('./sdk-protocol');

/** @typedef {import("../../../infra/upstream-health").UpstreamHealthCamera} UpstreamHealthCamera */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */
/** @typedef {import("../contract").RecordingRecord} RecordingRecord */

/**
 * @typedef {{
 *   readyState: number,
 *   send: (data: string, cb?: (err?: Error|null) => void) => void,
 *   close: () => void,
 *   ping?: () => void,
 *   terminate?: () => void,
 *   on: (event: string, listener: (...args: unknown[]) => void) => void,
 * }} SdkSocketLike
 */
/** @typedef {new (url: string, options?: {handshakeTimeout?: number}) => SdkSocketLike} SdkSocketConstructor */
/**
 * @typedef {Readonly<{
 *   schemaVersion: number,
 *   bridgeId: string,
 *   authState: string,
 * }>} SdkHelloInfo
 */
/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   response: Record<string, unknown>,
 *   error?: string,
 *   errorCode?: EufyErrorCode,
 * }>} SdkRpcOutcome
 */
/**
 * @typedef {{
 *   ok: boolean,
 *   status: number,
 *   headers?: { get?: (name: string) => string|null },
 *   text?: () => Promise<string>,
 *   body?: { cancel?: () => Promise<void> }|null,
 * }} SdkFetchResponseLike
 */
/**
 * @typedef {(url: string, init?: { signal?: AbortSignal }) => Promise<SdkFetchResponseLike>} SdkFetchLike
 */
/**
 * @typedef {Readonly<{
 *   ok: true,
 *   status: number,
 *   data: unknown,
 * }> | Readonly<{
 *   ok: false,
 *   status: number,
 *   error: string,
 *   errorCode: EufyErrorCode,
 * }>} SdkHttpJsonResult
 */
/**
 * @typedef {Readonly<{
 *   ok: true,
 *   status: number,
 *   records: readonly RecordingRecord[],
 * }> | Readonly<{
 *   ok: false,
 *   status: number,
 *   error: string,
 *   errorCode: EufyErrorCode,
 *   records: readonly RecordingRecord[],
 * }>} SdkRecordingsResult
 */
/**
 * @typedef {{
 *   wsUrl?: string,
 *   httpBaseUrl?: string,
 *   cams?: ReadonlyArray<UpstreamHealthCamera>,
 *   bySerial?: Map<string, UpstreamHealthCamera>,
 *   isShuttingDown?: () => boolean,
 *   WebSocket?: SdkSocketConstructor,
 *   fetch?: SdkFetchLike,
 *   onHello?: (info: SdkHelloInfo) => void,
 *   onEvent?: (eventName: string, payload: Record<string, unknown>) => void,
 *   onClose?: (retrySecs: number) => void,
 *   onInitialTelemetryLoaded?: () => void,
 * }} EufySdkSessionOptions
 */

const WS_OPEN = 1;
const SDK_RPC_TIMEOUT_MS = 20000;
const SDK_HANDSHAKE_TIMEOUT_MS = 10000;
const SDK_PING_INTERVAL_MS = 30000;
const SDK_PONG_TIMEOUT_MS = 10000;
const SDK_HTTP_TIMEOUT_MS = 5000;
const SDK_MAX_JSON_BYTES = 1048576;
const MS_PER_SECOND = 1000;
const WS_PATH_SUFFIX = '/ws';
const SDK_ERROR_GATE_KEY = 'ws-error';
const DEFAULT_SHUTTING_DOWN_FN = () => false;
const DOT_DOT_SEGMENT_REGEX = /(?:^|\/)\.\.(?:\/|$)/;
const TRAILING_SLASHES_REGEX = /\/+$/;

/** @type {Readonly<Record<string, unknown>>} */
const EMPTY_OBJECT = Object.freeze({});
/** @type {readonly RecordingRecord[]} */
const EMPTY_RECORDINGS = Object.freeze([]);
/** @type {SdkRpcOutcome} */
const CLOSED_RPC_OUTCOME = Object.freeze({
  ok: false,
  response: /** @type {Record<string, unknown>} */ (EMPTY_OBJECT),
  error: 'ws_closed',
  errorCode: EUFY_ERROR_CODES.CLOSED,
});
/** @type {SdkRpcOutcome} */
const TIMEOUT_RPC_OUTCOME = Object.freeze({
  ok: false,
  response: /** @type {Record<string, unknown>} */ (EMPTY_OBJECT),
  error: 'no_reply',
  errorCode: EUFY_ERROR_CODES.TIMEOUT,
});

/**
 * Converts a `ws://` or `wss://` control endpoint URL into its paired HTTP base URL, stripping any
 * trailing `/ws` segment and trailing slashes while preserving a base path prefix before `/ws`.
 * Returns `''` on blank, malformed, or non-WebSocket URLs.
 *
 * @param {string} wsUrl - Candidate WebSocket URL.
 * @returns {string}
 */
function deriveSdkHttpBaseUrl(wsUrl) {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) {
    return '';
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(wsUrl.trim());
  } catch {
    return '';
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return '';
  }
  const httpProtocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  let pathname = parsed.pathname.replace(TRAILING_SLASHES_REGEX, '');
  if (pathname.endsWith(WS_PATH_SUFFIX)) {
    pathname = pathname.slice(0, -WS_PATH_SUFFIX.length).replace(TRAILING_SLASHES_REGEX, '');
  }
  return httpProtocol + '//' + parsed.host + pathname;
}

/**
 * Terminates a stalled or half-open WebSocket immediately, falling back to `close()` on minimal stubs.
 *
 * @param {SdkSocketLike} socket - Target socket instance.
 */
function terminateSdkSocket(socket) {
  try {
    if (typeof socket.terminate === 'function') {
      socket.terminate();
    } else if (typeof socket.close === 'function') {
      socket.close();
    }
  } catch {
    // Ignore errors terminating an already-closing socket.
  }
}

/**
 * Extracts a string auth state from an `auth` event payload when present, else returns `null`.
 *
 * @param {Record<string, unknown>} payload - Raw inbound `auth` event payload.
 * @returns {string|null}
 */
function extractAuthState(payload) {
  if (typeof payload.state === 'string') {
    return payload.state;
  }
  const auth = payload.auth;
  if (auth !== null && typeof auth === 'object' && !Array.isArray(auth)) {
    const state = /** @type {Record<string, unknown>} */ (auth).state;
    return typeof state === 'string' ? state : null;
  }
  return null;
}

/**
 * Resolves a relative pathname against `httpBaseUrl`, rejecting protocol-relative, backslash,
 * traversal, or origin-escaping paths cleanly.
 *
 * @param {string} httpBaseUrl - Configured HTTP base URL.
 * @param {string} pathname - Relative path starting with `/`.
 * @returns {string|null}
 */
function resolveSafeSdkHttpUrl(httpBaseUrl, pathname) {
  if (!httpBaseUrl) {
    return null;
  }
  /** @type {URL} */
  let baseUrl;
  try {
    baseUrl = new URL(httpBaseUrl);
  } catch {
    return null;
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    return null;
  }
  if (
    typeof pathname !== 'string' ||
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    pathname.includes('\\')
  ) {
    return null;
  }
  const pathOnly = pathname.split(/[?#]/)[0];
  if (DOT_DOT_SEGMENT_REGEX.test(pathOnly)) {
    return null;
  }
  const basePath = baseUrl.pathname.replace(TRAILING_SLASHES_REGEX, '');
  const normalizedBase = baseUrl.origin + basePath;
  /** @type {URL} */
  let candidate;
  try {
    candidate = new URL(normalizedBase + pathname);
  } catch {
    return null;
  }
  if (candidate.origin !== baseUrl.origin) {
    return null;
  }
  const withinBase =
    basePath === '' || candidate.pathname === basePath || candidate.pathname.startsWith(basePath + '/');
  return withinBase ? candidate.href : null;
}

/**
 * Cancels an oversized response body best-effort so underlying sockets do not stall.
 *
 * @param {SdkFetchResponseLike} res - Fetch response object.
 */
function cancelResponseBody(res) {
  if (res.body && typeof res.body.cancel === 'function') {
    res.body.cancel().catch(() => {
      // Best-effort cleanup for rejected oversized response body.
    });
  }
}

/**
 * Reads `content-length` header when present and returns true if it exceeds `SDK_MAX_JSON_BYTES`.
 *
 * @param {SdkFetchResponseLike} res - Fetch response object.
 * @returns {boolean}
 */
function hasOversizedContentLength(res) {
  if (!res.headers || typeof res.headers.get !== 'function') {
    return false;
  }
  const rawLen = res.headers.get('content-length');
  if (rawLen === null || rawLen.trim() === '') {
    return false;
  }
  const parsed = Number(rawLen);
  return Number.isFinite(parsed) && parsed > SDK_MAX_JSON_BYTES;
}

/**
 * Encapsulates mutable `ha-eufy-sdk-bridge` WebSocket transport, keepalive timers, RPC correlation,
 * health tracking, and bounded HTTP helpers without module-level mutable state.
 */
class EufySdkSession {
  /**
   * @param {EufySdkSessionOptions} [opts={}] - Explicit transport endpoints, hooks, and test doubles.
   */
  constructor(opts = {}) {
    /** @type {string} */
    this.wsUrl = typeof opts.wsUrl === 'string' ? opts.wsUrl.trim() : '';
    /** @type {string} */
    this.httpBaseUrl =
      opts.httpBaseUrl !== undefined
        ? String(opts.httpBaseUrl || '')
            .trim()
            .replace(TRAILING_SLASHES_REGEX, '')
        : deriveSdkHttpBaseUrl(this.wsUrl);
    /** @type {ReadonlyArray<UpstreamHealthCamera>} */
    this.cams = Array.isArray(opts.cams) ? opts.cams : [];
    /** @type {Map<string, UpstreamHealthCamera>} */
    this.bySerial = opts.bySerial instanceof Map ? opts.bySerial : new Map();
    /** @type {() => boolean} */
    this.isShuttingDownFn = typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : DEFAULT_SHUTTING_DOWN_FN;
    /** @type {SdkSocketConstructor|null} */
    this.webSocketCtor = typeof opts.WebSocket === 'function' ? opts.WebSocket : null;
    /** @type {SdkFetchLike|null} */
    this.fetchFn =
      typeof opts.fetch === 'function'
        ? opts.fetch
        : typeof globalThis.fetch === 'function'
          ? /** @type {SdkFetchLike} */ (globalThis.fetch)
          : null;
    /** @type {((info: SdkHelloInfo) => void)|null} */
    this.onHelloCallback = typeof opts.onHello === 'function' ? opts.onHello : null;
    /** @type {((eventName: string, payload: Record<string, unknown>) => void)|null} */
    this.onEventCallback = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    /** @type {((retrySecs: number) => void)|null} */
    this.onCloseCallback = typeof opts.onClose === 'function' ? opts.onClose : null;
    /** @type {(() => void)|null} */
    this.onInitialTelemetryCallback =
      typeof opts.onInitialTelemetryLoaded === 'function' ? opts.onInitialTelemetryLoaded : null;

    /** @type {SdkSocketLike|null} */
    this.ws = null;
    this.wsReady = false;
    this.wsReadyAt = 0;
    this.bridgeReady = false;
    /** @type {SdkHelloInfo|null} */
    this.helloInfo = null;
    this.authState = '';
    this.initialTelemetryLoaded = false;
    this._connectionEpoch = 0;
    this.reconnectAttempts = 0;
    this.awaitingPong = false;
    this.rpcSequence = 0;
    /** @type {Map<string, { timer: ManagedTimer, settle: (outcome: SdkRpcOutcome) => void }>} */
    this.pendingRpcMap = new Map();
    this.reconnectTimer = new ManagedTimer();
    this.handshakeTimer = new ManagedTimer();
    this.pingTimer = new ManagedTimer();
    this.pongTimeoutTimer = new ManagedTimer();
    /** @type {UpstreamHealthTracker<number, SdkHelloInfo>} */
    this.health = new UpstreamHealthTracker({
      flagKey: 'wsConnected',
      onFirstOutage: (retrySecs) =>
        log.warn('bridge', 'ha-eufy-sdk-bridge connection closed, retrying in ' + retrySecs + ' s'),
      onRepeatOutage: (retrySecs) =>
        log.debug('bridge', 'ha-eufy-sdk-bridge connection closed, retrying in ' + retrySecs + ' s'),
      onRecovered: (_cams, info) =>
        log.info(
          'bridge',
          'ha-eufy-sdk-bridge reconnected, listening for Eufy events (schemaVersion=' + info.schemaVersion + ')'
        ),
      onInitialHealthy: (_cams, info) =>
        log.info(
          'bridge',
          'connected to ha-eufy-sdk-bridge, listening for Eufy events (schemaVersion=' + info.schemaVersion + ')'
        ),
    });
    this.errorLogGate = new EpisodeLogGate();
  }

  /** @returns {number} */
  get connectionEpoch() {
    return this._connectionEpoch;
  }

  /** @returns {boolean} */
  isReady() {
    return this.wsReady;
  }

  /** @returns {boolean} */
  isBridgeReady() {
    return this.bridgeReady;
  }

  /** @returns {boolean} */
  isInitialTelemetryLoaded() {
    return this.initialTelemetryLoaded;
  }

  /**
   * Returns true when the WebSocket connection has been open and settled for more than `settleMs`.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} settleMs - Required post-connect settle window in milliseconds.
   * @returns {boolean}
   */
  isSettledForEvents(now, settleMs) {
    return this.wsReady ? now - this.wsReadyAt > settleMs : false;
  }

  /**
   * Returns true when the socket is ready, initial telemetry has loaded, and `readyDelayMs` has elapsed.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} readyDelayMs - Required post-connect delay before startup probes.
   * @returns {boolean}
   */
  canRunStartupProbeNow(now, readyDelayMs) {
    return this.wsReady && this.initialTelemetryLoaded ? now - this.wsReadyAt > readyDelayMs : false;
  }

  /**
   * Marks initial telemetry as loaded and fires `onInitialTelemetryLoaded` once on transition.
   */
  markInitialTelemetryLoaded() {
    if (this.initialTelemetryLoaded) {
      return;
    }
    this.initialTelemetryLoaded = true;
    if (this.onInitialTelemetryCallback) {
      try {
        this.onInitialTelemetryCallback();
      } catch (err) {
        log.error('bridge', 'ha-eufy-sdk-bridge onInitialTelemetryLoaded error: ' + formatErrorMessage(err));
      }
    }
  }

  /** @returns {SdkHelloInfo|null} */
  getHelloInfo() {
    return this.helloInfo;
  }

  /** @returns {string} */
  getAuthState() {
    return this.authState;
  }

  /** @returns {string} */
  getHttpBaseUrl() {
    return this.httpBaseUrl;
  }

  /**
   * Opens (or replaces) the `ha-eufy-sdk-bridge` WebSocket connection with handshake and keepalive watchdogs.
   */
  connect() {
    if (this.isShuttingDownFn()) {
      return;
    }
    if (!this.wsUrl) {
      log.info('bridge', 'ha-eufy-sdk-bridge wsUrl not configured, skipping WebSocket connect');
      return;
    }
    this._clearReconnectTimer();
    this._clearKeepaliveTimers();
    this._connectionEpoch += 1;
    this._resetConnectedState();
    this._failPendingRpcs(CLOSED_RPC_OUTCOME);
    this._closeActiveSocket();

    const WebSocketCtor = this._getWebSocketConstructor();
    /** @type {SdkSocketLike} */
    let socket;
    try {
      socket = new WebSocketCtor(this.wsUrl, {handshakeTimeout: SDK_HANDSHAKE_TIMEOUT_MS});
    } catch (err) {
      this.health.markDownSilent(this.cams);
      this._logSocketError(formatErrorMessage(err));
      this._scheduleReconnect();
      return;
    }
    this.ws = socket;
    this._startHandshakeTimer(socket);
    this._bindSocketListeners(socket);
  }

  /**
   * Sends a correlated command frame over the active WebSocket connection.
   * Validates `cmd` even when disconnected so caller mistakes reject loudly.
   *
   * @param {string} cmd - Non-empty command name.
   * @param {Record<string, unknown>} [params] - Optional command parameters.
   * @param {{ timeoutMs?: number }} [options] - Optional per-call timeout override.
   * @returns {Promise<SdkRpcOutcome>}
   */
  async call(cmd, params, options) {
    this.rpcSequence += 1;
    const requestId = 's' + this.rpcSequence;
    const payload = buildSdkCommand(requestId, cmd, params);
    const socket = this.ws;
    if (!socket || socket.readyState !== WS_OPEN) {
      return CLOSED_RPC_OUTCOME;
    }
    const timeoutMs =
      options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : SDK_RPC_TIMEOUT_MS;
    return new Promise((resolve) => {
      const timer = new ManagedTimer();
      /**
       * Resolves this pending RPC at most once and clears its timeout handle.
       *
       * @param {SdkRpcOutcome} outcome - Frozen RPC outcome.
       */
      const settle = (outcome) => {
        if (!this.pendingRpcMap.has(requestId)) {
          return;
        }
        this.pendingRpcMap.delete(requestId);
        timer.clear();
        resolve(outcome);
      };
      this.pendingRpcMap.set(requestId, {timer, settle});
      timer.after(timeoutMs, () => settle(TIMEOUT_RPC_OUTCOME));
      try {
        socket.send(JSON.stringify(payload), (err) => {
          if (err) {
            const error = formatErrorMessage(err);
            settle(
              Object.freeze({
                ok: false,
                response: /** @type {Record<string, unknown>} */ (EMPTY_OBJECT),
                error,
                errorCode: mapSdkErrorCode(error),
              })
            );
          }
        });
      } catch (err) {
        const error = formatErrorMessage(err);
        settle(
          Object.freeze({
            ok: false,
            response: /** @type {Record<string, unknown>} */ (EMPTY_OBJECT),
            error,
            errorCode: mapSdkErrorCode(error),
          })
        );
      }
    });
  }

  /**
   * Stops timers, resets readiness, bumps connection epoch, fails pending RPCs, and closes the active socket.
   */
  stop() {
    this._clearReconnectTimer();
    this._clearKeepaliveTimers();
    this.reconnectAttempts = 0;
    this._connectionEpoch += 1;
    this._resetConnectedState();
    this._failPendingRpcs(CLOSED_RPC_OUTCOME);
    this._closeActiveSocket();
  }

  /**
   * Stops the session and resets telemetry, RPC sequence, health, and error-log gate state.
   */
  reset() {
    this.stop();
    this.wsReadyAt = 0;
    this.initialTelemetryLoaded = false;
    this.rpcSequence = 0;
    this.health.reset();
    this.errorLogGate.reset();
  }

  /**
   * Performs a bounded JSON HTTP GET against `httpBaseUrl` + `pathname` without throwing.
   *
   * @param {string} pathname - Origin-relative path starting with `/`.
   * @param {{ timeoutMs?: number }} [options] - Optional request timeout override.
   * @returns {Promise<SdkHttpJsonResult>}
   */
  async fetchJson(pathname, options) {
    const targetUrl = resolveSafeSdkHttpUrl(this.httpBaseUrl, pathname);
    if (!targetUrl) {
      return Object.freeze({
        ok: false,
        status: 0,
        error: 'invalid SDK HTTP base URL or path',
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      });
    }
    if (typeof this.fetchFn !== 'function') {
      return Object.freeze({
        ok: false,
        status: 0,
        error: 'fetch unavailable',
        errorCode: EUFY_ERROR_CODES.FAILED,
      });
    }
    const timeoutMs =
      options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : SDK_HTTP_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = new ManagedTimer();
    let timedOut = false;
    timer.after(timeoutMs, () => {
      timedOut = true;
      controller.abort();
    });
    try {
      const res = await this.fetchFn(targetUrl, {signal: controller.signal});
      if (!res.ok) {
        const snippet = await readHttpErrorSnippet(res);
        const error = snippet ? 'HTTP ' + res.status + ': ' + snippet : 'HTTP ' + res.status;
        return Object.freeze({ok: false, status: res.status, error, errorCode: mapSdkErrorCode(error)});
      }
      if (hasOversizedContentLength(res)) {
        cancelResponseBody(res);
        return Object.freeze({
          ok: false,
          status: res.status,
          error: 'response exceeds maximum JSON size (' + SDK_MAX_JSON_BYTES + ' bytes)',
          errorCode: EUFY_ERROR_CODES.FAILED,
        });
      }
      const rawText = typeof res.text === 'function' ? await res.text() : '';
      if (Buffer.byteLength(rawText, 'utf8') > SDK_MAX_JSON_BYTES) {
        return Object.freeze({
          ok: false,
          status: res.status,
          error: 'response exceeds maximum JSON size (' + SDK_MAX_JSON_BYTES + ' bytes)',
          errorCode: EUFY_ERROR_CODES.FAILED,
        });
      }
      /** @type {unknown} */
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (err) {
        return Object.freeze({
          ok: false,
          status: res.status,
          error: 'invalid JSON: ' + formatErrorMessage(err),
          errorCode: EUFY_ERROR_CODES.FAILED,
        });
      }
      return Object.freeze({ok: true, status: res.status, data});
    } catch (err) {
      if (timedOut) {
        return Object.freeze({
          ok: false,
          status: 0,
          error: 'request timed out after ' + timeoutMs + 'ms',
          errorCode: EUFY_ERROR_CODES.TIMEOUT,
        });
      }
      const error = formatErrorMessage(err);
      return Object.freeze({ok: false, status: 0, error, errorCode: mapSdkErrorCode(error)});
    } finally {
      timer.clear();
    }
  }

  /**
   * Queries `GET /healthz` on `ha-eufy-sdk-bridge`.
   *
   * @param {{ timeoutMs?: number }} [options] - Optional request timeout override.
   * @returns {Promise<SdkHttpJsonResult>}
   */
  fetchHealth(options) {
    return this.fetchJson('/healthz', options);
  }

  /**
   * Queries `GET /recordings/<sn>` and normalizes entries into frozen `RecordingRecord` objects.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {{ timeoutMs?: number }} [options] - Optional request timeout override.
   * @returns {Promise<SdkRecordingsResult>}
   */
  async fetchRecordings(serial, options) {
    const trimmed = typeof serial === 'string' ? serial.trim() : '';
    if (!trimmed) {
      return Object.freeze({
        ok: false,
        status: 0,
        error: 'missing serial',
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
        records: EMPTY_RECORDINGS,
      });
    }
    const res = await this.fetchJson('/recordings/' + encodeURIComponent(trimmed), options);
    if (!res.ok) {
      return Object.freeze({
        ok: false,
        status: res.status,
        error: res.error,
        errorCode: res.errorCode,
        records: EMPTY_RECORDINGS,
      });
    }
    return Object.freeze({
      ok: true,
      status: res.status,
      records: parseSdkRecordingsResponse(res.data),
    });
  }

  /** @returns {SdkSocketConstructor} */
  _getWebSocketConstructor() {
    if (!this.webSocketCtor) {
      this.webSocketCtor = /** @type {SdkSocketConstructor} */ (/** @type {unknown} */ (require('ws')));
    }
    return this.webSocketCtor;
  }

  _resetConnectedState() {
    this.wsReady = false;
    this.bridgeReady = false;
    this.helloInfo = null;
    this.authState = '';
    this.initialTelemetryLoaded = false;
  }

  _clearReconnectTimer() {
    this.reconnectTimer.clear();
  }

  _clearKeepaliveTimers() {
    this.handshakeTimer.clear();
    this.pongTimeoutTimer.clear();
    this.pingTimer.clear();
    this.awaitingPong = false;
  }

  _closeActiveSocket() {
    const active = this.ws;
    this.ws = null;
    if (!active) {
      return;
    }
    try {
      active.close();
    } catch {
      // Ignore errors closing an already-closed socket.
    }
  }

  /**
   * Fails and clears every pending RPC with `outcome`.
   *
   * @param {SdkRpcOutcome} outcome - Frozen error outcome.
   */
  _failPendingRpcs(outcome) {
    for (const entry of [...this.pendingRpcMap.values()]) {
      entry.settle(outcome);
    }
  }

  /**
   * Schedules the next reconnect attempt using bounded exponential backoff and returns the delay in ms.
   *
   * @returns {number}
   */
  _scheduleReconnect() {
    const delayMs = computeSdkReconnectDelayMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer.after(delayMs, () => {
      if (!this.isShuttingDownFn()) {
        this.connect();
      }
    });
    return delayMs;
  }

  /**
   * Rate-limits socket error logs to `ERROR` on the first error of an episode and `DEBUG` on repeats.
   *
   * @param {string} errMsg - Formatted error message.
   */
  _logSocketError(errMsg) {
    if (this.errorLogGate.acquire(SDK_ERROR_GATE_KEY)) {
      log.error('bridge', 'ha-eufy-sdk-bridge socket error: ' + errMsg);
    } else {
      log.debug('bridge', 'ha-eufy-sdk-bridge socket error: ' + errMsg);
    }
  }

  /**
   * Records inbound activity on the active socket so keepalive timeout tracking clears.
   *
   * @param {SdkSocketLike} socket - Socket receiving a pong or message frame.
   */
  _noteSocketInbound(socket) {
    if (socket === this.ws) {
      this.awaitingPong = false;
      this.pongTimeoutTimer.clear();
    }
  }

  /**
   * Arms the 10s handshake watchdog requiring the initial `hello` frame after connect().
   *
   * @param {SdkSocketLike} socket - Newly constructed socket instance.
   */
  _startHandshakeTimer(socket) {
    this.handshakeTimer.after(SDK_HANDSHAKE_TIMEOUT_MS, () => {
      if (socket === this.ws && !this.wsReady) {
        log.warn('bridge', 'ha-eufy-sdk-bridge hello handshake timed out after 10 s, reconnecting');
        terminateSdkSocket(socket);
      }
    });
  }

  /**
   * Starts periodic 30s WebSocket ping probes with a 10s pong/inbound timeout.
   *
   * @param {SdkSocketLike} socket - Open socket instance.
   */
  _startKeepaliveLoop(socket) {
    if (typeof socket.ping !== 'function') {
      return;
    }
    this.awaitingPong = false;
    this.pingTimer.every(SDK_PING_INTERVAL_MS, () => {
      if (socket !== this.ws || socket.readyState !== WS_OPEN || typeof socket.ping !== 'function') {
        return;
      }
      this.awaitingPong = true;
      this.pongTimeoutTimer.after(SDK_PONG_TIMEOUT_MS, () => {
        if (socket === this.ws && this.awaitingPong) {
          log.warn('bridge', 'ha-eufy-sdk-bridge keepalive ping timed out after 10 s, reconnecting');
          terminateSdkSocket(socket);
        }
      });
      try {
        socket.ping();
      } catch (err) {
        this.awaitingPong = false;
        this.pongTimeoutTimer.clear();
        this._logSocketError(formatErrorMessage(err));
      }
    });
  }

  /**
   * Attaches active-socket-guarded listeners for `open`, `pong`, `message`, `close`, and `error`.
   *
   * @param {SdkSocketLike} socket - Newly created WebSocket instance.
   */
  _bindSocketListeners(socket) {
    socket.on('open', () => {
      if (socket === this.ws) {
        this._startKeepaliveLoop(socket);
      }
    });
    socket.on('pong', () => {
      this._noteSocketInbound(socket);
    });
    socket.on('message', (rawFrame) => {
      if (socket !== this.ws) {
        return;
      }
      this._noteSocketInbound(socket);
      this._handleInboundFrame(rawFrame);
    });
    socket.on('close', () => {
      if (socket !== this.ws) {
        return;
      }
      this._handleActiveSocketClose();
    });
    socket.on('error', (err) => {
      if (socket === this.ws) {
        this._logSocketError(formatErrorMessage(err));
      }
    });
  }

  /**
   * Parses and routes one inbound frame on the active WebSocket connection.
   *
   * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
   */
  _handleInboundFrame(rawFrame) {
    const msg = parseInboundSdkMessage(rawFrame);
    switch (msg.kind) {
      case INBOUND_SDK_MESSAGE_KINDS.HELLO: {
        this.handshakeTimer.clear();
        const helloInfo = Object.freeze({
          schemaVersion: msg.schemaVersion,
          bridgeId: msg.bridgeId,
          authState: msg.authState,
        });
        this.helloInfo = helloInfo;
        this.authState = msg.authState;
        this.wsReady = true;
        this.wsReadyAt = Date.now();
        this.reconnectAttempts = 0;
        this.errorLogGate.reset();
        this.health.markHealthy(this.cams, helloInfo);
        if (this.onHelloCallback) {
          try {
            this.onHelloCallback(helloInfo);
          } catch (err) {
            log.error('bridge', 'ha-eufy-sdk-bridge onHello error: ' + formatErrorMessage(err));
          }
        }
        return;
      }
      case INBOUND_SDK_MESSAGE_KINDS.RESULT: {
        const pending = this.pendingRpcMap.get(msg.id);
        if (!pending) {
          return;
        }
        if (msg.ok) {
          pending.settle(Object.freeze({ok: true, response: msg.response}));
          return;
        }
        const error = formatSdkError(msg.response);
        pending.settle(
          Object.freeze({
            ok: false,
            response: msg.response,
            error,
            errorCode: mapSdkErrorCode(error),
          })
        );
        return;
      }
      case INBOUND_SDK_MESSAGE_KINDS.EVENT: {
        if (msg.eventName === 'ready') {
          this.bridgeReady = true;
        } else if (msg.eventName === 'auth') {
          const nextAuth = extractAuthState(msg.payload);
          if (nextAuth !== null) {
            this.authState = nextAuth;
          }
        }
        if (this.onEventCallback) {
          try {
            this.onEventCallback(msg.eventName, msg.payload);
          } catch (err) {
            log.error('bridge', 'ha-eufy-sdk-bridge onEvent error: ' + formatErrorMessage(err));
          }
        }
        return;
      }
      case INBOUND_SDK_MESSAGE_KINDS.INVALID:
        log.warn('bridge', 'ignoring malformed ha-eufy-sdk-bridge message: ' + msg.error);
        return;
      default:
        return;
    }
  }

  _handleActiveSocketClose() {
    this._connectionEpoch += 1;
    this.ws = null;
    this._clearKeepaliveTimers();
    this._resetConnectedState();
    this._failPendingRpcs(CLOSED_RPC_OUTCOME);
    if (this.isShuttingDownFn()) {
      return;
    }
    const retryDelayMs = this._scheduleReconnect();
    const retrySecs = Math.round(retryDelayMs / MS_PER_SECOND);
    this.health.markDown(this.cams, retrySecs);
    if (this.onCloseCallback) {
      try {
        this.onCloseCallback(retrySecs);
      } catch (err) {
        log.error('bridge', 'ha-eufy-sdk-bridge onClose error: ' + formatErrorMessage(err));
      }
    }
  }
}

module.exports = {
  SDK_RPC_TIMEOUT_MS,
  SDK_HANDSHAKE_TIMEOUT_MS,
  SDK_PING_INTERVAL_MS,
  SDK_PONG_TIMEOUT_MS,
  SDK_HTTP_TIMEOUT_MS,
  deriveSdkHttpBaseUrl,
  resolveSafeSdkHttpUrl,
  EufySdkSession,
};
