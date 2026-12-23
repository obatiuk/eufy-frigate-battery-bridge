// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Fluent BridgeConfigBuilder and resolveCameraConfig constructing deeply frozen immutable
 * bridge and per-camera configuration instances.
 */
'use strict';

const {
  MS_PER_SECOND,
  MIN_CAMERA_PRIORITY,
  MAX_CAMERA_PRIORITY,
  DEFAULT_CAMERA_PRIORITY,
  MIN_VIDEO_WIDTH,
  MAX_VIDEO_WIDTH,
  DEFAULT_VIDEO_WIDTH,
  MIN_VIDEO_HEIGHT,
  MAX_VIDEO_HEIGHT,
  DEFAULT_VIDEO_HEIGHT,
  MIN_BACKFILL_DELAY_SECS,
  MAX_BACKFILL_DELAY_SECS,
  DEFAULT_BACKFILL_DELAY_SECS,
  DEFAULT_TRACK_STUCK_SPOTLIGHT,
  MIN_VIEW_COOLDOWN_SECS,
  MAX_VIEW_COOLDOWN_SECS,
  DEFAULT_VIEW_COOLDOWN_SECS,
  MIN_SNAP_CAPTURE_DELAY_SECS,
  MAX_SNAP_CAPTURE_DELAY_SECS,
  DEFAULT_SNAP_CAPTURE_DELAY_SECS,
  MIN_TELEMETRY_POLL_SECS,
  MAX_TELEMETRY_POLL_SECS,
  DEFAULT_TELEMETRY_POLL_SECS,
  MIN_OFFLINE_GRACE_SECS,
  MAX_OFFLINE_GRACE_SECS,
  DEFAULT_OFFLINE_GRACE_SECS,
  MIN_HOLD_SECS,
  MAX_HOLD_SECS,
  MIN_SESSION_MAX_SECS,
  MAX_SESSION_MAX_SECS,
  DEFAULT_MAX_SECS,
  DEFAULT_VIEW_MAX_SECS,
  DEFAULT_LINGER_SECS,
  MIN_EARLY_SLEEP_SECS,
  MAX_EARLY_SLEEP_SECS,
  DEFAULT_EARLY_SLEEP_SECS,
  MIN_LOW_BAT_HOLD_SECS,
  MAX_LOW_BAT_HOLD_SECS,
  DEFAULT_LOW_BAT_HOLD_SECS,
  POWER_MODES,
  STREAMING_QUALITIES,
  clampNum,
} = require('./constants');
const {stripRtspUrlFragment, hasDirectRtspUrl, resolveCameraCapabilities, CameraConfig} = require('./camera-config');
const {
  hasExplicitSerial,
  resolveRootPtzConfig,
  resolvePtzConfig,
  warnIgnoredPtzOptions,
  warnIgnoredTopPtzOption,
} = require('./ptz-config');
const {
  resolveServiceEndpoints,
  warnInactiveEufyEnvVars,
  resolveRuntimeEnv,
  resolveCacheDir,
  resolveHwaccel,
} = require('./env');
const {validateConfig} = require('./validation');
const {
  getActiveConfigDefaults,
  buildTriggerSet,
  resolveBatteryThresholds,
  resolveFrameRates,
  resolveTelemetryConfig,
  resolveCardConfig,
  resolveRootMaskTrackingConfig,
  resolveMaskTrackingConfig,
  resolvePrivacyMasksConfig,
  resolveCameraTriggers,
  resolveExplicitTriggerMetadata,
  resolveCameraTimers,
  resolveHardwareRecordingConfig,
  warnIgnoredCameraModeOptions,
  warnIgnoredCameraCardOptions,
  warnIgnoredTopLevelOptions,
} = require('./resolvers');

