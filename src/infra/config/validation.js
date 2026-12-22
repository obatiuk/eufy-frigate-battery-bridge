// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Single-pass YAML configuration schema validation and startup config file loading.
 */
'use strict';

const fs = require('node:fs');
const jsYaml = require('js-yaml');
const {log, formatErrorMessage, initLogger} = require('../logger');
const {
  DEFAULT_LOG_LEVEL,
  MIN_STREAMING_QUALITY,
  MAX_STREAMING_QUALITY,
  ALLOWED_TOP_KEYS,
  ALLOWED_CAMERA_KEYS,
  CAMERA_MODES,
  POWER_MODES,
  STREAMING_QUALITIES,
  RTSP_PROTOCOLS,
  BOOLEAN_CONFIG_KEYS,
  INTEGER_CONFIG_KEYS,
  FLOAT_CONFIG_KEYS,
  ALLOWED_TELEMETRY_KEYS,
  ALLOWED_MASK_TRACKING_KEYS,
  ALLOWED_PRIVACY_MASK_KEYS,
  MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS,
  MASK_IR_MODES,
  MASK_COVERS,
  MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES,
  MASK_DEBUG_OVERLAYS,
  MASK_DEBUG_COLORS,
  MASK_REGION_TARGET,
  MASK_BOX_COORDINATE_COUNT,
  MASK_MIN_POLYGON_POINTS,
  MASK_POINT_COORDINATE_COUNT,
  MASK_MIN_POLYGON_AREA,
  MIN_MASK_PROBE_INTERVAL_SECS,
  MAX_MASK_PROBE_INTERVAL_SECS,
  MIN_MASK_SETTLE_SECS,
  MAX_MASK_SETTLE_SECS,
  MIN_MASK_MISS_THRESHOLD,
  MAX_MASK_MISS_THRESHOLD,
  MIN_MASK_WORKER_IDLE_UNLOAD_SECS,
  MAX_MASK_WORKER_IDLE_UNLOAD_SECS,
  MIN_MASK_CONFIDENCE,
  MAX_MASK_CONFIDENCE,
  MIN_MASK_MAX_INSTANCES,
  MAX_MASK_MAX_INSTANCES,
  MIN_MASK_PADDING,
  MAX_MASK_PADDING,
  MIN_MASK_FRIGATE_BOTTOM_PAD,
  MAX_MASK_FRIGATE_BOTTOM_PAD,
  MIN_MASK_IR_CONFIDENCE_BOOST,
  MAX_MASK_IR_CONFIDENCE_BOOST,
  MIN_MASK_ASPECT_RATIO_DRIFT,
  MAX_MASK_ASPECT_RATIO_DRIFT,
  MIN_MASK_AREA_RATIO_DRIFT,
  MAX_MASK_AREA_RATIO_DRIFT,
} = require('./constants');
const {stripRtspUrlFragment, hasDirectRtspUrl, CameraConfig} = require('./camera-config');
const {validatePtzOption} = require('./ptz-config');
const {
  readEnvString,
  resolveServiceEndpoints,
  resolveRuntimeEnv,
  expandConfigEnvVars,
  resolveConfigFilePath,
  clearReadyMarkerFile,
} = require('./env');

const RTSP_URL_PROTOCOL_REGEX = /^rtsps?:\/\/.+/i;
const SAFE_IDENTITY_TOKEN_REGEX = /^[A-Za-z0-9._-]+$/;
const SAFE_MASK_ID_REGEX = /^[A-Za-z0-9_-]+$/;
const FULL_ENV_PLACEHOLDER_REGEX = /^\$\{[^}]+\}$/;
const INLINE_ENV_PLACEHOLDER_REGEX = /\$\{[^}]+\}/g;
/** @type {Set<string>} */
const SUPPORTED_POWER_MODES = new Set(Object.values(POWER_MODES));
/** @type {Set<string>} */
const SUPPORTED_STREAMING_QUALITIES = new Set(Object.values(STREAMING_QUALITIES));
/** @type {Set<string>} */
const SUPPORTED_MASK_DETECTORS = new Set(Object.values(MASK_DETECTORS));
/** @type {Set<string>} */
const SUPPORTED_MASK_FALLBACK_DETECTORS = new Set(Object.values(MASK_FALLBACK_DETECTORS));
/** @type {Set<string>} */
const SUPPORTED_MASK_IR_MODES = new Set(Object.values(MASK_IR_MODES));
/** @type {Set<string>} */
const SUPPORTED_MASK_COVERS = new Set(Object.values(MASK_COVERS));
/** @type {Set<string>} */
const SUPPORTED_MASK_FRIGATE_MODES = new Set(Object.values(MASK_FRIGATE_MODES));
/** @type {Set<string>} */
const SUPPORTED_MASK_SEARCH_SCOPES = new Set(Object.values(MASK_SEARCH_SCOPES));
/** @type {Set<string>} */
const SUPPORTED_MASK_DEBUG_OVERLAYS = new Set(Object.values(MASK_DEBUG_OVERLAYS));
/** @type {Set<string>} */
const SUPPORTED_MASK_DEBUG_COLORS = new Set(Object.values(MASK_DEBUG_COLORS));

