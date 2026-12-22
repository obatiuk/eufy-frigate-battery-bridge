// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Camera-centric EufyPlatform contract, frozen capability/method constants, role interfaces,
 * and stub-free abstract base class validated once at construction time.
 */
'use strict';

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../domain/camera/stream-session").SessionAttempt} SessionAttempt */

/**
 * Canonical backend-agnostic error codes returned by EufyPlatform operations.
 *
 * @readonly
 * @enum {string}
 */
const EUFY_ERROR_CODES = Object.freeze({
  CLOSED: 'closed',
  TIMEOUT: 'timeout',
  ALREADY_CONNECTED: 'already_connected',
  NOT_SUPPORTED: 'not_supported',
  INVALID_VALUE: 'invalid_value',
  DRIVER_OFFLINE: 'driver_offline',
  FAILED: 'failed',
});

/**
 * Canonical connectivity states emitted for cameras, cloud links, and backend health transitions.
 *
 * @readonly
 * @enum {string}
 */
const CONNECTIVITY_STATES = Object.freeze({
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  RECONNECTING: 'reconnecting',
  OFFLINE: 'offline',
});

/**
 * Required P2P/live stream control methods implemented unconditionally by every EufyPlatform.
 */
const STREAM_CONTROL_METHODS = Object.freeze(['startLiveStream', 'stopLiveStream', 'prepareP2pRetry']);

/**
 * Required RTSP control methods when `capabilities.supportsRtsp` is true.
 */
const RTSP_CONTROL_METHODS = Object.freeze([
  'startRtspStream',
  'stopRtspStream',
  'setRtspEnabled',
  'prepareRtspWake',
  'ensureRtspUrl',
  'refreshMissingRtspUrl',
]);

/**
 * Required backfill recording query/download methods when `capabilities.supportsBackfillQuery` is true.
 */
const RECORDING_SOURCE_METHODS = Object.freeze(['queryRecordings', 'startDownload', 'cancelDownload']);

/**
 * Required camera telemetry refresh methods implemented unconditionally by every EufyPlatform.
 */
const TELEMETRY_CONTROL_METHODS = Object.freeze(['refreshCameraProperties', 'refreshAllTelemetry']);

/**
 * Required core lifecycle, readiness, streaming, and telemetry methods for every EufyPlatform.
 */
const CORE_PLATFORM_METHODS = Object.freeze([
  'start',
  'stop',
  'isReady',
  'isInitialTelemetryLoaded',
  'isSettledForEvents',
  'canRunStartupProbeNow',
  'isCloudDriverOffline',
  ...STREAM_CONTROL_METHODS,
  ...TELEMETRY_CONTROL_METHODS,
]);

const SPOTLIGHT_CONTROL_METHODS = Object.freeze(['setSpotlightEnabled']);
const VERSION_CHECK_METHODS = Object.freeze(['validateVersion']);

/**
 * Canonical vendor-neutral PTZ movement directions across Eufy platform adapters.
 *
 * @readonly
 * @enum {string}
 */
const PTZ_DIRECTIONS = Object.freeze({
  LEFT: 'left',
  RIGHT: 'right',
  UP: 'up',
  DOWN: 'down',
  ROTATE_360: 'rotate360',
});

/**
 * Required PTZ control methods when `capabilities.supportsPtzControl` is true.
 */
const PTZ_CONTROL_METHODS = Object.freeze([
  'ptzMove',
  'ptzGotoPreset',
  'ptzSavePreset',
  'ptzDeletePreset',
  'ptzCalibrate',
]);

/**
 * @typedef {Readonly<{
 *   supportsRtsp: boolean,
 *   supportsBackfillQuery: boolean,
 *   supportsSpotlightControl: boolean,
 *   supportsPowerModeSync: boolean,
 *   supportsStreamingQualitySync: boolean,
 *   supportsStationRecycle: boolean,
 *   supportsFaceRecognition: boolean,
 *   supportsVersionCheck: boolean,
 *   supportsPtzControl: boolean,
 * }>} EufyPlatformCapabilities
 */

