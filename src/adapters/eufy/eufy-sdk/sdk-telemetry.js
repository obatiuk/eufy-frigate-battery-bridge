// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * ha-eufy-sdk-bridge 0.8.0 telemetry property normalization, tracked property set, trigger delegation,
 * hybrid direct-RTSP write protection, property refresh, and device inventory syncing.
 */
'use strict';

const {sleep} = require('../../../infra/config/constants');
const {log} = require('../../../infra/logger');
const {unwrapProperty} = require('../../../domain/telemetry');
const {EUFY_ERROR_CODES} = require('../contract');
const {
  OK_SDK_ACTION_RESULT,
  isPlainSdkObject,
  mapSdkErrorCode,
  extractSdkOutcomeDetail,
  toSdkActionResult,
  mapSdkEventToTrigger,
} = require('./sdk-protocol');
const {syncSdkPtzCapabilities} = require('./sdk-ptz');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../contract").EufyActionResult} EufyActionResult */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */
/** @typedef {import("./sdk-ptz").SdkCallerPort} SdkCallerPort */

/**
 * @typedef {Readonly<{
 *   name: string,
 *   value: unknown,
 * }>} SdkPropertyWrite
 */
/**
 * @typedef {{
 *   allowCardRebuild?: boolean,
 *   fullSync?: boolean,
 *   isRtspSyncBlocked?: boolean,
 *   onRegisterStation?: (stationSn: unknown) => void,
 *   onStopDecoder?: (cam: Camera) => void,
 *   onStartRtspDecoder?: (cam: Camera) => void,
 *   onEnsureRtspEnabled?: (cam: Camera, enabled: boolean) => void,
 *   onOfflineStop?: (cam: Camera) => void,
 *   onOnlineResume?: (cam: Camera) => void,
 *   onRenderCards?: (cam: Camera) => void,
 *   onPushFrame?: (cam: Camera) => void,
 *   onStopEncoder?: (cam: Camera) => void,
 *   onSeedOfflineSnapshot?: (cam: Camera) => void,
 * }} SdkTelemetrySyncOptions
 */
/**
 * @typedef {Readonly<{
 *   ok: true,
 *   matchedCount: number,
 * }> | Readonly<{
 *   ok: false,
 *   errorCode: EufyErrorCode,
 *   detail: string,
 *   matchedCount: number,
 * }>} SdkInventoryResult
 */

const RTSP_STREAM_PROP = 'rtspStream';
const SDK_RTSP_URL_RPC_TIMEOUT_MS = 15000;
const STOPPED_BY_GUARD_DETAIL = 'stopped_by_guard';
const SKIPPED_CONTAINER_KEYS = Object.freeze(new Set(['properties', 'props', 'decodedState', 'decodedProperties']));
const SDK_TRACKED_PROPERTY_NAMES = Object.freeze(
  new Set([
    'state',
    'battery',
    'batteryLevel',
    'charging',
    'chargingStatus',
    'batteryIsCharging',
    'powerSource',
    'wifiSignalLevel',
    'wifiRssi',
    'temperature',
    'batteryTemperature',
    RTSP_STREAM_PROP,
    'rtspStreamUrl',
    'rtspUrl',
    'light',
    'streamingQuality',
    'videoStreamingQuality',
    'powerWorkingMode',
    'workingMode',
    'recordDuration',
    'recordAutoStop',
    'systemVersion',
    'motionDetection',
    'soundDetection',
    'cryingDetection',
    'p2pReachable',
    'stationSn',
    'stationSerialNumber',
  ])
);

