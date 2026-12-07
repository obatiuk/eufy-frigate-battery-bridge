// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Camera wake triggers, /api/wake handling, HomeBase RTSP & P2P stream start sequences,
 * and serialized session stop teardown.
 */
'use strict';

const {DEFAULT_EVENT_PRIORITY, STREAM_MODES, sleep} = require('../../config');
const {log, formatErrorMessage} = require('../../logger');
const {WakeRequest, WAKE_KINDS, API_WAKE_STATUSES} = require('../../domain/camera');
const {stations} = require('../../domain/station');
const {renderCameraCards} = require('../../overlay/card-renderer');
const {saveCachedFrame} = require('../../overlay/snapshot-cache');
const {pushFrameToEncoder, stopEncoder} = require('../../media/encoder');
const {startRtspDecoder, stopDecoder} = require('../../media/decoder');
const {frigateEvent} = require('../frigate-client');
const {
  formatRpcError,
  call,
  refreshCameraRtspProperties,
  setCameraProperty,
  cycleRtspStreamProperty,
  isWsReady,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  ensureStationReadyForP2pRetry,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  recoverUnresponsiveStation,
  recordStationWakeTimeout,
} = require('../eufy-client');
const {
  STATION_WAKE_PACING_MS,
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  STOP_INITIATORS,
  invokeArbitrate,
  getCams,
  isShuttingDown,
  getStationTransition,
  setStationTransition,
} = require('./context');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../domain/camera/stream-session").SessionAttempt} SessionAttempt */

const API_WAKE_EVENT_PRIORITY = 250;
const API_WAKE_STALLED_RTSP_MS = 10000;
const RTSP_HANDSHAKE_MAX_POLLS = 22;
const RTSP_HANDSHAKE_POLL_MS = 250;
const RTSP_HANDSHAKE_WINDOW_MS = 5500;
const ALREADY_RUNNING_RESTART_DELAY_MS = 1000;
const FAILED_START_BACKOFF_MS = 5000;
const RTSP_STOP_SETTLE_MS = 250;
const RTSP_ENABLE_RETRY_SETTLE_MS = 500;

const ALREADY_RUNNING_ERROR_REGEX = /already_running/i;
const EXPECTED_STOP_ERROR_REGEX = /ws_closed|not_running|not_downloading/i;
const UNRESPONSIVE_WAKE_RPC_REGEX = /^(?:no_reply|station_not_connected)$/i;
const RTSP_PROPERTY_NOT_ENABLED_REGEX =
  /rtsp[_ ]?property[_ ]?not[_ ]?enabled|rtsp.*(?:must be enabled|not[_ ]?enabled)/i;

/**
 * Handles an /api/wake request for a backfill-mode camera while a Eufy trigger, BackfillJob, or backfill playback is
 * already active: queues a HomeBase clip lookup for the wake, unless a BackfillJob or hardware trigger is already
 * being processed (the Frigate event then comes from that job when its clip plays).
 *
 * @param {Camera} cam - Backfill-mode camera.
 * @param {string} reason - Wake reason supplied by the caller.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if a new BackfillJob was queued.
 */
function queueApiWakeBackfill(cam, reason, now) {
  cam.prepareForMotionTrigger();
  const queuedOrUpgraded = cam.queueOrUpgradeApiWakeBackfill(now, reason || 'external api wake', {
    evPriority: API_WAKE_EVENT_PRIORITY,
    defaultEvent: DEFAULT_EXTERNAL_WAKE_EVENT,
  });
  if (queuedOrUpgraded) {
    pushFrameToEncoder(cam, now);
  }
  return queuedOrUpgraded;
}

/**
 * Applies an external /api/wake trigger to cam when not shutting down and eufy-security-ws is reachable.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {{reason: string, durationMs: number, createEvent: boolean}} spec - Trigger specification.
 */
