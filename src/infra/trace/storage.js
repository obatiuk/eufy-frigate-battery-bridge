// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Binary .ebtr segment header encoding, Zero-PII trace identifier redaction,
 * in-flight rotation string scanning, promisified filesystem primitives,
 * local wallclock timestamp formatting, and per-restart run-YYYY-MM-DD_HH-MM-SS rotation.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {TRACE_MODES, TRACE_REDACT_MODES, TRACE_SEGMENT_COUNT} = require('../config/constants');
const {resolveServiceEndpoints, resolveEufyAdapter} = require('../config/env');
const {log, maskSecrets, formatLocalTimestamp, formatFileTimestamp} = require('../logger');

const EBTR_MAGIC_PREFIX = 'EBTR\x01\x00\x00\x00';
const EBTR_MAGIC_BYTE_LEN = 8;
const HEADER_LEN_FIELD_BYTES = 4;
const PRELUDE_BYTES = EBTR_MAGIC_BYTE_LEN + HEADER_LEN_FIELD_BYTES;
const HEADER_PROBE_BYTES = 4096;
const SEGMENT_FILE_MODE = 0o644;
const FILE_OPEN_WRITE_FLAGS = 'w';
const FILE_OPEN_READ_FLAGS = 'r';
const UTF8_ENCODING = 'utf8';
const TRACE_FILE_PREFIX = 'trace-';
const EBTR_FILE_EXT = '.ebtr';
const STRINGS_FILE_EXT = '.strings.jsonl';
const ANONYMIZED_CAM_PREFIX = 'cam_';
const BRIDGE_SCOPE = 'bridge';
const DISABLED_LABEL = 'disabled';
const ENABLED_LABEL = 'enabled';
const UNAVAILABLE_LABEL = 'unavailable';
const LIST_JOIN_SEP = ', ';
const ARCHIVED_RUN_PREFIX = 'run-';
const COLLISION_SUFFIX_SEP = '-';
const FIRST_COLLISION_SUFFIX = 2;
const MILLIS_PAD_WIDTH = 3;
const ZERO_PAD_CHAR = '0';
const MILLIS_SEPARATOR = '.';
const RECORD_BYTES = 32;
const SLAB_RECORD_CAPACITY = 2048;
const SLAB_BYTE_LENGTH = SLAB_RECORD_CAPACITY * RECORD_BYTES;
const RING_RECORD_CAPACITY = 2048;
const RING_INDEX_MASK = RING_RECORD_CAPACITY - 1;
const I32_PER_RECORD_SHIFT = 3;
const SLOT_META_I32_OFFSET = 2;
const SLOT_CORR_I32_OFFSET = 3;
const SLOT_V0_I32_OFFSET = 4;
const SLOT_V1_I32_OFFSET = 5;
const SLOT_V2_I32_OFFSET = 6;
const SLOT_V3_I32_OFFSET = 7;
const UINT16_MASK = 0xffff;
const FRIGATE_STEP_QUEUED = 1;
const FRIGATE_STEP_CREATED = 4;
const MAX_INTERNED_STRINGS = 512;
const MAX_INTERNED_STRING_CHARS = 512;

