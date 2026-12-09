// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * eufy-frigate-battery-bridge: application composition root, dependency wiring,
 * signal/test hooks, and graceful shutdown lifecycle.
 */
'use strict';

const fs = require('node:fs');
const {
  cfg,
  READY_MARKER_FILE,
  BRIDGE_VERSION,
  BRIDGE_COMMIT,
  ACTIVE_HWACCEL,
  HWACCEL_DEVICE,
  ACTIVE_LOG_LEVEL_NAME,
  CACHE_DIR,
  AUDIO,
  MASK_DETECTORS,
  PROCESS_SIGNALS,
  resolveCameraConfig,
} = require('./config');
const {log, formatErrorMessage} = require('./logger');
const {Camera} = require('./domain/camera');
const {ManagedTimer} = require('./domain/timers');
const {loadCachedFrame, formatLoadedSnapshotLog, waitForPendingSnapshotSaves} = require('./overlay/snapshot-cache');
const {renderCameraCards} = require('./overlay/card-renderer');
const {configureEncoderHooks, startEncoder, startMediaTickers, stopMediaTickers} = require('./media/encoder');
const {setDecoderStopHandler} = require('./media/decoder');
const {
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  frigateEvent,
  pollViewers,
} = require('./services/frigate-client');
const {
  configureEufyClientHooks,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
  startTelemetryPoller,
  stopTelemetryPoller,
  fetchAllCameraTelemetry,
} = require('./services/eufy-client');
const {
  initOrchestrator,
  waitForStationTransitions,
  wakeCameraExternal,
  trigger,
  stop,
  onEvent,
  processBackfillQueue,
  startHousekeepingLoop,
  stopHousekeepingLoop,
} = require('./services/stream-orchestrator');
const {probeCameraPrivacyMasks} = require('./services/orchestrator/housekeeping');
const {createDefaultMaskLocators} = require('./services/mask-detector/locators');
const {OnnxMaskLocator} = require('./services/mask-detector/onnx-locator');
const {startHttpServer, stopHttpServer} = require('./services/http-server');
const {verifyUpstreamServiceVersions, stopUpstreamVersionChecks} = require('./services/service-versions');
const {initTraceSession, closeTraceSession} = require('./trace');

const SIGUSR1_BACKFILL_DELAY_MS = 300;
const SHUTDOWN_EXIT_DELAY_MS = 1500;
const SHUTDOWN_MAX_DRAIN_MS = 5000;
const VIEWER_POLL_INTERVAL_MS = 750;

let bridgeShuttingDown = false;
/** @type {{ shutdown: () => Promise<void> }|null} */
let sharedOnnxMaskLocator = null;
const viewerPollTimer = new ManagedTimer();
const sigUsr1BackfillTimer = new ManagedTimer();
const isShuttingDown = () => bridgeShuttingDown;

/**
 * Returns true when a resolved camera configuration enables privacy masks.
 *
 * @param {import('./config/camera-config').CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function hasEnabledPrivacyMasks(camCfg) {
  return camCfg.getCapabilities().supportsPrivacyMasks;
}

/**
 * Returns true when a resolved camera configuration uses the built-in Layer 1 `onnx` privacy-mask detector.
 *
 * @param {import('./config/camera-config').CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function usesOnnxPrivacyMask(camCfg) {
  return hasEnabledPrivacyMasks(camCfg)
    ? camCfg
        .getPrivacyMasks()
        .some((mask) => mask.detector === MASK_DETECTORS.ONNX || mask.detector === MASK_DETECTORS.HYBRID)
    : false;
}

/**
 * Builds the shared privacy-mask locator registry (`static`, `scene_shift`, and a single lazy shared `onnx` locator
 * only when at least one camera uses `onnx`), returning `null` when no camera enables privacy masks.
 *
 * @param {ReadonlyArray<import('./config/camera-config').CameraConfig>} resolvedCameras - Resolved camera configs.
 * @param {{
 *   createOnnxLocator?: (opts: { idleUnloadMs: number }) => (
 *     import('./domain/privacy-mask').MaskLocatorBackend & { shutdown: () => Promise<void> }
 *   ),
 * }} [opts={}] - Optional ONNX locator factory for isolated tests.
 * @returns {{
 *   locators: import('./services/mask-detector/locators').MaskLocatorRegistry|null,
 *   onnxLocator: ({ shutdown: () => Promise<void> })|null,
 * }}
 */
