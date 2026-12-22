// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for configuration constants, frozen enums, palettes, and clampNum (src/infra/config/constants.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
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
  ALLOWED_TOP_KEYS,
  ALLOWED_CAMERA_KEYS,
  ALLOWED_MASK_TRACKING_KEYS,
  ALLOWED_PRIVACY_MASK_KEYS,
  MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS,
  MASK_COVERS,
  MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES,
  MASK_DEBUG_OVERLAYS,
  MASK_DEBUG_COLORS,
  MASK_REGION_TARGET,
  MASK_BOX_COORDINATE_COUNT,
  DEFAULT_MASK_FALLBACK_DETECTOR,
  DEFAULT_MASK_COVER,
  DEFAULT_MASK_FRIGATE_MODE,
  DEFAULT_MASK_SEARCH_SCOPE,
  DEFAULT_MASK_DEBUG_OVERLAY,
  DEFAULT_MASK_DEBUG_COLOR,
  MIN_MASK_DETECTOR_TIMEOUT_MS,
  MAX_MASK_DETECTOR_TIMEOUT_MS,
  DEFAULT_MASK_DETECTOR_TIMEOUT_MS,
  MIN_MASK_PROBE_INTERVAL_SECS,
  MAX_MASK_PROBE_INTERVAL_SECS,
  DEFAULT_MASK_PROBE_INTERVAL_SECS,
  MIN_MASK_SETTLE_SECS,
  MAX_MASK_SETTLE_SECS,
  DEFAULT_MASK_SETTLE_SECS,
  MIN_MASK_MISS_THRESHOLD,
  MAX_MASK_MISS_THRESHOLD,
  DEFAULT_MASK_MISS_THRESHOLD,
  MIN_MASK_WORKER_IDLE_UNLOAD_SECS,
  MAX_MASK_WORKER_IDLE_UNLOAD_SECS,
  DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS,
  MIN_MASK_CONFIDENCE,
  MAX_MASK_CONFIDENCE,
  DEFAULT_MASK_MIN_CONFIDENCE,
  MIN_MASK_MAX_INSTANCES,
  MAX_MASK_MAX_INSTANCES,
  DEFAULT_MASK_MAX_INSTANCES,
  MIN_MASK_PADDING,
  MAX_MASK_PADDING,
  DEFAULT_MASK_PADDING,
  MIN_MASK_FRIGATE_BOTTOM_PAD,
  MAX_MASK_FRIGATE_BOTTOM_PAD,
  DEFAULT_MASK_FRIGATE_BOTTOM_PAD,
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
} = require('../../../../src/infra/config/constants');

