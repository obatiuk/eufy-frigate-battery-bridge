// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Immutable PtzConfig resolution, single-pass schema validation, and direct-RTSP ignored-option warnings.
 */
'use strict';

const {log} = require('../logger');
const {clampNum} = require('./constants');

const PTZ_ENABLED_AUTO = 'auto';
const MIN_PTZ_STEP_MS = 250;
const MAX_PTZ_STEP_MS = 5000;
const DEFAULT_PTZ_STEP_MS = 700;
const MIN_PTZ_MAX_STEPS = 1;
const MAX_PTZ_MAX_STEPS = 60;
const DEFAULT_PTZ_MAX_STEPS = 15;
const MIN_PTZ_PRESETS = 1;
const MAX_PTZ_PRESETS = 8;
const DEFAULT_PTZ_PRESETS = 4;
const MIN_PTZ_HOME_PRESET = 1;
const MAX_PTZ_HOME_PRESET = 8;
const DEFAULT_PTZ_HOME_PRESET = null;
const DEFAULT_PTZ_EXPOSE_CALIBRATE = false;

/** @type {ReadonlySet<string>} */
const ALLOWED_PTZ_KEYS = Object.freeze(
  new Set(['enabled', 'step_ms', 'max_steps', 'presets', 'home_preset', 'expose_calibrate'])
);

/**
 * @typedef {Readonly<{
 *   enabled: 'auto'|boolean,
 *   stepMs: number,
 *   maxSteps: number,
 *   presets: number,
 *   homePreset: number|null,
 *   exposeCalibrate: boolean,
 * }>} PtzConfig
 */

/** @type {PtzConfig} */
const DEFAULT_PTZ_CONFIG = Object.freeze({
  enabled: PTZ_ENABLED_AUTO,
  stepMs: DEFAULT_PTZ_STEP_MS,
  maxSteps: DEFAULT_PTZ_MAX_STEPS,
  presets: DEFAULT_PTZ_PRESETS,
  homePreset: DEFAULT_PTZ_HOME_PRESET,
  exposeCalibrate: DEFAULT_PTZ_EXPOSE_CALIBRATE,
});

/** @type {PtzConfig} */
const DISABLED_DIRECT_PTZ_CONFIG = Object.freeze({
  enabled: false,
  stepMs: DEFAULT_PTZ_STEP_MS,
  maxSteps: DEFAULT_PTZ_MAX_STEPS,
  presets: DEFAULT_PTZ_PRESETS,
  homePreset: null,
  exposeCalibrate: false,
});

/**
 * Returns true when `value` is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate mapping object.
 * @returns {value is Record<string, unknown>}
 */
function isPlainMapping(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when `value` is an integer within `[min, max]`.
 *
 * @param {unknown} value - Candidate integer value.
 * @param {number} min - Inclusive lower bound.
 * @param {number} max - Inclusive upper bound.
 * @returns {boolean}
 */
function isIntegerInRange(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) ? value >= min && value <= max : false;
}

/**
 * Returns true when a camera configuration entry carries an explicit hardware `serial` identifier.
 *
 * @param {unknown} camConfig - Candidate camera configuration object.
 * @returns {boolean}
 */
function hasExplicitSerial(camConfig) {
  if (!isPlainMapping(camConfig)) {
    return false;
  }
  if (typeof camConfig.explicitSerial === 'string') {
    return Boolean(camConfig.explicitSerial.trim());
  }
  return typeof camConfig.serial === 'string' ? Boolean(camConfig.serial.trim()) : false;
}

/**
 * Returns true when a camera configuration entry is a pure direct `rtsp_url` camera without an explicit
 * Eufy hardware `serial` for hybrid PTZ control.
 *
 * @param {unknown} camConfig - Candidate camera configuration object.
 * @returns {boolean}
 */
function isDirectRtspCamera(camConfig) {
  if (!isPlainMapping(camConfig)) {
    return false;
  }
  const hasDirectUrl =
    (typeof camConfig.rtsp_url === 'string' && Boolean(camConfig.rtsp_url.trim())) ||
    (isPlainMapping(camConfig.timers) && Boolean(camConfig.timers.rtspDirect));
  return hasDirectUrl ? !hasExplicitSerial(camConfig) : false;
}

/**
 * Normalizes `ptz.enabled` (`"auto"`, `true`, or `false`) with fallback.
 *
 * @param {unknown} raw - Candidate `enabled` value.
 * @param {'auto'|boolean} fallback - Fallback value when omitted or invalid.
 * @returns {'auto'|boolean}
 */
