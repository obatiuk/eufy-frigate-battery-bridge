// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Persistent per-camera FFmpeg RTSP encoder, drain-aware frame pipe,
 * hardware acceleration fallback, and continuous A/V tickers.
 */
'use strict';

const {spawn} = require('node:child_process');
const {
  cfg,
  W,
  H,
  LIVE_FPS,
  IDLE_FPS,
  AUDIO,
  RATE,
  AUDIO_TICK,
  AUDIO_CHUNK,
  SILENCE,
  SHORT_KEYFRAME_BURST_MS,
  STDERR_TAIL_MAX_CHARS,
  HWACCEL_MODES,
  ACTIVE_HWACCEL,
  HWACCEL_DEVICE,
} = require('../config');
const {log, formatErrorMessage, extractFfmpegStderrLines} = require('../logger');
const {
  DEFAULT_LIVE_FRAME_PACE_MS,
  DEFAULT_ENCODER_WEDGED_TIMEOUT_MS,
  computeRawvideoThreadQueueSize,
} = require('../domain/camera/frame-pipeline');
const {ManagedTimer, computeBackoffMs} = require('../domain/timers');
const {renderCameraCards, renderLiveFrameWithCard} = require('../overlay/card-renderer');
const {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  SCENE_TAGS,
  hashYuvFrame64,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
} = require('../trace');
const {DEFAULT_VIDEO_COLOR_RANGE, DEFAULT_VIDEO_COLOR_SPACE, FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} Camera */

