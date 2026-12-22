// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Real media and Frigate session port builder for orchestrator unit, acceptance, regression,
 * and performance harnesses (`initOrchestrator(..., buildRealSessionPorts())`).
 */
'use strict';

require('./test-env');

/** @typedef {import('../../src/session/manager').MediaHooksPort} MediaHooksPort */
/** @typedef {import('../../src/session/manager').FrigateHooksPort} FrigateHooksPort */

/**
 * Builds frozen `{media, frigate}` ports from the active `src/` module cache matching `src/app/wiring.js`.
 * Resolves `require(...)` at call time so `withFreshSrcModules` and `withModuleStubs` callers receive the
 * active cache instances rather than stale pre-reload references.
 *
 * @returns {Readonly<{ media: MediaHooksPort, frigate: FrigateHooksPort }>}
 */
function buildRealSessionPorts() {
  const {
    configureFrigateClientHooks,
    configureFrigateMasksHooks,
    syncFrigateMotionMasks,
    handleEncoderReconnectMaskSync,
    frigateEvent,
    isFrigateCameraIdle,
    checkPeriodicMaskSync,
  } = /** @type {typeof import('../../src/adapters/frigate')} */ (require('../../src/adapters/frigate'));
  const {renderCameraCards} = /** @type {typeof import('../../src/overlay/card-renderer')} */ (
    require('../../src/overlay/card-renderer')
  );
  const {
    OFFLINE_SNAPSHOT_SEED_MS,
    configureEncoderHooks,
    startEncoder,
    stopEncoder,
    resumeOfflineEncoder,
    pushFrameToEncoder,
    seedOfflineCameraSnapshot,
    seedOfflineCameraSnapshots,
  } = /** @type {typeof import('../../src/media/encoder')} */ (require('../../src/media/encoder'));
  const {
    setDecoderStopHandler,
    setRtspDropHandler,
    startRtspDecoder,
    stopDecoder,
    onVideo,
    onAudio,
    flushDecoderInput,
  } = /** @type {typeof import('../../src/media/decoder')} */ (require('../../src/media/decoder'));

  return Object.freeze({
    media: Object.freeze({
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
    }),
    frigate: Object.freeze({
      bindFrigateClientHooks: configureFrigateClientHooks,
      bindFrigateMasksHooks: configureFrigateMasksHooks,
      syncFrigateMotionMasks,
      handleEncoderReconnectMaskSync,
      frigateEvent,
      isFrigateCameraIdle,
      checkPeriodicMaskSync,
    }),
  });
}

module.exports = {
  buildRealSessionPorts,
};
