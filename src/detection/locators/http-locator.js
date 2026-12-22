// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Layer 2 external HTTP privacy-mask locator backend (`name = 'http'`): encodes clean YUV420p frames
 * to JPEG asynchronously, POSTs either the v1 `/detect` JSON contract or a direct OpenAI-compatible
 * `/chat/completions` vision request with optional Bearer auth and AbortSignal timeout, validates
 * normalized detections into frozen MaskDetection entries, gates outage warnings via EpisodeLogGate
 * with recovery reset, and optionally delegates to a configured fallback locator.
 */
'use strict';

const {log, formatErrorMessage} = require('../../infra/logger');
const {matchesMaskCriteria, matchDetectionsForMask} = require('../mask-matching');
const {encodeCleanFrameToJpeg} = require('../../infra/snapshot-cache');
const {EpisodeLogGate, readHttpErrorSnippet} = require('../../infra/upstream-health');

/** @typedef {import('../../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('./contract').NormalizedBox} NormalizedBox */
/** @typedef {import('./contract').MaskDetection} MaskDetection */
/** @typedef {import('./contract').MaskLocateRequest} MaskLocateRequest */
/** @typedef {import('./contract').MaskLocateResult} MaskLocateResult */
/** @typedef {import('./contract').MaskLocatorBackend} MaskLocatorBackend */

/**
 * @typedef {(frameCopy: Buffer) => Promise<Buffer|null>} FrameJpegEncoder
 */

/**
 * @typedef {{
 *   url?: string,
 *   model?: string,
 *   token?: string,
 *   timeoutMs?: number,
 *   encodeFrameToJpeg?: FrameJpegEncoder,
 *   fetchFn?: typeof fetch,
 *   fallbackLocator?: MaskLocatorBackend|null,
 * }} HttpMaskLocatorOptions
 */

const HTTP_DETECTOR_NAME = 'http';
const HTTP_CONTRACT_VERSION = 1;
const DEFAULT_HTTP_DETECTOR_TIMEOUT_MS = 5000;
const YUV420_NUMERATOR = 3;
const YUV420_DENOMINATOR = 2;
const BOX_COORDINATE_COUNT = 4;
const MIN_BOX_EXTENT = 1e-4;
const MIN_NORMALIZED_COORD = -0.5;
const MAX_NORMALIZED_COORD = 1.5;
const HTTP_METHOD_POST = 'POST';
const BASE64_ENCODING = 'base64';
const BEARER_PREFIX = 'Bearer ';
const OUTAGE_LOG_KEY = 'http_mask_detector';
const LOG_SCOPE_BRIDGE = 'bridge';
const V1_HTTP_MODE = 'v1';
const OPENAI_VLM_MODE = 'openai';
const OPENAI_CHAT_COMPLETIONS_SUFFIX = '/chat/completions';
const OPENAI_BBOX_SCALE = 1000;
const OPENAI_DEFAULT_SCORE = 0.8;
const OPENAI_MAX_TOKENS = 512;
const OPENAI_REASONING_EFFORT_NONE = 'none';
const OPENAI_PERCENT_SCORE_SCALE = 100;
const LOG_BOX_DECIMALS = 3;
const LOG_SCORE_DECIMALS = 2;
const PROBE_OUTCOME_KEY_SEP = '|';
const MAX_RAW_VLM_LOG_CHARS = 320;
const TRAILING_SLASHES_REGEX = /\/+$/;
const JSON_FENCE_REGEX = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/;
const TIMEOUT_ERROR_NAMES = Object.freeze(new Set(['TimeoutError', 'AbortError']));
const OPENAI_VLM_SYSTEM_PROMPT =
  'You are a precise object localizer for camera privacy masks. ' +
  'Locate each requested target in the image and respond ONLY with a JSON object matching ' +
  '{"detections":[{"id":"<target id>","target":"<target text>","bbox_2d":[x1,y1,x2,y2],"score":0.85}]}. ' +
  'Use integer bbox_2d [x1,y1,x2,y2] coordinates on a 0..1000 scale (0=top/left, 1000=bottom/right). ' +
  'Omit targets that are not visible in the image.';

/** @type {ReadonlyArray<MaskDetection>} */
const EMPTY_DETECTIONS = Object.freeze([]);

/**
 * Clamps a numeric coordinate into `[0, 1]`.
 *
 * @param {number} val - Raw normalized coordinate.
 * @returns {number}
 */
function clampUnit(val) {
  return val <= 0 ? 0 : val >= 1 ? 1 : val;
}

/**
 * Returns true when `value` is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Returns true when `err` represents an `AbortSignal.timeout()` abort or timeout error.
 *
 * @param {unknown} err - Caught error value.
 * @returns {boolean}
 */
function isTimeoutError(err) {
  if (!err || typeof err !== 'object' || !('name' in err)) {
    return false;
  }
  return TIMEOUT_ERROR_NAMES.has(String(err.name));
}

/**
 * Returns true when `rawBox` is a 4-element finite numeric array within normalized coordinate bounds.
 *
 * @param {unknown} rawBox - Candidate normalized box value.
 * @returns {rawBox is [number, number, number, number]}
 */
