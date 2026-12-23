// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * eufy-security-ws HomeBase local database query record parser: extracts canonical RecordingRecord
 * descriptors from .zxvideo / crop_local_path / thumb_path rows across schema key-alias tuples.
 */
'use strict';

/** @typedef {import("../contract").RecordingRecord} RecordingRecord */
/** @typedef {import("./ws-transport").EufyWsEventPayload} EufyWsEventPayload */

const MS_PER_SECOND = 1000;
const EPOCH_MS_THRESHOLD = 100000000000;
const NUMERIC_TIMESTAMP_REGEX = /^\d+(?:\.\d+)?$/;
const STORAGE_PATH_TIMESTAMP_REGEX = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/;
const CROP_LOCAL_PATH_REGEX = /^(.*\/(\d{14}))\/[^/]+$/;
const PATH_SEPARATOR = '/';
const ZXVIDEO_EXTENSION = '.zxvideo';

/**
 * Frozen key-alias lookup tuples across HomeBase local database query schemas.
 */
const RECORD_KEY_SPECS = Object.freeze({
  DEVICE_SN: Object.freeze(['device_sn', 'deviceSN', 'deviceSerial', 'serialNumber']),
  STORAGE_PATH: Object.freeze(['storage_path', 'storagePath', 'local_path', 'localPath']),
  CROP_PATH: Object.freeze(['crop_local_path', 'cropLocalPath', 'thumb_path']),
  CIPHER_ID: Object.freeze(['cipher_id', 'cipherId']),
  START_TIME: Object.freeze(['start_time', 'startTime', 'create_time', 'createTime']),
});

/**
 * @typedef {Readonly<{
 *   devSn: string,
 *   storagePath: string,
 *   cipherId: number,
 *   clipMs: number,
 * }>} DatabaseClipCandidate
 */

/**
 * Parses the recording timestamp (ms) from a HomeBase database record's start_time or storage_path.
 *
 * @param {unknown} startVal - ISO string or numeric epoch timestamp from the database record.
 * @param {string} storagePath - HomeBase internal storage path containing YYYYMMDDHHMMSS.
 * @returns {number}
 */
function parseClipTimestampMs(startVal, storagePath) {
  if (typeof startVal === 'number' && Number.isFinite(startVal) && startVal > 0) {
    return startVal < EPOCH_MS_THRESHOLD ? Math.round(startVal * MS_PER_SECOND) : Math.round(startVal);
  }
  const trimmedStart = typeof startVal === 'string' ? startVal.trim() : '';
  if (trimmedStart && NUMERIC_TIMESTAMP_REGEX.test(trimmedStart)) {
    const numTs = Number(trimmedStart);
    if (Number.isFinite(numTs) && numTs > 0) {
      return numTs < EPOCH_MS_THRESHOLD ? Math.round(numTs * MS_PER_SECOND) : Math.round(numTs);
    }
  } else {
    const parsedDirect = trimmedStart ? Date.parse(trimmedStart) : 0;
    if (parsedDirect > 0 && !Number.isNaN(parsedDirect)) {
      return parsedDirect;
    }
  }
  const tm = STORAGE_PATH_TIMESTAMP_REGEX.exec(String(storagePath || ''));
  if (!tm) {
    return 0;
  }
  return new Date(
    Number(tm[1]),
    Number(tm[2]) - 1,
    Number(tm[3]),
    Number(tm[4]),
    Number(tm[5]),
    Number(tm[6])
  ).getTime();
}

/**
 * Unwraps an inner `record` dictionary when present on a HomeBase database row, or returns null.
 *
 * @param {unknown} item - Raw row from station database query response.
 * @returns {Record<string, unknown>|null}
 */
function unwrapDatabaseRecord(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return null;
  }
  const obj = /** @type {Record<string, unknown>} */ (item);
  return obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
    ? /** @type {Record<string, unknown>} */ (obj.record)
    : obj;
}

/**
 * Returns the first truthy property value across `keys` on `record`, or `''` when none match.
 *
 * @param {Record<string, unknown>} record - Unwrapped HomeBase database record.
 * @param {ReadonlyArray<string>} keys - Ordered candidate property names.
 * @returns {unknown}
 */
