// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Camera domain aggregate root composing StatusCard, Telemetry, CameraCoordinator, and per-camera
 * session/frame/backfill/wake sub-models behind encapsulated CQS queries and commands.
 */
'use strict';

const {
  LIVE_FPS,
  COOLDOWN_MS,
  PREEMPT_EVENT_STREAMS,
  INSTANT_EVENT_SNAPSHOT,
  DEFAULT_EVENT_PRIORITY,
  KEYFRAME_BURST_MS,
  SHORT_KEYFRAME_BURST_MS,
  ACTIVE_HWACCEL,
  SLEEP_SCREENS,
  STREAM_MODES,
  FRAME_STAGE_MARKERS,
  CameraConfig,
  resolveCameraConfig,
} = require('../config');
const {log, maskSecrets} = require('../logger');
const {WAKE_KINDS, WakeRequest, WakeAdapters} = require('./camera/wake-scheduler');
const {StreamSession} = require('./camera/stream-session');
const {DOWNLOAD_COMPLETED_INITIATOR} = require('./camera/backfill-state');
const {
  DEFAULT_LIVE_FRAME_PACE_MS,
  DEFAULT_ENCODER_WEDGED_TIMEOUT_MS,
  FramePipeline,
} = require('./camera/frame-pipeline');
const {STUCK_LIGHT_GRACE_MS, DEFAULT_UNSOLICITED_VIDEO_DELAY_MS} = require('./camera/idle-radio-guard');
const {DEFAULT_RECENT_FRIGATE_OBJECT_MS} = require('./camera/frigate-activity');
const {SESSION_STATES} = require('./camera/states');
const {API_WAKE_STATUSES, CAMERA_RUNTIME_STATUSES, CameraSummaries} = require('./camera/camera-summaries');
const {COORD_DEFAULTS, CameraCoordinator} = require('./camera/camera-coordinator');

/**
 * Represents a configured Eufy camera and its runtime stream, overlay, and telemetry state.
 */
class Camera {
  /**
   * @param {CameraConfig|Record<string, unknown>} rawCamCfg - Camera entry from config.yaml cameras[].
   * @param {{ frame: Uint8Array|null, lastSeen: string }} [cachedSnapshot] - Initial cached frame from disk.
   * @param {((cam: Camera) => void)|null} [renderCardsFn] - Optional callback to pre-render initial status cards.
   */
  constructor(rawCamCfg, cachedSnapshot = {frame: null, lastSeen: ''}, renderCardsFn = null) {
    const resolvedCfg = resolveCameraConfig(rawCamCfg);
    /** @type {import('../config/camera-config').CameraCapabilities} */
    this.capabilities = resolvedCfg.getCapabilities();
    /** @type {string} */
    this.serial = resolvedCfg.serial;
    /** @type {string} */
    this.explicitSerial = String(resolvedCfg.explicitSerial || '');
    this.name = resolvedCfg.name;
    /** @type {string} */
    this.title = resolvedCfg.title;
    /** @type {string} */
    this.station_serial = resolvedCfg.station_serial;
    /** @type {string} */
    this.rtsp_url = resolvedCfg.rtsp_url || '';

    this.timers = resolvedCfg.timers;
    this.triggers = resolvedCfg.triggers;
    this.mode = this.timers.mode;
    this.priority = resolvedCfg.priority;
    this.preserveAspect = resolvedCfg.preserveAspect;
    /** @type {boolean|string} */
    this.startupSnapshot = resolvedCfg.startupSnapshot;
    this.renderCardsFn = typeof renderCardsFn === 'function' ? renderCardsFn : null;

    const models = CameraCoordinator.createCameraModels(resolvedCfg, cachedSnapshot, {
      camScope: this,
      explicitUseRtsp: Boolean(rawCamCfg && rawCamCfg.use_rtsp === true),
      doorbell: this.isDoorbell(),
      onRenderCards: () => this.renderCardsFn && this.renderCardsFn(this),
    });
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
    /** @type {CameraCoordinator} */
    this.coordinator = models.coordinator;

    if (this.renderCardsFn) {
      this.renderCardsFn(this);
    }
  }

