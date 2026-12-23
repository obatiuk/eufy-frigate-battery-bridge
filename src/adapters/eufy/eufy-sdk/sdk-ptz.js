// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * ha-eufy-sdk-bridge 0.8.0 PTZ capability discovery, preset list parsing, fast-ACK step dispatch
 * (avoiding the 30s command 1700 timeout block in @mega-yfue/eufy-sdk 0.6.0), preset recall, and calibration.
 */
'use strict';

const {ManagedTimer} = require('../../../infra/timers');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {PTZ_VIRTUAL_TOKENS} = require('../../../domain/ptz');
const {EUFY_ERROR_CODES, PTZ_DIRECTIONS} = require('../contract');
const {
  isPlainSdkObject,
  formatSdkError,
  mapSdkErrorCode,
  isBenignPtzTimeoutError,
  normalizeSdkCapabilities,
} = require('./sdk-protocol');

/** @typedef {import("../../../domain/camera").Camera} Camera */
/** @typedef {import("../../../domain/ptz").DiscoveredPtzCapabilities} DiscoveredPtzCapabilities */
/** @typedef {import("../../../domain/ptz").PtzPreset} PtzPreset */
/** @typedef {import("../contract").EufyActionResult} EufyActionResult */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */

/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   response: Record<string, unknown>,
 *   error?: string,
 *   errorCode?: EufyErrorCode,
 * }>} SdkRpcOutcome
 */
/**
 * @typedef {{
 *   call: (cmd: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<SdkRpcOutcome>,
 * }} SdkCallerPort
 */
/**
 * @typedef {Readonly<{
 *   direction: string,
 *   ackWaitMs?: number,
 * }>} SdkPtzMoveRequest
 */
/**
 * @typedef {Readonly<{
 *   ok: true,
 *   presets: readonly PtzPreset[],
 * }> | Readonly<{
 *   ok: false,
 *   errorCode: EufyErrorCode,
 *   detail: string,
 *   permanentRejection?: boolean,
 *   presets: readonly PtzPreset[],
 * }>} SdkPresetListResult
 */

const SDK_PTZ_STEP_ACK_WAIT_MS = 250;
const SDK_PTZ_STEP_RPC_TIMEOUT_MS = 35000;
const MIN_SDK_PRESET_SLOT = 0;
const MAX_SDK_PRESET_SLOT = 9;
const DECIMAL_RADIX = 10;
const PRESET_SLOT_DIGITS_REGEX = /^\d+$/;

/** @type {ReadonlySet<string>} */
const VALID_PTZ_DIRECTIONS = Object.freeze(new Set(Object.values(PTZ_DIRECTIONS)));
/** @type {readonly PtzPreset[]} */
const EMPTY_PRESETS = Object.freeze([]);
/** @type {EufyActionResult} */
const OK_ACTION_RESULT = Object.freeze({ok: true});
/** @type {EufyActionResult} */
const CALIBRATE_UNSUPPORTED_RESULT = Object.freeze({
  ok: false,
  errorCode: EUFY_ERROR_CODES.NOT_SUPPORTED,
  detail: 'SDK calibrate unsupported: no calibrate method exists on PTZ_MEMBERS',
  permanentRejection: true,
});

/**
 * Extracts a concise diagnostic string from an SDK RPC outcome.
 *
 * @param {SdkRpcOutcome|null|undefined} res - Raw SDK RPC outcome.
 * @returns {string}
 */
function extractOutcomeDetail(res) {
  if (res && typeof res.error === 'string' && res.error.trim()) {
    return res.error.trim();
  }
  return formatSdkError(res && isPlainSdkObject(res.response) ? res.response : null);
}

/**
 * Normalizes a failed or succeeded SDK RPC outcome into a frozen `EufyActionResult`.
 *
 * @param {SdkRpcOutcome|null|undefined} res - Raw SDK RPC outcome.
 * @returns {EufyActionResult}
 */
function toSdkActionResult(res) {
  if (res && res.ok) {
    return OK_ACTION_RESULT;
  }
  const detail = extractOutcomeDetail(res);
  const errorCode = res && res.errorCode ? res.errorCode : mapSdkErrorCode(detail);
  return Object.freeze({
    ok: false,
    errorCode,
    detail,
    ...(errorCode === EUFY_ERROR_CODES.NOT_SUPPORTED ? {permanentRejection: true} : {}),
  });
}

/**
 * Parses an integer SDK preset slot (`0..9`), returning `null` when out of range or invalid.
 *
 * @param {unknown} rawSlot - Candidate numeric or string slot value.
 * @returns {number|null}
 */
