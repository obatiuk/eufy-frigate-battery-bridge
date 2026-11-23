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

const {ACTIVE_HWACCEL, SLEEP_SCREENS, CARD_STATUS_TITLES, STREAM_MODES, FRAME_STAGE_MARKERS} = require('../../config');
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
 * Resolves the high-level semantic runtime status kind for GET /api/status without mutating state.
 *
 * @param {{
 *   streaming: boolean,
 *   backfillOrCont: boolean,
 *   active: boolean,
 *   backfillPlayback: boolean,
 *   directRtsp: boolean,
 *   waiting: boolean,
 *   disrupted: boolean,
 *   lowBattery: boolean,
 * }} flags - Current camera activity and health flags.
 * @returns {string}
 */
function resolveRuntimeStatus(flags) {
  if (flags.streaming) {
    return flags.backfillOrCont ? CAMERA_RUNTIME_STATUSES.BACKFILL : CAMERA_RUNTIME_STATUSES.LIVE;
  }
  if (flags.active && !flags.backfillPlayback && !flags.directRtsp) {
    return CAMERA_RUNTIME_STATUSES.WAKING;
  }
  if (flags.waiting) {
    return CAMERA_RUNTIME_STATUSES.WAITING;
  }
  if (flags.disrupted) {
    return CAMERA_RUNTIME_STATUSES.DISCONNECTED;
  }
  if (!flags.directRtsp && flags.lowBattery) {
    return CAMERA_RUNTIME_STATUSES.LOW_BATTERY;
  }
  return CAMERA_RUNTIME_STATUSES.ASLEEP;
}

/**
 * Builds an immutable sanitized summary of one camera's effective configuration for GET /api/config.
 *
 * @param {Record<string, *>} ctx - Camera identity, mode/timer settings, and composed card/telemetry models.
 * @returns {Readonly<Record<string, *>>}
 */
function buildCameraConfigSummary(ctx) {
  const cardCfg = ctx.card.toConfigSummary();
  if (ctx.directRtsp) {
    return Object.freeze({
      name: ctx.name,
      serial: ctx.explicitSerial || null,
      title: ctx.displayTitle,
      station_serial: null,
      mode: ctx.mode,
      priority: null,
      use_rtsp: Boolean(ctx.useRtsp),
      rtsp_capable: ctx.rtspCapable,
      rtsp_url: ctx.maskedRtspUrl || null,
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
      startup_snapshot: null,
      card_show_on_live: cardCfg.card_show_on_live,
      auto_frigate_mask: ctx.card.hasAutoFrigateMask(),
      preserve_aspect_ratio: Boolean(ctx.preserveAspect),
      telemetry: null,
    });
  }
  const hwCfg = ctx.telemetry.getHardwareRecordingConfig();
  return Object.freeze({
    name: ctx.name,
    serial: ctx.serial,
    title: ctx.displayTitle,
    station_serial: ctx.stationSerial || null,
    mode: ctx.mode,
    priority: ctx.priority,
    use_rtsp: Boolean(ctx.useRtsp),
    rtsp_capable: ctx.rtspCapable,
    rtsp_url: ctx.useRtsp ? ctx.maskedRtspUrl || null : null,
    backfill_only: Boolean(ctx.alwaysBackfill),
    backfill_enabled: Boolean(ctx.backfillDownloads),
    hold_secs: Math.round(ctx.baseHoldMs / MS_PER_SECOND),
    stream_max_secs: Math.round(ctx.timers.maxMs / MS_PER_SECOND),
    frigate_event_secs: ctx.configuredEventSecs,
    end_early: ctx.endEarly,
    idle_timeout_secs: ctx.alwaysBackfill ? null : Math.round(ctx.timers.earlySleepMs / MS_PER_SECOND),
    view_linger_secs: Math.round(ctx.timers.lingerMs / MS_PER_SECOND),
    view_max_secs: Math.round(ctx.timers.viewMaxMs / MS_PER_SECOND),
    low_battery_threshold: ctx.telemetry.getLowBatteryThreshold(),
    critical_battery_threshold: ctx.telemetry.getCriticalBatteryThreshold(),
    low_battery_hold_secs: Math.round(ctx.timers.lowBatHoldMs / MS_PER_SECOND),
    low_battery_wake_on_view: ctx.telemetry.allowsLowBatteryWakeOnView(),
    power_mode: hwCfg.powerMode,
    recording_clip_length: hwCfg.recordingClipLength,
    recording_end_early: hwCfg.recordingEndClipMotionStops,
    recording_retrigger_interval: hwCfg.recordingRetriggerInterval,
    streaming_quality: hwCfg.streamingQuality,
    track_stuck_spotlight: ctx.radioGuard.hasStuckSpotlightTracking(),
    card_theme: cardCfg.card_theme,
    card_position: cardCfg.card_position,
    sleep_screen: cardCfg.sleep_screen,
    startup_snapshot: ctx.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT ? ctx.startupSnapshot : null,
    card_show_on_live: cardCfg.card_show_on_live,
    auto_frigate_mask: ctx.card.hasAutoFrigateMask(),
    preserve_aspect_ratio: Boolean(ctx.preserveAspect),
    telemetry: ctx.telemetry.toConfigSummary(ctx.card.getLayout()),
  });
}