const DOWNLOAD_PACE_LEAD_MS = 4;
const FRESH_FRAME_MAX_AGE_MS = 2000;
const LIVE_HEARTBEAT_WRITE_MS = 200;
const DRAIN_BACKPRESSURE_TRACE_GATE_MS = 50;
const HWACCEL_FAIL_WINDOW_MS = 5000;
const HWACCEL_FALLBACK_RESTART_MS = 1000;
const ENCODER_DROP_MIN_UPTIME_MS = 10000;
const ENCODER_RESTART_DELAY_MS = 3000;
const ENCODER_MAX_RESTART_DELAY_MS = 30000;
const OFFLINE_SNAPSHOT_SEED_MS = 6000;
const OFFLINE_SNAPSHOT_MAX_WAIT_MS = 30000;
const MS_PER_SECOND = 1000;
const WRITE_STATE_COMBINATIONS = 8;
const WRITE_LIVE_BIT = 4;
const WRITE_CHANGED_BIT = 2;
const WRITE_BURST_BIT = 1;
const WRITE_OPTS_BY_MASK = Object.freeze(
  Array.from({length: WRITE_STATE_COMBINATIONS}, (_, mask) =>
    Object.freeze({
      isLive: Boolean(mask & WRITE_LIVE_BIT),
      stateChanged: Boolean(mask & WRITE_CHANGED_BIT),
      inBurst: Boolean(mask & WRITE_BURST_BIT),
      liveFps: LIVE_FPS,
      idleFps: IDLE_FPS,
      downloadPaceLeadMs: DOWNLOAD_PACE_LEAD_MS,
      liveHeartbeatWriteMs: LIVE_HEARTBEAT_WRITE_MS,
    })
  )
);
const HWACCEL_FAILURE_STDERR_REGEX = new RegExp(
  [
    'vaapi',
    'qsv',
    'nvenc',
    'v4l2m2m',
    'hwupload',
    'init_hw_device',
    '/dev/dri',
    'libva',
    'cuda',
    '\\bmfx\\b',
    'AVHW(?:Device|Frames)Context',
    'Device creation failed',
    'Function not implemented',
  ].join('|'),
  'i'
);
const VAAPI_VBR_UNSUPPORTED_STDERR_REGEX = /rc_mode|rate control|VBR.*not supported|Constant QP/i;
const RTSP_NETWORK_STDERR_REGEX = /\[(?:rtsp|tcp)\b|Connection refused|Broken pipe/i;
const MIN_GOP_FRAMES = 4;
const AUDIO_BITRATE = '32k';
const RAW_PIPE_PROBESIZE_BYTES = '32';
const ZERO_ANALYZE_DURATION = '0';
const ZERO_MUX_MAX_DELAY = '0';
const RAWVIDEO_THREAD_QUEUE_SIZE = String(computeRawvideoThreadQueueSize(LIVE_FPS, AUDIO_TICK));
const AUDIO_PIPE_THREAD_QUEUE_SIZE = '8';
const ENC_STATS_PERIOD_SECS = '0.5';
const ENC_PROGRESS_PIPE_SPEC = 'pipe:4';
const ENC_AUDIO_STDIN_FD = 3;
const ENC_PROGRESS_STDOUT_FD = 4;
const TRACE_EMIT_VEC_LEN = 7;
const TRACE_HASH_PAIR_LEN = 2;
const DEFAULT_TRACE_CAM_ID = 255;
const LUMA_PLANE_BYTES = W * H;
const US_PER_MS = 1000;
const BYTES_PER_KB = 1024;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_BYTES_PER_MS = (RATE * PCM_BYTES_PER_SAMPLE) / MS_PER_SECOND;
const TICK_JITTER_ANOMALY_US = 50000;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;
const BYTE_SHIFT_8 = 8;
const WORD_SHIFT_16 = 16;
const SKIP_REASON_BACKPRESSURE = 1;
const SKIP_REASON_PACE = 3;
const PROGRESS_LINE_BUF_BYTES = 64;
const MAX_STDERR_TRACE_BUFFER_CHARS = 512;
const DECIMAL_RADIX = 10;
const TENTHS_SCALE = 10;
const ASCII_LF = 0x0a;
const ASCII_CR = 0x0d;
const ASCII_SPACE = 0x20;
const ASCII_MINUS = 0x2d;
const ASCII_DOT = 0x2e;
const ASCII_DIGIT_0 = 0x30;
const ASCII_DIGIT_5 = 0x35;
const ASCII_DIGIT_9 = 0x39;
const PROGRESS_KEY_FRAME = Buffer.from('frame=', 'ascii');
const PROGRESS_KEY_OUT_TIME_US = Buffer.from('out_time_us=', 'ascii');
const PROGRESS_KEY_TOTAL_SIZE = Buffer.from('total_size=', 'ascii');
const PROGRESS_KEY_STREAM_Q = Buffer.from('stream_0_0_q=', 'ascii');
const PROGRESS_KEY_SHORT_Q = Buffer.from('q=', 'ascii');
const PROGRESS_KEY_DUP_FRAMES = Buffer.from('dup_frames=', 'ascii');
const PROGRESS_KEY_DROP_FRAMES = Buffer.from('drop_frames=', 'ascii');
const PROGRESS_KEY_END_MARKER = Buffer.from('progress=', 'ascii');
const STDERR_LINE_SPLIT_REGEX = /\r\n|\r|\n/;
const ENC_STDERR_BOILERPLATE_REGEX = new RegExp(
  '^\\s*(?:Conversion failed!|Error opening (?:input|output)(?:\\s+files?\\b|\\s*:)|' +
    '(?:frame|size)=\\s*\\S+|' +
    '\\[out#\\d+\\/[^\\]]+\\]\\s+(?:video:\\S+\\s+audio:\\S+.*muxing overhead:|' +
    'Nothing was written into output file\\b)|' +
    '(?:\\[vf#\\d+:\\d+\\]\\s+)?More than \\d+ frames duplicated\\b|' +
    'amdgpu:\\s+os_same_file_description\\b|' +
    'If they do, bad things may happen!)',
  'i'
);
const ENC_STDERR_SECONDARY_WRAPPER_REGEX = new RegExp(
  '^(?:\\[(?:in|out)#\\d+(?:\\/[^\\s\\]]+)?\\s*@\\s*0x[0-9a-f]+\\]\\s*Error ' +
    '(?:opening (?:input|output)|muxing a packet)\\b|' +
    '\\[vf#\\d+:\\d+\\s*@\\s*0x[0-9a-f]+\\]\\s*Cannot determine format of input \\d+:\\d+ after EOF\\b|' +
    '\\[(?:vf|af|vost|aost|vist|aist)#[^\\]]+\\]\\s*(?:\\[(?:dec|enc):[^\\]]+\\]\\s*)?(?:Error ' +
    '(?:submitting a packet to the muxer|initializing output stream|decoding\\s*frames?)\\b|' +
    'Could not open encoder before EOF\\b))|\\b(?:Task finished with error code\\b|Terminating thread\\b)',
  'i'
);
const ENC_STDERR_ANOMALY_REGEX = new RegExp(
  [
    'non-monotonic dts',
    'vbv',
    'buffer underflow',
    'rc buffer',
    'queue input is backward',
    'vaapi',
    'qsv',
    'nvenc',
    'v4l2m2m',
    'hwupload',
    'init_hw_device',
    'AVHW(?:Device|Frames)Context',
    'Device creation failed',
  ].join('|'),
  'i'
);
const encoderTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;
const encoderHashPair = TRACE_ENABLED ? new Int32Array(TRACE_HASH_PAIR_LEN) : null;

/**
 * @typedef {{
 *   lineBuf: Uint8Array,
 *   lineLen: number,
 *   lineOverflow: boolean,
 *   frame: number,
 *   outTimeUs: number,
 *   outTimeMs: number,
 *   totalSizeBytes: number,
 *   totalSizeKB: number,
 *   qTenths: number,
 *   dupFrames: number,
 *   dropFrames: number,
 *   dupDropPacked: number,
 * }} EncoderProgressParserState
 */

/**
 * @typedef {{
 *   failures: number,
 *   vaapiCqpFallback: boolean,
 *   retryTimer: ManagedTimer,
 *   drainTimer: ManagedTimer,
 *   spawnMonoMs: number,
 *   lastWriteMonoMs: number,
 *   backpressureSinceMonoMs: number,
 *   audioBytesWritten: number,
 *   drainExpectedMonoMs: number,
 *   drainWaitMs: number,
 * }} EncoderRetryState
 */

/** @type {(() => void)|null} */
let onEncoderDropCallback = null;
let isShuttingDownFn = () => false;
/** @type {typeof spawn} */
let encoderSpawnFn = spawn;
/** @type {WeakMap<Camera, EncoderRetryState>} */
const encoderRetryStateByCam = new WeakMap();
/** @type {Set<ManagedTimer>} */
const activeDrainTimers = new Set();
const ignoreEncoderPipeError = () => {};

/**
 * Registers lifecycle callbacks used by the encoder manager when an established
 * encoder process exits or when checking shutdown state.
 *
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   onEncoderDrop?: () => void,
 *   spawn?: typeof spawn | null
 * }} [hooks={}] - Lifecycle hooks.
 */
function configureEncoderHooks(hooks = {}) {
  if (typeof hooks.isShuttingDown === 'function') {
    isShuttingDownFn = hooks.isShuttingDown;
  }
  if (typeof hooks.onEncoderDrop === 'function') {
    onEncoderDropCallback = hooks.onEncoderDrop;
  }
  if (hooks.spawn === null) {
    encoderSpawnFn = spawn;
  } else if (typeof hooks.spawn === 'function') {
    encoderSpawnFn = hooks.spawn;
  }
}

/**
 * Returns or initializes the per-camera encoder spawn retry, post-drain timer, and flight-recorder timing state.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {EncoderRetryState}
 */
function getEncoderRetryState(cam) {
  let state = encoderRetryStateByCam.get(cam);
  if (!state) {
    state = {
      failures: 0,
      vaapiCqpFallback: false,
      retryTimer: new ManagedTimer(),
      drainTimer: new ManagedTimer(),
      spawnMonoMs: 0,
      lastWriteMonoMs: 0,
      backpressureSinceMonoMs: 0,
      audioBytesWritten: 0,
      drainExpectedMonoMs: 0,
      drainWaitMs: 0,
    };
    encoderRetryStateByCam.set(cam, state);
  }
  return state;
}

/**
 * Clamps a numeric value into `[0, maxVal]` as an unsigned integer.
 *
 * @param {number} val - Candidate value.
 * @param {number} maxVal - Inclusive upper bound.
 * @returns {number}
 */
function clampTraceUint(val, maxVal) {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Math.min(maxVal, Math.round(val));
}

/**
 * Resolves the active session ID for a camera (`0` when idle so sleeping encoder frames do not inherit stale IDs).
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveActiveSessionId(cam) {
  return cam.isSessionActive() ? cam.getSession().getId() : 0;
}

/**
 * Resolves the compact `SCENE_TAGS` code describing the selected encoder frame and live overlay state.
 *
 * @param {Camera} cam - Camera state object.
 * @param {{ frame: Uint8Array|null, outFrame: Uint8Array|null, isLive: boolean, now: number }} sel - Frame context.
 * @returns {number}
 */
function resolveEncoderSceneTag(cam, sel) {
  const {frame, outFrame, isLive, now} = sel;
  if (!frame) {
    return SCENE_TAGS.UNKNOWN;
  }
  const frames = cam.getFrames();
  const card = cam.getCard();
  if (isLive) {
    if (
      !frames.hasFreshFrame(now, FRESH_FRAME_MAX_AGE_MS) ||
      (cam.isBackfillPlayback() &&
        cam.getBackfill().isFinished() &&
        !cam.hasBufferedBackfillFrames() &&
        !frames.isFrameNew())
    ) {
      return SCENE_TAGS.SNAPSHOT_FALLBACK;
    }
    return outFrame !== frame ? SCENE_TAGS.LIVE_CARD : SCENE_TAGS.RAW_LIVE;
  }
  if (card.isLiveCardSuppressed() && frame === frames.getLastFrame()) {
    return SCENE_TAGS.CARD_SUPPRESSED;
  }
  if (cam.isSeedingOfflineSnapshot()) {
    return SCENE_TAGS.SNAPSHOT_FALLBACK;
  }
  if (frame === card.peekWakingBuffer()) {
    return SCENE_TAGS.CARD_WAKING;
  }
  if (frame === card.peekBusyBuffer()) {
    return SCENE_TAGS.CARD_BUSY;
  }
  if (frame === card.getAsleepBuffer()) {
    return SCENE_TAGS.CARD_ASLEEP;
  }
  return SCENE_TAGS.UNKNOWN;
}

/**
 * Allocates a reusable in-place FFmpeg encoder `-progress` parser state (`64 B` scratch line buffer, `0` chunk allocs).
 *
 * @returns {EncoderProgressParserState}
 */
function createEncoderProgressState() {
  return {
    lineBuf: new Uint8Array(PROGRESS_LINE_BUF_BYTES),
    lineLen: 0,
    lineOverflow: false,
    frame: 0,
    outTimeUs: 0,
    outTimeMs: 0,
    totalSizeBytes: 0,
    totalSizeKB: 0,
    qTenths: 0,
    dupFrames: 0,
    dropFrames: 0,
    dupDropPacked: 0,
  };
}

/**
 * Returns true when `lineBuf[0..lineLen)` begins with `keyBytes` and has at least 1 value byte after `=`.
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @param {Uint8Array} keyBytes - ASCII key prefix ending with `=`.
 * @returns {boolean}
 */
function matchesProgressKey(lineBuf, lineLen, keyBytes) {
  const keyLen = keyBytes.length;
  if (lineLen <= keyLen) {
    return false;
  }
  for (let i = 0; i < keyLen; i++) {
    if (lineBuf[i] !== keyBytes[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Parses an optional-space, optional-minus decimal integer from `lineBuf[startIdx..lineLen)` without allocating.
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} startIdx - Index immediately following `=`.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @returns {number}
 */
function parseSignedProgressInt(lineBuf, startIdx, lineLen) {
  let idx = startIdx;
  while (idx < lineLen && lineBuf[idx] === ASCII_SPACE) {
    idx++;
  }
  let sign = 1;
  if (idx < lineLen && lineBuf[idx] === ASCII_MINUS) {
    sign = -1;
    idx++;
  }
  let value = 0;
  let digits = 0;
  while (idx < lineLen) {
    const ch = lineBuf[idx];
    if (ch < ASCII_DIGIT_0 || ch > ASCII_DIGIT_9) {
      break;
    }
    value = value * DECIMAL_RADIX + (ch - ASCII_DIGIT_0);
    digits++;
    idx++;
  }
  return digits > 0 ? sign * value : Number.NaN;
}

/**
 * Parses a fixed-point quantizer value (`23.4` -> `234`, `-1.0` -> `-10`) in tenths without allocating.
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} startIdx - Index immediately following `=`.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @returns {number}
 */
function parseSignedProgressTenths(lineBuf, startIdx, lineLen) {
  let idx = startIdx;
  while (idx < lineLen && lineBuf[idx] === ASCII_SPACE) {
    idx++;
  }
  let sign = 1;
  if (idx < lineLen && lineBuf[idx] === ASCII_MINUS) {
    sign = -1;
    idx++;
  }
  let whole = 0;
  let digits = 0;
  while (idx < lineLen) {
    const ch = lineBuf[idx];
    if (ch < ASCII_DIGIT_0 || ch > ASCII_DIGIT_9) {
      break;
    }
    whole = whole * DECIMAL_RADIX + (ch - ASCII_DIGIT_0);
    digits++;
    idx++;
  }
  let tenths = 0;
  if (idx < lineLen && lineBuf[idx] === ASCII_DOT) {
    idx++;
    if (idx < lineLen && lineBuf[idx] >= ASCII_DIGIT_0 && lineBuf[idx] <= ASCII_DIGIT_9) {
      tenths = lineBuf[idx] - ASCII_DIGIT_0;
      digits++;
      idx++;
      if (idx < lineLen && lineBuf[idx] >= ASCII_DIGIT_5 && lineBuf[idx] <= ASCII_DIGIT_9) {
        tenths += 1;
      }
    }
  }
  return digits > 0 ? sign * (whole * TENTHS_SCALE + tenths) : Number.NaN;
}

/**
 * Updates `state` from one completed `-progress` line in `state.lineBuf[0..state.lineLen)`, returning true on
 * `progress=continue` or `progress=end` block completion.
 *
 * @param {EncoderProgressParserState} state - Mutable progress parser state.
 * @returns {boolean}
 */
function applyEncoderProgressLine(state) {
  const {lineBuf, lineLen} = state;
  if (matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_FRAME)) {
    const parsed = parseSignedProgressInt(lineBuf, PROGRESS_KEY_FRAME.length, lineLen);
    if (!Number.isNaN(parsed)) {
      state.frame = parsed;
    }
    return false;
  }
  if (matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_OUT_TIME_US)) {
    const parsed = parseSignedProgressInt(lineBuf, PROGRESS_KEY_OUT_TIME_US.length, lineLen);
    state.outTimeUs = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
    return false;
  }
  if (matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_TOTAL_SIZE)) {
    const parsed = parseSignedProgressInt(lineBuf, PROGRESS_KEY_TOTAL_SIZE.length, lineLen);
    state.totalSizeBytes = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
    return false;
  }
  const qPrefixLen = matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_STREAM_Q)
    ? PROGRESS_KEY_STREAM_Q.length
    : matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_SHORT_Q)
      ? PROGRESS_KEY_SHORT_Q.length
      : 0;
  if (qPrefixLen > 0) {
    const parsed = parseSignedProgressTenths(lineBuf, qPrefixLen, lineLen);
    state.qTenths = Number.isNaN(parsed) ? 0 : parsed;
    return false;
  }
  if (matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_DUP_FRAMES)) {
    const parsed = parseSignedProgressInt(lineBuf, PROGRESS_KEY_DUP_FRAMES.length, lineLen);
    state.dupFrames = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
    return false;
  }
  if (matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_DROP_FRAMES)) {
    const parsed = parseSignedProgressInt(lineBuf, PROGRESS_KEY_DROP_FRAMES.length, lineLen);
    state.dropFrames = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
    return false;
  }
  if (!matchesProgressKey(lineBuf, lineLen, PROGRESS_KEY_END_MARKER)) {
    return false;
  }
  state.outTimeMs = Math.round(state.outTimeUs / US_PER_MS);
  state.totalSizeKB = state.totalSizeBytes > 0 ? Math.round(state.totalSizeBytes / BYTES_PER_KB) : 0;
  state.dupDropPacked =
    ((clampTraceUint(state.dupFrames, UINT16_MASK) << WORD_SHIFT_16) |
      clampTraceUint(state.dropFrames, UINT16_MASK)) >>>
    0;
  return true;
}

