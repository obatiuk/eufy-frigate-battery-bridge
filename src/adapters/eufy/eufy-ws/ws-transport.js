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

const {cfg} = require('../../../infra/config');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {stations} = require('../../../domain/station');
const {ManagedTimer} = require('../../../infra/timers');
const {validateEufyWsVersion, resetServiceVersionChecks} = require('../../../infra/service-versions');
const {TRACE_ENABLED} = require('../../../infra/trace');
const {
  DEFAULT_TRACE_CAM_ID,
  WS_MSG_TRACE_KINDS,
  WS_RPC_COMMANDS,
  classifyWsRpcCommandCode,
  unpackWsMsgInRecord,
  unpackWsRpcRecord,
  emitWsRpcTrace,
  decodeAndTraceWsMessage,
} = require('../../../infra/trace/codecs');
const {UpstreamHealthTracker, EpisodeLogGate} = require('../../../infra/upstream-health');
const {
  INBOUND_WS_MESSAGE_KINDS,
  EMPTY_WS_EVENT_PAYLOAD,
  computeWsReconnectDelayMs,
  isPlainWsObject,
  decodeWsJsonObject,
  narrowDecodedWsMessage,
  parseInboundWsMessage,
  formatRpcError,
} = require('./ws-protocol');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../../../domain/station").StationRegistry} StationRegistry */
/** @typedef {import("./ws-protocol").RpcResponse} RpcResponse */
/** @typedef {import("./ws-protocol").EufyWsEventPayload} EufyWsEventPayload */
/** @typedef {import("./ws-protocol").InboundWsMessage} InboundWsMessage */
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
 *   onEnsureInitialConnected?: (stateObj: Record<string, unknown>) => Promise<void>,
 *   onFetchAllTelemetry?: (forceRefresh?: boolean) => Promise<void>,
 *   onApplyDeviceProperties?: (cam: Camera, props: Record<string, unknown>, allowCardRebuild?: boolean) => void,
 *   onRecoverDriverAndStations?: (reason: string) => Promise<void>,
 * }} EufySubsystemHandlers
 */
/**
 * @typedef {{
 *   onRenderCards?: (cam: Camera) => void,
 *   onPushFrame?: (cam: Camera, now?: number) => void,
 *   onResumeOfflineEncoder?: (cam: Camera, reason: string, now?: number) => boolean,
 *   onStopEncoder?: (cam: Camera) => boolean|void,
 *   onSeedOfflineSnapshot?: (cam: Camera) => 'online'|'stopped'|'seeded'|void,
 *   onStartRtspDecoder?: (cam: Camera) => void,
 *   onStopDecoder?: (cam: Camera) => Promise<void>|void,
 * }} EufyPlatformCallbacks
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
 * } & EufySubsystemHandlers & EufyPlatformCallbacks} EufyClientHooks
 */

const WS_OPEN = 1;
const WS_RPC_TIMEOUT_MS = 20000;
const WS_HANDSHAKE_TIMEOUT_MS = 10000;
const WS_PING_INTERVAL_MS = 30000;
const WS_PONG_TIMEOUT_MS = 10000;
const MS_PER_SECOND = 1000;
const INITIAL_TELEMETRY_RETRY_MS = 10000;
const MAX_SUPPORTED_API_SCHEMA = 21;
const US_PER_MS = 1000;

const PROPERTY_SYNC_KINDS = Object.freeze({
  QUALITY: 'quality',
  RECORDING: 'recording',
  RTSP: 'rtsp',
});

