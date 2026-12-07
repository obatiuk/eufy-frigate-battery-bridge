// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * eufy-security-ws WebSocket connection lifecycle, schema negotiation, JSON-RPC transport,
 * and encapsulated EufyWsSession state.
 */
'use strict';

const {cfg} = require('../../config');
const {log, formatErrorMessage} = require('../../logger');
const {stations} = require('../../domain/station');
const {ManagedTimer, computeBackoffMs} = require('../../domain/timers');
const {renderCameraCards} = require('../../overlay/card-renderer');
const {pushFrameToEncoder} = require('../../media/encoder');
const {validateEufyWsVersion, resetServiceVersionChecks} = require('../service-versions');
const {TRACE_ENABLED, TRACE_EVENTS, TRACE_FLAGS, traceEmit, triggerTraceWindow} = require('../../trace');
const {UpstreamHealthTracker, EpisodeLogGate} = require('../upstream-health');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../domain/station").StationRegistry} StationRegistry */
/**
 * @typedef {{
 *   readyState: number,
 *   send: (data: string, cb?: (err?: Error|null) => void) => void,
 *   close: () => void,
 *   ping?: () => void,
 *   terminate?: () => void,
 *   on: (event: string, listener: (...args: unknown[]) => void) => void,
 * }} WsSocketLike
 */
/** @typedef {new (url: string, options?: {handshakeTimeout?: number}) => WsSocketLike} WsSocketConstructor */
/** @typedef {Readonly<{ok: boolean, permanentRejection: boolean}>} PropertyWriteOutcome */
/**
 * @typedef {{
 *   type?: string,
 *   messageId?: string,
 *   success?: boolean,
 *   errorCode?: string,
 *   message?: unknown,
 *   error?: unknown,
 *   result?: Record<string, unknown>,
 * } & Record<string, unknown>} RpcResponse
 */
/**
 * @typedef {{
 *   source?: string,
 *   event?: string,
 *   serialNumber?: string,
 *   state?: boolean,
 *   name?: string,
 *   value?: unknown,
 *   device?: { serialNumber?: string } & Record<string, unknown>,
 *   data?: unknown,
 *   returnCode?: number,
 *   buffer?: Buffer | { type?: string, data?: number[] } | ArrayLike<number>,
 *   metadata?: {
 *     videoCodec?: string,
 *     videoFPS?: number,
 *     videoWidth?: number,
 *     videoHeight?: number,
 *   } & Record<string, unknown>,
 * } & Record<string, unknown>} EufyWsEventPayload
 */
/**
 * @typedef {{
 *   onEnsureInitialConnected?: (stateObj: Record<string, unknown>) => Promise<void>,
 *   onFetchAllTelemetry?: (forceRefresh?: boolean) => Promise<void>,
 *   onApplyDeviceProperties?: (cam: Camera, props: Record<string, unknown>, allowCardRebuild?: boolean) => void,
 *   onRecoverDriverAndStations?: (reason: string) => Promise<void>,
 * }} EufySubsystemHandlers
 */
/**
 * @typedef {{
 *   stationRegistry?: StationRegistry,
 *   cams?: Camera[],
 *   bySerial?: Map<string, Camera>,
 *   wsReadyAt?: number,
 *   isShuttingDown?: () => boolean,
 *   onEvent?: (eventPayload: EufyWsEventPayload) => void,
 *   onWsClosedStop?: (cam: Camera) => void,
 *   onDeviceOfflineStop?: (cam: Camera) => void,
 *   onDeviceOnlineResume?: (cam: Camera) => void,
 *   onInitialTelemetryLoaded?: () => void,
 *   WebSocket?: WsSocketConstructor,
 * } & EufySubsystemHandlers} EufyClientHooks
 */

const WS_OPEN = 1;
const WS_RPC_TIMEOUT_MS = 20000;
const WS_RECONNECT_DELAY_MS = 10000;
const WS_RECONNECT_MAX_DELAY_MS = 60000;
const WS_RECONNECT_BACKOFF_FACTOR = 2;
const WS_RECONNECT_INITIAL_JITTER_MS = 400;
const WS_RECONNECT_JITTER_RATIO = 0.2;
const WS_HANDSHAKE_TIMEOUT_MS = 10000;
const WS_PING_INTERVAL_MS = 30000;
const WS_PONG_TIMEOUT_MS = 10000;
const MS_PER_SECOND = 1000;
const INITIAL_TELEMETRY_RETRY_MS = 10000;
const MAX_SUPPORTED_API_SCHEMA = 21;
const TRACE_EMIT_VEC_LEN = 7;
const DEFAULT_TRACE_CAM_ID = 255;
const US_PER_MS = 1000;
const WS_SLOW_PARSE_THRESHOLD_US = 15000;
const DATABASE_QUERY_CMD_PREFIX = 'station.database_query_';
const wsTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;

const WS_MSG_TRACE_KINDS = Object.freeze({
  OTHER: 0,
  VIDEO_DATA: 1,
  AUDIO_DATA: 2,
  PROPERTY_CHANGED: 3,
  RESULT: 4,
});

/** @type {Readonly<Record<string, number>>} */
const WS_EVENT_TRACE_KIND_MAP = Object.freeze({
  'livestream video data': WS_MSG_TRACE_KINDS.VIDEO_DATA,
  'download video data': WS_MSG_TRACE_KINDS.VIDEO_DATA,
  'livestream audio data': WS_MSG_TRACE_KINDS.AUDIO_DATA,
  'download audio data': WS_MSG_TRACE_KINDS.AUDIO_DATA,
  'property changed': WS_MSG_TRACE_KINDS.PROPERTY_CHANGED,
});

const WS_RPC_COMMANDS = Object.freeze({
  OTHER: 0,
  PING: 1,
  SET_API_SCHEMA: 2,
  START_LISTENING: 3,
  DRIVER_POLL_REFRESH: 4,
  DRIVER_CONNECT: 5,
  DRIVER_IS_CONNECTED: 6,
  STATION_CONNECT: 7,
  STATION_DISCONNECT: 8,
  STATION_IS_CONNECTED: 9,
  DATABASE_QUERY_BY_DATE: 10,
  DATABASE_QUERY_LATEST_INFO: 11,
  DATABASE_QUERY_OTHER: 12,
  START_LIVESTREAM: 13,
  STOP_LIVESTREAM: 14,
  START_RTSP_LIVESTREAM: 15,
  STOP_RTSP_LIVESTREAM: 16,
  START_DOWNLOAD: 17,
  CANCEL_DOWNLOAD: 18,
  GET_PROPERTIES: 19,
  GET_PROPERTIES_METADATA: 20,
  SET_PROPERTY: 21,
});

/** @type {Readonly<Record<string, number>>} */
const WS_RPC_COMMAND_MAP = Object.freeze({
  set_api_schema: WS_RPC_COMMANDS.SET_API_SCHEMA,
  start_listening: WS_RPC_COMMANDS.START_LISTENING,
  'driver.poll_refresh': WS_RPC_COMMANDS.DRIVER_POLL_REFRESH,
  'driver.connect': WS_RPC_COMMANDS.DRIVER_CONNECT,
  'driver.is_connected': WS_RPC_COMMANDS.DRIVER_IS_CONNECTED,
  'station.connect': WS_RPC_COMMANDS.STATION_CONNECT,
  'station.disconnect': WS_RPC_COMMANDS.STATION_DISCONNECT,
  'station.is_connected': WS_RPC_COMMANDS.STATION_IS_CONNECTED,
  'station.database_query_by_date': WS_RPC_COMMANDS.DATABASE_QUERY_BY_DATE,
  'station.database_query_latest_info': WS_RPC_COMMANDS.DATABASE_QUERY_LATEST_INFO,
  'device.start_livestream': WS_RPC_COMMANDS.START_LIVESTREAM,
  'device.stop_livestream': WS_RPC_COMMANDS.STOP_LIVESTREAM,
  'device.start_rtsp_livestream': WS_RPC_COMMANDS.START_RTSP_LIVESTREAM,
  'device.stop_rtsp_livestream': WS_RPC_COMMANDS.STOP_RTSP_LIVESTREAM,
  'device.start_download': WS_RPC_COMMANDS.START_DOWNLOAD,
  'device.cancel_download': WS_RPC_COMMANDS.CANCEL_DOWNLOAD,
  'device.get_properties': WS_RPC_COMMANDS.GET_PROPERTIES,
  'device.get_properties_metadata': WS_RPC_COMMANDS.GET_PROPERTIES_METADATA,
  'device.set_property': WS_RPC_COMMANDS.SET_PROPERTY,
});

