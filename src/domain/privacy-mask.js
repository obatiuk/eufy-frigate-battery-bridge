// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Privacy-mask tracking domain model: frozen tracker FSM, zero-allocation 48x27 mask-excluded
 * scene-change gate, hold-on-pan & dark-IR miss-threshold grace, max_instances matcher,
 * EMA/deadband box updates, atomic /config/cache box persistence, and pluggable locator interface.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  W,
  H,
  CACHE_DIR,
  MASK_COVERS,
  MASK_DEBUG_OVERLAYS,
  MASK_DETECTORS,
  MASK_IR_MODES,
  MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES,
  CameraConfig,
} = require('../config');
const {log, formatErrorMessage} = require('../logger');
const {
  isMonochromeIrFrame,
  resolveEffectiveMinConfidence,
  matchesShapeConstraints,
  dispatchDetectorGroup,
  formatMaskStartupLogs,
} = require('./privacy-mask-guards');

/** @typedef {import('../config/camera-config').CameraConfig} CameraConfigType */
/** @typedef {import('../config/camera-config').MaskTrackingConfig} MaskTrackingConfig */
/** @typedef {import('../config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('../config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {readonly [number, number, number, number]} NormalizedBox */

/**
 * @typedef {Readonly<{
 *   id?: string,
 *   target?: string,
 *   box: NormalizedBox,
 *   score: number,
 *   detector?: string,
 * }>} MaskDetection
 */

/**
 * @typedef {Readonly<{
 *   cameraName: string,
 *   frame: Uint8Array,
 *   width: number,
 *   height: number,
 *   masks: ReadonlyArray<PrivacyMaskConfig>,
 *   lockedBoxes: ReadonlyMap<string, ReadonlyArray<NormalizedBox>>,
 *   now: number,
 * }>} MaskLocateRequest
 */

/**
 * @typedef {Readonly<{
 *   detector: string,
 *   detections: ReadonlyArray<MaskDetection>,
 *   durationMs: number,
 *   ok: boolean,
 *   error?: string,
 *   topScores?: Readonly<Record<string, number>>,
 *   candidates?: ReadonlyArray<MaskDetection>,
 * }>} MaskLocateResult
 */

/**
 * @typedef {{
 *   readonly name: string,
 *   locate: (req: MaskLocateRequest) => Promise<MaskLocateResult>,
 *   prewarm?: () => void,
 *   reset?: (cameraName?: string) => void,
 *   rebaseReference?: (cameraName: string, req: MaskLocateRequest) => void,
 * }} MaskLocatorBackend
 */

/**
 * @typedef {{
 *   get: (name: string) => MaskLocatorBackend|undefined,
 * }} MaskLocatorLookup
 */

/**
 * @typedef {Readonly<{
 *   detection: MaskDetection,
 *   prevIndex: number,
 * }>} MatchedDetection
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   instanceIndex: number,
 *   frigateKey: string,
 *   target: string,
 *   detector: string,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   frigateMask: 'none'|'motion'|'objects'|'both',
 *   status: string,
 *   box: NormalizedBox,
 *   coverBox: NormalizedBox,
 *   frigateBox: NormalizedBox,
 *   polygon: NormalizedPolygon,
 *   coverPolygon: NormalizedPolygon,
 *   frigatePolygon: NormalizedPolygon,
 *   score: number,
 *   missCount: number,
 *   updatedAt: number,
 * }>} ActivePrivacyMask
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   target: string,
 *   detector: string,
 *   box: NormalizedBox,
 *   polygon: NormalizedPolygon,
 *   score: number,
 *   minConfidence: number,
 * }>} CandidatePrivacyMask
 */

/**
 * @typedef {{
 *   box: NormalizedBox,
 *   coverBox: NormalizedBox,
 *   frigateBox: NormalizedBox,
 *   polygon: NormalizedPolygon,
 *   coverPolygon: NormalizedPolygon,
 *   frigatePolygon: NormalizedPolygon,
 *   score: number,
 *   detector: string,
 *   updatedAt: number,
 * }} TrackedBoxInstance
 */

/**
 * @typedef {{
 *   config: PrivacyMaskConfig,
 *   status: string,
 *   missCount: number,
 *   instances: TrackedBoxInstance[],
 * }} MaskRuntimeRecord
 */

/**
 * @typedef {{
 *   initialized: boolean,
 *   moved: boolean,
 *   changedFraction: number,
 *   changedCells: number,
 *   evaluatedCells: number,
 * }} SceneGateEvaluation
 */

/**
 * @typedef {{
 *   state: string,
 *   moved: boolean,
 *   shouldProbe: boolean,
 *   changedFraction: number,
 * }} FrameEvaluation
 */

/**
 * @typedef {Readonly<{
 *   applied: boolean,
 *   boxesChanged: boolean,
 *   stale: boolean,
 *   error?: string,
 *   topScores?: Readonly<Record<string, number>>,
 * }>} ProbeApplyResult
 */

/**
 * Enumerates the finite states of the privacy-mask scene-tracking state machine.
 *
 * @readonly
 * @enum {string}
 */
const MASK_TRACKER_STATES = Object.freeze({
  STABLE: 'stable',
  MOVING: 'moving',
  SETTLING: 'settling',
  PROBING: 'probing',
});

/**
 * Validated transition map for the privacy-mask scene-tracking finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_MASK_TRACKER_TRANSITIONS = Object.freeze({
  [MASK_TRACKER_STATES.STABLE]: Object.freeze(
    new Set([MASK_TRACKER_STATES.STABLE, MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.MOVING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.SETTLING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.SETTLING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.SETTLING, MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.PROBING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.PROBING, MASK_TRACKER_STATES.STABLE, MASK_TRACKER_STATES.MOVING])
  ),
});

/**
 * Lifecycle status of an individual configured privacy mask entry.
 *
 * @readonly
 * @enum {string}
 */
const MASK_BOX_STATUSES = Object.freeze({
  UNINITIALIZED: 'uninitialized',
  PROVISIONAL: 'provisional',
  LOCKED: 'locked',
  GRACE: 'grace',
  CLEARED: 'cleared',
});

const SCENE_GRID_W = 48;
const SCENE_GRID_H = 27;
const SCENE_GRID_CELLS = SCENE_GRID_W * SCENE_GRID_H;
const GRID_SAMPLES_PER_AXIS = 4;
const HALF_DIVISOR = 2;
const MIN_SCENE_STD = 4;
const NORM_CELL_DELTA_THRESHOLD = 0.65;
const MIN_RAW_LUMA_DELTA = 8;
const SCENE_MOVE_FRACTION_THRESHOLD = 0.25;
const MIN_EVALUATED_CELLS = 16;

const BOX_COORDINATE_COUNT = 4;
const MIN_POLYGON_POINTS = 3;
const POINT_COORDINATE_COUNT = 2;
const MIN_POLYGON_AREA = 1e-6;
const MIN_BOX_EXTENT = 1e-4;
const PERSISTED_POLYGON_BOUNDS_EPS = 1e-3;
const BOX_DEADBAND_EDGE_DELTA = 0.015;
const BOX_DEADBAND_IOU = 0.92;
const BOX_SNAP_EDGE_DELTA = 0.1;
const BOX_EMA_ALPHA = 0.4;
const HINT_REGION_MARGIN = 0.15;

const CACHE_SCHEMA_VERSION = 1;
const CACHE_FILE_SUFFIX = '_privacy_masks.json';
const CACHE_TEMP_INFIX = '.tmp.';
const NAME_SERIAL_SEP = '_';
const FRIGATE_MASK_KEY_PREFIX = 'eufy_bridge_mask_';
const FINGERPRINT_HASH_ALGO = 'sha256';
const FINGERPRINT_HEX_LENGTH = 32;
const JSON_INDENT = 2;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SCORE_LOG_DECIMALS = 2;

/** @type {ReadonlyArray<NormalizedBox>} */
const EMPTY_BOXES = Object.freeze([]);
/** @type {ReadonlyArray<ActivePrivacyMask>} */
const EMPTY_ACTIVE_MASKS = Object.freeze([]);
/** @type {ReadonlyArray<CandidatePrivacyMask>} */
const EMPTY_CANDIDATE_MASKS = Object.freeze([]);
/** @type {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>} */
const EMPTY_HINTS = Object.freeze([]);
/** @type {ReadonlySet<string>} */
const VALID_DEBUG_OVERLAYS = Object.freeze(new Set(Object.values(MASK_DEBUG_OVERLAYS)));

const ignoreFsError = () => {};

/**
 * Formats a millisecond duration cleanly as `Nm` (exact minutes) or `Ns` for diagnostic logs.
 *
 * @param {number} ms - Duration in milliseconds.
 * @returns {string}
 */
function formatProbeInterval(ms) {
  const secs = Math.round(ms / MS_PER_SECOND);
  if (secs >= SECONDS_PER_MINUTE && secs % SECONDS_PER_MINUTE === 0) {
    return String(secs / SECONDS_PER_MINUTE) + 'm';
  }
  return String(secs) + 's';
}

/**
 * Extracts a non-empty error string from a failed locator result.
 *
 * @param {MaskLocateResult|null} result - Locator result.
 * @returns {string}
 */
function extractLocatorError(result) {
  return result && typeof result.error === 'string' ? result.error : '';
}

/**
 * Merges numeric per-target confidence scores into `dest`, keeping the highest finite score per target.
 *
 * @param {Record<string, number>} dest - Mutable target score map.
 * @param {Readonly<Record<string, number>>|undefined} src - Optional incoming scores from one locator group.
 * @returns {boolean} True when at least one finite score was merged.
 */
function mergeTopScores(dest, src) {
  if (!src) {
    return false;
  }
  let merged = false;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (!(k in dest) || v > dest[k]) {
        dest[k] = v;
      }
      merged = true;
    }
  }
  return merged;
}

/**
 * Clamps a numeric coordinate into `[0, 1]`.
 *
 * @param {number} val - Raw coordinate.
 * @returns {number}
 */
function clampUnit(val) {
  return val <= 0 ? 0 : val >= 1 ? 1 : val;
}

/**
 * Returns true when transitioning the privacy-mask tracker from `fromState` to `toState` is permitted by the FSM.
 *
 * @param {string} fromState - Current tracker state.
 * @param {string} toState - Candidate next tracker state.
 * @returns {boolean}
 */
function canTransitionMaskTracker(fromState, toState) {
  const allowed = ALLOWED_MASK_TRACKER_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

/**
 * Validates and clamps a candidate `[x, y, w, h]` box into `[0, 1]`, returning a frozen tuple or `null` if degenerate.
 *
 * @param {unknown} rawBox - Candidate normalized rectangle.
 * @returns {NormalizedBox|null}
 */
function normalizeBox(rawBox) {
  if (!Array.isArray(rawBox) || rawBox.length !== BOX_COORDINATE_COUNT) {
    return null;
  }
  const rx = Number(rawBox[0]);
  const ry = Number(rawBox[1]);
  const rw = Number(rawBox[2]);
  const rh = Number(rawBox[3]);
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) {
    return null;
  }
  const x1 = clampUnit(rx);
  const y1 = clampUnit(ry);
  const w = rx >= 0 && rx + rw <= 1 ? rw : clampUnit(rx + rw) - x1;
  const h = ry >= 0 && ry + rh <= 1 ? rh : clampUnit(ry + rh) - y1;
  return w > MIN_BOX_EXTENT && h > MIN_BOX_EXTENT ? Object.freeze([x1, y1, w, h]) : null;
}

