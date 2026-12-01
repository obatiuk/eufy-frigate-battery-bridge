// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the frozen Eufy device/station event dispatch table and RTSP drop handling
 * (src/services/orchestrator/event-router.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {stations} = require('../../../../src/domain/station');
const {
  onEvent,
  handleRtspStreamDropped,
  DEVICE_EVENT_HANDLERS,
} = require('../../../../src/services/orchestrator/event-router');
const orchestrator = require('../../../../src/services/stream-orchestrator');

describe('Eufy Device & Station Event Router (src/services/orchestrator/event-router.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
    stations.resetRecovery();
    stations.resetOrchestration();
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

  it('ignores unhandled event sources and inactive RTSP drop notifications safely', () => {
    // Verify: onEvent ignores driver/unknown event sources and handleRtspStreamDropped is a no-op when IDLE.
    const cam = new Camera({serial: 'SN0000000931', name: 'idle_rtsp_drop_cam', mode: 'rtsp', startup_snapshot: false});
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false);

    onEvent({source: 'driver', event: 'connected'});
    onEvent({source: 'station', event: 'connected', serialNumber: 'T8030P0000000930'});
    assert.equal(stations.get('T8030P0000000930').disconnected, false);

    handleRtspStreamDropped(cam, 1, 'eof while idle');
    assert.equal(cam.isSessionActive(), false);
  });

  it('calls cam.shouldExtendFrigateEvent(now) without hardcoded LIVE_FPS on retrigger and RTSP drop', (t) => {
    // Verify: handleStreamStartedOrRetriggered and handleRtspStreamDropped delegate Frigate event extension checks
    // to cam.shouldExtendFrigateEvent(now) without passing a hardcoded LIVE_FPS override.
    const t0 = Date.now() - 10_000;
    const p2pCam = new Camera({
      serial: 'SN0000000932',
      name: 'retrigger_p2p_cam',
      mode: 'p2p',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000933',
      name: 'drop_rtsp_cam',
      mode: 'rtsp',
      use_rtsp: true,
      startup_snapshot: false,
    });
    const cams = [p2pCam, rtspCam];
    orchestrator.initOrchestrator(cams, new Map(cams.map((c) => [c.getSerial(), c])), () => false);

    p2pCam.beginSession('p2p', t0, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam.getSession().setMotionUntil(Date.now() + 20_000);
    const p2pExtendSpy = t.mock.method(p2pCam, 'shouldExtendFrigateEvent');

    rtspCam.applyTelemetryProperties({rtspStream: true, rtspStreamUrl: 'rtsp://192.0.2.20/live0'}, false, t0);
    rtspCam.beginSession('rtsp', t0, false);
    rtspCam.getSession().setGotVideo(true);
    rtspCam.getSession().setMotionUntil(Date.now() + 25_000);
    rtspCam.confirmFrigateObjectDetected(Date.now());
    const rtspExtendSpy = t.mock.method(rtspCam, 'shouldExtendFrigateEvent');

    try {
      onEvent({source: 'device', event: 'livestream started', serialNumber: p2pCam.getSerial()});
      assert.equal(p2pExtendSpy.mock.callCount(), 1);
      assert.equal(p2pExtendSpy.mock.calls[0].arguments.length, 1);

      handleRtspStreamDropped(rtspCam, 1, 'connection reset');
      assert.equal(rtspExtendSpy.mock.callCount(), 1);
      assert.equal(rtspExtendSpy.mock.calls[0].arguments.length, 1);
    } finally {
      orchestrator.stop(p2pCam, 'cleanup', {initiator: 'bridge'});
      orchestrator.stop(rtspCam, 'cleanup', {initiator: 'bridge'});
    }
  });
});
