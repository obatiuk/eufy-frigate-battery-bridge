// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation binary .ebtr flight recorder engine, adaptive pre-wake circular ring,
 * 4-segment async slab rotation, bounded .strings.jsonl sidecar interning, and YUV420p
 * strided FNV-1a luma hashing.
 */
'use strict';

const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const path = require('node:path');
const {PerformanceObserver, monitorEventLoopDelay} = require('node:perf_hooks');
const {
  TRACE_MODES,
  TRACE_REDACT_MODES,
  DEFAULT_TRACE_MAX_MB,
  MIN_TRACE_MAX_MB,
  MAX_TRACE_MAX_MB,
  DEFAULT_TRACE_KEEP_RUNS,
  MIN_TRACE_KEEP_RUNS,
  MAX_TRACE_KEEP_RUNS,
  TRACE_SEGMENT_COUNT,
  clampNum,
} = require('./config/constants');
const {BRIDGE_VERSION, BRIDGE_COMMIT, resolveRuntimeEnv, resolveServiceEndpoints} = require('./config/env');
const {ManagedTimer} = require('./domain/timers');
const {log, formatErrorMessage} = require('./logger');
const {
  TRACE_EVENTS,
  formatTraceWallTimestamp,
  encodeEbtrHeader,
  createTraceSlab,
  normalizeCameraDescriptor,
  normalizeInternedTraceString,
  collectInFlightStringIds,
  mkdirAsync,
  openWriteFileAsync,
  writeBufferAsync,
  closeFdQuietly,
  rotatePreviousTraceRun,
  logTraceSessionOpened,
  logTraceProbesState,
  logTraceWindowOpened,
  logTraceSidecarCapReached,
  logTraceSegmentRotated,
  logTraceSessionClosed,
} = require('./trace/storage');

const RECORD_BYTES = 32;
const SLAB_RECORD_CAPACITY = 2048;
const RING_RECORD_CAPACITY = 2048;
const RING_INDEX_MASK = RING_RECORD_CAPACITY - 1;
const SLAB_QUEUE_MASK = 1;
const MAX_INTERNED_STRINGS = 512;
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB;
const DEFAULT_CAM_ID = 255;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;
const CAM_ID_SHIFT = 16;
const FLAGS_SHIFT = 24;
const F64_PER_RECORD_SHIFT = 2;
const I32_PER_RECORD_SHIFT = 3;
const I32_PER_RECORD = 8;
const SLOT_META_I32_OFFSET = 2;
const SLOT_CORR_I32_OFFSET = 3;
const SLOT_V0_I32_OFFSET = 4;
const SLOT_V1_I32_OFFSET = 5;
const SLOT_V2_I32_OFFSET = 6;
const SLOT_V3_I32_OFFSET = 7;
const ALWAYS_LUT_LENGTH = 64;
const DEFAULT_WINDOW_HOLD_MS = 30000;
const TRACE_FILE_PREFIX = 'trace-';
const EBTR_FILE_EXT = '.ebtr';
const STRINGS_FILE_EXT = '.strings.jsonl';
const BRIDGE_SCOPE = 'bridge';
const NEWLINE_CHAR = '\n';
const UTF8_ENCODING = 'utf8';

const HASH_SAMPLE_COUNT = 64;
const HASH_SAMPLE_SHIFT = 6;
const HASH_ROUND_HALF = 32;
const FNV1A_32_OFFSET_BASIS = -2128831035;
const FNV1A_32_PRIME = 16777619;

const ROUTE_OTHER = 0;
const ROUTE_HEALTH = 1;
const ROUTE_STATUS = 2;
const ROUTE_CONFIG = 3;
const ROUTE_WAKE = 4;
const ROUTE_TRACE_SUMMARY = 5;
const ROUTE_MASKS = 6;

const CLIENT_TARGET_OTHER = 0;
const CLIENT_TARGET_GO2RTC = 1;
const CLIENT_TARGET_FRIGATE = 2;
const CLIENT_TARGET_HA = 3;

const EMIT_VEC_LEN = 7;
const US_PER_MS = 1000;
const NS_PER_US = 1000;
const RUNTIME_SAMPLE_INTERVAL_MS = 1000;
const CLOCK_SYNC_EVERY_TICKS = 10;
const LOOP_DELAY_RESOLUTION_MS = 10;
const LOOP_PERCENTILE_P99 = 99;
const HTTP_SERVER_SLOW_THRESHOLD_US = 50000;
const LOOP_STALL_THRESHOLD_US = 50000;
const GC_SLOW_THRESHOLD_US = 20000;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX_EXCLUSIVE = 400;
const PROC_STAT_BUF_BYTES = 512;
const DEFAULT_PROC_STAT_PATH = '/proc/stat';
const FILE_OPEN_READ_FLAGS = 'r';
const PROC_STAT_MIN_HEADER_BYTES = 5;
const PROC_STAT_START_OFFSET = 4;
const PROC_STAT_MIN_FIELDS = 4;
const PROC_STAT_IDLE_FIELD_INDEX = 3;
const PROC_STAT_IOWAIT_FIELD_INDEX = 4;
const PROC_STAT_MAX_TOTAL_FIELD_INDEX = 7;
const DECIMAL_RADIX = 10;
const PERCENT_SCALE = 100;
const ASCII_LOWER_C = 0x63;
const ASCII_LOWER_P = 0x70;
const ASCII_LOWER_U = 0x75;
const ASCII_SPACE = 0x20;
const ASCII_TAB = 0x09;
const ASCII_LF = 0x0a;
const ASCII_CR = 0x0d;
const ASCII_DIGIT_0 = 0x30;
const ASCII_DIGIT_9 = 0x39;
const UINT24_MAX = 0xffffff;
const UINT21_MAX = 0x1fffff;
const UINT11_MAX = 0x7ff;
const INVOL_SWITCH_SHIFT = 21;
const TOP_BYTE_SHIFT = 24;
const BYTE_SHIFT_8 = 8;
const BYTE_SHIFT_16 = 16;
const UINT32_RADIX = 0x100000000;
const PROTOCOL_SEP_TOKEN = '://';
const PROTOCOL_SEP_LEN = 3;

const CH_HTTP_SERVER_START = 'http.server.request.start';
const CH_UNDICI_CREATE = 'undici:request:create';
const CH_UNDICI_HEADERS = 'undici:request:headers';
const CH_UNDICI_TRAILERS = 'undici:request:trailers';
const CH_UNDICI_ERROR = 'undici:request:error';

const PATH_HEALTHZ = '/healthz';
const PATH_HEALTH = '/health';
const PATH_API_STATUS = '/api/status';
const PATH_API_CONFIG = '/api/config';
const PATH_API_WAKE = '/api/wake';
const PATH_API_WAKE_PREFIX = '/api/wake/';
const PATH_API_TRACE_SUMMARY = '/api/trace/summary';
const PATH_API_MASKS = '/api/masks';
const PATH_API_MASKS_PREFIX = '/api/masks/';
const PATH_UI_MASKS = '/ui/masks';
const PATH_UI_MASKS_PREFIX = '/ui/masks/';
const PATH_GO2RTC_STREAMS = '/api/streams';
const PATH_FRIGATE_EVENTS = '/api/events';
const PATH_FRIGATE_CONFIG = '/api/config';
const PATH_HA_WEBHOOK = '/api/webhook/';
const GO2RTC_PORT_TOKEN = ':1984';
const FRIGATE_PORT_TOKEN = ':5000';
const HA_PORT_TOKEN = ':8123';
const GO2RTC_HOST_TOKEN = 'go2rtc';
const FRIGATE_HOST_TOKEN = 'frigate';
const HA_HOST_TOKEN_LONG = 'homeassistant';
const HA_HOST_TOKEN_SHORT = 'hass';

const sharedHashPair = new Int32Array(2);

/**
 * Per-record `u8` bitmask flags stored at byte offset 11.
 *
 * @readonly
 * @enum {number}
 */
const TRACE_FLAGS = Object.freeze({
  NONE: 0,
  OK: 1,
  DROPPED: 2,
  BACKPRESSURED: 4,
  KEYFRAME: 8,
  SILENCE: 16,
  PREWAKE: 32,
  ANOMALY: 64,
  ALWAYS: 128,
});

/**
 * Compact integer scene classification codes for encoder frame writes.
 *
 * @readonly
 * @enum {number}
 */
const SCENE_TAGS = Object.freeze({
  UNKNOWN: 0,
  RAW_LIVE: 1,
  LIVE_CARD: 2,
  SNAPSHOT_FALLBACK: 3,
  CARD_ASLEEP: 4,
  CARD_WAKING: 5,
  CARD_BUSY: 6,
  CARD_SUPPRESSED: 7,
});

/**
 * Compact route identifiers recorded in `HTTP_SERVER_REQ.v0`.
 *
 * @readonly
 * @enum {number}
 */
const HTTP_TRACE_ROUTES = Object.freeze({
  OTHER: ROUTE_OTHER,
  HEALTH: ROUTE_HEALTH,
  STATUS: ROUTE_STATUS,
  CONFIG: ROUTE_CONFIG,
  WAKE: ROUTE_WAKE,
  TRACE_SUMMARY: ROUTE_TRACE_SUMMARY,
  MASKS: ROUTE_MASKS,
});

/**
 * Compact upstream target identifiers recorded in `HTTP_CLIENT_REQ.v0`.
 *
 * @readonly
 * @enum {number}
 */
const HTTP_CLIENT_TARGETS = Object.freeze({
  OTHER: CLIENT_TARGET_OTHER,
  GO2RTC: CLIENT_TARGET_GO2RTC,
  FRIGATE: CLIENT_TARGET_FRIGATE,
  HA: CLIENT_TARGET_HA,
});

const ALWAYS_RECORDED_LUT = (() => {
  const lut = new Uint8Array(ALWAYS_LUT_LENGTH);
  const alwaysIds = [
    TRACE_EVENTS.CLOCK_SYNC,
    TRACE_EVENTS.RUNTIME_1S,
    TRACE_EVENTS.V8_GC,
    TRACE_EVENTS.HTTP_SERVER_REQ,
    TRACE_EVENTS.HTTP_CLIENT_REQ,
    TRACE_EVENTS.FSM_TRANSITION,
    TRACE_EVENTS.GO2RTC_STREAM_OBS,
    TRACE_EVENTS.FRIGATE_EVENT_STEP,
    TRACE_EVENTS.TRACE_WINDOW,
    TRACE_EVENTS.WS_RPC,
    TRACE_EVENTS.DEC_SPAWN,
    TRACE_EVENTS.DEC_EXIT,
    TRACE_EVENTS.DEC_STDERR,
    TRACE_EVENTS.ENC_SPAWN,
    TRACE_EVENTS.ENC_EXIT,
    TRACE_EVENTS.ENC_STDIN_DRAIN,
    TRACE_EVENTS.ENC_STDERR,
  ];
  for (const id of alwaysIds) {
    lut[id] = 1;
  }
  return lut;
})();

