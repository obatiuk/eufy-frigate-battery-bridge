// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Isolated child_process.fork() Layer 1 ONNX worker implementing the locked NanoDet-Plus-m_416
 * contract: BT.709 YUV420p -> centered 416x416 BGR letterbox Float32Array, onnxruntime-web WASM
 * SIMD inference without CPU memory arena, GFL reg_max=7 decoding, COCO-80 lookup, and per-class NMS.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** @typedef {readonly [number, number, number, number]} NormalizedBox */

/**
 * @typedef {Readonly<{
 *   target: string,
 *   classId: number,
 *   score: number,
 *   box: NormalizedBox,
 * }>} WorkerDetection
 */

/**
 * @typedef {Readonly<{
 *   data: Float32Array,
 *   ratio: number,
 *   padX: number,
 *   padY: number,
 *   newW: number,
 *   newH: number,
 *   inputSize: number,
 * }>} NanodetPreprocessResult
 */

/**
 * @typedef {Readonly<{
 *   srcW: number,
 *   srcH: number,
 *   ratio: number,
 *   padX: number,
 *   padY: number,
 *   inputSize: number,
 * }>} NanodetFrameMeta
 */

/**
 * @typedef {{
 *   classThresholds?: ReadonlyMap<number, number>,
 *   minConfidence?: number,
 *   nmsIouThreshold?: number,
 *   bestScoresOut?: Record<string, number>,
 *   bestCandidatesOut?: WorkerDetection[],
 * }} NanodetDecodeOptions
 */

/**
 * @typedef {{
 *   target: string,
 *   minConfidence: number,
 * }} WorkerTargetSpec
 */

/**
 * @typedef {{
 *   width: number,
 *   height: number,
 *   frame: Uint8Array,
 *   targets: ReadonlyArray<WorkerTargetSpec>,
 * }} WorkerInferRequest
 */

/**
 * @typedef {{
 *   type: string,
 *   data: Float32Array,
 *   dims: number[],
 * }} OrtTensorLike
 */

/**
 * @typedef {{
 *   data: ArrayLike<number>,
 *   dims: readonly number[],
 * }} OrtOutputTensorLike
 */

/**
 * @typedef {{
 *   inputNames: readonly string[],
 *   outputNames: readonly string[],
 *   run: (feeds: Record<string, OrtTensorLike>) => Promise<Record<string, OrtOutputTensorLike>>,
 *   release: () => Promise<void>,
 * }} OrtSessionLike
 */

/**
 * @typedef {{
 *   env: {wasm: {simd: boolean, numThreads: number}},
 *   Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensorLike,
 *   InferenceSession: {
 *     create: (modelPath: string, opts: Record<string, unknown>) => Promise<OrtSessionLike>,
 *   },
 * }} OrtRuntimeLike
 */

/**
 * @typedef {{
 *   loadOrt?: () => OrtRuntimeLike,
 *   cpuCount?: number,
 * }} OnnxWorkerSessionOptions
 */

const ORT_MODULE_NAME = 'onnxruntime-web';
const DEFAULT_MODEL_FILENAME = 'nanodet-plus-m_416.onnx';
const DEFAULT_CONTAINER_MODEL_PATH = '/app/models/' + DEFAULT_MODEL_FILENAME;
const EXECUTION_PROVIDER_WASM = 'wasm';
const GRAPH_OPT_LEVEL_ALL = 'all';
const ORT_LOG_SEVERITY_ERROR = 3;
const MAX_WASM_THREADS = 2;
const FLOAT32_TENSOR_TYPE = 'float32';
const DEFAULT_INPUT_NAME = 'data';
const DEFAULT_OUTPUT_NAME = 'output';

const MODEL_INPUT_SIZE = 416;
const MODEL_INPUT_CHANNELS = 3;
const MODEL_INPUT_AREA = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
const MODEL_INPUT_ELEMENTS = MODEL_INPUT_CHANNELS * MODEL_INPUT_AREA;

const NANODET_MEAN_B = 103.53;
const NANODET_MEAN_G = 116.28;
const NANODET_MEAN_R = 123.675;
const NANODET_STD_B = 57.375;
const NANODET_STD_G = 57.12;
const NANODET_STD_R = 58.395;
/** @type {readonly [number, number, number]} */
const NANODET_MEAN = Object.freeze([NANODET_MEAN_B, NANODET_MEAN_G, NANODET_MEAN_R]);
/** @type {readonly [number, number, number]} */
const NANODET_STD = Object.freeze([NANODET_STD_B, NANODET_STD_G, NANODET_STD_R]);
const NANODET_PAD_B = -NANODET_MEAN_B / NANODET_STD_B;
const NANODET_PAD_G = -NANODET_MEAN_G / NANODET_STD_G;
const NANODET_PAD_R = -NANODET_MEAN_R / NANODET_STD_R;

