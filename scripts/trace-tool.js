// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Offline .ebtr binary flight-recorder analyzer and strict Zero-PII replay fixture extractor:
 *   - inspect <path-or-dir> [--cam <name|id>] [--session <id>] [--json]
 *   - extract <path-or-dir> [--session <id>] [--cam <name|id>] [--out <file.json|->]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  TRACE_EVENTS,
  TRACE_FLAGS,
  SCENE_TAGS,
  HTTP_TRACE_ROUTES,
  HTTP_CLIENT_TARGETS,
  unpackRuntime1sRecord,
  unpackClockSyncRecord,
} = require('../src/infra/trace');
const {
  ARCHIVED_RUN_DIR_REGEX,
  compareArchivedRunNames,
  formatTraceWallTimestamp,
} = require('../src/infra/trace/storage');
const {
  FSM_KINDS,
  SESSION_STATES,
  SESSION_STATE_CODES,
  BACKFILL_STATE_CODES,
  FRIGATE_EVENT_STATE_CODES,
  DECODER_STATE_CODES,
  unpackFsmTransitionRecord,
} = require('../src/domain/camera/states');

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
const BYTES_PER_KB = 1024;
const TENTHS_DIVISOR = 10;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;
const BYTE_SHIFT_8 = 8;
const WORD_SHIFT_16 = 16;
const REPLAY_SCHEMA_VERSION = 1;
const ANONYMIZED_CAMERA_ID = 'cam_0';
const ANONYMIZED_CAMERA_REGEX = /^cam_\d+$/;
const DEFAULT_EXTRACT_OUT_REL = path.join('.tmp', 'replay.json');
const STDOUT_PATH_TOKEN = '-';
const MAX_BOUNDED_PRIMARY_DURATION_MS = 180000;

const DEC_MODE_P2P = 1;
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
const STATIC_SOURCE_QUEUE_LAG_MS = 3500;
const DEC_PTS_JUMP_PER_FRAME_MS = 160;
const DEC_PTS_SINGLE_JUMP_MS = 750;
const AUDIO_DRIFT_THRESHOLD_MS = 100;
const PAUSE_CONTENTION_US = 20000;
const PAUSE_NEAR_WRITE_GAP_MS = 250;
const LOOP_STALL_CONTENTION_US = 50000;
const DRAIN_STALL_CONTENTION_US = 50000;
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
  TRACE_EVENTS.LIVE_QUEUE_BUF,
  TRACE_EVENTS.BF_FRAME_COMMIT,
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
  [HTTP_TRACE_ROUTES.MASKS]: 'http_masks',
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

/** @type {Readonly<Record<number, string>>} */
const FSM_KIND_NAMES = Object.freeze({
  [FSM_KINDS.SESSION]: 'session',
  [FSM_KINDS.BACKFILL]: 'backfill',
  [FSM_KINDS.FRIGATE_EVENT]: 'frigate_event',
  [FSM_KINDS.DECODER]: 'decoder',
});

/**
 * Inverts a `{ stateName: numericCode }` lookup table into `{ numericCode: stateName }`.
 *
 * @param {Readonly<Record<string, number>>} codeMap - Forward state code map.
 * @returns {Readonly<Record<number, string>>}
 */
function invertStateCodeMap(codeMap) {
  /** @type {Record<number, string>} */
  const out = {};
  for (const [name, code] of Object.entries(codeMap)) {
    out[code] = name;
  }
  return Object.freeze(out);
}

/** @type {Readonly<Record<number, Readonly<Record<number, string>>>>} */
const STATE_NAMES_BY_FSM_KIND = Object.freeze({
  [FSM_KINDS.SESSION]: invertStateCodeMap(SESSION_STATE_CODES),
  [FSM_KINDS.BACKFILL]: invertStateCodeMap(BACKFILL_STATE_CODES),
  [FSM_KINDS.FRIGATE_EVENT]: invertStateCodeMap(FRIGATE_EVENT_STATE_CODES),
  [FSM_KINDS.DECODER]: invertStateCodeMap(DECODER_STATE_CODES),
});

/**
 * @typedef {{
 *   atUs: number,
 *   ts: string|null,
 *   fsm: string,
 *   from: string,
 *   to: string,
 *   accepted: boolean,
 * }} FsmTransitionStep
 */

/**
 * @typedef {{
 *   monoMs: number,
 *   wallMs: number,
 * }} ClockAnchor
 */

/**
 * @typedef {{
 *   schema: number,
 *   camera: string,
 *   sessionId?: number,
 *   configuredMode?: string|null,
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   fps: number,
 *   durationMs: number,
 *   leadInMs?: number,
 *   startWallMs?: number|null,
 *   endWallMs?: number|null,
 *   startedAt?: string|null,
 *   endedAt?: string|null,
 *   firstMediaAt?: string|null,
 *   hasNativeP2pPackets?: boolean,
 *   fsmTransitions?: FsmTransitionStep[],
 *   clocks?: unknown,
 *   hypotheses?: Array<{ id: string, summary: string }>,
 *   videoPackets: Array<{ atUs: number, bytes: number, key: boolean, fps: number }>,
 *   audioPackets: Array<{ atUs: number, bytes: number }>,
 *   probes: Array<{ atUs: number, ts?: string|null, kind: string, durationUs: number }>,
 *   summary?: Record<string, unknown>,
 *   sessions?: ReplayEnvelope[],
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
 * Builds sorted `(monoMs, wallMs)` anchors from `CLOCK_SYNC` records with `.ebtr` segment header fallback.
 *
 * @param {readonly ParsedSegment[]} segments - Loaded segments.
 * @param {readonly ParsedTraceRecord[]} records - Chronological records.
 * @returns {ClockAnchor[]}
 */
function buildClockAnchors(segments, records) {
  /** @type {ClockAnchor[]} */
  const anchors = [];
  for (const rec of records) {
    if (rec.eventId === TRACE_EVENTS.CLOCK_SYNC) {
      const wallMs = unpackClockSyncRecord(rec);
      if (Number.isFinite(rec.monoMs) && Number.isFinite(wallMs) && wallMs > 0) {
        anchors.push({monoMs: rec.monoMs, wallMs});
      }
    }
  }
  if (anchors.length === 0) {
    for (const seg of segments) {
      const wallMs = seg.header.epochWallMs;
      const perfMs = seg.header.epochPerfMs;
      if (typeof wallMs === 'number' && wallMs > 0 && typeof perfMs === 'number' && Number.isFinite(perfMs)) {
        anchors.push({monoMs: perfMs, wallMs});
      }
    }
  }
  anchors.sort((a, b) => a.monoMs - b.monoMs);
  return anchors;
}

