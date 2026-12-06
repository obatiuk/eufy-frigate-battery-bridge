// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Offline .ebtr binary flight-recorder analyzer and strict Zero-PII replay fixture extractor:
 *   - inspect <path-or-dir> [--cam <name|id>] [--session <id>] [--json]
 *   - extract <path-or-dir> --session <id> [--cam <name|id>] [--out <file.json>]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  TRACE_EVENTS,
  TRACE_FLAGS,
  HTTP_TRACE_ROUTES,
  HTTP_CLIENT_TARGETS,
  unpackRuntime1sRecord,
  unpackClockSyncRecord,
} = require('../src/trace');
const {FSM_KINDS, SESSION_STATE_CODES, unpackFsmTransitionRecord} = require('../src/domain/camera/states');

const EXPECTED_MAGIC = Buffer.from('EBTR\x01\x00\x00\x00', 'utf8');
const MAGIC_BYTES = 8;
const HEADER_LEN_BYTES = 4;
const PRELUDE_BYTES = MAGIC_BYTES + HEADER_LEN_BYTES;
const RECORD_BYTES = 32;
const EBTR_EXT = '.ebtr';
const STRINGS_EXT = '.strings.jsonl';
const DEFAULT_CAM_ID = 255;
const DEFAULT_FPS = 15;
const US_PER_MS = 1000;
const TENTHS_DIVISOR = 10;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;
const BYTE_SHIFT_8 = 8;
const WORD_SHIFT_16 = 16;
const REPLAY_SCHEMA_VERSION = 1;
const ANONYMIZED_CAMERA_ID = 'cam_0';

const DEC_MODE_BACKFILL = 2;
const DEC_MODE_RTSP = 3;
const WS_KIND_VIDEO_DATA = 1;
const WS_KIND_AUDIO_DATA = 2;

const FREEZE_RUN_THRESHOLD_MS = 250;
const FAST_FORWARD_MAX_MS = 30;
const FAST_FORWARD_17MS_CEILING_MS = 18.5;
const MIN_FAST_FORWARD_RUN = 2;
const DEC_BURST_MAX_US = 15000;
const DEC_GAP_ALERT_MS = 250;
const DEC_PTS_JUMP_PER_FRAME_MS = 130;
const DEC_PTS_SINGLE_JUMP_MS = 750;
const AUDIO_DRIFT_THRESHOLD_MS = 100;
const GC_CONTENTION_US = 10000;
const WS_PARSE_CONTENTION_US = 10000;
const OVERLAY_CONTENTION_US = 15000;
const LOOP_STALL_CONTENTION_US = 50000;
const TICK_JITTER_CONTENTION_US = 50000;
const HOST_CPU_CONTENTION_PCT = 85;
const SYNTHETIC_KEYFRAME_STRIDE = 15;
const SYNTHETIC_KEYFRAME_BYTES = 24000;
const SYNTHETIC_PFRAME_BYTES = 4096;

const EXIT_USAGE = 2;
const EXIT_ERROR = 1;

/** @type {ReadonlySet<number>} */
const SESSION_CORR_EVENTS = new Set([
  TRACE_EVENTS.FSM_TRANSITION,
  TRACE_EVENTS.P2P_VIDEO_PKT,
  TRACE_EVENTS.P2P_AUDIO_PKT,
  TRACE_EVENTS.DEC_SPAWN,
  TRACE_EVENTS.DEC_EXIT,
  TRACE_EVENTS.DEC_PROGRESS,
  TRACE_EVENTS.DEC_STDERR,
  TRACE_EVENTS.DEC_FRAME_OUT,
  TRACE_EVENTS.TICK_DRAIN,
  TRACE_EVENTS.ENC_SPAWN,
  TRACE_EVENTS.ENC_EXIT,
  TRACE_EVENTS.ENC_FRAME_SKIP,
  TRACE_EVENTS.ENC_STDIN_WRITE,
  TRACE_EVENTS.ENC_STDIN_DRAIN,
  TRACE_EVENTS.AUDIO_TICK_OUT,
  TRACE_EVENTS.ENC_STDERR,
  TRACE_EVENTS.FRIGATE_EVENT_STEP,
  TRACE_EVENTS.WS_MSG_IN,
]);

/** @type {Readonly<Record<number, string>>} */
const ROUTE_PROBE_KINDS = Object.freeze({
  [HTTP_TRACE_ROUTES.OTHER]: 'http_other',
  [HTTP_TRACE_ROUTES.HEALTH]: 'http_health',
  [HTTP_TRACE_ROUTES.STATUS]: 'http_status',
  [HTTP_TRACE_ROUTES.CONFIG]: 'http_config',
  [HTTP_TRACE_ROUTES.WAKE]: 'http_wake',
  [HTTP_TRACE_ROUTES.TRACE_SUMMARY]: 'http_trace_summary',
});

/** @type {Readonly<Record<number, string>>} */
const CLIENT_PROBE_KINDS = Object.freeze({
  [HTTP_CLIENT_TARGETS.OTHER]: 'http_client_other',
  [HTTP_CLIENT_TARGETS.GO2RTC]: 'go2rtc_streams',
  [HTTP_CLIENT_TARGETS.FRIGATE]: 'frigate_api',
  [HTTP_CLIENT_TARGETS.HA]: 'ha_webhook',
});

/**
 * @typedef {{
 *   monoMs: number,
 *   eventId: number,
 *   camId: number,
 *   flags: number,
 *   corrId: number,
 *   v0: number,
 *   v1: number,
 *   v2: number,
 *   v3: number,
 *   str: string,
 * }} ParsedTraceRecord
 */

/**
 * @typedef {{
 *   id: number,
 *   name: string,
 *   mode: string,
 * }} CameraHeaderEntry
 */

/**
 * @typedef {{
 *   filePath: string,
 *   header: Record<string, unknown>,
 *   cameras: CameraHeaderEntry[],
 *   records: ParsedTraceRecord[],
 *   firstMonoMs: number,
 * }} ParsedSegment
 */

/**
 * @typedef {{
 *   schema: number,
 *   camera: string,
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   fps: number,
 *   durationMs: number,
 *   videoPackets: Array<{ atUs: number, bytes: number, key: boolean, fps: number }>,
 *   audioPackets: Array<{ atUs: number, bytes: number }>,
 *   probes: Array<{ atUs: number, kind: string, durationUs: number }>,
 * }} ReplayEnvelope
 */

/**
 * Rounds a number to one decimal place.
 *
 * @param {number} val - Input value.
 * @returns {number}
 */
