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

const {cfg} = require('../../infra/config');
const {log, formatErrorMessage} = require('../../infra/logger');
const {WAKE_KINDS} = require('../../domain/camera');
const {TRACE_ENABLED} = require('../../infra/trace');
const {
  INTERNAL_RECORDER_USER_AGENT_REGEX,
  unpackGo2rtcStreamObsRecord,
  emitGo2rtcStreamObsTrace,
} = require('../../infra/trace/codecs');
const {
  readHttpErrorSnippet,
  FRIGATE_FAST_QUERY_TIMEOUT_MS,
  UpstreamHealthTracker,
  EpisodeLogGate,
} = require('../../infra/upstream-health');

/** @typedef {import("../../domain/camera").Camera} Camera */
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
 *   totalConsumers: number,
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
 *   onPushFrame?: (cam: Camera, now?: number) => void,
 *   onSeedOfflineSnapshots?: (cams: Camera[]) => void,
 *   offlineSnapshotSeedMs?: number,
 * }} Go2rtcViewerHooks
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
 *   onPushFrame?: (cam: Camera, now?: number) => void,
 *   onSeedOfflineSnapshots?: (cams: Camera[]) => void,
 *   offlineSnapshotSeedMs?: number,
 * }} PollViewersHooks
 */

const DEFAULT_OFFLINE_SNAPSHOT_SEED_MS = 6000;
const VIEWER_ACTION_JOINED_WHILE_LIVE = 'joined while live, does not extend it';
const VIEWER_ACTION_IN_COOLDOWN = 'ignored, camera just went to sleep (cooldown)';
const DIRECT_RTSP_VIEWER_ACTIONS = Object.freeze({
  ACTIVE: 'streaming direct RTSP',
  IDLE: 'connecting direct RTSP stream',
});
const SINGLE_RECORDER_COUNT = 1;
const MAX_RECORDER_ONLY_SENTINEL_COUNT = 4;
const NO_GO2RTC_POLL = Object.freeze({reachable: false, streams: null, rawStreams: null, error: ''});
/** @type {readonly Go2rtcConsumer[]} */
const EMPTY_CONSUMERS = Object.freeze([]);
/** @type {ReadonlyArray<Go2rtcStreamInfo>} */
const RECORDER_ONLY_STREAM_INFOS = Object.freeze(
  Array.from({length: MAX_RECORDER_ONLY_SENTINEL_COUNT + 1}, (_, totalConsumers) =>
    Object.freeze({consumers: EMPTY_CONSUMERS, totalConsumers})
  )
);
/** @type {Go2rtcStreamInfo} */
const NO_STREAM_INFO = RECORDER_ONLY_STREAM_INFOS[0];
const INVALID_GO2RTC_STREAM_TABLE = Object.freeze({ok: false, streams: null, error: 'unexpected response'});
/** @type {Set<string|number>} */
const EMPTY_CONSUMER_ID_SET = new Set();
/** @type {WeakMap<Camera[], Readonly<{ cams: readonly Camera[], names: ReadonlySet<string> }>>} */
const streamNamesByCamList = new WeakMap();

let isPollingViewers = false;
/** @type {PollViewersHooks|null} */
let activePollHooks = null;
let offlineSnapshotSeedMs = DEFAULT_OFFLINE_SNAPSHOT_SEED_MS;
/** @type {((cam: Camera, now?: number) => void)|null} */
let onPushFrameHook = null;
/** @type {((cams: Camera[]) => void)|null} */
let onSeedOfflineSnapshotsHook = null;

/**
 * Returns the wired go2rtc viewer hook or throws loudly naming the missing hook.
 *
 * @template {Function} T
 * @param {T|null|undefined} hook - Currently wired hook reference.
 * @param {string} hookName - Missing hook property name reported in the error message.
 * @returns {T}
 */
function requireGo2rtcViewerHook(hook, hookName) {
  if (typeof hook !== 'function') {
    throw new Error('go2rtc viewer hook "' + hookName + '" is not configured (call configureGo2rtcViewerHooks)');
  }
  return hook;
}

