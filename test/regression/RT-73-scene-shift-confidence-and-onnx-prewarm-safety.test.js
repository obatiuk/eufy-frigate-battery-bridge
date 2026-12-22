// Regression: scene_shift below ONNX min_confidence was dropped; ONNX prewarm/unload had sync-throw & timer races.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-73 (docs/regression/RT-73-scene-shift-confidence-and-onnx-prewarm-safety.md).
 */
'use strict';

const {EventEmitter} = require('node:events');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {MASK_DETECTORS, MASK_IR_MODES, resolveCameraConfig} = require('../../src/infra/config');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../src/detection/tracker');
const {OnnxMaskLocator} = require('../../src/detection/locators/onnx-locator');
const {log} = require('../../src/infra/logger');

/**
 * Builds a deterministic 64x36 YUV420p frame with optional monochrome IR chroma.
 *
 * @param {boolean} isIr - Whether to use neutral chroma (128).
 * @returns {Buffer}
 */
function makeSmallFrame(isIr) {
  const w = 64;
  const h = 36;
  const ySize = w * h;
  const uvSize = (w >> 1) * (h >> 1);
  const buf = Buffer.alloc(ySize + uvSize * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      buf[y * w + x] = ((x >> 2) + (y >> 2)) % 2 === 0 ? 60 : 190;
    }
  }
  buf.fill(isIr ? 128 : 105, ySize, ySize + uvSize);
  buf.fill(isIr ? 128 : 155, ySize + uvSize);
  return buf;
}

/**
 * Minimal fake child process for isolating OnnxMaskLocator shutdown timer races.
 */
class FakeWorkerChild extends EventEmitter {
  /**
   * @param {{ ignoreShutdown?: boolean, failInit?: boolean, onShutdown?: () => void }} [opts={}]
   */
  constructor(opts = {}) {
    super();
    /** @type {boolean} */
    this.connected = true;
    /** @type {string[]} */
    this.killedSignals = [];
    this._ignoreShutdown = Boolean(opts.ignoreShutdown);
    this._failInit = Boolean(opts.failInit);
    this._onShutdown = opts.onShutdown || null;
  }

  /**
   * @param {Record<string, unknown>} msg
   * @param {(err: Error | null) => void} [cb]
   * @returns {boolean}
   */
  send(msg, cb) {
    if (typeof cb === 'function') {
      queueMicrotask(() => cb(null));
    }
    if (msg.type === 'init') {
      queueMicrotask(() => {
        if (this._failInit) {
          this.emit('message', {type: 'error', id: msg.id, error: 'synthetic init failure'});
        } else {
          this.emit('message', {type: 'ready', id: msg.id, loadMs: 1, modelPath: '/tmp/model.onnx'});
        }
      });
    } else if (msg.type === 'infer') {
      queueMicrotask(() => {
        this.emit('message', {type: 'result', id: msg.id, detections: [], durationMs: 1});
      });
    } else if (msg.type === 'shutdown') {
      if (this._onShutdown) {
        this._onShutdown();
      }
      if (!this._ignoreShutdown) {
        queueMicrotask(() => {
          this.connected = false;
          this.emit('exit', 0, null);
        });
      }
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
      queueMicrotask(() => this.emit('exit', null, signal));
    }
    return true;
  }
}

