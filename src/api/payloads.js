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

const {
  cfg,
  BRIDGE_VERSION,
  BRIDGE_COMMIT,
  ACTIVE_LOG_LEVEL_NAME,
  CAMERA_MODES,
  POWER_MODES,
  MASK_FRIGATE_MODES,
  DEFAULT_PTZ_CONFIG,
  resolveRootMaskTrackingConfig,
} = require('../infra/config');
const {CAMERA_RUNTIME_STATUSES} = require('../domain/camera');
const {maskSecrets} = require('../infra/logger');
const {stations} = require('../domain/station');

/** @typedef {import("../domain/camera").Camera} Camera */
/**
 * @typedef {Readonly<{
 *   connected: boolean,
 *   motionCount: number,
 *   objectsCount: number,
 *   lastPushAt: number|null,
 * }>} PrivacyMaskSyncSummary
 */
/**
 * @typedef {Readonly<{
 *   isEufyReady: () => boolean,
 *   isEufyTelemetryLoaded: () => boolean,
 *   isFrigateConnected: () => boolean,
 *   getCameraPrivacyMaskSyncSummary: (camName: string) => PrivacyMaskSyncSummary,
 *   isGo2rtcConnected: () => boolean,
 * }>} StatusSources
 */

/** @type {PrivacyMaskSyncSummary} */
const DISCONNECTED_PRIVACY_MASK_SYNC_SUMMARY = Object.freeze({
  connected: false,
  motionCount: 0,
  objectsCount: 0,
  lastPushAt: null,
});

/** @type {StatusSources} */
const DISCONNECTED_STATUS_SOURCES = Object.freeze({
  isEufyReady: () => false,
  isEufyTelemetryLoaded: () => false,
  isFrigateConnected: () => false,
  getCameraPrivacyMaskSyncSummary: () => DISCONNECTED_PRIVACY_MASK_SYNC_SUMMARY,
  isGo2rtcConnected: () => false,
});

const MS_PER_SECOND = 1000;
const TENTHS_ROUNDING_FACTOR = 10;
const startedAtMs = Date.now();
/** @type {readonly never[]} */
const EMPTY_FROZEN_ARRAY = Object.freeze([]);
const DEFAULT_ROOT_MASK_TRACKING = resolveRootMaskTrackingConfig({});
const DEFAULT_ROOT_MASK_TRACKING_SUMMARY = Object.freeze({
  enabled: DEFAULT_ROOT_MASK_TRACKING.enabled,
  detector: DEFAULT_ROOT_MASK_TRACKING.detector,
  fallback_detector: DEFAULT_ROOT_MASK_TRACKING.fallbackDetector,
  probe_interval_secs: DEFAULT_ROOT_MASK_TRACKING.probeIntervalMs / MS_PER_SECOND,
  settle_secs: DEFAULT_ROOT_MASK_TRACKING.settleMs / MS_PER_SECOND,
  miss_threshold: DEFAULT_ROOT_MASK_TRACKING.missThreshold,
  worker_idle_unload_secs: Math.round(DEFAULT_ROOT_MASK_TRACKING.workerIdleUnloadMs / MS_PER_SECOND),
  debug_overlay: DEFAULT_ROOT_MASK_TRACKING.debugOverlay,
  debug_color: DEFAULT_ROOT_MASK_TRACKING.debugColor,
  ir_mode: DEFAULT_ROOT_MASK_TRACKING.irMode,
  ir_confidence_boost: DEFAULT_ROOT_MASK_TRACKING.irConfidenceBoost,
});
/** @type {WeakMap<object, typeof DEFAULT_ROOT_MASK_TRACKING_SUMMARY>} */
const rootMaskTrackingSummaryCache = new WeakMap();
const DEFAULT_ROOT_PTZ_SUMMARY = Object.freeze({
  enabled: DEFAULT_PTZ_CONFIG.enabled,
  step_ms: DEFAULT_PTZ_CONFIG.stepMs,
  max_steps: DEFAULT_PTZ_CONFIG.maxSteps,
  presets: DEFAULT_PTZ_CONFIG.presets,
  home_preset: DEFAULT_PTZ_CONFIG.homePreset,
  expose_calibrate: DEFAULT_PTZ_CONFIG.exposeCalibrate,
});
/** @type {WeakMap<object, typeof DEFAULT_ROOT_PTZ_SUMMARY>} */
const rootPtzSummaryCache = new WeakMap();

