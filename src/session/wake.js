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

const {cfg, DEFAULT_EVENT_PRIORITY, STREAM_MODES, sleep} = require('../infra/config');
const {EUFY_ADAPTERS, resolveEufyBackendLabel} = require('../infra/config/constants');
const {log, formatErrorMessage} = require('../infra/logger');
const {WakeRequest, WAKE_KINDS, API_WAKE_STATUSES} = require('../domain/camera');
const {stations} = require('../domain/station');
const {saveCachedFrame} = require('../infra/snapshot-cache');
const {
  STATION_WAKE_PACING_MS,
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  STOP_INITIATORS,
  orchestratorContext,
  invokeArbitrate,
  getCams,
  isShuttingDown,
  isPlatformReady,
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  invokePtzLiveReady,
  invokePtzSessionStopping,
  getMedia,
  getFrigate,
  getStationTransition,
  setStationTransition,
} = require('./context');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("../domain/camera/stream-session").SessionAttempt} SessionAttempt */
/** @typedef {import("./context").EufyActionResult} EufyActionResult */

const API_WAKE_EVENT_PRIORITY = 250;
const API_WAKE_STALLED_RTSP_MS = 10000;
const RTSP_HANDSHAKE_MAX_POLLS = 22;
const RTSP_HANDSHAKE_POLL_MS = 250;
const RTSP_HANDSHAKE_WINDOW_MS = 5500;
const FAILED_START_BACKOFF_MS = 5000;
const STOPPED_BY_GUARD_DETAIL = 'stopped_by_guard';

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
  if (isShuttingDown() || (!isPlatformReady() && cam.usesEufyWs())) {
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
 * Returns true while `attempt` still belongs to the active RTSP session and live video has not yet established.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 * @returns {boolean}
 */
function isRtspWakeAttemptActive(cam, attempt) {
  return attempt.isCurrent() ? !cam.getSession().isEstablishedRtsp() : false;
}

/**
 * Logs non-running `startRtspStream` errors, verifies the RTSP URL, and spawns the RTSP decoder
 * when `attempt` is still waiting for live video.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 * @param {EufyActionResult} actionRes - Settled `rtspControl.startRtspStream` result.
 */
async function finishRtspWakeAfterStart(cam, attempt, actionRes) {
  const rtspControl = getRtspControl();
  if (rtspControl === null) {
    return;
  }
  const media = getMedia();
  const isSdkAdapter = cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK;
  if (!actionRes.ok && actionRes.detail !== STOPPED_BY_GUARD_DETAIL) {
    const errDetail = actionRes.detail || actionRes.errorCode || 'failed';
    if (!errDetail.includes('already_running')) {
      if (isSdkAdapter) {
        log.warn(cam, 'RTSP stream start failed: ' + errDetail);
      } else {
        log.debug(cam, 'device.start_rtsp_livestream returned ' + errDetail + ' (relying on rtspStream property wake)');
      }
    }
  }
  await rtspControl.ensureRtspUrl(cam, attempt);
  if (!isRtspWakeAttemptActive(cam, attempt)) {
    return;
  }
  if (cam.canSpawnRtspDecoder(attempt.id)) {
    media.startRtspDecoder(cam);
  } else if (!cam.getRtspUrl() && attempt.isCurrent()) {
    const logFn = cam.getSession().isFirstWakeAttempt() ? log.debug : log.warn;
    logFn(
      cam,
      isSdkAdapter
        ? 'ha-eufy-sdk-bridge did not report an RTSP URL via device.rtspUrl (session=' + attempt.id + ')'
        : 'HomeBase did not provide rtspStreamUrl after start_rtsp_livestream - verify HomeBase P2P connection ' +
            'and NAS/RTSP setting (session=' +
            attempt.id +
            ')'
    );
  }
}

/**
 * Starts a direct or platform-managed RTSP pull stream for a camera.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
async function startRtspStream(cam, now = Date.now()) {
  const media = getMedia();
  const frigate = getFrigate();
  const session = cam.getSession();
  if (cam.isRtspDirect() && !session.isActive()) {
    const wakeLog = cam.prepareRtspDirectStart(now);
    if (wakeLog) {
      media.pushFrameToEncoder(cam, now);
      log.info(cam, wakeLog);
    }
  }
  if (!cam.canStartRtspStream() || session.isEstablishedRtsp()) {
    return;
  }
  if (cam.isRtspDirect()) {
    session.clearRtspRetryTimer();
    session.markRtspAttemptStart(now);
    const attempt = cam.captureSessionAttempt(STREAM_MODES.RTSP, getCams());
    if (cam.shouldFileInitialRtspEvent()) {
      frigate.frigateEvent(cam, session.getReason(), '');
    }
    if (cam.canSpawnRtspDecoder(attempt.id)) {
      media.startRtspDecoder(cam);
    }
    return;
  }
  const rtspControl = getRtspControl();
  if (rtspControl === null) {
    return;
  }
  session.clearRtspRetryTimer();
  session.markRtspAttemptStart(now);
  orchestratorContext.clearPtzSessionReady(cam.getScopeName());
  const attempt = cam.captureSessionAttempt(STREAM_MODES.RTSP, getCams());
  if (cam.shouldFileInitialRtspEvent()) {
    frigate.frigateEvent(cam, session.getReason(), '');
  }
  await getStationTransition(cam);
  if (!isRtspWakeAttemptActive(cam, attempt)) {
    return;
  }
  await rtspControl.prepareRtspWake(cam, attempt);
  if (!isRtspWakeAttemptActive(cam, attempt)) {
    return;
  }
  const r = await rtspControl.startRtspStream(cam, attempt);
  if (!isRtspWakeAttemptActive(cam, attempt)) {
    if (attempt.isCurrent() && session.hasActiveVideoFlow()) {
      invokePtzLiveReady(cam, {markReady: true});
    }
    return;
  }
  await finishRtspWakeAfterStart(cam, attempt, r);
  const rtspWakeReady =
    r.ok || String(r.detail || r.errorCode || '').includes('already_running') || session.hasActiveVideoFlow();
  if (attempt.isCurrent() && rtspWakeReady) {
    invokePtzLiveReady(cam, {markReady: true});
  }
}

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
  const media = getMedia();
  cam.prepareForMotionTrigger();
  const queuedOrUpgraded = cam.queueOrUpgradeApiWakeBackfill(now, reason || 'external api wake', {
    evPriority: API_WAKE_EVENT_PRIORITY,
    defaultEvent: DEFAULT_EXTERNAL_WAKE_EVENT,
  });
  if (queuedOrUpgraded) {
    media.pushFrameToEncoder(cam, now);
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
  if (!isPlatformReady() && cam.usesEufyWs()) {
    log.warn(cam, 'api-wake "' + reason + '" aborted (' + resolveEufyBackendLabel(cfg.eufy_adapter) + ' disconnected)');
    return;
  }
  const frigate = getFrigate();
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
      frigate.frigateEvent(cam, 'motion detected', '');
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
  const telemetryControl = getTelemetryControl();
  if (telemetryControl === null) {
    return;
  }
  void Promise.resolve(telemetryControl.refreshAllTelemetry(true))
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
  const media = getMedia();
  const {durationMs, reason, createEvent, delayMs} = opts;
  const now = Date.now();
  cam.cancelStartupProbe();

  const session = cam.getSession();
  if (session.isActiveLive()) {
    cam.clearApiWakeTimer();
    applyExternalWakeTrigger(cam, {reason, durationMs, createEvent});
    if (session.resetStalledRtspWake(now, API_WAKE_STALLED_RTSP_MS)) {
      log.info(cam, 'refreshing stalled RTSP wake on new api-wake "' + reason + '" (session=' + session.getId() + ')');
      media.stopDecoder(cam);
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
        if (!isPlatformReady() && cam.usesEufyWs()) {
          station.releaseWakeSlotIfMatches(scheduledSlotAt);
          log.warn(
            cam,
            'scheduled api-wake "' +
              pending.reason +
              '" skipped (' +
              resolveEufyBackendLabel(cfg.eufy_adapter) +
              ' disconnected)'
          );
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

/** @type {WeakMap<Promise<unknown>, { stoppedByGuard: boolean, abortedPreRpc: boolean }>} */
const p2pStartOutcomes = new WeakMap();

/**
 * Starts a platform-managed P2P livestream for the specified camera.
 *
 * @param {Camera} targetCam - Camera domain instance.
 */
async function startLivestream(targetCam) {
  const cam = targetCam;
  const streamControl = getStreamControl();
  const session = cam.getSession();
  if (streamControl === null || !session.canBeginP2pStart()) {
    return;
  }
  session.beginP2pStartAttempt();
  orchestratorContext.clearPtzSessionReady(cam.getScopeName());
  const attempt = cam.captureSessionAttempt('', getCams());
  const startOutcome = {stoppedByGuard: false, abortedPreRpc: false};
  let liveReady = false;

  const runStart = async () => {
    try {
      await getStationTransition(cam);
      if (!attempt.isCurrent()) {
        startOutcome.abortedPreRpc = true;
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
        startOutcome.abortedPreRpc = true;
        return;
      }
      await streamControl.prepareP2pRetry(cam, attempt);
      if (!attempt.isCurrent()) {
        startOutcome.abortedPreRpc = true;
        return;
      }

      const r = await streamControl.startLiveStream(cam, attempt);
      if (!attempt.isCurrent()) {
        startOutcome.stoppedByGuard = r.detail === STOPPED_BY_GUARD_DETAIL;
        return;
      }

      if (!r.ok) {
        const wakeInitiator =
          cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK ? EUFY_ADAPTERS.EUFY_SDK : EUFY_ADAPTERS.EUFY_WS;
        log.error(
          cam,
          'start_livestream failed (initiator=' +
            wakeInitiator +
            ', errorCode=' +
            (r.detail || r.errorCode || 'failed') +
            ', session=' +
            attempt.id +
            ')'
        );
        session.applyFailedStartBackoff(attempt.id, Date.now(), FAILED_START_BACKOFF_MS);
      } else {
        liveReady = true;
      }
    } finally {
      session.finishP2pStartAttempt(attempt.id);
      if ((liveReady || session.hasActiveVideoFlow()) && attempt.isCurrent()) {
        invokePtzLiveReady(cam, {markReady: true});
      }
    }
  };

  const startPromise = runStart();
  p2pStartOutcomes.set(startPromise, startOutcome);
  return session.setStartPromise(startPromise);
}

/**
 * Formats the debug log message explaining why `device.stop_livestream` was skipped during teardown.
 *
 * @param {{ stoppedByGuard: boolean, abortedPreRpc: boolean }|null|undefined} startOutcome - Recorded start outcome.
 * @returns {string}
 */
function formatSkippedP2pStopLog(startOutcome) {
  if (startOutcome && startOutcome.stoppedByGuard) {
    return 'skipping duplicate device.stop_livestream (already stopped by guarded start)';
  }
  if (startOutcome && startOutcome.abortedPreRpc) {
    return 'skipping device.stop_livestream (start_livestream aborted before RPC)';
  }
  return 'skipping device.stop_livestream (stream control unavailable)';
}

/**
 * Enqueues serialized platform RPC teardown for a stopped non-direct camera session.
 *
 * @param {Camera} cam - Stopped Camera instance.
 * @param {{
 *   inFlightStart: Promise<unknown>|null,
 *   beforeStopRpc?: (() => Promise<void>)|null,
 *   closedMode: string,
 *   hadDownloadFinished: boolean,
 *   hadUnexpectedRtsp: boolean,
 *   wokeWithoutDeviceReply: boolean,
 *   initiator: string,
 * }} teardown - Terminated session snapshot.
 */
function enqueueStopStationTeardown(cam, teardown) {
  const {
    inFlightStart,
    beforeStopRpc,
    closedMode,
    hadDownloadFinished,
    hadUnexpectedRtsp,
    wokeWithoutDeviceReply,
    initiator,
  } = teardown;
  setStationTransition(
    cam,
    getStationTransition(cam)
      .then(async () => {
        if (inFlightStart) {
          await inFlightStart.catch(() => {
            // Start errors were already logged inside startLivestream; only wait for settlement.
          });
        }
        if (beforeStopRpc) {
          try {
            await beforeStopRpc();
          } catch (err) {
            log.debug(cam, 'pre-stop hook error: ' + formatErrorMessage(err));
          }
        }
        const platform = getPlatform();
        const streamControl = getStreamControl();
        const rtspControl = getRtspControl();
        const recordingSource = getRecordingSource();
        switch (closedMode) {
          case STREAM_MODES.RTSP:
            if (wokeWithoutDeviceReply && platform !== null) {
              await platform.recordWakeTimeout(cam, initiator);
            }
            if (rtspControl !== null) {
              await rtspControl.stopRtspStream(cam, initiator);
            }
            break;
          case STREAM_MODES.DOWNLOAD:
            if (!hadDownloadFinished && recordingSource !== null) {
              await recordingSource.cancelDownload(cam);
              await sleep(P2P_STOP_SETTLE_MS);
            }
            break;
          default: {
            const startOutcome = inFlightStart ? p2pStartOutcomes.get(inFlightStart) : null;
            const skipStopLivestream = Boolean(
              startOutcome && (startOutcome.stoppedByGuard || startOutcome.abortedPreRpc)
            );
            try {
              if (!skipStopLivestream && streamControl !== null) {
                await streamControl.stopLiveStream(cam, initiator);
              } else {
                log.debug(cam, formatSkippedP2pStopLog(startOutcome));
              }
              if (hadUnexpectedRtsp && rtspControl !== null) {
                await rtspControl.stopRtspStream(cam, 'unexpected-rtsp');
              }
              if (
                (!skipStopLivestream && streamControl !== null) ||
                (startOutcome && startOutcome.stoppedByGuard) ||
                (hadUnexpectedRtsp && rtspControl !== null)
              ) {
                await sleep(P2P_STOP_SETTLE_MS);
              }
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
  const media = getMedia();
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
  const beforeStopRpc = invokePtzSessionStopping(cam, {
    closedMode,
    initiator,
    preemptedByViewer,
    wokeWithoutDeviceReply,
  });
  const isRtspTimeout = closedMode === STREAM_MODES.RTSP && initiator === STOP_INITIATORS.RTSP_WAKE_TIMEOUT;
  const platform = getPlatform();
  if (wokeWithoutDeviceReply && !isRtspTimeout && platform !== null) {
    void platform.recordWakeTimeout(cam, initiator);
  }

  // Clear station wake pacing when a P2P/download session ends so back-to-back switching starts immediately.
  if (closedMode !== STREAM_MODES.RTSP) stations.get(cam.getStationKey()).releaseWakeSlot();
  const backfill = cam.getBackfill();
  if (backfill.shouldClearStationQueryCooldown(closedMode)) {
    stations.get(cam.resolveStationBackfillKey(cams)).clearBackfillQueryCooldown();
  }

  resolveStopLogFn(initiator)(cam, sleepMsg);

  media.stopDecoder(cam);

  if (cam.usesEufyWs()) {
    enqueueStopStationTeardown(cam, {
      inFlightStart,
      beforeStopRpc,
      closedMode,
      hadDownloadFinished,
      hadUnexpectedRtsp,
      wokeWithoutDeviceReply: Boolean(wokeWithoutDeviceReply && isRtspTimeout),
      initiator,
    });
  }

  if (shouldPersistSnapshot) void saveCachedFrame(cam);
  media.renderCameraCards(cam);
  const telemetry = cam.getTelemetry();
  if (telemetry.isDeviceOffline()) {
    media.stopEncoder(cam);
  } else if (!(
    closedMode === STREAM_MODES.DOWNLOAD &&
    (cam.isReadyForBackfillDownload() || backfill.hasContinuation())
  )) {
    media.pushFrameToEncoder(cam);
  }

  const telemetryControl = getTelemetryControl();
  if (
    !isShuttingDown() &&
    closedMode !== STREAM_MODES.DOWNLOAD &&
    !isRtspTimeout &&
    !telemetry.isDeviceOffline() &&
    cam.usesEufyWs() &&
    telemetryControl !== null
  ) {
    void Promise.resolve(telemetryControl.refreshCameraProperties(cam)).catch((err) => {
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
  startLivestream,
  stop,
};
