// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * ha-eufy-sdk-bridge 0.8.0 platform adapter implementing the stub-free EufyPlatform contract,
 * delegating wire transport, telemetry normalization, hybrid RTSP guards, and fast-ACK PTZ controls.
 */
'use strict';

const {AUDIO} = require('../../../infra/config');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {ERROR_RTSP_WAKE_TIMEOUT_INITIATOR} = require('../../../domain/camera/states');
const {EUFY_ERROR_CODES, EufyPlatform} = require('../contract');
const {
  OK_SDK_ACTION_RESULT,
  isPlainSdkObject,
  mapSdkErrorCode,
  extractSdkOutcomeDetail,
  toSdkActionResult,
} = require('./sdk-protocol');
const {EufySdkSession} = require('./sdk-transport');
const {
  sniffAnnexBVideoCodec,
  openSdkVideoStream,
  openSdkAudioStream,
  openSdkRecordingDownload,
} = require('./sdk-media');
const {startDemuxedSdkRecordingDownload} = require('./sdk-mp4-demux');
const {
  sdkPtzListPresets,
  sdkPtzMove,
  sdkPtzGotoPreset,
  sdkPtzSavePreset,
  sdkPtzDeletePreset,
  sdkPtzCalibrate,
} = require('./sdk-ptz');
const {
  isSdkTrackedPropertyEvent,
  resolveSdkEventTrigger,
  setSdkCameraProperty,
  applySdkDeviceProperties,
  refreshSdkCameraProperties,
  fetchSdkDevicesInventory,
  fetchAndApplySdkRtspUrl,
  cycleSdkRtspStreamProperty,
  startSdkRtspStream,
  prepareSdkRtspWake,
} = require('./sdk-telemetry');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../../../domain/camera/stream-session").SessionAttempt} SessionAttempt */
/** @typedef {import("../../../infra/upstream-health").UpstreamHealthCamera} UpstreamHealthCamera */
/** @typedef {import("../contract").DevicePropertySyncOptions} DevicePropertySyncOptions */
/** @typedef {import("../contract").EufyActionResult} EufyActionResult */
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
/** @typedef {import("./sdk-media").SdkStreamFetchLike} SdkStreamFetchLike */
/** @typedef {import("./sdk-ptz").SdkPresetListResult} SdkPresetListResult */
/** @typedef {import("./sdk-telemetry").SdkTelemetrySyncOptions} SdkTelemetrySyncOptions */
/** @typedef {import("./sdk-transport").SdkFetchLike} SdkFetchLike */
/** @typedef {import("./sdk-transport").SdkSocketConstructor} SdkSocketConstructor */

/**
 * @typedef {{
 *   session?: EufySdkSession,
 *   wsUrl?: string,
 *   httpBaseUrl?: string,
 *   cams?: Camera[],
 *   bySerial?: Map<string, Camera>,
 *   isShuttingDown?: () => boolean,
 *   WebSocket?: SdkSocketConstructor,
 *   fetch?: SdkFetchLike,
 *   audioEnabled?: boolean,
 *   rtspToggleSettleMs?: number,
 *   syncOptions?: SdkTelemetrySyncOptions,
 *   onTriggerEvent?: (cam: Camera, trigger: string, payload: Record<string, unknown>) => void,
 *   onPtzNotify?: (cam: Camera, payload: Record<string, unknown>) => void,
 *   onClose?: (retrySecs: number) => void,
 *   onVideoChunk?: (cam: Camera, chunk: Uint8Array, metadata: { videoCodec: string }) => void,
 *   onAudioChunk?: (cam: Camera, chunk: Uint8Array) => void,
 *   onLivestreamStopped?: (cam: Camera) => void,
 *   onDatabaseQueryResult?: (event: Record<string, unknown>) => void,
 *   onDownloadStarted?: (cam: Camera, record: RecordingRecord) => void,
 *   onDownloadVideoChunk?: (
 *     cam: Camera,
 *     chunk: Uint8Array,
 *     record: RecordingRecord,
 *     metadata: { videoCodec: 'H264'|'H265' }
 *   ) => void,
 *   onDownloadAudioChunk?: (cam: Camera, chunk: Uint8Array, record: RecordingRecord) => void,
 *   onDownloadChunk?: (cam: Camera, chunk: Uint8Array, record: RecordingRecord) => void,
 *   onDownloadFinished?: (cam: Camera, record: RecordingRecord) => void,
 *   onDownloadError?: (cam: Camera, err: unknown, record: RecordingRecord) => void,
 * }} EufySdkPlatformOptions
 */

const RTSP_STREAM_PROP = 'rtspStream';
const DEFAULT_RTSP_TOGGLE_SETTLE_MS = 500;
const SPOTLIGHT_PROP = 'light';
const STOPPED_BY_GUARD_DETAIL = 'stopped_by_guard';
const SDK_RECORDINGS_EVENT_NAME = 'sdk_recordings';
const NOT_RUNNING_ERROR_REGEX = /not[_ ]?running/i;
const HEVC_HINT_REGEX = /265|hevc/i;
const H264_HINT_REGEX = /264|avc/i;
const DEFAULT_SHUTTING_DOWN_FN = () => false;

/**
 * Normalizes an optional codec hint string from `stream.start` into `'H264'`, `'H265'`, or `''`.
 *
 * @param {Record<string, unknown>|null|undefined} response - Raw `stream.start` response.
 * @returns {'H264'|'H265'|''}
 */
function resolveStartCodecHint(response) {
  if (!isPlainSdkObject(response)) {
    return '';
  }
  const raw =
    typeof response.videoCodec === 'string'
      ? response.videoCodec
      : typeof response.codec === 'string'
        ? response.codec
        : '';
  if (HEVC_HINT_REGEX.test(raw)) {
    return 'H265';
  }
  return H264_HINT_REGEX.test(raw) ? 'H264' : '';
}

