// Verify: immutable PtzConfig defaults, clamping, inheritance, validation, and direct-RTSP warnings in
// src/infra/config/ptz-config.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for PtzConfig resolution, validation, and ignored-option warnings (src/infra/config/ptz-config.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {log} = require('../../../../src/infra/logger');
const {
  PTZ_ENABLED_AUTO,
  ALLOWED_PTZ_KEYS,
  MIN_PTZ_STEP_MS,
  MAX_PTZ_STEP_MS,
  DEFAULT_PTZ_STEP_MS,
  MIN_PTZ_MAX_STEPS,
  MAX_PTZ_MAX_STEPS,
  DEFAULT_PTZ_MAX_STEPS,
  MIN_PTZ_PRESETS,
  MAX_PTZ_PRESETS,
  DEFAULT_PTZ_PRESETS,
  MIN_PTZ_HOME_PRESET,
  MAX_PTZ_HOME_PRESET,
  DEFAULT_PTZ_HOME_PRESET,
  DEFAULT_PTZ_EXPOSE_CALIBRATE,
  DEFAULT_PTZ_CONFIG,
  DISABLED_DIRECT_PTZ_CONFIG,
  validatePtzOption,
  resolveRootPtzConfig,
  resolvePtzConfig,
  warnIgnoredPtzOptions,
  warnIgnoredTopPtzOption,
} = require('../../../../src/infra/config/ptz-config');