/** @type {PropertyWriteOutcome} */
const FAILED_PROPERTY_WRITE = Object.freeze({ok: false, permanentRejection: false});
const DEFAULT_SHUTTING_DOWN_FN = () => false;
const NOOP_ASYNC_FN = async () => {};
const NOOP_FALSE_FN = () => false;
const NOOP_SYNC_FN = () => {};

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
    this._connectionEpoch = 0;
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

    /** @type {(cam: Camera) => void} */
    this.defaultRenderCardsFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera, now?: number) => void} */
    this.defaultPushFrameFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera, reason: string, now?: number) => boolean} */
    this.defaultResumeOfflineEncoderFn = NOOP_FALSE_FN;
    /** @type {(cam: Camera) => boolean|void} */
    this.defaultStopEncoderFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => 'online'|'stopped'|'seeded'|void} */
    this.defaultSeedOfflineSnapshotFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => void} */
    this.defaultStartRtspDecoderFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => Promise<void>|void} */
    this.defaultStopDecoderFn = NOOP_SYNC_FN;

    /** @type {(cam: Camera) => void} */
    this.onRenderCardsFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera, now?: number) => void} */
    this.onPushFrameFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera, reason: string, now?: number) => boolean} */
    this.onResumeOfflineEncoderFn = NOOP_FALSE_FN;
    /** @type {(cam: Camera) => boolean|void} */
    this.onStopEncoderFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => 'online'|'stopped'|'seeded'|void} */
    this.onSeedOfflineSnapshotFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => void} */
    this.onStartRtspDecoderFn = NOOP_SYNC_FN;
    /** @type {(cam: Camera) => Promise<void>|void} */
    this.onStopDecoderFn = NOOP_SYNC_FN;

    /** @type {Map<string, Promise<PropertyWriteOutcome>>} */
    this.propertySyncChains = new Map();
    /** @type {Map<string, object>} */
    this.qualitySyncInFlight = new Map();
    /** @type {Map<string, object>} */
    this.recordingSyncInFlight = new Map();
    /** @type {Map<string, object>} */
    this.rtspSyncInFlight = new Map();
    /** @type {Map<string, WsSocketLike>} */
    this.rtspToggleInFlightSockets = new Map();
    /** @type {Map<string, Set<() => void>>} */
    this.rtspEnableWaiters = new Map();
    /** @type {WeakSet<Camera>} */
    this.rtspCheckedByObservedTrue = new WeakSet();
    /** @type {Map<string, Promise<void>>} */
    this.rtspToggleInFlight = new Map();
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

  /** @returns {number} */
  get connectionEpoch() {
    return this._connectionEpoch;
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
   * Returns true while an intentional `rtspStream` toggle is in flight for `serial` on the active
   * ready WebSocket connection, auto-clearing stale entries on WS close or socket rotation.
   *
   * @param {string} serial - Camera hardware serial number.
   * @returns {boolean}
   */
  isRtspToggleInFlight(serial) {
    if (!serial) {
      return false;
    }
    const boundSocket = this.rtspToggleInFlightSockets.get(serial);
    if (!boundSocket) {
      return false;
    }
    const currentSocket = this.getOpenSocket();
    if (!this.wsReady || !currentSocket || currentSocket !== boundSocket) {
      this.rtspToggleInFlightSockets.delete(serial);
      return false;
    }
    return true;
  }

  /**
   * Returns true while at least one `waitForRtspStreamEnabled` waiter is active for `serial` on a
   * ready WebSocket connection.
   *
   * @param {string} serial - Camera hardware serial number.
   * @returns {boolean}
   */
  hasRtspEnableWaiters(serial) {
    if (!serial || !this.wsReady) {
      return false;
    }
    const waiters = this.rtspEnableWaiters.get(serial);
    return Boolean(waiters && waiters.size > 0);
  }

  /**
   * Returns true when `rtspPropertyChecked` on `cam` was latched solely from an observed `rtspStream=true` read.
   *
   * @param {Camera} cam - Camera domain instance.
   * @returns {boolean}
   */
  isRtspCheckedByObservedTrue(cam) {
    return this.rtspCheckedByObservedTrue.has(cam);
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
   * Registers overlay and media platform callbacks injected from composition roots or facades.
   *
   * @param {EufyPlatformCallbacks} [callbacks={}] - Media and overlay callbacks.
   * @param {boolean} [asDefaults=false] - Whether to record these callbacks as baseline defaults for reset().
   */
  registerPlatformCallbacks(callbacks = {}, asDefaults = false) {
    if (typeof callbacks.onRenderCards === 'function') {
      this.onRenderCardsFn = callbacks.onRenderCards;
      if (asDefaults) this.defaultRenderCardsFn = callbacks.onRenderCards;
    }
    if (typeof callbacks.onPushFrame === 'function') {
      this.onPushFrameFn = callbacks.onPushFrame;
      if (asDefaults) this.defaultPushFrameFn = callbacks.onPushFrame;
    }
    if (typeof callbacks.onResumeOfflineEncoder === 'function') {
      this.onResumeOfflineEncoderFn = callbacks.onResumeOfflineEncoder;
      if (asDefaults) this.defaultResumeOfflineEncoderFn = callbacks.onResumeOfflineEncoder;
    }
    if (typeof callbacks.onStopEncoder === 'function') {
      this.onStopEncoderFn = callbacks.onStopEncoder;
      if (asDefaults) this.defaultStopEncoderFn = callbacks.onStopEncoder;
    }
    if (typeof callbacks.onSeedOfflineSnapshot === 'function') {
      this.onSeedOfflineSnapshotFn = callbacks.onSeedOfflineSnapshot;
      if (asDefaults) this.defaultSeedOfflineSnapshotFn = callbacks.onSeedOfflineSnapshot;
    }
    if (typeof callbacks.onStartRtspDecoder === 'function') {
      this.onStartRtspDecoderFn = callbacks.onStartRtspDecoder;
      if (asDefaults) this.defaultStartRtspDecoderFn = callbacks.onStartRtspDecoder;
    }
    if (typeof callbacks.onStopDecoder === 'function') {
      this.onStopDecoderFn = callbacks.onStopDecoder;
      if (asDefaults) this.defaultStopDecoderFn = callbacks.onStopDecoder;
    }
  }

  /**
   * Configures runtime camera references and lifecycle callbacks on this session.
   *
   * @param {EufyClientHooks} [hooks={}] - Client wiring options.
   */
  configureHooks(hooks = {}) {
    this.registerPlatformCallbacks(hooks);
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
    this.rtspToggleInFlightSockets.clear();
    this.rtspEnableWaiters.clear();
    this.lastPollRefreshAt = null;
    this.pendingForcedFetch = false;
    this.cloudDriverOffline = false;
  }

  /**
   * Marks or clears an intentional per-camera `rtspStream` toggle/recovery window bound to the
   * current WebSocket instance so stale reads never enqueue duplicate auto-enables.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {boolean} active - Whether an intentional RTSP toggle or confirmation is in flight.
   */
  setRtspToggleInFlight(serial, active) {
    if (!serial) {
      return;
    }
    if (!active) {
      this.rtspToggleInFlightSockets.delete(serial);
      return;
    }
    const openSocket = this.getOpenSocket();
    if (!this.wsReady || !openSocket) {
      this.rtspToggleInFlightSockets.delete(serial);
      return;
    }
    this.rtspToggleInFlightSockets.set(serial, openSocket);
  }

  /**
   * Registers a per-serial `rtspStream=true` confirmation wakeup callback and returns an idempotent cleanup.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {() => void} onConfirm - Callback invoked when `rtspStream=true` is observed.
   * @returns {() => void}
   */
  registerRtspEnableWaiter(serial, onConfirm) {
    let waiters = this.rtspEnableWaiters.get(serial);
    if (!waiters) {
      waiters = new Set();
      this.rtspEnableWaiters.set(serial, waiters);
    }
    waiters.add(onConfirm);
    return () => {
      const active = this.rtspEnableWaiters.get(serial);
      if (!active) {
        return;
      }
      active.delete(onConfirm);
      if (active.size === 0) {
        this.rtspEnableWaiters.delete(serial);
      }
    };
  }

  /**
   * Wakes all active `waitForRtspStreamEnabled` waiters registered for `serial`.
   *
   * @param {string} serial - Camera hardware serial number.
   */
  notifyRtspEnableWaiters(serial) {
    const waiters = this.rtspEnableWaiters.get(serial);
    if (!waiters || waiters.size === 0) {
      return;
    }
    for (const wake of [...waiters]) {
      wake();
    }
  }

  /**
   * Records that `cam`'s `rtspPropertyChecked` flag was set via an observed `rtspStream=true` property.
   *
   * @param {Camera} cam - Camera domain instance.
   */
  markRtspCheckedByObservedTrue(cam) {
    this.rtspCheckedByObservedTrue.add(cam);
  }

  /**
   * Clears the observed-true marker for `cam`.
   *
   * @param {Camera} cam - Camera domain instance.
   */
  clearRtspCheckedByObservedTrue(cam) {
    this.rtspCheckedByObservedTrue.delete(cam);
  }

  /**
   * Returns the active `cycleRtspStreamProperty` promise for `serial`, if any.
   *
   * @param {string} serial - Camera hardware serial number.
   * @returns {Promise<void>|undefined}
   */
  getRtspTogglePromise(serial) {
    return this.rtspToggleInFlight.get(serial);
  }

  /**
   * Stores an active `cycleRtspStreamProperty` promise for `serial`.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {Promise<void>} promise - Active toggle promise.
   */
  setRtspTogglePromise(serial, promise) {
    this.rtspToggleInFlight.set(serial, promise);
  }

  /**
   * Removes `promise` for `serial` only when it is still the registered active toggle.
   *
   * @param {string} serial - Camera hardware serial number.
   * @param {Promise<void>} promise - Settled toggle promise.
   */
  clearRtspTogglePromise(serial, promise) {
    if (this.rtspToggleInFlight.get(serial) === promise) {
      this.rtspToggleInFlight.delete(serial);
    }
  }

  /**
   * Resets transport, timers, pending RPCs, client hooks, and property-sync state in a single call,
   * restoring baseline subsystem callbacks.
   */
  reset() {
    this.stop();
    this.stopTelemetryPoller();
    this.resetPropertySyncState();
    this.rtspCheckedByObservedTrue = new WeakSet();
    this.rtspToggleInFlight.clear();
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
    this.onRenderCardsFn = this.defaultRenderCardsFn;
    this.onPushFrameFn = this.defaultPushFrameFn;
    this.onResumeOfflineEncoderFn = this.defaultResumeOfflineEncoderFn;
    this.onStopEncoderFn = this.defaultStopEncoderFn;
    this.onSeedOfflineSnapshotFn = this.defaultSeedOfflineSnapshotFn;
    this.onStartRtspDecoderFn = this.defaultStartRtspDecoderFn;
    this.onStopDecoderFn = this.defaultStopDecoderFn;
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
      emitWsRpcTrace({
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
            emitWsRpcTrace({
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
   * @param {Camera} cam - Camera domain instance.
   */
  invokeRenderCards(cam) {
    this.onRenderCardsFn(cam);
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @param {number} [now] - Optional epoch timestamp in milliseconds.
   */
  invokePushFrame(cam, now) {
    if (now === undefined) {
      this.onPushFrameFn(cam);
    } else {
      this.onPushFrameFn(cam, now);
    }
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @param {string} reason - Recovery reason for logging.
   * @param {number} [now] - Optional epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  invokeResumeOfflineEncoder(cam, reason, now) {
    return now === undefined
      ? this.onResumeOfflineEncoderFn(cam, reason)
      : this.onResumeOfflineEncoderFn(cam, reason, now);
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   */
  invokeStopEncoder(cam) {
    this.onStopEncoderFn(cam);
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   */
  invokeSeedOfflineSnapshot(cam) {
    this.onSeedOfflineSnapshotFn(cam);
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   */
  invokeStartRtspDecoder(cam) {
    this.onStartRtspDecoderFn(cam);
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   */
  invokeStopDecoder(cam) {
    this.onStopDecoderFn(cam);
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
          emitWsRpcTrace({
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
          emitWsRpcTrace({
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
        this.invokeRenderCards(cam);
      }
      const frames = cam.getFrames();
      if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess() && this.onDeviceOnlineResumeCallback) {
        this.onDeviceOnlineResumeCallback(cam);
      } else if (healthChanged) {
        this.invokePushFrame(cam);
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
   * @param {WsSocketLike|null} [socket=this.ws] - Socket instance that delivered the 'version' frame.
   */
  async handleVersionMessage(m, socket = this.ws) {
    const epoch = this._connectionEpoch;
    const isCurrentSocket = () => socket === this.ws && epoch === this._connectionEpoch;
    this.clearHandshakeTimer();
    validateEufyWsVersion(m);
    const rawMaxSchema = Number(m.maxSchemaVersion);
    const targetSchema = Number.isFinite(rawMaxSchema)
      ? Math.min(rawMaxSchema, MAX_SUPPORTED_API_SCHEMA)
      : MAX_SUPPORTED_API_SCHEMA;
    const schemaRes = await this.call({command: 'set_api_schema', schemaVersion: targetSchema});
    if (!isCurrentSocket()) {
      return;
    }
    if (!schemaRes.success) {
      this.failHandshakeAndScheduleReconnect('set_api_schema', schemaRes);
      return;
    }
    const st = await this.call({command: 'start_listening'});
    if (!isCurrentSocket()) {
      return;
    }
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
    if (!isCurrentSocket()) {
      return;
    }
    await this.onFetchAllTelemetryFn();
    if (!isCurrentSocket()) {
      return;
    }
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
    if (!isCurrentSocket()) {
      return;
    }
    this.initialTelemetryRetryTimer.after(INITIAL_TELEMETRY_RETRY_MS, () => {
      if (isCurrentSocket() && this.wsReady && this.cams.some(needsInitialTelemetryRetry)) {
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
    if (socket !== this.ws) {
      return undefined;
    }
    this.noteSocketInbound(socket);
    const decoded = TRACE_ENABLED
      ? decodeAndTraceWsMessage(rawFrame, {decodeFn: decodeWsJsonObject, bySerial: this.bySerial})
      : decodeWsJsonObject(rawFrame);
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
          ? this.handleVersionMessage(narrowed.message, socket).catch((err) => {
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
    if (!cfg.eufy_security_ws_url || (this.cams.length && !this.cams.some((c) => c.usesEufyWs() || c.usesEufyPtz()))) {
      log.info('bridge', 'skipping eufy-security-ws connection (all cameras specify direct rtsp_url)');
      this.markInitialTelemetryLoaded();
      return;
    }
    const prevWs = this.ws;
    this.ws = null;
    if (prevWs) {
      this._connectionEpoch += 1;
      if (typeof prevWs.close === 'function') {
        try {
          prevWs.close();
        } catch (err) {
          // Ignore errors closing a superseded socket.
        }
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
    this._connectionEpoch += 1;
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
      this._connectionEpoch += 1;
      this.ws = null;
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
            this.invokeRenderCards(c);
          }
          this.onDeviceOnlineResumeCallback(c);
        } else if (healthChanged) {
          this.invokeRenderCards(c);
          this.invokePushFrame(c);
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
    this._connectionEpoch += 1;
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
}

const eufySession = new EufyWsSession();
const resetEufyWsSession = () => eufySession.reset();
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
