// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Built-in HTTP server exposing:
 *   - POST/GET /api/wake/:cameras (external pre-wake webhook for CLI testing or external services)
 *   - GET/HEAD /api/config (build version, Git commit hash & sanitized resolved runtime config in JSON)
 *   - GET/HEAD /api/status (full runtime status, upstream services, stations & per-camera telemetry)
 *   - GET/HEAD /api/trace/summary (binary flight recorder status and counters)
 *   - GET/HEAD /api/masks (privacy-mask FSM state, tracked boxes, scores, backends, debug mode & hints)
 *   - GET/HEAD /api/masks/:camera/snapshot.jpg (on-demand clean JPEG encoded from lastFrame)
 *   - POST /api/masks/:camera/probe (immediate off-thread privacy-mask detection probe)
 *   - POST /api/masks/:camera/debug (runtime debug_overlay toggle with auto-expiry TTL)
 *   - GET/HEAD /ui/masks (zero-dependency read-only HTML5 canvas box picker)
 *   - GET/HEAD /healthz (minimal container process liveness check)
 */
'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const http = require('node:http');
const {HTTP_PORT, MASK_DEBUG_OVERLAYS} = require('../config');
const {resolveRuntimeEnv} = require('../config/env');
const {Camera} = require('../domain/camera');
const {log, formatErrorMessage} = require('../logger');
const {buildEncodeJpegArgs} = require('../overlay/snapshot-cache');
const {getTraceSummary} = require('../trace');
const {buildConfigPayload, buildStatusPayload, buildCameraMasksSummary, buildMasksPayload} = require('./api-payloads');
const {
  HTTP_STATUS_OK,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_METHOD_NOT_ALLOWED,
  HTTP_STATUS_UNPROCESSABLE,
  HTTP_STATUS_INTERNAL_ERROR,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  ERROR_CODES,
  sendJson,
  sendJsonClose,
  sendJsonHead,
} = require('./http-responses');
const {MASK_UI_PATH, MASK_UI_PATH_SLASH, writeMaskUiResponse} = require('./mask-ui');
const {
  normalizeLookupKey,
  resolveTargetSelection,
  resolveTargetCameras,
  readJsonBody,
  canServeWakeRequest,
  handleWakeHttpRequest,
} = require('./wake-request');

const HEALTH_OK_PAYLOAD = Object.freeze({ok: true});
const HEALTH_SHUTTING_DOWN_PAYLOAD = Object.freeze({ok: false});
const HEALTH_OK_BODY = Buffer.from(JSON.stringify(HEALTH_OK_PAYLOAD));
const HEALTH_SHUTTING_DOWN_BODY = Buffer.from(JSON.stringify(HEALTH_SHUTTING_DOWN_PAYLOAD));
const HEALTH_OK_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  'Content-Length': String(HEALTH_OK_BODY.byteLength),
  'Cache-Control': 'no-store',
  Connection: 'close',
});
const HEALTH_SHUTTING_DOWN_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  'Content-Length': String(HEALTH_SHUTTING_DOWN_BODY.byteLength),
  'Cache-Control': 'no-store',
  Connection: 'close',
});
const HEALTH_PATHS = new Set(['/healthz', '/health']);
const HTTP_METHODS = Object.freeze({
  GET: 'GET',
  HEAD: 'HEAD',
  POST: 'POST',
});
const READONLY_METHODS = Object.freeze(new Set([HTTP_METHODS.GET, HTTP_METHODS.HEAD]));
const POST_ONLY_METHODS = Object.freeze(new Set([HTTP_METHODS.POST]));
const WAKE_METHODS = Object.freeze(new Set([HTTP_METHODS.POST, HTTP_METHODS.GET]));
const ALLOWED_WAKE_METHODS_HEADER = 'POST, GET';
const ALLOWED_READONLY_METHODS_HEADER = 'GET, HEAD';
const ALLOWED_POST_ONLY_METHODS_HEADER = 'POST';
const WAKE_PATH_EXACT = '/api/wake';
const WAKE_PATH_PREFIX = '/api/wake/';
const API_PATH_EXACT = '/api';
const API_PATH_PREFIX = '/api/';
const CONFIG_PATH = '/api/config';
const STATUS_PATH = '/api/status';
const TRACE_SUMMARY_PATH = '/api/trace/summary';
const MASKS_PATH = '/api/masks';
const MASKS_PATH_PREFIX = '/api/masks/';
const MASK_SNAPSHOT_SUFFIX = '/snapshot.jpg';
const MASK_PROBE_SUFFIX = '/probe';
const MASK_DEBUG_SUFFIX = '/debug';
const HTTP_STATUS_UNAUTHORIZED = 401;
const UNAUTHORIZED_ERROR_CODE = 'UNAUTHORIZED';
const SNAPSHOT_UNAVAILABLE_ERROR_CODE = 'SNAPSHOT_UNAVAILABLE';
const BEARER_WWW_AUTHENTICATE_HEADER = 'Bearer';
const BEARER_AUTH_REGEX = /^Bearer[ \t]+(\S+)$/i;
const TOKEN_HASH_ALGORITHM = 'sha256';
const MS_PER_SECOND = 1000;
const DEFAULT_DEBUG_OVERLAY_TTL_SECS = 600;
const MAX_DEBUG_OVERLAY_TTL_SECS = 86400;
const DEFAULT_SNAPSHOT_MIN_INTERVAL_MS = 1000;
const SNAPSHOT_JPEG_TIMEOUT_MS = 10000;
const SNAPSHOT_JPEG_KILL_SIGNAL = 'SIGKILL';
const MAX_SNAPSHOT_JPEG_BYTES = 4194304;
const JPEG_PIPE_TARGET = 'pipe:1';
/** @type {ReadonlySet<string>} */
const VALID_MASK_DEBUG_MODES = Object.freeze(new Set(Object.values(MASK_DEBUG_OVERLAYS)));
const SHUTTING_DOWN_ERROR = 'Bridge is shutting down';
const ignoreStreamError = () => {};