const INBOUND_WS_MESSAGE_KINDS = Object.freeze({
  VERSION: 'version',
  RESULT: 'result',
  EVENT: 'event',
  INVALID: 'invalid',
});

/**
 * @typedef {Readonly<{
 *   kind: 'version',
 *   message: Record<string, unknown>,
 *   serverVersion: string,
 *   maxSchemaVersion: unknown,
 * }> | Readonly<{
 *   kind: 'result',
 *   messageId: string,
 *   response: RpcResponse,
 * }> | Readonly<{
 *   kind: 'event',
 *   event: EufyWsEventPayload,
 * }> | Readonly<{
 *   kind: 'invalid',
 *   error: string,
 *   malformedJson: boolean,
 * }>} InboundWsMessage
 */

const PROPERTY_SYNC_KINDS = Object.freeze({
  QUALITY: 'quality',
  RECORDING: 'recording',
  RTSP: 'rtsp',
});

/** @type {PropertyWriteOutcome} */
const FAILED_PROPERTY_WRITE = Object.freeze({ok: false, permanentRejection: false});
const DEFAULT_SHUTTING_DOWN_FN = () => false;
const NOOP_ASYNC_FN = async () => {};
const NOOP_SYNC_FN = () => {};

/**
 * Computes the next WebSocket reconnect delay in milliseconds using bounded exponential backoff
 * (`10s` initial, `20s`, `40s`, up to `60s` max) with jitter.
 *
 * @param {number} [attempt=0] - Zero-based consecutive failed reconnect attempt counter.
 * @param {() => number} [randomFn=Math.random] - Uniform `[0, 1)` random generator.
 * @returns {number}
 */
function computeWsReconnectDelayMs(attempt = 0, randomFn = Math.random) {
  return computeBackoffMs({
    baseMs: WS_RECONNECT_DELAY_MS,
    maxMs: WS_RECONNECT_MAX_DELAY_MS,
    factor: WS_RECONNECT_BACKOFF_FACTOR,
    attempt,
    initialJitterMs: WS_RECONNECT_INITIAL_JITTER_MS,
    jitterRatio: WS_RECONNECT_JITTER_RATIO,
    randomFn,
  });
}

/**
 * Terminates a stalled or half-open WebSocket immediately, falling back to close() on minimal test stubs.
 *
 * @param {WsSocketLike} socket - Target socket instance.
 */
function terminateWsSocket(socket) {
  try {
    if (typeof socket.terminate === 'function') {
      socket.terminate();
    } else if (typeof socket.close === 'function') {
      socket.close();
    }
  } catch (err) {
    // Ignore errors terminating an already-closing socket.
  }
}

/**
 * Returns true when a non-direct camera still lacks battery telemetry, shows disruption, or lacks RTSP URL.
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {boolean}
 */
function needsInitialTelemetryRetry(cam) {
  const telemetry = cam.getTelemetry();
  return (
    cam.usesEufyWs() &&
    (!telemetry.hasBatteryReading() ||
      telemetry.hasServiceDisruption() ||
      (cam.supportsRtspPull() && !cam.getRtspUrl()))
  );
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainWsObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

const EMPTY_WS_FRAME_ERROR = 'empty WebSocket frame';
const NON_OBJECT_WS_FRAME_ERROR = 'expected JSON object frame';
const EMPTY_WS_FRAME_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: EMPTY_WS_FRAME_ERROR,
  malformedJson: true,
});
const NON_OBJECT_WS_FRAME_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: NON_OBJECT_WS_FRAME_ERROR,
  malformedJson: true,
});
const MISSING_RPC_ID_WS_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: 'missing result messageId',
  malformedJson: false,
});
const UNSUPPORTED_TYPE_WS_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: 'unsupported message type',
  malformedJson: false,
});
/** @type {EufyWsEventPayload} */
const EMPTY_WS_EVENT_PAYLOAD = Object.freeze({});

/**
 * Decodes and validates a raw WebSocket frame as a plain JSON object, returning an error string when malformed.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {Record<string, unknown>|string}
 */
function decodeWsJsonObject(rawFrame) {
  if (rawFrame === null || rawFrame === undefined) {
    return EMPTY_WS_FRAME_ERROR;
  }
  /** @type {unknown} */
  let parsed;
  try {
    const rawText =
      typeof rawFrame === 'string'
        ? rawFrame
        : Buffer.isBuffer(rawFrame)
          ? rawFrame.toString('utf8')
          : String(rawFrame);
    parsed = JSON.parse(rawText);
  } catch (err) {
    return formatErrorMessage(err);
  }
  return isPlainWsObject(parsed) ? parsed : NON_OBJECT_WS_FRAME_ERROR;
}

/**
 * Narrows an already-decoded WebSocket JSON object into a frozen discriminated `InboundWsMessage`.
 *
 * @param {Record<string, unknown>} decoded - Plain JSON object decoded from an inbound WS frame.
 * @returns {InboundWsMessage}
 */
function narrowDecodedWsMessage(decoded) {
  switch (decoded.type) {
    case INBOUND_WS_MESSAGE_KINDS.VERSION:
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.VERSION,
        message: decoded,
        serverVersion: typeof decoded.serverVersion === 'string' ? decoded.serverVersion : '',
        maxSchemaVersion: decoded.maxSchemaVersion,
      });
    case INBOUND_WS_MESSAGE_KINDS.RESULT:
      if (typeof decoded.messageId !== 'string' || !decoded.messageId) {
        return MISSING_RPC_ID_WS_RESULT;
      }
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.RESULT,
        messageId: decoded.messageId,
        response: /** @type {RpcResponse} */ (decoded),
      });
    case INBOUND_WS_MESSAGE_KINDS.EVENT:
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.EVENT,
        event: /** @type {EufyWsEventPayload} */ (
          isPlainWsObject(decoded.event) ? decoded.event : EMPTY_WS_EVENT_PAYLOAD
        ),
      });
    default:
      return UNSUPPORTED_TYPE_WS_RESULT;
  }
}

/**
 * Parses and narrows a raw inbound WebSocket frame from eufy-security-ws into a frozen
 * discriminated union (`version`, `result`, `event`, or `invalid`).
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {InboundWsMessage}
 */
function parseInboundWsMessage(rawFrame) {
  const decoded = decodeWsJsonObject(rawFrame);
  if (typeof decoded === 'string') {
    if (decoded === EMPTY_WS_FRAME_ERROR) {
      return EMPTY_WS_FRAME_RESULT;
    }
    if (decoded === NON_OBJECT_WS_FRAME_ERROR) {
      return NON_OBJECT_WS_FRAME_RESULT;
    }
    return Object.freeze({
      kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
      error: decoded,
      malformedJson: true,
    });
  }
  return narrowDecodedWsMessage(decoded);
}

/**
 * Formats an eufy-security-ws RPC error response, combining errorCode with any diagnostic
 * message or error detail so generic errorCodes like 'unknown_error' do not hide root causes.
 *
 * @param {Record<string, unknown>|null|undefined} res - RPC response object from eufy-security-ws.
 * @returns {string}
 */
