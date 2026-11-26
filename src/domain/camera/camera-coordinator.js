// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-camera runtime coordination across StreamSession, SessionLifecycle, BackfillState, FramePipeline, Telemetry,
 * StatusCard, FrigateEventFiling, FrigateActivityTracker, IdleRadioGuard, HardwareTriggerLedger, WakeScheduler,
 * ViewerSet, OfflineState, and AudioQueue.
 */
'use strict';

const {
  AUDIO_CHUNK,
  LIVE_FPS,
  COOLDOWN_MS,
  PREEMPT_EVENT_STREAMS,
  INSTANT_EVENT_SNAPSHOT,
  DEFAULT_EVENT_PRIORITY,
  SHORT_KEYFRAME_BURST_MS,
  ACTIVE_HWACCEL,
  CARD_STATUS_TITLES,
  CAMERA_MODES,
  STREAM_MODES,
  clampNum,
} = require('../../config');
const {log, maskSecrets, formatLocalHm} = require('../../logger');
const {Telemetry} = require('../telemetry');
const {StatusCard} = require('../status-card');
const {ViewerSet} = require('./viewer-set');
const {AudioQueue} = require('./audio-queue');
const {SessionLifecycle} = require('./session-lifecycle');
const {FrigateEventFiling} = require('./frigate-event-filing');
const {OfflineState} = require('./offline-state');
const {
  SESSION_STATES,
  FRIGATE_EVENT_STATES,
  ERROR_RTSP_WAKE_TIMEOUT_INITIATOR,
  ERROR_WATCHDOG_TIMEOUT_INITIATOR,
} = require('./states');
const {WAKE_KINDS, WakeRequest, WakeScheduler} = require('./wake-scheduler');
const {DOWNLOAD_EVENT_DURATION_MARGIN_SECS, isCompletedDownloadStop, BackfillState} = require('./backfill-state');
const {MAX_LIVE_BURST_FRAMES, DEFAULT_LIVE_FRAME_PACE_MS, FramePipeline} = require('./frame-pipeline');
const {STUCK_LIGHT_GRACE_MS, DEFAULT_UNSOLICITED_VIDEO_DELAY_MS, IdleRadioGuard} = require('./idle-radio-guard');
const {
  DEFAULT_HOLD_EXTEND_WINDOW_MS,
  DEFAULT_HOLD_SAFETY_MARGIN_MS,
  DEFAULT_FRIGATE_POLL_COOLDOWN_MS,
  DEFAULT_RECENT_FRIGATE_OBJECT_MS,
  DEFAULT_EARLY_SLEEP_POLL_MS,
  DEFAULT_EARLY_SLEEP_SETTLE_MS,
  FrigateActivityTracker,
} = require('./frigate-activity');
const {COMPANION_EVENT_BURST_MS, HardwareTriggerLedger} = require('./hardware-trigger-ledger');
const {StreamSession} = require('./stream-session');
const {
  FIRST_BACKFILL_PLAYED_FRAME_COUNT,
  shouldProbeStartupSnapshot,
  buildCameraStatusSummary,
  createCameraConfigSummaryMemo,
  createCameraStatusSummaryContext,
  createCameraDebugHudContext,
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
} = require('./camera-summaries');

const MS_PER_SECOND = 1000;
const HOMEBASE_3_SERIAL_PREFIX = 'T8030';
const DEFAULT_MIN_CLEAN_VIDEO_MS = 3000;
const DEFAULT_MID_STREAM_GRACE_MS = 3000;
const DEFAULT_MIN_EXTEND_MS = 5000;
const DEFAULT_EVENT_EXTEND_MARGIN_MS = 5000;
const DEFAULT_TRIGGER_LOG_DEBOUNCE_MS = 3000;
const DEFAULT_CANCEL_BACKFILL_VIDEO_MS = 5000;
const SUSTAINED_LIVE_VIDEO_CUTOFF_RATIO = 0.2;
const MIN_SUSTAINED_LIVE_VIDEO_CUTOFF_MS = 3000;
const MAX_SUSTAINED_LIVE_VIDEO_CUTOFF_MS = 15000;
const DEFAULT_MOTION_CLEAR_SETTLE_MS = 5000;
const DEFAULT_MIN_EVENT_VIDEO_MS = 10000;
const EXTERNAL_P2P_WAKE_REASON = 'external P2P wake - eufy-security-ws';
const EXTERNAL_RTSP_WAKE_REASON = 'external RTSP wake - eufy-security-ws';
const EXTERNAL_WAKE_INITIATOR = 'eufy-ws';
const ARBITRATOR_INITIATOR_PREFIX = 'bridge-arbitrator/';

/**
 * Resolves the transition reason logged when a camera session starts.
 *
 * @param {string} mode - Active stream mode.
 * @returns {string}
 */
function resolveSessionStartReason(mode) {
  if (mode === STREAM_MODES.RTSP) {
    return 'session start: rtsp';
  }
  return mode === STREAM_MODES.DOWNLOAD ? 'session start: backfill download' : 'session start: p2p';
}

/**
 * Resolves the IDLE transition reason logged when a live session ends without entering COOLDOWN.
 *
 * @param {boolean|undefined} hadVideo - Whether the session decoded video.
 * @param {boolean} preemptedByViewer - Whether stopped by a viewer switching cameras.
 * @returns {string}
 */
function resolveLiveEndIdleReason(hadVideo, preemptedByViewer) {
  if (preemptedByViewer) {
    return 'preempted by viewer';
  }
  return hadVideo ? 'direct rtsp session ended' : 'session ended without video';
}

/**
 * @typedef {{
 *   resolvedCfg: import('../../config/camera-config').ResolvedCameraConfig,
 *   explicitUseRtsp?: boolean,
 *   doorbell?: boolean,
 *   initialSnapshot?: Uint8Array|null,
 *   card: import('../status-card').StatusCard,
 *   telemetry: import('../telemetry').Telemetry,
 *   radioGuard: import('./idle-radio-guard').IdleRadioGuard,
 *   backfill: import('./backfill-state').BackfillState,
 *   hardwareTriggers: import('./hardware-trigger-ledger').HardwareTriggerLedger,
 *   sessionLifecycle: import('./session-lifecycle').SessionLifecycle,
 *   session: import('./stream-session').StreamSession,
 *   frigateActivity: import('./frigate-activity').FrigateActivityTracker,
 *   wake: import('./wake-scheduler').WakeScheduler,
 *   eventFiling: import('./frigate-event-filing').FrigateEventFiling,
 *   offline: import('./offline-state').OfflineState,
 *   frames: import('./frame-pipeline').FramePipeline,
 *   audioQueue: import('./audio-queue').AudioQueue,
 *   viewerSet: import('./viewer-set').ViewerSet,
 *   onRenderCards: () => void,
 * }} CameraCoordinatorSpec
 */

/**
 * Coordinates cross-sub-model state transitions and pure CQS queries for a single Camera aggregate.
 */
class CameraCoordinator {
  /**
   * @param {CameraCoordinatorSpec} spec - Resolved camera config and composed sub-models.
   */
  constructor(spec) {
    const {resolvedCfg} = spec;
    this.name = resolvedCfg.name;
    this.serial = resolvedCfg.serial;
    this.explicitSerial = String(resolvedCfg.explicitSerial || '');
    this.title = resolvedCfg.title;
    this.stationFallback = resolvedCfg.station_serial || '';
    /** @type {import('../../config/camera-config').CameraCapabilities} */
    this.capabilities = resolvedCfg.getCapabilities();
    this.directRtsp = !this.capabilities.usesEufyWs;
    this.timers = resolvedCfg.timers;
    this.mode = this.timers.mode;
    this.alwaysBackfill = this.capabilities.backfillOnlyOnEvent;
    this.backfillDownloads = this.capabilities.supportsBackfill;
    this.priority = resolvedCfg.priority;
    this.preserveAspect = Boolean(resolvedCfg.preserveAspect);
    this.useRtsp = Boolean(this.timers.useRtsp);
    this.doorbell = Boolean(spec.doorbell);
    this.startupSnapshot = resolvedCfg.startupSnapshot;

    this.stationSerial = resolvedCfg.station_serial || '';
    this.rtspUrl = resolvedCfg.rtsp_url || '';
    this.maskedRtspUrl = maskSecrets(this.rtspUrl);
    this._configSummaryMemo = createCameraConfigSummaryMemo(resolvedCfg, spec);
    this._statusSummaryCtx = createCameraStatusSummaryContext(resolvedCfg, spec);
    this._debugHudCtx = createCameraDebugHudContext(resolvedCfg, spec);
    /**
     * @type {Readonly<{
     *   out: Uint8Array,
     *   st: import('../telemetry-visuals').EvaluatedTelemetryVisualState,
     * }>|null}
     */
    this._liveOverlaySpec0 = null;
    /**
     * @type {Readonly<{
     *   out: Uint8Array,
     *   st: import('../telemetry-visuals').EvaluatedTelemetryVisualState,
     * }>|null}
     */
    this._liveOverlaySpec1 = null;
    this.rtspSupported = Boolean(
      this.directRtsp ||
      (this.capabilities.supportsRtspPull &&
        (this.mode === CAMERA_MODES.RTSP || resolvedCfg.use_rtsp === true || spec.explicitUseRtsp))
    );
    this.rtspEnabledChecked = false;
    this.propertySyncEpoch = 0;
    this.unexpectedRtspActive = false;
    this.needsStartupSnapshot = this.capabilities.usesEufyWs
      ? shouldProbeStartupSnapshot(
          spec.card.getSleepScreen(),
          resolvedCfg.startupSnapshot,
          spec.initialSnapshot ?? null
        )
      : false;
    this.isStartupProbe = false;
    this.eventPriority = 0;
    this.eventActive = false;
    this.lastApiTriggerLogAt = 0;

    /** @type {import('../status-card').StatusCard} */
    this.card = spec.card;
    /** @type {import('../telemetry').Telemetry} */
    this.telemetry = spec.telemetry;
    /** @type {import('./idle-radio-guard').IdleRadioGuard} */
    this.radioGuard = spec.radioGuard;
    /** @type {import('./backfill-state').BackfillState} */
    this.backfill = spec.backfill;
    /** @type {import('./hardware-trigger-ledger').HardwareTriggerLedger} */
    this.hardwareTriggers = spec.hardwareTriggers;
    /** @type {import('./session-lifecycle').SessionLifecycle} */
    this.sessionLifecycle = spec.sessionLifecycle;
    /** @type {import('./stream-session').StreamSession} */
    this.session = spec.session;
    /** @type {import('./frigate-activity').FrigateActivityTracker} */
    this.frigateActivity = spec.frigateActivity;
    /** @type {import('./wake-scheduler').WakeScheduler} */
    this.wake = spec.wake;
    /** @type {import('./frigate-event-filing').FrigateEventFiling} */
    this.eventFiling = spec.eventFiling;
    /** @type {import('./offline-state').OfflineState} */
    this.offline = spec.offline;
    /** @type {import('./frame-pipeline').FramePipeline} */
    this.frames = spec.frames;
    /** @type {import('./audio-queue').AudioQueue} */
    this.audioQueue = spec.audioQueue;
    /** @type {import('./viewer-set').ViewerSet} */
    this.viewerSet = spec.viewerSet;
    /** @type {() => void} */
    this.onRenderCards = spec.onRenderCards;
  }

