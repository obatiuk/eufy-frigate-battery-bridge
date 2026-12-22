// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-dependency single-port multi-camera ONVIF Profile S SOAP 1.1/1.2 server (`/onvif/*`) compatible
 * with Frigate (`python-onvif-zeep`): WS-UsernameToken (`PasswordDigest` & `PasswordText`) and HTTP Basic auth,
 * URL/username/sole-PTZ camera multiplexing with camera-scoped `XAddr` discovery, and 21 Device/Media/PTZ operations.
 */
'use strict';

const crypto = require('node:crypto');
const {BRIDGE_VERSION, W, H, LIVE_FPS} = require('../../infra/config');
const {ManagedTimer} = require('../../infra/timers');
const {
  HTTP_STATUS_OK,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_REQUEST_TIMEOUT,
  HTTP_STATUS_PAYLOAD_TOO_LARGE,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
} = require('../responses');
const {resolveTargetCameras} = require('./wake');
const {resolveSingleCameraToken} = require('./ptz');

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse} ServerResponse */
/** @typedef {import('../../domain/camera').Camera} Camera */
/** @typedef {import('./ptz').HttpPtzHandlers} HttpPtzHandlers */
/** @typedef {import('./ptz').HttpPtzOutcome} HttpPtzOutcome */

/**
 * @typedef {{
 *   urlObj: URL,
 *   cams: Camera[],
 *   httpToken: string,
 *   now: () => number,
 *   isShuttingDown?: () => boolean,
 *   ptzHandlers?: HttpPtzHandlers|null,
 * }} OnvifRouteContext
 */

/**
 * @typedef {{
 *   username: string,
 *   password: string,
 *   nonceB64: string,
 *   created: string,
 *   mode: 'none'|'digest'|'text'|'basic',
 * }} OnvifAuthCredentials
 */

const ONVIF_PREFIX = '/onvif/';
const HTTP_STATUS_UNAUTHORIZED = 401;
const MAX_SOAP_BODY_BYTES = 65536;
const SOAP_BODY_READ_TIMEOUT_MS = 5000;
const MS_PER_SECOND = 1000;
const ONVIF_MAJOR_VERSION = 2;
const ONVIF_MINOR_VERSION = 5;
const DEFAULT_VIDEO_QUALITY = 5;
const MAX_ONVIF_PRESETS = 8;
const SOAP_11_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const SOAP_12_NS = 'http://www.w3.org/2003/05/soap-envelope';
const VELOCITY_SPACE_URI = 'http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace';
const TRANSLATION_SPACE_URI = 'http://www.onvif.org/ver10/tptz/PanTiltSpaces/TranslationGenericSpace';
const POSITION_SPACE_URI = 'http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace';

/** @type {ReadonlySet<string>} */
const ONVIF_SERVICES = Object.freeze(new Set(['device_service', 'media_service', 'ptz_service']));

const BASIC_AUTH_REGEX = /^Basic[ \t]+([A-Za-z0-9+/=]+)$/i;
const DOCTYPE_ENTITY_REGEX = /<!(?:DOCTYPE|ENTITY)\b/i;
const BODY_INNER_REGEX = /<(?:[A-Za-z0-9_-]+:)?Body\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Body>/i;
const HEADER_INNER_REGEX = /<(?:[A-Za-z0-9_-]+:)?Header\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Header>/i;
const FIRST_TAG_LOCAL_REGEX = /<(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_]+)\b/;
const PAN_TILT_ATTR_REGEX = /<(?:[A-Za-z0-9_-]+:)?PanTilt\b([^>]*)\/?>/i;
const ISO_DURATION_SECS_REGEX = /^PT(?:(\d+)M)?(\d+(?:\.\d+)?)S$/i;
const SECONDS_PER_MINUTE = 60;

/**
 * Escapes `<`, `>`, `&`, `"`, and `'` for safe XML text and attribute serialization.
 *
 * @param {unknown} val - Dynamic value to escape.
 * @returns {string}
 */
function escapeXml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Unescapes standard XML character entities on extracted tag/attribute values.
 *
 * @param {string} raw - Raw XML text value.
 * @returns {string}
 */
