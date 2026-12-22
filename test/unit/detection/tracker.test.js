// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for PrivacyMaskTracker FSM, 48x27 mask-excluded scene-change gate, hold-on-pan,
 * dark-IR grace, EMA/deadband updates, and injectable store persistence (src/detection/tracker.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {resolveCameraConfig} = require('../../../src/infra/config');
const {log} = require('../../../src/infra/logger');
const {
  createDefaultMaskLocators,
  SceneShiftMaskLocator,
  MaskLocatorRegistry,
} = require('../../../src/detection/locators/locators');
const {HttpMaskLocator} = require('../../../src/detection/locators/http-locator');
const {computeMaskConfigFingerprint} = require('../../../src/detection/mask-matching');
const {
  MASK_TRACKER_STATES,
  ALLOWED_MASK_TRACKER_TRANSITIONS,
  MASK_BOX_STATUSES,
  MASK_OUTAGE_RETRY_INTERVAL_MS,
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
  canTransitionMaskTracker,
  computeBoxIoU,
  computeMaxEdgeDelta,
  SceneChangeGate,
  PrivacyMaskTracker,
} = require('../../../src/detection/tracker');

const TEST_W = 192;
const TEST_H = 108;

/**
 * Generates a deterministic textured YUV420p frame with a spatial shift `(shiftX, shiftY)` in pixels
 * and optional linear luminance gain/offset (`gain`, `offset`).
 *
 * @param {{
 *   width?: number,
 *   height?: number,
 *   shiftX?: number,
 *   shiftY?: number,
 *   gain?: number,
 *   offset?: number,
 *   seed?: number,
 * }} [opts={}] - Frame synthesis parameters.
 * @returns {Uint8Array}
 */
function createTexturedYuvFrame(opts = {}) {
  const width = opts.width ?? TEST_W;
  const height = opts.height ?? TEST_H;
  const shiftX = opts.shiftX ?? 0;
  const shiftY = opts.shiftY ?? 0;
  const gain = opts.gain ?? 1;
  const offset = opts.offset ?? 0;
  const seed = opts.seed ?? 0;
  const ySize = width * height;
  const buf = new Uint8Array((ySize * 3) / 2);
  buf.fill(128, ySize);

  for (let y = 0; y < height; y++) {
    const sy = y - shiftY;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const sx = x - shiftX;
      // Rich multi-frequency architectural room pattern (bars, furniture blocks, edges)
      const tileX = Math.floor((sx + seed * 37) / 24);
      const tileY = Math.floor((sy + seed * 29) / 18);
      const checker = (tileX + tileY) & 1 ? 175 : 55;
      const stripe = ((sx + seed * 13) & 31) < 10 ? 35 : -20;
      const band = ((sy + seed * 17) & 31) < 12 ? 25 : -15;
      const raw = Math.round((checker + stripe + band) * gain + offset);
      buf[rowOff + x] = Math.max(16, Math.min(235, raw));
    }
  }
  return buf;
}

/**
 * Overwrites a normalized rectangle `[x, y, w, h]` in the luma plane with `lumaValue` (simulating TV flicker).
 *
 * @param {Uint8Array} frame - YUV420p buffer to mutate.
 * @param {number} width - Frame width.
 * @param {number} height - Frame height.
 * @param {readonly [number, number, number, number]} box - Normalized `[x, y, w, h]`.
 * @param {number} lumaValue - Fill luma (`0..255`).
 */
function paintLumaBox(frame, width, height, box, lumaValue) {
  const x0 = Math.max(0, Math.floor(box[0] * width));
  const y0 = Math.max(0, Math.floor(box[1] * height));
  const x1 = Math.min(width, Math.ceil((box[0] + box[2]) * width));
  const y1 = Math.min(height, Math.ceil((box[1] + box[3]) * height));
  for (let y = y0; y < y1; y++) {
    frame.fill(lumaValue, y * width + x0, y * width + x1);
  }
}

/**
 * Resolves a camera config fixture with privacy masks enabled.
 *
 * @param {Record<string, unknown>} [overrides={}] - Camera config overrides.
 * @returns {import('../../../src/infra/config/camera-config').ResolvedCameraConfig}
 */
function buildMaskCameraConfig(overrides = {}) {
  return resolveCameraConfig({
    name: 'nursery_cam',
    rtsp_url: 'rtsp://192.0.2.20:554/live0',
    mask_tracking: {
      settle_secs: 2,
      probe_interval_secs: 5,
      miss_threshold: 3,
    },
    privacy_masks: [
      {
        id: 'living_tv',
        target: 'tv',
        detector: 'onnx',
        approx_box: [0.5, 0.15, 0.35, 0.35],
        min_confidence: 0.45,
        max_instances: 1,
        cover: 'frost',
        frigate_mask: 'motion',
        padding: 0.04,
      },
    ],
    ...overrides,
  });
}

/**
 * Creates an isolated in-memory box store backed by a `Map` for persistence-semantics tests.
 *
 * @returns {{
 *   files: Map<string, string>,
 *   store: {
 *     read: (filePath: string) => Promise<string|null>,
 *     writeAtomic: (filePath: string, text: string) => Promise<void>,
 *   },
 * }}
 */
function createMemoryBoxStore() {
  /** @type {Map<string, string>} */
  const files = new Map();
  const store = {
    async read(/** @type {string} */ filePath) {
      return files.get(filePath) ?? null;
    },
    async writeAtomic(/** @type {string} */ filePath, /** @type {string} */ text) {
      files.set(filePath, text);
    },
  };
  return {files, store};
}

describe('PrivacyMask FSM & Scene-Change Gate', () => {
  it('freezes FSM states and validates allowed transitions', () => {
    // Verify: FSM states and transition table are frozen and enforce STABLE -> MOVING -> SETTLING -> PROBING -> STABLE.
    assert.equal(Object.isFrozen(MASK_TRACKER_STATES), true);
    assert.equal(Object.isFrozen(ALLOWED_MASK_TRACKER_TRANSITIONS), true);
    assert.equal(Object.isFrozen(MASK_BOX_STATUSES), true);
    assert.equal(MASK_TRACKER_STATES.STABLE, 'stable');
    assert.equal(MASK_TRACKER_STATES.MOVING, 'moving');
    assert.equal(MASK_TRACKER_STATES.SETTLING, 'settling');
    assert.equal(MASK_TRACKER_STATES.PROBING, 'probing');

    assert.equal(canTransitionMaskTracker('stable', 'moving'), true);
    assert.equal(canTransitionMaskTracker('moving', 'settling'), true);
    assert.equal(canTransitionMaskTracker('settling', 'moving'), true);
    assert.equal(canTransitionMaskTracker('settling', 'probing'), true);
    assert.equal(canTransitionMaskTracker('probing', 'stable'), true);
    assert.equal(canTransitionMaskTracker('probing', 'moving'), true);
    assert.equal(canTransitionMaskTracker('stable', 'probing'), true);

    // Disallowed shortcut: STABLE cannot jump straight to SETTLING without MOVING
    assert.equal(canTransitionMaskTracker('stable', 'settling'), false);
    assert.equal(canTransitionMaskTracker('unknown', 'stable'), false);
  });

  it('ignores violent masked TV flicker and small foreground motion while detecting full-frame pans', () => {
    // Verify: 48x27 mask-excluded scene-change gate ignores TV flicker inside active masks, ignores small walk-bys,
    // and triggers MOVING on full-frame pans with pre-allocated reusable buffers.
    assert.equal(SCENE_GRID_W, 48);
    assert.equal(SCENE_GRID_H, 27);
    assert.equal(SCENE_GRID_CELLS, 1296);

    const gate = new SceneChangeGate(TEST_W, TEST_H);
    const tilesBefore = gate.getChangedTiles();
    assert.equal(tilesBefore instanceof Uint8Array, true);
    assert.equal(tilesBefore.length, 1296);

    /** @type {readonly [number, number, number, number]} */
    const tvBox = [0.5, 0.15, 0.35, 0.35];
    const baseFrame = createTexturedYuvFrame({shiftX: 0, shiftY: 0});

    // Baseline frame initializes gate without claiming motion
    const initRes = gate.evaluate(baseFrame, [tvBox]);
    assert.equal(initRes.initialized, true);
    assert.equal(initRes.moved, false);
    gate.captureLockReference();

    // Extreme TV flicker inside masked rectangle (all white, then all black) must NOT trigger motion
    const brightTv = new Uint8Array(baseFrame);
    paintLumaBox(brightTv, TEST_W, TEST_H, tvBox, 235);
    const flicker1 = gate.evaluate(brightTv, [tvBox]);
    assert.equal(flicker1.moved, false);
    assert.equal(flicker1.changedCells, 0);

    const darkTv = new Uint8Array(baseFrame);
    paintLumaBox(darkTv, TEST_W, TEST_H, tvBox, 16);
    const flicker2 = gate.evaluate(darkTv, [tvBox]);
    assert.equal(flicker2.moved, false);
    assert.equal(flicker2.changedCells, 0);

    // Small foreground walk-by (~5% of frame) stays below move threshold
    const walkBy = new Uint8Array(baseFrame);
    paintLumaBox(walkBy, TEST_W, TEST_H, [0.05, 0.5, 0.12, 0.25], 235);
    const walkRes = gate.evaluate(walkBy, [tvBox]);
    assert.equal(walkRes.moved, false);

    // Uniform dark-IR dimming (camera still, brightness reduced 50%) must NOT trigger motion or pose change
    const dimmed = createTexturedYuvFrame({shiftX: 0, shiftY: 0, gain: 0.45, offset: 10});
    const dimRes = gate.evaluate(dimmed, [tvBox]);
    assert.equal(dimRes.moved, false);
    assert.equal(gate.hasConfirmedPoseChange([tvBox]), false);

    // Full-frame pan (camera panned 36px horizontally) MUST trigger motion and confirm pose change vs lock reference
    const panned = createTexturedYuvFrame({shiftX: 36, shiftY: 0});
    const panRes = gate.evaluate(panned, [tvBox]);
    assert.equal(panRes.moved, true);
    assert.ok(panRes.changedFraction >= 0.25);
    assert.equal(gate.hasConfirmedPoseChange([tvBox]), true);

    // Same pre-allocated tiles buffer instance reused across evaluations (zero per-frame array allocation)
    assert.equal(gate.getChangedTiles(), tilesBefore);
  });

  it('holds last locked box during MOVING -> SETTLING -> PROBING and snaps cleanly on settle', async () => {
    // Verify: Full-frame pan triggers MOVING (pre-warming locator and holding old box), settles after settleMs,
    // re-resets settle window if motion resumes, and snaps to the new box on PROBING.
    const camCfg = buildMaskCameraConfig();
    let prewarmCalls = 0;
    /** @type {readonly [number, number, number, number]} */
    let detectedBox = [0.52, 0.16, 0.34, 0.34];
    const mockLocator = {
      name: 'onnx',
      prewarm() {
        prewarmCalls += 1;
      },
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 12,
          detections: Object.freeze([{target: 'tv', box: detectedBox, score: 0.91, detector: 'onnx'}]),
        });
      },
    };

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    const t0 = 100000;
    const frame0 = createTexturedYuvFrame({shiftX: 0, shiftY: 0});

    // Initial baseline + initial probe locks box at [0.52, 0.16, 0.34, 0.34]
    tracker.evaluateFrame(frame0, t0);
    await tracker.runProbe(frame0, t0);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.16, 0.34, 0.34]);
    assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);

    // TV flicker inside locked box does not leave STABLE
    const tvFlicker = new Uint8Array(frame0);
    paintLumaBox(tvFlicker, TEST_W, TEST_H, [0.5, 0.14, 0.38, 0.38], 235);
    const rFlicker = tracker.evaluateFrame(tvFlicker, t0 + 500);
    assert.equal(rFlicker.state, MASK_TRACKER_STATES.STABLE);
    assert.equal(rFlicker.shouldProbe, false);

    // Camera pans right -> transitions STABLE -> MOVING, prewarms locator, holds old box
    const panned1 = createTexturedYuvFrame({shiftX: 30, shiftY: 0});
    const rMove1 = tracker.evaluateFrame(panned1, t0 + 1000);
    assert.equal(rMove1.state, MASK_TRACKER_STATES.MOVING);
    assert.equal(rMove1.shouldProbe, false);
    assert.equal(prewarmCalls, 1);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.16, 0.34, 0.34]);

    // Camera stops -> transitions MOVING -> SETTLING, still holds old box
    const rSettle1 = tracker.evaluateFrame(panned1, t0 + 1500);
    assert.equal(rSettle1.state, MASK_TRACKER_STATES.SETTLING);
    assert.equal(rSettle1.shouldProbe, false);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.16, 0.34, 0.34]);

    // Camera moves again before settle_secs (2000ms) completes -> returns to MOVING and resets settle clock
    const panned2 = createTexturedYuvFrame({shiftX: 60, shiftY: 12});
    const rMove2 = tracker.evaluateFrame(panned2, t0 + 2500);
    assert.equal(rMove2.state, MASK_TRACKER_STATES.MOVING);

    // Stops again at t0+3000 -> SETTLING; at t0+4500 (1500ms elapsed < 2000ms) still SETTLING
    tracker.evaluateFrame(panned2, t0 + 3000);
    const rStillSettling = tracker.evaluateFrame(panned2, t0 + 4500);
    assert.equal(rStillSettling.state, MASK_TRACKER_STATES.SETTLING);
    assert.equal(rStillSettling.shouldProbe, false);

    // At t0+5000 (2000ms elapsed >= settle_secs) -> shouldProbe becomes true
    const rReady = tracker.evaluateFrame(panned2, t0 + 5000);
    assert.equal(rReady.shouldProbe, true);

    // Probe detects TV at new panned location -> snaps cleanly (not slow EMA) and returns to STABLE
    detectedBox = [0.22, 0.25, 0.34, 0.34];
    await tracker.runProbe(panned2, t0 + 5000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.22, 0.25, 0.34, 0.34]);
  });

  it('holds locked mask in dark IR without pose change, and clears after move + miss_threshold', async () => {
    // Verify: Empty detections with unchanged background (dark IR) hold locked box indefinitely;
    // confirmed camera pan + miss_threshold (3) consecutive empty settled probes clears box after GRACE countdown.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {settle_secs: 1, probe_interval_secs: 5, miss_threshold: 3},
    });
    let detectTv = true;
    const mockLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 10,
          detections: detectTv
            ? Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.5, 0.15, 0.35, 0.35]), score: 0.88}])
            : Object.freeze([]),
        });
      },
    };

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    const t0 = 200000;
    const dayFrame = createTexturedYuvFrame({shiftX: 0, shiftY: 0});
    tracker.evaluateFrame(dayFrame, t0);
    await tracker.runProbe(dayFrame, t0);
    assert.equal(tracker.getActiveMasks().length, 1);

    // Lights turn off (dark IR, camera still): 5 consecutive empty probes MUST hold the locked box!
    detectTv = false;
    const darkIrFrame = createTexturedYuvFrame({shiftX: 0, shiftY: 0, gain: 0.4, offset: 8});
    for (let i = 1; i <= 5; i++) {
      const now = t0 + i * 6000;
      tracker.evaluateFrame(darkIrFrame, now);
      await tracker.runProbe(darkIrFrame, now);
      assert.equal(tracker.getActiveMasks().length, 1);
      assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    }

    // Now camera genuinely pans away to a different view (no TV in sight)
    const pannedAway = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    tracker.evaluateFrame(pannedAway, t0 + 40000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    tracker.evaluateFrame(pannedAway, t0 + 41000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
    const ready = tracker.evaluateFrame(pannedAway, t0 + 42000);
    assert.equal(ready.shouldProbe, true);

    // Probe 1 miss -> GRACE (missCount=1), box still held
    await tracker.runProbe(pannedAway, t0 + 42000);
    assert.equal(tracker.getActiveMasks().length, 1);
    assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getActiveMasks()[0].missCount, 1);

    // Probe 2 miss -> GRACE (missCount=2), box still held
    tracker.evaluateFrame(pannedAway, t0 + 48000);
    await tracker.runProbe(pannedAway, t0 + 48000);
    assert.equal(tracker.getActiveMasks().length, 1);
    assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getActiveMasks()[0].missCount, 2);

    // Probe 3 miss -> hits miss_threshold (3), box CLEARED
    tracker.evaluateFrame(pannedAway, t0 + 54000);
    await tracker.runProbe(pannedAway, t0 + 54000);
    assert.equal(tracker.getActiveMasks().length, 0);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
  });

  it('holds boxes on locator error and discards stale async probes when motion occurs mid-probe', async () => {
    // Verify: Failed/throwing locators keep existing boxes intact, and motion during an in-flight probe discards
    // the stale result and transitions to MOVING.
    const camCfg = buildMaskCameraConfig();
    let mode = 'lock';
    /** @type {(() => void)|null} */
    let releaseProbe = null;
    const mockLocator = {
      name: 'onnx',
      async locate() {
        if (mode === 'error') {
          throw new Error('simulated worker crash');
        }
        if (mode === 'slow') {
          await new Promise((resolve) => {
            releaseProbe = () => resolve(undefined);
          });
          return Object.freeze({
            detector: 'onnx',
            ok: true,
            durationMs: 50,
            detections: Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.1, 0.1, 0.2, 0.2]), score: 0.95}]),
          });
        }
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 5,
          detections: Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.5, 0.2, 0.3, 0.3]), score: 0.9}]),
        });
      },
    };

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    const frame0 = createTexturedYuvFrame();
    tracker.evaluateFrame(frame0, 1000);
    await tracker.runProbe(frame0, 1000);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.3]);

    // Locator throws -> fail-safe hold and report diagnostic error
    mode = 'error';
    const errRes = await tracker.runProbe(frame0, 7000);
    assert.equal(errRes.applied, true);
    assert.match(String(errRes.error || ''), /simulated worker crash/);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.3]);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);

    // Motion occurs while async probe is in flight -> stale probe discarded, state remains MOVING
    mode = 'slow';
    const probePromise = tracker.runProbe(frame0, 13000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.PROBING);

    const movedFrame = createTexturedYuvFrame({shiftX: 40, shiftY: 16});
    tracker.evaluateFrame(movedFrame, 13200);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);

    if (releaseProbe) {
      /** @type {() => void} */ (releaseProbe)();
    }
    await probePromise;
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    // Stale [0.1, 0.1, 0.2, 0.2] must NOT overwrite held box
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.3]);
  });
});