function hasValidBoxNumbers(rawBox) {
  if (!Array.isArray(rawBox) || rawBox.length !== BOX_COORDINATE_COUNT) {
    return false;
  }
  for (let i = 0; i < BOX_COORDINATE_COUNT; i++) {
    const val = rawBox[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return false;
    }
  }
  const [rx, ry, rw, rh] = rawBox;
  return (
    rw > 0 &&
    rh > 0 &&
    rx >= MIN_NORMALIZED_COORD &&
    ry >= MIN_NORMALIZED_COORD &&
    rx <= MAX_NORMALIZED_COORD &&
    ry <= MAX_NORMALIZED_COORD &&
    rw <= MAX_NORMALIZED_COORD &&
    rh <= MAX_NORMALIZED_COORD
  );
}

/**
 * Validates and clamps a candidate normalized `[x, y, w, h]` box into `[0, 1]`, returning a frozen tuple or `null`.
 *
 * @param {unknown} rawBox - Candidate box from HTTP response.
 * @returns {NormalizedBox|null}
 */
function parseNormalizedBox(rawBox) {
  if (!hasValidBoxNumbers(rawBox)) {
    return null;
  }
  const [rx, ry, rw, rh] = rawBox;
  const x1 = clampUnit(rx);
  const y1 = clampUnit(ry);
  const w = rx >= 0 && rx + rw <= 1 ? rw : clampUnit(rx + rw) - x1;
  const h = ry >= 0 && ry + rh <= 1 ? rh : clampUnit(ry + rh) - y1;
  return w > MIN_BOX_EXTENT && h > MIN_BOX_EXTENT ? Object.freeze([x1, y1, w, h]) : null;
}

/**
 * Validates an optional string `id` field on a detection entry (`undefined`/`null` allowed, empty/non-string rejected).
 *
 * @param {unknown} rawId - Raw `id` field.
 * @returns {{ ok: boolean, value: string }}
 */
function parseOptionalId(rawId) {
  if (rawId === undefined || rawId === null) {
    return {ok: true, value: ''};
  }
  if (typeof rawId !== 'string') {
    return {ok: false, value: ''};
  }
  const trimmed = rawId.trim();
  return trimmed ? {ok: true, value: trimmed} : {ok: false, value: ''};
}

/**
 * Validates an optional string `target` field on a detection entry, trimming and lowercasing it.
 *
 * @param {unknown} rawTarget - Raw `target` field.
 * @returns {{ ok: boolean, value: string }}
 */
function parseOptionalTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === null) {
    return {ok: true, value: ''};
  }
  if (typeof rawTarget !== 'string') {
    return {ok: false, value: ''};
  }
  return {ok: true, value: rawTarget.trim().toLowerCase()};
}

/**
 * Parses and validates one HTTP response detection entry into a frozen `MaskDetection`, or returns `null` if malformed.
 *
 * @param {unknown} item - Candidate detection record.
 * @returns {MaskDetection|null}
 */
function parseSingleDetection(item) {
  if (!isPlainObject(item)) {
    return null;
  }
  const idRes = parseOptionalId(item.id);
  const targetRes = parseOptionalTarget(item.target);
  if (!idRes.ok || !targetRes.ok || (!idRes.value && !targetRes.value)) {
    return null;
  }
  const score = item.score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
    return null;
  }
  const box = parseNormalizedBox(item.box);
  if (!box) {
    return null;
  }
  /** @type {{ id?: string, target?: string, box: NormalizedBox, score: number, detector: string }} */
  const entry = {
    box,
    score,
    detector: HTTP_DETECTOR_NAME,
  };
  if (idRes.value) {
    entry.id = idRes.value;
  }
  if (targetRes.value) {
    entry.target = targetRes.value;
  }
  return Object.freeze(entry);
}

/**
 * Validates and parses a v1 HTTP detector JSON response into frozen `MaskDetection` entries.
 *
 * @param {unknown} payload - Parsed JSON response body.
 * @returns {{
 *   ok: true,
 *   detections: ReadonlyArray<MaskDetection>,
 *   model: string,
 *   droppedCount: number,
 *   rawSnippet: string,
 * } | { ok: false, error: string }}
 */
function parseHttpDetectionsPayload(payload) {
  if (!isPlainObject(payload)) {
    return {ok: false, error: 'response body must be a JSON object'};
  }
  if (payload.version !== undefined && payload.version !== HTTP_CONTRACT_VERSION) {
    return {ok: false, error: 'unsupported response contract version: ' + String(payload.version)};
  }
  if (!Array.isArray(payload.detections)) {
    return {ok: false, error: 'response missing detections array'};
  }
  const model = typeof payload.model === 'string' ? payload.model.trim() : '';
  if (payload.detections.length === 0) {
    return {ok: true, detections: EMPTY_DETECTIONS, model, droppedCount: 0, rawSnippet: ''};
  }
  /** @type {MaskDetection[]} */
  const parsed = [];
  for (let i = 0; i < payload.detections.length; i++) {
    const det = parseSingleDetection(payload.detections[i]);
    if (!det) {
      return {ok: false, error: 'malformed detection entry at index ' + String(i)};
    }
    parsed.push(det);
  }
  return {ok: true, detections: Object.freeze(parsed), model, droppedCount: 0, rawSnippet: ''};
}

