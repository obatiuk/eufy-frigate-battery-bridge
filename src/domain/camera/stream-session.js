// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Active streaming session state of one camera: monotonic session id and mode, duration caps,
 * direct rtsp_url passive probe rules, RTSP and P2P health watchdogs, and composed HoldWindow and DecoderLink.
 */
'use strict';

const {AUDIO, STREAM_MODES, stripRtspUrlFragment} = require('../../infra/config');
const {ManagedTimer} = require('../../infra/timers');
const {SESSION_STATES, DECODER_STATES} = require('./states');
const {DecoderLink} = require('./decoder-link');
const {HoldWindow} = require('./hold-window');

const sessionAttempt = require('./session-attempt');
const {
  MS_PER_SECOND,
  DEFAULT_RTSP_MID_STALL_MS,
  DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS,
  DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS,
  DEFAULT_RTSP_HANDSHAKE_MIN_MS,
  DEFAULT_RTSP_DEC_STALL_MS,
  RTSP_DIRECT_INITIATORS,
  SessionAttempt,
} = require('./session-attempt');

const MS_PER_MINUTE = 60000;

const INITIAL_IDLE_SESSION_SUMMARY = Object.freeze({
  id: 0,
  active_mode: null,
  initiator: null,
  reason: null,
  got_video: false,
  video_codec: null,
  resolution: null,
  uptime_secs: null,
  hold_remaining_secs: null,
  last_video_ago_secs: null,
  decoder_running: false,
  decoder_state: DECODER_STATES.DETACHED,
  restarts: 0,
  dropped_frames: 0,
  queued_live_frames: 0,
  queued_download_frames: 0,
});

const DEFAULT_RTSP_RETRY_MS = 10000;
const RTSP_REWAKE_FAST_RETRY_MS = 3000;
const RTSP_REWAKE_FAST_RETRY_FAILURES = 3;
const DEFAULT_RTSP_MAX_RETRIES = 5;
const DEFAULT_RTSP_TIMEOUT_MS = 25000;
const DEFAULT_RTSP_DIRECT_MID_STALL_MS = 15000;
const DEFAULT_RTSP_DIRECT_TIMEOUT_MS = 8000;
const DEFAULT_MIN_RTSP_REWAKE_HOLD_MS = 10000;

const DEFAULT_P2P_INITIAL_RETRY_MS = 5500;
const DEFAULT_P2P_SUBSEQUENT_RETRY_MS = 8000;
const DEFAULT_P2P_MAX_RETRIES = 3;
const DEFAULT_FAILED_START_BACKOFF_MS = 5000;

const DEFAULT_MID_STREAM_GRACE_MS = 3000;

const RTSP_DIRECT_STREAM_REASON = 'rtsp direct stream';
const RTSP_DIRECT_VIEWER_INITIATOR = 'viewer';
const RTSP_DIRECT_VIEWER_REASON = 'live view opened';
const STEADY_RTSP_FRAME = Object.freeze({isFirstVideo: false, isRewakeResume: false, elapsedSec: '0.0'});
const STEADY_P2P_PACKET = Object.freeze({isFirstVideo: false, elapsedSec: '0.0'});

/** @typedef {import('./decoder-link').DecoderProcessLike} DecoderProcessLike */

/**
 * Owns per-session streaming timestamps, hold windows, direct RTSP probe rules, health watchdogs, and DecoderLink.
 */
class StreamSession {
  /**
   * @param {{
   *   directRtsp?: boolean,
   *   timers: {
   *     holdMs: number,
   *     lowBatHoldMs?: number,
   *     maxMs: number,
   *     viewMaxMs: number,
   *     lingerMs?: number,
   *     earlySleepMs?: number,
   *     letEufyDecideEnd?: boolean,
   *   },
   *   shouldLetEufyDecideEnd?: () => boolean,
   *   onDecoderTransition?: (prev: string, next: string, reason: string) => void,
   *   onDecoderRefused?: (prev: string, next: string, reason: string) => void,
   * }} opts - Static camera session options and decoder transition logger callbacks.
   */
  constructor(opts) {
    this.directRtsp = Boolean(opts.directRtsp);
    this.timers = opts.timers;
    this.shouldLetEufyDecideEnd =
      typeof opts.shouldLetEufyDecideEnd === 'function'
        ? opts.shouldLetEufyDecideEnd
        : () => Boolean(this.timers.letEufyDecideEnd);

    this.id = 0;
    this.active = false;
    /** @type {string} */
    this.mode = '';
    this.starting = false;
    /** @type {Promise<unknown>|null} */
    this.startPromise = null;
    this.p2pReady = false;
    this.rtspRewaking = false;
    this.rtspRewakeStartedAt = 0;
    this.rewakeHandshakeFailures = 0;
    /** @type {string} */
    this.noAudioRtspUrl = '';
    this.rtspStartRpcInFlight = false;
    this.lastRtspStartRpcSettledAt = 0;
    /** @type {ManagedTimer} */
    this.rtspRetryTimer = new ManagedTimer();
    this.startedAt = 0;
    this.lastStartAt = 0;
    this.lastStoppedAt = 0;
    this.lastEndedHadVideo = false;
    this.gotVideo = false;
    this.firstVideoAt = 0;
    this.firstFrameAt = 0;
    this.lastVideoAt = 0;
    this.stableVideoSince = 0;
    this.maxSustainedVideoMs = 0;
    this.restarts = 0;
    this.rewakeCount = 0;
    this.droppedFrames = 0;
    this.heardFromDevice = false;
    this.reason = '';
    this.initiator = '';
    this.runtimeExtended = false;

    this.apiWakeHoldUntil = 0;
    this.apiWakeTriggeredAt = 0;

    this.videoWidth = 0;
    this.videoHeight = 0;
    this.videoCodec = '';
    /** @type {HoldWindow} */
    this.hold = new HoldWindow(this);
    /** @type {DecoderLink} */
    this.decoder = new DecoderLink(this, {
      onTransition: opts.onDecoderTransition,
      onRefused: opts.onDecoderRefused,
    });
  }

  /**
   * Returns true when an FFmpeg stderr line reports RTSP 404 Not Found (camera reachable in standby).
   *
   * @param {string} [lastLine=''] - Last stderr line or failure reason from FFmpeg.
   * @returns {boolean}
   */
  static isStandby404(lastLine = '') {
    return sessionAttempt.isStandby404(lastLine);
  }

  /**
   * Returns true if the session is active in sessionId (and optional mode).
   *
   * @param {number} sessionId - Expected session identifier.
   * @param {string} [mode=''] - Optional expected stream mode.
   * @returns {boolean}
   */
  isCurrent(sessionId, mode = '') {
    return Boolean(this.active && this.id === sessionId && (!mode || this.mode === mode));
  }

  /**
   * Returns true if the session is holding the station P2P network channel (P2P live, or DOWNLOAD before transfer end).
   *
   * @param {boolean} downloadFinished - Whether HomeBase clip transfer has completed.
   * @returns {boolean}
   */
  isOccupyingP2pChannel(downloadFinished) {
    return sessionAttempt.isOccupyingP2pChannel(this, downloadFinished);
  }

  /**
   * Returns true if the session is active in RTSP mode.
   *
   * @returns {boolean}
   */
  isActiveRtsp() {
    return Boolean(this.active && this.mode === STREAM_MODES.RTSP);
  }

