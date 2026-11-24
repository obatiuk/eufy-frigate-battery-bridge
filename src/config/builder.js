// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Fluent CameraConfigBuilder and BridgeConfigBuilder constructing deeply frozen immutable
 * camera and bridge configuration instances.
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
  DEFAULT_BACKFILL_DELAY_SECS,
  DEFAULT_TRACK_STUCK_SPOTLIGHT,
  DEFAULT_VIEW_COOLDOWN_SECS,
  DEFAULT_SNAP_CAPTURE_DELAY_SECS,
  MIN_HOLD_SECS,
  MAX_HOLD_SECS,
  MIN_SESSION_MAX_SECS,
  MAX_SESSION_MAX_SECS,
  DEFAULT_MAX_SECS,
  DEFAULT_VIEW_MAX_SECS,
  DEFAULT_LINGER_SECS,
  MAX_EVENT_SECS,
  MIN_EARLY_SLEEP_SECS,
  MAX_EARLY_SLEEP_SECS,
  DEFAULT_EARLY_SLEEP_SECS,
  MIN_LOW_BAT_HOLD_SECS,
  MAX_LOW_BAT_HOLD_SECS,
  DEFAULT_LOW_BAT_HOLD_SECS,
  MAX_RECORDING_CLIP_SECS,
  MAX_RETRIGGER_INTERVAL_SECS,
  POWER_MODES,
  STREAMING_QUALITIES,
  clampNum,
} = require('./constants');
const {stripRtspUrlFragment, hasDirectRtspUrl, resolveCameraCapabilities, CameraConfig} = require('./camera-config');
const {resolveServiceEndpoints, resolveRuntimeEnv, resolveCacheDir, resolveHwaccel} = require('./env');
const {validateConfig} = require('./validation');
const {
  getActiveConfigDefaults,
  buildTriggerSet,
  resolveBatteryThresholds,
  resolveFrameRates,
  resolveTelemetryConfig,
  resolveCardConfig,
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
 *   eufy_security_ws_url: string,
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
 *   startup_snapshot: unknown,
 *   ring_label: string,
 *   forward_face_names: boolean,
 *   auto_frigate_mask: boolean,
 *   card_show_on_live: boolean,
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
    autoFrigateMask: Boolean(normalizedCam.auto_frigate_mask ?? baseCfg.auto_frigate_mask ?? true),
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
 * Fluent multi-stage builder that constructs a deeply frozen per-camera `CameraConfig` value object
 * while enforcing cross-stage prerequisites and stamping immutable `CameraCapabilities`.
 */
class CameraConfigBuilder {
  /**
   * @param {CameraConfig|Record<string, unknown>} [rawCam={}] - Raw or pre-built camera configuration object.
   * @param {Record<string, unknown>} [bridgeDefaults] - Optional global bridge configuration defaults.
   */
  constructor(rawCam = {}, bridgeDefaults = undefined) {
    const isAlreadyResolved = CameraConfig.isResolved(rawCam);
    const safeRaw = rawCam && typeof rawCam === 'object' ? /** @type {Record<string, unknown>} */ (rawCam) : {};
    const defaults = getActiveConfigDefaults();
    /** @type {import('./camera-config').ResolvedCameraConfig|null} */
    this._resolved = isAlreadyResolved ? rawCam : null;
    /** @type {Record<string, unknown>} */
    this._raw = isAlreadyResolved ? {} : {...safeRaw};
    /** @type {Record<string, unknown>} */
    this._baseCfg = bridgeDefaults && typeof bridgeDefaults === 'object' ? bridgeDefaults : defaults.rawCfg;
    /** @type {Record<string, unknown>} */
    this._normalizedCam = {};
    /** @type {string} */
    this._scope = 'bridge';
    /** @type {ReturnType<typeof resolveCameraTimers>|null} */
    this._timers = null;
    /** @type {Set<string>|null} */
    this._triggers = null;
    /** @type {boolean} */
    this._hasExplicitTriggers = false;
    /** @type {Set<string>|null} */
    this._rawTriggers = null;
    /** @type {ReturnType<typeof resolveCardConfig>|null} */
    this._cardConfig = null;
    /** @type {ReturnType<typeof resolveTelemetryConfig>|null} */
    this._telemetryConfig = null;
    /** @type {ReturnType<typeof resolveHardwareRecordingConfig>|null} */
    this._hwRecordingConfig = null;
    /** @type {boolean} */
    this._hasIdentity = false;
    /** @type {boolean} */
    this._hasTimers = false;
    /** @type {boolean} */
    this._hasTriggers = false;
    /** @type {boolean} */
    this._hasCard = false;
    /** @type {boolean} */
    this._hasTelemetry = false;
    /** @type {boolean} */
    this._hasHwRecording = false;
    /** @type {boolean} */
    this._warningsEmitted = false;
  }

  /**
   * Creates a staged per-camera configuration builder from a raw camera entry and global bridge defaults.
   *
   * @param {CameraConfig|Record<string, unknown>} [rawCam={}] - Raw or pre-built camera configuration object.
   * @param {Record<string, unknown>} [bridgeDefaults] - Optional global bridge configuration defaults.
   * @returns {CameraConfigBuilder}
   */
  static fromRaw(rawCam = {}, bridgeDefaults = undefined) {
    return new CameraConfigBuilder(rawCam, bridgeDefaults);
  }

  /**
   * Normalizes camera identity (`serial`, `name`, `explicitSerial`, `title`, `station_serial`, `rtsp_url`).
   *
   * @returns {this}
   */
  withIdentity() {
    if (this._resolved) {
      return this;
    }
    const {serial, name, explicitSerial} = CameraConfig.normalizeIdentity(this._raw);
    const title = this._raw.title ? String(this._raw.title) : '';
    const stationSerial = this._raw.station_serial ? String(this._raw.station_serial) : '';
    const rtspUrl = stripRtspUrlFragment(this._raw.rtsp_url);
    this._normalizedCam = {
      ...this._raw,
      serial,
      explicitSerial,
      name,
      title,
      station_serial: stationSerial,
      rtsp_url: rtspUrl,
    };
    this._scope = CameraConfig.resolveScopeName(this._normalizedCam);
    this._hasIdentity = true;
    return this;
  }

  /**
   * Resolves mode-aware camera session, hold, viewer, and low-battery timers.
   *
   * @returns {this}
   */
  withTimers() {
    if (this._resolved) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    this._timers = resolveCameraTimers(this._normalizedCam, this._baseCfg);
    this._hasTimers = true;
    return this;
  }

  /**
   * Resolves expanded Eufy trigger sets and explicit trigger alias metadata.
   *
   * @returns {this}
   */
  withTriggers() {
    if (this._resolved) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    const defaults = getActiveConfigDefaults();
    const fallbackTriggers =
      this._baseCfg.triggers instanceof Set ? this._baseCfg.triggers : defaults.triggers || buildTriggerSet(undefined);
    this._triggers = resolveCameraTriggers(this._normalizedCam, fallbackTriggers);
    const {hasExplicitTriggers, rawTriggers} = resolveExplicitTriggerMetadata(this._normalizedCam, this._baseCfg);
    this._hasExplicitTriggers = hasExplicitTriggers;
    this._rawTriggers = rawTriggers;
    this._hasTriggers = true;
    return this;
  }

  /**
   * Resolves the status card theme, placement, and sleeping screen backdrop.
   *
   * @returns {this}
   */
  withCard() {
    if (this._resolved) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    this._cardConfig = resolveCardConfig(this._normalizedCam, this._baseCfg);
    this._hasCard = true;
    return this;
  }

  /**
   * Resolves per-camera sensor telemetry visibility flags.
   *
   * @returns {this}
   */
  withTelemetry() {
    if (this._resolved) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    this._telemetryConfig = resolveTelemetryConfig(this._normalizedCam, this._baseCfg);
    this._hasTelemetry = true;
    return this;
  }

  /**
   * Resolves Eufy Power Manager (`power_mode`, custom clip fields) and `streaming_quality` targets.
   *
   * @returns {this}
   */
  withHardwareRecording() {
    if (this._resolved) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    if (!this._hasTimers) {
      this.withTimers();
    }
    const timers = /** @type {ReturnType<typeof resolveCameraTimers>} */ (this._timers);
    this._hwRecordingConfig = resolveHardwareRecordingConfig(this._normalizedCam, timers, this._baseCfg);
    this._hasHwRecording = true;
    return this;
  }

  /**
   * Emits deduplicated startup warnings for any explicitly specified per-camera options ignored by mode or card theme.
   *
   * @returns {this}
   */
  emitConfigWarnings() {
    if (this._resolved || this._warningsEmitted) {
      return this;
    }
    if (!this._hasIdentity) {
      this.withIdentity();
    }
    if (!this._hasTimers) {
      this.withTimers();
    }
    if (!this._hasCard) {
      this.withCard();
    }
    const timers = /** @type {ReturnType<typeof resolveCameraTimers>} */ (this._timers);
    const cardConfig = /** @type {ReturnType<typeof resolveCardConfig>} */ (this._cardConfig);
    warnIgnoredCameraModeOptions(this._raw, {timers, scope: this._scope}, this._baseCfg);
    warnIgnoredCameraCardOptions(this._raw, {timers, cardConfig, scope: this._scope});
    this._warningsEmitted = true;
    return this;
  }

  /**
   * Finalizes all camera stages, stamps immutable `CameraCapabilities`, and freezes the `CameraConfig` value object.
   *
   * @returns {import('./camera-config').ResolvedCameraConfig}
   */
  build() {
    if (this._resolved) {
      return this._resolved;
    }
    if (!this._hasIdentity) this.withIdentity();
    if (!this._hasTimers) this.withTimers();
    if (!this._hasTriggers) this.withTriggers();
    if (!this._hasCard) this.withCard();
    if (!this._hasTelemetry) this.withTelemetry();
    if (!this._hasHwRecording) this.withHardwareRecording();

    const timers = /** @type {ReturnType<typeof resolveCameraTimers>} */ (this._timers);
    const hwRecordingConfig = /** @type {ReturnType<typeof resolveHardwareRecordingConfig>} */ (
      this._hwRecordingConfig
    );
    const capabilities = resolveCameraCapabilities({
      rtspDirect: timers.rtspDirect,
      serial: String(this._normalizedCam.serial || ''),
      useRtsp: timers.useRtsp,
      alwaysBackfill: timers.alwaysBackfill,
      backfillDownloads: timers.backfillDownloads,
      powerWorkingMode: hwRecordingConfig.powerWorkingMode,
    });
    return /** @type {import('./camera-config').ResolvedCameraConfig} */ (
      Object.freeze(
        new CameraConfig({
          ...this._normalizedCam,
          ...buildCameraScalarProps(this._normalizedCam, this._baseCfg, capabilities),
          timers,
          triggers: this._triggers,
          hasExplicitTriggers: this._hasExplicitTriggers,
          rawTriggers: this._rawTriggers,
          cardConfig: this._cardConfig,
          telemetryConfig: this._telemetryConfig,
          hwRecordingConfig,
          capabilities,
        })
      )
    );
  }
}

/**
 * Builds and freezes a normalized per-camera `CameraConfig` value object once by delegating
 * to `CameraConfigBuilder`. Returns pre-built frozen `CameraConfig` instances unchanged.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Raw or pre-built camera configuration object.
 * @param {Record<string, unknown>} [baseCfg] - Global configuration object.
 * @returns {import('./camera-config').ResolvedCameraConfig}
 */
function resolveCameraConfig(camConfig = {}, baseCfg = undefined) {
  if (CameraConfig.isResolved(camConfig)) {
    return camConfig;
  }
  return CameraConfigBuilder.fromRaw(camConfig, baseCfg)
    .withIdentity()
    .withTimers()
    .withTriggers()
    .withCard()
    .withTelemetry()
    .withHardwareRecording()
    .emitConfigWarnings()
    .build();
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
    const endpoints = resolveServiceEndpoints(this._env);
    const runtimeEnv = resolveRuntimeEnv(this._env);
    const allDirect =
      Array.isArray(this._raw.cameras) &&
      this._raw.cameras.length > 0 &&
      this._raw.cameras.every((/** @type {Record<string, unknown>} */ cam) => hasDirectRtspUrl(cam));

    this._built.eufy_security_ws_url = allDirect ? '' : endpoints.eufy_security_ws_url;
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
      clampNum(this._raw.view_cooldown_secs, 0, MAX_EVENT_SECS, DEFAULT_VIEW_COOLDOWN_SECS) * MS_PER_SECOND;
    const snapDelayMs =
      clampNum(this._raw.snapshot_capture_delay_secs, 0, MAX_RETRIGGER_INTERVAL_SECS, DEFAULT_SNAP_CAPTURE_DELAY_SECS) *
      MS_PER_SECOND;

    this._built.maxMs = maxMs;
    this._built.viewMaxMs = viewMaxMs;
    this._built.lingerMs = lingerMs;
    this._built.cooldownMs = cooldownMs;
    this._built.snapDelayMs = snapDelayMs;
    this._built.view_has_priority = this._raw.view_has_priority !== false;
    this._built.use_rtsp = this._raw.use_rtsp !== false;
    this._built.backfill_enabled = this._raw.backfill_enabled !== false;
    this._built.backfillDelayMs =
      clampNum(this._raw.backfill_delay_secs, 2, MAX_RECORDING_CLIP_SECS, DEFAULT_BACKFILL_DELAY_SECS) * MS_PER_SECOND;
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
      clampNum(this._raw.telemetry_poll_secs, 0, MAX_HOLD_SECS, DEFAULT_VIEW_MAX_SECS) * MS_PER_SECOND;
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
    this._built.auto_frigate_mask = this._raw.auto_frigate_mask !== false;
    this._built.card_show_on_live = this._raw.card_show_on_live !== false;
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
    warnIgnoredTopLevelOptions(this._raw, runtimeEnv.hwaccelMode, this._env);
    return /** @type {Readonly<BridgeConfig>} */ (Object.freeze({...this._built}));
  }
}

module.exports = {
  BridgeConfigBuilder,
  CameraConfigBuilder,
  resolveCameraConfig,
};