function parseSdkPresetSlot(rawSlot) {
  if (typeof rawSlot === 'number') {
    return Number.isInteger(rawSlot) && rawSlot >= MIN_SDK_PRESET_SLOT && rawSlot <= MAX_SDK_PRESET_SLOT
      ? rawSlot
      : null;
  }
  if (typeof rawSlot !== 'string') {
    return null;
  }
  const trimmed = rawSlot.trim();
  if (!PRESET_SLOT_DIGITS_REGEX.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, DECIMAL_RADIX);
  return Number.isInteger(parsed) && parsed >= MIN_SDK_PRESET_SLOT && parsed <= MAX_SDK_PRESET_SLOT ? parsed : null;
}

/**
 * Locates the raw preset array inside common `ha-eufy-sdk-bridge` response envelopes.
 *
 * @param {unknown} payload - Raw preset list response or device payload.
 * @returns {unknown[]|null}
 */
function extractPresetArray(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isPlainSdkObject(payload)) {
    return null;
  }
  if (Array.isArray(payload.presets)) {
    return payload.presets;
  }
  if (Array.isArray(payload.slots)) {
    return payload.slots;
  }
  if (Array.isArray(payload.result)) {
    return payload.result;
  }
  if (isPlainSdkObject(payload.result)) {
    if (Array.isArray(payload.result.presets)) {
      return payload.result.presets;
    }
    if (Array.isArray(payload.result.slots)) {
      return payload.result.slots;
    }
  }
  return null;
}

/**
 * Returns true when a raw preset descriptor explicitly marks the slot disabled/empty.
 *
 * @param {Record<string, unknown>} item - Raw preset list entry.
 * @returns {boolean}
 */
function isDisabledPresetEntry(item) {
  const raw = isPlainSdkObject(item.raw) ? item.raw : null;
  const flag = raw && Object.hasOwn(raw, 'enable') ? raw.enable : item.enable;
  return flag === 0 || flag === false;
}

/**
 * Converts one raw preset item (slot number, string, or descriptor object) into a frozen `PtzPreset`.
 *
 * @param {unknown} item - Raw preset list entry.
 * @returns {PtzPreset|null}
 */
function normalizePresetItem(item) {
  if (typeof item === 'number' || typeof item === 'string') {
    const slot = parseSdkPresetSlot(item);
    return slot === null ? null : Object.freeze({token: String(slot), name: 'Preset ' + slot});
  }
  if (!isPlainSdkObject(item) || isDisabledPresetEntry(item)) {
    return null;
  }
  const slot = parseSdkPresetSlot(item.slot ?? item.index ?? item.position ?? item.id ?? item.token);
  if (slot === null) {
    return null;
  }
  const rawLabel = typeof item.name === 'string' ? item.name : typeof item.label === 'string' ? item.label : '';
  const name = rawLabel.trim() || 'Preset ' + slot;
  return Object.freeze({token: String(slot), name});
}

/**
 * Parses `ha-eufy-sdk-bridge` preset entries from `payload`, slots `0..9`, deduplicating by token.
 * Returns `undefined` when no valid preset entries exist.
 *
 * @param {unknown} payload - Raw preset list array or envelope object.
 * @returns {readonly PtzPreset[]|undefined}
 */
