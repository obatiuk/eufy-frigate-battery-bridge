// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Layer 1 NanoDet-Plus ONNX worker preprocessing, GFL + per-class NMS decoding,
 * COCO-80 label lookup, and isolated worker session lifecycle (src/detection/locators/onnx-worker.js).
 */
'use strict';

const {fork} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  IPC_TYPES,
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
} = require('../../../../src/detection/locators/onnx-worker');

const WORKER_SCRIPT_PATH = path.resolve(__dirname, '../../../../src/detection/locators/onnx-worker.js');
const REPO_TMP_DIR = path.resolve(__dirname, '../../../../.tmp');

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

  it('startForkedWorkerLoop handles malformed IPC, error replies, shutdown, and disconnect', async (t) => {
    // Verify: worker loop ignores non-object IPC, replies error, acks shutdown, and exits on disconnect.
    /**
     * @param {import('node:child_process').ChildProcess} child
     * @returns {() => Promise<Record<string, unknown>>}
     */
    const createMessageReader = (child) => {
      /** @type {Array<Record<string, unknown>>} */
      const buffered = [];
      /** @type {Array<(msg: Record<string, unknown>) => void>} */
      const waiters = [];
      child.on('message', (msg) => {
        const rec = /** @type {Record<string, unknown>} */ (msg);
        const waiter = waiters.shift();
        if (waiter) {
          waiter(rec);
          return;
        }
        buffered.push(rec);
      });
      return () => {
        const next = buffered.shift();
        if (next) {
          return Promise.resolve(next);
        }
        return new Promise((resolve) => {
          waiters.push(resolve);
        });
      };
    };

    /**
     * @param {import('node:child_process').ChildProcess} child
     * @returns {Promise<{code: number|null, signal: NodeJS.Signals|null}>}
     */
    const waitForExit = (child) =>
      new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({code, signal}));
      });

    const childA = fork(WORKER_SCRIPT_PATH, [], {
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    t.after(() => {
      if (childA.exitCode === null && childA.signalCode === null) {
        childA.kill('SIGKILL');
      }
    });
    const nextMsgA = createMessageReader(childA);
    const exitA = waitForExit(childA);

    // Malformed non-object messages must not crash or emit replies.
    childA.send(/** @type {never} */ (null));
    childA.send(/** @type {never} */ ('not-an-object'));
    childA.send(/** @type {never} */ (123));

    childA.send({type: IPC_TYPES.INIT, id: 10, modelPath: '/nonexistent/missing.onnx', numThreads: 1});
    const initErr = await nextMsgA();
    assert.equal(initErr.type, IPC_TYPES.ERROR);
    assert.equal(initErr.id, 10);
    assert.equal(typeof initErr.error, 'string');
    assert.ok(String(initErr.error).length > 0);

    childA.send({
      type: IPC_TYPES.INFER,
      id: 11,
      modelPath: '/nonexistent/missing.onnx',
      width: 320,
      height: 180,
      frame: new Uint8Array(0),
      targets: [],
    });
    const inferErr = await nextMsgA();
    assert.equal(inferErr.type, IPC_TYPES.ERROR);
    assert.equal(inferErr.id, 11);
    assert.equal(typeof inferErr.error, 'string');
    assert.ok(String(inferErr.error).length > 0);

    childA.send({type: IPC_TYPES.SHUTDOWN, id: 12});
    const ack = await nextMsgA();
    assert.deepEqual(ack, {type: IPC_TYPES.SHUTDOWN_ACK, id: 12});
    assert.deepEqual(await exitA, {code: 0, signal: null});

    // Disconnect triggers graceful shutdown and exit(0).
    const childB = fork(WORKER_SCRIPT_PATH, [], {
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    t.after(() => {
      if (childB.exitCode === null && childB.signalCode === null) {
        childB.kill('SIGKILL');
      }
    });
    const nextMsgB = createMessageReader(childB);
    const exitB = waitForExit(childB);

    // Wait for one IPC round-trip so process.on('disconnect') is registered before closing IPC.
    childB.send({type: IPC_TYPES.INIT, id: 20, modelPath: '/nonexistent/missing.onnx'});
    const readyCheckErr = await nextMsgB();
    assert.equal(readyCheckErr.type, IPC_TYPES.ERROR);
    childB.disconnect();
    assert.deepEqual(await exitB, {code: 0, signal: null});
  });

  it('startForkedWorkerLoop handles init -> ready, infer -> result, and shutdown_ack with stubbed ORT', async (t) => {
    // Verify: forked worker loop emits ready, result with decoded detections, and shutdown_ack over IPC.
    fs.mkdirSync(REPO_TMP_DIR, {recursive: true});
    const tmpDir = fs.mkdtempSync(path.join(REPO_TMP_DIR, 'onnx-worker-loop-'));
    const preloadPath = path.join(tmpDir, 'mock-ort.js');
    t.after(() => {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    const preloadSource = [
      "'use strict';",
      "const Module = require('node:module');",
      'const origLoad = Module._load;',
      'const stride = 112;',
      'const anchors = 3598;',
      'const fakeOutput = new Float32Array(anchors * stride);',
      // stride=16 starts at 52*52 = 2704; gx=15, gy=13 -> 2704 + 13*26 + 15 = 3057
      'const row = (52 * 52 + 13 * 26 + 15) * stride;',
      'fakeOutput[row + 62] = 0.88;',
      'const bins = [3, 2, 4, 2];',
      'for (let side = 0; side < 4; side++) {',
      '  for (let b = 0; b < 8; b++) fakeOutput[row + 80 + side * 8 + b] = b === bins[side] ? 20 : -20;',
      '}',
      'const mockOrt = {',
      '  env: { wasm: { simd: false, numThreads: 0 } },',
      '  Tensor: class MockTensor {',
      '    constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }',
      '  },',
      '  InferenceSession: {',
      '    async create() {',
      '      return {',
      "        inputNames: ['data'],",
      "        outputNames: ['output'],",
      '        async run() { return { output: { data: fakeOutput, dims: [1, anchors, stride] } }; },',
      '        async release() {},',
      '      };',
      '    },',
      '  },',
      '};',
      'Module._load = function (request, parent, isMain) {',
      "  if (request === 'onnxruntime-web') return mockOrt;",
      '  return origLoad.apply(this, arguments);',
      '};',
    ].join('\n');
    fs.writeFileSync(preloadPath, preloadSource, 'utf8');

    const child = fork(WORKER_SCRIPT_PATH, [], {
      execArgv: ['-r', preloadPath],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });

    /** @type {Array<Record<string, unknown>>} */
    const buffered = [];
    /** @type {Array<(msg: Record<string, unknown>) => void>} */
    const waiters = [];
    child.on('message', (msg) => {
      const rec = /** @type {Record<string, unknown>} */ (msg);
      const waiter = waiters.shift();
      if (waiter) {
        waiter(rec);
        return;
      }
      buffered.push(rec);
    });
    const nextMsg = () => {
      const next = buffered.shift();
      return next ? Promise.resolve(next) : new Promise((resolve) => waiters.push(resolve));
    };
    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({code, signal}));
    });

    child.send({type: IPC_TYPES.INIT, id: 1, modelPath: '/virtual/nanodet.onnx', numThreads: 2});
    const readyMsg = await nextMsg();
    assert.equal(readyMsg.type, IPC_TYPES.READY);
    assert.equal(readyMsg.id, 1);
    assert.equal(readyMsg.modelPath, '/virtual/nanodet.onnx');
    assert.equal(typeof readyMsg.loadMs, 'number');

    const frame = createSolidYuv420(HD_W, HD_H, [120, 128, 128]);
    child.send({
      type: IPC_TYPES.INFER,
      id: 2,
      width: HD_W,
      height: HD_H,
      frame,
      targets: [{target: 'tv', minConfidence: 0.4}],
    });
    const resultMsg = await nextMsg();
    assert.equal(resultMsg.type, IPC_TYPES.RESULT);
    assert.equal(resultMsg.id, 2);
    const detections = /** @type {Array<{target: string, score: number}>} */ (resultMsg.detections);
    assert.equal(detections.length, 1);
    assert.equal(detections[0].target, 'tv');
    assert.ok(Math.abs(detections[0].score - 0.88) < 1e-4);

    child.send({type: IPC_TYPES.SHUTDOWN, id: 3});
    const ack = await nextMsg();
    assert.deepEqual(ack, {type: IPC_TYPES.SHUTDOWN_ACK, id: 3});
    assert.deepEqual(await exitPromise, {code: 0, signal: null});
  });
});
