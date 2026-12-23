// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Encapsulated stream orchestrator runtime context: configured camera list, serial map,
 * shutdown predicate, arbitrator wiring, per-station transition promises and reconnect timers,
 * privacy-mask inspector, housekeeping loop/error gate, offline encoder resumption, and shared
 * timing/initiator constants.
 */
'use strict';

const {log} = require('../infra/logger');
const {ERROR_RTSP_WAKE_TIMEOUT_INITIATOR, ERROR_WATCHDOG_TIMEOUT_INITIATOR} = require('../domain/camera/states');
const {stations} = require('../domain/station');
const {ManagedTimer} = require('../infra/timers');
const {EpisodeLogGate} = require('../infra/upstream-health');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("../domain/camera/stream-session").SessionAttempt} SessionAttempt */
/** @typedef {import("../domain/station").StationRegistry} StationRegistry */
/**
 * @typedef {(
 *   'closed'|'timeout'|'already_connected'|'not_supported'|'invalid_value'|'driver_offline'|'failed'
 * )} EufyErrorCode
 */
/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   errorCode?: EufyErrorCode,
 *   detail?: string,
 *   permanentRejection?: boolean,
 * }>} EufyActionResult
 */
/**
 * @typedef {{
 *   startLiveStream: (cam: Camera, attempt: SessionAttempt) => Promise<EufyActionResult>,
 *   stopLiveStream: (cam: Camera, reason: string) => Promise<EufyActionResult>,
 *   prepareP2pRetry: (cam: Camera, attempt: SessionAttempt) => Promise<void>,
 * }} StreamControl
 */
/**
 * @typedef {{
 *   startRtspStream: (cam: Camera, attempt: SessionAttempt) => Promise<EufyActionResult>,
 *   stopRtspStream: (cam: Camera, reason: string) => Promise<EufyActionResult>,
 *   setRtspEnabled: (cam: Camera, enabled: boolean) => Promise<EufyActionResult>,
 *   prepareRtspWake: (cam: Camera, attempt: SessionAttempt) => Promise<void>,
 *   ensureRtspUrl: (cam: Camera, attempt: SessionAttempt) => Promise<void>,
 *   refreshMissingRtspUrl: (cam: Camera, attempt: SessionAttempt) => Promise<void>,
 * }} RtspControl
 */
/**
 * @typedef {Readonly<{
 *   startDate: string,
 *   endDate: string,
 * }>} RecordingQueryRange
 */
/**
 * @typedef {Readonly<{
 *   storagePath: string,
 *   cipherId: number,
 *   clipMs: number,
 * }>} RecordingRecord
 */
/**
 * @typedef {Readonly<{
 *   serialNumber: string,
 *   record: RecordingRecord,
 * }>} RecordingQueryMatch
 */
/**
 * @typedef {Readonly<{
 *   eventLog: string,
 *   matches: readonly RecordingQueryMatch[],
 * }>} ParsedRecordingQueryEvent
 */
/**
 * @typedef {{
 *   queryRecordings: (cam: Camera, range: RecordingQueryRange, includeLatest: boolean) => Promise<EufyActionResult>,
 *   startDownload: (cam: Camera, record: RecordingRecord) => Promise<EufyActionResult>,
 *   cancelDownload: (cam: Camera) => Promise<EufyActionResult>,
 *   parseDatabaseQueryEvent?: (event: unknown) => ParsedRecordingQueryEvent,
 * }} RecordingSource
 */
/**
 * @typedef {Readonly<{
 *   allowCardRebuild?: boolean,
 *   fullSync?: boolean,
 * }>} DevicePropertySyncOptions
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
 * } & Record<string, unknown>} EufyEventPayload
 */
/**
 * @typedef {{
 *   refreshCameraProperties: (cam: Camera) => Promise<void>,
 *   refreshAllTelemetry: (forceRefresh: boolean) => Promise<void>,
 *   setSpotlightEnabled?: (cam: Camera, enabled: boolean) => Promise<EufyActionResult>,
 *   isTrackedPropertyEvent?: (propName: string) => boolean,
 *   resolvePropertyTriggerEvent?: (propName: string) => string,
 *   applyDeviceProperties?: (
 *     cam: Camera,
 *     props: Record<string, unknown>,
 *     options?: DevicePropertySyncOptions
 *   ) => void,
 *   noteCloudDriverConnected?: () => void,
 *   noteCloudDriverDisconnected?: () => void,
 *   extractRecognizedPerson?: (event: Record<string, unknown>) => string,
 * }} TelemetryControl
 */
/**
 * @typedef {{
 *   ptzMove: (cam: Camera, direction: string) => Promise<EufyActionResult>,
 *   ptzGotoPreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzSavePreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzDeletePreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzCalibrate: (cam: Camera) => Promise<EufyActionResult>,
 * }} PtzControl
 */
/**
 * @typedef {{
 *   onPtzMoveStarted?: ((cam: Camera, now?: number) => void)|null,
 *   onPtzMoveSettled?: ((cam: Camera, now?: number) => Promise<void>|void)|null,
 * }} DetectionPtzHooks
 */