const startupRuntimeEnv = (() => {
  try {
    return resolveRuntimeEnv(process.env);
  } catch (err) {
    // Startup configuration validation surfaces invalid BRIDGE_* values; keep direct module imports safe.
    return null;
  }
})();

const TRACE_ENABLED = Boolean(startupRuntimeEnv && startupRuntimeEnv.traceDir);

const DISABLED_TRACE_SUMMARY = Object.freeze({
  ok: true,
  enabled: false,
});

/**
 * @typedef {{
 *   camId?: number,
 *   flags?: number,
 *   corrId?: number,
 *   v0?: number,
 *   v1?: number,
 *   v2?: number,
 *   v3?: number,
 *   monoMs?: number,
 * }} TraceRecordFields
 */

/**
 * @typedef {{
 *   ab: ArrayBuffer,
 *   f64: Float64Array,
 *   i32: Int32Array,
 *   buf: Buffer,
 *   count: number,
 *   flushCount: number,
 *   flushing: boolean,
 * }} TraceSlab
 */

/**
 * @typedef {{
 *   traceDir: string,
 *   mode?: 'adaptive'|'full',
 *   maxMb?: number,
 *   keepRuns?: number,
 *   maxSegmentBytes?: number,
 *   redact?: 'default'|'strict',
 *   version?: string,
 *   commit?: string,
 *   cameras?: ReadonlyArray<unknown>,
 *   epochWallMs?: number,
 *   epochPerfMs?: number,
 *   fsImpl?: typeof fs,
 * }} FlightRecorderOptions
 */

/**
 * @typedef {Readonly<{
 *   ok: true,
 *   enabled: true,
 *   active: boolean,
 *   mode: 'adaptive'|'full',
 *   redact: 'default'|'strict',
 *   dir: string,
 *   keep_runs: number,
 *   started_at: string,
 *   segment: number,
 *   active_error: string|null,
 *   records_written: number,
 *   dropped_records: number,
 *   rotations: number,
 *   window_active: boolean,
 *   anomalies: number,
 * }>} EnabledTraceSummary
 */

/**
 * @typedef {Readonly<{
 *   ok: true,
 *   enabled: false,
 * }> | EnabledTraceSummary} TraceSummary
 */

/**
 * Computes a deterministic 64-sample strided 32-bit FNV-1a hash and mean luma (`0..255`) across
 * `[0..lumaBytes)` into a 2-slot `Int32Array` without heap allocations.
 *
 * @param {Uint8Array|null|undefined} buf - Raw YUV420p frame buffer.
 * @param {number} lumaBytes - Number of Y-plane bytes (`width * height`) to sample.
 * @param {Int32Array} [outPair=sharedHashPair] - Destination 2-slot `Int32Array` (`[hash32, meanY]`).
 * @returns {Int32Array}
 */
function hashYuvFrame64(buf, lumaBytes, outPair = sharedHashPair) {
  const limit = buf ? Math.min(buf.length, Math.max(0, lumaBytes | 0)) : 0;
  if (!buf || limit <= 0) {
    outPair[0] = 0;
    outPair[1] = 0;
    return outPair;
  }
  let hash = FNV1A_32_OFFSET_BASIS;
  let sumY = 0;
  for (let s = 0; s < HASH_SAMPLE_COUNT; s++) {
    const y = buf[(s * limit) >>> HASH_SAMPLE_SHIFT];
    hash = Math.imul(hash ^ y, FNV1A_32_PRIME);
    sumY += y;
  }
  outPair[0] = hash | 0;
  outPair[1] = (sumY + HASH_ROUND_HALF) >>> HASH_SAMPLE_SHIFT;
  return outPair;
}

/**
 * @typedef {{
 *   count: number,
 *   max: number,
 *   percentile: (p: number) => number,
 *   enable: () => void,
 *   disable: () => void,
 *   reset: () => void,
 * }} LoopDelayHistogramLike
 */

/**
 * @typedef {{
 *   observe: (opts: { entryTypes: string[] }) => void,
 *   disconnect: () => void,
 * }} GcObserverLike
 */

/**
 * @typedef {{
 *   fsImpl?: typeof fs,
 *   procStatPath?: string,
 *   nowPerf?: () => number,
 *   nowWall?: () => number,
 *   memoryUsage?: () => NodeJS.MemoryUsage,
 *   resourceUsage?: () => NodeJS.ResourceUsage,
 *   loopHistogram?: LoopDelayHistogramLike,
 *   PerformanceObserverImpl?: unknown,
 * }} AutoTraceProbeOptions
 */

/**
 * @typedef {Partial<FlightRecorderOptions> & {
 *   probeOpts?: AutoTraceProbeOptions,
 *   autoProbes?: boolean,
 * }} InitTraceSessionOptions
 */

/**
 * @typedef {Readonly<{
 *   loopP99Us: number,
 *   loopMaxUs: number,
 *   userCpuDeltaUs: number,
 *   sysCpuDeltaUs: number,
 *   involCtxSwitches: number,
 *   heapUsedKb: number,
 *   rssKb: number,
 *   hostCpuBusyPct: number,
 * }>} Runtime1sMetrics
 */

/**
 * @typedef {{
 *   startMonoMs: number,
 *   targetCode: number,
 *   statusCode: number,
 *   seq: number,
 * }} UndiciTrackedRequest
 */

/**
 * @typedef {{
 *   stopped: boolean,
 *   fsImpl: typeof fs,
 *   procStatPath: string,
 *   procStatBuf: Buffer,
 *   procStatTotals: Float64Array,
 *   procStatAvailable: boolean,
 *   procStatInFlight: boolean,
 *   prevHostTotalTicks: number,
 *   prevHostIdleTicks: number,
 *   lastHostBusyPct: number,
 *   baselinePromise: Promise<number>|null,
 *   inFlightWaiters: Array<() => void>,
 *   nowPerf: () => number,
 *   nowWall: () => number,
 *   memoryUsage: () => NodeJS.MemoryUsage,
 *   resourceUsage: () => NodeJS.ResourceUsage,
 *   prevUserCpuUs: number,
 *   prevSysCpuUs: number,
 *   prevInvolSwitches: number,
 *   tickCount: number,
 *   inFlightFetch: number,
 *   reqSeq: number,
 *   undiciMap: WeakMap<object, UndiciTrackedRequest>,
 *   endpoints: { go2rtcOrigin: string, frigateOrigin: string, haWebhookUrl: string },
 *   emitVec: Int32Array,
 *   loopHistogram: LoopDelayHistogramLike,
 *   gcObserver: GcObserverLike|null,
 *   runtimeTimer: ManagedTimer,
 *   onHttpServerStart: (msg: unknown) => void,
 *   onUndiciCreate: (msg: unknown) => void,
 *   onUndiciHeaders: (msg: unknown) => void,
 *   onUndiciTrailers: (msg: unknown) => void,
 *   onUndiciError: (msg: unknown) => void,
 * }} AutoTraceProbeState
 */

/** @type {FlightRecorder|null} */
let activeRecorder = null;

/** @type {AutoTraceProbeState|null} */
let activeProbeState = null;

/**
 * Unsubscribes all `diagnostics_channel` listeners, disconnects `PerformanceObserver`, disables
 * `monitorEventLoopDelay`, and clears the `1s` runtime `ManagedTimer`.
 */
function stopAutoTraceProbes() {
  if (activeProbeState === null) {
    return;
  }
  const state = activeProbeState;
  activeProbeState = null;
  state.stopped = true;
  state.runtimeTimer.clear();
  diagnosticsChannel.unsubscribe(CH_HTTP_SERVER_START, state.onHttpServerStart);
  diagnosticsChannel.unsubscribe(CH_UNDICI_CREATE, state.onUndiciCreate);
  diagnosticsChannel.unsubscribe(CH_UNDICI_HEADERS, state.onUndiciHeaders);
  diagnosticsChannel.unsubscribe(CH_UNDICI_TRAILERS, state.onUndiciTrailers);
  diagnosticsChannel.unsubscribe(CH_UNDICI_ERROR, state.onUndiciError);
  if (state.gcObserver !== null) {
    try {
      state.gcObserver.disconnect();
    } catch (err) {
      // Ignore disconnect errors on shutdown.
    }
    state.gcObserver = null;
  }
  try {
    state.loopHistogram.disable();
  } catch (err) {
    // Ignore histogram disable errors on shutdown.
  }
}

/**
 * Zero-allocation binary `.ebtr` flight recorder with double-buffered 64 KB slabs, an adaptive
 * 2,048-record circular pre-wake ring, 4-file segment rotation, and bounded string interning.
 */