/** @type {Readonly<Record<string, Readonly<{ values: Set<string>, label: string }>>>} */
const MASK_TRACKING_ENUM_RULES = Object.freeze({
  detector: Object.freeze({
    values: SUPPORTED_MASK_DETECTORS,
    label: '"static", "scene_shift", "onnx", "hybrid", or "http"',
  }),
  fallback_detector: Object.freeze({
    values: SUPPORTED_MASK_FALLBACK_DETECTORS,
    label: '"none", "onnx", or "scene_shift"',
  }),
  debug_overlay: Object.freeze({
    values: SUPPORTED_MASK_DEBUG_OVERLAYS,
    label: '"off", "outline", "grid", or "full"',
  }),
  debug_color: Object.freeze({
    values: SUPPORTED_MASK_DEBUG_COLORS,
    label: '"yellow", "magenta", or "cyan"',
  }),
  ir_mode: Object.freeze({
    values: SUPPORTED_MASK_IR_MODES,
    label: '"off", "boost", "scene_shift", or "hold"',
  }),
});

/** @type {Readonly<Record<string, Readonly<{ min: number, max: number, integer: boolean, allowZero?: boolean }>>>} */
const MASK_TRACKING_NUMERIC_RULES = Object.freeze({
  probe_interval_secs: Object.freeze({
    min: MIN_MASK_PROBE_INTERVAL_SECS,
    max: MAX_MASK_PROBE_INTERVAL_SECS,
    integer: false,
    allowZero: true,
  }),
  settle_secs: Object.freeze({
    min: MIN_MASK_SETTLE_SECS,
    max: MAX_MASK_SETTLE_SECS,
    integer: false,
  }),
  miss_threshold: Object.freeze({
    min: MIN_MASK_MISS_THRESHOLD,
    max: MAX_MASK_MISS_THRESHOLD,
    integer: true,
  }),
  worker_idle_unload_secs: Object.freeze({
    min: MIN_MASK_WORKER_IDLE_UNLOAD_SECS,
    max: MAX_MASK_WORKER_IDLE_UNLOAD_SECS,
    integer: true,
  }),
  ir_confidence_boost: Object.freeze({
    min: MIN_MASK_IR_CONFIDENCE_BOOST,
    max: MAX_MASK_IR_CONFIDENCE_BOOST,
    integer: false,
  }),
});

/**
 * Returns true when value is a non-null, non-array YAML mapping object.
 *
 * @param {unknown} value - Candidate parsed YAML root value.
 * @returns {value is Record<string, unknown>}
 */