  /**
   * Returns true if the session is active in a live (non-download) mode.
   *
   * @returns {boolean}
   */
  isActiveLive() {
    return Boolean(this.active && this.mode !== STREAM_MODES.DOWNLOAD);
  }

  /**
   * Returns true if the session is active in HomeBase clip backfill download mode.
   *
   * @returns {boolean}
   */
  isBackfillPlayback() {
    return Boolean(this.active && this.mode === STREAM_MODES.DOWNLOAD);
  }

  /**
   * Returns true once an RTSP session has decoded video and is not mid re-wake.
   *
   * @returns {boolean}
   */
  isEstablishedRtsp() {
    return Boolean(this.gotVideo && !this.rtspRewaking);
  }

  /**
   * Returns true when the session is actively streaming decoded video (excluding stalled RTSP re-wakes).
   *
   * @returns {boolean}
   */
  hasActiveVideoFlow() {
    return this.active && this.gotVideo ? !this.rtspRewaking : false;
  }

  /**
   * Returns true if this active session achieved at least `minDurationMs` of continuous decoded
   * video delivery (without multi-second stalls), regardless of current frame freshness (used on
   * drop evaluation to distinguish healthy long-lived streams from short flaps).
   *
   * @param {number} [minDurationMs=DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS] - Required sustained video duration in ms.
   * @returns {boolean}
   */
  hasSustainedVideo(minDurationMs = undefined) {
    return sessionAttempt.hasSustainedVideo(this, minDurationMs);
  }

  /**
   * Returns true while this active session is actively delivering continuous decoded video spanning
   * at least `minDurationMs` with a fresh frame within `maxFrameAgeMs` of `now` (used to clear
   * direct-RTSP link instability or offline state only while frames are flowing).
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minDurationMs] - Required continuous video run in ms.
   * @param {number} [maxFrameAgeMs] - Max elapsed ms since last frame.
   * @returns {boolean}
   */
  hasActiveSustainedVideo(now, minDurationMs = undefined, maxFrameAgeMs = undefined) {
    const useDefaults =
      (minDurationMs === undefined || minDurationMs === DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS) &&
      (maxFrameAgeMs === undefined || maxFrameAgeMs === DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS);
    return sessionAttempt.hasActiveSustainedVideo(this, now, useDefaults ? undefined : {minDurationMs, maxFrameAgeMs});
  }

  /**
   * Returns true if the session is active and not already executing a start_livestream RPC.
   *
   * @returns {boolean}
   */
  canBeginP2pStart() {
    return Boolean(this.active && !this.starting);
  }

  /**
   * Returns true when incoming P2P/download A/V packets may be ingested.
   *
   * @returns {boolean}
   */
  canIngestP2pPacket() {
    return Boolean(this.active && this.p2pReady);
  }

  /**
   * Returns true when an incoming `'rtsp livestream started'` event arrives while `start_rtsp_livestream`
   * is in flight or within the immediate HomeBase RPC acknowledgement echo window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [echoGraceMs=DEFAULT_RTSP_RPC_ECHO_GRACE_MS] - Post-RPC echo grace window in ms.
   * @returns {boolean}
   */
  isLikelyRtspRpcEcho(now, echoGraceMs = undefined) {
    return sessionAttempt.isLikelyRtspRpcEcho(this, now, echoGraceMs);
  }

  /**
   * Returns true if an RTSP start attempt was recorded within windowMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [windowMs] - Recency window in milliseconds.
   * @returns {boolean}
   */
  hasRecentRtspStartAttempt(now, windowMs = undefined) {
    return sessionAttempt.hasRecentRtspStartAttempt(this, now, windowMs);
  }

  /**
   * Returns true if no wake retries have occurred yet in this session.
   *
   * @returns {boolean}
   */
  isFirstWakeAttempt() {
    return this.restarts === 0;
  }

  /**
   * Returns true if video was already received and a subsequent start event arrived after graceMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [graceMs=DEFAULT_MID_STREAM_GRACE_MS] - Grace window in milliseconds.
   * @returns {boolean}
   */
  isMidStreamRetrigger(now, graceMs = DEFAULT_MID_STREAM_GRACE_MS) {
    return this.gotVideo && !this.rtspRewaking ? now - (this.lastStartAt || 0) > graceMs : false;
  }

  /**
   * Returns true if now is within an active motion hold window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isInMotion(now) {
    return now < this.hold.getMotionUntil();
  }

  /**
   * Returns true if the session is active with an unexpired viewer hold.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isActivelyViewing(now) {
    return Boolean(this.active && now < this.hold.getViewUntil());
  }

  /**
   * Returns true if the session is active in live motion mode with no active viewer hold.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isMotionOnlyActive(now) {
    return Boolean(this.isActiveLive() && this.isInMotion(now) && now >= this.hold.getViewUntil());
  }

  /**
   * Returns true if an active live session's motion and view hold timers have expired.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasExpiredLiveHold(now) {
    return Boolean(!this.directRtsp && this.isActiveLive() && now >= this.hold.wantUntil());
  }

  /**
   * Returns true if an active live stream has reached the hard max_secs limit.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasReachedMaxDuration(now) {
    return !this.directRtsp && this.isActiveLive() ? now - this.startedAt >= this.timers.maxMs : false;
  }

  /**
   * Returns true if a viewer-only live stream has reached the view_max_secs limit.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasReachedViewMaxDuration(now) {
    return Boolean(
      !this.directRtsp &&
      this.isActiveLive() &&
      !this.isInMotion(now) &&
      now - Math.max(this.startedAt, this.hold.getMotionUntil()) >= this.timers.viewMaxMs
    );
  }

  /**
   * Returns true if the camera is running a passive background RTSP direct probe before Frame 0 decodes.
   *
   * @returns {boolean}
   */
  isPassiveRtspDirectProbe() {
    return sessionAttempt.isPassiveRtspDirectProbe(this);
  }

  /**
   * Returns true if an idle direct-rtsp_url session should start pulling now.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} hasRtspUrl - Whether a non-empty rtspUrl is configured.
   * @param {number} [intervalMs] - Optional explicit minimum interval between probes in ms.
   * @returns {boolean}
   */
  shouldStartRtspDirect(now, hasRtspUrl, intervalMs = undefined) {
    if (!hasRtspUrl) {
      return false;
    }
    return sessionAttempt.shouldStartRtspDirect(this, now, intervalMs);
  }

  /**
   * Returns true if a decoder process is currently attached.
   *
   * @returns {boolean}
   */
  hasDecoderProcess() {
    return this.decoder.hasProcess();
  }

  /**
   * Returns true if incoming stream dimensions differ from the current session dimensions.
   *
   * @param {number} width - Incoming packet width.
   * @param {number} height - Incoming packet height.
   * @returns {boolean}
   */
  hasResolutionChanged(width, height) {
    return Boolean(
      (width && this.videoWidth && width !== this.videoWidth) ||
      (height && this.videoHeight && height !== this.videoHeight)
    );
  }

  /**
   * Returns true if an active decoder is running and the incoming stream codec changed.
   *
   * @param {string} codec - Incoming video codec string.
   * @returns {boolean}
   */
  hasCodecChanged(codec) {
    return Boolean(this.decoder.hasProcess() && this.videoCodec && codec !== this.videoCodec);
  }