function formatRpcError(res) {
  const code = res && res.errorCode ? String(res.errorCode).trim() : '';
  const rawDetail = res ? res.message || res.error || '' : '';
  const detail = typeof rawDetail === 'string' ? rawDetail.trim() : rawDetail ? formatErrorMessage(rawDetail) : '';
  if (code && detail && detail !== code) {
    return code + ' (' + detail + ')';
  }
  return code || detail || 'unknown';
}

/**
 * Computes the UTF-8 or binary byte length of an inbound WebSocket frame without heap copies.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer/TypedArray frame from `ws`.
 * @returns {number}
 */
function measureWsFrameByteLength(rawFrame) {
  if (rawFrame === null || rawFrame === undefined) {
    return 0;
  }
  if (typeof rawFrame === 'string') {
    return Buffer.byteLength(rawFrame, 'utf8');
  }
  if (ArrayBuffer.isView(rawFrame) || rawFrame instanceof ArrayBuffer) {
    return rawFrame.byteLength;
  }
  return Buffer.byteLength(String(rawFrame), 'utf8');
}

/**
 * Classifies a decoded WebSocket JSON payload into a compact `WS_MSG_TRACE_KINDS` integer code.
 *
 * @param {Record<string, unknown>|string} decoded - Decoded JSON object or error message string.
 * @returns {number}
 */
function classifyWsInboundKindCode(decoded) {
  if (typeof decoded === 'string') {
    return WS_MSG_TRACE_KINDS.OTHER;
  }
  if (decoded.type === INBOUND_WS_MESSAGE_KINDS.RESULT) {
    return WS_MSG_TRACE_KINDS.RESULT;
  }
  if (decoded.type === INBOUND_WS_MESSAGE_KINDS.EVENT && isPlainWsObject(decoded.event)) {
    const evName = typeof decoded.event.event === 'string' ? decoded.event.event : '';
    return evName && Object.hasOwn(WS_EVENT_TRACE_KIND_MAP, evName)
      ? WS_EVENT_TRACE_KIND_MAP[evName]
      : WS_MSG_TRACE_KINDS.OTHER;
  }
  return WS_MSG_TRACE_KINDS.OTHER;
}

/**
 * Classifies an outbound JSON-RPC command payload into a compact `WS_RPC_COMMANDS` integer code.
 *
 * @param {Record<string, unknown>} commandPayload - Outbound command dictionary.
 * @returns {number}
 */
function classifyWsRpcCommandCode(commandPayload) {
  const rawCmd = commandPayload && typeof commandPayload.command === 'string' ? commandPayload.command : '';
  if (!rawCmd) {
    return WS_RPC_COMMANDS.OTHER;
  }
  if (Object.hasOwn(WS_RPC_COMMAND_MAP, rawCmd)) {
    return WS_RPC_COMMAND_MAP[rawCmd];
  }
  return rawCmd.startsWith(DATABASE_QUERY_CMD_PREFIX) ? WS_RPC_COMMANDS.DATABASE_QUERY_OTHER : WS_RPC_COMMANDS.OTHER;
}

/**
 * Unpacks a `TRACE_EVENTS.WS_MSG_IN` binary record into byte length, `JSON.parse` duration, and kind fields.
 *
 * @param {{ flags: number, v0: number, v1: number, v2: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   rawBytes: number,
 *   parseUs: number,
 *   kindCode: number,
 *   slowParse: boolean,
 * }>}
 */
function unpackWsMsgInRecord(rec) {
  return Object.freeze({
    rawBytes: rec.v0 | 0,
    parseUs: rec.v1 | 0,
    kindCode: rec.v2 | 0,
    slowParse: (rec.flags & TRACE_FLAGS.ANOMALY) !== 0,
  });
}

/**
 * Unpacks a `TRACE_EVENTS.WS_RPC` binary record into command code, RTT `us`, success, and concurrency fields.
 *
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   cmdCode: number,
 *   rttUs: number,
 *   success: number,
 *   inFlightRpcCount: number,
 *   rpcSeq: number,
 * }>}
 */
function unpackWsRpcRecord(rec) {
  return Object.freeze({
    cmdCode: rec.v0 | 0,
    rttUs: rec.v1 | 0,
    success: rec.v2 | 0,
    inFlightRpcCount: rec.v3 | 0,
    rpcSeq: rec.corrId >>> 0,
  });
}

/**
 * Encapsulates mutable eufy-security-ws WebSocket transport, JSON-RPC correlation,
 * client lifecycle hooks, subsystem callbacks, and per-camera property/telemetry sync state.
 */
class EufyWsSession {
  /**
   * @param {EufyClientHooks} [hooks={}] - Optional initial client hooks and subsystem callbacks.
   */
  constructor(hooks = {}) {
    /** @type {StationRegistry} */
    this.stationRegistry = hooks && hooks.stationRegistry ? hooks.stationRegistry : stations;
    /** @type {WsSocketConstructor|null} */
    this.webSocketCtor = null;
    /** @type {WsSocketLike|null} */
    this.ws = null;
    this.wsReady = false;
    this.wsReadyAt = 0;
    this.wsHealth = new UpstreamHealthTracker({
      flagKey: 'wsConnected',
      onFirstOutage: (/** @type {number} */ retrySecs) =>
        log.warn('bridge', 'eufy-security-ws connection closed, retrying in ' + retrySecs + ' s'),
      onRepeatOutage: (/** @type {number} */ retrySecs) =>
        log.debug('bridge', 'eufy-security-ws connection closed, retrying in ' + retrySecs + ' s'),
      onRecovered: (_cams, /** @type {number} */ targetSchema) =>
        log.info('bridge', 'eufy-security-ws reconnected, listening for eufy events (apiSchema=' + targetSchema + ')'),
      onInitialHealthy: (_cams, /** @type {number} */ targetSchema) =>
        log.info('bridge', 'listening for eufy events (apiSchema=' + targetSchema + ')'),
    });
    this.wsErrorLogGate = new EpisodeLogGate();
    this.wsReconnectAttempts = 0;
    this.awaitingPong = false;
    this.pingInFlight = false;
    this.pingSentMonoMs = 0;
    this.wsReconnectTimer = new ManagedTimer();
    this.wsHandshakeTimer = new ManagedTimer();
    this.wsPingTimer = new ManagedTimer();
    this.wsPongTimeoutTimer = new ManagedTimer();
    this.initialTelemetryRetryTimer = new ManagedTimer();
    this.initialTelemetryLoaded = false;
    this.rpcSequence = 0;
    /** @type {Map<string, (res: RpcResponse) => void>} */
    this.pendingRpcMap = new Map();

    /** @type {Camera[]} */
    this.cams = [];
    /** @type {Map<string, Camera>} */
    this.bySerial = new Map();
    /** @type {() => boolean} */
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    /** @type {((eventPayload: EufyWsEventPayload) => void)|null} */
    this.onEventCallback = null;
    /** @type {((cam: Camera) => void)|null} */
    this.onWsClosedStopCallback = null;
    /** @type {((cam: Camera) => void)|null} */
    this.onDeviceOfflineStopCallback = null;
    /** @type {((cam: Camera) => void)|null} */
    this.onDeviceOnlineResumeCallback = null;
    /** @type {(() => void)|null} */
    this.onInitialTelemetryCallback = null;

    /** @type {(stateObj: Record<string, unknown>) => Promise<void>} */
    this.defaultEnsureInitialConnectedFn = NOOP_ASYNC_FN;
    /** @type {(forceRefresh?: boolean) => Promise<void>} */
    this.defaultFetchAllTelemetryFn = NOOP_ASYNC_FN;
    /** @type {(cam: Camera, props: Record<string, unknown>, allowCardRebuild?: boolean) => void} */
    this.defaultApplyDevicePropertiesFn = NOOP_SYNC_FN;
    /** @type {(reason: string) => Promise<void>} */
    this.defaultRecoverDriverAndStationsFn = NOOP_ASYNC_FN;

    /** @type {(stateObj: Record<string, unknown>) => Promise<void>} */
    this.onEnsureInitialConnectedFn = NOOP_ASYNC_FN;
    /** @type {(forceRefresh?: boolean) => Promise<void>} */
    this.onFetchAllTelemetryFn = NOOP_ASYNC_FN;
    /** @type {(cam: Camera, props: Record<string, unknown>, allowCardRebuild?: boolean) => void} */
    this.onApplyDevicePropertiesFn = NOOP_SYNC_FN;
    /** @type {(reason: string) => Promise<void>} */
    this.onRecoverDriverAndStationsFn = NOOP_ASYNC_FN;

    /** @type {Map<string, Promise<PropertyWriteOutcome>>} */
    this.propertySyncChains = new Map();
    /** @type {Map<string, object>} */
    this.qualitySyncInFlight = new Map();
    /** @type {Map<string, object>} */
    this.recordingSyncInFlight = new Map();
    /** @type {Map<string, object>} */
    this.rtspSyncInFlight = new Map();
    /** @type {Promise<void>|null} */
    this.telemetryFetchInFlight = null;
    this.activeFetchForced = false;
    this.pendingForcedFetch = false;
    this.cloudDriverOffline = false;
    /** @type {number|null} */
    this.lastPollRefreshAt = null;
    this.telemetryPollTimer = new ManagedTimer();

    if (hooks && Object.keys(hooks).length > 0) {
      this.configureHooks(hooks);
      this.registerSubsystems(hooks);
    }
  }

