// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Optional `src/detection/` feature facade consolidating privacy-mask locator wiring, startup logging,
 * probe runner creation, persistence drain, and `/ui/masks` static asset handlers behind `createDetectionFeature()`.
 */
'use strict';

const {
  MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS,
  MASK_DETECTOR_URL,
  MASK_DETECTOR_MODEL,
  MASK_DETECTOR_TOKEN,
  MASK_DETECTOR_TIMEOUT_MS,
  resolveCameraConfig,
} = require('../infra/config');
const {log, maskSecrets} = require('../infra/logger');
const {PrivacyMaskTracker} = require('./tracker');
const {createDefaultMaskLocators} = require('./locators/locators');
const {OnnxMaskLocator} = require('./locators/onnx-locator');
const {HttpMaskLocator} = require('./locators/http-locator');
const {createProbeRunner, probeCameraPrivacyMasks} = require('./probe-runner');
const {isMaskUiPathname, writeMaskUiResponse} = require('./ui/mask-ui');

/** @typedef {import('../infra/config/camera-config').CameraConfig} CameraConfig */
/** @typedef {import('../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('../domain/camera').Camera} Camera */
/** @typedef {import('./locators/contract').MaskLocatorBackend} MaskLocatorBackend */
/** @typedef {import('./locators/contract').MaskLocatorLookup} MaskLocatorLookup */
/** @typedef {import('./locators/locators').MaskLocatorRegistry} MaskLocatorRegistry */
/** @typedef {import('./probe-runner').ProbeErrorLogger} ProbeErrorLogger */
/** @typedef {import('./probe-runner').FrigateMaskSyncFn} FrigateMaskSyncFn */

/**
 * @typedef {{
 *   maskDetectorUrl?: string,
 *   maskDetectorModel?: string,
 *   maskDetectorToken?: string,
 *   maskDetectorTimeoutMs?: number,
 * }} HttpMaskDetectorOverrides
 */

/**
 * @typedef {{
 *   createOnnxLocator?: (opts: { idleUnloadMs: number }) => (MaskLocatorBackend & { shutdown: () => Promise<void> }),
 *   createHttpLocator?: (opts: {
 *     url: string,
 *     model: string,
 *     token: string,
 *     timeoutMs: number,
 *     fallbackLocator: MaskLocatorBackend|null,
 *   }) => MaskLocatorBackend,
 *   maskDetectorUrl?: string,
 *   maskDetectorModel?: string,
 *   maskDetectorToken?: string,
 *   maskDetectorTimeoutMs?: number,
 * }} SharedMaskLocatorOptions
 */

/**
 * @typedef {{
 *   isShuttingDown?: () => boolean,
 *   renderCameraCards?: (cam: Camera) => void,
 *   syncFrigateMotionMasks?: FrigateMaskSyncFn,
 *   logError?: ProbeErrorLogger,
 * }} DetectionFeatureDeps
 */

/**
 * @typedef {Readonly<{
 *   isMaskUiPathname: typeof isMaskUiPathname,
 *   writeMaskUiResponse: typeof writeMaskUiResponse,
 * }>} MaskUiHandlers
 */

/**
 * @typedef {Readonly<{
 *   probeCamera: ReturnType<typeof createProbeRunner>['probeCamera'],
 *   inspectCamera: ReturnType<typeof createProbeRunner>['inspectCamera'],
 *   onPtzMoveStarted: (cam: Camera, now?: number) => void,
 *   onPtzMoveSettled: (cam: Camera, now?: number) => Promise<void>,
 *   maskUi: MaskUiHandlers,
 *   waitForPendingSaves: () => Promise<void>,
 * }>} DetectionFeature
 */

const MASK_UI_HANDLERS = Object.freeze({
  isMaskUiPathname,
  writeMaskUiResponse,
});

/**
 * Returns true when a resolved camera configuration enables privacy masks.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function hasEnabledPrivacyMasks(camCfg) {
  return camCfg.getCapabilities().supportsPrivacyMasks;
}

/**
 * Returns true when a configured privacy mask uses the built-in Layer 1 `onnx` or `hybrid` detector.
 *
 * @param {PrivacyMaskConfig} mask - Resolved privacy mask configuration.
 * @returns {boolean}
 */
function isOnnxOrHybridMask(mask) {
  return mask.detector === MASK_DETECTORS.ONNX || mask.detector === MASK_DETECTORS.HYBRID;
}

/**
 * Returns true when a configured privacy mask uses the experimental Layer 2 `http` detector.
 *
 * @param {PrivacyMaskConfig} mask - Resolved privacy mask configuration.
 * @returns {boolean}
 */
function isHttpMask(mask) {
  return mask.detector === MASK_DETECTORS.HTTP;
}

