// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Frigate motion/object mask synchronization: builds the bridge status card polygon payloads, applies them
 * through PUT /api/config/set, and tracks Frigate API connectivity.
 */
'use strict';

const {cfg, MASK_FRIGATE_MODES} = require('../../infra/config');
const {log, formatErrorMessage} = require('../../infra/logger');
const {ManagedTimer} = require('../../infra/timers');
const {
  readHttpErrorSnippet,
  FRIGATE_API_TIMEOUT_MS,
  UpstreamHealthTracker,
  EpisodeLogGate,
} = require('../../infra/upstream-health');

/** @typedef {import("../../infra/config/camera-config").NormalizedPolygon} NormalizedPolygon */
/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../domain/mask-states").NormalizedBox} NormalizedBox */
/** @typedef {import("../../domain/mask-states").ActivePrivacyMask} ActivePrivacyMask */

const FRIGATE_CONFIG_PUT_TIMEOUT_MS = 8000;
const ENCODER_RECONNECT_MASK_SYNC_DELAY_MS = 6000;
const MASK_SYNC_INTERVAL_MS = 60000;
const PRIVACY_MASK_SYNC_COOLDOWN_MS = 15000;
const PRIVACY_MASK_EDGE_DELTA_THRESHOLD = 0.025;
const PRIVACY_MASK_IOU_THRESHOLD = 0.92;
const MASK_NORMALIZED_COORD_DECIMALS = 3;
const POLYGON_COORD_ROUND_SCALE = 1e6;
const MIN_POLYGON_COORD_VALUES = 6;
const DEADBAND_FLOAT_EPSILON = 1e-9;
const FRIGATE_BRIDGE_MASK_KEY = 'eufy_bridge_card';
const FRIGATE_BRIDGE_MASK_FRIENDLY_NAME = 'Eufy Bridge Status Card';
const FRIGATE_PRIVACY_MASK_KEY_PREFIX = 'eufy_bridge_mask_';
const FRIGATE_PRIVACY_MASK_FRIENDLY_NAME_PREFIX = 'Eufy Bridge Privacy Mask: ';
const MAX_WARNED_MISSING_CAMERAS = 128;
const EMPTY_FRIGATE_MASK_SECTION = Object.freeze({hasBridgeMask: false, bridgeMask: null});
const MISSING_FRIGATE_CAMERA_MASKS = Object.freeze({
  found: false,
  cameraConfig: null,
  motion: EMPTY_FRIGATE_MASK_SECTION,
  objects: EMPTY_FRIGATE_MASK_SECTION,
});

/**
 * @typedef {Readonly<{
 *   requires_restart: number,
 *   update_topic: string,
 *   config_data: {
 *     cameras: Record<string, Record<string, { mask: Record<string, Record<string, unknown>|string> }>>
 *   }
 * }>} FrigateMaskEnvelope
 */

/**
 * @typedef {Readonly<{
 *   box: NormalizedBox,
 *   coordinates: string,
 *   friendlyName: string,
 * }>} DesiredPrivacyMaskEntry
 */

/**
 * @typedef {{
 *   lastPushAt: number,
 *   sections: {
 *     motion: Map<string, NormalizedBox>,
 *     objects: Map<string, NormalizedBox>,
 *   },
 * }} CameraPrivacyMaskSyncState
 */

/**
 * Clamps a numeric coordinate into `[0, 1]`.
 *
 * @param {number} val - Raw normalized coordinate.
 * @returns {number}
 */