/**
 * @typedef {(
 *   'closed'|'timeout'|'already_connected'|'not_supported'|'invalid_value'|'driver_offline'|'failed'
 * )} EufyErrorCode
 */
/** @typedef {'connected'|'disconnected'|'reconnecting'|'offline'} ConnectivityState */

/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   errorCode?: EufyErrorCode,
 *   detail?: string,
 *   permanentRejection?: boolean,
 * }>} EufyActionResult
 */

/**
 * @typedef {Readonly<{
 *   videoCodec?: string,
 *   videoFPS?: number,
 *   videoWidth?: number,
 *   videoHeight?: number,
 * }>} MediaChunkMetadata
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
 * @typedef {Readonly<{
 *   deviceState?: number,
 *   batteryPct?: number,
 *   charging?: boolean,
 *   powerSource?: string,
 *   wifiSignalLevel?: number,
 *   wifiRssiDbm?: number,
 *   temperatureC?: number,
 *   rtspEnabled?: boolean,
 *   rtspUrl?: string,
 *   spotlightOn?: boolean,
 *   properties?: Readonly<Record<string, unknown>>,
 * }>} DeviceStatePatch
 */

/**
 * @typedef {Readonly<{
 *   eventName: string,
 *   active: boolean,
 *   person?: string,
 * }>} DeviceTriggerEvent
 */

/**
 * @typedef {Readonly<{
 *   records: readonly RecordingRecord[],
 *   latest?: boolean,
 * }>} RecordingQueryResult
 */

/**
 * @typedef {Readonly<{
 *   state: ConnectivityState,
 *   reason?: string,
 * }>} ConnectivityEvent
 */

/** @typedef {'left'|'right'|'up'|'down'|'rotate360'} PtzDirection */

/**
 * @typedef {{
 *   ptzMove: (cam: Camera, direction: PtzDirection) => Promise<EufyActionResult>,
 *   ptzGotoPreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzSavePreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzDeletePreset: (cam: Camera, token: string) => Promise<EufyActionResult>,
 *   ptzCalibrate: (cam: Camera) => Promise<EufyActionResult>,
 * }} PtzControl
 */

/**
 * @typedef {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   isReady: () => boolean,
 *   isInitialTelemetryLoaded: () => boolean,
 *   isSettledForEvents: (now: number, settleMs: number) => boolean,
 *   canRunStartupProbeNow: (now: number, readyDelayMs: number) => boolean,
 *   isCloudDriverOffline: () => boolean,
 *   getCapabilities: () => EufyPlatformCapabilities,
 *   validateVersion?: (versionInfo: Readonly<Record<string, unknown>>) => Readonly<{ok: boolean}>,
 * } & StreamControl & TelemetryControl & Partial<RtspControl> &
 *   Partial<RecordingSource> & Partial<PtzControl>} EufyPlatformPort
 */

/** @type {readonly (keyof EufyPlatformCapabilities)[]} */
const REQUIRED_CAPABILITY_KEYS = Object.freeze([
  'supportsRtsp',
  'supportsBackfillQuery',
  'supportsSpotlightControl',
  'supportsPowerModeSync',
  'supportsStreamingQualitySync',
  'supportsStationRecycle',
  'supportsFaceRecognition',
  'supportsVersionCheck',
  'supportsPtzControl',
]);

/** @type {ReadonlySet<string>} */
const REQUIRED_CAPABILITY_KEY_SET = Object.freeze(new Set(REQUIRED_CAPABILITY_KEYS));