function unescapeXml(raw) {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Parses `/onvif/(device_service|media_service|ptz_service)` or `/onvif/:camera/(device_service|...)`.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {{ matched: boolean, cameraToken: string, service: string }}
 */
function parseOnvifPathname(pathname) {
  if (!pathname.startsWith(ONVIF_PREFIX)) {
    return {matched: false, cameraToken: '', service: ''};
  }
  const parts = pathname.slice(ONVIF_PREFIX.length).split('/').filter(Boolean);
  if (parts.length === 1 && ONVIF_SERVICES.has(parts[0])) {
    return {matched: true, cameraToken: '', service: parts[0]};
  }
  if (parts.length === 2 && ONVIF_SERVICES.has(parts[1])) {
    return {matched: true, cameraToken: parts[0], service: parts[1]};
  }
  return {matched: false, cameraToken: '', service: ''};
}

/**
 * Returns true when `pathname` matches a supported `/onvif/*` service endpoint.
 *
 * @param {string} pathname - Normalized URL pathname.
 * @returns {boolean}
 */
function isOnvifPathname(pathname) {
  return parseOnvifPathname(pathname).matched;
}

/**
 * Computes ONVIF WS-UsernameToken `#PasswordDigest` = `Base64(SHA1(NonceBytes || CreatedUtf8 || PasswordUtf8))`.
 *
 * @param {string} nonceB64 - Base64-encoded `<wsse:Nonce>`.
 * @param {string} created - `<wsu:Created>` ISO timestamp string.
 * @param {string} password - Shared secret (`BRIDGE_HTTP_TOKEN`).
 * @returns {string}
 */
function buildOnvifPasswordDigest(nonceB64, created, password) {
  const nonceBytes = Buffer.from(nonceB64, 'base64');
  return crypto
    .createHash('sha1')
    .update(Buffer.concat([nonceBytes, Buffer.from(created, 'utf8'), Buffer.from(password, 'utf8')]))
    .digest('base64');
}

/**
 * Constant-time string comparison using fixed-width SHA-256 digests.
 *
 * @param {string} actual - Candidate value.
 * @param {string} expected - Expected secret or digest.
 * @returns {boolean}
 */
function timingSafeStringEqual(actual, expected) {
  const a = crypto.createHash('sha256').update(actual, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extracts the text content of the first `<prefix:localName>` or `<localName>` element in `xml`.
 *
 * @param {string} xml - XML fragment.
 * @param {string} localName - Element local tag name.
 * @returns {string}
 */
function extractTagText(xml, localName) {
  const re = new RegExp(
    '<(?:[A-Za-z0-9_-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?' + localName + '>',
    'i'
  );
  const m = re.exec(xml);
  return m ? unescapeXml(m[1].trim()) : '';
}

/**
 * Extracts an attribute value by local name from an XML opening-tag attribute fragment.
 *
 * @param {string} attrFragment - Tag attributes text.
 * @param {string} attrName - Attribute name (`x`, `y`, `Type`, ...).
 * @returns {string}
 */
function extractAttr(attrFragment, attrName) {
  const re = new RegExp('\\b' + attrName + '\\s*=\\s*(["\'])([^"\']*)\\1', 'i');
  const m = re.exec(attrFragment);
  return m ? unescapeXml(m[2].trim()) : '';
}

/**
 * Extracts WS-Security `<UsernameToken>` or HTTP `Authorization: Basic` credentials from the SOAP request.
 *
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {string} xml - Raw SOAP XML envelope.
 * @returns {OnvifAuthCredentials}
 */
function extractOnvifCredentials(req, xml) {
  const headerMatch = HEADER_INNER_REGEX.exec(xml);
  if (headerMatch) {
    const hdr = headerMatch[1];
    const username = extractTagText(hdr, 'Username');
    const pwdOpenMatch = /<(?:[A-Za-z0-9_-]+:)?Password\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Password>/i.exec(hdr);
    if (username || pwdOpenMatch) {
      const typeUri = pwdOpenMatch ? extractAttr(pwdOpenMatch[1], 'Type') : '';
      const password = pwdOpenMatch ? unescapeXml(pwdOpenMatch[2].trim()) : '';
      const mode = typeUri.toLowerCase().endsWith('#passwordtext') ? 'text' : 'digest';
      return {
        username,
        password,
        nonceB64: extractTagText(hdr, 'Nonce'),
        created: extractTagText(hdr, 'Created'),
        mode,
      };
    }
  }
  const rawAuth = req.headers && typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const basicMatch = BASIC_AUTH_REGEX.exec(rawAuth);
  if (basicMatch) {
    const decoded = Buffer.from(basicMatch[1], 'base64').toString('utf8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx !== -1) {
      return {
        username: decoded.slice(0, colonIdx),
        password: decoded.slice(colonIdx + 1),
        nonceB64: '',
        created: '',
        mode: 'basic',
      };
    }
  }
  return {username: '', password: '', nonceB64: '', created: '', mode: 'none'};
}

/**
 * Verifies extracted ONVIF credentials against `expectedToken` (`true` whenever `expectedToken` is empty).
 *
 * @param {OnvifAuthCredentials} creds - Parsed request credentials.
 * @param {string} expectedToken - Configured `BRIDGE_HTTP_TOKEN` (empty when auth is disabled).
 * @returns {boolean}
 */
function verifyOnvifCredentials(creds, expectedToken) {
  if (!expectedToken) {
    return true;
  }
  if (!creds.password || creds.mode === 'none') {
    return false;
  }
  if (creds.mode === 'digest') {
    if (!creds.nonceB64 || !creds.created) {
      return false;
    }
    const expectedDigest = buildOnvifPasswordDigest(creds.nonceB64, creds.created, expectedToken);
    return timingSafeStringEqual(creds.password, expectedDigest);
  }
  return timingSafeStringEqual(creds.password, expectedToken);
}

/**
 * Resolves the target `Camera` from (1) `/onvif/:camera/*` path token, (2) ONVIF username, or (3) sole PTZ camera.
 *
 * @param {{ cameraToken: string, username: string }} lookup - Path token and authenticated username.
 * @param {Camera[]} cams - Configured Camera instances.
 * @returns {Camera|null}
 */
function resolveOnvifTargetCamera(lookup, cams) {
  if (lookup.cameraToken) {
    return resolveSingleCameraToken(lookup.cameraToken, cams).cam;
  }
  if (lookup.username) {
    const byUser = resolveTargetCameras(lookup.username, cams);
    if (byUser.length === 1) {
      return byUser[0];
    }
  }
  const ptzCams = cams.filter((c) => c.getPtz().isSupported());
  return ptzCams.length === 1 ? ptzCams[0] : null;
}

/**
 * Reads a bounded UTF-8 SOAP XML request body (up to 64 KB within 5s).
 *
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @returns {Promise<{ ok: true, xml: string } | { ok: false, statusCode: number, reason: string }>}
 */
function readSoapXmlBody(req) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let done = false;
    const timer = new ManagedTimer();
    const finish = (
      /** @type {{ ok: true, xml: string } | { ok: false, statusCode: number, reason: string }} */ out
    ) => {
      if (done) return;
      done = true;
      timer.clear();
      resolve(out);
    };
    timer.after(SOAP_BODY_READ_TIMEOUT_MS, () =>
      finish({ok: false, statusCode: HTTP_STATUS_REQUEST_TIMEOUT, reason: 'SOAP request body read timed out'})
    );
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > MAX_SOAP_BODY_BYTES) {
        if (typeof req.pause === 'function') req.pause();
        finish({ok: false, statusCode: HTTP_STATUS_PAYLOAD_TOO_LARGE, reason: 'SOAP body exceeds 65536 bytes'});
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish({ok: true, xml: Buffer.concat(chunks).toString('utf8')}));
    req.on('error', () => finish({ok: false, statusCode: HTTP_STATUS_BAD_REQUEST, reason: 'SOAP stream read failed'}));
  });
}

