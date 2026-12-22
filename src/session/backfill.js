// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * HomeBase local database clip queries, serialized per-station backfill queue draining,
 * and download-finished session transitions.
 */
'use strict';

const {BACKFILL_DELAY_MS, STREAM_MODES} = require('../infra/config');
const {log, formatErrorMessage} = require('../infra/logger');
const {Camera} = require('../domain/camera');
const {stations} = require('../domain/station');
const {BACKFILL_MAX_QUERY_ATTEMPTS, formatBackfillQueryDateRange} = require('../domain/backfill-job');
const {
  getCams,
  findCameraBySerial,
  isShuttingDown,
  isPlatformReady,
  getRecordingSource,
  getMedia,
  getFrigate,
  getStationTransition,
} = require('./context');
const {stop} = require('./wake');
const {arbitrate} = require('./arbitrator');

const BACKFILL_MIN_EVENT_AGE_MS = 4000;
const BACKFILL_QUERY_COOLDOWN_MS = 4000;

/**
 * Executes one serialized backfill expiry, download start, or recording query step
 * for all cameras attached to stationKey.
 *
 * @param {string} stationKey - Canonical HomeBase backfill station key.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
async function runStationBackfillStep(stationKey, now) {
  const recordingSource = getRecordingSource();
  if (recordingSource === null || !isPlatformReady() || isShuttingDown()) return;
  const media = getMedia();
  const frigate = getFrigate();
  const cams = getCams();
  const stationCams = cams.filter((c) => c.isStationBackfillMember(stationKey, cams));
  if (!stationCams.length) return;

  for (const c of stationCams) {
    const expiredReason = c.expirePendingBackfillIfNeeded(now, BACKFILL_MIN_EVENT_AGE_MS);
    if (expiredReason) {
      media.pushFrameToEncoder(c, now);
      log.debug(c, 'expired unfulfilled backfill request (' + expiredReason + ')');
      if (c.wantsWake(now)) arbitrate(now);
    }
  }

  const readyCam = Camera.selectReadyBackfillCam(stationCams, cams, {now, delayMs: BACKFILL_DELAY_MS});
  if (readyCam) {
    const {clip, wakeLog} = readyCam.startNextBackfillDownload(now);
    const attempt = readyCam.captureSessionAttempt(STREAM_MODES.DOWNLOAD, cams);
    log.info(readyCam, wakeLog);
    frigate.frigateEvent(readyCam, clip.event || 'motion detected', clip.personName || '');

    await getStationTransition(readyCam);
    if (!attempt.isCurrent()) return;

    const res = await recordingSource.startDownload(readyCam, {
      storagePath: clip.storagePath,
      cipherId: clip.cipherId,
      clipMs: clip.clipMs || 0,
    });
    if (!res.ok && attempt.isCurrent()) {
      const errDetail = res.detail || res.errorCode || 'failed';
      log.warn(readyCam, 'device.start_download failed (errorCode=' + errDetail + ')');
      stop(readyCam, 'start_download RPC failed (' + errDetail + ')', {
        preemptedByViewer: false,
        initiator: 'error/download-failed',
      });
      arbitrate(now);
    }
    return;
  }

  const station = stations.get(stationKey);
  const queryCam = Camera.selectQueryableBackfillCam(stationCams, cams, {
    now,
    minEventAgeMs: BACKFILL_MIN_EVENT_AGE_MS,
    queryCooldownMs: BACKFILL_QUERY_COOLDOWN_MS,
    delayMs: BACKFILL_DELAY_MS,
    stationLastQueryAt: station.getLastBackfillQueryAt(),
  });
  if (!queryCam) return;

  const queryState = queryCam.beginBackfillDatabaseQuery(now, BACKFILL_MAX_QUERY_ATTEMPTS);
  if (!queryState.allowed) {
    media.pushFrameToEncoder(queryCam, now);
    log.warn(
      queryCam,
      'giving up on backfill query after ' + BACKFILL_MAX_QUERY_ATTEMPTS + ' attempts (' + queryState.reason + ')'
    );
    if (queryCam.wantsWake(now)) arbitrate(now);
    return;
  }

  const stationSn = queryCam.resolveHomeBaseStationSerial(cams);
  if (!stationSn) {
    log.warn(queryCam, 'cannot query backfill clip: stationSerial not yet known');
    return;
  }

  station.markBackfillQueried(now);
  log.debug(queryCam, queryCam.formatBackfillQueryAttemptLog(stationSn, queryState));
  await recordingSource.queryRecordings(
    queryCam,
    formatBackfillQueryDateRange(now),
    queryCam.getBackfill().needsLatestInfoQuery()
  );
}

/**
 * Serializes backfill processing for a single HomeBase station key, coalescing any re-entrant
 * requests that arrive while an RPC step is already in flight so they run sequentially afterward.
 *
 * @param {string} stationKey - Canonical HomeBase backfill station key.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {Promise<void>}
 */
