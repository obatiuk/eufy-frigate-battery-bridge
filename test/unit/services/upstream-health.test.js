/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for shared upstream service connectivity tracking (UpstreamHealthTracker)
 * and bounded episode/cooldown log deduplication (EpisodeLogGate) in src/services/upstream-health.js.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const {Camera} = require('../../../src/domain/camera');
const {
  syncServiceHealthFlags,
  UpstreamHealthTracker,
  EpisodeLogGate,
} = require('../../../src/services/upstream-health');

describe('UpstreamHealthTracker and EpisodeLogGate (src/services/upstream-health.js)', () => {
  it('tracks edge-triggered outage/recovery transitions, silent marks, and camera health flags', () => {
    // Verify UpstreamHealthTracker transitions WARN -> DEBUG -> INFO, syncs camera flags, and supports silent marks.
    const cam = new Camera({serial: 'SN0000000801', name: 'health_cam', mode: 'rtsp'});
    /** @type {string[]} */
    const events = [];

    const tracker = new UpstreamHealthTracker({
      flagKey: 'frigateConnected',
      onFirstOutage: (detail) => events.push('first:' + detail),
      onRepeatOutage: (detail) => events.push('repeat:' + detail),
      onRecovered: (cams, detail) => events.push('recovered:' + cams.length + ':' + (detail || 'ok')),
      onInitialHealthy: (cams, detail) => events.push('initial:' + cams.length + ':' + (detail || 'ok')),
    });

    assert.equal(tracker.isConnected(), true);
    assert.equal(tracker.isDown(), false);
    assert.equal(cam.getTelemetry().isFrigateConnected(), true);

    // Healthy mark before any outage invokes onInitialHealthy without claiming recovery.
    assert.equal(tracker.markHealthy([cam], 'boot'), false);
    assert.deepEqual(events, ['initial:1:boot']);

    // Leading-edge outage logs once via onFirstOutage and updates camera health flag to false.
    assert.equal(tracker.markDown([cam], 'ECONNREFUSED'), true);
    assert.equal(tracker.isConnected(), false);
    assert.equal(tracker.isDown(), true);
    assert.equal(cam.getTelemetry().isFrigateConnected(), false);

    // Subsequent outage polls during the same episode route to onRepeatOutage.
    assert.equal(tracker.markDown([cam], 'HTTP 502'), false);
    assert.deepEqual(events, ['initial:1:boot', 'first:ECONNREFUSED', 'repeat:HTTP 502']);

    // Recovery restores camera health flag to true, fires onRecovered, and re-arms future outages.
    assert.equal(tracker.markHealthy([cam], 'ready'), true);
    assert.equal(tracker.isConnected(), true);
    assert.equal(tracker.isDown(), false);
    assert.equal(cam.getTelemetry().isFrigateConnected(), true);
    assert.deepEqual(events, ['initial:1:boot', 'first:ECONNREFUSED', 'repeat:HTTP 502', 'recovered:1:ready']);

    // Silent mark with suppressOutageWarn=false marks service down for recovery while keeping first-outage warn armed.
    tracker.markDownSilent([cam], {suppressOutageWarn: false});
    assert.equal(tracker.isDown(), true);
    assert.equal(cam.getTelemetry().isFrigateConnected(), false);
    assert.equal(tracker.markDown([cam], 'socket_closed'), true);
    assert.equal(events[events.length - 1], 'first:socket_closed');

    // Default markDownSilent suppresses onFirstOutage on the next poll, and reset(cams) restores health silently.
    tracker.reset([cam]);
    assert.equal(tracker.isConnected(), true);
    assert.equal(cam.getTelemetry().isFrigateConnected(), true);
    tracker.markDownSilent([cam]);
    assert.equal(tracker.markDown([cam], 'after_silent'), false);
    assert.equal(events[events.length - 1], 'repeat:after_silent');

    syncServiceHealthFlags([cam], {go2rtcConnected: false});
    assert.equal(cam.getTelemetry().isGo2rtcConnected(), false);
  });

  it('deduplicates episode/signature warnings and rate-limits cooldown errors with bounded keys', () => {
    // Verify EpisodeLogGate handles episode latches, signature changes, cooldown suppression counts, and FIFO eviction.
    const episodeGate = new EpisodeLogGate({maxKeys: 2});
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v1'}), true);
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v1'}), false);
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v2'}), true);
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v2'}), false);

    episodeGate.clearKey('cam_a');
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v2'}), true);

    // Bounded maxKeys=2 evicts oldest key ('cam_a') when 'cam_b' and 'cam_c' are inserted.
    assert.equal(episodeGate.acquire('cam_b'), true);
    assert.equal(episodeGate.acquire('cam_c'), true);
    assert.equal(episodeGate.acquire('cam_a', {signature: 'v2'}), true);

    episodeGate.reset();
    assert.equal(episodeGate.acquire('cam_b'), true);

    // Cooldown mode counts suppressed repeats until cooldownMs elapses.
    const cooldownGate = new EpisodeLogGate({maxKeys: 4, cooldownMs: 30_000});
    assert.deepEqual(cooldownGate.evaluate('cam_x:tick', {now: 1_000}), {allowed: true, suppressed: 0});
    assert.deepEqual(cooldownGate.evaluate('cam_x:tick', {now: 1_500}), {allowed: false, suppressed: 0});
    assert.deepEqual(cooldownGate.evaluate('cam_x:tick', {now: 20_000}), {allowed: false, suppressed: 0});
    assert.deepEqual(cooldownGate.evaluate('cam_x:tick', {now: 31_000}), {allowed: true, suppressed: 2});
    assert.deepEqual(cooldownGate.evaluate('cam_x:tick', {now: 62_000}), {allowed: true, suppressed: 0});
  });
});