  /** @returns {boolean} */
  isReady() {
    return this.wsReady;
  }

  /** @returns {boolean} */
  isInitialTelemetryLoaded() {
    return this.initialTelemetryLoaded;
  }

  /** @returns {boolean} */
  isShuttingDown() {
    return this.isShuttingDownFn();
  }

  /**
   * Returns true when the WebSocket connection has been open and settled for at least settleMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} settleMs - Required post-connect settle window in milliseconds.
   * @returns {boolean}
   */
  isSettledForEvents(now, settleMs) {
    return this.wsReady ? now - this.wsReadyAt > settleMs : false;
  }

  /**
   * Returns true when the WebSocket connection is ready, initial telemetry has loaded,
   * and the post-connect startup probe delay has elapsed.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} readyDelayMs - Required post-connect delay before startup probes.
   * @returns {boolean}
   */
  canRunStartupProbeNow(now, readyDelayMs) {
    return this.wsReady && this.initialTelemetryLoaded ? now - this.wsReadyAt > readyDelayMs : false;
  }

  /**
   * Returns true while an epoch-guarded property sync of `kind` is already in flight for `serial`.
   *
   * @param {string} kind - Sync category from PROPERTY_SYNC_KINDS.
   * @param {string} serial - Camera hardware serial number.
   * @returns {boolean}
   */
  hasPropertySyncInFlight(kind, serial) {
    return this.getPropertySyncMap(kind).has(serial);
  }

  /**
   * Returns true if the unforced offline HomeBase `driver.poll_refresh` cooldown has elapsed.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} cooldownMs - Cooldown duration in milliseconds.
   * @returns {boolean}
   */
  isOfflinePollRefreshDue(now, cooldownMs) {
    return this.lastPollRefreshAt === null ? true : now - this.lastPollRefreshAt >= cooldownMs;
  }

  /**
   * Returns true when the eufy-security-ws cloud driver is known to be disconnected (e.g., WAN outage).
   *
   * @returns {boolean}
   */
  isCloudDriverOffline() {
    return this.cloudDriverOffline;
  }

  /**
   * Registers cross-module handshake, recovery, and property-sync callbacks.
   *
   * @param {EufySubsystemHandlers} [handlers={}] - Subsystem callbacks.
   * @param {boolean} [asDefaults=false] - Whether to record these callbacks as baseline defaults for reset().
   */
  registerSubsystems(handlers = {}, asDefaults = false) {
    if (typeof handlers.onEnsureInitialConnected === 'function') {
      this.onEnsureInitialConnectedFn = handlers.onEnsureInitialConnected;
      if (asDefaults) this.defaultEnsureInitialConnectedFn = handlers.onEnsureInitialConnected;
    }
    if (typeof handlers.onFetchAllTelemetry === 'function') {
      this.onFetchAllTelemetryFn = handlers.onFetchAllTelemetry;
      if (asDefaults) this.defaultFetchAllTelemetryFn = handlers.onFetchAllTelemetry;
    }
    if (typeof handlers.onApplyDeviceProperties === 'function') {
      this.onApplyDevicePropertiesFn = handlers.onApplyDeviceProperties;
      if (asDefaults) this.defaultApplyDevicePropertiesFn = handlers.onApplyDeviceProperties;
    }
    if (typeof handlers.onRecoverDriverAndStations === 'function') {
      this.onRecoverDriverAndStationsFn = handlers.onRecoverDriverAndStations;
      if (asDefaults) this.defaultRecoverDriverAndStationsFn = handlers.onRecoverDriverAndStations;
    }
  }

  /**
   * Configures runtime camera references and lifecycle callbacks on this session.
   *
   * @param {EufyClientHooks} [hooks={}] - Client wiring options.
   */
  configureHooks(hooks = {}) {
    if (Array.isArray(hooks.cams)) {
      this.cams = hooks.cams;
      this.stationRegistry.bindCameras(this.cams);
    }
    if (hooks.bySerial instanceof Map) this.bySerial = hooks.bySerial;
    if (typeof hooks.wsReadyAt === 'number') this.wsReadyAt = hooks.wsReadyAt;
    if (typeof hooks.isShuttingDown === 'function') this.isShuttingDownFn = hooks.isShuttingDown;
    if (typeof hooks.onEvent === 'function') this.onEventCallback = hooks.onEvent;
    if (typeof hooks.onWsClosedStop === 'function') this.onWsClosedStopCallback = hooks.onWsClosedStop;
    if (typeof hooks.onDeviceOfflineStop === 'function') {
      this.onDeviceOfflineStopCallback = hooks.onDeviceOfflineStop;
    }
    if (typeof hooks.onDeviceOnlineResume === 'function') {
      this.onDeviceOnlineResumeCallback = hooks.onDeviceOnlineResume;
    }
    if (typeof hooks.onInitialTelemetryLoaded === 'function') {
      this.onInitialTelemetryCallback = hooks.onInitialTelemetryLoaded;
      this.initialTelemetryLoaded = false;
    }
    if (typeof hooks.WebSocket === 'function') {
      this.webSocketCtor = hooks.WebSocket;
      this.clearReconnectTimer();
      this.clearKeepaliveTimers();
      resetServiceVersionChecks();
      this.wsReconnectAttempts = 0;
      this.wsHealth.reset();
      this.wsErrorLogGate.reset();
    }
  }

  /**
   * Clears per-device property serialization chains, in-flight sync tokens, and poll-refresh cooldown state.
   */
  resetPropertySyncState() {
    this.propertySyncChains.clear();
    this.qualitySyncInFlight.clear();
    this.recordingSyncInFlight.clear();
    this.rtspSyncInFlight.clear();
    this.lastPollRefreshAt = null;
    this.pendingForcedFetch = false;
    this.cloudDriverOffline = false;
  }

  /**
   * Resets transport, timers, pending RPCs, client hooks, and property-sync state in a single call,
   * restoring baseline subsystem callbacks.
   */
  reset() {
    this.stop();
    this.stopTelemetryPoller();
    this.resetPropertySyncState();
    this.telemetryFetchInFlight = null;
    this.activeFetchForced = false;
    this.wsReadyAt = 0;
    this.initialTelemetryLoaded = false;
    this.rpcSequence = 0;
    this.wsHealth.reset();
    this.wsErrorLogGate.reset();
    this.webSocketCtor = null;
    this.cams = [];
    this.bySerial = new Map();
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    this.onEventCallback = null;
    this.onWsClosedStopCallback = null;
    this.onDeviceOfflineStopCallback = null;
    this.onDeviceOnlineResumeCallback = null;
    this.onInitialTelemetryCallback = null;
    this.onEnsureInitialConnectedFn = this.defaultEnsureInitialConnectedFn;
    this.onFetchAllTelemetryFn = this.defaultFetchAllTelemetryFn;
    this.onApplyDevicePropertiesFn = this.defaultApplyDevicePropertiesFn;
    this.onRecoverDriverAndStationsFn = this.defaultRecoverDriverAndStationsFn;
    this.stationRegistry.resetRecovery();
    resetServiceVersionChecks();
  }

