// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Persistent timestamped camera snapshot JPEG <-> YUV420p disk cache (/config/cache).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const {cfg, FRAME, CACHE_DIR, MAX_FFMPEG_BUFFER_MULTIPLIER, CameraConfig} = require('./config');
const {
  log,
  formatLocalTimestamp,
  formatLocalHm,
  parseFileTimestampMs,
  formatRelativeAge,
  formatErrorMessage,
  extractFfmpegStderrLines,
} = require('./logger');
const {DEFAULT_VIDEO_COLOR_RANGE, DEFAULT_VIDEO_COLOR_SPACE, FfmpegArgsBuilder} = require('./ffmpeg-args');

/**
 * @typedef {{
 *   getName(): string,
 *   getSerial(): string,
 *   isRtspDirect?(): boolean,
 *   getCacheFileName(at?: Date|number|string): string,
 *   getLogScope(): import('./logger').LogScope,
 *   getFrames(): {
 *     hasValidSnapshotFrame(): boolean,
 *     getLastFrame(): Uint8Array|null,
 *   },
 * }} SnapshotCacheCamera
 */

/**
 * @typedef {Readonly<{
 *   frame: Uint8Array|null,
 *   lastSeen: string,
 *   fileName: string,
 *   filePath: string,
 *   takenAtMs: number,
 * }>} LoadedSnapshotResult
 */

const JPEG_ENCODER_QUALITY = '2';
const SNAPSHOT_FFMPEG_THREADS = '1';
const SNAPSHOT_FFMPEG_TIMEOUT_MS = 10000;
const SNAPSHOT_FFMPEG_KILL_SIGNAL = 'SIGKILL';
const SNAPSHOT_JPEG_EXT = '.jpg';
const SNAPSHOT_TEMP_SUFFIX = '.tmp.jpg';
const SNAPSHOT_INFIX = '_snapshot_';
const LEGACY_SNAPSHOT_PREFIX = 'last_';
const LOADED_SNAPSHOT_PREFIX = 'loaded snapshot ';
const MAX_SNAPSHOT_STDERR_BYTES = 16384;
const ENCODE_MAX_STDOUT_BYTES = 0;
const MAX_SNAPSHOT_JPEG_BYTES = 4194304;
const JPEG_PIPE_TARGET = 'pipe:1';

/** Camera cache prefixes with an FFmpeg encode Promise in flight, preventing stacked saves and allowing drain. */
/** @type {Map<string, Promise<void>>} */
const pendingSaves = new Map();

const ignoreError = () => {};

/**
 * Builds the FFmpeg CLI arguments to decode a JPEG file into a scaled raw YUV420p frame.
 *
 * @param {string} filePath - Source JPEG path.
 * @returns {readonly string[]}
 */
function buildDecodeJpegArgs(filePath) {
  return new FfmpegArgsBuilder()
    .hideBanner()
    .option('-filter_threads', SNAPSHOT_FFMPEG_THREADS)
    .option('-threads', SNAPSHOT_FFMPEG_THREADS)
    .option('-i', filePath)
    .withSingleFrameScaledYuvOutput()
    .build();
}

/**
 * Builds the FFmpeg CLI arguments to encode a raw YUV420p buffer to a high-quality JPEG file.
 *
 * @param {string} targetFile - Destination JPEG path.
 * @returns {readonly string[]}
 */
function buildEncodeJpegArgs(targetFile) {
  return new FfmpegArgsBuilder()
    .hideBanner()
    .option('-filter_threads', SNAPSHOT_FFMPEG_THREADS)
    .flag('-y')
    .withRawYuvInput({colorRange: DEFAULT_VIDEO_COLOR_RANGE, colorSpace: DEFAULT_VIDEO_COLOR_SPACE})
    .withSingleFrameJpegOutput(targetFile, {threads: SNAPSHOT_FFMPEG_THREADS, quality: JPEG_ENCODER_QUALITY})
    .build();
}

/**
 * @typedef {{
 *   status: number|null,
 *   signal: string|null,
 *   error: Error|undefined,
 *   stdout: Buffer,
 *   stderr: Buffer,
 * }} SnapshotFfmpegResult
 */

/**
 * Formats a concise diagnostic reason from a failed snapshot FFmpeg run.
 *
 * @param {SnapshotFfmpegResult} res - Settled FFmpeg result.
 * @returns {string}
 */