const NANODET_STRIDE_8 = 8;
const NANODET_STRIDE_16 = 16;
const NANODET_STRIDE_32 = 32;
const NANODET_STRIDE_64 = 64;
const NANODET_STRIDES = Object.freeze([NANODET_STRIDE_8, NANODET_STRIDE_16, NANODET_STRIDE_32, NANODET_STRIDE_64]);
const NANODET_NUM_CLASSES = 80;
const NANODET_REG_MAX = 7;
const NANODET_REG_BINS = NANODET_REG_MAX + 1;
const NANODET_REG_SIDES = 4;
const NANODET_ROW_STRIDE = NANODET_NUM_CLASSES + NANODET_REG_SIDES * NANODET_REG_BINS;
const NANODET_TOTAL_ANCHORS = 3598;
const REG_SIDE_TOP_OFFSET = NANODET_REG_BINS;
const REG_SIDE_RIGHT_OFFSET = NANODET_REG_BINS * 2;
const REG_SIDE_BOTTOM_OFFSET = REG_SIDE_RIGHT_OFFSET + NANODET_REG_BINS;
const DEFAULT_MIN_CONFIDENCE = 0.4;
const CANDIDATE_MIN_CONFIDENCE = 0.15;
const DEFAULT_NMS_IOU_THRESHOLD = 0.45;
const MIN_BOX_EXTENT = 1e-4;

// BT.709 limited-range (tv) YUV420p -> full-range RGB constants.
const MAX_BYTE = 255;
const TV_LUMA_OFFSET = 16;
const TV_LUMA_SPAN = 219;
const TV_CHROMA_OFFSET = 128;
const TV_CHROMA_HALF_SPAN = 112;
const BT709_KR = 0.2126;
const BT709_KG = 0.7152;
const BT709_KB = 0.0722;
const YUV_Y_SCALE = MAX_BYTE / TV_LUMA_SPAN;
const YUV_CHROMA_SCALE = MAX_BYTE / TV_CHROMA_HALF_SPAN;
const YUV_V_TO_R = YUV_CHROMA_SCALE * (1 - BT709_KR);
const YUV_U_TO_G = YUV_CHROMA_SCALE * ((BT709_KB * (1 - BT709_KB)) / BT709_KG);
const YUV_V_TO_G = YUV_CHROMA_SCALE * ((BT709_KR * (1 - BT709_KR)) / BT709_KG);
const YUV_U_TO_B = YUV_CHROMA_SCALE * (1 - BT709_KB);
const HALF_PIXEL = 0.5;
const CHROMA_SUBSAMPLE = 2;
const YUV420_NUMERATOR = 3;

const IPC_TYPES = Object.freeze({
  INIT: 'init',
  READY: 'ready',
  INFER: 'infer',
  RESULT: 'result',
  SHUTDOWN: 'shutdown',
  SHUTDOWN_ACK: 'shutdown_ack',
  ERROR: 'error',
});

// Standard 80-class COCO detector label table indexed 0..79 (tv=62, laptop=63).
const COCO_LABEL_GROUPS = Object.freeze([
  'person|bicycle|car|motorcycle|airplane|bus|train|truck|boat|traffic light',
  'fire hydrant|stop sign|parking meter|bench|bird|cat|dog|horse|sheep|cow',
  'elephant|bear|zebra|giraffe|backpack|umbrella|handbag|tie|suitcase|frisbee',
  'skis|snowboard|sports ball|kite|baseball bat|baseball glove|skateboard|surfboard|tennis racket|bottle',
  'wine glass|cup|fork|knife|spoon|bowl|banana|apple|sandwich|orange',
  'broccoli|carrot|hot dog|pizza|donut|cake|chair|couch|potted plant|bed',
  'dining table|toilet|tv|laptop|mouse|remote|keyboard|cell phone|microwave|oven',
  'toaster|sink|refrigerator|book|clock|vase|scissors|teddy bear|hair drier|toothbrush',
]);
const COCO_80_LABELS = Object.freeze(COCO_LABEL_GROUPS.flatMap((group) => group.split('|')));

/** @type {ReadonlyMap<string, number>} */
const COCO_LABEL_INDEX_MAP = new Map(COCO_80_LABELS.map((label, idx) => [label, idx]));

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
 * Clamps a floating-point RGB channel value into `[0, 255]`.
 *
 * @param {number} val - Raw channel value.
 * @returns {number}
 */
function clampByte(val) {
  return val <= 0 ? 0 : val >= MAX_BYTE ? MAX_BYTE : val;
}

/**
 * Resolves a configured target label to its 0-based COCO-80 class index, or `-1` if unknown.
 *
 * @param {unknown} target - Target label string (e.g. `'tv'`, `'laptop'`).
 * @returns {number}
 */
function resolveCocoClassId(target) {
  if (typeof target !== 'string') {
    return -1;
  }
  const normalized = target.trim().toLowerCase();
  if (!normalized) {
    return -1;
  }
  const idx = COCO_LABEL_INDEX_MAP.get(normalized);
  return idx === undefined ? -1 : idx;
}

