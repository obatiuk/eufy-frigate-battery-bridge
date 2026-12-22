// Verify: Privacy-mask locator backend contract validation in src/detection/locators/contract.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for privacy-mask locator backend contract validation (src/detection/locators/contract.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {assertMaskLocatorBackend} = require('../../../../src/detection/locators/contract');

describe('Mask Locator Backend Contract (src/detection/locators/contract.js)', () => {
  it('accepts valid backends with required locate() and optional lifecycle hooks', () => {
    // Verify: assertMaskLocatorBackend returns the same backend instance for minimal, full, and class backends.
    const minimal = {
      name: 'custom_minimal',
      locate: async () => ({
        detector: 'custom_minimal',
        detections: [],
        durationMs: 0,
        ok: true,
      }),
    };
    assert.equal(assertMaskLocatorBackend(minimal), minimal);

    const full = {
      name: 'custom_full',
      locate: async () => ({
        detector: 'custom_full',
        detections: [],
        durationMs: 1,
        ok: true,
      }),
      prewarm: () => {},
      reset: () => {},
      rebaseReference: () => {},
    };
    assert.equal(assertMaskLocatorBackend(full), full);

    class ClassBackend {
      constructor() {
        this.name = 'custom_class';
      }

      async locate() {
        return {
          detector: 'custom_class',
          detections: [],
          durationMs: 2,
          ok: true,
        };
      }
    }
    const instance = new ClassBackend();
    assert.equal(assertMaskLocatorBackend(instance), instance);
  });

  it('rejects null, missing, empty, or non-string backend names with TypeError', () => {
    // Verify: assertMaskLocatorBackend rejects invalid backend values and missing/empty/non-string names.
    const invalidBackends = [
      null,
      undefined,
      {},
      {name: '', locate: async () => ({detector: '', detections: [], durationMs: 0, ok: true})},
      {name: 42, locate: async () => ({detector: '42', detections: [], durationMs: 0, ok: true})},
      {name: null, locate: async () => ({detector: 'null', detections: [], durationMs: 0, ok: true})},
    ];
    for (const candidate of invalidBackends) {
      assert.throws(() => assertMaskLocatorBackend(/** @type {never} */ (candidate)), {
        name: 'TypeError',
        message: 'Mask locator backend missing non-empty name',
      });
    }
  });

  it('rejects missing or non-function locate() methods with TypeError naming the backend', () => {
    // Verify: assertMaskLocatorBackend rejects backends lacking a function locate() method.
    const invalidMethods = [
      {name: 'missing_locate'},
      {name: 'string_locate', locate: 'not-a-function'},
      {name: 'null_locate', locate: null},
      {name: 'object_locate', locate: {}},
    ];
    for (const candidate of invalidMethods) {
      assert.throws(() => assertMaskLocatorBackend(/** @type {never} */ (candidate)), {
        name: 'TypeError',
        message: 'Mask locator backend "' + candidate.name + '" missing required method: locate',
      });
    }
  });
});
