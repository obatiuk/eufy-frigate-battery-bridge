// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Eufy WebSocket event router: frozen device event dispatch table, station/driver event
 * handling, external RTSP/P2P stream adoption, mid-session RTSP re-wakes, and wedged-radio stops.
 */
'use strict';

const {STREAM_MODES, sleep, getEventPriority} = require('../../config');
const {log} = require('../../logger');
const {WAKE_KINDS} = require('../../domain/camera');
const {ManagedTimer} = require('../../domain/timers');
const {renderCameraCards} = require('../../overlay/card-renderer');
const {pushFrameToEncoder, resumeOfflineEncoder} = require('../../media/encoder');
const {startRtspDecoder, stopDecoder, onVideo, onAudio} = require('../../media/decoder');
const {frigateEvent} = require('../frigate-client');
const {
  call,
  setCameraProperty,
  isWsReady,
  isWsSettledForEvents,
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  refreshMissingRtspUrlOnStart,
  isStationRecycling,
  noteStationActivity,
  scheduleStationReconnect,
  updateStationHealth,
  extractRecognizedPerson,
} = require('../eufy-client');
const {
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  MIN_EVENT_VIDEO_DURATION_MS,
  MS_PER_SECOND,
  orchestratorContext,
  getCams,
  findCameraBySerial,
  isShuttingDown,
  getStationTransition,
  setStationTransition,
  resumeOfflineCameraIfNeeded,
} = require('./context');
const {trigger, startRtspStream, startLivestream, stop} = require('./wake');
const {arbitrate} = require('./arbitration');
const {handleDatabaseQueryResult, handleDownloadFinishedEvent} = require('./backfill-queue');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../eufy/ws-transport").EufyWsEventPayload} EufyWsEventPayload */

const MID_STREAM_RETRIGGER_GRACE_MS = 5000;
const EUFY_CLEARED_SETTLE_MS = 5000;
const MIN_CLEAN_EVENT_VIDEO_MS = 3000;
const EXTERNAL_WAKE_GUARD_MS = 3000;
const UNSOLICITED_VIDEO_STOP_DELAY_MS = 3000;
const WS_READY_EVENT_SETTLE_MS = 5000;
const STATION_RECONNECT_TELEMETRY_DELAY_MS = 3000;
const RTSP_REWAKE_MIN_HOLD_MS = 20000;
const RTSP_RECENT_START_RETRY_DELAY_MS = 750;

/**
 * Handles station-level events ('close', 'connection error', 'connect', and database query results).
 *
 * @param {EufyWsEventPayload} e - Station event object from eufy-security-ws.
 */
function handleStationEvent(e) {
  const stationSn = typeof e.serialNumber === 'string' ? e.serialNumber : '';
  const stationId = stationSn || 'homebase';
  const stationCams = getCams().filter((cam) => cam.isOnStation(stationSn));
  switch (e.event) {
    case 'close':
    case 'connection error': {
      if (stationCams.length === 0) {
        return;
      }
      if (isStationRecycling(stationSn)) {
        log.debug(
          'bridge',
          'ignoring HomeBase station (' + stationId + ') ' + e.event + ' during active station recycle'
        );
        return;
      }
      updateStationHealth(stationId, false);
      scheduleStationReconnect(stationSn);
      log.warn('bridge', 'HomeBase station (' + stationId + ') P2P disconnected or restarting (' + e.event + ')');
      for (const c of stationCams) {
        if (c.handleStationDisconnected('station_disconnected')) {
          stop(c, 'Station (' + stationId + ') P2P disconnected/restarting', {
            preemptedByViewer: false,
            initiator: 'error/station-disconnect',
          });
        }
      }
      break;
    }
    case 'connect': {
      if (stationCams.length === 0) {
        return;
      }
      const recycling = isStationRecycling(stationSn);
      noteStationActivity(stationId);
      for (const c of stationCams) {
        c.resetStationSyncFlags();
        const session = c.getSession();
        if (!recycling && session.isCurrent(session.getId(), STREAM_MODES.RTSP) && !session.isEstablishedRtsp()) {
          void startRtspStream(c);
        }
      }
      log.info('bridge', 'HomeBase station (' + stationId + ') P2P connected');
      new ManagedTimer().after(STATION_RECONNECT_TELEMETRY_DELAY_MS, () => {
        if (isWsReady() && !isShuttingDown()) {
          void fetchAllCameraTelemetry();
        }
      });
      break;
    }
    default:
      if (typeof e.event === 'string' && e.event.includes('database query')) {
        handleDatabaseQueryResult(e);
      }
      break;
  }
}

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
  stopDecoder(cam);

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
 * Handles Eufy motion/person/pet/ring trigger events (both state=true start and state=false end).
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Trigger event payload from eufy-security-ws.
 */
