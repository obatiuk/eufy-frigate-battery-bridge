// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * ha-eufy-sdk-bridge 0.8.0 bounded HTTP byte-stream helpers for Annex-B live video
 * (`/stream/<sn>`), ADTS AAC audio (`/audio/<sn>`), and MP4 backfill downloads (`/recording/<sn>/<name>`).
 */
'use strict';

const {ManagedTimer} = require('../../../infra/timers');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {readHttpErrorSnippet} = require('../../../infra/upstream-health');
const {EUFY_ERROR_CODES} = require('../contract');
const {isPlainSdkObject, mapSdkErrorCode} = require('./sdk-protocol');
const {SDK_HTTP_TIMEOUT_MS, resolveSafeSdkHttpUrl} = require('./sdk-transport');

/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */

/**
 * @typedef {{
 *   read: () => Promise<{ done: boolean, value?: Uint8Array }>,
 *   cancel?: () => Promise<unknown>,
 *   releaseLock?: () => void,
 * }} SdkReaderLike
 */
/**
 * @typedef {{
 *   getReader?: () => SdkReaderLike,
 *   cancel?: () => Promise<unknown>,
 *   [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>,
 * }} SdkReadableBodyLike
 */
/**
 * @typedef {{
 *   ok: boolean,
 *   status: number,
 *   text?: () => Promise<string>,
 *   body?: SdkReadableBodyLike|null,
 * }} SdkStreamResponseLike
 */
/**
 * @typedef {(url: string, init?: { signal?: AbortSignal }) => Promise<SdkStreamResponseLike>} SdkStreamFetchLike
 */
/**
 * @typedef {{
 *   fetch?: SdkStreamFetchLike,
 *   connectTimeoutMs?: number,
 *   onChunk?: (chunk: Uint8Array) => void | Promise<void>,
 *   onComplete?: () => void,
 *   onError?: (err: unknown) => void,
 *   signal?: AbortSignal,
 * }} SdkByteStreamOptions
 */
/**
 * @typedef {Readonly<{
 *   ok: true,
 *   status: number,
 *   cancel: () => void,
 *   done: Promise<void>,
 * }> | Readonly<{
 *   ok: false,
 *   status: number,
 *   error: string,
 *   errorCode: EufyErrorCode,
 * }>} SdkByteStreamResult
 */
/**
 * @typedef {Readonly<{
 *   serial: string,
 *   storagePath: string,
 *   cipherId?: number,
 * }>} SdkRecordingTarget
 */
/**
 * @typedef {{
 *   cancelled: boolean,
 *   cancelSent: boolean,
 *   activeReader: SdkReaderLike|null,
 * }} StreamPumpState
 */

const SDK_LIVE_CONNECT_TIMEOUT_MS = 20000;
const SDK_RECORDING_CONNECT_TIMEOUT_MS = 30000;
const UNSAFE_SEGMENT_CHARS_REGEX = /[/\\\0]/;
const ENCODED_SEPARATOR_REGEX = /%2f|%5c/i;
const CODEC_SNIFF_SCAN_BYTES = 4096;
const MIN_ANNEXB_CODEC_BYTES = 5;
const START_CODE_3_LEN = 3;
const START_CODE_4_LEN = 4;
const H264_FORBIDDEN_MASK = 0x80;
const H264_REF_IDC_SHIFT = 5;
const H264_REF_IDC_MASK = 0x03;
const H264_NAL_TYPE_MASK = 0x1f;
const H264_NAL_SPS = 7;
const HEVC_FORBIDDEN_AND_LAYER_MSB_MASK = 0x81;
const HEVC_NAL_TYPE_SHIFT = 1;
const HEVC_NAL_TYPE_MASK = 0x3f;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_DEFAULT_LAYER_TID_BYTE = 0x01;
const H264_PROFILE_CAVLC_444 = 44;
const H264_PROFILE_BASELINE = 66;
const H264_PROFILE_MAIN = 77;
const H264_PROFILE_SCALABLE_BASELINE = 83;
const H264_PROFILE_SCALABLE_HIGH = 86;
const H264_PROFILE_EXTENDED = 88;
const H264_PROFILE_HIGH = 100;
const H264_PROFILE_HIGH_10 = 110;
const H264_PROFILE_MULTIVIEW_HIGH = 118;
const H264_PROFILE_HIGH_422 = 122;
const H264_PROFILE_STEREO_HIGH = 128;
const H264_PROFILE_MFC_HIGH = 134;
const H264_PROFILE_MFC_DEPTH_HIGH = 138;
const H264_PROFILE_HIGH_444 = 244;
const H264_PROFILE_IDCS = Object.freeze(
  new Set([
    H264_PROFILE_CAVLC_444,
    H264_PROFILE_BASELINE,
    H264_PROFILE_MAIN,
    H264_PROFILE_SCALABLE_BASELINE,
    H264_PROFILE_SCALABLE_HIGH,
    H264_PROFILE_EXTENDED,
    H264_PROFILE_HIGH,
    H264_PROFILE_HIGH_10,
    H264_PROFILE_MULTIVIEW_HIGH,
    H264_PROFILE_HIGH_422,
    H264_PROFILE_STEREO_HIGH,
    H264_PROFILE_MFC_HIGH,
    H264_PROFILE_MFC_DEPTH_HIGH,
    H264_PROFILE_HIGH_444,
  ])
);

