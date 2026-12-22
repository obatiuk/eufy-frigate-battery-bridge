// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * eufy-security-ws platform adapter implementing the stub-free EufyPlatform contract,
 * mapping vendor RPC error codes to EUFY_ERROR_CODES, and exposing camera-centric operations.
 */
'use strict';

const {sleep} = require('../../../infra/config/constants');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {ERROR_RTSP_WAKE_TIMEOUT_INITIATOR} = require('../../../domain/camera/states');
const {validateEufyWsVersion} = require('../../../infra/service-versions');
const {EUFY_ERROR_CODES, EufyPlatform} = require('../contract');
const {
  EufyWsSession,
  eufySession,
  resetEufyWsSession,
  configureEufyClientHooks,
  isWsReady,
  isInitialTelemetryLoaded,
  formatRpcError,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
} = require('./ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  setRtspToggleInFlight,
  waitForRtspStreamEnabled,
  refreshCameraRtspProperties,
  setCameraProperty,
  setCameraPropertyDetailed,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
} = require('./telemetry-sync');
const {
  isStationRecycling,
  updateStationHealth,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  cycleRtspStreamProperty,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  recordStationWakeTimeout,
  scheduleStationReconnect,
  recoverDriverAndStations,
  ensureInitialDriverAndStationsConnected,
} = require('./station-recovery');
const {parseDatabaseQueryEvent: parseRawDatabaseQueryEvent, toRecordingRecord} = require('./recording-parser');
const {ptzMove, ptzGotoPreset, ptzSavePreset, ptzDeletePreset, ptzCalibrate} = require('./ptz-control');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../../../domain/camera/stream-session").SessionAttempt} SessionAttempt */
/** @typedef {import("../contract").DevicePropertySyncOptions} DevicePropertySyncOptions */
/** @typedef {import("../contract").EufyActionResult} EufyActionResult */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */
/** @typedef {import("../contract").EufyPlatformCapabilities} EufyPlatformCapabilities */
/** @typedef {import("../contract").EufyPlatformPort} EufyPlatformPort */
/** @typedef {import("../contract").ParsedRecordingQueryEvent} ParsedRecordingQueryEvent */
/** @typedef {import("../contract").RecordingQueryMatch} RecordingQueryMatch */
/** @typedef {import("../contract").RecordingQueryRange} RecordingQueryRange */
/** @typedef {import("../contract").RecordingRecord} RecordingRecord */
/** @typedef {import("../contract").RecordingSource} RecordingSource */
/** @typedef {import("../contract").RtspControl} RtspControl */
/** @typedef {import("../contract").StreamControl} StreamControl */
/** @typedef {import("../contract").TelemetryControl} TelemetryControl */
/** @typedef {import("./ws-transport").EufyWsEventPayload} EufyWsEventPayload */
/** @typedef {import("./ws-transport").RpcResponse} RpcResponse */

const ALREADY_RUNNING_RESTART_DELAY_MS = 1000;
const RTSP_STOP_SETTLE_MS = 250;
const RTSP_ENABLE_RETRY_SETTLE_MS = 500;
const UNEXPECTED_RTSP_STOP_REASON = 'unexpected-rtsp';
const STOPPED_BY_GUARD_DETAIL = 'stopped_by_guard';

const ALREADY_RUNNING_ERROR_REGEX = /already_running/i;
const EXPECTED_STOP_ERROR_REGEX = /ws_closed|not_running|not_downloading/i;
const EXPECTED_STATION_CONNECT_ERROR_REGEX = /already_connected|ws_closed/i;
const UNRESPONSIVE_WAKE_RPC_REGEX = /^(?:no_reply|station_not_connected)$/i;
const RTSP_PROPERTY_NOT_ENABLED_REGEX =
  /rtsp[_ ]?property[_ ]?not[_ ]?enabled|rtsp.*(?:must be enabled|not[_ ]?enabled)/i;

