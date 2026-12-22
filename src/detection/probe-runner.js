// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Non-overlapping asynchronous privacy-mask probe runner, frame-change evaluation gate,
 * debug-overlay TTL expiry handler, and post-probe card/Frigate sync dispatcher.
 */
'use strict';

const {MASK_TRACKER_STATES} = require('./tracker');

/** @typedef {import('../domain/camera').Camera} Camera */
/** @typedef {import('./tracker').ProbeApplyResult} ProbeApplyResult */

/**
 * @typedef {(details: {scope: Camera, step: string, err: unknown}) => void} ProbeErrorLogger
 */

/**
 * @typedef {(cams: Camera[], opts: {forceResync: boolean, shuttingDown: boolean, now: number}) => Promise<void>}
 *   FrigateMaskSyncFn
 */

/**
 * @typedef {{
 *   getCams?: () => Camera[],
 *   isShuttingDown?: () => boolean,
 *   renderCameraCards?: (cam: Camera) => void,
 *   syncFrigateMotionMasks?: FrigateMaskSyncFn,
 *   logError?: ProbeErrorLogger,
 * }} ProbeRunnerDeps
 */

/**
 * @typedef {{
 *   now?: number,
 *   cams?: Camera[],
 *   isShuttingDown?: () => boolean,
 *   renderCameraCards?: (cam: Camera) => void,
 *   syncFrigateMotionMasks?: FrigateMaskSyncFn,
 *   logError?: ProbeErrorLogger,
 * }} ProbeCameraOptions
 */

const HTTP_STATUS_SERVICE_UNAVAILABLE = 503;
const SNAPSHOT_UNAVAILABLE_ERROR_CODE = 'SNAPSHOT_UNAVAILABLE';
const EMPTY_PROBE_RESULT = Object.freeze({applied: false, boxesChanged: false, stale: false});
const NOOP_IS_SHUTTING_DOWN = () => false;

/** @type {WeakMap<Camera, Promise<ProbeApplyResult>>} */
const inFlightMaskProbes = new WeakMap();
/** @type {WeakMap<Camera, { frame: Uint8Array|null, frameAt: number }>} */
const lastMaskEvaluatedFrames = new WeakMap();

/**
 * Resolves the latest clean raw YUV420p frame for privacy-mask evaluation or probing (preferring the live
 * decoded session frame while active, falling back to the clean cached snapshot `lastFrame`).
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {Uint8Array|null}
 */
function resolveCleanMaskFrame(cam) {
  const frames = cam.getFrames();
  if (cam.isSessionActive() && frames.hasFreshSessionFrame()) {
    return frames.getCurrentFrame();
  }
  return frames.hasValidSnapshotFrame() ? frames.getLastFrame() : null;
}

/**
 * Applies post-probe side effects after a privacy-mask probe completes: refreshes sleeping cards and triggers
 * Frigate mask synchronization when boxes change (or refreshes debug sleeping cards when debug overlay is active).
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {ProbeApplyResult} probeRes - Outcome returned by `PrivacyMaskTracker.runProbe()`.
 * @param {{
 *   cams: Camera[],
 *   now: number,
 *   shuttingDown: boolean,
 *   renderCameraCards?: (cam: Camera) => void,
 *   syncFrigateMotionMasks?: FrigateMaskSyncFn,
 *   logError?: ProbeErrorLogger,
 * }} opts - Post-probe execution context.
 */
function applyMaskProbeSideEffects(cam, probeRes, opts) {
  const renderCards = typeof opts.renderCameraCards === 'function' ? opts.renderCameraCards : null;
  if (probeRes.boxesChanged) {
    if (renderCards) {
      renderCards(cam);
    }
    if (!opts.shuttingDown && typeof opts.syncFrigateMotionMasks === 'function') {
      const syncCams = opts.cams.length > 0 ? opts.cams : [cam];
      void opts
        .syncFrigateMotionMasks(syncCams, {
          forceResync: false,
          shuttingDown: false,
          now: opts.now,
        })
        .catch((err) => {
          if (typeof opts.logError === 'function') {
            opts.logError({scope: cam, step: 'privacy-mask-sync', err});
          }
        });
    }
    return;
  }
  const tracker = cam.getPrivacyMasks();
  if (renderCards && probeRes.applied && tracker && tracker.hasActiveDebugOverlay(opts.now)) {
    renderCards(cam);
  }
}

/**
 * Dispatches a non-overlapping asynchronous privacy-mask detection probe on `cam`'s clean frame,
 * coalescing concurrent callers onto any in-flight probe and refreshing sleeping cards + Frigate masks on box changes.
 *
 * @param {Camera} cam - Camera domain instance with privacy masks enabled.
 * @param {ProbeCameraOptions} [opts={}] - Probe timing and optional side-effect hooks.
 * @returns {Promise<
 *   ProbeApplyResult
 *   | Readonly<{ ok: false, statusCode: number, errorCode: string, error: string }>
 * >}
 */
