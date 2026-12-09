// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure capability-gated payload assemblers (assembleConfigPayload and assembleStatusPayload) and
 * runtime facades (buildConfigPayload and buildStatusPayload) for GET/HEAD /api/config and /api/status.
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
 * Returns `EMPTY_FROZEN_ARRAY` when `items` is empty or omitted, or a frozen shallow array otherwise.
 *
 * @template TItem
 * @param {ReadonlyArray<TItem>|undefined} items - Candidate items array.
 * @returns {readonly TItem[]}
 */
function freezeArrayOrEmpty(items) {
  if (!items || items.length === 0) {
    return EMPTY_FROZEN_ARRAY;
  }
  return Object.isFrozen(items) ? items : Object.freeze([...items]);
}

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
 *   offline_grace_secs: number,
 *   low_battery_threshold: number|null,
 *   critical_battery_threshold: number|null,
 *   power_mode: string|null,
 *   streaming_quality: string|number|null,
 *   track_stuck_spotlight: boolean|null,
 *   forward_face_names: boolean|null,
 *   card_frigate_mask: boolean,
 *   card_show_on_live: boolean|null,
 *   ha_webhook_configured: boolean,
 *   cameras: readonly TCam[],
 * }> & Readonly<Record<string, unknown>>} ConfigPayload
 */

/**
 * Purely assembles and freezes the 28-key GET/HEAD /api/config JSON payload from any frozen
 * BridgeConfigBuilder configuration without reading module-level singletons.
 *
 * @template [TCam=Readonly<Record<string, unknown>>]
 * @param {Readonly<Record<string, unknown>>} bridgeConfig - Frozen bridge configuration object.
 * @param {{
 *   version?: string|null,
 *   commit?: string|null,
 *   logLevel?: string|null,
 *   hasEufyCameras?: boolean,
 *   hasCustomEufyCamera?: boolean,
 *   hasLiveCardTarget?: boolean,
 *   cameraSummaries?: ReadonlyArray<TCam>,
 * }} [opts={}] - Build metadata, aggregate capability flags, and per-camera config summaries.
 * @returns {ConfigPayload<TCam>}
 */