function clampUnit(val) {
  return val <= 0 ? 0 : val >= 1 ? 1 : val;
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two normalized boxes `[x, y, w, h]`.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeBoxIoU(boxA, boxB) {
  const ix1 = Math.max(boxA[0], boxB[0]);
  const iy1 = Math.max(boxA[1], boxB[1]);
  const ix2 = Math.min(boxA[0] + boxA[2], boxB[0] + boxB[2]);
  const iy2 = Math.min(boxA[1] + boxA[3], boxB[1] + boxB[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) {
    return 0;
  }
  const union = boxA[2] * boxA[3] + boxB[2] * boxB[3] - inter;
  return union > 0 ? clampUnit(inter / union) : 0;
}

/**
 * Computes the maximum absolute edge delta across left, top, right, and bottom normalized edges.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeMaxEdgeDelta(boxA, boxB) {
  const dLeft = Math.abs(boxA[0] - boxB[0]);
  const dTop = Math.abs(boxA[1] - boxB[1]);
  const dRight = Math.abs(boxA[0] + boxA[2] - (boxB[0] + boxB[2]));
  const dBottom = Math.abs(boxA[1] + boxA[3] - (boxB[1] + boxB[3]));
  return Math.max(dLeft, dTop, dRight, dBottom);
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainMaskObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when a Frigate mask key is owned by the bridge's dynamic privacy-mask sync.
 *
 * @param {string} key - Named mask key in Frigate `motion.mask` or `objects.mask`.
 * @returns {boolean}
 */
function isBridgePrivacyMaskKey(key) {
  return key.startsWith(FRIGATE_PRIVACY_MASK_KEY_PREFIX) ? key.length > FRIGATE_PRIVACY_MASK_KEY_PREFIX.length : false;
}

/**
 * Converts a normalized `[x, y, w, h]` rectangle into Frigate's comma-separated normalized polygon string.
 *
 * @param {NormalizedBox} box - Normalized rectangle `[x, y, w, h]`.
 * @returns {string}
 */
function formatBoxToFrigatePolygon(box) {
  const x0 = clampUnit(box[0]).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
  const y0 = clampUnit(box[1]).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
  const x1 = clampUnit(box[0] + box[2]).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
  const y1 = clampUnit(box[1] + box[3]).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
  return x0 + ',' + y0 + ',' + x0 + ',' + y1 + ',' + x1 + ',' + y1 + ',' + x1 + ',' + y0;
}

/**
 * Formats an arbitrary N-point normalized polygon `[[x1, y1], [x2, y2], ...]` into Frigate's comma-separated
 * normalized coordinate string (`x1,y1,x2,y2,...`).
 *
 * @param {NormalizedPolygon} polygon - Normalized polygon vertices.
 * @returns {string}
 */
function formatPolygonToFrigateCoords(polygon) {
  /** @type {string[]} */
  const parts = [];
  for (let i = 0; i < polygon.length; i++) {
    parts.push(
      clampUnit(polygon[i][0]).toFixed(MASK_NORMALIZED_COORD_DECIMALS),
      clampUnit(polygon[i][1]).toFixed(MASK_NORMALIZED_COORD_DECIMALS)
    );
  }
  return parts.join(',');
}

/**
 * Extracts a single polygon coordinate string from Frigate's string or 1-element array mask representation.
 *
 * @param {unknown} coordinates - Candidate Frigate mask coordinates field.
 * @returns {string}
 */
function extractPolygonCoordString(coordinates) {
  if (typeof coordinates === 'string') {
    return coordinates;
  }
  return Array.isArray(coordinates) && coordinates.length === 1 && typeof coordinates[0] === 'string'
    ? coordinates[0]
    : '';
}

/**
 * Parses a Frigate normalized polygon string (or 1-element string array) into its bounding `[x, y, w, h]` box,
 * or returns `null` if malformed or degenerate.
 *
 * @param {unknown} coordinates - Frigate mask coordinates value.
 * @returns {NormalizedBox|null}
 */
function parseFrigatePolygonToBox(coordinates) {
  const raw = extractPolygonCoordString(coordinates).trim();
  if (!raw) {
    return null;
  }
  const parts = raw.split(',');
  if (parts.length < MIN_POLYGON_COORD_VALUES || parts.length % 2 !== 0) {
    return null;
  }
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const rawX = parts[i].trim();
    const rawY = parts[i + 1].trim();
    if (!rawX || !rawY) {
      return null;
    }
    const x = Number(rawX);
    const y = Number(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      return null;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const w = Math.round((maxX - minX) * POLYGON_COORD_ROUND_SCALE) / POLYGON_COORD_ROUND_SCALE;
  const h = Math.round((maxY - minY) * POLYGON_COORD_ROUND_SCALE) / POLYGON_COORD_ROUND_SCALE;
  return w > 0 && h > 0 ? Object.freeze([minX, minY, w, h]) : null;
}

/**
 * Returns true when `nextBox` differs enough from `syncedBox` to justify a Frigate mask update
 * (`>= 2.5%` max edge delta or `IoU < 0.92`, or when `syncedBox` is absent).
 *
 * @param {NormalizedBox|null} syncedBox - Currently active Frigate mask box (or `null` if missing/disabled).
 * @param {NormalizedBox} nextBox - Desired normalized box.
 * @returns {boolean}
 */
function exceedsFrigateMaskDeadband(syncedBox, nextBox) {
  if (!syncedBox) {
    return true;
  }
  const edgeDelta = computeMaxEdgeDelta(syncedBox, nextBox);
  if (edgeDelta + DEADBAND_FLOAT_EPSILON >= PRIVACY_MASK_EDGE_DELTA_THRESHOLD) {
    return true;
  }
  return computeBoxIoU(syncedBox, nextBox) + DEADBAND_FLOAT_EPSILON < PRIVACY_MASK_IOU_THRESHOLD;
}

/**
 * Formats the human-readable Frigate `friendly_name` for a bridge-owned privacy mask entry.
 *
 * @param {ActivePrivacyMask} mask - Active tracked privacy mask instance.
 * @returns {string}
 */
function formatPrivacyMaskFriendlyName(mask) {
  const suffix = mask.instanceIndex > 0 ? ' #' + String(mask.instanceIndex + 1) : '';
  return FRIGATE_PRIVACY_MASK_FRIENDLY_NAME_PREFIX + mask.id + suffix;
}

/**
 * @typedef {{
 *   onSeedOfflineSnapshots?: (cams: Camera[]) => void,
 * }} FrigateMasksHooks
 */

let isSyncingMasks = false;
let lastMaskCheckAt = Date.now();
/** @type {((cams: Camera[]) => void)|null} */
let onSeedOfflineSnapshotsHook = null;

/**
 * Returns the wired Frigate masks hook or throws loudly naming the missing hook.
 *
 * @template {Function} T
 * @param {T|null} hook - Currently wired hook reference.
 * @param {string} hookName - Missing hook property name reported in the error message.
 * @returns {T}
 */
function requireFrigateMasksHook(hook, hookName) {
  if (typeof hook !== 'function') {
    throw new Error('Frigate masks hook "' + hookName + '" is not configured (call configureFrigateMasksHooks)');
  }
  return hook;
}
const encoderReconnectMaskTimer = new ManagedTimer();
/** @type {Map<string, CameraPrivacyMaskSyncState>} */
const privacyMaskSyncStates = new Map();
const frigateHealth = new UpstreamHealthTracker({
  flagKey: 'frigateConnected',
  onFirstOutage: (/** @type {{ url: string, reason: string }} */ {url, reason}) =>
    log.warn('bridge', 'Frigate API unreachable (' + url + ', ' + reason + '), retrying periodically'),
  onRepeatOutage: (/** @type {{ url: string, reason: string }} */ {reason}) =>
    log.debug('bridge', 'could not fetch Frigate /api/config for card_frigate_mask: ' + reason),
  onRecovered: () =>
    log.info('bridge', 'Frigate API recovered after restart/outage, re-verifying motion & object masks'),
});
const missingCameraLogGate = new EpisodeLogGate({maxKeys: MAX_WARNED_MISSING_CAMERAS});

const isFrigateConnected = () => frigateHealth.isConnected();

/**
 * Returns the live Frigate privacy-mask synchronization summary for `camName` (`eufy_bridge_mask_*` counts
 * currently applied to Frigate `motion.mask` and `objects.mask`, plus Frigate API connectivity).
 *
 * @param {string} camName - Configured camera name.
 * @returns {Readonly<{
 *   connected: boolean,
 *   motionCount: number,
 *   objectsCount: number,
 *   lastPushAt: number|null,
 * }>}
 */
function getCameraPrivacyMaskSyncSummary(camName) {
  const state = privacyMaskSyncStates.get(camName);
  return Object.freeze({
    connected: isFrigateConnected(),
    motionCount: state ? state.sections.motion.size : 0,
    objectsCount: state ? state.sections.objects.size : 0,
    lastPushAt: state && state.lastPushAt > 0 ? state.lastPushAt : null,
  });
}

/**
 * Returns or initializes per-camera privacy mask sync state (cooldown timestamp and cached section boxes).
 *
 * @param {string} camName - Configured camera name.
 * @returns {CameraPrivacyMaskSyncState}
 */
function getCameraPrivacySyncState(camName) {
  let state = privacyMaskSyncStates.get(camName);
  if (!state) {
    state = {
      lastPushAt: 0,
      sections: {motion: new Map(), objects: new Map()},
    };
    privacyMaskSyncStates.set(camName, state);
  }
  return state;
}

/**
 * Configures runtime offline-snapshot recovery hooks for Frigate mask sync (wired from `src/app/wiring.js`).
 *
 * @param {FrigateMasksHooks} [hooks={}] - Snapshot-seeding callback.
 */
function configureFrigateMasksHooks(hooks = {}) {
  if (typeof hooks.onSeedOfflineSnapshots === 'function') {
    onSeedOfflineSnapshotsHook = hooks.onSeedOfflineSnapshots;
  }
}

/**
 * Resets configured Frigate mask sync hooks back to unwired defaults so unconfigured calls fail loudly.
 */
function resetFrigateMasksHooks() {
  onSeedOfflineSnapshotsHook = null;
}

/**
 * Resets cached missing-camera warning, privacy-mask cooldown, and API-outage flags for deterministic tests.
 */
function resetFrigateMaskSyncState() {
  encoderReconnectMaskTimer.clear();
  missingCameraLogGate.reset();
  privacyMaskSyncStates.clear();
  frigateHealth.reset();
  isSyncingMasks = false;
}

/**
 * Logs one warning per episode when a configured camera is absent from Frigate's cameras config.
 *
 * @param {Camera} cam - Camera missing from Frigate /api/config.
 * @param {boolean} [wantsCardSync=true] - Whether card_frigate_mask sync is active for this camera.
 */
function warnMissingFrigateCameraOnce(cam, wantsCardSync = true) {
  const camName = cam.getName();
  if (missingCameraLogGate.acquire(camName)) {
    const scopeLabel = wantsCardSync ? 'card_frigate_mask' : 'privacy mask';
    log.warn(
      cam,
      'camera "' + camName + '" not found in Frigate /api/config cameras; skipping ' + scopeLabel + ' sync'
    );
  }
}

/**
 * Builds the Frigate PUT /api/config/set JSON envelope for a dictionary of named masks in one section.
 *
 * @param {string} cameraName - Camera name in Frigate config.
 * @param {'motion'|'objects'} section - Frigate config section ('motion' or 'objects').
 * @param {Record<string, Record<string, unknown>|string>} maskEntries - Named mask objects or '' deletions.
 * @returns {FrigateMaskEnvelope}
 */
function buildFrigateMaskSectionEnvelope(cameraName, section, maskEntries) {
  return Object.freeze({
    requires_restart: 0,
    update_topic: 'config/cameras/' + cameraName + '/' + section,
    config_data: {
      cameras: {
        [cameraName]: {
          [section]: {
            mask: maskEntries,
          },
        },
      },
    },
  });
}

/**
 * Builds the Frigate PUT /api/config/set JSON envelope for updating or deleting eufy_bridge_card.
 *
 * @param {string} cameraName - Camera name in Frigate config.
 * @param {'motion'|'objects'} section - Frigate config section ('motion' or 'objects').
 * @param {Record<string, unknown>|string} maskEntry - Named mask object or '' to delete the key.
 * @returns {FrigateMaskEnvelope}
 */
function buildFrigateMaskEnvelope(cameraName, section, maskEntry) {
  return buildFrigateMaskSectionEnvelope(cameraName, section, {[FRIGATE_BRIDGE_MASK_KEY]: maskEntry});
}

/**
 * Builds the Frigate PUT /api/config/set JSON body for updating a camera's eufy_bridge_card mask.
 *
 * @param {string} cameraName - Camera name in Frigate config.
 * @param {'motion'|'objects'} section - Frigate config section ('motion' or 'objects').
 * @param {{ enabled: boolean, coordinates: string }} spec - Mask payload options:
 *   enabled (whether the mask is enabled) and coordinates (normalized polygon string).
 * @returns {FrigateMaskEnvelope}
 */
function buildFrigateMaskPayload(cameraName, section, spec) {
  return buildFrigateMaskEnvelope(cameraName, section, {
    friendly_name: FRIGATE_BRIDGE_MASK_FRIENDLY_NAME,
    enabled: spec.enabled,
    coordinates: spec.coordinates,
  });
}

/**
 * Builds the Frigate PUT /api/config/set JSON body for deleting only the bridge-created
 * eufy_bridge_card mask entry (leaving all user-defined masks intact).
 *
 * @param {string} cameraName - Camera name in Frigate config.
 * @param {'motion'|'objects'} section - Frigate config section ('motion' or 'objects').
 * @returns {FrigateMaskEnvelope}
 */
function buildFrigateMaskDeletePayload(cameraName, section) {
  return buildFrigateMaskEnvelope(cameraName, section, '');
}

/**
 * Checks whether an existing Frigate named mask entry matches the expected polygon and is enabled.
 *
 * @param {unknown} maskEntry - Frigate eufy_bridge_card object.
 * @param {string} expectedPoly - Expected normalized polygon string.
 * @returns {boolean}
 */
function isFrigateMaskIntact(maskEntry, expectedPoly) {
  return isPlainMaskObject(maskEntry) && maskEntry.enabled !== false
    ? maskEntry.coordinates === expectedPoly ||
        (Array.isArray(maskEntry.coordinates) &&
          maskEntry.coordinates.length === 1 &&
          maskEntry.coordinates[0] === expectedPoly)
    : false;
}

/**
 * Extracts narrowed bridge mask presence and entry for a single Frigate camera section ('motion' or 'objects').
 *
 * @param {unknown} camCfg - Candidate camera entry from Frigate `/api/config`.
 * @param {'motion'|'objects'} section - Frigate mask section name.
 * @returns {Readonly<{ hasBridgeMask: boolean, bridgeMask: Record<string, unknown>|null }>}
 */
function parseFrigateMaskSection(camCfg, section) {
  if (!isPlainMaskObject(camCfg)) {
    return EMPTY_FRIGATE_MASK_SECTION;
  }
  const sectionObj = camCfg[section];
  if (!isPlainMaskObject(sectionObj) || !isPlainMaskObject(sectionObj.mask)) {
    return EMPTY_FRIGATE_MASK_SECTION;
  }
  const maskDict = sectionObj.mask;
  const rawEntry = Object.hasOwn(maskDict, FRIGATE_BRIDGE_MASK_KEY) ? maskDict[FRIGATE_BRIDGE_MASK_KEY] : undefined;
  if (!rawEntry) {
    return EMPTY_FRIGATE_MASK_SECTION;
  }
  return Object.freeze({
    hasBridgeMask: true,
    bridgeMask: isPlainMaskObject(rawEntry) ? rawEntry : null,
  });
}

/**
 * Parses and narrows a Frigate `/api/config` JSON payload for one camera's `motion` and `objects` masks.
 *
 * @param {unknown} json - Parsed JSON body from `GET /api/config`.
 * @param {string} camName - Configured camera name.
 * @returns {Readonly<{
 *   found: false,
 *   cameraConfig: null,
 *   motion: Readonly<{ hasBridgeMask: false, bridgeMask: null }>,
 *   objects: Readonly<{ hasBridgeMask: false, bridgeMask: null }>,
 * }> | Readonly<{
 *   found: true,
 *   cameraConfig: Record<string, unknown>,
 *   motion: Readonly<{ hasBridgeMask: boolean, bridgeMask: Record<string, unknown>|null }>,
 *   objects: Readonly<{ hasBridgeMask: boolean, bridgeMask: Record<string, unknown>|null }>,
 * }>}
 */
function parseFrigateCameraMasks(json, camName) {
  if (!isPlainMaskObject(json) || !isPlainMaskObject(json.cameras) || !Object.hasOwn(json.cameras, camName)) {
    return MISSING_FRIGATE_CAMERA_MASKS;
  }
  const camCfg = json.cameras[camName];
  if (!isPlainMaskObject(camCfg)) {
    return MISSING_FRIGATE_CAMERA_MASKS;
  }
  return Object.freeze({
    found: true,
    cameraConfig: camCfg,
    motion: parseFrigateMaskSection(camCfg, 'motion'),
    objects: parseFrigateMaskSection(camCfg, 'objects'),
  });
}

/**
 * Deletes the bridge-created eufy_bridge_card mask entry from a single Frigate camera section.
 *
 * @param {Camera} cam - Camera state object.
 * @param {'motion'|'objects'} section - Frigate mask section ('motion' or 'objects').
 * @param {string} [frigateUrl=cfg.frigate_url] - Frigate base URL.
 * @returns {Promise<'deleted'|'failed'>}
 */
async function deleteFrigateMaskSection(cam, section, frigateUrl = cfg.frigate_url) {
  try {
    const deletePayload = buildFrigateMaskDeletePayload(cam.getName(), section);
    const res = await fetch(frigateUrl + '/api/config/set', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(FRIGATE_CONFIG_PUT_TIMEOUT_MS),
      body: JSON.stringify(deletePayload),
    });
    if (!res.ok) {
      const errText = await readHttpErrorSnippet(res);
      log.warn(cam, 'could not delete Frigate ' + section + '.mask (HTTP ' + res.status + '): ' + errText);
      return 'failed';
    }
    return 'deleted';
  } catch (err) {
    log.warn(cam, 'failed to delete Frigate ' + section + '.mask: ' + formatErrorMessage(err));
    return 'failed';
  }
}

/**
 * Synchronizes a single mask section ('motion' or 'objects') for a camera in Frigate via
 * PUT /api/config/set (requires_restart: 0).
 *
 * @param {Camera} cam - Camera state object.
 * @param {unknown} camCfg - Camera configuration object from Frigate /api/config.
 * @param {{ section: 'motion'|'objects', poly: string, frigateUrl?: string }} spec - Sync options:
 *   section ('motion' or 'objects'), poly (normalized polygon string, or '' to delete the bridge-created mask),
 *   and optional frigateUrl (Frigate base URL, default cfg.frigate_url).
 * @returns {Promise<'verified'|'applied'|'deleted'|'none'|'failed'>}
 */
async function syncSingleFrigateMaskSection(cam, camCfg, spec) {
  const {section, poly, frigateUrl = cfg.frigate_url} = spec;
  const camName = cam.getName();
  const sectionMasks = parseFrigateMaskSection(camCfg, section);

  if (!poly) {
    return sectionMasks.hasBridgeMask ? deleteFrigateMaskSection(cam, section, frigateUrl) : 'none';
  }

  if (isFrigateMaskIntact(sectionMasks.bridgeMask, poly)) {
    return 'verified';
  }
  if (cam.isMaskSectionAlreadySynced(section, poly)) {
    return 'verified';
  }

  try {
    const enablePayload = buildFrigateMaskPayload(camName, section, {enabled: true, coordinates: poly});
    const putRes = await fetch(frigateUrl + '/api/config/set', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(FRIGATE_CONFIG_PUT_TIMEOUT_MS),
      body: JSON.stringify(enablePayload),
    });

    if (putRes.ok) {
      return 'applied';
    }
    const errText = await readHttpErrorSnippet(putRes);
    log.warn(
      cam,
      'could not auto-apply Frigate ' +
        section +
        '.mask (HTTP ' +
        putRes.status +
        '): ' +
        errText +
        ' (calculated mask=' +
        poly +
        ')'
    );
    return 'failed';
  } catch (err) {
    log.warn(cam, 'error syncing Frigate ' + section + '.mask (' + poly + '): ' + formatErrorMessage(err));
    return 'failed';
  }
}

/**
 * Collects desired bridge-owned `eufy_bridge_mask_*` entries for a camera's `motion` and `objects` sections
 * from `cam.getPrivacyMasks().getActiveMasks()`.
 *
 * @param {Camera} cam - Camera instance.
 * @returns {{ motion: Map<string, DesiredPrivacyMaskEntry>, objects: Map<string, DesiredPrivacyMaskEntry> }}
 */
function collectDesiredPrivacyMasks(cam) {
  /** @type {Map<string, DesiredPrivacyMaskEntry>} */
  const motion = new Map();
  /** @type {Map<string, DesiredPrivacyMaskEntry>} */
  const objects = new Map();
  const tracker = cam.getPrivacyMasks();
  if (!tracker) {
    return {motion, objects};
  }
  const activeMasks = tracker.getActiveMasks();
  for (let i = 0; i < activeMasks.length; i++) {
    const mask = activeMasks[i];
    if (mask.frigateMask === MASK_FRIGATE_MODES.NONE) {
      continue;
    }
    const friendlyName = formatPrivacyMaskFriendlyName(mask);
    if (mask.frigateMask === MASK_FRIGATE_MODES.MOTION || mask.frigateMask === MASK_FRIGATE_MODES.BOTH) {
      const motionCoords = mask.coverPolygon
        ? formatPolygonToFrigateCoords(mask.coverPolygon)
        : formatBoxToFrigatePolygon(mask.coverBox);
      motion.set(
        mask.frigateKey,
        Object.freeze({
          box: mask.coverBox,
          coordinates: motionCoords,
          friendlyName,
        })
      );
    }
    if (mask.frigateMask === MASK_FRIGATE_MODES.OBJECTS || mask.frigateMask === MASK_FRIGATE_MODES.BOTH) {
      const objectsCoords = mask.frigatePolygon
        ? formatPolygonToFrigateCoords(mask.frigatePolygon)
        : formatBoxToFrigatePolygon(mask.frigateBox);
      objects.set(
        mask.frigateKey,
        Object.freeze({
          box: mask.frigateBox,
          coordinates: objectsCoords,
          friendlyName,
        })
      );
    }
  }
  return {motion, objects};
}

/**
 * Returns true when a camera currently has at least one active privacy mask targeting Frigate `motion` or `objects`.
 *
 * @param {Camera} cam - Camera instance.
 * @returns {boolean}
 */
function hasDesiredPrivacyFrigateMasks(cam) {
  const tracker = cam.getPrivacyMasks();
  return tracker ? tracker.getActiveMasks().some((m) => m.frigateMask !== MASK_FRIGATE_MODES.NONE) : false;
}

/**
 * Extracts all bridge-owned `eufy_bridge_mask_*` keys from one Frigate camera section (`motion` or `objects`),
 * leaving user-defined masks and `eufy_bridge_card` untouched.
 *
 * @param {unknown} camCfg - Camera configuration object from Frigate `/api/config`.
 * @param {'motion'|'objects'} section - Frigate mask section name.
 * @returns {{ hasMaskDict: boolean, entries: Map<string, Record<string, unknown>|null> }}
 */
function extractExistingPrivacyMasks(camCfg, section) {
  /** @type {Map<string, Record<string, unknown>|null>} */
  const entries = new Map();
  if (!isPlainMaskObject(camCfg)) {
    return {hasMaskDict: false, entries};
  }
  const sectionObj = camCfg[section];
  if (!isPlainMaskObject(sectionObj) || !isPlainMaskObject(sectionObj.mask)) {
    return {hasMaskDict: false, entries};
  }
  const maskDict = sectionObj.mask;
  for (const [key, rawEntry] of Object.entries(maskDict)) {
    if (isBridgePrivacyMaskKey(key) && rawEntry) {
      entries.set(key, isPlainMaskObject(rawEntry) ? rawEntry : null);
    }
  }
  return {hasMaskDict: true, entries};
}

/**
 * Resolves the active box currently enforced by Frigate for deadband comparison (`null` if missing or disabled).
 *
 * @param {Record<string, unknown>|null|undefined} existingEntry - Current Frigate entry (undefined if absent).
 * @param {NormalizedBox|null} cachedBox - Last pushed box cached in memory for sections omitted by Frigate.
 * @param {boolean} hasMaskDict - Whether Frigate returned a named mask dictionary for this section.
 * @returns {NormalizedBox|null}
 */
function resolveSyncedPrivacyBox(existingEntry, cachedBox, hasMaskDict) {
  if (existingEntry !== undefined) {
    if (!isPlainMaskObject(existingEntry) || existingEntry.enabled === false) {
      return null;
    }
    return parseFrigatePolygonToBox(existingEntry.coordinates);
  }
  return !hasMaskDict ? cachedBox : null;
}

/**
 * Computes the `PUT /api/config/set` mask patch for one section's `eufy_bridge_mask_*` keys, applying deadband
 * filtering on updates and scheduling `""` deletions for orphaned bridge-owned privacy mask keys.
 *
 * @param {Map<string, DesiredPrivacyMaskEntry>} desiredMap - Desired active privacy masks for this section.
 * @param {{ hasMaskDict: boolean, entries: Map<string, Record<string, unknown>|null> }} existingInfo - Frigate state.
 * @param {Map<string, NormalizedBox>} cachedSectionMap - Cached synced boxes for this section.
 * @returns {{
 *   patch: Record<string, Record<string, unknown>|string>,
 *   appliedKeys: string[],
 *   deletedKeys: string[],
 *   nextSyncedBoxes: Map<string, NormalizedBox>,
 * }}
 */
function buildPrivacyMaskSectionPatch(desiredMap, existingInfo, cachedSectionMap) {
  /** @type {Record<string, Record<string, unknown>|string>} */
  const patch = {};
  /** @type {string[]} */
  const appliedKeys = [];
  /** @type {string[]} */
  const deletedKeys = [];
  /** @type {Map<string, NormalizedBox>} */
  const nextSyncedBoxes = new Map();

  for (const [key, desired] of desiredMap) {
    const existingEntry = existingInfo.entries.has(key) ? existingInfo.entries.get(key) : undefined;
    if (existingEntry && isFrigateMaskIntact(existingEntry, desired.coordinates)) {
      nextSyncedBoxes.set(key, desired.box);
      continue;
    }
    const cachedBox = cachedSectionMap.get(key) ?? null;
    const syncedBox = resolveSyncedPrivacyBox(existingEntry, cachedBox, existingInfo.hasMaskDict);
    if (!exceedsFrigateMaskDeadband(syncedBox, desired.box)) {
      nextSyncedBoxes.set(key, syncedBox || desired.box);
      continue;
    }
    patch[key] = {
      friendly_name: desired.friendlyName,
      enabled: true,
      coordinates: desired.coordinates,
    };
    appliedKeys.push(key);
    nextSyncedBoxes.set(key, desired.box);
  }

  for (const existingKey of existingInfo.entries.keys()) {
    if (!desiredMap.has(existingKey)) {
      patch[existingKey] = '';
      deletedKeys.push(existingKey);
    }
  }

  return {patch, appliedKeys, deletedKeys, nextSyncedBoxes};
}

/**
 * Returns true when a camera's privacy-mask Frigate writes are within the `>= 15s` per-camera sync cooldown.
 *
 * @param {CameraPrivacyMaskSyncState} state - Per-camera privacy mask sync state.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {boolean} forceResync - Whether this sync pass bypasses cooldown.
 * @returns {boolean}
 */
function isPrivacyMaskSyncInCooldown(state, now, forceResync) {
  return !forceResync && state.lastPushAt > 0 && now >= state.lastPushAt
    ? now - state.lastPushAt < PRIVACY_MASK_SYNC_COOLDOWN_MS
    : false;
}

/**
 * Sends a single batched `PUT /api/config/set` for one camera section's `eufy_bridge_mask_*` updates/deletions.
 *
 * @param {Camera} cam - Camera instance.
 * @param {'motion'|'objects'} section - Frigate config section ('motion' or 'objects').
 * @param {{ patch: Record<string, Record<string, unknown>|string>, frigateUrl: string }} spec - Patch & endpoint.
 * @returns {Promise<boolean>} True on HTTP 2xx, false otherwise.
 */
async function applyPrivacyMaskSectionPatch(cam, section, spec) {
  try {
    const payload = buildFrigateMaskSectionEnvelope(cam.getName(), section, spec.patch);
    const res = await fetch(spec.frigateUrl + '/api/config/set', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(FRIGATE_CONFIG_PUT_TIMEOUT_MS),
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      return true;
    }
    const errText = await readHttpErrorSnippet(res);
    log.warn(cam, 'could not sync Frigate ' + section + '.mask privacy masks (HTTP ' + res.status + '): ' + errText);
    return false;
  } catch (err) {
    log.warn(cam, 'error syncing Frigate ' + section + '.mask privacy masks: ' + formatErrorMessage(err));
    return false;
  }
}

/**
 * Synchronizes bridge-owned `eufy_bridge_mask_*` polygons and removes orphaned privacy mask keys for one camera,
 * enforcing deadband and `>= 15s` per-camera cooldown completely independently of `card_frigate_mask`.
 *
 * @param {Camera} cam - Camera instance.
 * @param {Record<string, unknown>} camCfg - Camera entry from Frigate `/api/config`.
 * @param {{ frigateUrl: string, now: number, forceResync: boolean }} spec - Sync timing and endpoint options.
 * @returns {Promise<boolean>} True if at least one privacy mask section was updated or cleaned up.
 */
async function syncCameraPrivacyMasks(cam, camCfg, spec) {
  const desired = collectDesiredPrivacyMasks(cam);
  const state = getCameraPrivacySyncState(cam.getName());
  const motionDiff = buildPrivacyMaskSectionPatch(
    desired.motion,
    extractExistingPrivacyMasks(camCfg, 'motion'),
    state.sections.motion
  );
  const objectsDiff = buildPrivacyMaskSectionPatch(
    desired.objects,
    extractExistingPrivacyMasks(camCfg, 'objects'),
    state.sections.objects
  );
  const motionDirty = motionDiff.appliedKeys.length > 0 || motionDiff.deletedKeys.length > 0;
  const objectsDirty = objectsDiff.appliedKeys.length > 0 || objectsDiff.deletedKeys.length > 0;

  if (!motionDirty && !objectsDirty) {
    state.sections.motion = motionDiff.nextSyncedBoxes;
    state.sections.objects = objectsDiff.nextSyncedBoxes;
    return false;
  }
  if (isPrivacyMaskSyncInCooldown(state, spec.now, spec.forceResync)) {
    log.debug(cam, 'deferring Frigate privacy mask sync (per-camera cooldown active)');
    return false;
  }

  let anySynced = false;
  /** @type {string[]} */
  const appliedSummary = [];
  /** @type {string[]} */
  const deletedSummary = [];

  if (motionDirty) {
    const ok = await applyPrivacyMaskSectionPatch(cam, 'motion', {
      patch: motionDiff.patch,
      frigateUrl: spec.frigateUrl,
    });
    if (ok) {
      state.sections.motion = motionDiff.nextSyncedBoxes;
      anySynced = true;
      appliedSummary.push(...motionDiff.appliedKeys.map((k) => 'motion:' + k));
      deletedSummary.push(...motionDiff.deletedKeys.map((k) => 'motion:' + k));
    }
  } else {
    state.sections.motion = motionDiff.nextSyncedBoxes;
  }

  if (objectsDirty) {
    const ok = await applyPrivacyMaskSectionPatch(cam, 'objects', {
      patch: objectsDiff.patch,
      frigateUrl: spec.frigateUrl,
    });
    if (ok) {
      state.sections.objects = objectsDiff.nextSyncedBoxes;
      anySynced = true;
      appliedSummary.push(...objectsDiff.appliedKeys.map((k) => 'objects:' + k));
      deletedSummary.push(...objectsDiff.deletedKeys.map((k) => 'objects:' + k));
    }
  } else {
    state.sections.objects = objectsDiff.nextSyncedBoxes;
  }

  if (anySynced) {
    state.lastPushAt = spec.now;
    const parts = [];
    if (appliedSummary.length > 0) {
      parts.push('applied=[' + appliedSummary.join(', ') + ']');
    }
    if (deletedSummary.length > 0) {
      parts.push('deleted=[' + deletedSummary.join(', ') + ']');
    }
    log.info(cam, 'synced Frigate privacy masks (' + parts.join(', ') + ')');
  }
  return anySynced;
}

/**
 * Synchronizes the `eufy_bridge_card` motion and object masks for one camera against parsed Frigate config.
 *
 * @param {Camera} cam - Camera instance.
 * @param {{
 *   found: true,
 *   cameraConfig: Record<string, unknown>,
 *   motion: Readonly<{ hasBridgeMask: boolean, bridgeMask: Record<string, unknown>|null }>,
 *   objects: Readonly<{ hasBridgeMask: boolean, bridgeMask: Record<string, unknown>|null }>,
 * }} parsedMasks - Parsed Frigate camera masks.
 * @param {string} frigateUrl - Frigate base URL.
 * @returns {Promise<boolean>} True if at least one card mask section was newly applied.
 */
async function syncCameraCardMasks(cam, parsedMasks, frigateUrl) {
  const card = cam.getCard();
  const poly = card.computeMaskPolygon();

  const masksIntact =
    isFrigateMaskIntact(parsedMasks.motion.bridgeMask, poly) &&
    (isFrigateMaskIntact(parsedMasks.objects.bridgeMask, poly) || cam.isMaskSectionAlreadySynced('objects', poly));

  if (card.isMaskSynced(poly, masksIntact)) {
    return false;
  }

  const motionStatus = await syncSingleFrigateMaskSection(cam, parsedMasks.cameraConfig, {
    section: 'motion',
    poly,
    frigateUrl,
  });
  const objectStatus = await syncSingleFrigateMaskSection(cam, parsedMasks.cameraConfig, {
    section: 'objects',
    poly,
    frigateUrl,
  });

  if (!poly) {
    if (motionStatus !== 'failed' && objectStatus !== 'failed') {
      card.resetMaskSync();
    }
    if (motionStatus === 'deleted' || objectStatus === 'deleted') {
      log.info(
        cam,
        'deleted Frigate motion & object masks ' +
          FRIGATE_BRIDGE_MASK_KEY +
          ' (card is ' +
          card.formatPlacementSummary('/') +
          ')'
      );
    }
    return false;
  }

  if (motionStatus === 'failed' || objectStatus === 'failed') {
    return false;
  }
  card.markMaskSynced(poly);
  const wasApplied = motionStatus === 'applied' || objectStatus === 'applied';
  const actionVerb = wasApplied ? 'auto-applied' : 'verified';
  const logMaskFn = wasApplied ? log.info : log.debug;
  logMaskFn(
    cam,
    actionVerb +
      ' Frigate motion & object masks eufy_bridge_card (' +
      card.formatPlacementSummary('@') +
      ' -> ' +
      poly +
      ')'
  );
  return wasApplied;
}

/**
 * Synchronizes both status-card (`eufy_bridge_card`) and dynamic privacy (`eufy_bridge_mask_*`) masks
 * for one camera against fetched Frigate config.
 *
 * @param {Camera} cam - Camera instance.
 * @param {unknown} frigateCfg - Parsed Frigate /api/config payload.
 * @param {{ frigateUrl: string, now: number, forceResync: boolean }} spec - Sync timing and endpoint options.
 * @returns {Promise<boolean>} True if at least one status-card mask section was newly applied.
 */
async function syncCameraFrigateMasks(cam, frigateCfg, spec) {
  const wantsCardSync = cam.getCard().hasAutoFrigateMask();
  const camName = cam.getName();
  const parsedMasks = parseFrigateCameraMasks(frigateCfg, camName);
  if (!parsedMasks.found) {
    if (wantsCardSync || hasDesiredPrivacyFrigateMasks(cam)) {
      warnMissingFrigateCameraOnce(cam, wantsCardSync);
    }
    return false;
  }
  missingCameraLogGate.clearKey(camName);

  const cardApplied = wantsCardSync ? await syncCameraCardMasks(cam, parsedMasks, spec.frigateUrl) : false;
  await syncCameraPrivacyMasks(cam, parsedMasks.cameraConfig, spec);
  return cardApplied;
}

/**
 * Automatically synchronizes each camera's status-card (`eufy_bridge_card`) and dynamic privacy
 * (`eufy_bridge_mask_*`) motion.mask and objects.mask entries into Frigate via Frigate's HTTP API
 * (GET /api/config + PUT /api/config/set).
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {{
 *   forceResync?: boolean,
 *   shuttingDown?: boolean,
 *   frigateUrl?: string,
 *   now?: number,
 *   onSeedOfflineSnapshots?: (cams: Camera[]) => void,
 * }} [opts={}] -
 *   Sync options: forceResync (whether to clear cached polygons/cooldowns and re-verify all cameras),
 *   shuttingDown (whether the bridge is shutting down), frigateUrl (Frigate base URL, default cfg.frigate_url),
 *   optional now (epoch timestamp in ms for deterministic cooldown checks), and optional onSeedOfflineSnapshots
 *   override invoked on Frigate recovery or mask reapply.
 */
async function syncFrigateMotionMasks(cams, opts = {}) {
  const forceResync = Boolean(opts.forceResync);
  const shuttingDown = Boolean(opts.shuttingDown);
  const frigateUrl = opts.frigateUrl ?? cfg.frigate_url;
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const seedOfflineSnapshots =
    typeof opts.onSeedOfflineSnapshots === 'function' ? opts.onSeedOfflineSnapshots : onSeedOfflineSnapshotsHook;

  if (isSyncingMasks || shuttingDown || !frigateUrl) {
    return;
  }
  if (cams.length === 0) {
    if (frigateHealth.isDown()) {
      frigateHealth.reset(cams);
    }
    return;
  }
  isSyncingMasks = true;
  lastMaskCheckAt = Date.now();
  try {
    const hadPriorMaskSync = cams.some((c) => c.getCard().hasSyncedMaskPolygon());
    let anyMaskReapplied = false;
    if (forceResync) {
      missingCameraLogGate.reset();
      privacyMaskSyncStates.clear();
      for (const c of cams) {
        const card = c.getCard();
        card.resetMaskSync();
      }
    }
    let frigateCfg = null;
    try {
      const r = await fetch(frigateUrl + '/api/config', {signal: AbortSignal.timeout(FRIGATE_API_TIMEOUT_MS)});
      if (!r.ok) {
        const snippet = await readHttpErrorSnippet(r);
        frigateHealth.markDown(cams, {
          url: frigateUrl,
          reason: 'HTTP ' + r.status + (snippet ? ': ' + snippet : ''),
        });
        return;
      }
      frigateCfg = await r.json();
    } catch (err) {
      frigateHealth.markDown(cams, {url: frigateUrl, reason: formatErrorMessage(err)});
      return;
    }

    const wasFrigateApiDown = frigateHealth.markHealthy(cams);
    lastMaskCheckAt = Date.now();
    const syncSpec = {frigateUrl, now, forceResync};
    for (const cam of cams) {
      const applied = await syncCameraFrigateMasks(cam, frigateCfg, syncSpec);
      anyMaskReapplied = anyMaskReapplied || applied;
    }
    if (wasFrigateApiDown || (hadPriorMaskSync && anyMaskReapplied)) {
      requireFrigateMasksHook(seedOfflineSnapshots, 'onSeedOfflineSnapshots')(cams);
    }
  } finally {
    isSyncingMasks = false;
  }
}

/**
 * Marks Frigate's API as down and schedules a mask re-verification after recovery.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {() => boolean} isShuttingDownFn - Callback returning shutdown state.
 */
function handleEncoderReconnectMaskSync(cams, isShuttingDownFn) {
  frigateHealth.markDownSilent(cams);
  encoderReconnectMaskTimer.after(ENCODER_RECONNECT_MASK_SYNC_DELAY_MS, () => {
    if (!isShuttingDownFn()) {
      void syncFrigateMotionMasks(cams, {forceResync: true, shuttingDown: isShuttingDownFn()});
    }
  });
}

/**
 * Runs the periodic 60s mask drift check if due.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {number} now - Current epoch timestamp.
 * @param {boolean} shuttingDown - Whether the bridge is shutting down.
 */
function checkPeriodicMaskSync(cams, now, shuttingDown) {
  if (now - lastMaskCheckAt >= MASK_SYNC_INTERVAL_MS) {
    lastMaskCheckAt = now;
    void syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown});
  }
}

module.exports = {
  PRIVACY_MASK_SYNC_COOLDOWN_MS,
  PRIVACY_MASK_EDGE_DELTA_THRESHOLD,
  PRIVACY_MASK_IOU_THRESHOLD,
  configureFrigateMasksHooks,
  resetFrigateMasksHooks,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  resetFrigateMaskSyncState,
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  formatBoxToFrigatePolygon,
  parseFrigatePolygonToBox,
  exceedsFrigateMaskDeadband,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  syncSingleFrigateMaskSection,
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  checkPeriodicMaskSync,
};
