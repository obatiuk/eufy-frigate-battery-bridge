// Verify: 48x27 mask-excluded SceneChangeGate luma diffing and unmasked grid stats
// in src/detection/scene-change-gate.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the zero-allocation 48x27 mask-excluded SceneChangeGate and unmasked grid stats
 * helper (src/detection/scene-change-gate.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
  computeUnmaskedGridStats,
  SceneChangeGate,
} = require('../../../src/detection/scene-change-gate');

const TEST_W = 192;
const TEST_H = 108;

/**
 * Generates a deterministic textured YUV420p frame with optional spatial shift and linear gain/offset.
 *
 * @param {{
 *   width?: number,
 *   height?: number,
 *   shiftX?: number,
 *   shiftY?: number,
 *   gain?: number,
 *   offset?: number,
 * }} [opts={}] - Frame synthesis options.
 * @returns {Uint8Array}
 */
function createTexturedYuvFrame(opts = {}) {
  const width = opts.width ?? TEST_W;
  const height = opts.height ?? TEST_H;
  const shiftX = opts.shiftX ?? 0;
  const shiftY = opts.shiftY ?? 0;
  const gain = opts.gain ?? 1;
  const offset = opts.offset ?? 0;
  const ySize = width * height;
  const buf = new Uint8Array((ySize * 3) / 2);
  buf.fill(128, ySize);

  for (let y = 0; y < height; y++) {
    const sy = y - shiftY;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const sx = x - shiftX;
      const tileX = Math.floor(sx / 24);
      const tileY = Math.floor(sy / 18);
      const checker = (tileX + tileY) & 1 ? 175 : 55;
      const stripe = (sx & 31) < 10 ? 35 : -20;
      const band = (sy & 31) < 12 ? 25 : -15;
      const raw = Math.round((checker + stripe + band) * gain + offset);
      buf[rowOff + x] = Math.max(16, Math.min(235, raw));
    }
  }
  return buf;
}

/**
 * Overwrites a normalized rectangle in the luma plane with a constant value.
 *
 * @param {Uint8Array} frame - YUV420p frame buffer.
 * @param {readonly [number, number, number, number]} box - Normalized [x, y, w, h].
 * @param {number} luma - Fill luma value.
 */
function paintLumaBox(frame, box, luma) {
  const x0 = Math.max(0, Math.floor(box[0] * TEST_W));
  const y0 = Math.max(0, Math.floor(box[1] * TEST_H));
  const x1 = Math.min(TEST_W, Math.ceil((box[0] + box[2]) * TEST_W));
  const y1 = Math.min(TEST_H, Math.ceil((box[1] + box[3]) * TEST_H));
  for (let y = y0; y < y1; y++) {
    frame.fill(luma, y * TEST_W + x0, y * TEST_W + x1);
  }
}

