// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Application shutdown lifecycle, bounded drain, readiness marker cleanup, and POSIX signal handlers.
 */
'use strict';

const fs = require('node:fs');
const {READY_MARKER_FILE, PROCESS_SIGNALS} = require('../infra/config');
const {log, formatErrorMessage} = require('../infra/logger');
const {ManagedTimer} = require('../infra/timers');
const {waitForPendingSnapshotSaves} = require('../infra/snapshot-cache');
const {waitForPendingPrivacyMaskSaves} = require('../detection');
const {stopMediaTickers} = require('../media/encoder');
const {stopDecoder} = require('../media/decoder');
const {frigateEvent} = require('../adapters/frigate/client');
const {stopTelemetryPoller} = require('../adapters/eufy/eufy-ws');
const {waitForStationTransitions, stop, processBackfillQueue, stopHousekeepingLoop} = require('../session');
const {stopHttpServer} = require('../api/http-server');
const {stopUpstreamVersionChecks} = require('../infra/service-versions');
const {closeTraceSession} = require('../infra/trace');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("../adapters/eufy/contract").EufyPlatformPort} EufyPlatformPort */

const SIGUSR1_BACKFILL_DELAY_MS = 300;
const SHUTDOWN_EXIT_DELAY_MS = 1500;
const SHUTDOWN_MAX_DRAIN_MS = 5000;

let bridgeShuttingDown = false;
/** @type {EufyPlatformPort|null} */
let activeEufyPlatform = null;
/** @type {{ shutdown: () => Promise<void> }|null} */
let sharedOnnxMaskLocator = null;
const viewerPollTimer = new ManagedTimer();
const sdkTelemetryPollTimer = new ManagedTimer();
const sigUsr1BackfillTimer = new ManagedTimer();
const isShuttingDown = () => bridgeShuttingDown;

/**
 * Stores the active Eufy platform adapter so graceful shutdown stops it after the drain completes.
 *
 * @param {EufyPlatformPort|null} platform - Constructed EufyPlatform instance, or null on all-direct-RTSP setups.
 */
function setActiveEufyPlatform(platform) {
  activeEufyPlatform = platform;
}

/**
 * Stores the shared lazy Layer 1 ONNX mask locator so graceful shutdown terminates its worker.
 *
 * @param {{ shutdown: () => Promise<void> }|null} locator - Shared ONNX locator, or null when unused.
 */
function setSharedOnnxMaskLocator(locator) {
  sharedOnnxMaskLocator = locator;
}

/**
 * Starts the repeating go2rtc viewer poll loop managed by the bridge shutdown lifecycle.
 *
 * @param {number} intervalMs - Poll interval in milliseconds.
 * @param {() => void} onTick - Viewer poll tick callback.
 */
function startViewerPollTimer(intervalMs, onTick) {
  viewerPollTimer.every(intervalMs, onTick);
}

/**
 * Starts the repeating `eufy-sdk` telemetry refresh timer when `intervalMs > 0`.
 *
 * @param {number} intervalMs - Poll interval in milliseconds.
 * @param {() => void} onTick - Telemetry refresh callback.
 */
function startSdkTelemetryPoller(intervalMs, onTick) {
  sdkTelemetryPollTimer.clear();
  if (typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0) {
    sdkTelemetryPollTimer.every(intervalMs, onTick);
  }
}

/**
 * Removes the readiness PID marker during shutdown or process exit.
 */
function clearBridgeReady() {
  try {
    fs.rmSync(READY_MARKER_FILE, {force: true});
  } catch (err) {
    // Ignore cleanup errors on exit.
  }
}

/**
 * Stops and clears the shared Layer 1 ONNX mask worker if it was instantiated at startup.
 *
 * @returns {Promise<void>}
 */
async function stopSharedOnnxMaskLocator() {
  const locator = sharedOnnxMaskLocator;
  sharedOnnxMaskLocator = null;
  if (!locator) {
    return;
  }
  await locator.shutdown();
}

/**
 * Triggers an on-demand HomeBase clip backfill download test when SIGUSR1 is received.
 *
 * @param {Camera[]} cams - Active camera collection.
 */
function handleSigUsr1BackfillTest(cams) {
  const eufyCams = cams.filter((cam) => cam.usesEufyWs());
  const targetCam = eufyCams.find((cam) => !cam.isRtspCapable()) || eufyCams[eufyCams.length - 1];
  if (!targetCam) {
    return;
  }

  log.info(targetCam, 'received SIGUSR1 signal, queueing test backfill download of latest HomeBase clip');
  for (const cam of cams) {
    if (cam.shouldStopForSigUsr1Test()) {
      stop(cam, 'yielding P2P slot for SIGUSR1 backfill test', {
        preemptedByViewer: true,
        initiator: 'bridge-backfill',
      });
    } else if (cam.shouldClearQueueForSigUsr1Test()) {
      cam.clearViewerQueue('SIGUSR1 backfill test');
    }
  }

  targetCam.prepareSigUsr1BackfillTest(Date.now());
  sigUsr1BackfillTimer.after(SIGUSR1_BACKFILL_DELAY_MS, () => {
    void processBackfillQueue(Date.now());
  });
}

/**
 * Triggers a synthetic Frigate detection event on the first non-direct Eufy camera when SIGUSR2 is received.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @returns {Camera|null} Selected target camera, or null when no Eufy camera is configured.
 */