const go2rtcHealth = new UpstreamHealthTracker({
  flagKey: 'go2rtcConnected',
  onFirstOutage: (/** @type {{ url: string, reasonSuffix: string }} */ {url, reasonSuffix}) =>
    log.warn('bridge', 'go2rtc API unreachable (' + url + reasonSuffix + '), keeping encoders running and retrying'),
  onRepeatOutage: (/** @type {{ url: string, reasonSuffix: string }} */ {url, reasonSuffix}) =>
    log.debug('bridge', 'go2rtc API still unreachable (' + url + reasonSuffix + ')'),
  onRecovered: () => {
    log.info('bridge', 'go2rtc API recovered after restart/outage');
  },
});

/**
 * Configures runtime media/recovery hooks for go2rtc viewer polling (wired from `src/app/wiring.js`).
 *
 * @param {Go2rtcViewerHooks} [hooks={}] - Frame-push, snapshot-seeding, and seed-window hooks.
 */
function configureGo2rtcViewerHooks(hooks = {}) {
  if (typeof hooks.onPushFrame === 'function') {
    onPushFrameHook = hooks.onPushFrame;
  }
  if (typeof hooks.onSeedOfflineSnapshots === 'function') {
    onSeedOfflineSnapshotsHook = hooks.onSeedOfflineSnapshots;
  }
  if (
    typeof hooks.offlineSnapshotSeedMs === 'number' &&
    Number.isFinite(hooks.offlineSnapshotSeedMs) &&
    hooks.offlineSnapshotSeedMs > 0
  ) {
    offlineSnapshotSeedMs = Math.floor(hooks.offlineSnapshotSeedMs);
  }
}

/**
 * Resets configured go2rtc viewer hooks back to unwired defaults and the default seed window so
 * unconfigured calls fail loudly.
 */
function resetGo2rtcViewerHooks() {
  offlineSnapshotSeedMs = DEFAULT_OFFLINE_SNAPSHOT_SEED_MS;
  onPushFrameHook = null;
  onSeedOfflineSnapshotsHook = null;
}
const go2rtcReplyLogGate = new EpisodeLogGate();
const go2rtcProducerLogGate = new EpisodeLogGate();
/** @type {WeakSet<Camera>} */
const stalledGo2rtcCams = new WeakSet();
const producerSummaryScratch = {producerCount: 0, totalRecvBytes: 0};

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
 * Returns true when a raw go2rtc consumer object represents a human viewer rather than an internal recorder.
 *
 * @param {Record<string, unknown>} rawConsumer - Plain consumer object from go2rtc `/api/streams`.
 * @returns {boolean}
 */
function isHumanViewerConsumer(rawConsumer) {
  const userAgent = typeof rawConsumer.user_agent === 'string' ? rawConsumer.user_agent : '';
  return !INTERNAL_RECORDER_USER_AGENT_REGEX.test(userAgent);
}

/**
 * Validates and normalizes one stream entry from go2rtc `/api/streams`, filtering internal recorders
 * before allocating `Go2rtcConsumer` objects and returning an error string if malformed.
 *
 * @param {string} streamName - Stream name in go2rtc.
 * @param {unknown} rawInfo - Raw stream entry value.
 * @returns {Go2rtcStreamInfo|string}
 */
function parseSingleStreamEntry(streamName, rawInfo) {
  if (rawInfo === null || rawInfo === undefined) {
    return NO_STREAM_INFO;
  }
  if (!isPlainStreamObject(rawInfo)) {
    return 'invalid stream entry for ' + streamName;
  }
  if (rawInfo.consumers !== undefined && rawInfo.consumers !== null && !Array.isArray(rawInfo.consumers)) {
    return 'invalid consumers list for ' + streamName;
  }
  const rawConsumers = Array.isArray(rawInfo.consumers) ? rawInfo.consumers : null;
  if (!rawConsumers || rawConsumers.length === 0) {
    return NO_STREAM_INFO;
  }
  /** @type {Go2rtcConsumer[]|null} */
  let humanConsumers = null;
  let totalConsumers = 0;
  for (let i = 0; i < rawConsumers.length; i++) {
    const c = rawConsumers[i];
    if (!isPlainStreamObject(c)) {
      continue;
    }
    totalConsumers += 1;
    if (!isHumanViewerConsumer(c)) {
      continue;
    }
    if (!humanConsumers) {
      humanConsumers = [];
    }
    humanConsumers.push(
      Object.freeze({
        id: typeof c.id === 'string' || typeof c.id === 'number' ? c.id : '',
        user_agent: typeof c.user_agent === 'string' ? c.user_agent : '',
        format_name: typeof c.format_name === 'string' ? c.format_name : '',
        protocol: typeof c.protocol === 'string' ? c.protocol : '',
        remote_addr: typeof c.remote_addr === 'string' ? c.remote_addr : '',
      })
    );
  }
  if (!humanConsumers) {
    return totalConsumers <= MAX_RECORDER_ONLY_SENTINEL_COUNT
      ? RECORDER_ONLY_STREAM_INFOS[totalConsumers]
      : Object.freeze({consumers: EMPTY_CONSUMERS, totalConsumers});
  }
  return Object.freeze({consumers: Object.freeze(humanConsumers), totalConsumers});
}

