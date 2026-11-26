/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-coordinator.js cross-sub-model runtime coordination and CQS contracts.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {FRAME, COOLDOWN_MS, resolveCameraConfig} = require('../../../src/config');
const {StatusCard} = require('../../../src/domain/status-card');
const {Telemetry} = require('../../../src/domain/telemetry');
const {IdleRadioGuard} = require('../../../src/domain/camera/idle-radio-guard');
const {BackfillState} = require('../../../src/domain/camera/backfill-state');
const {HardwareTriggerLedger} = require('../../../src/domain/camera/hardware-trigger-ledger');
const {SessionLifecycle} = require('../../../src/domain/camera/session-lifecycle');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {FrigateActivityTracker} = require('../../../src/domain/camera/frigate-activity');
const {WakeScheduler, WakeRequest} = require('../../../src/domain/camera/wake-scheduler');
const {FrigateEventFiling} = require('../../../src/domain/camera/frigate-event-filing');
const {OfflineState} = require('../../../src/domain/camera/offline-state');
const {FramePipeline} = require('../../../src/domain/camera/frame-pipeline');
const {AudioQueue} = require('../../../src/domain/camera/audio-queue');
const {ViewerSet} = require('../../../src/domain/camera/viewer-set');
const {CameraCoordinator} = require('../../../src/domain/camera/camera-coordinator');

/** @param {Record<string, unknown>} [rawCfg={}] */
function createCoordinatorHarness(rawCfg = {}) {
  const resolvedCfg = resolveCameraConfig({
    serial: 'T8161T0000000099',
    name: 'coord_cam',
    mode: 'custom',
    use_rtsp: true,
    track_stuck_spotlight: true,
    station_serial: 'T8030P0000000009',
    ...rawCfg,
  });
  const card = new StatusCard(resolvedCfg);
  const telemetry = new Telemetry(resolvedCfg, '', resolvedCfg.timers);
  const radioGuard = new IdleRadioGuard({trackStuckSpotlight: resolvedCfg.trackStuckSpotlight});
  const backfill = new BackfillState({
    name: resolvedCfg.name,
    priority: resolvedCfg.priority,
    holdMs: resolvedCfg.timers.holdMs,
    alwaysBackfill: Boolean(resolvedCfg.timers.alwaysBackfill),
    backfillDownloads: Boolean(resolvedCfg.timers.backfillDownloads),
  });
  const hardwareTriggers = new HardwareTriggerLedger();
  const sessionLifecycle = new SessionLifecycle(COOLDOWN_MS);
  const frigateActivity = new FrigateActivityTracker();
  const wake = new WakeScheduler();
  const eventFiling = new FrigateEventFiling();
  const offline = new OfflineState();
  const frames = new FramePipeline({initialSnapshot: null, useHwaccel: false});
  const audioQueue = new AudioQueue(3200);
  const viewerSet = new ViewerSet();
  /** @type {CameraCoordinator|null} */
  let coordinator = null;
  const session = new StreamSession({
    directRtsp: Boolean(resolvedCfg.rtsp_url),
    timers: resolvedCfg.timers,
    shouldLetEufyDecideEnd: () => (coordinator ? coordinator.shouldLetEufyDecideEnd() : true),
  });
  let renderCount = 0;
  const builtCoordinator = new CameraCoordinator({
    resolvedCfg,
    explicitUseRtsp: Boolean(rawCfg.use_rtsp === true),
    doorbell: resolvedCfg.serial.startsWith('T8214'),
    initialSnapshot: null,
    card,
    telemetry,
    radioGuard,
    backfill,
    hardwareTriggers,
    sessionLifecycle,
    session,
    frigateActivity,
    wake,
    eventFiling,
    offline,
    frames,
    audioQueue,
    viewerSet,
    onRenderCards: () => {
      renderCount += 1;
    },
  });
  coordinator = builtCoordinator;
  return {
    coordinator: builtCoordinator,
    session,
    sessionLifecycle,
    backfill,
    frames,
    telemetry,
    wake,
    viewerSet,
    getRenders: () => renderCount,
  };
}