/**
 * Bilinearly samples a single-plane `Uint8Array` image at floating-point coordinates `(fx, fy)`.
 *
 * @param {Uint8Array} plane - Planar byte buffer.
 * @param {{ offset: number, width: number, height: number }} dims - Plane offset and dimensions.
 * @param {{ fx: number, fy: number }} coords - Floating-point sample coordinates.
 * @returns {number}
 */
function samplePlaneBilinear(plane, dims, coords) {
  const maxX = dims.width - 1;
  const maxY = dims.height - 1;
  const cx = coords.fx <= 0 ? 0 : coords.fx >= maxX ? maxX : coords.fx;
  const cy = coords.fy <= 0 ? 0 : coords.fy >= maxY ? maxY : coords.fy;
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = x0 < maxX ? x0 + 1 : maxX;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const dx = cx - x0;
  const dy = cy - y0;
  const row0 = dims.offset + y0 * dims.width;
  const row1 = dims.offset + y1 * dims.width;
  const top = plane[row0 + x0] * (1 - dx) + plane[row0 + x1] * dx;
  const bot = plane[row1 + x0] * (1 - dx) + plane[row1 + x1] * dx;
  return top * (1 - dy) + bot * dy;
}

/**
 * Preprocesses a clean limited-range BT.709 `YUV420p` frame into a centered aspect-preserving `416x416`
 * BGR CHW `Float32Array` normalized with NanoDet-Plus ImageNet mean/std and `-mean / std` letterbox borders.
 *
 * @param {Uint8Array} yuvFrame - Raw `YUV420p` frame (`width * height * 3 / 2` bytes).
 * @param {{ width: number, height: number }} dims - Source frame dimensions.
 * @param {Float32Array} [outBuf] - Optional reusable output buffer of length `3 * 416 * 416`.
 * @returns {NanodetPreprocessResult}
 */
function preprocessYuvToNanodetTensor(yuvFrame, dims, outBuf) {
  const srcW = dims.width;
  const srcH = dims.height;
  const requiredBytes = (srcW * srcH * YUV420_NUMERATOR) / CHROMA_SUBSAMPLE;
  if (!yuvFrame || srcW <= 0 || srcH <= 0 || yuvFrame.length < requiredBytes) {
    throw new Error('invalid YUV420p frame dimensions or buffer length');
  }

  const out = outBuf && outBuf.length === MODEL_INPUT_ELEMENTS ? outBuf : new Float32Array(MODEL_INPUT_ELEMENTS);
  out.fill(NANODET_PAD_B, 0, MODEL_INPUT_AREA);
  out.fill(NANODET_PAD_G, MODEL_INPUT_AREA, MODEL_INPUT_AREA * 2);
  out.fill(NANODET_PAD_R, MODEL_INPUT_AREA * 2, MODEL_INPUT_ELEMENTS);

  const ratio = Math.min(MODEL_INPUT_SIZE / srcW, MODEL_INPUT_SIZE / srcH);
  const newW = Math.round(srcW * ratio);
  const newH = Math.round(srcH * ratio);
  const padX = Math.floor((MODEL_INPUT_SIZE - newW) / CHROMA_SUBSAMPLE);
  const padY = Math.floor((MODEL_INPUT_SIZE - newH) / CHROMA_SUBSAMPLE);

  const ySize = srcW * srcH;
  const chromaW = srcW >> 1;
  const chromaH = srcH >> 1;
  const chromaSize = chromaW * chromaH;
  const yDims = {offset: 0, width: srcW, height: srcH};
  const uDims = {offset: ySize, width: chromaW, height: chromaH};
  const vDims = {offset: ySize + chromaSize, width: chromaW, height: chromaH};
  const yCoords = {fx: 0, fy: 0};
  const uvCoords = {fx: 0, fy: 0};

  const bOff = 0;
  const gOff = MODEL_INPUT_AREA;
  const rOff = MODEL_INPUT_AREA * 2;
  const invStdB = 1 / NANODET_STD_B;
  const invStdG = 1 / NANODET_STD_G;
  const invStdR = 1 / NANODET_STD_R;

  for (let y = 0; y < newH; y++) {
    const sy = (y + HALF_PIXEL) / ratio - HALF_PIXEL;
    yCoords.fy = sy;
    uvCoords.fy = (sy + HALF_PIXEL) * HALF_PIXEL - HALF_PIXEL;
    const rowOff = (y + padY) * MODEL_INPUT_SIZE + padX;
    for (let x = 0; x < newW; x++) {
      const sx = (x + HALF_PIXEL) / ratio - HALF_PIXEL;
      yCoords.fx = sx;
      uvCoords.fx = (sx + HALF_PIXEL) * HALF_PIXEL - HALF_PIXEL;

      const yVal = samplePlaneBilinear(yuvFrame, yDims, yCoords);
      const uVal = samplePlaneBilinear(yuvFrame, uDims, uvCoords) - TV_CHROMA_OFFSET;
      const vVal = samplePlaneBilinear(yuvFrame, vDims, uvCoords) - TV_CHROMA_OFFSET;
      const luma = (yVal - TV_LUMA_OFFSET) * YUV_Y_SCALE;

      const r = clampByte(luma + vVal * YUV_V_TO_R);
      const g = clampByte(luma - uVal * YUV_U_TO_G - vVal * YUV_V_TO_G);
      const b = clampByte(luma + uVal * YUV_U_TO_B);

      const idx = rowOff + x;
      out[bOff + idx] = (b - NANODET_MEAN_B) * invStdB;
      out[gOff + idx] = (g - NANODET_MEAN_G) * invStdG;
      out[rOff + idx] = (r - NANODET_MEAN_R) * invStdR;
    }
  }

  return Object.freeze({
    data: out,
    ratio,
    padX,
    padY,
    newW,
    newH,
    inputSize: MODEL_INPUT_SIZE,
  });
}