function isConfigRootMapping(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when value is a non-null, non-array camera configuration mapping.
 *
 * @param {unknown} value - Candidate entry in `cameras[]`.
 * @returns {value is Record<string, unknown>}
 */
function isCameraConfigEntry(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when a raw `cameras[]` element is a mapping with a valid camera identity.
 *
 * @param {unknown} cam - Candidate camera entry.
 * @returns {boolean}
 */
function hasValidCameraIdentity(cam) {
  return isCameraConfigEntry(cam) ? CameraConfig.hasValidIdentity(cam) : false;
}

/**
 * Finds unknown top-level and per-camera configuration keys in a single schema pass.
 *
 * @param {Record<string, unknown>} rawCfg - Candidate configuration object.
 * @returns {{ unknownTopKeys: string[], unknownCameraKeys: string[] }}
 */
function inspectConfigSchemaKeys(rawCfg) {
  /** @type {string[]} */
  const unknownTopKeys = [];
  /** @type {string[]} */
  const unknownCameraKeys = [];

  for (const key of Object.keys(rawCfg)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      unknownTopKeys.push(key);
    }
  }

  if (Array.isArray(rawCfg.cameras)) {
    rawCfg.cameras.forEach((cam, idx) => {
      if (!isCameraConfigEntry(cam)) {
        return;
      }
      for (const camKey of Object.keys(cam)) {
        if (!ALLOWED_CAMERA_KEYS.has(camKey)) {
          unknownCameraKeys.push('cameras[' + idx + '].' + camKey);
        }
      }
    });
  }

  return {unknownTopKeys, unknownCameraKeys};
}

/**
 * Returns true if token is a safe camera/station identifier without path separators or traversal segments.
 *
 * @param {string} token - Trimmed identifier string.
 * @returns {boolean}
 */
function isSafeIdentityToken(token) {
  return token !== '.' && token !== '..' ? SAFE_IDENTITY_TOKEN_REGEX.test(token) : false;
}

/**
 * Extracts the hostname from a candidate direct rtsp_url string, or '' when invalid.
 *
 * @param {string} directUrl - Trimmed rtsp_url string.
 * @returns {string}
 */
function parseDirectRtspUrlHost(directUrl) {
  if (!RTSP_URL_PROTOCOL_REGEX.test(directUrl)) {
    return '';
  }
  const probeUrl = stripRtspUrlFragment(directUrl).replace(INLINE_ENV_PLACEHOLDER_REGEX, 'placeholder');
  try {
    const parsed = new URL(probeUrl);
    return RTSP_PROTOCOLS.has(parsed.protocol) ? parsed.hostname : '';
  } catch (err) {
    // Malformed URL syntax returns empty host so caller reports a validation error.
    return '';
  }
}

/**
 * Returns true if a direct rtsp_url string is a valid rtsp:// or rtsps:// URL with a host
 * (allowing unexpanded ${ENV_VAR} placeholders when validateConfig is called directly).
 *
 * @param {string} directUrl - Trimmed rtsp_url string.
 * @returns {boolean}
 */
function isValidDirectRtspUrl(directUrl) {
  return FULL_ENV_PLACEHOLDER_REGEX.test(directUrl) ? true : Boolean(parseDirectRtspUrlHost(directUrl));
}

/**
 * Validates per-camera rtsp_url protocol/host syntax and rejects incompatible camera modes.
 *
 * @param {unknown} cameras - Candidate rawCfg.cameras array.
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateCameraRtspUrls(cameras, errors) {
  if (!Array.isArray(cameras)) {
    return;
  }
  cameras.forEach((cam, idx) => {
    if (!isCameraConfigEntry(cam) || cam.rtsp_url === undefined) {
      return;
    }
    const directUrl = typeof cam.rtsp_url === 'string' ? cam.rtsp_url.trim() : '';
    if (!isValidDirectRtspUrl(directUrl)) {
      errors.push('cameras[' + idx + '] "rtsp_url" must start with rtsp:// or rtsps:// and include a host');
    }
    const rawMode = String(cam.mode || '')
      .trim()
      .toLowerCase();
    if (rawMode && rawMode !== CAMERA_MODES.RTSP && rawMode !== CAMERA_MODES.AUTO) {
      errors.push(
        'cameras[' +
          idx +
          '] cannot combine "rtsp_url" with mode "' +
          String(cam.mode) +
          '" ("rtsp_url" is only supported with mode "rtsp" or "auto")'
      );
    }
  });
}

/**
 * Validates telemetry block shape (boolean or plain mapping of known boolean toggles).
 *
 * @param {unknown} rawTel - Candidate telemetry value.
 * @param {string} prefix - Scope prefix for error messages.
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateTelemetryOption(rawTel, prefix, errors) {
  if (rawTel === undefined || typeof rawTel === 'boolean') {
    return;
  }
  if (!isConfigRootMapping(rawTel)) {
    errors.push(prefix + '"telemetry" must be a boolean or mapping');
    return;
  }
  for (const [k, v] of Object.entries(rawTel)) {
    if (!ALLOWED_TELEMETRY_KEYS.has(k)) {
      errors.push('unknown telemetry key "' + prefix + 'telemetry.' + k + '"');
    } else if (typeof v !== 'boolean') {
      errors.push(prefix + '"telemetry.' + k + '" must be a boolean');
    }
  }
}

/**
 * Returns true when value is a string containing at least one non-whitespace character.
 *
 * @param {unknown} item - Candidate array element.
 * @returns {boolean}
 */
function isNonEmptyString(item) {
  return typeof item === 'string' && Boolean(item.trim());
}

/**
 * Returns true when value is a finite JavaScript number.
 *
 * @param {unknown} value - Candidate numeric value.
 * @returns {value is number}
 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Returns true when value is a finite number within [min, max].
 *
 * @param {unknown} value - Candidate numeric value.
 * @param {number} min - Inclusive lower bound.
 * @param {number} max - Inclusive upper bound.
 * @returns {boolean}
 */
function isNumberInRange(value, min, max) {
  return isFiniteNumber(value) ? value >= min && value <= max : false;
}

/**
 * Returns true when value is an integer within [min, max].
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
 * Returns true when value is a normalized [x, y, w, h] box inside [0, 1] with positive width and height.
 *
 * @param {unknown} value - Candidate approx_box value.
 * @returns {boolean}
 */
function isValidNormalizedBox(value) {
  if (!Array.isArray(value) || value.length !== MASK_BOX_COORDINATE_COUNT || !value.every(isFiniteNumber)) {
    return false;
  }
  const [x, y, w, h] = value;
  return x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1;
}

/**
 * Returns true when `point` is a normalized `[x, y]` coordinate pair inside `[0, 1]`.
 *
 * @param {unknown} point - Candidate polygon vertex.
 * @returns {point is readonly [number, number]}
 */
function isValidNormalizedPoint(point) {
  if (!Array.isArray(point) || point.length !== MASK_POINT_COORDINATE_COUNT) {
    return false;
  }
  return isNumberInRange(point[0], 0, 1) && isNumberInRange(point[1], 0, 1);
}

/**
 * Computes the unsigned shoelace area of a closed polygon.
 *
 * @param {ReadonlyArray<readonly [number, number]>} points - Polygon vertices `[x, y]`.
 * @returns {number}
 */
function computePolygonArea(points) {
  let doubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    const next = points[(i + 1) % points.length];
    doubleArea += curr[0] * next[1] - next[0] * curr[1];
  }
  return Math.abs(doubleArea) / 2;
}