  /**
   * Lazily loads the 'ws' WebSocket constructor (or returns an injected constructor).
   *
   * @returns {WsSocketConstructor}
   */
  getWebSocketConstructor() {
    if (!this.webSocketCtor) {
      this.webSocketCtor = /** @type {WsSocketConstructor} */ (/** @type {unknown} */ (require('ws')));
    }
    return this.webSocketCtor;
  }

  clearHandshakeTimer() {
    this.wsHandshakeTimer.clear();
  }

  clearPongTimeoutTimer() {
    this.wsPongTimeoutTimer.clear();
  }

  clearKeepaliveTimers() {
    this.clearHandshakeTimer();
    this.clearPongTimeoutTimer();
    this.wsPingTimer.clear();
    this.awaitingPong = false;
    this.pingInFlight = false;
    this.pingSentMonoMs = 0;
  }

  clearReconnectTimer() {
    this.wsReconnectTimer.clear();
    this.initialTelemetryRetryTimer.clear();
  }

  /**
   * Records inbound frame activity (pong or JSON message) on socket so keepalive checks stay satisfied.
   *
   * @param {WsSocketLike} socket - Active socket instance.
   */
  noteSocketInbound(socket) {
    if (socket === this.ws) {
      this.awaitingPong = false;
      this.clearPongTimeoutTimer();
    }
  }

  /**
   * Records `ping -> pong` round-trip latency when `TRACE_ENABLED` is true and satisfies keepalive tracking.
   *
   * @param {WsSocketLike} socket - Active socket instance.
   */
  handleSocketPong(socket) {
    if (TRACE_ENABLED && socket === this.ws && this.pingInFlight) {
      const endMonoMs = performance.now();
      const rttUs = Math.max(0, Math.round((endMonoMs - this.pingSentMonoMs) * US_PER_MS));
      this.pingInFlight = false;
      this._emitWsRpcTrace({
        camId: DEFAULT_TRACE_CAM_ID,
        corrId: 0,
        cmdCode: WS_RPC_COMMANDS.PING,
        rttUs,
        ok: true,
        timedOut: false,
        inFlightCount: this.pendingRpcMap.size,
        monoMs: endMonoMs,
      });
    }
    this.noteSocketInbound(socket);
  }

  /**
   * Starts a 10s watchdog requiring the initial 'version' frame after connect() opens a socket.
   *
   * @param {WsSocketLike} socket - Newly created WebSocket instance.
   */
  startHandshakeTimer(socket) {
    this.wsHandshakeTimer.after(WS_HANDSHAKE_TIMEOUT_MS, () => {
      if (socket === this.ws && !this.wsReady) {
        log.warn('bridge', 'eufy-security-ws version handshake timed out after 10 s, reconnecting');
        terminateWsSocket(socket);
      }
    });
  }

  /**
   * Starts periodic 30s WebSocket ping probes with a 10s pong/message timeout to detect half-open sockets.
   *
   * @param {WsSocketLike} socket - Open WebSocket instance.
   */
  startKeepaliveLoop(socket) {
    if (typeof socket.ping !== 'function') {
      return;
    }
    this.awaitingPong = false;
    this.wsPingTimer.every(WS_PING_INTERVAL_MS, () => {
      if (socket !== this.ws || socket.readyState !== WS_OPEN || typeof socket.ping !== 'function') {
        return;
      }
      this.awaitingPong = true;
      this.wsPongTimeoutTimer.after(WS_PONG_TIMEOUT_MS, () => {
        if (socket === this.ws && this.awaitingPong) {
          if (TRACE_ENABLED && this.pingInFlight) {
            const endMonoMs = performance.now();
            const rttUs = Math.max(0, Math.round((endMonoMs - this.pingSentMonoMs) * US_PER_MS));
            this.pingInFlight = false;
            this._emitWsRpcTrace({
              camId: DEFAULT_TRACE_CAM_ID,
              corrId: 0,
              cmdCode: WS_RPC_COMMANDS.PING,
              rttUs,
              ok: false,
              timedOut: true,
              inFlightCount: this.pendingRpcMap.size,
              monoMs: endMonoMs,
            });
          }
          log.warn('bridge', 'eufy-security-ws keepalive ping timed out after 10 s, reconnecting');
          terminateWsSocket(socket);
        }
      });
      try {
        if (TRACE_ENABLED) {
          this.pingInFlight = true;
          this.pingSentMonoMs = performance.now();
        }
        socket.ping();
      } catch (err) {
        this.pingInFlight = false;
        this.pingSentMonoMs = 0;
        terminateWsSocket(socket);
      }
    });
  }

  /**
   * Schedules a jittered exponential reconnect timer when not shutting down and returns the rounded delay in seconds.
   *
   * @returns {number}
   */
  scheduleReconnect() {
    this.clearReconnectTimer();
    const delayMs = computeWsReconnectDelayMs(this.wsReconnectAttempts);
    this.wsReconnectAttempts += 1;
    const delaySecs = Math.round(delayMs / MS_PER_SECOND);
    if (this.isShuttingDownFn()) {
      return delaySecs;
    }
    this.wsReconnectTimer.after(delayMs, () => {
      this.connect();
    });
    return delaySecs;
  }

  /** @returns {Camera[]} */
  getCams() {
    return this.cams;
  }

  /**
   * @param {string} serial - Camera hardware serial number.
   * @returns {Camera|undefined}
   */
  findCameraBySerial(serial) {
    return this.bySerial.get(serial);
  }

  /** @returns {((cam: Camera) => void)|null} */
  getOfflineStopCallback() {
    return this.onDeviceOfflineStopCallback;
  }

  /** @returns {((cam: Camera) => void)|null} */
  getOnlineResumeCallback() {
    return this.onDeviceOnlineResumeCallback;
  }

  /**
   * Returns the active WebSocket instance when it is currently in WS_OPEN state, or null otherwise.
   *
   * @returns {WsSocketLike|null}
   */
  getOpenSocket() {
    return this.ws && this.ws.readyState === WS_OPEN ? this.ws : null;
  }

  /**
   * Marks initial camera telemetry as loaded and fires the one-time startup callback when set.
   */
  markInitialTelemetryLoaded() {
    if (!this.initialTelemetryLoaded) {
      this.initialTelemetryLoaded = true;
      if (this.onInitialTelemetryCallback) {
        this.onInitialTelemetryCallback();
      }
    }
  }

  /**
   * @param {string} reason - Recovery diagnostic reason.
   * @returns {Promise<void>}
   */
  invokeRecoverDriverAndStations(reason) {
    return this.onRecoverDriverAndStationsFn(reason);
  }

  /**
   * Enqueues a serialized `device.set_property` task onto this session's per-camera-serial promise chain.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {() => Promise<PropertyWriteOutcome>} taskFn - Property write step.
   * @returns {Promise<PropertyWriteOutcome>}
   */
  enqueuePropertyWrite(serial, taskFn) {
    const prev = this.propertySyncChains.get(serial) || Promise.resolve(FAILED_PROPERTY_WRITE);
    const next = prev
      .catch(() => {
        // Keep the per-camera property serialization chain alive after any prior failure.
        return FAILED_PROPERTY_WRITE;
      })
      .then(taskFn);
    this.propertySyncChains.set(serial, next);
    return next;
  }

