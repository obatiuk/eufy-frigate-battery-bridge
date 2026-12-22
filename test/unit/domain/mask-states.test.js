// Verify: Privacy-mask domain leaf exports frozen tracker states, box statuses, and 48x27 scene grid constants.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for privacy-mask finite-state enums, box lifecycle statuses, and scene-change grid
 * dimensions in src/domain/mask-states.js.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const maskStates = require('../../../src/domain/mask-states');
const sceneChangeGate = require('../../../src/detection/scene-change-gate');
const tracker = require('../../../src/detection/tracker');

describe('privacy-mask domain enums and scene grid dimensions', () => {
  it('freezes MASK_TRACKER_STATES and MASK_BOX_STATUSES with exact literal values', () => {
    // Verify: both privacy-mask enums are frozen and preserve exact literal state and status strings.
    assert.equal(Object.isFrozen(maskStates.MASK_TRACKER_STATES), true);
    assert.deepEqual(maskStates.MASK_TRACKER_STATES, {
      STABLE: 'stable',
      MOVING: 'moving',
      SETTLING: 'settling',
      PROBING: 'probing',
    });

    assert.equal(Object.isFrozen(maskStates.MASK_BOX_STATUSES), true);
    assert.deepEqual(maskStates.MASK_BOX_STATUSES, {
      UNINITIALIZED: 'uninitialized',
      PROVISIONAL: 'provisional',
      LOCKED: 'locked',
      GRACE: 'grace',
      CLEARED: 'cleared',
    });
  });

  it('exports 48x27 scene-change grid dimensions with 1296 cells', () => {
    // Verify: scene grid width, height, and total cell count match the 48x27 specification.
    assert.equal(maskStates.SCENE_GRID_W, 48);
    assert.equal(maskStates.SCENE_GRID_H, 27);
    assert.equal(maskStates.SCENE_GRID_CELLS, 1296);
  });

  it('preserves re-exported enum identity and grid constants on tracker and scene-change-gate', () => {
    // Verify: tracker.js and scene-change-gate.js re-export the exact same frozen enum objects and grid sizes.
    assert.equal(tracker.MASK_TRACKER_STATES, maskStates.MASK_TRACKER_STATES);
    assert.equal(tracker.MASK_BOX_STATUSES, maskStates.MASK_BOX_STATUSES);
    assert.equal(sceneChangeGate.SCENE_GRID_W, maskStates.SCENE_GRID_W);
    assert.equal(sceneChangeGate.SCENE_GRID_H, maskStates.SCENE_GRID_H);
    assert.equal(sceneChangeGate.SCENE_GRID_CELLS, maskStates.SCENE_GRID_CELLS);
    assert.equal(tracker.SCENE_GRID_W, maskStates.SCENE_GRID_W);
    assert.equal(tracker.SCENE_GRID_H, maskStates.SCENE_GRID_H);
    assert.equal(tracker.SCENE_GRID_CELLS, maskStates.SCENE_GRID_CELLS);
  });
});
