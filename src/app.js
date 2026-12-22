// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * eufy-frigate-battery-bridge: thin application entrypoint delegating to src/app/{bootstrap,shutdown}.js.
 */
'use strict';

const {log, formatErrorMessage} = require('./infra/logger');
const {
  bootstrap,
  initCameras,
  buildHttpServerHooks,
  logStartupSnapshots,
  logStartupPrivacyMasks,
  syncStartupFrigateMasks,
} = require('./app/bootstrap');
const {
  handleSigUsr2SyntheticEventTest,
  shutdownBridge,
  handleUncaughtException,
  resetBridgeShutdownForTests,
} = require('./app/shutdown');

if (require.main === module) {
  bootstrap().catch((err) => {
    log.error('bridge', 'startup failed: ' + formatErrorMessage(err, true));
    process.exit(1);
  });
}

module.exports = {
  initCameras,
  buildHttpServerHooks,
  handleSigUsr2SyntheticEventTest,
  logStartupSnapshots,
  logStartupPrivacyMasks,
  syncStartupFrigateMasks,
  shutdownBridge,
  handleUncaughtException,
  resetBridgeShutdownForTests,
};