function createSharedMaskLocators(resolvedCameras, opts = {}) {
  if (!resolvedCameras.some(hasEnabledPrivacyMasks)) {
    return {locators: null, onnxLocator: null};
  }
  const locators = createDefaultMaskLocators();
  const onnxCams = resolvedCameras.filter(usesOnnxPrivacyMask);
  if (onnxCams.length === 0) {
    return {locators, onnxLocator: null};
  }
  const idleUnloadMs = Math.max(...onnxCams.map((camCfg) => camCfg.getMaskTracking().workerIdleUnloadMs));
  const onnxLocator =
    typeof opts.createOnnxLocator === 'function'
      ? opts.createOnnxLocator({idleUnloadMs})
      : new OnnxMaskLocator({idleUnloadMs});
  locators.register(onnxLocator.name, onnxLocator);
  return {locators, onnxLocator};
}

/**
 * Awaits any in-flight atomic privacy-mask persistence writes across all cameras.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @returns {Promise<void>}
 */
async function waitForPendingPrivacyMaskSaves(cams) {
  /** @type {Array<Promise<void>>} */
  const pending = [];
  for (const cam of cams) {
    const tracker = cam.getPrivacyMasks();
    if (tracker) {
      pending.push(tracker.waitForPendingSaves());
    }
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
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
 * Records the live bridge PID after startup configuration validation succeeds (used by HEALTHCHECK
 * when BRIDGE_HTTP_PORT=0 disables the HTTP listener).
 */
function markBridgeReady() {
  try {
    fs.writeFileSync(READY_MARKER_FILE, String(process.pid), 'utf8');
  } catch (err) {
    // Ignore read-only temp directory errors when HTTP healthcheck is active.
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
 * Instantiates all configured Camera domain objects into `cams` after decoding their cached snapshots in parallel
 * off the event loop, wiring the shared privacy-mask locator registry and restoring persisted mask boxes before
 * rendering initial sleeping cards so the already-bound HTTP listener keeps answering health probes meanwhile.
 *
 * @param {Camera[]} cams - Active camera collection populated in place during bootstrap.
 * @param {{
 *   cameras?: ReadonlyArray<import('./config/camera-config').CameraConfig|Record<string, unknown>>,
 *   loadCachedFrame?: (
 *     camConfig: import('./config/camera-config').CameraConfig
 *   ) => Promise<import('./overlay/snapshot-cache').LoadedSnapshotResult>,
 *   renderCameraCards?: (cam: Camera) => void,
 *   createOnnxLocator?: (opts: { idleUnloadMs: number }) => (
 *     import('./domain/privacy-mask').MaskLocatorBackend & { shutdown: () => Promise<void> }
 *   ),
 * }} [opts={}] - Optional overrides for isolated startup tests.
 * @returns {Promise<{
 *   bySerial: Map<string, Camera>,
 *   snapshots: ReadonlyArray<import('./overlay/snapshot-cache').LoadedSnapshotResult>,
 * }>}
 */
async function initCameras(cams, opts = {}) {
  const rawCameras = Array.isArray(opts.cameras) ? opts.cameras : cfg.cameras;
  const resolvedCameras = rawCameras.map((rawCam) => resolveCameraConfig(rawCam));
  const loadSnapshotFn = typeof opts.loadCachedFrame === 'function' ? opts.loadCachedFrame : loadCachedFrame;
  const renderCardsFn = typeof opts.renderCameraCards === 'function' ? opts.renderCameraCards : renderCameraCards;
  const {locators, onnxLocator} = createSharedMaskLocators(resolvedCameras, opts);
  sharedOnnxMaskLocator = onnxLocator;

  const snapshots = await Promise.all(resolvedCameras.map((camCfg) => loadSnapshotFn(camCfg)));
  /** @type {Camera[]} */
  const deferredCardCams = [];
  resolvedCameras.forEach((camCfg, index) => {
    const snapshot = snapshots[index];
    const hasPrivacy = hasEnabledPrivacyMasks(camCfg);
    const camSnapshot = hasPrivacy
      ? {
          ...snapshot,
          maskLocators: locators,
          deferInitialCardRender: true,
        }
      : snapshot;
    const cam = new Camera(camCfg, camSnapshot, renderCardsFn);
    cams.push(cam);
    if (hasPrivacy) {
      deferredCardCams.push(cam);
    }
  });

  if (deferredCardCams.length > 0) {
    await Promise.all(
      deferredCardCams.map((cam) => {
        const tracker = cam.getPrivacyMasks();
        return tracker ? tracker.loadPersistedBoxes() : Promise.resolve(false);
      })
    );
    for (const cam of deferredCardCams) {
      renderCardsFn(cam);
    }
  }

  const bySerial = new Map(cams.filter((cam) => cam.usesEufyWs()).map((cam) => [cam.getSerial(), cam]));
  return {bySerial, snapshots};
}

/**
 * Connects cross-service callbacks between the orchestrator, media pipeline, Frigate, and Eufy WS.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {Map<string, Camera>} bySerial - Lookup map by hardware serial number.
 */
function wireServices(cams, bySerial) {
  initOrchestrator(cams, bySerial, isShuttingDown);
  setDecoderStopHandler(stop);

  configureEncoderHooks({
    isShuttingDown,
    onEncoderDrop: () => handleEncoderReconnectMaskSync(cams, isShuttingDown),
  });

  configureEufyClientHooks({
    cams,
    bySerial,
    isShuttingDown,
    onEvent,
    onWsClosedStop: (cam) =>
      stop(cam, 'bridge lost eufy-security-ws connection', {
        preemptedByViewer: false,
        initiator: 'error/ws-disconnect',
      }),
    onDeviceOfflineStop: (cam) => {
      const telemetry = cam.getTelemetry();
      return stop(cam, 'camera reported offline (' + telemetry.getOfflineReason() + ')', {
        preemptedByViewer: false,
        initiator: 'error/device-offline',
      });
    },
    onDeviceOnlineResume: (cam) => startEncoder(cam),
    onInitialTelemetryLoaded: () =>
      void syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown: bridgeShuttingDown}),
  });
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
 * Resets module-level shutdown latch and shared ONNX locator state between isolated unit/regression tests.
 */
function resetBridgeShutdownForTests() {
  bridgeShuttingDown = false;
  sharedOnnxMaskLocator = null;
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
  sigUsr1BackfillTimer.clear();
  stopHousekeepingLoop();
  stopTelemetryPoller();
  stopMediaTickers();
  stopUpstreamVersionChecks();
  stopHttpServer();
  log.info('bridge', 'received shutdown signal, stopping active streams and encoders');

  for (const cam of cams) {
    cam.prepareForShutdown();
    stop(cam, 'bridge container shutting down', {preemptedByViewer: false, initiator: 'system-shutdown'});
    cam.stopEncoderProcess();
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
      stopWsClient();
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
      ]).finally(finishExit);
    } else {
      void stopSharedOnnxMaskLocator();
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

/**
 * Formats and writes the startup configuration summary banner to the log.
 *
 * @param {Camera[]} cams - Active camera collection.
 */
function logStartupBanner(cams) {
  const camSummary = cams.map((cam) => cam.formatStartupSummary()).join(', ');
  const encoderDesc = ACTIVE_HWACCEL ? ACTIVE_HWACCEL + ' (' + HWACCEL_DEVICE + ')' : 'software (libx264)';

  const summary = [
    'version=' + BRIDGE_VERSION + ' (' + BRIDGE_COMMIT + ')',
    'cameras=[' + camSummary + ']',
    'logLevel=' + ACTIVE_LOG_LEVEL_NAME,
    'cache=' + CACHE_DIR,
    'encoder=' + encoderDesc,
    'audio=' + AUDIO,
  ].join(', ');

  log.info('bridge', 'eufy-frigate-battery-bridge starting: ' + summary);
}

/**
 * Logs each camera's restored snapshot filename, local capture timestamp, and relative age at INFO level.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {ReadonlyArray<{
 *   frame?: Uint8Array|null,
 *   lastSeen?: string,
 *   fileName?: string,
 *   filePath?: string,
 *   takenAtMs?: number,
 * }|null|undefined>} snapshots - Loaded snapshots.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function logStartupSnapshots(cams, snapshots, now = Date.now()) {
  if (!Array.isArray(snapshots)) {
    return;
  }
  cams.forEach((cam, index) => {
    const msg = formatLoadedSnapshotLog(snapshots[index], now);
    if (msg) {
      log.info(cam, msg);
    }
  });
}

/**
 * Logs each camera's loaded privacy-mask configuration and initial restore state at INFO level on startup.
 *
 * @param {Camera[]} cams - Active camera collection.
 */
function logStartupPrivacyMasks(cams) {
  for (const cam of cams) {
    const tracker = cam.getPrivacyMasks();
    if (!tracker) {
      continue;
    }
    const {summary, details} = tracker.formatStartupLogs();
    log.info(cam, summary);
    for (const line of details) {
      log.info(cam, line);
    }
  }
}

/**
 * Runs the initial Frigate motion/object mask sync on startup without waiting for Eufy WebSocket readiness.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @returns {Promise<void>}
 */
function syncStartupFrigateMasks(cams) {
  return syncFrigateMotionMasks(cams, {
    forceResync: false,
    shuttingDown: bridgeShuttingDown,
  });
}

/**
 * Starts all background loops, per-camera FFmpeg encoders, and the Eufy WebSocket client.
 * Awaits opt-in flight-recorder initialization first so boot-time `ENC_SPAWN` events are captured in `trace-0.ebtr`.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {ReadonlyArray<{ fileName?: string, takenAtMs?: number }|null|undefined>} [snapshots=[]] - Loaded snapshots.
 * @returns {Promise<void>}
 */
async function startServices(cams, snapshots = []) {
  logStartupBanner(cams);
  logStartupSnapshots(cams, snapshots);
  logStartupPrivacyMasks(cams);
  try {
    await initTraceSession(cams);
  } catch (err) {
    log.warn('bridge', 'flight recorder startup skipped: ' + formatErrorMessage(err));
  }
  startMediaTickers(cams);
  ensureCameraEncodersStarted({wsConnected: false});

  const runViewerPollTick = () => {
    void pollViewers(cams, {
      isShuttingDown,
      fetchAllCameraTelemetry,
      stopCam: stop,
      triggerCam: trigger,
    });
  };
  viewerPollTimer.every(VIEWER_POLL_INTERVAL_MS, runViewerPollTick);

  startHousekeepingLoop();
  startTelemetryPoller();
  void verifyUpstreamServiceVersions({isShuttingDown});
  void syncStartupFrigateMasks(cams);
  connectWs();
}

/**
 * Builds the HTTP server hook callbacks bound to `cams` and the bridge shutdown latch.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @returns {import('./services/http-server').HttpServerHooks}
 */
function buildHttpServerHooks(cams) {
  return {
    wakeCameraExternal,
    isShuttingDown,
    probeCameraMasks: (cam, opts) =>
      probeCameraPrivacyMasks(cam, {
        now: opts && typeof opts.now === 'number' ? opts.now : Date.now(),
        cams,
        isShuttingDown,
      }),
    rerenderSleepingCards: (cam) => {
      renderCameraCards(cam);
    },
  };
}

/**
 * Application bootstrap entrypoint. Binds the HTTP listener immediately after configuration
 * validation so container /healthz probes succeed without waiting on snapshot decodes or external services.
 *
 * @returns {Promise<void>}
 */
async function main() {
  /** @type {Camera[]} */
  const cams = [];
  registerSignalHandlers(cams);
  startHttpServer(cams, buildHttpServerHooks(cams));
  markBridgeReady();
  const {bySerial, snapshots} = await initCameras(cams);
  wireServices(cams, bySerial);
  await startServices(cams, snapshots);
}

if (require.main === module) {
  main().catch((err) => {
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
