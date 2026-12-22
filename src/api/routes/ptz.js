// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Bearer-protected JSON REST endpoint `POST /api/ptz/:camera` supporting discrete/continuous moves,
 * instant stop, preset recall/save/delete, motor calibration, and home return.
 */
'use strict';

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

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse} ServerResponse */
/** @typedef {import('../../domain/camera').Camera} Camera */
/** @typedef {import('../../domain/ptz').PtzPreset} PtzPreset */

/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   code: string,
 *   queued?: boolean,
 *   detail?: string,
 *   preset?: PtzPreset|null,
 * }>} HttpPtzOutcome
 */

/**
 * @typedef {{
 *   startContinuousMove: (
 *     cam: Camera,
 *     velocity: { pan?: number, tilt?: number, timeoutMs?: number },
 *     now?: number
 *   ) => Promise<HttpPtzOutcome>,
 *   stopMove: (cam: Camera, now?: number) => HttpPtzOutcome,
 *   moveStep: (cam: Camera, direction: string, now?: number) => Promise<HttpPtzOutcome>,
 *   moveRelative: (cam: Camera, axes: { pan?: number, tilt?: number }, now?: number) => Promise<HttpPtzOutcome>,
 *   gotoPreset: (cam: Camera, token: string, now?: number) => Promise<HttpPtzOutcome>,
 *   savePreset: (cam: Camera, spec?: { token?: string, name?: string }, now?: number) => Promise<HttpPtzOutcome>,
 *   deletePreset: (cam: Camera, token: string) => Promise<HttpPtzOutcome>,
 *   calibrate: (cam: Camera, now?: number) => Promise<HttpPtzOutcome>,
 *   gotoHome: (cam: Camera, now?: number) => Promise<HttpPtzOutcome>,
 *   setHomePosition: (cam: Camera, requestedToken?: string, now?: number) => Promise<HttpPtzOutcome>,
 * }} HttpPtzHandlers
 */

/**
 * @typedef {{
 *   urlObj: URL,
 *   cams: Camera[],
 *   now: () => number,
 *   isShuttingDown?: () => boolean,
 *   ptzHandlers?: HttpPtzHandlers|null,
 * }} PtzHttpRouteContext
 */

const PTZ_PATH_PREFIX = '/api/ptz/';
const HTTP_STATUS_BAD_GATEWAY = 502;
const SHUTTING_DOWN_ERROR = 'Bridge is shutting down';
const PTZ_UNAVAILABLE_ERROR = 'PTZ subsystem is not initialized';

const PTZ_REST_ACTIONS = Object.freeze({
  MOVE: 'move',
  STOP: 'stop',
  PRESET: 'preset',
  SAVE_PRESET: 'save_preset',
  DELETE_PRESET: 'delete_preset',
  CALIBRATE: 'calibrate',
  HOME: 'home',
});

/**
 * Extracts the `:camera` path token from `/api/ptz/:camera`, or returns `''` when unmatched.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {string}
 */
function extractPtzCameraToken(pathname) {
  if (!pathname.startsWith(PTZ_PATH_PREFIX)) {
    return '';
  }
  const token = pathname.slice(PTZ_PATH_PREFIX.length);
  return token.length > 0 && !token.includes('/') ? token : '';
}

/**
 * Resolves a single URL-encoded camera token (name, serial, or slugified title) into a `Camera` instance.
 *
 * @param {string} rawToken - Raw URL-encoded camera token.
 * @param {Camera[]} cams - Configured Camera instances.
 * @returns {{ invalidEncoding: boolean, cam: Camera|null, token: string }}
 */