  /**
   * Returns the per-camera-serial in-flight sync token map for the given sync category.
   *
   * @param {string} kind - Sync category from PROPERTY_SYNC_KINDS.
   * @returns {Map<string, object>}
   */
  getPropertySyncMap(kind) {
    switch (kind) {
      case PROPERTY_SYNC_KINDS.QUALITY:
        return this.qualitySyncInFlight;
      case PROPERTY_SYNC_KINDS.RECORDING:
        return this.recordingSyncInFlight;
      default:
        return this.rtspSyncInFlight;
    }
  }

  /**
   * Updates whether the eufy-security-ws cloud driver is currently offline.
   *
   * @param {boolean} offline - True when the cloud driver is disconnected.
   */
  setCloudDriverOffline(offline) {
    this.cloudDriverOffline = Boolean(offline);
  }

  /**
   * Records the timestamp of a HomeBase `driver.poll_refresh` pass.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  markPollRefreshed(now) {
    this.lastPollRefreshAt = now;
  }

  /**
   * Clears the unforced offline HomeBase `driver.poll_refresh` cooldown so the next poll can refresh immediately.
   */
  clearPollRefreshCooldown() {
    this.lastPollRefreshAt = null;
  }

  /**
   * Coalesces concurrent telemetry refresh requests onto a single active pass, scheduling one
   * forced follow-up pass when `forceRefresh` arrives while an unforced pass is in flight.
   *
   * @param {boolean} forceRefresh - Whether to force `driver.poll_refresh`.
   * @param {(runForced: boolean) => Promise<void>} passRunner - Single-pass execution callback.
   * @returns {Promise<void>}
   */
  runCoalescedTelemetryFetch(forceRefresh, passRunner) {
    const wantForce = Boolean(forceRefresh);
    if (this.telemetryFetchInFlight) {
      if (wantForce && !this.activeFetchForced) {
        this.pendingForcedFetch = true;
      }
      return this.telemetryFetchInFlight;
    }
    this.telemetryFetchInFlight = (async () => {
      try {
        let runForced = wantForce;
        for (;;) {
          this.activeFetchForced = runForced;
          this.pendingForcedFetch = false;
          await passRunner(runForced);
          if (!this.pendingForcedFetch || !this.wsReady || this.isShuttingDown()) {
            break;
          }
          runForced = true;
        }
      } finally {
        this.telemetryFetchInFlight = null;
        this.activeFetchForced = false;
        this.pendingForcedFetch = false;
      }
    })();
    return this.telemetryFetchInFlight;
  }

  /**
   * Stops the periodic background telemetry refresh timer.
   */
  stopTelemetryPoller() {
    this.telemetryPollTimer.clear();
  }

  /**
   * Starts the periodic background telemetry refresh timer when `intervalMs > 0`.
   *
   * @param {number} intervalMs - Poll interval in milliseconds.
   * @param {() => void} onTick - Callback invoked on each ready, non-shutdown tick.
   */
  startTelemetryPoller(intervalMs, onTick) {
    this.stopTelemetryPoller();
    if (intervalMs > 0) {
      this.telemetryPollTimer.every(intervalMs, () => {
        if (this.wsReady && !this.isShuttingDown()) {
          onTick();
        }
      });
    }
  }

  /**
   * Sends a command object to eufy-security-ws over WebSocket and resolves with the response message.
   *
   * @param {Record<string, unknown>} commandPayload - Command fields to send alongside the generated messageId.
   * @returns {Promise<RpcResponse>} Response object from eufy-security-ws.
   */
  call(commandPayload) {
    return new Promise((resolve) => {
      const activeSocket = this.ws;
      if (!activeSocket || activeSocket.readyState !== WS_OPEN) {
        if (TRACE_ENABLED) {
          this._emitWsRpcTrace({
            camId: this._resolveSerialTraceCamId(commandPayload ? commandPayload.serialNumber : undefined),
            corrId: 0,
            cmdCode: classifyWsRpcCommandCode(commandPayload),
            rttUs: 0,
            ok: false,
            timedOut: false,
            inFlightCount: this.pendingRpcMap.size,
            monoMs: performance.now(),
          });
        }
        resolve({success: false, errorCode: 'ws_closed'});
        return;
      }
      this.rpcSequence += 1;
      const rpcSeq = this.rpcSequence;
      const requestId = 'b' + rpcSeq;
      const startMonoMs = TRACE_ENABLED ? performance.now() : 0;
      const cmdCode = TRACE_ENABLED ? classifyWsRpcCommandCode(commandPayload) : 0;
      const camId = TRACE_ENABLED
        ? this._resolveSerialTraceCamId(commandPayload ? commandPayload.serialNumber : undefined)
        : DEFAULT_TRACE_CAM_ID;
      /**
       * @param {RpcResponse} responsePayload - Settled RPC response.
       * @param {boolean} timedOut - Whether settled by the 20s RPC watchdog.
       */
      const finishRpc = (responsePayload, timedOut) => {
        if (TRACE_ENABLED) {
          const endMonoMs = performance.now();
          const rttUs = Math.max(0, Math.round((endMonoMs - startMonoMs) * US_PER_MS));
          this._emitWsRpcTrace({
            camId,
            corrId: rpcSeq,
            cmdCode,
            rttUs,
            ok: Boolean(responsePayload && responsePayload.success === true),
            timedOut,
            inFlightCount: this.pendingRpcMap.size + 1,
            monoMs: endMonoMs,
          });
        }
        resolve(responsePayload);
      };
      const timeoutTimer = new ManagedTimer();
      timeoutTimer.after(WS_RPC_TIMEOUT_MS, () => {
        if (this.pendingRpcMap.delete(requestId)) {
          finishRpc({success: false, errorCode: 'no_reply'}, true);
        }
      });
      this.pendingRpcMap.set(requestId, (responsePayload) => {
        timeoutTimer.clear();
        finishRpc(responsePayload, false);
      });
      try {
        const serializedCommand = JSON.stringify({messageId: requestId, ...commandPayload});
        activeSocket.send(serializedCommand, (sendErr) => {
          if (sendErr && this.pendingRpcMap.delete(requestId)) {
            timeoutTimer.clear();
            finishRpc({success: false, errorCode: formatErrorMessage(sendErr)}, false);
          }
        });
      } catch (err) {
        if (this.pendingRpcMap.delete(requestId)) {
          timeoutTimer.clear();
          finishRpc({success: false, errorCode: formatErrorMessage(err)}, false);
        }
      }
    });
  }