/**
 * Builds the upstream connectivity status sub-object for GET /api/status.
 *
 * @param {boolean} directRtsp - Whether camera uses direct rtsp_url.
 * @param {import('../telemetry').Telemetry} telemetry - Telemetry sub-model.
 * @returns {Readonly<Record<string, boolean|null>>}
 */
function buildServicesSummary(directRtsp, telemetry) {
  return Object.freeze({
    ws_connected: directRtsp ? null : telemetry.isWsConnected(),
    station_connected: directRtsp ? null : telemetry.isStationConnected(),
    endpoint_reachable: directRtsp ? telemetry.isStationConnected() : null,
    frigate_connected: telemetry.isFrigateConnected(),
    go2rtc_connected: telemetry.isGo2rtcConnected(),
  });
}

/**
 * Builds the Eufy hardware trigger status sub-object for GET /api/status (null on direct rtsp_url).
 *
 * @param {Record<string, *>} ctx - Status context.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Readonly<Record<string, *>>|null}
 */
function buildTriggersSummary(ctx, now) {
  if (ctx.directRtsp) {
    return null;
  }
  const lastMotionAt = ctx.session.getLastMotionAt();
  return Object.freeze({
    active: ctx.activeTriggers,
    active_events: ctx.activeTriggers ? Object.freeze(ctx.hardwareTriggers.activeEvents()) : Object.freeze([]),
    last_event: ctx.hardwareTriggers.lastStartEvent() || null,
    last_event_ago_secs: lastMotionAt > 0 ? Math.max(0, Math.round((now - lastMotionAt) / MS_PER_SECOND)) : null,
  });
}

/**
 * Builds the deeply frozen runtime status summary for GET /api/status without mutating FSM state.
 *
 * @param {Record<string, *>} ctx - Camera identity, runtime flags, and composed sub-models.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Readonly<Record<string, *>>}
 */
function buildCameraStatusSummary(ctx, now) {
  const {directRtsp, telemetry, session, sessionLifecycle, frames, viewerSet, eventFiling, backfill} = ctx;
  const isOffline = telemetry.isDeviceOffline();
  const reachable = directRtsp
    ? telemetry.isStationConnected()
    : Boolean(telemetry.isWsConnected() && telemetry.isStationConnected() && !isOffline);

  return Object.freeze({
    name: ctx.name,
    serial: directRtsp ? ctx.explicitSerial || null : ctx.serial,
    title: ctx.displayTitle,
    station_serial: directRtsp ? null : ctx.stationSerial || null,
    mode: ctx.mode,
    rtsp_direct: Boolean(directRtsp),
    rtsp_capable: ctx.rtspCapable,
    rtsp_url: directRtsp || ctx.useRtsp ? ctx.maskedRtspUrl || null : null,
    status: resolveRuntimeStatus({
      streaming: ctx.streamingLive || Boolean(session.isActive() && session.hasGotVideo()),
      backfillOrCont: session.isBackfillPlayback() || backfill.hasContinuation(),
      active: session.isActive(),
      backfillPlayback: session.isBackfillPlayback(),
      directRtsp,
      waiting: ctx.waitingForSlotOrBackfill,
      disrupted: telemetry.hasServiceDisruption(),
      lowBattery: telemetry.isLowBattery(),
    }),
    session_state: ctx.sessionState,
    state_duration_secs: Math.max(0, Math.round((now - (sessionLifecycle.getChangedAt() || now)) / MS_PER_SECOND)),
    active: session.isActive(),
    passive_probe: session.isPassiveRtspDirectProbe(),
    reachable,
    disrupted: telemetry.hasServiceDisruption(),
    offline: isOffline,
    offline_reason: telemetry.getOfflineReason() || null,
    last_seen: telemetry.getLastSeen() || null,
    services: buildServicesSummary(directRtsp, telemetry),
    encoder: frames.toEncoderStatusSummary(now, {
      pausedForOffline: ctx.offline.isEncoderStopped(),
      sessionActive: session.isActive(),
      globalHwaccel: ACTIVE_HWACCEL,
    }),
    session: session.toStatusSummary(now, {
      isRtspDirect: directRtsp,
      isBackfillPlayback: session.isBackfillPlayback(),
      queuedLiveFrames: frames.getBufferedLiveFrameCount(),
      queuedDownloadFrames: backfill.getBufferedFrames().length,
    }),
    viewers: Object.freeze({
      connected: viewerSet.count(),
      waking: viewerSet.wakingCount(),
      actively_viewing: session.isActivelyViewing(now),
    }),
    frigate_event: Object.freeze({
      ...eventFiling.toStatusSummary(now, ctx.card.hasAutoFrigateMask() ? ctx.card.hasSyncedMaskPolygon() : null),
      state: ctx.eventState,
    }),
    backfill: directRtsp ? null : backfill.toStatusSummary(session.isBackfillPlayback(), SESSION_STATES.IDLE),
    triggers: buildTriggersSummary(ctx, now),
    telemetry: telemetry.toStatusSummary(),
  });
}

