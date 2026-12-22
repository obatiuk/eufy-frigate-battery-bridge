// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Event priority scoring, card/sleep normalizers, mode-aware camera timer and Power Manager
 * resolvers, and ignored-option startup warnings.
 */
'use strict';

const {log} = require('../logger');
const {
  MS_PER_SECOND,
  CARD_THEMES,
  CARD_POSITIONS,
  CARD_POS_ALIAS_CENTER_TOP,
  CARD_POS_ALIAS_CENTER_BOTTOM,
  SLEEP_SCREENS,
  CAMERA_MODES,
  HWACCEL_MODES,
  TRIGGER_EVENT_ALIASES,
  DEFAULT_TRIGGER_EVENTS,
  DEFAULT_EVENT_PRIORITY,
  EVENT_PRIORITIES,
  MIN_LIVE_FPS,
  MAX_LIVE_FPS,
  DEFAULT_LIVE_FPS,
  MIN_IDLE_FPS,
  MAX_IDLE_FPS,
  DEFAULT_IDLE_FPS,
  MIN_CRITICAL_BAT_THRESHOLD_PCT,
  MAX_CRITICAL_BAT_THRESHOLD_PCT,
  DEFAULT_CRITICAL_BAT_THRESHOLD_PCT,
  MIN_LOW_BAT_THRESHOLD_PCT,
  MAX_LOW_BAT_THRESHOLD_PCT,
  DEFAULT_LOW_BAT_THRESHOLD_PCT,
  MIN_HOLD_SECS,
  MAX_HOLD_SECS,
  DEFAULT_HOLD_SECS,
  DEFAULT_BACKFILL_HOLD_SECS,
  SURVEILLANCE_HOLD_SECS,
  DEFAULT_END_EARLY,
  MIN_SESSION_MAX_SECS,
  MAX_SESSION_MAX_SECS,
  DEFAULT_MAX_SECS,
  DEFAULT_VIEW_MAX_SECS,
  DEFAULT_LINGER_SECS,
  MIN_EVENT_SECS,
  MAX_EVENT_SECS,
  MIN_EARLY_SLEEP_SECS,
  MAX_EARLY_SLEEP_SECS,
  DEFAULT_EARLY_SLEEP_SECS,
  MIN_OFFLINE_GRACE_SECS,
  MAX_OFFLINE_GRACE_SECS,
  DEFAULT_OFFLINE_GRACE_SECS,
  MIN_LOW_BAT_HOLD_SECS,
  MAX_LOW_BAT_HOLD_SECS,
  DEFAULT_LOW_BAT_HOLD_SECS,
  MIN_STREAMING_QUALITY,
  MAX_STREAMING_QUALITY,
  POWER_WORKING_MODES,
  POWER_MODES,
  STREAMING_QUALITIES,
  OPTIMAL_BATTERY_MAX_CLIP_SECS,
  MIN_RECORDING_CLIP_SECS,
  MAX_RECORDING_CLIP_SECS,
  MIN_RETRIGGER_INTERVAL_SECS,
  MAX_RETRIGGER_INTERVAL_SECS,
  DEFAULT_RETRIGGER_INTERVAL_SECS,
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
  DEFAULT_MASK_FALLBACK_DETECTOR,
  DEFAULT_MASK_COVER,
  DEFAULT_MASK_FRIGATE_MODE,
  DEFAULT_MASK_SEARCH_SCOPE,
  DEFAULT_MASK_DEBUG_OVERLAY,
  DEFAULT_MASK_DEBUG_COLOR,
  DEFAULT_MASK_IR_MODE,
  MIN_MASK_IR_CONFIDENCE_BOOST,
  MAX_MASK_IR_CONFIDENCE_BOOST,
  DEFAULT_MASK_IR_CONFIDENCE_BOOST,
  MIN_MASK_PROBE_INTERVAL_SECS,
  MAX_MASK_PROBE_INTERVAL_SECS,
  DEFAULT_MASK_PROBE_INTERVAL_SECS,
  MIN_MASK_SETTLE_SECS,
  MAX_MASK_SETTLE_SECS,
  DEFAULT_MASK_SETTLE_SECS,
  MIN_MASK_MISS_THRESHOLD,
  MAX_MASK_MISS_THRESHOLD,
  DEFAULT_MASK_MISS_THRESHOLD,
  MIN_MASK_WORKER_IDLE_UNLOAD_SECS,
  MAX_MASK_WORKER_IDLE_UNLOAD_SECS,
  DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS,
  MIN_MASK_CONFIDENCE,
  MAX_MASK_CONFIDENCE,
  DEFAULT_MASK_MIN_CONFIDENCE,
  MIN_MASK_MAX_INSTANCES,
  MAX_MASK_MAX_INSTANCES,
  DEFAULT_MASK_MAX_INSTANCES,
  MIN_MASK_PADDING,
  MAX_MASK_PADDING,
  DEFAULT_MASK_PADDING,
  MIN_MASK_FRIGATE_BOTTOM_PAD,
  MAX_MASK_FRIGATE_BOTTOM_PAD,
  DEFAULT_MASK_FRIGATE_BOTTOM_PAD,
  MIN_MASK_ASPECT_RATIO_DRIFT,
  MAX_MASK_ASPECT_RATIO_DRIFT,
  DEFAULT_MASK_MAX_ASPECT_RATIO_DRIFT,
  MIN_MASK_AREA_RATIO_DRIFT,
  MAX_MASK_AREA_RATIO_DRIFT,
  DEFAULT_MASK_MAX_AREA_RATIO_DRIFT,
  clampNum,
} = require('./constants');
const {hasDirectRtspUrl, CameraConfig} = require('./camera-config');
const {readEnvString} = require('./env');

const ASCII_WORD_CHAR_REGEX = /[a-z0-9]/;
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
/** @type {ReadonlyArray<import('./camera-config').PrivacyMaskConfig>} */
const EMPTY_PRIVACY_MASKS = Object.freeze([]);

/** @type {Record<string, unknown>} */
let activeRawCfg = {};
/** @type {Record<string, unknown>} */
let activeBuiltCfg = {};
/** @type {Set<string>|null} */
let activeTriggers = null;

/**
 * Binds the process-wide loaded raw config, built frozen config, and default trigger set
 * once `src/infra/config/index.js` initializes the singleton.
 *
 * @param {{
 *   rawCfg: Record<string, unknown>,
 *   builtCfg: Record<string, unknown>,
 *   triggers: Set<string>,
 * }} defaults - Active process configuration defaults.
 */
function bindActiveConfigDefaults(defaults) {
  activeRawCfg = defaults.rawCfg;
  activeBuiltCfg = defaults.builtCfg;
  activeTriggers = defaults.triggers;
}

/**
 * Returns the active loaded raw config, built frozen config, and default trigger set.
 *
 * @returns {Readonly<{
 *   rawCfg: Record<string, unknown>,
 *   builtCfg: Record<string, unknown>,
 *   triggers: Set<string>|null
 * }>}
 */
function getActiveConfigDefaults() {
  return Object.freeze({
    rawCfg: activeRawCfg,
    builtCfg: activeBuiltCfg,
    triggers: activeTriggers,
  });
}

/**
 * Sorts `[keyword, score]` entries by descending keyword length so more specific phrases match first.
 *
 * @param {[string, unknown]} a - First entry.
 * @param {[string, unknown]} b - Second entry.
 * @returns {number}
 */
function compareCustomPriorityEntriesByKeywordLength(a, b) {
  return b[0].length - a[0].length;
}

/**
 * Returns true if the entry value is a numeric priority score.
 *
 * @param {[string, unknown]} entry - Candidate `[keyword, score]` entry.
 * @returns {entry is [string, number]}
 */
function hasNumericPriorityScore(entry) {
  return typeof entry[1] === 'number' ? !Number.isNaN(entry[1]) : false;
}

/**
 * Finds the first offset where keyword starts on a non-alphanumeric boundary inside lowercase text.
 *
 * @param {string} text - Lowercased Eufy event description.
 * @param {string} keyword - Lowercased priority keyword.
 * @returns {number} Matching character offset, or -1 when absent.
 */
function findKeywordAtWordStart(text, keyword) {
  let idx = text.indexOf(keyword);
  while (idx !== -1) {
    if (idx === 0 || !ASCII_WORD_CHAR_REGEX.test(text[idx - 1])) {
      return idx;
    }
    idx = text.indexOf(keyword, idx + 1);
  }
  return -1;
}

/**
 * Returns true when keyword matches at a word-start boundary inside normalizedEvent (so `'ring'`
 * matches `'rings'` and `'doorbell ring'` without false-matching `'someone loitering'`).
 *
 * @param {string} normalizedEvent - Lowercased Eufy event description.
 * @param {string} keyword - Lowercased priority keyword.
 * @returns {boolean}
 */
function matchesEventKeyword(normalizedEvent, keyword) {
  return keyword ? findKeywordAtWordStart(normalizedEvent, keyword) !== -1 : false;
}

/**
 * Returns the priority boost for a Eufy trigger event name, honoring optional
 * event_priorities overrides from config.yaml before falling back to built-in tiers.
 *
 * @param {string} evName - Eufy event string.
 * @param {Record<string, unknown>|null} [customPriorities=null] - Optional custom {event: score} map.
 * @returns {number} Priority boost score.
 */
function getEventPriority(evName, customPriorities = null) {
  const normalized = String(evName || '').toLowerCase();
  const activeEventPrios =
    activeBuiltCfg && typeof activeBuiltCfg.event_priorities === 'object' && activeBuiltCfg.event_priorities !== null
      ? /** @type {Record<string, unknown>} */ (activeBuiltCfg.event_priorities)
      : null;
  const overrides = customPriorities !== null ? customPriorities : activeEventPrios;
  if (overrides && typeof overrides === 'object') {
    const customEntries = Object.entries(overrides)
      .filter(hasNumericPriorityScore)
      .sort(compareCustomPriorityEntriesByKeywordLength);
    for (const [keyword, score] of customEntries) {
      const token = String(keyword || '')
        .toLowerCase()
        .trim();
      if (matchesEventKeyword(normalized, token)) {
        return score;
      }
    }
  }
  for (const [keyword, score] of EVENT_PRIORITIES) {
    if (matchesEventKeyword(normalized, keyword)) {
      return score;
    }
  }
  return DEFAULT_EVENT_PRIORITY;
}

/**
 * Builds the normalized Set of Eufy event names that wake a camera.
 *
 * @param {string[]|undefined} rawEvents - Optional array of trigger event strings from config.yaml.
 * @returns {Set<string>} Normalized set of Eufy event names.
 */
function buildTriggerSet(rawEvents) {
  const sourceEvents = Array.isArray(rawEvents) && rawEvents.length > 0 ? rawEvents : DEFAULT_TRIGGER_EVENTS;
  const triggers = new Set();

  for (const item of sourceEvents) {
    const key = String(item).toLowerCase().trim();
    triggers.add(key);
    const expandedList = TRIGGER_EVENT_ALIASES[key];
    if (expandedList) {
      for (const expanded of expandedList) {
        triggers.add(expanded);
      }
    }
  }
  return triggers;
}

/**
 * Normalizes a card placement string into one of the 7 canonical `<vertical>-<horizontal>` positions.
 *
 * @param {unknown} rawPos - Raw card_position value from config.
 * @param {string} [scope='bridge'] - Log scope for warnings.
 * @returns {'center'|'top-left'|'top-center'|'top-right'|'bottom-left'|'bottom-center'|'bottom-right'}
 */