/**
 * @typedef {{
 *   eufy_adapter: 'eufy-ws'|'eufy-sdk'|null,
 *   eufy_security_ws_url: string,
 *   eufy_sdk_url: string,
 *   frigate_url: string,
 *   go2rtc_url: string,
 *   rtsp_publish_url: string,
 *   ha_webhook_url: string,
 *   http_port: number,
 *   width: number,
 *   height: number,
 *   live_fps: number,
 *   idle_fps: number,
 *   audio: boolean,
 *   preserve_aspect_ratio: boolean,
 *   hwaccel_device: string,
 *   activeHwaccel: string,
 *   maxMs: number,
 *   viewMaxMs: number,
 *   lingerMs: number,
 *   cooldownMs: number,
 *   snapDelayMs: number,
 *   view_has_priority: boolean,
 *   use_rtsp: boolean,
 *   backfill_enabled: boolean,
 *   backfillDelayMs: number,
 *   instant_event_snapshot: boolean,
 *   earlySleepMs: number,
 *   low_battery_threshold: number,
 *   critical_battery_threshold: number,
 *   lowBatHoldMs: number,
 *   low_battery_wake_on_view: boolean,
 *   track_stuck_spotlight: boolean,
 *   power_mode: unknown,
 *   streaming_quality: unknown,
 *   telemetryPollMs: number,
 *   offlineGraceMs: number,
 *   startup_snapshot: unknown,
 *   ring_label: string,
 *   forward_face_names: boolean,
 *   card_frigate_mask: boolean,
 *   card_show_on_live: boolean,
 *   mask_tracking: import('./camera-config').RootMaskTrackingConfig,
 *   ptz: import('./ptz-config').PtzConfig,
 *   mask_model_path: string,
 *   mask_detector_url: string,
 *   mask_detector_model: string,
 *   mask_detector_token: string,
 *   mask_detector_timeout_ms: number,
 *   triggers: Set<string>,
 *   event_priorities: Readonly<Record<string, unknown>>|null,
 *   cache_dir: string,
 *   cameras: ReadonlyArray<import('./camera-config').ResolvedCameraConfig>,
 * } & Record<string, unknown>} BridgeConfig
 */

/**
 * Builds the clamped priority and boolean scalar properties passed into `new CameraConfig(...)`.
 *
 * @param {Record<string, unknown>} normalizedCam - Identity-normalized camera entry.
 * @param {Record<string, unknown>} baseCfg - Global bridge configuration defaults.
 * @param {import('./camera-config').CameraCapabilities} capabilities - Stamped camera capabilities.
 * @returns {Record<string, unknown>}
 */
function buildCameraScalarProps(normalizedCam, baseCfg, capabilities) {
  return {
    priority: clampNum(normalizedCam.priority, MIN_CAMERA_PRIORITY, MAX_CAMERA_PRIORITY, DEFAULT_CAMERA_PRIORITY),
    preserveAspect: Boolean(normalizedCam.preserve_aspect_ratio ?? baseCfg.preserve_aspect_ratio ?? true),
    autoFrigateMask: Boolean(normalizedCam.card_frigate_mask ?? baseCfg.card_frigate_mask ?? true),
    cardShowOnLive: Boolean(normalizedCam.card_show_on_live ?? baseCfg.card_show_on_live ?? true),
    trackStuckSpotlight: Boolean(
      normalizedCam.track_stuck_spotlight ?? baseCfg.track_stuck_spotlight ?? DEFAULT_TRACK_STUCK_SPOTLIGHT
    ),
    startupSnapshot: !capabilities.usesEufyWs
      ? false
      : (normalizedCam.startup_snapshot ?? baseCfg.startup_snapshot ?? true),
  };
}

/**
 * Normalizes raw camera identity fields (`serial`, `name`, `explicitSerial`, `title`, `station_serial`, `rtsp_url`)
 * without mutating the caller's raw camera entry.
 *
 * @param {Record<string, unknown>} safeRaw - Unmutated raw camera entry.
 * @returns {Record<string, unknown>}
 */
function normalizeCameraEntryIdentity(safeRaw) {
  const {serial, name, explicitSerial} = CameraConfig.normalizeIdentity(safeRaw);
  return {
    ...safeRaw,
    serial,
    explicitSerial,
    name,
    title: safeRaw.title ? String(safeRaw.title) : '',
    station_serial: safeRaw.station_serial ? String(safeRaw.station_serial) : '',
    rtsp_url: stripRtspUrlFragment(safeRaw.rtsp_url),
  };
}