/** @type {EufyActionResult} */
const HYBRID_RTSP_WRITE_BLOCKED_RESULT = Object.freeze({
  ok: false,
  errorCode: EUFY_ERROR_CODES.NOT_SUPPORTED,
  detail: 'refusing to write rtspStream on hybrid direct RTSP camera',
  permanentRejection: true,
});
/** @type {EufyActionResult} */
const STOPPED_BY_GUARD_RESULT = Object.freeze({
  ok: false,
  errorCode: EUFY_ERROR_CODES.CLOSED,
  detail: STOPPED_BY_GUARD_DETAIL,
});
/** @type {EufyActionResult} */
const DIRECT_RTSP_UNSUPPORTED_RESULT = Object.freeze({
  ok: false,
  errorCode: EUFY_ERROR_CODES.NOT_SUPPORTED,
  detail: 'direct RTSP camera does not use SDK RTSP start',
  permanentRejection: true,
});

/**
 * Returns true when `propName` is a telemetry property tracked by the `eufy-sdk` adapter.
 *
 * @param {string} propName - Property name from `propertyChanged`.
 * @returns {boolean}
 */
function isSdkTrackedPropertyEvent(propName) {
  return SDK_TRACKED_PROPERTY_NAMES.has(String(propName || ''));
}

/**
 * Resolves a `ha-eufy-sdk-bridge` detection event name to its canonical trigger event string, or `''`.
 *
 * @param {unknown} eventName - Event name from an inbound WS event frame.
 * @returns {string}
 */
function resolveSdkEventTrigger(eventName) {
  return mapSdkEventToTrigger(eventName);
}

/**
 * Copies own properties of `src` into `dest`, unwrapping `{value}` envelopes when present
 * and skipping nested container bags (`props`, `properties`, `decodedState`, `decodedProperties`,
 * and object-shaped `state`).
 *
 * @param {Record<string, unknown>} dest - Normalized target object.
 * @param {Record<string, unknown>} src - Source property dictionary.
 */
function copyUnwrappedProperties(dest, src) {
  for (const [key, value] of Object.entries(src)) {
    if (SKIPPED_CONTAINER_KEYS.has(key) || (key === 'state' && isPlainSdkObject(value))) {
      continue;
    }
    dest[key] = unwrapProperty(value);
  }
}

/**
 * Unwraps nested `state`/`properties`/`props` bags and `{value}` envelopes from a
 * `ha-eufy-sdk-bridge` device or property payload, mapping verified aliases without fabricating
 * missing properties or guessing `powerSourceInfo` enum values.
 *
 * @param {unknown} rawDeviceOrProps - Raw device record or property dictionary.
 * @returns {Record<string, unknown>}
 */
function normalizeSdkDeviceProperties(rawDeviceOrProps) {
  if (!isPlainSdkObject(rawDeviceOrProps)) {
    return {};
  }
  /** @type {Record<string, unknown>} */
  const normalized = {};
  copyUnwrappedProperties(normalized, rawDeviceOrProps);
  if (isPlainSdkObject(rawDeviceOrProps.state)) {
    copyUnwrappedProperties(normalized, rawDeviceOrProps.state);
  }
  if (isPlainSdkObject(rawDeviceOrProps.props)) {
    copyUnwrappedProperties(normalized, rawDeviceOrProps.props);
  }
  if (isPlainSdkObject(rawDeviceOrProps.properties)) {
    copyUnwrappedProperties(normalized, rawDeviceOrProps.properties);
  }
  if (normalized.stationSerialNumber === undefined && normalized.stationSn !== undefined) {
    normalized.stationSerialNumber = normalized.stationSn;
  }
  if (normalized.rtspStreamUrl === undefined && normalized.rtspUrl !== undefined) {
    normalized.rtspStreamUrl = normalized.rtspUrl;
  }
  if (normalized.batteryIsCharging === undefined && typeof normalized.charging === 'boolean') {
    normalized.batteryIsCharging = normalized.charging;
  }
  if (normalized.videoStreamingQuality === undefined && normalized.streamingQuality !== undefined) {
    normalized.videoStreamingQuality = normalized.streamingQuality;
  }
  if (normalized.softwareVersion === undefined && normalized.systemVersion !== undefined) {
    normalized.softwareVersion = normalized.systemVersion;
  }
  if (normalized.powerWorkingMode === undefined && normalized.workingMode !== undefined) {
    normalized.powerWorkingMode = normalized.workingMode;
  }
  if (normalized.recordingClipLength === undefined && normalized.recordDuration !== undefined) {
    normalized.recordingClipLength = normalized.recordDuration;
  }
  if (normalized.recordingEndClipMotionStops === undefined && normalized.recordAutoStop !== undefined) {
    normalized.recordingEndClipMotionStops = normalized.recordAutoStop;
  }
  return normalized;
}