  /**
   * Returns true when RTSP audio decoding is enabled for `rtspUrl` (defaulting to global `AUDIO` unless
   * `rtspUrl` previously failed pre-video with no audio stream).
   *
   * @param {string} rtspUrl - Candidate RTSP URL.
   * @param {boolean} [audioEnabled=AUDIO] - Global or caller audio enablement flag.
   * @returns {boolean}
   */
  hasRtspAudioForUrl(rtspUrl, audioEnabled = AUDIO) {
    return sessionAttempt.hasRtspAudioForUrl(this, rtspUrl, audioEnabled);
  }

  /**
   * Returns true when a live or backfill session is currently active.
   *
   * @returns {boolean}
   */
  isActive() {
    return Boolean(this.active);
  }

  /**
   * Returns true once the P2P livestream channel has reported ready.
   *
   * @returns {boolean}
   */
  isP2pReady() {
    return Boolean(this.p2pReady);
  }

  /**
   * Returns true while an RTSP session is performing a mid-session re-wake.
   *
   * @returns {boolean}
   */
  isRtspRewaking() {
    return Boolean(this.rtspRewaking);
  }

  /**
   * Returns true once video data has been received in the active session.
   *
   * @returns {boolean}
   */
  hasGotVideo() {
    return Boolean(this.gotVideo);
  }

  /**
   * Returns true once any device event or packet arrived during the active session.
   *
   * @returns {boolean}
   */
  hasHeardFromDevice() {
    return Boolean(this.heardFromDevice);
  }

  /**
   * Returns true when the current session's hold window was extended mid-stream.
   *
   * @returns {boolean}
   */
  isRuntimeExtended() {
    return Boolean(this.runtimeExtended);
  }

  /**
   * Returns true when motion has not cleared since the latest motion trigger.
   *
   * @returns {boolean}
   */
  hasActiveMotionUnclear() {
    return this.hold.getMotionClearedAt() <= this.hold.getLastMotionAt();
  }

  /**
   * Returns true when Eufy reported motion cleared after the latest motion trigger.
   *
   * @returns {boolean}
   */
  hasMotionClearedSinceLast() {
    return this.hold.getMotionClearedAt() > this.hold.getLastMotionAt();
  }

  /**
   * Returns true when an active session holds an unexpired `/api/wake` (`create_event: true`) motion hold
   * that has not been superseded by a subsequent Eufy motion-clear event.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActiveApiWakeMotionHold(now) {
    return this.active && this.apiWakeHoldUntil > 0 && now < this.apiWakeHoldUntil && now < this.hold.getMotionUntil()
      ? !(this.hold.getMotionClearedAt() > this.apiWakeTriggeredAt)
      : false;
  }

  /**
   * Returns true when an active RTSP stream drops within `thresholdMs` of wake, first video, or re-wake start.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [thresholdMs=DEFAULT_RAPID_RTSP_DROP_MS] - Rapid drop threshold in milliseconds.
   * @returns {boolean}
   */
  isRapidRtspDrop(now, thresholdMs = undefined) {
    return sessionAttempt.isRapidRtspDrop(this, now, thresholdMs);
  }

  /**
   * Returns the composed motion and viewer hold timing sub-model.
   *
   * @returns {HoldWindow}
   */
  getHold() {
    return this.hold;
  }

  /**
   * Returns the composed per-session decoder backpressure and packet pipe sub-model.
   *
   * @returns {DecoderLink}
   */
  getDecoder() {
    return this.decoder;
  }

  /**
   * Marks that the current session's hold window was extended mid-stream.
   */
  markRuntimeExtended() {
    this.runtimeExtended = true;
  }

  /**
   * Records an external `/api/wake` (`create_event: true`) motion hold window on this session.
   *
   * @param {number} targetUntil - Target hold expiry timestamp in milliseconds.
   * @param {number} now - Trigger timestamp in milliseconds.
   */
  recordApiWakeMotionHold(targetUntil, now) {
    this.apiWakeHoldUntil = Math.max(this.apiWakeHoldUntil, targetUntil);
    this.apiWakeTriggeredAt = now;
  }

  /**
   * Initializes active session counters for mode and returns the target SESSION_STATES state.
   *
   * @param {'rtsp'|'p2p'|'download'} mode - Active stream mode.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} [p2pReady=true] - Whether incoming P2P packets may be ingested immediately.
   * @returns {string} Initial SESSION_STATES state for this mode.
   */
  begin(mode, now, p2pReady = true) {
    this.active = true;
    this.heardFromDevice = false;
    this.mode = mode;
    this.id++;
    this.p2pReady = p2pReady;
    this.startedAt = now;
    this.lastStartAt = now;
    this.gotVideo = false;
    this.runtimeExtended = false;
    this.rtspRewaking = false;
    this.rtspRewakeStartedAt = 0;
    this.rewakeHandshakeFailures = 0;
    this.rtspStartRpcInFlight = false;
    this.lastRtspStartRpcSettledAt = 0;
    this.restarts = 0;
    this.rewakeCount = 0;
    this.droppedFrames = 0;
    this.lastVideoAt = 0;
    this.stableVideoSince = 0;
    this.maxSustainedVideoMs = 0;
    this.decoder.resetPipeState();
    switch (mode) {
      case STREAM_MODES.RTSP:
        return SESSION_STATES.WAKING_RTSP;
      case STREAM_MODES.DOWNLOAD:
        return SESSION_STATES.HANDSHAKING_BACKFILL;
      default:
        return SESSION_STATES.WAKING_P2P;
    }
  }

  /**
   * Resets active session flags and advances the session id when a stream ends.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean|undefined} hadVideo - Whether decoded video was received (false clears gotVideo).
   */
  end(now, hadVideo = undefined) {
    this.active = false;
    this.mode = '';
    this.heardFromDevice = false;
    this.decoder.resetForSessionEnd();
    this.starting = false;
    this.startPromise = null;
    this.lastEndedHadVideo = Boolean(hadVideo === undefined ? this.gotVideo : hadVideo);
    if (hadVideo === false) {
      this.gotVideo = false;
    }
    this.runtimeExtended = false;
    this.hold.setMotionUntil(0);
    this.p2pReady = false;
    this.rtspRewaking = false;
    this.rtspRewakeStartedAt = 0;
    this.rewakeHandshakeFailures = 0;
    this.rewakeCount = 0;
    this.rtspStartRpcInFlight = false;
    this.lastRtspStartRpcSettledAt = 0;
    this.hold.recordMotionCleared(0);
    this.apiWakeHoldUntil = 0;
    this.apiWakeTriggeredAt = 0;
    this.lastStartAt = 0;
    this.id++;
    this.lastStoppedAt = now;
  }

  /**
   * Captures an immutable SessionAttempt token bound to the current session id and expected mode.
   *
   * @param {string} [mode=''] - Optional expected stream mode ('rtsp', 'p2p', 'download', or '').
   * @param {string} [stationSerial=''] - Optional resolved HomeBase station serial for this wake attempt.
   * @returns {SessionAttempt}
   */
  captureAttempt(mode = '', stationSerial = '') {
    return new SessionAttempt({
      id: this.id,
      mode,
      stationSerial,
      isCurrentFn: (id, expectedMode) => this.isCurrent(id, expectedMode),
    });
  }

