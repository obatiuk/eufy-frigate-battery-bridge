// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Eufy RTSP and P2P livestream event handlers: external wake adoption, mid-session RTSP drop
 * re-wakes, wedged-radio stops, and inbound livestream video/audio packet forwarding.
 */
'use strict';

const {cfg, STREAM_MODES, sleep, getEventPriority} = require('../infra/config');
const {EUFY_ADAPTERS, resolveEufyBackendLabel} = require('../infra/config/constants');
const {log} = require('../infra/logger');
const {
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  MIN_EVENT_VIDEO_DURATION_MS,
  MS_PER_SECOND,
  getCams,
  getStreamControl,
  getRtspControl,
  getTelemetryControl,
  getMedia,
  getFrigate,
  getStationTransition,
  setStationTransition,
  resumeOfflineCameraIfNeeded,
} = require('./context');
const {startRtspStream, startLivestream, stop} = require('./wake');
const {arbitrate} = require('./arbitrator');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("./context").EufyEventPayload} EufyEventPayload */

const MID_STREAM_RETRIGGER_GRACE_MS = 5000;
const EUFY_CLEARED_SETTLE_MS = 5000;
const MIN_CLEAN_EVENT_VIDEO_MS = 3000;
const EXTERNAL_WAKE_GUARD_MS = 3000;
const UNSOLICITED_VIDEO_STOP_DELAY_MS = 3000;
const RTSP_REWAKE_MIN_HOLD_MS = 20000;
const RTSP_RECENT_START_RETRY_DELAY_MS = 750;
const RTSP_REPEATED_REWAKE_INFO_COUNT = 2;

/**
 * Handles 'livestream stopped' events from eufy-security-ws.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function handleLivestreamStoppedEvent(cam) {
  const now = Date.now();
  const outcome = cam.evaluateExternalLivestreamStop(now, MIN_CLEAN_EVENT_VIDEO_MS);
  const backfill = cam.getBackfill();
  if (outcome.action === 'inactive') {
    if (backfill.hasPending()) {
      cam.recordMotionCleared(now, {
        settleMs: EUFY_CLEARED_SETTLE_MS,
        minVideoMs: MIN_EVENT_VIDEO_DURATION_MS,
        eventName: 'livestream started',
      });
    }
    log.debug(cam, 'eufy confirmed livestream stopped (initiator=bridge/eufy)');
    return;
  }
  const session = cam.getSession();
  session.commitExternalStop(outcome.action);
  getMedia().stopDecoder(cam);

  switch (outcome.action) {
    case 'clean_end':
      stop(cam, 'eufy/camera ended event livestream', {
        preemptedByViewer: false,
        initiator: 'eufy/camera-event-end',
      });
      arbitrate();
      break;
    case 'interrupted':
      log.warn(cam, outcome.warnMsg);
      void startLivestream(cam);
      break;
    case 'expired':
      stop(cam, 'eufy livestream stopped as hold/view timer expired', {
        preemptedByViewer: false,
        initiator: 'eufy/camera',
      });
      break;
    default:
      log.debug(cam, 'eufy confirmed livestream stopped (initiator=bridge/eufy)');
      break;
  }
}

/**
 * Returns the active external wake initiator token and backend label for log lines.
 *
 * @returns {{ initiator: 'eufy-ws'|'eufy-sdk', backendLabel: string }}
 */
function getExternalWakeLogMeta() {
  const initiator = cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK ? EUFY_ADAPTERS.EUFY_SDK : EUFY_ADAPTERS.EUFY_WS;
  return {initiator, backendLabel: resolveEufyBackendLabel(cfg.eufy_adapter)};
}

/**
 * Attempts to adopt a P2P livestream started externally via eufy-security-ws when the camera
 * is currently idle, outside the post-sleep guard window, and no sibling owns the station P2P slot.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {'adopted'|'occupied'|'ineligible'} Adoption outcome.
 */