/**
 * Writes a single device property via `device.set`.
 * Never writes `rtspStream` on hybrid direct `rtsp_url` + `serial` cameras.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {SdkPropertyWrite} prop - Property write descriptor `{name, value}`.
 * @returns {Promise<EufyActionResult>}
 */
async function setSdkCameraProperty(session, cam, prop) {
  if (!isPlainSdkObject(prop)) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid property write payload',
    });
  }
  const propName = typeof prop.name === 'string' ? prop.name.trim() : '';
  const serial = cam.getSerial();
  if (!propName || !serial) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'missing property name or camera serial',
    });
  }
  if (propName === RTSP_STREAM_PROP && cam.isRtspDirect()) {
    log.warn(cam, 'refusing to write rtspStream on hybrid direct RTSP camera');
    return HYBRID_RTSP_WRITE_BLOCKED_RESULT;
  }
  const res = await session.call('device.set', {sn: serial, name: propName, value: prop.value});
  return toSdkActionResult(res, {permanentInvalidValue: true});
}

/**
 * Returns true when `rawProps` contains PTZ capability or preset list metadata.
 *
 * @param {Record<string, unknown>} rawProps - Raw device or property payload.
 * @returns {boolean}
 */
function hasPtzCapabilityMetadata(rawProps) {
  return Array.isArray(rawProps.capabilities) || Object.hasOwn(rawProps, 'presets') || Object.hasOwn(rawProps, 'slots');
}

/**
 * Emits any info/warn/debug log message produced by `cam.applyTelemetryProperties()`.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{ logLevel: string, logMsg: string }} outcome - Telemetry application outcome.
 */
function emitTelemetryOutcomeLog(cam, outcome) {
  switch (outcome.logLevel) {
    case 'warn':
      log.warn(cam, outcome.logMsg);
      break;
    case 'info':
      log.info(cam, outcome.logMsg);
      break;
    case 'debug':
      log.debug(cam, outcome.logMsg);
      break;
    default:
      break;
  }
}

/**
 * Applies discovered station/RTSP metadata and delegates optional `rtspStream` sync requests.
 *
 * @param {Camera} cam - Non-direct Camera instance.
 * @param {Record<string, unknown>} normalized - Normalized SDK property dictionary.
 * @param {SdkTelemetrySyncOptions} opts - Optional sync callbacks and flags.
 */
function syncDiscoveredRtspState(cam, normalized, opts) {
  const stationSn = normalized.stationSerialNumber;
  const rtspUrlProp = normalized.rtspStreamUrl;
  const rtspStreamProp = normalized.rtspStream;
  if (typeof opts.onRegisterStation === 'function') {
    opts.onRegisterStation(stationSn);
  }
  if (cam.updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp)) {
    log.info(cam, 'discovered HomeBase RTSP URL (' + cam.getMaskedRtspUrl() + ')');
    const session = cam.getSession();
    if (
      session.isActiveRtsp() &&
      !session.isEstablishedRtsp() &&
      session.hasDecoderProcess() &&
      typeof opts.onStopDecoder === 'function'
    ) {
      opts.onStopDecoder(cam);
    }
    if (cam.canSpawnRtspDecoder() && typeof opts.onStartRtspDecoder === 'function') {
      opts.onStartRtspDecoder(cam);
    }
  }
  if (opts.isRtspSyncBlocked || typeof opts.onEnsureRtspEnabled !== 'function') {
    return;
  }
  if (cam.shouldEnableRtspProperty(rtspStreamProp)) {
    opts.onEnsureRtspEnabled(cam, true);
  } else if (cam.shouldDisableRtspProperty(rtspStreamProp)) {
    opts.onEnsureRtspEnabled(cam, false);
  }
}

