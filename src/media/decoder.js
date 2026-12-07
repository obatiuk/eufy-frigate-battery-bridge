// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-session FFmpeg P2P Annex-B and HomeBase RTSP pull decoders,
 * keyframe detection, and raw A/V packet ingestion.
 */
'use strict';

const {spawn} = require('node:child_process');
const {
  W,
  H,
  FRAME,
  LIVE_FPS,
  AUDIO,
  RATE,
  STDERR_TAIL_MAX_CHARS,
  PROCESS_SIGNALS,
  STREAM_MODES,
  stripRtspUrlFragment,
} = require('../config');
const {log, formatLocalHm, formatErrorMessage, extractFfmpegStderrLines} = require('../logger');
const {Camera} = require('../domain/camera');
const {ManagedTimer, computeBackoffMs} = require('../domain/timers');
const {TRACE_ENABLED, TRACE_EVENTS, TRACE_FLAGS, hashYuvFrame64, traceEmit, internTraceString} = require('../trace');
const {pushFrameToEncoder, resumeOfflineEncoder} = require('./encoder');
const {DEFAULT_VIDEO_COLOR_SPACE, SCALE_BT709_TV_OPTIONS, FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} CameraInstance */

const P2P_VIDEO_PROBESIZE_BYTES = '32768';
const P2P_AUDIO_PROBESIZE_BYTES = '1024';
const P2P_PIPE_THREAD_QUEUE_SIZE = '16';
const RTSP_PROBESIZE_BYTES = '131072';
const RTSP_ANALYZEDURATION_US = '100000';
const RTSP_THREAD_QUEUE_SIZE = '32';
const DECODER_VIDEO_THREADS = '2';
const RTSP_SOCKET_TIMEOUT_US = '5000000';
const RTSP_DIRECT_SOCKET_TIMEOUT_US = '15000000';
const RTSP_RETRY_DELAY_MS = 750;
const RTSP_MAX_SPAWN_BACKOFF_MS = 15000;
const P2P_SPAWN_RETRY_DELAY_MS = 1000;
const P2P_MAX_SPAWN_BACKOFF_MS = 15000;
const DECODER_SIGKILL_DELAY_MS = 2000;
const AUDIO_EOF_FLUSH_TIMEOUT_MS = 5000;
const STARTUP_PROBE_CAPTURE_MS = 2000;
const MAX_DOWNLOAD_BUFFER_SECS = 120;
const RTSP_AUDIO_STDOUT_FD = 4;
const P2P_PROGRESS_FD = 3;
const RTSP_PROGRESS_FD = 5;
const DEC_STATS_PERIOD_SECS = '0.5';
const P2P_PROGRESS_PIPE_SPEC = 'pipe:3';
const RTSP_PROGRESS_PIPE_SPEC = 'pipe:5';
const RTSP_VIDEO_ENC_TIME_BASE = '1/90000';
const RTSP_STATS_MUX_PRE_FMT = '{n} {pts}';
const RTSP_PTS_TICKS_PER_MS = 90;
const RTSP_PROGRESS_PERIOD_MS = 500;
const RTSP_SETPTS_MONOTONIC_FILTER = "setpts='if(isnan(PREV_OUTPTS),PTS,max(PTS,PREV_OUTPTS+1))'";
const RTSP_NO_AUDIO_STREAM_STDERR_REGEX = /Output file does not contain any stream/i;
const KEY_PACKET_SCAN_BYTES = 4096;
const MIN_ANNEXB_PACKET_BYTES = 4;
const START_CODE_3_LEN = 3;
const H264_NAL_TYPE_MASK = 0x1f;
const HEVC_NAL_TYPE_MASK = 0x3f;
const H264_NAL_NON_IDR_MIN = 1;
const H264_NAL_NON_IDR_MAX = 4;
const H264_NAL_IDR = 5;
const H264_NAL_SEI = 6;
const H264_NAL_SPS = 7;
const H264_NAL_PPS = 8;
const HEVC_NAL_NON_IDR_MAX = 9;
const HEVC_NAL_IRAP_MIN = 16;
const HEVC_NAL_IRAP_MAX = 21;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_NAL_PPS = 34;
const HEVC_NAL_PREFIX_SEI = 39;
const HEVC_NAL_SUFFIX_SEI = 40;
const NAL_MASK_VPS = 1;
const NAL_MASK_SPS = 2;
const NAL_MASK_PPS = 4;
const NAL_MASK_IDR = 8;
const NAL_MASK_NON_IDR = 16;
const NAL_MASK_SEI = 32;
const KEYFRAME_TRACE_NAL_MASK = NAL_MASK_VPS | NAL_MASK_SPS | NAL_MASK_IDR;
const HEVC_CODEC_REGEX = /265|hevc/i;
const DEC_TRACE_MODE_P2P = 1;
const DEC_TRACE_MODE_DOWNLOAD = 2;
const DEC_TRACE_MODE_RTSP = 3;
const TRACE_EMIT_VEC_LEN = 7;
const TRACE_HASH_PAIR_LEN = 2;
const LUMA_PLANE_BYTES = W * H;
const US_PER_MS = 1000;
const UINT16_MASK = 0xffff;
const PACKED_WIDTH_SHIFT = 16;
const MAX_STDERR_TRACE_BUFFER_CHARS = 512;
const PROGRESS_LINE_BUF_BYTES = 64;
const DECIMAL_RADIX = 10;
const ASCII_LF = 0x0a;
const ASCII_CR = 0x0d;
const ASCII_SPACE = 0x20;
const ASCII_MINUS = 0x2d;
const ASCII_DIGIT_0 = 0x30;
const ASCII_DIGIT_9 = 0x39;
const PROGRESS_KEY_FRAME = Buffer.from('frame=', 'ascii');
const PROGRESS_KEY_OUT_TIME_US = Buffer.from('out_time_us=', 'ascii');
const PROGRESS_KEY_DROP_FRAMES = Buffer.from('drop_frames=', 'ascii');
const PROGRESS_KEY_END_MARKER = Buffer.from('progress=', 'ascii');
const EMPTY_PACKET_BUFFER = Buffer.alloc(0);
const DEC_STDERR_BOILERPLATE_REGEX = new RegExp(
  '^\\s*(?:Conversion failed!|Error opening (?:input|output)(?:\\s+files?\\b|\\s*:)|' +
    '(?:frame|size)=\\s*\\S+|' +
    '\\[out#\\d+\\/[^\\]]+\\]\\s+(?:video:\\S+\\s+audio:\\S+.*muxing overhead:|' +
    'Nothing was written into output file\\b))',
  'i'
);
const DEC_STDERR_SECONDARY_WRAPPER_REGEX = new RegExp(
  '^(?:\\[(?:in|out)#\\d+(?:\\/[^\\s\\]]+)?\\s*@\\s*0x[0-9a-f]+\\]\\s*Error ' +
    '(?:opening (?:input|output)|muxing a packet)\\b|' +
    '\\[vf#\\d+:\\d+\\s*@\\s*0x[0-9a-f]+\\]\\s*Cannot determine format of input \\d+:\\d+ after EOF\\b|' +
    '\\[(?:vf|af|vost|aost|vist|aist)#[^\\]]+\\]\\s*(?:\\[(?:dec|enc):[^\\]]+\\]\\s*)?(?:Error ' +
    '(?:submitting a packet to the muxer|initializing output stream|decoding\\s*frames?)\\b|' +
    'Could not open encoder before EOF\\b))|\\b(?:Task finished with error code\\b|Terminating thread\\b)',
  'i'
);
const decoderTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;
const decoderHashPair = TRACE_ENABLED ? new Int32Array(TRACE_HASH_PAIR_LEN) : null;
let inStreamFrameDispatch = false;

/**
 * @typedef {{
 *   lineBuf: Uint8Array,
 *   lineLen: number,
 *   lineOverflow: boolean,
 *   frame: number,
 *   outTimeUs: number,
 *   dropFrames: number,
 * }} DecoderProgressParserState
 */

/** @type {((cam: Camera, why: string, opts?: { preemptedByViewer?: boolean, initiator?: string }) => void)|null} */
let stopCameraCallback = null;
/** @type {((cam: Camera, code: number|null, lastLine: string) => void)|null} */
let rtspDropCallback = null;
/** @type {typeof spawn} */
let decoderSpawnFn = spawn;
/**
 * @type {WeakMap<Camera, {
 *   p2pFailures: number,
 *   p2pRetryAfterAt: number,
 *   p2pSessionId: number,
 *   p2pRetryTimer: ManagedTimer,
 *   rtspSpawnFailures: number,
 *   rtspSessionId: number,
 *   lastFrameMonoMs: number,
 *   lastFrameSessionId: number,
 * }>}
 */
const decoderSpawnStateByCam = new WeakMap();

/**
 * Registers optional test/runtime hooks for the FFmpeg decoder manager.
 *
 * @param {{ spawn?: typeof spawn | null }} [hooks={}] - Decoder hooks.
 */
function configureDecoderHooks(hooks = {}) {
  if (hooks.spawn === null) {
    decoderSpawnFn = spawn;
  } else if (typeof hooks.spawn === 'function') {
    decoderSpawnFn = hooks.spawn;
  }
}

/**
 * Returns or initializes per-camera decoder spawn failure backoff tracking.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {{
 *   p2pFailures: number,
 *   p2pRetryAfterAt: number,
 *   p2pSessionId: number,
 *   p2pRetryTimer: ManagedTimer,
 *   rtspSpawnFailures: number,
 *   rtspSessionId: number,
 *   lastFrameMonoMs: number,
 *   lastFrameSessionId: number,
 * }}
 */