describe('PrivacyMask EMA / Deadband Updates', () => {
  it('suppresses sub-deadband jitter and applies EMA smoothing for moderate steady-state drift', async () => {
    // Verify: Tiny jitter within deadband leaves box unchanged, moderate drift applies EMA smoothing, and IoU/delta
    // helpers compute expected geometric values.
    assert.equal(computeBoxIoU([0.2, 0.2, 0.4, 0.4], [0.2, 0.2, 0.4, 0.4]), 1);
    assert.equal(computeBoxIoU([0, 0, 0.2, 0.2], [0.5, 0.5, 0.2, 0.2]), 0);
    assert.ok(Math.abs(computeMaxEdgeDelta([0.2, 0.2, 0.4, 0.4], [0.21, 0.2, 0.4, 0.4]) - 0.01) < 1e-9);

    const camCfg = buildMaskCameraConfig();
    /** @type {readonly [number, number, number, number]} */
    let boxToReturn = [0.5, 0.2, 0.3, 0.3];
    const mockLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 4,
          detections: Object.freeze([{target: 'tv', box: boxToReturn, score: 0.9}]),
        });
      },
    };

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    const frame = createTexturedYuvFrame();
    tracker.evaluateFrame(frame, 1000);
    await tracker.runProbe(frame, 1000);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.3]);

    // Tiny jitter (0.005 shift, inside deadband) -> box must stay exact [0.5, 0.2, 0.3, 0.3]
    boxToReturn = [0.505, 0.203, 0.3, 0.3];
    await tracker.runProbe(frame, 7000);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.3]);

    // Moderate drift (0.05 shift, above deadband and below snap) during steady state -> EMA blends between 0.5 and 0.55
    boxToReturn = [0.55, 0.2, 0.3, 0.3];
    await tracker.runProbe(frame, 13000);
    const blendedX = tracker.getActiveMasks()[0].box[0];
    assert.ok(blendedX > 0.5 && blendedX < 0.55, 'expected EMA blend between 0.50 and 0.55, got ' + blendedX);
  });
});

