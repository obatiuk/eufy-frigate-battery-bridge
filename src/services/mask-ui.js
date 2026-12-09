// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Static allowlisted asset loader & responder for the zero-dependency HTML5 <canvas> privacy-mask picker
 * (`src/services/mask-ui/{index.html,styles.css,app.js}`), served openly at GET/HEAD /ui/masks* with zero
 * embedded camera data or secrets, strict CSP (no unsafe-inline), and zero per-request disk I/O.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MASK_UI_PATH = '/ui/masks';
const MASK_UI_PATH_SLASH = '/ui/masks/';
const MASK_UI_STYLES_PATH = '/ui/masks/styles.css';
const MASK_UI_SCRIPT_PATH = '/ui/masks/app.js';
const MASK_UI_ASSET_DIR = path.join(__dirname, 'mask-ui');
const HTTP_STATUS_OK = 200;
const HTTP_METHOD_HEAD = 'HEAD';
const MASK_UI_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'";

/**
 * @typedef {{
 *   body: Buffer,
 *   text: string,
 *   headers: Readonly<Record<string, string>>,
 * }} StaticMaskUiAsset
 */

/**
 * Reads one static UI file at module load time into a frozen Buffer/text/headers descriptor.
 *
 * @param {string} filename - Basename inside `src/services/mask-ui/`.
 * @param {string} contentType - Exact HTTP `Content-Type` header value.
 * @param {boolean} includeCsp - Whether to attach the HTML Content-Security-Policy header.
 * @returns {StaticMaskUiAsset}
 */
function loadStaticMaskUiAsset(filename, contentType, includeCsp) {
  const text = fs.readFileSync(path.join(MASK_UI_ASSET_DIR, filename), 'utf8');
  const body = Buffer.from(text, 'utf8');
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (includeCsp) {
    headers['Content-Security-Policy'] = MASK_UI_CSP;
  }
  return Object.freeze({
    body,
    text,
    headers: Object.freeze(headers),
  });
}

const INDEX_HTML_ASSET = loadStaticMaskUiAsset('index.html', 'text/html; charset=utf-8', true);
const STYLES_CSS_ASSET = loadStaticMaskUiAsset('styles.css', 'text/css; charset=utf-8', false);
const APP_JS_ASSET = loadStaticMaskUiAsset('app.js', 'application/javascript; charset=utf-8', false);

/** @type {ReadonlyMap<string, StaticMaskUiAsset>} */
const MASK_UI_ASSETS = new Map([
  [MASK_UI_PATH, INDEX_HTML_ASSET],
  [MASK_UI_PATH_SLASH, INDEX_HTML_ASSET],
  [MASK_UI_STYLES_PATH, STYLES_CSS_ASSET],
  [MASK_UI_SCRIPT_PATH, APP_JS_ASSET],
]);

/**
 * Returns true when `pathname` matches an allowlisted static `/ui/masks*` asset route.
 *
 * @param {string} pathname - Normalized request pathname.
 * @returns {boolean}
 */
function isMaskUiPathname(pathname) {
  return typeof pathname === 'string' ? MASK_UI_ASSETS.has(pathname) : false;
}

/**
 * Returns the frozen pre-loaded static asset for an allowlisted `/ui/masks*` route, or `null` otherwise.
 *
 * @param {string} pathname - Normalized request pathname.
 * @returns {StaticMaskUiAsset|null}
 */
function getMaskUiAsset(pathname) {
  return isMaskUiPathname(pathname) ? MASK_UI_ASSETS.get(pathname) || null : null;
}

/**
 * Writes a static `/ui/masks*` asset response with fixed Content-Length and empty HEAD body.
 *
 * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
 * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
 * @param {string} [pathname=MASK_UI_PATH] - Allowlisted request pathname.
 * @returns {boolean} True when an allowlisted asset was served.
 */
function writeMaskUiResponse(req, res, pathname = MASK_UI_PATH) {
  const asset = getMaskUiAsset(pathname);
  if (!asset) {
    return false;
  }
  res.writeHead(HTTP_STATUS_OK, asset.headers);
  if (req.method === HTTP_METHOD_HEAD) {
    res.end();
  } else {
    res.end(asset.body);
  }
  return true;
}

module.exports = {
  MASK_UI_PATH,
  MASK_UI_PATH_SLASH,
  MASK_UI_STYLES_PATH,
  MASK_UI_SCRIPT_PATH,
  isMaskUiPathname,
  getMaskUiAsset,
  writeMaskUiResponse,
};