/**
 * @typedef {{
 *   closedMode: string,
 *   initiator: string,
 *   preemptedByViewer: boolean,
 *   wokeWithoutDeviceReply: boolean,
 * }} PtzSessionStopMeta
 */
/**
 * @typedef {{
 *   onLiveReady?: ((cam: Camera) => void)|null,
 *   onSessionStopping?: ((cam: Camera, meta: PtzSessionStopMeta) => (() => Promise<void>)|null)|null,
 * }} PtzLifecycleHooks
 */
/**
 * @typedef {{
 *   stepTimer: ManagedTimer,
 *   settleTimer: ManagedTimer,
 *   epoch: number,
 *   readySessionId: number,
 * }} PtzLoopState
 */
/**
 * @typedef {{
 *   isEnabled: () => boolean,
 *   notify: (cam: Camera, extra?: Record<string, unknown>) => Promise<boolean>,
 * }} NotifierPort
 */
/**
 * @typedef {{
 *   readyState: number,
 *   send: (data: string, cb?: (err?: Error|null) => void) => void,
 *   close: () => void,
 *   ping?: () => void,
 *   terminate?: () => void,
 *   on: (event: string, listener: (...args: unknown[]) => void) => void,
 * }} EufyWsSocketLike
 */
/** @typedef {new (url: string, options?: {handshakeTimeout?: number}) => EufyWsSocketLike} EufyWsSocketConstructor */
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
 *   onEvent?: (eventPayload: EufyEventPayload) => void,
 *   onWsClosedStop?: (cam: Camera) => void,
 *   onDeviceOfflineStop?: (cam: Camera) => void,
 *   onDeviceOnlineResume?: (cam: Camera) => void,
 *   onDownloadFailedStop?: (cam: Camera, err: unknown) => void,
 *   onInitialTelemetryLoaded?: () => void,
 *   WebSocket?: EufyWsSocketConstructor,
 * } & EufySubsystemHandlers & EufyPlatformCallbacks} EufyClientHooks
 */
/** @typedef {{ event_id: string, review_id: string, no_video: boolean }} FrigateEventCreatedDetail */
/** @typedef {EufyEventPayload} MediaPacketEvent */
/**
 * @typedef {Readonly<{
 *   bindFrigateClientHooks: (hooks: {
 *     onPushFrame: (cam: Camera, now?: number) => void,
 *     onEventPending: (cam: Camera) => void,
 *     onEventCreated: (cam: Camera, detail: FrigateEventCreatedDetail) => void,
 *   }) => void,
 *   bindFrigateMasksHooks: (hooks: {
 *     onSeedOfflineSnapshots: (cams: Camera[]) => void,
 *   }) => void,
 *   syncFrigateMotionMasks: (
 *     cams: Camera[],
 *     opts?: {
 *       forceResync?: boolean,
 *       shuttingDown?: boolean,
 *       frigateUrl?: string,
 *       now?: number,
 *       onSeedOfflineSnapshots?: (cams: Camera[]) => void,
 *     }
 *   ) => Promise<void>,
 *   handleEncoderReconnectMaskSync: (cams: Camera[], isShuttingDownFn: () => boolean) => void,
 *   frigateEvent: (cam: Camera, ev: string, personName?: string) => void,
 *   isFrigateCameraIdle: (
 *     cam: Camera,
 *     clockNow?: number,
 *     isSessionCurrent?: () => boolean
 *   ) => Promise<'idle'|'active'|'unknown'>,
 *   checkPeriodicMaskSync: (cams: Camera[], now: number, shuttingDown: boolean) => void,
 * }>} FrigateHooksPort
 */
/**
 * @typedef {Readonly<{
 *   bindViewerHooks: (hooks: {
 *     offlineSnapshotSeedMs: number,
 *     onPushFrame: (cam: Camera, now?: number) => void,
 *     onSeedOfflineSnapshots: (cams: Camera[]) => void,
 *   }) => void,
 * }>} Go2rtcHooksPort
 */
/**
 * @typedef {Readonly<{
 *   bindDecoderStopHandler: (
 *     fn: (cam: Camera, why: string, opts?: { preemptedByViewer?: boolean, initiator?: string }) => void
 *   ) => void,
 *   bindRtspDropHandler: (fn: (cam: Camera, code: number|null, lastLine: string) => void) => void,
 *   bindEncoderHooks: (hooks: {
 *     isShuttingDown: () => boolean,
 *     onEncoderDrop: () => void,
 *   }) => void,
 *   startEncoder: (cam: Camera, allowOfflineSeed?: boolean) => void,
 *   stopEncoder: (cam: Camera) => boolean,
 *   resumeOfflineEncoder: (cam: Camera, reason: string, now?: number) => boolean,
 *   pushFrameToEncoder: (cam: Camera, now?: number) => void,
 *   seedOfflineCameraSnapshot: (cam: Camera, seedDurationMs?: number) => 'online'|'stopped'|'seeded',
 *   seedOfflineCameraSnapshots: (cams: Camera[], seedDurationMs?: number) => void,
 *   startRtspDecoder: (cam: Camera, opts?: { audioEnabled?: boolean }) => void,
 *   stopDecoder: (cam: Camera) => Promise<void>,
 *   onVideo: (cam: Camera, videoEvent: MediaPacketEvent) => void,
 *   onAudio: (cam: Camera, audioEvent: MediaPacketEvent) => void,
 *   flushDecoderInput: (cam: Camera) => void,
 *   renderCameraCards: (cam: Camera) => void,
 *   offlineSnapshotSeedMs: number,
 * }>} MediaHooksPort
 */
