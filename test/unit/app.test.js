// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for thin application entrypoint facade exports (src/app.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const app = require('../../src/app');
const bootstrap = require('../../src/app/bootstrap');
const shutdown = require('../../src/app/shutdown');

describe('Application Entrypoint Facade (src/app.js)', () => {
  it('re-exports bootstrap and shutdown lifecycle helpers from src/app/', () => {
    // Verify: thin src/app.js delegates cleanly to src/app/bootstrap.js and src/app/shutdown.js.
    assert.equal(app.initCameras, bootstrap.initCameras);
    assert.equal(app.buildHttpServerHooks, bootstrap.buildHttpServerHooks);
    assert.equal(app.logStartupSnapshots, bootstrap.logStartupSnapshots);
    assert.equal(app.logStartupPrivacyMasks, bootstrap.logStartupPrivacyMasks);
    assert.equal(app.syncStartupFrigateMasks, bootstrap.syncStartupFrigateMasks);
    assert.equal(app.handleSigUsr2SyntheticEventTest, shutdown.handleSigUsr2SyntheticEventTest);
    assert.equal(app.shutdownBridge, shutdown.shutdownBridge);
    assert.equal(app.handleUncaughtException, shutdown.handleUncaughtException);
    assert.equal(app.resetBridgeShutdownForTests, shutdown.resetBridgeShutdownForTests);
  });
});
