// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Vendor-neutral Session PTZ Coordinator: capability/WS/critical-battery guards, Wake-on-PTZ with coalesced
 * deferred command replay, ACK-paced hold-to-move loop with diagonal alternation and zero-overshoot Stop,
 * active hold extension, per-preset privacy-mask box caching/seeding, and home_preset auto-park before sleep.
 */
'use strict';

const {STREAM_MODES} = require('../infra/config');
const {MIN_PTZ_PRESETS, MAX_PTZ_PRESETS} = require('../infra/config/ptz-config');
const {log, formatErrorMessage} = require('../infra/logger');
const {WAKE_KINDS} = require('../domain/camera');
const {DEFAULT_PTZ_SETTLE_MS, PTZ_VIRTUAL_TOKENS} = require('../domain/ptz');
const {orchestratorContext, getCams, isShuttingDown, isPlatformReady, getPtzControl} = require('./context');
const {trigger, stop} = require('./wake');

/** @typedef {import('../domain/camera').Camera} Camera */
/** @typedef {import('../domain/ptz').PtzPreset} PtzPreset */
/** @typedef {import('../domain/ptz').PtzDeferredCommand} PtzDeferredCommand */
/** @typedef {import('./context').PtzLoopState} PtzLoopState */
/** @typedef {import('./context').PtzSessionStopMeta} PtzSessionStopMeta */
/** @typedef {import('./context').EufyActionResult} EufyActionResult */

/**
 * @typedef {Readonly<{
 *   ok: boolean,
 *   code: string,
 *   queued?: boolean,
 *   detail?: string,
 *   preset?: PtzPreset|null,
 * }>} PtzCommandOutcome
 */

/**
 * @typedef {{
 *   notifyPtzMoveStarted?: (now?: number) => boolean,
 *   notifyPtzMoveSettled?: (now?: number) => boolean,
 *   captureLockedBoxesById?: () => Readonly<Record<string, ReadonlyArray<readonly [number, number, number, number]>>>,
 *   applyPresetMaskSeed?: (
 *     boxesById: Readonly<Record<string, ReadonlyArray<readonly [number, number, number, number]>>>,
 *     now?: number
 *   ) => boolean,
 * }} PtzMaskTrackerHooks
 */

const PTZ_INITIATOR = 'onvif-ptz';
const PTZ_WAKE_REASON = 'onvif ptz';
const DECIMAL_RADIX = 10;

const PTZ_DIRECTION_VALUES = Object.freeze({
  LEFT: 'left',
  RIGHT: 'right',
  UP: 'up',
  DOWN: 'down',
  ROTATE_360: 'rotate360',
});

/** @type {ReadonlySet<string>} */
const VALID_STEP_DIRECTIONS = Object.freeze(new Set(Object.values(PTZ_DIRECTION_VALUES)));

const PTZ_RESULT_CODES = Object.freeze({
  OK: 'OK',
  WAKING_QUEUED: 'WAKING_QUEUED',
  CAMERA_NOT_FOUND: 'CAMERA_NOT_FOUND',
  PTZ_NOT_SUPPORTED: 'PTZ_NOT_SUPPORTED',
  EUFY_DISCONNECTED: 'EUFY_DISCONNECTED',
  CRITICAL_BATTERY: 'CRITICAL_BATTERY',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UPSTREAM_FAILED: 'UPSTREAM_FAILED',
});

/**
 * Resolves ordered discrete move direction(s) from signed ONVIF `(pan, tilt)` velocity or translation components.
 * When both axes are non-zero, returns `[panDir, tiltDir]` so consecutive steps alternate horizontally and vertically.
 *
 * @param {number} [pan=0] - Signed horizontal component (`< 0` left, `> 0` right).
 * @param {number} [tilt=0] - Signed vertical component (`> 0` up, `< 0` down).
 * @returns {ReadonlyArray<string>}
 */