function normalizePtzEnabled(raw, fallback) {
  if (raw === PTZ_ENABLED_AUTO || typeof raw === 'boolean') {
    return raw;
  }
  return fallback;
}

/**
 * Normalizes `ptz.home_preset` (`1..8` integer or `null`) with fallback.
 *
 * @param {unknown} raw - Candidate `home_preset` value.
 * @param {number|null} fallback - Fallback value when omitted.
 * @returns {number|null}
 */
function normalizePtzHomePreset(raw, fallback) {
  if (raw === null) {
    return null;
  }
  if (raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') {
    return fallback;
  }
  const clamped = Math.round(clampNum(raw, MIN_PTZ_HOME_PRESET, MAX_PTZ_HOME_PRESET, -1));
  return clamped >= MIN_PTZ_HOME_PRESET ? clamped : fallback;
}

/**
 * Returns true when a resolved `PtzConfig` matches every default in `DEFAULT_PTZ_CONFIG`.
 *
 * @param {PtzConfig} ptz - Candidate resolved PTZ configuration.
 * @returns {boolean}
 */
function isDefaultPtzConfig(ptz) {
  return (
    ptz.enabled === DEFAULT_PTZ_CONFIG.enabled &&
    ptz.stepMs === DEFAULT_PTZ_CONFIG.stepMs &&
    ptz.maxSteps === DEFAULT_PTZ_CONFIG.maxSteps &&
    ptz.presets === DEFAULT_PTZ_CONFIG.presets &&
    ptz.homePreset === DEFAULT_PTZ_CONFIG.homePreset &&
    ptz.exposeCalibrate === DEFAULT_PTZ_CONFIG.exposeCalibrate
  );
}

/**
 * Validates one known `ptz` field against its schema type and bounds.
 *
 * @param {string} key - Known `ptz` property name.
 * @param {unknown} val - Property value.
 * @param {{ prefix: string, errors: string[] }} ctx - Scope prefix and error accumulator.
 */
function validatePtzField(key, val, ctx) {
  const {prefix, errors} = ctx;
  switch (key) {
    case 'enabled':
      if (val !== PTZ_ENABLED_AUTO && typeof val !== 'boolean') {
        errors.push(prefix + '"ptz.enabled" must be "auto" or a boolean');
      }
      break;
    case 'step_ms':
      if (!isIntegerInRange(val, MIN_PTZ_STEP_MS, MAX_PTZ_STEP_MS)) {
        errors.push(prefix + '"ptz.step_ms" must be an integer between ' + MIN_PTZ_STEP_MS + ' and ' + MAX_PTZ_STEP_MS);
      }
      break;
    case 'max_steps':
      if (!isIntegerInRange(val, MIN_PTZ_MAX_STEPS, MAX_PTZ_MAX_STEPS)) {
        errors.push(
          prefix + '"ptz.max_steps" must be an integer between ' + MIN_PTZ_MAX_STEPS + ' and ' + MAX_PTZ_MAX_STEPS
        );
      }
      break;
    case 'presets':
      if (!isIntegerInRange(val, MIN_PTZ_PRESETS, MAX_PTZ_PRESETS)) {
        errors.push(prefix + '"ptz.presets" must be an integer between ' + MIN_PTZ_PRESETS + ' and ' + MAX_PTZ_PRESETS);
      }
      break;
    case 'home_preset':
      if (val !== null && !isIntegerInRange(val, MIN_PTZ_HOME_PRESET, MAX_PTZ_HOME_PRESET)) {
        errors.push(
          prefix +
            '"ptz.home_preset" must be null or an integer between ' +
            MIN_PTZ_HOME_PRESET +
            ' and ' +
            MAX_PTZ_HOME_PRESET
        );
      }
      break;
    case 'expose_calibrate':
      if (typeof val !== 'boolean') {
        errors.push(prefix + '"ptz.expose_calibrate" must be a boolean');
      }
      break;
    default:
      break;
  }
}

/**
 * Validates optional top-level or per-camera `ptz` mapping keys, types, and numeric bounds in a single pass.
 *
 * @param {unknown} rawPtz - Candidate `ptz` value.
 * @param {string} prefix - Scope prefix (`''` or `'cameras[i] '`).
 * @param {string[]} errors - Mutable validation error collector.
 */