/**
 * Builds and freezes a normalized per-camera `CameraConfig` value object once across identity,
 * timer, trigger, status card, telemetry, hardware recording, ignored-option warning, and
 * `CameraCapabilities` resolution. Returns pre-built frozen `CameraConfig` instances unchanged.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Raw or pre-built camera configuration object.
 * @param {Record<string, unknown>} [baseCfg] - Global configuration object.
 * @returns {import('./camera-config').ResolvedCameraConfig}
 */
function resolveCameraConfig(camConfig = {}, baseCfg = undefined) {
  if (CameraConfig.isResolved(camConfig)) {
    return camConfig;
  }
  const safeRaw = camConfig && typeof camConfig === 'object' ? /** @type {Record<string, unknown>} */ (camConfig) : {};
  const defaults = getActiveConfigDefaults();
  const resolvedBase = baseCfg && typeof baseCfg === 'object' ? baseCfg : defaults.rawCfg;
  const normalizedCam = normalizeCameraEntryIdentity(safeRaw);
  const scope = CameraConfig.resolveScopeName(normalizedCam);
  const timers = resolveCameraTimers(normalizedCam, resolvedBase);
  const fallbackTriggers =
    resolvedBase.triggers instanceof Set ? resolvedBase.triggers : defaults.triggers || buildTriggerSet(undefined);
  const triggers = resolveCameraTriggers(normalizedCam, fallbackTriggers);
  const {hasExplicitTriggers, rawTriggers} = resolveExplicitTriggerMetadata(normalizedCam, resolvedBase);
  const cardConfig = resolveCardConfig(normalizedCam, resolvedBase);
  const telemetryConfig = resolveTelemetryConfig(normalizedCam, resolvedBase);
  const hwRecordingConfig = resolveHardwareRecordingConfig(normalizedCam, timers, resolvedBase);
  const maskTracking = resolveMaskTrackingConfig(normalizedCam, resolvedBase);
  const privacyMasks = resolvePrivacyMasksConfig(normalizedCam, resolvedBase);
  const ptzConfig = resolvePtzConfig(normalizedCam, resolvedBase);
  warnIgnoredCameraModeOptions(safeRaw, {timers, scope}, resolvedBase);
  warnIgnoredPtzOptions(safeRaw, {rtspDirect: timers.rtspDirect, scope});
  warnIgnoredCameraCardOptions(safeRaw, {timers, cardConfig, scope});

  const capabilities = resolveCameraCapabilities({
    rtspDirect: timers.rtspDirect,
    serial: String(normalizedCam.serial || ''),
    useRtsp: timers.useRtsp,
    alwaysBackfill: timers.alwaysBackfill,
    backfillDownloads: timers.backfillDownloads,
    powerWorkingMode: hwRecordingConfig.powerWorkingMode,
    privacyMasksEnabled: Boolean(maskTracking.enabled && privacyMasks.length > 0),
  });
  return /** @type {import('./camera-config').ResolvedCameraConfig} */ (
    Object.freeze(
      new CameraConfig({
        ...normalizedCam,
        ...buildCameraScalarProps(normalizedCam, resolvedBase, capabilities),
        timers,
        triggers,
        hasExplicitTriggers,
        rawTriggers,
        cardConfig,
        telemetryConfig,
        hwRecordingConfig,
        maskTracking,
        privacyMasks,
        ptzConfig,
        capabilities,
      })
    )
  );
}

/**
 * Returns true when every configured camera uses direct `rtsp_url` and none enables hybrid Eufy PTZ via explicit
 * `serial` + `ptz.enabled: true`.
 *
 * @param {Record<string, unknown>} rawCfg - Raw parsed YAML configuration mapping.
 * @returns {boolean}
 */
