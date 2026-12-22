// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-ML privacy-mask locator backends (`static` fixed-box locator and `scene_shift` Sobel-edge
 * background registration locator) plus pluggable locator registry.
 */
'use strict';

const {MASK_DETECTORS} = require('../../infra/config');
const {assertMaskLocatorBackend} = require('./contract');

/** @typedef {import('../../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('./contract').NormalizedBox} NormalizedBox */
/** @typedef {import('./contract').MaskDetection} MaskDetection */
/** @typedef {import('./contract').MaskLocateRequest} MaskLocateRequest */
/** @typedef {import('./contract').MaskLocateResult} MaskLocateResult */
/** @typedef {import('./contract').MaskLocatorBackend} MaskLocatorBackend */

/**
 * @typedef {{
 *   refEdges: Uint8Array,
 *   excludeMask: Uint8Array,
 *   anchors: Map<string, NormalizedBox>,
 * }} CameraEdgeReference
 */

/**
 * @typedef {{
 *   dx: number,
 *   dy: number,
 *   stride: number,
 * }} ShiftEvalSpec
 */

const REG_W = 96;
const REG_H = 54;
const REG_PIXELS = REG_W * REG_H;
const MAX_BYTE = 255;
const SOBEL_SHIFT = 2;
const SOBEL_BORDER = 1;
const EXCLUDE_BORDER_PX = 2;
const MAX_SHIFT_FRACTION = 0.4;
const MAX_DX = Math.floor(REG_W * MAX_SHIFT_FRACTION);
const MAX_DY = Math.floor(REG_H * MAX_SHIFT_FRACTION);
const COARSE_SHIFT_STEP = 3;
const COARSE_PIXEL_STRIDE = 2;
const FINE_SEARCH_RADIUS = 3;
const MIN_OVERLAP_COARSE = 64;
const MIN_OVERLAP_FINE = 256;
const MIN_EDGE_VARIANCE = 1e-3;
const MIN_REGISTRATION_ZNCC = 0.35;
const ZERO_SHIFT_EXACT_ZNCC = 0.999999;
const MIN_VISIBLE_BOX_EXTENT = 0.02;
const PARABOLIC_DENOM_EPS = 1e-6;
const PARABOLIC_HALF_STEP = 0.5;
const NEG_INF_SCORE = -2;

/**
 * Clamps a numeric value to `[minVal, maxVal]`.
 *
 * @param {number} val - Input value.
 * @param {number} minVal - Lower bound.
 * @param {number} maxVal - Upper bound.
 * @returns {number}
 */
function clampRange(val, minVal, maxVal) {
  return val < minVal ? minVal : val > maxVal ? maxVal : val;
}

/**
 * Downsamples a `YUV420p` luma plane (`width x height`) into a fixed `96x54` grayscale buffer using a 2x2 cell average.
 *
 * @param {Uint8Array} yuvFrame - Raw YUV420p buffer.
 * @param {{ width: number, height: number }} dims - Source frame dimensions.
 * @param {Uint8Array} outLuma - Destination `96x54` buffer.
 */
function downsampleLumaToRegGrid(yuvFrame, dims, outLuma) {
  const {width, height} = dims;
  let dst = 0;
  for (let gy = 0; gy < REG_H; gy++) {
    const y0 = Math.floor((gy * height) / REG_H);
    const y1 = Math.min(height - 1, Math.max(y0, Math.floor(((gy + 1) * height) / REG_H) - 1));
    const ym = (y0 + y1) >> 1;
    const rowA = y0 * width;
    const rowB = ym * width;
    for (let gx = 0; gx < REG_W; gx++) {
      const x0 = Math.floor((gx * width) / REG_W);
      const x1 = Math.min(width - 1, Math.max(x0, Math.floor(((gx + 1) * width) / REG_W) - 1));
      const xm = (x0 + x1) >> 1;
      const sum = yuvFrame[rowA + x0] + yuvFrame[rowA + xm] + yuvFrame[rowB + x0] + yuvFrame[rowB + xm];
      outLuma[dst] = sum >> SOBEL_SHIFT;
      dst += 1;
    }
  }
}