function resolveMoveDirections(pan = 0, tilt = 0) {
  /** @type {string[]} */
  const dirs = [];
  if (typeof pan === 'number' && Number.isFinite(pan) && pan !== 0) {
    dirs.push(pan < 0 ? PTZ_DIRECTION_VALUES.LEFT : PTZ_DIRECTION_VALUES.RIGHT);
  }
  if (typeof tilt === 'number' && Number.isFinite(tilt) && tilt !== 0) {
    dirs.push(tilt > 0 ? PTZ_DIRECTION_VALUES.UP : PTZ_DIRECTION_VALUES.DOWN);
  }
  return Object.freeze(dirs);
}

/**
 * Returns true when `token` is a numeric preset slot (`1..8`).
 *
 * @param {string} token - Candidate preset token.
 * @returns {boolean}
 */
function isNumericPresetToken(token) {
  if (!/^\d+$/.test(token)) {
    return false;
  }
  const num = Number.parseInt(token, DECIMAL_RADIX);
  return Number.isInteger(num) && num >= MIN_PTZ_PRESETS && num <= MAX_PTZ_PRESETS;
}

/**
 * Validates camera existence, PTZ capability, upstream WebSocket readiness, and critical-battery brownout state.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @returns {PtzCommandOutcome|null} Rejection outcome, or `null` when eligible to execute.
 */
function validatePtzPreconditions(cam) {
  if (!cam) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.CAMERA_NOT_FOUND,
      detail: 'camera not found',
    });
  }
  const ptz = cam.getPtz();
  if (!ptz.isSupported()) {
    log.warn(cam, 'rejecting PTZ command: camera does not support PTZ');
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.PTZ_NOT_SUPPORTED,
      detail: 'PTZ is not supported on this camera',
    });
  }
  if (!isPlatformReady() || getPtzControl() === null) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.EUFY_DISCONNECTED,
      detail: 'Eufy backend is disconnected',
    });
  }
  if (ptz.isBlockedByCriticalBattery(cam.getTelemetry(), cam.timers)) {
    log.warn(cam, 'rejecting PTZ command: critical battery brownout guard active');
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.CRITICAL_BATTERY,
      detail: 'PTZ blocked due to critical battery level',
    });
  }
  return null;
}

/**
 * Notifies the detection/privacy-mask subsystem that a PTZ motor movement has begun on `cam`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function notifyDetectionMoveStarted(cam, now) {
  const detHooks = orchestratorContext.getDetectionPtzHooks();
  if (detHooks && typeof detHooks.onPtzMoveStarted === 'function') {
    detHooks.onPtzMoveStarted(cam, now);
    return;
  }
  const tracker = /** @type {PtzMaskTrackerHooks|null} */ (cam.getPrivacyMasks());
  if (tracker && typeof tracker.notifyPtzMoveStarted === 'function') {
    tracker.notifyPtzMoveStarted(now);
  }
}

/**
 * Notifies the detection/privacy-mask subsystem that `cam` has finished mechanical settling after a PTZ move.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function notifyDetectionMoveSettled(cam, now) {
  const detHooks = orchestratorContext.getDetectionPtzHooks();
  if (detHooks && typeof detHooks.onPtzMoveSettled === 'function') {
    void Promise.resolve(detHooks.onPtzMoveSettled(cam, now)).catch((err) => {
      log.debug(cam, 'PTZ post-settle detection hook failed: ' + formatErrorMessage(err));
    });
    return;
  }
  const tracker = /** @type {PtzMaskTrackerHooks|null} */ (cam.getPrivacyMasks());
  if (tracker && typeof tracker.notifyPtzMoveSettled === 'function') {
    tracker.notifyPtzMoveSettled(now);
  }
}

/**
 * Schedules a post-settle detection notification once `settleMs` elapses without a superseding move epoch.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {PtzLoopState} loopState - Per-camera PTZ loop state.
 * @param {{ epoch: number, settleMs?: number }} spec - Move epoch and settle duration.
 */
function schedulePostSettleNotification(cam, loopState, spec) {
  const settleMs = spec.settleMs ?? DEFAULT_PTZ_SETTLE_MS;
  const expectedEpoch = spec.epoch;
  loopState.settleTimer.after(settleMs, () => {
    if (loopState.epoch !== expectedEpoch || isShuttingDown()) {
      return;
    }
    notifyDetectionMoveSettled(cam, Date.now());
  });
}