/**
 * Maps a `performance.now()` monotonic timestamp to epoch milliseconds using piecewise-linear `CLOCK_SYNC` anchors.
 *
 * @param {number} monoMs - Monotonic timestamp in milliseconds.
 * @param {readonly ClockAnchor[]} anchors - Sorted clock anchors.
 * @returns {number|null}
 */
function resolveMonoWallMs(monoMs, anchors) {
  if (anchors.length === 0 || !Number.isFinite(monoMs)) {
    return null;
  }
  const first = anchors[0];
  if (monoMs <= first.monoMs) {
    return Math.round(first.wallMs + (monoMs - first.monoMs));
  }
  const last = anchors[anchors.length - 1];
  if (monoMs >= last.monoMs) {
    return Math.round(last.wallMs + (monoMs - last.monoMs));
  }
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (anchors[mid].monoMs <= monoMs) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const spanMono = anchors[hi].monoMs - anchors[lo].monoMs;
  if (spanMono <= 0) {
    return Math.round(anchors[lo].wallMs);
  }
  const ratio = (monoMs - anchors[lo].monoMs) / spanMono;
  return Math.round(anchors[lo].wallMs + ratio * (anchors[hi].wallMs - anchors[lo].wallMs));
}

/**
 * Maps a monotonic timestamp to a local `'YYYY-MM-DD HH:MM:SS.mmm'` string (`null` if no clock anchor exists).
 *
 * @param {number} monoMs - Monotonic timestamp in milliseconds.
 * @param {readonly ClockAnchor[]} anchors - Sorted clock anchors.
 * @returns {string|null}
 */
function resolveMonoTimestamp(monoMs, anchors) {
  const wallMs = resolveMonoWallMs(monoMs, anchors);
  return wallMs !== null ? formatTraceWallTimestamp(wallMs) : null;
}

/**
 * Loads and chronologically merges `.ebtr` segment(s) from a file or directory path.
 *
 * @param {string} targetPath - File or directory path.
 * @returns {{
 *   segments: ParsedSegment[],
 *   camerasById: Map<number, CameraHeaderEntry>,
 *   records: ParsedTraceRecord[],
 *   archivedRuns: string[],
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
  /** @type {string[]} */
  let archivedRuns = [];
  if (stat.isDirectory()) {
    const dirEntries = fs.readdirSync(resolved);
    archivedRuns = dirEntries
      .filter((name) => ARCHIVED_RUN_DIR_REGEX.test(name) && fs.statSync(path.join(resolved, name)).isDirectory())
      .sort(compareArchivedRunNames);
    ebtrFiles = dirEntries
      .filter((name) => name.endsWith(EBTR_EXT))
      .sort()
      .map((name) => path.join(resolved, name));
    if (ebtrFiles.length === 0 && archivedRuns.length > 0) {
      const latestArchiveDir = path.join(resolved, archivedRuns[archivedRuns.length - 1]);
      ebtrFiles = fs
        .readdirSync(latestArchiveDir)
        .filter((name) => name.endsWith(EBTR_EXT))
        .sort()
        .map((name) => path.join(latestArchiveDir, name));
    }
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
  return {segments, camerasById, records, archivedRuns};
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
  const handshakingBackfillCode = SESSION_STATE_CODES[SESSION_STATES.HANDSHAKING_BACKFILL];
  const playingBackfillCode = SESSION_STATE_CODES[SESSION_STATES.PLAYING_BACKFILL];
  const drainingBackfillCode = SESSION_STATE_CODES[SESSION_STATES.DRAINING_BACKFILL_TAIL];
  const wakingRtspCode = SESSION_STATE_CODES[SESSION_STATES.WAKING_RTSP];
  const wakingP2pCode = SESSION_STATE_CODES[SESSION_STATES.WAKING_P2P];

  for (const rec of sessionRecords) {
    if (rec.eventId === TRACE_EVENTS.FSM_TRANSITION) {
      const fsm = unpackFsmTransitionRecord(rec);
      if (fsm.fsmKind === FSM_KINDS.SESSION && fsm.accepted) {
        if (
          fsm.nextCode === handshakingBackfillCode ||
          fsm.nextCode === playingBackfillCode ||
          fsm.nextCode === drainingBackfillCode
        ) {
          return 'backfill';
        }
        if (fsm.nextCode === wakingRtspCode) {
          return 'rtsp';
        }
        if (fsm.nextCode === wakingP2pCode) {
          return 'p2p';
        }
      }
    }
    if (rec.eventId === TRACE_EVENTS.BF_FRAME_COMMIT) {
      return 'backfill';
    }
    if (rec.eventId === TRACE_EVENTS.DEC_SPAWN || rec.eventId === TRACE_EVENTS.DEC_EXIT) {
      if (rec.v0 === DEC_MODE_P2P) return 'p2p';
      if (rec.v0 === DEC_MODE_BACKFILL) return 'backfill';
      if (rec.v0 === DEC_MODE_RTSP) return 'rtsp';
    }
    if (rec.eventId === TRACE_EVENTS.DEC_FRAME_OUT || rec.eventId === TRACE_EVENTS.DEC_PROGRESS) {
      if (rec.v3 === DEC_MODE_P2P) return 'p2p';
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
 * Caps each bucket's active capture window at its terminal `SESSION -> IDLE | COOLDOWN` transition so delayed
 * `SIGKILL` `DEC_EXIT` tails never sweep post-end idle frames, encoder progress, or probes into ended sessions.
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
  const idleCode = SESSION_STATE_CODES[SESSION_STATES.IDLE];
  const cooldownCode = SESSION_STATE_CODES[SESSION_STATES.COOLDOWN];

  /**
   * @type {Map<string, {
   *   camId: number,
   *   sessionId: number,
   *   startMonoMs: number,
   *   endMonoMs: number,
   *   terminalMonoMs: number|null,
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
        terminalMonoMs: null,
        records: [],
      };
      byKey.set(key, bucket);
    }
    if (rec.monoMs < bucket.startMonoMs) bucket.startMonoMs = rec.monoMs;
    if (rec.monoMs > bucket.endMonoMs) bucket.endMonoMs = rec.monoMs;
    if (rec.eventId === TRACE_EVENTS.FSM_TRANSITION) {
      const fsm = unpackFsmTransitionRecord(rec);
      const isTerminal =
        fsm.fsmKind === FSM_KINDS.SESSION &&
        fsm.accepted &&
        fsm.prevCode !== fsm.nextCode &&
        (fsm.nextCode === idleCode || fsm.nextCode === cooldownCode);
      if (isTerminal && (bucket.terminalMonoMs === null || rec.monoMs < bucket.terminalMonoMs)) {
        bucket.terminalMonoMs = rec.monoMs;
      }
    }
    bucket.records.push(rec);
  }

  for (const bucket of byKey.values()) {
    if (bucket.terminalMonoMs !== null && bucket.terminalMonoMs >= bucket.startMonoMs) {
      bucket.endMonoMs = bucket.terminalMonoMs;
    }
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
 * Sums monotonic per-spawn deltas for a cumulative counter stream, resetting the baseline on `spawnEventId` or
 * counter wrap/reset and returning `0` whenever a spawn has `<= 1` sample.
 *
 * @param {readonly ParsedTraceRecord[]} records - Chronological session records.
 * @param {number} sampleEventId - Event ID carrying the cumulative counter.
 * @param {number} spawnEventId - Event ID marking a child process respawn.
 * @param {(rec: ParsedTraceRecord) => number} getValue - Counter field extractor.
 * @returns {number}
 */
function sumMonotonicSpawnDeltas(records, sampleEventId, spawnEventId, getValue) {
  let total = 0;
  /** @type {number|null} */
  let prev = null;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.eventId === spawnEventId) {
      prev = null;
      continue;
    }
    if (rec.eventId !== sampleEventId) {
      continue;
    }
    const val = getValue(rec);
    if (prev !== null && val >= prev) {
      total += val - prev;
    }
    prev = val;
  }
  return total;
}

/**
 * Returns true when an `ENC_STDIN_WRITE` record represents live video (`RAW_LIVE`, `LIVE_CARD`, or untagged `UNKNOWN`)
 * rather than a static status card (`CARD_*`) or `SNAPSHOT_FALLBACK`.
 *
 * @param {ParsedTraceRecord} rec - `ENC_STDIN_WRITE` trace record.
 * @returns {boolean}
 */
function isLiveVideoSceneWrite(rec) {
  return (rec.v2 & BYTE_MASK) < SCENE_TAGS.SNAPSHOT_FALLBACK;
}

/**
 * Returns true when a repeated `ENC_STDIN_WRITE` hash run is backed by at least `repeatCount` continuous
 * `DEC_FRAME_OUT` frames with matching `frameHash32` within `[runStartMono - STATIC_SOURCE_QUEUE_LAG_MS, runEndMono]`
 * (accounting for up to 3s of live FIFO queue transit lag, while still flagging real freezes where one decoded frame
 * is repeated across multiple writes or separated by `>= 250 ms` decoder gaps).
 *
 * @param {readonly ParsedTraceRecord[]} decFrames - Chronological `DEC_FRAME_OUT` records.
 * @param {number} frameHash32 - Repeated 32-bit frame hash.
 * @param {number} repeatCount - Number of consecutive identical encoder writes in this run.
 * @param {number} runStartMono - Monotonic start of the identical-hash write run.
 * @param {number} runEndMono - Monotonic end of the identical-hash write run.
 * @returns {boolean}
 */
function isStaticSourceHashRun(decFrames, frameHash32, repeatCount, runStartMono, runEndMono) {
  const lookbackStart = runStartMono - STATIC_SOURCE_QUEUE_LAG_MS;
  let bestContiguous = 0;
  let curContiguous = 0;
  let prevMono = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < decFrames.length; i++) {
    const d = decFrames[i];
    if (d.monoMs < lookbackStart) {
      continue;
    }
    if (d.monoMs > runEndMono) {
      break;
    }
    if (d.v0 !== frameHash32) {
      continue;
    }
    if (curContiguous > 0 && d.monoMs - prevMono < DEC_GAP_ALERT_MS) {
      curContiguous += 1;
    } else {
      curContiguous = 1;
    }
    if (curContiguous > bestContiguous) {
      bestContiguous = curContiguous;
    }
    prevMono = d.monoMs;
  }
  return bestContiguous >= repeatCount;
}

