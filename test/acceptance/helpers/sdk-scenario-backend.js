// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Acceptance-scenario backend adapter wrapping a real EufySdkPlatform over an in-memory
 * ha-eufy-sdk-bridge WebSocket and fake HTTP fetch responder for dual-adapter parity tests.
 */
'use strict';

const {flushAsync} = require('../../helpers/async');
const {EufySdkPlatform} = require('../../../src/adapters/eufy/eufy-sdk');
const {SDK_EVENT_TRIGGERS} = require('../../../src/adapters/eufy/eufy-sdk/sdk-protocol');
const {isFrigateConnected, getCameraPrivacyMaskSyncSummary} = require('../../../src/adapters/frigate');
const {isGo2rtcConnected} = require('../../../src/adapters/go2rtc/viewers');

/** @typedef {import('../../../src/domain/camera').Camera} Camera */
/** @typedef {import('../../../src/session/context').SessionPlatformPort} SessionPlatformPort */
/** @typedef {import('../../../src/adapters/eufy/contract').EufyPlatformCapabilities} EufyPlatformCapabilities */
/** @typedef {import('../../../src/api/payloads').StatusSources} StatusSources */
/** @typedef {import('./scenario-driver').CapturedWsRpc} CapturedWsRpc */
/** @typedef {import('./scenario-driver').WsCommandResponder} WsCommandResponder */

const QUICK_FLUSH_TURNS = 6;
const SDK_SCENARIO_WS_URL = 'ws://127.0.0.1:3000/ws';
const SDK_SCHEMA_VERSION = 1;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

/** @type {Readonly<Record<string, string>>} */
const CANONICAL_TO_SDK_EVENT = Object.freeze({
  ...Object.fromEntries(Object.entries(SDK_EVENT_TRIGGERS).map(([sdkEv, canonical]) => [canonical, sdkEv])),
  'doorbell rings': 'doorbellPress',
  'package detected': 'packageDelivered',
  'property changed': 'propertyChanged',
  'battery level': 'batteryLevel',
  'ptz notify': 'ptzNotify',
});

/**
 * Returns true when `value` is a non-null, non-array object.
 *
 * @param {unknown} value - Candidate value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Creates a Response-like in-memory HTTP reply for `EufySdkSession` fetches.
 *
 * @param {number} status - HTTP status code.
 * @param {unknown} payload - JSON response payload.
 * @returns {Response}
 */
function makeJsonResponse(status, payload) {
  const textBody = JSON.stringify(payload);
  return /** @type {Response} */ (
    /** @type {unknown} */ ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (/** @type {string} */ key) =>
          key.toLowerCase() === 'content-type'
            ? 'application/json'
            : key.toLowerCase() === 'content-length'
              ? String(Buffer.byteLength(textBody, 'utf8'))
              : null,
      },
      async text() {
        return textBody;
      },
      async json() {
        return payload;
      },
    })
  );
}

/**
 * Adapts an `EufySdkPlatform` to `SessionPlatformPort` matching `src/app/wiring.js`.
 *
 * @param {EufySdkPlatform} sdkPlatform - Real EufySdkPlatform instance.
 * @returns {NonNullable<SessionPlatformPort>}
 */