function normalizeCardPosition(rawPos, scope = 'bridge') {
  const token = String(rawPos || '')
    .toLowerCase()
    .trim();

  switch (token) {
    case '':
    case CARD_POSITIONS.BOTTOM_LEFT:
      return CARD_POSITIONS.BOTTOM_LEFT;
    case CARD_POSITIONS.TOP_LEFT:
      return CARD_POSITIONS.TOP_LEFT;
    case CARD_POSITIONS.TOP_CENTER:
    case CARD_POS_ALIAS_CENTER_TOP:
      return CARD_POSITIONS.TOP_CENTER;
    case CARD_POSITIONS.TOP_RIGHT:
      return CARD_POSITIONS.TOP_RIGHT;
    case CARD_POSITIONS.BOTTOM_CENTER:
    case CARD_POS_ALIAS_CENTER_BOTTOM:
      return CARD_POSITIONS.BOTTOM_CENTER;
    case CARD_POSITIONS.BOTTOM_RIGHT:
      return CARD_POSITIONS.BOTTOM_RIGHT;
    case CARD_POSITIONS.CENTER:
      return CARD_POSITIONS.CENTER;
    default:
      log.warn(scope, 'unknown card_position "' + rawPos + '", defaulting to "bottom-left"');
      return CARD_POSITIONS.BOTTOM_LEFT;
  }
}

/**
 * Normalizes a card_theme string into one of the supported themes.
 *
 * @param {unknown} rawTheme - Raw card_theme value from config.
 * @param {string} [scope='bridge'] - Log scope for warnings.
 * @returns {'glance'|'minimal'|'pebbles'|'hud'|'none'}
 */
function normalizeCardTheme(rawTheme, scope = 'bridge') {
  if (rawTheme === false) {
    return CARD_THEMES.NONE;
  }

  const token = String(rawTheme ?? CARD_THEMES.MINIMAL)
    .toLowerCase()
    .trim();

  switch (token) {
    case '':
    case CARD_THEMES.MINIMAL:
      return CARD_THEMES.MINIMAL;
    case CARD_THEMES.GLANCE:
      return CARD_THEMES.GLANCE;
    case CARD_THEMES.PEBBLES:
      return CARD_THEMES.PEBBLES;
    case CARD_THEMES.HUD:
      return CARD_THEMES.HUD;
    case CARD_THEMES.NONE:
      return CARD_THEMES.NONE;
    default:
      log.warn(scope, 'unknown card_theme "' + rawTheme + '", defaulting to "minimal"');
      return CARD_THEMES.MINIMAL;
  }
}

/**
 * Normalizes the sleep_screen backdrop setting ('snapshot', 'slate', or 'black').
 *
 * @param {unknown} rawScreen - Raw sleep_screen value from config.
 * @param {string} [scope='bridge'] - Log scope for warnings.
 * @returns {'snapshot'|'slate'|'black'}
 */
function normalizeSleepScreen(rawScreen, scope = 'bridge') {
  if (rawScreen === undefined || rawScreen === null || rawScreen === '') {
    return SLEEP_SCREENS.SNAPSHOT;
  }
  if (rawScreen === false) {
    return SLEEP_SCREENS.BLACK;
  }

  const token = String(rawScreen).toLowerCase().trim();
  switch (token) {
    case SLEEP_SCREENS.SNAPSHOT:
      return SLEEP_SCREENS.SNAPSHOT;
    case SLEEP_SCREENS.SLATE:
      return SLEEP_SCREENS.SLATE;
    case SLEEP_SCREENS.BLACK:
      return SLEEP_SCREENS.BLACK;
    default:
      log.warn(scope, 'unknown sleep_screen "' + rawScreen + '", defaulting to "snapshot"');
      return SLEEP_SCREENS.SNAPSHOT;
  }
}

/**
 * Resolves low_battery_threshold and critical_battery_threshold with defensive non-contradiction
 * clamping (0 < criticalBatThreshold < lowBatThreshold <= 99).
 *
 * @param {Record<string, unknown>} [rawCfg=activeRawCfg] - Raw configuration object (global or camera).
 * @param {{ lowFallback?: number, critFallback?: number }} [fallbacks={}] - Default fallback percentages.
 * @param {string} [scope='bridge'] - Logger scope name.
 * @returns {Readonly<{ lowBatThreshold: number, criticalBatThreshold: number }>}
 */
function resolveBatteryThresholds(rawCfg = activeRawCfg, fallbacks = {}, scope = 'bridge') {
  const lowFallback = fallbacks.lowFallback ?? DEFAULT_LOW_BAT_THRESHOLD_PCT;
  const critFallback = fallbacks.critFallback ?? DEFAULT_CRITICAL_BAT_THRESHOLD_PCT;
  const lowBatThreshold = clampNum(
    rawCfg.low_battery_threshold,
    MIN_LOW_BAT_THRESHOLD_PCT,
    MAX_LOW_BAT_THRESHOLD_PCT,
    lowFallback
  );
  const rawCritical = clampNum(
    rawCfg.critical_battery_threshold,
    MIN_CRITICAL_BAT_THRESHOLD_PCT,
    MAX_CRITICAL_BAT_THRESHOLD_PCT,
    critFallback
  );
  if (rawCritical >= lowBatThreshold) {
    const clampedCritical = lowBatThreshold - 1;
    if (rawCfg.critical_battery_threshold !== undefined || rawCfg.low_battery_threshold !== undefined) {
      log.warn(
        scope,
        'critical_battery_threshold (' +
          rawCritical +
          '%) must be lower than low_battery_threshold (' +
          lowBatThreshold +
          '%), clamping critical_battery_threshold to ' +
          clampedCritical +
          '%'
      );
    }
  }
  return Object.freeze({
    lowBatThreshold,
    criticalBatThreshold: Math.min(rawCritical, lowBatThreshold - 1),
  });
}

/**
 * Resolves live_fps and idle_fps with defensive non-contradiction clamping (idleFps <= liveFps).
 *
 * @param {Record<string, unknown>} [rawCfg=activeRawCfg] - Raw configuration object.
 * @returns {{ liveFps: number, idleFps: number }}
 */
function resolveFrameRates(rawCfg = activeRawCfg) {
  const liveFps = clampNum(rawCfg.live_fps, MIN_LIVE_FPS, MAX_LIVE_FPS, DEFAULT_LIVE_FPS);
  const rawIdleFps = clampNum(rawCfg.idle_fps, MIN_IDLE_FPS, MAX_IDLE_FPS, DEFAULT_IDLE_FPS);
  if (rawIdleFps > liveFps) {
    log.warn(
      'bridge',
      'idle_fps (' + rawIdleFps + ') exceeds live_fps (' + liveFps + '), clamping idle_fps to ' + liveFps
    );
  }
  return Object.freeze({liveFps, idleFps: Math.min(liveFps, rawIdleFps)});
}

/**
 * Resolves a boolean flag from a telemetry config block (boolean or object).
 *
 * @param {unknown} block - Telemetry config block.
 * @param {boolean} fallback - Default value when undefined.
 * @returns {boolean}
 */
function isTelemetryBlockEnabled(block, fallback) {
  if (block === undefined) {
    return fallback;
  }
  if (typeof block === 'boolean') {
    return block;
  }
  return block !== null && typeof block === 'object'
    ? /** @type {Record<string, unknown>} */ (block).enabled !== false
    : true;
}

/**
 * Resolves the effective telemetry configuration for a camera by merging global cfg.telemetry
 * settings with any per-camera camConfig.telemetry overrides.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Camera configuration entry.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global configuration object.
 * @returns {Readonly<import('./camera-config').TelemetryVisibilityConfig & Record<string, boolean>>}
 */
function resolveTelemetryConfig(camConfig = {}, baseCfg = activeRawCfg) {
  const rec = /** @type {Record<string, unknown>} */ (camConfig);
  if (rec && rec.telemetryConfig && typeof rec.telemetryConfig === 'object' && Object.isFrozen(rec.telemetryConfig)) {
    return /** @type {Readonly<import('./camera-config').TelemetryVisibilityConfig & Record<string, boolean>>} */ (
      rec.telemetryConfig
    );
  }
  const caps =
    rec && rec.capabilities && typeof rec.capabilities === 'object'
      ? /** @type {Record<string, unknown>} */ (rec.capabilities)
      : null;
  const telUnsupported = Boolean(caps && !caps.supportsTelemetry) || hasDirectRtspUrl(rec);
  if (telUnsupported) {
    return Object.freeze({
      enabled: false,
      battery: false,
      powerSource: false,
      wifi: false,
      rssi: false,
      temperature: false,
      lastSeen: false,
    });
  }
  const globalCfg = baseCfg.telemetry;
  const camCfg = rec.telemetry;

  const globalEnabled = isTelemetryBlockEnabled(globalCfg, true);
  const camEnabled = isTelemetryBlockEnabled(camCfg, globalEnabled);

  const camTelObj = camCfg && typeof camCfg === 'object' ? /** @type {Record<string, unknown>} */ (camCfg) : null;
  const globalTelObj =
    globalCfg && typeof globalCfg === 'object' ? /** @type {Record<string, unknown>} */ (globalCfg) : null;
  const pickOption = (/** @type {string} */ key, defaultVal = true) =>
    camTelObj && key in camTelObj
      ? Boolean(camTelObj[key])
      : globalTelObj && key in globalTelObj
        ? Boolean(globalTelObj[key])
        : defaultVal;

  return Object.freeze({
    enabled: camEnabled,
    battery: camEnabled && pickOption('battery', true),
    powerSource: camEnabled && pickOption('power_source', true),
    wifi: camEnabled && pickOption('wifi', true),
    rssi: camEnabled && pickOption('rssi', true),
    temperature: camEnabled && pickOption('temperature', false),
    lastSeen: camEnabled && pickOption('last_seen', false),
  });
}

/**
 * Resolves the effective status card theme, position, and sleeping screen backdrop for a camera.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Camera configuration entry.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global configuration object.
 * @returns {import('./camera-config').CardResolvedConfig}
 */
function resolveCardConfig(camConfig = {}, baseCfg = activeRawCfg) {
  const rec = /** @type {Record<string, unknown>} */ (camConfig);
  if (rec && rec.cardConfig && typeof rec.cardConfig === 'object' && Object.isFrozen(rec.cardConfig)) {
    return /** @type {import('./camera-config').CardResolvedConfig} */ (rec.cardConfig);
  }
  const scope = CameraConfig.resolveScopeName(rec);
  const rawTheme = rec.card_theme ?? baseCfg.card_theme ?? CARD_THEMES.MINIMAL;
  const rawPos = rec.card_position ?? baseCfg.card_position ?? CARD_POSITIONS.BOTTOM_LEFT;
  const rawScreen = rec.sleep_screen ?? baseCfg.sleep_screen ?? SLEEP_SCREENS.SNAPSHOT;

  const position = normalizeCardPosition(rawPos, scope);
  const theme = normalizeCardTheme(rawTheme, scope);
  const sleepScreen = normalizeSleepScreen(rawScreen, scope);

  return Object.freeze({theme, position, sleepScreen});
}

/**
 * Returns true when value is a non-null, non-array plain mapping object.
 *
 * @param {unknown} value - Candidate mapping value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainMapping(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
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
 * Returns true when value is an already-resolved, frozen mask-tracking configuration object.
 *
 * @param {unknown} value - Candidate mask_tracking object.
 * @returns {value is import('./camera-config').RootMaskTrackingConfig}
 */
function isResolvedMaskTrackingObject(value) {
  return isPlainMapping(value) && Object.isFrozen(value) ? typeof value.probeIntervalMs === 'number' : false;
}

/**
 * Normalizes a string enum value against an allowed Set, falling back when omitted or unrecognized.
 *
 * @template {string} T
 * @param {unknown} rawVal - Candidate enum value.
 * @param {Set<string>} allowed - Set of canonical enum strings.
 * @param {T} fallback - Canonical fallback value.
 * @returns {T}
 */