function applyExternalWakeTrigger(cam, spec) {
  const {reason, durationMs, createEvent} = spec;
  if (isShuttingDown()) {
    return;
  }
  if (!isWsReady() && cam.usesEufyWs()) {
    log.warn(cam, 'api-wake "' + reason + '" aborted (eufy-security-ws disconnected)');
    return;
  }
  cam.recordApiWakeTriggered(createEvent);
  const session = cam.getSession();
  if (createEvent) {
    trigger(cam, {
      reason,
      ms: durationMs,
      kind: WAKE_KINDS.MOTION,
      initiator: 'api-wake',
      evPriority: API_WAKE_EVENT_PRIORITY,
    });
    if (session.isActiveLive()) {
      frigateEvent(cam, 'motion detected', '');
    }
  } else {
    trigger(cam, {reason, ms: durationMs, kind: WAKE_KINDS.VIEW, initiator: 'api-wake'});
  }
}

/**
 * Polls HomeBase telemetry when /api/wake arrives for an offline camera and wakes/backfills if recovered.
 *
 * @param {Camera} cam - Offline Camera instance.
 * @param {{reason: string, durationMs: number, createEvent: boolean, now: number}} spec - Wake context.
 */
function refreshOfflineCameraOnApiWake(cam, spec) {
  const {reason, durationMs, createEvent, now} = spec;
  if (!cam.shouldRefreshOfflineOnView(now)) {
    return;
  }
  const telemetry = cam.getTelemetry();
  telemetry.markLowBatteryRefreshedOnView(now);
  log.info(
    cam,
    'api-wake "' +
      reason +
      '" received while camera is offline (' +
      (telemetry.getOfflineReason() || 'offline') +
      '), polling HomeBase for battery swap/recovery'
  );
  void Promise.resolve(fetchAllCameraTelemetry(true))
    .then(() => {
      if (!telemetry.isDeviceOffline() && !isShuttingDown()) {
        const refreshedNow = Date.now();
        if (cam.shouldBackfillOnlyOnApiWake(refreshedNow)) {
          queueApiWakeBackfill(cam, reason, refreshedNow);
        } else {
          applyExternalWakeTrigger(cam, {reason, durationMs, createEvent});
        }
      }
    })
    .catch((err) => {
      log.warn(cam, 'offline api-wake telemetry refresh failed: ' + formatErrorMessage(err));
    });
}

/**
 * Wakes or extends a camera stream in response to an external /api/wake HTTP request.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {{
 *   durationMs: number,
 *   reason: string,
 *   createEvent: boolean,
 *   delayMs?: number
 * }} opts - Wake options or built WakeRequest.
 * @returns {{
 *   camera: string,
 *   title: string,
 *   status: string,
 *   mode: string,
 *   hold_secs: number,
 *   delay_ms: number,
 *   error?: string,
 * }}
 */
