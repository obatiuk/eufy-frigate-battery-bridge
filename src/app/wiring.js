// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Static application dependency wiring constructing EufyWsPlatform (or null), HaWebhookNotifier (or null),
 * and concrete Frigate/go2rtc adapters, then attaching SessionManager.
 */
'use strict';

const {cfg} = require('../infra/config');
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

/**
 * Statically constructs platform, notifier, and concrete Frigate/go2rtc adapters and attaches SessionManager.
 *
 * @param {Camera[]} cams - Active camera collection.
 * @param {Map<string, Camera>} bySerial - Lookup map by hardware serial number.
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   haWebhookUrl?: string,
 * }} [opts={}] - Optional overrides for isolated unit tests.
 * @returns {Readonly<{
 *   eufyPlatform: EufyWsPlatform|null,
 *   notifier: HaWebhookNotifier|null,
 *   detection: ReturnType<typeof createDetectionFeature>,
 *   sessionManager: ReturnType<typeof createSessionManager>,
 * }>}
 */
function wireServices(cams, bySerial, opts = {}) {
  const shuttingDownFn = typeof opts.isShuttingDown === 'function' ? opts.isShuttingDown : defaultIsShuttingDown;
  const webhookUrl = typeof opts.haWebhookUrl === 'string' ? opts.haWebhookUrl : cfg.ha_webhook_url;
  const usesEufy = cams.some((cam) => cam.usesEufyWs() || cam.usesEufyPtz());
  const eufyPlatform = usesEufy ? new EufyWsPlatform({session: eufySession, isShuttingDown: shuttingDownFn}) : null;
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

  const sessionManager = createSessionManager({
    cams,
    bySerial,
    isShuttingDown: shuttingDownFn,
    platform: eufyPlatform,
    notifier,
    frigate,
    go2rtc,
    detection,
    media,
  });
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
  configureEufyClientHooks(sessionManager.eufyHooks);

  return Object.freeze({eufyPlatform, notifier, detection, sessionManager});
}

module.exports = {
  wireServices,
};