class FlightRecorder {
  /**
   * @param {FlightRecorderOptions} opts - Recorder directory, mode, size cap, and redaction options.
   */
  constructor(opts) {
    const clampedMb = clampNum(opts.maxMb, MIN_TRACE_MAX_MB, MAX_TRACE_MAX_MB, DEFAULT_TRACE_MAX_MB);
    const clampedKeepRuns = clampNum(opts.keepRuns, MIN_TRACE_KEEP_RUNS, MAX_TRACE_KEEP_RUNS, DEFAULT_TRACE_KEEP_RUNS);
    const redact = opts.redact === TRACE_REDACT_MODES.STRICT ? TRACE_REDACT_MODES.STRICT : TRACE_REDACT_MODES.DEFAULT;
    const mode = opts.mode === TRACE_MODES.FULL ? TRACE_MODES.FULL : TRACE_MODES.ADAPTIVE;
    const rawCameras = Array.isArray(opts.cameras) ? opts.cameras : [];
    const cameras = rawCameras.map((cam, idx) => normalizeCameraDescriptor(cam, idx, redact));

    this._fs = opts.fsImpl || fs;
    this._traceDir = String(opts.traceDir || '').trim();
    this._mode = mode;
    this._redact = redact;
    this._maxMb = Math.floor(clampedMb);
    this._keepRuns = Math.floor(clampedKeepRuns);
    this._maxSegmentBytes =
      typeof opts.maxSegmentBytes === 'number' && opts.maxSegmentBytes > 0
        ? Math.floor(opts.maxSegmentBytes)
        : Math.floor((clampedMb * BYTES_PER_MB) / TRACE_SEGMENT_COUNT);
    this._version = String(opts.version || BRIDGE_VERSION);
    this._commit = String(opts.commit || BRIDGE_COMMIT);
    this._epochWallMs = typeof opts.epochWallMs === 'number' ? opts.epochWallMs : Date.now();
    this._epochPerfMs = typeof opts.epochPerfMs === 'number' ? opts.epochPerfMs : performance.now();
    this._startedAt = formatTraceWallTimestamp(this._epochWallMs);
    this._cameras = Object.freeze(cameras);

    /** @type {[TraceSlab, TraceSlab]} */
    this._slabs = [createTraceSlab(), createTraceSlab()];
    this._activeSlabIdx = 0;
    this._queueSlots = new Int32Array(2);
    this._queueHead = 0;
    this._queueCount = 0;

    this._preWakeRing = createTraceSlab();
    this._ringWritePos = 0;
    this._ringCount = 0;
    this._windowOpen = false;
    this._windowUntilMs = 0;

    /** @type {Map<string, number>} */
    this._internMap = new Map();
    /** @type {Map<number, string>} */
    this._internById = new Map();
    this._internCapLogged = false;
    this._nextStringId = 1;
    /** @type {string[]} */
    this._pendingStrings = [];

    this._dirReady = false;
    this._openRequested = false;
    this._segmentIndex = 0;
    this._segmentBytes = 0;
    this._headerByteLen = 0;
    /** @type {number|null} */
    this._ebtrFd = null;
    /** @type {number|null} */
    this._stringsFd = null;
    /** @type {Promise<void>|null} */
    this._pumpPromise = null;
    /** @type {Promise<void>|null} */
    this._closePromise = null;

    this._closed = false;
    this._ioDisabled = false;
    /** @type {string|null} */
    this._activeError = null;
    this._recordsWritten = 0;
    this._droppedRecords = 0;
    this._rotations = 0;
    this._anomalies = 0;
  }

  /**
   * Eagerly creates the trace directory and opens segment `trace-0.ebtr`, degrading cleanly on I/O errors.
   *
   * @returns {Promise<void>}
   */
  async open() {
    if (this._closed || this._ioDisabled) {
      return;
    }
    this._openRequested = true;
    this._kickPump();
    await this._drainPump();
  }

  /**
   * Emits one packed 32-byte binary trace record without allocating heap objects on the hot path.
   *
   * @param {number} eventId - Event identifier from `TRACE_EVENTS` (`u16`).
   * @param {TraceRecordFields|Int32Array|null} [fields] - Pre-allocated 7-slot `Int32Array` or field mapping.
   * @param {number} [monoMs] - Explicit `performance.now()` timestamp in milliseconds.
   */
  emit(eventId, fields, monoMs) {
    if (this._closed) {
      return;
    }
    if (this._ioDisabled) {
      this._droppedRecords += 1;
      return;
    }

    let ts = monoMs;
    let camId = DEFAULT_CAM_ID;
    let flags = 0;
    let corrId = 0;
    let v0 = 0;
    let v1 = 0;
    let v2 = 0;
    let v3 = 0;

    if (fields instanceof Int32Array) {
      camId = fields[0];
      flags = fields[1];
      corrId = fields[2];
      v0 = fields[3];
      v1 = fields[4];
      v2 = fields[5];
      v3 = fields[6];
    } else if (fields !== null && fields !== undefined) {
      if (ts === undefined && fields.monoMs !== undefined) {
        ts = fields.monoMs;
      }
      if (fields.camId !== undefined) camId = fields.camId;
      if (fields.flags !== undefined) flags = fields.flags;
      if (fields.corrId !== undefined) corrId = fields.corrId;
      if (fields.v0 !== undefined) v0 = fields.v0;
      if (fields.v1 !== undefined) v1 = fields.v1;
      if (fields.v2 !== undefined) v2 = fields.v2;
      if (fields.v3 !== undefined) v3 = fields.v3;
    }

    const resolvedMonoMs = ts !== undefined ? ts : performance.now();
    if ((flags & TRACE_FLAGS.ANOMALY) !== 0) {
      this._anomalies += 1;
    }

    const packedMeta =
      (eventId & UINT16_MASK) | ((camId & BYTE_MASK) << CAM_ID_SHIFT) | ((flags & BYTE_MASK) << FLAGS_SHIFT);

    if (this._mode === TRACE_MODES.ADAPTIVE && !this._shouldRecordDirectly(eventId, flags, resolvedMonoMs)) {
      const ring = this._preWakeRing;
      const ringSlot = this._ringWritePos;
      const ringBase8 = ringSlot << I32_PER_RECORD_SHIFT;
      ring.f64[ringSlot << F64_PER_RECORD_SHIFT] = resolvedMonoMs;
      ring.i32[ringBase8 + SLOT_META_I32_OFFSET] = packedMeta;
      ring.i32[ringBase8 + SLOT_CORR_I32_OFFSET] = corrId | 0;
      ring.i32[ringBase8 + SLOT_V0_I32_OFFSET] = v0 | 0;
      ring.i32[ringBase8 + SLOT_V1_I32_OFFSET] = v1 | 0;
      ring.i32[ringBase8 + SLOT_V2_I32_OFFSET] = v2 | 0;
      ring.i32[ringBase8 + SLOT_V3_I32_OFFSET] = v3 | 0;
      this._ringWritePos = (ringSlot + 1) & RING_INDEX_MASK;
      if (this._ringCount < RING_RECORD_CAPACITY) {
        this._ringCount += 1;
      }
      return;
    }

    const slab = this._slabs[this._activeSlabIdx];
    if (slab.flushing) {
      this._droppedRecords += 1;
      return;
    }
    const slot = slab.count;
    const base8 = slot << I32_PER_RECORD_SHIFT;
    slab.f64[slot << F64_PER_RECORD_SHIFT] = resolvedMonoMs;
    slab.i32[base8 + SLOT_META_I32_OFFSET] = packedMeta;
    slab.i32[base8 + SLOT_CORR_I32_OFFSET] = corrId | 0;
    slab.i32[base8 + SLOT_V0_I32_OFFSET] = v0 | 0;
    slab.i32[base8 + SLOT_V1_I32_OFFSET] = v1 | 0;
    slab.i32[base8 + SLOT_V2_I32_OFFSET] = v2 | 0;
    slab.i32[base8 + SLOT_V3_I32_OFFSET] = v3 | 0;
    const nextCount = slot + 1;
    slab.count = nextCount;
    if (nextCount === SLAB_RECORD_CAPACITY) {
      this._enqueueActiveSlab();
    }
  }

  /**
   * Flushes the circular pre-wake ring in chronological order and records 100% of events until `nowMs + holdMs`.
   *
   * @param {number} [nowMs=performance.now()] - Monotonic trigger timestamp in milliseconds.
   * @param {number} [holdMs=DEFAULT_WINDOW_HOLD_MS] - Full-capture window hold duration in milliseconds.
   */
  triggerWindow(nowMs = performance.now(), holdMs = DEFAULT_WINDOW_HOLD_MS) {
    if (this._closed || this._ioDisabled || this._mode !== TRACE_MODES.ADAPTIVE) {
      return;
    }
    const wasOpen = this._windowOpen && nowMs <= this._windowUntilMs;
    const preWakeRecords = this._ringCount;
    if (preWakeRecords > 0) {
      this._flushPreWakeRing();
    }
    const durationMs = Math.max(0, holdMs);
    this._windowOpen = true;
    this._windowUntilMs = Math.max(this._windowUntilMs, nowMs + durationMs);
    if (!wasOpen) {
      logTraceWindowOpened(durationMs, preWakeRecords);
    }
  }

  /**
   * Interns a sanitized diagnostic string (capped at 512 entries per segment) into `trace-N.strings.jsonl`.
   * Returns `0` when `redact === 'strict'`, empty, degraded, or once the 512-entry cap is full.
   *
   * @param {string} rawValue - Candidate string (such as User-Agent, FFmpeg stderr line, or event_id).
   * @returns {number}
   */
  internString(rawValue) {
    if (this._closed || this._ioDisabled || this._redact === TRACE_REDACT_MODES.STRICT || !rawValue) {
      return 0;
    }
    const masked = normalizeInternedTraceString(rawValue);
    if (!masked) {
      return 0;
    }
    const existingId = this._internMap.get(masked);
    if (existingId !== undefined) {
      return existingId;
    }
    if (this._internMap.size >= MAX_INTERNED_STRINGS) {
      if (!this._internCapLogged) {
        this._internCapLogged = true;
        logTraceSidecarCapReached(this._segmentIndex, MAX_INTERNED_STRINGS);
      }
      return 0;
    }
    const assignedId = this._nextStringId;
    this._nextStringId += 1;
    this._internMap.set(masked, assignedId);
    this._internById.set(assignedId, masked);
    const wallMs = Math.round(this._epochWallMs + (performance.now() - this._epochPerfMs));
    this._pendingStrings.push(
      JSON.stringify({id: assignedId, ts: formatTraceWallTimestamp(wallMs), str: masked}) + NEWLINE_CHAR
    );
    this._kickPump();
    return assignedId;
  }

  /**
   * Flushes any non-empty active binary slab and queued sidecar strings to disk without closing the session.
   *
   * @returns {Promise<void>}
   */
  async flush() {
    if (this._closed || this._ioDisabled) {
      return;
    }
    this._enqueueActiveSlab();
    if (this._redact !== TRACE_REDACT_MODES.STRICT && this._pendingStrings.length > 0) {
      this._kickPump();
    }
    await this._drainPump();
  }

  /**
   * Flushes remaining in-memory slabs and sidecar strings and closes open segment file descriptors cleanly.
   *
   * @returns {Promise<void>}
   */
  close() {
    if (this._closePromise !== null) {
      return this._closePromise;
    }
    this._closePromise = (async () => {
      await this.flush();
      const shouldLogClose = this._dirReady && !this._ioDisabled;
      this._closed = true;
      const ebtrFd = this._ebtrFd;
      const stringsFd = this._stringsFd;
      this._ebtrFd = null;
      this._stringsFd = null;
      await Promise.all([closeFdQuietly(this._fs, ebtrFd), closeFdQuietly(this._fs, stringsFd)]);
      if (shouldLogClose) {
        logTraceSessionClosed(this.getSummary());
      }
    })();
    return this._closePromise;
  }