function wakeCameraExternal(cam, opts) {
  if (!cam.supportsApiWake()) {
    return cam.toApiWakeErrorResponse(API_WAKE_STATUSES.UNSUPPORTED);
  }
  const {durationMs, reason, createEvent, delayMs} = opts;
  const now = Date.now();
  cam.cancelStartupProbe();

  const session = cam.getSession();
  if (session.isActiveLive()) {
    cam.clearApiWakeTimer();
    applyExternalWakeTrigger(cam, {reason, durationMs, createEvent});
    if (session.resetStalledRtspWake(now, API_WAKE_STALLED_RTSP_MS)) {
      log.info(cam, 'refreshing stalled RTSP wake on new api-wake "' + reason + '" (session=' + session.getId() + ')');
      stopDecoder(cam);
      void startRtspStream(cam);
    }
    return cam.toApiWakeResponse(API_WAKE_STATUSES.EXTENDED, durationMs, 0);
  }

  const telemetry = cam.getTelemetry();
  if (telemetry.isDeviceOffline()) {
    refreshOfflineCameraOnApiWake(cam, {reason, durationMs, createEvent, now});
    return cam.toApiWakeErrorResponse(
      API_WAKE_STATUSES.OFFLINE,
      'Camera is offline (' + (telemetry.getOfflineReason() || 'offline') + '); telemetry refresh requested'
    );
  }

  if (cam.shouldBackfillOnlyOnApiWake(now)) {
    cam.clearApiWakeTimer();
    if (queueApiWakeBackfill(cam, reason, now)) {
      log.info(
        cam,
        'api-wake "' + reason + '" queued for HomeBase clip backfill (active Eufy trigger/backfill, skipping live wake)'
      );
    } else {
      log.debug(
        cam,
        'api-wake "' + reason + '" skipped (pending backfill or active trigger is already being processed)'
      );
    }
    return cam.toApiWakeResponse(API_WAKE_STATUSES.BACKFILL, durationMs, 0);
  }

  if (session.isBackfillPlayback()) {
    log.info(cam, 'api-wake "' + reason + '" scheduled after active backfill playback completes');
    return cam.deferApiWakeDuringBackfill({reason, durationMs, createEvent, evPriority: API_WAKE_EVENT_PRIORITY}, now);
  }

  if (cam.hasPendingApiWakeTimer()) {
    const remainingDelayMs = cam.coalesceApiWake({durationMs, reason, createEvent}, now);
    log.debug(
      cam,
      'coalesced duplicate api-wake "' + reason + '" into pending wake timer (in ' + remainingDelayMs + 'ms)'
    );
    return cam.toApiWakeResponse(API_WAKE_STATUSES.SCHEDULED, cam.getScheduledApiWakeDurationMs(), remainingDelayMs);
  }

  if (cam.shouldBackfillOnlyOnEvent()) {
    log.info(
      cam,
      'api-wake "' +
        reason +
        '" starting a live stream on a backfill-mode camera (no Eufy trigger, BackfillJob, or live session ' +
        'is active, so there is no clip to wait for' +
        (createEvent ? ')' : '; view-only wake, create_event=false)')
    );
  }

  const station = stations.get(cam.getStationKey());
  const {delayMs: rawDelayMs, scheduledSlotAt} = station.reserveWakeSlot(now, delayMs, STATION_WAKE_PACING_MS);
  const pacedReq = WakeRequest.fromTrigger({
    reason,
    durationMs,
    initiator: 'api-wake',
    createEvent,
  })
    .withDelay(rawDelayMs)
    .build();
  const effectiveDelayMs = pacedReq.delayMs;

  if (effectiveDelayMs > 0) {
    cam.scheduleApiWake(
      {
        durationMs: pacedReq.durationMs,
        reason: pacedReq.reason,
        createEvent: pacedReq.createEvent,
        delayMs: effectiveDelayMs,
        now,
      },
      (pending) => {
        if (isShuttingDown()) {
          return;
        }
        if (!isWsReady() && cam.usesEufyWs()) {
          station.releaseWakeSlotIfMatches(scheduledSlotAt);
          log.warn(cam, 'scheduled api-wake "' + pending.reason + '" skipped (eufy-security-ws disconnected)');
          return;
        }
        applyExternalWakeTrigger(cam, {
          reason: pending.reason,
          durationMs: pending.durationMs,
          createEvent: pending.createEvent,
        });
      }
    );
    return cam.toApiWakeResponse(API_WAKE_STATUSES.SCHEDULED, pacedReq.durationMs, effectiveDelayMs);
  }

  applyExternalWakeTrigger(cam, {
    reason: pacedReq.reason,
    durationMs: pacedReq.durationMs,
    createEvent: pacedReq.createEvent,
  });
  return cam.toApiWakeResponse(API_WAKE_STATUSES.WAKING, pacedReq.durationMs, 0);
}

/**
 * Extends a camera's wake timer for either a motion event or an active live viewer and runs
 * stream arbitration across all cameras.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{
 *   reason: string,
 *   ms: number,
 *   kind: 'motion'|'view',
 *   initiator?: string,
 *   evPriority?: number,
 * }} opts - Trigger options object.
 */
function trigger(cam, opts) {
  if (isShuttingDown() || (!isWsReady() && cam.usesEufyWs())) {
    return;
  }
  const {reason, ms, kind, initiator = '', evPriority = DEFAULT_EVENT_PRIORITY} = opts;

  const now = Date.now();
  const isMotion = kind === WAKE_KINDS.MOTION;
  const req = WakeRequest.fromTrigger({
    reason,
    durationMs: ms,
    initiator: initiator || (isMotion ? 'eufy-event' : 'viewer'),
    priority: evPriority,
    createEvent: isMotion,
  }).build();

  const logOutcome = cam.applyWakeRequest(req, now, getCams());
  if (logOutcome.shouldLog) {
    const logFn = logOutcome.isDebug ? log.debug : log.info;
    logFn(cam, logOutcome.message);
  }
  invokeArbitrate();
}