  /**
   * Ensures non-offline cameras have an active FFmpeg RTSP encoder (and updates wsConnected health
   * and status cards when specified).
   *
   * @param {{wsConnected?: boolean, rtspDirectOnly?: boolean}} [opts={}] - Startup options.
   */
  ensureCameraEncodersStarted(opts = {}) {
    const {wsConnected, rtspDirectOnly = false} = opts;
    for (const cam of this.cams) {
      if (rtspDirectOnly && !cam.isRtspDirect()) {
        continue;
      }
      const telemetry = cam.getTelemetry();
      const healthChanged = typeof wsConnected === 'boolean' && telemetry.updateServiceHealth({wsConnected});
      if (healthChanged) {
        renderCameraCards(cam);
      }
      const frames = cam.getFrames();
      if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess() && this.onDeviceOnlineResumeCallback) {
        this.onDeviceOnlineResumeCallback(cam);
      } else if (healthChanged) {
        pushFrameToEncoder(cam);
      }
    }
  }

  /**
   * Marks the WebSocket handshake not ready, updates camera wsConnected health, logs the RPC error,
   * and schedules a reconnect attempt.
   *
   * @param {string} commandName - Handshake RPC command name ('set_api_schema' or 'start_listening').
   * @param {Record<string, unknown>|null|undefined} rpcRes - Failed RPC response object.
   */
  failHandshakeAndScheduleReconnect(commandName, rpcRes) {
    this.wsReady = false;
    this.wsReadyAt = Date.now();
    this.wsHealth.markDownSilent(this.cams, {suppressOutageWarn: false});
    const retrySecs = this.scheduleReconnect();
    log.error(
      'bridge',
      commandName + ' failed (' + formatRpcError(rpcRes) + '), retrying connection in ' + retrySecs + ' s'
    );
    this.ensureCameraEncodersStarted({wsConnected: false});
  }

  /**
   * Handles the initial 'version' message from eufy-security-ws by negotiating schema version
   * and starting event listening.
   *
   * @param {Record<string, unknown>} m - Parsed 'version' message from eufy-security-ws.
   */
  async handleVersionMessage(m) {
    this.clearHandshakeTimer();
    validateEufyWsVersion(m);
    const rawMaxSchema = Number(m.maxSchemaVersion);
    const targetSchema = Number.isFinite(rawMaxSchema)
      ? Math.min(rawMaxSchema, MAX_SUPPORTED_API_SCHEMA)
      : MAX_SUPPORTED_API_SCHEMA;
    const schemaRes = await this.call({command: 'set_api_schema', schemaVersion: targetSchema});
    if (!schemaRes.success) {
      this.failHandshakeAndScheduleReconnect('set_api_schema', schemaRes);
      return;
    }
    const st = await this.call({command: 'start_listening'});
    if (!st.success) {
      this.failHandshakeAndScheduleReconnect('start_listening', st);
      return;
    }
    this.wsReady = true;
    this.wsReadyAt = Date.now();
    this.wsReconnectAttempts = 0;
    this.wsErrorLogGate.reset();
    this.wsHealth.markHealthy(this.cams, targetSchema);
    const rawResult = isPlainWsObject(st.result) ? st.result : null;
    const stateSnapshot = rawResult && isPlainWsObject(rawResult.state) ? rawResult.state : {};
    await this.onEnsureInitialConnectedFn(stateSnapshot);
    await this.onFetchAllTelemetryFn();
    const devices = Array.isArray(stateSnapshot.devices) ? stateSnapshot.devices : [];
    for (const dev of devices) {
      if (isPlainWsObject(dev) && typeof dev.serialNumber === 'string' && dev.serialNumber) {
        const cam = this.findCameraBySerial(dev.serialNumber);
        if (
          cam &&
          cam.usesEufyWs() &&
          !cam.getTelemetry().hasBatteryReading() &&
          !cam.getTelemetry().isDeviceOffline()
        ) {
          this.onApplyDevicePropertiesFn(cam, dev, true);
        }
      }
    }
    this.initialTelemetryRetryTimer.after(INITIAL_TELEMETRY_RETRY_MS, () => {
      if (this.wsReady && this.cams.some(needsInitialTelemetryRetry)) {
        void Promise.resolve(this.onFetchAllTelemetryFn()).catch((err) => {
          log.debug('bridge', 'initial telemetry retry failed: ' + formatErrorMessage(err));
        });
      }
    });
  }

  /**
   * Synchronously narrows and dispatches an inbound WebSocket frame, returning a Promise only for
   * the initial 'version' handshake so high-rate event and result frames never allocate a Promise.
   *
   * @param {WsSocketLike} socket - Active socket instance.
   * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
   * @returns {Promise<void>|undefined}
   */
  handleSocketMessage(socket, rawFrame) {
    this.noteSocketInbound(socket);
    const decoded = TRACE_ENABLED ? this._decodeAndTraceSocketMessage(rawFrame) : decodeWsJsonObject(rawFrame);
    if (typeof decoded === 'string') {
      log.warn('bridge', 'ignoring malformed eufy-security-ws message (' + decoded + ')');
      return undefined;
    }
    switch (decoded.type) {
      case INBOUND_WS_MESSAGE_KINDS.EVENT:
        if (this.onEventCallback) {
          const eventPayload = /** @type {EufyWsEventPayload} */ (
            isPlainWsObject(decoded.event) ? decoded.event : EMPTY_WS_EVENT_PAYLOAD
          );
          try {
            this.onEventCallback(eventPayload);
          } catch (err) {
            log.error('bridge', 'unhandled error in onEvent: ' + formatErrorMessage(err, true));
          }
        }
        return undefined;
      case INBOUND_WS_MESSAGE_KINDS.RESULT:
        if (typeof decoded.messageId === 'string' && decoded.messageId) {
          const resolvePending = this.pendingRpcMap.get(decoded.messageId);
          if (resolvePending) {
            this.pendingRpcMap.delete(decoded.messageId);
            resolvePending(/** @type {RpcResponse} */ (decoded));
          }
        }
        return undefined;
      case INBOUND_WS_MESSAGE_KINDS.VERSION: {
        const narrowed = narrowDecodedWsMessage(decoded);
        return narrowed.kind === INBOUND_WS_MESSAGE_KINDS.VERSION
          ? this.handleVersionMessage(narrowed.message).catch((err) => {
              log.error('bridge', 'unhandled error in version handshake: ' + formatErrorMessage(err, true));
            })
          : undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * Rejects all in-flight RPC requests with ws_closed when the WebSocket disconnects or resets.
   */
  failPendingRpcRequests() {
    for (const [requestId, resolveRpc] of this.pendingRpcMap) {
      this.pendingRpcMap.delete(requestId);
      resolveRpc({success: false, errorCode: 'ws_closed'});
    }
  }

  /**
   * Establishes and maintains the WebSocket connection to eufy-security-ws.
   */
  connect() {
    this.clearReconnectTimer();
    this.clearKeepaliveTimers();
    if (this.isShuttingDownFn()) {
      return;
    }
    this.ensureCameraEncodersStarted({rtspDirectOnly: true});
    if (!cfg.eufy_security_ws_url || (this.cams.length > 0 && !this.cams.some((c) => c.usesEufyWs()))) {
      log.info('bridge', 'skipping eufy-security-ws connection (all cameras specify direct rtsp_url)');
      this.markInitialTelemetryLoaded();
      return;
    }
    const prevWs = this.ws;
    this.ws = null;
    if (prevWs && typeof prevWs.close === 'function') {
      try {
        prevWs.close();
      } catch (err) {
        // Ignore errors closing a superseded socket.
      }
    }
    this.stationRegistry.resetRecovery();
    this.resetPropertySyncState();
    this.initialTelemetryLoaded = false;
    this.failPendingRpcRequests();
    const WebSocket = this.getWebSocketConstructor();
    let socket;
    try {
      socket = new WebSocket(cfg.eufy_security_ws_url, {handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS});
    } catch (err) {
      this.wsReady = Boolean(false);
      this.wsHealth.markDownSilent([], {suppressOutageWarn: false});
      const retrySecs = this.scheduleReconnect();
      const errMsg = formatErrorMessage(err);
      const logConnectErr = this.wsErrorLogGate.acquire('ws_error') ? log.error : log.debug;
      logConnectErr('bridge', 'eufy-security-ws connect failed (' + errMsg + '), retrying in ' + retrySecs + ' s');
      this.ensureCameraEncodersStarted({wsConnected: false});
      return;
    }
    this.ws = socket;
    this.startHandshakeTimer(socket);

    socket.on('open', () => {
      if (socket !== this.ws) {
        return;
      }
      log.debug('bridge', 'eufy-security-ws connected (' + cfg.eufy_security_ws_url + ')');
      this.startKeepaliveLoop(socket);
    });

    socket.on('pong', () => this.handleSocketPong(socket));

    socket.on('close', () => {
      if (socket !== this.ws) {
        return;
      }
      this.clearKeepaliveTimers();
      this.wsReady = Boolean(false);
      this.initialTelemetryLoaded = false;
      this.stationRegistry.resetRecovery();
      this.resetPropertySyncState();
      this.failPendingRpcRequests();
      const retrySecs = this.scheduleReconnect();
      this.wsHealth.markDown([], retrySecs);
      for (const c of this.cams) {
        const telemetry = c.getTelemetry();
        const healthChanged = telemetry.updateServiceHealth({wsConnected: false});
        const frames = c.getFrames();
        if (c.handleStationDisconnected('ws_closed') && this.onWsClosedStopCallback) {
          this.onWsClosedStopCallback(c);
        } else if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess() && this.onDeviceOnlineResumeCallback) {
          if (healthChanged) {
            renderCameraCards(c);
          }
          this.onDeviceOnlineResumeCallback(c);
        } else if (healthChanged) {
          renderCameraCards(c);
          pushFrameToEncoder(c);
        }
      }
    });

    socket.on('error', (err) => {
      if (socket === this.ws) {
        const logWsErr = this.wsErrorLogGate.acquire('ws_error') ? log.error : log.debug;
        logWsErr('bridge', 'eufy-security-ws error: ' + formatErrorMessage(err));
      }
    });

    socket.on('message', (rawFrame) => this.handleSocketMessage(socket, rawFrame));
  }

  /**
   * Stops the active Eufy WebSocket connection, clears reconnect/retry timers, and fails pending RPCs.
   */
  stop() {
    this.clearReconnectTimer();
    this.clearKeepaliveTimers();
    this.wsReconnectAttempts = 0;
    this.wsReady = false;
    const activeWs = this.ws;
    this.ws = null;
    this.failPendingRpcRequests();
    if (activeWs && typeof activeWs.close === 'function') {
      try {
        activeWs.close();
      } catch (err) {
        // Ignore errors closing socket during shutdown.
      }
    }
  }

  /**
   * Resolves the flight-recorder camera ID (`0..254`, or `255` default) for a serial number on this session.
   *
   * @param {unknown} rawSerial - Candidate camera serial string.
   * @returns {number}
   */
  _resolveSerialTraceCamId(rawSerial) {
    if (typeof rawSerial !== 'string' || !rawSerial) {
      return DEFAULT_TRACE_CAM_ID;
    }
    const cam = this.bySerial.get(rawSerial);
    return cam ? cam.getFrames().getTraceCamId() : DEFAULT_TRACE_CAM_ID;
  }

  /**
   * Emits a `TRACE_EVENTS.WS_RPC` binary record for an outbound JSON-RPC call or WebSocket keepalive ping.
   *
   * @param {{
   *   camId: number,
   *   corrId: number,
   *   cmdCode: number,
   *   rttUs: number,
   *   ok: boolean,
   *   timedOut: boolean,
   *   inFlightCount: number,
   *   monoMs: number,
   * }} meta - RPC timing and status metadata.
   */
  _emitWsRpcTrace(meta) {
    if (!wsTraceVec) {
      return;
    }
    if (meta.timedOut) {
      triggerTraceWindow(meta.monoMs);
    }
    wsTraceVec[0] = meta.camId;
    wsTraceVec[1] = (meta.ok ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) | (meta.timedOut ? TRACE_FLAGS.ANOMALY : 0);
    wsTraceVec[2] = meta.corrId | 0;
    wsTraceVec[3] = meta.cmdCode | 0;
    wsTraceVec[4] = meta.rttUs | 0;
    wsTraceVec[5] = meta.ok ? 1 : 0;
    wsTraceVec[6] = meta.inFlightCount | 0;
    traceEmit(TRACE_EVENTS.WS_RPC, wsTraceVec, meta.monoMs);
  }

  /**
   * Decodes an inbound WebSocket frame while recording `TRACE_EVENTS.WS_MSG_IN` (`rawBytes`, `parseUs`, `kindCode`)
   * and opening the adaptive capture window when `parseUs >= 15_000`.
   *
   * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
   * @returns {Record<string, unknown>|string}
   */
  _decodeAndTraceSocketMessage(rawFrame) {
    const rawBytes = measureWsFrameByteLength(rawFrame);
    const startMonoMs = performance.now();
    const decoded = decodeWsJsonObject(rawFrame);
    const endMonoMs = performance.now();
    const parseUs = Math.max(0, Math.round((endMonoMs - startMonoMs) * US_PER_MS));
    const isSlowParse = parseUs >= WS_SLOW_PARSE_THRESHOLD_US;
    if (isSlowParse) {
      triggerTraceWindow(endMonoMs);
    }
    if (wsTraceVec) {
      let camId = DEFAULT_TRACE_CAM_ID;
      let corrId = 0;
      if (
        typeof decoded !== 'string' &&
        decoded.type === INBOUND_WS_MESSAGE_KINDS.EVENT &&
        isPlainWsObject(decoded.event)
      ) {
        const ev = decoded.event;
        const serial =
          typeof ev.serialNumber === 'string' && ev.serialNumber
            ? ev.serialNumber
            : isPlainWsObject(ev.device) && typeof ev.device.serialNumber === 'string'
              ? ev.device.serialNumber
              : '';
        const cam = serial ? this.bySerial.get(serial) : undefined;
        if (cam) {
          camId = cam.getFrames().getTraceCamId();
          corrId = cam.isSessionActive() ? cam.getSession().getId() : 0;
        }
      }
      wsTraceVec[0] = camId;
      wsTraceVec[1] =
        (typeof decoded !== 'string' ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) | (isSlowParse ? TRACE_FLAGS.ANOMALY : 0);
      wsTraceVec[2] = corrId | 0;
      wsTraceVec[3] = rawBytes | 0;
      wsTraceVec[4] = parseUs | 0;
      wsTraceVec[5] = classifyWsInboundKindCode(decoded);
      wsTraceVec[6] = 0;
      traceEmit(TRACE_EVENTS.WS_MSG_IN, wsTraceVec, endMonoMs);
    }
    return decoded;
  }
}

const eufySession = new EufyWsSession();
const resetEufyWsSession = () => eufySession.reset();
/** @param {EufySubsystemHandlers} [handlers] */
const registerEufySubsystems = (handlers) => eufySession.registerSubsystems(handlers);
/** @param {EufyClientHooks} [hooks] */
const configureEufyClientHooks = (hooks) => eufySession.configureHooks(hooks);
const isWsReady = () => eufySession.isReady();
const isInitialTelemetryLoaded = () => eufySession.isInitialTelemetryLoaded();
/**
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} settleMs - Post-connect settle window in milliseconds.
 * @returns {boolean}
 */
const isWsSettledForEvents = (now, settleMs) => eufySession.isSettledForEvents(now, settleMs);
/**
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} readyDelayMs - Required post-connect delay in milliseconds.
 * @returns {boolean}
 */
const canRunStartupProbeNow = (now, readyDelayMs) => eufySession.canRunStartupProbeNow(now, readyDelayMs);
const getCams = () => eufySession.getCams();
const isShuttingDown = () => eufySession.isShuttingDown();
const getOfflineStopCallback = () => eufySession.getOfflineStopCallback();
const getOnlineResumeCallback = () => eufySession.getOnlineResumeCallback();
const getOpenWsSocket = () => eufySession.getOpenSocket();
const markInitialTelemetryLoaded = () => eufySession.markInitialTelemetryLoaded();
/** @param {string} reason - Recovery diagnostic reason. @returns {Promise<void>} */
const invokeRecoverDriverAndStations = (reason) => eufySession.invokeRecoverDriverAndStations(reason);
/** @param {Record<string, unknown>} commandPayload - RPC command payload. @returns {Promise<RpcResponse>} */
const call = (commandPayload) => eufySession.call(commandPayload);
/** @param {{wsConnected?: boolean, rtspDirectOnly?: boolean}} [opts] */
const ensureCameraEncodersStarted = (opts) => eufySession.ensureCameraEncodersStarted(opts);
const connectWs = () => eufySession.connect();
const stopWsClient = () => eufySession.stop();

module.exports = {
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
  isInitialTelemetryLoaded,
  isWsSettledForEvents,
  canRunStartupProbeNow,
  getCams,
  isShuttingDown,
  getOfflineStopCallback,
  getOnlineResumeCallback,
  getOpenWsSocket,
  markInitialTelemetryLoaded,
  invokeRecoverDriverAndStations,
  parseInboundWsMessage,
  formatRpcError,
  computeWsReconnectDelayMs,
  unpackWsMsgInRecord,
  unpackWsRpcRecord,
  call,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
};