/**
 * Parses arbitrary FFmpeg encoder `-progress` byte chunks in place with zero heap allocations, invoking `onBlock`
 * once per completed `progress=` block with the updated `state`.
 *
 * @param {Uint8Array} chunk - Raw `-progress` pipe chunk.
 * @param {EncoderProgressParserState} state - Per-encoder parser state from `createEncoderProgressState()`.
 * @param {(state: EncoderProgressParserState) => void} onBlock - Block completion callback.
 * @returns {number} Number of completed blocks emitted from `chunk`.
 */
function consumeEncoderProgressChunk(chunk, state, onBlock) {
  let completedBlocks = 0;
  const len = chunk ? chunk.length : 0;
  for (let i = 0; i < len; i++) {
    const ch = chunk[i];
    if (ch === ASCII_CR) {
      continue;
    }
    if (ch !== ASCII_LF) {
      if (!state.lineOverflow) {
        if (state.lineLen < PROGRESS_LINE_BUF_BYTES) {
          state.lineBuf[state.lineLen++] = ch;
        } else {
          state.lineOverflow = true;
        }
      }
      continue;
    }
    if (!state.lineOverflow && state.lineLen > 0 && applyEncoderProgressLine(state)) {
      completedBlocks++;
      onBlock(state);
    }
    state.lineLen = 0;
    state.lineOverflow = false;
  }
  return completedBlocks;
}

/**
 * Unpacks a `TRACE_EVENTS.ENC_STDIN_WRITE` binary record into its constituent timing, hash, and scene fields.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   sessionId: number,
 *   frameHash32: number,
 *   interWriteDeltaUs: number,
 *   sceneTag: number,
 *   meanY: number,
 *   overlayRenderUs: number,
 *   writeCallUs: number,
 *   backpressured: boolean,
 * }>}
 */
function unpackEncStdinWriteRecord(rec) {
  return Object.freeze({
    sessionId: rec.corrId >>> 0,
    frameHash32: rec.v0 | 0,
    interWriteDeltaUs: rec.v1 | 0,
    sceneTag: rec.v2 & BYTE_MASK,
    meanY: (rec.v2 >>> BYTE_SHIFT_8) & BYTE_MASK,
    overlayRenderUs: rec.v3 & UINT16_MASK,
    writeCallUs: (rec.v3 >>> WORD_SHIFT_16) & UINT16_MASK,
    backpressured: (rec.flags & TRACE_FLAGS.BACKPRESSURED) !== 0,
  });
}

/**
 * Unpacks a `TRACE_EVENTS.ENC_PROGRESS` binary record into its constituent FFmpeg muxer progress metrics.
 *
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   frame: number,
 *   outTimeMs: number,
 *   totalSizeKB: number,
 *   qTenths: number,
 *   dupDropPacked: number,
 *   dupFrames: number,
 *   dropFrames: number,
 * }>}
 */
function unpackEncProgressRecord(rec) {
  const packed = rec.corrId >>> 0;
  return Object.freeze({
    frame: rec.v0 | 0,
    outTimeMs: rec.v1 | 0,
    totalSizeKB: rec.v2 | 0,
    qTenths: rec.v3 | 0,
    dupDropPacked: packed,
    dupFrames: (packed >>> WORD_SHIFT_16) & UINT16_MASK,
    dropFrames: packed & UINT16_MASK,
  });
}

/**
 * Emits a ticker scheduling jitter trace event (`TICK_VIDEO`, `TICK_CATCHUP`, `TICK_DRAIN`, `TICK_AUDIO`) and opens
 * the adaptive trace window when `jitterUs >= 50_000`.
 *
 * @param {number} eventId - Ticker `TRACE_EVENTS` identifier.
 * @param {number} monoMs - Observed wakeup monotonic timestamp in milliseconds.
 * @param {{ camId: number, corrId: number, expectedMonoMs: number, intervalUs: number, auxCount: number }} meta
 *   - Expected schedule metadata.
 */
function emitTickerJitterTrace(eventId, monoMs, meta) {
  if (!encoderTraceVec) {
    return;
  }
  const jitterUs = Math.max(0, Math.round((monoMs - meta.expectedMonoMs) * US_PER_MS));
  const isAnomaly = jitterUs >= TICK_JITTER_ANOMALY_US;
  if (isAnomaly) {
    triggerTraceWindow(monoMs);
  }
  encoderTraceVec[0] = meta.camId;
  encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.OK;
  encoderTraceVec[2] = meta.corrId;
  encoderTraceVec[3] = jitterUs;
  encoderTraceVec[4] = meta.intervalUs;
  encoderTraceVec[5] = meta.auxCount;
  encoderTraceVec[6] = 0;
  traceEmit(eventId, encoderTraceVec, monoMs);
}

/**
 * Emits `TRACE_EVENTS.ENC_FRAME_SKIP` when an encoder frame write is skipped while active or backpressured.
 *
 * @param {Camera} cam - Camera state object.
 * @param {{ reason: number, flags: number, monoMs?: number }} skipMeta - Skip reason and bitmask flags.
 */
function emitEncFrameSkipTrace(cam, skipMeta) {
  if (!encoderTraceVec) {
    return;
  }
  const frames = cam.getFrames();
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] = skipMeta.flags;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = 0;
  encoderTraceVec[4] = frames.getBufferedLiveFrameCount();
  encoderTraceVec[5] = cam.getBackfill().getBufferedFrames().length;
  encoderTraceVec[6] = skipMeta.reason;
  traceEmit(TRACE_EVENTS.ENC_FRAME_SKIP, encoderTraceVec, skipMeta.monoMs);
}

/**
 * Records frame timing, YUV420p hash, sceneTag, and backpressure state for a single `ENC_STDIN_WRITE`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {{
 *   frame: Uint8Array|null,
 *   outFrame: Uint8Array,
 *   isLive: boolean,
 *   inBurst: boolean,
 *   isFirstWrite: boolean,
 *   now: number,
 *   overlayRenderUs: number,
 *   writeStartMonoMs: number,
 *   writeEndMonoMs: number,
 * }} ctx - Frame write context.
 */