/**
 * Returns true when `value` is a non-degenerate polygon of `>= 3` normalized `[x, y]` pairs inside `[0, 1]`.
 *
 * @param {unknown} value - Candidate `polygon` value.
 * @returns {boolean}
 */
function isValidNormalizedPolygon(value) {
  if (!Array.isArray(value) || value.length < MASK_MIN_POLYGON_POINTS || !value.every(isValidNormalizedPoint)) {
    return false;
  }
  return computePolygonArea(value) > MASK_MIN_POLYGON_AREA;
}

/**
 * Validates one known `mask_tracking` property value against its schema type and bounds.
 *
 * @param {string} key - Known mask_tracking property name.
 * @param {unknown} val - Property value.
 * @param {{ prefix: string, errors: string[] }} ctx - Scope prefix and error collector.
 */
function validateMaskTrackingField(key, val, ctx) {
  const {prefix, errors} = ctx;
  if (key === 'enabled') {
    if (typeof val !== 'boolean') {
      errors.push(prefix + '"mask_tracking.enabled" must be a boolean');
    }
    return;
  }
  const enumRule = Object.hasOwn(MASK_TRACKING_ENUM_RULES, key) ? MASK_TRACKING_ENUM_RULES[key] : null;
  if (enumRule) {
    if (typeof val !== 'string' || !enumRule.values.has(val)) {
      errors.push(prefix + '"mask_tracking.' + key + '" must be one of ' + enumRule.label);
    }
    return;
  }
  const numRule = Object.hasOwn(MASK_TRACKING_NUMERIC_RULES, key) ? MASK_TRACKING_NUMERIC_RULES[key] : null;
  if (numRule) {
    const isZeroAllowed = Boolean(numRule.allowZero) && val === 0;
    const valid =
      isZeroAllowed ||
      (numRule.integer
        ? isIntegerInRange(val, numRule.min, numRule.max)
        : isNumberInRange(val, numRule.min, numRule.max));
    if (!valid) {
      const kind = numRule.integer ? 'an integer' : 'a finite number';
      const rangeLabel = numRule.allowZero
        ? '0 or ' + kind + ' between ' + numRule.min + ' and ' + numRule.max
        : kind + ' between ' + numRule.min + ' and ' + numRule.max;
      errors.push(prefix + '"mask_tracking.' + key + '" must be ' + rangeLabel);
    }
  }
}

/**
 * Validates optional top-level or per-camera `mask_tracking` mapping keys, enums, and numeric bounds.
 *
 * @param {unknown} rawTracking - Candidate mask_tracking value.
 * @param {string} prefix - Scope prefix ('' or 'cameras[i] ').
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateMaskTrackingOption(rawTracking, prefix, errors) {
  if (rawTracking === undefined) {
    return;
  }
  if (!isConfigRootMapping(rawTracking)) {
    errors.push(prefix + '"mask_tracking" must be a mapping');
    return;
  }
  const ctx = {prefix, errors};
  for (const [k, v] of Object.entries(rawTracking)) {
    if (!ALLOWED_MASK_TRACKING_KEYS.has(k)) {
      errors.push('unknown mask_tracking key "' + prefix + 'mask_tracking.' + k + '"');
    } else if (v !== undefined) {
      validateMaskTrackingField(k, v, ctx);
    }
  }
}

/**
 * Extracts a validated mask detector name from a raw mask_tracking mapping, or '' when absent or invalid.
 *
 * @param {unknown} rawTracking - Candidate mask_tracking mapping.
 * @returns {string}
 */
function readValidMaskDetector(rawTracking) {
  if (!isConfigRootMapping(rawTracking) || typeof rawTracking.detector !== 'string') {
    return '';
  }
  return SUPPORTED_MASK_DETECTORS.has(rawTracking.detector) ? rawTracking.detector : '';
}

/**
 * Validates enum options on one `privacy_masks[]` entry and returns any valid explicit `detector`.
 *
 * @param {Record<string, unknown>} mask - Privacy mask mapping.
 * @param {string} maskPrefix - Indexed path prefix (`cameras[i].privacy_masks[j]`).
 * @param {string[]} errors - Mutable validation error collector.
 * @returns {string}
 */
