// Verify: /api/wake status tokens, HTTP response builders, hold-duration clamping, and camera token matching in
// src/domain/camera/camera-wake-responses.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-wake-responses.js pure /api/wake response builders and token matching.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {
  API_WAKE_STATUSES,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
  resolveApiWakeDurationSecs,
  matchesCameraToken,
  CameraWakeResponses,
} = require('../../../../src/domain/camera/camera-wake-responses');
const {Camera} = require('../../../../src/domain/camera');

describe('camera-wake-responses pure helpers', () => {
  it('builds frozen /api/wake success and error envelopes and resolves active/fallback modes', () => {
    // Verify: buildApiWakeResponse and buildApiWakeErrorResponse return frozen DTOs and resolveApiWakeMode covers
    // active mode override plus rtsp/p2p capability fallbacks.
    assert.equal(resolveApiWakeMode('download', true), 'download');
    assert.equal(resolveApiWakeMode('', false), 'p2p');
    const meta = {name: 'front', title: 'Front Door', mode: resolveApiWakeMode('', true)};
    assert.equal(meta.mode, 'rtsp');
    const okRes = buildApiWakeResponse(meta, API_WAKE_STATUSES.WAKING, {durationMs: 20400, delayMs: 250});
    assert.equal(Object.isFrozen(okRes), true);
    assert.deepEqual(okRes, {
      camera: 'front',
      title: 'Front Door',
      status: 'waking',
      mode: 'rtsp',
      hold_secs: 20,
      delay_ms: 250,
    });
    const err = buildApiWakeErrorResponse(meta, API_WAKE_STATUSES.UNSUPPORTED);
    assert.equal(Object.isFrozen(err), true);
    assert.equal(err.status, 'unsupported');
    assert.equal(err.hold_secs, 0);
    assert.match(err.error, /Direct rtsp_url/);

    const customErr = buildApiWakeErrorResponse(meta, API_WAKE_STATUSES.OFFLINE, 'Camera battery depleted');
    assert.equal(Object.isFrozen(customErr), true);
    assert.equal(customErr.status, 'offline');
    assert.equal(customErr.error, 'Camera battery depleted');
  });

  it('clamps /api/wake hold durations strictly and matches camera target tokens', () => {
    // Verify: resolveApiWakeDurationSecs rejects blank, boolean, array, and non-finite inputs while clamping valid
    // numbers and numeric strings, and matchesCameraToken matches name, serial, and slugified title.
    const bounds = {maxMs: 120_000, baseHoldMs: 30_000};
    for (const ignored of [undefined, null, '', '   ', false, true, [], Number.NaN, Infinity, -Infinity, 'bad']) {
      assert.equal(resolveApiWakeDurationSecs(ignored, bounds), 30, 'non-numeric input should fall back to baseHoldMs');
    }
    assert.equal(resolveApiWakeDurationSecs(1, bounds), 5);
    assert.equal(resolveApiWakeDurationSecs('2', bounds), 5);
    assert.equal(resolveApiWakeDurationSecs('45', bounds), 45);
    assert.equal(resolveApiWakeDurationSecs(999, bounds), 120);
    assert.equal(resolveApiWakeDurationSecs(45, {maxMs: 120_000, baseHoldMs: 30_000, minSecs: 10}), 45);
    assert.equal(resolveApiWakeDurationSecs(3, {maxMs: 120_000, baseHoldMs: 30_000, minSecs: 10}), 10);

    const slugify = (/** @type {string} */ s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '');
    const id = {name: 'front_porch', serial: 'SN0000000599', title: 'Front Porch Cam'};
    assert.equal(
      matchesCameraToken(id, {lowerToken: 'front_porch', slugToken: 'frontporch', slugifyFn: slugify}),
      true
    );
    assert.equal(
      matchesCameraToken(id, {lowerToken: 'sn0000000599', slugToken: 'sn0000000599', slugifyFn: slugify}),
      true
    );
    assert.equal(
      matchesCameraToken(id, {lowerToken: 'front porch', slugToken: 'frontporch', slugifyFn: slugify}),
      true
    );
    assert.equal(
      matchesCameraToken(id, {lowerToken: 'front porch cam', slugToken: 'frontporchcam', slugifyFn: slugify}),
      true
    );
    assert.equal(matchesCameraToken(id, {lowerToken: 'backyard', slugToken: 'backyard', slugifyFn: slugify}), false);
  });

  it('resolves all four station P2P preemption initiator tags across motion and priority pairs', () => {
    // Verify: resolvePreemptInitiator and resolveCameraPreemptInitiator classify viewer-over-viewer,
    // motion-over-viewer, higher-priority-event, and equal/newer-motion preemptions.
    assert.equal(
      CameraWakeResponses.resolvePreemptInitiator({selfMotion: false, curMotion: false, selfPrio: 10, curPrio: 10}),
      'bridge-arbitrator/newer-viewer'
    );
    assert.equal(
      CameraWakeResponses.resolvePreemptInitiator({selfMotion: true, curMotion: false, selfPrio: 10, curPrio: 10}),
      'bridge-arbitrator/motion-over-viewer'
    );
    assert.equal(
      CameraWakeResponses.resolvePreemptInitiator({selfMotion: true, curMotion: true, selfPrio: 200, curPrio: 50}),
      'bridge-arbitrator/higher-priority-event'
    );
    assert.equal(
      CameraWakeResponses.resolvePreemptInitiator({selfMotion: true, curMotion: true, selfPrio: 50, curPrio: 50}),
      'bridge-arbitrator/newer-motion'
    );

    const t0 = 500_000;
    const highCam = new Camera({serial: 'T8161T0000000701', name: 'high_cam', mode: 'p2p', priority: 200});
    const lowCam = new Camera({serial: 'T8161T0000000702', name: 'low_cam', mode: 'p2p', priority: 10});
    assert.equal(
      CameraWakeResponses.resolveCameraPreemptInitiator(highCam, lowCam, t0),
      'bridge-arbitrator/newer-viewer'
    );
    highCam.applyMotionTrigger(t0, {reason: 'person detected', ms: 30_000, evPriority: 100});
    assert.equal(
      CameraWakeResponses.resolveCameraPreemptInitiator(highCam, lowCam, t0),
      'bridge-arbitrator/motion-over-viewer'
    );
    lowCam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 30_000, evPriority: 10});
    assert.equal(
      CameraWakeResponses.resolveCameraPreemptInitiator(highCam, lowCam, t0),
      'bridge-arbitrator/higher-priority-event'
    );
    assert.equal(
      CameraWakeResponses.resolveCameraPreemptInitiator(lowCam, highCam, t0),
      'bridge-arbitrator/newer-motion'
    );
  });
});
