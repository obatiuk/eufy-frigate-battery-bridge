// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure read-only runtime projections for one Camera: sanitized GET /api/status payloads, StatusCard scene preparation,
 * FSM transition loggers, and DebugHudBuilder composition.
 */
'use strict';

const {ACTIVE_HWACCEL, CARD_STATUS_TITLES, FRAME_STAGE_MARKERS} = require('../../infra/config');
const {SESSION_STATES, FSM_KINDS, recordFsmTransitionTrace} = require('./states');
const {DebugHudBuilder} = require('./debug-hud');
const {resolveSummaryCapabilities} = require('./camera-config-summary');
const {TRACE_ENABLED} = require('../../infra/trace');

const MS_PER_SECOND = 1000;
const DEFAULT_FRESH_FRAME_MAX_AGE_MS = 2000;
const FIRST_BACKFILL_PLAYED_FRAME_COUNT = 1;

const CAMERA_RUNTIME_STATUSES = Object.freeze({
  LIVE: 'live',
  BACKFILL: 'backfill',
  WAKING: 'waking',
  WAITING: 'waiting',
  DISCONNECTED: 'disconnected',
  LOW_BATTERY: 'low_battery',
  ASLEEP: 'asleep',
});

/** @type {readonly never[]} */
const EMPTY_FROZEN_ARRAY = Object.freeze([]);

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
 *   useRtsp: boolean,
 *   rtspCapable: boolean,
 *   maskedRtspUrl: string,
 *   sessionState: string,
 *   eventState: string,
 *   streamingLive: boolean,
 *   waitingForSlotOrBackfill: boolean,
 *   activeTriggers: boolean,
 *   unsupportedModeReason?: string,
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
 *   ptz?: import('../ptz').PtzState,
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
  if (ctx.unsupportedModeReason || telemetry.hasServiceDisruption()) {
    return CAMERA_RUNTIME_STATUSES.DISCONNECTED;
  }
  if (usesEufyWs && telemetry.isLowBattery()) {
    return CAMERA_RUNTIME_STATUSES.LOW_BATTERY;
  }
  return CAMERA_RUNTIME_STATUSES.ASLEEP;
}

const DEFAULT_CAMERA_SERVICES = Object.freeze({
  eufy_connected: null,
  station_connected: null,
  endpoint_reachable: null,
  frigate_connected: false,
  go2rtc_connected: false,
});

const HEALTHY_EUFY_SERVICES_SUMMARY = Object.freeze({
  eufy_connected: true,
  station_connected: true,
  endpoint_reachable: null,
  frigate_connected: true,
  go2rtc_connected: true,
});

