// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Application bootstrap lifecycle: camera initialization, privacy-mask locator registry setup,
 * startup logs, background loop startup, and HTTP server hooks.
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
  TELEMETRY_POLL_MS,
  resolveCameraConfig,
} = require('../infra/config');
const {EUFY_ADAPTERS} = require('../infra/config/constants');
const {log, formatErrorMessage} = require('../infra/logger');
const {Camera} = require('../domain/camera');
const {loadCachedFrame, formatLoadedSnapshotLog} = require('../infra/snapshot-cache');
const {renderCameraCards} = require('../overlay/card-renderer');
const {startMediaTickers, startEncoder, pushFrameToEncoder} = require('../media/encoder');
const {syncFrigateMotionMasks, isFrigateConnected, getCameraPrivacyMaskSyncSummary} = require('../adapters/frigate');
const {pollViewers, isGo2rtcConnected} = require('../adapters/go2rtc/viewers');
const {
  eufySession,
  isWsReady,
  isInitialTelemetryLoaded,
  ensureCameraEncodersStarted,
  startTelemetryPoller,
} = require('../adapters/eufy/eufy-ws');
const {wakeCameraExternal, trigger, stop, startHousekeepingLoop, ptzHandlers} = require('../session');
const {logHousekeepingError} = require('../session/housekeeping');
const {
  MASK_UI_HANDLERS,
  hasEnabledPrivacyMasks,
  createSharedMaskLocators,
  resolveCameraMaskLocators,
  createPrivacyMaskTracker,
  logStartupPrivacyMasks,
  createDetectionFeature,
} = require('../detection');
const {startHttpServer} = require('../api/http-server');
const {verifyUpstreamServiceVersions} = require('../infra/service-versions');
const {initTraceSession} = require('../infra/trace');
const {
  isShuttingDown,
  setActiveEufyPlatform,
  setSharedOnnxMaskLocator,
  startViewerPollTimer,
  startSdkTelemetryPoller,
  registerSignalHandlers,
} = require('./shutdown');
const {wireServices} = require('./wiring');

const VIEWER_POLL_INTERVAL_MS = 750;
/** @type {import('../api/payloads').StatusSources} */
const STANDALONE_STATUS_SOURCES = Object.freeze({
  isEufyReady: isWsReady,
  isEufyTelemetryLoaded: isInitialTelemetryLoaded,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  isGo2rtcConnected,
});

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
 * Instantiates all configured Camera domain objects into `cams` after decoding their cached snapshots in parallel
 * off the event loop, wiring the shared privacy-mask locator registry and restoring persisted mask boxes before
 * rendering initial sleeping cards so the already-bound HTTP listener keeps answering health probes meanwhile.
 *
 * @param {Camera[]} cams - Active camera collection populated in place during bootstrap.
 * @param {{
 *   cameras?: ReadonlyArray<import('../infra/config/camera-config').CameraConfig|Record<string, unknown>>,
 *   loadCachedFrame?: (
 *     camConfig: import('../infra/config/camera-config').CameraConfig
 *   ) => Promise<import('../infra/snapshot-cache').LoadedSnapshotResult>,
 *   renderCameraCards?: (cam: Camera) => void,
 *   createOnnxLocator?: (opts: { idleUnloadMs: number }) => (
 *     import('../detection/locators/contract').MaskLocatorBackend & { shutdown: () => Promise<void> }
 *   ),
 *   createHttpLocator?: (opts: {
 *     url: string,
 *     model: string,
 *     token: string,
 *     timeoutMs: number,
 *     fallbackLocator: import('../detection/locators/contract').MaskLocatorBackend|null,
 *   }) => import('../detection/locators/contract').MaskLocatorBackend,
 *   maskDetectorUrl?: string,
 *   maskDetectorModel?: string,
 *   maskDetectorToken?: string,
 *   maskDetectorTimeoutMs?: number,
 * }} [opts={}] - Optional overrides for isolated startup tests.
 * @returns {Promise<{
 *   bySerial: Map<string, Camera>,
 *   snapshots: ReadonlyArray<import('../infra/snapshot-cache').LoadedSnapshotResult>,
 * }>}
 */