function formatSnapshotFfmpegFailure(res) {
  if (res.error) {
    return formatErrorMessage(res.error);
  }
  const lines = extractFfmpegStderrLines(res.stderr);
  if (lines.length > 0) {
    return lines.join(' | ');
  }
  if (res.signal) {
    return 'terminated by ' + res.signal;
  }
  return 'exit code ' + String(res.status ?? 'unknown');
}

/**
 * Runs FFmpeg asynchronously (never blocking the event loop) with a hard kill timeout, capturing bounded stdout and
 * stderr. Always resolves, reporting spawn failures and kills through the result instead of rejecting.
 *
 * @param {readonly string[]} args - FFmpeg CLI arguments.
 * @param {Buffer|undefined} input - Bytes piped to FFmpeg stdin, if any.
 * @param {number} maxStdoutBytes - Stdout size after which FFmpeg is killed.
 * @returns {Promise<SnapshotFfmpegResult>}
 */
function runSnapshotFfmpeg(args, input, maxStdoutBytes) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    /**
     * @param {number|null} status
     * @param {string|null} signal
     * @param {Error|undefined} error
     */
    const settle = (status, signal, error) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        status,
        signal,
        error,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    };

    let child;
    try {
      child = childProcess.spawn('ffmpeg', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: SNAPSHOT_FFMPEG_TIMEOUT_MS,
        killSignal: SNAPSHOT_FFMPEG_KILL_SIGNAL,
      });
    } catch (err) {
      settle(null, null, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    child.on('error', (err) => settle(null, null, err));
    child.on('close', (code, signal) => settle(code, signal, undefined));
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        child.kill(SNAPSHOT_FFMPEG_KILL_SIGNAL);
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_SNAPSHOT_STDERR_BYTES) {
        stderrChunks.push(chunk);
      }
    });
    // FFmpeg may exit before consuming stdin (EPIPE); its exit status and stderr already report the cause.
    child.stdin.on('error', ignoreError);
    child.stdin.end(input);
  });
}

/**
 * Encodes one clean raw YUV420p frame Buffer into a single JPEG Buffer asynchronously using the shared
 * single-thread FFmpeg snapshot color-space pipeline, returning `null` on error or overflow.
 *
 * @param {Buffer} frameCopy - Isolated copy of a clean raw YUV420p frame.
 * @returns {Promise<Buffer|null>}
 */
function encodeCleanFrameToJpeg(frameCopy) {
  const baseArgs = buildEncodeJpegArgs(JPEG_PIPE_TARGET);
  const args = Object.freeze([...baseArgs.slice(0, -1), '-f', 'mjpeg', JPEG_PIPE_TARGET]);
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let overflowed = false;
    let settled = false;

    /** @param {Buffer|null} result */
    const settle = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = childProcess.spawn('ffmpeg', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: SNAPSHOT_FFMPEG_TIMEOUT_MS,
        killSignal: SNAPSHOT_FFMPEG_KILL_SIGNAL,
      });
    } catch (err) {
      settle(null);
      return;
    }

    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (code === 0 && !overflowed && stdoutBytes > 0) {
        settle(Buffer.concat(stdoutChunks));
      } else {
        settle(null);
      }
    });
    child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_SNAPSHOT_JPEG_BYTES) {
        overflowed = true;
        child.kill(SNAPSHOT_FFMPEG_KILL_SIGNAL);
        return;
      }
      stdoutChunks.push(buf);
    });
    // Drain stderr so FFmpeg never stalls on a full pipe buffer.
    child.stderr.on('data', ignoreError);
    // FFmpeg may exit before consuming stdin (EPIPE); exit code already reports the failure.
    child.stdin.on('error', ignoreError);
    child.stdin.end(frameCopy);
  });
}

/**
 * Decodes a JPEG file into a raw WxH YUV420p frame Buffer, returning the decoded frame or a
 * diagnostic error string when FFmpeg fails, times out, or produces a truncated buffer.
 *
 * @param {string} filePath - Filesystem path to a JPEG image.
 * @returns {Promise<{ frame: Uint8Array|null, error: string }>}
 */