/**
 * Computes a `3x3` Sobel edge-magnitude map (`(|Gx| + |Gy|) >> 2`, clamped to `255`) into `outEdges`.
 *
 * @param {Uint8Array} luma - Source `96x54` downsampled luma buffer.
 * @param {Uint8Array} outEdges - Destination `96x54` Sobel edge-magnitude buffer.
 */
function computeSobelEdges(luma, outEdges) {
  outEdges.fill(0);
  for (let y = SOBEL_BORDER; y < REG_H - SOBEL_BORDER; y++) {
    const rowPrev = (y - 1) * REG_W;
    const rowCurr = y * REG_W;
    const rowNext = (y + 1) * REG_W;
    for (let x = SOBEL_BORDER; x < REG_W - SOBEL_BORDER; x++) {
      const tl = luma[rowPrev + x - 1];
      const tc = luma[rowPrev + x];
      const tr = luma[rowPrev + x + 1];
      const ml = luma[rowCurr + x - 1];
      const mr = luma[rowCurr + x + 1];
      const bl = luma[rowNext + x - 1];
      const bc = luma[rowNext + x];
      const br = luma[rowNext + x + 1];

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = (Math.abs(gx) + Math.abs(gy)) >> SOBEL_SHIFT;
      outEdges[rowCurr + x] = mag > MAX_BYTE ? MAX_BYTE : mag;
    }
  }
}

/**
 * Builds per-mask anchor boxes from locked boxes (when rebasing or when `approxBox` is omitted) falling back to
 * each mask's configured `approxBox`.
 *
 * @param {ReadonlyArray<PrivacyMaskConfig>} masks - Configured masks.
 * @param {ReadonlyMap<string, ReadonlyArray<NormalizedBox>>|null|undefined} lockedBoxes - Current locked boxes.
 * @param {boolean} preferLocked - When true, prefers latest locked boxes over configured `approxBox`.
 * @returns {Map<string, NormalizedBox>}
 */
function buildAnchorBoxesMap(masks, lockedBoxes, preferLocked) {
  /** @type {Map<string, NormalizedBox>} */
  const anchors = new Map();
  for (const mask of masks) {
    const locked = lockedBoxes && lockedBoxes.get(mask.id);
    const lockedFirst = locked && locked.length > 0 ? locked[0] : null;
    const chosen = preferLocked ? lockedFirst || mask.approxBox : mask.approxBox || lockedFirst;
    if (chosen) {
      anchors.set(mask.id, chosen);
    }
  }
  return anchors;
}

/**
 * Builds an exclusion mask marking pixels inside any anchor box (expanded by `EXCLUDE_BORDER_PX`)
 * so volatile content inside masked areas cannot bias background edge registration.
 *
 * @param {Iterable<NormalizedBox>} boxes - Anchor boxes to exclude.
 * @returns {Uint8Array}
 */
function buildEdgeExcludeMask(boxes) {
  const maskBuf = new Uint8Array(REG_PIXELS);
  for (const box of boxes) {
    const [bx, by, bw, bh] = box;
    const x0 = Math.max(0, Math.floor(bx * REG_W) - EXCLUDE_BORDER_PX);
    const y0 = Math.max(0, Math.floor(by * REG_H) - EXCLUDE_BORDER_PX);
    const x1 = Math.min(REG_W, Math.ceil((bx + bw) * REG_W) + EXCLUDE_BORDER_PX);
    const y1 = Math.min(REG_H, Math.ceil((by + bh) * REG_H) + EXCLUDE_BORDER_PX);
    for (let y = y0; y < y1; y++) {
      maskBuf.fill(1, y * REG_W + x0, y * REG_W + x1);
    }
  }
  return maskBuf;
}

/**
 * Computes Zero-mean Normalized Cross-Correlation (ZNCC) between `ref.refEdges` and `currEdges` at shift
 * `(spec.dx, spec.dy)` over unmasked overlapping interior pixels.
 *
 * @param {CameraEdgeReference} ref - Stored camera edge reference and exclusion mask.
 * @param {Uint8Array} currEdges - Current frame `96x54` Sobel edge map.
 * @param {ShiftEvalSpec} spec - Candidate integer translation and sampling stride.
 * @returns {number}
 */
