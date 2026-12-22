// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Immutable CameraConfig domain value object, camera identity normalization,
 * snapshot cache filename formatting, and RTSP URI fragment stripping.
 */
'use strict';

const {formatFileTimestamp} = require('../logger');
const {
  CAMERA_MODES,
  MS_PER_SECOND,
  DEFAULT_MASK_FALLBACK_DETECTOR,
  DEFAULT_MASK_PROBE_INTERVAL_SECS,
  DEFAULT_MASK_SETTLE_SECS,
  DEFAULT_MASK_MISS_THRESHOLD,
  DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS,
  DEFAULT_MASK_DEBUG_OVERLAY,
  DEFAULT_MASK_DEBUG_COLOR,
  DEFAULT_MASK_IR_MODE,
  DEFAULT_MASK_IR_CONFIDENCE_BOOST,
} = require('./constants');
const {DISABLED_DIRECT_PTZ_CONFIG, resolvePtzConfig} = require('./ptz-config');

const URL_SCHEME_DELIM = '://';
const CACHE_SNAPSHOT_INFIX = '_snapshot_';
const CACHE_JPEG_EXT = '.jpg';
const LEGACY_CACHE_PREFIX = 'last_';
const NAME_SERIAL_SEP = '_';
const DOORBELL_SERIAL_PREFIX = 'T8214';
/** @type {MaskTrackingConfig} */
const DEFAULT_DISABLED_MASK_TRACKING = Object.freeze({
  enabled: false,
  detector: null,
  fallbackDetector: /** @type {'none'|'onnx'|'scene_shift'} */ (DEFAULT_MASK_FALLBACK_DETECTOR),
  probeIntervalMs: DEFAULT_MASK_PROBE_INTERVAL_SECS * MS_PER_SECOND,
  settleMs: DEFAULT_MASK_SETTLE_SECS * MS_PER_SECOND,
  missThreshold: DEFAULT_MASK_MISS_THRESHOLD,
  workerIdleUnloadMs: DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS * MS_PER_SECOND,
  debugOverlay: /** @type {'off'|'outline'|'grid'|'full'} */ (DEFAULT_MASK_DEBUG_OVERLAY),
  debugColor: /** @type {'yellow'|'magenta'|'cyan'} */ (DEFAULT_MASK_DEBUG_COLOR),
  irMode: /** @type {'off'|'boost'|'scene_shift'|'hold'} */ (DEFAULT_MASK_IR_MODE),
  irConfidenceBoost: DEFAULT_MASK_IR_CONFIDENCE_BOOST,
});
/** @type {ReadonlyArray<PrivacyMaskConfig>} */
const EMPTY_PRIVACY_MASKS = Object.freeze([]);

/**
 * @typedef {Readonly<{
 *   usesEufyWs: boolean,
 *   supportsApiWake: boolean,
 *   supportsBackfill: boolean,
 *   backfillOnlyOnEvent: boolean,
 *   supportsRtspPull: boolean,
 *   supportsPowerSync: boolean,
 *   supportsTelemetry: boolean,
 *   supportsPrivacyMasks: boolean,
 * }>} CameraCapabilities
 */

/**
 * @typedef {Readonly<{
 *   mode: 'auto'|'rtsp'|'p2p'|'backfill'|'custom',
 *   rtspDirect: boolean,
 *   useRtsp: boolean,
 *   alwaysBackfill: boolean,
 *   backfillDownloads: boolean,
 *   maxMs: number,
 *   viewMaxMs: number,
 *   holdMs: number,
 *   lingerMs: number,
 *   eventSecs: number,
 *   earlySleepMs: number,
 *   offlineGraceMs: number,
 *   lowBatThreshold: number,
 *   criticalBatThreshold: number,
 *   lowBatHoldMs: number,
 *   lowBatWakeOnView: boolean,
 *   letEufyDecideEnd: boolean,
 *   hasExplicitHoldSecs: boolean,
 *   hasExplicitEventSecs: boolean,
 *   hasExplicitEndEarly: boolean,
 * }>} CameraTimersConfig
 */