/**
 * Sends a SOAP 1.1 or 1.2 XML envelope response.
 *
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {{ statusCode: number, bodyXml: string, useSoap11?: boolean }} spec - SOAP payload options.
 */
function sendSoapEnvelope(res, spec) {
  const envNs = spec.useSoap11 ? SOAP_11_NS : SOAP_12_NS;
  const contentType = spec.useSoap11 ? 'text/xml; charset=utf-8' : 'application/soap+xml; charset=utf-8';
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="' +
    envNs +
    '" ' +
    'xmlns:tds="http://www.onvif.org/ver10/device/wsdl" ' +
    'xmlns:trt="http://www.onvif.org/ver10/media/wsdl" ' +
    'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" ' +
    'xmlns:tt="http://www.onvif.org/ver10/schema" ' +
    'xmlns:ter="http://www.onvif.org/ver10/error">' +
    '<s:Body>' +
    spec.bodyXml +
    '</s:Body>' +
    '</s:Envelope>';
  const buf = Buffer.from(xml, 'utf8');
  res.writeHead(spec.statusCode, {
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

/**
 * Sends an ONVIF SOAP Fault response.
 *
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {{ statusCode: number, subcode: string, reason: string, useSoap11?: boolean }} fault - Fault details.
 */
function sendSoapFault(res, fault) {
  const reason = escapeXml(fault.reason);
  const subcode = escapeXml(fault.subcode);
  const bodyXml = fault.useSoap11
    ? '<s:Fault><faultcode>' + subcode + '</faultcode><faultstring>' + reason + '</faultstring></s:Fault>'
    : '<s:Fault>' +
      '<s:Code><s:Value>s:Sender</s:Value><s:Subcode><s:Value>' +
      subcode +
      '</s:Value></s:Subcode></s:Code>' +
      '<s:Reason><s:Text xml:lang="en">' +
      reason +
      '</s:Text></s:Reason>' +
      '</s:Fault>';
  sendSoapEnvelope(res, {statusCode: fault.statusCode, bodyXml, useSoap11: fault.useSoap11});
}

/**
 * Builds camera-scoped ONVIF `XAddr` service URLs for `cam`.
 *
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {Camera} cam - Target Camera instance.
 * @returns {{ device: string, media: string, ptz: string }}
 */
function buildCameraServiceXAddrs(req, cam) {
  const protoHdr = req.headers && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const host = (req.headers && typeof req.headers.host === 'string' && req.headers.host.trim()) || '127.0.0.1:8080';
  const base = protoHdr + '://' + host + '/onvif/' + encodeURIComponent(cam.getName());
  return {
    device: base + '/device_service',
    media: base + '/media_service',
    ptz: base + '/ptz_service',
  };
}

/**
 * Serializes the shared `<tt:PTZConfiguration>` XML fragment for `GetProfiles` and `GetConfiguration(s)`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {string} outerTag - Outer XML tag (`tt:PTZConfiguration` or `tptz:PTZConfiguration(s)`).
 * @returns {string}
 */
function buildPtzConfigurationXml(cam, outerTag) {
  const nameEsc = escapeXml(cam.getName());
  return (
    '<' +
    outerTag +
    ' token="ptzcfg_' +
    nameEsc +
    '">' +
    '<tt:Name>PTZ</tt:Name>' +
    '<tt:UseCount>1</tt:UseCount>' +
    '<tt:NodeToken>ptznode_' +
    nameEsc +
    '</tt:NodeToken>' +
    '<tt:DefaultContinuousPanTiltVelocitySpace>' +
    VELOCITY_SPACE_URI +
    '</tt:DefaultContinuousPanTiltVelocitySpace>' +
    '<tt:DefaultRelativePanTiltTranslationSpace>' +
    TRANSLATION_SPACE_URI +
    '</tt:DefaultRelativePanTiltTranslationSpace>' +
    '<tt:DefaultPTZTimeout>PT10S</tt:DefaultPTZTimeout>' +
    '<tt:PanTiltLimits><tt:Range>' +
    '<tt:URI>' +
    POSITION_SPACE_URI +
    '</tt:URI>' +
    '<tt:XRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:XRange>' +
    '<tt:YRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:YRange>' +
    '</tt:Range></tt:PanTiltLimits>' +
    '</' +
    outerTag +
    '>'
  );
}

/**
 * Serializes `<tds:GetSystemDateAndTimeResponse>` for timestamp `nowMs`.
 *
 * @param {number} nowMs - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildSystemDateAndTimeXml(nowMs) {
  const d = new Date(nowMs);
  return (
    '<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime>' +
    '<tt:DateTimeType>NTP</tt:DateTimeType>' +
    '<tt:DaylightSavings>false</tt:DaylightSavings>' +
    '<tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone>' +
    '<tt:UTCDateTime>' +
    '<tt:Time><tt:Hour>' +
    d.getUTCHours() +
    '</tt:Hour><tt:Minute>' +
    d.getUTCMinutes() +
    '</tt:Minute><tt:Second>' +
    d.getUTCSeconds() +
    '</tt:Second></tt:Time>' +
    '<tt:Date><tt:Year>' +
    d.getUTCFullYear() +
    '</tt:Year><tt:Month>' +
    (d.getUTCMonth() + 1) +
    '</tt:Month><tt:Day>' +
    d.getUTCDate() +
    '</tt:Day></tt:Date>' +
    '</tt:UTCDateTime>' +
    '</tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>'
  );
}

/**
 * Serializes `<tptz:GetConfigurationOptionsResponse>` with `-1..1` pan/tilt spaces and `PT0S..PT60S` timeout.
 *
 * @returns {string}
 */
function buildConfigurationOptionsXml() {
  return (
    '<tptz:GetConfigurationOptionsResponse><tptz:PTZConfigurationOptions>' +
    '<tt:Spaces>' +
    '<tt:ContinuousPanTiltVelocitySpace>' +
    '<tt:URI>' +
    VELOCITY_SPACE_URI +
    '</tt:URI>' +
    '<tt:XRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:XRange>' +
    '<tt:YRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:YRange>' +
    '</tt:ContinuousPanTiltVelocitySpace>' +
    '<tt:RelativePanTiltTranslationSpace>' +
    '<tt:URI>' +
    TRANSLATION_SPACE_URI +
    '</tt:URI>' +
    '<tt:XRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:XRange>' +
    '<tt:YRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:YRange>' +
    '</tt:RelativePanTiltTranslationSpace>' +
    '</tt:Spaces>' +
    '<tt:PTZTimeout><tt:Min>PT0S</tt:Min><tt:Max>PT60S</tt:Max></tt:PTZTimeout>' +
    '</tptz:PTZConfigurationOptions></tptz:GetConfigurationOptionsResponse>'
  );
}

/**
 * Serializes `<tptz:PTZNode>` for `GetNodes` and `GetNode`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @returns {string}
 */
function buildPtzNodeXml(cam) {
  const nameEsc = escapeXml(cam.getName());
  return (
    '<tptz:PTZNode token="ptznode_' +
    nameEsc +
    '" FixedHomePosition="false">' +
    '<tt:Name>PTZ Node</tt:Name>' +
    '<tt:SupportedPTZSpaces>' +
    '<tt:ContinuousPanTiltVelocitySpace><tt:URI>' +
    VELOCITY_SPACE_URI +
    '</tt:URI>' +
    '<tt:XRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:XRange>' +
    '<tt:YRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:YRange>' +
    '</tt:ContinuousPanTiltVelocitySpace>' +
    '<tt:RelativePanTiltTranslationSpace><tt:URI>' +
    TRANSLATION_SPACE_URI +
    '</tt:URI>' +
    '<tt:XRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:XRange>' +
    '<tt:YRange><tt:Min>-1.0</tt:Min><tt:Max>1.0</tt:Max></tt:YRange>' +
    '</tt:RelativePanTiltTranslationSpace>' +
    '</tt:SupportedPTZSpaces>' +
    '<tt:MaximumNumberOfPresets>' +
    MAX_ONVIF_PRESETS +
    '</tt:MaximumNumberOfPresets>' +
    '<tt:HomeSupported>true</tt:HomeSupported>' +
    '</tptz:PTZNode>'
  );
}

/**
 * Extracts `(x, y)` numeric coordinates from `<PanTilt x="..." y="..."/>` inside `xmlFragment`.
 *
 * @param {string} xmlFragment - `<Velocity>` or `<Translation>` XML fragment.
 * @returns {{ pan: number, tilt: number }}
 */
function parsePanTiltVector(xmlFragment) {
  const m = PAN_TILT_ATTR_REGEX.exec(xmlFragment);
  if (!m) {
    return {pan: 0, tilt: 0};
  }
  const rawX = Number(extractAttr(m[1], 'x'));
  const rawY = Number(extractAttr(m[1], 'y'));
  return {
    pan: Number.isFinite(rawX) ? rawX : 0,
    tilt: Number.isFinite(rawY) ? rawY : 0,
  };
}

/**
 * Parses an ISO-8601 duration such as `PT5S` or `PT1M10S` into milliseconds (`0` when absent/invalid).
 *
 * @param {string} rawDuration - Raw `<Timeout>` text.
 * @returns {number}
 */
function parseIsoDurationMs(rawDuration) {
  const m = ISO_DURATION_SECS_REGEX.exec(rawDuration.trim());
  if (!m) {
    return 0;
  }
  const mins = m[1] ? Number(m[1]) : 0;
  const secs = Number(m[2]);
  return Number.isFinite(secs) ? Math.round((mins * SECONDS_PER_MINUTE + secs) * MS_PER_SECOND) : 0;
}

/**
 * Builds read-only Device, Media, and PTZ metadata responses for `opName`, or returns `null` for action operations.
 *
 * @param {string} opName - SOAP operation local name.
 * @param {{ req: IncomingMessage, cam: Camera, nowMs: number }} ctx - Request, target camera, and clock.
 * @returns {string|null}
 */
function buildReadOnlyOperationXml(opName, ctx) {
  const {req, cam, nowMs} = ctx;
  const nameEsc = escapeXml(cam.getName());
  const xaddrs = buildCameraServiceXAddrs(req, cam);
  const ptzSupported = cam.getPtz().isSupported();
  const verXml =
    '<tds:Version><tt:Major>' +
    ONVIF_MAJOR_VERSION +
    '</tt:Major><tt:Minor>' +
    ONVIF_MINOR_VERSION +
    '</tt:Minor></tds:Version>';

  switch (opName) {
    case 'GetDeviceInformation':
      return (
        '<tds:GetDeviceInformationResponse>' +
        '<tds:Manufacturer>Eufy</tds:Manufacturer>' +
        '<tds:Model>' +
        escapeXml(cam.getDisplayTitle()) +
        '</tds:Model>' +
        '<tds:FirmwareVersion>' +
        escapeXml(BRIDGE_VERSION) +
        '</tds:FirmwareVersion>' +
        '<tds:SerialNumber>' +
        escapeXml(cam.getSerial() || cam.getName()) +
        '</tds:SerialNumber>' +
        '<tds:HardwareId>' +
        nameEsc +
        '</tds:HardwareId>' +
        '</tds:GetDeviceInformationResponse>'
      );
    case 'GetServices':
      return (
        '<tds:GetServicesResponse>' +
        '<tds:Service><tds:Namespace>http://www.onvif.org/ver10/device/wsdl</tds:Namespace><tds:XAddr>' +
        escapeXml(xaddrs.device) +
        '</tds:XAddr>' +
        verXml +
        '</tds:Service>' +
        '<tds:Service><tds:Namespace>http://www.onvif.org/ver10/media/wsdl</tds:Namespace><tds:XAddr>' +
        escapeXml(xaddrs.media) +
        '</tds:XAddr>' +
        verXml +
        '</tds:Service>' +
        (ptzSupported
          ? '<tds:Service><tds:Namespace>http://www.onvif.org/ver20/ptz/wsdl</tds:Namespace><tds:XAddr>' +
            escapeXml(xaddrs.ptz) +
            '</tds:XAddr>' +
            verXml +
            '</tds:Service>'
          : '') +
        '</tds:GetServicesResponse>'
      );
    case 'GetCapabilities':
      return (
        '<tds:GetCapabilitiesResponse><tds:Capabilities>' +
        '<tt:Device><tt:XAddr>' +
        escapeXml(xaddrs.device) +
        '</tt:XAddr></tt:Device>' +
        '<tt:Media><tt:XAddr>' +
        escapeXml(xaddrs.media) +
        '</tt:XAddr></tt:Media>' +
        (ptzSupported ? '<tt:PTZ><tt:XAddr>' + escapeXml(xaddrs.ptz) + '</tt:XAddr></tt:PTZ>' : '') +
        '</tds:Capabilities></tds:GetCapabilitiesResponse>'
      );
    case 'GetVideoSources':
      return (
        '<trt:GetVideoSourcesResponse><trt:VideoSources token="vs_' +
        nameEsc +
        '">' +
        '<tt:Framerate>' +
        LIVE_FPS +
        '</tt:Framerate>' +
        '<tt:Resolution><tt:Width>' +
        W +
        '</tt:Width><tt:Height>' +
        H +
        '</tt:Height></tt:Resolution>' +
        '</trt:VideoSources></trt:GetVideoSourcesResponse>'
      );
    case 'GetProfiles':
      return (
        '<trt:GetProfilesResponse><trt:Profiles token="main_' +
        nameEsc +
        '" fixed="true">' +
        '<tt:Name>main</tt:Name>' +
        '<tt:VideoSourceConfiguration token="vsc_' +
        nameEsc +
        '">' +
        '<tt:Name>video_src</tt:Name><tt:UseCount>1</tt:UseCount><tt:SourceToken>vs_' +
        nameEsc +
        '</tt:SourceToken>' +
        '<tt:Bounds x="0" y="0" width="' +
        W +
        '" height="' +
        H +
        '"/>' +
        '</tt:VideoSourceConfiguration>' +
        '<tt:VideoEncoderConfiguration token="vec_' +
        nameEsc +
        '">' +
        '<tt:Name>h264</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding>' +
        '<tt:Resolution><tt:Width>' +
        W +
        '</tt:Width><tt:Height>' +
        H +
        '</tt:Height></tt:Resolution>' +
        '<tt:Quality>' +
        DEFAULT_VIDEO_QUALITY +
        '</tt:Quality>' +
        '</tt:VideoEncoderConfiguration>' +
        (ptzSupported ? buildPtzConfigurationXml(cam, 'tt:PTZConfiguration') : '') +
        '</trt:Profiles></trt:GetProfilesResponse>'
      );
    case 'GetServiceCapabilities':
      return (
        '<tptz:GetServiceCapabilitiesResponse>' +
        '<tptz:Capabilities EFlip="false" Reverse="false" GetCompatibleConfigurations="true" ' +
        'MoveStatus="true" StatusPosition="false"/>' +
        '</tptz:GetServiceCapabilitiesResponse>'
      );
    case 'GetConfigurations':
      return (
        '<tptz:GetConfigurationsResponse>' +
        buildPtzConfigurationXml(cam, 'tptz:PTZConfigurations') +
        '</tptz:GetConfigurationsResponse>'
      );
    case 'GetConfiguration':
      return (
        '<tptz:GetConfigurationResponse>' +
        buildPtzConfigurationXml(cam, 'tptz:PTZConfiguration') +
        '</tptz:GetConfigurationResponse>'
      );
    case 'GetConfigurationOptions':
      return buildConfigurationOptionsXml();
    case 'GetNodes':
      return '<tptz:GetNodesResponse>' + buildPtzNodeXml(cam) + '</tptz:GetNodesResponse>';
    case 'GetNode':
      return '<tptz:GetNodeResponse>' + buildPtzNodeXml(cam) + '</tptz:GetNodeResponse>';
    case 'GetStatus':
      return (
        '<tptz:GetStatusResponse><tptz:PTZStatus>' +
        '<tt:Position><tt:PanTilt x="0.0" y="0.0" space="' +
        POSITION_SPACE_URI +
        '"/></tt:Position>' +
        '<tt:MoveStatus><tt:PanTilt>' +
        (cam.getPtz().isMoving() ? 'MOVING' : 'IDLE') +
        '</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom></tt:MoveStatus>' +
        '<tt:UtcTime>' +
        escapeXml(new Date(nowMs).toISOString()) +
        '</tt:UtcTime>' +
        '</tptz:PTZStatus></tptz:GetStatusResponse>'
      );
    case 'GetPresets': {
      const items = cam
        .getPtz()
        .getEffectivePresets()
        .map(
          (p) =>
            '<tptz:Preset token="' + escapeXml(p.token) + '"><tt:Name>' + escapeXml(p.name) + '</tt:Name></tptz:Preset>'
        )
        .join('');
      return '<tptz:GetPresetsResponse>' + items + '</tptz:GetPresetsResponse>';
    }
    default:
      return null;
  }
}

/**
 * Executes a discrete `RelativeMove` SOAP step along any non-zero pan/tilt axes.
 *
 * @param {string} bodyInnerXml - Inner `<s:Body>` XML fragment.
 * @param {{ cam: Camera, ptzHandlers: HttpPtzHandlers, nowMs: number }} ctx - Target camera, handlers, and clock.
 * @returns {Promise<{ ok: true, xml: string } | { ok: false, outcome: HttpPtzOutcome }>}
 */
async function executeRelativeMoveXml(bodyInnerXml, ctx) {
  const {cam, ptzHandlers, nowMs} = ctx;
  const transXml = extractTagText(bodyInnerXml, 'Translation') || bodyInnerXml;
  const {pan, tilt} = parsePanTiltVector(transXml);
  if (pan !== 0) {
    const resPan = await ptzHandlers.moveStep(cam, pan < 0 ? 'left' : 'right', nowMs);
    if (!resPan.ok) return {ok: false, outcome: resPan};
  }
  if (tilt !== 0) {
    const resTilt = await ptzHandlers.moveStep(cam, tilt > 0 ? 'up' : 'down', nowMs);
    if (!resTilt.ok) return {ok: false, outcome: resTilt};
  }
  return {ok: true, xml: '<tptz:RelativeMoveResponse/>'};
}

/**
 * Executes a mutating ONVIF PTZ SOAP action (`ContinuousMove`, `RelativeMove`, `Stop`, `GotoPreset`, ...).
 *
 * @param {string} opName - SOAP operation local name.
 * @param {string} bodyInnerXml - Inner `<s:Body>` XML fragment.
 * @param {{ cam: Camera, ptzHandlers: HttpPtzHandlers, nowMs: number }} ctx - Target camera, handlers, and clock.
 * @returns {Promise<{ ok: true, xml: string } | { ok: false, outcome?: HttpPtzOutcome, unsupportedOp?: boolean }>}
 */
async function executeMutatingOnvifOperation(opName, bodyInnerXml, ctx) {
  const {cam, ptzHandlers, nowMs} = ctx;
  switch (opName) {
    case 'ContinuousMove': {
      const velXml = extractTagText(bodyInnerXml, 'Velocity') || bodyInnerXml;
      const {pan, tilt} = parsePanTiltVector(velXml);
      const timeoutMs = parseIsoDurationMs(extractTagText(bodyInnerXml, 'Timeout'));
      const outcome = await ptzHandlers.startContinuousMove(cam, {pan, tilt, timeoutMs}, nowMs);
      return outcome.ok ? {ok: true, xml: '<tptz:ContinuousMoveResponse/>'} : {ok: false, outcome};
    }
    case 'RelativeMove':
      return executeRelativeMoveXml(bodyInnerXml, ctx);
    case 'Stop': {
      const outcome = ptzHandlers.stopMove(cam, nowMs);
      return outcome.ok ? {ok: true, xml: '<tptz:StopResponse/>'} : {ok: false, outcome};
    }
    case 'GotoPreset': {
      const token = extractTagText(bodyInnerXml, 'PresetToken');
      const outcome = await ptzHandlers.gotoPreset(cam, token, nowMs);
      return outcome.ok ? {ok: true, xml: '<tptz:GotoPresetResponse/>'} : {ok: false, outcome};
    }
    case 'SetPreset': {
      const token = extractTagText(bodyInnerXml, 'PresetToken');
      const name = extractTagText(bodyInnerXml, 'PresetName');
      const outcome = await ptzHandlers.savePreset(cam, {token, name}, nowMs);
      if (!outcome.ok) return {ok: false, outcome};
      const savedToken = outcome.preset ? outcome.preset.token : token || '1';
      return {
        ok: true,
        xml:
          '<tptz:SetPresetResponse><tptz:PresetToken>' +
          escapeXml(savedToken) +
          '</tptz:PresetToken></tptz:SetPresetResponse>',
      };
    }
    case 'RemovePreset': {
      const token = extractTagText(bodyInnerXml, 'PresetToken');
      const outcome = await ptzHandlers.deletePreset(cam, token);
      return outcome.ok ? {ok: true, xml: '<tptz:RemovePresetResponse/>'} : {ok: false, outcome};
    }
    case 'GotoHomePosition': {
      const outcome = await ptzHandlers.gotoHome(cam, nowMs);
      return outcome.ok ? {ok: true, xml: '<tptz:GotoHomePositionResponse/>'} : {ok: false, outcome};
    }
    case 'SetHomePosition': {
      const outcome = await ptzHandlers.setHomePosition(cam, '', nowMs);
      return outcome.ok ? {ok: true, xml: '<tptz:SetHomePositionResponse/>'} : {ok: false, outcome};
    }
    default:
      return {ok: false, unsupportedOp: true};
  }
}

/**
 * Handles `POST /onvif/*` SOAP requests.
 *
 * @param {IncomingMessage} req - Incoming HTTP request.
 * @param {ServerResponse} res - Outgoing HTTP response.
 * @param {OnvifRouteContext} ctx - ONVIF routing context.
 * @returns {Promise<void>}
 */
async function handleOnvifSoapRequest(req, res, ctx) {
  if (ctx.isShuttingDown && ctx.isShuttingDown()) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_SERVICE_UNAVAILABLE,
      subcode: 'ter:ActionNotSupported',
      reason: 'Bridge is shutting down',
    });
    return;
  }
  const readRes = await readSoapXmlBody(req);
  if (!readRes.ok) {
    sendSoapFault(res, {statusCode: readRes.statusCode, subcode: 'ter:InvalidArgs', reason: readRes.reason});
    return;
  }
  const xml = readRes.xml;
  const useSoap11 = xml.includes(SOAP_11_NS) && !xml.includes(SOAP_12_NS);
  if (DOCTYPE_ENTITY_REGEX.test(xml)) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_BAD_REQUEST,
      subcode: 'ter:InvalidArgs',
      reason: 'XML DOCTYPE/ENTITY declarations are not permitted',
      useSoap11,
    });
    return;
  }
  const bodyMatch = BODY_INNER_REGEX.exec(xml);
  const bodyInnerXml = bodyMatch ? bodyMatch[1].trim() : '';
  const opMatch = FIRST_TAG_LOCAL_REGEX.exec(bodyInnerXml);
  const opName = opMatch ? opMatch[1] : '';
  if (!opName) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_BAD_REQUEST,
      subcode: 'ter:InvalidArgs',
      reason: 'Malformed SOAP Envelope/Body',
      useSoap11,
    });
    return;
  }

  const nowMs = ctx.now();
  if (opName === 'GetSystemDateAndTime') {
    sendSoapEnvelope(res, {statusCode: HTTP_STATUS_OK, bodyXml: buildSystemDateAndTimeXml(nowMs), useSoap11});
    return;
  }

  const creds = extractOnvifCredentials(req, xml);
  if (!verifyOnvifCredentials(creds, ctx.httpToken)) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_UNAUTHORIZED,
      subcode: 'ter:NotAuthorized',
      reason: 'ONVIF authentication failed',
      useSoap11,
    });
    return;
  }

  const parsedPath = parseOnvifPathname(ctx.urlObj.pathname);
  const cam = resolveOnvifTargetCamera({cameraToken: parsedPath.cameraToken, username: creds.username}, ctx.cams);
  if (!cam) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_NOT_FOUND,
      subcode: 'ter:NoProfile',
      reason:
        'Unable to resolve target ONVIF camera ' +
        '(set ONVIF username to camera name or use /onvif/<camera>/device_service)',
      useSoap11,
    });
    return;
  }

  const readOnlyXml = buildReadOnlyOperationXml(opName, {req, cam, nowMs});
  if (readOnlyXml !== null) {
    sendSoapEnvelope(res, {statusCode: HTTP_STATUS_OK, bodyXml: readOnlyXml, useSoap11});
    return;
  }

  if (!ctx.ptzHandlers) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_SERVICE_UNAVAILABLE,
      subcode: 'ter:Action',
      reason: 'PTZ coordinator unavailable',
      useSoap11,
    });
    return;
  }

  const mutRes = await executeMutatingOnvifOperation(opName, bodyInnerXml, {cam, ptzHandlers: ctx.ptzHandlers, nowMs});
  if (mutRes.ok) {
    sendSoapEnvelope(res, {statusCode: HTTP_STATUS_OK, bodyXml: mutRes.xml, useSoap11});
    return;
  }
  if (mutRes.unsupportedOp) {
    sendSoapFault(res, {
      statusCode: HTTP_STATUS_BAD_REQUEST,
      subcode: 'ter:ActionNotSupported',
      reason: 'Unsupported ONVIF operation: ' + opName,
      useSoap11,
    });
    return;
  }
  const outcome = mutRes.outcome;
  const statusCode =
    outcome && outcome.code === 'EUFY_DISCONNECTED' ? HTTP_STATUS_SERVICE_UNAVAILABLE : HTTP_STATUS_BAD_REQUEST;
  sendSoapFault(res, {
    statusCode,
    subcode: outcome && outcome.code === 'INVALID_ARGUMENT' ? 'ter:InvalidArgVal' : 'ter:Action',
    reason: (outcome && outcome.detail) || 'PTZ operation failed',
    useSoap11,
  });
}

module.exports = {
  isOnvifPathname,
  buildOnvifPasswordDigest,
  handleOnvifSoapRequest,
};