function handleTriggerEvent(cam, e) {
  const now = Date.now();
  const evName = String(e.event || '');
  const personName = extractRecognizedPerson(e);
  if (cam.isDuplicateTriggerEvent(evName, e.state !== false, {personName, now})) {
    return;
  }
  const backfill = cam.getBackfill();
  if (e.state === false) {
    const shortenedSecs = cam.recordMotionCleared(now, {
      settleMs: EUFY_CLEARED_SETTLE_MS,
      minVideoMs: MIN_EVENT_VIDEO_DURATION_MS,
      eventName: evName,
    });
    if (shortenedSecs !== null) {
      log.info(cam, 'eufy reported activity cleared (event="' + evName + '"), ending stream in ' + shortenedSecs + 's');
      return;
    }
    const {isInfo, logMsg} = backfill.evaluateAfterMotionCleared(evName);
    if (isInfo) {
      log.info(cam, logMsg);
    } else {
      log.debug(cam, logMsg);
    }
    return;
  }

  const session = cam.getSession();
  if (e.state === true && isWsSettledForEvents(now, WS_READY_EVENT_SETTLE_MS)) {
    resumeOfflineCameraIfNeeded(cam, 'event "' + evName + '"');
    cam.prepareForMotionTrigger();
    const triggerDesc = personName ? evName + ' (' + personName + ')' : evName;
    const evPrio = getEventPriority(evName);
    cam.queueEventBackfill(now, {
      eventName: evName,
      personName,
      reason: triggerDesc,
      evPriority: evPrio,
      recordingActive: true,
    });
    if (cam.shouldBackfillOnlyOnEvent()) {
      pushFrameToEncoder(cam, now);
      log.info(
        cam,
        'event trigger "' +
          triggerDesc +
          '" queued for HomeBase clip backfill (backfill_only=true, skipping live wake to conserve battery)'
      );
      return;
    }
    if (session.isBackfillPlayback()) {
      const route = cam.routeHardwareTriggerDuringBackfill(triggerDesc, evPrio, now);
      log.info(cam, 'event trigger "' + triggerDesc + '" ' + route + ' while active backfill playback finishes');
      return;
    }
    const holdDuration = cam.getEventHoldMs();
    trigger(cam, {
      reason: triggerDesc,
      ms: holdDuration,
      kind: WAKE_KINDS.MOTION,
      initiator: 'eufy-event',
      evPriority: evPrio,
    });
    if (session.isActiveLive()) {
      frigateEvent(cam, evName, personName);
    }
  }
}

/**
 * Attempts to adopt a P2P livestream started externally via eufy-security-ws when the camera
 * is currently idle and outside the post-sleep guard window.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if the external P2P stream was adopted.
 */
