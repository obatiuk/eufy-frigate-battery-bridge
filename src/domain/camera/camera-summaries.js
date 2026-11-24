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

const EUFY_TIMER_AND_BATTERY_KEYS = Object.freeze([
  'backfill_only',
  'backfill_enabled',
  'hold_secs',
  'stream_max_secs',
  'frigate_event_secs',
  'end_early',
  'idle_timeout_secs',
  'view_linger_secs',
  'view_max_secs',
  'low_battery_threshold',
  'critical_battery_threshold',
  'low_battery_hold_secs',
  'low_battery_wake_on_view',
]);

const EUFY_HARDWARE_KEYS = Object.freeze([
  'power_mode',
  'recording_clip_length',
  'recording_end_early',
  'recording_retrigger_interval',
  'streaming_quality',
  'track_stuck_spotlight',
]);

/**
 * Builds a frozen `null`-filled slice for every schema key in `keys`.
 *
 * @param {readonly string[]} keys - Schema keys owned by a disabled capability group.
 * @returns {Readonly<Record<string, null>>}
 */
function buildNullKeySlice(keys) {
  /** @type {Record<string, null>} */
  const out = {};
  for (const key of keys) {
    out[key] = null;
  }
  return Object.freeze(out);
}

const NULL_EUFY_TIMER_SLICE = buildNullKeySlice(EUFY_TIMER_AND_BATTERY_KEYS);
const NULL_EUFY_HARDWARE_SLICE = buildNullKeySlice(EUFY_HARDWARE_KEYS);
const EMPTY_FROZEN_SLICE = Object.freeze({});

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
 * Resolves the high-level semantic runtime status kind for GET /api/status without mutating state.
 *
 * @param {{
 *   streaming: boolean,
 *   backfillOrCont: boolean,
 *   active: boolean,
 *   backfillPlayback: boolean,
 *   usesEufyWs?: boolean,
 *   directRtsp?: boolean,
 *   waiting: boolean,
 *   disrupted: boolean,
 *   lowBattery: boolean,
 * }} flags - Current camera activity and health flags.
 * @returns {string}
 */
