// Regression: RT-82 idempotent P2P stop, external P2P adoption guard, and tracked station reconnect timer.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-82: Idempotent P2P Stop, External P2P Adoption & Tracked Station Reconnect Timer
 * (docs/regression/RT-82-duplicate-stop-and-external-p2p-adoption.md).
 */
'use strict';

const EventEmitter = require('node:events');
const {beforeEach, afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {log} = require('../../src/infra/logger');
const {Camera} = require('../../src/domain/camera');
const {stations} = require('../../src/domain/station');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../src/adapters/eufy/eufy-ws');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {startLivestream, stop} = require('../../src/session/wake');
const {clearStationReconnectTimers} = require('../../src/session/event-router');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  onEvent,
  arbitrate,
  waitForStationTransitions,
} = require('../../src/session');

/**
 * Asserts every HomeBase station in `cams` has at most 1 camera occupying its P2P slot.
 *
 * @param {ReadonlyArray<Camera>} cams - Configured cameras.
 * @param {string} stepLabel - Scenario step label for failure messages.
 */
function assertActiveP2pAtMostOne(cams, stepLabel) {
  /** @type {Map<string, string[]>} */
  const byStation = new Map();
  for (const cam of cams) {
    if (!cam.isOccupyingStationP2pChannel()) {
      continue;
    }
    const key = cam.getStationKey();
    const list = byStation.get(key) || [];
    list.push(cam.getName() + '(' + cam.getActiveMode() + ')');
    byStation.set(key, list);
  }
  for (const [stationKey, occupants] of byStation.entries()) {
    assert.ok(
      occupants.length <= 1,
      'Expected <= 1 active P2P camera on ' + stationKey + ' at "' + stepLabel + '", got: ' + occupants.join(', ')
    );
  }
}

/**
 * @typedef {(msg: Record<string, unknown>, reply: (res: {success: boolean, errorCode?: string}) => void) => void}
 *   StartRpcInterceptor
 */

/**
 * Creates a fake WebSocket constructor capturing all sent commands and supporting deferred start_livestream replies.
 *
 * @param {string[]} sentCommands - Array receiving sent command names.
 * @param {{
 *   onStart?: StartRpcInterceptor|null,
 *   onTelemetryPoll?: (() => void)|null,
 * }} [hooks={}] - Optional interceptors.
 */
function createControlledWs(sentCommands, hooks = {}) {
  class ControlledWs extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      ControlledWs.last = this;
    }

    /**
     * @param {string} raw - Serialized JSON RPC frame.
     * @param {((err?: Error|null) => void)|undefined} cb - Optional send callback.
     */
    send(raw, cb) {
      const msg = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
      const cmd = String(msg.command || '');
      sentCommands.push(cmd);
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
      if (cmd === 'device.start_livestream' && hooks.onStart) {
        const handler = hooks.onStart;
        hooks.onStart = null;
        setImmediate(() => handler(msg, reply));
        return;
      }
      if (cmd === 'device.get_properties' && hooks.onTelemetryPoll) {
        hooks.onTelemetryPoll();
      }
      setImmediate(() => {
        if (cmd === 'start_listening') {
          reply({success: true, result: {state: {driver: {connected: true}, stations: [], devices: []}}});
        } else if (cmd === 'station.is_connected') {
          reply({success: true, result: {connected: true}});
        } else if (cmd === 'device.get_properties') {
          reply({success: true, result: {properties: {battery: {value: 90}, state: {value: 1}}}});
        } else {
          reply({success: true, result: {}});
        }
      });
    }

    close() {
      this.readyState = 3;
    }
  }
  /** @type {ControlledWs|null} */
  ControlledWs.last = null;
  return ControlledWs;
}

/**
 * Connects a controlled WebSocket harness for the given cameras.
 *
 * @param {Camera[]} cams - Camera instances.
 * @param {string[]} sentCommands - Array collecting dispatched commands.
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   onStart?: StartRpcInterceptor|null,
 *   onTelemetryPoll?: (() => void)|null,
 * }} [opts={}] - Harness hooks.
 */
async function connectHarness(cams, sentCommands, opts = {}) {
  const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));
  const WsCtor = createControlledWs(sentCommands, {
    onStart: opts.onStart || null,
    onTelemetryPoll: opts.onTelemetryPoll || null,
  });
  initOrchestrator(cams, bySerial, opts.isShuttingDown || (() => false), buildRealSessionPorts());
  configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
  configureEufyClientHooks({
    cams,
    bySerial,
    WebSocket: /** @type {import('../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
      /** @type {unknown} */ (WsCtor)
    ),
    isShuttingDown: opts.isShuttingDown || (() => false),
  });
  connectWs();
  assert.ok(WsCtor.last);
  WsCtor.last.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
  await flushAsync(6);
}

