// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure capability-gated builders (ConfigPayloadBuilder and StatusPayloadBuilder) and runtime
 * facades for GET/HEAD /api/config and GET/HEAD /api/status.
 */
'use strict';

const {cfg, BRIDGE_VERSION, BRIDGE_COMMIT, ACTIVE_LOG_LEVEL_NAME, CAMERA_MODES, POWER_MODES} = require('../config');
const {CAMERA_RUNTIME_STATUSES} = require('../domain/camera');
const {stations} = require('../domain/station');
const {isWsReady, isInitialTelemetryLoaded} = require('./eufy-client');
const {isFrigateConnected, isGo2rtcConnected} = require('./frigate-client');

/** @typedef {import("../domain/camera").Camera} Camera */

const MS_PER_SECOND = 1000;
const startedAtMs = Date.now();
const EMPTY_FROZEN_ARRAY = Object.freeze([]);

const EUFY_BRIDGE_CONFIG_KEYS = Object.freeze([
  'use_rtsp',
  'backfill_enabled',
  'backfill_delay_secs',
  'view_has_priority',
  'instant_event_snapshot',
  'snapshot_capture_delay_secs',
  'view_cooldown_secs',
  'telemetry_poll_secs',
  'low_battery_threshold',
  'critical_battery_threshold',
  'power_mode',
  'streaming_quality',
  'track_stuck_spotlight',
  'forward_face_names',
]);

const NULL_EUFY_BRIDGE_SLICE = Object.freeze(Object.fromEntries(EUFY_BRIDGE_CONFIG_KEYS.map((key) => [key, null])));
const DEFAULT_BUILD_SLICE = Object.freeze({version: null, commit: null, log_level: null});
const DEFAULT_STATUS_SERVICES = Object.freeze({
  ws_connected: null,
  initial_telemetry_loaded: null,
  frigate_connected: false,
  go2rtc_connected: false,
  ha_webhook_configured: false,
});

/**
 * Aggregates high-level camera status, disruption, battery, backfill, and viewer counts in one pass.
 *
 * @param {ReadonlyArray<Record<string, *>>} cameraSummaries - Per-camera toStatusSummary() objects.
 * @returns {Readonly<Record<string, number>>}
 */
function buildCamerasAggregateSummary(cameraSummaries) {
  let streaming = 0;
  let waking = 0;
  let waiting = 0;
  let sleeping = 0;
  let disrupted = 0;
  let offline = 0;
  let lowBattery = 0;
  let pendingBackfills = 0;
  let connectedViewers = 0;

  for (const cam of cameraSummaries) {
    if (cam.status === CAMERA_RUNTIME_STATUSES.LIVE || cam.status === CAMERA_RUNTIME_STATUSES.BACKFILL) {
      streaming++;
    } else if (cam.status === CAMERA_RUNTIME_STATUSES.WAKING) {
      waking++;
    } else if (cam.status === CAMERA_RUNTIME_STATUSES.WAITING) {
      waiting++;
    } else if (cam.status === CAMERA_RUNTIME_STATUSES.ASLEEP || cam.status === CAMERA_RUNTIME_STATUSES.LOW_BATTERY) {
      sleeping++;
    }
    if (cam.disrupted) {
      disrupted++;
    }
    if (cam.offline) {
      offline++;
    }
    if (!cam.offline && cam.telemetry && cam.telemetry.low_battery) {
      lowBattery++;
    }
    if (cam.backfill && (cam.backfill.pending || cam.backfill.playing)) {
      pendingBackfills++;
    }
    connectedViewers += cam.viewers ? cam.viewers.connected : 0;
  }

  return Object.freeze({
    total_cameras: cameraSummaries.length,
    streaming_cameras: streaming,
    waking_cameras: waking,
    waiting_cameras: waiting,
    sleeping_cameras: sleeping,
    disrupted_cameras: disrupted,
    offline_cameras: offline,
    low_battery_cameras: lowBattery,
    pending_backfills: pendingBackfills,
    connected_viewers: connectedViewers,
  });
}

/**
 * Pure capability-gated builder assembling the 27-key GET/HEAD /api/config JSON payload from any
 * frozen BridgeConfigBuilder configuration without reading module-level singletons.
 */