/**
 * Triggers HomeBase station recovery when a livestream wake RPC fails with no_reply or station_not_connected.
 *
 * @param {string} stationSn - Station serial number.
 * @param {string} cmdLabel - RPC command name for diagnostics.
 * @param {string} [errorCode=''] - Error code returned by eufy-security-ws.
 */
function maybeRecoverStationOnWakeRpcFailure(stationSn, cmdLabel, errorCode = '') {
  if (errorCode && UNRESPONSIVE_WAKE_RPC_REGEX.test(errorCode)) {
    void recoverUnresponsiveStation(stationSn, cmdLabel + ' ' + errorCode, true);
  }
}

/**
 * Sends `device.start_rtsp_livestream` while tracking in-flight RPC timestamps on `cam`'s session.
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {Promise<import("../eufy/ws-transport").RpcResponse>}
 */
async function callStartRtspLivestream(cam) {
  const session = cam.getSession();
  session.markRtspStartCommandSent(Date.now());
  try {
    return await call({command: 'device.start_rtsp_livestream', serialNumber: cam.getSerial()});
  } finally {
    session.markRtspStartCommandSettled(Date.now());
  }
}

/**
 * Starts a HomeBase RTSP pull stream for a camera and requests device.start_rtsp_livestream.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
async function startRtspStream(cam, now = Date.now()) {
  const session = cam.getSession();
  if (cam.isRtspDirect() && !session.isActive()) {
    const wakeLog = cam.prepareRtspDirectStart(now);
    if (wakeLog) {
      pushFrameToEncoder(cam, now);
      log.info(cam, wakeLog);
    }
  }
  if (!cam.canStartRtspStream()) {
    return;
  }
  session.clearRtspRetryTimer();
  session.markRtspAttemptStart(now);
  const attempt = cam.captureSessionAttempt(STREAM_MODES.RTSP, getCams());
  if (cam.shouldFileInitialRtspEvent()) {
    frigateEvent(cam, session.getReason(), '');
  }
  if (cam.isRtspDirect()) {
    if (cam.canSpawnRtspDecoder(attempt.id)) {
      startRtspDecoder(cam);
    }
    return;
  }
  await getStationTransition(cam);
  if (!attempt.isCurrent()) {
    return;
  }
  await prepareRtspWakeAttempt(cam, attempt);
  if (!attempt.isCurrent()) {
    return;
  }
  let r = await callStartRtspLivestream(cam);
  if (!r.success && RTSP_PROPERTY_NOT_ENABLED_REGEX.test(formatRpcError(r)) && attempt.isCurrent()) {
    log.warn(
      cam,
      'device.start_rtsp_livestream rejected (' +
        formatRpcError(r) +
        '), re-enabling rtspStream=true and retrying (session=' +
        attempt.id +
        ')'
    );
    cam.setRtspPropertyChecked(false);
    await setCameraProperty(cam, 'rtspStream', true);
    await sleep(RTSP_ENABLE_RETRY_SETTLE_MS);
    if (!attempt.isCurrent()) {
      return;
    }
    r = await callStartRtspLivestream(cam);
  }
  if (!r.success && r.errorCode && !ALREADY_RUNNING_ERROR_REGEX.test(r.errorCode)) {
    maybeRecoverStationOnWakeRpcFailure(attempt.stationSerial, 'start_rtsp_livestream', r.errorCode);
    log.debug(
      cam,
      'device.start_rtsp_livestream returned ' + formatRpcError(r) + ' (relying on rtspStream property wake)'
    );
  }
  await ensureRtspUrlAfterWakeStart(cam, attempt);
  if (cam.canSpawnRtspDecoder(attempt.id)) {
    startRtspDecoder(cam);
  } else if (!cam.getRtspUrl() && attempt.isCurrent()) {
    const logFn = session.isFirstWakeAttempt() ? log.debug : log.warn;
    logFn(
      cam,
      'HomeBase did not provide rtspStreamUrl after start_rtsp_livestream - verify HomeBase P2P connection ' +
        'and NAS/RTSP setting (session=' +
        attempt.id +
        ')'
    );
  }
}

/**
 * Marks `cam` ready for P2P video packets, sends `device.start_livestream`, and immediately sends
 * `device.stop_livestream` if `attempt` was canceled or preempted while the RPC was in flight.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {SessionAttempt} attempt - Captured P2P session attempt token.
 * @param {boolean} [isRetry=false] - True when restarting after an `already_running` response.
 * @returns {Promise<{ preempted: boolean, response: import('../eufy/ws-transport').RpcResponse }>}
 */
