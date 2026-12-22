// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation 48x27 mask-excluded scene-change gate operating directly on raw YUV420p luma
 * planes to distinguish structural camera pans from masked TV flicker, dark-IR dimming, and flat frames.
 */
'use strict';

const {W, H} = require('../infra/config');
const {SCENE_GRID_W, SCENE_GRID_H, SCENE_GRID_CELLS} = require('../domain/mask-states');
const {HALF_DIVISOR} = require('./geometry');

/** @typedef {import('./locators/contract').NormalizedBox} NormalizedBox */

/**
 * @typedef {{
 *   initialized: boolean,
 *   moved: boolean,
 *   changedFraction: number,
 *   changedCells: number,
 *   evaluatedCells: number,
 * }} SceneGateEvaluation
 */

const GRID_SAMPLES_PER_AXIS = 4;
const MIN_SCENE_STD = 4;
const NORM_CELL_DELTA_THRESHOLD = 0.65;
const MIN_RAW_LUMA_DELTA = 8;
const SCENE_MOVE_FRACTION_THRESHOLD = 0.25;
const MIN_EVALUATED_CELLS = 16;

/** @type {ReadonlyArray<NormalizedBox>} */
const EMPTY_BOXES = Object.freeze([]);

/**
 * Computes mean and standard deviation over unmasked cells of `grid` without heap allocations.
 *
 * @param {Uint8Array} grid - 48x27 cell luma array.
 * @param {Uint8Array} excludedMask - 48x27 binary mask (`1` = excluded).
 * @param {{ mean: number, std: number, count: number }} out - Reusable output record.
 */
function computeUnmaskedGridStats(grid, excludedMask, out) {
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < SCENE_GRID_CELLS; i++) {
    if (excludedMask[i] !== 0) {
      continue;
    }
    const v = grid[i];
    sum += v;
    sumSq += v * v;
    count += 1;
  }
  if (count === 0) {
    out.mean = 0;
    out.std = 0;
    out.count = 0;
    return;
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  out.mean = mean;
  out.std = Math.sqrt(variance);
  out.count = count;
}

/**
 * Pre-allocated `48x27` mask-excluded scene-change gate operating directly on raw `YUV420p` luma planes
 * with zero per-frame heap allocations.
 */
class SceneChangeGate {
  /**
   * @param {number} [width=W] - Frame width in pixels.
   * @param {number} [height=H] - Frame height in pixels.
   */
  constructor(width = W, height = H) {
    /** @type {number} */
    this._width = width > 0 ? width : W;
    /** @type {number} */
    this._height = height > 0 ? height : H;
    /** @type {Uint8Array} */
    this._currLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._prevLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._lockRefLuma = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._excludedMask = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {Uint8Array} */
    this._changedTiles = new Uint8Array(SCENE_GRID_CELLS);
    /** @type {boolean} */
    this._hasBaseline = false;
    /** @type {boolean} */
    this._hasLockRef = false;
    /** @type {{ mean: number, std: number, count: number }} */
    this._statsCurr = {mean: 0, std: 0, count: 0};
    /** @type {{ mean: number, std: number, count: number }} */
    this._statsRef = {mean: 0, std: 0, count: 0};
    /** @type {SceneGateEvaluation} */
    this._evalResult = {
      initialized: false,
      moved: false,
      changedFraction: 0,
      changedCells: 0,
      evaluatedCells: 0,
    };
  }

  /**
   * Returns true when a locked reference grid has been captured for pose-change confirmation.
   *
   * @returns {boolean}
   */
  hasLockReference() {
    return this._hasLockRef;
  }