function validatePrivacyMaskEnums(mask, maskPrefix, errors) {
  let explicitDetector = '';
  if (mask.detector !== undefined) {
    if (typeof mask.detector !== 'string' || !SUPPORTED_MASK_DETECTORS.has(mask.detector)) {
      errors.push(maskPrefix + ' "detector" must be one of "static", "scene_shift", "onnx", "hybrid", or "http"');
    } else {
      explicitDetector = mask.detector;
    }
  }
  if (mask.search_scope !== undefined) {
    if (typeof mask.search_scope !== 'string' || !SUPPORTED_MASK_SEARCH_SCOPES.has(mask.search_scope)) {
      errors.push(maskPrefix + ' "search_scope" must be one of "full_frame" or "hint_region"');
    }
  }
  if (mask.cover !== undefined) {
    if (typeof mask.cover !== 'string' || !SUPPORTED_MASK_COVERS.has(mask.cover)) {
      errors.push(maskPrefix + ' "cover" must be one of "none", "black", "frost", or "pixelate"');
    }
  }
  if (mask.frigate_mask !== undefined) {
    if (typeof mask.frigate_mask !== 'string' || !SUPPORTED_MASK_FRIGATE_MODES.has(mask.frigate_mask)) {
      errors.push(maskPrefix + ' "frigate_mask" must be one of "none", "motion", "objects", or "both"');
    }
  }
  return explicitDetector;
}

/**
 * Validates numeric threshold, instance count, and padding options on one `privacy_masks[]` entry.
 *
 * @param {Record<string, unknown>} mask - Privacy mask mapping.
 * @param {string} maskPrefix - Indexed path prefix (`cameras[i].privacy_masks[j]`).
 * @param {string[]} errors - Mutable validation error collector.
 */
function validatePrivacyMaskNumerics(mask, maskPrefix, errors) {
  if (
    mask.min_confidence !== undefined &&
    !isNumberInRange(mask.min_confidence, MIN_MASK_CONFIDENCE, MAX_MASK_CONFIDENCE)
  ) {
    errors.push(
      maskPrefix +
        ' "min_confidence" must be a finite number between ' +
        MIN_MASK_CONFIDENCE +
        ' and ' +
        MAX_MASK_CONFIDENCE
    );
  }
  if (
    mask.max_instances !== undefined &&
    !isIntegerInRange(mask.max_instances, MIN_MASK_MAX_INSTANCES, MAX_MASK_MAX_INSTANCES)
  ) {
    errors.push(
      maskPrefix +
        ' "max_instances" must be an integer between ' +
        MIN_MASK_MAX_INSTANCES +
        ' and ' +
        MAX_MASK_MAX_INSTANCES
    );
  }
  if (mask.padding !== undefined && !isNumberInRange(mask.padding, MIN_MASK_PADDING, MAX_MASK_PADDING)) {
    errors.push(
      maskPrefix + ' "padding" must be a finite number between ' + MIN_MASK_PADDING + ' and ' + MAX_MASK_PADDING
    );
  }
  if (
    mask.frigate_bottom_pad !== undefined &&
    !isNumberInRange(mask.frigate_bottom_pad, MIN_MASK_FRIGATE_BOTTOM_PAD, MAX_MASK_FRIGATE_BOTTOM_PAD)
  ) {
    errors.push(
      maskPrefix +
        ' "frigate_bottom_pad" must be a finite number between ' +
        MIN_MASK_FRIGATE_BOTTOM_PAD +
        ' and ' +
        MAX_MASK_FRIGATE_BOTTOM_PAD
    );
  }
  if (
    mask.max_aspect_ratio_drift !== undefined &&
    !isNumberInRange(mask.max_aspect_ratio_drift, MIN_MASK_ASPECT_RATIO_DRIFT, MAX_MASK_ASPECT_RATIO_DRIFT)
  ) {
    errors.push(
      maskPrefix +
        ' "max_aspect_ratio_drift" must be a finite number between ' +
        MIN_MASK_ASPECT_RATIO_DRIFT +
        ' and ' +
        MAX_MASK_ASPECT_RATIO_DRIFT
    );
  }
  if (
    mask.max_area_ratio_drift !== undefined &&
    !isNumberInRange(mask.max_area_ratio_drift, MIN_MASK_AREA_RATIO_DRIFT, MAX_MASK_AREA_RATIO_DRIFT)
  ) {
    errors.push(
      maskPrefix +
        ' "max_area_ratio_drift" must be a finite number between ' +
        MIN_MASK_AREA_RATIO_DRIFT +
        ' and ' +
        MAX_MASK_AREA_RATIO_DRIFT
    );
  }
}

/**
 * Validates `approx_box` bounds and cross-field `region`, `detector`, and `search_scope` constraints.
 *
 * @param {Record<string, unknown>} mask - Privacy mask mapping.
 * @param {{ maskPrefix: string, isRegionTarget: boolean, effectiveDetector: string, errors: string[] }} ctx - Context.
 */
