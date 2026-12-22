// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure eufy-security-ws wire decoding, message narrowing, RPC error formatting,
 * and bounded reconnect backoff calculations.
 */
'use strict';

const {formatErrorMessage} = require('../../../infra/logger');
const {computeBackoffMs} = require('../../../infra/timers');

/**
 * @typedef {{
 *   type?: string,
 *   messageId?: string,
 *   success?: boolean,
 *   errorCode?: string,
 *   message?: unknown,
 *   error?: unknown,
 *   result?: Record<string, unknown>,
 * } & Record<string, unknown>} RpcResponse
 */
/**
 * @typedef {{
 *   source?: string,
 *   event?: string,
 *   serialNumber?: string,
 *   state?: boolean,
 *   name?: string,
 *   value?: unknown,
 *   device?: { serialNumber?: string } & Record<string, unknown>,
 *   data?: unknown,
 *   returnCode?: number,
 *   buffer?: Buffer | { type?: string, data?: number[] } | ArrayLike<number>,
 *   metadata?: {
 *     videoCodec?: string,
 *     videoFPS?: number,
 *     videoWidth?: number,
 *     videoHeight?: number,
 *   } & Record<string, unknown>,
 * } & Record<string, unknown>} EufyWsEventPayload
 */
/**
 * @typedef {Readonly<{
 *   kind: 'version',
 *   message: Record<string, unknown>,
 *   serverVersion: string,
 *   maxSchemaVersion: unknown,
 * }> | Readonly<{
 *   kind: 'result',
 *   messageId: string,
 *   response: RpcResponse,
 * }> | Readonly<{
 *   kind: 'event',
 *   event: EufyWsEventPayload,
 * }> | Readonly<{
 *   kind: 'invalid',
 *   error: string,
 *   malformedJson: boolean,
 * }>} InboundWsMessage
 */

const WS_RECONNECT_DELAY_MS = 10000;
const WS_RECONNECT_MAX_DELAY_MS = 60000;
const WS_RECONNECT_BACKOFF_FACTOR = 2;
const WS_RECONNECT_INITIAL_JITTER_MS = 400;
const WS_RECONNECT_JITTER_RATIO = 0.2;

const INBOUND_WS_MESSAGE_KINDS = Object.freeze({
  VERSION: 'version',
  RESULT: 'result',
  EVENT: 'event',
  INVALID: 'invalid',
});

const EMPTY_WS_FRAME_ERROR = 'empty WebSocket frame';
const NON_OBJECT_WS_FRAME_ERROR = 'expected JSON object frame';
const EMPTY_WS_FRAME_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: EMPTY_WS_FRAME_ERROR,
  malformedJson: true,
});
const NON_OBJECT_WS_FRAME_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: NON_OBJECT_WS_FRAME_ERROR,
  malformedJson: true,
});
const MISSING_RPC_ID_WS_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: 'missing result messageId',
  malformedJson: false,
});
const UNSUPPORTED_TYPE_WS_RESULT = Object.freeze({
  kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
  error: 'unsupported message type',
  malformedJson: false,
});
/** @type {EufyWsEventPayload} */
const EMPTY_WS_EVENT_PAYLOAD = Object.freeze({});

/**
 * Computes the next WebSocket reconnect delay in milliseconds using bounded exponential backoff
 * (`10s` initial, `20s`, `40s`, up to `60s` max) with jitter.
 *
 * @param {number} [attempt=0] - Zero-based consecutive failed reconnect attempt counter.
 * @param {() => number} [randomFn=Math.random] - Uniform `[0, 1)` random generator.
 * @returns {number}
 */