async function tryDecodeJpegToYuv(filePath) {
  const r = await runSnapshotFfmpeg(buildDecodeJpegArgs(filePath), undefined, FRAME * MAX_FFMPEG_BUFFER_MULTIPLIER);
  if (!r.error && r.status === 0 && r.stdout.length === FRAME) {
    return {frame: r.stdout, error: ''};
  }
  if (!r.error && r.status === 0) {
    return {frame: null, error: 'unexpected output size (' + r.stdout.length + ' bytes, expected ' + FRAME + ')'};
  }
  return {frame: null, error: formatSnapshotFfmpegFailure(r)};
}

/**
 * Lists filenames in dir without throwing when the directory does not exist or is unreadable.
 *
 * @param {string} dir - Directory path.
 * @returns {Promise<string[]>}
 */
async function readDirEntries(dir) {
  try {
    return await fs.promises.readdir(dir);
  } catch (err) {
    // ENOENT / EACCES indicates the candidate cache directory is absent or unreadable.
    return [];
  }
}

/**
 * @typedef {Readonly<{
 *   canonicalPrefix: string,
 *   explicitSerial: string,
 *   legacySet: ReadonlySet<string>,
 *   foreignPrefixes: readonly string[],
 *   foreignLegacySet: ReadonlySet<string>,
 * }>} CameraCacheMatchContext
 */

/**
 * Returns true when otherCam represents a distinct configured camera rather than targetIdentity.
 *
 * @param {unknown} otherCam - Configured camera entry from `cfg.cameras`.
 * @param {{ lowerPrefix: string, lowerSerial: string }} targetIdentity - Normalized target camera keys.
 * @returns {boolean}
 */
function isDistinctConfiguredCamera(otherCam, targetIdentity) {
  const otherPrefix = CameraConfig.resolveCacheFilePrefix(otherCam).toLowerCase();
  if (!otherPrefix || otherPrefix === targetIdentity.lowerPrefix) {
    return false;
  }
  const otherSerial = CameraConfig.resolveExplicitSerial(otherCam).toLowerCase();
  return targetIdentity.lowerSerial && otherSerial ? otherSerial !== targetIdentity.lowerSerial : true;
}

/**
 * Builds the snapshot filename matching context for cam, including active prefixes of sibling configured cameras so
 * same-serial migration never claims a file actively owned by another configured camera.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @returns {CameraCacheMatchContext}
 */
function buildCameraCacheMatchContext(cam) {
  const canonicalPrefix = CameraConfig.resolveCacheFilePrefix(cam);
  const explicitSerial = CameraConfig.resolveExplicitSerial(cam);
  const legacySet = new Set(CameraConfig.resolveLegacyCacheFileNames(cam));
  const configuredCams = Array.isArray(cfg.cameras) ? cfg.cameras : [];
  const targetIdentity = {
    lowerPrefix: canonicalPrefix.toLowerCase(),
    lowerSerial: explicitSerial.toLowerCase(),
  };
  const distinctOthers = configuredCams.filter((other) => isDistinctConfiguredCamera(other, targetIdentity));
  const foreignPrefixes = Object.freeze(distinctOthers.map((other) => CameraConfig.resolveCacheFilePrefix(other)));
  const foreignLegacySet = new Set(distinctOthers.flatMap((other) => CameraConfig.resolveLegacyCacheFileNames(other)));
  return Object.freeze({canonicalPrefix, explicitSerial, legacySet, foreignPrefixes, foreignLegacySet});
}

/**
 * Returns true when fileName matches the active canonical prefix or legacy name of another configured camera.
 *
 * @param {string} fileName - Candidate directory entry basename.
 * @param {CameraCacheMatchContext} ctx - Camera cache match context.
 * @returns {boolean}
 */
function isOwnedByForeignCamera(fileName, ctx) {
  return ctx.foreignLegacySet.has(fileName)
    ? true
    : ctx.foreignPrefixes.some((foreignPrefix) => fileName.startsWith(foreignPrefix));
}

/**
 * Parses a pre-rename timestamped snapshot filename (`<serial>_snapshot_<ts>.jpg` or
 * `<old_name>_<serial>_snapshot_<ts>.jpg`) belonging to the same hardware serial as ctx, or returns null.
 *
 * @param {string} fileName - Candidate directory entry basename.
 * @param {CameraCacheMatchContext} ctx - Camera cache match context.
 * @returns {{ fileName: string, rawStamp: string }|null}
 */
