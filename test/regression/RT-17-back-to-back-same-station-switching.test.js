/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-17: Back-to-Back Same-Station P2P Switching Lost ~2.5s Recording Window
 * (docs/regression/RT-17-back-to-back-same-station-switching.md).
 */
'use strict';

const {beforeEach, afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {createOfflineRecoveryHarness} = require('./helpers/offline-recovery');
const {Camera} = require('../../src/domain/camera');
const {defaultEufyWsPlatform, configureEufyClientHooks} = require('../../src/adapters/eufy/eufy-ws');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {configureOrchestratorPorts, initOrchestrator, wakeCameraExternal, stop, trigger} = require('../../src/session');

installDefaultFetchStub();

beforeEach(() => {
  configureFrigateClientHooks({
    onPushFrame: () => {},
    onEventPending: () => {},
    onEventCreated: () => {},
  });
});

afterEach(() => {
  resetFrigateClientHooks();
});

describe('RT-17: Back-to-Back Same-Station P2P Switching Lost ~2.5s Recording Window', () => {
  it(
    'RT-17: Back-to-back same-station P2P switching: after camera A stops, waiting camera B starts ' +
      'immediately without 2500ms pacing delay',
    async () => {
      // Regression: back-to-back switching skips pacing only right after a P2P/download slot
      // stops, never leaking across RTSP wakes or preemptions
      const harness = await createOfflineRecoveryHarness();
      const {WakeRequest} = require('../../src/domain/camera');
      const camA = new Camera({
        serial: 'T8161T7000000001',
        name: 'gate_camera',
        mode: 'p2p',
        priority: 10,
        station_serial: 'T8030P3333333333',
      });
      const camB = new Camera({
        serial: 'T8161T7000000002',
        name: 'driveway_camera',
        mode: 'p2p',
        priority: 100,
        station_serial: 'T8030P3333333333',
      });
      const camC = new Camera({
        serial: 'T8161T7000000003',
        name: 'yard_camera',
        mode: 'p2p',
        priority: 5,
        station_serial: 'T8030P3333333333',
      });
      const rtspCam = new Camera({
        serial: 'T8161T7000000004',
        name: 'porch_rtsp',
        mode: 'rtsp',
        station_serial: 'T8030P3333333333',
      });
      rtspCam.updateDiscoveredRtspConfig('T8030P3333333333', 'rtsp://127.0.0.1:1/live0');
      initOrchestrator(
        [camA, camB, camC, rtspCam],
        new Map([
          [camA.getSerial(), camA],
          [camB.getSerial(), camB],
          [camC.getSerial(), camC],
          [rtspCam.getSerial(), rtspCam],
        ]),
        () => false,
        buildRealSessionPorts()
      );
      configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      const reqA = WakeRequest.motion('gate motion', 30000).withInitiator('api-wake').withCreateEvent(true).build();
      const reqB = WakeRequest.motion('driveway motion', 30000).withInitiator('api-wake').withCreateEvent(true).build();
      const reqC = WakeRequest.motion('yard motion', 30000).withInitiator('api-wake').withCreateEvent(true).build();
      try {
        // 1. Start camera A's session (this sets stationNextWakeAt with pacing)
        const resA = wakeCameraExternal(camA, reqA);
        assert.equal(resA.status, 'waking', 'First camera on station should start immediately');
        assert.equal(resA.delay_ms, 0);
        assert.equal(camA.isSessionActive(), true);

        // 2. Stop camera A (releases the station P2P slot)
        stop(camA, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
        camA.clearP2pStopInFlight();

        // 3. Trigger camera B immediately after camera A stops
        // With the fix, camera B should start immediately (delay_ms = 0) because the slot was just released
        const resB = wakeCameraExternal(camB, reqB);
        assert.equal(
          resB.status,
          'waking',
          'Camera B should start immediately after camera A stops (back-to-back same-station switching)'
        );
        assert.equal(resB.delay_ms, 0, 'Back-to-back same-station wake after slot release must have zero pacing delay');
        assert.equal(camB.isSessionActive(), true, 'Camera B session should be active');

        // 4. Stale release check: stop camera B while idle (no waiting camera), then wake RTSP camera on same station;
        //    a subsequent /api/wake on camera C must still be paced behind the fresh RTSP start command.
        stop(camB, 'idle stop', {preemptedByViewer: false, initiator: 'bridge-test'});
        camB.clearP2pStopInFlight();
        trigger(rtspCam, {
          reason: 'porch motion',
          ms: 30000,
          kind: 'motion',
          initiator: 'eufy-event',
          evPriority: 100,
        });
        assert.equal(rtspCam.getSession().isActiveRtsp(), true);
        const resAfterRtsp = wakeCameraExternal(camC, reqC);
        assert.equal(
          resAfterRtsp.status,
          'scheduled',
          'Previous P2P stop must not leak past a newer RTSP wake on the same station'
        );
        assert.ok(resAfterRtsp.delay_ms > 0);
        camC.clearApiWakeTimer();
        stop(rtspCam, 'rtsp stop', {preemptedByViewer: false, initiator: 'bridge-test'});

        // 5. Preemption check: camera A has been streaming past its initial pacing window, then
        //    higher-priority camera B preempts A; an immediate /api/wake on camera C must be paced
        //    behind B's fresh start command.
        initOrchestrator(
          [camA, camB, camC, rtspCam],
          new Map([
            [camA.getSerial(), camA],
            [camB.getSerial(), camB],
            [camC.getSerial(), camC],
            [rtspCam.getSerial(), rtspCam],
          ]),
          () => false,
          buildRealSessionPorts()
        );
        configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
        camA.beginSession('p2p', Date.now() - 10000, true);
        camA
          .getSession()
          .getHold()
          .setMotionUntil(Date.now() + 20000);
        trigger(camB, {
          reason: 'driveway person',
          ms: 30000,
          kind: 'motion',
          initiator: 'eufy-event',
          evPriority: 200,
        });
        assert.equal(camB.isSessionActive(), true, 'Higher-priority camera B should preempt camera A');
        const resAfterPreempt = wakeCameraExternal(camC, reqC);
        assert.equal(
          resAfterPreempt.status,
          'scheduled',
          'Preempting P2P start must still pace a subsequent /api/wake on the same station'
        );
        assert.ok(resAfterPreempt.delay_ms > 0);
      } finally {
        camC.clearApiWakeTimer();
        for (const c of [camA, camB, camC, rtspCam]) {
          const timer = c.getEventFiling().getTimer();
          if (timer) {
            clearTimeout(timer);
            c.getEventFiling().setTimer(null);
          }
        }
        stop(camA, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        stop(camB, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        stop(camC, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        stop(rtspCam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        configureEufyClientHooks({onDeviceOnlineResume: () => {}});
        harness.dispose();
      }
    }
  );
});
