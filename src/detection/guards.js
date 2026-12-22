// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure privacy-mask guard and arbitration helpers: zero-allocation monochrome IR chroma detection,
 * reference aspect-ratio/area drift filtering, IR confidence boosting, and hybrid scene_shift + ONNX arbitration.
 */
'use strict';

const {MASK_DETECTORS, MASK_IR_MODES, DEFAULT_MASK_PROBE_INTERVAL_SECS} = require('../infra/config');

/** @typedef {import('../infra/config/camera-config').MaskTrackingConfig} MaskTrackingConfig */
/** @typedef {import('../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {readonly [number, number, number, number]} NormalizedBox */

const YUV420_TOTAL_NUMERATOR = 3;
const YUV420_TOTAL_DIVISOR = 2;
const CHROMA_NEUTRAL = 128;
const CHROMA_PLANE_DIVISOR = 4;
const IR_SAMPLE_GRID_AXIS = 16;
const HALF_SAMPLE_OFFSET = 0.5;
const IR_CHROMA_MAX_DEVIATION = 2.5;
const MAX_EFFECTIVE_CONFIDENCE = 0.99;
const HYBRID_AGREE_IOU = 0.15;
const HYBRID_OVERRIDE_MARGIN = 0.15;
const MIN_POSITIVE_EXTENT = 1e-6;
const MIN_POLYGON_POINTS = 3;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const GRACE_RETRY_INTERVAL_MS = DEFAULT_MASK_PROBE_INTERVAL_SECS * MS_PER_SECOND;
const MASK_OUTAGE_RETRY_INTERVAL_MS = SECONDS_PER_MINUTE * MS_PER_SECOND;
const SCORE_LOG_DECIMALS = 2;
const BOX_LOG_DECIMALS = 3;
const PROBE_INTERVAL_OFF_LABEL = 'off (scene-change only)';
/** @type {ReadonlySet<string>} */
const SHAPE_CONSTRAINED_DETECTORS = Object.freeze(
  new Set([MASK_DETECTORS.ONNX, MASK_DETECTORS.HYBRID, MASK_DETECTORS.HTTP])
);

/**
 * Resolves the effective steady-state probe retry interval in milliseconds while `STABLE`, returning `0` when
 * periodic polling is disabled (`probe_interval_secs: 0`) and neither outage nor `GRACE` recovery is active.
 *
 * @param {number} probeIntervalMs - Configured `probe_interval_secs` in milliseconds (`0` disables polling).
 * @param {boolean} inGrace - True when at least one mask record is currently in `GRACE`.
 * @param {boolean} probeErrorPending - True when the most recent probe ended with a locator error.
 * @returns {number}
 */
function resolveStableProbeIntervalMs(probeIntervalMs, inGrace, probeErrorPending) {
  if (probeIntervalMs > 0) {
    return probeIntervalMs;
  }
  if (probeErrorPending) {
    return MASK_OUTAGE_RETRY_INTERVAL_MS;
  }
  return inGrace ? GRACE_RETRY_INTERVAL_MS : 0;
}

/**
 * Formats a millisecond duration cleanly as `Nm` (exact minutes) or `Ns` for diagnostic logs.
 *
 * @param {number} ms - Duration in milliseconds.
 * @returns {string}
 */
function formatMaskDuration(ms) {
  const secs = Math.round(ms / MS_PER_SECOND);
  if (secs >= SECONDS_PER_MINUTE && secs % SECONDS_PER_MINUTE === 0) {
    return String(secs / SECONDS_PER_MINUTE) + 'm';
  }
  return String(secs) + 's';
}

/**
 * Formats a privacy-mask probe interval in milliseconds, rendering `0` as `off (scene-change only)`.
 *
 * @param {number} ms - Probe interval in milliseconds (`0` disables steady-state polling).
 * @returns {string}
 */
function formatMaskProbeInterval(ms) {
  return ms <= 0 ? PROBE_INTERVAL_OFF_LABEL : formatMaskDuration(ms);
}

/**
 * Formats a mask's configured geometry for startup INFO logs (`polygon(N pts)`, `box[x,y,w,h]`, or `auto`).
 *
 * @param {PrivacyMaskConfig} maskCfg - Resolved privacy mask configuration.
 * @returns {string}
 */
