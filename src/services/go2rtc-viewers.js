// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * go2rtc viewer detection: one bulk stream-table poll per tick, viewer wake classification, and go2rtc API
 * connectivity tracking.
 */
'use strict';

const {cfg} = require('../config');
const {log, formatErrorMessage} = require('../logger');
const {WAKE_KINDS} = require('../domain/camera');
const {OFFLINE_SNAPSHOT_SEED_MS, pushFrameToEncoder, seedOfflineCameraSnapshots} = require('../media/encoder');
const {
  readHttpErrorSnippet,
  FRIGATE_FAST_QUERY_TIMEOUT_MS,
  UpstreamHealthTracker,
  EpisodeLogGate,
} = require('./upstream-health');

/** @typedef {import("../domain/camera").Camera} Camera */
/**
 * @typedef {Readonly<{
 *   id: string|number,
 *   user_agent: string,
 *   format_name: string,
 *   protocol: string,
 *   remote_addr: string,
 * }>} Go2rtcConsumer
 */
/**
 * @typedef {Readonly<{
 *   consumers: ReadonlyArray<Go2rtcConsumer>,
 * }>} Go2rtcStreamInfo
 */
/**
 * @typedef {{
 *   rtspDirect?: boolean,
 *   camActive?: boolean,
 *   alreadyViewing?: boolean,
 *   isDashboardGrid?: boolean,
 *   blockedByOffline?: boolean,
 *   offlineReason?: string|null,
 *   blockedByBackfill?: boolean,
 *   blockedByP2pMotion?: boolean,
 *   activeMotionCamName?: string,
 *   blockedByEco?: boolean,
 *   batteryPct?: number|null,
 *   inCooldown?: boolean,
 * } & Record<string, unknown>} ViewerActionParams
 */
/**
 * @typedef {{
 *   isShuttingDown: () => boolean,
 *   fetchAllCameraTelemetry: (forceRefresh?: boolean) => unknown,
 *   stopCam: (cam: Camera, reason: string, opts?: { preemptedByViewer?: boolean, initiator?: string }) => unknown,
 *   triggerCam: (
 *     cam: Camera,
 *     spec: { reason: string, ms: number, kind: 'motion'|'view', initiator?: string, evPriority?: number }
 *   ) => unknown,
 * }} PollViewersHooks
 */

const INTERNAL_RECORDER_USER_AGENT_REGEX = /FFmpeg Frigate|^go2rtc/i;
const VIEWER_ACTION_JOINED_WHILE_LIVE = 'joined while live, does not extend it';
const VIEWER_ACTION_IN_COOLDOWN = 'ignored, camera just went to sleep (cooldown)';
const DIRECT_RTSP_VIEWER_ACTIONS = Object.freeze({
  ACTIVE: 'streaming direct RTSP',
  IDLE: 'connecting direct RTSP stream',
});
const NO_GO2RTC_POLL = Object.freeze({reachable: false, streams: null, error: ''});
/** @type {Go2rtcStreamInfo} */
const NO_STREAM_INFO = Object.freeze({consumers: /** @type {readonly Go2rtcConsumer[]} */ (Object.freeze([]))});
const INVALID_GO2RTC_STREAM_TABLE = Object.freeze({ok: false, streams: null, error: 'unexpected response'});

let isPollingViewers = false;
const go2rtcHealth = new UpstreamHealthTracker({
  flagKey: 'go2rtcConnected',
  onFirstOutage: (/** @type {{ url: string, reasonSuffix: string }} */ {url, reasonSuffix}) =>
    log.warn('bridge', 'go2rtc API unreachable (' + url + reasonSuffix + '), keeping encoders running and retrying'),
  onRepeatOutage: (/** @type {{ url: string, reasonSuffix: string }} */ {url, reasonSuffix}) =>
    log.debug('bridge', 'go2rtc API still unreachable (' + url + reasonSuffix + ')'),
  onRecovered: (cams) => {
    log.info('bridge', 'go2rtc API recovered after restart/outage');
    seedOfflineCameraSnapshots(cams);
  },
});
const go2rtcReplyLogGate = new EpisodeLogGate();

const isGo2rtcConnected = () => go2rtcHealth.isConnected();

