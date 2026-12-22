// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Dynamic Eufy PTZ capability discovery (inspecting Schema 21 device properties, preset lists, and command
 * metadata with zero serial-prefix heuristics) and pan/tilt, preset, and calibrate RPC helpers.
 */
'use strict';

const {MIN_PTZ_PRESETS, MAX_PTZ_PRESETS} = require('../../../infra/config/ptz-config');
const {unwrapProperty} = require('../../../domain/telemetry');
const {PTZ_VIRTUAL_TOKENS} = require('../../../domain/ptz');
const {EUFY_ERROR_CODES, PTZ_DIRECTIONS} = require('../contract');
const {formatRpcError} = require('./ws-transport');

/** @typedef {import('../../../domain/camera').Camera} Camera */
/** @typedef {import('../../../domain/ptz').DiscoveredPtzCapabilities} DiscoveredPtzCapabilities */
/** @typedef {import('../contract').EufyActionResult} EufyActionResult */
/** @typedef {import('../contract').EufyErrorCode} EufyErrorCode */
/** @typedef {import('./ws-transport').RpcResponse} RpcResponse */

/**
 * @typedef {{
 *   call: (payload: Record<string, unknown>) => Promise<RpcResponse>,
 * }} RpcCallerPort
 */

const DIRECTION_ROTATE_360_CODE = 0;
const DIRECTION_LEFT_CODE = 1;
const DIRECTION_RIGHT_CODE = 2;
const DIRECTION_UP_CODE = 3;
const DIRECTION_DOWN_CODE = 4;
const DECIMAL_RADIX = 10;

/** @type {Readonly<Record<string, number>>} */
const PTZ_DIRECTION_CODES = Object.freeze({
  [PTZ_DIRECTIONS.ROTATE_360]: DIRECTION_ROTATE_360_CODE,
  [PTZ_DIRECTIONS.LEFT]: DIRECTION_LEFT_CODE,
  [PTZ_DIRECTIONS.RIGHT]: DIRECTION_RIGHT_CODE,
  [PTZ_DIRECTIONS.UP]: DIRECTION_UP_CODE,
  [PTZ_DIRECTIONS.DOWN]: DIRECTION_DOWN_CODE,
});

const PTZ_TRACKED_PROPERTY_NAMES = Object.freeze([
  'panAndTilt',
  'panTilt',
  'panAndTiltMotionTrack',
  'motionTracking',
  'autoCalibration',
  'presetPositions',
  'presetPosition',
  'defaultPosition',
]);

/** @type {ReadonlySet<string>} */
const PTZ_SUPPORT_PROPERTY_KEYS = Object.freeze(new Set(PTZ_TRACKED_PROPERTY_NAMES));
/** @type {ReadonlySet<string>} */
const PTZ_CALIBRATE_PROPERTY_KEYS = Object.freeze(new Set(['panAndTilt', 'panTilt', 'autoCalibration']));
/** @type {ReadonlySet<string>} */
const PTZ_PRESET_PROPERTY_KEYS = Object.freeze(new Set(['presetPositions', 'presetPosition', 'defaultPosition']));

/** @type {Readonly<Record<string, EufyErrorCode>>} */
const PTZ_RPC_ERROR_MAP = Object.freeze({
  ws_closed: EUFY_ERROR_CODES.CLOSED,
  no_reply: EUFY_ERROR_CODES.TIMEOUT,
  already_connected: EUFY_ERROR_CODES.ALREADY_CONNECTED,
  driver_not_connected: EUFY_ERROR_CODES.DRIVER_OFFLINE,
  station_not_connected: EUFY_ERROR_CODES.DRIVER_OFFLINE,
  device_invalid_property_value: EUFY_ERROR_CODES.INVALID_VALUE,
  device_invalid_command_value: EUFY_ERROR_CODES.INVALID_VALUE,
  device_invalid_property: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_command_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  device_property_not_supported: EUFY_ERROR_CODES.NOT_SUPPORTED,
  read_only_property: EUFY_ERROR_CODES.NOT_SUPPORTED,
});

/** @type {EufyActionResult} */
const OK_PTZ_RESULT = Object.freeze({ok: true});

/**
 * Returns true when `value` is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate record value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Parses integer preset position `1..8` or returns `null` when invalid.
 *
 * @param {string|number} token - Candidate preset token.
 * @returns {number|null}
 */
function parsePresetPosition(token) {
  const raw = String(token ?? '').trim();
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const num = Number.parseInt(raw, DECIMAL_RADIX);
  return Number.isInteger(num) && num >= MIN_PTZ_PRESETS && num <= MAX_PTZ_PRESETS ? num : null;
}

