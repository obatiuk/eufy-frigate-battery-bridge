// Verify: Notifier abstract contract assertions and validation in src/adapters/notifier/contract.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests and reusable contract assertion suite for Notifier (src/adapters/notifier/contract.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {REQUIRED_NOTIFIER_METHODS, Notifier} = require('../../../../src/adapters/notifier/contract');

/**
 * Reusable contract test helper asserting that an adapter returned by `createNotifier()` satisfies
 * the stub-free Notifier base class and required method contract.
 *
 * @param {() => Notifier & {isEnabled: () => boolean}} createNotifier - Factory returning a Notifier instance.
 * @returns {Notifier}
 */
function assertNotifierContract(createNotifier) {
  const notifier = createNotifier();
  assert.ok(notifier instanceof Notifier, 'Adapter must extend Notifier');
  for (const methodName of REQUIRED_NOTIFIER_METHODS) {
    assert.equal(
      typeof Reflect.get(notifier, methodName),
      'function',
      'Missing required notifier method ' + methodName
    );
    assert.equal(
      Object.hasOwn(Notifier.prototype, methodName),
      false,
      'Notifier.prototype must not define stub method ' + methodName
    );
  }
  assert.equal(typeof notifier.isEnabled(), 'boolean', 'isEnabled() must return a boolean');
  return notifier;
}

if (require.main === module) {
  describe('Notifier Contract (src/adapters/notifier/contract.js)', () => {
    it('Verify: exports frozen REQUIRED_NOTIFIER_METHODS and stub-free abstract Notifier', () => {
      assert.equal(Object.isFrozen(REQUIRED_NOTIFIER_METHODS), true);
      assert.deepEqual(REQUIRED_NOTIFIER_METHODS, ['isEnabled', 'notify']);
      assert.deepEqual(Object.getOwnPropertyNames(Notifier.prototype), ['constructor']);
      assert.throws(() => new Notifier(), TypeError);
    });

    it('Verify: rejects subclasses missing isEnabled or notify and accepts complete subclasses', () => {
      class MissingIsEnabled extends Notifier {
        async notify() {
          return true;
        }
      }
      class MissingNotify extends Notifier {
        isEnabled() {
          return true;
        }
      }
      class ValidNotifier extends Notifier {
        isEnabled() {
          return true;
        }
        async notify() {
          return true;
        }
      }

      assert.throws(() => new MissingIsEnabled(), TypeError);
      assert.throws(() => new MissingNotify(), TypeError);
      assertNotifierContract(() => new ValidNotifier());
    });
  });
}

module.exports = {
  assertNotifierContract,
};
