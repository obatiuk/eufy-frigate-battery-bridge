// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Periodic 500ms orchestrator housekeeping tick: early-sleep checks, Frigate hold extensions,
 * startup snapshot probes, stuck-spotlight conservation, and RTSP/P2P/download watchdogs.
 */
'use strict';

const {cfg, STREAM_MODES} = require('../infra/config');
const {EUFY_ADAPTERS} = require('../infra/config/constants');
const {log, formatErrorMessage} = require('../infra/logger');
const {WAKE_KINDS, DOWNLOAD_COMPLETED_INITIATOR} = require('../domain/camera');
const {FRIGATE_CAMERA_STATES} = require('../domain/frigate-states');
const {
  MIN_EVENT_VIDEO_DURATION_MS,
  MS_PER_SECOND,
  STOP_INITIATORS,
  orchestratorContext,
  getCams,
  isShuttingDown,
  isPlatformReady,
  canRunStartupProbeNow,
  getTelemetryControl,
  invokePtzLiveReady,
  getMedia,
  getFrigate,
} = require('./context');
const {trigger, startRtspStream, startLivestream, stop} = require('./wake');
const {arbitrate} = require('./arbitrator');
const {hasPendingBackfillWork, processBackfillQueue} = require('./backfill');
const {handleRtspStreamDropped} = require('./livestream-events');

/** @typedef {import("../domain/camera").Camera} Camera */

const DOWNLOAD_NO_VIDEO_TIMEOUT_MS = 10000;
const SDK_DOWNLOAD_NO_VIDEO_TIMEOUT_MS = 45000;
const HOUSEKEEPING_INTERVAL_MS = 500;
const STARTUP_PROBE_READY_DELAY_MS = 6000;
const STARTUP_PROBE_HOLD_MS = 25000;

/**
 * Clears per-step housekeeping error rate-limit state (used by unit and regression tests).
 */
function resetHousekeepingErrorState() {
  orchestratorContext.resetHousekeepingErrors();
}

/**
 * Logs an operational error thrown inside a housekeeping step, rate-limiting repeated ERROR lines
 * per scope+step to once every 30s so a deterministic camera bug never floods container logs.
 *
 * @param {{scope: Camera|string, step: string, err: unknown, now?: number}} details - Error context.
 */
function logHousekeepingError({scope, step, err, now = Date.now()}) {
  const scopeName =
    scope && typeof scope === 'object' && typeof scope.getScopeName === 'function'
      ? scope.getScopeName()
      : String(scope || 'bridge');
  const {allowed, suppressed} = orchestratorContext.evaluateHousekeepingError(scopeName + ':' + step, now);
  if (!allowed) {
    log.debug(scope, 'housekeeping ' + step + ' failed (rate-limited): ' + formatErrorMessage(err));
    return;
  }
  const suppressedSuffix = suppressed > 0 ? ' (suppressed ' + suppressed + ' repeats)' : '';
  log.error(scope, 'housekeeping ' + step + ' failed' + suppressedSuffix + ': ' + formatErrorMessage(err, true));
}

/**
 * Evaluates whether an active motion-woken camera can go to sleep early to conserve battery.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
async function evaluateEarlySleep(cam, now) {
  const {due, clearedByEufy} = cam.checkEarlySleepDue(now);
  if (!due) {
    return;
  }
  const frigate = getFrigate();
  cam.markEarlySleepChecked(now);

  const session = cam.getSession();
  const mySession = session.getId();
  const isCurrent = () => session.isCurrent(mySession);
  const frigateState = await frigate.isFrigateCameraIdle(cam, undefined, isCurrent);
  if (!isCurrent()) {
    return;
  }
  const checkNow = Date.now();
  if (frigateState === FRIGATE_CAMERA_STATES.IDLE && cam.canSleepEarlyOnIdle(checkNow, MIN_EVENT_VIDEO_DURATION_MS)) {
    const quietSecs = session.markEarlySleep(checkNow);
    const initiator = clearedByEufy ? 'bridge-early-sleep/eufy-cleared' : 'bridge-early-sleep/quiet-timeout';
    stop(cam, 'motion cleared early (battery saver, quietFor=' + quietSecs + 's, frigateIdle=true)', {
      preemptedByViewer: false,
      initiator,
    });
    arbitrate();
  }
}

/**
 * Checks whether an active camera stream that is near or at hold/event expiry still has an
 * in-progress object detection in Frigate, extending the hold by HOLD_MS / 2 up to MAX_MS.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} [clockNow] - Optional synthetic timestamp in milliseconds; uses Date.now() when omitted.
 */