/**
 * Parses and narrows a raw go2rtc `/api/streams` JSON payload into a frozen stream table mapping
 * stream names to normalized human consumer lists, or returns `{ok: false, streams: null, error}`.
 *
 * @param {unknown} json - Parsed JSON body from `GET /api/streams`.
 * @param {ReadonlySet<string>} [allowedStreamNames] - Optional set of managed camera stream names to retain.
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
function parseGo2rtcStreamTable(json, allowedStreamNames = undefined) {
  if (!isPlainStreamObject(json)) {
    return INVALID_GO2RTC_STREAM_TABLE;
  }
  /** @type {Record<string, Go2rtcStreamInfo>} */
  const streams = {};
  if (allowedStreamNames) {
    for (const streamName of allowedStreamNames) {
      if (!Object.hasOwn(json, streamName)) {
        continue;
      }
      const entry = parseSingleStreamEntry(streamName, json[streamName]);
      if (typeof entry === 'string') {
        return Object.freeze({ok: false, streams: null, error: entry});
      }
      streams[streamName] = entry;
    }
    return Object.freeze({ok: true, streams: Object.freeze(streams), error: ''});
  }
  for (const streamName in json) {
    if (!Object.hasOwn(json, streamName)) {
      continue;
    }
    const entry = parseSingleStreamEntry(streamName, json[streamName]);
    if (typeof entry === 'string') {
      return Object.freeze({ok: false, streams: null, error: entry});
    }
    streams[streamName] = entry;
  }
  return Object.freeze({ok: true, streams: Object.freeze(streams), error: ''});
}

/**
 * Returns true when `cams` still holds the exact same Camera instances as `snapshot`.
 *
 * @param {Camera[]} cams - Current Camera array passed to `pollViewers`.
 * @param {readonly Camera[]} snapshot - Previously cached Camera array snapshot.
 * @returns {boolean}
 */