/**
 * @typedef {{
 *   jpeg: Buffer,
 *   encodedAt: number,
 * }} CachedMaskSnapshot
 */
/**
 * @typedef {{
 *   cache: Map<string, CachedMaskSnapshot>,
 *   inFlight: Map<string, Promise<Buffer|null>>,
 *   minIntervalMs: number,
 *   encodeSnapshotJpeg: (frameCopy: Buffer, cam: Camera) => Promise<Buffer|null>,
 * }} MaskSnapshotState
 */
/**
 * @typedef {{
 *   urlObj: URL,
 *   cams: Camera[],
 *   wakeCameraExternal: (
 *     cam: Camera,
 *     req: { durationMs: number, reason: string, createEvent: boolean, delayMs?: number }
 *   ) => Record<string, unknown>,
 *   isShuttingDown?: () => boolean,
 *   now: () => number,
 *   snapshotState: MaskSnapshotState,
 *   probeCameraMasks?: (
 *     cam: Camera,
 *     opts: { now: number }
 *   ) => Promise<Record<string, unknown>>|Record<string, unknown>,
 *   rerenderSleepingCards?: (
 *     cam: Camera,
 *     opts: { now: number, mode: string, ttlSecs: number }
 *   ) => Promise<void>|void,
 * }} HttpRouteContext
 */
/**
 * @typedef {{
 *   wakeCameraExternal: (
 *     cam: Camera,
 *     req: { durationMs: number, reason: string, createEvent: boolean, delayMs?: number }
 *   ) => Record<string, unknown>,
 *   isShuttingDown?: () => boolean,
 *   httpToken?: string,
 *   now?: () => number,
 *   encodeSnapshotJpeg?: (frameCopy: Buffer, cam: Camera) => Promise<Buffer|null>,
 *   probeCameraMasks?: (
 *     cam: Camera,
 *     opts: { now: number }
 *   ) => Promise<Record<string, unknown>>|Record<string, unknown>,
 *   rerenderSleepingCards?: (
 *     cam: Camera,
 *     opts: { now: number, mode: string, ttlSecs: number }
 *   ) => Promise<void>|void,
 *   snapshotMinIntervalMs?: number,
 * }} HttpServerHooks
 */

/** @type {http.Server|null} */
let httpServer = null;

/**
 * Returns the static frozen JSON payload for GET /healthz (and /health).
 * Reports healthy ({ok: true}) whenever the bridge process is running and not shutting down,
 * with zero external-service dependencies or per-request allocations.
 *
 * @param {boolean} [shuttingDown=false] - Whether the bridge is shutting down.
 * @returns {Readonly<{ ok: boolean }>}
 */
function buildHealthPayload(shuttingDown = false) {
  return shuttingDown ? HEALTH_SHUTTING_DOWN_PAYLOAD : HEALTH_OK_PAYLOAD;
}

/**
 * Extracts the pathname from a standard origin-form HTTP request target without allocating a URL object.
 *
 * @param {string|undefined} rawUrl - Raw IncomingMessage url string.
 * @returns {string}
 */
function extractFastPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) {
    return '';
  }
  const queryIdx = rawUrl.indexOf('?');
  return queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
}

/**
 * Returns true if pathname matches a container liveness endpoint (/healthz or /health).
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {boolean}
 */
function isHealthPathname(pathname) {
  return HEALTH_PATHS.has(pathname);
}

/**
 * Returns true if pathname matches `/api/wake` or `/api/wake/:cameras`.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {boolean}
 */
function isWakePathname(pathname) {
  return pathname === WAKE_PATH_EXACT ? true : pathname.startsWith(WAKE_PATH_PREFIX);
}

/**
 * Returns true if pathname targets a protected `/api` or `/api/*` endpoint.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {boolean}
 */
function isApiPathname(pathname) {
  return pathname === API_PATH_EXACT ? true : pathname.startsWith(API_PATH_PREFIX);
}

