// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Public facade for the vendor-agnostic session lifecycle modules under src/session/.
 */
'use strict';

const {
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  configureOrchestratorPorts,
  registerArbitrator,
  getMedia,
  getActiveStationTransitionCount,
  waitForStationTransitions,
} = require('./context');
const {wakeCameraExternal, trigger, stop} = require('./wake');
const {arbitrate} = require('./arbitrator');
const {processBackfillQueue} = require('./backfill');
const {handleRtspStreamDropped} = require('./livestream-events');
const {onEvent} = require('./event-router');
const {runHousekeepingTick, startHousekeepingLoop, stopHousekeepingLoop} = require('./housekeeping');
const {
  PTZ_RESULT_CODES,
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
} = require('./ptz');
const {PTZ_HANDLERS, createSessionManager} = require('./manager');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("./context").OrchestratorDeps} OrchestratorDeps */

/**
 * Initializes the orchestrator with the active camera collection, shutdown state accessor, and optional ports.
 * Call `configureOrchestratorPorts({eufyPlatform})` afterward for Eufy cameras; defaults to `null`.
 *
 * @param {Camera[]} cameraList - Configured Camera instances.
 * @param {Map<string, Camera>} serialMap - Map of serial -> Camera instance.
 * @param {[shuttingDownGetter?: () => boolean, ports?: OrchestratorDeps]} rest - Shutdown getter and optional ports.
 */
function initOrchestrator(cameraList, serialMap, ...rest) {
  const [shuttingDownGetter, ports] = rest;
  registerArbitrator(arbitrate, true);
  registerPtzSessionHooks(true);
  configureOrchestratorContext(cameraList, serialMap, shuttingDownGetter);
  if (ports !== undefined) {
    configureOrchestratorPorts(ports);
  }
  orchestratorContext.resetStationOrchestration();
  getMedia().bindRtspDropHandler(handleRtspStreamDropped);
}

module.exports = {
  OrchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorPorts,
  initOrchestrator,
  createSessionManager,
  getActiveStationTransitionCount,
  waitForStationTransitions,
  wakeCameraExternal,
  trigger,
  stop,
  arbitrate,
  onEvent,
  handleRtspStreamDropped,
  processBackfillQueue,
  runHousekeepingTick,
  startHousekeepingLoop,
  stopHousekeepingLoop,
  PTZ_RESULT_CODES,
  ptzHandlers: PTZ_HANDLERS,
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
};
