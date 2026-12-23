/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the Camera entity: mode derivation, arbitration, FSM transitions, direct RTSP lifecycle,
 * runtime summaries, collaborating accessors, and log scopes (src/domain/camera.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {FRAME} = require('../../../src/infra/config');
const {initLogger} = require('../../../src/infra/logger');
const {BackfillJob} = require('../../../src/domain/backfill-job');
const {Camera, SESSION_STATES, WakeRequest} = require('../../../src/domain/camera');
const {createPrivacyMaskTracker} = require('../../../src/detection');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {WakeAdapters} = require('../../../src/domain/camera/wake-scheduler');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');

afterEach(() => {
  mock.timers.reset();
});

describe('Camera & Telemetry Domain Models', () => {
  it('keeps non-invasive defaults on "rtsp" and "backfill" while syncing opted-in power_mode profiles', () => {
    // Verify: "rtsp" and "backfill" emit zero recording changes under default power_mode="keep" and mirror telemetry,
    // while opted-in "surveillance" and "custom" profiles derive expected Power Manager property updates.
    const rtspCam = new Camera({
      serial: 'T8161T0000000000',
      title: 'Storage Room Camera',
      mode: 'rtsp',
      priority: 50,
    });
    const backfillCam = new Camera({
      serial: 'T8214T2222222222',
      title: 'Front Doorbell',
      mode: 'backfill',
      priority: 100,
    });
    const survCam = new Camera({
      serial: 'T8161T0000000002',
      mode: 'rtsp',
      power_mode: 'surveillance',
    });
    const customCam = new Camera({
      serial: 'T8161T0000000003',
      mode: 'custom',
      power_mode: 'custom',
    });

    assert.equal(rtspCam.getName(), 'T8161T0000000000');
    assert.equal(backfillCam.getName(), 'T8214T2222222222');
    assert.deepEqual(
      rtspCam.getTelemetry().evaluateRecordingModeChanges({
        powerWorkingMode: {value: 0},
        recordingClipLength: {value: 20},
        recordingEndClipMotionStops: {value: true},
        recordingRetriggerInterval: {value: 5},
      }),
      []
    );
    assert.deepEqual(
      backfillCam.getTelemetry().evaluateRecordingModeChanges({
        powerWorkingMode: {value: 2},
        recordingClipLength: {value: 60},
        recordingEndClipMotionStops: {value: false},
        recordingRetriggerInterval: {value: 5},
      }),
      []
    );

    assert.deepEqual(survCam.getTelemetry().evaluateRecordingModeChanges({powerWorkingMode: {value: 0}}), [
      {name: 'powerWorkingMode', currentValue: 0, targetValue: 1},
    ]);
    assert.deepEqual(
      customCam.getTelemetry().evaluateRecordingModeChanges({
        powerWorkingMode: {value: 2},
        recordingClipLength: {value: 60},
        recordingEndClipMotionStops: {value: false},
        recordingRetriggerInterval: {value: 5},
      }),
      [
        {name: 'recordingClipLength', currentValue: 60, targetValue: 30},
        {name: 'recordingEndClipMotionStops', currentValue: false, targetValue: true},
      ]
    );
  });

  it('isolates direct rtsp_url cameras from HomeBase station isOnStation checks', () => {
    // Verify: direct rtsp_url cameras never match isOnStation even with explicit station_serial,
    // while Eufy-managed (P2P and Eufy rtsp) cameras on that station still return true.
    const directRtspCam = new Camera({
      name: 'direct_rtsp_cam',
      rtsp_url: 'rtsp://admin:secret@192.168.1.50:554/live0',
      station_serial: 'T8030P0000000001',
    });
    const p2pCam = new Camera({
      serial: 'T8161T0000000010',
      mode: 'p2p',
      station_serial: 'T8030P0000000001',
    });
    const eufyRtspCam = new Camera({
      serial: 'T8161T0000000011',
      mode: 'rtsp',
      station_serial: 'T8030P0000000001',
    });
    eufyRtspCam.updateDiscoveredRtspConfig('T8030P0000000001', 'rtsp://192.168.1.51/live0');

    // Direct RTSP camera with explicit station_serial must NOT match isOnStation
    assert.equal(directRtspCam.isOnStation('T8030P0000000001'), false);
    assert.equal(directRtspCam.isOnStation(''), false);
    assert.equal(directRtspCam.isOnStation('OTHER_STATION'), false);

    // P2P and Eufy-managed rtsp cameras on the same station MUST match isOnStation
    assert.equal(p2pCam.isOnStation('T8030P0000000001'), true);
    assert.equal(eufyRtspCam.isOnStation('T8030P0000000001'), true);

    // Non-matching station serial returns false for Eufy cameras
    assert.equal(p2pCam.isOnStation('T8030P0000000099'), false);
    assert.equal(eufyRtspCam.isOnStation('T8030P0000000099'), false);
  });

  it('isolates station idle checks so active RTSP cameras never block P2P backfill downloads', () => {
    // Verify: isolates station idle checks so active RTSP cameras never block P2P backfill downloads.
    const rtspCam = new Camera({
      serial: 'T8161T0000000000',
      mode: 'rtsp',
      station_serial: 'T8030T0000000000',
    });
    rtspCam.updateDiscoveredRtspConfig('T8030T0000000000', 'rtsp://192.168.1.50/live0');
    const doorbellCam = new Camera({
      serial: 'T8214T2222222222',
      mode: 'backfill',
      station_serial: 'T8030T0000000000',
    });

    const now = 100000;
    rtspCam.beginSession('rtsp', now - 1000, true);
    rtspCam.endSession(now - 500, {hadVideo: true, closedMode: 'rtsp'});
    rtspCam.beginSession('rtsp', now - 400, true);

    doorbellCam.beginSession('p2p', now - 10500, true);
    doorbellCam.endSession(now - 10000, {hadVideo: true, closedMode: 'p2p'});

    assert.equal(doorbellCam.shouldBackfillOnlyOnEvent(), true);
    assert.equal(rtspCam.shouldBackfillOnlyOnEvent(), false);
    assert.equal(
      doorbellCam.isStationIdleForBackfill([rtspCam, doorbellCam], now, 5000),
      true,
      'RTSP activity on the same HomeBase must not block P2P backfill downloads'
    );

    rtspCam.endSession(now - 300, {hadVideo: false, closedMode: 'rtsp'});
    doorbellCam.beginSession('p2p', now - 2500, true);
    doorbellCam.endSession(now - 2000, {hadVideo: true, closedMode: 'p2p'});
    assert.equal(
      doorbellCam.isStationIdleForBackfill([rtspCam, doorbellCam], now, 5000),
      false,
      'Recent P2P sleep within backfill_delay_secs must hold backfill'
    );
  });

  it('auto-detects RTSP vs P2P in "auto" mode and defaults omitted title to Eufy device name', () => {
    // Verify: auto-detects RTSP vs P2P in "auto" mode and defaults omitted title to Eufy device name.
    const autoRtspCam = new Camera({serial: 'T8161T0000000000', name: 'garage'});
    const autoP2pCam = new Camera({serial: 'T8214T2222222222'});
    const explicitTitleCam = new Camera({
      serial: 'T8161T1111111111',
      name: 'driveway',
      title: 'Front Driveway Custom',
    });

    assert.equal(autoRtspCam.getConfiguredMode(), 'auto');
    assert.equal(autoRtspCam.isRtspCapable(), false, 'Before rtspStreamUrl discovery, "auto" uses P2P');
    assert.equal(autoRtspCam.hasBackfillDownloadsEnabled(), true);
    assert.equal(autoRtspCam.updateDiscoveredRtspConfig('T8030T0000000000', 'rtsp://192.168.1.50/live0'), true);
    assert.equal(autoRtspCam.isRtspCapable(), true, 'Uses HomeBase RTSP once rtspStreamUrl is discovered');

    assert.equal(autoP2pCam.updateDiscoveredRtspConfig('T8030T0000000000', ''), false);
    assert.equal(autoP2pCam.isRtspCapable(), false, 'Falls back to P2P when camera does not expose rtspStreamUrl');
    assert.equal(autoP2pCam.getStationSerial(), 'T8030T0000000000');

    // Omitted title defaults to camera name before telemetry load, then Eufy device name after telemetry load
    assert.equal(autoRtspCam.getDisplayTitle(), 'garage');
    autoRtspCam.applyTelemetryProperties({name: {value: 'Garage S350'}});
    assert.equal(autoRtspCam.getDisplayTitle(), 'Garage S350');

    // Explicit title in config.yaml always takes precedence over Eufy device name
    explicitTitleCam.applyTelemetryProperties({name: {value: 'Eufy App Name'}});
    assert.equal(explicitTitleCam.getDisplayTitle(), 'Front Driveway Custom');
  });

  it('preserves and upgrades pendingBackfill across companion events until 5s of live video is decoded', () => {
    // Verify: preserves and upgrades pendingBackfill across companion events until 5s of live video is decoded.
    const p2pCam = new Camera({
      serial: 'T8140T0000000000',
      mode: 'p2p',
    });

    const t0 = 500000;
    p2pCam.queueEventBackfill(t0, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
    });
    p2pCam.applyMotionTrigger(t0, {
      reason: 'motion detected',
      ms: 60000,
      initiator: 'eufy-event',
      evPriority: 10,
      midStreamGraceMs: 3000,
      minExtendMs: 5000,
      debounceMs: 3000,
    });
    const initialPending = p2pCam.getBackfill().getPendingJob();
    assert.ok(initialPending instanceof BackfillJob);
    assert.equal(initialPending.event, 'motion detected');

    p2pCam.beginSession('p2p', t0, true);
    // Companion person event 4s later before 5s of video is decoded -> must upgrade, NOT cancel pendingBackfill
    p2pCam.queueEventBackfill(t0 + 4000, {
      eventName: 'identity person detected',
      personName: 'Alice',
      reason: 'identity person detected (Alice)',
      evPriority: 300,
      recordingActive: true,
    });
    p2pCam.applyMotionTrigger(t0 + 4000, {
      reason: 'identity person detected (Alice)',
      ms: 60000,
      initiator: 'eufy-event',
      evPriority: 300,
    });
    const upgradedPending = p2pCam.getBackfill().getPendingJob();
    assert.ok(upgradedPending instanceof BackfillJob);
    assert.equal(upgradedPending.event, 'identity person detected');
    assert.equal(upgradedPending.personName, 'Alice');

    // Once >= 20% of hold_secs (12s for a 60s hold) of live video is decoded, subsequent extension
    // clears pendingBackfill (AT-15)
    p2pCam.getSession().setGotVideo(true);
    p2pCam.getSession().setFirstFrameAt(t0 + 1000);
    p2pCam.getSession().setFirstVideoAt(t0 + 1000);
    p2pCam.applyMotionTrigger(t0 + 14000, {
      reason: 'person detected',
      ms: 60000,
      initiator: 'eufy-event',
      evPriority: 200,
    });
    assert.equal(p2pCam.getBackfill().getPendingJob(), null);
  });

  it('honors per-camera trigger_events, backfill_enabled, low_battery_threshold, and low_battery_wake_on_view', () => {
    // Verify: honors per-camera trigger_events, backfill_enabled, low_battery_threshold, and low_battery_wake_on_view
    const doorbellCam = new Camera({
      serial: 'T8214T2222222222',
      mode: 'backfill',
      trigger_events: ['person', 'ring'],
      low_battery_threshold: 35,
      low_battery_wake_on_view: false,
    });
    const standaloneCam = new Camera({
      serial: 'T8134STANDALONE1',
      mode: 'p2p',
      backfill_enabled: false,
      low_battery_threshold: 10,
      critical_battery_threshold: 4,
      low_battery_wake_on_view: true,
    });

    assert.equal(doorbellCam.shouldTriggerOnEvent('rings'), true);
    assert.equal(doorbellCam.shouldTriggerOnEvent('person detected'), true);
    assert.equal(doorbellCam.shouldTriggerOnEvent('motion detected'), false);
    assert.equal(standaloneCam.shouldTriggerOnEvent('motion detected'), true);

    // Per-camera backfill_enabled=false prevents queuing BackfillJob on standalone camera
    standaloneCam.queueEventBackfill(10000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
    });
    assert.equal(standaloneCam.getBackfill().getPendingJob(), null);

    // Per-camera low_battery_threshold=35 triggers low-battery mode at 30% on doorbellCam, while
    // threshold=10 keeps 15% normal on standaloneCam
    doorbellCam.applyTelemetryProperties({battery: 30, chargingStatus: 2});
    standaloneCam.applyTelemetryProperties({battery: 15, chargingStatus: 2});

    assert.equal(doorbellCam.toStatusSummary().telemetry?.low_battery, true);
    assert.equal(doorbellCam.getTelemetry().canWakeOnViewerInLowBattery(), false);
    assert.equal(standaloneCam.toStatusSummary().telemetry?.low_battery, false);
    assert.equal(standaloneCam.getTelemetry().canWakeOnViewerInLowBattery(), true);
    standaloneCam.applyTelemetryProperties({battery: 4, chargingStatus: 2});
    assert.equal(standaloneCam.toStatusSummary().telemetry?.critical_battery, true);
  });

  it(
    'prevents RTSP re-wake loops during post-viewer linger and yields lingering station streams ' + 'on viewer switch',
    () => {
      // Verify: prevents RTSP re-wake loops during post-viewer linger and yields lingering station streams on viewer
      // switch.
      const cam1 = new Camera({
        serial: 'T8161T0000000000',
        station_serial: 'T8030T9999999999',
        mode: 'rtsp',
      });
      cam1.updateDiscoveredRtspConfig('T8030T9999999999', 'rtsp://10.0.0.1/live0');
      const cam2 = new Camera({
        serial: 'T8161T1111111111',
        station_serial: 'T8030T9999999999',
        mode: 'rtsp',
      });
      cam2.updateDiscoveredRtspConfig('T8030T9999999999', 'rtsp://10.0.0.1/live1');
      const doorbell = new Camera({
        serial: 'T8214T2222222222',
        station_serial: 'T8030T9999999999',
        mode: 'backfill',
      });

      const t0 = 1000000;
      cam1.beginSession('rtsp', t0, false);
      cam1
        .getSession()
        .getHold()
        .setViewUntil(t0 + 20000);
      cam1.setViewerWakingStatus('v1', true);

      assert.equal(
        cam1.shouldRewakeRtspOnDrop(t0 + 5000),
        true,
        'Must re-wake RTSP on drop while a waking viewer is still connected'
      );

      cam1.pruneDisconnectedViewers(new Set(), 0);
      assert.equal(cam1.hasWakingViewer(), false);
      assert.equal(
        cam1.shouldRewakeRtspOnDrop(t0 + 15000),
        false,
        'Must NOT re-wake RTSP on drop during post-viewer linger after viewer disconnected'
      );

      cam1
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 60000);
      cam1.queueEventBackfill(t0 + 15000, {eventName: 'motion detected', recordingActive: true});
      cam1.getBackfill().clearPending();
      assert.equal(
        cam1.shouldRewakeRtspOnDrop(t0 + 15000),
        true,
        'Must re-wake RTSP on drop while motion hold is active'
      );

      cam1.recordMotionCleared(t0 + 16000, {eventName: 'motion detected'});
      cam1.getSession().getHold().setMotionUntil(0);
      doorbell.beginSession('p2p', t0, false);
      doorbell
        .getSession()
        .getHold()
        .setViewUntil(t0 + 20000);
      const p2pCam3 = new Camera({
        serial: 'T8214T3333333333',
        station_serial: 'T8030T9999999999',
        mode: 'p2p',
      });
      assert.equal(
        cam1.shouldYieldToNewStationViewer(cam2, t0 + 15000),
        false,
        'RTSP Live View camera on same station must stay open in parallel when user opens another camera (AT-14)'
      );
      assert.equal(
        doorbell.shouldYieldToNewStationViewer(cam2, t0 + 15000),
        false,
        'P2P Live View camera must not stop when user opens an RTSP camera on the same station (AT-14)'
      );
      assert.equal(
        doorbell.shouldYieldToNewStationViewer(p2pCam3, t0 + 15000),
        true,
        'P2P Live View camera on same station must yield when user opens another P2P camera (AT-14)'
      );

      cam1
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 60000);
      assert.equal(
        cam1.shouldYieldToNewStationViewer(cam2, t0 + 15000),
        false,
        'Camera with active motion must never yield to viewer switch'
      );
    }
  );
  it('stamps the active session ID onto frame queue traces on session begin and clears it on session end', () => {
    // Verify: beginSession() correlates FramePipeline LIVE_QUEUE_BUF / BF_FRAME_COMMIT traces with the new session ID
    // for live and backfill sessions, and endSession() resets the correlation ID to 0 for post-session idle frames.
    const cam = new Camera({serial: 'T8214T2222222299', mode: 'backfill'});
    const stampSpy = mock.method(cam.getFrames(), 'setTraceSessionId');
    const t0 = 50_000;

    cam.beginSession('p2p', t0, true);
    const liveId = cam.getSession().getId();
    assert.ok(liveId > 0);
    assert.deepEqual(
      stampSpy.mock.calls.map((c) => c.arguments),
      [[liveId]]
    );

    cam.endSession(t0 + 5_000, {hadVideo: true, closedMode: 'p2p'});
    assert.deepEqual(
      stampSpy.mock.calls.map((c) => c.arguments),
      [[liveId], [0]]
    );

    cam.beginSession('download', t0 + 20_000, true);
    const backfillId = cam.getSession().getId();
    assert.notEqual(backfillId, liveId);
    cam.endSession(t0 + 30_000, {hadVideo: true, closedMode: 'download'});
    assert.deepEqual(
      stampSpy.mock.calls.map((c) => c.arguments),
      [[liveId], [0], [backfillId], [0]]
    );
  });
});