function normalizeMaskEnum(rawVal, allowed, fallback) {
  if (typeof rawVal !== 'string') {
    return fallback;
  }
  const token = rawVal.trim().toLowerCase();
  return allowed.has(token) ? /** @type {T} */ (token) : fallback;
}

/**
 * Normalizes an optional Layer 1 or Layer 2 mask detector string, falling back when omitted or unrecognized.
 *
 * @param {unknown} rawVal - Candidate detector string.
 * @param {'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null} fallback - Fallback detector or null.
 * @returns {'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null}
 */
function normalizeMaskDetector(rawVal, fallback) {
  if (typeof rawVal !== 'string') {
    return fallback;
  }
  const token = rawVal.trim().toLowerCase();
  return SUPPORTED_MASK_DETECTORS.has(token)
    ? /** @type {'static'|'scene_shift'|'onnx'|'hybrid'|'http'} */ (token)
    : fallback;
}

/**
 * Normalizes and freezes an optional [x, y, w, h] box inside [0, 1] without mutating the input array.
 *
 * @param {unknown} rawBox - Candidate approx_box value.
 * @returns {readonly [number, number, number, number]|null}
 */
function normalizeApproxBox(rawBox) {
  if (!Array.isArray(rawBox) || rawBox.length !== MASK_BOX_COORDINATE_COUNT || !rawBox.every(isFiniteNumber)) {
    return null;
  }
  const [rawX, rawY, rawW, rawH] = rawBox;
  const x = Math.min(1, Math.max(0, rawX));
  const y = Math.min(1, Math.max(0, rawY));
  const w = Math.min(1 - x, Math.max(0, rawW));
  const h = Math.min(1 - y, Math.max(0, rawH));
  if (w <= 0 || h <= 0) {
    return null;
  }
  return Object.freeze([x, y, w, h]);
}

/**
 * Computes the unsigned shoelace area of a closed normalized polygon.
 *
 * @param {ReadonlyArray<readonly [number, number]>} points - Normalized polygon vertices.
 * @returns {number}
 */
function computeNormalizedPolygonArea(points) {
  let doubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    const next = points[(i + 1) % points.length];
    doubleArea += curr[0] * next[1] - next[0] * curr[1];
  }
  return Math.abs(doubleArea) / 2;
}

/**
 * Normalizes and deeply freezes an optional `polygon` array of `>= 3` normalized `[x, y]` vertices,
 * returning `null` when absent or degenerate.
 *
 * @param {unknown} rawPoly - Candidate polygon array.
 * @returns {import('./camera-config').NormalizedPolygon|null}
 */
function normalizePolygon(rawPoly) {
  if (!Array.isArray(rawPoly) || rawPoly.length < MASK_MIN_POLYGON_POINTS) {
    return null;
  }
  /** @type {Array<readonly [number, number]>} */
  const points = [];
  for (const rawPt of rawPoly) {
    if (!Array.isArray(rawPt) || rawPt.length !== MASK_POINT_COORDINATE_COUNT) {
      return null;
    }
    const rx = rawPt[0];
    const ry = rawPt[1];
    if (typeof rx !== 'number' || !Number.isFinite(rx) || typeof ry !== 'number' || !Number.isFinite(ry)) {
      return null;
    }
    const x = Math.min(1, Math.max(0, rx));
    const y = Math.min(1, Math.max(0, ry));
    points.push(Object.freeze([x, y]));
  }
  if (computeNormalizedPolygonArea(points) <= MASK_MIN_POLYGON_AREA) {
    return null;
  }
  return Object.freeze(points);
}

/**
 * Derives the frozen enclosing `[x, y, w, h]` bounding box of a normalized polygon.
 *
 * @param {import('./camera-config').NormalizedPolygon} polygon - Valid normalized polygon.
 * @returns {readonly [number, number, number, number]|null}
 */
function computePolygonBoundingBox(polygon) {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const pt of polygon) {
    minX = Math.min(minX, pt[0]);
    minY = Math.min(minY, pt[1]);
    maxX = Math.max(maxX, pt[0]);
    maxY = Math.max(maxY, pt[1]);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return w > 0 && h > 0 ? Object.freeze([minX, minY, w, h]) : null;
}

/** @type {Omit<import('./camera-config').RootMaskTrackingConfig, 'enabled'>} */
const DEFAULT_MASK_TRACKING_BASE = Object.freeze({
  detector: /** @type {'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null} */ (null),
  fallbackDetector: /** @type {'none'|'onnx'|'scene_shift'} */ (DEFAULT_MASK_FALLBACK_DETECTOR),
  probeIntervalMs: DEFAULT_MASK_PROBE_INTERVAL_SECS * MS_PER_SECOND,
  settleMs: DEFAULT_MASK_SETTLE_SECS * MS_PER_SECOND,
  missThreshold: DEFAULT_MASK_MISS_THRESHOLD,
  workerIdleUnloadMs: DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS * MS_PER_SECOND,
  debugOverlay: /** @type {'off'|'outline'|'grid'|'full'} */ (DEFAULT_MASK_DEBUG_OVERLAY),
  debugColor: /** @type {'yellow'|'magenta'|'cyan'} */ (DEFAULT_MASK_DEBUG_COLOR),
  irMode: /** @type {'off'|'boost'|'scene_shift'|'hold'} */ (DEFAULT_MASK_IR_MODE),
  irConfidenceBoost: DEFAULT_MASK_IR_CONFIDENCE_BOOST,
});

/**
 * Clamps an optional seconds value into `[min, max]` and converts to rounded milliseconds,
 * optionally preserving explicit numeric `0` when `bounds[2]` is `true`.
 *
 * @param {unknown} rawVal - Optional raw seconds config value.
 * @param {readonly [number, number] | readonly [number, number, boolean]} bounds - `[min, max, allowZero?]` bounds.
 * @param {number} fallbackMs - Inherited fallback duration in milliseconds.
 * @returns {number}
 */
function clampOptionalSecsToMs(rawVal, bounds, fallbackMs) {
  if (bounds[2] && (rawVal === 0 || (typeof rawVal === 'string' && rawVal.trim() !== '' && Number(rawVal) === 0))) {
    return 0;
  }
  return rawVal !== undefined
    ? Math.round(clampNum(rawVal, bounds[0], bounds[1], fallbackMs / MS_PER_SECOND) * MS_PER_SECOND)
    : fallbackMs;
}

/**
 * Resolves shared `mask_tracking` fields from `raw` falling back to `base`.
 *
 * @param {Record<string, unknown>} raw - Raw mask_tracking mapping.
 * @param {typeof DEFAULT_MASK_TRACKING_BASE} base - Inherited base values.
 * @returns {typeof DEFAULT_MASK_TRACKING_BASE}
 */
function resolveMaskTrackingFields(raw, base) {
  return {
    detector: normalizeMaskDetector(raw.detector, base.detector),
    fallbackDetector: normalizeMaskEnum(
      raw.fallback_detector,
      SUPPORTED_MASK_FALLBACK_DETECTORS,
      base.fallbackDetector
    ),
    probeIntervalMs: clampOptionalSecsToMs(
      raw.probe_interval_secs,
      [MIN_MASK_PROBE_INTERVAL_SECS, MAX_MASK_PROBE_INTERVAL_SECS, true],
      base.probeIntervalMs
    ),
    settleMs: clampOptionalSecsToMs(raw.settle_secs, [MIN_MASK_SETTLE_SECS, MAX_MASK_SETTLE_SECS], base.settleMs),
    missThreshold:
      raw.miss_threshold !== undefined
        ? Math.round(clampNum(raw.miss_threshold, MIN_MASK_MISS_THRESHOLD, MAX_MASK_MISS_THRESHOLD, base.missThreshold))
        : base.missThreshold,
    workerIdleUnloadMs:
      raw.worker_idle_unload_secs !== undefined
        ? Math.round(
            clampNum(
              raw.worker_idle_unload_secs,
              MIN_MASK_WORKER_IDLE_UNLOAD_SECS,
              MAX_MASK_WORKER_IDLE_UNLOAD_SECS,
              base.workerIdleUnloadMs / MS_PER_SECOND
            )
          ) * MS_PER_SECOND
        : base.workerIdleUnloadMs,
    debugOverlay: normalizeMaskEnum(raw.debug_overlay, SUPPORTED_MASK_DEBUG_OVERLAYS, base.debugOverlay),
    debugColor: normalizeMaskEnum(raw.debug_color, SUPPORTED_MASK_DEBUG_COLORS, base.debugColor),
    irMode: normalizeMaskEnum(raw.ir_mode, SUPPORTED_MASK_IR_MODES, base.irMode),
    irConfidenceBoost:
      raw.ir_confidence_boost !== undefined
        ? clampNum(
            raw.ir_confidence_boost,
            MIN_MASK_IR_CONFIDENCE_BOOST,
            MAX_MASK_IR_CONFIDENCE_BOOST,
            base.irConfidenceBoost
          )
        : base.irConfidenceBoost,
  };
}

/**
 * Resolves frozen top-level `mask_tracking` defaults (`enabled: null` means auto-enable per camera
 * whenever `privacy_masks` is non-empty; `detector: null` means infer per mask from `target`).
 *
 * @param {Record<string, unknown>} [rawCfg=activeRawCfg] - Raw or built root configuration object.
 * @returns {import('./camera-config').RootMaskTrackingConfig}
 */
function resolveRootMaskTrackingConfig(rawCfg = activeRawCfg) {
  const rec = isPlainMapping(rawCfg) ? rawCfg : {};
  if (isResolvedMaskTrackingObject(rec.mask_tracking)) {
    return rec.mask_tracking;
  }
  const raw = isPlainMapping(rec.mask_tracking) ? rec.mask_tracking : {};
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : null;
  return Object.freeze({enabled, ...resolveMaskTrackingFields(raw, DEFAULT_MASK_TRACKING_BASE)});
}

/**
 * Resolves the frozen per-camera `mask_tracking` configuration by merging root defaults with per-camera
 * overrides and auto-enabling whenever `privacy_masks` is non-empty unless disabled via `enabled: false`.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Camera configuration entry.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global raw or built configuration object.
 * @returns {import('./camera-config').MaskTrackingConfig}
 */
function resolveMaskTrackingConfig(camConfig = {}, baseCfg = activeRawCfg) {
  const rec = isPlainMapping(camConfig) ? camConfig : {};
  if (isResolvedMaskTrackingObject(rec.maskTracking)) {
    return /** @type {import('./camera-config').MaskTrackingConfig} */ (rec.maskTracking);
  }
  const root = resolveRootMaskTrackingConfig(baseCfg);
  const camRaw = isPlainMapping(rec.mask_tracking) ? rec.mask_tracking : {};
  const hasMasks =
    (Array.isArray(rec.privacy_masks) && rec.privacy_masks.length > 0) ||
    (Array.isArray(rec.privacyMasks) && rec.privacyMasks.length > 0);
  const enabled = typeof camRaw.enabled === 'boolean' ? camRaw.enabled : hasMasks && root.enabled !== false;
  return Object.freeze({enabled, ...resolveMaskTrackingFields(camRaw, root)});
}

/**
 * Resolves and freezes a single `privacy_masks[]` entry with target-inferred detector, defaults,
 * clamped numeric parameters, and frozen normalized `approxBox`.
 *
 * @param {Record<string, unknown>} rawMask - Raw privacy mask mapping.
 * @param {'static'|'scene_shift'|'onnx'|'hybrid'|'http'|null} defaultDetector - Inherited detector default or null.
 * @returns {import('./camera-config').PrivacyMaskConfig}
 */
