// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for parent-side OnnxMaskLocator: lazy child_process.fork(), pre-warm on MOVING,
 * serialized single-worker multi-camera queue, idle-unload clean child exit, BRIDGE_MASK_MODEL_PATH
 * override, crash/timeout fail-safe recovery, and zero-cost behavior (src/detection/locators/onnx-locator.js).
 */
'use strict';

const {EventEmitter} = require('node:events');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {resolveCameraConfig} = require('../../../../src/infra/config');
const {PrivacyMaskTracker} = require('../../../../src/detection/tracker');
const {MaskLocatorRegistry} = require('../../../../src/detection/locators/locators');
const {OnnxMaskLocator, DEFAULT_ONNX_MODEL_PATH} = require('../../../../src/detection/locators/onnx-locator');

const TEST_W = 320;
const TEST_H = 180;
const TEST_YUV_BYTES = (TEST_W * TEST_H * 3) / 2;

/**
 * Creates a deferred promise with explicit `resolve` control for deterministic test barriers.
 *
 * @returns {{ promise: Promise<void>, resolve: () => void }}
 */
function createDeferred() {
  /** @type {() => void} */
  let resolve = () => {};
  const promise = new Promise((res) => {
    resolve = () => res(undefined);
  });
  return {promise, resolve};
}

/**
 * Drains queued microtasks so async IPC callbacks and timer callbacks settle deterministically.
 *
 * @param {number} [turns=6] - Number of microtask turns to yield.
 * @returns {Promise<void>}
 */
async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/**
 * Creates a fake forked child process implementing the IPC surface used by OnnxMaskLocator.
 */
class FakeWorkerChild extends EventEmitter {
  /**
   * @param {(msg: Record<string, unknown>, child: FakeWorkerChild) => void} [onSend] - Custom IPC handler.
   */
  constructor(onSend) {
    super();
    /** @type {Array<Record<string, unknown>>} */
    this.sentMessages = [];
    /** @type {string[]} */
    this.killedSignals = [];
    /** @type {boolean} */
    this.connected = true;
    /** @type {number} */
    this.pid = 90001;
    /** @type {EventEmitter} */
    this.stderr = new EventEmitter();
    /** @type {((msg: Record<string, unknown>, child: FakeWorkerChild) => void)|undefined} */
    this._onSend = onSend;
  }

  /**
   * @param {Record<string, unknown>} msg
   * @param {(err: Error | null) => void} [cb]
   * @returns {boolean}
   */
  send(msg, cb) {
    if (!this.connected) {
      if (typeof cb === 'function') {
        queueMicrotask(() => cb(new Error('ERR_IPC_CHANNEL_CLOSED')));
      }
      return false;
    }
    this.sentMessages.push(msg);
    if (this._onSend) {
      this._onSend(msg, this);
    }
    if (typeof cb === 'function') {
      queueMicrotask(() => cb(null));
    }
    return true;
  }

  /**
   * @param {string} [signal='SIGTERM']
   * @returns {boolean}
   */
  kill(signal = 'SIGTERM') {
    this.killedSignals.push(signal);
    if (this.connected) {
      this.connected = false;
      queueMicrotask(() => {
        this.emit('exit', null, signal);
      });
    }
    return true;
  }

  /**
   * Simulates clean process exit with exit code.
   *
   * @param {number|null} code
   * @param {string|null} [signal=null]
   */
  simulateExit(code, signal = null) {
    this.connected = false;
    this.emit('exit', code, signal);
  }
}

/**
 * Creates a synthetic YUV420p frame buffer with optional distinct pattern for scene-change tests.
 *
 * @param {number} [variant=0] - Pattern variant.
 * @returns {Uint8Array}
 */
function createTestYuvFrame(variant = 0) {
  const buf = new Uint8Array(TEST_YUV_BYTES);
  const ySize = TEST_W * TEST_H;
  buf.fill(128, ySize);
  for (let y = 0; y < TEST_H; y++) {
    for (let x = 0; x < TEST_W; x++) {
      const check = variant === 0 ? ((x >> 4) + (y >> 4)) % 2 : ((x >> 3) + (y >> 5)) % 2;
      buf[y * TEST_W + x] = check === 0 ? 40 : 200;
    }
  }
  return buf;
}