class ConfigPayloadBuilder {
  /**
   * @param {Readonly<Record<string, *>>} bridgeConfig - Frozen bridge configuration object.
   */
  constructor(bridgeConfig) {
    /** @type {Readonly<Record<string, *>>} */
    this._cfg = bridgeConfig;
    /** @type {Readonly<Record<string, *>>} */
    this._buildSlice = DEFAULT_BUILD_SLICE;
    /** @type {Readonly<Record<string, *>>|null} */
    this._videoSlice = null;
    /** @type {Readonly<Record<string, *>>|null} */
    this._eufySlice = null;
    /** @type {Readonly<Record<string, *>>|null} */
    this._overlaySlice = null;
    /** @type {ReadonlyArray<Readonly<Record<string, *>>>} */
    this._cameras = EMPTY_FROZEN_ARRAY;
  }

  /**
   * Populates build version, Git commit hash, and active log level in schema order.
   *
   * @param {{ version: string|null, commit: string|null, logLevel: string|null }} buildInfo - Build and log metadata.
   * @returns {ConfigPayloadBuilder}
   */
  withBuildInfo(buildInfo) {
    this._buildSlice = Object.freeze({
      version: buildInfo.version,
      commit: buildInfo.commit,
      log_level: buildInfo.logLevel,
    });
    return this;
  }

  /**
   * Populates output video dimensions, frame rates, audio toggle, and hardware encoder mode.
   *
   * @returns {ConfigPayloadBuilder}
   */
  withVideoAndAudio() {
    this._videoSlice = Object.freeze({
      width: this._cfg.width,
      height: this._cfg.height,
      live_fps: this._cfg.live_fps,
      idle_fps: this._cfg.idle_fps,
      audio: Boolean(this._cfg.audio),
      hwaccel: this._cfg.activeHwaccel || null,
    });
    return this;
  }

  /**
   * Populates the 14 Eufy-WS runtime keys when at least one Eufy camera is configured, or sets all 14 to `null`.
   *
   * @param {{ hasEufyCameras: boolean, hasCustomEufyCamera: boolean }} caps - Aggregate camera capabilities.
   * @returns {ConfigPayloadBuilder}
   */
  withEufyRuntime(caps) {
    if (!caps.hasEufyCameras) {
      this._eufySlice = NULL_EUFY_BRIDGE_SLICE;
      return this;
    }
    const effectivePowerMode =
      this._cfg.power_mode === POWER_MODES.CUSTOM && !caps.hasCustomEufyCamera
        ? POWER_MODES.KEEP
        : this._cfg.power_mode;
    this._eufySlice = Object.freeze({
      use_rtsp: Boolean(this._cfg.use_rtsp),
      backfill_enabled: Boolean(this._cfg.backfill_enabled),
      backfill_delay_secs: Math.round(this._cfg.backfillDelayMs / MS_PER_SECOND),
      view_has_priority: Boolean(this._cfg.view_has_priority),
      instant_event_snapshot: Boolean(this._cfg.instant_event_snapshot),
      snapshot_capture_delay_secs: Math.round(this._cfg.snapDelayMs / MS_PER_SECOND),
      view_cooldown_secs: Math.round(this._cfg.cooldownMs / MS_PER_SECOND),
      telemetry_poll_secs: Math.round(this._cfg.telemetryPollMs / MS_PER_SECOND),
      low_battery_threshold: this._cfg.low_battery_threshold,
      critical_battery_threshold: this._cfg.critical_battery_threshold,
      power_mode: effectivePowerMode,
      streaming_quality: this._cfg.streaming_quality,
      track_stuck_spotlight: Boolean(this._cfg.track_stuck_spotlight),
      forward_face_names: Boolean(this._cfg.forward_face_names),
    });
    return this;
  }

  /**
   * Populates global status card overlay, Frigate mask sync, and Home Assistant webhook flags.
   *
   * @param {{ hasLiveCardTarget: boolean }} caps - Overlay capability flags across configured cameras.
   * @returns {ConfigPayloadBuilder}
   */
  withOverlayAndWebhook(caps) {
    this._overlaySlice = Object.freeze({
      auto_frigate_mask: Boolean(this._cfg.auto_frigate_mask),
      card_show_on_live: caps.hasLiveCardTarget ? Boolean(this._cfg.card_show_on_live) : null,
      ha_webhook_configured: Boolean(this._cfg.ha_webhook_url),
    });
    return this;
  }

  /**
   * Populates the frozen array of sanitized per-camera configuration summaries.
   *
   * @param {ReadonlyArray<Readonly<Record<string, *>>>} cameraSummaries - Per-camera `toConfigSummary()` objects.
   * @returns {ConfigPayloadBuilder}
   */
  withCameras(cameraSummaries) {
    this._cameras = Object.freeze([...cameraSummaries]);
    return this;
  }