const DEFAULT_STATUS_SERVICES = Object.freeze({
  eufy_adapter: null,
  eufy_connected: null,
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
 * Returns true when a resolved root mask-tracking config matches all default values.
 *
 * @param {import('../infra/config/camera-config').RootMaskTrackingConfig} mt - Resolved root mask tracking config.
 * @returns {boolean}
 */
function isDefaultRootMaskTracking(mt) {
  return (
    mt.enabled === DEFAULT_ROOT_MASK_TRACKING.enabled &&
    mt.detector === DEFAULT_ROOT_MASK_TRACKING.detector &&
    mt.fallbackDetector === DEFAULT_ROOT_MASK_TRACKING.fallbackDetector &&
    mt.probeIntervalMs === DEFAULT_ROOT_MASK_TRACKING.probeIntervalMs &&
    mt.settleMs === DEFAULT_ROOT_MASK_TRACKING.settleMs &&
    mt.missThreshold === DEFAULT_ROOT_MASK_TRACKING.missThreshold &&
    mt.workerIdleUnloadMs === DEFAULT_ROOT_MASK_TRACKING.workerIdleUnloadMs &&
    mt.debugOverlay === DEFAULT_ROOT_MASK_TRACKING.debugOverlay &&
    mt.debugColor === DEFAULT_ROOT_MASK_TRACKING.debugColor &&
    mt.irMode === DEFAULT_ROOT_MASK_TRACKING.irMode &&
    mt.irConfidenceBoost === DEFAULT_ROOT_MASK_TRACKING.irConfidenceBoost
  );
}

/**
 * Formats and memoizes root `mask_tracking` defaults into a frozen snake_case `/api/config` summary object,
 * reusing `DEFAULT_ROOT_MASK_TRACKING_SUMMARY` when values match defaults so steady polls avoid extra freezes.
 *
 * @param {unknown} rawTracking - Resolved `bridgeConfig.mask_tracking` object.
 * @returns {typeof DEFAULT_ROOT_MASK_TRACKING_SUMMARY}
 */
function formatRootMaskTrackingSummary(rawTracking) {
  if (!rawTracking || typeof rawTracking !== 'object') {
    return DEFAULT_ROOT_MASK_TRACKING_SUMMARY;
  }
  const cached = rootMaskTrackingSummaryCache.get(rawTracking);
  if (cached) {
    return cached;
  }
  const mt = /** @type {import('../infra/config/camera-config').RootMaskTrackingConfig} */ (rawTracking);
  if (isDefaultRootMaskTracking(mt)) {
    rootMaskTrackingSummaryCache.set(rawTracking, DEFAULT_ROOT_MASK_TRACKING_SUMMARY);
    return DEFAULT_ROOT_MASK_TRACKING_SUMMARY;
  }
  const summary = Object.freeze({
    enabled: mt.enabled ?? null,
    detector: mt.detector ?? null,
    fallback_detector: mt.fallbackDetector,
    probe_interval_secs: mt.probeIntervalMs / MS_PER_SECOND,
    settle_secs: mt.settleMs / MS_PER_SECOND,
    miss_threshold: mt.missThreshold,
    worker_idle_unload_secs: Math.round(mt.workerIdleUnloadMs / MS_PER_SECOND),
    debug_overlay: mt.debugOverlay,
    debug_color: mt.debugColor,
    ir_mode: mt.irMode,
    ir_confidence_boost: mt.irConfidenceBoost,
  });
  rootMaskTrackingSummaryCache.set(rawTracking, summary);
  return summary;
}

/**
 * Formats and memoizes root `ptz` defaults into a frozen snake_case `/api/config` summary object, reusing
 * `DEFAULT_ROOT_PTZ_SUMMARY` without extra freezes when values match defaults.
 *
 * @param {unknown} rawPtz - Resolved `bridgeConfig.ptz` object.
 * @returns {typeof DEFAULT_ROOT_PTZ_SUMMARY}
 */
function formatRootPtzSummary(rawPtz) {
  if (!rawPtz || typeof rawPtz !== 'object' || rawPtz === DEFAULT_PTZ_CONFIG) {
    return DEFAULT_ROOT_PTZ_SUMMARY;
  }
  const cached = rootPtzSummaryCache.get(rawPtz);
  if (cached) {
    return cached;
  }
  const ptz = /** @type {import('../infra/config/ptz-config').PtzConfig} */ (rawPtz);
  if (
    ptz.enabled === DEFAULT_PTZ_CONFIG.enabled &&
    ptz.stepMs === DEFAULT_PTZ_CONFIG.stepMs &&
    ptz.maxSteps === DEFAULT_PTZ_CONFIG.maxSteps &&
    ptz.presets === DEFAULT_PTZ_CONFIG.presets &&
    ptz.homePreset === DEFAULT_PTZ_CONFIG.homePreset &&
    ptz.exposeCalibrate === DEFAULT_PTZ_CONFIG.exposeCalibrate
  ) {
    rootPtzSummaryCache.set(rawPtz, DEFAULT_ROOT_PTZ_SUMMARY);
    return DEFAULT_ROOT_PTZ_SUMMARY;
  }
  const summary = Object.freeze({
    enabled: ptz.enabled,
    step_ms: ptz.stepMs,
    max_steps: ptz.maxSteps,
    presets: ptz.presets,
    home_preset: ptz.homePreset,
    expose_calibrate: ptz.exposeCalibrate,
  });
  rootPtzSummaryCache.set(rawPtz, summary);
  return summary;
}

/**
 * Returns `value` when it is a non-empty string, otherwise null.
 *
 * @param {unknown} value - Candidate string field.
 * @returns {string|null}
 */
function readNonEmptyString(value) {
  return typeof value === 'string' && value ? value : null;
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
 *   eufy_adapter: string|null,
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
 *   mask_tracking: typeof DEFAULT_ROOT_MASK_TRACKING_SUMMARY,
 *   mask_model_path: string|null,
 *   mask_detector_url: string|null,
 *   mask_detector_model: string|null,
 *   mask_detector_token_configured: boolean,
 *   mask_detector_timeout_ms: number|null,
 *   ptz: typeof DEFAULT_ROOT_PTZ_SUMMARY|null,
 *   ha_webhook_configured: boolean,
 *   cameras: readonly TCam[],
 * }> & Readonly<Record<string, unknown>>} ConfigPayload
 */

/**
 * Purely assembles and freezes the 36-key GET/HEAD /api/config JSON payload (including experimental Layer 2 HTTP
 * mask detector settings with masked URL credentials and boolean token presence) from any frozen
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
  const maskModelPath =
    typeof bridgeConfig.mask_model_path === 'string' && bridgeConfig.mask_model_path
      ? bridgeConfig.mask_model_path
      : null;
  const rawMaskDetectorUrl =
    typeof bridgeConfig.mask_detector_url === 'string' ? bridgeConfig.mask_detector_url.trim() : '';
  const maskDetectorUrl = rawMaskDetectorUrl ? maskSecrets(rawMaskDetectorUrl) : null;
  const rawMaskDetectorModel =
    typeof bridgeConfig.mask_detector_model === 'string' ? bridgeConfig.mask_detector_model.trim() : '';
  const maskDetectorModel = maskDetectorUrl && rawMaskDetectorModel ? rawMaskDetectorModel : null;
  const maskDetectorTokenConfigured =
    Boolean(maskDetectorUrl) &&
    typeof bridgeConfig.mask_detector_token === 'string' &&
    bridgeConfig.mask_detector_token.trim().length > 0;
  const maskDetectorTimeoutMs =
    maskDetectorUrl &&
    typeof bridgeConfig.mask_detector_timeout_ms === 'number' &&
    Number.isFinite(bridgeConfig.mask_detector_timeout_ms)
      ? bridgeConfig.mask_detector_timeout_ms
      : null;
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
    eufy_adapter: null,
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
    mask_tracking: formatRootMaskTrackingSummary(bridgeConfig.mask_tracking),
    mask_model_path: maskModelPath,
    mask_detector_url: maskDetectorUrl,
    mask_detector_model: maskDetectorModel,
    mask_detector_token_configured: maskDetectorTokenConfigured,
    mask_detector_timeout_ms: maskDetectorTimeoutMs,
    ptz: null,
    ha_webhook_configured: Boolean(bridgeConfig.ha_webhook_url),
    cameras: freezeArrayOrEmpty(opts.cameraSummaries),
  };
  if (hasEufyCameras) {
    draft.eufy_adapter = readNonEmptyString(bridgeConfig.eufy_adapter);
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
    draft.ptz = formatRootPtzSummary(bridgeConfig.ptz);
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
 *     eufy_adapter: string|null,
 *     eufy_connected: boolean|null,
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
 * Builds the frozen 6-key upstream connectivity sub-object for `/api/status`, or returns `DEFAULT_STATUS_SERVICES`.
 *
 * @param {{
 *   hasEufyCameras: boolean,
 *   eufyAdapter?: string|null,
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
    eufy_adapter: svc.hasEufyCameras ? (svc.eufyAdapter ?? null) : null,
    eufy_connected: svc.hasEufyCameras ? Boolean(svc.wsConnected) : null,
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
 *     eufyAdapter?: string|null,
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
 *   eufyAdapter?: string|null,
 *   wsConnected?: boolean,
 *   initialTelemetryLoaded?: boolean,
 *   frigateConnected?: boolean,
 *   go2rtcConnected?: boolean,
 *   haWebhookConfigured?: boolean,
 *   statusSources?: StatusSources|null,
 * }} [opts={}] - Status timing, shutdown, injected status port, and optional synthetic health overrides.
 * @returns {StatusPayload<
 *   import('../domain/camera/camera-summaries').CameraStatusSummary,
 *   ReturnType<typeof stations.buildSummaries>[number]
 * >}
 */
function buildStatusPayload(cams, opts = {}) {
  const sources = opts.statusSources || DISCONNECTED_STATUS_SOURCES;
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
  const eufyAdapter = opts.eufyAdapter !== undefined ? opts.eufyAdapter : cfg.eufy_adapter;
  const wsConnected = opts.wsConnected !== undefined ? Boolean(opts.wsConnected) : Boolean(sources.isEufyReady());
  const initialLoaded =
    opts.initialTelemetryLoaded !== undefined
      ? Boolean(opts.initialTelemetryLoaded)
      : Boolean(sources.isEufyTelemetryLoaded());
  const frigateOk =
    opts.frigateConnected !== undefined
      ? Boolean(opts.frigateConnected)
      : cams.length > 0
        ? allFrigateOk
        : Boolean(sources.isFrigateConnected());
  const go2rtcOk =
    opts.go2rtcConnected !== undefined
      ? Boolean(opts.go2rtcConnected)
      : cams.length > 0
        ? allGo2rtcOk
        : Boolean(sources.isGo2rtcConnected());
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
      eufyAdapter,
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

/**
 * Collects unique non-empty detector backend names for a camera from active masks and configured masks.
 *
 * @param {ReadonlyArray<import('../domain/mask-states').ActivePrivacyMask>} activeMasks - Active tracked masks.
 * @param {ReadonlyArray<Readonly<Record<string, unknown>>>} configuredMasks - Camera config privacy_masks summaries.
 * @returns {readonly string[]}
 */
function collectMaskBackends(activeMasks, configuredMasks) {
  /** @type {string[]} */
  const backends = [];
  for (let i = 0; i < configuredMasks.length; i++) {
    const det = configuredMasks[i].detector;
    if (typeof det === 'string' && det && !backends.includes(det)) {
      backends.push(det);
    }
  }
  for (let i = 0; i < activeMasks.length; i++) {
    const det = activeMasks[i].detector;
    if (det && !backends.includes(det)) {
      backends.push(det);
    }
  }
  return backends.length > 0 ? Object.freeze(backends) : EMPTY_FROZEN_ARRAY;
}

/**
 * Formats one active tracked mask instance into a frozen snake_case `/api/masks` entry.
 *
 * @param {import('../domain/mask-states').ActivePrivacyMask} mask - Active tracked privacy mask.
 * @returns {Readonly<{
 *   id: string,
 *   instance_index: number,
 *   frigate_key: string,
 *   target: string,
 *   backend: string,
 *   detector: string,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   frigate_mask: 'none'|'motion'|'objects'|'both',
 *   status: string,
 *   box: import('../domain/mask-states').NormalizedBox,
 *   cover_box: import('../domain/mask-states').NormalizedBox,
 *   frigate_box: import('../domain/mask-states').NormalizedBox,
 *   polygon: import('../infra/config/camera-config').NormalizedPolygon,
 *   cover_polygon: import('../infra/config/camera-config').NormalizedPolygon,
 *   frigate_polygon: import('../infra/config/camera-config').NormalizedPolygon,
 *   score: number,
 *   miss_count: number,
 *   updated_at: number,
 * }>}
 */
function formatActiveMaskSummary(mask) {
  return Object.freeze({
    id: mask.id,
    instance_index: mask.instanceIndex,
    frigate_key: mask.frigateKey,
    target: mask.target,
    backend: mask.detector,
    detector: mask.detector,
    cover: mask.cover,
    frigate_mask: mask.frigateMask,
    status: mask.status,
    box: mask.box,
    cover_box: mask.coverBox,
    frigate_box: mask.frigateBox,
    polygon: mask.polygon,
    cover_polygon: mask.coverPolygon,
    frigate_polygon: mask.frigatePolygon,
    score: mask.score,
    miss_count: mask.missCount,
    updated_at: mask.updatedAt,
  });
}

/**
 * Formats one sub-threshold candidate preview detection for `GET /api/masks`.
 *
 * @param {import('../domain/mask-states').CandidatePrivacyMask} cand - Sub-threshold candidate record.
 * @returns {Readonly<{
 *   id: string,
 *   target: string,
 *   backend: string,
 *   box: import('../domain/mask-states').NormalizedBox,
 *   polygon: import('../infra/config/camera-config').NormalizedPolygon,
 *   score: number,
 *   min_confidence: number,
 * }>}
 */
function formatCandidateMaskSummary(cand) {
  return Object.freeze({
    id: cand.id,
    target: cand.target,
    backend: cand.detector,
    box: cand.box,
    polygon: cand.polygon,
    score: cand.score,
    min_confidence: cand.minConfidence,
  });
}

/**
 * Builds the frozen per-camera privacy mask status summary returned inside `GET /api/masks` and
 * `POST /api/masks/:camera/probe`.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @param {StatusSources|null} [statusSources=DISCONNECTED_STATUS_SOURCES] - Injected upstream health port.
 * @returns {Readonly<{
 *   name: string,
 *   title: string,
 *   enabled: boolean,
 *   has_snapshot: boolean,
 *   state: string|null,
 *   state_changed_at: number|null,
 *   settling_remaining_secs: number|null,
 *   has_dynamic_masks: boolean,
 *   has_active_covers: boolean,
 *   backend: string|null,
 *   backends: readonly string[],
 *   debug_overlay: 'off'|'outline'|'grid'|'full'|null,
 *   debug_ttl_remaining_secs: number|null,
 *   debug_color: 'yellow'|'magenta'|'cyan'|null,
 *   frigate_sync: Readonly<{
 *     connected: boolean,
 *     configured_count: number,
 *     motion_count: number,
 *     objects_count: number,
 *     synced: boolean,
 *     last_push_at: number|null,
 *   }>,
 *   hints: readonly Readonly<{
 *     id: string,
 *     approx_box: import('../domain/mask-states').NormalizedBox,
 *     polygon?: import('../infra/config/camera-config').NormalizedPolygon,
 *   }>[],
 *   mask_states: readonly Readonly<{ id: string, status: string, miss_count: number, instance_count: number }>[],
 *   masks: readonly ReturnType<typeof formatActiveMaskSummary>[],
 *   candidates: readonly ReturnType<typeof formatCandidateMaskSummary>[],
 * }>}
 */
function buildCameraMasksSummary(cam, now = Date.now(), statusSources = DISCONNECTED_STATUS_SOURCES) {
  const sources = statusSources || DISCONNECTED_STATUS_SOURCES;
  const tracker = cam.getPrivacyMasks();
  const hasSnapshot = cam.getFrames().hasValidSnapshotFrame();
  const syncState = sources.getCameraPrivacyMaskSyncSummary(cam.getName());
  if (!tracker) {
    return Object.freeze({
      name: cam.getName(),
      title: cam.getDisplayTitle(),
      enabled: false,
      has_snapshot: hasSnapshot,
      state: null,
      state_changed_at: null,
      settling_remaining_secs: null,
      has_dynamic_masks: false,
      has_active_covers: false,
      backend: null,
      backends: EMPTY_FROZEN_ARRAY,
      debug_overlay: null,
      debug_ttl_remaining_secs: null,
      debug_color: null,
      frigate_sync: Object.freeze({
        connected: syncState.connected,
        configured_count: 0,
        motion_count: 0,
        objects_count: 0,
        synced: false,
        last_push_at: null,
      }),
      hints: EMPTY_FROZEN_ARRAY,
      mask_states: EMPTY_FROZEN_ARRAY,
      masks: EMPTY_FROZEN_ARRAY,
      candidates: EMPTY_FROZEN_ARRAY,
    });
  }
  const activeMasks = tracker.getActiveMasks();
  const cfgSummary = cam.toConfigSummary();
  const configuredMasks = Array.isArray(cfgSummary.privacy_masks)
    ? /** @type {ReadonlyArray<Readonly<Record<string, unknown>>>} */ (cfgSummary.privacy_masks)
    : EMPTY_FROZEN_ARRAY;
  const frigateConfiguredCount = configuredMasks.filter(
    (m) => typeof m.frigate_mask === 'string' && m.frigate_mask !== MASK_FRIGATE_MODES.NONE
  ).length;
  const backends = collectMaskBackends(activeMasks, configuredMasks);
  const rawHints = tracker.getConfiguredHints();
  const hints =
    rawHints.length > 0
      ? Object.freeze(
          rawHints.map((h) =>
            h.polygon
              ? Object.freeze({id: h.id, approx_box: h.approxBox, polygon: h.polygon})
              : Object.freeze({id: h.id, approx_box: h.approxBox})
          )
        )
      : EMPTY_FROZEN_ARRAY;
  const rawStates = tracker.getMaskStates();
  const maskStates =
    rawStates.length > 0
      ? Object.freeze(
          rawStates.map((s) =>
            Object.freeze({
              id: s.id,
              status: s.status,
              miss_count: s.missCount,
              instance_count: s.instanceCount,
            })
          )
        )
      : EMPTY_FROZEN_ARRAY;
  const formattedMasks =
    activeMasks.length > 0 ? Object.freeze(activeMasks.map(formatActiveMaskSummary)) : EMPTY_FROZEN_ARRAY;
  const rawCandidates = tracker.getCandidateMasks();
  const formattedCandidates =
    rawCandidates.length > 0 ? Object.freeze(rawCandidates.map(formatCandidateMaskSummary)) : EMPTY_FROZEN_ARRAY;
  const settlingSecs =
    Math.round((tracker.getSettlingRemainingMs(now) / MS_PER_SECOND) * TENTHS_ROUNDING_FACTOR) / TENTHS_ROUNDING_FACTOR;
  const debugRemainingMs = tracker.getDebugOverlayRemainingMs(now);
  const debugTtlRemainingSecs = debugRemainingMs > 0 ? Math.ceil(debugRemainingMs / MS_PER_SECOND) : null;
  const frigateSync = Object.freeze({
    connected: syncState.connected,
    configured_count: frigateConfiguredCount,
    motion_count: syncState.motionCount,
    objects_count: syncState.objectsCount,
    synced:
      frigateConfiguredCount > 0 && syncState.connected && (syncState.motionCount > 0 || syncState.objectsCount > 0),
    last_push_at: syncState.lastPushAt,
  });

  return Object.freeze({
    name: cam.getName(),
    title: cam.getDisplayTitle(),
    enabled: true,
    has_snapshot: hasSnapshot,
    state: tracker.getState(),
    state_changed_at: tracker.getStateChangedAt(),
    settling_remaining_secs: settlingSecs,
    has_dynamic_masks: tracker.hasDynamicMasks(),
    has_active_covers: tracker.hasActiveCovers(),
    backend: backends.length > 0 ? backends[0] : null,
    backends,
    debug_overlay: tracker.getEffectiveDebugOverlay(now),
    debug_ttl_remaining_secs: debugTtlRemainingSecs,
    debug_color: tracker.getDebugColor(),
    frigate_sync: frigateSync,
    hints,
    mask_states: maskStates,
    masks: formattedMasks,
    candidates: formattedCandidates,
  });
}

/**
 * Builds the frozen JSON payload returned by GET/HEAD /api/masks across all configured cameras.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {{
 *   bridgeConfig?: Readonly<Record<string, unknown>>,
 *   now?: number,
 *   statusSources?: StatusSources|null,
 * }} [opts={}] - Optional clock, status port, and synthetic bridge configuration overrides.
 * @returns {Readonly<{
 *   ok: true,
 *   width: number,
 *   height: number,
 *   cameras: readonly ReturnType<typeof buildCameraMasksSummary>[],
 * }>}
 */
function buildMasksPayload(cams, opts = {}) {
  const sources = opts.statusSources || DISCONNECTED_STATUS_SOURCES;
  const bridgeConfig = opts.bridgeConfig || cfg;
  const now = opts.now !== undefined ? opts.now : Date.now();
  const cameraSummaries =
    cams.length > 0 ? Object.freeze(cams.map((cam) => buildCameraMasksSummary(cam, now, sources))) : EMPTY_FROZEN_ARRAY;
  return Object.freeze({
    ok: true,
    width: Number(bridgeConfig.width) || 0,
    height: Number(bridgeConfig.height) || 0,
    cameras: cameraSummaries,
  });
}

module.exports = {
  DISCONNECTED_STATUS_SOURCES,
  assembleConfigPayload,
  assembleStatusPayload,
  buildConfigPayload,
  buildStatusPayload,
  buildCameraMasksSummary,
  buildMasksPayload,
};
