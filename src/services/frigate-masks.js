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

const {cfg} = require('../config');
const {log, formatErrorMessage} = require('../logger');
const {ManagedTimer} = require('../domain/timers');
const {seedOfflineCameraSnapshots} = require('../media/encoder');
const {
  readHttpErrorSnippet,
  FRIGATE_API_TIMEOUT_MS,
  UpstreamHealthTracker,
  EpisodeLogGate,
} = require('./upstream-health');

/** @typedef {import("../domain/camera").Camera} Camera */

const FRIGATE_CONFIG_PUT_TIMEOUT_MS = 8000;
const ENCODER_RECONNECT_MASK_SYNC_DELAY_MS = 6000;
const MASK_SYNC_INTERVAL_MS = 60000;
const FRIGATE_BRIDGE_MASK_KEY = 'eufy_bridge_card';
const FRIGATE_BRIDGE_MASK_FRIENDLY_NAME = 'Eufy Bridge Status Card';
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
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainMaskObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

let isSyncingMasks = false;
let lastMaskCheckAt = Date.now();
const encoderReconnectMaskTimer = new ManagedTimer();
const frigateHealth = new UpstreamHealthTracker({
  flagKey: 'frigateConnected',
  onFirstOutage: (/** @type {{ url: string, reason: string }} */ {url, reason}) =>
    log.warn('bridge', 'Frigate API unreachable (' + url + ', ' + reason + '), retrying periodically'),
  onRepeatOutage: (/** @type {{ url: string, reason: string }} */ {reason}) =>
    log.debug('bridge', 'could not fetch Frigate /api/config for auto_frigate_mask: ' + reason),
  onRecovered: () =>
    log.info('bridge', 'Frigate API recovered after restart/outage, re-verifying motion & object masks'),
});
const missingCameraLogGate = new EpisodeLogGate({maxKeys: MAX_WARNED_MISSING_CAMERAS});

const isFrigateConnected = () => frigateHealth.isConnected();

/**
 * Resets cached missing-camera warning and API-outage flags for deterministic tests.
 */
function resetFrigateMaskSyncState() {
  encoderReconnectMaskTimer.clear();
  missingCameraLogGate.reset();
  frigateHealth.reset();
  isSyncingMasks = false;
}

/**
 * Logs one warning per episode when a configured camera is absent from Frigate's cameras config.
 *
 * @param {Camera} cam - Camera missing from Frigate /api/config.
 */
function warnMissingFrigateCameraOnce(cam) {
  const camName = cam.getName();
  if (missingCameraLogGate.acquire(camName)) {
    log.warn(cam, 'camera "' + camName + '" not found in Frigate /api/config cameras; skipping auto_frigate_mask sync');
  }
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
  return Object.freeze({
    requires_restart: 0,
    update_topic: 'config/cameras/' + cameraName + '/' + section,
    config_data: {
      cameras: {
        [cameraName]: {
          [section]: {
            mask: {
              [FRIGATE_BRIDGE_MASK_KEY]: maskEntry,
            },
          },
        },
      },
    },
  });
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
 * Synchronizes both motion and object masks for one camera against fetched Frigate config.
 *
 * @param {Camera} cam - Camera instance.
 * @param {unknown} frigateCfg - Parsed Frigate /api/config payload.
 * @param {string} frigateUrl - Frigate base URL.
 * @returns {Promise<boolean>} True if at least one mask section was newly applied.
 */
async function syncCameraFrigateMasks(cam, frigateCfg, frigateUrl) {
  const card = cam.getCard();
  if (!card.hasAutoFrigateMask()) {
    return false;
  }
  const poly = card.computeMaskPolygon();
  const camName = cam.getName();
  const parsedMasks = parseFrigateCameraMasks(frigateCfg, camName);
  if (!parsedMasks.found) {
    warnMissingFrigateCameraOnce(cam);
    return false;
  }
  missingCameraLogGate.clearKey(camName);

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
 * Automatically synchronizes each camera's calculated corner status card motion.mask and
 * objects.mask into Frigate via Frigate's HTTP API (GET /api/config + PUT /api/config/set).
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {{ forceResync?: boolean, shuttingDown?: boolean, frigateUrl?: string }|boolean} [opts={}] - Sync options:
 *   forceResync (whether to clear cached polygons and re-verify all cameras), shuttingDown (whether the bridge is
 *   shutting down), and frigateUrl (Frigate base URL, default cfg.frigate_url).
 */
async function syncFrigateMotionMasks(cams, opts = {}) {
  const isLegacyPositional = typeof opts === 'boolean';
  const forceResync = isLegacyPositional ? opts : Boolean(opts.forceResync);
  const shuttingDown = isLegacyPositional ? Boolean(arguments[2]) : Boolean(opts.shuttingDown);
  const frigateUrl =
    (isLegacyPositional ? (typeof arguments[3] === 'string' ? arguments[3] : undefined) : opts.frigateUrl) ??
    cfg.frigate_url;

  if (isSyncingMasks || shuttingDown || !frigateUrl) {
    return;
  }
  if (!cams.some((c) => c.getCard().hasAutoFrigateMask())) {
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
    for (const cam of cams) {
      const applied = await syncCameraFrigateMasks(cam, frigateCfg, frigateUrl);
      anyMaskReapplied = anyMaskReapplied || applied;
    }
    if (wasFrigateApiDown || (hadPriorMaskSync && anyMaskReapplied)) {
      seedOfflineCameraSnapshots(cams);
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
  isFrigateConnected,
  resetFrigateMaskSyncState,
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  syncSingleFrigateMaskSection,
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  checkPeriodicMaskSync,
};