function getDecoderSpawnState(cam) {
  let state = decoderSpawnStateByCam.get(cam);
  if (!state) {
    state = {
      p2pFailures: 0,
      p2pRetryAfterAt: 0,
      p2pSessionId: -1,
      p2pRetryTimer: new ManagedTimer(),
      rtspSpawnFailures: 0,
      rtspSessionId: -1,
      lastFrameMonoMs: 0,
      lastFrameSessionId: -1,
    };
    decoderSpawnStateByCam.set(cam, state);
  }
  return state;
}

/**
 * Resolves the integer flight-recorder camera ID stamped on `cam`'s FramePipeline (`255` default).
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveCamTraceId(cam) {
  return cam.getFrames().getTraceCamId();
}

/**
 * Resolves the numeric decoder trace mode code for a P2P or backfill download session.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveP2pTraceMode(cam) {
  return cam.getSession().isBackfillPlayback() ? DEC_TRACE_MODE_DOWNLOAD : DEC_TRACE_MODE_P2P;
}

/**
 * Packs `(width, height)` into a single 32-bit integer (`(width << 16) | height`).
 *
 * @param {number} width - Video width in pixels.
 * @param {number} height - Video height in pixels.
 * @returns {number}
 */
function packDimensions(width, height) {
  return ((width & UINT16_MASK) << PACKED_WIDTH_SHIFT) | (height & UINT16_MASK);
}

/**
 * Allocates a reusable in-place FFmpeg `-progress` parser state (`64 B` scratch line buffer, `0` per-chunk allocs).
 *
 * @returns {DecoderProgressParserState}
 */
function createProgressParserState() {
  return {
    lineBuf: new Uint8Array(PROGRESS_LINE_BUF_BYTES),
    lineLen: 0,
    lineOverflow: false,
    frame: 0,
    outTimeUs: 0,
    dropFrames: 0,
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
function matchesAsciiPrefix(lineBuf, lineLen, keyBytes) {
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
 * Returns `NaN` when no digits follow `=` (such as `out_time_us=N/A`).
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} startIdx - Index immediately following `=`.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @returns {number}
 */
function parseSignedAsciiInt(lineBuf, startIdx, lineLen) {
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
 * Updates `state` from one completed `-progress` line in `state.lineBuf[0..state.lineLen)`, returning true on
 * `progress=continue` / `progress=end` block completion.
 *
 * @param {DecoderProgressParserState} state - Mutable progress parser state.
 * @returns {boolean}
 */
function applyProgressLine(state) {
  const {lineBuf, lineLen} = state;
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_FRAME)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_FRAME.length, lineLen);
    if (!Number.isNaN(parsed)) {
      state.frame = parsed;
    }
    return false;
  }
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_OUT_TIME_US)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_OUT_TIME_US.length, lineLen);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      state.outTimeUs = parsed;
    }
    return false;
  }
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_DROP_FRAMES)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_DROP_FRAMES.length, lineLen);
    if (!Number.isNaN(parsed)) {
      state.dropFrames = parsed;
    }
    return false;
  }
  return matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_END_MARKER);
}

/**
 * Parses arbitrary FFmpeg `-progress` byte chunks in place with zero heap allocations, invoking `onBlock` once
 * per completed `progress=` block with `(frame, outTimeMs, dropFrames)`.
 *
 * @param {Uint8Array} chunk - Raw `-progress` pipe chunk.
 * @param {DecoderProgressParserState} state - Per-decoder parser state from `createProgressParserState()`.
 * @param {(frame: number, outTimeMs: number, dropFrames: number) => void} onBlock - Block completion callback.
 * @returns {number} Number of completed blocks emitted from `chunk`.
 */
function consumeDecoderProgressChunk(chunk, state, onBlock) {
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
    if (!state.lineOverflow && state.lineLen > 0 && applyProgressLine(state)) {
      completedBlocks++;
      onBlock(state.frame, Math.round(state.outTimeUs / US_PER_MS), state.dropFrames);
    }
    state.lineLen = 0;
    state.lineOverflow = false;
  }
  return completedBlocks;
}

/**
 * Emits `TRACE_EVENTS.DEC_SPAWN` for a newly spawned P2P, backfill, or RTSP FFmpeg decoder child.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mode - Numeric decoder trace mode (`DEC_TRACE_MODE_*`).
 * @param {number} pid - Child process PID (`0` when unavailable).
 */
function emitDecSpawnTrace(cam, mode, pid) {
  if (!decoderTraceVec) {
    return;
  }
  decoderTraceVec[0] = resolveCamTraceId(cam);
  decoderTraceVec[1] = TRACE_FLAGS.OK;
  decoderTraceVec[2] = cam.getSession().getId();
  decoderTraceVec[3] = mode;
  decoderTraceVec[4] = pid | 0;
  decoderTraceVec[5] = 0;
  decoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.DEC_SPAWN, decoderTraceVec);
}

/**
 * Emits `TRACE_EVENTS.DEC_EXIT` for a P2P, backfill download, or RTSP decoder process.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Exiting decoder session ID.
 * @param {{
 *   mode: number,
 *   code: number|null|undefined,
 *   uptimeMs?: number,
 *   frames?: number,
 * }} exitInfo - Decoder mode, exit code, uptime in milliseconds, and decoded frame count.
 */
function emitDecExitTrace(cam, sessionId, exitInfo) {
  if (!decoderTraceVec) {
    return;
  }
  const {mode, code: rawCode, uptimeMs: rawUp = 0, frames: rawFrames = 0} = exitInfo;
  const code = typeof rawCode === 'number' ? rawCode : -1;
  decoderTraceVec[0] = resolveCamTraceId(cam);
  decoderTraceVec[1] = code === 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  decoderTraceVec[2] = sessionId;
  decoderTraceVec[3] = mode;
  decoderTraceVec[4] = code;
  decoderTraceVec[5] = Number.isFinite(rawUp) && rawUp > 0 ? Math.round(rawUp) : 0;
  decoderTraceVec[6] = Number.isFinite(rawFrames) && rawFrames > 0 ? Math.round(rawFrames) : 0;
  traceEmit(TRACE_EVENTS.DEC_EXIT, decoderTraceVec);
}

/**
 * Computes inter-frame microseconds within `sessionId` and emits `TRACE_EVENTS.DEC_FRAME_OUT` with `hashYuvFrame64`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} frameBuf - Decoded YUV420p frame buffer.
 * @param {number} mode - Numeric decoder trace mode (`DEC_TRACE_MODE_*`).
 */
function emitDecodedFrameVec(cam, frameBuf, mode) {
  if (!decoderTraceVec || !decoderHashPair) {
    return;
  }
  const monoMs = performance.now();
  const sessionId = decoderTraceVec[2];
  const state = getDecoderSpawnState(cam);
  const interFrameUs =
    state.lastFrameSessionId === sessionId && state.lastFrameMonoMs > 0
      ? Math.max(0, Math.round((monoMs - state.lastFrameMonoMs) * US_PER_MS))
      : 0;
  state.lastFrameSessionId = sessionId;
  state.lastFrameMonoMs = monoMs;
  hashYuvFrame64(frameBuf, LUMA_PLANE_BYTES, decoderHashPair);
  decoderTraceVec[0] = resolveCamTraceId(cam);
  decoderTraceVec[1] = TRACE_FLAGS.OK;
  decoderTraceVec[3] = decoderHashPair[0];
  decoderTraceVec[4] = decoderHashPair[1];
  decoderTraceVec[5] = interFrameUs;
  decoderTraceVec[6] = mode;
  traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, decoderTraceVec, monoMs);
}

/**
 * Records a P2P/backfill FFmpeg spawn failure and sets the exponential retry cooldown timestamp.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Session ID in which the spawn failed.
 * @returns {number} Backoff delay in milliseconds before the next P2P decoder spawn attempt.
 */
function recordP2pDecoderSpawnFailure(cam, sessionId) {
  const state = getDecoderSpawnState(cam);
  if (state.p2pSessionId !== sessionId) {
    state.p2pSessionId = sessionId;
    state.p2pFailures = 0;
  }
  const delayMs = computeBackoffMs({
    baseMs: P2P_SPAWN_RETRY_DELAY_MS,
    maxMs: P2P_MAX_SPAWN_BACKOFF_MS,
    attempt: state.p2pFailures,
  });
  state.p2pFailures++;
  state.p2pRetryAfterAt = Date.now() + delayMs;
  return delayMs;
}

/**
 * Returns true if a P2P/backfill session is inside a post-spawn-error backoff window.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean}
 */
function isP2pDecoderSpawnBackedOff(cam, now) {
  const state = decoderSpawnStateByCam.get(cam);
  const session = cam.getSession();
  if (!state || state.p2pSessionId !== session.getId()) {
    return false;
  }
  return now < state.p2pRetryAfterAt;
}

/**
 * Computes the RTSP decoder retry delay: exponential backoff on consecutive spawn errors in the
 * same session, or standard RTSP_RETRY_DELAY_MS when FFmpeg ran and exited normally.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Session ID of the RTSP stream.
 * @param {boolean} isSpawnError - True when FFmpeg failed to spawn ('error' event or throw).
 * @returns {number} Retry delay in milliseconds.
 */
function computeRtspDecoderRetryDelay(cam, sessionId, isSpawnError) {
  const state = getDecoderSpawnState(cam);
  if (state.rtspSessionId !== sessionId || !isSpawnError) {
    state.rtspSessionId = sessionId;
    state.rtspSpawnFailures = 0;
    if (!isSpawnError) {
      return RTSP_RETRY_DELAY_MS;
    }
  }
  const delayMs = computeBackoffMs({
    baseMs: RTSP_RETRY_DELAY_MS,
    maxMs: RTSP_MAX_SPAWN_BACKOFF_MS,
    attempt: state.rtspSpawnFailures,
  });
  state.rtspSpawnFailures++;
  return delayMs;
}

