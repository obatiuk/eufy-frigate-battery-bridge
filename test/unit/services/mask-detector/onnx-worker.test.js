// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Layer 1 NanoDet-Plus ONNX worker preprocessing, GFL + per-class NMS decoding,
 * COCO-80 label lookup, and isolated worker session lifecycle (src/services/mask-detector/onnx-worker.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  COCO_80_LABELS,
  MODEL_INPUT_SIZE,
  NANODET_MEAN,
  NANODET_STD,
  NANODET_ROW_STRIDE,
  NANODET_TOTAL_ANCHORS,
  resolveCocoClassId,
  preprocessYuvToNanodetTensor,
  decodeNanodetOutput,
  OnnxWorkerSession,
} = require('../../../../src/services/mask-detector/onnx-worker');

const HD_W = 1280;
const HD_H = 720;
const PORTRAIT_W = 360;
const PORTRAIT_H = 640;

/**
 * Builds a uniform YUV420p buffer filled with constant `(yVal, uVal, vVal)`.
 *
 * @param {number} width - Frame width in pixels.
 * @param {number} height - Frame height in pixels.
 * @param {readonly [number, number, number]} yuv - Limited-range BT.709 `[Y, U, V]` bytes.
 * @returns {Uint8Array}
 */
function createSolidYuv420(width, height, yuv) {
  const ySize = width * height;
  const uvSize = (width >> 1) * (height >> 1);
  const buf = new Uint8Array(ySize + uvSize * 2);
  buf.fill(yuv[0], 0, ySize);
  buf.fill(yuv[1], ySize, ySize + uvSize);
  buf.fill(yuv[2], ySize + uvSize);
  return buf;
}

/**
 * Computes the flat anchor index in NanoDet-Plus `[1, 3598, 112]` output for a given stride and grid cell.
 *
 * @param {number} stride - Feature stride (`8`, `16`, `32`, or `64`).
 * @param {number} gx - Grid X coordinate.
 * @param {number} gy - Grid Y coordinate.
 * @returns {number}
 */
function nanodetAnchorIndex(stride, gx, gy) {
  const strides = [8, 16, 32, 64];
  let offset = 0;
  for (const s of strides) {
    const gw = Math.ceil(MODEL_INPUT_SIZE / s);
    const gh = Math.ceil(MODEL_INPUT_SIZE / s);
    if (s === stride) {
      return offset + gy * gw + gx;
    }
    offset += gw * gh;
  }
  throw new Error('unexpected stride ' + stride);
}

/**
 * Writes a synthetic NanoDet-Plus anchor detection with peaked GFL regression bins into `outputData`.
 *
 * @param {Float32Array} outputData - Output tensor buffer of length `3598 * 112`.
 * @param {{
 *   stride: number,
 *   gx: number,
 *   gy: number,
 *   classId: number,
 *   score: number,
 *   bins: readonly [number, number, number, number],
 * }} spec - Anchor specification.
 */
function writeNanodetAnchor(outputData, spec) {
  const anchorIdx = nanodetAnchorIndex(spec.stride, spec.gx, spec.gy);
  const rowOff = anchorIdx * NANODET_ROW_STRIDE;
  outputData[rowOff + spec.classId] = spec.score;
  const regBase = rowOff + 80;
  for (let side = 0; side < 4; side++) {
    const targetBin = spec.bins[side];
    for (let bin = 0; bin < 8; bin++) {
      outputData[regBase + side * 8 + bin] = bin === targetBin ? 20 : -20;
    }
  }
}