function skipsEufyBackend(rawCfg) {
  const rawCams = Array.isArray(rawCfg.cameras) ? rawCfg.cameras : [];
  if (rawCams.length === 0) {
    return false;
  }
  const rootPtz = resolveRootPtzConfig(rawCfg);
  return rawCams.every((/** @type {Record<string, unknown>} */ cam) => {
    if (!hasDirectRtspUrl(cam)) {
      return false;
    }
    return !(hasExplicitSerial(cam) && resolvePtzConfig(cam, {ptz: rootPtz}).enabled === true);
  });
}

/**
 * Fluent builder that constructs a deeply frozen immutable bridge configuration instance once
 * so all domain, media, overlay, and service modules reuse the same immutable configuration.
 */
class BridgeConfigBuilder {
  /**
   * @param {Record<string, unknown>} rawCfg - Raw parsed YAML configuration object.
   * @param {Record<string, string|undefined>} [env=process.env] - Environment dictionary.
   */
  constructor(rawCfg, env = process.env) {
    const cloned = {
      ...rawCfg,
      cameras: Array.isArray(rawCfg.cameras)
        ? rawCfg.cameras.map((/** @type {unknown} */ c) => (c && typeof c === 'object' ? {...c} : c))
        : [],
    };
    validateConfig(cloned);
    /** @type {Record<string, unknown>} */
    this._raw = cloned;
    /** @type {Record<string, string|undefined>} */
    this._env = env;
    /** @type {Record<string, unknown>} */
    this._built = {...cloned};
    this._hasEndpoints = false;
    this._hasVideoAndAudio = false;
    this._hasTimers = false;
    this._hasEventsAndOverlays = false;
    this._hasCameras = false;
  }

  /**
   * Resolves and normalizes external service endpoints and HTTP server settings from env.
   *
   * @returns {this}
   */
  withEndpoints() {
    const skipEufyBackend = skipsEufyBackend(this._raw);
    const endpoints = resolveServiceEndpoints(this._env, {
      requireEufyAdapter: !skipEufyBackend,
      ignoreEufyAdapter: skipEufyBackend,
    });
    const runtimeEnv = resolveRuntimeEnv(this._env);

    this._built.eufy_adapter = skipEufyBackend ? null : endpoints.eufy_adapter;
    this._built.eufy_security_ws_url = skipEufyBackend ? '' : endpoints.eufy_security_ws_url;
    this._built.eufy_sdk_url = skipEufyBackend ? '' : endpoints.eufy_sdk_url;
    this._built.frigate_url = endpoints.frigate_url;
    this._built.go2rtc_url = endpoints.go2rtc_url;
    this._built.rtsp_publish_url = endpoints.rtsp_publish_url;
    this._built.ha_webhook_url = endpoints.ha_webhook_url;
    this._built.http_port = runtimeEnv.httpPort;
    this._hasEndpoints = true;
    return this;
  }

  /**
   * Resolves video dimensions, frame rates, audio parameters, and hardware acceleration from env.
   *
   * @returns {this}
   */
  withVideoAndAudio() {
    const width = clampNum(this._raw.width, MIN_VIDEO_WIDTH, MAX_VIDEO_WIDTH, DEFAULT_VIDEO_WIDTH) & ~1;
    const height = clampNum(this._raw.height, MIN_VIDEO_HEIGHT, MAX_VIDEO_HEIGHT, DEFAULT_VIDEO_HEIGHT) & ~1;
    const {liveFps, idleFps} = resolveFrameRates(this._raw);
    const runtimeEnv = resolveRuntimeEnv(this._env);
    const activeHwaccel = resolveHwaccel(runtimeEnv.hwaccelMode, runtimeEnv.hwaccelDevice);

    this._built.width = width;
    this._built.height = height;
    this._built.live_fps = liveFps;
    this._built.idle_fps = idleFps;
    this._built.audio = this._raw.audio !== false;
    this._built.preserve_aspect_ratio = this._raw.preserve_aspect_ratio !== false;
    this._built.hwaccel_device = runtimeEnv.hwaccelDevice;
    this._built.activeHwaccel = activeHwaccel;
    this._hasVideoAndAudio = true;
    return this;
  }