  /**
   * Returns true if the session is active in a non-RTSP mode (P2P or DOWNLOAD).
   *
   * @returns {boolean}
   */
  usesP2pSlot() {
    return Boolean(this.active && this.mode !== STREAM_MODES.RTSP);
  }

  /**
   * Records that the camera emitted a property update or livestream event during the active session.
   */
  markDeviceHeard() {
    if (this.active) {
      this.heardFromDevice = true;
    }
  }

  /**
   * Marks a P2P start_livestream RPC attempt in flight and returns the session id.
   *
   * @returns {number}
   */
  beginP2pStartAttempt() {
    this.starting = true;
    return this.id;
  }

  /**
   * Clears the P2P starting flag when sessionId still matches the current session.
   *
   * @param {number} sessionId - Session identifier of the completed start attempt.
   */
  finishP2pStartAttempt(sessionId) {
    if (this.id === sessionId) {
      this.starting = false;
    }
  }

  /**
   * Marks the P2P stream ready to ingest packets and optionally updates lastStartAt.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} [updateStartAt=true] - Whether to update lastStartAt.
   */
  markP2pStreamReady(now, updateStartAt = true) {
    this.p2pReady = true;
    if (updateStartAt) {
      this.lastStartAt = now;
    }
  }

  /**
   * Marks the P2P stream not ready to ingest packets.
   */
  markP2pStreamNotReady() {
    this.p2pReady = false;
  }

  /**
   * Applies a backoff offset to lastStartAt after a failed start_livestream RPC if sessionId is still active.
   *
   * @param {number} sessionId - Session identifier of the failed attempt.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [backoffMs=DEFAULT_FAILED_START_BACKOFF_MS] - Backoff offset in milliseconds.
   */
  applyFailedStartBackoff(sessionId, now, backoffMs = DEFAULT_FAILED_START_BACKOFF_MS) {
    if (this.isCurrent(sessionId)) {
      this.lastStartAt = now - backoffMs;
    }
  }

  /**
   * Stores and returns the in-flight start_livestream Promise.
   *
   * @param {Promise<unknown>} promise - In-flight start promise.
   * @returns {Promise<unknown>}
   */
  setStartPromise(promise) {
    this.startPromise = promise;
    return promise;
  }

  /**
   * Records the start of an RTSP connection/wake attempt and returns the current session id.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markRtspAttemptStart(now) {
    this.lastStartAt = now;
    return this.id;
  }

  /**
   * Marks that a `device.start_rtsp_livestream` RPC is being dispatched to HomeBase.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  markRtspStartCommandSent(now) {
    this.rtspStartRpcInFlight = true;
    this.lastStartAt = now;
  }

  /**
   * Marks that a `device.start_rtsp_livestream` RPC has settled on HomeBase.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  markRtspStartCommandSettled(now) {
    this.rtspStartRpcInFlight = false;
    this.lastRtspStartRpcSettledAt = now;
    this.lastStartAt = now;
  }

  /**
   * Resets RTSP wake timestamps and retry count if an unstarted RTSP wake stalled past stallMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} stallMs - Stall threshold in milliseconds.
   * @returns {boolean} True if reset.
   */
  resetStalledRtspWake(now, stallMs) {
    if (this.mode === STREAM_MODES.RTSP && !this.gotVideo && now - this.startedAt > stallMs) {
      this.startedAt = now;
      this.lastStartAt = now;
      this.restarts = 0;
      this.rewakeHandshakeFailures = 0;
      return true;
    }
    return false;
  }

  /**
   * Clears any pending RTSP decoder retry timer.
   */
  clearRtspRetryTimer() {
    this.rtspRetryTimer.clear();
  }

  /**
   * Schedules an RTSP decoder retry timer after delayMs, replacing any pending timer.
   *
   * @param {number} delayMs - Delay before retry in milliseconds.
   * @param {() => void} onRetry - Callback invoked when the retry timer fires.
   */
  scheduleRtspDecoderRetry(delayMs, onRetry) {
    this.rtspRetryTimer.after(delayMs, onRetry);
  }

  /**
   * Updates session timing state when a decoded RTSP frame arrives and returns transition metadata.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {{ isFirstVideo: boolean, isRewakeResume: boolean, elapsedSec: string }}
   */
  markRtspFrameReceived(now) {
    const prevVideoAt = this.lastVideoAt;
    this.lastVideoAt = now;
    this.rewakeHandshakeFailures = 0;
    if (!this.firstFrameAt) {
      this.firstFrameAt = now;
    }
    if (!this.gotVideo) {
      this.gotVideo = true;
      this.firstVideoAt = now;
      this.stableVideoSince = now;
      this.maxSustainedVideoMs = 0;
      this.rtspRewaking = false;
      this.restarts = 0;
      return {
        isFirstVideo: true,
        isRewakeResume: false,
        elapsedSec: ((now - this.startedAt) / MS_PER_SECOND).toFixed(1),
      };
    }
    this._recordContinuousVideoProgress(now, prevVideoAt);
    if (this.rtspRewaking) {
      this.rtspRewaking = false;
      this.restarts = 0;
      const refAt = this.rtspRewakeStartedAt || this.lastStartAt || now;
      return {
        isFirstVideo: false,
        isRewakeResume: true,
        elapsedSec: ((now - refAt) / MS_PER_SECOND).toFixed(1),
      };
    }
    return STEADY_RTSP_FRAME;
  }

  /**
   * Updates session timing state when an incoming P2P video packet is ingested.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{ isFirstVideo: boolean, elapsedSec: string }>}
   */
  markP2pVideoPacketReceived(now) {
    const prevVideoAt = this.lastVideoAt;
    this.lastVideoAt = now;
    if (!this.gotVideo) {
      this.gotVideo = true;
      this.firstVideoAt = now;
      this.stableVideoSince = now;
      this.maxSustainedVideoMs = 0;
      return {isFirstVideo: true, elapsedSec: ((now - this.startedAt) / MS_PER_SECOND).toFixed(1)};
    }
    this._recordContinuousVideoProgress(now, prevVideoAt);
    return STEADY_P2P_PACKET;
  }

  /**
   * Returns the latest timestamp between lastVideoAt and lastStartAt for watchdog checks.
   *
   * @returns {number}
   */
  getQuietSince() {
    return Math.max(this.lastVideoAt, this.lastStartAt);
  }