describe('PrivacyMask Cache Persistence & Config Fingerprint Invalidation', () => {
  it('persists locked boxes, restores on restart, and invalidates on fingerprint change', async () => {
    // Verify: Locked boxes persist via the injected store keyed by mask config fingerprint, reload as LOCKED on
    // matching config, invalidate when id/target/detector changes, and fall back to provisional approx_box on corrupt.
    const {files, store} = createMemoryBoxStore();
    const cacheDir = '/mem/privacy-mask-cache';
    const camCfg1 = buildMaskCameraConfig();
    const fp1 = computeMaskConfigFingerprint(camCfg1.privacyMasks);
    assert.equal(typeof fp1, 'string');
    assert.ok(fp1.length >= 16);

    // Fresh tracker before load uses approx_box provisionally
    const lockedBox = /** @type {const} */ ([0.42, 0.18, 0.32, 0.28]);
    const mockLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 3,
          detections: Object.freeze([{target: 'tv', box: lockedBox, score: 0.93}]),
        });
      },
    };
    const tracker1 = new PrivacyMaskTracker(camCfg1, {
      locators: {onnx: mockLocator},
      cacheDir,
      store,
      width: TEST_W,
      height: TEST_H,
    });
    assert.equal(tracker1.getActiveMasks().length, 1);
    assert.equal(tracker1.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
    assert.deepEqual(tracker1.getActiveMasks()[0].box, [0.5, 0.15, 0.35, 0.35]);

    // Probe locks [0.42, 0.18, 0.32, 0.28] and persists into in-memory store
    const frame = createTexturedYuvFrame();
    tracker1.evaluateFrame(frame, 1000);
    await tracker1.runProbe(frame, 1000);
    await tracker1.waitForPendingSaves();

    const savedKeys = [...files.keys()];
    assert.equal(
      savedKeys.some((f) => f.endsWith('_privacy_masks.json')),
      true
    );

    // Restart with IDENTICAL config -> restores [0.42, 0.18, 0.32, 0.28] as LOCKED immediately
    const tracker2 = new PrivacyMaskTracker(camCfg1, {locators: {onnx: mockLocator}, cacheDir, store});
    const restored = await tracker2.loadPersistedBoxes();
    assert.equal(restored, true);
    assert.equal(tracker2.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(tracker2.getActiveMasks()[0].box, [0.42, 0.18, 0.32, 0.28]);

    // Restart with CHANGED target ('laptop' instead of 'tv') -> fingerprint mismatch invalidates cache!
    const camCfgChanged = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'laptop',
          detector: 'onnx',
          approx_box: [0.1, 0.1, 0.2, 0.2],
        },
      ],
    });
    assert.notEqual(computeMaskConfigFingerprint(camCfgChanged.privacyMasks), fp1);
    const tracker3 = new PrivacyMaskTracker(camCfgChanged, {locators: {onnx: mockLocator}, cacheDir, store});
    const restoredChanged = await tracker3.loadPersistedBoxes();
    assert.equal(restoredChanged, false);
    assert.equal(tracker3.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
    assert.deepEqual(tracker3.getActiveMasks()[0].box, [0.1, 0.1, 0.2, 0.2]);

    // Corrupt JSON cache entry -> fails safely and retains provisional approx_box
    const cacheKey = savedKeys.find((f) => f.endsWith('_privacy_masks.json')) || '';
    files.set(cacheKey, '{not-valid-json');
    const tracker4 = new PrivacyMaskTracker(camCfg1, {locators: {onnx: mockLocator}, cacheDir, store});
    const restoredCorrupt = await tracker4.loadPersistedBoxes();
    assert.equal(restoredCorrupt, false);
    assert.equal(tracker4.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
  });

  it('wires PrivacyMaskTracker with default static/scene_shift locators and cover/frigate padding', async () => {
    // Verify: Tracker dispatches mixed static + scene_shift masks via createDefaultMaskLocators, keeps static locked
    // with exact coords, applies padding + frigate_bottom_pad on dynamic masks, and reuses eval output object.
    const camCfg = buildMaskCameraConfig({
      privacy_masks: [
        {id: 'sidewalk', target: 'region', detector: 'static', approx_box: [0.0, 0.0, 1.0, 0.2], cover: 'black'},
        {
          id: 'window',
          target: 'region',
          detector: 'scene_shift',
          approx_box: [0.4, 0.3, 0.2, 0.2],
          padding: 0.05,
          frigate_mask: 'objects',
          frigate_bottom_pad: 0.1,
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: createDefaultMaskLocators(),
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    assert.equal(tracker.hasDynamicMasks(), true);

    const frame = createTexturedYuvFrame();
    const eval1 = tracker.evaluateFrame(frame, 1000);
    const eval2 = tracker.evaluateFrame(frame, 2000);
    assert.equal(eval1, eval2);

    await tracker.runProbe(frame, 2000);
    const active = tracker.getActiveMasks();
    assert.equal(active.length, 2);

    const staticMask = active.find((m) => m.id === 'sidewalk');
    const dynamicMask = active.find((m) => m.id === 'window');
    assert.ok(staticMask && dynamicMask);
    assert.deepEqual(staticMask.coverBox, [0.0, 0.0, 1.0, 0.2]);
    assert.ok(dynamicMask.coverBox[2] > dynamicMask.box[2]);
    assert.ok(dynamicMask.frigateBox[3] > dynamicMask.coverBox[3]);
  });

  it('caches active masks zero-alloc and manages runtime debug_overlay TTL and render-state getters', async () => {
    // Verify: PrivacyMaskTracker caches frozen getActiveMasks() across repeated calls (rebuilding on mutation),
    // exposes zero-alloc hasActiveCovers()/hasActiveOverlay(), tracks stateChangedAt and settlingRemainingMs,
    // exposes configured approx_box hints and changedTiles, and expires runtime debug_overlay TTL cleanly.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {
        settle_secs: 2,
        probe_interval_secs: 5,
        miss_threshold: 3,
        debug_overlay: 'off',
        debug_color: 'cyan',
      },
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.5, 0.2, 0.3, 0.3],
          cover: 'none',
        },
      ],
    });
    const mockLocator = {
      name: 'onnx',
      locate: async () =>
        Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([
            Object.freeze({target: 'tv', box: /** @type {const} */ ([0.52, 0.21, 0.29, 0.28]), score: 0.88}),
          ]),
          durationMs: 10,
          ok: true,
        }),
    };
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    // Zero-alloc cached getActiveMasks reference
    const firstActive = tracker.getActiveMasks();
    const secondActive = tracker.getActiveMasks();
    assert.equal(firstActive, secondActive, 'Repeated getActiveMasks() calls must return the same cached array');
    assert.equal(tracker.hasActiveCovers(), false, 'cover="none" must report hasActiveCovers() === false');
    assert.equal(tracker.hasActiveDebugOverlay(1000), false);
    assert.equal(tracker.hasActiveOverlay(1000), false);
    assert.equal(tracker.getDebugColor(), 'cyan');
    assert.equal(tracker.getConfiguredHints().length, 1);
    assert.deepEqual(tracker.getConfiguredHints()[0].approxBox, [0.5, 0.2, 0.3, 0.3]);
    assert.equal(tracker.getChangedTiles().length, SCENE_GRID_CELLS);

    // Runtime debug_overlay TTL override
    tracker.setDebugOverlayOverride('outline', 5000, 1000);
    assert.equal(tracker.getEffectiveDebugOverlay(1000), 'outline');
    assert.equal(tracker.getEffectiveDebugOverlay(5999), 'outline');
    assert.equal(tracker.hasActiveDebugOverlay(5999), true);
    assert.equal(tracker.hasActiveOverlay(5999), true);
    assert.equal(tracker.isDebugOverlayExpired(5999), false);

    assert.equal(tracker.isDebugOverlayExpired(6000), true);
    assert.equal(tracker.getEffectiveDebugOverlay(6000), 'off');
    assert.equal(tracker.hasActiveDebugOverlay(6000), false);
    assert.equal(tracker.expireDebugOverlay(6000), true);
    assert.equal(tracker.expireDebugOverlay(6001), false);

    // Permanent override (ttlMs = 0) + manual clear
    tracker.setDebugOverlayOverride('grid', 0, 7000);
    assert.equal(tracker.getEffectiveDebugOverlay(99_999), 'grid');
    tracker.clearDebugOverlayOverride();
    assert.equal(tracker.getEffectiveDebugOverlay(99_999), 'off');

    // State timestamps & settling countdown
    const frameA = createTexturedYuvFrame({seed: 1});
    const frameB = createTexturedYuvFrame({seed: 2, shiftX: 30});
    tracker.evaluateFrame(frameA, 10_000);
    tracker.evaluateFrame(frameB, 11_000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    assert.equal(tracker.getStateChangedAt(), 11_000);
    assert.equal(tracker.getSettlingRemainingMs(11_500), 0);

    tracker.evaluateFrame(frameB, 12_000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
    assert.equal(tracker.getStateChangedAt(), 12_000);
    assert.equal(tracker.getSettlingRemainingMs(12_600), 1400);
    assert.equal(tracker.getSettlingRemainingMs(15_000), 0);

    // runProbe updates cached active masks reference
    await tracker.runProbe(frameB, 14_000);
    const afterProbe = tracker.getActiveMasks();
    assert.notEqual(afterProbe, firstActive, 'runProbe must rebuild cached active masks');
    assert.equal(afterProbe[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getStateChangedAt(), 14_000);
  });

  it('tracks arbitrary N-point polygons across static, scene_shift, onnx, and persistence', async () => {
    // Verify: polygon masks preserve exact static vertices, translate on scene_shift, affinely project on onnx
    // with outward padding and downward frigate_bottom_pad, persist/restore via fingerprint, and fallback to 4 corners.
    const {store} = createMemoryBoxStore();
    const cacheDir = '/mem/privacy-mask-poly';
    {
      const staticPoly = [
        [0.1, 0.2],
        [0.4, 0.1],
        [0.45, 0.4],
        [0.25, 0.5],
        [0.05, 0.35],
      ];
      const shiftPoly = [
        [0.2, 0.2],
        [0.4, 0.2],
        [0.4, 0.3],
        [0.3, 0.3],
        [0.3, 0.4],
        [0.2, 0.4],
      ];
      const onnxPoly = [
        [0.5, 0.2],
        [0.7, 0.1],
        [0.9, 0.2],
        [0.8, 0.5],
        [0.6, 0.5],
      ];

      const camCfg = buildMaskCameraConfig({
        privacy_masks: [
          {
            id: 'static_poly',
            target: 'region',
            detector: 'static',
            polygon: staticPoly,
            cover: 'black',
            frigate_mask: 'objects',
            frigate_bottom_pad: 0.1,
          },
          {
            id: 'shift_poly',
            target: 'region',
            detector: 'scene_shift',
            polygon: shiftPoly,
            cover: 'frost',
            padding: 0,
            frigate_mask: 'motion',
          },
          {
            id: 'onnx_poly',
            target: 'tv',
            detector: 'onnx',
            polygon: onnxPoly,
            cover: 'frost',
            padding: 0.05,
            frigate_mask: 'both',
            frigate_bottom_pad: 0.1,
            max_area_ratio_drift: 0,
          },
          {
            id: 'rect_only',
            target: 'region',
            detector: 'static',
            approx_box: [0.05, 0.7, 0.2, 0.2],
            cover: 'black',
          },
        ],
      });

      // Fingerprint changes when polygon vertices change
      const alteredCfg = buildMaskCameraConfig({
        privacy_masks: [
          {
            id: 'static_poly',
            target: 'region',
            detector: 'static',
            polygon: [
              [0.12, 0.2],
              [0.4, 0.1],
              [0.45, 0.4],
              [0.25, 0.5],
              [0.05, 0.35],
            ],
            cover: 'black',
            frigate_mask: 'objects',
            frigate_bottom_pad: 0.1,
          },
          {
            id: 'shift_poly',
            target: 'region',
            detector: 'scene_shift',
            polygon: shiftPoly,
            cover: 'frost',
            padding: 0,
            frigate_mask: 'motion',
          },
          {
            id: 'onnx_poly',
            target: 'tv',
            detector: 'onnx',
            polygon: onnxPoly,
            cover: 'frost',
            padding: 0.05,
            frigate_mask: 'both',
            frigate_bottom_pad: 0.1,
            max_area_ratio_drift: 0,
          },
          {
            id: 'rect_only',
            target: 'region',
            detector: 'static',
            approx_box: [0.05, 0.7, 0.2, 0.2],
            cover: 'black',
          },
        ],
      });
      assert.notEqual(
        computeMaskConfigFingerprint(camCfg.privacyMasks),
        computeMaskConfigFingerprint(alteredCfg.privacyMasks),
        'Polygon vertex changes must change config fingerprint'
      );

      const locators = {
        static: {
          name: 'static',
          locate: async () =>
            Object.freeze({
              detector: 'static',
              ok: true,
              durationMs: 0,
              detections: Object.freeze([
                Object.freeze({
                  id: 'static_poly',
                  target: 'region',
                  box: /** @type {const} */ ([0.05, 0.1, 0.4, 0.4]),
                  score: 1,
                }),
                Object.freeze({
                  id: 'rect_only',
                  target: 'region',
                  box: /** @type {const} */ ([0.05, 0.7, 0.2, 0.2]),
                  score: 1,
                }),
              ]),
            }),
        },
        scene_shift: {
          name: 'scene_shift',
          locate: async () =>
            Object.freeze({
              detector: 'scene_shift',
              ok: true,
              durationMs: 1,
              detections: Object.freeze([
                // Shifted by dx=+0.15, dy=+0.10 from [0.2, 0.2, 0.2, 0.2]
                Object.freeze({
                  id: 'shift_poly',
                  target: 'region',
                  box: /** @type {const} */ ([0.35, 0.3, 0.2, 0.2]),
                  score: 0.9,
                }),
              ]),
            }),
        },
        onnx: {
          name: 'onnx',
          locate: async () =>
            Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([
                // Moved & scaled TV box [0.1, 0.1, 0.2, 0.2]
                Object.freeze({
                  target: 'tv',
                  box: /** @type {const} */ ([0.1, 0.1, 0.2, 0.2]),
                  score: 0.92,
                }),
              ]),
            }),
        },
      };

      const tracker = new PrivacyMaskTracker(camCfg, {locators, cacheDir, store, width: TEST_W, height: TEST_H});
      const hints = tracker.getConfiguredHints();
      const staticHint = hints.find((h) => h.id === 'static_poly');
      assert.deepEqual(staticHint?.polygon, staticPoly);

      const frame = createTexturedYuvFrame({seed: 1});
      tracker.evaluateFrame(frame, 1000);
      await tracker.runProbe(frame, 1000);
      await tracker.waitForPendingSaves();

      const active = tracker.getActiveMasks();
      const activeStatic = active.find((m) => m.id === 'static_poly');
      const activeShift = active.find((m) => m.id === 'shift_poly');
      const activeOnnx = active.find((m) => m.id === 'onnx_poly');
      const activeRect = active.find((m) => m.id === 'rect_only');

      assert.ok(activeStatic && activeShift && activeOnnx && activeRect);

      // 1. Static preserves exact 5 vertices; frigatePolygon pushes downward vertices down by 0.1 * 0.4 = 0.04
      assert.deepEqual(activeStatic.polygon, staticPoly);
      assert.deepEqual(activeStatic.coverPolygon, staticPoly);
      assert.equal(activeStatic.frigatePolygon.length, 5);
      assert.ok(Math.abs(activeStatic.frigatePolygon[1][1] - 0.1) < 1e-6, 'Top vertex must not shift down');
      assert.ok(Math.abs(activeStatic.frigatePolygon[3][1] - 0.54) < 1e-6, 'Bottom vertex must shift down by pad');

      // 2. Scene shift translates all 6 L-shape vertices by (+0.15, +0.10)
      assert.equal(activeShift.polygon.length, 6);
      assert.ok(Math.abs(activeShift.polygon[0][0] - 0.35) < 1e-6);
      assert.ok(Math.abs(activeShift.polygon[0][1] - 0.3) < 1e-6);
      assert.ok(Math.abs(activeShift.polygon[4][0] - 0.45) < 1e-6);
      assert.ok(Math.abs(activeShift.polygon[4][1] - 0.5) < 1e-6);

      // 3. ONNX affinely projects 5-point pentagon into [0.1, 0.1, 0.2, 0.2]
      // Peak vertex was relU=(0.7-0.5)/0.4=0.5, relV=(0.1-0.1)/0.4=0 -> (0.2, 0.1)
      assert.equal(activeOnnx.polygon.length, 5);
      assert.ok(Math.abs(activeOnnx.polygon[1][0] - 0.2) < 1e-6);
      assert.ok(Math.abs(activeOnnx.polygon[1][1] - 0.1) < 1e-6);
      // Cover polygon expands outward from bounds center (0.2, 0.2) by 5% -> peak Y shifts up by 0.01 to 0.09
      assert.ok(Math.abs(activeOnnx.coverPolygon[1][1] - 0.09) < 1e-6);
      // Frigate polygon also adds frigate_bottom_pad=0.1*0.2=0.02 to bottom vertices (0.3 -> 0.31 + 0.02 = 0.33)
      assert.ok(Math.abs(activeOnnx.frigatePolygon[3][1] - 0.33) < 1e-6);

      // 4. Rect-only mask exposes frozen 4-corner polygon
      assert.equal(activeRect.polygon.length, 4);
      assert.equal(Object.isFrozen(activeRect.polygon), true);
      assert.ok(Math.abs(activeRect.polygon[0][0] - 0.05) < 1e-6);
      assert.ok(Math.abs(activeRect.polygon[0][1] - 0.7) < 1e-6);
      assert.ok(Math.abs(activeRect.polygon[2][0] - 0.25) < 1e-6);
      assert.ok(Math.abs(activeRect.polygon[2][1] - 0.9) < 1e-6);

      // 5. Cold-start persistence restores polygons intact
      const restored = new PrivacyMaskTracker(camCfg, {locators, cacheDir, store, width: TEST_W, height: TEST_H});
      assert.equal(await restored.loadPersistedBoxes(), true);
      const restoredShift = restored.getActiveMasks().find((m) => m.id === 'shift_poly');
      assert.ok(restoredShift);
      assert.equal(restoredShift.polygon.length, 6);
      assert.ok(Math.abs(restoredShift.polygon[0][0] - 0.35) < 1e-6);
      assert.ok(Math.abs(restoredShift.polygon[4][1] - 0.5) < 1e-6);
    }
  });

  it('re-acquires cleared mask after slow return pan and reports debug overlay remaining TTL', async () => {
    // Verify: after a mask is CLEARED when panned out of view, a gradual pan back whose per-tick diff stays
    // below 25% still detects cumulative drift from the cleared lock reference (STABLE -> MOVING -> SETTLING ->
    // PROBING) and re-locks the TV; also verifies getDebugOverlayRemainingMs() across timed, persistent, and off.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {
        probe_interval_secs: 300,
        settle_secs: 1,
        miss_threshold: 2,
      },
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.5, 0.2, 0.3, 0.25],
        },
      ],
    });
    let tvVisible = true;
    const mockLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 2,
          topScores: Object.freeze({tv: tvVisible ? 0.88 : 0.24}),
          detections: tvVisible
            ? Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.5, 0.2, 0.3, 0.25]), score: 0.88}])
            : Object.freeze([]),
        });
      },
    };
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    // Debug TTL remaining checks
    assert.equal(tracker.getDebugOverlayRemainingMs(1000), 0);
    tracker.setDebugOverlayOverride('outline', 60000, 1000);
    assert.equal(tracker.getDebugOverlayRemainingMs(11000), 50000);
    assert.equal(tracker.getDebugOverlayRemainingMs(70000), 0);
    tracker.setDebugOverlayOverride('grid', 0, 1000);
    assert.equal(tracker.getDebugOverlayRemainingMs(5000), 0);
    tracker.clearDebugOverlayOverride();

    // 1. Lock TV on initial view
    const tvFrame = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 1});
    const awayFrame = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    const t0 = 10000;
    tracker.evaluateFrame(tvFrame, t0);
    await tracker.runProbe(tvFrame, t0);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);

    // 2. Pan away and clear mask after miss_threshold (2) misses
    tvVisible = false;
    tracker.evaluateFrame(awayFrame, t0 + 1000);
    tracker.evaluateFrame(awayFrame, t0 + 2000);
    assert.equal(tracker.evaluateFrame(awayFrame, t0 + 3000).shouldProbe, true);
    const missProbe = await tracker.runProbe(awayFrame, t0 + 3000);
    assert.deepEqual(missProbe.topScores, {tv: 0.24});
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    // While in GRACE, slow-pan drift must NOT bypass probe_interval_secs
    assert.equal(tracker.evaluateFrame(awayFrame, t0 + 5000).shouldProbe, false);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
    // Second miss clears the mask and captures the awayFrame lock reference
    await tracker.runProbe(awayFrame, t0 + 304000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getActiveMasks().length, 0);

    // 3. Gradual pan back to TV (6 small interpolated steps, each < 25% diff vs previous frame,
    //    well before the 300s probe_interval_secs elapses)
    tvVisible = true;
    const blendFrame = (/** @type {number} */ alpha) => {
      const out = new Uint8Array(tvFrame.length);
      for (let i = 0; i < out.length; i++) {
        out[i] = Math.round(awayFrame[i] * (1 - alpha) + tvFrame[i] * alpha);
      }
      return out;
    };
    let sawDriftMove = false;
    let t = t0 + 305000;
    for (let step = 1; step <= 6; step++) {
      const f = blendFrame(step / 6);
      tracker.evaluateFrame(f, t);
      if (tracker.getState() === MASK_TRACKER_STATES.MOVING) {
        sawDriftMove = true;
      }
      t += 500;
    }
    assert.equal(sawDriftMove, true, 'Gradual pan back must detect cumulative drift from cleared lock reference');
    // Settle on final TV frame -> shouldProbe becomes true without waiting 300s
    tracker.evaluateFrame(tvFrame, t);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
    const readyBack = tracker.evaluateFrame(tvFrame, t + 1000);
    assert.equal(readyBack.shouldProbe, true, 'Settling after slow pan back must trigger re-acquisition probe');

    const reacquired = await tracker.runProbe(tvFrame, t + 1000);
    assert.equal(reacquired.boxesChanged, true);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getActiveMasks().length, 1);
  });

  it('logs background probing once at info, silences steady chatter, and logs real events', async (t) => {
    // Verify: steady-state stable->probing->stable no-op probes emit zero debug chatter after a single
    // one-time INFO line, while motion transitions, locks, updates, misses, clears, and re-acquires log immediately.
    const {log} = require('../../../src/infra/logger');
    /** @type {Array<{ level: string, msg: string }>} */
    const entries = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) =>
      entries.push({level: 'info', msg: String(msg)})
    );
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) =>
      entries.push({level: 'debug', msg: String(msg)})
    );

    const camCfg = buildMaskCameraConfig({
      mask_tracking: {probe_interval_secs: 5, settle_secs: 2, miss_threshold: 2},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', approx_box: [0.5, 0.2, 0.3, 0.25]}],
    });
    /** @type {readonly [number, number, number, number]} */
    let box = [0.5, 0.2, 0.3, 0.25];
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([{target: 'tv', box, score: 0.85}]),
            });
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({seed: 1});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 1000);

    assert.equal(
      entries.filter((e) => e.level === 'info' && e.msg.includes('background privacy-mask probing started')).length,
      1,
      'Must log background probing started once at info'
    );
    assert.equal(
      entries.some((e) => e.level === 'info' && e.msg.includes('privacy mask "living_tv" locked')),
      true,
      'Must log initial lock at info'
    );
    assert.equal(
      entries.some((e) => e.msg.includes('stable -> probing') || e.msg.includes('probing -> stable')),
      false,
      'Must not emit noisy stable<->probing transition logs'
    );

    // Second steady no-op probe emits zero log entries
    entries.length = 0;
    tracker.evaluateFrame(frameA, 7000);
    await tracker.runProbe(frameA, 7000);
    assert.equal(entries.length, 0, 'Steady-state unchanged probe must emit zero log lines');

    // Genuine motion + box update still logs immediately
    box = [0.2, 0.2, 0.3, 0.25];
    tracker.evaluateFrame(frameB, 8000);
    tracker.evaluateFrame(frameB, 9000);
    await tracker.runProbe(frameB, 11000);
    assert.equal(
      entries.some((e) => e.level === 'debug' && e.msg.includes('stable -> moving')),
      true,
      'Real motion transition must log immediately'
    );
    assert.equal(
      entries.some((e) => e.level === 'debug' && e.msg.includes('privacy mask "living_tv" updated')),
      true,
      'Box update must log immediately'
    );
  });

  it('tracks sub-threshold candidate preview boxes without masking until min_confidence is met', async () => {
    // Verify: sub-threshold candidates (score < min_confidence) are exposed via getCandidateMasks() with
    // projected polygons when the mask is unmatched, never activate covers, and clear once the mask locks.
    const poly = [
      [0.1, 0.1],
      [0.4, 0.12],
      [0.38, 0.4],
      [0.1, 0.38],
    ];
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {probe_interval_secs: 5, settle_secs: 1, miss_threshold: 1},
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'onnx',
          polygon: poly,
          min_confidence: 0.4,
        },
      ],
    });
    let mode = 'sub';
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            if (mode === 'sub') {
              return Object.freeze({
                detector: 'onnx',
                ok: true,
                durationMs: 2,
                detections: Object.freeze([]),
                candidates: Object.freeze([
                  Object.freeze({
                    target: 'tv',
                    box: /** @type {const} */ ([0.45, 0.25, 0.2, 0.2]),
                    score: 0.28,
                    detector: 'onnx',
                  }),
                ]),
              });
            }
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([
                Object.freeze({
                  target: 'tv',
                  box: /** @type {const} */ ([0.45, 0.25, 0.2, 0.2]),
                  score: 0.68,
                  detector: 'onnx',
                }),
              ]),
              candidates: Object.freeze([]),
            });
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({seed: 1});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    frameA.fill(110, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    frameB.fill(110, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    // First clear provisional box by panning away with 0 detections
    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 1000);
    tracker.evaluateFrame(frameB, 2000);
    await tracker.runProbe(frameB, 4000);
    assert.equal(tracker.getActiveMasks().length, 0, 'Sub-threshold candidate must NOT activate cover mask');
    assert.equal(tracker.hasActiveCovers(), false);

    const cands = tracker.getCandidateMasks();
    assert.equal(cands.length, 1, 'Unmatched mask must expose sub-threshold candidate box');
    assert.equal(cands[0].id, 'living_tv');
    assert.equal(cands[0].target, 'tv');
    assert.equal(cands[0].score, 0.28);
    assert.equal(cands[0].minConfidence, 0.4);
    assert.deepEqual(cands[0].box, [0.45, 0.25, 0.2, 0.2]);
    assert.equal(cands[0].polygon.length, 4);

    // Once score >= min_confidence, mask locks and candidate preview clears
    mode = 'lock';
    await tracker.runProbe(frameB, 10000);
    assert.equal(tracker.getActiveMasks().length, 1);
    assert.equal(tracker.getCandidateMasks().length, 0, 'Locked mask must clear sub-threshold candidate preview');
  });

  it('formats startup logs with restored cache flag and logs persisted restore at DEBUG', async (t) => {
    const {log} = require('../../../src/infra/logger');
    /** @type {string[]} */
    const debugMsgs = [];
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugMsgs.push(String(msg));
    });

    const {store} = createMemoryBoxStore();
    const tmpDir = '/mem/privacy-mask-log';
    const camCfg = buildMaskCameraConfig({
      name: 'startup_log_cam',
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', cover: 'frost'}],
    });
    const seeder = new PrivacyMaskTracker(camCfg, {
      cacheDir: tmpDir,
      store,
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.2, 0.2, 0.3, 0.3]), score: 0.8}]),
            });
          },
        },
      },
    });
    await seeder.runProbe(createTexturedYuvFrame({seed: 1}), 1000);
    await seeder.waitForPendingSaves();

    const fresh = new PrivacyMaskTracker(camCfg, {cacheDir: tmpDir, store, width: TEST_W, height: TEST_H});
    assert.match(fresh.formatStartupLogs().summary, /cache=cold/);
    assert.equal(await fresh.loadPersistedBoxes(), true);
    assert.match(fresh.formatStartupLogs().summary, /cache=restored \(1\/1\)/);
    assert.match(fresh.formatStartupLogs().details[0], /shape=auto, status=locked/);
    assert.equal(
      debugMsgs.some((m) => m.includes('restored 1/1 persisted privacy mask')),
      true
    );
  });

  it('rejects aspect-ratio and area outliers in full_frame while accepting panned same-shape TVs', async () => {
    const colorFrame = createTexturedYuvFrame({seed: 7});
    colorFrame.fill(110, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorFrame.fill(146, Math.floor(TEST_W * TEST_H * 1.25));

    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let detections = [
      // Tall narrow pendant lamp on right side (aspect ratio drift > 1.8x)
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.7, 0.1, 0.04, 0.24]), score: 0.52}),
      // Tiny wall thermostat (area drift > 2.8x)
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.5, 0.4, 0.03, 0.04]), score: 0.61}),
    ];
    const camCfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'mask_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.08, 0.08, 0.15, 0.2],
          min_confidence: 0.4,
          max_aspect_ratio_drift: 1.8,
          max_area_ratio_drift: 2.8,
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 2, detections});
          },
        },
      },
    });

    await tracker.runProbe(colorFrame, 1000);
    assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.08, 0.08, 0.15, 0.2]);

    // Real TV panned all the way across the room with matching proportions -> accepted!
    detections = [Object.freeze({target: 'tv', box: /** @type {const} */ ([0.72, 0.22, 0.15, 0.2]), score: 0.64})];
    await tracker.runProbe(colorFrame, 2000);
    assert.equal(tracker.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.72, 0.22, 0.15, 0.2]);

    // Disabling guards (0) allows arbitrary shape/size changes
    const unguardedCfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'mask_tv',
          target: 'tv',
          detector: 'onnx',
          approx_box: [0.08, 0.08, 0.15, 0.2],
          max_aspect_ratio_drift: 0,
          max_area_ratio_drift: 0,
        },
      ],
    });
    detections = [Object.freeze({target: 'tv', box: /** @type {const} */ ([0.7, 0.1, 0.04, 0.24]), score: 0.52})];
    const unguarded = new PrivacyMaskTracker(unguardedCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 2, detections});
          },
        },
      },
    });
    await unguarded.runProbe(colorFrame, 3000);
    assert.equal(unguarded.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(unguarded.getActiveMasks()[0].box, [0.7, 0.1, 0.04, 0.24]);
  });

  it('enforces monochrome IR guard modes (boost, hold, scene_shift, off) using YUV chroma planes', async () => {
    const {isMonochromeIrFrame} = require('../../../src/detection/guards');
    const irFrame = createTexturedYuvFrame({seed: 2});
    const colorFrame = createTexturedYuvFrame({seed: 2});
    colorFrame.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorFrame.fill(152, Math.floor(TEST_W * TEST_H * 1.25));

    assert.equal(isMonochromeIrFrame(irFrame, TEST_W, TEST_H), true);
    assert.equal(isMonochromeIrFrame(colorFrame, TEST_W, TEST_H), false);

    // 1. ir_mode='boost' (+0.15): score 0.48 passes in color, rejected in IR, while 0.60 passes in IR
    let score = 0.48;
    const boostCfg = buildMaskCameraConfig({
      mask_tracking: {ir_mode: 'boost', ir_confidence_boost: 0.15},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', min_confidence: 0.4}],
    });
    const boostTracker = new PrivacyMaskTracker(boostCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.2, 0.2, 0.3, 0.25]), score}]),
            });
          },
        },
      },
    });
    await boostTracker.runProbe(irFrame, 1000);
    assert.equal(boostTracker.getActiveMasks().length, 0, 'IR boost must block 0.48 when threshold is 0.40 + 0.15');
    await boostTracker.runProbe(colorFrame, 2000);
    assert.equal(boostTracker.getActiveMasks().length, 1, 'Color frame must accept 0.48 against 0.40');
    score = 0.6;
    await boostTracker.runProbe(irFrame, 3000);
    assert.equal(boostTracker.getActiveMasks()[0].score, 0.6);

    // 2. ir_mode='hold': skips ONNX in IR and preserves existing locked box
    let onnxCalls = 0;
    const holdCfg = buildMaskCameraConfig({
      mask_tracking: {ir_mode: 'hold'},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', min_confidence: 0.4}],
    });
    const holdTracker = new PrivacyMaskTracker(holdCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            onnxCalls += 1;
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([
                {target: 'tv', box: /** @type {const} */ ([0.2, 0.2, 0.3, 0.25]), score: 0.8},
              ]),
            });
          },
        },
      },
    });
    await holdTracker.runProbe(colorFrame, 1000);
    assert.equal(onnxCalls, 1);
    assert.equal(holdTracker.getActiveMasks().length, 1);
    await holdTracker.runProbe(irFrame, 2000);
    assert.equal(onnxCalls, 1, 'ir_mode=hold must not invoke ONNX in monochrome IR');
    assert.equal(holdTracker.getActiveMasks().length, 1);

    // 3. ir_mode='scene_shift': skips ONNX in IR and shifts mask via scene_shift
    let shiftCalls = 0;
    let irOnnxCalls = 0;
    const shiftCfg = buildMaskCameraConfig({
      mask_tracking: {ir_mode: 'scene_shift'},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.2, 0.2, 0.3, 0.25]}],
    });
    const shiftTracker = new PrivacyMaskTracker(shiftCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            irOnnxCalls += 1;
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 2, detections: Object.freeze([])});
          },
        },
        scene_shift: {
          name: 'scene_shift',
          async locate() {
            shiftCalls += 1;
            return Object.freeze({
              detector: 'scene_shift',
              ok: true,
              durationMs: 1,
              detections: Object.freeze([
                {
                  id: 'tv',
                  target: 'tv',
                  box: /** @type {const} */ ([0.25, 0.22, 0.3, 0.25]),
                  score: 0.82,
                  detector: 'scene_shift',
                },
              ]),
            });
          },
        },
      },
    });
    await shiftTracker.runProbe(irFrame, 1000);
    assert.equal(irOnnxCalls, 0, 'ir_mode=scene_shift must skip ONNX on IR frames');
    assert.equal(shiftCalls, 1);
    assert.deepEqual(shiftTracker.getActiveMasks()[0].box, [0.25, 0.22, 0.3, 0.25]);
  });

  it('orchestrates hybrid scene_shift + onnx across TV-on, TV-off, borderline jump, and wide pan', async () => {
    const colorFrame = createTexturedYuvFrame({seed: 9});
    colorFrame.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorFrame.fill(150, Math.floor(TEST_W * TEST_H * 1.25));

    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let onnxDets = [
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.1, 0.1, 0.2, 0.2]), score: 0.72, detector: 'onnx'}),
    ];
    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let shiftDets = [
      Object.freeze({
        id: 'mask_tv',
        target: 'tv',
        box: /** @type {const} */ ([0.1, 0.1, 0.2, 0.2]),
        score: 0.9,
        detector: 'scene_shift',
      }),
    ];
    let rebaseCount = 0;

    const hybridCfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'mask_tv',
          target: 'tv',
          detector: 'hybrid',
          approx_box: [0.1, 0.1, 0.2, 0.2],
          min_confidence: 0.4,
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(hybridCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 3, detections: onnxDets});
          },
        },
        scene_shift: {
          name: 'scene_shift',
          async locate() {
            return Object.freeze({detector: 'scene_shift', ok: true, durationMs: 1, detections: shiftDets});
          },
          rebaseReference() {
            rebaseCount += 1;
          },
        },
      },
    });

    // 1. TV ON in color -> ONNX locks and rebases scene_shift reference
    await tracker.runProbe(colorFrame, 1000);
    assert.equal(tracker.getActiveMasks()[0].detector, 'onnx');
    assert.equal(rebaseCount, 1, 'Daylight ONNX confirmation must rebase scene_shift anchor');

    // 2. TV OFF (ONNX misses) + slight pan -> scene_shift seamlessly tracks shifted TV position
    onnxDets = [];
    shiftDets = [
      Object.freeze({
        id: 'mask_tv',
        target: 'tv',
        box: /** @type {const} */ ([0.22, 0.12, 0.2, 0.2]),
        score: 0.85,
        detector: 'scene_shift',
      }),
    ];
    await tracker.runProbe(colorFrame, 2000);
    assert.equal(tracker.getActiveMasks()[0].detector, 'scene_shift');
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.22, 0.12, 0.2, 0.2]);

    // 3. Borderline ONNX false positive (0.42) far from scene_shift -> hybrid keeps scene_shift lock
    onnxDets = [
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.72, 0.12, 0.2, 0.2]), score: 0.42, detector: 'onnx'}),
    ];
    await tracker.runProbe(colorFrame, 3000);
    assert.equal(tracker.getActiveMasks()[0].detector, 'scene_shift');
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.22, 0.12, 0.2, 0.2]);

    // 4. Wide pan > 40% (scene_shift loses overlap) -> ONNX re-acquires TV anywhere in full_frame
    shiftDets = [];
    onnxDets = [
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.72, 0.15, 0.2, 0.2]), score: 0.68, detector: 'onnx'}),
    ];
    await tracker.runProbe(colorFrame, 4000);
    assert.equal(tracker.getActiveMasks()[0].detector, 'onnx');
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.72, 0.15, 0.2, 0.2]);
  });

  it('preserves locked custom polygon geometry across hybrid scene_shift deadband and pan fallbacks', async () => {
    // Verify: hybrid custom polygon locked by ONNX at tighter dimensions does not snap back to approx_box on
    // scene_shift deadband hits or translations, and projects cleanly if box dimensions change.
    const colorFrame = createTexturedYuvFrame({seed: 12});
    colorFrame.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorFrame.fill(152, Math.floor(TEST_W * TEST_H * 1.25));

    const configuredPoly = [
      [0.08, 0.09],
      [0.224, 0.1],
      [0.224, 0.29],
      [0.08, 0.28],
    ];
    const camCfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'hybrid',
          polygon: configuredPoly,
          cover: 'frost',
          frigate_mask: 'both',
          padding: 0.04,
          frigate_bottom_pad: 0.05,
        },
      ],
    });

    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let onnxDets = [
      Object.freeze({
        target: 'tv',
        box: /** @type {const} */ ([0.0909, 0.0949, 0.1281, 0.1939]),
        score: 0.82,
        detector: 'onnx',
      }),
    ];
    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let shiftDets = [
      Object.freeze({
        id: 'living_tv',
        target: 'tv',
        box: /** @type {const} */ ([0.0909, 0.0949, 0.1281, 0.1939]),
        score: 0.95,
        detector: 'scene_shift',
      }),
    ];

    const tracker = new PrivacyMaskTracker(camCfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 2, detections: onnxDets});
          },
        },
        scene_shift: {
          name: 'scene_shift',
          async locate() {
            return Object.freeze({detector: 'scene_shift', ok: true, durationMs: 1, detections: shiftDets});
          },
        },
      },
    });

    // 1. ONNX locks tighter 0.1281 x 0.1939 box (narrower than configured 0.144 width)
    await tracker.runProbe(colorFrame, 1000);
    const locked = tracker.getActiveMasks()[0];
    assert.equal(locked.detector, 'onnx');
    assert.deepEqual(locked.box, [0.0909, 0.0949, 0.1281, 0.1939]);

    // 2. ONNX misses -> scene_shift falls back inside deadband (edgeDelta < 0.015, IoU >= 0.92):
    // must keep exact previous polygon, coverBox, coverPolygon, frigateBox, and frigatePolygon
    onnxDets = [];
    shiftDets = [
      Object.freeze({
        id: 'living_tv',
        target: 'tv',
        box: /** @type {const} */ ([0.092, 0.0955, 0.1281, 0.1939]),
        score: 0.92,
        detector: 'scene_shift',
      }),
    ];
    const deadbandRes = await tracker.runProbe(colorFrame, 2000);
    assert.equal(deadbandRes.boxesChanged, false);
    const afterDeadband = tracker.getActiveMasks()[0];
    assert.equal(afterDeadband.detector, 'scene_shift');
    assert.deepEqual(afterDeadband.box, locked.box);
    assert.deepEqual(afterDeadband.polygon, locked.polygon);
    assert.deepEqual(afterDeadband.coverBox, locked.coverBox);
    assert.deepEqual(afterDeadband.coverPolygon, locked.coverPolygon);
    assert.deepEqual(afterDeadband.frigateBox, locked.frigateBox);
    assert.deepEqual(afterDeadband.frigatePolygon, locked.frigatePolygon);

    // 3. Camera pans (+0.12, +0.04) under scene_shift fallback -> keeps locked polygon width (not approx width)
    shiftDets = [
      Object.freeze({
        id: 'living_tv',
        target: 'tv',
        box: /** @type {const} */ ([0.2109, 0.1349, 0.1281, 0.1939]),
        score: 0.89,
        detector: 'scene_shift',
      }),
    ];
    const panRes = await tracker.runProbe(colorFrame, 3000);
    assert.equal(panRes.boxesChanged, true);
    const afterPan = tracker.getActiveMasks()[0];
    assert.equal(afterPan.detector, 'scene_shift');
    const polyXs = afterPan.polygon.map((pt) => pt[0]);
    const polyWidth = Math.max(...polyXs) - Math.min(...polyXs);
    assert.ok(Math.abs(polyWidth - 0.1281) < 1e-4, 'expected translated polygon width ~0.1281, got ' + polyWidth);
    assert.ok(Math.abs(afterPan.polygon[0][0] - (locked.polygon[0][0] + 0.12)) < 1e-4);
    assert.ok(Math.abs(afterPan.polygon[0][1] - (locked.polygon[0][1] + 0.04)) < 1e-4);

    // 4. Edge-clipped shift changes width from 0.1281 to 0.08 -> projects polygon cleanly to new box dimensions
    shiftDets = [
      Object.freeze({
        id: 'living_tv',
        target: 'tv',
        box: /** @type {const} */ ([0, 0.1349, 0.08, 0.1939]),
        score: 0.86,
        detector: 'scene_shift',
      }),
    ];
    await tracker.runProbe(colorFrame, 4000);
    const afterClip = tracker.getActiveMasks()[0];
    const clipXs = afterClip.polygon.map((pt) => pt[0]);
    const clipWidth = Math.max(...clipXs) - Math.min(...clipXs);
    assert.ok(Math.abs(clipWidth - 0.08) < 1e-4, 'expected projected polygon width ~0.08, got ' + clipWidth);
  });

  it('keeps sibling scene_shift anchors across hybrid rebase and omits provisional lockedBoxes', async () => {
    // Verify: PrivacyMaskTracker omits PROVISIONAL masks from lockedBoxes and passes all shift-capable masks into
    // scene_shift init/rebase after applying all groups so sibling scene_shift masks stay locked after pan+rebase.
    const colorBase = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 5});
    colorBase.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorBase.fill(152, Math.floor(TEST_W * TEST_H * 1.25));

    const colorPanned = createTexturedYuvFrame({shiftX: 24, shiftY: 12, seed: 5});
    colorPanned.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
    colorPanned.fill(152, Math.floor(TEST_W * TEST_H * 1.25));

    const camCfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'tv',
          detector: 'hybrid',
          approx_box: [0.1, 0.1, 0.15, 0.2],
          min_confidence: 0.4,
        },
        {
          id: 'wall_sign',
          target: 'region',
          detector: 'scene_shift',
          approx_box: [0.6, 0.2, 0.14, 0.18],
        },
      ],
    });

    const locators = createDefaultMaskLocators();
    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let onnxDets = [
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.11, 0.11, 0.13, 0.19]), score: 0.8, detector: 'onnx'}),
    ];
    /** @type {number[]} */
    const observedLockedCounts = [];
    locators.register('onnx', {
      name: 'onnx',
      async locate(req) {
        observedLockedCounts.push(req.lockedBoxes.size);
        return Object.freeze({detector: 'onnx', ok: true, durationMs: 2, detections: onnxDets});
      },
    });

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators,
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    // Probe 1 (cold start): both masks start PROVISIONAL -> lockedBoxes map must be empty on initial dispatch
    await tracker.runProbe(colorBase, 1000);
    assert.equal(observedLockedCounts[0], 0, 'PROVISIONAL masks must not be passed in lockedBoxes');
    const signInitial = tracker.getActiveMasks().find((m) => m.id === 'wall_sign');
    assert.ok(signInitial);
    assert.deepEqual(signInitial.box, [0.6, 0.2, 0.14, 0.18]);

    // Probe 2 (daylight pan +24px, +12px => +0.125, +0.111): ONNX confirms TV at panned box and rebases scene_shift
    onnxDets = [
      Object.freeze({
        target: 'tv',
        box: /** @type {const} */ ([0.235, 0.221, 0.13, 0.19]),
        score: 0.85,
        detector: 'onnx',
      }),
    ];
    await tracker.runProbe(colorPanned, 2000);
    const signAfterPan = tracker.getActiveMasks().find((m) => m.id === 'wall_sign');
    assert.ok(signAfterPan);
    assert.ok(
      signAfterPan.box[0] > 0.68,
      'expected wall_sign to track pan right (>0.68), got ' + String(signAfterPan.box[0])
    );

    // Probe 3 (steady post-pan): sibling wall_sign must stay at panned anchor, NOT snap back to 0.60 approx_box
    await tracker.runProbe(colorPanned, 3000);
    const signAfterRebase = tracker.getActiveMasks().find((m) => m.id === 'wall_sign');
    assert.ok(signAfterRebase);
    assert.ok(
      Math.abs(signAfterRebase.box[0] - signAfterPan.box[0]) < 0.02,
      'expected wall_sign to remain anchored at ' +
        String(signAfterPan.box[0]) +
        ' after hybrid rebase, got ' +
        String(signAfterRebase.box[0])
    );
  });

  it('skips ONNX prewarm on monochrome IR frames when ir_mode is hold or scene_shift', () => {
    // Verify: evaluateFrame skips onnx.prewarm() on monochrome IR frames for ir_mode='hold' and 'scene_shift'
    // on both scene_change and scene_drift, while prewarming on color frames and under ir_mode='boost'.
    /** @param {number} shiftX */
    const makeColorFrame = (shiftX) => {
      const f = createTexturedYuvFrame({shiftX, shiftY: 0, seed: 3});
      f.fill(105, TEST_W * TEST_H, Math.floor(TEST_W * TEST_H * 1.25));
      f.fill(152, Math.floor(TEST_W * TEST_H * 1.25));
      return f;
    };

    for (const irMode of ['hold', 'scene_shift']) {
      let prewarmCalls = 0;
      const cfg = buildMaskCameraConfig({
        mask_tracking: {ir_mode: irMode, settle_secs: 1, probe_interval_secs: 5},
        privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'hybrid', approx_box: [0.5, 0.15, 0.3, 0.3]}],
      });
      const tracker = new PrivacyMaskTracker(cfg, {
        cacheDir: '',
        width: TEST_W,
        height: TEST_H,
        locators: {
          onnx: {
            name: 'onnx',
            prewarm() {
              prewarmCalls += 1;
            },
            async locate() {
              return Object.freeze({detector: 'onnx', ok: true, durationMs: 1, detections: Object.freeze([])});
            },
          },
        },
      });

      // Monochrome IR pan -> enters MOVING but must NOT prewarm ONNX
      tracker.evaluateFrame(createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 3}), 1000);
      const irPan = tracker.evaluateFrame(createTexturedYuvFrame({shiftX: 36, shiftY: 0, seed: 3}), 2000);
      assert.equal(irPan.state, MASK_TRACKER_STATES.MOVING);
      assert.equal(prewarmCalls, 0, 'ir_mode=' + irMode + ' must skip ONNX prewarm on monochrome IR scene_change');

      // Settle back to STABLE via a fresh tracker and verify color pan DOES prewarm ONNX
      const colorTracker = new PrivacyMaskTracker(cfg, {
        cacheDir: '',
        width: TEST_W,
        height: TEST_H,
        locators: {
          onnx: {
            name: 'onnx',
            prewarm() {
              prewarmCalls += 1;
            },
            async locate() {
              return Object.freeze({detector: 'onnx', ok: true, durationMs: 1, detections: Object.freeze([])});
            },
          },
        },
      });
      colorTracker.evaluateFrame(makeColorFrame(0), 1000);
      colorTracker.evaluateFrame(makeColorFrame(36), 2000);
      assert.equal(prewarmCalls, 1, 'ir_mode=' + irMode + ' must still prewarm ONNX on color frames');
    }
  });

  it('repairs persisted polygons with mismatched bounds and projects resized cold scene_shift locks', async () => {
    // Verify: loadPersistedBoxes() discards stale persisted polygons whose bounds diverge from entry.box,
    // re-projects from configured polygon, re-persists the healed cache, and cold scene_shift locks with
    // different dimensions project cleanly instead of top-left translating full configured polygon dimensions.
    const {files, store} = createMemoryBoxStore();
    const cacheDir = '/mem/mask-poly-repair';
    const configuredPoly = /** @type {const} */ ([
      [0.081, 0.123],
      [0.214, 0.077],
      [0.225, 0.225],
      [0.09, 0.284],
    ]);
    const cfg = buildMaskCameraConfig({
      name: 'repair_cam',
      privacy_masks: [
        {
          id: 'mask_tv',
          target: 'tv',
          detector: 'hybrid',
          polygon: configuredPoly,
          cover: 'frost',
          padding: 0.04,
        },
      ],
    });
    const fp = computeMaskConfigFingerprint(cfg.getPrivacyMasks());
    const tightBox = /** @type {const} */ ([0.0909, 0.0949, 0.1281, 0.1939]);
    // Simulate pre-RT-74 bug: full 0.144x0.207 polygon shifted by top-left delta (+0.0099, +0.0179)
    const corruptPoly = configuredPoly.map(([x, y]) => [x + 0.0099, y + 0.0179]);
    const cacheFile = cacheDir + '/repair_cam_privacy_masks.json';
    files.set(
      cacheFile,
      JSON.stringify({
        version: 1,
        fingerprint: fp,
        updatedAt: 1000,
        masks: {
          mask_tv: [
            {
              box: tightBox,
              polygon: corruptPoly,
              score: 0.95,
              detector: 'scene_shift',
              updatedAt: 1000,
            },
          ],
        },
      })
    );

    const tracker = new PrivacyMaskTracker(cfg, {cacheDir, store, width: TEST_W, height: TEST_H});
    const restored = await tracker.loadPersistedBoxes();
    assert.equal(restored, true);
    await tracker.waitForPendingSaves();

    const healed = tracker.getActiveMasks()[0];
    const healedXs = healed.polygon.map((p) => p[0]);
    const healedYs = healed.polygon.map((p) => p[1]);
    assert.ok(Math.abs(Math.min(...healedXs) - tightBox[0]) < 1e-4);
    assert.ok(Math.abs(Math.max(...healedXs) - (tightBox[0] + tightBox[2])) < 1e-4);
    assert.ok(Math.abs(Math.min(...healedYs) - tightBox[1]) < 1e-4);
    assert.ok(Math.abs(Math.max(...healedYs) - (tightBox[1] + tightBox[3])) < 1e-4);

    const savedInStore = JSON.parse(files.get(cacheFile) || '{}');
    const savedPoly = savedInStore.masks.mask_tv[0].polygon;
    const savedMaxX = Math.max(...savedPoly.map((/** @type {[number, number]} */ p) => p[0]));
    assert.ok(
      Math.abs(savedMaxX - (tightBox[0] + tightBox[2])) < 1e-4,
      'expected repaired cache in store to match tightBox maxX, got ' + String(savedMaxX)
    );

    // Cold scene_shift lock (no prevInstance) returning resized box must project instead of translating full size
    const resizedBox = /** @type {const} */ ([0.091, 0.095, 0.12, 0.18]);
    const coldTracker = new PrivacyMaskTracker(cfg, {
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
      locators: {
        scene_shift: {
          name: 'scene_shift',
          async locate() {
            return Object.freeze({
              detector: 'scene_shift',
              ok: true,
              durationMs: 1,
              detections: Object.freeze([
                Object.freeze({
                  id: 'mask_tv',
                  target: 'tv',
                  box: resizedBox,
                  score: 0.95,
                  detector: 'scene_shift',
                }),
              ]),
            });
          },
        },
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({detector: 'onnx', ok: true, durationMs: 1, detections: Object.freeze([])});
          },
        },
      },
    });
    await coldTracker.runProbe(createTexturedYuvFrame({seed: 11}), 2000);
    const coldMask = coldTracker.getActiveMasks()[0];
    const coldXs = coldMask.polygon.map((p) => p[0]);
    const coldYs = coldMask.polygon.map((p) => p[1]);
    assert.ok(Math.abs(Math.max(...coldXs) - Math.min(...coldXs) - resizedBox[2]) < 1e-4);
    assert.ok(Math.abs(Math.max(...coldYs) - Math.min(...coldYs) - resizedBox[3]) < 1e-4);
  });

  it('runs event-driven scene-change-only probing when probe_interval_secs is 0', async (t) => {
    // Verify: probe_interval_secs: 0 keeps the initial startup lock, logs interval=off (scene-change only),
    // skips periodic steady-state probes while STABLE (including masked TV flicker), still re-probes after
    // scene_change and scene_drift once settled, and still honors manual runProbe().
    const {log} = require('../../../src/infra/logger');
    /** @type {string[]} */
    const infoLogs = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) =>
      infoLogs.push(String(msg))
    );

    const camCfg = buildMaskCameraConfig({
      mask_tracking: {probe_interval_secs: 0, settle_secs: 2, miss_threshold: 2},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', approx_box: [0.5, 0.2, 0.3, 0.25]}],
    });
    /** @type {readonly [number, number, number, number]} */
    let activeBox = [0.5, 0.2, 0.3, 0.25];
    let locateCalls = 0;
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            locateCalls += 1;
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: Object.freeze([{target: 'tv', box: activeBox, score: 0.9}]),
            });
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 1});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    const frameC = createTexturedYuvFrame({shiftX: 96, shiftY: 12, seed: 7});

    // 1. Startup probe locks mask and logs interval=off (scene-change only)
    const initEval = tracker.evaluateFrame(frameA, 1000);
    assert.equal(initEval.shouldProbe, true);
    await tracker.runProbe(frameA, 1000);
    assert.equal(locateCalls, 1);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(
      infoLogs.some((m) => m.includes('background privacy-mask probing started (interval=off (scene-change only)')),
      true,
      'Must format background probing log with interval=off (scene-change only)'
    );

    // 2. Clean steady-state frames (hours later + TV flicker inside masked box) must never trigger periodic probes
    const flickerFrame = new Uint8Array(frameA);
    paintLumaBox(flickerFrame, TEST_W, TEST_H, [0.5, 0.2, 0.3, 0.25], 230);
    for (const ts of [6000, 61000, 300000, 3600000]) {
      const ev = tracker.evaluateFrame(ts === 61000 ? flickerFrame : frameA, ts);
      assert.equal(ev.state, MASK_TRACKER_STATES.STABLE);
      assert.equal(ev.shouldProbe, false, 'Must skip steady-state periodic probe at t=' + String(ts));
    }

    // 3. Fast pan (scene_change) triggers MOVING -> SETTLING -> probe after settle_secs, then silent again
    activeBox = [0.15, 0.2, 0.3, 0.25];
    assert.equal(tracker.evaluateFrame(frameB, 3601000).state, MASK_TRACKER_STATES.MOVING);
    assert.equal(tracker.evaluateFrame(frameB, 3602000).state, MASK_TRACKER_STATES.SETTLING);
    assert.equal(tracker.evaluateFrame(frameB, 3603500).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 3604000).shouldProbe, true);
    await tracker.runProbe(frameB, 3604000);
    assert.equal(locateCalls, 2);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.15, 0.2, 0.3, 0.25]);
    assert.equal(tracker.evaluateFrame(frameB, 4200000).shouldProbe, false);

    // 4. Slow cumulative pan (scene_drift) triggers MOVING -> SETTLING -> probe after settle_secs, then silent again
    activeBox = [0.35, 0.3, 0.3, 0.25];
    const blendFrame = (/** @type {number} */ alpha) => {
      const out = new Uint8Array(frameC.length);
      for (let i = 0; i < out.length; i++) {
        out[i] = Math.round(frameB[i] * (1 - alpha) + frameC[i] * alpha);
      }
      return out;
    };
    let sawDriftMove = false;
    let ts = 4201000;
    for (let step = 1; step <= 6; step++) {
      tracker.evaluateFrame(blendFrame(step / 6), ts);
      if (tracker.getState() === MASK_TRACKER_STATES.MOVING) {
        sawDriftMove = true;
      }
      ts += 500;
    }
    assert.equal(sawDriftMove, true, 'Cumulative drift must still trigger MOVING when probe_interval_secs is 0');
    assert.equal(tracker.evaluateFrame(frameC, ts).state, MASK_TRACKER_STATES.SETTLING);
    assert.equal(tracker.evaluateFrame(frameC, ts + 2000).shouldProbe, true);
    await tracker.runProbe(frameC, ts + 2000);
    assert.equal(locateCalls, 3);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.35, 0.3, 0.3, 0.25]);
    assert.equal(tracker.evaluateFrame(frameC, ts + 600000).shouldProbe, false);

    // 5. Manual probe still runs on demand while STABLE and returns to silence afterward
    const manualRes = await tracker.runProbe(frameC, ts + 601000);
    assert.equal(manualRes.applied, true);
    assert.equal(locateCalls, 4);
    assert.equal(tracker.evaluateFrame(frameC, ts + 900000).shouldProbe, false);
  });

  it('retries active GRACE every 5s when probe_interval_secs is 0 until masks clear or re-lock', async () => {
    // Verify: when probe_interval_secs is 0 and a mask enters GRACE after a pan, the tracker retries on
    // DEFAULT_MASK_PROBE_INTERVAL_SECS (5s) until the mask clears at miss_threshold or re-locks, then stops.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {probe_interval_secs: 0, settle_secs: 1, miss_threshold: 3},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', approx_box: [0.5, 0.2, 0.3, 0.25]}],
    });
    let tvVisible = true;
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          async locate() {
            return Object.freeze({
              detector: 'onnx',
              ok: true,
              durationMs: 2,
              detections: tvVisible
                ? Object.freeze([{target: 'tv', box: /** @type {const} */ ([0.5, 0.2, 0.3, 0.25]), score: 0.9}])
                : Object.freeze([]),
            });
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 1});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    const frameC = createTexturedYuvFrame({shiftX: 96, shiftY: 12, seed: 5});

    // Lock on frameA
    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 1000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);

    // Path A: Pan away -> enter GRACE (miss 1/3) -> retry at 5s intervals -> clear at miss 3/3 -> stop
    tvVisible = false;
    tracker.evaluateFrame(frameB, 2000);
    tracker.evaluateFrame(frameB, 3000);
    assert.equal(tracker.evaluateFrame(frameB, 4000).shouldProbe, true);
    await tracker.runProbe(frameB, 4000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 1);

    assert.equal(tracker.evaluateFrame(frameB, 8999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 9000).shouldProbe, true);
    await tracker.runProbe(frameB, 9000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 2);

    assert.equal(tracker.evaluateFrame(frameB, 13999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 14000).shouldProbe, true);
    await tracker.runProbe(frameB, 14000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.getActiveMasks().length, 0);

    // Once cleared, steady-state probes stop
    assert.equal(tracker.evaluateFrame(frameB, 20000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 120000).shouldProbe, false);

    // Path B: Re-lock on frameA, pan to frameC with brief miss (GRACE 1/3), then re-lock at 5s retry -> stop
    tvVisible = true;
    tracker.evaluateFrame(frameA, 121000);
    tracker.evaluateFrame(frameA, 122000);
    assert.equal(tracker.evaluateFrame(frameA, 123000).shouldProbe, true);
    await tracker.runProbe(frameA, 123000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);

    tvVisible = false;
    tracker.evaluateFrame(frameC, 124000);
    tracker.evaluateFrame(frameC, 125000);
    assert.equal(tracker.evaluateFrame(frameC, 126000).shouldProbe, true);
    await tracker.runProbe(frameC, 126000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);

    tvVisible = true;
    assert.equal(tracker.evaluateFrame(frameC, 130999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameC, 131000).shouldProbe, true);
    await tracker.runProbe(frameC, 131000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.getMaskStates()[0].missCount, 0);

    // Once re-locked, steady-state probes stop
    assert.equal(tracker.evaluateFrame(frameC, 136000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameC, 300000).shouldProbe, false);
  });

  it('retries detector outages on MASK_OUTAGE_RETRY_INTERVAL_MS when probe_interval_secs is 0', async () => {
    // Verify: when probe_interval_secs is 0 and a probe fails (applied.firstError), the tracker retries on
    // MASK_OUTAGE_RETRY_INTERVAL_MS (60s) without spinning on scene_drift, preserves _lockRefLuma across
    // startup and post-pan outages, backs off to 60s during outage-in-grace, and stops once cleanly recovered.
    assert.equal(MASK_OUTAGE_RETRY_INTERVAL_MS, 60000);

    const camCfg = buildMaskCameraConfig({
      mask_tracking: {probe_interval_secs: 0, settle_secs: 1, miss_threshold: 2},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'http', approx_box: [0.5, 0.2, 0.3, 0.25]}],
    });
    let mode = 'outage';
    /** @type {readonly [number, number, number, number]} */
    let box = [0.5, 0.2, 0.3, 0.25];
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        http: {
          name: 'http',
          async locate() {
            if (mode === 'outage') {
              return Object.freeze({
                detector: 'http',
                ok: false,
                durationMs: 1,
                detections: Object.freeze([]),
                error: 'HTTP 503 service unavailable',
              });
            }
            if (mode === 'empty') {
              return Object.freeze({detector: 'http', ok: true, durationMs: 1, detections: Object.freeze([])});
            }
            return Object.freeze({
              detector: 'http',
              ok: true,
              durationMs: 1,
              detections: Object.freeze([{target: 'tv', box, score: 0.92}]),
            });
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 1});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 3});
    const frameC = createTexturedYuvFrame({shiftX: 96, shiftY: 12, seed: 5});

    // 1. Startup outage retries on 60s backoff and captures _lockRefLuma only after a clean recovery probe
    assert.equal(tracker.evaluateFrame(frameA, 1000).shouldProbe, true);
    const startupFail = await tracker.runProbe(frameA, 1000);
    assert.equal(Boolean(startupFail.error), true);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.PROVISIONAL);

    assert.equal(tracker.evaluateFrame(frameA, 6000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameA, 60999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameA, 61000).shouldProbe, true);

    mode = 'healthy';
    const startupRecover = await tracker.runProbe(frameA, 61000);
    assert.equal(startupRecover.error, undefined);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.equal(tracker.evaluateFrame(frameA, 121000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameA, 600000).shouldProbe, false);

    // 2. Post-pan outage: must NOT spin into scene_drift every settle_secs; waits 60s, preserves _lockRefLuma,
    //    and snaps directly to the recovered box (not EMA-blended) on recovery, then stops.
    mode = 'outage';
    tracker.evaluateFrame(frameB, 601000);
    tracker.evaluateFrame(frameB, 602000);
    assert.equal(tracker.evaluateFrame(frameB, 603000).shouldProbe, true);
    await tracker.runProbe(frameB, 603000);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.5, 0.2, 0.3, 0.25]);

    const midOutageEval = tracker.evaluateFrame(frameB, 608000);
    assert.equal(midOutageEval.state, MASK_TRACKER_STATES.STABLE);
    assert.equal(midOutageEval.shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 662999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameB, 663000).shouldProbe, true);

    mode = 'healthy';
    box = [0.48, 0.21, 0.3, 0.25];
    await tracker.runProbe(frameB, 663000);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.48, 0.21, 0.3, 0.25]);
    assert.equal(tracker.evaluateFrame(frameB, 750000).shouldProbe, false);

    // 3. Outage during active GRACE backs off to 60s until detector recovers, then clears cleanly and stops
    mode = 'empty';
    tracker.evaluateFrame(frameC, 751000);
    tracker.evaluateFrame(frameC, 752000);
    assert.equal(tracker.evaluateFrame(frameC, 753000).shouldProbe, true);
    await tracker.runProbe(frameC, 753000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 1);

    // First 5s GRACE retry hits an outage -> backs off to 60s
    assert.equal(tracker.evaluateFrame(frameC, 758000).shouldProbe, true);
    mode = 'outage';
    await tracker.runProbe(frameC, 758000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.GRACE);
    assert.equal(tracker.getMaskStates()[0].missCount, 1);
    assert.equal(tracker.evaluateFrame(frameC, 763000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameC, 817999).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameC, 818000).shouldProbe, true);

    // Detector recovers with empty scene -> miss 2/2 clears mask and stops further probes
    mode = 'empty';
    await tracker.runProbe(frameC, 818000);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.CLEARED);
    assert.equal(tracker.evaluateFrame(frameC, 825000).shouldProbe, false);
    assert.equal(tracker.evaluateFrame(frameC, 900000).shouldProbe, false);
  });

  it('rebases HTTP fallback reference only after accepted detections and skips stale/rejected probes', async () => {
    // Verify: PrivacyMaskTracker passes deferFallbackRebase to HTTP locators implementing rebaseReference,
    // skips rebasing when detections are rejected by hint_region/shape drift or when the probe becomes stale,
    // and rebases with accepted lockedBoxes once detections lock.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {detector: 'http', fallback_detector: 'scene_shift', settle_secs: 1, probe_interval_secs: 5},
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'television screen',
          approx_box: [0.5, 0.2, 0.3, 0.25],
          search_scope: 'hint_region',
          min_confidence: 0.45,
        },
      ],
    });
    /** @type {Array<{ deferFallbackRebase?: boolean }>} */
    const seenReqs = [];
    /** @type {Array<ReadonlyMap<string, ReadonlyArray<readonly [number, number, number, number]>>>} */
    const rebasedBoxes = [];
    /** @type {ReadonlyArray<import('../../../src/detection/locators/contract').MaskDetection>} */
    let httpDets = [
      Object.freeze({
        id: 'wall_tv',
        target: 'television screen',
        box: /** @type {const} */ ([0.02, 0.65, 0.3, 0.25]),
        score: 0.95,
        detector: 'http',
      }),
    ];
    /** @type {{ release: (() => void)|null }} */
    const deferredRef = {release: null};
    let deferNext = false;

    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        http: {
          name: 'http',
          async locate(req) {
            seenReqs.push({deferFallbackRebase: req.deferFallbackRebase});
            if (deferNext) {
              deferNext = false;
              await new Promise((resolve) => {
                deferredRef.release = () => resolve(undefined);
              });
            }
            return Object.freeze({detector: 'http', ok: true, durationMs: 2, detections: httpDets});
          },
          rebaseReference(_camName, req) {
            rebasedBoxes.push(req.lockedBoxes);
          },
        },
      },
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });

    const frameA = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 2});
    const frameB = createTexturedYuvFrame({shiftX: 48, shiftY: 24, seed: 9});

    // 1. Out-of-hint detection is rejected -> must NOT call rebaseReference
    tracker.evaluateFrame(frameA, 1000);
    await tracker.runProbe(frameA, 2000);
    assert.equal(seenReqs[0].deferFallbackRebase, true);
    assert.equal(rebasedBoxes.length, 0);

    // 2. Valid detection on stale probe (scene moved mid-probe) -> must NOT call rebaseReference
    httpDets = [
      Object.freeze({
        id: 'wall_tv',
        target: 'television screen',
        box: /** @type {const} */ ([0.48, 0.21, 0.3, 0.25]),
        score: 0.92,
        detector: 'http',
      }),
    ];
    deferNext = true;
    const staleProbe = tracker.runProbe(frameA, 4000);
    tracker.evaluateFrame(frameB, 4500);
    assert.ok(deferredRef.release);
    deferredRef.release();
    const staleRes = await staleProbe;
    assert.equal(staleRes.stale, true);
    assert.equal(rebasedBoxes.length, 0);

    // 3. Settled valid detection -> locks mask and calls rebaseReference with accepted box
    tracker.evaluateFrame(frameB, 5000);
    tracker.evaluateFrame(frameB, 6000);
    await tracker.runProbe(frameB, 6000);
    assert.equal(rebasedBoxes.length, 1);
    assert.deepEqual(rebasedBoxes[0].get('wall_tv'), [[0.48, 0.21, 0.3, 0.25]]);
  });

  it('rejects HTTP shape drift and preserves scene_shift fallback anchor across rejected probes', async () => {
    // Verify: PrivacyMaskTracker enforces aspect-ratio and area drift on detector "http" masks (unless drift is 0)
    // and skips rebasing SceneShiftMaskLocator on rejected hint_region or shape-drift HTTP probes so outage fallback
    // shifts from the last accepted HTTP box instead of a rejected box.
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {
        detector: 'http',
        fallback_detector: 'scene_shift',
        settle_secs: 1,
        probe_interval_secs: 2,
        miss_threshold: 3,
      },
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'television screen',
          approx_box: [0.55, 0.15, 0.3, 0.3],
          search_scope: 'hint_region',
          min_confidence: 0.45,
          max_aspect_ratio_drift: 1.8,
          max_area_ratio_drift: 2.8,
        },
        {
          id: 'free_art',
          target: 'framed picture',
          approx_box: [0.25, 0.6, 0.15, 0.15],
          max_aspect_ratio_drift: 0,
          max_area_ratio_drift: 0,
        },
      ],
    });
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const sceneShift = new SceneShiftMaskLocator();
    /** @type {'healthy'|'bad_scope'|'bad_shape'|'outage'} */
    let phase = 'healthy';
    const origInfo = log.info;
    const origWarn = log.warn;
    log.info = () => {};
    log.warn = () => {};
    try {
      const httpLocator = new HttpMaskLocator({
        url: 'http://192.0.2.91:8090/detect',
        encodeFrameToJpeg: async () => fakeJpeg,
        fallbackLocator: sceneShift,
        fetchFn: async () => {
          if (phase === 'outage') {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({ok: false, status: 503, text: async () => 'outage'})
            );
          }
          const detections =
            phase === 'bad_scope'
              ? [{id: 'wall_tv', target: 'television screen', box: [0.02, 0.62, 0.3, 0.3], score: 0.96}]
              : phase === 'bad_shape'
                ? [
                    {id: 'wall_tv', target: 'television screen', box: [0.55, 0.15, 0.45, 0.09], score: 0.95},
                    {id: 'free_art', target: 'framed picture', box: [0.05, 0.05, 0.6, 0.15], score: 0.9},
                  ]
                : [
                    {id: 'wall_tv', target: 'television screen', box: [0.52, 0.18, 0.3, 0.3], score: 0.93},
                    {id: 'free_art', target: 'framed picture', box: [0.25, 0.6, 0.15, 0.15], score: 0.9},
                  ];
          return /** @type {Response} */ (
            /** @type {unknown} */ ({ok: true, status: 200, json: async () => ({version: 1, detections})})
          );
        },
      });
      const registry = new MaskLocatorRegistry().register('scene_shift', sceneShift).register('http', httpLocator);
      const tracker = new PrivacyMaskTracker(camCfg, {locators: registry, cacheDir: '', width: TEST_W, height: TEST_H});
      const frameA = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 4});
      const frameShifted = createTexturedYuvFrame({shiftX: 12, shiftY: 0, seed: 4});

      tracker.evaluateFrame(frameA, 1000);
      await tracker.runProbe(frameA, 2000);
      assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.18, 0.3, 0.3]);

      // Out-of-hint and wild-shape HTTP detections must leave wall_tv at [0.52, 0.18] while drift=0 free_art accepts
      phase = 'bad_scope';
      await tracker.runProbe(frameA, 4000);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.18, 0.3, 0.3]);

      phase = 'bad_shape';
      await tracker.runProbe(frameA, 6000);
      assert.deepEqual(tracker.getActiveMasks()[0].box, [0.52, 0.18, 0.3, 0.3]);
      assert.deepEqual(tracker.getActiveMasks()[1].box, [0.05, 0.05, 0.6, 0.15]);

      // Outage fallback with +12px (+0.0625) pan must shift wall_tv from accepted [0.52, 0.18], not rejected boxes
      phase = 'outage';
      tracker.evaluateFrame(frameShifted, 7000);
      tracker.evaluateFrame(frameShifted, 8000);
      await tracker.runProbe(frameShifted, 10000);
      const fallbackTv = tracker.getActiveMasks().find((m) => m.id === 'wall_tv');
      assert.ok(fallbackTv);
      assert.equal(fallbackTv.detector, 'scene_shift');
      assert.ok(Math.abs(fallbackTv.box[0] - (0.52 + 12 / TEST_W)) <= 0.03);
      assert.ok(Math.abs(fallbackTv.box[1] - 0.18) <= 0.03);
      assert.ok(Math.abs(fallbackTv.box[2] - 0.3) <= 0.02 && Math.abs(fallbackTv.box[3] - 0.3) <= 0.02);
    } finally {
      log.info = origInfo;
      log.warn = origWarn;
    }
  });

  it('transitions on PTZ move/settle hooks for immediate post-settle probe and seeds preset mask boxes', async () => {
    let prewarmCalls = 0;
    /** @type {import('../../../src/detection/locators/contract').MaskLocatorBackend} */
    const stubOnnx = {
      name: 'onnx',
      prewarm() {
        prewarmCalls += 1;
      },
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 5,
          detections: Object.freeze([
            Object.freeze({
              id: 'wall_tv',
              target: 'television screen',
              detector: 'onnx',
              box: /** @type {const} */ ([0.2, 0.25, 0.3, 0.25]),
              score: 0.91,
            }),
          ]),
        });
      },
    };
    const camCfg = buildMaskCameraConfig({
      mask_tracking: {settle_secs: 4, probe_interval_secs: 60},
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'television screen',
          detector: 'onnx',
          cover: 'black',
          frigate_mask: 'both',
        },
      ],
    });
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: stubOnnx},
      cacheDir: '',
      width: TEST_W,
      height: TEST_H,
    });
    const quietFrame = createTexturedYuvFrame({shiftX: 0, shiftY: 0, seed: 7});

    tracker.evaluateFrame(quietFrame, 1000);
    await tracker.runProbe(quietFrame, 1050);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
    assert.deepEqual(tracker.captureLockedBoxesById(), {
      wall_tv: [[0.2, 0.25, 0.3, 0.25]],
    });

    // Starting a PTZ move transitions STABLE -> MOVING immediately and prewarms dynamic locators.
    assert.equal(tracker.notifyPtzMoveStarted(2000), true);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
    assert.equal(prewarmCalls, 1);

    // Settling PTZ backdates _settlingSince so the very next quiet frame returns shouldProbe=true immediately.
    assert.equal(tracker.notifyPtzMoveSettled(3500), true);
    assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
    assert.equal(tracker.getSettlingRemainingMs(3500), 0);
    const evalAfterSettle = tracker.evaluateFrame(quietFrame, 3550);
    assert.equal(evalAfterSettle.shouldProbe, true);

    // Seeding cached preset masks updates active masks immediately on frame 1 of GotoPreset.
    const appliedSeed = tracker.applyPresetMaskSeed({wall_tv: [/** @type {const} */ ([0.6, 0.15, 0.25, 0.3])]}, 4000);
    assert.equal(appliedSeed, true);
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.6, 0.15, 0.25, 0.3]);
    assert.equal(tracker.getMaskStates()[0].status, MASK_BOX_STATUSES.LOCKED);
  });
});