function emitEncStdinWriteTrace(cam, ctx) {
  if (!encoderTraceVec || !encoderHashPair) {
    return;
  }
  const frames = cam.getFrames();
  const retryState = getEncoderRetryState(cam);
  if (retryState.spawnMonoMs <= 0) {
    retryState.spawnMonoMs = ctx.writeStartMonoMs;
  }
  const interWriteDeltaUs =
    !ctx.isFirstWrite && retryState.lastWriteMonoMs > 0
      ? Math.max(0, Math.round((ctx.writeStartMonoMs - retryState.lastWriteMonoMs) * US_PER_MS))
      : 0;
  retryState.lastWriteMonoMs = ctx.writeStartMonoMs;

  const backpressured = frames.isEncoderStdinBackpressured();
  if (backpressured) {
    if (retryState.backpressureSinceMonoMs <= 0) {
      retryState.backpressureSinceMonoMs = ctx.writeEndMonoMs;
    }
  } else {
    retryState.backpressureSinceMonoMs = 0;
  }
  const writeCallUs = Math.max(0, Math.round((ctx.writeEndMonoMs - ctx.writeStartMonoMs) * US_PER_MS));
  const sceneTag = resolveEncoderSceneTag(cam, {
    frame: ctx.frame,
    outFrame: ctx.outFrame,
    isLive: ctx.isLive,
    now: ctx.now,
  });
  hashYuvFrame64(ctx.outFrame, LUMA_PLANE_BYTES, encoderHashPair);

  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] =
    TRACE_FLAGS.OK |
    (backpressured ? TRACE_FLAGS.BACKPRESSURED : TRACE_FLAGS.NONE) |
    (ctx.inBurst ? TRACE_FLAGS.KEYFRAME : TRACE_FLAGS.NONE);
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = encoderHashPair[0];
  encoderTraceVec[4] = interWriteDeltaUs;
  encoderTraceVec[5] = (sceneTag & BYTE_MASK) | ((encoderHashPair[1] & BYTE_MASK) << BYTE_SHIFT_8);
  encoderTraceVec[6] =
    clampTraceUint(ctx.overlayRenderUs, UINT16_MASK) | (clampTraceUint(writeCallUs, UINT16_MASK) << WORD_SHIFT_16) | 0;
  traceEmit(TRACE_EVENTS.ENC_STDIN_WRITE, encoderTraceVec, ctx.writeStartMonoMs);
}

/**
 * Attaches a no-op `'error'` guard onto a child stdio pipe when supported.
 *
 * @param {unknown} stream - Candidate readable/writable stream or mock EventEmitter.
 */
function bindEncoderPipeErrorGuard(stream) {
  if (stream && typeof stream === 'object' && 'on' in stream && typeof stream.on === 'function') {
    stream.on('error', ignoreEncoderPipeError);
  }
}

/**
 * Reads an indexed stdio stream from a ChildProcess or mock handle safely.
 *
 * @param {{ stdio?: ReadonlyArray<unknown> }|null|undefined} proc - Child process or test double.
 * @param {number} fdIndex - File descriptor index (`3` or `4`).
 * @returns {import("node:events").EventEmitter|null}
 */
function getEncoderStdioStream(proc, fdIndex) {
  if (!proc || !Array.isArray(proc.stdio)) {
    return null;
  }
  const candidate = proc.stdio[fdIndex];
  if (candidate && typeof candidate === 'object' && 'on' in candidate && typeof candidate.on === 'function') {
    return /** @type {import("node:events").EventEmitter} */ (candidate);
  }
  return null;
}

/**
 * Attaches an in-place `-progress pipe:4` listener onto `enc` emitting `TRACE_EVENTS.ENC_PROGRESS`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("child_process").ChildProcess} enc - Spawned encoder process.
 */
function attachEncoderProgressTracer(cam, enc) {
  const progressStream = getEncoderStdioStream(enc, ENC_PROGRESS_STDOUT_FD);
  if (!progressStream) {
    return;
  }
  bindEncoderPipeErrorGuard(progressStream);
  const progressState = createEncoderProgressState();
  const frames = cam.getFrames();
  progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
    consumeEncoderProgressChunk(chunk, progressState, (snap) => {
      if (!encoderTraceVec) {
        return;
      }
      encoderTraceVec[0] = frames.getTraceCamId();
      encoderTraceVec[1] = snap.dropFrames > 0 ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK;
      encoderTraceVec[2] = snap.dupDropPacked | 0;
      encoderTraceVec[3] = snap.frame;
      encoderTraceVec[4] = snap.outTimeMs;
      encoderTraceVec[5] = snap.totalSizeKB;
      encoderTraceVec[6] = snap.qTenths;
      traceEmit(TRACE_EVENTS.ENC_PROGRESS, encoderTraceVec);
    });
  });
}

/**
 * Interns non-boilerplate FFmpeg encoder `stderr` lines (`Non-monotonic DTS`, VBV, `hwaccel`, etc.) into `ENC_STDERR`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("child_process").ChildProcess} enc - Spawned encoder process.
 * @param {string} hwMode - Active hardware acceleration mode (`''` for software).
 */
function attachEncoderStderrTracer(cam, enc, hwMode) {
  if (!enc || !enc.stderr || typeof enc.stderr.on !== 'function') {
    return;
  }
  const frames = cam.getFrames();
  const hwFlag = hwMode ? 1 : 0;
  let pendingLine = '';
  const flushStderrLine = (/** @type {string} */ rawLine) => {
    if (ENC_STDERR_BOILERPLATE_REGEX.test(rawLine)) {
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || ENC_STDERR_BOILERPLATE_REGEX.test(trimmed) || ENC_STDERR_SECONDARY_WRAPPER_REGEX.test(trimmed)) {
      return;
    }
    const cleanedLines = extractFfmpegStderrLines(trimmed);
    for (const cleanLine of cleanedLines) {
      if (
        !ENC_STDERR_BOILERPLATE_REGEX.test(cleanLine) &&
        !ENC_STDERR_SECONDARY_WRAPPER_REGEX.test(cleanLine) &&
        encoderTraceVec
      ) {
        const monoMs = performance.now();
        const isAnomaly = ENC_STDERR_ANOMALY_REGEX.test(cleanLine);
        if (isAnomaly) {
          triggerTraceWindow(monoMs);
        }
        const strId = internTraceString(cleanLine);
        encoderTraceVec[0] = frames.getTraceCamId();
        encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE;
        encoderTraceVec[2] = resolveActiveSessionId(cam);
        encoderTraceVec[3] = strId;
        encoderTraceVec[4] = hwFlag;
        encoderTraceVec[5] = 0;
        encoderTraceVec[6] = 0;
        traceEmit(TRACE_EVENTS.ENC_STDERR, encoderTraceVec, monoMs);
      }
    }
  };
  enc.stderr.on('data', (/** @type {Buffer|string} */ chunk) => {
    const combined = pendingLine + String(chunk);
    const parts = combined.split(STDERR_LINE_SPLIT_REGEX);
    const tail = parts.pop() || '';
    for (const line of parts) {
      flushStderrLine(line);
    }
    pendingLine = tail.length > MAX_STDERR_TRACE_BUFFER_CHARS ? tail.slice(0, MAX_STDERR_TRACE_BUFFER_CHARS) : tail;
  });
  if (typeof enc.stderr.once === 'function') {
    enc.stderr.once('close', () => {
      if (pendingLine) {
        flushStderrLine(pendingLine);
        pendingLine = '';
      }
    });
  }
}

/**
 * Clears any pending encoder restart backoff and post-drain flush timers for a camera.
 *
 * @param {Camera} cam - Camera state object.
 */
function clearEncoderRetryTimer(cam) {
  const state = encoderRetryStateByCam.get(cam);
  if (state) {
    state.retryTimer.clear();
    state.drainTimer.clear();
    activeDrainTimers.delete(state.drainTimer);
  }
}

/**
 * Advances the buffered download frame queue by one frame at LIVE_FPS pacing when a camera
 * is replaying a post-event HomeBase clip download.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceDownloadPlaybackFrame(cam, now) {
  cam.consumeNextDownloadFrame(now, undefined, true);
}

/**
 * Advances the buffered live burst frame queue by one frame at LIVE_FPS pacing when a live
 * RTSP or P2P stream delivers multi-frame Wi-Fi/TCP bursts.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceLivePlaybackFrame(cam, now) {
  cam.consumeNextLiveFrame(now, DEFAULT_LIVE_FRAME_PACE_MS, true);
}

/**
 * Selects the source YUV420p frame buffer to feed to the camera's encoder (raw live video,
 * clean snapshot fallback, waking card, busy card, or asleep card).
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {{ frame: Uint8Array, isLive: boolean }}
 */