  /**
   * Returns elapsed live duration in seconds since startedAt.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getLiveDurationSecs(now) {
    return this.startedAt ? Math.round((now - this.startedAt) / MS_PER_SECOND) : 0;
  }

  /**
   * Clears motionUntil and returns the stop reason when max_secs is reached, or empty string otherwise.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  expireMaxDurationHold(now) {
    if (!this.hasReachedMaxDuration(now)) {
      return '';
    }
    this.hold.setMotionUntil(0);
    return 'reached max_secs limit (' + Math.round(this.timers.maxMs / MS_PER_MINUTE) + 'm)';
  }

  /**
   * Returns the formatted stop reason when view_max_secs is reached, or empty string otherwise.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  getViewMaxDurationReason(now) {
    if (!this.hasReachedViewMaxDuration(now)) {
      return '';
    }
    return 'reached view_max_secs limit (' + Math.round(this.timers.viewMaxMs / MS_PER_MINUTE) + 'm)';
  }

  /**
   * Marks the motion hold as ended at checkNow for early sleep and returns elapsed quiet seconds.
   *
   * @param {number} checkNow - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  markEarlySleep(checkNow) {
    const quietSecs = Math.round((checkNow - this.hold.getLastMotionAt()) / MS_PER_SECOND);
    this.hold.setMotionUntil(checkNow);
    return quietSecs;
  }

  /**
   * Prepares session state for an immediate mid-session RTSP re-wake and returns remaining hold seconds.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   minHoldMs?: number,
   *   canExtendHold?: boolean,
   *   baseHoldMs: number,
   * }} opts - Re-wake hold parameters.
   * @returns {{ remainingSecs: number, extended: boolean }}
   */
  prepareRtspRewake(now, opts) {
    const minHoldMs = opts.minHoldMs ?? DEFAULT_MIN_RTSP_REWAKE_HOLD_MS;
    this.rtspRewaking = true;
    this.rtspRewakeStartedAt = now;
    this.rewakeHandshakeFailures = 0;
    this.rtspStartRpcInFlight = false;
    this.lastRtspStartRpcSettledAt = 0;
    this.heardFromDevice = false;
    this.restarts = 0;
    this.rewakeCount++;
    this.lastStartAt = now;
    let extended = false;
    if (opts.canExtendHold) {
      const ext = this.hold.extendActiveHold(now, {
        baseHoldMs: opts.baseHoldMs,
        hasActiveTriggers: true,
        markRuntimeExtended: false,
      });
      extended = ext.extended;
    }
    const viewUntil = this.hold.getViewUntil();
    if (viewUntil > now && viewUntil - now < minHoldMs) {
      this.hold.setViewUntil(now + minHoldMs);
    }
    const motionUntil = this.hold.getMotionUntil();
    if (motionUntil > now && motionUntil - now < minHoldMs) {
      this.hold.setMotionUntil(now + minHoldMs);
    }
    return {
      remainingSecs: Math.round((this.hold.wantUntil() - now) / MS_PER_SECOND),
      extended,
    };
  }

  /**
   * Promotes an in-flight passive direct-RTSP background probe into an explicit viewer session without
   * restarting an already-spawned FFmpeg RTSP pull decoder.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} lingerMs - Viewer hold duration in milliseconds.
   * @returns {boolean} True if an active passive probe was promoted.
   */
  promotePassiveProbeToViewer(now, lingerMs) {
    if (!this.isPassiveRtspDirectProbe()) {
      return false;
    }
    this.initiator = RTSP_DIRECT_VIEWER_INITIATOR;
    this.reason = RTSP_DIRECT_VIEWER_REASON;
    this.hold.setViewSince(now);
    this.hold.extendViewUntil(now + lingerMs);
    return true;
  }

  /**
   * Sets direct-RTSP passive probe reason and initiator metadata before starting a probe session.
   */
  markRtspDirectProbeMeta() {
    this.reason = RTSP_DIRECT_STREAM_REASON;
    this.initiator = RTSP_DIRECT_INITIATORS.PROBE;
  }

  /**
   * Evaluates stop reason, initiator, and service-health log output when a direct-rtsp_url stream or probe exits.
   *
   * @param {number|null} code - FFmpeg exit code or null on timeout/stall.
   * @param {string} reasonText - Exit stderr line or timeout description.
   * @param {(clarifiedReason: string) => { isReachableStandby: boolean, disruptionChanged: boolean }} recordFailure
   *   - Callback updating camera reachability when no video was decoded.
   * @returns {Readonly<{
   *   stopWhy: string,
   *   stopInitiator: string,
   *   disruptionChanged: boolean,
   *   isReachableStandby: boolean,
   *   statusLog: string,
   * }>}
   */
  evaluateRtspDirectDrop(code, reasonText, recordFailure) {
    if (this.gotVideo) {
      return Object.freeze({
        stopWhy: 'direct RTSP stream ended (code=' + code + ', info="' + (reasonText || '') + '")',
        stopInitiator: RTSP_DIRECT_INITIATORS.END,
        disruptionChanged: false,
        isReachableStandby: true,
        statusLog: '',
      });
    }
    const {clarifiedReason, isNetworkUnreachable} = sessionAttempt.classifyDirectRtspProbeFailure(reasonText);
    const {isReachableStandby, disruptionChanged} = recordFailure(clarifiedReason);
    return Object.freeze({
      stopWhy: sessionAttempt.formatDirectProbeStopWhy(isReachableStandby, isNetworkUnreachable, clarifiedReason),
      stopInitiator: RTSP_DIRECT_INITIATORS.PROBE,
      disruptionChanged,
      isReachableStandby,
      statusLog: disruptionChanged
        ? sessionAttempt.formatDirectProbeStatusLog(isReachableStandby, isNetworkUnreachable, clarifiedReason)
        : '',
    });
  }

  /**
   * Evaluates RTSP session health, non-destructive wake retries, handshake protection, and timeouts.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   quietSince?: number,
   *   handshakeMinMs?: number,
   *   decStallMs?: number,
   *   retryMs?: number,
   *   maxRetries?: number,
   *   timeoutMs?: number,
   *   midStallMs?: number,
   *   retryAction?: string,
   * }} [opts={}] - Watchdog threshold overrides.
   * @returns {{ action: 'none'|'retry'|'timeout'|'dropped', killStalledDec: boolean, logMsg: string }}
   */
  evaluateRtspHealth(now, opts = {}) {
    const quietSince = opts.quietSince ?? (this.getQuietSince() || this.startedAt);
    const defaultMidStallMs = this.directRtsp ? DEFAULT_RTSP_DIRECT_MID_STALL_MS : DEFAULT_RTSP_MID_STALL_MS;
    const midStallMs = opts.midStallMs ?? defaultMidStallMs;
    if (!this.gotVideo || this.rtspRewaking) {
      return this._evaluateRtspWakeHealth(now, quietSince, opts);
    }
    if (now - this.lastVideoAt > midStallMs) {
      return {
        action: 'dropped',
        killStalledDec: false,
        logMsg: 'no frames for ' + ((now - this.lastVideoAt) / MS_PER_SECOND).toFixed(1) + 's',
      };
    }
    return {action: 'none', killStalledDec: false, logMsg: ''};
  }