/**
 * Returns the byte offset after an Annex-B start code at `pos`, or `-1`.
 *
 * @param {Uint8Array} buf - Raw Annex-B byte buffer.
 * @param {number} pos - Candidate start-code index.
 * @returns {number}
 */
function findStartCodeHeaderOffset(buf, pos) {
  if (buf[pos] !== 0 || buf[pos + 1] !== 0) {
    return -1;
  }
  const third = buf[pos + 2];
  if (third === 1) {
    return pos + START_CODE_3_LEN;
  }
  if (third === 0 && buf[pos + START_CODE_3_LEN] === 1) {
    return pos + START_CODE_4_LEN;
  }
  return -1;
}

/**
 * Detects `'H264'` or `'H265'` from Annex-B SPS/VPS NAL headers within the first 4096 bytes.
 * Returns `''` when no unambiguous parameter set header is present.
 *
 * @param {Uint8Array} chunk - Raw Annex-B video byte chunk.
 * @returns {'H264'|'H265'|''}
 */
function sniffAnnexBVideoCodec(chunk) {
  if (!chunk || chunk.length < MIN_ANNEXB_CODEC_BYTES) {
    return '';
  }
  const scanLimit = Math.min(chunk.length - 1, CODEC_SNIFF_SCAN_BYTES);
  for (let pos = 0; pos < scanLimit - 2; pos++) {
    const headerOffset = findStartCodeHeaderOffset(chunk, pos);
    if (headerOffset < 0 || headerOffset + 1 >= chunk.length) {
      continue;
    }
    const b0 = chunk[headerOffset];
    const b1 = chunk[headerOffset + 1];
    if ((b0 & HEVC_FORBIDDEN_AND_LAYER_MSB_MASK) === 0 && b1 === HEVC_DEFAULT_LAYER_TID_BYTE) {
      const hevcType = (b0 >>> HEVC_NAL_TYPE_SHIFT) & HEVC_NAL_TYPE_MASK;
      if (hevcType === HEVC_NAL_VPS || hevcType === HEVC_NAL_SPS) {
        return 'H265';
      }
    }
    if (
      (b0 & H264_FORBIDDEN_MASK) === 0 &&
      ((b0 >>> H264_REF_IDC_SHIFT) & H264_REF_IDC_MASK) > 0 &&
      (b0 & H264_NAL_TYPE_MASK) === H264_NAL_SPS &&
      H264_PROFILE_IDCS.has(b1)
    ) {
      return 'H264';
    }
    pos = headerOffset;
  }
  return '';
}

/**
 * Returns true when `segment` is safe to encode as a single URL path segment.
 * Rejects blank strings, `.`, `..`, raw `/`, `\`, null bytes, and `%2f`/`%5c` separators.
 *
 * @param {unknown} segment - Candidate path segment.
 * @returns {segment is string}
 */
function isSafePathSegment(segment) {
  if (typeof segment !== 'string' || !segment.trim()) {
    return false;
  }
  if (segment === '.' || segment === '..') {
    return false;
  }
  return !UNSAFE_SEGMENT_CHARS_REGEX.test(segment) && !ENCODED_SEPARATOR_REGEX.test(segment);
}