/**
 * Builds the immutable diagnostic HUD model (`{ rail, rows }`) across composed sub-models.
 *
 * @param {Record<string, *>} ctx - Camera identity, runtime flags, and composed sub-models.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{ frameMarker?: string|null, statusTitle?: string|null }} [opts={}] - Optional left-rail overrides.
 * @returns {import('./debug-hud').DebugHudModel}
 */
function buildCameraDebugHud(ctx, now, opts = {}) {
  const hud = DebugHudBuilder.at(now).withIdentity({
    mode: ctx.mode,
    directRtsp: ctx.directRtsp,
    frameMarker: opts.frameMarker,
    statusTitle: opts.statusTitle,
  });
  ctx.sessionLifecycle.applyHud(hud);
  hud.withLifecycle({
    live: Boolean(ctx.session.isActive() || ctx.frames.isInKeyframeBurst(now)),
    streamingLive: ctx.streamingLive,
    waiting: ctx.waitingForSlotOrBackfill,
    measuredFps: ctx.frames.getMeasuredFps(),
    liveQueueLength: ctx.frames.getBufferedLiveFrameCount(),
    stoppingP2p: ctx.radioGuard.isStoppingP2p(),
  });
  ctx.session.applyHud(hud);
  ctx.viewerSet.applyHud(hud, ctx.activeTriggers);
  ctx.telemetry.applyHud(hud, {
    rtspEnabled: ctx.rtspEnabledFlag,
    idleRssiChangeCount: ctx.radioGuard.getIdleRssiChangeCount(),
  });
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
 *   status: Record<string, *>,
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
 * @param {{ debug: (scope: *, msg: string) => void }} logger - Bridge logger instance.
 * @param {*} camScope - Camera log scope passed to SessionLifecycle logs.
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
  const fmt = (prefix, step, reason) => prefix + ': ' + step + (reason ? ' (' + reason + ')' : '');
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
 * @param {*} rawDuration - Optional explicit duration (seconds) from request body/query.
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
 * Builds `/api/status` camera summary by sampling pure Camera queries into `coordinator.toStatusSummary`.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {Record<string, *>} coordinator - Camera runtime coordinator.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Readonly<Record<string, *>>}
 */
function buildStatusSummaryFromCamera(cam, coordinator, now) {
  return coordinator.toStatusSummary(now, {
    sessionState: cam.getSessionState(now),
    eventState: cam.getFrigateEventState(now),
    streamingLive: cam.isStreamingLive(now, DEFAULT_FRESH_FRAME_MAX_AGE_MS),
    waitingForSlotOrBackfill: cam.isWaitingForSlotOrBackfill(now, DEFAULT_FRESH_FRAME_MAX_AGE_MS),
    activeTriggers: cam.hasActiveHardwareTriggers(now),
  });
}

/**
 * Builds the `card_theme: "hud"` model by sampling pure Camera queries into `coordinator.buildDebugHud`.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {Record<string, *>} coordinator - Camera runtime coordinator.
 * @param {{ now: number, opts: { frameMarker?: string|null, statusTitle?: string|null } }} ctx - HUD timestamp/options.
 * @returns {import('./debug-hud').DebugHudModel}
 */
function buildDebugHudFromCamera(cam, coordinator, ctx) {
  return coordinator.buildDebugHud(ctx.now, ctx.opts, {
    streamingLive: cam.isStreamingLive(ctx.now, DEFAULT_FRESH_FRAME_MAX_AGE_MS),
    waiting: cam.isWaitingForSlotOrBackfill(ctx.now, DEFAULT_FRESH_FRAME_MAX_AGE_MS),
    activeTriggers: cam.hasActiveHardwareTriggers(ctx.now),
  });
}

/**
 * Resolves the structured preemption initiator tag between `selfCam` and `curCam` at `now`.
 *
 * @param {Record<string, *>} selfCam - Preempting candidate camera.
 * @param {Record<string, *>} curCam - Currently active camera.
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
  shouldProbeStartupSnapshot,
  resolveRuntimeStatus,
  buildCameraConfigSummary,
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