/**
 * Resolves the OpenAI-compatible `/chat/completions` endpoint URL without double-appending the suffix.
 *
 * @param {string} rawUrl - Configured base or full endpoint URL.
 * @returns {string}
 */
function resolveOpenAiCompletionsUrl(rawUrl) {
  const trimmed = rawUrl.replace(TRAILING_SLASHES_REGEX, '');
  if (!trimmed) {
    return '';
  }
  return trimmed.endsWith(OPENAI_CHAT_COMPLETIONS_SUFFIX) ? trimmed : trimmed + OPENAI_CHAT_COMPLETIONS_SUFFIX;
}

/**
 * Converts a normalized `[x, y, w, h]` box into an integer `[x1, y1, x2, y2]` tuple on the `0..1000` scale.
 *
 * @param {NormalizedBox} box - Normalized box tuple.
 * @returns {[number, number, number, number]}
 */
function boxToBbox2dThousand(box) {
  return [
    Math.round(box[0] * OPENAI_BBOX_SCALE),
    Math.round(box[1] * OPENAI_BBOX_SCALE),
    Math.round((box[0] + box[2]) * OPENAI_BBOX_SCALE),
    Math.round((box[1] + box[3]) * OPENAI_BBOX_SCALE),
  ];
}

/**
 * Builds the OpenAI-compatible VLM user prompt describing requested privacy-mask targets on a `0..1000` scale.
 *
 * @param {MaskLocateRequest} req - Incoming locate request.
 * @returns {string}
 */
function buildOpenAiUserPrompt(req) {
  const requested = req.masks.map((mask) => ({
    id: mask.id,
    target: mask.target,
    approx_bbox_2d: mask.approxBox ? boxToBbox2dThousand(mask.approxBox) : null,
    min_confidence: mask.minConfidence,
  }));
  return (
    'Camera "' +
    req.cameraName +
    '". Return bbox_2d [x1,y1,x2,y2] on a 0..1000 normalized scale (0=top/left, 1000=bottom/right) for these ' +
    'targets (approx_bbox_2d is only a soft disambiguation hint; the camera may have panned): ' +
    JSON.stringify(requested)
  );
}

/**
 * Extracts and parses the first JSON object from VLM message content (with or without markdown code fences).
 *
 * @param {string} rawText - Raw assistant response text.
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, error: string }}
 */
function extractJsonObjectFromText(rawText) {
  let candidate = rawText.trim();
  const fenceMatch = JSON_FENCE_REGEX.exec(candidate);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  } else {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {ok: false, error: 'upstream VLM returned invalid JSON: ' + formatErrorMessage(err)};
  }
  if (!isPlainObject(parsed)) {
    return {ok: false, error: 'upstream VLM JSON root must be an object'};
  }
  return {ok: true, value: parsed};
}

/**
 * Extracts 4 finite numeric coordinates from a raw candidate box array, or returns `null`.
 *
 * @param {unknown} rawCoords - Candidate 4-element numeric array.
 * @returns {[number, number, number, number]|null}
 */
function extractFourFiniteCoords(rawCoords) {
  if (!Array.isArray(rawCoords) || rawCoords.length !== BOX_COORDINATE_COUNT) {
    return null;
  }
  const out = [];
  for (let i = 0; i < BOX_COORDINATE_COUNT; i++) {
    const val = rawCoords[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return null;
    }
    out.push(val);
  }
  return /** @type {[number, number, number, number]} */ (out);
}

/**
 * Converts a VLM `bbox_2d` (`[x1, y1, x2, y2]`) array on `0..1`, `0..1000`, or pixel scale into a normalized box.
 *
 * @param {unknown} rawCoords - Candidate `[x1, y1, x2, y2]` coordinates.
 * @param {{ width: number, height: number }} dims - Source frame dimensions in pixels.
 * @returns {NormalizedBox|null}
 */
function parseBbox2dToNormalizedBox(rawCoords, dims) {
  const nums = extractFourFiniteCoords(rawCoords);
  if (!nums) {
    return null;
  }
  const [x1, y1, x2, y2] = nums;
  if (x2 <= x1 || y2 <= y1) {
    return null;
  }
  const maxVal = Math.max(Math.abs(x1), Math.abs(y1), Math.abs(x2), Math.abs(y2));
  if (maxVal <= MAX_NORMALIZED_COORD) {
    return parseNormalizedBox([x1, y1, x2 - x1, y2 - y1]);
  }
  if (maxVal <= OPENAI_BBOX_SCALE && x1 >= 0 && y1 >= 0) {
    return parseNormalizedBox([
      x1 / OPENAI_BBOX_SCALE,
      y1 / OPENAI_BBOX_SCALE,
      (x2 - x1) / OPENAI_BBOX_SCALE,
      (y2 - y1) / OPENAI_BBOX_SCALE,
    ]);
  }
  if (dims.width > 0 && dims.height > 0 && x1 >= 0 && y1 >= 0) {
    return parseNormalizedBox([x1 / dims.width, y1 / dims.height, (x2 - x1) / dims.width, (y2 - y1) / dims.height]);
  }
  return null;
}