/**
 * Converts a normalized `[x, y, w, h]` rectangle into a frozen 4-corner clockwise polygon.
 *
 * @param {NormalizedBox} box - Normalized bounding box.
 * @returns {NormalizedPolygon}
 */
function boxToPolygon(box) {
  const x1 = box[0];
  const y1 = box[1];
  const x2 = clampUnit(x1 + box[2]);
  const y2 = clampUnit(y1 + box[3]);
  /** @type {Array<readonly [number, number]>} */
  const pts = [Object.freeze([x1, y1]), Object.freeze([x1, y2]), Object.freeze([x2, y2]), Object.freeze([x2, y1])];
  return Object.freeze(pts);
}

/**
 * Computes the unsigned shoelace area of a closed normalized polygon.
 *
 * @param {ReadonlyArray<readonly [number, number]>} points - Polygon vertices.
 * @returns {number}
 */
function computePolygonArea(points) {
  let doubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    const next = points[(i + 1) % points.length];
    doubleArea += curr[0] * next[1] - next[0] * curr[1];
  }
  return Math.abs(doubleArea) / HALF_DIVISOR;
}

/**
 * Validates and clamps a candidate N-point normalized polygon, returning a deeply frozen polygon or `null`.
 *
 * @param {unknown} rawPoly - Candidate polygon array.
 * @returns {NormalizedPolygon|null}
 */
function normalizePolygon(rawPoly) {
  if (!Array.isArray(rawPoly) || rawPoly.length < MIN_POLYGON_POINTS) {
    return null;
  }
  /** @type {Array<readonly [number, number]>} */
  const points = [];
  for (let i = 0; i < rawPoly.length; i++) {
    const pt = rawPoly[i];
    if (!Array.isArray(pt) || pt.length !== POINT_COORDINATE_COUNT) {
      return null;
    }
    const rx = Number(pt[0]);
    const ry = Number(pt[1]);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) {
      return null;
    }
    points.push(Object.freeze([clampUnit(rx), clampUnit(ry)]));
  }
  return computePolygonArea(points) > MIN_POLYGON_AREA ? Object.freeze(points) : null;
}

/**
 * Computes the tight frozen normalized bounding box `[minX, minY, w, h]` enclosing `polygon`.
 *
 * @param {NormalizedPolygon} polygon - Valid normalized polygon.
 * @returns {NormalizedBox}
 */
function computePolygonBounds(polygon) {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < polygon.length; i++) {
    const [px, py] = polygon[i];
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }
  return Object.freeze([minX, minY, Math.max(MIN_BOX_EXTENT, maxX - minX), Math.max(MIN_BOX_EXTENT, maxY - minY)]);
}

/**
 * Translates every vertex of `polygon` by `(dx, dy)` clamped to `[0, 1]`.
 *
 * @param {NormalizedPolygon} polygon - Source polygon.
 * @param {number} dx - Horizontal shift in normalized coordinates.
 * @param {number} dy - Vertical shift in normalized coordinates.
 * @returns {NormalizedPolygon}
 */
function translatePolygon(polygon, dx, dy) {
  if (dx === 0 && dy === 0) {
    return polygon;
  }
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < polygon.length; i++) {
    out.push(Object.freeze([clampUnit(polygon[i][0] + dx), clampUnit(polygon[i][1] + dy)]));
  }
  return Object.freeze(out);
}

/**
 * Affinely projects `sourcePolygon`'s normalized shape coordinates `(relU, relV)` relative to its enclosing
 * bounding box into `targetBox`.
 *
 * @param {NormalizedPolygon} sourcePolygon - Configured polygon template.
 * @param {NormalizedBox} targetBox - Newly detected normalized bounding box.
 * @returns {NormalizedPolygon}
 */
function projectPolygonToBox(sourcePolygon, targetBox) {
  const [bx, by, bw, bh] = computePolygonBounds(sourcePolygon);
  const [nx, ny, nw, nh] = targetBox;
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < sourcePolygon.length; i++) {
    const relU = (sourcePolygon[i][0] - bx) / bw;
    const relV = (sourcePolygon[i][1] - by) / bh;
    out.push(Object.freeze([clampUnit(nx + relU * nw), clampUnit(ny + relV * nh)]));
  }
  return Object.freeze(out);
}

/**
 * Expands `polygon` outward from its bounding-box center by `padFraction` and shifts lower-half vertices
 * downward by `extraBottomPad * bh` (preserving exact rectangle parity with `expandNormalizedBox`).
 *
 * @param {NormalizedPolygon} polygon - Base normalized polygon.
 * @param {number} padFraction - Outward proportional padding (`0..0.5`).
 * @param {number} extraBottomPad - Additional downward padding for Frigate `objects` masks (`0..0.5`).
 * @returns {NormalizedPolygon}
 */
function expandPolygon(polygon, padFraction, extraBottomPad) {
  if (padFraction <= 0 && extraBottomPad <= 0) {
    return polygon;
  }
  const bounds = computePolygonBounds(polygon);
  const cx = bounds[0] + bounds[2] / HALF_DIVISOR;
  const cy = bounds[1] + bounds[3] / HALF_DIVISOR;
  const scale = 1 + HALF_DIVISOR * padFraction;
  const bottomShift = bounds[3] * extraBottomPad;
  /** @type {Array<readonly [number, number]>} */
  const out = [];
  for (let i = 0; i < polygon.length; i++) {
    const px = polygon[i][0];
    const py = polygon[i][1];
    const nx = clampUnit(cx + (px - cx) * scale);
    const ny = clampUnit(cy + (py - cy) * scale + (py > cy ? bottomShift : 0));
    out.push(Object.freeze([nx, ny]));
  }
  return Object.freeze(out);
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two normalized boxes `[x, y, w, h]`.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeBoxIoU(boxA, boxB) {
  const ix1 = Math.max(boxA[0], boxB[0]);
  const iy1 = Math.max(boxA[1], boxB[1]);
  const ix2 = Math.min(boxA[0] + boxA[2], boxB[0] + boxB[2]);
  const iy2 = Math.min(boxA[1] + boxA[3], boxB[1] + boxB[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) {
    return 0;
  }
  const union = boxA[2] * boxA[3] + boxB[2] * boxB[3] - inter;
  return union > 0 ? clampUnit(inter / union) : 0;
}

/**
 * Computes the maximum absolute edge delta across left, top, right, and bottom normalized edges.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeMaxEdgeDelta(boxA, boxB) {
  const dLeft = Math.abs(boxA[0] - boxB[0]);
  const dTop = Math.abs(boxA[1] - boxB[1]);
  const dRight = Math.abs(boxA[0] + boxA[2] - (boxB[0] + boxB[2]));
  const dBottom = Math.abs(boxA[1] + boxA[3] - (boxB[1] + boxB[3]));
  return Math.max(dLeft, dTop, dRight, dBottom);
}

/**
 * Computes squared Euclidean distance between the centers of two normalized boxes.
 *
 * @param {NormalizedBox} boxA - First normalized rectangle.
 * @param {NormalizedBox} boxB - Second normalized rectangle.
 * @returns {number}
 */
function computeCenterDistSq(boxA, boxB) {
  const dx = boxA[0] + boxA[2] / HALF_DIVISOR - (boxB[0] + boxB[2] / HALF_DIVISOR);
  const dy = boxA[1] + boxA[3] / HALF_DIVISOR - (boxB[1] + boxB[3] / HALF_DIVISOR);
  return dx * dx + dy * dy;
}

/**
 * Expands a normalized box proportionally by `padFraction` on all sides plus `extraBottomPad` downward.
 *
 * @param {NormalizedBox} box - Base normalized box.
 * @param {number} padFraction - Relative padding fraction (`0..0.5`).
 * @param {number} extraBottomPad - Additional bottom margin fraction (`0..0.5`).
 * @returns {NormalizedBox}
 */
function expandNormalizedBox(box, padFraction, extraBottomPad) {
  if (padFraction <= 0 && extraBottomPad <= 0) {
    return box;
  }
  const padX = box[2] * padFraction;
  const padY = box[3] * padFraction;
  const x1 = clampUnit(box[0] - padX);
  const y1 = clampUnit(box[1] - padY);
  const x2 = clampUnit(box[0] + box[2] + padX);
  const y2 = clampUnit(box[1] + box[3] + padY + box[3] * extraBottomPad);
  return Object.freeze([x1, y1, Math.max(MIN_BOX_EXTENT, x2 - x1), Math.max(MIN_BOX_EXTENT, y2 - y1)]);
}

/**
 * Blends two normalized boxes via exponential moving average (`prev * (1 - alpha) + next * alpha`).
 *
 * @param {NormalizedBox} prevBox - Previously tracked box.
 * @param {NormalizedBox} nextBox - Newly detected box.
 * @param {number} alpha - Blend weight for `nextBox` in `(0, 1]`.
 * @returns {NormalizedBox}
 */
function blendBoxEma(prevBox, nextBox, alpha) {
  const keep = 1 - alpha;
  const x = clampUnit(prevBox[0] * keep + nextBox[0] * alpha);
  const y = clampUnit(prevBox[1] * keep + nextBox[1] * alpha);
  const x2 = clampUnit((prevBox[0] + prevBox[2]) * keep + (nextBox[0] + nextBox[2]) * alpha);
  const y2 = clampUnit((prevBox[1] + prevBox[3]) * keep + (nextBox[1] + nextBox[3]) * alpha);
  return Object.freeze([x, y, Math.max(MIN_BOX_EXTENT, x2 - x), Math.max(MIN_BOX_EXTENT, y2 - y)]);
}

/**
 * Formats the bridge-owned Frigate mask config key for a mask entry (`eufy_bridge_mask_<id>` for single
 * instance or index 0, and `eufy_bridge_mask_<id>_2`, `_3`, ... for additional multi-instance matches).
 *
 * @param {string} maskId - Configured `privacy_masks[].id`.
 * @param {number} [instanceIndex=0] - Zero-based instance index.
 * @returns {string}
 */
function formatFrigateMaskKey(maskId, instanceIndex = 0) {
  const base = FRIGATE_MASK_KEY_PREFIX + maskId;
  return instanceIndex <= 0 ? base : base + NAME_SERIAL_SEP + String(instanceIndex + 1);
}

/**
 * Computes a deterministic SHA-256 fingerprint over a camera's privacy mask tracking identities
 * (`id`, `target`, `detector`, `approxBox`, `searchScope`, `maxInstances`) to key persisted cache files.
 *
 * @param {ReadonlyArray<PrivacyMaskConfig>} privacyMasks - Resolved privacy mask entries.
 * @returns {string}
 */
function computeMaskConfigFingerprint(privacyMasks) {
  const canonical = privacyMasks.map((mask) => ({
    id: mask.id,
    target: mask.target,
    detector: mask.detector,
    approxBox: mask.approxBox,
    polygon: mask.polygon ?? null,
    searchScope: mask.searchScope,
    maxInstances: mask.maxInstances,
  }));
  return crypto
    .createHash(FINGERPRINT_HASH_ALGO)
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, FINGERPRINT_HEX_LENGTH);
}

/**
 * Returns true when `box` center falls inside `approxBox` expanded by `HINT_REGION_MARGIN`.
 *
 * @param {NormalizedBox} box - Candidate detection box.
 * @param {NormalizedBox} approxBox - Configured hint box.
 * @returns {boolean}
 */
function isInsideHintRegion(box, approxBox) {
  const cx = box[0] + box[2] / HALF_DIVISOR;
  const cy = box[1] + box[3] / HALF_DIVISOR;
  const minX = clampUnit(approxBox[0] - HINT_REGION_MARGIN);
  const minY = clampUnit(approxBox[1] - HINT_REGION_MARGIN);
  const maxX = clampUnit(approxBox[0] + approxBox[2] + HINT_REGION_MARGIN);
  const maxY = clampUnit(approxBox[1] + approxBox[3] + HINT_REGION_MARGIN);
  return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
}

/**
 * Picks the highest-scoring sub-threshold candidate for an unmatched mask record, projecting its configured
 * polygon shape when present (or 4-corner rectangle otherwise).
 *
 * @param {MaskRuntimeRecord} rec - Unmatched runtime mask record.
 * @param {ReadonlyArray<MaskDetection>|undefined} candidates - Sub-threshold locator candidates.
 * @param {{ width: number, height: number, minConfidence?: number }} [opts] - Frame dimensions and effective threshold.
 * @returns {CandidatePrivacyMask|null}
 */
function pickCandidateForMask(rec, candidates, opts = {width: W, height: H}) {
  if (!candidates || candidates.length === 0) {
    return null;
  }
  const maskCfg = rec.config;
  const effMin = typeof opts.minConfidence === 'number' ? opts.minConfidence : maskCfg.minConfidence;
  /** @type {MaskDetection|null} */
  let best = null;
  /** @type {NormalizedBox|null} */
  let bestBox = null;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!cand || typeof cand.score !== 'number' || cand.score >= effMin) {
      continue;
    }
    const detTarget = String(cand.target || '')
      .trim()
      .toLowerCase();
    if (!detTarget || detTarget !== maskCfg.target) {
      continue;
    }
    const normBox = normalizeBox(cand.box);
    if (!normBox || !matchesShapeConstraints(normBox, maskCfg, opts)) {
      continue;
    }
    if (
      maskCfg.searchScope === MASK_SEARCH_SCOPES.HINT_REGION &&
      maskCfg.approxBox &&
      !isInsideHintRegion(normBox, maskCfg.approxBox)
    ) {
      continue;
    }
    if (!best || cand.score > best.score) {
      best = cand;
      bestBox = normBox;
    }
  }
  if (!best || !bestBox) {
    return null;
  }
  const polygon = maskCfg.polygon ? projectPolygonToBox(maskCfg.polygon, bestBox) : boxToPolygon(bestBox);
  return Object.freeze({
    id: maskCfg.id,
    target: maskCfg.target,
    detector: best.detector || maskCfg.detector,
    box: bestBox,
    polygon,
    score: best.score,
    minConfidence: effMin,
  });
}

