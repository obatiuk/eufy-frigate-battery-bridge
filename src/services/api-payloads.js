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
/** @type {readonly never[]} */
const EMPTY_FROZEN_ARRAY = Object.freeze([]);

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
 * @param {ReadonlyArray<Record<string, unknown>>} cameraSummaries - Per-camera toStatusSummary() objects.
 * @returns {Readonly<{
 *   total_cameras: number,
 *   streaming_cameras: number,
 *   waking_cameras: number,
 *   waiting_cameras: number,
 *   sleeping_cameras: number,
 *   disrupted_cameras: number,
 *   offline_cameras: number,
 *   low_battery_cameras: number,
 *   pending_backfills: number,
 *   connected_viewers: number,
 * }>}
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
    const telemetry =
      cam.telemetry && typeof cam.telemetry === 'object'
        ? /** @type {Record<string, unknown>} */ (cam.telemetry)
        : null;
    if (!cam.offline && telemetry && telemetry.low_battery) {
      lowBattery++;
    }
    const backfill =
      cam.backfill && typeof cam.backfill === 'object' ? /** @type {Record<string, unknown>} */ (cam.backfill) : null;
    if (backfill && (backfill.pending || backfill.playing)) {
      pendingBackfills++;
    }
    const viewers =
      cam.viewers && typeof cam.viewers === 'object' ? /** @type {Record<string, unknown>} */ (cam.viewers) : null;
    connectedViewers += viewers && typeof viewers.connected === 'number' ? viewers.connected : 0;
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

const EMPTY_CAMERAS_SUMMARY = buildCamerasAggregateSummary(EMPTY_FROZEN_ARRAY);

/**
 * @template [TCam=Readonly<Record<string, unknown>>]
 * @typedef {Readonly<{
 *   version: string|null,
 *   commit: string|null,
 *   log_level: string|null,
 *   width: number,
 *   height: number,
 *   live_fps: number,
 *   idle_fps: number,
 *   audio: boolean,
 *   hwaccel: string|null,
 *   use_rtsp: boolean|null,
 *   backfill_enabled: boolean|null,
 *   backfill_delay_secs: number|null,
 *   view_has_priority: boolean|null,
 *   instant_event_snapshot: boolean|null,
 *   snapshot_capture_delay_secs: number|null,
 *   view_cooldown_secs: number|null,
 *   telemetry_poll_secs: number|null,
 *   low_battery_threshold: number|null,
 *   critical_battery_threshold: number|null,
 *   power_mode: string|null,
 *   streaming_quality: string|number|null,
 *   track_stuck_spotlight: boolean|null,
 *   forward_face_names: boolean|null,
 *   auto_frigate_mask: boolean,
 *   card_show_on_live: boolean|null,
 *   ha_webhook_configured: boolean,
 *   cameras: readonly TCam[],
 * }> & Readonly<Record<string, unknown>>} ConfigPayload
 */

const PAYLOAD_STAGE_VIDEO = 1;
const PAYLOAD_STAGE_EUFY = 2;
const PAYLOAD_STAGE_OVERLAY = 4;

/**
 * Pure capability-gated builder assembling the 27-key GET/HEAD /api/config JSON payload from any
 * frozen BridgeConfigBuilder configuration without reading module-level singletons.
 *
 * @template [TCam=Readonly<Record<string, unknown>>]
 */
class ConfigPayloadBuilder {
  /**
   * @param {Readonly<Record<string, unknown>>} bridgeConfig - Frozen bridge configuration object.
   */
  constructor(bridgeConfig) {
    /** @type {Readonly<Record<string, unknown>>} */
    this._cfg = bridgeConfig;
    this._stages = 0;
    this._built = false;
    /** @type {Record<string, unknown>} */
    this._draft = {
      version: null,
      commit: null,
      log_level: null,
      width: 0,
      height: 0,
      live_fps: 0,
      idle_fps: 0,
      audio: false,
      hwaccel: null,
      use_rtsp: null,
      backfill_enabled: null,
      backfill_delay_secs: null,
      view_has_priority: null,
      instant_event_snapshot: null,
      snapshot_capture_delay_secs: null,
      view_cooldown_secs: null,
      telemetry_poll_secs: null,
      low_battery_threshold: null,
      critical_battery_threshold: null,
      power_mode: null,
      streaming_quality: null,
      track_stuck_spotlight: null,
      forward_face_names: null,
      auto_frigate_mask: false,
      card_show_on_live: null,
      ha_webhook_configured: false,
      cameras: EMPTY_FROZEN_ARRAY,
    };
  }