/**
 * Resolves a VLM detection `id` accepting a string mask ID (treating empty/whitespace strings as omitted) or a
 * 0-based integer index into `ids`.
 *
 * @param {unknown} rawId - Candidate `id` from VLM JSON.
 * @param {ReadonlyArray<string>} ids - Ordered mask IDs from the originating request.
 * @returns {{ ok: boolean, value: string }}
 */
function parseOpenAiOptionalId(rawId, ids) {
  if (rawId === undefined || rawId === null) {
    return {ok: true, value: ''};
  }
  if (typeof rawId === 'number' && Number.isInteger(rawId)) {
    return rawId >= 0 && rawId < ids.length ? {ok: true, value: ids[rawId]} : {ok: false, value: ''};
  }
  if (typeof rawId !== 'string') {
    return {ok: false, value: ''};
  }
  return {ok: true, value: rawId.trim()};
}

/**
 * Resolves a VLM detection target string from `item.target`, falling back to Qwen3-VL's native `item.label`
 * when `target` is absent or blank.
 *
 * @param {Record<string, unknown>} item - Candidate VLM detection record.
 * @returns {{ ok: boolean, value: string }}
 */
function parseOpenAiOptionalTarget(item) {
  const targetRes = parseOptionalTarget(item.target);
  if (!targetRes.ok || targetRes.value) {
    return targetRes;
  }
  return parseOptionalTarget(item.label);
}

/**
 * Parses one detection entry from an OpenAI-compatible VLM response supporting `bbox_2d` and `box` formats.
 *
 * @param {unknown} item - Candidate detection record from VLM JSON.
 * @param {{ byId: Map<string, string>, ids: ReadonlyArray<string> }} targetLookup - Target ID lookup.
 * @param {{ width: number, height: number }} dims - Source frame dimensions.
 * @returns {MaskDetection|null}
 */
function parseOpenAiSingleDetection(item, targetLookup, dims) {
  if (!isPlainObject(item)) {
    return null;
  }
  const idRes = parseOpenAiOptionalId(item.id, targetLookup.ids);
  const targetRes = parseOpenAiOptionalTarget(item);
  if (!idRes.ok || !targetRes.ok) {
    return null;
  }
  const resolvedTarget = targetRes.value || (idRes.value ? targetLookup.byId.get(idRes.value) || '' : '');
  if (!idRes.value && !resolvedTarget) {
    return null;
  }
  const rawScore = item.score === undefined || item.score === null ? OPENAI_DEFAULT_SCORE : item.score;
  if (
    typeof rawScore !== 'number' ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > OPENAI_PERCENT_SCORE_SCALE
  ) {
    return null;
  }
  const normalizedScore = rawScore > 1 ? rawScore / OPENAI_PERCENT_SCORE_SCALE : rawScore;
  const score = clampUnit(normalizedScore);
  const box =
    item.bbox_2d !== undefined ? parseBbox2dToNormalizedBox(item.bbox_2d, dims) : parseNormalizedBox(item.box);
  if (!box) {
    return null;
  }
  /** @type {{ id?: string, target?: string, box: NormalizedBox, score: number, detector: string }} */
  const entry = {box, score, detector: HTTP_DETECTOR_NAME};
  if (idRes.value) {
    entry.id = idRes.value;
  }
  if (resolvedTarget) {
    entry.target = resolvedTarget;
  }
  return Object.freeze(entry);
}

/**
 * Extracts message text content from an OpenAI `/v1/chat/completions` response object.
 *
 * @param {unknown} payload - Parsed JSON response from upstream VLM.
 * @returns {{ ok: true, content: string } | { ok: false, error: string }}
 */
function extractOpenAiMessageContent(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    return {ok: false, error: 'unexpected upstream VLM response shape (missing choices)'};
  }
  const firstChoice = payload.choices[0];
  if (!isPlainObject(firstChoice) || !isPlainObject(firstChoice.message)) {
    return {ok: false, error: 'unexpected upstream VLM response shape (missing message)'};
  }
  const content = firstChoice.message.content;
  if (typeof content !== 'string') {
    return {ok: false, error: 'upstream VLM response content must be text'};
  }
  return {ok: true, content};
}

/**
 * Validates and parses an OpenAI-compatible `/v1/chat/completions` vision response into frozen detections.
 *
 * @param {unknown} payload - Parsed JSON response body from `/chat/completions`.
 * @param {MaskLocateRequest} req - Originating locate request.
 * @param {string} model - Configured OpenAI VLM model identifier.
 * @returns {{
 *   ok: true,
 *   detections: ReadonlyArray<MaskDetection>,
 *   model: string,
 *   droppedCount: number,
 *   rawSnippet: string,
 * } | { ok: false, error: string }}
 */