/**
 * Invokes an optional byte-stream callback inside `try/catch` so callback bugs are logged cleanly.
 *
 * @param {string} label - Diagnostic callback label.
 * @param {(() => void)|undefined} fn - Optional callback.
 */
function invokeSafeCallback(label, fn) {
  if (typeof fn !== 'function') {
    return;
  }
  try {
    fn();
  } catch (err) {
    log.error('bridge', 'ha-eufy-sdk-bridge ' + label + ' error: ' + formatErrorMessage(err));
  }
}

/**
 * Invokes `onError` cleanly, or logs when no `onError` handler was provided.
 *
 * @param {((err: unknown) => void)|undefined} onError - Optional stream error callback.
 * @param {unknown} err - Stream or callback error.
 */
function reportStreamError(onError, err) {
  if (typeof onError !== 'function') {
    log.error('bridge', 'ha-eufy-sdk-bridge byte stream error: ' + formatErrorMessage(err));
    return;
  }
  try {
    onError(err);
  } catch (cbErr) {
    log.error('bridge', 'ha-eufy-sdk-bridge onError callback error: ' + formatErrorMessage(cbErr));
  }
}

/**
 * Delivers one chunk to `opts.onChunk`, awaiting only when a thenable is returned so
 * synchronous live consumers avoid extra microtasks while async spools apply backpressure.
 *
 * @param {SdkByteStreamOptions} opts - Stream event callbacks.
 * @param {Uint8Array} chunk - Raw response chunk.
 * @returns {Promise<void>|void}
 */
function deliverChunk(opts, chunk) {
  if (typeof opts.onChunk !== 'function') {
    return;
  }
  const result = opts.onChunk(chunk);
  if (result && typeof result.then === 'function') {
    return result;
  }
}

/**
 * Pumps chunks from a Web `ReadableStream` or Node `AsyncIterable` body without mutating chunks.
 *
 * @param {SdkReadableBodyLike} body - Readable response body.
 * @param {StreamPumpState} state - Shared cancellation and active reader state.
 * @param {SdkByteStreamOptions} opts - Stream event callbacks.
 * @returns {Promise<void>}
 */
async function pumpStreamBody(body, state, opts) {
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    state.activeReader = reader;
    try {
      while (!state.cancelled) {
        const result = await reader.read();
        if (result.done || state.cancelled) {
          break;
        }
        if (result.value !== undefined) {
          const pending = deliverChunk(opts, result.value);
          if (pending) {
            await pending;
          }
        }
      }
    } finally {
      state.activeReader = null;
      if (typeof reader.releaseLock === 'function') {
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock-release errors after reader cancel/error.
        }
      }
    }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (body)) {
      if (state.cancelled) {
        break;
      }
      if (chunk !== undefined) {
        const pending = deliverChunk(opts, chunk);
        if (pending) {
          await pending;
        }
      }
    }
    return;
  }
  throw new Error('response body is not readable');
}

/**
 * Cancels the active reader or response body best-effort without rejecting.
 *
 * @param {SdkReadableBodyLike} body - Response body reference.
 * @param {StreamPumpState} state - Shared pump cancellation state.
 */
function cancelStreamBody(body, state) {
  if (state.cancelSent) {
    return;
  }
  state.cancelSent = true;
  const target = state.activeReader && typeof state.activeReader.cancel === 'function' ? state.activeReader : body;
  if (typeof target.cancel === 'function') {
    try {
      Promise.resolve(target.cancel()).catch(() => {
        // Best-effort cancellation on closing HTTP byte stream.
      });
    } catch {
      // Ignore synchronous throws from body/reader cancel during stream teardown.
    }
  }
}

/**
 * Formats an HTTP error status and snippet, extracting structured JSON `reason` (e.g. `no-data`)
 * so station timeout/missing-recording errors stay distinguishable in logs.
 *
 * @param {number} status - HTTP status code.
 * @param {string} snippet - Bounded response body snippet.
 * @returns {string}
 */
