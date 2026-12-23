// Verify: 500ms housekeeping ticks, idle backfill fast-paths, and view_max_secs session expiry
// in src/session/housekeeping.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for 500ms housekeeping ticks, idle backfill fast-paths, and view_max_secs session expiry
 * (src/session/housekeeping.js).
 */
'use strict';

const {describe, it, beforeEach, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {flushAsync} = require('../../helpers/async');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {FRAME, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {stations} = require('../../../src/domain/station');
const {log} = require('../../../src/infra/logger');
const {defaultEufyWsPlatform} = require('../../../src/adapters/eufy/eufy-ws');
const {
  configureEufyClientHooks,
  connectWs,
  isWsReady,
  stopWsClient,
} = require('../../../src/adapters/eufy/eufy-ws/ws-transport');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../src/infra/upstream-health');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {
  configureFrigateMasksHooks,
  resetFrigateMasksHooks,
  resetFrigateMaskSyncState,
} = require('../../../src/adapters/frigate/masks');
const {orchestratorContext} = require('../../../src/session/context');
const {arbitrate} = require('../../../src/session/arbitrator');
const {processBackfillQueue} = require('../../../src/session/backfill');
const {wakeCameraExternal, stop} = require('../../../src/session/wake');
const {runHousekeepingTick, startHousekeepingLoop} = require('../../../src/session/housekeeping');
const orchestrator = require('../../../src/session');

installDefaultFetchStub();

describe('Stream Orchestrator Housekeeping Loop (src/session/housekeeping.js)', () => {
  beforeEach(() => {
    configureUpstreamHealthHooks({onRenderCards: () => {}, onPushFrame: () => {}});
  });

  afterEach(() => {
    resetFrigateMaskSyncState();
    resetFrigateClientHooks();
    resetFrigateMasksHooks();
    resetUpstreamHealthHooks();
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('runs idle arbitration, backfill queue, and housekeeping ticks safely when empty', async () => {
    // Verify arbitration, backfill-queue, and housekeeping execute cleanly with an empty camera set.
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    arbitrate(1_000_000);
    await processBackfillQueue(1_000_000);
    runHousekeepingTick(1_000_000);
    assert.equal(typeof startHousekeepingLoop, 'function');
    assert.equal(typeof orchestrator.stopHousekeepingLoop, 'function');
    startHousekeepingLoop();
    orchestrator.stopHousekeepingLoop();
  });

  it('fast-paths idle 500ms housekeeping backfill scheduling when no BackfillJob is pending', async (t) => {
    // Verify: idle housekeeping skips station backfill collection until pending backfill work exists.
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
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ReadyBackfillWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const ws = /** @type {ReadyBackfillWs|null} */ (ReadyBackfillWs.last);
      assert.ok(ws);
      ws.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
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
  });

  it('routes wake.js stalled RTSP refresh and housekeeping.js view_max_secs expiry via Camera.getSession()', (t) => {
    // Verify: wake.js and housekeeping.js reach StreamSession directly via Camera.getSession().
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
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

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
      viewCam
        .getSession()
        .getHold()
        .setViewUntil(t0 + 60_000);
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

  it('calls cam.shouldExtendFrigateEvent(extNow) without hardcoded LIVE_FPS during hold extension', async (t) => {
    // Verify: evaluateActiveHoldExtension delegates event duration checks to cam.shouldExtendFrigateEvent(extNow)
    // without passing a hardcoded LIVE_FPS override.
    const {FRAME} = require('../../../src/infra/config');
    const t0 = Date.now();
    const cam = new Camera({
      serial: 'SN0000000908',
      name: 'hold_ext_cam',
      mode: 'p2p',
      hold_secs: 30,
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    cam.beginSession('p2p', t0, true);
    cam.getSession().setGotVideo(true);
    cam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 30_000);
    const frameBuf = Buffer.alloc(FRAME, 0x33);
    cam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 28_500, lastSeenHm: '03:00'});
    cam.tryUpgradeOrQueueFrigateEvent('person', '', t0);
    cam.getEventFiling().beginSnapshotWait();
    cam.getEventFiling().complete(t0, 5);

    const extendSpy = t.mock.method(cam, 'shouldExtendFrigateEvent');
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return [
                {id: 'ev-active', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
              ];
            },
          })
        )
    );

    try {
      runHousekeepingTick(t0 + 29_500);
      await flushAsync(6);
      assert.equal(extendSpy.mock.callCount(), 1);
      assert.equal(extendSpy.mock.calls[0].arguments.length, 1);
    } finally {
      global.fetch = origFetch;
      cam.getEventFiling().abort('test cleanup');
      stop(cam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it(
    'defers synthetic Frigate event renewal in housekeeping until <=5s remain ' + 'and no real object is active',
    async (t) => {
      // Verify: evaluateActiveHoldExtension skips frigateEvent when >5s remain on evUntil or an in-progress real object
      // exists, and queues renewal once <=5s remain with no in-progress real object while still calling
      // shouldExtendFrigateEvent(extNow) first.
      const t0 = 1_860_000_000_000;
      const origDateNow = Date.now;
      let fakeNow = t0;
      Date.now = () => fakeNow;

      const cam = new Camera({
        serial: 'SN0000000912',
        name: 'hold_renewal_gate_cam',
        mode: 'p2p',
        hold_secs: 20,
        frigate_event_secs: 20,
        startup_snapshot: false,
      });
      orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
      cam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
      cam.queueEventBackfill(t0, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: true,
      });
      cam.getBackfill().clearPending();
      cam.beginSession('p2p', t0, true);
      cam.getSession().setGotVideo(true);
      const frameBuf = Buffer.alloc(FRAME, 0x33);
      cam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 500, lastSeenHm: '03:00'});
      cam.tryUpgradeOrQueueFrigateEvent('motion', '', t0);
      cam.getEventFiling().beginSnapshotWait();
      cam.completeFrigateEventFiling(t0 + 1000, 15);
      // evUntil = t0 + 21_000

      /** @type {Array<Record<string, unknown>>} */
      let polledEvents = [];
      const extendSpy = t.mock.method(cam, 'shouldExtendFrigateEvent');
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return polledEvents;
              },
            })
          )
      );

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        configureFrigateMasksHooks({onSeedOfflineSnapshots: () => {}});
        // 1. At t0 + 9_000 (12s remaining on evUntil > 5s), hwActive extends motionUntil to t0 + 29_000
        //    (> evUntil + 5s) so shouldExtendFrigateEvent is true, but isFrigateEventRenewalDue is false -> no queue.
        fakeNow = t0 + 9_000;
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: fakeNow, lastSeenHm: '03:00'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(extendSpy.mock.callCount(), 1);
        assert.equal(extendSpy.mock.calls[0].arguments.length, 1);
        assert.equal(cam.getMotionUntil(), t0 + 29_000);
        assert.equal(cam.getEventFiling().hasPendingDispatch(), false);

        // 2. At t0 + 17_000 (4s remaining on evUntil <= 5s), Frigate reports an in-progress object -> must NOT queue.
        polledEvents = [
          {id: 'ev-live', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
        ];
        fakeNow = t0 + 17_000;
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: fakeNow, lastSeenHm: '03:00'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(extendSpy.mock.callCount(), 2);
        assert.equal(cam.hasInProgressFrigateObject(fakeNow), true);
        assert.equal(cam.getEventFiling().hasPendingDispatch(), false);

        // 3. At t0 + 25_000 (12s before extended holdUntil t0 + 37_000, past evUntil), object finished (end_time set)
        //    -> next hold-extension poll clears hasInProgressFrigateObject and queues renewal immediately.
        polledEvents = [
          {
            id: 'ev-live',
            label: 'person',
            data: {type: 'object'},
            start_time: t0 / 1000,
            end_time: (t0 + 23_000) / 1000,
          },
        ];
        fakeNow = t0 + 25_000;
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: fakeNow, lastSeenHm: '03:00'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(extendSpy.mock.callCount(), 3);
        assert.equal(cam.hasInProgressFrigateObject(fakeNow), false);
        assert.equal(cam.getEventFiling().hasPendingDispatch(), true);
      } finally {
        Date.now = origDateNow;
        global.fetch = origFetch;
        cam.getEventFiling().abort('test cleanup');
        stop(cam, 'cleanup', {initiator: 'bridge'});
      }
    }
  );

  it('runs periodic Frigate mask sync for Eufy-only cameras even when Eufy WS is offline', async () => {
    // Verify: periodic mask drift check executes for Eufy-only configs while isWsReady() is false.
    stopWsClient();
    assert.equal(isWsReady(), false);
    resetFrigateMaskSyncState();

    const cam = new Camera({
      serial: 'SN0000000909',
      name: 'eufy_offline_mask_cam',
      mode: 'p2p',
      card_theme: 'glance',
      card_frigate_mask: true,
      startup_snapshot: false,
    });
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    /** @type {string[]} */
    const fetchedUrls = [];
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        fetchedUrls.push(String(url));
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return {cameras: {eufy_offline_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
            },
            async text() {
              return '';
            },
          })
        );
      }
    );

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      runHousekeepingTick(Math.max(Date.now(), 1_900_000_000_000) + 61_000);
      await flushAsync(6);
      assert.equal(
        fetchedUrls.some((u) => u.endsWith('/api/config')),
        true,
        'Expected periodic Frigate /api/config check while Eufy WS is offline'
      );
    } finally {
      global.fetch = origFetch;
      resetFrigateMaskSyncState();
    }
  });

  it(
    'pauses encoder after offline_grace_secs on sustained unreachable or flapping direct RTSP ' + 'and auto-recovers',
    async (t) => {
      // Verify: direct rtsp_url camera stops its encoder after offline_grace_secs of unreachable or flapping probes,
      // keeps passive 5s probes running while offline, recovers immediately on 404 standby, and recovers from flapping
      // only after >= 10s of sustained video.
      const {createScenarioDriver} = require('../../acceptance/helpers/scenario-driver');
      const directCam = new Camera({
        name: 'nursery_direct',
        rtsp_url: 'rtsp://127.0.0.1:8554/nursery_direct',
        offline_grace_secs: 60,
      });
      const driver = await createScenarioDriver(t, [directCam], {now: 2_000_000, startEncoders: true});
      const directEncoders = () => driver.spawnedEncoders.filter((p) => p.cameraName === directCam.getName());

      // 1. Unreachable probes stay online during grace window, then stop encoder at 60s.
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.failRtspProbe(directCam, 'Connection refused');
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);

      await driver.advance(55_000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);

      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(driver.getEncoderStatus(directCam).running, false);

      // 2. Passive 5s probes continue while offline; 404 Not Found reachable standby immediately resumes encoder.
      const encCountBefore404 = directEncoders().length;
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isSessionActive(), true);
      driver.failRtspProbe(directCam, 'Server returned 404 Not Found');
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);
      assert.equal(directEncoders().length > encCountBefore404, true);

      // 3. Flapping stream (brief 3s bursts < 10s then drop) still trips offline after 60s and only resumes after
      //    >= 10s of sustained video.
      for (let i = 0; i < 10; i++) {
        await driver.advance(5000, {stepMs: 5000, housekeeping: true});
        driver.pushDecodedFrame(directCam, 0x41);
        await driver.advance(3000, {stepMs: 1000, housekeeping: true});
        driver.failRtspProbe(directCam, 'Connection reset by peer');
      }
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);

      // A 1-frame decode followed by a 10.5s / 15.5s stall while offline must NOT clear offline or restart the
      // encoder, and must still drop as unstable when mid-stall hits 15s.
      const encCountWhileFlapping = directEncoders().length;
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x42);
      await driver.advance(10_500, {stepMs: 1500, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      await driver.advance(5500, {stepMs: 1000, housekeeping: true});
      assert.equal(directCam.isSessionActive(), false);
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      // Sustaining continuous multi-frame video for >= 10s clears offline and immediately restarts the encoder.
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x43);
      for (let elapsed = 2000; elapsed <= 8000; elapsed += 2000) {
        await driver.advance(2000, {stepMs: 1000, housekeeping: true});
        driver.pushDecodedFrame(directCam, 0x43);
      }
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      await driver.advance(2000, {stepMs: 1000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x44);
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);
      assert.equal(directEncoders().length > encCountWhileFlapping, true);
    }
  );

  it(
    'pauses encoder after offline_grace_secs on HomeBase disconnect, resumes on reconnect, ' + 'and ignores WS outage',
    async (t) => {
      // Verify: sustained HomeBase disconnect stops the encoder after offline_grace_secs and resumes on station
      // reconnect, while eufy-security-ws disconnects keep encoders running.
      const {createScenarioDriver} = require('../../acceptance/helpers/scenario-driver');
      const eufyCam = new Camera({
        serial: 'T8161T0000000910',
        name: 'porch_hb_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000910',
        startup_snapshot: false,
        offline_grace_secs: 60,
      });
      let stationDown = false;
      const driver = await createScenarioDriver(t, [eufyCam], {
        now: 3_000_000,
        startEncoders: true,
        onWsCommand: (rpc) => {
          if (!stationDown) {
            return null;
          }
          if (rpc.command === 'station.is_connected') {
            return {response: {success: true, result: {connected: false}}};
          }
          if (rpc.command === 'station.connect') {
            return {response: {success: false, errorCode: 'station_not_connected'}};
          }
          return null;
        },
      });
      const camEncoders = () => driver.spawnedEncoders.filter((p) => p.cameraName === eufyCam.getName());
      await driver.givenDeviceProperties(
        eufyCam,
        {stationSerialNumber: {value: 'T8030P0000000910'}, battery: {value: 90}, state: {value: 1}},
        false
      );

      // 1. eufy-security-ws outage past 60s keeps encoder running.
      driver.disconnectWs();
      await driver.advance(90_000, {stepMs: 15_000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);
      await driver.reconnectWs();

      // 2. HomeBase disconnect pauses encoder after 60s and resumes immediately on station connect.
      stationDown = true;
      driver.emitStationEvent('T8030P0000000910', 'close');
      await driver.advance(55_000, {stepMs: 5000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);

      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(eufyCam).paused_for_offline, true);
      assert.equal(driver.getEncoderStatus(eufyCam).running, false);

      const encCountBeforeReconnect = camEncoders().length;
      stationDown = false;
      driver.emitStationEvent('T8030P0000000910', 'connect');
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);
      assert.equal(camEncoders().length > encCountBeforeReconnect, true);
    }
  );

  it('invokes injected inspectPrivacyMasks hook only for cameras with privacy masks enabled', () => {
    // Verify: housekeeping delegates per-tick privacy-mask work to the optional hook and skips unmasked cameras.
    /** @type {Array<{ name: string, now: number }>} */
    const inspected = [];
    const maskedCfg = {
      name: 'hk_hook_masked',
      rtsp_url: 'rtsp://127.0.0.1:8554/hk_hook_masked',
      privacy_masks: [{id: 'win', target: 'region', detector: 'static', approx_box: [0.2, 0.2, 0.2, 0.2]}],
    };
    const maskedCam = new Camera(maskedCfg, {
      frame: Buffer.alloc(FRAME, 0x40),
      lastSeen: '12:00',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(maskedCfg)),
    });
    const plainCam = new Camera({name: 'hk_hook_plain', rtsp_url: 'rtsp://127.0.0.1:8554/hk_hook_plain'});
    const t0 = 2_000_000;

    const realPorts = buildRealSessionPorts();
    try {
      orchestrator.initOrchestrator([maskedCam, plainCam], new Map(), () => false, {
        media: Object.freeze({
          ...realPorts.media,
          startRtspDecoder: () => {},
          stopDecoder: () => Promise.resolve(),
        }),
        frigate: realPorts.frigate,
      });
      orchestratorContext.setPrivacyMaskInspector((cam, now) => {
        inspected.push({name: cam.getName(), now});
      });
      runHousekeepingTick(t0);
      assert.deepEqual(inspected, [{name: 'hk_hook_masked', now: t0}]);

      orchestratorContext.setPrivacyMaskInspector(null);
      runHousekeepingTick(t0 + 500);
      assert.equal(inspected.length, 1);
    } finally {
      orchestratorContext.setPrivacyMaskInspector(null);
      stop(maskedCam, 'cleanup', {initiator: 'bridge'});
      stop(plainCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it(
    'ignores stale session-1 isFrigateCameraIdle replies in evaluateActiveHoldExtension ' +
      'and evaluateEarlySleep during session 2',
    async (t) => {
      // Verify: slow Frigate idle replies from Session 1 must leave Session 2 extendCheckInFlight, hold, and active
      // session untouched after Session 1 ends and Session 2 begins.
      const t0 = 1_880_000_000_000;
      t.mock.timers.enable({apis: ['Date'], now: t0});

      const holdCam = new Camera({
        serial: 'SN0000000913',
        name: 'stale_hold_poll_cam',
        mode: 'p2p',
        hold_secs: 30,
        startup_snapshot: false,
      });
      const sleepCam = new Camera({
        serial: 'SN0000000914',
        name: 'stale_early_sleep_cam',
        mode: 'p2p',
        hold_secs: 60,
        idle_timeout_secs: 15,
        startup_snapshot: false,
      });
      orchestrator.initOrchestrator(
        [holdCam, sleepCam],
        new Map([
          [holdCam.getSerial(), holdCam],
          [sleepCam.getSerial(), sleepCam],
        ]),
        () => false,
        buildRealSessionPorts()
      );

      /** @type {Array<(events: Array<Record<string, unknown>>) => void>} */
      const pendingReplies = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        (url) => {
          if (!String(url).includes('/api/events')) {
            return Promise.resolve(
              /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return {cameras: {}};
                  },
                  async text() {
                    return '';
                  },
                })
              )
            );
          }
          return new Promise((resolve) => {
            pendingReplies.push((events) =>
              resolve(
                /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: true,
                    status: 200,
                    async json() {
                      return events;
                    },
                  })
                )
              )
            );
          });
        }
      );

      try {
        const frameBuf = Buffer.alloc(FRAME, 0x33);

        // (a1) evaluateActiveHoldExtension: Session 1 poll resolves ACTIVE during Session 2's in-flight poll.
        holdCam.beginSession('p2p', t0, true);
        holdCam.getSession().setGotVideo(true);
        holdCam
          .getSession()
          .getHold()
          .setMotionUntil(t0 + 30_000);
        holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 28_500, lastSeenHm: '03:00'});
        t.mock.timers.setTime(t0 + 29_500);
        runHousekeepingTick(t0 + 29_500);
        assert.equal(pendingReplies.length, 1);
        assert.equal(holdCam.isExtendCheckInFlight(), true);

        stop(holdCam, 'preempt', {initiator: 'bridge'});
        const t1 = t0 + 30_000;
        t.mock.timers.setTime(t1);
        holdCam.beginSession('p2p', t1, true);
        holdCam.getSession().setGotVideo(true);
        holdCam
          .getSession()
          .getHold()
          .setMotionUntil(t1 + 30_000);
        holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: t1 + 28_500, lastSeenHm: '03:01'});
        t.mock.timers.setTime(t1 + 29_500);
        runHousekeepingTick(t1 + 29_500);
        assert.equal(pendingReplies.length, 2);
        assert.equal(holdCam.isExtendCheckInFlight(), true);

        pendingReplies[0]([
          {id: 'ev-s1', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
        ]);
        await flushAsync(6);
        assert.equal(
          holdCam.isExtendCheckInFlight(),
          true,
          'Stale Session 1 finally block must not clear Session 2 extendCheckInFlight'
        );
        assert.equal(
          holdCam.getMotionUntil(),
          t1 + 30_000,
          'Stale Session 1 active reply must not extend Session 2 hold'
        );
        assert.equal(holdCam.hasInProgressFrigateObject(t1 + 29_500), false);

        pendingReplies[1]([]);
        await flushAsync(6);
        assert.equal(holdCam.isExtendCheckInFlight(), false);

        // (a2) evaluateEarlySleep: Session 1 poll resolves IDLE during Session 2.
        const sBase = t1 + 60_000;
        pendingReplies.length = 0;
        t.mock.timers.setTime(sBase);
        sleepCam.beginSession('p2p', sBase, true);
        sleepCam.applyMotionTrigger(sBase, {reason: 'motion detected', ms: 60_000});
        sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: sBase + 1_000, lastSeenHm: '03:02'});
        sleepCam
          .getSession()
          .getHold()
          .recordMotionCleared(sBase + 12_000);
        t.mock.timers.setTime(sBase + 20_000);
        runHousekeepingTick(sBase + 20_000);
        assert.equal(pendingReplies.length, 1, 'Session 1 early-sleep poll must be in flight');

        stop(sleepCam, 'preempt', {initiator: 'bridge'});
        const s2Start = sBase + 21_000;
        t.mock.timers.setTime(s2Start);
        sleepCam.beginSession('p2p', s2Start, true);
        const s2Id = sleepCam.getSession().getId();
        sleepCam.applyMotionTrigger(s2Start, {reason: 'motion detected', ms: 60_000});
        sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: s2Start + 1_000, lastSeenHm: '03:03'});
        sleepCam
          .getSession()
          .getHold()
          .recordMotionCleared(s2Start + 12_000);
        t.mock.timers.setTime(s2Start + 18_000);

        pendingReplies[0]([]);
        await flushAsync(6);
        assert.equal(
          sleepCam.isSessionActive(),
          true,
          'Stale Session 1 IDLE reply must not stop Session 2 via evaluateEarlySleep'
        );
        assert.equal(sleepCam.getSession().getId(), s2Id);
      } finally {
        global.fetch = origFetch;
        stop(holdCam, 'cleanup', {initiator: 'bridge'});
        stop(sleepCam, 'cleanup', {initiator: 'bridge'});
      }
    }
  );

  it('Verify: accepts nullable or injected TelemetryControl for stuck idle spotlight shutdown', async () => {
    const cam = new Camera({
      serial: 'SN0000000964',
      name: 'role_light_cam',
      mode: 'p2p',
      track_stuck_spotlight: true,
      startup_snapshot: false,
    });
    const now = Date.now();
    cam.getTelemetry().updateServiceHealth({wsConnected: true, stationConnected: true}, now - 200_000);
    cam.applyTelemetryProperties({state: 1, battery: 90, light: true}, false);
    const checkNow = now + 150_000;
    assert.equal(cam.canTurnOffStuckIdleLight(checkNow), true);

    const mockPlatform = {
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
    };

    // Null TelemetryControl safely skips spotlight turn-off without throwing.
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: mockPlatform,
      telemetryControl: null,
    });
    runHousekeepingTick(checkNow);
    await flushAsync(4);
    assert.equal(cam.canTurnOffStuckIdleLight(checkNow), true);

    // Injected TelemetryControl handles setSpotlightEnabled(cam, false).
    /** @type {Array<{cam: Camera, enabled: boolean}>} */
    const calls = [];
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: mockPlatform,
      telemetryControl: {
        refreshCameraProperties: async () => {},
        refreshAllTelemetry: async () => {},
        setSpotlightEnabled: async (targetCam, enabled) => {
          calls.push({cam: targetCam, enabled});
          return {ok: true};
        },
      },
    });
    runHousekeepingTick(checkNow);
    await flushAsync(4);
    assert.deepEqual(calls, [{cam, enabled: false}]);
    assert.equal(cam.getTelemetry().isLightOn(), false);
  });

  it('covers RTSP/download/P2P health watchdogs, MAX_LIMIT expiry, startup probe, and error cooldown', async (t) => {
    // Verify: checkRtspSessionHealth (retry w/ & w/o stalled decoder, timeout, dropped), checkDownloadSessionHealth
    // (complete + 10s no-video timeout), checkP2pSessionHealth (expired, timeout, retry), MAX_LIMIT hold expiry,
    // findNextStartupProbeCam, and logHousekeepingError 30s cooldown/suppression.
    const {logHousekeepingError, resetHousekeepingErrorState} = require('../../../src/session/housekeeping');
    const t0 = 1_910_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});
    resetHousekeepingErrorState();

    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const debugs = [];
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errors.push(String(msg));
    });
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });

    const rtspCam = new Camera({
      serial: 'SN0000000981',
      name: 'hk_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 60,
      stream_max_secs: 60,
      end_early: false,
      startup_snapshot: false,
    });
    const dlCam = new Camera({
      serial: 'SN0000000982',
      name: 'hk_dl_cam',
      mode: 'backfill',
      station_serial: 'HB0000000982',
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000983',
      name: 'hk_p2p_cam',
      mode: 'p2p',
      station_serial: 'HB0000000983',
      stream_max_secs: 60,
      startup_snapshot: false,
    });
    const probeCam = new Camera({
      serial: 'SN0000000984',
      name: 'hk_probe_cam',
      mode: 'p2p',
      station_serial: 'HB0000000984',
      startup_snapshot: true,
    });
    const allCams = [rtspCam, dlCam, p2pCam, probeCam];
    let rtspStarts = 0;
    let liveStarts = 0;
    let probeReady = false;
    const mockPlatform = {
      isReady: () => true,
      isInitialTelemetryLoaded: () => true,
      isSettledForEvents: () => true,
      canRunStartupProbeNow: () => probeReady,
      isCloudDriverOffline: () => false,
      noteActivity: () => {},
      recordWakeTimeout: async () => {},
      isConnectionRecycling: () => false,
      recoverConnection: async () => false,
      onCameraConnectivity: () => {},
      scheduleReconnect: () => {},
    };
    orchestrator.initOrchestrator(
      allCams,
      new Map(allCams.map((c) => [c.getSerial(), c])),
      () => false,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: mockPlatform,
      rtspControl: {
        startRtspStream: async () => {
          rtspStarts += 1;
          return {ok: true};
        },
        stopRtspStream: async () => ({ok: true}),
        setRtspEnabled: async () => ({ok: true}),
        prepareRtspWake: async () => {},
        ensureRtspUrl: async () => {},
        refreshMissingRtspUrl: async () => {},
      },
      streamControl: {
        startLiveStream: async () => {
          liveStarts += 1;
          return {ok: true};
        },
        stopLiveStream: async () => ({ok: true}),
        prepareP2pRetry: async () => {},
      },
      recordingSource: {
        queryRecordings: async () => ({ok: true}),
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => ({ok: true}),
      },
    });

    // 1. RTSP health: retry (without stalled decoder), retry (with stalled decoder), timeout, dropped.
    rtspCam.beginSession('rtsp', t0, false);
    rtspCam
      .getSession()
      .getHold()
      .setViewUntil(t0 + 60_000);
    t.mock.timers.setTime(t0 + 11_000);
    runHousekeepingTick(t0 + 11_000);
    await flushAsync(4);
    assert.equal(rtspStarts, 1);

    rtspCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60_000);
    const evalSpy = t.mock.method(rtspCam.getSession(), 'evaluateRtspHealth', () => ({
      action: 'retry',
      killStalledDec: true,
      logMsg: 'forced stalled dec retry',
    }));
    runHousekeepingTick(t0 + 12_000);
    await flushAsync(4);
    assert.equal(rtspStarts, 2);

    evalSpy.mock.mockImplementation(() => ({action: 'timeout', killStalledDec: false, logMsg: 'rtsp wake timeout'}));
    runHousekeepingTick(t0 + 13_000);
    assert.equal(rtspCam.isSessionActive(), false);
    assert.equal(
      errors.some((m) => m.includes('error/rtsp-wake-timeout')),
      true
    );

    evalSpy.mock.restore();
    rtspCam.beginSession('rtsp', t0 + 14_000, true);
    rtspCam.getSession().setGotVideo(true);
    rtspCam.getSession().setLastVideoAt(t0 + 14_000);
    rtspCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 70_000);
    t.mock.timers.setTime(t0 + 20_000);
    runHousekeepingTick(t0 + 20_000);
    assert.equal(
      debugs.some((m) => m.includes('RTSP stream ended mid-session')) ||
        warns.some((m) => m.includes('RTSP stream ended mid-session')) ||
        errors.some((m) => m.includes('RTSP stream ended mid-session')) ||
        rtspCam.getSession().getRewakeCount() >= 1,
      true
    );
    stop(rtspCam, 'cleanup', {initiator: 'bridge'});

    // 2. Download health: 10s no-video timeout, then completion stop.
    dlCam.beginBackfillDownload(
      {
        storagePath: '/zx/hk_to.zxvideo',
        cipherId: 1,
        clipMs: t0,
        event: 'motion detected',
        personName: '',
        reason: 'hk-to',
      },
      t0 + 21_000
    );
    t.mock.timers.setTime(t0 + 32_000);
    runHousekeepingTick(t0 + 32_000);
    assert.equal(dlCam.isSessionActive(), false);
    assert.equal(
      warns.some((m) => m.includes('post-event clip download timed out with no video after 10s')),
      true
    );
    assert.equal(
      errors.some((m) => m.includes('error/download-timeout')),
      true
    );
    dlCam.clearPendingBackfill();

    dlCam.beginBackfillDownload(
      {
        storagePath: '/zx/hk_done.zxvideo',
        cipherId: 2,
        clipMs: t0,
        event: 'motion detected',
        personName: '',
        reason: 'hk-done',
      },
      t0 + 33_000
    );
    const frameBuf = Buffer.alloc(FRAME, 0x21);
    dlCam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 33_500, lastSeenHm: '04:00'});
    dlCam.markDownloadFinished(t0 + 34_000);
    dlCam.getSession().setLastVideoAt(t0 + 34_000);
    t.mock.timers.setTime(t0 + 42_000);
    runHousekeepingTick(t0 + 42_000);
    assert.equal(dlCam.isSessionActive(), false);
    dlCam.clearPendingBackfill();

    // 3. P2P health: retry, timeout, expired.
    p2pCam.beginSession('p2p', t0 + 43_000, true);
    p2pCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 100_000);
    const p2pEvalSpy = t.mock.method(p2pCam, 'evaluateP2pHealth', () => ({
      action: 'retry',
      logMsg: 'p2p stall retry',
    }));
    t.mock.timers.setTime(t0 + 50_000);
    runHousekeepingTick(t0 + 50_000);
    await flushAsync(4);
    assert.equal(liveStarts, 1);

    p2pEvalSpy.mock.mockImplementation(() => ({action: 'timeout', logMsg: 'p2p max retries'}));
    runHousekeepingTick(t0 + 51_000);
    assert.equal(p2pCam.isSessionActive(), false);
    assert.equal(
      errors.some((m) => m.includes('error/watchdog-timeout')),
      true
    );

    p2pCam.beginSession('p2p', t0 + 52_000, true);
    p2pCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 100_000);
    p2pEvalSpy.mock.mockImplementation(() => ({action: 'expired', logMsg: 'p2p expired'}));
    runHousekeepingTick(t0 + 53_000);
    assert.equal(p2pCam.isSessionActive(), false);
    p2pEvalSpy.mock.restore();

    // 4. prepareExpiredCameraHolds() MAX_LIMIT expiry.
    p2pCam.beginSession('p2p', t0 + 60_000, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 120_000);
    t.mock.timers.setTime(t0 + 121_000);
    runHousekeepingTick(t0 + 121_000);
    assert.equal(p2pCam.isSessionActive(), false);
    assert.equal(
      warns.some((m) => m.includes('bridge-max-limit')),
      true
    );

    // 5. findNextStartupProbeCam triggers startup snapshot probe once ready.
    probeReady = true;
    t.mock.timers.setTime(t0 + 130_000);
    runHousekeepingTick(t0 + 130_000);
    await flushAsync(4);
    assert.equal(probeCam.isSessionActive(), true);
    assert.equal(probeCam.getSession().getReason(), 'startup snapshot probe');
    stop(probeCam, 'cleanup', {initiator: 'bridge'});

    // 6. logHousekeepingError 30s cooldown and suppressed-repeat suffix.
    errors.length = 0;
    debugs.length = 0;
    logHousekeepingError({scope: rtspCam, step: 'unit-step', err: new Error('first boom'), now: t0 + 200_000});
    logHousekeepingError({scope: rtspCam, step: 'unit-step', err: new Error('second boom'), now: t0 + 205_000});
    logHousekeepingError({scope: rtspCam, step: 'unit-step', err: new Error('third boom'), now: t0 + 210_000});
    logHousekeepingError({scope: rtspCam, step: 'unit-step', err: new Error('fourth boom'), now: t0 + 231_000});
    assert.equal(errors.length, 2);
    assert.equal(errors[0].includes('first boom'), true);
    assert.equal(errors[1].includes('(suppressed 2 repeats)') && errors[1].includes('fourth boom'), true);
    assert.equal(debugs.filter((m) => m.includes('housekeeping unit-step failed (rate-limited):')).length, 2);
    resetHousekeepingErrorState();
  });

  it('routes Frigate polls/events/mask-sync and media card/encoder/decoder calls via session ports', async (t) => {
    // Verify: runHousekeepingTick routes hold-extension and early-sleep polls, Frigate event renewals, periodic mask
    // sync, offline card/encoder stops, direct-RTSP encoder resumption, and RTSP/P2P decoder stops exclusively through
    // the injected getFrigate() and getMedia() session ports without invoking real adapter or media modules.
    const frigateClientMod = require('../../../src/adapters/frigate/client');
    const frigateMasksMod = require('../../../src/adapters/frigate/masks');
    const cardRendererMod = require('../../../src/overlay/card-renderer');
    const encoderMod = require('../../../src/media/encoder');
    const decoderMod = require('../../../src/media/decoder');

    const t0 = 1_920_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    const holdCam = new Camera({
      serial: 'SN0000000991',
      name: 'port_hold_cam',
      mode: 'p2p',
      station_serial: 'HB0000000991',
      hold_secs: 20,
      frigate_event_secs: 20,
      startup_snapshot: false,
    });
    const sleepCam = new Camera({
      serial: 'SN0000000992',
      name: 'port_sleep_cam',
      mode: 'p2p',
      station_serial: 'HB0000000992',
      hold_secs: 60,
      idle_timeout_secs: 15,
      startup_snapshot: false,
    });
    const directCam = new Camera({
      name: 'port_direct_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/port_direct_cam',
      offline_grace_secs: 60,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000993',
      name: 'port_rtsp_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000993',
      hold_secs: 60,
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000994',
      name: 'port_p2p_cam',
      mode: 'p2p',
      station_serial: 'HB0000000994',
      hold_secs: 60,
      startup_snapshot: false,
    });
    const cams = [holdCam, sleepCam, directCam, rtspCam, p2pCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    const realPorts = buildRealSessionPorts();
    const realIdleSpy = t.mock.method(frigateClientMod, 'isFrigateCameraIdle', async () => 'idle');
    const realEventSpy = t.mock.method(frigateClientMod, 'frigateEvent', () => {});
    const realMaskSyncSpy = t.mock.method(frigateMasksMod, 'checkPeriodicMaskSync', () => {});
    const realRenderSpy = t.mock.method(cardRendererMod, 'renderCameraCards', () => {});
    const realResumeEncSpy = t.mock.method(encoderMod, 'resumeOfflineEncoder', () => false);
    const realStopEncSpy = t.mock.method(encoderMod, 'stopEncoder', () => false);
    const realStartRtspDecSpy = t.mock.method(decoderMod, 'startRtspDecoder', () => {});
    const realStopDecSpy = t.mock.method(decoderMod, 'stopDecoder', async () => {});

    /** @type {string[]} */
    const portCalls = [];
    /** @type {Map<string, 'idle'|'active'|'unknown'>} */
    const idleResultByCam = new Map([
      [holdCam.getName(), 'active'],
      [sleepCam.getName(), 'idle'],
    ]);
    const fakeFrigate = Object.freeze({
      ...realPorts.frigate,
      isFrigateCameraIdle: async (
        /** @type {Camera} */ cam,
        /** @type {number|undefined} */ _clockNow,
        /** @type {(() => boolean)|undefined} */ isCurrent
      ) => {
        portCalls.push('frigate.isIdle:' + cam.getName() + ':' + Boolean(isCurrent && isCurrent()));
        return idleResultByCam.get(cam.getName()) || 'idle';
      },
      frigateEvent: (/** @type {Camera} */ cam, /** @type {string} */ label, /** @type {string} */ person = '') => {
        portCalls.push('frigate.event:' + cam.getName() + ':' + label + ':' + person);
      },
      checkPeriodicMaskSync: (
        /** @type {Camera[]} */ syncCams,
        /** @type {number} */ _now,
        /** @type {boolean} */ shuttingDown
      ) => {
        portCalls.push('frigate.maskSync:' + syncCams.length + ':' + shuttingDown);
      },
    });
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      renderCameraCards: (/** @type {Camera} */ cam) => {
        portCalls.push('media.render:' + cam.getName());
      },
      resumeOfflineEncoder: (/** @type {Camera} */ cam, /** @type {string} */ reason) => {
        portCalls.push('media.resumeEnc:' + cam.getName() + ':' + reason);
        return true;
      },
      stopEncoder: (/** @type {Camera} */ cam) => {
        portCalls.push('media.stopEnc:' + cam.getName());
        return true;
      },
      startRtspDecoder: (/** @type {Camera} */ cam) => {
        portCalls.push('media.startRtspDec:' + cam.getName());
      },
      stopDecoder: async (/** @type {Camera} */ cam) => {
        portCalls.push('media.stopDec:' + cam.getName());
      },
      pushFrameToEncoder: (/** @type {Camera} */ cam) => {
        portCalls.push('media.push:' + cam.getName());
      },
    });

    orchestrator.initOrchestrator(cams, bySerial, () => false, {media: fakeMedia, frigate: fakeFrigate});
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
      streamControl: {
        startLiveStream: async () => ({ok: true}),
        stopLiveStream: async () => ({ok: true}),
        prepareP2pRetry: async () => {},
      },
    });

    try {
      const frameBuf = Buffer.alloc(FRAME, 0x33);

      // 1. Hold-extension poll + Frigate event renewal via fakeFrigate.
      holdCam.applyMotionTrigger(t0, {reason: 'person detected', ms: 20_000, initiator: 'eufy-event', evPriority: 200});
      holdCam.beginSession('p2p', t0, true);
      holdCam.getSession().setGotVideo(true);
      holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 500, lastSeenHm: '03:00'});
      holdCam.tryUpgradeOrQueueFrigateEvent('person', 'Alice', t0);
      holdCam.getEventFiling().beginSnapshotWait();
      holdCam.getEventFiling().complete(t0 + 1_000, 20);

      // 2. Early-sleep poll via fakeFrigate.
      sleepCam.beginSession('p2p', t0, true);
      sleepCam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 60_000});
      sleepCam.markP2pVideoPacketReceived(t0 + 1_000);
      sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 1_000, lastSeenHm: '03:01'});
      sleepCam
        .getSession()
        .getHold()
        .recordMotionCleared(t0 + 10_000);

      // 3. RTSP stalled-decoder retry + P2P stall retry via fakeMedia.stopDecoder.
      rtspCam.beginSession('rtsp', t0, true);
      rtspCam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 60_000);
      t.mock.method(rtspCam.getSession(), 'evaluateRtspHealth', () => ({
        action: 'retry',
        killStalledDec: true,
        logMsg: 'stalled rtsp decoder',
      }));
      p2pCam.beginSession('p2p', t0, true);
      p2pCam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 60_000);
      t.mock.method(p2pCam, 'evaluateP2pHealth', () => ({
        action: 'retry',
        logMsg: 'stalled p2p decoder',
      }));

      // 4. Direct-RTSP sustained link offline via fakeMedia.renderCameraCards + fakeMedia.stopEncoder.
      directCam.recordRtspDirectProbeFailure('Connection refused', t0 - 45_000);

      const tick1 = t0 + 17_000;
      t.mock.timers.setTime(tick1);
      holdCam.recordDecodedFrame(frameBuf, frameBuf, {now: tick1, lastSeenHm: '03:00'});
      sleepCam.recordDecodedFrame(frameBuf, frameBuf, {now: tick1, lastSeenHm: '03:01'});
      runHousekeepingTick(tick1);
      await flushAsync(6);

      assert.equal(portCalls.includes('frigate.maskSync:5:false'), true);
      assert.equal(portCalls.includes('frigate.isIdle:port_hold_cam:true'), true);
      assert.equal(portCalls.includes('frigate.event:port_hold_cam:person detected:Alice'), true);
      assert.equal(holdCam.getMotionUntil(), t0 + 30_000);
      assert.equal(portCalls.includes('frigate.isIdle:port_sleep_cam:true'), true);
      assert.equal(sleepCam.isSessionActive(), false);
      assert.equal(portCalls.includes('media.render:port_direct_cam'), true);
      assert.equal(portCalls.includes('media.stopEnc:port_direct_cam'), true);
      assert.equal(portCalls.includes('media.stopDec:port_rtsp_cam'), true);
      assert.equal(portCalls.includes('media.stopDec:port_p2p_cam'), true);

      // 5. Direct-RTSP video stabilization via fakeMedia.resumeOfflineEncoder.
      stop(holdCam, 'cleanup', {initiator: 'bridge'});
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      stop(p2pCam, 'cleanup', {initiator: 'bridge'});
      directCam.beginRtspDirectProbeSession(tick1 + 1_000);
      directCam.markRtspFrameReceived(tick1 + 1_500);
      directCam.recordDecodedFrame(frameBuf, frameBuf, {now: tick1 + 11_600, lastSeenHm: '03:02'});
      t.mock.timers.setTime(tick1 + 12_000);
      runHousekeepingTick(tick1 + 12_000);
      assert.equal(portCalls.includes('media.resumeEnc:port_direct_cam:direct RTSP stream stabilized'), true);

      assert.equal(realIdleSpy.mock.callCount(), 0);
      assert.equal(realEventSpy.mock.callCount(), 0);
      assert.equal(realMaskSyncSpy.mock.callCount(), 0);
      assert.equal(realRenderSpy.mock.callCount(), 0);
      assert.equal(realResumeEncSpy.mock.callCount(), 0);
      assert.equal(realStopEncSpy.mock.callCount(), 0);
      assert.equal(realStartRtspDecSpy.mock.callCount(), 0);
      assert.equal(realStopDecSpy.mock.callCount(), 0);
    } finally {
      for (const c of cams) {
        stop(c, 'cleanup', {initiator: 'bridge'});
      }
    }
  });

  it('replays deferred Wake-on-PTZ commands on active live sessions during runHousekeepingTick', () => {
    const cam = new Camera({
      serial: 'SN0000002201',
      name: 'hk_ptz_cam',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    /** @type {string[]} */
    const readyCalls = [];
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestratorContext.registerPtzLifecycleHooks({
      onLiveReady: (c) => {
        readyCalls.push(c.getName());
      },
    });

    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);
    cam.getSession().getHold().extendViewUntil(10_000);
    cam.getPtz().setDeferredCommand({kind: 'move', direction: 'left', at: 1000});

    runHousekeepingTick(2000);
    assert.deepEqual(readyCalls, ['hk_ptz_cam']);
    stop(cam, 'cleanup', {initiator: 'bridge'});
  });

  it('Verify: logs one-time WARN and keeps camera streaming when track_stuck_spotlight lacks spotlight control', () => {
    const cam = new Camera({
      serial: 'SN0000003101',
      name: 'hk_no_light_cap',
      mode: 'p2p',
      track_stuck_spotlight: true,
    });
    const t0 = 500_000;
    cam.applyTelemetryProperties({state: 1, battery: 90, light: true}, false, t0);
    const noSpotlightPlatform = Object.assign(Object.create(defaultEufyWsPlatform), {
      isReady: () => true,
      setSpotlightEnabled: undefined,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: /** @type {any} */ (noSpotlightPlatform),
    });
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      runHousekeepingTick(t0 + 131_000);
      runHousekeepingTick(t0 + 132_000);
    } finally {
      log.warn = origWarn;
    }
    assert.equal(
      warns.filter((m) => m.includes('track_stuck_spotlight') && m.includes('supportsSpotlightControl')).length,
      1
    );
    assert.equal(cam.hasServiceDisruption(), false);
  });

  it('uses extended 45s download no-video timeout under eufy-sdk while keeping 10s under eufy-ws', (t) => {
    t.mock.timers.enable({apis: ['Date']});
    const {withModuleStubs} = require('../../helpers/fresh-modules');
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const housekeepingPath = require.resolve('../../../src/session/housekeeping');

    const dlCam = new Camera({serial: 'SN0000003110', name: 'hk_sdk_dl', mode: 'backfill'});
    const t0 = 600_000;
    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const errors = [];
    const origWarn = log.warn;
    const origError = log.error;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    log.error = (_scope, ...args) => errors.push(args.join(' '));

    try {
      withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
          },
        },
        () => {
          const freshHousekeeping = require('../../../src/session/housekeeping');
          orchestrator.initOrchestrator([dlCam], new Map([[dlCam.getSerial(), dlCam]]), () => false, {
            ...buildRealSessionPorts(),
          });
          dlCam.beginBackfillDownload(
            {
              storagePath: '/zx/sdk_dl.zxvideo',
              cipherId: 1,
              clipMs: t0,
              event: 'motion detected',
              personName: '',
              reason: 'hk-sdk-to',
            },
            t0
          );

          // Buffered MP4 spooling on eufy-sdk must not trip the 10s eufy-ws timeout.
          t.mock.timers.setTime(t0 + 12_000);
          freshHousekeeping.runHousekeepingTick(t0 + 12_000);
          assert.equal(dlCam.isSessionActive(), true);

          t.mock.timers.setTime(t0 + 44_000);
          freshHousekeeping.runHousekeepingTick(t0 + 44_000);
          assert.equal(dlCam.isSessionActive(), true);

          // After 45s with no decoded Video Frame 0, housekeeping aborts cleanly.
          t.mock.timers.setTime(t0 + 45_500);
          freshHousekeeping.runHousekeepingTick(t0 + 45_500);
          assert.equal(dlCam.isSessionActive(), false);
        },
        {unload: [housekeepingPath]}
      );
    } finally {
      log.warn = origWarn;
      log.error = origError;
    }

    assert.equal(
      warns.some((m) => m.includes('post-event clip download timed out with no video after 45s')),
      true
    );
    assert.equal(
      errors.some((m) => m.includes('error/download-timeout')),
      true
    );
  });
});