/**
 * @typedef {Readonly<{
 *   theme: 'glance'|'minimal'|'pebbles'|'hud'|'none',
 *   position: 'center'|'top-left'|'top-center'|'top-right'|'bottom-left'|'bottom-center'|'bottom-right',
 *   sleepScreen: 'snapshot'|'slate'|'black',
 * }>} CardResolvedConfig
 */

/**
 * @typedef {Readonly<{
 *   enabled: boolean,
 *   battery: boolean,
 *   powerSource: boolean,
 *   wifi: boolean,
 *   rssi: boolean,
 *   temperature: boolean,
 *   lastSeen: boolean,
 * }>} TelemetryVisibilityConfig
 */

/**
 * @typedef {Readonly<{
 *   powerMode: 'keep'|'battery'|'surveillance'|'custom'|null,
 *   streamingQuality: 'keep'|'auto'|'low'|'medium'|'high'|'ultra'|number|null,
 *   powerWorkingMode: number|null,
 *   recordingClipLength: number|null,
 *   recordingEndClipMotionStops: boolean|null,
 *   recordingRetriggerInterval: number|null,
 * }>} HardwareRecordingConfig
 */

/**
 * @typedef {Readonly<{
 *   enabled: boolean|null,
 *   detector: 'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null,
 *   fallbackDetector: 'none'|'onnx'|'scene_shift',
 *   probeIntervalMs: number,
 *   settleMs: number,
 *   missThreshold: number,
 *   workerIdleUnloadMs: number,
 *   debugOverlay: 'off'|'outline'|'grid'|'full',
 *   debugColor: 'yellow'|'magenta'|'cyan',
 *   irMode: 'off'|'boost'|'scene_shift'|'hold',
 *   irConfidenceBoost: number,
 * }>} RootMaskTrackingConfig
 */

/**
 * @typedef {Readonly<{
 *   enabled: boolean,
 *   detector: 'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null,
 *   fallbackDetector: 'none'|'onnx'|'scene_shift',
 *   probeIntervalMs: number,
 *   settleMs: number,
 *   missThreshold: number,
 *   workerIdleUnloadMs: number,
 *   debugOverlay: 'off'|'outline'|'grid'|'full',
 *   debugColor: 'yellow'|'magenta'|'cyan',
 *   irMode: 'off'|'boost'|'scene_shift'|'hold',
 *   irConfidenceBoost: number,
 * }>} MaskTrackingConfig
 */

/** @typedef {ReadonlyArray<readonly [number, number]>} NormalizedPolygon */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   target: string,
 *   detector: 'static'|'scene_shift'|'onnx'|'hybrid'|'http',
 *   approxBox: readonly [number, number, number, number]|null,
 *   polygon: NormalizedPolygon|null,
 *   searchScope: 'full_frame'|'hint_region',
 *   minConfidence: number,
 *   maxInstances: number,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   frigateMask: 'none'|'motion'|'objects'|'both',
 *   padding: number,
 *   frigateBottomPad: number,
 *   maxAspectRatioDrift: number,
 *   maxAreaRatioDrift: number,
 * }>} PrivacyMaskConfig
 */

/**
 * @typedef {Readonly<CameraConfig & {
 *   timers: CameraTimersConfig,
 *   triggers: Set<string>,
 *   rawTriggers: ReadonlySet<string>,
 *   cardConfig: CardResolvedConfig,
 *   telemetryConfig: Readonly<TelemetryVisibilityConfig & Record<string, boolean>>,
 *   hwRecordingConfig: HardwareRecordingConfig,
 *   maskTracking: MaskTrackingConfig,
 *   privacyMasks: ReadonlyArray<PrivacyMaskConfig>,
 *   ptzConfig: import('./ptz-config').PtzConfig,
 * } & Record<string, unknown>>} ResolvedCameraConfig
 */

