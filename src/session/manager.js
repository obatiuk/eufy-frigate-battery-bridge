// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Authoritative SessionManager callback reactions connecting vendor adapters, media pipelines,
 * Frigate, go2rtc, and Home Assistant notifier inside one vendor-agnostic session layer module.
 */
'use strict';

const {STREAM_MODES} = require('../infra/config');
const {formatErrorMessage} = require('../infra/logger');
const {
  configureOrchestratorContext,
  configureOrchestratorPorts,
  registerArbitrator,
  orchestratorContext,
} = require('./context');
const {arbitrate} = require('./arbitrator');
const {stop} = require('./wake');
const {handleRtspStreamDropped} = require('./livestream-events');
const {onEvent} = require('./event-router');
const {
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

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("./context").NotifierPort} NotifierPort */
/** @typedef {import("./context").EufyClientHooks} EufyClientHooks */
/** @typedef {import("./context").FrigateEventCreatedDetail} FrigateEventCreatedDetail */
/** @typedef {import("./context").SessionPlatformPort} SessionPlatformPort */
/** @typedef {import("./context").FrigateHooksPort} FrigateHooksPort */
/** @typedef {import("./context").Go2rtcHooksPort} Go2rtcHooksPort */
/** @typedef {import("./context").MediaHooksPort} MediaHooksPort */

/**
 * @typedef {{
 *   cams: Camera[],
 *   bySerial: Map<string, Camera>,
 *   isShuttingDown: () => boolean,
 *   platform: SessionPlatformPort,
 *   notifier?: NotifierPort|null,
 *   frigate: FrigateHooksPort|null,
 *   go2rtc: Go2rtcHooksPort|null,
 *   detection?: {
 *     inspectCamera?: ((cam: Camera, now: number) => void)|null,
 *     onPtzMoveStarted?: ((cam: Camera, now?: number) => void)|null,
 *     onPtzMoveSettled?: ((cam: Camera, now?: number) => Promise<void>|void)|null,
 *   }|null,
 *   media: MediaHooksPort,
 *   stopCam?: typeof stop,
 * }} SessionManagerDeps
 */

const PTZ_HANDLERS = Object.freeze({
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
});

const REQUIRED_FRIGATE_PORT_KEYS = Object.freeze([
  'bindFrigateClientHooks',
  'bindFrigateMasksHooks',
  'syncFrigateMotionMasks',
  'handleEncoderReconnectMaskSync',
  'frigateEvent',
  'isFrigateCameraIdle',
  'checkPeriodicMaskSync',
]);
const REQUIRED_GO2RTC_PORT_KEYS = Object.freeze(['bindViewerHooks']);
const REQUIRED_MEDIA_PORT_KEYS = Object.freeze([
  'bindDecoderStopHandler',
  'bindRtspDropHandler',
  'bindEncoderHooks',
  'startEncoder',
  'stopEncoder',
  'resumeOfflineEncoder',
  'pushFrameToEncoder',
  'seedOfflineCameraSnapshot',
  'seedOfflineCameraSnapshots',
  'startRtspDecoder',
  'stopDecoder',
  'onVideo',
  'onAudio',
  'flushDecoderInput',
  'renderCameraCards',
]);

/**
 * Validates that `value` is a non-null object containing every function listed in `keys`.
 *
 * @param {unknown} value - Dependency object to validate.
 * @param {readonly string[]} keys - Required function property names.
 * @param {string} label - Dependency name for error reporting.
 */