function selectEncoderFrame(cam, now) {
  return cam.selectEncoderFrame(now, FRESH_FRAME_MAX_AGE_MS);
}

/**
 * Maps `(isLive, stateChanged, inBurst)` booleans to a pre-frozen encoder write options entry.
 *
 * @param {boolean} isLive - Whether the selected frame is live video.
 * @param {boolean} stateChanged - Whether the source frame reference changed.
 * @param {boolean} inBurst - Whether the camera is in a keyframe burst window.
 * @returns {Readonly<{
 *   isLive: boolean,
 *   stateChanged: boolean,
 *   inBurst: boolean,
 *   liveFps: number,
 *   idleFps: number,
 *   downloadPaceLeadMs: number,
 *   liveHeartbeatWriteMs: number,
 * }>}
 */
function getWriteOptsForFlags(isLive, stateChanged, inBurst) {
  const mask = (isLive ? WRITE_LIVE_BIT : 0) | (stateChanged ? WRITE_CHANGED_BIT : 0) | (inBurst ? WRITE_BURST_BIT : 0);
  return WRITE_OPTS_BY_MASK[mask];
}

/**
 * Determines whether a frame should be written to the FFmpeg encoder stdin on the current tick.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{
 *   isLive: boolean,
 *   stateChanged: boolean,
 *   inBurst: boolean,
 *   liveFps?: number,
 *   idleFps?: number,
 *   downloadPaceLeadMs?: number,
 *   liveHeartbeatWriteMs?: number,
 * }} state - Selected frame state flags.
 * @returns {boolean}
 */
function shouldWriteEncoderFrame(cam, now, state) {
  const opts =
    typeof state.liveFps === 'number'
      ? state
      : getWriteOptsForFlags(Boolean(state.isLive), Boolean(state.stateChanged), Boolean(state.inBurst));
  return cam.shouldWriteEncoderFrame(now, opts);
}

/**
 * Handles a backpressured encoder stdin pipe on a frame tick: records trace skip/backpressure window and kills
 * wedged encoder processes exceeding `DEFAULT_ENCODER_WEDGED_TIMEOUT_MS`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function handleBackpressuredEncoderTick(cam, now) {
  const frames = cam.getFrames();
  const isWedged = frames.isEncoderWedged(now, DEFAULT_ENCODER_WEDGED_TIMEOUT_MS);
  if (TRACE_ENABLED) {
    const monoMs = performance.now();
    const retryState = getEncoderRetryState(cam);
    if (retryState.backpressureSinceMonoMs <= 0) {
      retryState.backpressureSinceMonoMs = monoMs;
    }
    const blockedMs = monoMs - retryState.backpressureSinceMonoMs;
    if (blockedMs >= DRAIN_BACKPRESSURE_TRACE_GATE_MS || isWedged) {
      triggerTraceWindow(monoMs);
      emitEncFrameSkipTrace(cam, {
        reason: SKIP_REASON_BACKPRESSURE,
        flags: TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.ANOMALY,
        monoMs,
      });
    }
  }
  if (isWedged) {
    log.error(
      cam,
      'encoder stdin wedged for >10s (initiator=bridge-watchdog, reason=encoder_stdin_backpressure), ' +
        'killing encoder process'
    );
    frames.killWedgedEncoder();
  }
}

/**
 * Pushes the appropriate video frame to a camera's persistent FFmpeg encoder stdin.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function pushFrameToEncoder(cam, now = Date.now()) {
  const frames = cam.getFrames();
  if (!frames.hasWritableEncoderStdin()) {
    return;
  }
  if (frames.isEncoderStdinBackpressured()) {
    handleBackpressuredEncoderTick(cam, now);
    return;
  }

  advanceDownloadPlaybackFrame(cam, now);
  advanceLivePlaybackFrame(cam, now);
  const {frame, isLive} = selectEncoderFrame(cam, now);
  const stateChanged = frames.hasEncoderSourceChanged(frame);
  if (stateChanged && !isLive) {
    frames.triggerKeyframeBurst(now, SHORT_KEYFRAME_BURST_MS);
  }
  const inBurst = frames.isInKeyframeBurst(now);

  if (!shouldWriteEncoderFrame(cam, now, getWriteOptsForFlags(isLive, stateChanged, inBurst))) {
    if (TRACE_ENABLED && cam.isSessionActive()) {
      emitEncFrameSkipTrace(cam, {
        reason: SKIP_REASON_PACE,
        flags: TRACE_FLAGS.NONE,
      });
    }
    return;
  }

  const card = cam.getCard();
  const needsOverlay = Boolean((isLive || card.hasDynamicOverlay()) && frame);
  if (!TRACE_ENABLED) {
    const outFrame = needsOverlay ? renderLiveFrameWithCard(cam, frame, now) : frame;
    frames.writeVideoFrame(outFrame, frame, now);
  } else {
    const isFirstWrite = frames.getLastSentFrame() === null;
    const overlayStartMonoMs = needsOverlay ? performance.now() : 0;
    const outFrame = needsOverlay ? renderLiveFrameWithCard(cam, frame, now) : frame;
    const writeStartMonoMs = performance.now();
    const overlayRenderUs = needsOverlay
      ? Math.max(0, Math.round((writeStartMonoMs - overlayStartMonoMs) * US_PER_MS))
      : 0;
    frames.writeVideoFrame(outFrame, frame, now);
    const writeEndMonoMs = performance.now();
    emitEncStdinWriteTrace(cam, {
      frame,
      outFrame,
      isLive,
      inBurst,
      isFirstWrite,
      now,
      overlayRenderUs,
      writeStartMonoMs,
      writeEndMonoMs,
    });
  }
}

/**
 * Arms a camera's post-drain timer to flush the next ready frame after `waitMs`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} waitMs - Delay in milliseconds before invoking `pushFrameToEncoder`.
 */
function armEncoderDrainTimer(cam, waitMs) {
  const frames = cam.getFrames();
  const retryState = getEncoderRetryState(cam);
  const drainTimer = retryState.drainTimer;
  const targetAt = Date.now() + waitMs;
  if (TRACE_ENABLED) {
    retryState.drainExpectedMonoMs = performance.now() + waitMs;
    retryState.drainWaitMs = waitMs;
  }
  activeDrainTimers.add(drainTimer);
  drainTimer.after(waitMs, () => {
    activeDrainTimers.delete(drainTimer);
    if (TRACE_ENABLED) {
      const monoMs = performance.now();
      emitTickerJitterTrace(TRACE_EVENTS.TICK_DRAIN, monoMs, {
        camId: frames.getTraceCamId(),
        corrId: resolveActiveSessionId(cam),
        expectedMonoMs: retryState.drainExpectedMonoMs,
        intervalUs: Math.round(retryState.drainWaitMs * US_PER_MS),
        auxCount: frames.getBufferedLiveFrameCount(),
      });
    }
    if (frames.hasEncoderProcess() && !isShuttingDownFn()) {
      pushFrameToEncoder(cam, Math.max(Date.now(), targetAt));
    }
  });
}

/**
 * Flushes ready frames on encoder stdin `'drain'` or schedules a bounded post-drain wakeup once frame pacing clears.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} drainNow - Epoch timestamp when stdin emitted `'drain'`.
 */
function handleEncoderStdinDrain(cam, drainNow) {
  const frames = cam.getFrames();
  if (TRACE_ENABLED && encoderTraceVec) {
    const drainMonoMs = performance.now();
    const retryState = getEncoderRetryState(cam);
    const blockedUs =
      retryState.backpressureSinceMonoMs > 0
        ? Math.max(0, Math.round((drainMonoMs - retryState.backpressureSinceMonoMs) * US_PER_MS))
        : 0;
    retryState.backpressureSinceMonoMs = 0;
    const isAnomaly = blockedUs >= TICK_JITTER_ANOMALY_US;
    if (isAnomaly) {
      triggerTraceWindow(drainMonoMs);
    }
    encoderTraceVec[0] = frames.getTraceCamId();
    encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY : TRACE_FLAGS.OK;
    encoderTraceVec[2] = resolveActiveSessionId(cam);
    encoderTraceVec[3] = blockedUs;
    encoderTraceVec[4] = frames.getBufferedLiveFrameCount();
    encoderTraceVec[5] = cam.getBackfill().getBufferedFrames().length;
    encoderTraceVec[6] = 0;
    traceEmit(TRACE_EVENTS.ENC_STDIN_DRAIN, encoderTraceVec, drainMonoMs);
  }
  const readyIntervalMs = cam.isBackfillPlayback() ? undefined : DEFAULT_LIVE_FRAME_PACE_MS;
  if (cam.shouldDrainEncoderOnReady(drainNow, readyIntervalMs)) {
    pushFrameToEncoder(cam, drainNow);
    return;
  }
  const waitMs = cam.resolveEncoderWakeDelayMs(drainNow);
  if (waitMs <= 0 || !cam.shouldDrainEncoderOnReady(drainNow + waitMs, readyIntervalMs)) {
    return;
  }
  armEncoderDrainTimer(cam, waitMs);
}