  /**
   * Returns a mutable draft object, cloning lazily if `.build()` already froze the previous draft.
   *
   * @returns {Record<string, unknown>}
   */
  _mutableDraft() {
    if (this._built) {
      this._draft = {...this._draft};
      this._built = false;
    }
    return this._draft;
  }

  /**
   * Populates build version, Git commit hash, and active log level in schema order.
   *
   * @param {{ version: string|null, commit: string|null, logLevel: string|null }} buildInfo - Build and log metadata.
   * @returns {ConfigPayloadBuilder<TCam>}
   */
  withBuildInfo(buildInfo) {
    const d = this._mutableDraft();
    d.version = buildInfo.version;
    d.commit = buildInfo.commit;
    d.log_level = buildInfo.logLevel;
    return this;
  }

  /**
   * Populates output video dimensions, frame rates, audio toggle, and hardware encoder mode.
   *
   * @returns {ConfigPayloadBuilder<TCam>}
   */
  withVideoAndAudio() {
    const d = this._mutableDraft();
    this._stages |= PAYLOAD_STAGE_VIDEO;
    d.width = this._cfg.width;
    d.height = this._cfg.height;
    d.live_fps = this._cfg.live_fps;
    d.idle_fps = this._cfg.idle_fps;
    d.audio = Boolean(this._cfg.audio);
    d.hwaccel = this._cfg.activeHwaccel || null;
    return this;
  }

  /**
   * Populates the 14 Eufy-WS runtime keys when at least one Eufy camera is configured, or sets all 14 to `null`.
   *
   * @param {{ hasEufyCameras: boolean, hasCustomEufyCamera: boolean }} caps - Aggregate camera capabilities.
   * @returns {ConfigPayloadBuilder<TCam>}
   */
  withEufyRuntime(caps) {
    const d = this._mutableDraft();
    this._stages |= PAYLOAD_STAGE_EUFY;
    if (!caps.hasEufyCameras) {
      d.use_rtsp = null;
      d.backfill_enabled = null;
      d.backfill_delay_secs = null;
      d.view_has_priority = null;
      d.instant_event_snapshot = null;
      d.snapshot_capture_delay_secs = null;
      d.view_cooldown_secs = null;
      d.telemetry_poll_secs = null;
      d.low_battery_threshold = null;
      d.critical_battery_threshold = null;
      d.power_mode = null;
      d.streaming_quality = null;
      d.track_stuck_spotlight = null;
      d.forward_face_names = null;
      return this;
    }
    d.use_rtsp = Boolean(this._cfg.use_rtsp);
    d.backfill_enabled = Boolean(this._cfg.backfill_enabled);
    d.backfill_delay_secs = Math.round(Number(this._cfg.backfillDelayMs) / MS_PER_SECOND);
    d.view_has_priority = Boolean(this._cfg.view_has_priority);
    d.instant_event_snapshot = Boolean(this._cfg.instant_event_snapshot);
    d.snapshot_capture_delay_secs = Math.round(Number(this._cfg.snapDelayMs) / MS_PER_SECOND);
    d.view_cooldown_secs = Math.round(Number(this._cfg.cooldownMs) / MS_PER_SECOND);
    d.telemetry_poll_secs = Math.round(Number(this._cfg.telemetryPollMs) / MS_PER_SECOND);
    d.low_battery_threshold = this._cfg.low_battery_threshold;
    d.critical_battery_threshold = this._cfg.critical_battery_threshold;
    d.power_mode =
      this._cfg.power_mode === POWER_MODES.CUSTOM && !caps.hasCustomEufyCamera
        ? POWER_MODES.KEEP
        : this._cfg.power_mode;
    d.streaming_quality = this._cfg.streaming_quality;
    d.track_stuck_spotlight = Boolean(this._cfg.track_stuck_spotlight);
    d.forward_face_names = Boolean(this._cfg.forward_face_names);
    return this;
  }