  /**
   * Evaluates P2P watchdog stall and retry conditions for an active P2P livestream session.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   quietSince?: number,
   *   initialRetryMs?: number,
   *   subsequentRetryMs?: number,
   *   maxRetries?: number,
   *   isPiggybackedExternal?: boolean,
   *   hasWakingViewer?: boolean,
   * }} [opts={}] - Watchdog options and caller predicates.
   * @returns {{ action: 'none'|'retry'|'timeout'|'expired', logMsg: string }}
   */
  evaluateP2pHealth(now, opts = {}) {
    const quietSince = opts.quietSince ?? (this.getQuietSince() || this.startedAt);
    const initialRetryMs = opts.initialRetryMs ?? DEFAULT_P2P_INITIAL_RETRY_MS;
    const subsequentRetryMs = opts.subsequentRetryMs ?? DEFAULT_P2P_SUBSEQUENT_RETRY_MS;
    const maxRetries = opts.maxRetries ?? DEFAULT_P2P_MAX_RETRIES;
    const retryAfterMs = this.restarts === 0 ? initialRetryMs : subsequentRetryMs;
    if (now - quietSince <= retryAfterMs || this.starting) {
      return {action: 'none', logMsg: ''};
    }
    if (opts.isPiggybackedExternal) {
      this.hold.setMotionUntil(0);
      this.hold.setViewUntil(0);
      return {action: 'expired', logMsg: 'external Eufy app stream stopped sending video'};
    }
    if (!this.isInMotion(now) && !opts.hasWakingViewer && this.gotVideo) {
      return {action: 'expired', logMsg: 'viewer disconnected and camera stopped sending video'};
    }
    const quietSecs = ((now - quietSince) / MS_PER_SECOND).toFixed(1);
    const stallCause = this.gotVideo ? 'stream_stalled_mid_session' : 'no_initial_video_after_wake';
    if (++this.restarts > maxRetries) {
      this.hold.setMotionUntil(0);
      return {
        action: 'timeout',
        logMsg:
          'camera stopped sending video after ' +
          maxRetries +
          ' retries (cause=' +
          stallCause +
          ', quietFor=' +
          quietSecs +
          's)',
      };
    }
    return {
      action: 'retry',
      logMsg:
        'stream stalled (initiator=bridge-watchdog, cause=' +
        stallCause +
        ', quietFor=' +
        quietSecs +
        's, gotVideo=' +
        this.gotVideo +
        ', retry=' +
        this.restarts +
        '/' +
        maxRetries +
        ') - resetting decoder and re-requesting livestream from eufy',
    };
  }

  /**
   * Pure evaluation of how the orchestrator should handle a 'livestream stopped' event from eufy-security-ws.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   stoppingP2p: boolean,
   *   isPiggybackedExternal: boolean,
   *   cleanEventEnd: boolean,
   *   hasWakingViewer: boolean,
   * }} ctx - External stop evaluation predicates.
   * @returns {Readonly<{ action: 'clean_end'|'interrupted'|'expired'|'inactive', warnMsg: string }>}
   */
  evaluateExternalStop(now, ctx) {
    if (
      this.isBackfillPlayback() ||
      (ctx.stoppingP2p && (!this.active || (this.starting && !this.gotVideo))) ||
      (this.active && this.starting)
    ) {
      return Object.freeze({action: 'inactive', warnMsg: ''});
    }
    if (ctx.isPiggybackedExternal || ctx.cleanEventEnd) {
      return Object.freeze({action: 'clean_end', warnMsg: ''});
    }
    if (this.active && !this.isInMotion(now) && !ctx.hasWakingViewer && this.gotVideo) {
      return Object.freeze({action: 'expired', warnMsg: ''});
    }
    const wantUntilMs = this.hold.wantUntil();
    if (this.active && now < wantUntilMs) {
      const remainingSecs = Math.round((wantUntilMs - now) / MS_PER_SECOND);
      const warnMsg =
        'stream interrupted by eufy/camera (initiator=eufy/camera, ' +
        'reason="livestream stopped event while session active", live=' +
        this.getLiveDurationSecs(now) +
        's, gotVideo=' +
        this.gotVideo +
        ', lastVideoAgo=' +
        this.formatLastVideoAgo(now) +
        ', remainingHold=' +
        remainingSecs +
        's) - re-requesting livestream';
      return Object.freeze({action: 'interrupted', warnMsg});
    }
    if (this.active) {
      return Object.freeze({action: 'expired', warnMsg: ''});
    }
    return Object.freeze({action: 'inactive', warnMsg: ''});
  }

  /**
   * Applies the session mutations corresponding to a non-inactive `evaluateExternalStop` outcome.
   *
   * @param {'clean_end'|'interrupted'|'expired'|'inactive'} action - Evaluated external stop action.
   */
  commitExternalStop(action) {
    if (action === 'inactive') {
      return;
    }
    this.p2pReady = false;
    if (action === 'clean_end') {
      this.hold.setMotionUntil(0);
      this.hold.setViewUntil(0);
    }
  }

  /**
   * Formats the structured SLEEP log line from a captured session snapshot.
   *
   * @param {{
   *   initiator: string,
   *   why: string,
   *   effectiveNow: number,
   *   hadVideo: boolean,
   *   backfillSummary: string,
   * }} meta - Termination log metadata.
   * @returns {string}
   */
  formatSleepLog(meta) {
    const liveSecs = Math.round((meta.effectiveNow - this.startedAt) / MS_PER_SECOND);
    const rewakeSummary = this.rewakeCount > 0 ? ', rewakes=' + this.rewakeCount : '';
    return (
      'SLEEP (initiator=' +
      meta.initiator +
      ', reason="' +
      meta.why +
      '", live=' +
      liveSecs +
      's, gotVideo=' +
      meta.hadVideo +
      ', lastVideoAgo=' +
      this.formatLastVideoAgo(meta.effectiveNow) +
      ', restarts=' +
      this.restarts +
      rewakeSummary +
      meta.backfillSummary +
      ', session=' +
      this.id +
      ')'
    );
  }

  /**
   * Updates the current session video codec and resolution metadata.
   *
   * @param {string} codec - Video codec name.
   * @param {number} width - Video width in pixels.
   * @param {number} height - Video height in pixels.
   */
  updateStreamFormat(codec, width, height) {
    this.videoCodec = codec;
    this.videoWidth = width;
    this.videoHeight = height;
  }

  /**
   * Records a non-zero pre-video RTSP decoder exit during a mid-session re-wake.
   *
   * @param {number|null|undefined} exitCode - FFmpeg process exit code.
   * @returns {number} Updated consecutive re-wake handshake failure count.
   */
  recordRtspRewakeHandshakeFailure(exitCode) {
    if (this.rtspRewaking && typeof exitCode === 'number' && exitCode !== 0) {
      this.rewakeHandshakeFailures++;
    }
    return this.rewakeHandshakeFailures;
  }

  /**
   * Latches `rtspUrl` as a video-only RTSP endpoint so subsequent decoder spawns omit `pipe:4` audio mapping.
   *
   * @param {string} rtspUrl - RTSP URL whose SDP contained no audio stream.
   * @returns {boolean} True when a non-empty URL was latched.
   */
  markRtspAudioAbsent(rtspUrl) {
    const normalizedUrl = stripRtspUrlFragment(String(rtspUrl || '').trim());
    if (!normalizedUrl) {
      return false;
    }
    this.noAudioRtspUrl = normalizedUrl;
    return true;
  }

  /**
   * Populates the active stream session, hold timer, decoder FSM, and counter fields on a DebugHudBuilder.
   *
   * @param {import('./debug-hud').DebugHudBuilder} hud - Target HUD builder.
   */
  applyHud(hud) {
    const wantUntilMs = this.hold.wantUntil();
    hud
      .setSessionIdentity(this.id, this.active, this.mode)
      .setSessionProgress(this.gotVideo, this.isPassiveRtspDirectProbe(), this.decoder.getState())
      .setSessionTimestamps(
        this.active && Number.isFinite(wantUntilMs) ? wantUntilMs : null,
        this.hold.getLastMotionAt(),
        this.lastVideoAt
      )
      .setSessionCounters(this.hold.getMotionClearedAt(), this.droppedFrames || 0, this.restarts || 0)
      .setWakeInitiator(this.initiator);
  }