/**
 * @typedef {{
 *   isReady: () => boolean,
 *   isInitialTelemetryLoaded: () => boolean,
 *   isSettledForEvents: (now: number, settleMs: number) => boolean,
 *   canRunStartupProbeNow: (now: number, readyDelayMs: number) => boolean,
 *   isCloudDriverOffline: () => boolean,
 *   noteActivity: (cam: Camera) => void,
 *   recordWakeTimeout: (cam: Camera, initiator: string) => Promise<void>,
 *   isConnectionRecycling: (cam: Camera) => boolean,
 *   recoverConnection: (cam: Camera, reason: string, forceRecycle?: boolean) => Promise<boolean>,
 *   onCameraConnectivity: (cam: Camera, connected: boolean) => void,
 *   scheduleReconnect: (cam: Camera) => void,
 * }} OrchestratorPlatformPort
 */
/**
 * @typedef {(OrchestratorPlatformPort & Partial<StreamControl> & Partial<RtspControl> &
 *   Partial<RecordingSource> & Partial<TelemetryControl> & Partial<PtzControl>)|null} SessionPlatformPort
 */
/**
 * @typedef {{
 *   eufyPlatform?: SessionPlatformPort,
 *   streamControl?: StreamControl|null,
 *   rtspControl?: RtspControl|null,
 *   recordingSource?: RecordingSource|null,
 *   telemetryControl?: TelemetryControl|null,
 *   ptzControl?: PtzControl|null,
 *   media?: MediaHooksPort|null,
 *   frigate?: FrigateHooksPort|null,
 * }} OrchestratorDeps
 */

const STATION_WAKE_PACING_MS = 2500;
const P2P_STOP_SETTLE_MS = 250;
const DEFAULT_EXTERNAL_WAKE_EVENT = 'motion detected';
const MIN_EVENT_VIDEO_DURATION_MS = 10000;
const MS_PER_SECOND = 1000;
const HOUSEKEEPING_ERROR_LOG_COOLDOWN_MS = 30000;
const MAX_HOUSEKEEPING_ERROR_KEYS = 64;

const STOP_INITIATORS = Object.freeze({
  TIMER: 'bridge-timer',
  MAX_LIMIT: 'bridge-max-limit',
  VIEW_LIMIT: 'bridge-view-limit',
  RTSP_WAKE_TIMEOUT: ERROR_RTSP_WAKE_TIMEOUT_INITIATOR,
  WATCHDOG_TIMEOUT: ERROR_WATCHDOG_TIMEOUT_INITIATOR,
});

const UNWIRED_PORT_ERRORS = Object.freeze({
  MEDIA: 'session media port is not wired (createSessionManager)',
  FRIGATE: 'session frigate port is not wired (createSessionManager)',
});

const PLATFORM_DEP_KEYS = Object.freeze([
  'eufyPlatform',
  'streamControl',
  'rtspControl',
  'recordingSource',
  'telemetryControl',
  'ptzControl',
]);

const DEFAULT_SHUTTING_DOWN_FN = () => false;
const NOOP_ARBITRATE_FN = () => {};
const NOOP_PTZ_LIVE_READY_FN = () => {};
/** @returns {(() => Promise<void>)|null} */
const NOOP_PTZ_SESSION_STOPPING_FN = () => null;

/**
 * Resolves role-segregated platform ports from optional orchestrator dependencies.
 *
 * @param {OrchestratorDeps|undefined} deps - Optional explicit port overrides (including null).
 * @returns {{
 *   platform: OrchestratorPlatformPort|null,
 *   streamControl: StreamControl|null,
 *   rtspControl: RtspControl|null,
 *   recordingSource: RecordingSource|null,
 *   telemetryControl: TelemetryControl|null,
 *   ptzControl: PtzControl|null,
 * }}
 */