async function initCameras(cams, opts = {}) {
  const rawCameras = Array.isArray(opts.cameras) ? opts.cameras : cfg.cameras;
  const resolvedCameras = rawCameras.map((rawCam) => resolveCameraConfig(rawCam));
  const loadSnapshotFn = typeof opts.loadCachedFrame === 'function' ? opts.loadCachedFrame : loadCachedFrame;
  const renderCardsFn = typeof opts.renderCameraCards === 'function' ? opts.renderCameraCards : renderCameraCards;
  const sharedLocators = createSharedMaskLocators(resolvedCameras, opts);
  setSharedOnnxMaskLocator(sharedLocators.onnxLocator);

  const snapshots = await Promise.all(resolvedCameras.map((camCfg) => loadSnapshotFn(camCfg)));
  /** @type {Camera[]} */
  const initializedCams = [];
  /** @type {Camera[]} */
  const deferredCardCams = [];
  resolvedCameras.forEach((camCfg, index) => {
    const snapshot = snapshots[index];
    const hasPrivacy = hasEnabledPrivacyMasks(camCfg);
    const camSnapshot = hasPrivacy
      ? {
          ...snapshot,
          privacyMasks: createPrivacyMaskTracker(camCfg, {locators: resolveCameraMaskLocators(camCfg, sharedLocators)}),
          deferInitialCardRender: true,
        }
      : snapshot;
    const cam = new Camera(camCfg, camSnapshot, renderCardsFn);
    initializedCams.push(cam);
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

  // Publish cameras only after persisted boxes and initial sleeping cards settle so early HTTP requests
  // cannot race loadPersistedBoxes() before wireServices() binds detection handlers.
  cams.push(...initializedCams);
  // Keep bySerial scoped to full Eufy cameras so rtspStream writes and motion events never touch direct rtsp_url.
  const bySerial = new Map(cams.filter((cam) => cam.usesEufyWs()).map((cam) => [cam.getSerial(), cam]));
  return {bySerial, snapshots};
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
 * Runs the initial Frigate motion/object mask sync on startup without waiting for Eufy WebSocket readiness.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @returns {Promise<void>}
 */
function syncStartupFrigateMasks(cams) {
  return syncFrigateMotionMasks(cams, {
    forceResync: false,
    shuttingDown: isShuttingDown(),
  });
}

/**
 * Updates `wsConnected: false` health flags and starts FFmpeg encoders for non-offline cameras
 * without touching `eufy-ws` singleton hooks.
 *
 * @param {Camera[]} cams - Active camera collection.
 */
function startSdkCameraEncoders(cams) {
  for (const cam of cams) {
    const telemetry = cam.getTelemetry();
    const healthChanged = telemetry.updateServiceHealth({wsConnected: false});
    if (healthChanged) {
      renderCameraCards(cam);
    }
    const frames = cam.getFrames();
    if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess()) {
      startEncoder(cam);
    } else if (healthChanged) {
      pushFrameToEncoder(cam);
    }
  }
}

/**
 * Starts all background loops, per-camera FFmpeg encoders, and the active Eufy platform adapter.
 * Awaits opt-in flight-recorder initialization first so boot-time `ENC_SPAWN` events are captured in `trace-0.ebtr`.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {ReadonlyArray<{ fileName?: string, takenAtMs?: number }|null|undefined>} [snapshots=[]] - Loaded snapshots.
 * @param {import('../adapters/eufy/contract').EufyPlatformPort|null} [eufyPlatform=null] - Active platform or null.
 * @returns {Promise<void>}
 */
async function startServices(cams, snapshots = [], eufyPlatform = null) {
  const isSdkAdapter = cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK;
  logStartupBanner(cams);
  logStartupSnapshots(cams, snapshots);
  logStartupPrivacyMasks(cams);
  try {
    await initTraceSession(cams);
  } catch (err) {
    log.warn('bridge', 'flight recorder startup skipped: ' + formatErrorMessage(err));
  }
  startMediaTickers(cams);
  if (isSdkAdapter) {
    startSdkCameraEncoders(cams);
  } else {
    ensureCameraEncodersStarted({wsConnected: false});
  }

  const runViewerPollTick = () => {
    void pollViewers(cams, {
      isShuttingDown,
      fetchAllCameraTelemetry: () => (eufyPlatform ? eufyPlatform.refreshAllTelemetry(false) : Promise.resolve()),
      stopCam: stop,
      triggerCam: trigger,
    });
  };
  startViewerPollTimer(VIEWER_POLL_INTERVAL_MS, runViewerPollTick);

  startHousekeepingLoop();
  if (eufyPlatform !== null && !isSdkAdapter) {
    startTelemetryPoller();
  } else if (eufyPlatform !== null && isSdkAdapter && TELEMETRY_POLL_MS > 0) {
    startSdkTelemetryPoller(TELEMETRY_POLL_MS, () => {
      void eufyPlatform.refreshAllTelemetry(false);
    });
  }
  void verifyUpstreamServiceVersions({isShuttingDown});
  void syncStartupFrigateMasks(cams);
  if (eufyPlatform !== null) {
    void eufyPlatform.start();
  } else {
    log.info('bridge', 'skipping Eufy backend connection (all cameras specify direct rtsp_url)');
    if (!isSdkAdapter) {
      ensureCameraEncodersStarted({rtspDirectOnly: true});
      eufySession.markInitialTelemetryLoaded();
    }
  }
}

/**
 * Builds the HTTP server hook callbacks bound to `cams` and the bridge shutdown latch.
 * Pass `null` during early startup before `wireServices()` binds detection handlers, or omit to
 * construct the optional detection facade for standalone HTTP callers.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {import('../detection').DetectionFeature|null} [detection] - Optional detection facade.
 * @returns {import('../api/http-server').HttpServerHooks}
 */
function buildHttpServerHooks(cams, detection) {
  const rerenderSleepingCards = (/** @type {Camera} */ cam) => {
    renderCameraCards(cam);
  };
  if (detection === null) {
    return {
      wakeCameraExternal,
      isShuttingDown,
      rerenderSleepingCards,
      maskUi: MASK_UI_HANDLERS,
    };
  }
  const activeDetection =
    detection !== undefined
      ? detection
      : createDetectionFeature(cams, {
          isShuttingDown,
          renderCameraCards,
          syncFrigateMotionMasks,
          logError: logHousekeepingError,
        });
  return {
    wakeCameraExternal,
    isShuttingDown,
    probeCameraMasks: activeDetection ? activeDetection.probeCamera : undefined,
    rerenderSleepingCards,
    maskUi: activeDetection ? activeDetection.maskUi : MASK_UI_HANDLERS,
    statusSources: STANDALONE_STATUS_SOURCES,
    ptzHandlers,
  };
}

/**
 * Application bootstrap entrypoint. Binds the HTTP listener immediately after configuration
 * validation so container /healthz probes succeed without waiting on snapshot decodes or external services.
 *
 * @returns {Promise<void>}
 */
async function bootstrap() {
  /** @type {Camera[]} */
  const cams = [];
  registerSignalHandlers(cams);
  startHttpServer(cams, buildHttpServerHooks(cams, null));
  markBridgeReady();
  const {bySerial, snapshots} = await initCameras(cams);
  const {eufyPlatform} = wireServices(cams, bySerial);
  setActiveEufyPlatform(eufyPlatform);
  await startServices(cams, snapshots, eufyPlatform);
}

module.exports = {
  initCameras,
  buildHttpServerHooks,
  logStartupSnapshots,
  logStartupPrivacyMasks,
  syncStartupFrigateMasks,
  bootstrap,
};
