/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Camera cross-sub-model runtime coordination and CQS contracts.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {FRAME} = require('../../../src/config');
const {Camera, WakeRequest} = require('../../../src/domain/camera');
const {WakeAdapters} = require('../../../src/domain/camera/wake-scheduler');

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

    aSession.setViewSince(2000);
    bSession.setLastMotionAt(1000);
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
});