function tryAdoptExternalP2pWake(cam, now) {
  if (!cam.canAdoptExternalWake(now, EXTERNAL_WAKE_GUARD_MS)) {
    return 'ineligible';
  }
  const allCams = getCams();
  const occupant = cam.findStationP2pOccupant(allCams);
  if (occupant) {
    log.warn(
      cam,
      'refusing external P2P wake adoption (station=' +
        cam.getStationKey() +
        ', occupant=' +
        occupant.getName() +
        ', activeMode=' +
        occupant.getActiveMode() +
        ')'
    );
    return 'occupied';
  }
  if (!cam.adoptExternalP2pWake(now, EXTERNAL_WAKE_GUARD_MS, allCams)) {
    return 'ineligible';
  }
  getMedia().pushFrameToEncoder(cam, now);
  const session = cam.getSession();
  const {initiator, backendLabel} = getExternalWakeLogMeta();
  log.info(
    cam,
    'WAKE (initiator=' +
      initiator +
      ', reason="external P2P wake - ' +
      backendLabel +
      '", station=' +
      cam.getStationKey() +
      ', priority=' +
      cam.getEffectivePriority(now) +
      ', session=' +
      session.getId() +
      ')'
  );
  getFrigate().frigateEvent(cam, DEFAULT_EXTERNAL_WAKE_EVENT, '');
  return 'adopted';
}

/**
 * Attempts to adopt an RTSP livestream started externally via eufy-security-ws when the camera
 * is currently idle, RTSP-capable, and outside the post-sleep guard window.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if the external RTSP stream was adopted.
 */
function tryAdoptExternalRtspWake(cam, now) {
  if (!cam.adoptExternalRtspWake(now, EXTERNAL_WAKE_GUARD_MS)) {
    return false;
  }
  const media = getMedia();
  media.pushFrameToEncoder(cam, now);
  const session = cam.getSession();
  const {initiator, backendLabel} = getExternalWakeLogMeta();
  log.info(
    cam,
    'WAKE [RTSP] (initiator=' +
      initiator +
      ', reason="external RTSP wake - ' +
      backendLabel +
      '", priority=' +
      cam.getEffectivePriority(now) +
      ', session=' +
      session.getId() +
      ')'
  );
  if (cam.canSpawnRtspDecoder()) {
    media.startRtspDecoder(cam);
  }
  getFrigate().frigateEvent(cam, DEFAULT_EXTERNAL_WAKE_EVENT, '');
  return true;
}

/**
 * Logs a livestream started event or extends the hold timer by HOLD_MS / 2 if the stream
 * re-triggered mid-session after MID_STREAM_RETRIGGER_GRACE_MS.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {string} label - Stream label ("eufy RTSP livestream" or "eufy livestream").
 */
function handleStreamStartedOrRetriggered(cam, label) {
  const now = Date.now();
  const session = cam.getSession();
  const sessionId = session.getId();
  const eventFiling = cam.getEventFiling();
  if (session.isMidStreamRetrigger(now, MID_STREAM_RETRIGGER_GRACE_MS)) {
    const {extended, extendMs, holdSecs} = cam.extendActiveHold(now, undefined, true);
    if (cam.shouldExtendFrigateEvent(now)) {
      getFrigate().frigateEvent(cam, session.getReason(), eventFiling.getPerson());
    }
    if (extended) {
      log.info(
        cam,
        label +
          ' re-triggered while active, extended hold by +' +
          Math.round(extendMs / MS_PER_SECOND) +
          's (holdExtendedTo=' +
          holdSecs +
          's, session=' +
          sessionId +
          ')'
      );
    } else {
      log.debug(cam, label + ' re-triggered while active (holdRemaining=' + holdSecs + 's, session=' + sessionId + ')');
    }
  } else {
    log.debug(cam, label + ' started (session=' + sessionId + ')');
  }
}