  /**
   * Returns a frozen snapshot of recorder status, counters, and latched I/O error state.
   *
   * @param {number} [nowMs=performance.now()] - Monotonic reference timestamp for `window_active`.
   * @returns {EnabledTraceSummary}
   */
  getSummary(nowMs = performance.now()) {
    const isActive = !this._closed && !this._ioDisabled;
    const isWindowActive =
      isActive && (this._mode === TRACE_MODES.FULL ? true : this._windowOpen && nowMs <= this._windowUntilMs);
    return Object.freeze({
      ok: true,
      enabled: true,
      active: isActive,
      mode: this._mode,
      redact: this._redact,
      dir: this._traceDir,
      keep_runs: this._keepRuns,
      started_at: this._startedAt,
      segment: this._segmentIndex,
      active_error: this._activeError,
      records_written: this._recordsWritten,
      dropped_records: this._droppedRecords,
      rotations: this._rotations,
      window_active: isWindowActive,
      anomalies: this._anomalies,
    });
  }

  /**
   * Returns true when an adaptive-mode event should bypass the idle pre-wake ring and write directly to disk.
   *
   * @param {number} eventId - Numeric event identifier.
   * @param {number} flags - Record bitmask flags.
   * @param {number} monoMs - Monotonic event timestamp.
   * @returns {boolean}
   */
  _shouldRecordDirectly(eventId, flags, monoMs) {
    if ((flags & TRACE_FLAGS.ALWAYS) !== 0) {
      return true;
    }
    if (eventId >= 0 && eventId < ALWAYS_LUT_LENGTH && ALWAYS_RECORDED_LUT[eventId] === 1) {
      return true;
    }
    if (!this._windowOpen) {
      return false;
    }
    if (monoMs <= this._windowUntilMs) {
      return true;
    }
    this._windowOpen = false;
    return false;
  }

  /**
   * Copies all buffered pre-wake ring records into the active slab in chronological order.
   */
  _flushPreWakeRing() {
    const count = this._ringCount;
    const startSlot = count === RING_RECORD_CAPACITY ? this._ringWritePos : 0;
    const ringI32 = this._preWakeRing.i32;
    for (let i = 0; i < count; i++) {
      const ringSlot = (startSlot + i) & RING_INDEX_MASK;
      this._copyRingRecordToSlab(ringI32, ringSlot << I32_PER_RECORD_SHIFT);
    }
    this._ringWritePos = 0;
    this._ringCount = 0;
  }

  /**
   * Copies one 32-byte (`8 x i32`) slot from the pre-wake ring into the active slab.
   *
   * @param {Int32Array} srcI32 - Source ring `Int32Array` view.
   * @param {number} srcBase8 - Source `Int32` element offset (`slot * 8`).
   */
  _copyRingRecordToSlab(srcI32, srcBase8) {
    const slab = this._slabs[this._activeSlabIdx];
    if (slab.flushing) {
      this._droppedRecords += 1;
      return;
    }
    const dstBase8 = slab.count << I32_PER_RECORD_SHIFT;
    const dstI32 = slab.i32;
    for (let k = 0; k < I32_PER_RECORD; k++) {
      dstI32[dstBase8 + k] = srcI32[srcBase8 + k];
    }
    const nextCount = slab.count + 1;
    slab.count = nextCount;
    if (nextCount === SLAB_RECORD_CAPACITY) {
      this._enqueueActiveSlab();
    }
  }

  /**
   * Enqueues the active slab for asynchronous disk writing and swaps to the alternate pre-allocated slab.
   */
  _enqueueActiveSlab() {
    const idx = this._activeSlabIdx;
    const slab = this._slabs[idx];
    if (slab.count === 0 || slab.flushing) {
      return;
    }
    slab.flushing = true;
    slab.flushCount = slab.count;
    const tail = (this._queueHead + this._queueCount) & SLAB_QUEUE_MASK;
    this._queueSlots[tail] = idx;
    this._queueCount += 1;
    this._activeSlabIdx = 1 - idx;
    this._kickPump();
  }

  /**
   * Starts the serialized async disk writer loop when idle.
   */
  _kickPump() {
    if (this._pumpPromise !== null || this._ioDisabled) {
      return;
    }
    this._pumpPromise = this._runPumpLoop();
  }

  /**
   * Waits for any in-flight async disk writer loop iterations to settle.
   *
   * @returns {Promise<void>}
   */
  async _drainPump() {
    while (this._pumpPromise !== null) {
      await this._pumpPromise;
    }
  }

  /**
   * Drains initial open requests, pending sidecar strings, and queued binary slabs sequentially.
   *
   * @returns {Promise<void>}
   */
  async _runPumpLoop() {
    try {
      while (!this._ioDisabled) {
        const hasPendingStrings = this._redact !== TRACE_REDACT_MODES.STRICT && this._pendingStrings.length > 0;
        const hasPendingSlabs = this._queueCount > 0;
        const needsOpen = this._openRequested && this._ebtrFd === null;
        if (!needsOpen && !hasPendingStrings && !hasPendingSlabs) {
          break;
        }
        await this._ensureSegmentOpen();
        if (this._ioDisabled) {
          break;
        }
        if (this._redact !== TRACE_REDACT_MODES.STRICT && this._pendingStrings.length > 0) {
          await this._flushPendingStrings();
          if (this._ioDisabled) {
            break;
          }
        }
        if (this._queueCount > 0) {
          const slabIdx = this._queueSlots[this._queueHead];
          this._queueHead = (this._queueHead + 1) & SLAB_QUEUE_MASK;
          this._queueCount -= 1;
          await this._flushOneSlab(this._slabs[slabIdx]);
        }
      }
    } catch (err) {
      await this._handleIoError(err);
    } finally {
      this._pumpPromise = null;
    }
  }

  /**
   * Ensures the trace directory exists and the active `trace-N.ebtr` (plus optional `.strings.jsonl`) is open.
   *
   * @returns {Promise<void>}
   */
  async _ensureSegmentOpen() {
    if (this._ebtrFd !== null) {
      return;
    }
    const isInitialOpen = !this._dirReady;
    if (isInitialOpen) {
      await mkdirAsync(this._fs, this._traceDir);
      await rotatePreviousTraceRun({
        fsImpl: this._fs,
        traceDir: this._traceDir,
        keepRuns: this._keepRuns,
      });
      this._dirReady = true;
    }
    const baseName = TRACE_FILE_PREFIX + this._segmentIndex;
    const ebtrPath = path.join(this._traceDir, baseName + EBTR_FILE_EXT);
    const ebtrFd = await openWriteFileAsync(this._fs, ebtrPath);
    this._ebtrFd = ebtrFd;

    if (this._redact !== TRACE_REDACT_MODES.STRICT) {
      const stringsPath = path.join(this._traceDir, baseName + STRINGS_FILE_EXT);
      this._stringsFd = await openWriteFileAsync(this._fs, stringsPath);
    }

    const headerBuf = encodeEbtrHeader({
      version: this._version,
      commit: this._commit,
      mode: this._mode,
      redact: this._redact,
      startedAt: this._startedAt,
      epochWallMs: this._epochWallMs,
      epochPerfMs: this._epochPerfMs,
      cameras: this._cameras,
    });
    await writeBufferAsync(this._fs, ebtrFd, {buf: headerBuf, byteLen: headerBuf.length});
    this._headerByteLen = headerBuf.length;
    this._segmentBytes = headerBuf.length;
    if (isInitialOpen) {
      logTraceSessionOpened(this.getSummary(), {
        maxMb: this._maxMb,
        maxSegmentBytes: this._maxSegmentBytes,
        headerByteLen: this._headerByteLen,
        cameras: this._cameras,
      });
    }
  }

  /**
   * Writes queued interned string lines to the current `trace-N.strings.jsonl` sidecar file.
   *
   * @returns {Promise<void>}
   */
  async _flushPendingStrings() {
    if (this._stringsFd === null || this._pendingStrings.length === 0) {
      return;
    }
    const batch = this._pendingStrings.join('');
    this._pendingStrings.length = 0;
    const buf = Buffer.from(batch, UTF8_ENCODING);
    await writeBufferAsync(this._fs, this._stringsFd, {buf, byteLen: buf.length});
  }

  /**
   * Rotates to the next `trace-0..trace-3` segment when appending `incomingBytes` would exceed `_maxSegmentBytes`,
   * then writes the binary slab from offset 0 without allocating subarrays.
   *
   * @param {TraceSlab} slab - Queued slab ready for disk flush.
   * @returns {Promise<void>}
   */
  async _flushOneSlab(slab) {
    const recordCount = slab.flushCount;
    const byteLen = recordCount * RECORD_BYTES;
    if (
      this._ebtrFd !== null &&
      this._segmentBytes > this._headerByteLen &&
      this._segmentBytes + byteLen > this._maxSegmentBytes
    ) {
      await this._rotateSegment(slab);
    }
    if (this._ebtrFd === null) {
      await this._ensureSegmentOpen();
    }
    if (this._redact !== TRACE_REDACT_MODES.STRICT && this._pendingStrings.length > 0) {
      await this._flushPendingStrings();
    }
    await writeBufferAsync(this._fs, /** @type {number} */ (this._ebtrFd), {buf: slab.buf, byteLen});
    this._segmentBytes += byteLen;
    this._recordsWritten += recordCount;
    slab.count = 0;
    slab.flushCount = 0;
    slab.flushing = false;
  }

  /**
   * Closes the current segment files, advances `0 -> 1 -> 2 -> 3 -> 0`, re-seeds any live in-flight string IDs
   * across `slab`, `_slabs`, and `_preWakeRing` into `trace-next.strings.jsonl`, and opens the replacement segment.
   *
   * @param {TraceSlab} slab - Slab triggering segment rotation.
   * @returns {Promise<void>}
   */
  async _rotateSegment(slab) {
    const prevSegment = this._segmentIndex;
    const prevBytes = this._segmentBytes;
    const prevEbtrFd = this._ebtrFd;
    const prevStringsFd = this._stringsFd;
    const prevInternById = this._internById;
    this._ebtrFd = null;
    this._stringsFd = null;

    this._segmentIndex = (this._segmentIndex + 1) % TRACE_SEGMENT_COUNT;
    this._rotations += 1;
    this._segmentBytes = 0;
    this._headerByteLen = 0;
    this._internCapLogged = false;

    /** @type {Map<string, number>} */
    const nextInternMap = new Map();
    /** @type {Map<number, string>} */
    const nextInternById = new Map();
    this._pendingStrings.length = 0;
    let maxLiveSid = 0;
    if (this._redact !== TRACE_REDACT_MODES.STRICT && prevInternById.size > 0) {
      const liveSids = collectInFlightStringIds({
        slab,
        slabs: this._slabs,
        preWakeRing: this._preWakeRing,
        ringWritePos: this._ringWritePos,
        ringCount: this._ringCount,
      });
      if (liveSids.length > 0) {
        const reseedTs = formatTraceWallTimestamp(
          Math.round(this._epochWallMs + (performance.now() - this._epochPerfMs))
        );
        for (const sid of liveSids) {
          const str = prevInternById.get(sid);
          if (str !== undefined) {
            nextInternMap.set(str, sid);
            nextInternById.set(sid, str);
            this._pendingStrings.push(JSON.stringify({id: sid, ts: reseedTs, str}) + NEWLINE_CHAR);
            if (sid > maxLiveSid) {
              maxLiveSid = sid;
            }
          }
        }
      }
    }
    this._internMap = nextInternMap;
    this._internById = nextInternById;
    this._nextStringId = maxLiveSid > 0 ? maxLiveSid + 1 : 1;

    await Promise.all([closeFdQuietly(this._fs, prevEbtrFd), closeFdQuietly(this._fs, prevStringsFd)]);
    await this._ensureSegmentOpen();
    if (this._redact !== TRACE_REDACT_MODES.STRICT && this._pendingStrings.length > 0) {
      await this._flushPendingStrings();
    }
    logTraceSegmentRotated({
      prevSegment,
      nextSegment: this._segmentIndex,
      prevBytes,
      recordsWritten: this._recordsWritten,
      rotations: this._rotations,
    });
  }