beforeEach(() => {
  configureFrigateClientHooks({
    onPushFrame: () => {},
    onEventPending: () => {},
    onEventCreated: () => {},
  });
});

afterEach(() => {
  resetFrigateClientHooks();
  clearStationReconnectTimers();
  initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
  stopWsClient();
  stations.resetRecovery();
  stations.resetOrchestration();
});

describe('RT-82: Idempotent P2P Stop, External P2P Adoption & Station Reconnect Timer', () => {
  it('RT-82: emits 1 stop_livestream on overlapping start+cancel and 0 when aborted pre-RPC', async () => {
    // Regression: enqueueStopStationTeardown unconditionally sent device.stop_livestream after awaiting inFlightStart,
    // issuing duplicate stop RPCs when callStartLivestreamGuarded already stopped a late start or a spurious stop
    // when startLivestream aborted before calling device.start_livestream.
    const cam = new Camera({
      serial: 'SN0000000821',
      name: 'rt82_stop_cam',
      mode: 'p2p',
      station_serial: 'HB0000000821',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {{fn: ((res: {success: boolean}) => void)|null}} */
    const lateStart = {fn: null};
    await connectHarness([cam], sentCommands, {
      onStart: (_msg, reply) => {
        lateStart.fn = reply;
      },
    });

    // Late start succeeds after stop() -> exactly 1 device.stop_livestream RPC.
    sentCommands.length = 0;
    cam.beginSession('p2p', Date.now(), false);
    const startPromise = startLivestream(cam);
    await flushAsync(8);
    assert.ok(lateStart.fn);
    stop(cam, 'canceled during late start', {initiator: 'bridge'});
    lateStart.fn({success: true});
    await startPromise;
    await waitForStationTransitions();
    assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);

    // Aborted pre-RPC behind prior station transition -> 0 device.stop_livestream RPCs.
    sentCommands.length = 0;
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
    stop(cam, 'canceled before start RPC', {initiator: 'bridge'});
    assert.ok(prevRelease.fn);
    prevRelease.fn();
    await preRpcStart;
    await waitForStationTransitions();
    assert.equal(sentCommands.filter((c) => c === 'device.start_livestream').length, 0);
    assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 0);
  });

  it('RT-82: preserves 250ms teardown settle for download cancel, P2P stop, and stoppedByGuard', async (t) => {
    // Regression: commit 4fc338a dropped await sleep(P2P_STOP_SETTLE_MS) from enqueueStopStationTeardown.
    const cam = new Camera({
      serial: 'SN0000000829',
      name: 'rt82_settle_cam',
      mode: 'p2p',
      station_serial: 'HB0000000829',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {{fn: ((res: {success: boolean}) => void)|null}} */
    const lateStart = {fn: null};
    await connectHarness([cam], sentCommands, {
      onStart: (_msg, reply) => {
        lateStart.fn = reply;
      },
    });
    t.mock.timers.enable({apis: ['setTimeout']});

    /**
     * Tracks whether the currently queued station transitions have settled.
     *
     * @returns {{ isSettled: () => boolean }}
     */
    const trackTransition = () => {
      let settled = false;
      void waitForStationTransitions().then(() => {
        settled = true;
      });
      return {isSettled: () => settled};
    };

    // Unfinished download cancel waits 250ms before releasing the station transition lock.
    sentCommands.length = 0;
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/rt82-settle.zxvideo',
        cipherId: 1,
        clipMs: 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      Date.now()
    );
    stop(cam, 'cancel download settle', {initiator: 'bridge'});
    const downloadTracker = trackTransition();
    await flushAsync(8);
    assert.equal(sentCommands.filter((c) => c === 'device.cancel_download').length, 1);
    assert.equal(downloadTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(downloadTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await waitForStationTransitions();
    assert.equal(downloadTracker.isSettled(), true);

    // Normal P2P stop waits 250ms before clearing stop-in-flight and releasing the lock.
    sentCommands.length = 0;
    cam.beginSession('p2p', Date.now(), false);
    stop(cam, 'normal p2p settle', {initiator: 'bridge'});
    const p2pTracker = trackTransition();
    await flushAsync(8);
    assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(p2pTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(p2pTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await waitForStationTransitions();
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(p2pTracker.isSettled(), true);

    // stoppedByGuard skips duplicate stop_livestream yet preserves the 250ms settle window.
    sentCommands.length = 0;
    cam.beginSession('p2p', Date.now(), false);
    const startPromise = startLivestream(cam);
    await flushAsync(8);
    assert.ok(lateStart.fn);
    stop(cam, 'canceled during guarded start', {initiator: 'bridge'});
    const guardTracker = trackTransition();
    lateStart.fn({success: true});
    await startPromise;
    await flushAsync(8);
    assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 1);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(guardTracker.isSettled(), false);
    t.mock.timers.tick(249);
    await flushAsync(6);
    assert.equal(cam.isStoppingP2p(), true);
    assert.equal(guardTracker.isSettled(), false);
    t.mock.timers.tick(1);
    await waitForStationTransitions();
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(guardTracker.isSettled(), true);

    // abortedPreRpc without hadUnexpectedRtsp skips both stop_livestream and the 250ms settle.
    sentCommands.length = 0;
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
    await flushAsync(8);
    assert.equal(sentCommands.filter((c) => c === 'device.start_livestream').length, 0);
    assert.equal(sentCommands.filter((c) => c === 'device.stop_livestream').length, 0);
    assert.equal(cam.isStoppingP2p(), false);
    assert.equal(abortTracker.isSettled(), true);
  });

  it('RT-82: rejects external P2P adoption when a sibling holds the station P2P slot', async () => {
    // Regression: tryAdoptExternalP2pWake and Camera.adoptExternalP2pWake did not check sibling P2P occupancy,
    // allowing two cameras on the same HomeBase to hold active P2P sessions simultaneously.
    const t0 = Date.now() - 10_000;
    const camA = new Camera({
      serial: 'SN0000000822',
      name: 'rt82_cam_a',
      mode: 'p2p',
      station_serial: 'HB0000000822',
      startup_snapshot: false,
    });
    const camB = new Camera({
      serial: 'SN0000000823',
      name: 'rt82_cam_b',
      mode: 'p2p',
      station_serial: 'HB0000000822',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));

    try {
      await connectHarness([camA, camB], sentCommands);
      camA.beginSession('p2p', t0, true);
      sentCommands.length = 0;

      onEvent({source: 'device', event: 'livestream started', serialNumber: camB.getSerial()});
      assert.equal(camB.isSessionActive(), false);
      assertActiveP2pAtMostOne([camA, camB], 'sibling live P2P rejection');
      assert.equal(
        warns.some((line) => line.includes('refusing external P2P wake adoption') && line.includes('rt82_cam_a')),
        true
      );
      assert.equal(sentCommands.includes('device.stop_livestream'), false);
    } finally {
      log.warn = origWarn;
      stop(camA, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('RT-82: preserves Active P2P <= 1 per station across 5-scenario multi-camera stress test', async (t) => {
    // Regression: stress-tests overlapping start+preempt, external P2P adoption during live/backfill,
    // tail release, multi-station isolation with parallel RTSP, and rapid connect/close sequences.
    const t0 = 1_885_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});
    const hb1A = new Camera({
      serial: 'SN0000000831',
      name: 'stress_hb1_a',
      mode: 'p2p',
      priority: 10,
      station_serial: 'HB0000000830',
      startup_snapshot: false,
    });
    const hb1B = new Camera({
      serial: 'SN0000000832',
      name: 'stress_hb1_b',
      mode: 'p2p',
      priority: 50,
      station_serial: 'HB0000000830',
      startup_snapshot: false,
    });
    const hb1Rtsp = new Camera({
      serial: 'SN0000000833',
      name: 'stress_hb1_rtsp',
      mode: 'rtsp',
      station_serial: 'HB0000000830',
      startup_snapshot: false,
    });
    const hb2A = new Camera({
      serial: 'SN0000000834',
      name: 'stress_hb2_a',
      mode: 'p2p',
      priority: 20,
      station_serial: 'HB0000000839',
      startup_snapshot: false,
    });
    const cams = [hb1A, hb1B, hb1Rtsp, hb2A];
    /** @type {string[]} */
    const sentCommands = [];
    await connectHarness(cams, sentCommands);
    t.mock.timers.setTime(t0 + 6000);

    // Scenario 1: overlapping start + immediate higher-priority preemption on HB1.
    hb1A.applyMotionTrigger(Date.now(), {reason: 'motion', ms: 20_000, evPriority: 10});
    arbitrate(Date.now());
    assertActiveP2pAtMostOne(cams, 'S1 after hb1A wake');
    hb1B.applyMotionTrigger(Date.now() + 10, {reason: 'ring', ms: 20_000, evPriority: 1000});
    arbitrate(Date.now() + 10);
    assertActiveP2pAtMostOne(cams, 'S1 after hb1B preemption');
    await waitForStationTransitions();
    assertActiveP2pAtMostOne(cams, 'S1 after transitions settled');

    // Scenario 2: external P2P start on idle hb1A while hb1B owns HB1 live P2P.
    t.mock.timers.setTime(Date.now() + 4000);
    onEvent({source: 'device', event: 'livestream started', serialNumber: hb1A.getSerial()});
    assert.equal(hb1A.isSessionActive(), false);
    assert.equal(hb1B.isSessionActive(), true);
    assertActiveP2pAtMostOne(cams, 'S2 external start during sibling live P2P');

    // Scenario 3: external P2P start on idle hb1B while hb1A runs in-transfer backfill, then tail release.
    stop(hb1B, 'end live', {initiator: 'bridge'});
    await waitForStationTransitions();
    t.mock.timers.setTime(Date.now() + 4000);
    hb1A.beginBackfillDownload(
      {
        storagePath: '/zx/stress.zxvideo',
        cipherId: 1,
        clipMs: 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      Date.now()
    );
    assertActiveP2pAtMostOne(cams, 'S3 hb1A backfill transfer active');
    onEvent({source: 'device', event: 'livestream started', serialNumber: hb1B.getSerial()});
    assert.equal(hb1B.isSessionActive(), false);
    assertActiveP2pAtMostOne(cams, 'S3 external start during sibling backfill transfer');
    hb1A.markDownloadFinished(Date.now() + 1000);
    assertActiveP2pAtMostOne(cams, 'S3 hb1A backfill tail released');
    onEvent({source: 'device', event: 'livestream started', serialNumber: hb1B.getSerial()});
    assert.equal(hb1B.isSessionActive(), true);
    assertActiveP2pAtMostOne(cams, 'S3 hb1B adopted after tail release');

    // Scenario 4: parallel RTSP on HB1 and independent P2P on HB2 while HB1 refuses extra P2P.
    hb1Rtsp.beginSession('rtsp', Date.now(), true);
    hb2A.beginSession('p2p', Date.now(), true);
    onEvent({source: 'device', event: 'livestream started', serialNumber: hb1A.getSerial()});
    assert.equal(hb1A.getActiveMode(), 'download');
    assert.equal(hb1A.isOccupyingStationP2pChannel(), false);
    assert.equal(hb1B.isSessionActive(), true);
    assert.equal(hb1B.getActiveMode(), 'p2p');
    assert.equal(hb2A.isSessionActive(), true);
    assert.equal(hb1Rtsp.isSessionActive(), true);
    assertActiveP2pAtMostOne(cams, 'S4 multi-station + parallel RTSP');

    // Scenario 5: rapid station disconnect, reconnect, and repeated motion arbitration.
    onEvent({source: 'station', event: 'close', serialNumber: 'HB0000000830'});
    assertActiveP2pAtMostOne(cams, 'S5 after HB1 close');
    onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000830'});
    onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000830'});
    hb1A.applyMotionTrigger(Date.now() + 50, {reason: 'motion', ms: 20_000, evPriority: 10});
    hb1B.applyMotionTrigger(Date.now() + 60, {reason: 'person', ms: 20_000, evPriority: 200});
    arbitrate(Date.now() + 60);
    assertActiveP2pAtMostOne(cams, 'S5 after reconnect + competing motions');
    await waitForStationTransitions();
    assertActiveP2pAtMostOne(cams, 'S5 final settled state');

    for (const c of cams) {
      stop(c, 'cleanup', {initiator: 'bridge'});
    }
    await waitForStationTransitions();
  });

  it('RT-82: cancels tracked station reconnect timer on connect, disconnect, and shutdown', async (t) => {
    // Regression: handleStationEvent created an untracked ManagedTimer on station connect that could not be
    // canceled by subsequent connect, station close, or bridge shutdown.
    const t0 = 1_890_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    let shuttingDown = false;
    let telemetryPolls = 0;
    const cam = new Camera({
      serial: 'SN0000000841',
      name: 'rt82_timer_cam',
      mode: 'p2p',
      station_serial: 'HB0000000841',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];
    await connectHarness([cam], sentCommands, {
      isShuttingDown: () => shuttingDown,
      onTelemetryPoll: () => {
        telemetryPolls += 1;
      },
    });
    telemetryPolls = 0;

    onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000841'});
    t.mock.timers.tick(1000);
    onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000841'});
    t.mock.timers.tick(2500);
    await flushAsync(4);
    assert.equal(telemetryPolls, 0);

    onEvent({source: 'station', event: 'close', serialNumber: 'HB0000000841'});
    t.mock.timers.tick(4000);
    await flushAsync(4);
    assert.equal(telemetryPolls, 0);

    onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000841'});
    shuttingDown = true;
    clearStationReconnectTimers();
    t.mock.timers.tick(4000);
    await flushAsync(4);
    assert.equal(telemetryPolls, 0);
  });
});
