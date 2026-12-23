// Verify: External /api/wake handling, trigger routing, HomeBase RTSP/P2P start sequences, and serialized session
// stop teardown in src/session/wake.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for external /api/wake handling, trigger routing, guarded livestream start preemption,
 * and post-stop RPC error handling (src/session/wake.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {flushAsync} = require('../../helpers/async');
const {Camera, WakeRequest, WAKE_KINDS} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {log} = require('../../../src/infra/logger');
const {
  eufySession,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../../src/adapters/eufy/eufy-ws/ws-transport');
const {dispatchWakeTargets} = require('../../../src/api/routes/wake');
const {defaultEufyWsPlatform, callStartLivestreamGuarded} = require('../../../src/adapters/eufy/eufy-ws');
const {wakeCameraExternal, trigger, startLivestream, stop} = require('../../../src/session/wake');
const orchestrator = require('../../../src/session');

describe('Stream Orchestrator Wake & Stop Lifecycle (src/session/wake.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('rejects unsupported direct rtsp_url cameras in wake.js wakeCameraExternal', () => {
    // Verify wake.js returns unsupported for direct rtsp_url cameras without requiring eufy-security-ws.
    const directCam = new Camera({
      serial: 'SN0000000302',
      name: 'direct_wake_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/direct_wake_cam',
    });
    orchestrator.initOrchestrator(
      [directCam],
      new Map([[directCam.getSerial(), directCam]]),
      () => false,
      buildRealSessionPorts()
    );
    const res = wakeCameraExternal(directCam, {
      durationMs: 30_000,
      reason: 'unit test',
      createEvent: false,
    });
    assert.equal(res.status, 'unsupported');
    assert.equal(res.camera, 'direct_wake_cam');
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
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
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
      eufySession.registerSubsystems({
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
      eufySession.registerSubsystems({onRecoverDriverAndStations: async () => {}});
      stopWsClient();
    }
  });

  it('routes dispatchWakeTargets, wakeCameraExternal, and trigger through WakeRequest.fromTrigger', async (t) => {
    // Verify: WakeRequest.fromTrigger unifies runtime createEvent conditional WakeRequest chains in wake-request.js
    // and wake.js.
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
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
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
        wsConnected: true,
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
      orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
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
      const retryOut = await callStartLivestreamGuarded(cam, retryAttempt, {isRetry: true});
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

  it('emits at most one device.stop_livestream on overlapping startLivestream and stop (0 pre-RPC)', async () => {
    // Verify: overlapping startLivestream() + stop() sends 1 stop when guarded start stops a late start,
    // 0 stops when aborted before sending start_livestream, 1 stop on already_running cancel during sleep,
    // and 1 stop when start_livestream fails post-cancel.
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {((cmd: string, reply: (res: {success: boolean, errorCode?: string}) => void) => void)|null} */
    let onStartRpc = null;
    let startErrorCode = '';

    class OverlapWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        OverlapWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        sentCommands.push(String(msg.command || ''));
        if (cb) cb(null);
        const reply = (/** @type {{success: boolean, errorCode?: string, result?: Record<string, unknown>}} */ res) => {
          this.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: res.success,
              errorCode: res.errorCode,
              result: res.result || {},
            })
          );
        };
        if (msg.command === 'device.start_livestream' && onStartRpc) {
          const handler = onStartRpc;
          onStartRpc = null;
          setImmediate(() => handler(msg.command, reply));
          return;
        }
        setImmediate(() => {
          if (msg.command === 'start_listening') {
            reply({success: true, result: {state: {driver: {connected: true}, stations: [], devices: []}}});
          } else if (msg.command === 'station.is_connected') {
            reply({success: true, result: {connected: true}});
          } else if (msg.command === 'device.start_livestream' && startErrorCode) {
            reply({success: false, errorCode: startErrorCode});
          } else {
            reply({success: true, result: {}});
          }
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {OverlapWs|null} */
    OverlapWs.last = null;

    const cam = new Camera({
      serial: 'SN0000000820',
      name: 'overlap_p2p_cam',
      mode: 'p2p',
      station_serial: 'HB0000000820',
      startup_snapshot: false,
    });
    const bySerial = new Map([[cam.getSerial(), cam]]);
    try {
      orchestrator.initOrchestrator([cam], bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams: [cam],
        bySerial,
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (OverlapWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const overlapWs = /** @type {OverlapWs|null} */ (OverlapWs.last);
      assert.ok(overlapWs);
      overlapWs.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      // 1. Late start_livestream succeeds after stop() -> guarded start stops once, teardown skips duplicate.
      sentCommands.length = 0;
      startErrorCode = '';
      /** @type {{fn: ((res: {success: boolean}) => void)|null}} */
      const lateStart = {fn: null};
      onStartRpc = (_cmd, reply) => {
        lateStart.fn = reply;
      };
      cam.beginSession('p2p', Date.now(), false);
      const lateStartPromise = startLivestream(cam);
      await flushAsync(8);
      assert.ok(lateStart.fn, 'Expected device.start_livestream to be in flight');
      stop(cam, 'canceled during start', {initiator: 'bridge'});
      lateStart.fn({success: true});
      await lateStartPromise;
      await orchestrator.waitForStationTransitions();
      assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);
      assert.equal(cam.isStoppingP2p(), false);

      // 2. startLivestream() aborted behind prior station transition before RPC -> 0 stop_livestream RPCs.
      sentCommands.length = 0;
      /** @type {{fn: (() => void)|null}} */
      const transitionRelease = {fn: null};
      stations.get(cam.getStationKey()).trackTransition(
        new Promise((resolve) => {
          transitionRelease.fn = () => resolve(undefined);
        })
      );
      cam.beginSession('p2p', Date.now(), false);
      const preRpcPromise = startLivestream(cam);
      await flushAsync(4);
      stop(cam, 'canceled pre-RPC', {initiator: 'bridge'});
      assert.ok(transitionRelease.fn);
      transitionRelease.fn();
      await preRpcPromise;
      await orchestrator.waitForStationTransitions();
      assert.equal(sentCommands.filter((c) => c === 'device.start_livestream').length, 0);
      assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 0);
      assert.equal(cam.isStoppingP2p(), false);

      // 3. start_livestream returns success=false after stop() -> teardown sends 1 stop_livestream safety net.
      sentCommands.length = 0;
      /** @type {{fn: ((res: {success: boolean, errorCode?: string}) => void)|null}} */
      const failedStart = {fn: null};
      onStartRpc = (_cmd, reply) => {
        failedStart.fn = reply;
      };
      cam.beginSession('p2p', Date.now(), false);
      const failStartPromise = startLivestream(cam);
      await flushAsync(8);
      assert.ok(failedStart.fn);
      stop(cam, 'canceled during failing start', {initiator: 'bridge'});
      failedStart.fn({success: false, errorCode: 'no_reply'});
      await failStartPromise;
      await orchestrator.waitForStationTransitions();
      assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);
      assert.equal(cam.isStoppingP2p(), false);

      // 4. already_running stops once, sleeps, session canceled during sleep -> still only 1 stop_livestream RPC.
      sentCommands.length = 0;
      startErrorCode = 'already_running';
      cam.beginSession('p2p', Date.now(), false);
      const retryCancelPromise = startLivestream(cam);
      await flushAsync(10);
      stop(cam, 'canceled during already_running sleep', {initiator: 'bridge'});
      await retryCancelPromise;
      await orchestrator.waitForStationTransitions();
      assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);
      assert.equal(cam.isStoppingP2p(), false);
    } finally {
      stopWsClient();
    }
  });

  it('Verify: direct RTSP ignores null controls and HomeBase RTSP skips null RtspControl', async (t) => {
    const directCam = new Camera({
      serial: 'SN0000000961',
      name: 'direct_null_ports_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/direct_null_ports_cam',
      startup_snapshot: false,
    });
    const hbCam = new Camera({
      serial: 'SN0000000962',
      name: 'hb_null_rtsp_cam',
      mode: 'rtsp',
      station_serial: 'T8030P0000000960',
      startup_snapshot: false,
    });
    const bySerial = new Map([
      [directCam.getSerial(), directCam],
      [hbCam.getSerial(), hbCam],
    ]);
    let streamCalls = 0;
    let rtspDecStarts = 0;
    const mockStreamControl = {
      startLiveStream: async () => {
        streamCalls += 1;
        return {ok: true};
      },
      stopLiveStream: async () => {
        streamCalls += 1;
        return {ok: true};
      },
      prepareP2pRetry: async () => {
        streamCalls += 1;
      },
    };
    const {startRtspStream} = require('../../../src/session/wake');
    const hbStartSpy = t.mock.method(hbCam.getSession(), 'markRtspAttemptStart');
    const realPorts = buildRealSessionPorts();
    orchestrator.initOrchestrator([directCam, hbCam], bySerial, () => false, {
      media: Object.freeze({
        ...realPorts.media,
        startRtspDecoder: () => {
          rtspDecStarts += 1;
        },
        stopDecoder: () => Promise.resolve(),
      }),
      frigate: realPorts.frigate,
    });
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: null,
      streamControl: mockStreamControl,
      rtspControl: null,
      recordingSource: null,
      telemetryControl: null,
    });
    try {
      hbCam.beginRtspWakeSession(Date.now());
      await startRtspStream(hbCam, Date.now());
      assert.equal(streamCalls, 0);
      assert.equal(hbStartSpy.mock.callCount(), 0);
      assert.equal(rtspDecStarts, 0);
      directCam.beginSession('rtsp', Date.now(), false);
      await startRtspStream(directCam, Date.now());
      assert.equal(streamCalls, 0);
      assert.equal(rtspDecStarts, 1);
    } finally {
      stop(hbCam, 'cleanup', {initiator: 'bridge'});
      stop(directCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('Verify: teardown waits 250ms for download/P2P/guard/unexpected RTSP and skips pre-RPC abort', async (t) => {
    // Regression: RT-02 / RT-82 250ms P2P_STOP_SETTLE_MS teardown delay dropped during S16 refactor.
    t.mock.timers.enable({apis: ['setTimeout']});
    const cam = new Camera({
      serial: 'SN0000000970',
      name: 'settle_delay_cam',
      mode: 'p2p',
      station_serial: 'HB0000000970',
      startup_snapshot: false,
    });
    const bySerial = new Map([[cam.getSerial(), cam]]);
    let cancelDownloadCalls = 0;
    let stopLiveCalls = 0;
    let unexpectedRtspStops = 0;
    /** @type {((res: {ok: boolean, errorCode?: 'closed', detail?: string}) => void)|null} */
    let resolveStartRpc = null;

    const mockStreamControl = {
      startLiveStream: () =>
        new Promise((resolve) => {
          resolveStartRpc = resolve;
        }),
      stopLiveStream: async () => {
        stopLiveCalls += 1;
        return {ok: true};
      },
      prepareP2pRetry: async () => {},
    };
    const mockRtspControl = {
      startRtspStream: async () => ({ok: true}),
      stopRtspStream: async (/** @type {Camera} */ _target, /** @type {string} */ reason) => {
        if (reason === 'unexpected-rtsp') {
          unexpectedRtspStops += 1;
        }
        return {ok: true};
      },
      setRtspEnabled: async () => ({ok: true}),
      prepareRtspWake: async () => {},
      ensureRtspUrl: async () => {},
      refreshMissingRtspUrl: async () => {},
    };
    const mockRecordingSource = {
      queryRecordings: async () => ({ok: true}),
      startDownload: async () => ({ok: true}),
      cancelDownload: async () => {
        cancelDownloadCalls += 1;
        return {ok: true};
      },
    };

    /**
     * Tracks whether all currently queued station transitions have settled.
     *
     * @returns {{ isSettled: () => boolean }}
     */
    const trackTransition = () => {
      let settled = false;
      void orchestrator.waitForStationTransitions().then(() => {
        settled = true;
      });
      return {isSettled: () => settled};
    };

    orchestrator.initOrchestrator([cam], bySerial, () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: null,
      streamControl: mockStreamControl,
      rtspControl: mockRtspControl,
      recordingSource: mockRecordingSource,
      telemetryControl: null,
    });

    // 1. DOWNLOAD with unfinished transfer -> waits 250ms after cancelDownload.
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/settle.zxvideo',
        cipherId: 1,
        clipMs: 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      Date.now()
    );
    stop(cam, 'cancel unfinished download', {initiator: 'bridge'});
    const downloadTracker = trackTransition();
    await flushAsync(6);
    assert.equal(cancelDownloadCalls, 1);
    assert.equal(downloadTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(downloadTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await orchestrator.waitForStationTransitions();
    assert.equal(downloadTracker.isSettled(), true);

    // 2. DOWNLOAD already finished -> skips cancelDownload and 250ms settle.
    cancelDownloadCalls = 0;
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/settle-done.zxvideo',
        cipherId: 2,
        clipMs: 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      Date.now()
    );
    cam.markDownloadFinished(Date.now() + 1000);
    stop(cam, 'download finished', {initiator: 'bridge'});
    const doneDownloadTracker = trackTransition();
    await flushAsync(6);
    assert.equal(cancelDownloadCalls, 0);
    assert.equal(doneDownloadTracker.isSettled(), true);

    // 3. Normal P2P stop -> holds P2P stop-in-flight and station lock for 250ms.
    stopLiveCalls = 0;
    cam.beginSession('p2p', Date.now(), false);
    stop(cam, 'normal p2p stop', {initiator: 'bridge'});
    const p2pTracker = trackTransition();
    await flushAsync(6);
    assert.equal(stopLiveCalls, 1);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(p2pTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(p2pTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await orchestrator.waitForStationTransitions();
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(p2pTracker.isSettled(), true);

    // 4. stoppedByGuard -> skips duplicate stopLiveStream but still waits 250ms.
    stopLiveCalls = 0;
    resolveStartRpc = null;
    cam.beginSession('p2p', Date.now(), false);
    const guardedStart = startLivestream(cam);
    await flushAsync(6);
    assert.ok(resolveStartRpc);
    stop(cam, 'canceled during guarded start', {initiator: 'bridge'});
    const guardTracker = trackTransition();
    /** @type {(res: {ok: boolean, errorCode?: 'closed', detail?: string}) => void} */ (resolveStartRpc)({
      ok: false,
      errorCode: 'closed',
      detail: 'stopped_by_guard',
    });
    await guardedStart;
    await flushAsync(6);
    assert.equal(stopLiveCalls, 0);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(guardTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(guardTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await orchestrator.waitForStationTransitions();
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(guardTracker.isSettled(), true);

    // 5. abortedPreRpc without hadUnexpectedRtsp -> skips stopLiveStream and 250ms settle.
    stopLiveCalls = 0;
    unexpectedRtspStops = 0;
    /** @type {{fn: (() => void)|null}} */
    const prevRelease = {fn: null};
    stations.get(cam.getStationKey()).trackTransition(
      new Promise((resolve) => {
        prevRelease.fn = () => resolve(undefined);
      })
    );
    cam.beginSession('p2p', Date.now(), false);
    const preRpcStart = startLivestream(cam);
    await flushAsync(4);
    stop(cam, 'aborted before start RPC', {initiator: 'bridge'});
    const abortTracker = trackTransition();
    assert.ok(prevRelease.fn);
    prevRelease.fn();
    await preRpcStart;
    await flushAsync(6);
    assert.equal(stopLiveCalls, 0);
    assert.equal(unexpectedRtspStops, 0);
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(abortTracker.isSettled(), true);

    // 6. abortedPreRpc with hadUnexpectedRtsp -> stops unexpected RTSP and waits 250ms.
    stopLiveCalls = 0;
    unexpectedRtspStops = 0;
    /** @type {{fn: (() => void)|null}} */
    const prevReleaseRtsp = {fn: null};
    stations.get(cam.getStationKey()).trackTransition(
      new Promise((resolve) => {
        prevReleaseRtsp.fn = () => resolve(undefined);
      })
    );
    cam.beginSession('p2p', Date.now(), false);
    cam.markUnexpectedRtspStarted();
    const preRpcRtspStart = startLivestream(cam);
    await flushAsync(4);
    stop(cam, 'aborted pre-RPC with unexpected rtsp', {initiator: 'bridge'});
    const abortRtspTracker = trackTransition();
    assert.ok(prevReleaseRtsp.fn);
    prevReleaseRtsp.fn();
    await preRpcRtspStart;
    await flushAsync(6);
    assert.equal(stopLiveCalls, 0);
    assert.equal(unexpectedRtspStops, 1);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(abortRtspTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(abortRtspTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await orchestrator.waitForStationTransitions();
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(abortRtspTracker.isSettled(), true);
  });

  it('logs stream control unavailable when stopping with null streamControl', async (t) => {
    // Verify: enqueueStopStationTeardown distinguishes unwired streamControl === null from abortedPreRpc.
    /** @type {string[]} */
    const debugs = [];
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });
    const cam = new Camera({
      serial: 'SN0000000971',
      name: 'unwired_stop_cam',
      mode: 'p2p',
      station_serial: 'HB0000000971',
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: null,
      streamControl: null,
      rtspControl: null,
      recordingSource: null,
      telemetryControl: null,
    });
    cam.beginSession('p2p', Date.now(), false);
    stop(cam, 'unwired teardown', {initiator: 'bridge'});
    await orchestrator.waitForStationTransitions();
    await flushAsync(4);

    assert.equal(
      debugs.some((line) => line.includes('stream control unavailable')),
      true,
      'Expected debug log to explain stream control is unavailable'
    );
    assert.equal(
      debugs.some((line) => line.includes('aborted before RPC')),
      false,
      'Must not misreport unwired streamControl === null as aborted before RPC'
    );
  });

  it('handles backfill-only api-wake, playback deferral, timer coalescing, and finishRtspWakeAfterStart', async (t) => {
    // Verify: wakeCameraExternal routes active backfill triggers to status=backfill (skipping duplicates), defers
    // wakes during backfill playback, coalesces pending paced timers, and startRtspStream logs non-already_running
    // errors and missing RTSP URL warnings (DEBUG on first attempt, WARN on retries).
    const {startRtspStream} = require('../../../src/session/wake');
    const t0 = 1_860_000_000_000;
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

    /** @type {string[]} */
    const infos = [];
    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const debugs = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infos.push(String(msg));
    });
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });

    const bfCam = new Camera({
      serial: 'SN0000000991',
      name: 'wake_bf_cam',
      mode: 'backfill',
      station_serial: 'HB0000000991',
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000992',
      name: 'wake_coalesce_cam',
      mode: 'p2p',
      station_serial: 'HB0000000992',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000993',
      name: 'wake_rtsp_err_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000993',
      startup_snapshot: false,
    });
    const cams = [bfCam, p2pCam, rtspCam];
    /** @type {import('../../../src/adapters/eufy/contract').EufyActionResult} */
    let rtspStartResult = {ok: false, errorCode: 'failed', detail: 'command_failed'};

    orchestrator.initOrchestrator(
      cams,
      new Map(cams.map((c) => [c.getSerial(), c])),
      () => false,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: {
        isReady: () => true,
        isInitialTelemetryLoaded: () => true,
        isSettledForEvents: () => true,
        canRunStartupProbeNow: () => false,
        isCloudDriverOffline: () => false,
        noteActivity: () => {},
        recordWakeTimeout: async () => {},
        isConnectionRecycling: () => false,
        recoverConnection: async () => false,
        onCameraConnectivity: () => {},
        scheduleReconnect: () => {},
      },
      rtspControl: {
        startRtspStream: async () => rtspStartResult,
        stopRtspStream: async () => ({ok: true}),
        setRtspEnabled: async () => ({ok: true}),
        prepareRtspWake: async () => {},
        ensureRtspUrl: async () => {},
        refreshMissingRtspUrl: async () => {},
      },
    });

    // 1. shouldBackfillOnlyOnApiWake: first call queues/upgrades backfill, second skips duplicate.
    bfCam.queueEventBackfill(t0 - 1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 100,
      recordingActive: true,
    });
    const bfRes1 = wakeCameraExternal(bfCam, {durationMs: 30_000, reason: 'frigate-prewake', createEvent: true});
    assert.equal(bfRes1.status, 'backfill');
    assert.equal(bfCam.isSessionActive(), false);
    const bfRes2 = wakeCameraExternal(bfCam, {durationMs: 30_000, reason: 'frigate-prewake', createEvent: true});
    assert.equal(bfRes2.status, 'backfill');
    assert.equal(
      debugs.some((m) => m.includes('api-wake "frigate-prewake" skipped (pending backfill or active trigger')),
      true
    );
    bfCam.clearPendingBackfill();

    // 2. isBackfillPlayback deferral schedules wake after playback finishes.
    p2pCam.beginBackfillDownload(
      {
        storagePath: '/zx/wake_defer.zxvideo',
        cipherId: 1,
        clipMs: t0 - 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'wake-defer',
      },
      t0
    );
    const deferRes = wakeCameraExternal(p2pCam, {durationMs: 25_000, reason: 'viewer-defer', createEvent: false});
    assert.equal(
      infos.some((m) => m.includes('api-wake "viewer-defer" scheduled after active backfill playback completes')),
      true
    );
    assert.equal(deferRes.status, 'scheduled');
    p2pCam.endSession(t0 + 100, {hadVideo: false, closedMode: 'download'});
    p2pCam.clearPendingBackfill();

    // 3. hasPendingApiWakeTimer coalesces duplicate api-wake into the pending timer.
    debugs.length = 0;
    const firstScheduled = wakeCameraExternal(p2pCam, {
      durationMs: 20_000,
      reason: 'first-wake',
      createEvent: false,
      delayMs: 2000,
    });
    assert.equal(firstScheduled.status, 'scheduled');
    assert.equal(firstScheduled.delay_ms, 2000);
    t.mock.timers.tick(500);
    const coalesced = wakeCameraExternal(p2pCam, {
      durationMs: 35_000,
      reason: 'second-wake',
      createEvent: true,
    });
    assert.equal(coalesced.status, 'scheduled');
    assert.equal(coalesced.delay_ms, 1500);
    assert.equal(coalesced.hold_secs, 35);
    assert.equal(
      debugs.some((m) => m.includes('coalesced duplicate api-wake "second-wake" into pending wake timer (in 1500ms)')),
      true
    );
    p2pCam.clearApiWakeTimer();

    // 4. finishRtspWakeAfterStart: non-already_running error logs DEBUG; missing URL logs DEBUG then WARN on retry.
    debugs.length = 0;
    warns.length = 0;
    rtspCam.beginRtspWakeSession(t0);
    await startRtspStream(rtspCam, t0);
    assert.equal(
      debugs.some((m) => m.includes('device.start_rtsp_livestream returned command_failed')),
      true
    );
    assert.equal(
      debugs.some((m) => m.includes('HomeBase did not provide rtspStreamUrl after start_rtsp_livestream')),
      true
    );
    assert.equal(
      warns.some((m) => m.includes('HomeBase did not provide rtspStreamUrl after start_rtsp_livestream')),
      false
    );

    debugs.length = 0;
    warns.length = 0;
    rtspStartResult = {ok: false, errorCode: 'failed', detail: 'already_running'};
    rtspCam.getSession().evaluateRtspHealth(t0 + 11_000);
    await startRtspStream(rtspCam, t0 + 11_000);
    assert.equal(
      debugs.some((m) => m.includes('device.start_rtsp_livestream returned')),
      false
    );
    assert.equal(
      warns.some((m) => m.includes('HomeBase did not provide rtspStreamUrl after start_rtsp_livestream')),
      true
    );
    stop(rtspCam, 'cleanup', {initiator: 'bridge'});
  });

  it('Verify: wake pushing a busy card calls injected media.pushFrameToEncoder once and never real encoder', (t) => {
    // Verify: wakeCameraExternal pushes a busy card exclusively through the injected media port without calling
    // the real src/media/encoder module export.
    const t0 = 1_870_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});
    const encoderMod = require('../../../src/media/encoder');
    const realPorts = buildRealSessionPorts();
    const realPushSpy = t.mock.method(encoderMod, 'pushFrameToEncoder', () => {});
    const wakePath = require.resolve('../../../src/session/wake');

    const cam = new Camera({
      serial: 'SN0000000994',
      name: 'wake_busy_port_cam',
      mode: 'backfill',
      station_serial: 'HB0000000994',
      startup_snapshot: false,
    });
    /** @type {Array<{ cam: Camera, now: number|undefined }>} */
    const pushedCalls = [];
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      pushFrameToEncoder: (/** @type {Camera} */ targetCam, /** @type {number|undefined} */ atNow) => {
        pushedCalls.push({cam: targetCam, now: atNow});
      },
    });

    withModuleStubs(
      {},
      () => {
        const freshWake = /** @type {typeof import('../../../src/session/wake')} */ (
          require('../../../src/session/wake')
        );
        orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, realPorts);
        orchestrator.configureOrchestratorPorts({media: fakeMedia, frigate: realPorts.frigate});
        cam.queueEventBackfill(t0 - 1_000, {
          eventName: 'motion detected',
          personName: '',
          reason: 'motion detected',
          evPriority: 10,
          recordingActive: true,
        });
        const res = freshWake.wakeCameraExternal(cam, {
          durationMs: 30_000,
          reason: 'busy-card-wake',
          createEvent: true,
        });
        assert.equal(res.status, 'backfill');
      },
      {unload: [wakePath]}
    );
    cam.clearPendingBackfill();

    assert.equal(pushedCalls.length, 1);
    assert.equal(pushedCalls[0].cam, cam);
    assert.equal(pushedCalls[0].now, t0);
    assert.equal(realPushSpy.mock.callCount(), 0);
  });

  it('Verify: routes RTSP wake, stalled api-wake, and online/offline stop via injected ports', async (t) => {
    // Verify: startRtspStream, stalled-RTSP wakeCameraExternal, and stop() invoke startRtspDecoder, stopDecoder,
    // renderCameraCards, pushFrameToEncoder, stopEncoder, and frigateEvent on injected ports in exact call order.
    const {startRtspStream} = require('../../../src/session/wake');
    const t0 = 1_880_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    const rtspCam = new Camera({
      serial: 'SN0000000995',
      name: 'wake_rtsp_port_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000995',
      startup_snapshot: false,
    });
    rtspCam.updateDiscoveredRtspConfig('HB0000000995', 'rtsp://127.0.0.1:8554/wake_rtsp_port_cam');
    const cams = [rtspCam];
    const realPorts = buildRealSessionPorts();
    /** @type {string[]} */
    const portCalls = [];

    const fakeMedia = Object.freeze({
      ...realPorts.media,
      pushFrameToEncoder: (/** @type {Camera} */ c) => {
        portCalls.push('push:' + c.getName());
      },
      stopEncoder: (/** @type {Camera} */ c) => {
        portCalls.push('stopEnc:' + c.getName());
        return true;
      },
      startRtspDecoder: (/** @type {Camera} */ c) => {
        portCalls.push('startRtspDec:' + c.getName());
      },
      stopDecoder: (/** @type {Camera} */ c) => {
        portCalls.push('stopDec:' + c.getName());
        return Promise.resolve();
      },
      renderCameraCards: (/** @type {Camera} */ c) => {
        portCalls.push('renderCards:' + c.getName());
      },
    });
    const fakeFrigate = Object.freeze({
      ...realPorts.frigate,
      frigateEvent: (/** @type {Camera} */ c, /** @type {string} */ label, /** @type {string} */ person = '') => {
        portCalls.push('frigateEvent:' + c.getName() + ':' + label + ':' + person);
      },
    });

    orchestrator.initOrchestrator(cams, new Map([[rtspCam.getSerial(), rtspCam]]), () => false, {
      media: fakeMedia,
      frigate: fakeFrigate,
    });
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: {
        isReady: () => true,
        isInitialTelemetryLoaded: () => true,
        isSettledForEvents: () => true,
        canRunStartupProbeNow: () => false,
        isCloudDriverOffline: () => false,
        noteActivity: () => {},
        recordWakeTimeout: async () => {},
        isConnectionRecycling: () => false,
        recoverConnection: async () => false,
        onCameraConnectivity: () => {},
        scheduleReconnect: () => {},
      },
      rtspControl: {
        startRtspStream: async () => ({ok: true}),
        stopRtspStream: async () => ({ok: true}),
        setRtspEnabled: async () => ({ok: true}),
        prepareRtspWake: async () => {},
        ensureRtspUrl: async () => {},
        refreshMissingRtspUrl: async () => {},
      },
    });

    // 1. Initial motion RTSP wake files Frigate event then spawns RTSP decoder via injected ports.
    rtspCam.applyMotionTrigger(t0, {reason: 'person detected', ms: 30_000, initiator: 'eufy-event', evPriority: 200});
    rtspCam.beginRtspWakeSession(t0);
    await startRtspStream(rtspCam, t0);
    assert.deepEqual(portCalls, [
      'frigateEvent:wake_rtsp_port_cam:person detected:',
      'startRtspDec:wake_rtsp_port_cam',
    ]);

    // 2. Stalled RTSP wake extended via /api/wake files Frigate event, stops decoder, and restarts RTSP stream.
    portCalls.length = 0;
    t.mock.timers.setTime(t0 + 15_000);
    const extRes = wakeCameraExternal(rtspCam, {
      durationMs: 30_000,
      reason: 'stalled-refresh',
      createEvent: true,
    });
    assert.equal(extRes.status, 'extended');
    await flushAsync(6);
    assert.deepEqual(portCalls, [
      'frigateEvent:wake_rtsp_port_cam:motion detected:',
      'stopDec:wake_rtsp_port_cam',
      'frigateEvent:wake_rtsp_port_cam:stalled-refresh:',
      'startRtspDec:wake_rtsp_port_cam',
    ]);

    // 3. Online stop() preserves stopDecoder -> renderCameraCards -> pushFrameToEncoder order.
    portCalls.length = 0;
    stop(rtspCam, 'online stop', {initiator: 'bridge'});
    assert.deepEqual(portCalls, [
      'stopDec:wake_rtsp_port_cam',
      'renderCards:wake_rtsp_port_cam',
      'push:wake_rtsp_port_cam',
    ]);

    // 4. Offline stop() preserves stopDecoder -> renderCameraCards -> stopEncoder order.
    portCalls.length = 0;
    rtspCam.beginSession('rtsp', t0 + 20_000, false);
    rtspCam.applyTelemetryProperties({state: 3, battery: 1, chargingStatus: 2, wifiRssi: -100}, false);
    stop(rtspCam, 'offline stop', {initiator: 'error/device-offline'});
    assert.deepEqual(portCalls, [
      'stopDec:wake_rtsp_port_cam',
      'renderCards:wake_rtsp_port_cam',
      'stopEnc:wake_rtsp_port_cam',
    ]);
  });

  it('covers RTSP-handshake poll abort, startLiveStream failure backoff, and paced WS disconnect', async (t) => {
    // Verify: startLivestream polls sibling RTSP handshakes, aborts pre-RPC when canceled during poll or
    // prepareP2pRetry, logs ERROR and backs off 5s on startLiveStream failure, and wakeCameraExternal skips
    // scheduled timers cleanly on shutdown or WS disconnect.
    const t0 = 1_900_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const rtspSibling = new Camera({
      serial: 'SN0000000996',
      name: 'wake_rtsp_sib',
      mode: 'rtsp',
      station_serial: 'HB0000000996',
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000997',
      name: 'wake_p2p_poll_cam',
      mode: 'p2p',
      station_serial: 'HB0000000996',
      startup_snapshot: false,
    });
    const bfCam = new Camera({
      serial: 'SN0000000998',
      name: 'wake_bf_view_cam',
      mode: 'backfill',
      station_serial: 'HB0000000996',
      startup_snapshot: false,
    });
    const cams = [rtspSibling, p2pCam, bfCam];

    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const infos = [];
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errors.push(String(msg));
    });
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infos.push(String(msg));
    });

    let shuttingDown = false;
    let platformReady = true;
    let cancelDuringPrepare = false;
    let startLiveCalls = 0;
    let stopLiveCalls = 0;
    /** @type {import('../../../src/adapters/eufy/contract').EufyActionResult} */
    let startLiveResult = {ok: false, errorCode: 'timeout', detail: 'no_reply'};

    orchestrator.initOrchestrator(
      cams,
      new Map(cams.map((c) => [c.getSerial(), c])),
      () => shuttingDown,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: {
        isReady: () => platformReady,
        isInitialTelemetryLoaded: () => true,
        isSettledForEvents: () => true,
        canRunStartupProbeNow: () => false,
        isCloudDriverOffline: () => false,
        noteActivity: () => {},
        recordWakeTimeout: async () => {},
        isConnectionRecycling: () => false,
        recoverConnection: async () => false,
        onCameraConnectivity: () => {},
        scheduleReconnect: () => {},
      },
      streamControl: {
        startLiveStream: async () => {
          startLiveCalls += 1;
          return startLiveResult;
        },
        stopLiveStream: async () => {
          stopLiveCalls += 1;
          return {ok: true};
        },
        prepareP2pRetry: async () => {
          if (cancelDuringPrepare) {
            stop(p2pCam, 'canceled during prepareP2pRetry', {initiator: 'bridge'});
          }
        },
      },
    });

    // 1. Sibling waking RTSP holds startLivestream in 250ms handshake poll; canceling during poll skips start & stop.
    rtspSibling.beginRtspWakeSession(t0);
    p2pCam.beginSession('p2p', t0, false);
    const pollStart = startLivestream(p2pCam);
    await flushAsync(4);
    assert.equal(startLiveCalls, 0);
    stop(p2pCam, 'canceled during sibling RTSP handshake poll', {initiator: 'bridge'});
    t.mock.timers.tick(250);
    await pollStart;
    await orchestrator.waitForStationTransitions();
    assert.equal(startLiveCalls, 0);
    assert.equal(stopLiveCalls, 0);
    rtspSibling.endSession(t0 + 300, {hadVideo: false, closedMode: 'rtsp'});

    // 2. Canceling inside prepareP2pRetry also marks abortedPreRpc and skips startLiveStream + stopLiveStream.
    const t1 = Date.now() + 1000;
    t.mock.timers.setTime(t1);
    cancelDuringPrepare = true;
    p2pCam.beginSession('p2p', t1, false);
    const prepAbort = startLivestream(p2pCam);
    await prepAbort;
    await orchestrator.waitForStationTransitions();
    assert.equal(startLiveCalls, 0);
    assert.equal(stopLiveCalls, 0);
    cancelDuringPrepare = false;

    // 3. startLiveStream {ok: false} logs ERROR and applies 5s failed-start backoff on current session.
    const t2 = Date.now() + 1000;
    t.mock.timers.setTime(t2);
    p2pCam.beginSession('p2p', t2, false);
    await startLivestream(p2pCam);
    assert.equal(startLiveCalls, 1);
    assert.equal(
      errors.some((m) => m.includes('start_livestream failed (initiator=eufy-ws, errorCode=no_reply')),
      true
    );
    assert.equal(p2pCam.getSession().getLastStartAt(), t2 - 5000);
    assert.equal(p2pCam.getSession().canBeginP2pStart(), true);
    p2pCam.endSession(t2 + 5500, {hadVideo: false, closedMode: 'p2p'});

    // 4. View-only api-wake on idle backfill camera logs create_event=false live start; disconnected WS aborts/warns.
    const t3 = Date.now() + 5000;
    t.mock.timers.setTime(t3);
    platformReady = false;
    const wsDownImmediate = wakeCameraExternal(bfCam, {
      durationMs: 20_000,
      reason: 'view-while-ws-down',
      createEvent: false,
    });
    assert.equal(wsDownImmediate.status, 'waking');
    assert.equal(
      infos.some((m) => m.includes('view-only wake, create_event=false)')),
      true
    );
    assert.equal(
      warns.some((m) => m.includes('api-wake "view-while-ws-down" aborted (eufy-security-ws disconnected)')),
      true
    );

    // Scheduled paced api-wake skipped when WS disconnects before timer fires, and no-op when shutting down.
    warns.length = 0;
    const scheduledDisconnect = wakeCameraExternal(p2pCam, {
      durationMs: 20_000,
      reason: 'scheduled-ws-down',
      createEvent: true,
      delayMs: 1000,
    });
    assert.equal(scheduledDisconnect.status, 'scheduled');
    t.mock.timers.tick(1000);
    assert.equal(
      warns.some((m) => m.includes('scheduled api-wake "scheduled-ws-down" skipped (eufy-security-ws disconnected)')),
      true
    );

    platformReady = true;
    const scheduledShutdown = wakeCameraExternal(p2pCam, {
      durationMs: 20_000,
      reason: 'scheduled-shutdown',
      createEvent: true,
      delayMs: 1000,
    });
    assert.equal(scheduledDisconnect.status, 'scheduled');
    assert.equal(scheduledShutdown.status, 'scheduled');
    shuttingDown = true;
    t.mock.timers.tick(1000);
    assert.equal(p2pCam.isSessionActive(), false);
  });

  it('invokes registered PTZ live-ready and pre-stop hooks across startLivestream and stop in wake.js', async () => {
    const cam = new Camera({
      serial: 'SN0000002100',
      name: 'wake_hook_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    /** @type {string[]} */
    const events = [];
    const stubPlatform = {
      isReady: () => true,
      isInitialTelemetryLoaded: () => true,
      isSettledForEvents: () => true,
      canRunStartupProbeNow: () => false,
      isCloudDriverOffline: () => false,
      noteActivity: () => {},
      recordWakeTimeout: async () => {},
      isConnectionRecycling: () => false,
      recoverConnection: async () => true,
      onCameraConnectivity: () => {},
      scheduleReconnect: () => {},
      startLiveStream: async () => {
        events.push('start_rpc');
        return {ok: true};
      },
      stopLiveStream: async () => {
        events.push('stop_rpc');
        return {ok: true};
      },
      prepareP2pRetry: async () => {},
    };
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: stubPlatform,
    });
    const {orchestratorContext} = require('../../../src/session/context');
    orchestratorContext.registerPtzLifecycleHooks({
      onLiveReady: (c) => {
        events.push('ptz_live_ready:' + c.getName());
      },
      onSessionStopping: (c) => async () => {
        events.push('ptz_before_stop:' + c.getName());
      },
    });

    cam.beginSession('p2p', 1000, false);
    await startLivestream(cam);
    stop(cam, 'idle', {initiator: 'bridge-timer'});
    await orchestrator.waitForStationTransitions();
    assert.deepEqual(events, [
      'start_rpc',
      'ptz_live_ready:wake_hook_ptz',
      'ptz_before_stop:wake_hook_ptz',
      'stop_rpc',
    ]);
  });

  it('Regression: still dispatches stopLiveStream and clears p2pStopInFlight when beforeStopRpc rejects', async () => {
    const cam = new Camera({
      serial: 'SN0000002101',
      name: 'wake_hook_reject',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    let stopRpcCalls = 0;
    const stubPlatform = {
      isReady: () => true,
      isInitialTelemetryLoaded: () => true,
      isSettledForEvents: () => true,
      canRunStartupProbeNow: () => false,
      isCloudDriverOffline: () => false,
      noteActivity: () => {},
      recordWakeTimeout: async () => {},
      isConnectionRecycling: () => false,
      recoverConnection: async () => true,
      onCameraConnectivity: () => {},
      scheduleReconnect: () => {},
      startLiveStream: async () => ({ok: true}),
      stopLiveStream: async () => {
        stopRpcCalls += 1;
        return {ok: true};
      },
      prepareP2pRetry: async () => {},
    };
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: stubPlatform,
    });
    const {orchestratorContext} = require('../../../src/session/context');
    orchestratorContext.registerPtzLifecycleHooks({
      onSessionStopping: () => async () => {
        throw new Error('simulated home-park RPC rejection');
      },
    });

    cam.beginSession('p2p', 1000, false);
    await startLivestream(cam);
    stop(cam, 'idle', {initiator: 'bridge-timer'});
    await orchestrator.waitForStationTransitions();
    assert.equal(stopRpcCalls, 1);
    assert.equal(cam.isStoppingP2p(), false);
  });

  it('Verify D9: start_livestream failure logs initiator=eufy-sdk when cfg.eufy_adapter is eufy-sdk', async () => {
    const {withModuleStubs} = require('../../helpers/fresh-modules');
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const wakePath = require.resolve('../../../src/session/wake');
    /** @type {string[]} */
    const errors = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
    try {
      await withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
          },
        },
        async () => {
          const freshWake = require('../../../src/session/wake');
          const cam = new Camera({serial: 'SN0000002101', name: 'sdk_fail_cam', mode: 'p2p'});
          const stubPlatform = {
            isReady: () => true,
            isInitialTelemetryLoaded: () => true,
            isSettledForEvents: () => true,
            canRunStartupProbeNow: () => false,
            isCloudDriverOffline: () => false,
            noteActivity: () => {},
            recordWakeTimeout: async () => {},
            isConnectionRecycling: () => false,
            recoverConnection: async () => true,
            onCameraConnectivity: () => {},
            scheduleReconnect: () => {},
            startLiveStream: async () => ({ok: false, errorCode: /** @type {const} */ ('timeout'), detail: 'no_reply'}),
            stopLiveStream: async () => ({ok: true}),
            prepareP2pRetry: async () => {},
          };
          orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
            ...buildRealSessionPorts(),
            eufyPlatform: stubPlatform,
          });
          cam.beginSession('p2p', Date.now(), false);
          await freshWake.startLivestream(cam);
          assert.equal(
            errors.some((m) => m.includes('start_livestream failed (initiator=eufy-sdk, errorCode=no_reply')),
            true
          );
        },
        {unload: [wakePath]}
      );
    } finally {
      log.error = origError;
    }
  });

  it('Verify: startRtspStream logs SDK-accurate wording under eufy-sdk without start_rtsp_livestream', async () => {
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const wakePath = require.resolve('../../../src/session/wake');
    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const debugs = [];
    const origWarn = log.warn;
    const origDebug = log.debug;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    log.debug = (_scope, ...args) => debugs.push(args.join(' '));
    try {
      await withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
          },
        },
        async () => {
          const freshWake = require('../../../src/session/wake');
          const cam = new Camera({serial: 'SN0000002102', name: 'sdk_rtsp_cam', mode: 'rtsp'});
          const stubPlatform = {
            isReady: () => true,
            isInitialTelemetryLoaded: () => true,
            isSettledForEvents: () => true,
            canRunStartupProbeNow: () => false,
            isCloudDriverOffline: () => false,
            noteActivity: () => {},
            recordWakeTimeout: async () => {},
            isConnectionRecycling: () => false,
            recoverConnection: async () => true,
            onCameraConnectivity: () => {},
            scheduleReconnect: () => {},
            prepareRtspWake: async () => {},
            ensureRtspUrl: async () => {},
            refreshMissingRtspUrl: async () => {},
            startRtspStream: async () => ({
              ok: false,
              errorCode: /** @type {const} */ ('failed'),
              detail: 'RTSP URL not reported by ha-eufy-sdk-bridge',
            }),
            stopRtspStream: async () => ({ok: true}),
            setRtspEnabled: async () => ({ok: true}),
          };
          orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
            ...buildRealSessionPorts(),
            eufyPlatform: stubPlatform,
          });
          const t0 = 1_880_000_000_000;
          cam.beginRtspWakeSession(t0);
          await freshWake.startRtspStream(cam, t0);
          const allLogs = [...warns, ...debugs];
          assert.equal(
            allLogs.some((m) => m.includes('start_rtsp_livestream')),
            false
          );
          assert.equal(
            warns.some((m) => m.includes('RTSP stream start failed: RTSP URL not reported by ha-eufy-sdk-bridge')),
            true
          );
          assert.equal(
            debugs.some((m) => m.includes('ha-eufy-sdk-bridge did not report an RTSP URL via device.rtspUrl')),
            true
          );
        },
        {unload: [wakePath]}
      );
    } finally {
      log.warn = origWarn;
      log.debug = origDebug;
    }
  });

  it('Verify: wakeCameraExternal disconnect warnings name ha-eufy-sdk-bridge under eufy-sdk', async (t) => {
    const t0 = 1_880_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const wakePath = require.resolve('../../../src/session/wake');
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
          },
        },
        () => {
          const freshWake = require('../../../src/session/wake');
          const cam = new Camera({serial: 'SN0000002103', name: 'sdk_disc_cam', mode: 'p2p'});
          orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
            ...buildRealSessionPorts(),
            eufyPlatform: {
              isReady: () => false,
              isInitialTelemetryLoaded: () => false,
              isSettledForEvents: () => false,
              canRunStartupProbeNow: () => false,
              isCloudDriverOffline: () => false,
              noteActivity: () => {},
              recordWakeTimeout: async () => {},
              isConnectionRecycling: () => false,
              recoverConnection: async () => false,
              onCameraConnectivity: () => {},
              scheduleReconnect: () => {},
            },
          });
          freshWake.wakeCameraExternal(cam, {durationMs: 15_000, reason: 'manual', createEvent: false});
          assert.equal(
            warns.some((m) => m.includes('ha-eufy-sdk-bridge disconnected')),
            true
          );
          assert.equal(
            warns.some((m) => m.includes('eufy-security-ws disconnected')),
            false
          );
        },
        {unload: [wakePath]}
      );
    } finally {
      log.warn = origWarn;
    }
  });
});