describe('SceneChangeGate and unmasked grid stats', () => {
  it('exposes the 48x27 grid dimensions and computes unmasked mean/std in place', () => {
    // Verify: grid constants match 48x27=1296 and computeUnmaskedGridStats respects excludedMask.
    assert.equal(SCENE_GRID_W, 48);
    assert.equal(SCENE_GRID_H, 27);
    assert.equal(SCENE_GRID_CELLS, 1296);

    const grid = new Uint8Array(SCENE_GRID_CELLS);
    const mask = new Uint8Array(SCENE_GRID_CELLS);
    const out = {mean: 9, std: 9, count: 9};
    grid.fill(100);
    grid[0] = 200;
    grid[1] = 0;

    computeUnmaskedGridStats(grid, mask, out);
    assert.equal(out.count, SCENE_GRID_CELLS);
    assert.equal(out.mean, 100);
    assert.ok(out.std > 0);

    mask[0] = 1;
    mask[1] = 1;
    computeUnmaskedGridStats(grid, mask, out);
    assert.equal(out.count, SCENE_GRID_CELLS - 2);
    assert.equal(out.mean, 100);
    assert.equal(out.std, 0);

    mask.fill(1);
    computeUnmaskedGridStats(grid, mask, out);
    assert.deepEqual(out, {mean: 0, std: 0, count: 0});
  });

  it('handles missing/short buffers cleanly and reuses result and tile bitmap allocations', () => {
    // Verify: evaluate returns a stable reusable record and guards against short buffers before/after baseline.
    const gate = new SceneChangeGate(TEST_W, TEST_H);
    const tilesRef = gate.getChangedTiles();
    assert.equal(tilesRef.length, SCENE_GRID_CELLS);
    assert.equal(gate.hasLockReference(), false);
    assert.equal(gate.hasConfirmedPoseChange(), false);

    // No-op before baseline exists.
    gate.captureLockReference();
    assert.equal(gate.hasLockReference(), false);

    const shortRes = gate.evaluate(new Uint8Array(10));
    assert.deepEqual(shortRes, {
      initialized: false,
      moved: false,
      changedFraction: 0,
      changedCells: 0,
      evaluatedCells: 0,
    });

    const base = createTexturedYuvFrame();
    const initRes = gate.evaluate(base);
    assert.equal(initRes, shortRes);
    assert.deepEqual(initRes, {
      initialized: true,
      moved: false,
      changedFraction: 0,
      changedCells: 0,
      evaluatedCells: SCENE_GRID_CELLS,
    });

    const postShort = gate.evaluate(new Uint8Array(10));
    assert.equal(postShort, initRes);
    assert.deepEqual(postShort, {
      initialized: true,
      moved: false,
      changedFraction: 0,
      changedCells: 0,
      evaluatedCells: 0,
    });
    assert.equal(gate.getChangedTiles(), tilesRef);
  });

  it('ignores masked flicker and uniform dimming while detecting full-frame pans and marking changed tiles', () => {
    // Verify: excluded boxes and uniform dark-IR gain/offset stay quiet, whereas spatial pans flip moved and tiles.
    const gate = new SceneChangeGate(TEST_W, TEST_H);
    const tvBox = /** @type {const} */ ([0.25, 0.15, 0.5, 0.65]);
    const base = createTexturedYuvFrame();
    gate.evaluate(base, [tvBox]);

    const flicker = createTexturedYuvFrame();
    paintLumaBox(flicker, tvBox, 235);
    const flickerRes = gate.evaluate(flicker, [tvBox]);
    assert.equal(flickerRes.moved, false);
    assert.equal(flickerRes.changedCells, 0);
    assert.equal(
      gate.getChangedTiles().some((v) => v !== 0),
      false
    );

    const dimmed = createTexturedYuvFrame({gain: 0.45, offset: -5});
    const dimRes = gate.evaluate(dimmed, [tvBox]);
    assert.equal(dimRes.moved, false);
    assert.equal(dimRes.changedCells, 0);

    const panned = createTexturedYuvFrame({shiftX: 28, shiftY: 14});
    const panRes = gate.evaluate(panned, [tvBox]);
    assert.equal(panRes.moved, true);
    assert.ok(panRes.changedFraction >= 0.25);
    assert.ok(panRes.changedCells > 0);
    assert.equal(
      gate.getChangedTiles().some((v) => v === 1),
      true
    );
  });

  it('suppresses motion on flat frames or when fewer than 16 cells remain unmasked', () => {
    // Verify: flat pitch-black frames and nearly fully masked scenes report zero changed cells.
    const gate = new SceneChangeGate(TEST_W, TEST_H);
    gate.evaluate(createTexturedYuvFrame());

    const flat = new Uint8Array((TEST_W * TEST_H * 3) / 2);
    flat.fill(16, 0, TEST_W * TEST_H);
    flat.fill(128, TEST_W * TEST_H);
    const flatRes = gate.evaluate(flat);
    assert.equal(flatRes.moved, false);
    assert.equal(flatRes.changedCells, 0);

    gate.evaluate(createTexturedYuvFrame());
    const panned = createTexturedYuvFrame({shiftX: 28, shiftY: 14});
    const fullMaskRes = gate.evaluate(panned, [[0, 0, 1, 1]]);
    assert.equal(fullMaskRes.moved, false);
    assert.equal(fullMaskRes.changedCells, 0);
    assert.equal(fullMaskRes.evaluatedCells, 0);
  });

  it('confirms pose drift against the lock reference while ignoring dimming and flat frames', () => {
    // Verify: hasConfirmedPoseChange compares against _lockRefLuma across quiet frames and respects exclusions.
    const gate = new SceneChangeGate(TEST_W, TEST_H);
    const base = createTexturedYuvFrame();
    gate.evaluate(base);
    gate.captureLockReference();
    assert.equal(gate.hasLockReference(), true);
    assert.equal(gate.hasConfirmedPoseChange(), false);

    // Uniform dimming updates _currLuma but must not report pose change.
    gate.evaluate(createTexturedYuvFrame({gain: 0.4, offset: 4}));
    assert.equal(gate.hasConfirmedPoseChange(), false);

    // Flat pitch-black frame must not report pose change.
    const black = new Uint8Array((TEST_W * TEST_H * 3) / 2);
    black.fill(16, 0, TEST_W * TEST_H);
    black.fill(128, TEST_W * TEST_H);
    gate.evaluate(black);
    assert.equal(gate.hasConfirmedPoseChange(), false);

    // After two identical panned frames, frame-to-frame delta is quiet, yet lock reference drift remains true.
    const panned = createTexturedYuvFrame({shiftX: 28, shiftY: 14});
    gate.evaluate(panned);
    const settled = gate.evaluate(panned);
    assert.equal(settled.moved, false);
    assert.equal(gate.hasConfirmedPoseChange(), true);
    assert.equal(gate.hasConfirmedPoseChange([[0, 0, 1, 1]]), false);

    // Re-capturing lock reference clears pose drift.
    gate.captureLockReference();
    assert.equal(gate.hasConfirmedPoseChange(), false);
  });
});