function parseSameSerialTimestampedSnapshot(fileName, ctx) {
  if (
    !ctx.explicitSerial ||
    fileName.startsWith(ctx.canonicalPrefix) ||
    !fileName.endsWith(SNAPSHOT_JPEG_EXT) ||
    fileName.endsWith(SNAPSHOT_TEMP_SUFFIX) ||
    isOwnedByForeignCamera(fileName, ctx)
  ) {
    return null;
  }
  const infixIdx = fileName.lastIndexOf(SNAPSHOT_INFIX);
  if (infixIdx <= 0) {
    return null;
  }
  const stem = fileName.slice(0, infixIdx);
  const rawStamp = fileName.slice(infixIdx + SNAPSHOT_INFIX.length, fileName.length - SNAPSHOT_JPEG_EXT.length);
  return CameraConfig.matchesSerialSnapshotStem(stem, ctx.explicitSerial) && parseFileTimestampMs(rawStamp) > 0
    ? {fileName, rawStamp}
    : null;
}

/**
 * Returns true when fileName is a legacy `last_*.jpg` file belonging to cam's current or pre-rename identity.
 *
 * @param {string} fileName - Candidate directory entry basename.
 * @param {CameraCacheMatchContext} ctx - Camera cache match context.
 * @returns {boolean}
 */
function isMatchingLegacySnapshot(fileName, ctx) {
  if (ctx.legacySet.has(fileName)) {
    return true;
  }
  if (
    !ctx.explicitSerial ||
    !fileName.startsWith(LEGACY_SNAPSHOT_PREFIX) ||
    !fileName.endsWith(SNAPSHOT_JPEG_EXT) ||
    fileName.endsWith(SNAPSHOT_TEMP_SUFFIX) ||
    isOwnedByForeignCamera(fileName, ctx)
  ) {
    return false;
  }
  const stem = fileName.slice(LEGACY_SNAPSHOT_PREFIX.length, fileName.length - SNAPSHOT_JPEG_EXT.length);
  return CameraConfig.matchesSerialSnapshotStem(stem, ctx.explicitSerial);
}

/**
 * Returns true when fileName is an orphaned temporary snapshot encode artifact for cam's canonical or same-serial stem.
 *
 * @param {string} fileName - Basename inside the cache directory.
 * @param {CameraCacheMatchContext} ctx - Camera cache match context.
 * @returns {boolean}
 */
function isTempSnapshotForCamera(fileName, ctx) {
  if (!fileName.endsWith(SNAPSHOT_TEMP_SUFFIX)) {
    return false;
  }
  if (ctx.canonicalPrefix && fileName.startsWith(ctx.canonicalPrefix)) {
    return true;
  }
  if (!ctx.explicitSerial || isOwnedByForeignCamera(fileName, ctx)) {
    return false;
  }
  const baseName = fileName.slice(0, fileName.length - SNAPSHOT_TEMP_SUFFIX.length);
  const infixIdx = baseName.lastIndexOf(SNAPSHOT_INFIX);
  return infixIdx > 0 ? CameraConfig.matchesSerialSnapshotStem(baseName.slice(0, infixIdx), ctx.explicitSerial) : false;
}

/**
 * Extracts the epoch millisecond timestamp from a snapshot filename matching `<prefix><YYYY-MM-DD_HH-MM-SS>.jpg`,
 * or returns 0 when the filename belongs to another camera, a temp file, or an unrecognized name.
 *
 * @param {string} fileName - Basename inside the cache directory.
 * @param {string} prefix - Expected camera snapshot filename prefix (`<stem>_snapshot_`).
 * @returns {number}
 */
function extractCameraSnapshotTimestampMs(fileName, prefix) {
  if (
    !prefix ||
    !fileName.startsWith(prefix) ||
    !fileName.endsWith(SNAPSHOT_JPEG_EXT) ||
    fileName.endsWith(SNAPSHOT_TEMP_SUFFIX)
  ) {
    return 0;
  }
  const rawStamp = fileName.slice(prefix.length, fileName.length - SNAPSHOT_JPEG_EXT.length);
  return parseFileTimestampMs(rawStamp);
}

/**
 * Returns true when entry is an older snapshot, a pre-rename same-serial snapshot, or a legacy `last_*.jpg` file for
 * the same camera that was superseded by keepFileName.
 *
 * @param {string} entry - Candidate directory entry basename.
 * @param {{ keepFileName: string, matchCtx: CameraCacheMatchContext }} ctx - Superseded check context.
 * @returns {boolean}
 */