/** @type {EufyPlatformCapabilities} */
const EUFY_WS_CAPABILITIES = Object.freeze({
  supportsRtsp: true,
  supportsBackfillQuery: true,
  supportsSpotlightControl: true,
  supportsPowerModeSync: true,
  supportsStreamingQualitySync: true,
  supportsStationRecycle: true,
  supportsFaceRecognition: true,
  supportsVersionCheck: true,
  supportsPtzControl: true,
});

/** @type {Readonly<Record<string, EufyErrorCode>>} */
const VENDOR_ERROR_CODE_MAP = Object.freeze({
  ws_closed: EUFY_ERROR_CODES.CLOSED,
  no_reply: EUFY_ERROR_CODES.TIMEOUT,
  already_connected: EUFY_ERROR_CODES.ALREADY_CONNECTED,
  driver_not_connected: EUFY_ERROR_CODES.DRIVER_OFFLINE,
  station_not_connected: EUFY_ERROR_CODES.DRIVER_OFFLINE,
  device_invalid_property_value: EUFY_ERROR_CODES.INVALID_VALUE,
  device_invalid_command_value: EUFY_ERROR_CODES.INVALID_VALUE,
  device_invalid_property: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_command_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_property_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  read_only_property: EUFY_ERROR_CODES.NOT_SUPPORTED,
});

/** @type {EufyActionResult} */
const OK_ACTION_RESULT = Object.freeze({ok: true});

/** @type {readonly RecordingQueryMatch[]} */
const EMPTY_RECORDING_MATCHES = Object.freeze([]);

/**
 * Maps a raw eufy-security-ws RPC error code to a canonical EUFY_ERROR_CODES value.
 *
 * @param {unknown} rawErrorCode - Vendor errorCode string from eufy-security-ws.
 * @returns {EufyErrorCode}
 */
function mapEufyErrorCode(rawErrorCode) {
  const key = typeof rawErrorCode === 'string' ? rawErrorCode.trim().toLowerCase() : '';
  return key && Object.hasOwn(VENDOR_ERROR_CODE_MAP, key) ? VENDOR_ERROR_CODE_MAP[key] : EUFY_ERROR_CODES.FAILED;
}

/**
 * Normalizes a raw eufy-security-ws RPC response into a frozen EufyActionResult.
 *
 * @param {RpcResponse|null|undefined} res - Raw RPC response object.
 * @returns {EufyActionResult}
 */
function toEufyActionResult(res) {
  if (res && res.success) {
    return OK_ACTION_RESULT;
  }
  return Object.freeze({
    ok: false,
    errorCode: mapEufyErrorCode(res ? res.errorCode : ''),
    detail: formatRpcError(res),
  });
}

/**
 * Returns true when a plain property bag object was returned by `device.get_properties`.
 *
 * @param {unknown} value - Candidate properties value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainPropertyBag(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Triggers HomeBase station recovery when a livestream wake RPC fails with no_reply or station_not_connected.
 *
 * @param {string} stationSn - Station serial number.
 * @param {string} cmdLabel - RPC command label for diagnostics.
 * @param {string} [errorCode=''] - Raw error code returned by eufy-security-ws.
 */
function maybeRecoverStationOnWakeRpcFailure(stationSn, cmdLabel, errorCode = '') {
  if (errorCode && UNRESPONSIVE_WAKE_RPC_REGEX.test(errorCode)) {
    void recoverUnresponsiveStation(stationSn, cmdLabel + ' ' + errorCode, true);
  }
}

/**
 * Marks `cam` ready for P2P video packets, sends `device.start_livestream`, and immediately sends
 * `device.stop_livestream` if `attempt` was canceled or preempted while the RPC was in flight.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {SessionAttempt} attempt - Captured P2P session attempt token.
 * @param {{isRetry?: boolean, session?: EufyWsSession}} [opts={}] - Retry and session override options.
 * @returns {Promise<{
 *   preempted: boolean,
 *   stoppedByGuard: boolean,
 *   response: RpcResponse,
 * }>}
 */