const REDACTED_URL_BODY = '<redacted>';
const REDACTED_IP_TOKEN = '<ip>';
const REDACTED_SERIAL_TOKEN = '<serial>';
const TRACE_URL_REGEX = /([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>()]+/gi;
const TRACE_IPV6_BRACKET_REGEX = new RegExp(
  '\\[(?:[0-9a-fA-F:.]*::[0-9a-fA-F:.]*|' +
    '(?:[0-9a-fA-F]{1,4}:){6}(?:[0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}|(?:\\d{1,3}\\.){3}\\d{1,3}))' +
    '(?:%[0-9a-zA-Z_.-]+)?\\](?::\\d{1,5}\\b)?',
  'g'
);
const TRACE_STANDALONE_IPV4_REGEX = /(?<![/\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b(?!\.\d)/g;
const TRACE_EUFY_SERIAL_REGEX = /\bT8[0-9A-Z]{6,}\b/g;
const TRAILING_URL_PUNCT_CHARS = '.,;:';
const OPEN_BRACKET_CHAR = '[';
const CLOSE_BRACKET_CHAR = ']';

const FFMPEG_HEX_PTR_REGEX = /\s+@\s+0x[0-9a-fA-F]+\b/g;
const FFMPEG_RAW_DTS_TAIL_REGEX = /(non[- ]monotonically?\s+increasing\s+dts[^:]*:\s*)-?\d+\s*>=\s*-?\d+/gi;
const FFMPEG_MUX_DTS_TAIL_REGEX =
  /(non-monotonic\s+dts[^;]*;\s*previous:\s*)-?\d+,\s*current:\s*-?\d+(?:;\s*changing\s+to\s*-?\d+)?/gi;
const NORMALIZED_DTS_TOKEN = '$1<dts>';

const TRACE_RUN_FILE_REGEX = /^trace-\d+\.(?:ebtr|strings\.jsonl)$/;
const ARCHIVED_RUN_DIR_REGEX = /^run-(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d+))?$/;

/**
 * Binary flight recorder event identifiers (`u16`).
 *
 * @readonly
 * @enum {number}
 */
const TRACE_EVENTS = Object.freeze({
  CLOCK_SYNC: 1,
  RUNTIME_1S: 2,
  V8_GC: 3,
  HTTP_SERVER_REQ: 4,
  HTTP_CLIENT_REQ: 5,
  FSM_TRANSITION: 6,
  GO2RTC_STREAM_OBS: 7,
  FRIGATE_EVENT_STEP: 8,
  TRACE_WINDOW: 9,
  WS_MSG_IN: 20,
  WS_RPC: 21,
  P2P_VIDEO_PKT: 30,
  P2P_AUDIO_PKT: 31,
  DEC_SPAWN: 32,
  DEC_EXIT: 33,
  DEC_PROGRESS: 34,
  DEC_STDERR: 35,
  DEC_FRAME_OUT: 36,
  LIVE_QUEUE_BUF: 37,
  BF_FRAME_COMMIT: 38,
  TICK_VIDEO: 40,
  TICK_CATCHUP: 41,
  TICK_DRAIN: 42,
  TICK_AUDIO: 43,
  ENC_SPAWN: 44,
  ENC_EXIT: 45,
  ENC_FRAME_SKIP: 46,
  ENC_STDIN_WRITE: 47,
  ENC_STDIN_DRAIN: 48,
  AUDIO_TICK_OUT: 49,
  ENC_PROGRESS: 50,
  ENC_STDERR: 51,
});

/** @type {Buffer|null} */
let cachedMagicBytes = null;

/**
 * Returns the cached 8-byte `EBTR\x01\x00\x00\x00` magic header buffer.
 *
 * @returns {Buffer}
 */
function getMagicBytes() {
  if (cachedMagicBytes === null) {
    cachedMagicBytes = Buffer.from(EBTR_MAGIC_PREFIX, UTF8_ENCODING);
  }
  return cachedMagicBytes;
}

/**
 * Formats epoch milliseconds as `'YYYY-MM-DD HH:MM:SS.mmm'` in local time for direct correlation with bridge logs.
 *
 * @param {number} wallMs - Epoch wallclock timestamp in milliseconds.
 * @returns {string}
 */
function formatTraceWallTimestamp(wallMs) {
  const date = new Date(wallMs);
  const ms = String(date.getMilliseconds()).padStart(MILLIS_PAD_WIDTH, ZERO_PAD_CHAR);
  return formatLocalTimestamp(date) + MILLIS_SEPARATOR + ms;
}

/**
 * Builds the binary .ebtr segment prelude (`8B` magic + `u32le` JSON byte length + UTF-8 JSON header).
 *
 * @param {{
 *   version: string,
 *   commit: string,
 *   mode: 'adaptive'|'full',
 *   redact: 'default'|'strict',
 *   startedAt: string,
 *   epochWallMs: number,
 *   epochPerfMs: number,
 *   eufyAdapter?: 'eufy-ws'|'eufy-sdk'|null,
 *   cameras: ReadonlyArray<{ id: number, name: string, mode?: string }>,
 * }} headerPayload - Serializable segment header object.
 * @returns {Buffer}
 */
function encodeEbtrHeader(headerPayload) {
  const magic = getMagicBytes();
  const jsonBytes = Buffer.from(JSON.stringify(headerPayload), UTF8_ENCODING);
  const totalBytes = PRELUDE_BYTES + jsonBytes.length;
  const out = Buffer.allocUnsafe(totalBytes);
  magic.copy(out, 0);
  out.writeUInt32LE(jsonBytes.length, EBTR_MAGIC_BYTE_LEN);
  jsonBytes.copy(out, PRELUDE_BYTES);
  return out;
}

/**
 * Promisified directory creation over an injected or native `node:fs` implementation.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} dirPath - Target directory path.
 * @returns {Promise<void>}
 */
function mkdirAsync(fsImpl, dirPath) {
  return new Promise((resolve, reject) => {
    fsImpl.mkdir(dirPath, {recursive: true}, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Promisified file open over an injected or native `node:fs` implementation.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} filePath - Target file path.
 * @returns {Promise<number>}
 */
function openWriteFileAsync(fsImpl, filePath) {
  return new Promise((resolve, reject) => {
    fsImpl.open(filePath, FILE_OPEN_WRITE_FLAGS, SEGMENT_FILE_MODE, (err, fd) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(fd);
    });
  });
}

/**
 * Promisified buffer range write via `fs.write(fd, buf, 0, byteLen, null, cb)`.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {number} fd - Open file descriptor.
 * @param {{ buf: Buffer, byteLen: number }} slice - Buffer and byte count to write from offset 0.
 * @returns {Promise<void>}
 */
function writeBufferAsync(fsImpl, fd, slice) {
  return new Promise((resolve, reject) => {
    fsImpl.write(fd, slice.buf, 0, slice.byteLen, null, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Best-effort async file descriptor close that ignores close errors during teardown or degradation.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {number|null} fd - File descriptor to close, if open.
 * @returns {Promise<void>}
 */
function closeFdQuietly(fsImpl, fd) {
  if (fd === null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    fsImpl.close(fd, () => {
      resolve();
    });
  });
}

/**
 * Promisified directory listing returning entry names (`[]` if `readdir` is unavailable on a minimal test stub).
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} dirPath - Directory path.
 * @returns {Promise<string[]>}
 */
function readdirNamesAsync(fsImpl, dirPath) {
  if (typeof fsImpl.readdir !== 'function') {
    return Promise.resolve([]);
  }
  return new Promise((resolve, reject) => {
    fsImpl.readdir(dirPath, (err, entries) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(entries.map((entry) => String(entry)));
    });
  });
}

/**
 * Promisified `fs.rename` over `fsImpl`.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} srcPath - Source path.
 * @param {string} destPath - Destination path.
 * @returns {Promise<void>}
 */
function renamePathAsync(fsImpl, srcPath, destPath) {
  return new Promise((resolve, reject) => {
    fsImpl.rename(srcPath, destPath, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Best-effort recursive removal of a rotated segment file or expired `run-*` directory.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} targetPath - File or directory path to remove.
 * @returns {Promise<void>}
 */
function removePathQuietly(fsImpl, targetPath) {
  if (typeof fsImpl.rm !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    fsImpl.rm(targetPath, {recursive: true, force: true}, () => {
      resolve();
    });
  });
}

/**
 * Reads up to `byteLen` bytes from offset `0` of an open file descriptor.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {number} fd - Open file descriptor.
 * @param {number} byteLen - Number of bytes to read.
 * @returns {Promise<Buffer>}
 */
function readPrefixAsync(fsImpl, fd, byteLen) {
  const buf = Buffer.allocUnsafe(byteLen);
  return new Promise((resolve, reject) => {
    fsImpl.read(fd, buf, 0, byteLen, 0, (err, bytesRead) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(buf.subarray(0, bytesRead));
    });
  });
}

/**
 * Reads `epochWallMs` from the JSON header of an existing `.ebtr` segment without loading the full binary body.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} ebtrPath - Path to an existing `.ebtr` file.
 * @returns {Promise<number>}
 */
async function readEbtrHeaderWallMs(fsImpl, ebtrPath) {
  if (typeof fsImpl.open !== 'function' || typeof fsImpl.read !== 'function') {
    return 0;
  }
  /** @type {number|null} */
  let fd = null;
  try {
    const activeFd = await /** @type {Promise<number>} */ (
      new Promise((resolve, reject) => {
        fsImpl.open(ebtrPath, FILE_OPEN_READ_FLAGS, (err, openedFd) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(openedFd);
        });
      })
    );
    fd = activeFd;
    let prefix = await readPrefixAsync(fsImpl, activeFd, HEADER_PROBE_BYTES);
    if (prefix.length < PRELUDE_BYTES || !prefix.subarray(0, EBTR_MAGIC_BYTE_LEN).equals(getMagicBytes())) {
      return 0;
    }
    const headerLen = prefix.readUInt32LE(EBTR_MAGIC_BYTE_LEN);
    const totalPrelude = PRELUDE_BYTES + headerLen;
    if (totalPrelude > prefix.length) {
      prefix = await readPrefixAsync(fsImpl, activeFd, totalPrelude);
      if (prefix.length < totalPrelude) {
        return 0;
      }
    }
    const parsed = JSON.parse(prefix.subarray(PRELUDE_BYTES, totalPrelude).toString(UTF8_ENCODING));
    if (parsed && typeof parsed === 'object' && typeof parsed.epochWallMs === 'number' && parsed.epochWallMs > 0) {
      return parsed.epochWallMs;
    }
    return 0;
  } catch (err) {
    // Fallback to mtimeMs when a prior .ebtr segment is truncated or unreadable.
    return 0;
  } finally {
    await closeFdQuietly(fsImpl, fd);
  }
}

/**
 * Reads `mtimeMs` from `targetPath` as a fallback timestamp when a prior `.ebtr` header is absent or truncated.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} targetPath - Path to stat.
 * @returns {Promise<number>}
 */
function readFileMtimeMs(fsImpl, targetPath) {
  if (typeof fsImpl.stat !== 'function') {
    return Promise.resolve(0);
  }
  return new Promise((resolve) => {
    fsImpl.stat(targetPath, (err, stats) => {
      if (err || !stats || !Number.isFinite(stats.mtimeMs)) {
        resolve(0);
        return;
      }
      resolve(stats.mtimeMs);
    });
  });
}

/**
 * Resolves the start wallclock timestamp (`epochWallMs`) for a set of prior-run root trace files.
 *
 * @param {typeof fs} fsImpl - Filesystem module implementation.
 * @param {string} traceDir - Trace directory path.
 * @param {readonly string[]} traceFiles - Sorted root `trace-*` filenames.
 * @returns {Promise<number>}
 */
async function resolvePreviousRunWallMs(fsImpl, traceDir, traceFiles) {
  for (const name of traceFiles) {
    if (name.endsWith(EBTR_FILE_EXT)) {
      const headerWallMs = await readEbtrHeaderWallMs(fsImpl, path.join(traceDir, name));
      if (headerWallMs > 0) {
        return headerWallMs;
      }
    }
  }
  const fallbackMtime = await readFileMtimeMs(fsImpl, path.join(traceDir, traceFiles[0]));
  return fallbackMtime > 0 ? fallbackMtime : Date.now();
}

/**
 * Chronologically orders `run-YYYY-MM-DD_HH-MM-SS` (and `-2`, `-3`, ... collision suffixes) archive directory names.
 *
 * @param {string} a - Left directory name.
 * @param {string} b - Right directory name.
 * @returns {number}
 */
function compareArchivedRunNames(a, b) {
  const matchA = ARCHIVED_RUN_DIR_REGEX.exec(a);
  const matchB = ARCHIVED_RUN_DIR_REGEX.exec(b);
  if (!matchA || !matchB) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (matchA[1] !== matchB[1]) {
    return matchA[1] < matchB[1] ? -1 : 1;
  }
  const seqA = matchA[2] ? Number(matchA[2]) : 1;
  const seqB = matchB[2] ? Number(matchB[2]) : 1;
  return seqA - seqB;
}

/**
 * Picks a unique `run-YYYY-MM-DD_HH-MM-SS` archive folder name (`-2`, `-3`, ... on same-second restarts).
 *
 * @param {ReadonlySet<string>} existingNames - Existing entry names in `traceDir`.
 * @param {number} prevWallMs - Previous run start timestamp in milliseconds.
 * @returns {string}
 */
function pickArchiveRunDirName(existingNames, prevWallMs) {
  const baseName = ARCHIVED_RUN_PREFIX + formatFileTimestamp(new Date(prevWallMs));
  if (!existingNames.has(baseName)) {
    return baseName;
  }
  let suffix = FIRST_COLLISION_SUFFIX;
  while (existingNames.has(baseName + COLLISION_SUFFIX_SEP + suffix)) {
    suffix += 1;
  }
  return baseName + COLLISION_SUFFIX_SEP + suffix;
}

/**
 * Archives any prior-run `trace-*.ebtr` and `trace-*.strings.jsonl` files in `traceDir` into a timestamped
 * `run-YYYY-MM-DD_HH-MM-SS/` folder on startup and prunes oldest `run-*` folders so at most `keepRuns` total runs
 * (`1` active root run + `keepRuns - 1` archived `run-*` folders) remain on disk.
 *
 * @param {{ fsImpl: typeof fs, traceDir: string, keepRuns: number }} opts - Rotation options.
 * @returns {Promise<void>}
 */
async function rotatePreviousTraceRun({fsImpl, traceDir, keepRuns}) {
  const entries = await readdirNamesAsync(fsImpl, traceDir);
  if (entries.length === 0) {
    return;
  }
  const traceFiles = entries.filter((name) => TRACE_RUN_FILE_REGEX.test(name)).sort();
  const archivedRuns = entries.filter((name) => ARCHIVED_RUN_DIR_REGEX.test(name));
  const maxArchived = Math.max(0, keepRuns - 1);

  if (maxArchived === 0) {
    for (const fileName of traceFiles) {
      await removePathQuietly(fsImpl, path.join(traceDir, fileName));
    }
    for (const dirName of archivedRuns) {
      await removePathQuietly(fsImpl, path.join(traceDir, dirName));
    }
    if (traceFiles.length > 0 || archivedRuns.length > 0) {
      log.debug(
        BRIDGE_SCOPE,
        'flight recorder cleared previous trace runs for keepRuns=1 (files=' +
          traceFiles.length +
          ', archivedRuns=' +
          archivedRuns.length +
          ')'
      );
    }
    return;
  }

  if (traceFiles.length > 0) {
    const prevWallMs = await resolvePreviousRunWallMs(fsImpl, traceDir, traceFiles);
    const archiveName = pickArchiveRunDirName(new Set(entries), prevWallMs);
    const archiveDir = path.join(traceDir, archiveName);
    await mkdirAsync(fsImpl, archiveDir);
    for (const fileName of traceFiles) {
      await renamePathAsync(fsImpl, path.join(traceDir, fileName), path.join(archiveDir, fileName));
    }
    archivedRuns.push(archiveName);
    log.debug(
      BRIDGE_SCOPE,
      'flight recorder archived previous run to ' + archiveName + ' (files=' + traceFiles.length + ')'
    );
  }

  archivedRuns.sort(compareArchivedRunNames);
  /** @type {string[]} */
  const prunedRuns = [];
  while (archivedRuns.length > maxArchived) {
    const oldest = archivedRuns.shift();
    if (oldest) {
      prunedRuns.push(oldest);
      await removePathQuietly(fsImpl, path.join(traceDir, oldest));
    }
  }
  if (prunedRuns.length > 0) {
    log.debug(
      BRIDGE_SCOPE,
      'flight recorder pruned expired run archives (keepRuns=' +
        keepRuns +
        ', pruned=[' +
        prunedRuns.join(LIST_JOIN_SEP) +
        '])'
    );
  }
}

/**
 * Replaces a matched `<scheme>://...` URL token with `<scheme>://<redacted>`, preserving trailing sentence
 * punctuation (`.,;:`) and unbalanced closing brackets (`]`).
 *
 * @param {string} fullMatch - Matched URL substring including `<scheme>://`.
 * @param {string} schemePrefix - Captured `<scheme>://` prefix.
 * @returns {string}
 */
function replaceTraceUrlMatch(fullMatch, schemePrefix) {
  let body = fullMatch.slice(schemePrefix.length);
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === OPEN_BRACKET_CHAR) {
      openBrackets += 1;
    } else if (body[i] === CLOSE_BRACKET_CHAR) {
      closeBrackets += 1;
    }
  }
  let suffix = '';
  while (body.length > 0) {
    const tailChar = body[body.length - 1];
    if (TRAILING_URL_PUNCT_CHARS.includes(tailChar)) {
      suffix = tailChar + suffix;
      body = body.slice(0, -1);
      continue;
    }
    if (tailChar === CLOSE_BRACKET_CHAR && closeBrackets > openBrackets) {
      suffix = tailChar + suffix;
      body = body.slice(0, -1);
      closeBrackets -= 1;
      continue;
    }
    break;
  }
  return body.length > 0 ? schemePrefix + REDACTED_URL_BODY + suffix : fullMatch;
}

/**
 * Scrubs `<scheme>://...` URLs, bracketed IPv6 literals, standalone IPv4 literals (preserving `/`-prefixed
 * User-Agent version tokens such as `Chrome/120.0.6099.109`), and uppercase Eufy `T8*` device serial tokens.
 *
 * @param {string} rawValue - Candidate diagnostic or camera identifier text.
 * @returns {string}
 */
function redactTraceIdentifiers(rawValue) {
  return maskSecrets(String(rawValue || ''))
    .replace(TRACE_URL_REGEX, replaceTraceUrlMatch)
    .replace(TRACE_IPV6_BRACKET_REGEX, REDACTED_IP_TOKEN)
    .replace(TRACE_STANDALONE_IPV4_REGEX, REDACTED_IP_TOKEN)
    .replace(TRACE_EUFY_SERIAL_REGEX, REDACTED_SERIAL_TOKEN);
}

/**
 * Resolves a sanitized camera header descriptor from a Camera aggregate or plain config summary.
 *
 * @param {unknown} cam - Camera domain object or plain descriptor.
 * @param {number} idx - Zero-based camera index.
 * @param {'default'|'strict'} redact - Active PII redaction mode.
 * @returns {{ id: number, name: string, mode?: string }}
 */
function normalizeCameraDescriptor(cam, idx, redact) {
  const fallbackName = ANONYMIZED_CAM_PREFIX + idx;
  if (!cam || typeof cam !== 'object') {
    return {id: idx, name: fallbackName};
  }
  const obj = /** @type {Record<string, unknown>} */ (cam);
  const rawName =
    typeof obj.getName === 'function' ? String(obj.getName()) : typeof obj.name === 'string' ? obj.name : fallbackName;
  const rawMode =
    typeof obj.getConfiguredMode === 'function'
      ? String(obj.getConfiguredMode())
      : typeof obj.getMode === 'function'
        ? String(obj.getMode())
        : typeof obj.mode === 'string'
          ? obj.mode
          : '';
  const safeName =
    redact === TRACE_REDACT_MODES.STRICT ? fallbackName : redactTraceIdentifiers(rawName.trim()) || fallbackName;
  const safeMode = rawMode ? redactTraceIdentifiers(rawMode.trim()) : '';
  return safeMode ? {id: idx, name: safeName, mode: safeMode} : {id: idx, name: safeName};
}

/**
 * Scrubs URLs, IPs, and Eufy serials via `redactTraceIdentifiers` and normalizes per-instance FFmpeg hex context
 * pointers (`@ 0x7f...`) and variable per-frame non-monotonic DTS counter pairs so repeated stderr warnings share
 * one interned dictionary slot.
 *
 * @param {string} rawValue - Candidate diagnostic string.
 * @returns {string}
 */
function normalizeInternedTraceString(rawValue) {
  return redactTraceIdentifiers(rawValue)
    .replace(FFMPEG_HEX_PTR_REGEX, '')
    .replace(FFMPEG_RAW_DTS_TAIL_REGEX, NORMALIZED_DTS_TOKEN)
    .replace(FFMPEG_MUX_DTS_TAIL_REGEX, NORMALIZED_DTS_TOKEN)
    .slice(0, MAX_INTERNED_STRING_CHARS)
    .trim();
}

/**
 * Extracts a positive interned string ID from a packed 32-byte record slot (`8 x i32`), or `0` when the
 * event carries no interned string reference.
 *
 * @param {Int32Array} i32 - Slab or circular ring `Int32Array` view.
 * @param {number} base8 - Record base index (`slot << 3`).
 * @returns {number}
 */
function extractRecordStringId(i32, base8) {
  const eventId = i32[base8 + SLOT_META_I32_OFFSET] & UINT16_MASK;
  let sid = 0;
  switch (eventId) {
    case TRACE_EVENTS.HTTP_SERVER_REQ:
      sid = i32[base8 + SLOT_CORR_I32_OFFSET];
      break;
    case TRACE_EVENTS.FSM_TRANSITION:
    case TRACE_EVENTS.GO2RTC_STREAM_OBS:
      sid = i32[base8 + SLOT_V3_I32_OFFSET];
      break;
    case TRACE_EVENTS.DEC_STDERR:
    case TRACE_EVENTS.ENC_STDERR:
      sid = i32[base8 + SLOT_V0_I32_OFFSET];
      break;
    case TRACE_EVENTS.FRIGATE_EVENT_STEP: {
      const step = i32[base8 + SLOT_V0_I32_OFFSET];
      sid =
        step === FRIGATE_STEP_QUEUED
          ? i32[base8 + SLOT_V2_I32_OFFSET]
          : step === FRIGATE_STEP_CREATED
            ? i32[base8 + SLOT_V1_I32_OFFSET]
            : 0;
      break;
    }
    default:
      return 0;
  }
  return sid > 0 ? sid : 0;
}

/**
 * Scans `0..recordCount` slots of a linear slab view and inserts positive string IDs into `outIds`.
 *
 * @param {Int32Array} i32 - Slab `Int32Array` view.
 * @param {number} recordCount - Number of valid records in the slab.
 * @param {Set<number>} outIds - Destination string ID set.
 */
function scanSlabStringIds(i32, recordCount, outIds) {
  const boundedCount = Math.min(SLAB_RECORD_CAPACITY, Math.max(0, recordCount | 0));
  for (let slot = 0; slot < boundedCount; slot++) {
    const sid = extractRecordStringId(i32, slot << I32_PER_RECORD_SHIFT);
    if (sid > 0) {
      outIds.add(sid);
    }
  }
}

/**
 * Collects ascending unique positive interned string IDs referenced by unwritten records across the rotating
 * `slab`, active/queued `slabs`, and circular `preWakeRing`.
 *
 * @param {{
 *   slab?: { i32: Int32Array, count: number, flushCount: number, flushing: boolean }|null,
 *   slabs?: ReadonlyArray<{ i32: Int32Array, count: number, flushCount: number, flushing: boolean }>,
 *   preWakeRing?: { i32: Int32Array }|null,
 *   ringWritePos?: number,
 *   ringCount?: number,
 * }} sources - In-memory trace buffers to scan during segment rotation.
 * @returns {number[]}
 */
function collectInFlightStringIds(sources) {
  /** @type {Set<number>} */
  const outIds = new Set();
  if (sources.slab) {
    const slabCount = sources.slab.flushing ? sources.slab.flushCount : sources.slab.count;
    scanSlabStringIds(sources.slab.i32, slabCount, outIds);
  }
  if (Array.isArray(sources.slabs)) {
    for (const candidate of sources.slabs) {
      if (candidate && candidate !== sources.slab) {
        const candidateCount = candidate.flushing ? candidate.flushCount : candidate.count;
        scanSlabStringIds(candidate.i32, candidateCount, outIds);
      }
    }
  }
  if (sources.preWakeRing && typeof sources.ringCount === 'number' && sources.ringCount > 0) {
    const ringCount = Math.min(RING_RECORD_CAPACITY, Math.max(0, sources.ringCount | 0));
    const writePos = typeof sources.ringWritePos === 'number' ? sources.ringWritePos & RING_INDEX_MASK : 0;
    const startSlot = ringCount === RING_RECORD_CAPACITY ? writePos : 0;
    for (let i = 0; i < ringCount; i++) {
      const ringSlot = (startSlot + i) & RING_INDEX_MASK;
      const sid = extractRecordStringId(sources.preWakeRing.i32, ringSlot << I32_PER_RECORD_SHIFT);
      if (sid > 0) {
        outIds.add(sid);
      }
    }
  }
  return [...outIds].sort((a, b) => a - b);
}

/**
 * Allocates one 64 KB (2,048-record) binary slab with aligned TypedArray and Buffer views.
 *
 * @returns {{
 *   ab: ArrayBuffer,
 *   f64: Float64Array,
 *   i32: Int32Array,
 *   buf: Buffer,
 *   count: number,
 *   flushCount: number,
 *   flushing: boolean,
 * }}
 */
function createTraceSlab() {
  const ab = new ArrayBuffer(SLAB_BYTE_LENGTH);
  return {
    ab,
    f64: new Float64Array(ab),
    i32: new Int32Array(ab),
    buf: Buffer.from(ab),
    count: 0,
    flushCount: 0,
    flushing: false,
  };
}

/**
 * Formats sanitized `.ebtr` header camera descriptors (`id:name(mode)`) for diagnostic log lines.
 *
 * @param {ReadonlyArray<{ id: number, name: string, mode?: string }>} cameras - Sanitized camera header entries.
 * @returns {string}
 */
function formatTraceCameraDescriptors(cameras) {
  return cameras.map((cam) => cam.id + ':' + cam.name + (cam.mode ? '(' + cam.mode + ')' : '')).join(LIST_JOIN_SEP);
}

/**
 * Logs concise `[INFO]` tracing confirmation and detailed `[DEBUG]` segment/buffer initialization metadata on startup.
 *
 * @param {{
 *   dir: string,
 *   mode: 'adaptive'|'full',
 *   keep_runs: number,
 *   redact: 'default'|'strict',
 *   started_at: string,
 *   segment: number,
 * }} summary - Active recorder summary snapshot.
 * @param {{
 *   maxMb: number,
 *   maxSegmentBytes: number,
 *   headerByteLen: number,
 *   cameras: ReadonlyArray<{ id: number, name: string, mode?: string }>,
 * }} meta - Resolved storage sizing and camera header metadata.
 */
function logTraceSessionOpened(summary, meta) {
  log.info(
    BRIDGE_SCOPE,
    'flight recorder tracing enabled (dir=' +
      summary.dir +
      ', mode=' +
      summary.mode +
      ', maxMb=' +
      meta.maxMb +
      ', keepRuns=' +
      summary.keep_runs +
      ', redact=' +
      summary.redact +
      ', cameras=' +
      meta.cameras.length +
      ')'
  );
  const segmentName = TRACE_FILE_PREFIX + summary.segment + EBTR_FILE_EXT;
  const sidecarDesc =
    summary.redact === TRACE_REDACT_MODES.STRICT
      ? DISABLED_LABEL
      : TRACE_FILE_PREFIX + summary.segment + STRINGS_FILE_EXT;
  const ringRecords = summary.mode === TRACE_MODES.ADAPTIVE ? RING_RECORD_CAPACITY : 0;
  const maxStrings = summary.redact === TRACE_REDACT_MODES.STRICT ? 0 : MAX_INTERNED_STRINGS;
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder storage initialized (segment=' +
      segmentName +
      ', sidecar=' +
      sidecarDesc +
      ', startedAt=' +
      summary.started_at +
      ', segments=' +
      TRACE_SEGMENT_COUNT +
      ', segmentMaxBytes=' +
      meta.maxSegmentBytes +
      ', slabBytes=' +
      SLAB_BYTE_LENGTH +
      ', slabRecords=' +
      SLAB_RECORD_CAPACITY +
      ', preWakeRingRecords=' +
      ringRecords +
      ', maxInternedStrings=' +
      maxStrings +
      ', headerBytes=' +
      meta.headerByteLen +
      ', cameras=[' +
      formatTraceCameraDescriptors(meta.cameras) +
      '])'
  );
}

/**
 * Logs `[DEBUG]` details for automatic runtime probe subscriptions (`diagnostics_channel`, GC, loop delay,
 * `/proc/stat`).
 *
 * @param {{
 *   enabled: false,
 * } | {
 *   enabled: true,
 *   gcEnabled: boolean,
 *   loopDelayResolutionMs: number,
 *   procStatAvailable: boolean,
 *   procStatPath: string,
 *   sampleIntervalMs: number,
 * }} probeInfo - Probe startup status.
 */
function logTraceProbesState(probeInfo) {
  if (!probeInfo.enabled) {
    log.debug(BRIDGE_SCOPE, 'flight recorder runtime probes skipped (autoProbes=false)');
    return;
  }
  const gcDesc = probeInfo.gcEnabled ? ENABLED_LABEL : UNAVAILABLE_LABEL;
  const procDesc = probeInfo.procStatAvailable ? probeInfo.procStatPath : UNAVAILABLE_LABEL;
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder runtime probes active (channels=http.server+undici, gcObserver=' +
      gcDesc +
      ', loopDelayResolutionMs=' +
      probeInfo.loopDelayResolutionMs +
      ', procStat=' +
      procDesc +
      ', sampleIntervalMs=' +
      probeInfo.sampleIntervalMs +
      ')'
  );
}

/**
 * Logs `[DEBUG]` when an adaptive capture window opens from idle and flushes buffered pre-wake records.
 *
 * @param {number} holdMs - Full-capture window duration in milliseconds.
 * @param {number} preWakeRecords - Count of circular pre-wake records flushed to the active slab.
 */
function logTraceWindowOpened(holdMs, preWakeRecords) {
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder adaptive capture window opened (holdMs=' + holdMs + ', preWakeRecords=' + preWakeRecords + ')'
  );
}

/**
 * Logs `[DEBUG]` once per segment when the `.strings.jsonl` sidecar dictionary reaches its entry cap.
 *
 * @param {number} segmentIndex - Active segment index (`0..3`).
 * @param {number} maxEntries - Sidecar entry cap per segment.
 */
function logTraceSidecarCapReached(segmentIndex, maxEntries) {
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder string sidecar reached cap (segment=' +
      TRACE_FILE_PREFIX +
      segmentIndex +
      STRINGS_FILE_EXT +
      ', maxEntries=' +
      maxEntries +
      ')'
  );
}

/**
 * Logs `[DEBUG]` when rotating `.ebtr` segments on disk.
 *
 * @param {{
 *   prevSegment: number,
 *   nextSegment: number,
 *   prevBytes: number,
 *   recordsWritten: number,
 *   rotations: number,
 * }} info - Segment rotation counters.
 */
function logTraceSegmentRotated(info) {
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder rotated segment ' +
      TRACE_FILE_PREFIX +
      info.prevSegment +
      EBTR_FILE_EXT +
      ' -> ' +
      TRACE_FILE_PREFIX +
      info.nextSegment +
      EBTR_FILE_EXT +
      ' (segmentBytes=' +
      info.prevBytes +
      ', recordsWritten=' +
      info.recordsWritten +
      ', rotations=' +
      info.rotations +
      ')'
  );
}

/**
 * Logs `[DEBUG]` final session summary counters when closing a healthy flight recorder session.
 *
 * @param {{
 *   dir: string,
 *   segment: number,
 *   records_written: number,
 *   dropped_records: number,
 *   rotations: number,
 *   anomalies: number,
 * }} summary - Final recorder summary snapshot.
 */
function logTraceSessionClosed(summary) {
  log.debug(
    BRIDGE_SCOPE,
    'flight recorder closed (dir=' +
      summary.dir +
      ', segment=' +
      TRACE_FILE_PREFIX +
      summary.segment +
      EBTR_FILE_EXT +
      ', recordsWritten=' +
      summary.records_written +
      ', droppedRecords=' +
      summary.dropped_records +
      ', rotations=' +
      summary.rotations +
      ', anomalies=' +
      summary.anomalies +
      ')'
  );
}

/**
 * Resolves configured upstream origin prefixes safely without throwing on malformed test environments.
 *
 * @returns {{ go2rtcOrigin: string, frigateOrigin: string, haWebhookUrl: string }}
 */
function resolveSafeServiceOrigins() {
  try {
    const resolved = resolveServiceEndpoints(process.env);
    return {
      go2rtcOrigin: resolved.go2rtc_url.toLowerCase(),
      frigateOrigin: resolved.frigate_url.toLowerCase(),
      haWebhookUrl: resolved.ha_webhook_url.toLowerCase(),
    };
  } catch (err) {
    // Fallback to port/path classification when environment URLs fail validation.
    return {go2rtcOrigin: '', frigateOrigin: '', haWebhookUrl: ''};
  }
}

/**
 * Reads `BRIDGE_EUFY_ADAPTER` safely without throwing on unset or malformed environments.
 *
 * @returns {'eufy-ws'|'eufy-sdk'|null}
 */
function safeResolveEufyAdapter() {
  try {
    return resolveEufyAdapter(process.env);
  } catch (err) {
    return null;
  }
}

module.exports = {
  TRACE_EVENTS,
  ARCHIVED_RUN_DIR_REGEX,
  compareArchivedRunNames,
  formatTraceWallTimestamp,
  encodeEbtrHeader,
  resolveSafeServiceOrigins,
  safeResolveEufyAdapter,
  createTraceSlab,
  redactTraceIdentifiers,
  normalizeCameraDescriptor,
  normalizeInternedTraceString,
  collectInFlightStringIds,
  mkdirAsync,
  openWriteFileAsync,
  writeBufferAsync,
  closeFdQuietly,
  rotatePreviousTraceRun,
  logTraceSessionOpened,
  logTraceProbesState,
  logTraceWindowOpened,
  logTraceSidecarCapReached,
  logTraceSegmentRotated,
  logTraceSessionClosed,
};
