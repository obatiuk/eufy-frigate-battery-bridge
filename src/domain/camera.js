// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Camera domain aggregate root composing StatusCard, Telemetry, and per-camera session, frame, backfill, trigger,
 * radio-guard, viewer, Frigate event, and wake sub-models behind encapsulated CQS queries and commands.
 */
'use strict';

const {
  AUDIO_CHUNK,
  COOLDOWN_MS,
  PREEMPT_EVENT_STREAMS,
  INSTANT_EVENT_SNAPSHOT,
  DEFAULT_EVENT_PRIORITY,
  KEYFRAME_BURST_MS,
  SHORT_KEYFRAME_BURST_MS,
  ACTIVE_HWACCEL,
  CARD_STATUS_TITLES,
  SLEEP_SCREENS,
  STREAM_MODES,
  FRAME_STAGE_MARKERS,
  CameraConfig,
  resolveCameraConfig,
} = require('../infra/config');
const {log, maskSecrets, formatLocalHm} = require('../infra/logger');
const {Telemetry} = require('./telemetry');
const {StatusCard} = require('./status-card');
const {PtzState} = require('./ptz');

/** @typedef {import('./mask-states').PrivacyMaskTrackerPort} PrivacyMaskTracker */
const {ViewerSet} = require('./camera/viewer-set');
const {AudioQueue} = require('./camera/audio-queue');
const {SessionLifecycle} = require('./camera/session-lifecycle');
const {FrigateEventFiling} = require('./camera/frigate-event-filing');
const {OfflineState} = require('./camera/offline-state');
const {SESSION_STATES, FRIGATE_EVENT_STATES} = require('./camera/states');
const {WAKE_KINDS, WakeRequest, WakeScheduler, WakeAdapters} = require('./camera/wake-scheduler');
const {
  DOWNLOAD_COMPLETED_INITIATOR,
  DOWNLOAD_EVENT_DURATION_MARGIN_SECS,
  isCompletedDownloadStop,
  BackfillState,
} = require('./camera/backfill-state');
const {MAX_LIVE_BURST_FRAMES, DEFAULT_LIVE_FRAME_PACE_MS, FramePipeline} = require('./camera/frame-pipeline');
const {STUCK_LIGHT_GRACE_MS, DEFAULT_UNSOLICITED_VIDEO_DELAY_MS, IdleRadioGuard} = require('./camera/idle-radio-guard');
const {
  DEFAULT_HOLD_EXTEND_WINDOW_MS,
  DEFAULT_HOLD_SAFETY_MARGIN_MS,
  DEFAULT_FRIGATE_POLL_COOLDOWN_MS,
  DEFAULT_RECENT_FRIGATE_OBJECT_MS,
  DEFAULT_EARLY_SLEEP_POLL_MS,
  DEFAULT_EARLY_SLEEP_SETTLE_MS,
  FrigateActivityTracker,
} = require('./camera/frigate-activity');
const {COMPANION_EVENT_BURST_MS, HardwareTriggerLedger} = require('./camera/hardware-trigger-ledger');
const {StreamSession} = require('./camera/stream-session');
const {
  FIRST_BACKFILL_PLAYED_FRAME_COUNT,
  CAMERA_RUNTIME_STATUSES,
  buildCameraStatusSummary,
  createCameraStatusSummaryContext,
  createCameraDebugHudContext,
  buildCameraDebugHud,
  prepareCardRenderContext,
  createFsmTransitionLoggers,
  resolveFrameMarker,
  CameraSummaries,
} = require('./camera/camera-summaries');
const {CameraConfigSummary} = require('./camera/camera-config-summary');
const {CameraPolicies} = require('./camera/camera-policies');
const {API_WAKE_STATUSES, CameraWakeResponses} = require('./camera/camera-wake-responses');

const MIN_WAKE_DELAY_MS = 1;

/**
 * Constructs the 15 encapsulated domain sub-models owned by a single Camera aggregate.
 *
 * @param {Camera} cam - Owning Camera aggregate scope.
 * @param {import('../infra/config/camera-config').ResolvedCameraConfig} resolvedCfg - Normalized frozen CameraConfig.
 * @param {{
 *   frame: Uint8Array|null,
 *   lastSeen: string,
 *   privacyMasks?: PrivacyMaskTracker|null,
 *   deferInitialCardRender?: boolean,
 * }} cachedSnapshot - Initial disk snapshot and optional privacy-mask bootstrap options.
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
 *   privacyMasks: PrivacyMaskTracker|null,
 *   ptz: PtzState,
 * }}
 */