/**
 * Returns true if pathname matches the open `/ui/masks` picker shell.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {boolean}
 */
function isMaskUiPathname(pathname) {
  return pathname === MASK_UI_PATH ? true : pathname === MASK_UI_PATH_SLASH;
}

/**
 * Extracts the raw single `:camera` path segment from `/api/masks/:camera/<suffix>`, or returns `''`.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @param {string} suffix - Required trailing route suffix (e.g. `'/snapshot.jpg'`).
 * @returns {string}
 */
function extractMaskCameraToken(pathname, suffix) {
  if (!pathname.startsWith(MASKS_PATH_PREFIX) || !pathname.endsWith(suffix)) {
    return '';
  }
  const token = pathname.slice(MASKS_PATH_PREFIX.length, pathname.length - suffix.length);
  return token.length > 0 && !token.includes('/') ? token : '';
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
        timeout: SNAPSHOT_JPEG_TIMEOUT_MS,
        killSignal: SNAPSHOT_JPEG_KILL_SIGNAL,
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
        child.kill(SNAPSHOT_JPEG_KILL_SIGNAL);
        return;
      }
      stdoutChunks.push(buf);
    });
    // Drain stderr so FFmpeg never stalls on a full pipe buffer.
    child.stderr.on('data', ignoreStreamError);
    // FFmpeg may exit before reading stdin (EPIPE); exit code already reports the failure.
    child.stdin.on('error', ignoreStreamError);
    child.stdin.end(frameCopy);
  });
}

/**
 * Resolves a single camera path token (name, serial, or slugified title) for `/api/masks/:camera/*` endpoints.
 *
 * @param {string} rawToken - Raw URL-encoded camera token.
 * @param {Camera[]} cams - Configured Camera instances.
 * @returns {{ invalidEncoding: boolean, cam: Camera|null, token: string }}
 */
function resolveSingleMaskCamera(rawToken, cams) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawToken);
  } catch (err) {
    return {invalidEncoding: true, cam: null, token: rawToken};
  }
  const trimmed = decoded.trim();
  if (!trimmed) {
    return {invalidEncoding: false, cam: null, token: ''};
  }
  const lower = trimmed.toLowerCase();
  const slug = normalizeLookupKey(trimmed);
  for (const cam of cams) {
    if (cam.matchesTargetToken(lower, slug, normalizeLookupKey)) {
      return {invalidEncoding: false, cam, token: trimmed};
    }
  }
  return {invalidEncoding: false, cam: null, token: trimmed};
}

/**
 * Writes a 400/408/413/415 JSON body-read error, closing the socket on early abort (413/408).
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {Extract<import('./wake-request').JsonBodyReadOutcome, {ok: false}>} bodyResult - Body read error.
 */
function respondMaskBodyError(req, res, bodyResult) {
  const statusCode = bodyResult.statusCode || HTTP_STATUS_BAD_REQUEST;
  const payload = {
    ok: false,
    error_code: bodyResult.errorCode || ERROR_CODES.INVALID_REQUEST,
    error: bodyResult.error,
  };
  if (bodyResult.closeConnection) {
    if (typeof res.once === 'function') {
      res.once('finish', () => {
        if (req.socket && typeof req.socket.destroySoon === 'function') {
          req.socket.destroySoon();
        }
      });
    }
    sendJsonClose(res, statusCode, payload);
    return;
  }
  sendJson(res, statusCode, payload);
}

/**
 * Sends a structured 400 or 404 response when a `/api/masks/:camera/*` target cannot be resolved.
 *
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {{ invalidEncoding: boolean, token: string }} lookup - Single-camera resolution result.
 * @param {Camera[]} cams - Configured Camera instances.
 */
function sendMaskCameraLookupError(res, lookup, cams) {
  if (lookup.invalidEncoding) {
    sendJson(res, HTTP_STATUS_BAD_REQUEST, {
      ok: false,
      error_code: ERROR_CODES.INVALID_TARGET_ENCODING,
      error: 'Malformed camera target in URL path',
    });
    return;
  }
  sendJson(res, HTTP_STATUS_NOT_FOUND, {
    ok: false,
    error_code: ERROR_CODES.CAMERA_NOT_FOUND,
    error: 'Unknown camera target: ' + lookup.token,
    unknown: [lookup.token],
    available: cams.map((c) => c.toAvailableCameraSummary()),
  });
}

/**
 * Validates `mode` (`off | outline | grid | full`) and optional `ttl_secs` (`0..86400`, default `600`, or `0` for
 * `off`) from parsed JSON body and URL query parameters.
 *
 * @param {Record<string, unknown>} body - Parsed JSON request body.
 * @param {URL} urlObj - Parsed request URL.
 * @returns {{
 *   ok: true,
 *   mode: 'off'|'outline'|'grid'|'full',
 *   ttlSecs: number,
 * } | {
 *   ok: false,
 *   error: string,
 * }}
 */
