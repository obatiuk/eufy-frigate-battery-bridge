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
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
} = require('../trace');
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
const FRIGATE_RECORDER_USER_AGENT_REGEX = /FFmpeg Frigate/i;
const IPV4_LITERAL_REGEX = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const BRACKET_IPV6_REGEX = /\[[0-9a-f:]+\](?::\d+)?/gi;
const TRACE_EMIT_VEC_LEN = 7;
const BYTES_PER_KB = 1024;
const UINT16_MASK = 0xffff;
const WORD_SHIFT_16 = 16;
const FNV1A_32_OFFSET_BASIS = -2128831035;
const FNV1A_32_PRIME = 16777619;
const VIEWER_ACTION_JOINED_WHILE_LIVE = 'joined while live, does not extend it';
const VIEWER_ACTION_IN_COOLDOWN = 'ignored, camera just went to sleep (cooldown)';
const DIRECT_RTSP_VIEWER_ACTIONS = Object.freeze({
  ACTIVE: 'streaming direct RTSP',
  IDLE: 'connecting direct RTSP stream',
});
const SINGLE_RECORDER_COUNT = 1;
const MAX_RECORDER_ONLY_SENTINEL_COUNT = 4;
const NO_GO2RTC_POLL = Object.freeze({reachable: false, streams: null, rawStreams: null, error: ''});
const go2rtcTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;
/** @type {WeakMap<Camera, { frigateHash: number, humanCount: number }>|null} */
const go2rtcObsStateByCam = TRACE_ENABLED ? new WeakMap() : null;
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
 * Hashes a string deterministically via 32-bit FNV-1a onto `seedHash`.
 *
 * @param {string} text - Input identifier string.
 * @param {number} [seedHash=FNV1A_32_OFFSET_BASIS] - Initial FNV-1a 32-bit state.
 * @returns {number}
 */
function hashStringFnv1a32(text, seedHash = FNV1A_32_OFFSET_BASIS) {
  let hash = seedHash | 0;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV1A_32_PRIME);
  }
  return hash === 0 ? 1 : hash | 0;
}

/**
 * Formats a Zero-PII `format_name:User-Agent` label for a non-Frigate go2rtc consumer, strictly excluding
 * `remote_addr` and scrubbing any literal IPv4/IPv6 tokens embedded in custom User-Agent headers.
 *
 * @param {Record<string, unknown>} rawConsumer - Raw consumer object from go2rtc `/api/streams`.
 * @returns {string}
 */
function formatSanitizedConsumerLabel(rawConsumer) {
  const rawFormat =
    typeof rawConsumer.format_name === 'string' && rawConsumer.format_name
      ? rawConsumer.format_name
      : typeof rawConsumer.protocol === 'string'
        ? rawConsumer.protocol
        : '';
  const rawUa = typeof rawConsumer.user_agent === 'string' ? rawConsumer.user_agent : '';
  const cleanFormat = rawFormat.replace(IPV4_LITERAL_REGEX, '').replace(BRACKET_IPV6_REGEX, '').trim();
  const cleanUa = rawUa.replace(IPV4_LITERAL_REGEX, '').replace(BRACKET_IPV6_REGEX, '').trim();
  if (cleanFormat && cleanUa) {
    return cleanFormat + ':' + cleanUa;
  }
  return cleanFormat || cleanUa;
}

/**
 * Unpacks a `TRACE_EVENTS.GO2RTC_STREAM_OBS` binary record into producer, Frigate, and human consumer metrics.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   producerCount: number,
 *   producerRecvKB: number,
 *   frigateConsumerCount: number,
 *   frigateConsumerIdHash: number,
 *   humanConsumerCount: number,
 *   consumerStrId: number,
 *   frigateIdReset: boolean,
 * }>}
 */