function resolveSinglePrivacyMask(rawMask, defaultDetector) {
  const id = String(rawMask.id || '').trim();
  const target = String(rawMask.target || '')
    .trim()
    .toLowerCase();
  const isRegionTarget = target === MASK_REGION_TARGET;
  const inferredDetector = /** @type {'static'|'scene_shift'|'onnx'|'hybrid'|'http'} */ (
    isRegionTarget ? MASK_DETECTORS.STATIC : MASK_DETECTORS.ONNX
  );
  const explicitDetector = normalizeMaskDetector(rawMask.detector, null);
  const candidateDetector = explicitDetector || defaultDetector || inferredDetector;
  const detector =
    isRegionTarget &&
    (candidateDetector === MASK_DETECTORS.ONNX ||
      candidateDetector === MASK_DETECTORS.HYBRID ||
      candidateDetector === MASK_DETECTORS.HTTP)
      ? /** @type {'static'} */ (MASK_DETECTORS.STATIC)
      : candidateDetector;
  const polygon = normalizePolygon(rawMask.polygon);
  const explicitApproxBox = normalizeApproxBox(rawMask.approx_box);
  const approxBox = explicitApproxBox || (polygon ? computePolygonBoundingBox(polygon) : null);
  const rawScope = normalizeMaskEnum(
    rawMask.search_scope,
    SUPPORTED_MASK_SEARCH_SCOPES,
    /** @type {'full_frame'|'hint_region'} */ (DEFAULT_MASK_SEARCH_SCOPE)
  );
  const searchScope =
    rawScope === MASK_SEARCH_SCOPES.HINT_REGION && approxBox === null
      ? /** @type {'full_frame'} */ (DEFAULT_MASK_SEARCH_SCOPE)
      : rawScope;
  const minConfidence = clampNum(
    rawMask.min_confidence,
    MIN_MASK_CONFIDENCE,
    MAX_MASK_CONFIDENCE,
    DEFAULT_MASK_MIN_CONFIDENCE
  );
  const maxInstances = Math.round(
    clampNum(rawMask.max_instances, MIN_MASK_MAX_INSTANCES, MAX_MASK_MAX_INSTANCES, DEFAULT_MASK_MAX_INSTANCES)
  );
  const cover = normalizeMaskEnum(
    rawMask.cover,
    SUPPORTED_MASK_COVERS,
    /** @type {'none'|'black'|'frost'|'pixelate'} */ (DEFAULT_MASK_COVER)
  );
  const frigateMask = normalizeMaskEnum(
    rawMask.frigate_mask,
    SUPPORTED_MASK_FRIGATE_MODES,
    /** @type {'none'|'motion'|'objects'|'both'} */ (DEFAULT_MASK_FRIGATE_MODE)
  );
  const padding = clampNum(rawMask.padding, MIN_MASK_PADDING, MAX_MASK_PADDING, DEFAULT_MASK_PADDING);
  const frigateBottomPad = clampNum(
    rawMask.frigate_bottom_pad,
    MIN_MASK_FRIGATE_BOTTOM_PAD,
    MAX_MASK_FRIGATE_BOTTOM_PAD,
    DEFAULT_MASK_FRIGATE_BOTTOM_PAD
  );
  const maxAspectRatioDrift = clampNum(
    rawMask.max_aspect_ratio_drift,
    MIN_MASK_ASPECT_RATIO_DRIFT,
    MAX_MASK_ASPECT_RATIO_DRIFT,
    DEFAULT_MASK_MAX_ASPECT_RATIO_DRIFT
  );
  const maxAreaRatioDrift = clampNum(
    rawMask.max_area_ratio_drift,
    MIN_MASK_AREA_RATIO_DRIFT,
    MAX_MASK_AREA_RATIO_DRIFT,
    DEFAULT_MASK_MAX_AREA_RATIO_DRIFT
  );
  return Object.freeze({
    id,
    target,
    detector,
    approxBox,
    polygon,
    searchScope,
    minConfidence,
    maxInstances,
    cover,
    frigateMask,
    padding,
    frigateBottomPad,
    maxAspectRatioDrift,
    maxAreaRatioDrift,
  });
}

/**
 * Resolves and freezes a camera's `privacy_masks[]` entries, inferring per-mask detectors from
 * `mask.detector -> camera mask_tracking.detector -> root mask_tracking.detector -> target`.
 *
 * @param {CameraConfig|Record<string, unknown>} [camConfig={}] - Camera configuration entry.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global raw or built configuration object.
 * @returns {ReadonlyArray<import('./camera-config').PrivacyMaskConfig>}
 */
function resolvePrivacyMasksConfig(camConfig = {}, baseCfg = activeRawCfg) {
  const rec = isPlainMapping(camConfig) ? camConfig : {};
  if (Array.isArray(rec.privacyMasks) && Object.isFrozen(rec.privacyMasks)) {
    return /** @type {ReadonlyArray<import('./camera-config').PrivacyMaskConfig>} */ (rec.privacyMasks);
  }
  if (!Array.isArray(rec.privacy_masks) || rec.privacy_masks.length === 0) {
    return EMPTY_PRIVACY_MASKS;
  }
  const root = resolveRootMaskTrackingConfig(baseCfg);
  const camTracking = isResolvedMaskTrackingObject(rec.maskTracking)
    ? rec.maskTracking
    : isPlainMapping(rec.mask_tracking)
      ? rec.mask_tracking
      : null;
  const defaultDetector = normalizeMaskDetector(camTracking ? camTracking.detector : undefined, root.detector);
  /** @type {import('./camera-config').PrivacyMaskConfig[]} */
  const resolved = [];
  for (const entry of rec.privacy_masks) {
    if (isPlainMapping(entry)) {
      resolved.push(resolveSinglePrivacyMask(entry, defaultDetector));
    }
  }
  return resolved.length > 0 ? Object.freeze(resolved) : EMPTY_PRIVACY_MASKS;
}

/**
 * Resolves the normalized Set of Eufy trigger events that wake a specific camera,
 * falling back to the global TRIGGERS set when per-camera trigger_events is omitted.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Individual camera configuration object from cfg.cameras.
 * @param {Set<string>} [globalTriggers] - Fallback global trigger set.
 * @returns {Set<string>}
 */
function resolveCameraTriggers(camConfig = {}, globalTriggers = activeTriggers || buildTriggerSet(undefined)) {
  if (camConfig && camConfig.triggers instanceof Set) {
    return camConfig.triggers;
  }
  if (Array.isArray(camConfig.trigger_events) && camConfig.trigger_events.length > 0) {
    return buildTriggerSet(camConfig.trigger_events);
  }
  return globalTriggers;
}

/**
 * Resolves whether `trigger_events` was explicitly specified (per-camera or globally) and the normalized
 * unexpanded trigger token set so alias expansion (such as `person`) can be distinguished from explicit sub-types.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Individual camera configuration object.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global configuration object.
 * @returns {{ hasExplicitTriggers: boolean, rawTriggers: Set<string> }}
 */
function resolveExplicitTriggerMetadata(camConfig = {}, baseCfg = activeRawCfg) {
  if (camConfig && camConfig.rawTriggers instanceof Set) {
    return {hasExplicitTriggers: Boolean(camConfig.hasExplicitTriggers), rawTriggers: camConfig.rawTriggers};
  }
  const camList =
    Array.isArray(camConfig.trigger_events) && camConfig.trigger_events.length > 0 ? camConfig.trigger_events : null;
  const globalList =
    Array.isArray(baseCfg.trigger_events) && baseCfg.trigger_events.length > 0
      ? baseCfg.trigger_events
      : Array.isArray(activeRawCfg.trigger_events) && activeRawCfg.trigger_events.length > 0
        ? activeRawCfg.trigger_events
        : null;
  const chosen = camList || globalList;
  if (!chosen) {
    return {hasExplicitTriggers: false, rawTriggers: new Set()};
  }
  const rawTriggers = new Set();
  for (const item of chosen) {
    rawTriggers.add(String(item).toLowerCase().trim());
  }
  return {hasExplicitTriggers: true, rawTriggers};
}

/**
 * Resolves the normalized streaming mode ('auto', 'rtsp', 'p2p', 'backfill', or 'custom') for a camera,
 * resolving omitted or 'auto' mode to 'rtsp' when direct rtsp_url is configured.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Individual camera configuration object from cfg.cameras.
 * @returns {'auto'|'rtsp'|'p2p'|'backfill'|'custom'}
 */
function resolveCameraMode(camConfig = {}) {
  const scope = CameraConfig.resolveScopeName(camConfig);
  const isDirect = hasDirectRtspUrl(camConfig);
  if (camConfig.mode === undefined || camConfig.mode === null || camConfig.mode === '') {
    return isDirect ? CAMERA_MODES.RTSP : CAMERA_MODES.AUTO;
  }
  const token = String(camConfig.mode).toLowerCase().trim();
  switch (token) {
    case CAMERA_MODES.AUTO:
      return isDirect ? CAMERA_MODES.RTSP : CAMERA_MODES.AUTO;
    case CAMERA_MODES.RTSP:
      return CAMERA_MODES.RTSP;
    case CAMERA_MODES.P2P:
      return CAMERA_MODES.P2P;
    case CAMERA_MODES.BACKFILL:
      return CAMERA_MODES.BACKFILL;
    case CAMERA_MODES.CUSTOM:
      return CAMERA_MODES.CUSTOM;
    default:
      log.warn(scope, 'unknown camera mode "' + camConfig.mode + '", defaulting to "auto"');
      return isDirect ? CAMERA_MODES.RTSP : CAMERA_MODES.AUTO;
  }
}

/**
 * Resolves mode, RTSP transport, and backfill flags for a camera with non-contradiction warnings.
 *
 * @param {Record<string, unknown>} camConfig - Camera configuration entry.
 * @param {Record<string, unknown>} baseCfg - Global configuration object.
 * @param {string} scope - Logger scope name.
 * @returns {{
 *   mode: 'auto'|'rtsp'|'p2p'|'backfill'|'custom',
 *   isRtspDirect: boolean,
 *   alwaysBackfill: boolean,
 *   useRtsp: boolean,
 *   backfillDownloads: boolean,
 * }}
 */
function resolveModeAndBackfillFlags(camConfig, baseCfg, scope) {
  const mode = resolveCameraMode(camConfig);
  const isRtspDirect = hasDirectRtspUrl(camConfig);
  const alwaysBackfill = isRtspDirect
    ? false
    : mode === CAMERA_MODES.BACKFILL ||
      (mode === CAMERA_MODES.CUSTOM && Boolean(camConfig.backfill_only ?? baseCfg.backfill_only));

  const globalUseRtsp = baseCfg.use_rtsp !== false;
  const useRtsp =
    mode === CAMERA_MODES.RTSP ||
    isRtspDirect ||
    ((mode === CAMERA_MODES.AUTO || mode === CAMERA_MODES.BACKFILL || mode === CAMERA_MODES.CUSTOM) &&
      (camConfig.use_rtsp !== undefined ? Boolean(camConfig.use_rtsp) : globalUseRtsp));

  const globalBackfillDownloads = baseCfg.backfill_enabled !== false;
  const rawBackfillDownloads =
    camConfig.backfill_enabled !== undefined ? Boolean(camConfig.backfill_enabled) : globalBackfillDownloads;
  if (alwaysBackfill && !rawBackfillDownloads) {
    log.warn(scope, 'cannot disable backfill_enabled in backfill-only mode; keeping backfill_enabled=true');
  }
  const backfillDownloads = isRtspDirect ? false : alwaysBackfill ? true : rawBackfillDownloads;
  return {mode, isRtspDirect, alwaysBackfill, useRtsp, backfillDownloads};
}