function isSupersededSnapshotEntry(entry, ctx) {
  if (entry === ctx.keepFileName) {
    return false;
  }
  return (
    isMatchingLegacySnapshot(entry, ctx.matchCtx) ||
    extractCameraSnapshotTimestampMs(entry, ctx.matchCtx.canonicalPrefix) > 0 ||
    parseSameSerialTimestampedSnapshot(entry, ctx.matchCtx) !== null
  );
}

/**
 * Sorts snapshot candidates newest-first by capture timestamp, breaking ties lexicographically descending.
 *
 * @param {{ fileName: string, takenAtMs: number }} a - First candidate.
 * @param {{ fileName: string, takenAtMs: number }} b - Second candidate.
 * @returns {number}
 */
function compareSnapshotsNewestFirst(a, b) {
  return b.takenAtMs !== a.takenAtMs ? b.takenAtMs - a.takenAtMs : b.fileName.localeCompare(a.fileName);
}

/**
 * Returns the unique timestamped cache file path in CACHE_DIR for a specific camera's verified live frame
 * (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `serial === name`, or
 * `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when they differ).
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @param {Date|number|string} [at] - Optional explicit capture timestamp or Date.
 * @returns {string} Filesystem path in CACHE_DIR.
 */
function getCacheFilePath(cam, at = undefined) {
  return path.join(CACHE_DIR, CameraConfig.resolveCacheFileName(cam, at));
}

/**
 * Migrates pre-rename same-serial timestamped snapshots (`<serial>_snapshot_<ts>.jpg` or
 * `<old_name>_<serial>_snapshot_<ts>.jpg`) into cam's current canonical prefix while preserving their capture
 * timestamps, removing exact-timestamp duplicates if the canonical file already exists.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @param {{ cacheDir: string, entrySet: Set<string>, matchCtx: CameraCacheMatchContext }} state - Directory state.
 * @returns {Promise<void>}
 */
async function migrateSameSerialTimestampedFiles(cam, state) {
  const {cacheDir, entrySet, matchCtx} = state;
  for (const entry of [...entrySet]) {
    const parsed = parseSameSerialTimestampedSnapshot(entry, matchCtx);
    if (!parsed) {
      continue;
    }
    const srcPath = path.join(cacheDir, parsed.fileName);
    const targetName = CameraConfig.resolveCacheFileName(cam, parsed.rawStamp);
    if (entrySet.has(targetName)) {
      await fs.promises.rm(srcPath, {force: true}).catch(ignoreError);
      entrySet.delete(parsed.fileName);
      continue;
    }
    await fs.promises.rename(srcPath, path.join(cacheDir, targetName));
    entrySet.delete(parsed.fileName);
    entrySet.add(targetName);
  }
}

/**
 * Migrates pre-rename same-serial timestamped snapshots and legacy `last_<name>[_<serial>].jpg` files to the current
 * `<name>[_<serial>]_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` format, or removes leftover legacy files when a timestamped
 * snapshot already exists.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @param {string} [cacheDir=CACHE_DIR] - Snapshot cache directory.
 * @returns {Promise<void>}
 */
async function migrateLegacyCacheFile(cam, cacheDir = CACHE_DIR) {
  const entries = await readDirEntries(cacheDir);
  if (entries.length === 0) {
    return;
  }
  const matchCtx = buildCameraCacheMatchContext(cam);
  if (!matchCtx.canonicalPrefix && matchCtx.legacySet.size === 0) {
    return;
  }
  const entrySet = new Set(entries);
  try {
    await migrateSameSerialTimestampedFiles(cam, {cacheDir, entrySet, matchCtx});
    const canonicalLegacy = [...matchCtx.legacySet].filter((name) => entrySet.has(name));
    const renamedLegacy = [...entrySet].filter(
      (entry) => !matchCtx.legacySet.has(entry) && isMatchingLegacySnapshot(entry, matchCtx)
    );
    const existingLegacy = [...canonicalLegacy, ...renamedLegacy];
    if (existingLegacy.length === 0) {
      return;
    }
    const hasCanonicalSnapshot = (/** @type {string} */ entry) =>
      extractCameraSnapshotTimestampMs(entry, matchCtx.canonicalPrefix) > 0;
    if ([...entrySet].some(hasCanonicalSnapshot)) {
      await Promise.all(
        existingLegacy.map((name) => fs.promises.rm(path.join(cacheDir, name), {force: true}).catch(ignoreError))
      );
      return;
    }
    const primaryLegacyPath = path.join(cacheDir, existingLegacy[0]);
    const st = await fs.promises.stat(primaryLegacyPath);
    const migratedPath = path.join(cacheDir, CameraConfig.resolveCacheFileName(cam, st.mtimeMs));
    await fs.promises.rename(primaryLegacyPath, migratedPath);
    if (existingLegacy.length > 1) {
      await Promise.all(
        existingLegacy
          .slice(1)
          .map((name) => fs.promises.rm(path.join(cacheDir, name), {force: true}).catch(ignoreError))
      );
    }
  } catch (err) {
    // Ignore read-only or transient filesystem errors during legacy cache migration.
  }
}