function matchesCachedCameraList(cams, snapshot) {
  if (snapshot.length !== cams.length) {
    return false;
  }
  for (let i = 0; i < cams.length; i++) {
    if (snapshot[i] !== cams[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves (and caches per camera list instance) the set of managed camera stream names.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @returns {ReadonlySet<string>}
 */
function resolveAllowedStreamNames(cams) {
  const cached = streamNamesByCamList.get(cams);
  if (cached && matchesCachedCameraList(cams, cached.cams)) {
    return cached.names;
  }
  /** @type {Set<string>} */
  const names = new Set();
  for (let i = 0; i < cams.length; i++) {
    names.add(cams[i].getName());
  }
  streamNamesByCamList.set(cams, Object.freeze({cams: Object.freeze([...cams]), names}));
  return names;
}

/**
 * Accumulates producer count and received byte totals from a raw go2rtc `producers` array, writing into `out`
 * when provided to avoid per-poll allocations.
 *
 * @param {unknown} rawProducers - Candidate `producers` array from go2rtc `/api/streams`.
 * @param {{ producerCount: number, totalRecvBytes: number }} [out] - Optional reusable summary object.
 * @returns {{ producerCount: number, totalRecvBytes: number }}
 */
function summarizeGo2rtcProducers(rawProducers, out = undefined) {
  const target = out || {producerCount: 0, totalRecvBytes: 0};
  let producerCount = 0;
  let totalRecvBytes = 0;
  if (Array.isArray(rawProducers)) {
    for (let i = 0; i < rawProducers.length; i++) {
      const prod = rawProducers[i];
      if (!isPlainStreamObject(prod)) {
        continue;
      }
      producerCount += 1;
      const recvVal =
        typeof prod.bytes_recv === 'number' ? prod.bytes_recv : typeof prod.recv === 'number' ? prod.recv : 0;
      if (Number.isFinite(recvVal) && recvVal > 0) {
        totalRecvBytes += recvVal;
      }
    }
  }
  target.producerCount = producerCount;
  target.totalRecvBytes = totalRecvBytes;
  return target;
}

/**
 * Updates observe-only go2rtc producer stall state on one camera and logs deduplicated WARN/INFO transitions
 * without stopping or restarting the encoder.
 *
 * @param {Camera} cam - Camera whose go2rtc stream was polled.
 * @param {{ producerCount: number, totalRecvBytes: number }} producerSummary - Reused producer summary.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function observeGo2rtcProducerHealth(cam, producerSummary, now) {
  const frames = cam.getFrames();
  const isOffline = cam.getTelemetry().isDeviceOffline();
  if (!frames.hasEncoderProcess() || isOffline) {
    frames.resetGo2rtcProducerState();
    if (stalledGo2rtcCams.has(cam)) {
      stalledGo2rtcCams.delete(cam);
      go2rtcProducerLogGate.clearKey(cam.getName());
    }
    return;
  }
  frames.recordGo2rtcProducerSample(producerSummary, now);
  const stalledSecs = frames.getGo2rtcStalledSecs(now, isOffline);
  if (stalledSecs > 0) {
    const camName = cam.getName();
    if (go2rtcProducerLogGate.acquire(camName)) {
      stalledGo2rtcCams.add(cam);
      const msg = frames.isGo2rtcProducerActive()
        ? 'go2rtc producer bytes_recv stalled at ' +
          frames.go2rtcLastRecvBytes +
          ' for ' +
          stalledSecs +
          's (observe-only, keeping encoder running)'
        : 'go2rtc producer missing for ' + stalledSecs + 's (observe-only, keeping encoder running)';
      log.warn(cam, msg);
    }
    return;
  }
  if (frames.isGo2rtcProducerActive() && stalledGo2rtcCams.has(cam)) {
    stalledGo2rtcCams.delete(cam);
    go2rtcProducerLogGate.clearKey(cam.getName());
    log.info(cam, 'go2rtc producer recovered (bytes_recv=' + frames.go2rtcLastRecvBytes + ')');
  }
}

/**
 * Fetches the go2rtc stream table (stream name -> info with `consumers`) for managed streams in one request. Never
 * throws: HTTP failures and network errors are reported through `error` with `reachable: false`, and an unreadable
 * body through `error` with `reachable: true`.
 *
 * @param {ReadonlySet<string>} allowedStreamNames - Managed camera stream names.
 * @returns {Promise<{
 *   reachable: boolean,
 *   streams: Readonly<Record<string, Go2rtcStreamInfo>>|null,
 *   rawStreams: Record<string, unknown>|null,
 *   error: string,
 * }>}
 */
async function fetchGo2rtcStreams(allowedStreamNames) {
  let response;
  try {
    response = await fetch(cfg.go2rtc_url + '/api/streams', {
      signal: AbortSignal.timeout(FRIGATE_FAST_QUERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      const snippet = await readHttpErrorSnippet(response);
      return {
        reachable: false,
        streams: null,
        rawStreams: null,
        error: 'HTTP ' + response.status + (snippet ? ': ' + snippet : ''),
      };
    }
  } catch (err) {
    return {reachable: false, streams: null, rawStreams: null, error: formatErrorMessage(err)};
  }
  try {
    const rawJson = await response.json();
    const parsed = parseGo2rtcStreamTable(rawJson, allowedStreamNames);
    return {
      reachable: true,
      streams: parsed.ok ? parsed.streams : null,
      rawStreams: parsed.ok && isPlainStreamObject(rawJson) ? rawJson : null,
      error: parsed.ok ? '' : parsed.error,
    };
  } catch (err) {
    return {reachable: true, streams: null, rawStreams: null, error: formatErrorMessage(err)};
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
  const activeViewers = streamInfo.consumers;
  const pollTimestamp = Date.now();
  const seedMs =
    activePollHooks &&
    typeof activePollHooks.offlineSnapshotSeedMs === 'number' &&
    Number.isFinite(activePollHooks.offlineSnapshotSeedMs) &&
    activePollHooks.offlineSnapshotSeedMs > 0
      ? Math.floor(activePollHooks.offlineSnapshotSeedMs)
      : offlineSnapshotSeedMs;
  const pushFrame = requireGo2rtcViewerHook(
    activePollHooks && typeof activePollHooks.onPushFrame === 'function'
      ? activePollHooks.onPushFrame
      : onPushFrameHook,
    'onPushFrame'
  );
  if (cam.notifyEncoderConsumersObserved(streamInfo.totalConsumers, seedMs, pollTimestamp)) {
    pushFrame(cam, pollTimestamp);
  }
  if (activeViewers.length === 0 && !cam.hasConnectedViewers()) {
    return;
  }
  const activeConsumerIds = activeViewers.length > 0 ? new Set() : EMPTY_CONSUMER_ID_SET;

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

  if (poll.reachable && go2rtcHealth.markHealthy(cams)) {
    const seedOfflineSnapshots = requireGo2rtcViewerHook(
      activePollHooks && typeof activePollHooks.onSeedOfflineSnapshots === 'function'
        ? activePollHooks.onSeedOfflineSnapshots
        : onSeedOfflineSnapshotsHook,
      'onSeedOfflineSnapshots'
    );
    seedOfflineSnapshots(cams);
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
    const telemetry = cam.getTelemetry();
    const blockedByOffline = telemetry.isDeviceOffline();
    const blockedByBackfill = cam.isViewerBlockedByBackfill();
    const blockedByEco = !telemetry.canWakeOnViewerInLowBattery();
    const activeP2pMotionCam = findStationMotionCam(cam);
    const blockedByP2pMotion = !cam.isRtspCapable() && Boolean(activeP2pMotionCam);
    const session = cam.getSession();
    const alreadyViewing = session.isActivelyViewing(now);
    const inCooldown = cam.isInViewerCooldown(now);

    const {asked, actionDesc} = classifyViewerAction({
      rtspDirect: cam.isRtspDirect(),
      camActive: cam.isActivelyStreamingForViewer(),
      alreadyViewing,
      isDashboardGrid,
      blockedByOffline,
      offlineReason: telemetry.getOfflineReason(),
      blockedByBackfill,
      blockedByP2pMotion,
      activeMotionCamName: activeP2pMotionCam ? activeP2pMotionCam.getName() : '',
      blockedByEco,
      batteryPct: telemetry.getBatteryPct(),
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
 * @param {(cam: Camera, now?: number) => void} pushFrame - Configured frame-push hook.
 */
function flushNewViewerKeyframes(distinctNewCams, isDashboardGrid, pushFrame) {
  if (distinctNewCams.size === 0 || isDashboardGrid) {
    return;
  }
  const now = Date.now();
  for (const cam of distinctNewCams) {
    pushFrame(cam, now);
  }
}

/**
 * Processes newly connected viewers observed on a poll tick: dashboard-grid detection, keyframe
 * bursts, offline battery-swap recovery refreshes, and same-station P2P viewer preemption.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} newConnections - New viewers.
 * @param {PollViewersHooks} hooks - Orchestrator/telemetry callbacks.
 */
function handleNewViewerConnections(cams, newConnections, hooks) {
  let activeViewerCamCount = 0;
  for (let i = 0; i < cams.length; i++) {
    if (cams[i].hasConnectedViewers()) {
      activeViewerCamCount += 1;
    }
  }
  /** @type {Set<Camera>} */
  const distinctNewCams = new Set();
  for (let i = 0; i < newConnections.length; i++) {
    distinctNewCams.add(newConnections[i].cam);
  }
  const isDashboardGrid = distinctNewCams.size > SINGLE_RECORDER_COUNT && activeViewerCamCount > SINGLE_RECORDER_COUNT;
  const pushFrame = requireGo2rtcViewerHook(
    typeof hooks.onPushFrame === 'function' ? hooks.onPushFrame : onPushFrameHook,
    'onPushFrame'
  );
  flushNewViewerKeyframes(distinctNewCams, isDashboardGrid, pushFrame);

  if (!isDashboardGrid) {
    const pollNow = Date.now();
    let refreshedAnyOffline = false;
    for (const candidateCam of distinctNewCams) {
      const telemetry = candidateCam.getTelemetry();
      if (candidateCam.usesEufyWs() && candidateCam.shouldRefreshOfflineOnView(pollNow)) {
        telemetry.markLowBatteryRefreshedOnView(pollNow);
        refreshedAnyOffline = true;
        log.info(
          candidateCam,
          'viewer activity detected while camera is offline (' +
            (telemetry.getOfflineReason() || 'offline') +
            '), polling HomeBase for battery swap/recovery'
        );
      }
    }
    if (refreshedAnyOffline) {
      void hooks.fetchAllCameraTelemetry(true);
    }
  }

  const newestViewerCam = evaluateNewViewerConnections(cams, newConnections, isDashboardGrid);
  if (newestViewerCam) {
    const switchNow = Date.now();
    const targetCamName = newestViewerCam.getName();
    for (const other of cams) {
      const session = other.getSession();
      if (other.shouldYieldToNewStationViewer(newestViewerCam, switchNow)) {
        other.clearViewerQueue('viewer switched to ' + targetCamName);
        if (session.isActive()) {
          hooks.stopCam(other, 'preempted by live view opened on ' + targetCamName, {
            preemptedByViewer: true,
            initiator: 'viewer-preempt',
          });
        }
      }
    }
  }
}

/**
 * Polls go2rtc once every 750ms (bulk `/api/streams`) for the active stream consumers of every camera.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {PollViewersHooks} hooks - Orchestrator/telemetry callbacks.
 */
async function pollViewers(cams, hooks) {
  const {isShuttingDown, triggerCam} = hooks;
  if (isPollingViewers || isShuttingDown()) {
    return;
  }
  const onPushFrame = requireGo2rtcViewerHook(
    typeof hooks.onPushFrame === 'function' ? hooks.onPushFrame : onPushFrameHook,
    'onPushFrame'
  );
  const onSeedOfflineSnapshots = requireGo2rtcViewerHook(
    typeof hooks.onSeedOfflineSnapshots === 'function' ? hooks.onSeedOfflineSnapshots : onSeedOfflineSnapshotsHook,
    'onSeedOfflineSnapshots'
  );
  isPollingViewers = true;
  activePollHooks = {...hooks, onPushFrame, onSeedOfflineSnapshots};
  try {
    /** @type {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} */
    const newConnections = [];

    // One bulk request per tick; a stream go2rtc does not list yet simply has no consumers.
    const poll = cams.length > 0 ? await fetchGo2rtcStreams(resolveAllowedStreamNames(cams)) : NO_GO2RTC_POLL;
    let lastPollError = poll.error;
    if (poll.streams && poll.rawStreams) {
      const pollNow = Date.now();
      for (let i = 0; i < cams.length; i++) {
        const cam = cams[i];
        try {
          const camName = cam.getName();
          const hasStream = Object.hasOwn(poll.streams, camName);
          const rawEntry = Object.hasOwn(poll.rawStreams, camName) ? poll.rawStreams[camName] : undefined;
          const entryObj = isPlainStreamObject(rawEntry) ? rawEntry : null;
          const producerSummary = summarizeGo2rtcProducers(
            entryObj ? entryObj.producers : null,
            producerSummaryScratch
          );
          if (TRACE_ENABLED) {
            emitGo2rtcStreamObsTrace(cam, rawEntry, producerSummary);
          }
          observeGo2rtcProducerHealth(cam, producerSummary, pollNow);
          applyStreamConsumers(cam, hasStream ? poll.streams[camName] : NO_STREAM_INFO, newConnections);
        } catch (err) {
          lastPollError = formatErrorMessage(err);
        }
      }
    } else {
      for (let i = 0; i < cams.length; i++) {
        cams[i].getFrames().resetGo2rtcProducerState();
      }
    }
    updateGo2rtcHealthFromPoll(cams, poll, lastPollError);

    if (newConnections.length > 0) {
      handleNewViewerConnections(cams, newConnections, hooks);
    }
    for (let i = 0; i < cams.length; i++) {
      const cam = cams[i];
      if (!cam.promoteStartupProbeToViewerWake()) {
        continue;
      }
      if (cam.promotePassiveRtspDirectProbeToViewer(Date.now())) {
        continue;
      }
      const session = cam.getSession();
      if (!cam.isRtspDirect() || !session.isActive()) {
        triggerCam(cam, {
          reason: 'live view opened',
          ms: cam.getViewLingerMs(),
          kind: WAKE_KINDS.VIEW,
          initiator: 'viewer',
        });
      }
    }
  } finally {
    activePollHooks = null;
    isPollingViewers = false;
  }
}

module.exports = {
  configureGo2rtcViewerHooks,
  resetGo2rtcViewerHooks,
  isGo2rtcConnected,
  VIEWER_BLOCKER_GUARDS,
  classifyViewerAction,
  parseGo2rtcStreamTable,
  unpackGo2rtcStreamObsRecord,
  pollViewers,
};