/**
 * Builds the video encoder codec arguments for the requested hardware acceleration mode.
 *
 * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @param {string} gop - Keyframe interval (GOP size) string.
 * @param {{
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   vaapiCqpFallback?: boolean,
 * }} [codecOpts={}] - Optional canvas dimensions, target CFR frame rate, and VA-API Constant QP fallback flag.
 * @returns {readonly string[]}
 */
function buildVideoCodecArgs(hwMode, gop, codecOpts = {}) {
  return new FfmpegArgsBuilder().withH264Codec(hwMode, gop, codecOpts).build();
}

/**
 * Builds the full FFmpeg CLI argument list for a camera's persistent RTSP encoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [hwMode=''] - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @param {{ vaapiCqpFallback?: boolean }} [opts={}] - Optional VA-API Constant QP fallback override.
 * @returns {ReadonlyArray<string>}
 */
function buildEncoderArgs(cam, hwMode = '', opts = {}) {
  const gop = String(Math.max(MIN_GOP_FRAMES, LIVE_FPS));
  const retryState = cam && typeof cam === 'object' ? encoderRetryStateByCam.get(cam) : undefined;
  const vaapiCqpFallback = Boolean(opts.vaapiCqpFallback ?? retryState?.vaapiCqpFallback);
  const builder = new FfmpegArgsBuilder()
    .hideBanner('warning')
    .withSingleFilterThreads()
    .withHwDevice(hwMode, HWACCEL_DEVICE)
    .withRawYuvInput({
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      wallclockTimestamps: true,
      threadQueueSize: RAWVIDEO_THREAD_QUEUE_SIZE,
      framerate: LIVE_FPS,
      colorRange: DEFAULT_VIDEO_COLOR_RANGE,
      colorSpace: DEFAULT_VIDEO_COLOR_SPACE,
    })
    .withSilentOrPipeAudioInput(AUDIO, {
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      sampleRate: RATE,
      threadQueueSize: AUDIO_PIPE_THREAD_QUEUE_SIZE,
    })
    .withH264Codec(hwMode, gop, {vaapiCqpFallback});

  if (AUDIO) {
    builder.option('-c:a', 'aac').option('-b:a', AUDIO_BITRATE);
  }
  builder
    .option('-max_delay', ZERO_MUX_MAX_DELAY)
    .option('-f', 'rtsp')
    .option('-rtsp_transport', 'tcp')
    .output(cfg.rtsp_publish_url.replace('{name}', () => cam.getName()));
  if (TRACE_ENABLED) {
    builder.append('-stats_period', ENC_STATS_PERIOD_SECS, '-progress', ENC_PROGRESS_PIPE_SPEC);
  }
  return builder.build();
}

/**
 * Stops a camera's persistent FFmpeg RTSP encoder when the camera is offline so go2rtc and
 * Frigate detect that the stream is offline and display Frigate's offline state.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {boolean} True if an active encoder process was stopped or newly marked paused for offline.
 */
function stopEncoder(cam) {
  clearEncoderRetryTimer(cam);
  const frames = cam.getFrames();
  const hadProcess = frames.hasEncoderProcess();
  if (hadProcess) {
    const retryState = getEncoderRetryState(cam);
    retryState.failures = 0;
    retryState.spawnMonoMs = 0;
    retryState.lastWriteMonoMs = 0;
    retryState.backpressureSinceMonoMs = 0;
    retryState.audioBytesWritten = 0;
  }
  const stopped = cam.pauseEncoderForOffline();
  const telemetry = cam.getTelemetry();
  if (stopped) {
    const reason = telemetry.getOfflineReason() || 'offline';
    const msg = hadProcess
      ? 'stopping RTSP encoder because camera is offline (' + reason + ') so Frigate marks device offline'
      : 'camera is offline (' +
        reason +
        ') with no cached snapshot to seed; keeping RTSP encoder stopped so Frigate marks device offline';
    log.warn(cam, msg);
  }
  return stopped;
}

/**
 * Emits `TRACE_EVENTS.ENC_EXIT` when a managed FFmpeg encoder child terminates or fails to spawn.
 *
 * @param {Camera} cam - Camera state object.
 * @param {EncoderRetryState|undefined} retryState - Per-camera encoder retry state.
 * @param {{ code: number|null, spawnErr: Error|null }} exitInfo - Process exit code or spawn error.
 */
function emitEncoderExitTrace(cam, retryState, exitInfo) {
  if (!encoderTraceVec) {
    return;
  }
  const frames = cam.getFrames();
  const telemetry = cam.getTelemetry();
  const exitMonoMs = performance.now();
  const exitCode = exitInfo.spawnErr ? -1 : typeof exitInfo.code === 'number' ? exitInfo.code : -1;
  const spawnMono = retryState && retryState.spawnMonoMs > 0 ? retryState.spawnMonoMs : exitMonoMs;
  const traceUptimeMs = Math.max(0, Math.round(exitMonoMs - spawnMono));
  const pausedOffline = telemetry.isDeviceOffline() && !cam.isSeedingOfflineSnapshot();
  const unexpectedExit = !isShuttingDownFn() && !pausedOffline && exitCode !== 0;
  if (unexpectedExit) {
    triggerTraceWindow(exitMonoMs);
  }
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] = unexpectedExit ? TRACE_FLAGS.ANOMALY : exitCode === 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = exitCode;
  encoderTraceVec[4] = traceUptimeMs;
  encoderTraceVec[5] = retryState ? retryState.failures : 0;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.ENC_EXIT, encoderTraceVec, exitMonoMs);
}

/**
 * Returns true when `proc.stderr` is a live Node.js Readable stream whose EOF/close event has not fired yet,
 * ensuring fast `< 5ms` FFmpeg startup exits drain buffered `stderr` diagnostics before exit classification.
 *
 * @param {import("child_process").ChildProcess} proc - Spawned encoder process or test double.
 * @returns {boolean}
 */
function hasOpenReadableStderr(proc) {
  const stderr = proc && proc.stderr;
  return stderr && typeof stderr === 'object' && 'readableEnded' in stderr
    ? Boolean(!stderr.readableEnded && !stderr.destroyed && typeof stderr.once === 'function')
    : false;
}

/** @type {(cam: Camera, resetBackoff: boolean) => number} */
let scheduleEncoderRestartBackoff;

/**
 * @type {(
 *   cam: Camera,
 *   hwMode: string,
 *   failure: { uptimeMs: number, tail: string, errSummary: string }
 * ) => boolean}
 */
let tryFallbackHwaccelEncoder;

/**
 * Spawns the persistent FFmpeg encoder process for a camera.
 *
 * @param {Camera} cam - Camera state object.
 * @param {boolean} [allowOfflineSeed=false] - Whether to allow spawning while offline for snapshot seeding.
 */