const VIEWER_ACTIVE_ACTIONS = Object.freeze({
  EXTEND: 'extending active live view',
  WAKE: 'waking the camera',
});
const DEFAULT_OFFLINE_FALLBACK = 'offline';

/**
 * Ordered blocker guards for non-direct go2rtc viewer connections. The first matching guard
 * deterministically produces `{asked: false, actionDesc}` so `asked` and `actionDesc` share one path.
 *
 * @type {ReadonlyArray<Readonly<{
 *   id: string,
 *   matches: (params: ViewerActionParams) => boolean,
 *   describe: (params: ViewerActionParams) => string
 * }>>}
 */
const VIEWER_BLOCKER_GUARDS = Object.freeze([
  Object.freeze({
    id: 'dashboard_grid',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.isDashboardGrid),
    describe: () => 'ignored, multi-camera dashboard grid view',
  }),
  Object.freeze({
    id: 'offline',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.blockedByOffline),
    describe: (/** @type {ViewerActionParams} */ params) =>
      'ignored, camera is offline (' + (params.offlineReason || DEFAULT_OFFLINE_FALLBACK) + ')',
  }),
  Object.freeze({
    id: 'joined_while_live',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.camActive && !params.alreadyViewing),
    describe: () => VIEWER_ACTION_JOINED_WHILE_LIVE,
  }),
  Object.freeze({
    id: 'pending_backfill',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.blockedByBackfill),
    describe: () => 'ignored, waiting for HomeBase clip backfill',
  }),
  Object.freeze({
    id: 'station_p2p_motion',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.blockedByP2pMotion),
    describe: (/** @type {ViewerActionParams} */ params) =>
      'ignored, ' + params.activeMotionCamName + ' is active with P2P motion/event',
  }),
  Object.freeze({
    id: 'low_battery_eco',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.blockedByEco),
    describe: (/** @type {ViewerActionParams} */ params) =>
      'ignored, camera is in low-battery economy mode (' + params.batteryPct + '%)',
  }),
  Object.freeze({
    id: 'viewer_cooldown',
    matches: (/** @type {ViewerActionParams} */ params) => Boolean(params.inCooldown && !params.alreadyViewing),
    describe: () => VIEWER_ACTION_IN_COOLDOWN,
  }),
]);

/**
 * Classifies how the bridge should handle a newly connected go2rtc viewer and returns
 * both the boolean wake decision ('asked') and human-readable log description ('actionDesc').
 *
 * @param {ViewerActionParams} params - Viewer connection context.
 * @returns {Readonly<{ asked: boolean, actionDesc: string }>}
 */