function parseOpenAiVlmPayload(payload, req, model) {
  const contentRes = extractOpenAiMessageContent(payload);
  if (!contentRes.ok) {
    return contentRes;
  }
  const rawSnippet = contentRes.content.trim().slice(0, MAX_RAW_VLM_LOG_CHARS).replace(/\s+/g, ' ');
  const jsonRes = extractJsonObjectFromText(contentRes.content);
  if (!jsonRes.ok) {
    return jsonRes;
  }
  const rawItems = jsonRes.value.detections;
  if (!Array.isArray(rawItems)) {
    return {ok: false, error: 'upstream VLM JSON missing detections array'};
  }
  /** @type {Map<string, string>} */
  const byId = new Map();
  /** @type {string[]} */
  const ids = [];
  for (const mask of req.masks) {
    byId.set(mask.id, mask.target.trim().toLowerCase());
    ids.push(mask.id);
  }
  const targetLookup = {byId, ids};
  const dims = {width: req.width, height: req.height};
  /** @type {MaskDetection[]} */
  const parsed = [];
  let droppedCount = 0;
  for (const item of rawItems) {
    const det = parseOpenAiSingleDetection(item, targetLookup, dims);
    if (det) {
      parsed.push(det);
    } else {
      droppedCount += 1;
    }
  }
  return {
    ok: true,
    detections: parsed.length > 0 ? Object.freeze(parsed) : EMPTY_DETECTIONS,
    model,
    droppedCount,
    rawSnippet,
  };
}

/**
 * Formats parsed detections into a compact human-readable summary for structured per-probe logs.
 *
 * @param {ReadonlyArray<MaskDetection>} detections - Accepted detections for one probe.
 * @returns {string}
 */
function formatProbeDetectionsSummary(detections) {
  if (detections.length === 0) {
    return 'none';
  }
  return detections
    .map((det) => {
      const label = det.id || det.target || 'unknown';
      const coords = det.box.map((n) => n.toFixed(LOG_BOX_DECIMALS)).join(',');
      return label + '=[' + coords + ']@' + det.score.toFixed(LOG_SCORE_DECIMALS);
    })
    .join(', ');
}

/**
 * Serializes one `PrivacyMaskConfig` entry into the v1 HTTP detector `targets[]` wire item.
 *
 * @param {PrivacyMaskConfig} mask - Configured privacy mask entry.
 * @returns {{ id: string, target: string, approx_box: number[]|null, min_confidence: number }}
 */
function serializeMaskTarget(mask) {
  return {
    id: mask.id,
    target: mask.target,
    approx_box: mask.approxBox ? [mask.approxBox[0], mask.approxBox[1], mask.approxBox[2], mask.approxBox[3]] : null,
    min_confidence: mask.minConfidence,
  };
}

/**
 * Builds an updated `lockedBoxes` map combining HTTP detections validated by `matchesMaskCriteria()` and
 * `matchDetectionsForMask()` with prior `req.lockedBoxes` entries so fallback locators rebase only onto accepted
 * boxes while preserving unmatched masks.
 *
 * @param {MaskLocateRequest} req - Originating locate request.
 * @param {ReadonlyArray<MaskDetection>} detections - Parsed HTTP detections.
 * @returns {{ matched: boolean, lockedBoxes: Map<string, ReadonlyArray<NormalizedBox>> }}
 */
function buildRebasedLockedBoxes(req, detections) {
  /** @type {Map<string, ReadonlyArray<NormalizedBox>>} */
  const lockedBoxes = new Map(req.lockedBoxes || []);
  const dims = {width: req.width, height: req.height};
  let matched = false;
  for (const mask of req.masks) {
    /** @type {MaskDetection[]} */
    const eligible = [];
    for (const det of detections) {
      if (matchesMaskCriteria(det, mask, dims)) {
        eligible.push(det);
      }
    }
    if (eligible.length === 0) {
      continue;
    }
    const prevBoxes = req.lockedBoxes ? req.lockedBoxes.get(mask.id) : undefined;
    const matches = matchDetectionsForMask(mask, eligible, prevBoxes);
    if (matches.length === 0) {
      continue;
    }
    lockedBoxes.set(mask.id, Object.freeze(matches.map((m) => m.detection.box)));
    matched = true;
  }
  return {matched, lockedBoxes};
}

/**
 * Builds a frozen fail-safe error `MaskLocateResult` so `PrivacyMaskTracker` holds existing boxes.
 *
 * @param {string} detectorName - Detector identifier (`'http'`).
 * @param {number} startMs - Monotonic start timestamp.
 * @param {string} error - Diagnostic failure summary.
 * @returns {MaskLocateResult}
 */
function buildErrorLocateResult(detectorName, startMs, error) {
  return Object.freeze({
    detector: detectorName,
    detections: EMPTY_DETECTIONS,
    durationMs: Math.max(0, performance.now() - startMs),
    ok: false,
    error,
  });
}

/**
 * Layer 2 external HTTP `MaskLocatorBackend` (`name = 'http'`) with episode-gated outage logging,
 * recovery reset, strict fail-safe hold on error, and optional fallback backend delegation.
 */