function roundOneDecimal(val) {
  return Math.round(val * TENTHS_DIVISOR) / TENTHS_DIVISOR;
}

/**
 * Narrows an unknown JSON value to a plain object record.
 *
 * @param {unknown} val - Candidate value.
 * @returns {Record<string, unknown>|null}
 */
function asPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? /** @type {Record<string, unknown>} */ (val)
    : null;
}

/**
 * Loads interned string entries from an optional `<segment>.strings.jsonl` sidecar file.
 *
 * @param {string} ebtrFilePath - Path to `trace-N.ebtr`.
 * @returns {Map<number, string>}
 */
function loadSidecarStrings(ebtrFilePath) {
  /** @type {Map<number, string>} */
  const map = new Map();
  const sidecarPath = ebtrFilePath.endsWith(EBTR_EXT)
    ? ebtrFilePath.slice(0, -EBTR_EXT.length) + STRINGS_EXT
    : ebtrFilePath + STRINGS_EXT;
  if (!fs.existsSync(sidecarPath)) {
    return map;
  }
  const lines = fs.readFileSync(sidecarPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = asPlainObject(JSON.parse(trimmed));
      if (parsed && typeof parsed.id === 'number' && typeof parsed.str === 'string') {
        map.set(parsed.id, parsed.str);
      }
    } catch (err) {
      // Ignore a trailing partially-flushed JSONL line on abrupt process crash.
    }
  }
  return map;
}

/**
 * Resolves the interned string ID field (if any) carried by `eventId`.
 *
 * @param {number} eventId - Trace event ID.
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Raw numeric fields.
 * @param {Map<number, string>} stringsById - Segment string dictionary.
 * @returns {string}
 */
function resolveRecordString(eventId, rec, stringsById) {
  if (stringsById.size === 0) {
    return '';
  }
  let strId = 0;
  switch (eventId) {
    case TRACE_EVENTS.HTTP_SERVER_REQ:
      strId = rec.corrId;
      break;
    case TRACE_EVENTS.FSM_TRANSITION:
    case TRACE_EVENTS.GO2RTC_STREAM_OBS:
      strId = rec.v3;
      break;
    case TRACE_EVENTS.DEC_STDERR:
    case TRACE_EVENTS.ENC_STDERR:
      strId = rec.v0;
      break;
    case TRACE_EVENTS.FRIGATE_EVENT_STEP:
      strId = rec.v0 === 1 ? rec.v2 : rec.v0 === 4 ? rec.v1 : 0;
      break;
    default:
      return '';
  }
  return strId > 0 ? stringsById.get(strId) || '' : '';
}

/**
 * Parses one `.ebtr` segment file and its companion `.strings.jsonl` sidecar.
 *
 * @param {string} filePath - Absolute path to the `.ebtr` file.
 * @returns {ParsedSegment}
 */
function parseEbtrSegment(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < PRELUDE_BYTES || !buf.subarray(0, MAGIC_BYTES).equals(EXPECTED_MAGIC)) {
    throw new Error('Invalid .ebtr magic header in ' + filePath);
  }
  const headerLen = buf.readUInt32LE(MAGIC_BYTES);
  const recordsOffset = PRELUDE_BYTES + headerLen;
  if (buf.length < recordsOffset) {
    throw new Error('Truncated .ebtr JSON header in ' + filePath);
  }
  const header = asPlainObject(JSON.parse(buf.subarray(PRELUDE_BYTES, recordsOffset).toString('utf8')));
  if (!header) {
    throw new Error('Malformed .ebtr header object in ' + filePath);
  }
  const stringsById = loadSidecarStrings(filePath);

  /** @type {CameraHeaderEntry[]} */
  const cameras = [];
  if (Array.isArray(header.cameras)) {
    for (const rawCam of header.cameras) {
      const camObj = asPlainObject(rawCam);
      if (camObj && typeof camObj.id === 'number') {
        cameras.push({
          id: camObj.id,
          name: typeof camObj.name === 'string' && camObj.name ? camObj.name : 'cam_' + camObj.id,
          mode: typeof camObj.mode === 'string' ? camObj.mode : '',
        });
      }
    }
  }

  /** @type {ParsedTraceRecord[]} */
  const records = [];
  for (let off = recordsOffset; off + RECORD_BYTES <= buf.length; off += RECORD_BYTES) {
    const monoMs = buf.readDoubleLE(off);
    const eventId = buf.readUInt16LE(off + 8);
    const camId = buf.readUInt8(off + 10);
    const flags = buf.readUInt8(off + 11);
    const corrId = buf.readUInt32LE(off + 12);
    const v0 = buf.readInt32LE(off + 16);
    const v1 = buf.readInt32LE(off + 20);
    const v2 = buf.readInt32LE(off + 24);
    const v3 = buf.readInt32LE(off + 28);
    const str = resolveRecordString(eventId, {corrId, v0, v1, v2, v3}, stringsById);
    records.push({monoMs, eventId, camId, flags, corrId, v0, v1, v2, v3, str});
  }

  const fallbackEpoch = typeof header.epochPerfMs === 'number' ? header.epochPerfMs : 0;
  const firstMonoMs = records.length > 0 ? records[0].monoMs : fallbackEpoch;
  return {filePath, header, cameras, records, firstMonoMs};
}

/**
 * Loads and chronologically merges `.ebtr` segment(s) from a file or directory path.
 *
 * @param {string} targetPath - File or directory path.
 * @returns {{
 *   segments: ParsedSegment[],
 *   camerasById: Map<number, CameraHeaderEntry>,
 *   records: ParsedTraceRecord[],
 * }}
 */
function loadTraceDataset(targetPath) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error('Trace path not found: ' + targetPath);
  }
  const stat = fs.statSync(resolved);
  /** @type {string[]} */
  let ebtrFiles = [];
  if (stat.isDirectory()) {
    ebtrFiles = fs
      .readdirSync(resolved)
      .filter((name) => name.endsWith(EBTR_EXT))
      .sort()
      .map((name) => path.join(resolved, name));
    if (ebtrFiles.length === 0) {
      throw new Error('No .ebtr files found in directory: ' + targetPath);
    }
  } else {
    ebtrFiles = [resolved];
  }

  const segments = ebtrFiles.map(parseEbtrSegment).sort((a, b) => a.firstMonoMs - b.firstMonoMs);
  /** @type {Map<number, CameraHeaderEntry>} */
  const camerasById = new Map();
  /** @type {ParsedTraceRecord[]} */
  const records = [];

  for (const seg of segments) {
    for (const cam of seg.cameras) {
      if (!camerasById.has(cam.id)) {
        camerasById.set(cam.id, cam);
      }
    }
    for (const rec of seg.records) {
      records.push(rec);
    }
  }
  records.sort((a, b) => a.monoMs - b.monoMs);
  return {segments, camerasById, records};
}