function probeCameraPrivacyMasks(cam, opts = {}) {
  const tracker = cam.getPrivacyMasks();
  if (!tracker) {
    return Promise.resolve(EMPTY_PROBE_RESULT);
  }
  const existing = inFlightMaskProbes.get(cam);
  if (existing) {
    return existing;
  }
  const cleanFrame = resolveCleanMaskFrame(cam);
  if (!cleanFrame) {
    return Promise.resolve(
      Object.freeze({
        ok: false,
        statusCode: HTTP_STATUS_SERVICE_UNAVAILABLE,
        errorCode: SNAPSHOT_UNAVAILABLE_ERROR_CODE,
        error: 'No clean snapshot frame available for camera: ' + cam.getName(),
      })
    );
  }

  const now = opts.now ?? Date.now();
  const shuttingDownFn = typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : NOOP_IS_SHUTTING_DOWN;
  const syncCams = Array.isArray(opts.cams) && opts.cams.length > 0 ? opts.cams : [cam];
  const frameCopy = Buffer.from(cleanFrame);
  const probePromise = Promise.resolve()
    .then(() => tracker.runProbe(frameCopy, now))
    .then((probeRes) => {
      applyMaskProbeSideEffects(cam, probeRes, {
        cams: syncCams,
        now,
        shuttingDown: shuttingDownFn(),
        renderCameraCards: opts.renderCameraCards,
        syncFrigateMotionMasks: opts.syncFrigateMotionMasks,
        logError: opts.logError,
      });
      return probeRes;
    })
    .finally(() => {
      if (inFlightMaskProbes.get(cam) === probePromise) {
        inFlightMaskProbes.delete(cam);
      }
    });
  inFlightMaskProbes.set(cam, probePromise);
  return probePromise;
}

/**
 * Handles per-tick privacy-mask debug-overlay TTL expiry, periodic scene-change evaluation on clean frames,
 * and non-overlapping off-thread probe dispatch without touching hot-path encoders or canvases.
 *
 * @param {Camera} cam - Camera domain instance with privacy masks enabled.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {ProbeRunnerDeps} [deps={}] - Runtime camera list and side-effect hooks.
 */
function inspectCameraPrivacyMasks(cam, now, deps = {}) {
  const tracker = cam.getPrivacyMasks();
  if (!tracker) {
    return;
  }
  if (tracker.expireDebugOverlay(now) && typeof deps.renderCameraCards === 'function') {
    deps.renderCameraCards(cam);
  }
  const isShuttingDown = typeof deps.isShuttingDown === 'function' ? deps.isShuttingDown : NOOP_IS_SHUTTING_DOWN;
  if (isShuttingDown() || !tracker.hasDynamicMasks()) {
    return;
  }
  const cleanFrame = resolveCleanMaskFrame(cam);
  if (!cleanFrame) {
    return;
  }
  const frameAt = cam.getFrames().getFrameTimestamp();
  const prevEval = lastMaskEvaluatedFrames.get(cam);
  const frameChanged = !prevEval || prevEval.frame !== cleanFrame || prevEval.frameAt !== frameAt;
  if (!frameChanged && !cam.isSessionActive() && tracker.getState() === MASK_TRACKER_STATES.STABLE) {
    return;
  }
  if (prevEval) {
    prevEval.frame = cleanFrame;
    prevEval.frameAt = frameAt;
  } else {
    lastMaskEvaluatedFrames.set(cam, {frame: cleanFrame, frameAt});
  }
  const evalRes = tracker.evaluateFrame(cleanFrame, now);
  if (!evalRes.shouldProbe || inFlightMaskProbes.has(cam)) {
    return;
  }
  const cams = typeof deps.getCams === 'function' ? deps.getCams() : [cam];
  void probeCameraPrivacyMasks(cam, {
    now,
    cams,
    isShuttingDown,
    renderCameraCards: deps.renderCameraCards,
    syncFrigateMotionMasks: deps.syncFrigateMotionMasks,
    logError: deps.logError,
  }).catch((err) => {
    if (typeof deps.logError === 'function') {
      deps.logError({scope: cam, step: 'privacy-mask-probe', err});
    }
  });
}

/**
 * Creates a bound privacy-mask probe runner encapsulating shared side-effect dependencies.
 *
 * @param {ProbeRunnerDeps} [deps={}] - Runtime camera accessor, shutdown predicate, and side-effect hooks.
 * @returns {Readonly<{
 *   probeCamera: (
 *     cam: Camera,
 *     opts?: { now?: number }
 *   ) => ReturnType<typeof probeCameraPrivacyMasks>,
 *   inspectCamera: (cam: Camera, now: number) => void,
 * }>}
 */
function createProbeRunner(deps = {}) {
  const getCams = typeof deps.getCams === 'function' ? deps.getCams : () => [];
  const isShuttingDown = typeof deps.isShuttingDown === 'function' ? deps.isShuttingDown : NOOP_IS_SHUTTING_DOWN;
  return Object.freeze({
    probeCamera: (cam, opts = {}) =>
      probeCameraPrivacyMasks(cam, {
        now: opts && typeof opts.now === 'number' ? opts.now : Date.now(),
        cams: getCams(),
        isShuttingDown,
        renderCameraCards: deps.renderCameraCards,
        syncFrigateMotionMasks: deps.syncFrigateMotionMasks,
        logError: deps.logError,
      }),
    inspectCamera: (cam, now) =>
      inspectCameraPrivacyMasks(cam, now, {
        getCams,
        isShuttingDown,
        renderCameraCards: deps.renderCameraCards,
        syncFrigateMotionMasks: deps.syncFrigateMotionMasks,
        logError: deps.logError,
      }),
  });
}

module.exports = {
  probeCameraPrivacyMasks,
  createProbeRunner,
};