/**
 * Registers the callback used to stop a camera session once a 2-second startup snapshot probe completes.
 *
 * @param {((
 *   cam: Camera,
 *   why: string,
 *   opts?: { preemptedByViewer?: boolean, initiator?: string }
 * ) => void)|null} fn - Handler.
 */
function setDecoderStopHandler(fn) {
  stopCameraCallback = fn;
}

/**
 * Registers the callback invoked immediately when an active RTSP stream drops mid-session.
 *
 * @param {((cam: Camera, code: number|null, lastLine: string) => void)|null} fn - RTSP drop handler.
 */
function setRtspDropHandler(fn) {
  rtspDropCallback = fn;
}

/**
 * Builds the FFmpeg video scale filter string for a camera (preserving aspect ratio with dark
 * padding when preserveAspect is true, or scaling to WxH directly).
 *
 * @param {boolean} preserveAspect - Whether to preserve native aspect ratio.
 * @returns {string}
 */
function buildScaleFilter(preserveAspect) {
  if (!preserveAspect) {
    return 'scale=' + W + ':' + H + ':flags=lanczos' + SCALE_BT709_TV_OPTIONS;
  }
  return (
    'scale=' +
    W +
    ':' +
    H +
    ':flags=lanczos:force_original_aspect_ratio=decrease' +
    SCALE_BT709_TV_OPTIONS +
    ',pad=' +
    W +
    ':' +
    H +
    ':(ow-iw)/2:(oh-ih)/2:color=0x1c1c1c'
  );
}

/**
 * Builds the FFmpeg CLI arguments for a low-latency P2P Annex-B video-only decoder.
 * Audio is decoded by a separate lightweight FFmpeg child to prevent audio pipe
 * starvation from blocking video decoder output during bursty HomeBase 3 P2P backfill.
 *
 * @param {string} vfmt - Input video format ('hevc' or 'h264').
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @returns {readonly string[]}
 */
function buildP2pDecoderArgs(vfmt, scaleFilter) {
  const builder = new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags({discardCorrupt: true})
    .append('-probesize', P2P_VIDEO_PROBESIZE_BYTES, '-analyzeduration', '0')
    .append('-thread_queue_size', P2P_PIPE_THREAD_QUEUE_SIZE, '-threads', DECODER_VIDEO_THREADS)
    .append('-colorspace', DEFAULT_VIDEO_COLOR_SPACE, '-f', vfmt, '-i', 'pipe:0')
    .append('-map', '0:v', '-vf', scaleFilter)
    .withRawYuvOutput();
  if (TRACE_ENABLED) {
    builder.append('-stats_period', DEC_STATS_PERIOD_SECS, '-progress', P2P_PROGRESS_PIPE_SPEC);
  }
  return builder.build();
}

/**
 * Builds the FFmpeg CLI arguments for a lightweight standalone P2P AAC audio decoder.
 * This separate child process decodes AAC to s16le PCM, preventing the mux scheduler
 * stall that occurs when sparse AAC frames arrive during bursty video playback.
 *
 * @returns {readonly string[]}
 */
function buildP2pAudioDecoderArgs() {
  return new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags()
    .append(
      '-probesize',
      P2P_AUDIO_PROBESIZE_BYTES,
      '-analyzeduration',
      '0',
      '-thread_queue_size',
      P2P_PIPE_THREAD_QUEUE_SIZE,
      '-f',
      'aac',
      '-i',
      'pipe:0',
      '-ar',
      String(RATE),
      '-ac',
      '1',
      '-f',
      's16le',
      'pipe:1'
    )
    .build();
}

/**
 * Prepends a non-duplicating Bresenham VFR framerate cap (`<= LIVE_FPS`) ahead of the RTSP
 * decoder scale filter so 20/25/30 fps standalone or Eufy Baby RTSP streams are decimated to
 * LIVE_FPS before Lanczos scaling and pipe:1 rawvideo output, while <= LIVE_FPS streams (including
 * 10 fps IR night vision) pass through untouched with zero Frame 0 lookahead delay.
 *
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @returns {string}
 */
function buildRtspVideoFilter(scaleFilter) {
  return (
    "select='if(isnan(t),1,if(not(ld(1))+lt(t,ld(2)-0.004),st(1,1)*0+st(0,t+1/" +
    LIVE_FPS +
    ')*0+st(2,t)*0+1,st(2,t)*0+if(gte(t,ld(0)-0.004),st(0,max(t-0.5/' +
    LIVE_FPS +
    ',ld(0))+1/' +
    LIVE_FPS +
    ")*0+1,0)))'," +
    RTSP_SETPTS_MONOTONIC_FILTER +
    ',' +
    scaleFilter
  );
}

/**
 * Builds the FFmpeg CLI arguments for a low-latency HomeBase or direct RTSP pull decoder.
 *
 * @param {string} rtspUrl - HomeBase or direct RTSP stream URL.
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @param {{ directRtsp?: boolean, audioEnabled?: boolean }} [opts={}] - RTSP decoder transport and audio options.
 * @returns {readonly string[]}
 */
function buildRtspDecoderArgs(rtspUrl, scaleFilter, opts = {}) {
  const socketTimeoutUs = opts && opts.directRtsp ? RTSP_DIRECT_SOCKET_TIMEOUT_US : RTSP_SOCKET_TIMEOUT_US;
  const audioEnabled = opts && opts.audioEnabled !== undefined ? Boolean(opts.audioEnabled) : AUDIO;
  const builder = new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags({discardCorrupt: true})
    .append('-rtsp_transport', 'tcp', '-timeout', socketTimeoutUs)
    .append('-probesize', RTSP_PROBESIZE_BYTES, '-analyzeduration', RTSP_ANALYZEDURATION_US)
    .append('-thread_queue_size', RTSP_THREAD_QUEUE_SIZE, '-threads', DECODER_VIDEO_THREADS)
    .append('-colorspace', DEFAULT_VIDEO_COLOR_SPACE, '-i', stripRtspUrlFragment(rtspUrl))
    .append('-map', '0:v:0', '-vf', buildRtspVideoFilter(scaleFilter), '-enc_time_base', RTSP_VIDEO_ENC_TIME_BASE);
  if (TRACE_ENABLED) {
    builder.append('-stats_mux_pre:v:0', RTSP_PROGRESS_PIPE_SPEC, '-stats_mux_pre_fmt:v:0', RTSP_STATS_MUX_PRE_FMT);
  }
  return builder.withRawYuvOutput().withS16leAudioOutput(audioEnabled, '0:a:0?', RATE).build();
}

/**
 * Appends a decoded s16le PCM audio chunk to a camera's audio queue, dropping oldest chunks
 * if the buffer exceeds 1 second of live audio (or MAX_DOWNLOAD_BUFFER_SECS during clip download).
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} chunk - Raw s16le PCM buffer.
 */
function appendAudioPcmChunk(cam, chunk) {
  cam.appendAudioChunk(chunk, RATE * 2, RATE * 2 * MAX_DOWNLOAD_BUFFER_SECS);
}

/**
 * Updates the camera live frame buffers, lastSeen timestamp, and pushes the frame to the encoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} frameBuf - Frame buffer assigned to cam.frame and cam.lastFrame.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function commitDecodedFrame(cam, frameBuf, now) {
  cam.recordDecodedFrame(frameBuf, frameBuf, {now, lastSeenHm: formatLocalHm(new Date(now))});
  pushFrameToEncoder(cam, now);
}

/**
 * Processes a complete decoded YUV420p frame from a P2P livestream or clip download decoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} rawBuf - Raw frame buffer of length FRAME.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function handleDecodedP2pFrame(cam, rawBuf, now) {
  const spawnState = decoderSpawnStateByCam.get(cam);
  if (spawnState) {
    spawnState.p2pFailures = 0;
    spawnState.p2pRetryAfterAt = 0;
  }
  const session = cam.getSession();
  if (TRACE_ENABLED && !inStreamFrameDispatch && decoderTraceVec) {
    decoderTraceVec[2] = session.getId();
    emitDecodedFrameVec(cam, rawBuf, resolveP2pTraceMode(cam));
  }
  const frames = cam.getFrames();
  if (session.isBackfillPlayback()) {
    if (!cam.acceptBackfillDecodedFrame()) {
      return;
    }
    const frameCopy = frames.acquireDownloadFrameBuffer(rawBuf);
    if (!cam.bufferDownloadFrame(frameCopy, LIVE_FPS * MAX_DOWNLOAD_BUFFER_SECS)) {
      commitDecodedFrame(cam, frameCopy, now);
    }
    return;
  }

  if (!cam.bufferLiveFrame(rawBuf, now)) {
    const slot = frames.acquireNextLiveFrameSlot(rawBuf);
    commitDecodedFrame(cam, slot, now);
  }

  if (cam.isStartupProbeCaptureComplete(now, STARTUP_PROBE_CAPTURE_MS) && cam.finishStartupProbe(now)) {
    if (stopCameraCallback) {
      stopCameraCallback(cam, 'startup snapshot captured after 2s stable video', {
        preemptedByViewer: false,
        initiator: 'bridge-startup-probe',
      });
    }
  }
}

/**
 * Processes a complete decoded YUV420p frame from a HomeBase RTSP pull decoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} rawBuf - Raw frame buffer of length FRAME.
 * @param {number|{ now: number, sessionId: number }} nowOrMeta - Frame timestamp or `{now, sessionId}` metadata.
 */
