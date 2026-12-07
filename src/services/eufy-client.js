// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Public facade for the Eufy WebSocket RPC client, HomeBase station P2P recovery,
 * and camera telemetry/property synchronization modules under src/services/eufy/.
 */
'use strict';

const {
  EufyWsSession,
  eufySession,
  resetEufyWsSession,
  configureEufyClientHooks,
  isWsReady,
  isInitialTelemetryLoaded,
  isWsSettledForEvents,
  canRunStartupProbeNow,
  parseInboundWsMessage,
  formatRpcError,
  call,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
} = require('./eufy/ws-transport');
const {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  refreshCameraRtspProperties,
  setCameraProperty,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
} = require('./eufy/telemetry-sync');
const {
  isStationRecycling,
  updateStationHealth,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  cycleRtspStreamProperty,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  recordStationWakeTimeout,
  scheduleStationReconnect,
  recoverDriverAndStations,
  ensureInitialDriverAndStationsConnected,
} = require('./eufy/station-recovery');

eufySession.registerSubsystems(
  {
    onEnsureInitialConnected: ensureInitialDriverAndStationsConnected,
    onFetchAllTelemetry: fetchAllCameraTelemetry,
    onApplyDeviceProperties: applyDeviceProperties,
    onRecoverDriverAndStations: recoverDriverAndStations,
  },
  true
);

module.exports = {
  EufyWsSession,
  resetEufyWsSession,
  configureEufyClientHooks,
  isWsReady,
  isInitialTelemetryLoaded,
  isWsSettledForEvents,
  canRunStartupProbeNow,
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  parseInboundWsMessage,
  formatRpcError,
  call,
  refreshCameraRtspProperties,
  setCameraProperty,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  ensureStationReadyForP2pRetry,
  cycleRtspStreamProperty,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  isStationRecycling,
  recoverUnresponsiveStation,
  recordStationWakeTimeout,
  noteStationActivity,
  scheduleStationReconnect,
  updateStationHealth,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
};