/**
 * Removes older timestamped snapshots, pre-rename same-serial snapshots, and any legacy `last_*.jpg` files for cam in
 * cacheDir once keepFileName has been verified or atomically renamed into place.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @param {string} cacheDir - Snapshot cache directory.
 * @param {string} keepFileName - Active snapshot basename to preserve.
 * @returns {Promise<void>}
 */
async function removeSupersededSnapshots(cam, cacheDir, keepFileName) {
  const entries = await readDirEntries(cacheDir);
  if (entries.length === 0) {
    return;
  }
  const checkCtx = {keepFileName, matchCtx: buildCameraCacheMatchContext(cam)};
  const isSuperseded = (/** @type {string} */ entry) => isSupersededSnapshotEntry(entry, checkCtx);
  const staleFiles = entries.filter(isSuperseded);
  await Promise.all(
    staleFiles.map((entry) => fs.promises.rm(path.join(cacheDir, entry), {force: true}).catch(ignoreError))
  );
}

/**
 * Lists timestamped snapshot candidates for cam in cacheDir sorted newest-first, removing any orphaned temp files.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @param {string} cacheDir - Candidate snapshot cache directory.
 * @returns {Promise<Array<{ fileName: string, filePath: string, takenAtMs: number }>>}
 */
async function listCameraSnapshotCandidates(cam, cacheDir) {
  await migrateLegacyCacheFile(cam, cacheDir);
  const entries = await readDirEntries(cacheDir);
  if (entries.length === 0) {
    return [];
  }
  const matchCtx = buildCameraCacheMatchContext(cam);
  /** @type {Array<{ fileName: string, filePath: string, takenAtMs: number }>} */
  const candidates = [];
  for (const entry of entries) {
    if (isTempSnapshotForCamera(entry, matchCtx)) {
      await fs.promises.rm(path.join(cacheDir, entry), {force: true}).catch(ignoreError);
      continue;
    }
    const takenAtMs = extractCameraSnapshotTimestampMs(entry, matchCtx.canonicalPrefix);
    if (takenAtMs > 0) {
      candidates.push({fileName: entry, filePath: path.join(cacheDir, entry), takenAtMs});
    }
  }
  candidates.sort(compareSnapshotsNewestFirst);
  return candidates;
}

/**
 * Formats the user-friendly startup INFO message describing a restored snapshot file, its local capture timestamp,
 * and its relative age, or returns an empty string when no cached snapshot was loaded.
 *
 * @param {{
 *   frame?: Uint8Array|null,
 *   lastSeen?: string,
 *   fileName?: string,
 *   filePath?: string,
 *   takenAtMs?: number
 * }|null|undefined} snapshot - Loaded snapshot descriptor.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function formatLoadedSnapshotLog(snapshot, now = Date.now()) {
  const fileName = snapshot && snapshot.fileName ? String(snapshot.fileName) : '';
  if (!fileName) {
    return '';
  }
  const takenAtMs = snapshot && typeof snapshot.takenAtMs === 'number' ? snapshot.takenAtMs : 0;
  if (takenAtMs <= 0) {
    return LOADED_SNAPSHOT_PREFIX + fileName;
  }
  const takenText = formatLocalTimestamp(new Date(takenAtMs));
  const ageText = formatRelativeAge(now - takenAtMs);
  const ageSuffix = ageText ? ', ' + ageText : '';
  return LOADED_SNAPSHOT_PREFIX + fileName + ' (taken ' + takenText + ageSuffix + ')';
}

/**
 * Loads the latest cached live frame for a camera from CACHE_DIR (or fallback temp directory) if one was saved
 * prior to a container restart, cleaning up any superseded older files. FFmpeg runs off the event loop so startup
 * health probes keep answering.
 *
 * @param {CameraConfig|SnapshotCacheCamera|{ name?: string, serial?: string, rtsp_url?: string }} cam
 *   - Camera or config.
 * @returns {Promise<LoadedSnapshotResult>}
 */
