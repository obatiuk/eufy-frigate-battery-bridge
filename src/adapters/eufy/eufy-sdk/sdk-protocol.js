// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure ha-eufy-sdk-bridge 0.8.0 (SCHEMA_VERSION 1) wire decoding, command building, error mapping,
 * benign PTZ timeout classification, capability normalization, trigger mapping, recordings parsing,
 * and bounded reconnect backoff calculations.
 */
'use strict';

const {formatErrorMessage} = require('../../../infra/logger');
const {computeBackoffMs} = require('../../../infra/timers');
const {EUFY_ERROR_CODES} = require('../contract');

/** @typedef {import("../contract").EufyActionResult} EufyActionResult */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */
/** @typedef {import("../contract").RecordingRecord} RecordingRecord */
/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   response: Record<string, unknown>,
 *   error?: string,
 *   errorCode?: EufyErrorCode,
 * }>} SdkRpcOutcome
 */

/**
 * @typedef {'ptz'|'rtsp'|'light'|'battery'|'doorbell'|'audio'|'siren'|'link'|'info'|'arming'|'storage'} SdkCapability
 */
/**
 * @typedef {Readonly<Record<SdkCapability, boolean>>} NormalizedSdkCapabilities
 */
/**
 * @typedef {Readonly<{
 *   kind: 'hello',
 *   schemaVersion: number,
 *   bridgeId: string,
 *   authState: string,
 *   message: Record<string, unknown>,
 * }> | Readonly<{
 *   kind: 'result',
 *   id: string,
 *   ok: boolean,
 *   response: Record<string, unknown>,
 * }> | Readonly<{
 *   kind: 'event',
 *   eventName: string,
 *   payload: Record<string, unknown>,
 * }> | Readonly<{
 *   kind: 'invalid',
 *   error: string,
 *   malformedJson: boolean,
 * }>} InboundSdkMessage
 */

const SDK_RECONNECT_DELAY_MS = 10000;
const SDK_RECONNECT_MAX_DELAY_MS = 60000;
const SDK_RECONNECT_BACKOFF_FACTOR = 2;
const SDK_RECONNECT_INITIAL_JITTER_MS = 400;
const SDK_RECONNECT_JITTER_RATIO = 0.2;
const MS_PER_SECOND = 1000;
const EPOCH_MS_THRESHOLD = 100000000000;
const NUMERIC_TIMESTAMP_REGEX = /^\d+(?:\.\d+)?$/;

const INBOUND_SDK_MESSAGE_KINDS = Object.freeze({
  HELLO: 'hello',
  RESULT: 'result',
  EVENT: 'event',
  INVALID: 'invalid',
});

const EMPTY_SDK_FRAME_ERROR = 'empty WebSocket frame';
const NON_OBJECT_SDK_FRAME_ERROR = 'expected JSON object frame';
const EMPTY_SDK_FRAME_RESULT = Object.freeze({
  kind: INBOUND_SDK_MESSAGE_KINDS.INVALID,
  error: EMPTY_SDK_FRAME_ERROR,
  malformedJson: true,
});
const NON_OBJECT_SDK_FRAME_RESULT = Object.freeze({
  kind: INBOUND_SDK_MESSAGE_KINDS.INVALID,
  error: NON_OBJECT_SDK_FRAME_ERROR,
  malformedJson: true,
});
const INVALID_RESULT_SDK_MESSAGE = Object.freeze({
  kind: INBOUND_SDK_MESSAGE_KINDS.INVALID,
  error: 'missing or invalid result id/ok',
  malformedJson: false,
});
const UNSUPPORTED_SDK_MESSAGE_RESULT = Object.freeze({
  kind: INBOUND_SDK_MESSAGE_KINDS.INVALID,
  error: 'unsupported message shape',
  malformedJson: false,
});

/** @type {readonly RecordingRecord[]} */
const EMPTY_RECORDINGS = Object.freeze([]);
/** @type {EufyActionResult} */
const OK_SDK_ACTION_RESULT = Object.freeze({ok: true});