/**
 * Returns true when `det` qualifies for `maskConfig` by ID/target, confidence threshold, geometry, and search scope.
 *
 * @param {MaskDetection} det - Candidate detection.
 * @param {PrivacyMaskConfig} maskConfig - Configured mask entry.
 * @param {{ width?: number, height?: number, minConfidence?: number }} [opts] - Optional frame dims & threshold.
 * @returns {boolean}
 */
function matchesMaskCriteria(det, maskConfig, opts = {}) {
  if (!det || typeof det.score !== 'number' || !Number.isFinite(det.score)) {
    return false;
  }
  const isAnchorDet = det.detector === MASK_DETECTORS.STATIC || det.detector === MASK_DETECTORS.SCENE_SHIFT;
  if (isAnchorDet) {
    if (det.score <= 0) {
      return false;
    }
  } else {
    const effMin = typeof opts.minConfidence === 'number' ? opts.minConfidence : maskConfig.minConfidence;
    if (det.score < effMin) {
      return false;
    }
  }
  const normalized = normalizeBox(det.box);
  if (!normalized) {
    return false;
  }
  if (det.id) {
    if (det.id !== maskConfig.id) {
      return false;
    }
  } else {
    const detTarget = String(det.target || '')
      .trim()
      .toLowerCase();
    if (!detTarget || detTarget !== maskConfig.target) {
      return false;
    }
  }
  if (
    !isAnchorDet &&
    !matchesShapeConstraints(normalized, maskConfig, {width: opts.width || W, height: opts.height || H})
  ) {
    return false;
  }
  return maskConfig.searchScope === MASK_SEARCH_SCOPES.HINT_REGION && maskConfig.approxBox
    ? isInsideHintRegion(normalized, maskConfig.approxBox)
    : true;
}

/**
 * Returns true when a configured mask participates in `scene_shift` background registration.
 *
 * @param {PrivacyMaskConfig} mask - Privacy mask configuration entry.
 * @param {boolean} irUsesShift - Whether camera `ir_mode` routes `onnx` masks to `scene_shift`.
 * @returns {boolean}
 */
function isShiftCapableMask(mask, irUsesShift) {
  return (
    mask.detector === MASK_DETECTORS.SCENE_SHIFT ||
    mask.detector === MASK_DETECTORS.HYBRID ||
    (irUsesShift && mask.detector === MASK_DETECTORS.ONNX)
  );
}

/**
 * Returns true when a configured mask requires periodic/motion-triggered probing (non-`static`).
 *
 * @param {PrivacyMaskConfig} mask - Privacy mask configuration entry.
 * @returns {boolean}
 */
function isDynamicMask(mask) {
  return mask.detector !== MASK_DETECTORS.STATIC;
}

/**
 * Returns true when a mask's Frigate sync includes `objects` (and thus applies `frigateBottomPad`).
 *
 * @param {PrivacyMaskConfig} mask - Privacy mask configuration entry.
 * @returns {boolean}
 */
function usesFrigateObjectPad(mask) {
  return mask.frigateMask === MASK_FRIGATE_MODES.OBJECTS || mask.frigateMask === MASK_FRIGATE_MODES.BOTH;
}

/**
 * Compares candidate-to-previous-box pairs by squared center distance ascending, breaking ties by score descending.
 *
 * @param {{ distSq: number, score: number }} a - First pair.
 * @param {{ distSq: number, score: number }} b - Second pair.
 * @returns {number}
 */
function comparePairsByDistance(a, b) {
  return a.distSq !== b.distSq ? a.distSq - b.distSq : b.score - a.score;
}

/**
 * Matches qualifying detections for `maskConfig` respecting `maxInstances` (`0` = all, `1` = single best, `N` = up to
 * `N`) in strict priority order: nearest previously locked box -> nearest `approx_box` -> highest confidence score.
 *
 * @param {PrivacyMaskConfig} maskConfig - Configured privacy mask entry.
 * @param {ReadonlyArray<MaskDetection>} detections - Raw detections returned by a locator.
 * @param {ReadonlyArray<NormalizedBox>} [prevBoxes=EMPTY_BOXES] - Previously locked boxes for this mask.
 * @returns {ReadonlyArray<MatchedDetection>}
 */
function matchDetectionsForMask(maskConfig, detections, prevBoxes = EMPTY_BOXES) {
  /** @type {MaskDetection[]} */
  const eligible = [];
  for (const det of detections) {
    if (matchesMaskCriteria(det, maskConfig)) {
      const box = normalizeBox(det.box);
      if (box) {
        eligible.push(Object.freeze({...det, box}));
      }
    }
  }
  if (eligible.length === 0) {
    return Object.freeze([]);
  }
  const limit = maskConfig.maxInstances === 0 ? eligible.length : Math.min(maskConfig.maxInstances, eligible.length);
  /** @type {MatchedDetection[]} */
  const selected = [];
  const usedDetIdx = new Set();
  const usedPrevIdx = new Set();

  // Priority 1: greedy 1-to-1 nearest locked box assignment
  if (prevBoxes.length > 0) {
    /** @type {Array<{ detIdx: number, prevIdx: number, distSq: number, score: number }>} */
    const pairs = [];
    for (let d = 0; d < eligible.length; d++) {
      for (let p = 0; p < prevBoxes.length; p++) {
        pairs.push({
          detIdx: d,
          prevIdx: p,
          distSq: computeCenterDistSq(eligible[d].box, prevBoxes[p]),
          score: eligible[d].score,
        });
      }
    }
    pairs.sort(comparePairsByDistance);
    for (const pair of pairs) {
      if (selected.length >= limit) {
        break;
      }
      if (usedDetIdx.has(pair.detIdx) || usedPrevIdx.has(pair.prevIdx)) {
        continue;
      }
      usedDetIdx.add(pair.detIdx);
      usedPrevIdx.add(pair.prevIdx);
      selected.push(Object.freeze({detection: eligible[pair.detIdx], prevIndex: pair.prevIdx}));
    }
  }

  // Priority 2 (nearest approx_box) or Priority 3 (highest score) for remaining slots
  if (selected.length < limit) {
    /** @type {Array<{ detIdx: number, distSq: number, score: number }>} */
    const remaining = [];
    for (let d = 0; d < eligible.length; d++) {
      if (usedDetIdx.has(d)) {
        continue;
      }
      const distSq = maskConfig.approxBox ? computeCenterDistSq(eligible[d].box, maskConfig.approxBox) : 0;
      remaining.push({detIdx: d, distSq, score: eligible[d].score});
    }
    remaining.sort(comparePairsByDistance);
    for (const item of remaining) {
      if (selected.length >= limit) {
        break;
      }
      selected.push(Object.freeze({detection: eligible[item.detIdx], prevIndex: -1}));
    }
  }
  return Object.freeze(selected);
}

/**
 * Computes mean and standard deviation over unmasked cells of `grid` without heap allocations.
 *
 * @param {Uint8Array} grid - 48x27 cell luma array.
 * @param {Uint8Array} excludedMask - 48x27 binary mask (`1` = excluded).
 * @param {{ mean: number, std: number, count: number }} out - Reusable output record.
 */
function computeUnmaskedGridStats(grid, excludedMask, out) {
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < SCENE_GRID_CELLS; i++) {
    if (excludedMask[i] !== 0) {
      continue;
    }
    const v = grid[i];
    sum += v;
    sumSq += v * v;
    count += 1;
  }
  if (count === 0) {
    out.mean = 0;
    out.std = 0;
    out.count = 0;
    return;
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  out.mean = mean;
  out.std = Math.sqrt(variance);
  out.count = count;
}

/**
 * Resolves the deterministic mask cache filename for a camera (`<name>_privacy_masks.json` or
 * `<name>_<serial>_privacy_masks.json`).
 *
 * @param {unknown} camConfig - Camera or CameraConfig object.
 * @returns {string}
 */
function resolveMaskCacheFileName(camConfig) {
  const {name, serial} = CameraConfig.normalizeIdentity(camConfig);
  const stem = serial && serial !== name ? name + NAME_SERIAL_SEP + serial : name || serial;
  return stem + CACHE_FILE_SUFFIX;
}

/**
 * Extracts frozen configured `approx_box` / `polygon` hint descriptors once at tracker initialization.
 *
 * @param {ReadonlyArray<PrivacyMaskConfig>} masks - Configured privacy masks.
 * @returns {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>}
 */
function buildConfiguredHints(masks) {
  /** @type {Array<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>} */
  const hints = [];
  for (let i = 0; i < masks.length; i++) {
    const mask = masks[i];
    if (mask.approxBox) {
      hints.push(Object.freeze({id: mask.id, approxBox: mask.approxBox, polygon: mask.polygon ?? null}));
    }
  }
  return hints.length > 0 ? Object.freeze(hints) : EMPTY_HINTS;
}