async function loadCachedFrame(cam) {
  const candidateDirs = CACHE_DIR === os.tmpdir() ? [CACHE_DIR] : [CACHE_DIR, os.tmpdir()];
  for (const dir of candidateDirs) {
    const candidates = await listCameraSnapshotCandidates(cam, dir);
    for (const cand of candidates) {
      const {frame: decoded, error: decodeErr} = await tryDecodeJpegToYuv(cand.filePath);
      if (decoded) {
        await removeSupersededSnapshots(cam, dir, cand.fileName);
        const lastSeen = formatLocalHm(new Date(cand.takenAtMs));
        log.debug(cam, 'decoded cached snapshot from ' + cand.filePath + ' (lastSeen=' + lastSeen + ')');
        return Object.freeze({
          frame: decoded,
          lastSeen,
          fileName: cand.fileName,
          filePath: cand.filePath,
          takenAtMs: cand.takenAtMs,
        });
      }
      log.warn(cam, 'failed to decode cached snapshot at ' + cand.filePath + (decodeErr ? ': ' + decodeErr : ''));
    }
  }
  log.debug(cam, 'no cached snapshot found in ' + CACHE_DIR);
  return Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});
}

/**
 * Saves the camera's latest verified raw YUV420p live frame to CACHE_DIR as a timestamped JPEG snapshot without
 * blocking the event loop: encodes a private copy of the frame into a temp file, atomically renames it into place,
 * and removes any older snapshot file for that camera so a failed or killed encode never truncates the previous one.
 * Skips the save while one for the same camera is still running. Never rejects.
 *
 * @param {SnapshotCacheCamera} cam - Camera instance.
 * @returns {Promise<void>}
 */
async function saveCachedFrame(cam) {
  const frames = cam.getFrames();
  if (!frames.hasValidSnapshotFrame()) {
    return;
  }
  const cameraSaveKey = path.join(CACHE_DIR, CameraConfig.resolveCacheFilePrefix(cam));
  if (pendingSaves.has(cameraSaveKey)) {
    log.debug(cam, 'skipping cached snapshot save, previous save still running');
    return;
  }
  const lastFrame = frames.getLastFrame();
  if (!lastFrame) {
    return;
  }
  const targetFile = getCacheFilePath(cam);
  const tempFile = targetFile + SNAPSHOT_TEMP_SUFFIX;
  const frameCopy = Buffer.from(lastFrame);
  const saveTask = (async () => {
    try {
      const r = await runSnapshotFfmpeg(buildEncodeJpegArgs(tempFile), frameCopy, ENCODE_MAX_STDOUT_BYTES);
      if (!r.error && r.status === 0) {
        await fs.promises.rename(tempFile, targetFile);
        await removeSupersededSnapshots(cam, CACHE_DIR, path.basename(targetFile));
        log.debug(cam, 'saved cached snapshot to ' + targetFile);
      } else {
        log.warn(cam, 'failed to save cached snapshot: ' + formatSnapshotFfmpegFailure(r));
      }
    } catch (err) {
      log.warn(cam, 'error saving cached snapshot: ' + formatErrorMessage(err));
    } finally {
      pendingSaves.delete(cameraSaveKey);
      await fs.promises.rm(tempFile, {force: true}).catch(ignoreError);
    }
  })();
  pendingSaves.set(cameraSaveKey, saveTask);
  await saveTask;
}

/**
 * Resolves once every currently in-flight snapshot FFmpeg encode and atomic file rename settles.
 *
 * @returns {Promise<void>}
 */
async function waitForPendingSnapshotSaves() {
  if (pendingSaves.size === 0) {
    return;
  }
  await Promise.allSettled([...pendingSaves.values()]);
}

module.exports = {
  buildDecodeJpegArgs,
  buildEncodeJpegArgs,
  encodeCleanFrameToJpeg,
  getCacheFilePath,
  migrateLegacyCacheFile,
  formatLoadedSnapshotLog,
  loadCachedFrame,
  saveCachedFrame,
  waitForPendingSnapshotSaves,
};