function classifyViewerAction(params) {
  if (params.rtspDirect) {
    return Object.freeze({
      asked: !params.camActive,
      actionDesc: params.camActive ? DIRECT_RTSP_VIEWER_ACTIONS.ACTIVE : DIRECT_RTSP_VIEWER_ACTIONS.IDLE,
    });
  }
  for (const guard of VIEWER_BLOCKER_GUARDS) {
    if (guard.matches(params)) {
      return Object.freeze({asked: false, actionDesc: guard.describe(params)});
    }
  }
  return Object.freeze({
    asked: true,
    actionDesc: params.camActive ? VIEWER_ACTIVE_ACTIONS.EXTEND : VIEWER_ACTIVE_ACTIONS.WAKE,
  });
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainStreamObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when a go2rtc consumer represents a human viewer rather than an internal recorder.
 *
 * @param {Go2rtcConsumer} consumer - Normalized go2rtc stream consumer.
 * @returns {boolean}
 */
function isHumanViewerConsumer(consumer) {
  return !INTERNAL_RECORDER_USER_AGENT_REGEX.test(consumer.user_agent);
}

/**
 * Parses and narrows a raw go2rtc `/api/streams` JSON payload into a frozen stream table mapping
 * stream names to normalized consumer lists, or returns `{ok: false, streams: null, error}`.
 *
 * @param {unknown} json - Parsed JSON body from `GET /api/streams`.
 * @returns {Readonly<{
 *   ok: false,
 *   streams: null,
 *   error: string,
 * }> | Readonly<{
 *   ok: true,
 *   streams: Readonly<Record<string, Go2rtcStreamInfo>>,
 *   error: '',
 * }>}
 */
function parseGo2rtcStreamTable(json) {
  if (!isPlainStreamObject(json)) {
    return INVALID_GO2RTC_STREAM_TABLE;
  }
  /** @type {Record<string, Go2rtcStreamInfo>} */
  const streams = {};
  for (const [streamName, rawInfo] of Object.entries(json)) {
    if (rawInfo === null || rawInfo === undefined) {
      streams[streamName] = NO_STREAM_INFO;
      continue;
    }
    if (!isPlainStreamObject(rawInfo)) {
      return Object.freeze({ok: false, streams: null, error: 'invalid stream entry for ' + streamName});
    }
    if (rawInfo.consumers !== undefined && rawInfo.consumers !== null && !Array.isArray(rawInfo.consumers)) {
      return Object.freeze({ok: false, streams: null, error: 'invalid consumers list for ' + streamName});
    }
    const rawConsumers = Array.isArray(rawInfo.consumers) ? rawInfo.consumers : [];
    const consumers = Object.freeze(
      rawConsumers.filter(isPlainStreamObject).map((c) =>
        Object.freeze({
          id: typeof c.id === 'string' || typeof c.id === 'number' ? c.id : '',
          user_agent: typeof c.user_agent === 'string' ? c.user_agent : '',
          format_name: typeof c.format_name === 'string' ? c.format_name : '',
          protocol: typeof c.protocol === 'string' ? c.protocol : '',
          remote_addr: typeof c.remote_addr === 'string' ? c.remote_addr : '',
        })
      )
    );
    streams[streamName] = consumers.length > 0 ? Object.freeze({consumers}) : NO_STREAM_INFO;
  }
  return Object.freeze({ok: true, streams: Object.freeze(streams), error: ''});
}

/**
 * Fetches the go2rtc stream table (stream name -> info with `consumers`) for all streams in one request. Never
 * throws: HTTP failures and network errors are reported through `error` with `reachable: false`, and an unreadable
 * body through `error` with `reachable: true`.
 *
 * @returns {Promise<{ reachable: boolean, streams: Readonly<Record<string, Go2rtcStreamInfo>>|null, error: string }>}
 */
async function fetchGo2rtcStreams() {
  let response;
  try {
    response = await fetch(cfg.go2rtc_url + '/api/streams', {
      signal: AbortSignal.timeout(FRIGATE_FAST_QUERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      const snippet = await readHttpErrorSnippet(response);
      return {reachable: false, streams: null, error: 'HTTP ' + response.status + (snippet ? ': ' + snippet : '')};
    }
  } catch (err) {
    return {reachable: false, streams: null, error: formatErrorMessage(err)};
  }
  try {
    const parsed = parseGo2rtcStreamTable(await response.json());
    return {
      reachable: true,
      streams: parsed.ok ? parsed.streams : null,
      error: parsed.ok ? '' : parsed.error,
    };
  } catch (err) {
    return {reachable: true, streams: null, error: formatErrorMessage(err)};
  }
}

/**
 * Applies one camera's go2rtc consumers: refreshes encoder consumer observation, registers new viewers (appending
 * them to `newConnections`), and prunes viewers that disconnected.
 *
 * @param {Camera} cam - Camera whose stream was polled.
 * @param {Go2rtcStreamInfo} streamInfo - go2rtc stream info containing `consumers`.
 * @param {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} newConnections - New viewer sink.
 */
function applyStreamConsumers(cam, streamInfo, newConnections) {
  const consumers = streamInfo.consumers;
  const pollTimestamp = Date.now();
  if (cam.notifyEncoderConsumersObserved(consumers.length, OFFLINE_SNAPSHOT_SEED_MS, pollTimestamp)) {
    pushFrameToEncoder(cam, pollTimestamp);
  }
  const activeViewers = consumers.filter(isHumanViewerConsumer);
  /** @type {Set<string|number>} */
  const activeConsumerIds = new Set();

  for (let i = 0; i < activeViewers.length; i++) {
    const consumer = activeViewers[i];
    activeConsumerIds.add(consumer.id);
    if (cam.hasRegisteredViewer(consumer.id)) {
      continue;
    }

    const clientInfo = (consumer.format_name || consumer.protocol || '') + ' ' + (consumer.remote_addr || '');
    cam.registerNewViewer(consumer.id, pollTimestamp);
    newConnections.push({cam, id: consumer.id, clientInfo: clientInfo.trim(), now: pollTimestamp});
  }

  for (const {id, wasActiveViewer} of cam.pruneDisconnectedViewers(activeConsumerIds, activeViewers.length)) {
    log.debug(
      cam,
      'viewer disconnected (id=' +
        id +
        ', wasWakingViewer=' +
        wasActiveViewer +
        ', remainingViewers=' +
        activeViewers.length +
        ')'
    );
  }
}

/**
 * Updates go2rtc service health flags and edge-triggered outage/recovery logs after one bulk stream poll.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {{
 *   reachable: boolean,
 *   streams: Readonly<Record<string, Go2rtcStreamInfo>>|null,
 *   error: string
 * }} poll - Poll result.
 * @param {string} lastPollError - Latest HTTP or stream-processing error string.
 */
function updateGo2rtcHealthFromPoll(cams, poll, lastPollError) {
  // A reachable go2rtc with an unusable reply must not look like "nobody is watching": warn once per episode.
  const unusableReply = poll.reachable ? lastPollError : '';
  if (unusableReply) {
    if (go2rtcReplyLogGate.acquire('unusable_streams')) {
      log.warn('bridge', 'go2rtc API returned an unusable stream list (' + cfg.go2rtc_url + ', ' + unusableReply + ')');
    }
  } else {
    go2rtcReplyLogGate.clearKey('unusable_streams');
  }

  if (cams.length > 0 && !poll.reachable) {
    go2rtcHealth.markDown(cams, {
      url: cfg.go2rtc_url,
      reasonSuffix: lastPollError ? ', ' + lastPollError : '',
    });
    return;
  }

  if (poll.reachable) {
    go2rtcHealth.markHealthy(cams);
  }
}

/**
 * Classifies newly observed go2rtc viewer connections, sets their waking status, logs the decision,
 * and returns the newest waking P2P camera (if any) for same-station viewer switching.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} newConnections - New viewers.
 * @param {boolean} isDashboardGrid - True when viewers opened across multiple cameras simultaneously.
 * @returns {Camera|null}
 */
function evaluateNewViewerConnections(cams, newConnections, isDashboardGrid) {
  const findStationMotionCam = (/** @type {Camera} */ cam) =>
    cams.find((c) => c.isHoldingStationP2pForMotion(cam.getStationKey()));
  /** @type {Camera|null} */
  let newestViewerCam = null;

  for (const conn of newConnections) {
    const {cam, id, clientInfo, now} = conn;
    const blockedByOffline = cam.isDeviceOffline();
    const blockedByBackfill = cam.isViewerBlockedByBackfill();
    const blockedByEco = !cam.canWakeOnViewerInLowBattery();
    const activeP2pMotionCam = findStationMotionCam(cam);
    const blockedByP2pMotion = !cam.isRtspCapable() && Boolean(activeP2pMotionCam);
    const alreadyViewing = cam.isActivelyViewing(now);
    const inCooldown = cam.isInViewerCooldown(now);

    const {asked, actionDesc} = classifyViewerAction({
      rtspDirect: cam.isRtspDirect(),
      camActive: cam.isActivelyStreamingForViewer(),
      alreadyViewing,
      isDashboardGrid,
      blockedByOffline,
      offlineReason: cam.getOfflineReason(),
      blockedByBackfill,
      blockedByP2pMotion,
      activeMotionCamName: activeP2pMotionCam ? activeP2pMotionCam.getName() : '',
      blockedByEco,
      batteryPct: cam.getBatteryPct(),
      inCooldown,
    });

    cam.setViewerWakingStatus(id, asked);
    if (asked) {
      cam.cancelStartupProbe();
      if (!cam.isRtspCapable()) {
        newestViewerCam = cam;
      }
    }

    const isMinorViewerNotice =
      !asked && (actionDesc === VIEWER_ACTION_JOINED_WHILE_LIVE || actionDesc === VIEWER_ACTION_IN_COOLDOWN);
    (isMinorViewerNotice ? log.debug : log.info)(cam, 'viewer connected (' + clientInfo + ') - ' + actionDesc);
  }

  return newestViewerCam;
}

/**
 * Pushes one immediate frame for single-camera viewer attaches while letting multi-camera
 * dashboard grid attaches drain smoothly via the paced media ticker.
 *
 * @param {Set<Camera>} distinctNewCams - Cameras that gained new viewer consumers on this poll.
 * @param {boolean} isDashboardGrid - True when viewers opened across multiple cameras simultaneously.
 */
function flushNewViewerKeyframes(distinctNewCams, isDashboardGrid) {
  if (distinctNewCams.size === 0 || isDashboardGrid) {
    return;
  }
  const now = Date.now();
  for (const cam of distinctNewCams) {
    pushFrameToEncoder(cam, now);
  }
}

/**
 * Polls go2rtc once every 750ms (bulk `/api/streams`) for the active stream consumers of every camera.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {PollViewersHooks} hooks - Orchestrator/telemetry callbacks.
 */
async function pollViewers(cams, hooks) {
  const {isShuttingDown, fetchAllCameraTelemetry, stopCam, triggerCam} = hooks;
  if (isPollingViewers || isShuttingDown()) {
    return;
  }
  isPollingViewers = true;
  try {
    /** @type {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} */
    const newConnections = [];

    // One bulk request per tick; a stream go2rtc does not list yet simply has no consumers.
    const poll = cams.length > 0 ? await fetchGo2rtcStreams() : NO_GO2RTC_POLL;
    let lastPollError = poll.error;
    if (poll.streams) {
      for (const cam of cams) {
        try {
          const hasStream = Object.hasOwn(poll.streams, cam.getName());
          applyStreamConsumers(cam, hasStream ? poll.streams[cam.getName()] : NO_STREAM_INFO, newConnections);
        } catch (err) {
          lastPollError = formatErrorMessage(err);
        }
      }
    }
    updateGo2rtcHealthFromPoll(cams, poll, lastPollError);

    const activeViewerCams = cams.filter((c) => c.hasConnectedViewers());
    const distinctNewCams = new Set(newConnections.map((x) => x.cam));
    const isDashboardGrid = distinctNewCams.size > 1 && activeViewerCams.length > 1;
    flushNewViewerKeyframes(distinctNewCams, isDashboardGrid);

    if (newConnections.length > 0 && !isDashboardGrid) {
      const pollNow = Date.now();
      const shouldRefreshOfflineViewer = (/** @type {Camera} */ cam) =>
        cam.usesEufyWs() ? cam.shouldRefreshOfflineOnView(pollNow) : false;
      const offlineRefreshCams = [...distinctNewCams].filter(shouldRefreshOfflineViewer);
      if (offlineRefreshCams.length > 0) {
        for (const offlineCam of offlineRefreshCams) {
          offlineCam.markOfflineRefreshedOnView(pollNow);
          log.info(
            offlineCam,
            'viewer activity detected while camera is offline (' +
              (offlineCam.getOfflineReason() || 'offline') +
              '), polling HomeBase for battery swap/recovery'
          );
        }
        void fetchAllCameraTelemetry(true);
      }
    }

    const newestViewerCam = evaluateNewViewerConnections(cams, newConnections, isDashboardGrid);
    if (newestViewerCam) {
      const switchNow = Date.now();
      const targetCamName = newestViewerCam.getName();
      for (const other of cams) {
        if (other.shouldYieldToNewStationViewer(newestViewerCam, switchNow)) {
          other.clearViewerQueue('viewer switched to ' + targetCamName);
          if (other.isSessionActive()) {
            stopCam(other, 'preempted by live view opened on ' + targetCamName, {
              preemptedByViewer: true,
              initiator: 'viewer-preempt',
            });
          }
        }
      }
    }
    for (const cam of cams) {
      if (!cam.promoteStartupProbeToViewerWake()) {
        continue;
      }
      if (cam.promotePassiveRtspDirectProbeToViewer(Date.now())) {
        continue;
      }
      if (!cam.isRtspDirect() || !cam.isSessionActive()) {
        triggerCam(cam, {
          reason: 'live view opened',
          ms: cam.getViewLingerMs(),
          kind: WAKE_KINDS.VIEW,
          initiator: 'viewer',
        });
      }
    }
  } finally {
    isPollingViewers = false;
  }
}

module.exports = {
  isGo2rtcConnected,
  VIEWER_BLOCKER_GUARDS,
  classifyViewerAction,
  parseGo2rtcStreamTable,
  pollViewers,
};
