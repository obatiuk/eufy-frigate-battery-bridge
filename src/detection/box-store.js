// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Injectable persisted privacy-mask box store backed by `node:fs/promises` atomic temp-file + rename
 * writes, plus deterministic cache filename and JSON schema serialization/parsing helpers.
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const {CameraConfig} = require('../infra/config');
const {log} = require('../infra/logger');
const {MASK_BOX_STATUSES} = require('../domain/mask-states');
const {normalizeBox, normalizePolygon} = require('./geometry');

/** @typedef {import('../infra/config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./locators/contract').NormalizedBox} NormalizedBox */

/**
 * @typedef {{
 *   read: (filePath: string) => Promise<string|null|undefined>,
 *   writeAtomic: (filePath: string, text: string) => Promise<void>,
 * }} BoxStore
 */

/**
 * @typedef {{
 *   box: NormalizedBox,
 *   polygon: NormalizedPolygon|null,
 *   score: number,
 *   detector: string,
 *   updatedAt: number,
 * }} PersistedMaskEntry
 */

/**
 * @typedef {{
 *   config: { id: string, polygon: NormalizedPolygon|null },
 *   status: string,
 *   instances: ReadonlyArray<{
 *     box: NormalizedBox,
 *     polygon: NormalizedPolygon,
 *     score: number,
 *     detector: string,
 *     updatedAt: number,
 *   }>,
 * }} PersistableMaskRecord
 */

const CACHE_SCHEMA_VERSION = 1;
const CACHE_FILE_SUFFIX = '_privacy_masks.json';
const CACHE_TEMP_INFIX = '.tmp.';
const NAME_SERIAL_SEP = '_';
const UTF8_ENCODING = 'utf8';
const JSON_INDENT = 2;

const ignoreFsError = () => {};

/**
 * Creates a filesystem-backed `BoxStore` using `node:fs/promises` that returns `null` when a cache
 * file is missing/unreadable and writes atomically via `mkdir` + temp file + `rename` + cleanup.
 *
 * @returns {Readonly<{
 *   read: (filePath: string) => Promise<string|null>,
 *   writeAtomic: (filePath: string, text: string) => Promise<void>,
 * }>}
 */
function createFileBoxStore() {
  let saveSeq = 0;

  return Object.freeze({
    async read(filePath) {
      try {
        return await fsp.readFile(filePath, UTF8_ENCODING);
      } catch {
        // Missing or unreadable cache file is expected on cold start.
        return null;
      }
    },

    async writeAtomic(filePath, text) {
      saveSeq += 1;
      const tempFile = filePath + CACHE_TEMP_INFIX + String(process.pid) + '.' + String(saveSeq);
      try {
        await fsp.mkdir(path.dirname(filePath), {recursive: true});
        await fsp.writeFile(tempFile, text, UTF8_ENCODING);
        await fsp.rename(tempFile, filePath);
      } finally {
        await fsp.rm(tempFile, {force: true}).catch(ignoreFsError);
      }
    },
  });
}

/**
 * Resolves the deterministic mask cache filename for a camera (`<name>_privacy_masks.json` or
 * `<name>_<serial>_privacy_masks.json`).
 *
 * @param {unknown} camConfig - Camera or CameraConfig object.
 * @returns {string}
 */
function resolveMaskCacheFileName(camConfig) {
  const {name, serial} = CameraConfig.normalizeIdentity(camConfig);
  const stem = serial && serial !== name ? name + NAME_SERIAL_SEP + serial : name || serial;
  return stem + CACHE_FILE_SUFFIX;
}

/**
 * Resolves the persistence filename and full path when persistence is enabled (`cacheDir` non-empty or
 * custom store injected), or returns `null` when persistence is disabled.
 *
 * @param {unknown} camConfig - Camera or CameraConfig object.
 * @param {string} cacheDir - Configured cache directory.
 * @param {boolean} hasCustomStore - True when a custom store was injected.
 * @returns {{ fileName: string, filePath: string }|null}
 */
function resolveMaskCacheLocation(camConfig, cacheDir, hasCustomStore) {
  if (!cacheDir && !hasCustomStore) {
    return null;
  }
  const fileName = resolveMaskCacheFileName(camConfig);
  return {fileName, filePath: cacheDir ? path.join(cacheDir, fileName) : fileName};
}

/**
 * Parses and validates a persisted JSON cache file, returning a map of mask IDs to normalized entries
 * when schema version and config fingerprint match, or `null` otherwise.
 *
 * @param {string} rawText - Raw JSON file contents.
 * @param {string} expectedFingerprint - Expected SHA-256 mask config fingerprint.
 * @param {unknown} [logScope] - Optional camera log scope for corrupt JSON debug diagnostics.
 * @returns {Map<string, PersistedMaskEntry[]>|null}
 */
function parsePersistedMaskPayload(rawText, expectedFingerprint, logScope) {
  /** @type {unknown} */
  let decoded;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    if (logScope) {
      log.debug(logScope, 'ignoring corrupt privacy mask cache JSON');
    }
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null;
  }
  const obj = /** @type {Record<string, unknown>} */ (decoded);
  if (obj.version !== CACHE_SCHEMA_VERSION || obj.fingerprint !== expectedFingerprint) {
    return null;
  }
  if (!obj.masks || typeof obj.masks !== 'object' || Array.isArray(obj.masks)) {
    return null;
  }
  const masksObj = /** @type {Record<string, unknown>} */ (obj.masks);
  /** @type {Map<string, PersistedMaskEntry[]>} */
  const restored = new Map();
  for (const [id, rawList] of Object.entries(masksObj)) {
    if (!Array.isArray(rawList)) {
      continue;
    }
    /** @type {PersistedMaskEntry[]} */
    const validList = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const entry = /** @type {Record<string, unknown>} */ (item);
      const box = normalizeBox(entry.box);
      if (!box) {
        continue;
      }
      const polygon = normalizePolygon(entry.polygon);
      validList.push({
        box,
        polygon,
        score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0,
        detector: typeof entry.detector === 'string' ? entry.detector : '',
        updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      });
    }
    if (validList.length > 0) {
      restored.set(id, validList);
    }
  }
  return restored;
}

/**
 * Serializes currently locked boxes and polygons into the versioned, fingerprint-keyed JSON persistence payload.
 *
 * @param {ReadonlyArray<PersistableMaskRecord>} records - Runtime mask records.
 * @param {string} fingerprint - Current camera mask config fingerprint.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function serializePersistedMaskPayload(records, fingerprint, now) {
  /** @type {Record<string, Array<{
   *   box: NormalizedBox,
   *   polygon?: NormalizedPolygon,
   *   score: number,
   *   detector: string,
   *   updatedAt: number,
   * }>>} */
  const masks = {};
  for (const rec of records) {
    if (rec.status !== MASK_BOX_STATUSES.LOCKED || rec.instances.length === 0) {
      continue;
    }
    masks[rec.config.id] = rec.instances.map((inst) => ({
      box: inst.box,
      ...(rec.config.polygon ? {polygon: inst.polygon} : {}),
      score: inst.score,
      detector: inst.detector,
      updatedAt: inst.updatedAt,
    }));
  }
  return JSON.stringify(
    {
      version: CACHE_SCHEMA_VERSION,
      fingerprint,
      updatedAt: now,
      masks,
    },
    null,
    JSON_INDENT
  );
}

module.exports = {
  createFileBoxStore,
  resolveMaskCacheFileName,
  resolveMaskCacheLocation,
  parsePersistedMaskPayload,
  serializePersistedMaskPayload,
};