function resolveRuntimeStatus(flags) {
  const usesEufy = flags.usesEufyWs !== undefined ? Boolean(flags.usesEufyWs) : !flags.directRtsp;
  if (flags.streaming) {
    return flags.backfillOrCont ? CAMERA_RUNTIME_STATUSES.BACKFILL : CAMERA_RUNTIME_STATUSES.LIVE;
  }
  if (flags.active && !flags.backfillPlayback && usesEufy) {
    return CAMERA_RUNTIME_STATUSES.WAKING;
  }
  if (flags.waiting) {
    return CAMERA_RUNTIME_STATUSES.WAITING;
  }
  if (flags.disrupted) {
    return CAMERA_RUNTIME_STATUSES.DISCONNECTED;
  }
  if (usesEufy && flags.lowBattery) {
    return CAMERA_RUNTIME_STATUSES.LOW_BATTERY;
  }
  return CAMERA_RUNTIME_STATUSES.ASLEEP;
}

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
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._identitySlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._timersSlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._hardwareSlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._cardSlice = null;
  }

  /**
   * Populates camera identity, mode, priority, and RTSP routing fields in schema order.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera identity and routing context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withIdentityAndRouting(ctx = this._ctx) {
    const {usesEufyWs} = this._caps;
    this._identitySlice = Object.freeze({
      name: ctx.name,
      serial: usesEufyWs ? ctx.serial : ctx.explicitSerial || null,
      title: ctx.displayTitle,
      station_serial: usesEufyWs ? ctx.stationSerial || null : null,
      mode: ctx.mode,
      priority: usesEufyWs ? ctx.priority : null,
      use_rtsp: Boolean(ctx.useRtsp),
      rtsp_capable: ctx.rtspCapable,
      rtsp_url: !usesEufyWs || ctx.useRtsp ? ctx.maskedRtspUrl || null : null,
    });
    return this;
  }

  /**
   * Populates Eufy backfill, session timer, and low-battery fields, or nulls them when `!usesEufyWs`.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera timer and telemetry context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withEufyTimersAndBattery(ctx = this._ctx) {
    if (!this._caps.usesEufyWs) {
      this._timersSlice = NULL_EUFY_TIMER_SLICE;
      return this;
    }
    const {backfillOnlyOnEvent, supportsBackfill} = this._caps;
    this._timersSlice = Object.freeze({
      backfill_only: Boolean(backfillOnlyOnEvent),
      backfill_enabled: Boolean(supportsBackfill),
      hold_secs: Math.round(ctx.baseHoldMs / MS_PER_SECOND),
      stream_max_secs: Math.round(ctx.timers.maxMs / MS_PER_SECOND),
      frigate_event_secs: ctx.configuredEventSecs,
      end_early: ctx.endEarly,
      idle_timeout_secs: backfillOnlyOnEvent ? null : Math.round(ctx.timers.earlySleepMs / MS_PER_SECOND),
      view_linger_secs: Math.round(ctx.timers.lingerMs / MS_PER_SECOND),
      view_max_secs: Math.round(ctx.timers.viewMaxMs / MS_PER_SECOND),
      low_battery_threshold: ctx.telemetry.getLowBatteryThreshold(),
      critical_battery_threshold: ctx.telemetry.getCriticalBatteryThreshold(),
      low_battery_hold_secs: Math.round(ctx.timers.lowBatHoldMs / MS_PER_SECOND),
      low_battery_wake_on_view: ctx.telemetry.allowsLowBatteryWakeOnView(),
    });
    return this;
  }

  /**
   * Populates Eufy Power Manager, streaming quality, and spotlight fields, or nulls them when `!usesEufyWs`.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera telemetry and radio-guard context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withEufyHardware(ctx = this._ctx) {
    if (!this._caps.usesEufyWs) {
      this._hardwareSlice = NULL_EUFY_HARDWARE_SLICE;
      return this;
    }
    const hwCfg = ctx.telemetry.getHardwareRecordingConfig();
    this._hardwareSlice = Object.freeze({
      power_mode: hwCfg.powerMode,
      recording_clip_length: hwCfg.recordingClipLength,
      recording_end_early: hwCfg.recordingEndClipMotionStops,
      recording_retrigger_interval: hwCfg.recordingRetriggerInterval,
      streaming_quality: hwCfg.streamingQuality,
      track_stuck_spotlight: ctx.radioGuard.hasStuckSpotlightTracking(),
    });
    return this;
  }

  /**
   * Populates status card, sleep screen, aspect-ratio, and telemetry fields in schema order.
   *
   * @param {CameraConfigSummaryContext} [ctx=this._ctx] - Camera card and telemetry context.
   * @returns {CameraConfigSummaryBuilder}
   */
  withCardAndTelemetry(ctx = this._ctx) {
    const cardCfg = ctx.card.toConfigSummary();
    const canProbeSnapshot = this._caps.usesEufyWs && ctx.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT;
    this._cardSlice = Object.freeze({
      card_theme: cardCfg.card_theme,
      card_position: cardCfg.card_position,
      sleep_screen: cardCfg.sleep_screen,
      startup_snapshot: canProbeSnapshot ? ctx.startupSnapshot : null,
      card_show_on_live: cardCfg.card_show_on_live,
      auto_frigate_mask: ctx.card.hasAutoFrigateMask(),
      preserve_aspect_ratio: Boolean(ctx.preserveAspect),
      telemetry: this._caps.supportsTelemetry ? ctx.telemetry.toConfigSummary(ctx.card.getLayout()) : null,
    });
    return this;
  }

  /**
   * Finalizes and freezes the sanitized camera configuration summary object in canonical 36-key order.
   *
   * @returns {Readonly<Record<string, unknown>>}
   */
  build() {
    if (!this._identitySlice) this.withIdentityAndRouting(this._ctx);
    if (!this._timersSlice) this.withEufyTimersAndBattery(this._ctx);
    if (!this._hardwareSlice) this.withEufyHardware(this._ctx);
    if (!this._cardSlice) this.withCardAndTelemetry(this._ctx);
    return Object.freeze({
      ...this._identitySlice,
      ...this._timersSlice,
      ...this._hardwareSlice,
      ...this._cardSlice,
    });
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
  return Object.freeze({
    ws_connected: usesEufyWs ? telemetry.isWsConnected() : null,
    station_connected: usesEufyWs ? telemetry.isStationConnected() : null,
    endpoint_reachable: usesEufyWs ? null : telemetry.isStationConnected(),
    frigate_connected: telemetry.isFrigateConnected(),
    go2rtc_connected: telemetry.isGo2rtcConnected(),
  });
}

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
  return Object.freeze({
    active: ctx.activeTriggers,
    active_events: ctx.activeTriggers ? Object.freeze(ctx.hardwareTriggers.activeEvents()) : Object.freeze([]),
    last_event: ctx.hardwareTriggers.lastStartEvent() || null,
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
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._identitySlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._lifecycleSlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._subsystemsSlice = null;
    /** @type {Readonly<Record<string, unknown>>|null} */
    this._eufyRuntimeSlice = null;
  }

  /**
   * Populates camera identity, mode, and RTSP routing status fields in schema order.
   *
   * @param {CameraStatusSummaryContext} ctx - Camera identity and routing context.
   * @returns {CameraStatusBuilder}
   */
  withIdentity(ctx) {
    const {usesEufyWs} = this._caps;
    this._identitySlice = Object.freeze({
      name: ctx.name,
      serial: usesEufyWs ? ctx.serial : ctx.explicitSerial || null,
      title: ctx.displayTitle,
      station_serial: usesEufyWs ? ctx.stationSerial || null : null,
      mode: ctx.mode,
      rtsp_direct: !usesEufyWs,
      rtsp_capable: ctx.rtspCapable,
      rtsp_url: !usesEufyWs || ctx.useRtsp ? ctx.maskedRtspUrl || null : null,
    });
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
    const {telemetry, session, sessionLifecycle, backfill} = ctx;
    const isOffline = telemetry.isDeviceOffline();
    const reachable = usesEufyWs
      ? Boolean(telemetry.isWsConnected() && telemetry.isStationConnected() && !isOffline)
      : telemetry.isStationConnected();

    this._lifecycleSlice = Object.freeze({
      status: resolveRuntimeStatus({
        streaming: ctx.streamingLive || Boolean(session.isActive() && session.hasGotVideo()),
        backfillOrCont: session.isBackfillPlayback() || backfill.hasContinuation(),
        active: session.isActive(),
        backfillPlayback: session.isBackfillPlayback(),
        usesEufyWs,
        waiting: ctx.waitingForSlotOrBackfill,
        disrupted: telemetry.hasServiceDisruption(),
        lowBattery: telemetry.isLowBattery(),
      }),
      session_state: ctx.sessionState,
      state_duration_secs: Math.max(
        0,
        Math.round((this._now - (sessionLifecycle.getChangedAt() || this._now)) / MS_PER_SECOND)
      ),
      active: session.isActive(),
      passive_probe: session.isPassiveRtspDirectProbe(),
      reachable,
      disrupted: telemetry.hasServiceDisruption(),
      offline: isOffline,
      offline_reason: telemetry.getOfflineReason() || null,
      last_seen: telemetry.getLastSeen() || null,
    });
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
    const {telemetry, session, frames, viewerSet, eventFiling, backfill} = ctx;
    this._subsystemsSlice = Object.freeze({
      services: buildServicesSummary(usesEufyWs, telemetry),
      encoder: frames.toEncoderStatusSummary(this._now, {
        pausedForOffline: ctx.offline.isEncoderStopped(),
        sessionActive: session.isActive(),
        globalHwaccel,
      }),
      session: session.toStatusSummary(this._now, {
        isRtspDirect: !usesEufyWs,
        isBackfillPlayback: session.isBackfillPlayback(),
        queuedLiveFrames: frames.getBufferedLiveFrameCount(),
        queuedDownloadFrames: backfill.getBufferedFrames().length,
      }),
      viewers: Object.freeze({
        connected: viewerSet.count(),
        waking: viewerSet.wakingCount(),
        actively_viewing: session.isActivelyViewing(this._now),
      }),
      frigate_event: Object.freeze({
        ...eventFiling.toStatusSummary(
          this._now,
          ctx.card.hasAutoFrigateMask() ? ctx.card.hasSyncedMaskPolygon() : null
        ),
        state: ctx.eventState,
      }),
    });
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
    this._eufyRuntimeSlice = Object.freeze({
      backfill: usesEufyWs ? backfill.toStatusSummary(session.isBackfillPlayback(), SESSION_STATES.IDLE) : null,
      triggers: usesEufyWs ? buildTriggersSummary(ctx, this._now) : null,
      telemetry: supportsTelemetry ? telemetry.toStatusSummary() : null,
    });
    return this;
  }

  /**
   * Finalizes and freezes the runtime camera status summary object in canonical 26-key order.
   *
   * @returns {CameraStatusSummary}
   */
  build() {
    return /** @type {CameraStatusSummary} */ (
      Object.freeze({
        ...(this._identitySlice || EMPTY_FROZEN_SLICE),
        ...(this._lifecycleSlice || EMPTY_FROZEN_SLICE),
        ...(this._subsystemsSlice || EMPTY_FROZEN_SLICE),
        ...(this._eufyRuntimeSlice || EMPTY_FROZEN_SLICE),
      })
    );
  }
}

/**
 * Builds the deeply frozen runtime status summary for GET /api/status without mutating FSM state.
 *
 * @param {CameraStatusSummaryContext} ctx - Camera identity, runtime flags, and composed sub-models.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {CameraStatusSummary}
 */
function buildCameraStatusSummary(ctx, now) {
  return new CameraStatusBuilder(now, resolveSummaryCapabilities(ctx))
    .withIdentity(ctx)
    .withLifecycleAndHealth(ctx)
    .withSubsystems(ctx)
    .withEufyRuntime(ctx)
    .build();
}

/**
 * Builds the immutable diagnostic HUD model (`{ rail, rows }`) across composed sub-models.
 *
 * @param {CameraDebugHudContext} ctx - Camera identity, runtime flags, and composed sub-models.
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
 * Builds `/api/status` camera summary by sampling pure Camera queries into `coordinator.toStatusSummary`.
 *
 * @param {import('../camera').Camera} cam - Target Camera instance.
 * @param {import('./camera-coordinator').CameraCoordinator} coordinator - Camera runtime coordinator.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {CameraStatusSummary}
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
 * @param {import('../camera').Camera} cam - Target Camera instance.
 * @param {import('./camera-coordinator').CameraCoordinator} coordinator - Camera runtime coordinator.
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