  /**
   * Resolves global stream timing, arbitration, backfill, and battery economy settings.
   *
   * @returns {this}
   */
  withTimersAndArbitration() {
    const maxMs =
      clampNum(this._raw.stream_max_secs, MIN_SESSION_MAX_SECS, MAX_SESSION_MAX_SECS, DEFAULT_MAX_SECS) * MS_PER_SECOND;
    const viewMaxMs =
      clampNum(this._raw.view_max_secs, MIN_SESSION_MAX_SECS, MAX_SESSION_MAX_SECS, DEFAULT_VIEW_MAX_SECS) *
      MS_PER_SECOND;
    const lingerMs = Math.min(
      viewMaxMs,
      clampNum(this._raw.view_linger_secs, MIN_HOLD_SECS, MAX_HOLD_SECS, DEFAULT_LINGER_SECS) * MS_PER_SECOND
    );
    const cooldownMs =
      clampNum(
        this._raw.view_cooldown_secs,
        MIN_VIEW_COOLDOWN_SECS,
        MAX_VIEW_COOLDOWN_SECS,
        DEFAULT_VIEW_COOLDOWN_SECS
      ) * MS_PER_SECOND;
    const snapDelayMs =
      clampNum(
        this._raw.snapshot_capture_delay_secs,
        MIN_SNAP_CAPTURE_DELAY_SECS,
        MAX_SNAP_CAPTURE_DELAY_SECS,
        DEFAULT_SNAP_CAPTURE_DELAY_SECS
      ) * MS_PER_SECOND;

    this._built.maxMs = maxMs;
    this._built.viewMaxMs = viewMaxMs;
    this._built.lingerMs = lingerMs;
    this._built.cooldownMs = cooldownMs;
    this._built.snapDelayMs = snapDelayMs;
    this._built.view_has_priority = this._raw.view_has_priority !== false;
    this._built.use_rtsp = this._raw.use_rtsp !== false;
    this._built.backfill_enabled = this._raw.backfill_enabled !== false;
    this._built.backfillDelayMs =
      clampNum(
        this._raw.backfill_delay_secs,
        MIN_BACKFILL_DELAY_SECS,
        MAX_BACKFILL_DELAY_SECS,
        DEFAULT_BACKFILL_DELAY_SECS
      ) * MS_PER_SECOND;
    this._built.instant_event_snapshot = this._raw.instant_event_snapshot !== false;
    this._built.earlySleepMs =
      clampNum(this._raw.idle_timeout_secs, MIN_EARLY_SLEEP_SECS, MAX_EARLY_SLEEP_SECS, DEFAULT_EARLY_SLEEP_SECS) *
      MS_PER_SECOND;
    const {lowBatThreshold, criticalBatThreshold} = resolveBatteryThresholds(this._raw);
    this._built.low_battery_threshold = lowBatThreshold;
    this._built.critical_battery_threshold = criticalBatThreshold;
    this._built.lowBatHoldMs =
      clampNum(
        this._raw.low_battery_hold_secs,
        MIN_LOW_BAT_HOLD_SECS,
        MAX_LOW_BAT_HOLD_SECS,
        DEFAULT_LOW_BAT_HOLD_SECS
      ) * MS_PER_SECOND;
    this._built.low_battery_wake_on_view = Boolean(this._raw.low_battery_wake_on_view ?? false);
    this._built.track_stuck_spotlight = Boolean(this._raw.track_stuck_spotlight ?? DEFAULT_TRACK_STUCK_SPOTLIGHT);
    this._built.power_mode = this._raw.power_mode ?? POWER_MODES.KEEP;
    this._built.streaming_quality = this._raw.streaming_quality ?? STREAMING_QUALITIES.KEEP;
    this._built.telemetryPollMs =
      clampNum(
        this._raw.telemetry_poll_secs,
        MIN_TELEMETRY_POLL_SECS,
        MAX_TELEMETRY_POLL_SECS,
        DEFAULT_TELEMETRY_POLL_SECS
      ) * MS_PER_SECOND;
    this._built.offlineGraceMs =
      clampNum(
        this._raw.offline_grace_secs,
        MIN_OFFLINE_GRACE_SECS,
        MAX_OFFLINE_GRACE_SECS,
        DEFAULT_OFFLINE_GRACE_SECS
      ) * MS_PER_SECOND;
    this._built.startup_snapshot = this._raw.startup_snapshot !== undefined ? this._raw.startup_snapshot : true;
    this._hasTimers = true;
    return this;
  }