/**
 * Resolves the base tracked polygon for a mask instance from persisted geometry, static config,
 * scene-shift translation, ONNX affine shape projection, or default 4-corner box fallback.
 *
 * @param {PrivacyMaskConfig} maskConfig - Configured mask entry.
 * @param {NormalizedBox} box - Raw or smoothed normalized bounding box.
 * @param {{
 *   detector: string,
 *   persistedPolygon?: NormalizedPolygon|null,
 *   prevInstance?: TrackedBoxInstance|null,
 * }} meta - Detector, optional persisted shape, and optional prior locked instance.
 * @returns {NormalizedPolygon}
 */
function resolveTrackedPolygon(maskConfig, box, meta) {
  if (
    meta.persistedPolygon &&
    (!maskConfig.polygon ||
      computeMaxEdgeDelta(computePolygonBounds(meta.persistedPolygon), box) < PERSISTED_POLYGON_BOUNDS_EPS)
  ) {
    return meta.persistedPolygon;
  }
  if (!maskConfig.polygon) {
    return boxToPolygon(box);
  }
  if (meta.detector === MASK_DETECTORS.STATIC) {
    return maskConfig.polygon;
  }
  if (meta.detector === MASK_DETECTORS.SCENE_SHIFT) {
    const refPoly = meta.prevInstance ? meta.prevInstance.polygon : maskConfig.polygon;
    const refBox = meta.prevInstance ? meta.prevInstance.box : computePolygonBounds(maskConfig.polygon);
    const sameSize = Math.abs(box[2] - refBox[2]) < MIN_BOX_EXTENT && Math.abs(box[3] - refBox[3]) < MIN_BOX_EXTENT;
    return sameSize
      ? translatePolygon(refPoly, box[0] - refBox[0], box[1] - refBox[1])
      : projectPolygonToBox(refPoly, box);
  }
  return projectPolygonToBox(maskConfig.polygon, box);
}

/**
 * Builds a tracked instance value with precomputed `coverBox`, `frigateBox`, `polygon`, `coverPolygon`,
 * and `frigatePolygon`.
 *
 * @param {PrivacyMaskConfig} maskConfig - Configured mask entry.
 * @param {NormalizedBox} box - Raw or smoothed normalized box.
 * @param {{
 *   score: number,
 *   detector: string,
 *   updatedAt: number,
 *   persistedPolygon?: NormalizedPolygon|null,
 *   prevInstance?: TrackedBoxInstance|null,
 * }} meta - Detection metadata.
 * @returns {TrackedBoxInstance}
 */
function buildTrackedInstance(maskConfig, box, meta) {
  const pad = maskConfig.detector === MASK_DETECTORS.STATIC ? 0 : maskConfig.padding;
  const extraBottom = usesFrigateObjectPad(maskConfig) ? maskConfig.frigateBottomPad : 0;
  const polygon = resolveTrackedPolygon(maskConfig, box, meta);
  const hasCustomPolygon = Boolean(maskConfig.polygon || meta.persistedPolygon);
  const coverPolygon = hasCustomPolygon
    ? expandPolygon(polygon, pad, 0)
    : boxToPolygon(expandNormalizedBox(box, pad, 0));
  const frigatePolygon = hasCustomPolygon
    ? expandPolygon(polygon, pad, extraBottom)
    : boxToPolygon(expandNormalizedBox(box, pad, extraBottom));
  const coverBox = hasCustomPolygon ? computePolygonBounds(coverPolygon) : expandNormalizedBox(box, pad, 0);
  const frigateBox = hasCustomPolygon
    ? computePolygonBounds(frigatePolygon)
    : expandNormalizedBox(box, pad, extraBottom);
  return {
    box,
    coverBox,
    frigateBox,
    polygon,
    coverPolygon,
    frigatePolygon,
    score: meta.score,
    detector: meta.detector,
    updatedAt: meta.updatedAt,
  };
}

/**
 * Pre-allocated `48x27` mask-excluded scene-change gate operating directly on raw `YUV420p` luma planes
 * with zero per-frame heap allocations.
 */
class SceneChangeGate {
  /**
   * @param {number} [width=W] - Frame width in pixels.
   * @param {number} [height=H] - Frame height in pixels.
   */
  constructor(width = W, height = H) {
    /** @type {number} */
    this._width = width > 0 ? width : W;
    /** @type {number} */
    this._height = height > 0 ? height : H;
    /** @type {Uint8Array} */
    this._currLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._prevLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._lockRefLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._excludedMask = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._changedTiles = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {boolean} */
    this._hasBaseline = false;
    /** @type {boolean} */
    this._hasLockRef = false;
    /** @type {{ mean: number, std: number, count: number }} */
    this._statsCurr = {mean: 0, std: 0, count: 0};
    /** @type {{ mean: number, std: number, count: number }} */
    this._statsRef = {mean: 0, std: 0, count: 0};
    /** @type {SceneGateEvaluation} */
    this._evalResult = {
      initialized: false,
      moved: false,
      changedFraction: 0,
      changedCells: 0,
      evaluatedCells: 0,
    };
  }

  /**
   * Returns true when a locked reference grid has been captured for pose-change confirmation.
   *
   * @returns {boolean}
   */
  hasLockReference() {
    return this._hasLockRef;
  }

  /**
   * Returns true when the most recently sampled frame exhibits a confirmed structural scene pose change
   * compared to the locked reference grid (immune to uniform dark-IR dimming and pitch-black frames).
   *
   * @param {ReadonlyArray<NormalizedBox>} [excludeBoxes=EMPTY_BOXES] - Active masked rectangles to exclude.
   * @returns {boolean}
   */
  hasConfirmedPoseChange(excludeBoxes = EMPTY_BOXES) {
    if (!this._hasBaseline || !this._hasLockRef) {
      return false;
    }
    this._markExcludedCells(excludeBoxes);
    computeUnmaskedGridStats(this._currLuma, this._excludedMask, this._statsCurr);
    computeUnmaskedGridStats(this._lockRefLuma, this._excludedMask, this._statsRef);
    if (
      this._statsCurr.count < MIN_EVALUATED_CELLS ||
      this._statsCurr.std < MIN_SCENE_STD ||
      this._statsRef.std < MIN_SCENE_STD
    ) {
      return false;
    }
    const changed = this._countChangedCells(this._lockRefLuma, false);
    return changed / this._statsCurr.count >= SCENE_MOVE_FRACTION_THRESHOLD;
  }

  /**
   * Returns the pre-allocated `48x27` (`1296`-byte) changed-tile bitmap updated by `evaluate()`.
   *
   * @returns {Uint8Array}
   */
  getChangedTiles() {
    return this._changedTiles;
  }

  /**
   * Snapshots the latest sampled `48x27` luma grid as the locked background pose reference.
   */
  captureLockReference() {
    if (!this._hasBaseline) {
      return;
    }
    this._lockRefLuma.set(this._currLuma);
    this._hasLockRef = true;
  }

  /**
   * Samples a raw `YUV420p` frame into the pre-allocated `48x27` grid and evaluates unmasked camera motion
   * without allocating heap objects.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer (first `width * height` bytes are luma `Y`).
   * @param {ReadonlyArray<NormalizedBox>} [excludeBoxes=EMPTY_BOXES] - Active masked boxes excluded from diff.
   * @returns {SceneGateEvaluation}
   */
  evaluate(yuvFrame, excludeBoxes = EMPTY_BOXES) {
    const minBytes = this._width * this._height;
    if (!yuvFrame || yuvFrame.length < minBytes) {
      return Object.assign(this._evalResult, {
        initialized: this._hasBaseline,
        moved: false,
        changedFraction: 0,
        changedCells: 0,
        evaluatedCells: 0,
      });
    }

    this._sampleLumaGrid(yuvFrame);
    if (!this._hasBaseline) {
      this._prevLuma.set(this._currLuma);
      this._changedTiles.fill(0);
      this._hasBaseline = true;
      return Object.assign(this._evalResult, {
        initialized: true,
        moved: false,
        changedFraction: 0,
        changedCells: 0,
        evaluatedCells: SCENE_GRID_CELLS,
      });
    }

    this._markExcludedCells(excludeBoxes);
    computeUnmaskedGridStats(this._currLuma, this._excludedMask, this._statsCurr);
    computeUnmaskedGridStats(this._prevLuma, this._excludedMask, this._statsRef);
    const evaluatedCells = this._statsCurr.count;
    const changedCells =
      evaluatedCells >= MIN_EVALUATED_CELLS && this._statsCurr.std >= MIN_SCENE_STD
        ? this._countChangedCells(this._prevLuma, true)
        : 0;
    if (changedCells === 0) {
      this._changedTiles.fill(0);
    }
    const changedFraction = evaluatedCells > 0 ? changedCells / evaluatedCells : 0;
    this._prevLuma.set(this._currLuma);

    this._evalResult.initialized = true;
    this._evalResult.moved = changedFraction >= SCENE_MOVE_FRACTION_THRESHOLD;
    this._evalResult.changedFraction = changedFraction;
    this._evalResult.changedCells = changedCells;
    this._evalResult.evaluatedCells = evaluatedCells;
    return this._evalResult;
  }