describe('Camera Arbitration, Hold Extension, Early Sleep & Watchdog Health', () => {
  it('compares wanting cameras by priority and preempts lower-priority P2P sessions', () => {
    // Verify: compares wanting cameras by priority and preempts lower-priority P2P sessions.
    const lowCam = new Camera({serial: 'T8161T0000000000', priority: 10});
    const highCam = new Camera({serial: 'T8214T2222222222', priority: 100});

    const t0 = Date.now();
    lowCam.beginSession('p2p', t0, false);
    lowCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    lowCam.getSession().getHold().recordMotionTrigger(t0);

    highCam.beginSession('p2p', t0, false);
    highCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    highCam
      .getSession()
      .getHold()
      .recordMotionTrigger(t0 + 500);

    assert.equal(highCam.canPreempt(lowCam, t0 + 1000, {stallPreemptMs: 12000}), true);
    assert.equal(lowCam.canPreempt(highCam, t0 + 1000, {stallPreemptMs: 12000}), false);
    assert.equal(highCam.resolvePreemptInitiator(lowCam, t0 + 1000), 'bridge-arbitrator/higher-priority-event');

    lowCam.getSession().getHold().setMotionUntil(0);
    assert.equal(highCam.resolvePreemptInitiator(lowCam, t0 + 1000), 'bridge-arbitrator/motion-over-viewer');

    highCam.getSession().getHold().setMotionUntil(0);
    highCam
      .getSession()
      .getHold()
      .setViewUntil(t0 + 20000);
    assert.equal(highCam.resolvePreemptInitiator(lowCam, t0 + 1000), 'bridge-arbitrator/newer-viewer');

    // Compare wanting order: motion beats viewer; higher effective priority beats lower priority
    lowCam.getSession().setActive(false);
    lowCam.getSession().setMode('');
    lowCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    highCam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    const sorted = [lowCam, highCam].sort((a, b) => Camera.compareWanting(a, b));
    assert.equal(sorted[0], highCam);
  });

  it(
    'evaluates active hold extensions near expiry, early sleep on motion cleared, and Eufy ' + 'clean-end detection',
    () => {
      // Verify: evaluates active hold extensions near expiry, early sleep on motion cleared, and Eufy clean-end
      // detection.
      const cam = new Camera({
        serial: 'T8161T0000000000',
        mode: 'p2p',
        hold_secs: 60,
        stream_max_secs: 120,
        end_early: false,
      });
      const t0 = 100000;
      cam.beginSession('p2p', t0, false);
      cam.getSession().setGotVideo(true);
      cam.getSession().setFirstFrameAt(t0 + 1000);
      cam.getSession().setFirstVideoAt(t0 + 1000);
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 60000);

      // Not near expiry yet (30s remaining > 4s window) -> no poll needed
      assert.deepEqual(
        cam.evaluateFrigateHoldOrBackfillPoll(t0 + 30000, {
          checkWindowMs: 4000,
          safetyMarginMs: 2000,
          pollCooldownMs: 2000,
        }),
        {
          shouldPoll: false,
          needsTimeoutExtendCheck: false,
        }
      );

      // Within 4s of expiry -> polls and extends by holdMs / 2 (30s)
      assert.deepEqual(
        cam.evaluateFrigateHoldOrBackfillPoll(t0 + 58000, {
          checkWindowMs: 4000,
          safetyMarginMs: 2000,
          pollCooldownMs: 2000,
        }),
        {
          shouldPoll: true,
          needsTimeoutExtendCheck: true,
        }
      );
      cam.markFrigateExtendChecked(t0 + 58000);
      const ext = cam.extendActiveHold(t0 + 58000, 5000, true);
      assert.equal(ext.extendMs, 30000);
      assert.equal(cam.getMotionUntil(), t0 + 90000);

      // Early sleep when letEufyDecideEnd=true and motion clears after first video
      const earlyCam = new Camera({
        serial: 'T8161T1111111111',
        mode: 'custom',
        end_early: true,
        idle_timeout_secs: 10,
        hold_secs: 60,
      });
      earlyCam.applyMotionTrigger(t0 + 1000, {reason: 'motion detected', ms: 59000});
      earlyCam.beginSession('p2p', t0, false);
      earlyCam.getSession().setGotVideo(true);
      earlyCam.getSession().setFirstVideoAt(t0 + 1000);

      assert.equal(earlyCam.recordMotionCleared(t0 + 8000, {settleMs: 5000, minVideoMs: 10000}), 5);
      assert.equal(earlyCam.checkEarlySleepDue(t0 + 9000, 3000, 4000).due, false);
      assert.deepEqual(earlyCam.checkEarlySleepDue(t0 + 12500, 3000, 4000), {
        due: true,
        clearedByEufy: true,
      });

      // Clean Eufy livestream stop detection vs premature interruption
      assert.equal(earlyCam.didEufyEndEventCleanly(t0 + 10000, 8000), true);
      assert.equal(cam.didEufyEndEventCleanly(t0 + 10000, 8000), false, 'letEufyDecideEnd=false requires full hold');
    }
  );

  it('logs every camera session FSM transition exactly once with structured from -> to and reason context', () => {
    // Verify: logs every camera session FSM transition exactly once with structured from -> to and reason context.
    const rtspCam = new Camera({serial: 'T8161T0000000000', name: 'front_yard', mode: 'rtsp'});
    const p2pCam = new Camera({serial: 'T8161T1111111111', name: 'back_yard', mode: 'p2p'});
    const backfillCam = new Camera({serial: 'T8214T2222222222', name: 'doorbell', mode: 'backfill'});
    const t0 = 200000;

    /** @type {string[]} */
    const loggedLines = [];
    const origConsoleLog = console.log;
    initLogger('debug');
    console.log = (/** @type {unknown} */ line) => loggedLines.push(String(line));

    try {
      // 1. RTSP transitions including mid-session re-wake and cooldown expiry
      rtspCam.beginSession('rtsp', t0, false);
      rtspCam.markRtspFrameReceived(t0 + 1000);
      // Second RTSP frame in same state must not emit a duplicate transition log
      rtspCam.markRtspFrameReceived(t0 + 1066);
      rtspCam.beginRtspRewake(t0 + 5000, 10000);
      rtspCam.markRtspFrameReceived(t0 + 6000);
      rtspCam.endSession(t0 + 10000, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      rtspCam.advanceSessionCooldown(t0 + 30000);

      // 2. P2P transitions including viewer preemption
      p2pCam.beginSession('p2p', t0, false);
      const frame = Buffer.alloc(FRAME, 0x33);
      p2pCam.recordDecodedFrame(frame, frame, {now: t0 + 500, lastSeenHm: '12:00', cancelBackfillMs: 5000});
      // Second P2P frame in same state must not emit a duplicate transition log
      p2pCam.recordDecodedFrame(frame, frame, {now: t0 + 566, lastSeenHm: '12:00', cancelBackfillMs: 5000});
      p2pCam.endSession(t0 + 2000, {hadVideo: true, preemptedByViewer: true, closedMode: 'p2p'});

      // 3. Backfill download transitions
      backfillCam.beginBackfillDownload(
        {
          storagePath: '/zx/hdd_data0/Camera02/202611/20261105200709/20261105200709.zxvideo',
          cipherId: 0,
          clipMs: t0 - 30000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        t0
      );
      backfillCam.recordDecodedFrame(frame, frame, {now: t0 + 300, lastSeenHm: '12:01', cancelBackfillMs: 5000});
      // Second backfill frame in same state must not emit a duplicate transition log
      backfillCam.recordDecodedFrame(frame, frame, {now: t0 + 366, lastSeenHm: '12:01', cancelBackfillMs: 5000});
      backfillCam.markDownloadFinished(t0 + 4000);
      backfillCam.endSession(t0 + 30000, {hadVideo: true, preemptedByViewer: false, closedMode: 'download'});
    } finally {
      console.log = origConsoleLog;
      initLogger('error');
    }

    const transitionLogs = loggedLines
      .filter((line) => line.includes('session state:'))
      .map((line) => line.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - \[DEBUG\] - /, ''));

    assert.deepEqual(transitionLogs, [
      '[front_yard] [WAKING_RTSP] session state: idle -> waking_rtsp (session start: rtsp)',
      '[front_yard] [STREAMING_LIVE] session state: waking_rtsp -> streaming_live (first rtsp frame received)',
      '[front_yard] [WAKING_RTSP] session state: streaming_live -> waking_rtsp (rtsp stream dropped, re-waking)',
      '[front_yard] [STREAMING_LIVE] session state: waking_rtsp -> streaming_live (rtsp re-wake frame received)',
      '[front_yard] [COOLDOWN] session state: streaming_live -> cooldown (live session ended, entering cooldown)',
      '[front_yard] [IDLE] session state: cooldown -> idle (cooldown elapsed)',
      '[back_yard] [WAKING_P2P] session state: idle -> waking_p2p (session start: p2p)',
      '[back_yard] [STREAMING_LIVE] session state: waking_p2p -> streaming_live (first live frame decoded)',
      '[back_yard] [IDLE] session state: streaming_live -> idle (preempted by viewer)',
      '[doorbell] [HANDSHAKING_BACKFILL] session state: idle -> handshaking_backfill ' +
        '(session start: backfill download)',
      '[doorbell] [PLAYING_BACKFILL] session state: handshaking_backfill -> playing_backfill ' +
        '(first backfill frame decoded)',
      '[doorbell] [DRAINING_BACKFILL_TAIL] session state: playing_backfill -> draining_backfill_tail ' +
        '(download transfer finished)',
      '[doorbell] [IDLE] session state: draining_backfill_tail -> idle (backfill session ended)',
    ]);
  });

  it('encapsulates Law-of-Demeter accessors, mutators, and immutable value objects across domain models', () => {
    // Verify: encapsulates Law-of-Demeter accessors, mutators, and immutable value objects across domain models.
    const t0 = 1710000000000;
    const cam = new Camera({
      serial: 'T8161T0000000000',
      name: 'driveway',
      title: 'Driveway Cam',
      mode: 'rtsp',
      station_serial: 'T8030P0000000000',
    });
    cam.updateDiscoveredRtspConfig('T8030P0000000000', 'rtsp://user:secret@192.168.1.50:8554/live0');

    // 1. Basic encapsulated accessors & immutable summaries
    assert.equal(cam.getName(), 'driveway');
    assert.equal(cam.getSerial(), 'T8161T0000000000');
    assert.equal(cam.getRtspUrl(), 'rtsp://user:secret@192.168.1.50:8554/live0');
    assert.equal(cam.getMaskedRtspUrl(), 'rtsp://***@192.168.1.50:8554/live0');
    assert.equal(cam.isSessionActive(), false);
    const avail = cam.toAvailableCameraSummary();
    assert.equal(Object.isFrozen(avail), true);
    assert.deepEqual(avail, {
      name: 'driveway',
      serial: 'T8161T0000000000',
      title: 'Driveway Cam',
    });

    // 2. Telemetry delegation without reaching into cam.telemetry.*
    assert.equal(cam.getTelemetry().hasBatteryReading(), false);
    const telResult = cam.applyTelemetryProperties(
      {battery: 85, chargingStatus: 2, wifiRssi: -62, batteryTemperature: 21},
      false
    );
    assert.equal(Object.isFrozen(telResult), true);
    assert.equal(telResult.shouldRebuildCard, true);
    assert.equal(telResult.logLevel, 'info');
    assert.equal(cam.getTelemetry().hasBatteryReading(), true);
    assert.equal(cam.getTelemetry().getBatteryPct(), 85);

    // 3. StatusCard mask & overlay delegation without reaching into cam.card.*
    assert.equal(cam.getCard().hasAutoFrigateMask(), true);
    assert.equal(cam.getCard().formatPlacementSummary('@'), 'minimal@bottom-left');
    const poly = cam.getCard().computeMaskPolygon();
    cam.getCard().markMaskSynced(poly);
    assert.equal(cam.isMaskSectionAlreadySynced('objects', poly), true);
    cam.getCard().resetMaskSync();
    assert.equal(cam.isMaskSectionAlreadySynced('objects', poly), false);

    // 4. Session wake & stop encapsulation
    cam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    cam.getSession().getHold().recordMotionTrigger(t0);
    const rtspWakeLog = cam.beginRtspWakeSession(t0);
    assert.equal(cam.isSessionActive(), true);
    assert.match(rtspWakeLog, /WAKE \[RTSP\]/);
    assert.equal(cam.getSession().isFirstWakeAttempt(), true);
    const sessId = cam.getSession().markRtspAttemptStart(t0 + 500);
    assert.equal(sessId, cam.getSession().getId());

    const quietSecs = cam.getSession().markEarlySleep(t0 + 12000);
    assert.equal(quietSecs, 12);
    assert.equal(cam.handleStationDisconnected('station_disconnected'), true);
    assert.equal(cam.getMotionUntil(), 0);

    // 5. External livestream stop evaluation
    cam.endSession(t0 + 13000, {hadVideo: false, preemptedByViewer: false, closedMode: 'rtsp'});
    cam
      .getSession()
      .getHold()
      .setMotionUntil(t0 + 60000);
    const p2pWake = cam.beginP2pWakeSession(t0 + 14000, 'T8030P0000000000');
    assert.equal(Object.isFrozen(p2pWake), true);
    assert.equal(p2pWake.shouldFileEvent, true);
    const extStop = cam.evaluateExternalLivestreamStop(t0 + 20000, 3000);
    assert.equal(Object.isFrozen(extStop), true);
    assert.equal(extStop.action, 'interrupted');
  });

  it(
    'evaluates single-expression boolean predicates for decoder exit logging, station ' +
      'backfill blocking, viewer yielding, and download completion',
    () => {
      // Verify: evaluates single-expression boolean predicates for decoder exit logging, station backfill blocking,
      // viewer yielding, and download completion.
      const t0 = 1710000000000;
      const cam = new Camera({
        serial: 'T8214T2222222222',
        name: 'doorbell',
        mode: 'backfill',
        station_serial: 'T8030P0000000000',
      });
      const otherCam = new Camera({
        serial: 'T8161T0000000000',
        name: 'driveway',
        mode: 'p2p',
        station_serial: 'T8030P0000000000',
      });

      // 1. shouldLogUnexpectedDecoderExit ternary predicate
      assert.equal(cam.shouldLogUnexpectedDecoderExit(999, 1), false, 'Returns false when sessionId is not current');
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/clip1.zxvideo',
          cipherId: 0,
          clipMs: t0 - 10000,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        t0
      );
      const activeSid = cam.getSession().getId();
      assert.equal(
        cam.shouldLogUnexpectedDecoderExit(activeSid, 0),
        true,
        'Returns true if backfill decoder exits with 0 before downloadFinished is marked'
      );
      assert.equal(
        cam.shouldLogUnexpectedDecoderExit(activeSid, 1),
        true,
        'Returns true if backfill decoder exits with non-zero code'
      );
      // 2. isBlockingStationBackfill & isStationIdleForBackfill predicates
      assert.equal(
        cam.isBlockingStationBackfill('T8030P0000000000', t0 + 1500, {delayMs: 5000, urgentTest: false}),
        true,
        'Active P2P or in-transfer download session blocks station backfill'
      );
      assert.equal(
        cam.isBlockingStationBackfill('OTHER_STATION', t0 + 1500, {delayMs: 5000, urgentTest: false}),
        false,
        'Different station never blocks'
      );
      cam.markDownloadFinished(t0 + 2000);
      assert.equal(
        cam.shouldLogUnexpectedDecoderExit(activeSid, 0),
        false,
        'Returns false on clean exitCode=0 after backfill downloadFinished'
      );
      assert.equal(
        cam.shouldLogUnexpectedDecoderExit(activeSid, 1),
        true,
        'Returns true on non-zero exitCode even after downloadFinished'
      );
      assert.equal(
        cam.isBlockingStationBackfill('T8030P0000000000', t0 + 3000, {delayMs: 5000, urgentTest: false}),
        false,
        'RAM-draining backfill tail after downloadFinished unblocks station backfill'
      );
      cam.endSession(t0 + 3000, {hadVideo: true, preemptedByViewer: false, closedMode: 'download'});
      otherCam.beginSession('p2p', t0 + 2500, true);
      otherCam.endSession(t0 + 3000, {hadVideo: true, closedMode: 'p2p'});
      assert.equal(
        otherCam.isBlockingStationBackfill('T8030P0000000000', t0 + 5000, {delayMs: 5000, urgentTest: false}),
        true,
        'Post-sleep cooldown blocks normal backfill'
      );
      assert.equal(
        otherCam.isBlockingStationBackfill('T8030P0000000000', t0 + 5000, {delayMs: 5000, urgentTest: true}),
        false,
        'Urgent SIGUSR1 test bypasses post-sleep delay'
      );
      assert.equal(
        otherCam.isBlockingStationBackfill('T8030P0000000000', t0 + 9000, {delayMs: 5000, urgentTest: false}),
        false,
        'Station becomes idle once delayMs has elapsed'
      );

      // 3. shouldYieldToNewStationViewer & canAdoptExternalWake ternary predicates
      otherCam
        .getSession()
        .getHold()
        .setViewUntil(t0 + 20000);
      assert.equal(otherCam.shouldYieldToNewStationViewer(cam, t0 + 10000), true);
      otherCam.setViewerWakingStatus('v1', true);
      assert.equal(
        otherCam.shouldYieldToNewStationViewer(cam, t0 + 10000),
        true,
        'P2P viewer yields when another P2P camera on the same station opens a viewer'
      );
      assert.equal(otherCam.canAdoptExternalWake(t0 + 4000, 3000), false, 'Inside guardMs');
      assert.equal(otherCam.canAdoptExternalWake(t0 + 7000, 3000), true, 'Outside guardMs');
    }
  );
});