class HttpMaskLocator {
  /**
   * @param {HttpMaskLocatorOptions} [opts={}] - Endpoint URL, optional Bearer token, timeout, and injected hooks.
   */
  constructor(opts = {}) {
    /** @type {string} */
    this.name = HTTP_DETECTOR_NAME;
    /** @type {string} */
    this._url = typeof opts.url === 'string' ? opts.url.trim() : '';
    /** @type {string} */
    this._model = typeof opts.model === 'string' ? opts.model.trim() : '';
    /** @type {string} */
    this._token = typeof opts.token === 'string' ? opts.token.trim() : '';
    /** @type {number} */
    this._timeoutMs =
      typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.floor(opts.timeoutMs)
        : DEFAULT_HTTP_DETECTOR_TIMEOUT_MS;
    /** @type {FrameJpegEncoder} */
    this._encodeFrameToJpeg =
      typeof opts.encodeFrameToJpeg === 'function' ? opts.encodeFrameToJpeg : encodeCleanFrameToJpeg;
    /** @type {typeof fetch|null} */
    this._fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : null;
    /** @type {MaskLocatorBackend|null} */
    this._fallbackLocator =
      opts.fallbackLocator &&
      typeof opts.fallbackLocator.locate === 'function' &&
      opts.fallbackLocator.name !== HTTP_DETECTOR_NAME
        ? opts.fallbackLocator
        : null;
    /** @type {EpisodeLogGate} */
    this._outageLogGate = new EpisodeLogGate();
    /** @type {boolean} */
    this._inOutage = false;
    /** @type {Map<string, string>} */
    this._lastProbeOutcomeByScope = new Map();
  }

  /**
   * Encodes the clean YUV420p frame to JPEG, POSTs either the v1 `/detect` or direct OpenAI-compatible VLM request
   * to the configured HTTP detector, and returns frozen detections (or delegates to the optional fallback / holds
   * fail-safe on outage).
   *
   * @param {MaskLocateRequest} req - Clean YUV420p frame and configured privacy masks.
   * @returns {Promise<MaskLocateResult>}
   */
  async locate(req) {
    const startMs = performance.now();
    if (!Array.isArray(req.masks) || req.masks.length === 0) {
      return Object.freeze({
        detector: this.name,
        detections: EMPTY_DETECTIONS,
        durationMs: 0,
        ok: true,
      });
    }
    const requiredBytes = (req.width * req.height * YUV420_NUMERATOR) / YUV420_DENOMINATOR;
    if (!req.frame || req.width <= 0 || req.height <= 0 || req.frame.length < requiredBytes) {
      return buildErrorLocateResult(this.name, startMs, 'invalid frame buffer size');
    }
    if (!this._url) {
      return this._handleFailure(req, 'HTTP mask detector URL is not configured', startMs);
    }

    const jpegOutcome = await this._encodeFrame(req.frame);
    if (!jpegOutcome.ok) {
      return this._handleFailure(req, jpegOutcome.error, startMs);
    }

    const postOutcome = await this._postDetectRequest(req, jpegOutcome.jpeg);
    if (!postOutcome.ok) {
      return this._handleFailure(req, postOutcome.error, startMs);
    }

    this._markRecovered(req);
    if (postOutcome.detections.length > 0 && !req.deferFallbackRebase) {
      this._rebaseFallbackReference(req, postOutcome.detections);
    }
    const durationMs = Math.max(0, performance.now() - startMs);
    this._logProbeOutcome(req, {
      detections: postOutcome.detections,
      model: postOutcome.model,
      droppedCount: postOutcome.droppedCount,
      rawSnippet: postOutcome.rawSnippet,
      durationMs,
    });
    return Object.freeze({
      detector: this.name,
      detections: postOutcome.detections,
      durationMs,
      ok: true,
    });
  }

  /**
   * Forwards a tracker-confirmed reference rebase to a fallback locator exposing `rebaseReference()`
   * (e.g. `SceneShiftMaskLocator`) so fallback tracking anchors strictly onto accepted boxes.
   *
   * @param {string} cameraName - Camera identifier.
   * @param {MaskLocateRequest} req - Confirmed frame and tracker-accepted `lockedBoxes` snapshot.
   */
  rebaseReference(cameraName, req) {
    const fallback = this._fallbackLocator;
    if (!fallback || typeof fallback.rebaseReference !== 'function') {
      return;
    }
    fallback.rebaseReference(cameraName, req);
  }

  /**
   * Resets outage log-gate state (when `cameraName` is omitted) and forwards reset to any configured fallback locator.
   *
   * @param {string} [cameraName] - Optional camera name to reset.
   */
  reset(cameraName) {
    if (cameraName) {
      this._lastProbeOutcomeByScope.delete(cameraName);
    } else {
      this._outageLogGate.reset();
      this._inOutage = false;
      this._lastProbeOutcomeByScope.clear();
    }
    if (this._fallbackLocator && typeof this._fallbackLocator.reset === 'function') {
      this._fallbackLocator.reset(cameraName);
    }
  }

