/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the IdleRadioGuard domain model (src/domain/camera/idle-radio-guard.js): post-sleep 3s guard,
 * unsolicited P2P video stop pacing, idle wedged P2P radio RSSI recovery, and experimental stuck-spotlight grace.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  STUCK_LIGHT_GRACE_MS,
  DEFAULT_UNSOLICITED_VIDEO_DELAY_MS,
  IdleRadioGuard,
} = require('../../../../src/domain/camera/idle-radio-guard');

describe('IdleRadioGuard post-sleep guard and unsolicited video stop', () => {
  it('enforces the 3s post-sleep and stoppingP2p guard and rate-limits unsolicited video stops', () => {
    // Verify: trailing events inside 3s or while stoppingP2p are guarded, and unsolicited stops debounce by 3s (AT-08).
    const guard = new IdleRadioGuard({trackStuckSpotlight: false});
    assert.equal(DEFAULT_UNSOLICITED_VIDEO_DELAY_MS, 3000);
    assert.equal(guard.isStoppingP2p(), false);
    assert.equal(guard.isWithinPostSleepGuard(2500, 1000), true);
    assert.equal(guard.isWithinPostSleepGuard(4000, 1000), true, 'exact 3000ms boundary stays inside guard');
    assert.equal(guard.isWithinPostSleepGuard(4001, 1000), false);

    guard.setStoppingP2p(true);
    assert.equal(guard.isStoppingP2p(), true);
    assert.equal(guard.isWithinPostSleepGuard(99000, 1000), true);
    guard.onSessionBegin();
    assert.equal(guard.isStoppingP2p(), false);

    assert.deepEqual(guard.evaluateUnsolicitedVideo(3500, 1000), {shouldStop: false, sleptAgo: '0s'});
    const allowed = guard.evaluateUnsolicitedVideo(5000, 1000);
    assert.deepEqual(allowed, {shouldStop: true, sleptAgo: '4s'});
    assert.deepEqual(
      guard.evaluateUnsolicitedVideo(5500, 1000),
      {shouldStop: true, sleptAgo: '5s'},
      'evaluateUnsolicitedVideo is pure until markUnsolicitedStop commits'
    );

    guard.markUnsolicitedStop(5000);
    assert.deepEqual(guard.evaluateUnsolicitedVideo(7000, 1000), {shouldStop: false, sleptAgo: '0s'});
    assert.deepEqual(guard.evaluateUnsolicitedVideo(8500, 0), {shouldStop: true, sleptAgo: 'never'});

    guard.setLastUnsolicitedStopAt(8500);
    assert.deepEqual(guard.evaluateUnsolicitedVideo(10000, 0), {shouldStop: false, sleptAgo: '0s'});
  });
});

describe('IdleRadioGuard idle wedged P2P radio RSSI recovery and stuck spotlight', () => {
  it('triggers one wedged-radio stop after 4 idle RSSI changes within 60s past 15s post-sleep', () => {
    // Verify: 4 idle wifiRssi changes within 60s (>15s after sleep) trigger once and respect a 60s cooldown (AT-08).
    const guard = new IdleRadioGuard({trackStuckSpotlight: false});
    const baseCtx = {
      rtspCapable: false,
      isSessionActive: false,
      hasActiveTriggers: false,
      isBackfillRecording: false,
      stoppedRef: 10000,
      hasStuckIdleLight: false,
    };

    assert.equal(guard.recordIdleRssiChange(20000, baseCtx), false, '<= 15s after sleep resets window');
    assert.equal(guard.getIdleRssiChangeCount(), 0);

    assert.equal(guard.recordIdleRssiChange(30000, baseCtx), false);
    assert.equal(guard.getIdleRssiChangeCount(), 1);
    assert.equal(guard.recordIdleRssiChange(40000, baseCtx), false);
    assert.equal(guard.recordIdleRssiChange(50000, baseCtx), false);
    assert.equal(guard.getIdleRssiChangeCount(), 3);
    assert.equal(guard.recordIdleRssiChange(60000, baseCtx), true);
    assert.equal(guard.getIdleRssiChangeCount(), 0);

    assert.equal(guard.recordIdleRssiChange(80000, baseCtx), false, '60s cooldown + already stopped for session');
    guard.setLastWedgedRadioStopAt(0);
    guard.resetIdleRssiWindow();
    assert.equal(guard.getIdleRssiChangeCount(), 0);
  });

  it('enforces the 130s stuck-spotlight grace only when trackStuckSpotlight is enabled', () => {
    // Verify: stuck spotlight stays disabled by default and requires >130s past last activity when enabled (AT-10).
    assert.equal(STUCK_LIGHT_GRACE_MS, 130000);

    const disabled = new IdleRadioGuard({trackStuckSpotlight: false});
    assert.equal(disabled.hasStuckSpotlightTracking(), false);
    assert.equal(disabled.hasStuckLightPastGrace(300000, {lightOn: true, lightOnAt: 1000}), false);
    assert.equal(disabled.canTurnOffStuckLight(300000, {lightOn: true, isIdle: true, lastActiveAt: 1000}), false);

    const enabled = new IdleRadioGuard({trackStuckSpotlight: true});
    assert.equal(enabled.hasStuckSpotlightTracking(), true);
    assert.equal(enabled.hasStuckLightPastGrace(100000, {lightOn: true, lightOnAt: 50000}), false);
    assert.equal(enabled.hasStuckLightPastGrace(200000, {lightOn: true, lightOnAt: 50000}), true);
    assert.equal(enabled.canTurnOffStuckLight(180000, {lightOn: true, isIdle: true, lastActiveAt: 50000}), false);
    assert.equal(enabled.canTurnOffStuckLight(180001, {lightOn: true, isIdle: true, lastActiveAt: 50000}), true);

    enabled.setStoppingP2p(true);
    assert.equal(enabled.canTurnOffStuckLight(180001, {lightOn: true, isIdle: true, lastActiveAt: 50000}), false);
  });
});