function assertRequiredFunctions(value, keys, label) {
  if (!value || typeof value !== 'object') {
    throw new TypeError('SessionManager requires explicit ' + label + ' dependency');
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  for (const key of keys) {
    if (typeof record[key] !== 'function') {
      throw new TypeError('SessionManager ' + label + '.' + key + ' must be a function');
    }
  }
}

/**
 * Validates required explicit dependencies passed to `createSessionManager`.
 *
 * @param {SessionManagerDeps} deps - Explicitly wired session dependencies.
 * @returns {Readonly<{
 *   platform: SessionPlatformPort,
 *   notifier: NotifierPort|null,
 *   frigate: FrigateHooksPort|null,
 *   bindGo2rtc: Go2rtcHooksPort['bindViewerHooks']|null,
 *   detection: SessionManagerDeps['detection']|null,
 *   media: MediaHooksPort,
 * }>}
 */
function validateSessionManagerDeps(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('SessionManager requires a dependency object');
  }
  if (!Object.hasOwn(deps, 'platform') || deps.platform === undefined) {
    throw new TypeError('SessionManager requires explicit platform (or null)');
  }
  if (deps.platform !== null && typeof deps.platform !== 'object') {
    throw new TypeError('SessionManager platform must be an object or null');
  }
  const notifier = deps.notifier ?? null;
  if (notifier !== null && (typeof notifier !== 'object' || typeof notifier.notify !== 'function')) {
    throw new TypeError('SessionManager notifier must be null or expose notify()');
  }
  if (!Object.hasOwn(deps, 'frigate') || deps.frigate === undefined) {
    throw new TypeError('SessionManager requires explicit frigate adapter (or null)');
  }
  if (deps.frigate !== null) {
    assertRequiredFunctions(deps.frigate, REQUIRED_FRIGATE_PORT_KEYS, 'frigate');
  }
  if (!Object.hasOwn(deps, 'go2rtc') || deps.go2rtc === undefined) {
    throw new TypeError('SessionManager requires explicit go2rtc adapter (or null)');
  }
  if (deps.go2rtc !== null) {
    assertRequiredFunctions(deps.go2rtc, REQUIRED_GO2RTC_PORT_KEYS, 'go2rtc');
  }
  assertRequiredFunctions(deps.media, REQUIRED_MEDIA_PORT_KEYS, 'media');
  if (
    typeof deps.media.offlineSnapshotSeedMs !== 'number' ||
    !Number.isFinite(deps.media.offlineSnapshotSeedMs) ||
    deps.media.offlineSnapshotSeedMs <= 0
  ) {
    throw new TypeError('SessionManager media.offlineSnapshotSeedMs must be a positive finite number');
  }
  return Object.freeze({
    platform: deps.platform,
    notifier,
    frigate: deps.frigate === null ? null : Object.freeze(deps.frigate),
    bindGo2rtc: deps.go2rtc === null ? null : deps.go2rtc.bindViewerHooks,
    detection: deps.detection ?? null,
    media: Object.freeze(deps.media),
  });
}

/**
 * Creates the authoritative session manager holding callback reactions for encoder drops,
 * Frigate events, and device offline/online state changes.
 *
 * @param {SessionManagerDeps} deps - Statically constructed roles, concrete adapters, and camera collections.
 * @returns {Readonly<{
 *   attach: () => void,
 *   onEncoderDrop: () => void,
 *   onEventPending: (cam: Camera) => void,
 *   onEventCreated: (cam: Camera, detail: FrigateEventCreatedDetail) => void,
 *   onWsClosedStop: (cam: Camera) => void,
 *   onDeviceOfflineStop: (cam: Camera) => void,
 *   onDeviceOnlineResume: (cam: Camera) => void,
 *   onDownloadFailedStop: (cam: Camera, err: unknown) => void,
 *   onInitialTelemetryLoaded: () => void,
 *   eufyHooks: EufyClientHooks,
 *   ptz: typeof PTZ_HANDLERS,
 * }>}
 */