describe('Regression RT-73: Scene-Shift Threshold Parity & ONNX Worker Prewarm/Unload Safety', () => {
  it('RT-73: accepts valid scene_shift registrations below ONNX min_confidence on hybrid and IR fallback', async () => {
    const camCfg = resolveCameraConfig({
      name: 'rt73_hybrid_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt73_hybrid_cam',
      mask_tracking: {ir_mode: MASK_IR_MODES.SCENE_SHIFT},
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: MASK_DETECTORS.HYBRID,
          approx_box: [0.5, 0.2, 0.3, 0.25],
          min_confidence: 0.65,
        },
      ],
    });

    /** @type {import('../../src/detection/locators/contract').MaskLocatorBackend} */
    const shiftBackend = {
      name: MASK_DETECTORS.SCENE_SHIFT,
      locate: async () =>
        Object.freeze({
          detector: MASK_DETECTORS.SCENE_SHIFT,
          detections: Object.freeze([
            Object.freeze({
              id: 'living_tv',
              target: 'tv',
              box: Object.freeze(/** @type {[number, number, number, number]} */ ([0.35, 0.22, 0.3, 0.25])),
              score: 0.42,
              detector: MASK_DETECTORS.SCENE_SHIFT,
            }),
          ]),
          durationMs: 2,
          ok: true,
        }),
    };
    /** @type {import('../../src/detection/locators/contract').MaskLocatorBackend} */
    const onnxBackend = {
      name: MASK_DETECTORS.ONNX,
      locate: async () =>
        Object.freeze({
          detector: MASK_DETECTORS.ONNX,
          detections: Object.freeze([]),
          durationMs: 5,
          ok: true,
        }),
    };

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {scene_shift: shiftBackend, onnx: onnxBackend},
      cacheDir: '',
      width: 64,
      height: 36,
    });

    // Hybrid daylight fallback: ONNX misses, scene_shift registers valid ZNCC=0.42 (< ONNX min_confidence 0.65)
    const dayRes = await tracker.runProbe(makeSmallFrame(false), 10_000);
    assert.equal(dayRes.applied, true);
    assert.equal(dayRes.boxesChanged, true);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.35, 0.22, 0.3, 0.25]);

    // Monochrome IR fallback (`ir_mode: scene_shift`): valid ZNCC=0.42 must also remain locked
    const irRes = await tracker.runProbe(makeSmallFrame(true), 20_000);
    assert.equal(irRes.applied, true);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[0].missCount, 0);
  });

  it('RT-73: keeps ONNX prewarm non-throwing on sync fork errors and isolates per-child shutdown timers', async (t) => {
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => {
      warnings.push(String(scope) + ': ' + args.map(String).join(' '));
    };
    t.after(() => {
      log.warn = origWarn;
    });

    // 1. Synchronous fork error during prewarm() must not throw into housekeeping callers
    const throwingLocator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      forkFn: () => {
        throw new Error('EMFILE: too many open files');
      },
    });
    assert.doesNotThrow(() => throwingLocator.prewarm());
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      warnings.some((w) => w.includes('pre-warm failed') && w.includes('EMFILE')),
      'Expected prewarm sync fork failure to log warning via promise catch'
    );

    // 2. A newer worker failing during init must not cancel the previous hung idle worker's SIGTERM grace timer
    /** @type {(() => void)|null} */
    let markOldShutdownStarted = null;
    const oldShutdownStarted = new Promise((resolve) => {
      markOldShutdownStarted = () => resolve(undefined);
    });
    const hungOldChild = new FakeWorkerChild({
      ignoreShutdown: true,
      onShutdown: () => {
        if (markOldShutdownStarted) {
          markOldShutdownStarted();
        }
      },
    });
    const failingNewChild = new FakeWorkerChild({failInit: true});
    let forkCalls = 0;
    const raceLocator = new OnnxMaskLocator({
      idleUnloadMs: 10,
      shutdownGraceMs: 40,
      forkFn: () => {
        forkCalls += 1;
        return /** @type {import('node:child_process').ChildProcess} */ (
          /** @type {unknown} */ (forkCalls === 1 ? hungOldChild : failingNewChild)
        );
      },
    });
    t.after(async () => {
      await raceLocator.shutdown();
    });

    const camCfg = resolveCameraConfig({
      name: 'rt73_race_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt73_race_cam',
      privacy_masks: [{id: 'tv', target: 'tv', detector: MASK_DETECTORS.ONNX}],
    });
    const frame = makeSmallFrame(false);
    const req = Object.freeze({
      cameraName: 'rt73_race_cam',
      frame,
      width: 64,
      height: 36,
      masks: camCfg.getPrivacyMasks(),
      lockedBoxes: new Map(),
      now: 1000,
    });

    const firstRes = await raceLocator.locate(req);
    assert.equal(firstRes.ok, true);
    assert.equal(raceLocator.isWorkerReady(), true);

    // Wait for the public idleUnloadMs timer to start shutting down hungOldChild, then trigger a failing locate()
    const oldExitPromise = new Promise((resolve) => hungOldChild.once('exit', resolve));
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let shutdownStartTimer;
    try {
      await Promise.race([
        oldShutdownStarted,
        new Promise((_, reject) => {
          shutdownStartTimer = setTimeout(() => reject(new Error('idle unload timer did not fire')), 500);
        }),
      ]);
    } finally {
      clearTimeout(shutdownStartTimer);
    }
    const secondRes = await raceLocator.locate(req);
    assert.equal(secondRes.ok, false);

    // hungOldChild's own 40ms shutdown grace timer must still fire SIGTERM and exit promptly
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let unloadTimer;
    try {
      await Promise.race([
        oldExitPromise,
        new Promise((_, reject) => {
          unloadTimer = setTimeout(() => reject(new Error('old worker shutdown timer was cancelled')), 500);
        }),
      ]);
    } finally {
      clearTimeout(unloadTimer);
    }
    assert.deepEqual(hungOldChild.killedSignals, ['SIGTERM']);

    // 3. Calling prewarm() on an already-ready quiet worker must keep idle unload armed when no locate() follows
    const idleChild = new FakeWorkerChild();
    const warmPrewarmLocator = new OnnxMaskLocator({
      idleUnloadMs: 40,
      forkFn: () => /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (idleChild)),
    });
    t.after(async () => {
      await warmPrewarmLocator.shutdown();
    });
    warmPrewarmLocator.prewarm();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(warmPrewarmLocator.isWorkerReady(), true);

    warmPrewarmLocator.prewarm();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(warmPrewarmLocator.isWorkerRunning(), false);
  });
});