/** @type {Readonly<Record<string, unknown>>} */
const EMPTY_OBJECT = Object.freeze({});
/** @type {readonly RecordingQueryMatch[]} */
const EMPTY_RECORDING_MATCHES = Object.freeze([]);
/** @type {EufyActionResult} */
const STOPPED_BY_GUARD_RESULT = Object.freeze({
  ok: false,
  errorCode: EUFY_ERROR_CODES.CLOSED,
  detail: STOPPED_BY_GUARD_DETAIL,
});

/** @type {EufyPlatformCapabilities} */
const EUFY_SDK_CAPABILITIES = Object.freeze({
  // Enabled against local patched ha-eufy-sdk-bridge exposing device.rtspUrl.
  supportsRtsp: true,
  supportsBackfillQuery: true,
  supportsSpotlightControl: true,
  supportsPowerModeSync: false,
  supportsStreamingQualitySync: false,
  supportsStationRecycle: false,
  supportsFaceRecognition: false,
  supportsVersionCheck: false,
  supportsPtzControl: true,
});

const EVENT_SERIAL_KEYS = Object.freeze(['sn', 'serialNumber', 'deviceSn', 'device_sn']);

/**
 * Extracts a trimmed device serial number from an inbound `ha-eufy-sdk-bridge` event payload.
 *
 * @param {Record<string, unknown>} payload - Event payload object.
 * @returns {string}
 */