/**
 * Sends a single non-waking device.stop_livestream pulse when rapid wifiRssi updates arrive
 * while the camera session is idle after a completed session.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function forceStopWedgedP2pRadio(cam) {
  log.warn(
    cam,
    'detected wedged-awake P2P radio while idle (rapid wifiRssi updates while asleep) - ' +
      'forcing P2P stop to restore deep sleep'
  );
  const telemetry = cam.getTelemetry();
  const telemetryControl = getTelemetryControl();
  if (
    telemetryControl !== null &&
    typeof telemetryControl.setSpotlightEnabled === 'function' &&
    cam.canTurnOffStuckIdleLight(Date.now())
  ) {
    cam.setTurningOffStuckLight(true);
    log.warn(cam, 'turning off stuck spotlight during idle wifiRssi drain (light=false) to restore deep sleep');
    void telemetryControl
      .setSpotlightEnabled(cam, false)
      .then((res) => {
        if (res.ok) {
          telemetry.clearLightOn();
        }
      })
      .finally(() => {
        cam.setTurningOffStuckLight(false);
      });
  }
  const streamControl = getStreamControl();
  if (streamControl === null) {
    return;
  }
  cam.markP2pStopInFlight();
  setStationTransition(
    cam,
    getStationTransition(cam)
      .then(async () => {
        try {
          await streamControl.stopLiveStream(cam, 'wedged-idle-radio');
          await sleep(P2P_STOP_SETTLE_MS);
        } finally {
          cam.clearP2pStopInFlight();
        }
      })
      .catch(() => {
        cam.clearP2pStopInFlight();
      })
  );
}

/**
 * Handles an 'rtsp livestream started' event while the camera is not in an active live session,
 * queuing a BackfillJob or deferring a live wake during backfill playback and adopting idle wakes.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if the event was handled without falling through to unexpected-RTSP stop.
 */
function handleNonLiveRtspStreamStarted(cam, now) {
  if (cam.isWithinPostSleepGuard(now, EXTERNAL_WAKE_GUARD_MS)) {
    return true;
  }
  const extPrio = getEventPriority(DEFAULT_EXTERNAL_WAKE_EVENT);
  const session = cam.getSession();
  if (cam.shouldBackfillOnlyOnEvent() || session.isBackfillPlayback()) {
    cam.queueEventBackfill(now, {
      eventName: 'rtsp livestream started',
      personName: '',
      reason: 'rtsp livestream started',
      evPriority: extPrio,
      recordingActive: true,
    });
    if (!session.isActive()) {
      getMedia().pushFrameToEncoder(cam, now);
    } else {
      cam.routeHardwareTriggerDuringBackfill('rtsp livestream started', extPrio, now);
    }
    log.debug(cam, 'rtsp livestream started while idle/backfilling, queued/deferred follow-on event');
    return true;
  }
  if (!session.isActive() && tryAdoptExternalRtspWake(cam, now)) {
    log.debug(cam, 'eufy RTSP livestream started (session=' + session.getId() + ')');
    return true;
  }
  return false;
}

/**
 * Immediately re-wakes an active RTSP camera when its FFmpeg pull decoder exits or Eufy stops
 * the RTSP feed mid-session while the hold/view timer is still active.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number|null} code - FFmpeg exit code or 0 for WS event.
 * @param {string} reasonText - Exit reason or stderr summary.
 */