  /**
   * Latches `activeError`, logs strictly one `[WARN]`, releases queued slabs, and permanently disables disk I/O.
   *
   * @param {unknown} err - Underlying filesystem error (`EACCES`, `ENOSPC`, `ENOTDIR`, etc.).
   * @returns {Promise<void>}
   */
  async _handleIoError(err) {
    if (this._ioDisabled) {
      return;
    }
    this._ioDisabled = true;
    if (this === activeRecorder) {
      stopAutoTraceProbes();
    }
    const msg = formatErrorMessage(err);
    this._activeError = msg;
    log.warn(BRIDGE_SCOPE, 'flight recorder disabled due to I/O error in "' + this._traceDir + '": ' + msg);

    for (const slab of this._slabs) {
      if (slab.flushing) {
        this._droppedRecords += slab.flushCount;
      }
      slab.count = 0;
      slab.flushCount = 0;
      slab.flushing = false;
    }
    this._queueHead = 0;
    this._queueCount = 0;
    this._internMap.clear();
    this._internById.clear();
    this._pendingStrings.length = 0;

    const ebtrFd = this._ebtrFd;
    const stringsFd = this._stringsFd;
    this._ebtrFd = null;
    this._stringsFd = null;
    await Promise.all([closeFdQuietly(this._fs, ebtrFd), closeFdQuietly(this._fs, stringsFd)]);
  }
}

/**
 * Factory creating a new `FlightRecorder` instance.
 *
 * @param {FlightRecorderOptions} opts - Flight recorder configuration options.
 * @returns {FlightRecorder}
 */
function createFlightRecorder(opts) {
  return new FlightRecorder(opts);
}

/**
 * Emits a 32-byte record to the active flight recorder session (zero-overhead no-op when inactive).
 *
 * @param {number} eventId - Event identifier from `TRACE_EVENTS`.
 * @param {TraceRecordFields|Int32Array|null} [fields] - Pre-allocated `Int32Array` tuple or record fields.
 * @param {number} [monoMs] - Optional monotonic timestamp in milliseconds.
 */
function traceEmit(eventId, fields, monoMs) {
  if (activeRecorder === null) {
    return;
  }
  activeRecorder.emit(eventId, fields, monoMs);
}

/**
 * Interns a diagnostic string in the active flight recorder's `.strings.jsonl` sidecar (`0` when inactive/strict).
 *
 * @param {string} rawValue - Raw diagnostic string.
 * @returns {number}
 */
function internTraceString(rawValue) {
  return activeRecorder === null ? 0 : activeRecorder.internString(rawValue);
}

/**
 * Flushes the adaptive pre-wake ring and opens a 100% recording window on the active flight recorder.
 *
 * @param {number} [nowMs] - Monotonic trigger timestamp in milliseconds.
 * @param {number} [holdMs] - Window duration in milliseconds.
 */
function triggerTraceWindow(nowMs, holdMs) {
  if (activeRecorder === null) {
    return;
  }
  activeRecorder.triggerWindow(nowMs, holdMs);
}

/**
 * Returns a frozen status summary for `/api/trace/summary` (`{ok: true, enabled: false}` when inactive).
 *
 * @param {number} [nowMs] - Optional monotonic timestamp for evaluating `window_active`.
 * @returns {TraceSummary}
 */
function getTraceSummary(nowMs) {
  return activeRecorder === null ? DISABLED_TRACE_SUMMARY : activeRecorder.getSummary(nowMs);
}

/**
 * Clamps a numeric value into `[0, maxVal]` as an unsigned integer.
 *
 * @param {number} val - Candidate value.
 * @param {number} maxVal - Inclusive upper bound.
 * @returns {number}
 */
function clampUint(val, maxVal) {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Math.min(maxVal, Math.round(val));
}

/**
 * Resolves configured upstream origin prefixes safely without throwing on malformed test environments.
 *
 * @returns {{ go2rtcOrigin: string, frigateOrigin: string, haWebhookUrl: string }}
 */
function resolveSafeServiceOrigins() {
  try {
    const resolved = resolveServiceEndpoints(process.env);
    return {
      go2rtcOrigin: resolved.go2rtc_url.toLowerCase(),
      frigateOrigin: resolved.frigate_url.toLowerCase(),
      haWebhookUrl: resolved.ha_webhook_url.toLowerCase(),
    };
  } catch (err) {
    // Fallback to port/path classification when environment URLs fail validation.
    return {go2rtcOrigin: '', frigateOrigin: '', haWebhookUrl: ''};
  }
}

/**
 * Extracts a normalized URL pathname without allocating a URL instance on origin-form targets.
 *
 * @param {unknown} rawUrl - Raw request URL string.
 * @returns {string}
 */
function extractTracePathname(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return '';
  }
  let target = rawUrl;
  if (!target.startsWith('/')) {
    const protoIdx = target.indexOf(PROTOCOL_SEP_TOKEN);
    if (protoIdx === -1) {
      return '';
    }
    const slashIdx = target.indexOf('/', protoIdx + PROTOCOL_SEP_LEN);
    if (slashIdx === -1) {
      return '/';
    }
    target = target.slice(slashIdx);
  }
  const queryIdx = target.indexOf('?');
  return queryIdx === -1 ? target : target.slice(0, queryIdx);
}

/**
 * Classifies an inbound HTTP server request URL into a compact `HTTP_TRACE_ROUTES` enum code.
 *
 * @param {unknown} rawUrl - Incoming request URL.
 * @returns {number}
 */
function classifyServerRouteId(rawUrl) {
  const pathname = extractTracePathname(rawUrl);
  if (pathname === PATH_HEALTHZ || pathname === PATH_HEALTH) {
    return HTTP_TRACE_ROUTES.HEALTH;
  }
  if (pathname === PATH_API_STATUS) {
    return HTTP_TRACE_ROUTES.STATUS;
  }
  if (pathname === PATH_API_CONFIG) {
    return HTTP_TRACE_ROUTES.CONFIG;
  }
  if (pathname === PATH_API_WAKE || pathname.startsWith(PATH_API_WAKE_PREFIX)) {
    return HTTP_TRACE_ROUTES.WAKE;
  }
  if (pathname === PATH_API_TRACE_SUMMARY) {
    return HTTP_TRACE_ROUTES.TRACE_SUMMARY;
  }
  if (
    pathname === PATH_API_MASKS ||
    pathname.startsWith(PATH_API_MASKS_PREFIX) ||
    pathname === PATH_UI_MASKS ||
    pathname.startsWith(PATH_UI_MASKS_PREFIX)
  ) {
    return HTTP_TRACE_ROUTES.MASKS;
  }
  return HTTP_TRACE_ROUTES.OTHER;
}

/**
 * Classifies an outbound Undici `fetch` request into `go2rtc`, `frigate`, `ha`, or `other`.
 *
 * @param {string} origin - Request origin (`http://host:port`).
 * @param {string} pathStr - Request path (`/api/...`).
 * @param {{ go2rtcOrigin: string, frigateOrigin: string, haWebhookUrl: string }} endpoints - Configured URLs.
 * @returns {number}
 */
function classifyHttpClientTarget(origin, pathStr, endpoints) {
  const lowOrigin = origin.toLowerCase();
  const cleanPath = extractTracePathname(pathStr);
  const fullLower = lowOrigin + cleanPath.toLowerCase();

  if (
    cleanPath.startsWith(PATH_HA_WEBHOOK) ||
    lowOrigin.includes(HA_PORT_TOKEN) ||
    lowOrigin.includes(HA_HOST_TOKEN_LONG) ||
    lowOrigin.includes(HA_HOST_TOKEN_SHORT) ||
    (endpoints.haWebhookUrl !== '' && fullLower.startsWith(endpoints.haWebhookUrl))
  ) {
    return HTTP_CLIENT_TARGETS.HA;
  }
  if (
    cleanPath.startsWith(PATH_GO2RTC_STREAMS) ||
    lowOrigin.includes(GO2RTC_PORT_TOKEN) ||
    lowOrigin.includes(GO2RTC_HOST_TOKEN) ||
    (endpoints.go2rtcOrigin !== '' && lowOrigin === endpoints.go2rtcOrigin)
  ) {
    return HTTP_CLIENT_TARGETS.GO2RTC;
  }
  if (
    lowOrigin.includes(FRIGATE_PORT_TOKEN) ||
    cleanPath.startsWith(PATH_FRIGATE_EVENTS) ||
    cleanPath.startsWith(PATH_FRIGATE_CONFIG) ||
    lowOrigin.includes(FRIGATE_HOST_TOKEN) ||
    (endpoints.frigateOrigin !== '' && lowOrigin === endpoints.frigateOrigin)
  ) {
    return HTTP_CLIENT_TARGETS.FRIGATE;
  }
  return HTTP_CLIENT_TARGETS.OTHER;
}

/**
 * Extracts a string `User-Agent` header from an incoming HTTP request if present.
 *
 * @param {Record<string, unknown>} req - Incoming HTTP request object.
 * @returns {string}
 */
function extractUserAgentHeader(req) {
  const headers = req.headers;
  if (!headers || typeof headers !== 'object') {
    return '';
  }
  const ua = /** @type {Record<string, unknown>} */ (headers)['user-agent'];
  return typeof ua === 'string' ? ua : '';
}