function computeEdgeShiftZncc(ref, currEdges, spec) {
  const {dx, dy, stride} = spec;
  const rxStart = Math.max(SOBEL_BORDER, SOBEL_BORDER - dx);
  const rxEnd = Math.min(REG_W - SOBEL_BORDER, REG_W - SOBEL_BORDER - dx);
  const ryStart = Math.max(SOBEL_BORDER, SOBEL_BORDER - dy);
  const ryEnd = Math.min(REG_H - SOBEL_BORDER, REG_H - SOBEL_BORDER - dy);
  if (rxStart >= rxEnd || ryStart >= ryEnd) {
    return NEG_INF_SCORE;
  }

  const refEdges = ref.refEdges;
  const excludeMask = ref.excludeMask;
  let n = 0;
  let sumR = 0;
  let sumC = 0;
  let sumRR = 0;
  let sumCC = 0;
  let sumRC = 0;

  for (let ry = ryStart; ry < ryEnd; ry += stride) {
    const refRow = ry * REG_W;
    const currRow = (ry + dy) * REG_W + dx;
    for (let rx = rxStart; rx < rxEnd; rx += stride) {
      const rIdx = refRow + rx;
      if (excludeMask[rIdx] !== 0) {
        continue;
      }
      const rv = refEdges[rIdx];
      const cv = currEdges[currRow + rx];
      n += 1;
      sumR += rv;
      sumC += cv;
      sumRR += rv * rv;
      sumCC += cv * cv;
      sumRC += rv * cv;
    }
  }

  const minOverlap = stride > 1 ? MIN_OVERLAP_COARSE : MIN_OVERLAP_FINE;
  if (n < minOverlap) {
    return NEG_INF_SCORE;
  }
  const varR = sumRR - (sumR * sumR) / n;
  const varC = sumCC - (sumC * sumC) / n;
  if (varR < MIN_EDGE_VARIANCE || varC < MIN_EDGE_VARIANCE) {
    return NEG_INF_SCORE;
  }
  const cov = sumRC - (sumR * sumC) / n;
  return cov / Math.sqrt(varR * varC);
}

/**
 * Estimates a 1D sub-pixel parabolic peak offset in `[-0.5, 0.5]` from three adjacent correlation scores.
 *
 * @param {number} sPrev - Score at `best - 1`.
 * @param {number} sMid - Score at `best`.
 * @param {number} sNext - Score at `best + 1`.
 * @returns {number}
 */
function refineParabolicOffset(sPrev, sMid, sNext) {
  if (sPrev <= NEG_INF_SCORE || sNext <= NEG_INF_SCORE) {
    return 0;
  }
  const denom = 2 * (sPrev - 2 * sMid + sNext);
  if (Math.abs(denom) < PARABOLIC_DENOM_EPS) {
    return 0;
  }
  return clampRange((sPrev - sNext) / denom, -PARABOLIC_HALF_STEP, PARABOLIC_HALF_STEP);
}

/**
 * Runs two-stage coarse-to-fine ZNCC registration with parabolic sub-pixel refinement between `ref` and `currEdges`.
 *
 * @param {CameraEdgeReference} ref - Stored camera edge reference.
 * @param {Uint8Array} currEdges - Current frame Sobel edge map.
 * @returns {{ dx: number, dy: number, score: number }}
 */