/**
 * Returns true when a serialized privacy-mask summary entry uses the experimental Layer 2 `http` detector.
 *
 * @param {unknown} entry - Serialized privacy-mask summary entry.
 * @returns {boolean}
 */
function isHttpMaskSummary(entry) {
  return entry !== null && typeof entry === 'object'
    ? /** @type {Record<string, unknown>} */ (entry).detector === MASK_DETECTORS.HTTP
    : false;
}

/**
 * Returns true when a resolved camera configuration uses the built-in Layer 1 `onnx` privacy-mask detector.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function usesOnnxPrivacyMask(camCfg) {
  return hasEnabledPrivacyMasks(camCfg) ? camCfg.getPrivacyMasks().some(isOnnxOrHybridMask) : false;
}

/**
 * Returns true when a resolved camera configuration uses the experimental Layer 2 `http` privacy-mask detector.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function usesHttpPrivacyMask(camCfg) {
  return hasEnabledPrivacyMasks(camCfg) ? camCfg.getPrivacyMasks().some(isHttpMask) : false;
}

/**
 * Returns true when an HTTP privacy-mask camera configures `fallback_detector: "onnx"`.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function usesOnnxFallbackForHttp(camCfg) {
  return usesHttpPrivacyMask(camCfg)
    ? camCfg.getMaskTracking().fallbackDetector === MASK_FALLBACK_DETECTORS.ONNX
    : false;
}

/**
 * Returns true when a camera requires the shared lazy Layer 1 `OnnxMaskLocator` directly or as HTTP fallback.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @returns {boolean}
 */
function usesSharedOnnxLocator(camCfg) {
  return usesOnnxPrivacyMask(camCfg) || usesOnnxFallbackForHttp(camCfg);
}

/**
 * Resolves Layer 2 HTTP privacy-mask detector endpoint settings from optional test overrides or startup config.
 *
 * @param {HttpMaskDetectorOverrides} [opts={}] - Optional overrides for isolated tests.
 * @returns {Readonly<{ url: string, model: string, token: string, timeoutMs: number }>}
 */
function resolveHttpMaskDetectorOptions(opts = {}) {
  const url = typeof opts.maskDetectorUrl === 'string' ? opts.maskDetectorUrl.trim() : MASK_DETECTOR_URL;
  const model = typeof opts.maskDetectorModel === 'string' ? opts.maskDetectorModel.trim() : MASK_DETECTOR_MODEL;
  const token = typeof opts.maskDetectorToken === 'string' ? opts.maskDetectorToken.trim() : MASK_DETECTOR_TOKEN;
  const timeoutMs =
    typeof opts.maskDetectorTimeoutMs === 'number' &&
    Number.isFinite(opts.maskDetectorTimeoutMs) &&
    opts.maskDetectorTimeoutMs > 0
      ? Math.floor(opts.maskDetectorTimeoutMs)
      : MASK_DETECTOR_TIMEOUT_MS;
  return Object.freeze({url, model, token, timeoutMs});
}

/**
 * Resolves the shared fallback locator backend for an HTTP camera's `fallback_detector` setting.
 *
 * @param {'none'|'onnx'|'scene_shift'} fallbackDetector - Configured per-camera fallback mode.
 * @param {MaskLocatorRegistry} locators - Shared base locator registry.
 * @returns {MaskLocatorBackend|null}
 */
function resolveHttpFallbackLocator(fallbackDetector, locators) {
  switch (fallbackDetector) {
    case MASK_FALLBACK_DETECTORS.ONNX:
      return locators.get(MASK_DETECTORS.ONNX) || null;
    case MASK_FALLBACK_DETECTORS.SCENE_SHIFT:
      return locators.get(MASK_DETECTORS.SCENE_SHIFT) || null;
    default:
      return null;
  }
}

/**
 * Builds the shared privacy-mask locator registry (`static`, `scene_shift`, a single lazy shared `onnx` locator
 * only when at least one camera uses `onnx`/`hybrid` or HTTP `fallback_detector: "onnx"`, and shared per-fallback
 * experimental Layer 2 `http` locators only when at least one camera uses `detector: "http"`), returning `null`
 * fields when no camera enables privacy masks.
 *
 * @param {ReadonlyArray<CameraConfig>} resolvedCameras - Resolved camera configurations.
 * @param {SharedMaskLocatorOptions} [opts={}] - Optional locator factories and HTTP detector config overrides.
 * @returns {{
 *   locators: MaskLocatorRegistry|null,
 *   onnxLocator: ({ shutdown: () => Promise<void> })|null,
 *   httpLocatorsByFallback: Map<string, MaskLocatorBackend>|null,
 * }}
 */
