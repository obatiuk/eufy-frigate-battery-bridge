// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Route handlers and target/parameter helpers for /api/masks/:camera/* endpoints:
 *   - GET/HEAD /api/masks/:camera/snapshot.jpg (on-demand clean JPEG encoded from lastFrame)
 *   - POST /api/masks/:camera/probe (immediate off-thread privacy-mask detection probe)
 *   - POST /api/masks/:camera/debug (runtime debug_overlay toggle with auto-expiry TTL)
 */
'use strict';

const {MASK_DEBUG_OVERLAYS} = require('../../infra/config');
const {buildCameraMasksSummary} = require('../payloads');
const {
  HTTP_STATUS_OK,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_UNPROCESSABLE,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  ERROR_CODES,
  sendJson,
  sendJsonClose,
} = require('../responses');
const {normalizeLookupKey, readJsonBody} = require('./wake');

/** @typedef {import("node:http").IncomingMessage} IncomingMessage */
/** @typedef {import("node:http").ServerResponse} ServerResponse */
/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../http-server").HttpRouteContext} HttpRouteContext */

const MASKS_PATH_PREFIX = '/api/masks/';
const MASK_SNAPSHOT_SUFFIX = '/snapshot.jpg';
const MASK_PROBE_SUFFIX = '/probe';
const MASK_DEBUG_SUFFIX = '/debug';
const HTTP_METHOD_HEAD = 'HEAD';
const SNAPSHOT_UNAVAILABLE_ERROR_CODE = 'SNAPSHOT_UNAVAILABLE';
const MS_PER_SECOND = 1000;
const DEFAULT_DEBUG_OVERLAY_TTL_SECS = 600;
const MAX_DEBUG_OVERLAY_TTL_SECS = 86400;
/** @type {ReadonlySet<string>} */
const VALID_MASK_DEBUG_MODES = Object.freeze(new Set(Object.values(MASK_DEBUG_OVERLAYS)));
const SHUTTING_DOWN_ERROR = 'Bridge is shutting down';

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
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {Extract<import('./wake').JsonBodyReadOutcome, {ok: false}>} bodyResult - Body read error.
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
 * @param {ServerResponse} res - Outgoing HTTP response.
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
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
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
  if (req.method === HTTP_METHOD_HEAD) {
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
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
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

  const summary = buildCameraMasksSummary(cam, nowMs, ctx.statusSources);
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
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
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

module.exports = {
  MASK_SNAPSHOT_SUFFIX,
  MASK_PROBE_SUFFIX,
  MASK_DEBUG_SUFFIX,
  extractMaskCameraToken,
  handleMaskSnapshotRequest,
  handleMaskProbeRequest,
  handleMaskDebugRequest,
};