/**
 * Resolves a camera duration in ms from `camVal` or inherited `baseMs`/`baseVal`, clamped to `[min, max]`.
 *
 * @param {unknown} camVal - Per-camera seconds override.
 * @param {{ baseMs: unknown, baseVal: unknown }} inherited - Inherited built ms or raw seconds.
 * @param {readonly [number, number, number]} spec - `[minSecs, maxSecs, defaultSecs]`.
 * @returns {number}
 */
function resolveInheritedSecsMs(camVal, inherited, spec) {
  if (camVal !== undefined) return clampNum(camVal, spec[0], spec[1], spec[2]) * MS_PER_SECOND;
  return typeof inherited.baseMs === 'number'
    ? inherited.baseMs
    : clampNum(inherited.baseVal, spec[0], spec[1], spec[2]) * MS_PER_SECOND;
}

/**
 * Resolves maxMs, viewMaxMs, lingerMs, eventSecs, and earlySleepMs with non-contradiction clamping.
 *
 * @param {Record<string, unknown>} camConfig - Camera configuration entry.
 * @param {Record<string, unknown>} baseCfg - Global configuration object.
 * @param {{holdMs: number, holdSecs: number, defaultHoldSecs: number, scope: string}} ctx - Hold context.
 * @returns {{maxMs: number, viewMaxMs: number, lingerMs: number, eventSecs: number, earlySleepMs: number}}
 */
function resolveClampedSessionDurations(camConfig, baseCfg, ctx) {
  const {holdMs, holdSecs, defaultHoldSecs, scope} = ctx;
  const rawMaxMs = resolveInheritedSecsMs(
    camConfig.stream_max_secs,
    {baseMs: baseCfg.maxMs, baseVal: baseCfg.stream_max_secs},
    [MIN_SESSION_MAX_SECS, MAX_SESSION_MAX_SECS, DEFAULT_MAX_SECS]
  );
  if (rawMaxMs < holdMs) {
    const secs = Math.round(rawMaxMs / MS_PER_SECOND);
    log.warn(
      scope,
      'stream_max_secs (' +
        secs +
        's) is shorter than hold_secs (' +
        holdSecs +
        's), raising stream_max_secs to ' +
        holdSecs +
        's'
    );
  }
  const maxMs = Math.max(holdMs, rawMaxMs);

  const viewMaxSpec = /** @type {const} */ ([MIN_SESSION_MAX_SECS, MAX_SESSION_MAX_SECS, DEFAULT_VIEW_MAX_SECS]);
  const baseViewMaxMs = resolveInheritedSecsMs(
    undefined,
    {baseMs: baseCfg.viewMaxMs, baseVal: baseCfg.view_max_secs},
    viewMaxSpec
  );
  const rawViewMaxMs = resolveInheritedSecsMs(
    camConfig.view_max_secs,
    {baseMs: baseViewMaxMs, baseVal: undefined},
    viewMaxSpec
  );
  const lingerSpec = /** @type {const} */ ([MIN_HOLD_SECS, MAX_HOLD_SECS, DEFAULT_LINGER_SECS]);
  const baseLingerMs =
    typeof baseCfg.lingerMs === 'number'
      ? baseCfg.lingerMs
      : Math.min(baseViewMaxMs, clampNum(baseCfg.view_linger_secs, ...lingerSpec) * MS_PER_SECOND);
  const rawLingerMs = resolveInheritedSecsMs(
    camConfig.view_linger_secs,
    {baseMs: baseLingerMs, baseVal: undefined},
    lingerSpec
  );
  if (rawViewMaxMs < rawLingerMs) {
    const lingerSecs = Math.round(rawLingerMs / MS_PER_SECOND);
    log.warn(
      scope,
      'view_max_secs (' +
        Math.round(rawViewMaxMs / MS_PER_SECOND) +
        's) is shorter than view_linger_secs (' +
        lingerSecs +
        's), raising view_max_secs to ' +
        lingerSecs +
        's'
    );
  }
  const viewMaxMs = Math.max(rawLingerMs, rawViewMaxMs);
  const lingerMs = Math.min(viewMaxMs, rawLingerMs);

  const rawEventSecs = camConfig.frigate_event_secs ?? baseCfg.frigate_event_secs;
  const eventSecs =
    rawEventSecs !== undefined
      ? clampNum(rawEventSecs, MIN_EVENT_SECS, MAX_EVENT_SECS, holdSecs)
      : clampNum(holdSecs, MIN_EVENT_SECS, MAX_EVENT_SECS, defaultHoldSecs);
  const earlySleepMs = resolveInheritedSecsMs(
    camConfig.idle_timeout_secs,
    {baseMs: baseCfg.earlySleepMs, baseVal: baseCfg.idle_timeout_secs},
    [MIN_EARLY_SLEEP_SECS, MAX_EARLY_SLEEP_SECS, DEFAULT_EARLY_SLEEP_SECS]
  );

  return {maxMs, viewMaxMs, lingerMs, eventSecs, earlySleepMs};
}

/**
 * Resolves the effective `power_mode` profile for a camera, scoping `"custom"` strictly to `mode: "custom"`
 * and falling back to non-invasive `"keep"` otherwise.
 *
 * @param {Record<string, unknown>} camConfig - Camera configuration entry.
 * @param {Record<string, unknown>} baseCfg - Global configuration object.
 * @param {string} mode - Resolved camera mode.
 * @returns {'keep'|'battery'|'surveillance'|'custom'}
 */
function resolveEffectivePowerMode(camConfig, baseCfg, mode) {
  const raw = camConfig.power_mode ?? baseCfg.power_mode ?? POWER_MODES.KEEP;
  const token = typeof raw === 'string' && SUPPORTED_POWER_MODES.has(raw) ? raw : POWER_MODES.KEEP;
  return token === POWER_MODES.CUSTOM && mode !== CAMERA_MODES.CUSTOM
    ? POWER_MODES.KEEP
    : /** @type {'keep'|'battery'|'surveillance'|'custom'} */ (token);
}

/**
 * Resolves the effective `streaming_quality` profile for a camera, scoping raw integer `0..10` overrides
 * strictly to `mode: "custom"` and falling back to non-invasive `"keep"` otherwise.
 *
 * @param {Record<string, unknown>} camConfig - Camera configuration entry.
 * @param {Record<string, unknown>} baseCfg - Global configuration object.
 * @param {string} mode - Resolved camera mode.
 * @returns {'keep'|'auto'|'low'|'medium'|'high'|'ultra'|number}
 */
function resolveEffectiveStreamingQuality(camConfig, baseCfg, mode) {
  const raw = camConfig.streaming_quality ?? baseCfg.streaming_quality ?? STREAMING_QUALITIES.KEEP;
  if (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= MIN_STREAMING_QUALITY &&
    raw <= MAX_STREAMING_QUALITY
  ) {
    return mode === CAMERA_MODES.CUSTOM ? raw : STREAMING_QUALITIES.KEEP;
  }
  return typeof raw === 'string' && SUPPORTED_STREAMING_QUALITIES.has(raw)
    ? /** @type {'keep'|'auto'|'low'|'medium'|'high'|'ultra'} */ (raw)
    : STREAMING_QUALITIES.KEEP;
}

/**
 * Resolves per-camera `offline_grace_secs` (clamped `0..86400s`, default `300s`), inheriting from `baseCfg`.
 *
 * @param {Record<string, unknown>} camConfig - Camera configuration entry.
 * @param {Record<string, unknown>} baseCfg - Global configuration object.
 * @returns {number} Grace duration in milliseconds (`0` disables).
 */
function resolveOfflineGraceMs(camConfig, baseCfg) {
  return resolveInheritedSecsMs(
    camConfig.offline_grace_secs,
    {baseMs: baseCfg.offlineGraceMs, baseVal: baseCfg.offline_grace_secs},
    [MIN_OFFLINE_GRACE_SECS, MAX_OFFLINE_GRACE_SECS, DEFAULT_OFFLINE_GRACE_SECS]
  );
}

/**
 * Resolves per-camera stream timing and mode settings with mode-aware defaults and
 * defensive non-contradiction clamping.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Individual camera configuration object from cfg.cameras.
 * @param {Record<string, unknown>} [baseCfg=activeBuiltCfg] - Global configuration object.
 * @returns {import('./camera-config').CameraTimersConfig}
 */
function resolveCameraTimers(camConfig = {}, baseCfg = activeBuiltCfg) {
  if (camConfig && camConfig.timers && typeof camConfig.timers === 'object' && Object.isFrozen(camConfig.timers)) {
    return /** @type {import('./camera-config').CameraTimersConfig} */ (camConfig.timers);
  }
  const scope = CameraConfig.resolveScopeName(camConfig);
  const {mode, isRtspDirect, alwaysBackfill, useRtsp, backfillDownloads} = resolveModeAndBackfillFlags(
    camConfig,
    baseCfg,
    scope
  );

  const effectivePowerMode = isRtspDirect ? POWER_MODES.KEEP : resolveEffectivePowerMode(camConfig, baseCfg, mode);
  const defaultHoldSecs =
    effectivePowerMode === POWER_MODES.BATTERY
      ? OPTIMAL_BATTERY_MAX_CLIP_SECS
      : effectivePowerMode === POWER_MODES.SURVEILLANCE
        ? SURVEILLANCE_HOLD_SECS
        : alwaysBackfill
          ? DEFAULT_BACKFILL_HOLD_SECS
          : DEFAULT_HOLD_SECS;
  const rawHoldSecs = camConfig.hold_secs ?? baseCfg.hold_secs;
  const hasExplicitHoldSecs = rawHoldSecs !== undefined;
  const holdSecs = hasExplicitHoldSecs
    ? clampNum(rawHoldSecs, MIN_HOLD_SECS, MAX_HOLD_SECS, defaultHoldSecs)
    : defaultHoldSecs;
  const holdMs = holdSecs * MS_PER_SECOND;
  const hasExplicitEventSecs = (camConfig.frigate_event_secs ?? baseCfg.frigate_event_secs) !== undefined;

  const {maxMs, viewMaxMs, lingerMs, eventSecs, earlySleepMs} = resolveClampedSessionDurations(camConfig, baseCfg, {
    holdMs,
    holdSecs,
    defaultHoldSecs,
    scope,
  });

  const baseBatThresholds = resolveBatteryThresholds(
    baseCfg,
    {lowFallback: DEFAULT_LOW_BAT_THRESHOLD_PCT, critFallback: DEFAULT_CRITICAL_BAT_THRESHOLD_PCT},
    scope
  );
  const {lowBatThreshold, criticalBatThreshold} = resolveBatteryThresholds(
    camConfig,
    {lowFallback: baseBatThresholds.lowBatThreshold, critFallback: baseBatThresholds.criticalBatThreshold},
    scope
  );
  const rawLowBatHoldMs = resolveInheritedSecsMs(
    camConfig.low_battery_hold_secs,
    {baseMs: baseCfg.lowBatHoldMs, baseVal: baseCfg.low_battery_hold_secs},
    [MIN_LOW_BAT_HOLD_SECS, MAX_LOW_BAT_HOLD_SECS, DEFAULT_LOW_BAT_HOLD_SECS]
  );
  if (camConfig.low_battery_hold_secs !== undefined && rawLowBatHoldMs > holdMs) {
    const rawSecs = Math.round(rawLowBatHoldMs / MS_PER_SECOND);
    log.warn(
      scope,
      'low_battery_hold_secs (' +
        rawSecs +
        's) exceeds hold_secs (' +
        holdSecs +
        's), clamping low_battery_hold_secs to ' +
        holdSecs +
        's'
    );
  }
  const lowBatHoldMs = Math.min(holdMs, rawLowBatHoldMs);
  const lowBatWakeOnView =
    camConfig.low_battery_wake_on_view !== undefined
      ? Boolean(camConfig.low_battery_wake_on_view)
      : Boolean(baseCfg.low_battery_wake_on_view ?? false);

  const offlineGraceMs = resolveOfflineGraceMs(camConfig, baseCfg);

  const rawEndEarly =
    camConfig.end_early ??
    (mode === CAMERA_MODES.CUSTOM ? camConfig.recording_end_early : undefined) ??
    baseCfg.end_early;
  const hasExplicitEndEarly = rawEndEarly !== undefined;
  const letEufyDecideEnd = isRtspDirect ? false : hasExplicitEndEarly ? Boolean(rawEndEarly) : DEFAULT_END_EARLY;

  return Object.freeze({
    mode,
    rtspDirect: isRtspDirect,
    useRtsp,
    alwaysBackfill,
    backfillDownloads,
    maxMs,
    viewMaxMs,
    holdMs,
    lingerMs,
    eventSecs,
    earlySleepMs,
    offlineGraceMs,
    lowBatThreshold,
    criticalBatThreshold,
    lowBatHoldMs,
    lowBatWakeOnView,
    letEufyDecideEnd,
    hasExplicitHoldSecs,
    hasExplicitEventSecs,
    hasExplicitEndEarly,
  });
}

