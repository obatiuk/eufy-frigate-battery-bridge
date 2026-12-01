// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for external /api/wake handling, trigger routing, guarded livestream start preemption,
 * and post-stop RPC error handling (src/services/orchestrator/wake.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../../helpers/test-env');
const {flushAsync} = require('../../../helpers/async');
const {Camera, WakeRequest, WAKE_KINDS} = require('../../../../src/domain/camera');
const {stations} = require('../../../../src/domain/station');
const {log} = require('../../../../src/logger');
const {
  registerEufySubsystems,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../../../src/services/eufy/ws-transport');
const {dispatchWakeTargets} = require('../../../../src/services/wake-request');
const {
  wakeCameraExternal,
  trigger,
  callStartLivestreamGuarded,
  stop,
} = require('../../../../src/services/orchestrator/wake');
const orchestrator = require('../../../../src/services/stream-orchestrator');

describe('Stream Orchestrator Wake & Stop Lifecycle (src/services/orchestrator/wake.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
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
    orchestrator.initOrchestrator([directCam], new Map([[directCam.getSerial(), directCam]]), () => false);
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
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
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
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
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
        WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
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
});