/**
 * Extracts the numeric V8 GC kind from a `PerformanceEntry` (`entry.detail.kind` on Node 22).
 *
 * @param {Record<string, unknown>} entry - GC performance entry.
 * @returns {number}
 */
function extractGcKind(entry) {
  const detail = entry.detail;
  if (detail && typeof detail === 'object') {
    const detailKind = /** @type {Record<string, unknown>} */ (detail).kind;
    if (typeof detailKind === 'number') {
      return detailKind | 0;
    }
  }
  return typeof entry.kind === 'number' ? entry.kind | 0 : 0;
}

/**
 * Extracts numeric GC detail flags from a `PerformanceEntry` (`entry.detail.flags` on Node 22).
 *
 * @param {Record<string, unknown>} entry - GC performance entry.
 * @returns {number}
 */
function extractGcDetailFlags(entry) {
  const detail = entry.detail;
  if (detail && typeof detail === 'object') {
    const detailFlags = /** @type {Record<string, unknown>} */ (detail).flags;
    if (typeof detailFlags === 'number') {
      return detailFlags | 0;
    }
  }
  return 0;
}

/**
 * Packs all 8 `RUNTIME_1S` metrics into a 7-slot `Int32Array` (`[camId, flags, corrId, v0..v3]`).
 *
 * @param {Runtime1sMetrics & { flags: number }} metrics - Sampled 1s runtime metrics and anomaly flags.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 */
function packRuntime1sIntoVec(metrics, outVec) {
  const loopP99Us = clampUint(metrics.loopP99Us, UINT24_MAX);
  const loopMaxUs = clampUint(metrics.loopMaxUs, UINT24_MAX);
  const userCpuUs = clampUint(metrics.userCpuDeltaUs, UINT24_MAX);
  const sysCpuUs = clampUint(metrics.sysCpuDeltaUs, UINT24_MAX);
  const involSwitches = clampUint(metrics.involCtxSwitches, UINT11_MAX);
  const heapUsedKb = clampUint(metrics.heapUsedKb, UINT21_MAX);
  const rssKb = clampUint(metrics.rssKb, UINT24_MAX);
  const clampedHostPct =
    metrics.hostCpuBusyPct < 0 ? -1 : Math.min(PERCENT_SCALE, Math.max(0, Math.round(metrics.hostCpuBusyPct)));
  const encodedHostPct = (clampedHostPct + 1) & BYTE_MASK;

  outVec[0] = DEFAULT_CAM_ID;
  outVec[1] = metrics.flags;
  outVec[2] = heapUsedKb | (involSwitches << INVOL_SWITCH_SHIFT) | 0;
  outVec[3] = loopP99Us | ((rssKb & BYTE_MASK) << TOP_BYTE_SHIFT) | 0;
  outVec[4] = loopMaxUs | (((rssKb >>> BYTE_SHIFT_8) & BYTE_MASK) << TOP_BYTE_SHIFT) | 0;
  outVec[5] = userCpuUs | (((rssKb >>> BYTE_SHIFT_16) & BYTE_MASK) << TOP_BYTE_SHIFT) | 0;
  outVec[6] = sysCpuUs | (encodedHostPct << TOP_BYTE_SHIFT) | 0;
}

/**
 * Unpacks a `TRACE_EVENTS.RUNTIME_1S` binary record back into its 8 exact integer metrics.
 *
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed `.ebtr` record.
 * @returns {Runtime1sMetrics}
 */
function unpackRuntime1sRecord(rec) {
  const uCorr = rec.corrId >>> 0;
  const rssLo = (rec.v0 >>> TOP_BYTE_SHIFT) & BYTE_MASK;
  const rssMid = (rec.v1 >>> TOP_BYTE_SHIFT) & BYTE_MASK;
  const rssHi = (rec.v2 >>> TOP_BYTE_SHIFT) & BYTE_MASK;
  const hostEncoded = (rec.v3 >>> TOP_BYTE_SHIFT) & BYTE_MASK;
  return Object.freeze({
    loopP99Us: rec.v0 & UINT24_MAX,
    loopMaxUs: rec.v1 & UINT24_MAX,
    userCpuDeltaUs: rec.v2 & UINT24_MAX,
    sysCpuDeltaUs: rec.v3 & UINT24_MAX,
    involCtxSwitches: uCorr >>> INVOL_SWITCH_SHIFT,
    heapUsedKb: uCorr & UINT21_MAX,
    rssKb: rssLo | (rssMid << BYTE_SHIFT_8) | (rssHi << BYTE_SHIFT_16),
    hostCpuBusyPct: hostEncoded - 1,
  });
}

/**
 * Reconstructs the 53-bit `Date.now()` epoch millisecond timestamp from a `CLOCK_SYNC` record.
 *
 * @param {{ v0: number, v1: number }} rec - Parsed `CLOCK_SYNC` `.ebtr` record.
 * @returns {number}
 */
function unpackClockSyncRecord(rec) {
  return rec.v1 * UINT32_RADIX + (rec.v0 >>> 0);
}

/**
 * Parses the aggregate `cpu  ...` line of Linux `/proc/stat` directly from `buf[0..bytesRead)`
 * without allocating strings or arrays, writing `[totalTicks, idleAllTicks]` into `outTotals`.
 *
 * @param {Buffer} buf - Reusable 512-byte `/proc/stat` buffer.
 * @param {number} bytesRead - Number of valid bytes read into `buf`.
 * @param {Float64Array} outTotals - 2-slot output array (`[totalTicks, idleTicks]`).
 * @returns {boolean} True when a valid aggregate `cpu ` header with >= 4 jiffy columns was parsed.
 */
function parseProcStatCpuBuffer(buf, bytesRead, outTotals) {
  const limit = Math.min(buf.length, bytesRead);
  if (
    limit < PROC_STAT_MIN_HEADER_BYTES ||
    buf[0] !== ASCII_LOWER_C ||
    buf[1] !== ASCII_LOWER_P ||
    buf[2] !== ASCII_LOWER_U ||
    buf[3] !== ASCII_SPACE
  ) {
    return false;
  }

  let totalTicks = 0;
  let idleTicks = 0;
  let fieldIndex = 0;
  let currentVal = 0;
  let inNumber = false;

  for (let i = PROC_STAT_START_OFFSET; i < limit; i++) {
    const ch = buf[i];
    if (ch >= ASCII_DIGIT_0 && ch <= ASCII_DIGIT_9) {
      currentVal = currentVal * DECIMAL_RADIX + (ch - ASCII_DIGIT_0);
      inNumber = true;
      continue;
    }
    if (inNumber) {
      if (fieldIndex <= PROC_STAT_MAX_TOTAL_FIELD_INDEX) {
        totalTicks += currentVal;
      }
      if (fieldIndex === PROC_STAT_IDLE_FIELD_INDEX || fieldIndex === PROC_STAT_IOWAIT_FIELD_INDEX) {
        idleTicks += currentVal;
      }
      fieldIndex += 1;
      currentVal = 0;
      inNumber = false;
    }
    if (ch === ASCII_LF || ch === ASCII_CR) {
      break;
    }
    if (ch !== ASCII_SPACE && ch !== ASCII_TAB) {
      return false;
    }
  }

  if (inNumber) {
    if (fieldIndex <= PROC_STAT_MAX_TOTAL_FIELD_INDEX) {
      totalTicks += currentVal;
    }
    if (fieldIndex === PROC_STAT_IDLE_FIELD_INDEX || fieldIndex === PROC_STAT_IOWAIT_FIELD_INDEX) {
      idleTicks += currentVal;
    }
    fieldIndex += 1;
  }

  if (fieldIndex < PROC_STAT_MIN_FIELDS) {
    return false;
  }
  outTotals[0] = totalTicks;
  outTotals[1] = idleTicks;
  return true;
}

/**
 * Reads up to 512 bytes from `/proc/stat` into `state.procStatBuf` asynchronously and computes host busy `%`.
 * Falls back permanently to `-1` when `/proc/stat` is absent or unreadable.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {(busyPct: number) => void} onDone - Completion callback receiving `0..100` or `-1`.
 */
function sampleProcStat(state, onDone) {
  if (!state.procStatAvailable) {
    onDone(-1);
    return;
  }
  if (state.procStatInFlight) {
    onDone(state.lastHostBusyPct);
    return;
  }
  state.procStatInFlight = true;
  const finishSample = (/** @type {number} */ pct) => {
    state.procStatInFlight = false;
    onDone(pct);
    while (state.inFlightWaiters.length > 0) {
      const waiter = state.inFlightWaiters.pop();
      if (waiter) waiter();
    }
  };

  state.fsImpl.open(state.procStatPath, FILE_OPEN_READ_FLAGS, (openErr, fd) => {
    if (openErr) {
      state.procStatAvailable = false;
      state.lastHostBusyPct = -1;
      finishSample(-1);
      return;
    }
    state.fsImpl.read(fd, state.procStatBuf, 0, PROC_STAT_BUF_BYTES, 0, (readErr, bytesRead) => {
      state.fsImpl.close(fd, () => {
        if (readErr || !parseProcStatCpuBuffer(state.procStatBuf, bytesRead, state.procStatTotals)) {
          state.procStatAvailable = false;
          state.lastHostBusyPct = -1;
          finishSample(-1);
          return;
        }
        const totalTicks = state.procStatTotals[0];
        const idleTicks = state.procStatTotals[1];
        const prevTotal = state.prevHostTotalTicks;
        const prevIdle = state.prevHostIdleTicks;
        state.prevHostTotalTicks = totalTicks;
        state.prevHostIdleTicks = idleTicks;

        if (prevTotal < 0 || totalTicks <= prevTotal) {
          finishSample(state.lastHostBusyPct);
          return;
        }
        const totalDelta = totalTicks - prevTotal;
        const idleDelta = Math.max(0, idleTicks - prevIdle);
        const busyDelta = Math.max(0, totalDelta - idleDelta);
        const busyPct = Math.min(PERCENT_SCALE, Math.max(0, Math.round((busyDelta * PERCENT_SCALE) / totalDelta)));
        state.lastHostBusyPct = busyPct;
        finishSample(busyPct);
      });
    });
  });
}

/**
 * Emits a `TRACE_EVENTS.CLOCK_SYNC` record carrying `Date.now()` as a low/high `i32` pair.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {number} monoMs - Monotonic reference timestamp.
 */