/**
 * Computes Generalized Focal Loss (`reg_max = 7`) softmax expectation over `8` discrete distance bins.
 *
 * @param {ArrayLike<number>} data - Flattened NanoDet-Plus output tensor.
 * @param {number} offset - Start offset of the 8-bin logits slice.
 * @returns {number}
 */
function computeGflDistance(data, offset) {
  let maxLogit = -Infinity;
  for (let i = 0; i < NANODET_REG_BINS; i++) {
    const v = data[offset + i];
    if (v > maxLogit) {
      maxLogit = v;
    }
  }
  let sumExp = 0;
  let weightedSum = 0;
  for (let i = 0; i < NANODET_REG_BINS; i++) {
    const e = Math.exp(data[offset + i] - maxLogit);
    sumExp += e;
    weightedSum += e * i;
  }
  return sumExp > 0 ? weightedSum / sumExp : 0;
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two normalized boxes `[x, y, w, h]`.
 *
 * @param {NormalizedBox} boxA - First normalized box.
 * @param {NormalizedBox} boxB - Second normalized box.
 * @returns {number}
 */
function computeBoxIoU(boxA, boxB) {
  const x1 = Math.max(boxA[0], boxB[0]);
  const y1 = Math.max(boxA[1], boxB[1]);
  const x2 = Math.min(boxA[0] + boxA[2], boxB[0] + boxB[2]);
  const y2 = Math.min(boxA[1] + boxA[3], boxB[1] + boxB[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) {
    return 0;
  }
  const union = boxA[2] * boxA[3] + boxB[2] * boxB[3] - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Sorts candidate detections by confidence score descending.
 *
 * @param {WorkerDetection} a - First detection.
 * @param {WorkerDetection} b - Second detection.
 * @returns {number}
 */
function compareDetectionsByScoreDesc(a, b) {
  return b.score - a.score;
}

/**
 * Applies greedy Non-Maximum Suppression (NMS) to detections belonging to a single class.
 *
 * @param {WorkerDetection[]} classDets - Detections for one COCO class.
 * @param {number} iouThreshold - Suppression IoU threshold (default `0.45`).
 * @returns {WorkerDetection[]}
 */
function applyClassNms(classDets, iouThreshold) {
  classDets.sort(compareDetectionsByScoreDesc);
  /** @type {WorkerDetection[]} */
  const kept = [];
  for (const candidate of classDets) {
    let suppressed = false;
    for (const existing of kept) {
      if (computeBoxIoU(existing.box, candidate.box) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(candidate);
    }
  }
  return kept;
}

/**
 * Builds the active `(classId, minConfidence)` scan list from decode options.
 *
 * @param {NanodetDecodeOptions} [opts={}] - Decode filter options.
 * @returns {Array<{ classId: number, threshold: number }>}
 */
function buildClassScanList(opts = {}) {
  const defaultMin = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  if (opts.classThresholds && opts.classThresholds.size > 0) {
    /** @type {Array<{ classId: number, threshold: number }>} */
    const entries = [];
    for (const [classId, threshold] of opts.classThresholds.entries()) {
      if (classId >= 0 && classId < NANODET_NUM_CLASSES) {
        entries.push({classId, threshold});
      }
    }
    return entries;
  }
  /** @type {Array<{ classId: number, threshold: number }>} */
  const all = [];
  for (let classId = 0; classId < NANODET_NUM_CLASSES; classId++) {
    all.push({classId, threshold: defaultMin});
  }
  return all;
}

/**
 * Initializes `bestScoresOut` to `0` for every requested COCO class label in `scanList`.
 *
 * @param {ReadonlyArray<{ classId: number, threshold: number }>} scanList - Active class scan list.
 * @param {Record<string, number>|null} bestScoresOut - Optional output map.
 */
function initBestScores(scanList, bestScoresOut) {
  if (!bestScoresOut) {
    return;
  }
  for (let i = 0; i < scanList.length; i++) {
    const lbl = COCO_80_LABELS[scanList[i].classId];
    if (lbl && !(lbl in bestScoresOut)) {
      bestScoresOut[lbl] = 0;
    }
  }
}

/**
 * Updates `bestScoresOut` with `score` for `classId` when it exceeds the previously recorded max.
 *
 * @param {Record<string, number>|null} bestScoresOut - Optional output map.
 * @param {number} classId - Zero-based COCO class index.
 * @param {number} score - Candidate raw confidence score.
 */
function recordBestScore(bestScoresOut, classId, score) {
  if (!bestScoresOut) {
    return;
  }
  const lbl = COCO_80_LABELS[classId];
  if (lbl && score > bestScoresOut[lbl]) {
    bestScoresOut[lbl] = score;
  }
}

/**
 * Decodes a single NanoDet-Plus anchor row into a normalized `[x, y, w, h]` box, or `null` if degenerate.
 *
 * @param {ArrayLike<number>} outputData - Flattened output tensor.
 * @param {number} rowOff - Anchor row start offset.
 * @param {{
 *   cx: number,
 *   cy: number,
 *   stride: number,
 *   padX: number,
 *   padY: number,
 *   invScaleX: number,
 *   invScaleY: number,
 * }} geom - Anchor center, stride, and unpad scale factors.
 * @returns {NormalizedBox|null}
 */
function decodeAnchorBox(outputData, rowOff, geom) {
  const regOff = rowOff + NANODET_NUM_CLASSES;
  const dl = computeGflDistance(outputData, regOff) * geom.stride;
  const dt = computeGflDistance(outputData, regOff + REG_SIDE_TOP_OFFSET) * geom.stride;
  const dr = computeGflDistance(outputData, regOff + REG_SIDE_RIGHT_OFFSET) * geom.stride;
  const db = computeGflDistance(outputData, regOff + REG_SIDE_BOTTOM_OFFSET) * geom.stride;
  const x0 = clampUnit((geom.cx - dl - geom.padX) * geom.invScaleX);
  const y0 = clampUnit((geom.cy - dt - geom.padY) * geom.invScaleY);
  const x1 = clampUnit((geom.cx + dr - geom.padX) * geom.invScaleX);
  const y1 = clampUnit((geom.cy + db - geom.padY) * geom.invScaleY);
  const w = x1 - x0;
  const h = y1 - y0;
  return w > MIN_BOX_EXTENT && h > MIN_BOX_EXTENT ? Object.freeze([x0, y0, w, h]) : null;
}

/**
 * Decodes the highest-scoring sub-threshold anchor per unmatched class (`>= CANDIDATE_MIN_CONFIDENCE`)
 * into `outList` for setup/debug candidate previews.
 *
 * @param {ArrayLike<number>} outputData - Flattened output tensor.
 * @param {{
 *   subAnchors: Map<number, { rowOff: number, cx: number, cy: number, stride: number, score: number }>,
 *   matchedClasses: Map<number, WorkerDetection[]>,
 *   scale: { padX: number, padY: number, invScaleX: number, invScaleY: number },
 * }} ctx - Candidate decode state.
 * @param {WorkerDetection[]} outList - Destination candidate list.
 */
function finalizeSubThresholdCandidates(outputData, ctx, outList) {
  for (const [classId, cand] of ctx.subAnchors.entries()) {
    if (ctx.matchedClasses.has(classId)) {
      continue;
    }
    const box = decodeAnchorBox(outputData, cand.rowOff, {
      cx: cand.cx,
      cy: cand.cy,
      stride: cand.stride,
      padX: ctx.scale.padX,
      padY: ctx.scale.padY,
      invScaleX: ctx.scale.invScaleX,
      invScaleY: ctx.scale.invScaleY,
    });
    if (box) {
      outList.push(
        Object.freeze({
          target: COCO_80_LABELS[classId],
          classId,
          score: cand.score,
          box,
        })
      );
    }
  }
}

/**
 * Records the highest-scoring sub-threshold anchor (`CANDIDATE_MIN_CONFIDENCE <= score < threshold`) per class.
 *
 * @param {Map<number, { rowOff: number, cx: number, cy: number, stride: number, score: number }>} subAnchors - Map.
 * @param {number} classId - COCO class index.
 * @param {{ rowOff: number, cx: number, cy: number, stride: number, score: number }} geom - Current anchor state.
 */
function recordSubThresholdAnchor(subAnchors, classId, geom) {
  if (geom.score < CANDIDATE_MIN_CONFIDENCE) {
    return;
  }
  const prev = subAnchors.get(classId);
  if (!prev || geom.score > prev.score) {
    subAnchors.set(classId, {
      rowOff: geom.rowOff,
      cx: geom.cx,
      cy: geom.cy,
      stride: geom.stride,
      score: geom.score,
    });
  }
}

/**
 * Decodes NanoDet-Plus-m_416 `[1, 3598, 112]` output tensors across strides `[8, 16, 32, 64]` using
 * GFL (`reg_max = 7`), unpads letterbox coordinates into normalized `[x, y, w, h]`, and runs per-class NMS.
 *
 * @param {ArrayLike<number>} outputData - Flattened model output tensor (`>= 3598 * 112`).
 * @param {NanodetFrameMeta} meta - Source dimensions and letterbox transform metadata.
 * @param {NanodetDecodeOptions} [opts={}] - Class thresholds and NMS IoU threshold.
 * @returns {ReadonlyArray<WorkerDetection>}
 */
function decodeNanodetOutput(outputData, meta, opts = {}) {
  const scanList = buildClassScanList(opts);
  if (scanList.length === 0) {
    return Object.freeze([]);
  }
  const iouThreshold = opts.nmsIouThreshold ?? DEFAULT_NMS_IOU_THRESHOLD;
  const bestScoresOut = opts.bestScoresOut || null;
  const bestCandidatesOut = opts.bestCandidatesOut || null;
  initBestScores(scanList, bestScoresOut);
  const inputSize = meta.inputSize || MODEL_INPUT_SIZE;
  const invScaleX = 1 / (meta.ratio * meta.srcW);
  const invScaleY = 1 / (meta.ratio * meta.srcH);
  const anchorGeom = {
    rowOff: 0,
    cx: 0,
    cy: 0,
    stride: 0,
    score: 0,
    padX: meta.padX,
    padY: meta.padY,
    invScaleX,
    invScaleY,
  };

  /** @type {Map<number, WorkerDetection[]>} */
  const byClass = new Map();
  /** @type {Map<number, { rowOff: number, cx: number, cy: number, stride: number, score: number }>} */
  const subAnchors = new Map();
  let anchorIdx = 0;

  for (const stride of NANODET_STRIDES) {
    const gw = Math.ceil(inputSize / stride);
    const gh = Math.ceil(inputSize / stride);
    anchorGeom.stride = stride;
    for (let gy = 0; gy < gh; gy++) {
      anchorGeom.cy = gy * stride;
      for (let gx = 0; gx < gw; gx++, anchorIdx++) {
        const rowOff = anchorIdx * NANODET_ROW_STRIDE;
        if (rowOff + NANODET_ROW_STRIDE > outputData.length) {
          break;
        }
        anchorGeom.rowOff = rowOff;
        anchorGeom.cx = gx * stride;
        /** @type {Array<{ classId: number, score: number }>|null} */
        let hits = null;
        for (let i = 0; i < scanList.length; i++) {
          const spec = scanList[i];
          const score = outputData[rowOff + spec.classId];
          recordBestScore(bestScoresOut, spec.classId, score);
          if (score >= spec.threshold) {
            if (!hits) {
              hits = [];
            }
            hits.push({classId: spec.classId, score});
          } else if (bestCandidatesOut) {
            anchorGeom.score = score;
            recordSubThresholdAnchor(subAnchors, spec.classId, anchorGeom);
          }
        }
        if (!hits) {
          continue;
        }
        const box = decodeAnchorBox(outputData, rowOff, anchorGeom);
        if (!box) {
          continue;
        }
        for (const hit of hits) {
          const det = Object.freeze({
            target: COCO_80_LABELS[hit.classId],
            classId: hit.classId,
            score: hit.score,
            box,
          });
          const bucket = byClass.get(hit.classId);
          if (bucket) {
            bucket.push(det);
          } else {
            byClass.set(hit.classId, [det]);
          }
        }
      }
    }
  }

  if (bestCandidatesOut && subAnchors.size > 0) {
    finalizeSubThresholdCandidates(
      outputData,
      {subAnchors, matchedClasses: byClass, scale: {padX: meta.padX, padY: meta.padY, invScaleX, invScaleY}},
      bestCandidatesOut
    );
  }

  /** @type {WorkerDetection[]} */
  const merged = [];
  for (const bucket of byClass.values()) {
    const kept = applyClassNms(bucket, iouThreshold);
    for (const det of kept) {
      merged.push(det);
    }
  }
  merged.sort(compareDetectionsByScoreDesc);
  return Object.freeze(merged);
}

/**
 * Dynamically requires `onnxruntime-web` only when Layer 1 ONNX inference is actually invoked.
 *
 * @returns {OrtRuntimeLike}
 */
function loadDefaultOrtRuntime() {
  return /** @type {OrtRuntimeLike} */ (require(ORT_MODULE_NAME));
}

/**
 * Resolves the model file path when a caller does not provide an explicit override, probing standard
 * container and local repository locations asynchronously before falling back to `/app/models/...`.
 *
 * @param {string} [requestedPath] - Explicit path or empty string.
 * @returns {Promise<string>}
 */
async function resolveWorkerModelPath(requestedPath) {
  const trimmed = typeof requestedPath === 'string' ? requestedPath.trim() : '';
  if (trimmed) {
    return trimmed;
  }
  const candidates = [
    DEFAULT_CONTAINER_MODEL_PATH,
    path.resolve(__dirname, '../../models', DEFAULT_MODEL_FILENAME),
    path.resolve(__dirname, '../../../models', DEFAULT_MODEL_FILENAME),
  ];
  for (const candidate of candidates) {
    try {
      await fs.promises.access(candidate, fs.constants.R_OK);
      return candidate;
    } catch (err) {
      // Probe next candidate model location.
    }
  }
  return DEFAULT_CONTAINER_MODEL_PATH;
}

/**
 * Builds a per-class minimum confidence map from requested target specs, skipping non-COCO targets.
 *
 * @param {ReadonlyArray<WorkerTargetSpec>} targets - Requested target specs.
 * @returns {Map<number, number>}
 */
function buildRequestedClassThresholds(targets) {
  /** @type {Map<number, number>} */
  const map = new Map();
  for (const item of targets) {
    const classId = resolveCocoClassId(item.target);
    if (classId < 0) {
      continue;
    }
    const conf =
      typeof item.minConfidence === 'number' && Number.isFinite(item.minConfidence)
        ? item.minConfidence
        : DEFAULT_MIN_CONFIDENCE;
    const prev = map.get(classId);
    if (prev === undefined || conf < prev) {
      map.set(classId, conf);
    }
  }
  return map;
}

/**
 * Stateful ONNX Runtime WASM SIMD session wrapper hosted inside the isolated forked worker process.
 * Reuses a single pre-allocated `Float32Array` input tensor buffer across inferences.
 */
class OnnxWorkerSession {
  /**
   * @param {OnnxWorkerSessionOptions} [opts={}] - Dependency overrides for unit testing.
   */
  constructor(opts = {}) {
    /** @type {() => OrtRuntimeLike} */
    this._loadOrt = typeof opts.loadOrt === 'function' ? opts.loadOrt : loadDefaultOrtRuntime;
    /** @type {number} */
    this._cpuCount = typeof opts.cpuCount === 'number' && opts.cpuCount > 0 ? opts.cpuCount : os.cpus().length;
    /** @type {OrtRuntimeLike|null} */
    this._ort = null;
    /** @type {OrtSessionLike|null} */
    this._session = null;
    /** @type {string} */
    this._modelPath = '';
    /** @type {Float32Array} */
    this._inputScratch = new Float32Array(MODEL_INPUT_ELEMENTS);
  }

  /**
   * Returns true when an ONNX Runtime inference session is loaded and ready.
   *
   * @returns {boolean}
   */
  isReady() {
    return this._session !== null;
  }

  /**
   * Initializes (or reuses) the WASM SIMD `InferenceSession` with `enableCpuMemArena: false`
   * and `enableMemPattern: false` per Section 11.4.
   *
   * @param {string} [modelPath=''] - Explicit model path override or empty for built-in default.
   * @param {number} [numThreads=0] - Optional thread count override (defaults to `min(2, cpus)`).
   * @returns {Promise<Readonly<{ modelPath: string, loadMs: number }>>}
   */
  async init(modelPath = '', numThreads = 0) {
    const resolvedPath = await resolveWorkerModelPath(modelPath);
    if (this._session && this._modelPath === resolvedPath) {
      return Object.freeze({modelPath: resolvedPath, loadMs: 0});
    }
    if (this._session) {
      await this.shutdown();
    }
    const t0 = performance.now();
    const ort = this._loadOrt();
    const threads =
      numThreads > 0 ? Math.min(MAX_WASM_THREADS, Math.floor(numThreads)) : Math.min(MAX_WASM_THREADS, this._cpuCount);
    ort.env.wasm.simd = true;
    ort.env.wasm.numThreads = Math.max(1, threads);
    const session = await ort.InferenceSession.create(resolvedPath, {
      executionProviders: [EXECUTION_PROVIDER_WASM],
      graphOptimizationLevel: GRAPH_OPT_LEVEL_ALL,
      enableCpuMemArena: false,
      enableMemPattern: false,
      logSeverityLevel: ORT_LOG_SEVERITY_ERROR,
    });
    this._ort = ort;
    this._session = session;
    this._modelPath = resolvedPath;
    return Object.freeze({modelPath: resolvedPath, loadMs: performance.now() - t0});
  }

  /**
   * Runs one NanoDet-Plus-m_416 inference pass on a clean `YUV420p` frame and returns normalized detections.
   *
   * @param {WorkerInferRequest} req - Frame buffer, dimensions, and requested COCO targets.
   * @returns {Promise<Readonly<{
   *   detections: ReadonlyArray<WorkerDetection>,
   *   durationMs: number,
   *   topScores: Readonly<Record<string, number>>,
   *   candidates: ReadonlyArray<WorkerDetection>,
   * }>>}
   */
  async infer(req) {
    const t0 = performance.now();
    if (!this._session || !this._ort) {
      throw new Error('ONNX worker session is not initialized');
    }
    const classThresholds = buildRequestedClassThresholds(req.targets);
    if (classThresholds.size === 0) {
      return Object.freeze({
        detections: Object.freeze([]),
        durationMs: performance.now() - t0,
        topScores: Object.freeze({}),
        candidates: Object.freeze([]),
      });
    }
    const prep = preprocessYuvToNanodetTensor(req.frame, {width: req.width, height: req.height}, this._inputScratch);
    const inputName = this._session.inputNames[0] || DEFAULT_INPUT_NAME;
    const outputName = this._session.outputNames[0] || DEFAULT_OUTPUT_NAME;
    const tensor = new this._ort.Tensor(FLOAT32_TENSOR_TYPE, prep.data, [
      1,
      MODEL_INPUT_CHANNELS,
      MODEL_INPUT_SIZE,
      MODEL_INPUT_SIZE,
    ]);
    const outputs = await this._session.run({[inputName]: tensor});
    const outTensor = outputs[outputName] || Object.values(outputs)[0];
    if (!outTensor || !outTensor.data) {
      throw new Error('ONNX model returned no output tensor');
    }
    /** @type {Record<string, number>} */
    const bestScores = {};
    /** @type {WorkerDetection[]} */
    const bestCandidates = [];
    const detections = decodeNanodetOutput(
      outTensor.data,
      {
        srcW: req.width,
        srcH: req.height,
        ratio: prep.ratio,
        padX: prep.padX,
        padY: prep.padY,
        inputSize: prep.inputSize,
      },
      {
        classThresholds,
        nmsIouThreshold: DEFAULT_NMS_IOU_THRESHOLD,
        bestScoresOut: bestScores,
        bestCandidatesOut: bestCandidates,
      }
    );
    return Object.freeze({
      detections,
      durationMs: performance.now() - t0,
      topScores: Object.freeze(bestScores),
      candidates: Object.freeze(bestCandidates),
    });
  }

  /**
   * Releases the loaded `InferenceSession` cleanly before child exit.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    const session = this._session;
    this._session = null;
    this._modelPath = '';
    if (session) {
      await session.release();
    }
  }
}

/**
 * Formats an unknown thrown value into a concise message string inside the isolated child worker.
 *
 * @param {unknown} err - Caught error value.
 * @returns {string}
 */
function formatWorkerError(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sends an IPC reply to the parent process when the IPC channel is still connected.
 *
 * @param {Record<string, unknown>} payload - Serializable IPC message.
 */
function sendParentReply(payload) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(payload);
  }
}

/**
 * Entry point executed only when this module is spawned directly via `child_process.fork()`.
 */
function startForkedWorkerLoop() {
  const session = new OnnxWorkerSession();
  let shuttingDown = false;

  /**
   * Handles one parent IPC message sequentially.
   *
   * @param {unknown} rawMsg - Incoming structured-cloned IPC message.
   */
  const handleMessage = async (rawMsg) => {
    if (!rawMsg || typeof rawMsg !== 'object') {
      return;
    }
    const msg = /** @type {Record<string, unknown>} */ (rawMsg);
    const id = typeof msg.id === 'number' ? msg.id : 0;
    const type = typeof msg.type === 'string' ? msg.type : '';
    try {
      if (type === IPC_TYPES.INIT) {
        const modelPath = typeof msg.modelPath === 'string' ? msg.modelPath : '';
        const numThreads = typeof msg.numThreads === 'number' ? msg.numThreads : 0;
        const info = await session.init(modelPath, numThreads);
        sendParentReply({type: IPC_TYPES.READY, id, loadMs: info.loadMs, modelPath: info.modelPath});
        return;
      }
      if (type === IPC_TYPES.INFER) {
        if (!session.isReady()) {
          const fallbackModelPath = typeof msg.modelPath === 'string' ? msg.modelPath : '';
          await session.init(fallbackModelPath);
        }
        const width = typeof msg.width === 'number' ? msg.width : 0;
        const height = typeof msg.height === 'number' ? msg.height : 0;
        const frame = msg.frame instanceof Uint8Array ? msg.frame : new Uint8Array(0);
        const targets = Array.isArray(msg.targets) ? /** @type {WorkerTargetSpec[]} */ (msg.targets) : [];
        const res = await session.infer({width, height, frame, targets});
        sendParentReply({
          type: IPC_TYPES.RESULT,
          id,
          detections: res.detections,
          durationMs: res.durationMs,
          topScores: res.topScores,
          candidates: res.candidates,
        });
        return;
      }
      if (type === IPC_TYPES.SHUTDOWN) {
        shuttingDown = true;
        await session.shutdown();
        sendParentReply({type: IPC_TYPES.SHUTDOWN_ACK, id});
        process.exit(0);
      }
    } catch (err) {
      sendParentReply({type: IPC_TYPES.ERROR, id, error: formatWorkerError(err)});
    }
  };

  process.on('message', (rawMsg) => {
    void handleMessage(rawMsg);
  });

  process.on('disconnect', () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void session
      .shutdown()
      .catch(() => {
        // Ignore teardown errors when parent IPC disconnects.
      })
      .finally(() => {
        process.exit(0);
      });
  });
}

module.exports = {
  IPC_TYPES,
  COCO_80_LABELS,
  MODEL_INPUT_SIZE,
  NANODET_MEAN,
  NANODET_STD,
  NANODET_ROW_STRIDE,
  NANODET_TOTAL_ANCHORS,
  DEFAULT_CONTAINER_MODEL_PATH,
  resolveCocoClassId,
  preprocessYuvToNanodetTensor,
  decodeNanodetOutput,
  OnnxWorkerSession,
};

if (require.main === module) {
  startForkedWorkerLoop();
}