function startEncoder(cam, allowOfflineSeed = false) {
  const frames = cam.getFrames();
  const telemetry = cam.getTelemetry();
  if (isShuttingDownFn() || frames.hasEncoderProcess() || (telemetry.isDeviceOffline() && !allowOfflineSeed)) {
    return;
  }

  clearEncoderRetryTimer(cam);
  const wasPausedForOffline = !allowOfflineSeed && cam.clearEncoderOfflinePause();
  const hwMode = frames.resolveActiveHwaccel(ACTIVE_HWACCEL);
  const args = buildEncoderArgs(cam, hwMode, {vaapiCqpFallback: getEncoderRetryState(cam).vaapiCqpFallback});
  const spawnAt = Date.now();
  /** @type {import("child_process").ChildProcess} */
  let enc;
  try {
    const audioPipeSpec = AUDIO ? 'pipe' : 'ignore';
    const encStdio = /** @type {import("child_process").StdioOptions} */ (
      TRACE_ENABLED ? ['pipe', 'ignore', 'pipe', audioPipeSpec, 'pipe'] : ['pipe', 'ignore', 'pipe', audioPipeSpec]
    );
    enc = encoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: encStdio,
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    const delayMs = scheduleEncoderRestartBackoff(cam, false);
    log.error(cam, 'encoder process error: ' + msg + ' - restarting in ' + Math.round(delayMs / MS_PER_SECOND) + ' s');
    return;
  }

  bindEncoderPipeErrorGuard(enc.stderr);
  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(enc, STDERR_TAIL_MAX_CHARS);
  if (TRACE_ENABLED) {
    attachEncoderProgressTracer(cam, enc);
    attachEncoderStderrTracer(cam, enc, hwMode);
  }
  let settled = false;
  let encoderAttached = false;

  /**
   * Detaches the terminated encoder process once and schedules fallback or backoff recovery.
   *
   * @param {number|null} code - Process exit code, or null on spawn error.
   * @param {Error|null} spawnErr - Spawn error when terminated via 'error' event.
   */
  const handleEncoderTerminated = (code, spawnErr) => {
    if (settled) {
      return;
    }
    settled = true;
    const retryState = encoderRetryStateByCam.get(cam);
    if (retryState) {
      retryState.drainTimer.clear();
      retryState.backpressureSinceMonoMs = 0;
      activeDrainTimers.delete(retryState.drainTimer);
    }
    const wasAttached = frames.detachEncoderIfMatch(enc);
    const handledUnattachedInit = !encoderAttached && !frames.hasEncoderProcess();
    if (TRACE_ENABLED && (wasAttached || handledUnattachedInit)) {
      emitEncoderExitTrace(cam, retryState, {code, spawnErr});
    }
    if (
      isShuttingDownFn() ||
      (!wasAttached && !handledUnattachedInit) ||
      (telemetry.isDeviceOffline() && !cam.isSeedingOfflineSnapshot())
    ) {
      return;
    }
    const tail = stderrCollector.getRaw();
    const errSummary = stderrCollector.getSummary();
    const uptimeMs = Date.now() - spawnAt;

    if (!spawnErr && tryFallbackHwaccelEncoder(cam, hwMode, {uptimeMs, tail, errSummary})) {
      return;
    }

    const hadHealthyUptime = !spawnErr && uptimeMs > ENCODER_DROP_MIN_UPTIME_MS;
    const delayMs = scheduleEncoderRestartBackoff(cam, hadHealthyUptime);
    if (!spawnErr) {
      log.error(
        cam,
        'encoder exited (code=' +
          code +
          ') ' +
          (errSummary || 'no stderr output') +
          ' - restarting in ' +
          Math.round(delayMs / MS_PER_SECOND) +
          ' s'
      );
    }
    if (hadHealthyUptime && onEncoderDropCallback) {
      onEncoderDropCallback();
    }
  };

  enc.on('error', (e) => {
    log.error(cam, 'encoder process error: ' + formatErrorMessage(e));
    handleEncoderTerminated(null, e);
  });
  if (enc.stdin) {
    enc.stdin.on('error', ignoreEncoderPipeError);
    enc.stdin.on('drain', () => handleEncoderStdinDrain(cam, Date.now()));
  }
  const audioStdin = AUDIO ? getEncoderStdioStream(enc, ENC_AUDIO_STDIN_FD) : null;
  if (audioStdin) {
    bindEncoderPipeErrorGuard(audioStdin);
  }

  enc.on('exit', (exitCode) => {
    if (hasOpenReadableStderr(enc) && enc.stderr) {
      enc.stderr.once('close', () => handleEncoderTerminated(exitCode, null));
      return;
    }
    handleEncoderTerminated(exitCode, null);
  });

  if (settled) {
    return;
  }

  if (TRACE_ENABLED) {
    const spawnMonoMs = performance.now();
    const retryState = getEncoderRetryState(cam);
    retryState.spawnMonoMs = spawnMonoMs;
    retryState.lastWriteMonoMs = 0;
    retryState.backpressureSinceMonoMs = 0;
    retryState.audioBytesWritten = 0;
    if (encoderTraceVec) {
      encoderTraceVec[0] = frames.getTraceCamId();
      encoderTraceVec[1] = TRACE_FLAGS.OK;
      encoderTraceVec[2] = resolveActiveSessionId(cam);
      encoderTraceVec[3] = enc.pid || 0;
      encoderTraceVec[4] = hwMode ? 1 : 0;
      encoderTraceVec[5] = allowOfflineSeed ? 1 : 0;
      encoderTraceVec[6] = 0;
      traceEmit(TRACE_EVENTS.ENC_SPAWN, encoderTraceVec, spawnMonoMs);
    }
  }

  encoderAttached = true;
  cam.attachEncoder(enc, spawnAt);
  if (AUDIO) {
    cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
  }
  pushFrameToEncoder(cam, spawnAt);

  const codecLabel = frames.resolveEncoderCodec(ACTIVE_HWACCEL);
  const resumeSuffix = wasPausedForOffline ? ' (resumed after offline recovery)' : '';
  log.info(cam, 'encoder (' + codecLabel + ') publishing to go2rtc' + resumeSuffix);
}

/**
 * Computes the exponential backoff delay and schedules an encoder restart timer.
 *
 * @param {Camera} cam - Camera state object.
 * @param {boolean} resetBackoff - True when the encoder ran healthily past ENCODER_DROP_MIN_UPTIME_MS.
 * @returns {number} Scheduled restart delay in milliseconds.
 */
scheduleEncoderRestartBackoff = (cam, resetBackoff) => {
  const state = getEncoderRetryState(cam);
  if (resetBackoff) {
    state.failures = 0;
  }
  const delayMs = computeBackoffMs({
    baseMs: ENCODER_RESTART_DELAY_MS,
    maxMs: ENCODER_MAX_RESTART_DELAY_MS,
    attempt: state.failures,
  });
  state.failures++;
  const frames = cam.getFrames();
  state.retryTimer.after(delayMs, () => {
    if (!frames.hasEncoderProcess() && !isShuttingDownFn()) {
      startEncoder(cam, cam.isSeedingOfflineSnapshot());
    }
  });
  return delayMs;
};

/**
 * Evaluates `< 5s` hardware encoder exits for two-tier `vaapi` (`VBR -> -qp 24 -> libx264`) or direct
 * `libx264` fallback, scheduling a `1s` restart when matched.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} hwMode - Active hardware acceleration mode (`vaapi`, `qsv`, `nvenc`, `v4l2m2m`, or `''`).
 * @param {{ uptimeMs: number, tail: string, errSummary: string }} failure - Exit timing and stderr diagnostics.
 * @returns {boolean} True when a hardware fallback transition was scheduled.
 */
tryFallbackHwaccelEncoder = (cam, hwMode, failure) => {
  if (!hwMode || failure.uptimeMs >= HWACCEL_FAIL_WINDOW_MS) {
    return false;
  }
  const frames = cam.getFrames();
  const retryState = getEncoderRetryState(cam);
  const isVaapiVbrUnsupported =
    hwMode === HWACCEL_MODES.VAAPI &&
    !retryState.vaapiCqpFallback &&
    VAAPI_VBR_UNSUPPORTED_STDERR_REGEX.test(failure.tail);
  if (isVaapiVbrUnsupported) {
    retryState.vaapiCqpFallback = true;
    log.warn(
      cam,
      'hwaccel (vaapi) VBR rate control unsupported (' +
        (failure.errSummary || 'rate control rejected') +
        '), retrying with Constant QP (-qp 24)'
    );
    retryState.retryTimer.after(HWACCEL_FALLBACK_RESTART_MS, () => {
      if (!frames.hasEncoderProcess() && !isShuttingDownFn()) {
        startEncoder(cam, cam.isSeedingOfflineSnapshot());
      }
    });
    return true;
  }
  const isSecondVaapiExit =
    hwMode === HWACCEL_MODES.VAAPI && retryState.vaapiCqpFallback && !RTSP_NETWORK_STDERR_REGEX.test(failure.tail);
  if (!isSecondVaapiExit && !HWACCEL_FAILURE_STDERR_REGEX.test(failure.tail)) {
    return false;
  }
  frames.disableHwaccel();
  log.warn(
    cam,
    'hwaccel (' + hwMode + ') encoder failed (' + failure.errSummary + '), falling back to software libx264'
  );
  retryState.retryTimer.after(HWACCEL_FALLBACK_RESTART_MS, () => {
    if (!frames.hasEncoderProcess() && !isShuttingDownFn()) {
      startEncoder(cam, cam.isSeedingOfflineSnapshot());
    }
  });
  return true;
};

/**
 * Restarts a camera's persistent RTSP encoder if it was paused for offline and is now back online.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} reason - Recovery reason for INFO logging.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if the encoder was resumed.
 */
function resumeOfflineEncoder(cam, reason, now = Date.now()) {
  if (!cam.shouldResumeOfflineEncoder()) {
    return false;
  }
  log.info(cam, reason + ', resuming RTSP encoder');
  renderCameraCards(cam);
  startEncoder(cam);
  if (!cam.isBackfillPlayback()) {
    pushFrameToEncoder(cam, now);
  }
  return true;
}

/**
 * Briefly runs an offline camera's RTSP encoder to push its cached snapshot frame to Frigate
 * (on bridge startup or Frigate reload) at 15 fps keyframe burst rate and then stops the encoder
 * so Frigate displays its offline state over the last available snapshot. Stops the encoder
 * immediately without seeding if sleep_screen is not "snapshot" or no cached snapshot exists.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} [seedDurationMs=OFFLINE_SNAPSHOT_MAX_WAIT_MS] - Max wait duration before stopping encoder.
 * @returns {'online'|'stopped'|'seeded'} Resulting offline snapshot seed action.
 */