/**
 * Checks whether a camera entry matches `--cam <name|id>`.
 *
 * @param {number} camId - Numeric camera ID (`0..254`).
 * @param {Map<number, CameraHeaderEntry>} camerasById - Header camera metadata.
 * @param {string} camFilter - Raw `--cam` filter string (empty matches all).
 * @returns {boolean}
 */
function matchesCamFilter(camId, camerasById, camFilter) {
  if (!camFilter) {
    return true;
  }
  const needle = camFilter.trim().toLowerCase();
  if (String(camId) === needle || 'cam_' + camId === needle) {
    return true;
  }
  const meta = camerasById.get(camId);
  return Boolean(meta && meta.name.toLowerCase() === needle);
}

/**
 * Infers `'p2p' | 'backfill' | 'rtsp'` mode for one camera session's records.
 *
 * @param {readonly ParsedTraceRecord[]} sessionRecords - Records belonging to the session.
 * @param {CameraHeaderEntry|undefined} camMeta - Optional header metadata for the camera.
 * @returns {'p2p'|'backfill'|'rtsp'}
 */
function inferSessionMode(sessionRecords, camMeta) {
  for (const rec of sessionRecords) {
    if (rec.eventId === TRACE_EVENTS.FSM_TRANSITION) {
      const fsm = unpackFsmTransitionRecord(rec);
      if (fsm.fsmKind === FSM_KINDS.SESSION && fsm.accepted) {
        if (
          fsm.nextCode === SESSION_STATE_CODES.HANDSHAKING_BACKFILL ||
          fsm.nextCode === SESSION_STATE_CODES.PLAYING_BACKFILL ||
          fsm.nextCode === SESSION_STATE_CODES.DRAINING_BACKFILL_TAIL
        ) {
          return 'backfill';
        }
        if (fsm.nextCode === SESSION_STATE_CODES.WAKING_RTSP) {
          return 'rtsp';
        }
        if (fsm.nextCode === SESSION_STATE_CODES.WAKING_P2P) {
          return 'p2p';
        }
      }
    }
    if (rec.eventId === TRACE_EVENTS.BF_FRAME_COMMIT) {
      return 'backfill';
    }
    if (rec.eventId === TRACE_EVENTS.DEC_SPAWN || rec.eventId === TRACE_EVENTS.DEC_EXIT) {
      if (rec.v0 === DEC_MODE_BACKFILL) return 'backfill';
      if (rec.v0 === DEC_MODE_RTSP) return 'rtsp';
    }
    if (rec.eventId === TRACE_EVENTS.DEC_FRAME_OUT || rec.eventId === TRACE_EVENTS.DEC_PROGRESS) {
      if (rec.v3 === DEC_MODE_BACKFILL) return 'backfill';
      if (rec.v3 === DEC_MODE_RTSP) return 'rtsp';
    }
  }
  if (camMeta && camMeta.mode === 'backfill') {
    return 'backfill';
  }
  if (camMeta && camMeta.mode === 'rtsp') {
    return 'rtsp';
  }
  return 'p2p';
}

/**
 * Groups merged trace records into per-camera session buckets with overlapping camera/global probe events.
 *
 * @param {readonly ParsedTraceRecord[]} records - Chronologically sorted trace records.
 * @param {Map<number, CameraHeaderEntry>} camerasById - Camera descriptors by numeric ID.
 * @returns {Array<{
 *   camId: number,
 *   camName: string,
 *   sessionId: number,
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   startMonoMs: number,
 *   endMonoMs: number,
 *   records: ParsedTraceRecord[],
 * }>}
 */
function collectSessionBuckets(records, camerasById) {
  /**
   * @type {Map<string, {
   *   camId: number,
   *   sessionId: number,
   *   startMonoMs: number,
   *   endMonoMs: number,
   *   records: ParsedTraceRecord[],
   * }>}
   */
  const byKey = new Map();

  for (const rec of records) {
    if (rec.camId >= DEFAULT_CAM_ID || rec.corrId === 0 || !SESSION_CORR_EVENTS.has(rec.eventId)) {
      continue;
    }
    const key = rec.camId + ':' + rec.corrId;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        camId: rec.camId,
        sessionId: rec.corrId,
        startMonoMs: rec.monoMs,
        endMonoMs: rec.monoMs,
        records: [],
      };
      byKey.set(key, bucket);
    }
    if (rec.monoMs < bucket.startMonoMs) bucket.startMonoMs = rec.monoMs;
    if (rec.monoMs > bucket.endMonoMs) bucket.endMonoMs = rec.monoMs;
    bucket.records.push(rec);
  }

  const buckets = [...byKey.values()].sort((a, b) => a.startMonoMs - b.startMonoMs || a.sessionId - b.sessionId);

  for (const rec of records) {
    const hasSessionCorr = rec.camId < DEFAULT_CAM_ID && rec.corrId > 0 && SESSION_CORR_EVENTS.has(rec.eventId);
    if (hasSessionCorr) {
      continue;
    }
    for (const bucket of buckets) {
      if (rec.monoMs < bucket.startMonoMs || rec.monoMs > bucket.endMonoMs) {
        continue;
      }
      if (rec.camId === DEFAULT_CAM_ID || rec.camId === bucket.camId) {
        bucket.records.push(rec);
      }
    }
  }

  return buckets.map((bucket) => {
    bucket.records.sort((a, b) => a.monoMs - b.monoMs);
    const camMeta = camerasById.get(bucket.camId);
    return {
      camId: bucket.camId,
      camName: camMeta ? camMeta.name : 'cam_' + bucket.camId,
      sessionId: bucket.sessionId,
      mode: inferSessionMode(bucket.records, camMeta),
      startMonoMs: bucket.startMonoMs,
      endMonoMs: bucket.endMonoMs,
      records: bucket.records,
    };
  });
}

/**
 * Analyzes one session's 5 media clocks and attributes `H1..H6` freeze/fast-forward hypotheses.
 *
 * @param {{
 *   camId: number,
 *   camName: string,
 *   sessionId: number,
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   startMonoMs: number,
 *   endMonoMs: number,
 *   records: ParsedTraceRecord[],
 * }} bucket - Session record bucket.
 * @returns {Record<string, unknown>}
 */