function formatHttpErrorDetail(status, snippet) {
  if (!snippet) {
    return 'HTTP ' + status;
  }
  try {
    const parsed = JSON.parse(snippet);
    if (isPlainSdkObject(parsed) && typeof parsed.reason === 'string' && parsed.reason.trim()) {
      const reason = parsed.reason.trim();
      const msg = typeof parsed.error === 'string' ? parsed.error.trim() : '';
      const prefix = 'HTTP ' + status + ' (reason=' + reason + ')';
      return msg ? prefix + ': ' + msg : prefix;
    }
  } catch {
    // Non-JSON or truncated error body falls through to raw snippet formatting.
  }
  return 'HTTP ' + status + ': ' + snippet;
}

/**
 * Resolves a failed HTTP or fetch exception into a frozen `SdkByteStreamResult`.
 *
 * @param {unknown} err - Caught fetch error.
 * @param {boolean} timedOut - Whether the connect timeout timer fired.
 * @param {number} timeoutMs - Connect timeout duration in milliseconds.
 * @returns {SdkByteStreamResult}
 */
function buildFetchFailureResult(err, timedOut, timeoutMs) {
  if (timedOut) {
    return Object.freeze({
      ok: false,
      status: 0,
      error: 'request timed out after ' + timeoutMs + 'ms',
      errorCode: EUFY_ERROR_CODES.TIMEOUT,
    });
  }
  const error = formatErrorMessage(err);
  return Object.freeze({ok: false, status: 0, error, errorCode: mapSdkErrorCode(error)});
}

/**
 * Opens a bounded HTTP GET byte stream against `httpBaseUrl` + `pathname`.
 * The connect timeout clears as soon as response headers arrive so long-lived streams are not truncated.
 *
 * @param {string} httpBaseUrl - Configured `ha-eufy-sdk-bridge` HTTP base URL.
 * @param {string} pathname - Origin-relative path starting with `/`.
 * @param {SdkByteStreamOptions} [options={}] - Injectable fetch, timeout, abort signal, and chunk callbacks.
 * @returns {Promise<SdkByteStreamResult>}
 */
async function openSdkByteStream(httpBaseUrl, pathname, options = {}) {
  const targetUrl = resolveSafeSdkHttpUrl(httpBaseUrl, pathname);
  if (!targetUrl) {
    return Object.freeze({
      ok: false,
      status: 0,
      error: 'invalid SDK HTTP base URL or path',
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
    });
  }
  const fetchFn =
    typeof options.fetch === 'function'
      ? options.fetch
      : typeof globalThis.fetch === 'function'
        ? /** @type {SdkStreamFetchLike} */ (globalThis.fetch)
        : null;
  if (!fetchFn) {
    return Object.freeze({
      ok: false,
      status: 0,
      error: 'fetch unavailable',
      errorCode: EUFY_ERROR_CODES.FAILED,
    });
  }
  const callerSignal = options.signal;
  if (callerSignal && callerSignal.aborted) {
    return Object.freeze({
      ok: false,
      status: 0,
      error: 'request aborted',
      errorCode: EUFY_ERROR_CODES.CLOSED,
    });
  }
  const controller = new AbortController();
  /** @type {() => void} */
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, {once: true});
  }
  const removeAbortListener = () => {
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };
  const timeoutMs =
    typeof options.connectTimeoutMs === 'number' && options.connectTimeoutMs > 0
      ? options.connectTimeoutMs
      : SDK_HTTP_TIMEOUT_MS;
  const connectTimer = new ManagedTimer();
  let timedOut = false;
  connectTimer.after(timeoutMs, () => {
    timedOut = true;
    controller.abort();
  });

  /** @type {SdkStreamResponseLike} */
  let res;
  try {
    res = await fetchFn(targetUrl, {signal: controller.signal});
  } catch (err) {
    connectTimer.clear();
    removeAbortListener();
    return buildFetchFailureResult(err, timedOut, timeoutMs);
  }
  connectTimer.clear();

  if (!res.ok) {
    removeAbortListener();
    const snippet = await readHttpErrorSnippet(res);
    const error = formatHttpErrorDetail(res.status, snippet);
    return Object.freeze({ok: false, status: res.status, error, errorCode: mapSdkErrorCode(error)});
  }
  const body = res.body;
  if (!body) {
    removeAbortListener();
    return Object.freeze({
      ok: false,
      status: res.status,
      error: 'missing response body',
      errorCode: EUFY_ERROR_CODES.FAILED,
    });
  }

  /** @type {StreamPumpState} */
  const state = {cancelled: false, cancelSent: false, activeReader: null};
  const cancel = () => {
    if (state.cancelled) {
      return;
    }
    state.cancelled = true;
    removeAbortListener();
    cancelStreamBody(body, state);
    controller.abort();
  };
  const done = (async () => {
    try {
      await pumpStreamBody(body, state, options);
      if (!state.cancelled) {
        invokeSafeCallback('onComplete', options.onComplete);
      }
    } catch (err) {
      if (!state.cancelled) {
        reportStreamError(options.onError, err);
      }
    } finally {
      removeAbortListener();
    }
  })();

  return Object.freeze({ok: true, status: res.status, cancel, done});
}