function validatePrivacyMaskConstraints(mask, ctx) {
  const {maskPrefix, isRegionTarget, effectiveDetector, errors} = ctx;
  const hasApproxBox = mask.approx_box !== undefined;
  const hasPolygon = mask.polygon !== undefined;
  if (hasApproxBox && !isValidNormalizedBox(mask.approx_box)) {
    errors.push(
      maskPrefix + ' "approx_box" must be a normalized [x, y, w, h] array inside [0, 1] with w > 0 and h > 0'
    );
  }
  if (hasPolygon && !isValidNormalizedPolygon(mask.polygon)) {
    errors.push(
      maskPrefix + ' "polygon" must be an array of at least 3 normalized [x, y] pairs inside [0, 1] with non-zero area'
    );
  }
  if (
    isRegionTarget &&
    (effectiveDetector === MASK_DETECTORS.ONNX ||
      effectiveDetector === MASK_DETECTORS.HYBRID ||
      effectiveDetector === MASK_DETECTORS.HTTP)
  ) {
    errors.push(
      maskPrefix + ' target "region" cannot use detector "' + effectiveDetector + '" (use "static" or "scene_shift")'
    );
  }
  if (!hasApproxBox && !hasPolygon) {
    if (isRegionTarget) {
      errors.push(maskPrefix + ' "approx_box" or "polygon" is required when target is "region"');
    } else if (effectiveDetector === MASK_DETECTORS.STATIC || effectiveDetector === MASK_DETECTORS.SCENE_SHIFT) {
      errors.push(maskPrefix + ' "approx_box" or "polygon" is required for detector "' + effectiveDetector + '"');
    } else if (mask.search_scope === MASK_SEARCH_SCOPES.HINT_REGION) {
      errors.push(maskPrefix + ' "approx_box" or "polygon" is required when search_scope is "hint_region"');
    }
  }
}

/**
 * Validates a single entry in a camera's `privacy_masks[]` list.
 *
 * @param {unknown} mask - Candidate privacy mask entry.
 * @param {{ maskPrefix: string, defaultDetector: string, seenIds: Set<string>, errors: string[] }} ctx - Context.
 */
function validateSinglePrivacyMask(mask, ctx) {
  const {maskPrefix, defaultDetector, seenIds, errors} = ctx;
  if (!isConfigRootMapping(mask)) {
    errors.push(maskPrefix + ' must be a mapping');
    return;
  }
  for (const k of Object.keys(mask)) {
    if (!ALLOWED_PRIVACY_MASK_KEYS.has(k)) {
      errors.push('unknown privacy_masks key "' + maskPrefix + '.' + k + '"');
    }
  }
  const rawId = typeof mask.id === 'string' ? mask.id.trim() : '';
  if (!rawId) {
    errors.push(maskPrefix + ' "id" must be a non-empty string');
  } else if (!SAFE_MASK_ID_REGEX.test(rawId)) {
    errors.push(maskPrefix + ' "id" contains unsafe characters: "' + rawId + '"');
  } else {
    const lowerId = rawId.toLowerCase();
    if (seenIds.has(lowerId)) {
      errors.push('duplicate privacy_masks id "' + rawId + '" at ' + maskPrefix);
    }
    seenIds.add(lowerId);
  }
  const rawTarget = typeof mask.target === 'string' ? mask.target.trim() : '';
  if (!rawTarget) {
    errors.push(maskPrefix + ' "target" must be a non-empty string');
  }
  const isRegionTarget = rawTarget.toLowerCase() === MASK_REGION_TARGET;
  const explicitDetector = validatePrivacyMaskEnums(mask, maskPrefix, errors);
  validatePrivacyMaskNumerics(mask, maskPrefix, errors);
  const inferredDetector = isRegionTarget ? MASK_DETECTORS.STATIC : MASK_DETECTORS.ONNX;
  const effectiveDetector = explicitDetector || defaultDetector || inferredDetector;
  validatePrivacyMaskConstraints(mask, {maskPrefix, isRegionTarget, effectiveDetector, errors});
}

/**
 * Validates per-camera `privacy_masks[]` lists and cross-field constraints in a single pass.
 *
 * @param {Record<string, unknown>} rawCfg - Candidate root configuration mapping.
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateCameraPrivacyMasks(rawCfg, errors) {
  if (!Array.isArray(rawCfg.cameras)) {
    return;
  }
  const rootDetector = readValidMaskDetector(rawCfg.mask_tracking);
  rawCfg.cameras.forEach((cam, idx) => {
    if (!isCameraConfigEntry(cam) || cam.privacy_masks === undefined) {
      return;
    }
    if (!Array.isArray(cam.privacy_masks)) {
      errors.push('cameras[' + idx + '] "privacy_masks" must be an array');
      return;
    }
    const defaultDetector = readValidMaskDetector(cam.mask_tracking) || rootDetector;
    /** @type {Set<string>} */
    const seenIds = new Set();
    cam.privacy_masks.forEach((mask, maskIdx) => {
      validateSinglePrivacyMask(mask, {
        maskPrefix: 'cameras[' + idx + '].privacy_masks[' + maskIdx + ']',
        defaultDetector,
        seenIds,
        errors,
      });
    });
  });
}