/**
 * Returns true when serial belongs to a P2P-only Eufy Video Doorbell (T8214*).
 *
 * @param {unknown} serial - Candidate hardware serial number.
 * @returns {boolean}
 */
function isDoorbellSerial(serial) {
  return Boolean(serial && String(serial).trim().toUpperCase().startsWith(DOORBELL_SERIAL_PREFIX));
}

/**
 * Stamps the immutable startup capability traits for a camera from its resolved mode, transport,
 * hardware serial, backfill, and Power Manager settings.
 *
 * @param {{
 *   rtspDirect?: boolean,
 *   serial?: string,
 *   useRtsp?: boolean,
 *   alwaysBackfill?: boolean,
 *   backfillDownloads?: boolean,
 *   powerWorkingMode?: number|null,
 *   privacyMasksEnabled?: boolean,
 * }} [spec={}] - Resolved mode, hardware, and Power Manager inputs.
 * @returns {CameraCapabilities}
 */
function resolveCameraCapabilities(spec = {}) {
  const isDirect = Boolean(spec.rtspDirect);
  const usesEufyWs = !isDirect;
  const isDoorbell = isDoorbellSerial(spec.serial);
  const supportsBackfill = Boolean(usesEufyWs && spec.backfillDownloads);
  const hasPowerTarget = spec.powerWorkingMode !== null && spec.powerWorkingMode !== undefined;
  return Object.freeze({
    usesEufyWs,
    supportsApiWake: usesEufyWs,
    supportsBackfill,
    backfillOnlyOnEvent: Boolean(supportsBackfill && spec.alwaysBackfill),
    supportsRtspPull: Boolean(isDirect || (spec.useRtsp && !isDoorbell)),
    supportsPowerSync: Boolean(usesEufyWs && hasPowerTarget),
    supportsTelemetry: usesEufyWs,
    supportsPrivacyMasks: Boolean(spec.privacyMasksEnabled),
  });
}

/**
 * Normalizes a Date, epoch millisecond timestamp, or pre-formatted timestamp string into 'YYYY-MM-DD_HH-MM-SS'.
 *
 * @param {Date|number|string} [at=Date.now()] - Capture timestamp or Date.
 * @returns {string}
 */
function resolveSnapshotTimestamp(at = Date.now()) {
  if (typeof at === 'string' && at.trim()) {
    return at.trim();
  }
  if (at instanceof Date) {
    return formatFileTimestamp(at);
  }
  const ms = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now();
  return formatFileTimestamp(new Date(ms));
}

/**
 * Strips any RFC 3986 URI `#fragment` suffix (such as go2rtc's `#backchannel=0`) after the
 * RTSP authority (`rtsp://[user:pass@]host[:port]`) without altering `#` inside credentials.
 *
 * @param {unknown} rawUrl - Candidate RTSP URL string.
 * @returns {string}
 */
function stripRtspUrlFragment(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const schemeEnd = trimmed.indexOf(URL_SCHEME_DELIM);
  if (schemeEnd === -1) return trimmed;
  const authStart = schemeEnd + URL_SCHEME_DELIM.length;
  const slashIdx = trimmed.indexOf('/', authStart);
  const searchFrom = slashIdx !== -1 ? slashIdx : Math.max(authStart, trimmed.lastIndexOf('@') + 1);
  const hashIdx = trimmed.indexOf('#', searchFrom);
  return hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
}

/**
 * Returns true when a camera configuration entry explicitly specifies a non-empty direct rtsp_url.
 *
 * @param {unknown} camConfig - Candidate camera configuration object.
 * @returns {boolean}
 */
function hasDirectRtspUrl(camConfig) {
  if (!camConfig || typeof camConfig !== 'object') {
    return false;
  }
  const rec = /** @type {Record<string, unknown>} */ (camConfig);
  return Boolean(String(rec.rtsp_url || '').trim());
}

