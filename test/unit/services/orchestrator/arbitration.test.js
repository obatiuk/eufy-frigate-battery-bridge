// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for per-station P2P livestream slot arbitration, hold expiry, and RTSP wake activation
 * (src/services/orchestrator/arbitration.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../../helpers/test-env');
const {flushAsync} = require('../../../helpers/async');
const {Camera} = require('../../../../src/domain/camera');
const {StreamSession} = require('../../../../src/domain/camera/stream-session');
const {stations} = require('../../../../src/domain/station');
const {configureEufyClientHooks, connectWs, stopWsClient} = require('../../../../src/services/eufy/ws-transport');
const {arbitrate} = require('../../../../src/services/orchestrator/arbitration');
const {onEvent, handleRtspStreamDropped} = require('../../../../src/services/orchestrator/event-router');
const {stop} = require('../../../../src/services/orchestrator/wake');
const orchestrator = require('../../../../src/services/stream-orchestrator');

describe('Per-Station P2P & RTSP Arbitration (src/services/orchestrator/arbitration.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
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
      orchestrator.initOrchestrator(cams, bySerial, () => shuttingDown);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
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
      activeCam.getSession().setMotionUntil(t0 + 10_000);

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
      activeCam.getSession().setMotionUntil(t0 + 40_000);
      activeCam.getSession().setLastMotionAt(t0 + 20_000);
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
});