function handleDecodedRtspFrame(cam, rawBuf, nowOrMeta) {
  const isNum = typeof nowOrMeta === 'number';
  const now = isNum ? nowOrMeta : nowOrMeta.now;
  const spawnState = decoderSpawnStateByCam.get(cam);
  if (spawnState) {
    spawnState.rtspSpawnFailures = 0;
  }
  const {isFirstVideo, isRewakeResume, elapsedSec} = cam.markRtspFrameReceived(now);
  resumeOfflineEncoder(cam, 'direct RTSP stream stabilized', now);
  const session = cam.getSession();
  const resolvedSessionId = isNum ? session.getId() : nowOrMeta.sessionId;
  if (TRACE_ENABLED && !inStreamFrameDispatch && decoderTraceVec) {
    decoderTraceVec[2] = resolvedSessionId;
    emitDecodedFrameVec(cam, rawBuf, DEC_TRACE_MODE_RTSP);
  }
  if (isFirstVideo) {
    log.info(cam, 'first RTSP video ' + elapsedSec + ' s after wake (session=' + resolvedSessionId + ')');
  } else if (isRewakeResume) {
    log.debug(
      cam,
      'RTSP video resumed ' + elapsedSec + ' s after mid-session re-wake (session=' + resolvedSessionId + ')'
    );
  }
  const frames = cam.getFrames();
  if (!cam.bufferLiveFrame(rawBuf, now)) {
    const slot = frames.acquireNextLiveFrameSlot(rawBuf);
    commitDecodedFrame(cam, slot, now);
  }
}

const ignorePipeWriteError = () => {};

/**
 * Attaches an `'error'` listener onto a readable/writable child pipe when supported.
 *
 * @param {unknown} stream - Candidate pipe stream or mock emitter.
 */
function bindPipeErrorGuard(stream) {
  if (stream && typeof stream === 'object' && 'on' in stream && typeof stream.on === 'function') {
    stream.on('error', ignorePipeWriteError);
  }
}

/**
 * Reads an indexed stdio stream from a ChildProcess or mock handle safely beyond Node's 5-tuple typedef.
 *
 * @param {{ stdio?: ReadonlyArray<unknown> }|null|undefined} proc - Child process or test double.
 * @param {number} fdIndex - File descriptor index (`3`, `4`, or `5`).
 * @returns {import("node:events").EventEmitter|null}
 */
function getChildStdioStream(proc, fdIndex) {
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
 * @typedef {{
 *   lineBuf: Uint8Array,
 *   lineLen: number,
 *   lineOverflow: boolean,
 *   hasBasePts: boolean,
 *   basePts: number,
 *   lastFrame: number,
 *   lastOutTimeMs: number,
 *   hasEmitted: boolean,
 *   lastEmitFrame: number,
 *   lastEmitOutTimeMs: number,
 *   lastEmitMonoMs: number,
 * }} RtspMuxStatsParserState
 */

/**
 * Allocates a reusable in-place RTSP `-stats_mux_pre:v:0` `{n} {pts}` parser state (`0` per-chunk allocs).
 *
 * @returns {RtspMuxStatsParserState}
 */
function createRtspMuxStatsState() {
  return {
    lineBuf: new Uint8Array(PROGRESS_LINE_BUF_BYTES),
    lineLen: 0,
    lineOverflow: false,
    hasBasePts: false,
    basePts: 0,
    lastFrame: 0,
    lastOutTimeMs: 0,
    hasEmitted: false,
    lastEmitFrame: 0,
    lastEmitOutTimeMs: 0,
    lastEmitMonoMs: 0,
  };
}

/**
 * Parses one `{n} {pts}` (`90 kHz`) line in `state.lineBuf[0..state.lineLen)` without allocating,
 * rebasing `basePts` on the first frame of the spawn and returning true when `DEC_PROGRESS` is due.
 *
 * @param {RtspMuxStatsParserState} state - Mutable per-spawn RTSP stats parser state.
 * @param {number} monoMs - Current `performance.now()` timestamp in milliseconds.
 * @returns {boolean}
 */
function applyRtspMuxStatsLine(state, monoMs) {
  const {lineBuf, lineLen} = state;
  let idx = 0;
  while (idx < lineLen && lineBuf[idx] === ASCII_SPACE) {
    idx++;
  }
  const nStart = idx;
  while (idx < lineLen && lineBuf[idx] >= ASCII_DIGIT_0 && lineBuf[idx] <= ASCII_DIGIT_9) {
    idx++;
  }
  if (idx === nStart || idx >= lineLen || lineBuf[idx] !== ASCII_SPACE) {
    return false;
  }
  const frameIdx = parseSignedAsciiInt(lineBuf, nStart, idx);
  const pts = parseSignedAsciiInt(lineBuf, idx + 1, lineLen);
  if (Number.isNaN(frameIdx) || Number.isNaN(pts)) {
    return false;
  }
  if (!state.hasBasePts) {
    state.basePts = pts;
    state.hasBasePts = true;
  }
  const frame = frameIdx + 1;
  const outTimeMs = Math.max(0, Math.round((pts - state.basePts) / RTSP_PTS_TICKS_PER_MS));
  state.lastFrame = frame;
  state.lastOutTimeMs = outTimeMs;
  if (
    state.hasEmitted &&
    frameIdx !== 0 &&
    outTimeMs - state.lastEmitOutTimeMs < RTSP_PROGRESS_PERIOD_MS &&
    monoMs - state.lastEmitMonoMs < RTSP_PROGRESS_PERIOD_MS
  ) {
    return false;
  }
  state.hasEmitted = true;
  state.lastEmitFrame = frame;
  state.lastEmitOutTimeMs = outTimeMs;
  state.lastEmitMonoMs = monoMs;
  return true;
}

/**
 * Consumes a raw RTSP `-stats_mux_pre:v:0` byte chunk in place (`0` allocs), invoking `onSample`
 * on frame `0` and every `>= 500 ms`.
 *
 * @param {Uint8Array} chunk - Raw `pipe:5` byte chunk.
 * @param {RtspMuxStatsParserState} state - Per-spawn parser state.
 * @param {(frame: number, outTimeMs: number) => void} onSample - Sample callback.
 */
function consumeRtspMuxStatsChunk(chunk, state, onSample) {
  const len = chunk ? chunk.length : 0;
  if (len <= 0) {
    return;
  }
  const monoMs = performance.now();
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
    if (!state.lineOverflow && state.lineLen > 0 && applyRtspMuxStatsLine(state, monoMs)) {
      onSample(state.lastFrame, state.lastOutTimeMs);
    }
    state.lineLen = 0;
    state.lineOverflow = false;
  }
}

/**
 * @typedef {{
 *   pid?: number,
 *   exitCode?: number|null,
 *   signalCode?: string|null,
 *   stdin?: { end?: () => unknown }|null,
 *   kill?: (signal?: NodeJS.Signals|number) => unknown,
 *   once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 * }} SignallableDecoderChild
 */

/**
 * Returns true when a child process has already reported an exit code or terminating signal.
 *
 * @param {{ exitCode?: number|null, signalCode?: string|null }|null|undefined} proc - Candidate child process.
 * @returns {boolean}
 */
function hasChildProcessExited(proc) {
  return proc
    ? (proc.exitCode !== null && proc.exitCode !== undefined) ||
        (proc.signalCode !== null && proc.signalCode !== undefined)
    : true;
}

/**
 * Closes stdin and terminates an FFmpeg child process with SIGTERM followed by a 2s SIGKILL escalation.
 *
 * @param {SignallableDecoderChild|null|undefined} proc - Target FFmpeg child process or test double.
 * @param {ManagedTimer} killTimer - Timer governing the SIGKILL escalation window.
 */
function stopDecoderChild(proc, killTimer) {
  killTimer.clear();
  if (!proc) {
    return;
  }
  try {
    if (proc.stdin && proc.stdin.end) {
      proc.stdin.end();
    }
  } catch (err) {
    // Ignore errors when closing decoder stdin.
  }
  if (!Camera.canSignalProcess(proc) || hasChildProcessExited(proc)) {
    return;
  }
  let exited = false;
  const onExit = () => {
    exited = true;
    killTimer.clear();
  };
  if (typeof proc.once === 'function') {
    proc.once('exit', onExit);
  }
  try {
    if (proc.kill) {
      proc.kill(PROCESS_SIGNALS.SIGTERM);
    }
  } catch (err) {
    // Ignore errors when sending SIGTERM.
  }
  if (exited || hasChildProcessExited(proc)) {
    if (typeof proc.removeListener === 'function') {
      proc.removeListener('exit', onExit);
    }
    killTimer.clear();
    return;
  }
  killTimer.after(DECODER_SIGKILL_DELAY_MS, () => {
    if (typeof proc.removeListener === 'function') {
      proc.removeListener('exit', onExit);
    }
    if (exited || !Camera.canSignalProcess(proc) || hasChildProcessExited(proc)) {
      return;
    }
    try {
      if (proc.kill) {
        proc.kill(PROCESS_SIGNALS.SIGKILL);
      }
    } catch (err) {
      // Ignore errors if decoder already exited before SIGKILL.
    }
  });
}

/**
 * Owns a P2P video FFmpeg child and optional standalone AAC audio FFmpeg child together with their
 * EOF audio drain coordination and SIGTERM/SIGKILL teardown.
 */
class P2pDecoderPair {
  /**
   * @param {import("child_process").ChildProcess} videoProc - Spawned video FFmpeg child.
   * @param {import("child_process").ChildProcess|null} audioProc - Optional spawned AAC audio FFmpeg child.
   * @param {number} [traceMode=DEC_TRACE_MODE_P2P] - Numeric decoder trace mode (`DEC_TRACE_MODE_*`).
   */
  constructor(videoProc, audioProc, traceMode = DEC_TRACE_MODE_P2P) {
    /** @type {import("child_process").ChildProcess} */
    this.videoProc = videoProc;
    /** @type {import("child_process").ChildProcess|null} */
    this.audioProc = audioProc;
    /** @type {number} */
    this.traceMode = traceMode;
    /** @type {import("node:stream").Writable|null} */
    this.stdin = videoProc.stdin;
    /** @type {import("node:stream").Readable|null} */
    this.stdout = videoProc.stdout;
    /** @type {import("node:stream").Readable|null} */
    this.stderr = videoProc.stderr;
    /** @type {import("node:stream").Writable|null} */
    this.audioStdin = audioProc ? audioProc.stdin : null;
    /** @type {import("node:stream").Readable|null} */
    this.audioStdout = audioProc ? audioProc.stdout : null;
    /** @type {boolean} */
    this.inputFlushing = false;
    /** @type {boolean} */
    this.audioSettled = !audioProc;
    /** @type {ManagedTimer} */
    this.audioEofTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.videoKillTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.audioKillTimer = new ManagedTimer();
    /** @type {(() => void)|null} */
    this.onAudioSettled = null;
  }