function seedOfflineCameraSnapshot(cam, seedDurationMs = OFFLINE_SNAPSHOT_MAX_WAIT_MS) {
  const telemetry = cam.getTelemetry();
  if (!telemetry.isDeviceOffline()) {
    return 'online';
  }
  if (!cam.hasOfflineSnapshotToSeed()) {
    stopEncoder(cam);
    return 'stopped';
  }
  const now = Date.now();
  const waitMs = Math.max(1, Number(seedDurationMs) || OFFLINE_SNAPSHOT_MAX_WAIT_MS);
  const frames = cam.getFrames();
  if (!frames.hasEncoderProcess()) {
    startEncoder(cam, true);
  }
  frames.triggerKeyframeBurst(now, waitMs + SHORT_KEYFRAME_BURST_MS);
  pushFrameToEncoder(cam, now);
  cam.markEncoderStoppedForOffline();
  log.info(
    cam,
    'seeding cached snapshot to Frigate before stopping offline encoder (' +
      (telemetry.getOfflineReason() || 'offline') +
      ')'
  );
  cam.scheduleOfflineSeedStop(waitMs, () => {
    if (telemetry.isDeviceOffline() && !isShuttingDownFn()) {
      stopEncoder(cam);
    }
  });
  return 'seeded';
}

/**
 * Seeds cached snapshots for any offline cameras in cams that have a valid snapshot and
 * sleep_screen="snapshot" (used when Frigate recovers or reloads).
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {number} [seedDurationMs=OFFLINE_SNAPSHOT_MAX_WAIT_MS] - Max wait duration in milliseconds.
 */
function seedOfflineCameraSnapshots(cams, seedDurationMs = OFFLINE_SNAPSHOT_MAX_WAIT_MS) {
  if (!Array.isArray(cams)) {
    return;
  }
  for (const cam of cams) {
    if (!cam) {
      continue;
    }
    const telemetry = cam.getTelemetry();
    if (telemetry.isDeviceOffline() && cam.hasOfflineSnapshotToSeed()) {
      seedOfflineCameraSnapshot(cam, seedDurationMs);
    }
  }
}

const videoTickerTimer = new ManagedTimer();
const audioTickerTimer = new ManagedTimer();
let mediaTickersActive = false;

/**
 * Stops the periodic video and PCM audio tickers when shutting down or resetting tests.
 */
function stopMediaTickers() {
  mediaTickersActive = false;
  videoTickerTimer.clear();
  audioTickerTimer.clear();
  for (const timer of activeDrainTimers) {
    timer.clear();
  }
  activeDrainTimers.clear();
}

/**
 * Writes one 64ms PCM chunk to a camera's encoder audio pipe and emits `AUDIO_TICK_OUT` media-vs-wallclock drift.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} monoMs - Current `performance.now()` timestamp in milliseconds.
 */
function runTracedCameraAudioTick(cam, monoMs) {
  const frames = cam.getFrames();
  if (!frames.hasEncoderProcess()) {
    return;
  }
  const retryState = getEncoderRetryState(cam);
  if (retryState.spawnMonoMs <= 0) {
    retryState.spawnMonoMs = monoMs;
  }
  let usedSilence = true;
  const written = frames.writeAudioTick(() => {
    const chunk = cam.consumeAudioChunk(AUDIO_CHUNK, SILENCE);
    usedSilence = chunk === SILENCE;
    return chunk;
  });
  if (written) {
    retryState.audioBytesWritten += AUDIO_CHUNK;
  }
  if (!encoderTraceVec) {
    return;
  }
  const audioMediaMs = Math.round(retryState.audioBytesWritten / PCM_BYTES_PER_MS);
  const wallElapsedMs = Math.max(0, Math.round(monoMs - retryState.spawnMonoMs));
  const driftMs = audioMediaMs - wallElapsedMs;
  const queuedAudioBytes = cam.audioQueue ? cam.audioQueue.bytes : 0;
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] =
    (written ? TRACE_FLAGS.OK : TRACE_FLAGS.BACKPRESSURED) | (usedSilence ? TRACE_FLAGS.SILENCE : TRACE_FLAGS.NONE);
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = audioMediaMs;
  encoderTraceVec[4] = wallElapsedMs;
  encoderTraceVec[5] = driftMs;
  encoderTraceVec[6] = queuedAudioBytes;
  traceEmit(TRACE_EVENTS.AUDIO_TICK_OUT, encoderTraceVec, monoMs);
}

/**
 * Starts the fractional `1000 / LIVE_FPS` video deadline clock and `64ms` PCM audio deadline clock across all
 * configured cameras.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 */
function startMediaTickers(cams) {
  stopMediaTickers();
  mediaTickersActive = true;
  const videoStepMs = MS_PER_SECOND / LIVE_FPS;
  const maxVideoDriftMs = videoStepMs * 2;
  const videoIntervalUs = Math.round(videoStepMs * US_PER_MS);
  const maxAudioDriftMs = AUDIO_TICK * 2;
  const audioIntervalUs = AUDIO_TICK * US_PER_MS;

  if (TRACE_ENABLED) {
    const initMonoMs = performance.now();
    for (let i = 0; i < cams.length; i++) {
      const cam = cams[i];
      const frames = cam.getFrames();
      frames.setTraceCamId(i);
      if (frames.hasEncoderProcess()) {
        const retryState = getEncoderRetryState(cam);
        if (retryState.spawnMonoMs <= 0) {
          retryState.spawnMonoMs = initMonoMs;
        }
      }
    }
  }

  let nextVideoDeadlineAt = Date.now() + videoStepMs;
  const firstVideoWaitMs = Math.max(1, Math.round(nextVideoDeadlineAt - Date.now()));
  let expectedVideoMonoMs = TRACE_ENABLED ? performance.now() + firstVideoWaitMs : 0;

  const stepVideoTicker = () => {
    const now = Date.now();
    if (Math.abs(now - nextVideoDeadlineAt) > maxVideoDriftMs) {
      nextVideoDeadlineAt = now + videoStepMs;
    } else {
      nextVideoDeadlineAt += videoStepMs;
    }
    if (TRACE_ENABLED) {
      const monoMs = performance.now();
      emitTickerJitterTrace(TRACE_EVENTS.TICK_VIDEO, monoMs, {
        camId: DEFAULT_TRACE_CAM_ID,
        corrId: 0,
        expectedMonoMs: expectedVideoMonoMs,
        intervalUs: videoIntervalUs,
        auxCount: cams.length,
      });
    }
    for (let i = 0; i < cams.length; i++) {
      pushFrameToEncoder(cams[i], now);
    }
    if (!mediaTickersActive) {
      return;
    }
    const waitMs = Math.max(1, Math.round(nextVideoDeadlineAt - Date.now()));
    if (TRACE_ENABLED) {
      expectedVideoMonoMs = performance.now() + waitMs;
    }
    videoTickerTimer.after(waitMs, stepVideoTicker);
  };
  videoTickerTimer.after(firstVideoWaitMs, stepVideoTicker);

  if (AUDIO) {
    let nextAudioDeadlineAt = Date.now() + AUDIO_TICK;
    const firstAudioWaitMs = Math.max(1, Math.round(nextAudioDeadlineAt - Date.now()));
    let expectedAudioMonoMs = TRACE_ENABLED ? performance.now() + firstAudioWaitMs : 0;

    const stepAudioTicker = () => {
      const now = Date.now();
      if (Math.abs(now - nextAudioDeadlineAt) > maxAudioDriftMs) {
        nextAudioDeadlineAt = now + AUDIO_TICK;
      } else {
        nextAudioDeadlineAt += AUDIO_TICK;
      }
      if (!TRACE_ENABLED) {
        for (let i = 0; i < cams.length; i++) {
          cams[i].writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
        }
      } else {
        const monoMs = performance.now();
        emitTickerJitterTrace(TRACE_EVENTS.TICK_AUDIO, monoMs, {
          camId: DEFAULT_TRACE_CAM_ID,
          corrId: 0,
          expectedMonoMs: expectedAudioMonoMs,
          intervalUs: audioIntervalUs,
          auxCount: cams.length,
        });
        for (let i = 0; i < cams.length; i++) {
          runTracedCameraAudioTick(cams[i], monoMs);
        }
      }
      if (!mediaTickersActive) {
        return;
      }
      const waitMs = Math.max(1, Math.round(nextAudioDeadlineAt - Date.now()));
      if (TRACE_ENABLED) {
        expectedAudioMonoMs = performance.now() + waitMs;
      }
      audioTickerTimer.after(waitMs, stepAudioTicker);
    };
    audioTickerTimer.after(firstAudioWaitMs, stepAudioTicker);
  }
}

module.exports = {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
  unpackEncStdinWriteRecord,
  unpackEncProgressRecord,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  buildVideoCodecArgs,
  buildEncoderArgs,
  stopEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  resumeOfflineEncoder,
  startMediaTickers,
  stopMediaTickers,
};
