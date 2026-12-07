// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Encapsulated stream orchestrator runtime context: configured camera list, serial map,
 * shutdown predicate, arbitrator wiring, per-station transition promises, housekeeping
 * loop/error gate, offline encoder resumption, and shared timing/initiator constants.
 */
'use strict';

const {log} = require('../../logger');
const {ERROR_RTSP_WAKE_TIMEOUT_INITIATOR, ERROR_WATCHDOG_TIMEOUT_INITIATOR} = require('../../domain/camera/states');
const {stations} = require('../../domain/station');
const {ManagedTimer} = require('../../domain/timers');
const {renderCameraCards} = require('../../overlay/card-renderer');
const {pushFrameToEncoder, startEncoder} = require('../../media/encoder');
const {EpisodeLogGate} = require('../upstream-health');
const {noteStationActivity} = require('../eufy-client');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../domain/station").StationRegistry} StationRegistry */

const STATION_WAKE_PACING_MS = 2500;
const P2P_STOP_SETTLE_MS = 250;
const DEFAULT_EXTERNAL_WAKE_EVENT = 'motion detected';
const MIN_EVENT_VIDEO_DURATION_MS = 10000;
const MS_PER_SECOND = 1000;
const HOUSEKEEPING_ERROR_LOG_COOLDOWN_MS = 30000;
const MAX_HOUSEKEEPING_ERROR_KEYS = 64;

const STOP_INITIATORS = Object.freeze({
  TIMER: 'bridge-timer',
  MAX_LIMIT: 'bridge-max-limit',
  VIEW_LIMIT: 'bridge-view-limit',
  RTSP_WAKE_TIMEOUT: ERROR_RTSP_WAKE_TIMEOUT_INITIATOR,
  WATCHDOG_TIMEOUT: ERROR_WATCHDOG_TIMEOUT_INITIATOR,
});

const DEFAULT_SHUTTING_DOWN_FN = () => false;
const NOOP_ARBITRATE_FN = () => {};

/**
 * Encapsulates mutable orchestrator state: camera list, serial map, shutdown predicate,
 * stream arbitrator callback, per-station transitions, and housekeeping loop/error gate.
 */
class OrchestratorContext {
  /**
   * @param {{
   *   cams?: Camera[],
   *   bySerial?: Map<string, Camera>,
   *   isShuttingDown?: () => boolean,
   *   arbitrate?: (now?: number) => void,
   *   stationRegistry?: StationRegistry,
   * }} [options={}] - Optional initial context wiring.
   */
  constructor(options = {}) {
    /** @type {StationRegistry} */
    this.stationRegistry = options && options.stationRegistry ? options.stationRegistry : stations;
    /** @type {Camera[]} */
    this.cams = [];
    /** @type {Map<string, Camera>} */
    this.bySerial = new Map();
    /** @type {() => boolean} */
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    /** @type {(now?: number) => void} */
    this.defaultArbitrateFn =
      options && typeof options.arbitrate === 'function' ? options.arbitrate : NOOP_ARBITRATE_FN;
    /** @type {(now?: number) => void} */
    this.arbitrateFn = this.defaultArbitrateFn;
    this.housekeepingTimer = new ManagedTimer();
    this.housekeepingErrorGate = new EpisodeLogGate({
      maxKeys: MAX_HOUSEKEEPING_ERROR_KEYS,
      cooldownMs: HOUSEKEEPING_ERROR_LOG_COOLDOWN_MS,
    });
    this.driverOutageLogGate = new EpisodeLogGate();
    this.pushOutageWarned = false;

    if (options && Object.keys(options).length > 0) {
      this.configure(options.cams, options.bySerial, options.isShuttingDown);
    }
  }

  /** @returns {boolean} */
  isShuttingDown() {
    return this.isShuttingDownFn();
  }