async function callStartLivestreamGuarded(cam, attempt, isRetry = false) {
  const serial = cam.getSerial();
  const session = cam.getSession();
  session.markP2pStreamReady(Date.now());
  const response = await call({command: 'device.start_livestream', serialNumber: serial});
  if (!attempt.isCurrent()) {
    if (response.success) {
      const streamDesc = isRetry ? 'restarted stream' : 'newly woken stream';
      const phaseDesc = isRetry ? 'retry' : 'wake';
      log.info(
        cam,
        'stopping ' +
          streamDesc +
          ' because session ' +
          attempt.id +
          ' was preempted/closed during ' +
          phaseDesc +
          ' (initiator=bridge)'
      );
      await call({command: 'device.stop_livestream', serialNumber: serial});
    }
    return {preempted: true, response};
  }
  return {preempted: false, response};
}

/**
 * Sends device.start_livestream to eufy-security-ws for the specified camera.
 *
 * @param {Camera} targetCam - Camera domain instance.
 */
async function startLivestream(targetCam) {
  const cam = targetCam;
  const session = cam.getSession();
  if (!session.canBeginP2pStart()) {
    return;
  }
  session.beginP2pStartAttempt();
  const attempt = cam.captureSessionAttempt('', getCams());
  const serial = cam.getSerial();

  const runStart = async () => {
    try {
      await getStationTransition(cam);
      if (!attempt.isCurrent()) {
        log.debug(
          cam,
          'aborted start_livestream before RPC call (initiator=bridge, reason=session_canceled_or_preempted, session=' +
            attempt.id +
            ')'
        );
        return;
      }

      const cams = getCams();
      for (let i = 0; i < RTSP_HANDSHAKE_MAX_POLLS; i++) {
        const rtspWaking = cams.some((c) => c.isWakingRtspOnStation(cam, Date.now(), RTSP_HANDSHAKE_WINDOW_MS));
        if (!rtspWaking || !attempt.isCurrent()) {
          break;
        }
        await sleep(RTSP_HANDSHAKE_POLL_MS);
      }
      if (!attempt.isCurrent()) {
        return;
      }
      await ensureStationReadyForP2pRetry(cam, attempt);
      if (!attempt.isCurrent()) {
        return;
      }

      let {preempted, response: r} = await callStartLivestreamGuarded(cam, attempt);
      if (preempted) {
        return;
      }

      if (!r.success && ALREADY_RUNNING_ERROR_REGEX.test(r.errorCode || '')) {
        log.warn(
          cam,
          'eufy-security-ws reports stale livestream (errorCode=' +
            formatRpcError(r) +
            '), forcing stop and restart (initiator=bridge/eufy-ws, session=' +
            attempt.id +
            ')'
        );
        session.markP2pStreamNotReady();
        await call({command: 'device.stop_livestream', serialNumber: serial});
        await sleep(ALREADY_RUNNING_RESTART_DELAY_MS);
        if (!attempt.isCurrent()) {
          return;
        }
        ({preempted, response: r} = await callStartLivestreamGuarded(cam, attempt, true));
        if (preempted) {
          return;
        }
      }

      if (!r.success) {
        maybeRecoverStationOnWakeRpcFailure(attempt.stationSerial, 'start_livestream', r.errorCode);
        log.error(
          cam,
          'start_livestream failed (initiator=eufy-ws, errorCode=' + formatRpcError(r) + ', session=' + attempt.id + ')'
        );
        session.applyFailedStartBackoff(attempt.id, Date.now(), FAILED_START_BACKOFF_MS);
      }
    } finally {
      session.finishP2pStartAttempt(attempt.id);
    }
  };

  return session.setStartPromise(runStart());
}