/**
 * Resolves the normalized operating mode name from `CameraConfig` constructor props.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @returns {string}
 */
function resolvePropsMode(props) {
  const timers =
    props.timers && typeof props.timers === 'object' ? /** @type {{ mode?: unknown }} */ (props.timers) : null;
  if (timers && timers.mode) {
    return String(timers.mode);
  }
  return String(props.mode || '');
}

/**
 * Derives fallback mode and backfill flags when `new CameraConfig(props)` is called without resolved `timers`.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @param {CameraConfig} camCfg - Initialized `CameraConfig` instance fields.
 * @returns {{ rtspDirect: boolean, useRtsp: boolean, alwaysBackfill: boolean, backfillDownloads: boolean }}
 */
function resolveUntimedCapabilitySpec(props, camCfg) {
  const isDirect = Boolean(camCfg.rtsp_url);
  const isBackfillOnly =
    !isDirect &&
    (camCfg.mode === CAMERA_MODES.BACKFILL || (camCfg.mode === CAMERA_MODES.CUSTOM && Boolean(props.backfill_only)));
  const useRtsp =
    isDirect ||
    camCfg.mode === CAMERA_MODES.RTSP ||
    (camCfg.mode !== CAMERA_MODES.P2P && Boolean(camCfg.use_rtsp ?? true));
  const backfillDownloads = isDirect ? false : isBackfillOnly || props.backfill_enabled !== false;
  return {rtspDirect: isDirect, useRtsp, alwaysBackfill: isBackfillOnly, backfillDownloads};
}

/**
 * Resolves or freezes the `maskTracking` field from `CameraConfig` constructor props.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @returns {MaskTrackingConfig}
 */
function resolvePropsMaskTracking(props) {
  if (!props.maskTracking || typeof props.maskTracking !== 'object') {
    return DEFAULT_DISABLED_MASK_TRACKING;
  }
  return Object.isFrozen(props.maskTracking)
    ? /** @type {MaskTrackingConfig} */ (props.maskTracking)
    : /** @type {MaskTrackingConfig} */ (Object.freeze({...props.maskTracking}));
}

/**
 * Resolves or freezes the `privacyMasks` array from `CameraConfig` constructor props.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @returns {ReadonlyArray<PrivacyMaskConfig>}
 */
function resolvePropsPrivacyMasks(props) {
  if (!Array.isArray(props.privacyMasks)) {
    return EMPTY_PRIVACY_MASKS;
  }
  return Object.isFrozen(props.privacyMasks)
    ? /** @type {ReadonlyArray<PrivacyMaskConfig>} */ (props.privacyMasks)
    : Object.freeze([...props.privacyMasks]);
}

/**
 * Resolves or freezes the `ptzConfig` field from `CameraConfig` constructor props.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @param {CameraConfig} camCfg - Initialized `CameraConfig` instance fields.
 * @returns {import('./ptz-config').PtzConfig}
 */
function resolvePropsPtzConfig(props, camCfg) {
  if (camCfg.rtsp_url || (camCfg.timers && camCfg.timers.rtspDirect)) {
    return DISABLED_DIRECT_PTZ_CONFIG;
  }
  return resolvePtzConfig(props);
}

/**
 * Resolves or reuses frozen startup capability traits from `CameraConfig` constructor props.
 *
 * @param {Record<string, unknown>} props - Constructor properties bag.
 * @param {CameraConfig} camCfg - Initialized `CameraConfig` instance fields.
 * @returns {CameraCapabilities}
 */