function createSessionManager(deps) {
  const {platform, notifier, frigate, bindGo2rtc, detection, media} = validateSessionManagerDeps(deps);
  const {cams, bySerial, isShuttingDown} = deps;
  const stopCam = deps.stopCam || stop;

  const onEncoderDrop = () => {
    if (frigate !== null) {
      frigate.handleEncoderReconnectMaskSync(cams, isShuttingDown);
    }
  };

  /** @param {Camera} cam */
  const onEventPending = (cam) => {
    if (notifier !== null) {
      void notifier.notify(cam);
    }
  };

  /**
   * @param {Camera} cam - Camera whose external Frigate event was created.
   * @param {FrigateEventCreatedDetail} detail - Created Frigate event and review identifiers.
   */
  const onEventCreated = (cam, detail) => {
    if (notifier !== null) {
      void notifier.notify(cam, detail);
    }
  };

  /** @param {Camera} cam */
  const onWsClosedStop = (cam) => {
    stopCam(cam, 'bridge lost Eufy backend connection', {
      preemptedByViewer: false,
      initiator: 'error/eufy-disconnect',
    });
  };

  /** @param {Camera} cam */
  const onDeviceOfflineStop = (cam) => {
    const camTelemetry = cam.getTelemetry();
    stopCam(cam, 'camera reported offline (' + camTelemetry.getOfflineReason() + ')', {
      preemptedByViewer: false,
      initiator: 'error/device-offline',
    });
  };

  /** @param {Camera} cam */
  const onDeviceOnlineResume = (cam) => {
    media.startEncoder(cam);
  };

  /**
   * @param {Camera} cam - Camera whose clip download failed.
   * @param {unknown} err - Download/spool/demux failure cause.
   */
  const onDownloadFailedStop = (cam, err) => {
    const session = cam.getSession();
    if (!session.isCurrent(session.getId(), STREAM_MODES.DOWNLOAD)) {
      return;
    }
    stopCam(cam, 'clip download failed (' + formatErrorMessage(err) + ')', {
      preemptedByViewer: false,
      initiator: 'error/download-failed',
    });
    if (frigate !== null) {
      arbitrate();
    }
  };

  const onInitialTelemetryLoaded = () => {
    if (frigate !== null) {
      void frigate.syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown: isShuttingDown()});
    }
  };

  /** @type {EufyClientHooks} */
  const eufyHooks = Object.freeze({
    cams,
    bySerial,
    isShuttingDown,
    onEvent,
    onWsClosedStop,
    onDeviceOfflineStop,
    onDeviceOnlineResume,
    onDownloadFailedStop,
    onInitialTelemetryLoaded,
    onRenderCards: media.renderCameraCards,
    onPushFrame: media.pushFrameToEncoder,
    onResumeOfflineEncoder: media.resumeOfflineEncoder,
    onStopEncoder: media.stopEncoder,
    onSeedOfflineSnapshot: media.seedOfflineCameraSnapshot,
    onStartRtspDecoder: media.startRtspDecoder,
    onStopDecoder: media.stopDecoder,
  });

  const attach = () => {
    registerArbitrator(arbitrate, true);
    registerPtzSessionHooks(true);
    configureOrchestratorContext(cams, bySerial, isShuttingDown);
    configureOrchestratorPorts({eufyPlatform: platform, media, frigate});
    orchestratorContext.resetStationOrchestration();
    media.bindDecoderStopHandler(stopCam);
    media.bindRtspDropHandler(handleRtspStreamDropped);
    orchestratorContext.setPrivacyMaskInspector(detection ? (detection.inspectCamera ?? null) : null);
    orchestratorContext.setDetectionPtzHooks(
      detection && (detection.onPtzMoveStarted || detection.onPtzMoveSettled)
        ? {
            onPtzMoveStarted: detection.onPtzMoveStarted ?? null,
            onPtzMoveSettled: detection.onPtzMoveSettled ?? null,
          }
        : null
    );

    media.bindEncoderHooks({
      isShuttingDown,
      onEncoderDrop,
    });

    if (frigate !== null) {
      frigate.bindFrigateClientHooks({
        onPushFrame: media.pushFrameToEncoder,
        onEventPending,
        onEventCreated,
      });
      frigate.bindFrigateMasksHooks({
        onSeedOfflineSnapshots: media.seedOfflineCameraSnapshots,
      });
    }

    if (bindGo2rtc !== null) {
      bindGo2rtc({
        offlineSnapshotSeedMs: media.offlineSnapshotSeedMs,
        onPushFrame: media.pushFrameToEncoder,
        // go2rtc recovery only seeds offline snapshots; Frigate mask resync stays scoped to Frigate recovery (RT-29).
        onSeedOfflineSnapshots: media.seedOfflineCameraSnapshots,
      });
    }
  };

  return Object.freeze({
    attach,
    onEncoderDrop,
    onEventPending,
    onEventCreated,
    onWsClosedStop,
    onDeviceOfflineStop,
    onDeviceOnlineResume,
    onDownloadFailedStop,
    onInitialTelemetryLoaded,
    eufyHooks,
    ptz: PTZ_HANDLERS,
  });
}

module.exports = {
  PTZ_HANDLERS,
  createSessionManager,
};