async function callStartLivestreamGuarded(cam, attempt, opts = {}) {
  const isRetry = Boolean(opts.isRetry);
  const sessionClient = opts.session || eufySession;
  const serial = cam.getSerial();
  const session = cam.getSession();
  session.markP2pStreamReady(Date.now());
  const response = await sessionClient.call({command: 'device.start_livestream', serialNumber: serial});
  if (!attempt.isCurrent()) {
    if (response.success) {
      const streamDesc = isRetry ? 'restarted stream' : 'newly woken stream';
      const phaseDesc = isRetry ? 'retry' : 'wake';
      log.info(
        cam,
        'stopping ' +
          streamDesc +
          ' because session ' +
          attempt.id +
          ' was preempted/closed during ' +
          phaseDesc +
          ' (initiator=bridge)'
      );
      await sessionClient.call({command: 'device.stop_livestream', serialNumber: serial});
      return {preempted: true, stoppedByGuard: true, response};
    }
    return {preempted: true, stoppedByGuard: false, response};
  }
  return {preempted: false, stoppedByGuard: false, response};
}

/**
 * Sends `device.start_rtsp_livestream` while tracking in-flight RPC timestamps on `cam`'s session.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsSession} sessionClient - Owning EufyWsSession transport.
 * @returns {Promise<RpcResponse>}
 */
async function callStartRtspLivestream(cam, sessionClient) {
  const session = cam.getSession();
  session.markRtspStartCommandSent(Date.now());
  try {
    return await sessionClient.call({command: 'device.start_rtsp_livestream', serialNumber: cam.getSerial()});
  } finally {
    session.markRtspStartCommandSettled(Date.now());
  }
}

/**
 * Re-enables `rtspStream=true`, waits for settle and HomeBase confirmation while suppressing
 * duplicate auto-enables, and retries `device.start_rtsp_livestream` once unless aborted or established.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 * @param {{initialRes: RpcResponse, sessionClient: EufyWsSession, isShuttingDown: () => boolean}} ctx - Retry context.
 * @returns {Promise<RpcResponse|null>} Retry response, or null when aborted.
 */
async function retryRtspStartAfterNotEnabled(cam, attempt, ctx) {
  const {initialRes, sessionClient, isShuttingDown} = ctx;
  const session = cam.getSession();
  const serial = cam.getSerial();
  log.warn(
    cam,
    'device.start_rtsp_livestream rejected (' +
      formatRpcError(initialRes) +
      '), re-enabling rtspStream=true and retrying (session=' +
      attempt.id +
      ')'
  );
  cam.setRtspPropertyChecked(false);
  const shouldAbort = () => !attempt.isCurrent() || session.isEstablishedRtsp() || isShuttingDown();
  setRtspToggleInFlight(serial, true);
  try {
    const reenabled = await setCameraProperty(cam, 'rtspStream', true);
    await sleep(RTSP_ENABLE_RETRY_SETTLE_MS);
    if (shouldAbort()) {
      return null;
    }
    const confirmed = reenabled ? await waitForRtspStreamEnabled(cam, {shouldAbort}) : false;
    cam.setRtspPropertyChecked(Boolean(confirmed && cam.supportsRtspPull()));
  } finally {
    setRtspToggleInFlight(serial, false);
  }
  if (shouldAbort()) {
    return null;
  }
  return callStartRtspLivestream(cam, sessionClient);
}

/**
 * EufyPlatform adapter backed by eufy-security-ws JSON-RPC and HomeBase station recovery.
 *
 * @implements {EufyPlatformPort}
 * @implements {StreamControl}
 * @implements {RtspControl}
 * @implements {RecordingSource}
 * @implements {TelemetryControl}
 */
class EufyWsPlatform extends EufyPlatform {
  /**
   * @param {{
   *   session?: EufyWsSession,
   *   isShuttingDown?: () => boolean,
   * }} [opts={}] - Optional EufyWsSession transport and shutdown predicate overrides.
   */
  constructor(opts = {}) {
    super(EUFY_WS_CAPABILITIES);
    /** @type {EufyWsSession} */
    this._session = opts && opts.session ? opts.session : eufySession;
    /** @type {() => boolean} */
    this._isShuttingDownFn =
      opts && typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : () => this._session.isShuttingDown();
  }

