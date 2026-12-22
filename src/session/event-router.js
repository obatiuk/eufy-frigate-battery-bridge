// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Eufy WebSocket event router: frozen device event dispatch table, station/driver connectivity
 * event handling, motion/person/ring trigger routing, and property change synchronization.
 */
'use strict';

const {STREAM_MODES, getEventPriority} = require('../infra/config');
const {log} = require('../infra/logger');
const {WAKE_KINDS} = require('../domain/camera');
const {
  MIN_EVENT_VIDEO_DURATION_MS,
  orchestratorContext,
  getCams,
  findCameraBySerial,
  isShuttingDown,
  isPlatformReady,
  isPlatformSettledForEvents,
  getPlatform,
  getTelemetryControl,
  getMedia,
  getFrigate,
  resumeOfflineCameraIfNeeded,
} = require('./context');
const {trigger, startRtspStream, stop} = require('./wake');
const {handleDatabaseQueryResult, handleDownloadFinishedEvent} = require('./backfill');
const {
  EUFY_CLEARED_SETTLE_MS,
  handleLivestreamStoppedEvent,
  forceStopWedgedP2pRadio,
  handleLivestreamVideoData,
  handleLivestreamAudioData,
  handleRtspLivestreamStarted,
  handleRtspLivestreamStopped,
  handleLivestreamStarted,
} = require('./livestream-events');
const {handleDownloadVideoData, handleDownloadAudioData, handleDownloadStarted} = require('./download-events');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("./context").EufyEventPayload} EufyEventPayload */

const WS_READY_EVENT_SETTLE_MS = 5000;
const STATION_RECONNECT_TELEMETRY_DELAY_MS = 3000;
const PARTIAL_PROPERTY_SYNC_OPTIONS = Object.freeze({allowCardRebuild: false, fullSync: false});

/**
 * Cancels and removes all tracked station reconnect telemetry refresh timers on the session context.
 */
function clearStationReconnectTimers() {
  orchestratorContext.clearStationReconnectTimers();
}

/**
 * Handles station-level events ('close', 'connection error', 'connect', and database query results).
 *
 * @param {EufyEventPayload} e - Station event object from eufy-security-ws.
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
      const platform = getPlatform();
      if (platform !== null && platform.isConnectionRecycling(stationCams[0])) {
        log.debug(
          'bridge',
          'ignoring HomeBase station (' + stationId + ') ' + e.event + ' during active station recycle'
        );
        return;
      }
      orchestratorContext.clearStationReconnectTimer(stationId);
      if (platform !== null) {
        platform.onCameraConnectivity(stationCams[0], false);
        platform.scheduleReconnect(stationCams[0]);
      }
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
      orchestratorContext.clearStationReconnectTimer(stationId);
      const platform = getPlatform();
      const recycling = platform !== null ? platform.isConnectionRecycling(stationCams[0]) : false;
      if (platform !== null) {
        platform.noteActivity(stationCams[0]);
      }
      for (const c of stationCams) {
        c.resetStationSyncFlags();
        const session = c.getSession();
        if (!recycling && session.isCurrent(session.getId(), STREAM_MODES.RTSP) && !session.isEstablishedRtsp()) {
          void startRtspStream(c);
        }
      }
      log.info('bridge', 'HomeBase station (' + stationId + ') P2P connected');
      if (!isShuttingDown()) {
        orchestratorContext.scheduleStationReconnectTimer(stationId, STATION_RECONNECT_TELEMETRY_DELAY_MS, () => {
          const telemetryControl = getTelemetryControl();
          if (telemetryControl !== null && isPlatformReady() && !isShuttingDown()) {
            void telemetryControl.refreshAllTelemetry(false);
          }
        });
      }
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
 * Handles Eufy motion/person/pet/ring trigger events (both state=true start and state=false end).
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Trigger event payload from eufy-security-ws.
 */
function handleTriggerEvent(cam, e) {
  const now = Date.now();
  const evName = String(e.event || '');
  const tc = getTelemetryControl();
  const personName = tc && tc.extractRecognizedPerson ? tc.extractRecognizedPerson(e) : '';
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
  if (e.state === true && isPlatformSettledForEvents(now, WS_READY_EVENT_SETTLE_MS)) {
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
      getMedia().pushFrameToEncoder(cam, now);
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
      getFrigate().frigateEvent(cam, evName, personName);
    }
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Event payload.
 */
function handlePropertyChanged(cam, e) {
  const platform = getPlatform();
  if (platform !== null) {
    platform.noteActivity(cam);
  }
  const session = cam.getSession();
  session.markDeviceHeard();
  const telemetry = cam.getTelemetry();
  const prevRssi = telemetry.getRssi();
  const propName = typeof e.name === 'string' ? e.name : '';
  const tc = getTelemetryControl();
  if (propName && tc && tc.isTrackedPropertyEvent && tc.applyDeviceProperties && tc.isTrackedPropertyEvent(propName)) {
    tc.applyDeviceProperties(cam, {[propName]: e.value}, PARTIAL_PROPERTY_SYNC_OPTIONS);
  }
  if (propName === 'wifiRssi' && telemetry.getRssi() !== prevRssi && cam.recordIdleRssiChange(Date.now())) {
    forceStopWedgedP2pRadio(cam);
  }
  const mappedTriggerEvent =
    propName && tc && tc.resolvePropertyTriggerEvent ? tc.resolvePropertyTriggerEvent(propName) : '';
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
 * @type {Readonly<Record<string, (cam: Camera, e: EufyEventPayload) => void>>}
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
 * @param {EufyEventPayload} e - Driver event object from eufy-security-ws.
 */
function handleDriverEvent(e) {
  const tc = getTelemetryControl();
  switch (e.event) {
    case 'disconnect': {
      if (tc && tc.noteCloudDriverDisconnected) tc.noteCloudDriverDisconnected();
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
      if (tc && tc.noteCloudDriverConnected) tc.noteCloudDriverConnected();
      if (tc !== null && isPlatformReady() && !isShuttingDown()) {
        log.info('bridge', 'eufy-security-ws cloud driver connected, refreshing camera telemetry');
        void tc.refreshAllTelemetry(false);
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
 * @param {EufyEventPayload} eventPayload - Event object from eufy-security-ws.
 */
function onEvent(eventPayload) {
  if (isShuttingDown()) {
    clearStationReconnectTimers();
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
    const tc = getTelemetryControl();
    if (cam && cam.usesEufyWs() && tc && tc.applyDeviceProperties) {
      tc.applyDeviceProperties(cam, e.device);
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
  clearStationReconnectTimers,
};