/**
 * Returns true when `monoMs` lies within `PAUSE_NEAR_WRITE_GAP_MS` (`250 ms`) of any `> 250 ms` encoder write gap.
 *
 * @param {number} monoMs - Pause event monotonic timestamp.
 * @param {ReadonlyArray<{ startMs: number, endMs: number }>} writeGaps - Recorded `> 250 ms` write gap intervals.
 * @returns {boolean}
 */
function isNearWriteGap(monoMs, writeGaps) {
  for (let i = 0; i < writeGaps.length; i++) {
    if (
      monoMs >= writeGaps[i].startMs - PAUSE_NEAR_WRITE_GAP_MS &&
      monoMs <= writeGaps[i].endMs + PAUSE_NEAR_WRITE_GAP_MS
    ) {
      return true;
    }
  }
  return false;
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
 * @param {readonly ClockAnchor[]} [clockAnchors=[]] - Optional sorted wallclock anchors.
 * @returns {Record<string, unknown>}
 */
function analyzeSessionBucket(bucket, clockAnchors = []) {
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
  const httpClientReqs = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.HTTP_CLIENT_REQ);
  const gcEvents = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.V8_GC);
  const wsInEvents = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.WS_MSG_IN);
  const go2rtcObs = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.GO2RTC_STREAM_OBS);
  const runtime1s = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.RUNTIME_1S);
  const videoTicks = bucket.records.filter((r) => r.eventId === TRACE_EVENTS.TICK_VIDEO);

  // Clock 1: source PTS / decoder progress + P2P packet ingest (summed per decoder spawn).
  const droppedPackets = videoPkts.filter((r) => (r.flags & TRACE_FLAGS.DROPPED) !== 0).length;
  const keyframesIn = videoPkts.filter((r) => (r.flags & TRACE_FLAGS.KEYFRAME) !== 0).length;
  const decOutSpanMs = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.DEC_PROGRESS,
    TRACE_EVENTS.DEC_SPAWN,
    (r) => r.v1
  );
  const decoderDropFrames = decProgress.reduce((mx, r) => Math.max(mx, r.v2), 0);
  let maxPtsPerFrameMs = 0;
  let ptsJumpCount = 0;
  /** @type {ParsedTraceRecord|null} */
  let prevDecProg = null;
  for (let i = 0; i < bucket.records.length; i++) {
    const rec = bucket.records[i];
    if (rec.eventId === TRACE_EVENTS.DEC_SPAWN) {
      prevDecProg = null;
      continue;
    }
    if (rec.eventId !== TRACE_EVENTS.DEC_PROGRESS) {
      continue;
    }
    if (prevDecProg !== null && rec.v0 >= prevDecProg.v0 && rec.v1 >= prevDecProg.v1) {
      const deltaOutMs = rec.v1 - prevDecProg.v1;
      const deltaFrames = rec.v0 - prevDecProg.v0;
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
    prevDecProg = rec;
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

  // Clock 3: encoder stdin writes, live freeze hash runs (excluding CARD_*/SNAPSHOT_FALLBACK and static source scenes),
  // and < 30ms fast-forward write runs.
  const distinctHashes = new Set(encWrites.map((r) => r.v0)).size;
  const encWriteSpanMs =
    encWrites.length >= 2 ? roundOneDecimal(encWrites[encWrites.length - 1].monoMs - encWrites[0].monoMs) : 0;
  let freezeRuns = 0;
  let maxFreezeMs = 0;
  if (encWrites.length >= 2) {
    let runStartIdx = -1;
    for (let i = 0; i <= encWrites.length; i++) {
      const curLive = i < encWrites.length && isLiveVideoSceneWrite(encWrites[i]);
      const sameRun = runStartIdx >= 0 && curLive && encWrites[i].v0 === encWrites[runStartIdx].v0;
      if (sameRun) {
        continue;
      }
      if (runStartIdx >= 0) {
        const repeatCount = i - runStartIdx;
        if (repeatCount >= 2) {
          const endRefMono = encWrites[i - 1].monoMs;
          const spanMs = endRefMono - encWrites[runStartIdx].monoMs;
          const isStaticSource =
            spanMs > FREEZE_RUN_THRESHOLD_MS &&
            isStaticSourceHashRun(
              decFrames,
              encWrites[runStartIdx].v0,
              repeatCount,
              encWrites[runStartIdx].monoMs,
              endRefMono
            );
          if (!isStaticSource) {
            if (spanMs > maxFreezeMs) {
              maxFreezeMs = spanMs;
            }
            if (spanMs > FREEZE_RUN_THRESHOLD_MS) {
              freezeRuns += 1;
            }
          }
        }
      }
      runStartIdx = curLive ? i : -1;
    }
  }

  let fastForwardWrites = 0;
  let fastForward20msWrites = 0;
  let fastForward17msWrites = 0;
  let fastForwardRuns = 0;
  let currentFfRun = 0;
  let minWriteStepMs = 0;
  let maxWriteGapMs = 0;
  let sumMeanY = 0;
  /** @type {Array<{ startMs: number, endMs: number }>} */
  const writeGaps = [];

  for (let i = 0; i < encWrites.length; i++) {
    sumMeanY += (encWrites[i].v2 >>> BYTE_SHIFT_8) & BYTE_MASK;
    const stepMs =
      encWrites[i].v1 > 0 ? encWrites[i].v1 / US_PER_MS : i > 0 ? encWrites[i].monoMs - encWrites[i - 1].monoMs : 0;
    if (stepMs <= 0) {
      continue;
    }
    if (minWriteStepMs === 0 || stepMs < minWriteStepMs) minWriteStepMs = stepMs;
    if (stepMs > maxWriteGapMs) maxWriteGapMs = stepMs;
    if (stepMs > FREEZE_RUN_THRESHOLD_MS) {
      const gapEndMs = encWrites[i].monoMs;
      const gapStartMs = i > 0 ? encWrites[i - 1].monoMs : gapEndMs - stepMs;
      writeGaps.push({startMs: gapStartMs, endMs: gapEndMs});
    }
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

  const backpressuredSkips = encSkips.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length;
  const backpressuredWrites =
    encWrites.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length + backpressuredSkips;
  const stalledDrains = encDrains.filter(
    (r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0 || r.v0 >= DRAIN_STALL_CONTENTION_US
  ).length;
  const maxDrainBlockedMs = encDrains.reduce((mx, r) => Math.max(mx, r.v0 / US_PER_MS), 0);

  // Clock 4: 64ms PCM audio media vs wallclock drift (summed per encoder spawn, 0 span on <= 1 sample).
  const audioMediaSpanMs = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.AUDIO_TICK_OUT,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => r.v0
  );
  const audioWallSpanMs = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.AUDIO_TICK_OUT,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => r.v1
  );
  const sessionAudioDriftMs = audioMediaSpanMs - audioWallSpanMs;
  let maxAbsAudioDriftMs = Math.abs(sessionAudioDriftMs);
  /** @type {number|null} */
  let spawnBaseDriftMs = null;
  /** @type {number|null} */
  let prevAudioMediaMs = null;
  for (let i = 0; i < bucket.records.length; i++) {
    const rec = bucket.records[i];
    if (rec.eventId === TRACE_EVENTS.ENC_SPAWN) {
      spawnBaseDriftMs = null;
      prevAudioMediaMs = null;
      continue;
    }
    if (rec.eventId !== TRACE_EVENTS.AUDIO_TICK_OUT) {
      continue;
    }
    if (prevAudioMediaMs === null || rec.v0 < prevAudioMediaMs) {
      spawnBaseDriftMs = rec.v2;
    } else if (spawnBaseDriftMs !== null) {
      const relDrift = Math.abs(rec.v2 - spawnBaseDriftMs);
      if (relDrift > maxAbsAudioDriftMs) {
        maxAbsAudioDriftMs = relDrift;
      }
    }
    prevAudioMediaMs = rec.v0;
  }
  const backpressuredAudioTicks = audioTicks.filter((r) => (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0).length;

  // Clock 5: encoder mux progress (`out_time_us`, summed per encoder spawn, 0 span on <= 1 sample).
  const encMuxFrames = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.ENC_PROGRESS,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => r.v0
  );
  const encOutTimeSpanMs = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.ENC_PROGRESS,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => r.v1
  );
  const encDupFrames = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.ENC_PROGRESS,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => ((r.corrId >>> 0) >>> WORD_SHIFT_16) & UINT16_MASK
  );
  const encDropFrames = sumMonotonicSpawnDeltas(
    bucket.records,
    TRACE_EVENTS.ENC_PROGRESS,
    TRACE_EVENTS.ENC_SPAWN,
    (r) => (r.corrId >>> 0) & UINT16_MASK
  );
  const maxQuantizer = encProgress.reduce((mx, r) => Math.max(mx, roundOneDecimal(r.v3 / TENTHS_DIVISOR)), 0);
  const encStderrAnomalies = encStderr.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;

  // Probe & contention metrics.
  const statusScrapes = httpReqs.filter((r) => r.v0 === HTTP_TRACE_ROUTES.STATUS).length;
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
    bucket.mode !== 'backfill' &&
    (freezeRuns > 0 ||
      fastForward20msWrites >= MIN_FAST_FORWARD_RUN ||
      (maxDecGapMs > DEC_GAP_ALERT_MS && burstFrames > 0))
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

  if (bucket.mode === 'backfill' && (fastForward17msWrites >= MIN_FAST_FORWARD_RUN || fastForwardRuns > 0)) {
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

  const hasPauseNearWriteGap =
    writeGaps.length > 0 &&
    (gcEvents.some((r) => r.v0 >= PAUSE_CONTENTION_US && isNearWriteGap(r.monoMs, writeGaps)) ||
      httpReqs.some((r) => r.v1 >= PAUSE_CONTENTION_US && isNearWriteGap(r.monoMs, writeGaps)) ||
      httpClientReqs.some((r) => r.v1 >= PAUSE_CONTENTION_US && isNearWriteGap(r.monoMs, writeGaps)) ||
      wsInEvents.some((r) => r.v1 >= PAUSE_CONTENTION_US && isNearWriteGap(r.monoMs, writeGaps)));
  const hasEventLoopContention =
    maxLoopUs > LOOP_STALL_CONTENTION_US || maxTickJitterUs > TICK_JITTER_CONTENTION_US || hasPauseNearWriteGap;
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
    stalledDrains > 0 ||
    backpressuredSkips > 0 ||
    go2rtcConsumerChurn ||
    encStderrAnomalies > 0 ||
    maxHostCpuPct >= HOST_CPU_CONTENTION_PCT
  ) {
    hypotheses.push({
      id: 'H6',
      summary:
        'Downstream mux / go2rtc / host stall (drainStalls=' +
        stalledDrains +
        ', maxDrainMs=' +
        roundOneDecimal(maxDrainBlockedMs) +
        ', bpSkips=' +
        backpressuredSkips +
        ', go2rtcChurn=' +
        go2rtcConsumerChurn +
        ', maxHostCpuPct=' +
        maxHostCpuPct +
        ')',
    });
  }

  const startWallMs = resolveMonoWallMs(bucket.startMonoMs, clockAnchors);
  const endWallMs = resolveMonoWallMs(bucket.endMonoMs, clockAnchors);

  return {
    cameraId: bucket.camId,
    cameraName: bucket.camName,
    sessionId: bucket.sessionId,
    mode: bucket.mode,
    startWallMs,
    endWallMs,
    startedAt: startWallMs !== null ? formatTraceWallTimestamp(startWallMs) : null,
    endedAt: endWallMs !== null ? formatTraceWallTimestamp(endWallMs) : null,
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
        drainStalls: stalledDrains,
        maxDrainBlockedMs: roundOneDecimal(maxDrainBlockedMs),
        backpressuredWrites,
        backpressuredSkips,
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
  const windowLabel =
    typeof report.startedAt === 'string' && typeof report.endedAt === 'string'
      ? ' | window=' + report.startedAt + ' -> ' + report.endedAt
      : '';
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
      String(report.anomalies) +
      windowLabel
  );
  const archivedRuns = Array.isArray(report.archivedRuns) ? report.archivedRuns : [];
  if (archivedRuns.length > 0) {
    lines.push('  Archived runs (' + archivedRuns.length + '): ' + archivedRuns.join(', '));
  }
  const sessions = /** @type {Array<Record<string, unknown>>} */ (report.sessions || []);
  if (sessions.length === 0) {
    lines.push('  No matching camera sessions found.');
    return lines.join('\n') + '\n';
  }
  for (const sess of sessions) {
    const clocks = /** @type {Record<string, Record<string, unknown>>} */ (sess.clocks);
    const hyps = /** @type {Array<{ id: string, summary: string }>} */ (sess.hypotheses || []);
    const sessWindow =
      typeof sess.startedAt === 'string' && typeof sess.endedAt === 'string'
        ? sess.startedAt + ' -> ' + sess.endedAt + ', '
        : '';
    lines.push(
      'Session ' +
        String(sess.sessionId) +
        ' (' +
        String(sess.cameraName) +
        ' [cam_' +
        String(sess.cameraId) +
        '], mode=' +
        String(sess.mode) +
        ', ' +
        sessWindow +
        'span=' +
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
 * Decodes Zero-PII finite-state machine transition steps from a session bucket using enum lookup tables only.
 *
 * @param {readonly ParsedTraceRecord[]} sessionRecords - Chronological session records.
 * @param {number} originMonoMs - Session start monotonic timestamp in milliseconds.
 * @param {readonly ClockAnchor[]} [clockAnchors=[]] - Optional sorted wallclock anchors.
 * @returns {FsmTransitionStep[]}
 */
function extractZeroPiiFsmTransitions(sessionRecords, originMonoMs, clockAnchors = []) {
  /** @type {FsmTransitionStep[]} */
  const transitions = [];
  for (const rec of sessionRecords) {
    if (rec.eventId !== TRACE_EVENTS.FSM_TRANSITION) {
      continue;
    }
    const unpacked = unpackFsmTransitionRecord(rec);
    const fsm = Object.hasOwn(FSM_KIND_NAMES, unpacked.fsmKind)
      ? FSM_KIND_NAMES[unpacked.fsmKind]
      : 'fsm_' + unpacked.fsmKind;
    const stateMap = STATE_NAMES_BY_FSM_KIND[unpacked.fsmKind];
    const from =
      stateMap && Object.hasOwn(stateMap, unpacked.prevCode)
        ? stateMap[unpacked.prevCode]
        : 'state_' + unpacked.prevCode;
    const to =
      stateMap && Object.hasOwn(stateMap, unpacked.nextCode)
        ? stateMap[unpacked.nextCode]
        : 'state_' + unpacked.nextCode;
    transitions.push({
      atUs: Math.max(0, Math.round((rec.monoMs - originMonoMs) * US_PER_MS)),
      ts: resolveMonoTimestamp(rec.monoMs, clockAnchors),
      fsm,
      from,
      to,
      accepted: unpacked.accepted,
    });
  }
  return transitions;
}

/**
 * Summarizes global `RUNTIME_1S` records into a compact Zero-PII host/loop/memory rollup.
 *
 * @param {readonly ParsedTraceRecord[]} records - Chronological trace records.
 * @returns {Record<string, number>}
 */
function summarizeRuntimeRecords(records) {
  const unpacked = records.filter((r) => r.eventId === TRACE_EVENTS.RUNTIME_1S).map(unpackRuntime1sRecord);
  return {
    samples: unpacked.length,
    maxLoopP99Us: unpacked.reduce((mx, r) => Math.max(mx, r.loopP99Us), 0),
    maxLoopMaxUs: unpacked.reduce((mx, r) => Math.max(mx, r.loopMaxUs), 0),
    maxHeapUsedKb: unpacked.reduce((mx, r) => Math.max(mx, r.heapUsedKb), 0),
    maxRssKb: unpacked.reduce((mx, r) => Math.max(mx, r.rssKb), 0),
    maxHostCpuPct: unpacked.reduce((mx, r) => Math.max(mx, r.hostCpuBusyPct), -1),
  };
}

/**
 * Builds a strict Zero-PII `schema: 1` `cam_<id>` replay envelope (with FSM, 5-clock, and hypothesis metadata)
 * from one session bucket.
 *
 * @param {{
 *   camId: number,
 *   camName: string,
 *   sessionId: number,
 *   mode: 'p2p'|'backfill'|'rtsp',
 *   startMonoMs: number,
 *   endMonoMs: number,
 *   records: ParsedTraceRecord[],
 * }} bucket - Selected session bucket.
 * @param {Map<number, CameraHeaderEntry>} [camerasById] - Optional header camera descriptors.
 * @param {readonly ClockAnchor[]} [clockAnchors=[]] - Optional sorted wallclock anchors.
 * @returns {ReplayEnvelope}
 */
function buildReplayEnvelopeFromBucket(bucket, camerasById, clockAnchors = []) {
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

  /** @type {Array<{ atUs: number, ts: string|null, kind: string, durationUs: number }>} */
  const probes = [];
  for (const rec of bucket.records) {
    const atUs = Math.max(0, Math.round((rec.monoMs - originMonoMs) * US_PER_MS));
    const ts = resolveMonoTimestamp(rec.monoMs, clockAnchors);
    if (rec.eventId === TRACE_EVENTS.HTTP_SERVER_REQ) {
      const kind = Object.hasOwn(ROUTE_PROBE_KINDS, rec.v0) ? ROUTE_PROBE_KINDS[rec.v0] : 'http_other';
      probes.push({atUs, ts, kind, durationUs: Math.max(0, rec.v1)});
    } else if (rec.eventId === TRACE_EVENTS.HTTP_CLIENT_REQ) {
      const kind = Object.hasOwn(CLIENT_PROBE_KINDS, rec.v0) ? CLIENT_PROBE_KINDS[rec.v0] : 'http_client_other';
      probes.push({atUs, ts, kind, durationUs: Math.max(0, rec.v1)});
    } else if (rec.eventId === TRACE_EVENTS.V8_GC) {
      probes.push({atUs, ts, kind: 'v8_gc', durationUs: Math.max(0, rec.v0)});
    } else if (rec.eventId === TRACE_EVENTS.WS_MSG_IN) {
      if (rec.v2 !== WS_KIND_VIDEO_DATA && rec.v2 !== WS_KIND_AUDIO_DATA) {
        probes.push({atUs, ts, kind: 'ws_parse', durationUs: Math.max(0, rec.v1)});
      }
    } else if (rec.eventId === TRACE_EVENTS.WS_RPC) {
      probes.push({atUs, ts, kind: 'ws_rpc', durationUs: Math.max(0, rec.v1)});
    }
  }

  const firstVideoUs = videoPackets.length > 0 ? videoPackets[0].atUs : Number.POSITIVE_INFINITY;
  const firstAudioUs = audioPackets.length > 0 ? audioPackets[0].atUs : Number.POSITIVE_INFINITY;
  const firstMediaUs = Math.min(firstVideoUs, firstAudioUs);
  const leadInMs = Number.isFinite(firstMediaUs) ? Math.max(0, Math.round(firstMediaUs / US_PER_MS)) : 0;
  const startWallMs = resolveMonoWallMs(bucket.startMonoMs, clockAnchors);
  const endWallMs = resolveMonoWallMs(bucket.endMonoMs, clockAnchors);
  const firstMediaAt = Number.isFinite(firstMediaUs)
    ? resolveMonoTimestamp(originMonoMs + firstMediaUs / US_PER_MS, clockAnchors)
    : null;
  const camMeta = camerasById ? camerasById.get(bucket.camId) : undefined;
  const anonymizedCam =
    typeof bucket.camId === 'number' && bucket.camId >= 0 && bucket.camId < DEFAULT_CAM_ID
      ? 'cam_' + bucket.camId
      : ANONYMIZED_CAMERA_ID;
  const analysis = analyzeSessionBucket({...bucket, camName: anonymizedCam}, clockAnchors);

  return {
    schema: REPLAY_SCHEMA_VERSION,
    camera: anonymizedCam,
    sessionId: bucket.sessionId,
    configuredMode: camMeta && camMeta.mode ? camMeta.mode : null,
    mode: bucket.mode,
    fps: dominantFps,
    startWallMs,
    endWallMs,
    startedAt: startWallMs !== null ? formatTraceWallTimestamp(startWallMs) : null,
    endedAt: endWallMs !== null ? formatTraceWallTimestamp(endWallMs) : null,
    firstMediaAt,
    durationMs: Math.max(0, Math.round(bucket.endMonoMs - bucket.startMonoMs)),
    leadInMs,
    hasNativeP2pPackets: p2pVideo.length > 0,
    fsmTransitions: extractZeroPiiFsmTransitions(bucket.records, originMonoMs, clockAnchors),
    clocks: analysis.clocks,
    hypotheses: /** @type {Array<{ id: string, summary: string }>} */ (analysis.hypotheses),
    videoPackets,
    audioPackets,
    probes,
  };
}

/**
 * Selects the default primary replay session from extracted session envelopes (preferring bounded native P2P/backfill
 * sessions with decoded video over multi-minute continuous RTSP streams or empty 0-frame wake timeouts).
 *
 * @param {readonly ReplayEnvelope[]} envelopes - Candidate session envelopes.
 * @returns {ReplayEnvelope}
 */
function selectPrimarySessionEnvelope(envelopes) {
  const withVideo = envelopes.filter((env) => env.videoPackets.length > 0);
  const boundedP2p = withVideo.find(
    (env) => env.hasNativeP2pPackets && env.durationMs <= MAX_BOUNDED_PRIMARY_DURATION_MS
  );
  if (boundedP2p) {
    return boundedP2p;
  }
  const anyP2p = withVideo.find((env) => env.hasNativeP2pPackets);
  if (anyP2p) {
    return anyP2p;
  }
  const boundedWithAnom = withVideo.find(
    (env) =>
      env.durationMs <= MAX_BOUNDED_PRIMARY_DURATION_MS && Array.isArray(env.hypotheses) && env.hypotheses.length > 0
  );
  if (boundedWithAnom) {
    return boundedWithAnom;
  }
  const boundedAny = withVideo.find((env) => env.durationMs <= MAX_BOUNDED_PRIMARY_DURATION_MS);
  if (boundedAny) {
    return boundedAny;
  }
  return withVideo[0] || envelopes[0];
}

/**
 * Resolves a specific session entry from `sessions[]` matching `selector` (`cam_1:1`, `cam_1`, `#0`, or `sessionId`).
 *
 * @param {readonly ReplayEnvelope[]} sessions - Candidate session envelopes.
 * @param {string} selector - Raw selector string.
 * @returns {ReplayEnvelope|null}
 */
function matchSessionEnvelopeBySelector(sessions, selector) {
  const trimmed = selector.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('#')) {
    const idx = Number(trimmed.slice(1));
    return Number.isInteger(idx) && idx >= 0 && idx < sessions.length ? sessions[idx] : null;
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const camPart = trimmed.slice(0, colonIdx);
    const normCam = /^\d+$/.test(camPart) ? 'cam_' + camPart : camPart;
    const sessPart = Number(trimmed.slice(colonIdx + 1));
    return sessions.find((s) => s.camera.toLowerCase() === normCam && s.sessionId === sessPart) || null;
  }
  if (/^cam_\d+$/.test(trimmed)) {
    return sessions.find((s) => s.camera.toLowerCase() === trimmed) || null;
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return sessions.find((s) => s.sessionId === num) || (num < sessions.length ? sessions[num] : null);
  }
  return null;
}

/**
 * Normalizes a plain JSON session object into a validated `ReplayEnvelope`.
 *
 * @param {Record<string, unknown>} raw - Parsed JSON envelope object.
 * @returns {ReplayEnvelope}
 */
function normalizeParsedEnvelopeObject(raw) {
  const rawMode = raw.mode === 'backfill' || raw.mode === 'rtsp' ? raw.mode : 'p2p';
  const fps = typeof raw.fps === 'number' && raw.fps > 0 ? Math.round(raw.fps) : DEFAULT_FPS;
  const rawVideo = Array.isArray(raw.videoPackets) ? raw.videoPackets : [];
  const videoPackets = rawVideo.map((item) => {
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
  const firstVideoUs = videoPackets.length > 0 ? videoPackets[0].atUs : Number.POSITIVE_INFINITY;
  const firstAudioUs = audioPackets.length > 0 ? audioPackets[0].atUs : Number.POSITIVE_INFINITY;
  const firstMediaUs = Math.min(firstVideoUs, firstAudioUs);
  const inferredLeadInMs = Number.isFinite(firstMediaUs) ? Math.max(0, Math.round(firstMediaUs / US_PER_MS)) : 0;
  const camera =
    typeof raw.camera === 'string' && ANONYMIZED_CAMERA_REGEX.test(raw.camera) ? raw.camera : ANONYMIZED_CAMERA_ID;

  return {
    schema: REPLAY_SCHEMA_VERSION,
    camera,
    sessionId: typeof raw.sessionId === 'number' ? Math.max(0, Math.round(raw.sessionId)) : undefined,
    mode: rawMode,
    fps,
    durationMs: typeof raw.durationMs === 'number' ? Math.max(0, Math.round(raw.durationMs)) : 0,
    leadInMs: typeof raw.leadInMs === 'number' ? Math.max(0, Math.round(raw.leadInMs)) : inferredLeadInMs,
    videoPackets,
    audioPackets,
    probes,
  };
}

/**
 * Loads and validates a `schema: 1` JSON replay envelope (or multi-session bundle) or extracts a session from an
 * `.ebtr` path/dir.
 *
 * @param {string} profilePath - Path to an extracted `.json` fixture, `.ebtr` file, or trace directory.
 * @param {{ sessionSelector?: string }} [opts={}] - Optional session selector (`cam_1:1`, `cam_1`, `#0`, or ID).
 * @returns {ReplayEnvelope}
 */
function loadReplayEnvelope(profilePath, opts = {}) {
  const resolved = path.resolve(profilePath);
  if (!fs.existsSync(resolved)) {
    throw new Error('Replay profile not found: ' + profilePath);
  }
  const selector =
    typeof opts.sessionSelector === 'string' && opts.sessionSelector.trim()
      ? opts.sessionSelector.trim()
      : (process.env.PERF_TRACE_SESSION || '').trim();
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory() && resolved.toLowerCase().endsWith('.json')) {
    const raw = asPlainObject(JSON.parse(fs.readFileSync(resolved, 'utf8')));
    if (!raw || raw.schema !== REPLAY_SCHEMA_VERSION || !Array.isArray(raw.videoPackets)) {
      throw new Error('Invalid replay fixture JSON (expected schema: 1 and videoPackets[]): ' + profilePath);
    }
    if (selector && Array.isArray(raw.sessions)) {
      const parsedSessions = raw.sessions
        .map((item) => asPlainObject(item))
        .filter((item) => item !== null)
        .map((item) => normalizeParsedEnvelopeObject(/** @type {Record<string, unknown>} */ (item)));
      const matched = matchSessionEnvelopeBySelector(parsedSessions, selector);
      if (!matched) {
        throw new Error('Replay session "' + selector + '" not found in ' + profilePath);
      }
      return matched;
    }
    return normalizeParsedEnvelopeObject(raw);
  }

  const dataset = loadTraceDataset(resolved);
  const clockAnchors = buildClockAnchors(dataset.segments, dataset.records);
  const buckets = collectSessionBuckets(dataset.records, dataset.camerasById);
  if (buckets.length === 0) {
    throw new Error('No camera sessions found in trace: ' + profilePath);
  }
  const envelopes = buckets.map((b) => buildReplayEnvelopeFromBucket(b, dataset.camerasById, clockAnchors));
  if (selector) {
    const matched = matchSessionEnvelopeBySelector(envelopes, selector);
    if (!matched) {
      throw new Error('Replay session "' + selector + '" not found in trace: ' + profilePath);
    }
    return matched;
  }
  return selectPrimarySessionEnvelope(envelopes);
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
      '  trace-tool.js extract <path-or-dir> [--session <id>] [--cam <name|id>] [--out <file.json|->]',
      '',
    ].join('\n')
  );
}

