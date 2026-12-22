// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure read-only configuration, privacy-mask, startup banner, and backfill query projections for one Camera.
 */
'use strict';

const {SLEEP_SCREENS, DEFAULT_PTZ_CONFIG, resolveCameraCapabilities} = require('../../infra/config');

const MS_PER_SECOND = 1000;

/** @type {readonly never[]} */
const EMPTY_FROZEN_ARRAY = Object.freeze([]);
const DEFAULT_CAMERA_PTZ_SUMMARY = Object.freeze({
  enabled: DEFAULT_PTZ_CONFIG.enabled,
  step_ms: DEFAULT_PTZ_CONFIG.stepMs,
  max_steps: DEFAULT_PTZ_CONFIG.maxSteps,
  presets: DEFAULT_PTZ_CONFIG.presets,
  home_preset: DEFAULT_PTZ_CONFIG.homePreset,
  expose_calibrate: DEFAULT_PTZ_CONFIG.exposeCalibrate,
});
/** @type {WeakMap<object, Readonly<Record<string, unknown>>>} */
const cameraMaskTrackingSummaryCache = new WeakMap();
/** @type {WeakMap<object, readonly Readonly<Record<string, unknown>>[]>} */
const cameraPrivacyMasksSummaryCache = new WeakMap();
/** @type {WeakMap<object, typeof DEFAULT_CAMERA_PTZ_SUMMARY>} */
const cameraPtzSummaryCache = new WeakMap();

/**
 * @typedef {{
 *   name: string,
 *   serial: string,
 *   explicitSerial?: string,
 *   displayTitle: string,
 *   stationSerial: string,
 *   capabilities?: import('../../infra/config/camera-config').CameraCapabilities,
 *   directRtsp?: boolean,
 *   alwaysBackfill?: boolean,
 *   backfillDownloads?: boolean,
 *   mode: string,
 *   priority: number,
 *   useRtsp: boolean,
 *   rtspCapable: boolean,
 *   maskedRtspUrl: string,
 *   baseHoldMs: number,
 *   configuredEventSecs: number,
 *   endEarly: boolean,
 *   timers: import('../../infra/config/camera-config').CameraTimersConfig,
 *   startupSnapshot: unknown,
 *   preserveAspect: boolean,
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 *   maskTracking?: import('../../infra/config/camera-config').MaskTrackingConfig,
 *   privacyMasks?: ReadonlyArray<import('../../infra/config/camera-config').PrivacyMaskConfig>,
 *   ptzConfig?: import('../../infra/config/ptz-config').PtzConfig,
 * }} CameraConfigSummaryContext
 */

/**
 * Resolves a frozen CameraCapabilities stamp from a summary context (reusing `ctx.capabilities` when present).
 *
 * @param {{
 *   capabilities?: import('../../infra/config/camera-config').CameraCapabilities,
 *   directRtsp?: boolean,
 *   serial?: string,
 *   useRtsp?: boolean,
 *   alwaysBackfill?: boolean,
 *   backfillDownloads?: boolean,
 * }} ctx - Summary builder context.
 * @returns {import('../../infra/config/camera-config').CameraCapabilities}
 */
function resolveSummaryCapabilities(ctx) {
  if (ctx.capabilities && typeof ctx.capabilities === 'object') {
    return ctx.capabilities;
  }
  return resolveCameraCapabilities({
    rtspDirect: Boolean(ctx.directRtsp),
    serial: ctx.serial || '',
    useRtsp: Boolean(ctx.useRtsp),
    alwaysBackfill: Boolean(ctx.alwaysBackfill),
    backfillDownloads: Boolean(ctx.backfillDownloads),
    powerWorkingMode: null,
  });
}

/**
 * Determines whether a camera needs a brief startup snapshot probe on boot.
 *
 * @param {string} sleepScreen - Resolved sleep_screen mode ('snapshot', 'slate', 'black').
 * @param {boolean|string} startupMode - Configured startup_snapshot setting.
 * @param {Uint8Array|null} cachedFrame - Cached YUV420p frame loaded from disk, if any.
 * @returns {boolean}
 */
function shouldProbeStartupSnapshot(sleepScreen, startupMode, cachedFrame) {
  return sleepScreen === SLEEP_SCREENS.SNAPSHOT
    ? startupMode === 'always' || (Boolean(startupMode) && cachedFrame === null)
    : false;
}

/**
 * Formats and memoizes one frozen `MaskTrackingConfig` into its snake_case `/api/config` summary object.
 *
 * @param {import('../../infra/config/camera-config').MaskTrackingConfig} mt - Resolved per-camera mask tracking config.
 * @returns {Readonly<Record<string, unknown>>}
 */
