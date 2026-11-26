// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure read-only projections for one Camera: sanitized GET /api/config and GET /api/status payloads, /api/wake HTTP
 * responses, StatusCard scene preparation, and DebugHudBuilder composition.
 */
'use strict';

const {
  ACTIVE_HWACCEL,
  SLEEP_SCREENS,
  CARD_STATUS_TITLES,
  STREAM_MODES,
  FRAME_STAGE_MARKERS,
  resolveCameraCapabilities,
} = require('../../config');
const {SESSION_STATES} = require('./states');
const {DebugHudBuilder} = require('./debug-hud');

const MS_PER_SECOND = 1000;
const DEFAULT_FRESH_FRAME_MAX_AGE_MS = 2000;
const DEFAULT_MIN_WAKE_SECS = 5;
const FIRST_BACKFILL_PLAYED_FRAME_COUNT = 1;
const DIRECT_RTSP_WAKE_UNSUPPORTED_ERROR =
  'Direct rtsp_url camera connects automatically and does not support /api/wake';

const API_WAKE_STATUSES = Object.freeze({
  WAKING: 'waking',
  SCHEDULED: 'scheduled',
  EXTENDED: 'extended',
  BACKFILL: 'backfill',
  OFFLINE: 'offline',
  UNAVAILABLE: 'unavailable',
  UNSUPPORTED: 'unsupported',
});

const CAMERA_RUNTIME_STATUSES = Object.freeze({
  LIVE: 'live',
  BACKFILL: 'backfill',
  WAKING: 'waking',
  WAITING: 'waiting',
  DISCONNECTED: 'disconnected',
  LOW_BATTERY: 'low_battery',
  ASLEEP: 'asleep',
});

/** @type {readonly string[]} */
const EMPTY_FROZEN_ARRAY = Object.freeze([]);

/**
 * @typedef {{
 *   name: string,
 *   serial: string,
 *   explicitSerial?: string,
 *   displayTitle: string,
 *   stationSerial: string,
 *   capabilities?: import('../../config/camera-config').CameraCapabilities,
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
 *   timers: import('../../config/camera-config').CameraTimersConfig,
 *   startupSnapshot: unknown,
 *   preserveAspect: boolean,
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 * }} CameraConfigSummaryContext
 */
/**
 * @typedef {{
 *   name: string,
 *   serial: string,
 *   explicitSerial?: string,
 *   displayTitle: string,
 *   stationSerial: string,
 *   capabilities?: import('../../config/camera-config').CameraCapabilities,
 *   directRtsp?: boolean,
 *   alwaysBackfill?: boolean,
 *   backfillDownloads?: boolean,
 *   mode: string,
 *   useRtsp: boolean,
 *   rtspCapable: boolean,
 *   maskedRtspUrl: string,
 *   sessionState: string,
 *   eventState: string,
 *   streamingLive: boolean,
 *   waitingForSlotOrBackfill: boolean,
 *   activeTriggers: boolean,
 *   statusBuilder?: CameraStatusBuilder,
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   session: import('./stream-session').StreamSession,
 *   sessionLifecycle: import('./session-lifecycle').SessionLifecycle,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   viewerSet: import('./viewer-set').ViewerSet,
 *   eventFiling: import('./frigate-event-filing').FrigateEventFiling,
 *   backfill: import('./backfill-state').BackfillState,
 *   hardwareTriggers: import('./hardware-trigger-ledger').HardwareTriggerLedger,
 *   offline: import('./offline-state').OfflineState,
 * }} CameraStatusSummaryContext
 */
/**
 * @typedef {{
 *   mode: string,
 *   directRtsp: boolean,
 *   streamingLive: boolean,
 *   waitingForSlotOrBackfill: boolean,
 *   activeTriggers: boolean,
 *   rtspEnabledFlag: boolean,
 *   hudBuilder?: DebugHudBuilder,
 *   sessionLifecycle: import('./session-lifecycle').SessionLifecycle,
 *   session: import('./stream-session').StreamSession,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 *   viewerSet: import('./viewer-set').ViewerSet,
 *   telemetry: import('../telemetry').Telemetry,
 *   backfill: import('./backfill-state').BackfillState,
 *   eventFiling: import('./frigate-event-filing').FrigateEventFiling,
 * }} CameraDebugHudContext
 */

/**
 * Resolves a frozen CameraCapabilities stamp from a summary context (reusing `ctx.capabilities` when present).
 *
 * @param {{
 *   capabilities?: import('../../config/camera-config').CameraCapabilities,
 *   directRtsp?: boolean,
 *   serial?: string,
 *   useRtsp?: boolean,
 *   alwaysBackfill?: boolean,
 *   backfillDownloads?: boolean,
 * }} ctx - Summary builder context.
 * @returns {import('../../config/camera-config').CameraCapabilities}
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
 * Resolves the high-level runtime status token directly from a `CameraStatusSummaryContext` without
 * allocating an intermediate flags object.
 *
 * @param {CameraStatusSummaryContext} ctx - Camera status context.
 * @param {boolean} usesEufyWs - Whether the camera connects via eufy-security-ws.
 * @returns {string}
 */
function resolveRuntimeStatusFromContext(ctx, usesEufyWs) {
  const {telemetry, session, backfill} = ctx;
  const active = session.isActive();
  const backfillPlayback = session.isBackfillPlayback();
  if (ctx.streamingLive || Boolean(active && session.hasGotVideo())) {
    return backfillPlayback || backfill.hasContinuation()
      ? CAMERA_RUNTIME_STATUSES.BACKFILL
      : CAMERA_RUNTIME_STATUSES.LIVE;
  }
  if (active && !backfillPlayback && usesEufyWs) {
    return CAMERA_RUNTIME_STATUSES.WAKING;
  }
  if (ctx.waitingForSlotOrBackfill) {
    return CAMERA_RUNTIME_STATUSES.WAITING;
  }
  if (telemetry.hasServiceDisruption()) {
    return CAMERA_RUNTIME_STATUSES.DISCONNECTED;
  }
  if (usesEufyWs && telemetry.isLowBattery()) {
    return CAMERA_RUNTIME_STATUSES.LOW_BATTERY;
  }
  return CAMERA_RUNTIME_STATUSES.ASLEEP;
}