function parseMaskDebugParams(body, urlObj) {
  const rawMode = body.mode ?? urlObj.searchParams.get('mode');
  if (typeof rawMode !== 'string') {
    return {ok: false, error: 'mode must be one of: off, outline, grid, full'};
  }
  const normalizedMode = rawMode.trim().toLowerCase();
  if (!VALID_MASK_DEBUG_MODES.has(normalizedMode)) {
    return {ok: false, error: 'mode must be one of: off, outline, grid, full'};
  }
  const mode = /** @type {'off'|'outline'|'grid'|'full'} */ (normalizedMode);
  const rawTtl = body.ttl_secs ?? urlObj.searchParams.get('ttl_secs');
  if (rawTtl === undefined || rawTtl === null) {
    return {ok: true, mode, ttlSecs: mode === MASK_DEBUG_OVERLAYS.OFF ? 0 : DEFAULT_DEBUG_OVERLAY_TTL_SECS};
  }
  const emptyStr = typeof rawTtl === 'string' && !rawTtl.trim();
  const invalidType = typeof rawTtl === 'boolean' || typeof rawTtl === 'object' || emptyStr;
  const numericTtl = Number(rawTtl);
  if (invalidType || !Number.isFinite(numericTtl) || numericTtl < 0 || numericTtl > MAX_DEBUG_OVERLAY_TTL_SECS) {
    return {ok: false, error: 'ttl_secs must be a number between 0 and ' + MAX_DEBUG_OVERLAY_TTL_SECS};
  }
  return {ok: true, mode, ttlSecs: numericTtl};
}

/**
 * Handles GET/HEAD /api/masks/:camera/snapshot.jpg by serving a clean, rate-limited and deduplicated on-demand JPEG
 * encoded from `cam.getFrames().getLastFrame()`.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {HttpRouteContext} ctx - Request routing context.
 * @returns {Promise<void>}
 */
async function handleMaskSnapshotRequest(req, res, ctx) {
  if (ctx.isShuttingDown && ctx.isShuttingDown()) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: ERROR_CODES.BRIDGE_SHUTTING_DOWN,
      error: SHUTTING_DOWN_ERROR,
    });
    return;
  }
  const rawToken = extractMaskCameraToken(ctx.urlObj.pathname, MASK_SNAPSHOT_SUFFIX);
  const lookup = resolveSingleMaskCamera(rawToken, ctx.cams);
  if (!lookup.cam) {
    sendMaskCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  const cam = lookup.cam;
  const frames = cam.getFrames();
  const lastFrame = frames.hasValidSnapshotFrame() ? frames.getLastFrame() : null;
  if (!lastFrame) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: SNAPSHOT_UNAVAILABLE_ERROR_CODE,
      error: 'No clean snapshot frame available for camera: ' + cam.getName(),
    });
    return;
  }
  if (req.method === HTTP_METHODS.HEAD) {
    res.writeHead(HTTP_STATUS_OK, {'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store'});
    res.end();
    return;
  }

  const state = ctx.snapshotState;
  const camKey = cam.getName();
  const nowMs = ctx.now();
  const cached = state.cache.get(camKey);
  if (cached && nowMs - cached.encodedAt < state.minIntervalMs) {
    res.writeHead(HTTP_STATUS_OK, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(cached.jpeg.byteLength),
      'Cache-Control': 'no-store',
    });
    res.end(cached.jpeg);
    return;
  }

  let encodePromise = state.inFlight.get(camKey);
  if (!encodePromise) {
    const frameCopy = Buffer.from(lastFrame);
    encodePromise = Promise.resolve()
      .then(() => state.encodeSnapshotJpeg(frameCopy, cam))
      .then((jpeg) => {
        if (jpeg && jpeg.byteLength > 0) {
          state.cache.set(camKey, {jpeg, encodedAt: ctx.now()});
          return jpeg;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        state.inFlight.delete(camKey);
      });
    state.inFlight.set(camKey, encodePromise);
  }

  const jpeg = await encodePromise;
  if (!jpeg) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: SNAPSHOT_UNAVAILABLE_ERROR_CODE,
      error: 'Failed to encode clean snapshot for camera: ' + cam.getName(),
    });
    return;
  }
  res.writeHead(HTTP_STATUS_OK, {
    'Content-Type': 'image/jpeg',
    'Content-Length': String(jpeg.byteLength),
    'Cache-Control': 'no-store',
  });
  res.end(jpeg);
}

/**
 * Handles POST /api/masks/:camera/probe by triggering an immediate off-thread probe via an injected callback
 * or the camera's `PrivacyMaskTracker.runProbe()` fallback.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {HttpRouteContext} ctx - Request routing context.
 * @returns {Promise<void>}
 */