function emitClockSyncFromProbe(state, monoMs) {
  const wallMs = state.nowWall();
  const vec = state.emitVec;
  vec[0] = DEFAULT_CAM_ID;
  vec[1] = TRACE_FLAGS.OK;
  vec[2] = 0;
  vec[3] = wallMs | 0;
  vec[4] = Math.floor(wallMs / UINT32_RADIX) | 0;
  vec[5] = 0;
  vec[6] = 0;
  traceEmit(TRACE_EVENTS.CLOCK_SYNC, vec, monoMs);
}

/**
 * Finalizes and emits one `RUNTIME_1S` (and every-10s `CLOCK_SYNC`) snapshot once `/proc/stat` resolves.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {{
 *   monoMs: number,
 *   tickNumber: number,
 *   loopP99Us: number,
 *   loopMaxUs: number,
 *   userCpuDeltaUs: number,
 *   sysCpuDeltaUs: number,
 *   involCtxSwitches: number,
 *   heapUsedKb: number,
 *   rssKb: number,
 * }} snap - Sampled Node.js process metrics for this 1s tick.
 * @param {number} hostCpuBusyPct - Resolved `/proc/stat` busy percentage (`0..100` or `-1`).
 */
function emitRuntime1sSnapshot(state, snap, hostCpuBusyPct) {
  if (state.stopped || activeRecorder === null) {
    return;
  }
  const isStall = snap.loopMaxUs >= LOOP_STALL_THRESHOLD_US;
  if (isStall) {
    triggerTraceWindow(snap.monoMs);
  }
  packRuntime1sIntoVec(
    {
      loopP99Us: snap.loopP99Us,
      loopMaxUs: snap.loopMaxUs,
      userCpuDeltaUs: snap.userCpuDeltaUs,
      sysCpuDeltaUs: snap.sysCpuDeltaUs,
      involCtxSwitches: snap.involCtxSwitches,
      heapUsedKb: snap.heapUsedKb,
      rssKb: snap.rssKb,
      hostCpuBusyPct,
      flags: isStall ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE,
    },
    state.emitVec
  );
  traceEmit(TRACE_EVENTS.RUNTIME_1S, state.emitVec, snap.monoMs);

  if (snap.tickNumber % CLOCK_SYNC_EVERY_TICKS === 0) {
    emitClockSyncFromProbe(state, snap.monoMs);
  }
}

/**
 * Executes one `1s` runtime rollup tick across event loop delay, `resourceUsage`, `memoryUsage`, and `/proc/stat`.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 */
function runRuntime1sTick(state) {
  if (state.stopped || activeRecorder === null) {
    return;
  }
  state.tickCount += 1;
  const tickNumber = state.tickCount;
  const monoMs = state.nowPerf();

  const hist = state.loopHistogram;
  const hasSamples = hist.count > 0;
  const rawP99Ns = hasSamples ? hist.percentile(LOOP_PERCENTILE_P99) : 0;
  const rawMaxNs = hasSamples ? hist.max : 0;
  hist.reset();

  const ru = state.resourceUsage();
  const userCpuDeltaUs = Math.max(0, ru.userCPUTime - state.prevUserCpuUs);
  const sysCpuDeltaUs = Math.max(0, ru.systemCPUTime - state.prevSysCpuUs);
  const involCtxSwitches = Math.max(0, ru.involuntaryContextSwitches - state.prevInvolSwitches);
  state.prevUserCpuUs = ru.userCPUTime;
  state.prevSysCpuUs = ru.systemCPUTime;
  state.prevInvolSwitches = ru.involuntaryContextSwitches;

  const mem = state.memoryUsage();
  const snap = {
    monoMs,
    tickNumber,
    loopP99Us: Number.isFinite(rawP99Ns) ? Math.max(0, Math.round(rawP99Ns / NS_PER_US)) : 0,
    loopMaxUs: Number.isFinite(rawMaxNs) ? Math.max(0, Math.round(rawMaxNs / NS_PER_US)) : 0,
    userCpuDeltaUs,
    sysCpuDeltaUs,
    involCtxSwitches,
    heapUsedKb: Math.max(0, Math.round(mem.heapUsed / BYTES_PER_KB)),
    rssKb: Math.max(0, Math.round(mem.rss / BYTES_PER_KB)),
  };

  if (!state.procStatAvailable) {
    emitRuntime1sSnapshot(state, snap, -1);
    return;
  }
  sampleProcStat(state, (busyPct) => {
    emitRuntime1sSnapshot(state, snap, busyPct);
  });
}

/**
 * Handles `'http.server.request.start'` diagnostic events and records `HTTP_SERVER_REQ` on response completion.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {unknown} rawMsg - Diagnostic channel payload.
 */
function handleServerRequestStart(state, rawMsg) {
  if (state.stopped || !rawMsg || typeof rawMsg !== 'object') {
    return;
  }
  const msg = /** @type {Record<string, unknown>} */ (rawMsg);
  const reqObj = msg.request;
  const resObj = msg.response;
  if (!reqObj || typeof reqObj !== 'object' || !resObj || typeof resObj !== 'object') {
    return;
  }
  const req = /** @type {Record<string, unknown>} */ (reqObj);
  const res = /** @type {Record<string, unknown>} */ (resObj);
  if (typeof res.once !== 'function') {
    return;
  }

  const startMonoMs = state.nowPerf();
  const startHeapBytes = state.memoryUsage().heapUsed;
  const routeId = classifyServerRouteId(req.url);
  let completed = false;
  /** @type {(fromClose: boolean) => void} */
  let recordCompletion;

  function onFinish() {
    recordCompletion(false);
  }
  function onClose() {
    recordCompletion(true);
  }

  const detachListeners = () => {
    if (typeof res.removeListener === 'function') {
      res.removeListener('finish', onFinish);
      res.removeListener('close', onClose);
    }
  };

  /**
   * @param {boolean} fromClose - True when triggered by premature socket close.
   */
  recordCompletion = (fromClose) => {
    if (completed) {
      return;
    }
    completed = true;
    detachListeners();
    if (state.stopped || activeRecorder === null) {
      return;
    }
    const endMonoMs = state.nowPerf();
    const durationUs = Math.max(0, Math.round((endMonoMs - startMonoMs) * US_PER_MS));
    const heapDeltaKb = Math.round((state.memoryUsage().heapUsed - startHeapBytes) / BYTES_PER_KB);
    const aborted = fromClose && res.writableFinished === false;
    const statusCode = !aborted && typeof res.statusCode === 'number' ? res.statusCode | 0 : 0;
    const ua = extractUserAgentHeader(req);
    const uaStrId = ua ? internTraceString(ua) : 0;
    const isSlow = durationUs >= HTTP_SERVER_SLOW_THRESHOLD_US;
    const isOk = statusCode >= HTTP_OK_MIN && statusCode < HTTP_OK_MAX_EXCLUSIVE;
    const flags = (isOk ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) | (isSlow ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE);

    if (isSlow) {
      triggerTraceWindow(endMonoMs);
    }
    const vec = state.emitVec;
    vec[0] = DEFAULT_CAM_ID;
    vec[1] = flags;
    vec[2] = uaStrId;
    vec[3] = routeId;
    vec[4] = durationUs;
    vec[5] = heapDeltaKb;
    vec[6] = statusCode;
    traceEmit(TRACE_EVENTS.HTTP_SERVER_REQ, vec, endMonoMs);
  };

  res.once('finish', onFinish);
  res.once('close', onClose);
}

/**
 * Tracks outbound Undici request creation in `state.undiciMap` and increments `inFlightFetch`.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {unknown} rawMsg - Diagnostic channel payload.
 */
function handleUndiciCreate(state, rawMsg) {
  if (state.stopped || !rawMsg || typeof rawMsg !== 'object') {
    return;
  }
  const reqObj = /** @type {Record<string, unknown>} */ (rawMsg).request;
  if (!reqObj || typeof reqObj !== 'object') {
    return;
  }
  const req = /** @type {Record<string, unknown>} */ (reqObj);
  const origin = typeof req.origin === 'string' ? req.origin : '';
  const pathStr = typeof req.path === 'string' ? req.path : '';
  state.inFlightFetch += 1;
  state.reqSeq = (state.reqSeq + 1) >>> 0;
  state.undiciMap.set(reqObj, {
    startMonoMs: state.nowPerf(),
    targetCode: classifyHttpClientTarget(origin, pathStr, state.endpoints),
    statusCode: 0,
    seq: state.reqSeq,
  });
}

/**
 * Captures HTTP response status codes on `'undici:request:headers'` prior to body/trailer completion.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {unknown} rawMsg - Diagnostic channel payload.
 */
function handleUndiciHeaders(state, rawMsg) {
  if (state.stopped || !rawMsg || typeof rawMsg !== 'object') {
    return;
  }
  const msg = /** @type {Record<string, unknown>} */ (rawMsg);
  const reqObj = msg.request;
  const resObj = msg.response;
  if (!reqObj || typeof reqObj !== 'object' || !resObj || typeof resObj !== 'object') {
    return;
  }
  const tracked = state.undiciMap.get(reqObj);
  if (!tracked) {
    return;
  }
  const statusCode = /** @type {Record<string, unknown>} */ (resObj).statusCode;
  if (typeof statusCode === 'number') {
    tracked.statusCode = statusCode | 0;
  }
}

/**
 * Completes a tracked Undici request on `'undici:request:trailers'` or `'undici:request:error'`.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {unknown} rawMsg - Diagnostic channel payload.
 * @param {boolean} isError - True when completing via `'undici:request:error'`.
 */
function finishUndiciRequest(state, rawMsg, isError) {
  if (state.stopped || !rawMsg || typeof rawMsg !== 'object') {
    return;
  }
  const msg = /** @type {Record<string, unknown>} */ (rawMsg);
  const reqObj = msg.request;
  if (!reqObj || typeof reqObj !== 'object') {
    return;
  }
  const tracked = state.undiciMap.get(reqObj);
  if (!tracked) {
    return;
  }
  state.undiciMap.delete(reqObj);
  const inFlight = state.inFlightFetch;
  state.inFlightFetch = Math.max(0, inFlight - 1);
  if (activeRecorder === null) {
    return;
  }

  const endMonoMs = state.nowPerf();
  const durationUs = Math.max(0, Math.round((endMonoMs - tracked.startMonoMs) * US_PER_MS));
  let statusCode = -1;
  if (!isError) {
    const resObj = msg.response;
    const directStatus =
      resObj && typeof resObj === 'object' ? /** @type {Record<string, unknown>} */ (resObj).statusCode : undefined;
    statusCode =
      typeof directStatus === 'number' ? directStatus | 0 : tracked.statusCode > 0 ? tracked.statusCode : HTTP_OK_MIN;
  }
  const flags = statusCode >= HTTP_OK_MIN && statusCode < HTTP_OK_MAX_EXCLUSIVE ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  const vec = state.emitVec;
  vec[0] = DEFAULT_CAM_ID;
  vec[1] = flags;
  vec[2] = tracked.seq | 0;
  vec[3] = tracked.targetCode;
  vec[4] = durationUs;
  vec[5] = statusCode;
  vec[6] = inFlight;
  traceEmit(TRACE_EVENTS.HTTP_CLIENT_REQ, vec, endMonoMs);
}