describe('Configuration Constants & Numeric Clamping (src/infra/config/constants.js)', () => {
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
    assert.equal(clampNum(undefined, 5, 60, 15), 15);
    assert.equal(clampNum('   ', 5, 60, 15), 15);
    assert.equal(clampNum('abc', 5, 60, 15), 15);
    assert.equal(clampNum(NaN, 5, 60, 15), 15);
    assert.equal(clampNum(Infinity, 5, 60, 15), 15);
    assert.equal(clampNum(-Infinity, 5, 60, 15), 15);
    assert.equal(clampNum('Infinity', 5, 60, 15), 15);
    assert.equal(clampNum(15, 60, 5, 10), 5);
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

  it('freezes mask_tracking and privacy_masks enums, schema sets, and numeric defaults/bounds', () => {
    // Verify: constants.js exports frozen Layer 1 and Layer 2 privacy-mask enums, schema key sets, and bounds.
    assert.equal(ALLOWED_TOP_KEYS.has('mask_tracking'), true);
    assert.equal(ALLOWED_TOP_KEYS.has('ptz'), true);
    assert.equal(ALLOWED_TOP_KEYS.has('privacy_masks'), false);
    assert.equal(ALLOWED_CAMERA_KEYS.has('mask_tracking'), true);
    assert.equal(ALLOWED_CAMERA_KEYS.has('privacy_masks'), true);
    assert.equal(ALLOWED_CAMERA_KEYS.has('ptz'), true);

    assert.deepEqual([...ALLOWED_MASK_TRACKING_KEYS].sort(), [
      'debug_color',
      'debug_overlay',
      'detector',
      'enabled',
      'fallback_detector',
      'ir_confidence_boost',
      'ir_mode',
      'miss_threshold',
      'probe_interval_secs',
      'settle_secs',
      'worker_idle_unload_secs',
    ]);
    assert.deepEqual([...ALLOWED_PRIVACY_MASK_KEYS].sort(), [
      'approx_box',
      'cover',
      'detector',
      'frigate_bottom_pad',
      'frigate_mask',
      'id',
      'max_area_ratio_drift',
      'max_aspect_ratio_drift',
      'max_instances',
      'min_confidence',
      'padding',
      'polygon',
      'search_scope',
      'target',
    ]);

    assert.equal(Object.isFrozen(MASK_DETECTORS), true);
    assert.deepEqual(MASK_DETECTORS, {
      STATIC: 'static',
      SCENE_SHIFT: 'scene_shift',
      ONNX: 'onnx',
      HYBRID: 'hybrid',
      HTTP: 'http',
    });
    assert.equal(Object.isFrozen(MASK_FALLBACK_DETECTORS), true);
    assert.deepEqual(MASK_FALLBACK_DETECTORS, {
      NONE: 'none',
      ONNX: 'onnx',
      SCENE_SHIFT: 'scene_shift',
    });
    assert.equal(Object.isFrozen(MASK_COVERS), true);
    assert.deepEqual(MASK_COVERS, {NONE: 'none', BLACK: 'black', FROST: 'frost', PIXELATE: 'pixelate'});
    assert.equal(Object.isFrozen(MASK_FRIGATE_MODES), true);
    assert.deepEqual(MASK_FRIGATE_MODES, {NONE: 'none', MOTION: 'motion', OBJECTS: 'objects', BOTH: 'both'});
    assert.equal(Object.isFrozen(MASK_SEARCH_SCOPES), true);
    assert.deepEqual(MASK_SEARCH_SCOPES, {FULL_FRAME: 'full_frame', HINT_REGION: 'hint_region'});
    assert.equal(Object.isFrozen(MASK_DEBUG_OVERLAYS), true);
    assert.deepEqual(MASK_DEBUG_OVERLAYS, {OFF: 'off', OUTLINE: 'outline', GRID: 'grid', FULL: 'full'});
    assert.equal(Object.isFrozen(MASK_DEBUG_COLORS), true);
    assert.deepEqual(MASK_DEBUG_COLORS, {YELLOW: 'yellow', MAGENTA: 'magenta', CYAN: 'cyan'});

    assert.equal(MASK_REGION_TARGET, 'region');
    assert.equal(MASK_BOX_COORDINATE_COUNT, 4);
    assert.equal(DEFAULT_MASK_FALLBACK_DETECTOR, 'none');
    assert.equal(DEFAULT_MASK_COVER, 'frost');
    assert.equal(DEFAULT_MASK_FRIGATE_MODE, 'none');
    assert.equal(DEFAULT_MASK_SEARCH_SCOPE, 'full_frame');
    assert.equal(DEFAULT_MASK_DEBUG_OVERLAY, 'off');
    assert.equal(DEFAULT_MASK_DEBUG_COLOR, 'yellow');
    assert.equal(MIN_MASK_DETECTOR_TIMEOUT_MS, 100);
    assert.equal(MAX_MASK_DETECTOR_TIMEOUT_MS, 60000);
    assert.equal(DEFAULT_MASK_DETECTOR_TIMEOUT_MS, 5000);

    assert.equal(MIN_MASK_PROBE_INTERVAL_SECS, 1);
    assert.equal(MAX_MASK_PROBE_INTERVAL_SECS, 3600);
    assert.equal(DEFAULT_MASK_PROBE_INTERVAL_SECS, 5);
    assert.equal(MIN_MASK_SETTLE_SECS, 0.5);
    assert.equal(MAX_MASK_SETTLE_SECS, 60);
    assert.equal(DEFAULT_MASK_SETTLE_SECS, 2);
    assert.equal(MIN_MASK_MISS_THRESHOLD, 1);
    assert.equal(MAX_MASK_MISS_THRESHOLD, 20);
    assert.equal(DEFAULT_MASK_MISS_THRESHOLD, 3);
    assert.equal(MIN_MASK_WORKER_IDLE_UNLOAD_SECS, 0);
    assert.equal(MAX_MASK_WORKER_IDLE_UNLOAD_SECS, 86400);
    assert.equal(DEFAULT_MASK_WORKER_IDLE_UNLOAD_SECS, 300);
    assert.equal(MIN_MASK_CONFIDENCE, 0.05);
    assert.equal(MAX_MASK_CONFIDENCE, 1);
    assert.equal(DEFAULT_MASK_MIN_CONFIDENCE, 0.4);
    assert.equal(MIN_MASK_MAX_INSTANCES, 0);
    assert.equal(MAX_MASK_MAX_INSTANCES, 20);
    assert.equal(DEFAULT_MASK_MAX_INSTANCES, 1);
    assert.equal(MIN_MASK_PADDING, 0);
    assert.equal(MAX_MASK_PADDING, 0.5);
    assert.equal(DEFAULT_MASK_PADDING, 0.04);
    assert.equal(MIN_MASK_FRIGATE_BOTTOM_PAD, 0);
    assert.equal(MAX_MASK_FRIGATE_BOTTOM_PAD, 0.5);
    assert.equal(DEFAULT_MASK_FRIGATE_BOTTOM_PAD, 0);
  });
});