async function handleMaskProbeRequest(req, res, ctx) {
  if (ctx.isShuttingDown && ctx.isShuttingDown()) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: ERROR_CODES.BRIDGE_SHUTTING_DOWN,
      error: SHUTTING_DOWN_ERROR,
    });
    return;
  }
  const rawToken = extractMaskCameraToken(ctx.urlObj.pathname, MASK_PROBE_SUFFIX);
  const lookup = resolveSingleMaskCamera(rawToken, ctx.cams);
  if (lookup.invalidEncoding) {
    sendMaskCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    respondMaskBodyError(req, res, bodyResult);
    return;
  }
  if (!lookup.cam) {
    sendMaskCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  const cam = lookup.cam;
  const tracker = cam.getPrivacyMasks();
  if (!tracker) {
    sendJson(res, HTTP_STATUS_UNPROCESSABLE, {
      ok: false,
      error_code: ERROR_CODES.UNSUPPORTED_OPERATION,
      error: 'Privacy masks are not enabled on camera: ' + cam.getName(),
    });
    return;
  }

  const nowMs = ctx.now();
  /** @type {Record<string, unknown>} */
  let probeResult;
  if (typeof ctx.probeCameraMasks === 'function') {
    probeResult = (await ctx.probeCameraMasks(cam, {now: nowMs})) || {};
  } else {
    const frames = cam.getFrames();
    const lastFrame = frames.hasValidSnapshotFrame() ? frames.getLastFrame() : null;
    if (!lastFrame) {
      sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
        ok: false,
        error_code: SNAPSHOT_UNAVAILABLE_ERROR_CODE,
        error: 'No clean snapshot frame available for camera: ' + cam.getName(),
      });
      return;
    }
    probeResult = await tracker.runProbe(Buffer.from(lastFrame), nowMs);
  }

  if (probeResult.ok === false) {
    const statusCode =
      typeof probeResult.statusCode === 'number' ? probeResult.statusCode : HTTP_STATUS_SERVICE_UNAVAILABLE;
    sendJson(res, statusCode, {
      ok: false,
      error_code: typeof probeResult.errorCode === 'string' ? probeResult.errorCode : SNAPSHOT_UNAVAILABLE_ERROR_CODE,
      error: typeof probeResult.error === 'string' ? probeResult.error : 'Mask probe unavailable',
    });
    return;
  }

  const summary = buildCameraMasksSummary(cam, nowMs);
  const topScores =
    probeResult.topScores && typeof probeResult.topScores === 'object' ? probeResult.topScores : undefined;
  const probeError = typeof probeResult.error === 'string' && probeResult.error ? probeResult.error : undefined;
  sendJson(res, HTTP_STATUS_OK, {
    ok: true,
    camera: cam.getName(),
    applied: Boolean(probeResult.applied),
    boxes_changed: Boolean(probeResult.boxesChanged),
    stale: Boolean(probeResult.stale),
    state: summary.state,
    masks: summary.masks,
    ...(probeError ? {error: probeError} : {}),
    ...(topScores ? {top_scores: topScores} : {}),
  });
}

/**
 * Handles POST /api/masks/:camera/debug by validating `mode` and `ttl_secs` (default `600`), applying the
 * runtime override to `cam.getPrivacyMasks()`, and invoking the sleeping-card re-render hook when provided.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {HttpRouteContext} ctx - Request routing context.
 * @returns {Promise<void>}
 */
async function handleMaskDebugRequest(req, res, ctx) {
  if (ctx.isShuttingDown && ctx.isShuttingDown()) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: ERROR_CODES.BRIDGE_SHUTTING_DOWN,
      error: SHUTTING_DOWN_ERROR,
    });
    return;
  }
  const rawToken = extractMaskCameraToken(ctx.urlObj.pathname, MASK_DEBUG_SUFFIX);
  const lookup = resolveSingleMaskCamera(rawToken, ctx.cams);
  if (lookup.invalidEncoding) {
    sendMaskCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    respondMaskBodyError(req, res, bodyResult);
    return;
  }
  if (!lookup.cam) {
    sendMaskCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  const cam = lookup.cam;
  const tracker = cam.getPrivacyMasks();
  if (!tracker) {
    sendJson(res, HTTP_STATUS_UNPROCESSABLE, {
      ok: false,
      error_code: ERROR_CODES.UNSUPPORTED_OPERATION,
      error: 'Privacy masks are not enabled on camera: ' + cam.getName(),
    });
    return;
  }
  const parsed = parseMaskDebugParams(bodyResult.body, ctx.urlObj);
  if (!parsed.ok) {
    sendJson(res, HTTP_STATUS_BAD_REQUEST, {
      ok: false,
      error_code: ERROR_CODES.INVALID_REQUEST,
      error: parsed.error,
    });
    return;
  }

  const nowMs = ctx.now();
  const ttlMs = Math.round(parsed.ttlSecs * MS_PER_SECOND);
  tracker.setDebugOverlayOverride(parsed.mode, ttlMs, nowMs);
  if (typeof ctx.rerenderSleepingCards === 'function') {
    await ctx.rerenderSleepingCards(cam, {now: nowMs, mode: parsed.mode, ttlSecs: parsed.ttlSecs});
  }
  sendJson(res, HTTP_STATUS_OK, {
    ok: true,
    camera: cam.getName(),
    mode: tracker.getEffectiveDebugOverlay(nowMs),
    ttl_secs: parsed.ttlSecs,
    expires_at: ttlMs > 0 ? nowMs + ttlMs : null,
  });
}

