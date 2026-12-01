/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for split stream orchestrator modules under src/services/orchestrator/:
 * context, wake, arbitration, backfill-queue, event-router (frozen handler table), housekeeping,
 * and src/services/stream-orchestrator.js facade re-exports.
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');

const {
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  getCams,
  findCameraBySerial,
  getActiveStationTransitionCount,
} = require('../../../src/services/orchestrator/context');
const {
  wakeCameraExternal,
  trigger,
  callStartLivestreamGuarded,
  stop,
} = require('../../../src/services/orchestrator/wake');
const {arbitrate} = require('../../../src/services/orchestrator/arbitration');
const {handleDatabaseQueryResult, processBackfillQueue} = require('../../../src/services/orchestrator/backfill-queue');
const {
  onEvent,
  handleRtspStreamDropped,
  DEVICE_EVENT_HANDLERS,
} = require('../../../src/services/orchestrator/event-router');
const {
  runHousekeepingTick,
  startHousekeepingLoop,
  resetHousekeepingErrorState,
} = require('../../../src/services/orchestrator/housekeeping');
const orchestrator = require('../../../src/services/stream-orchestrator');
const {
  registerEufySubsystems,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../../src/services/eufy/ws-transport');
const {Camera, WakeRequest, WAKE_KINDS} = require('../../../src/domain/camera');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {dispatchWakeTargets} = require('../../../src/services/wake-request');
const {StationRegistry, stations} = require('../../../src/domain/station');
const {log} = require('../../../src/logger');

describe('src/services/orchestrator split modules', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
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

  it('rejects unsupported direct rtsp_url cameras in wake.js wakeCameraExternal', () => {
    // Verify wake.js returns unsupported for direct rtsp_url cameras without requiring eufy-security-ws.
    const directCam = new Camera({
      serial: 'SN0000000302',
      name: 'direct_wake_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/direct_wake_cam',
    });
    orchestrator.initOrchestrator([directCam], new Map([[directCam.getSerial(), directCam]]), () => false);
    const res = wakeCameraExternal(directCam, {
      durationMs: 30_000,
      reason: 'unit test',
      createEvent: false,
    });
    assert.equal(res.status, 'unsupported');
    assert.equal(res.camera, 'direct_wake_cam');
  });

  it('exposes a frozen device event handler table in event-router.js', () => {
    // Verify event-router.js dispatches device events through a frozen lookup table and ignores unknown serials.
    assert.equal(Object.isFrozen(DEVICE_EVENT_HANDLERS), true);
    for (const key of [
      'livestream video data',
      'livestream audio data',
      'download video data',
      'download audio data',
      'download started',
      'download finished',
      'rtsp livestream started',
      'rtsp livestream stopped',
      'livestream started',
      'livestream stopped',
      'property changed',
    ]) {
      assert.equal(typeof DEVICE_EVENT_HANDLERS[key], 'function', 'missing handler for ' + key);
    }
    onEvent({source: 'device', event: 'motion detected', serialNumber: 'SN0000000999', state: true});
  });

  it('runs idle arbitration, backfill queue, and housekeeping ticks safely when empty', async () => {
    // Verify arbitration, backfill-queue, and housekeeping execute cleanly with an empty camera set.
    orchestrator.initOrchestrator([], new Map(), () => false);
    arbitrate(1_000_000);
    await processBackfillQueue(1_000_000);
    runHousekeepingTick(1_000_000);
    assert.equal(typeof startHousekeepingLoop, 'function');
    assert.equal(typeof orchestrator.stopHousekeepingLoop, 'function');
    startHousekeepingLoop();
    orchestrator.stopHousekeepingLoop();
  });

  it('re-exports the full orchestrator API from src/services/stream-orchestrator.js with <=3 param wake.js', () => {
    // Verify wake.js takes <=3 params while stream-orchestrator.js exposes the full facade contract.
    assert.equal(trigger.length, 2);
    assert.equal(stop.length, 2);
    assert.equal(orchestrator.getActiveStationTransitionCount, getActiveStationTransitionCount);
    assert.equal(orchestrator.wakeCameraExternal, wakeCameraExternal);
    assert.equal(orchestrator.trigger, trigger);
    assert.equal(orchestrator.stop, stop);
    assert.equal(orchestrator.arbitrate, arbitrate);
    assert.equal(orchestrator.onEvent, onEvent);
    assert.equal(orchestrator.handleRtspStreamDropped, handleRtspStreamDropped);
    assert.equal(orchestrator.processBackfillQueue, processBackfillQueue);
    assert.equal(orchestrator.runHousekeepingTick, runHousekeepingTick);
    assert.equal(orchestrator.startHousekeepingLoop, startHousekeepingLoop);
    assert.equal(typeof orchestrator.waitForStationTransitions, 'function');
    assert.equal(typeof resetHousekeepingErrorState, 'function');
  });

  it('catches floating background RPC rejections in wake.js offline refresh and post-stop get_properties', async () => {
    // Verify offline api-wake refresh and post-stop device.get_properties never leak unhandled rejections.
    /** @type {unknown[]} */
    const unhandled = [];
    const onUnhandled = (/** @type {unknown} */ err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const debugs = [];
    const origWarn = log.warn;
    const origDebug = log.debug;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    log.debug = (_scope, ...args) => debugs.push(args.join(' '));

    let throwOnResume = false;
    class GuardWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        GuardWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        setImmediate(() => {
          if (msg.command === 'set_api_schema') {
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          } else if (msg.command === 'start_listening') {
            this.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
          } else if (msg.command === 'driver.poll_refresh') {
            this.emit(
              'message',
              JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'poll_failed'})
            );
          } else if (msg.command === 'device.get_properties') {
            this.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {properties: {state: {value: 1}, battery: {value: 92}}},
              })
            );
          } else {
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          }
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {GuardWs|null} */
    GuardWs.last = null;

    const offlineCam = new Camera({serial: 'SN0000000310', name: 'offline_cam', mode: 'p2p'});
    const liveCam = new Camera({serial: 'SN0000000311', name: 'live_cam', mode: 'p2p'});
    const cams = [offlineCam, liveCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (GuardWs)
        ),
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {
          if (throwOnResume) {
            throw new Error('simulated post-stop resume failure');
          }
        },
      });
      connectWs();
      const guardWs = /** @type {GuardWs|null} */ (GuardWs.last);
      assert.ok(guardWs);
      guardWs.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      offlineCam.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
      registerEufySubsystems({
        onRecoverDriverAndStations: async () => {
          throw new Error('simulated offline recovery failure');
        },
      });

      const wakeRes = wakeCameraExternal(offlineCam, {
        durationMs: 30_000,
        reason: 'unit-offline-wake',
        createEvent: false,
      });
      assert.equal(wakeRes.status, 'offline');
      await flushAsync(6);

      liveCam.applyTelemetryProperties({state: 1, battery: 92, chargingStatus: 2, wifiRssi: -60}, false);
      liveCam.beginSession('p2p', Date.now(), false);
      liveCam.getSession().setGotVideo(true);
      throwOnResume = true;
      stop(liveCam, 'idle timeout', {initiator: 'bridge'});
      await flushAsync(6);

      assert.deepEqual(unhandled, []);
      assert.equal(
        warnings.some((line) => line.includes('simulated offline recovery failure')),
        true
      );
      assert.equal(
        debugs.some((line) => line.includes('simulated post-stop resume failure')),
        true
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      log.warn = origWarn;
      log.debug = origDebug;
      registerEufySubsystems({onRecoverDriverAndStations: async () => {}});
      stopWsClient();
    }
  });

  it('routes dispatchWakeTargets, wakeCameraExternal, and trigger through WakeRequest.fromTrigger', async (t) => {
    // Verify R-04c collapses runtime createEvent conditional WakeRequest chains in wake-request.js and wake.js.
    class ReadyWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        ReadyWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        setImmediate(() => {
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {ReadyWs|null} */
    ReadyWs.last = null;

    const cam = new Camera({serial: 'SN0000000312', name: 'trigger_cam', mode: 'p2p'});
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ReadyWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const readyWs = /** @type {ReadyWs|null} */ (ReadyWs.last);
      assert.ok(readyWs);
      readyWs.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      const fromTriggerSpy = t.mock.method(WakeRequest, 'fromTrigger');
      const dispatched = dispatchWakeTargets([cam], {
        rawDuration: 20,
        reason: 'http-wake',
        createEvent: false,
        wakeCameraExternal: (_target, req) => ({camera: 'trigger_cam', status: 'scheduled', kind: req.kind}),
      });
      assert.equal(dispatched[0].kind, 'view');
      assert.equal(fromTriggerSpy.mock.callCount(), 1);

      const extRes = wakeCameraExternal(cam, {
        durationMs: 25_000,
        reason: 'ext-wake',
        createEvent: true,
        delayMs: 2500,
      });
      assert.equal(extRes.status, 'scheduled');
      assert.equal(fromTriggerSpy.mock.callCount(), 2);
      cam.clearApiWakeTimer();

      trigger(cam, {reason: 'live view', ms: 15_000, kind: WAKE_KINDS.VIEW, initiator: 'viewer'});
      assert.equal(fromTriggerSpy.mock.callCount(), 3);
      stop(cam, 'test done', {initiator: 'bridge'});
      await flushAsync(4);
    } finally {
      cam.clearApiWakeTimer();
      stopWsClient();
    }
  });

  it('stops newly woken or restarted livestreams in callStartLivestreamGuarded when preempted mid-RPC', async () => {
    // Verify callStartLivestreamGuarded sends device.stop_livestream and logs wake vs retry messages on preemption.
    assert.equal(typeof callStartLivestreamGuarded, 'function');
    /** @type {string[]} */
    const infos = [];
    const origInfo = log.info;
    log.info = (_scope, ...args) => infos.push(args.join(' '));

    /** @type {Array<Record<string, unknown>>} */
    const sentCommands = [];
    let preemptDuringStart = false;
    /** @type {Camera|null} */
    let activeCam = null;

    class PreemptWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        PreemptWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        sentCommands.push(msg);
        if (cb) cb(null);
        setImmediate(() => {
          if (msg.command === 'device.start_livestream' && preemptDuringStart && activeCam) {
            activeCam.endSession(Date.now(), {hadVideo: false, closedMode: 'p2p'});
          }
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {PreemptWs|null} */
    PreemptWs.last = null;

    const cam = new Camera({serial: 'SN0000000805', name: 'guarded_p2p_cam', mode: 'p2p'});
    activeCam = cam;
    try {
      orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false);
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: /** @type {import('../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (PreemptWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const preemptWs = /** @type {PreemptWs|null} */ (PreemptWs.last);
      assert.ok(preemptWs);
      preemptWs.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      // 1. Non-preempted initial start succeeds without sending stop_livestream.
      sentCommands.length = 0;
      cam.beginSession('p2p', 1_000, false);
      const okAttempt = cam.captureSessionAttempt();
      const okOut = await callStartLivestreamGuarded(cam, okAttempt);
      assert.equal(okOut.preempted, false);
      assert.equal(okOut.response.success, true);
      assert.deepEqual(
        sentCommands.map((m) => m.command),
        ['device.start_livestream']
      );
      cam.endSession(2_000, {hadVideo: false, closedMode: 'p2p'});

      // 2. Preempted during initial wake logs 'newly woken stream ... during wake' and sends stop_livestream.
      sentCommands.length = 0;
      infos.length = 0;
      preemptDuringStart = true;
      cam.beginSession('p2p', 3_000, false);
      const wakeAttempt = cam.captureSessionAttempt();
      const wakeOut = await callStartLivestreamGuarded(cam, wakeAttempt);
      assert.equal(wakeOut.preempted, true);
      assert.deepEqual(
        sentCommands.map((m) => m.command),
        ['device.start_livestream', 'device.stop_livestream']
      );
      assert.equal(
        infos.some((line) => line.includes('stopping newly woken stream') && line.includes('during wake')),
        true
      );

      // 3. Preempted during already_running retry logs 'restarted stream ... during retry' and sends stop_livestream.
      sentCommands.length = 0;
      infos.length = 0;
      cam.beginSession('p2p', 4_000, false);
      const retryAttempt = cam.captureSessionAttempt();
      const retryOut = await callStartLivestreamGuarded(cam, retryAttempt, true);
      assert.equal(retryOut.preempted, true);
      assert.deepEqual(
        sentCommands.map((m) => m.command),
        ['device.start_livestream', 'device.stop_livestream']
      );
      assert.equal(
        infos.some((line) => line.includes('stopping restarted stream') && line.includes('during retry')),
        true
      );
    } finally {
      log.info = origInfo;
      stopWsClient();
    }
  });

  it(
    'encapsulates camera list, serial map, shutdown predicate, arbitrator, and housekeeping ' +
      'in OrchestratorContext',
    async (t) => {
      // Verify OrchestratorContext constructs isolated state, resets in one call, and leaves zero module-level let
      // globals or import-time registerArbitrator() calls across src/services/orchestrator/*.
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

      const repoRoot = path.resolve(__dirname, '../../..');
      for (const rel of [
        'src/services/stream-orchestrator.js',
        'src/services/orchestrator/context.js',
        'src/services/orchestrator/wake.js',
        'src/services/orchestrator/arbitration.js',
        'src/services/orchestrator/backfill-queue.js',
        'src/services/orchestrator/event-router.js',
        'src/services/orchestrator/housekeeping.js',
      ]) {
        const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.equal(/^let\s+/m.test(code), false, rel + ' must not declare module-level let state');
      }
      const arbCode = fs.readFileSync(path.join(repoRoot, 'src/services/orchestrator/arbitration.js'), 'utf8');
      assert.equal(
        arbCode.includes('registerArbitrator('),
        false,
        'arbitration.js must not perform import-time registerArbitrator() side effects'
      );
    }
  );

  it('fast-paths idle 500ms housekeeping backfill scheduling and sets container V8 heap ceiling', async (t) => {
    // Verify idle housekeeping skips station backfill collection until work exists and Dockerfile caps V8 old_space.
    class ReadyBackfillWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        ReadyBackfillWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        setImmediate(() => {
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {ReadyBackfillWs|null} */
    ReadyBackfillWs.last = null;

    const cam = new Camera({
      serial: 'SN0000000901',
      name: 'idle_bf_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000091',
      startup_snapshot: false,
    });
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    const collectSpy = t.mock.method(Camera, 'collectStationBackfillKeys');

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ReadyBackfillWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const ws = /** @type {ReadyBackfillWs|null} */ (ReadyBackfillWs.last);
      assert.ok(ws);
      await ws.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      collectSpy.mock.resetCalls();
      runHousekeepingTick(2_000_000);
      await flushAsync(4);
      await processBackfillQueue(2_000_500);
      assert.equal(collectSpy.mock.callCount(), 0, 'Idle ticks without pending backfill must skip station Set/filter');

      cam.queueEventBackfill(2_001_000, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 100,
        recordingActive: false,
      });
      runHousekeepingTick(2_006_000);
      await flushAsync(4);
      assert.equal(collectSpy.mock.callCount() >= 1, true, 'Pending BackfillJob must schedule station backfill drain');
    } finally {
      cam.clearPendingBackfill();
      stopWsClient();
    }

    const dockerfile = fs.readFileSync(path.resolve(__dirname, '../../../deploy/Dockerfile'), 'utf8');
    assert.equal(
      dockerfile.includes('NODE_OPTIONS="--max-old-space-size=128"'),
      true,
      'deploy/Dockerfile runtime stage must set conservative default NODE_OPTIONS="--max-old-space-size=128"'
    );
  });

  it('ignores unknown device serials and matches settled clips in backfill-queue.js handleDatabaseQueryResult', () => {
    // Verify handleDatabaseQueryResult skips unknown serials safely and routes clip matching via Camera.getBackfill().
    const now = Date.now();
    const bfCam = new Camera({
      serial: 'SN0000000902',
      name: 'db_match_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000092',
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false);
    bfCam.queueEventBackfill(now - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
    });
    const beforeBf = bfCam.toStatusSummary(now).backfill;
    assert.ok(beforeBf);
    assert.equal(beforeBf.state, 'ready_to_query');

    handleDatabaseQueryResult({
      source: 'station',
      event: 'database query local',
      serialNumber: 'T8030P0000000092',
      returnCode: 0,
      data: [
        {
          device_sn: 'SN_UNCONFIGURED',
          storage_path: '/zx/20261128120000.zxvideo',
          start_time: now - 19_000,
          cipher_id: 1,
        },
        {
          device_sn: 'SN0000000902',
          storage_path: '/zx/20261128120001.zxvideo',
          start_time: now - 19_000,
          cipher_id: 7,
        },
      ],
    });
    const afterBf = bfCam.toStatusSummary(now).backfill;
    assert.ok(afterBf);
    assert.equal(afterBf.state, 'matched');
    bfCam.clearPendingBackfill();
  });

  it('routes wake.js stalled RTSP refresh and housekeeping.js view_max_secs expiry via Camera.getSession()', (t) => {
    // Verify wake.js and housekeeping.js reach StreamSession directly via Camera.getSession() and prune retired
    // single-caller Camera session forwarders (R-15 B6).
    const t0 = 1_800_000_000_000;
    const origDateNow = Date.now;
    let fakeNow = t0;
    Date.now = () => fakeNow;

    const rtspCam = new Camera({
      serial: 'SN0000000903',
      name: 'stalled_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 30,
      startup_snapshot: false,
    });
    const viewCam = new Camera({
      serial: 'SN0000000904',
      name: 'view_max_cam',
      mode: 'p2p',
      view_max_secs: 60,
      startup_snapshot: false,
    });
    const cams = [rtspCam, viewCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    const getSessionSpy = t.mock.method(Camera.prototype, 'getSession');
    const resetStalledSpy = t.mock.method(StreamSession.prototype, 'resetStalledRtspWake');
    const viewMaxReasonSpy = t.mock.method(StreamSession.prototype, 'getViewMaxDurationReason');

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);

      rtspCam.beginSession('rtsp', t0, false);
      fakeNow = t0 + 15_000;
      const extRes = wakeCameraExternal(rtspCam, {
        durationMs: 30_000,
        reason: 'stalled-rtsp-refresh',
        createEvent: false,
      });
      assert.equal(extRes.status, 'extended');
      assert.equal(resetStalledSpy.mock.callCount(), 1);
      assert.equal(rtspCam.getSessionStartedAt(), fakeNow);
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});

      viewCam.beginSession('p2p', t0, true);
      viewCam.getSession().setGotVideo(true);
      viewCam.getSession().setViewUntil(t0 + 60_000);
      fakeNow = t0 + 60_000;
      const sessionCallsBeforeTick = getSessionSpy.mock.callCount();
      runHousekeepingTick(fakeNow);
      assert.equal(viewCam.isSessionActive(), false);
      assert.equal(viewMaxReasonSpy.mock.callCount() >= 1, true);
      assert.equal(getSessionSpy.mock.callCount() > sessionCallsBeforeTick, true);
      assert.equal(
        warnings.some((line) => line.includes('SLEEP') && line.includes('bridge-view-limit')),
        true
      );
    } finally {
      Date.now = origDateNow;
      log.warn = origWarn;
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      stop(viewCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('routes event-router.js and arbitration.js session checks via Camera.getSession()', (t) => {
    // Verify event-router.js and arbitration.js reach StreamSession directly via Camera.getSession().
    const t0 = 1_810_000_000_000;
    const origDateNow = Date.now;
    let fakeNow = t0;
    Date.now = () => fakeNow;

    const rtspCam = new Camera({
      serial: 'SN0000000905',
      name: 'echo_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 30,
      end_early: false,
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000906',
      name: 'arb_expire_cam',
      mode: 'p2p',
      hold_secs: 20,
      startup_snapshot: false,
    });
    const cams = [rtspCam, p2pCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    const getSessionSpy = t.mock.method(Camera.prototype, 'getSession');
    const echoSpy = t.mock.method(StreamSession.prototype, 'isLikelyRtspRpcEcho');
    const retrySpy = t.mock.method(StreamSession.prototype, 'scheduleRtspDecoderRetry', () => {});

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);

      rtspCam.beginSession('rtsp', t0, false);
      rtspCam.getSession().setMotionUntil(t0 + 30_000);
      fakeNow = t0 + 200;

      const beforeEventCalls = getSessionSpy.mock.callCount();
      onEvent({
        source: 'device',
        event: 'rtsp livestream started',
        serialNumber: rtspCam.getSerial(),
      });
      assert.equal(echoSpy.mock.callCount(), 1);
      assert.equal(getSessionSpy.mock.callCount() > beforeEventCalls, true);

      handleRtspStreamDropped(rtspCam, 1, 'clip boundary');
      assert.equal(retrySpy.mock.callCount(), 1);
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});

      p2pCam.beginSession('p2p', t0, true);
      p2pCam.getSession().setMotionUntil(t0 + 20_000);
      fakeNow = t0 + 25_000;
      const beforeArbCalls = getSessionSpy.mock.callCount();
      arbitrate(fakeNow);
      assert.equal(p2pCam.isSessionActive(), false);
      assert.equal(getSessionSpy.mock.callCount() > beforeArbCalls, true);
    } finally {
      Date.now = origDateNow;
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      stop(p2pCam, 'cleanup', {initiator: 'bridge'});
    }
  });
});