function resolvePropsCapabilities(props, camCfg) {
  if (props.capabilities && typeof props.capabilities === 'object' && Object.isFrozen(props.capabilities)) {
    return /** @type {CameraCapabilities} */ (props.capabilities);
  }
  const {timers, hwRecordingConfig, maskTracking, privacyMasks} = camCfg;
  const baseSpec = timers
    ? {
        rtspDirect: Boolean(camCfg.rtsp_url || timers.rtspDirect),
        useRtsp: Boolean(timers.useRtsp),
        alwaysBackfill: Boolean(timers.alwaysBackfill),
        backfillDownloads: Boolean(timers.backfillDownloads),
      }
    : resolveUntimedCapabilitySpec(props, camCfg);
  return resolveCameraCapabilities({
    ...baseSpec,
    serial: camCfg.serial,
    powerWorkingMode: hwRecordingConfig ? hwRecordingConfig.powerWorkingMode : null,
    privacyMasksEnabled: Boolean(maskTracking && maskTracking.enabled && privacyMasks.length > 0),
  });
}

/**
 * Immutable per-camera configuration domain value object encapsulating camera identity
 * normalization, scope resolution, snapshot cache filename formatting, and resolved sub-configs.
 */
class CameraConfig {
  /**
   * @param {Record<string, unknown>} [props={}] - Resolved camera configuration properties.
   */
  constructor(props = {}) {
    /** @type {string} */
    this.serial = String(props.serial || '');
    /** @type {string} */
    this.explicitSerial = String(props.explicitSerial || '');
    /** @type {string} */
    this.name = String(props.name || this.serial);
    /** @type {string} */
    this.title = String(props.title || '');
    /** @type {string} */
    this.station_serial = String(props.station_serial || '');
    /** @type {string} */
    this.rtsp_url = stripRtspUrlFragment(props.rtsp_url);
    /** @type {string} */
    this.mode = resolvePropsMode(props);
    /** @type {boolean|undefined} */
    this.use_rtsp = typeof props.use_rtsp === 'boolean' ? props.use_rtsp : undefined;
    /** @type {number} */
    this.priority = typeof props.priority === 'number' ? props.priority : 0;
    /** @type {boolean} */
    this.preserveAspect = Boolean(props.preserveAspect ?? true);
    /** @type {boolean} */
    this.autoFrigateMask = Boolean(props.autoFrigateMask ?? true);
    /** @type {boolean} */
    this.cardShowOnLive = Boolean(props.cardShowOnLive ?? true);
    /** @type {boolean} */
    this.trackStuckSpotlight = Boolean(props.trackStuckSpotlight ?? false);
    /** @type {boolean|string} */
    this.startupSnapshot =
      typeof props.startupSnapshot === 'boolean' || typeof props.startupSnapshot === 'string'
        ? props.startupSnapshot
        : true;
    /** @type {CameraTimersConfig|null} */
    this.timers = props.timers ? /** @type {CameraTimersConfig} */ (props.timers) : null;
    /** @type {Set<string>|null} */
    this.triggers = props.triggers instanceof Set ? props.triggers : null;
    /** @type {boolean} */
    this.hasExplicitTriggers = Boolean(props.hasExplicitTriggers);
    /** @type {ReadonlySet<string>|null} */
    this.rawTriggers = props.rawTriggers instanceof Set ? props.rawTriggers : null;
    /** @type {CardResolvedConfig|null} */
    this.cardConfig = props.cardConfig ? /** @type {CardResolvedConfig} */ (props.cardConfig) : null;
    /** @type {TelemetryVisibilityConfig|null} */
    this.telemetryConfig = props.telemetryConfig
      ? /** @type {TelemetryVisibilityConfig} */ (props.telemetryConfig)
      : null;
    /** @type {HardwareRecordingConfig|null} */
    this.hwRecordingConfig = props.hwRecordingConfig
      ? /** @type {HardwareRecordingConfig} */ (props.hwRecordingConfig)
      : null;
    /** @type {MaskTrackingConfig} */
    this.maskTracking = resolvePropsMaskTracking(props);
    /** @type {ReadonlyArray<PrivacyMaskConfig>} */
    this.privacyMasks = resolvePropsPrivacyMasks(props);
    /** @type {import('./ptz-config').PtzConfig} */
    this.ptzConfig = resolvePropsPtzConfig(props, this);
    /** @type {CameraCapabilities} */
    this.capabilities = resolvePropsCapabilities(props, this);
  }