/**
 * Computes a fixed-length SHA-256 digest for constant-time Bearer token verification without leaking token length.
 *
 * @param {string} token - Raw Bearer token string.
 * @returns {Buffer}
 */
function hashBearerToken(token) {
  return crypto.createHash(TOKEN_HASH_ALGORITHM).update(token, 'utf8').digest();
}

/**
 * Returns true when req presents a valid `Authorization: Bearer <token>` matching expectedTokenDigest.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {Buffer|null} expectedTokenDigest - Precomputed SHA-256 digest of BRIDGE_HTTP_TOKEN, or null when auth is off.
 * @returns {boolean}
 */
function isAuthorizedBearerRequest(req, expectedTokenDigest) {
  if (!expectedTokenDigest) {
    return true;
  }
  const rawAuth = req && req.headers ? req.headers.authorization : undefined;
  if (typeof rawAuth !== 'string') {
    return false;
  }
  const match = BEARER_AUTH_REGEX.exec(rawAuth.trim());
  return match ? crypto.timingSafeEqual(hashBearerToken(match[1]), expectedTokenDigest) : false;
}

/**
 * Writes a 401 Unauthorized response with `WWW-Authenticate: Bearer` (empty body on HEAD, `Connection: close`
 * otherwise so unauthenticated uploads do not linger).
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 */
function writeUnauthorizedResponse(req, res) {
  res.setHeader('WWW-Authenticate', BEARER_WWW_AUTHENTICATE_HEADER);
  if (req.method === HTTP_METHODS.HEAD) {
    sendJsonHead(res, HTTP_STATUS_UNAUTHORIZED);
  } else {
    sendJsonClose(res, HTTP_STATUS_UNAUTHORIZED, {
      ok: false,
      error_code: UNAUTHORIZED_ERROR_CODE,
      error: 'Unauthorized',
    });
  }
}

/**
 * Writes an immediate, fixed-length, non-chunked liveness response with zero allocations.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {(() => boolean)|undefined} isShuttingDown - Callback returning true while the bridge is shutting down.
 */
function writeHealthResponse(req, res, isShuttingDown) {
  const shuttingDown = Boolean(isShuttingDown && isShuttingDown());
  const statusCode = shuttingDown ? HTTP_STATUS_SERVICE_UNAVAILABLE : HTTP_STATUS_OK;
  const headers = shuttingDown ? HEALTH_SHUTTING_DOWN_HEADERS : HEALTH_OK_HEADERS;
  res.writeHead(statusCode, headers);
  if (req.method === HTTP_METHODS.HEAD) {
    res.end();
  } else {
    res.end(shuttingDown ? HEALTH_SHUTTING_DOWN_BODY : HEALTH_OK_BODY);
  }
}

/**
 * Enforces the allowed HTTP methods for `route`, writing `Allow` + `405` when disallowed.
 *
 * @param {http.IncomingMessage} req - Incoming HTTP request.
 * @param {http.ServerResponse} res - Outgoing HTTP response.
 * @param {{
 *   methods: ReadonlySet<string>,
 *   allowHeader: string,
 *   methodHint: string
 * }} route - Matched route specification.
 * @returns {boolean} True when `req.method` is permitted by `route`.
 */
function enforceRouteMethod(req, res, route) {
  if (route.methods.has(req.method || '')) {
    return true;
  }
  res.setHeader('Allow', route.allowHeader);
  sendJson(res, HTTP_STATUS_METHOD_NOT_ALLOWED, {
    ok: false,
    error_code: ERROR_CODES.METHOD_NOT_ALLOWED,
    error: 'Method not allowed; use ' + route.methodHint,
  });
  return false;
}

/**
 * @typedef {Readonly<{
 *   id: string,
 *   match: (pathname: string) => boolean,
 *   methods: ReadonlySet<string>,
 *   allowHeader: string,
 *   methodHint: string,
 *   handle: (req: http.IncomingMessage, res: http.ServerResponse, ctx: HttpRouteContext) => Promise<void>|void
 * }>} HttpRouteSpec
 */

/** @type {HttpRouteSpec} */
const HEALTH_ROUTE_SPEC = Object.freeze({
  id: 'health',
  match: isHealthPathname,
  methods: READONLY_METHODS,
  allowHeader: ALLOWED_READONLY_METHODS_HEADER,
  methodHint: 'GET or HEAD /healthz',
  handle: (req, res, ctx) => {
    writeHealthResponse(req, res, ctx.isShuttingDown);
  },
});

/**
 * Frozen declarative route table governing path matching, allowed HTTP methods, `Allow` headers,
 * and route handlers across all endpoints.
 *
 * @type {ReadonlyArray<HttpRouteSpec>}
 */
