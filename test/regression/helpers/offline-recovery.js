// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Offline battery-swap and HomeBase recovery camera + WebSocket fixture for regression tests.
 */
'use strict';

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');

const {Camera} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {configureEncoderHooks} = require('../../../src/media/encoder');
const {configureDecoderHooks, setDecoderStopHandler, setRtspDropHandler} = require('../../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  eufySession,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
  resetEufyWsSession,
} = require('../../../src/adapters/eufy/eufy-ws');
const {resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {resetFrigateMasksHooks} = require('../../../src/adapters/frigate/masks');
const {resetGo2rtcViewerHooks} = require('../../../src/adapters/go2rtc/viewers');
const {configureOrchestratorPorts, initOrchestrator, resetOrchestratorContext} = require('../../../src/session');

/**
 * Builds fresh online/offline cameras and a mock Eufy recovery WebSocket for telemetry and orchestrator tests.
 *
 * @returns {Promise<{
 *   onlineCam1: Camera,
 *   onlineCam2: Camera,
 *   offlineDoorbell: Camera,
 *   cams: Camera[],
 *   bySerial: Map<string, Camera>,
 *   sentCommands: string[],
 *   resumedCams: string[],
 *   wsInstance: {
 *     readyState: number,
 *     handlers: Map<string, Function>,
 *     send: (raw: string, cb?: Function) => void,
 *     close: () => void
 *   }|null,
 *   armStopNotRunningOnce: () => void,
 *   dispose: () => void
 * }>}
 */
async function createOfflineRecoveryHarness() {
  const onlineCam1 = new Camera({
    serial: 'T8161T0000000000',
    name: 'driveway',
    mode: 'rtsp',
    station_serial: 'T8030P0000000000',
  });
  const onlineCam2 = new Camera({
    serial: 'T8161T1111111111',
    name: 'backyard',
    mode: 'rtsp',
    station_serial: 'T8030P0000000000',
  });
  const offlineDoorbell = new Camera({
    serial: 'T8214T2222222222',
    name: 'doorbell',
    mode: 'backfill',
    station_serial: 'T8030P0000000000',
  });
  const cams = [onlineCam1, onlineCam2, offlineDoorbell];
  const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

  onlineCam1.applyTelemetryProperties({state: 1, battery: 100, wifiRssi: -70}, false);
  onlineCam2.applyTelemetryProperties({state: 1, battery: 95, wifiRssi: -71}, false);
  offlineDoorbell.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
  offlineDoorbell.pauseEncoderForOffline();

  /** @type {string[]} */
  const sentCommands = [];
  /** @type {string[]} */
  const resumedCams = [];
  let stopNotRunningOnce = false;

  class RecoveryWs {
    constructor() {
      this.readyState = 1;
      this.handlers = new Map();
    }
    /**
     * @param {string} ev - Event name.
     * @param {Function} fn - Listener callback.
     */
    on(ev, fn) {
      this.handlers.set(ev, fn);
    }
    /**
     * @param {string} raw - Outbound JSON payload.
     * @param {Function} [cb] - Optional send callback.
     */
    send(raw, cb) {
      const msg = JSON.parse(raw);
      sentCommands.push(msg.command);
      if (cb) cb();
      const msgHandler = this.handlers.get('message');
      if (!msgHandler) return;
      queueMicrotask(() => {
        if (msg.command === 'start_listening') {
          msgHandler(
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {state: {devices: []}}})
          );
        } else if (msg.command === 'device.get_properties') {
          const isDoorbell = msg.serialNumber === offlineDoorbell.getSerial();
          const properties = isDoorbell
            ? {state: {value: 3}, battery: {value: 100}, wifiRssi: {value: -100}}
            : {state: {value: 1}, battery: {value: 100}, wifiRssi: {value: -70}};
          msgHandler(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {properties}}));
        } else if (msg.command === 'device.stop_livestream' && stopNotRunningOnce) {
          stopNotRunningOnce = false;
          msgHandler(
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: false,
              errorCode: 'device_livestream_not_running',
            })
          );
        } else {
          msgHandler(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        }
      });
    }
    close() {
      this.readyState = 3;
      const closeHandler = this.handlers.get('close');
      if (closeHandler) {
        closeHandler();
      }
    }
  }

  /** @type {RecoveryWs|null} */
  let wsInstance = null;
  initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
  configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
  configureEufyClientHooks({
    cams,
    bySerial,
    isShuttingDown: () => false,
    onDeviceOnlineResume: (cam) => resumedCams.push(cam.getName()),
    WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
      /** @type {unknown} */ (
        function MockRecoveryWs() {
          wsInstance = new RecoveryWs();
          return wsInstance;
        }
      )
    ),
  });
  connectWs();
  configureEufyClientHooks({isShuttingDown: () => true});
  const activeWs = /** @type {RecoveryWs} */ (/** @type {unknown} */ (wsInstance));
  const msgHandler = activeWs.handlers.get('message');
  if (msgHandler) {
    await msgHandler(JSON.stringify({type: 'version', maxSchemaVersion: 21}));
  }

  offlineDoorbell.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
  offlineDoorbell.pauseEncoderForOffline();
  sentCommands.length = 0;
  resumedCams.length = 0;
  // Clear cooldown consumed by the setup handshake poll so callers start with a fresh offline camera.
  eufySession.clearPollRefreshCooldown();

  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const cam of cams) {
      cam.clearApiWakeTimer();
      const timer = cam.getEventFiling().getTimer();
      if (timer) {
        clearTimeout(timer);
        cam.getEventFiling().setTimer(null);
      }
      cam.clearPendingBackfill();
    }
    stopWsClient();
    if (wsInstance && wsInstance.readyState === 1) {
      wsInstance.close();
    }
    wsInstance = null;
    resetEufyWsSession();
    resetOrchestratorContext();
    configureEncoderHooks({spawn: null, onEncoderDrop: null, isShuttingDown: () => false});
    configureDecoderHooks({spawn: null});
    setDecoderStopHandler(null);
    setRtspDropHandler(null);
    resetFrigateClientHooks();
    resetFrigateMasksHooks();
    resetGo2rtcViewerHooks();
    stations.resetRecovery();
    stations.resetOrchestration();
  };

  return {
    onlineCam1,
    onlineCam2,
    offlineDoorbell,
    cams,
    bySerial,
    sentCommands,
    resumedCams,
    wsInstance,
    armStopNotRunningOnce: () => {
      stopNotRunningOnce = true;
    },
    dispose,
  };
}

module.exports = {
  createOfflineRecoveryHarness,
};