function validatePtzOption(rawPtz, prefix, errors) {
  if (rawPtz === undefined) {
    return;
  }
  if (!isPlainMapping(rawPtz)) {
    errors.push(prefix + '"ptz" must be a mapping');
    return;
  }
  const ctx = {prefix, errors};
  for (const [k, v] of Object.entries(rawPtz)) {
    if (!ALLOWED_PTZ_KEYS.has(k)) {
      errors.push('unknown ptz key "' + prefix + 'ptz.' + k + '"');
    } else if (v !== undefined) {
      validatePtzField(k, v, ctx);
    }
  }
}

/**
 * Extracts a normalized `PtzConfig` from either a pre-resolved `PtzConfig` or a raw YAML `ptz` mapping.
 *
 * @param {unknown} candidate - Candidate resolved or raw `ptz` object.
 * @returns {PtzConfig}
 */
function coerceBasePtzConfig(candidate) {
  if (!isPlainMapping(candidate)) {
    return DEFAULT_PTZ_CONFIG;
  }
  if (typeof candidate.stepMs === 'number' && typeof candidate.maxSteps === 'number') {
    return Object.isFrozen(candidate)
      ? /** @type {PtzConfig} */ (candidate)
      : Object.freeze({
          enabled: normalizePtzEnabled(candidate.enabled, PTZ_ENABLED_AUTO),
          stepMs: Math.round(clampNum(candidate.stepMs, MIN_PTZ_STEP_MS, MAX_PTZ_STEP_MS, DEFAULT_PTZ_STEP_MS)),
          maxSteps: Math.round(
            clampNum(candidate.maxSteps, MIN_PTZ_MAX_STEPS, MAX_PTZ_MAX_STEPS, DEFAULT_PTZ_MAX_STEPS)
          ),
          presets: Math.round(clampNum(candidate.presets, MIN_PTZ_PRESETS, MAX_PTZ_PRESETS, DEFAULT_PTZ_PRESETS)),
          homePreset: normalizePtzHomePreset(candidate.homePreset, DEFAULT_PTZ_HOME_PRESET),
          exposeCalibrate:
            typeof candidate.exposeCalibrate === 'boolean' ? candidate.exposeCalibrate : DEFAULT_PTZ_EXPOSE_CALIBRATE,
        });
  }
  const resolved = Object.freeze({
    enabled: normalizePtzEnabled(candidate.enabled, PTZ_ENABLED_AUTO),
    stepMs: Math.round(clampNum(candidate.step_ms, MIN_PTZ_STEP_MS, MAX_PTZ_STEP_MS, DEFAULT_PTZ_STEP_MS)),
    maxSteps: Math.round(clampNum(candidate.max_steps, MIN_PTZ_MAX_STEPS, MAX_PTZ_MAX_STEPS, DEFAULT_PTZ_MAX_STEPS)),
    presets: Math.round(clampNum(candidate.presets, MIN_PTZ_PRESETS, MAX_PTZ_PRESETS, DEFAULT_PTZ_PRESETS)),
    homePreset: normalizePtzHomePreset(candidate.home_preset, DEFAULT_PTZ_HOME_PRESET),
    exposeCalibrate:
      typeof candidate.expose_calibrate === 'boolean' ? candidate.expose_calibrate : DEFAULT_PTZ_EXPOSE_CALIBRATE,
  });
  return isDefaultPtzConfig(resolved) ? DEFAULT_PTZ_CONFIG : resolved;
}

/**
 * Resolves and freezes the root `ptz` defaults block from `config.yaml`, reusing `DEFAULT_PTZ_CONFIG` when unchanged.
 *
 * @param {Record<string, unknown>} [rawCfg={}] - Root configuration mapping.
 * @returns {PtzConfig}
 */
function resolveRootPtzConfig(rawCfg = {}) {
  if (!isPlainMapping(rawCfg) || rawCfg.ptz === undefined) {
    return DEFAULT_PTZ_CONFIG;
  }
  return coerceBasePtzConfig(rawCfg.ptz);
}

/**
 * Resolves and freezes a per-camera `PtzConfig` value object inheriting from `baseCfg.ptz`, returning
 * `DISABLED_DIRECT_PTZ_CONFIG` on direct `rtsp_url` cameras.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Raw or partially resolved camera configuration.
 * @param {Record<string, unknown>} [baseCfg={}] - Root configuration mapping or built `BridgeConfig`.
 * @returns {PtzConfig}
 */