  /** @returns {boolean} */
  isReady() {
    return this._session.isReady();
  }

  /** @returns {boolean} */
  isInitialTelemetryLoaded() {
    return this._session.isInitialTelemetryLoaded();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} settleMs - Post-connect settle window in milliseconds.
   * @returns {boolean}
   */
  isSettledForEvents(now, settleMs) {
    return this._session.isSettledForEvents(now, settleMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} readyDelayMs - Required post-connect startup probe delay in milliseconds.
   * @returns {boolean}
   */
  canRunStartupProbeNow(now, readyDelayMs) {
    return this._session.canRunStartupProbeNow(now, readyDelayMs);
  }

  /** @returns {boolean} */
  isCloudDriverOffline() {
    return this._session.isCloudDriverOffline();
  }

  /**
   * Returns true while the HomeBase station backing `cam` is actively recycling.
   *
   * @param {Camera} cam - Camera domain instance.
   * @returns {boolean}
   */
  isConnectionRecycling(cam) {
    return isStationRecycling(cam.getStationSerial());
  }

  /**
   * Returns true if a Eufy 'property changed' event name is tracked by the bridge.
   *
   * @param {string} propName - Property name from Eufy event.
   * @returns {boolean}
   */
  isTrackedPropertyEvent(propName) {
    return isTrackedPropertyEvent(propName);
  }

  /** @returns {Promise<void>} */
  async start() {
    this._session.connect();
  }

  /** @returns {Promise<void>} */
  async stop() {
    this._session.stop();
  }

  /**
   * Validates the initial eufy-security-ws `version` frame against minimum server version and schema 18.
   *
   * @param {Readonly<Record<string, unknown>>} versionInfo - Parsed version frame.
   * @returns {Readonly<{ok: boolean}>}
   */
  validateVersion(versionInfo) {
    return validateEufyWsVersion(/** @type {Record<string, unknown>} */ (versionInfo));
  }

  /**
   * Starts a P2P livestream with preemption guard and single `already_running` stop/restart recovery.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured P2P session attempt token.
   * @returns {Promise<EufyActionResult>}
   */
  async startLiveStream(cam, attempt) {
    const serial = cam.getSerial();
    const session = cam.getSession();
    let {
      preempted,
      stoppedByGuard,
      response: r,
    } = await callStartLivestreamGuarded(cam, attempt, {
      isRetry: false,
      session: this._session,
    });
    if (preempted) {
      return stoppedByGuard
        ? Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, detail: STOPPED_BY_GUARD_DETAIL})
        : toEufyActionResult(r);
    }