  /**
   * Returns true when an exiting video decoder should wait for the standalone audio child to finish EOF drain.
   *
   * @param {boolean} isBackfill - Whether the session is playing a backfill clip.
   * @param {number|null} code - Video FFmpeg exit code.
   * @returns {boolean}
   */
  shouldWaitForAudioEof(isBackfill, code) {
    return !this.audioSettled ? Boolean(this.inputFlushing || (isBackfill && code === 0)) : false;
  }

  /**
   * Marks input pipes as flushing EOF so an exiting video child waits for trailing PCM audio.
   */
  markInputFlushing() {
    if (!this.audioSettled) {
      this.inputFlushing = true;
    }
  }

  /**
   * Detaches the audio child stdin reference once the audio child errors or exits.
   */
  clearAudioStdin() {
    this.audioStdin = null;
  }

  /**
   * Marks the standalone AAC audio child settled, clears its EOF timer, and runs any deferred detach callback.
   */
  settleAudio() {
    if (this.audioSettled) {
      return;
    }
    this.audioSettled = true;
    this.audioEofTimer.clear();
    const cb = this.onAudioSettled;
    this.onAudioSettled = null;
    if (cb) {
      cb();
    }
  }

  /**
   * Registers a bounded EOF drain callback for the standalone audio child.
   *
   * @param {{ timeoutMs: number, onTimeout: () => void, onSettled: () => void }} opts - EOF wait callbacks.
   */
  waitForAudioEof(opts) {
    if (this.audioSettled) {
      opts.onSettled();
      return;
    }
    this.onAudioSettled = opts.onSettled;
    this.audioEofTimer.after(opts.timeoutMs, () => {
      const pendingCb = this.onAudioSettled;
      this.stopAudio();
      opts.onTimeout();
      if (pendingCb) {
        pendingCb();
      }
    });
  }

  /**
   * Terminates only the standalone AAC audio child and clears any pending EOF timer.
   */
  stopAudio() {
    this.audioSettled = true;
    this.audioEofTimer.clear();
    this.onAudioSettled = null;
    this.audioStdin = null;
    stopDecoderChild(this.audioProc, this.audioKillTimer);
  }

  /**
   * Terminates both the standalone AAC audio child and the video FFmpeg child.
   */
  stop() {
    this.stopAudio();
    stopDecoderChild(this.videoProc, this.videoKillTimer);
  }
}

/**
 * Attaches an in-place progress/stats pipe listener (`pipe:3` `-progress` on P2P, `pipe:5` `{n} {pts}` on RTSP)
 * emitting `DEC_PROGRESS`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair|import("child_process").ChildProcess} decoder - Spawned decoder pair or RTSP process.
 * @param {number} sessionId - Owning decoder session ID.
 */
function attachProgressPipeTracer(cam, decoder, sessionId) {
  const isPair = decoder instanceof P2pDecoderPair;
  const progressStream = isPair
    ? getChildStdioStream(decoder.videoProc, P2P_PROGRESS_FD)
    : getChildStdioStream(decoder, RTSP_PROGRESS_FD);
  if (!progressStream) {
    return;
  }
  bindPipeErrorGuard(progressStream);
  if (isPair) {
    const progressState = createProgressParserState();
    progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
      consumeDecoderProgressChunk(chunk, progressState, (frame, outTimeMs, dropFrames) => {
        if (!decoderTraceVec) {
          return;
        }
        decoderTraceVec[0] = resolveCamTraceId(cam);
        decoderTraceVec[1] = dropFrames > 0 ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK;
        decoderTraceVec[2] = sessionId;
        decoderTraceVec[3] = frame;
        decoderTraceVec[4] = outTimeMs;
        decoderTraceVec[5] = dropFrames;
        decoderTraceVec[6] = decoder.traceMode;
        traceEmit(TRACE_EVENTS.DEC_PROGRESS, decoderTraceVec);
      });
    });
    return;
  }

  const rtspState = createRtspMuxStatsState();
  const emitRtspSample = (/** @type {number} */ frame, /** @type {number} */ outTimeMs) => {
    if (!decoderTraceVec) {
      return;
    }
    decoderTraceVec[0] = resolveCamTraceId(cam);
    decoderTraceVec[1] = TRACE_FLAGS.OK;
    decoderTraceVec[2] = sessionId;
    decoderTraceVec[3] = frame;
    decoderTraceVec[4] = outTimeMs;
    decoderTraceVec[5] = 0;
    decoderTraceVec[6] = DEC_TRACE_MODE_RTSP;
    traceEmit(TRACE_EVENTS.DEC_PROGRESS, decoderTraceVec);
  };
  progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
    consumeRtspMuxStatsChunk(chunk, rtspState, emitRtspSample);
  });
  const flushOnClose = () => {
    if (!rtspState.lineOverflow && rtspState.lineLen > 0) {
      if (applyRtspMuxStatsLine(rtspState, performance.now())) {
        emitRtspSample(rtspState.lastFrame, rtspState.lastOutTimeMs);
      }
      rtspState.lineLen = 0;
    }
    if (rtspState.lastFrame > 0 && (!rtspState.hasEmitted || rtspState.lastFrame !== rtspState.lastEmitFrame)) {
      rtspState.hasEmitted = true;
      rtspState.lastEmitFrame = rtspState.lastFrame;
      emitRtspSample(rtspState.lastFrame, rtspState.lastOutTimeMs);
    }
  };
  if (typeof progressStream.once === 'function') {
    progressStream.once('close', flushOnClose);
  } else {
    progressStream.on('close', flushOnClose);
  }
}

/**
 * Interns non-boilerplate FFmpeg decoder `stderr` lines and emits `TRACE_EVENTS.DEC_STDERR`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair|import("child_process").ChildProcess} decoder - Spawned decoder pair or RTSP process.
 * @param {number} sessionId - Owning decoder session ID.
 */
function attachStderrLineTracer(cam, decoder, sessionId) {
  const isPair = decoder instanceof P2pDecoderPair;
  const stderrSource = isPair ? decoder.videoProc : decoder;
  if (!stderrSource || !stderrSource.stderr || typeof stderrSource.stderr.on !== 'function') {
    return;
  }
  let pendingLine = '';
  const flushStderrLine = (/** @type {string} */ rawLine) => {
    if (DEC_STDERR_BOILERPLATE_REGEX.test(rawLine)) {
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || DEC_STDERR_BOILERPLATE_REGEX.test(trimmed) || DEC_STDERR_SECONDARY_WRAPPER_REGEX.test(trimmed)) {
      return;
    }
    const cleanedLines = extractFfmpegStderrLines(trimmed);
    for (const cleanLine of cleanedLines) {
      if (
        !DEC_STDERR_BOILERPLATE_REGEX.test(cleanLine) &&
        !DEC_STDERR_SECONDARY_WRAPPER_REGEX.test(cleanLine) &&
        decoderTraceVec
      ) {
        const strId = internTraceString(cleanLine);
        decoderTraceVec[0] = resolveCamTraceId(cam);
        decoderTraceVec[1] = TRACE_FLAGS.NONE;
        decoderTraceVec[2] = sessionId;
        decoderTraceVec[3] = strId;
        decoderTraceVec[4] = isPair ? decoder.traceMode : DEC_TRACE_MODE_RTSP;
        decoderTraceVec[5] = 0;
        decoderTraceVec[6] = 0;
        traceEmit(TRACE_EVENTS.DEC_STDERR, decoderTraceVec);
      }
    }
  };
  stderrSource.stderr.on('data', (/** @type {Buffer|string} */ chunk) => {
    const combined = pendingLine + String(chunk);
    const parts = combined.split(/\r?\n/);
    const tail = parts.pop() || '';
    for (const line of parts) {
      flushStderrLine(line);
    }
    pendingLine = tail.length > MAX_STDERR_TRACE_BUFFER_CHARS ? tail.slice(0, MAX_STDERR_TRACE_BUFFER_CHARS) : tail;
  });
  if (typeof stderrSource.stderr.once === 'function') {
    stderrSource.stderr.once('close', () => {
      if (pendingLine) {
        flushStderrLine(pendingLine);
        pendingLine = '';
      }
    });
  }
}

/**
 * Returns true when a child process readable pipe is still open and supports `.once('close', ...)`.
 *
 * @param {import("node:stream").Readable|import("node:events").EventEmitter|null|undefined} stream - Candidate pipe.
 * @returns {stream is import("node:stream").Readable}
 */
function hasUnclosedReadablePipe(stream) {
  return Boolean(
    stream &&
    ('closed' in stream || 'readableEnded' in stream) &&
    !('closed' in stream && stream.closed) &&
    !('readableEnded' in stream && stream.readableEnded) &&
    typeof stream.once === 'function'
  );
}

/**
 * Attaches stdout rawvideo frame chunking, audio PCM pipe ingestion, and stderr tail
 * buffering to a spawned FFmpeg decoder process or P2P decoder pair.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair|import("child_process").ChildProcess} decoder - Spawned decoder pair or RTSP process.
 * @param {{
 *   sessionId: number,
 *   audioEnabled?: boolean,
 *   onCompleteFrame: (buf: Uint8Array, now: number) => void,
 * }} streamOpts - Decoder session ID, audio flag, and complete-frame callback.
 * @returns {(includeAllLines?: boolean) => string} Getter returning cleaned stderr diagnostic line(s).
 */