/**
 * Resolves customized clip length, early-end, and retrigger interval properties for Power Working Mode 2.
 *
 * @param {{explicitClipLen: unknown, explicitEndEarly: unknown, explicitRetrigger: unknown}} explicitCfg - Overrides.
 * @param {{defaultClipSecs: number, letEufyDecideEnd: boolean, scope: string}} ctx - Clip defaults and scope.
 * @returns {{recordingClipLength: number, recordingEndClipMotionStops: boolean, recordingRetriggerInterval: number}}
 */
function resolveCustomClipRecordingFields(explicitCfg, ctx) {
  const {explicitClipLen, explicitEndEarly, explicitRetrigger} = explicitCfg;
  const {defaultClipSecs, letEufyDecideEnd, scope} = ctx;
  const recordingEndClipMotionStops =
    explicitEndEarly !== undefined && explicitEndEarly !== null ? Boolean(explicitEndEarly) : letEufyDecideEnd;

  let recordingClipLength = clampNum(
    Math.round(Number(explicitClipLen ?? defaultClipSecs)),
    MIN_RECORDING_CLIP_SECS,
    MAX_RECORDING_CLIP_SECS,
    defaultClipSecs
  );
  if (!recordingEndClipMotionStops && explicitClipLen !== undefined && recordingClipLength < defaultClipSecs) {
    log.warn(
      scope,
      'recording_clip_length (' +
        recordingClipLength +
        's) is shorter than hold_secs (' +
        defaultClipSecs +
        's) with end_early=false; raising recording_clip_length to ' +
        defaultClipSecs +
        's to prevent mid-hold stream drops'
    );
    recordingClipLength = defaultClipSecs;
  }

  const recordingRetriggerInterval = clampNum(
    Math.round(Number(explicitRetrigger ?? DEFAULT_RETRIGGER_INTERVAL_SECS)),
    MIN_RETRIGGER_INTERVAL_SECS,
    MAX_RETRIGGER_INTERVAL_SECS,
    DEFAULT_RETRIGGER_INTERVAL_SECS
  );
  return {recordingClipLength, recordingEndClipMotionStops, recordingRetriggerInterval};
}

const NULL_HW_CLIP_FIELDS = Object.freeze({
  recordingClipLength: null,
  recordingEndClipMotionStops: null,
  recordingRetriggerInterval: null,
});
const NULL_HW_RECORDING_CONFIG = Object.freeze({
  powerMode: null,
  streamingQuality: null,
  powerWorkingMode: null,
  ...NULL_HW_CLIP_FIELDS,
});

/**
 * Resolves per-camera Eufy Power Manager (`power_mode`) and live P2P streaming quality (`streaming_quality`)
 * settings, keeping camera settings untouched by default (`"keep"`), mapping grouped presets (`"battery"` -> `0`,
 * `"surveillance"` -> `1`) without silent promotion, and scoping `"custom"` clip fields to `mode: "custom"`.
 *
 * @param {Record<string, unknown>} [camConfig={}] - Individual camera configuration object from cfg.cameras.
 * @param {ReturnType<typeof resolveCameraTimers>|null} [resolvedTimers=null] - Pre-resolved camera timers.
 * @param {Record<string, unknown>} [baseCfg=activeBuiltCfg] - Global configuration object.
 * @returns {import('./camera-config').HardwareRecordingConfig}
 */
function resolveHardwareRecordingConfig(camConfig = {}, resolvedTimers = null, baseCfg = activeBuiltCfg) {
  if (
    camConfig &&
    camConfig.hwRecordingConfig &&
    typeof camConfig.hwRecordingConfig === 'object' &&
    Object.isFrozen(camConfig.hwRecordingConfig)
  ) {
    return /** @type {import('./camera-config').HardwareRecordingConfig} */ (camConfig.hwRecordingConfig);
  }
  const timers = resolvedTimers || resolveCameraTimers(camConfig, baseCfg);
  if (timers.rtspDirect || hasDirectRtspUrl(camConfig)) {
    return NULL_HW_RECORDING_CONFIG;
  }
  const scope = CameraConfig.resolveScopeName(camConfig);
  const powerMode = resolveEffectivePowerMode(camConfig, baseCfg, timers.mode);
  const streamingQuality = resolveEffectiveStreamingQuality(camConfig, baseCfg, timers.mode);

  if (powerMode === POWER_MODES.KEEP) {
    return Object.freeze({powerMode, streamingQuality, powerWorkingMode: null, ...NULL_HW_CLIP_FIELDS});
  }
  if (powerMode === POWER_MODES.BATTERY || powerMode === POWER_MODES.SURVEILLANCE) {
    const powerWorkingMode =
      powerMode === POWER_MODES.BATTERY ? POWER_WORKING_MODES.BATTERY_SAVER : POWER_WORKING_MODES.SURVEILLANCE;
    return Object.freeze({powerMode, streamingQuality, powerWorkingMode, ...NULL_HW_CLIP_FIELDS});
  }

  const defaultClipSecs = clampNum(
    Math.round(timers.holdMs / MS_PER_SECOND),
    MIN_RECORDING_CLIP_SECS,
    MAX_RECORDING_CLIP_SECS,
    DEFAULT_HOLD_SECS
  );
  const explicitClipLen = camConfig.recording_clip_length ?? baseCfg.recording_clip_length;
  const explicitEndEarly = camConfig.recording_end_early ?? baseCfg.recording_end_early;
  const explicitRetrigger = camConfig.recording_retrigger_interval ?? baseCfg.recording_retrigger_interval;
  const effectiveLetEufyDecideEnd =
    camConfig.end_early !== undefined
      ? Boolean(camConfig.end_early)
      : baseCfg.end_early !== undefined
        ? Boolean(baseCfg.end_early)
        : timers.letEufyDecideEnd;
  const clipFields = resolveCustomClipRecordingFields(
    {explicitClipLen, explicitEndEarly, explicitRetrigger},
    {defaultClipSecs, letEufyDecideEnd: effectiveLetEufyDecideEnd, scope}
  );
  return Object.freeze({
    powerMode,
    streamingQuality,
    powerWorkingMode: POWER_WORKING_MODES.CUSTOMIZE_RECORDING,
    ...clipFields,
  });
}

const RTSP_DIRECT_IGNORED_CAMERA_KEYS = Object.freeze([
  'station_serial',
  'priority',
  'use_rtsp',
  'backfill_only',
  'backfill_enabled',
  'hold_secs',
  'stream_max_secs',
  'frigate_event_secs',
  'end_early',
  'idle_timeout_secs',
  'view_linger_secs',
  'view_max_secs',
  'low_battery_threshold',
  'critical_battery_threshold',
  'low_battery_hold_secs',
  'low_battery_wake_on_view',
  'power_mode',
  'track_stuck_spotlight',
  'recording_clip_length',
  'recording_end_early',
  'recording_retrigger_interval',
  'streaming_quality',
  'trigger_events',
  'startup_snapshot',
  'telemetry',
]);

const RTSP_DIRECT_IGNORED_TOP_LEVEL_KEYS = Object.freeze([
  'hold_secs',
  'stream_max_secs',
  'frigate_event_secs',
  'end_early',
  'idle_timeout_secs',
  'view_linger_secs',
  'view_max_secs',
  'view_cooldown_secs',
  'view_has_priority',
  'use_rtsp',
  'backfill_enabled',
  'backfill_delay_secs',
  'power_mode',
  'track_stuck_spotlight',
  'streaming_quality',
  'low_battery_threshold',
  'critical_battery_threshold',
  'low_battery_hold_secs',
  'low_battery_wake_on_view',
  'telemetry_poll_secs',
  'telemetry',
  'forward_face_names',
  'ring_label',
  'trigger_events',
  'event_priorities',
  'startup_snapshot',
  'instant_event_snapshot',
  'snapshot_capture_delay_secs',
]);

const CUSTOM_POWER_CLIP_KEYS = Object.freeze([
  'recording_clip_length',
  'recording_end_early',
  'recording_retrigger_interval',
]);

const CARD_NONE_IGNORED_KEYS = Object.freeze(['card_position', 'card_show_on_live', 'telemetry']);
const TELEMETRY_SUB_KEYS = Object.freeze(['battery', 'power_source', 'wifi', 'rssi', 'temperature', 'last_seen']);
const MINIMAL_IGNORED_TELEMETRY_KEYS = Object.freeze(['temperature', 'last_seen']);
const MASK_DETECTOR_ENV_KEYS = Object.freeze([
  'BRIDGE_MASK_DETECTOR_URL',
  'BRIDGE_MASK_DETECTOR_MODEL',
  'BRIDGE_MASK_DETECTOR_TOKEN',
  'BRIDGE_MASK_DETECTOR_TIMEOUT_MS',
]);
const MASK_DETECTOR_URL_ENV_KEY = MASK_DETECTOR_ENV_KEYS[0];
const MASK_DETECTOR_DEPENDENT_ENV_KEYS = Object.freeze(MASK_DETECTOR_ENV_KEYS.slice(1));
const CAMERA_RULE_STAGES = Object.freeze({
  MODE: 'mode',
  CARD: 'card',
});
const IGNORING_PREFIX = 'ignoring ';
const KEY_JOIN_SEP = ', ';

/**
 * @typedef {{
 *   rawCam: Record<string, unknown>,
 *   timers: ReturnType<typeof resolveCameraTimers>,
 *   effectivePowerMode?: string,
 *   hasHttpMask?: boolean,
 *   explicitFallbackDetector?: string,
 *   cardConfig?: ReturnType<typeof resolveCardConfig>,
 *   rawTelemetry?: Record<string, unknown>|null,
 * }} CameraIgnoredOptionRuleContext
 * @typedef {Readonly<{
 *   id: string,
 *   stage: string,
 *   when: (ctx: CameraIgnoredOptionRuleContext) => boolean,
 *   collectKeys?: (ctx: CameraIgnoredOptionRuleContext) => string[],
 *   formatReason: (ctx: CameraIgnoredOptionRuleContext) => string,
 * }>} CameraIgnoredOptionRule
 * @typedef {{
 *   rawCfg: Record<string, unknown>,
 *   cams: ReadonlyArray<unknown>,
 *   hwMode: string,
 *   explicitHwDevice: string,
 *   allDirect: boolean,
 *   hasExplicitSleepScreen: boolean,
 *   topSleepScreen: string,
 *   hasHttpMaskCamera: boolean,
 *   hasExplicitMaskDetectorUrl: boolean,
 *   explicitMaskDetectorEnvKeys: string[],
 *   explicitMaskDetectorDependentEnvKeys: string[],
 *   explicitRootFallbackDetector: string,
 * }} TopIgnoredOptionRuleContext
 * @typedef {Readonly<{
 *   id: string,
 *   when: (ctx: TopIgnoredOptionRuleContext) => boolean,
 *   collectKeys?: (ctx: TopIgnoredOptionRuleContext) => string[],
 *   formatReason: (ctx: TopIgnoredOptionRuleContext) => string,
 * }>} TopIgnoredOptionRule
 */