function handleSigUsr2SyntheticEventTest(cams) {
  const targetCam = Array.isArray(cams) ? cams.find((cam) => cam && cam.usesEufyWs()) : undefined;
  if (!targetCam) {
    return null;
  }
  log.info(targetCam, 'received SIGUSR2 signal, triggering synthetic test event');
  frigateEvent(targetCam, 'test detected');
  return targetCam;
}

/**
 * Resets module-level shutdown latch, active platform, timers, and shared ONNX locator state between isolated tests.
 */
function resetBridgeShutdownForTests() {
  bridgeShuttingDown = false;
  activeEufyPlatform = null;
  sharedOnnxMaskLocator = null;
  viewerPollTimer.clear();
  sdkTelemetryPollTimer.clear();
  sigUsr1BackfillTimer.clear();
}

/**
 * Gracefully stops all active camera livestreams, waits up to 5s for station teardown RPCs and
 * in-flight async snapshot encodes to complete, terminates encoders, and exits.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {number} [exitCode=0] - Process exit status code once teardown settles.
 * @returns {Promise<void>}
 */
function shutdownBridge(cams, exitCode = 0) {
  if (bridgeShuttingDown) {
    return Promise.resolve();
  }
  bridgeShuttingDown = true;
  clearBridgeReady();
  viewerPollTimer.clear();
  sdkTelemetryPollTimer.clear();
  sigUsr1BackfillTimer.clear();
  stopHousekeepingLoop();
  stopTelemetryPoller();
  stopMediaTickers();
  stopUpstreamVersionChecks();
  stopHttpServer();
  log.info('bridge', 'received shutdown signal, stopping active streams and encoders');

  /** @type {Array<Promise<void>>} */
  const mediaStopPromises = [];
  for (const cam of cams) {
    cam.prepareForShutdown();
    stop(cam, 'bridge container shutting down', {preemptedByViewer: false, initiator: 'system-shutdown'});
    mediaStopPromises.push(stopDecoder(cam));
    mediaStopPromises.push(cam.stopEncoderProcess());
  }

  const maxDrainMs = exitCode === 0 ? SHUTDOWN_MAX_DRAIN_MS : SHUTDOWN_EXIT_DELAY_MS;
  return new Promise((resolve) => {
    let finished = false;
    const maxExitTimer = new ManagedTimer();
    const finishExit = () => {
      if (finished) {
        return;
      }
      finished = true;
      maxExitTimer.clear();
      if (activeEufyPlatform !== null) {
        void activeEufyPlatform.stop();
      }
      resolve();
      process.exit(exitCode);
    };
    maxExitTimer.after(maxDrainMs, finishExit);
    if (exitCode === 0) {
      void Promise.allSettled([
        waitForStationTransitions(),
        waitForPendingSnapshotSaves(),
        waitForPendingPrivacyMaskSaves(cams),
        stopSharedOnnxMaskLocator(),
        closeTraceSession(),
        ...mediaStopPromises,
      ]).finally(finishExit);
    } else {
      void stopSharedOnnxMaskLocator().catch(() => {
        // Ignore ONNX worker shutdown rejections during non-zero exit teardown.
      });
      void closeTraceSession();
    }
  });
}

/**
 * Logs a fatal top-level uncaught exception and shuts down with exit code 1 so the container
 * supervisor restarts the bridge into a clean state instead of continuing with corrupted invariants.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {unknown} err - Uncaught error value.
 */
function handleUncaughtException(cams, err) {
  log.error('bridge', 'fatal uncaught exception, shutting down: ' + formatErrorMessage(err, true));
  if (bridgeShuttingDown) {
    clearBridgeReady();
    new ManagedTimer().after(SHUTDOWN_EXIT_DELAY_MS, () => {
      process.exit(1);
    });
    return;
  }
  shutdownBridge(cams, 1);
}

/**
 * Registers POSIX signal hooks (SIGUSR1, SIGUSR2, SIGTERM, SIGINT) and global error handlers.
 *
 * @param {Camera[]} cams - Active camera collection.
 */
function registerSignalHandlers(cams) {
  process.on(PROCESS_SIGNALS.SIGUSR2, () => {
    handleSigUsr2SyntheticEventTest(cams);
  });

  process.on(PROCESS_SIGNALS.SIGUSR1, () => handleSigUsr1BackfillTest(cams));
  process.on(PROCESS_SIGNALS.SIGTERM, () => void shutdownBridge(cams));
  process.on(PROCESS_SIGNALS.SIGINT, () => void shutdownBridge(cams));
  process.on('exit', clearBridgeReady);

  process.on('uncaughtException', (err) => handleUncaughtException(cams, err));

  process.on('unhandledRejection', (reason) => {
    log.error('bridge', 'unhandled promise rejection (service continuing): ' + formatErrorMessage(reason, true));
  });
}

module.exports = {
  SHUTDOWN_MAX_DRAIN_MS,
  isShuttingDown,
  setActiveEufyPlatform,
  setSharedOnnxMaskLocator,
  startViewerPollTimer,
  startSdkTelemetryPoller,
  handleSigUsr2SyntheticEventTest,
  shutdownBridge,
  handleUncaughtException,
  registerSignalHandlers,
  resetBridgeShutdownForTests,
};
