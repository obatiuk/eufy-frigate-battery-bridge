// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * HomeBase station P2P connectivity checks, wedged-session recycling,
 * reconnect timers, and RTSP wake URL recovery.
 */
'use strict';

const {sleep} = require('../../../infra/config/constants');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {stations} = require('../../../domain/station');
const {eufySession, isWsReady, getCams, isShuttingDown, call} = require('./ws-transport');
const {
  applyDeviceProperties,
  refreshCameraRtspProperties,
  setCameraProperty,
  setRtspToggleInFlight,
  waitForRtspStreamEnabled,
} = require('./telemetry-sync');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../../../domain/camera/stream-session").SessionAttempt} SessionAttempt */

const STATION_RECOVERY_COOLDOWN_MS = 60000;
const STATION_DISCONNECT_RETRY_MS = 10000;
const ZOMBIE_STATION_TIMEOUT_THRESHOLD = 1;
const RTSP_TOGGLE_SETTLE_MS = 500;

/**
 * Awaits any in-flight `rtspStream` (`false -> true`) toggle on `cam` so concurrent wakes never
 * dispatch `device.start_rtsp_livestream` during the settle pause while `rtspStream` is `false`.
 *
 * @param {Camera} cam - Camera domain instance.
 */
async function awaitPendingRtspToggle(cam) {
  const pending = eufySession.getRtspTogglePromise(cam.getSerial());
  if (pending) {
    await pending;
  }
}

/**
 * Cycles `rtspStream` (`false -> true`) with a settle pause between writes so HomeBase processes
 * the disable before the re-enable, deduplicating concurrent calls per camera, confirming
 * `rtspStream=true` after re-enable, and always sending `rtspStream=true` in `finally` so a
 * superseded wake never strands RTSP disabled.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{shouldAbort?: () => boolean}} [opts={}] - Optional confirmation abort options.
 */
