// Verify: Concrete Frigate adapter facade delegation and hook binding in src/adapters/frigate/index.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the concrete Frigate adapter facade (src/adapters/frigate/index.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const frigate = require('../../../../src/adapters/frigate');
const client = require('../../../../src/adapters/frigate/client');
const masks = require('../../../../src/adapters/frigate/masks');

describe('Frigate Adapter Facade (src/adapters/frigate/index.js)', () => {
  it('re-exports Frigate client and mask sync APIs without leaking go2rtc helpers', () => {
    // Verify: adapters/frigate/index.js exposes client and masks unchanged and never re-exports go2rtc helpers.
    const frigateMap = /** @type {Record<string, unknown>} */ (frigate);
    const clientMap = /** @type {Record<string, unknown>} */ (client);
    const masksMap = /** @type {Record<string, unknown>} */ (masks);

    for (const name of [
      'FRIGATE_CAMERA_STATES',
      'configureFrigateClientHooks',
      'frigateEvent',
      'isFrigateCameraIdle',
    ]) {
      assert.equal(frigateMap[name], clientMap[name], name + ' must be re-exported from client.js');
    }

    for (const name of [
      'configureFrigateMasksHooks',
      'isFrigateConnected',
      'getCameraPrivacyMaskSyncSummary',
      'syncSingleFrigateMaskSection',
      'syncFrigateMotionMasks',
      'handleEncoderReconnectMaskSync',
      'checkPeriodicMaskSync',
    ]) {
      assert.equal(frigateMap[name], masksMap[name], name + ' must be re-exported from masks.js');
    }

    for (const forbidden of ['isGo2rtcConnected', 'classifyViewerAction', 'parseGo2rtcStreamTable', 'pollViewers']) {
      assert.equal(Object.hasOwn(frigateMap, forbidden), false, forbidden + ' must not be re-exported by frigate/');
      assert.equal(Object.hasOwn(clientMap, forbidden), false, forbidden + ' must not be re-exported by client.js');
    }
  });
});