function resolveSingleCameraToken(rawToken, cams) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawToken);
  } catch {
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
function respondPtzBodyError(req, res, bodyResult) {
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
 * Sends a structured 400 or 404 response when a `/api/ptz/:camera` target cannot be resolved.
 *
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {{ invalidEncoding: boolean, token: string }} lookup - Single-camera resolution result.
 * @param {Camera[]} cams - Configured Camera instances.
 */
function sendPtzCameraLookupError(res, lookup, cams) {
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
 * Maps a failed `HttpPtzOutcome` code to an HTTP status code and error_code string.
 *
 * @param {HttpPtzOutcome} outcome - Failed PTZ coordinator outcome.
 * @returns {{ statusCode: number, errorCode: string }}
 */
function mapPtzFailureStatus(outcome) {
  switch (outcome.code) {
    case 'PTZ_NOT_SUPPORTED':
      return {statusCode: HTTP_STATUS_UNPROCESSABLE, errorCode: ERROR_CODES.UNSUPPORTED_OPERATION};
    case 'CRITICAL_BATTERY':
      return {statusCode: HTTP_STATUS_UNPROCESSABLE, errorCode: 'CRITICAL_BATTERY'};
    case 'EUFY_DISCONNECTED':
      return {statusCode: HTTP_STATUS_SERVICE_UNAVAILABLE, errorCode: ERROR_CODES.EUFY_DISCONNECTED};
    case 'INVALID_ARGUMENT':
      return {statusCode: HTTP_STATUS_BAD_REQUEST, errorCode: ERROR_CODES.INVALID_REQUEST};
    default:
      return {statusCode: HTTP_STATUS_BAD_GATEWAY, errorCode: 'PTZ_COMMAND_FAILED'};
  }
}

/**
 * Dispatches a `move` REST action using either discrete `direction` or signed `pan`/`tilt` velocity.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {Record<string, unknown>} body - Parsed JSON request body.
 * @param {{ ptzHandlers: HttpPtzHandlers, nowMs: number }} ctx - Handlers and current epoch timestamp.
 * @returns {Promise<{ ok: true, action: string, outcome: HttpPtzOutcome } | { ok: false, error: string }>}
 */
async function dispatchPtzRestMove(cam, body, ctx) {
  const {ptzHandlers, nowMs} = ctx;
  if (typeof body.direction === 'string' && body.direction.trim()) {
    return {
      ok: true,
      action: PTZ_REST_ACTIONS.MOVE,
      outcome: await ptzHandlers.moveStep(cam, body.direction.trim(), nowMs),
    };
  }
  const hasPan = typeof body.pan === 'number' && Number.isFinite(body.pan);
  const hasTilt = typeof body.tilt === 'number' && Number.isFinite(body.tilt);
  if (!hasPan && !hasTilt) {
    return {ok: false, error: 'move action requires direction or numeric pan/tilt velocity'};
  }
  const timeoutMs =
    typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) && body.timeout_ms > 0
      ? body.timeout_ms
      : 0;
  const outcome = await ptzHandlers.startContinuousMove(
    cam,
    {
      pan: hasPan ? /** @type {number} */ (body.pan) : 0,
      tilt: hasTilt ? /** @type {number} */ (body.tilt) : 0,
      timeoutMs,
    },
    nowMs
  );
  return {ok: true, action: PTZ_REST_ACTIONS.MOVE, outcome};
}

/**
 * Extracts a non-empty trimmed `preset` token string from `body.preset` or returns `''`.
 *
 * @param {Record<string, unknown>} body - Parsed JSON request body.
 * @returns {string}
 */
function readPresetTokenParam(body) {
  return body.preset !== undefined && body.preset !== null ? String(body.preset).trim() : '';
}

/**
 * Dispatches a validated `POST /api/ptz/:camera` JSON body against `ptzHandlers`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {Record<string, unknown>} body - Parsed JSON request body.
 * @param {{ ptzHandlers: HttpPtzHandlers, nowMs: number }} ctx - Handlers and current epoch timestamp.
 * @returns {Promise<{ ok: true, action: string, outcome: HttpPtzOutcome } | { ok: false, error: string }>}
 */
async function dispatchPtzRestAction(cam, body, ctx) {
  const {ptzHandlers, nowMs} = ctx;
  const rawAction = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
  switch (rawAction) {
    case PTZ_REST_ACTIONS.MOVE:
      return dispatchPtzRestMove(cam, body, ctx);
    case PTZ_REST_ACTIONS.STOP:
      return {ok: true, action: rawAction, outcome: ptzHandlers.stopMove(cam, nowMs)};
    case PTZ_REST_ACTIONS.PRESET: {
      const token = readPresetTokenParam(body);
      return token
        ? {ok: true, action: rawAction, outcome: await ptzHandlers.gotoPreset(cam, token, nowMs)}
        : {ok: false, error: 'preset action requires preset token'};
    }
    case PTZ_REST_ACTIONS.SAVE_PRESET: {
      const token = readPresetTokenParam(body);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      return {ok: true, action: rawAction, outcome: await ptzHandlers.savePreset(cam, {token, name}, nowMs)};
    }
    case PTZ_REST_ACTIONS.DELETE_PRESET: {
      const token = readPresetTokenParam(body);
      return token
        ? {ok: true, action: rawAction, outcome: await ptzHandlers.deletePreset(cam, token)}
        : {ok: false, error: 'delete_preset action requires preset token'};
    }
    case PTZ_REST_ACTIONS.CALIBRATE:
      return {ok: true, action: rawAction, outcome: await ptzHandlers.calibrate(cam, nowMs)};
    case PTZ_REST_ACTIONS.HOME:
      return {ok: true, action: rawAction, outcome: await ptzHandlers.gotoHome(cam, nowMs)};
    default:
      return {
        ok: false,
        error: 'action must be one of: move, stop, preset, save_preset, delete_preset, calibrate, home',
      };
  }
}

/**
 * Handles `POST /api/ptz/:camera` requests.
 *
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {PtzHttpRouteContext} ctx - Route context.
 * @returns {Promise<void>}
 */
async function handlePtzHttpRequest(req, res, ctx) {
  if (ctx.isShuttingDown && ctx.isShuttingDown()) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: ERROR_CODES.BRIDGE_SHUTTING_DOWN,
      error: SHUTTING_DOWN_ERROR,
    });
    return;
  }
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    respondPtzBodyError(req, res, bodyResult);
    return;
  }
  const rawToken = extractPtzCameraToken(ctx.urlObj.pathname);
  const lookup = resolveSingleCameraToken(rawToken, ctx.cams);
  if (!lookup.cam) {
    sendPtzCameraLookupError(res, lookup, ctx.cams);
    return;
  }
  if (!ctx.ptzHandlers) {
    sendJson(res, HTTP_STATUS_SERVICE_UNAVAILABLE, {
      ok: false,
      error_code: ERROR_CODES.EUFY_DISCONNECTED,
      error: PTZ_UNAVAILABLE_ERROR,
    });
    return;
  }
  const nowMs = ctx.now();
  const dispatched = await dispatchPtzRestAction(lookup.cam, bodyResult.body, {ptzHandlers: ctx.ptzHandlers, nowMs});
  if (!dispatched.ok) {
    sendJson(res, HTTP_STATUS_BAD_REQUEST, {
      ok: false,
      error_code: ERROR_CODES.INVALID_REQUEST,
      error: dispatched.error,
    });
    return;
  }
  const {action, outcome} = dispatched;
  if (!outcome.ok) {
    const {statusCode, errorCode} = mapPtzFailureStatus(outcome);
    sendJson(res, statusCode, {
      ok: false,
      camera: lookup.cam.getName(),
      action,
      error_code: errorCode,
      error: outcome.detail || 'PTZ command failed',
    });
    return;
  }
  sendJson(res, HTTP_STATUS_OK, {
    ok: true,
    camera: lookup.cam.getName(),
    action,
    status: outcome.queued ? 'waking_queued' : 'ok',
    ...(outcome.preset ? {preset: outcome.preset} : {}),
    ptz: lookup.cam.getPtz().toStatusSummary(nowMs),
  });
}

module.exports = {
  extractPtzCameraToken,
  resolveSingleCameraToken,
  handlePtzHttpRequest,
};