function adaptSdkSessionPlatform(sdkPlatform) {
  return Object.freeze({
    isReady: () => sdkPlatform.isReady(),
    isInitialTelemetryLoaded: () => sdkPlatform.isInitialTelemetryLoaded(),
    isSettledForEvents: (now, settleMs) => sdkPlatform.isSettledForEvents(now, settleMs),
    canRunStartupProbeNow: (now, readyDelayMs) => sdkPlatform.canRunStartupProbeNow(now, readyDelayMs),
    isCloudDriverOffline: () => sdkPlatform.isCloudDriverOffline(),
    noteActivity: () => {},
    recordWakeTimeout: () => Promise.resolve(),
    isConnectionRecycling: () => false,
    recoverConnection: () => Promise.resolve(false),
    onCameraConnectivity: () => {},
    scheduleReconnect: () => {},
    startLiveStream: (cam, attempt) => sdkPlatform.startLiveStream(cam, attempt),
    stopLiveStream: (cam, reason) => sdkPlatform.stopLiveStream(cam, reason),
    prepareP2pRetry: (cam, attempt) => sdkPlatform.prepareP2pRetry(cam, attempt),
    startRtspStream: (cam, attempt) => sdkPlatform.startRtspStream(cam, attempt),
    stopRtspStream: (cam, reason) => sdkPlatform.stopRtspStream(cam, reason),
    setRtspEnabled: (cam, enabled) => sdkPlatform.setRtspEnabled(cam, enabled),
    prepareRtspWake: (cam, attempt) => sdkPlatform.prepareRtspWake(cam, attempt),
    ensureRtspUrl: (cam, attempt) => sdkPlatform.ensureRtspUrl(cam, attempt),
    refreshMissingRtspUrl: (cam, attempt) => sdkPlatform.refreshMissingRtspUrl(cam, attempt),
    queryRecordings: (cam, range, includeLatest) => sdkPlatform.queryRecordings(cam, range, includeLatest),
    startDownload: (cam, record) => sdkPlatform.startDownload(cam, record),
    cancelDownload: (cam) => sdkPlatform.cancelDownload(cam),
    parseDatabaseQueryEvent: (event) => sdkPlatform.parseDatabaseQueryEvent(event),
    refreshCameraProperties: (cam) => sdkPlatform.refreshCameraProperties(cam),
    refreshAllTelemetry: (forceRefresh) => sdkPlatform.refreshAllTelemetry(forceRefresh),
    setSpotlightEnabled: (cam, enabled) => sdkPlatform.setSpotlightEnabled(cam, enabled),
    isTrackedPropertyEvent: (propName) => sdkPlatform.isTrackedPropertyEvent(propName),
    resolvePropertyTriggerEvent: (propName) => sdkPlatform.resolvePropertyTriggerEvent(propName),
    applyDeviceProperties: (cam, props, options) => sdkPlatform.applyDeviceProperties(cam, props, options),
    noteCloudDriverConnected: () => sdkPlatform.noteCloudDriverConnected(),
    noteCloudDriverDisconnected: () => sdkPlatform.noteCloudDriverDisconnected(),
    extractRecognizedPerson: (event) => sdkPlatform.extractRecognizedPerson(event),
    ptzMove: (cam, direction) => sdkPlatform.ptzMove(cam, direction),
    ptzGotoPreset: (cam, token) => sdkPlatform.ptzGotoPreset(cam, token),
    ptzSavePreset: (cam, token) => sdkPlatform.ptzSavePreset(cam, token),
    ptzDeletePreset: (cam, token) => sdkPlatform.ptzDeletePreset(cam, token),
    ptzCalibrate: (cam) => sdkPlatform.ptzCalibrate(cam),
  });
}

/**
 * Translates a canonical or SDK event name + extra fields into a `ha-eufy-sdk-bridge` WS event frame.
 *
 * @param {Camera} cam - Target camera.
 * @param {string} eventName - Canonical Eufy or SDK event name.
 * @param {Record<string, unknown>} extra - Additional payload fields.
 * @returns {Record<string, unknown>}
 */
function buildSdkEventFrame(cam, eventName, extra) {
  const sdkEvent = CANONICAL_TO_SDK_EVENT[eventName] || eventName;
  /** @type {Record<string, unknown>} */
  const frame = {...extra, event: sdkEvent, sn: cam.getSerial()};
  if (sdkEvent === 'batteryLevel' && frame.battery === undefined && frame.value !== undefined) {
    frame.battery = frame.value;
  }
  return frame;
}

/**
 * @typedef {{
 *   cams: Camera[],
 *   bySerial: Map<string, Camera>,
 *   isShuttingDown: () => boolean,
 *   sentCommands: string[],
 *   setPropCalls: string[],
 *   sentRpc: CapturedWsRpc[],
 *   getWsResponder: () => WsCommandResponder|null,
 *   onEvent: (ev: Record<string, unknown>) => void,
 *   onWsClosedStop: (cam: Camera) => void,
 *   onDeviceOfflineStop: (cam: Camera) => void,
 *   onDeviceOnlineResume: (cam: Camera) => void,
 *   onRenderCards: (cam: Camera) => void,
 *   onPushFrame: (cam: Camera) => void,
 *   onStopEncoder: (cam: Camera) => void,
 *   onSeedOfflineSnapshot: (cam: Camera) => void,
 *   onStartRtspDecoder: (cam: Camera) => void,
 *   onStopDecoder: (cam: Camera) => Promise<void>|void,
 *   setActiveDecoderCamera?: (name: string) => () => void,
 * }} SdkScenarioBackendOptions
 */

/**
 * Normalizes a custom responder reply into a `ha-eufy-sdk-bridge` `{id, ok, ...}` frame.
 *
 * @param {string} command - Outbound SDK command name.
 * @param {string} messageId - Outbound correlation ID.
 * @param {Record<string, unknown>|undefined} customResponse - Optional custom response override.
 * @returns {Record<string, unknown>}
 */