const CFG_STAGE_IDENTITY = 1;
const CFG_STAGE_TIMERS = 2;
const CFG_STAGE_HARDWARE = 4;
const CFG_STAGE_CARD = 8;

/**
 * Capability-gated builder producing the 36-key sanitized camera slice in GET /api/config without
 * duplicating the schema across Eufy and direct-RTSP cameras.
 */
class CameraConfigSummaryBuilder {
  /**
   * @param {CameraConfigSummaryContext} ctx - Camera identity, capabilities, and sub-model context.
   */
  constructor(ctx) {
    /** @type {CameraConfigSummaryContext} */
    this._ctx = ctx;
    /** @type {import('../../config/camera-config').CameraCapabilities} */
    this._caps = resolveSummaryCapabilities(ctx);
    this._stages = 0;
    this._built = false;
    /** @type {Record<string, unknown>} */
    this._draft = {
      name: '',
      serial: null,
      title: '',
      station_serial: null,
      mode: '',
      priority: null,
      use_rtsp: false,
      rtsp_capable: false,
      rtsp_url: null,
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
      card_theme: '',
      card_position: '',
      sleep_screen: '',
      startup_snapshot: null,
      card_show_on_live: null,
      auto_frigate_mask: false,
      preserve_aspect_ratio: false,
      telemetry: null,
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
   * Populates camera identity, mode, priority, and RTSP routing fields in schema order.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera identity and routing context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withIdentityAndRouting(ctx = this._ctx) {
    const {usesEufyWs} = this._caps;
    const d = this._mutableDraft();
    this._stages |= CFG_STAGE_IDENTITY;
    d.name = ctx.name;
    d.serial = usesEufyWs ? ctx.serial : ctx.explicitSerial || null;
    d.title = ctx.displayTitle;
    d.station_serial = usesEufyWs ? ctx.stationSerial || null : null;
    d.mode = ctx.mode;
    d.priority = usesEufyWs ? ctx.priority : null;
    d.use_rtsp = Boolean(ctx.useRtsp);
    d.rtsp_capable = ctx.rtspCapable;
    d.rtsp_url = !usesEufyWs || ctx.useRtsp ? ctx.maskedRtspUrl || null : null;
    return this;
  }

  /**
   * Populates Eufy backfill, session timer, and low-battery fields, or nulls them when `!usesEufyWs`.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera timer and telemetry context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withEufyTimersAndBattery(ctx = this._ctx) {
    const d = this._mutableDraft();
    this._stages |= CFG_STAGE_TIMERS;
    if (!this._caps.usesEufyWs) {
      d.backfill_only = null;
      d.backfill_enabled = null;
      d.hold_secs = null;
      d.stream_max_secs = null;
      d.frigate_event_secs = null;
      d.end_early = null;
      d.idle_timeout_secs = null;
      d.view_linger_secs = null;
      d.view_max_secs = null;
      d.low_battery_threshold = null;
      d.critical_battery_threshold = null;
      d.low_battery_hold_secs = null;
      d.low_battery_wake_on_view = null;
      return this;
    }
    const {backfillOnlyOnEvent, supportsBackfill} = this._caps;
    d.backfill_only = Boolean(backfillOnlyOnEvent);
    d.backfill_enabled = Boolean(supportsBackfill);
    d.hold_secs = Math.round(ctx.baseHoldMs / MS_PER_SECOND);
    d.stream_max_secs = Math.round(ctx.timers.maxMs / MS_PER_SECOND);
    d.frigate_event_secs = ctx.configuredEventSecs;
    d.end_early = ctx.endEarly;
    d.idle_timeout_secs = backfillOnlyOnEvent ? null : Math.round(ctx.timers.earlySleepMs / MS_PER_SECOND);
    d.view_linger_secs = Math.round(ctx.timers.lingerMs / MS_PER_SECOND);
    d.view_max_secs = Math.round(ctx.timers.viewMaxMs / MS_PER_SECOND);
    d.low_battery_threshold = ctx.telemetry.getLowBatteryThreshold();
    d.critical_battery_threshold = ctx.telemetry.getCriticalBatteryThreshold();
    d.low_battery_hold_secs = Math.round(ctx.timers.lowBatHoldMs / MS_PER_SECOND);
    d.low_battery_wake_on_view = ctx.telemetry.allowsLowBatteryWakeOnView();
    return this;
  }

  /**
   * Populates Eufy Power Manager, streaming quality, and spotlight fields, or nulls them when `!usesEufyWs`.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera telemetry and radio-guard context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withEufyHardware(ctx = this._ctx) {
    const d = this._mutableDraft();
    this._stages |= CFG_STAGE_HARDWARE;
    if (!this._caps.usesEufyWs) {
      d.power_mode = null;
      d.recording_clip_length = null;
      d.recording_end_early = null;
      d.recording_retrigger_interval = null;
      d.streaming_quality = null;
      d.track_stuck_spotlight = null;
      return this;
    }
    const hwCfg = ctx.telemetry.getHardwareRecordingConfig();
    d.power_mode = hwCfg.powerMode;
    d.recording_clip_length = hwCfg.recordingClipLength;
    d.recording_end_early = hwCfg.recordingEndClipMotionStops;
    d.recording_retrigger_interval = hwCfg.recordingRetriggerInterval;
    d.streaming_quality = hwCfg.streamingQuality;
    d.track_stuck_spotlight = ctx.radioGuard.hasStuckSpotlightTracking();
    return this;
  }

  /**
   * Populates status card, sleep screen, aspect-ratio, and telemetry fields in schema order.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera card and telemetry context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withCardAndTelemetry(ctx = this._ctx) {
    const d = this._mutableDraft();
    this._stages |= CFG_STAGE_CARD;
    const cardCfg = ctx.card.toConfigSummary();
    const canProbeSnapshot = this._caps.usesEufyWs && ctx.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT;
    d.card_theme = cardCfg.card_theme;
    d.card_position = cardCfg.card_position;
    d.sleep_screen = cardCfg.sleep_screen;
    d.startup_snapshot = canProbeSnapshot ? ctx.startupSnapshot : null;
    d.card_show_on_live = cardCfg.card_show_on_live;
    d.auto_frigate_mask = ctx.card.hasAutoFrigateMask();
    d.preserve_aspect_ratio = Boolean(ctx.preserveAspect);
    d.telemetry = this._caps.supportsTelemetry ? ctx.telemetry.toConfigSummary(ctx.card.getLayout()) : null;
    return this;
  }

  /**
   * Finalizes and freezes the sanitized camera configuration summary object in canonical 36-key order.
   *
   * @returns {Readonly<Record<string, unknown>>}
   */
  build() {
    if ((this._stages & CFG_STAGE_IDENTITY) === 0) this.withIdentityAndRouting(this._ctx);
    if ((this._stages & CFG_STAGE_TIMERS) === 0) this.withEufyTimersAndBattery(this._ctx);
    if ((this._stages & CFG_STAGE_HARDWARE) === 0) this.withEufyHardware(this._ctx);
    if ((this._stages & CFG_STAGE_CARD) === 0) this.withCardAndTelemetry(this._ctx);
    if (this._built) {
      return Object.freeze({...this._draft});
    }
    this._built = true;
    return Object.freeze(this._draft);
  }
}

/**
 * Builds an immutable sanitized summary of one camera's effective configuration for GET /api/config.
 *
 * @param {CameraConfigSummaryContext} ctx - Camera identity, mode/timer settings, and composed card/telemetry models.
 * @returns {Readonly<Record<string, unknown>>}
 */
function buildCameraConfigSummary(ctx) {
  return new CameraConfigSummaryBuilder(ctx)
    .withIdentityAndRouting(ctx)
    .withEufyTimersAndBattery(ctx)
    .withEufyHardware(ctx)
    .withCardAndTelemetry(ctx)
    .build();
}

/**
 * Creates a mutable memo slot for `CameraCoordinator.toConfigSummary()` bound to immutable camera
 * config/models so steady-state `/api/config` polls reuse the frozen camera summary.
 *
 * @param {import('../../config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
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

const DEFAULT_CAMERA_SERVICES = Object.freeze({
  ws_connected: null,
  station_connected: null,
  endpoint_reachable: null,
  frigate_connected: false,
  go2rtc_connected: false,
});

const HEALTHY_EUFY_SERVICES_SUMMARY = Object.freeze({
  ws_connected: true,
  station_connected: true,
  endpoint_reachable: null,
  frigate_connected: true,
  go2rtc_connected: true,
});

const HEALTHY_DIRECT_SERVICES_SUMMARY = Object.freeze({
  ws_connected: null,
  station_connected: null,
  endpoint_reachable: true,
  frigate_connected: true,
  go2rtc_connected: true,
});

const IDLE_CAMERA_VIEWERS = Object.freeze({
  connected: 0,
  waking: 0,
  actively_viewing: false,
});

const ENCODER_OPTS_IDLE = Object.freeze({pausedForOffline: false, sessionActive: false});
const ENCODER_OPTS_ACTIVE = Object.freeze({pausedForOffline: false, sessionActive: true});
const ENCODER_OPTS_PAUSED_IDLE = Object.freeze({pausedForOffline: true, sessionActive: false});
const ENCODER_OPTS_PAUSED_ACTIVE = Object.freeze({pausedForOffline: true, sessionActive: true});

const SESSION_OPTS_EUFY_IDLE = Object.freeze({
  isRtspDirect: false,
  isBackfillPlayback: false,
  queuedLiveFrames: 0,
  queuedDownloadFrames: 0,
});
const SESSION_OPTS_EUFY_BACKFILL = Object.freeze({
  isRtspDirect: false,
  isBackfillPlayback: true,
  queuedLiveFrames: 0,
  queuedDownloadFrames: 0,
});
const SESSION_OPTS_DIRECT_IDLE = Object.freeze({
  isRtspDirect: true,
  isBackfillPlayback: false,
  queuedLiveFrames: 0,
  queuedDownloadFrames: 0,
});
const SESSION_OPTS_DIRECT_BACKFILL = Object.freeze({
  isRtspDirect: true,
  isBackfillPlayback: true,
  queuedLiveFrames: 0,
  queuedDownloadFrames: 0,
});

/**
 * Returns a pre-frozen `toEncoderStatusSummary` options object when `globalHwaccel === ACTIVE_HWACCEL`,
 * falling back to an explicit object only when a synthetic `globalHwaccel` override is supplied.
 *
 * @param {boolean} pausedForOffline - Whether encoder is stopped for offline state.
 * @param {boolean} sessionActive - Whether a camera session is active.
 * @param {string} globalHwaccel - Global hardware acceleration mode.
 * @returns {{ pausedForOffline: boolean, sessionActive: boolean, globalHwaccel?: string }}
 */
function resolveEncoderStatusOpts(pausedForOffline, sessionActive, globalHwaccel) {
  if (globalHwaccel !== ACTIVE_HWACCEL) {
    return {pausedForOffline, sessionActive, globalHwaccel};
  }
  if (pausedForOffline) {
    return sessionActive ? ENCODER_OPTS_PAUSED_ACTIVE : ENCODER_OPTS_PAUSED_IDLE;
  }
  return sessionActive ? ENCODER_OPTS_ACTIVE : ENCODER_OPTS_IDLE;
}

/**
 * Returns a pre-frozen `StreamSession.toStatusSummary` options object when live and download frame queues are empty.
 *
 * @param {CameraStatusSummaryContext} ctx - Camera status context.
 * @param {boolean} usesEufyWs - Whether the camera connects via eufy-security-ws.
 * @returns {{
 *   isRtspDirect: boolean,
 *   isBackfillPlayback: boolean,
 *   queuedLiveFrames: number,
 *   queuedDownloadFrames: number,
 * }}
 */
function resolveSessionStatusOpts(ctx, usesEufyWs) {
  const isBackfillPlayback = ctx.session.isBackfillPlayback();
  const queuedLiveFrames = ctx.frames.getBufferedLiveFrameCount();
  const queuedDownloadFrames = ctx.backfill.getBufferedFrames().length;
  if (queuedLiveFrames === 0 && queuedDownloadFrames === 0) {
    if (usesEufyWs) {
      return isBackfillPlayback ? SESSION_OPTS_EUFY_BACKFILL : SESSION_OPTS_EUFY_IDLE;
    }
    return isBackfillPlayback ? SESSION_OPTS_DIRECT_BACKFILL : SESSION_OPTS_DIRECT_IDLE;
  }
  return {
    isRtspDirect: !usesEufyWs,
    isBackfillPlayback,
    queuedLiveFrames,
    queuedDownloadFrames,
  };
}

const DEFAULT_FRIGATE_EVENT_SUMMARY = Object.freeze({
  state: SESSION_STATES.IDLE,
  label: null,
  remaining_secs: null,
  last_event_id: null,
  mask_synced: null,
});

/**
 * Builds the upstream connectivity status sub-object for GET /api/status.
 *
 * @param {boolean} usesEufyWs - Whether camera connects via eufy-security-ws.
 * @param {import('../telemetry').Telemetry} telemetry - Telemetry sub-model.
 * @returns {Readonly<{
 *   ws_connected: boolean|null,
 *   station_connected: boolean|null,
 *   endpoint_reachable: boolean|null,
 *   frigate_connected: boolean,
 *   go2rtc_connected: boolean,
 * }>}
 */
function buildServicesSummary(usesEufyWs, telemetry) {
  const stationOk = telemetry.isStationConnected();
  const frigateOk = telemetry.isFrigateConnected();
  const go2rtcOk = telemetry.isGo2rtcConnected();
  if (usesEufyWs) {
    const wsOk = telemetry.isWsConnected();
    if (wsOk && stationOk && frigateOk && go2rtcOk) {
      return HEALTHY_EUFY_SERVICES_SUMMARY;
    }
    return Object.freeze({
      ws_connected: wsOk,
      station_connected: stationOk,
      endpoint_reachable: null,
      frigate_connected: frigateOk,
      go2rtc_connected: go2rtcOk,
    });
  }
  if (stationOk && frigateOk && go2rtcOk) {
    return HEALTHY_DIRECT_SERVICES_SUMMARY;
  }
  return Object.freeze({
    ws_connected: null,
    station_connected: null,
    endpoint_reachable: stationOk,
    frigate_connected: frigateOk,
    go2rtc_connected: go2rtcOk,
  });
}

const IDLE_TRIGGERS_SUMMARY = Object.freeze({
  active: false,
  active_events: EMPTY_FROZEN_ARRAY,
  last_event: null,
  last_event_ago_secs: null,
});

/**
 * Builds the Eufy hardware trigger status sub-object for GET /api/status.
 *
 * @param {CameraStatusSummaryContext} ctx - Status context.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Readonly<{
 *   active: boolean,
 *   active_events: readonly string[],
 *   last_event: string|null,
 *   last_event_ago_secs: number|null,
 * }>}
 */
function buildTriggersSummary(ctx, now) {
  const lastMotionAt = ctx.session.getLastMotionAt();
  const lastEvent = ctx.hardwareTriggers.lastStartEvent() || null;
  if (!ctx.activeTriggers && lastEvent === null && lastMotionAt <= 0) {
    return IDLE_TRIGGERS_SUMMARY;
  }
  return Object.freeze({
    active: ctx.activeTriggers,
    active_events: ctx.activeTriggers ? Object.freeze(ctx.hardwareTriggers.activeEvents(now)) : EMPTY_FROZEN_ARRAY,
    last_event: lastEvent,
    last_event_ago_secs: lastMotionAt > 0 ? Math.max(0, Math.round((now - lastMotionAt) / MS_PER_SECOND)) : null,
  });
}

/**
 * @typedef {Readonly<{
 *   name: string,
 *   serial: string|null,
 *   title: string,
 *   station_serial: string|null,
 *   mode: string,
 *   rtsp_direct: boolean,
 *   rtsp_capable: boolean,
 *   rtsp_url: string|null,
 *   status: string,
 *   session_state: string,
 *   state_duration_secs: number,
 *   active: boolean,
 *   passive_probe: boolean,
 *   reachable: boolean,
 *   disrupted: boolean,
 *   offline: boolean,
 *   offline_reason: string|null,
 *   last_seen: string|null,
 *   services: ReturnType<typeof buildServicesSummary>,
 *   encoder: ReturnType<import('./frame-pipeline').FramePipeline['toEncoderStatusSummary']>,
 *   session: ReturnType<import('./stream-session').StreamSession['toStatusSummary']>,
 *   viewers: Readonly<{ connected: number, waking: number, actively_viewing: boolean }>,
 *   frigate_event: Readonly<{
 *     state: string,
 *     label: string|null,
 *     remaining_secs: number|null,
 *     last_event_id: string|null,
 *     mask_synced: boolean|null,
 *   }>,
 *   backfill: ReturnType<import('./backfill-state').BackfillState['toStatusSummary']>|null,
 *   triggers: ReturnType<typeof buildTriggersSummary>|null,
 *   telemetry: ReturnType<import('../telemetry').Telemetry['toStatusSummary']>,
 * }>} CameraStatusSummary
 */

/**
 * Creates a fresh pre-shaped 26-key mutable status summary draft in canonical schema order.
 *
 * @param {boolean} rtspDirect - Whether the camera pulls directly from an explicit `rtsp_url`.
 * @returns {Record<string, unknown>}
 */
function createStatusSummaryDraft(rtspDirect) {
  return {
    name: '',
    serial: null,
    title: '',
    station_serial: null,
    mode: '',
    rtsp_direct: rtspDirect,
    rtsp_capable: false,
    rtsp_url: null,
    status: CAMERA_RUNTIME_STATUSES.ASLEEP,
    session_state: SESSION_STATES.IDLE,
    state_duration_secs: 0,
    active: false,
    passive_probe: false,
    reachable: false,
    disrupted: false,
    offline: false,
    offline_reason: null,
    last_seen: null,
    services: DEFAULT_CAMERA_SERVICES,
    encoder: null,
    session: null,
    viewers: IDLE_CAMERA_VIEWERS,
    frigate_event: DEFAULT_FRIGATE_EVENT_SUMMARY,
    backfill: null,
    triggers: null,
    telemetry: null,
  };
}

/**
 * Staged capability-gated builder producing the 26-key runtime camera slice in GET /api/status.
 */
class CameraStatusBuilder {
  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {import('../../config/camera-config').CameraCapabilities} capabilities - Camera capability traits.
   */
  constructor(now, capabilities) {
    /** @type {number} */
    this._now = now;
    /** @type {import('../../config/camera-config').CameraCapabilities} */
    this._caps = capabilities;
    this._built = false;
    /** @type {Record<string, unknown>} */
    this._draft = createStatusSummaryDraft(!capabilities.usesEufyWs);
  }

  /**
   * Resets this builder in place for a new timestamp and capability stamp, allocating only the single
   * 26-key output draft that `.build()` freezes.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {import('../../config/camera-config').CameraCapabilities} capabilities - Camera capability traits.
   * @returns {CameraStatusBuilder}
   */
  reset(now, capabilities) {
    this._now = now;
    this._caps = capabilities;
    this._built = false;
    this._draft = createStatusSummaryDraft(!capabilities.usesEufyWs);
    return this;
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
   * Populates camera identity, mode, and RTSP routing status fields in schema order.
   *
   * @param {CameraStatusSummaryContext} ctx - Camera identity and routing context.
   * @returns {CameraStatusBuilder}
   */
  withIdentity(ctx) {
    const {usesEufyWs} = this._caps;
    const d = this._mutableDraft();
    d.name = ctx.name;
    d.serial = usesEufyWs ? ctx.serial : ctx.explicitSerial || null;
    d.title = ctx.displayTitle;
    d.station_serial = usesEufyWs ? ctx.stationSerial || null : null;
    d.mode = ctx.mode;
    d.rtsp_direct = !usesEufyWs;
    d.rtsp_capable = ctx.rtspCapable;
    d.rtsp_url = !usesEufyWs || ctx.useRtsp ? ctx.maskedRtspUrl || null : null;
    return this;
  }

  /**
   * Populates high-level runtime status, session FSM state, and device reachability/offline fields.
   *
   * @param {CameraStatusSummaryContext} ctx - Camera lifecycle and health context.
   * @returns {CameraStatusBuilder}
   */
  withLifecycleAndHealth(ctx) {
    const {usesEufyWs} = this._caps;
    const {telemetry, session, sessionLifecycle} = ctx;
    const d = this._mutableDraft();
    const isOffline = telemetry.isDeviceOffline();
    const disrupted = telemetry.hasServiceDisruption();
    d.status = resolveRuntimeStatusFromContext(ctx, usesEufyWs);
    d.session_state = ctx.sessionState;
    d.state_duration_secs = Math.max(
      0,
      Math.round((this._now - (sessionLifecycle.getChangedAt() || this._now)) / MS_PER_SECOND)
    );
    d.active = session.isActive();
    d.passive_probe = session.isPassiveRtspDirectProbe();
    d.reachable = usesEufyWs
      ? Boolean(telemetry.isWsConnected() && telemetry.isStationConnected() && !isOffline)
      : telemetry.isStationConnected();
    d.disrupted = disrupted;
    d.offline = isOffline;
    d.offline_reason = telemetry.getOfflineReason() || null;
    d.last_seen = telemetry.getLastSeen() || null;
    return this;
  }

  /**
   * Populates upstream service health, encoder, active session, viewer set, and Frigate event slices.
   *
   * @param {CameraStatusSummaryContext} ctx - Composed camera sub-models context.
   * @param {string} [globalHwaccel=ACTIVE_HWACCEL] - Global hardware acceleration mode.
   * @returns {CameraStatusBuilder}
   */
  withSubsystems(ctx, globalHwaccel = ACTIVE_HWACCEL) {
    const {usesEufyWs} = this._caps;
    const {telemetry, session, frames, viewerSet, eventFiling} = ctx;
    const d = this._mutableDraft();
    d.services = buildServicesSummary(usesEufyWs, telemetry);
    d.encoder = frames.toEncoderStatusSummary(
      this._now,
      resolveEncoderStatusOpts(ctx.offline.isEncoderStopped(), session.isActive(), globalHwaccel)
    );
    d.session = session.toStatusSummary(this._now, resolveSessionStatusOpts(ctx, usesEufyWs));
    const connected = viewerSet.count();
    const waking = viewerSet.wakingCount();
    const activelyViewing = session.isActivelyViewing(this._now);
    d.viewers =
      connected === 0 && waking === 0 && !activelyViewing
        ? IDLE_CAMERA_VIEWERS
        : Object.freeze({connected, waking, actively_viewing: activelyViewing});
    d.frigate_event = eventFiling.toStatusSummary(
      this._now,
      ctx.card.hasAutoFrigateMask() ? ctx.card.hasSyncedMaskPolygon() : null,
      ctx.eventState
    );
    return this;
  }

  /**
   * Populates Eufy-only backfill, hardware trigger, and sensor telemetry slices (or nulls them on direct RTSP).
   *
   * @param {CameraStatusSummaryContext} ctx - Composed backfill, trigger, and telemetry sub-models.
   * @returns {CameraStatusBuilder}
   */
  withEufyRuntime(ctx) {
    const {usesEufyWs, supportsTelemetry} = this._caps;
    const {session, backfill, telemetry} = ctx;
    const d = this._mutableDraft();
    d.backfill = usesEufyWs ? backfill.toStatusSummary(session.isBackfillPlayback(), SESSION_STATES.IDLE) : null;
    d.triggers = usesEufyWs ? buildTriggersSummary(ctx, this._now) : null;
    d.telemetry = supportsTelemetry ? telemetry.toStatusSummary() : null;
    return this;
  }

  /**
   * Finalizes and freezes the runtime camera status summary object in canonical 26-key order.
   *
   * @returns {CameraStatusSummary}
   */
  build() {
    if (this._built) {
      return /** @type {CameraStatusSummary} */ (Object.freeze({...this._draft}));
    }
    this._built = true;
    return /** @type {CameraStatusSummary} */ (Object.freeze(this._draft));
  }
}

/**
 * Builds the deeply frozen runtime status summary for GET /api/status via `CameraStatusBuilder`,
 * reusing `ctx.statusBuilder` when bound to a `CameraCoordinator` so steady polls allocate zero wrappers.
 *
 * @param {CameraStatusSummaryContext} ctx - Camera identity, runtime flags, and composed sub-models.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {CameraStatusSummary}
 */
function buildCameraStatusSummary(ctx, now) {
  const caps = resolveSummaryCapabilities(ctx);
  const builder = ctx.statusBuilder ? ctx.statusBuilder.reset(now, caps) : new CameraStatusBuilder(now, caps);
  return builder.withIdentity(ctx).withLifecycleAndHealth(ctx).withSubsystems(ctx).withEufyRuntime(ctx).build();
}

/**
 * Creates a pre-shaped reusable `CameraStatusSummaryContext` bound once per `CameraCoordinator` so
 * `GET /api/status` polls update dynamic flags in place without allocating a 25-key wrapper object.
 *
 * @param {import('../../config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
 * @param {{
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   session: import('./stream-session').StreamSession,
 *   sessionLifecycle: import('./session-lifecycle').SessionLifecycle,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   viewerSet: import('./viewer-set').ViewerSet,
 *   eventFiling: import('./frigate-event-filing').FrigateEventFiling,
 *   backfill: import('./backfill-state').BackfillState,
 *   hardwareTriggers: import('./hardware-trigger-ledger').HardwareTriggerLedger,
 *   offline: import('./offline-state').OfflineState,
 * }} models - Composed camera sub-models.
 * @returns {CameraStatusSummaryContext}
 */
function createCameraStatusSummaryContext(resolvedCfg, models) {
  const capabilities = resolvedCfg.getCapabilities();
  return {
    name: resolvedCfg.name,
    serial: resolvedCfg.serial,
    explicitSerial: String(resolvedCfg.explicitSerial || ''),
    displayTitle: '',
    stationSerial: '',
    capabilities,
    mode: resolvedCfg.timers.mode,
    useRtsp: Boolean(resolvedCfg.timers.useRtsp),
    rtspCapable: false,
    maskedRtspUrl: '',
    sessionState: SESSION_STATES.IDLE,
    eventState: SESSION_STATES.IDLE,
    streamingLive: false,
    waitingForSlotOrBackfill: false,
    activeTriggers: false,
    statusBuilder: new CameraStatusBuilder(0, capabilities),
    card: models.card,
    telemetry: models.telemetry,
    session: models.session,
    sessionLifecycle: models.sessionLifecycle,
    frames: models.frames,
    viewerSet: models.viewerSet,
    eventFiling: models.eventFiling,
    backfill: models.backfill,
    hardwareTriggers: models.hardwareTriggers,
    offline: models.offline,
  };
}

/**
 * Creates a pre-shaped reusable `CameraDebugHudContext` (including a reusable `DebugHudBuilder`) bound
 * once per `CameraCoordinator` so 5/15 fps `card_theme: "hud"` renders avoid wrapper and builder churn.
 *
 * @param {import('../../config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
 * @param {{
 *   sessionLifecycle: import('./session-lifecycle').SessionLifecycle,
 *   session: import('./stream-session').StreamSession,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 *   viewerSet: import('./viewer-set').ViewerSet,
 *   telemetry: import('../telemetry').Telemetry,
 *   backfill: import('./backfill-state').BackfillState,
 *   eventFiling: import('./frigate-event-filing').FrigateEventFiling,
 * }} models - Composed camera sub-models.
 * @returns {CameraDebugHudContext}
 */
function createCameraDebugHudContext(resolvedCfg, models) {
  return {
    mode: resolvedCfg.timers.mode,
    directRtsp: !resolvedCfg.getCapabilities().usesEufyWs,
    streamingLive: false,
    waitingForSlotOrBackfill: false,
    activeTriggers: false,
    rtspEnabledFlag: false,
    hudBuilder: new DebugHudBuilder(0),
    sessionLifecycle: models.sessionLifecycle,
    session: models.session,
    frames: models.frames,
    radioGuard: models.radioGuard,
    viewerSet: models.viewerSet,
    telemetry: models.telemetry,
    backfill: models.backfill,
    eventFiling: models.eventFiling,
  };
}

/**
 * Builds the immutable diagnostic HUD model (`{ rail, rows }`) across composed sub-models.
 *
 * @param {CameraDebugHudContext} ctx - Camera identity, runtime flags, and composed sub-models.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{ frameMarker?: string|null, statusTitle?: string|null }} [opts] - Optional left-rail overrides.
 * @returns {import('./debug-hud').DebugHudModel}
 */
function buildCameraDebugHud(ctx, now, opts = undefined) {
  const hud = ctx.hudBuilder ? ctx.hudBuilder.reset(now) : DebugHudBuilder.at(now);
  hud.setIdentity(ctx.mode, ctx.directRtsp);
  if (opts) {
    hud.setRailOverrides(opts.frameMarker ?? null, opts.statusTitle ?? null);
  }
  ctx.sessionLifecycle.applyHud(hud);
  hud
    .setPacing(
      Boolean(ctx.session.isActive() || ctx.frames.isInKeyframeBurst(now)),
      ctx.streamingLive,
      ctx.waitingForSlotOrBackfill
    )
    .setFrameQueues(
      ctx.frames.getMeasuredFps(),
      ctx.frames.getBufferedLiveFrameCount(),
      ctx.radioGuard.isStoppingP2p()
    );
  ctx.session.applyHud(hud);
  ctx.viewerSet.applyHud(hud, ctx.activeTriggers);
  ctx.telemetry.applyHud(hud, ctx.rtspEnabledFlag, ctx.radioGuard.getIdleRssiChangeCount());
  ctx.backfill.applyHud(hud);
  ctx.eventFiling.applyHud(hud);
  return hud.build();
}

/**
 * Builds the rendering context needed by `renderCameraCards()` without exposing internal sub-models.
 *
 * @param {{
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   buildHud: (titleText: string) => import('./debug-hud').DebugHudModel,
 * }} ctx - Composed card, telemetry, and frame models plus HUD callback.
 * @returns {Readonly<{
 *   asleepTitle: string,
 *   cardConfig: { theme: string, position: string, sleepScreen: string },
 *   cardLayout: import('../status-card').CardLayout,
 *   lastFrame: Uint8Array|null,
 *   status: import('../telemetry-visuals').TelemetryStatusInput,
 *   buildHud: (titleText: string) => import('./debug-hud').DebugHudModel,
 *   asleepBuf: Uint8Array,
 *   wakingBuf: Uint8Array|null,
 *   busyBuf: Uint8Array|null,
 * }>}
 */
function prepareCardRenderContext(ctx) {
  const asleepTitle = ctx.telemetry.hasServiceDisruption()
    ? CARD_STATUS_TITLES.DISCONNECTED
    : ctx.telemetry.isLowBattery()
      ? CARD_STATUS_TITLES.ASLEEP_LOW_BATTERY
      : CARD_STATUS_TITLES.ASLEEP;
  return Object.freeze({
    asleepTitle,
    cardConfig: ctx.card.getConfig(),
    cardLayout: ctx.card.getLayout(),
    lastFrame: ctx.frames.getLastFrame(),
    status: ctx.telemetry.toStatusSnapshot(),
    buildHud: ctx.buildHud,
    asleepBuf: ctx.card.getAsleepBuffer(),
    wakingBuf: ctx.card.peekWakingBuffer(),
    busyBuf: ctx.card.peekBusyBuffer(),
  });
}

/**
 * Builds a successful or scheduled `/api/wake` JSON response descriptor.
 *
 * @param {{ name: string, title: string, mode: string }} camMeta - Camera response metadata.
 * @param {string} status - Resulting wake status.
 * @param {{ durationMs: number, delayMs: number }} timing - Effective hold duration and pacing delay in ms.
 * @returns {{ camera: string, title: string, status: string, mode: string, hold_secs: number, delay_ms: number }}
 */
function buildApiWakeResponse(camMeta, status, timing) {
  return {
    camera: camMeta.name,
    title: camMeta.title,
    status,
    mode: camMeta.mode,
    hold_secs: Math.round(timing.durationMs / MS_PER_SECOND),
    delay_ms: timing.delayMs,
  };
}

/**
 * Builds an error/skipped `/api/wake` JSON response descriptor.
 *
 * @param {{ name: string, title: string, mode: string }} camMeta - Camera response metadata.
 * @param {string} status - Non-wake status code.
 * @param {string} [error] - Human-readable reason explaining why wake did not proceed.
 * @returns {{
 *   camera: string,
 *   title: string,
 *   status: string,
 *   mode: string,
 *   hold_secs: number,
 *   delay_ms: number,
 *   error: string,
 * }}
 */
function buildApiWakeErrorResponse(camMeta, status, error = DIRECT_RTSP_WAKE_UNSUPPORTED_ERROR) {
  return {
    camera: camMeta.name,
    title: camMeta.title,
    status,
    mode: camMeta.mode,
    hold_secs: 0,
    delay_ms: 0,
    error,
  };
}

/**
 * Resolves the effective stream mode string for `/api/wake` responses.
 *
 * @param {string} activeMode - Current active session mode (or empty).
 * @param {boolean} rtspCapable - Whether the camera is RTSP-capable.
 * @returns {string}
 */
function resolveApiWakeMode(activeMode, rtspCapable) {
  return activeMode || (rtspCapable ? STREAM_MODES.RTSP : STREAM_MODES.P2P);
}

/**
 * Builds the debug-log transition callbacks wired into SessionLifecycle, StreamSession, and FrigateEventFiling.
 *
 * @param {{ debug: (scope: import('../../logger').LogScopeInput, msg: string) => void }} logger - Bridge logger.
 * @param {import('../../logger').LogScopeInput} camScope - Camera log scope passed to SessionLifecycle logs.
 * @param {string} name - Camera stream name for decoder and Frigate event scopes.
 * @returns {Readonly<{
 *   sessionCallbacks: {
 *     onTransition: (prev: string, next: string, reason: string) => void,
 *     onRefused: (prev: string, next: string, reason: string) => void,
 *   },
 *   decoderCallbacks: {
 *     onDecoderTransition: (prev: string, next: string, reason: string) => void,
 *     onDecoderRefused: (prev: string, next: string, reason: string) => void,
 *   },
 *   onEventTransition: (prev: string, next: string, reason: string) => void,
 *   onEventRefused: (prev: string, next: string, reason: string) => void,
 * }>}
 */
function createFsmTransitionLoggers(logger, camScope, name) {
  const fmt = (/** @type {string} */ prefix, /** @type {string} */ step, /** @type {string} */ reason) =>
    prefix + ': ' + step + (reason ? ' (' + reason + ')' : '');
  return Object.freeze({
    sessionCallbacks: {
      onTransition: (prev, next, reason) => logger.debug(camScope, fmt('session state', prev + ' -> ' + next, reason)),
      onRefused: (prev, next, reason) =>
        logger.debug(camScope, fmt('refused session state', prev + ' -> ' + next, reason)),
    },
    decoderCallbacks: {
      onDecoderTransition: (prev, next, reason) =>
        logger.debug({name, state: next}, fmt('decoder state', prev + ' -> ' + next, reason)),
      onDecoderRefused: (prev, next, reason) =>
        logger.debug({name, state: prev}, fmt('refused decoder state', prev + ' -> ' + next, reason)),
    },
    onEventTransition: (prev, next, reason) =>
      logger.debug({name, state: next}, fmt('frigate event state', prev + ' -> ' + next, reason)),
    onEventRefused: (prev, next, reason) =>
      logger.debug({name, state: prev}, fmt('refused frigate event state', prev + ' -> ' + next, reason)),
  });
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

/**
 * Resolves the clamped hold duration in seconds for an external `/api/wake` request.
 *
 * @param {unknown} rawDuration - Optional explicit duration (seconds) from request body/query.
 * @param {{ maxMs: number, baseHoldMs: number, minSecs?: number }} bounds - Duration bounds.
 * @returns {number}
 */
function resolveApiWakeDurationSecs(rawDuration, bounds) {
  const minSecs = bounds.minSecs ?? DEFAULT_MIN_WAKE_SECS;
  const camMaxSecs = Math.round(bounds.maxMs / MS_PER_SECOND);
  const camHoldSecs = Math.round(bounds.baseHoldMs / MS_PER_SECOND);
  const hasExplicit = rawDuration !== undefined && rawDuration !== null && !Number.isNaN(Number(rawDuration));
  return hasExplicit ? Math.max(minSecs, Math.min(camMaxSecs, Number(rawDuration))) : camHoldSecs;
}

/**
 * Returns true when a camera identity matches a target identifier token (by name, serial, or slugified title).
 *
 * @param {{ name: string, serial: string, title: string }} id - Camera identity strings.
 * @param {{ lowerToken: string, slugToken: string, slugifyFn: (str: string) => string }} query - Token matcher.
 * @returns {boolean}
 */
function matchesCameraToken(id, query) {
  return Boolean(
    String(id.name).toLowerCase() === query.lowerToken ||
    String(id.serial).toLowerCase() === query.lowerToken ||
    query.slugifyFn(id.name) === query.slugToken ||
    query.slugifyFn(id.title) === query.slugToken
  );
}

/**
 * Resolves the structured initiator tag when a candidate camera preempts an active camera on a station P2P slot.
 *
 * @param {{ selfMotion: boolean, curMotion: boolean, selfPrio: number, curPrio: number }} cmp - Motion and score pair.
 * @returns {string}
 */
function resolvePreemptInitiator(cmp) {
  if (!cmp.selfMotion) {
    return 'bridge-arbitrator/newer-viewer';
  }
  if (!cmp.curMotion) {
    return 'bridge-arbitrator/motion-over-viewer';
  }
  return cmp.selfPrio > cmp.curPrio ? 'bridge-arbitrator/higher-priority-event' : 'bridge-arbitrator/newer-motion';
}

/**
 * Resolves the visual frame stage marker ('S', 'FB', 'B', or 'L').
 *
 * @param {{
 *   active: boolean,
 *   backfillPlayback: boolean,
 *   continuationWithPending: boolean,
 *   playedPastFirst: boolean,
 * }} state - Current session and backfill playback flags.
 * @returns {'S'|'FB'|'B'|'L'}
 */
function resolveFrameMarker(state) {
  if (!state.active) {
    return state.continuationWithPending ? FRAME_STAGE_MARKERS.BACKFILL : FRAME_STAGE_MARKERS.SNAPSHOT;
  }
  if (!state.backfillPlayback) {
    return FRAME_STAGE_MARKERS.LIVE;
  }
  return state.playedPastFirst ? FRAME_STAGE_MARKERS.BACKFILL : FRAME_STAGE_MARKERS.FIRST_BACKFILL;
}

/**
 * Builds `/api/status` camera summary by handing `cam` directly to `coordinator.toStatusSummary`.
 *
 * @param {import('../camera').Camera} cam - Target Camera instance.
 * @param {import('./camera-coordinator').CameraCoordinator} coordinator - Camera runtime coordinator.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {CameraStatusSummary}
 */
function buildStatusSummaryFromCamera(cam, coordinator, now) {
  return coordinator.toStatusSummary(now, cam);
}

/**
 * Builds the `card_theme: "hud"` model by handing `cam` directly to `coordinator.buildDebugHud`.
 *
 * @param {import('../camera').Camera} cam - Target Camera instance.
 * @param {import('./camera-coordinator').CameraCoordinator} coordinator - Camera runtime coordinator.
 * @param {number|{ now: number, opts?: { frameMarker?: string|null, statusTitle?: string|null } }} nowOrCtx
 *   - Timestamp in ms or `{now, opts}` descriptor.
 * @returns {import('./debug-hud').DebugHudModel}
 */
function buildDebugHudFromCamera(cam, coordinator, nowOrCtx) {
  if (typeof nowOrCtx === 'number') {
    return coordinator.buildDebugHud(nowOrCtx, undefined, cam);
  }
  return coordinator.buildDebugHud(nowOrCtx.now, nowOrCtx.opts, cam);
}

/**
 * Resolves the structured preemption initiator tag between `selfCam` and `curCam` at `now`.
 *
 * @param {import('../camera').Camera} selfCam - Preempting candidate camera.
 * @param {import('../camera').Camera} curCam - Currently active camera.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function resolveCameraPreemptInitiator(selfCam, curCam, now) {
  return resolvePreemptInitiator({
    selfMotion: selfCam.isInMotion(now),
    curMotion: curCam.isInMotion(now),
    selfPrio: selfCam.getEffectivePriority(now),
    curPrio: curCam.getEffectivePriority(now),
  });
}

const CameraSummaries = Object.freeze({
  DEFAULT_FRESH_FRAME_MAX_AGE_MS,
  formatBackfillQueryAttemptLog,
  matchesCameraToken,
  buildStatusSummaryFromCamera,
  buildDebugHudFromCamera,
  resolveCameraPreemptInitiator,
});

module.exports = {
  FIRST_BACKFILL_PLAYED_FRAME_COUNT,
  API_WAKE_STATUSES,
  CAMERA_RUNTIME_STATUSES,
  CameraConfigSummaryBuilder,
  CameraStatusBuilder,
  shouldProbeStartupSnapshot,
  buildCameraConfigSummary,
  createCameraConfigSummaryMemo,
  createCameraStatusSummaryContext,
  createCameraDebugHudContext,
  buildCameraStatusSummary,
  buildCameraDebugHud,
  prepareCardRenderContext,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
  createFsmTransitionLoggers,
  formatStartupSummary,
  resolveApiWakeDurationSecs,
  resolveFrameMarker,
  CameraSummaries,
};