async function cycleRtspStreamProperty(cam, opts = {}) {
  const serial = cam.getSerial();
  const existing = eufySession.getRtspTogglePromise(serial);
  if (existing) {
    await existing;
    return;
  }
  if (!isWsReady()) {
    return;
  }
  const session = cam.getSession();
  const customShouldAbort = opts && typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null;
  const shouldAbortConfirm = () =>
    isShuttingDown() || session.isEstablishedRtsp() || Boolean(customShouldAbort && customShouldAbort());
  const run = (async () => {
    setRtspToggleInFlight(serial, true);
    try {
      await setCameraProperty(cam, 'rtspStream', false);
      let reenabled = false;
      try {
        await sleep(RTSP_TOGGLE_SETTLE_MS);
      } finally {
        reenabled = isWsReady() ? await setCameraProperty(cam, 'rtspStream', true) : false;
      }
      const confirmed = reenabled ? await waitForRtspStreamEnabled(cam, {shouldAbort: shouldAbortConfirm}) : false;
      if (!reenabled || !confirmed) {
        cam.setRtspPropertyChecked(false);
      }
    } finally {
      setRtspToggleInFlight(serial, false);
    }
  })();
  eufySession.setRtspTogglePromise(serial, run);
  try {
    await run;
  } finally {
    eufySession.clearRtspTogglePromise(serial, run);
  }
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate record value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainStationRecord(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true while recoverUnresponsiveStation is actively recycling stationSn via
 * station.disconnect -> station.connect.
 *
 * @param {string} stationSn - Station serial number.
 * @returns {boolean}
 */
function isStationRecycling(stationSn) {
  return Boolean(stationSn && stations.get(stationSn).isRecycling());
}

/**
 * Updates stationConnected health on all cameras belonging to stationSn and refreshes sleeping cards if changed.
 *
 * @param {string} stationSn - Station serial number.
 * @param {boolean} connected - Whether the station P2P link is connected.
 */
function updateStationHealth(stationSn, connected) {
  if (!stationSn) {
    return;
  }
  const now = Date.now();
  stations.get(stationSn).markDisconnected(!connected);
  for (const cam of getCams()) {
    if (!cam.isOnStation(stationSn)) {
      continue;
    }
    const session = cam.getSession();
    const telemetry = cam.getTelemetry();
    const changed = telemetry.updateServiceHealth({stationConnected: connected}, now);
    if (
      connected &&
      eufySession.invokeResumeOfflineEncoder(cam, 'HomeBase station (' + stationSn + ') reconnected', now)
    ) {
      continue;
    }
    if (changed) {
      eufySession.invokeRenderCards(cam);
      if (!session.isBackfillPlayback()) {
        eufySession.invokePushFrame(cam, now);
      }
    }
  }
}

/**
 * Records live device/station activity on stationSn, clearing unresponsive wake counters and reconnect timers.
 *
 * @param {string} stationSn - Station serial number.
 */
function noteStationActivity(stationSn) {
  if (!stationSn) {
    return;
  }
  stations.get(stationSn).noteActivity();
  updateStationHealth(stationSn, true);
}

/**
 * Returns true when a camera on stationSn is actively streaming and has already decoded video.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {string} stationSn - HomeBase station serial number.
 * @returns {boolean}
 */
function hasActiveVideoOnStation(cam, stationSn) {
  const session = cam.getSession();
  return cam.isOnStation(stationSn) ? session.hasActiveVideoFlow() : false;
}

/**
 * Coordinates mutually recursive HomeBase station reconnect, wedged-session recycling,
 * and connectivity probe actions without module-level mutable state.
 */
class StationRecovery {
  /**
   * Schedules a non-blocking periodic station.connect check after a HomeBase station emits 'close' or
   * 'connection error'.
   *
   * @param {string} stationSn - Disconnected station serial number.
   */
  static scheduleStationReconnect(stationSn) {
    if (!stationSn) {
      return;
    }
    stations.get(stationSn).scheduleReconnect(STATION_DISCONNECT_RETRY_MS, async () => {
      if (!isWsReady() || isShuttingDown()) {
        return;
      }
      await StationRecovery.ensureStationConnected(stationSn);
      const checkRes = await call({command: 'station.is_connected', serialNumber: stationSn});
      if (isWsReady() && (!checkRes.success || (checkRes.result && checkRes.result.connected === false))) {
        StationRecovery.scheduleStationReconnect(stationSn);
      }
    });
  }

  /**
   * Recovers a disconnected or zombie HomeBase station P2P session in eufy-security-ws.
   *
   * @param {string} stationSn - Target station serial number.
   * @param {string} reason - Diagnostic reason for recovery.
   * @param {boolean} [forceRecycle=false] - Whether to recycle via station.disconnect -> station.connect
   *   even when station.is_connected reports true.
   * @returns {Promise<boolean>} True if a station reconnect or recycle command was dispatched.
   */
  static async recoverUnresponsiveStation(stationSn, reason, forceRecycle = false) {
    if (!isWsReady() || !stationSn) {
      return false;
    }
    const station = stations.get(stationSn);
    station.markKnown();
    const stRes = await call({command: 'station.is_connected', serialNumber: stationSn});
    if (stRes.success && stRes.result && stRes.result.connected === false) {
      updateStationHealth(stationSn, false);
      log.warn(
        'bridge',
        'HomeBase station (' + stationSn + ') P2P is disconnected (' + reason + '), sending station.connect'
      );
      const connRes = await call({command: 'station.connect', serialNumber: stationSn});
      if (connRes.success) {
        noteStationActivity(stationSn);
      } else {
        StationRecovery.scheduleStationReconnect(stationSn);
      }
      return true;
    }
    if (!forceRecycle) {
      return false;
    }

    const now = Date.now();
    const cams = getCams();
    const hasActiveVideo = cams.some((c) => hasActiveVideoOnStation(c, stationSn));
    if (!station.canRecycle(now, hasActiveVideo, STATION_RECOVERY_COOLDOWN_MS)) {
      return false;
    }

    station.markRecycleStarted(now);
    for (const c of cams) {
      if (c.isOnStation(stationSn)) {
        c.resetStationSyncFlags();
      }
    }
    log.warn(
      'bridge',
      'HomeBase station (' +
        stationSn +
        ') P2P session appears wedged (' +
        reason +
        '), recycling via station.disconnect -> station.connect'
    );
    try {
      await call({command: 'station.disconnect', serialNumber: stationSn});
      const connRes = await call({command: 'station.connect', serialNumber: stationSn});
      if (connRes.success) {
        noteStationActivity(stationSn);
      }
    } finally {
      station.markRecycleFinished();
    }
    return true;
  }

  /**
   * Checks whether stationSn is connected in eufy-security-ws and sends station.connect when disconnected.
   *
   * @param {string} stationSn - Station serial number.
   * @returns {Promise<boolean>} True if a reconnect action was triggered.
   */
  static async ensureStationConnected(stationSn) {
    if (!isWsReady() || !stationSn) {
      return false;
    }
    stations.registerKnown(stationSn);
    const res = await call({command: 'station.is_connected', serialNumber: stationSn});
    if (res.success && res.result && res.result.connected === false) {
      updateStationHealth(stationSn, false);
      log.warn(
        'bridge',
        'HomeBase station (' + stationSn + ') P2P link is disconnected, reconnecting via station.connect'
      );
      const connRes = await call({command: 'station.connect', serialNumber: stationSn});
      if (connRes.success) {
        noteStationActivity(stationSn);
      } else {
        StationRecovery.scheduleStationReconnect(stationSn);
      }
      return true;
    }
    if (!res.success && res.errorCode === 'no_reply') {
      return StationRecovery.recoverUnresponsiveStation(stationSn, 'station.is_connected no_reply', true);
    }
    if (res.success && res.result && res.result.connected === true) {
      updateStationHealth(stationSn, true);
    }
    return false;
  }
}

const {scheduleStationReconnect, recoverUnresponsiveStation, ensureStationConnected} = StationRecovery;

/**
 * Resolves the HomeBase station serial from a captured SessionAttempt or the live camera registry.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured session attempt token.
 * @returns {string}
 */
function resolveAttemptStationSerial(cam, attempt) {
  return attempt.stationSerial || cam.resolveHomeBaseStationSerial(getCams());
}

/**
 * Ensures station P2P connectivity before a P2P livestream retry, recycling wedged stations on retry >= 2.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured P2P session attempt token.
 */
async function ensureStationReadyForP2pRetry(cam, attempt) {
  const session = cam.getSession();
  if (!attempt.isCurrent() || session.isFirstWakeAttempt() || session.hasGotVideo()) {
    return;
  }
  const stationSn = resolveAttemptStationSerial(cam, attempt);
  if (session.getRestartCount() >= 2 && !session.hasHeardFromDevice()) {
    await recoverUnresponsiveStation(stationSn, 'p2p wake stalled (retry=' + session.getRestartCount() + ')', true);
    return;
  }
  await ensureStationConnected(stationSn);
}

/**
 * Refreshes camera properties from HomeBase during RTSP wake/retry without clearing `wakeTimedOutOffline`
 * when a camera is already marked offline.
 *
 * @param {Camera} cam - Camera domain instance.
 */
async function syncRtspWakeDeviceProperties(cam) {
  const telemetry = cam.getTelemetry();
  if (telemetry.isDeviceOffline()) {
    await refreshCameraRtspProperties(cam);
    return;
  }
  const propsRes = await call({command: 'device.get_properties', serialNumber: cam.getSerial()});
  if (propsRes.success && propsRes.result && isPlainStationRecord(propsRes.result.properties)) {
    applyDeviceProperties(cam, propsRes.result.properties, {allowCardRebuild: false, fullSync: true});
  }
}

/**
 * Ensures rtspStream is enabled on initial wake and recovers disconnected stations or missing
 * rtspStreamUrl values on subsequent RTSP wake retries.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 */
async function prepareRtspWakeAttempt(cam, attempt) {
  const session = cam.getSession();
  if (!attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  await awaitPendingRtspToggle(cam);
  if (!attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  if (session.isFirstWakeAttempt()) {
    if (!cam.hasRtspPropertyChecked() || !cam.getRtspUrl()) {
      await setCameraProperty(cam, 'rtspStream', true);
    }
    return;
  }
  await ensureStationConnected(resolveAttemptStationSerial(cam, attempt));
  if (!attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  if (session.getRestartCount() === 1) {
    const hadRtspUrl = Boolean(cam.getRtspUrl());
    const toggleReason = hadRtspUrl
      ? 'RTSP stream stalled without video on retry, toggling rtspStream (false -> true) to reset HomeBase stream'
      : 'RTSP URL still empty on retry, toggling rtspStream (false -> true) to refresh HomeBase URL';
    log.debug(cam, toggleReason + ' (session=' + attempt.id + ')');
    await cycleRtspStreamProperty(cam, {
      shouldAbort: () => !session.isActiveRtsp() || session.isEstablishedRtsp() || isShuttingDown(),
    });
    if (attempt.isCurrent() && !session.isEstablishedRtsp() && (hadRtspUrl || !cam.getRtspUrl())) {
      await syncRtspWakeDeviceProperties(cam);
    }
  }
}

/**
 * Queries device.get_properties when rtspStreamUrl is still empty after start_rtsp_livestream,
 * and recycles a wedged HomeBase station when retries receive zero device replies.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 */
async function ensureRtspUrlAfterWakeStart(cam, attempt) {
  const serial = cam.getSerial();
  const session = cam.getSession();
  const restartCount = session.getRestartCount();
  if (!cam.getRtspUrl() && attempt.isCurrent() && !session.isEstablishedRtsp()) {
    await syncRtspWakeDeviceProperties(cam);
  }
  const needsStationRecycle = restartCount >= 2 || (restartCount === 1 && !cam.getRtspUrl());
  if (!needsStationRecycle || session.hasHeardFromDevice() || !attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  const stationSn = resolveAttemptStationSerial(cam, attempt);
  const recycleReason = cam.getRtspUrl()
    ? 'rtsp wake stalled (retry=' + restartCount + ')'
    : 'rtspStreamUrl empty after retry toggle';
  const recycled = await recoverUnresponsiveStation(stationSn, recycleReason, true);
  if (recycled && attempt.isCurrent() && !session.isEstablishedRtsp()) {
    const hadRtspUrl = Boolean(cam.getRtspUrl());
    await setCameraProperty(cam, 'rtspStream', true);
    session.markRtspStartCommandSent(Date.now());
    try {
      await call({command: 'device.start_rtsp_livestream', serialNumber: serial});
    } finally {
      session.markRtspStartCommandSettled(Date.now());
    }
    if (attempt.isCurrent() && !session.isEstablishedRtsp() && (hadRtspUrl || !cam.getRtspUrl())) {
      await syncRtspWakeDeviceProperties(cam);
    }
  }
}

/**
 * Refreshes device properties when 'rtsp livestream started' arrives before rtspStreamUrl is populated,
 * toggling rtspStream (false -> true) immediately if the HomeBase URL is still empty.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {SessionAttempt} attempt - Captured RTSP session attempt token.
 */
async function refreshMissingRtspUrlOnStart(cam, attempt) {
  const session = cam.getSession();
  await syncRtspWakeDeviceProperties(cam);
  if (cam.getRtspUrl() || !attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  log.debug(
    cam,
    'RTSP URL still empty after RTSP livestream started, ' +
      'toggling rtspStream (false -> true) to refresh HomeBase URL (session=' +
      attempt.id +
      ')'
  );
  await cycleRtspStreamProperty(cam, {
    shouldAbort: () => !session.isActiveRtsp() || session.isEstablishedRtsp() || isShuttingDown(),
  });
  if (cam.getRtspUrl() || !attempt.isCurrent() || session.isEstablishedRtsp()) {
    return;
  }
  await syncRtspWakeDeviceProperties(cam);
}

/**
 * Records an unresponsive camera wake timeout on stationSn and recycles zombie P2P sessions once threshold is reached.
 *
 * @param {string} stationSn - Station serial number.
 * @param {string} initiator - Timeout stop initiator string.
 */
async function recordStationWakeTimeout(stationSn, initiator) {
  if (!isWsReady() || !stationSn) {
    return;
  }
  const count = stations.get(stationSn).recordWakeTimeout();
  await recoverUnresponsiveStation(stationSn, initiator + ' x' + count, count >= ZOMBIE_STATION_TIMEOUT_THRESHOLD);
}

/**
 * Dispatches `driver.connect` without blocking LAN station setup or telemetry recovery during WAN outages.
 */
function triggerBackgroundDriverConnect() {
  void call({command: 'driver.connect'}).catch((err) => {
    log.debug('bridge', 'background driver.connect failed: ' + formatErrorMessage(err));
  });
}

/**
 * Reconnects the eufy-security-ws cloud driver and checks all known HomeBase stations after a failed RPC refresh.
 * Only timeout failures (`no_reply`) force-recycle `connected: true` stations via `station.disconnect -> connect`;
 * non-timeout cloud failures (e.g. `driver_not_connected` during a WAN outage) preserve healthy LAN P2P links.
 *
 * @param {string} reason - Failure reason from driver.poll_refresh.
 */
async function recoverDriverAndStations(reason) {
  if (!isWsReady()) {
    return;
  }
  const isTimeoutFailure = typeof reason === 'string' && reason.includes('no_reply');
  if (isTimeoutFailure) {
    await call({command: 'driver.connect'});
  } else {
    triggerBackgroundDriverConnect();
  }
  for (const stationSn of stations.collectKnownSerials(getCams())) {
    if (!isWsReady()) {
      return;
    }
    await recoverUnresponsiveStation(stationSn, reason, isTimeoutFailure);
  }
}

/**
 * Verifies driver and station connectivity from the start_listening snapshot on initial WebSocket handshake.
 * Cloud `driver.connect` runs non-blocking so LAN HomeBase `station.connect` is never stalled during WAN outages.
 *
 * @param {Record<string, unknown>} stateObj - State dictionary from start_listening.result.state.
 */
async function ensureInitialDriverAndStationsConnected(stateObj) {
  if (!isWsReady()) {
    return;
  }
  const driverState = stateObj && isPlainStationRecord(stateObj.driver) ? stateObj.driver : null;
  if (driverState && driverState.connected === false) {
    log.warn('bridge', 'eufy-security-ws driver is disconnected on startup, sending driver.connect');
    triggerBackgroundDriverConnect();
  } else {
    const drvRes = await call({command: 'driver.is_connected'});
    if (drvRes.success && drvRes.result && drvRes.result.connected === false) {
      log.warn('bridge', 'eufy-security-ws driver reported connected=false, sending driver.connect');
      triggerBackgroundDriverConnect();
    }
  }

  /** @type {Set<string>} */
  const handledStations = new Set();
  const rawStations = (stateObj && Array.isArray(stateObj.stations) && stateObj.stations) || [];
  for (const entry of rawStations) {
    const entryObj = isPlainStationRecord(entry) ? entry : null;
    const sn = typeof entry === 'string' ? entry : entryObj ? entryObj.serialNumber : undefined;
    if (!sn || typeof sn !== 'string') {
      continue;
    }
    stations.registerKnown(sn);
    if (entryObj && entryObj.connected === false) {
      handledStations.add(sn);
      updateStationHealth(sn, false);
      log.warn('bridge', 'HomeBase station (' + sn + ') is disconnected on startup, sending station.connect');
      const connRes = await call({command: 'station.connect', serialNumber: sn});
      if (connRes.success) {
        noteStationActivity(sn);
      } else {
        scheduleStationReconnect(sn);
      }
    }
  }

  for (const sn of stations.collectKnownSerials(getCams())) {
    if (!handledStations.has(sn)) {
      await ensureStationConnected(sn);
    }
  }
}

module.exports = {
  isStationRecycling,
  updateStationHealth,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  cycleRtspStreamProperty,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  recordStationWakeTimeout,
  scheduleStationReconnect,
  recoverDriverAndStations,
  ensureInitialDriverAndStationsConnected,
};