  /**
   * Returns true if camConfig is an already-built and frozen CameraConfig instance.
   *
   * @param {unknown} camConfig - Candidate camera configuration object.
   * @returns {camConfig is ResolvedCameraConfig}
   */
  static isResolved(camConfig) {
    return Boolean(camConfig instanceof CameraConfig && Object.isFrozen(camConfig));
  }

  /**
   * Purely normalizes a raw camera configuration object's serial and name (defaulting name to
   * serial when omitted, or deriving an internal scope serial from name when direct rtsp_url is
   * set) without mutating rawCam, returning an immutable `{ serial, name, explicitSerial }` tuple.
   *
   * @param {unknown} rawCam - Raw or resolved camera configuration entry.
   * @returns {Readonly<{ serial: string, name: string, explicitSerial: string }>}
   */
  static normalizeIdentity(rawCam) {
    if (!rawCam || typeof rawCam !== 'object') {
      return Object.freeze({serial: '', name: '', explicitSerial: ''});
    }
    if (rawCam instanceof CameraConfig) {
      return Object.freeze({
        serial: rawCam.serial,
        name: rawCam.name,
        explicitSerial: rawCam.explicitSerial,
      });
    }
    const rec = /** @type {Record<string, unknown>} */ (rawCam);
    const rawSerial = String(rec.serial || '').trim();
    const rawName = String(rec.name || '').trim();
    const explicitSerial = typeof rec.explicitSerial === 'string' ? rec.explicitSerial : rawSerial;
    const serial = rawSerial || (hasDirectRtspUrl(rec) ? rawName : '');
    const name = rawName || serial;
    return Object.freeze({serial, name, explicitSerial});
  }