function attachDecoderStreams(cam, decoder, streamOpts) {
  const {sessionId, onCompleteFrame, audioEnabled = AUDIO} = streamOpts;
  const isPair = decoder instanceof P2pDecoderPair;
  const frames = cam.getFrames();
  const frameScratchBuffer = frames.acquireDecoderReadBuffer();
  let bufferedBytes = 0;
  const session = cam.getSession();
  if (decoder.stdout) {
    bindPipeErrorGuard(decoder.stdout);
    decoder.stdout.on('data', (/** @type {Buffer} */ rawChunk) => {
      if (!session.isActiveDecoder(decoder, sessionId)) {
        bufferedBytes = 0;
        return;
      }
      let readCursor = 0;
      const chunkByteLen = rawChunk.length;
      while (readCursor < chunkByteLen) {
        const remainingFrameBytes = FRAME - bufferedBytes;
        const availableChunkBytes = chunkByteLen - readCursor;
        const copyByteCount = remainingFrameBytes < availableChunkBytes ? remainingFrameBytes : availableChunkBytes;
        rawChunk.copy(frameScratchBuffer, bufferedBytes, readCursor, readCursor + copyByteCount);
        bufferedBytes += copyByteCount;
        readCursor += copyByteCount;
        if (bufferedBytes >= FRAME) {
          if (session.isActiveDecoder(decoder, sessionId)) {
            if (TRACE_ENABLED && decoderTraceVec) {
              decoderTraceVec[2] = sessionId;
              emitDecodedFrameVec(cam, frameScratchBuffer, isPair ? decoder.traceMode : DEC_TRACE_MODE_RTSP);
            }
            inStreamFrameDispatch = true;
            try {
              onCompleteFrame(frameScratchBuffer, Date.now());
            } finally {
              inStreamFrameDispatch = false;
            }
          }
          bufferedBytes = 0;
        }
      }
    });
  }

  const audioStdout = audioEnabled
    ? isPair
      ? decoder.audioStdout
      : getChildStdioStream(decoder, RTSP_AUDIO_STDOUT_FD)
    : null;
  if (audioStdout && typeof audioStdout.on === 'function') {
    bindPipeErrorGuard(audioStdout);
    audioStdout.on('data', (/** @type {Uint8Array} */ audioChunk) => {
      if (session.isActiveDecoder(decoder, sessionId)) {
        appendAudioPcmChunk(cam, audioChunk);
      }
    });
  }

  const stderrSource = isPair ? decoder.videoProc : decoder;
  if (stderrSource && stderrSource.stderr) {
    bindPipeErrorGuard(stderrSource.stderr);
  }
  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(stderrSource, STDERR_TAIL_MAX_CHARS);
  if (TRACE_ENABLED) {
    attachProgressPipeTracer(cam, decoder, sessionId);
    attachStderrLineTracer(cam, decoder, sessionId);
  }
  return (includeAllLines = false) =>
    includeAllLines ? stderrCollector.getSummary() || stderrCollector.getLastLine() : stderrCollector.getLastLine();
}

/**
 * Defers detaching `dec` until video stdout closes and any active EOF audio flush finishes (bounded by timeout).
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting decoder handle.
 * @param {P2pDecoderPair|null} pairWaitingAudio - Active P2P pair when waiting for audio EOF, else null.
 */
function deferP2pDecoderDetach(cam, dec, pairWaitingAudio) {
  const session = cam.getSession();
  let videoStdoutDone = !session.shouldDeferDecoderDetachOnExit(dec);
  let audioFlushDone = !pairWaitingAudio;
  const finishDeferredDetach = () => {
    if (!videoStdoutDone || !audioFlushDone) {
      return;
    }
    if (session.isDecoderProcess(dec)) {
      session.resumeDecoderStdout();
    }
    session.detachDecoderIfMatch(dec, false);
  };
  if (!videoStdoutDone) {
    const onVideoStdoutClose = () => {
      videoStdoutDone = true;
      finishDeferredDetach();
    };
    if (dec.stdout && typeof dec.stdout.once === 'function') {
      dec.stdout.once('close', onVideoStdoutClose);
    } else if (dec.stdout && typeof dec.stdout.on === 'function') {
      dec.stdout.on('close', onVideoStdoutClose);
    }
  }
  if (pairWaitingAudio) {
    pairWaitingAudio.waitForAudioEof({
      timeoutMs: AUDIO_EOF_FLUSH_TIMEOUT_MS,
      onTimeout: () => {
        if (session.isDecoderProcess(pairWaitingAudio)) {
          session.drainPendingDecoderInput(AUDIO);
        }
      },
      onSettled: () => {
        audioFlushDone = true;
        finishDeferredDetach();
      },
    });
  }
  if (cam.shouldResumePausedDecoderOnExit()) {
    session.resumeDecoderStdout();
  }
}

/**
 * Handles FFmpeg P2P/backfill decoder process exit without discarding unread tail frames
 * or queued/buffered PCM audio that are still flushing on EOF.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting FFmpeg decoder handle.
 * @param {{
 *   sessionId: number,
 *   code: number|null,
 *   uptimeMs?: number,
 *   frames?: number,
 *   getLastStderrLine?: (includeAllLines?: boolean) => string,
 * }} exitMeta - Exiting session identifier, exit code, trace metrics, and optional stderr getter.
 */
function handleP2pDecoderExit(cam, dec, exitMeta) {
  const {sessionId: mySession, code, uptimeMs = 0, frames = 0, getLastStderrLine = () => ''} = exitMeta;
  const session = cam.getSession();
  const pair = dec instanceof P2pDecoderPair ? dec : null;
  if (TRACE_ENABLED && (pair || session.isDecoderProcess(dec))) {
    const mode = pair ? pair.traceMode : resolveP2pTraceMode(cam);
    emitDecExitTrace(cam, mySession, {mode, code, uptimeMs, frames});
  }
  const waitAudioFlush = Boolean(
    pair && session.isDecoderProcess(pair) && pair.shouldWaitForAudioEof(session.isBackfillPlayback(), code)
  );
  if (pair && !waitAudioFlush) {
    pair.stopAudio();
  }
  if (session.shouldDeferDecoderDetachOnExit(dec) || waitAudioFlush) {
    deferP2pDecoderDetach(cam, dec, waitAudioFlush ? pair : null);
    return;
  }
  if (session.isDecoderProcess(dec)) {
    session.resumeDecoderStdout();
  }
  if (session.detachDecoderIfMatch(dec, false)) {
    if (cam.shouldLogUnexpectedDecoderExit(mySession, code)) {
      log.warn(
        cam,
        'decoder exited while stream active (initiator=ffmpeg-decoder, code=' +
          code +
          ', session=' +
          mySession +
          '): ' +
          getLastStderrLine(!session.hasGotVideo())
      );
    }
  }
}

/**
 * Spawns the standalone lightweight P2P AAC audio decoder child when AUDIO is enabled.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {import("child_process").ChildProcess|null}
 */
