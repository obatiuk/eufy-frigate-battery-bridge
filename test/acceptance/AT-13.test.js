// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-13`: Per-Station `P2P` Priority Preemption, Preempted Event Backfill & Instant
 * Back-to-Back Switching (docs/acceptance/AT-13.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-13.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera, WakeRequest} = require('../../src/domain/camera');
const {stop} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-13 (docs/acceptance/AT-13.md)', () => {
  it(
    'AT-13: Enforces per-station P2P priority preemption, backfills preempted event streams even if >= 20% ' +
      'of hold was streamed live, and switches back-to-back same-station P2P sessions without pacing delay',
    async (t) => {
      const initSnap = {frame: Buffer.alloc(1382400, 0x22), lastSeen: '12:00'};
      const lowCam = new Camera(
        {
          serial: 'T8214T0000000017',
          name: 'side_gate',
          mode: 'p2p',
          priority: 50,
          hold_secs: 60,
          station_serial: 'T8030P0000000001',
        },
        initSnap
      );
      const equalCam = new Camera(
        {
          serial: 'T8214T0000000018',
          name: 'back_gate',
          mode: 'p2p',
          priority: 50,
          hold_secs: 60,
          station_serial: 'T8030P0000000001',
        },
        initSnap
      );
      const highDoorbell = new Camera(
        {
          serial: 'T8214T0000000019',
          name: 'front_doorbell',
          mode: 'p2p',
          priority: 100,
          hold_secs: 60,
          station_serial: 'T8030P0000000001',
        },
        initSnap
      );
      const viewerCandidate = new Camera(
        {
          serial: 'T8214T0000000099',
          name: 'viewer_only_cam',
          mode: 'p2p',
          station_serial: 'T8030P0000000001',
        },
        initSnap
      );
      const siblingBfCam = new Camera(
        {
          serial: 'T8214T0000000098',
          name: 'sibling_backfill_cam',
          mode: 'backfill',
          station_serial: 'T8030P0000000001',
        },
        initSnap
      );
      const switchCamA = new Camera(
        {
          serial: 'T8214T0000000117',
          name: 'switch_gate',
          mode: 'p2p',
          priority: 10,
          station_serial: 'T8030P0000000099',
        },
        initSnap
      );
      const switchCamB = new Camera(
        {
          serial: 'T8214T0000000118',
          name: 'switch_drive',
          mode: 'p2p',
          priority: 100,
          station_serial: 'T8030P0000000099',
        },
        initSnap
      );
      const switchCamC = new Camera(
        {
          serial: 'T8214T0000000119',
          name: 'switch_yard',
          mode: 'p2p',
          priority: 5,
          station_serial: 'T8030P0000000099',
        },
        initSnap
      );

      const driver = await createScenarioDriver(
        t,
        [lowCam, equalCam, highDoorbell, viewerCandidate, siblingBfCam, switchCamA, switchCamB, switchCamC],
        {now: 500_000}
      );

      // Isolate equalCam, highDoorbell (for pre-preemption query check), and viewerCandidate on separate stations
      // while arranging active holds, keeping lowCam and siblingBfCam on T8030P0000000001.
      await driver.givenDeviceProperties(equalCam, {stationSerialNumber: {value: 'T8030P0000000002'}, state: 1}, false);
      await driver.givenDeviceProperties(
        highDoorbell,
        {stationSerialNumber: {value: 'T8030P0000000003'}, state: 1},
        false
      );
      await driver.givenDeviceProperties(
        viewerCandidate,
        {stationSerialNumber: {value: 'T8030P0000000004'}, state: 1},
        false
      );
      driver.clearCaptures();

      const t0 = driver.now();
      // 1. lowCam triggers on person (50 + 200 = 250) and streams live for 20s (>= 20% of 60s = 12s),
      //    which cancels its safety-net pendingBackfill during normal streaming
      driver.emitDeviceEvent(lowCam, 'person detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(lowCam, 'livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(lowCam, 0x40);
      await driver.advance(19000);
      driver.pushDecodedFrame(lowCam, 0x41);
      assert.equal(
        lowCam.hasPendingBackfill(),
        false,
        'Safety-net BackfillJob is cleared once >= 20% (12s) of live video is decoded'
      );
      assert.equal(driver.getBackfillStatus(lowCam).label, null);

      // 2. Equal-priority newer event (50 + 200 = 250) preempts when preempt_event_streams=true
      await driver.advance(1000);
      driver.emitDeviceEvent(equalCam, 'person detected', {state: true});
      await driver.flush();
      assert.equal(equalCam.canPreempt(lowCam, t0 + 21000, {stallPreemptMs: 8000, preemptEnabled: true}), true);
      assert.equal(equalCam.canPreempt(lowCam, t0 + 21000, {stallPreemptMs: 8000, preemptEnabled: false}), false);

      // 3. Higher-priority doorbell ring (100 + 1000 = 1100) preempts lowCam at t0 + 22s while lowCam's event
      //    is still active:
      //    lowCam MUST re-queue its BackfillJob on preemption even though it already streamed 20s (>= 20%)!
      await driver.advance(1000);
      driver.emitDeviceEvent(highDoorbell, 'rings', {state: true});
      await driver.flush();
      assert.equal(highDoorbell.canPreempt(lowCam, t0 + 22000, {stallPreemptMs: 8000, preemptEnabled: false}), true);
      const preemptInitiator = highDoorbell.resolvePreemptInitiator(lowCam, t0 + 22000);
      assert.equal(preemptInitiator, 'bridge-arbitrator/higher-priority-event');

      stop(lowCam, 'preempted by higher-priority camera front_doorbell', {
        preemptedByViewer: false,
        initiator: preemptInitiator,
      });
      assert.equal(
        lowCam.hasPendingBackfill(),
        true,
        'AT-13: Preempted event-driven P2P stream must retain/re-queue BackfillJob even after streaming >= 20% live'
      );
      assert.equal(driver.getBackfillStatus(lowCam).label, 'person detected');

      // 4. Active Backfill download ('download') is protected from viewer-only preemption,
      //    and once downloadFinished=true (draining from RAM), releases the HomeBase P2P slot
      await driver.advance(1000, {stepMs: 250});
      driver.emitDeviceEvent(lowCam, 'person detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000001', 'database query by date', {
        data: [
          {
            device_sn: lowCam.getSerial(),
            storage_path: '/zx/lowcam_clip.zxvideo',
            cipher_id: 1,
            start_time: new Date(t0 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(lowCam.getActiveMode(), 'download');
      assert.equal(
        lowCam.isOccupyingStationP2pChannel(),
        true,
        'AT-13: In-transfer backfill download occupies station P2P channel'
      );

      driver.pushDecodedFrame(lowCam, 0x42);
      driver.pushDecodedFrame(lowCam, 0x43);

      driver.setViewers({
        [viewerCandidate.getName()]: [{id: 'vc-1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
      });
      await driver.pollViewers();
      driver.setViewers({});
      await driver.pollViewers();
      assert.equal(
        lowCam.isUrgentBackfillProtectedFrom(viewerCandidate, driver.now()),
        true,
        'AT-13: Active backfill download must be protected from viewer-only preemption'
      );
      assert.equal(
        lowCam.isUrgentBackfillProtectedFrom(highDoorbell, driver.now()),
        false,
        'AT-13: Motion/event wake can still preempt an in-transfer backfill download'
      );

      const tSibEvent = driver.now();
      driver.emitDeviceEvent(siblingBfCam, 'person detected', {state: true});
      await driver.advance(1000);
      driver.emitDeviceEvent(siblingBfCam, 'person detected', {state: false});
      await driver.advance(13000);
      const tInTransfer = driver.now();
      assert.equal(
        siblingBfCam.canQueryBackfillNow([lowCam, siblingBfCam], tInTransfer, {
          minEventAgeMs: 4000,
          queryCooldownMs: 12000,
          delayMs: 2000,
        }),
        false,
        'AT-13: Sibling HomeBase backfill query must wait while lowCam is actively transferring over P2P'
      );

      driver.emitDeviceEvent(lowCam, 'download finished');
      assert.equal(lowCam.getStoredSessionState(), 'draining_backfill_tail');
      assert.equal(
        lowCam.isOccupyingStationP2pChannel(),
        false,
        'AT-13: Once HomeBase clip transfer finishes (downloadFinished=true, draining from RAM), station P2P ' +
          'channel is released'
      );
      assert.equal(
        siblingBfCam.canQueryBackfillNow([lowCam, siblingBfCam], tInTransfer + 500, {
          minEventAgeMs: 4000,
          queryCooldownMs: 12000,
          delayMs: 2000,
        }),
        true,
        'AT-13: Sibling camera on same HomeBase can query backfill while lowCam drains buffered frames in RAM'
      );

      await driver.flush();
      driver.emitStationEvent('T8030P0000000001', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000098',
            storage_path: '/zx/sibling_clip.zxvideo',
            cipher_id: 2,
            start_time: new Date(tSibEvent + 500).toISOString(),
          },
        ],
      });
      assert.equal(
        siblingBfCam.canStartBackfillDownloadNow([lowCam, siblingBfCam], tInTransfer + 600, {delayMs: 2000}),
        true,
        'AT-13: Sibling camera on same HomeBase can start backfill download while lowCam drains tail frames in RAM'
      );

      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(siblingBfCam.getActiveMode(), 'download');
      driver.pushDecodedFrame(siblingBfCam, 0x44);
      driver.emitDeviceEvent(siblingBfCam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      stop(lowCam, 'cleanup lowCam tail', {preemptedByViewer: false, initiator: 'bridge-backfill-complete'});
      stop(equalCam, 'cleanup equalCam', {preemptedByViewer: false, initiator: 'bridge-test'});
      stop(highDoorbell, 'cleanup highDoorbell', {preemptedByViewer: false, initiator: 'bridge-test'});
      stop(viewerCandidate, 'cleanup viewerCandidate', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(1000, {stepMs: 250});

      // 5. Verify back-to-back same-station P2P switching starts immediately after a session ends,
      //    while consecutive START commands without an intervening stop remain paced by 2500ms
      const wakeReqA = WakeRequest.motion('gate motion', 30000).withInitiator('api-wake').withCreateEvent(true).build();
      const wakeReqB = WakeRequest.motion('drive motion', 30000)
        .withInitiator('api-wake')
        .withCreateEvent(true)
        .build();
      const wakeReqC = WakeRequest.motion('yard motion', 30000).withInitiator('api-wake').withCreateEvent(true).build();

      const firstWake = driver.wakeCamera(switchCamA, wakeReqA);
      assert.equal(firstWake.status, 'waking');
      assert.equal(firstWake.delay_ms, 0);

      const consecutiveWake = driver.wakeCamera(switchCamC, wakeReqC);
      assert.equal(
        consecutiveWake.status,
        'scheduled',
        'AT-13: Consecutive /api/wake without an intervening session end must be paced by 2500ms'
      );
      assert.ok(consecutiveWake.delay_ms > 0);

      stop(switchCamA, 'session ended', {preemptedByViewer: false, initiator: 'bridge-timer'});
      await driver.advance(500, {stepMs: 100});

      const backToBackWake = driver.wakeCamera(switchCamB, wakeReqB);
      assert.equal(
        backToBackWake.status,
        'waking',
        'AT-13: Waiting/next camera after same-station P2P session end must switch immediately'
      );
      assert.equal(backToBackWake.delay_ms, 0);

      // Preempting start command (after initial pacing window expired) must still pace a subsequent /api/wake
      await driver.advance(3000, {stepMs: 250});
      stop(switchCamB, 'reset', {preemptedByViewer: false, initiator: 'bridge-timer'});
      await driver.advance(4000, {stepMs: 250});

      const tSwitchClip1 = driver.now();
      driver.wakeCamera(switchCamA, {
        durationMs: 30000,
        reason: 'clip1 motion',
        createEvent: true,
        delayMs: 0,
      });
      await driver.advance(10000);
      driver.emitDeviceEvent(switchCamB, 'person detected', {state: true});
      await driver.flush();
      assert.equal(switchCamB.isSessionActive(), true);
      const wakeAfterPreempt = driver.wakeCamera(switchCamC, wakeReqC);
      assert.equal(
        wakeAfterPreempt.status,
        'scheduled',
        'AT-13: Fresh preemption START command must still pace subsequent external /api/wake'
      );
      assert.ok(wakeAfterPreempt.delay_ms > 0);

      // Verify same-camera Eufy triggers during STREAM_MODES.DOWNLOAD never self-preempt Event 1
      driver.emitDeviceEvent(switchCamB, 'livestream started');
      await driver.advance(1000, {stepMs: 250});
      driver.pushDecodedFrame(switchCamB, 0x41);
      await driver.advance(7000, {stepMs: 500});
      driver.pushDecodedFrame(switchCamB, 0x42);
      assert.equal(switchCamB.hasPendingBackfill(), false);
      stop(switchCamB, 'reset before same-cam download check', {preemptedByViewer: false, initiator: 'bridge-timer'});
      await driver.advance(1000, {stepMs: 250, housekeeping: true});
      stop(switchCamC, 'clear queued yard wake', {preemptedByViewer: false, initiator: 'bridge-timer'});
      await driver.advance(20000, {stepMs: 2000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000099', 'database query by date', {
        data: [
          {
            device_sn: switchCamA.getSerial(),
            storage_path: '/zx/camA_ev1.zxvideo',
            cipher_id: 11,
            start_time: new Date(tSwitchClip1 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(switchCamA.getActiveMode(), 'download');

      const tEvent2 = driver.now();
      driver.emitDeviceEvent(switchCamA, 'person detected', {state: true});
      assert.equal(
        switchCamA.getActiveMode(),
        'download',
        'AT-13: Same-camera motion must never self-preempt an active backfill download'
      );
      assert.equal(
        driver.getSessionStatus(switchCamA).reason,
        'backfill: clip1 motion',
        'AT-13: Same-camera motion during backfill download must keep Event 1 reason intact'
      );
      assert.equal(
        switchCamA.hasPendingBackfill(),
        true,
        'AT-13: Same-camera motion during backfill download queues Event 2 BackfillJob behind Event 1'
      );

      driver.pushDecodedFrame(switchCamA, 0x45);
      driver.emitDeviceEvent(switchCamA, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitDeviceEvent(switchCamA, 'person detected', {state: false});
      await driver.playBackfillClip(switchCamA, {
        stationSerial: 'T8030P0000000099',
        triggerAt: tEvent2,
        slug: 'camA_ev2',
      });
      assert.equal(switchCamA.hasPendingBackfill(), false);
    }
  );
});