function analyzeSessionBucket(bucket) {
  const videoPkts = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.P2P_VIDEO_PKT);
  const decProgress = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.DEC_PROGRESS);
  const decFrames = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.DEC_FRAME_OUT);
  const liveQueues = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.LIVE_QUEUE_BUF);
  const encWrites = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE);
  const encSkips = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.ENC_FRAME_SKIP);
  const encDrains = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN);
  const audioTicks = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.AUDIO_TICK_OUT);
  const encProgress = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.ENC_PROGRESS);
  const encStderr = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDERR);
  const httpReqs = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.HTTP_SERVER_REQ);
  const gcEvents = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.V8_GC);
  const wsInEvents = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.WS_MSG_IN);
  const go2rtcObs = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.GO2RTC_STREAM_OBS);
  const runtime1s = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.RUNTIME_1S);
  const videoTicks = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.TICK_VIDEO);

  // Clock 1: source PTS / decoder progress + P2P packet ingest.
  const droppedPackets = videoPkts.filter((r) => (r.flags & TRACE_FLAGS.DROPPED) !== 0).length;
  const keyframesIn = videoPkts.filter((r) => (r.flags & TRACE_FLAGS.KEYFRAME) !== 0).length;
  const decOutSpanMs =
    decProgress.length >= 2
      ? Math.max(0, decProgress[decProgress.length - 1].v1 - decProgress[0].v1)
      : decProgress.length === 1
        ? Math.max(0, decProgress[0].v1)
        : 0;
  const decoderDropFrames = decProgress.reduce((mx, r) => Math.max(mx, r.v2), 0);
  let maxPtsPerFrameMs = 0;
  let ptsJumpCount = 0;
  for (let i = 1; i < decProgress.length; i++) {
    const deltaOutMs = decProgress[i].v1 - decProgress[i - 1].v1;
    const deltaFrames = decProgress[i].v0 - decProgress[i - 1].v0;
    const perFrameMs = deltaFrames > 0 ? deltaOutMs / deltaFrames : deltaOutMs;
    if (perFrameMs > maxPtsPerFrameMs) {
      maxPtsPerFrameMs = perFrameMs;
    }
    if (
      (deltaFrames > 0 && perFrameMs > DEC_PTS_JUMP_PER_FRAME_MS) ||
      (deltaFrames <= 1 && deltaOutMs >= DEC_PTS_SINGLE_JUMP_MS)
    ) {
      ptsJumpCount += 1;
    }
  }

  // Clock 2: decoder frame output + live burst queue.
  const decSpanMs =
    decFrames.length >= 2 ? roundOneDecimal(decFrames[decFrames.length - 1].monoMs - decFrames[0].monoMs) : 0;
  let maxDecGapMs = 0;
  let burstFrames = 0;
  for (let i = 0; i < decFrames.length; i++) {
    const recGapMs = decFrames[i].v2 > 0 ? decFrames[i].v2 / US_PER_MS : 0;
    const monoGapMs = i > 0 ? decFrames[i].monoMs - decFrames[i - 1].monoMs : 0;
    const gapMs = Math.max(recGapMs, monoGapMs);
    if (gapMs > maxDecGapMs) maxDecGapMs = gapMs;
    if (
      (decFrames[i].v2 > 0 && decFrames[i].v2 < DEC_BURST_MAX_US) ||
      (i > 0 && monoGapMs < DEC_BURST_MAX_US / US_PER_MS)
    ) {
      burstFrames += 1;
    }
  }
  const liveQueueDrops = liveQueues.filter((r) => (r.flags & TRACE_FLAGS.DROPPED) !== 0 || r.v2 > 0).length;
  const maxLiveQueueDepth = liveQueues.reduce((mx, r) => Math.max(mx, r.v0), 0);

  // Clock 3: encoder stdin writes, freeze hash runs, and < 30ms fast-forward write runs.
  const distinctHashes = new Set(encWrites.map((r) => r.v0)).size;
  const encWriteSpanMs =
    encWrites.length >= 2 ? roundOneDecimal(encWrites[encWrites.length - 1].monoMs - encWrites[0].monoMs) : 0;
  let freezeRuns = 0;
  let maxFreezeMs = 0;
  if (encWrites.length >= 2) {
    let runStartIdx = 0;
    for (let i = 1; i <= encWrites.length; i++) {
      const sameHash = i < encWrites.length && encWrites[i].v0 === encWrites[runStartIdx].v0;
      if (sameHash) {
        continue;
      }
      const repeatCount = i - runStartIdx;
      if (repeatCount >= 2) {
        const endRefMono = i < encWrites.length ? encWrites[i].monoMs : encWrites[i - 1].monoMs;
        const spanMs = endRefMono - encWrites[runStartIdx].monoMs;
        if (spanMs > maxFreezeMs) {
          maxFreezeMs = spanMs;
        }
        if (spanMs > FREEZE_RUN_THRESHOLD_MS) {
          freezeRuns += 1;
        }
      }
      runStartIdx = i;
    }
  }

  let fastForwardWrites = 0;
  let fastForward20msWrites = 0;
  let fastForward17msWrites = 0;
  let fastForwardRuns = 0;
  let currentFfRun = 0;
  let minWriteStepMs = 0;
  let maxWriteGapMs = 0;
  let maxOverlayUs = 0;
  let sumMeanY = 0;

  for (let i = 0; i < encWrites.length; i++) {
    const overlayUs = encWrites[i].v3 & UINT16_MASK;
    sumMeanY += (encWrites[i].v2 >>> BYTE_SHIFT_8) & BYTE_MASK;
    if (overlayUs > maxOverlayUs) maxOverlayUs = overlayUs;
    const stepMs =
      encWrites[i].v1 > 0 ? encWrites[i].v1 / US_PER_MS : i > 0 ? encWrites[i].monoMs - encWrites[i - 1].monoMs : 0;
    if (stepMs <= 0) {
      continue;
    }
    if (minWriteStepMs === 0 || stepMs < minWriteStepMs) minWriteStepMs = stepMs;
    if (stepMs > maxWriteGapMs) maxWriteGapMs = stepMs;
    if (stepMs < FAST_FORWARD_MAX_MS) {
      fastForwardWrites += 1;
      currentFfRun += 1;
      if (stepMs < FAST_FORWARD_17MS_CEILING_MS) {
        fastForward17msWrites += 1;
      } else {
        fastForward20msWrites += 1;
      }
    } else {
      if (currentFfRun >= MIN_FAST_FORWARD_RUN) {
        fastForwardRuns += 1;
      }
      currentFfRun = 0;
    }
  }
  if (currentFfRun >= MIN_FAST_FORWARD_RUN) {
    fastForwardRuns += 1;
  }

  const backpressuredWrites =
    encWrites.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length +
    encSkips.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length;
  const maxDrainBlockedMs = encDrains.reduce((mx, r) => Math.max(mx, r.v0 / US_PER_MS), 0);

  // Clock 4: 64ms PCM audio media vs wallclock drift.
  const audioMediaSpanMs =
    audioTicks.length >= 2
      ? audioTicks[audioTicks.length - 1].v0 - audioTicks[0].v0
      : audioTicks.length === 1
        ? audioTicks[0].v0
        : 0;
  const audioWallSpanMs =
    audioTicks.length >= 2
      ? audioTicks[audioTicks.length - 1].v1 - audioTicks[0].v1
      : audioTicks.length === 1
        ? audioTicks[0].v1
        : 0;
  const sessionAudioDriftMs = audioTicks.length >= 2 ? audioMediaSpanMs - audioWallSpanMs : 0;
  const maxAbsAudioDriftMs = audioTicks.reduce((mx, r) => Math.max(mx, Math.abs(r.v2)), Math.abs(sessionAudioDriftMs));
  const backpressuredAudioTicks = audioTicks.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length;

  // Clock 5: encoder mux progress (`out_time_us`).
  const encMuxFrames =
    encProgress.length >= 2
      ? Math.max(0, encProgress[encProgress.length - 1].v0 - encProgress[0].v0)
      : encProgress.length === 1
        ? Math.max(0, encProgress[0].v0)
        : 0;
  const encOutTimeSpanMs =
    encProgress.length >= 2
      ? Math.max(0, encProgress[encProgress.length - 1].v1 - encProgress[0].v1)
      : encProgress.length === 1
        ? Math.max(0, encProgress[0].v1)
        : 0;
  const encDupFrames = encProgress.reduce(
    (mx, r) => Math.max(mx, ((r.corrId >>> 0) >>> WORD_SHIFT_16) & UINT16_MASK),
    0
  );
  const encDropFrames = encProgress.reduce((mx, r) => Math.max(mx, (r.corrId >>> 0) & UINT16_MASK), 0);
  const maxQuantizer = encProgress.reduce((mx, r) => Math.max(mx, roundOneDecimal(r.v3 / TENTHS_DIVISOR)), 0);
  const encStderrAnomalies = encStderr.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;

  // Probe & contention metrics.
  const statusScrapes = httpReqs.filter((r) => r.v0 === HTTP_TRACE_ROUTES.STATUS).length;
  const slowHttpReqs = httpReqs.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;
  const maxGcUs = gcEvents.reduce((mx, r) => Math.max(mx, r.v0), 0);
  const maxWsParseUs = wsInEvents.reduce((mx, r) => Math.max(mx, r.v1), 0);
  const maxTickJitterUs = videoTicks.reduce((mx, r) => Math.max(mx, r.v0), 0);
  const unpackedRuntime = runtime1s.map(unpackRuntime1sRecord);
  const maxLoopUs = unpackedRuntime.reduce((mx, r) => Math.max(mx, r.loopMaxUs), 0);
  const maxHostCpuPct = unpackedRuntime.reduce((mx, r) => Math.max(mx, r.hostCpuBusyPct), -1);

  const frigateIdResets = go2rtcObs.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;
  const humanCounts = new Set(go2rtcObs.map((r) => r.v2));
  const go2rtcConsumerChurn = frigateIdResets > 0 || humanCounts.size > 1;

  /** @type {Array<{ id: string, summary: string }>} */
  const hypotheses = [];

  if (
    freezeRuns > 0 ||
    (bucket.mode !== 'backfill' &&
      (fastForward20msWrites >= MIN_FAST_FORWARD_RUN || (maxDecGapMs > DEC_GAP_ALERT_MS && burstFrames > 0)))
  ) {
    hypotheses.push({
      id: 'H1',
      summary:
        'Live burst / 20ms catch-up (freezeRuns=' +
        freezeRuns +
        ', maxFreezeMs=' +
        roundOneDecimal(maxFreezeMs) +
        ', ff20msWrites=' +
        fastForward20msWrites +
        ', maxDecGapMs=' +
        roundOneDecimal(maxDecGapMs) +
        ')',
    });
  }

  if (fastForward17msWrites >= MIN_FAST_FORWARD_RUN || (bucket.mode === 'backfill' && fastForwardRuns > 0)) {
    hypotheses.push({
      id: 'H2',
      summary:
        'Backfill overdue 17ms flush (ff17msWrites=' +
        fastForward17msWrites +
        ', minStepMs=' +
        roundOneDecimal(minWriteStepMs) +
        ')',
    });
  }

  if (maxAbsAudioDriftMs >= AUDIO_DRIFT_THRESHOLD_MS || backpressuredAudioTicks > 0) {
    hypotheses.push({
      id: 'H3',
      summary:
        'PCM audioMediaMs drift (maxAbsDriftMs=' +
        maxAbsAudioDriftMs +
        ', sessionDriftMs=' +
        sessionAudioDriftMs +
        ', bpTicks=' +
        backpressuredAudioTicks +
        ')',
    });
  }

  if (ptsJumpCount > 0 || decoderDropFrames > 0 || liveQueueDrops > 0 || droppedPackets > 0) {
    hypotheses.push({
      id: 'H4',
      summary:
        'Upstream PTS jump or queue drop (ptsJumps=' +
        ptsJumpCount +
        ', maxPtsPerFrameMs=' +
        roundOneDecimal(maxPtsPerFrameMs) +
        ', decDrops=' +
        decoderDropFrames +
        ', liveQueueDrops=' +
        liveQueueDrops +
        ')',
    });
  }

  const hasEventLoopContention =
    slowHttpReqs > 0 ||
    maxGcUs >= GC_CONTENTION_US ||
    maxWsParseUs >= WS_PARSE_CONTENTION_US ||
    maxOverlayUs >= OVERLAY_CONTENTION_US ||
    maxLoopUs >= LOOP_STALL_CONTENTION_US ||
    maxTickJitterUs >= TICK_JITTER_CONTENTION_US ||
    ((statusScrapes > 0 || gcEvents.length > 0) && maxWriteGapMs > FREEZE_RUN_THRESHOLD_MS);
  if (hasEventLoopContention) {
    hypotheses.push({
      id: 'H5',
      summary:
        'Event-loop / probe contention (statusScrapes=' +
        statusScrapes +
        ', maxGcMs=' +
        roundOneDecimal(maxGcUs / US_PER_MS) +
        ', maxWsParseMs=' +
        roundOneDecimal(maxWsParseUs / US_PER_MS) +
        ', maxTickJitterMs=' +
        roundOneDecimal(maxTickJitterUs / US_PER_MS) +
        ')',
    });
  }

  if (
    encDrains.length > 0 ||
    backpressuredWrites > 0 ||
    go2rtcConsumerChurn ||
    encStderrAnomalies > 0 ||
    maxHostCpuPct >= HOST_CPU_CONTENTION_PCT
  ) {
    hypotheses.push({
      id: 'H6',
      summary:
        'Downstream mux / go2rtc / host stall (drainStalls=' +
        encDrains.length +
        ', maxDrainMs=' +
        roundOneDecimal(maxDrainBlockedMs) +
        ', bpWrites=' +
        backpressuredWrites +
        ', go2rtcChurn=' +
        go2rtcConsumerChurn +
        ', maxHostCpuPct=' +
        maxHostCpuPct +
        ')',
    });
  }

  return {
    cameraId: bucket.camId,
    cameraName: bucket.camName,
    sessionId: bucket.sessionId,
    mode: bucket.mode,
    durationMs: roundOneDecimal(bucket.endMonoMs - bucket.startMonoMs),
    clocks: {
      sourcePts: {
        packetsIn: videoPkts.length,
        keyframesIn,
        droppedPackets,
        outTimeSpanMs: decOutSpanMs,
        maxPtsPerFrameMs: roundOneDecimal(maxPtsPerFrameMs),
        ptsJumpCount,
        decoderDropFrames,
      },
      decodeMono: {
        framesOut: decFrames.length,
        spanMs: decSpanMs,
        maxGapMs: roundOneDecimal(maxDecGapMs),
        burstFrames,
        liveQueueDrops,
        maxLiveQueueDepth,
      },
      encWriteMono: {
        writes: encWrites.length,
        spanMs: encWriteSpanMs,
        distinctHashes,
        avgMeanY: encWrites.length > 0 ? Math.round(sumMeanY / encWrites.length) : 0,
        freezeRuns,
        maxFreezeMs: roundOneDecimal(maxFreezeMs),
        fastForwardWrites,
        fastForward20msWrites,
        fastForward17msWrites,
        fastForwardRuns,
        minWriteStepMs: roundOneDecimal(minWriteStepMs),
        maxWriteGapMs: roundOneDecimal(maxWriteGapMs),
        drainStalls: encDrains.length,
        maxDrainBlockedMs: roundOneDecimal(maxDrainBlockedMs),
        backpressuredWrites,
      },
      audioMedia: {
        ticks: audioTicks.length,
        audioMediaSpanMs,
        wallSpanMs: audioWallSpanMs,
        sessionDriftMs: sessionAudioDriftMs,
        maxAbsDriftMs: maxAbsAudioDriftMs,
        backpressuredTicks: backpressuredAudioTicks,
      },
      encMuxOutTime: {
        progressBlocks: encProgress.length,
        muxFrames: encMuxFrames,
        outTimeSpanMs: encOutTimeSpanMs,
        dupFrames: encDupFrames,
        dropFrames: encDropFrames,
        maxQuantizer,
        stderrAnomalies: encStderrAnomalies,
      },
    },
    probes: {
      statusScrapes,
      httpRequests: httpReqs.length,
      gcCount: gcEvents.length,
      maxGcMs: roundOneDecimal(maxGcUs / US_PER_MS),
      wsMessages: wsInEvents.length,
      maxWsParseMs: roundOneDecimal(maxWsParseUs / US_PER_MS),
      go2rtcConsumerChurn,
      frigateIdResets,
      maxHostCpuPct,
    },
    hypotheses,
  };
}