  /** @returns {string} */
  getDisplayTitle() {
    return this.title || this.telemetry.getDeviceName() || this.name;
  }

  /** @returns {string} */
  getRtspUrl() {
    return this.rtspUrl;
  }

  /** @param {string} url - Candidate RTSP URL string. */
  setRtspUrl(url) {
    this.rtspUrl = String(url || '');
    this.maskedRtspUrl = maskSecrets(this.rtspUrl);
  }

  /** @param {boolean} supported - True when native RTSP is supported. */
  setRtspSupported(supported) {
    this.rtspSupported = Boolean(supported);
  }

  /** @returns {boolean} */
  hasRtspPropertyChecked() {
    return Boolean(this.rtspEnabledChecked);
  }

  /** @param {boolean} checked - Verification state. */
  setRtspPropertyChecked(checked) {
    this.rtspEnabledChecked = Boolean(checked);
  }

  /** @returns {number} */
  getPropertySyncEpoch() {
    return this.propertySyncEpoch;
  }

  /** Resets one-time hardware sync flags when a HomeBase station reconnects. */
  resetStationSyncFlags() {
    this.propertySyncEpoch += 1;
    this.telemetry.resetSyncChecks();
    this.rtspEnabledChecked = false;
  }

  /** @returns {string} */
  getStationSerial() {
    return this.directRtsp ? '' : this.stationSerial || '';
  }

  /** @returns {string} */
  getStationKey() {
    return this.stationSerial || this.stationFallback || 'default_station';
  }

  /**
   * @param {string} [stationSerial=''] - Candidate station serial.
   * @returns {boolean}
   */
  isOnStation(stationSerial = '') {
    return Boolean(!this.stationSerial || !stationSerial || this.stationSerial === stationSerial);
  }

  /** @returns {boolean} */
  requiresStartupSnapshot() {
    return Boolean(this.needsStartupSnapshot);
  }

  /** Marks this camera as actively running a startup snapshot probe. */
  startStartupProbe() {
    this.needsStartupSnapshot = false;
    this.isStartupProbe = true;
  }

  /** Cancels any pending or active startup snapshot probe. */
  cancelStartupProbe() {
    this.isStartupProbe = false;
    this.needsStartupSnapshot = false;
  }

  /**
   * Pure predicate returning true when an active startup snapshot probe has captured minCaptureMs of video.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minCaptureMs - Required video capture duration in milliseconds.
   * @returns {boolean}
   */
  isStartupProbeCaptureComplete(now, minCaptureMs) {
    const firstFrameAt = this.session.getFirstFrameAt();
    return Boolean(this.isStartupProbe && firstFrameAt > 0 && now - firstFrameAt >= minCaptureMs);
  }

  /**
   * Completes an active startup snapshot probe and returns true when no motion or viewer holds the stream open.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  finishStartupProbe(now = Date.now()) {
    if (!this.isStartupProbe) {
      return false;
    }
    this.isStartupProbe = false;
    return !this.session.isInMotion(now) && !this.viewerSet.hasWaking();
  }

  /** @returns {boolean} */
  promoteStartupProbeToViewerWake() {
    if (this.viewerSet.hasWaking()) {
      this.isStartupProbe = false;
      return true;
    }
    return false;
  }

  /**
   * @param {import('../camera').Camera[]} allCams - All configured cameras.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  canStartStartupProbe(allCams, now) {
    if (!this.needsStartupSnapshot || this.telemetry.isLowBattery() || this.telemetry.isDeviceOffline()) {
      return false;
    }
    const stationKey = this.getStationKey();
    return !allCams.some(
      (other) => other.getStationKey() === stationKey && (other.isSessionActive() || other.wantsWake(now))
    );
  }

  /** @returns {boolean} */
  isEventActive() {
    return Boolean(this.eventActive);
  }