/** @type {ReadonlyArray<Readonly<{flag: keyof EufyPlatformCapabilities, methods: readonly string[]}>>} */
const CAPABILITY_METHOD_GATES = Object.freeze([
  Object.freeze({flag: 'supportsRtsp', methods: RTSP_CONTROL_METHODS}),
  Object.freeze({flag: 'supportsBackfillQuery', methods: RECORDING_SOURCE_METHODS}),
  Object.freeze({flag: 'supportsSpotlightControl', methods: SPOTLIGHT_CONTROL_METHODS}),
  Object.freeze({flag: 'supportsVersionCheck', methods: VERSION_CHECK_METHODS}),
  Object.freeze({flag: 'supportsPtzControl', methods: PTZ_CONTROL_METHODS}),
]);

/**
 * Returns true when `value` is a non-null, non-array object.
 *
 * @param {unknown} value - Candidate capabilities object.
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Validates that `capabilities` is a frozen object containing exactly the declared boolean capability flags.
 *
 * @param {unknown} capabilities - Subclass-provided capability record.
 */
function assertValidCapabilities(capabilities) {
  if (!isPlainObject(capabilities)) {
    throw new TypeError('EufyPlatform capabilities must be a plain object');
  }
  if (!Object.isFrozen(capabilities)) {
    throw new TypeError('EufyPlatform capabilities must be frozen');
  }
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    if (!Object.hasOwn(capabilities, key)) {
      throw new TypeError('EufyPlatform capabilities missing required key: ' + key);
    }
    if (typeof capabilities[key] !== 'boolean') {
      throw new TypeError('EufyPlatform capability ' + key + ' must be a boolean');
    }
  }
  for (const key of Object.keys(capabilities)) {
    if (!REQUIRED_CAPABILITY_KEY_SET.has(key)) {
      throw new TypeError('EufyPlatform capabilities contains unknown key: ' + key);
    }
  }
}

/**
 * Validates that every method name in `methodNames` is implemented as a function on `instance`.
 *
 * @param {object} instance - Subclass instance under construction.
 * @param {readonly string[]} methodNames - Required method names.
 * @param {string} groupLabel - Diagnostic label for missing-method errors.
 */
function assertMethodsPresent(instance, methodNames, groupLabel) {
  const typeName = instance.constructor ? instance.constructor.name : 'EufyPlatform';
  for (const methodName of methodNames) {
    if (typeof Reflect.get(instance, methodName) !== 'function') {
      throw new TypeError(typeName + ' missing ' + groupLabel + ' method: ' + methodName);
    }
  }
}

/**
 * Stub-free abstract base class for Eufy platform adapters.
 * Defines zero throwing prototype stubs so TypeScript `@implements` checks catch missing methods
 * statically, and verifies core plus capability-gated methods once during construction.
 */
class EufyPlatform {
  /**
   * @param {EufyPlatformCapabilities} capabilities - Frozen capability flags declared by the subclass.
   */
  constructor(capabilities) {
    if (new.target === EufyPlatform) {
      throw new TypeError('EufyPlatform is abstract and cannot be instantiated directly');
    }
    assertValidCapabilities(capabilities);
    /** @type {EufyPlatformCapabilities} */
    this.capabilities = capabilities;
    assertMethodsPresent(this, CORE_PLATFORM_METHODS, 'core');
    for (const {flag, methods} of CAPABILITY_METHOD_GATES) {
      if (capabilities[flag]) {
        assertMethodsPresent(this, methods, flag);
      }
    }
  }

  /**
   * Returns the frozen capability flags declared by this platform adapter.
   *
   * @returns {EufyPlatformCapabilities}
   */
  getCapabilities() {
    return this.capabilities;
  }
}

module.exports = {
  EUFY_ERROR_CODES,
  CONNECTIVITY_STATES,
  CORE_PLATFORM_METHODS,
  STREAM_CONTROL_METHODS,
  RTSP_CONTROL_METHODS,
  RECORDING_SOURCE_METHODS,
  TELEMETRY_CONTROL_METHODS,
  PTZ_DIRECTIONS,
  PTZ_CONTROL_METHODS,
  EufyPlatform,
};