/** @type {ReadonlySet<string>} */
const BENIGN_PTZ_STEP_ACTIONS = Object.freeze(new Set(['rotate', 'left', 'right', 'up', 'down', 'rotate360']));

const PTZ_COMMAND_1700_TIMEOUT_REGEX = /did not answer command 1700 within \d+\s*ms/i;
const COMMAND_RESULT_ERROR_REGEX = /CommandResultError/i;
const COMMAND_1700_REGEX = /\bcommand 1700\b/i;
const TIMEOUT_PHRASE_REGEX = /\b(?:timeout|timed?\s*out|did not answer)\b/i;

/** @type {ReadonlyArray<Readonly<{pattern: RegExp, code: EufyErrorCode}>>} */
const SDK_ERROR_CODE_RULES = Object.freeze([
  Object.freeze({pattern: /already[_ ]?connected/i, code: EUFY_ERROR_CODES.ALREADY_CONNECTED}),
  Object.freeze({
    pattern: /(?:driver|station)[_ ]?(?:offline|not[_ ]?connected)|session[_ ]?(?:offline|lost)/i,
    code: EUFY_ERROR_CODES.DRIVER_OFFLINE,
  }),
  Object.freeze({pattern: /(?:ws[_ ]?closed|\bclosed\b|\bdisconnected\b)/i, code: EUFY_ERROR_CODES.CLOSED}),
  Object.freeze({
    pattern: /\b(?:timed?\s*out|timeout|no[_ ]?reply)\b|did not answer command \d+ within \d+\s*ms/i,
    code: EUFY_ERROR_CODES.TIMEOUT,
  }),
  Object.freeze({
    pattern: /(?:not[_ ]?supported|unsupported|read[_ ]?only(?:[_ ]?property)?)/i,
    code: EUFY_ERROR_CODES.NOT_SUPPORTED,
  }),
  Object.freeze({
    pattern: /(?:invalid[_ ]?(?:(?:property|command)[_ ]?)?value|invalid[_ ]?(?:arg|argument|param|parameter))/i,
    code: EUFY_ERROR_CODES.INVALID_VALUE,
  }),
]);

/**
 * Maps verified `ha-eufy-sdk-bridge` detection events to canonical trigger event names
 * matching `DEFAULT_TRIGGER_EVENTS` in `src/infra/config/constants.js`.
 *
 * @type {Readonly<Record<string, string>>}
 */
const SDK_EVENT_TRIGGERS = Object.freeze({
  motion: 'motion detected',
  personDetected: 'person detected',
  strangerDetected: 'stranger person detected',
  doorbellPress: 'rings',
  petDetection: 'pet detected',
  packageDelivered: 'package delivered',
  packageTaken: 'package taken',
  packageStranded: 'package stranded',
  soundDetected: 'sound detected',
  cryingDetected: 'crying detected',
  vehicleDetected: 'vehicle detected',
  dogDetected: 'dog detected',
});

/**
 * Computes the next `ha-eufy-sdk-bridge` WebSocket reconnect delay in milliseconds using bounded
 * exponential backoff (`10s` initial, `20s`, `40s`, up to `60s` max) with jitter.
 *
 * @param {number} [attempt=0] - Zero-based consecutive failed reconnect attempt counter.
 * @param {() => number} [randomFn=Math.random] - Uniform `[0, 1)` random generator.
 * @returns {number}
 */
function computeSdkReconnectDelayMs(attempt = 0, randomFn = Math.random) {
  return computeBackoffMs({
    baseMs: SDK_RECONNECT_DELAY_MS,
    maxMs: SDK_RECONNECT_MAX_DELAY_MS,
    factor: SDK_RECONNECT_BACKOFF_FACTOR,
    attempt,
    initialJitterMs: SDK_RECONNECT_INITIAL_JITTER_MS,
    jitterRatio: SDK_RECONNECT_JITTER_RATIO,
    randomFn,
  });
}

/**
 * Returns true when `value` is a non-null, non-array object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainSdkObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Decodes a raw WebSocket frame as a plain UTF-8 JSON object, returning an error string when invalid.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {Record<string, unknown>|string}
 */