/**
 * Executes the `trace-tool.js` CLI and returns an exit code.
 *
 * @param {readonly string[]} argv - Arguments after script filename.
 * @param {{
 *   stdout?: NodeJS.WriteStream,
 *   stderr?: NodeJS.WriteStream,
 *   defaultOutPath?: string,
 * }} [io={}] - Optional I/O stream and default output path overrides.
 * @returns {number}
 */
function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const defaultOutPath = io.defaultOutPath || path.resolve(DEFAULT_EXTRACT_OUT_REL);

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    printUsage(stdout);
    return argv.length === 0 ? EXIT_USAGE : 0;
  }

  const subcommand = argv[0];
  if (subcommand !== 'inspect' && subcommand !== 'extract') {
    stderr.write('Unknown subcommand: ' + subcommand + '\n');
    printUsage(stderr);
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
        stderr.write('Missing value for --cam\n');
        return EXIT_USAGE;
      }
    } else if (arg === '--session') {
      const rawSess = argv[++i] || '';
      const parsedSess = Number(rawSess);
      if (!rawSess || !Number.isInteger(parsedSess) || parsedSess <= 0) {
        stderr.write('Invalid --session <id> (expected positive integer): ' + rawSess + '\n');
        return EXIT_USAGE;
      }
      sessionFilter = parsedSess;
    } else if (arg === '--out') {
      outPath = argv[++i] || '';
      if (!outPath) {
        stderr.write('Missing value for --out\n');
        return EXIT_USAGE;
      }
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '-h' || arg === '--help') {
      printUsage(stdout);
      return 0;
    } else if (!arg.startsWith('-') && !targetPath) {
      targetPath = arg;
    } else {
      stderr.write('Unexpected argument: ' + arg + '\n');
      printUsage(stderr);
      return EXIT_USAGE;
    }
  }

  if (!targetPath) {
    stderr.write('Missing <path-or-dir> argument\n');
    printUsage(stderr);
    return EXIT_USAGE;
  }

  stderr.write('[trace-tool] loading ' + targetPath + ' ...\n');
  const dataset = loadTraceDataset(targetPath);
  const allBuckets = collectSessionBuckets(dataset.records, dataset.camerasById);
  const matchedBuckets = allBuckets.filter(
    (b) =>
      matchesCamFilter(b.camId, dataset.camerasById, camFilter) &&
      (sessionFilter === null || b.sessionId === sessionFilter)
  );
  stderr.write(
    '[trace-tool] parsed ' +
      dataset.segments.length +
      ' segment(s), ' +
      dataset.records.length +
      ' record(s), ' +
      matchedBuckets.length +
      '/' +
      allBuckets.length +
      ' matching session(s)\n'
  );

  const firstHeader = dataset.segments[0] ? dataset.segments[0].header : {};
  const clockAnchors = buildClockAnchors(dataset.segments, dataset.records);
  const clockSyncs = dataset.records
    .filter((r) => r.eventId === TRACE_EVENTS.CLOCK_SYNC)
    .map((r) => unpackClockSyncRecord(r));
  const anomalies = dataset.records.filter((r) => (r.flags & TRACE_FLAGS.ANOMALY) !== 0).length;
  const traceStartWallMs =
    dataset.records.length > 0
      ? resolveMonoWallMs(dataset.records[0].monoMs, clockAnchors)
      : typeof firstHeader.epochWallMs === 'number'
        ? firstHeader.epochWallMs
        : null;
  const traceEndWallMs =
    dataset.records.length > 0
      ? resolveMonoWallMs(dataset.records[dataset.records.length - 1].monoMs, clockAnchors)
      : traceStartWallMs;
  const traceStartedAt = traceStartWallMs !== null ? formatTraceWallTimestamp(traceStartWallMs) : null;
  const traceEndedAt = traceEndWallMs !== null ? formatTraceWallTimestamp(traceEndWallMs) : null;

  if (subcommand === 'inspect') {
    const report = {
      segments: dataset.segments.length,
      mode: typeof firstHeader.mode === 'string' ? firstHeader.mode : 'adaptive',
      redact: typeof firstHeader.redact === 'string' ? firstHeader.redact : 'default',
      startWallMs: traceStartWallMs,
      endWallMs: traceEndWallMs,
      startedAt: traceStartedAt,
      endedAt: traceEndedAt,
      archivedRuns: dataset.archivedRuns,
      totalRecords: dataset.records.length,
      anomalies,
      clockSyncCount: clockSyncs.length,
      cameras: [...dataset.camerasById.values()].map((c) => ({
        id: c.id,
        name: c.name,
        mode: c.mode || null,
      })),
      sessions: matchedBuckets.map((b) => analyzeSessionBucket(b, clockAnchors)),
    };
    if (jsonOutput) {
      stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      stdout.write(formatInspectText(report));
    }
    return 0;
  }

  if (matchedBuckets.length === 0) {
    const filterDesc =
      (sessionFilter !== null ? 'session ' + String(sessionFilter) : 'any camera sessions') +
      (camFilter ? ' for --cam ' + camFilter : '');
    stderr.write('No ' + filterDesc + ' found in trace\n');
    return EXIT_ERROR;
  }

  /** @type {ReplayEnvelope[]} */
  const sessionEnvelopes = [];
  for (let idx = 0; idx < matchedBuckets.length; idx++) {
    const env = buildReplayEnvelopeFromBucket(matchedBuckets[idx], dataset.camerasById, clockAnchors);
    sessionEnvelopes.push(env);
    stderr.write(
      '  [' +
        (idx + 1) +
        '/' +
        matchedBuckets.length +
        '] ' +
        env.camera +
        ' session ' +
        String(env.sessionId) +
        (env.startedAt ? ' @ ' + env.startedAt : '') +
        ' (mode=' +
        env.mode +
        ', span=' +
        env.durationMs +
        'ms, leadIn=' +
        String(env.leadInMs || 0) +
        'ms, video=' +
        env.videoPackets.length +
        ', audio=' +
        env.audioPackets.length +
        ', probes=' +
        env.probes.length +
        ', fsm=' +
        (env.fsmTransitions ? env.fsmTransitions.length : 0) +
        ')\n'
    );
  }

  const primary = selectPrimarySessionEnvelope(sessionEnvelopes);
  const bundle = {
    ...primary,
    summary: {
      segments: dataset.segments.length,
      traceMode: typeof firstHeader.mode === 'string' ? firstHeader.mode : 'adaptive',
      startWallMs: traceStartWallMs,
      endWallMs: traceEndWallMs,
      startedAt: traceStartedAt,
      endedAt: traceEndedAt,
      archivedRuns: dataset.archivedRuns,
      totalRecords: dataset.records.length,
      anomalies,
      clockSyncCount: clockSyncs.length,
      cameras: [...dataset.camerasById.values()].map((c) => ({
        camera: 'cam_' + c.id,
        configuredMode: c.mode || null,
      })),
      runtime: summarizeRuntimeRecords(dataset.records),
    },
    sessions: sessionEnvelopes,
  };

  const serialized = JSON.stringify(bundle, null, 2) + '\n';
  const effectiveOut = outPath || defaultOutPath;
  const sizeKb = Math.max(1, Math.round(Buffer.byteLength(serialized, 'utf8') / BYTES_PER_KB));
  if (effectiveOut === STDOUT_PATH_TOKEN) {
    stdout.write(serialized);
    stderr.write(
      '[trace-tool] wrote ' +
        sessionEnvelopes.length +
        ' session(s) (primary: ' +
        primary.camera +
        ' session ' +
        String(primary.sessionId) +
        ', mode=' +
        primary.mode +
        ', video=' +
        primary.videoPackets.length +
        ') -> stdout (' +
        sizeKb +
        ' KB)\n'
    );
  } else {
    const resolvedOut = path.resolve(effectiveOut);
    fs.mkdirSync(path.dirname(resolvedOut), {recursive: true});
    fs.writeFileSync(resolvedOut, serialized, 'utf8');
    stderr.write(
      '[trace-tool] wrote ' +
        sessionEnvelopes.length +
        ' session(s) (primary: ' +
        primary.camera +
        ' session ' +
        String(primary.sessionId) +
        ', mode=' +
        primary.mode +
        ', video=' +
        primary.videoPackets.length +
        ') -> ' +
        effectiveOut +
        ' (' +
        sizeKb +
        ' KB)\n'
    );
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
  runCli,
};