function parseSdkPresetList(payload) {
  const rawList = extractPresetArray(payload);
  if (!rawList) {
    return undefined;
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {PtzPreset[]} */
  const out = [];
  for (const item of rawList) {
    const entry = normalizePresetItem(item);
    if (!entry || seen.has(entry.token)) {
      continue;
    }
    seen.add(entry.token);
    out.push(entry);
  }
  return out.length > 0 ? Object.freeze(out) : undefined;
}

/**
 * Builds `DiscoveredPtzCapabilities` from a `ha-eufy-sdk-bridge` device payload.
 * Sets `supported`, `canSavePresets`, and `authoritative: true` when `capabilities` is present,
 * leaving `canCalibrate` false because no `calibrate` method exists on `PTZ_MEMBERS`.
 *
 * @param {unknown} devicePayload - Device descriptor or response object.
 * @returns {DiscoveredPtzCapabilities}
 */
function discoverSdkPtzCapabilities(devicePayload) {
  if (!isPlainSdkObject(devicePayload)) {
    return Object.freeze({});
  }
  /** @type {DiscoveredPtzCapabilities} */
  const caps = {
    canSavePresets: false,
    canCalibrate: false,
  };
  if (Array.isArray(devicePayload.capabilities)) {
    const normalized = normalizeSdkCapabilities(devicePayload.capabilities);
    caps.supported = normalized.ptz;
    caps.canSavePresets = normalized.ptz;
    caps.authoritative = true;
  }
  const presets = parseSdkPresetList(devicePayload);
  if (presets) {
    caps.presets = presets;
  }
  return Object.freeze(caps);
}

/**
 * Discovers PTZ capabilities from `devicePayload` and applies them to `cam.getPtz()`.
 *
 * @param {Camera} cam - Target Camera aggregate.
 * @param {unknown} devicePayload - Device descriptor or response object.
 */
function syncSdkPtzCapabilities(cam, devicePayload) {
  cam.getPtz().applyDiscoveredCapabilities(discoverSdkPtzCapabilities(devicePayload));
}

/**
 * Queries `device.action` `preset.list` and updates `cam.getPtz()` when valid presets are returned.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @returns {Promise<SdkPresetListResult>}
 */
async function sdkPtzListPresets(session, cam) {
  const res = await session.call('device.action', {sn: cam.getSerial(), action: 'preset.list'});
  if (!res || !res.ok) {
    const failed = toSdkActionResult(res);
    return Object.freeze({
      ok: false,
      errorCode: failed.errorCode || EUFY_ERROR_CODES.FAILED,
      detail: failed.detail || 'unknown',
      ...(failed.permanentRejection ? {permanentRejection: true} : {}),
      presets: EMPTY_PRESETS,
    });
  }
  const presets = parseSdkPresetList(res.response);
  if (presets && presets.length > 0) {
    cam.getPtz().applyDiscoveredCapabilities({presets});
  }
  return Object.freeze({ok: true, presets: presets || EMPTY_PRESETS});
}

/**
 * Converts a pre-ACK step RPC outcome to `EufyActionResult`, treating command 1700 timeouts as benign.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {string} direction - Validated PTZ direction string.
 * @param {SdkRpcOutcome|null|undefined} res - Settled RPC outcome.
 * @returns {EufyActionResult}
 */
function resolvePreAckStepOutcome(cam, direction, res) {
  if (res && res.ok) {
    return OK_ACTION_RESULT;
  }
  const detail = extractOutcomeDetail(res);
  if (isBenignPtzTimeoutError(direction, detail)) {
    log.debug(cam, 'ignoring benign SDK PTZ command 1700 timeout on ' + direction);
    return OK_ACTION_RESULT;
  }
  return toSdkActionResult(res);
}

/**
 * Logs late failures from a PTZ step RPC after fast ACK has already resolved.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {string} direction - Validated PTZ direction string.
 * @param {SdkRpcOutcome|null|undefined} res - Late settled RPC outcome.
 */
function logPostAckStepOutcome(cam, direction, res) {
  if (res && res.ok) {
    return;
  }
  const detail = extractOutcomeDetail(res);
  if (isBenignPtzTimeoutError(direction, detail)) {
    log.debug(cam, 'ignoring benign SDK PTZ command 1700 timeout on ' + direction);
    return;
  }
  log.warn(cam, 'SDK PTZ step ' + direction + ' failed after fast ACK: ' + detail);
}

/**
 * Dispatches a PTZ step action (`left`, `right`, `up`, `down`, `rotate360`), resolving after
 * `ackWaitMs` (default `250ms`) so `ContinuousMove` is never blocked by the 30s command 1700 timeout.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {SdkPtzMoveRequest} move - Move descriptor `{direction, ackWaitMs?}`.
 * @returns {Promise<EufyActionResult>}
 */
function sdkPtzMove(session, cam, move) {
  const dirKey = isPlainSdkObject(move) && typeof move.direction === 'string' ? move.direction.trim() : '';
  if (!VALID_PTZ_DIRECTIONS.has(dirKey)) {
    return Promise.resolve(
      Object.freeze({
        ok: false,
        errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
        detail: 'invalid PTZ direction: ' + dirKey,
      })
    );
  }
  const rawWait = move.ackWaitMs;
  const ackWaitMs =
    typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait >= 0 ? rawWait : SDK_PTZ_STEP_ACK_WAIT_MS;
  /** @type {Promise<SdkRpcOutcome>} */
  let rpcPromise;
  try {
    rpcPromise = Promise.resolve(
      session.call('device.action', {sn: cam.getSerial(), action: dirKey}, {timeoutMs: SDK_PTZ_STEP_RPC_TIMEOUT_MS})
    );
  } catch (err) {
    rpcPromise = Promise.reject(err);
  }
  return new Promise((resolve) => {
    const timer = new ManagedTimer();
    let settled = false;
    timer.after(ackWaitMs, () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(OK_ACTION_RESULT);
    });
    rpcPromise.then(
      (res) => {
        if (!settled) {
          settled = true;
          timer.clear();
          resolve(resolvePreAckStepOutcome(cam, dirKey, res));
          return;
        }
        logPostAckStepOutcome(cam, dirKey, res);
      },
      (err) => {
        const msg = formatErrorMessage(err);
        if (!settled) {
          settled = true;
          timer.clear();
          if (isBenignPtzTimeoutError(dirKey, msg)) {
            log.debug(cam, 'ignoring benign SDK PTZ command 1700 timeout on ' + dirKey);
            resolve(OK_ACTION_RESULT);
            return;
          }
          resolve(Object.freeze({ok: false, errorCode: mapSdkErrorCode(msg), detail: msg}));
          return;
        }
        if (isBenignPtzTimeoutError(dirKey, msg)) {
          log.debug(cam, 'ignoring benign SDK PTZ command 1700 timeout on ' + dirKey);
        } else {
          log.warn(cam, 'SDK PTZ step ' + dirKey + ' rejected after fast ACK: ' + msg);
        }
      }
    );
  });
}

