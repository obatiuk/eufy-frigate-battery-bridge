// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Static application dependency wiring constructing EufyWsPlatform / EufySdkPlatform (or null),
 * HaWebhookNotifier (or null), and concrete Frigate/go2rtc adapters, then attaching SessionManager.
 */
'use strict';

const {cfg, AUDIO, POWER_MODES, STREAMING_QUALITIES} = require('../infra/config');
const {EUFY_ADAPTERS} = require('../infra/config/constants');
const {log, formatErrorMessage} = require('../infra/logger');
const {stations} = require('../domain/station');
const {configureUpstreamHealthHooks} = require('../infra/upstream-health');
const {
  configureFrigateClientHooks,
  configureFrigateMasksHooks,
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  frigateEvent,
  isFrigateCameraIdle,
  checkPeriodicMaskSync,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
} = require('../adapters/frigate');
const {configureGo2rtcViewerHooks, isGo2rtcConnected} = require('../adapters/go2rtc/viewers');
const {HaWebhookNotifier} = require('../adapters/notifier/ha-webhook');
const {EufyWsPlatform, eufySession, configureEufyClientHooks} = require('../adapters/eufy/eufy-ws');
const {EufySdkPlatform} = require('../adapters/eufy/eufy-sdk');
const {renderCameraCards} = require('../overlay/card-renderer');
const {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  startEncoder,
  stopEncoder,
  resumeOfflineEncoder,
  pushFrameToEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
} = require('../media/encoder');
const {
  setDecoderStopHandler,
  setRtspDropHandler,
  startRtspDecoder,
  stopDecoder,
  onVideo,
  onAudio,
  flushDecoderInput,
} = require('../media/decoder');
const {createDetectionFeature} = require('../detection');
const {setDetectionHandlers, setStatusSources, setPtzHandlers} = require('../api/http-server');
const {createSessionManager} = require('../session');
const {logHousekeepingError} = require('../session/housekeeping');
const {isShuttingDown: defaultIsShuttingDown} = require('./shutdown');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("../session/context").EufyClientHooks} EufyClientHooks */
/** @typedef {import("../session/context").SessionPlatformPort} SessionPlatformPort */

/**
 * Builds `EufySdkPlatform` telemetry sync callbacks routed through `getHooks()`, leaving
 * `onEnsureRtspEnabled` unset so the adapter's built-in dedup and hybrid RTSP guard remain intact.
 *
 * @param {() => EufyClientHooks|null} getHooks - Accessor for attached SessionManager Eufy hooks.
 * @returns {import("../adapters/eufy/eufy-sdk/sdk-telemetry").SdkTelemetrySyncOptions}
 */
function buildSdkSyncOptions(getHooks) {
  return {
    onRegisterStation: (stationSn) => {
      if (typeof stationSn === 'string' && stationSn) {
        stations.registerKnown(stationSn);
      }
    },
    onStopDecoder: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onStopDecoder === 'function') {
        void hooks.onStopDecoder(cam);
      }
    },
    onStartRtspDecoder: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onStartRtspDecoder === 'function') {
        hooks.onStartRtspDecoder(cam);
      }
    },
    onOfflineStop: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onDeviceOfflineStop === 'function') {
        hooks.onDeviceOfflineStop(cam);
      }
    },
    onOnlineResume: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onDeviceOnlineResume === 'function') {
        hooks.onDeviceOnlineResume(cam);
      }
    },
    onRenderCards: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onRenderCards === 'function') {
        hooks.onRenderCards(cam);
      }
    },
    onPushFrame: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onPushFrame === 'function') {
        hooks.onPushFrame(cam);
      }
    },
    onStopEncoder: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onStopEncoder === 'function') {
        hooks.onStopEncoder(cam);
      }
    },
    onSeedOfflineSnapshot: (cam) => {
      const hooks = getHooks();
      if (hooks && typeof hooks.onSeedOfflineSnapshot === 'function') {
        hooks.onSeedOfflineSnapshot(cam);
      }
    },
  };
}