  /**
   * Downsamples the `Y` luma plane into `this._currLuma` (`48x27`) using a fixed `4x4` point grid per cell.
   *
   * @param {Uint8Array} yuvFrame - Raw YUV420p buffer.
   */
  _sampleLumaGrid(yuvFrame) {
    const w = this._width;
    const h = this._height;
    let idx = 0;
    for (let gy = 0; gy < SCENE_GRID_H; gy++) {
      const y0 = Math.floor((gy * h) / SCENE_GRID_H);
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / SCENE_GRID_H));
      const cellH = y1 - y0;
      for (let gx = 0; gx < SCENE_GRID_W; gx++) {
        const x0 = Math.floor((gx * w) / SCENE_GRID_W);
        const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / SCENE_GRID_W));
        const cellW = x1 - x0;
        let sum = 0;
        let samples = 0;
        for (let sy = 0; sy < GRID_SAMPLES_PER_AXIS; sy++) {
          const py = y0 + Math.floor(((sy * HALF_DIVISOR + 1) * cellH) / (GRID_SAMPLES_PER_AXIS * HALF_DIVISOR));
          const rowOff = py * w;
          for (let sx = 0; sx < GRID_SAMPLES_PER_AXIS; sx++) {
            const px = x0 + Math.floor(((sx * HALF_DIVISOR + 1) * cellW) / (GRID_SAMPLES_PER_AXIS * HALF_DIVISOR));
            sum += yuvFrame[rowOff + px];
            samples += 1;
          }
        }
        this._currLuma[idx] = Math.round(sum / samples);
        idx += 1;
      }
    }
  }

  /**
   * Marks cells overlapping any active masked box in `this._excludedMask`.
   *
   * @param {ReadonlyArray<NormalizedBox>} excludeBoxes - Normalized boxes to exclude.
   */
  _markExcludedCells(excludeBoxes) {
    this._excludedMask.fill(0);
    for (let b = 0; b < excludeBoxes.length; b++) {
      const box = excludeBoxes[b];
      const gx0 = Math.max(0, Math.floor(box[0] * SCENE_GRID_W));
      const gy0 = Math.max(0, Math.floor(box[1] * SCENE_GRID_H));
      const gx1 = Math.min(SCENE_GRID_W, Math.ceil((box[0] + box[2]) * SCENE_GRID_W));
      const gy1 = Math.min(SCENE_GRID_H, Math.ceil((box[1] + box[3]) * SCENE_GRID_H));
      for (let gy = gy0; gy < gy1; gy++) {
        const row = gy * SCENE_GRID_W;
        for (let gx = gx0; gx < gx1; gx++) {
          this._excludedMask[row + gx] = 1;
        }
      }
    }
  }

  /**
   * Counts unmasked cells where gain/offset-normalized structure shifted beyond threshold compared to `refGrid`.
   *
   * @param {Uint8Array} refGrid - Reference `48x27` luma grid (`_prevLuma` or `_lockRefLuma`).
   * @param {boolean} writeTiles - Whether to record per-cell change flags into `this._changedTiles`.
   * @returns {number}
   */
  _countChangedCells(refGrid, writeTiles) {
    const meanCurr = this._statsCurr.mean;
    const scaleCurr = Math.max(this._statsCurr.std, MIN_SCENE_STD);
    const meanRef = this._statsRef.mean;
    const scaleRef = Math.max(this._statsRef.std, MIN_SCENE_STD);
    let changed = 0;

    for (let i = 0; i < SCENE_GRID_CELLS; i++) {
      if (this._excludedMask[i] !== 0) {
        if (writeTiles) {
          this._changedTiles[i] = 0;
        }
        continue;
      }
      const c = this._currLuma[i];
      const r = refGrid[i];
      const normDiff = Math.abs((c - meanCurr) / scaleCurr - (r - meanRef) / scaleRef);
      const rawDiff = Math.abs(c - r);
      const isChanged = normDiff >= NORM_CELL_DELTA_THRESHOLD && rawDiff >= MIN_RAW_LUMA_DELTA;
      if (isChanged) {
        changed += 1;
      }
      if (writeTiles) {
        this._changedTiles[i] = isChanged ? 1 : 0;
      }
    }
    return changed;
  }
}

/**
 * Per-camera privacy-mask tracking domain model coordinating the scene-change gate, hold-on-pan FSM,
 * dark-IR grace, multi-instance matcher, EMA/deadband smoothing, atomic disk persistence, and pluggable locators.
 */
class PrivacyMaskTracker {
  /**
   * @param {CameraConfigType} camConfig - Frozen resolved camera configuration.
   * @param {{
   *   locators?: MaskLocatorLookup|Readonly<Record<string, MaskLocatorBackend>>|null,
   *   cacheDir?: string,
   *   width?: number,
   *   height?: number,
   * }} [opts={}] - Optional locator registry, cache directory override, and frame dimensions.
   */
  constructor(camConfig, opts = {}) {
    /** @type {CameraConfigType} */
    this._camConfig = camConfig;
    /** @type {string} */
    this._cameraName = camConfig.getName();
    /** @type {MaskTrackingConfig} */
    this._tracking = camConfig.getMaskTracking();
    /** @type {ReadonlyArray<PrivacyMaskConfig>} */
    this._masks = camConfig.getPrivacyMasks();
    /** @type {number} */
    this._width = opts.width && opts.width > 0 ? opts.width : W;
    /** @type {number} */
    this._height = opts.height && opts.height > 0 ? opts.height : H;
    /** @type {string} */
    this._cacheDir = opts.cacheDir !== undefined ? String(opts.cacheDir) : CACHE_DIR;
    /** @type {MaskLocatorLookup|Readonly<Record<string, MaskLocatorBackend>>|null} */
    this._locators = opts.locators || null;
    /** @type {string} */
    this._fingerprint = computeMaskConfigFingerprint(this._masks);
    /** @type {string} */
    this._state = MASK_TRACKER_STATES.STABLE;
    /** @type {number} */
    this._stateChangedAt = 0;
    /** @type {number} */
    this._settlingSince = 0;
    /** @type {number} */
    this._lastProbeAt = 0;
    /** @type {number} */
    this._probeEpoch = 0;
    /** @type {boolean} */
    this._bgProbingLogged = false;
    /** @type {boolean} */
    this._steadyProbeSilent = false;
    /** @type {number} */
    this._restoredCount = 0;
    /** @type {number} */
    this._saveSeq = 0;
    /** @type {Promise<void>|null} */
    this._pendingSave = null;
    /** @type {'off'|'outline'|'grid'|'full'|null} */
    this._debugOverlayOverride = null;
    /** @type {number} */
    this._debugOverlayExpiresAt = 0;
    /** @type {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>} */
    this._configuredHints = buildConfiguredHints(this._masks);
    /** @type {ReadonlyArray<ActivePrivacyMask>} */
    this._activeMasksCache = EMPTY_ACTIVE_MASKS;
    /** @type {ReadonlyArray<CandidatePrivacyMask>} */
    this._candidatesCache = EMPTY_CANDIDATE_MASKS;
    /** @type {boolean} */
    this._hasActiveCovers = false;
    /** @type {SceneChangeGate} */
    this._gate = new SceneChangeGate(this._width, this._height);
    /** @type {NormalizedBox[]} */
    this._activeBoxScratch = [];
    /** @type {FrameEvaluation} */
    this._evalOutput = {
      state: MASK_TRACKER_STATES.STABLE,
      moved: false,
      shouldProbe: false,
      changedFraction: 0,
    };
    /** @type {MaskRuntimeRecord[]} */
    this._records = this._masks.map((mask) => this._createInitialRecord(mask));
    this._rebuildActiveMasksCache();
  }

  /**
   * Returns true when any configured mask uses a dynamic (non-`static`) detector.
   *
   * @returns {boolean}
   */
  hasDynamicMasks() {
    return this._masks.some(isDynamicMask);
  }

  /**
   * Returns true when at least one currently active mask has a visible in-stream cover (`black`/`frost`/`pixelate`).
   *
   * @returns {boolean}
   */
  hasActiveCovers() {
    return this._hasActiveCovers;
  }

  /**
   * Returns true when the effective in-feed debug overlay mode is active (non-`off`) at `now`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActiveDebugOverlay(now = Date.now()) {
    return this.getEffectiveDebugOverlay(now) !== MASK_DEBUG_OVERLAYS.OFF;
  }

  /**
   * Returns true when either an in-stream privacy cover or the calibration debug overlay must paint at `now`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActiveOverlay(now = Date.now()) {
    return this._hasActiveCovers || this.hasActiveDebugOverlay(now);
  }

  /**
   * Returns true when a timed runtime `debug_overlay` override has reached or passed its expiry timestamp.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isDebugOverlayExpired(now = Date.now()) {
    return Boolean(
      this._debugOverlayOverride !== null && this._debugOverlayExpiresAt > 0 && now >= this._debugOverlayExpiresAt
    );
  }

  /**
   * Returns the current FSM state (`stable`, `moving`, `settling`, or `probing`).
   *
   * @returns {string}
   */
  getState() {
    return this._state;
  }

  /**
   * Returns the epoch millisecond timestamp of the most recent FSM state transition (`0` before first transition).
   *
   * @returns {number}
   */
  getStateChangedAt() {
    return this._stateChangedAt;
  }

  /**
   * Returns the remaining settle countdown in milliseconds while in `settling` state (or `0` otherwise).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getSettlingRemainingMs(now = Date.now()) {
    if (this._state !== MASK_TRACKER_STATES.SETTLING || this._settlingSince <= 0) {
      return 0;
    }
    return Math.max(0, this._tracking.settleMs - Math.max(0, now - this._settlingSince));
  }

  /**
   * Returns the configured primary debug outline color (`yellow`, `magenta`, or `cyan`).
   *
   * @returns {'yellow'|'magenta'|'cyan'}
   */
  getDebugColor() {
    return this._tracking.debugColor;
  }

  /**
   * Returns the effective in-feed debug overlay mode (`off`, `outline`, `grid`, or `full`) at `now`,
   * honoring any unexpired runtime override before falling back to the configured default.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {'off'|'outline'|'grid'|'full'}
   */
  getEffectiveDebugOverlay(now = Date.now()) {
    if (this._debugOverlayOverride !== null && !this.isDebugOverlayExpired(now)) {
      return this._debugOverlayOverride;
    }
    return this._tracking.debugOverlay;
  }

  /**
   * Returns the remaining milliseconds on an active timed `debug_overlay` override at `now`, or `0` when
   * no timed override is active (or it has expired or is persistent with `ttl=0`).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getDebugOverlayRemainingMs(now = Date.now()) {
    if (this._debugOverlayOverride === null || this._debugOverlayExpiresAt <= 0 || now >= this._debugOverlayExpiresAt) {
      return 0;
    }
    return Math.max(0, this._debugOverlayExpiresAt - now);
  }

  /**
   * Applies a runtime `debug_overlay` override with an optional TTL (`ttlMs <= 0` means no expiry).
   *
   * @param {'off'|'outline'|'grid'|'full'|null} mode - Target debug overlay mode, or `null` to clear.
   * @param {number} [ttlMs=0] - Time-to-live in milliseconds (`0` = persistent until cleared).
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  setDebugOverlayOverride(mode, ttlMs = 0, now = Date.now()) {
    if (mode === null || !VALID_DEBUG_OVERLAYS.has(mode)) {
      this.clearDebugOverlayOverride();
      return;
    }
    this._debugOverlayOverride = mode;
    this._debugOverlayExpiresAt = ttlMs > 0 ? now + ttlMs : 0;
  }

  /**
   * Clears any active runtime `debug_overlay` override, reverting to the configured YAML default.
   */
  clearDebugOverlayOverride() {
    this._debugOverlayOverride = null;
    this._debugOverlayExpiresAt = 0;
  }

  /**
   * Clears an expired runtime `debug_overlay` override at `now`, returning `true` when an override expired.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  expireDebugOverlay(now = Date.now()) {
    if (!this.isDebugOverlayExpired(now)) {
      return false;
    }
    this.clearDebugOverlayOverride();
    return true;
  }

  /**
   * Returns the pre-allocated `48x27` scene-change tile bitmap updated by `evaluateFrame()`.
   *
   * @returns {Uint8Array}
   */
  getChangedTiles() {
    return this._gate.getChangedTiles();
  }

  /**
   * Returns the frozen configured `approx_box` / `polygon` hints built once at initialization.
   *
   * @returns {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>}
   */
  getConfiguredHints() {
    return this._configuredHints;
  }

  /**
   * Returns all currently active tracked mask instances flattened across configured masks (cached zero-alloc).
   *
   * @returns {ReadonlyArray<ActivePrivacyMask>}
   */
  getActiveMasks() {
    return this._activeMasksCache;
  }

  /**
   * Returns sub-threshold candidate detections (`0.15 <= score < min_confidence`) for currently unmatched masks,
   * used only for `/ui/masks` and `debug_overlay` calibration previews (never for cover or Frigate masking).
   *
   * @returns {ReadonlyArray<CandidatePrivacyMask>}
   */
  getCandidateMasks() {
    return this._candidatesCache;
  }

  /**
   * Returns per-mask runtime status summaries (including `uninitialized` and `cleared` entries).
   *
   * @returns {ReadonlyArray<Readonly<{ id: string, status: string, missCount: number, instanceCount: number }>>}
   */
  getMaskStates() {
    return Object.freeze(
      this._records.map((rec) =>
        Object.freeze({
          id: rec.config.id,
          status: rec.status,
          missCount: rec.missCount,
          instanceCount: rec.instances.length,
        })
      )
    );
  }

