// Verify: OrchestratorContext camera registry, station transition tracking, injected media/Frigate ports,
// housekeeping timers, and error rate limiting in src/session/context.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for OrchestratorContext camera registry, station transition tracking, housekeeping timers,
 * and error rate limiting (src/session/context.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {Camera} = require('../../../src/domain/camera');
const {StationRegistry, stations} = require('../../../src/domain/station');
const {
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  configureOrchestratorPorts,
  getCams,
  findCameraBySerial,
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  getMedia,
  getFrigate,
  isPlatformReady,
  getActiveStationTransitionCount,
  resumeOfflineCameraIfNeeded,
} = require('../../../src/session/context');
const orchestrator = require('../../../src/session');

describe('OrchestratorContext State & Transitions (src/session/context.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('tracks configured cameras, serial lookup, and station transitions in context.js', () => {
    // Verify context.js stores camera collections, serial lookup, and active station transition counts.
    const cam = new Camera({serial: 'SN0000000301', name: 'ctx_cam', mode: 'p2p'});
    const map = new Map([[cam.getSerial(), cam]]);
    configureOrchestratorContext([cam], map, () => false);
    assert.deepEqual(getCams(), [cam]);
    assert.equal(findCameraBySerial('SN0000000301'), cam);
    assert.equal(findCameraBySerial('MISSING'), undefined);
    assert.equal(getActiveStationTransitionCount(), 0);
  });

  it(
    'encapsulates camera list, serial map, shutdown predicate, arbitrator, and housekeeping ' +
      'in OrchestratorContext',
    async (t) => {
      // Verify OrchestratorContext constructs isolated state, resets in one call, and leaves zero module-level let
      // globals or import-time registerArbitrator() calls across src/session/*.
      assert.equal(typeof OrchestratorContext, 'function');
      assert.equal(orchestrator.OrchestratorContext, OrchestratorContext);
      assert.equal(orchestrator.resetOrchestratorContext, resetOrchestratorContext);
      assert.equal(orchestratorContext instanceof OrchestratorContext, true);

      t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
      const isoCam = new Camera({serial: 'SN0000000821', name: 'iso_orch_cam', mode: 'p2p'});
      const isoMap = new Map([[isoCam.getSerial(), isoCam]]);
      const isoStations = new StationRegistry();
      /** @type {Array<number|undefined>} */
      const arbitrated = [];
      let shuttingDown = false;

      const ctx = new OrchestratorContext({
        cams: [isoCam],
        bySerial: isoMap,
        isShuttingDown: () => shuttingDown,
        arbitrate: (now) => arbitrated.push(now),
        stationRegistry: isoStations,
      });

      // Isolated context never mutates the module-level default orchestratorContext.
      assert.deepEqual(getCams(), []);
      assert.equal(findCameraBySerial('SN0000000821'), undefined);
      assert.deepEqual(ctx.getCams(), [isoCam]);
      assert.equal(ctx.findCameraBySerial('SN0000000821'), isoCam);
      assert.equal(ctx.isShuttingDown(), false);
      shuttingDown = true;
      assert.equal(ctx.isShuttingDown(), true);

      ctx.invokeArbitrate(42_000);
      assert.deepEqual(arbitrated, [42_000]);

      // Station transitions, housekeeping timer, and error rate-limit gate live on OrchestratorContext.
      /** @type {(() => void)|null} */
      let releaseTransition = null;
      const transitionDone = new Promise((resolve) => {
        releaseTransition = /** @type {() => void} */ (resolve);
      });
      ctx.setStationTransition(isoCam, transitionDone);
      assert.equal(ctx.getActiveStationTransitionCount(), 1);
      assert.equal(getActiveStationTransitionCount(), 0, 'isolated context must not touch global station transitions');
      const releaseFn = /** @type {(() => void)|null} */ (releaseTransition);
      if (releaseFn) releaseFn();
      await ctx.waitForStationTransitions();
      assert.equal(ctx.getActiveStationTransitionCount(), 0);

      let ticks = 0;
      ctx.startHousekeepingLoop(500, () => {
        ticks += 1;
      });
      t.mock.timers.tick(1_500);
      assert.equal(ticks, 3);

      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 10_000).allowed, true);
      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 15_000).allowed, false);

      // Override arbitrator temporarily, then verify single-call reset() clears state and restores default arbitrator.
      ctx.registerArbitrator(() => arbitrated.push(-1));
      ctx.invokeArbitrate(99_000);
      assert.deepEqual(arbitrated, [42_000, -1]);

      ctx.reset();
      assert.deepEqual(ctx.getCams(), []);
      assert.equal(ctx.findCameraBySerial('SN0000000821'), undefined);
      assert.equal(ctx.isShuttingDown(), false);
      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 15_000).allowed, true);
      t.mock.timers.tick(1_000);
      assert.equal(ticks, 3, 'reset() must stop the context housekeeping loop');
      ctx.invokeArbitrate(77_000);
      assert.deepEqual(arbitrated, [42_000, -1, 77_000], 'reset() must restore initial default arbitrator');

      // Default facade resetOrchestratorContext() clears configured cameras and restores wired arbitrate in one call.
      configureOrchestratorContext([isoCam], isoMap, () => true);
      assert.deepEqual(getCams(), [isoCam]);
      resetOrchestratorContext();
      assert.deepEqual(getCams(), []);
    }
  );

  it('defaults platform and role ports to null and resets ports and privacy inspector to null', () => {
    // Verify: OrchestratorContext never falls back to defaultEufyWsPlatform when unconfigured or reset.
    const ctx = new OrchestratorContext();
    assert.equal(ctx.getPlatform(), null);
    assert.equal(ctx.getStreamControl(), null);
    assert.equal(ctx.getRtspControl(), null);
    assert.equal(ctx.getRecordingSource(), null);
    assert.equal(ctx.getTelemetryControl(), null);
    assert.equal(ctx.isPlatformReady(), false);
    assert.equal(ctx.isPlatformSettledForEvents(10_000, 1_000), false);
    assert.equal(ctx.canRunStartupProbeNow(10_000, 1_000), false);
    assert.equal(ctx.getPrivacyMaskInspector(), null);

    // Partial role override does not inherit a default platform.
    const stubStreamControl = {
      startLiveStream: async () => ({ok: true}),
      stopLiveStream: async () => ({ok: true}),
      prepareP2pRetry: async () => {},
    };
    ctx.configurePorts({streamControl: stubStreamControl});
    assert.equal(ctx.getPlatform(), null);
    assert.equal(ctx.getStreamControl(), stubStreamControl);
    assert.equal(ctx.getRtspControl(), null);
    assert.equal(ctx.getRecordingSource(), null);
    assert.equal(ctx.getTelemetryControl(), null);

    // Omitting eufyPlatform clears all ports to null rather than reviving a default adapter.
    ctx.configurePorts({});
    assert.equal(ctx.getPlatform(), null);
    assert.equal(ctx.getStreamControl(), null);
    ctx.configurePorts({eufyPlatform: undefined});
    assert.equal(ctx.getPlatform(), null);

    // Module-level context and reset() also restore all ports and privacy inspector to null.
    const inspector = () => {};
    ctx.setPrivacyMaskInspector(inspector);
    assert.equal(ctx.getPrivacyMaskInspector(), inspector);
    ctx.reset();
    assert.equal(ctx.getPrivacyMaskInspector(), null);
    assert.equal(ctx.getPlatform(), null);
    assert.equal(ctx.getStreamControl(), null);

    configureOrchestratorPorts({eufyPlatform: undefined});
    assert.equal(getPlatform(), null);
    assert.equal(getStreamControl(), null);
    assert.equal(getRtspControl(), null);
    assert.equal(getRecordingSource(), null);
    assert.equal(getTelemetryControl(), null);
    assert.equal(isPlatformReady(), false);
  });

  it('stores injected media and Frigate ports with fail-loud accessors and routes offline resume through media', () => {
    // Verify: getMedia() and getFrigate() throw exact messages when unwired, return injected objects after
    // configurePorts({media, frigate}), clear on reset(), and route resumeOfflineCameraIfNeeded through this.media.
    const ctx = new OrchestratorContext();
    assert.throws(() => ctx.getMedia(), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });
    assert.throws(() => ctx.getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });

    resetOrchestratorContext();
    assert.throws(() => getMedia(), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });
    assert.throws(() => getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });

    const offlineCam = new Camera({serial: 'SN0000000399', name: 'offline_ctx_cam', mode: 'p2p'});
    offlineCam.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
    offlineCam.pauseEncoderForOffline();
    assert.throws(() => resumeOfflineCameraIfNeeded(offlineCam, 'unwired motion'), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });

    /** @type {string[]} */
    const mediaCalls = [];
    const realPorts = buildRealSessionPorts();
    const injectedMedia = Object.freeze({
      ...realPorts.media,
      renderCameraCards: (/** @type {Camera} */ c) => {
        mediaCalls.push('render:' + c.getName());
      },
      startEncoder: (/** @type {Camera} */ c) => {
        mediaCalls.push('start:' + c.getName());
      },
      pushFrameToEncoder: (/** @type {Camera} */ c) => {
        mediaCalls.push('push:' + c.getName());
      },
    });
    const injectedFrigate = Object.freeze({...realPorts.frigate});

    ctx.configurePorts({media: injectedMedia, frigate: injectedFrigate});
    assert.equal(ctx.getMedia(), injectedMedia);
    assert.equal(ctx.getFrigate(), injectedFrigate);

    // Subsequent platform-only port updates preserve already-wired media and Frigate ports.
    ctx.configurePorts({
      streamControl: {
        startLiveStream: async () => ({ok: true}),
        stopLiveStream: async () => ({ok: true}),
        prepareP2pRetry: async () => {},
      },
    });
    assert.equal(ctx.getMedia(), injectedMedia);
    assert.equal(ctx.getFrigate(), injectedFrigate);

    ctx.reset();
    assert.throws(() => ctx.getMedia(), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });
    assert.throws(() => ctx.getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });

    configureOrchestratorPorts({media: injectedMedia, frigate: injectedFrigate});
    assert.equal(getMedia(), injectedMedia);
    assert.equal(getFrigate(), injectedFrigate);

    offlineCam.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
    offlineCam.pauseEncoderForOffline();
    resumeOfflineCameraIfNeeded(offlineCam, 'motion');
    assert.deepEqual(mediaCalls, ['render:offline_ctx_cam', 'start:offline_ctx_cam', 'push:offline_ctx_cam']);

    resetOrchestratorContext();
    assert.throws(() => getMedia(), {
      name: 'Error',
      message: 'session media port is not wired (createSessionManager)',
    });
    assert.throws(() => getFrigate(), {
      name: 'Error',
      message: 'session frigate port is not wired (createSessionManager)',
    });
  });

  it('tracks station reconnect timers on OrchestratorContext and clears them on resetStationOrchestration', (t) => {
    // Verify: OrchestratorContext owns per-station reconnect timers and resetStationOrchestration() cancels pending
    // timers without leaving open handles.
    const ctx = new OrchestratorContext();
    /** @type {string[]} */
    const fired = [];

    // 1. Real setTimeout handle is cleared immediately by resetStationOrchestration() (no open handle left behind).
    ctx.scheduleStationReconnectTimer('HB0000000900', 30_000, () => {
      fired.push('real-leak');
    });
    assert.equal(ctx.hasStationReconnectTimer('HB0000000900'), true);
    ctx.resetStationOrchestration();
    assert.equal(ctx.hasStationReconnectTimer('HB0000000900'), false);

    // 2. Deterministic timer replacement, per-station cancel, and resetStationOrchestration() under mock timers.
    t.mock.timers.enable({apis: ['setTimeout']});
    ctx.scheduleStationReconnectTimer('HB0000000901', 3_000, () => {
      fired.push('hb1-first');
    });
    t.mock.timers.tick(1_000);
    ctx.scheduleStationReconnectTimer('HB0000000901', 3_000, () => {
      fired.push('hb1-second');
    });
    ctx.scheduleStationReconnectTimer('HB0000000902', 3_000, () => {
      fired.push('hb2');
    });
    ctx.clearStationReconnectTimer('HB0000000902');
    assert.equal(ctx.hasStationReconnectTimer('HB0000000901'), true);
    assert.equal(ctx.hasStationReconnectTimer('HB0000000902'), false);

    ctx.resetStationOrchestration();
    assert.equal(ctx.hasStationReconnectTimer('HB0000000901'), false);
    t.mock.timers.tick(5_000);
    assert.deepEqual(fired, /** @type {string[]} */ ([]));

    // 3. Firing timer removes its own entry cleanly.
    ctx.scheduleStationReconnectTimer('HB0000000903', 3_000, () => {
      fired.push('hb3-fired');
    });
    assert.equal(ctx.hasStationReconnectTimer('HB0000000903'), true);
    t.mock.timers.tick(3_000);
    assert.equal(ctx.hasStationReconnectTimer('HB0000000903'), false);
    assert.deepEqual(fired, ['hb3-fired']);
  });

  it('manages ptzControl role port, per-camera PTZ loop timers, and PTZ lifecycle hooks on OrchestratorContext', () => {
    const ctx = new OrchestratorContext();
    assert.equal(ctx.getPtzControl(), null);
    assert.equal(ctx.getDetectionPtzHooks(), null);

    const stubPtzControl = {
      ptzMove: async () => ({ok: true}),
      ptzGotoPreset: async () => ({ok: true}),
      ptzSavePreset: async () => ({ok: true}),
      ptzDeletePreset: async () => ({ok: true}),
      ptzCalibrate: async () => ({ok: true}),
    };
    ctx.configurePorts({ptzControl: stubPtzControl});
    assert.equal(ctx.getPtzControl(), stubPtzControl);

    const loop = ctx.acquirePtzLoopState('cam_a');
    loop.stepTimer.after(10_000, () => {});
    assert.equal(loop.stepTimer.isActive(), true);
    const canceled = ctx.cancelPtzLoopTimers('cam_a');
    assert.equal(canceled.epoch, 1);
    assert.equal(canceled.stepTimer.isActive(), false);

    ctx.reset();
    assert.equal(ctx.getPtzControl(), null);
  });
});
