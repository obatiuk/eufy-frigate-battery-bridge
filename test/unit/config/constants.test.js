// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for configuration constants, frozen enums, palettes, and clampNum (src/config/constants.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  CAMERA_MODES,
  CARD_THEMES,
  COLOR_WHITE,
  COLOR_RED,
  COLOR_GREY,
  COLOR_GREEN,
  COLOR_BLUE,
  COLOR_YELLOW,
  COLOR_PURPLE,
  EVENT_PRIORITIES,
  ALLOWED_TELEMETRY_KEYS,
  AUDIO_CHUNK,
  SILENCE,
  clampNum,
} = require('../../../src/config/constants');

describe('Configuration Constants & Numeric Clamping (src/config/constants.js)', () => {
  it('provides frozen enums and clampNum in constants.js', () => {
    // Verify constants.js freezes mode/theme enums and clamps numeric inputs with fallbacks.
    assert.equal(Object.isFrozen(CAMERA_MODES), true);
    assert.equal(Object.isFrozen(CARD_THEMES), true);
    assert.equal(clampNum(200, 5, 60, 15), 60);
    assert.equal(clampNum('', 5, 60, 15), 15);
  });

  it('freezes semantic color tuples, priority tables, telemetry keys, and PCM silence buffer', () => {
    // Verify: constants.js freezes RGB tuples, event priorities, telemetry keys, and pre-zeroed PCM silence.
    for (const rgb of [COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_GREEN, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE]) {
      assert.equal(Object.isFrozen(rgb), true);
      assert.equal(rgb.length, 3);
    }
    assert.equal(Object.isFrozen(EVENT_PRIORITIES), true);
    assert.equal(ALLOWED_TELEMETRY_KEYS.has('battery'), true);
    assert.equal(SILENCE.length, AUDIO_CHUNK);
    assert.equal(
      SILENCE.every((b) => b === 0),
      true
    );
    assert.equal(clampNum(1, 5, 60, 15), 5);
    assert.equal(clampNum(null, 5, 60, 15), 15);
    assert.equal(clampNum(true, 5, 60, 15), 15);
  });
});
