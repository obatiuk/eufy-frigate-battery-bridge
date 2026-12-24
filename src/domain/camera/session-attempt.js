// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Immutable SessionAttempt wake-cancellation token, pure uptime/hold math, and stateless RTSP/backfill predicates
 * shared by StreamSession without introducing back-edges to StreamSession or Camera.
 */
'use strict';

const {AUDIO, STREAM_MODES, stripRtspUrlFragment} = require('../../infra/config');

const MS_PER_SECOND = 1000;
const TENTHS_ROUNDING_FACTOR = 10;

const DEFAULT_RTSP_MID_STALL_MS = 5000;
const DEFAULT_RTSP_DIRECT_PROBE_INTERVAL_MS = 5000;
const DEFAULT_RTSP_DIRECT_LIVE_RECONNECT_MS = 1000;
const DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS = 10000;
const DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS = DEFAULT_RTSP_MID_STALL_MS;
const DEFAULT_RTSP_HANDSHAKE_MIN_MS = 400;
const DEFAULT_RTSP_DEC_STALL_MS = 7500;
const DEFAULT_SUSTAINED_VIDEO_BOUNDS = Object.freeze({
  minDurationMs: DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS,
  maxFrameAgeMs: DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS,
});
const DEFAULT_RTSP_HANDSHAKE_BOUNDS = Object.freeze({
  minActiveMs: DEFAULT_RTSP_HANDSHAKE_MIN_MS,
  maxStallMs: DEFAULT_RTSP_DEC_STALL_MS,
});
const DEFAULT_RTSP_START_DEDUP_WINDOW_MS = 2000;
const DEFAULT_RTSP_RPC_ECHO_GRACE_MS = 1000;
const DEFAULT_RAPID_RTSP_DROP_MS = 5000;