/**
 * Normalizes a raw `eufy-security-ws` RPC response into a frozen `EufyActionResult`.
 *
 * @param {RpcResponse|null|undefined} res - Raw RPC response object.
 * @returns {EufyActionResult}
 */
function toPtzActionResult(res) {
  if (res && res.success) {
    return OK_PTZ_RESULT;
  }
  const key = res && typeof res.errorCode === 'string' ? res.errorCode.trim().toLowerCase() : '';
  const errorCode = key && Object.hasOwn(PTZ_RPC_ERROR_MAP, key) ? PTZ_RPC_ERROR_MAP[key] : EUFY_ERROR_CODES.FAILED;
  return Object.freeze({
    ok: false,
    errorCode,
    detail: formatRpcError(res),
    ...(errorCode === EUFY_ERROR_CODES.NOT_SUPPORTED ? {permanentRejection: true} : {}),
  });
}

/**
 * Extracts normalized `{ token, name }` preset descriptors from a raw `presetPositions` property value.
 *
 * @param {unknown} rawPresets - Unwrapped `presetPositions` array or dictionary.
 * @returns {ReadonlyArray<{ token: string, name: string }>|undefined}
 */
function parseDiscoveredPresets(rawPresets) {
  if (Array.isArray(rawPresets)) {
    /** @type {Array<{ token: string, name: string }>} */
    const list = [];
    for (let i = 0; i < rawPresets.length; i++) {
      const item = rawPresets[i];
      if (isPlainRecord(item)) {
        const pos = parsePresetPosition(
          /** @type {string|number} */ (item.position ?? item.id ?? item.index ?? item.token ?? i + 1)
        );
        if (pos !== null) {
          const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'Preset ' + pos;
          list.push(Object.freeze({token: String(pos), name: label}));
        }
      }
    }
    return list.length > 0 ? Object.freeze(list) : undefined;
  }
  if (isPlainRecord(rawPresets)) {
    /** @type {Array<{ token: string, name: string }>} */
    const list = [];
    for (const [k, v] of Object.entries(rawPresets)) {
      const pos = parsePresetPosition(k);
      if (pos !== null) {
        const label = typeof v === 'string' && v.trim() ? v.trim() : 'Preset ' + pos;
        list.push(Object.freeze({token: String(pos), name: label}));
      }
    }
    return list.length > 0 ? Object.freeze(list) : undefined;
  }
  return undefined;
}

/**
 * Classifies PTZ capabilities from a `eufy-security-ws` properties bag and/or exposed command list.
 *
 * @param {Record<string, unknown>} props - Device properties or state dictionary.
 * @returns {DiscoveredPtzCapabilities}
 */
function discoverPtzCapabilities(props) {
  /** @type {DiscoveredPtzCapabilities} */
  const caps = {};
  if (!isPlainRecord(props)) {
    return caps;
  }
  let sawPtzProp = false;
  let sawExplicitFalseToggle = false;
  for (const key of Object.keys(props)) {
    if (!PTZ_SUPPORT_PROPERTY_KEYS.has(key)) {
      continue;
    }
    const val = unwrapProperty(props[key]);
    if ((key === 'panAndTilt' || key === 'panTilt') && val === false) {
      sawExplicitFalseToggle = true;
      continue;
    }
    if (val !== undefined && val !== null) {
      sawPtzProp = true;
      if (PTZ_CALIBRATE_PROPERTY_KEYS.has(key)) {
        caps.canCalibrate = true;
      }
      if (PTZ_PRESET_PROPERTY_KEYS.has(key)) {
        caps.canSavePresets = true;
      }
    }
  }
  const presets = parseDiscoveredPresets(unwrapProperty(props.presetPositions));
  if (presets) {
    caps.presets = presets;
    caps.canSavePresets = true;
    sawPtzProp = true;
  }
  const rawCommands = unwrapProperty(props.commands);
  if (Array.isArray(rawCommands)) {
    const cmdSet = new Set(rawCommands.map((c) => String(c || '').replace(/^device\./, '')));
    const hasPanCmd = cmdSet.has('pan_and_tilt') || cmdSet.has('panAndTilt');
    caps.supported = hasPanCmd || sawPtzProp;
    caps.authoritative = true;
    if (cmdSet.has('calibrate')) {
      caps.canCalibrate = true;
    }
    if (cmdSet.has('save_preset_position') || cmdSet.has('preset_position') || caps.supported) {
      caps.canSavePresets = Boolean(
        cmdSet.has('save_preset_position') || cmdSet.has('preset_position') || caps.canSavePresets
      );
    }
    return caps;
  }
  if (sawPtzProp) {
    caps.supported = true;
    if (caps.canSavePresets === undefined) {
      caps.canSavePresets = true;
    }
  } else if (sawExplicitFalseToggle) {
    caps.supported = false;
  }
  return caps;
}