  /**
   * Validates and executes a tracker FSM state transition, logging accepted transitions at `DEBUG`.
   *
   * @param {string} nextState - Target state from `MASK_TRACKER_STATES`.
   * @param {string} [reason=''] - Transition reason for diagnostic logging.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  transitionTo(nextState, reason = '', now = Date.now()) {
    if (!canTransitionMaskTracker(this._state, nextState)) {
      log.debug(this._camConfig, 'rejected mask tracker transition: ' + this._state + ' -> ' + nextState);
      return false;
    }
    const prev = this._state;
    this._state = nextState;
    if (prev !== nextState) {
      this._stateChangedAt = now;
      const isSilentSteady =
        (prev === MASK_TRACKER_STATES.STABLE && nextState === MASK_TRACKER_STATES.PROBING) ||
        (prev === MASK_TRACKER_STATES.PROBING && nextState === MASK_TRACKER_STATES.STABLE && this._steadyProbeSilent);
      if (!isSilentSteady) {
        const suffix = reason ? ' (' + reason + ')' : '';
        log.debug(this._camConfig, 'mask tracker state: ' + prev + ' -> ' + nextState + suffix);
      }
    }
    return true;
  }

  /**
   * Evaluates a clean `YUV420p` frame against the mask-excluded `48x27` scene-change gate and advances the
   * `STABLE -> MOVING -> SETTLING -> PROBING` FSM with zero per-frame heap allocations.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {FrameEvaluation}
   */
  evaluateFrame(yuvFrame, now = Date.now()) {
    this._fillActiveBoxScratch();
    const gateRes = this._gate.evaluate(yuvFrame, this._activeBoxScratch);
    let shouldProbe = false;

    if (gateRes.moved) {
      if (this._state === MASK_TRACKER_STATES.PROBING) {
        this._probeEpoch += 1;
      }
      if (this._state !== MASK_TRACKER_STATES.MOVING) {
        this.transitionTo(MASK_TRACKER_STATES.MOVING, 'scene_change', now);
        this._prewarmLocators(yuvFrame);
      }
      this._settlingSince = 0;
    } else if (this._state === MASK_TRACKER_STATES.MOVING) {
      this.transitionTo(MASK_TRACKER_STATES.SETTLING, 'scene_quiet', now);
      this._settlingSince = now;
    } else if (this._state === MASK_TRACKER_STATES.SETTLING) {
      if (now - this._settlingSince >= this._tracking.settleMs) {
        shouldProbe = this.hasDynamicMasks();
      }
    } else if (this._state === MASK_TRACKER_STATES.STABLE && this.hasDynamicMasks()) {
      if (!this._hasRecordsInGrace() && this._gate.hasConfirmedPoseChange(this._activeBoxScratch)) {
        this.transitionTo(MASK_TRACKER_STATES.MOVING, 'scene_drift', now);
        this._prewarmLocators(yuvFrame);
        this._settlingSince = 0;
      } else if (this._lastProbeAt === 0 || now - this._lastProbeAt >= this._tracking.probeIntervalMs) {
        shouldProbe = true;
      }
    }

    this._evalOutput.state = this._state;
    this._evalOutput.moved = gateRes.moved;
    this._evalOutput.shouldProbe = shouldProbe;
    this._evalOutput.changedFraction = gateRes.changedFraction;
    return this._evalOutput;
  }

  /**
   * Dispatches an asynchronous detection pass across configured pluggable locator backends, applies
   * `max_instances` matching, EMA/deadband smoothing, and dark-IR grace, and persists changed locked boxes.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {Promise<ProbeApplyResult>}
   */
  async runProbe(yuvFrame, now = Date.now()) {
    const wasStable = this._state === MASK_TRACKER_STATES.STABLE;
    this._logBackgroundProbingOnce();
    this._steadyProbeSilent = wasStable;
    if (!this.transitionTo(MASK_TRACKER_STATES.PROBING, 'probe', now)) {
      this._steadyProbeSilent = false;
      return Object.freeze({applied: false, boxesChanged: false, stale: false});
    }
    const epoch = ++this._probeEpoch;
    this._fillActiveBoxScratch();
    const poseChanged = this._gate.hasConfirmedPoseChange(this._activeBoxScratch);
    const isIr =
      this._tracking.irMode !== MASK_IR_MODES.OFF && isMonochromeIrFrame(yuvFrame, this._width, this._height);
    const settledGroups = await this._dispatchProbeGroups(yuvFrame, now, isIr);
    if (epoch !== this._probeEpoch) {
      return Object.freeze({applied: false, boxesChanged: false, stale: true});
    }

    const applied = this._applySettledProbeGroups(settledGroups, {poseChanged, now, isIr});
    if (applied.rebaseShiftBackend) {
      this._rebaseHybridShiftReference(applied.rebaseShiftBackend, yuvFrame, now);
    }
    if (applied.anyApplied) {
      this._rebuildActiveMasksCache();
      this._candidatesCache =
        applied.nextCandidates.length > 0 ? Object.freeze(applied.nextCandidates) : EMPTY_CANDIDATE_MASKS;
    }
    if (applied.anyLocked || applied.anyCleared || !this._gate.hasLockReference() || !this._hasRecordsInGrace()) {
      this._gate.captureLockReference();
    }
    this._lastProbeAt = now;
    this._settlingSince = 0;
    this.transitionTo(MASK_TRACKER_STATES.STABLE, 'probe_done', now);
    this._steadyProbeSilent = false;

    if (applied.boxesChanged && this._cacheDir) {
      void this.savePersistedBoxes(now);
    }
    return Object.freeze({
      applied: true,
      boxesChanged: applied.boxesChanged,
      stale: false,
      ...(applied.firstError ? {error: applied.firstError} : {}),
      ...(applied.hasTopScores ? {topScores: Object.freeze(applied.mergedTopScores)} : {}),
    });
  }

  /**
   * Formats startup INFO log lines summarizing the camera's privacy-mask tracking parameters, cache restore status,
   * and each configured mask's effective settings.
   *
   * @returns {Readonly<{ summary: string, details: ReadonlyArray<string> }>}
   */
  formatStartupLogs() {
    return formatMaskStartupLogs(this._tracking, this._records, this._restoredCount);
  }

  /**
   * Loads persisted locked boxes from `/config/cache/` when the stored config fingerprint matches the current
   * camera mask configuration; returns `false` cleanly on missing, mismatched, or corrupt files.
   *
   * @returns {Promise<boolean>}
   */
  async loadPersistedBoxes() {
    if (!this._cacheDir) {
      return false;
    }
    const fileName = resolveMaskCacheFileName(this._camConfig);
    const filePath = path.join(this._cacheDir, fileName);
    let rawText = '';
    try {
      rawText = await fs.promises.readFile(filePath, 'utf8');
    } catch (err) {
      // Missing or unreadable cache file is expected on cold start.
      return false;
    }
    const parsed = this._parsePersistedPayload(rawText);
    if (!parsed) {
      return false;
    }
    let restoredCount = 0;
    let repairedPolygons = 0;
    for (const rec of this._records) {
      const savedEntries = parsed.get(rec.config.id);
      if (!savedEntries || savedEntries.length === 0) {
        continue;
      }
      rec.instances = savedEntries.map((entry) => {
        const inst = buildTrackedInstance(rec.config, entry.box, {
          score: entry.score,
          detector: entry.detector || rec.config.detector,
          updatedAt: entry.updatedAt,
          persistedPolygon: entry.polygon,
        });
        if (entry.polygon && inst.polygon !== entry.polygon) {
          repairedPolygons += 1;
        }
        return inst;
      });
      rec.status = MASK_BOX_STATUSES.LOCKED;
      rec.missCount = 0;
      restoredCount += 1;
    }
    this._restoredCount = restoredCount;
    if (restoredCount > 0) {
      this._rebuildActiveMasksCache();
      log.debug(
        this._camConfig,
        `restored ${restoredCount}/${this._records.length} persisted privacy mask(s) from ${fileName}`
      );
      if (repairedPolygons > 0) {
        log.debug(this._camConfig, `repaired ${repairedPolygons} persisted privacy mask polygon(s)`);
        void this.savePersistedBoxes();
      }
    }
    return restoredCount > 0;
  }

  /**
   * Atomically persists currently locked boxes to `<cacheDir>/<stem>_privacy_masks.json` via temp file + rename.
   *
   * @param {number} [now=Date.now()] - Persistence timestamp in milliseconds.
   * @returns {Promise<void>}
   */
  async savePersistedBoxes(now = Date.now()) {
    if (!this._cacheDir) {
      return;
    }
    const payload = this._serializePersistedPayload(now);
    const targetFile = path.join(this._cacheDir, resolveMaskCacheFileName(this._camConfig));
    const prior = this._pendingSave || Promise.resolve();
    const saveOp = prior.catch(ignoreFsError).then(() => this._writeAtomicJson(targetFile, payload));
    this._pendingSave = saveOp;
    await saveOp;
  }

  /**
   * Resolves once any in-flight atomic persistence write completes.
   *
   * @returns {Promise<void>}
   */
  async waitForPendingSaves() {
    if (this._pendingSave) {
      await this._pendingSave.catch(ignoreFsError);
    }
  }

  /**
   * Rebuilds the cached frozen active-mask array and `hasActiveCovers` flag whenever runtime records mutate.
   */
  _rebuildActiveMasksCache() {
    /** @type {ActivePrivacyMask[]} */
    const active = [];
    let hasCover = false;
    for (let r = 0; r < this._records.length; r++) {
      const rec = this._records[r];
      const cover = rec.config.cover;
      for (let i = 0; i < rec.instances.length; i++) {
        const inst = rec.instances[i];
        if (cover !== MASK_COVERS.NONE) {
          hasCover = true;
        }
        active.push(
          Object.freeze({
            id: rec.config.id,
            instanceIndex: i,
            frigateKey: formatFrigateMaskKey(rec.config.id, i),
            target: rec.config.target,
            detector: inst.detector,
            cover,
            frigateMask: rec.config.frigateMask,
            status: rec.status,
            box: inst.box,
            coverBox: inst.coverBox,
            frigateBox: inst.frigateBox,
            polygon: inst.polygon,
            coverPolygon: inst.coverPolygon,
            frigatePolygon: inst.frigatePolygon,
            score: inst.score,
            missCount: rec.missCount,
            updatedAt: inst.updatedAt,
          })
        );
      }
    }
    this._activeMasksCache = active.length > 0 ? Object.freeze(active) : EMPTY_ACTIVE_MASKS;
    this._hasActiveCovers = hasCover;
  }

  /**
   * Creates the initial runtime record for a configured privacy mask (`LOCKED` for `static`, `PROVISIONAL`
   * when `approx_box` is provided, otherwise `UNINITIALIZED`).
   *
   * @param {PrivacyMaskConfig} mask - Configured mask entry.
   * @returns {MaskRuntimeRecord}
   */
  _createInitialRecord(mask) {
    if (!mask.approxBox) {
      return {config: mask, status: MASK_BOX_STATUSES.UNINITIALIZED, missCount: 0, instances: []};
    }
    const isStatic = mask.detector === MASK_DETECTORS.STATIC;
    return {
      config: mask,
      status: isStatic ? MASK_BOX_STATUSES.LOCKED : MASK_BOX_STATUSES.PROVISIONAL,
      missCount: 0,
      instances: [
        buildTrackedInstance(mask, mask.approxBox, {score: isStatic ? 1 : 0, detector: mask.detector, updatedAt: 0}),
      ],
    };
  }

