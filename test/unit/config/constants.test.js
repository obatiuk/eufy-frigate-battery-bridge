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
  TRACE_MODES,
  TRACE_REDACT_MODES,
  DEFAULT_TRACE_MAX_MB,
  MIN_TRACE_MAX_MB,
  MAX_TRACE_MAX_MB,
  DEFAULT_TRACE_KEEP_RUNS,
  MIN_TRACE_KEEP_RUNS,
  MAX_TRACE_KEEP_RUNS,
  TRACE_SEGMENT_COUNT,
  MIN_TELEMETRY_POLL_SECS,
  MAX_TELEMETRY_POLL_SECS,
  DEFAULT_TELEMETRY_POLL_SECS,
  MIN_VIEW_COOLDOWN_SECS,
  MAX_VIEW_COOLDOWN_SECS,
  DEFAULT_VIEW_COOLDOWN_SECS,
  MIN_BACKFILL_DELAY_SECS,
  MAX_BACKFILL_DELAY_SECS,
  DEFAULT_BACKFILL_DELAY_SECS,
  MIN_SNAP_CAPTURE_DELAY_SECS,
  MAX_SNAP_CAPTURE_DELAY_SECS,
  DEFAULT_SNAP_CAPTURE_DELAY_SECS,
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

  it('freezes BRIDGE_TRACE_* mode enums and segment bounds', () => {
    // Verify: constants.js exports frozen TRACE_MODES, TRACE_REDACT_MODES, and numeric trace segment bounds.
    assert.equal(Object.isFrozen(TRACE_MODES), true);
    assert.deepEqual(TRACE_MODES, {ADAPTIVE: 'adaptive', FULL: 'full'});
    assert.equal(Object.isFrozen(TRACE_REDACT_MODES), true);
    assert.deepEqual(TRACE_REDACT_MODES, {DEFAULT: 'default', STRICT: 'strict'});
    assert.equal(DEFAULT_TRACE_MAX_MB, 64);
    assert.equal(MIN_TRACE_MAX_MB, 4);
    assert.equal(MAX_TRACE_MAX_MB, 2048);
    assert.equal(DEFAULT_TRACE_KEEP_RUNS, 5);
    assert.equal(MIN_TRACE_KEEP_RUNS, 1);
    assert.equal(MAX_TRACE_KEEP_RUNS, 100);
    assert.equal(TRACE_SEGMENT_COUNT, 4);
  });

  it('exports dedicated default and clamp bound constants for global timer options', () => {
    // Verify: global timer options each have dedicated min, max, and default constants in constants.js.
    assert.equal(MIN_TELEMETRY_POLL_SECS, 0);
    assert.equal(MAX_TELEMETRY_POLL_SECS, 86400);
    assert.equal(DEFAULT_TELEMETRY_POLL_SECS, 300);
    assert.equal(MIN_VIEW_COOLDOWN_SECS, 0);
    assert.equal(MAX_VIEW_COOLDOWN_SECS, 3600);
    assert.equal(DEFAULT_VIEW_COOLDOWN_SECS, 5);
    assert.equal(MIN_BACKFILL_DELAY_SECS, 2);
    assert.equal(MAX_BACKFILL_DELAY_SECS, 120);
    assert.equal(DEFAULT_BACKFILL_DELAY_SECS, 2);
    assert.equal(MIN_SNAP_CAPTURE_DELAY_SECS, 0);
    assert.equal(MAX_SNAP_CAPTURE_DELAY_SECS, 60);
    assert.equal(DEFAULT_SNAP_CAPTURE_DELAY_SECS, 3);
  });
});