/**
 * Routes offline/online encoder and card callbacks after applying telemetry properties.
 *
 * @param {Camera} cam - Non-direct Camera instance.
 * @param {ReturnType<Camera['applyTelemetryProperties']>} outcome - Telemetry application outcome.
 * @param {SdkTelemetrySyncOptions} opts - Optional sync callbacks.
 */
function routeTelemetryCallbacks(cam, outcome, opts) {
  const telemetry = cam.getTelemetry();
  const session = cam.getSession();
  if (telemetry.isDeviceOffline()) {
    if (session.isActive() && typeof opts.onOfflineStop === 'function') {
      opts.onOfflineStop(cam);
      return;
    }
    if (!outcome.hadInitialTelemetry) {
      if (outcome.shouldRebuildCard && cam.hasOfflineSnapshotToSeed() && typeof opts.onRenderCards === 'function') {
        opts.onRenderCards(cam);
      }
      if (typeof opts.onSeedOfflineSnapshot === 'function') {
        opts.onSeedOfflineSnapshot(cam);
      }
      return;
    }
    if (!cam.isSeedingOfflineSnapshot() && typeof opts.onStopEncoder === 'function') {
      opts.onStopEncoder(cam);
    }
    return;
  }
  if (outcome.shouldRebuildCard) {
    if (typeof opts.onRenderCards === 'function') {
      opts.onRenderCards(cam);
    }
    if (!session.isBackfillPlayback() && typeof opts.onPushFrame === 'function') {
      opts.onPushFrame(cam);
    }
  }
  if (
    (cam.shouldResumeOfflineEncoder() || !cam.getFrames().hasEncoderProcess()) &&
    typeof opts.onOnlineResume === 'function'
  ) {
    opts.onOnlineResume(cam);
  }
}

/**
 * Applies `ha-eufy-sdk-bridge` device or property updates to `cam`.
 * Hybrid direct `rtsp_url` + `serial` cameras only sync PTZ capabilities and return immediately.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {unknown} rawProps - Device descriptor or property dictionary.
 * @param {SdkTelemetrySyncOptions} [options={}] - Sync options and optional callbacks.
 */
function applySdkDeviceProperties(cam, rawProps, options = {}) {
  if (!isPlainSdkObject(rawProps)) {
    return;
  }
  if (hasPtzCapabilityMetadata(rawProps)) {
    syncSdkPtzCapabilities(cam, rawProps);
  }
  if (cam.isRtspDirect()) {
    return;
  }
  const normalized = normalizeSdkDeviceProperties(rawProps);
  const fullSync = Boolean(options.fullSync);
  if (
    fullSync ||
    'stationSerialNumber' in normalized ||
    'rtspStreamUrl' in normalized ||
    RTSP_STREAM_PROP in normalized
  ) {
    syncDiscoveredRtspState(cam, normalized, options);
  }
  const outcome = cam.applyTelemetryProperties(normalized, Boolean(options.allowCardRebuild));
  emitTelemetryOutcomeLog(cam, outcome);
  routeTelemetryCallbacks(cam, outcome, options);
}

/**
 * Queries `device.state` for `cam` and applies the full normalized device snapshot.
 * Unwraps `res.response.device` when returned by `ha-eufy-sdk-bridge 0.8.0`, falling back to
 * flat device objects for compatibility.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {SdkTelemetrySyncOptions} [options={}] - Sync options and optional callbacks.
 * @returns {Promise<EufyActionResult>}
 */