/**
 * Runs serialized HomeBase RTSP wake-timeout recovery: records station wake timeout first (so any
 * station recycle settles before property writes), cycles `rtspStream` (`false -> true`) via per-camera
 * serialized `setCameraProperty`, and refreshes `device.get_properties` for the next wake.
 *
 * @param {Camera} cam - Stopped Camera instance.
 * @param {{
 *   initiator: string,
 *   wokeWithoutDeviceReply: boolean,
 *   stationSerial: string,
 * }} opts - Timeout teardown options.
 */
async function runRtspStopTeardown(cam, opts) {
  const {initiator, wokeWithoutDeviceReply, stationSerial} = opts;
  if (wokeWithoutDeviceReply) {
    await recordStationWakeTimeout(stationSerial, initiator);
  }
  if (initiator === STOP_INITIATORS.RTSP_WAKE_TIMEOUT && isWsReady() && !isShuttingDown()) {
    const hadRtspUrl = Boolean(cam.getRtspUrl());
    await cycleRtspStreamProperty(cam);
    if ((hadRtspUrl || !cam.getRtspUrl()) && isWsReady() && !isShuttingDown()) {
      await refreshCameraRtspProperties(cam);
    }
  }
  await sleep(RTSP_STOP_SETTLE_MS);
}

/**
 * Enqueues serialized HomeBase RPC teardown for a stopped non-direct camera session.
 *
 * @param {Camera} cam - Stopped Camera instance.
 * @param {{
 *   inFlightStart: Promise<unknown>|null,
 *   closedMode: string,
 *   hadDownloadFinished: boolean,
 *   hadUnexpectedRtsp: boolean,
 *   wokeWithoutDeviceReply: boolean,
 *   stationSerial: string,
 *   initiator: string,
 * }} teardown - Terminated session snapshot.
 */
function enqueueStopStationTeardown(cam, teardown) {
  const {
    inFlightStart,
    closedMode,
    hadDownloadFinished,
    hadUnexpectedRtsp,
    wokeWithoutDeviceReply,
    stationSerial,
    initiator,
  } = teardown;
  const serial = cam.getSerial();
  setStationTransition(
    cam,
    getStationTransition(cam)
      .then(async () => {
        if (inFlightStart) {
          await inFlightStart.catch(() => {
            // Start errors were already logged inside startLivestream; only wait for settlement.
          });
        }
        switch (closedMode) {
          case STREAM_MODES.RTSP:
            await runRtspStopTeardown(cam, {initiator, wokeWithoutDeviceReply, stationSerial});
            break;
          case STREAM_MODES.DOWNLOAD:
            if (!hadDownloadFinished) {
              const cancelRes = await call({command: 'device.cancel_download', serialNumber: serial});
              if (!cancelRes.success && cancelRes.errorCode && !EXPECTED_STOP_ERROR_REGEX.test(cancelRes.errorCode)) {
                log.debug(cam, 'device.cancel_download returned errorCode=' + formatRpcError(cancelRes));
              }
              await sleep(P2P_STOP_SETTLE_MS);
            }
            break;
          default: {
            try {
              const res = await call({command: 'device.stop_livestream', serialNumber: serial});
              if (!res.success && res.errorCode && !EXPECTED_STOP_ERROR_REGEX.test(res.errorCode)) {
                log.debug(cam, 'device.stop_livestream returned errorCode=' + formatRpcError(res));
              }
              if (hadUnexpectedRtsp) await call({command: 'device.stop_rtsp_livestream', serialNumber: serial});
              await sleep(P2P_STOP_SETTLE_MS);
            } finally {
              cam.clearP2pStopInFlight();
            }
            break;
          }
        }
      })
      .catch((err) => log.debug(cam, 'station teardown error: ' + formatErrorMessage(err)))
  );
}

/**
 * Normalizes stop() options with defaults.
 *
 * @param {{ preemptedByViewer?: boolean, initiator?: string }} [opts] - Stop options.
 * @returns {{ preemptedByViewer: boolean, initiator: string }}
 */
function normalizeStopOptions(opts) {
  const safeOpts = opts || {};
  return {
    preemptedByViewer: Boolean(safeOpts.preemptedByViewer),
    initiator: safeOpts.initiator || 'bridge',
  };
}