  /** @param {boolean} active - Event active flag. */
  setEventActive(active) {
    this.eventActive = Boolean(active);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getEffectivePriority(now = Date.now()) {
    return this.session.isInMotion(now) ? this.priority + (this.eventPriority || 0) : this.priority;
  }

  /** @returns {boolean} */
  isRtspCapable() {
    const mode = this.session.getMode();
    return Boolean(this.capabilities.supportsRtspPull && (this.rtspUrl || this.rtspSupported))
      ? mode !== STREAM_MODES.P2P && mode !== STREAM_MODES.DOWNLOAD
      : false;
  }

  /** @returns {boolean} */
  canStartRtspStream() {
    return Boolean(this.session.isActiveRtsp() && (this.rtspUrl || this.rtspSupported));
  }

  /**
   * @param {number} [sessionId=this.session.getId()] - Expected session identifier.
   * @returns {boolean}
   */
  canSpawnRtspDecoder(sessionId = this.session.getId()) {
    return Boolean(
      this.session.isCurrent(sessionId, STREAM_MODES.RTSP) && this.rtspUrl && !this.session.hasDecoderProcess()
    );
  }

  /** @returns {boolean} */
  shouldFileInitialRtspEvent() {
    return Boolean(this.eventActive && !this.session.isRtspRewaking() && this.session.getRestartCount() === 0);
  }

  /** @returns {number} */
  getBaseHoldMs() {
    if (!this.directRtsp && !this.timers.hasExplicitHoldSecs) {
      const mirroredSecs = this.telemetry.resolveMirroredHoldSecs();
      if (mirroredSecs !== null) {
        return mirroredSecs * MS_PER_SECOND;
      }
    }
    return this.timers.holdMs;
  }

  /** @returns {boolean} */
  shouldLetEufyDecideEnd() {
    if (this.directRtsp) {
      return false;
    }
    if (!this.timers.hasExplicitEndEarly) {
      const mirrored = this.telemetry.resolveMirroredEndEarly();
      if (mirrored !== null) {
        return mirrored;
      }
    }
    return Boolean(this.timers.letEufyDecideEnd);
  }

  /** @returns {number} */
  getConfiguredEventSecs() {
    if (!this.directRtsp && !this.timers.hasExplicitEventSecs && !this.timers.hasExplicitHoldSecs) {
      const mirroredSecs = this.telemetry.resolveMirroredHoldSecs();
      if (mirroredSecs !== null) {
        return mirroredSecs;
      }
    }
    return this.timers.eventSecs;
  }

  /** @returns {number} */
  getEventHoldMs() {
    const baseHoldMs = this.getBaseHoldMs();
    return this.telemetry.isLowBattery() ? Math.min(baseHoldMs, this.timers.lowBatHoldMs) : baseHoldMs;
  }

  /** @returns {number} */
  getSustainedLiveVideoCutoffMs() {
    const clipSecs = this.telemetry.getHardwareRecordingConfig().recordingClipLength;
    const baseMs = typeof clipSecs === 'number' && clipSecs > 0 ? clipSecs * MS_PER_SECOND : this.getBaseHoldMs();
    return clampNum(
      Math.round(baseMs * SUSTAINED_LIVE_VIDEO_CUTOFF_RATIO),
      MIN_SUSTAINED_LIVE_VIDEO_CUTOFF_MS,
      MAX_SUSTAINED_LIVE_VIDEO_CUTOFF_MS,
      DEFAULT_CANCEL_BACKFILL_VIDEO_MS
    );
  }

  /** @returns {Readonly<Record<string, unknown>>} */
  toConfigSummary() {
    return this._configSummaryMemo.resolve({
      displayTitle: this.getDisplayTitle(),
      stationSerial: this.stationSerial,
      rtspCapable: this.isRtspCapable(),
      maskedRtspUrl: this.maskedRtspUrl,
      baseHoldMs: this.getBaseHoldMs(),
      configuredEventSecs: this.getConfiguredEventSecs(),
      endEarly: this.shouldLetEufyDecideEnd(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {import('../camera').Camera|{
   *   sessionState: string,
   *   eventState: string,
   *   streamingLive: boolean,
   *   waitingForSlotOrBackfill: boolean,
   *   activeTriggers: boolean,
   * }} camOrFlags - Owning Camera instance or pre-evaluated pure camera state flags.
   * @returns {import('./camera-summaries').CameraStatusSummary}
   */
  toStatusSummary(now, camOrFlags) {
    const ctx = this._statusSummaryCtx;
    ctx.displayTitle = this.getDisplayTitle();
    ctx.stationSerial = this.stationSerial;
    ctx.rtspCapable = this.isRtspCapable();
    ctx.maskedRtspUrl = this.maskedRtspUrl;
    if ('sessionState' in camOrFlags) {
      ctx.sessionState = camOrFlags.sessionState;
      ctx.eventState = camOrFlags.eventState;
      ctx.streamingLive = camOrFlags.streamingLive;
      ctx.waitingForSlotOrBackfill = camOrFlags.waitingForSlotOrBackfill;
      ctx.activeTriggers = camOrFlags.activeTriggers;
    } else {
      const freshMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS;
      ctx.sessionState = camOrFlags.getSessionState(now);
      ctx.eventState = camOrFlags.getFrigateEventState(now);
      ctx.streamingLive = camOrFlags.isStreamingLive(now, freshMs);
      ctx.waitingForSlotOrBackfill = camOrFlags.isWaitingForSlotOrBackfill(now, freshMs);
      ctx.activeTriggers = camOrFlags.hasActiveHardwareTriggers(now);
    }
    return buildCameraStatusSummary(ctx, now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ frameMarker?: string|null, statusTitle?: string|null }|undefined} opts - Optional HUD overrides.
   * @param {import('../camera').Camera|{
   *   streamingLive: boolean,
   *   waiting: boolean,
   *   activeTriggers: boolean
   * }} camOrFlags - Owning Camera instance or pre-evaluated camera flags.
   * @returns {import('./debug-hud').DebugHudModel}
   */
  buildDebugHud(now, opts, camOrFlags) {
    const ctx = this._debugHudCtx;
    ctx.rtspEnabledFlag = Boolean(this.capabilities.supportsRtspPull && (this.rtspUrl || this.rtspSupported));
    if ('waiting' in camOrFlags) {
      ctx.streamingLive = camOrFlags.streamingLive;
      ctx.waitingForSlotOrBackfill = camOrFlags.waiting;
      ctx.activeTriggers = camOrFlags.activeTriggers;
    } else {
      const freshMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS;
      ctx.streamingLive = camOrFlags.isStreamingLive(now, freshMs);
      ctx.waitingForSlotOrBackfill = camOrFlags.isWaitingForSlotOrBackfill(now, freshMs);
      ctx.activeTriggers = camOrFlags.hasActiveHardwareTriggers(now);
    }
    return buildCameraDebugHud(ctx, now, opts);
  }

  /**
   * @param {(titleText: string) => import('./debug-hud').DebugHudModel} buildHud - HUD builder callback.
   * @returns {ReturnType<typeof prepareCardRenderContext>}
   */
  prepareCardRenderContext(buildHud) {
    return prepareCardRenderContext({
      card: this.card,
      telemetry: this.telemetry,
      frames: this.frames,
      buildHud,
    });
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @param {boolean} allowCardRebuild - Whether to force a sleeping card rebuild.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{
   *   shouldRebuildCard: boolean,
   *   hadInitialTelemetry: boolean,
   *   isOffline: boolean,
   *   offlineChanged: boolean,
   *   stateChanged: boolean,
   *   logLevel: 'warn'|'info'|'debug'|'',
   *   logMsg: string,
   * }>}
   */
  applyTelemetryProperties(props, allowCardRebuild, now) {
    const summary = this.telemetry.applyProperties(props, now);
    const {hadInitialTelemetry, nowOffline, offlineChanged, stateChanged, wifiTierChanged} = summary;
    if (nowOffline) {
      this.hardwareTriggers.clearAll();
      this.wake.clearDeferred();
    }
    const {logLevel, logMsg} = this.telemetry.resolveLogOutput(summary);
    const shouldRebuildCard = Boolean(allowCardRebuild || !hadInitialTelemetry || stateChanged || wifiTierChanged);
    return Object.freeze({
      shouldRebuildCard,
      hadInitialTelemetry,
      isOffline: nowOffline,
      offlineChanged,
      stateChanged,
      logLevel,
      logMsg,
    });
  }

  /**
   * @param {number} consumerCount - Total active go2rtc consumer count.
   * @param {number} postConsumerHoldMs - Seed hold duration when seeding an offline snapshot.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  notifyEncoderConsumersObserved(consumerCount, postConsumerHoldMs, now) {
    if (consumerCount <= 0) {
      this.frames.clearConsumerConnected();
      return false;
    }
    if (this.offline.isSeeding()) {
      const holdMs = this.offline.beginConsumerHold(postConsumerHoldMs);
      if (!holdMs) {
        return false;
      }
      this.frames.triggerKeyframeBurst(now, holdMs + SHORT_KEYFRAME_BURST_MS);
      return true;
    }
    return this.frames.markConsumerConnected(now, this.session.isBackfillPlayback());
  }

  /**
   * @param {unknown} stationSn - Unwrapped stationSerialNumber property.
   * @param {unknown} rtspUrlProp - Unwrapped rtspStreamUrl property.
   * @param {unknown} [rtspStreamProp] - Unwrapped rtspStream boolean property.
   * @returns {boolean} True if a new rtspUrl was discovered.
   */
  updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp = undefined) {
    if (stationSn && typeof stationSn === 'string') {
      this.stationSerial = stationSn;
    }
    if (this.doorbell) {
      this.rtspSupported = false;
      return false;
    }
    if (typeof rtspStreamProp === 'boolean') {
      this.rtspSupported = true;
    }
    if (
      this.capabilities.supportsRtspPull &&
      this.capabilities.usesEufyWs &&
      rtspUrlProp &&
      typeof rtspUrlProp === 'string' &&
      this.rtspUrl !== rtspUrlProp
    ) {
      this.setRtspUrl(rtspUrlProp);
      this.rtspSupported = true;
      return true;
    }
    return false;
  }

  /**
   * Pure query returning true when the camera needs `rtspStream=true` enabled on HomeBase.
   *
   * @param {unknown} rtspStreamProp - Unwrapped rtspStream property value.
   * @returns {boolean}
   */
  shouldEnableRtspProperty(rtspStreamProp) {
    const supported = Boolean(this.rtspUrl || this.rtspSupported || typeof rtspStreamProp === 'boolean');
    return Boolean(
      this.capabilities.supportsRtspPull && supported && !this.rtspEnabledChecked && rtspStreamProp === false
    );
  }

  /**
   * Pure query returning true when the camera needs `rtspStream=false` disabled on HomeBase.
   *
   * @param {unknown} rtspStreamProp - Unwrapped rtspStream property value.
   * @returns {boolean}
   */
  shouldDisableRtspProperty(rtspStreamProp) {
    return Boolean(
      this.capabilities.usesEufyWs &&
      !this.capabilities.supportsRtspPull &&
      !this.rtspEnabledChecked &&
      rtspStreamProp === true
    );
  }

  /**
   * Pure query evaluating an incoming 'rtsp livestream started' event outside an active RTSP session.
   *
   * @returns {Readonly<{ shouldStopRtsp: boolean, shouldDisableRtspProp: boolean, shouldRestartP2p: boolean }>}
   */
  evaluateUnexpectedRtspStart() {
    const sid = this.session.getId();
    const isP2p = this.session.isCurrent(sid, STREAM_MODES.P2P);
    if (
      this.unexpectedRtspActive ||
      this.session.isBackfillPlayback() ||
      this.session.isCurrent(sid, STREAM_MODES.RTSP) ||
      (isP2p && this.session.hasGotVideo()) ||
      (this.capabilities.supportsRtspPull && !isP2p)
    ) {
      return Object.freeze({shouldStopRtsp: false, shouldDisableRtspProp: false, shouldRestartP2p: false});
    }
    const shouldDisableRtspProp = Boolean(
      this.capabilities.usesEufyWs && (!this.capabilities.supportsRtspPull || !this.rtspUrl)
    );
    const shouldRestartP2p = Boolean(isP2p && !this.session.hasGotVideo());
    return Object.freeze({shouldStopRtsp: true, shouldDisableRtspProp, shouldRestartP2p});
  }

  /** Marks an unexpected hardware RTSP start as handled for the active/idle window. */
  markUnexpectedRtspStarted() {
    this.unexpectedRtspActive = true;
    if (!this.rtspUrl) {
      this.rtspSupported = false;
    }
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [maxAgeMs] - Optional maximum trigger age in milliseconds.
   * @returns {boolean}
   */
  hasActiveHardwareTriggers(now = Date.now(), maxAgeMs = undefined) {
    return !this.hardwareTriggers.isEmpty() && this.session.hasActiveMotionUnclear()
      ? this.hardwareTriggers.hasUnexpired(now, maxAgeMs)
      : false;
  }

  /**
   * Pure predicate returning true when an idle stuck spotlight has exceeded idleGraceMs.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Idle grace duration in milliseconds.
   * @returns {boolean}
   */
  canTurnOffStuckIdleLight(now = Date.now(), idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    if (!this.radioGuard.hasStuckSpotlightTracking() || !this.telemetry.isLightOn()) {
      return false;
    }
    const lastActiveAt = Math.max(
      this.sessionLifecycle.getSleptAt() || 0,
      this.session.getLastStoppedAt() || 0,
      this.session.getMotionClearedAt() || 0,
      this.session.getLastMotionAt() || 0,
      this.telemetry.getLightOnAt()
    );
    const isIdle =
      !this.session.isActive() &&
      !this.hasActiveHardwareTriggers(now) &&
      !this.backfill.hasPending() &&
      !this.session.isBackfillPlayback();
    return this.radioGuard.canTurnOffStuckLight(now, {lightOn: true, isIdle, lastActiveAt}, idleGraceMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  recordIdleRssiChange(now = Date.now()) {
    const stoppedRef = Math.max(this.sessionLifecycle.getSleptAt() || 0, this.session.getLastStoppedAt() || 0);
    const hasStuckIdleLight =
      this.radioGuard.hasStuckSpotlightTracking() && this.telemetry.isLightOn()
        ? this.radioGuard.hasStuckLightPastGrace(
            now,
            {lightOn: true, lightOnAt: this.telemetry.getLightOnAt()},
            STUCK_LIGHT_GRACE_MS
          )
        : false;
    return this.radioGuard.recordIdleRssiChange(now, {
      rtspCapable: this.isRtspCapable(),
      isSessionActive: this.session.isActive(),
      hasActiveTriggers: this.hasActiveHardwareTriggers(now),
      isBackfillRecording: this.backfill.isActiveRecording(),
      stoppedRef,
      hasStuckIdleLight,
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [delayMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Guard window in milliseconds.
   * @returns {{ shouldStop: boolean, sleptAgo: string }}
   */
  shouldStopUnsolicitedVideo(now, delayMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    const stoppedRef = Math.max(this.sessionLifecycle.getSleptAt() || 0, this.session.getLastStoppedAt() || 0);
    return this.radioGuard.evaluateUnsolicitedVideo(now, stoppedRef, delayMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in ms.
   * @returns {boolean}
   */
  isWithinPostSleepGuard(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    if (this.session.isActive()) {
      return false;
    }
    const stoppedRef = Math.max(this.sessionLifecycle.getSleptAt() || 0, this.session.getLastStoppedAt() || 0);
    return this.radioGuard.isWithinPostSleepGuard(now, stoppedRef, guardMs);
  }

  /**
   * @param {boolean} allowed - Pre-evaluated canAdoptExternalWake flag.
   * @param {'p2p'|'rtsp'} mode - Target stream mode.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  adoptExternalWake(allowed, mode, now) {
    if (!allowed || (mode === STREAM_MODES.RTSP && (this.alwaysBackfill || !this.isRtspCapable()))) {
      return false;
    }
    this.cancelStartupProbe();
    this.session.prepareExternalWake(now, {
      reason: mode === STREAM_MODES.RTSP ? EXTERNAL_RTSP_WAKE_REASON : EXTERNAL_P2P_WAKE_REASON,
      initiator: EXTERNAL_WAKE_INITIATOR,
      eventHoldMs: this.getEventHoldMs(),
      baseHoldMs: this.getBaseHoldMs(),
    });
    this.eventActive = true;
    this.beginSession(mode, now, true);
    return true;
  }

  /**
   * @param {'rtsp'|'p2p'|'download'} mode - Active stream mode.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {boolean} [p2pReady=true] - Whether ready to receive frames immediately.
   */
  beginSession(mode, now = Date.now(), p2pReady = true) {
    this.sessionLifecycle.refresh(now);
    this.eventFiling.refresh(now);
    this.radioGuard.onSessionBegin();
    this.unexpectedRtspActive = false;
    const nextState = this.session.begin(mode, now, p2pReady);
    this.sessionLifecycle.transitionTo(nextState, now, resolveSessionStartReason(mode));
    if (mode !== STREAM_MODES.DOWNLOAD) {
      this.backfill.clearActiveForLiveSession();
      this.wake.clearDeferred();
    }
    this.frigateActivity.resetForSession();
    this.session.resetDecoderPipeState();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    this.frames.configureSessionBurst(mode === STREAM_MODES.DOWNLOAD, now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ hadVideo: boolean|undefined, preemptedByViewer: boolean, closedMode: string }} opts - End options.
   * @param {() => void} onPromoteDeferred - Callback to promote any deferred post-backfill wake.
   */
  endSession(now, opts, onPromoteDeferred) {
    const {hadVideo, preemptedByViewer, closedMode} = opts;
    this.unexpectedRtspActive = false;
    this.radioGuard.resetIdleRssiWindow();
    this.backfill.resetTransferState();
    this.frames.clearDownloadFramePool();
    this.session.resetDecoderPipeState();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    this.session.end(now, hadVideo);
    if (!hadVideo) {
      this.eventFiling.abort('session ended without video');
    }
    this.eventFiling.refresh(now);
    this.eventActive = false;
    this.frigateActivity.resetForSession();
    this.eventPriority = 0;
    this.isStartupProbe = false;
    if (closedMode === STREAM_MODES.DOWNLOAD) {
      this.sessionLifecycle.transitionTo(SESSION_STATES.IDLE, now, 'backfill session ended');
      this.backfill.finalizeDownloadEnd(now, hadVideo, preemptedByViewer);
    } else {
      this.backfill.clearActiveClipAfterLiveEnd();
      this.hardwareTriggers.clearAll();
      if (hadVideo && !preemptedByViewer && !this.directRtsp) {
        this.sessionLifecycle.markSlept(now);
        this.sessionLifecycle.transitionTo(SESSION_STATES.COOLDOWN, now, 'live session ended, entering cooldown');
      } else {
        const idleReason = resolveLiveEndIdleReason(hadVideo, preemptedByViewer);
        this.sessionLifecycle.transitionTo(SESSION_STATES.IDLE, now, idleReason);
      }
    }
    this.frames.configureSessionBurst(false, now);
    this.session.clearViewerHold();
    this.viewerSet.clearWaking();
    if (closedMode === STREAM_MODES.DOWNLOAD) {
      if (preemptedByViewer) {
        this.wake.clearDeferred();
      } else {
        onPromoteDeferred();
      }
    }
  }

  /** @returns {boolean} */
  hasDecodedFrame() {
    const firstFrameDecoded = this.session.getFirstFrameAt() > 0;
    return this.session.isBackfillPlayback()
      ? this.backfill.hasDecodedAnyFrame() || firstFrameDecoded
      : firstFrameDecoded;
  }

  /**
   * @param {number} effectiveNow - Clamped termination timestamp in milliseconds.
   * @param {{
   *   wasEventActive: boolean,
   *   isDownload: boolean,
   *   preemptedByViewer: boolean,
   *   initiator: string,
   *   prevMotionUntil: number,
   * }} snap - Pre-end session snapshot.
   */
  _requeuePreemptedEventIfNeeded(effectiveNow, snap) {
    const isPreemptInitiator = snap.preemptedByViewer || String(snap.initiator).startsWith(ARBITRATOR_INITIATOR_PREFIX);
    if (!snap.wasEventActive || snap.isDownload || !isPreemptInitiator || snap.prevMotionUntil <= effectiveNow) {
      return;
    }
    this.backfill.requeuePreemptedEvent({
      name: this.name,
      at: this.session.getStartedAt() || effectiveNow,
      lastActivityAt: this.session.getLastMotionAt() || effectiveNow,
      event: this.eventFiling.getLabel() || 'motion detected',
      personName: this.eventFiling.getPerson(),
      reason: this.session.getReason() || 'motion detected',
      priority: this.priority + (this.eventPriority || DEFAULT_EVENT_PRIORITY),
      attempts: 0,
      recordingActive: true,
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string} why - Sleep reason.
   * @param {{
   *   preemptedByViewer: boolean,
   *   initiator: string,
   *   endFn: (
   *     effectiveNow: number,
   *     endOpts: {hadVideo: boolean, preemptedByViewer: boolean, closedMode: string}
   *   ) => void,
   *   clearOfflineViewersFn: () => void,
   * }} ctx - Termination options and callbacks.
   * @returns {{
   *   inFlightStart: Promise<unknown>|null,
   *   closedMode: string,
   *   hadDownloadFinished: boolean,
   *   hadUnexpectedRtsp: boolean,
   *   wokeWithoutDeviceReply: boolean,
   *   shouldPersistSnapshot: boolean,
   *   sleepMsg: string,
   * }}
   */
  terminateSession(now, why, ctx) {
    const {preemptedByViewer, initiator, endFn, clearOfflineViewersFn} = ctx;
    const effectiveNow = Math.max(now, this.session.getLastStartAt() || 0, this.session.getStartedAt() || 0);
    const inFlightStart = this.session.getStartPromise();
    const hadVideo = this.session.isBackfillPlayback() ? this.hasDecodedFrame() : this.session.hasGotVideo();
    const shouldPersistSnapshot = Boolean(hadVideo || this.hasDecodedFrame() || this.frames.hasFreshSessionFrame());
    const hadDownloadFinished = this.backfill.isFinished();
    const hadUnexpectedRtsp = Boolean(this.unexpectedRtspActive);
    const hadHeardFromDevice = this.session.hasHeardFromDevice();
    const wasEventActive = this.eventActive;
    const prevMotionUntil = this.session.getMotionUntil();
    const closedMode = this.session.getMode() || STREAM_MODES.P2P;
    const isDownload = closedMode === STREAM_MODES.DOWNLOAD;
    const backfillSummary = isDownload
      ? this.backfill.formatSleepSummary(effectiveNow, this.session.getLastVideoAt(), LIVE_FPS)
      : '';
    const sleepMsg = this.session.formatSleepLog({initiator, why, effectiveNow, hadVideo, backfillSummary});

    this.wake.clearApiTimer();
    this.frames.preserveCurrentAsLastFrame();
    const endedWithVideo = isDownload ? hadVideo && isCompletedDownloadStop(hadDownloadFinished, initiator) : hadVideo;
    endFn(effectiveNow, {hadVideo: endedWithVideo, preemptedByViewer, closedMode});
    this.radioGuard.setStoppingP2p(closedMode === STREAM_MODES.P2P);
    this._requeuePreemptedEventIfNeeded(effectiveNow, {
      wasEventActive,
      isDownload,
      preemptedByViewer,
      initiator,
      prevMotionUntil,
    });
    const isWakeTimeout =
      initiator === ERROR_WATCHDOG_TIMEOUT_INITIATOR || initiator === ERROR_RTSP_WAKE_TIMEOUT_INITIATOR;
    const wokeWithoutDeviceReply = Boolean(!this.directRtsp && !hadVideo && !hadHeardFromDevice && isWakeTimeout);
    if (wokeWithoutDeviceReply && !wasEventActive) {
      this.telemetry.markWakeTimedOut();
    }
    if (this.telemetry.isDeviceOffline()) {
      this.session.setMotionUntil(0);
      this.hardwareTriggers.clearAll();
      this.wake.clearDeferred();
      clearOfflineViewersFn();
    }
    return {
      inFlightStart,
      closedMode,
      hadDownloadFinished,
      hadUnexpectedRtsp,
      wokeWithoutDeviceReply,
      shouldPersistSnapshot,
      sleepMsg,
    };
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minVideoMs - Minimum continuous video duration to cancel backfill.
   * @returns {boolean}
   */
  cancelBackfillIfLiveConfirmed(now, minVideoMs) {
    if (
      !this.backfill.getPendingJob() ||
      this.backfill.hasUrgentTest() ||
      this.session.getMode() === STREAM_MODES.DOWNLOAD
    ) {
      return false;
    }
    const videoStartRef = this.session.getVideoStartRef();
    const effectiveVideoEnd = this.session.isRtspRewaking() ? this.session.getLastVideoAt() : now;
    const hasSustainedLiveVideo = videoStartRef > 0 && effectiveVideoEnd - videoStartRef >= minVideoMs;
    if (this.session.isRuntimeExtended() || this.frigateActivity.hasSawObject() || hasSustainedLiveVideo) {
      this.backfill.clearPending();
      if (!this.session.isActive()) {
        this.hardwareTriggers.clearAll();
      }
      return true;
    }
    return false;
  }

  /**
   * Pure evaluation of whether an active live session should poll Frigate for hold extension or backfill confirmation.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   checkWindowMs?: number,
   *   safetyMarginMs?: number,
   *   pollCooldownMs?: number,
   * }} [opts={}] - Poll thresholds.
   * @returns {Readonly<{ shouldPoll: boolean, needsTimeoutExtendCheck: boolean }>}
   */
  evaluateFrigateHoldOrBackfillPoll(now, opts = {}) {
    const canEvaluate = Boolean(
      !this.directRtsp &&
      this.session.isActive() &&
      this.session.hasGotVideo() &&
      !this.frigateActivity.isExtendCheckInFlight() &&
      this.session.getMode() !== STREAM_MODES.DOWNLOAD &&
      !this.isStartupProbe
    );
    const hasPendingDispatch = this.eventFiling.hasPendingDispatch();
    const rawUntil = this.eventFiling.getUntil();
    const eventUntil = rawUntil > 0 && now >= rawUntil && !hasPendingDispatch ? 0 : rawUntil;
    return this.frigateActivity.evaluateHoldOrBackfillPoll(now, {
      canEvaluate,
      startedAt: this.session.getStartedAt(),
      maxMs: this.timers.maxMs,
      holdUntil: this.session.wantUntil(),
      eventActive: this.eventActive,
      hasPendingDispatch,
      eventUntil,
      needsBackfillObjectCheck: this.backfill.needsObjectCheck(this.frigateActivity.hasSawObject()),
      checkWindowMs: opts.checkWindowMs ?? DEFAULT_HOLD_EXTEND_WINDOW_MS,
      safetyMarginMs: opts.safetyMarginMs ?? DEFAULT_HOLD_SAFETY_MARGIN_MS,
      pollCooldownMs: opts.pollCooldownMs ?? DEFAULT_FRIGATE_POLL_COOLDOWN_MS,
    });
  }

  /**
   * Pure evaluation of whether an active motion-only session is due for an early-sleep Frigate idle check.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{pollIntervalMs?: number, settleMs?: number}} [pollOrOpts=DEFAULT_EARLY_SLEEP_POLL_MS]
   *   - Poll interval or options.
   * @param {number} [settleMs=DEFAULT_EARLY_SLEEP_SETTLE_MS] - Post-clear settle delay in ms.
   * @returns {{ due: boolean, clearedByEufy: boolean }}
   */
  checkEarlySleepDue(now, pollOrOpts = DEFAULT_EARLY_SLEEP_POLL_MS, settleMs = DEFAULT_EARLY_SLEEP_SETTLE_MS) {
    const resolvedPollMs =
      typeof pollOrOpts === 'number' ? pollOrOpts : (pollOrOpts?.pollIntervalMs ?? DEFAULT_EARLY_SLEEP_POLL_MS);
    const resolvedSettleMs =
      typeof pollOrOpts === 'number' ? settleMs : (pollOrOpts?.settleMs ?? DEFAULT_EARLY_SLEEP_SETTLE_MS);
    return this.frigateActivity.evaluateEarlySleepDue(now, {
      canCheck: !this.directRtsp && this.session.isMotionOnlyActive(now),
      earlySleepMs: this.timers.earlySleepMs,
      gotVideo: this.session.hasGotVideo(),
      firstVideoAt: this.session.getFirstVideoAt(),
      lastMotionAt: this.session.getLastMotionAt(),
      motionClearedAt: this.session.getMotionClearedAt(),
      pollIntervalMs: resolvedPollMs,
      settleMs: resolvedSettleMs,
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minCleanVideoMs - Minimum decoded video duration before honoring Eufy stop.
   * @returns {boolean}
   */
  didEufyEndEventCleanly(now, minCleanVideoMs) {
    return Boolean(
      this.session.isActive() &&
      this.eventActive &&
      this.shouldLetEufyDecideEnd() &&
      this.session.hasGotVideo() &&
      now >= this.session.getViewUntil() &&
      (this.session.hasMotionClearedSinceLast() || now - this.session.getFirstVideoAt() >= minCleanVideoMs)
    );
  }

  /**
   * Pure evaluation of a 'livestream stopped' event from eufy-security-ws.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minCleanVideoMs=DEFAULT_MIN_CLEAN_VIDEO_MS] - Minimum clean event video duration in ms.
   * @returns {Readonly<{ action: 'clean_end'|'interrupted'|'expired'|'inactive', warnMsg: string }>}
   */
  evaluateExternalLivestreamStop(now = Date.now(), minCleanVideoMs = DEFAULT_MIN_CLEAN_VIDEO_MS) {
    const isPiggybackedExternal = Boolean(
      this.session.isActive() &&
      this.alwaysBackfill &&
      this.session.getInitiator() === EXTERNAL_WAKE_INITIATOR &&
      !this.viewerSet.hasWaking()
    );
    return this.session.evaluateExternalStop(now, {
      stoppingP2p: this.radioGuard.isStoppingP2p(),
      isPiggybackedExternal,
      cleanEventEnd: this.didEufyEndEventCleanly(now, minCleanVideoMs),
      hasWakingViewer: this.viewerSet.hasWaking(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   requiredDelayMs: number,
   *   freshFrameMs: number,
   *   recentFallbackMs: number,
   * }} opts - Snapshot timing options.
   * @returns {boolean}
   */
  isReadyForEventSnapshot(now, opts) {
    const firstFrameAt = this.session.getFirstFrameAt();
    const hasSustainedLiveVideo =
      this.session.isActive() &&
      (this.frames.hasFreshFrame(now, opts.freshFrameMs) ||
        (this.eventFiling.hasDispatched() && this.session.hasGotVideo() && this.frames.hasCachedSnapshot())) &&
      firstFrameAt > 0 &&
      now - firstFrameAt >= opts.requiredDelayMs;
    const hasRecentCompletedVideo =
      INSTANT_EVENT_SNAPSHOT &&
      !this.session.isActive() &&
      this.session.hasGotVideo() &&
      now - this.session.getLastVideoAt() < opts.recentFallbackMs;
    return Boolean(hasSustainedLiveVideo || hasRecentCompletedVideo);
  }

  /**
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ lastSeenHm?: string, maxBurstFrames?: number }} [opts] - Optional burst options.
   * @returns {boolean}
   */
  bufferLiveFrame(rawBuf, now, opts = undefined) {
    const canBuffer = Boolean(
      this.session.isActive() && !this.session.isBackfillPlayback() && this.session.getFirstFrameAt() > 0
    );
    if (!canBuffer) {
      return false;
    }
    const maxBurstFrames = opts?.maxBurstFrames ?? MAX_LIVE_BURST_FRAMES;
    const res = this.frames.bufferLiveFrame(rawBuf, now, maxBurstFrames);
    if (!res.buffered) {
      return false;
    }
    if (res.dropped) {
      this.session.recordDroppedFrame();
    }
    this.session.setLastVideoAt(now);
    const lastSeenHm = opts && opts.lastSeenHm !== undefined ? opts.lastSeenHm : formatLocalHm(new Date(now));
    if (lastSeenHm) {
      this.telemetry.updateLastSeen(lastSeenHm);
    }
    return true;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} frameIntervalMs - Minimum interval between live frames in ms.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextLiveFrame(now, frameIntervalMs, lastSeenHm = '') {
    const nextBuf = this.frames.consumeNextLiveFrame(now, frameIntervalMs, this.session.isActiveLive());
    if (!nextBuf) {
      return null;
    }
    this.session.setLastVideoAt(now);
    const resolvedHm = lastSeenHm === true ? formatLocalHm(new Date(now)) : lastSeenHm;
    if (resolvedHm) {
      this.telemetry.updateLastSeen(resolvedHm);
    }
    return nextBuf;
  }

  /**
   * @param {Uint8Array} liveFrame - Frame buffer assigned to current frame.
   * @param {Uint8Array} snapshotCopy - Independent Buffer copy assigned to lastFrame.
   * @param {{ now: number, lastSeenHm: string, cancelBackfillMs: number }} opts - Normalized frame commit options.
   */
  recordDecodedFrame(liveFrame, snapshotCopy, opts) {
    const {now, lastSeenHm, cancelBackfillMs} = opts;
    const isBackfill = this.session.isBackfillPlayback();
    if (this.session.markFirstDecodedFrame(now, isBackfill) && isBackfill) {
      this.backfill.markPlaybackStarted(now);
    }
    if (this.session.isActive()) {
      if (isBackfill) {
        this.backfill.recordFirstActiveFrame();
        const finished = this.backfill.isFinished();
        this.sessionLifecycle.transitionTo(
          finished ? SESSION_STATES.DRAINING_BACKFILL_TAIL : SESSION_STATES.PLAYING_BACKFILL,
          now,
          finished ? 'download transfer finished' : 'first backfill frame decoded'
        );
      } else {
        this.sessionLifecycle.transitionTo(SESSION_STATES.STREAMING_LIVE, now, 'first live frame decoded');
      }
    }
    this.frames.commitDecodedFrame(liveFrame, snapshotCopy, now);
    this.session.setLastVideoAt(now);
    this.needsStartupSnapshot = false;
    this.telemetry.markDeviceOnline();
    this.cancelBackfillIfLiveConfirmed(now, cancelBackfillMs);
    if (lastSeenHm) {
      this.telemetry.updateLastSeen(lastSeenHm);
    }
  }

  /**
   * @param {Uint8Array} frameCopy - Independent Buffer copy of the decoded frame.
   * @param {number} maxBufferFrames - Maximum frames to hold in downloadFrames.
   * @param {() => void} onPauseDecoder - Callback to pause decoder stdout on high-watermark.
   * @returns {boolean}
   */
  bufferDownloadFrame(frameCopy, maxBufferFrames, onPauseDecoder) {
    const res = this.backfill.bufferFrame(this.frames.hasCurrentFrame(), frameCopy, maxBufferFrames);
    if (!res.buffered) {
      return false;
    }
    if (res.dropped) {
      this.session.recordDroppedFrame();
    }
    if (!this.session.isDecoderStdoutPaused() && res.shouldPauseDecoder) {
      onPauseDecoder();
    }
    return true;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs=DEFAULT_LIVE_FRAME_PACE_MS] - Minimum interval between download frames in ms.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextDownloadFrame(now, frameIntervalMs = DEFAULT_LIVE_FRAME_PACE_MS, lastSeenHm = '') {
    const hasBuffered = Boolean(this.session.isBackfillPlayback() && this.backfill.hasBufferedFrames());
    if (!this.frames.canAdvanceDownloadFrame(now, frameIntervalMs, hasBuffered)) {
      return null;
    }
    const nextBuf = this.backfill.consumeBufferedFrame();
    if (!nextBuf) {
      return null;
    }
    this.frames.commitDownloadFrame(nextBuf, now);
    this.session.setLastVideoAt(now);
    const resolvedHm = lastSeenHm === true ? formatLocalHm(new Date(now)) : lastSeenHm;
    if (resolvedHm) {
      this.telemetry.updateLastSeen(resolvedHm);
    }
    if (this.session.isDecoderStdoutPaused() && this.backfill.isBelowLowWatermark()) {
      this.session.resumeDecoderStdout();
    }
    return nextBuf;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} freshFrameMaxAgeMs - Maximum age of a live frame in milliseconds.
   * @returns {boolean}
   */
  isWaitingForBackfill(now, freshFrameMaxAgeMs) {
    return this.session.isActive()
      ? Boolean(this.session.isBackfillPlayback() && !this.isStreamingLive(now, freshFrameMaxAgeMs))
      : this.backfill.hasPending();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} freshFrameMaxAgeMs - Maximum age of a live frame in milliseconds.
   * @returns {boolean}
   */
  isWaitingForSlotOrBackfill(now, freshFrameMaxAgeMs) {
    return (
      !this.directRtsp && Boolean(now < this.session.wantUntil() || this.isWaitingForBackfill(now, freshFrameMaxAgeMs))
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} freshFrameMaxAgeMs - Maximum age of a live frame in milliseconds.
   * @returns {{ frame: Uint8Array, isLive: boolean }}
   */
  selectEncoderFrame(now, freshFrameMaxAgeMs) {
    this.sessionLifecycle.refresh(now);
    const lastFrame = this.frames.getLastFrame();
    if (this.isStreamingLive(now, freshFrameMaxAgeMs)) {
      const rawLiveFrame = this.frames.hasFreshFrame(now, freshFrameMaxAgeMs)
        ? this.frames.getCurrentFrame()
        : lastFrame;
      return {frame: /** @type {Uint8Array} */ (rawLiveFrame), isLive: true};
    }
    if (this.card.isLiveCardSuppressed() && Buffer.isBuffer(lastFrame)) {
      return {frame: lastFrame, isLive: false};
    }
    if (this.frames.needsCardSnapshotRefresh()) {
      this.onRenderCards();
    }
    if (this.session.isActive() && !this.session.isBackfillPlayback() && !this.directRtsp) {
      return {frame: this.card.getWakingBuffer(), isLive: false};
    }
    if (this.isWaitingForSlotOrBackfill(now, freshFrameMaxAgeMs)) {
      return {frame: this.card.getBusyBuffer(), isLive: false};
    }
    return {frame: this.card.getAsleepBuffer(), isLive: false};
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, isRewakeResume: boolean, elapsedSec: string }}
   */
  markRtspFrameReceived(now) {
    this.telemetry.markDeviceOnline();
    if (this.directRtsp) {
      if (this.telemetry.updateServiceHealth({stationConnected: true})) {
        this.onRenderCards();
      }
      this.session.extendMotionUntil(now + this.getEventHoldMs());
      this.session.setLastMotionAt(now);
    }
    const wasRewaking = this.session.isRtspRewaking();
    const result = this.session.markRtspFrameReceived(now);
    if (this.session.isActiveRtsp()) {
      this.sessionLifecycle.transitionTo(
        SESSION_STATES.STREAMING_LIVE,
        now,
        wasRewaking ? 'rtsp re-wake frame received' : 'first rtsp frame received'
      );
    }
    return result;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, elapsedSec: string }}
   */
  markP2pVideoPacketReceived(now) {
    if (this.session.isBackfillPlayback()) {
      this.backfill.recordVideoPacket();
    } else {
      this.telemetry.markDeviceOnline();
    }
    return this.session.markP2pVideoPacketReceived(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   ms: number,
   *   initiator?: string,
   *   evPriority?: number,
   *   midStreamGraceMs?: number,
   *   minExtendMs?: number,
   *   debounceMs?: number,
   * }} spec - Motion trigger options.
   * @returns {{ shouldLog: boolean, isDebug: boolean, message: string }}
   */
  applyMotionTrigger(now, spec) {
    const out = this.session.applyMotionHold(now, {
      reason: spec.reason,
      ms: spec.ms,
      initiator: spec.initiator ?? 'eufy-event',
      evPriority: spec.evPriority ?? DEFAULT_EVENT_PRIORITY,
      prevPriority: this.eventPriority || 0,
      midStreamGraceMs: spec.midStreamGraceMs ?? DEFAULT_MID_STREAM_GRACE_MS,
      minExtendMs: spec.minExtendMs ?? this.getSustainedLiveVideoCutoffMs(),
      debounceMs: spec.debounceMs ?? DEFAULT_TRIGGER_LOG_DEBOUNCE_MS,
      companionBurstMs: COMPANION_EVENT_BURST_MS,
      lowBattery: this.telemetry.isLowBattery(),
      effectivePriorityFn: () => this.getEffectivePriority(now),
    });
    this.eventPriority = out.nextEventPriority;
    this.eventActive = true;
    if (out.sustainedLive) {
      this.backfill.clearPending();
    }
    return {shouldLog: out.shouldLog, isDebug: out.isDebug, message: out.message};
  }

  /**
   * @param {import('../camera').Camera} selfCam - Owning Camera instance for sibling comparison.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   ms: number,
   *   initiator?: string,
   *   allCams?: import('../camera').Camera[],
   *   midStreamGraceMs?: number,
   *   minExtendMs?: number,
   *   debounceMs?: number,
   * }} spec - Viewer trigger options.
   * @returns {{ shouldLog: boolean, isDebug: boolean, message: string }}
   */
  applyViewTrigger(selfCam, now, spec) {
    const prevViewUntil = this.session.getViewUntil();
    if (!this.isRtspCapable() && now >= prevViewUntil) {
      const stationKey = this.getStationKey();
      for (const other of spec.allCams || []) {
        if (other !== selfCam && other.belongsToStationP2pSlot(stationKey) && other.hasPendingViewerWake()) {
          other.clearViewerQueue('superseded by P2P viewer on ' + this.name);
        }
      }
    }
    const out = this.session.applyViewHold(now, {
      reason: spec.reason,
      ms: spec.ms,
      initiator: spec.initiator || 'frigate-viewer',
      midStreamGraceMs: spec.midStreamGraceMs ?? DEFAULT_MID_STREAM_GRACE_MS,
      minExtendMs: spec.minExtendMs ?? DEFAULT_MIN_EXTEND_MS,
      debounceMs: spec.debounceMs ?? DEFAULT_TRIGGER_LOG_DEBOUNCE_MS,
      lastApiLogAt: this.lastApiTriggerLogAt || 0,
    });
    this.lastApiTriggerLogAt = out.nextApiLogAt;
    if (out.isMidStreamView) {
      this.backfill.clearPending();
    }
    return {shouldLog: out.shouldLog, isDebug: out.isDebug, message: out.message};
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldRewakeRtspOnDrop(now) {
    const maxReached = this.session.hasReachedMaxDuration(now);
    const hwActive = this.hasActiveHardwareTriggers(now) && !maxReached;
    const recentObj = this.frigateActivity.hasRecentObjectActivity(now, DEFAULT_RECENT_FRIGATE_OBJECT_MS);
    const frigateActive = recentObj && !maxReached;
    const viewerActive = this.viewerSet.hasWaking() && !this.session.hasReachedViewMaxDuration(now);
    const motionFinished =
      this.session.didMotionStreamFinishCleanly(now, {
        holdMs: this.getEventHoldMs(),
        settleMs: DEFAULT_MOTION_CLEAR_SETTLE_MS,
        minVideoMs: DEFAULT_MIN_EVENT_VIDEO_MS,
      }) && !recentObj;
    const activeMotionNeedsRewake = !this.shouldLetEufyDecideEnd() && this.session.isInMotion(now) && !motionFinished;
    return Boolean(
      (now < this.session.wantUntil() || hwActive || frigateActive) &&
      (activeMotionNeedsRewake || hwActive || frigateActive || viewerActive)
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|undefined} minHoldMs - Minimum hold window required for RTSP re-wake.
   * @returns {number}
   */
  beginRtspRewake(now, minHoldMs) {
    this.sessionLifecycle.transitionTo(SESSION_STATES.WAKING_RTSP, now, 'rtsp stream dropped, re-waking');
    const canExtendHold = this.hasActiveHardwareTriggers(now) && !this.session.hasReachedMaxDuration(now);
    const {remainingSecs, extended} = this.session.prepareRtspRewake(now, {
      minHoldMs,
      canExtendHold,
      baseHoldMs: this.getEventHoldMs(),
    });
    if (extended) {
      this.cancelBackfillIfLiveConfirmed(now, this.getSustainedLiveVideoCutoffMs());
    }
    return remainingSecs;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|Record<string, unknown>} [opts={}] - P2P health options or legacy quietSince timestamp.
   * @returns {{ action: 'none'|'retry'|'timeout'|'expired', logMsg: string }}
   */
  evaluateP2pHealth(now, opts = {}) {
    const norm = typeof opts === 'number' ? {quietSince: opts} : opts || {};
    const isPiggybackedExternal = Boolean(
      this.session.isActive() &&
      this.alwaysBackfill &&
      this.session.getInitiator() === EXTERNAL_WAKE_INITIATOR &&
      !this.viewerSet.hasWaking()
    );
    return this.session.evaluateP2pHealth(now, {
      ...norm,
      isPiggybackedExternal,
      hasWakingViewer: this.viewerSet.hasWaking(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ settleMs?: number, minVideoMs?: number, eventName?: string }} opts - Normalized clear options.
   * @returns {number|null}
   */
  recordMotionCleared(now, opts) {
    const settleMs = opts.settleMs ?? DEFAULT_MOTION_CLEAR_SETTLE_MS;
    const minVideoMs = opts.minVideoMs ?? DEFAULT_MIN_EVENT_VIDEO_MS;
    const eventName = opts.eventName || '';
    this.hardwareTriggers.expireStale(now);
    if (eventName) {
      this.hardwareTriggers.clear(eventName, now);
    } else {
      this.hardwareTriggers.clearAll();
    }
    const allCleared = this.backfill.markTriggersCleared(now, eventName, {
      initiallyCleared: this.hardwareTriggers.isEmpty(),
      activeEvents: this.hardwareTriggers.activeEvents(),
    });
    return allCleared ? this.session.shortenHoldOnMotionClear(now, settleMs, minVideoMs) : null;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string} reason - Trigger reason supplied by the API wake request.
   * @param {number|{evPriority?: number, defaultEvent?: string}} [evPriorityOrOpts=DEFAULT_EVENT_PRIORITY]
   *   - Priority boost score or options object.
   * @returns {boolean}
   */
  queueOrUpgradeApiWakeBackfill(now, reason, evPriorityOrOpts = DEFAULT_EVENT_PRIORITY) {
    this.hardwareTriggers.expireStale(now);
    const opts = typeof evPriorityOrOpts === 'object' && evPriorityOrOpts !== null ? evPriorityOrOpts : null;
    const evPriority = opts ? Number(opts.evPriority ?? DEFAULT_EVENT_PRIORITY) : Number(evPriorityOrOpts);
    return this.backfill.queueOrUpgradeApiWake(now, reason, {
      evPriority,
      defaultEvent: opts ? opts.defaultEvent : undefined,
      activeEvents: this.hardwareTriggers.activeEvents(),
      isLiveWithVideo: Boolean(this.session.isActiveLive() && this.session.hasGotVideo()),
      runtimeExtended: this.session.isRuntimeExtended(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   eventName: string,
   *   personName: string,
   *   reason: string,
   *   evPriority: number,
   *   recordingActive: boolean,
   * }} spec - Normalized event backfill spec.
   */
  queueEventBackfill(now, spec) {
    this.hardwareTriggers.expireStale(now);
    if (spec.recordingActive && spec.eventName) {
      this.session.setMotionClearedAt(0);
      this.hardwareTriggers.start(spec.eventName, now);
    }
    const absorb = spec.recordingActive && this.wake.hasDeferred() && this.backfillDownloads;
    const mergedEvPriority = absorb ? this.wake.absorbPriority(spec.evPriority) : spec.evPriority;
    this.backfill.queueEvent(now, {
      eventName: spec.eventName,
      personName: spec.personName,
      reason: spec.reason,
      evPriority: mergedEvPriority,
      recordingActive: spec.recordingActive,
      activeEvents: this.hardwareTriggers.activeEvents(),
      isLiveWithVideo: Boolean(this.session.isActiveLive() && this.session.hasGotVideo()),
      runtimeExtended: this.session.isRuntimeExtended(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|undefined} minEventAgeMs - Minimum event age before READY_TO_QUERY.
   * @param {() => void} onPromoteDeferred - Callback to promote any deferred live wake.
   * @returns {string}
   */
  expirePendingBackfillIfNeeded(now, minEventAgeMs, onPromoteDeferred) {
    this.hardwareTriggers.expireStale(now);
    const out = this.backfill.expireIfNeeded(now, this.session.isActive(), minEventAgeMs);
    if (out.shouldClearTriggers) {
      this.hardwareTriggers.clearAll();
    }
    if (out.droppedPending) {
      onPromoteDeferred();
    }
    return out.expiredReason;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|undefined} maxAttempts - Maximum allowed query attempts.
   * @param {() => void} onPromoteDeferred - Callback to promote any deferred live wake.
   * @returns {Readonly<{ allowed: boolean, attempts: number, maxAttempts: number, reason: string }>}
   */
  beginBackfillDatabaseQuery(now, maxAttempts, onPromoteDeferred) {
    const out = this.backfill.beginDatabaseQuery(now, this.session.isActive(), maxAttempts);
    if (out.shouldClearTriggers) {
      this.hardwareTriggers.clearAll();
    }
    if (out.droppedPending) {
      onPromoteDeferred();
    }
    return Object.freeze({
      allowed: out.allowed,
      attempts: out.attempts,
      maxAttempts: out.maxAttempts,
      reason: out.reason,
    });
  }

  /**
   * @param {import('./backfill-state').MatchedBackfillClip} clip - Matched HomeBase clip descriptor.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  beginBackfillDownload(clip, now) {
    this.backfill.prepareDownload(clip, now);
    this.eventActive = false;
    this.session.setWakeMeta('backfill: ' + clip.reason, 'bridge-backfill');
    this.eventFiling.resetWindow();
    this.beginSession(STREAM_MODES.DOWNLOAD, now, true);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{ clip: import('./backfill-state').MatchedBackfillClip, sessionId: number, wakeLog: string }>}
   */
  startNextBackfillDownload(now = Date.now()) {
    const clip = this.backfill.getNextClip();
    if (!clip) {
      throw new Error('no backfill clip queued for download');
    }
    this.beginBackfillDownload(clip, now);
    const sessionId = this.session.getId();
    const wakeLog =
      'WAKE [BACKFILL DOWNLOAD] (initiator=bridge-backfill, reason="' +
      clip.reason +
      '", path="' +
      clip.storagePath +
      '", session=' +
      sessionId +
      ')';
    return Object.freeze({clip, sessionId, wakeLog});
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  beginRtspWakeSession(now = Date.now()) {
    this.eventActive = this.session.isInMotion(now);
    if (!this.eventActive) {
      this.backfill.clearPending();
      if (!this.session.isActive()) {
        this.hardwareTriggers.clearAll();
      }
    }
    this.beginSession(STREAM_MODES.RTSP, now, true);
    return (
      'WAKE [RTSP] (initiator=' +
      (this.session.getInitiator() || 'bridge') +
      ', reason="' +
      this.session.getReason() +
      '", priority=' +
      this.getEffectivePriority(now) +
      ', session=' +
      this.session.getId() +
      ')'
    );
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {string} [stationKey=this.getStationKey()] - Station serial identifier.
   * @returns {Readonly<{ shouldFileEvent: boolean, eventReason: string, personName: string, wakeLog: string }>}
   */
  beginP2pWakeSession(now = Date.now(), stationKey = this.getStationKey()) {
    this.eventActive = this.session.isInMotion(now);
    this.beginSession(STREAM_MODES.P2P, now, false);
    const ecoTag = this.telemetry.isLowBattery() ? ' [low-battery economy mode]' : '';
    const wakeLog =
      'WAKE (initiator=' +
      (this.session.getInitiator() || 'bridge') +
      ', reason="' +
      this.session.getReason() +
      '", station=' +
      stationKey +
      ', priority=' +
      this.getEffectivePriority(now) +
      ', session=' +
      this.session.getId() +
      ')' +
      ecoTag;
    return Object.freeze({
      shouldFileEvent: Boolean(this.eventActive),
      eventReason: this.session.getReason(),
      personName: this.backfill.getPendingPerson(),
      wakeLog,
    });
  }

  /**
   * @param {import('./stream-session').StreamSession} activeSession - Active camera's StreamSession.
   * @param {boolean} [preemptEnabled=PREEMPT_EVENT_STREAMS] - Whether event stream preemption is enabled.
   */
  expireBlockedMotionHold(activeSession, preemptEnabled = PREEMPT_EVENT_STREAMS) {
    if (!preemptEnabled && this.session.getLastMotionAt() > activeSession.getLastMotionAt()) {
      this.session.setMotionUntil(0);
      this.eventPriority = 0;
    }
  }

  /**
   * @param {import('./stream-session').StreamSession} curSession - Active camera's StreamSession.
   * @param {{ now: number, curInMotion: boolean, curScore: number }} curMeta - Active camera motion and score.
   * @param {{ stallPreemptMs: number, preemptEnabled: boolean }} opts - Preemption options.
   * @returns {boolean}
   */
  canPreempt(curSession, curMeta, opts) {
    const {now, curInMotion, curScore} = curMeta;
    const pickScore = this.getEffectivePriority(now);
    const curFinishedOrStalled =
      curSession.hasMotionClearedSinceLast() ||
      (!curSession.hasGotVideo() && now - curSession.getStartedAt() >= opts.stallPreemptMs);
    const samePriorityCanPreempt =
      pickScore === curScore &&
      this.session.getLastMotionAt() > curSession.getLastMotionAt() &&
      Boolean(opts.preemptEnabled || curFinishedOrStalled);
    return !this.session.isInMotion(now)
      ? !curInMotion && this.session.getViewSince() > curSession.getViewSince()
      : !curInMotion || pickScore > curScore || samePriorityCanPreempt || Boolean(curFinishedOrStalled);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   idleCompleteMs?: number,
   *   postPlaybackHoldMs?: number,
   *   minPlaybackMs?: number,
   * }} opts - Completion thresholds.
   * @returns {boolean}
   */
  isDownloadComplete(now, opts) {
    const hasUnencodedFrame = Boolean(this.frames.isFrameNew() && this.frames.hasWritableEncoderStdin());
    const allPipesDrained = !hasUnencodedFrame && this.session.isDecoderPipeDrained();
    return this.backfill.isDownloadComplete(now, {
      hasDecodedFrame: this.hasDecodedFrame(),
      gotVideo: this.session.hasGotVideo(),
      allPipesDrained,
      hasDec: this.session.hasDecoderProcess(),
      startedAt: this.session.getStartedAt(),
      lastVideoAt: this.session.getLastVideoAt(),
      idleCompleteMs: opts.idleCompleteMs,
      postPlaybackHoldMs: opts.postPlaybackHoldMs,
      minPlaybackMs: opts.minPlaybackMs,
    });
  }

  /**
   * @param {string} stationKey - Target station serial key.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ delayMs: number, urgentTest?: boolean }} opts - Backfill idle delay and urgency options.
   * @returns {boolean}
   */
  isBlockingStationBackfill(stationKey, now, opts) {
    if (this.getStationKey() !== stationKey) {
      return false;
    }
    const wantsWake = Boolean(
      !this.session.isActive() && !this.telemetry.isDeviceOffline() && now < this.session.wantUntil()
    );
    const sleepingWithinDelay =
      !this.session.isActive() && !opts.urgentTest && now - (this.sessionLifecycle.getSleptAt() || 0) < opts.delayMs;
    return (
      this.session.isOccupyingP2pChannel(this.backfill.isFinished()) ||
      (!this.isRtspCapable() && (wantsWake || sleepingWithinDelay))
    );
  }

  /**
   * @param {import('../camera').Camera[]} [allCams=[]] - All configured cameras.
   * @returns {string}
   */
  resolveHomeBaseStationSerial(allCams = []) {
    if (this.stationSerial) {
      return this.stationSerial;
    }
    const hb3 = allCams.find((c) => c.getStationSerial().startsWith(HOMEBASE_3_SERIAL_PREFIX));
    if (hb3) {
      return hb3.getStationSerial();
    }
    const anyStation = allCams.find((c) => Boolean(c.getStationSerial()));
    return anyStation ? anyStation.getStationSerial() : '';
  }

  /**
   * @param {(req: ReturnType<WakeRequest['build']>, now: number) => void} applyWake - Wake application callback.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  promoteDeferredWakeIfReady(applyWake, now = Date.now()) {
    if (!this.wake.hasDeferred() || this.session.isActive() || this.backfill.hasPending()) {
      return false;
    }
    const deferred = this.wake.takeDeferred();
    if (!deferred) {
      return false;
    }
    if (deferred.createEvent) {
      this.session.setMotionClearedAt(0);
    }
    applyWake(deferred, now);
    return true;
  }

  /**
   * Constructs all composed domain sub-models and their CameraCoordinator for a Camera instance.
   *
   * @param {import('../../config/camera-config').ResolvedCameraConfig} resolvedCfg - Normalized frozen CameraConfig.
   * @param {{ frame: Uint8Array|null, lastSeen: string }} cachedSnapshot - Initial disk snapshot.
   * @param {{
   *   camScope: import('../../logger').LogScopeInput,
   *   explicitUseRtsp: boolean,
   *   doorbell: boolean,
   *   onRenderCards: () => void,
   * }} opts - Owning Camera scope, RTSP flag, and card-render callback.
   * @returns {{
   *   card: StatusCard,
   *   telemetry: Telemetry,
   *   radioGuard: IdleRadioGuard,
   *   backfill: BackfillState,
   *   hardwareTriggers: HardwareTriggerLedger,
   *   sessionLifecycle: SessionLifecycle,
   *   session: StreamSession,
   *   frigateActivity: FrigateActivityTracker,
   *   wake: WakeScheduler,
   *   eventFiling: FrigateEventFiling,
   *   offline: OfflineState,
   *   frames: FramePipeline,
   *   audioQueue: AudioQueue,
   *   viewerSet: ViewerSet,
   *   coordinator: CameraCoordinator,
   * }}
   */
  static createCameraModels(resolvedCfg, cachedSnapshot, opts) {
    const caps = resolvedCfg.getCapabilities();
    const card = new StatusCard(resolvedCfg);
    const telemetry = new Telemetry(resolvedCfg, cachedSnapshot.lastSeen, resolvedCfg.timers);
    const radioGuard = new IdleRadioGuard({trackStuckSpotlight: resolvedCfg.trackStuckSpotlight});
    const backfill = new BackfillState({
      name: resolvedCfg.name,
      priority: resolvedCfg.priority,
      holdMs: resolvedCfg.timers.holdMs,
      alwaysBackfill: caps.backfillOnlyOnEvent,
      backfillDownloads: caps.supportsBackfill,
    });
    const hardwareTriggers = new HardwareTriggerLedger();
    const fsmLoggers = createFsmTransitionLoggers(log, opts.camScope, resolvedCfg.name);
    const sessionLifecycle = new SessionLifecycle(COOLDOWN_MS, fsmLoggers.sessionCallbacks);
    /** @type {CameraCoordinator|null} */
    let coordinator = null;
    const session = new StreamSession({
      directRtsp: !caps.usesEufyWs,
      timers: resolvedCfg.timers,
      shouldLetEufyDecideEnd: () => (coordinator ? coordinator.shouldLetEufyDecideEnd() : true),
      ...fsmLoggers.decoderCallbacks,
    });
    const frigateActivity = new FrigateActivityTracker();
    const wake = new WakeScheduler();
    const eventFiling = new FrigateEventFiling(fsmLoggers.onEventTransition, fsmLoggers.onEventRefused);
    const offline = new OfflineState();
    const frames = new FramePipeline({initialSnapshot: cachedSnapshot.frame, useHwaccel: Boolean(ACTIVE_HWACCEL)});
    const audioQueue = new AudioQueue(AUDIO_CHUNK);
    const viewerSet = new ViewerSet();
    coordinator = new CameraCoordinator({
      resolvedCfg,
      explicitUseRtsp: opts.explicitUseRtsp,
      doorbell: opts.doorbell,
      initialSnapshot: cachedSnapshot.frame,
      card,
      telemetry,
      radioGuard,
      backfill,
      hardwareTriggers,
      sessionLifecycle,
      session,
      frigateActivity,
      wake,
      eventFiling,
      offline,
      frames,
      audioQueue,
      viewerSet,
      onRenderCards: opts.onRenderCards,
    });
    return {
      card,
      telemetry,
      radioGuard,
      backfill,
      hardwareTriggers,
      sessionLifecycle,
      session,
      frigateActivity,
      wake,
      eventFiling,
      offline,
      frames,
      audioQueue,
      viewerSet,
      coordinator,
    };
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} freshFrameMaxAgeMs - Maximum age of a live frame in milliseconds.
   * @returns {boolean}
   */
  isStreamingLive(now, freshFrameMaxAgeMs) {
    const hasSnapshot = this.frames.hasCachedSnapshot();
    if (!this.session.isActive()) {
      return Boolean(this.backfill.hasContinuation() && this.backfill.hasPending() && hasSnapshot);
    }
    return Boolean(
      this.frames.hasFreshFrame(now, freshFrameMaxAgeMs) ||
      (this.session.getFirstFrameAt() > 0 && this.session.hasGotVideo() && hasSnapshot) ||
      (this.session.isBackfillPlayback() && this.backfill.hasContinuation() && hasSnapshot)
    );
  }

  /**
   * @param {Uint8Array} baseCanvas - Source decoded video frame or prepared sleeping background.
   * @returns {Readonly<{ out: Uint8Array, st: import('../telemetry-visuals').EvaluatedTelemetryVisualState }>}
   */
  prepareLiveCardOverlay(baseCanvas) {
    const isBackfill = this.session.isBackfillPlayback() || this.backfill.hasContinuation();
    const statusTitle = isBackfill ? CARD_STATUS_TITLES.BACKFILL : CARD_STATUS_TITLES.LIVE;
    const out = this.card.prepareLiveOverlayBuffer(baseCanvas);
    const st = this.telemetry.evaluateVisualState(statusTitle);
    if (this._liveOverlaySpec0 && this._liveOverlaySpec0.out === out && this._liveOverlaySpec0.st === st) {
      return this._liveOverlaySpec0;
    }
    if (this._liveOverlaySpec1 && this._liveOverlaySpec1.out === out && this._liveOverlaySpec1.st === st) {
      return this._liveOverlaySpec1;
    }
    const spec = Object.freeze({out, st});
    if (!this._liveOverlaySpec0 || this._liveOverlaySpec0.out === out) {
      this._liveOverlaySpec0 = spec;
    } else {
      this._liveOverlaySpec1 = spec;
    }
    return spec;
  }

  /**
   * @param {number} liveFps - Output playback frame rate.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getEffectiveEventDurationSecs(liveFps, now) {
    const configuredEventSecs = this.getConfiguredEventSecs();
    if (this.session.isBackfillPlayback()) {
      const remainingFrames = this.backfill.computeRemainingFrames(this.session.getPendingVideoPacketCount());
      return (
        Math.max(configuredEventSecs, Math.ceil(remainingFrames / Math.max(1, liveFps))) +
        DOWNLOAD_EVENT_DURATION_MARGIN_SECS
      );
    }
    const remainingHoldSecs = this.session.isActive()
      ? Math.ceil(Math.max(0, this.session.wantUntil() - now) / MS_PER_SECOND)
      : 0;
    return Math.max(configuredEventSecs, remainingHoldSecs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps=LIVE_FPS] - Output playback frame rate.
   * @param {number} [marginMs=DEFAULT_EVENT_EXTEND_MARGIN_MS] - Minimum extension margin in milliseconds.
   * @returns {boolean}
   */
  shouldExtendFrigateEvent(now, liveFps = LIVE_FPS, marginMs = DEFAULT_EVENT_EXTEND_MARGIN_MS) {
    if (
      !this.session.isActive() ||
      this.eventFiling.hasPendingDispatch() ||
      (!this.eventActive && !this.session.isBackfillPlayback())
    ) {
      return false;
    }
    const targetUntil = this.session.isBackfillPlayback()
      ? now + this.getEffectiveEventDurationSecs(liveFps, now) * MS_PER_SECOND
      : this.session.wantUntil();
    const activeUntil =
      this.eventFiling.peekEffectiveState(now) === FRIGATE_EVENT_STATES.IDLE ? 0 : this.eventFiling.getUntil() || 0;
    return targetUntil > Math.max(now, activeUntil) + marginMs;
  }

  /**
   * @param {ReadonlyArray<Record<string, unknown>>} events - Frigate events array from /api/events.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} recentTailMs - Recent completion tail window in milliseconds.
   * @returns {boolean}
   */
  evaluateFrigateEventsActivity(events, now, recentTailMs) {
    const res = this.frigateActivity.evaluateEventsActivity(events, now, {
      startedAt: this.session.getStartedAt(),
      lastCreatedId: this.eventFiling.getLastCreatedId(),
      person: this.eventFiling.getPerson(),
      recentTailMs,
    });
    if (res.active) {
      this.frigateActivity.confirmObjectDetected(res.latestEventMs);
      this.cancelBackfillIfLiveConfirmed(res.latestEventMs, this.getSustainedLiveVideoCutoffMs());
    }
    return res.active;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minExtendMs - Minimum hold extension in milliseconds.
   * @param {boolean} capAtFullHold - Whether to cap the new hold at now + baseHoldMs.
   * @returns {Readonly<{ extended: boolean, extendMs: number, holdSecs: number }>}
   */
  extendActiveHold(now, minExtendMs, capAtFullHold) {
    const res = this.session.extendActiveHold(now, {
      baseHoldMs: this.getEventHoldMs(),
      minExtendMs,
      capAtFullHold,
      hasActiveTriggers: this.hasActiveHardwareTriggers(now),
    });
    if (res.extended) {
      this.backfill.clearPending();
      if (!this.session.isActive()) {
        this.hardwareTriggers.clearAll();
      }
    }
    return res;
  }

  /**
   * @param {string} eventName - Eufy trigger event name.
   * @param {boolean} isStart - True for state=true start, false for state=false clear.
   * @param {{ personName: string, now: number }} opts - Normalized trigger dedup options.
   * @returns {boolean}
   */
  isDuplicateTriggerEvent(eventName, isStart, opts) {
    return isStart
      ? this.hardwareTriggers.isDuplicateStart(
          eventName,
          opts.now,
          !opts.personName || this.backfill.getActiveOrPendingPerson() === opts.personName
        )
      : this.hardwareTriggers.isDuplicateClear(eventName, opts.now);
  }

  /** @returns {'S'|'FB'|'B'|'L'} */
  getFrameMarker() {
    return resolveFrameMarker({
      active: this.session.isActive(),
      backfillPlayback: this.session.isBackfillPlayback(),
      continuationWithPending: this.backfill.hasContinuation() && this.backfill.hasPending(),
      playedPastFirst: this.backfill.hasPlayedPastFirstFrame(FIRST_BACKFILL_PLAYED_FRAME_COUNT),
    });
  }

  /** @returns {string} */
  formatStartupSummary() {
    return formatStartupSummary(this.name, {
      directRtsp: this.directRtsp,
      mode: this.mode,
      baseHoldMs: this.getBaseHoldMs(),
    });
  }

  /**
   * @param {unknown} rawDuration - Optional explicit duration (seconds) from request body/query.
   * @param {number} [minSecs] - Minimum allowed wake duration in seconds.
   * @returns {number}
   */
  resolveApiWakeDurationSecs(rawDuration, minSecs = undefined) {
    return resolveApiWakeDurationSecs(rawDuration, {
      maxMs: this.timers.maxMs,
      baseHoldMs: this.getBaseHoldMs(),
      minSecs,
    });
  }

  /** @returns {import('./stream-session').DecoderProcessLike|null} */
  detachDecoder() {
    const dec = this.session.detachDecoder();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    return dec;
  }

  /**
   * @param {number} chunkBytes - Number of bytes per audio tick.
   * @param {Uint8Array} silenceBuf - Pre-allocated silence buffer.
   * @returns {Uint8Array}
   */
  consumeAudioChunk(chunkBytes, silenceBuf) {
    return this.audioQueue.consume(
      chunkBytes,
      silenceBuf,
      this.session.isBackfillPlayback() && !this.session.getFirstFrameAt()
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markDownloadFinished(now) {
    const remaining = this.backfill.markTransferFinished(now, this.session.getPendingVideoPacketCount());
    if (this.session.isBackfillPlayback() && this.hasDecodedFrame()) {
      this.sessionLifecycle.transitionTo(SESSION_STATES.DRAINING_BACKFILL_TAIL, now, 'download transfer finished');
    }
    return remaining;
  }

  /**
   * @param {number} bufferedCount - Total buffered decoded frames and pending video packets remaining.
   * @param {number} fps - Playback frame rate in frames per second.
   * @returns {string}
   */
  formatBackfillTransferCompleteLog(bufferedCount, fps) {
    return this.backfill.formatTransferCompleteLog(bufferedCount, this.session.getPendingVideoPacketCount(), {
      fps,
      sessionId: this.session.getId(),
    });
  }

  /**
   * @param {() => void} clearViewerFn - Callback to clear pending viewer queue.
   * @returns {boolean}
   */
  handleStationDisconnected(clearViewerFn) {
    if (this.directRtsp) {
      return false;
    }
    this.session.setMotionUntil(0);
    this.hardwareTriggers.clearAll();
    this.wake.clearDeferred();
    clearViewerFn();
    return this.session.isActive();
  }

  /** Resets motion and viewer hold timers plus pending wake queues prior to graceful bridge shutdown. */
  prepareForShutdown() {
    this.session.setMotionUntil(0);
    this.session.setViewUntil(0);
    this.wake.clearApiTimer();
    this.wake.clearDeferred();
  }

  /** @param {number} now - Current epoch timestamp in milliseconds. */
  beginRtspDirectProbeSession(now) {
    this.setEventActive(false);
    this.session.markRtspDirectProbeMeta();
    this.beginSession(STREAM_MODES.RTSP, now, true);
    this.session.extendMotionUntil(now + this.getEventHoldMs());
  }

  /**
   * @param {{ asleep: Uint8Array, waking?: Uint8Array|null, busy?: Uint8Array|null }} rendered - Rendered card buffers.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} burstMs - Keyframe burst duration in milliseconds.
   */
  commitRenderedCards(rendered, now, burstMs) {
    this.frames.markCardsRendered();
    this.card.setRenderedFrames(rendered);
    if (!this.session.isBackfillPlayback()) {
      this.frames.triggerKeyframeBurst(now, burstMs);
    }
  }

  /**
   * @param {string} title - Resolved display title.
   * @param {'extended'|'scheduled'|'waking'|'backfill'|'offline'} status - Resulting wake status.
   * @param {{ durationMs: number, delayMs: number }} timing - Hold and pacing durations in ms.
   * @returns {{ camera: string, title: string, status: string, mode: string, hold_secs: number, delay_ms: number }}
   */
  toApiWakeResponse(title, status, timing) {
    const mode = resolveApiWakeMode(this.session.getMode(), this.isRtspCapable());
    return buildApiWakeResponse({name: this.name, title, mode}, status, timing);
  }

  /**
   * @param {string} title - Resolved display title.
   * @param {'offline'|'unavailable'|'unsupported'} status - Non-wake status code.
   * @param {string} [error] - Human-readable reason explaining why wake did not proceed.
   * @returns {ReturnType<typeof buildApiWakeErrorResponse>}
   */
  toApiWakeErrorResponse(title, status, error = undefined) {
    const mode = resolveApiWakeMode(this.session.getMode(), this.isRtspCapable());
    return buildApiWakeErrorResponse({name: this.name, title, mode}, status, error);
  }

  /**
   * @param {{ motion: boolean, prio: number, session: import('./stream-session').StreamSession }} a - First entry.
   * @param {{ motion: boolean, prio: number, session: import('./stream-session').StreamSession }} b - Second entry.
   * @returns {number}
   */
  static compareWanting(a, b) {
    const aMotion = Number(a.motion);
    const bMotion = Number(b.motion);
    if (bMotion !== aMotion) {
      return bMotion - aMotion;
    }
    if (aMotion) {
      const prioDiff = b.prio - a.prio;
      return prioDiff !== 0 ? prioDiff : b.session.getLastMotionAt() - a.session.getLastMotionAt();
    }
    return b.session.getViewSince() - a.session.getViewSince();
  }

  /**
   * @param {ReturnType<WakeRequest['build']>} req - Frozen WakeRequest object.
   * @param {{
   *   onMotion: (r: ReturnType<WakeRequest['build']>) => { shouldLog: boolean, isDebug: boolean, message: string },
   *   onView: (r: ReturnType<WakeRequest['build']>) => { shouldLog: boolean, isDebug: boolean, message: string },
   * }} handlers - Motion and view dispatchers.
   * @returns {Readonly<{ accepted: boolean, shouldLog: boolean, isDebug: boolean, message: string }>}
   */
  static dispatchWakeRequest(req, handlers) {
    if (!req || typeof req !== 'object') {
      return Object.freeze({accepted: false, shouldLog: false, isDebug: false, message: ''});
    }
    const res = req.kind === WAKE_KINDS.MOTION ? handlers.onMotion(req) : handlers.onView(req);
    return Object.freeze({accepted: true, shouldLog: res.shouldLog, isDebug: res.isDebug, message: res.message});
  }
}

const COORD_DEFAULTS = Object.freeze({
  MIN_CLEAN_VIDEO_MS: DEFAULT_MIN_CLEAN_VIDEO_MS,
  MID_STREAM_GRACE_MS: DEFAULT_MID_STREAM_GRACE_MS,
  MIN_EXTEND_MS: DEFAULT_MIN_EXTEND_MS,
  MIN_EVENT_VIDEO_MS: DEFAULT_MIN_EVENT_VIDEO_MS,
});

module.exports = {
  COORD_DEFAULTS,
  CameraCoordinator,
};