function pickFirstTruthyValue(record, keys) {
  for (const key of keys) {
    if (record[key]) {
      return record[key];
    }
  }
  return '';
}

/**
 * Returns `Number(record[key])` for the first defined non-null key in `keys`, or `fallback`.
 *
 * @param {Record<string, unknown>} record - Unwrapped HomeBase database record.
 * @param {ReadonlyArray<string>} keys - Ordered candidate property names.
 * @param {number} [fallback=0] - Fallback numeric value.
 * @returns {number}
 */
function pickFirstDefinedNumber(record, keys, fallback = 0) {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) {
      return Number(record[key]);
    }
  }
  return fallback;
}

/**
 * Synthesizes a `.zxvideo` path from a `crop_local_path` / `thumb_path` directory when `storage_path` is omitted.
 *
 * @param {unknown} cropPath - Candidate thumbnail path on the record.
 * @returns {string}
 */
function synthesizeStoragePathFromCrop(cropPath) {
  if (!cropPath) {
    return '';
  }
  const match = CROP_LOCAL_PATH_REGEX.exec(String(cropPath));
  return match ? match[1] + PATH_SEPARATOR + match[2] + ZXVIDEO_EXTENSION : '';
}

/**
 * Extracts a normalized clip candidate { devSn, storagePath, cipherId, clipMs } from a raw
 * HomeBase database query row, or returns null if the row is incomplete.
 *
 * @param {unknown} item - Raw row from station database query response.
 * @returns {DatabaseClipCandidate|null}
 */
function extractDatabaseRecordCandidate(item) {
  const rec = unwrapDatabaseRecord(item);
  if (!rec) {
    return null;
  }
  const devSn = String(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.DEVICE_SN));
  if (!devSn) {
    return null;
  }
  const storagePath =
    String(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.STORAGE_PATH)) ||
    synthesizeStoragePathFromCrop(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.CROP_PATH));
  if (!storagePath) {
    return null;
  }
  const cipherId = pickFirstDefinedNumber(rec, RECORD_KEY_SPECS.CIPHER_ID, 0);
  const startVal = pickFirstTruthyValue(rec, RECORD_KEY_SPECS.START_TIME);
  const clipMs = parseClipTimestampMs(startVal, storagePath);

  return Object.freeze({devSn, storagePath, cipherId, clipMs});
}

/**
 * Strips vendor device serial metadata and returns a frozen canonical RecordingRecord.
 *
 * @param {DatabaseClipCandidate} candidate - Parsed HomeBase database clip candidate.
 * @returns {RecordingRecord}
 */
function toRecordingRecord(candidate) {
  return Object.freeze({
    storagePath: candidate.storagePath,
    cipherId: candidate.cipherId,
    clipMs: candidate.clipMs,
  });
}

/**
 * Returns true when candidate is non-null.
 *
 * @param {DatabaseClipCandidate|null} candidate - Extracted candidate or null.
 * @returns {candidate is DatabaseClipCandidate}
 */
function isPresentCandidate(candidate) {
  return candidate !== null;
}

/**
 * Parses a HomeBase "database query local" / "database query latest" station event into a debug
 * log line and newest-first candidate clip descriptors.
 *
 * @param {EufyWsEventPayload} e - Station event payload from eufy-security-ws.
 * @returns {Readonly<{
 *   eventLog: string,
 *   candidates: DatabaseClipCandidate[],
 * }>}
 */
function parseDatabaseQueryEvent(e) {
  const rows = Array.isArray(e.data) ? e.data : [];
  const eventLog =
    'received HomeBase (' +
    (e.serialNumber || 'station') +
    ') event "' +
    e.event +
    '" (returnCode=' +
    (e.returnCode ?? 'n/a') +
    ', records=' +
    rows.length +
    ')';
  if (rows.length === 0) {
    return Object.freeze({eventLog, candidates: []});
  }
  const candidates = rows.map(extractDatabaseRecordCandidate).filter(isPresentCandidate);
  candidates.sort((a, b) => b.clipMs - a.clipMs);
  return Object.freeze({eventLog, candidates});
}

module.exports = {
  RECORD_KEY_SPECS,
  extractDatabaseRecordCandidate,
  toRecordingRecord,
  parseDatabaseQueryEvent,
};