async function evaluateActiveHoldExtension(cam, clockNow) {
  const pollNow = clockNow === undefined ? Date.now() : clockNow;
  const {shouldPoll, needsTimeoutExtendCheck} = cam.evaluateFrigateHoldOrBackfillPoll(pollNow);
  if (!shouldPoll) {
    return;
  }
  const frigate = getFrigate();
  cam.markFrigateExtendChecked(pollNow);

  const session = cam.getSession();
  const mySession = session.getId();
  const isCurrent = () => session.isCurrent(mySession);
  cam.setExtendCheckInFlight(true);
  const eventFiling = cam.getEventFiling();
  try {
    const frigateState = await frigate.isFrigateCameraIdle(cam, clockNow, isCurrent);
    if (!isCurrent()) {
      return;
    }
    const extNow = clockNow === undefined ? Date.now() : clockNow;
    const hwActive = cam.hasActiveHardwareTriggers(extNow);
    const frigateActive = frigateState === FRIGATE_CAMERA_STATES.ACTIVE;
    if (frigateActive) {
      cam.confirmFrigateObjectDetected(extNow);
    }
    if ((!frigateActive && !hwActive) || !needsTimeoutExtendCheck) {
      return;
    }

    const {extended, extendMs, holdSecs} = cam.extendActiveHold(extNow);
    if (
      cam.shouldExtendFrigateEvent(extNow) &&
      cam.isFrigateEventRenewalDue(extNow) &&
      !cam.hasInProgressFrigateObject(extNow)
    ) {
      frigate.frigateEvent(cam, session.getReason(), eventFiling.getPerson());
    }
    if (!extended) {
      return;
    }
    const liveSecs = session.getLiveDurationSecs(extNow);
    const reasonLabel = frigateActive
      ? 'active object still in progress in Frigate'
      : 'eufy hardware trigger still active';
    log.info(
      cam,
      reasonLabel +
        ', extended stream hold by +' +
        Math.round(extendMs / MS_PER_SECOND) +
        's (holdExtendedTo=' +
        holdSecs +
        's, live=' +
        liveSecs +
        's)'
    );
  } finally {
    if (session.isCurrent(mySession)) {
      cam.setExtendCheckInFlight(false);
      const finishNow = clockNow === undefined ? Date.now() : clockNow;
      if (session.hasExpiredLiveHold(finishNow)) {
        arbitrate(finishNow);
      }
    }
  }
}

