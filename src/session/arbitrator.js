// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-station P2P livestream slot arbitration, priority preemption, and parallel RTSP wake activation.
 */
'use strict';

const {log} = require('../infra/logger');
const {Camera} = require('../domain/camera');
const {stations} = require('../domain/station');
const {
  STATION_WAKE_PACING_MS,
  STOP_INITIATORS,
  getCams,
  isShuttingDown,
  isPlatformReady,
  getMedia,
  getFrigate,
} = require('./context');
const {startRtspStream, startLivestream, stop} = require('./wake');

const P2P_WAKE_STALL_PREEMPT_MS = 8000;

/**
 * Wakes a single RTSP-capable camera in parallel without consuming a station P2P slot.
 *
 * @param {Camera} rCam - RTSP-capable Camera instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function activateRtspCamera(rCam, now) {
  const media = getMedia();
  stations.get(rCam.getStationKey()).paceDirectWake(now, STATION_WAKE_PACING_MS);
  const wakeLog = rCam.beginRtspWakeSession(now);
  media.pushFrameToEncoder(rCam, now);
  log.info(rCam, wakeLog);
  void startRtspStream(rCam);
}

/**
 * Arbitrates the P2P livestream slot for a single stationSerial group.
 *
 * @param {string} stationKey - Station serial identifier.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function arbitrateStationP2pSlot(stationKey, now) {
  const media = getMedia();
  const frigate = getFrigate();
  const stationCams = getCams().filter((c) => c.belongsToStationP2pSlot(stationKey));
  let cur = stationCams.find((c) => c.isOccupyingStationP2pChannel());

  if (cur && cur.getSession().hasExpiredLiveHold(now)) {
    if (cur.isExtendCheckInFlight()) {
      return;
    }
    stop(cur, 'hold/view timer expired, no more activity or viewers', {
      preemptedByViewer: false,
      initiator: STOP_INITIATORS.TIMER,
    });
    cur = undefined;
  }

  const wanting = stationCams.filter((c) => c.wantsWake(now));
  if (!wanting.length || !isPlatformReady()) {
    return;
  }

  const pick = wanting.sort(Camera.compareWanting)[0];

  const session = pick.getSession();
  if (cur && cur.getSession().isBackfillPlayback()) {
    if (cur.isUrgentBackfillProtectedFrom(pick, now)) {
      return;
    }
    stop(cur, 'backfill download preempted by live request on ' + pick.getName() + ' (' + session.getReason() + ')', {
      preemptedByViewer: !session.isInMotion(now),
      initiator: 'bridge-arbitrator/live-over-download',
    });
    cur = undefined;
  }

  if (cur) {
    if (!pick.canPreempt(cur, now, {stallPreemptMs: P2P_WAKE_STALL_PREEMPT_MS})) {
      const curName = cur.getName();
      for (const c of wanting) {
        const cSession = c.getSession();
        if (!cSession.isInMotion(now)) {
          c.clearViewerQueue('blocked by active stream on ' + curName);
        } else {
          c.expireBlockedMotionHold(cur);
        }
        media.pushFrameToEncoder(c, now);
      }
      return;
    }

    const pickScore = pick.getEffectivePriority(now);
    const curScore = cur.getEffectivePriority(now);
    const preemptInitiator = pick.resolvePreemptInitiator(cur, now);
    stop(
      cur,
      'preempted by ' +
        pick.getName() +
        ' (' +
        session.getReason() +
        ', priority=' +
        pickScore +
        ' vs ' +
        curScore +
        ')',
      {preemptedByViewer: !session.isInMotion(now), initiator: preemptInitiator}
    );
  }

  const pickName = pick.getName();
  for (const c of wanting) {
    const cSession = c.getSession();
    if (c !== pick && !cSession.isInMotion(now)) {
      c.clearViewerQueue('not selected by arbitrator, ' + pickName + ' won station slot');
    }
  }

  stations.get(stationKey).paceDirectWake(now, STATION_WAKE_PACING_MS);
  const wakeSummary = pick.beginP2pWakeSession(now);
  media.pushFrameToEncoder(pick, now);
  log.info(pick, wakeSummary.wakeLog);
  if (wakeSummary.shouldFileEvent) {
    frigate.frigateEvent(pick, wakeSummary.eventReason, wakeSummary.personName);
  }
  void startLivestream(pick);
}

/**
 * Arbitrates RTSP and per-station P2P camera streams across all configured cameras.
 *
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function arbitrate(now = Date.now()) {
  if (isShuttingDown()) {
    return;
  }
  const cams = getCams();
  for (let i = 0; i < cams.length; i++) {
    const rCam = cams[i];
    const session = rCam.getSession();
    if (session.isActiveRtsp() && session.hasExpiredLiveHold(now) && !rCam.isExtendCheckInFlight()) {
      stop(rCam, 'RTSP hold/view timer expired', {preemptedByViewer: false, initiator: STOP_INITIATORS.TIMER});
    }
  }

  for (let i = 0; i < cams.length; i++) {
    const rCam = cams[i];
    if (rCam.wantsRtspWake(now)) {
      activateRtspCamera(rCam, now);
    }
  }

  let hasP2pWork = false;
  for (let i = 0; i < cams.length; i++) {
    const c = cams[i];
    if (!c.isRtspCapable() && (c.isOccupyingStationP2pChannel() || c.wantsWake(now))) {
      hasP2pWork = true;
      break;
    }
  }
  if (!hasP2pWork) {
    return;
  }

  const stationKeys = new Set(cams.filter((c) => !c.isRtspCapable()).map((c) => c.getStationKey()));
  for (const stationKey of stationKeys) {
    arbitrateStationP2pSlot(stationKey, now);
  }
}

module.exports = {
  arbitrate,
};
