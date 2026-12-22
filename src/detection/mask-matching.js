// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure privacy-mask matching, candidate selection, config fingerprinting, Frigate key formatting,
 * and tracked polygon/box instance builders (zero I/O).
 */
'use strict';

const crypto = require('node:crypto');
const {W, H, MASK_COVERS, MASK_DETECTORS, MASK_FRIGATE_MODES, MASK_SEARCH_SCOPES} = require('../infra/config');
const {MASK_BOX_STATUSES} = require('../domain/mask-states');
const {matchesShapeConstraints} = require('./guards');
const {
  MIN_BOX_EXTENT,
  normalizeBox,
  boxToPolygon,
  computePolygonBounds,
  translatePolygon,
  projectPolygonToBox,
  expandPolygon,
  computeMaxEdgeDelta,
  computeCenterDistSq,
  expandNormalizedBox,
  isInsideHintRegion,
  comparePairsByDistance,
} = require('./geometry');

/** @typedef {import('../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('../infra/config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./locators/contract').NormalizedBox} NormalizedBox */
/** @typedef {import('./locators/contract').MaskDetection} MaskDetection */
/** @typedef {import('./locators/contract').MaskLocateResult} MaskLocateResult */

/**
 * @typedef {Readonly<{
 *   detection: MaskDetection,
 *   prevIndex: number,
 * }>} MatchedDetection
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
 * @typedef {{
 *   config: PrivacyMaskConfig,
 *   status: string,
 *   missCount: number,
 *   instances: TrackedBoxInstance[],
 * }} MaskRuntimeRecord
 */

const PERSISTED_POLYGON_BOUNDS_EPS = 1e-3;
const NAME_SERIAL_SEP = '_';
const FRIGATE_MASK_KEY_PREFIX = 'eufy_bridge_mask_';
const FINGERPRINT_HASH_ALGO = 'sha256';
const FINGERPRINT_HEX_LENGTH = 32;

/** @type {ReadonlyArray<NormalizedBox>} */
const EMPTY_BOXES = Object.freeze([]);
/** @type {ReadonlyArray<ActivePrivacyMask>} */
const EMPTY_ACTIVE_MASKS = Object.freeze([]);
/** @type {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>} */
const EMPTY_HINTS = Object.freeze([]);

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
 * (`id`, `target`, `detector`, `approxBox`, `polygon`, `searchScope`, `maxInstances`) to key persisted cache files.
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
 * Picks the highest-scoring sub-threshold candidate for an unmatched mask record, projecting its configured
 * polygon shape when present (or 4-corner rectangle otherwise).
 *
 * @param {{ config: PrivacyMaskConfig }} rec - Unmatched runtime mask record.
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
 * Creates the initial runtime record for a configured privacy mask (`LOCKED` for `static`, `PROVISIONAL`
 * when `approx_box` is provided, otherwise `UNINITIALIZED`).
 *
 * @param {PrivacyMaskConfig} mask - Configured mask entry.
 * @returns {MaskRuntimeRecord}
 */
function buildInitialMaskRecord(mask) {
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
 * Flattens runtime mask records into a frozen `ActivePrivacyMask[]` snapshot and `hasActiveCovers` flag.
 *
 * @param {ReadonlyArray<MaskRuntimeRecord>} records - Camera runtime mask records.
 * @returns {{ activeMasks: ReadonlyArray<ActivePrivacyMask>, hasActiveCovers: boolean }}
 */
function buildActiveMasksSnapshot(records) {
  /** @type {ActivePrivacyMask[]} */
  const active = [];
  let hasActiveCovers = false;
  for (let r = 0; r < records.length; r++) {
    const rec = records[r];
    const cover = rec.config.cover;
    for (let i = 0; i < rec.instances.length; i++) {
      const inst = rec.instances[i];
      if (cover !== MASK_COVERS.NONE) {
        hasActiveCovers = true;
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
  return {
    activeMasks: active.length > 0 ? Object.freeze(active) : EMPTY_ACTIVE_MASKS,
    hasActiveCovers,
  };
}

module.exports = {
  extractLocatorError,
  mergeTopScores,
  formatFrigateMaskKey,
  computeMaskConfigFingerprint,
  pickCandidateForMask,
  matchesMaskCriteria,
  isShiftCapableMask,
  isDynamicMask,
  usesFrigateObjectPad,
  matchDetectionsForMask,
  buildConfiguredHints,
  resolveTrackedPolygon,
  buildTrackedInstance,
  buildInitialMaskRecord,
  buildActiveMasksSnapshot,
};