function scheduleStationBackfill(stationKey, now) {
  return stations.get(stationKey).scheduleBackfill(
    now,
    (stepNow) => runStationBackfillStep(stationKey, stepNow),
    (err) => log.error('bridge', 'backfill queue processing failed: ' + formatErrorMessage(err, true))
  );
}

/**
 * Returns true when at least one Eufy-managed camera has pending, queued, or matched backfill work.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @returns {boolean}
 */
function hasPendingBackfillWork(cams) {
  for (let i = 0; i < cams.length; i++) {
    const cam = cams[i];
    const backfill = cam.getBackfill();
    if (cam.usesEufyWs() && backfill.hasPending()) {
      return true;
    }
  }
  return false;
}

/**
 * Queries HomeBase local databases and starts downloading missed event clips when station P2P slots are idle.
 *
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
async function processBackfillQueue(now = Date.now()) {
  if (getRecordingSource() === null || !isPlatformReady() || isShuttingDown()) {
    return;
  }
  const cams = getCams();
  if (!hasPendingBackfillWork(cams)) {
    return;
  }
  try {
    const stationKeys = Camera.collectStationBackfillKeys(cams);
    await Promise.all(stationKeys.map((stationKey) => scheduleStationBackfill(stationKey, now)));
  } catch (err) {
    log.error('bridge', 'backfill queue processing failed: ' + formatErrorMessage(err, true));
  }
}

/**
 * Handles station database query results ("database query local" / "database query latest")
 * to locate and download missed event clips from the HomeBase internal storage.
 *
 * @param {unknown} e - Station event payload from the active recording source.
 */
function handleDatabaseQueryResult(e) {
  const recordingSource = getRecordingSource();
  if (recordingSource === null || typeof recordingSource.parseDatabaseQueryEvent !== 'function') {
    return;
  }
  const {eventLog, matches} = recordingSource.parseDatabaseQueryEvent(e);
  log.debug('bridge', eventLog);
  if (!matches.length) return;

  const now = Date.now();
  let matchedAny = false;
  for (const {serialNumber, record} of matches) {
    const cam = findCameraBySerial(serialNumber);
    if (!cam) continue;
    const backfill = cam.getBackfill();
    if (backfill.canMatchQueryResult(now) && backfill.tryMatchCandidate(record)) {
      matchedAny = true;
      log.debug(cam, backfill.formatClipMatchLog(record));
    }
  }
  if (matchedAny) void processBackfillQueue(now);
}

/**
 * Handles 'download finished' events from eufy-security-ws for post-event clip backfill.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function handleDownloadFinishedEvent(cam) {
  const session = cam.getSession();
  const mySession = session.getId();
  if (!session.isCurrent(mySession, STREAM_MODES.DOWNLOAD)) {
    return;
  }
  const media = getMedia();
  const frigate = getFrigate();
  media.flushDecoderInput(cam);
  const now = Date.now();
  const bufferedCount = cam.markDownloadFinished(now);
  stations.get(cam.getStationKey()).releaseWakeSlot();
  arbitrate(now);
  void processBackfillQueue(now);
  if (cam.shouldExtendFrigateEvent(now)) {
    frigate.frigateEvent(cam, cam.getBackfillEventLabel(), cam.getBackfillEventPerson());
  }
  if (bufferedCount > 0) {
    log.debug(cam, cam.formatBackfillTransferCompleteLog(bufferedCount));
    return;
  }
  log.debug(
    cam,
    'eufy clip transfer complete, flushing decoder and holding final frame before sleep (session=' + mySession + ')'
  );
}

module.exports = {
  handleDatabaseQueryResult,
  hasPendingBackfillWork,
  processBackfillQueue,
  handleDownloadFinishedEvent,
};