describe('Camera Offline Detection, Battery-Swap Recovery & Direct RTSP Lifecycle', () => {
  it(
    'manages standalone direct rtsp_url camera lifecycle, WS-independent service health, ' +
      'passive probe card suppression, continuous frame hold extension, and null-filtered toConfigSummary',
    () => {
      // Verify direct rtsp_url camera ignores wsConnected disruption, keeps Asleep/Disconnected
      // card during passive probes, extends hold on live RTSP frames, and returns null for ignored config fields
      const t0 = 1800000000000;
      const rawSnap = Buffer.alloc(FRAME, 0x35);
      const babyCam = new Camera(
        {
          name: 'baby_crib',
          title: 'Baby Crib Camera',
          rtsp_url: 'rtsp://admin:secret@192.168.1.50:554/live0',
          card_theme: 'hud',
        },
        {frame: rawSnap, lastSeen: '21:15'},
        renderCameraCards
      );

      assert.equal(babyCam.getConfiguredMode(), 'rtsp');
      assert.equal(babyCam.isRtspDirect(), true);
      assert.equal(babyCam.isRtspCapable(), true);
      assert.equal(babyCam.getRtspUrl(), 'rtsp://admin:secret@192.168.1.50:554/live0');
      assert.equal(babyCam.getMaskedRtspUrl(), 'rtsp://***@192.168.1.50:554/live0');
      assert.equal(babyCam.requiresStartupSnapshot(), false);

      // 1. eufy-security-ws disconnect does not mark direct rtsp_url camera as service-disrupted
      assert.equal(babyCam.getTelemetry().updateServiceHealth({wsConnected: false}), true);
      assert.equal(babyCam.hasServiceDisruption(), false);
      assert.equal(babyCam.buildDebugHudLines(t0)[0].includes('EF:OK HB:OK FRG:OK RTC:OK'), true);

      // 2. Passive background RTSP probe keeps sleeping card selected until first video frame arrives
      assert.equal(babyCam.shouldStartRtspDirectSession(t0), true);
      babyCam.prepareRtspDirectStart(t0);
      assert.equal(babyCam.isSessionActive(), true);
      assert.equal(babyCam.toStatusSummary(t0).passive_probe, true);
      assert.equal(
        babyCam.selectEncoderFrame(t0 + 500).frame,
        babyCam.getAsleepCardBuffer(),
        'Passive direct rtsp_url probe must keep showing Asleep/Disconnected card until first video frame decodes'
      );

      // 3. Probe failure with Connection refused marks camera link disrupted (Disconnected card,
      // HB:DN) while keeping isDeviceOffline() false so snapshot encoder keeps running
      const failOut = babyCam.recordRtspDirectProbeFailure('Connection refused');
      assert.deepEqual(failOut, {disruptionChanged: true, isReachableStandby: false});
      assert.equal(babyCam.hasServiceDisruption(), true);
      assert.equal(babyCam.isDeviceOffline(), false);
      assert.equal(babyCam.buildDebugHudLines(t0 + 1000)[0].includes('EF:OK HB:DN FRG:OK RTC:OK'), true);
      const probeTermOut = babyCam.terminateSession(
        t0 + 1000,
        'direct RTSP server reachable in standby (404 Not Found)',
        {preemptedByViewer: false, initiator: 'rtsp-direct-probe'}
      );
      assert.equal(
        probeTermOut.shouldPersistSnapshot,
        false,
        'Failed passive probe without video must not re-save unchanged cached snapshot to disk'
      );
      assert.equal(babyCam.shouldStartRtspDirectSession(t0 + 3000), false, 'Respects 5s probe interval');
      assert.equal(babyCam.shouldStartRtspDirectSession(t0 + 6000), true);

      // 4. Probe failure with 404 Not Found indicates camera is reachable on Wi-Fi in standby
      // (restores Asleep card, HB:OK)
      const standbyOut = babyCam.recordRtspDirectProbeFailure('Server returned 404 Not Found');
      assert.deepEqual(standbyOut, {disruptionChanged: true, isReachableStandby: true});
      assert.equal(babyCam.hasServiceDisruption(), false);
      assert.equal(babyCam.buildDebugHudLines(t0 + 6500)[0].includes('EF:OK HB:OK FRG:OK RTC:OK'), true);

      // 5. Decoding RTSP frames transitions to STREAMING_LIVE and continuously extends hold
      // without hitting stream_max_secs
      babyCam.prepareRtspDirectStart(t0 + 10000);
      const firstFrameOut = babyCam.markRtspFrameReceived(t0 + 11000);
      assert.equal(firstFrameOut.isFirstVideo, true);
      assert.equal(babyCam.toStatusSummary(t0 + 11000).passive_probe, false);
      assert.equal(babyCam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);
      babyCam.recordDecodedFrame(Buffer.alloc(FRAME, 0x44), Buffer.alloc(FRAME, 0x44), {
        now: t0 + 11000,
        lastSeenHm: '21:16',
      });
      assert.equal(babyCam.selectEncoderFrame(t0 + 11100).isLive, true);

      // Streaming 10 minutes later (> 180s stream_max_secs) keeps extending motionUntil and never
      // triggers max duration stop
      babyCam.markRtspFrameReceived(t0 + 600000);
      assert.equal(babyCam.hasReachedMaxDuration(t0 + 600000), false);
      assert.equal(babyCam.hasReachedViewMaxDuration(t0 + 600000), false);
      assert.ok(babyCam.getSession().getHold().wantUntil() >= t0 + 630000);
      const liveTermOut = babyCam.terminateSession(t0 + 601000, 'direct RTSP stream ended', {
        preemptedByViewer: false,
        initiator: 'eufy/rtsp-end',
      });
      assert.equal(
        liveTermOut.shouldPersistSnapshot,
        true,
        'Completed live session with decoded frames must persist updated snapshot to disk'
      );

      // 6. None of the stream timeout / hold expiry / early sleep / Frigate poll / telemetry
      // settings ever apply to direct rtsp_url
      const timedDirectCam = new Camera(
        {
          serial: 'T8352P0000000002',
          name: 'kids_room_camera',
          mode: 'rtsp',
          rtsp_url: 'rtsp://admin:secret@192.168.1.51:554/live0',
          hold_secs: 20,
          stream_max_secs: 30,
          view_linger_secs: 10,
          view_max_secs: 20,
          idle_timeout_secs: 15,
        },
        {frame: rawSnap, lastSeen: '21:15'},
        renderCameraCards
      );
      assert.equal(
        timedDirectCam.getTelemetry().getConfig().enabled,
        false,
        'direct rtsp_url must disable telemetry completely'
      );
      assert.equal(timedDirectCam.getTelemetry().getConfig().battery, false);
      assert.equal(timedDirectCam.getTelemetry().getConfig().powerSource, false);
      assert.equal(timedDirectCam.getTelemetry().getConfig().wifi, false);
      assert.equal(timedDirectCam.getTelemetry().getConfig().rssi, false);
      assert.deepEqual(
        timedDirectCam.getCard().getBounds(),
        {boxX: 24, boxY: 684, boxW: 26, boxH: 12},
        'Default minimal card on direct rtsp_url (with telemetry disabled) must be 26x12 status pill only'
      );

      const explicitTelDirectCam = new Camera({
        serial: 'T8352P0000000003',
        name: 'explicit_direct',
        mode: 'rtsp',
        rtsp_url: 'rtsp://admin:secret@192.168.1.52:554/live0',
        telemetry: {battery: true, wifi: true},
      });
      assert.equal(
        explicitTelDirectCam.getTelemetry().getConfig().enabled,
        false,
        'direct rtsp_url must ignore explicit telemetry config'
      );
      assert.equal(explicitTelDirectCam.getTelemetry().getConfig().battery, false);
      assert.equal(explicitTelDirectCam.getTelemetry().getConfig().wifi, false);
      assert.deepEqual(explicitTelDirectCam.getCard().getBounds(), {boxX: 24, boxY: 684, boxW: 26, boxH: 12});

      // Verify toConfigSummary() returns null for inapplicable fields across direct rtsp_url,
      // card_theme, and mode combinations
      const babySummary = babyCam.toConfigSummary();
      assert.equal('homebase_rtsp_url' in babySummary, false);
      assert.equal(babySummary.serial, null, 'Derived serial from name on direct rtsp_url must report null');
      assert.equal(babySummary.mode, 'rtsp');
      assert.equal(babySummary.rtsp_url, 'rtsp://***@192.168.1.50:554/live0');
      assert.equal(babySummary.priority, null);
      assert.equal(babySummary.station_serial, null);
      assert.equal(babySummary.hold_secs, null);
      assert.equal(babySummary.stream_max_secs, null);
      assert.equal(babySummary.idle_timeout_secs, null);
      assert.equal(babySummary.view_linger_secs, null);
      assert.equal(babySummary.view_max_secs, null);
      assert.equal(babySummary.backfill_only, null);
      assert.equal(babySummary.backfill_enabled, null);
      assert.equal(babySummary.power_mode, null);
      assert.equal(babySummary.streaming_quality, null);
      assert.equal(babySummary.startup_snapshot, null);
      assert.equal(babySummary.telemetry, null);
      assert.equal(timedDirectCam.toConfigSummary().serial, 'T8352P0000000002');

      const p2pNoCardSummary = new Camera({
        serial: 'T8214T0000000099',
        name: 'doorbell_none',
        mode: 'p2p',
        card_theme: 'none',
      }).toConfigSummary();
      assert.equal(p2pNoCardSummary.rtsp_url, null);
      assert.equal(p2pNoCardSummary.card_position, null);
      assert.equal(p2pNoCardSummary.card_show_on_live, null);
      assert.equal(p2pNoCardSummary.telemetry, null);
      assert.equal(p2pNoCardSummary.power_mode, 'keep');
      assert.equal(p2pNoCardSummary.streaming_quality, 'keep');
      assert.equal(p2pNoCardSummary.recording_clip_length, null);
      assert.equal(p2pNoCardSummary.card_frigate_mask, true);

      const backfillMinimalSummary = new Camera({
        serial: 'T8214T0000000098',
        name: 'doorbell_backfill',
        mode: 'backfill',
        card_theme: 'minimal',
        card_position: 'center',
        sleep_screen: 'black',
        telemetry: {battery: false, wifi: true, rssi: true, temperature: true, last_seen: true},
      }).toConfigSummary();
      assert.equal(backfillMinimalSummary.idle_timeout_secs, null);
      assert.equal(backfillMinimalSummary.startup_snapshot, null);
      assert.equal(backfillMinimalSummary.card_show_on_live, null);
      assert.deepEqual(backfillMinimalSummary.telemetry, {
        enabled: true,
        battery: false,
        power_source: false,
        wifi: true,
        rssi: true,
        temperature: false,
        last_seen: false,
      });

      const defaultMinimalSummary = new Camera({
        serial: 'T8161T0000000096',
        name: 'default_minimal_cam',
        mode: 'rtsp',
      }).toConfigSummary();
      assert.deepEqual(defaultMinimalSummary.telemetry, {
        enabled: true,
        battery: true,
        power_source: true,
        wifi: true,
        rssi: true,
        temperature: false,
        last_seen: false,
      });

      const disabledTelemetrySummary = new Camera({
        serial: 'T8161T0000000095',
        name: 'disabled_tel_cam',
        mode: 'rtsp',
        card_theme: 'glance',
        telemetry: false,
      }).toConfigSummary();
      assert.deepEqual(disabledTelemetrySummary.telemetry, {
        enabled: false,
        battery: false,
        power_source: false,
        wifi: false,
        rssi: false,
        temperature: false,
        last_seen: false,
      });

      timedDirectCam.prepareRtspDirectStart(t0);
      timedDirectCam.markRtspFrameReceived(t0 + 1000);
      timedDirectCam.recordMotionCleared(t0 + 2000, {eventName: 'motion detected'});
      const farFuture = t0 + 3600000;
      assert.equal(
        timedDirectCam.hasExpiredLiveHold(farFuture),
        false,
        'direct rtsp_url stream must never expire on hold_secs or view_linger_secs'
      );
      assert.equal(
        timedDirectCam.hasReachedMaxDuration(farFuture),
        false,
        'direct rtsp_url stream must never expire on stream_max_secs'
      );
      assert.equal(
        timedDirectCam.hasReachedViewMaxDuration(farFuture),
        false,
        'direct rtsp_url stream must never expire on view_max_secs'
      );
      assert.equal(
        timedDirectCam.canSleepEarlyOnIdle(farFuture),
        false,
        'direct rtsp_url stream must never sleep early on idle_timeout_secs'
      );
      assert.deepEqual(
        timedDirectCam.checkEarlySleepDue(farFuture),
        {due: false, clearedByEufy: false},
        'direct rtsp_url stream must never trigger early-sleep Frigate idle checks'
      );
      assert.deepEqual(
        timedDirectCam.shouldPollFrigateForHoldOrBackfill(farFuture),
        {shouldPoll: false, needsTimeoutExtendCheck: false},
        'direct rtsp_url stream must never poll Frigate for hold-extension timeouts'
      );
      timedDirectCam.endSession(farFuture, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      assert.equal(
        timedDirectCam.isInViewerCooldown(farFuture + 1000),
        false,
        'direct rtsp_url stream must never be blocked by view_cooldown_secs'
      );

      // 7. Unknown battery level (!hasBat) renders a 15x15 question mark ('unknown') badge in
      // the top-right battery cutout on glance/pebbles
      const {LUCIDE_ICON_SPRITES} = require('../../../src/overlay/ui-glyphs');
      assert.ok(
        LUCIDE_ICON_SPRITES.powerBadge15.unknown &&
          LUCIDE_ICON_SPRITES.powerBadge15.unknown.width === 15 &&
          LUCIDE_ICON_SPRITES.powerBadge15.unknown.height === 15,
        'LUCIDE_ICON_SPRITES.powerBadge15.unknown must be a pre-baked 15x15 question mark badge'
      );
      assert.ok(
        LUCIDE_ICON_SPRITES.batteryCutout.unknown &&
          LUCIDE_ICON_SPRITES.batteryCutout.unknown.width === 30 &&
          LUCIDE_ICON_SPRITES.batteryCutout.unknown.height === 20,
        'LUCIDE_ICON_SPRITES.batteryCutout.unknown must be a pre-baked 30x20 battery cutout shell'
      );
      assert.equal(
        Buffer.from(LUCIDE_ICON_SPRITES.batteryCutout.unknown.mask).equals(
          Buffer.from(LUCIDE_ICON_SPRITES.batteryShell.mask)
        ),
        false,
        'Unknown-battery cutout shell must have a top-right cutout differing from the plain battery shell'
      );
      const unknownBatGlance = new Camera(
        {
          serial: 'T8161T9999999999',
          card_theme: 'glance',
          card_position: 'top-left',
          telemetry: {battery: true, power_source: false, wifi: true},
        },
        {frame: rawSnap, lastSeen: '21:15'},
        renderCameraCards
      );
      const unknownBatBuf = Buffer.from(unknownBatGlance.getAsleepCardBuffer());
      // Top-right badge area of battery icon on top-left glance card:
      // boxX=24, statusX=40, startX=78, badgeX = 78 + 14 = 92..106,
      // topY = (24 + 22) - 10 + 1 = 37, badgeY = 37 - 4 = 33..47
      let badgeDiffPixels = 0;
      const knownZeroBatGlance = new Camera(
        {
          serial: 'T8161T9999999998',
          card_theme: 'glance',
          card_position: 'top-left',
          telemetry: {battery: true, power_source: false, wifi: true},
        },
        {frame: rawSnap, lastSeen: '21:15'},
        renderCameraCards
      );
      knownZeroBatGlance.applyTelemetryProperties({battery: 0, chargingStatus: 2});
      renderCameraCards(knownZeroBatGlance);
      const knownZeroBatBuf = Buffer.from(knownZeroBatGlance.getAsleepCardBuffer());
      for (let py = 33; py < 48; py++) {
        for (let px = 92; px < 107; px++) {
          if (unknownBatBuf[py * 1280 + px] !== knownZeroBatBuf[py * 1280 + px]) {
            badgeDiffPixels++;
          }
        }
      }
      assert.ok(
        badgeDiffPixels > 10,
        'Glance battery icon with unknown battery (!hasBat) must render the top-right question ' +
          'mark badge even when power_source is false'
      );
    }
  );

  it(
    'builds immutable per-camera runtime status summaries for direct rtsp_url and Eufy battery ' +
      'cameras without mutating FSM state',
    () => {
      // Verify Camera.toStatusSummary() exposes full runtime state, live telemetry, encoder codec/fallback,
      // reachability, and null-filtered Eufy fields on direct rtsp_url cameras without mutating cooldown FSMs.
      const t0 = 100000;
      const directCam = new Camera(
        {
          name: 'play_mat_camera',
          title: 'Play Mat Camera',
          mode: 'rtsp',
          rtsp_url: 'rtsp://viewer:secret@192.0.2.51/live0',
        },
        {frame: Buffer.alloc(FRAME, 0x10), lastSeen: '19:27'}
      );

      // 1. Direct rtsp_url camera streaming live video
      directCam.prepareRtspDirectStart(t0);
      directCam.promotePassiveRtspDirectProbeToViewer(t0);
      directCam.getSession().setReason('rtsp direct stream');
      directCam.markRtspFrameReceived(t0 + 400);
      directCam.getSession().updateStreamFormat('h264', 1920, 1080);

      const directLive = directCam.toStatusSummary(t0 + 5000);
      assert.equal(Object.isFrozen(directLive), true);
      assert.equal(directLive.name, 'play_mat_camera');
      assert.equal(directLive.serial, null);
      assert.equal(directLive.title, 'Play Mat Camera');
      assert.equal(directLive.station_serial, null);
      assert.equal(directLive.rtsp_direct, true);
      assert.equal(directLive.rtsp_url, 'rtsp://***@192.0.2.51/live0');
      assert.equal(directLive.status, 'live');
      assert.equal(directLive.session_state, 'streaming_live');
      assert.equal(directLive.reachable, true);
      assert.equal(directLive.disrupted, false);
      assert.equal(directLive.offline, false);
      assert.equal(directLive.offline_reason, null);
      assert.equal(directLive.last_seen, '19:27');
      assert.equal(directLive.services.eufy_connected, null);
      assert.equal(directLive.services.station_connected, null);
      assert.equal(directLive.services.endpoint_reachable, true);
      assert.equal(directLive.session.active_mode, 'rtsp');
      assert.equal(directLive.session.hold_remaining_secs, null);
      assert.equal(directLive.session.resolution, '1920x1080');
      assert.equal(directLive.session.video_codec, 'h264');
      assert.equal(directLive.telemetry, null);
      assert.equal(directLive.backfill, null);
      assert.equal(directLive.triggers, null);

      // 2. Unreachable direct rtsp_url camera stays disconnected even during passive 5s probe
      directCam.endSession(t0 + 6000, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      directCam.recordRtspDirectProbeFailure('Connection refused');
      directCam.prepareRtspDirectStart(t0 + 11000);
      const directProbe = directCam.toStatusSummary(t0 + 11500);
      assert.equal(directProbe.passive_probe, true);
      assert.equal(directProbe.status, 'disconnected');
      assert.equal(directProbe.reachable, false);
      assert.equal(directProbe.disrupted, true);
      assert.equal(directProbe.services.endpoint_reachable, false);

      // 3. Eufy battery camera preserves model/firmware/telemetry even with card_theme="minimal"
      const eufyCam = new Camera({
        serial: 'T8161T0000000088',
        name: 'storage_cam',
        title: 'Storage Room Camera',
        station_serial: 'T8030T0000000088',
        mode: 'auto',
        card_theme: 'minimal',
      });
      eufyCam.updateDiscoveredRtspConfig('T8030T0000000088', 'rtsp://admin:pw@192.0.2.187/live1');
      eufyCam.applyTelemetryProperties(
        {
          state: 1,
          model: 'T8161',
          softwareVersion: '3.4.3.0',
          battery: 25,
          chargingStatus: 2,
          wifiSignalLevel: 2,
          wifiRssi: -74,
          temperature: 18,
          light: false,
          powerWorkingMode: 2,
          recordingClipLength: 60,
          recordingEndClipMotionStops: false,
          videoStreamingQuality: 7,
        },
        false,
        t0
      );

      const eufyEco = eufyCam.toStatusSummary(t0 + 1000);
      assert.equal(eufyEco.status, 'low_battery');
      assert.equal(eufyEco.reachable, true);
      assert.equal(eufyEco.disrupted, false);
      assert.equal(eufyEco.rtsp_url, 'rtsp://***@192.0.2.187/live1');
      assert.equal(eufyEco.services.eufy_connected, true);
      assert.equal(eufyEco.services.station_connected, true);
      assert.equal(eufyEco.services.endpoint_reachable, null);
      assert.ok(eufyEco.telemetry);
      assert.equal(eufyEco.telemetry.model, 'T8161');
      assert.equal(eufyEco.telemetry.firmware, '3.4.3.0');
      assert.equal(eufyEco.telemetry.battery_pct, 25);
      assert.equal(eufyEco.telemetry.charging, false);
      assert.equal(eufyEco.telemetry.power_source, 'battery');
      assert.equal(eufyEco.telemetry.low_battery, true);
      assert.equal(eufyEco.telemetry.critical_battery, false);
      assert.equal(eufyEco.telemetry.wifi_signal, 2);
      assert.equal(eufyEco.telemetry.rssi_dbm, -74);
      assert.equal(eufyEco.telemetry.temperature_c, 18);
      assert.equal(eufyEco.telemetry.hardware_settings.power_working_mode, 2);
      assert.equal(eufyEco.telemetry.hardware_settings.streaming_quality, 7);

      // 4. Cooldown expiry in toStatusSummary() is pure (does not mutate sessionState or evState)
      eufyCam.beginSession('rtsp', t0 + 2000, true);
      eufyCam.markRtspFrameReceived(t0 + 2500);
      eufyCam.tryUpgradeOrQueueFrigateEvent('motion', '', t0 + 2500);
      eufyCam.getEventFiling().beginSnapshotWait();
      eufyCam.completeFrigateEventFiling(t0 + 3000, 15);
      eufyCam.endSession(t0 + 4000, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      assert.equal(eufyCam.getStoredSessionState(), 'cooldown');
      const postCooldown = eufyCam.toStatusSummary(t0 + 120000);
      assert.equal(postCooldown.session_state, 'idle');
      assert.equal(postCooldown.frigate_event.state, 'idle');
      assert.equal(eufyCam.getStoredSessionState(), 'cooldown', 'toStatusSummary must not mutate sessionState');
      assert.equal(eufyCam.getEventLogScope().state, 'cooldown', 'toStatusSummary must not mutate evState');

      // 5. Encoder hwaccel fallback reporting
      eufyCam.getFrames().disableHwaccel();
      assert.equal(eufyCam.toStatusSummary(t0 + 120000).encoder.codec, 'libx264');
    }
  );
});

describe('Backfill Activity Cleared Logging (BackfillState.evaluateAfterMotionCleared)', () => {
  it('logs activity cleared before HomeBase backfill settle at debug level rather than info', () => {
    // Verify: logs activity cleared before HomeBase backfill settle at debug level rather than info.
    const cam = new Camera({serial: 'T8161T6666666668', name: 'bf_log_cam', mode: 'backfill'});
    cam.queueEventBackfill(100000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
    });
    cam.recordMotionCleared(105000, {settleMs: 4000, minVideoMs: 30000, eventName: 'motion detected'});
    const res = cam.getBackfill().evaluateAfterMotionCleared('motion detected');
    assert.equal(res.hasPending, true);
    assert.equal(res.isInfo, false, 'Activity cleared for queued backfill must log at debug level, not info');
  });
});

describe('Camera Read Accessors for Collaborating Modules', () => {
  it('exposes intention-revealing accessors so services, decoder, and renderer never read Camera fields', () => {
    // Verify: callers outside camera.js ask the Camera through methods instead of reading its fields, so the fields
    // can move into collaborators without editing callers.
    const cam = new Camera({serial: 'T8161T0000000051', name: 'accessor_cam', mode: 'rtsp', power_mode: 'battery'});
    const doorbell = new Camera({
      serial: 'T8214T0000000052',
      name: 'doorbell_accessor',
      mode: 'backfill',
      use_rtsp: false,
    });
    const direct = new Camera({name: 'direct_accessor', rtsp_url: 'rtsp://127.0.0.1:8554/direct'});

    assert.equal(cam.getConfiguredMode(), 'rtsp');
    assert.equal(cam.usesEufyWs(), true);
    assert.equal(cam.supportsRtspPull(), true);
    assert.equal(cam.supportsApiWake(), true);
    assert.equal(cam.hasPowerConservationEnabled(), true);
    assert.equal(doorbell.usesEufyWs(), true);
    assert.equal(doorbell.supportsRtspPull(), false);
    assert.equal(doorbell.shouldBackfillOnlyOnEvent(), true);
    assert.equal(direct.usesEufyWs(), false);
    assert.equal(direct.supportsRtspPull(), true);
    assert.equal(direct.supportsApiWake(), false);
    assert.equal(direct.hasPowerConservationEnabled(), false);

    assert.equal(cam.getSession().hasGotVideo(), false);
    cam.beginSession('rtsp', 1000, false);
    assert.equal(cam.getSession().getRestartCount(), 0);
    cam.getSession().evaluateRtspHealth(2000, {
      quietSince: 1000,
      handshakeMinMs: 1500,
      decStallMs: 15000,
      retryMs: 500,
      maxRetries: 5,
      timeoutMs: 30000,
    });
    cam.getSession().evaluateRtspHealth(3000, {
      quietSince: 2000,
      handshakeMinMs: 1500,
      decStallMs: 15000,
      retryMs: 500,
      maxRetries: 5,
      timeoutMs: 30000,
    });
    cam.getSession().evaluateRtspHealth(4000, {
      quietSince: 3000,
      handshakeMinMs: 1500,
      decStallMs: 15000,
      retryMs: 500,
      maxRetries: 5,
      timeoutMs: 30000,
    });
    assert.equal(cam.getSession().getRestartCount(), 3);

    assert.equal(cam.getSession().hasHeardFromDevice(), false);
    cam.getSession().markDeviceHeard();
    assert.equal(cam.getSession().hasHeardFromDevice(), true);

    cam.markRtspFrameReceived(4500);
    assert.equal(cam.getSession().hasGotVideo(), true);

    assert.equal(cam.hasRtspPropertyChecked(), false);
    cam.setRtspPropertyChecked(true);
    assert.equal(cam.hasRtspPropertyChecked(), true);

    assert.equal(cam.getBackfill().hasContinuation(), false);
    cam.beginSession('download', 5000, false);
    cam.queueEventBackfill(5200, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
    });
    cam.recordDecodedFrame(Buffer.alloc(FRAME, 1), Buffer.alloc(FRAME, 1), {now: 5500, lastSeenHm: '12:00'});
    cam.markDownloadFinished(5800);
    cam.terminateSession(6000, 'done', {preemptedByViewer: false, initiator: 'eufy/download-finished'});
    assert.equal(cam.getBackfill().hasContinuation(), true);

    assert.equal(cam.getSession().getDecoder().hasPendingVideoPackets(), false);
    cam
      .getSession()
      .getDecoder()
      .attach({
        stdin: {writable: true, writableNeedDrain: true, write() {}},
        stdout: {pause() {}, resume() {}},
      });
    cam
      .getSession()
      .getDecoder()
      .enqueueOrWriteVideoPacket(Buffer.from([1]));
    assert.equal(cam.getSession().getDecoder().hasPendingVideoPackets(), true);
    cam.detachDecoder();

    const decoderProc = {pid: 1};
    assert.equal(cam.getSession().getDecoder().isProcess(decoderProc), false);
    cam.getSession().getDecoder().attach(decoderProc);
    assert.equal(cam.getSession().getDecoder().isProcess(decoderProc), true);
    assert.equal(cam.getSession().getDecoder().isProcess({pid: 2}), false);

    assert.equal(cam.getCard().hasSyncedMaskPolygon(), false);
    cam.getCard().markMaskSynced('0.1,0.1,0.2,0.1,0.2,0.2');
    assert.equal(cam.getCard().hasSyncedMaskPolygon(), true);
    cam.getCard().resetMaskSync();
    assert.equal(cam.getCard().hasSyncedMaskPolygon(), false);

    assert.equal(cam.getCard().getConfig(), cam.getCard().getConfig());
    assert.equal(cam.getCard().getConfig().position, 'bottom-left');
    assert.equal(cam.getCard().getLayout().isDynamic, false);
    const hudCam = new Camera({serial: 'T8161T0000000052', name: 'accessor_hud_cam', card_theme: 'hud'});
    assert.equal(hudCam.getCard().getLayout().isDynamic, true);

    assert.deepEqual(
      cam.prepareLiveCardOverlay(Buffer.alloc(FRAME, 0x10)).st,
      cam.prepareLiveCardOverlay(Buffer.alloc(FRAME, 0x10)).st
    );

    const overlay = cam.prepareLiveCardOverlay(Buffer.alloc(FRAME, 0x10)).out;
    assert.equal(overlay.length, FRAME);

    let capturedTitle = '';
    cam.getCard().setLazyCardRenderer((title, targetBuf) => {
      capturedTitle = title;
      targetBuf[0] = 0x22;
      return targetBuf;
    });
    cam.beginSession('p2p', 7000, false);
    assert.equal(cam.selectEncoderFrame(7100).frame?.[0], 0x22);
    assert.equal(capturedTitle, 'Waking Up...');
  });
});

describe('Camera Log Scope Contract', () => {
  it('provides an explicit log scope {name, state} instead of a duck-typed sessionState property', () => {
    // Verify: the logger resolved the "[IDLE]" / "[LIVE]" tag from scope.sessionState, so Camera carried a
    // read-only sessionState getter only for logging. Camera now hands the logger an explicit scope.
    const scopeCam = new Camera({serial: 'T8161T0000000061', name: 'log_scope_cam', mode: 'rtsp'});
    assert.deepEqual(scopeCam.getLogScope(), {name: 'log_scope_cam', state: 'idle'});
    scopeCam.beginSession('rtsp', 1000, false);
    assert.deepEqual(scopeCam.getLogScope(), {name: 'log_scope_cam', state: 'waking_rtsp'});
    assert.equal(Object.isFrozen(scopeCam.getLogScope()), true);

    const unnamedCam = new Camera({serial: 'T8161T0000000062', mode: 'rtsp'});
    assert.equal(unnamedCam.getLogScope().name, unnamedCam.getScopeName());
  });

  it('tags log lines of a Camera, a BackfillJob, and the Frigate event scope with their current state', () => {
    // Verify: tags log lines of a Camera, a BackfillJob, and the Frigate event scope with their current state.
    const {formatLogLine} = require('../../../src/infra/logger');
    const fixedDate = new Date(2026, 10, 5, 8, 4, 9);
    const stamp = '2026-11-05 08:04:09 - [INFO ] - ';
    const scopeCam = new Camera({serial: 'T8161T0000000063', name: 'log_scope_cam2', mode: 'rtsp'});
    assert.equal(formatLogLine('info', scopeCam, ['hi'], fixedDate), stamp + '[log_scope_cam2] [IDLE] hi');
    scopeCam.beginSession('rtsp', 1000, false);
    assert.equal(formatLogLine('info', scopeCam, ['hi'], fixedDate), stamp + '[log_scope_cam2] [WAKING_RTSP] hi');

    const job = new BackfillJob({name: 'doorbell_job', recordingActive: false, ignoreTimeWindow: true});
    assert.equal(formatLogLine('info', job, ['hi'], fixedDate), stamp + '[doorbell_job] [READY_TO_QUERY] hi');

    assert.equal(
      formatLogLine('info', scopeCam.getEventLogScope(), ['hi'], fixedDate),
      stamp + '[log_scope_cam2] [IDLE] hi'
    );
  });

  it('logs refused session, Frigate event, and decoder FSM transitions at DEBUG level', () => {
    // Verify: Camera wires refused-transition callbacks on SessionLifecycle, FrigateEventFiling, and StreamSession.
    const {log} = require('../../../src/infra/logger');
    /** @type {string[]} */
    const debugLines = [];
    const origDebug = log.debug;
    log.debug = (_scope, ...args) => debugLines.push(args.join(' '));
    try {
      const fsmCam = new Camera({serial: 'T8161T0000000064', name: 'fsm_cam', mode: 'rtsp'});
      fsmCam.beginSession('download', 900);
      fsmCam.recordDecodedFrame(Buffer.alloc(FRAME), Buffer.alloc(FRAME), {now: 950});
      debugLines.length = 0;
      fsmCam.beginRtspRewake(1000);
      fsmCam.completeFrigateEventFiling(1000);
      fsmCam.getSession().getDecoder().markDecoding();
      assert.deepEqual(debugLines, [
        'refused session state: playing_backfill -> waking_rtsp (rtsp stream dropped, re-waking)',
        'refused frigate event state: idle -> cooldown (event filed)',
        'refused decoder state: detached -> decoding (first frame decoded)',
      ]);
    } finally {
      log.debug = origDebug;
    }
  });

  it('enforces CQS purity and <= 3-arg monomorphic options objects across Camera queries and commands', () => {
    // Verify: Camera queries perform zero state mutation until explicit commit commands run, and accept <= 3 args.
    const t0 = 1_000_000;
    const cam = new Camera({
      serial: 'T8161T0000000065',
      name: 'cqs_cam',
      mode: 'custom',
      use_rtsp: true,
      end_early: true,
      idle_timeout_secs: 10,
      track_stuck_spotlight: true,
      station_serial: 'T8030P0000000001',
    });

    // 1. shouldEnableRtspProperty / shouldDisableRtspProperty are pure 1-arg queries
    assert.equal(cam.shouldEnableRtspProperty(false), true);
    assert.equal(cam.shouldEnableRtspProperty(false), true);
    assert.equal(cam.hasRtspPropertyChecked(), false);
    cam.setRtspPropertyChecked(true);
    assert.equal(cam.shouldEnableRtspProperty(false), false);

    const p2pCam = new Camera({serial: 'T8161T0000000066', name: 'cqs_p2p', mode: 'p2p'});
    assert.equal(p2pCam.shouldDisableRtspProperty(true), true);
    assert.equal(p2pCam.shouldDisableRtspProperty(true), true);
    assert.equal(p2pCam.hasRtspPropertyChecked(), false);

    // 2. evaluateUnexpectedRtspStart is pure until markUnexpectedRtspStarted commits
    assert.equal(p2pCam.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    assert.equal(p2pCam.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    p2pCam.markUnexpectedRtspStarted();
    assert.equal(p2pCam.evaluateUnexpectedRtspStart().shouldStopRtsp, false);

    // 3. evaluateExternalLivestreamStop is pure until commitExternalLivestreamStop runs
    p2pCam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 30000});
    p2pCam.beginSession('p2p', t0, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam.getSession().setFirstVideoAt(t0 + 500);
    p2pCam.recordMotionCleared(t0 + 12000, {settleMs: 5000, minVideoMs: 10000});
    const stopOut = p2pCam.evaluateExternalLivestreamStop(t0 + 13000, 3000);
    assert.equal(stopOut.action, 'clean_end');
    assert.equal(p2pCam.isP2pReady(), true);
    assert.ok(p2pCam.getMotionUntil() > 0);
    p2pCam.getSession().commitExternalStop(stopOut.action);
    assert.equal(p2pCam.isP2pReady(), false);
    assert.equal(p2pCam.getMotionUntil(), 0);
    p2pCam.endSession(t0 + 13500, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'});

    // 4. toStatusSummary & peekEffectiveState are pure; advance*Cooldown commits
    cam.beginSession('rtsp', t0, true);
    cam.markRtspFrameReceived(t0 + 500);
    cam.tryUpgradeOrQueueFrigateEvent('motion', '', t0 + 500);
    cam.getEventFiling().beginSnapshotWait();
    cam.completeFrigateEventFiling(t0 + 1000, 15);
    cam.endSession(t0 + 2000, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
    assert.equal(cam.toStatusSummary(t0 + 120000).session_state, 'idle');
    assert.equal(cam.getStoredSessionState(), 'cooldown');
    assert.equal(cam.getEventFiling().peekEffectiveState(t0 + 120000), 'idle');
    assert.equal(cam.getEventLogScope().state, 'cooldown');
    cam.advanceSessionCooldown(t0 + 120000);
    cam.getEventFiling().refresh(t0 + 120000);
    assert.equal(cam.getStoredSessionState(), 'idle');
    assert.equal(cam.getEventLogScope().state, 'idle');

    // 5. canTurnOffStuckIdleLight, shouldStopUnsolicitedVideo, evaluateFrigateHoldOrBackfillPoll,
    //    checkEarlySleepDue, isStartupProbeCaptureComplete, and shouldRefreshOfflineOnView are pure
    cam.applyTelemetryProperties({light: true, battery: 80}, false, t0 + 130000);
    assert.equal(cam.canTurnOffStuckIdleLight(t0 + 270000), true);
    assert.equal(cam.toStatusSummary().telemetry?.light_on, true);
    cam.getTelemetry().clearLightOn();
    assert.equal(cam.toStatusSummary().telemetry?.light_on, false);

    assert.equal(cam.shouldStopUnsolicitedVideo(t0 + 130000, 3000).shouldStop, true);
    assert.equal(cam.shouldStopUnsolicitedVideo(t0 + 130500, 3000).shouldStop, true);
    cam.markUnsolicitedVideoStopped(t0 + 130500);
    assert.equal(cam.shouldStopUnsolicitedVideo(t0 + 131000, 3000).shouldStop, false);

    cam.startStartupProbe();
    cam.beginSession('p2p', t0 + 300000, true);
    cam.getSession().setFirstFrameAt(t0 + 300500);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 303000, 2000), true);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 303100, 2000), true);
    assert.equal(cam.finishStartupProbe(t0 + 303100), true);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 303200, 2000), false);
    cam.endSession(t0 + 303500, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'});

    cam.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false, t0 + 400000);
    assert.equal(cam.shouldRefreshOfflineOnView(t0 + 400000), true);
    assert.equal(cam.shouldRefreshOfflineOnView(t0 + 400100), true);
    cam.getTelemetry().markLowBatteryRefreshedOnView(t0 + 400100);
    assert.equal(cam.shouldRefreshOfflineOnView(t0 + 410000), false);
  });
});

