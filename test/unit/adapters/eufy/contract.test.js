// Verify: EufyPlatform abstract contract assertions and error-code constants in src/adapters/eufy/contract.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests and reusable contract assertion suite for EufyPlatform (src/adapters/eufy/contract.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  EUFY_ERROR_CODES,
  CONNECTIVITY_STATES,
  CORE_PLATFORM_METHODS,
  STREAM_CONTROL_METHODS,
  RTSP_CONTROL_METHODS,
  RECORDING_SOURCE_METHODS,
  TELEMETRY_CONTROL_METHODS,
  PTZ_DIRECTIONS,
  PTZ_CONTROL_METHODS,
  EufyPlatform,
} = require('../../../../src/adapters/eufy/contract');

/** @typedef {import("../../../../src/adapters/eufy/contract").EufyPlatformCapabilities} EufyPlatformCapabilities */

/**
 * Builds a frozen capability record with all flags disabled unless overridden.
 *
 * @param {Partial<EufyPlatformCapabilities>} [overrides={}] - Capability flags to override.
 * @returns {EufyPlatformCapabilities}
 */
function makeCapabilities(overrides = {}) {
  return Object.freeze({
    supportsRtsp: false,
    supportsBackfillQuery: false,
    supportsSpotlightControl: false,
    supportsPowerModeSync: false,
    supportsStreamingQualitySync: false,
    supportsStationRecycle: false,
    supportsFaceRecognition: false,
    supportsVersionCheck: false,
    supportsPtzControl: false,
    ...overrides,
  });
}

/** @type {readonly (keyof EufyPlatformCapabilities)[]} */
const CAPABILITY_KEYS = Object.freeze([
  'supportsRtsp',
  'supportsBackfillQuery',
  'supportsSpotlightControl',
  'supportsPowerModeSync',
  'supportsStreamingQualitySync',
  'supportsStationRecycle',
  'supportsFaceRecognition',
  'supportsVersionCheck',
  'supportsPtzControl',
]);

/** @type {ReadonlyArray<Readonly<{flag: keyof EufyPlatformCapabilities, methods: readonly string[]}>>} */
const GATED_METHOD_SPECS = Object.freeze([
  Object.freeze({flag: 'supportsRtsp', methods: RTSP_CONTROL_METHODS}),
  Object.freeze({flag: 'supportsBackfillQuery', methods: RECORDING_SOURCE_METHODS}),
  Object.freeze({flag: 'supportsSpotlightControl', methods: Object.freeze(['setSpotlightEnabled'])}),
  Object.freeze({flag: 'supportsVersionCheck', methods: Object.freeze(['validateVersion'])}),
  Object.freeze({flag: 'supportsPtzControl', methods: PTZ_CONTROL_METHODS}),
]);

/**
 * Reusable contract test helper asserting that an adapter returned by `createPlatform()` satisfies
 * the stub-free EufyPlatform base class, capability freeze rules, and enabled role methods.
 *
 * @param {() => EufyPlatform} createPlatform - Factory returning an unstarted EufyPlatform instance.
 * @returns {EufyPlatform}
 */
function assertEufyPlatformContract(createPlatform) {
  const platform = createPlatform();
  assert.ok(platform instanceof EufyPlatform, 'Adapter must extend EufyPlatform');

  const caps = platform.getCapabilities();
  assert.equal(platform.capabilities, caps, 'getCapabilities() must return the declared capabilities object');
  assert.equal(Object.isFrozen(caps), true, 'capabilities must be frozen');
  for (const key of CAPABILITY_KEYS) {
    assert.equal(typeof caps[key], 'boolean', 'capability ' + key + ' must be a boolean');
  }

  for (const methodName of CORE_PLATFORM_METHODS) {
    assert.equal(
      typeof Reflect.get(platform, methodName),
      'function',
      'Missing core method ' + methodName + ' on EufyPlatform instance'
    );
    assert.equal(
      Object.hasOwn(EufyPlatform.prototype, methodName),
      false,
      'EufyPlatform.prototype must not define stub method ' + methodName
    );
  }

  for (const {flag, methods} of GATED_METHOD_SPECS) {
    for (const methodName of methods) {
      assert.equal(
        Object.hasOwn(EufyPlatform.prototype, methodName),
        false,
        'EufyPlatform.prototype must not define stub method ' + methodName
      );
      if (caps[flag]) {
        assert.equal(
          typeof Reflect.get(platform, methodName),
          'function',
          'Missing gated method ' + methodName + ' when ' + flag + '=true'
        );
      }
    }
  }

  return platform;
}