/**
 * Selects the structured logger level function for a SLEEP log line from its initiator tag.
 *
 * @param {string} initiator - Stop initiator tag.
 * @returns {(scope: Camera|string, ...args: unknown[]) => void}
 */
function resolveStopLogFn(initiator) {
  if (initiator.startsWith('error/')) {
    return log.error;
  }
  if (initiator === STOP_INITIATORS.MAX_LIMIT || initiator === STOP_INITIATORS.VIEW_LIMIT) {
    return log.warn;
  }
  return initiator === 'rtsp-direct-probe' ? log.debug : log.info;
}

/**
 * Stops an active camera's P2P/RTSP/download session, waits for any in-flight startPromise,
 * tears down the decoder, and refreshes the sleeping card with the camera's own last frame.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {string} why - Reason the camera is going to sleep.
 * @param {{ preemptedByViewer?: boolean, initiator?: string }} [opts={}] - Stop options.
 */
function stop(cam, why, opts = {}) {
  const session = cam.getSession();
  if (!session.isActive()) return;
  const {preemptedByViewer, initiator} = normalizeStopOptions(opts);

  const cams = getCams();
  const {
    inFlightStart,
    closedMode,
    hadDownloadFinished,
    hadUnexpectedRtsp,
    wokeWithoutDeviceReply,
    shouldPersistSnapshot,
    sleepMsg,
  } = cam.terminateSession(Date.now(), why, {preemptedByViewer, initiator});
  const serial = cam.getSerial();
  const stationSerial = cam.resolveHomeBaseStationSerial(cams);
  const isRtspTimeout = closedMode === STREAM_MODES.RTSP && initiator === STOP_INITIATORS.RTSP_WAKE_TIMEOUT;
  if (wokeWithoutDeviceReply && !isRtspTimeout) {
    void recordStationWakeTimeout(stationSerial, initiator);
  }

  // Clear station wake pacing when a P2P/download session ends so back-to-back switching starts immediately.
  if (closedMode !== STREAM_MODES.RTSP) stations.get(cam.getStationKey()).releaseWakeSlot();
  const backfill = cam.getBackfill();
  if (backfill.shouldClearStationQueryCooldown(closedMode)) {
    stations.get(cam.resolveStationBackfillKey(cams)).clearBackfillQueryCooldown();
  }

  resolveStopLogFn(initiator)(cam, sleepMsg);

  stopDecoder(cam);

  if (cam.usesEufyWs()) {
    enqueueStopStationTeardown(cam, {
      inFlightStart,
      closedMode,
      hadDownloadFinished,
      hadUnexpectedRtsp,
      wokeWithoutDeviceReply: Boolean(wokeWithoutDeviceReply && isRtspTimeout),
      stationSerial,
      initiator,
    });
  }

  if (shouldPersistSnapshot) void saveCachedFrame(cam);
  renderCameraCards(cam);
  const telemetry = cam.getTelemetry();
  if (telemetry.isDeviceOffline()) {
    stopEncoder(cam);
  } else if (!(
    closedMode === STREAM_MODES.DOWNLOAD &&
    (cam.isReadyForBackfillDownload() || backfill.hasContinuation())
  )) {
    pushFrameToEncoder(cam);
  }

  if (
    !isShuttingDown() &&
    closedMode !== STREAM_MODES.DOWNLOAD &&
    !isRtspTimeout &&
    !telemetry.isDeviceOffline() &&
    cam.usesEufyWs()
  ) {
    void Promise.resolve(call({command: 'device.get_properties', serialNumber: serial}))
      .then((res) => {
        const props = res && res.success && res.result ? res.result.properties : null;
        if (props && typeof props === 'object' && !Array.isArray(props)) {
          applyDeviceProperties(cam, /** @type {Record<string, unknown>} */ (props), false);
        }
      })
      .catch((err) => {
        log.debug(cam, 'post-stop get_properties failed: ' + formatErrorMessage(err));
      });
  } else if (closedMode === STREAM_MODES.DOWNLOAD && cam.wantsWake()) {
    invokeArbitrate();
  }
}

module.exports = {
  wakeCameraExternal,
  trigger,
  startRtspStream,
  callStartLivestreamGuarded,
  startLivestream,
  stop,
};