    if (!r.success && ALREADY_RUNNING_ERROR_REGEX.test(r.errorCode || '')) {
      log.warn(
        cam,
        'eufy-security-ws reports stale livestream (errorCode=' +
          formatRpcError(r) +
          '), forcing stop and restart (initiator=bridge/stale-stream, session=' +
          attempt.id +
          ')'
      );
      session.markP2pStreamNotReady();
      await this._session.call({command: 'device.stop_livestream', serialNumber: serial});
      await sleep(ALREADY_RUNNING_RESTART_DELAY_MS);
      if (!attempt.isCurrent()) {
        return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, detail: STOPPED_BY_GUARD_DETAIL});
      }
      ({
        preempted,
        stoppedByGuard,
        response: r,
      } = await callStartLivestreamGuarded(cam, attempt, {
        isRetry: true,
        session: this._session,
      }));
      if (preempted) {
        return stoppedByGuard
          ? Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, detail: STOPPED_BY_GUARD_DETAIL})
          : toEufyActionResult(r);
      }
    }

    if (!r.success) {
      maybeRecoverStationOnWakeRpcFailure(attempt.stationSerial, 'start_livestream', r.errorCode);
    }
    return toEufyActionResult(r);
  }

  /**
   * Stops a P2P livestream and suppresses benign `ws_closed`/`not_running`/`not_downloading` errors at debug level.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} _reason - Diagnostic stop reason.
   * @returns {Promise<EufyActionResult>}
   */
  async stopLiveStream(cam, _reason) {
    const res = await this._session.call({command: 'device.stop_livestream', serialNumber: cam.getSerial()});
    if (!res.success && res.errorCode && !EXPECTED_STOP_ERROR_REGEX.test(res.errorCode)) {
      log.debug(cam, 'device.stop_livestream returned errorCode=' + formatRpcError(res));
    }
    return toEufyActionResult(res);
  }

  /**
   * Ensures HomeBase station connectivity before a P2P livestream retry.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured P2P session attempt token.
   * @returns {Promise<void>}
   */
  prepareP2pRetry(cam, attempt) {
    return ensureStationReadyForP2pRetry(cam, attempt);
  }

  /**
   * Starts a HomeBase RTSP livestream, retrying once if `rtspStream` was disabled on the camera.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
   * @returns {Promise<EufyActionResult>}
   */
  async startRtspStream(cam, attempt) {
    const session = cam.getSession();
    let r = await callStartRtspLivestream(cam, this._session);
    if (
      !r.success &&
      RTSP_PROPERTY_NOT_ENABLED_REGEX.test(formatRpcError(r)) &&
      attempt.isCurrent() &&
      !session.isEstablishedRtsp()
    ) {
      const retryRes = await retryRtspStartAfterNotEnabled(cam, attempt, {
        initialRes: r,
        sessionClient: this._session,
        isShuttingDown: this._isShuttingDownFn,
      });
      if (!retryRes) {
        return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, detail: STOPPED_BY_GUARD_DETAIL});
      }
      r = retryRes;
    }
    if (!r.success && r.errorCode && !ALREADY_RUNNING_ERROR_REGEX.test(r.errorCode)) {
      maybeRecoverStationOnWakeRpcFailure(attempt.stationSerial, 'start_rtsp_livestream', r.errorCode);
    }
    return toEufyActionResult(r);
  }

  /**
   * Runs HomeBase RTSP wake-timeout teardown (`cycleRtspStreamProperty` + property refresh) or stops an unexpected
   * RTSP livestream depending on `reason`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} reason - Initiator or stop reason.
   * @returns {Promise<EufyActionResult>}
   */
  async stopRtspStream(cam, reason) {
    if (reason === UNEXPECTED_RTSP_STOP_REASON) {
      const res = await this._session.call({command: 'device.stop_rtsp_livestream', serialNumber: cam.getSerial()});
      return toEufyActionResult(res);
    }
    if (reason === ERROR_RTSP_WAKE_TIMEOUT_INITIATOR && this._session.isReady() && !this._isShuttingDownFn()) {
      const hadRtspUrl = Boolean(cam.getRtspUrl());
      await cycleRtspStreamProperty(cam);
      if ((hadRtspUrl || !cam.getRtspUrl()) && this._session.isReady() && !this._isShuttingDownFn()) {
        await refreshCameraRtspProperties(cam);
      }
    }
    await sleep(RTSP_STOP_SETTLE_MS);
    return OK_ACTION_RESULT;
  }

  /**
   * Enables or disables the camera's `rtspStream` hardware property via serialized `device.set_property`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {boolean} enabled - Target rtspStream boolean value.
   * @returns {Promise<EufyActionResult>}
   */
  async setRtspEnabled(cam, enabled) {
    const res = await setCameraPropertyDetailed(cam, 'rtspStream', enabled);
    if (res.ok) {
      return OK_ACTION_RESULT;
    }
    return Object.freeze({
      ok: false,
      errorCode: res.permanentRejection ? EUFY_ERROR_CODES.NOT_SUPPORTED : EUFY_ERROR_CODES.FAILED,
      permanentRejection: res.permanentRejection,
    });
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
   * @returns {Promise<void>}
   */
  prepareRtspWake(cam, attempt) {
    return prepareRtspWakeAttempt(cam, attempt);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
   * @returns {Promise<void>}
   */
  ensureRtspUrl(cam, attempt) {
    return ensureRtspUrlAfterWakeStart(cam, attempt);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
   * @returns {Promise<void>}
   */
  refreshMissingRtspUrl(cam, attempt) {
    return refreshMissingRtspUrlOnStart(cam, attempt);
  }

  /**
   * Connects to the HomeBase station resolved from `cam` and dispatches date-range and optional latest-info queries.
   *
   * @param {Camera} cam - Camera requesting backfill recordings.
   * @param {RecordingQueryRange} range - Local YYYYMMDD date range window.
   * @param {boolean} includeLatest - Whether to issue `station.database_query_latest_info`.
   * @returns {Promise<EufyActionResult>}
   */
  async queryRecordings(cam, range, includeLatest) {
    const stationSn = cam.resolveHomeBaseStationSerial(this._session.getCams());
    if (!stationSn) {
      return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.FAILED, detail: 'stationSerial not yet known'});
    }
    const connRes = await this._session.call({command: 'station.connect', serialNumber: stationSn});
    if (!connRes.success && connRes.errorCode && !EXPECTED_STATION_CONNECT_ERROR_REGEX.test(connRes.errorCode)) {
      log.warn(cam, 'station.connect failed before backfill query (errorCode=' + formatRpcError(connRes) + ')');
    }
    const byDateRes = await this._session.call({
      command: 'station.database_query_by_date',
      serialNumber: stationSn,
      serialNumbers: [cam.getSerial()],
      startDate: range.startDate,
      endDate: range.endDate,
    });
    if (!byDateRes.success) {
      log.warn(cam, 'station.database_query_by_date failed (errorCode=' + formatRpcError(byDateRes) + ')');
    }
    if (includeLatest) {
      const latestRes = await this._session.call({
        command: 'station.database_query_latest_info',
        serialNumber: stationSn,
      });
      if (!latestRes.success) {
        log.warn(cam, 'station.database_query_latest_info failed (errorCode=' + formatRpcError(latestRes) + ')');
      }
      if (!byDateRes.success) {
        return toEufyActionResult(byDateRes);
      }
      return toEufyActionResult(latestRes);
    }
    return toEufyActionResult(byDateRes);
  }

  /**
   * Parses a raw eufy-security-ws station database query event into a debug log line and
   * newest-first normalized RecordingRecord matches keyed by camera serial number.
   *
   * @param {unknown} event - Station event payload from eufy-security-ws.
   * @returns {ParsedRecordingQueryEvent}
   */
  parseDatabaseQueryEvent(event) {
    const payload =
      event && typeof event === 'object' && !Array.isArray(event)
        ? /** @type {EufyWsEventPayload} */ (event)
        : /** @type {EufyWsEventPayload} */ ({});
    const {eventLog, candidates} = parseRawDatabaseQueryEvent(payload);
    if (!candidates.length) {
      return Object.freeze({eventLog, matches: EMPTY_RECORDING_MATCHES});
    }
    const matches = Object.freeze(
      candidates.map((cand) => Object.freeze({serialNumber: cand.devSn, record: toRecordingRecord(cand)}))
    );
    return Object.freeze({eventLog, matches});
  }

  /**
   * Starts downloading a canonical RecordingRecord from the HomeBase station.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {RecordingRecord} record - Canonical recording record descriptor.
   * @returns {Promise<EufyActionResult>}
   */
  async startDownload(cam, record) {
    const res = await this._session.call({
      command: 'device.start_download',
      serialNumber: cam.getSerial(),
      path: record.storagePath,
      cipherId: record.cipherId,
    });
    return toEufyActionResult(res);
  }

  /**
   * Cancels an active clip download on `cam`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<EufyActionResult>}
   */
  async cancelDownload(cam) {
    const res = await this._session.call({command: 'device.cancel_download', serialNumber: cam.getSerial()});
    if (!res.success && res.errorCode && !EXPECTED_STOP_ERROR_REGEX.test(res.errorCode)) {
      log.debug(cam, 'device.cancel_download returned errorCode=' + formatRpcError(res));
    }
    return toEufyActionResult(res);
  }

  /**
   * Refreshes device properties for `cam` and applies them without forcing a card rebuild.
   *
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<void>}
   */
  async refreshCameraProperties(cam) {
    try {
      const res = await this._session.call({command: 'device.get_properties', serialNumber: cam.getSerial()});
      const props = res && res.success && res.result ? res.result.properties : null;
      if (isPlainPropertyBag(props)) {
        applyDeviceProperties(cam, props, {allowCardRebuild: false, fullSync: true});
      }
    } catch (err) {
      log.debug(cam, 'post-stop get_properties failed: ' + formatErrorMessage(err));
    }
  }

  /**
   * Refreshes battery, link, and hardware telemetry across all Eufy-managed cameras.
   *
   * @param {boolean} forceRefresh - Whether to force a `driver.poll_refresh` before reading properties.
   * @returns {Promise<void>}
   */
  refreshAllTelemetry(forceRefresh) {
    return fetchAllCameraTelemetry(forceRefresh);
  }

  /**
   * Resolves a Eufy boolean detection property name to its canonical trigger event string.
   *
   * @param {string} propName - Property name from Eufy 'property changed' event.
   * @returns {string}
   */
  resolvePropertyTriggerEvent(propName) {
    return resolvePropertyTriggerEvent(propName);
  }

  /**
   * Applies device telemetry properties from eufy-security-ws to `cam`'s Telemetry domain model.
   *
   * @param {Camera} cam - Camera domain instance.
   * @param {Record<string, unknown>} props - Device properties dictionary.
   * @param {DevicePropertySyncOptions} [options] - Sync options.
   */
  applyDeviceProperties(cam, props, options) {
    applyDeviceProperties(cam, props, options);
  }

  /**
   * Records that the eufy-security-ws cloud driver is connected, clearing offline poll cooldown on recovery.
   */
  noteCloudDriverConnected() {
    noteCloudDriverConnected();
  }

  /**
   * Records that the eufy-security-ws cloud driver is disconnected to suppress unforced cloud polls.
   */
  noteCloudDriverDisconnected() {
    noteCloudDriverDisconnected();
  }

  /**
   * Extracts a recognized person's name from a Eufy event payload when face name forwarding is enabled.
   *
   * @param {Record<string, unknown>} event - Event payload from eufy-security-ws.
   * @returns {string}
   */
  extractRecognizedPerson(event) {
    return extractRecognizedPerson(event);
  }

  /**
   * Controls the camera spotlight (`light`) property via serialized `device.set_property`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {boolean} enabled - Target spotlight state.
   * @returns {Promise<EufyActionResult>}
   */
  async setSpotlightEnabled(cam, enabled) {
    const res = await setCameraPropertyDetailed(cam, 'light', enabled);
    if (res.ok) {
      return OK_ACTION_RESULT;
    }
    return Object.freeze({
      ok: false,
      errorCode: res.permanentRejection ? EUFY_ERROR_CODES.NOT_SUPPORTED : EUFY_ERROR_CODES.FAILED,
      permanentRejection: res.permanentRejection,
    });
  }

  /**
   * Dispatches one discrete Schema 21 `device.pan_and_tilt` step in `direction`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} direction - Canonical `PTZ_DIRECTIONS` string.
   * @returns {Promise<EufyActionResult>}
   */
  ptzMove(cam, direction) {
    return ptzMove(this._session, cam, direction);
  }

  /**
   * Recalls a numeric (`1..8`) or virtual (`calibrate`, `rotate360`) preset position.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token.
   * @returns {Promise<EufyActionResult>}
   */
  ptzGotoPreset(cam, token) {
    return ptzGotoPreset(this._session, cam, token);
  }

  /**
   * Saves the camera's current pan/tilt pose into numeric preset slot `token` (`1..8`).
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token (`1..8`).
   * @returns {Promise<EufyActionResult>}
   */
  ptzSavePreset(cam, token) {
    return ptzSavePreset(this._session, cam, token);
  }

  /**
   * Deletes saved numeric preset slot `token` (`1..8`).
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token (`1..8`).
   * @returns {Promise<EufyActionResult>}
   */
  ptzDeletePreset(cam, token) {
    return ptzDeletePreset(this._session, cam, token);
  }

  /**
   * Runs `device.calibrate` to re-home the camera's pan/tilt mechanism.
   *
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<EufyActionResult>}
   */
  ptzCalibrate(cam) {
    return ptzCalibrate(this._session, cam);
  }

  /**
   * Recovers a disconnected or wedged HomeBase station P2P link resolved from `cam`.
   *
   * @param {Camera} cam - Camera whose station link should be recovered.
   * @param {string} reason - Diagnostic reason.
   * @param {boolean} [forceRecycle=false] - Whether to force `station.disconnect -> station.connect`.
   * @returns {Promise<boolean>}
   */
  recoverConnection(cam, reason, forceRecycle = false) {
    const stationSn = cam.resolveHomeBaseStationSerial(this._session.getCams());
    return recoverUnresponsiveStation(stationSn, reason, forceRecycle);
  }

  /**
   * Records live device/station activity for `cam`'s station, clearing timeout counters and reconnect timers.
   *
   * @param {Camera} cam - Camera domain instance.
   */
  noteActivity(cam) {
    noteStationActivity(cam.getStationSerial());
  }

  /**
   * Records an unresponsive wake timeout on `cam`'s HomeBase station and recycles zombie P2P sessions.
   *
   * @param {Camera} cam - Camera that timed out while waking.
   * @param {string} initiator - Stop initiator string.
   * @returns {Promise<void>}
   */
  recordWakeTimeout(cam, initiator) {
    const stationSn = cam.resolveHomeBaseStationSerial(this._session.getCams());
    return recordStationWakeTimeout(stationSn, initiator);
  }

  /**
   * Fans out HomeBase station connectivity updates to every sibling camera sharing `cam`'s station.
   *
   * @param {Camera} cam - Camera whose station connectivity changed.
   * @param {boolean} connected - Whether the station link is connected.
   */
  onCameraConnectivity(cam, connected) {
    const stationSn = cam.getStationSerial();
    if (!stationSn) {
      return;
    }
    updateStationHealth(stationSn, connected);
  }

  /**
   * Schedules a periodic reconnect check for `cam`'s HomeBase station.
   *
   * @param {Camera} cam - Camera whose station disconnected.
   */
  scheduleReconnect(cam) {
    const stationSn = cam.getStationSerial();
    if (!stationSn) {
      return;
    }
    scheduleStationReconnect(stationSn);
  }
}

eufySession.registerSubsystems(
  {
    onEnsureInitialConnected: ensureInitialDriverAndStationsConnected,
    onFetchAllTelemetry: fetchAllCameraTelemetry,
    onApplyDeviceProperties: (cam, props, allowCardRebuild) =>
      applyDeviceProperties(
        cam,
        props,
        allowCardRebuild === undefined ? undefined : {allowCardRebuild, fullSync: true}
      ),
    onRecoverDriverAndStations: recoverDriverAndStations,
  },
  true
);

const defaultEufyWsPlatform = new EufyWsPlatform({session: eufySession});

module.exports = {
  EUFY_WS_CAPABILITIES,
  EufyWsPlatform,
  defaultEufyWsPlatform,
  mapEufyErrorCode,
  callStartLivestreamGuarded,
  eufySession,
  resetEufyWsSession,
  configureEufyClientHooks,
  isWsReady,
  isInitialTelemetryLoaded,
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  setCameraProperty,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  cycleRtspStreamProperty,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
};