/**
 * Calibration is unsupported on `ha-eufy-sdk-bridge 0.8.0` (no `calibrate` method on `PTZ_MEMBERS`).
 *
 * @param {SdkCallerPort} _session - Unused SDK RPC caller.
 * @param {Camera} _cam - Unused Camera instance.
 * @returns {Promise<EufyActionResult>}
 */
async function sdkPtzCalibrate(_session, _cam) {
  return CALIBRATE_UNSUPPORTED_RESULT;
}

/**
 * Recalls a numeric SDK preset slot (`0..9`) via positional `args: [slot]`, or virtual tokens.
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target preset token.
 * @returns {Promise<EufyActionResult>}
 */
async function sdkPtzGotoPreset(session, cam, token) {
  const normalized = String(token ?? '').trim();
  if (normalized === PTZ_VIRTUAL_TOKENS.CALIBRATE) {
    return sdkPtzCalibrate(session, cam);
  }
  if (normalized === PTZ_VIRTUAL_TOKENS.ROTATE_360) {
    return sdkPtzMove(session, cam, {direction: PTZ_DIRECTIONS.ROTATE_360});
  }
  const slot = parseSdkPresetSlot(normalized);
  if (slot === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + normalized,
    });
  }
  const res = await session.call('device.action', {sn: cam.getSerial(), action: 'preset.goto', args: [slot]});
  return toSdkActionResult(res);
}

/**
 * Saves a numeric SDK preset slot (`0..9`) via `preset.save` with positional `args: [slot]`
 * (`PTZ_PRESET_PIC` 6097 followed by `PTZ_PRESET_GOTO` 6032 in `@mega-yfue/eufy-sdk`).
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target preset token (`0..9`).
 * @returns {Promise<EufyActionResult>}
 */
async function sdkPtzSavePreset(session, cam, token) {
  const slot = parseSdkPresetSlot(token);
  if (slot === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + String(token ?? '').trim(),
    });
  }
  const res = await session.call('device.action', {sn: cam.getSerial(), action: 'preset.save', args: [slot]});
  return toSdkActionResult(res);
}

/**
 * Deletes a numeric SDK preset slot (`0..9`) via `preset.delete` with positional `args: [slot]`
 * (`PTZ_PRESET_DELETE` 6033 in `@mega-yfue/eufy-sdk`).
 *
 * @param {SdkCallerPort} session - Active SDK RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target preset token (`0..9`).
 * @returns {Promise<EufyActionResult>}
 */
async function sdkPtzDeletePreset(session, cam, token) {
  const slot = parseSdkPresetSlot(token);
  if (slot === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + String(token ?? '').trim(),
    });
  }
  const res = await session.call('device.action', {sn: cam.getSerial(), action: 'preset.delete', args: [slot]});
  return toSdkActionResult(res);
}

module.exports = {
  SDK_PTZ_STEP_ACK_WAIT_MS,
  SDK_PTZ_STEP_RPC_TIMEOUT_MS,
  MIN_SDK_PRESET_SLOT,
  MAX_SDK_PRESET_SLOT,
  parseSdkPresetList,
  discoverSdkPtzCapabilities,
  syncSdkPtzCapabilities,
  sdkPtzListPresets,
  sdkPtzMove,
  sdkPtzGotoPreset,
  sdkPtzSavePreset,
  sdkPtzDeletePreset,
  sdkPtzCalibrate,
};