function registerEdgeShift(ref, currEdges) {
  // Fast path: an unmoved frame matches exactly at (0, 0) without periodic aliasing or border parabolic drift
  const zeroScore = computeEdgeShiftZncc(ref, currEdges, {dx: 0, dy: 0, stride: 1});
  if (zeroScore >= ZERO_SHIFT_EXACT_ZNCC) {
    return {dx: 0, dy: 0, score: zeroScore};
  }

  /** @type {ShiftEvalSpec} */
  const spec = {dx: 0, dy: 0, stride: COARSE_PIXEL_STRIDE};
  let bestDx = 0;
  let bestDy = 0;
  let bestScore = NEG_INF_SCORE;

  // Stage 1: coarse grid search
  for (let dy = -MAX_DY; dy <= MAX_DY; dy += COARSE_SHIFT_STEP) {
    spec.dy = dy;
    for (let dx = -MAX_DX; dx <= MAX_DX; dx += COARSE_SHIFT_STEP) {
      spec.dx = dx;
      const score = computeEdgeShiftZncc(ref, currEdges, spec);
      if (score > bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Stage 2: fine single-pixel refinement around coarse peak
  const fineMinX = Math.max(-MAX_DX, bestDx - FINE_SEARCH_RADIUS);
  const fineMaxX = Math.min(MAX_DX, bestDx + FINE_SEARCH_RADIUS);
  const fineMinY = Math.max(-MAX_DY, bestDy - FINE_SEARCH_RADIUS);
  const fineMaxY = Math.min(MAX_DY, bestDy + FINE_SEARCH_RADIUS);
  spec.stride = 1;
  bestScore = NEG_INF_SCORE;

  for (let dy = fineMinY; dy <= fineMaxY; dy++) {
    spec.dy = dy;
    for (let dx = fineMinX; dx <= fineMaxX; dx++) {
      spec.dx = dx;
      const score = computeEdgeShiftZncc(ref, currEdges, spec);
      if (score > bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  if (bestScore < MIN_REGISTRATION_ZNCC) {
    return {dx: 0, dy: 0, score: bestScore};
  }

  spec.dy = bestDy;
  spec.dx = bestDx - 1;
  const scoreLeft = bestDx > -MAX_DX ? computeEdgeShiftZncc(ref, currEdges, spec) : NEG_INF_SCORE;
  spec.dx = bestDx + 1;
  const scoreRight = bestDx < MAX_DX ? computeEdgeShiftZncc(ref, currEdges, spec) : NEG_INF_SCORE;
  const subX = refineParabolicOffset(scoreLeft, bestScore, scoreRight);

  spec.dx = bestDx;
  spec.dy = bestDy - 1;
  const scoreUp = bestDy > -MAX_DY ? computeEdgeShiftZncc(ref, currEdges, spec) : NEG_INF_SCORE;
  spec.dy = bestDy + 1;
  const scoreDown = bestDy < MAX_DY ? computeEdgeShiftZncc(ref, currEdges, spec) : NEG_INF_SCORE;
  const subY = refineParabolicOffset(scoreUp, bestScore, scoreDown);

  return {dx: bestDx + subX, dy: bestDy + subY, score: bestScore};
}

/**
 * Translates an anchor box by normalized `(shiftX, shiftY)`, clipping to `[0, 1]` and returning `null`
 * if the box shifted completely out of frame.
 *
 * @param {NormalizedBox} box - Reference normalized box.
 * @param {number} shiftX - Normalized horizontal shift.
 * @param {number} shiftY - Normalized vertical shift.
 * @returns {NormalizedBox|null}
 */
function shiftAndClipBox(box, shiftX, shiftY) {
  if (shiftX === 0 && shiftY === 0) {
    return box;
  }
  const rawX1 = box[0] + shiftX;
  const rawY1 = box[1] + shiftY;
  const rawX2 = rawX1 + box[2];
  const rawY2 = rawY1 + box[3];
  const x1 = clampRange(rawX1, 0, 1);
  const y1 = clampRange(rawY1, 0, 1);
  const w = rawX1 >= 0 && rawX2 <= 1 ? box[2] : clampRange(rawX2, 0, 1) - x1;
  const h = rawY1 >= 0 && rawY2 <= 1 ? box[3] : clampRange(rawY2, 0, 1) - y1;
  return w >= MIN_VISIBLE_BOX_EXTENT && h >= MIN_VISIBLE_BOX_EXTENT ? Object.freeze([x1, y1, w, h]) : null;
}

/**
 * Zero-ML fixed-coordinate locator backend emitting exact configured `approx_box` rectangles.
 */
class StaticMaskLocator {
  constructor() {
    /** @type {string} */
    this.name = MASK_DETECTORS.STATIC;
  }

  /**
   * Emits exact `approxBox` detections for all masks that define one.
   *
   * @param {MaskLocateRequest} req - Locate request.
   * @returns {Promise<MaskLocateResult>}
   */
  async locate(req) {
    /** @type {MaskDetection[]} */
    const detections = [];
    for (const mask of req.masks) {
      if (!mask.approxBox) {
        continue;
      }
      detections.push(
        Object.freeze({
          id: mask.id,
          target: mask.target,
          box: mask.approxBox,
          score: 1,
          detector: this.name,
        })
      );
    }
    return Object.freeze({
      detector: this.name,
      detections: Object.freeze(detections),
      durationMs: 0,
      ok: true,
    });
  }
}

/**
 * Zero-ML Sobel-edge background registration locator tracking small-to-medium camera shifts (`<= 40%` FOV)
 * relative to each camera's initial reference frame without cumulative drift.
 */
class SceneShiftMaskLocator {
  constructor() {
    /** @type {string} */
    this.name = MASK_DETECTORS.SCENE_SHIFT;
    /** @type {Map<string, CameraEdgeReference>} */
    this._references = new Map();
    /** @type {Uint8Array} */
    this._lumaScratch = new Uint8Array(REG_PIXELS);
    /** @type {Uint8Array} */
    this._edgeScratch = new Uint8Array(REG_PIXELS);
  }

  /**
   * Registers the current frame against the camera's initial Sobel-edge reference and returns shifted anchor boxes.
   *
   * @param {MaskLocateRequest} req - Locate request containing clean YUV420p frame and configured masks.
   * @returns {Promise<MaskLocateResult>}
   */
  async locate(req) {
    const startMs = performance.now();
    const minBytes = req.width * req.height;
    if (!req.frame || req.frame.length < minBytes) {
      return Object.freeze({
        detector: this.name,
        detections: Object.freeze([]),
        durationMs: performance.now() - startMs,
        ok: false,
        error: 'invalid frame buffer size',
      });
    }

    downsampleLumaToRegGrid(req.frame, {width: req.width, height: req.height}, this._lumaScratch);
    computeSobelEdges(this._lumaScratch, this._edgeScratch);

    const existingRef = this._references.get(req.cameraName);
    if (!existingRef) {
      const anchors = buildAnchorBoxesMap(req.masks, req.lockedBoxes, true);
      if (anchors.size === 0) {
        return Object.freeze({
          detector: this.name,
          detections: Object.freeze([]),
          durationMs: performance.now() - startMs,
          ok: true,
        });
      }
      const refEdges = new Uint8Array(this._edgeScratch);
      const excludeMask = buildEdgeExcludeMask(anchors.values());
      this._references.set(req.cameraName, {refEdges, excludeMask, anchors});
      return this._buildDetectionsResult(
        req.masks,
        {shiftX: 0, shiftY: 0, score: 1, anchors, lockedBoxes: req.lockedBoxes},
        startMs
      );
    }

    const reg = registerEdgeShift(existingRef, this._edgeScratch);
    if (reg.score < MIN_REGISTRATION_ZNCC) {
      return Object.freeze({
        detector: this.name,
        detections: Object.freeze([]),
        durationMs: performance.now() - startMs,
        ok: true,
      });
    }

    return this._buildDetectionsResult(
      req.masks,
      {
        shiftX: reg.dx / REG_W,
        shiftY: reg.dy / REG_H,
        score: clampRange(reg.score, 0, 1),
        anchors: existingRef.anchors,
        lockedBoxes: req.lockedBoxes,
      },
      startMs
    );
  }

  /**
   * Re-captures the Sobel-edge reference and anchor boxes from a confirmed daylight detection (used by `hybrid`).
   *
   * @param {string} cameraName - Camera identifier.
   * @param {MaskLocateRequest} req - Confirmed frame and locked boxes snapshot.
   */
  rebaseReference(cameraName, req) {
    const minBytes = req.width * req.height;
    if (!req.frame || req.frame.length < minBytes) {
      return;
    }
    const existingRef = this._references.get(cameraName);
    const anchors = buildAnchorBoxesMap(req.masks, req.lockedBoxes, true);
    if (existingRef) {
      for (const [maskId, prevAnchor] of existingRef.anchors) {
        if (anchors.has(maskId)) {
          continue;
        }
        const locked = req.lockedBoxes && req.lockedBoxes.get(maskId);
        const lockedFirst = locked && locked.length > 0 ? locked[0] : null;
        anchors.set(maskId, lockedFirst || prevAnchor);
      }
    }
    if (anchors.size === 0) {
      return;
    }
    downsampleLumaToRegGrid(req.frame, {width: req.width, height: req.height}, this._lumaScratch);
    computeSobelEdges(this._lumaScratch, this._edgeScratch);
    const refEdges = new Uint8Array(this._edgeScratch);
    const excludeMask = buildEdgeExcludeMask(anchors.values());
    this._references.set(cameraName, {refEdges, excludeMask, anchors});
  }

  /**
   * Clears stored Sobel-edge reference state for one camera (or all cameras when `cameraName` is omitted).
   *
   * @param {string} [cameraName] - Optional camera name to reset.
   */
  reset(cameraName) {
    if (cameraName) {
      this._references.delete(cameraName);
      return;
    }
    this._references.clear();
  }

  /**
   * Projects all configured/rebased anchor boxes by `(shiftX, shiftY)` into a frozen `MaskLocateResult`, falling
   * back to `transform.lockedBoxes` and `mask.approxBox` for masks absent from the cached reference anchors.
   *
   * @param {ReadonlyArray<PrivacyMaskConfig>} masks - Configured masks.
   * @param {{
   *   shiftX: number,
   *   shiftY: number,
   *   score: number,
   *   anchors: Map<string, NormalizedBox>,
   *   lockedBoxes?: ReadonlyMap<string, ReadonlyArray<NormalizedBox>>|null,
   * }} transform - Shift transform, anchors, and optional fallback locked boxes.
   * @param {number} startMs - Monotonic start timestamp.
   * @returns {MaskLocateResult}
   */
  _buildDetectionsResult(masks, transform, startMs) {
    /** @type {MaskDetection[]} */
    const detections = [];
    for (const mask of masks) {
      const locked = transform.lockedBoxes && transform.lockedBoxes.get(mask.id);
      const lockedFirst = locked && locked.length > 0 ? locked[0] : null;
      const anchor = transform.anchors.get(mask.id) || lockedFirst || mask.approxBox;
      if (!anchor) {
        continue;
      }
      const shifted = shiftAndClipBox(anchor, transform.shiftX, transform.shiftY);
      if (!shifted) {
        continue;
      }
      detections.push(
        Object.freeze({
          id: mask.id,
          target: mask.target,
          box: shifted,
          score: transform.score,
          detector: this.name,
        })
      );
    }
    return Object.freeze({
      detector: this.name,
      detections: Object.freeze(detections),
      durationMs: performance.now() - startMs,
      ok: true,
    });
  }
}

/**
 * Pluggable registry mapping detector names (`static`, `scene_shift`, `onnx`, `http`, ...) to locator backends.
 */
class MaskLocatorRegistry {
  constructor() {
    /** @type {Map<string, MaskLocatorBackend>} */
    this._backends = new Map();
  }

  /**
   * Returns true when a locator backend is registered under `name`.
   *
   * @param {string} name - Detector name.
   * @returns {boolean}
   */
  has(name) {
    return this._backends.has(name);
  }

  /**
   * Registers or replaces a locator backend under `name`.
   *
   * @param {string} name - Detector name.
   * @param {MaskLocatorBackend} backend - Locator backend implementation.
   * @returns {this}
   */
  register(name, backend) {
    this._backends.set(name, assertMaskLocatorBackend(backend));
    return this;
  }

  /**
   * Retrieves the locator backend registered under `name`, or `undefined` if absent.
   *
   * @param {string} name - Detector name.
   * @returns {MaskLocatorBackend|undefined}
   */
  get(name) {
    return this._backends.get(name);
  }
}

/**
 * Constructs a `MaskLocatorRegistry` pre-populated with the built-in zero-ML `static` and `scene_shift` backends.
 *
 * @returns {MaskLocatorRegistry}
 */
function createDefaultMaskLocators() {
  const staticLocator = new StaticMaskLocator();
  const sceneShiftLocator = new SceneShiftMaskLocator();
  return new MaskLocatorRegistry()
    .register(staticLocator.name, staticLocator)
    .register(sceneShiftLocator.name, sceneShiftLocator);
}

module.exports = {
  StaticMaskLocator,
  SceneShiftMaskLocator,
  MaskLocatorRegistry,
  createDefaultMaskLocators,
};