async function refreshSdkCameraProperties(session, cam, options = {}) {
  const res = await session.call('device.state', {sn: cam.getSerial()});
  if (!res || !res.ok) {
    const detail = extractSdkOutcomeDetail(res);
    const errorCode = res && res.errorCode ? res.errorCode : mapSdkErrorCode(detail);
    log.debug(cam, 'SDK device.state failed: ' + detail);
    return Object.freeze({ok: false, errorCode, detail});
  }
  const payload =
    isPlainSdkObject(res.response) && isPlainSdkObject(res.response.device) ? res.response.device : res.response;
  applySdkDeviceProperties(cam, payload, {...options, fullSync: true});
  return OK_SDK_ACTION_RESULT;
}

/**
 * Queries `devices.list` and applies full telemetry/capabilities only for serials present in `bySerial`.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Map<string, Camera>} bySerial - Configured cameras keyed by hardware serial.
 * @param {SdkTelemetrySyncOptions} [options={}] - Sync options and optional callbacks.
 * @returns {Promise<SdkInventoryResult>}
 */
async function fetchSdkDevicesInventory(session, bySerial, options = {}) {
  const res = await session.call('devices.list');
  if (!res || !res.ok) {
    const detail = extractSdkOutcomeDetail(res);
    const errorCode = res && res.errorCode ? res.errorCode : mapSdkErrorCode(detail);
    return Object.freeze({ok: false, errorCode, detail, matchedCount: 0});
  }
  const devices = isPlainSdkObject(res.response) && Array.isArray(res.response.devices) ? res.response.devices : [];
  let matchedCount = 0;
  for (const dev of devices) {
    if (!isPlainSdkObject(dev)) {
      continue;
    }
    const sn = typeof dev.sn === 'string' ? dev.sn.trim() : '';
    if (!sn) {
      continue;
    }
    const cam = bySerial.get(sn);
    if (!cam) {
      continue;
    }
    applySdkDeviceProperties(cam, dev, {...options, fullSync: true});
    matchedCount += 1;
  }
  return Object.freeze({ok: true, matchedCount});
}

/**
 * Calls `device.rtspUrl` on non-direct cameras missing an RTSP URL (or when `forceRefresh` is set)
 * and applies the masked URL via `applySdkDeviceProperties`, honoring attempt currency guards.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {{
 *   attempt?: import("../../../domain/camera/stream-session").SessionAttempt|null,
 *   syncOptions?: SdkTelemetrySyncOptions,
 *   forceRefresh?: boolean,
 *   requireAttempt?: boolean,
 * }} [opts={}] - Attempt guard and refresh options.
 * @returns {Promise<EufyActionResult>}
 */
async function fetchAndApplySdkRtspUrl(session, cam, opts = {}) {
  if (cam.isRtspDirect()) {
    return DIRECT_RTSP_UNSUPPORTED_RESULT;
  }
  const attempt = opts.attempt || null;
  const requireAttempt = opts.requireAttempt !== false;
  if (requireAttempt && (!attempt || !attempt.isCurrent())) {
    return STOPPED_BY_GUARD_RESULT;
  }
  if (!opts.forceRefresh && cam.getRtspUrl()) {
    return OK_SDK_ACTION_RESULT;
  }
  const res = await session.call('device.rtspUrl', {sn: cam.getSerial()}, {timeoutMs: SDK_RTSP_URL_RPC_TIMEOUT_MS});
  if (attempt && !attempt.isCurrent()) {
    return STOPPED_BY_GUARD_RESULT;
  }
  const rtspUrl =
    res && res.ok && isPlainSdkObject(res.response) && typeof res.response.rtspUrl === 'string'
      ? res.response.rtspUrl.trim()
      : '';
  if (rtspUrl) {
    applySdkDeviceProperties(cam, {rtspStreamUrl: rtspUrl}, opts.syncOptions);
    if (cam.getRtspUrl()) {
      return OK_SDK_ACTION_RESULT;
    }
  }
  if (!res || !res.ok) {
    return toSdkActionResult(res);
  }
  return Object.freeze({
    ok: false,
    errorCode: EUFY_ERROR_CODES.FAILED,
    detail: 'RTSP URL not reported by ha-eufy-sdk-bridge',
  });
}