  /**
   * Returns the current monotonic session identifier.
   *
   * @returns {number}
   */
  getId() {
    return this.id;
  }

  /**
   * Sets whether a stream session is marked active.
   *
   * @param {boolean} active - Active flag.
   */
  setActive(active) {
    this.active = Boolean(active);
  }

  /**
   * Returns the active stream mode ('rtsp', 'p2p', 'download', or '').
   *
   * @returns {string}
   */
  getMode() {
    return this.mode;
  }

  /**
   * Sets the active stream mode.
   *
   * @param {string} mode - Stream mode identifier.
   */
  setMode(mode) {
    this.mode = mode;
  }

  /**
   * Returns the in-flight start_livestream Promise (or null if none).
   *
   * @returns {Promise<unknown>|null}
   */
  getStartPromise() {
    return this.startPromise;
  }

  /**
   * Sets whether video data has been received in the session.
   *
   * @param {boolean} gotVideo - Video received flag.
   */
  setGotVideo(gotVideo) {
    this.gotVideo = Boolean(gotVideo);
  }

  /**
   * Returns the number of wake or start retries made in the active session.
   *
   * @returns {number}
   */
  getRestartCount() {
    return this.restarts;
  }

  /**
   * Returns the number of mid-session RTSP re-wakes performed in the active session.
   *
   * @returns {number}
   */
  getRewakeCount() {
    return this.rewakeCount;
  }

  /**
   * Increments droppedFrames by one when a burst frame is evicted.
   */
  recordDroppedFrame() {
    this.droppedFrames++;
  }

  /**
   * Returns the human-readable wake/event reason string.
   *
   * @returns {string}
   */
  getReason() {
    return this.reason;
  }

  /**
   * Sets the human-readable wake/event reason string.
   *
   * @param {string} reason - Session wake reason.
   */
  setReason(reason) {
    this.reason = reason;
  }

  /**
   * Returns the structured initiator tag for the current or most recent session.
   *
   * @returns {string}
   */
  getInitiator() {
    return this.initiator;
  }

  /**
   * Sets both wake reason and initiator metadata together.
   *
   * @param {string} reason - Session wake reason.
   * @param {string} initiator - Session initiator tag.
   */
  setWakeMeta(reason, initiator) {
    this.reason = reason;
    this.initiator = initiator;
  }

  /**
   * Returns the epoch timestamp when the current session started.
   *
   * @returns {number}
   */
  getStartedAt() {
    return this.startedAt;
  }

  /**
   * Returns the epoch timestamp of the latest stream start attempt.
   *
   * @returns {number}
   */
  getLastStartAt() {
    return this.lastStartAt;
  }

  /**
   * Returns the epoch timestamp when the camera session last stopped.
   *
   * @returns {number}
   */
  getLastStoppedAt() {
    return this.lastStoppedAt;
  }

  /**
   * Returns the epoch timestamp of the first video packet/frame in the current session.
   *
   * @returns {number}
   */
  getFirstVideoAt() {
    return this.firstVideoAt;
  }

  /**
   * Sets the epoch timestamp of the first video packet/frame in the current session.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setFirstVideoAt(ts) {
    this.firstVideoAt = ts;
  }

  /**
   * Returns the epoch timestamp of the first decoded YUV420p frame in the current session.
   *
   * @returns {number}
   */
  getFirstFrameAt() {
    return this.firstFrameAt;
  }

  /**
   * Sets the epoch timestamp of the first decoded YUV420p frame in the current session.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setFirstFrameAt(ts) {
    this.firstFrameAt = ts;
  }

  /**
   * Returns firstFrameAt when decoded, falling back to firstVideoAt.
   *
   * @returns {number}
   */
  getVideoStartRef() {
    return this.firstFrameAt || this.firstVideoAt;
  }

  /**
   * Records Frame 0 arrival at now when firstFrameAt is unset, returning true on Frame 0.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} isBackfill - Whether the active session is backfill playback.
   * @returns {boolean}
   */
  markFirstDecodedFrame(now, isBackfill) {
    if (this.firstFrameAt) {
      return false;
    }
    this.firstFrameAt = now;
    if (isBackfill && !this.gotVideo) {
      this.gotVideo = true;
      this.firstVideoAt = now;
    }
    return true;
  }

  /**
   * Returns the epoch timestamp of the latest video packet/frame in the current session.
   *
   * @returns {number}
   */
  getLastVideoAt() {
    return this.lastVideoAt;
  }

  /**
   * Sets the epoch timestamp of the latest video packet/frame in the current session.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setLastVideoAt(ts) {
    this.lastVideoAt = ts;
  }

  /**
   * Formats elapsed seconds since lastVideoAt (or 'none' when 0).
   *
   * @param {number} now - Reference epoch timestamp in milliseconds.
   * @returns {string}
   */
  formatLastVideoAgo(now) {
    return this.lastVideoAt ? ((now - this.lastVideoAt) / MS_PER_SECOND).toFixed(1) + 's' : 'none';
  }

  /**
   * Returns the current session video codec name.
   *
   * @returns {string}
   */
  getVideoCodec() {
    return this.videoCodec;
  }

  /**
   * Formats the current stream 'WxH' dimensions string.
   *
   * @returns {string}
   */
  getDimensionsSummary() {
    return this.videoWidth + 'x' + this.videoHeight;
  }

  /**
   * Populates session reason, initiator, and motion/viewer holds when adopting an external Eufy wake.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ reason: string, initiator: string, eventHoldMs: number, baseHoldMs: number }} opts - Wake metadata.
   */
  prepareExternalWake(now, opts) {
    this.reason = opts.reason;
    this.initiator = opts.initiator;
    this.hold.recordMotionTrigger(now);
    this.hold.extendMotionUntil(now + opts.eventHoldMs);
    this.hold.setViewSince(now);
    this.hold.extendViewUntil(now + opts.baseHoldMs);
  }

  /**
   * Returns true when a motion-woken stream has played minVideoMs, satisfied holdMs, and settled past motion clear.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ holdMs: number, settleMs: number, minVideoMs: number }} opts - Hold and settle thresholds.
   * @returns {boolean}
   */
  didMotionStreamFinishCleanly(now, opts) {
    const lastMotionAt = this.hold.getLastMotionAt();
    const motionClearedAt = this.hold.getMotionClearedAt();
    return Boolean(
      this.gotVideo &&
      this.firstVideoAt > 0 &&
      now - this.firstVideoAt >= opts.minVideoMs &&
      now - lastMotionAt >= opts.holdMs &&
      motionClearedAt > lastMotionAt &&
      now - motionClearedAt >= opts.settleMs
    );
  }

