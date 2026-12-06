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
 *   - GET/HEAD /healthz (minimal container process liveness check)
 */
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const {HTTP_PORT} = require('../config');
const {resolveRuntimeEnv} = require('../config/env');
const {Camera} = require('../domain/camera');
const {log, formatErrorMessage} = require('../logger');
const {getTraceSummary} = require('../trace');
const {buildConfigPayload, buildStatusPayload} = require('./api-payloads');
const {
  HTTP_STATUS_OK,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_METHOD_NOT_ALLOWED,
  HTTP_STATUS_INTERNAL_ERROR,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  ERROR_CODES,
  sendJson,
  sendJsonClose,
  sendJsonHead,
} = require('./http-responses');
const {
  normalizeLookupKey,
  resolveTargetSelection,
  resolveTargetCameras,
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
const WAKE_METHODS = Object.freeze(new Set([HTTP_METHODS.POST, HTTP_METHODS.GET]));
const ALLOWED_WAKE_METHODS_HEADER = 'POST, GET';
const ALLOWED_READONLY_METHODS_HEADER = 'GET, HEAD';
const WAKE_PATH_EXACT = '/api/wake';
const WAKE_PATH_PREFIX = '/api/wake/';
const API_PATH_EXACT = '/api';
const API_PATH_PREFIX = '/api/';
const CONFIG_PATH = '/api/config';
const STATUS_PATH = '/api/status';
const TRACE_SUMMARY_PATH = '/api/trace/summary';
const HTTP_STATUS_UNAUTHORIZED = 401;
const UNAUTHORIZED_ERROR_CODE = 'UNAUTHORIZED';
const BEARER_WWW_AUTHENTICATE_HEADER = 'Bearer';
const BEARER_AUTH_REGEX = /^Bearer[ \t]+(\S+)$/i;
const TOKEN_HASH_ALGORITHM = 'sha256';

/**
 * @typedef {{
 *   urlObj: URL,
 *   cams: Camera[],
 *   wakeCameraExternal: (
 *     cam: Camera,
 *     req: { durationMs: number, reason: string, createEvent: boolean, delayMs?: number }
 *   ) => Record<string, unknown>,
 *   isShuttingDown?: () => boolean,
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
]);

/**
 * Creates the HTTP request listener handling /healthz, /api/config, /api/status, and /api/wake/:cameras.
 *
 * @param {Camera[]} cams - Configured Camera instances.
 * @param {HttpServerHooks} hooks - Callbacks into stream-orchestrator and shutdown state.
 * @returns {(req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>|void}
 */
function createHttpRequestHandler(cams, hooks) {
  const {wakeCameraExternal, isShuttingDown} = hooks;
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
      await matchedRoute.handle(req, res, {urlObj, cams, wakeCameraExternal, isShuttingDown});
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
        ' (/api/wake/:cameras, /api/config, /api/status, /healthz' +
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
  createHttpRequestHandler,
  startHttpServer,
  stopHttpServer,
};