describe('Layer 1 ONNX Worker (NanoDet-Plus-m_416 Contract)', () => {
  it('COCO_80_LABELS and resolveCocoClassId expose exact COCO-80 indices and reject unknown targets', () => {
    // Verify: COCO-80 lookup maps tv=62, laptop=63, person=0, toothbrush=79 case-insensitively and rejects non-COCO.
    assert.equal(COCO_80_LABELS.length, 80);
    assert.equal(Object.isFrozen(COCO_80_LABELS), true);
    assert.equal(COCO_80_LABELS[0], 'person');
    assert.equal(COCO_80_LABELS[62], 'tv');
    assert.equal(COCO_80_LABELS[63], 'laptop');
    assert.equal(COCO_80_LABELS[79], 'toothbrush');

    assert.equal(resolveCocoClassId('tv'), 62);
    assert.equal(resolveCocoClassId('  TV  '), 62);
    assert.equal(resolveCocoClassId('laptop'), 63);
    assert.equal(resolveCocoClassId('Dining Table'), 60);
    assert.equal(resolveCocoClassId('potted plant'), 58);
    assert.equal(resolveCocoClassId('region'), -1);
    assert.equal(resolveCocoClassId('bedroom window'), -1);
    assert.equal(resolveCocoClassId(''), -1);
  });

  it('preprocessYuvToNanodetTensor applies centered 416x416 BGR letterbox and BT.709 normalization', () => {
    // Verify: 1280x720 YUV420p preprocesses to centered 416x416 BGR CHW Float32Array with -mean/std letterbox borders.
    const area = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
    // Pure BT.709 limited-range red (R=255, G=0, B=0) -> Y=63, U=102, V=240
    const redFrame = createSolidYuv420(HD_W, HD_H, [63, 102, 240]);
    const prep = preprocessYuvToNanodetTensor(redFrame, {width: HD_W, height: HD_H});

    assert.equal(prep.data instanceof Float32Array, true);
    assert.equal(prep.data.length, 3 * area);
    assert.equal(prep.inputSize, 416);
    assert.equal(prep.newW, 416);
    assert.equal(prep.newH, 234);
    assert.equal(prep.padX, 0);
    assert.equal(prep.padY, 91);
    assert.ok(Math.abs(prep.ratio - 416 / 1280) < 1e-6);

    // Top and bottom letterbox borders must be filled with -mean / std in BGR channel order
    const topIdx = 10 * MODEL_INPUT_SIZE + 200;
    const botIdx = 400 * MODEL_INPUT_SIZE + 200;
    const expPadB = -NANODET_MEAN[0] / NANODET_STD[0];
    const expPadG = -NANODET_MEAN[1] / NANODET_STD[1];
    const expPadR = -NANODET_MEAN[2] / NANODET_STD[2];
    for (const idx of [topIdx, botIdx]) {
      assert.ok(Math.abs(prep.data[idx] - expPadB) < 1e-4, 'B pad mismatch');
      assert.ok(Math.abs(prep.data[area + idx] - expPadG) < 1e-4, 'G pad mismatch');
      assert.ok(Math.abs(prep.data[2 * area + idx] - expPadR) < 1e-4, 'R pad mismatch');
    }

    // Center active pixel must decode BT.709 red into BGR order: B~0, G~0, R~255 normalized
    const centerIdx = 208 * MODEL_INPUT_SIZE + 208;
    const expRedB = (0 - NANODET_MEAN[0]) / NANODET_STD[0];
    const expRedG = (0 - NANODET_MEAN[1]) / NANODET_STD[1];
    const expRedR = (255 - NANODET_MEAN[2]) / NANODET_STD[2];
    assert.ok(Math.abs(prep.data[centerIdx] - expRedB) < 0.08, 'B channel mismatch: ' + prep.data[centerIdx]);
    assert.ok(
      Math.abs(prep.data[area + centerIdx] - expRedG) < 0.08,
      'G channel mismatch: ' + prep.data[area + centerIdx]
    );
    assert.ok(
      Math.abs(prep.data[2 * area + centerIdx] - expRedR) < 0.08,
      'R channel mismatch: ' + prep.data[2 * area + centerIdx]
    );

    // Portrait frame uses horizontal centering and reuses a caller-supplied Float32Array in place
    const whitePortrait = createSolidYuv420(PORTRAIT_W, PORTRAIT_H, [235, 128, 128]);
    const reuseBuf = new Float32Array(3 * area);
    const prepPortrait = preprocessYuvToNanodetTensor(whitePortrait, {width: PORTRAIT_W, height: PORTRAIT_H}, reuseBuf);
    assert.equal(prepPortrait.data, reuseBuf);
    assert.equal(prepPortrait.newH, 416);
    assert.equal(prepPortrait.newW, 234);
    assert.equal(prepPortrait.padX, 91);
    assert.equal(prepPortrait.padY, 0);
    // Left border padded; center white (255, 255, 255)
    assert.ok(Math.abs(reuseBuf[208 * MODEL_INPUT_SIZE + 10] - expPadB) < 1e-4);
    const expWhiteR = (255 - NANODET_MEAN[2]) / NANODET_STD[2];
    assert.ok(Math.abs(reuseBuf[2 * area + 208 * MODEL_INPUT_SIZE + 208] - expWhiteR) < 0.02);
  });

  it('decodeNanodetOutput decodes GFL distances, unpads normalized boxes, and applies per-class NMS', () => {
    // Verify: NanoDet-Plus GFL reg_max=7 decoding over strides [8,16,32,64], unpadding, and per-class NMS.
    const outputData = new Float32Array(NANODET_TOTAL_ANCHORS * NANODET_ROW_STRIDE);

    // Primary TV detection at stride=16, gx=15, gy=13 -> center (240, 208), bins [3,2,4,2] => [192,176,304,240]
    writeNanodetAnchor(outputData, {stride: 16, gx: 15, gy: 13, classId: 62, score: 0.91, bins: [3, 2, 4, 2]});
    // Overlapping duplicate TV detection (IoU > 0.45) with lower score -> must be suppressed by NMS
    writeNanodetAnchor(outputData, {stride: 16, gx: 15, gy: 13, classId: 62, score: 0.91, bins: [3, 2, 4, 2]});
    writeNanodetAnchor(outputData, {stride: 16, gx: 16, gy: 13, classId: 62, score: 0.75, bins: [4, 2, 3, 2]});
    // Distinct non-overlapping TV detection on the left -> must survive NMS
    writeNanodetAnchor(outputData, {stride: 32, gx: 3, gy: 6, classId: 62, score: 0.62, bins: [2, 1, 2, 1]});
    // Overlapping LAPTOP at exact same coordinates as primary TV -> must NOT be suppressed (per-class NMS)
    writeNanodetAnchor(outputData, {stride: 16, gx: 15, gy: 13, classId: 63, score: 0.84, bins: [3, 2, 4, 2]});
    // Below-threshold TV -> must be filtered out
    writeNanodetAnchor(outputData, {stride: 8, gx: 10, gy: 20, classId: 62, score: 0.25, bins: [2, 2, 2, 2]});
    // Unrequested high-score person (class 0) -> must be ignored when classThresholds restricts to tv + laptop
    writeNanodetAnchor(outputData, {stride: 16, gx: 5, gy: 10, classId: 0, score: 0.98, bins: [2, 2, 2, 2]});

    const meta = {srcW: HD_W, srcH: HD_H, ratio: 416 / 1280, padX: 0, padY: 91, inputSize: 416};
    const classThresholds = new Map([
      [62, 0.4],
      [63, 0.4],
    ]);
    const dets = decodeNanodetOutput(outputData, meta, {classThresholds, nmsIouThreshold: 0.45});

    assert.equal(dets.length, 3);
    assert.equal(dets[0].target, 'tv');
    assert.ok(Math.abs(dets[0].score - 0.91) < 1e-4);
    const expX = 192 / meta.ratio / HD_W;
    const expY = (176 - 91) / meta.ratio / HD_H;
    const expW = (304 - 192) / meta.ratio / HD_W;
    const expH = (240 - 176) / meta.ratio / HD_H;
    assert.ok(Math.abs(dets[0].box[0] - expX) < 1e-3, 'x mismatch: ' + dets[0].box[0]);
    assert.ok(Math.abs(dets[0].box[1] - expY) < 1e-3, 'y mismatch: ' + dets[0].box[1]);
    assert.ok(Math.abs(dets[0].box[2] - expW) < 1e-3, 'w mismatch: ' + dets[0].box[2]);
    assert.ok(Math.abs(dets[0].box[3] - expH) < 1e-3, 'h mismatch: ' + dets[0].box[3]);

    // Laptop at same location survived per-class NMS
    assert.equal(dets[1].target, 'laptop');
    assert.ok(Math.abs(dets[1].score - 0.84) < 1e-4);

    // Second non-overlapping TV survived
    assert.equal(dets[2].target, 'tv');
    assert.ok(Math.abs(dets[2].score - 0.62) < 1e-4);
  });

  it('OnnxWorkerSession configures WASM SIMD without CPU mem arena, reuses session, and releases cleanly', async () => {
    // Verify: OnnxWorkerSession sets WASM SIMD, enableCpuMemArena:false, runs data -> output, and releases cleanly.
    /** @type {Array<{modelPath: string, opts: Record<string, unknown>}>} */
    const createdSessions = [];
    let runCalls = 0;
    let releaseCalls = 0;

    const fakeOutput = new Float32Array(NANODET_TOTAL_ANCHORS * NANODET_ROW_STRIDE);
    writeNanodetAnchor(fakeOutput, {stride: 16, gx: 15, gy: 13, classId: 62, score: 0.88, bins: [3, 2, 4, 2]});

    const mockOrt = {
      env: {wasm: {simd: false, numThreads: 0}},
      Tensor: class MockTensor {
        /**
         * @param {string} type
         * @param {Float32Array} data
         * @param {number[]} dims
         */
        constructor(type, data, dims) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      },
      InferenceSession: {
        /**
         * @param {string} modelPath
         * @param {Record<string, unknown>} opts
         */
        async create(modelPath, opts) {
          createdSessions.push({modelPath, opts});
          return {
            inputNames: ['data'],
            outputNames: ['output'],
            /**
             * @param {Record<string, {type: string, data: Float32Array, dims: number[]}>} feeds
             */
            async run(feeds) {
              runCalls += 1;
              assert.ok(feeds.data, 'expected input tensor under key "data"');
              assert.equal(feeds.data.type, 'float32');
              assert.deepEqual(feeds.data.dims, [1, 3, 416, 416]);
              return {output: {data: fakeOutput, dims: [1, 3598, 112]}};
            },
            async release() {
              releaseCalls += 1;
            },
          };
        },
      },
    };

    const workerSession = new OnnxWorkerSession({
      loadOrt: () => mockOrt,
      cpuCount: 8,
    });

    const init1 = await workerSession.init('/models/nanodet-plus-m_416.onnx');
    const init2 = await workerSession.init('/models/nanodet-plus-m_416.onnx');
    assert.equal(createdSessions.length, 1);
    assert.equal(init1.modelPath, '/models/nanodet-plus-m_416.onnx');
    assert.equal(init2.modelPath, '/models/nanodet-plus-m_416.onnx');
    assert.equal(mockOrt.env.wasm.simd, true);
    assert.equal(mockOrt.env.wasm.numThreads, 2);
    assert.deepEqual(createdSessions[0].opts.executionProviders, ['wasm']);
    assert.equal(createdSessions[0].opts.graphOptimizationLevel, 'all');
    assert.equal(createdSessions[0].opts.enableCpuMemArena, false);
    assert.equal(createdSessions[0].opts.enableMemPattern, false);
    assert.equal(createdSessions[0].opts.logSeverityLevel, 3);

    const frame = createSolidYuv420(HD_W, HD_H, [120, 128, 128]);
    const res = await workerSession.infer({
      width: HD_W,
      height: HD_H,
      frame,
      targets: [{target: 'tv', minConfidence: 0.4}],
    });
    assert.equal(runCalls, 1);
    assert.equal(res.detections.length, 1);
    assert.equal(res.detections[0].target, 'tv');
    assert.ok(Math.abs(res.detections[0].score - 0.88) < 1e-4);
    assert.ok(res.topScores && Math.abs(res.topScores.tv - 0.88) < 1e-4, 'infer must report topScores for targets');
    assert.equal(res.candidates.length, 0, 'No sub-threshold candidate when target already matched');

    const resBelow = await workerSession.infer({
      width: HD_W,
      height: HD_H,
      frame,
      targets: [{target: 'tv', minConfidence: 0.95}],
    });
    assert.equal(resBelow.detections.length, 0);
    assert.ok(
      resBelow.topScores && Math.abs(resBelow.topScores.tv - 0.88) < 1e-4,
      'topScores must report best raw score even when below minConfidence'
    );
    assert.equal(
      resBelow.candidates.length,
      1,
      'Must return best sub-threshold candidate box when 0.15 <= score < min'
    );
    assert.equal(resBelow.candidates[0].target, 'tv');
    assert.ok(Math.abs(resBelow.candidates[0].score - 0.88) < 1e-4);
    assert.equal(resBelow.candidates[0].box.length, 4);

    await workerSession.shutdown();
    assert.equal(releaseCalls, 1);
    assert.equal(workerSession.isReady(), false);
  });
});