  /**
   * Resolves trigger event sets, event priorities, overlay defaults, and cache directory.
   *
   * @returns {this}
   */
  withEventsAndOverlays() {
    const runtimeEnv = resolveRuntimeEnv(this._env);
    this._built.ring_label = this._raw.ring_label ? String(this._raw.ring_label) : 'person';
    this._built.forward_face_names = this._raw.forward_face_names !== false;
    this._built.card_frigate_mask = this._raw.card_frigate_mask !== false;
    this._built.card_show_on_live = this._raw.card_show_on_live !== false;
    this._built.mask_tracking = resolveRootMaskTrackingConfig(this._raw);
    this._built.ptz = resolveRootPtzConfig(this._raw);
    this._built.mask_model_path = runtimeEnv.maskModelPath;
    this._built.mask_detector_url = runtimeEnv.maskDetectorUrl;
    this._built.mask_detector_model = runtimeEnv.maskDetectorModel;
    this._built.mask_detector_token = runtimeEnv.maskDetectorToken;
    this._built.mask_detector_timeout_ms = runtimeEnv.maskDetectorTimeoutMs;
    this._built.triggers = buildTriggerSet(
      Array.isArray(this._raw.trigger_events) ? this._raw.trigger_events : undefined
    );
    this._built.event_priorities =
      this._raw.event_priorities && typeof this._raw.event_priorities === 'object'
        ? Object.freeze({...this._raw.event_priorities})
        : null;
    this._built.cache_dir = resolveCacheDir(runtimeEnv.cacheDir);
    this._hasEventsAndOverlays = true;
    return this;
  }

  /**
   * Builds and freezes each configured camera's normalized configuration slice once.
   *
   * @returns {this}
   */
  withCameras() {
    if (!this._hasTimers) {
      this.withTimersAndArbitration();
    }
    if (!this._hasEventsAndOverlays) {
      this.withEventsAndOverlays();
    }
    const rawCams = Array.isArray(this._raw.cameras) ? this._raw.cameras : [];
    this._built.cameras = Object.freeze(
      rawCams.map((/** @type {Record<string, unknown>} */ cam) => resolveCameraConfig(cam, this._built))
    );
    this._hasCameras = true;
    return this;
  }

  /**
   * Finalizes all builder stages and returns a deeply frozen immutable configuration instance.
   *
   * @returns {Readonly<BridgeConfig>}
   */
  build() {
    if (!this._hasEndpoints) this.withEndpoints();
    if (!this._hasVideoAndAudio) this.withVideoAndAudio();
    if (!this._hasTimers) this.withTimersAndArbitration();
    if (!this._hasEventsAndOverlays) this.withEventsAndOverlays();
    if (!this._hasCameras) this.withCameras();
    const runtimeEnv = resolveRuntimeEnv(this._env);
    const skipEufyBackend = skipsEufyBackend(this._raw);
    warnIgnoredTopLevelOptions(this._raw, runtimeEnv.hwaccelMode, this._env);
    warnIgnoredTopPtzOption(this._raw, skipEufyBackend);
    warnInactiveEufyEnvVars(this._env, /** @type {'eufy-ws'|'eufy-sdk'|null} */ (this._built.eufy_adapter));
    return /** @type {Readonly<BridgeConfig>} */ (Object.freeze({...this._built}));
  }
}

module.exports = {
  BridgeConfigBuilder,
  resolveCameraConfig,
};