  /**
   * Populates global status card overlay, Frigate mask sync, and Home Assistant webhook flags.
   *
   * @param {{ hasLiveCardTarget: boolean }} caps - Overlay capability flags across configured cameras.
   * @returns {ConfigPayloadBuilder<TCam>}
   */
  withOverlayAndWebhook(caps) {
    const d = this._mutableDraft();
    this._stages |= PAYLOAD_STAGE_OVERLAY;
    d.auto_frigate_mask = Boolean(this._cfg.auto_frigate_mask);
    d.card_show_on_live = caps.hasLiveCardTarget ? Boolean(this._cfg.card_show_on_live) : null;
    d.ha_webhook_configured = Boolean(this._cfg.ha_webhook_url);
    return this;
  }

  /**
   * Populates the frozen array of sanitized per-camera configuration summaries.
   *
   * @param {ReadonlyArray<TCam>} cameraSummaries - Per-camera `toConfigSummary()` objects.
   * @returns {ConfigPayloadBuilder<TCam>}
   */
  withCameras(cameraSummaries) {
    const d = this._mutableDraft();
    if (cameraSummaries.length === 0) {
      d.cameras = EMPTY_FROZEN_ARRAY;
      return this;
    }
    d.cameras = Object.isFrozen(cameraSummaries) ? cameraSummaries : Object.freeze([...cameraSummaries]);
    return this;
  }

  /**
   * Finalizes and freezes the GET/HEAD /api/config response payload in canonical 27-key order.
   *
   * @returns {ConfigPayload<TCam>}
   */
  build() {
    if ((this._stages & PAYLOAD_STAGE_VIDEO) === 0) this.withVideoAndAudio();
    if ((this._stages & PAYLOAD_STAGE_EUFY) === 0) {
      this.withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false});
    }
    if ((this._stages & PAYLOAD_STAGE_OVERLAY) === 0) this.withOverlayAndWebhook({hasLiveCardTarget: true});
    if (this._built) {
      return /** @type {ConfigPayload<TCam>} */ (Object.freeze({...this._draft}));
    }
    this._built = true;
    return /** @type {ConfigPayload<TCam>} */ (Object.freeze(this._draft));
  }
}

/**
 * @template [TCam=Readonly<Record<string, unknown>>]
 * @template [TStation=Readonly<Record<string, unknown>>]
 * @typedef {Readonly<{
 *   ok: boolean,
 *   shutting_down: boolean,
 *   version: string|null,
 *   commit: string|null,
 *   uptime_secs: number,
 *   services: Readonly<{
 *     ws_connected: boolean|null,
 *     initial_telemetry_loaded: boolean|null,
 *     frigate_connected: boolean,
 *     go2rtc_connected: boolean,
 *     ha_webhook_configured: boolean,
 *   }>,
 *   stations: readonly TStation[],
 *   summary: ReturnType<typeof buildCamerasAggregateSummary>,
 *   cameras: readonly TCam[],
 * }>} StatusPayload
 */

/**
 * Pure staged builder assembling the 9-key GET/HEAD /api/status JSON payload while keeping
 * `summary` aggregate counts atomically derived from `cameras`.
 *
 * @template {Readonly<Record<string, unknown>>} [TCam=Readonly<Record<string, unknown>>]
 * @template [TStation=Readonly<Record<string, unknown>>]
 */
class StatusPayloadBuilder {
  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  constructor(now = Date.now()) {
    /** @type {number} */
    this._now = now;
    /** @type {number} */
    this._startMs = now;
    this._built = false;
    /** @type {Record<string, unknown>} */
    this._draft = {
      ok: true,
      shutting_down: false,
      version: null,
      commit: null,
      uptime_secs: 0,
      services: DEFAULT_STATUS_SERVICES,
      stations: EMPTY_FROZEN_ARRAY,
      summary: EMPTY_CAMERAS_SUMMARY,
      cameras: EMPTY_FROZEN_ARRAY,
    };
  }

