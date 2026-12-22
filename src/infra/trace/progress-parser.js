// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation byte parser for FFmpeg -progress pipe chunks.
 */
'use strict';

const PROGRESS_LINE_BUF_BYTES = 64;
const DECIMAL_RADIX = 10;
const TENTHS_SCALE = 10;
const US_PER_MS = 1000;
const BYTES_PER_KB = 1024;
const UINT16_MASK = 0xffff;
const WORD_SHIFT_16 = 16;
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

module.exports = {
  clampTraceUint,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
};