function spawnP2pAudioChild(cam) {
  if (!AUDIO) {
    return null;
  }
  const audioArgs = buildP2pAudioDecoderArgs();
  try {
    return decoderSpawnFn('ffmpeg', /** @type {string[]} */ (audioArgs), {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    log.debug(cam, 'audio decoder spawn error (non-fatal): ' + formatErrorMessage(err));
    return null;
  }
}

/**
 * Wires error, exit, and close lifecycle handlers onto a P2P decoder pair's standalone audio child.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair} pair - Owning P2P decoder pair.
 */
function bindP2pAudioLifecycle(cam, pair) {
  const audioDec = pair.audioProc;
  if (!audioDec) {
    return;
  }
  const session = cam.getSession();
  audioDec.on('error', (/** @type {Error} */ err) => {
    pair.clearAudioStdin();
    if (session.isDecoderProcess(pair)) {
      session.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder error (non-fatal): ' + formatErrorMessage(err));
    pair.settleAudio();
  });
  audioDec.on('exit', (/** @type {number|null} */ code) => {
    pair.clearAudioStdin();
    if (session.isDecoderProcess(pair)) {
      session.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder exited (code=' + code + ')');
    if (hasUnclosedReadablePipe(audioDec.stdout)) {
      audioDec.stdout.once('close', () => pair.settleAudio());
      return;
    }
    pair.settleAudio();
  });
  if (typeof audioDec.on === 'function') {
    audioDec.on('close', () => pair.settleAudio());
  }
}

/** @type {(cam: Camera, mySession: number, delayMs: number) => void} */
let scheduleP2pDecoderSpawnRetry;

/**
 * Spawns a low-latency per-session FFmpeg decoder pair for an active camera livestream or backfill download.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [codec=cam.getSession().getVideoCodec()] - Video codec name reported by eufy-security-ws.
 */
function startDecoder(cam, codec = cam.getSession().getVideoCodec()) {
  const session = cam.getSession();
  const mySession = session.getId();
  const vfmt = HEVC_CODEC_REGEX.test(codec) ? 'hevc' : 'h264';
  const scaleFilter = buildScaleFilter(cam.getPreserveAspect());
  const args = buildP2pDecoderArgs(vfmt, scaleFilter);

  /** @type {import("child_process").ChildProcess} */
  let videoProc;
  try {
    const p2pStdio = /** @type {import("child_process").StdioOptions} */ (
      TRACE_ENABLED ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe']
    );
    videoProc = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: p2pStdio,
    });
  } catch (err) {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
    return;
  }

  const p2pTraceMode = resolveP2pTraceMode(cam);
  const pair = new P2pDecoderPair(videoProc, spawnP2pAudioChild(cam), p2pTraceMode);
  bindP2pAudioLifecycle(cam, pair);
  if (pair.stdin) {
    pair.stdin.on('error', ignorePipeWriteError);
    pair.stdin.on('drain', () => session.drainPendingDecoderInput(AUDIO, true));
  }
  if (pair.audioStdin) {
    pair.audioStdin.on('error', ignorePipeWriteError);
    pair.audioStdin.on('drain', () => session.drainPendingDecoderInput(AUDIO, true));
  }

  const spawnMonoMs = TRACE_ENABLED ? performance.now() : 0;
  let decodedFramesInSpawn = 0;
  const getLastStderrLine = attachDecoderStreams(cam, pair, {
    sessionId: mySession,
    onCompleteFrame: (frameBuf, now) => {
      decodedFramesInSpawn += 1;
      handleDecodedP2pFrame(cam, frameBuf, now);
    },
  });

  let settled = false;
  videoProc.on('error', (/** @type {Error} */ e) => {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(e));
    if (settled) {
      return;
    }
    settled = true;
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {mode: pair.traceMode, code: -1, uptimeMs, frames: decodedFramesInSpawn});
    }
    pair.stopAudio();
    if (session.isDecoderProcess(pair)) {
      session.resumeDecoderStdout();
    }
    const wasAttached = session.detachDecoderIfMatch(pair, false);
    if ((wasAttached || !session.hasDecoderProcess()) && session.isCurrent(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
  });

  videoProc.on('exit', (/** @type {number|null} */ exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    handleP2pDecoderExit(cam, pair, {
      sessionId: mySession,
      code: exitCode,
      uptimeMs: TRACE_ENABLED ? performance.now() - spawnMonoMs : 0,
      frames: decodedFramesInSpawn,
      getLastStderrLine,
    });
  });

  if (settled) {
    return;
  }
  if (TRACE_ENABLED) {
    emitDecSpawnTrace(cam, pair.traceMode, videoProc.pid || 0);
  }
  session.attachDecoder(pair);
  log.debug(cam, 'started FFmpeg decoder (codec=' + vfmt + ', session=' + mySession + ')');
}

/**
 * Schedules a deferred P2P/backfill decoder spawn retry when queued packets remain on the active session.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Backoff delay in milliseconds.
 */
scheduleP2pDecoderSpawnRetry = (cam, mySession, delayMs) => {
  const session = cam.getSession();
  getDecoderSpawnState(cam).p2pRetryTimer.after(delayMs, () => {
    if (!session.hasDecoderProcess() && session.isCurrent(mySession) && session.hasPendingVideoPackets()) {
      startDecoder(cam);
    }
  });
};

/** @type {(cam: Camera, mySession: number, delayMs: number) => void} */
let scheduleRtspRetryForSession;

/**
 * Spawns a low-latency FFmpeg RTSP client decoder that pulls directly from a camera's HomeBase
 * RTSP URL without using the shared P2P livestream slot.
 *
 * @param {Camera} cam - Camera state object.
 * @param {{ audioEnabled?: boolean }} [opts={}] - Optional RTSP audio pipe override.
 */
function startRtspDecoder(cam, opts = {}) {
  const session = cam.getSession();
  session.clearRtspRetryTimer();
  const mySession = session.getId();
  const rtspUrl = cam.getRtspUrl();
  const audioEnabled =
    opts.audioEnabled !== undefined ? Boolean(opts.audioEnabled && AUDIO) : session.hasRtspAudioForUrl(rtspUrl, AUDIO);
  const args = buildRtspDecoderArgs(rtspUrl, buildScaleFilter(cam.getPreserveAspect()), {
    directRtsp: cam.isRtspDirect(),
    audioEnabled,
  });

  /** @type {import("child_process").ChildProcess} */
  let rtspProcess;
  try {
    const audioPipeSpec = audioEnabled ? 'pipe' : 'ignore';
    const rtspStdio = /** @type {import("child_process").StdioOptions} */ (
      TRACE_ENABLED
        ? ['ignore', 'pipe', 'pipe', 'ignore', audioPipeSpec, 'pipe']
        : ['ignore', 'pipe', 'pipe', 'ignore', audioPipeSpec]
    );
    rtspProcess = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: rtspStdio,
    });
  } catch (err) {
    log.error(cam, 'RTSP decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
    return;
  }

  const spawnMonoMs = TRACE_ENABLED ? performance.now() : 0;
  let decodedFramesInSpawn = 0;
  const getLastStderrLine = attachDecoderStreams(cam, rtspProcess, {
    sessionId: mySession,
    audioEnabled,
    onCompleteFrame: (frameBuf, now) => {
      decodedFramesInSpawn += 1;
      handleDecodedRtspFrame(cam, frameBuf, now);
    },
  });

  let settled = false;
  rtspProcess.on('error', (e) => {
    log.error(cam, 'RTSP decoder process error: ' + formatErrorMessage(e));
    if (settled) {
      return;
    }
    settled = true;
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {mode: DEC_TRACE_MODE_RTSP, code: -1, uptimeMs, frames: decodedFramesInSpawn});
    }
    const wasAttached = session.detachDecoderIfMatch(rtspProcess, true);
    if ((wasAttached || !session.hasDecoderProcess()) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  rtspProcess.on('exit', (exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {
        mode: DEC_TRACE_MODE_RTSP,
        code: exitCode,
        uptimeMs,
        frames: decodedFramesInSpawn,
      });
    }
    const wasAttached = session.detachDecoderIfMatch(rtspProcess, true);
    if ((wasAttached || !session.hasDecoderProcess()) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const lastLine = getLastStderrLine(!session.isEstablishedRtsp());
      const preVideo = decodedFramesInSpawn === 0 && !session.isEstablishedRtsp();
      if (audioEnabled && preVideo && RTSP_NO_AUDIO_STREAM_STDERR_REGEX.test(lastLine)) {
        session.markRtspAudioAbsent(rtspUrl);
        log.debug(cam, 'RTSP stream has no audio track, respawning video-only decoder (session=' + mySession + ')');
        if (cam.canSpawnRtspDecoder(mySession)) {
          startRtspDecoder(cam, {audioEnabled: false});
        }
        return;
      }
      if (preVideo) {
        session.recordRtspRewakeHandshakeFailure(exitCode);
      }
      if ((session.isEstablishedRtsp() || cam.isRtspDirect()) && rtspDropCallback) {
        rtspDropCallback(cam, exitCode, lastLine);
        return;
      }
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, false);
      log.debug(
        cam,
        'RTSP decoder exited while camera waking/streaming (code=' +
          exitCode +
          ', session=' +
          mySession +
          '): ' +
          lastLine +
          ' - retrying in ' +
          delayMs +
          'ms'
      );
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  if (settled) {
    return;
  }
  if (TRACE_ENABLED) {
    emitDecSpawnTrace(cam, DEC_TRACE_MODE_RTSP, rtspProcess.pid || 0);
  }
  session.attachDecoder(rtspProcess, Date.now(), audioEnabled);
  log.debug(cam, 'started FFmpeg RTSP pull decoder (session=' + mySession + ')');
}

/**
 * Schedules an RTSP decoder retry timer for a specific session ID.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Retry delay in milliseconds.
 */
scheduleRtspRetryForSession = (cam, mySession, delayMs) => {
  const session = cam.getSession();
  session.scheduleRtspDecoderRetry(delayMs, () => {
    if (cam.canSpawnRtspDecoder(mySession)) {
      startRtspDecoder(cam);
    }
  });
};

/**
 * Closes the active FFmpeg decoder's video and audio input pipes on EOF (such as when a
 * HomeBase clip download completes) so FFmpeg flushes any buffered frames in its H.265/H.264
 * reorder buffer to stdout before exiting cleanly.
 *
 * @param {Camera} cam - Camera state object.
 */
function flushDecoderInput(cam) {
  const session = cam.getSession();
  if (!session.hasDecoderProcess() && !session.hasPendingVideoPackets()) {
    return;
  }
  session.markDecoderInputEnded();
}

/**
 * Stops a camera's active FFmpeg decoder process (or P2P video/audio pair) and clears its temporary A/V buffers.
 *
 * @param {Camera} targetCam - Camera state object.
 */
function stopDecoder(targetCam) {
  const spawnState = decoderSpawnStateByCam.get(targetCam);
  if (spawnState) {
    spawnState.p2pRetryTimer.clear();
  }
  const activeDec = targetCam.detachDecoder();
  if (!activeDec) {
    return;
  }
  if (activeDec instanceof P2pDecoderPair) {
    activeDec.stop();
    return;
  }
  stopDecoderChild(activeDec, new ManagedTimer());
}

/**
 * Converts a serialized Buffer payload from eufy-security-ws into a Node.js Buffer.
 *
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload|null|undefined} eventPayload - Event payload.
 * @returns {Uint8Array}
 */
function extractPacketBytes(eventPayload) {
  const rawBuffer = eventPayload && eventPayload.buffer;
  if (!rawBuffer) {
    return EMPTY_PACKET_BUFFER;
  }
  if (Buffer.isBuffer(rawBuffer)) {
    return rawBuffer;
  }
  if (typeof rawBuffer === 'object' && 'data' in rawBuffer && Array.isArray(rawBuffer.data)) {
    return Buffer.from(rawBuffer.data);
  }
  return Buffer.from(/** @type {ArrayLike<number>} */ (rawBuffer));
}

/**
 * Returns the byte index immediately following an Annex-B start code (00 00 01 or 00 00 00 01)
 * at position 'scanOffset', or -1 if no start code begins at 'scanOffset'.
 *
 * @param {Uint8Array} packetBuf - Raw video packet buffer.
 * @param {number} scanOffset - Current scan index.
 * @returns {number}
 */
function findNalHeaderOffset(packetBuf, scanOffset) {
  if (packetBuf[scanOffset] !== 0 || packetBuf[scanOffset + 1] !== 0) {
    return -1;
  }
  const thirdByte = packetBuf[scanOffset + 2];
  if (thirdByte === 1) {
    return scanOffset + 3;
  }
  if (thirdByte === 0 && packetBuf[scanOffset + 3] === 1) {
    return scanOffset + 4;
  }
  return -1;
}

/**
 * Maps a 5-bit H.264 `nal_unit_type` (`0..31`) to its 8-bit NAL mask bit (`0` when untracked).
 *
 * @param {number} unitType - H.264 NAL unit type (`headerByte & 0x1f`).
 * @returns {number}
 */
function classifyH264NalBit(unitType) {
  if (unitType === H264_NAL_SPS) {
    return NAL_MASK_SPS;
  }
  if (unitType === H264_NAL_PPS) {
    return NAL_MASK_PPS;
  }
  if (unitType === H264_NAL_IDR) {
    return NAL_MASK_IDR;
  }
  if (unitType >= H264_NAL_NON_IDR_MIN && unitType <= H264_NAL_NON_IDR_MAX) {
    return NAL_MASK_NON_IDR;
  }
  return unitType === H264_NAL_SEI ? NAL_MASK_SEI : 0;
}

/**
 * Maps a 6-bit HEVC `nal_unit_type` (`0..63`) to its 8-bit NAL mask bit (`0` when untracked).
 *
 * @param {number} unitType - HEVC NAL unit type (`(headerByte >>> 1) & 0x3f`).
 * @returns {number}
 */
function classifyHevcNalBit(unitType) {
  if (unitType === HEVC_NAL_VPS) {
    return NAL_MASK_VPS;
  }
  if (unitType === HEVC_NAL_SPS) {
    return NAL_MASK_SPS;
  }
  if (unitType === HEVC_NAL_PPS) {
    return NAL_MASK_PPS;
  }
  if (unitType >= HEVC_NAL_IRAP_MIN && unitType <= HEVC_NAL_IRAP_MAX) {
    return NAL_MASK_IDR;
  }
  if (unitType <= HEVC_NAL_NON_IDR_MAX) {
    return NAL_MASK_NON_IDR;
  }
  return unitType === HEVC_NAL_PREFIX_SEI || unitType === HEVC_NAL_SUFFIX_SEI ? NAL_MASK_SEI : 0;
}

/**
 * Scans up to the first 4096 bytes of an Annex-B packet and returns an 8-bit NAL presence mask
 * (`1=VPS`, `2=SPS`, `4=PPS`, `8=IDR`, `16=NON_IDR`, `32=SEI`) without heap allocations.
 *
 * @param {Uint8Array} packetBuf - Raw Annex-B video packet buffer.
 * @param {string} codecName - Video codec string ('H264' or 'H265'/'HEVC').
 * @returns {number}
 */
function scanAnnexBNalMask(packetBuf, codecName) {
  if (!packetBuf || packetBuf.length < MIN_ANNEXB_PACKET_BYTES) {
    return 0;
  }
  const isHevcCodec = HEVC_CODEC_REGEX.test(codecName);
  const scanLimit = Math.min(packetBuf.length, KEY_PACKET_SCAN_BYTES);
  const maxStartPos = scanLimit - START_CODE_3_LEN;
  let mask = 0;
  for (let pos = 0; pos < maxStartPos; pos++) {
    const headerOffset = findNalHeaderOffset(packetBuf, pos);
    if (headerOffset < 0 || headerOffset >= scanLimit) {
      continue;
    }
    const headerByte = packetBuf[headerOffset];
    if (isHevcCodec) {
      mask |= classifyHevcNalBit((headerByte >>> 1) & HEVC_NAL_TYPE_MASK);
    } else {
      mask |= classifyH264NalBit(headerByte & H264_NAL_TYPE_MASK);
    }
    pos = headerOffset;
  }
  return mask;
}

/**
 * Inspects an Annex-B video packet to determine whether it contains codec parameter sets
 * (HEVC VPS=32 / SPS=33, or H.264 SPS=7) required for FFmpeg to initialize a decoder cleanly.
 *
 * @param {Uint8Array} packetBuf - Raw video packet buffer.
 * @param {string} codecName - Video codec string ('H264' or 'H265').
 * @returns {boolean} True if the packet starts with a keyframe parameter set.
 */
function isKeyPacket(packetBuf, codecName) {
  const isHevcCodec = HEVC_CODEC_REGEX.test(codecName);
  const maxScanOffset = Math.min(packetBuf.length - 4, KEY_PACKET_SCAN_BYTES);
  for (let pos = 0; pos < maxScanOffset; pos++) {
    const headerOffset = findNalHeaderOffset(packetBuf, pos);
    if (headerOffset < 0 || headerOffset >= packetBuf.length) {
      continue;
    }
    const headerByte = packetBuf[headerOffset];
    const unitType = isHevcCodec ? (headerByte >>> 1) & 0x3f : headerByte & 0x1f;
    const matchesParameterSet = isHevcCodec
      ? unitType === HEVC_NAL_VPS || unitType === HEVC_NAL_SPS
      : unitType === H264_NAL_SPS;
    if (matchesParameterSet) {
      return true;
    }
    pos = headerOffset;
  }
  return false;
}

/**
 * Handles an incoming raw video packet from eufy-security-ws.
 *
 * @param {Camera} targetCam - Camera state object.
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload} videoEvent - Livestream video data event.
 */
function onVideo(targetCam, videoEvent) {
  const session = targetCam.getSession();
  if (!session.canIngestP2pPacket()) {
    return;
  }

  const meta = videoEvent.metadata || {};
  const codec = meta.videoCodec || 'H265';
  const width = Number(meta.videoWidth) || 0;
  const height = Number(meta.videoHeight) || 0;
  const sourceFps = Number(meta.videoFPS) || 0;

  if (session.hasCodecChanged(codec)) {
    log.info(
      targetCam,
      'stream codec changed (' +
        session.getVideoCodec() +
        ' -> ' +
        codec +
        '), resetting decoder (initiator=camera-stream)'
    );
    stopDecoder(targetCam);
  } else if (session.hasDecoderProcess() && session.hasResolutionChanged(width, height)) {
    log.debug(
      targetCam,
      'stream resolution changed in-band (' + session.getDimensionsSummary() + ' -> ' + width + 'x' + height + ')'
    );
    session.updateStreamFormat(codec, width, height);
  }

  const packetNow = Date.now();
  const packetBytes = extractPacketBytes(videoEvent);
  const hasDecoder = session.hasDecoderProcess();
  const isBackfill = session.isBackfillPlayback();
  const backedOff = !hasDecoder && isP2pDecoderSpawnBackedOff(targetCam, packetNow);
  const dropBeforeKeyframe = !hasDecoder && !isBackfill && (backedOff || !isKeyPacket(packetBytes, codec));
  if (TRACE_ENABLED && decoderTraceVec) {
    const nalMask = scanAnnexBNalMask(packetBytes, codec);
    const isKey = (nalMask & KEYFRAME_TRACE_NAL_MASK) !== 0;
    const statusFlag = dropBeforeKeyframe ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK;
    decoderTraceVec[0] = resolveCamTraceId(targetCam);
    decoderTraceVec[1] = statusFlag | (isKey ? TRACE_FLAGS.KEYFRAME : TRACE_FLAGS.NONE);
    decoderTraceVec[2] = session.getId();
    decoderTraceVec[3] = packetBytes.byteLength;
    decoderTraceVec[4] = nalMask;
    decoderTraceVec[5] = Math.round(sourceFps);
    decoderTraceVec[6] = packDimensions(width, height);
    traceEmit(TRACE_EVENTS.P2P_VIDEO_PKT, decoderTraceVec);
  }
  if (dropBeforeKeyframe) {
    return;
  }
  if (!hasDecoder) {
    session.updateStreamFormat(codec, width, height);
    if (!backedOff) {
      startDecoder(targetCam);
    }
  }
  session.enqueueOrWriteVideoPacket(packetBytes);
  const {isFirstVideo, elapsedSec} = targetCam.markP2pVideoPacketReceived(packetNow, sourceFps);
  if (isFirstVideo) {
    log.info(
      targetCam,
      'first video (' +
        codec +
        ' ' +
        width +
        'x' +
        height +
        ') ' +
        elapsedSec +
        ' s after wake (session=' +
        session.getId() +
        ')'
    );
  }
}

/**
 * Handles an incoming raw AAC audio packet from eufy-security-ws and forwards it to the active decoder.
 *
 * @param {Camera} targetCam - Camera state object.
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload} audioEvent - Livestream audio data event.
 */
function onAudio(targetCam, audioEvent) {
  const session = targetCam.getSession();
  if (session.canIngestP2pPacket() && AUDIO) {
    const packetBytes = extractPacketBytes(audioEvent);
    if (TRACE_ENABLED && decoderTraceVec) {
      decoderTraceVec[0] = resolveCamTraceId(targetCam);
      decoderTraceVec[1] = TRACE_FLAGS.OK;
      decoderTraceVec[2] = session.getId();
      decoderTraceVec[3] = packetBytes.byteLength;
      decoderTraceVec[4] = 0;
      decoderTraceVec[5] = 0;
      decoderTraceVec[6] = 0;
      traceEmit(TRACE_EVENTS.P2P_AUDIO_PKT, decoderTraceVec);
    }
    session.enqueueOrWriteAudioPacket(packetBytes);
  }
}

module.exports = {
  configureDecoderHooks,
  setDecoderStopHandler,
  setRtspDropHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  buildRtspDecoderArgs,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  createProgressParserState,
  consumeDecoderProgressChunk,
  attachDecoderStreams,
  handleDecodedP2pFrame,
  handleDecodedRtspFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  startRtspDecoder,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
};