  /**
   * Extracts normalized `{ name, serial, explicitSerial }` from either a Camera domain object
   * (with `getName` / `getSerial`) or a raw/CameraConfig configuration object.
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @returns {{ name: string, serial: string, explicitSerial: string }}
   */
  static #extractCameraIdentity(rawCam) {
    const hasGetters =
      rawCam &&
      typeof rawCam === 'object' &&
      typeof (/** @type {{ getName?: unknown }} */ (rawCam).getName) === 'function' &&
      typeof (/** @type {{ getSerial?: unknown }} */ (rawCam).getSerial) === 'function';
    if (hasGetters) {
      const camObj = /** @type {{ getName: () => string, getSerial: () => string, isRtspDirect?: () => boolean }} */ (
        rawCam
      );
      const name = camObj.getName();
      const serial = camObj.getSerial();
      const isDirect = typeof camObj.isRtspDirect === 'function' ? camObj.isRtspDirect() : false;
      const explicitSerial = !isDirect || serial !== name ? serial : '';
      return {name, serial, explicitSerial};
    }
    const {name, serial, explicitSerial} = CameraConfig.normalizeIdentity(rawCam);
    return {name, serial, explicitSerial};
  }

  /**
   * Purely checks whether a camera entry has a valid non-empty normalized serial and name.
   *
   * @param {unknown} rawCam - Raw or resolved camera configuration entry.
   * @returns {boolean}
   */
  static hasValidIdentity(rawCam) {
    if (
      rawCam &&
      typeof rawCam === 'object' &&
      typeof (/** @type {{ hasValidIdentity?: unknown }} */ (rawCam).hasValidIdentity) === 'function'
    ) {
      return Boolean(/** @type {{ hasValidIdentity: () => boolean }} */ (rawCam).hasValidIdentity());
    }
    const {serial, name} = CameraConfig.normalizeIdentity(rawCam);
    return Boolean(serial && name);
  }

  /**
   * Resolves the logger scope name for any raw, resolved, or domain camera object.
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @param {string} [fallback='bridge'] - Fallback scope name.
   * @returns {string}
   */
  static resolveScopeName(rawCam, fallback = 'bridge') {
    if (
      rawCam &&
      typeof rawCam === 'object' &&
      typeof (/** @type {{ getScopeName?: unknown }} */ (rawCam).getScopeName) === 'function'
    ) {
      return /** @type {{ getScopeName: (fb?: string) => string }} */ (rawCam).getScopeName(fallback);
    }
    const {serial, name} = CameraConfig.normalizeIdentity(rawCam);
    return name || serial || fallback;
  }

  /**
   * Formats the deterministic camera snapshot filename prefix (`<name>_snapshot_` when `serial === name`,
   * or `<name>_<serial>_snapshot_` when both differ).
   *
   * @param {string} name - Camera stream name.
   * @param {string} serial - Camera serial number.
   * @returns {string}
   */
  static formatCacheFilePrefix(name, serial) {
    const stem = serial && serial !== name ? name + NAME_SERIAL_SEP + serial : name || serial;
    return stem + CACHE_SNAPSHOT_INFIX;
  }

  /**
   * Resolves the camera snapshot filename prefix (`<name>[_<serial>]_snapshot_`) for any camera or config object.
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @returns {string}
   */
  static resolveCacheFilePrefix(rawCam) {
    const {name, serial} = CameraConfig.#extractCameraIdentity(rawCam);
    return CameraConfig.formatCacheFilePrefix(name, serial);
  }

  /**
   * Resolves the explicit hardware serial number for a camera (or `""` on direct `rtsp_url` cameras without `serial`).
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @returns {string}
   */
  static resolveExplicitSerial(rawCam) {
    return CameraConfig.#extractCameraIdentity(rawCam).explicitSerial;
  }

  /**
   * Returns true when a snapshot filename stem (`<serial>` or `<old_name>_<serial>`) belongs to explicitSerial.
   *
   * @param {string} stem - Candidate filename stem before `_snapshot_` or after `last_`.
   * @param {string} explicitSerial - Explicit hardware serial number of the camera.
   * @returns {boolean}
   */
  static matchesSerialSnapshotStem(stem, explicitSerial) {
    if (!stem || !explicitSerial) {
      return false;
    }
    const lowerStem = stem.toLowerCase();
    const lowerSerial = explicitSerial.toLowerCase();
    return lowerStem === lowerSerial ? true : lowerStem.endsWith(NAME_SERIAL_SEP + lowerSerial);
  }

  /**
   * Formats the timestamped JPEG cache filename (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `serial === name`,
   * or `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when both differ).
   *
   * @param {string} name - Camera stream name.
   * @param {string} serial - Camera serial number.
   * @param {Date|number|string} [at=Date.now()] - Capture timestamp or Date.
   * @returns {string}
   */
  static formatCacheFileName(name, serial, at = Date.now()) {
    return CameraConfig.formatCacheFilePrefix(name, serial) + resolveSnapshotTimestamp(at) + CACHE_JPEG_EXT;
  }

  /**
   * Resolves the timestamped JPEG cache filename (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `serial === name`,
   * or `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when they differ) for any camera configuration or domain
   * instance.
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @param {Date|number|string} [at] - Optional explicit capture timestamp or Date.
   * @returns {string}
   */
  static resolveCacheFileName(rawCam, at = undefined) {
    if (
      rawCam &&
      typeof rawCam === 'object' &&
      typeof (/** @type {{ getCacheFileName?: unknown }} */ (rawCam).getCacheFileName) === 'function'
    ) {
      return /** @type {{ getCacheFileName: (ts?: Date|number|string) => string }} */ (rawCam).getCacheFileName(at);
    }
    const {serial, name} = CameraConfig.normalizeIdentity(rawCam);
    return CameraConfig.formatCacheFileName(name, serial, at);
  }

  /**
   * Returns the ordered list of legacy `last_*.jpg` filenames (`last_<name>_<serial>.jpg`, `last_<name>.jpg`,
   * and `last_<name>_<name>.jpg` when `serial === name`) that earlier bridge versions created for this camera.
   *
   * @param {unknown} rawCam - Camera configuration or domain instance.
   * @returns {readonly string[]}
   */
  static resolveLegacyCacheFileNames(rawCam) {
    const {name, serial} = CameraConfig.#extractCameraIdentity(rawCam);
    const stem = serial && serial !== name ? name + NAME_SERIAL_SEP + serial : name || serial;
    if (!stem) {
      return Object.freeze([]);
    }
    const primaryLegacy = LEGACY_CACHE_PREFIX + stem + CACHE_JPEG_EXT;
    if (name && serial && serial === name) {
      return Object.freeze([primaryLegacy, LEGACY_CACHE_PREFIX + name + NAME_SERIAL_SEP + serial + CACHE_JPEG_EXT]);
    }
    return Object.freeze([primaryLegacy]);
  }

  /**
   * Returns true when serial belongs to a P2P-only Eufy Video Doorbell (T8214*).
   *
   * @param {unknown} serial - Candidate hardware serial number.
   * @returns {boolean}
   */
  static isDoorbellSerial(serial) {
    return isDoorbellSerial(serial);
  }

  /**
   * Returns true if this camera configuration has a valid non-empty serial and name.
   *
   * @returns {boolean}
   */
  hasValidIdentity() {
    return Boolean(this.serial && this.name);
  }

  /**
   * Returns true when privacy-mask tracking is enabled and at least one privacy mask is configured.
   *
   * @returns {boolean}
   */
  hasPrivacyMasks() {
    return this.capabilities.supportsPrivacyMasks;
  }

  /**
   * Returns the frozen startup capability traits stamped onto this camera configuration.
   *
   * @returns {CameraCapabilities}
   */
  getCapabilities() {
    return this.capabilities;
  }

  /**
   * Returns the frozen resolved mask-tracking configuration for this camera.
   *
   * @returns {MaskTrackingConfig}
   */
  getMaskTracking() {
    return this.maskTracking;
  }

  /**
   * Returns the frozen list of resolved privacy mask entries configured for this camera.
   *
   * @returns {ReadonlyArray<PrivacyMaskConfig>}
   */
  getPrivacyMasks() {
    return this.privacyMasks;
  }

  /**
   * Returns the frozen resolved PTZ configuration for this camera.
   *
   * @returns {import('./ptz-config').PtzConfig}
   */
  getPtzConfig() {
    return this.ptzConfig;
  }

  /**
   * Returns the normalized internal camera stream name.
   *
   * @returns {string}
   */
  getName() {
    return this.name;
  }

  /**
   * Returns the normalized hardware serial number.
   *
   * @returns {string}
   */
  getSerial() {
    return this.serial;
  }

  /**
   * Returns the structured logger scope name for this camera.
   *
   * @param {string} [fallback='bridge'] - Fallback scope when name and serial are empty.
   * @returns {string}
   */
  getScopeName(fallback = 'bridge') {
    return this.name || this.serial || fallback;
  }

  /**
   * Returns the unique timestamped snapshot cache filename (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when
   * `serial === name`, or `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when they differ) for this camera.
   *
   * @param {Date|number|string} [at] - Optional explicit capture timestamp or Date.
   * @returns {string}
   */
  getCacheFileName(at = undefined) {
    return CameraConfig.formatCacheFileName(this.name, this.serial, at);
  }
}

module.exports = {
  stripRtspUrlFragment,
  hasDirectRtspUrl,
  resolveCameraCapabilities,
  CameraConfig,
};