  /**
   * Dispatches all detector groups for one probe pass, memoizing `scene_shift` across sibling groups.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} isIr - Whether `yuvFrame` is monochrome IR.
   * @returns {Promise<Array<{
   *   records: MaskRuntimeRecord[],
   *   result: MaskLocateResult|null,
   *   holdOnly: boolean,
   *   rebaseShiftBackend: MaskLocatorBackend|null,
   * }>>}
   */
  async _dispatchProbeGroups(yuvFrame, now, isIr) {
    const dims = {width: this._width, height: this._height};
    const lockedMap = this._buildLockedBoxesMap();
    const shiftMasks = this._collectSceneShiftMasks();
    /** @type {MaskLocateResult|null|undefined} */
    let cachedShiftResult;
    const settled = [];
    for (const [detectorName, records] of this._groupRecordsByDetector()) {
      const req = Object.freeze({
        cameraName: this._cameraName,
        frame: yuvFrame,
        width: this._width,
        height: this._height,
        masks: Object.freeze(records.map((r) => r.config)),
        lockedBoxes: lockedMap,
        now,
      });
      const dispatched = await dispatchDetectorGroup(detectorName, records, {
        isIr,
        tracking: this._tracking,
        dims,
        req,
        resolveLocator: (name) => this._resolveLocator(name),
        invokeLocator: async (backend, r) => {
          if (backend.name !== MASK_DETECTORS.SCENE_SHIFT || shiftMasks.length === 0) {
            return this._invokeLocatorSafely(backend, r);
          }
          if (cachedShiftResult === undefined) {
            const effReq = shiftMasks.length > r.masks.length ? Object.freeze({...r, masks: shiftMasks}) : r;
            cachedShiftResult = await this._invokeLocatorSafely(backend, effReq);
          }
          return cachedShiftResult;
        },
        filterFn: (det, cfg) => matchesMaskCriteria(det, cfg, dims),
        warnMissing: (name) => log.warn(this._camConfig, 'no mask locator registered for detector "' + name + '"'),
      });
      settled.push({records, ...dispatched});
    }
    return settled;
  }

  /**
   * Applies detections and collects candidates across all settled detector groups for one probe pass.
   *
   * @param {Array<{
   *   records: MaskRuntimeRecord[],
   *   result: MaskLocateResult|null,
   *   holdOnly: boolean,
   *   rebaseShiftBackend: MaskLocatorBackend|null,
   * }>} settledGroups - Dispatched group results.
   * @param {{ poseChanged: boolean, now: number, isIr: boolean }} ctx - Probe context.
   * @returns {{
   *   boxesChanged: boolean,
   *   anyLocked: boolean,
   *   anyCleared: boolean,
   *   anyApplied: boolean,
   *   firstError: string,
   *   rebaseShiftBackend: MaskLocatorBackend|null,
   *   mergedTopScores: Record<string, number>,
   *   hasTopScores: boolean,
   *   nextCandidates: CandidatePrivacyMask[],
   * }}
   */
  _applySettledProbeGroups(settledGroups, ctx) {
    /** @type {{
     *   boxesChanged: boolean,
     *   anyLocked: boolean,
     *   anyCleared: boolean,
     *   anyApplied: boolean,
     *   firstError: string,
     *   rebaseShiftBackend: MaskLocatorBackend|null,
     *   mergedTopScores: Record<string, number>,
     *   hasTopScores: boolean,
     *   nextCandidates: CandidatePrivacyMask[],
     * }} */
    const out = {
      boxesChanged: false,
      anyLocked: false,
      anyCleared: false,
      anyApplied: false,
      firstError: '',
      rebaseShiftBackend: null,
      mergedTopScores: {},
      hasTopScores: false,
      nextCandidates: [],
    };
    for (const group of settledGroups) {
      if (group.holdOnly) {
        out.anyApplied = true;
        continue;
      }
      if (!group.result || !group.result.ok) {
        out.firstError = out.firstError || extractLocatorError(group.result);
        continue;
      }
      out.anyApplied = true;
      out.hasTopScores = mergeTopScores(out.mergedTopScores, group.result.topScores) || out.hasTopScores;
      const outcome = this._applyGroupDetections(group.records, group.result.detections, ctx);
      out.boxesChanged = out.boxesChanged || outcome.boxesChanged;
      out.anyLocked = out.anyLocked || outcome.anyLocked;
      out.anyCleared = out.anyCleared || outcome.anyCleared;
      out.rebaseShiftBackend = out.rebaseShiftBackend || group.rebaseShiftBackend;
      this._collectGroupCandidates(group.records, group.result.candidates, {out: out.nextCandidates, isIr: ctx.isIr});
    }
    return out;
  }

  /**
   * Collects all configured masks on this camera that participate in `scene_shift` background registration.
   *
   * @returns {ReadonlyArray<PrivacyMaskConfig>}
   */
  _collectSceneShiftMasks() {
    const irShift = this._tracking.irMode === MASK_IR_MODES.SCENE_SHIFT;
    return Object.freeze(this._masks.filter((mask) => isShiftCapableMask(mask, irShift)));
  }