function decodeSdkJsonObject(rawFrame) {
  if (rawFrame === null || rawFrame === undefined) {
    return EMPTY_SDK_FRAME_ERROR;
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
  return isPlainSdkObject(parsed) ? parsed : NON_OBJECT_SDK_FRAME_ERROR;
}

/**
 * Narrows an already-decoded `ha-eufy-sdk-bridge` JSON object into a frozen discriminated union.
 *
 * @param {Record<string, unknown>} decoded - Plain JSON object decoded from an inbound WS frame.
 * @returns {InboundSdkMessage}
 */
function narrowDecodedSdkMessage(decoded) {
  if (decoded.event === INBOUND_SDK_MESSAGE_KINDS.HELLO) {
    const auth = isPlainSdkObject(decoded.auth) ? decoded.auth : null;
    return Object.freeze({
      kind: INBOUND_SDK_MESSAGE_KINDS.HELLO,
      schemaVersion:
        typeof decoded.schemaVersion === 'number' && Number.isFinite(decoded.schemaVersion)
          ? decoded.schemaVersion
          : Number.NaN,
      bridgeId: typeof decoded.bridgeId === 'string' ? decoded.bridgeId : '',
      authState: auth && typeof auth.state === 'string' ? auth.state : '',
      message: decoded,
    });
  }
  if (typeof decoded.id === 'string' && decoded.id && typeof decoded.ok === 'boolean') {
    return Object.freeze({
      kind: INBOUND_SDK_MESSAGE_KINDS.RESULT,
      id: decoded.id,
      ok: decoded.ok,
      response: decoded,
    });
  }
  if (typeof decoded.event === 'string' && decoded.event) {
    return Object.freeze({
      kind: INBOUND_SDK_MESSAGE_KINDS.EVENT,
      eventName: decoded.event,
      payload: decoded,
    });
  }
  if (Object.hasOwn(decoded, 'id') || Object.hasOwn(decoded, 'ok')) {
    return INVALID_RESULT_SDK_MESSAGE;
  }
  return UNSUPPORTED_SDK_MESSAGE_RESULT;
}

/**
 * Parses and narrows a raw inbound WebSocket frame from `ha-eufy-sdk-bridge` into a frozen
 * discriminated union (`hello`, `result`, `event`, or `invalid`).
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @returns {InboundSdkMessage}
 */
function parseInboundSdkMessage(rawFrame) {
  const decoded = decodeSdkJsonObject(rawFrame);
  if (typeof decoded === 'string') {
    if (decoded === EMPTY_SDK_FRAME_ERROR) {
      return EMPTY_SDK_FRAME_RESULT;
    }
    if (decoded === NON_OBJECT_SDK_FRAME_ERROR) {
      return NON_OBJECT_SDK_FRAME_RESULT;
    }
    return Object.freeze({
      kind: INBOUND_SDK_MESSAGE_KINDS.INVALID,
      error: decoded,
      malformedJson: true,
    });
  }
  return narrowDecodedSdkMessage(decoded);
}

/**
 * Builds a frozen outbound `ha-eufy-sdk-bridge` WS command payload, merging own plain-object `params`
 * without allowing `params` to overwrite `id`, `cmd`, or `__proto__`.
 *
 * @param {string} id - Non-empty command correlation identifier.
 * @param {string} cmd - Non-empty command name.
 * @param {Record<string, unknown>} [params] - Optional command parameters.
 * @returns {Readonly<Record<string, unknown>>}
 */
function buildSdkCommand(id, cmd, params) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new TypeError('SDK command id must be a non-empty string');
  }
  if (typeof cmd !== 'string' || !cmd.trim()) {
    throw new TypeError('SDK command cmd must be a non-empty string');
  }
  /** @type {Record<string, unknown>} */
  const command = {};
  if (isPlainSdkObject(params)) {
    for (const [key, value] of Object.entries(params)) {
      if (key !== 'id' && key !== 'cmd' && key !== '__proto__') {
        command[key] = value;
      }
    }
  }
  command.id = id;
  command.cmd = cmd;
  return Object.freeze(command);
}

/**
 * Formats an error field from a `ha-eufy-sdk-bridge` WS response, returning `'unknown'` when absent or empty.
 *
 * @param {Record<string, unknown>|null|undefined} res - Command response object.
 * @returns {string}
 */