/**
 * Safely formats an SDK notification payload for debug logging without throwing on circular refs.
 *
 * @param {unknown} payload - Raw SDK notification payload.
 * @returns {string}
 */
function formatSdkNotifyPayload(payload) {
  try {
    return JSON.stringify(payload) || '';
  } catch (err) {
    return formatErrorMessage(payload);
  }
}

/**
 * Creates a zero-copy `Buffer` view over a `Uint8Array` media chunk for `event-router.js`.
 *
 * @param {Uint8Array} chunk - Elementary media bytes.
 * @returns {Buffer}
 */
function toBufferView(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Builds live/download media, PTZ notification, and download failure callbacks for `EufySdkPlatform`.
 *
 * @param {() => EufyClientHooks|null} getHooks - Accessor for attached SessionManager Eufy hooks.
 */
function buildSdkMediaCallbacks(getHooks) {
  /** @param {import("../adapters/eufy/contract").EufyEventPayload} ev */
  const emitEvent = (ev) => {
    const hooks = getHooks();
    if (hooks && typeof hooks.onEvent === 'function') {
      hooks.onEvent(ev);
    }
  };
  return {
    onVideoChunk: (
      /** @type {Camera} */ cam,
      /** @type {Uint8Array} */ chunk,
      /** @type {{videoCodec: string}} */ metadata
    ) =>
      emitEvent({
        source: 'device',
        event: 'livestream video data',
        serialNumber: cam.getSerial(),
        buffer: toBufferView(chunk),
        metadata,
      }),
    onAudioChunk: (/** @type {Camera} */ cam, /** @type {Uint8Array} */ chunk) =>
      emitEvent({
        source: 'device',
        event: 'livestream audio data',
        serialNumber: cam.getSerial(),
        buffer: toBufferView(chunk),
      }),
    onLivestreamStopped: (/** @type {Camera} */ cam) =>
      emitEvent({source: 'device', event: 'livestream stopped', serialNumber: cam.getSerial()}),
    onDownloadStarted: (/** @type {Camera} */ cam) =>
      emitEvent({source: 'device', event: 'download started', serialNumber: cam.getSerial()}),
    onDownloadVideoChunk: (/** @type {[Camera, Uint8Array, unknown, { videoCodec: 'H264'|'H265' }]} */ ...args) => {
      const [cam, chunk, , metadata] = args;
      emitEvent({
        source: 'device',
        event: 'download video data',
        serialNumber: cam.getSerial(),
        buffer: toBufferView(chunk),
        metadata,
      });
    },
    onDownloadAudioChunk: (/** @type {Camera} */ cam, /** @type {Uint8Array} */ chunk) =>
      emitEvent({
        source: 'device',
        event: 'download audio data',
        serialNumber: cam.getSerial(),
        buffer: toBufferView(chunk),
      }),
    onDownloadFinished: (/** @type {Camera} */ cam) =>
      emitEvent({source: 'device', event: 'download finished', serialNumber: cam.getSerial()}),
    onDownloadError: (/** @type {Camera} */ cam, /** @type {unknown} */ err) => {
      log.warn(cam, 'SDK recording download failed: ' + formatErrorMessage(err));
      const hooks = getHooks();
      if (hooks && typeof hooks.onDownloadFailedStop === 'function') {
        hooks.onDownloadFailedStop(cam, err);
      }
    },
    onPtzNotify: (/** @type {Camera} */ cam, /** @type {Record<string, unknown>} */ payload) => {
      log.debug(cam, 'SDK ptzNotify: ' + formatSdkNotifyPayload(payload));
    },
  };
}

/**
 * Adapts an EufySdkPlatform to SessionPlatformPort with no-op station recovery hooks because
 * ha-eufy-sdk-bridge manages P2P/station recovery internally.
 *
 * @param {EufySdkPlatform} sdkPlatform - Constructed EufySdkPlatform instance.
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
 * Applies D5 explicit-mode capability checks and D7 one-time unsupported-tuning warnings for Eufy cameras.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {{
 *   supportsRtsp?: boolean,
 *   supportsBackfillQuery?: boolean,
 *   supportsPowerModeSync?: boolean,
 *   supportsStreamingQualitySync?: boolean,
 *   supportsSpotlightControl?: boolean,
 * }} caps - Active adapter capability flags.
 */
function applyAdapterCapabilityChecks(cams, caps) {
  for (const cam of cams) {
    if (!cam.usesEufyWs()) {
      continue;
    }
    cam.evaluateAdapterModeSupport(caps);
    const hwCfg = cam.getTelemetry().getHardwareRecordingConfig();
    if (caps.supportsPowerModeSync === false && hwCfg.powerMode !== null && hwCfg.powerMode !== POWER_MODES.KEEP) {
      cam.warnUnsupportedTuningOnce('power_mode', 'supportsPowerModeSync');
    }
    if (
      caps.supportsStreamingQualitySync === false &&
      hwCfg.streamingQuality !== null &&
      hwCfg.streamingQuality !== STREAMING_QUALITIES.KEEP
    ) {
      cam.warnUnsupportedTuningOnce('streaming_quality', 'supportsStreamingQualitySync');
    }
    if (caps.supportsSpotlightControl === false && cam.toConfigSummary().track_stuck_spotlight === true) {
      cam.warnUnsupportedTuningOnce('track_stuck_spotlight', 'supportsSpotlightControl');
    }
  }
}

/**
 * Statically constructs platform, notifier, and concrete Frigate/go2rtc adapters and attaches SessionManager.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {Map<string, Camera>} bySerial - Lookup map by hardware serial number.
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   haWebhookUrl?: string,
 *   eufyAdapter?: 'eufy-ws'|'eufy-sdk'|null,
 *   eufySdkUrl?: string,
 * }} [opts={}] - Optional overrides for isolated unit tests.
 * @returns {Readonly<{
 *   eufyPlatform: EufyWsPlatform|EufySdkPlatform|null,
 *   notifier: HaWebhookNotifier|null,
 *   detection: ReturnType<typeof createDetectionFeature>,
 *   sessionManager: ReturnType<typeof createSessionManager>,
 * }>}
 */
function wireServices(cams, bySerial, opts = {}) {
  const shuttingDownFn = typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : defaultIsShuttingDown;
  const webhookUrl = typeof opts.haWebhookUrl === 'string' ? opts.haWebhookUrl : cfg.ha_webhook_url;
  const eufyAdapter = opts.eufyAdapter !== undefined ? opts.eufyAdapter : cfg.eufy_adapter;
  const eufySdkUrl = typeof opts.eufySdkUrl === 'string' ? opts.eufySdkUrl : cfg.eufy_sdk_url;
  const usesEufy = cams.some((cam) => cam.usesEufyWs() || cam.usesEufyPtz());
  const isSdkAdapter = usesEufy && eufyAdapter === EUFY_ADAPTERS.EUFY_SDK;
  /** @type {ReturnType<typeof createSessionManager>|null} */
  let attachedSession = null;
  const eufyPlatform = !usesEufy
    ? null
    : isSdkAdapter
      ? new EufySdkPlatform({
          wsUrl: eufySdkUrl,
          cams,
          bySerial,
          isShuttingDown: shuttingDownFn,
          audioEnabled: AUDIO,
          syncOptions: buildSdkSyncOptions(() => (attachedSession ? attachedSession.eufyHooks : null)),
          ...buildSdkMediaCallbacks(() => (attachedSession ? attachedSession.eufyHooks : null)),
          onTriggerEvent: (cam, trigger, payload) => {
            const hooks = attachedSession ? attachedSession.eufyHooks : null;
            if (hooks && typeof hooks.onEvent === 'function') {
              const activeState = typeof payload.state === 'boolean' ? payload.state : true;
              hooks.onEvent({
                source: 'device',
                event: trigger,
                serialNumber: cam.getSerial(),
                state: activeState,
              });
            }
          },
          onDatabaseQueryResult: (event) => {
            const hooks = attachedSession ? attachedSession.eufyHooks : null;
            if (hooks && typeof hooks.onEvent === 'function') {
              hooks.onEvent({
                ...event,
                source: 'station',
                event: 'database query latest',
              });
            }
          },
          onClose: () => {
            const hooks = attachedSession ? attachedSession.eufyHooks : null;
            if (hooks && typeof hooks.onWsClosedStop === 'function') {
              for (const cam of cams) {
                if (cam.usesEufyWs()) {
                  hooks.onWsClosedStop(cam);
                }
              }
            }
          },
        })
      : new EufyWsPlatform({session: eufySession, isShuttingDown: shuttingDownFn});
  if (eufyPlatform !== null) {
    applyAdapterCapabilityChecks(cams, eufyPlatform.getCapabilities());
  }
  const notifier = webhookUrl ? new HaWebhookNotifier({webhookUrl}) : null;
  const detection = createDetectionFeature(cams, {
    isShuttingDown: shuttingDownFn,
    renderCameraCards,
    syncFrigateMotionMasks,
    logError: logHousekeepingError,
  });

  const frigate = Object.freeze({
    bindFrigateClientHooks: configureFrigateClientHooks,
    bindFrigateMasksHooks: configureFrigateMasksHooks,
    syncFrigateMotionMasks,
    handleEncoderReconnectMaskSync,
    frigateEvent,
    isFrigateCameraIdle,
    checkPeriodicMaskSync,
  });
  const go2rtc = Object.freeze({
    bindViewerHooks: configureGo2rtcViewerHooks,
  });
  const media = Object.freeze({
    bindDecoderStopHandler: setDecoderStopHandler,
    bindRtspDropHandler: setRtspDropHandler,
    bindEncoderHooks: configureEncoderHooks,
    startEncoder,
    stopEncoder,
    resumeOfflineEncoder,
    pushFrameToEncoder,
    seedOfflineCameraSnapshot,
    seedOfflineCameraSnapshots,
    startRtspDecoder,
    stopDecoder,
    onVideo,
    onAudio,
    flushDecoderInput,
    renderCameraCards,
    offlineSnapshotSeedMs: OFFLINE_SNAPSHOT_SEED_MS,
  });

  const sessionPlatform =
    eufyPlatform instanceof EufySdkPlatform ? adaptSdkSessionPlatform(eufyPlatform) : eufyPlatform;
  const sessionManager = createSessionManager({
    cams,
    bySerial,
    isShuttingDown: shuttingDownFn,
    platform: sessionPlatform,
    notifier,
    frigate,
    go2rtc,
    detection,
    media,
  });
  attachedSession = sessionManager;
  sessionManager.attach();
  setDetectionHandlers(detection);
  setStatusSources(
    Object.freeze({
      isEufyReady: () => (eufyPlatform ? eufyPlatform.isReady() : false),
      isEufyTelemetryLoaded: () => (eufyPlatform ? eufyPlatform.isInitialTelemetryLoaded() : false),
      isFrigateConnected,
      getCameraPrivacyMaskSyncSummary,
      isGo2rtcConnected,
    })
  );
  setPtzHandlers(sessionManager.ptz ?? null);
  configureUpstreamHealthHooks({
    onRenderCards: renderCameraCards,
    onPushFrame: pushFrameToEncoder,
  });
  if (!isSdkAdapter) {
    configureEufyClientHooks(sessionManager.eufyHooks);
  }

  return Object.freeze({eufyPlatform, notifier, detection, sessionManager});
}

module.exports = {
  adaptSdkSessionPlatform,
  applyAdapterCapabilityChecks,
  wireServices,
};