  /**
   * Builds the frozen active stream session and decoder status sub-object for GET /api/status.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   isRtspDirect?: boolean,
   *   isBackfillPlayback?: boolean,
   *   queuedLiveFrames: number,
   *   queuedDownloadFrames: number,
   * }} [opts] - Optional mode flags and frame queue counts.
   * @returns {Readonly<{
   *   id: number,
   *   active_mode: string|null,
   *   initiator: string|null,
   *   reason: string|null,
   *   got_video: boolean,
   *   video_codec: string|null,
   *   resolution: string|null,
   *   uptime_secs: number|null,
   *   hold_remaining_secs: number|null,
   *   last_video_ago_secs: number|null,
   *   decoder_running: boolean,
   *   decoder_state: string,
   *   restarts: number,
   *   dropped_frames: number,
   *   queued_live_frames: number,
   *   queued_download_frames: number,
   * }>}
   */
  toStatusSummary(now, opts = undefined) {
    const queuedLiveFrames = opts ? opts.queuedLiveFrames : 0;
    const queuedDownloadFrames = opts ? opts.queuedDownloadFrames : 0;
    if (this._isInitialIdleSummary(queuedLiveFrames, queuedDownloadFrames)) {
      return INITIAL_IDLE_SESSION_SUMMARY;
    }
    const hasDimensions = this.active && this.videoWidth > 0 && this.videoHeight > 0;
    return Object.freeze({
      id: this.id,
      active_mode: this.active ? this.mode || null : null,
      initiator: this.active ? this.initiator || null : null,
      reason: this.active ? this.reason || null : null,
      got_video: Boolean(this.gotVideo),
      video_codec: this.active && this.videoCodec ? this.videoCodec : null,
      resolution: hasDimensions ? this.getDimensionsSummary() : null,
      uptime_secs: sessionAttempt.computeSessionUptimeSecs(this, now),
      hold_remaining_secs: sessionAttempt.computeSessionHoldRemainingSecs(this, now, opts),
      last_video_ago_secs:
        this.lastVideoAt > 0 ? Math.max(0, sessionAttempt.roundTenths((now - this.lastVideoAt) / MS_PER_SECOND)) : null,
      decoder_running: this.hasDecoderProcess(),
      decoder_state: this.decoder.getState(),
      restarts: this.restarts || 0,
      dropped_frames: this.droppedFrames || 0,
      queued_live_frames: queuedLiveFrames,
      queued_download_frames: queuedDownloadFrames,
    });
  }

  /**
   * Evaluates RTSP wake / re-wake retries and timeouts while waiting for video frames.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} quietSince - Last video or attempt timestamp.
   * @param {Record<string, number|string|undefined>} opts - Watchdog threshold overrides.
   * @returns {{ action: 'none'|'retry'|'timeout'|'dropped', killStalledDec: boolean, logMsg: string }}
   */
  _evaluateRtspWakeHealth(now, quietSince, opts) {
    const handshakeMinMs = Number(opts.handshakeMinMs ?? DEFAULT_RTSP_HANDSHAKE_MIN_MS);
    const decStallMs = Number(opts.decStallMs ?? DEFAULT_RTSP_DEC_STALL_MS);
    const useFastRewakeRetry =
      opts.retryMs === undefined &&
      this.rtspRewaking &&
      this.restarts === 0 &&
      this.rewakeHandshakeFailures >= RTSP_REWAKE_FAST_RETRY_FAILURES;
    const retryMs = useFastRewakeRetry ? RTSP_REWAKE_FAST_RETRY_MS : Number(opts.retryMs ?? DEFAULT_RTSP_RETRY_MS);
    const maxRetries = Number(opts.maxRetries ?? DEFAULT_RTSP_MAX_RETRIES);
    const timeoutMs = Number(opts.timeoutMs ?? DEFAULT_RTSP_TIMEOUT_MS);
    const retryAction = opts.retryAction || 're-sending start_rtsp_livestream';
    const wakeQuietSince = this.rtspRewaking ? this.lastStartAt : quietSince;
    const wakeStartedAt = this.rtspRewaking ? this.rtspRewakeStartedAt || this.lastStartAt : this.startedAt;

    if (this.directRtsp) {
      const directTimeoutMs = Math.min(timeoutMs, DEFAULT_RTSP_DIRECT_TIMEOUT_MS);
      if (now - wakeStartedAt > directTimeoutMs) {
        this.hold.setMotionUntil(0);
        return {
          action: 'dropped',
          killStalledDec: false,
          logMsg: 'direct RTSP stream yielded no video after ' + Math.round(directTimeoutMs / MS_PER_SECOND) + 's',
        };
      }
      return {action: 'none', killStalledDec: false, logMsg: ''};
    }
    if (this.decoder.isRtspHandshaking(now, handshakeMinMs, decStallMs)) {
      return {action: 'none', killStalledDec: false, logMsg: ''};
    }
    if (now - wakeQuietSince > retryMs && this.restarts < maxRetries) {
      this.restarts++;
      this.rewakeHandshakeFailures = 0;
      this.lastStartAt = now;
      const killStalledDec = this.decoder.isStalledPast(now, decStallMs);
      const wait = (retryMs / MS_PER_SECOND).toFixed(1);
      const kind = this.rtspRewaking ? 're-wake' : 'wake';
      const head = 'RTSP ' + kind + ' still waiting for video after ' + wait + 's';
      const tail = ' (retry=' + this.restarts + '/' + maxRetries + '), ' + retryAction + ' (session=' + this.id + ')';
      return {action: 'retry', killStalledDec, logMsg: head + tail};
    }
    if (now - wakeStartedAt > timeoutMs) {
      const timeoutSecs = Math.round(timeoutMs / MS_PER_SECOND);
      this.hold.setMotionUntil(0);
      const logMsg = 'HomeBase RTSP stream yielded no video after ' + timeoutSecs + 's (' + this.restarts + ' retries)';
      return {action: 'timeout', killStalledDec: false, logMsg};
    }
    return {action: 'none', killStalledDec: false, logMsg: ''};
  }

  /**
   * Advances continuous video-delivery tracking on subsequent frames, resetting the current run
   * after a multi-second stall while preserving the session's longest continuous run.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} prevVideoAt - Previous video frame/packet timestamp in milliseconds.
   */
  _recordContinuousVideoProgress(now, prevVideoAt) {
    if (prevVideoAt > 0 && now - prevVideoAt > DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS) {
      this.stableVideoSince = now;
      return;
    }
    if (this.stableVideoSince <= 0) {
      this.stableVideoSince = prevVideoAt || this.firstVideoAt || now;
    }
    const runMs = now - this.stableVideoSince;
    if (runMs > this.maxSustainedVideoMs) {
      this.maxSustainedVideoMs = runMs;
    }
  }

  /**
   * Returns true when this session has never woken and matches `INITIAL_IDLE_SESSION_SUMMARY`.
   *
   * @param {number} queuedLiveFrames - Queued decoded live burst frames.
   * @param {number} queuedDownloadFrames - Queued decoded backfill frames.
   * @returns {boolean}
   */
  _isInitialIdleSummary(queuedLiveFrames, queuedDownloadFrames) {
    return (
      !this.active &&
      this.id === 0 &&
      !this.gotVideo &&
      this.lastVideoAt <= 0 &&
      !this.hasDecoderProcess() &&
      this.decoder.getState() === DECODER_STATES.DETACHED &&
      !this.restarts &&
      !this.droppedFrames &&
      queuedLiveFrames === 0 &&
      queuedDownloadFrames === 0
    );
  }
}

module.exports = {
  RTSP_REWAKE_FAST_RETRY_MS,
  SessionAttempt,
  StreamSession,
};