  /**
   * Returns true when the most recently sampled frame exhibits a confirmed structural scene pose change
   * compared to the locked reference grid (immune to uniform dark-IR dimming and pitch-black frames).
   *
   * @param {ReadonlyArray<NormalizedBox>} [excludeBoxes=EMPTY_BOXES] - Active masked rectangles to exclude.
   * @returns {boolean}
   */
  hasConfirmedPoseChange(excludeBoxes = EMPTY_BOXES) {
    if (!this._hasBaseline || !this._hasLockRef) {
      return false;
    }
    this._markExcludedCells(excludeBoxes);
    computeUnmaskedGridStats(this._currLuma, this._excludedMask, this._statsCurr);
    computeUnmaskedGridStats(this._lockRefLuma, this._excludedMask, this._statsRef);
    if (
      this._statsCurr.count < MIN_EVALUATED_CELLS ||
      this._statsCurr.std < MIN_SCENE_STD ||
      this._statsRef.std < MIN_SCENE_STD
    ) {
      return false;
    }
    const changed = this._countChangedCells(this._lockRefLuma, false);
    return changed / this._statsCurr.count >= SCENE_MOVE_FRACTION_THRESHOLD;
  }

  /**
   * Returns the pre-allocated `48x27` (`1296`-byte) changed-tile bitmap updated by `evaluate()`.
   *
   * @returns {Uint8Array}
   */
  getChangedTiles() {
    return this._changedTiles;
  }

  /**
   * Snapshots the latest sampled `48x27` luma grid as the locked background pose reference.
   */
  captureLockReference() {
    if (!this._hasBaseline) {
      return;
    }
    this._lockRefLuma.set(this._currLuma);
    this._hasLockRef = true;
  }

  /**
   * Samples a raw `YUV420p` frame into the pre-allocated `48x27` grid and evaluates unmasked camera motion
   * without allocating heap objects.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer (first `width * height` bytes are luma `Y`).
   * @param {ReadonlyArray<NormalizedBox>} [excludeBoxes=EMPTY_BOXES] - Active masked boxes excluded from diff.
   * @returns {SceneGateEvaluation}
   */
  evaluate(yuvFrame, excludeBoxes = EMPTY_BOXES) {
    const minBytes = this._width * this._height;
    if (!yuvFrame || yuvFrame.length < minBytes) {
      return Object.assign(this._evalResult, {
        initialized: this._hasBaseline,
        moved: false,
        changedFraction: 0,
        changedCells: 0,
        evaluatedCells: 0,
      });
    }

    this._sampleLumaGrid(yuvFrame);
    if (!this._hasBaseline) {
      this._prevLuma.set(this._currLuma);
      this._changedTiles.fill(0);
      this._hasBaseline = true;
      return Object.assign(this._evalResult, {
        initialized: true,
        moved: false,
        changedFraction: 0,
        changedCells: 0,
        evaluatedCells: SCENE_GRID_CELLS,
      });
    }

    this._markExcludedCells(excludeBoxes);
    computeUnmaskedGridStats(this._currLuma, this._excludedMask, this._statsCurr);
    computeUnmaskedGridStats(this._prevLuma, this._excludedMask, this._statsRef);
    const evaluatedCells = this._statsCurr.count;
    const changedCells =
      evaluatedCells >= MIN_EVALUATED_CELLS && this._statsCurr.std >= MIN_SCENE_STD
        ? this._countChangedCells(this._prevLuma, true)
        : 0;
    if (changedCells === 0) {
      this._changedTiles.fill(0);
    }
    const changedFraction = evaluatedCells > 0 ? changedCells / evaluatedCells : 0;
    this._prevLuma.set(this._currLuma);

    this._evalResult.initialized = true;
    this._evalResult.moved = changedFraction >= SCENE_MOVE_FRACTION_THRESHOLD;
    this._evalResult.changedFraction = changedFraction;
    this._evalResult.changedCells = changedCells;
    this._evalResult.evaluatedCells = evaluatedCells;
    return this._evalResult;
  }