function createCameraSubmodels(cam, resolvedCfg, cachedSnapshot) {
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
  const fsmLoggers = createFsmTransitionLoggers(log, cam, resolvedCfg.name);
  const sessionLifecycle = new SessionLifecycle(COOLDOWN_MS, fsmLoggers.sessionCallbacks);
  const session = new StreamSession({
    directRtsp: !caps.usesEufyWs,
    timers: resolvedCfg.timers,
    shouldLetEufyDecideEnd: () => cam.shouldLetEufyDecideEnd(),
    ...fsmLoggers.decoderCallbacks,
  });
  const frigateActivity = new FrigateActivityTracker();
  const wake = new WakeScheduler();
  const eventFiling = new FrigateEventFiling(fsmLoggers.onEventTransition, fsmLoggers.onEventRefused);
  const offline = new OfflineState();
  const frames = new FramePipeline({initialSnapshot: cachedSnapshot.frame, useHwaccel: Boolean(ACTIVE_HWACCEL)});
  const audioQueue = new AudioQueue(AUDIO_CHUNK);
  const viewerSet = new ViewerSet();
  const privacyMasks = cachedSnapshot && cachedSnapshot.privacyMasks ? cachedSnapshot.privacyMasks : null;
  const ptz = new PtzState(resolvedCfg.getPtzConfig(), {
    isRtspDirect: !caps.usesEufyWs,
    hasHybridSerial: Boolean(resolvedCfg.explicitSerial),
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
    privacyMasks,
    ptz,
  };
}

/**
 * Represents a configured Eufy camera and its runtime stream, overlay, and telemetry state.
 */
class Camera {
  /**
   * @param {CameraConfig|Record<string, unknown>} rawCamCfg - Camera entry from config.yaml cameras[].
   * @param {{
   *   frame: Uint8Array|null,
   *   lastSeen: string,
   *   privacyMasks?: PrivacyMaskTracker|null,
   *   deferInitialCardRender?: boolean,
   * }} [cachedSnapshot] - Initial cached frame from disk and optional privacy-mask bootstrap options.
   * @param {((cam: Camera) => void)|null} [renderCardsFn] - Optional callback to pre-render initial status cards.
   */
  constructor(rawCamCfg, cachedSnapshot = {frame: null, lastSeen: ''}, renderCardsFn = null) {
    const resolvedCfg = resolveCameraConfig(rawCamCfg);
    /** @type {import('../infra/config/camera-config').CameraCapabilities} */
    this.capabilities = resolvedCfg.getCapabilities();
    /** @type {string} */
    this.serial = resolvedCfg.serial;
    /** @type {string} */
    this.explicitSerial = String(resolvedCfg.explicitSerial || '');
    this.name = resolvedCfg.name;
    /** @type {string} */
    this.title = resolvedCfg.title;
    /** @type {string} */
    this.stationFallback = resolvedCfg.station_serial || '';
    this.directRtsp = !this.capabilities.usesEufyWs;
    this.timers = resolvedCfg.timers;
    this.triggers = resolvedCfg.triggers;
    this.mode = this.timers.mode;
    this.alwaysBackfill = this.capabilities.backfillOnlyOnEvent;
    this.backfillDownloads = this.capabilities.supportsBackfill;
    this.priority = resolvedCfg.priority;
    this.preserveAspect = Boolean(resolvedCfg.preserveAspect);
    CameraPolicies.registerCameraExplicitMode(this, /** @type {Record<string, unknown>} */ (rawCamCfg));
    this.renderCardsFn = typeof renderCardsFn === 'function' ? renderCardsFn : null;

    this.stationSerial = this.stationFallback;
    this.rtspUrl = resolvedCfg.rtsp_url || '';
    this.maskedRtspUrl = maskSecrets(this.rtspUrl);
    /**
     * @type {Readonly<{
     *   out: Uint8Array,
     *   st: import('./telemetry-visuals').EvaluatedTelemetryVisualState,
     * }>|null}
     */
    this._liveOverlaySpec0 = null;
    /**
     * @type {Readonly<{
     *   out: Uint8Array,
     *   st: import('./telemetry-visuals').EvaluatedTelemetryVisualState,
     * }>|null}
     */
    this._liveOverlaySpec1 = null;
    this.rtspEnabledChecked = false;
    this.propertySyncEpoch = 0;
    this.unexpectedRtspActive = false;
    this.isStartupProbe = false;
    this.eventPriority = 0;
    this.eventActive = false;
    this.lastApiTriggerLogAt = 0;

    const models = createCameraSubmodels(this, resolvedCfg, cachedSnapshot);
    const initFlags = CameraPolicies.resolveInitialCoordinatorFlags(resolvedCfg, {
      rawCamCfg,
      sleepScreen: models.card.getSleepScreen(),
      cachedFrame: cachedSnapshot.frame ?? null,
    });
    this.rtspSupported = initFlags.rtspSupported;
    this.needsStartupSnapshot = initFlags.needsStartupSnapshot;

    /** @type {import('./status-card').StatusCard} */
    this.card = models.card;
    /** @type {import('./telemetry').Telemetry} */
    this.telemetry = models.telemetry;
    /** @type {import('./camera/idle-radio-guard').IdleRadioGuard} */
    this.radioGuard = models.radioGuard;
    /** @type {import('./camera/backfill-state').BackfillState} */
    this.backfill = models.backfill;
    /** @type {import('./camera/hardware-trigger-ledger').HardwareTriggerLedger} */
    this.hardwareTriggers = models.hardwareTriggers;
    /** @type {import('./camera/session-lifecycle').SessionLifecycle} */
    this.sessionLifecycle = models.sessionLifecycle;
    /** @type {import('./camera/stream-session').StreamSession} */
    this.session = models.session;
    /** @type {import('./camera/frigate-activity').FrigateActivityTracker} */
    this.frigateActivity = models.frigateActivity;
    /** @type {import('./camera/wake-scheduler').WakeScheduler} */
    this.wake = models.wake;
    /** @type {import('./camera/frigate-event-filing').FrigateEventFiling} */
    this.eventFiling = models.eventFiling;
    /** @type {import('./camera/offline-state').OfflineState} */
    this.offline = models.offline;
    /** @type {import('./camera/frame-pipeline').FramePipeline} */
    this.frames = models.frames;
    /** @type {import('./camera/audio-queue').AudioQueue} */
    this.audioQueue = models.audioQueue;
    /** @type {import('./camera/viewer-set').ViewerSet} */
    this.viewerSet = models.viewerSet;
    /** @type {PrivacyMaskTracker|null} */
    this.privacyMasks = models.privacyMasks;
    /** @type {PtzState} */
    this.ptz = models.ptz;

    this._configSummaryMemo = CameraConfigSummary.createCameraConfigSummaryMemo(resolvedCfg, models);
    this._statusSummaryCtx = createCameraStatusSummaryContext(resolvedCfg, models);
    this._debugHudCtx = createCameraDebugHudContext(resolvedCfg, models);

    if (this.renderCardsFn && !(cachedSnapshot && cachedSnapshot.deferInitialCardRender)) {
      this.renderCardsFn(this);
    }
  }

  /**
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {string[]}
   */
  static collectStationBackfillKeys(allCams = []) {
    return [...new Set(allCams.filter((c) => c.usesEufyWs()).map((c) => c.resolveStationBackfillKey(allCams)))];
  }

  /**
   * @param {Camera[]} stationCams - Cameras attached to the target HomeBase station.
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {{ now: number, delayMs: number }} timing - Current timestamp and post-sleep backfill delay.
   * @returns {Camera|undefined}
   */
  static selectReadyBackfillCam(stationCams, allCams, timing) {
    return stationCams
      .filter((c) => c.canStartBackfillDownloadNow(allCams, timing.now, {delayMs: timing.delayMs}))
      .sort(Camera.compareBackfillPriority)[0];
  }

  /**
   * @param {Camera[]} stationCams - Cameras attached to the target HomeBase station.
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {Record<string, number>} timing - Backfill query timing thresholds and station last-query timestamp.
   * @returns {Camera|undefined}
   */
  static selectQueryableBackfillCam(stationCams, allCams, timing) {
    const queryTiming = {
      minEventAgeMs: timing.minEventAgeMs,
      queryCooldownMs: timing.queryCooldownMs,
      delayMs: timing.delayMs,
    };
    const cooled = (/** @type {Camera} */ c) =>
      c.backfill.hasUrgentTest() ||
      !timing.stationLastQueryAt ||
      timing.now - timing.stationLastQueryAt >= timing.queryCooldownMs;
    return stationCams
      .filter((c) => cooled(c) && c.canQueryBackfillNow(allCams, timing.now, queryTiming))
      .sort(Camera.compareBackfillPriority)[0];
  }

  /**
   * @param {Camera} a - First candidate camera.
   * @param {Camera} b - Second candidate camera.
   * @returns {number}
   */
  static compareWanting(a, b) {
    const now = Date.now();
    const aMotion = Number(a.session.isInMotion(now));
    const bMotion = Number(b.session.isInMotion(now));
    if (bMotion !== aMotion) return bMotion - aMotion;
    if (aMotion) {
      const prioDiff = b.getEffectivePriority(now) - a.getEffectivePriority(now);
      return prioDiff !== 0 ? prioDiff : b.session.getHold().getLastMotionAt() - a.session.getHold().getLastMotionAt();
    }
    return b.session.getHold().getViewSince() - a.session.getHold().getViewSince();
  }

  /**
   * @param {Camera} a - First candidate camera.
   * @param {Camera} b - Second candidate camera.
   * @returns {number}
   */
  static compareBackfillPriority(a, b) {
    const prioDiff = b.backfill.getPriority() - a.backfill.getPriority();
    return prioDiff !== 0 ? prioDiff : (a.backfill.getLastQueryAt() || 0) - (b.backfill.getLastQueryAt() || 0);
  }

  /**
   * @param {Camera} a - First candidate camera.
   * @param {Camera} b - Second candidate camera.
   * @returns {number}
   */
  static compareRtspFirst(a, b) {
    return Number(b.isRtspCapable()) - Number(a.isRtspCapable());
  }

  /**
   * @param {unknown} proc - Candidate ChildProcess or test double.
   * @returns {boolean}
   */
  static canSignalProcess(proc) {
    return FramePipeline.canSignalProcess(proc);
  }

  /** @returns {boolean} */
  hasValidIdentity() {
    return Boolean(this.serial && this.name);
  }

  /** @returns {boolean} */
  isSessionActive() {
    return this.session.isActive();
  }

  /** @returns {boolean} */
  hasRtspPropertyChecked() {
    return Boolean(this.rtspEnabledChecked);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldRefreshOfflineOnView(now = Date.now()) {
    return this.isDeviceOffline() ? this.telemetry.shouldRefreshLowBatteryOnView(now) : false;
  }

  /**
   * @param {'motion'|'objects'} section - Frigate mask section.
   * @param {string} poly - Normalized polygon coordinates.
   * @returns {boolean}
   */
  isMaskSectionAlreadySynced(section, poly) {
    return CameraPolicies.isObjectsMaskSectionSynced(section, this.card.matchesSyncedMaskPolygon(poly));
  }

  /** @returns {boolean} */
  isOccupyingStationP2pChannel() {
    return this.session.isOccupyingP2pChannel(this.backfill.isFinished());
  }

  /** @returns {boolean} */
  isActiveLiveSession() {
    return this.session.isActiveLive();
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
      this.session.isCurrent(sessionId, STREAM_MODES.RTSP) && this.rtspUrl && !this.session.getDecoder().hasProcess()
    );
  }

  /** @returns {boolean} */
  shouldFileInitialRtspEvent() {
    return Boolean(this.eventActive && !this.session.isRtspRewaking() && this.session.getRestartCount() === 0);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasExpiredLiveHold(now = Date.now()) {
    return this.session.hasExpiredLiveHold(now);
  }

  /**
   * @param {string} stationKey - Station serial key.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isHoldingStationP2pForMotion(stationKey, now = Date.now()) {
    return Boolean(this.session.isInMotion(now) && this.belongsToStationP2pSlot(stationKey));
  }

  /** @returns {boolean} */
  isBackfillPlayback() {
    return this.session.isBackfillPlayback();
  }

  /** @returns {boolean} */
  hasBufferedBackfillFrames() {
    return this.session.isBackfillPlayback() ? this.backfill.getPlayback().hasBufferedFrames() : false;
  }

  /** @returns {boolean} */
  isRtspCapable() {
    const mode = this.session.getMode();
    return Boolean(this.capabilities.supportsRtspPull && (this.rtspUrl || this.rtspSupported))
      ? mode !== STREAM_MODES.P2P && mode !== STREAM_MODES.DOWNLOAD
      : false;
  }

  /** @returns {boolean} */
  isDeviceOffline() {
    return this.telemetry.isDeviceOffline();
  }

  /** @returns {boolean} */
  hasServiceDisruption() {
    return Boolean(this.telemetry.hasServiceDisruption() || CameraPolicies.getUnsupportedModeReason(this));
  }

  /** @returns {boolean} */
  hasOfflineSnapshotToSeed() {
    return Boolean(this.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT && this.frames.hasValidSnapshotFrame());
  }

  /** @returns {boolean} */
  isSeedingOfflineSnapshot() {
    return this.offline.isSeeding();
  }

  /** @returns {boolean} */
  shouldResumeOfflineEncoder() {
    return this.offline.isEncoderStopped() && !this.isDeviceOffline();
  }

  /**
   * @param {string} evName - Raw Eufy event name.
   * @returns {boolean}
   */
  shouldTriggerOnEvent(evName) {
    return this.triggers.has(String(evName || '').toLowerCase());
  }

  /** @returns {boolean} */
  shouldLetEufyDecideEnd() {
    const mirrored =
      !this.directRtsp && !this.timers.hasExplicitEndEarly ? this.telemetry.resolveMirroredEndEarly() : null;
    return CameraPolicies.resolveMirroredEndEarly(this.timers, this.directRtsp, mirrored);
  }

  /** @returns {boolean} */
  shouldBackfillOnlyOnEvent() {
    return Boolean(this.capabilities.backfillOnlyOnEvent && !this.isActiveLiveSession());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldBackfillOnlyOnApiWake(now = Date.now()) {
    return this.shouldBackfillOnlyOnEvent()
      ? this.hasActiveHardwareTriggers(now) || this.hasPendingBackfill() || this.isBackfillPlayback()
      : Boolean(this.capabilities.supportsBackfill && this.isBackfillPlayback() && this.hasActiveHardwareTriggers(now));
  }

  /** @returns {boolean} */
  isViewerBlockedByBackfill() {
    return Boolean(!this.session.isActive() && this.hasPendingBackfill());
  }

  /** @returns {boolean} */
  isRtspDirect() {
    return !this.capabilities.usesEufyWs;
  }

  /** @returns {boolean} */
  isActivelyStreamingForViewer() {
    return this.isRtspDirect()
      ? Boolean(this.session.isActive() && !this.session.isPassiveRtspDirectProbe())
      : this.isSessionActive();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [intervalMs] - Minimum interval between passive probes in ms.
   * @returns {boolean}
   */
  shouldStartRtspDirectSession(now = Date.now(), intervalMs = undefined) {
    return this.session.shouldStartRtspDirect(now, Boolean(this.getRtspUrl()), intervalMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [freshFrameMaxAgeMs=CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS] - Maximum age of a live frame.
   * @returns {boolean}
   */
  isWaitingForSlotOrBackfill(now = Date.now(), freshFrameMaxAgeMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS) {
    const waiting = now < this.session.getHold().wantUntil() || this.isWaitingForBackfill(now, freshFrameMaxAgeMs);
    return !this.directRtsp && waiting;
  }

  /**
   * @param {string} stationKey - Target station serial key.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ delayMs: number, urgentTest?: boolean }} opts - Backfill idle delay options.
   * @returns {boolean}
   */
  isBlockingStationBackfill(stationKey, now, opts) {
    if (this.getStationKey() !== stationKey) return false;
    const wantsWake = Boolean(
      !this.session.isActive() && !this.telemetry.isDeviceOffline() && now < this.session.getHold().wantUntil()
    );
    const sleepingWithinDelay =
      !this.session.isActive() && !opts.urgentTest && now - (this.sessionLifecycle.getSleptAt() || 0) < opts.delayMs;
    return (
      this.session.isOccupyingP2pChannel(this.backfill.isFinished()) ||
      (!this.isRtspCapable() && (wantsWake || sleepingWithinDelay))
    );
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} delayMs - Required idle delay after P2P sleep in milliseconds.
   * @returns {boolean}
   */
  isStationIdleForBackfill(allCams, now, delayMs) {
    const opts = {delayMs, urgentTest: this.backfill.hasUrgentTest()};
    return !allCams.some((other) => other.isBlockingStationBackfill(this.getStationKey(), now, opts));
  }

  /** @returns {boolean} */
  hasWakingViewer() {
    return this.viewerSet.hasWaking();
  }

  /** @returns {boolean} */
  hasPendingViewerWake() {
    return Boolean(this.session.getHold().getViewUntil() > 0 || this.hasWakingViewer());
  }

  /** @returns {boolean} */
  hasPendingBackfill() {
    return this.backfill.hasPending();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minEventAgeMs - Minimum age of the trigger event before querying HomeBase.
   * @param {number} queryCooldownMs - Minimum interval between database queries on the same camera.
   * @returns {boolean}
   */
  canQueryBackfill(now, minEventAgeMs, queryCooldownMs) {
    const ok = !this.session.isActive() || Boolean(this.isBackfillPlayback() && this.backfill.isFinished());
    return this.backfill.canQuery(now, ok, {minEventAgeMs, queryCooldownMs});
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minCaptureMs - Required video capture duration in milliseconds.
   * @returns {boolean}
   */
  isStartupProbeCaptureComplete(now, minCaptureMs) {
    const firstFrameAt = this.session.getFirstFrameAt();
    return Boolean(this.isStartupProbe && firstFrameAt > 0 && now - firstFrameAt >= minCaptureMs);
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
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ requiredDelayMs: number, freshFrameMs: number, recentFallbackMs: number }} opts - Snapshot timing.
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
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isInViewerCooldown(now = Date.now()) {
    return this.isRtspDirect() || this.hasActiveHardwareTriggers(now)
      ? false
      : this.sessionLifecycle.peekEffective(now) === SESSION_STATES.COOLDOWN ||
          now - this.sessionLifecycle.getSleptAt() < COOLDOWN_MS;
  }

  /** @returns {boolean} */
  isExtendCheckInFlight() {
    return this.frigateActivity.isExtendCheckInFlight();
  }

  /**
   * AT-12 boundary adapter combining `evaluateFrigateHoldOrBackfillPoll` and `markFrigateExtendChecked`.
   * Internal `src/` callers use the pure CQS pair (`evaluateFrigateHoldOrBackfillPoll` + `markFrigateExtendChecked`).
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ checkWindowMs?: number, safetyMarginMs?: number, pollCooldownMs?: number }} [opts={}] - Poll options.
   * @returns {Readonly<{ shouldPoll: boolean, needsTimeoutExtendCheck: boolean }>}
   */
  shouldPollFrigateForHoldOrBackfill(now, opts = {}) {
    const res = this.evaluateFrigateHoldOrBackfillPoll(now, opts);
    if (res.shouldPoll) this.markFrigateExtendChecked(now);
    return res;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventVideoMs=DEFAULT_MIN_EVENT_VIDEO_MS] - Minimum event video duration in ms.
   * @returns {boolean}
   */
  canSleepEarlyOnIdle(now = Date.now(), minEventVideoMs = CameraPolicies.DEFAULT_MIN_EVENT_VIDEO_MS) {
    return WakeAdapters.canSleepCameraEarlyOnIdle(this, {
      earlySleepMs: this.timers.earlySleepMs,
      lastMotionAt: this.session.getHold().getLastMotionAt(),
      now,
      minEventVideoMs,
    });
  }

  /** @returns {boolean} */
  isStoppingP2p() {
    return this.radioGuard.isStoppingP2p();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  canPiggybackExternalP2pInBackfill(now = Date.now()) {
    return Boolean(!this.hasActiveHardwareTriggers(now) && !this.hasPendingBackfill());
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @returns {boolean}
   */
  isWithinPostSleepGuard(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    if (this.session.isActive()) return false;
    const stoppedRef = Math.max(this.sessionLifecycle.getSleptAt() || 0, this.session.getLastStoppedAt() || 0);
    return this.radioGuard.isWithinPostSleepGuard(now, stoppedRef, guardMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @returns {boolean}
   */
  canAdoptExternalWake(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    const allowed = !this.capabilities.backfillOnlyOnEvent || this.canPiggybackExternalP2pInBackfill(now);
    return !this.session.isActive() && allowed ? !this.isWithinPostSleepGuard(now, guardMs) : false;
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
   * @returns {boolean}
   */
  hasReachedMaxDuration(now) {
    return this.session.hasReachedMaxDuration(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasReachedViewMaxDuration(now) {
    return this.session.hasReachedViewMaxDuration(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs] - Optional explicit minimum interval between download frames in milliseconds.
   * @returns {boolean}
   */
  canAdvanceDownloadFrame(now, frameIntervalMs = undefined) {
    const pb = this.backfill.getPlayback();
    const hasBuffered = Boolean(this.isBackfillPlayback() && pb.hasBufferedFrames());
    const effectiveIntervalMs =
      frameIntervalMs === undefined ||
      CameraPolicies.shouldUseBackfillClipClock(frameIntervalMs, pb.getPlaybackFps(), DEFAULT_LIVE_FRAME_PACE_MS)
        ? pb.getFramePaceMs()
        : frameIntervalMs;
    return this.frames.canAdvanceDownloadFrame(now, effectiveIntervalMs, hasBuffered);
  }

  /**
   * @param {unknown} rtspStreamProp - Current rtspStream property value from eufy-security-ws.
   * @returns {boolean}
   */
  shouldEnableRtspProperty(rtspStreamProp) {
    const supported = Boolean(this.rtspUrl || this.rtspSupported || typeof rtspStreamProp === 'boolean');
    return Boolean(
      this.capabilities.supportsRtspPull &&
      CameraPolicies.getAdapterSupportsRtsp(this) &&
      supported &&
      !this.rtspEnabledChecked &&
      rtspStreamProp === false
    );
  }

  /**
   * @param {unknown} rtspStreamProp - Current rtspStream property value from eufy-security-ws.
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
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Required idle grace duration in milliseconds.
   * @returns {boolean}
   */
  canTurnOffStuckIdleLight(now = Date.now(), idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    if (!this.radioGuard.hasStuckSpotlightTracking() || !this.telemetry.isLightOn()) return false;
    const lastActiveAt = Math.max(
      this.sessionLifecycle.getSleptAt() || 0,
      this.session.getLastStoppedAt() || 0,
      this.session.getHold().getMotionClearedAt() || 0,
      this.session.getHold().getLastMotionAt() || 0,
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
   * @param {Camera} otherCam - Camera waiting to start a P2P stream.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} windowMs - Maximum RTSP wake handshake window in milliseconds.
   * @returns {boolean}
   */
  isWakingRtspOnStation(otherCam, now, windowMs) {
    const waking =
      this.session.isActiveRtsp() && !this.session.hasGotVideo() && now - this.session.getStartedAt() < windowMs;
    return Boolean(this !== otherCam && waking && this.getStationKey() === otherCam.getStationKey());
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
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

  /**
   * @param {string} lowerToken - Lowercase raw token.
   * @param {string} slugToken - Slugified alphanumeric token.
   * @param {(str: string) => string} slugifyFn - Slug normalizer helper.
   * @returns {boolean}
   */
  matchesTargetToken(lowerToken, slugToken, slugifyFn) {
    return CameraWakeResponses.matchesCameraToken(
      {name: this.name, serial: this.serial, title: this.title},
      {lowerToken, slugToken, slugifyFn}
    );
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldStopForSigUsr1Test(now = Date.now()) {
    return Boolean(this.session.usesP2pSlot() && !this.session.isInMotion(now));
  }

  /** @returns {boolean} */
  shouldClearQueueForSigUsr1Test() {
    return Boolean(!this.session.isActive() && !this.isRtspCapable());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [retryCooldownMs] - Cooldown after a failed download attempt in ms.
   * @returns {boolean}
   */
  isReadyForBackfillDownload(now = Date.now(), retryCooldownMs = undefined) {
    return this.backfill.isReadyForDownload(now, this.session.isActive(), retryCooldownMs);
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ delayMs: number, retryCooldownMs?: number }} opts - Delay and retry cooldown options.
   * @returns {boolean}
   */
  canStartBackfillDownloadNow(allCams, now, opts) {
    return Boolean(
      this.isReadyForBackfillDownload(now, opts.retryCooldownMs) &&
      this.isStationIdleForBackfill(allCams, now, opts.delayMs)
    );
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ minEventAgeMs: number, queryCooldownMs: number, delayMs: number }} opts - Query timing options.
   * @returns {boolean}
   */
  canQueryBackfillNow(allCams, now, opts) {
    const {minEventAgeMs, queryCooldownMs, delayMs} = opts;
    const key = this.resolveStationBackfillKey(allCams);
    const recent =
      !this.backfill.hasUrgentTest() &&
      allCams.some(
        (c) => c.resolveStationBackfillKey(allCams) === key && c.backfill.isWithinQueryCooldown(now, queryCooldownMs)
      );
    return Boolean(
      this.canQueryBackfill(now, minEventAgeMs, queryCooldownMs) &&
      !recent &&
      this.isStationIdleForBackfill(allCams, now, delayMs)
    );
  }

  /**
   * @param {string} stationKey - Target HomeBase backfill station key.
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {boolean}
   */
  isStationBackfillMember(stationKey, allCams = []) {
    return this.usesEufyWs() && this.resolveStationBackfillKey(allCams) === stationKey;
  }

  /**
   * @param {string} [stationSerial=''] - Station serial from a station event.
   * @returns {boolean}
   */
  isOnStation(stationSerial = '') {
    if (!this.usesEufyWs() || !stationSerial) return false;
    return this.getStationSerial() === stationSerial;
  }

  /** @returns {boolean} */
  hasConnectedViewers() {
    return this.viewerSet.hasAny();
  }

  /**
   * @param {Camera} candidateCam - Camera requesting the station P2P slot.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isUrgentBackfillProtectedFrom(candidateCam, now = Date.now()) {
    return this.isBackfillPlayback() ? !candidateCam.session.isInMotion(now) : false;
  }

  /** @returns {boolean} */
  hasPendingApiWakeTimer() {
    return this.wake.hasPendingApiTimer();
  }

  /** @returns {boolean} */
  hasDecodedFrame() {
    const firstFrameDecoded = this.session.getFirstFrameAt() > 0;
    return this.session.isBackfillPlayback()
      ? this.backfill.getPlayback().hasDecodedAnyFrame() || firstFrameDecoded
      : firstFrameDecoded;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} timeoutMs - Timeout threshold in milliseconds.
   * @param {number} [quietSince=this.session.getQuietSince()] - Timestamp of last video packet or start attempt.
   * @returns {boolean}
   */
  hasDownloadTimedOut(now, timeoutMs, quietSince = this.session.getQuietSince()) {
    return !this.hasDecodedFrame() ? now - quietSince > timeoutMs : false;
  }

  /**
   * @param {string|number} viewerId - Consumer ID from go2rtc.
   * @returns {boolean}
   */
  hasRegisteredViewer(viewerId) {
    return this.viewerSet.has(viewerId);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ requiredDelayMs: number, freshFrameMs: number, recentFallbackMs: number }} opts - Snapshot timing.
   * @returns {boolean}
   */
  shouldWaitForEventSnapshot(now, opts) {
    return Boolean(!this.eventFiling.isTestEvent() && !this.isReadyForEventSnapshot(now, opts));
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ idleCompleteMs?: number, postPlaybackHoldMs?: number, minPlaybackMs?: number }} [opts={}]
   *   - Completion thresholds.
   * @returns {boolean}
   */
  isDownloadComplete(now, opts = {}) {
    const hasUnencodedFrame = Boolean(this.frames.isFrameNew() && this.frames.hasWritableEncoderStdin());
    const allPipesDrained = !hasUnencodedFrame && this.session.getDecoder().isPipeDrained();
    return this.backfill.isDownloadComplete(now, {
      hasDecodedFrame: this.hasDecodedFrame(),
      gotVideo: this.session.hasGotVideo(),
      allPipesDrained,
      hasDec: this.session.getDecoder().hasProcess(),
      startedAt: this.session.getStartedAt(),
      lastVideoAt: this.session.getLastVideoAt(),
      idleCompleteMs: opts.idleCompleteMs,
      postPlaybackHoldMs: opts.postPlaybackHoldMs,
      minPlaybackMs: opts.minPlaybackMs,
    });
  }

  /**
   * @param {number} sessionId - Session identifier of the exited decoder.
   * @param {number|null} exitCode - Process exit code.
   * @returns {boolean}
   */
  shouldLogUnexpectedDecoderExit(sessionId, exitCode) {
    return (
      this.session.isCurrent(sessionId) && !(this.isBackfillPlayback() && this.backfill.isFinished() && exitCode === 0)
    );
  }

  /**
   * @param {boolean} noVideo - Whether the event wake timed out without video.
   * @returns {boolean}
   */
  canInjectCleanEventSnapshot(noVideo) {
    return Boolean(noVideo && INSTANT_EVENT_SNAPSHOT && this.frames.hasCachedSnapshot());
  }

  /**
   * @param {Camera} cur - Currently active camera on the station P2P slot.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ stallPreemptMs: number, preemptEnabled?: boolean }} opts - Preemption options.
   * @returns {boolean}
   */
  canPreempt(cur, now, opts) {
    const curSession = cur.session;
    const curInMotion = curSession.isInMotion(now);
    const curScore = cur.getEffectivePriority(now);
    const preemptEnabled = Boolean(opts.preemptEnabled ?? PREEMPT_EVENT_STREAMS);
    const pickScore = this.getEffectivePriority(now);
    const curFinishedOrStalled =
      curSession.hasMotionClearedSinceLast() ||
      (!curSession.hasGotVideo() && now - curSession.getStartedAt() >= opts.stallPreemptMs);
    const samePriorityCanPreempt =
      pickScore === curScore &&
      this.session.getHold().getLastMotionAt() > curSession.getHold().getLastMotionAt() &&
      Boolean(preemptEnabled || curFinishedOrStalled);
    return !this.session.isInMotion(now)
      ? !curInMotion && this.session.getHold().getViewSince() > curSession.getHold().getViewSince()
      : !curInMotion || pickScore > curScore || samePriorityCanPreempt || Boolean(curFinishedOrStalled);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   isLive: boolean,
   *   isBackfill?: boolean,
   *   stateChanged: boolean,
   *   inBurst: boolean,
   *   liveFps?: number,
   *   idleFps?: number,
   *   downloadPaceLeadMs?: number,
   *   liveHeartbeatWriteMs?: number,
   * }} opts - Frame write pacing options.
   * @returns {boolean}
   */
  shouldWriteEncoderFrame(now, opts) {
    const backfillFps = this.isBackfillPlayback() ? this.backfill.getPlayback().getPlaybackFps() : 0;
    return this.frames.shouldWriteEncoderFrame(now, opts, backfillFps);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs] - Optional explicit minimum interval between frames in ms.
   * @returns {boolean}
   */
  shouldDrainEncoderOnReady(now = Date.now(), frameIntervalMs = undefined) {
    const liveIntervalMs = frameIntervalMs ?? DEFAULT_LIVE_FRAME_PACE_MS;
    return Boolean(
      this.frames.isFrameNew() ||
      this.canAdvanceDownloadFrame(now, frameIntervalMs) ||
      this.frames.canAdvanceLiveFrame(now, liveIntervalMs, this.isActiveLiveSession())
    );
  }

  /** @returns {boolean} */
  shouldResumePausedDecoderOnExit() {
    return Boolean(this.session.getDecoder().isStdoutPaused() && this.backfill.getPlayback().isBelowLowWatermark());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps] - Optional output playback frame rate override.
   * @param {number} [marginMs] - Minimum extension margin in milliseconds.
   * @returns {boolean}
   */
  shouldExtendFrigateEvent(
    now = Date.now(),
    liveFps = undefined,
    marginMs = CameraPolicies.DEFAULT_EVENT_EXTEND_MARGIN_MS
  ) {
    if (
      !this.session.isActive() ||
      this.eventFiling.hasPendingDispatch() ||
      (!this.eventActive && !this.session.isBackfillPlayback())
    ) {
      return false;
    }
    const targetUntil = this.session.isBackfillPlayback()
      ? now + this.getEffectiveEventDurationSecs(liveFps, now) * CameraPolicies.MS_PER_SECOND
      : this.session.getHold().wantUntil();
    const activeUntil =
      this.eventFiling.peekEffectiveState(now) === FRIGATE_EVENT_STATES.IDLE ? 0 : this.eventFiling.getUntil() || 0;
    return targetUntil > Math.max(now, activeUntil) + marginMs;
  }

  /**
   * Returns true when no active Frigate event window remains or the filed event ends within leadMs.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [leadMs=DEFAULT_EVENT_EXTEND_MARGIN_MS] - Renewal lead window before evUntil in ms.
   * @returns {boolean}
   */
  isFrigateEventRenewalDue(now = Date.now(), leadMs = CameraPolicies.DEFAULT_EVENT_EXTEND_MARGIN_MS) {
    const activeUntil =
      this.eventFiling.peekEffectiveState(now) === FRIGATE_EVENT_STATES.IDLE ? 0 : this.eventFiling.getUntil() || 0;
    return activeUntil === 0 || activeUntil - now <= leadMs;
  }

  /**
   * Returns true when Frigate recently reported an in-progress non-synthetic object detection.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasInProgressFrigateObject(now = Date.now()) {
    return this.frigateActivity.hasInProgressObject(now);
  }

  /**
   * @param {Camera|null|undefined} newestViewerCam - Camera newly opened by a human viewer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldYieldToNewStationViewer(newestViewerCam, now = Date.now()) {
    return WakeAdapters.shouldYieldToNewStationViewer(this, newestViewerCam, now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [maxAgeMs] - Maximum trigger age before expiry in ms.
   * @returns {boolean}
   */
  hasActiveHardwareTriggers(now = Date.now(), maxAgeMs = undefined) {
    return !this.hardwareTriggers.isEmpty() && this.session.hasActiveMotionUnclear()
      ? this.hardwareTriggers.hasUnexpired(now, maxAgeMs)
      : false;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldRewakeRtspOnDrop(now = Date.now()) {
    const maxReached = this.session.hasReachedMaxDuration(now);
    const hwActive = this.hasActiveHardwareTriggers(now) && !maxReached;
    const recentObj = this.frigateActivity.hasRecentObjectActivity(now, DEFAULT_RECENT_FRIGATE_OBJECT_MS);
    const frigateActive = recentObj && !maxReached;
    const viewerActive = this.viewerSet.hasWaking() && !this.session.hasReachedViewMaxDuration(now);
    const apiWakeMotionActive = this.session.hasActiveApiWakeMotionHold(now) && !maxReached;
    const motionFinished =
      this.session.didMotionStreamFinishCleanly(now, {
        holdMs: this.getEventHoldMs(),
        settleMs: CameraPolicies.DEFAULT_MOTION_CLEAR_SETTLE_MS,
        minVideoMs: CameraPolicies.DEFAULT_MIN_EVENT_VIDEO_MS,
      }) && !recentObj;
    const activeMotionNeedsRewake = !this.shouldLetEufyDecideEnd() && this.session.isInMotion(now) && !motionFinished;
    return Boolean(
      (now < this.session.getHold().wantUntil() || hwActive || frigateActive) &&
      (activeMotionNeedsRewake || apiWakeMotionActive || hwActive || frigateActive || viewerActive)
    );
  }

  /**
   * @param {string} eventName - Eufy trigger event name.
   * @param {boolean} isStart - True for state=true start, false for state=false clear.
   * @param {{ personName?: string, now?: number }} [opts={}] - Trigger dedup options.
   * @returns {boolean}
   */
  isDuplicateTriggerEvent(eventName, isStart, opts = {}) {
    const personName = String(opts.personName || '');
    const now = opts.now ?? Date.now();
    return isStart
      ? this.hardwareTriggers.isDuplicateStart(
          eventName,
          now,
          !personName || this.backfill.getActiveOrPendingPerson() === personName
        )
      : this.hardwareTriggers.isDuplicateClear(eventName, now);
  }

  /** @returns {boolean} */
  hasBackfillDownloadsEnabled() {
    return this.capabilities.supportsBackfill;
  }

  /** @returns {boolean} */
  hasPowerConservationEnabled() {
    return this.capabilities.supportsPowerSync;
  }

  /** @returns {boolean} */
  hasPrivacyMasks() {
    return this.privacyMasks !== null;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActivePrivacyOverlay(now = Date.now()) {
    return this.privacyMasks !== null ? this.privacyMasks.hasActiveOverlay(now) : false;
  }

  /** @returns {boolean} */
  isP2pReady() {
    return this.session.isP2pReady();
  }

  /** @returns {boolean} */
  isEventActive() {
    return Boolean(this.eventActive);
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

  /** @returns {string} */
  getDisplayTitle() {
    return this.title || this.telemetry.getDeviceName() || this.name;
  }

  /** @returns {string} */
  getName() {
    return this.name;
  }

  /** @returns {string} */
  getSerial() {
    return this.serial;
  }

  /**
   * @param {string} [fallback='bridge'] - Fallback scope when name and serial are empty.
   * @returns {string}
   */
  getScopeName(fallback = 'bridge') {
    return this.name || this.serial || fallback;
  }

  /**
   * @param {Date|number|string} [at] - Optional explicit capture timestamp or Date.
   * @returns {string}
   */
  getCacheFileName(at = undefined) {
    const frameAt = this.frames.getFrameTimestamp();
    return CameraConfig.formatCacheFileName(this.name, this.serial, at ?? (frameAt > 0 ? frameAt : Date.now()));
  }

  /** @returns {string} */
  getActiveMode() {
    return this.session.getMode();
  }

  /** @returns {string} */
  getRtspUrl() {
    return this.rtspUrl;
  }

  /** @returns {string} */
  getMaskedRtspUrl() {
    return maskSecrets(this.getRtspUrl() || '');
  }

  /** @returns {boolean} */
  getPreserveAspect() {
    return Boolean(this.preserveAspect);
  }

  /** @returns {FramePipeline} */
  getFrames() {
    return this.frames;
  }

  /** @returns {StreamSession} */
  getSession() {
    return this.session;
  }

  /** @returns {import('./telemetry').Telemetry} */
  getTelemetry() {
    return this.telemetry;
  }

  /** @returns {import('./camera/frigate-event-filing').FrigateEventFiling} */
  getEventFiling() {
    return this.eventFiling;
  }

  /** @returns {import('./status-card').StatusCard} */
  getCard() {
    return this.card;
  }

  /** @returns {import('./camera/backfill-state').BackfillState} */
  getBackfill() {
    return this.backfill;
  }

  /** @returns {PrivacyMaskTracker|null} */
  getPrivacyMasks() {
    return this.privacyMasks;
  }

  /** @returns {PtzState} */
  getPtz() {
    return this.ptz;
  }

  /** @returns {AudioQueue} */
  getAudioQueue() {
    return this.audioQueue;
  }

  /** @returns {Readonly<{ name: string, state: string }>} */
  getLogScope() {
    return Object.freeze({name: this.getScopeName(), state: this.sessionLifecycle.getState()});
  }

  /** @returns {string} */
  getConfiguredMode() {
    return this.mode;
  }

  /** @returns {boolean} */
  usesEufyWs() {
    return this.capabilities.usesEufyWs;
  }

  /** @returns {boolean} */
  usesEufyPtz() {
    return Boolean(this.capabilities.usesEufyWs || (this.explicitSerial && this.ptz.getConfig().enabled === true));
  }

  /**
   * @param {{supportsBackfillQuery?: boolean, supportsRtsp?: boolean}|null} adapterCaps - Adapter capability flags.
   * @param {{supportsBackfill?: boolean, supportsRtsp?: boolean}|null} [deviceCaps=null] - Device capability flags.
   */
  evaluateAdapterModeSupport(adapterCaps, deviceCaps = null) {
    return CameraPolicies.evaluateAdapterModeSupport(this, adapterCaps, deviceCaps);
  }

  /** @param {string} settingKey @param {string} missingCap */
  warnUnsupportedTuningOnce(settingKey, missingCap) {
    CameraPolicies.warnUnsupportedTuningOnce(this, settingKey, missingCap);
  }

  /** @returns {boolean} */
  supportsRtspPull() {
    return this.capabilities.supportsRtspPull;
  }

  /** @returns {Readonly<{ name: string, serial: string, title: string }>} */
  toAvailableCameraSummary() {
    return Object.freeze({name: this.name, serial: this.serial, title: this.getDisplayTitle()});
  }

  /** @returns {Readonly<Record<string, unknown>>} */
  toConfigSummary() {
    const displayTitle = this.getDisplayTitle();
    return this._configSummaryMemo.resolve({
      displayTitle,
      stationSerial: this.stationSerial,
      rtspCapable: this.isRtspCapable(),
      maskedRtspUrl: this.maskedRtspUrl,
      baseHoldMs: this.getBaseHoldMs(),
      configuredEventSecs: this.getConfiguredEventSecs(),
      endEarly: this.shouldLetEufyDecideEnd(),
    });
  }

  /** @returns {string} */
  getStationSerial() {
    return this.directRtsp ? '' : this.stationSerial || '';
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {import('./camera/camera-summaries').CameraStatusSummary}
   */
  toStatusSummary(now = Date.now()) {
    const ctx = this._statusSummaryCtx;
    const freshMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS;
    ctx.displayTitle = this.getDisplayTitle();
    ctx.stationSerial = this.stationSerial;
    ctx.rtspCapable = this.isRtspCapable();
    ctx.maskedRtspUrl = this.maskedRtspUrl;
    ctx.sessionState = this.sessionLifecycle.peekEffective(now);
    ctx.eventState = this.eventFiling.peekEffectiveState(now);
    ctx.streamingLive = this.isStreamingLive(now, freshMs);
    ctx.waitingForSlotOrBackfill = this.isWaitingForSlotOrBackfill(now, freshMs);
    ctx.activeTriggers = this.hasActiveHardwareTriggers(now);
    ctx.unsupportedModeReason = CameraPolicies.getUnsupportedModeReason(this);
    return buildCameraStatusSummary(ctx, now);
  }

  /** @returns {number} */
  getPropertySyncEpoch() {
    return this.propertySyncEpoch;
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
  applyTelemetryProperties(props, allowCardRebuild = false, now = Date.now()) {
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
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [burstMs=KEYFRAME_BURST_MS] - Keyframe burst duration in milliseconds.
   */
  enableCleanSnapshotCardSuppression(now = Date.now(), burstMs = KEYFRAME_BURST_MS) {
    this.card.setLiveCardSuppressed(true);
    this.frames.triggerKeyframeBurst(now, burstMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  advanceSessionCooldown(now = Date.now()) {
    return this.sessionLifecycle.refresh(now);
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
    this.frames.setTraceSessionId(this.session.getId());
    this.sessionLifecycle.transitionTo(nextState, now, CameraPolicies.resolveSessionStartReason(mode));
    if (mode !== STREAM_MODES.DOWNLOAD) {
      this.backfill.clearActiveForLiveSession();
      this.wake.clearDeferred();
    }
    this.frigateActivity.resetForSession();
    this.session.getDecoder().resetPipeState();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    this.frames.configureSessionBurst(mode === STREAM_MODES.DOWNLOAD, now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {{ hadVideo?: boolean, preemptedByViewer?: boolean, closedMode?: string }} [opts={}] - End options.
   */
  endSession(now = Date.now(), opts = {}) {
    const hadVideo = opts.hadVideo;
    const preemptedByViewer = Boolean(opts.preemptedByViewer);
    const closedMode = opts.closedMode || this.session.getMode() || STREAM_MODES.P2P;
    this.unexpectedRtspActive = false;
    this.radioGuard.resetIdleRssiWindow();
    this.backfill.resetTransferState();
    this.frames.clearDownloadFramePool();
    this.session.getDecoder().resetPipeState();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    this.session.end(now, hadVideo);
    this.frames.setTraceSessionId(0);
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
        const idleReason = CameraPolicies.resolveLiveEndIdleReason(hadVideo, preemptedByViewer);
        this.sessionLifecycle.transitionTo(SESSION_STATES.IDLE, now, idleReason);
      }
    }
    this.frames.configureSessionBurst(false, now);
    this.session.getHold().clearViewerHold();
    this.viewerSet.clearWaking();
    if (closedMode === STREAM_MODES.DOWNLOAD) {
      if (preemptedByViewer) {
        this.wake.clearDeferred();
      } else {
        this.promoteDeferredWakeIfReady(now);
      }
    }
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string} why - Reason the camera is going to sleep.
   * @param {{ preemptedByViewer?: boolean, initiator?: string }} [opts={}] - Termination options.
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
  terminateSession(now, why, opts = {}) {
    const preemptedByViewer = Boolean(opts.preemptedByViewer);
    const initiator = opts.initiator || CameraPolicies.DEFAULT_WAKE_INITIATOR;
    const effectiveNow = Math.max(now, this.session.getLastStartAt() || 0, this.session.getStartedAt() || 0);
    const inFlightStart = this.session.getStartPromise();
    const hadVideo = this.session.isBackfillPlayback() ? this.hasDecodedFrame() : this.session.hasGotVideo();
    const shouldPersistSnapshot = Boolean(hadVideo || this.hasDecodedFrame() || this.frames.hasFreshSessionFrame());
    const hadDownloadFinished = this.backfill.isFinished();
    const hadUnexpectedRtsp = Boolean(this.unexpectedRtspActive);
    const hadHeardFromDevice = this.session.hasHeardFromDevice();
    const wasEventActive = this.eventActive;
    const prevMotionUntil = this.session.getHold().getMotionUntil();
    const closedMode = this.session.getMode() || STREAM_MODES.P2P;
    const isDownload = closedMode === STREAM_MODES.DOWNLOAD;
    const backfillSummary = isDownload
      ? this.backfill.formatSleepSummary(effectiveNow, this.session.getLastVideoAt())
      : '';
    const sleepMsg = this.session.formatSleepLog({initiator, why, effectiveNow, hadVideo, backfillSummary});

    this.wake.clearApiTimer();
    if (!this.ptz.isMotionBlurWindow(effectiveNow) || !this.frames.hasValidSnapshotFrame()) {
      this.frames.preserveCurrentAsLastFrame();
    } else {
      this.ptz.reconcileFrameSnapshot(this.frames, effectiveNow);
    }
    const endedWithVideo = isDownload ? hadVideo && isCompletedDownloadStop(hadDownloadFinished, initiator) : hadVideo;
    this.endSession(effectiveNow, {hadVideo: endedWithVideo, preemptedByViewer, closedMode});
    this.radioGuard.setStoppingP2p(closedMode === STREAM_MODES.P2P);
    this._requeuePreemptedEventIfNeeded(effectiveNow, {
      wasEventActive,
      isDownload,
      preemptedByViewer,
      initiator,
      prevMotionUntil,
    });
    const isWakeTimeout = CameraPolicies.isWakeTimeoutInitiator(initiator);
    const wokeWithoutDeviceReply = Boolean(!this.directRtsp && !hadVideo && !hadHeardFromDevice && isWakeTimeout);
    if (wokeWithoutDeviceReply && !wasEventActive) {
      this.telemetry.markWakeTimedOut();
    }
    if (this.telemetry.isDeviceOffline()) {
      this.session.getHold().setMotionUntil(0);
      this.hardwareTriggers.clearAll();
      this.wake.clearDeferred();
      this.clearViewerQueue('device_offline');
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
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @returns {number}
   */
  getEffectivePriority(now = Date.now()) {
    return this.session.isInMotion(now) ? this.priority + (this.eventPriority || 0) : this.priority;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  wantsWake(now = Date.now()) {
    return Boolean(!this.session.isActive() && !this.isDeviceOffline() && now < this.session.getHold().wantUntil());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  wantsRtspWake(now = Date.now()) {
    return Boolean(this.wantsWake(now) && this.isRtspCapable());
  }

  /**
   * @param {string} stationKey - Station serial key.
   * @returns {boolean}
   */
  belongsToStationP2pSlot(stationKey) {
    return Boolean(!this.isRtspCapable() && this.getStationKey() === stationKey);
  }

  /** @returns {string} */
  getStationKey() {
    return this.stationSerial || this.stationFallback || 'default_station';
  }

  /** Resets one-time hardware sync flags when a HomeBase station P2P link reconnects. */
  resetStationSyncFlags() {
    this.propertySyncEpoch += 1;
    this.telemetry.resetSyncChecks();
    this.rtspEnabledChecked = false;
  }

  /**
   * @param {number} seedDurationMs - Duration in milliseconds to stream the cached snapshot before stopping.
   * @param {() => void} onExpire - Callback invoked when the seed window expires.
   */
  scheduleOfflineSeedStop(seedDurationMs, onExpire) {
    this.offline.scheduleSeedStop(seedDurationMs, onExpire);
  }

  /**
   * @param {number} consumerCount - Total active go2rtc consumer count.
   * @param {number} [postConsumerHoldMs=SHORT_KEYFRAME_BURST_MS] - Seed hold duration when seeding an offline snapshot.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  notifyEncoderConsumersObserved(consumerCount, postConsumerHoldMs = SHORT_KEYFRAME_BURST_MS, now = Date.now()) {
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

  /** Marks this camera's persistent FFmpeg encoder as intentionally stopped because the camera is offline. */
  markEncoderStoppedForOffline() {
    this.offline.markEncoderStopped();
  }

  /** @returns {boolean} */
  pauseEncoderForOffline() {
    const hadEncoder = this.frames.killForOffline();
    return !this.offline.pause(hadEncoder) || hadEncoder;
  }

  /** @returns {boolean} */
  clearEncoderOfflinePause() {
    return this.offline.clearEncoderPause();
  }

  /** @returns {number} */
  getEventHoldMs() {
    const baseHoldMs = this.getBaseHoldMs();
    return this.telemetry.isLowBattery() ? Math.min(baseHoldMs, this.timers.lowBatHoldMs) : baseHoldMs;
  }

  /** @returns {number} */
  getViewLingerMs() {
    return this.timers.lingerMs;
  }

  /** @returns {boolean} */
  supportsApiWake() {
    return this.capabilities.supportsApiWake;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  promotePassiveRtspDirectProbeToViewer(now = Date.now()) {
    return this.session.promotePassiveProbeToViewer(now, this.getViewLingerMs());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  prepareRtspDirectStart(now = Date.now()) {
    if (this.isSessionActive()) {
      return '';
    }
    return now < this.session.getHold().wantUntil()
      ? this.beginRtspWakeSession(now)
      : (this.beginRtspDirectProbeSession(now), '');
  }

  /**
   * @param {number|null} code - FFmpeg exit code or null on timeout/stall.
   * @param {string} [reasonText=''] - Exit stderr line or timeout description.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReturnType<StreamSession['evaluateRtspDirectDrop']>}
   */
  evaluateRtspDirectDrop(code, reasonText = '', now = Date.now()) {
    if (this.session.hasGotVideo() && !this.session.hasSustainedVideo()) {
      this.telemetry.markLinkUnstable(now);
    }
    return this.session.evaluateRtspDirectDrop(code, reasonText, (c) => this.recordRtspDirectProbeFailure(c, now));
  }

  /**
   * @param {string} [lastLine=''] - Last stderr line or failure reason from FFmpeg.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReturnType<typeof WakeAdapters.recordRtspDirectProbeFailure>}
   */
  recordRtspDirectProbeFailure(lastLine = '', now = Date.now()) {
    return WakeAdapters.recordRtspDirectProbeFailure(this, StreamSession.isStandby404(lastLine), now);
  }

  /**
   * Confirms sustained video stability on a direct rtsp_url camera, clearing any link instability
   * timer or sustained offline latch once video has flowed continuously past the stability window.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean} True when the camera cleared sustained link offline.
   */
  checkDirectRtspVideoStability(now = Date.now()) {
    if (!this.directRtsp || !this.telemetry.isTrackingLinkInstability() || !this.session.hasActiveSustainedVideo(now)) {
      return false;
    }
    return this.telemetry.markLinkStable();
  }

  /**
   * Evaluates whether a direct rtsp_url or HomeBase link outage has exceeded `offline_grace_secs`,
   * latching sustained offline on transition (and clearing instability first if direct RTSP video
   * has already stabilized).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean} True when the camera transitioned into sustained link offline.
   */
  evaluateSustainedLinkOffline(now = Date.now()) {
    if (this.directRtsp && this.telemetry.isTrackingLinkInstability() && this.session.hasActiveSustainedVideo(now)) {
      this.telemetry.markLinkStable();
      return false;
    }
    return this.telemetry.evaluateSustainedLinkOffline(now);
  }

  /** @param {string} [clearReason=''] - Optional diagnostic context for why the viewer queue was cleared. */
  clearViewerQueue(clearReason = '') {
    const hadViewers = this.hasPendingViewerWake();
    this.session.getHold().clearViewerHold();
    this.viewerSet.clearWaking();
    if (hadViewers && clearReason) log.debug(this, 'cleared pending viewer wake queue (' + clearReason + ')');
  }

  /** Clears any pending or matched HomeBase backfill clip request on this camera. */
  clearPendingBackfill() {
    this.backfill.clearPending();
    if (!this.session.isActive()) this.hardwareTriggers.clearAll();
  }

  /** @returns {number} */
  getSustainedLiveVideoCutoffMs() {
    return CameraPolicies.computeSustainedLiveVideoCutoffMs(
      this.telemetry.getHardwareRecordingConfig().recordingClipLength,
      this.getBaseHoldMs()
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minVideoMs=this.getSustainedLiveVideoCutoffMs()] - Minimum video duration to cancel backfill.
   * @returns {boolean}
   */
  cancelBackfillIfLiveConfirmed(now, minVideoMs = this.getSustainedLiveVideoCutoffMs()) {
    if (!this.backfill.getPendingJob() || this.backfill.hasUrgentTest()) return false;
    const activeMode = this.session.getMode();
    if (activeMode === STREAM_MODES.DOWNLOAD) return false;
    const shouldCancel = CameraPolicies.shouldCancelBackfillForLive({
      hasPendingJob: true,
      urgentTest: false,
      activeMode,
      videoStartRef: this.session.getVideoStartRef(),
      effectiveVideoEnd: this.session.isRtspRewaking() ? this.session.getLastVideoAt() : now,
      minVideoMs,
      runtimeExtended: this.session.isRuntimeExtended(),
      sawObject: this.frigateActivity.hasSawObject(),
    });
    if (!shouldCancel) return false;
    this.backfill.clearPending();
    if (!this.session.isActive()) this.hardwareTriggers.clearAll();
    return true;
  }

  /**
   * Captures an immutable SessionAttempt token bound to this camera's current session id and expected mode.
   *
   * @param {string} [mode=''] - Optional expected stream mode ('rtsp', 'p2p', 'download', or '').
   * @param {Camera[]} [allCams=[]] - Optional configured camera list used to resolve HomeBase station serial.
   * @returns {import('./camera/stream-session').SessionAttempt}
   */
  captureSessionAttempt(mode = '', allCams = []) {
    return this.session.captureAttempt(mode, this.usesEufyWs() ? this.resolveHomeBaseStationSerial(allCams) : '');
  }

  /**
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

  /** Marks this camera as actively running a startup snapshot probe. */
  startStartupProbe() {
    this.needsStartupSnapshot = false;
    this.isStartupProbe = true;
  }

  /** Cancels any pending or active startup snapshot probe on this camera. */
  cancelStartupProbe() {
    this.isStartupProbe = false;
    this.needsStartupSnapshot = false;
  }

  /** @param {boolean} inFlight - True while awaiting Frigate /api/events. */
  setExtendCheckInFlight(inFlight) {
    this.frigateActivity.setExtendCheckInFlight(inFlight);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ checkWindowMs?: number, safetyMarginMs?: number, pollCooldownMs?: number }} [opts={}] - Poll thresholds.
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
      holdUntil: this.session.getHold().wantUntil(),
      eventActive: this.eventActive,
      hasPendingDispatch,
      eventUntil,
      needsBackfillObjectCheck: this.backfill.needsObjectCheck(this.frigateActivity.hasSawObject()),
      checkWindowMs: opts.checkWindowMs ?? DEFAULT_HOLD_EXTEND_WINDOW_MS,
      safetyMarginMs: opts.safetyMarginMs ?? DEFAULT_HOLD_SAFETY_MARGIN_MS,
      pollCooldownMs: opts.pollCooldownMs ?? DEFAULT_FRIGATE_POLL_COOLDOWN_MS,
    });
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markFrigateExtendChecked(now = Date.now()) {
    this.frigateActivity.markExtendChecked(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{pollIntervalMs?: number, settleMs?: number}} [pollOrOpts] - Poll interval or options.
   * @param {number} [settleMs] - Post-clear settle delay in ms.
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
      lastMotionAt: this.session.getHold().getLastMotionAt(),
      motionClearedAt: this.session.getHold().getMotionClearedAt(),
      pollIntervalMs: resolvedPollMs,
      settleMs: resolvedSettleMs,
    });
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markEarlySleepChecked(now = Date.now()) {
    this.frigateActivity.markEarlySleepChecked(now);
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
      now >= this.session.getHold().getViewUntil() &&
      (this.session.hasMotionClearedSinceLast() || now - this.session.getFirstVideoAt() >= minCleanVideoMs)
    );
  }

  /** Marks that a P2P stop_livestream command is currently in flight. */
  markP2pStopInFlight() {
    this.radioGuard.setStoppingP2p(true);
  }

  /** Clears the in-flight P2P stop flag once device.stop_livestream and its settle window complete. */
  clearP2pStopInFlight() {
    this.radioGuard.setStoppingP2p(false);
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
   * Returns a sibling camera on the same HomeBase station occupying the P2P live or in-transfer
   * backfill slot, or null when the station P2P slot is free.
   *
   * @param {ReadonlyArray<Camera>} [allCams=[]] - All configured Camera instances.
   * @returns {Camera|null}
   */
  findStationP2pOccupant(allCams = []) {
    if (!this.usesEufyWs() || !Array.isArray(allCams) || allCams.length === 0) {
      return null;
    }
    const stationKey = this.getStationKey();
    for (const other of allCams) {
      if (
        other !== this &&
        other.usesEufyWs() &&
        other.getStationKey() === stationKey &&
        other.isOccupyingStationP2pChannel()
      ) {
        return other;
      }
    }
    return null;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @param {ReadonlyArray<Camera>} [allCams=[]] - Optional camera list to enforce sibling P2P slot exclusivity.
   * @returns {boolean}
   */
  adoptExternalP2pWake(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS, allCams = []) {
    if (this.findStationP2pOccupant(allCams)) {
      return false;
    }
    return this.adoptExternalWake(this.canAdoptExternalWake(now, guardMs), STREAM_MODES.P2P, now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @returns {boolean}
   */
  adoptExternalRtspWake(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    return this.adoptExternalWake(this.canAdoptExternalWake(now, guardMs), STREAM_MODES.RTSP, now);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markUnsolicitedVideoStopped(now = Date.now()) {
    this.radioGuard.markUnsolicitedStop(now);
  }

  /**
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {{ lastSeenHm?: string, maxBurstFrames?: number }} [opts] - Optional burst options.
   * @returns {boolean}
   */
  bufferLiveFrame(rawBuf, now = Date.now(), opts = undefined) {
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
   * @param {number} [frameIntervalMs=DEFAULT_LIVE_FRAME_PACE_MS] - Minimum interval between live frames.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextLiveFrame(now, frameIntervalMs = DEFAULT_LIVE_FRAME_PACE_MS, lastSeenHm = '') {
    this.ptz.capturePreBlurSnapshot(this.frames, now);
    const nextBuf = this.frames.consumeNextLiveFrame(now, frameIntervalMs, this.session.isActiveLive());
    if (!nextBuf) return null;
    this.ptz.reconcileFrameSnapshot(this.frames, now);
    this.session.setLastVideoAt(now);
    const resolvedHm = lastSeenHm === true ? formatLocalHm(new Date(now)) : lastSeenHm;
    if (resolvedHm) this.telemetry.updateLastSeen(resolvedHm);
    return nextBuf;
  }

  /** @returns {Readonly<{ shouldStopRtsp: boolean, shouldDisableRtspProp: boolean, shouldRestartP2p: boolean }>} */
  evaluateUnexpectedRtspStart() {
    const sid = this.session.getId();
    return CameraPolicies.evaluateUnexpectedRtspStartPolicy({
      unexpectedRtspActive: this.unexpectedRtspActive,
      isBackfillPlayback: this.session.isBackfillPlayback(),
      isRtspCurrent: this.session.isCurrent(sid, STREAM_MODES.RTSP),
      isP2pCurrent: this.session.isCurrent(sid, STREAM_MODES.P2P),
      hasGotVideo: this.session.hasGotVideo(),
      supportsRtspPull: this.capabilities.supportsRtspPull,
      usesEufyWs: this.capabilities.usesEufyWs,
      rtspUrl: this.rtspUrl,
    });
  }

  /** Marks an unexpected hardware RTSP start as handled for the current window. */
  markUnexpectedRtspStarted() {
    this.unexpectedRtspActive = true;
    if (!this.rtspUrl) {
      this.rtspSupported = false;
    }
  }

  /** @param {boolean} inFlight - In-flight state. */
  setTurningOffStuckLight(inFlight) {
    this.radioGuard.setTurningOffStuckLight(inFlight);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  prepareSigUsr1BackfillTest(now = Date.now()) {
    this.backfill.prepareSigUsr1Test(now);
    if (!this.session.isActive()) this.hardwareTriggers.clearAll();
  }

  /** @returns {string} */
  formatStartupSummary() {
    return CameraConfigSummary.formatStartupSummary(this.name, {
      directRtsp: this.directRtsp,
      mode: this.mode,
      baseHoldMs: this.getBaseHoldMs(),
    });
  }

  /**
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {string}
   */
  resolveHomeBaseStationSerial(allCams = []) {
    if (this.stationSerial) return this.stationSerial;
    const anyStation = allCams.find((c) => Boolean(c.getStationSerial()));
    return anyStation ? anyStation.getStationSerial() : '';
  }

  /**
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {string}
   */
  resolveStationBackfillKey(allCams = []) {
    return this.resolveHomeBaseStationSerial(allCams) || this.getStationKey();
  }

  /** @returns {string} */
  getBackfillEventLabel() {
    return this.backfill.resolveEventLabel(this.eventFiling.getLabel(), this.session.getReason());
  }

  /** @returns {string} */
  getBackfillEventPerson() {
    return this.backfill.resolveEventPerson(this.eventFiling.getPerson());
  }

  /**
   * @param {ReadonlyArray<Record<string, unknown>>} events - Frigate events array from /api/events.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [recentTailMs=DEFAULT_RECENT_FRIGATE_OBJECT_MS] - Recent completion tail window in ms.
   * @returns {boolean}
   */
  evaluateFrigateEventsActivity(events, now = Date.now(), recentTailMs = DEFAULT_RECENT_FRIGATE_OBJECT_MS) {
    const res = this.frigateActivity.evaluateEventsActivity(events, now, {
      startedAt: this.session.getStartedAt(),
      lastCreatedId: this.eventFiling.getLastCreatedId(),
      person: this.eventFiling.getPerson(),
      recentTailMs,
    });
    this.frigateActivity.recordInProgressObjectState(res.hasInProgressObject, now);
    if (res.active) {
      this.frigateActivity.confirmObjectDetected(res.latestEventMs);
      this.cancelBackfillIfLiveConfirmed(res.latestEventMs, this.getSustainedLiveVideoCutoffMs());
    }
    return res.active;
  }

  /**
   * @param {unknown} rawDuration - Optional explicit duration (seconds) from request body/query.
   * @param {number} [minSecs] - Minimum allowed wake duration in seconds.
   * @returns {number}
   */
  resolveApiWakeDurationSecs(rawDuration, minSecs = undefined) {
    return CameraWakeResponses.resolveApiWakeDurationSecs(rawDuration, {
      maxMs: this.timers.maxMs,
      baseHoldMs: this.getBaseHoldMs(),
      minSecs,
    });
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
    return CameraPolicies.formatRtspWakeLog(this.session.getInitiator(), this.session.getReason(), {
      priority: this.getEffectivePriority(now),
      sessionId: this.session.getId(),
    });
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {string} [stationKey=this.getStationKey()] - Station serial identifier.
   * @returns {Readonly<{ shouldFileEvent: boolean, eventReason: string, personName: string, wakeLog: string }>}
   */
  beginP2pWakeSession(now = Date.now(), stationKey = this.getStationKey()) {
    this.eventActive = this.session.isInMotion(now);
    this.beginSession(STREAM_MODES.P2P, now, false);
    const wakeLog = CameraPolicies.formatP2pWakeLog(this.session.getInitiator(), this.session.getReason(), {
      stationKey,
      priority: this.getEffectivePriority(now),
      sessionId: this.session.getId(),
      lowBattery: this.telemetry.isLowBattery(),
    });
    return Object.freeze({
      shouldFileEvent: Boolean(this.eventActive),
      eventReason: this.session.getReason(),
      personName: this.backfill.getPendingPerson(),
      wakeLog,
    });
  }

  /**
   * @param {Camera} activeCam - Camera currently occupying the station P2P slot.
   * @param {boolean} [preemptEnabled=PREEMPT_EVENT_STREAMS] - Whether event stream preemption is enabled.
   */
  expireBlockedMotionHold(activeCam, preemptEnabled = PREEMPT_EVENT_STREAMS) {
    if (!preemptEnabled && this.session.getHold().getLastMotionAt() > activeCam.session.getHold().getLastMotionAt()) {
      this.session.getHold().setMotionUntil(0);
      this.eventPriority = 0;
    }
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  confirmFrigateObjectDetected(now = Date.now()) {
    this.frigateActivity.confirmObjectDetected(now);
    this.cancelBackfillIfLiveConfirmed(now);
  }

  /** @param {boolean} [createEvent=false] - Whether a synthetic Frigate event is being created. */
  recordApiWakeTriggered(createEvent = false) {
    if (createEvent) this.session.getHold().recordMotionCleared(0);
  }

  /** @returns {number} */
  getScheduledApiWakeDurationMs() {
    return this.wake.getScheduledApiDurationMs();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventAgeMs] - Minimum event age before READY_TO_QUERY.
   * @returns {string}
   */
  expirePendingBackfillIfNeeded(now = Date.now(), minEventAgeMs = undefined) {
    this.hardwareTriggers.expireStale(now);
    const out = this.backfill.expireIfNeeded(now, this.session.isActive(), minEventAgeMs);
    if (out.shouldClearTriggers) {
      this.hardwareTriggers.clearAll();
    }
    if (out.droppedPending) {
      this.promoteDeferredWakeIfReady(now);
    }
    return out.expiredReason;
  }

  /**
   * @param {import('./camera/backfill-state').MatchedBackfillClip} clip - Matched HomeBase clip descriptor.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  beginBackfillDownload(clip, now = Date.now()) {
    this.backfill.prepareDownload(clip, now);
    this.eventActive = false;
    this.session.setWakeMeta('backfill: ' + clip.reason, 'bridge-backfill');
    this.eventFiling.resetWindow();
    this.beginSession(STREAM_MODES.DOWNLOAD, now, true);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{
   *   clip: import('./camera/backfill-state').MatchedBackfillClip,
   *   sessionId: number,
   *   wakeLog: string,
   * }>}
   */
  startNextBackfillDownload(now = Date.now()) {
    const clip = this.backfill.getNextClip();
    if (!clip) {
      throw new Error('no backfill clip queued for download');
    }
    this.beginBackfillDownload(clip, now);
    const sessionId = this.session.getId();
    const wakeLog = CameraPolicies.formatBackfillDownloadWakeLog(clip, sessionId);
    return Object.freeze({clip, sessionId, wakeLog});
  }

  /**
   * @param {string} stationSn - Target HomeBase station serial number.
   * @param {{ attempts: number, maxAttempts: number, reason: string }} queryState - Query attempt summary.
   * @returns {string}
   */
  formatBackfillQueryAttemptLog(stationSn, queryState) {
    return CameraConfigSummary.formatBackfillQueryAttemptLog(stationSn, queryState);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|undefined} maxAttempts - Maximum allowed query attempts.
   * @returns {Readonly<{ allowed: boolean, attempts: number, maxAttempts: number, reason: string }>}
   */
  beginBackfillDatabaseQuery(now = Date.now(), maxAttempts = undefined) {
    const out = this.backfill.beginDatabaseQuery(now, this.session.isActive(), maxAttempts);
    if (out.shouldClearTriggers) {
      this.hardwareTriggers.clearAll();
    }
    if (out.droppedPending) {
      this.promoteDeferredWakeIfReady(now);
    }
    return Object.freeze({
      allowed: out.allowed,
      attempts: out.attempts,
      maxAttempts: out.maxAttempts,
      reason: out.reason,
    });
  }

  /**
   * @param {string} [clearReason='station_disconnected'] - Reason for clearing viewer queue.
   * @returns {boolean}
   */
  handleStationDisconnected(clearReason = 'station_disconnected') {
    if (this.directRtsp) {
      return false;
    }
    this.session.getHold().setMotionUntil(0);
    this.hardwareTriggers.clearAll();
    this.wake.clearDeferred();
    this.clearViewerQueue(clearReason);
    return this.session.isActive();
  }

  /**
   * Pure evaluation of a 'livestream stopped' event from eufy-security-ws.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minCleanVideoMs=DEFAULT_MIN_CLEAN_VIDEO_MS] - Minimum clean event video duration in ms.
   * @returns {Readonly<{ action: 'clean_end'|'interrupted'|'expired'|'inactive', warnMsg: string }>}
   */
  evaluateExternalLivestreamStop(now = Date.now(), minCleanVideoMs = CameraPolicies.DEFAULT_MIN_CLEAN_VIDEO_MS) {
    const isPiggybackedExternal = CameraPolicies.isPiggybackedExternalSession(
      this.session.isActive(),
      this.alwaysBackfill,
      {
        initiator: this.session.getInitiator(),
        hasWakingViewer: this.viewerSet.hasWaking(),
      }
    );
    return this.session.evaluateExternalStop(now, {
      stoppingP2p: this.radioGuard.isStoppingP2p(),
      isPiggybackedExternal,
      cleanEventEnd: this.didEufyEndEventCleanly(now, minCleanVideoMs),
      hasWakingViewer: this.viewerSet.hasWaking(),
    });
  }

  /** Resets motionClearedAt and cancels any startup snapshot probe when a new motion trigger arrives. */
  prepareForMotionTrigger() {
    this.session.getHold().recordMotionCleared(0);
    this.cancelStartupProbe();
  }

  /** Resets motion and viewer hold timers plus pending wake queues prior to graceful bridge shutdown. */
  prepareForShutdown() {
    this.session.getHold().setMotionUntil(0);
    this.session.getHold().setViewUntil(0);
    this.wake.clearApiTimer();
    this.wake.clearDeferred();
  }

  /**
   * @param {ReturnType<WakeRequest['build']>} req - Frozen WakeRequest value object.
   * @param {number} [_now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  schedulePostBackfillWake(req, _now = Date.now()) {
    return this.wake.defer(req);
  }

  /**
   * @param {{ reason: string, durationMs: number, createEvent: boolean, evPriority: number }} opts - API wake options.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReturnType<Camera['toApiWakeResponse']>}
   */
  deferApiWakeDuringBackfill(opts, now = Date.now()) {
    this.clearApiWakeTimer();
    const durationMs = this.schedulePostBackfillWake(WakeAdapters.buildDeferredApiWakeRequest(opts), now);
    return this.toApiWakeResponse(API_WAKE_STATUSES.SCHEDULED, durationMs, 0);
  }

  /**
   * @param {string} reason - Trigger description.
   * @param {number} evPriority - Event priority boost score.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {'backfill'|'deferred'}
   */
  routeHardwareTriggerDuringBackfill(reason, evPriority, now = Date.now()) {
    return WakeAdapters.routeHardwareTriggerDuringBackfill(this, {
      backfillDownloads: this.capabilities.supportsBackfill,
      reason,
      evPriority,
      now,
    });
  }

  /**
   * @param {string|number} viewerId - Consumer ID from go2rtc.
   * @param {boolean} asked - Whether this viewer is allowed to wake/extend the camera.
   */
  setViewerWakingStatus(viewerId, asked) {
    this.viewerSet.setWaking(viewerId, asked);
  }

  /** @returns {boolean} */
  promoteStartupProbeToViewerWake() {
    if (this.viewerSet.hasWaking()) {
      this.isStartupProbe = false;
      return true;
    }
    return false;
  }

  /** @returns {Readonly<{ name: string, state: string }>} */
  getEventLogScope() {
    return Object.freeze({name: this.name, state: this.eventFiling.getState()});
  }

  /**
   * @param {{durationMs: number, reason: string, createEvent: boolean}} spec - Duplicate wake request options.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  coalesceApiWake(spec, now) {
    return this.wake.coalesceApi(spec, now);
  }

  /**
   * @param {{durationMs: number, reason: string, createEvent: boolean, delayMs: number, now: number}} spec
   *   - Scheduled API wake parameters.
   * @param {(pending: {durationMs: number, reason: string, createEvent: boolean}) => void} onFire - Timer callback.
   */
  scheduleApiWake(spec, onFire) {
    this.wake.scheduleApi(spec, onFire);
  }

  /**
   * @param {'extended'|'scheduled'|'waking'|'backfill'|'offline'} status - Resulting wake status.
   * @param {number} durationMs - Effective hold duration in milliseconds.
   * @param {number} delayMs - Scheduled pacing delay in milliseconds.
   * @returns {{ camera: string, title: string, status: string, mode: string, hold_secs: number, delay_ms: number }}
   */
  toApiWakeResponse(status, durationMs, delayMs) {
    const mode = CameraWakeResponses.resolveApiWakeMode(this.session.getMode(), this.isRtspCapable());
    const meta = {name: this.name, title: this.getDisplayTitle(), mode};
    return CameraWakeResponses.buildApiWakeResponse(meta, status, {durationMs, delayMs});
  }

  /**
   * @param {'offline'|'unavailable'|'unsupported'} status - Non-wake status code.
   * @param {string} [error] - Human-readable reason explaining why wake did not proceed.
   * @returns {ReturnType<typeof CameraWakeResponses.buildApiWakeErrorResponse>}
   */
  toApiWakeErrorResponse(status, error = undefined) {
    const mode = CameraWakeResponses.resolveApiWakeMode(this.session.getMode(), this.isRtspCapable());
    const meta = {name: this.name, title: this.getDisplayTitle(), mode};
    return CameraWakeResponses.buildApiWakeErrorResponse(meta, status, error);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markDownloadFinished(now) {
    const remaining = this.backfill.markTransferFinished(now, this.session.getDecoder().getPendingVideoPacketCount());
    if (this.session.isBackfillPlayback() && this.hasDecodedFrame()) {
      this.sessionLifecycle.transitionTo(SESSION_STATES.DRAINING_BACKFILL_TAIL, now, 'download transfer finished');
    }
    return remaining;
  }

  /**
   * @param {number} bufferedCount - Total buffered decoded frames and pending video packets remaining.
   * @param {number} [fps] - Optional playback frame rate override in frames per second.
   * @returns {string}
   */
  formatBackfillTransferCompleteLog(bufferedCount, fps = undefined) {
    const resolvedFps = CameraPolicies.resolveEffectiveBackfillFps(this.backfill.getPlayback().getPlaybackFps(), fps);
    const pendingPkts = this.session.getDecoder().getPendingVideoPacketCount();
    return this.backfill.formatTransferCompleteLog(bufferedCount, pendingPkts, {
      fps: resolvedFps,
      sessionId: this.session.getId(),
    });
  }

  /**
   * @param {Camera} cur - Preempted camera.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  resolvePreemptInitiator(cur, now = Date.now()) {
    return CameraWakeResponses.resolveCameraPreemptInitiator(this, cur, now);
  }

  /**
   * @param {Uint8Array} pcmChunk - Raw s16le PCM buffer.
   * @param {number} maxLiveBytes - Maximum buffered PCM bytes during live streaming.
   * @param {number} [maxDownloadBytes=maxLiveBytes] - Maximum buffered PCM bytes during clip downloads.
   */
  appendAudioChunk(pcmChunk, maxLiveBytes, maxDownloadBytes = maxLiveBytes) {
    this.audioQueue.push(pcmChunk, this.session.getMode() === STREAM_MODES.DOWNLOAD ? maxDownloadBytes : maxLiveBytes);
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
   * @param {Uint8Array} liveFrame - Frame buffer assigned to current frame.
   * @param {Uint8Array} [snapshotCopy=liveFrame] - Independent Buffer copy assigned to lastFrame.
   * @param {{ now?: number, lastSeenHm?: string, cancelBackfillMs?: number }} [opts={}] - Frame commit options.
   */
  recordDecodedFrame(liveFrame, snapshotCopy = liveFrame, opts = {}) {
    const now = opts.now ?? Date.now();
    const lastSeenHm = String(opts.lastSeenHm || '');
    const cancelBackfillMs = opts.cancelBackfillMs ?? this.getSustainedLiveVideoCutoffMs();
    this.session.getDecoder().markDecoding();
    const isBackfill = this.session.isBackfillPlayback();
    if (this.session.markFirstDecodedFrame(now, isBackfill) && isBackfill) {
      this.backfill.getPlayback().markPlaybackStarted(now);
    }
    if (this.session.isActive()) {
      if (isBackfill) {
        this.backfill.getPlayback().recordFirstActiveFrame();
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
    this.ptz.capturePreBlurSnapshot(this.frames, now);
    this.frames.commitDecodedFrame(liveFrame, snapshotCopy, now);
    this.ptz.reconcileFrameSnapshot(this.frames, now);
    this.session.setLastVideoAt(now);
    this.needsStartupSnapshot = false;
    this.telemetry.markDeviceOnline();
    this.cancelBackfillIfLiveConfirmed(now, cancelBackfillMs);
    if (lastSeenHm) this.telemetry.updateLastSeen(lastSeenHm);
  }

  /**
   * @returns {boolean}
   */
  acceptBackfillDecodedFrame() {
    return this.backfill.getPlayback().acceptDecodedFrame(this.frames.hasCurrentFrame());
  }

  /**
   * @param {Uint8Array} frameCopy - Independent Buffer copy of the decoded frame.
   * @param {number} maxBufferFrames - Maximum frames to hold in downloadFrames.
   * @returns {boolean}
   */
  bufferDownloadFrame(frameCopy, maxBufferFrames) {
    const res = this.backfill.getPlayback().bufferFrame(this.frames.hasCurrentFrame(), frameCopy, maxBufferFrames);
    if (!res.buffered) {
      return false;
    }
    if (res.dropped) {
      this.session.recordDroppedFrame();
    }
    if (!this.session.getDecoder().isStdoutPaused() && res.shouldPauseDecoder) {
      this.session.getDecoder().pauseStdout();
    }
    return true;
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs] - Optional explicit minimum interval between download frames.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextDownloadFrame(now, frameIntervalMs = undefined, lastSeenHm = '') {
    if (!this.canAdvanceDownloadFrame(now, frameIntervalMs)) {
      return null;
    }
    const nextBuf = this.backfill.getPlayback().consumeBufferedFrame(now);
    if (!nextBuf) {
      return null;
    }
    this.frames.commitDownloadFrame(nextBuf, now);
    this.session.setLastVideoAt(now);
    const resolvedHm = lastSeenHm === true ? formatLocalHm(new Date(now)) : lastSeenHm;
    if (resolvedHm) {
      this.telemetry.updateLastSeen(resolvedHm);
    }
    if (this.session.getDecoder().isStdoutPaused() && this.backfill.getPlayback().isBelowLowWatermark()) {
      this.session.getDecoder().resumeStdout();
    }
    return nextBuf;
  }

  /**
   * @param {import('./camera/frame-pipeline').EncoderProcessLike|null} enc - Spawned FFmpeg encoder ChildProcess.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  attachEncoder(enc, now = Date.now()) {
    this.frames.attachEncoder(enc, now);
    this.offline.markEncoderStarted();
  }

  /**
   * Terminates the persistent FFmpeg encoder process on bridge shutdown.
   *
   * @returns {Promise<void>}
   */
  stopEncoderProcess() {
    this.offline.clearSeedTimer();
    return this.frames.stopEncoderProcess();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [freshFrameMaxAgeMs=CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS] - Maximum age of a live frame.
   * @returns {{ frame: Uint8Array, isLive: boolean }}
   */
  selectEncoderFrame(now = Date.now(), freshFrameMaxAgeMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS) {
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
    if (this.frames.needsCardSnapshotRefresh() && this.renderCardsFn) {
      this.renderCardsFn(this);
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
   * @param {number} chunkBytes - Audio chunk size in bytes.
   * @param {Uint8Array} silenceBuf - Pre-allocated silence buffer.
   */
  writeEncoderAudioTick(chunkBytes, silenceBuf) {
    this.frames.writeAudioTick(() => this.consumeAudioChunk(chunkBytes, silenceBuf));
  }

  /**
   * Purely computes the delay in milliseconds until the next buffered backfill frame or deferred `frameNew` can be
   * written to encoder stdin (`0` when no frame is pending; live `liveFrames` pace solely on the unified video ticker).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  resolveEncoderWakeDelayMs(now = Date.now()) {
    if (this.frames.isFrameNew()) {
      return MIN_WAKE_DELAY_MS;
    }
    if (this.hasBufferedBackfillFrames()) {
      const pb = this.backfill.getPlayback();
      const paceWaitMs = Math.max(0, pb.getFramePaceMs() - (now - this.frames.getLastWriteAt()));
      const targetWaitMs = Math.max(0, pb.resolveNextFrameAt(now) - now);
      return Math.max(MIN_WAKE_DELAY_MS, paceWaitMs, targetWaitMs);
    }
    return 0;
  }

  /** @returns {'S'|'FB'|'B'|'L'} */
  getFrameMarker() {
    return resolveFrameMarker({
      active: this.session.isActive(),
      backfillPlayback: this.session.isBackfillPlayback(),
      continuationWithPending: this.backfill.hasContinuation() && this.backfill.hasPending(),
      playedPastFirst: this.backfill.getPlayback().hasPlayedPastFirstFrame(FIRST_BACKFILL_PLAYED_FRAME_COUNT),
    });
  }

  /** @returns {ReturnType<typeof prepareCardRenderContext>} */
  prepareCardRenderContext() {
    return prepareCardRenderContext({
      card: this.card,
      telemetry: this.telemetry,
      frames: this.frames,
      unsupportedModeReason: CameraPolicies.getUnsupportedModeReason(this),
      buildHud: (/** @type {string} */ titleText) =>
        this.buildDebugHud(Date.now(), {frameMarker: FRAME_STAGE_MARKERS.SNAPSHOT, statusTitle: titleText}),
    });
  }

  /**
   * @param {{ asleep: Uint8Array, waking?: Uint8Array|null, busy?: Uint8Array|null }} rendered - Rendered card buffers.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [burstMs=SHORT_KEYFRAME_BURST_MS] - Keyframe burst duration in milliseconds.
   */
  commitRenderedCards(rendered, now = Date.now(), burstMs = SHORT_KEYFRAME_BURST_MS) {
    this.frames.markCardsRendered();
    this.card.setRenderedFrames(rendered);
    if (!this.session.isBackfillPlayback()) {
      this.frames.triggerKeyframeBurst(now, burstMs);
    }
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {{ frameMarker?: string|null, statusTitle?: string|null }} [opts] - Optional left-rail overrides.
   * @returns {import("./camera/debug-hud").DebugHudModel}
   */
  buildDebugHud(now = Date.now(), opts = undefined) {
    const ctx = this._debugHudCtx;
    const freshMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS;
    ctx.rtspEnabledFlag = Boolean(this.capabilities.supportsRtspPull && (this.rtspUrl || this.rtspSupported));
    ctx.streamingLive = this.isStreamingLive(now, freshMs);
    ctx.waitingForSlotOrBackfill = this.isWaitingForSlotOrBackfill(now, freshMs);
    ctx.activeTriggers = this.hasActiveHardwareTriggers(now);
    return buildCameraDebugHud(ctx, now, opts);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReadonlyArray<string>}
   */
  buildDebugHudLines(now = Date.now()) {
    return this.buildDebugHud(now).rows;
  }

  /**
   * @param {Uint8Array} baseCanvas - Source decoded video frame or prepared sleeping background.
   * @returns {Readonly<{ out: Uint8Array, st: import('./telemetry-visuals').EvaluatedTelemetryVisualState }>}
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
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, isRewakeResume: boolean, elapsedSec: string }}
   */
  markRtspFrameReceived(now) {
    if (!this.directRtsp) {
      this.telemetry.markDeviceOnline();
    } else {
      if (this.telemetry.updateServiceHealth({stationConnected: true}, now) && this.renderCardsFn) {
        this.renderCardsFn(this);
      }
      this.session.getHold().extendMotionUntil(now + this.getEventHoldMs());
      this.session.getHold().recordMotionTrigger(now);
    }
    const wasRewaking = this.session.isRtspRewaking();
    const result = this.session.markRtspFrameReceived(now);
    if (this.directRtsp && this.telemetry.isTrackingLinkInstability() && this.session.hasActiveSustainedVideo(now)) {
      this.telemetry.markLinkStable();
    }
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
   * @param {number} [sourceFps=0] - Source video frame rate reported by eufy-security-ws packet metadata.
   * @returns {{ isFirstVideo: boolean, elapsedSec: string }}
   */
  markP2pVideoPacketReceived(now, sourceFps = 0) {
    if (this.session.isBackfillPlayback()) {
      this.backfill.getPlayback().recordVideoPacket(sourceFps);
    } else {
      this.telemetry.markDeviceOnline();
    }
    return this.session.markP2pVideoPacketReceived(now);
  }

  /** @returns {import('./camera/stream-session').DecoderProcessLike|null} */
  detachDecoder() {
    const dec = this.session.getDecoder().detach();
    this.frames.resetActiveFrames();
    this.audioQueue.clear();
    return dec;
  }

  /**
   * @param {unknown} stationSn - Unwrapped stationSerialNumber property.
   * @param {unknown} rtspUrlProp - Unwrapped rtspStreamUrl property.
   * @param {unknown} [rtspStreamProp] - Unwrapped rtspStream boolean property.
   * @returns {boolean}
   */
  updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp = undefined) {
    const res = CameraPolicies.evaluateDiscoveredRtspConfig({
      currentStationSerial: this.stationSerial,
      currentRtspUrl: this.rtspUrl,
      currentRtspSupported: this.rtspSupported,
      supportsRtspPull: this.capabilities.supportsRtspPull,
      adapterSupportsRtsp: CameraPolicies.getAdapterSupportsRtsp(this),
      usesEufyWs: this.capabilities.usesEufyWs,
      stationSn,
      rtspUrlProp,
      rtspStreamProp,
    });
    this.stationSerial = res.nextStationSerial;
    this.rtspSupported = res.nextRtspSupported;
    if (res.urlChanged) {
      this.rtspUrl = res.nextRtspUrl;
      this.maskedRtspUrl = maskSecrets(this.rtspUrl);
    }
    return res.urlChanged;
  }

  /**
   * @param {string} label - Resolved Frigate event label.
   * @param {string} [personName=''] - Recognized person name.
   * @param {number} [now=Date.now()] - Epoch timestamp in milliseconds.
   * @returns {ReturnType<import('./camera/frigate-event-filing').FrigateEventFiling['request']>}
   */
  tryUpgradeOrQueueFrigateEvent(label, personName = '', now = Date.now()) {
    const shouldSuppress = CameraPolicies.shouldSuppressFrigateEventUpgrade({
      isActiveLive: this.session.isActiveLive(),
      dispatchedAt: this.eventFiling.hasDispatched() ? this.eventFiling.dispatchedAt : 0,
      sessionStartedAt: this.session.getStartedAt(),
      isInFlight: this.eventFiling.isInFlight(),
      hasInProgressObject: this.hasInProgressFrigateObject(now),
      currentLabel: this.eventFiling.getLabel(),
      nextLabel: CameraPolicies.normalizeFrigateEventLabel(label),
      currentPerson: this.eventFiling.getPerson(),
      personName,
    });
    if (shouldSuppress) {
      this.eventFiling.refresh(now);
      return CameraPolicies.SUPPRESSED_FRIGATE_EVENT_RESULT;
    }
    return this.eventFiling.request({
      label,
      personName,
      now,
      shouldExtend: () =>
        this.shouldExtendFrigateEvent(now) &&
        (this.session.isBackfillPlayback() ||
          (this.isFrigateEventRenewalDue(now) && !this.hasInProgressFrigateObject(now))),
    });
  }

  /**
   * @param {number} [liveFps] - Optional output playback frame rate override.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getEffectiveEventDurationSecs(liveFps = undefined, now = Date.now()) {
    const isBackfill = this.session.isBackfillPlayback();
    const pendingPkts = isBackfill ? this.session.getDecoder().getPendingVideoPacketCount() : 0;
    return CameraPolicies.computeEffectiveEventDurationSecs({
      configuredEventSecs: this.getConfiguredEventSecs(),
      isBackfillPlayback: isBackfill,
      clipFps: isBackfill ? this.backfill.getPlayback().getPlaybackFps() : 0,
      liveFps,
      remainingFrames: isBackfill ? this.backfill.getPlayback().computeRemainingFrames(pendingPkts) : 0,
      marginSecs: DOWNLOAD_EVENT_DURATION_MARGIN_SECS,
      isActive: this.session.isActive(),
      wantUntil: this.session.getHold().wantUntil(),
      now,
    });
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps] - Optional output playback frame rate override for backfill duration scaling.
   * @returns {ReturnType<import('./camera/frigate-event-filing').FrigateEventFiling['complete']>}
   */
  completeFrigateEventFiling(now = Date.now(), liveFps = undefined) {
    return this.eventFiling.complete(now, this.getEffectiveEventDurationSecs(liveFps, now));
  }

  /**
   * @param {string|number} id - Consumer identifier from go2rtc.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  registerNewViewer(id, now = Date.now()) {
    this.viewerSet.register(id);
    this.frames.triggerKeyframeBurst(now, SHORT_KEYFRAME_BURST_MS);
  }

  /**
   * @param {Set<string|number>} seenIds - Set of currently connected consumer IDs.
   * @param {number} totalViewers - Total active non-recorder viewer count.
   * @returns {Array<{ id: string|number, wasActiveViewer: boolean }>}
   */
  pruneDisconnectedViewers(seenIds, totalViewers) {
    return this.viewerSet.prune(seenIds, totalViewers);
  }

  /**
   * @param {Record<string, unknown>} [extra={}] - Additional fields (event_id, review_id, no_video).
   * @returns {Record<string, unknown>}
   */
  toHaWebhookPayload(extra = {}) {
    return this.eventFiling.toHaWebhookPayload(this.name, this.getDisplayTitle(), extra);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minExtendMs=DEFAULT_MIN_EXTEND_MS] - Minimum hold extension in milliseconds.
   * @param {boolean} [capAtFullHold=true] - Whether to cap the new hold at now + baseHoldMs.
   * @returns {Readonly<{ extended: boolean, extendMs: number, holdSecs: number }>}
   */
  extendActiveHold(now, minExtendMs = CameraPolicies.DEFAULT_MIN_EXTEND_MS, capAtFullHold = true) {
    const res = this.session.getHold().extendActiveHold(now, {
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
   * @param {ReturnType<WakeRequest['build']>} req - Frozen WakeRequest object.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {Readonly<{ accepted: boolean, shouldLog: boolean, isDebug: boolean, message: string }>}
   */
  applyWakeRequest(req, now = Date.now(), allCams = []) {
    return WakeAdapters.dispatchCameraWakeRequest(this, req, {now, allCams});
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
    const out = this.session.getHold().applyMotionHold(now, {
      reason: spec.reason,
      ms: spec.ms,
      initiator: spec.initiator ?? 'eufy-event',
      evPriority: spec.evPriority ?? DEFAULT_EVENT_PRIORITY,
      prevPriority: this.eventPriority || 0,
      midStreamGraceMs: spec.midStreamGraceMs ?? CameraPolicies.DEFAULT_MID_STREAM_GRACE_MS,
      minExtendMs: spec.minExtendMs ?? this.getSustainedLiveVideoCutoffMs(),
      debounceMs: spec.debounceMs ?? CameraPolicies.DEFAULT_TRIGGER_LOG_DEBOUNCE_MS,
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
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   ms: number,
   *   initiator?: string,
   *   allCams?: Camera[],
   *   midStreamGraceMs?: number,
   *   minExtendMs?: number,
   *   debounceMs?: number,
   * }} spec - Viewer trigger options.
   * @returns {{ shouldLog: boolean, isDebug: boolean, message: string }}
   */
  applyViewTrigger(now, spec) {
    const prevViewUntil = this.session.getHold().getViewUntil();
    if (!this.isRtspCapable() && now >= prevViewUntil) {
      const stationKey = this.getStationKey();
      for (const other of spec.allCams || []) {
        if (other !== this && other.belongsToStationP2pSlot(stationKey) && other.hasPendingViewerWake()) {
          other.clearViewerQueue('superseded by P2P viewer on ' + this.name);
        }
      }
    }
    const out = this.session.getHold().applyViewHold(now, {
      reason: spec.reason,
      ms: spec.ms,
      initiator: spec.initiator || 'frigate-viewer',
      midStreamGraceMs: spec.midStreamGraceMs ?? CameraPolicies.DEFAULT_MID_STREAM_GRACE_MS,
      minExtendMs: spec.minExtendMs ?? CameraPolicies.DEFAULT_MIN_EXTEND_MS,
      debounceMs: spec.debounceMs ?? CameraPolicies.DEFAULT_TRIGGER_LOG_DEBOUNCE_MS,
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
   * @param {number} [minHoldMs] - Minimum hold window required to complete RTSP re-wake.
   * @returns {number}
   */
  beginRtspRewake(now, minHoldMs = undefined) {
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
   * @param {{
   *   quietSince?: number,
   *   initialRetryMs?: number,
   *   subsequentRetryMs?: number,
   *   maxRetries?: number,
   * }} [opts={}] - P2P health options.
   * @returns {{ action: 'none'|'retry'|'timeout'|'expired', logMsg: string }}
   */
  evaluateP2pHealth(now, opts = {}) {
    const norm = typeof opts === 'number' ? {quietSince: opts} : opts || {};
    const isPiggybackedExternal = CameraPolicies.isPiggybackedExternalSession(
      this.session.isActive(),
      this.alwaysBackfill,
      {
        initiator: this.session.getInitiator(),
        hasWakingViewer: this.viewerSet.hasWaking(),
      }
    );
    return this.session.evaluateP2pHealth(now, {
      ...norm,
      isPiggybackedExternal,
      hasWakingViewer: this.viewerSet.hasWaking(),
    });
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ settleMs?: number, minVideoMs?: number, eventName?: string }} [opts={}] - Clear options.
   * @returns {number|null}
   */
  recordMotionCleared(now, opts = {}) {
    const settleMs = opts.settleMs ?? CameraPolicies.DEFAULT_MOTION_CLEAR_SETTLE_MS;
    const minVideoMs = opts.minVideoMs ?? CameraPolicies.DEFAULT_MIN_EVENT_VIDEO_MS;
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
    return allCleared ? this.session.getHold().shortenHoldOnMotionClear(now, settleMs, minVideoMs) : null;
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
   *   personName?: string,
   *   reason?: string,
   *   evPriority?: number,
   *   recordingActive?: boolean,
   * }} spec - Event backfill options.
   */
  queueEventBackfill(now, spec) {
    const eventName = String(spec.eventName || '');
    const personName = String(spec.personName || '');
    const reason = String(spec.reason || '');
    const evPriority = Number(spec.evPriority) || 0;
    const recordingActive = spec.recordingActive === undefined ? true : Boolean(spec.recordingActive);
    this.hardwareTriggers.expireStale(now);
    if (recordingActive && eventName) {
      this.session.getHold().recordMotionCleared(0);
      this.hardwareTriggers.start(eventName, now);
    }
    const absorb = recordingActive && this.wake.hasDeferred() && this.backfillDownloads;
    const mergedEvPriority = absorb ? this.wake.absorbPriority(evPriority) : evPriority;
    this.backfill.queueEvent(now, {
      eventName,
      personName,
      reason,
      evPriority: mergedEvPriority,
      recordingActive,
      activeEvents: this.hardwareTriggers.activeEvents(),
      isLiveWithVideo: Boolean(this.session.isActiveLive() && this.session.hasGotVideo()),
      runtimeExtended: this.session.isRuntimeExtended(),
    });
  }

  /** Clears any scheduled /api/wake pacing timer and pending options on this camera. */
  clearApiWakeTimer() {
    this.wake.clearApiTimer();
  }

  /** @param {boolean} checked - Verification state. */
  setRtspPropertyChecked(checked) {
    this.rtspEnabledChecked = Boolean(checked);
  }

  /** @returns {boolean} */
  requiresStartupSnapshot() {
    return Boolean(this.needsStartupSnapshot);
  }

  /** @returns {Uint8Array} */
  getAsleepCardBuffer() {
    return this.card.getAsleepBuffer();
  }

  /** @returns {Uint8Array|null} */
  getBusyCardBuffer() {
    return this.card.getBusyBuffer();
  }

  /** @returns {string} */
  getStoredSessionState() {
    return this.sessionLifecycle.getState();
  }

  /** @returns {number} */
  getSessionStartedAt() {
    return this.session.getStartedAt();
  }

  /** @returns {string} */
  getWakeInitiator() {
    return this.session.getInitiator();
  }

  /** @returns {number} */
  getMotionUntil() {
    return this.session.getHold().getMotionUntil();
  }

  /** @returns {number} */
  getBaseHoldMs() {
    const mirrored =
      !this.directRtsp && !this.timers.hasExplicitHoldSecs ? this.telemetry.resolveMirroredHoldSecs() : null;
    return CameraPolicies.resolveMirroredHoldMs(this.timers, this.directRtsp, mirrored);
  }

  /** @returns {number} */
  getConfiguredEventSecs() {
    const canMirror = !this.directRtsp && !this.timers.hasExplicitEventSecs && !this.timers.hasExplicitHoldSecs;
    const mirrored = canMirror ? this.telemetry.resolveMirroredHoldSecs() : null;
    return CameraPolicies.resolveMirroredEventSecs(this.timers, this.directRtsp, mirrored);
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
      reason: CameraPolicies.resolveExternalWakeReason(mode),
      initiator: CameraPolicies.getExternalWakeInitiator(),
      eventHoldMs: this.getEventHoldMs(),
      baseHoldMs: this.getBaseHoldMs(),
    });
    this.eventActive = true;
    this.beginSession(mode, now, true);
    return true;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  promoteDeferredWakeIfReady(now = Date.now()) {
    if (!this.wake.hasDeferred() || this.session.isActive() || this.backfill.hasPending()) return false;
    const deferred = this.wake.takeDeferred();
    if (!deferred) return false;
    if (deferred.createEvent) this.session.getHold().recordMotionCleared(0);
    this.applyWakeRequest(deferred, now);
    return true;
  }

  /** @param {number} now - Current epoch timestamp in milliseconds. */
  beginRtspDirectProbeSession(now) {
    this.eventActive = false;
    this.session.markRtspDirectProbeMeta();
    this.beginSession(STREAM_MODES.RTSP, now, true);
    this.session.getHold().extendMotionUntil(now + this.getEventHoldMs());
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
    if (!CameraPolicies.shouldRequeuePreemptedEvent(snap, effectiveNow)) return;
    this.backfill.requeuePreemptedEvent({
      name: this.name,
      at: this.session.getStartedAt() || effectiveNow,
      lastActivityAt: this.session.getHold().getLastMotionAt() || effectiveNow,
      event: this.eventFiling.getLabel() || 'motion detected',
      personName: this.eventFiling.getPerson(),
      reason: this.session.getReason() || 'motion detected',
      priority: this.priority + (this.eventPriority || DEFAULT_EVENT_PRIORITY),
      attempts: 0,
      recordingActive: true,
    });
  }
}

module.exports = {
  DOWNLOAD_COMPLETED_INITIATOR,
  SESSION_STATES,
  WAKE_KINDS,
  API_WAKE_STATUSES,
  CAMERA_RUNTIME_STATUSES,
  WakeRequest,
  Camera,
};