function createSharedMaskLocators(resolvedCameras, opts = {}) {
  if (!resolvedCameras.some(hasEnabledPrivacyMasks)) {
    return {locators: null, onnxLocator: null, httpLocatorsByFallback: null};
  }
  const locators = createDefaultMaskLocators();
  /** @type {(MaskLocatorBackend & { shutdown: () => Promise<void> })|null} */
  let onnxLocator = null;
  const onnxCams = resolvedCameras.filter(usesSharedOnnxLocator);
  if (onnxCams.length > 0) {
    const idleUnloadMs = Math.max(...onnxCams.map((camCfg) => camCfg.getMaskTracking().workerIdleUnloadMs));
    onnxLocator =
      typeof opts.createOnnxLocator === 'function'
        ? opts.createOnnxLocator({idleUnloadMs})
        : new OnnxMaskLocator({idleUnloadMs});
    locators.register(onnxLocator.name, onnxLocator);
  }

  const httpCams = resolvedCameras.filter(usesHttpPrivacyMask);
  if (httpCams.length === 0) {
    return {locators, onnxLocator, httpLocatorsByFallback: null};
  }

  const {url, model, token, timeoutMs} = resolveHttpMaskDetectorOptions(opts);
  /** @type {Map<string, MaskLocatorBackend>} */
  const httpLocatorsByFallback = new Map();
  for (const camCfg of httpCams) {
    const fallbackMode = camCfg.getMaskTracking().fallbackDetector;
    if (httpLocatorsByFallback.has(fallbackMode)) {
      continue;
    }
    const fallbackLocator = resolveHttpFallbackLocator(fallbackMode, locators);
    const httpOpts = {url, model, token, timeoutMs, fallbackLocator};
    const httpLocator =
      typeof opts.createHttpLocator === 'function' ? opts.createHttpLocator(httpOpts) : new HttpMaskLocator(httpOpts);
    httpLocatorsByFallback.set(fallbackMode, httpLocator);
  }
  return {locators, onnxLocator, httpLocatorsByFallback};
}

/**
 * Returns the locator lookup for a single camera, scoping `http` lookups to that camera's configured
 * `fallback_detector` (`none` | `onnx` | `scene_shift`) while sharing `static`, `scene_shift`, and `onnx`.
 *
 * @param {CameraConfig} camCfg - Resolved camera configuration.
 * @param {{
 *   locators: MaskLocatorRegistry|null,
 *   httpLocatorsByFallback: Map<string, MaskLocatorBackend>|null,
 * }} shared - Shared locator registry and per-fallback HTTP locators.
 * @returns {MaskLocatorLookup|null}
 */
function resolveCameraMaskLocators(camCfg, shared) {
  if (!shared.locators) {
    return null;
  }
  if (!usesHttpPrivacyMask(camCfg) || !shared.httpLocatorsByFallback) {
    return shared.locators;
  }
  const httpLocator = shared.httpLocatorsByFallback.get(camCfg.getMaskTracking().fallbackDetector);
  if (!httpLocator) {
    return shared.locators;
  }
  const baseLocators = shared.locators;
  return Object.freeze({
    get(/** @type {string} */ name) {
      return name === MASK_DETECTORS.HTTP ? httpLocator : baseLocators.get(name);
    },
  });
}

/**
 * Creates a `PrivacyMaskTracker` for `camCfg` using optional shared locator lookup.
 *
 * @param {CameraConfig|Record<string, unknown>} camCfg - Camera config.
 * @param {{ locators?: MaskLocatorLookup|null }} [opts] - Optional locator lookup override.
 * @returns {PrivacyMaskTracker}
 */
function createPrivacyMaskTracker(camCfg, opts) {
  return new PrivacyMaskTracker(
    resolveCameraConfig(camCfg),
    opts && opts.locators ? {locators: opts.locators} : undefined
  );
}

/**
 * Extracts a camera's experimental Layer 2 HTTP mask detector fallback summary when the camera enables
 * at least one `detector: "http"` privacy mask, or returns `null` otherwise.
 *
 * @param {Camera} cam - Initialized camera domain object.
 * @returns {Readonly<{ name: string, fallbackDetector: string }>|null}
 */
function extractHttpMaskCameraSummary(cam) {
  if (!cam.getPrivacyMasks()) {
    return null;
  }
  const summary = cam.toConfigSummary();
  const masks = Array.isArray(summary.privacy_masks) ? summary.privacy_masks : [];
  if (!masks.some(isHttpMaskSummary)) {
    return null;
  }
  const tracking =
    summary.mask_tracking && typeof summary.mask_tracking === 'object'
      ? /** @type {Record<string, unknown>} */ (summary.mask_tracking)
      : null;
  const fallbackDetector =
    tracking && typeof tracking.fallback_detector === 'string'
      ? tracking.fallback_detector
      : MASK_FALLBACK_DETECTORS.NONE;
  return Object.freeze({name: cam.getScopeName(), fallbackDetector});
}