function resolvePtzConfig(camConfig = {}, baseCfg = {}) {
  if (isPlainMapping(camConfig) && isPlainMapping(camConfig.ptzConfig) && Object.isFrozen(camConfig.ptzConfig)) {
    return /** @type {PtzConfig} */ (camConfig.ptzConfig);
  }
  if (isDirectRtspCamera(camConfig)) {
    return DISABLED_DIRECT_PTZ_CONFIG;
  }
  const basePtz = isPlainMapping(baseCfg) ? coerceBasePtzConfig(baseCfg.ptz) : DEFAULT_PTZ_CONFIG;
  const camPtz = isPlainMapping(camConfig) && isPlainMapping(camConfig.ptz) ? camConfig.ptz : null;
  if (!camPtz) {
    return basePtz;
  }
  const hasExplicitHome = Object.hasOwn(camPtz, 'home_preset') && camPtz.home_preset !== undefined;
  const resolved = Object.freeze({
    enabled: normalizePtzEnabled(camPtz.enabled, basePtz.enabled),
    stepMs: Math.round(clampNum(camPtz.step_ms, MIN_PTZ_STEP_MS, MAX_PTZ_STEP_MS, basePtz.stepMs)),
    maxSteps: Math.round(clampNum(camPtz.max_steps, MIN_PTZ_MAX_STEPS, MAX_PTZ_MAX_STEPS, basePtz.maxSteps)),
    presets: Math.round(clampNum(camPtz.presets, MIN_PTZ_PRESETS, MAX_PTZ_PRESETS, basePtz.presets)),
    homePreset: hasExplicitHome ? normalizePtzHomePreset(camPtz.home_preset, basePtz.homePreset) : basePtz.homePreset,
    exposeCalibrate: typeof camPtz.expose_calibrate === 'boolean' ? camPtz.expose_calibrate : basePtz.exposeCalibrate,
  });
  return isDefaultPtzConfig(resolved) ? DEFAULT_PTZ_CONFIG : resolved;
}

/**
 * Logs a startup warning when `ptz` is explicitly configured on a direct `rtsp_url` camera.
 *
 * @param {Record<string, unknown>} rawCam - Raw camera configuration entry.
 * @param {{ rtspDirect: boolean, scope: string }} ctx - Direct-RTSP flag and camera log scope.
 */
function warnIgnoredPtzOptions(rawCam, ctx) {
  if (ctx.rtspDirect && isPlainMapping(rawCam) && !hasExplicitSerial(rawCam) && rawCam.ptz !== undefined) {
    log.warn(ctx.scope, 'ignoring ptz when rtsp_url is set (direct RTSP cameras have no Eufy platform PTZ control)');
  }
}

/**
 * Logs a startup warning when top-level `ptz` is explicitly configured while all cameras use direct `rtsp_url`.
 *
 * @param {Record<string, unknown>} rawCfg - Raw root configuration mapping.
 * @param {boolean} allDirect - Whether every configured camera uses direct `rtsp_url`.
 */
function warnIgnoredTopPtzOption(rawCfg, allDirect) {
  if (allDirect && isPlainMapping(rawCfg) && rawCfg.ptz !== undefined) {
    log.warn('bridge', 'ignoring top-level ptz when all cameras specify rtsp_url');
  }
}

module.exports = {
  PTZ_ENABLED_AUTO,
  ALLOWED_PTZ_KEYS,
  MIN_PTZ_STEP_MS,
  MAX_PTZ_STEP_MS,
  DEFAULT_PTZ_STEP_MS,
  MIN_PTZ_MAX_STEPS,
  MAX_PTZ_MAX_STEPS,
  DEFAULT_PTZ_MAX_STEPS,
  MIN_PTZ_PRESETS,
  MAX_PTZ_PRESETS,
  DEFAULT_PTZ_PRESETS,
  MIN_PTZ_HOME_PRESET,
  MAX_PTZ_HOME_PRESET,
  DEFAULT_PTZ_HOME_PRESET,
  DEFAULT_PTZ_EXPOSE_CALIBRATE,
  DEFAULT_PTZ_CONFIG,
  DISABLED_DIRECT_PTZ_CONFIG,
  hasExplicitSerial,
  validatePtzOption,
  resolveRootPtzConfig,
  resolvePtzConfig,
  warnIgnoredPtzOptions,
  warnIgnoredTopPtzOption,
};