const HEALTHY_DIRECT_SERVICES_SUMMARY = Object.freeze({
  eufy_connected: null,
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

const ZERO_CAMERA_METRICS = Object.freeze({
  wakes_live: 0,
  wakes_backfill: 0,
  live_secs: 0,
  backfill_secs: 0,
  encoder_restarts: 0,
  rewakes: 0,
});

/**
 * Maps FramePipeline go2rtc producer state to true (active), false (polled empty), or null (before first poll).
 *
 * @param {import('./frame-pipeline').FramePipeline} frames - Frame pipeline sub-model.
 * @returns {boolean|null}
 */
function resolveGo2rtcProducerActive(frames) {
  if (frames.isGo2rtcProducerActive()) {
    return true;
  }
  return frames.go2rtcMissingSinceAt > 0 ? false : null;
}

/**
 * Projects FramePipeline.toEncoderStatusSummary() with nullable hwaccel_fallback_reason and go2rtc health fields.
 *
 * @param {import('./frame-pipeline').FramePipeline} frames - Frame pipeline sub-model.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{ pausedForOffline: boolean, sessionActive: boolean, globalHwaccel?: string }} opts - Encoder status options.
 * @returns {Readonly<{
 *   running: boolean,
 *   paused_for_offline: boolean,
 *   codec: string,
 *   hwaccel_fallback: boolean,
 *   vaapi_cqp_fallback: boolean,
 *   hwaccel_fallback_reason: string|null,
 *   encoder_restarts: number,
 *   stalled_secs: number,
 *   go2rtc_producer_active: boolean|null,
 *   go2rtc_stalled_secs: number,
 *   consumer_connected: boolean,
 *   stdin_backpressured: boolean,
 *   target_fps: number,
 *   measured_fps: number,
 *   last_write_ago_secs: number,
 *   has_cached_snapshot: boolean,
 * }>}
 */
function buildEncoderStatusProjection(frames, now, opts) {
  const base = frames.toEncoderStatusSummary(now, opts);
  return Object.freeze({
    running: base.running,
    paused_for_offline: base.paused_for_offline,
    codec: base.codec,
    hwaccel_fallback: base.hwaccel_fallback,
    vaapi_cqp_fallback: Boolean(base.vaapi_cqp_fallback),
    hwaccel_fallback_reason: base.hwaccel_fallback_reason || null,
    encoder_restarts: base.encoder_restarts,
    stalled_secs: base.stalled_secs,
    go2rtc_producer_active: resolveGo2rtcProducerActive(frames),
    go2rtc_stalled_secs: base.stalled_secs,
    consumer_connected: base.consumer_connected,
    stdin_backpressured: base.stdin_backpressured,
    target_fps: base.target_fps,
    measured_fps: base.measured_fps,
    last_write_ago_secs: base.last_write_ago_secs,
    has_cached_snapshot: base.has_cached_snapshot,
  });
}

/**
 * Builds the frozen since-startup operational metrics sub-object for GET /api/status (whole seconds floored).
 *
 * @param {import('./session-lifecycle').SessionLifecycle} sessionLifecycle - Session lifecycle sub-model.
 * @param {import('./frame-pipeline').FramePipeline} frames - Frame pipeline sub-model.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Readonly<{
 *   wakes_live: number,
 *   wakes_backfill: number,
 *   live_secs: number,
 *   backfill_secs: number,
 *   encoder_restarts: number,
 *   rewakes: number,
 * }>}
 */
function buildMetricsSummary(sessionLifecycle, frames, now) {
  const wakesLive = sessionLifecycle.getWakesLive();
  const wakesBackfill = sessionLifecycle.getWakesBackfill();
  const liveSecs = Math.floor(sessionLifecycle.getLiveMs(now) / MS_PER_SECOND);
  const backfillSecs = Math.floor(sessionLifecycle.getBackfillMs(now) / MS_PER_SECOND);
  const encoderRestarts = frames.getEncoderRestarts();
  const rewakes = sessionLifecycle.getRewakes();
  if (
    wakesLive === 0 &&
    wakesBackfill === 0 &&
    liveSecs === 0 &&
    backfillSecs === 0 &&
    encoderRestarts === 0 &&
    rewakes === 0
  ) {
    return ZERO_CAMERA_METRICS;
  }
  return Object.freeze({
    wakes_live: wakesLive,
    wakes_backfill: wakesBackfill,
    live_secs: liveSecs,
    backfill_secs: backfillSecs,
    encoder_restarts: encoderRestarts,
    rewakes,
  });
}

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
  const queuedDownloadFrames = ctx.backfill.getPlayback().getBufferedFrames().length;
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
 *   eufy_connected: boolean|null,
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
      eufy_connected: wsOk,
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
    eufy_connected: null,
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
  const lastMotionAt = ctx.session.getHold().getLastMotionAt();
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
 *   unsupported_mode_reason: string|null,
 *   offline: boolean,
 *   offline_reason: string|null,
 *   last_seen: string|null,
 *   services: ReturnType<typeof buildServicesSummary>,
 *   encoder: ReturnType<typeof buildEncoderStatusProjection>,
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
 *   metrics: ReturnType<typeof buildMetricsSummary>,
 *   ptz: ReturnType<import('../ptz').PtzState['toStatusSummary']>|null,
 * }>} CameraStatusSummary
 */

/**
 * Creates a fresh pre-shaped 27-key mutable status summary draft in canonical schema order.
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
    unsupported_mode_reason: null,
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
    metrics: ZERO_CAMERA_METRICS,
    ptz: null,
  };
}

/**
 * Staged capability-gated builder producing the 27-key runtime camera slice in GET /api/status.
 */