function unpackGo2rtcStreamObsRecord(rec) {
  return Object.freeze({
    producerCount: (rec.v1 >>> WORD_SHIFT_16) & UINT16_MASK,
    producerRecvKB: rec.v0 | 0,
    frigateConsumerCount: rec.v1 & UINT16_MASK,
    frigateConsumerIdHash: rec.corrId >>> 0,
    humanConsumerCount: rec.v2 | 0,
    consumerStrId: rec.v3 | 0,
    frigateIdReset: (rec.flags & TRACE_FLAGS.ANOMALY) !== 0,
  });
}

/**
 * Accumulates producer count and received byte totals from a raw go2rtc `producers` array.
 *
 * @param {unknown} rawProducers - Candidate `producers` array from go2rtc `/api/streams`.
 * @returns {{ producerCount: number, totalRecvBytes: number }}
 */
function summarizeGo2rtcProducers(rawProducers) {
  if (!Array.isArray(rawProducers)) {
    return {producerCount: 0, totalRecvBytes: 0};
  }
  let producerCount = 0;
  let totalRecvBytes = 0;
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
  return {producerCount, totalRecvBytes};
}

/**
 * Accumulates Frigate recorder count/hash, human viewer count, and sanitized non-Frigate consumer labels.
 *
 * @param {unknown} rawConsumers - Candidate `consumers` array from go2rtc `/api/streams`.
 * @returns {{
 *   frigateConsumerCount: number,
 *   frigateIdHash: number,
 *   humanConsumerCount: number,
 *   nonFrigateLabel: string,
 * }}
 */
function summarizeGo2rtcConsumers(rawConsumers) {
  if (!Array.isArray(rawConsumers)) {
    return {frigateConsumerCount: 0, frigateIdHash: 0, humanConsumerCount: 0, nonFrigateLabel: ''};
  }
  let frigateConsumerCount = 0;
  let frigateIdHash = 0;
  let humanConsumerCount = 0;
  let nonFrigateLabel = '';
  for (let i = 0; i < rawConsumers.length; i++) {
    const cons = rawConsumers[i];
    if (!isPlainStreamObject(cons)) {
      continue;
    }
    const ua = typeof cons.user_agent === 'string' ? cons.user_agent : '';
    if (FRIGATE_RECORDER_USER_AGENT_REGEX.test(ua)) {
      frigateConsumerCount += 1;
      const idToken =
        typeof cons.id === 'string' || typeof cons.id === 'number' ? String(cons.id) : String(frigateConsumerCount);
      frigateIdHash = hashStringFnv1a32(idToken, frigateConsumerCount === 1 ? FNV1A_32_OFFSET_BASIS : frigateIdHash);
      continue;
    }
    if (!INTERNAL_RECORDER_USER_AGENT_REGEX.test(ua)) {
      humanConsumerCount += 1;
    }
    const label = formatSanitizedConsumerLabel(cons);
    if (label) {
      nonFrigateLabel = nonFrigateLabel ? nonFrigateLabel + ' | ' + label : label;
    }
  }
  return {frigateConsumerCount, frigateIdHash, humanConsumerCount, nonFrigateLabel};
}

/**
 * Inspects one camera's raw `json[streamName]` go2rtc entry (`0` extra HTTP calls) and emits `GO2RTC_STREAM_OBS`.
 *
 * @param {Camera} cam - Camera whose go2rtc stream was polled.
 * @param {unknown} rawStreamEntry - Raw `json[streamName]` object from `GET /api/streams`.
 */