function formatSdkError(res) {
  if (!isPlainSdkObject(res)) {
    return 'unknown';
  }
  const rawError = res.error;
  if (typeof rawError === 'string') {
    return rawError.trim() || 'unknown';
  }
  if (rawError) {
    return formatErrorMessage(rawError).trim() || 'unknown';
  }
  return 'unknown';
}

/**
 * Maps a `ha-eufy-sdk-bridge` or SDK error string/object to a canonical `EUFY_ERROR_CODES` value.
 *
 * @param {unknown} error - Raw SDK error string, Error instance, or unknown value.
 * @returns {EufyErrorCode}
 */
function mapSdkErrorCode(error) {
  const raw = typeof error === 'string' ? error : error ? formatErrorMessage(error) : '';
  const text = raw.trim();
  if (!text) {
    return EUFY_ERROR_CODES.FAILED;
  }
  for (const {pattern, code} of SDK_ERROR_CODE_RULES) {
    if (pattern.test(text)) {
      return code;
    }
  }
  return EUFY_ERROR_CODES.FAILED;
}

/**
 * Returns true only for `@mega-yfue/eufy-sdk`'s missing-ACK `command 1700` timeout on PTZ step actions.
 *
 * @param {unknown} action - PTZ action name passed to `device.action`.
 * @param {unknown} error - Error string or Error instance returned by the bridge.
 * @returns {boolean}
 */
function isBenignPtzTimeoutError(action, error) {
  const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : '';
  if (!BENIGN_PTZ_STEP_ACTIONS.has(normalizedAction)) {
    return false;
  }
  const message = typeof error === 'string' ? error : error ? formatErrorMessage(error) : '';
  if (!message) {
    return false;
  }
  if (PTZ_COMMAND_1700_TIMEOUT_REGEX.test(message)) {
    return true;
  }
  return COMMAND_RESULT_ERROR_REGEX.test(message) && COMMAND_1700_REGEX.test(message)
    ? TIMEOUT_PHRASE_REGEX.test(message)
    : false;
}

/**
 * Converts a raw capability string list from `ha-eufy-sdk-bridge` into a frozen boolean map
 * over the known capabilities, ignoring non-array inputs and non-string entries.
 *
 * @param {unknown} rawCaps - Candidate capability array from device inventory.
 * @returns {NormalizedSdkCapabilities}
 */
function normalizeSdkCapabilities(rawCaps) {
  /** @type {Record<SdkCapability, boolean>} */
  const caps = {
    ptz: false,
    rtsp: false,
    light: false,
    battery: false,
    doorbell: false,
    audio: false,
    siren: false,
    link: false,
    info: false,
    arming: false,
    storage: false,
  };
  if (Array.isArray(rawCaps)) {
    for (const item of rawCaps) {
      if (typeof item === 'string') {
        const key = item.trim().toLowerCase();
        if (Object.hasOwn(caps, key)) {
          caps[/** @type {SdkCapability} */ (key)] = true;
        }
      }
    }
  }
  return Object.freeze(caps);
}

/**
 * Maps a `ha-eufy-sdk-bridge` detection event name to its canonical trigger event name, or `''`.
 *
 * @param {unknown} eventName - Event name from an inbound WS event frame.
 * @returns {string}
 */
function mapSdkEventToTrigger(eventName) {
  const key = typeof eventName === 'string' ? eventName.trim() : '';
  return key && Object.hasOwn(SDK_EVENT_TRIGGERS, key) ? SDK_EVENT_TRIGGERS[key] : '';
}

/**
 * Normalizes a recording `start` value into a clip start timestamp in epoch ms, or `0` when absent/invalid.
 * Numeric values below `EPOCH_MS_THRESHOLD` (`1e11`) are treated as epoch seconds and scaled by `1000`.
 *
 * @param {unknown} startVal - Raw recording start value (epoch seconds/ms number, numeric string, or ISO string).
 * @returns {number} Clip start timestamp in epoch ms, or `0`.
 */