class CameraStatusBuilder {
  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {import('../../infra/config/camera-config').CameraCapabilities} capabilities - Camera capability traits.
   */
  constructor(now, capabilities) {
    /** @type {number} */
    this._now = now;
    /** @type {import('../../infra/config/camera-config').CameraCapabilities} */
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
   * @param {import('../../infra/config/camera-config').CameraCapabilities} capabilities - Camera capability traits.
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
    const unsupportedModeReason = ctx.unsupportedModeReason || '';
    const disrupted = Boolean(unsupportedModeReason || telemetry.hasServiceDisruption());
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
      : Boolean(telemetry.isStationConnected() && !isOffline);
    d.disrupted = disrupted;
    d.unsupported_mode_reason = unsupportedModeReason || null;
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
    const {telemetry, session, sessionLifecycle, frames, viewerSet, eventFiling} = ctx;
    const d = this._mutableDraft();
    d.services = buildServicesSummary(usesEufyWs, telemetry);
    d.encoder = buildEncoderStatusProjection(
      frames,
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
    d.metrics = buildMetricsSummary(sessionLifecycle, frames, this._now);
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
    d.ptz = (usesEufyWs || Boolean(ctx.explicitSerial)) && ctx.ptz ? ctx.ptz.toStatusSummary(this._now) : null;
    return this;
  }

  /**
   * Finalizes and freezes the runtime camera status summary object in canonical 27-key order.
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
}

/**
 * Builds the deeply frozen runtime status summary for GET /api/status via `CameraStatusBuilder`,
 * reusing `ctx.statusBuilder` when bound to a `Camera` so steady polls allocate zero wrappers.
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
 * Creates a pre-shaped reusable `CameraStatusSummaryContext` bound once per `Camera` so
 * `GET /api/status` polls update dynamic flags in place without allocating a 25-key wrapper object.
 *
 * @param {import('../../infra/config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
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
 *   ptz?: import('../ptz').PtzState,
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
    unsupportedModeReason: '',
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
    ptz: models.ptz,
  };
}

/**
 * Creates a pre-shaped reusable `CameraDebugHudContext` (including a reusable `DebugHudBuilder`) bound
 * once per `Camera` so 5/15 fps `card_theme: "hud"` renders avoid wrapper and builder churn.
 *
 * @param {import('../../infra/config/camera-config').ResolvedCameraConfig} resolvedCfg - Frozen camera config.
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
 *   unsupportedModeReason?: string,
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
  const asleepTitle =
    ctx.unsupportedModeReason || ctx.telemetry.hasServiceDisruption()
      ? CARD_STATUS_TITLES.DISCONNECTED
      : ctx.telemetry.isLowBattery()
        ? CARD_STATUS_TITLES.ASLEEP_LOW_BATTERY
        : CARD_STATUS_TITLES.ASLEEP;
  const inFlightFrame = ctx.frames.isEncoderStdinBackpressured() ? ctx.frames.getLastSentFrame() : null;
  const asleep = ctx.card.getAsleepBuffer();
  const waking = ctx.card.peekWakingBuffer();
  const busy = ctx.card.peekBusyBuffer();
  return Object.freeze({
    asleepTitle,
    cardConfig: ctx.card.getConfig(),
    cardLayout: ctx.card.getLayout(),
    lastFrame: ctx.frames.getLastFrame(),
    status: ctx.telemetry.toStatusSnapshot(),
    buildHud: ctx.buildHud,
    asleepBuf: ctx.card.acquireRenderTarget(asleep, asleep === inFlightFrame),
    wakingBuf: waking ? ctx.card.acquireRenderTarget(waking, waking === inFlightFrame) : null,
    busyBuf: busy ? ctx.card.acquireRenderTarget(busy, busy === inFlightFrame) : null,
  });
}

/**
 * Builds the debug-log transition callbacks wired into SessionLifecycle, StreamSession, and FrigateEventFiling.
 *
 * @param {{ debug: (scope: import('../../infra/logger').LogScopeInput, msg: string) => void }} logger - Bridge logger.
 * @param {import('../../infra/logger').LogScopeInput} camScope - Camera log scope passed to SessionLifecycle logs.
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
  if (!TRACE_ENABLED) {
    return Object.freeze({
      sessionCallbacks: {
        onTransition: (prev, next, reason) =>
          logger.debug(camScope, fmt('session state', prev + ' -> ' + next, reason)),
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
  const traceScope = camScope || name;
  return Object.freeze({
    sessionCallbacks: {
      onTransition: (prev, next, reason) => {
        logger.debug(camScope, fmt('session state', prev + ' -> ' + next, reason));
        recordFsmTransitionTrace(FSM_KINDS.SESSION, traceScope, {prev, next, accepted: true, reason});
      },
      onRefused: (prev, next, reason) => {
        logger.debug(camScope, fmt('refused session state', prev + ' -> ' + next, reason));
        recordFsmTransitionTrace(FSM_KINDS.SESSION, traceScope, {prev, next, accepted: false, reason});
      },
    },
    decoderCallbacks: {
      onDecoderTransition: (prev, next, reason) => {
        logger.debug({name, state: next}, fmt('decoder state', prev + ' -> ' + next, reason));
        recordFsmTransitionTrace(FSM_KINDS.DECODER, traceScope, {prev, next, accepted: true, reason});
      },
      onDecoderRefused: (prev, next, reason) => {
        logger.debug({name, state: prev}, fmt('refused decoder state', prev + ' -> ' + next, reason));
        recordFsmTransitionTrace(FSM_KINDS.DECODER, traceScope, {prev, next, accepted: false, reason});
      },
    },
    onEventTransition: (prev, next, reason) => {
      logger.debug({name, state: next}, fmt('frigate event state', prev + ' -> ' + next, reason));
      recordFsmTransitionTrace(FSM_KINDS.FRIGATE_EVENT, traceScope, {prev, next, accepted: true, reason});
    },
    onEventRefused: (prev, next, reason) => {
      logger.debug({name, state: prev}, fmt('refused frigate event state', prev + ' -> ' + next, reason));
      recordFsmTransitionTrace(FSM_KINDS.FRIGATE_EVENT, traceScope, {prev, next, accepted: false, reason});
    },
  });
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

const CameraSummaries = Object.freeze({
  DEFAULT_FRESH_FRAME_MAX_AGE_MS,
});

module.exports = {
  FIRST_BACKFILL_PLAYED_FRAME_COUNT,
  CAMERA_RUNTIME_STATUSES,
  CameraStatusBuilder,
  createCameraStatusSummaryContext,
  createCameraDebugHudContext,
  buildCameraStatusSummary,
  buildCameraDebugHud,
  prepareCardRenderContext,
  createFsmTransitionLoggers,
  resolveFrameMarker,
  CameraSummaries,
};