/**
 * Checks health, non-destructive wake retries, and timeout conditions for an active RTSP camera session.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function checkRtspSessionHealth(cam, now) {
  const session = cam.getSession();
  const retryAction =
    cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK ? 'cycling rtspStream and refreshing RTSP URL' : undefined;
  const {action, killStalledDec, logMsg} = session.evaluateRtspHealth(now, retryAction ? {retryAction} : undefined);
  switch (action) {
    case 'retry':
      log.debug(cam, logMsg);
      if (killStalledDec) {
        getMedia().stopDecoder(cam);
      } else {
        session.clearRtspRetryTimer();
      }
      void startRtspStream(cam);
      break;
    case 'timeout':
      stop(cam, logMsg, {preemptedByViewer: false, initiator: STOP_INITIATORS.RTSP_WAKE_TIMEOUT});
      arbitrate();
      break;
    case 'dropped':
      handleRtspStreamDropped(cam, null, logMsg);
      break;
    default:
      break;
  }
}

/**
 * Checks completion and timeout conditions for an active backfill download session.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function checkDownloadSessionHealth(cam, now) {
  if (cam.isDownloadComplete(now)) {
    stop(cam, 'post-event clip download stream completed', {
      preemptedByViewer: false,
      initiator: DOWNLOAD_COMPLETED_INITIATOR,
    });
    arbitrate(now);
    void processBackfillQueue(now);
    return;
  }
  const downloadTimeoutMs =
    cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK ? SDK_DOWNLOAD_NO_VIDEO_TIMEOUT_MS : DOWNLOAD_NO_VIDEO_TIMEOUT_MS;
  if (cam.hasDownloadTimedOut(now, downloadTimeoutMs)) {
    log.warn(
      cam,
      'post-event clip download timed out with no video after ' + Math.round(downloadTimeoutMs / MS_PER_SECOND) + 's'
    );
    stop(cam, 'post-event clip download timed out', {
      preemptedByViewer: false,
      initiator: 'error/download-timeout',
    });
    arbitrate(now);
  }
}

/**
 * Checks watchdog stall and retry conditions for an active P2P livestream session.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function checkP2pSessionHealth(cam, now) {
  const {action, logMsg} = cam.evaluateP2pHealth(now);
  switch (action) {
    case 'expired':
      stop(cam, logMsg, {preemptedByViewer: false, initiator: 'eufy/camera'});
      break;
    case 'timeout':
      stop(cam, logMsg, {preemptedByViewer: false, initiator: 'error/watchdog-timeout'});
      break;
    case 'retry':
      log.warn(cam, logMsg);
      getMedia().stopDecoder(cam);
      void startLivestream(cam);
      break;
    default:
      break;
  }
}

/**
 * Evaluates max-duration caps and launches a final Frigate hold-extension check before
 * arbitrate() stops cameras whose live hold window just reached expiry on this tick.
 *
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [clockNow] - Optional synthetic timestamp in milliseconds.
 */
function prepareExpiredCameraHolds(now, clockNow) {
  for (const cam of getCams()) {
    try {
      const session = cam.getSession();
      if (!session.hasExpiredLiveHold(now)) {
        continue;
      }
      const maxDurReason = session.expireMaxDurationHold(now);
      if (maxDurReason) {
        stop(cam, maxDurReason, {preemptedByViewer: false, initiator: STOP_INITIATORS.MAX_LIMIT});
        continue;
      }
      const viewMaxReason = session.getViewMaxDurationReason(now);
      if (viewMaxReason) {
        stop(cam, viewMaxReason, {preemptedByViewer: false, initiator: STOP_INITIATORS.VIEW_LIMIT});
        continue;
      }
      void evaluateActiveHoldExtension(cam, clockNow).catch((err) =>
        logHousekeepingError({scope: cam, step: 'hold-extend', err})
      );
    } catch (err) {
      logHousekeepingError({scope: cam, step: 'expire-hold', err, now});
    }
  }
}

/**
 * Executes one per-camera idle or active session health step inside runHousekeepingTick.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} [clockNow] - Optional synthetic timestamp in milliseconds.
 */