function buildSdkReplyBody(command, messageId, customResponse) {
  if (!customResponse) {
    return command === 'devices.list' ? {id: messageId, ok: true, devices: []} : {id: messageId, ok: true};
  }
  if (Object.hasOwn(customResponse, 'ok')) {
    return {id: messageId, ...customResponse};
  }
  if (Object.hasOwn(customResponse, 'success')) {
    if (customResponse.success) {
      const inner = isPlainObject(customResponse.result) ? customResponse.result : {};
      return {id: messageId, ok: true, ...inner};
    }
    const errText = String(customResponse.errorCode || customResponse.error || 'failed');
    return {id: messageId, ok: false, error: errText};
  }
  return {id: messageId, ok: true, ...customResponse};
}

/**
 * Constructs an isolated in-memory `ha-eufy-sdk-bridge` backend wrapping a real `EufySdkPlatform`.
 *
 * @param {SdkScenarioBackendOptions} opts - Shared scenario driver hooks and capture arrays.
 */
function createSdkScenarioBackend(opts) {
  /** @type {Map<string, ReadonlyArray<Record<string, unknown>>>} */
  const recordingsBySerial = new Map();
  /** @type {SdkScenarioWs|null} */
  let activeSocket = null;

  class SdkScenarioWs {
    constructor() {
      this.readyState = 1;
      /** @type {Map<string, (...args: unknown[]) => unknown>} */
      this.handlers = new Map();
    }

    /**
     * @param {string} ev - Socket event name.
     * @param {(...args: unknown[]) => unknown} fn - Event listener.
     */
    on(ev, fn) {
      this.handlers.set(ev, fn);
    }

    ping() {
      const pongHandler = this.handlers.get('pong');
      if (pongHandler) {
        queueMicrotask(() => {
          if (this.readyState === 1) {
            pongHandler();
          }
        });
      }
    }

    terminate() {
      this.close();
    }

    close() {
      if (this.readyState === 3) {
        return;
      }
      this.readyState = 3;
      const closeHandler = this.handlers.get('close');
      if (closeHandler) {
        closeHandler();
      }
    }

    /**
     * @param {string} raw - Serialized outbound SDK WS command.
     * @param {(err?: Error|null) => void} [cb] - Optional send completion callback.
     */
    send(raw, cb) {
      const msg = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
      const args = isPlainObject(msg.args) ? msg.args : msg;
      const command = String(msg.cmd || '');
      const serialNumber = typeof args.sn === 'string' ? args.sn : '';
      const propName = typeof args.name === 'string' ? args.name : '';
      /** @type {CapturedWsRpc} */
      const entry = {
        messageId: String(msg.id || ''),
        command,
        serialNumber,
        name: propName,
        value: args.value,
        payload: msg,
      };
      opts.sentCommands.push(command);
      opts.sentRpc.push(entry);
      if (command === 'device.set' || command === 'device.set_property') {
        opts.setPropCalls.push(propName + '=' + String(args.value));
      }
      if (cb) {
        cb(null);
      }
      const msgHandler = this.handlers.get('message');
      if (!msgHandler) {
        return;
      }
      const responder = opts.getWsResponder();
      const custom = responder ? responder(entry) : null;
      const replyBody = buildSdkReplyBody(command, entry.messageId, custom ? custom.response : undefined);
      const deliver = () => {
        if (this.readyState === 1) {
          msgHandler(JSON.stringify(replyBody));
        }
      };
      if (custom && typeof custom.delayMs === 'number' && custom.delayMs > 0) {
        setTimeout(deliver, custom.delayMs);
      } else {
        queueMicrotask(deliver);
      }
    }
  }

  /**
   * Fake `fetch` serving `GET /healthz` and `GET /recordings/<sn>` for `EufySdkSession`.
   *
   * @param {string|URL} input - Request URL.
   * @returns {Promise<Response>}
   */
  const sdkFetch = async (input) => {
    const parsed = new URL(String(input));
    if (parsed.pathname === '/healthz') {
      return makeJsonResponse(HTTP_OK, {ok: true, schemaVersion: SDK_SCHEMA_VERSION});
    }
    if (parsed.pathname.startsWith('/recordings/')) {
      const serial = decodeURIComponent(parsed.pathname.slice('/recordings/'.length));
      return makeJsonResponse(HTTP_OK, {recordings: recordingsBySerial.get(serial) || []});
    }
    return makeJsonResponse(HTTP_NOT_FOUND, {error: 'not_found'});
  };

  const sdkPlatform = new EufySdkPlatform({
    wsUrl: SDK_SCENARIO_WS_URL,
    cams: opts.cams,
    bySerial: opts.bySerial,
    isShuttingDown: opts.isShuttingDown,
    fetch: /** @type {import('../../../src/adapters/eufy/eufy-sdk/sdk-transport').SdkFetchLike} */ (
      /** @type {unknown} */ (sdkFetch)
    ),
    WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-sdk/sdk-transport').SdkSocketConstructor} */ (
      /** @type {unknown} */ (
        function MockSdkScenarioWs() {
          activeSocket = new SdkScenarioWs();
          return activeSocket;
        }
      )
    ),
    syncOptions: {
      onStopDecoder: (cam) => {
        void opts.onStopDecoder(cam);
      },
      onStartRtspDecoder: (cam) => opts.onStartRtspDecoder(cam),
      onOfflineStop: (cam) => opts.onDeviceOfflineStop(cam),
      onOnlineResume: (cam) => opts.onDeviceOnlineResume(cam),
      onRenderCards: (cam) => opts.onRenderCards(cam),
      onPushFrame: (cam) => opts.onPushFrame(cam),
      onStopEncoder: (cam) => opts.onStopEncoder(cam),
      onSeedOfflineSnapshot: (cam) => opts.onSeedOfflineSnapshot(cam),
    },
    onTriggerEvent: (cam, trigger, payload) => {
      const activeState = typeof payload.state === 'boolean' ? payload.state : true;
      opts.onEvent({
        source: 'device',
        event: trigger,
        serialNumber: cam.getSerial(),
        state: activeState,
      });
    },
    onDatabaseQueryResult: (event) => {
      opts.onEvent({...event, source: 'station', event: 'database query latest'});
    },
    onClose: () => {
      for (const cam of opts.cams) {
        if (cam.usesEufyWs()) {
          opts.onWsClosedStop(cam);
        }
      }
    },
  });

  const sessionPlatform = adaptSdkSessionPlatform(sdkPlatform);
  /** @type {StatusSources} */
  const statusSources = Object.freeze({
    isEufyReady: () => sdkPlatform.isReady(),
    isEufyTelemetryLoaded: () => sdkPlatform.isInitialTelemetryLoaded(),
    isFrigateConnected,
    getCameraPrivacyMaskSyncSummary,
    isGo2rtcConnected,
  });

  const completeHandshake = async () => {
    if (!activeSocket || activeSocket.readyState !== 1) {
      return;
    }
    const msgHandler = activeSocket.handlers.get('message');
    if (msgHandler) {
      msgHandler(
        JSON.stringify({
          event: 'hello',
          schemaVersion: SDK_SCHEMA_VERSION,
          bridgeId: 'scenario-sdk',
          auth: {state: 'ready'},
        })
      );
    }
    await flushAsync(QUICK_FLUSH_TURNS);
  };

  const connectAndHandshake = async () => {
    await sdkPlatform.start();
    if (activeSocket) {
      const openHandler = activeSocket.handlers.get('open');
      if (openHandler) {
        openHandler();
      }
    }
    await completeHandshake();
  };

  return Object.freeze({
    platform: sdkPlatform,
    sessionPlatform,
    statusSources,
    completeHandshake,
    connectAndHandshake,
    disconnect() {
      if (activeSocket && activeSocket.readyState === 1) {
        activeSocket.close();
      }
    },
    async reconnect() {
      await connectAndHandshake();
    },
    emitDeviceEvent(
      /** @type {Camera} */ cam,
      /** @type {string} */ eventName,
      /** @type {Record<string, unknown>} */ extra = {}
    ) {
      const msgHandler = activeSocket && activeSocket.readyState === 1 ? activeSocket.handlers.get('message') : null;
      if (!msgHandler) {
        throw new Error('emitDeviceEvent requires an open mock SDK WebSocket connection');
      }
      const restoreCamera = opts.setActiveDecoderCamera ? opts.setActiveDecoderCamera(cam.getName()) : null;
      try {
        msgHandler(JSON.stringify(buildSdkEventFrame(cam, eventName, extra)));
      } finally {
        if (restoreCamera) {
          restoreCamera();
        }
      }
    },
    givenDeviceProperties(
      /** @type {Camera} */ cam,
      /** @type {Record<string, unknown>} */ props,
      /** @type {import('../../../src/adapters/eufy/contract').DevicePropertySyncOptions} */ forwardOpts
    ) {
      sdkPlatform.applyDeviceProperties(cam, props, forwardOpts);
    },
    refreshAllTelemetry: () => sdkPlatform.refreshAllTelemetry(false),
    setRecordings(/** @type {string} */ serial, /** @type {ReadonlyArray<Record<string, unknown>>} */ records) {
      recordingsBySerial.set(serial, Object.freeze([...records]));
    },
    /** @returns {EufyPlatformCapabilities} */
    getCapabilities: () => sdkPlatform.getCapabilities(),
    dispose() {
      void sdkPlatform.stop();
    },
  });
}

module.exports = {
  createSdkScenarioBackend,
};