  /**
   * Returns a mutable draft object, cloning lazily if `.build()` already froze the previous draft.
   *
   * @returns {Record<string, unknown>}
   */
  _mutableDraft() {
    if (this._built) {
      this._draft = {...this._draft};
      this._built = false;
    }
    return this._draft;
  }

  /**
   * Sets build metadata, startup timestamp, and graceful-shutdown latch state.
   *
   * @param {{ version: string|null, commit: string|null, startMs: number, shuttingDown: boolean }} meta - Runtime meta.
   * @returns {StatusPayloadBuilder<TCam, TStation>}
   */
  withRuntimeMeta(meta) {
    const shuttingDown = Boolean(meta.shuttingDown);
    const d = this._mutableDraft();
    this._startMs = meta.startMs;
    d.ok = !shuttingDown;
    d.shutting_down = shuttingDown;
    d.version = meta.version;
    d.commit = meta.commit;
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
   * @returns {StatusPayloadBuilder<TCam, TStation>}
   */
  withServices(svc) {
    const d = this._mutableDraft();
    d.services = Object.freeze({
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
   * @param {ReadonlyArray<TStation>} stationsSummary - Per-station status summaries.
   * @returns {StatusPayloadBuilder<TCam, TStation>}
   */
  withStations(hasEufyCameras, stationsSummary) {
    const d = this._mutableDraft();
    if (!hasEufyCameras || stationsSummary.length === 0) {
      d.stations = EMPTY_FROZEN_ARRAY;
      return this;
    }
    d.stations = Object.isFrozen(stationsSummary) ? stationsSummary : Object.freeze([...stationsSummary]);
    return this;
  }

  /**
   * Stores the per-camera status summaries and atomically derives the aggregate `summary` counters from them.
   *
   * @param {ReadonlyArray<TCam>} cameraSummaries - Per-camera `toStatusSummary()` objects.
   * @returns {StatusPayloadBuilder<TCam, TStation>}
   */
  withCameras(cameraSummaries) {
    const d = this._mutableDraft();
    if (cameraSummaries.length === 0) {
      d.cameras = EMPTY_FROZEN_ARRAY;
      d.summary = EMPTY_CAMERAS_SUMMARY;
      return this;
    }
    const frozenCameras = Object.isFrozen(cameraSummaries) ? cameraSummaries : Object.freeze([...cameraSummaries]);
    d.cameras = frozenCameras;
    d.summary = buildCamerasAggregateSummary(frozenCameras);
    return this;
  }

  /**
   * Finalizes and freezes the GET/HEAD /api/status response payload.
   *
   * @returns {StatusPayload<TCam, TStation>}
   */
  build() {
    const d = this._mutableDraft();
    d.uptime_secs = Math.max(0, Math.round((this._now - this._startMs) / MS_PER_SECOND));
    this._built = true;
    return /** @type {StatusPayload<TCam, TStation>} */ (Object.freeze(d));
  }
}

/**
 * Builds the sanitized JSON payload returned by GET/HEAD /api/config, setting top-level
 * Eufy-WS and live-card options to null when no configured camera uses them.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {{
 *   bridgeConfig?: Readonly<Record<string, unknown>>,
 *   version?: string,
 *   commit?: string,
 *   logLevel?: string,
 * }} [opts={}] - Optional synthetic configuration and build metadata overrides.
 * @returns {ConfigPayload<ReturnType<Camera['toConfigSummary']>>}
 */
function buildConfigPayload(cams, opts = {}) {
  const bridgeConfig = opts.bridgeConfig || cfg;
  let hasEufyCameras = cams.length === 0;
  let hasCustomEufyCamera = cams.length === 0;
  let hasLiveCardTarget = cams.length === 0;
  /** @type {Array<ReturnType<Camera['toConfigSummary']>>|null} */
  const summaries = cams.length > 0 ? new Array(cams.length) : null;
  for (let i = 0; i < cams.length; i++) {
    const cam = cams[i];
    if (cam.usesEufyWs()) {
      hasEufyCameras = true;
      if (cam.getConfiguredMode() === CAMERA_MODES.CUSTOM) {
        hasCustomEufyCamera = true;
      }
    }
    if (cam.supportsLiveCardOverlay()) {
      hasLiveCardTarget = true;
    }
    if (summaries) {
      summaries[i] = cam.toConfigSummary();
    }
  }
  const frozenSummaries = summaries ? Object.freeze(summaries) : EMPTY_FROZEN_ARRAY;
  /** @type {ConfigPayloadBuilder<ReturnType<Camera['toConfigSummary']>>} */
  const builder = new ConfigPayloadBuilder(bridgeConfig);
  return builder
    .withBuildInfo({
      version: opts.version !== undefined ? opts.version : BRIDGE_VERSION,
      commit: opts.commit !== undefined ? opts.commit : BRIDGE_COMMIT,
      logLevel: opts.logLevel !== undefined ? opts.logLevel : ACTIVE_LOG_LEVEL_NAME,
    })
    .withVideoAndAudio()
    .withEufyRuntime({hasEufyCameras, hasCustomEufyCamera})
    .withOverlayAndWebhook({hasLiveCardTarget})
    .withCameras(frozenSummaries)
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
 * @returns {StatusPayload<
 *   import('../domain/camera/camera-summaries').CameraStatusSummary,
 *   ReturnType<typeof stations.buildSummaries>[number]
 * >}
 */
function buildStatusPayload(cams, opts = {}) {
  const shuttingDown = Boolean(opts.shuttingDown);
  const startMs = opts.startMs !== undefined ? opts.startMs : startedAtMs;
  const now = opts.now !== undefined ? opts.now : Date.now();
  let hasEufyCameras = cams.length === 0;
  let allFrigateOk = true;
  let allGo2rtcOk = true;
  /** @type {Array<import('../domain/camera/camera-summaries').CameraStatusSummary>|null} */
  const summaries = cams.length > 0 ? new Array(cams.length) : null;
  for (let i = 0; i < cams.length; i++) {
    const cam = cams[i];
    if (cam.usesEufyWs()) {
      hasEufyCameras = true;
    }
    if (!cam.isFrigateConnected()) {
      allFrigateOk = false;
    }
    if (!cam.isGo2rtcConnected()) {
      allGo2rtcOk = false;
    }
    if (summaries) {
      summaries[i] = cam.toStatusSummary(now);
    }
  }
  const wsConnected = opts.wsConnected !== undefined ? Boolean(opts.wsConnected) : isWsReady();
  const initialLoaded =
    opts.initialTelemetryLoaded !== undefined ? Boolean(opts.initialTelemetryLoaded) : isInitialTelemetryLoaded();
  const frigateOk =
    opts.frigateConnected !== undefined
      ? Boolean(opts.frigateConnected)
      : cams.length > 0
        ? allFrigateOk
        : isFrigateConnected();
  const go2rtcOk =
    opts.go2rtcConnected !== undefined
      ? Boolean(opts.go2rtcConnected)
      : cams.length > 0
        ? allGo2rtcOk
        : isGo2rtcConnected();
  const haWebhookConfigured =
    opts.haWebhookConfigured !== undefined ? Boolean(opts.haWebhookConfigured) : Boolean(cfg.ha_webhook_url);
  const stationItems = hasEufyCameras ? stations.buildSummaries(cams, wsConnected) : EMPTY_FROZEN_ARRAY;
  const frozenSummaries = summaries ? Object.freeze(summaries) : EMPTY_FROZEN_ARRAY;

  /**
   * @type {StatusPayloadBuilder<
   *   import('../domain/camera/camera-summaries').CameraStatusSummary,
   *   ReturnType<typeof stations.buildSummaries>[number]
   * >}
   */
  const builder = new StatusPayloadBuilder(now);
  return builder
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
    .withCameras(frozenSummaries)
    .build();
}

module.exports = {
  ConfigPayloadBuilder,
  StatusPayloadBuilder,
  buildConfigPayload,
  buildStatusPayload,
};