function assembleConfigPayload(bridgeConfig, opts = {}) {
  const hasEufyCameras = opts.hasEufyCameras !== undefined ? Boolean(opts.hasEufyCameras) : true;
  const hasCustomEufyCamera = Boolean(opts.hasCustomEufyCamera);
  const hasLiveCardTarget = opts.hasLiveCardTarget !== undefined ? Boolean(opts.hasLiveCardTarget) : true;
  /** @type {Record<string, unknown>} */
  const draft = {
    version: opts.version ?? null,
    commit: opts.commit ?? null,
    log_level: opts.logLevel ?? null,
    width: bridgeConfig.width,
    height: bridgeConfig.height,
    live_fps: bridgeConfig.live_fps,
    idle_fps: bridgeConfig.idle_fps,
    audio: Boolean(bridgeConfig.audio),
    hwaccel: bridgeConfig.activeHwaccel || null,
    use_rtsp: null,
    backfill_enabled: null,
    backfill_delay_secs: null,
    view_has_priority: null,
    instant_event_snapshot: null,
    snapshot_capture_delay_secs: null,
    view_cooldown_secs: null,
    telemetry_poll_secs: null,
    offline_grace_secs: Math.round(Number(bridgeConfig.offlineGraceMs) / MS_PER_SECOND),
    low_battery_threshold: null,
    critical_battery_threshold: null,
    power_mode: null,
    streaming_quality: null,
    track_stuck_spotlight: null,
    forward_face_names: null,
    card_frigate_mask: Boolean(bridgeConfig.card_frigate_mask),
    card_show_on_live: hasLiveCardTarget ? Boolean(bridgeConfig.card_show_on_live) : null,
    ha_webhook_configured: Boolean(bridgeConfig.ha_webhook_url),
    cameras: freezeArrayOrEmpty(opts.cameraSummaries),
  };
  if (hasEufyCameras) {
    draft.use_rtsp = Boolean(bridgeConfig.use_rtsp);
    draft.backfill_enabled = Boolean(bridgeConfig.backfill_enabled);
    draft.backfill_delay_secs = Math.round(Number(bridgeConfig.backfillDelayMs) / MS_PER_SECOND);
    draft.view_has_priority = Boolean(bridgeConfig.view_has_priority);
    draft.instant_event_snapshot = Boolean(bridgeConfig.instant_event_snapshot);
    draft.snapshot_capture_delay_secs = Math.round(Number(bridgeConfig.snapDelayMs) / MS_PER_SECOND);
    draft.view_cooldown_secs = Math.round(Number(bridgeConfig.cooldownMs) / MS_PER_SECOND);
    draft.telemetry_poll_secs = Math.round(Number(bridgeConfig.telemetryPollMs) / MS_PER_SECOND);
    draft.low_battery_threshold = bridgeConfig.low_battery_threshold;
    draft.critical_battery_threshold = bridgeConfig.critical_battery_threshold;
    draft.power_mode =
      bridgeConfig.power_mode === POWER_MODES.CUSTOM && !hasCustomEufyCamera
        ? POWER_MODES.KEEP
        : bridgeConfig.power_mode;
    draft.streaming_quality = bridgeConfig.streaming_quality;
    draft.track_stuck_spotlight = Boolean(bridgeConfig.track_stuck_spotlight);
    draft.forward_face_names = Boolean(bridgeConfig.forward_face_names);
  }
  return /** @type {ConfigPayload<TCam>} */ (Object.freeze(draft));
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
 * Builds the frozen 5-key upstream connectivity sub-object for `/api/status`, or returns `DEFAULT_STATUS_SERVICES`.
 *
 * @param {{
 *   hasEufyCameras: boolean,
 *   wsConnected: boolean,
 *   initialTelemetryLoaded: boolean,
 *   frigateConnected: boolean,
 *   go2rtcConnected: boolean,
 *   haWebhookConfigured: boolean,
 * }|undefined} svc - Upstream service connectivity flags.
 * @returns {StatusPayload['services']}
 */
function buildStatusServicesSummary(svc) {
  if (!svc) {
    return DEFAULT_STATUS_SERVICES;
  }
  return Object.freeze({
    ws_connected: svc.hasEufyCameras ? Boolean(svc.wsConnected) : null,
    initial_telemetry_loaded: svc.hasEufyCameras ? Boolean(svc.initialTelemetryLoaded) : null,
    frigate_connected: Boolean(svc.frigateConnected),
    go2rtc_connected: Boolean(svc.go2rtcConnected),
    ha_webhook_configured: Boolean(svc.haWebhookConfigured),
  });
}

/**
 * Purely assembles and freezes the 9-key GET/HEAD /api/status JSON payload while keeping
 * `summary` aggregate counts atomically derived from `cameraSummaries`.
 *
 * @template {Readonly<Record<string, unknown>>} [TCam=Readonly<Record<string, unknown>>]
 * @template [TStation=Readonly<Record<string, unknown>>]
 * @param {{
 *   now?: number,
 *   startMs?: number,
 *   shuttingDown?: boolean,
 *   version?: string|null,
 *   commit?: string|null,
 *   hasEufyCameras?: boolean,
 *   services?: {
 *     hasEufyCameras: boolean,
 *     wsConnected: boolean,
 *     initialTelemetryLoaded: boolean,
 *     frigateConnected: boolean,
 *     go2rtcConnected: boolean,
 *     haWebhookConfigured: boolean,
 *   },
 *   stationsSummary?: ReadonlyArray<TStation>,
 *   cameraSummaries?: ReadonlyArray<TCam>,
 * }} [opts={}] - Runtime metadata, service flags, station summaries, and per-camera status summaries.
 * @returns {StatusPayload<TCam, TStation>}
 */
function assembleStatusPayload(opts = {}) {
  const now = opts.now !== undefined ? opts.now : Date.now();
  const startMs = opts.startMs !== undefined ? opts.startMs : now;
  const shuttingDown = Boolean(opts.shuttingDown);
  const hasEufyCameras =
    opts.hasEufyCameras !== undefined
      ? Boolean(opts.hasEufyCameras)
      : Boolean(opts.services && opts.services.hasEufyCameras);
  const frozenCameras = freezeArrayOrEmpty(opts.cameraSummaries);
  const summary = frozenCameras.length > 0 ? buildCamerasAggregateSummary(frozenCameras) : EMPTY_CAMERAS_SUMMARY;
  return Object.freeze({
    ok: !shuttingDown,
    shutting_down: shuttingDown,
    version: opts.version ?? null,
    commit: opts.commit ?? null,
    uptime_secs: Math.max(0, Math.round((now - startMs) / MS_PER_SECOND)),
    services: buildStatusServicesSummary(opts.services),
    stations: hasEufyCameras ? freezeArrayOrEmpty(opts.stationsSummary) : EMPTY_FROZEN_ARRAY,
    summary,
    cameras: frozenCameras,
  });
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
    const card = cam.getCard();
    if (card.supportsLiveCardOverlay()) {
      hasLiveCardTarget = true;
    }
    if (summaries) {
      summaries[i] = cam.toConfigSummary();
    }
  }
  return assembleConfigPayload(bridgeConfig, {
    version: opts.version !== undefined ? opts.version : BRIDGE_VERSION,
    commit: opts.commit !== undefined ? opts.commit : BRIDGE_COMMIT,
    logLevel: opts.logLevel !== undefined ? opts.logLevel : ACTIVE_LOG_LEVEL_NAME,
    hasEufyCameras,
    hasCustomEufyCamera,
    hasLiveCardTarget,
    cameraSummaries: summaries ? Object.freeze(summaries) : EMPTY_FROZEN_ARRAY,
  });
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
    const telemetry = cam.getTelemetry();
    if (!telemetry.isFrigateConnected()) {
      allFrigateOk = false;
    }
    if (!telemetry.isGo2rtcConnected()) {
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

  return assembleStatusPayload({
    now,
    startMs,
    shuttingDown,
    version: BRIDGE_VERSION,
    commit: BRIDGE_COMMIT,
    hasEufyCameras,
    services: {
      hasEufyCameras,
      wsConnected,
      initialTelemetryLoaded: initialLoaded,
      frigateConnected: frigateOk,
      go2rtcConnected: go2rtcOk,
      haWebhookConfigured,
    },
    stationsSummary: stationItems,
    cameraSummaries: frozenSummaries,
  });
}

module.exports = {
  assembleConfigPayload,
  assembleStatusPayload,
  buildConfigPayload,
  buildStatusPayload,
};