function emitGo2rtcStreamObsTrace(cam, rawStreamEntry) {
  if (!go2rtcTraceVec || !go2rtcObsStateByCam) {
    return;
  }
  const entryObj = isPlainStreamObject(rawStreamEntry) ? rawStreamEntry : null;
  const {producerCount, totalRecvBytes} = summarizeGo2rtcProducers(entryObj ? entryObj.producers : null);
  const {frigateConsumerCount, frigateIdHash, humanConsumerCount, nonFrigateLabel} = summarizeGo2rtcConsumers(
    entryObj ? entryObj.consumers : null
  );

  const monoMs = performance.now();
  let obsState = go2rtcObsStateByCam.get(cam);
  let frigateIdReset = false;
  let humanAttached = false;
  if (!obsState) {
    obsState = {frigateHash: frigateIdHash, humanCount: humanConsumerCount};
    go2rtcObsStateByCam.set(cam, obsState);
    humanAttached = humanConsumerCount > 0;
  } else {
    frigateIdReset = obsState.frigateHash !== 0 && frigateIdHash !== obsState.frigateHash;
    humanAttached = humanConsumerCount > obsState.humanCount;
    obsState.frigateHash = frigateIdHash;
    obsState.humanCount = humanConsumerCount;
  }
  if (frigateIdReset || humanAttached) {
    triggerTraceWindow(monoMs);
  }

  const producerRecvKB = totalRecvBytes > 0 ? Math.round(totalRecvBytes / BYTES_PER_KB) : 0;
  const consumerStrId = nonFrigateLabel ? internTraceString(nonFrigateLabel) : 0;
  const clampedProd = Math.min(UINT16_MASK, producerCount);
  const clampedFrigate = Math.min(UINT16_MASK, frigateConsumerCount);

  go2rtcTraceVec[0] = cam.getFrames().getTraceCamId();
  go2rtcTraceVec[1] =
    (producerCount > 0 && frigateConsumerCount > 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) |
    (frigateIdReset ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE);
  go2rtcTraceVec[2] = frigateIdHash | 0;
  go2rtcTraceVec[3] = producerRecvKB;
  go2rtcTraceVec[4] = ((clampedProd & UINT16_MASK) << WORD_SHIFT_16) | (clampedFrigate & UINT16_MASK);
  go2rtcTraceVec[5] = humanConsumerCount;
  go2rtcTraceVec[6] = consumerStrId;
  traceEmit(TRACE_EVENTS.GO2RTC_STREAM_OBS, go2rtcTraceVec, monoMs);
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
      rawStreams: TRACE_ENABLED && parsed.ok && isPlainStreamObject(rawJson) ? rawJson : null,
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
  if (cam.notifyEncoderConsumersObserved(streamInfo.totalConsumers, OFFLINE_SNAPSHOT_SEED_MS, pollTimestamp)) {
    pushFrameToEncoder(cam, pollTimestamp);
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
  flushNewViewerKeyframes(distinctNewCams, isDashboardGrid);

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
  isPollingViewers = true;
  try {
    /** @type {Array<{ cam: Camera, id: string|number, clientInfo: string, now: number }>} */
    const newConnections = [];

    // One bulk request per tick; a stream go2rtc does not list yet simply has no consumers.
    const poll = cams.length > 0 ? await fetchGo2rtcStreams(resolveAllowedStreamNames(cams)) : NO_GO2RTC_POLL;
    let lastPollError = poll.error;
    if (poll.streams) {
      for (let i = 0; i < cams.length; i++) {
        const cam = cams[i];
        try {
          const camName = cam.getName();
          const hasStream = Object.hasOwn(poll.streams, camName);
          if (TRACE_ENABLED && poll.rawStreams) {
            emitGo2rtcStreamObsTrace(
              cam,
              Object.hasOwn(poll.rawStreams, camName) ? poll.rawStreams[camName] : undefined
            );
          }
          applyStreamConsumers(cam, hasStream ? poll.streams[camName] : NO_STREAM_INFO, newConnections);
        } catch (err) {
          lastPollError = formatErrorMessage(err);
        }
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
    isPollingViewers = false;
  }
}

module.exports = {
  isGo2rtcConnected,
  VIEWER_BLOCKER_GUARDS,
  classifyViewerAction,
  parseGo2rtcStreamTable,
  unpackGo2rtcStreamObsRecord,
  pollViewers,
};