/**
 * Validates optional `power_mode` and `streaming_quality` profile values on a top-level or camera node.
 *
 * @param {Record<string, unknown>} node - Top-level or per-camera configuration mapping.
 * @param {string} prefix - Scope prefix ('' or 'cameras[i] ').
 * @param {string[]} errors - Mutable validation error collector.
 */
function validatePowerAndQualityOptions(node, prefix, errors) {
  if (node.power_mode !== undefined) {
    if (typeof node.power_mode !== 'string' || !SUPPORTED_POWER_MODES.has(node.power_mode)) {
      errors.push(prefix + '"power_mode" must be one of "keep", "battery", "surveillance", or "custom"');
    }
  }
  if (node.streaming_quality !== undefined) {
    const q = node.streaming_quality;
    const isNamedQuality = typeof q === 'string' && SUPPORTED_STREAMING_QUALITIES.has(q);
    const isCustomIntQuality =
      prefix !== '' &&
      typeof q === 'number' &&
      Number.isInteger(q) &&
      q >= MIN_STREAMING_QUALITY &&
      q <= MAX_STREAMING_QUALITY;
    if (!isNamedQuality && !isCustomIntQuality) {
      errors.push(
        prefix +
          '"streaming_quality" must be one of "keep", "auto", "low", "medium", "high", "ultra"' +
          (prefix !== '' ? ', or integer 0..10' : '')
      );
    }
  }
}

/**
 * Validates shared boolean, numeric, startup_snapshot, power_mode, streaming_quality, trigger_events, and telemetry.
 *
 * @param {Record<string, unknown>} node - Top-level or per-camera configuration mapping.
 * @param {string} prefix - Scope prefix ('' or 'cameras[i] ').
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateCommonOptionTypes(node, prefix, errors) {
  for (const [key, val] of Object.entries(node)) {
    if (val === undefined) {
      continue;
    }
    if (BOOLEAN_CONFIG_KEYS.has(key) && typeof val !== 'boolean') {
      errors.push(prefix + '"' + key + '" must be a boolean');
    } else if (INTEGER_CONFIG_KEYS.has(key) && !Number.isInteger(val)) {
      errors.push(prefix + '"' + key + '" must be an integer');
    } else if (FLOAT_CONFIG_KEYS.has(key) && (typeof val !== 'number' || !Number.isFinite(val))) {
      errors.push(prefix + '"' + key + '" must be a finite number');
    }
  }
  if (
    node.startup_snapshot !== undefined &&
    typeof node.startup_snapshot !== 'boolean' &&
    node.startup_snapshot !== 'always'
  ) {
    errors.push(prefix + '"startup_snapshot" must be a boolean or "always"');
  }
  validatePowerAndQualityOptions(node, prefix, errors);
  if (node.trigger_events !== undefined) {
    const validTriggers =
      Array.isArray(node.trigger_events) &&
      node.trigger_events.length > 0 &&
      node.trigger_events.every(isNonEmptyString);
    if (!validTriggers) {
      errors.push(prefix + '"trigger_events" must be a non-empty array of strings');
    }
  }
  validateTelemetryOption(node.telemetry, prefix, errors);
  validateMaskTrackingOption(node.mask_tracking, prefix, errors);
  validatePtzOption(node.ptz, prefix, errors);
}

/**
 * Validates per-camera safe identifier syntax and uniqueness across names and hardware serials.
 *
 * @param {unknown} cameras - Candidate rawCfg.cameras array.
 * @param {string[]} errors - Mutable validation error collector.
 */
function validateCameraIdentities(cameras, errors) {
  if (!Array.isArray(cameras)) {
    return;
  }
  /** @type {Set<string>} */
  const seenNames = new Set();
  /** @type {Set<string>} */
  const seenSerials = new Set();
  cameras.forEach((cam, idx) => {
    if (!isCameraConfigEntry(cam)) {
      return;
    }
    const {serial, name, explicitSerial} = CameraConfig.normalizeIdentity(cam);
    if (!cam.name && name && !Object.isFrozen(cam)) {
      cam.name = name;
    }
    if (name && !isSafeIdentityToken(name)) {
      errors.push('cameras[' + idx + '] "name" contains unsafe characters: "' + name + '"');
    }
    if (explicitSerial && !isSafeIdentityToken(explicitSerial)) {
      errors.push('cameras[' + idx + '] "serial" contains unsafe characters: "' + explicitSerial + '"');
    }
    if (cam.station_serial !== undefined) {
      const st = typeof cam.station_serial === 'string' ? cam.station_serial.trim() : '';
      if (!st || !isSafeIdentityToken(st)) {
        errors.push('cameras[' + idx + '] "station_serial" must be a safe non-empty string');
      }
    }
    if (name) {
      const lowerName = name.toLowerCase();
      if (seenNames.has(lowerName)) {
        errors.push('duplicate camera name "' + name + '" at cameras[' + idx + ']');
      }
      seenNames.add(lowerName);
    }
    const serialKey = (explicitSerial || (!hasDirectRtspUrl(cam) ? serial : '')).toLowerCase();
    if (serialKey) {
      if (seenSerials.has(serialKey)) {
        errors.push('duplicate camera serial "' + (explicitSerial || serial) + '" at cameras[' + idx + ']');
      }
      seenSerials.add(serialKey);
    }
    validateCommonOptionTypes(cam, 'cameras[' + idx + '] ', errors);
  });
}