/**
 * Formats an `inspect` analysis report as concise human-readable text.
 *
 * @param {Record<string, unknown>} report - Structured inspection report.
 * @returns {string}
 */
function formatInspectText(report) {
  /** @type {string[]} */
  const lines = [];
  lines.push(
    'Trace inspect: segments=' +
      String(report.segments) +
      ' | mode=' +
      String(report.mode) +
      ' | redact=' +
      String(report.redact) +
      ' | records=' +
      String(report.totalRecords) +
      ' | anomalies=' +
      String(report.anomalies)
  );
  const sessions = /** @type {Array<Record<string, unknown>>} */ (report.sessions || []);
  if (sessions.length === 0) {
    lines.push('  No matching camera sessions found.');
    return lines.join('\n') + '\n';
  }
  for (const sess of sessions) {
    const clocks = /** @type {Record<string, Record<string, unknown>>} */ (sess.clocks);
    const hyps = /** @type {Array<{ id: string, summary: string }>} */ (sess.hypotheses || []);
    lines.push(
      'Session ' +
        String(sess.sessionId) +
        ' (' +
        String(sess.cameraName) +
        ' [cam_' +
        String(sess.cameraId) +
        '], mode=' +
        String(sess.mode) +
        ', span=' +
        String(sess.durationMs) +
        ' ms):'
    );
    lines.push(
      '  [1] sourcePts    pkts=' +
        String(clocks.sourcePts.packetsIn) +
        ' (key=' +
        String(clocks.sourcePts.keyframesIn) +
        ') | outSpan=' +
        String(clocks.sourcePts.outTimeSpanMs) +
        ' ms | maxPtsStep=' +
        String(clocks.sourcePts.maxPtsPerFrameMs) +
        ' ms | decDrops=' +
        String(clocks.sourcePts.decoderDropFrames)
    );
    lines.push(
      '  [2] decodeMono   frames=' +
        String(clocks.decodeMono.framesOut) +
        ' | span=' +
        String(clocks.decodeMono.spanMs) +
        ' ms | maxGap=' +
        String(clocks.decodeMono.maxGapMs) +
        ' ms | burst=' +
        String(clocks.decodeMono.burstFrames) +
        ' | queueDrops=' +
        String(clocks.decodeMono.liveQueueDrops)
    );
    lines.push(
      '  [3] encWriteMono writes=' +
        String(clocks.encWriteMono.writes) +
        ' (hashes=' +
        String(clocks.encWriteMono.distinctHashes) +
        ') | maxFreeze=' +
        String(clocks.encWriteMono.maxFreezeMs) +
        ' ms | ffWrites=' +
        String(clocks.encWriteMono.fastForwardWrites) +
        ' | drains=' +
        String(clocks.encWriteMono.drainStalls)
    );
    lines.push(
      '  [4] audioMedia   ticks=' +
        String(clocks.audioMedia.ticks) +
        ' | mediaSpan=' +
        String(clocks.audioMedia.audioMediaSpanMs) +
        ' ms | maxAbsDrift=' +
        String(clocks.audioMedia.maxAbsDriftMs) +
        ' ms'
    );
    lines.push(
      '  [5] encMuxOut    frames=' +
        String(clocks.encMuxOutTime.muxFrames) +
        ' | outSpan=' +
        String(clocks.encMuxOutTime.outTimeSpanMs) +
        ' ms | dup=' +
        String(clocks.encMuxOutTime.dupFrames) +
        ' | drop=' +
        String(clocks.encMuxOutTime.dropFrames) +
        ' | maxQ=' +
        String(clocks.encMuxOutTime.maxQuantizer)
    );
    if (hyps.length === 0) {
      lines.push('  Attribution: clean (no H1..H6 anomalies)');
    } else {
      for (const h of hyps) {
        lines.push('  Attribution [' + h.id + ']: ' + h.summary);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Builds a strict Zero-PII `schema: 1` `cam_0` replay envelope from one session bucket.
 *
 * @param {{
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   startMonoMs: number,
 *   endMonoMs: number,
 *   records: ParsedTraceRecord[],
 * }} bucket - Selected session bucket.
 * @returns {ReplayEnvelope}
 */
function buildReplayEnvelopeFromBucket(bucket) {
  const originMonoMs = bucket.startMonoMs;
  const p2pVideo = bucket.records.filter(
    (r) => r.eventId === TRACE_EVENTS.P2P_VIDEO_PKT && (r.flags & TRACE_FLAGS.DROPPED) === 0
  );
  const decFrames = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.DEC_FRAME_OUT);
  const p2pAudio = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.P2P_AUDIO_PKT);

  let dominantFps = DEFAULT_FPS;
  for (const pkt of p2pVideo) {
    if (pkt.v2 > 0) {
      dominantFps = pkt.v2;
      break;
    }
  }

  /** @type {Array<{ atUs: number, bytes: number, key: boolean, fps: number }>} */
  const videoPackets = [];
  if (p2pVideo.length > 0) {
    for (const pkt of p2pVideo) {
      videoPackets.push({
        atUs: Math.max(0, Math.round((pkt.monoMs - originMonoMs) * US_PER_MS)),
        bytes: Math.max(0, pkt.v0),
        key: (pkt.flags & TRACE_FLAGS.KEYFRAME) !== 0,
        fps: pkt.v2 > 0 ? pkt.v2 : dominantFps,
      });
    }
  } else {
    for (let i = 0; i < decFrames.length; i++) {
      const isKey = i % SYNTHETIC_KEYFRAME_STRIDE === 0;
      videoPackets.push({
        atUs: Math.max(0, Math.round((decFrames[i].monoMs - originMonoMs) * US_PER_MS)),
        bytes: isKey ? SYNTHETIC_KEYFRAME_BYTES : SYNTHETIC_PFRAME_BYTES,
        key: isKey,
        fps: dominantFps,
      });
    }
  }

  /** @type {Array<{ atUs: number, bytes: number }>} */
  const audioPackets = p2pAudio.map((pkt) => ({
    atUs: Math.max(0, Math.round((pkt.monoMs - originMonoMs) * US_PER_MS)),
    bytes: Math.max(0, pkt.v0),
  }));

  /** @type {Array<{ atUs: number, kind: string, durationUs: number }>} */
  const probes = [];
  for (const rec of bucket.records) {
    const atUs = Math.max(0, Math.round((rec.monoMs - originMonoMs) * US_PER_MS));
    if (rec.eventId === TRACE_EVENTS.HTTP_SERVER_REQ) {
      const kind = Object.hasOwn(ROUTE_PROBE_KINDS, rec.v0) ? ROUTE_PROBE_KINDS[rec.v0] : 'http_other';
      probes.push({atUs, kind, durationUs: Math.max(0, rec.v1)});
    } else if (rec.eventId === TRACE_EVENTS.HTTP_CLIENT_REQ) {
      const kind = Object.hasOwn(CLIENT_PROBE_KINDS, rec.v0) ? CLIENT_PROBE_KINDS[rec.v0] : 'http_client_other';
      probes.push({atUs, kind, durationUs: Math.max(0, rec.v1)});
    } else if (rec.eventId === TRACE_EVENTS.V8_GC) {
      probes.push({atUs, kind: 'v8_gc', durationUs: Math.max(0, rec.v0)});
    } else if (rec.eventId === TRACE_EVENTS.WS_MSG_IN) {
      if (rec.v2 !== WS_KIND_VIDEO_DATA && rec.v2 !== WS_KIND_AUDIO_DATA) {
        probes.push({atUs, kind: 'ws_parse', durationUs: Math.max(0, rec.v1)});
      }
    } else if (rec.eventId === TRACE_EVENTS.WS_RPC) {
      probes.push({atUs, kind: 'ws_rpc', durationUs: Math.max(0, rec.v1)});
    }
  }

  return {
    schema: REPLAY_SCHEMA_VERSION,
    camera: ANONYMIZED_CAMERA_ID,
    mode: bucket.mode,
    fps: dominantFps,
    durationMs: Math.max(0, Math.round(bucket.endMonoMs - bucket.startMonoMs)),
    videoPackets,
    audioPackets,
    probes,
  };
}

/**
 * Loads and validates a `schema: 1` JSON replay envelope or extracts the first session from an `.ebtr` path/dir.
 *
 * @param {string} profilePath - Path to an extracted `.json` fixture, `.ebtr` file, or trace directory.
 * @returns {ReplayEnvelope}
 */
function loadReplayEnvelope(profilePath) {
  const resolved = path.resolve(profilePath);
  if (!fs.existsSync(resolved)) {
    throw new Error('Replay profile not found: ' + profilePath);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory() && resolved.toLowerCase().endsWith('.json')) {
    const raw = asPlainObject(JSON.parse(fs.readFileSync(resolved, 'utf8')));
    if (!raw || raw.schema !== REPLAY_SCHEMA_VERSION || !Array.isArray(raw.videoPackets)) {
      throw new Error('Invalid replay fixture JSON (expected schema: 1 and videoPackets[]): ' + profilePath);
    }
    const rawMode = raw.mode === 'backfill' || raw.mode === 'rtsp' ? raw.mode : 'p2p';
    const fps = typeof raw.fps === 'number' && raw.fps > 0 ? Math.round(raw.fps) : DEFAULT_FPS;
    const videoPackets = raw.videoPackets.map((item) => {
      const obj = asPlainObject(item) || {};
      return {
        atUs: Math.max(0, Math.round(Number(obj.atUs) || 0)),
        bytes: Math.max(0, Math.round(Number(obj.bytes) || 0)),
        key: Boolean(obj.key),
        fps: typeof obj.fps === 'number' && obj.fps > 0 ? Math.round(obj.fps) : fps,
      };
    });
    const audioPackets = Array.isArray(raw.audioPackets)
      ? raw.audioPackets.map((item) => {
          const obj = asPlainObject(item) || {};
          return {
            atUs: Math.max(0, Math.round(Number(obj.atUs) || 0)),
            bytes: Math.max(0, Math.round(Number(obj.bytes) || 0)),
          };
        })
      : [];
    const probes = Array.isArray(raw.probes)
      ? raw.probes.map((item) => {
          const obj = asPlainObject(item) || {};
          return {
            atUs: Math.max(0, Math.round(Number(obj.atUs) || 0)),
            kind: typeof obj.kind === 'string' && obj.kind ? obj.kind : 'http_other',
            durationUs: Math.max(0, Math.round(Number(obj.durationUs) || 0)),
          };
        })
      : [];
    return {
      schema: REPLAY_SCHEMA_VERSION,
      camera: ANONYMIZED_CAMERA_ID,
      mode: rawMode,
      fps,
      durationMs: typeof raw.durationMs === 'number' ? Math.max(0, Math.round(raw.durationMs)) : 0,
      videoPackets,
      audioPackets,
      probes,
    };
  }

  const dataset = loadTraceDataset(resolved);
  const buckets = collectSessionBuckets(dataset.records, dataset.camerasById);
  if (buckets.length === 0) {
    throw new Error('No camera sessions found in trace: ' + profilePath);
  }
  return buildReplayEnvelopeFromBucket(buckets[0]);
}

/**
 * Prints CLI usage instructions to `stream`.
 *
 * @param {NodeJS.WriteStream} stream - Output stream.
 */
function printUsage(stream) {
  stream.write(
    [
      'Usage:',
      '  trace-tool.js inspect <path-or-dir> [--cam <name|id>] [--session <id>] [--json]',
      '  trace-tool.js extract <path-or-dir> --session <id> [--cam <name|id>] [--out <file.json>]',
      '',
    ].join('\n')
  );
}

/**
 * Executes the `trace-tool.js` CLI and returns an exit code.
 *
 * @param {readonly string[]} argv - Arguments after script filename.
 * @returns {number}
 */
function runCli(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    printUsage(process.stdout);
    return argv.length === 0 ? EXIT_USAGE : 0;
  }

  const subcommand = argv[0];
  if (subcommand !== 'inspect' && subcommand !== 'extract') {
    process.stderr.write('Unknown subcommand: ' + subcommand + '\n');
    printUsage(process.stderr);
    return EXIT_USAGE;
  }

  let targetPath = '';
  let camFilter = '';
  /** @type {number|null} */
  let sessionFilter = null;
  let outPath = '';
  let jsonOutput = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cam') {
      camFilter = argv[++i] || '';
      if (!camFilter) {
        process.stderr.write('Missing value for --cam\n');
        return EXIT_USAGE;
      }
    } else if (arg === '--session') {
      const rawSess = argv[++i] || '';
      const parsedSess = Number(rawSess);
      if (!rawSess || !Number.isInteger(parsedSess) || parsedSess <= 0) {
        process.stderr.write('Invalid --session <id> (expected positive integer): ' + rawSess + '\n');
        return EXIT_USAGE;
      }
      sessionFilter = parsedSess;
    } else if (arg === '--out') {
      outPath = argv[++i] || '';
      if (!outPath) {
        process.stderr.write('Missing value for --out\n');
        return EXIT_USAGE;
      }
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '-h' || arg === '--help') {
      printUsage(process.stdout);
      return 0;
    } else if (!arg.startsWith('-') && !targetPath) {
      targetPath = arg;
    } else {
      process.stderr.write('Unexpected argument: ' + arg + '\n');
      printUsage(process.stderr);
      return EXIT_USAGE;
    }
  }

  if (!targetPath) {
    process.stderr.write('Missing <path-or-dir> argument\n');
    printUsage(process.stderr);
    return EXIT_USAGE;
  }

  if (subcommand === 'extract' && sessionFilter === null) {
    process.stderr.write('extract requires --session <id>\n');
    printUsage(process.stderr);
    return EXIT_USAGE;
  }

  const dataset = loadTraceDataset(targetPath);
  const allBuckets = collectSessionBuckets(dataset.records, dataset.camerasById);
  const matchedBuckets = allBuckets.filter(
    (b) =>
      matchesCamFilter(b.camId, dataset.camerasById, camFilter) &&
      (sessionFilter === null || b.sessionId === sessionFilter)
  );

  if (subcommand === 'inspect') {
    const firstHeader = dataset.segments[0] ? dataset.segments[0].header : {};
    const clockSyncs = dataset.records
      .filter((r) => r.eventId === TRACE_EVENTS.CLOCK_SYNC)
      .map((r) => unpackClockSyncRecord(r));
    const anomalies = dataset.records.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;
    const report = {
      segments: dataset.segments.length,
      mode: typeof firstHeader.mode === 'string' ? firstHeader.mode : 'adaptive',
      redact: typeof firstHeader.redact === 'string' ? firstHeader.redact : 'default',
      totalRecords: dataset.records.length,
      anomalies,
      clockSyncCount: clockSyncs.length,
      cameras: [...dataset.camerasById.values()].map((c) => ({
        id: c.id,
        name: c.name,
        mode: c.mode || null,
      })),
      sessions: matchedBuckets.map(analyzeSessionBucket),
    };
    if (jsonOutput) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write(formatInspectText(report));
    }
    return 0;
  }

  if (matchedBuckets.length === 0) {
    process.stderr.write(
      'Session ' + String(sessionFilter) + (camFilter ? ' for --cam ' + camFilter : '') + ' not found in trace\n'
    );
    return EXIT_ERROR;
  }

  const preferred =
    matchedBuckets.find((b) => b.records.some((r) => r.eventId === TRACE_EVENTS.P2P_VIDEO_PKT)) || matchedBuckets[0];
  const envelope = buildReplayEnvelopeFromBucket(preferred);
  const serialized = JSON.stringify(envelope, null, 2) + '\n';
  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), {recursive: true});
    fs.writeFileSync(resolvedOut, serialized, 'utf8');
  } else {
    process.stdout.write(serialized);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n');
    process.exitCode = EXIT_ERROR;
  }
}

module.exports = {
  loadReplayEnvelope,
};