/** @param {CameraIgnoredOptionRule} rule @returns {CameraIgnoredOptionRule} */
const freezeCamRule = (rule) => Object.freeze(rule);
/** @param {TopIgnoredOptionRule} rule @returns {TopIgnoredOptionRule} */
const freezeTopRule = (rule) => Object.freeze(rule);

/** @param {string} key @param {Record<string, unknown>} rawCam @param {string} mode @returns {boolean} */
function isIgnoredCustomPowerKey(key, rawCam, mode) {
  const feedsCustomEndEarly =
    key === 'recording_end_early' && mode === CAMERA_MODES.CUSTOM && rawCam.end_early === undefined;
  return rawCam[key] !== undefined ? !feedsCustomEndEarly : false;
}

/** @param {string} key @param {Record<string, unknown>} node @param {boolean} isDirectRtsp @returns {boolean} */
function isIgnoredCardNoneKey(key, node, isDirectRtsp) {
  return node[key] !== undefined ? !(isDirectRtsp && key === 'telemetry') : false;
}

/** @param {unknown} cam @returns {boolean} */
function hasExplicitVisibleCardTheme(cam) {
  const obj = cam && typeof cam === 'object' ? /** @type {Record<string, unknown>} */ (cam) : null;
  return Boolean(obj && obj.card_theme !== undefined && normalizeCardTheme(obj.card_theme) !== CARD_THEMES.NONE);
}

/** @param {unknown} cam @returns {boolean} */
function hasExplicitSnapshotSleepScreen(cam) {
  const obj = cam && typeof cam === 'object' ? /** @type {Record<string, unknown>} */ (cam) : null;
  return Boolean(
    obj && obj.sleep_screen !== undefined && normalizeSleepScreen(obj.sleep_screen) === SLEEP_SCREENS.SNAPSHOT
  );
}

/** @param {unknown} cam @returns {boolean} */
function isCustomModeEufyCamera(cam) {
  if (CameraConfig.isResolved(cam)) {
    return Boolean(cam.getCapabilities().usesEufyWs && cam.mode === CAMERA_MODES.CUSTOM);
  }
  const obj = cam && typeof cam === 'object' ? /** @type {Record<string, unknown>} */ (cam) : null;
  return Boolean(obj && !hasDirectRtspUrl(obj) && resolveCameraMode(obj) === CAMERA_MODES.CUSTOM);
}

/** @param {import('./camera-config').PrivacyMaskConfig} mask @returns {boolean} */
function isHttpPrivacyMask(mask) {
  return mask.detector === MASK_DETECTORS.HTTP;
}

/** @param {unknown} cam @param {Record<string, unknown>} baseCfg @returns {boolean} */
function hasEnabledHttpPrivacyMask(cam, baseCfg) {
  if (!isPlainMapping(cam)) return false;
  return resolveMaskTrackingConfig(cam, baseCfg).enabled
    ? resolvePrivacyMasksConfig(cam, baseCfg).some(isHttpPrivacyMask)
    : false;
}

/** @param {ReadonlyArray<unknown>} cams @param {Record<string, unknown>} rawCfg @returns {boolean} */
function hasAnyHttpMaskCamera(cams, rawCfg) {
  for (const cam of cams) {
    if (hasEnabledHttpPrivacyMask(cam, rawCfg)) return true;
  }
  return false;
}

/** @param {Record<string, unknown>} rawNode @returns {string} */
function readExplicitNonNoneFallback(rawNode) {
  const mt = isPlainMapping(rawNode.mask_tracking) ? rawNode.mask_tracking : null;
  if (!mt || mt.fallback_detector === undefined) return '';
  const val = normalizeMaskEnum(
    mt.fallback_detector,
    SUPPORTED_MASK_FALLBACK_DETECTORS,
    DEFAULT_MASK_FALLBACK_DETECTOR
  );
  return val !== MASK_FALLBACK_DETECTORS.NONE ? val : '';
}

/** @param {readonly string[]} keys @param {Record<string, string|undefined>} env @returns {string[]} */
function collectExplicitEnvKeys(keys, env) {
  /** @type {string[]} */
  const set = [];
  for (const key of keys) {
    if (readEnvString(env, key)) set.push(key);
  }
  return set;
}

/** @type {ReadonlyArray<CameraIgnoredOptionRule>} */
const IGNORED_CAMERA_OPTION_RULES = Object.freeze([
  freezeCamRule({
    id: 'rtsp_direct_camera_keys',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) => Boolean(ctx.timers.rtspDirect),
    collectKeys: (ctx) => RTSP_DIRECT_IGNORED_CAMERA_KEYS.filter((key) => ctx.rawCam[key] !== undefined),
    formatReason: () => 'when rtsp_url is set (direct RTSP streams continuously without Eufy WS or session timeouts)',
  }),
  freezeCamRule({
    id: 'backfill_only_outside_custom',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) =>
      !ctx.timers.rtspDirect && ctx.rawCam.backfill_only !== undefined && ctx.timers.mode !== CAMERA_MODES.CUSTOM,
    formatReason: (ctx) =>
      'backfill_only=' +
      ctx.rawCam.backfill_only +
      ' in mode="' +
      ctx.timers.mode +
      '" (backfill_only only applies in mode="custom")',
  }),
  freezeCamRule({
    id: 'use_rtsp_overridden_by_mode',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) =>
      !ctx.timers.rtspDirect &&
      ctx.rawCam.use_rtsp !== undefined &&
      (ctx.timers.mode === CAMERA_MODES.RTSP || ctx.timers.mode === CAMERA_MODES.P2P) &&
      Boolean(ctx.rawCam.use_rtsp) !== ctx.timers.useRtsp,
    formatReason: (ctx) => 'use_rtsp=' + ctx.rawCam.use_rtsp + ' in mode="' + ctx.timers.mode + '"',
  }),
  freezeCamRule({
    id: 'idle_timeout_in_backfill_only',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) =>
      !ctx.timers.rtspDirect &&
      ctx.rawCam.idle_timeout_secs !== undefined &&
      Number(ctx.rawCam.idle_timeout_secs) > 0 &&
      ctx.timers.alwaysBackfill,
    formatReason: (ctx) =>
      'idle_timeout_secs=' +
      ctx.rawCam.idle_timeout_secs +
      ' in backfill-only mode (motion events replay clips instead of starting live streams)',
  }),
  freezeCamRule({
    id: 'custom_power_mode_outside_custom',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) =>
      !ctx.timers.rtspDirect && ctx.rawCam.power_mode === POWER_MODES.CUSTOM && ctx.timers.mode !== CAMERA_MODES.CUSTOM,
    formatReason: (ctx) =>
      'power_mode="custom" in mode="' + ctx.timers.mode + '" (power_mode="custom" only applies in mode="custom")',
  }),
  freezeCamRule({
    id: 'integer_streaming_quality_outside_custom',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) =>
      !ctx.timers.rtspDirect &&
      typeof ctx.rawCam.streaming_quality === 'number' &&
      ctx.timers.mode !== CAMERA_MODES.CUSTOM,
    formatReason: (ctx) =>
      'streaming_quality=' +
      ctx.rawCam.streaming_quality +
      ' in mode="' +
      ctx.timers.mode +
      '" (integer streaming_quality only applies in mode="custom")',
  }),
  freezeCamRule({
    id: 'custom_power_clip_keys',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) => !ctx.timers.rtspDirect && ctx.effectivePowerMode !== POWER_MODES.CUSTOM,
    collectKeys: (ctx) =>
      CUSTOM_POWER_CLIP_KEYS.filter((key) => isIgnoredCustomPowerKey(key, ctx.rawCam, ctx.timers.mode)),
    formatReason: (ctx) => 'because power_mode="' + ctx.effectivePowerMode + '"',
  }),
  freezeCamRule({
    id: 'fallback_detector_without_http',
    stage: CAMERA_RULE_STAGES.MODE,
    when: (ctx) => !ctx.hasHttpMask && Boolean(ctx.explicitFallbackDetector),
    formatReason: (ctx) =>
      'mask_tracking.fallback_detector="' +
      ctx.explicitFallbackDetector +
      '" because camera does not use detector="http"',
  }),
  freezeCamRule({
    id: 'card_none_keys',
    stage: CAMERA_RULE_STAGES.CARD,
    when: (ctx) => Boolean(ctx.cardConfig && ctx.cardConfig.theme === CARD_THEMES.NONE),
    collectKeys: (ctx) =>
      CARD_NONE_IGNORED_KEYS.filter((key) => isIgnoredCardNoneKey(key, ctx.rawCam, ctx.timers.rtspDirect)),
    formatReason: () => 'when card_theme="none"',
  }),
  freezeCamRule({
    id: 'center_card_show_on_live',
    stage: CAMERA_RULE_STAGES.CARD,
    when: (ctx) =>
      Boolean(ctx.cardConfig) &&
      ctx.cardConfig?.theme !== CARD_THEMES.NONE &&
      ctx.cardConfig?.position === CARD_POSITIONS.CENTER &&
      ctx.cardConfig?.theme !== CARD_THEMES.HUD &&
      ctx.rawCam.card_show_on_live === true,
    formatReason: () =>
      'card_show_on_live=true when card_position="center" (centered status cards only render while sleeping)',
  }),
  freezeCamRule({
    id: 'telemetry_disabled_sub_keys',
    stage: CAMERA_RULE_STAGES.CARD,
    when: (ctx) =>
      Boolean(
        ctx.cardConfig &&
        ctx.cardConfig.theme !== CARD_THEMES.NONE &&
        ctx.rawTelemetry &&
        ctx.rawTelemetry.enabled === false
      ),
    collectKeys: (ctx) =>
      TELEMETRY_SUB_KEYS.filter((key) => Boolean(ctx.rawTelemetry && ctx.rawTelemetry[key] === true)).map(
        (key) => 'telemetry.' + key
      ),
    formatReason: () => 'because telemetry.enabled=false',
  }),
  freezeCamRule({
    id: 'minimal_card_telemetry_sub_keys',
    stage: CAMERA_RULE_STAGES.CARD,
    when: (ctx) =>
      Boolean(
        ctx.cardConfig &&
        ctx.cardConfig.theme === CARD_THEMES.MINIMAL &&
        ctx.rawTelemetry &&
        ctx.rawTelemetry.enabled !== false
      ),
    collectKeys: (ctx) =>
      MINIMAL_IGNORED_TELEMETRY_KEYS.filter((key) => Boolean(ctx.rawTelemetry && ctx.rawTelemetry[key] === true)).map(
        (key) => 'telemetry.' + key
      ),
    formatReason: () => 'when card_theme="minimal"',
  }),
  freezeCamRule({
    id: 'startup_snapshot_non_snapshot_sleep_screen',
    stage: CAMERA_RULE_STAGES.CARD,
    when: (ctx) =>
      !ctx.timers.rtspDirect &&
      Boolean(ctx.cardConfig && ctx.cardConfig.sleepScreen !== SLEEP_SCREENS.SNAPSHOT && ctx.rawCam.startup_snapshot),
    formatReason: (ctx) =>
      'startup_snapshot=' +
      ctx.rawCam.startup_snapshot +
      ' when sleep_screen="' +
      (ctx.cardConfig ? ctx.cardConfig.sleepScreen : '') +
      '"',
  }),
]);