  /**
   * Configures the active camera collection, serial index, and shutdown state getter.
   *
   * @param {Camera[]} [cameraList=[]] - Configured Camera instances.
   * @param {Map<string, Camera>} [serialMap=new Map()] - Map of serial -> Camera instance.
   * @param {() => boolean} [shuttingDownGetter] - Function returning true when shutting down.
   */
  configure(cameraList = [], serialMap = new Map(), shuttingDownGetter) {
    this.cams = Array.isArray(cameraList) ? cameraList : [];
    this.bySerial = serialMap instanceof Map ? serialMap : new Map();
    this.isShuttingDownFn = typeof shuttingDownGetter === 'function' ? shuttingDownGetter : DEFAULT_SHUTTING_DOWN_FN;
    this.resetDriverOutageLogState();
  }

  /**
   * Registers the stream arbitration entry point without circular module imports.
   *
   * @param {(now?: number) => void} fn - Arbitrator callback.
   * @param {boolean} [asDefault=false] - Whether to record `fn` as the baseline default for reset().
   */
  registerArbitrator(fn, asDefault = false) {
    const resolved = typeof fn === 'function' ? fn : NOOP_ARBITRATE_FN;
    if (asDefault) {
      this.defaultArbitrateFn = resolved;
    }
    this.arbitrateFn = resolved;
  }

  /**
   * Runs the registered stream arbitrator when wired.
   *
   * @param {number} [now] - Optional current epoch timestamp in milliseconds.
   */
  invokeArbitrate(now) {
    this.arbitrateFn(now);
  }

  /**
   * Resets cameras, serial map, shutdown predicate, housekeeping timer/errors, and station orchestration,
   * restoring the baseline default arbitrator callback.
   */
  reset() {
    this.stopHousekeepingLoop();
    this.resetHousekeepingErrors();
    this.resetDriverOutageLogState();
    this.cams = [];
    this.bySerial = new Map();
    this.isShuttingDownFn = DEFAULT_SHUTTING_DOWN_FN;
    this.arbitrateFn = this.defaultArbitrateFn;
    this.resetStationOrchestration();
  }

  /** @returns {Camera[]} */
  getCams() {
    return this.cams;
  }

  /**
   * @param {string} serial - Camera hardware serial number.
   * @returns {Camera|undefined}
   */
  findCameraBySerial(serial) {
    return this.bySerial.get(serial);
  }

  /**
   * Resets orchestrator transition locks, wake pacing, and backfill queues across this context's stations.
   */
  resetStationOrchestration() {
    this.stationRegistry.resetOrchestration();
  }

  /** @returns {number} */
  getActiveStationTransitionCount() {
    return this.stationRegistry.activeTransitionCount();
  }