function tryAdoptExternalP2pWake(cam, now) {
  if (!cam.adoptExternalP2pWake(now, EXTERNAL_WAKE_GUARD_MS)) {
    return false;
  }
  pushFrameToEncoder(cam, now);
  const session = cam.getSession();
  log.info(
    cam,
    'WAKE (initiator=eufy-ws, reason="external P2P wake - eufy-security-ws", station=' +
      cam.getStationKey() +
      ', priority=' +
      cam.getEffectivePriority(now) +
      ', session=' +
      session.getId() +
      ')'
  );
  frigateEvent(cam, DEFAULT_EXTERNAL_WAKE_EVENT, '');
  return true;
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
  pushFrameToEncoder(cam, now);
  const session = cam.getSession();
  log.info(
    cam,
    'WAKE [RTSP] (initiator=eufy-ws, reason="external RTSP wake - eufy-security-ws", priority=' +
      cam.getEffectivePriority(now) +
      ', session=' +
      session.getId() +
      ')'
  );
  if (cam.canSpawnRtspDecoder()) {
    startRtspDecoder(cam);
  }
  frigateEvent(cam, DEFAULT_EXTERNAL_WAKE_EVENT, '');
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
      frigateEvent(cam, session.getReason(), eventFiling.getPerson());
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
  const serial = cam.getSerial();
  log.warn(
    cam,
    'detected wedged-awake P2P radio while idle (rapid wifiRssi updates while asleep) - ' +
      'forcing P2P stop to restore deep sleep'
  );
  const telemetry = cam.getTelemetry();
  if (cam.canTurnOffStuckIdleLight(Date.now())) {
    cam.setTurningOffStuckLight(true);
    log.warn(cam, 'turning off stuck spotlight during idle wifiRssi drain (light=false) to restore deep sleep');
    void setCameraProperty(cam, 'light', false)
      .then((ok) => {
        if (ok) {
          telemetry.clearLightOn();
        }
      })
      .finally(() => {
        cam.setTurningOffStuckLight(false);
      });
  }
  cam.markP2pStopInFlight();
  setStationTransition(
    cam,
    getStationTransition(cam)
      .then(async () => {
        try {
          await call({command: 'device.stop_livestream', serialNumber: serial});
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
      pushFrameToEncoder(cam, now);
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
    const out = cam.evaluateRtspDirectDrop(code, reasonText, now);
    stop(cam, out.stopWhy, {preemptedByViewer: false, initiator: out.stopInitiator});
    if (out.disruptionChanged && out.statusLog) {
      (out.isReachableStandby ? log.info : log.warn)(cam, out.statusLog);
      renderCameraCards(cam);
    }
    if (resumeOfflineEncoder(cam, 'direct RTSP endpoint back online (404 standby)', now)) {
      return;
    }
    if (out.disruptionChanged) {
      pushFrameToEncoder(cam, now);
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
  const hadRecentStart = session.hasRecentRtspStartAttempt(now);
  stopDecoder(cam);
  const remainingSecs = cam.beginRtspRewake(now, RTSP_REWAKE_MIN_HOLD_MS);
  const eventFiling = cam.getEventFiling();
  if (cam.shouldExtendFrigateEvent(now)) {
    frigateEvent(cam, session.getReason(), eventFiling.getPerson());
  }
  renderCameraCards(cam);
  pushFrameToEncoder(cam, now);
  const rewakeLogFn = code === 0 ? log.debug : log.info;
  rewakeLogFn(
    cam,
    'RTSP stream ended mid-session (code=' +
      code +
      ', info="' +
      reasonText +
      '", remainingHold=' +
      remainingSecs +
      's), immediately re-waking RTSP stream (session=' +
      sessionId +
      ')'
  );
  if (hadRecentStart) {
    session.scheduleRtspDecoderRetry(RTSP_RECENT_START_RETRY_DELAY_MS, () => {
      if (cam.canSpawnRtspDecoder(sessionId)) {
        startRtspDecoder(cam);
      }
    });
    return;
  }
  void startRtspStream(cam);
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Event payload.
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
      void call({command: 'device.stop_livestream', serialNumber: cam.getSerial()});
    }
    return;
  }
  onVideo(cam, e);
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Event payload.
 */
function handleLivestreamAudioData(cam, e) {
  const session = cam.getSession();
  if (!session.isBackfillPlayback()) {
    onAudio(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Event payload.
 */
function handleDownloadVideoData(cam, e) {
  const session = cam.getSession();
  if (session.isCurrent(session.getId(), STREAM_MODES.DOWNLOAD)) {
    onVideo(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Event payload.
 */
function handleDownloadAudioData(cam, e) {
  const session = cam.getSession();
  if (session.isCurrent(session.getId(), STREAM_MODES.DOWNLOAD)) {
    onAudio(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleDownloadStarted(cam) {
  const session = cam.getSession();
  const sessionId = session.getId();
  if (!session.isCurrent(sessionId, STREAM_MODES.DOWNLOAD)) {
    void call({command: 'device.cancel_download', serialNumber: cam.getSerial()});
    return;
  }
  session.markP2pStreamReady(Date.now(), false);
  log.debug(cam, 'eufy clip download started (session=' + sessionId + ')');
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleRtspLivestreamStarted(cam) {
  const attempt = cam.captureSessionAttempt(STREAM_MODES.RTSP, getCams());
  const sessionId = attempt.id;
  const serial = cam.getSerial();
  const session = cam.getSession();
  if (attempt.isCurrent()) {
    const now = Date.now();
    if (!cam.getRtspUrl()) {
      void refreshMissingRtspUrlOnStart(cam, attempt);
    }
    if (cam.canSpawnRtspDecoder()) {
      startRtspDecoder(cam);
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
    void setCameraProperty(cam, 'rtspStream', false);
  } else {
    log.debug(cam, 'ignoring RTSP livestream started event while in P2P/idle mode');
  }
  if (shouldStopRtsp) {
    void call({command: 'device.stop_rtsp_livestream', serialNumber: serial}).then(() => {
      if (shouldRestartP2p && session.isCurrent(sessionId, STREAM_MODES.P2P) && !session.hasGotVideo()) {
        stopDecoder(cam);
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
    if (tryAdoptExternalP2pWake(cam, now)) {
      log.debug(cam, 'eufy livestream started (session=' + session.getId() + ')');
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
      pushFrameToEncoder(cam, now);
      log.debug(cam, 'livestream started while idle in backfill mode, queued/extended BackfillJob');
      return;
    }
    log.warn(
      cam,
      'eufy livestream started after session was already closed/canceled, forcing immediate stop ' +
        '(initiator=bridge, cause=eufy_late_start)'
    );
    void call({command: 'device.stop_livestream', serialNumber: cam.getSerial()});
    return;
  }
  session.markP2pStreamReady(Date.now(), false);
  handleStreamStartedOrRetriggered(cam, 'eufy livestream');
}

const PARTIAL_PROPERTY_SYNC_OPTIONS = Object.freeze({allowCardRebuild: false, fullSync: false});

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyWsEventPayload} e - Event payload.
 */
function handlePropertyChanged(cam, e) {
  noteStationActivity(cam.getStationSerial());
  const session = cam.getSession();
  session.markDeviceHeard();
  const telemetry = cam.getTelemetry();
  const prevRssi = telemetry.getRssi();
  const propName = typeof e.name === 'string' ? e.name : '';
  if (propName && isTrackedPropertyEvent(propName)) {
    applyDeviceProperties(cam, {[propName]: e.value}, PARTIAL_PROPERTY_SYNC_OPTIONS);
  }
  if (propName === 'wifiRssi' && telemetry.getRssi() !== prevRssi && cam.recordIdleRssiChange(Date.now())) {
    forceStopWedgedP2pRadio(cam);
  }
  const mappedTriggerEvent = propName ? resolvePropertyTriggerEvent(propName) : null;
  if (mappedTriggerEvent && typeof e.value === 'boolean' && cam.shouldTriggerOnEvent(mappedTriggerEvent)) {
    handleTriggerEvent(cam, {
      event: mappedTriggerEvent,
      state: e.value,
      serialNumber: cam.getSerial(),
    });
  }
}

/**
 * Frozen dispatch table mapping canonical Eufy device event names to their per-camera handlers.
 *
 * @type {Readonly<Record<string, (cam: Camera, e: EufyWsEventPayload) => void>>}
 */
const DEVICE_EVENT_HANDLERS = Object.freeze({
  'livestream video data': handleLivestreamVideoData,
  'livestream audio data': handleLivestreamAudioData,
  'download video data': handleDownloadVideoData,
  'download audio data': handleDownloadAudioData,
  'download started': (cam) => handleDownloadStarted(cam),
  'download finished': (cam) => handleDownloadFinishedEvent(cam),
  'rtsp livestream started': (cam) => handleRtspLivestreamStarted(cam),
  'rtsp livestream stopped': (cam) => handleRtspLivestreamStopped(cam),
  'livestream started': (cam) => handleLivestreamStarted(cam),
  'livestream stopped': (cam) => handleLivestreamStoppedEvent(cam),
  'property changed': handlePropertyChanged,
});

/**
 * Handles eufy-security-ws cloud driver and push notification connectivity events, updating cloud
 * poll suppression and emitting edge-triggered WARN/INFO logs once per outage episode.
 *
 * @param {EufyWsEventPayload} e - Driver event object from eufy-security-ws.
 */
function handleDriverEvent(e) {
  switch (e.event) {
    case 'disconnect': {
      noteCloudDriverDisconnected();
      const logDisconnect = orchestratorContext.acquireDriverDisconnectLog() ? log.warn : log.debug;
      logDisconnect(
        'bridge',
        'eufy-security-ws cloud driver disconnected (WAN/cloud outage); ' +
          'preserving local HomeBase P2P and direct RTSP streams'
      );
      break;
    }
    case 'connect': {
      orchestratorContext.clearDriverDisconnectLog();
      noteCloudDriverConnected();
      if (isWsReady() && !isShuttingDown()) {
        log.info('bridge', 'eufy-security-ws cloud driver connected, refreshing camera telemetry');
        void fetchAllCameraTelemetry(false);
      }
      break;
    }
    case 'push disconnect': {
      const logPushDisconnect = orchestratorContext.acquirePushDisconnectLog() ? log.warn : log.debug;
      logPushDisconnect(
        'bridge',
        'eufy-security-ws push notification channel disconnected (cloud push triggers paused during WAN outage)'
      );
      break;
    }
    case 'push connect': {
      if (orchestratorContext.consumePushRecoveryLog()) {
        log.info('bridge', 'eufy-security-ws push notification channel reconnected');
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Handles incoming event notifications from eufy-security-ws.
 *
 * @param {EufyWsEventPayload} eventPayload - Event object from eufy-security-ws.
 */
function onEvent(eventPayload) {
  if (isShuttingDown()) {
    return;
  }
  const e = eventPayload;
  if (
    e.event === 'device added' &&
    e.device &&
    typeof e.device === 'object' &&
    typeof e.device.serialNumber === 'string' &&
    e.device.serialNumber
  ) {
    const cam = findCameraBySerial(e.device.serialNumber);
    if (cam && cam.usesEufyWs()) {
      applyDeviceProperties(cam, e.device);
    }
    return;
  }
  if (e.source === 'station') {
    handleStationEvent(e);
    return;
  }
  if (e.source === 'driver') {
    handleDriverEvent(e);
    return;
  }

  const cam = findCameraBySerial(String(e.serialNumber || ''));
  if (!cam || !cam.usesEufyWs()) {
    return;
  }

  const evName = typeof e.event === 'string' ? e.event : '';
  const handler = evName && Object.hasOwn(DEVICE_EVENT_HANDLERS, evName) ? DEVICE_EVENT_HANDLERS[evName] : null;
  if (handler) {
    handler(cam, e);
    return;
  }
  if (evName && cam.shouldTriggerOnEvent(evName)) {
    handleTriggerEvent(cam, e);
  }
}

module.exports = {
  DEVICE_EVENT_HANDLERS,
  onEvent,
  handleRtspStreamDropped,
};