/**
 * Validates a parsed YAML camera configuration object in one pass and throws a combined error
 * listing all missing, invalid, duplicate, or unknown keys at once.
 *
 * @param {unknown} rawCfg - Parsed YAML configuration object.
 * @returns {asserts rawCfg is Record<string, unknown>}
 */
function validateConfig(rawCfg) {
  if (!isConfigRootMapping(rawCfg)) {
    throw new Error('config.yaml: configuration must be a YAML mapping');
  }

  const {unknownTopKeys, unknownCameraKeys} = inspectConfigSchemaKeys(rawCfg);
  /** @type {string[]} */
  const errors = [];

  const hasValidCameras =
    Array.isArray(rawCfg.cameras) && rawCfg.cameras.length > 0 && rawCfg.cameras.every(hasValidCameraIdentity);

  if (!hasValidCameras) {
    errors.push('"cameras" must list at least one {"serial"}');
  }

  validateCommonOptionTypes(rawCfg, '', errors);
  if (rawCfg.ring_label !== undefined && (typeof rawCfg.ring_label !== 'string' || !rawCfg.ring_label.trim())) {
    errors.push('"ring_label" must be a non-empty string');
  }
  if (rawCfg.event_priorities !== undefined) {
    const ep = rawCfg.event_priorities;
    const validEp = isConfigRootMapping(ep) && Object.values(ep).every(isFiniteNumber);
    if (!validEp) {
      errors.push('"event_priorities" must map event names to finite numbers');
    }
  }
  validateCameraIdentities(rawCfg.cameras, errors);
  validateCameraRtspUrls(rawCfg.cameras, errors);
  validateCameraPrivacyMasks(rawCfg, errors);

  for (const k of unknownTopKeys) {
    errors.push('unknown key "' + k + '"');
  }
  for (const ck of unknownCameraKeys) {
    errors.push('unknown camera key "' + ck + '"');
  }

  if (errors.length > 0) {
    throw new Error('config.yaml: ' + errors.join('; '));
  }
}

/**
 * Reads, parses YAML, expands ${ENV_VAR} placeholders, and validates a config.yaml file from disk.
 *
 * @param {string} filePath - Path to config.yaml.
 * @param {Record<string, string|undefined>} [env=process.env] - Environment dictionary.
 * @returns {Record<string, unknown>}
 */
function loadConfigFile(filePath, env = process.env) {
  const parsedYaml = jsYaml.load(fs.readFileSync(filePath, 'utf8'));
  const expanded = expandConfigEnvVars(parsedYaml, env);
  validateConfig(expanded);
  return expanded;
}

/**
 * Loads and validates the configuration object from BRIDGE_CONFIG, /config/config.yaml, or
 * ./config.yaml. Falls back to an in-memory default test configuration only in Node test runs;
 * in production, logs a structured [ERROR] line and exits(1) when the config file is missing or invalid.
 *
 * @param {Record<string, string|undefined>} [env=process.env] - Environment dictionary.
 * @returns {Record<string, unknown>}
 */
function loadConfig(env = process.env) {
  clearReadyMarkerFile(env);
  initLogger(DEFAULT_LOG_LEVEL);
  const targetPath = resolveConfigFilePath(env);
  const hasConfigFile = Boolean(readEnvString(env, 'BRIDGE_CONFIG')) || fs.existsSync(targetPath);
  try {
    const runtimeEnv = resolveRuntimeEnv(env);
    initLogger(runtimeEnv.logLevel);
    resolveServiceEndpoints(env);
    if (hasConfigFile) {
      return loadConfigFile(targetPath, env);
    }
    const isTestEnv = Boolean(readEnvString(env, 'NODE_TEST_CONTEXT') || readEnvString(env, 'NODE_ENV') === 'test');
    if (isTestEnv) {
      /** @type {Record<string, unknown>} */
      const fallback = {
        cameras: [{serial: 'T8161T0000000000', mode: 'rtsp'}],
      };
      validateConfig(fallback);
      return fallback;
    }
    throw new Error('config.yaml: configuration file not found at ' + targetPath);
  } catch (err) {
    const msg = formatErrorMessage(err);
    log.error('bridge', 'startup configuration error: ' + msg);
    process.exit(1);
  }
}

module.exports = {
  isConfigRootMapping,
  isCameraConfigEntry,
  validateConfig,
  loadConfigFile,
  loadConfig,
};