function parseClipStartMs(startVal) {
  if (typeof startVal === 'number' && Number.isFinite(startVal) && startVal > 0) {
    return startVal < EPOCH_MS_THRESHOLD ? Math.round(startVal * MS_PER_SECOND) : Math.round(startVal);
  }
  const trimmed = typeof startVal === 'string' ? startVal.trim() : '';
  if (!trimmed) {
    return 0;
  }
  if (NUMERIC_TIMESTAMP_REGEX.test(trimmed)) {
    const numTs = Number(trimmed);
    return Number.isFinite(numTs) && numTs > 0
      ? numTs < EPOCH_MS_THRESHOLD
        ? Math.round(numTs * MS_PER_SECOND)
        : Math.round(numTs)
      : 0;
  }
  const parsed = Date.parse(trimmed);
  return parsed > 0 && !Number.isNaN(parsed) ? parsed : 0;
}

/**
 * Extracts a concise diagnostic string from an SDK RPC outcome.
 *
 * @param {SdkRpcOutcome|null|undefined} res - Raw SDK RPC outcome.
 * @returns {string}
 */
function extractSdkOutcomeDetail(res) {
  if (res && typeof res.error === 'string' && res.error.trim()) {
    return res.error.trim();
  }
  return formatSdkError(res && isPlainSdkObject(res.response) ? res.response : null);
}

/**
 * Normalizes an SDK RPC outcome into a frozen `EufyActionResult`.
 *
 * @param {SdkRpcOutcome|null|undefined} res - Raw SDK RPC outcome.
 * @param {{ permanentInvalidValue?: boolean }} [opts={}] - Whether `INVALID_VALUE` marks permanent rejection.
 * @returns {EufyActionResult}
 */
function toSdkActionResult(res, opts = {}) {
  if (res && res.ok) {
    return OK_SDK_ACTION_RESULT;
  }
  const detail = extractSdkOutcomeDetail(res);
  const errorCode = res && res.errorCode ? res.errorCode : mapSdkErrorCode(detail);
  const permanent =
    errorCode === EUFY_ERROR_CODES.NOT_SUPPORTED ||
    Boolean(opts.permanentInvalidValue && errorCode === EUFY_ERROR_CODES.INVALID_VALUE);
  return Object.freeze({
    ok: false,
    errorCode,
    detail,
    ...(permanent ? {permanentRejection: true} : {}),
  });
}

/**
 * Parses an HTTP `GET /recordings/<sn>` response into a frozen array of frozen `RecordingRecord` entries
 * where `clipMs` is the clip start timestamp in epoch ms (or `0` when missing/invalid).
 *
 * @param {unknown} payload - Parsed JSON response body from `GET /recordings/<sn>`.
 * @returns {readonly RecordingRecord[]}
 */
function parseSdkRecordingsResponse(payload) {
  if (!isPlainSdkObject(payload) || !Array.isArray(payload.recordings)) {
    return EMPTY_RECORDINGS;
  }
  /** @type {RecordingRecord[]} */
  const records = [];
  for (const entry of payload.recordings) {
    if (!isPlainSdkObject(entry)) {
      continue;
    }
    const storagePath = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!storagePath) {
      continue;
    }
    const cipherId = typeof entry.cipherId === 'number' && Number.isFinite(entry.cipherId) ? entry.cipherId : 0;
    const clipMs = parseClipStartMs(entry.start);
    records.push(Object.freeze({storagePath, cipherId, clipMs}));
  }
  return Object.freeze(records);
}

module.exports = {
  INBOUND_SDK_MESSAGE_KINDS,
  SDK_EVENT_TRIGGERS,
  OK_SDK_ACTION_RESULT,
  computeSdkReconnectDelayMs,
  isPlainSdkObject,
  decodeSdkJsonObject,
  narrowDecodedSdkMessage,
  parseInboundSdkMessage,
  buildSdkCommand,
  formatSdkError,
  mapSdkErrorCode,
  extractSdkOutcomeDetail,
  toSdkActionResult,
  isBenignPtzTimeoutError,
  normalizeSdkCapabilities,
  mapSdkEventToTrigger,
  parseSdkRecordingsResponse,
};