  /**
   * Rebases the `scene_shift` Sobel-edge reference after a confirmed daylight `hybrid` ONNX lock,
   * preserving all shift-capable sibling masks and their latest locked anchors.
   *
   * @param {MaskLocatorBackend|null} backend - Scene-shift locator backend.
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  _rebaseHybridShiftReference(backend, yuvFrame, now) {
    if (!backend || typeof backend.rebaseReference !== 'function') {
      return;
    }
    backend.rebaseReference(
      this._cameraName,
      Object.freeze({
        cameraName: this._cameraName,
        frame: yuvFrame,
        width: this._width,
        height: this._height,
        masks: this._collectSceneShiftMasks(),
        lockedBoxes: this._buildLockedBoxesMap(),
        now,
      })
    );
  }

  /**
   * Collects sub-threshold candidate preview boxes for mask records that currently have no locked match.
   *
   * @param {MaskRuntimeRecord[]} records - Runtime records sharing one detector.
   * @param {ReadonlyArray<MaskDetection>|undefined} candidates - Sub-threshold locator candidates.
   * @param {{ out: CandidatePrivacyMask[], isIr: boolean }} ctx - Destination list and IR flag.
   */
  _collectGroupCandidates(records, candidates, ctx) {
    if (!candidates || candidates.length === 0) {
      return;
    }
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.status === MASK_BOX_STATUSES.LOCKED && rec.instances.length > 0) {
        continue;
      }
      const minConfidence = resolveEffectiveMinConfidence(rec.config, this._tracking, ctx.isIr);
      const cand = pickCandidateForMask(rec, candidates, {width: this._width, height: this._height, minConfidence});
      if (cand) {
        ctx.out.push(cand);
      }
    }
  }

  /**
   * Emits a single one-time INFO log when dynamic background probing starts for this camera.
   */
  _logBackgroundProbingOnce() {
    if (this._bgProbingLogged || !this.hasDynamicMasks()) {
      return;
    }
    this._bgProbingLogged = true;
    log.info(
      this._camConfig,
      'background privacy-mask probing started (interval=' +
        formatProbeInterval(this._tracking.probeIntervalMs) +
        ', settle=' +
        formatProbeInterval(this._tracking.settleMs) +
        ')'
    );
  }

  /**
   * Logs immediate lifecycle updates when a mask locks, re-acquires, or changes coordinates.
   *
   * @param {MaskRuntimeRecord} rec - Matched runtime record.
   * @param {string} prevStatus - Prior status before this probe.
   * @param {{ updated: boolean, score: number }} info - Match update flag and top score.
   */
  _logMaskMatch(rec, prevStatus, info) {
    const detail = ' (' + rec.config.detector + ', score=' + info.score.toFixed(SCORE_LOG_DECIMALS) + ')';
    if (prevStatus === MASK_BOX_STATUSES.CLEARED) {
      log.info(this._camConfig, 'privacy mask "' + rec.config.id + '" re-acquired' + detail);
    } else if (prevStatus !== MASK_BOX_STATUSES.LOCKED) {
      log.info(this._camConfig, 'privacy mask "' + rec.config.id + '" locked' + detail);
    } else if (info.updated) {
      log.debug(this._camConfig, 'privacy mask "' + rec.config.id + '" updated' + detail);
    }
  }

  /**
   * Returns true when any configured mask record is currently in `grace` awaiting miss confirmation.
   *
   * @returns {boolean}
   */
  _hasRecordsInGrace() {
    for (let i = 0; i < this._records.length; i++) {
      if (this._records[i].status === MASK_BOX_STATUSES.GRACE) {
        return true;
      }
    }
    return false;
  }

  /**
   * Populates `this._activeBoxScratch` in-place with active cover boxes for zero-alloc scene-gate exclusion.
   */
  _fillActiveBoxScratch() {
    this._activeBoxScratch.length = 0;
    for (let i = 0; i < this._records.length; i++) {
      const instances = this._records[i].instances;
      for (let j = 0; j < instances.length; j++) {
        this._activeBoxScratch.push(instances[j].coverBox);
      }
    }
  }

  /**
   * Resolves a pluggable locator backend by detector name.
   *
   * @param {string} detectorName - Detector identifier (`static`, `scene_shift`, `onnx`, ...).
   * @returns {MaskLocatorBackend|undefined}
   */
  _resolveLocator(detectorName) {
    if (!this._locators) {
      return undefined;
    }
    if (typeof (/** @type {MaskLocatorLookup} */ (this._locators).get) === 'function') {
      return /** @type {MaskLocatorLookup} */ (this._locators).get(detectorName);
    }
    const map = /** @type {Readonly<Record<string, MaskLocatorBackend>>} */ (this._locators);
    return Object.hasOwn(map, detectorName) ? map[detectorName] : undefined;
  }

  /**
   * Pre-warms every distinct dynamic locator backend registered for this camera when `MOVING` starts,
   * skipping `onnx` on monochrome IR frames when `ir_mode` is `"hold"` or `"scene_shift"`.
   *
   * @param {Uint8Array} [yuvFrame] - Clean raw YUV420p frame that triggered `MOVING`.
   */
  _prewarmLocators(yuvFrame) {
    const skipOnnxForIr =
      Boolean(yuvFrame) &&
      (this._tracking.irMode === MASK_IR_MODES.HOLD || this._tracking.irMode === MASK_IR_MODES.SCENE_SHIFT) &&
      isMonochromeIrFrame(/** @type {Uint8Array} */ (yuvFrame), this._width, this._height);
    /** @type {Set<string>} */
    const seen = new Set();
    for (const mask of this._masks) {
      if (!isDynamicMask(mask)) {
        continue;
      }
      const targetName = mask.detector === MASK_DETECTORS.HYBRID ? MASK_DETECTORS.ONNX : mask.detector;
      if (skipOnnxForIr && targetName === MASK_DETECTORS.ONNX) {
        continue;
      }
      if (seen.has(targetName)) {
        continue;
      }
      seen.add(targetName);
      const backend = this._resolveLocator(targetName);
      if (backend && typeof backend.prewarm === 'function') {
        backend.prewarm();
      }
    }
  }

  /**
   * Groups runtime mask records by their configured detector name.
   *
   * @returns {Map<string, MaskRuntimeRecord[]>}
   */
  _groupRecordsByDetector() {
    /** @type {Map<string, MaskRuntimeRecord[]>} */
    const groups = new Map();
    for (const rec of this._records) {
      const list = groups.get(rec.config.detector);
      if (list) {
        list.push(rec);
      } else {
        groups.set(rec.config.detector, [rec]);
      }
    }
    return groups;
  }

  /**
   * Snapshots currently locked (or grace-held) raw boxes per mask ID to pass to locator backends,
   * excluding `PROVISIONAL` / `UNINITIALIZED` entries so cold starts honor `approx_box` cleanly.
   *
   * @returns {ReadonlyMap<string, ReadonlyArray<NormalizedBox>>}
   */
  _buildLockedBoxesMap() {
    /** @type {Map<string, ReadonlyArray<NormalizedBox>>} */
    const map = new Map();
    for (const rec of this._records) {
      if (
        (rec.status !== MASK_BOX_STATUSES.LOCKED && rec.status !== MASK_BOX_STATUSES.GRACE) ||
        rec.instances.length === 0
      ) {
        continue;
      }
      map.set(rec.config.id, Object.freeze(rec.instances.map((inst) => inst.box)));
    }
    return map;
  }

  /**
   * Invokes a locator backend inside a guarded try/catch so errors never crash the tracker or clear held boxes.
   *
   * @param {MaskLocatorBackend} backend - Registered locator backend.
   * @param {MaskLocateRequest} req - Frozen locate request.
   * @returns {Promise<MaskLocateResult|null>}
   */
  async _invokeLocatorSafely(backend, req) {
    try {
      return await backend.locate(req);
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      log.warn(this._camConfig, 'mask locator "' + backend.name + '" failed: ' + errMsg);
      return Object.freeze({
        detector: backend.name,
        detections: Object.freeze([]),
        durationMs: 0,
        ok: false,
        error: errMsg,
      });
    }
  }

  /**
   * Applies matched detections for one detector group with EMA/deadband updates and dark-IR miss grace.
   *
   * @param {MaskRuntimeRecord[]} records - Runtime records sharing one detector.
   * @param {ReadonlyArray<MaskDetection>} detections - Detections returned by the detector.
   * @param {{ poseChanged: boolean, now: number, isIr?: boolean }} ctx - Probe context.
   * @returns {{ boxesChanged: boolean, anyLocked: boolean, anyCleared: boolean }}
   */
  _applyGroupDetections(records, detections, ctx) {
    let boxesChanged = false;
    let anyLocked = false;
    let anyCleared = false;

    for (const rec of records) {
      const prevStatus = rec.status;
      const prevBoxes = rec.instances.map((inst) => inst.box);
      const minConfidence = resolveEffectiveMinConfidence(rec.config, this._tracking, Boolean(ctx.isIr));
      const matchOpts = {width: this._width, height: this._height, minConfidence};
      const eligible = detections.filter((det) => matchesMaskCriteria(det, rec.config, matchOpts));
      const matches = matchDetectionsForMask(rec.config, eligible, prevBoxes);
      if (matches.length > 0) {
        const updated = this._updateRecordInstances(rec, matches, ctx);
        boxesChanged = boxesChanged || updated;
        rec.status = MASK_BOX_STATUSES.LOCKED;
        rec.missCount = 0;
        anyLocked = true;
        this._logMaskMatch(rec, prevStatus, {updated, score: matches[0].detection.score});
        continue;
      }
      if (rec.config.detector === MASK_DETECTORS.STATIC || rec.instances.length === 0) {
        continue;
      }
      if (!ctx.poseChanged) {
        // Dark-IR resilience: background pose is unchanged, so hold existing locked/provisional boxes.
        continue;
      }
      rec.missCount += 1;
      if (rec.missCount >= this._tracking.missThreshold) {
        rec.instances = [];
        rec.status = MASK_BOX_STATUSES.CLEARED;
        boxesChanged = true;
        anyCleared = true;
        log.info(
          this._camConfig,
          'privacy mask "' + rec.config.id + '" cleared after ' + String(rec.missCount) + ' misses'
        );
      } else {
        rec.status = MASK_BOX_STATUSES.GRACE;
        log.debug(
          this._camConfig,
          'privacy mask "' +
            rec.config.id +
            '" missed (' +
            String(rec.missCount) +
            '/' +
            String(this._tracking.missThreshold) +
            ')'
        );
      }
    }
    return {boxesChanged, anyLocked, anyCleared};
  }

  /**
   * Updates `rec.instances` from `matches` applying deadband, EMA smoothing, or post-pan snap, returning
   * `true` when any tracked box changed or transitioned from provisional/uninitialized to locked.
   *
   * @param {MaskRuntimeRecord} rec - Target runtime mask record.
   * @param {ReadonlyArray<MatchedDetection>} matches - Matched detections for this mask.
   * @param {{ poseChanged: boolean, now: number }} ctx - Probe context.
   * @returns {boolean}
   */
  _updateRecordInstances(rec, matches, ctx) {
    const wasLocked = rec.status === MASK_BOX_STATUSES.LOCKED;
    const hadLockedShape = wasLocked || rec.status === MASK_BOX_STATUSES.GRACE;
    let changed = !wasLocked || rec.instances.length !== matches.length;
    /** @type {TrackedBoxInstance[]} */
    const nextInstances = [];

    for (const match of matches) {
      const det = match.detection;
      const prevInst = match.prevIndex >= 0 ? rec.instances[match.prevIndex] : null;
      let nextBox = det.box;
      if (prevInst && wasLocked) {
        const edgeDelta = computeMaxEdgeDelta(prevInst.box, det.box);
        const iou = computeBoxIoU(prevInst.box, det.box);
        if (edgeDelta < BOX_DEADBAND_EDGE_DELTA && iou >= BOX_DEADBAND_IOU) {
          nextInstances.push({
            ...prevInst,
            score: det.score,
            detector: det.detector || rec.config.detector,
            updatedAt: ctx.now,
          });
          continue;
        } else if (ctx.poseChanged || edgeDelta >= BOX_SNAP_EDGE_DELTA) {
          nextBox = det.box;
          changed = true;
        } else {
          nextBox = blendBoxEma(prevInst.box, det.box, BOX_EMA_ALPHA);
          changed = true;
        }
      } else {
        changed = true;
      }
      nextInstances.push(
        buildTrackedInstance(rec.config, nextBox, {
          score: det.score,
          detector: det.detector || rec.config.detector,
          updatedAt: ctx.now,
          prevInstance: prevInst && hadLockedShape ? prevInst : null,
        })
      );
    }
    rec.instances = nextInstances;
    return changed;
  }

  /**
   * Parses and validates a persisted JSON cache file, returning a map of mask IDs to normalized entries
   * when schema version and config fingerprint match, or `null` otherwise.
   *
   * @param {string} rawText - Raw JSON file contents.
   * @returns {Map<string, Array<{
   *   box: NormalizedBox,
   *   polygon: NormalizedPolygon|null,
   *   score: number,
   *   detector: string,
   *   updatedAt: number,
   * }>>|null}
   */
  _parsePersistedPayload(rawText) {
    /** @type {unknown} */
    let decoded;
    try {
      decoded = JSON.parse(rawText);
    } catch (err) {
      log.debug(this._camConfig, 'ignoring corrupt privacy mask cache JSON');
      return null;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return null;
    }
    const obj = /** @type {Record<string, unknown>} */ (decoded);
    if (obj.version !== CACHE_SCHEMA_VERSION || obj.fingerprint !== this._fingerprint) {
      return null;
    }
    if (!obj.masks || typeof obj.masks !== 'object' || Array.isArray(obj.masks)) {
      return null;
    }
    const masksObj = /** @type {Record<string, unknown>} */ (obj.masks);
    /** @type {Map<string, Array<{
     *   box: NormalizedBox,
     *   polygon: NormalizedPolygon|null,
     *   score: number,
     *   detector: string,
     *   updatedAt: number,
     * }>>} */
    const restored = new Map();
    for (const [id, rawList] of Object.entries(masksObj)) {
      if (!Array.isArray(rawList)) {
        continue;
      }
      /** @type {Array<{
       *   box: NormalizedBox,
       *   polygon: NormalizedPolygon|null,
       *   score: number,
       *   detector: string,
       *   updatedAt: number,
       * }>} */
      const validList = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        const entry = /** @type {Record<string, unknown>} */ (item);
        const box = normalizeBox(entry.box);
        if (!box) {
          continue;
        }
        const polygon = normalizePolygon(entry.polygon);
        validList.push({
          box,
          polygon,
          score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0,
          detector: typeof entry.detector === 'string' ? entry.detector : '',
          updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        });
      }
      if (validList.length > 0) {
        restored.set(id, validList);
      }
    }
    return restored;
  }

  /**
   * Serializes currently locked boxes and polygons into the versioned, fingerprint-keyed JSON persistence payload.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {string}
   */
  _serializePersistedPayload(now) {
    /** @type {Record<string, Array<{
     *   box: NormalizedBox,
     *   polygon?: NormalizedPolygon,
     *   score: number,
     *   detector: string,
     *   updatedAt: number,
     * }>>} */
    const masks = {};
    for (const rec of this._records) {
      if (rec.status !== MASK_BOX_STATUSES.LOCKED || rec.instances.length === 0) {
        continue;
      }
      masks[rec.config.id] = rec.instances.map((inst) => ({
        box: inst.box,
        ...(rec.config.polygon ? {polygon: inst.polygon} : {}),
        score: inst.score,
        detector: inst.detector,
        updatedAt: inst.updatedAt,
      }));
    }
    return JSON.stringify(
      {
        version: CACHE_SCHEMA_VERSION,
        fingerprint: this._fingerprint,
        updatedAt: now,
        masks,
      },
      null,
      JSON_INDENT
    );
  }

  /**
   * Atomically writes JSON content via temp file + `fs.promises.rename`, cleaning up the temp file on error.
   *
   * @param {string} targetFile - Destination cache path.
   * @param {string} content - Serialized JSON string.
   * @returns {Promise<void>}
   */
  async _writeAtomicJson(targetFile, content) {
    this._saveSeq += 1;
    const tempFile = targetFile + CACHE_TEMP_INFIX + String(process.pid) + '.' + String(this._saveSeq);
    try {
      await fs.promises.mkdir(path.dirname(targetFile), {recursive: true});
      await fs.promises.writeFile(tempFile, content, 'utf8');
      await fs.promises.rename(tempFile, targetFile);
    } catch (err) {
      log.warn(this._camConfig, 'failed to persist privacy mask cache: ' + formatErrorMessage(err));
    } finally {
      await fs.promises.rm(tempFile, {force: true}).catch(ignoreFsError);
    }
  }
}

module.exports = {
  MASK_TRACKER_STATES,
  ALLOWED_MASK_TRACKER_TRANSITIONS,
  MASK_BOX_STATUSES,
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
  canTransitionMaskTracker,
  computeBoxIoU,
  computeMaxEdgeDelta,
  computeMaskConfigFingerprint,
  formatFrigateMaskKey,
  matchDetectionsForMask,
  SceneChangeGate,
  PrivacyMaskTracker,
};