/**
 * Processes V8 `'gc'` entries from `PerformanceObserver` and triggers the adaptive window on `>= 20ms` pauses.
 *
 * @param {AutoTraceProbeState} state - Active probe session state.
 * @param {{ getEntries: () => ReadonlyArray<unknown> }} list - Observer entry list.
 */
function handleGcEntries(state, list) {
  if (state.stopped || activeRecorder === null) {
    return;
  }
  const entries = list.getEntries();
  const heapUsedKb = Math.max(0, Math.round(state.memoryUsage().heapUsed / BYTES_PER_KB));
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object') {
      continue;
    }
    const entry = /** @type {Record<string, unknown>} */ (rawEntry);
    const rawDurationMs = typeof entry.duration === 'number' ? entry.duration : 0;
    const durationUs = Math.max(0, Math.round(rawDurationMs * US_PER_MS));
    const kind = extractGcKind(entry);
    const gcFlags = extractGcDetailFlags(entry);
    const monoMs = state.nowPerf();
    const isSlow = durationUs >= GC_SLOW_THRESHOLD_US;
    if (isSlow) {
      triggerTraceWindow(monoMs);
    }
    const vec = state.emitVec;
    vec[0] = DEFAULT_CAM_ID;
    vec[1] = isSlow ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE;
    vec[2] = 0;
    vec[3] = durationUs;
    vec[4] = kind;
    vec[5] = heapUsedKb;
    vec[6] = gcFlags;
    traceEmit(TRACE_EVENTS.V8_GC, vec, monoMs);
  }
}

/**
 * Subscribes automatic `diagnostics_channel`, `PerformanceObserver('gc')`, `monitorEventLoopDelay`,
 * and `1s` `/proc/stat` probes when an active `FlightRecorder` session is open (`false` no-op when disabled).
 *
 * @param {AutoTraceProbeOptions} [opts] - Optional probe dependency overrides for deterministic testing.
 * @returns {boolean} True when probes were activated on an open recorder session.
 */
function startAutoTraceProbes(opts = undefined) {
  stopAutoTraceProbes();
  if (activeRecorder === null || !activeRecorder.getSummary().active) {
    return false;
  }

  const fsImpl = opts && opts.fsImpl ? opts.fsImpl : fs;
  const procStatPath =
    opts && typeof opts.procStatPath === 'string' && opts.procStatPath ? opts.procStatPath : DEFAULT_PROC_STAT_PATH;
  const nowPerf = opts && opts.nowPerf ? opts.nowPerf : () => performance.now();
  const nowWall = opts && opts.nowWall ? opts.nowWall : () => Date.now();
  const memoryUsage = opts && opts.memoryUsage ? opts.memoryUsage : () => process.memoryUsage();
  const resourceUsage = opts && opts.resourceUsage ? opts.resourceUsage : () => process.resourceUsage();
  const loopHistogram =
    opts && opts.loopHistogram ? opts.loopHistogram : monitorEventLoopDelay({resolution: LOOP_DELAY_RESOLUTION_MS});
  const initialRu = resourceUsage();

  /** @type {AutoTraceProbeState} */
  const state = {
    stopped: false,
    fsImpl,
    procStatPath,
    procStatBuf: Buffer.allocUnsafe(PROC_STAT_BUF_BYTES),
    procStatTotals: new Float64Array(2),
    procStatAvailable: true,
    procStatInFlight: false,
    prevHostTotalTicks: -1,
    prevHostIdleTicks: -1,
    lastHostBusyPct: -1,
    baselinePromise: null,
    inFlightWaiters: [],
    nowPerf,
    nowWall,
    memoryUsage,
    resourceUsage,
    prevUserCpuUs: initialRu.userCPUTime,
    prevSysCpuUs: initialRu.systemCPUTime,
    prevInvolSwitches: initialRu.involuntaryContextSwitches,
    tickCount: 0,
    inFlightFetch: 0,
    reqSeq: 0,
    undiciMap: new WeakMap(),
    endpoints: resolveSafeServiceOrigins(),
    emitVec: new Int32Array(EMIT_VEC_LEN),
    loopHistogram,
    gcObserver: null,
    runtimeTimer: new ManagedTimer(),
    onHttpServerStart: (msg) => handleServerRequestStart(state, msg),
    onUndiciCreate: (msg) => handleUndiciCreate(state, msg),
    onUndiciHeaders: (msg) => handleUndiciHeaders(state, msg),
    onUndiciTrailers: (msg) => finishUndiciRequest(state, msg, false),
    onUndiciError: (msg) => finishUndiciRequest(state, msg, true),
  };

  const ObserverCtor =
    /** @type {new (cb: (list: { getEntries: () => ReadonlyArray<unknown> }) => void) => GcObserverLike} */ (
      opts && opts.PerformanceObserverImpl ? opts.PerformanceObserverImpl : PerformanceObserver
    );
  try {
    const gcObs = new ObserverCtor((list) => handleGcEntries(state, list));
    gcObs.observe({entryTypes: ['gc']});
    state.gcObserver = gcObs;
  } catch (err) {
    // Keep HTTP/CPU probes active if a restricted host runtime disables GC PerformanceObserver.
    state.gcObserver = null;
  }

  loopHistogram.enable();
  diagnosticsChannel.subscribe(CH_HTTP_SERVER_START, state.onHttpServerStart);
  diagnosticsChannel.subscribe(CH_UNDICI_CREATE, state.onUndiciCreate);
  diagnosticsChannel.subscribe(CH_UNDICI_HEADERS, state.onUndiciHeaders);
  diagnosticsChannel.subscribe(CH_UNDICI_TRAILERS, state.onUndiciTrailers);
  diagnosticsChannel.subscribe(CH_UNDICI_ERROR, state.onUndiciError);

  state.baselinePromise = new Promise((resolve) => {
    sampleProcStat(state, (busyPct) => {
      if (!state.stopped && activeRecorder !== null) {
        logTraceProbesState({
          enabled: true,
          gcEnabled: state.gcObserver !== null,
          loopDelayResolutionMs: LOOP_DELAY_RESOLUTION_MS,
          procStatAvailable: state.procStatAvailable,
          procStatPath: state.procStatPath,
          sampleIntervalMs: RUNTIME_SAMPLE_INTERVAL_MS,
        });
      }
      resolve(busyPct);
    });
  });
  state.runtimeTimer.every(RUNTIME_SAMPLE_INTERVAL_MS, () => {
    runRuntime1sTick(state);
  });

  activeProbeState = state;
  return true;
}

/**
 * Merges `resolveRuntimeEnv(process.env)` defaults with optional `initTraceSession` overrides.
 *
 * @param {ReadonlyArray<unknown>} cameras - Active camera instances or descriptors.
 * @param {InitTraceSessionOptions} [opts={}] - Optional runtime overrides.
 * @returns {FlightRecorderOptions|null}
 */
function buildSessionRecorderOptions(cameras, opts = {}) {
  const runtimeEnv = resolveRuntimeEnv(process.env);
  const traceDir = opts.traceDir !== undefined ? String(opts.traceDir).trim() : runtimeEnv.traceDir;
  if (!traceDir) {
    return null;
  }
  return {
    traceDir,
    mode: opts.mode || runtimeEnv.traceMode,
    maxMb: opts.maxMb !== undefined ? opts.maxMb : runtimeEnv.traceMaxMb,
    keepRuns: opts.keepRuns !== undefined ? opts.keepRuns : runtimeEnv.traceKeepRuns,
    maxSegmentBytes: opts.maxSegmentBytes,
    redact: opts.redact || runtimeEnv.traceRedact,
    version: opts.version || BRIDGE_VERSION,
    commit: opts.commit || BRIDGE_COMMIT,
    cameras: opts.cameras || cameras,
    epochWallMs: opts.epochWallMs,
    epochPerfMs: opts.epochPerfMs,
    fsImpl: opts.fsImpl,
  };
}

/**
 * Detaches automatic trace probes and flushes/closes the active process-wide flight recorder session, if any.
 *
 * @returns {Promise<void>}
 */
async function closeTraceSession() {
  if (activeProbeState !== null) {
    activeProbeState.runtimeTimer.clear();
    if (activeProbeState.procStatInFlight) {
      const pendingState = activeProbeState;
      await new Promise((resolve) => {
        pendingState.inFlightWaiters.push(() => resolve(null));
      });
    }
  }
  stopAutoTraceProbes();
  if (activeRecorder === null) {
    return;
  }
  const rec = activeRecorder;
  activeRecorder = null;
  await rec.close();
}

/**
 * Initializes the process-wide flight recorder session when `traceDir` (or `BRIDGE_TRACE_DIR`) is non-empty.
 *
 * @param {ReadonlyArray<unknown>} [cameras=[]] - Active camera instances or descriptors for the `.ebtr` header.
 * @param {InitTraceSessionOptions} [opts] - Optional runtime overrides (used by tests or custom harnesses).
 * @returns {Promise<FlightRecorder|null>}
 */
async function initTraceSession(cameras = [], opts = undefined) {
  await closeTraceSession();
  const recorderOpts = buildSessionRecorderOptions(cameras, opts);
  if (recorderOpts === null) {
    return null;
  }
  const recorder = new FlightRecorder(recorderOpts);
  activeRecorder = recorder;
  await recorder.open();
  if ((!opts || opts.autoProbes !== false) && recorder.getSummary().active) {
    startAutoTraceProbes(opts ? opts.probeOpts : undefined);
    if (activeProbeState !== null && activeProbeState.baselinePromise !== null) {
      await activeProbeState.baselinePromise;
    }
  } else if (opts && opts.autoProbes === false && recorder.getSummary().active) {
    logTraceProbesState({enabled: false});
  }
  return recorder;
}

module.exports = {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  SCENE_TAGS,
  HTTP_TRACE_ROUTES,
  HTTP_CLIENT_TARGETS,
  FlightRecorder,
  createFlightRecorder,
  hashYuvFrame64,
  unpackRuntime1sRecord,
  unpackClockSyncRecord,
  startAutoTraceProbes,
  stopAutoTraceProbes,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
  getTraceSummary,
  initTraceSession,
  closeTraceSession,
};