/**
 * Attaches no-op method implementations for every name in `methodNames` onto `target`.
 *
 * @param {object} target - Class prototype to populate for test subclasses.
 * @param {readonly string[]} methodNames - Method names to stub with no-ops.
 */
function installNoopMethods(target, methodNames) {
  for (const name of methodNames) {
    Reflect.set(target, name, () => false);
  }
}

/**
 * Creates a minimal EufyPlatform subclass implementing core methods plus any extra method names.
 *
 * @param {readonly string[]} [extraMethods=[]] - Additional method names to attach.
 * @param {readonly string[]} [omittedMethods=[]] - Core or extra method names to omit.
 * @returns {typeof EufyPlatform}
 */
function createTestPlatformClass(extraMethods = [], omittedMethods = []) {
  const omitted = new Set(omittedMethods);
  class TestPlatform extends EufyPlatform {
    /** @param {EufyPlatformCapabilities} caps */
    constructor(caps) {
      super(caps);
    }
  }
  const toInstall = [...CORE_PLATFORM_METHODS, ...extraMethods].filter((name) => !omitted.has(name));
  installNoopMethods(TestPlatform.prototype, toInstall);
  return TestPlatform;
}

if (require.main === module) {
  describe('EufyPlatform Contract (src/adapters/eufy/contract.js)', () => {
    it('Verify: exports frozen error codes, connectivity states, and role method lists', () => {
      assert.equal(Object.isFrozen(EUFY_ERROR_CODES), true);
      assert.deepEqual(Object.values(EUFY_ERROR_CODES), [
        'closed',
        'timeout',
        'already_connected',
        'not_supported',
        'invalid_value',
        'driver_offline',
        'failed',
      ]);

      assert.equal(Object.isFrozen(CONNECTIVITY_STATES), true);
      assert.deepEqual(Object.values(CONNECTIVITY_STATES), ['connected', 'disconnected', 'reconnecting', 'offline']);

      assert.equal(Object.isFrozen(CORE_PLATFORM_METHODS), true);
      assert.equal(Object.isFrozen(STREAM_CONTROL_METHODS), true);
      assert.equal(Object.isFrozen(RTSP_CONTROL_METHODS), true);
      assert.equal(Object.isFrozen(RECORDING_SOURCE_METHODS), true);
      assert.equal(Object.isFrozen(TELEMETRY_CONTROL_METHODS), true);

      assert.deepEqual(STREAM_CONTROL_METHODS, ['startLiveStream', 'stopLiveStream', 'prepareP2pRetry']);
      assert.deepEqual(RTSP_CONTROL_METHODS, [
        'startRtspStream',
        'stopRtspStream',
        'setRtspEnabled',
        'prepareRtspWake',
        'ensureRtspUrl',
        'refreshMissingRtspUrl',
      ]);
      assert.deepEqual(RECORDING_SOURCE_METHODS, ['queryRecordings', 'startDownload', 'cancelDownload']);
      assert.deepEqual(TELEMETRY_CONTROL_METHODS, ['refreshCameraProperties', 'refreshAllTelemetry']);
      assert.equal(Object.isFrozen(PTZ_DIRECTIONS), true);
      assert.deepEqual(PTZ_DIRECTIONS, {
        LEFT: 'left',
        RIGHT: 'right',
        UP: 'up',
        DOWN: 'down',
        ROTATE_360: 'rotate360',
      });
      assert.equal(Object.isFrozen(PTZ_CONTROL_METHODS), true);
      assert.deepEqual(PTZ_CONTROL_METHODS, [
        'ptzMove',
        'ptzGotoPreset',
        'ptzSavePreset',
        'ptzDeletePreset',
        'ptzCalibrate',
      ]);
      for (const methodName of [...STREAM_CONTROL_METHODS, ...TELEMETRY_CONTROL_METHODS]) {
        assert.equal(CORE_PLATFORM_METHODS.includes(methodName), true);
      }
      assert.deepEqual(Object.getOwnPropertyNames(EufyPlatform.prototype).sort(), ['constructor', 'getCapabilities']);
    });

    it('Verify: rejects direct instantiation of abstract EufyPlatform', () => {
      assert.throws(() => new EufyPlatform(makeCapabilities()), TypeError);
    });

    it('Verify: rejects missing, unfrozen, non-boolean, or unknown capabilities', () => {
      const Platform = createTestPlatformClass();
      const unfrozen = {...makeCapabilities()};
      assert.throws(() => new Platform(unfrozen), TypeError);
      assert.throws(
        () => new Platform(/** @type {EufyPlatformCapabilities} */ (/** @type {unknown} */ (null))),
        TypeError
      );
      assert.throws(
        () => new Platform(/** @type {EufyPlatformCapabilities} */ (/** @type {unknown} */ ([]))),
        /plain object/
      );
      assert.throws(
        () =>
          new Platform(
            /** @type {EufyPlatformCapabilities} */ (
              /** @type {unknown} */ (Object.freeze({...makeCapabilities(), supportsRtsp: 1}))
            )
          ),
        TypeError
      );
      assert.throws(
        () =>
          new Platform(
            /** @type {EufyPlatformCapabilities} */ (
              /** @type {unknown} */ (Object.freeze({...makeCapabilities(), unexpectedFlag: true}))
            )
          ),
        TypeError
      );
      const missingKey = {...makeCapabilities()};
      Reflect.deleteProperty(missingKey, 'supportsVersionCheck');
      assert.throws(
        () =>
          new Platform(/** @type {EufyPlatformCapabilities} */ (/** @type {unknown} */ (Object.freeze(missingKey)))),
        TypeError
      );
    });

    it('Verify: rejects missing core methods and passes when optional capabilities are disabled', () => {
      for (const methodName of CORE_PLATFORM_METHODS) {
        const Incomplete = createTestPlatformClass([], [methodName]);
        assert.throws(() => new Incomplete(makeCapabilities()), TypeError, 'Expected failure omitting ' + methodName);
      }

      const Minimal = createTestPlatformClass();
      const instance = assertEufyPlatformContract(() => new Minimal(makeCapabilities()));
      assert.equal(Reflect.get(instance, 'startRtspStream'), undefined);
      assert.equal(Reflect.get(instance, 'queryRecordings'), undefined);
      assert.equal(Reflect.get(instance, 'setSpotlightEnabled'), undefined);
      assert.equal(Reflect.get(instance, 'validateVersion'), undefined);
    });

    it('Verify: enforces gated methods for every enabled capability flag', () => {
      for (const {flag, methods} of GATED_METHOD_SPECS) {
        const caps = makeCapabilities({[flag]: true});
        for (const omitted of methods) {
          const MissingGated = createTestPlatformClass(methods, [omitted]);
          assert.throws(
            () => new MissingGated(caps),
            TypeError,
            'Expected failure omitting ' + omitted + ' when ' + flag + '=true'
          );
        }
        const Complete = createTestPlatformClass(methods);
        assertEufyPlatformContract(() => new Complete(caps));
      }
    });
  });
}

module.exports = {
  assertEufyPlatformContract,
};