const HTTP_ROUTE_SPECS = Object.freeze([
  HEALTH_ROUTE_SPEC,
  Object.freeze({
    id: 'config',
    match: (/** @type {string} */ pathname) => pathname === CONFIG_PATH,
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /api/config',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => {
      if (req.method === HTTP_METHODS.HEAD) {
        sendJsonHead(res, HTTP_STATUS_OK);
      } else {
        sendJson(res, HTTP_STATUS_OK, buildConfigPayload(ctx.cams));
      }
    },
  }),
  Object.freeze({
    id: 'status',
    match: (/** @type {string} */ pathname) => pathname === STATUS_PATH,
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /api/status',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => {
      const shuttingDown = Boolean(ctx.isShuttingDown && ctx.isShuttingDown());
      const statusCode = shuttingDown ? HTTP_STATUS_SERVICE_UNAVAILABLE : HTTP_STATUS_OK;
      if (req.method === HTTP_METHODS.HEAD) {
        sendJsonHead(res, statusCode);
      } else {
        sendJson(res, statusCode, buildStatusPayload(ctx.cams, {shuttingDown}));
      }
    },
  }),
  Object.freeze({
    id: 'trace_summary',
    match: (/** @type {string} */ pathname) => pathname === TRACE_SUMMARY_PATH,
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /api/trace/summary',
    handle: (/** @type {http.IncomingMessage} */ req, /** @type {http.ServerResponse} */ res) => {
      if (req.method === HTTP_METHODS.HEAD) {
        sendJsonHead(res, HTTP_STATUS_OK);
      } else {
        sendJson(res, HTTP_STATUS_OK, getTraceSummary());
      }
    },
  }),
  Object.freeze({
    id: 'wake',
    match: isWakePathname,
    methods: WAKE_METHODS,
    allowHeader: ALLOWED_WAKE_METHODS_HEADER,
    methodHint: 'POST or GET /api/wake/:cameras',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => handleWakeHttpRequest(req, res, ctx),
  }),
  Object.freeze({
    id: 'masks_status',
    match: (/** @type {string} */ pathname) => pathname === MASKS_PATH,
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /api/masks',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => {
      if (req.method === HTTP_METHODS.HEAD) {
        sendJsonHead(res, HTTP_STATUS_OK);
      } else {
        sendJson(res, HTTP_STATUS_OK, buildMasksPayload(ctx.cams, {now: ctx.now()}));
      }
    },
  }),
  Object.freeze({
    id: 'masks_snapshot',
    match: (/** @type {string} */ pathname) => Boolean(extractMaskCameraToken(pathname, MASK_SNAPSHOT_SUFFIX)),
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /api/masks/:camera/snapshot.jpg',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => handleMaskSnapshotRequest(req, res, ctx),
  }),
  Object.freeze({
    id: 'masks_probe',
    match: (/** @type {string} */ pathname) => Boolean(extractMaskCameraToken(pathname, MASK_PROBE_SUFFIX)),
    methods: POST_ONLY_METHODS,
    allowHeader: ALLOWED_POST_ONLY_METHODS_HEADER,
    methodHint: 'POST /api/masks/:camera/probe',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => handleMaskProbeRequest(req, res, ctx),
  }),
  Object.freeze({
    id: 'masks_debug',
    match: (/** @type {string} */ pathname) => Boolean(extractMaskCameraToken(pathname, MASK_DEBUG_SUFFIX)),
    methods: POST_ONLY_METHODS,
    allowHeader: ALLOWED_POST_ONLY_METHODS_HEADER,
    methodHint: 'POST /api/masks/:camera/debug',
    handle: (
      /** @type {http.IncomingMessage} */ req,
      /** @type {http.ServerResponse} */ res,
      /** @type {HttpRouteContext} */ ctx
    ) => handleMaskDebugRequest(req, res, ctx),
  }),
  Object.freeze({
    id: 'masks_ui',
    match: isMaskUiPathname,
    methods: READONLY_METHODS,
    allowHeader: ALLOWED_READONLY_METHODS_HEADER,
    methodHint: 'GET or HEAD /ui/masks',
    handle: (/** @type {http.IncomingMessage} */ req, /** @type {http.ServerResponse} */ res) => {
      writeMaskUiResponse(req, res);
    },
  }),
]);

/**
 * Creates the HTTP request listener handling /healthz, /api/config, /api/status, and /api/wake/:cameras.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {HttpServerHooks} hooks - Callbacks into stream-orchestrator and shutdown state.
 * @returns {(req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>|void}
 */