const RTSP_DIRECT_INITIATORS = Object.freeze({
  PROBE: 'rtsp-direct-probe',
  END: 'rtsp-direct-end',
});
const RTSP_STANDBY_404_REGEX = /\b404(?:\b|[a-z])|not found/i;
const RTSP_NETWORK_UNREACHABLE_REGEX = new RegExp(
  '\\b(?:connection refused|timed out|timeout|no route to host|host is down|network is unreachable|' +
    'name or service not known|temporary failure in name resolution|yielded no video)\\b',
  'i'
);
const RTSP_BARE_INVALID_DATA_REGEX = /\binvalid data found when processing input\b/i;
const RTSP_COMPONENT_TAG_REGEX = /\[rtsp\s*@/i;

/**
 * @typedef {{
 *   stdout?: {
 *     readableEnded?: boolean,
 *     closed?: boolean,
 *     once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *     on?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   }|null,
 * } & object} DecoderExitLike
 */

/**
 * Rounds a floating-point value to one decimal place.
 *
 * @param {number} val - Raw value.
 * @returns {number}
 */
function roundTenths(val) {
  return Math.round(val * TENTHS_ROUNDING_FACTOR) / TENTHS_ROUNDING_FACTOR;
}

/**
 * Immutable session-cancellation token captured before an async wake or RPC sequence so post-await
 * steps check `attempt.isCurrent()` without threading `(cam, mySession, stationSn)` triples.
 */
class SessionAttempt {
  /**
   * @param {{
   *   id: number,
   *   mode?: string,
   *   stationSerial?: string,
   *   isCurrentFn: (id: number, mode: string) => boolean,
   * }} spec - Captured session attempt options.
   */
  constructor(spec) {
    /** @type {number} */
    this._id = Number(spec.id) || 0;
    /** @type {string} */
    this._mode = String(spec.mode || '');
    /** @type {string} */
    this._stationSerial = String(spec.stationSerial || '');
    /** @type {(id: number, mode: string) => boolean} */
    this._isCurrentFn = spec.isCurrentFn;
    Object.freeze(this);
  }

  /** @returns {number} */
  get id() {
    return this._id;
  }

  /** @returns {string} */
  get mode() {
    return this._mode;
  }

  /** @returns {string} */
  get stationSerial() {
    return this._stationSerial;
  }

  /** @returns {boolean} */
  isCurrent() {
    return Boolean(this._isCurrentFn(this._id, this._mode));
  }
}

/**
 * Computes rounded session uptime in seconds when active, otherwise `null`.
 *
 * @param {{ active: boolean, startedAt: number }} session - Session uptime snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {number|null}
 */
function computeSessionUptimeSecs(session, now) {
  if (!session.active || session.startedAt <= 0) {
    return null;
  }
  return Math.max(0, Math.round((now - session.startedAt) / MS_PER_SECOND));
}

/**
 * Computes remaining finite session hold window in seconds when active, otherwise `null`.
 *
 * @param {{
 *   active: boolean,
 *   directRtsp: boolean,
 *   isBackfillPlayback: () => boolean,
 *   getHold: () => { wantUntil: () => number },
 * }} session - Session hold snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{
 *   queuedLiveFrames: number,
 *   queuedDownloadFrames: number,
 *   isRtspDirect?: boolean,
 *   isBackfillPlayback?: boolean,
 * }|undefined} opts - Optional queue and mode overrides.
 * @returns {number|null}
 */
function computeSessionHoldRemainingSecs(session, now, opts) {
  if (!session.active) {
    return null;
  }
  const isRtspDirect = opts && opts.isRtspDirect !== undefined ? Boolean(opts.isRtspDirect) : session.directRtsp;
  const isBackfill =
    opts && opts.isBackfillPlayback !== undefined ? Boolean(opts.isBackfillPlayback) : session.isBackfillPlayback();
  const wantUntilMs = session.getHold().wantUntil();
  if (isRtspDirect || isBackfill || wantUntilMs <= 0 || !Number.isFinite(wantUntilMs)) {
    return null;
  }
  return Math.max(0, Math.round((wantUntilMs - now) / MS_PER_SECOND));
}

/**
 * Returns true when an FFmpeg stderr line reports RTSP 404 Not Found (camera reachable in standby).
 *
 * @param {string} [lastLine=''] - Last stderr line or failure reason from FFmpeg.
 * @returns {boolean}
 */
function isStandby404(lastLine = '') {
  return RTSP_STANDBY_404_REGEX.test(String(lastLine || ''));
}

/**
 * Normalizes a direct-RTSP pre-video exit reason and classifies whether it reflects network unreachability.
 *
 * @param {string} reasonText - Exit stderr line or timeout description.
 * @returns {{ clarifiedReason: string, isNetworkUnreachable: boolean }}
 */
function classifyDirectRtspProbeFailure(reasonText) {
  const rawReason = String(reasonText || '').trim();
  const clarifiedReason =
    RTSP_BARE_INVALID_DATA_REGEX.test(rawReason) && !RTSP_COMPONENT_TAG_REGEX.test(rawReason)
      ? 'RTSP server closed connection or sent invalid reply (' + rawReason + ')'
      : rawReason;
  const isNetworkUnreachable = !rawReason || RTSP_NETWORK_UNREACHABLE_REGEX.test(rawReason);
  return {clarifiedReason, isNetworkUnreachable};
}

/**
 * Formats the stop reason for a direct RTSP probe that exited without video.
 *
 * @param {boolean} isReachableStandby - True on 404 Not Found.
 * @param {boolean} isNetworkUnreachable - True on connection/timeout error.
 * @param {string} clarifiedReason - Clarified stderr snippet.
 * @returns {string}
 */
function formatDirectProbeStopWhy(isReachableStandby, isNetworkUnreachable, clarifiedReason) {
  if (isReachableStandby) {
    return 'direct RTSP server reachable in standby (404 Not Found)';
  }
  if (isNetworkUnreachable) {
    return 'direct RTSP probe failed (' + (clarifiedReason || 'no video') + ')';
  }
  return 'direct RTSP handshake failed (' + clarifiedReason + ')';
}

/**
 * Formats the reachability transition log message for a direct RTSP probe failure.
 *
 * @param {boolean} isReachableStandby - True on 404 Not Found.
 * @param {boolean} isNetworkUnreachable - True on connection/timeout error.
 * @param {string} clarifiedReason - Clarified stderr snippet.
 * @returns {string}
 */
function formatDirectProbeStatusLog(isReachableStandby, isNetworkUnreachable, clarifiedReason) {
  if (isReachableStandby) {
    return 'direct RTSP endpoint reachable in standby (404 Not Found) -> Asleep';
  }
  if (isNetworkUnreachable) {
    return 'direct RTSP endpoint unreachable (' + (clarifiedReason || 'connection failed') + ') -> Disconnected';
  }
  return 'direct RTSP handshake failed (' + clarifiedReason + ') -> Disconnected';
}

/**
 * Returns true if the session is holding the station P2P network channel (P2P live, or DOWNLOAD before transfer end).
 *
 * @param {{ active: boolean, mode: string }} session - Session state snapshot.
 * @param {boolean} downloadFinished - Whether HomeBase clip transfer has completed.
 * @returns {boolean}
 */
function isOccupyingP2pChannel(session, downloadFinished) {
  return Boolean(
    session.active &&
    session.mode !== STREAM_MODES.RTSP &&
    !(session.mode === STREAM_MODES.DOWNLOAD && downloadFinished)
  );
}

/**
 * Returns true if this active session achieved at least `minDurationMs` of continuous decoded video delivery
 * (without multi-second stalls), regardless of current frame freshness.
 *
 * @param {{ active: boolean, gotVideo: boolean, firstVideoAt: number, maxSustainedVideoMs: number }} session - State.
 * @param {number} [minDurationMs=DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS] - Required sustained video duration in ms.
 * @returns {boolean}
 */
function hasSustainedVideo(session, minDurationMs = DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS) {
  return session.active && session.gotVideo && session.firstVideoAt > 0
    ? session.maxSustainedVideoMs >= minDurationMs
    : false;
}

/**
 * Returns true while this active session is delivering continuous decoded video spanning at least `minDurationMs`
 * with a fresh frame within `maxFrameAgeMs` of `now`.
 *
 * @param {{
 *   active: boolean,
 *   gotVideo: boolean,
 *   stableVideoSince: number,
 *   lastVideoAt: number,
 * }} session - Session video-continuity snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{ minDurationMs?: number, maxFrameAgeMs?: number }} [bounds=DEFAULT_SUSTAINED_VIDEO_BOUNDS] - Thresholds.
 * @returns {boolean}
 */
function hasActiveSustainedVideo(session, now, bounds = DEFAULT_SUSTAINED_VIDEO_BOUNDS) {
  const minDurationMs = bounds.minDurationMs ?? DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS;
  const maxFrameAgeMs = bounds.maxFrameAgeMs ?? DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS;
  return session.active &&
    session.gotVideo &&
    session.stableVideoSince > 0 &&
    session.lastVideoAt >= session.stableVideoSince &&
    now - session.lastVideoAt <= maxFrameAgeMs
    ? session.lastVideoAt - session.stableVideoSince >= minDurationMs
    : false;
}

/**
 * Returns true when an incoming `'rtsp livestream started'` event arrives while `start_rtsp_livestream`
 * is in flight or within the immediate HomeBase RPC acknowledgement echo window.
 *
 * @param {{ rtspStartRpcInFlight: boolean, lastRtspStartRpcSettledAt: number }} session - RTSP RPC snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [echoGraceMs=DEFAULT_RTSP_RPC_ECHO_GRACE_MS] - Post-RPC echo grace window in ms.
 * @returns {boolean}
 */
function isLikelyRtspRpcEcho(session, now, echoGraceMs = DEFAULT_RTSP_RPC_ECHO_GRACE_MS) {
  return session.rtspStartRpcInFlight
    ? true
    : Boolean(session.lastRtspStartRpcSettledAt > 0 && now - session.lastRtspStartRpcSettledAt <= echoGraceMs);
}

/**
 * Returns true if an RTSP start attempt was recorded within `windowMs`.
 *
 * @param {{ lastStartAt: number }} session - Session start-timestamp snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [windowMs=DEFAULT_RTSP_START_DEDUP_WINDOW_MS] - Recency window in milliseconds.
 * @returns {boolean}
 */
function hasRecentRtspStartAttempt(session, now, windowMs = DEFAULT_RTSP_START_DEDUP_WINDOW_MS) {
  return Boolean(session.lastStartAt > 0 && now - session.lastStartAt < windowMs);
}

/**
 * Returns true if the camera is running a passive background RTSP direct probe before Frame 0 decodes.
 *
 * @param {{ directRtsp: boolean, active: boolean, gotVideo: boolean, initiator: string }} session - Snapshot.
 * @returns {boolean}
 */
function isPassiveRtspDirectProbe(session) {
  return Boolean(
    session.directRtsp && session.active && !session.gotVideo && session.initiator === RTSP_DIRECT_INITIATORS.PROBE
  );
}

/**
 * Returns true if an idle direct-`rtsp_url` session should start pulling now.
 * Callers verify a non-empty `rtspUrl` is configured before invoking.
 *
 * @param {{
 *   directRtsp: boolean,
 *   active: boolean,
 *   lastEndedHadVideo: boolean,
 *   lastStoppedAt: number,
 *   getHold: () => { wantUntil: () => number },
 * }} session - Direct-RTSP session snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [intervalMs] - Optional explicit minimum interval between probes in ms.
 * @returns {boolean}
 */
function shouldStartRtspDirect(session, now, intervalMs = undefined) {
  if (!session.directRtsp || session.active) {
    return false;
  }
  if (now < session.getHold().wantUntil()) {
    return true;
  }
  const effectiveIntervalMs =
    intervalMs ??
    (session.lastEndedHadVideo ? DEFAULT_RTSP_DIRECT_LIVE_RECONNECT_MS : DEFAULT_RTSP_DIRECT_PROBE_INTERVAL_MS);
  return now - (session.lastStoppedAt || 0) >= effectiveIntervalMs;
}

/**
 * Returns true if an RTSP pull decoder has stayed alive past initial 404 exit and is negotiating handshake.
 *
 * @param {{ getDecoder: () => { hasProcess: () => boolean, getSpawnedAt: () => number } }} session - Session snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{ minActiveMs?: number, maxStallMs?: number }} [bounds=DEFAULT_RTSP_HANDSHAKE_BOUNDS] - Age bounds in ms.
 * @returns {boolean}
 */
function isRtspDecoderHandshaking(session, now, bounds = DEFAULT_RTSP_HANDSHAKE_BOUNDS) {
  const minActiveMs = bounds.minActiveMs ?? DEFAULT_RTSP_HANDSHAKE_MIN_MS;
  const maxStallMs = bounds.maxStallMs ?? DEFAULT_RTSP_DEC_STALL_MS;
  const decoder = session.getDecoder();
  const spawnedAt = decoder.getSpawnedAt();
  const decAgeMs = now - spawnedAt;
  return decoder.hasProcess() && spawnedAt ? decAgeMs >= minActiveMs && decAgeMs < maxStallMs : false;
}

/**
 * Returns true when RTSP audio decoding is enabled for `rtspUrl` (defaulting to global `AUDIO` unless
 * `rtspUrl` previously failed pre-video with no audio stream).
 *
 * @param {{ noAudioRtspUrl: string }} session - Audio-latch snapshot.
 * @param {string} rtspUrl - Candidate RTSP URL.
 * @param {boolean} [audioEnabled=AUDIO] - Global or caller audio enablement flag.
 * @returns {boolean}
 */
function hasRtspAudioForUrl(session, rtspUrl, audioEnabled = AUDIO) {
  if (!audioEnabled) {
    return false;
  }
  const normalizedUrl = stripRtspUrlFragment(String(rtspUrl || '').trim());
  return normalizedUrl ? normalizedUrl !== session.noAudioRtspUrl : true;
}

/**
 * Returns true if an exiting backfill decoder still has unread stdout frames that must finish draining first.
 *
 * @param {{ getDecoder: () => { isProcess: (proc: unknown) => boolean }, active: boolean, mode: string }} session
 *   - Session decoder snapshot.
 * @param {unknown} dec - Exiting FFmpeg decoder process.
 * @returns {boolean}
 */
function shouldDeferDecoderDetachOnExit(session, dec) {
  const proc = dec && typeof dec === 'object' ? /** @type {DecoderExitLike} */ (dec) : null;
  const canListenStdoutClose = Boolean(
    proc &&
    proc.stdout &&
    !proc.stdout.readableEnded &&
    !proc.stdout.closed &&
    (typeof proc.stdout.once === 'function' || typeof proc.stdout.on === 'function')
  );
  return Boolean(
    session.getDecoder().isProcess(dec) &&
    session.active &&
    session.mode === STREAM_MODES.DOWNLOAD &&
    canListenStdoutClose
  );
}

/**
 * Returns true when an active RTSP stream drops within `thresholdMs` of wake, first video, or re-wake start.
 *
 * @param {{ active: boolean, rtspRewakeStartedAt: number, firstVideoAt: number, startedAt: number }} session - State.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [thresholdMs=DEFAULT_RAPID_RTSP_DROP_MS] - Rapid drop threshold in milliseconds.
 * @returns {boolean}
 */
function isRapidRtspDrop(session, now, thresholdMs = DEFAULT_RAPID_RTSP_DROP_MS) {
  const refAt = Math.max(session.rtspRewakeStartedAt || 0, session.firstVideoAt || 0, session.startedAt || 0);
  return session.active && refAt > 0 ? now - refAt < thresholdMs : false;
}

module.exports = {
  MS_PER_SECOND,
  DEFAULT_RTSP_MID_STALL_MS,
  DEFAULT_RTSP_DIRECT_STABLE_VIDEO_MS,
  DEFAULT_RTSP_DIRECT_STABLE_FRAME_MAX_AGE_MS,
  DEFAULT_RTSP_HANDSHAKE_MIN_MS,
  DEFAULT_RTSP_DEC_STALL_MS,
  RTSP_DIRECT_INITIATORS,
  SessionAttempt,
  roundTenths,
  computeSessionUptimeSecs,
  computeSessionHoldRemainingSecs,
  isStandby404,
  classifyDirectRtspProbeFailure,
  formatDirectProbeStopWhy,
  formatDirectProbeStatusLog,
  isOccupyingP2pChannel,
  hasSustainedVideo,
  hasActiveSustainedVideo,
  isLikelyRtspRpcEcho,
  hasRecentRtspStartAttempt,
  isPassiveRtspDirectProbe,
  shouldStartRtspDirect,
  isRtspDecoderHandshaking,
  hasRtspAudioForUrl,
  shouldDeferDecoderDetachOnExit,
  isRapidRtspDrop,
};