/**
 * Returns a per-wake-wave identifier separating initial wakes and mid-session re-wakes.
 *
 * @param {Camera} cam - Target Camera instance.
 * @returns {string}
 */
function getRtspCycleWaveKey(cam) {
  const session = cam.getSession();
  return session.getId() + ':' + session.getRewakeCount();
}

/**
 * Returns true if `rtspStream` already completed a successful cycle for `cam`'s current wake wave.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {Map<string, string>|undefined} cycleWaveBySerial - Wave latch map keyed by camera serial.
 * @returns {boolean}
 */
function hasCycledSdkRtspForWave(cam, cycleWaveBySerial) {
  const serial = cam.getSerial();
  return serial && cycleWaveBySerial ? cycleWaveBySerial.get(serial) === getRtspCycleWaveKey(cam) : false;
}

/**
 * Cycles `rtspStream` (`false -> true`) with a settle pause, deduplicating per serial and always
 * re-enabling `rtspStream: true` in `finally` while connected so a cancelled wake never strands it off.
 * When `cycleWaveBySerial` is provided, latches the current wake wave and clears it if the cycle fails.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {{
 *   togglePromisesBySerial: Map<string, Promise<EufyActionResult>>,
 *   cycleWaveBySerial?: Map<string, string>,
 *   settleMs: number,
 *   attempt: import("../../../domain/camera/stream-session").SessionAttempt|null,
 *   isReady: () => boolean,
 *   isShuttingDown: () => boolean,
 *   setRtspEnabled: (cam: Camera, enabled: boolean) => Promise<EufyActionResult>,
 *   syncOptions?: SdkTelemetrySyncOptions,
 * }} opts - Toggle dependencies and guards.
 * @returns {Promise<EufyActionResult>}
 */
async function cycleSdkRtspStreamProperty(session, cam, opts) {
  const serial = cam.getSerial();
  if (cam.isRtspDirect()) {
    return DIRECT_RTSP_UNSUPPORTED_RESULT;
  }
  if (!serial || !opts.isReady() || opts.isShuttingDown()) {
    return opts.attempt && !opts.attempt.isCurrent() ? STOPPED_BY_GUARD_RESULT : OK_SDK_ACTION_RESULT;
  }
  const existing = opts.togglePromisesBySerial.get(serial);
  if (existing) {
    return existing;
  }
  const waveMap = opts.cycleWaveBySerial;
  const waveKey = waveMap ? getRtspCycleWaveKey(cam) : '';
  if (waveMap && waveMap.get(serial) === waveKey) {
    return OK_SDK_ACTION_RESULT;
  }
  if (waveMap) {
    waveMap.set(serial, waveKey);
  }
  const run = (async () => {
    await opts.setRtspEnabled(cam, false);
    /** @type {EufyActionResult} */
    let enableRes = OK_SDK_ACTION_RESULT;
    try {
      await sleep(opts.settleMs);
    } finally {
      if (opts.isReady()) {
        enableRes = await opts.setRtspEnabled(cam, true);
      }
    }
    const canRefresh =
      opts.isReady() &&
      !opts.isShuttingDown() &&
      (!opts.attempt || opts.attempt.isCurrent()) &&
      !cam.getSession().isEstablishedRtsp();
    if (!canRefresh) {
      return opts.attempt && !opts.attempt.isCurrent() ? STOPPED_BY_GUARD_RESULT : enableRes;
    }
    return fetchAndApplySdkRtspUrl(session, cam, {
      attempt: opts.attempt,
      syncOptions: opts.syncOptions,
      forceRefresh: true,
      requireAttempt: Boolean(opts.attempt),
    });
  })();
  opts.togglePromisesBySerial.set(serial, run);
  let cycleOk = false;
  try {
    const res = await run;
    cycleOk = res.ok;
    return res;
  } finally {
    if (opts.togglePromisesBySerial.get(serial) === run) {
      opts.togglePromisesBySerial.delete(serial);
    }
    if (!cycleOk && waveMap && waveMap.get(serial) === waveKey) {
      waveMap.delete(serial);
    }
  }
}