function formatMaskShapeForLog(maskCfg) {
  if (maskCfg.polygon && maskCfg.polygon.length >= MIN_POLYGON_POINTS) {
    return 'polygon(' + String(maskCfg.polygon.length) + ' pts)';
  }
  if (maskCfg.approxBox) {
    const b = maskCfg.approxBox;
    return (
      'box[' +
      b[0].toFixed(BOX_LOG_DECIMALS) +
      ',' +
      b[1].toFixed(BOX_LOG_DECIMALS) +
      ',' +
      b[2].toFixed(BOX_LOG_DECIMALS) +
      ',' +
      b[3].toFixed(BOX_LOG_DECIMALS) +
      ']'
    );
  }
  return 'auto';
}

/**
 * Formats startup INFO log lines summarizing the camera's privacy-mask tracking parameters, cache restore status,
 * and each configured mask's effective settings.
 *
 * @param {MaskTrackingConfig} tracking - Camera mask tracking configuration.
 * @param {ReadonlyArray<{ config: PrivacyMaskConfig, status: string }>} records - Runtime mask records.
 * @param {number} restoredCount - Count of masks restored from persisted cache.
 * @returns {Readonly<{ summary: string, details: ReadonlyArray<string> }>}
 */
function formatMaskStartupLogs(tracking, records, restoredCount) {
  const total = records.length;
  const noun = total === 1 ? 'mask' : 'masks';
  const cacheTag = restoredCount > 0 ? 'restored (' + String(restoredCount) + '/' + String(total) + ')' : 'cold';
  const irTag =
    tracking.irMode === MASK_IR_MODES.BOOST
      ? 'boost(+' + tracking.irConfidenceBoost.toFixed(SCORE_LOG_DECIMALS) + ')'
      : tracking.irMode;
  const summary =
    'loaded ' +
    String(total) +
    ' privacy ' +
    noun +
    ' (settle=' +
    formatMaskDuration(tracking.settleMs) +
    ', probe=' +
    formatMaskProbeInterval(tracking.probeIntervalMs) +
    ', miss=' +
    String(tracking.missThreshold) +
    ', ir=' +
    irTag +
    ', debug_overlay=' +
    tracking.debugOverlay +
    ', cache=' +
    cacheTag +
    ')';
  const details = records.map((rec) => {
    const m = rec.config;
    return (
      'privacy mask "' +
      m.id +
      '": target=' +
      m.target +
      ', detector=' +
      m.detector +
      ', min_confidence=' +
      m.minConfidence.toFixed(SCORE_LOG_DECIMALS) +
      ', cover=' +
      m.cover +
      ', frigate=' +
      m.frigateMask +
      ', scope=' +
      m.searchScope +
      ', max_instances=' +
      String(m.maxInstances) +
      ', padding=' +
      m.padding.toFixed(SCORE_LOG_DECIMALS) +
      ', shape=' +
      formatMaskShapeForLog(m) +
      ', status=' +
      rec.status
    );
  });
  return Object.freeze({summary, details: Object.freeze(details)});
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two normalized `[x, y, w, h]` rectangles.
 *
 * @param {NormalizedBox} boxA - First normalized box.
 * @param {NormalizedBox} boxB - Second normalized box.
 * @returns {number}
 */
function computeNormalizedIoU(boxA, boxB) {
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
  return union > 0 ? Math.min(1, Math.max(0, inter / union)) : 0;
}

/**
 * Detects whether a raw `YUV420p` frame is monochrome IR night vision by sampling a `16x16` grid across
 * both chroma (`U` and `V`) planes with zero heap allocations.
 *
 * @param {Uint8Array} yuvFrame - Raw YUV420p buffer (`width * height * 1.5` bytes).
 * @param {number} width - Frame width in pixels.
 * @param {number} height - Frame height in pixels.
 * @returns {boolean}
 */
function isMonochromeIrFrame(yuvFrame, width, height) {
  if (!yuvFrame || width <= 0 || height <= 0) {
    return false;
  }
  const yBytes = width * height;
  const requiredBytes = Math.floor((yBytes * YUV420_TOTAL_NUMERATOR) / YUV420_TOTAL_DIVISOR);
  if (yuvFrame.length < requiredBytes) {
    return false;
  }
  const cw = width >> 1;
  const ch = height >> 1;
  const uvBytes = Math.floor(yBytes / CHROMA_PLANE_DIVISOR);
  if (cw <= 0 || ch <= 0 || uvBytes <= 0) {
    return false;
  }
  const uBase = yBytes;
  const vBase = yBytes + uvBytes;
  let totalDev = 0;
  let samples = 0;
  for (let sy = 0; sy < IR_SAMPLE_GRID_AXIS; sy++) {
    const cy = Math.floor(((sy + HALF_SAMPLE_OFFSET) * ch) / IR_SAMPLE_GRID_AXIS);
    const rowOff = cy * cw;
    for (let sx = 0; sx < IR_SAMPLE_GRID_AXIS; sx++) {
      const cx = Math.floor(((sx + HALF_SAMPLE_OFFSET) * cw) / IR_SAMPLE_GRID_AXIS);
      const off = rowOff + cx;
      totalDev += Math.abs(yuvFrame[uBase + off] - CHROMA_NEUTRAL) + Math.abs(yuvFrame[vBase + off] - CHROMA_NEUTRAL);
      samples += 2;
    }
  }
  return samples > 0 && totalDev / samples <= IR_CHROMA_MAX_DEVIATION;
}

/**
 * Resolves the effective minimum detection confidence for a mask on the current frame, adding
 * `tracking.irConfidenceBoost` (capped at `0.99`) on monochrome IR frames when `irMode === "boost"`.
 *
 * @param {PrivacyMaskConfig} maskConfig - Resolved privacy mask configuration.
 * @param {MaskTrackingConfig} tracking - Resolved camera mask_tracking configuration.
 * @param {boolean} isIr - Whether the current frame is monochrome IR.
 * @returns {number}
 */
function resolveEffectiveMinConfidence(maskConfig, tracking, isIr) {
  if (
    !isIr ||
    tracking.irMode !== MASK_IR_MODES.BOOST ||
    (maskConfig.detector !== MASK_DETECTORS.ONNX && maskConfig.detector !== MASK_DETECTORS.HYBRID)
  ) {
    return maskConfig.minConfidence;
  }
  return Math.min(MAX_EFFECTIVE_CONFIDENCE, maskConfig.minConfidence + tracking.irConfidenceBoost);
}

/**
 * Returns true when `box` satisfies `maskConfig`'s configured aspect-ratio and area drift limits relative
 * to its configured `approxBox` (in pixel dimensions). Anchor-only detectors (`static`, `scene_shift`) and
 * masks without `approxBox` always pass.
 *
 * @param {NormalizedBox} box - Normalized candidate box `[x, y, w, h]`.
 * @param {PrivacyMaskConfig} maskConfig - Resolved privacy mask configuration.
 * @param {{ width: number, height: number }} dims - Frame dimensions in pixels.
 * @returns {boolean}
 */
function matchesShapeConstraints(box, maskConfig, dims) {
  if (!maskConfig.approxBox || !SHAPE_CONSTRAINED_DETECTORS.has(maskConfig.detector)) {
    return true;
  }
  const maxAspect = maskConfig.maxAspectRatioDrift;
  const maxArea = maskConfig.maxAreaRatioDrift;
  if (maxAspect <= 0 && maxArea <= 0) {
    return true;
  }
  const w = dims.width > 0 ? dims.width : 1;
  const h = dims.height > 0 ? dims.height : 1;
  const hintW = maskConfig.approxBox[2] * w;
  const hintH = maskConfig.approxBox[3] * h;
  const detW = box[2] * w;
  const detH = box[3] * h;
  if (
    hintW <= MIN_POSITIVE_EXTENT ||
    hintH <= MIN_POSITIVE_EXTENT ||
    detW <= MIN_POSITIVE_EXTENT ||
    detH <= MIN_POSITIVE_EXTENT
  ) {
    return false;
  }
  if (maxAspect > 0) {
    const hintAspect = hintW / hintH;
    const detAspect = detW / detH;
    const ratio = detAspect >= hintAspect ? detAspect / hintAspect : hintAspect / detAspect;
    if (ratio > maxAspect) {
      return false;
    }
  }
  if (maxArea > 0) {
    const hintArea = hintW * hintH;
    const detArea = detW * detH;
    const ratio = detArea >= hintArea ? detArea / hintArea : hintArea / detArea;
    if (ratio > maxArea) {
      return false;
    }
  }
  return true;
}

/**
 * Picks the highest-scoring qualifying ONNX detection for a single hybrid mask record.
 *
 * @param {PrivacyMaskConfig} maskCfg - Mask configuration.
 * @param {ReadonlyArray<import('./locators/contract').MaskDetection>} onnxDets - Raw ONNX detections.
 * @param {{
 *   minConfidence: number,
 *   dims: { width: number, height: number },
 *   filterFn: (det: import('./locators/contract').MaskDetection, cfg: PrivacyMaskConfig) => boolean,
 * }} ctx - Matching context.
 * @returns {import('./locators/contract').MaskDetection[]}
 */
function collectHybridOnnxMatches(maskCfg, onnxDets, ctx) {
  /** @type {import('./locators/contract').MaskDetection[]} */
  const matches = [];
  for (let i = 0; i < onnxDets.length; i++) {
    const det = onnxDets[i];
    if (det && det.score >= ctx.minConfidence && ctx.filterFn(det, maskCfg)) {
      matches.push(det);
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return matches;
}

/**
 * Arbitrates between `scene_shift` background registration and `onnx` semantic detections for `hybrid` masks:
 * prefers `onnx` when it agrees with `scene_shift` or clears the override margin, rejects borderline far jumps
 * in favor of `scene_shift`, and falls back to `scene_shift` when `onnx` misses (TV off or IR glare).
 *
 * @param {ReadonlyArray<{ config: PrivacyMaskConfig }>} records - Hybrid mask runtime records.
 * @param {{
 *   onnxDetections: ReadonlyArray<import('./locators/contract').MaskDetection>,
 *   shiftDetections: ReadonlyArray<import('./locators/contract').MaskDetection>,
 * }} sources - Detections from ONNX and scene_shift locators.
 * @param {{
 *   tracking: MaskTrackingConfig,
 *   isIr: boolean,
 *   dims: { width: number, height: number },
 *   filterFn: (det: import('./locators/contract').MaskDetection, cfg: PrivacyMaskConfig) => boolean,
 * }} ctx - Probe arbitration context.
 * @returns {{
 *   detections: ReadonlyArray<import('./locators/contract').MaskDetection>,
 *   onnxConfirmedIds: ReadonlySet<string>,
 * }}
 */
function arbitrateHybridDetections(records, sources, ctx) {
  /** @type {Map<string, import('./locators/contract').MaskDetection>} */
  const shiftById = new Map();
  for (let i = 0; i < sources.shiftDetections.length; i++) {
    const det = sources.shiftDetections[i];
    if (det && det.id) {
      shiftById.set(det.id, det);
    }
  }

  /** @type {import('./locators/contract').MaskDetection[]} */
  const selected = [];
  /** @type {Set<string>} */
  const onnxConfirmedIds = new Set();

  for (let i = 0; i < records.length; i++) {
    const maskCfg = records[i].config;
    const effectiveMin = resolveEffectiveMinConfidence(maskCfg, ctx.tracking, ctx.isIr);
    const onnxMatches = collectHybridOnnxMatches(maskCfg, sources.onnxDetections, {
      minConfidence: effectiveMin,
      dims: ctx.dims,
      filterFn: ctx.filterFn,
    });
    const shiftDet = shiftById.get(maskCfg.id) || null;
    const bestOnnx = onnxMatches.length > 0 ? onnxMatches[0] : null;

    if (bestOnnx) {
      const agreesWithShift = !shiftDet || computeNormalizedIoU(bestOnnx.box, shiftDet.box) >= HYBRID_AGREE_IOU;
      const strongOverride =
        bestOnnx.score >= Math.min(MAX_EFFECTIVE_CONFIDENCE, effectiveMin + HYBRID_OVERRIDE_MARGIN);
      if (agreesWithShift || strongOverride) {
        for (let j = 0; j < onnxMatches.length; j++) {
          const det = onnxMatches[j];
          selected.push(det.detector ? det : Object.freeze({...det, detector: MASK_DETECTORS.ONNX}));
        }
        onnxConfirmedIds.add(maskCfg.id);
        continue;
      }
    }
    if (shiftDet) {
      selected.push(
        shiftDet.detector === MASK_DETECTORS.SCENE_SHIFT
          ? shiftDet
          : Object.freeze({...shiftDet, detector: MASK_DETECTORS.SCENE_SHIFT})
      );
    }
  }

  return {
    detections: Object.freeze(selected),
    onnxConfirmedIds,
  };
}

/**
 * Builds the frozen merged `MaskLocateResult` for a `hybrid` probe pass preserving ONNX telemetry/candidates.
 *
 * @param {import('./locators/contract').MaskLocateResult|null} shiftRes - scene_shift result.
 * @param {import('./locators/contract').MaskLocateResult|null} onnxRes - ONNX result.
 * @param {ReadonlyArray<import('./locators/contract').MaskDetection>} detections - Arbitrated detections.
 * @returns {import('./locators/contract').MaskLocateResult}
 */
function buildMergedHybridResult(shiftRes, onnxRes, detections) {
  const durationMs = (shiftRes ? shiftRes.durationMs : 0) + (onnxRes ? onnxRes.durationMs : 0);
  /** @type {Record<string, unknown>} */
  const out = {detector: MASK_DETECTORS.HYBRID, detections, durationMs, ok: true};
  if (onnxRes && onnxRes.error) {
    out.error = onnxRes.error;
  }
  if (onnxRes && onnxRes.topScores) {
    out.topScores = onnxRes.topScores;
  }
  if (onnxRes && onnxRes.candidates) {
    out.candidates = onnxRes.candidates;
  }
  return /** @type {import('./locators/contract').MaskLocateResult} */ (Object.freeze(out));
}

/**
 * Runs both `scene_shift` and `onnx` locators for a `hybrid` mask group and merges their results via
 * `arbitrateHybridDetections()`, returning any daylight `scene_shift` backend eligible for anchor rebasing.
 *
 * @param {ReadonlyArray<{ config: PrivacyMaskConfig }>} records - Hybrid group runtime records.
 * @param {{
 *   isIr: boolean,
 *   tracking: MaskTrackingConfig,
 *   dims: { width: number, height: number },
 *   req: import('./locators/contract').MaskLocateRequest,
 *   resolveLocator: (name: string) => import('./locators/contract').MaskLocatorBackend|undefined,
 *   invokeLocator: (
 *     backend: import('./locators/contract').MaskLocatorBackend,
 *     req: import('./locators/contract').MaskLocateRequest
 *   ) => Promise<import('./locators/contract').MaskLocateResult|null>,
 *   filterFn: (det: import('./locators/contract').MaskDetection, cfg: PrivacyMaskConfig) => boolean,
 *   warnMissing: (name: string) => void,
 * }} ctx - Dispatch context.
 * @returns {Promise<{
 *   result: import('./locators/contract').MaskLocateResult|null,
 *   holdOnly: boolean,
 *   rebaseShiftBackend: import('./locators/contract').MaskLocatorBackend|null,
 * }>}
 */
async function dispatchHybridGroup(records, ctx) {
  const shiftBackend = ctx.resolveLocator(MASK_DETECTORS.SCENE_SHIFT) || null;
  const onnxBackend = ctx.resolveLocator(MASK_DETECTORS.ONNX) || null;
  if (!shiftBackend && !onnxBackend) {
    ctx.warnMissing(MASK_DETECTORS.HYBRID);
    return {result: null, holdOnly: false, rebaseShiftBackend: null};
  }
  const shiftRes = shiftBackend ? await ctx.invokeLocator(shiftBackend, ctx.req) : null;
  const onnxRes = onnxBackend ? await ctx.invokeLocator(onnxBackend, ctx.req) : null;
  const shiftDetections = shiftRes && shiftRes.ok ? shiftRes.detections : null;
  const onnxDetections = onnxRes && onnxRes.ok ? onnxRes.detections : null;
  if (!shiftDetections && !onnxDetections) {
    return {result: onnxRes || shiftRes, holdOnly: false, rebaseShiftBackend: null};
  }
  const arb = arbitrateHybridDetections(
    records,
    {
      onnxDetections: onnxDetections || Object.freeze([]),
      shiftDetections: shiftDetections || Object.freeze([]),
    },
    {tracking: ctx.tracking, isIr: ctx.isIr, dims: ctx.dims, filterFn: ctx.filterFn}
  );
  const canRebase =
    !ctx.isIr &&
    arb.onnxConfirmedIds.size > 0 &&
    Boolean(shiftBackend && typeof shiftBackend.rebaseReference === 'function');
  return {
    result: buildMergedHybridResult(shiftRes, onnxRes, arb.detections),
    holdOnly: false,
    rebaseShiftBackend: canRebase ? shiftBackend : null,
  };
}

/**
 * Dispatches one detector group during `PrivacyMaskTracker.runProbe()`, applying monochrome IR policies
 * (`hold`, `scene_shift`, `boost`, `off`) and `hybrid` (`scene_shift` + `onnx`) arbitration.
 *
 * @param {string} detectorName - Configured group detector (`static`, `scene_shift`, `onnx`, `hybrid`, `http`).
 * @param {ReadonlyArray<{ config: PrivacyMaskConfig }>} records - Group runtime records.
 * @param {{
 *   isIr: boolean,
 *   tracking: MaskTrackingConfig,
 *   dims: { width: number, height: number },
 *   req: import('./locators/contract').MaskLocateRequest,
 *   resolveLocator: (name: string) => import('./locators/contract').MaskLocatorBackend|undefined,
 *   invokeLocator: (
 *     backend: import('./locators/contract').MaskLocatorBackend,
 *     req: import('./locators/contract').MaskLocateRequest
 *   ) => Promise<import('./locators/contract').MaskLocateResult|null>,
 *   filterFn: (det: import('./locators/contract').MaskDetection, cfg: PrivacyMaskConfig) => boolean,
 *   warnMissing: (name: string) => void,
 * }} ctx - Dispatch context.
 * @returns {Promise<{
 *   result: import('./locators/contract').MaskLocateResult|null,
 *   holdOnly: boolean,
 *   rebaseShiftBackend: import('./locators/contract').MaskLocatorBackend|null,
 * }>}
 */
async function dispatchDetectorGroup(detectorName, records, ctx) {
  const isObjectDetector = detectorName === MASK_DETECTORS.ONNX || detectorName === MASK_DETECTORS.HYBRID;
  if (ctx.isIr && isObjectDetector) {
    if (ctx.tracking.irMode === MASK_IR_MODES.HOLD) {
      return {result: null, holdOnly: true, rebaseShiftBackend: null};
    }
    if (ctx.tracking.irMode === MASK_IR_MODES.SCENE_SHIFT) {
      const shiftBackend = ctx.resolveLocator(MASK_DETECTORS.SCENE_SHIFT);
      if (!shiftBackend) {
        return {result: null, holdOnly: true, rebaseShiftBackend: null};
      }
      return {result: await ctx.invokeLocator(shiftBackend, ctx.req), holdOnly: false, rebaseShiftBackend: null};
    }
  }
  if (detectorName === MASK_DETECTORS.HYBRID) {
    return dispatchHybridGroup(records, ctx);
  }
  const backend = ctx.resolveLocator(detectorName);
  if (!backend) {
    ctx.warnMissing(detectorName);
    return {result: null, holdOnly: false, rebaseShiftBackend: null};
  }
  const canDeferHttpRebase = detectorName === MASK_DETECTORS.HTTP && typeof backend.rebaseReference === 'function';
  const req = canDeferHttpRebase ? Object.freeze({...ctx.req, deferFallbackRebase: true}) : ctx.req;
  const result = await ctx.invokeLocator(backend, req);
  const rebaseShiftBackend =
    canDeferHttpRebase && result && result.ok && result.detector === MASK_DETECTORS.HTTP ? backend : null;
  return {result, holdOnly: false, rebaseShiftBackend};
}

/**
 * Merges base shift-capable masks with a confirmed rebase group's masks without duplicates so sibling `scene_shift`
 * anchors and fallback-capable `http` masks stay anchored together across reference rebases.
 *
 * @param {ReadonlyArray<PrivacyMaskConfig>} baseMasks - Camera's shift-capable masks.
 * @param {ReadonlyArray<{ config: PrivacyMaskConfig }>|undefined} records - Confirmed detector group records.
 * @returns {ReadonlyArray<PrivacyMaskConfig>}
 */
function collectRebaseMasks(baseMasks, records) {
  if (!records || records.length === 0) {
    return baseMasks;
  }
  const seen = new Set(baseMasks.map((mask) => mask.id));
  const merged = [...baseMasks];
  for (const rec of records) {
    if (!seen.has(rec.config.id)) {
      seen.add(rec.config.id);
      merged.push(rec.config);
    }
  }
  return Object.freeze(merged);
}

module.exports = {
  MASK_OUTAGE_RETRY_INTERVAL_MS,
  resolveStableProbeIntervalMs,
  isMonochromeIrFrame,
  resolveEffectiveMinConfidence,
  matchesShapeConstraints,
  collectRebaseMasks,
  dispatchDetectorGroup,
  formatMaskDuration,
  formatMaskProbeInterval,
  formatMaskStartupLogs,
};