/**
 * Saves currently locked dynamic privacy-mask boxes under `presetToken` when available on `cam`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {string|null} presetToken - Numeric preset token (`1..8`).
 */
function rememberCurrentLocksForPreset(cam, presetToken) {
  if (!presetToken || !isNumericPresetToken(presetToken)) {
    return;
  }
  const tracker = /** @type {PtzMaskTrackerHooks|null} */ (cam.getPrivacyMasks());
  if (!tracker || typeof tracker.captureLockedBoxesById !== 'function') {
    return;
  }
  const boxes = tracker.captureLockedBoxesById();
  if (boxes && Object.keys(boxes).length > 0) {
    cam.getPtz().rememberPresetMasks(presetToken, boxes);
  }
}

/**
 * Seeds cached per-preset dynamic privacy-mask boxes immediately when moving to `presetToken`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {string} presetToken - Target preset token.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function seedCachedMasksForPreset(cam, presetToken, now) {
  if (!isNumericPresetToken(presetToken)) {
    return;
  }
  const cached = cam.getPtz().getPresetMasks(presetToken);
  if (!cached) {
    return;
  }
  const tracker = /** @type {PtzMaskTrackerHooks|null} */ (cam.getPrivacyMasks());
  if (!tracker || typeof tracker.applyPresetMaskSeed !== 'function') {
    return;
  }
  if (tracker.applyPresetMaskSeed(cached, now) && orchestratorContext.frigate !== null) {
    void orchestratorContext.frigate
      .syncFrigateMotionMasks(getCams(), {
        forceResync: true,
        shuttingDown: isShuttingDown(),
      })
      .catch((err) => {
        log.debug(cam, 'preset Frigate mask sync failed: ' + formatErrorMessage(err));
      });
  }
}

/**
 * Returns true when `cam` has an active live session whose wake handshake succeeded or whose video is flowing.
 *
 * @param {Camera} cam - Target Camera instance.
 * @returns {boolean}
 */
function isSessionReadyForPtz(cam) {
  const session = cam.getSession();
  if (!session.isActiveLive() || !session.canBeginP2pStart() || session.isRtspRewaking()) {
    return false;
  }
  return session.hasActiveVideoFlow()
    ? true
    : orchestratorContext.isPtzSessionMarkedReady(cam.getScopeName(), session.getId());
}

/**
 * Queues a coalesced deferred PTZ command and wakes live video (`initiator = 'onvif-ptz'`) when `cam` is sleeping,
 * in cooldown, playing backfill, or still handshaking an in-flight P2P/RTSP wake.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {PtzDeferredCommand} cmd - Deferred command payload.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {PtzCommandOutcome|null} Queued outcome when deferred, or `null` when ready to run immediately.
 */
function wakeOrQueueIfAsleep(cam, cmd, now) {
  // Hybrid direct rtsp_url + serial cameras never wake HomeBase P2P video streams for PTZ commands.
  if (cam.isRtspDirect()) {
    return null;
  }
  const session = cam.getSession();
  if (isSessionReadyForPtz(cam)) {
    return null;
  }
  cam.getPtz().setDeferredCommand(cmd);
  if (session.isActiveLive()) {
    cam.extendActiveHold(now);
    return Object.freeze({ok: true, code: PTZ_RESULT_CODES.WAKING_QUEUED, queued: true});
  }
  if (session.isBackfillPlayback()) {
    stop(cam, 'backfill playback interrupted by live PTZ command', {
      preemptedByViewer: false,
      initiator: PTZ_INITIATOR,
    });
  }
  trigger(cam, {
    reason: PTZ_WAKE_REASON,
    ms: cam.getBaseHoldMs(),
    kind: WAKE_KINDS.VIEW,
    initiator: PTZ_INITIATOR,
  });
  return Object.freeze({ok: true, code: PTZ_RESULT_CODES.WAKING_QUEUED, queued: true});
}

/**
 * Converts an upstream `EufyActionResult` into a `PtzCommandOutcome`.
 *
 * @param {EufyActionResult} res - Upstream adapter result.
 * @returns {PtzCommandOutcome}
 */
