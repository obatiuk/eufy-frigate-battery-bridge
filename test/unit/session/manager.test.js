// Verify: SessionManager dependency validation and authoritative adapter/media callback reactions
// in src/session/manager.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for SessionManager authoritative adapter and media callback reactions (src/session/manager.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {Camera} = require('../../../src/domain/camera');
const {
  orchestratorContext,
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  getMedia,
  getFrigate,
  resetOrchestratorContext,
} = require('../../../src/session/context');
const {handleRtspStreamDropped} = require('../../../src/session/livestream-events');
const {createSessionManager} = require('../../../src/session/manager');
const {resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {resetFrigateMasksHooks} = require('../../../src/adapters/frigate/masks');
const {resetGo2rtcViewerHooks} = require('../../../src/adapters/go2rtc/viewers');

const NOOP = () => {};
const ASYNC_NOOP = async () => {};

/**
 * Builds a complete isolated media hooks stub for SessionManager unit tests.
 *
 * @param {Partial<import('../../../src/session/manager').SessionManagerDeps['media']>} [overrides={}] - Hook overrides.
 * @returns {import('../../../src/session/manager').SessionManagerDeps['media']}
 */
function buildMediaStub(overrides = {}) {
  return {
    bindDecoderStopHandler: NOOP,
    bindRtspDropHandler: NOOP,
    bindEncoderHooks: NOOP,
    startEncoder: NOOP,
    stopEncoder: () => false,
    resumeOfflineEncoder: () => false,
    pushFrameToEncoder: NOOP,
    seedOfflineCameraSnapshot: () => 'seeded',
    seedOfflineCameraSnapshots: NOOP,
    startRtspDecoder: NOOP,
    stopDecoder: ASYNC_NOOP,
    onVideo: NOOP,
    onAudio: NOOP,
    flushDecoderInput: NOOP,
    renderCameraCards: NOOP,
    offlineSnapshotSeedMs: 1500,
    ...overrides,
  };
}

/**
 * Builds a complete isolated Frigate adapter hooks stub for SessionManager unit tests.
 *
 * @param {Partial<NonNullable<import('../../../src/session/manager').SessionManagerDeps['frigate']>>} [overrides={}]
 *   Hook overrides.
 * @returns {NonNullable<import('../../../src/session/manager').SessionManagerDeps['frigate']>}
 */
function buildFrigateStub(overrides = {}) {
  return {
    bindFrigateClientHooks: NOOP,
    bindFrigateMasksHooks: NOOP,
    syncFrigateMotionMasks: ASYNC_NOOP,
    handleEncoderReconnectMaskSync: NOOP,
    frigateEvent: NOOP,
    isFrigateCameraIdle: async () => 'idle',
    checkPeriodicMaskSync: NOOP,
    ...overrides,
  };
}

/**
 * Builds a minimal platform stub implementing OrchestratorPlatformPort plus all vendor roles.
 *
 * @returns {NonNullable<import('../../../src/session/manager').SessionManagerDeps['platform']>}
 */
function buildPlatformStub() {
  const okResult = Object.freeze({ok: true});
  return {
    isReady: () => true,
    isInitialTelemetryLoaded: () => true,
    isSettledForEvents: () => true,
    canRunStartupProbeNow: () => true,
    isCloudDriverOffline: () => false,
    noteActivity: NOOP,
    recordWakeTimeout: ASYNC_NOOP,
    isConnectionRecycling: () => false,
    recoverConnection: async () => true,
    onCameraConnectivity: NOOP,
    scheduleReconnect: NOOP,
    startLiveStream: async () => okResult,
    stopLiveStream: async () => okResult,
    prepareP2pRetry: ASYNC_NOOP,
    startRtspStream: async () => okResult,
    stopRtspStream: async () => okResult,
    setRtspEnabled: async () => okResult,
    prepareRtspWake: ASYNC_NOOP,
    ensureRtspUrl: ASYNC_NOOP,
    refreshMissingRtspUrl: ASYNC_NOOP,
    queryRecordings: async () => okResult,
    startDownload: async () => okResult,
    cancelDownload: async () => okResult,
    refreshCameraProperties: ASYNC_NOOP,
    refreshAllTelemetry: ASYNC_NOOP,
    setSpotlightEnabled: async () => okResult,
  };
}

afterEach(() => {
  resetOrchestratorContext();
  resetFrigateClientHooks();
  resetFrigateMasksHooks();
  resetGo2rtcViewerHooks();
});

describe('SessionManager Callback Reactions (src/session/manager.js)', () => {
  it('routes event, encoder, telemetry, and disconnect reactions without module-level let state', () => {
    // Verify: createSessionManager centralizes callback reactions for notifier, Frigate mask sync,
    // encoder drop, device offline/online, and WS disconnect stops.
    const cam = new Camera({
      serial: 'T8161T9800000001',
      name: 'mgr_cam',
      mode: 'rtsp',
      station_serial: 'T8030P9800000001',
    });
    const bySerial = new Map([[cam.getSerial(), cam]]);
    /** @type {Array<{ cam: Camera, extra: Record<string, unknown>|undefined }>} */
    const notified = [];
    /** @type {Array<Record<string, unknown>>} */
    const maskSyncCalls = [];
    /** @type {Array<Camera[]>} */
    const reconnectSyncCalls = [];
    /** @type {Camera[]} */
    const startedEncoders = [];
    /** @type {Array<{ cam: Camera, reason: string, opts: Record<string, unknown>|undefined }>} */
    const stoppedCams = [];
    let encoderHooksConfigured = false;
    let frigateClientHooksConfigured = false;
    let frigateMasksHooksConfigured = false;
    /** @type {Array<Record<string, unknown>>} */
    const go2rtcHooksCalls = [];
    let decoderStopHandlerSet = false;

    const manager = createSessionManager({
      cams: [cam],
      bySerial,
      isShuttingDown: () => false,
      platform: null,
      notifier: {
        isEnabled: () => true,
        async notify(targetCam, extra) {
          notified.push({cam: targetCam, extra});
          return true;
        },
      },
      frigate: buildFrigateStub({
        bindFrigateClientHooks: () => {
          frigateClientHooksConfigured = true;
        },
        bindFrigateMasksHooks: () => {
          frigateMasksHooksConfigured = true;
        },
        syncFrigateMotionMasks: async (_cams, opts) => {
          maskSyncCalls.push(/** @type {Record<string, unknown>} */ (opts));
        },
        handleEncoderReconnectMaskSync: (cams) => {
          reconnectSyncCalls.push(cams);
        },
      }),
      go2rtc: {
        bindViewerHooks: (hooks) => {
          go2rtcHooksCalls.push(/** @type {Record<string, unknown>} */ (hooks));
        },
      },
      detection: null,
      media: buildMediaStub({
        bindDecoderStopHandler: () => {
          decoderStopHandlerSet = true;
        },
        bindEncoderHooks: () => {
          encoderHooksConfigured = true;
        },
        startEncoder: (targetCam) => {
          startedEncoders.push(targetCam);
        },
      }),
      stopCam: (targetCam, reason, opts) => {
        stoppedCams.push({cam: targetCam, reason, opts});
      },
    });

    manager.attach();
    assert.equal(getPlatform(), null);
    assert.equal(getStreamControl(), null);
    assert.equal(getRtspControl(), null);
    assert.equal(getRecordingSource(), null);
    assert.equal(getTelemetryControl(), null);
    assert.equal(encoderHooksConfigured, true);
    assert.equal(frigateClientHooksConfigured, true);
    assert.equal(frigateMasksHooksConfigured, true);
    assert.equal(go2rtcHooksCalls.length, 1);
    assert.equal(typeof go2rtcHooksCalls[0].onPushFrame, 'function');
    assert.equal(typeof go2rtcHooksCalls[0].onSeedOfflineSnapshots, 'function');
    assert.equal(Object.hasOwn(go2rtcHooksCalls[0], 'onUpstreamRecovered'), false);
    assert.equal(decoderStopHandlerSet, true);

    manager.onEventPending(cam);
    manager.onEventCreated(cam, {event_id: 'ev-1', review_id: 'rv-1', no_video: false});
    assert.equal(notified.length, 2);
    assert.equal(notified[0].extra, undefined);
    assert.deepEqual(notified[1].extra, {event_id: 'ev-1', review_id: 'rv-1', no_video: false});

    manager.onEncoderDrop();
    assert.deepEqual(reconnectSyncCalls, [[cam]]);

    manager.onInitialTelemetryLoaded();
    assert.equal(maskSyncCalls.length, 1);
    assert.deepEqual(maskSyncCalls[0], {forceResync: false, shuttingDown: false});

    manager.onDeviceOnlineResume(cam);
    assert.deepEqual(startedEncoders, [cam]);

    manager.onWsClosedStop(cam);
    manager.onDeviceOfflineStop(cam);
    assert.equal(stoppedCams.length, 2);
    assert.equal(stoppedCams[0].opts && stoppedCams[0].opts.initiator, 'error/eufy-disconnect');
    assert.equal(stoppedCams[1].opts && stoppedCams[1].opts.initiator, 'error/device-offline');
  });

  it('safely treats null notifier, null platform, null frigate, and null go2rtc as no-ops', () => {
    // Verify: direct-RTSP setups with null optional ports never throw on attach or callbacks.
    const cam = new Camera({name: 'direct_mgr', rtsp_url: 'rtsp://127.0.0.1:8554/direct_mgr'});
    const manager = createSessionManager({
      cams: [cam],
      bySerial: new Map(),
      isShuttingDown: () => false,
      platform: null,
      notifier: null,
      frigate: null,
      go2rtc: null,
      detection: null,
      media: buildMediaStub(),
    });
    manager.attach();
    assert.doesNotThrow(() => manager.onEncoderDrop());
    assert.doesNotThrow(() => manager.onInitialTelemetryLoaded());
    assert.doesNotThrow(() => manager.onEventPending(cam));
    assert.doesNotThrow(() => manager.onEventCreated(cam, {event_id: 'e', review_id: 'r', no_video: false}));
  });

  it('fans out a single platform argument to all orchestrator role getters on attach', () => {
    // Verify: passing one platform property populates all five OrchestratorContext getters.
    const platform = buildPlatformStub();
    const manager = createSessionManager({
      cams: [],
      bySerial: new Map(),
      isShuttingDown: () => false,
      platform,
      notifier: null,
      frigate: buildFrigateStub(),
      go2rtc: {bindViewerHooks: NOOP},
      detection: null,
      media: buildMediaStub(),
    });
    manager.attach();
    assert.equal(getPlatform(), platform);
    assert.equal(getStreamControl(), platform);
    assert.equal(getRtspControl(), platform);
    assert.equal(getRecordingSource(), platform);
    assert.equal(getTelemetryControl(), platform);
  });

  it('stores the exact injected media and Frigate port objects on the orchestrator context on attach', () => {
    // Verify: createSessionManager({... media, frigate}) + attach() stores the same media and frigate objects on
    // OrchestratorContext, and leaves getFrigate() throwing when frigate is null.
    const media = buildMediaStub();
    const frigate = buildFrigateStub();
    const manager = createSessionManager({
      cams: [],
      bySerial: new Map(),
      isShuttingDown: () => false,
      platform: null,
      notifier: null,
      frigate,
      go2rtc: {bindViewerHooks: NOOP},
      detection: null,
      media,
    });
    assert.throws(() => getMedia(), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });
    assert.throws(() => getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });

    manager.attach();
    assert.equal(getMedia(), media);
    assert.equal(getFrigate(), frigate);

    resetOrchestratorContext();
    const nullFrigateMedia = buildMediaStub();
    const nullFrigateMgr = createSessionManager({
      cams: [],
      bySerial: new Map(),
      isShuttingDown: () => false,
      platform: null,
      notifier: null,
      frigate: null,
      go2rtc: null,
      detection: null,
      media: nullFrigateMedia,
    });
    nullFrigateMgr.attach();
    assert.equal(getMedia(), nullFrigateMedia);
    assert.throws(() => getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });
  });

  it('registers arbitrate as default during attach even when session facade was never initialized', () => {
    // Verify: sessionManager.attach registers the arbitrator directly without relying on import side effects.
    const arbitratorPath = require.resolve('../../../src/session/arbitrator');
    /** @type {Array<number|undefined>} */
    const spyCalls = [];
    const spyArbitrate = (/** @type {number|undefined} */ now) => {
      spyCalls.push(now);
    };

    withModuleStubs({[arbitratorPath]: {arbitrate: spyArbitrate}}, () => {
      const freshCtx = require('../../../src/session/context');
      const freshMgr = require('../../../src/session/manager');
      const manager = freshMgr.createSessionManager({
        cams: [],
        bySerial: new Map(),
        isShuttingDown: () => false,
        platform: null,
        notifier: null,
        frigate: null,
        go2rtc: null,
        detection: null,
        media: buildMediaStub(),
      });
      freshCtx.invokeArbitrate(11);
      assert.deepEqual(spyCalls, [], 'createSessionManager must not register arbitrator before attach');

      manager.attach();
      freshCtx.invokeArbitrate(22);
      assert.deepEqual(spyCalls, [22], 'attach must register arbitrator');

      freshCtx.resetOrchestratorContext();
      freshCtx.invokeArbitrate(33);
      assert.deepEqual(spyCalls, [22, 33], 'resetOrchestratorContext must restore arbitrator registered by attach');
    });
  });

  it('rejects omitted or incomplete platform, frigate, go2rtc, and media dependencies loudly', () => {
    // Verify: createSessionManager never falls back to concrete adapters or media modules when args are missing.
    const base = {
      cams: [],
      bySerial: new Map(),
      isShuttingDown: () => false,
      platform: null,
      notifier: null,
      frigate: buildFrigateStub(),
      go2rtc: {bindViewerHooks: NOOP},
      detection: null,
      media: buildMediaStub(),
    };
    const callRaw = (/** @type {unknown} */ opts) =>
      createSessionManager(/** @type {import('../../../src/session/manager').SessionManagerDeps} */ (opts));

    assert.throws(() => callRaw(null), TypeError);
    assert.throws(() => callRaw('invalid'), TypeError);
    assert.throws(() => callRaw({...base, platform: undefined}), TypeError);
    assert.throws(() => callRaw({...base, platform: 'bad-platform'}), TypeError);
    assert.throws(() => callRaw({...base, notifier: {}}), TypeError);
    assert.throws(() => callRaw({...base, notifier: 'bad-notifier'}), TypeError);
    assert.throws(() => callRaw({...base, frigate: undefined}), TypeError);
    assert.throws(() => callRaw({...base, frigate: {bindFrigateClientHooks: NOOP}}), TypeError);
    assert.throws(() => callRaw({...base, frigate: {...buildFrigateStub(), frigateEvent: undefined}}), TypeError);
    assert.throws(
      () => callRaw({...base, frigate: {...buildFrigateStub(), isFrigateCameraIdle: undefined}}),
      TypeError
    );
    assert.throws(
      () => callRaw({...base, frigate: {...buildFrigateStub(), checkPeriodicMaskSync: undefined}}),
      TypeError
    );
    assert.throws(() => callRaw({...base, go2rtc: undefined}), TypeError);
    assert.throws(() => callRaw({...base, go2rtc: {}}), TypeError);
    assert.throws(() => callRaw({...base, media: undefined}), TypeError);
    assert.throws(() => callRaw({...base, media: {startEncoder: NOOP}}), TypeError);
    assert.throws(() => callRaw({...base, media: {...buildMediaStub(), onVideo: undefined}}), TypeError);
    assert.throws(() => callRaw({...base, media: {...buildMediaStub(), onAudio: undefined}}), TypeError);
    assert.throws(() => callRaw({...base, media: {...buildMediaStub(), flushDecoderInput: undefined}}), TypeError);
    assert.throws(() => callRaw({...base, media: {...buildMediaStub(), offlineSnapshotSeedMs: 0}}), TypeError);
    assert.throws(() => callRaw({...base, media: {...buildMediaStub(), offlineSnapshotSeedMs: Number.NaN}}), TypeError);
  });

  it('sets privacy inspector from detection.inspectCamera and invokes bind* port methods on attach', () => {
    // Verify: attach() stores detection.inspectCamera directly on orchestratorContext and invokes
    // bindDecoderStopHandler, bindRtspDropHandler, bindEncoderHooks, bindFrigateClientHooks,
    // bindFrigateMasksHooks, and bindViewerHooks.
    const cam = new Camera({name: 'bind_mgr_cam', rtsp_url: 'rtsp://127.0.0.1:8554/bind_mgr_cam'});
    const isShuttingDown = () => false;
    const stopCam = () => {};
    /** @type {Array<{ cam: Camera, now: number }>} */
    const inspected = [];
    const inspectCamera = (/** @type {Camera} */ c, /** @type {number} */ now) => {
      inspected.push({cam: c, now});
    };
    /** @type {unknown} */
    let boundDecoderStop = null;
    /** @type {unknown} */
    let boundRtspDrop = null;
    /** @type {Record<string, unknown>|null} */
    let boundEncoderHooks = null;
    /** @type {Record<string, unknown>|null} */
    let boundFrigateClientHooks = null;
    /** @type {Record<string, unknown>|null} */
    let boundFrigateMasksHooks = null;
    /** @type {Record<string, unknown>|null} */
    let boundViewerHooks = null;

    const media = buildMediaStub({
      bindDecoderStopHandler: (fn) => {
        boundDecoderStop = fn;
      },
      bindRtspDropHandler: (fn) => {
        boundRtspDrop = fn;
      },
      bindEncoderHooks: (hooks) => {
        boundEncoderHooks = hooks;
      },
    });
    const frigate = buildFrigateStub({
      bindFrigateClientHooks: (hooks) => {
        boundFrigateClientHooks = hooks;
      },
      bindFrigateMasksHooks: (hooks) => {
        boundFrigateMasksHooks = hooks;
      },
    });

    const manager = createSessionManager({
      cams: [cam],
      bySerial: new Map(),
      isShuttingDown,
      platform: null,
      notifier: null,
      frigate,
      go2rtc: {
        bindViewerHooks: (hooks) => {
          boundViewerHooks = hooks;
        },
      },
      detection: {inspectCamera},
      media,
      stopCam,
    });

    assert.equal(orchestratorContext.getPrivacyMaskInspector(), null);
    assert.equal(boundDecoderStop, null);
    assert.equal(boundRtspDrop, null);

    manager.attach();

    assert.equal(orchestratorContext.getPrivacyMaskInspector(), inspectCamera);
    const activeInspector = orchestratorContext.getPrivacyMaskInspector();
    if (activeInspector) {
      activeInspector(cam, 12_345);
    }
    assert.deepEqual(inspected, [{cam, now: 12_345}]);
    assert.equal(boundDecoderStop, stopCam);
    assert.equal(boundRtspDrop, handleRtspStreamDropped);
    assert.deepEqual(boundEncoderHooks, {
      isShuttingDown,
      onEncoderDrop: manager.onEncoderDrop,
    });
    assert.deepEqual(boundFrigateClientHooks, {
      onPushFrame: media.pushFrameToEncoder,
      onEventPending: manager.onEventPending,
      onEventCreated: manager.onEventCreated,
    });
    assert.deepEqual(boundFrigateMasksHooks, {
      onSeedOfflineSnapshots: media.seedOfflineCameraSnapshots,
    });
    assert.deepEqual(boundViewerHooks, {
      offlineSnapshotSeedMs: media.offlineSnapshotSeedMs,
      onPushFrame: media.pushFrameToEncoder,
      onSeedOfflineSnapshots: media.seedOfflineCameraSnapshots,
    });

    const clearManager = createSessionManager({
      cams: [cam],
      bySerial: new Map(),
      isShuttingDown,
      platform: null,
      notifier: null,
      frigate: null,
      go2rtc: null,
      detection: null,
      media: buildMediaStub(),
    });
    clearManager.attach();
    assert.equal(orchestratorContext.getPrivacyMaskInspector(), null);
  });

  it('exposes frozen manager.ptz coordinator facade and wires detection PTZ hooks on attach()', async () => {
    const cam = new Camera({
      serial: 'SN0000002301',
      name: 'mgr_ptz_cam',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    /** @type {string[]} */
    const ptzMoves = [];
    /** @type {string[]} */
    const detEvents = [];
    const platform = {
      ...buildPlatformStub(),
      ptzMove: async (/** @type {Camera} */ c, /** @type {string} */ dir) => {
        ptzMoves.push(c.getName() + ':' + dir);
        return {ok: true};
      },
      ptzGotoPreset: async () => ({ok: true}),
      ptzSavePreset: async () => ({ok: true}),
      ptzDeletePreset: async () => ({ok: true}),
      ptzCalibrate: async () => ({ok: true}),
    };
    const manager = createSessionManager({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      isShuttingDown: () => false,
      platform,
      notifier: null,
      frigate: null,
      go2rtc: null,
      detection: {
        inspectCamera: null,
        onPtzMoveStarted: (c) => {
          detEvents.push('start:' + c.getName());
        },
        onPtzMoveSettled: (c) => {
          detEvents.push('settle:' + c.getName());
        },
      },
      media: buildMediaStub(),
    });

    assert.ok(manager.ptz);
    assert.equal(Object.isFrozen(manager.ptz), true);
    manager.attach();

    assert.ok(orchestratorContext.getDetectionPtzHooks());
    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);
    const res = await manager.ptz.moveStep(cam, 'left', 1200);
    assert.equal(res.ok, true);
    assert.deepEqual(ptzMoves, ['mgr_ptz_cam:left']);
    assert.deepEqual(detEvents, ['start:mgr_ptz_cam']);
  });

  it('Verify: onDownloadFailedStop stops active download session only and passes error/download-failed', () => {
    const cam = new Camera({serial: 'SN0000002302', name: 'mgr_dl_cam', mode: 'backfill', startup_snapshot: false});
    /** @type {Array<{ name: string, reason: string, opts: Record<string, unknown> }>} */
    const stopCalls = [];
    const manager = createSessionManager({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      isShuttingDown: () => false,
      platform: buildPlatformStub(),
      notifier: null,
      frigate: null,
      go2rtc: null,
      media: buildMediaStub(),
      stopCam: (c, reason, opts) => {
        stopCalls.push({name: c.getName(), reason, opts: /** @type {Record<string, unknown>} */ (opts || {})});
      },
    });
    manager.attach();

    const hook = manager.eufyHooks.onDownloadFailedStop;
    assert.equal(typeof hook, 'function');

    // Idle or live P2P session must not be stopped by a stale download failure.
    cam.beginSession('p2p', 1000, false);
    if (hook) hook(cam, new Error('late demux error'));
    assert.equal(stopCalls.length, 0);
    cam.endSession(1100, {hadVideo: false, closedMode: 'p2p'});

    // Active download session stops cleanly with error/download-failed.
    cam.beginBackfillDownload(
      {
        storagePath: 'clip.mp4',
        cipherId: 0,
        clipMs: 1000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      2000
    );
    if (hook) hook(cam, new Error('ffprobe failed'));
    assert.equal(stopCalls.length, 1);
    assert.equal(stopCalls[0].name, 'mgr_dl_cam');
    assert.equal(stopCalls[0].reason, 'clip download failed (ffprobe failed)');
    assert.deepEqual(stopCalls[0].opts, {preemptedByViewer: false, initiator: 'error/download-failed'});
  });
});