/**
 * Emits one bridge-level startup log clearly marking the experimental Layer 2 HTTP privacy-mask detector
 * with masked URL credentials and boolean token status (never leaking raw tokens) when any camera uses `http`.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {HttpMaskDetectorOverrides} [opts={}] - Optional overrides for isolated tests.
 */
function logStartupHttpMaskDetector(cams, opts = {}) {
  /** @type {Array<Readonly<{ name: string, fallbackDetector: string }>>} */
  const httpCams = [];
  for (const cam of cams) {
    const item = extractHttpMaskCameraSummary(cam);
    if (item) {
      httpCams.push(item);
    }
  }
  if (httpCams.length === 0) {
    return;
  }
  const {url, model, token, timeoutMs} = resolveHttpMaskDetectorOptions(opts);
  const modeDesc = model ? 'openai(model=' + model + ')' : 'v1';
  const tokenStatus = token ? 'configured' : 'none';
  const camDesc = httpCams.map((item) => item.name + '(fallback=' + item.fallbackDetector + ')').join(', ');
  if (url) {
    log.info(
      'bridge',
      'experimental Layer 2 HTTP privacy-mask detector enabled: mode=' +
        modeDesc +
        ', url=' +
        maskSecrets(url) +
        ', timeout=' +
        String(timeoutMs) +
        'ms, token=' +
        tokenStatus +
        ', cameras=[' +
        camDesc +
        ']'
    );
    return;
  }
  log.warn(
    'bridge',
    'experimental Layer 2 HTTP privacy-mask detector enabled without BRIDGE_MASK_DETECTOR_URL: mode=' +
      modeDesc +
      ', timeout=' +
      String(timeoutMs) +
      'ms, token=' +
      tokenStatus +
      ', cameras=[' +
      camDesc +
      '] (probes will hold existing masks or use fallback_detector)'
  );
}

/**
 * Logs each camera's loaded privacy-mask configuration and initial restore state at INFO level on startup,
 * preceded by a bridge-level experimental Layer 2 HTTP detector summary when any camera uses `detector: "http"`.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {HttpMaskDetectorOverrides} [opts={}] - Optional overrides for isolated tests.
 */
function logStartupPrivacyMasks(cams, opts = {}) {
  logStartupHttpMaskDetector(cams, opts);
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
 * Constructs the optional privacy-mask detection feature facade, returning `null` when no camera configures
 * enabled privacy masks so disabled deployments pay zero hook/probe overhead.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {DetectionFeatureDeps} [deps={}] - Shutdown predicate, card renderer, Frigate mask sync, and error logger.
 * @returns {DetectionFeature|null}
 */
function createDetectionFeature(cams, deps = {}) {
  if (!Array.isArray(cams) || !cams.some((cam) => cam && cam.hasPrivacyMasks())) {
    return null;
  }
  const probeRunner = createProbeRunner({
    getCams: () => cams,
    isShuttingDown: deps.isShuttingDown,
    renderCameraCards: deps.renderCameraCards,
    syncFrigateMotionMasks: deps.syncFrigateMotionMasks,
    logError: deps.logError,
  });
  const shuttingDownFn = typeof deps.isShuttingDown === 'function' ? deps.isShuttingDown : () => false;
  return Object.freeze({
    probeCamera: probeRunner.probeCamera,
    inspectCamera: probeRunner.inspectCamera,
    onPtzMoveStarted: (cam, now = Date.now()) => {
      const tracker = /** @type {{ notifyPtzMoveStarted?: (now?: number) => boolean }|null} */ (
        cam ? cam.getPrivacyMasks() : null
      );
      if (tracker && typeof tracker.notifyPtzMoveStarted === 'function') {
        tracker.notifyPtzMoveStarted(now);
      }
    },
    onPtzMoveSettled: async (cam, now = Date.now()) => {
      if (shuttingDownFn() || !cam) {
        return;
      }
      const tracker =
        /** @type {{ notifyPtzMoveSettled?: (now?: number) => boolean, hasDynamicMasks: () => boolean }|null} */ (
          cam.getPrivacyMasks()
        );
      if (!tracker || typeof tracker.notifyPtzMoveSettled !== 'function') {
        return;
      }
      tracker.notifyPtzMoveSettled(now);
      if (tracker.hasDynamicMasks()) {
        await probeRunner.probeCamera(cam, {now});
      }
    },
    maskUi: MASK_UI_HANDLERS,
    waitForPendingSaves: () => waitForPendingPrivacyMaskSaves(cams),
  });
}

module.exports = {
  MASK_UI_HANDLERS,
  hasEnabledPrivacyMasks,
  createSharedMaskLocators,
  resolveCameraMaskLocators,
  createPrivacyMaskTracker,
  logStartupPrivacyMasks,
  waitForPendingPrivacyMaskSaves,
  probeCameraPrivacyMasks,
  createDetectionFeature,
};