function resolveOrchestratorPorts(deps) {
  const safeDeps = deps && typeof deps === 'object' ? deps : null;
  const base = safeDeps && Object.hasOwn(safeDeps, 'eufyPlatform') ? (safeDeps.eufyPlatform ?? null) : null;
  const baseObj = /** @type {Record<string, unknown>|null} */ (base);
  const pickRole = (/** @type {string} */ key, /** @type {string} */ probeMethod) => {
    if (safeDeps && Object.hasOwn(safeDeps, key)) {
      return /** @type {unknown} */ (Reflect.get(safeDeps, key) ?? null);
    }
    return baseObj && typeof baseObj[probeMethod] === 'function' ? base : null;
  };
  return {
    platform: base || null,
    streamControl: /** @type {StreamControl|null} */ (pickRole('streamControl', 'startLiveStream')),
    rtspControl: /** @type {RtspControl|null} */ (pickRole('rtspControl', 'startRtspStream')),
    recordingSource: /** @type {RecordingSource|null} */ (pickRole('recordingSource', 'queryRecordings')),
    telemetryControl: /** @type {TelemetryControl|null} */ (pickRole('telemetryControl', 'refreshAllTelemetry')),
    ptzControl: /** @type {PtzControl|null} */ (pickRole('ptzControl', 'ptzMove')),
  };
}

/**
 * Encapsulates mutable orchestrator state: camera list, serial map, shutdown predicate,
 * stream arbitrator callback, per-station transitions, and housekeeping loop/error gate.
 */
class OrchestratorContext {
  /**
   * @param {{
   *   cams?: Camera[],
   *   bySerial?: Map<string, Camera>,
   *   isShuttingDown?: () => boolean,
   *   arbitrate?: (now?: number) => void,
   *   stationRegistry?: StationRegistry,
   * }} [options={}] - Optional initial context wiring.
   */
  constructor(options = {}) {
    /** @type {StationRegistry} */
    this.stationRegistry = options && options.stationRegistry ? options.stationRegistry : stations;
    /** @type {Camera[]} */
    this.cams = [];
    /** @type {Map<string, Camera>} */
    this.bySerial = new Map();
    /** @type {() => boolean} */
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    /** @type {(now?: number) => void} */
    this.defaultArbitrateFn =
      options && typeof options.arbitrate === 'function' ? options.arbitrate : NOOP_ARBITRATE_FN;
    /** @type {(now?: number) => void} */
    this.arbitrateFn = this.defaultArbitrateFn;
    this.housekeepingTimer = new ManagedTimer();
    this.housekeepingErrorGate = new EpisodeLogGate({
      maxKeys: MAX_HOUSEKEEPING_ERROR_KEYS,
      cooldownMs: HOUSEKEEPING_ERROR_LOG_COOLDOWN_MS,
    });
    this.driverOutageLogGate = new EpisodeLogGate();
    this.pushOutageWarned = false;
    /** @type {OrchestratorPlatformPort|null} */
    this.platform = null;
    /** @type {StreamControl|null} */
    this.streamControl = null;
    /** @type {RtspControl|null} */
    this.rtspControl = null;
    /** @type {RecordingSource|null} */
    this.recordingSource = null;
    /** @type {TelemetryControl|null} */
    this.telemetryControl = null;
    /** @type {PtzControl|null} */
    this.ptzControl = null;
    /** @type {MediaHooksPort|null} */
    this.media = null;
    /** @type {FrigateHooksPort|null} */
    this.frigate = null;
    /** @type {((cam: Camera, now: number) => void)|null} */
    this.privacyMaskInspector = null;
    /** @type {DetectionPtzHooks|null} */
    this.detectionPtzHooks = null;
    /** @type {(cam: Camera) => void} */
    this.defaultPtzLiveReadyFn = NOOP_PTZ_LIVE_READY_FN;
    /** @type {(cam: Camera) => void} */
    this.ptzLiveReadyFn = NOOP_PTZ_LIVE_READY_FN;
    /** @type {(cam: Camera, meta: PtzSessionStopMeta) => (() => Promise<void>)|null} */
    this.defaultPtzSessionStoppingFn = NOOP_PTZ_SESSION_STOPPING_FN;
    /** @type {(cam: Camera, meta: PtzSessionStopMeta) => (() => Promise<void>)|null} */
    this.ptzSessionStoppingFn = NOOP_PTZ_SESSION_STOPPING_FN;
    /** @type {Map<string, PtzLoopState>} */
    this.ptzLoops = new Map();
    /** @type {Map<string, ManagedTimer>} */
    this.stationReconnectTimers = new Map();

    if (options && Object.keys(options).length > 0) {
      this.configure(options.cams, options.bySerial, options.isShuttingDown);
    }
  }

  /** @returns {boolean} */
  isShuttingDown() {
    return this.isShuttingDownFn();
  }

  /** @returns {boolean} */
  isPlatformReady() {
    return this.platform !== null ? this.platform.isReady() : false;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} settleMs - Post-connect settle window in milliseconds.
   * @returns {boolean}
   */
  isPlatformSettledForEvents(now, settleMs) {
    return this.platform !== null ? this.platform.isSettledForEvents(now, settleMs) : false;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} readyDelayMs - Required post-connect startup probe delay in milliseconds.
   * @returns {boolean}
   */
  canRunStartupProbeNow(now, readyDelayMs) {
    return this.platform !== null ? this.platform.canRunStartupProbeNow(now, readyDelayMs) : false;
  }

  /**
   * @param {string} stationId - Station serial number or fallback key.
   * @returns {boolean}
   */
  hasStationReconnectTimer(stationId) {
    const timer = this.stationReconnectTimers.get(stationId);
    return timer !== undefined ? timer.isActive() : false;
  }

