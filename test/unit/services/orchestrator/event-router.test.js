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
});