function createHttpRequestHandler(cams, hooks) {
  const {wakeCameraExternal, isShuttingDown, probeCameraMasks, rerenderSleepingCards} = hooks;
  const nowFn = typeof hooks.now === 'function' ? hooks.now : Date.now;
  /** @type {MaskSnapshotState} */
  const snapshotState = {
    cache: new Map(),
    inFlight: new Map(),
    minIntervalMs:
      typeof hooks.snapshotMinIntervalMs === 'number' && hooks.snapshotMinIntervalMs >= 0
        ? hooks.snapshotMinIntervalMs
        : DEFAULT_SNAPSHOT_MIN_INTERVAL_MS,
    encodeSnapshotJpeg:
      typeof hooks.encodeSnapshotJpeg === 'function' ? hooks.encodeSnapshotJpeg : encodeCleanFrameToJpeg,
  };
  const expectedToken =
    hooks.httpToken !== undefined ? String(hooks.httpToken).trim() : resolveRuntimeEnv(process.env).httpToken;
  const expectedTokenDigest = expectedToken ? hashBearerToken(expectedToken) : null;
  /**
   * @param {http.IncomingMessage} req - Incoming HTTP request.
   * @param {http.ServerResponse} res - Outgoing HTTP response.
   * @returns {Promise<void>}
   */
  const handleAsyncRequest = async (req, res) => {
    try {
      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://localhost');
      } catch (err) {
        sendJson(res, HTTP_STATUS_BAD_REQUEST, {
          ok: false,
          error_code: ERROR_CODES.INVALID_REQUEST,
          error: 'Malformed request URL',
        });
        return;
      }
      if (expectedTokenDigest && isApiPathname(urlObj.pathname)) {
        if (!isAuthorizedBearerRequest(req, expectedTokenDigest)) {
          writeUnauthorizedResponse(req, res);
          return;
        }
      }
      const matchedRoute = HTTP_ROUTE_SPECS.find((route) => route.match(urlObj.pathname));
      if (!matchedRoute) {
        sendJson(res, HTTP_STATUS_NOT_FOUND, {
          ok: false,
          error_code: ERROR_CODES.NOT_FOUND,
          error: 'Not found',
        });
        return;
      }
      if (!enforceRouteMethod(req, res, matchedRoute)) {
        return;
      }
      await matchedRoute.handle(req, res, {
        urlObj,
        cams,
        wakeCameraExternal,
        isShuttingDown,
        now: nowFn,
        snapshotState,
        probeCameraMasks,
        rerenderSleepingCards,
      });
    } catch (err) {
      log.error('bridge', 'HTTP request handler error: ' + formatErrorMessage(err, true));
      sendJson(res, HTTP_STATUS_INTERNAL_ERROR, {
        ok: false,
        error_code: ERROR_CODES.INTERNAL_ERROR,
        error: 'Internal server error',
      });
    }
  };

  return (req, res) => {
    if (isHealthPathname(extractFastPathname(req.url))) {
      if (enforceRouteMethod(req, res, HEALTH_ROUTE_SPEC)) {
        writeHealthResponse(req, res, isShuttingDown);
      }
      return;
    }
    return handleAsyncRequest(req, res);
  };
}

/**
 * Starts the HTTP server for /api/wake/:cameras, /api/config, /api/status, and /healthz if HTTP_PORT > 0.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {HttpServerHooks} hooks - Callbacks into stream-orchestrator.
 */
function startHttpServer(cams, hooks) {
  if (!HTTP_PORT || HTTP_PORT <= 0 || httpServer) {
    return;
  }

  let serverListening = false;
  const authEnabled = Boolean(
    hooks.httpToken !== undefined ? String(hooks.httpToken).trim() : resolveRuntimeEnv(process.env).httpToken
  );
  httpServer = http.createServer(createHttpRequestHandler(cams, hooks));

  httpServer.on('error', (err) => {
    log.error('bridge', 'HTTP server error on port ' + HTTP_PORT + ': ' + formatErrorMessage(err));
    if (!serverListening) {
      process.exit(1);
    }
  });

  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    serverListening = true;
    log.info(
      'bridge',
      'HTTP server listening on 0.0.0.0:' +
        HTTP_PORT +
        ' (/api/wake/:cameras, /api/config, /api/status, /api/masks, /ui/masks, /healthz' +
        (authEnabled ? '; Bearer auth enabled on /api/*' : '') +
        ')'
    );
  });
}

/**
 * Stops the HTTP server during graceful shutdown.
 */
function stopHttpServer() {
  if (!httpServer) {
    return;
  }
  const activeServer = httpServer;
  httpServer = null;
  try {
    activeServer.close();
  } catch (err) {
    // Ignore close errors on shutdown.
  }
  try {
    if (typeof activeServer.closeAllConnections === 'function') {
      activeServer.closeAllConnections();
    }
  } catch (err) {
    // Ignore connection close errors on shutdown.
  }
}

module.exports = {
  HTTP_ROUTE_SPECS,
  normalizeLookupKey,
  resolveTargetSelection,
  resolveTargetCameras,
  canServeWakeRequest,
  buildConfigPayload,
  buildHealthPayload,
  buildStatusPayload,
  buildMasksPayload,
  encodeCleanFrameToJpeg,
  createHttpRequestHandler,
  startHttpServer,
  stopHttpServer,
};