  /** @returns {string} */
  getDisplayTitle() {
    return this.coordinator.getDisplayTitle();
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

  /** @returns {boolean} */
  hasValidIdentity() {
    return Boolean(this.serial && this.name);
  }

  /** @returns {string} */
  getReason() {
    return this.session.getReason();
  }

  /** @returns {number} */
  getSessionId() {
    return this.session.getId();
  }

  /** @returns {boolean} */
  isSessionActive() {
    return this.session.isActive();
  }

  /** @returns {string} */
  getActiveMode() {
    return this.session.getMode();
  }

  /** @returns {string} */
  getRtspUrl() {
    return this.coordinator.getRtspUrl();
  }

  /** @returns {string} */
  getMaskedRtspUrl() {
    return maskSecrets(this.getRtspUrl() || '');
  }

  /** @returns {boolean} */
  getPreserveAspect() {
    return Boolean(this.preserveAspect);
  }

  /** @returns {string} */
  getVideoCodec() {
    return this.session.getVideoCodec();
  }

  /** @returns {string} */
  getStreamDimensionsSummary() {
    return this.session.getDimensionsSummary();
  }

  /** @returns {Uint8Array|null} */
  getLastFrameBuffer() {
    return this.frames.getLastFrame();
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
  supportsRtspPull() {
    return this.capabilities.supportsRtspPull;
  }

  /** @returns {boolean} */
  hasGotVideo() {
    return this.session.hasGotVideo();
  }

  /** @returns {number} */
  getRestartCount() {
    return this.session.getRestartCount();
  }

  /** @returns {boolean} */
  hasHeardFromDeviceInSession() {
    return this.session.hasHeardFromDevice();
  }

  /** @returns {boolean} */
  hasRtspPropertyChecked() {
    return this.coordinator.hasRtspPropertyChecked();
  }

  /** @returns {boolean} */
  hasBackfillContinuation() {
    return this.backfill.hasContinuation();
  }

  /** @returns {boolean} */
  hasPendingVideoPackets() {
    return this.session.hasPendingVideoPackets();
  }

  /**
   * @param {unknown} proc - Candidate FFmpeg decoder process.
   * @returns {boolean}
   */
  isDecoderProcess(proc) {
    return this.session.isDecoderProcess(proc);
  }

  /** @returns {boolean} */
  hasSyncedMaskPolygon() {
    return this.card.hasSyncedMaskPolygon();
  }

  /** @returns {{ theme: string, position: string, sleepScreen: string }} */
  getCardConfig() {
    return this.card.getConfig();
  }

  /** @param {(titleText: string, targetBuf: Uint8Array) => Uint8Array} renderer - Card renderer callback. */
  setLazyCardRenderer(renderer) {
    this.card.setLazyCardRenderer(renderer);
  }

  /** @returns {Readonly<{ name: string, serial: string, title: string }>} */
  toAvailableCameraSummary() {
    return Object.freeze({name: this.name, serial: this.serial, title: this.getDisplayTitle()});
  }

  /** @returns {boolean} */
  supportsLiveCardOverlay() {
    return this.card.supportsLiveCardOverlay();
  }

  /** @returns {Readonly<Record<string, unknown>>} */
  toConfigSummary() {
    return this.coordinator.toConfigSummary();
  }

  /** @returns {string} */
  getStationSerial() {
    return this.coordinator.getStationSerial();
  }

  /** @returns {boolean} */
  isStationConnected() {
    return this.telemetry.isStationConnected();
  }

  /** @returns {boolean} */
  isFrigateConnected() {
    return this.telemetry.isFrigateConnected();
  }

  /** @returns {boolean} */
  isGo2rtcConnected() {
    return this.telemetry.isGo2rtcConnected();
  }

  /**
   * @param {string} [globalHwaccel=ACTIVE_HWACCEL] - Configured global hardware acceleration mode.
   * @returns {string}
   */
  resolveEncoderCodec(globalHwaccel = ACTIVE_HWACCEL) {
    return this.frames.resolveEncoderCodec(globalHwaccel);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {import('./camera/camera-summaries').CameraStatusSummary}
   */
  toStatusSummary(now = Date.now()) {
    return CameraSummaries.buildStatusSummaryFromCamera(this, this.coordinator, now);
  }

  /** @returns {boolean} */
  hasBatteryReading() {
    return this.telemetry.hasBatteryReading();
  }

  /** @returns {number|null} */
  getBatteryPct() {
    return this.telemetry.getBatteryPct();
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @returns {Readonly<{ shouldUpdate: boolean, currentQuality: number, targetQuality: number|null }>}
   */
  evaluateQualityChange(props) {
    return this.telemetry.evaluateQualityChange(props);
  }

  /** @returns {boolean} */
  needsQualityMetadataLookup() {
    return this.telemetry.needsQualityMetadataLookup();
  }

  /** @param {Record<string, unknown>|null|undefined} states - `states` object from `device.get_properties_metadata`. */
  setQualityMetadataStates(states) {
    this.telemetry.setQualityMetadataStates(states);
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @returns {ReturnType<import('./telemetry').Telemetry['evaluateRecordingModeChanges']>}
   */
  evaluateRecordingModeChanges(props) {
    return this.telemetry.evaluateRecordingModeChanges(props);
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @returns {boolean}
   */
  isRecordingModeAligned(props) {
    return this.telemetry.isRecordingModeAligned(props);
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @param {ReadonlyArray<{ name: string, currentValue: unknown, targetValue: unknown }>} updates - Pending updates.
   * @returns {Readonly<{ powerMode: string, existingSummary: string, targetSummary: string }>}
   */
  describeRecordingOverride(props, updates) {
    return this.telemetry.describeRecordingOverride(props, updates);
  }

  /**
   * @param {number} currentQuality - Reported numeric `videoStreamingQuality` value on the camera.
   * @param {number} targetQuality - Target numeric `videoStreamingQuality` value to apply.
   * @returns {Readonly<{ configuredQuality: string, existingSummary: string, targetSummary: string }>}
   */
  describeQualityOverride(currentQuality, targetQuality) {
    return this.telemetry.describeQualityOverride(currentQuality, targetQuality);
  }

  /** @returns {ReturnType<import('./telemetry').Telemetry['consumeTriggerDetectionWarning']>} */
  consumeTriggerDetectionWarning() {
    return this.telemetry.consumeTriggerDetectionWarning();
  }

  /** Marks the camera's videoStreamingQuality check as completed after RPC confirmation. */
  markQualityChecked() {
    this.telemetry.markQualityChecked();
  }

  /** Marks the camera's Power Manager recording mode sync check as completed after RPC confirmation. */
  markRecordingModeChecked() {
    this.telemetry.markRecordingModeChecked();
  }

  /** @param {number} quality - Confirmed numeric streaming quality code. */
  applyConfirmedStreamingQuality(quality) {
    this.telemetry.applyConfirmedStreamingQuality(quality);
  }

  /**
   * @param {string} name - Confirmed Eufy property name.
   * @param {unknown} value - Confirmed target value.
   */
  applyConfirmedRecordingProperty(name, value) {
    this.telemetry.applyConfirmedRecordingProperty(name, value);
  }

  /** @returns {number} */
  getPropertySyncEpoch() {
    return this.coordinator.getPropertySyncEpoch();
  }

  /**
   * @param {Record<string, unknown>} props - Raw properties dictionary from eufy-security-ws.
   * @param {boolean} [allowCardRebuild=false] - Whether to force a sleeping card rebuild.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReturnType<CameraCoordinator['applyTelemetryProperties']>}
   */
  applyTelemetryProperties(props, allowCardRebuild = false, now = Date.now()) {
    return this.coordinator.applyTelemetryProperties(props, allowCardRebuild, now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldRefreshOfflineOnView(now = Date.now()) {
    return this.isDeviceOffline() ? this.telemetry.shouldRefreshLowBatteryOnView(now) : false;
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markOfflineRefreshedOnView(now = Date.now()) {
    this.telemetry.markLowBatteryRefreshedOnView(now);
  }

  /** @returns {boolean} */
  hasAutoFrigateMask() {
    return this.card.hasAutoFrigateMask();
  }

  /** Clears the cached Frigate mask polygon on this camera's StatusCard. */
  resetMaskSync() {
    this.card.resetMaskSync();
  }

  /**
   * @param {'motion'|'objects'} section - Frigate mask section.
   * @param {string} poly - Normalized polygon coordinates.
   * @returns {boolean}
   */
  isMaskSectionAlreadySynced(section, poly) {
    return Boolean(section === 'objects' && this.card.matchesSyncedMaskPolygon(poly));
  }

  /**
   * @param {string} poly - Normalized polygon coordinates.
   * @param {boolean} masksIntact - Whether Frigate motion and object masks match poly.
   * @returns {boolean}
   */
  isMaskSynced(poly, masksIntact) {
    return this.card.isMaskSynced(poly, masksIntact);
  }

  /** @param {string} poly - Normalized polygon coordinates. */
  markMaskSynced(poly) {
    this.card.markMaskSynced(poly);
  }

  /**
   * @param {string} [sep='@'] - Separator between theme and position.
   * @returns {string}
   */
  formatCardPlacementSummary(sep = '@') {
    return this.card.formatPlacementSummary(sep);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [burstMs=KEYFRAME_BURST_MS] - Keyframe burst duration in milliseconds.
   */
  enableCleanSnapshotCardSuppression(now = Date.now(), burstMs = KEYFRAME_BURST_MS) {
    this.card.setLiveCardSuppressed(true);
    this.triggerKeyframeBurst(now, burstMs);
  }

  /** @returns {boolean} */
  disableCleanSnapshotCardSuppression() {
    return this.card.disableLiveCardSuppression();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [durationMs=SHORT_KEYFRAME_BURST_MS] - Burst duration in milliseconds.
   */
  triggerKeyframeBurst(now = Date.now(), durationMs = SHORT_KEYFRAME_BURST_MS) {
    this.frames.triggerKeyframeBurst(now, durationMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isInKeyframeBurst(now = Date.now()) {
    return this.frames.isInKeyframeBurst(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  getSessionState(now = Date.now()) {
    return this.sessionLifecycle.peekEffective(now);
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
    this.coordinator.beginSession(mode, now, p2pReady);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {boolean|{ hadVideo?: boolean, preemptedByViewer?: boolean, closedMode?: string }} [optsOrHadVideo]
   *   - End options object or legacy `hadVideo` boolean.
   */
  endSession(now = Date.now(), optsOrHadVideo = undefined) {
    const opts = WakeAdapters.normalizeEndSessionOpts(
      optsOrHadVideo,
      arguments,
      this.session.getMode() || STREAM_MODES.P2P
    );
    this.coordinator.endSession(now, opts, () =>
      this.coordinator.promoteDeferredWakeIfReady((req, t) => this.applyWakeRequest(req, t), now)
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string} why - Reason the camera is going to sleep.
   * @param {boolean|{ preemptedByViewer?: boolean, initiator?: string }} [optsOrPreempted={}]
   *   - Termination options object or legacy `preemptedByViewer` boolean.
   * @returns {ReturnType<typeof WakeAdapters.terminateCameraSession>}
   */
  terminateSession(now, why, optsOrPreempted = {}) {
    const {preemptedByViewer, initiator} = WakeAdapters.normalizeTerminateOpts(optsOrPreempted, arguments);
    return WakeAdapters.terminateCameraSession(this, this.coordinator, {now, why, preemptedByViewer, initiator});
  }

  /** @returns {number} */
  wantUntil() {
    return this.session.wantUntil();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @returns {boolean}
   */
  isInMotion(now = Date.now()) {
    return this.session.isInMotion(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @returns {number}
   */
  getEffectivePriority(now = Date.now()) {
    return this.coordinator.getEffectivePriority(now);
  }

  /** @returns {boolean} */
  usesP2pSlot() {
    return this.session.usesP2pSlot();
  }

  /** @returns {boolean} */
  isOccupyingStationP2pChannel() {
    return this.session.isOccupyingP2pChannel(this.backfill.isFinished());
  }

  /** @returns {boolean} */
  isActiveRtspSession() {
    return this.session.isActiveRtsp();
  }

  /** @returns {boolean} */
  isActiveLiveSession() {
    return this.session.isActiveLive();
  }

  /** @returns {boolean} */
  canStartRtspStream() {
    return this.coordinator.canStartRtspStream();
  }

  /**
   * @param {number} [sessionId=this.session.getId()] - Expected session identifier.
   * @returns {boolean}
   */
  canSpawnRtspDecoder(sessionId = this.session.getId()) {
    return this.coordinator.canSpawnRtspDecoder(sessionId);
  }

  /** @returns {boolean} */
  shouldFileInitialRtspEvent() {
    return this.coordinator.shouldFileInitialRtspEvent();
  }

  /** @returns {boolean} */
  isEstablishedRtspStream() {
    return this.session.isEstablishedRtsp();
  }

  /** @returns {boolean} */
  hasActiveVideoFlow() {
    return this.session.hasActiveVideoFlow();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  wantsWake(now = Date.now()) {
    return Boolean(!this.session.isActive() && !this.isDeviceOffline() && now < this.wantUntil());
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  wantsRtspWake(now = Date.now()) {
    return Boolean(this.wantsWake(now) && this.isRtspCapable());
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
   * @returns {boolean}
   */
  belongsToStationP2pSlot(stationKey) {
    return Boolean(!this.isRtspCapable() && this.getStationKey() === stationKey);
  }

  /**
   * @param {string} stationKey - Station serial key.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isHoldingStationP2pForMotion(stationKey, now = Date.now()) {
    return Boolean(this.isInMotion(now) && this.belongsToStationP2pSlot(stationKey));
  }

  /** @returns {boolean} */
  isBackfillPlayback() {
    return this.session.isBackfillPlayback();
  }

  /** @returns {boolean} */
  isDoorbell() {
    return CameraConfig.isDoorbellSerial(this.serial);
  }

  /** @returns {boolean} */
  isRtspCapable() {
    return this.coordinator.isRtspCapable();
  }

  /** Records that the camera actively emitted a property update or livestream event during the current session. */
  markDeviceHeardInSession() {
    this.session.markDeviceHeard();
  }

  /** @returns {string} */
  getStationKey() {
    return this.coordinator.getStationKey();
  }

  /** @returns {boolean} */
  isLowBattery() {
    return this.telemetry.isLowBattery();
  }

  /** @returns {boolean} */
  isCriticalBattery() {
    return this.telemetry.isCriticalBattery();
  }

  /** @returns {boolean} */
  isDeviceOffline() {
    return this.telemetry.isDeviceOffline();
  }

  /** @returns {boolean} */
  shouldPollRefreshWhileOffline() {
    return this.telemetry.shouldPollRefreshWhileOffline();
  }

  /** @returns {boolean} */
  hasServiceDisruption() {
    return this.telemetry.hasServiceDisruption();
  }

  /**
   * @param {Record<string, boolean|undefined>} [flags={}] - Service health flags.
   * @returns {boolean}
   */
  updateServiceHealth(flags = {}) {
    return this.telemetry.updateServiceHealth(flags);
  }

  /** Resets one-time hardware sync flags when a HomeBase station P2P link reconnects. */
  resetStationSyncFlags() {
    this.coordinator.resetStationSyncFlags();
  }

  /** @returns {string} */
  getOfflineReason() {
    return this.telemetry.getOfflineReason();
  }

  /** Clears any transient wake-timeout or stale offline state when the camera emits a live event or video frame. */
  markDeviceOnline() {
    this.telemetry.markDeviceOnline();
  }

  /** @returns {boolean} */
  hasOfflineSnapshotToSeed() {
    return Boolean(this.card.getSleepScreen() === SLEEP_SCREENS.SNAPSHOT && this.hasValidSnapshotFrame());
  }

  /** Cancels any pending offline snapshot seeding timer on this camera. */
  clearOfflineSeedTimer() {
    this.offline.clearSeedTimer();
  }

  /** @returns {boolean} */
  isSeedingOfflineSnapshot() {
    return this.offline.isSeeding();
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
    return this.coordinator.notifyEncoderConsumersObserved(consumerCount, postConsumerHoldMs, now);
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
  shouldResumeOfflineEncoder() {
    return this.offline.isEncoderStopped() && !this.isDeviceOffline();
  }

  /** @returns {boolean} */
  clearEncoderOfflinePause() {
    return this.offline.clearEncoderPause();
  }

  /** @returns {boolean} */
  canWakeOnViewerInLowBattery() {
    return this.telemetry.canWakeOnViewerInLowBattery();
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
    return this.coordinator.shouldLetEufyDecideEnd();
  }

  /** @returns {number} */
  getEventHoldMs() {
    return this.coordinator.getEventHoldMs();
  }

  /** @returns {number} */
  getEffectiveHoldMs() {
    return this.getEventHoldMs();
  }

  /** @returns {number} */
  getViewLingerMs() {
    return this.timers.lingerMs;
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
  supportsApiWake() {
    return this.capabilities.supportsApiWake;
  }

  /** @returns {boolean} */
  isPassiveRtspDirectProbe() {
    return this.session.isPassiveRtspDirectProbe();
  }

  /** @returns {boolean} */
  isActivelyStreamingForViewer() {
    return this.isRtspDirect()
      ? Boolean(this.session.isActive() && !this.isPassiveRtspDirectProbe())
      : this.isSessionActive();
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
   * @param {number} [intervalMs] - Minimum interval between passive probes in ms.
   * @returns {boolean}
   */
  shouldStartRtspDirectSession(now = Date.now(), intervalMs = undefined) {
    return this.session.shouldStartRtspDirect(now, Boolean(this.getRtspUrl()), intervalMs);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  beginRtspDirectProbeSession(now = Date.now()) {
    this.coordinator.beginRtspDirectProbeSession(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  prepareRtspDirectStart(now = Date.now()) {
    if (this.isSessionActive()) {
      return '';
    }
    return now < this.wantUntil() ? this.beginRtspWakeSession(now) : (this.beginRtspDirectProbeSession(now), '');
  }

  /**
   * @param {number|null} code - FFmpeg exit code or null on timeout/stall.
   * @param {string} [reasonText=''] - Exit stderr line or timeout description.
   * @returns {ReturnType<StreamSession['evaluateRtspDirectDrop']>}
   */
  evaluateRtspDirectDrop(code, reasonText = '') {
    return this.session.evaluateRtspDirectDrop(code, reasonText, (c) => this.recordRtspDirectProbeFailure(c));
  }

  /**
   * @param {string} [lastLine=''] - Last stderr line or failure reason from FFmpeg.
   * @returns {Readonly<{ isReachableStandby: boolean, disruptionChanged: boolean }>}
   */
  recordRtspDirectProbeFailure(lastLine = '') {
    return WakeAdapters.recordRtspDirectProbeFailure(this, StreamSession.isStandby404(lastLine));
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [freshFrameMaxAgeMs=CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS] - Maximum age of a live frame.
   * @returns {boolean}
   */
  isWaitingForSlotOrBackfill(now = Date.now(), freshFrameMaxAgeMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS) {
    return this.coordinator.isWaitingForSlotOrBackfill(now, freshFrameMaxAgeMs);
  }

  /**
   * @param {string} stationKey - Target station serial key.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ delayMs: number, urgentTest?: boolean }} optsOrDelayMs - Idle delay options or legacy `delayMs`.
   * @returns {boolean}
   */
  isBlockingStationBackfill(stationKey, now, optsOrDelayMs) {
    return this.coordinator.isBlockingStationBackfill(
      stationKey,
      now,
      WakeAdapters.normalizeBlockingBackfillOpts(optsOrDelayMs, arguments)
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
    return Boolean(this.session.getViewUntil() > 0 || this.hasWakingViewer());
  }

  /** @param {string} [clearReason=''] - Optional diagnostic context for why the viewer queue was cleared. */
  clearViewerQueue(clearReason = '') {
    const hadViewers = this.hasPendingViewerWake();
    this.session.clearViewerHold();
    this.viewerSet.clearWaking();
    if (hadViewers && clearReason) log.debug(this, 'cleared pending viewer wake queue (' + clearReason + ')');
  }

  /** Clears any pending or matched HomeBase backfill clip request on this camera. */
  clearPendingBackfill() {
    this.backfill.clearPending();
    if (!this.session.isActive()) this.hardwareTriggers.clearAll();
  }

  /** @returns {boolean} */
  hasPendingBackfill() {
    return this.backfill.hasPending();
  }

  /** @returns {number} */
  getSustainedLiveVideoCutoffMs() {
    return this.coordinator.getSustainedLiveVideoCutoffMs();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minVideoMs=this.getSustainedLiveVideoCutoffMs()] - Minimum video duration to cancel backfill.
   * @returns {boolean}
   */
  cancelBackfillIfLiveConfirmed(now, minVideoMs = this.getSustainedLiveVideoCutoffMs()) {
    return this.coordinator.cancelBackfillIfLiveConfirmed(now, minVideoMs);
  }

  /** @returns {boolean} */
  needsBackfillObjectCheck() {
    return this.backfill.needsObjectCheck(this.frigateActivity.hasSawObject());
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
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventAgeMs] - Minimum event age in milliseconds.
   * @returns {boolean}
   */
  canMatchDatabaseQueryResult(now = Date.now(), minEventAgeMs = undefined) {
    return this.backfill.canMatchQueryResult(now, minEventAgeMs);
  }

  /**
   * @param {{ devSn: string, storagePath: string, cipherId: number, clipMs: number }} candidate - Parsed DB row.
   * @returns {boolean}
   */
  tryMatchBackfillCandidate(candidate) {
    return this.backfill.tryMatchCandidate(candidate);
  }

  /**
   * @param {{ storagePath: string, cipherId: number, clipMs?: number }} candidate - Matched DB row.
   * @returns {string}
   */
  formatBackfillClipMatchLog(candidate) {
    return this.backfill.formatClipMatchLog(candidate);
  }

  /**
   * @param {number} sessionId - Expected session identifier.
   * @param {string} [mode=''] - Optional expected activeMode ('rtsp', 'p2p', 'download').
   * @returns {boolean}
   */
  isCurrentSession(sessionId, mode = '') {
    return this.session.isCurrent(sessionId, mode);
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
   * @param {unknown} dec - Spawned FFmpeg decoder process.
   * @param {number} sessionId - Expected session identifier.
   * @param {string} [mode=''] - Optional expected activeMode.
   * @returns {boolean}
   */
  isActiveDecoder(dec, sessionId, mode = '') {
    return this.session.isActiveDecoder(dec, sessionId, mode);
  }

  /** @returns {boolean} */
  canIngestP2pPacket() {
    return this.session.canIngestP2pPacket();
  }

  /**
   * @param {number} width - Incoming packet width.
   * @param {number} height - Incoming packet height.
   * @returns {boolean}
   */
  hasResolutionChanged(width, height) {
    return this.session.hasResolutionChanged(width, height);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minCaptureMs - Required video capture duration in milliseconds.
   * @returns {boolean}
   */
  isStartupProbeCaptureComplete(now, minCaptureMs) {
    return this.coordinator.isStartupProbeCaptureComplete(now, minCaptureMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  finishStartupProbe(now = Date.now()) {
    return this.coordinator.finishStartupProbe(now);
  }

  /** Marks this camera as actively running a startup snapshot probe. */
  startStartupProbe() {
    this.coordinator.startStartupProbe();
  }

  /** Cancels any pending or active startup snapshot probe on this camera. */
  cancelStartupProbe() {
    this.coordinator.cancelStartupProbe();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} freshFrameMaxAgeMs - Maximum age of a live frame in milliseconds.
   * @returns {boolean}
   */
  isStreamingLive(now, freshFrameMaxAgeMs) {
    return this.coordinator.isStreamingLive(now, freshFrameMaxAgeMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ requiredDelayMs: number, freshFrameMs: number, recentFallbackMs: number }} optsOrDelayMs
   *   - Snapshot timing options or legacy `requiredDelayMs`.
   * @returns {boolean}
   */
  isReadyForEventSnapshot(now, optsOrDelayMs) {
    return this.coordinator.isReadyForEventSnapshot(
      now,
      WakeAdapters.normalizeSnapshotReadyOpts(optsOrDelayMs, arguments)
    );
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isActivelyViewing(now = Date.now()) {
    return this.session.isActivelyViewing(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isInViewerCooldown(now = Date.now()) {
    return this.isRtspDirect() || this.hasActiveHardwareTriggers(now)
      ? false
      : this.getSessionState(now) === SESSION_STATES.COOLDOWN || now - this.sessionLifecycle.getSleptAt() < COOLDOWN_MS;
  }

  /** @returns {boolean} */
  isExtendCheckInFlight() {
    return this.frigateActivity.isExtendCheckInFlight();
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
    return this.coordinator.evaluateFrigateHoldOrBackfillPoll(now, opts);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markFrigateExtendChecked(now = Date.now()) {
    this.frigateActivity.markExtendChecked(now);
  }

  /**
   * AT-12 boundary adapter combining `evaluateFrigateHoldOrBackfillPoll` and `markFrigateExtendChecked`.
   * Internal `src/` callers use the pure CQS pair (`evaluateFrigateHoldOrBackfillPoll` + `markFrigateExtendChecked`).
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ checkWindowMs?: number, safetyMarginMs?: number, pollCooldownMs?: number }} [optsOrWindowMs={}]
   *   - Poll options or legacy `checkWindowMs`.
   * @returns {Readonly<{ shouldPoll: boolean, needsTimeoutExtendCheck: boolean }>}
   */
  shouldPollFrigateForHoldOrBackfill(now, optsOrWindowMs = {}) {
    const res = this.evaluateFrigateHoldOrBackfillPoll(
      now,
      WakeAdapters.normalizePollFrigateOpts(optsOrWindowMs, arguments)
    );
    if (res.shouldPoll) this.markFrigateExtendChecked(now);
    return res;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isMotionOnlyActiveSession(now = Date.now()) {
    return this.session.isMotionOnlyActive(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventVideoMs=COORD_DEFAULTS.MIN_EVENT_VIDEO_MS] - Minimum event video duration in ms.
   * @returns {boolean}
   */
  canSleepEarlyOnIdle(now = Date.now(), minEventVideoMs = COORD_DEFAULTS.MIN_EVENT_VIDEO_MS) {
    return WakeAdapters.canSleepCameraEarlyOnIdle(this, {
      earlySleepMs: this.timers.earlySleepMs,
      lastMotionAt: this.session.getLastMotionAt(),
      now,
      minEventVideoMs,
    });
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [graceMs=COORD_DEFAULTS.MID_STREAM_GRACE_MS] - Grace window in milliseconds.
   * @returns {boolean}
   */
  isMidStreamRetrigger(now = Date.now(), graceMs = COORD_DEFAULTS.MID_STREAM_GRACE_MS) {
    return this.session.isMidStreamRetrigger(now, graceMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{pollIntervalMs?: number, settleMs?: number}} [pollOrOpts] - Poll interval or options.
   * @param {number} [settleMs] - Post-clear settle delay in ms.
   * @returns {{ due: boolean, clearedByEufy: boolean }}
   */
  checkEarlySleepDue(now, pollOrOpts = undefined, settleMs = undefined) {
    return this.coordinator.checkEarlySleepDue(now, pollOrOpts, settleMs);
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
    return this.coordinator.didEufyEndEventCleanly(now, minCleanVideoMs);
  }

  /** @returns {number|null} */
  getRssi() {
    return this.telemetry.getRssi();
  }

  /** @returns {boolean} */
  isStoppingP2p() {
    return this.radioGuard.isStoppingP2p();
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
    return this.coordinator.recordIdleRssiChange(now);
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
    return this.coordinator.isWithinPostSleepGuard(now, guardMs);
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
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @returns {boolean}
   */
  adoptExternalP2pWake(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    return this.coordinator.adoptExternalWake(this.canAdoptExternalWake(now, guardMs), STREAM_MODES.P2P, now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in milliseconds.
   * @returns {boolean}
   */
  adoptExternalRtspWake(now, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    return this.coordinator.adoptExternalWake(this.canAdoptExternalWake(now, guardMs), STREAM_MODES.RTSP, now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [delayMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Guard window in milliseconds.
   * @returns {{ shouldStop: boolean, sleptAgo: string }}
   */
  shouldStopUnsolicitedVideo(now, delayMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    return this.coordinator.shouldStopUnsolicitedVideo(now, delayMs);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markUnsolicitedVideoStopped(now = Date.now()) {
    this.radioGuard.markUnsolicitedStop(now);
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
   * @param {number} frameIntervalMs - Minimum interval between download frames in milliseconds.
   * @returns {boolean}
   */
  canAdvanceDownloadFrame(now, frameIntervalMs) {
    const hasBuffered = Boolean(this.isBackfillPlayback() && this.backfill.hasBufferedFrames());
    return this.frames.canAdvanceDownloadFrame(now, frameIntervalMs, hasBuffered);
  }

  /**
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {string|{ lastSeenHm?: string, maxBurstFrames?: number }} [optsOrLastSeen] - Optional burst options.
   * @returns {boolean}
   */
  bufferLiveFrame(rawBuf, now = Date.now(), optsOrLastSeen = undefined) {
    if (optsOrLastSeen === undefined) {
      return this.coordinator.bufferLiveFrame(rawBuf, now);
    }
    return this.coordinator.bufferLiveFrame(
      rawBuf,
      now,
      WakeAdapters.normalizeLiveFrameOpts(optsOrLastSeen, arguments)
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs=DEFAULT_LIVE_FRAME_PACE_MS] - Minimum interval between live frames.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextLiveFrame(now, frameIntervalMs = DEFAULT_LIVE_FRAME_PACE_MS, lastSeenHm = '') {
    return this.coordinator.consumeNextLiveFrame(now, frameIntervalMs, lastSeenHm);
  }

  /**
   * @param {unknown} rtspStreamProp - Current rtspStream property value from eufy-security-ws.
   * @returns {boolean}
   */
  shouldEnableRtspProperty(rtspStreamProp) {
    return this.coordinator.shouldEnableRtspProperty(rtspStreamProp);
  }

  /**
   * @param {unknown} rtspStreamProp - Current rtspStream property value from eufy-security-ws.
   * @returns {boolean}
   */
  shouldDisableRtspProperty(rtspStreamProp) {
    return this.coordinator.shouldDisableRtspProperty(rtspStreamProp);
  }

  /** @returns {Readonly<{ shouldStopRtsp: boolean, shouldDisableRtspProp: boolean, shouldRestartP2p: boolean }>} */
  evaluateUnexpectedRtspStart() {
    return this.coordinator.evaluateUnexpectedRtspStart();
  }

  /** Marks an unexpected hardware RTSP start as handled for the current window. */
  markUnexpectedRtspStarted() {
    this.coordinator.markUnexpectedRtspStarted();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Required idle grace duration in milliseconds.
   * @returns {boolean}
   */
  canTurnOffStuckIdleLight(now = Date.now(), idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    return this.coordinator.canTurnOffStuckIdleLight(now, idleGraceMs);
  }

  /** @param {boolean} inFlight - In-flight state. */
  setTurningOffStuckLight(inFlight) {
    this.radioGuard.setTurningOffStuckLight(inFlight);
  }

  /** Clears the cached spotlight state once a stuck-spotlight `light=false` command succeeds. */
  confirmStuckSpotlightTurnedOff() {
    this.telemetry.clearLightOn();
  }

  /**
   * AT-10 boundary adapter combining `canTurnOffStuckIdleLight` and `confirmStuckSpotlightTurnedOff`.
   * Internal `src/` callers use `canTurnOffStuckIdleLight` first and commit `confirmStuckSpotlightTurnedOff` after RPC.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Required idle grace duration in milliseconds.
   * @returns {boolean}
   */
  shouldTurnOffStuckIdleLight(now = Date.now(), idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    if (!this.canTurnOffStuckIdleLight(now, idleGraceMs)) return false;
    this.confirmStuckSpotlightTurnedOff();
    return true;
  }

  /**
   * @param {Camera} otherCam - Camera waiting to start a P2P stream.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} windowMs - Maximum RTSP wake handshake window in milliseconds.
   * @returns {boolean}
   */
  isWakingRtspOnStation(otherCam, now, windowMs) {
    const waking =
      this.isActiveRtspSession() && !this.session.hasGotVideo() && now - this.session.getStartedAt() < windowMs;
    return Boolean(this !== otherCam && waking && this.getStationKey() === otherCam.getStationKey());
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  canStartStartupProbe(allCams, now) {
    return this.coordinator.canStartStartupProbe(allCams, now);
  }

  /** @returns {import("./status-card").CardLayout} */
  getCardLayout() {
    return this.card.getLayout();
  }

  /** @returns {{ boxX: number, boxY: number, boxW: number, boxH: number }|null} */
  getCardBounds() {
    return this.card.getBounds();
  }

  /** @returns {string} */
  computeMaskPolygon() {
    return this.card.computeMaskPolygon();
  }

  /**
   * @param {string} lowerToken - Lowercase raw token.
   * @param {string} slugToken - Slugified alphanumeric token.
   * @param {(str: string) => string} slugifyFn - Slug normalizer helper.
   * @returns {boolean}
   */
  matchesTargetToken(lowerToken, slugToken, slugifyFn) {
    return CameraSummaries.matchesCameraToken(
      {name: this.name, serial: this.serial, title: this.title},
      {lowerToken, slugToken, slugifyFn}
    );
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  prepareSigUsr1BackfillTest(now = Date.now()) {
    this.backfill.prepareSigUsr1Test(now);
    if (!this.session.isActive()) this.hardwareTriggers.clearAll();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldStopForSigUsr1Test(now = Date.now()) {
    return Boolean(this.usesP2pSlot() && !this.isInMotion(now));
  }

  /** @returns {boolean} */
  shouldClearQueueForSigUsr1Test() {
    return Boolean(!this.session.isActive() && !this.isRtspCapable());
  }

  /** @returns {string} */
  formatStartupSummary() {
    return this.coordinator.formatStartupSummary();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [retryCooldownMs] - Cooldown after a failed download attempt in ms.
   * @returns {boolean}
   */
  isReadyForBackfillDownload(now = Date.now(), retryCooldownMs = undefined) {
    return this.backfill.isReadyForDownload(now, this.session.isActive(), retryCooldownMs);
  }

  /** @returns {boolean} */
  needsLatestInfoBackfillQuery() {
    return this.backfill.needsLatestInfoQuery();
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ delayMs: number, retryCooldownMs?: number }} optsOrDelayMs - Delay options or `delayMs` number.
   * @returns {boolean}
   */
  canStartBackfillDownloadNow(allCams, now, optsOrDelayMs) {
    const {delayMs, retryCooldownMs} = WakeAdapters.normalizeCanStartDownloadOpts(optsOrDelayMs, arguments);
    return Boolean(
      this.isReadyForBackfillDownload(now, retryCooldownMs) && this.isStationIdleForBackfill(allCams, now, delayMs)
    );
  }

  /**
   * @param {Camera[]} allCams - All configured Camera instances.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ minEventAgeMs: number, queryCooldownMs: number, delayMs: number }} optsOrMinAge
   *   - Query timing options or legacy `minEventAgeMs`.
   * @returns {boolean}
   */
  canQueryBackfillNow(allCams, now, optsOrMinAge) {
    const {minEventAgeMs, queryCooldownMs, delayMs} = WakeAdapters.normalizeCanQueryOpts(optsOrMinAge, arguments);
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
   * @param {string} closedMode - Stream mode that just ended.
   * @returns {boolean}
   */
  shouldClearStationQueryCooldownAfterStop(closedMode) {
    return this.backfill.shouldClearStationQueryCooldown(closedMode);
  }

  /** @returns {number} */
  getBackfillPriority() {
    return this.backfill.getPriority();
  }

  /**
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {string}
   */
  resolveHomeBaseStationSerial(allCams = []) {
    return this.coordinator.resolveHomeBaseStationSerial(allCams);
  }

  /**
   * @param {Camera[]} [allCams=[]] - All configured Camera instances.
   * @returns {string}
   */
  resolveStationBackfillKey(allCams = []) {
    return this.resolveHomeBaseStationSerial(allCams) || this.getStationKey();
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
   * @param {string} [stationSerial=''] - Station serial from a station event.
   * @returns {boolean}
   */
  isOnStation(stationSerial = '') {
    return this.coordinator.isOnStation(stationSerial);
  }

  /** @returns {boolean} */
  hasConnectedViewers() {
    return this.viewerSet.hasAny();
  }

  /** @param {unknown} eventId - Created Frigate event ID. */
  recordCreatedFrigateEvent(eventId) {
    this.eventFiling.recordCreatedId(eventId);
  }

  /** @returns {string} */
  getEventPerson() {
    return this.eventFiling.getPerson();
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
    return this.coordinator.evaluateFrigateEventsActivity(events, now, recentTailMs);
  }

  /**
   * @param {unknown} rawDuration - Optional explicit duration (seconds) from request body/query.
   * @param {number} [minSecs] - Minimum allowed wake duration in seconds.
   * @returns {number}
   */
  resolveApiWakeDurationSecs(rawDuration, minSecs = undefined) {
    return this.coordinator.resolveApiWakeDurationSecs(rawDuration, minSecs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  beginRtspWakeSession(now = Date.now()) {
    return this.coordinator.beginRtspWakeSession(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {string} [stationKey=this.getStationKey()] - Station serial identifier.
   * @returns {ReturnType<CameraCoordinator['beginP2pWakeSession']>}
   */
  beginP2pWakeSession(now = Date.now(), stationKey = this.getStationKey()) {
    return this.coordinator.beginP2pWakeSession(now, stationKey);
  }

  /**
   * @param {Camera} candidateCam - Camera requesting the station P2P slot.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isUrgentBackfillProtectedFrom(candidateCam, now = Date.now()) {
    return this.isBackfillPlayback() ? !candidateCam.isInMotion(now) : false;
  }

  /**
   * @param {Camera} activeCam - Camera currently occupying the station P2P slot.
   * @param {boolean} [preemptEnabled=PREEMPT_EVENT_STREAMS] - Whether event stream preemption is enabled.
   */
  expireBlockedMotionHold(activeCam, preemptEnabled = PREEMPT_EVENT_STREAMS) {
    this.coordinator.expireBlockedMotionHold(activeCam.session, preemptEnabled);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markRtspAttemptStart(now = Date.now()) {
    return this.session.markRtspAttemptStart(now);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markRtspStartCommandSent(now = Date.now()) {
    this.session.markRtspStartCommandSent(now);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  markRtspStartCommandSettled(now = Date.now()) {
    this.session.markRtspStartCommandSettled(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [echoGraceMs] - Post-RPC echo grace window in milliseconds.
   * @returns {boolean}
   */
  isLikelyRtspRpcEcho(now = Date.now(), echoGraceMs = undefined) {
    return this.session.isLikelyRtspRpcEcho(now, echoGraceMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [windowMs] - Recency window in milliseconds.
   * @returns {boolean}
   */
  hasRecentRtspStartAttempt(now = Date.now(), windowMs = undefined) {
    return this.session.hasRecentRtspStartAttempt(now, windowMs);
  }

  /** @returns {boolean} */
  isFirstWakeAttempt() {
    return this.session.isFirstWakeAttempt();
  }

  /**
   * @param {number} [checkNow=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markEarlySleep(checkNow = Date.now()) {
    return this.session.markEarlySleep(checkNow);
  }

  /** @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds. */
  confirmFrigateObjectDetected(now = Date.now()) {
    this.frigateActivity.confirmObjectDetected(now);
    this.cancelBackfillIfLiveConfirmed(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getLiveDurationSecs(now = Date.now()) {
    return this.session.getLiveDurationSecs(now);
  }

  /** @param {boolean} [createEvent=false] - Whether a synthetic Frigate event is being created. */
  recordApiWakeTriggered(createEvent = false) {
    if (createEvent) this.session.setMotionClearedAt(0);
  }

  /** @returns {boolean} */
  hasPendingApiWakeTimer() {
    return this.wake.hasPendingApiTimer();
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
    return this.coordinator.expirePendingBackfillIfNeeded(now, minEventAgeMs, () =>
      this.coordinator.promoteDeferredWakeIfReady((req, t) => this.applyWakeRequest(req, t), now)
    );
  }

  /**
   * @param {import('./camera/backfill-state').MatchedBackfillClip} clip - Matched HomeBase clip descriptor.
   * @param {boolean|number} isTestOrNow - Legacy `_isTest` boolean or `now` epoch ms.
   * @param {number} [maybeNow] - Current epoch timestamp in milliseconds.
   */
  beginBackfillDownload(clip, isTestOrNow, maybeNow = undefined) {
    this.coordinator.beginBackfillDownload(
      clip,
      typeof isTestOrNow === 'number' ? isTestOrNow : (maybeNow ?? Date.now())
    );
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {ReturnType<CameraCoordinator['startNextBackfillDownload']>}
   */
  startNextBackfillDownload(now = Date.now()) {
    return this.coordinator.startNextBackfillDownload(now);
  }

  /**
   * @param {string} stationSn - Target HomeBase station serial number.
   * @param {{ attempts: number, maxAttempts: number, reason: string }} queryState - Query attempt summary.
   * @returns {string}
   */
  formatBackfillQueryAttemptLog(stationSn, queryState) {
    return CameraSummaries.formatBackfillQueryAttemptLog(stationSn, queryState);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [maxAttempts] - Maximum allowed query attempts.
   * @returns {ReturnType<CameraCoordinator['beginBackfillDatabaseQuery']>}
   */
  beginBackfillDatabaseQuery(now = Date.now(), maxAttempts = undefined) {
    return this.coordinator.beginBackfillDatabaseQuery(now, maxAttempts, () =>
      this.coordinator.promoteDeferredWakeIfReady((req, t) => this.applyWakeRequest(req, t), now)
    );
  }

  /** @returns {boolean} */
  canBeginP2pStart() {
    return this.session.canBeginP2pStart();
  }

  /** @returns {number} */
  beginP2pStartAttempt() {
    return this.session.beginP2pStartAttempt();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {boolean} [updateStartAt=true] - Whether to set lastStartAt = now.
   */
  markP2pStreamReady(now = Date.now(), updateStartAt = true) {
    this.session.markP2pStreamReady(now, updateStartAt);
  }

  /** Marks the camera's P2P stream as not ready to ingest packets. */
  markP2pStreamNotReady() {
    this.session.markP2pStreamNotReady();
  }

  /**
   * @param {number} sessionId - Session identifier of the failed attempt.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [backoffMs] - Backoff offset in milliseconds.
   */
  applyFailedStartBackoff(sessionId, now = Date.now(), backoffMs = undefined) {
    this.session.applyFailedStartBackoff(sessionId, now, backoffMs);
  }

  /** @param {number} sessionId - Session identifier of the completed start attempt. */
  finishP2pStartAttempt(sessionId) {
    this.session.finishP2pStartAttempt(sessionId);
  }

  /**
   * @param {Promise<unknown>} promise - In-flight start promise.
   * @returns {Promise<unknown>}
   */
  setStartPromise(promise) {
    return this.session.setStartPromise(promise);
  }

  /**
   * @param {string} [clearReason='station_disconnected'] - Reason for clearing viewer queue.
   * @returns {boolean}
   */
  handleStationDisconnected(clearReason = 'station_disconnected') {
    return this.coordinator.handleStationDisconnected(() => this.clearViewerQueue(clearReason));
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minCleanVideoMs=COORD_DEFAULTS.MIN_CLEAN_VIDEO_MS] - Minimum clean event video duration in ms.
   * @returns {ReturnType<CameraCoordinator['evaluateExternalLivestreamStop']>}
   */
  evaluateExternalLivestreamStop(now = Date.now(), minCleanVideoMs = COORD_DEFAULTS.MIN_CLEAN_VIDEO_MS) {
    return this.coordinator.evaluateExternalLivestreamStop(now, minCleanVideoMs);
  }

  /** @param {'clean_end'|'interrupted'|'expired'|'inactive'} action - Outcome from `evaluateExternalLivestreamStop`. */
  commitExternalLivestreamStop(action) {
    this.session.commitExternalStop(action);
  }

  /**
   * @param {string} eventName - Eufy event property name.
   * @returns {Readonly<{ hasPending: boolean, isInfo: boolean, logMsg: string }>}
   */
  evaluateBackfillAfterMotionCleared(eventName) {
    return this.backfill.evaluateAfterMotionCleared(eventName);
  }

  /** Resets motionClearedAt and cancels any startup snapshot probe when a new motion trigger arrives. */
  prepareForMotionTrigger() {
    this.session.setMotionClearedAt(0);
    this.cancelStartupProbe();
  }

  /** @returns {boolean} */
  hasDecodedFrame() {
    return this.coordinator.hasDecodedFrame();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} timeoutMs - Timeout threshold in milliseconds.
   * @param {number} [quietSince=this.getQuietSinceTimestamp()] - Timestamp of last video packet or start attempt.
   * @returns {boolean}
   */
  hasDownloadTimedOut(now, timeoutMs, quietSince = this.getQuietSinceTimestamp()) {
    return !this.hasDecodedFrame() ? now - quietSince > timeoutMs : false;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  expireMaxDurationHold(now = Date.now()) {
    return this.session.expireMaxDurationHold(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  getViewMaxDurationReason(now = Date.now()) {
    return this.session.getViewMaxDurationReason(now);
  }

  /** @returns {number} */
  getQuietSinceTimestamp() {
    return this.session.getQuietSince();
  }

  /** Resets motion and viewer hold timers plus pending wake queues prior to graceful bridge shutdown. */
  prepareForShutdown() {
    this.coordinator.prepareForShutdown();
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
   * @returns {boolean}
   */
  hasRegisteredViewer(viewerId) {
    return this.viewerSet.has(viewerId);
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
    return this.coordinator.promoteStartupProbeToViewerWake();
  }

  /** @returns {Readonly<{ name: string, state: string }>} */
  getEventLogScope() {
    return Object.freeze({name: this.name, state: this.eventFiling.getState()});
  }

  /**
   * @param {number} delayMs - Dispatch coalesce delay in milliseconds.
   * @param {() => void} onDispatch - Dispatch callback.
   * @returns {ReturnType<typeof setTimeout>|null}
   */
  scheduleFrigateEventDispatch(delayMs, onDispatch) {
    return this.eventFiling.scheduleDispatch(delayMs, onDispatch);
  }

  /** @param {ReturnType<typeof setTimeout>|null} timer - Node.js Timeout handle. */
  setFrigateEventTimer(timer) {
    this.eventFiling.setTimer(timer);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ requiredDelayMs: number, freshFrameMs: number, recentFallbackMs: number }} optsOrDelayMs
   *   - Snapshot timing options or legacy `requiredDelayMs`.
   * @returns {boolean}
   */
  shouldWaitForEventSnapshot(now, optsOrDelayMs) {
    const opts = WakeAdapters.normalizeSnapshotReadyOpts(optsOrDelayMs, arguments);
    return Boolean(!this.eventFiling.isTestEvent() && !this.isReadyForEventSnapshot(now, opts));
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
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} stallMs - Stall threshold in milliseconds.
   * @returns {boolean}
   */
  resetStalledRtspWakeIfNeeded(now, stallMs) {
    return this.session.resetStalledRtspWake(now, stallMs);
  }

  /**
   * @param {'extended'|'scheduled'|'waking'|'backfill'|'offline'} status - Resulting wake status.
   * @param {number} durationMs - Effective hold duration in milliseconds.
   * @param {number} delayMs - Scheduled pacing delay in milliseconds.
   * @returns {{ camera: string, title: string, status: string, mode: string, hold_secs: number, delay_ms: number }}
   */
  toApiWakeResponse(status, durationMs, delayMs) {
    return this.coordinator.toApiWakeResponse(this.getDisplayTitle(), status, {durationMs, delayMs});
  }

  /**
   * @param {'offline'|'unavailable'|'unsupported'} status - Non-wake status code.
   * @param {string} [error] - Human-readable reason explaining why wake did not proceed.
   * @returns {ReturnType<CameraCoordinator['toApiWakeErrorResponse']>}
   */
  toApiWakeErrorResponse(status, error = undefined) {
    return this.coordinator.toApiWakeErrorResponse(this.getDisplayTitle(), status, error);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|Record<string, number>} [optsOrIdleMs={}] - Completion thresholds or legacy `idleCompleteMs`.
   * @returns {boolean}
   */
  isDownloadComplete(now, optsOrIdleMs = {}) {
    return this.coordinator.isDownloadComplete(
      now,
      WakeAdapters.normalizeDownloadCompleteOpts(optsOrIdleMs, arguments)
    );
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markDownloadFinished(now) {
    return this.coordinator.markDownloadFinished(now);
  }

  /**
   * @param {number} bufferedCount - Total buffered decoded frames and pending video packets remaining.
   * @param {number} [fps=LIVE_FPS] - Playback frame rate in frames per second.
   * @returns {string}
   */
  formatBackfillTransferCompleteLog(bufferedCount, fps = LIVE_FPS) {
    return this.coordinator.formatBackfillTransferCompleteLog(bufferedCount, fps);
  }

  /**
   * @param {number} sessionId - Session identifier of the exited decoder.
   * @param {number|null} exitCode - Process exit code.
   * @returns {boolean}
   */
  shouldLogUnexpectedDecoderExit(sessionId, exitCode) {
    return (
      this.isCurrentSession(sessionId) && !(this.isBackfillPlayback() && this.backfill.isFinished() && exitCode === 0)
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
   * @param {number|{ stallPreemptMs: number, preemptEnabled?: boolean }} optsOrStallMs
   *   - Preemption options or legacy `stallPreemptMs`.
   * @returns {boolean}
   */
  canPreempt(cur, now, optsOrStallMs) {
    return this.coordinator.canPreempt(
      cur.session,
      {now, curInMotion: cur.isInMotion(now), curScore: cur.getEffectivePriority(now)},
      WakeAdapters.normalizePreemptOpts(optsOrStallMs, arguments, PREEMPT_EVENT_STREAMS)
    );
  }

  /**
   * @param {Camera} cur - Preempted camera.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  resolvePreemptInitiator(cur, now = Date.now()) {
    return CameraSummaries.resolveCameraPreemptInitiator(this, cur, now);
  }

  /**
   * @param {Camera} a - First candidate camera.
   * @param {Camera} b - Second candidate camera.
   * @returns {number}
   */
  static compareWanting(a, b) {
    return CameraCoordinator.compareWanting(
      {motion: a.isInMotion(), prio: a.getEffectivePriority(), session: a.session},
      {motion: b.isInMotion(), prio: b.getEffectivePriority(), session: b.session}
    );
  }

  /**
   * @param {Camera} a - First candidate camera.
   * @param {Camera} b - Second candidate camera.
   * @returns {number}
   */
  static compareBackfillPriority(a, b) {
    const prioDiff = b.getBackfillPriority() - a.getBackfillPriority();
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

  /** @returns {boolean} */
  hasValidSnapshotFrame() {
    return this.frames.hasValidSnapshotFrame();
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
    return this.coordinator.consumeAudioChunk(chunkBytes, silenceBuf);
  }

  /** @returns {Buffer} */
  acquireDecoderReadBuffer() {
    return this.frames.acquireDecoderReadBuffer();
  }

  /**
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @returns {Buffer}
   */
  acquireNextLiveFrameSlot(rawBuf) {
    return this.frames.acquireNextLiveFrameSlot(rawBuf);
  }

  /**
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @returns {Buffer}
   */
  acquireDownloadFrameBuffer(rawBuf) {
    return this.frames.acquireDownloadFrameBuffer(rawBuf);
  }

  /**
   * @param {Uint8Array} liveFrame - Frame buffer assigned to current frame.
   * @param {Uint8Array} [snapshotCopy=liveFrame] - Independent Buffer copy assigned to lastFrame.
   * @param {number|{ now?: number, lastSeenHm?: string, cancelBackfillMs?: number }} [nowOrOpts]
   *   - Options object or epoch timestamp in milliseconds.
   */
  recordDecodedFrame(liveFrame, snapshotCopy = liveFrame, nowOrOpts = undefined) {
    const opts = WakeAdapters.normalizeRecordFrameOpts(nowOrOpts, arguments, this.getSustainedLiveVideoCutoffMs());
    this.markDecoderDecoding();
    this.coordinator.recordDecodedFrame(liveFrame, snapshotCopy, opts);
  }

  /**
   * @param {Uint8Array} frameCopy - Independent Buffer copy of the decoded frame.
   * @param {number} maxBufferFrames - Maximum frames to hold in downloadFrames.
   * @returns {boolean}
   */
  bufferDownloadFrame(frameCopy, maxBufferFrames) {
    return this.coordinator.bufferDownloadFrame(frameCopy, maxBufferFrames, () => this.pauseDecoderStdout());
  }

  /** @returns {string} */
  markDecoderDecoding() {
    return this.session.markDecoderDecoding();
  }

  /** @returns {string} */
  pauseDecoderStdout() {
    return this.session.pauseDecoderStdout();
  }

  /**
   * @param {Uint8Array} packetBuf - Raw compressed H.264/H.265 packet.
   * @param {boolean} [audioEnabled] - Whether audio pipe draining is enabled.
   * @returns {boolean}
   */
  enqueueOrWriteVideoPacket(packetBuf, audioEnabled = undefined) {
    return this.session.enqueueOrWriteVideoPacket(packetBuf, audioEnabled);
  }

  /**
   * @param {Uint8Array} packetBuf - Raw compressed AAC packet.
   * @param {boolean} [audioEnabled] - Whether audio is enabled.
   * @returns {boolean}
   */
  enqueueOrWriteAudioPacket(packetBuf, audioEnabled = undefined) {
    return this.session.enqueueOrWriteAudioPacket(packetBuf, audioEnabled);
  }

  /**
   * @param {boolean} [audioEnabled] - Whether audio pipe draining is enabled.
   * @param {boolean} [fromPipeDrain=false] - Whether invoked from a decoder input pipe drain event.
   */
  drainPendingDecoderInput(audioEnabled = undefined, fromPipeDrain = false) {
    this.session.drainPendingDecoderInput(audioEnabled, fromPipeDrain);
  }

  /** @param {boolean} [audioEnabled] - Whether audio pipe is enabled. */
  markDecoderInputEnded(audioEnabled = undefined) {
    this.session.markDecoderInputEnded(audioEnabled);
  }

  /** Resumes the FFmpeg decoder stdout stream if paused for backfill backpressure. */
  resumeDecoderStdout() {
    this.session.resumeDecoderStdout();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs=DEFAULT_LIVE_FRAME_PACE_MS] - Minimum interval between download frames.
   * @param {string|boolean} [lastSeenHm=''] - Formatted HH:MM timestamp string, or `true` to format lazily.
   * @returns {Uint8Array|null}
   */
  consumeNextDownloadFrame(now, frameIntervalMs = DEFAULT_LIVE_FRAME_PACE_MS, lastSeenHm = '') {
    return this.coordinator.consumeNextDownloadFrame(now, frameIntervalMs, lastSeenHm);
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
   * @param {unknown} proc - Candidate ChildProcess or test double.
   * @returns {boolean}
   */
  static canSignalProcess(proc) {
    return FramePipeline.canSignalProcess(proc);
  }

  /** Terminates the persistent FFmpeg encoder process on bridge shutdown. */
  stopEncoderProcess() {
    this.clearOfflineSeedTimer();
    this.frames.stopEncoderProcess();
  }

  /** @returns {boolean} */
  hasEncoderProcess() {
    return this.frames.hasEncoderProcess();
  }

  /** @returns {boolean} */
  hasWritableEncoderStdin() {
    return this.frames.hasWritableEncoderStdin();
  }

  /** @returns {boolean} */
  isEncoderStdinBackpressured() {
    return this.frames.isEncoderStdinBackpressured();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [timeoutMs=DEFAULT_ENCODER_WEDGED_TIMEOUT_MS] - Wedged timeout threshold in ms.
   * @returns {boolean}
   */
  isEncoderWedged(now = Date.now(), timeoutMs = DEFAULT_ENCODER_WEDGED_TIMEOUT_MS) {
    return this.frames.isEncoderWedged(now, timeoutMs);
  }

  /** Force-kills a wedged FFmpeg encoder process with SIGKILL. */
  killWedgedEncoder() {
    this.frames.killWedgedEncoder();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [freshFrameMaxAgeMs=CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS] - Maximum age of a live frame.
   * @returns {{ frame: Uint8Array, isLive: boolean }}
   */
  selectEncoderFrame(now = Date.now(), freshFrameMaxAgeMs = CameraSummaries.DEFAULT_FRESH_FRAME_MAX_AGE_MS) {
    return this.coordinator.selectEncoderFrame(now, freshFrameMaxAgeMs);
  }

  /**
   * @param {Uint8Array|null} frame - Selected source frame buffer.
   * @returns {boolean}
   */
  hasEncoderSourceChanged(frame) {
    return this.frames.hasEncoderSourceChanged(frame);
  }

  /**
   * @param {number|boolean} nowOrIsLive - Current epoch timestamp in ms (or legacy `isLive` boolean).
   * @param {Record<string, unknown>|boolean} [optsOrStateChanged] - Frame write options or legacy `stateChanged`.
   * @returns {boolean}
   */
  shouldWriteEncoderFrame(nowOrIsLive, optsOrStateChanged = undefined) {
    const {now, opts} = WakeAdapters.normalizeShouldWriteOpts(nowOrIsLive, optsOrStateChanged, arguments);
    return this.frames.shouldWriteEncoderFrame(now, opts, this.isBackfillPlayback());
  }

  /**
   * @param {Uint8Array} outFrame - Frame buffer to write to stdin (with optional live card overlay).
   * @param {Uint8Array} rawFrame - Underlying source frame buffer for change tracking.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  writeEncoderVideoFrame(outFrame, rawFrame, now = Date.now()) {
    this.frames.writeVideoFrame(outFrame, rawFrame, now);
  }

  /**
   * @param {number} chunkBytes - Audio chunk size in bytes.
   * @param {Uint8Array} silenceBuf - Pre-allocated silence buffer.
   */
  writeEncoderAudioTick(chunkBytes, silenceBuf) {
    this.frames.writeAudioTick(() => this.consumeAudioChunk(chunkBytes, silenceBuf));
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [frameIntervalMs=DEFAULT_LIVE_FRAME_PACE_MS] - Minimum interval between frames in ms.
   * @returns {boolean}
   */
  shouldDrainEncoderOnReady(now = Date.now(), frameIntervalMs = DEFAULT_LIVE_FRAME_PACE_MS) {
    return Boolean(
      this.frames.isFrameNew() ||
      this.canAdvanceDownloadFrame(now, frameIntervalMs) ||
      this.frames.canAdvanceLiveFrame(now, frameIntervalMs, this.isActiveLiveSession())
    );
  }

  /**
   * @param {string} globalHwaccel - Global hardware acceleration mode from config.
   * @returns {string}
   */
  resolveActiveHwaccel(globalHwaccel) {
    return this.frames.resolveActiveHwaccel(globalHwaccel);
  }

  /** Disables hardware acceleration on this camera after a hardware encoder failure. */
  disableHwaccel() {
    this.frames.disableHwaccel();
  }

  /**
   * @param {unknown} enc - Exiting FFmpeg encoder process.
   * @returns {boolean}
   */
  detachEncoderIfMatch(enc) {
    return this.frames.detachEncoderIfMatch(enc);
  }

  /** @returns {boolean} */
  hasDecoderProcess() {
    return this.session.hasDecoderProcess();
  }

  /**
   * @param {unknown} dec - Exiting FFmpeg decoder process.
   * @param {boolean} [clearSpawnedAt=false] - Whether to reset decSpawnedAt = 0.
   * @returns {boolean}
   */
  detachDecoderIfMatch(dec, clearSpawnedAt = false) {
    return this.session.detachDecoderIfMatch(dec, clearSpawnedAt);
  }

  /**
   * @param {unknown} dec - Exiting FFmpeg decoder process.
   * @returns {boolean}
   */
  shouldDeferDecoderDetachOnExit(dec) {
    return this.session.shouldDeferDecoderDetachOnExit(dec);
  }

  /** @returns {boolean} */
  shouldResumePausedDecoderOnExit() {
    return Boolean(this.session.isDecoderStdoutPaused() && this.backfill.isBelowLowWatermark());
  }

  /** @returns {'S'|'FB'|'B'|'L'} */
  getFrameMarker() {
    return this.coordinator.getFrameMarker();
  }

  /** Clears any pending RTSP decoder retry timer on this camera. */
  clearRtspRetryTimer() {
    this.session.clearRtspRetryTimer();
  }

  /**
   * @param {number} delayMs - Delay before retry in milliseconds.
   * @param {() => void} onRetry - Callback invoked when the retry timer fires.
   */
  scheduleRtspDecoderRetry(delayMs, onRetry) {
    this.session.scheduleRtspDecoderRetry(delayMs, onRetry);
  }

  /** @returns {ReturnType<CameraCoordinator['prepareCardRenderContext']>} */
  prepareCardRenderContext() {
    return this.coordinator.prepareCardRenderContext((titleText) =>
      this.buildDebugHud(Date.now(), {frameMarker: FRAME_STAGE_MARKERS.SNAPSHOT, statusTitle: titleText})
    );
  }

  /**
   * @param {{ asleep: Uint8Array, waking?: Uint8Array|null, busy?: Uint8Array|null }} rendered - Rendered card buffers.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [burstMs=SHORT_KEYFRAME_BURST_MS] - Keyframe burst duration in milliseconds.
   */
  commitRenderedCards(rendered, now = Date.now(), burstMs = SHORT_KEYFRAME_BURST_MS) {
    this.coordinator.commitRenderedCards(rendered, now, burstMs);
  }

  /** @returns {boolean} */
  shouldOverlayCardOnLive() {
    return this.card.shouldOverlayOnLive();
  }

  /** @returns {boolean} */
  hasDynamicDebugCard() {
    return this.card.hasDynamicOverlay();
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {{ frameMarker?: string|null, statusTitle?: string|null }} [opts] - Optional left-rail overrides.
   * @returns {import("./camera/debug-hud").DebugHudModel}
   */
  buildDebugHud(now = Date.now(), opts = undefined) {
    return CameraSummaries.buildDebugHudFromCamera(this, this.coordinator, opts ? {now, opts} : now);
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
    return this.coordinator.prepareLiveCardOverlay(baseCanvas);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, isRewakeResume: boolean, elapsedSec: string }}
   */
  markRtspFrameReceived(now) {
    return this.coordinator.markRtspFrameReceived(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, elapsedSec: string }}
   */
  markP2pVideoPacketReceived(now) {
    return this.coordinator.markP2pVideoPacketReceived(now);
  }

  /**
   * @param {string} codec - Incoming video codec string.
   * @returns {boolean}
   */
  hasCodecChanged(codec) {
    return this.session.hasCodecChanged(codec);
  }

  /**
   * @param {string} codec - Video codec name.
   * @param {number} width - Video width in pixels.
   * @param {number} height - Video height in pixels.
   */
  updateStreamFormat(codec, width, height) {
    this.session.updateStreamFormat(codec, width, height);
  }

  /**
   * @param {import('./camera/stream-session').DecoderProcessLike|null} dec - Spawned FFmpeg ChildProcess.
   * @param {number} [spawnedAt=0] - Spawn timestamp in milliseconds.
   */
  attachDecoder(dec, spawnedAt = 0) {
    this.session.attachDecoder(dec, spawnedAt);
  }

  /** @returns {import('./camera/stream-session').DecoderProcessLike|null} */
  detachDecoder() {
    return this.coordinator.detachDecoder();
  }

  /**
   * @param {unknown} stationSn - Unwrapped stationSerialNumber property.
   * @param {unknown} rtspUrlProp - Unwrapped rtspStreamUrl property.
   * @param {unknown} [rtspStreamProp] - Unwrapped rtspStream boolean property.
   * @returns {boolean}
   */
  updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp = undefined) {
    return this.coordinator.updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  getFrigateEventState(now = Date.now()) {
    return this.eventFiling.peekEffectiveState(now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  advanceFrigateEventCooldown(now = Date.now()) {
    return this.eventFiling.refresh(now);
  }

  /** @returns {number} */
  getFrigateEventWaitId() {
    return this.eventFiling.getWaitId();
  }

  /**
   * @param {number} waitId - Frigate event wait token captured when queued.
   * @returns {boolean}
   */
  isFrigateSnapshotWaitActive(waitId) {
    return this.eventFiling.isSnapshotWaitActive(waitId);
  }

  /**
   * @param {number} [waitId=this.eventFiling.getWaitId()] - Expected Frigate event wait token.
   * @returns {boolean}
   */
  beginFrigateSnapshotWait(waitId = this.eventFiling.getWaitId()) {
    return this.eventFiling.beginSnapshotWait(waitId);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps=LIVE_FPS] - Output playback frame rate.
   * @param {number} [marginMs] - Minimum extension margin in milliseconds.
   * @returns {boolean}
   */
  shouldExtendFrigateEvent(now = Date.now(), liveFps = LIVE_FPS, marginMs = undefined) {
    return this.coordinator.shouldExtendFrigateEvent(now, liveFps, marginMs);
  }

  /**
   * @param {string} label - Resolved Frigate event label.
   * @param {string} [personName=''] - Recognized person name.
   * @param {number} [now=Date.now()] - Epoch timestamp in milliseconds.
   * @returns {ReturnType<import('./camera/frigate-event-filing').FrigateEventFiling['request']>}
   */
  tryUpgradeOrQueueFrigateEvent(label, personName = '', now = Date.now()) {
    return this.eventFiling.request({label, personName, now, shouldExtend: () => this.shouldExtendFrigateEvent(now)});
  }

  /**
   * @param {number} [liveFps=LIVE_FPS] - Output playback frame rate.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getEffectiveEventDurationSecs(liveFps = LIVE_FPS, now = Date.now()) {
    return this.coordinator.getEffectiveEventDurationSecs(liveFps, now);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps=LIVE_FPS] - Output playback frame rate for backfill duration scaling.
   * @returns {ReturnType<import('./camera/frigate-event-filing').FrigateEventFiling['complete']>}
   */
  completeFrigateEventFiling(now = Date.now(), liveFps = LIVE_FPS) {
    return this.eventFiling.complete(now, this.getEffectiveEventDurationSecs(liveFps, now));
  }

  /**
   * @param {number} waitId - Wait token of the failed filing attempt.
   * @param {string} [reason='event filing failed'] - Diagnostic rollback reason.
   * @returns {boolean}
   */
  rollbackFrigateEventFiling(waitId, reason = 'event filing failed') {
    return this.eventFiling.rollback(waitId, reason);
  }

  /**
   * @param {string|number} id - Consumer identifier from go2rtc.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  registerNewViewer(id, now = Date.now()) {
    this.viewerSet.register(id);
    this.triggerKeyframeBurst(now, SHORT_KEYFRAME_BURST_MS);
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
   * @param {number} [minExtendMs=COORD_DEFAULTS.MIN_EXTEND_MS] - Minimum hold extension in milliseconds.
   * @param {boolean} [capAtFullHold=true] - Whether to cap the new hold at now + baseHoldMs.
   * @returns {Readonly<{ extended: boolean, extendMs: number, holdSecs: number }>}
   */
  extendActiveHold(now, minExtendMs = COORD_DEFAULTS.MIN_EXTEND_MS, capAtFullHold = true) {
    return this.coordinator.extendActiveHold(now, minExtendMs, capAtFullHold);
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
   * @param {string|Record<string, unknown>} specOrReason - Motion trigger spec object or legacy `reason` string.
   * @returns {{ shouldLog: boolean, isDebug: boolean, message: string }}
   */
  applyMotionTrigger(now, specOrReason) {
    return this.coordinator.applyMotionTrigger(now, WakeAdapters.normalizeMotionTriggerSpec(specOrReason, arguments));
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string|Record<string, unknown>} specOrReason - Viewer trigger spec object or legacy `reason` string.
   * @returns {{ shouldLog: boolean, isDebug: boolean, message: string }}
   */
  applyViewTrigger(now, specOrReason) {
    return this.coordinator.applyViewTrigger(this, now, WakeAdapters.normalizeViewTriggerSpec(specOrReason, arguments));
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
    return this.coordinator.hasActiveHardwareTriggers(now, maxAgeMs);
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  shouldRewakeRtspOnDrop(now = Date.now()) {
    return this.coordinator.shouldRewakeRtspOnDrop(now);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minHoldMs] - Minimum hold window required to complete RTSP re-wake.
   * @returns {number}
   */
  beginRtspRewake(now, minHoldMs = undefined) {
    return this.coordinator.beginRtspRewake(now, minHoldMs);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|Record<string, unknown>} [optsOrQuietSince={}] - RTSP health options or legacy `quietSince`.
   * @returns {{ action: 'none'|'retry'|'timeout'|'dropped', killStalledDec: boolean, logMsg: string }}
   */
  evaluateRtspHealth(now, optsOrQuietSince = {}) {
    return this.session.evaluateRtspHealth(now, WakeAdapters.normalizeRtspHealthOpts(optsOrQuietSince, arguments));
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|Record<string, unknown>} [optsOrQuietSince={}] - P2P health options or legacy `quietSince`.
   * @returns {{ action: 'none'|'retry'|'timeout'|'expired', logMsg: string }}
   */
  evaluateP2pHealth(now, optsOrQuietSince = {}) {
    return this.coordinator.evaluateP2pHealth(now, WakeAdapters.normalizeP2pHealthOpts(optsOrQuietSince, arguments));
  }

  /**
   * @param {string} eventName - Eufy trigger event name.
   * @param {boolean} isStart - True for state=true start, false for state=false clear.
   * @param {string|{ personName?: string, now?: number }} [optsOrPerson={}] - Trigger dedup options or `personName`.
   * @returns {boolean}
   */
  isDuplicateTriggerEvent(eventName, isStart, optsOrPerson = {}) {
    const opts = WakeAdapters.normalizeDuplicateTriggerOpts(optsOrPerson, arguments);
    return this.coordinator.isDuplicateTriggerEvent(eventName, isStart, opts);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{ settleMs?: number, minVideoMs?: number, eventName?: string }} [optsOrSettleMs={}]
   *   - Clear options or legacy `settleMs`.
   * @returns {number|null}
   */
  recordMotionCleared(now, optsOrSettleMs = {}) {
    return this.coordinator.recordMotionCleared(
      now,
      WakeAdapters.normalizeMotionClearedOpts(optsOrSettleMs, arguments)
    );
  }

  /** @returns {boolean} */
  isBackfillRecordingCleared() {
    return this.backfill.isRecordingCleared();
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string} reason - Trigger reason supplied by the API wake request.
   * @param {number|{evPriority?: number, defaultEvent?: string}} [evPriorityOrOpts=DEFAULT_EVENT_PRIORITY]
   *   - Priority boost score or options object.
   * @returns {boolean}
   */
  queueOrUpgradeApiWakeBackfill(now, reason, evPriorityOrOpts = DEFAULT_EVENT_PRIORITY) {
    return this.coordinator.queueOrUpgradeApiWakeBackfill(now, reason, evPriorityOrOpts);
  }

  /**
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {string|Record<string, unknown>} specOrEventName - Event backfill spec or legacy `eventName` string.
   */
  queueEventBackfill(now, specOrEventName) {
    this.coordinator.queueEventBackfill(now, WakeAdapters.normalizeQueueEventSpec(specOrEventName, arguments));
  }

  /** Clears any scheduled /api/wake pacing timer and pending options on this camera. */
  clearApiWakeTimer() {
    this.wake.clearApiTimer();
  }

  /** @returns {boolean} */
  hasBackfillDownloadsEnabled() {
    return this.capabilities.supportsBackfill;
  }

  /** @param {string} url - Candidate RTSP URL string. */
  setRtspUrl(url) {
    this.coordinator.setRtspUrl(url);
  }

  /** @param {boolean} supported - True when native RTSP is supported. */
  setRtspSupported(supported) {
    this.coordinator.setRtspSupported(supported);
  }

  /** @param {boolean} checked - Verification state. */
  setRtspPropertyChecked(checked) {
    this.coordinator.setRtspPropertyChecked(checked);
  }

  /** @returns {boolean} */
  requiresStartupSnapshot() {
    return this.coordinator.requiresStartupSnapshot();
  }

  /** @returns {Uint8Array} */
  getAsleepCardBuffer() {
    return this.card.getAsleepBuffer();
  }

  /** @returns {Uint8Array|null} */
  getBusyCardBuffer() {
    return this.card.getBusyBuffer();
  }

  /** @param {boolean} suppressed - Suppression flag. */
  setLiveCardSuppressed(suppressed) {
    this.card.setLiveCardSuppressed(suppressed);
  }

  /** @returns {Record<string, boolean>} */
  getTelemetryConfig() {
    return this.telemetry.getConfig();
  }

  /** @returns {boolean} */
  hasQualityChecked() {
    return this.telemetry.hasQualityChecked();
  }

  /** @returns {boolean} */
  hasPowerConservationEnabled() {
    return this.capabilities.supportsPowerSync;
  }

  /** @returns {string} */
  getStoredSessionState() {
    return this.sessionLifecycle.getState();
  }

  /** @param {number} sleptAt - Epoch timestamp in milliseconds. */
  setSleptAt(sleptAt) {
    this.sessionLifecycle.markSlept(sleptAt);
  }

  /** @param {boolean} active - Active flag. */
  setSessionActive(active) {
    this.session.setActive(active);
  }

  /** @param {string} mode - Stream mode identifier. */
  setActiveMode(mode) {
    this.session.setMode(mode);
  }

  /** @returns {boolean} */
  isP2pReady() {
    return this.session.isP2pReady();
  }

  /** @returns {number} */
  getSessionStartedAt() {
    return this.session.getStartedAt();
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastStartAt(ts) {
    this.session.setLastStartAt(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastStoppedAt(ts) {
    this.session.setLastStoppedAt(ts);
  }

  /** @param {boolean} gotVideo - Video received flag. */
  setGotVideo(gotVideo) {
    this.session.setGotVideo(gotVideo);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setFirstVideoAt(ts) {
    this.session.setFirstVideoAt(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setFirstFrameAt(ts) {
    this.session.setFirstFrameAt(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastVideoAt(ts) {
    this.session.setLastVideoAt(ts);
  }

  /** @param {string} reason - Session wake reason. */
  setReason(reason) {
    this.session.setReason(reason);
  }

  /** @returns {string} */
  getWakeInitiator() {
    return this.session.getInitiator();
  }

  /** @returns {number} */
  getMotionUntil() {
    return this.session.getMotionUntil();
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setMotionUntil(ts) {
    this.session.setMotionUntil(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastMotionAt(ts) {
    this.session.setLastMotionAt(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setMotionClearedAt(ts) {
    this.session.setMotionClearedAt(ts);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setViewUntil(ts) {
    this.session.setViewUntil(ts);
  }

  /** @returns {boolean} */
  isEventActive() {
    return this.coordinator.isEventActive();
  }

  /** @param {boolean} active - Event active flag. */
  setEventActive(active) {
    this.coordinator.setEventActive(active);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastWedgedRadioStopAt(ts) {
    this.radioGuard.setLastWedgedRadioStopAt(ts);
  }

  /** Clears all tracked go2rtc viewer consumer IDs on this camera. */
  clearViewerIds() {
    this.viewerSet.clearAll();
  }

  /** @param {string} eventName - Raw or normalized Eufy event name. */
  addActiveTriggerEvent(eventName) {
    this.hardwareTriggers.addActive(eventName);
  }

  /** Clears all active Eufy hardware trigger events from the trigger ledger. */
  clearActiveTriggerEvents() {
    this.hardwareTriggers.clearAll();
  }

  /** @returns {ReturnType<typeof setTimeout>|null} */
  getFrigateEventTimer() {
    return this.eventFiling.getTimer();
  }

  /** @param {string} label - Frigate event label. */
  setFrigateEventLabel(label) {
    this.eventFiling.setLabel(label);
  }

  /** @param {string} person - Recognized person name. */
  setFrigateEventPerson(person) {
    this.eventFiling.setPerson(person);
  }

  /** @param {boolean} isNew - Pending frame flag. */
  setFrameNew(isNew) {
    this.frames.setFrameNew(isNew);
  }

  /** @param {number} ts - Epoch timestamp in milliseconds. */
  setLastWriteAt(ts) {
    this.frames.setLastWriteAt(ts);
  }

  /** @returns {import("./backfill-job").BackfillJob|null} */
  getPendingBackfillJob() {
    return this.backfill.getPendingJob();
  }

  /** @param {import("./backfill-job").BackfillJob|null} job - Pending BackfillJob or null. */
  setPendingBackfillJob(job) {
    this.backfill.setPendingJob(job);
  }

  /** @returns {import("./backfill-job").BackfillJob|null} */
  getQueuedBackfillJob() {
    return this.backfill.getQueuedJob();
  }

  /** @returns {import("./camera/backfill-state").MatchedBackfillClip|null} */
  getBackfillClip() {
    return this.backfill.getNextClip();
  }

  /**
   * @param {string} storagePath - HomeBase .zxvideo storage path.
   * @returns {boolean}
   */
  hasDownloadedClipPath(storagePath) {
    return this.backfill.hasDownloadedPath(storagePath);
  }

  /** @returns {Uint8Array[]} */
  getBufferedDownloadFrames() {
    return this.backfill.getBufferedFrames();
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