  /**
   * Finalizes and freezes the GET/HEAD /api/config response payload in canonical 27-key order.
   *
   * @returns {Readonly<Record<string, *>>}
   */
  build() {
    if (!this._videoSlice) this.withVideoAndAudio();
    if (!this._eufySlice) this.withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false});
    if (!this._overlaySlice) this.withOverlayAndWebhook({hasLiveCardTarget: true});
    return Object.freeze({
      ...this._buildSlice,
      ...this._videoSlice,
      ...this._eufySlice,
      ...this._overlaySlice,
      cameras: this._cameras,
    });
  }
}

/**
 * Pure staged builder assembling the 9-key GET/HEAD /api/status JSON payload while keeping
 * `summary` aggregate counts atomically derived from `cameras`.
 */
class StatusPayloadBuilder {
  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  constructor(now = Date.now()) {
    /** @type {number} */
    this._now = now;
    /** @type {string|null} */
    this._version = null;
    /** @type {string|null} */
    this._commit = null;
    /** @type {number} */
    this._startMs = now;
    /** @type {boolean} */
    this._shuttingDown = false;
    /** @type {Readonly<Record<string, boolean|null>>} */
    this._services = DEFAULT_STATUS_SERVICES;
    /** @type {ReadonlyArray<Readonly<Record<string, *>>>} */
    this._stations = EMPTY_FROZEN_ARRAY;
    /** @type {ReadonlyArray<Readonly<Record<string, *>>>} */
    this._cameras = EMPTY_FROZEN_ARRAY;
    /** @type {Readonly<Record<string, number>>} */
    this._summary = buildCamerasAggregateSummary(EMPTY_FROZEN_ARRAY);
  }

  /**
   * Sets build metadata, startup timestamp, and graceful-shutdown latch state.
   *
   * @param {{ version: string|null, commit: string|null, startMs: number, shuttingDown: boolean }} meta - Runtime meta.
   * @returns {StatusPayloadBuilder}
   */
  withRuntimeMeta(meta) {
    this._version = meta.version;
    this._commit = meta.commit;
    this._startMs = meta.startMs;
    this._shuttingDown = Boolean(meta.shuttingDown);
    return this;
  }

  /**
   * Populates upstream service connectivity flags, nulling Eufy WS fields on direct-RTSP-only bridges.
   *
   * @param {{
   *   hasEufyCameras: boolean,
   *   wsConnected: boolean,
   *   initialTelemetryLoaded: boolean,
   *   frigateConnected: boolean,
   *   go2rtcConnected: boolean,
   *   haWebhookConfigured: boolean,
   * }} svc - Upstream service connectivity flags.
   * @returns {StatusPayloadBuilder}
   */
  withServices(svc) {
    this._services = Object.freeze({
      ws_connected: svc.hasEufyCameras ? Boolean(svc.wsConnected) : null,
      initial_telemetry_loaded: svc.hasEufyCameras ? Boolean(svc.initialTelemetryLoaded) : null,
      frigate_connected: Boolean(svc.frigateConnected),
      go2rtc_connected: Boolean(svc.go2rtcConnected),
      ha_webhook_configured: Boolean(svc.haWebhookConfigured),
    });
    return this;
  }

  /**
   * Populates HomeBase station P2P slot summaries (or `[]` when no Eufy cameras are configured).
   *
   * @param {boolean} hasEufyCameras - Whether at least one camera uses `eufy-security-ws`.
   * @param {ReadonlyArray<Readonly<Record<string, *>>>} stationsSummary - Per-station status summaries.
   * @returns {StatusPayloadBuilder}
   */
  withStations(hasEufyCameras, stationsSummary) {
    this._stations = hasEufyCameras ? Object.freeze([...stationsSummary]) : EMPTY_FROZEN_ARRAY;
    return this;
  }

  /**
   * Stores the per-camera status summaries and atomically derives the aggregate `summary` counters from them.
   *
   * @param {ReadonlyArray<Readonly<Record<string, *>>>} cameraSummaries - Per-camera `toStatusSummary()` objects.
   * @returns {StatusPayloadBuilder}
   */
  withCameras(cameraSummaries) {
    const frozenCameras = Object.freeze([...cameraSummaries]);
    this._cameras = frozenCameras;
    this._summary = buildCamerasAggregateSummary(frozenCameras);
    return this;
  }

  /**
   * Finalizes and freezes the GET/HEAD /api/status response payload.
   *
   * @returns {Readonly<Record<string, *>>}
   */
  build() {
    return Object.freeze({
      ok: !this._shuttingDown,
      shutting_down: this._shuttingDown,
      version: this._version,
      commit: this._commit,
      uptime_secs: Math.max(0, Math.round((this._now - this._startMs) / MS_PER_SECOND)),
      services: this._services,
      stations: this._stations,
      summary: this._summary,
      cameras: this._cameras,
    });
  }
}