  /** @returns {Promise<void>} */
  waitForStationTransitions() {
    return this.stationRegistry.waitForTransitions();
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @returns {Promise<void>}
   */
  getStationTransition(cam) {
    return this.stationRegistry.get(cam.getStationKey()).getTransition();
  }

  /**
   * @param {Camera} cam - Camera domain instance.
   * @param {Promise<unknown>} p - Teardown transition promise.
   */
  setStationTransition(cam, p) {
    this.stationRegistry.get(cam.getStationKey()).trackTransition(p);
  }

  /**
   * Starts the periodic housekeeping loop.
   *
   * @param {number} intervalMs - Loop interval in milliseconds.
   * @param {() => void} onTick - Tick callback.
   */
  startHousekeepingLoop(intervalMs, onTick) {
    this.housekeepingTimer.every(intervalMs, onTick);
  }

  /**
   * Stops the periodic housekeeping loop.
   */
  stopHousekeepingLoop() {
    this.housekeepingTimer.clear();
  }

  /**
   * Clears per-step housekeeping error rate-limit state.
   */
  resetHousekeepingErrors() {
    this.housekeepingErrorGate.reset();
  }

  /**
   * Evaluates rate-limited housekeeping error logging for `key` at `now`.
   *
   * @param {string} key - Scope and step key (`<scope>:<step>`).
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {Readonly<{allowed: boolean, suppressed: number}>}
   */
  evaluateHousekeepingError(key, now) {
    return this.housekeepingErrorGate.evaluate(key, {now});
  }

  /**
   * Resets deduplicated cloud-driver and push-channel outage log gates.
   */
  resetDriverOutageLogState() {
    this.driverOutageLogGate.reset();
    this.pushOutageWarned = false;
  }

  /**
   * Returns true once per cloud-driver disconnect episode until cleared by `clearDriverDisconnectLog()`.
   *
   * @returns {boolean}
   */
  acquireDriverDisconnectLog() {
    return this.driverOutageLogGate.acquire('driver');
  }

  /**
   * Re-arms the cloud-driver disconnect log gate when the cloud driver reconnects.
   */
  clearDriverDisconnectLog() {
    this.driverOutageLogGate.clearKey('driver');
  }

  /**
   * Returns true once per push-channel disconnect episode until cleared by `consumePushRecoveryLog()`.
   *
   * @returns {boolean}
   */
  acquirePushDisconnectLog() {
    this.pushOutageWarned = true;
    return this.driverOutageLogGate.acquire('push');
  }

  /**
   * Clears the push-channel disconnect gate and returns true if a prior disconnect was recorded.
   *
   * @returns {boolean}
   */
  consumePushRecoveryLog() {
    const hadOutage = this.pushOutageWarned;
    this.pushOutageWarned = false;
    this.driverOutageLogGate.clearKey('push');
    return hadOutage;
  }
}

const orchestratorContext = new OrchestratorContext();
const resetOrchestratorContext = () => orchestratorContext.reset();
/**
 * @param {Camera[]} [cameraList] - Configured Camera instances.
 * @param {Map<string, Camera>} [serialMap] - Map of serial -> Camera instance.
 * @param {() => boolean} [shuttingDownGetter] - Shutdown predicate.
 */
const configureOrchestratorContext = (cameraList, serialMap, shuttingDownGetter) =>
  orchestratorContext.configure(cameraList, serialMap, shuttingDownGetter);
/**
 * @param {(now?: number) => void} fn - Arbitrator callback.
 * @param {boolean} [asDefault=false] - Whether to record as baseline default.
 */
const registerArbitrator = (fn, asDefault = false) => orchestratorContext.registerArbitrator(fn, asDefault);
/** @param {number} [now] */
const invokeArbitrate = (now) => orchestratorContext.invokeArbitrate(now);
const getCams = () => orchestratorContext.getCams();
/** @param {string} serial @returns {Camera|undefined} */
const findCameraBySerial = (serial) => orchestratorContext.findCameraBySerial(serial);
const isShuttingDown = () => orchestratorContext.isShuttingDown();
const getActiveStationTransitionCount = () => orchestratorContext.getActiveStationTransitionCount();
const waitForStationTransitions = () => orchestratorContext.waitForStationTransitions();
/** @param {Camera} cam @returns {Promise<void>} */
const getStationTransition = (cam) => orchestratorContext.getStationTransition(cam);
/**
 * @param {Camera} cam - Camera domain instance.
 * @param {Promise<unknown>} p - Teardown transition promise.
 */
const setStationTransition = (cam, p) => orchestratorContext.setStationTransition(cam, p);

/**
 * Clears any offline/wake-timeout state on a camera when a live hardware event or video packet
 * arrives and restarts its persistent FFmpeg encoder if it was paused while offline.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {string} reason - Event or packet source that proved the camera is online.
 */
function resumeOfflineCameraIfNeeded(cam, reason) {
  noteStationActivity(cam.getStationSerial());
  const telemetry = cam.getTelemetry();
  const wasOffline = telemetry.isDeviceOffline();
  telemetry.markDeviceOnline();
  if (wasOffline || cam.shouldResumeOfflineEncoder()) {
    log.info(cam, 'camera is back online (' + reason + '), resuming RTSP encoder');
    renderCameraCards(cam);
    startEncoder(cam);
    pushFrameToEncoder(cam);
  }
}

module.exports = {
  STATION_WAKE_PACING_MS,
  P2P_STOP_SETTLE_MS,
  DEFAULT_EXTERNAL_WAKE_EVENT,
  MIN_EVENT_VIDEO_DURATION_MS,
  MS_PER_SECOND,
  STOP_INITIATORS,
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  registerArbitrator,
  invokeArbitrate,
  getCams,
  findCameraBySerial,
  isShuttingDown,
  getActiveStationTransitionCount,
  waitForStationTransitions,
  getStationTransition,
  setStationTransition,
  resumeOfflineCameraIfNeeded,
};