/**
 * Opens the Annex-B live video stream (`GET /stream/<sn>`) from `ha-eufy-sdk-bridge`.
 *
 * @param {string} httpBaseUrl - Configured HTTP base URL.
 * @param {string} serial - Camera hardware serial number.
 * @param {SdkByteStreamOptions} [options={}] - Stream options and callbacks.
 * @returns {Promise<SdkByteStreamResult>}
 */
function openSdkVideoStream(httpBaseUrl, serial, options = {}) {
  if (!isSafePathSegment(serial)) {
    return Promise.resolve(
      Object.freeze({
        ok: false,
        status: 0,
        error: 'invalid camera serial path segment',
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      })
    );
  }
  const resolvedOpts =
    options.connectTimeoutMs === undefined ? {...options, connectTimeoutMs: SDK_LIVE_CONNECT_TIMEOUT_MS} : options;
  return openSdkByteStream(httpBaseUrl, '/stream/' + encodeURIComponent(serial), resolvedOpts);
}

/**
 * Opens the ADTS AAC audio stream (`GET /audio/<sn>`) from `ha-eufy-sdk-bridge`.
 *
 * @param {string} httpBaseUrl - Configured HTTP base URL.
 * @param {string} serial - Camera hardware serial number.
 * @param {SdkByteStreamOptions} [options={}] - Stream options and callbacks.
 * @returns {Promise<SdkByteStreamResult>}
 */
function openSdkAudioStream(httpBaseUrl, serial, options = {}) {
  if (!isSafePathSegment(serial)) {
    return Promise.resolve(
      Object.freeze({
        ok: false,
        status: 0,
        error: 'invalid camera serial path segment',
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      })
    );
  }
  const resolvedOpts =
    options.connectTimeoutMs === undefined ? {...options, connectTimeoutMs: SDK_LIVE_CONNECT_TIMEOUT_MS} : options;
  return openSdkByteStream(httpBaseUrl, '/audio/' + encodeURIComponent(serial), resolvedOpts);
}

/**
 * Opens a HomeBase MP4 backfill download (`GET /recording/<sn>/<name>`) without waking the camera.
 *
 * @param {string} httpBaseUrl - Configured HTTP base URL.
 * @param {SdkRecordingTarget} target - Recording target `{serial, storagePath}`.
 * @param {SdkByteStreamOptions} [options={}] - Stream options and callbacks.
 * @returns {Promise<SdkByteStreamResult>}
 */
function openSdkRecordingDownload(httpBaseUrl, target, options = {}) {
  if (!isPlainSdkObject(target) || !isSafePathSegment(target.serial) || !isSafePathSegment(target.storagePath)) {
    return Promise.resolve(
      Object.freeze({
        ok: false,
        status: 0,
        error: 'invalid recording serial or storage path',
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      })
    );
  }
  const hasCipher =
    typeof target.cipherId === 'number' && Number.isSafeInteger(target.cipherId) && target.cipherId >= 0;
  const query = hasCipher ? '?cipher=' + encodeURIComponent(String(target.cipherId)) : '';
  const pathname =
    '/recording/' + encodeURIComponent(target.serial) + '/' + encodeURIComponent(target.storagePath) + query;
  const resolvedOpts =
    options.connectTimeoutMs === undefined ? {...options, connectTimeoutMs: SDK_RECORDING_CONNECT_TIMEOUT_MS} : options;
  return openSdkByteStream(httpBaseUrl, pathname, resolvedOpts);
}