function computeWsReconnectDelayMs(attempt = 0, randomFn = Math.random) {
  return computeBackoffMs({
    baseMs: WS_RECONNECT_DELAY_MS,
    maxMs: WS_RECONNECT_MAX_DELAY_MS,
    factor: WS_RECONNECT_BACKOFF_FACTOR,
    attempt,
    initialJitterMs: WS_RECONNECT_INITIAL_JITTER_MS,
    jitterRatio: WS_RECONNECT_JITTER_RATIO,
    randomFn,
  });
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainWsObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Decodes and validates a raw WebSocket frame as a plain JSON object, returning an error string when malformed.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {Record<string, unknown>|string}
 */
function decodeWsJsonObject(rawFrame) {
  if (rawFrame === null || rawFrame === undefined) {
    return EMPTY_WS_FRAME_ERROR;
  }
  /** @type {unknown} */
  let parsed;
  try {
    const rawText =
      typeof rawFrame === 'string'
        ? rawFrame
        : Buffer.isBuffer(rawFrame)
          ? rawFrame.toString('utf8')
          : String(rawFrame);
    parsed = JSON.parse(rawText);
  } catch (err) {
    return formatErrorMessage(err);
  }
  return isPlainWsObject(parsed) ? parsed : NON_OBJECT_WS_FRAME_ERROR;
}

/**
 * Narrows an already-decoded WebSocket JSON object into a frozen discriminated `InboundWsMessage`.
 *
 * @param {Record<string, unknown>} decoded - Plain JSON object decoded from an inbound WS frame.
 * @returns {InboundWsMessage}
 */
function narrowDecodedWsMessage(decoded) {
  switch (decoded.type) {
    case INBOUND_WS_MESSAGE_KINDS.VERSION:
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.VERSION,
        message: decoded,
        serverVersion: typeof decoded.serverVersion === 'string' ? decoded.serverVersion : '',
        maxSchemaVersion: decoded.maxSchemaVersion,
      });
    case INBOUND_WS_MESSAGE_KINDS.RESULT:
      if (typeof decoded.messageId !== 'string' || !decoded.messageId) {
        return MISSING_RPC_ID_WS_RESULT;
      }
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.RESULT,
        messageId: decoded.messageId,
        response: /** @type {RpcResponse} */ (decoded),
      });
    case INBOUND_WS_MESSAGE_KINDS.EVENT:
      return Object.freeze({
        kind: INBOUND_WS_MESSAGE_KINDS.EVENT,
        event: /** @type {EufyWsEventPayload} */ (
          isPlainWsObject(decoded.event) ? decoded.event : EMPTY_WS_EVENT_PAYLOAD
        ),
      });
    default:
      return UNSUPPORTED_TYPE_WS_RESULT;
  }
}

/**
 * Parses and narrows a raw inbound WebSocket frame from eufy-security-ws into a frozen
 * discriminated union (`version`, `result`, `event`, or `invalid`).
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {InboundWsMessage}
 */
function parseInboundWsMessage(rawFrame) {
  const decoded = decodeWsJsonObject(rawFrame);
  if (typeof decoded === 'string') {
    if (decoded === EMPTY_WS_FRAME_ERROR) {
      return EMPTY_WS_FRAME_RESULT;
    }
    if (decoded === NON_OBJECT_WS_FRAME_ERROR) {
      return NON_OBJECT_WS_FRAME_RESULT;
    }
    return Object.freeze({
      kind: INBOUND_WS_MESSAGE_KINDS.INVALID,
      error: decoded,
      malformedJson: true,
    });
  }
  return narrowDecodedWsMessage(decoded);
}

/**
 * Formats an eufy-security-ws RPC error response, combining errorCode with any diagnostic
 * message or error detail so generic errorCodes like 'unknown_error' do not hide root causes.
 *
 * @param {Record<string, unknown>|null|undefined} res - RPC response object from eufy-security-ws.
 * @returns {string}
 */
function formatRpcError(res) {
  const code = res && res.errorCode ? String(res.errorCode).trim() : '';
  const rawDetail = res ? res.message || res.error || '' : '';
  const detail = typeof rawDetail === 'string' ? rawDetail.trim() : rawDetail ? formatErrorMessage(rawDetail) : '';
  if (code && detail && detail !== code) {
    return code + ' (' + detail + ')';
  }
  return code || detail || 'unknown';
}

module.exports = {
  INBOUND_WS_MESSAGE_KINDS,
  EMPTY_WS_EVENT_PAYLOAD,
  computeWsReconnectDelayMs,
  isPlainWsObject,
  decodeWsJsonObject,
  narrowDecodedWsMessage,
  parseInboundWsMessage,
  formatRpcError,
};