function toPtzCommandOutcome(res) {
  if (res.ok) {
    return Object.freeze({ok: true, code: PTZ_RESULT_CODES.OK});
  }
  const code =
    res.errorCode === 'not_supported'
      ? PTZ_RESULT_CODES.PTZ_NOT_SUPPORTED
      : res.errorCode === 'invalid_value'
        ? PTZ_RESULT_CODES.INVALID_ARGUMENT
        : PTZ_RESULT_CODES.UPSTREAM_FAILED;
  return Object.freeze({
    ok: false,
    code,
    detail: res.detail || res.errorCode || 'PTZ RPC failed',
  });
}

/**
 * Cancels any active continuous step loop on `cam` immediately (`0` post-stop steps) and opens the settle window.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {PtzCommandOutcome}
 */
function stopMove(cam, now = Date.now()) {
  if (!cam) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.CAMERA_NOT_FOUND, detail: 'camera not found'});
  }
  const ptz = cam.getPtz();
  ptz.clearDeferredCommand();
  const loopState = orchestratorContext.cancelPtzLoopTimers(cam.getScopeName());
  if (ptz.isMoving()) {
    ptz.markMoveStopped(now, DEFAULT_PTZ_SETTLE_MS);
    schedulePostSettleNotification(cam, loopState, {epoch: loopState.epoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
  }
  return Object.freeze({ok: true, code: PTZ_RESULT_CODES.OK});
}

/**
 * Runs subsequent ACK-paced hold-to-move steps inside `loopState.stepTimer` up to `maxSteps` or `deadline`.
 *
 * @param {Camera} cam - Target Camera instance.
 * @param {PtzLoopState} loopState - Per-camera PTZ loop state.
 * @param {{
 *   epoch: number,
 *   stepIdx: number,
 *   directions: ReadonlyArray<string>,
 *   stepMs: number,
 *   maxSteps: number,
 *   deadline: number,
 * }} spec - Loop progression parameters.
 */
function scheduleNextContinuousStep(cam, loopState, spec) {
  const {epoch, stepIdx, directions, stepMs, maxSteps, deadline} = spec;
  if (loopState.epoch !== epoch || isShuttingDown()) {
    return;
  }
  const checkNow = Date.now();
  const liveLost = !cam.isRtspDirect() && !cam.getSession().isActiveLive();
  if (liveLost || stepIdx >= maxSteps || (deadline > 0 && checkNow >= deadline)) {
    cam.getPtz().markMoveStopped(checkNow, DEFAULT_PTZ_SETTLE_MS);
    schedulePostSettleNotification(cam, loopState, {epoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
    return;
  }
  loopState.stepTimer.after(stepMs, () => {
    if (loopState.epoch !== epoch || isShuttingDown()) {
      return;
    }
    const stepNow = Date.now();
    const timerLiveLost = !cam.isRtspDirect() && !cam.getSession().isActiveLive();
    if (timerLiveLost || (deadline > 0 && stepNow >= deadline)) {
      cam.getPtz().markMoveStopped(stepNow, DEFAULT_PTZ_SETTLE_MS);
      schedulePostSettleNotification(cam, loopState, {epoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
      return;
    }
    const ptzControl = getPtzControl();
    if (ptzControl === null || cam.getPtz().isBlockedByCriticalBattery(cam.getTelemetry(), cam.timers)) {
      cam.getPtz().markMoveStopped(stepNow, DEFAULT_PTZ_SETTLE_MS);
      schedulePostSettleNotification(cam, loopState, {epoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
      return;
    }
    const direction = directions[stepIdx % directions.length];
    if (!cam.isRtspDirect()) {
      cam.extendActiveHold(stepNow);
    }
    cam.getPtz().markMoveStarted(direction, stepNow);
    void ptzControl
      .ptzMove(cam, direction)
      .then((res) => {
        if (loopState.epoch !== epoch) {
          return;
        }
        if (!res.ok) {
          cam.getPtz().markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
          schedulePostSettleNotification(cam, loopState, {epoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
          return;
        }
        scheduleNextContinuousStep(cam, loopState, {...spec, stepIdx: stepIdx + 1});
      })
      .catch((err) => {
        if (loopState.epoch === epoch) {
          log.debug(cam, 'PTZ step RPC failed: ' + formatErrorMessage(err));
          cam.getPtz().markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
        }
      });
  });
}

/**
 * Starts an ACK-paced hold-to-move pan/tilt loop (`ContinuousMove`), waking a sleeping camera when needed.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {{ pan?: number, tilt?: number, timeoutMs?: number }} [velocity={}] - Signed velocity and optional timeout.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function startContinuousMove(cam, velocity = {}, now = Date.now()) {
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const pan = velocity.pan ?? 0;
  const tilt = velocity.tilt ?? 0;
  const timeoutMs = typeof velocity.timeoutMs === 'number' && velocity.timeoutMs > 0 ? velocity.timeoutMs : 0;
  const directions = resolveMoveDirections(pan, tilt);
  if (directions.length === 0) {
    return stopMove(targetCam, now);
  }
  const queued = wakeOrQueueIfAsleep(targetCam, {kind: 'continuous_move', pan, tilt, timeoutMs, at: now}, now);
  if (queued) {
    return queued;
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const ptz = targetCam.getPtz();
  rememberCurrentLocksForPreset(targetCam, ptz.getLastPresetToken());
  const loopState = orchestratorContext.cancelPtzLoopTimers(targetCam.getScopeName());
  const myEpoch = loopState.epoch;
  if (!targetCam.isRtspDirect()) {
    targetCam.extendActiveHold(now);
  }
  notifyDetectionMoveStarted(targetCam, now);

  const firstDir = directions[0];
  ptz.markMoveStarted(firstDir, now);
  const res = await ptzControl.ptzMove(targetCam, firstDir);
  if (!res.ok) {
    if (loopState.epoch === myEpoch) {
      ptz.markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
    }
    return toPtzCommandOutcome(res);
  }
  if (loopState.epoch === myEpoch) {
    const cfg = ptz.getConfig();
    scheduleNextContinuousStep(targetCam, loopState, {
      epoch: myEpoch,
      stepIdx: 1,
      directions,
      stepMs: cfg.stepMs,
      maxSteps: cfg.maxSteps,
      deadline: timeoutMs > 0 ? now + timeoutMs : 0,
    });
  }
  return Object.freeze({ok: true, code: PTZ_RESULT_CODES.OK});
}

/**
 * Executes a single discrete pan/tilt step (`RelativeMove` or REST `action: 'move'`).
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {string} direction - Direction (`left`, `right`, `up`, `down`, `rotate360`).
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function moveStep(cam, direction, now = Date.now()) {
  const dir = String(direction || '').trim();
  if (!VALID_STEP_DIRECTIONS.has(dir)) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.INVALID_ARGUMENT,
      detail: 'invalid PTZ direction: ' + dir,
    });
  }
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const queued = wakeOrQueueIfAsleep(targetCam, {kind: 'move', direction: dir, at: now}, now);
  if (queued) {
    return queued;
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const ptz = targetCam.getPtz();
  rememberCurrentLocksForPreset(targetCam, ptz.getLastPresetToken());
  const loopState = orchestratorContext.cancelPtzLoopTimers(targetCam.getScopeName());
  const myEpoch = loopState.epoch;
  if (!targetCam.isRtspDirect()) {
    targetCam.extendActiveHold(now);
  }
  notifyDetectionMoveStarted(targetCam, now);
  ptz.markMoveStarted(dir, now);

  const res = await ptzControl.ptzMove(targetCam, dir);
  if (loopState.epoch === myEpoch) {
    ptz.markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
    if (res.ok) {
      schedulePostSettleNotification(targetCam, loopState, {epoch: myEpoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
    }
  }
  return toPtzCommandOutcome(res);
}

/**
 * Executes a discrete `RelativeMove` along any non-zero pan and/or tilt axes without overwriting queued steps.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {{ pan?: number, tilt?: number }} [axes={}] - Signed pan and tilt translation components.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function moveRelative(cam, axes = {}, now = Date.now()) {
  const pan = axes.pan ?? 0;
  const tilt = axes.tilt ?? 0;
  const dirs = resolveMoveDirections(pan, tilt);
  if (dirs.length === 0) {
    return Object.freeze({ok: true, code: PTZ_RESULT_CODES.OK});
  }
  if (dirs.length === 1) {
    return moveStep(cam, dirs[0], now);
  }
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const queued = wakeOrQueueIfAsleep(targetCam, {kind: 'relative_move', pan, tilt, at: now}, now);
  if (queued) {
    return queued;
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const ptz = targetCam.getPtz();
  rememberCurrentLocksForPreset(targetCam, ptz.getLastPresetToken());
  const loopState = orchestratorContext.cancelPtzLoopTimers(targetCam.getScopeName());
  const myEpoch = loopState.epoch;
  if (!targetCam.isRtspDirect()) {
    targetCam.extendActiveHold(now);
  }
  notifyDetectionMoveStarted(targetCam, now);
  ptz.markMoveStarted(dirs[0], now);

  let res = await ptzControl.ptzMove(targetCam, dirs[0]);
  if (res.ok && loopState.epoch === myEpoch) {
    ptz.markMoveStarted(dirs[1], Date.now());
    res = await ptzControl.ptzMove(targetCam, dirs[1]);
  }
  if (loopState.epoch === myEpoch) {
    ptz.markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
    if (res.ok) {
      schedulePostSettleNotification(targetCam, loopState, {epoch: myEpoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
    }
  }
  return toPtzCommandOutcome(res);
}

/**
 * Moves `cam` to a numeric preset (`1..8`) or virtual preset (`calibrate`, `rotate360`), seeding cached masks.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {string|number} token - Preset token.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function gotoPreset(cam, token, now = Date.now()) {
  const cleanToken = String(token ?? '').trim();
  const isVirtual = cleanToken === PTZ_VIRTUAL_TOKENS.CALIBRATE || cleanToken === PTZ_VIRTUAL_TOKENS.ROTATE_360;
  if (!cleanToken || (!isVirtual && !isNumericPresetToken(cleanToken))) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.INVALID_ARGUMENT,
      detail: 'invalid preset token: ' + cleanToken,
    });
  }
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const queued = wakeOrQueueIfAsleep(targetCam, {kind: 'preset', token: cleanToken, at: now}, now);
  if (queued) {
    return queued;
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const ptz = targetCam.getPtz();
  rememberCurrentLocksForPreset(targetCam, ptz.getLastPresetToken());
  const loopState = orchestratorContext.cancelPtzLoopTimers(targetCam.getScopeName());
  const myEpoch = loopState.epoch;
  if (!targetCam.isRtspDirect()) {
    targetCam.extendActiveHold(now);
  }
  notifyDetectionMoveStarted(targetCam, now);
  seedCachedMasksForPreset(targetCam, cleanToken, now);

  const res = await ptzControl.ptzGotoPreset(targetCam, cleanToken);
  if (res.ok && loopState.epoch === myEpoch) {
    ptz.markPresetReached(cleanToken, Date.now(), DEFAULT_PTZ_SETTLE_MS);
    schedulePostSettleNotification(targetCam, loopState, {epoch: myEpoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
  }
  return toPtzCommandOutcome(res);
}

/**
 * Saves the camera's current pan/tilt orientation into numeric preset slot `1..8` and snapshots active mask boxes.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {{ token?: string, name?: string }} [spec={}] - Optional requested preset token and display name.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function savePreset(cam, spec = {}, now = Date.now()) {
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const reqToken = typeof spec.token === 'string' ? spec.token.trim() : '';
  if (reqToken && !isNumericPresetToken(reqToken)) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.INVALID_ARGUMENT,
      detail: 'invalid preset token: ' + reqToken,
    });
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const ptz = targetCam.getPtz();
  const slot = ptz.allocatePresetToken(reqToken);
  if (!targetCam.isRtspDirect() && targetCam.getSession().isActiveLive()) {
    targetCam.extendActiveHold(now);
  }
  const res = await ptzControl.ptzSavePreset(targetCam, slot);
  if (!res.ok) {
    return toPtzCommandOutcome(res);
  }
  const preset = ptz.recordSavedPreset(slot, spec.name);
  ptz.markPresetReached(slot, now, 0);
  rememberCurrentLocksForPreset(targetCam, slot);
  return Object.freeze({ok: true, code: PTZ_RESULT_CODES.OK, preset});
}

/**
 * Deletes saved numeric preset slot `token` (`1..8`).
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {string|number} token - Preset token (`1..8`).
 * @returns {Promise<PtzCommandOutcome>}
 */
async function deletePreset(cam, token) {
  const cleanToken = String(token ?? '').trim();
  if (!isNumericPresetToken(cleanToken)) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.INVALID_ARGUMENT,
      detail: 'invalid preset token: ' + cleanToken,
    });
  }
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const res = await ptzControl.ptzDeletePreset(targetCam, cleanToken);
  if (res.ok) {
    targetCam.getPtz().removeSavedPreset(cleanToken);
  }
  return toPtzCommandOutcome(res);
}

/**
 * Runs pan/tilt motor calibration on `cam`, waking the camera first if asleep.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function calibrate(cam, now = Date.now()) {
  const rejected = validatePtzPreconditions(cam);
  if (rejected) {
    return rejected;
  }
  const targetCam = /** @type {Camera} */ (cam);
  const queued = wakeOrQueueIfAsleep(targetCam, {kind: 'calibrate', at: now}, now);
  if (queued) {
    return queued;
  }
  const ptzControl = getPtzControl();
  if (ptzControl === null) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.EUFY_DISCONNECTED, detail: 'PTZ control unavailable'});
  }
  const loopState = orchestratorContext.cancelPtzLoopTimers(targetCam.getScopeName());
  const myEpoch = loopState.epoch;
  if (!targetCam.isRtspDirect()) {
    targetCam.extendActiveHold(now);
  }
  notifyDetectionMoveStarted(targetCam, now);

  const res = await ptzControl.ptzCalibrate(targetCam);
  if (res.ok && loopState.epoch === myEpoch) {
    targetCam.getPtz().markPresetReached(PTZ_VIRTUAL_TOKENS.CALIBRATE, Date.now(), DEFAULT_PTZ_SETTLE_MS);
    schedulePostSettleNotification(targetCam, loopState, {epoch: myEpoch, settleMs: DEFAULT_PTZ_SETTLE_MS});
  }
  return toPtzCommandOutcome(res);
}

/**
 * Recalls the camera's configured/runtime `home_preset`.
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function gotoHome(cam, now = Date.now()) {
  if (!cam) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.CAMERA_NOT_FOUND, detail: 'camera not found'});
  }
  const home = cam.getPtz().getHomePreset();
  if (home === null) {
    return Object.freeze({
      ok: false,
      code: PTZ_RESULT_CODES.INVALID_ARGUMENT,
      detail: 'home_preset is not configured',
    });
  }
  return gotoPreset(cam, String(home), now);
}

/**
 * Saves the camera's current pose as its runtime home preset (`SetHomePosition`).
 *
 * @param {Camera|null|undefined} cam - Target Camera instance.
 * @param {string} [requestedToken=''] - Optional preset slot (`1..8`).
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Promise<PtzCommandOutcome>}
 */
async function setHomePosition(cam, requestedToken = '', now = Date.now()) {
  if (!cam) {
    return Object.freeze({ok: false, code: PTZ_RESULT_CODES.CAMERA_NOT_FOUND, detail: 'camera not found'});
  }
  const fallbackSlot = String(cam.getPtz().getHomePreset() || MIN_PTZ_PRESETS);
  const slot = requestedToken.trim() || fallbackSlot;
  const saved = await savePreset(cam, {token: slot, name: 'Home'}, now);
  if (saved.ok && saved.preset) {
    cam.getPtz().setHomePreset(saved.preset.token);
  }
  return saved;
}

/**
 * Replays any coalesced deferred Wake-on-PTZ command once `cam`'s live stream becomes ready.
 *
 * @param {Camera} cam - Camera whose live stream is ready.
 */
function handlePtzLiveReady(cam) {
  const ptz = cam.getPtz();
  if (!ptz.hasDeferredCommand() || isShuttingDown() || !isSessionReadyForPtz(cam)) {
    return;
  }
  const cmd = ptz.consumeDeferredCommand();
  if (!cmd) {
    return;
  }
  const dispatch = () => {
    switch (cmd.kind) {
      case 'continuous_move':
        return startContinuousMove(cam, {pan: cmd.pan, tilt: cmd.tilt, timeoutMs: cmd.timeoutMs});
      case 'move':
        return moveStep(cam, cmd.direction || '');
      case 'relative_move':
        return moveRelative(cam, {pan: cmd.pan, tilt: cmd.tilt});
      case 'preset':
        return gotoPreset(cam, cmd.token || '');
      case 'calibrate':
        return calibrate(cam);
      case 'home':
        return gotoHome(cam);
      default:
        return Promise.resolve(Object.freeze({ok: false, code: PTZ_RESULT_CODES.INVALID_ARGUMENT}));
    }
  };
  void dispatch().catch((err) => {
    log.debug(cam, 'deferred Wake-on-PTZ command failed: ' + formatErrorMessage(err));
  });
}

/**
 * Cancels active PTZ timers on `cam` during session stop and returns an optional `home_preset` auto-park RPC thunk
 * when a live session ends naturally while panned away from home.
 *
 * @param {Camera} cam - Stopping Camera instance.
 * @param {PtzSessionStopMeta} meta - Session stop metadata.
 * @returns {(() => Promise<void>)|null}
 */
function handlePtzSessionStopping(cam, meta) {
  orchestratorContext.cancelPtzLoopTimers(cam.getScopeName());
  orchestratorContext.clearPtzSessionReady(cam.getScopeName());
  if (meta.closedMode === STREAM_MODES.DOWNLOAD) {
    return null;
  }
  const ptz = cam.getPtz();
  ptz.clearDeferredCommand();
  if (ptz.isMoving()) {
    ptz.markMoveStopped(Date.now(), DEFAULT_PTZ_SETTLE_MS);
  }
  const isNaturalStop =
    cam.usesEufyWs() &&
    !isShuttingDown() &&
    isPlatformReady() &&
    !meta.preemptedByViewer &&
    !meta.wokeWithoutDeviceReply &&
    !meta.initiator.startsWith('error/') &&
    !meta.initiator.startsWith('bridge-arbitrator') &&
    !cam.getTelemetry().isDeviceOffline();
  const ptzControl = getPtzControl();
  if (
    !isNaturalStop ||
    ptzControl === null ||
    !ptz.shouldAutoParkHome() ||
    ptz.isBlockedByCriticalBattery(cam.getTelemetry(), cam.timers)
  ) {
    return null;
  }
  const homePreset = ptz.getHomePreset();
  if (homePreset === null) {
    return null;
  }
  const homeToken = String(homePreset);
  ptz.markPresetReached(homeToken, Date.now(), DEFAULT_PTZ_SETTLE_MS);
  return async () => {
    log.info(cam, 'auto-parking PTZ to home preset ' + homeToken + ' before sleep');
    await ptzControl.ptzGotoPreset(cam, homeToken);
  };
}

/**
 * Registers the Session PTZ Coordinator's live-ready and pre-stop hooks on `orchestratorContext`.
 *
 * @param {boolean} [asDefault=false] - Whether to record as baseline defaults across `reset()`.
 */
function registerPtzSessionHooks(asDefault = false) {
  orchestratorContext.registerPtzLifecycleHooks(
    {
      onLiveReady: handlePtzLiveReady,
      onSessionStopping: handlePtzSessionStopping,
    },
    asDefault
  );
}

module.exports = {
  PTZ_RESULT_CODES,
  resolveMoveDirections,
  startContinuousMove,
  stopMove,
  moveStep,
  moveRelative,
  gotoPreset,
  savePreset,
  deletePreset,
  calibrate,
  gotoHome,
  setHomePosition,
  registerPtzSessionHooks,
};
