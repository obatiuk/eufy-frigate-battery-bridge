// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Notifier contract and stub-free abstract base class validated once at construction time.
 */
'use strict';

/** @typedef {import("../../domain/camera").Camera} Camera */

/**
 * Required methods implemented by every Notifier adapter.
 */
const REQUIRED_NOTIFIER_METHODS = Object.freeze(['isEnabled', 'notify']);

/**
 * @typedef {{
 *   isEnabled: () => boolean,
 *   notify: (cam: Camera, extra?: Record<string, unknown>) => Promise<boolean>,
 * }} NotifierPort
 */

/**
 * Stub-free abstract base class for outbound event notification adapters.
 * Defines zero throwing prototype stubs so TypeScript `@implements` checks catch missing methods
 * statically, and validates required methods once during construction.
 */
class Notifier {
  constructor() {
    if (new.target === Notifier) {
      throw new TypeError('Notifier is abstract and cannot be instantiated directly');
    }
    for (const methodName of REQUIRED_NOTIFIER_METHODS) {
      if (typeof Reflect.get(this, methodName) !== 'function') {
        throw new TypeError(new.target.name + ' missing required notifier method: ' + methodName);
      }
    }
  }
}

module.exports = {
  REQUIRED_NOTIFIER_METHODS,
  Notifier,
};