/** @type {ReadonlyArray<TopIgnoredOptionRule>} */
const IGNORED_TOP_OPTION_RULES = Object.freeze([
  freezeTopRule({
    id: 'hwaccel_device_without_device_mode',
    when: (ctx) =>
      Boolean(ctx.explicitHwDevice && ctx.hwMode !== HWACCEL_MODES.VAAPI && ctx.hwMode !== HWACCEL_MODES.QSV),
    formatReason: (ctx) =>
      'BRIDGE_HWACCEL_DEVICE="' +
      ctx.explicitHwDevice +
      '" because BRIDGE_HWACCEL is ' +
      (ctx.hwMode ? '"' + ctx.hwMode + '"' : 'disabled'),
  }),
  freezeTopRule({
    id: 'all_direct_rtsp_top_keys',
    when: (ctx) => Boolean(ctx.allDirect),
    collectKeys: (ctx) =>
      RTSP_DIRECT_IGNORED_TOP_LEVEL_KEYS.filter((key) => ctx.rawCfg[key] !== undefined && ctx.rawCfg[key] !== ''),
    formatReason: () => 'because all cameras specify rtsp_url',
  }),
  freezeTopRule({
    id: 'custom_power_mode_without_custom_camera',
    when: (ctx) =>
      !ctx.allDirect &&
      ctx.rawCfg.power_mode === POWER_MODES.CUSTOM &&
      ctx.cams.length > 0 &&
      !ctx.cams.some(isCustomModeEufyCamera),
    formatReason: () => 'power_mode="custom" because no camera uses mode="custom" (falling back to power_mode="keep")',
  }),
  freezeTopRule({
    id: 'top_card_none_keys',
    when: (ctx) =>
      ctx.rawCfg.card_theme !== undefined &&
      normalizeCardTheme(ctx.rawCfg.card_theme) === CARD_THEMES.NONE &&
      !ctx.cams.some(hasExplicitVisibleCardTheme),
    collectKeys: (ctx) => CARD_NONE_IGNORED_KEYS.filter((key) => isIgnoredCardNoneKey(key, ctx.rawCfg, ctx.allDirect)),
    formatReason: () => 'when card_theme="none"',
  }),
  freezeTopRule({
    id: 'top_startup_snapshot_non_snapshot_sleep_screen',
    when: (ctx) =>
      !ctx.allDirect &&
      ctx.hasExplicitSleepScreen &&
      ctx.topSleepScreen !== SLEEP_SCREENS.SNAPSHOT &&
      Boolean(ctx.rawCfg.startup_snapshot) &&
      !ctx.cams.some(hasExplicitSnapshotSleepScreen),
    formatReason: (ctx) =>
      'startup_snapshot=' + ctx.rawCfg.startup_snapshot + ' when sleep_screen="' + ctx.topSleepScreen + '"',
  }),
  freezeTopRule({
    id: 'mask_detector_env_without_http',
    when: (ctx) => !ctx.hasHttpMaskCamera,
    collectKeys: (ctx) => ctx.explicitMaskDetectorEnvKeys,
    formatReason: () => 'because no camera uses detector="http"',
  }),
  freezeTopRule({
    id: 'mask_detector_env_without_url',
    when: (ctx) => ctx.hasHttpMaskCamera && !ctx.hasExplicitMaskDetectorUrl,
    collectKeys: (ctx) => ctx.explicitMaskDetectorDependentEnvKeys,
    formatReason: () => 'because BRIDGE_MASK_DETECTOR_URL is not set',
  }),
  freezeTopRule({
    id: 'root_fallback_detector_without_http',
    when: (ctx) => !ctx.hasHttpMaskCamera && Boolean(ctx.explicitRootFallbackDetector),
    formatReason: (ctx) =>
      'mask_tracking.fallback_detector="' +
      ctx.explicitRootFallbackDetector +
      '" because no camera uses detector="http"',
  }),
]);

/**
 * @template T
 * @param {{ when: (ctx: T) => boolean, collectKeys?: (ctx: T) => string[], formatReason: (ctx: T) => string }} rule
 * @param {T} ctx
 * @returns {string}
 */
function evaluateIgnoredRuleMessage(rule, ctx) {
  if (!rule.when(ctx)) {
    return '';
  }
  if (rule.collectKeys) {
    const keys = rule.collectKeys(ctx);
    return keys.length > 0 ? IGNORING_PREFIX + keys.join(KEY_JOIN_SEP) + ' ' + rule.formatReason(ctx) : '';
  }
  return IGNORING_PREFIX + rule.formatReason(ctx);
}

/**
 * @template T
 * @param {ReadonlyArray<{
 *   when: (ctx: T) => boolean,
 *   collectKeys?: (ctx: T) => string[],
 *   formatReason: (ctx: T) => string
 * }>} rules
 * @param {string} scope
 * @param {T} ctx
 */
function emitIgnoredOptionWarnings(rules, scope, ctx) {
  for (const rule of rules) {
    const message = evaluateIgnoredRuleMessage(rule, ctx);
    if (message) {
      log.warn(scope, message);
    }
  }
}

const CAMERA_MODE_OPTION_RULES = Object.freeze(
  IGNORED_CAMERA_OPTION_RULES.filter((rule) => rule.stage === CAMERA_RULE_STAGES.MODE)
);
const CAMERA_CARD_OPTION_RULES = Object.freeze(
  IGNORED_CAMERA_OPTION_RULES.filter((rule) => rule.stage === CAMERA_RULE_STAGES.CARD)
);

/**
 * Logs startup warnings when explicitly specified per-camera mode, transport, timer, or Power Manager
 * options are ignored due to direct rtsp_url, the resolved camera mode, or `power_mode !== "custom"`.
 *
 * @param {Record<string, unknown>|null|undefined} rawCam - Original un-normalized camera configuration object.
 * @param {{ timers: ReturnType<typeof resolveCameraTimers>, scope: string }} ctx - Resolved timers and scope.
 * @param {Record<string, unknown>} [baseCfg=activeRawCfg] - Global configuration object.
 */
function warnIgnoredCameraModeOptions(rawCam, {timers, scope}, baseCfg = activeRawCfg) {
  if (!rawCam || typeof rawCam !== 'object') return;
  const effectivePowerMode = timers.rtspDirect
    ? POWER_MODES.KEEP
    : resolveEffectivePowerMode(rawCam, baseCfg, timers.mode);
  const explicitFallbackDetector = readExplicitNonNoneFallback(rawCam);
  const hasHttpMask = explicitFallbackDetector ? hasEnabledHttpPrivacyMask(rawCam, baseCfg) : false;
  emitIgnoredOptionWarnings(CAMERA_MODE_OPTION_RULES, scope, {
    rawCam,
    timers,
    effectivePowerMode,
    hasHttpMask,
    explicitFallbackDetector,
  });
}

/**
 * Logs startup warnings when explicitly specified per-camera status card, telemetry, or
 * startup_snapshot options are ignored due to card_theme, card_position, or sleep_screen.
 *
 * @param {Record<string, unknown>|null|undefined} rawCam - Original un-normalized camera configuration object.
 * @param {{
 *   timers: ReturnType<typeof resolveCameraTimers>,
 *   cardConfig: ReturnType<typeof resolveCardConfig>,
 *   scope: string
 * }} ctx - Resolved camera timers, cardConfig, and scope.
 */
function warnIgnoredCameraCardOptions(rawCam, {timers, cardConfig, scope}) {
  if (!rawCam || typeof rawCam !== 'object') return;
  const rawTelemetry =
    !timers.rtspDirect && rawCam.telemetry && typeof rawCam.telemetry === 'object' && !Array.isArray(rawCam.telemetry)
      ? /** @type {Record<string, unknown>} */ (rawCam.telemetry)
      : null;
  emitIgnoredOptionWarnings(CAMERA_CARD_OPTION_RULES, scope, {rawCam, timers, cardConfig, rawTelemetry});
}

/**
 * Logs startup warnings when explicitly specified top-level bridge configuration or environment
 * options are ignored due to BRIDGE_HWACCEL mode, global card/sleep settings, or all cameras
 * specifying direct rtsp_url.
 *
 * @param {Record<string, unknown>|null|undefined} rawCfg - Raw top-level configuration object.
 * @param {string} hwMode - Normalized hardware acceleration mode.
 * @param {Record<string, string|undefined>} [env=process.env] - Environment dictionary.
 */
function warnIgnoredTopLevelOptions(rawCfg, hwMode, env = process.env) {
  if (!rawCfg || typeof rawCfg !== 'object') return;
  const cams = Array.isArray(rawCfg.cameras) ? rawCfg.cameras : [];
  const explicitHwDevice = readEnvString(env, 'BRIDGE_HWACCEL_DEVICE');
  const allDirect =
    cams.length > 0 &&
    cams.every((/** @type {unknown} */ cam) =>
      Boolean(cam && typeof cam === 'object' && hasDirectRtspUrl(/** @type {Record<string, unknown>} */ (cam)))
    );
  const hasExplicitSleepScreen = rawCfg.sleep_screen !== undefined;
  const topSleepScreen = hasExplicitSleepScreen ? normalizeSleepScreen(rawCfg.sleep_screen) : SLEEP_SCREENS.SNAPSHOT;
  const explicitMaskDetectorEnvKeys = collectExplicitEnvKeys(MASK_DETECTOR_ENV_KEYS, env);
  const hasExplicitMaskDetectorUrl = Boolean(readEnvString(env, MASK_DETECTOR_URL_ENV_KEY));
  const explicitMaskDetectorDependentEnvKeys = hasExplicitMaskDetectorUrl
    ? []
    : collectExplicitEnvKeys(MASK_DETECTOR_DEPENDENT_ENV_KEYS, env);
  const explicitRootFallbackDetector = readExplicitNonNoneFallback(rawCfg);
  const hasHttpMaskCamera =
    explicitMaskDetectorEnvKeys.length > 0 || explicitRootFallbackDetector ? hasAnyHttpMaskCamera(cams, rawCfg) : false;
  emitIgnoredOptionWarnings(IGNORED_TOP_OPTION_RULES, 'bridge', {
    rawCfg,
    cams,
    hwMode,
    explicitHwDevice,
    allDirect,
    hasExplicitSleepScreen,
    topSleepScreen,
    hasHttpMaskCamera,
    hasExplicitMaskDetectorUrl,
    explicitMaskDetectorEnvKeys,
    explicitMaskDetectorDependentEnvKeys,
    explicitRootFallbackDetector,
  });
}

module.exports = {
  bindActiveConfigDefaults,
  getActiveConfigDefaults,
  getEventPriority,
  buildTriggerSet,
  normalizeCardPosition,
  normalizeCardTheme,
  normalizeSleepScreen,
  resolveBatteryThresholds,
  resolveFrameRates,
  resolveTelemetryConfig,
  resolveCardConfig,
  resolveRootMaskTrackingConfig,
  resolveMaskTrackingConfig,
  resolvePrivacyMasksConfig,
  resolveCameraTriggers,
  resolveExplicitTriggerMetadata,
  resolveCameraMode,
  resolveCameraTimers,
  resolveHardwareRecordingConfig,
  IGNORED_CAMERA_OPTION_RULES,
  IGNORED_TOP_OPTION_RULES,
  warnIgnoredCameraModeOptions,
  warnIgnoredCameraCardOptions,
  warnIgnoredTopLevelOptions,
};