/**
 * Starts a HomeBase RTSP pull on `ha-eufy-sdk-bridge`: cycles `rtspStream` (`false -> true`) and
 * refreshes `device.rtspUrl` on attempt 0 of each wake wave when ready (`RT-96`), otherwise calls
 * `fetchAndApplySdkRtspUrl` (forcing refresh on retries).
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {{
 *   attempt: import("../../../domain/camera/stream-session").SessionAttempt,
 *   cycleWaveBySerial: Map<string, string>,
 *   isReady: () => boolean,
 *   isShuttingDown: () => boolean,
 *   cycleRtsp: (cam: Camera, attempt: import("../../../domain/camera/stream-session").SessionAttempt) =>
 *     Promise<EufyActionResult>,
 *   syncOptions?: SdkTelemetrySyncOptions,
 * }} opts - Wake guards and toggle delegate.
 * @returns {Promise<EufyActionResult>}
 */
function startSdkRtspStream(session, cam, opts) {
  const camSession = cam.getSession();
  if (
    !cam.isRtspDirect() &&
    opts.attempt &&
    opts.attempt.isCurrent() &&
    camSession.isFirstWakeAttempt() &&
    !camSession.isEstablishedRtsp() &&
    opts.isReady() &&
    !opts.isShuttingDown() &&
    !hasCycledSdkRtspForWave(cam, opts.cycleWaveBySerial)
  ) {
    return opts.cycleRtsp(cam, opts.attempt);
  }
  return fetchAndApplySdkRtspUrl(session, cam, {
    attempt: opts.attempt,
    syncOptions: opts.syncOptions,
    forceRefresh: !camSession.isFirstWakeAttempt(),
  });
}

/**
 * Awaits any in-flight `rtspStream` toggle, cycles `rtspStream` (`false -> true`) on retry 1 when
 * the current wake wave has not already completed a cycle, and otherwise refreshes missing URLs.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {{
 *   attempt: import("../../../domain/camera/stream-session").SessionAttempt,
 *   cycleWaveBySerial: Map<string, string>,
 *   isReady: () => boolean,
 *   isShuttingDown: () => boolean,
 *   awaitPendingRtspToggle: (cam: Camera) => Promise<void>,
 *   cycleRtsp: (cam: Camera, attempt: import("../../../domain/camera/stream-session").SessionAttempt) =>
 *     Promise<EufyActionResult>,
 *   ensureRtspUrlFromRefresh: (
 *     cam: Camera,
 *     attempt: import("../../../domain/camera/stream-session").SessionAttempt
 *   ) => Promise<void>,
 * }} opts - Wake preparation dependencies.
 * @returns {Promise<void>}
 */
async function prepareSdkRtspWake(cam, opts) {
  if (cam.isRtspDirect() || !opts.attempt || !opts.attempt.isCurrent()) {
    return;
  }
  await opts.awaitPendingRtspToggle(cam);
  const session = cam.getSession();
  if (!opts.attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  if (
    session.getRestartCount() === 1 &&
    opts.isReady() &&
    !opts.isShuttingDown() &&
    !hasCycledSdkRtspForWave(cam, opts.cycleWaveBySerial)
  ) {
    log.debug(cam, 'RTSP stream stalled without video on retry, cycling rtspStream (false -> true)');
    await opts.cycleRtsp(cam, opts.attempt);
    return;
  }
  await opts.ensureRtspUrlFromRefresh(cam, opts.attempt);
}

module.exports = {
  SDK_TRACKED_PROPERTY_NAMES,
  isSdkTrackedPropertyEvent,
  resolveSdkEventTrigger,
  normalizeSdkDeviceProperties,
  setSdkCameraProperty,
  applySdkDeviceProperties,
  refreshSdkCameraProperties,
  fetchSdkDevicesInventory,
  fetchAndApplySdkRtspUrl,
  cycleSdkRtspStreamProperty,
  startSdkRtspStream,
  prepareSdkRtspWake,
};
