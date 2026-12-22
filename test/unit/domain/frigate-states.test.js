// Verify: Frigate domain leaf exports frozen FRIGATE_CAMERA_STATES literals identical to adapters/frigate re-exports.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate camera activity state enum in src/domain/frigate-states.js.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const frigateStates = require('../../../src/domain/frigate-states');
const frigateAdapter = require('../../../src/adapters/frigate');
const frigateClient = require('../../../src/adapters/frigate/client');

describe('Frigate camera activity states domain enum (src/domain/frigate-states.js)', () => {
  it('freezes FRIGATE_CAMERA_STATES with exact idle, active, and unknown literal values', () => {
    // Verify: FRIGATE_CAMERA_STATES is frozen and preserves exact literal activity state strings.
    assert.equal(Object.isFrozen(frigateStates.FRIGATE_CAMERA_STATES), true);
    assert.deepEqual(frigateStates.FRIGATE_CAMERA_STATES, {
      IDLE: 'idle',
      ACTIVE: 'active',
      UNKNOWN: 'unknown',
    });
  });

  it('preserves strict object identity with adapters/frigate and adapters/frigate/client re-exports', () => {
    // Verify: adapters/frigate and adapters/frigate/client re-export the exact same frozen domain enum object.
    assert.equal(frigateAdapter.FRIGATE_CAMERA_STATES, frigateStates.FRIGATE_CAMERA_STATES);
    assert.equal(frigateClient.FRIGATE_CAMERA_STATES, frigateStates.FRIGATE_CAMERA_STATES);
  });
});