describe('CameraCoordinator', () => {
  it('coordinates RTSP property checks, unexpected RTSP starts, and station sync resets purely', () => {
    // Verify: RTSP property queries and unexpected-RTSP evaluation stay pure until explicit commit methods run.
    const {coordinator} = createCoordinatorHarness({mode: 'p2p', use_rtsp: false});
    assert.equal(coordinator.shouldDisableRtspProperty(true), true);
    assert.equal(coordinator.shouldDisableRtspProperty(true), true);
    assert.equal(coordinator.hasRtspPropertyChecked(), false);
    coordinator.setRtspPropertyChecked(true);
    assert.equal(coordinator.shouldDisableRtspProperty(true), false);

    assert.equal(coordinator.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    assert.equal(coordinator.evaluateUnexpectedRtspStart().shouldStopRtsp, true);
    coordinator.markUnexpectedRtspStarted();
    assert.equal(coordinator.evaluateUnexpectedRtspStart().shouldStopRtsp, false);

    const prevEpoch = coordinator.getPropertySyncEpoch();
    coordinator.resetStationSyncFlags();
    assert.equal(coordinator.getPropertySyncEpoch(), prevEpoch + 1);
    assert.equal(coordinator.hasRtspPropertyChecked(), false);
  });

  it('manages startup snapshot probes, frame recording, and preempted event re-queue on terminateSession', () => {
    // Verify: startup probe completion is pure until finishStartupProbe, and preempted motion events re-queue cleanly.
    const t0 = 500_000;
    const {coordinator, session, backfill} = createCoordinatorHarness({mode: 'rtsp', use_rtsp: true});
    assert.equal(coordinator.requiresStartupSnapshot(), true);
    coordinator.startStartupProbe();
    assert.equal(coordinator.requiresStartupSnapshot(), false);

    coordinator.beginSession('p2p', t0, true);
    const buf = Buffer.alloc(FRAME, 0x33);
    coordinator.recordDecodedFrame(buf, buf, {now: t0 + 400, lastSeenHm: '09:15', cancelBackfillMs: 5000});
    assert.equal(coordinator.hasDecodedFrame(), true);
    assert.equal(coordinator.isStartupProbeCaptureComplete(t0 + 2500, 2000), true);
    assert.equal(coordinator.isStartupProbeCaptureComplete(t0 + 2600, 2000), true);
    assert.equal(coordinator.finishStartupProbe(t0 + 2600), true);
    assert.equal(coordinator.isStartupProbeCaptureComplete(t0 + 2700, 2000), false);

    coordinator.applyMotionTrigger(t0 + 3000, {reason: 'person detected', ms: 30000, evPriority: 200});
    const out = coordinator.terminateSession(t0 + 5000, 'preempted by sibling', {
      preemptedByViewer: false,
      initiator: 'bridge-arbitrator/higher-priority-event',
      endFn: (effNow, endOpts) => coordinator.endSession(effNow, endOpts, () => {}),
      clearOfflineViewersFn: () => {},
    });
    assert.equal(out.closedMode, 'p2p');
    assert.equal(session.isActive(), false);
    assert.equal(backfill.hasPending(), true);
  });

  it('dispatches WakeRequests and orders wanting entries with motion ahead of viewers', () => {
    // Verify: static dispatchWakeRequest routes motion/view kinds and compareWanting ranks motion and priority first.
    /** @type {Array<[string, string, number, string, number]>} */
    const calls = [];
    const motionOut = CameraCoordinator.dispatchWakeRequest(
      WakeRequest.motion('person', 20000).withInitiator('eufy-event').withPriority(200).build(),
      {
        onMotion: (r) => {
          calls.push(['motion', r.reason, r.durationMs, r.initiator, r.priority]);
          return {shouldLog: true, isDebug: false, message: 'm'};
        },
        onView: () => ({shouldLog: false, isDebug: false, message: ''}),
      }
    );
    assert.equal(motionOut.accepted, true);
    assert.deepEqual(calls, [['motion', 'person', 20000, 'eufy-event', 200]]);
    const emptyHandlers = {
      onMotion: () => ({shouldLog: false, isDebug: false, message: ''}),
      onView: () => ({shouldLog: false, isDebug: false, message: ''}),
    };
    const nullWake = /** @type {ReturnType<WakeRequest['build']>} */ (/** @type {unknown} */ (null));
    assert.equal(CameraCoordinator.dispatchWakeRequest(nullWake, emptyHandlers).accepted, false);

    const a = createCoordinatorHarness({name: 'cam_a'});
    const b = createCoordinatorHarness({name: 'cam_b'});
    a.session.setViewSince(2000);
    b.session.setLastMotionAt(1000);
    const cmp = CameraCoordinator.compareWanting(
      {motion: false, prio: 100, session: a.session},
      {motion: true, prio: 50, session: b.session}
    );
    assert.ok(cmp > 0, 'Motion entry must sort ahead of viewer-only entry');
  });

  it('short-circuits canTurnOffStuckIdleLight before activity checks when tracking or light is off', (t) => {
    // Verify idle 500ms spotlight check returns false before trigger/backfill inspection unless tracking and light on.
    const disabled = createCoordinatorHarness({track_stuck_spotlight: false});
    disabled.coordinator.applyTelemetryProperties({light: true}, false, 10_000);
    const disabledTriggerSpy = t.mock.method(disabled.coordinator, 'hasActiveHardwareTriggers');
    assert.equal(disabled.coordinator.canTurnOffStuckIdleLight(200_000), false);
    assert.equal(disabledTriggerSpy.mock.callCount(), 0);

    const enabled = createCoordinatorHarness({track_stuck_spotlight: true});
    const enabledTriggerSpy = t.mock.method(enabled.coordinator, 'hasActiveHardwareTriggers');
    assert.equal(enabled.coordinator.canTurnOffStuckIdleLight(200_000), false);
    assert.equal(enabledTriggerSpy.mock.callCount(), 0);

    enabled.coordinator.applyTelemetryProperties({light: true}, false, 10_000);
    assert.equal(enabled.coordinator.canTurnOffStuckIdleLight(50_000), false);
    assert.equal(enabled.coordinator.canTurnOffStuckIdleLight(141_000), true);
    assert.equal(enabledTriggerSpy.mock.callCount() >= 2, true);
  });
});