/**
 * Builds the sanitized JSON payload returned by GET/HEAD /api/config, setting top-level
 * Eufy-WS and live-card options to null when no configured camera uses them.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {{
 *   bridgeConfig?: Readonly<Record<string, *>>,
 *   version?: string,
 *   commit?: string,
 *   logLevel?: string,
 * }} [opts={}] - Optional synthetic configuration and build metadata overrides.
 * @returns {Readonly<Record<string, *>>}
 */
function buildConfigPayload(cams, opts = {}) {
  const bridgeConfig = opts.bridgeConfig || cfg;
  const hasEufyCameras = cams.length === 0 || cams.some((c) => c.usesEufyWs());
  const hasCustomEufyCamera =
    cams.length === 0 || cams.some((c) => c.usesEufyWs() && c.getConfiguredMode() === CAMERA_MODES.CUSTOM);
  const hasLiveCardTarget = cams.length === 0 || cams.some((c) => c.supportsLiveCardOverlay());
  return new ConfigPayloadBuilder(bridgeConfig)
    .withBuildInfo({
      version: opts.version !== undefined ? opts.version : BRIDGE_VERSION,
      commit: opts.commit !== undefined ? opts.commit : BRIDGE_COMMIT,
      logLevel: opts.logLevel !== undefined ? opts.logLevel : ACTIVE_LOG_LEVEL_NAME,
    })
    .withVideoAndAudio()
    .withEufyRuntime({hasEufyCameras, hasCustomEufyCamera})
    .withOverlayAndWebhook({hasLiveCardTarget})
    .withCameras(cams.map((c) => c.toConfigSummary()))
    .build();
}

/**
 * Builds the full runtime status payload returned by GET/HEAD /api/status, exposing upstream
 * service health, HomeBase station P2P slots, aggregate counts, and every configured camera's
 * live session, encoder, viewer, event, backfill, trigger, and sensor telemetry state.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {{
 *   shuttingDown?: boolean,
 *   startMs?: number,
 *   now?: number,
 *   wsConnected?: boolean,
 *   initialTelemetryLoaded?: boolean,
 *   frigateConnected?: boolean,
 *   go2rtcConnected?: boolean,
 *   haWebhookConfigured?: boolean,
 * }} [opts={}] - Status timing, shutdown, and optional synthetic health overrides.
 * @returns {Readonly<Record<string, *>>}
 */
function buildStatusPayload(cams, opts = {}) {
  const shuttingDown = Boolean(opts.shuttingDown);
  const startMs = opts.startMs !== undefined ? opts.startMs : startedAtMs;
  const now = opts.now !== undefined ? opts.now : Date.now();
  const hasEufyCameras = cams.length === 0 || cams.some((c) => c.usesEufyWs());
  const wsConnected = opts.wsConnected !== undefined ? Boolean(opts.wsConnected) : isWsReady();
  const initialLoaded =
    opts.initialTelemetryLoaded !== undefined ? Boolean(opts.initialTelemetryLoaded) : isInitialTelemetryLoaded();
  const frigateOk =
    opts.frigateConnected !== undefined
      ? Boolean(opts.frigateConnected)
      : cams.length > 0
        ? cams.every((c) => c.isFrigateConnected())
        : isFrigateConnected();
  const go2rtcOk =
    opts.go2rtcConnected !== undefined
      ? Boolean(opts.go2rtcConnected)
      : cams.length > 0
        ? cams.every((c) => c.isGo2rtcConnected())
        : isGo2rtcConnected();
  const haWebhookConfigured =
    opts.haWebhookConfigured !== undefined ? Boolean(opts.haWebhookConfigured) : Boolean(cfg.ha_webhook_url);
  const stationItems = hasEufyCameras ? stations.buildSummaries(cams, wsConnected) : EMPTY_FROZEN_ARRAY;

  return new StatusPayloadBuilder(now)
    .withRuntimeMeta({
      version: BRIDGE_VERSION,
      commit: BRIDGE_COMMIT,
      startMs,
      shuttingDown,
    })
    .withServices({
      hasEufyCameras,
      wsConnected,
      initialTelemetryLoaded: initialLoaded,
      frigateConnected: frigateOk,
      go2rtcConnected: go2rtcOk,
      haWebhookConfigured,
    })
    .withStations(hasEufyCameras, stationItems)
    .withCameras(cams.map((c) => c.toStatusSummary(now)))
    .build();
}

module.exports = {
  ConfigPayloadBuilder,
  StatusPayloadBuilder,
  buildConfigPayload,
  buildStatusPayload,
};