  /**
   * Returns true when `sessionId` was explicitly marked live-ready for PTZ commands on `camKey`.
   *
   * @param {string} camKey - Camera name or serial identifier.
   * @param {number} sessionId - Active session identifier.
   * @returns {boolean}
   */
  isPtzSessionMarkedReady(camKey, sessionId) {
    if (sessionId <= 0) {
      return false;
    }
    const state = this.ptzLoops.get(camKey);
    return state !== undefined ? state.readySessionId === sessionId : false;
  }

  /** @returns {OrchestratorPlatformPort|null} */
  getPlatform() {
    return this.platform;
  }

  /** @returns {StreamControl|null} */
  getStreamControl() {
    return this.streamControl;
  }

  /** @returns {RtspControl|null} */
  getRtspControl() {
    return this.rtspControl;
  }

  /** @returns {RecordingSource|null} */
  getRecordingSource() {
    return this.recordingSource;
  }

  /** @returns {TelemetryControl|null} */
  getTelemetryControl() {
    return this.telemetryControl;
  }

  /** @returns {PtzControl|null} */
  getPtzControl() {
    return this.ptzControl;
  }

  /** @returns {MediaHooksPort} */
  getMedia() {
    if (this.media === null) {
      throw new Error(UNWIRED_PORT_ERRORS.MEDIA);
    }
    return this.media;
  }

  /** @returns {FrigateHooksPort} */
  getFrigate() {
    if (this.frigate === null) {
      throw new Error(UNWIRED_PORT_ERRORS.FRIGATE);
    }
    return this.frigate;
  }

  /**
   * Configures role-segregated platform ports and injected media/Frigate ports for this orchestrator context.
   *
   * @param {OrchestratorDeps} [deps] - Optional explicit role overrides (including null).
   */
  configurePorts(deps) {
    if (!deps || typeof deps !== 'object' || Object.keys(deps).length === 0) {
      this.platform = null;
      this.streamControl = null;
      this.rtspControl = null;
      this.recordingSource = null;
      this.telemetryControl = null;
      this.ptzControl = null;
      this.media = null;
      this.frigate = null;
      return;
    }
    if (PLATFORM_DEP_KEYS.some((key) => Object.hasOwn(deps, key))) {
      const ports = resolveOrchestratorPorts(deps);
      this.platform = ports.platform;
      this.streamControl = ports.streamControl;
      this.rtspControl = ports.rtspControl;
      this.recordingSource = ports.recordingSource;
      this.telemetryControl = ports.telemetryControl;
      this.ptzControl = ports.ptzControl;
    }
    if (Object.hasOwn(deps, 'media')) {
      this.media = deps.media ?? null;
    }
    if (Object.hasOwn(deps, 'frigate')) {
      this.frigate = deps.frigate ?? null;
    }
  }

  /**
   * Configures the active camera collection, serial index, and shutdown state getter.
   *
   * @param {Camera[]} [cameraList=[]] - Configured Camera instances.
   * @param {Map<string, Camera>} [serialMap=new Map()] - Map of serial -> Camera instance.
   * @param {() => boolean} [shuttingDownGetter] - Function returning true when shutting down.
   */
  configure(cameraList = [], serialMap = new Map(), shuttingDownGetter) {
    this.cams = Array.isArray(cameraList) ? cameraList : [];
    this.bySerial = serialMap instanceof Map ? serialMap : new Map();
    this.isShuttingDownFn = typeof shuttingDownGetter === 'function' ? shuttingDownGetter : DEFAULT_SHUTTING_DOWN_FN;
    this.resetDriverOutageLogState();
  }

  /**
   * Registers the stream arbitration entry point without circular module imports.
   *
   * @param {(now?: number) => void} fn - Arbitrator callback.
   * @param {boolean} [asDefault=false] - Whether to record `fn` as the baseline default for reset().
   */
  registerArbitrator(fn, asDefault = false) {
    const resolved = typeof fn === 'function' ? fn : NOOP_ARBITRATE_FN;
    if (asDefault) {
      this.defaultArbitrateFn = resolved;
    }
    this.arbitrateFn = resolved;
  }

  /**
   * Runs the registered stream arbitrator when wired.
   *
   * @param {number} [now] - Optional current epoch timestamp in milliseconds.
   */
  invokeArbitrate(now) {
    this.arbitrateFn(now);
  }