function inspectCameraOnTick(cam, now, clockNow) {
  cam.advanceSessionCooldown(now);
  const eventFiling = cam.getEventFiling();
  eventFiling.refresh(now);
  if (cam.checkDirectRtspVideoStability(now)) {
    getMedia().resumeOfflineEncoder(cam, 'direct RTSP stream stabilized', now);
  } else if (cam.evaluateSustainedLinkOffline(now)) {
    const media = getMedia();
    media.renderCameraCards(cam);
    media.stopEncoder(cam);
  }
  const privacyMaskInspector = orchestratorContext.getPrivacyMaskInspector();
  if (privacyMaskInspector && cam.hasPrivacyMasks()) {
    privacyMaskInspector(cam, now);
  }
  const session = cam.getSession();
  const telemetry = cam.getTelemetry();
  if (!session.isActive()) {
    if (cam.shouldStartRtspDirectSession(now)) {
      void startRtspStream(cam, now);
      return;
    }
    const telemetryControl = getTelemetryControl();
    if (isPlatformReady() && telemetryControl !== null && cam.canTurnOffStuckIdleLight(now)) {
      if (typeof telemetryControl.setSpotlightEnabled !== 'function') {
        cam.warnUnsupportedTuningOnce('track_stuck_spotlight', 'supportsSpotlightControl');
        return;
      }
      cam.setTurningOffStuckLight(true);
      log.warn(cam, 'turning off stuck spotlight while idle (light=false) to restore deep sleep');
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
    return;
  }
  if (session.hasExpiredLiveHold(now) && cam.isExtendCheckInFlight()) {
    return;
  }
  const maxDurReason = session.expireMaxDurationHold(now);
  if (maxDurReason) {
    stop(cam, maxDurReason, {preemptedByViewer: false, initiator: STOP_INITIATORS.MAX_LIMIT});
    return;
  }
  const viewMaxReason = session.getViewMaxDurationReason(now);
  if (viewMaxReason) {
    stop(cam, viewMaxReason, {preemptedByViewer: false, initiator: STOP_INITIATORS.VIEW_LIMIT});
    return;
  }
  if (session.isActiveLive() && cam.getPtz().hasDeferredCommand()) {
    invokePtzLiveReady(cam);
  }

  void evaluateEarlySleep(cam, now).catch((err) => logHousekeepingError({scope: cam, step: 'early-sleep', err}));
  void evaluateActiveHoldExtension(cam, clockNow).catch((err) =>
    logHousekeepingError({scope: cam, step: 'hold-extend', err})
  );

  switch (session.getMode()) {
    case STREAM_MODES.RTSP:
      checkRtspSessionHealth(cam, now);
      break;
    case STREAM_MODES.DOWNLOAD:
      checkDownloadSessionHealth(cam, now);
      break;
    default:
      checkP2pSessionHealth(cam, now);
      break;
  }
}

/**
 * Returns the first camera ready to run its initial startup snapshot probe, or null when none qualify.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Camera|null}
 */
function findNextStartupProbeCam(cams, now) {
  for (let i = 0; i < cams.length; i++) {
    const cam = cams[i];
    if (cam.canStartStartupProbe(cams, now)) {
      return cam;
    }
  }
  return null;
}

/**
 * Executes one housekeeping, arbitration, backfill, mask-sync, and session-health tick, isolating
 * errors per step and per camera so a failure on one camera never starves sibling cameras.
 *
 * @param {number} [clockNow] - Optional synthetic timestamp in milliseconds; uses Date.now() when omitted.
 */
function runHousekeepingTick(clockNow) {
  const now = clockNow === undefined ? Date.now() : clockNow;
  const cams = getCams();
  prepareExpiredCameraHolds(now, clockNow);
  try {
    arbitrate(now);
  } catch (err) {
    logHousekeepingError({scope: 'bridge', step: 'arbitrate', err, now});
  }
  if (isPlatformReady() && !isShuttingDown() && hasPendingBackfillWork(cams)) {
    void Promise.resolve()
      .then(() => processBackfillQueue(now))
      .catch((err) => logHousekeepingError({scope: 'bridge', step: 'backfill-queue', err}));
  }

  try {
    getFrigate().checkPeriodicMaskSync(cams, now, isShuttingDown());
  } catch (err) {
    logHousekeepingError({scope: 'bridge', step: 'mask-sync', err, now});
  }

  try {
    if (canRunStartupProbeNow(now, STARTUP_PROBE_READY_DELAY_MS)) {
      const nextProbeCam = findNextStartupProbeCam(cams, now);
      if (nextProbeCam) {
        nextProbeCam.startStartupProbe();
        trigger(nextProbeCam, {
          reason: 'startup snapshot probe',
          ms: STARTUP_PROBE_HOLD_MS,
          kind: WAKE_KINDS.VIEW,
          initiator: 'bridge-probe',
        });
      }
    }
  } catch (err) {
    logHousekeepingError({scope: 'bridge', step: 'startup-probe', err, now});
  }

  for (const cam of cams) {
    try {
      inspectCameraOnTick(cam, now, clockNow);
    } catch (err) {
      logHousekeepingError({scope: cam, step: 'camera-tick', err, now});
    }
  }
}

/**
 * Stops the periodic 500ms housekeeping & watchdog loop.
 */
function stopHousekeepingLoop() {
  orchestratorContext.stopHousekeepingLoop();
}

/**
 * Starts the 500ms housekeeping & watchdog loop.
 */
function startHousekeepingLoop() {
  orchestratorContext.startHousekeepingLoop(HOUSEKEEPING_INTERVAL_MS, () => runHousekeepingTick());
}

module.exports = {
  logHousekeepingError,
  resetHousekeepingErrorState,
  runHousekeepingTick,
  startHousekeepingLoop,
  stopHousekeepingLoop,
};