const START_CODE_3_BYTES = 3;
const START_CODE_4_BYTES = 4;
const H264_MIN_DECISION_BYTES = 2;
const H265_MIN_DECISION_BYTES = 3;
const H265_NAL_TYPE_MASK = 0x3f;
const SLICE_FIRST_FLAG_MASK = 0x80;
const H264_VCL_MIN_NAL_TYPE = 1;
const H264_VCL_MAX_NAL_TYPE = 5;
const H264_SEI_NAL_TYPE = 6;
const H264_SPS_NAL_TYPE = 7;
const H264_PPS_NAL_TYPE = 8;
const H264_AUD_NAL_TYPE = 9;
const H264_PREFIX_NAL_TYPE = 14;
const H264_SUBSET_SPS_NAL_TYPE = 15;
const H265_VCL_MAX_NAL_TYPE = 31;
const H265_VPS_NAL_TYPE = 32;
const H265_SPS_NAL_TYPE = 33;
const H265_PPS_NAL_TYPE = 34;
const H265_AUD_NAL_TYPE = 35;
const H265_PREFIX_SEI_NAL_TYPE = 39;
const H264_AU_BOUNDARY_NON_VCL = Object.freeze(
  new Set([
    H264_SEI_NAL_TYPE,
    H264_SPS_NAL_TYPE,
    H264_PPS_NAL_TYPE,
    H264_AUD_NAL_TYPE,
    H264_PREFIX_NAL_TYPE,
    H264_SUBSET_SPS_NAL_TYPE,
  ])
);
const H265_AU_BOUNDARY_NON_VCL = Object.freeze(
  new Set([H265_VPS_NAL_TYPE, H265_SPS_NAL_TYPE, H265_PPS_NAL_TYPE, H265_AUD_NAL_TYPE, H265_PREFIX_SEI_NAL_TYPE])
);

/**
 * Finds the next Annex-B start code (`00 00 00 01` or `00 00 01`) in `buf` at or after `from`.
 *
 * @param {Buffer} buf - Accumulated Annex-B byte buffer.
 * @param {number} from - Start scan offset.
 * @returns {{ start: number, len: number }|null}
 */
function findAnnexBStartCode(buf, from) {
  const limit = buf.length - START_CODE_3_BYTES;
  for (let i = Math.max(0, from); i <= limit; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) {
      continue;
    }
    if (buf[i + 2] === 1) {
      return {start: i, len: START_CODE_3_BYTES};
    }
    if (buf[i + 2] === 0 && i + START_CODE_3_BYTES < buf.length && buf[i + START_CODE_3_BYTES] === 1) {
      return {start: i, len: START_CODE_4_BYTES};
    }
  }
  return null;
}

/**
 * Streaming H.264/H.265 Annex-B access-unit framer so FFmpeg stdout pipe chunks are emitted as
 * one complete compressed video picture per callback.
 */
class AnnexBAccessUnitFramer {
  /**
   * @param {'H264'|'H265'} videoCodec - Elementary stream codec.
   * @param {(au: Buffer) => void} onAccessUnit - Callback receiving each complete access unit.
   */
  constructor(videoCodec, onAccessUnit) {
    /** @type {boolean} */
    this._isHevc = videoCodec === 'H265';
    /** @type {(au: Buffer) => void} */
    this._onAccessUnit = onAccessUnit;
    /** @type {Buffer} */
    this._pending = Buffer.alloc(0);
    /** @type {number} */
    this._scanOffset = 0;
    /** @type {boolean} */
    this._hasAuStart = false;
    /** @type {boolean} */
    this._auHasNal = false;
    /** @type {boolean} */
    this._auHasVcl = false;
  }