  /**
   * Resets cameras, serial map, shutdown predicate, housekeeping timer/errors, and station orchestration,
   * restoring the baseline default arbitrator callback.
   */
  reset() {
    this.stopHousekeepingLoop();
    this.resetHousekeepingErrors();
    this.resetDriverOutageLogState();
    this.cams = [];
    this.bySerial = new Map();
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    this.arbitrateFn = this.defaultArbitrateFn;
    this.ptzLiveReadyFn = this.defaultPtzLiveReadyFn;
    this.ptzSessionStoppingFn = this.defaultPtzSessionStoppingFn;
    this.privacyMaskInspector = null;
    this.detectionPtzHooks = null;
    this.clearAllPtzLoops();
    this.configurePorts(undefined);
    this.resetStationOrchestration();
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

  /**
   * Schedules (replacing any prior pending timer) a delayed station reconnect callback for `stationId`.
   *
   * @param {string} stationId - Station serial number or fallback key.
   * @param {number} delayMs - Delay in milliseconds before invoking `onFire`.
   * @param {() => void} onFire - Callback executed when the timer fires.
   */
  scheduleStationReconnectTimer(stationId, delayMs, onFire) {
    this.clearStationReconnectTimer(stationId);
    const reconnectTimer = new ManagedTimer();
    this.stationReconnectTimers.set(stationId, reconnectTimer);
    reconnectTimer.after(delayMs, () => {
      if (this.stationReconnectTimers.get(stationId) === reconnectTimer) {
        this.stationReconnectTimers.delete(stationId);
      }
      onFire();
    });
  }

  /**
   * Cancels and removes any tracked reconnect telemetry refresh timer for `stationId`.
   *
   * @param {string} stationId - Station serial number or fallback key.
   */
  clearStationReconnectTimer(stationId) {
    const timer = this.stationReconnectTimers.get(stationId);
    if (!timer) {
      return;
    }
    this.stationReconnectTimers.delete(stationId);
    timer.clear();
  }

  /**
   * Cancels and removes all tracked station reconnect telemetry refresh timers.
   */
  clearStationReconnectTimers() {
    for (const timer of this.stationReconnectTimers.values()) {
      timer.clear();
    }
    this.stationReconnectTimers.clear();
  }

  /**
   * Resets orchestrator transition locks, wake pacing, backfill queues, and pending station reconnect timers
   * across this context's stations.
   */
  resetStationOrchestration() {
    this.clearStationReconnectTimers();
    this.stationRegistry.resetOrchestration();
  }

  /** @returns {number} */
  getActiveStationTransitionCount() {
    return this.stationRegistry.activeTransitionCount();
  }

  /** @returns {Promise<void>} */
  waitForStationTransitions() {
    return this.stationRegistry.waitForTransitions();
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @returns {Promise<void>}
   */
  getStationTransition(cam) {
    return this.stationRegistry.get(cam.getStationKey()).getTransition();
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @param {Promise<unknown>} p - Teardown transition promise.
   */
  setStationTransition(cam, p) {
    this.stationRegistry.get(cam.getStationKey()).trackTransition(p);
  }

  /**
   * Registers or clears the optional per-tick privacy-mask inspector hook.
   *
   * @param {((cam: Camera, now: number) => void)|null} fn - Inspector callback, or null when disabled.
   */
  setPrivacyMaskInspector(fn) {
    this.privacyMaskInspector = typeof fn === 'function' ? fn : null;
  }

  /** @returns {((cam: Camera, now: number) => void)|null} */
  getPrivacyMaskInspector() {
    return this.privacyMaskInspector;
  }

  /**
   * Registers or clears optional detection PTZ move/settle callbacks.
   *
   * @param {DetectionPtzHooks|null} hooks - Detection PTZ callbacks or null.
   */
  setDetectionPtzHooks(hooks) {
    this.detectionPtzHooks = hooks && typeof hooks === 'object' ? hooks : null;
  }

  /** @returns {DetectionPtzHooks|null} */
  getDetectionPtzHooks() {
    return this.detectionPtzHooks;
  }

  /**
   * Registers PTZ live-ready and pre-stop lifecycle callbacks without upward slice imports.
   *
   * @param {PtzLifecycleHooks} hooks - PTZ lifecycle callbacks.
   * @param {boolean} [asDefault=false] - Whether to preserve these callbacks across reset().
   */
  registerPtzLifecycleHooks(hooks, asDefault = false) {
    const liveReady = hooks && typeof hooks.onLiveReady === 'function' ? hooks.onLiveReady : NOOP_PTZ_LIVE_READY_FN;
    const stopping =
      hooks && typeof hooks.onSessionStopping === 'function' ? hooks.onSessionStopping : NOOP_PTZ_SESSION_STOPPING_FN;
    if (asDefault) {
      this.defaultPtzLiveReadyFn = liveReady;
      this.defaultPtzSessionStoppingFn = stopping;
    }
    this.ptzLiveReadyFn = liveReady;
    this.ptzSessionStoppingFn = stopping;
  }

  /**
   * Invokes the registered PTZ live-ready callback for `cam`, optionally recording that the current live session's
   * start handshake succeeded.
   *
   * @param {Camera} cam - Camera whose live stream is ready.
   * @param {{ markReady?: boolean }} [opts] - Optional live-handshake readiness marker.
   */
  invokePtzLiveReady(cam, opts) {
    if (opts && opts.markReady && cam.getSession().isActiveLive()) {
      const sessionId = cam.getSession().getId();
      if (sessionId > 0) {
        this.acquirePtzLoopState(cam.getScopeName()).readySessionId = sessionId;
      }
    }
    this.ptzLiveReadyFn(cam);
  }

  /**
   * Clears any recorded PTZ live-ready session marker for `camKey` while preserving loop timers and epoch.
   *
   * @param {string} camKey - Camera name or serial identifier.
   */
  clearPtzSessionReady(camKey) {
    const state = this.ptzLoops.get(camKey);
    if (state) {
      state.readySessionId = 0;
    }
  }

  /**
   * Invokes the registered PTZ session-stopping callback for `cam`, returning any pre-stop RPC thunk.
   *
   * @param {Camera} cam - Stopping Camera instance.
   * @param {PtzSessionStopMeta} meta - Session teardown metadata.
   * @returns {(() => Promise<void>)|null}
   */
  invokePtzSessionStopping(cam, meta) {
    return this.ptzSessionStoppingFn(cam, meta);
  }

  /**
   * Returns (creating on first use) the encapsulated PTZ step/settle timer and epoch slot for `camKey`.
   *
   * @param {string} camKey - Camera name or serial identifier.
   * @returns {PtzLoopState}
   */
  acquirePtzLoopState(camKey) {
    let state = this.ptzLoops.get(camKey);
    if (!state) {
      state = {stepTimer: new ManagedTimer(), settleTimer: new ManagedTimer(), epoch: 0, readySessionId: 0};
      this.ptzLoops.set(camKey, state);
    }
    return state;
  }

  /**
   * Cancels any active PTZ step/settle timers for `camKey` and advances its epoch counter.
   *
   * @param {string} camKey - Camera name or serial identifier.
   * @returns {PtzLoopState}
   */
  cancelPtzLoopTimers(camKey) {
    const state = this.acquirePtzLoopState(camKey);
    state.epoch += 1;
    state.stepTimer.clear();
    state.settleTimer.clear();
    return state;
  }

  /**
   * Clears all tracked per-camera PTZ step and settle timers.
   */
  clearAllPtzLoops() {
    for (const state of this.ptzLoops.values()) {
      state.epoch += 1;
      state.readySessionId = 0;
      state.stepTimer.clear();
      state.settleTimer.clear();
    }
    this.ptzLoops.clear();
  }

  /**
   * Starts the periodic housekeeping loop.
   *
   * @param {number} intervalMs - Loop interval in milliseconds.
   * @param {() => void} onTick - Tick callback.
   */
  startHousekeepingLoop(intervalMs, onTick) {
    this.housekeepingTimer.every(intervalMs, onTick);
  }

  /**
   * Stops the periodic housekeeping loop.
   */
  stopHousekeepingLoop() {
    this.housekeepingTimer.clear();
  }

  /**
   * Clears per-step housekeeping error rate-limit state.
   */
  resetHousekeepingErrors() {
    this.housekeepingErrorGate.reset();
  }

  /**
   * Evaluates rate-limited housekeeping error logging for `key` at `now`.
   *
   * @param {string} key - Scope and step key (`<scope>:<step>`).
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{allowed: boolean, suppressed: number}>}
   */
  evaluateHousekeepingError(key, now) {
    return this.housekeepingErrorGate.evaluate(key, {now});
  }

  /**
   * Resets deduplicated cloud-driver and push-channel outage log gates.
   */
  resetDriverOutageLogState() {
    this.driverOutageLogGate.reset();
    this.pushOutageWarned = false;
  }

  /**
   * Returns true once per cloud-driver disconnect episode until cleared by `clearDriverDisconnectLog()`.
   *
   * @returns {boolean}
   */
  acquireDriverDisconnectLog() {
    return this.driverOutageLogGate.acquire('driver');
  }

  /**
   * Re-arms the cloud-driver disconnect log gate when the cloud driver reconnects.
   */
  clearDriverDisconnectLog() {
    this.driverOutageLogGate.clearKey('driver');
  }

  /**
   * Returns true once per push-channel disconnect episode until cleared by `consumePushRecoveryLog()`.
   *
   * @returns {boolean}
   */
  acquirePushDisconnectLog() {
    this.pushOutageWarned = true;
    return this.driverOutageLogGate.acquire('push');
  }

  /**
   * Clears the push-channel disconnect gate and returns true if a prior disconnect was recorded.
   *
   * @returns {boolean}
   */
  consumePushRecoveryLog() {
    const hadOutage = this.pushOutageWarned;
    this.pushOutageWarned = false;
    this.driverOutageLogGate.clearKey('push');
    return hadOutage;
  }

  /**
   * Clears any offline/wake-timeout state on a camera when a live hardware event or video packet
   * arrives and restarts its persistent FFmpeg encoder if it was paused while offline.
   *
   * @param {Camera} cam - Camera domain instance.
   * @param {string} reason - Event or packet source that proved the camera is online.
   */
  resumeOfflineCameraIfNeeded(cam, reason) {
    if (this.platform !== null) {
      this.platform.noteActivity(cam);
    }
    const telemetry = cam.getTelemetry();
    const wasOffline = telemetry.isDeviceOffline();
    telemetry.markDeviceOnline();
    if (wasOffline || cam.shouldResumeOfflineEncoder()) {
      if (this.media === null) {
        throw new Error(UNWIRED_PORT_ERRORS.MEDIA);
      }
      log.info(cam, 'camera is back online (' + reason + '), resuming RTSP encoder');
      this.media.renderCameraCards(cam);
      this.media.startEncoder(cam);
      this.media.pushFrameToEncoder(cam);
    }
  }
}

const orchestratorContext = new OrchestratorContext();
const resetOrchestratorContext = () => orchestratorContext.reset();
/**
 * @param {Camera[]} [cameraList] - Configured Camera instances.
 * @param {Map<string, Camera>} [serialMap] - Map of serial -> Camera instance.
 * @param {() => boolean} [shuttingDownGetter] - Shutdown predicate.
 */
const configureOrchestratorContext = (cameraList, serialMap, shuttingDownGetter) =>
  orchestratorContext.configure(cameraList, serialMap, shuttingDownGetter);
/** @param {OrchestratorDeps} [deps] */
const configureOrchestratorPorts = (deps) => orchestratorContext.configurePorts(deps);
/**
 * @param {(now?: number) => void} fn - Arbitrator callback.
 * @param {boolean} [asDefault=false] - Whether to record as baseline default.
 */
const registerArbitrator = (fn, asDefault = false) => orchestratorContext.registerArbitrator(fn, asDefault);
/** @param {number} [now] */
const invokeArbitrate = (now) => orchestratorContext.invokeArbitrate(now);
const getCams = () => orchestratorContext.getCams();
/** @param {string} serial @returns {Camera|undefined} */
const findCameraBySerial = (serial) => orchestratorContext.findCameraBySerial(serial);
const isShuttingDown = () => orchestratorContext.isShuttingDown();
const isPlatformReady = () => orchestratorContext.isPlatformReady();
/**
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} settleMs - Post-connect settle window in milliseconds.
 * @returns {boolean}
 */
const isPlatformSettledForEvents = (now, settleMs) => orchestratorContext.isPlatformSettledForEvents(now, settleMs);
/**
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} readyDelayMs - Required post-connect startup probe delay in milliseconds.
 * @returns {boolean}
 */
const canRunStartupProbeNow = (now, readyDelayMs) => orchestratorContext.canRunStartupProbeNow(now, readyDelayMs);
const getPlatform = () => orchestratorContext.getPlatform();
const getStreamControl = () => orchestratorContext.getStreamControl();
const getRtspControl = () => orchestratorContext.getRtspControl();
const getRecordingSource = () => orchestratorContext.getRecordingSource();
const getTelemetryControl = () => orchestratorContext.getTelemetryControl();
const getPtzControl = () => orchestratorContext.getPtzControl();
/**
 * @param {Camera} cam - Camera whose live stream is ready.
 * @param {{ markReady?: boolean }} [opts] - Optional live-handshake readiness marker.
 */
const invokePtzLiveReady = (cam, opts) => orchestratorContext.invokePtzLiveReady(cam, opts);
/**
 * @param {Camera} cam - Stopping Camera instance.
 * @param {PtzSessionStopMeta} meta - Session teardown metadata.
 * @returns {(() => Promise<void>)|null}
 */
const invokePtzSessionStopping = (cam, meta) => orchestratorContext.invokePtzSessionStopping(cam, meta);
const getMedia = () => orchestratorContext.getMedia();
const getFrigate = () => orchestratorContext.getFrigate();
const getActiveStationTransitionCount = () => orchestratorContext.getActiveStationTransitionCount();
const waitForStationTransitions = () => orchestratorContext.waitForStationTransitions();
/** @param {Camera} cam @returns {Promise<void>} */
const getStationTransition = (cam) => orchestratorContext.getStationTransition(cam);
/**
 * @param {Camera} cam - Camera domain instance.
 * @param {Promise<unknown>} p - Teardown transition promise.
 */
const setStationTransition = (cam, p) => orchestratorContext.setStationTransition(cam, p);
/**
 * @param {Camera} cam - Camera domain instance.
 * @param {string} reason - Event or packet source that proved the camera is online.
 */
const resumeOfflineCameraIfNeeded = (cam, reason) => orchestratorContext.resumeOfflineCameraIfNeeded(cam, reason);

module.exports = {
  STATION_WAKE_PACING_MS,
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  MIN_EVENT_VIDEO_DURATION_MS,
  MS_PER_SECOND,
  STOP_INITIATORS,
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  configureOrchestratorPorts,
  registerArbitrator,
  invokeArbitrate,
  getCams,
  findCameraBySerial,
  isShuttingDown,
  isPlatformReady,
  isPlatformSettledForEvents,
  canRunStartupProbeNow,
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  getPtzControl,
  invokePtzLiveReady,
  invokePtzSessionStopping,
  getMedia,
  getFrigate,
  getActiveStationTransitionCount,
  waitForStationTransitions,
  getStationTransition,
  setStationTransition,
  resumeOfflineCameraIfNeeded,
};