function formatCameraMaskTrackingSummary(mt) {
  const cached = cameraMaskTrackingSummaryCache.get(mt);
  if (cached) {
    return cached;
  }
  const summary = Object.freeze({
    enabled: Boolean(mt.enabled),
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
  cameraMaskTrackingSummaryCache.set(mt, summary);
  return summary;
}

/**
 * Formats one frozen `PrivacyMaskConfig` entry into its snake_case `/api/config` summary object.
 *
 * @param {import('../../infra/config/camera-config').PrivacyMaskConfig} mask - Resolved privacy mask entry.
 * @returns {Readonly<Record<string, unknown>>}
 */
function formatPrivacyMaskSummary(mask) {
  return Object.freeze({
    id: mask.id,
    target: mask.target,
    detector: mask.detector,
    approx_box: mask.approxBox ?? null,
    search_scope: mask.searchScope,
    min_confidence: mask.minConfidence,
    max_instances: mask.maxInstances,
    cover: mask.cover,
    frigate_mask: mask.frigateMask,
    padding: mask.padding,
    frigate_bottom_pad: mask.frigateBottomPad,
    max_aspect_ratio_drift: mask.maxAspectRatioDrift,
    max_area_ratio_drift: mask.maxAreaRatioDrift,
  });
}

/**
 * Formats and memoizes a camera's resolved `privacyMasks` list for `/api/config` (reusing `EMPTY_FROZEN_ARRAY`).
 *
 * @param {ReadonlyArray<import('../../infra/config/camera-config').PrivacyMaskConfig>|undefined} masks - Mask configs.
 * @returns {readonly Readonly<Record<string, unknown>>[]}
 */
function formatCameraPrivacyMasksSummary(masks) {
  if (!Array.isArray(masks) || masks.length === 0) {
    return EMPTY_FROZEN_ARRAY;
  }
  const cached = cameraPrivacyMasksSummaryCache.get(masks);
  if (cached) {
    return cached;
  }
  const formatted = Object.freeze(masks.map(formatPrivacyMaskSummary));
  cameraPrivacyMasksSummaryCache.set(masks, formatted);
  return formatted;
}

/**
 * Formats and memoizes one frozen `PtzConfig` into its snake_case `/api/config` summary object, reusing
 * `DEFAULT_CAMERA_PTZ_SUMMARY` without allocating when unchanged from defaults.
 *
 * @param {import('../../infra/config/ptz-config').PtzConfig|undefined} ptz - Resolved per-camera PTZ config.
 * @returns {typeof DEFAULT_CAMERA_PTZ_SUMMARY}
 */
function formatCameraPtzSummary(ptz) {
  if (!ptz || ptz === DEFAULT_PTZ_CONFIG) {
    return DEFAULT_CAMERA_PTZ_SUMMARY;
  }
  const cached = cameraPtzSummaryCache.get(ptz);
  if (cached) {
    return cached;
  }
  if (
    ptz.enabled === DEFAULT_PTZ_CONFIG.enabled &&
    ptz.stepMs === DEFAULT_PTZ_CONFIG.stepMs &&
    ptz.maxSteps === DEFAULT_PTZ_CONFIG.maxSteps &&
    ptz.presets === DEFAULT_PTZ_CONFIG.presets &&
    ptz.homePreset === DEFAULT_PTZ_CONFIG.homePreset &&
    ptz.exposeCalibrate === DEFAULT_PTZ_CONFIG.exposeCalibrate
  ) {
    cameraPtzSummaryCache.set(ptz, DEFAULT_CAMERA_PTZ_SUMMARY);
    return DEFAULT_CAMERA_PTZ_SUMMARY;
  }
  const summary = Object.freeze({
    enabled: ptz.enabled,
    step_ms: ptz.stepMs,
    max_steps: ptz.maxSteps,
    presets: ptz.presets,
    home_preset: ptz.homePreset,
    expose_calibrate: ptz.exposeCalibrate,
  });
  cameraPtzSummaryCache.set(ptz, summary);
  return summary;
}

/**
 * Builds an immutable 39-key sanitized summary of one camera's effective configuration for GET /api/config,
 * nulling inapplicable capability slices on direct-RTSP and backfill-only cameras without duplicating the schema.
 *
 * @param {CameraConfigSummaryContext} ctx - Camera identity, mode/timer settings, and composed card/telemetry models.
 * @returns {Readonly<Record<string, unknown>>}
 */
function buildCameraConfigSummary(ctx) {
  const caps = resolveSummaryCapabilities(ctx);
  const {usesEufyWs, backfillOnlyOnEvent, supportsBackfill, supportsTelemetry} = caps;
  const cardCfg = ctx.card.toConfigSummary();
  const canProbeSnapshot = usesEufyWs && ctx.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT;
  const privacyMasks = formatCameraPrivacyMasksSummary(ctx.privacyMasks);
  const maskTracking =
    privacyMasks.length > 0 && ctx.maskTracking ? formatCameraMaskTrackingSummary(ctx.maskTracking) : null;
  /** @type {Record<string, unknown>} */
  const draft = {
    name: ctx.name,
    serial: usesEufyWs ? ctx.serial : ctx.explicitSerial || null,
    title: ctx.displayTitle,
    station_serial: usesEufyWs ? ctx.stationSerial || null : null,
    mode: ctx.mode,
    priority: usesEufyWs ? ctx.priority : null,
    use_rtsp: Boolean(ctx.useRtsp),
    rtsp_capable: ctx.rtspCapable,
    rtsp_url: !usesEufyWs || ctx.useRtsp ? ctx.maskedRtspUrl || null : null,
    backfill_only: null,
    backfill_enabled: null,
    hold_secs: null,
    stream_max_secs: null,
    frigate_event_secs: null,
    end_early: null,
    idle_timeout_secs: null,
    view_linger_secs: null,
    view_max_secs: null,
    low_battery_threshold: null,
    critical_battery_threshold: null,
    low_battery_hold_secs: null,
    low_battery_wake_on_view: null,
    power_mode: null,
    recording_clip_length: null,
    recording_end_early: null,
    recording_retrigger_interval: null,
    streaming_quality: null,
    track_stuck_spotlight: null,
    card_theme: cardCfg.card_theme,
    card_position: cardCfg.card_position,
    sleep_screen: cardCfg.sleep_screen,
    startup_snapshot: canProbeSnapshot ? ctx.startupSnapshot : null,
    card_show_on_live: cardCfg.card_show_on_live,
    card_frigate_mask: ctx.card.hasAutoFrigateMask(),
    preserve_aspect_ratio: Boolean(ctx.preserveAspect),
    offline_grace_secs: Math.round(ctx.timers.offlineGraceMs / MS_PER_SECOND),
    telemetry: supportsTelemetry ? ctx.telemetry.toConfigSummary(ctx.card.getLayout()) : null,
    mask_tracking: maskTracking,
    privacy_masks: privacyMasks,
    ptz: null,
  };
  if (usesEufyWs) {
    const hwCfg = ctx.telemetry.getHardwareRecordingConfig();
    draft.backfill_only = Boolean(backfillOnlyOnEvent);
    draft.backfill_enabled = Boolean(supportsBackfill);
    draft.hold_secs = Math.round(ctx.baseHoldMs / MS_PER_SECOND);
    draft.stream_max_secs = Math.round(ctx.timers.maxMs / MS_PER_SECOND);
    draft.frigate_event_secs = ctx.configuredEventSecs;
    draft.end_early = ctx.endEarly;
    draft.idle_timeout_secs = backfillOnlyOnEvent ? null : Math.round(ctx.timers.earlySleepMs / MS_PER_SECOND);
    draft.view_linger_secs = Math.round(ctx.timers.lingerMs / MS_PER_SECOND);
    draft.view_max_secs = Math.round(ctx.timers.viewMaxMs / MS_PER_SECOND);
    draft.low_battery_threshold = ctx.telemetry.getLowBatteryThreshold();
    draft.critical_battery_threshold = ctx.telemetry.getCriticalBatteryThreshold();
    draft.low_battery_hold_secs = Math.round(ctx.timers.lowBatHoldMs / MS_PER_SECOND);
    draft.low_battery_wake_on_view = ctx.telemetry.allowsLowBatteryWakeOnView();
    draft.power_mode = hwCfg.powerMode;
    draft.recording_clip_length = hwCfg.recordingClipLength;
    draft.recording_end_early = hwCfg.recordingEndClipMotionStops;
    draft.recording_retrigger_interval = hwCfg.recordingRetriggerInterval;
    draft.streaming_quality = hwCfg.streamingQuality;
    draft.track_stuck_spotlight = ctx.radioGuard.hasStuckSpotlightTracking();
    draft.ptz = formatCameraPtzSummary(ctx.ptzConfig);
  } else if (ctx.explicitSerial && ctx.ptzConfig && ctx.ptzConfig.enabled !== false) {
    draft.ptz = formatCameraPtzSummary(ctx.ptzConfig);
  }
  return Object.freeze(draft);
}

/**
 * Creates a mutable memo slot for `Camera.toConfigSummary()` bound to immutable camera
 * config/models so steady-state `/api/config` polls reuse the frozen camera summary.
 *
 * @param {import('../../infra/config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
 * @param {{
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 * }} models - Composed card, telemetry, and radio-guard sub-models.
 * @returns {{
 *   resolve: (dyn: {
 *     displayTitle: string,
 *     stationSerial: string,
 *     rtspCapable: boolean,
 *     maskedRtspUrl: string,
 *     baseHoldMs: number,
 *     configuredEventSecs: number,
 *     endEarly: boolean,
 *   }) => Readonly<Record<string, unknown>>
 * }}
 */
function createCameraConfigSummaryMemo(resolvedCfg, models) {
  /** @type {CameraConfigSummaryContext} */
  const ctx = {
    name: resolvedCfg.name,
    serial: resolvedCfg.serial,
    explicitSerial: String(resolvedCfg.explicitSerial || ''),
    displayTitle: '',
    stationSerial: '',
    capabilities: resolvedCfg.getCapabilities(),
    mode: resolvedCfg.timers.mode,
    priority: resolvedCfg.priority,
    useRtsp: Boolean(resolvedCfg.timers.useRtsp),
    rtspCapable: false,
    maskedRtspUrl: '',
    baseHoldMs: -1,
    configuredEventSecs: -1,
    endEarly: false,
    timers: resolvedCfg.timers,
    startupSnapshot: resolvedCfg.startupSnapshot,
    preserveAspect: Boolean(resolvedCfg.preserveAspect),
    card: models.card,
    telemetry: models.telemetry,
    radioGuard: models.radioGuard,
    maskTracking: resolvedCfg.getMaskTracking(),
    privacyMasks: resolvedCfg.getPrivacyMasks(),
    ptzConfig: resolvedCfg.getPtzConfig(),
  };
  /** @type {Readonly<Record<string, unknown>>|null} */
  let cached = null;
  return {
    resolve(dyn) {
      if (
        cached !== null &&
        ctx.displayTitle === dyn.displayTitle &&
        ctx.stationSerial === dyn.stationSerial &&
        ctx.rtspCapable === dyn.rtspCapable &&
        ctx.maskedRtspUrl === dyn.maskedRtspUrl &&
        ctx.baseHoldMs === dyn.baseHoldMs &&
        ctx.configuredEventSecs === dyn.configuredEventSecs &&
        ctx.endEarly === dyn.endEarly
      ) {
        return cached;
      }
      ctx.displayTitle = dyn.displayTitle;
      ctx.stationSerial = dyn.stationSerial;
      ctx.rtspCapable = dyn.rtspCapable;
      ctx.maskedRtspUrl = dyn.maskedRtspUrl;
      ctx.baseHoldMs = dyn.baseHoldMs;
      ctx.configuredEventSecs = dyn.configuredEventSecs;
      ctx.endEarly = dyn.endEarly;
      cached = buildCameraConfigSummary(ctx);
      return cached;
    },
  };
}

/**
 * Formats the concise camera mode/hold entry for the startup banner log.
 *
 * @param {string} name - Camera stream name.
 * @param {{ directRtsp: boolean, mode: string, baseHoldMs: number }} meta - Mode and hold metadata.
 * @returns {string}
 */
function formatStartupSummary(name, meta) {
  if (meta.directRtsp) {
    return name + '(rtsp:direct)';
  }
  return name + '(' + meta.mode + ':' + Math.round(meta.baseHoldMs / MS_PER_SECOND) + 's)';
}

/**
 * Formats the debug log line emitted before dispatching HomeBase backfill database queries.
 *
 * @param {string} stationSn - Target HomeBase station serial number.
 * @param {{ attempts: number, maxAttempts: number, reason: string }} queryState - Query attempt summary.
 * @returns {string}
 */
function formatBackfillQueryAttemptLog(stationSn, queryState) {
  return (
    'querying HomeBase (' +
    stationSn +
    ') local database for missed event clip (attempt=' +
    queryState.attempts +
    '/' +
    queryState.maxAttempts +
    ', reason="' +
    queryState.reason +
    '")'
  );
}

const CameraConfigSummary = Object.freeze({
  createCameraConfigSummaryMemo,
  formatStartupSummary,
  formatBackfillQueryAttemptLog,
});

module.exports = {
  resolveSummaryCapabilities,
  shouldProbeStartupSnapshot,
  buildCameraConfigSummary,
  createCameraConfigSummaryMemo,
  formatStartupSummary,
  formatBackfillQueryAttemptLog,
  CameraConfigSummary,
};