function handleRtspStreamDropped(cam, code, reasonText) {
  const session = cam.getSession();
  const sessionId = session.getId();
  if (!session.isCurrent(sessionId, STREAM_MODES.RTSP)) {
    return;
  }
  const now = Date.now();
  if (cam.isRtspDirect()) {
    const media = getMedia();
    const out = cam.evaluateRtspDirectDrop(code, reasonText, now);
    stop(cam, out.stopWhy, {preemptedByViewer: false, initiator: out.stopInitiator});
    if (out.disruptionChanged && out.statusLog) {
      (out.isReachableStandby ? log.info : log.warn)(cam, out.statusLog);
      media.renderCameraCards(cam);
    }
    if (media.resumeOfflineEncoder(cam, 'direct RTSP endpoint back online (404 standby)', now)) {
      return;
    }
    if (out.disruptionChanged) {
      media.pushFrameToEncoder(cam, now);
    }
    return;
  }
  if (!cam.shouldRewakeRtspOnDrop(now)) {
    const endWhy =
      reasonText && reasonText !== 'rtsp livestream stopped event'
        ? 'eufy ended RTSP livestream (code=' + code + ', info="' + reasonText + '")'
        : 'eufy ended RTSP livestream';
    stop(cam, endWhy, {preemptedByViewer: false, initiator: 'eufy/rtsp-end'});
    arbitrate();
    return;
  }
  const media = getMedia();
  const hadRecentStart = session.hasRecentRtspStartAttempt(now);
  const isRapidDrop = session.isRapidRtspDrop(now);
  media.stopDecoder(cam);
  const remainingSecs = cam.beginRtspRewake(now, RTSP_REWAKE_MIN_HOLD_MS);
  const rewakeCount = session.getRewakeCount();
  const eventFiling = cam.getEventFiling();
  if (cam.shouldExtendFrigateEvent(now)) {
    getFrigate().frigateEvent(cam, session.getReason(), eventFiling.getPerson());
  }
  media.renderCameraCards(cam);
  media.pushFrameToEncoder(cam, now);
  const rewakeLogFn =
    code !== 0 || isRapidDrop || rewakeCount >= RTSP_REPEATED_REWAKE_INFO_COUNT ? log.info : log.debug;
  rewakeLogFn(
    cam,
    'RTSP stream ended mid-session (code=' +
      code +
      ', info="' +
      reasonText +
      '", remainingHold=' +
      remainingSecs +
      's, rewakes=' +
      rewakeCount +
      '), immediately re-waking RTSP stream (session=' +
      sessionId +
      ')'
  );
  if (hadRecentStart) {
    session.scheduleRtspDecoderRetry(RTSP_RECENT_START_RETRY_DELAY_MS, () => {
      if (cam.canSpawnRtspDecoder(sessionId)) {
        getMedia().startRtspDecoder(cam);
      }
    });
    return;
  }
  void startRtspStream(cam);
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Event payload.
 */
function handleLivestreamVideoData(cam, e) {
  resumeOfflineCameraIfNeeded(cam, 'livestream video data');
  const session = cam.getSession();
  if (session.isBackfillPlayback()) {
    return;
  }
  if (!session.isActive()) {
    if (cam.isStoppingP2p()) {
      return;
    }
    const now = Date.now();
    const {shouldStop, sleptAgo} = cam.shouldStopUnsolicitedVideo(now, UNSOLICITED_VIDEO_STOP_DELAY_MS);
    if (shouldStop) {
      cam.markUnsolicitedVideoStopped(now);
      log.warn(
        cam,
        'received video while inactive, forcing stop of late stream ' +
          '(initiator=bridge, cause=eufy_unsolicited_video, sleptAgo=' +
          sleptAgo +
          ')'
      );
      const streamControl = getStreamControl();
      if (streamControl !== null) {
        void streamControl.stopLiveStream(cam, 'unsolicited-video');
      }
    }
    return;
  }
  getMedia().onVideo(cam, e);
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Event payload.
 */
function handleLivestreamAudioData(cam, e) {
  const session = cam.getSession();
  if (!session.isBackfillPlayback()) {
    getMedia().onAudio(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleRtspLivestreamStarted(cam) {
  const attempt = cam.captureSessionAttempt(STREAM_MODES.RTSP, getCams());
  const sessionId = attempt.id;
  const session = cam.getSession();
  const rtspControl = getRtspControl();
  if (attempt.isCurrent()) {
    const now = Date.now();
    if (!cam.getRtspUrl() && rtspControl !== null) {
      void rtspControl.refreshMissingRtspUrl(cam, attempt);
    }
    if (cam.canSpawnRtspDecoder()) {
      getMedia().startRtspDecoder(cam);
    }
    const retriggered = session.isMidStreamRetrigger(now, MID_STREAM_RETRIGGER_GRACE_MS);
    if (retriggered || !session.isLikelyRtspRpcEcho(now)) {
      resumeOfflineCameraIfNeeded(cam, 'rtsp livestream started');
      session.markDeviceHeard();
    }
    if (!session.isEstablishedRtsp() || retriggered) {
      handleStreamStartedOrRetriggered(cam, 'eufy RTSP livestream');
    }
    return;
  }
  resumeOfflineCameraIfNeeded(cam, 'rtsp livestream started');
  session.markDeviceHeard();
  if (!session.isActiveLive() && handleNonLiveRtspStreamStarted(cam, Date.now())) {
    return;
  }
  const {shouldStopRtsp, shouldDisableRtspProp, shouldRestartP2p} = cam.evaluateUnexpectedRtspStart();
  if (shouldStopRtsp) {
    cam.markUnexpectedRtspStarted();
  }
  if (shouldDisableRtspProp) {
    log.warn(
      cam,
      'received RTSP livestream started while in P2P/idle mode, forcing RTSP stop and disabling rtspStream'
    );
    if (rtspControl !== null) {
      void rtspControl.setRtspEnabled(cam, false);
    }
  } else {
    log.debug(cam, 'ignoring RTSP livestream started event while in P2P/idle mode');
  }
  if (shouldStopRtsp && rtspControl !== null) {
    void rtspControl.stopRtspStream(cam, 'unexpected-rtsp').then(() => {
      if (shouldRestartP2p && session.isCurrent(sessionId, STREAM_MODES.P2P) && !session.hasGotVideo()) {
        getMedia().stopDecoder(cam);
        void startLivestream(cam);
      }
    });
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleRtspLivestreamStopped(cam) {
  const session = cam.getSession();
  const sessionId = session.getId();
  const backfill = cam.getBackfill();
  if (session.isCurrent(sessionId, STREAM_MODES.RTSP)) {
    handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
  } else if (!session.isActiveLive() && backfill.hasPending()) {
    cam.recordMotionCleared(Date.now(), {
      settleMs: EUFY_CLEARED_SETTLE_MS,
      minVideoMs: MIN_EVENT_VIDEO_DURATION_MS,
      eventName: 'rtsp livestream started',
    });
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleLivestreamStarted(cam) {
  resumeOfflineCameraIfNeeded(cam, 'livestream started');
  const session = cam.getSession();
  session.markDeviceHeard();
  if (session.isBackfillPlayback()) {
    return;
  }
  if (!session.isActive()) {
    const now = Date.now();
    if (cam.isWithinPostSleepGuard(now, EXTERNAL_WAKE_GUARD_MS)) {
      return;
    }
    const adoptOutcome = tryAdoptExternalP2pWake(cam, now);
    if (adoptOutcome === 'adopted') {
      log.debug(cam, 'eufy livestream started (session=' + session.getId() + ')');
      return;
    }
    if (adoptOutcome === 'occupied') {
      return;
    }
    if (cam.shouldBackfillOnlyOnEvent()) {
      cam.queueEventBackfill(now, {
        eventName: 'livestream started',
        personName: '',
        reason: 'livestream started',
        evPriority: getEventPriority(DEFAULT_EXTERNAL_WAKE_EVENT),
        recordingActive: true,
      });
      getMedia().pushFrameToEncoder(cam, now);
      log.debug(cam, 'livestream started while idle in backfill mode, queued/extended BackfillJob');
      return;
    }
    log.warn(
      cam,
      'eufy livestream started after session was already closed/canceled, forcing immediate stop ' +
        '(initiator=bridge, cause=eufy_late_start)'
    );
    const streamControl = getStreamControl();
    if (streamControl !== null) {
      void streamControl.stopLiveStream(cam, 'late-start');
    }
    return;
  }
  session.markP2pStreamReady(Date.now(), false);
  handleStreamStartedOrRetriggered(cam, 'eufy livestream');
}

module.exports = {
  EUFY_CLEARED_SETTLE_MS,
  handleLivestreamStoppedEvent,
  forceStopWedgedP2pRadio,
  handleRtspStreamDropped,
  handleLivestreamVideoData,
  handleLivestreamAudioData,
  handleRtspLivestreamStarted,
  handleRtspLivestreamStopped,
  handleLivestreamStarted,
};
