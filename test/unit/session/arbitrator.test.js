// Verify: Per-station P2P livestream slot arbitration, hold expiry, and RTSP wake activation
// in src/session/arbitrator.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for per-station P2P livestream slot arbitration, hold expiry, and RTSP wake activation
 * (src/session/arbitrator.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {flushAsync} = require('../../helpers/async');
const {Camera} = require('../../../src/domain/camera');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {stations} = require('../../../src/domain/station');
const {defaultEufyWsPlatform} = require('../../../src/adapters/eufy/eufy-ws');
const {configureEufyClientHooks, connectWs, stopWsClient} = require('../../../src/adapters/eufy/eufy-ws/ws-transport');
const {arbitrate} = require('../../../src/session/arbitrator');
const {handleRtspStreamDropped} = require('../../../src/session/livestream-events');
const {onEvent} = require('../../../src/session/event-router');
const {stop} = require('../../../src/session/wake');
const orchestrator = require('../../../src/session');

describe('Per-Station P2P & RTSP Arbitration (src/session/arbitrator.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it(
    'routes event-router.js and arbitration.js session checks via Camera.getSession() and prunes ' +
      'retired forwarders',
    (t) => {
      // Verify: event-router.js and arbitration.js reach StreamSession directly via Camera.getSession() and prune
      // retired single-caller Camera session forwarders.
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
        orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());

        rtspCam.beginSession('rtsp', t0, false);
        rtspCam
          .getSession()
          .getHold()
          .setMotionUntil(t0 + 30_000);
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
        p2pCam
          .getSession()
          .getHold()
          .setMotionUntil(t0 + 20_000);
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
    }
  );

  it('skips expired holds during extend checks, ignores shutdown ticks, and clears blocked viewers', async () => {
    // Verify: arbitrate exits early when shutting down, preserves sessions with isExtendCheckInFlight(), and clears
    // blocked viewer queues when a higher-priority P2P event already holds the station slot.
    const t0 = 1_820_000_000_000;
    const stationSn = 'T8030P0000000910';
    const activeCam = new Camera({
      serial: 'SN0000000911',
      name: 'active_p2p_cam',
      mode: 'p2p',
      station_serial: stationSn,
      startup_snapshot: false,
    });
    const viewerCam = new Camera({
      serial: 'SN0000000912',
      name: 'blocked_viewer_cam',
      mode: 'p2p',
      station_serial: stationSn,
      view_has_priority: false,
      startup_snapshot: false,
    });
    const cams = [activeCam, viewerCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    class ArbWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        ArbWs.last = this;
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
    /** @type {ArbWs|null} */
    ArbWs.last = null;

    let shuttingDown = true;
    try {
      orchestrator.initOrchestrator(cams, bySerial, () => shuttingDown, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ArbWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const arbWs = /** @type {ArbWs|null} */ (ArbWs.last);
      assert.ok(arbWs);
      arbWs.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      activeCam.beginSession('p2p', t0, true);
      activeCam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 10_000);

      // 1. Shutting down skips expiry.
      arbitrate(t0 + 20_000);
      assert.equal(activeCam.isSessionActive(), true);

      // 2. Extend check in flight preserves expired hold.
      shuttingDown = false;
      activeCam.setExtendCheckInFlight(true);
      arbitrate(t0 + 20_000);
      assert.equal(activeCam.isSessionActive(), true);
      activeCam.setExtendCheckInFlight(false);

      // 3. Unexpired motion session blocks lower-priority viewer request and clears its viewer queue.
      activeCam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 40_000);
      activeCam
        .getSession()
        .getHold()
        .recordMotionTrigger(t0 + 20_000);
      activeCam.getSession().setGotVideo(true);
      viewerCam.registerNewViewer('v-blocked', t0 + 21_000);
      viewerCam.setViewerWakingStatus('v-blocked', true);
      orchestrator.trigger(viewerCam, {reason: 'live view opened', ms: 15_000, kind: 'view', initiator: 'viewer'});
      assert.equal(viewerCam.hasWakingViewer(), false);
      assert.equal(activeCam.isSessionActive(), true);
    } finally {
      activeCam.setExtendCheckInFlight(false);
      stop(activeCam, 'cleanup', {initiator: 'bridge'});
      stop(viewerCam, 'cleanup', {initiator: 'bridge'});
      stopWsClient();
    }
  });

  it('activates RTSP in parallel, arbitrates backfill/P2P preemption, clears losers, and expires RTSP', async (t) => {
    // Verify: arbitrate() activates RTSP cameras in parallel without taking the P2P slot, protects active backfill
    // from view-only wakes while letting motion preempt it, preempts lower-priority P2P sessions, clears viewer
    // queues of non-selected wanting cameras, skips wakes when !isPlatformReady(), and expires RTSP holds.
    const {log} = require('../../../src/infra/logger');
    const t0 = 1_850_000_000_000;
    const stationSn = 'T8030P0000000920';
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    /** @type {string[]} */
    const infos = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infos.push(String(msg));
    });

    const rtspCam = new Camera({
      serial: 'SN0000000921',
      name: 'arb_rtsp_cam',
      mode: 'rtsp',
      station_serial: stationSn,
      hold_secs: 20,
      startup_snapshot: false,
    });
    const bfCam = new Camera({
      serial: 'SN0000000922',
      name: 'arb_bf_cam',
      mode: 'backfill',
      station_serial: stationSn,
      startup_snapshot: false,
    });
    const lowCam = new Camera({
      serial: 'SN0000000923',
      name: 'arb_low_cam',
      mode: 'p2p',
      station_serial: stationSn,
      priority: 1,
      view_has_priority: false,
      startup_snapshot: false,
    });
    const highCam = new Camera({
      serial: 'SN0000000924',
      name: 'arb_high_cam',
      mode: 'p2p',
      station_serial: stationSn,
      priority: 10,
      startup_snapshot: false,
    });
    const loserViewerCam = new Camera({
      serial: 'SN0000000925',
      name: 'arb_loser_viewer',
      mode: 'p2p',
      station_serial: stationSn,
      priority: 1,
      view_has_priority: false,
      startup_snapshot: false,
    });
    const cams = [rtspCam, bfCam, lowCam, highCam, loserViewerCam];
    let platformReady = false;
    let rtspStarts = 0;
    let p2pStarts = 0;
    /** @type {string[]} */
    const startedP2pNames = [];
    /** @type {string[]} */
    const portCalls = [];
    const realPorts = buildRealSessionPorts();
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      pushFrameToEncoder: (/** @type {Camera} */ cam) => {
        portCalls.push('push:' + cam.getName());
      },
      renderCameraCards: (/** @type {Camera} */ cam) => {
        portCalls.push('render:' + cam.getName());
      },
      stopDecoder: (/** @type {Camera} */ cam) => {
        portCalls.push('stopDec:' + cam.getName());
        return Promise.resolve();
      },
    });
    const fakeFrigate = Object.freeze({
      ...realPorts.frigate,
      frigateEvent: (/** @type {Camera} */ cam, /** @type {string} */ label, /** @type {string} */ person = '') => {
        portCalls.push('frigate:' + cam.getName() + ':' + label + ':' + person);
      },
    });

    orchestrator.initOrchestrator(cams, new Map(cams.map((c) => [c.getSerial(), c])), () => false, {
      media: fakeMedia,
      frigate: fakeFrigate,
    });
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
        startLiveStream: async (cam) => {
          p2pStarts += 1;
          startedP2pNames.push(cam.getName());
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

    // 1. !isPlatformReady() skips P2P wake even when camera wants wake.
    lowCam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
    arbitrate(t0);
    await flushAsync(4);
    assert.equal(lowCam.isSessionActive(), false);
    assert.equal(p2pStarts, 0);

    // 2. Active backfill is protected from view-only wake, then preempted by motion wake.
    platformReady = true;
    lowCam.endSession(t0, {hadVideo: false, closedMode: 'p2p'});
    lowCam.getSession().getHold().setMotionUntil(0);
    bfCam.beginBackfillDownload(
      {
        storagePath: '/zx/arb_bf.zxvideo',
        cipherId: 1,
        clipMs: t0 - 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'arb-bf',
      },
      t0
    );
    loserViewerCam.registerNewViewer('v-bf-block', t0 + 100);
    loserViewerCam.setViewerWakingStatus('v-bf-block', true);
    loserViewerCam
      .getSession()
      .getHold()
      .setViewUntil(t0 + 20_000);
    arbitrate(t0 + 200);
    assert.equal(bfCam.isSessionActive(), true);
    assert.equal(bfCam.getActiveMode(), 'download');
    assert.equal(loserViewerCam.isSessionActive(), false);

    // Parallel RTSP activation while backfill holds P2P slot.
    rtspCam.applyMotionTrigger(t0 + 300, {
      reason: 'motion detected',
      ms: 20_000,
      initiator: 'eufy-event',
      evPriority: 10,
    });
    arbitrate(t0 + 300);
    await flushAsync(4);
    assert.equal(rtspCam.isSessionActive(), true);
    assert.equal(rtspCam.getActiveMode(), 'rtsp');
    assert.equal(rtspStarts, 1);
    rtspCam.getSession().setGotVideo(true);

    // Motion wake on lowCam preempts backfill download and clears non-selected viewer queue on loserViewerCam.
    lowCam.applyMotionTrigger(t0 + 500, {
      reason: 'motion detected',
      ms: 30_000,
      initiator: 'eufy-event',
      evPriority: 10,
    });
    arbitrate(t0 + 500);
    await flushAsync(4);
    t.mock.timers.tick(250);
    await flushAsync(6);
    assert.equal(bfCam.isSessionActive(), false);
    assert.equal(lowCam.isSessionActive(), true);
    assert.equal(lowCam.getActiveMode(), 'p2p');
    assert.equal(loserViewerCam.hasWakingViewer(), false);
    assert.equal(startedP2pNames.includes('arb_low_cam'), true);
    assert.equal(
      infos.some((m) => m.includes('bridge-arbitrator/live-over-download')),
      true
    );

    // 3. Higher-priority P2P camera preempts active lower-priority P2P camera on the same station.
    highCam.applyMotionTrigger(t0 + 1000, {
      reason: 'person detected',
      ms: 30_000,
      initiator: 'eufy-event',
      evPriority: 200,
    });
    arbitrate(t0 + 1000);
    await flushAsync(4);
    assert.equal(lowCam.isSessionActive(), false);
    assert.equal(highCam.isSessionActive(), true);
    assert.equal(
      infos.some((m) => m.includes('preempted by arb_high_cam')),
      true
    );

    // 4. RTSP expiry stops expired RTSP session (skipped while extendCheckInFlight is true).
    rtspCam.setExtendCheckInFlight(true);
    t.mock.timers.setTime(t0 + 25_000);
    arbitrate(t0 + 25_000);
    assert.equal(rtspCam.isSessionActive(), true);

    rtspCam.setExtendCheckInFlight(false);
    arbitrate(t0 + 25_000);
    assert.equal(rtspCam.isSessionActive(), false);
    assert.equal(
      infos.some((m) => m.includes('RTSP hold/view timer expired')),
      true
    );
    assert.equal(portCalls.includes('push:arb_rtsp_cam'), true);
    assert.equal(portCalls.includes('push:arb_low_cam'), true);
    assert.equal(portCalls.includes('frigate:arb_low_cam:motion detected:'), true);
    assert.equal(portCalls.includes('push:arb_high_cam'), true);
    assert.equal(portCalls.includes('frigate:arb_high_cam:person detected:'), true);
    assert.equal(
      portCalls.indexOf('push:arb_high_cam') < portCalls.indexOf('frigate:arb_high_cam:person detected:'),
      true
    );

    stop(highCam, 'cleanup', {initiator: 'bridge'});
    bfCam.clearPendingBackfill();
  });
});