function extractEventSerial(payload) {
  for (const key of EVENT_SERIAL_KEYS) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * Builds a serial lookup map from `cams` when caller did not supply an explicit `bySerial` Map.
 *
 * @param {readonly Camera[]} cams - Configured cameras list.
 * @param {Map<string, Camera>|undefined} provided - Optional explicit map.
 * @returns {Map<string, Camera>}
 */
function resolveBySerialMap(cams, provided) {
  if (provided instanceof Map) {
    return provided;
  }
  /** @type {Map<string, Camera>} */
  const map = new Map();
  for (const cam of cams) {
    const serial = cam.getSerial();
    if (serial) {
      map.set(serial, cam);
    }
  }
  return map;
}

/**
 * `ha-eufy-sdk-bridge 0.8.0` platform adapter implementing `EufyPlatform` without module-level singletons.
 *
 * @implements {EufyPlatformPort}
 * @implements {StreamControl}
 * @implements {RtspControl}
 * @implements {RecordingSource}
 * @implements {TelemetryControl}
 */
class EufySdkPlatform extends EufyPlatform {
  /**
   * @param {EufySdkPlatformOptions} [opts={}] - Explicit transport endpoints, cameras, hooks, and test doubles.
   */
  constructor(opts = {}) {
    super(EUFY_SDK_CAPABILITIES);
    /** @type {Camera[]} */
    this._cams = Array.isArray(opts.cams) ? opts.cams : [];
    /** @type {Map<string, Camera>} */
    this._bySerial = resolveBySerialMap(this._cams, opts.bySerial);
    /** @type {() => boolean} */
    this._isShuttingDownFn = typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : DEFAULT_SHUTTING_DOWN_FN;
    /** @type {boolean} */
    this._cloudDriverOffline = false;
    /** @type {Promise<void>|null} */
    this._telemetryRefreshInFlight = null;
    /** @type {((cam: Camera, trigger: string, payload: Record<string, unknown>) => void)|null} */
    this._onTriggerEvent = typeof opts.onTriggerEvent === 'function' ? opts.onTriggerEvent : null;
    /** @type {((cam: Camera, payload: Record<string, unknown>) => void)|null} */
    this._onPtzNotify = typeof opts.onPtzNotify === 'function' ? opts.onPtzNotify : null;
    /** @type {((retrySecs: number) => void)|null} */
    this._onClose = typeof opts.onClose === 'function' ? opts.onClose : null;
    /** @type {SdkStreamFetchLike|undefined} */
    this._fetch = typeof opts.fetch === 'function' ? /** @type {SdkStreamFetchLike} */ (opts.fetch) : undefined;
    /** @type {boolean} */
    this._audioEnabled = typeof opts.audioEnabled === 'boolean' ? opts.audioEnabled : AUDIO;
    /** @type {number} */
    this._rtspToggleSettleMs =
      typeof opts.rtspToggleSettleMs === 'number' && opts.rtspToggleSettleMs >= 0
        ? opts.rtspToggleSettleMs
        : DEFAULT_RTSP_TOGGLE_SETTLE_MS;
    /** @type {((cam: Camera, chunk: Uint8Array, metadata: { videoCodec: string }) => void)|null} */
    this._onVideoChunk = typeof opts.onVideoChunk === 'function' ? opts.onVideoChunk : null;
    /** @type {((cam: Camera, chunk: Uint8Array) => void)|null} */
    this._onAudioChunk = typeof opts.onAudioChunk === 'function' ? opts.onAudioChunk : null;
    /** @type {((cam: Camera) => void)|null} */
    this._onLivestreamStopped = typeof opts.onLivestreamStopped === 'function' ? opts.onLivestreamStopped : null;
    /** @type {((event: Record<string, unknown>) => void)|null} */
    this._onDatabaseQueryResult = typeof opts.onDatabaseQueryResult === 'function' ? opts.onDatabaseQueryResult : null;
    this._onDownloadStarted = typeof opts.onDownloadStarted === 'function' ? opts.onDownloadStarted : null;
    this._onDownloadVideoChunk = typeof opts.onDownloadVideoChunk === 'function' ? opts.onDownloadVideoChunk : null;
    this._onDownloadAudioChunk = typeof opts.onDownloadAudioChunk === 'function' ? opts.onDownloadAudioChunk : null;
    /** @type {((cam: Camera, chunk: Uint8Array, record: RecordingRecord) => void)|null} */
    this._onDownloadChunk = typeof opts.onDownloadChunk === 'function' ? opts.onDownloadChunk : null;
    /** @type {((cam: Camera, record: RecordingRecord) => void)|null} */
    this._onDownloadFinished = typeof opts.onDownloadFinished === 'function' ? opts.onDownloadFinished : null;
    /** @type {((cam: Camera, err: unknown, record: RecordingRecord) => void)|null} */
    this._onDownloadError = typeof opts.onDownloadError === 'function' ? opts.onDownloadError : null;
    /** @type {Map<string, { cancelVideo: () => void, cancelAudio: () => void, superseded: boolean, codec: string }>} */
    this._activeLiveStreams = new Map();
    /** @type {Map<string, { cancel: () => void, done: Promise<void>, superseded: boolean }>} */
    this._activeDownloads = new Map();
    /** @type {Map<string, boolean>} */
    this._lastRtspEnabledBySerial = new Map();
    /** @type {Map<string, string>} */
    this._lastRtspCycleWaveBySerial = new Map();
    /** @type {Map<string, Promise<EufyActionResult>>} */
    this._rtspTogglePromisesBySerial = new Map();
    /** @type {SdkTelemetrySyncOptions} */
    this._syncOptions = this._buildSyncOptions(opts.syncOptions);
    /** @type {EufySdkSession} */
    this._session =
      opts.session ||
      new EufySdkSession({
        wsUrl: opts.wsUrl,
        httpBaseUrl: opts.httpBaseUrl,
        cams: this._cams,
        bySerial: /** @type {Map<string, UpstreamHealthCamera>} */ (/** @type {unknown} */ (this._bySerial)),
        isShuttingDown: this._isShuttingDownFn,
        WebSocket: opts.WebSocket,
        fetch: opts.fetch,
        onHello: () => this._triggerBackgroundTelemetryRefresh('hello'),
        onEvent: (eventName, payload) => this.handleSdkEvent(eventName, payload),
        onClose: (retrySecs) => this._invokeOnClose(retrySecs),
      });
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
   * @param {number} settleMs - Required post-connect settle window in milliseconds.
   * @returns {boolean}
   */
  isSettledForEvents(now, settleMs) {
    return this._session.isSettledForEvents(now, settleMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} readyDelayMs - Required post-connect delay before startup probes.
   * @returns {boolean}
   */
  canRunStartupProbeNow(now, readyDelayMs) {
    return this._session.canRunStartupProbeNow(now, readyDelayMs);
  }

  /** @returns {boolean} */
  isCloudDriverOffline() {
    return this._cloudDriverOffline;
  }

  /**
   * @param {string} propName - Property name from `propertyChanged`.
   * @returns {boolean}
   */
  isTrackedPropertyEvent(propName) {
    return isSdkTrackedPropertyEvent(propName);
  }

  /** @returns {EufySdkSession} */
  getSession() {
    return this._session;
  }

  /** @returns {Promise<void>} */
  async start() {
    this._session.connect();
  }

  /** @returns {Promise<void>} */
  async stop() {
    this._cancelAllActiveStreams();
    this._lastRtspEnabledBySerial.clear();
    this._lastRtspCycleWaveBySerial.clear();
    this._rtspTogglePromisesBySerial.clear();
    this._session.stop();
  }

  /**
   * Starts a live stream via `stream.start`, then opens companion `/stream/<sn>` and optional
   * `/audio/<sn>` HTTP streams when chunk consumers are attached. Rolls back with `stream.stop`
   * if preempted mid-flight or if `/stream/<sn>` fails to open.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<EufyActionResult>}
   */
  async startLiveStream(cam, attempt) {
    if (!attempt || !attempt.isCurrent()) {
      return STOPPED_BY_GUARD_RESULT;
    }
    const serial = cam.getSerial();
    this._cancelLiveStreamForSerial(serial);
    cam.getSession().markP2pStreamReady(Date.now());
    const res = await this._session.call('stream.start', {sn: serial});
    if (!attempt.isCurrent()) {
      if (res && res.ok) {
        await this._bestEffortStreamStop(cam, 'preemption');
      }
      return STOPPED_BY_GUARD_RESULT;
    }
    if (!res || !res.ok) {
      return toSdkActionResult(res);
    }
    if (!this._onVideoChunk) {
      return OK_SDK_ACTION_RESULT;
    }
    return this._openLiveMediaStreams(cam, attempt, resolveStartCodecHint(res.response));
  }

  /**
   * Cancels active live HTTP video/audio streams for `cam` and sends `stream.stop`,
   * logging benign `closed` / `not_running` responses at debug.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} _reason - Diagnostic stop reason.
   * @returns {Promise<EufyActionResult>}
   */
  async stopLiveStream(cam, _reason) {
    const serial = cam.getSerial();
    this._cancelLiveStreamForSerial(serial);
    const res = await this._session.call('stream.stop', {sn: serial});
    if (!res || !res.ok) {
      const detail = extractSdkOutcomeDetail(res);
      const errorCode = res && res.errorCode ? res.errorCode : mapSdkErrorCode(detail);
      if (errorCode === EUFY_ERROR_CODES.CLOSED || NOT_RUNNING_ERROR_REGEX.test(detail)) {
        log.debug(cam, 'ignoring expected stream.stop error: ' + detail);
      }
    }
    return toSdkActionResult(res);
  }

  /**
   * No-op on `ha-eufy-sdk-bridge`, which manages station P2P retry recovery internally.
   *
   * @param {Camera} _cam - Unused Camera instance.
   * @param {SessionAttempt} _attempt - Unused wake attempt.
   * @returns {Promise<void>}
   */
  async prepareP2pRetry(_cam, _attempt) {}

  /**
   * Resolves a HomeBase RTSP URL via `device.rtspUrl` without touching `rtspStream` on hybrid direct cameras.
   * Cycles `rtspStream` (`false -> true`) and refreshes `device.rtspUrl` on attempt 0 of each wake wave when
   * connected, avoiding a 10s retry stall on `ha-eufy-sdk-bridge` (`RT-96`).
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<EufyActionResult>}
   */
  async startRtspStream(cam, attempt) {
    if (!cam.isRtspDirect()) {
      await this._awaitPendingRtspToggle(cam);
    }
    return startSdkRtspStream(this._session, cam, {
      attempt,
      cycleWaveBySerial: this._lastRtspCycleWaveBySerial,
      isReady: () => this._session.isReady(),
      isShuttingDown: this._isShuttingDownFn,
      cycleRtsp: (c, a) => this._cycleRtspStreamProperty(c, a, true),
      syncOptions: this._syncOptions,
    });
  }

  /**
   * Never disables `rtspStream` on normal stop per `R-31`; on `error/rtsp-wake-timeout`, cycles
   * `rtspStream` (`false -> true`) and refreshes `device.rtspUrl` to unstick HomeBase RTSP.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} reason - Initiator or stop reason.
   * @returns {Promise<EufyActionResult>}
   */
  async stopRtspStream(cam, reason) {
    if (
      reason === ERROR_RTSP_WAKE_TIMEOUT_INITIATOR &&
      !cam.isRtspDirect() &&
      this._session.isReady() &&
      !this._isShuttingDownFn()
    ) {
      this._lastRtspCycleWaveBySerial.delete(cam.getSerial());
      await this._cycleRtspStreamProperty(cam, null, false);
    }
    return OK_SDK_ACTION_RESULT;
  }

  /**
   * Writes `rtspStream` via `setSdkCameraProperty`, preserving the hybrid direct-RTSP refusal invariant.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {boolean} enabled - Target `rtspStream` flag.
   * @returns {Promise<EufyActionResult>}
   */
  async setRtspEnabled(cam, enabled) {
    const target = Boolean(enabled);
    const res = await setSdkCameraProperty(this._session, cam, {name: RTSP_STREAM_PROP, value: target});
    const serial = cam.getSerial();
    if (serial && !cam.isRtspDirect()) {
      if (res.ok || res.permanentRejection) {
        this._lastRtspEnabledBySerial.set(serial, target);
      } else if (this._lastRtspEnabledBySerial.get(serial) === target) {
        this._lastRtspEnabledBySerial.delete(serial);
      }
    }
    return res;
  }

  /**
   * Queries `GET /recordings/<sn>` on `ha-eufy-sdk-bridge` and forwards a synthetic `sdk_recordings`
   * event to `onDatabaseQueryResult`. Does not pre-filter by `range`; live `entry.start` values are
   * ISO 8601 UTC strings matched downstream by clip timestamp.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {RecordingQueryRange} range - Local YYYYMMDD date range window.
   * @param {boolean} includeLatest - Whether latest-info query was requested.
   * @returns {Promise<EufyActionResult>}
   */
  async queryRecordings(cam, range, includeLatest) {
    const serial = cam.getSerial();
    const res = await this._session.fetchRecordings(serial);
    if (!res.ok) {
      const errorDetail = res.error || res.errorCode || 'failed';
      log.warn(cam, 'ha-eufy-sdk-bridge /recordings query failed (' + errorDetail + ')');
      return Object.freeze({ok: false, errorCode: res.errorCode, detail: res.error});
    }
    this._invokeOnDatabaseQueryResult(cam, {
      event: SDK_RECORDINGS_EVENT_NAME,
      serialNumber: serial,
      range,
      includeLatest,
      records: res.records,
    });
    return OK_SDK_ACTION_RESULT;
  }

  /**
   * Parses a synthetic `sdk_recordings` event into the canonical `ParsedRecordingQueryEvent` shape.
   *
   * @param {unknown} event - Synthetic recordings event object.
   * @returns {ParsedRecordingQueryEvent}
   */
  parseDatabaseQueryEvent(event) {
    if (!isPlainSdkObject(event)) {
      return Object.freeze({eventLog: 'received SDK recordings (invalid)', matches: EMPTY_RECORDING_MATCHES});
    }
    const serialNumber = typeof event.serialNumber === 'string' ? event.serialNumber.trim() : '';
    const rawRecords = Array.isArray(event.records) ? event.records : [];
    /** @type {RecordingQueryMatch[]} */
    const matches = [];
    if (serialNumber) {
      for (const item of rawRecords) {
        if (!isPlainSdkObject(item) || typeof item.storagePath !== 'string' || !item.storagePath.trim()) {
          continue;
        }
        const record = Object.freeze({
          storagePath: item.storagePath.trim(),
          cipherId: typeof item.cipherId === 'number' && Number.isFinite(item.cipherId) ? item.cipherId : 0,
          clipMs: typeof item.clipMs === 'number' && Number.isFinite(item.clipMs) ? item.clipMs : 0,
        });
        matches.push(Object.freeze({serialNumber, record}));
      }
    }
    const frozenMatches = matches.length > 0 ? Object.freeze(matches) : EMPTY_RECORDING_MATCHES;
    const eventLog = 'received SDK recordings (' + (serialNumber || 'camera') + ', records=' + matches.length + ')';
    return Object.freeze({eventLog, matches: frozenMatches});
  }

  /**
   * Streams `GET /recording/<sn>/<name>` in the background, cancelling any prior active download
   * for `cam`'s serial and guarding callbacks/cleanup by handle identity.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {RecordingRecord} record - Target recording descriptor.
   * @returns {Promise<EufyActionResult>}
   */
  async startDownload(cam, record) {
    const serial = cam.getSerial();
    this._cancelDownloadForSerial(serial);
    const storagePath = isPlainSdkObject(record) && typeof record.storagePath === 'string' ? record.storagePath : '';
    const cipherId =
      isPlainSdkObject(record) && typeof record.cipherId === 'number' && Number.isSafeInteger(record.cipherId)
        ? record.cipherId
        : undefined;
    const slot = {
      superseded: false,
      cancel: () => {
        slot.superseded = true;
      },
      done: Promise.resolve(),
    };
    if (serial) {
      this._activeDownloads.set(serial, slot);
    }
    const isActiveSlot = () => !slot.superseded && (!serial || this._activeDownloads.get(serial) === slot);
    const clearSlot = () => {
      if (serial && this._activeDownloads.get(serial) === slot) this._activeDownloads.delete(serial);
    };
    const streamRes = this._onDownloadVideoChunk
      ? await startDemuxedSdkRecordingDownload({
          httpBaseUrl: this._session.getHttpBaseUrl(),
          serial,
          storagePath,
          cipherId,
          audioEnabled: this._audioEnabled,
          fetch: this._fetch,
          isActiveSlot,
          onStarted: () => this._safeCall(cam, 'onDownloadStarted', () => this._onDownloadStarted?.(cam, record)),
          onVideoChunk: (chunk, meta) =>
            this._safeCall(cam, 'onDownloadVideoChunk', () => this._onDownloadVideoChunk?.(cam, chunk, record, meta)),
          onAudioChunk: this._onDownloadAudioChunk
            ? (chunk) =>
                this._safeCall(cam, 'onDownloadAudioChunk', () => this._onDownloadAudioChunk?.(cam, chunk, record))
            : undefined,
          onFinished: () => this._invokeDownloadFinished(cam, record),
          onError: (err) => this._invokeDownloadError(cam, err, record),
          onSettled: clearSlot,
        })
      : await openSdkRecordingDownload(
          this._session.getHttpBaseUrl(),
          {serial, storagePath, ...(cipherId !== undefined ? {cipherId} : {})},
          {
            fetch: this._fetch,
            onChunk: (chunk) => {
              if (isActiveSlot() && this._onDownloadChunk) this._invokeDownloadChunk(cam, chunk, record);
            },
            onComplete: () => {
              if (isActiveSlot() && this._onDownloadFinished) this._invokeDownloadFinished(cam, record);
            },
            onError: (err) => {
              if (isActiveSlot() && this._onDownloadError) this._invokeDownloadError(cam, err, record);
            },
          }
        );
    if (!streamRes.ok) {
      clearSlot();
      return Object.freeze({ok: false, errorCode: streamRes.errorCode, detail: streamRes.error});
    }
    if (!isActiveSlot()) {
      streamRes.cancel();
      return STOPPED_BY_GUARD_RESULT;
    }
    slot.cancel = () => {
      slot.superseded = true;
      streamRes.cancel();
    };
    slot.done = streamRes.done;
    void streamRes.done.finally(() => {
      if (serial && this._activeDownloads.get(serial) === slot) {
        this._activeDownloads.delete(serial);
      }
    });
    return OK_SDK_ACTION_RESULT;
  }

  /**
   * Cancels any active HTTP recording download for `cam`, returning `{ok: true}` when idle too.
   *
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<EufyActionResult>}
   */
  async cancelDownload(cam) {
    const done = this._cancelDownloadForSerial(cam.getSerial());
    if (done) {
      await done;
    }
    return OK_SDK_ACTION_RESULT;
  }

  /**
   * Awaits any in-flight `rtspStream` toggle, cycles `rtspStream` (`false -> true`) on retry 1
   * to recover a dropped/stalled HomeBase RTSP stream, and otherwise refreshes missing URLs.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<void>}
   */
  prepareRtspWake(cam, attempt) {
    return prepareSdkRtspWake(cam, {
      attempt,
      cycleWaveBySerial: this._lastRtspCycleWaveBySerial,
      isReady: () => this._session.isReady(),
      isShuttingDown: this._isShuttingDownFn,
      awaitPendingRtspToggle: (c) => this._awaitPendingRtspToggle(c),
      cycleRtsp: (c, a) => this._cycleRtspStreamProperty(c, a, true),
      ensureRtspUrlFromRefresh: (c, a) => this._ensureRtspUrlFromRefresh(c, a),
    });
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<void>}
   */
  ensureRtspUrl(cam, attempt) {
    return this._ensureRtspUrlFromRefresh(cam, attempt);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<void>}
   */
  async refreshMissingRtspUrl(cam, attempt) {
    await fetchAndApplySdkRtspUrl(this._session, cam, {attempt, syncOptions: this._syncOptions});
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<void>}
   */
  async refreshCameraProperties(cam) {
    await refreshSdkCameraProperties(this._session, cam, this._syncOptions);
  }

  /**
   * Coalesces concurrent `devices.list` refreshes and marks initial telemetry loaded on success.
   *
   * @param {boolean} _forceRefresh - Unused on `ha-eufy-sdk-bridge`.
   * @returns {Promise<void>}
   */
  refreshAllTelemetry(_forceRefresh) {
    if (this._telemetryRefreshInFlight) {
      return this._telemetryRefreshInFlight;
    }
    /** @type {Promise<void>|null} */
    let promise = null;
    promise = (async () => {
      try {
        const res = await fetchSdkDevicesInventory(this._session, this._bySerial, this._syncOptions);
        if (res.ok) {
          this._session.markInitialTelemetryLoaded();
        } else {
          log.debug('bridge', 'ha-eufy-sdk-bridge devices.list failed: ' + res.detail);
        }
      } finally {
        if (this._telemetryRefreshInFlight === promise) {
          this._telemetryRefreshInFlight = null;
        }
      }
    })();
    this._telemetryRefreshInFlight = promise;
    return promise;
  }

  /**
   * @param {string} propName - Event or detection property name.
   * @returns {string}
   */
  resolvePropertyTriggerEvent(propName) {
    return resolveSdkEventTrigger(propName);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Record<string, unknown>} props - Device or property payload.
   * @param {DevicePropertySyncOptions} [options] - Optional per-call sync options.
   */
  applyDeviceProperties(cam, props, options) {
    const merged = options ? {...this._syncOptions, ...options} : this._syncOptions;
    applySdkDeviceProperties(cam, props, merged);
  }

  noteCloudDriverConnected() {
    this._cloudDriverOffline = false;
  }

  noteCloudDriverDisconnected() {
    this._cloudDriverOffline = true;
  }

  /**
   * Face recognition name forwarding is not yet verified on `ha-eufy-sdk-bridge 0.8.0`.
   *
   * @param {Record<string, unknown>} _event - Unused event payload.
   * @returns {string}
   */
  extractRecognizedPerson(_event) {
    return '';
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {boolean} enabled - Target spotlight state.
   * @returns {Promise<EufyActionResult>}
   */
  setSpotlightEnabled(cam, enabled) {
    return setSdkCameraProperty(this._session, cam, {name: SPOTLIGHT_PROP, value: Boolean(enabled)});
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {string} direction - Canonical `PTZ_DIRECTIONS` string.
   * @returns {Promise<EufyActionResult>}
   */
  ptzMove(cam, direction) {
    return sdkPtzMove(this._session, cam, {direction});
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token (`0..9` or virtual token).
   * @returns {Promise<EufyActionResult>}
   */
  ptzGotoPreset(cam, token) {
    return sdkPtzGotoPreset(this._session, cam, token);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token.
   * @returns {Promise<EufyActionResult>}
   */
  ptzSavePreset(cam, token) {
    return sdkPtzSavePreset(this._session, cam, token);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {string} token - Preset token.
   * @returns {Promise<EufyActionResult>}
   */
  ptzDeletePreset(cam, token) {
    return sdkPtzDeletePreset(this._session, cam, token);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<EufyActionResult>}
   */
  ptzCalibrate(cam) {
    return sdkPtzCalibrate(this._session, cam);
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<SdkPresetListResult>}
   */
  listPtzPresets(cam) {
    return sdkPtzListPresets(this._session, cam);
  }

  /**
   * Routes inbound `ha-eufy-sdk-bridge` WS events to telemetry refreshes, property patches, PTZ, and triggers.
   *
   * @param {string} eventName - Event name from the WS frame.
   * @param {unknown} payload - Raw event payload object.
   */
  handleSdkEvent(eventName, payload) {
    const safePayload = isPlainSdkObject(payload) ? payload : /** @type {Record<string, unknown>} */ (EMPTY_OBJECT);
    if (eventName === 'ready') {
      this._triggerBackgroundTelemetryRefresh('ready');
      return;
    }
    const serial = extractEventSerial(safePayload);
    const cam = serial ? this._bySerial.get(serial) : undefined;
    if (!cam) {
      return;
    }
    if (eventName === 'propertyChanged') {
      const propName = typeof safePayload.name === 'string' ? safePayload.name.trim() : '';
      if (propName) {
        if (propName === RTSP_STREAM_PROP && typeof safePayload.value === 'boolean') {
          this._lastRtspEnabledBySerial.set(serial, safePayload.value);
        }
        this.applyDeviceProperties(cam, {[propName]: safePayload.value}, {fullSync: false});
      }
      return;
    }
    if (eventName === 'batteryLevel') {
      const rawLevel = safePayload.battery ?? safePayload.level ?? safePayload.value;
      if (typeof rawLevel === 'number' && Number.isFinite(rawLevel)) {
        this.applyDeviceProperties(cam, {battery: rawLevel}, {fullSync: false});
      }
      return;
    }
    if (eventName === 'ptzNotify') {
      this._invokeOnPtzNotify(cam, safePayload);
      return;
    }
    const trigger = resolveSdkEventTrigger(eventName);
    if (trigger) {
      this._invokeOnTriggerEvent(cam, trigger, safePayload);
    }
  }

  /**
   * Builds default telemetry sync options with safe `setRtspEnabled` delegation.
   *
   * @param {SdkTelemetrySyncOptions|undefined} overrides - Caller-supplied sync options.
   * @returns {SdkTelemetrySyncOptions}
   */
  _buildSyncOptions(overrides) {
    /** @type {SdkTelemetrySyncOptions} */
    const defaults = {
      onEnsureRtspEnabled: (cam, enabled) => {
        if (cam.isRtspDirect()) {
          return;
        }
        const serial = cam.getSerial();
        if (serial && this._rtspTogglePromisesBySerial.has(serial)) {
          return;
        }
        const target = Boolean(enabled);
        if (serial && this._lastRtspEnabledBySerial.get(serial) === target) {
          return;
        }
        if (serial) {
          this._lastRtspEnabledBySerial.set(serial, target);
        }
        void this.setRtspEnabled(cam, target).catch((err) => {
          if (serial && this._lastRtspEnabledBySerial.get(serial) === target) {
            this._lastRtspEnabledBySerial.delete(serial);
          }
          log.debug(cam, 'SDK rtspStream sync failed: ' + formatErrorMessage(err));
        });
      },
    };
    return overrides ? {...defaults, ...overrides} : defaults;
  }

  /**
   * Sends a non-throwing `stream.stop` rollback when a start fails or is preempted.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} reason - Rollback reason label.
   */
  async _bestEffortStreamStop(cam, reason) {
    try {
      await this._session.call('stream.stop', {sn: cam.getSerial()});
    } catch (err) {
      log.debug(cam, 'best-effort stream.stop after ' + reason + ' failed: ' + formatErrorMessage(err));
    }
  }

  /**
   * Opens `/stream/<sn>` and optional `/audio/<sn>` byte streams guarded by slot identity.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @param {string} initialCodec - Optional codec hint from `stream.start`.
   * @returns {Promise<EufyActionResult>}
   */
  async _openLiveMediaStreams(cam, attempt, initialCodec) {
    const serial = cam.getSerial();
    const slot = {
      superseded: false,
      codec: initialCodec,
      cancelVideo: () => {
        slot.superseded = true;
      },
      cancelAudio: () => {},
    };
    if (serial) {
      this._activeLiveStreams.set(serial, slot);
    }
    const isActiveSlot = () => !slot.superseded && (!serial || this._activeLiveStreams.get(serial) === slot);
    const finishFromRemote = () => {
      if (!isActiveSlot()) {
        return;
      }
      slot.superseded = true;
      if (serial && this._activeLiveStreams.get(serial) === slot) {
        this._activeLiveStreams.delete(serial);
      }
      slot.cancelAudio();
      this._invokeOnLivestreamStopped(cam);
    };
    const videoRes = await openSdkVideoStream(this._session.getHttpBaseUrl(), serial, {
      fetch: this._fetch,
      onChunk: (chunk) => {
        if (!isActiveSlot()) {
          return;
        }
        if (!slot.codec) {
          slot.codec = sniffAnnexBVideoCodec(chunk);
        }
        if (slot.codec) {
          this._invokeVideoChunk(cam, chunk, {videoCodec: slot.codec});
        }
      },
      onComplete: finishFromRemote,
      onError: (err) => {
        log.debug(cam, 'ha-eufy-sdk-bridge video stream error: ' + formatErrorMessage(err));
        finishFromRemote();
      },
    });
    if (!videoRes.ok) {
      if (serial && this._activeLiveStreams.get(serial) === slot) {
        this._activeLiveStreams.delete(serial);
      }
      await this._bestEffortStreamStop(cam, 'video stream open failure');
      return Object.freeze({ok: false, errorCode: videoRes.errorCode, detail: videoRes.error});
    }
    if (!isActiveSlot() || !attempt.isCurrent()) {
      slot.superseded = true;
      if (serial && this._activeLiveStreams.get(serial) === slot) {
        this._activeLiveStreams.delete(serial);
      }
      videoRes.cancel();
      await this._bestEffortStreamStop(cam, 'preemption');
      return STOPPED_BY_GUARD_RESULT;
    }
    slot.cancelVideo = () => {
      slot.superseded = true;
      videoRes.cancel();
    };
    if (this._audioEnabled && this._onAudioChunk) {
      const audioRes = await openSdkAudioStream(this._session.getHttpBaseUrl(), serial, {
        fetch: this._fetch,
        onChunk: (chunk) => {
          if (isActiveSlot()) {
            this._invokeAudioChunk(cam, chunk);
          }
        },
        onError: (err) => {
          log.debug(cam, 'ha-eufy-sdk-bridge audio stream error (video continuing): ' + formatErrorMessage(err));
        },
      });
      if (!audioRes.ok) {
        log.debug(cam, 'ha-eufy-sdk-bridge audio stream unavailable (video continuing): ' + audioRes.error);
      } else if (!isActiveSlot() || !attempt.isCurrent()) {
        audioRes.cancel();
      } else {
        slot.cancelAudio = audioRes.cancel;
      }
    }
    return OK_SDK_ACTION_RESULT;
  }

  /**
   * Cancels and removes the active live HTTP video/audio stream entry for `serial`, if present.
   *
   * @param {string} serial - Camera hardware serial number.
   */
  _cancelLiveStreamForSerial(serial) {
    if (!serial) {
      return;
    }
    const existing = this._activeLiveStreams.get(serial);
    if (!existing) {
      return;
    }
    this._activeLiveStreams.delete(serial);
    existing.cancelVideo();
    existing.cancelAudio();
  }

  /**
   * Cancels and clears all active live HTTP streams and recording downloads.
   */
  _cancelAllActiveStreams() {
    for (const entry of [...this._activeLiveStreams.values()]) {
      entry.cancelVideo();
      entry.cancelAudio();
    }
    this._activeLiveStreams.clear();
    for (const entry of [...this._activeDownloads.values()]) {
      entry.cancel();
    }
    this._activeDownloads.clear();
  }

  /**
   * Cancels and removes the active download entry for `serial`, if present.
   *
   * @param {string} serial - Camera hardware serial number.
   * @returns {Promise<void>|null}
   */
  _cancelDownloadForSerial(serial) {
    if (!serial) {
      return null;
    }
    const existing = this._activeDownloads.get(serial);
    if (!existing) {
      return null;
    }
    this._activeDownloads.delete(serial);
    existing.cancel();
    return existing.done;
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Record<string, unknown>} event - Synthetic recordings event.
   */
  _invokeOnDatabaseQueryResult(cam, event) {
    const cb = this._onDatabaseQueryResult;
    if (cb) this._safeCall(cam, 'onDatabaseQueryResult', () => cb(event));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Uint8Array} chunk - Downloaded MP4 chunk.
   * @param {RecordingRecord} record - Recording descriptor.
   */
  _invokeDownloadChunk(cam, chunk, record) {
    const cb = this._onDownloadChunk;
    if (cb) this._safeCall(cam, 'onDownloadChunk', () => cb(cam, chunk, record));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {RecordingRecord} record - Recording descriptor.
   */
  _invokeDownloadFinished(cam, record) {
    const cb = this._onDownloadFinished;
    if (cb) this._safeCall(cam, 'onDownloadFinished', () => cb(cam, record));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {unknown} err - Stream error.
   * @param {RecordingRecord} record - Recording descriptor.
   */
  _invokeDownloadError(cam, err, record) {
    const cb = this._onDownloadError;
    if (cb) this._safeCall(cam, 'onDownloadError', () => cb(cam, err, record));
  }

  /**
   * Awaits any in-flight `rtspStream` (`false -> true`) toggle for `cam`.
   *
   * @param {Camera} cam - Target Camera instance.
   * @returns {Promise<void>}
   */
  async _awaitPendingRtspToggle(cam) {
    const serial = cam.getSerial();
    const pending = serial ? this._rtspTogglePromisesBySerial.get(serial) : undefined;
    if (pending) {
      await pending;
    }
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt|null} attempt - Optional active wake attempt currency guard.
   * @param {boolean} [useWaveLatch=false] - Whether to latch the current wake wave on success.
   * @returns {Promise<EufyActionResult>}
   */
  _cycleRtspStreamProperty(cam, attempt, useWaveLatch = false) {
    return cycleSdkRtspStreamProperty(this._session, cam, {
      togglePromisesBySerial: this._rtspTogglePromisesBySerial,
      cycleWaveBySerial: useWaveLatch ? this._lastRtspCycleWaveBySerial : undefined,
      settleMs: this._rtspToggleSettleMs,
      attempt,
      isReady: () => this._session.isReady(),
      isShuttingDown: this._isShuttingDownFn,
      setRtspEnabled: (c, enabled) => this.setRtspEnabled(c, enabled),
      syncOptions: this._syncOptions,
    });
  }

  /**
   * Refreshes camera properties to discover a missing HomeBase RTSP URL on non-direct cameras.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {SessionAttempt} attempt - Active wake attempt currency guard.
   * @returns {Promise<void>}
   */
  async _ensureRtspUrlFromRefresh(cam, attempt) {
    if (cam.isRtspDirect() || !attempt || !attempt.isCurrent() || cam.getRtspUrl()) {
      return;
    }
    await refreshSdkCameraProperties(this._session, cam, this._syncOptions);
  }

  /**
   * Fires a background telemetry inventory refresh without letting rejections escape.
   *
   * @param {string} reason - Event trigger label (`hello` or `ready`).
   */
  _triggerBackgroundTelemetryRefresh(reason) {
    void this.refreshAllTelemetry(false).catch((err) => {
      log.debug('bridge', 'ha-eufy-sdk-bridge ' + reason + ' refresh failed: ' + formatErrorMessage(err));
    });
  }

  /**
   * @param {number} retrySecs - Reconnect delay in seconds.
   */
  _invokeOnClose(retrySecs) {
    this._cancelAllActiveStreams();
    if (!this._onClose) {
      return;
    }
    try {
      this._onClose(retrySecs);
    } catch (err) {
      log.error('bridge', 'ha-eufy-sdk-bridge onClose error: ' + formatErrorMessage(err));
    }
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Uint8Array} chunk - Live Annex-B video chunk.
   * @param {{ videoCodec: string }} metadata - Detected or hinted video codec metadata.
   */
  _invokeVideoChunk(cam, chunk, metadata) {
    const cb = this._onVideoChunk;
    if (cb) this._safeCall(cam, 'onVideoChunk', () => cb(cam, chunk, metadata));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Uint8Array} chunk - Live ADTS AAC audio chunk.
   */
  _invokeAudioChunk(cam, chunk) {
    const cb = this._onAudioChunk;
    if (cb) this._safeCall(cam, 'onAudioChunk', () => cb(cam, chunk));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   */
  _invokeOnLivestreamStopped(cam) {
    const cb = this._onLivestreamStopped;
    if (cb) this._safeCall(cam, 'onLivestreamStopped', () => cb(cam));
  }

  /**
   * Invokes an optional SDK callback while logging thrown errors.
   *
   * @param {Camera} cam - Target Camera instance.
   * @param {string} label - Callback name for diagnostics.
   * @param {() => void} fn - Callback thunk.
   */
  _safeCall(cam, label, fn) {
    try {
      fn();
    } catch (err) {
      log.error(cam, 'ha-eufy-sdk-bridge ' + label + ' error: ' + formatErrorMessage(err));
    }
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {Record<string, unknown>} payload - Event payload.
   */
  _invokeOnPtzNotify(cam, payload) {
    const cb = this._onPtzNotify;
    if (cb) this._safeCall(cam, 'onPtzNotify', () => cb(cam, payload));
  }

  /**
   * @param {Camera} cam - Target Camera instance.
   * @param {string} trigger - Canonical trigger event name.
   * @param {Record<string, unknown>} payload - Event payload.
   */
  _invokeOnTriggerEvent(cam, trigger, payload) {
    const cb = this._onTriggerEvent;
    if (cb) this._safeCall(cam, 'onTriggerEvent', () => cb(cam, trigger, payload));
  }
}

module.exports = {
  EUFY_SDK_CAPABILITIES,
  EufySdkPlatform,
};