/** @param {Record<string, unknown>} [rawCfg={}] */
function createCameraHarness(rawCfg = {}) {
  let renderCount = 0;
  const cam = new Camera(
    {
      serial: 'T8161T0000000099',
      name: 'coord_cam',
      mode: 'custom',
      use_rtsp: true,
      track_stuck_spotlight: true,
      station_serial: 'T8030P0000000009',
      ...rawCfg,
    },
    {frame: null, lastSeen: ''},
    () => {
      renderCount += 1;
    }
  );
  return {
    cam,
    session: cam.getSession(),
    backfill: cam.getBackfill(),
    frames: cam.getFrames(),
    telemetry: cam.getTelemetry(),
    getRenders: () => renderCount,
  };
}

describe('Camera cross-sub-model coordination', () => {
  it('coordinates RTSP property checks, unexpected RTSP starts, and station sync resets purely', () => {
    // Verify: RTSP property queries and unexpected-RTSP evaluation stay pure until explicit commit methods run.
    const {cam} = createCameraHarness({mode: 'p2p', use_rtsp: false});
    assert.equal(cam.shouldDisableRtspProperty(true), true);
    assert.equal(cam.shouldDisableRtspProperty(true), true);
    assert.equal(cam.hasRtspPropertyChecked(), false);
    cam.setRtspPropertyChecked(true);
    assert.equal(cam.shouldDisableRtspProperty(true), false);

    assert.equal(cam.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    assert.equal(cam.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    cam.markUnexpectedRtspStarted();
    assert.equal(cam.evaluateUnexpectedRtspStart().shouldStopRtsp, false);

    const prevEpoch = cam.getPropertySyncEpoch();
    cam.resetStationSyncFlags();
    assert.equal(cam.getPropertySyncEpoch(), prevEpoch + 1);
    assert.equal(cam.hasRtspPropertyChecked(), false);
  });

  it('manages startup snapshot probes, frame recording, and preempted event re-queue on terminateSession', () => {
    // Verify: startup probe completion is pure until finishStartupProbe, and preempted motion events re-queue cleanly.
    const t0 = 500_000;
    const {cam, session, backfill} = createCameraHarness({mode: 'rtsp', use_rtsp: true});
    assert.equal(cam.requiresStartupSnapshot(), true);
    cam.startStartupProbe();
    assert.equal(cam.requiresStartupSnapshot(), false);

    cam.beginSession('p2p', t0, true);
    const buf = Buffer.alloc(FRAME, 0x33);
    cam.recordDecodedFrame(buf, buf, {now: t0 + 400, lastSeenHm: '09:15', cancelBackfillMs: 5000});
    assert.equal(cam.hasDecodedFrame(), true);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 2500, 2000), true);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 2600, 2000), true);
    assert.equal(cam.finishStartupProbe(t0 + 2600), true);
    assert.equal(cam.isStartupProbeCaptureComplete(t0 + 2700, 2000), false);

    cam.applyMotionTrigger(t0 + 3000, {reason: 'person detected', ms: 30000, evPriority: 200});
    const out = cam.terminateSession(t0 + 5000, 'preempted by sibling', {
      preemptedByViewer: false,
      initiator: 'bridge-arbitrator/higher-priority-event',
    });
    assert.equal(out.closedMode, 'p2p');
    assert.equal(session.isActive(), false);
    assert.equal(backfill.hasPending(), true);
  });

  it('dispatches WakeRequests and orders wanting cameras with motion ahead of viewers', () => {
    // Verify: dispatchCameraWakeRequest routes motion/view kinds and compareWanting ranks motion and priority first.
    const {cam: a, session: aSession} = createCameraHarness({name: 'cam_a', priority: 100});
    const {cam: b, session: bSession} = createCameraHarness({name: 'cam_b', priority: 50});
    const motionOut = WakeAdapters.dispatchCameraWakeRequest(
      b,
      WakeRequest.motion('person', 20000).withInitiator('eufy-event').withPriority(200).build(),
      {now: Date.now(), allCams: [a, b]}
    );
    assert.equal(motionOut.accepted, true);
    const nullWake = /** @type {ReturnType<WakeRequest['build']>} */ (/** @type {unknown} */ (null));
    assert.equal(WakeAdapters.dispatchCameraWakeRequest(a, nullWake, {now: Date.now(), allCams: []}).accepted, false);

    aSession.getHold().setViewSince(2000);
    bSession.getHold().recordMotionTrigger(1000);
    assert.ok(Camera.compareWanting(a, b) > 0, 'Motion camera must sort ahead of viewer-only camera');
  });

  it('short-circuits canTurnOffStuckIdleLight before activity checks when tracking or light is off', (t) => {
    // Verify idle 500ms spotlight check returns false before trigger/backfill inspection unless tracking and light on.
    const disabled = createCameraHarness({track_stuck_spotlight: false});
    disabled.cam.applyTelemetryProperties({light: true}, false, 10_000);
    const disabledTriggerSpy = t.mock.method(disabled.cam, 'hasActiveHardwareTriggers');
    assert.equal(disabled.cam.canTurnOffStuckIdleLight(200_000), false);
    assert.equal(disabledTriggerSpy.mock.callCount(), 0);

    const enabled = createCameraHarness({track_stuck_spotlight: true});
    const enabledTriggerSpy = t.mock.method(enabled.cam, 'hasActiveHardwareTriggers');
    assert.equal(enabled.cam.canTurnOffStuckIdleLight(200_000), false);
    assert.equal(enabledTriggerSpy.mock.callCount(), 0);

    enabled.cam.applyTelemetryProperties({light: true}, false, 10_000);
    assert.equal(enabled.cam.canTurnOffStuckIdleLight(50_000), false);
    assert.equal(enabled.cam.canTurnOffStuckIdleLight(141_000), true);
    assert.equal(enabledTriggerSpy.mock.callCount() >= 2, true);
  });

  it('computes wallclock-aligned backfill and live post-write encoder wake delays', () => {
    // Verify: Camera exposes hasBufferedBackfillFrames and resolveEncoderWakeDelayMs so encoder drain/post-write
    // timers wake on exact wallclock backfill deadlines (10 fps and 15 fps) without premature 62ms off-by-1 drops.
    const {cam} = createCameraHarness({mode: 'backfill', card_show_on_live: false});
    cam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
        },
      },
      10_000
    );
    assert.equal(cam.hasBufferedBackfillFrames(), false);
    assert.equal(cam.resolveEncoderWakeDelayMs(10_005), 0);

    cam.beginBackfillDownload(
      {
        storagePath: '/zx/wake_delay.zxvideo',
        cipherId: 1,
        clipMs: 5000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      10_000
    );
    cam.markP2pVideoPacketReceived(10_050, 15);
    const frame0 = Buffer.alloc(FRAME, 0x21);
    const frame1 = Buffer.alloc(FRAME, 0x22);
    cam.recordDecodedFrame(frame0, frame0, {now: 10_100, lastSeenHm: '12:00'});
    cam.getFrames().writeVideoFrame(frame0, frame0, 10_100);
    cam.bufferDownloadFrame(frame1, 100);
    assert.equal(cam.hasBufferedBackfillFrames(), true);
    // Frame 0 started at 10_100 -> Frame 1 ideal target at 15 fps is 10_167; 3ms after write (10_103), delay is 64ms
    assert.equal(cam.resolveEncoderWakeDelayMs(10_103), 64);
  });

  it('flushes post-drain frameNew immediately without 17ms blackout and honors 10 fps backfill durations', () => {
    // Verify: (1) when Frame 0 decodes while stdin is backpressured, handleEncoderStdinDrain flushes Frame 0
    // immediately on drain (0ms post-drain blackout under CFR grid-snap); (2) 10 fps backfill clips compute 66s
    // Frigate event durations and 10 fps transfer-complete logs even when callers omit liveFps or pass LIVE_FPS (15).
    const {EventEmitter} = require('node:events');
    const {
      configureEncoderHooks,
      pushFrameToEncoder,
      startEncoder,
      stopEncoder,
      stopMediaTickers,
    } = require('../../../src/media/encoder');

    mock.timers.enable({apis: ['setTimeout', 'Date'], now: 10_000});
    /** @type {Uint8Array[]} */
    const writtenFrames = [];
    const fakeStdin = Object.assign(new EventEmitter(), {
      writable: true,
      writableNeedDrain: false,
      /** @param {Uint8Array} chunk */
      write(chunk) {
        writtenFrames.push(chunk);
        this.writableNeedDrain = true;
        return false;
      },
      end() {},
    });
    const fakeAudio = Object.assign(new EventEmitter(), {
      writable: true,
      writableNeedDrain: false,
      write() {
        return true;
      },
      end() {},
    });
    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 7777,
      exitCode: /** @type {number|null} */ (null),
      signalCode: null,
      stdin: fakeStdin,
      stderr: new EventEmitter(),
      stdio: [fakeStdin, null, new EventEmitter(), fakeAudio],
      kill() {
        this.exitCode = 0;
        return true;
      },
    });
    configureEncoderHooks({
      spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => fakeProc)),
    });

    const {cam} = createCameraHarness({mode: 'p2p', use_rtsp: false, card_show_on_live: false});
    try {
      cam.beginSession('p2p', 10_000, true);
      startEncoder(cam);
      // Waking card written at t=10_000 and backpressured stdin
      assert.equal(writtenFrames.length, 1);

      // Frame 0 decodes at t=10_005 while stdin is still backpressured
      mock.timers.tick(5);
      const frame0 = Buffer.alloc(FRAME, 0x5a);
      cam.recordDecodedFrame(frame0, frame0, {now: 10_005, lastSeenHm: '12:00'});
      pushFrameToEncoder(cam, 10_005);
      assert.equal(writtenFrames.length, 1);
      assert.equal(cam.getFrames().isFrameNew(), true);

      // Stdin drains at t=10_010: retired 17ms lastDrainAt blackout flushes Frame 0 immediately on drain
      mock.timers.tick(5);
      assert.equal(cam.shouldDrainEncoderOnReady(10_010), true);
      assert.equal(cam.resolveEncoderWakeDelayMs(10_010), 1);
      fakeStdin.writableNeedDrain = false;
      fakeStdin.emit('drain');
      assert.equal(writtenFrames.length, 2);
      assert.equal(writtenFrames[1], frame0);
      assert.equal(cam.getFrames().isFrameNew(), false);
    } finally {
      stopMediaTickers();
      stopEncoder(cam);
      cam.stopEncoderProcess();
      configureEncoderHooks({spawn: null});
    }

    // 10 fps night-vision backfill clip: 600 packets = 60.0s clip -> 66s Frigate event duration (not 46s)
    const {cam: bfCam} = createCameraHarness({mode: 'backfill', card_show_on_live: false});
    bfCam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
        },
      },
      20_000
    );
    bfCam.beginBackfillDownload(
      {
        storagePath: '/zx/night_600pkts_10fps.zxvideo',
        cipherId: 9,
        clipMs: 15_000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      20_000
    );
    for (let i = 0; i < 600; i++) {
      bfCam.markP2pVideoPacketReceived(20_010, 10);
    }
    const bfFrame0 = Buffer.alloc(FRAME, 0x31);
    const bfFrame1 = Buffer.alloc(FRAME, 0x32);
    bfCam.recordDecodedFrame(bfFrame0, bfFrame0, {now: 20_100, lastSeenHm: '01:00'});
    bfCam.getFrames().writeVideoFrame(bfFrame0, bfFrame0, 20_100);
    bfCam.bufferDownloadFrame(bfFrame1, 1000);

    // Drain at +80ms (20_180): wake delay to 20_200 (+100ms 10 fps target) is 20ms (no rawvideo min-spacing blackout)
    assert.equal(bfCam.resolveEncoderWakeDelayMs(20_180), 20);
    assert.equal(bfCam.canAdvanceDownloadFrame(20_200), true);
    assert.equal(bfCam.shouldWriteEncoderFrame(20_200, {isLive: true, stateChanged: true, inBurst: false}), true);

    assert.equal(bfCam.getEffectiveEventDurationSecs(undefined, 20_100), 66);
    assert.equal(bfCam.getEffectiveEventDurationSecs(15, 20_100), 66);

    // Simulate an earlier initial filing with a 46s window (what hardcoded 15 fps computed for 600 packets: 40 + 6).
    // Both shouldExtendFrigateEvent(now, 15) and shouldExtendFrigateEvent(now) must detect the 66s clip and extend.
    bfCam.tryUpgradeOrQueueFrigateEvent('person', '', 20_100);
    bfCam.getEventFiling().beginSnapshotWait();
    bfCam.getEventFiling().complete(20_900, 46);
    assert.equal(bfCam.getEventFiling().getUntil(), 20_900 + 46_000);
    assert.equal(bfCam.shouldExtendFrigateEvent(20_900, 15), true);
    assert.equal(bfCam.shouldExtendFrigateEvent(20_900), true);

    const extReq = bfCam.tryUpgradeOrQueueFrigateEvent('person', '', 20_900);
    assert.equal(extReq.status, 'queued');
    bfCam.getEventFiling().beginSnapshotWait();
    const filed = bfCam.completeFrigateEventFiling(20_900, 15);
    assert.equal(filed.durationSecs, 66);
    assert.equal(bfCam.getEventFiling().getUntil(), 20_900 + 66_000);
    assert.equal(bfCam.shouldExtendFrigateEvent(20_900, 15), false);
    assert.equal(bfCam.shouldExtendFrigateEvent(20_900), false);

    const remaining = bfCam.markDownloadFinished(21_000);
    const log1 = bfCam.formatBackfillTransferCompleteLog(remaining);
    const log2 = bfCam.formatBackfillTransferCompleteLog(remaining, 15);
    assert.equal(log1.includes('at 10 fps') && log1.includes('estClipDuration=60.0s'), true);
    assert.equal(log2.includes('at 10 fps') && log2.includes('estClipDuration=60.0s'), true);
  });

  it('requires active sustained frames to clear direct RTSP offline and preserves healthy stream drop history', () => {
    // Verify: a 1-frame stall never clears direct RTSP offline and marks link unstable on drop; continuous >=10s
    // video clears offline while fresh, does not clear once frames stall, and is not treated as flapping on late drop.
    const cam = new Camera({
      name: 'direct_stability_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/direct_stability_cam',
      offline_grace_secs: 60,
    });
    const tel = cam.getTelemetry();

    // 1. Trip sustained offline after 60s of unreachable probes.
    cam.beginRtspDirectProbeSession(1000);
    cam.evaluateRtspDirectDrop(1, 'Connection refused', 1000);
    cam.endSession(1000, {hadVideo: false, closedMode: 'rtsp'});
    assert.equal(cam.evaluateSustainedLinkOffline(61_000), true);
    assert.equal(cam.isDeviceOffline(), true);

    // 2. Single decoded frame followed by 10.5s stall must NOT clear offline; 15.5s stall drop keeps link unstable.
    cam.beginRtspDirectProbeSession(100_000);
    cam.markRtspFrameReceived(100_500);
    assert.equal(cam.checkDirectRtspVideoStability(111_000), false);
    assert.equal(cam.evaluateSustainedLinkOffline(111_000), false);
    assert.equal(cam.isDeviceOffline(), true);
    cam.evaluateRtspDirectDrop(null, 'no frames for 15.5s', 116_000);
    cam.endSession(116_000, {hadVideo: true, closedMode: 'rtsp'});
    assert.equal(tel.isTrackingLinkInstability(), true);
    assert.equal(cam.isDeviceOffline(), true);

    // 3. Continuous multi-frame delivery across >=10s clears offline at 10s, and a later stall drop after 60s
    //    healthy streaming does NOT mark the link unstable.
    cam.beginRtspDirectProbeSession(200_000);
    for (let elapsed = 0; elapsed <= 8000; elapsed += 2000) {
      cam.markRtspFrameReceived(200_000 + elapsed);
    }
    assert.equal(cam.isDeviceOffline(), true);
    cam.markRtspFrameReceived(210_000);
    assert.equal(cam.isDeviceOffline(), false);
    assert.equal(tel.isTrackingLinkInstability(), false);

    for (let elapsed = 12_000; elapsed <= 60_000; elapsed += 2000) {
      cam.markRtspFrameReceived(200_000 + elapsed);
    }
    cam.evaluateRtspDirectDrop(null, 'no frames for 15.5s', 275_500);
    cam.endSession(275_500, {hadVideo: true, closedMode: 'rtsp'});
    assert.equal(tel.isTrackingLinkInstability(), false);

    // 4. Starting fresh from online: a 1-frame decode that stalls 15.5s and drops MUST mark link unstable.
    cam.beginRtspDirectProbeSession(300_000);
    cam.markRtspFrameReceived(300_500);
    cam.evaluateRtspDirectDrop(null, 'no frames for 15.5s', 316_000);
    cam.endSession(316_000, {hadVideo: true, closedMode: 'rtsp'});
    assert.equal(tel.isTrackingLinkInstability(), true);

    // 5. Stale frames (>5s since last frame) must NOT clear instability/offline via checkDirectRtspVideoStability.
    cam.beginRtspDirectProbeSession(400_000);
    for (let elapsed = 0; elapsed <= 10_000; elapsed += 2000) {
      cam.markRtspFrameReceived(400_000 + elapsed);
    }
    tel.markLinkUnstable(410_500);
    assert.equal(cam.checkDirectRtspVideoStability(416_000), false);
    assert.equal(tel.isTrackingLinkInstability(), true);
  });

  it('attaches PrivacyMaskTracker lazily only when privacy masks are enabled and queries active overlays', () => {
    // Verify: Camera leaves privacyMasks null when disabled (0 RAM/CPU), instantiates PrivacyMaskTracker when
    // enabled, and exposes hasPrivacyMasks(), getPrivacyMasks(), and hasActivePrivacyOverlay(now).
    const disabledDefaultCam = new Camera({
      serial: 'T8161T0000000101',
      mode: 'rtsp',
    });
    const explicitlyDisabledCam = new Camera({
      name: 'disabled_mask_cam',
      rtsp_url: 'rtsp://192.0.2.60:554/live0',
      mask_tracking: {enabled: false},
      privacy_masks: [{id: 'living_tv', target: 'region', approx_box: [0.2, 0.2, 0.3, 0.3], cover: 'black'}],
    });
    const coveredCfg = {
      name: 'covered_mask_cam',
      rtsp_url: 'rtsp://192.0.2.61:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'region', approx_box: [0.2, 0.2, 0.3, 0.3], cover: 'frost'}],
    };
    const coveredCam = new Camera(coveredCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: createPrivacyMaskTracker(coveredCfg),
    });
    const coverNoneCfg = {
      name: 'cover_none_cam',
      rtsp_url: 'rtsp://192.0.2.62:554/live0',
      mask_tracking: {debug_overlay: 'off'},
      privacy_masks: [{id: 'living_tv', target: 'region', approx_box: [0.2, 0.2, 0.3, 0.3], cover: 'none'}],
    };
    const coverNoneCam = new Camera(coverNoneCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: createPrivacyMaskTracker(coverNoneCfg),
    });

    assert.equal(disabledDefaultCam.hasPrivacyMasks(), false);
    assert.equal(disabledDefaultCam.getPrivacyMasks(), null);
    assert.equal(disabledDefaultCam.hasActivePrivacyOverlay(10_000), false);

    assert.equal(explicitlyDisabledCam.hasPrivacyMasks(), false);
    assert.equal(explicitlyDisabledCam.getPrivacyMasks(), null);
    assert.equal(explicitlyDisabledCam.hasActivePrivacyOverlay(10_000), false);

    assert.equal(coveredCam.hasPrivacyMasks(), true);
    const coveredTracker = coveredCam.getPrivacyMasks();
    assert.ok(coveredTracker instanceof PrivacyMaskTracker);
    assert.equal(coveredCam.hasActivePrivacyOverlay(10_000), true);

    assert.equal(coverNoneCam.hasPrivacyMasks(), true);
    const noneTracker = coverNoneCam.getPrivacyMasks();
    assert.ok(noneTracker instanceof PrivacyMaskTracker);
    assert.equal(coverNoneCam.hasActivePrivacyOverlay(10_000), false);

    // Runtime debug overlay override enables active overlay until its TTL expires.
    noneTracker.setDebugOverlayOverride('outline', 5000, 10_000);
    assert.equal(coverNoneCam.hasActivePrivacyOverlay(12_000), true);
    assert.equal(coverNoneCam.hasActivePrivacyOverlay(15_000), false);
  });

  it(
    'gates live Frigate event renewals on <=5s lead time and suppresses redundant renewals during ' +
      'in-progress Frigate objects while preserving initial filings and upgrades',
    () => {
      // Verify: isFrigateEventRenewalDue, hasInProgressFrigateObject, and tryUpgradeOrQueueFrigateEvent gate live
      // renewals to <=5s before evUntil, suppress post-evUntil renewals while a real Frigate object is in progress,
      // and preserve initial session filings, label upgrades, person attachments, and shouldExtendFrigateEvent.
      const t0 = 1_850_000_000_000;
      const cam = new Camera({
        serial: 'T8161T0000000180',
        name: 'renewal_gate_cam',
        mode: 'rtsp',
        hold_secs: 20,
        frigate_event_secs: 20,
      });

      assert.equal(cam.isFrigateEventRenewalDue(t0), true);
      assert.equal(cam.hasInProgressFrigateObject(t0), false);

      cam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
      cam.beginSession('rtsp', t0, true);
      cam.getSession().setGotVideo(true);

      // Initial event queues even if Frigate already reports an in-progress object before the session filed once.
      cam.evaluateFrigateEventsActivity([{id: 'obj-pre', data: {type: 'object'}, end_time: null}], t0 + 100);
      assert.equal(cam.hasInProgressFrigateObject(t0 + 100), true);
      assert.equal(cam.tryUpgradeOrQueueFrigateEvent('motion', '', t0 + 200).status, 'queued');
      cam.getEventFiling().beginSnapshotWait();
      cam.completeFrigateEventFiling(t0 + 1000, 15);
      // evUntil = t0 + 21_000; extend hold to t0 + 30_000 so shouldExtendFrigateEvent is true.
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 30_000);

      // Clear active object -> renewal still gated while >5s remain on evUntil (t0 + 10_000 => 11s left).
      cam.evaluateFrigateEventsActivity([], t0 + 10_000);
      assert.equal(cam.hasInProgressFrigateObject(t0 + 10_000), false);
      assert.equal(cam.shouldExtendFrigateEvent(t0 + 10_000), true);
      assert.equal(cam.isFrigateEventRenewalDue(t0 + 10_000), false);
      assert.equal(cam.isFrigateEventRenewalDue(t0 + 10_000, 12_000), true);
      assert.equal(cam.tryUpgradeOrQueueFrigateEvent('motion', '', t0 + 10_000).status, 'cooldown');

      // Label upgrade ("motion" -> "person") bypasses the 5s lead gate immediately.
      const upgradeRes = cam.tryUpgradeOrQueueFrigateEvent('person', '', t0 + 10_500);
      assert.equal(upgradeRes.status, 'queued');
      assert.equal(upgradeRes.upgradedLabel, true);
      cam.getEventFiling().beginSnapshotWait();
      cam.completeFrigateEventFiling(t0 + 11_000, 15);
      // evUntil = t0 + 31_000; extend hold to t0 + 45_000.
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 45_000);

      // Inside <=5s lead window with no real Frigate object -> renewal queues.
      assert.equal(cam.isFrigateEventRenewalDue(t0 + 26_000), true);
      assert.equal(cam.tryUpgradeOrQueueFrigateEvent('person', '', t0 + 26_000).status, 'queued');
      cam.getEventFiling().beginSnapshotWait();
      cam.completeFrigateEventFiling(t0 + 26_500, 15);
      // evUntil = t0 + 46_500; extend hold to t0 + 70_000.
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 70_000);

      // Real in-progress object suppresses redundant same-label renewal even AFTER evUntil elapses (t0 + 50_000).
      cam.evaluateFrigateEventsActivity([{id: 'obj-live', data: {type: 'object'}, end_time: null}], t0 + 50_000);
      assert.equal(cam.hasInProgressFrigateObject(t0 + 50_000), true);
      assert.equal(cam.tryUpgradeOrQueueFrigateEvent('person', '', t0 + 50_000).status, 'cooldown');

      // Recognized person attachment ('' -> 'Alice') still bypasses suppression even during in-progress object.
      const faceRes = cam.tryUpgradeOrQueueFrigateEvent('person', 'Alice', t0 + 50_500);
      assert.equal(faceRes.status, 'queued');
      cam.getEventFiling().beginSnapshotWait();
      cam.completeFrigateEventFiling(t0 + 51_000, 15);
      assert.equal(cam.getEventFiling().getPerson(), 'Alice');

      // Once the real object finishes (end_time set), hasInProgressFrigateObject clears immediately.
      cam.evaluateFrigateEventsActivity(
        [{id: 'obj-live', data: {type: 'object'}, end_time: (t0 + 52_000) / 1000}],
        t0 + 53_000
      );
      assert.equal(cam.hasInProgressFrigateObject(t0 + 53_000), false);
    }
  );

  it(
    're-wakes RTSP drops during active api-wake motion holds under end_early=true while respecting ' +
      'stream_max_secs, post-clear motion, view holds, and SLEEP rewake summaries',
    () => {
      // Verify: shouldRewakeRtspOnDrop honors active api-wake motion holds under end_early=true up to
      // stream_max_secs, returns false for view-only api-wake and post-clear Eufy motion, and terminateSession
      // formats ", rewakes=N" in sleepMsg only when N > 0.
      const t0 = 1_860_000_000_000;
      const cam = new Camera({
        serial: 'SN0000000181',
        name: 'api_wake_rewake_cam',
        mode: 'rtsp',
        hold_secs: 20,
        stream_max_secs: 90,
        end_early: true,
      });

      // 1. Cold api-wake (create_event: true, 60s) re-wakes under end_early=true until hold or max_secs expires
      cam.applyMotionTrigger(t0, {reason: 'Motion Sensor (on)', ms: 60_000, initiator: 'api-wake', evPriority: 250});
      cam.beginRtspWakeSession(t0);
      cam.markRtspFrameReceived(t0 + 1000);
      assert.equal(cam.shouldRewakeRtspOnDrop(t0 + 2000), true);
      assert.equal(cam.shouldRewakeRtspOnDrop(t0 + 59_000), true);
      assert.equal(cam.shouldRewakeRtspOnDrop(t0 + 60_000), false);

      // 2. Extend past stream_max_secs (90s) -> max_secs cap still blocks re-wake
      cam.applyMotionTrigger(t0 + 50_000, {
        reason: 'Door Sensor (on)',
        ms: 60_000,
        initiator: 'api-wake',
        evPriority: 250,
      });
      assert.equal(cam.shouldRewakeRtspOnDrop(t0 + 89_000), true);
      assert.equal(cam.shouldRewakeRtspOnDrop(t0 + 90_000), false);

      // 3. Re-wake increments rewakeCount and terminateSession includes ", rewakes=1" before resetting to 0
      cam.beginRtspRewake(t0 + 55_000, 20_000);
      const termWithRewake = cam.terminateSession(t0 + 60_000, 'hold expired', {initiator: 'bridge-timer'});
      assert.equal(termWithRewake.sleepMsg.includes(', rewakes=1,'), true);
      assert.equal(cam.getSession().getRewakeCount(), 0);

      // 4. Subsequent eufy-event cleared then extended by view-only api-wake stays false; 0-rewake SLEEP omits rewakes=
      const t1 = t0 + 100_000;
      cam.applyMotionTrigger(t1, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
      cam.beginRtspWakeSession(t1);
      cam.markRtspFrameReceived(t1 + 1000);
      cam.recordMotionCleared(t1 + 12_000, {eventName: 'motion detected'});
      assert.equal(cam.shouldRewakeRtspOnDrop(t1 + 13_000), false);

      cam.applyViewTrigger(t1 + 14_000, {reason: 'api-view-hold', ms: 60_000, initiator: 'api-wake'});
      assert.equal(cam.shouldRewakeRtspOnDrop(t1 + 15_000), false);

      const termNoRewake = cam.terminateSession(t1 + 20_000, 'eufy ended RTSP livestream', {
        initiator: 'eufy/rtsp-end',
      });
      assert.equal(termNoRewake.sleepMsg.includes('rewakes='), false);
    }
  );

  it('refuses external P2P adoption when a sibling holds the station P2P live or backfill slot', () => {
    // Verify: findStationP2pOccupant and adoptExternalP2pWake reject external P2P adoption when a sibling on the
    // same HomeBase occupies P2P live or in-transfer backfill, while allowing RTSP, draining tail, and other stations.
    const t0 = 1_870_000_000_000;
    const cam1 = new Camera({
      serial: 'SN0000000201',
      name: 'hb1_cam1',
      mode: 'p2p',
      station_serial: 'HB0000000200',
    });
    const cam2 = new Camera({
      serial: 'SN0000000202',
      name: 'hb1_cam2',
      mode: 'p2p',
      station_serial: 'HB0000000200',
    });
    const rtspSibling = new Camera({
      serial: 'SN0000000203',
      name: 'hb1_rtsp',
      mode: 'rtsp',
      station_serial: 'HB0000000200',
    });
    const otherStationCam = new Camera({
      serial: 'SN0000000204',
      name: 'hb2_cam1',
      mode: 'p2p',
      station_serial: 'HB0000000201',
    });
    const allCams = [cam1, cam2, rtspSibling, otherStationCam];

    // Free station: no occupant.
    assert.equal(cam2.findStationP2pOccupant(allCams), null);

    // Sibling in RTSP or on another HomeBase does not block P2P adoption.
    rtspSibling.beginSession('rtsp', t0, true);
    otherStationCam.beginSession('p2p', t0, true);
    assert.equal(cam2.findStationP2pOccupant(allCams), null);

    // Sibling in active P2P live session blocks adoption on HB1.
    cam1.beginSession('p2p', t0, true);
    assert.equal(cam2.findStationP2pOccupant(allCams), cam1);
    assert.equal(cam2.adoptExternalP2pWake(t0 + 5000, 3000, allCams), false);
    assert.equal(cam2.isSessionActive(), false);
    // 2-arg legacy call remains backwards compatible when no allCams list is supplied.
    assert.equal(otherStationCam.isSessionActive(), true);
    cam1.endSession(t0 + 6000, {hadVideo: false, closedMode: 'p2p'});

    // Sibling in in-transfer backfill download blocks adoption until downloadFinished=true.
    cam1.beginBackfillDownload(
      {
        storagePath: '/zx/sib.zxvideo',
        cipherId: 1,
        clipMs: 10_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      t0 + 7000
    );
    assert.equal(cam2.findStationP2pOccupant(allCams), cam1);
    assert.equal(cam2.adoptExternalP2pWake(t0 + 8000, 3000, allCams), false);

    // Once transfer completes (RAM tail drain), station P2P slot is released and cam2 can adopt.
    cam1.markDownloadFinished(t0 + 9000);
    assert.equal(cam2.findStationP2pOccupant(allCams), null);
    assert.equal(cam2.adoptExternalP2pWake(t0 + 10_000, 3000, allCams), true);
    assert.equal(cam2.isSessionActive(), true);
    cam2.endSession(t0 + 11_000, {hadVideo: false, closedMode: 'p2p'});

    // 2-arg call without allCams still works cleanly.
    assert.equal(cam2.adoptExternalP2pWake(t0 + 15_000, 3000), true);
    assert.equal(cam2.isSessionActive(), true);
  });

  it('covers Camera facade methods for backfill selection, offline seed, probes, API errors, and wakes', () => {
    // Verify: static backfill selectors rank priority cleanly, isActivelyStreamingForViewer excludes passive direct
    // probes, scheduleOfflineSeedStop runs expiry, expireBlockedMotionHold clears newer motion only when preemption
    // is disabled, promoteStartupProbeToViewerWake requires waking viewers, toApiWakeErrorResponse formats errors,
    // acceptBackfillDecodedFrame decimates above 15 fps, and adoptExternalWake enforces mode/allow guards.
    mock.timers.enable({apis: ['setTimeout']});
    const t0 = 1_900_000_000_000;

    // 1. Camera.selectReadyBackfillCam and Camera.selectQueryableBackfillCam
    const bfLow = new Camera({serial: 'T8214T0000000301', name: 'bf_low', mode: 'backfill', priority: 10});
    const bfHigh = new Camera({serial: 'T8214T0000000302', name: 'bf_high', mode: 'backfill', priority: 200});
    bfLow.queueEventBackfill(t0, {eventName: 'motion detected', recordingActive: false});
    bfHigh.queueEventBackfill(t0, {eventName: 'person detected', recordingActive: false});
    assert.equal(
      Camera.selectQueryableBackfillCam([bfLow, bfHigh], [bfLow, bfHigh], {
        now: t0 + 10_000,
        minEventAgeMs: 5000,
        queryCooldownMs: 4000,
        delayMs: 0,
        stationLastQueryAt: 0,
      }),
      bfHigh
    );
    assert.equal(
      Camera.selectQueryableBackfillCam([bfLow, bfHigh], [bfLow, bfHigh], {
        now: t0 + 10_000,
        minEventAgeMs: 5000,
        queryCooldownMs: 4000,
        delayMs: 0,
        stationLastQueryAt: t0 + 9_000,
      }),
      undefined,
      'station query cooldown blocks non-urgent backfill queries'
    );
    assert.equal(
      bfLow.getBackfill().tryMatchCandidate({storagePath: '/low.zxvideo', cipherId: 1, clipMs: t0 + 1000}),
      true
    );
    assert.equal(
      bfHigh.getBackfill().tryMatchCandidate({storagePath: '/high.zxvideo', cipherId: 2, clipMs: t0 + 1000}),
      true
    );
    assert.equal(
      Camera.selectReadyBackfillCam([bfLow, bfHigh], [bfLow, bfHigh], {now: t0 + 10_000, delayMs: 0}),
      bfHigh
    );

    // 2. isActivelyStreamingForViewer excludes passive direct-RTSP probes
    const direct = new Camera({name: 'viewer_direct', rtsp_url: 'rtsp://127.0.0.1:8554/viewer_direct'});
    assert.equal(direct.isActivelyStreamingForViewer(), false);
    direct.prepareRtspDirectStart(t0);
    assert.equal(direct.isActivelyStreamingForViewer(), false);
    direct.promotePassiveRtspDirectProbeToViewer(t0 + 100);
    assert.equal(direct.isActivelyStreamingForViewer(), true);
    assert.equal(direct.toApiWakeErrorResponse('unsupported').status, 'unsupported');
    assert.equal(direct.toApiWakeErrorResponse('offline', 'device offline').error, 'device offline');

    // 3. scheduleOfflineSeedStop fires once after duration
    let seedFired = 0;
    bfLow.scheduleOfflineSeedStop(250, () => {
      seedFired += 1;
    });
    assert.equal(bfLow.isSeedingOfflineSnapshot(), true);
    mock.timers.tick(250);
    assert.equal(seedFired, 1);
    assert.equal(bfLow.isSeedingOfflineSnapshot(), false);

    // 4. expireBlockedMotionHold clears newer blocked motion when preemptEnabled=false
    const activeCam = new Camera({serial: 'T8161T0000000303', name: 'active_cam', mode: 'p2p'});
    const blockedCam = new Camera({serial: 'T8161T0000000304', name: 'blocked_cam', mode: 'p2p'});
    activeCam.getSession().getHold().recordMotionTrigger(t0);
    blockedCam.applyMotionTrigger(t0 + 1000, {reason: 'motion detected', ms: 30_000, evPriority: 50});
    blockedCam.expireBlockedMotionHold(activeCam, true);
    assert.equal(blockedCam.getMotionUntil(), t0 + 31_000);
    blockedCam.expireBlockedMotionHold(activeCam, false);
    assert.equal(blockedCam.getMotionUntil(), 0);

    // 5. promoteStartupProbeToViewerWake promotes only when a waking viewer exists
    blockedCam.startStartupProbe();
    assert.equal(blockedCam.promoteStartupProbeToViewerWake(), false);
    blockedCam.setViewerWakingStatus('v1', true);
    assert.equal(blockedCam.promoteStartupProbeToViewerWake(), true);

    // 6. acceptBackfillDecodedFrame decimates 30 fps source clips while keeping Frame 0
    bfHigh.beginBackfillDownload(
      {
        storagePath: '/high.zxvideo',
        cipherId: 2,
        clipMs: t0 + 1000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      t0 + 20_000
    );
    bfHigh.markP2pVideoPacketReceived(t0 + 20_050, 30);
    bfHigh.markP2pVideoPacketReceived(t0 + 20_060, 30);
    bfHigh.markP2pVideoPacketReceived(t0 + 20_070, 30);
    assert.equal(bfHigh.acceptBackfillDecodedFrame(), true);
    bfHigh.recordDecodedFrame(Buffer.alloc(FRAME, 0x11), Buffer.alloc(FRAME, 0x11), {
      now: t0 + 20_100,
      lastSeenHm: '12:00',
    });
    assert.equal(bfHigh.acceptBackfillDecodedFrame(), false);
    assert.equal(bfHigh.acceptBackfillDecodedFrame(), true);

    // 7. adoptExternalWake enforces allowed flag and RTSP capability / backfill-only guards
    assert.equal(activeCam.adoptExternalWake(false, 'p2p', t0), false);
    assert.equal(activeCam.adoptExternalWake(true, 'rtsp', t0), false, 'non-RTSP camera refuses RTSP external wake');
    assert.equal(bfLow.adoptExternalWake(true, 'rtsp', t0), false, 'backfill-only camera refuses RTSP external wake');
    assert.equal(activeCam.adoptExternalWake(true, 'p2p', t0), true);
    assert.equal(activeCam.getWakeInitiator(), 'eufy-ws');
    assert.equal(activeCam.isSessionActive(), true);
  });

  it('short-circuits cancelBackfillIfLiveConfirmed when no cancellable pending job exists', () => {
    // Verify: returns false without pending job, for urgent backfill tests, and during download playback.
    const t0 = 1_700_000_000_000;
    const cam = new Camera({serial: 'T8161T0000000399', name: 'cancel_guard_cam', mode: 'p2p'});
    cam.beginSession('p2p', t0, true);
    cam.markP2pVideoPacketReceived(t0 + 100);
    assert.equal(cam.cancelBackfillIfLiveConfirmed(t0 + 30_000, 1000), false);

    cam.getBackfill().prepareSigUsr1Test(t0 + 1000);
    assert.equal(cam.cancelBackfillIfLiveConfirmed(t0 + 30_000, 1000), false);

    cam.beginBackfillDownload(
      {
        storagePath: '/urgent.zxvideo',
        cipherId: 3,
        clipMs: t0 + 1000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      t0 + 2000
    );
    assert.equal(cam.cancelBackfillIfLiveConfirmed(t0 + 30_000, 1000), false);
  });

  it('exposes getAudioQueue byte queries and awaits encoder exit from stopEncoderProcess', async () => {
    // Verify: getAudioQueue().getQueuedBytes() tracks queued PCM bytes across append/consume/detach without direct
    // field access, and stopEncoderProcess() clears offline seed timers and returns a Promise resolving on exit.
    const {EventEmitter} = require('node:events');
    const cam = new Camera({serial: 'T8161T0000000401', name: 'enc_stop_cam', mode: 'rtsp'});

    assert.equal(cam.getAudioQueue().getQueuedBytes(), 0);
    cam.appendAudioChunk(Buffer.alloc(2048, 1), 8192);
    assert.equal(cam.getAudioQueue().getQueuedBytes(), 2048);
    cam.consumeAudioChunk(512, Buffer.alloc(512));
    assert.equal(cam.getAudioQueue().getQueuedBytes(), 1536);
    cam.detachDecoder();
    assert.equal(cam.getAudioQueue().getQueuedBytes(), 0);

    cam.scheduleOfflineSeedStop(5000, () => {});
    assert.equal(cam.isSeedingOfflineSnapshot(), true);

    let killedWith = '';
    const fakeEnc = Object.assign(new EventEmitter(), {
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {NodeJS.Signals|null} */ (null),
      stdin: {writable: false, writableNeedDrain: false, write: () => true, end() {}},
      kill(/** @type {NodeJS.Signals|number} */ sig = 'SIGTERM') {
        killedWith = String(sig);
        return true;
      },
    });
    cam.attachEncoder(fakeEnc, 1000);

    let settled = false;
    const stopPromise = cam.stopEncoderProcess();
    assert.equal(cam.isSeedingOfflineSnapshot(), false, 'stopEncoderProcess must clear active offline seed timer');
    assert.ok(stopPromise instanceof Promise, 'stopEncoderProcess must return a Promise<void>');
    void stopPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(killedWith, 'SIGTERM');
    assert.equal(settled, false, 'stopEncoderProcess Promise must wait until encoder process closes');

    fakeEnc.exitCode = 0;
    fakeEnc.emit('close', 0, null);
    await stopPromise;
    assert.equal(settled, true);
  });

  it('composes PtzState via getPtz() and shields sleeping snapshots from mid-pan motion blur until settled', () => {
    const prePanSnapshot = Buffer.alloc(FRAME, 0x22);
    const blurredPanFrame = Buffer.alloc(FRAME, 0x77);
    const settledSharpFrame = Buffer.alloc(FRAME, 0xaa);
    const cam = new Camera(
      {serial: 'SN0000000001', name: 'patio_ptz', mode: 'p2p', ptz: {enabled: true, home_preset: 1}},
      {frame: prePanSnapshot, lastSeen: '10:00'}
    );

    assert.equal(cam.getPtz().isSupported(), true);
    assert.equal(cam.getPtz().getHomePreset(), 1);

    cam.beginSession('p2p', 1000, true);
    const slot0 = cam.getFrames().acquireNextLiveFrameSlot(prePanSnapshot);
    cam.recordDecodedFrame(slot0, slot0, {now: 1100});
    assert.equal(cam.getFrames().getLastFrame()?.[0], 0x22);

    // Start PTZ move and decode multiple mid-pan frames across both ring slots.
    cam.getPtz().markMoveStarted('left', 1200);
    const slot1 = cam.getFrames().acquireNextLiveFrameSlot(blurredPanFrame);
    cam.recordDecodedFrame(slot1, slot1, {now: 1300});
    const slot2 = cam.getFrames().acquireNextLiveFrameSlot(blurredPanFrame);
    cam.recordDecodedFrame(slot2, slot2, {now: 1400});
    assert.equal(
      cam.getFrames().getLastFrame()?.[0],
      0x22,
      'lastFrame must retain clean pre-pan snapshot across ring wrap while PTZ is moving'
    );

    cam.getPtz().markMoveStopped(1500, 1500);
    const slot3 = cam.getFrames().acquireNextLiveFrameSlot(blurredPanFrame);
    cam.recordDecodedFrame(slot3, slot3, {now: 2500});
    assert.equal(
      cam.getFrames().getLastFrame()?.[0],
      0x22,
      'lastFrame must continue retaining pre-pan snapshot while inside 1500ms mechanical settle window'
    );

    // Once mechanical settle window expires, next decoded frame refreshes clean lastFrame and clears dirty flag.
    const slot4 = cam.getFrames().acquireNextLiveFrameSlot(settledSharpFrame);
    cam.recordDecodedFrame(slot4, slot4, {now: 3100});
    assert.equal(cam.getFrames().getLastFrame()?.[0], 0xaa);
    assert.equal(cam.getPtz().isPostMoveSnapshotDirty(), false);

    // If session ends mid-pan before settling finishes, terminateSession preserves clean lastFrame.
    cam.getPtz().markMoveStarted('right', 4000);
    const slot5 = cam.getFrames().acquireNextLiveFrameSlot(blurredPanFrame);
    cam.recordDecodedFrame(slot5, slot5, {now: 4100});
    cam.terminateSession(4200, 'viewer_closed');
    assert.equal(cam.getFrames().getLastFrame()?.[0], 0xaa);
  });

  it('Verify: enforces D5 unsupported explicit mode Disconnected, D7 one-time tuning WARN, and hybrid PTZ', () => {
    const {log} = require('../../../src/infra/logger');
    /** @type {string[]} */
    const errors = [];
    /** @type {string[]} */
    const warns = [];
    const origError = log.error;
    const origWarn = log.warn;
    log.error = (_scope, ...args) => errors.push(args.join(' '));
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      const bfCam = new Camera({serial: 'SN0000003001', name: 'bf_unsupported', mode: 'backfill'});
      const autoCam = new Camera({serial: 'SN0000003002', name: 'auto_healthy'});
      const rtspCam = new Camera({serial: 'SN0000003003', name: 'rtsp_unsupported', mode: 'rtsp'});

      // D5: explicit unsupported mode marks only that camera Disconnected with loud [ERROR]
      bfCam.evaluateAdapterModeSupport({supportsBackfillQuery: false, supportsRtsp: true});
      bfCam.evaluateAdapterModeSupport({supportsBackfillQuery: false, supportsRtsp: true});
      assert.equal(bfCam.hasServiceDisruption(), true);
      assert.equal(bfCam.toStatusSummary(5000).status, 'disconnected');
      assert.equal(bfCam.toStatusSummary(5000).disrupted, true);
      assert.match(
        String(bfCam.toStatusSummary(5000).unsupported_mode_reason),
        /mode="backfill".*supportsBackfillQuery/
      );
      assert.equal(bfCam.prepareCardRenderContext().asleepTitle, 'Disconnected');
      assert.equal(autoCam.hasServiceDisruption(), false);
      assert.equal(
        errors.filter((m) => m.includes('mode="backfill"') && m.includes('supportsBackfillQuery')).length,
        1
      );

      rtspCam.evaluateAdapterModeSupport({supportsBackfillQuery: true, supportsRtsp: false});
      assert.equal(rtspCam.hasServiceDisruption(), true);
      assert.match(String(rtspCam.toStatusSummary(5000).unsupported_mode_reason), /mode="rtsp".*supportsRtsp/);

      // Auto mode is never marked Disconnected by missing adapter capabilities
      autoCam.evaluateAdapterModeSupport({supportsBackfillQuery: false, supportsRtsp: false});
      assert.equal(autoCam.hasServiceDisruption(), false);

      // D7: unsupported opted-in tuning logs one-time [WARN] and keeps camera streaming-healthy
      autoCam.warnUnsupportedTuningOnce('power_mode', 'supportsPowerModeSync');
      autoCam.warnUnsupportedTuningOnce('power_mode', 'supportsPowerModeSync');
      assert.equal(autoCam.hasServiceDisruption(), false);
      assert.equal(warns.filter((m) => m.includes('power_mode') && m.includes('supportsPowerModeSync')).length, 1);
    } finally {
      log.error = origError;
      log.warn = origWarn;
    }

    // Hybrid direct rtsp_url + explicit serial PTZ camera stays direct RTSP while exposing Eufy PTZ
    const hybridCam = new Camera({
      name: 'nursery_hybrid',
      serial: 'T8352P0000003010',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, step_ms: 600},
    });
    assert.equal(hybridCam.isRtspDirect(), true);
    assert.equal(hybridCam.usesEufyWs(), false);
    assert.equal(hybridCam.usesEufyPtz(), true);
    assert.equal(hybridCam.getPtz().isSupported(), true);
    assert.notEqual(hybridCam.toStatusSummary(5000).ptz, null);
    assert.notEqual(hybridCam.toConfigSummary().ptz, null);

    // D6 (T8030 removal): resolveHomeBaseStationSerial uses first non-empty sibling station without T8030 preference
    const camWithoutStation = new Camera({serial: 'SN0000003020', name: 'no_st'});
    const camAltStation = new Camera({serial: 'SN0000003021', name: 'alt_st', station_serial: 'ST9999000001'});
    const camHb3 = new Camera({serial: 'SN0000003022', name: 'hb3_st', station_serial: 'T8030P000001'});
    assert.equal(
      camWithoutStation.resolveHomeBaseStationSerial([camWithoutStation, camAltStation, camHb3]),
      'ST9999000001'
    );
  });

  it('Verify D9: adoptExternalWake uses cfg.eufy_adapter as wake initiator', () => {
    const {withModuleStubs} = require('../../helpers/fresh-modules');
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const cameraPath = require.resolve('../../../src/domain/camera');
    const policiesPath = require.resolve('../../../src/domain/camera/camera-policies');
    const t0 = 100_000;

    withModuleStubs(
      {
        [configPath]: {
          ...realConfig,
          cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
        },
      },
      () => {
        const {Camera: FreshCamera} = require('../../../src/domain/camera');
        const cam = new FreshCamera({serial: 'SN0000003030', name: 'sdk_ext_cam', mode: 'p2p'});
        assert.equal(cam.adoptExternalWake(true, 'p2p', t0), true);
        assert.equal(cam.getWakeInitiator(), 'eufy-sdk');
      },
      {unload: [cameraPath, policiesPath]}
    );
  });

  it('Verify: auto-mode camera falls back to p2p when adapter reports supportsRtsp false', () => {
    const autoCam = new Camera({serial: 'SN0000003040', name: 'auto_no_rtsp_adapter', mode: 'auto'});
    autoCam.evaluateAdapterModeSupport({supportsBackfillQuery: true, supportsRtsp: false});
    assert.equal(autoCam.hasServiceDisruption(), false);
    assert.equal(autoCam.updateDiscoveredRtspConfig('ST0000003040', 'rtsp://192.0.2.20/live0', true), false);
    assert.equal(autoCam.isRtspCapable(), false);
    assert.equal(autoCam.shouldEnableRtspProperty(false), false);

    const enabledCam = new Camera({serial: 'SN0000003041', name: 'auto_with_rtsp_adapter', mode: 'auto'});
    enabledCam.evaluateAdapterModeSupport({supportsBackfillQuery: true, supportsRtsp: true});
    assert.equal(enabledCam.updateDiscoveredRtspConfig('ST0000003041', 'rtsp://192.0.2.21/live0', true), true);
    assert.equal(enabledCam.isRtspCapable(), true);
    assert.equal(enabledCam.shouldEnableRtspProperty(false), true);
  });
});