describe('PTZ Configuration Resolution & Validation (src/infra/config/ptz-config.js)', () => {
  it('Verify: exports frozen PTZ schema keys, bounds, and default value objects', () => {
    assert.equal(PTZ_ENABLED_AUTO, 'auto');
    assert.equal(Object.isFrozen(ALLOWED_PTZ_KEYS), true);
    assert.deepEqual([...ALLOWED_PTZ_KEYS].sort(), [
      'enabled',
      'expose_calibrate',
      'home_preset',
      'max_steps',
      'presets',
      'step_ms',
    ]);
    assert.equal(MIN_PTZ_STEP_MS, 250);
    assert.equal(MAX_PTZ_STEP_MS, 5000);
    assert.equal(DEFAULT_PTZ_STEP_MS, 700);
    assert.equal(MIN_PTZ_MAX_STEPS, 1);
    assert.equal(MAX_PTZ_MAX_STEPS, 60);
    assert.equal(DEFAULT_PTZ_MAX_STEPS, 15);
    assert.equal(MIN_PTZ_PRESETS, 1);
    assert.equal(MAX_PTZ_PRESETS, 8);
    assert.equal(DEFAULT_PTZ_PRESETS, 4);
    assert.equal(MIN_PTZ_HOME_PRESET, 1);
    assert.equal(MAX_PTZ_HOME_PRESET, 8);
    assert.equal(DEFAULT_PTZ_HOME_PRESET, null);
    assert.equal(DEFAULT_PTZ_EXPOSE_CALIBRATE, false);

    assert.equal(Object.isFrozen(DEFAULT_PTZ_CONFIG), true);
    assert.deepEqual(DEFAULT_PTZ_CONFIG, {
      enabled: 'auto',
      stepMs: 700,
      maxSteps: 15,
      presets: 4,
      homePreset: null,
      exposeCalibrate: false,
    });
    assert.equal(Object.isFrozen(DISABLED_DIRECT_PTZ_CONFIG), true);
    assert.deepEqual(DISABLED_DIRECT_PTZ_CONFIG, {
      enabled: false,
      stepMs: 700,
      maxSteps: 15,
      presets: 4,
      homePreset: null,
      exposeCalibrate: false,
    });
  });

  it('Verify: resolves root and per-camera PtzConfig with inheritance, clamping, and direct-RTSP disablement', () => {
    assert.equal(resolveRootPtzConfig({}), DEFAULT_PTZ_CONFIG);
    assert.equal(resolveRootPtzConfig({ptz: {}}), DEFAULT_PTZ_CONFIG);

    const rootCustom = resolveRootPtzConfig({
      ptz: {
        enabled: true,
        step_ms: 900,
        max_steps: 20,
        presets: 6,
        home_preset: 2,
        expose_calibrate: true,
      },
    });
    assert.equal(Object.isFrozen(rootCustom), true);
    assert.deepEqual(rootCustom, {
      enabled: true,
      stepMs: 900,
      maxSteps: 20,
      presets: 6,
      homePreset: 2,
      exposeCalibrate: true,
    });

    // Per-camera inherits from resolved root ptz or raw root ptz and allows clearing home_preset to null.
    const inherited = resolvePtzConfig({serial: 'SN0000000501'}, {ptz: rootCustom});
    assert.deepEqual(inherited, rootCustom);

    const overridden = resolvePtzConfig(
      {
        serial: 'SN0000000502',
        ptz: {
          enabled: false,
          step_ms: 100,
          max_steps: 999,
          presets: 0,
          home_preset: null,
          expose_calibrate: false,
        },
      },
      {ptz: rootCustom}
    );
    assert.equal(Object.isFrozen(overridden), true);
    assert.deepEqual(overridden, {
      enabled: false,
      stepMs: 250,
      maxSteps: 60,
      presets: 1,
      homePreset: null,
      exposeCalibrate: false,
    });

    // Direct rtsp_url camera without explicit serial always resolves DISABLED_DIRECT_PTZ_CONFIG.
    const directPtz = resolvePtzConfig(
      {
        name: 'nursery',
        rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
        ptz: {enabled: true, step_ms: 1200},
      },
      {ptz: rootCustom}
    );
    assert.equal(directPtz, DISABLED_DIRECT_PTZ_CONFIG);

    // Verify: hybrid rtsp_url + explicit serial camera resolves PTZ config normally instead of disabling it.
    const hybridPtz = resolvePtzConfig(
      {
        name: 'nursery_hybrid',
        serial: 'T8352P0000000001',
        rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
        ptz: {enabled: true, step_ms: 900},
      },
      {ptz: rootCustom}
    );
    assert.equal(hybridPtz.enabled, true);
    assert.equal(hybridPtz.stepMs, 900);
    assert.equal(hybridPtz.presets, 6);
  });

  it('Verify: validatePtzOption collects unknown keys, invalid types, and out-of-range bounds in one pass', () => {
    /** @type {string[]} */
    const okErrors = [];
    validatePtzOption(undefined, '', okErrors);
    validatePtzOption(
      {
        enabled: 'auto',
        step_ms: 250,
        max_steps: 60,
        presets: 8,
        home_preset: null,
        expose_calibrate: true,
      },
      '',
      okErrors
    );
    assert.deepEqual(okErrors, []);

    /** @type {string[]} */
    const badMappingErrors = [];
    validatePtzOption('yes', 'cameras[0] ', badMappingErrors);
    assert.deepEqual(badMappingErrors, ['cameras[0] "ptz" must be a mapping']);

    /** @type {string[]} */
    const fieldErrors = [];
    validatePtzOption(
      {
        enabled: 'yes',
        step_ms: 200,
        max_steps: 0,
        presets: 9,
        home_preset: 0,
        expose_calibrate: 'true',
        extra_key: 1,
      },
      'cameras[1] ',
      fieldErrors
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.enabled"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.step_ms"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.max_steps"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.presets"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.home_preset"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('"ptz.expose_calibrate"')),
      true
    );
    assert.equal(
      fieldErrors.some((e) => e.includes('unknown ptz key "cameras[1] ptz.extra_key"')),
      true
    );
  });

  it('Verify: emits startup warnings when ptz is set on a direct rtsp_url camera or all-direct topology', () => {
    /** @type {Array<{ scope: string, msg: string }>} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => warns.push({scope: String(scope), msg: args.join(' ')});
    try {
      warnIgnoredPtzOptions({name: 'eufy_cam', ptz: {enabled: true}}, {rtspDirect: false, scope: 'eufy_cam'});
      warnIgnoredPtzOptions({name: 'direct_cam'}, {rtspDirect: true, scope: 'direct_cam'});
      assert.equal(warns.length, 0);

      warnIgnoredPtzOptions({name: 'direct_cam', ptz: {enabled: true}}, {rtspDirect: true, scope: 'direct_cam'});
      assert.equal(warns.length, 1);
      assert.equal(warns[0].scope, 'direct_cam');
      assert.equal(warns[0].msg.includes('ptz') && warns[0].msg.includes('rtsp_url'), true);

      // Hybrid direct rtsp_url + explicit serial camera does not warn on ptz
      warnIgnoredPtzOptions(
        {name: 'hybrid_cam', serial: 'T8352P0000000001', ptz: {enabled: true}},
        {rtspDirect: true, scope: 'hybrid_cam'}
      );
      assert.equal(warns.length, 1);

      warnIgnoredTopPtzOption({ptz: {step_ms: 800}}, false);
      assert.equal(warns.length, 1);
      warnIgnoredTopPtzOption({ptz: {step_ms: 800}}, true);
      assert.equal(warns.length, 2);
      assert.equal(warns[1].scope, 'bridge');
      assert.equal(warns[1].msg.includes('ptz') && warns[1].msg.includes('rtsp_url'), true);
    } finally {
      log.warn = origWarn;
    }
  });
});