  /**
   * Downsamples the `Y` luma plane into `this._currLuma` (`48x27`) using a fixed `4x4` point grid per cell.
   *
   * @param {Uint8Array} yuvFrame - Raw YUV420p buffer.
   */
  _sampleLumaGrid(yuvFrame) {
    const w = this._width;
    const h = this._height;
    let idx = 0;
    for (let gy = 0; gy < SCENE_GRID_H; gy++) {
      const y0 = Math.floor((gy * h) / SCENE_GRID_H);
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / SCENE_GRID_H));
      const cellH = y1 - y0;
      for (let gx = 0; gx < SCENE_GRID_W; gx++) {
        const x0 = Math.floor((gx * w) / SCENE_GRID_W);
        const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / SCENE_GRID_W));
        const cellW = x1 - x0;
        let sum = 0;
        let samples = 0;
        for (let sy = 0; sy < GRID_SAMPLES_PER_AXIS; sy++) {
          const py = y0 + Math.floor(((sy * HALF_DIVISOR + 1) * cellH) / (GRID_SAMPLES_PER_AXIS * HALF_DIVISOR));
          const rowOff = py * w;
          for (let sx = 0; sx < GRID_SAMPLES_PER_AXIS; sx++) {
            const px = x0 + Math.floor(((sx * HALF_DIVISOR + 1) * cellW) / (GRID_SAMPLES_PER_AXIS * HALF_DIVISOR));
            sum += yuvFrame[rowOff + px];
            samples += 1;
          }
        }
        this._currLuma[idx] = Math.round(sum / samples);
        idx += 1;
      }
    }
  }

  /**
   * Marks cells overlapping any active masked box in `this._excludedMask`.
   *
   * @param {ReadonlyArray<NormalizedBox>} excludeBoxes - Normalized boxes to exclude.
   */
  _markExcludedCells(excludeBoxes) {
    this._excludedMask.fill(0);
    for (let b = 0; b < excludeBoxes.length; b++) {
      const box = excludeBoxes[b];
      const gx0 = Math.max(0, Math.floor(box[0] * SCENE_GRID_W));
      const gy0 = Math.max(0, Math.floor(box[1] * SCENE_GRID_H));
      const gx1 = Math.min(SCENE_GRID_W, Math.ceil((box[0] + box[2]) * SCENE_GRID_W));
      const gy1 = Math.min(SCENE_GRID_H, Math.ceil((box[1] + box[3]) * SCENE_GRID_H));
      for (let gy = gy0; gy < gy1; gy++) {
        const row = gy * SCENE_GRID_W;
        for (let gx = gx0; gx < gx1; gx++) {
          this._excludedMask[row + gx] = 1;
        }
      }
    }
  }

  /**
   * Counts unmasked cells where gain/offset-normalized structure shifted beyond threshold compared to `refGrid`.
   *
   * @param {Uint8Array} refGrid - Reference `48x27` luma grid (`_prevLuma` or `_lockRefLuma`).
   * @param {boolean} writeTiles - Whether to record per-cell change flags into `this._changedTiles`.
   * @returns {number}
   */
  _countChangedCells(refGrid, writeTiles) {
    const meanCurr = this._statsCurr.mean;
    const scaleCurr = Math.max(this._statsCurr.std, MIN_SCENE_STD);
    const meanRef = this._statsRef.mean;
    const scaleRef = Math.max(this._statsRef.std, MIN_SCENE_STD);
    let changed = 0;

    for (let i = 0; i < SCENE_GRID_CELLS; i++) {
      if (this._excludedMask[i] !== 0) {
        if (writeTiles) {
          this._changedTiles[i] = 0;
        }
        continue;
      }
      const c = this._currLuma[i];
      const r = refGrid[i];
      const normDiff = Math.abs((c - meanCurr) / scaleCurr - (r - meanRef) / scaleRef);
      const rawDiff = Math.abs(c - r);
      const isChanged = normDiff >= NORM_CELL_DELTA_THRESHOLD && rawDiff >= MIN_RAW_LUMA_DELTA;
      if (isChanged) {
        changed += 1;
      }
      if (writeTiles) {
        this._changedTiles[i] = isChanged ? 1 : 0;
      }
    }
    return changed;
  }
}

module.exports = {
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
  computeUnmaskedGridStats,
  SceneChangeGate,
};