  /**
   * Feeds a raw Annex-B stdout chunk into the framer and emits any completed access units.
   *
   * @param {Buffer} chunk - Raw stdout chunk from FFmpeg.
   */
  push(chunk) {
    if (chunk.length === 0) {
      return;
    }
    this._pending = this._pending.length === 0 ? chunk : Buffer.concat([this._pending, chunk]);
    const minDecisionBytes = this._isHevc ? H265_MIN_DECISION_BYTES : H264_MIN_DECISION_BYTES;
    for (;;) {
      const sc = findAnnexBStartCode(this._pending, this._scanOffset);
      if (!sc) {
        this._scanOffset = Math.max(0, this._pending.length - START_CODE_3_BYTES);
        return;
      }
      const nalStart = sc.start + sc.len;
      if (nalStart + minDecisionBytes > this._pending.length) {
        this._scanOffset = sc.start;
        return;
      }
      if (!this._hasAuStart) {
        this._pending = sc.start > 0 ? this._pending.subarray(sc.start) : this._pending;
        this._hasAuStart = true;
        this._auHasNal = true;
        this._auHasVcl = this._isVclNal(this._pending[sc.len]);
        this._scanOffset = sc.len + 1;
        continue;
      }
      const nalByte = this._pending[nalStart];
      const nextByte = this._pending[nalStart + (this._isHevc ? 2 : 1)];
      const isVcl = this._isVclNal(nalByte);
      if (this._startsNewAccessUnit(nalByte, nextByte, isVcl)) {
        const accessUnit = Buffer.from(this._pending.subarray(0, sc.start));
        this._pending = Buffer.from(this._pending.subarray(sc.start));
        this._auHasNal = true;
        this._auHasVcl = isVcl;
        this._scanOffset = sc.len + 1;
        this._onAccessUnit(accessUnit);
        continue;
      }
      this._auHasNal = true;
      if (isVcl) {
        this._auHasVcl = true;
      }
      this._scanOffset = nalStart + 1;
    }
  }

  /**
   * Emits the final buffered access unit when stdout closes at EOF.
   */
  flush() {
    if (this._pending.length === 0 || !this._hasAuStart) {
      this._pending = Buffer.alloc(0);
      return;
    }
    const finalUnit = Buffer.from(this._pending);
    this._pending = Buffer.alloc(0);
    this._scanOffset = 0;
    this._hasAuStart = false;
    this._auHasNal = false;
    this._auHasVcl = false;
    this._onAccessUnit(finalUnit);
  }

  /**
   * @param {number} nalByte - First byte of the NAL header.
   * @returns {boolean}
   */
  _isVclNal(nalByte) {
    if (this._isHevc) {
      const nalType = (nalByte >> 1) & H265_NAL_TYPE_MASK;
      return nalType <= H265_VCL_MAX_NAL_TYPE;
    }
    const nalType = nalByte & H264_NAL_TYPE_MASK;
    return nalType >= H264_VCL_MIN_NAL_TYPE && nalType <= H264_VCL_MAX_NAL_TYPE;
  }

  /**
   * @param {number} nalByte - First byte of the NAL header.
   * @param {number} firstPayloadByte - First byte after the 1-byte H.264 or 2-byte H.265 NAL header.
   * @param {boolean} isVcl - True when `nalByte` identifies a coded slice NAL.
   * @returns {boolean}
   */
  _startsNewAccessUnit(nalByte, firstPayloadByte, isVcl) {
    const nalType = this._isHevc ? (nalByte >> 1) & H265_NAL_TYPE_MASK : nalByte & H264_NAL_TYPE_MASK;
    const audType = this._isHevc ? H265_AUD_NAL_TYPE : H264_AUD_NAL_TYPE;
    if (nalType === audType) {
      return this._auHasNal;
    }
    if (!this._auHasVcl) {
      return false;
    }
    if (!isVcl) {
      return this._isHevc ? H265_AU_BOUNDARY_NON_VCL.has(nalType) : H264_AU_BOUNDARY_NON_VCL.has(nalType);
    }
    return (firstPayloadByte & SLICE_FIRST_FLAG_MASK) !== 0;
  }
}

module.exports = {
  SDK_LIVE_CONNECT_TIMEOUT_MS,
  SDK_RECORDING_CONNECT_TIMEOUT_MS,
  AnnexBAccessUnitFramer,
  isSafePathSegment,
  sniffAnnexBVideoCodec,
  openSdkByteStream,
  openSdkVideoStream,
  openSdkAudioStream,
  openSdkRecordingDownload,
};