describe('Parent-Side OnnxMaskLocator (Lazy Fork, Queue, Pre-Warm & Idle Unload)', () => {
  it('incurs zero fork cost when never requested and skips spawning on empty/non-COCO/invalid requests', async () => {
    // Verify: OnnxMaskLocator never forks on construction, empty masks, non-COCO targets, or invalid frame sizes.
    let forkCount = 0;
    const locator = new OnnxMaskLocator({
      forkFn: () => {
        forkCount += 1;
        return /** @type {never} */ (new FakeWorkerChild());
      },
    });

    assert.equal(locator.name, 'onnx');
    assert.equal(locator.isWorkerRunning(), false);
    assert.equal(locator.isWorkerReady(), false);
    assert.equal(forkCount, 0);

    const frame = createTestYuvFrame();
    const emptyRes = await locator.locate({
      cameraName: 'cam_idle',
      frame,
      width: TEST_W,
      height: TEST_H,
      masks: [],
      lockedBoxes: new Map(),
      now: 1000,
    });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.detections.length, 0);
    assert.equal(forkCount, 0);

    const invalidRes = await locator.locate({
      cameraName: 'cam_idle',
      frame: new Uint8Array(10),
      width: TEST_W,
      height: TEST_H,
      masks: [
        resolveCameraConfig({
          name: 'cam_idle',
          rtsp_url: 'rtsp://192.0.2.30:554/live0',
          privacy_masks: [{id: 'living_tv', target: 'tv'}],
        }).privacyMasks[0],
      ],
      lockedBoxes: new Map(),
      now: 2000,
    });
    assert.equal(invalidRes.ok, false);
    assert.equal(forkCount, 0);
  });

  it('lazy-forks with advanced serialization on prewarm (MOVING) and forwards modelPath override', async () => {
    // Verify: prewarm() forks once with serialization:'advanced', forwards custom model path, and wires into MOVING.
    /** @type {Array<{modulePath: string, opts: Record<string, unknown>, child: FakeWorkerChild}>} */
    const spawned = [];
    const readySent = createDeferred();
    const locator = new OnnxMaskLocator({
      modelPath: '/config/models/custom-nanodet.onnx',
      idleUnloadMs: 0,
      forkFn: (modulePath, _args, opts) => {
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => {
              c.emit('message', {type: 'ready', id: msg.id, loadMs: 12, modelPath: msg.modelPath});
              readySent.resolve();
            });
          } else if (msg.type === 'shutdown') {
            queueMicrotask(() => {
              c.emit('message', {type: 'shutdown_ack', id: msg.id});
              c.simulateExit(0);
            });
          }
        });
        spawned.push({modulePath: String(modulePath), opts: /** @type {Record<string, unknown>} */ (opts), child});
        return /** @type {never} */ (child);
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'nursery_cam',
      rtsp_url: 'rtsp://192.0.2.31:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const registry = new MaskLocatorRegistry().register('onnx', locator);
    const tracker = new PrivacyMaskTracker(camCfg, {locators: registry, cacheDir: '', width: TEST_W, height: TEST_H});

    // Baseline frame keeps tracker STABLE -> no fork yet
    tracker.evaluateFrame(createTestYuvFrame(0), 1000);
    assert.equal(spawned.length, 0);

    // Scene change transitions STABLE -> MOVING -> triggers locator.prewarm()
    const evalMoving = tracker.evaluateFrame(createTestYuvFrame(1), 2000);
    assert.equal(evalMoving.state, 'moving');
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.serialization, 'advanced');
    assert.equal(spawned[0].child.sentMessages[0].type, 'init');
    assert.equal(spawned[0].child.sentMessages[0].modelPath, '/config/models/custom-nanodet.onnx');

    // Duplicate prewarm while starting/warm does not spawn a second child
    locator.prewarm();
    await readySent.promise;
    await flushMicrotasks();
    assert.equal(spawned.length, 1);
    assert.equal(locator.isWorkerReady(), true);

    await locator.shutdown();
    assert.equal(locator.isWorkerRunning(), false);
  });

  it('uses built-in DEFAULT_ONNX_MODEL_PATH when no explicit override is set', async () => {
    // Verify: OnnxMaskLocator defaults to DEFAULT_ONNX_MODEL_PATH when BRIDGE_MASK_MODEL_PATH is unset.
    assert.equal(DEFAULT_ONNX_MODEL_PATH, '/app/models/nanodet-plus-m_416.onnx');
    /** @type {FakeWorkerChild[]} */
    const children = [];
    const readySent = createDeferred();
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () => {
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => {
              c.emit('message', {type: 'ready', id: msg.id, loadMs: 5, modelPath: msg.modelPath});
              readySent.resolve();
            });
          } else if (msg.type === 'shutdown') {
            queueMicrotask(() => {
              c.emit('message', {type: 'shutdown_ack', id: msg.id});
              c.simulateExit(0);
            });
          }
        });
        children.push(child);
        return /** @type {never} */ (child);
      },
    });
    locator.prewarm();
    await readySent.promise;
    await flushMicrotasks();
    assert.equal(children[0].sentMessages[0].modelPath, '/app/models/nanodet-plus-m_416.onnx');
    await locator.shutdown();
  });

  it('serializes concurrent multi-camera locate() calls onto one shared worker in FIFO order', async () => {
    // Verify: Concurrent locate() calls from 3 cameras share 1 child and never overlap infer IPC messages.
    let activeInfers = 0;
    let maxConcurrentInfers = 0;
    let forkCount = 0;
    /** @type {string[]} */
    const completionOrder = [];
    /** @type {Array<{id: unknown, child: FakeWorkerChild, started: ReturnType<typeof createDeferred>}>} */
    const inferGates = [];
    const firstInferStarted = createDeferred();

    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () => {
        forkCount += 1;
        return /** @type {never} */ (
          new FakeWorkerChild((msg, c) => {
            if (msg.type === 'init') {
              queueMicrotask(() => c.emit('message', {type: 'ready', id: msg.id, loadMs: 5, modelPath: msg.modelPath}));
            } else if (msg.type === 'infer') {
              activeInfers += 1;
              maxConcurrentInfers = Math.max(maxConcurrentInfers, activeInfers);
              const started = createDeferred();
              inferGates.push({id: msg.id, child: c, started});
              if (inferGates.length === 1) {
                firstInferStarted.resolve();
              } else {
                queueMicrotask(() => {
                  activeInfers -= 1;
                  c.emit('message', {
                    type: 'result',
                    id: msg.id,
                    durationMs: 15,
                    detections: [{target: 'tv', score: 0.85, box: [0.2, 0.2, 0.3, 0.3]}],
                  });
                });
              }
            } else if (msg.type === 'shutdown') {
              queueMicrotask(() => {
                c.emit('message', {type: 'shutdown_ack', id: msg.id});
                c.simulateExit(0);
              });
            }
          })
        );
      },
    });

    const camA = resolveCameraConfig({
      name: 'cam_a',
      rtsp_url: 'rtsp://192.0.2.32:554/live0',
      privacy_masks: [{id: 'tv_a', target: 'tv'}],
    });
    const camB = resolveCameraConfig({
      name: 'cam_b',
      rtsp_url: 'rtsp://192.0.2.33:554/live0',
      privacy_masks: [{id: 'tv_b', target: 'tv'}],
    });
    const camC = resolveCameraConfig({
      name: 'cam_c',
      rtsp_url: 'rtsp://192.0.2.34:554/live0',
      privacy_masks: [{id: 'tv_c', target: 'tv'}],
    });
    const frame = createTestYuvFrame();

    const pA = locator
      .locate({
        cameraName: 'cam_a',
        frame,
        width: TEST_W,
        height: TEST_H,
        masks: camA.privacyMasks,
        lockedBoxes: new Map(),
        now: 1000,
      })
      .then((res) => {
        completionOrder.push('cam_a');
        return res;
      });
    const pB = locator
      .locate({
        cameraName: 'cam_b',
        frame,
        width: TEST_W,
        height: TEST_H,
        masks: camB.privacyMasks,
        lockedBoxes: new Map(),
        now: 1001,
      })
      .then((res) => {
        completionOrder.push('cam_b');
        return res;
      });
    const pC = locator
      .locate({
        cameraName: 'cam_c',
        frame,
        width: TEST_W,
        height: TEST_H,
        masks: camC.privacyMasks,
        lockedBoxes: new Map(),
        now: 1002,
      })
      .then((res) => {
        completionOrder.push('cam_c');
        return res;
      });

    await firstInferStarted.promise;
    await flushMicrotasks();
    // While cam_a is in flight, cam_b and cam_c must stay queued without overlapping infer IPC messages.
    assert.equal(activeInfers, 1);
    assert.equal(locator.getPendingCount(), 3);
    activeInfers -= 1;
    inferGates[0].child.emit('message', {
      type: 'result',
      id: inferGates[0].id,
      durationMs: 15,
      detections: [{target: 'tv', score: 0.85, box: [0.2, 0.2, 0.3, 0.3]}],
    });

    const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
    assert.equal(forkCount, 1);
    assert.equal(maxConcurrentInfers, 1);
    assert.deepEqual(completionOrder, ['cam_a', 'cam_b', 'cam_c']);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    assert.equal(rC.ok, true);
    assert.equal(rA.detections.length, 1);
    assert.equal(rA.detections[0].detector, 'onnx');

    await locator.shutdown();
  });

  it('unloads idle worker cleanly after idleUnloadMs and respawns lazily on next locate', async (t) => {
    // Verify: Worker exits cleanly after worker_idle_unload_secs idle period for OS RSS reclamation and respawns.
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {FakeWorkerChild[]} */
    const children = [];
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 40,
      forkFn: () => {
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => c.emit('message', {type: 'ready', id: msg.id, loadMs: 5, modelPath: msg.modelPath}));
          } else if (msg.type === 'infer') {
            queueMicrotask(() =>
              c.emit('message', {
                type: 'result',
                id: msg.id,
                durationMs: 5,
                detections: [{target: 'tv', score: 0.9, box: [0.1, 0.1, 0.2, 0.2]}],
              })
            );
          } else if (msg.type === 'shutdown') {
            queueMicrotask(() => {
              c.emit('message', {type: 'shutdown_ack', id: msg.id});
              c.simulateExit(0);
            });
          }
        });
        children.push(child);
        return /** @type {never} */ (child);
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'idle_cam',
      rtsp_url: 'rtsp://192.0.2.35:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const req = {
      cameraName: 'idle_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    const r1 = await locator.locate(req);
    assert.equal(r1.ok, true);
    assert.equal(children.length, 1);
    assert.equal(locator.isWorkerRunning(), true);

    // Let _drainQueue()'s finally block arm the idle-unload timer before ticking fake time.
    await flushMicrotasks();
    // Advance to just before idleUnloadMs (still running), then cross idleUnloadMs -> clean shutdown and exit.
    t.mock.timers.tick(39);
    await flushMicrotasks();
    assert.equal(locator.isWorkerRunning(), true);
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(locator.isWorkerRunning(), false);
    assert.equal(
      children[0].sentMessages.some((m) => m.type === 'shutdown'),
      true
    );

    // Next locate() lazily forks a fresh child and succeeds
    const r2 = await locator.locate(req);
    assert.equal(r2.ok, true);
    assert.equal(children.length, 2);
    assert.equal(locator.isWorkerRunning(), true);

    await locator.shutdown();
  });

  it('keeps idle-unload timer armed when prewarm() is called on an already-ready worker', async (t) => {
    // Verify: Calling prewarm() on a warm quiet worker refreshes idleUnloadMs instead of cancelling unload permanently.
    t.mock.timers.enable({apis: ['setTimeout']});
    /** @type {FakeWorkerChild[]} */
    const children = [];
    const readySent = createDeferred();
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 40,
      forkFn: () => {
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => {
              c.emit('message', {type: 'ready', id: msg.id, loadMs: 5, modelPath: msg.modelPath});
              readySent.resolve();
            });
          } else if (msg.type === 'shutdown') {
            queueMicrotask(() => {
              c.emit('message', {type: 'shutdown_ack', id: msg.id});
              c.simulateExit(0);
            });
          }
        });
        children.push(child);
        return /** @type {never} */ (child);
      },
    });
    t.after(async () => {
      await locator.shutdown();
    });

    locator.prewarm();
    await readySent.promise;
    await flushMicrotasks();
    assert.equal(children.length, 1);
    assert.equal(locator.isWorkerReady(), true);

    // Second prewarm while already ready with no subsequent locate() must still unload after idleUnloadMs
    locator.prewarm();
    t.mock.timers.tick(39);
    await flushMicrotasks();
    assert.equal(locator.isWorkerRunning(), true);
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(locator.isWorkerRunning(), false);
    assert.equal(
      children[0].sentMessages.some((m) => m.type === 'shutdown'),
      true
    );
  });

  it('recovers fail-safely from mid-inference worker crashes and timeouts without rejecting', async (t) => {
    // Verify: Crash or timeout resolves ok:false without taking down parent and spawns a fresh worker next call.
    t.mock.timers.enable({apis: ['setTimeout']});
    let spawnIdx = 0;
    const timeoutInferStarted = createDeferred();
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      inferTimeoutMs: 40,
      forkFn: () => {
        spawnIdx += 1;
        const idx = spawnIdx;
        return /** @type {never} */ (
          new FakeWorkerChild((msg, c) => {
            if (msg.type === 'init') {
              queueMicrotask(() => c.emit('message', {type: 'ready', id: msg.id, loadMs: 5, modelPath: msg.modelPath}));
            } else if (msg.type === 'infer') {
              if (idx === 1) {
                // Worker 1 crashes mid-inference
                queueMicrotask(() => c.simulateExit(137, 'SIGKILL'));
              } else if (idx === 2) {
                // Worker 2 hangs forever -> triggers inferTimeoutMs
                timeoutInferStarted.resolve();
              } else {
                // Worker 3 succeeds normally
                queueMicrotask(() =>
                  c.emit('message', {
                    type: 'result',
                    id: msg.id,
                    durationMs: 8,
                    detections: [{target: 'tv', score: 0.77, box: [0.3, 0.2, 0.3, 0.3]}],
                  })
                );
              }
            } else if (msg.type === 'shutdown') {
              queueMicrotask(() => {
                c.emit('message', {type: 'shutdown_ack', id: msg.id});
                c.simulateExit(0);
              });
            }
          })
        );
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'resilient_cam',
      rtsp_url: 'rtsp://192.0.2.36:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const req = {
      cameraName: 'resilient_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    const rCrash = await locator.locate(req);
    assert.equal(rCrash.ok, false);
    assert.equal(rCrash.detector, 'onnx');
    assert.equal(rCrash.detections.length, 0);
    assert.ok(rCrash.error && rCrash.error.length > 0);
    assert.equal(locator.isWorkerRunning(), false);

    const timeoutPromise = locator.locate(req);
    await timeoutInferStarted.promise;
    t.mock.timers.tick(40);
    const rTimeout = await timeoutPromise;
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.detections.length, 0);
    assert.ok(rTimeout.error && rTimeout.error.includes('timed out'));
    assert.equal(locator.isWorkerRunning(), false);

    const rRecovered = await locator.locate(req);
    assert.equal(rRecovered.ok, true);
    assert.equal(rRecovered.detections.length, 1);
    assert.ok(Math.abs(rRecovered.detections[0].score - 0.77) < 1e-4);
    assert.equal(spawnIdx, 3);

    await locator.shutdown();
  });

  it('handles IPC error replies for init rejection and mid-inference failures safely', async () => {
    // Verify: init error kills the child and rejects locate; mid-infer error resolves ok:false and keeps worker ready.
    let spawnIdx = 0;
    let inferIdx = 0;
    /** @type {FakeWorkerChild[]} */
    const children = [];
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () => {
        spawnIdx += 1;
        const idx = spawnIdx;
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => {
              if (idx === 1) {
                c.emit('message', {type: 'error', id: msg.id, error: 'corrupt model header'});
              } else {
                c.emit('message', {type: 'ready', id: msg.id, loadMs: 3, modelPath: msg.modelPath});
              }
            });
          } else if (msg.type === 'infer') {
            inferIdx += 1;
            const currentInfer = inferIdx;
            queueMicrotask(() => {
              if (currentInfer === 1) {
                c.emit('message', {type: 'error', id: msg.id, error: 'tensor mismatch'});
              } else if (currentInfer === 2) {
                c.emit('message', {type: 'error', id: msg.id});
              } else {
                c.emit('message', {
                  type: 'result',
                  id: msg.id,
                  durationMs: 4,
                  detections: [{target: 'tv', score: 0.91, box: [0.1, 0.2, 0.3, 0.4]}],
                  topScores: {tv: 0.91},
                  candidates: [{target: 'tv', score: 0.2, box: [0.1, 0.2, 0.3, 0.4]}],
                });
              }
            });
          } else if (msg.type === 'shutdown') {
            queueMicrotask(() => c.simulateExit(0));
          }
        });
        children.push(child);
        return /** @type {never} */ (child);
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'ipc_err_cam',
      rtsp_url: 'rtsp://192.0.2.37:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const req = {
      cameraName: 'ipc_err_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    const initErr = await locator.locate(req);
    assert.equal(initErr.ok, false);
    assert.equal(initErr.error, 'corrupt model header');
    assert.equal(locator.isWorkerRunning(), false);
    assert.deepEqual(children[0].killedSignals, ['SIGTERM']);

    const inferErr = await locator.locate(req);
    assert.equal(inferErr.ok, false);
    assert.equal(inferErr.error, 'tensor mismatch');
    assert.equal(locator.isWorkerReady(), true);
    assert.equal(spawnIdx, 2);

    const blankErr = await locator.locate(req);
    assert.equal(blankErr.ok, false);
    assert.equal(blankErr.error, 'ONNX worker error');
    assert.equal(locator.isWorkerReady(), true);

    const recovered = await locator.locate(req);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.detections.length, 1);
    assert.equal(spawnIdx, 2);

    await locator.shutdown();
  });

  it('captures truncated stderr tail and handles child error events and stderr pipe errors', async () => {
    // Verify: child error event fails active job with stderr tail truncated to last 1024 chars; stderr errors ignored.
    const prefix = 'HEADER_DROPPED_';
    const tail = 'Z'.repeat(1024);
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () =>
        /** @type {never} */ (
          new FakeWorkerChild((msg, c) => {
            if (msg.type === 'init') {
              queueMicrotask(() => {
                c.stderr.emit('data', Buffer.from(prefix + tail));
                c.stderr.emit('error', new Error('EPIPE'));
                c.emit('error', new Error('spawn ENOMEM'));
              });
            }
          })
        ),
    });

    const camCfg = resolveCameraConfig({
      name: 'stderr_cam',
      rtsp_url: 'rtsp://192.0.2.38:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const res = await locator.locate({
      cameraName: 'stderr_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });
    assert.equal(res.ok, false);
    assert.ok(res.error && res.error.includes('ONNX worker process error: spawn ENOMEM'));
    assert.ok(res.error && res.error.includes('(stderr: ' + tail + ')'));
    assert.equal(res.error && res.error.includes('HEADER_DROPPED_'), false);
    assert.equal(locator.isWorkerRunning(), false);
  });

  it('fails gracefully when IPC is disconnected, send throws synchronously, or callback errors', async () => {
    // Verify: disconnected child, synchronous send throw, and async send error callback all resolve ok:false.
    let spawnIdx = 0;
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () => {
        spawnIdx += 1;
        const idx = spawnIdx;
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => c.emit('message', {type: 'ready', id: msg.id, loadMs: 2, modelPath: msg.modelPath}));
          }
        });
        if (idx === 1) {
          child.connected = false;
        } else if (idx === 2) {
          child.send = () => {
            throw new Error('sync IPC failure');
          };
        } else if (idx === 3) {
          child.send = (_msg, cb) => {
            if (typeof cb === 'function') {
              queueMicrotask(() => cb(new Error('async IPC failure')));
            }
            return true;
          };
        }
        return /** @type {never} */ (child);
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'ipc_send_cam',
      rtsp_url: 'rtsp://192.0.2.39:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const req = {
      cameraName: 'ipc_send_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    const disconnectedRes = await locator.locate(req);
    assert.equal(disconnectedRes.ok, false);
    assert.equal(disconnectedRes.error, 'ONNX worker IPC channel closed during init');

    const syncThrowRes = await locator.locate(req);
    assert.equal(syncThrowRes.ok, false);
    assert.equal(syncThrowRes.error, 'ONNX worker IPC send failed during init: sync IPC failure');

    const asyncCbRes = await locator.locate(req);
    assert.equal(asyncCbRes.ok, false);
    assert.equal(asyncCbRes.error, 'ONNX worker IPC send failed during init: async IPC failure');
    assert.equal(locator.isWorkerRunning(), false);
  });

  it('fails in-flight and queued jobs during shutdown() and falls back to SIGTERM after shutdownGraceMs', async (t) => {
    // Verify: shutdown() fails queued/active jobs and force-stops a child after shutdownGraceMs.
    t.mock.timers.enable({apis: ['setTimeout']});
    const firstInferStarted = createDeferred();
    /** @type {FakeWorkerChild[]} */
    const children = [];
    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      shutdownGraceMs: 250,
      forkFn: () => {
        const child = new FakeWorkerChild((msg, c) => {
          if (msg.type === 'init') {
            queueMicrotask(() => c.emit('message', {type: 'ready', id: msg.id, loadMs: 2, modelPath: msg.modelPath}));
          } else if (msg.type === 'infer') {
            // Leave infer hanging while additional requests queue behind it.
            firstInferStarted.resolve();
          }
          // Intentionally ignore msg.type === 'shutdown' to exercise forceStop after shutdownGraceMs.
        });
        children.push(child);
        return /** @type {never} */ (child);
      },
    });

    const camCfg = resolveCameraConfig({
      name: 'shutdown_q_cam',
      rtsp_url: 'rtsp://192.0.2.40:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const req = {
      cameraName: 'shutdown_q_cam',
      frame: createTestYuvFrame(),
      width: TEST_W,
      height: TEST_H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    const p1 = locator.locate(req);
    const p2 = locator.locate(req);
    const p3 = locator.locate(req);
    await firstInferStarted.promise;
    assert.equal(locator.getPendingCount(), 3);

    let shutdownResolved = false;
    const shutdownPromise = locator.shutdown().then(() => {
      shutdownResolved = true;
    });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    assert.equal(r3.ok, false);
    assert.equal(r1.error, 'ONNX locator shut down');
    assert.equal(r2.error, 'ONNX locator shut down');
    assert.equal(r3.error, 'ONNX locator shut down');

    // Child ignored shutdown IPC; SIGTERM fallback fires only after shutdownGraceMs.
    await flushMicrotasks();
    assert.equal(shutdownResolved, false);
    assert.deepEqual(children[0].killedSignals, []);
    t.mock.timers.tick(249);
    await flushMicrotasks();
    assert.equal(shutdownResolved, false);
    t.mock.timers.tick(1);
    await shutdownPromise;
    assert.equal(shutdownResolved, true);
    assert.deepEqual(children[0].killedSignals, ['SIGTERM']);
  });
});