  /**
   * Builds outbound JSON request headers, including `Authorization: Bearer <token>` only when a token is configured.
   *
   * @returns {Record<string, string>}
   */
  _buildRequestHeaders() {
    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this._token) {
      headers.Authorization = BEARER_PREFIX + this._token;
    }
    return headers;
  }

  /**
   * Copies the clean YUV420p frame into an isolated `Buffer` and encodes it asynchronously to JPEG.
   *
   * @param {Uint8Array} frame - Clean raw YUV420p frame buffer.
   * @returns {Promise<{ ok: true, jpeg: Buffer } | { ok: false, error: string }>}
   */
  async _encodeFrame(frame) {
    try {
      const jpeg = await this._encodeFrameToJpeg(Buffer.from(frame));
      if (!jpeg || jpeg.byteLength === 0) {
        return {ok: false, error: 'failed to encode clean frame to JPEG'};
      }
      return {ok: true, jpeg};
    } catch (err) {
      return {ok: false, error: 'failed to encode clean frame to JPEG: ' + formatErrorMessage(err)};
    }
  }

  /**
   * Builds the endpoint URL and JSON payload for either OpenAI-compatible VLM mode or custom v1 `/detect` mode.
   *
   * @param {MaskLocateRequest} req - Incoming locate request.
   * @param {Buffer} jpegBuf - Encoded clean JPEG frame.
   * @returns {{ targetUrl: string, body: string }}
   */
  _buildRequestPayload(req, jpegBuf) {
    const imageBase64 = jpegBuf.toString(BASE64_ENCODING);
    if (this._model) {
      return {
        targetUrl: resolveOpenAiCompletionsUrl(this._url),
        body: JSON.stringify({
          model: this._model,
          temperature: 0,
          max_tokens: OPENAI_MAX_TOKENS,
          reasoning_effort: OPENAI_REASONING_EFFORT_NONE,
          response_format: {type: 'json_object'},
          messages: [
            {role: 'system', content: OPENAI_VLM_SYSTEM_PROMPT},
            {
              role: 'user',
              content: [
                {type: 'text', text: buildOpenAiUserPrompt(req)},
                {type: 'image_url', image_url: {url: 'data:image/jpeg;base64,' + imageBase64}},
              ],
            },
          ],
        }),
      };
    }
    return {
      targetUrl: this._url,
      body: JSON.stringify({
        version: HTTP_CONTRACT_VERSION,
        camera: req.cameraName,
        width: req.width,
        height: req.height,
        image_jpeg_base64: imageBase64,
        targets: req.masks.map(serializeMaskTarget),
      }),
    };
  }

  /**
   * Sends the detection JSON `POST` request with `AbortSignal.timeout(this._timeoutMs)` and validates the `200 OK`
   * response for either OpenAI-compatible VLM mode or the custom v1 `/detect` contract.
   *
   * @param {MaskLocateRequest} req - Incoming locate request.
   * @param {Buffer} jpegBuf - Encoded clean JPEG frame.
   * @returns {Promise<{
   *   ok: true,
   *   detections: ReadonlyArray<MaskDetection>,
   *   model: string,
   *   droppedCount: number,
   *   rawSnippet: string,
   * } | { ok: false, error: string }>}
   */
  async _postDetectRequest(req, jpegBuf) {
    const fetchImpl = this._fetchFn || globalThis.fetch;
    const {targetUrl, body} = this._buildRequestPayload(req, jpegBuf);

    /** @type {Response} */
    let response;
    try {
      response = await fetchImpl(targetUrl, {
        method: HTTP_METHOD_POST,
        headers: this._buildRequestHeaders(),
        signal: AbortSignal.timeout(this._timeoutMs),
        body,
      });
    } catch (err) {
      const detail = isTimeoutError(err)
        ? 'request timed out after ' + String(this._timeoutMs) + 'ms'
        : formatErrorMessage(err);
      return {ok: false, error: detail};
    }

    if (!response || !response.ok) {
      const status = response ? response.status : 0;
      const snippet = response ? await readHttpErrorSnippet(response) : '';
      return {ok: false, error: 'HTTP ' + String(status) + (snippet ? ': ' + snippet : '')};
    }

    /** @type {unknown} */
    let rawJson;
    try {
      rawJson = await response.json();
    } catch (err) {
      const detail = isTimeoutError(err)
        ? 'request timed out after ' + String(this._timeoutMs) + 'ms'
        : 'malformed JSON response: ' + formatErrorMessage(err);
      return {ok: false, error: detail};
    }

    const parsed = this._model ? parseOpenAiVlmPayload(rawJson, req, this._model) : parseHttpDetectionsPayload(rawJson);
    if (!parsed.ok) {
      return {ok: false, error: 'malformed JSON response: ' + parsed.error};
    }
    return parsed;
  }

  /**
   * Rebases a fallback locator exposing `rebaseReference()` (e.g. `SceneShiftMaskLocator`) onto the latest
   * HTTP-confirmed frame and boxes so subsequent outages track from the post-pan pose instead of stale state.
   *
   * @param {MaskLocateRequest} req - Originating locate request.
   * @param {ReadonlyArray<MaskDetection>} detections - Confirmed HTTP detections.
   */
  _rebaseFallbackReference(req, detections) {
    const fallback = this._fallbackLocator;
    if (!fallback || typeof fallback.rebaseReference !== 'function') {
      return;
    }
    const rebased = buildRebasedLockedBoxes(req, detections);
    if (!rebased.matched) {
      return;
    }
    fallback.rebaseReference(req.cameraName, Object.freeze({...req, lockedBoxes: rebased.lockedBoxes}));
  }

  /**
   * Emits one structured per-probe `[INFO]` accuracy log line on first probe, outcome change, or post-outage recovery,
   * downgrading unchanged steady-state probes to `[DEBUG]` (and logging raw VLM snippets at `[DEBUG]` when dropped or
   * missing any requested mask) so 24/7 cameras avoid log spam while preserving operator auditability.
   *
   * @param {MaskLocateRequest} req - Originating locate request.
   * @param {{
   *   detections: ReadonlyArray<MaskDetection>,
   *   model: string,
   *   droppedCount: number,
   *   rawSnippet: string,
   *   durationMs: number,
   * }} meta - Parsed probe outcome metadata.
   */
  _logProbeOutcome(req, meta) {
    const scope = req.cameraName || LOG_SCOPE_BRIDGE;
    const mode = this._model ? OPENAI_VLM_MODE : V1_HTTP_MODE;
    const summary = formatProbeDetectionsSummary(meta.detections);
    const outcomeKey =
      mode +
      PROBE_OUTCOME_KEY_SEP +
      meta.model +
      PROBE_OUTCOME_KEY_SEP +
      summary +
      PROBE_OUTCOME_KEY_SEP +
      String(meta.droppedCount);
    const unchanged = this._lastProbeOutcomeByScope.get(scope) === outcomeKey;
    this._lastProbeOutcomeByScope.set(scope, outcomeKey);
    const modelSuffix = meta.model ? ', model=' + meta.model : '';
    const droppedSuffix = meta.droppedCount > 0 ? ', dropped=' + String(meta.droppedCount) : '';
    const probeMsg =
      'HTTP mask probe: mode=' +
      mode +
      modelSuffix +
      ', duration=' +
      String(Math.round(meta.durationMs)) +
      'ms, detections=[' +
      summary +
      ']' +
      droppedSuffix;
    if (unchanged) {
      log.debug(scope, probeMsg);
    } else {
      log.info(scope, probeMsg);
    }
    if (meta.rawSnippet && (meta.droppedCount > 0 || meta.detections.length < req.masks.length)) {
      log.debug(scope, 'HTTP mask VLM raw response: ' + meta.rawSnippet);
    }
  }

  /**
   * Clears episode-gated outage state, invalidates cached steady-state probe summaries, and emits one recovery
   * `[INFO]` line when recovering from an outage.
   *
   * @param {MaskLocateRequest} req - Recovered locate request.
   */
  _markRecovered(req) {
    if (!this._inOutage) {
      return;
    }
    this._inOutage = false;
    this._outageLogGate.clearKey(OUTAGE_LOG_KEY);
    this._lastProbeOutcomeByScope.clear();
    const scope = req.cameraName || LOG_SCOPE_BRIDGE;
    log.info(scope, 'HTTP mask detector recovered');
  }

  /**
   * Logs one episode-gated `[WARN]` on outage, then delegates to `fallbackLocator` when configured or holds fail-safe.
   *
   * @param {MaskLocateRequest} req - Incoming locate request.
   * @param {string} detail - Concise failure reason (never containing auth tokens).
   * @param {number} startMs - Monotonic start timestamp.
   * @returns {Promise<MaskLocateResult>}
   */
  async _handleFailure(req, detail, startMs) {
    const scope = req.cameraName || LOG_SCOPE_BRIDGE;
    const actionSuffix = this._fallbackLocator
      ? 'falling back to "' + this._fallbackLocator.name + '"'
      : 'holding existing privacy masks';
    if (this._outageLogGate.acquire(OUTAGE_LOG_KEY)) {
      this._inOutage = true;
      log.warn(scope, 'HTTP mask detector failed (' + detail + '); ' + actionSuffix);
    } else {
      log.debug(scope, 'HTTP mask detector still failing (' + detail + '); ' + actionSuffix);
    }

    if (this._fallbackLocator) {
      return this._invokeFallback(req, detail, startMs);
    }
    return buildErrorLocateResult(this.name, startMs, detail);
  }

  /**
   * Invokes the configured fallback locator safely so unexpected fallback errors still hold existing masks fail-safe.
   *
   * @param {MaskLocateRequest} req - Incoming locate request.
   * @param {string} primaryDetail - Primary HTTP failure description.
   * @param {number} startMs - Monotonic start timestamp.
   * @returns {Promise<MaskLocateResult>}
   */
  async _invokeFallback(req, primaryDetail, startMs) {
    const fallback = this._fallbackLocator;
    if (!fallback) {
      return buildErrorLocateResult(this.name, startMs, primaryDetail);
    }
    try {
      return await fallback.locate(req);
    } catch (err) {
      const scope = req.cameraName || LOG_SCOPE_BRIDGE;
      const fbMsg = formatErrorMessage(err);
      log.warn(scope, 'fallback mask locator "' + fallback.name + '" failed: ' + fbMsg);
      return buildErrorLocateResult(
        this.name,
        startMs,
        primaryDetail + '; fallback "' + fallback.name + '" failed: ' + fbMsg
      );
    }
  }
}

module.exports = {
  HTTP_CONTRACT_VERSION,
  DEFAULT_HTTP_DETECTOR_TIMEOUT_MS,
  HttpMaskLocator,
};