/**
 * Inspects a device property payload and updates `cam.getPtz()` discovered capability state.
 *
 * @param {Camera} cam - Target Camera aggregate.
 * @param {Record<string, unknown>} props - Raw properties dictionary from `eufy-security-ws`.
 * @param {boolean} [fullSync=false] - Whether `props` came from a full `get_properties` / `start_listening` snapshot.
 */
function syncPtzCapabilitiesFromProperties(cam, props, fullSync = false) {
  const caps = discoverPtzCapabilities(props);
  if (fullSync && caps.supported === undefined && cam.getPtz().getDiscoveredSupported() === null) {
    caps.supported = false;
  }
  cam.getPtz().applyDiscoveredCapabilities(caps);
}

/**
 * Sends a single discrete `device.pan_and_tilt` step in `direction` (`left`, `right`, `up`, `down`, `rotate360`).
 *
 * @param {RpcCallerPort} session - Active `EufyWsSession` RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} direction - Canonical `PTZ_DIRECTIONS` string.
 * @returns {Promise<EufyActionResult>}
 */
async function ptzMove(session, cam, direction) {
  const key = String(direction || '');
  if (!Object.hasOwn(PTZ_DIRECTION_CODES, key)) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid PTZ direction: ' + key,
    });
  }
  const res = await session.call({
    command: 'device.pan_and_tilt',
    serialNumber: cam.getSerial(),
    direction: PTZ_DIRECTION_CODES[key],
  });
  return toPtzActionResult(res);
}

/**
 * Sends a `device.calibrate` RPC to re-home the camera's pan/tilt motors.
 *
 * @param {RpcCallerPort} session - Active `EufyWsSession` RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @returns {Promise<EufyActionResult>}
 */
async function ptzCalibrate(session, cam) {
  const res = await session.call({
    command: 'device.calibrate',
    serialNumber: cam.getSerial(),
  });
  return toPtzActionResult(res);
}

/**
 * Recalls a numeric preset position (`1..8`) or virtual `'calibrate'` / `'rotate360'` preset token.
 *
 * @param {RpcCallerPort} session - Active `EufyWsSession` RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target preset token.
 * @returns {Promise<EufyActionResult>}
 */
async function ptzGotoPreset(session, cam, token) {
  const normalized = String(token ?? '').trim();
  if (normalized === PTZ_VIRTUAL_TOKENS.CALIBRATE) {
    return ptzCalibrate(session, cam);
  }
  if (normalized === PTZ_VIRTUAL_TOKENS.ROTATE_360) {
    return ptzMove(session, cam, PTZ_DIRECTIONS.ROTATE_360);
  }
  const position = parsePresetPosition(normalized);
  if (position === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + normalized,
    });
  }
  const res = await session.call({
    command: 'device.preset_position',
    serialNumber: cam.getSerial(),
    position,
  });
  return toPtzActionResult(res);
}

/**
 * Saves the camera's current pan/tilt orientation into numeric preset slot `token` (`1..8`).
 *
 * @param {RpcCallerPort} session - Active `EufyWsSession` RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target numeric preset token (`1..8`).
 * @returns {Promise<EufyActionResult>}
 */
async function ptzSavePreset(session, cam, token) {
  const position = parsePresetPosition(token);
  if (position === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + String(token ?? ''),
    });
  }
  const res = await session.call({
    command: 'device.save_preset_position',
    serialNumber: cam.getSerial(),
    position,
  });
  return toPtzActionResult(res);
}

/**
 * Deletes saved numeric preset slot `token` (`1..8`) on the camera.
 *
 * @param {RpcCallerPort} session - Active `EufyWsSession` RPC caller.
 * @param {Camera} cam - Target Camera instance.
 * @param {string} token - Target numeric preset token (`1..8`).
 * @returns {Promise<EufyActionResult>}
 */
async function ptzDeletePreset(session, cam, token) {
  const position = parsePresetPosition(token);
  if (position === null) {
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.INVALID_VALUE,
      detail: 'invalid preset token: ' + String(token ?? ''),
    });
  }
  const res = await session.call({
    command: 'device.delete_preset_position',
    serialNumber: cam.getSerial(),
    position,
  });
  return toPtzActionResult(res);
}

module.exports = {
  PTZ_DIRECTION_CODES,
  PTZ_TRACKED_PROPERTY_NAMES,
  discoverPtzCapabilities,
  syncPtzCapabilitiesFromProperties,
  ptzMove,
  ptzGotoPreset,
  ptzSavePreset,
  ptzDeletePreset,
  ptzCalibrate,
};
