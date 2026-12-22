/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the FrigateActivityTracker domain model (src/domain/camera/frigate-activity.js): non-synthetic
 * Frigate event filtering, recent object-detection tail tracking, hold-extension poll gating, and early-sleep checks.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {NO_FRIGATE_POLL, FrigateActivityTracker} = require('../../../../src/domain/camera/frigate-activity');

describe('FrigateActivityTracker non-synthetic event filtering and object recency', () => {
  it('excludes synthetic bridge/API events and tracks active or recently-ended real objects', () => {
    // Verify: bridge-created IDs, sub_label="eufy", source_type="api", and person-matched non-object events are
    // ignored, while active or <=15s ended object events are detected (AT-11, AT-12).
    const tracker = new FrigateActivityTracker();
    assert.equal(tracker.hasSawObject(), false);
    assert.equal(tracker.hasRecentObjectActivity(20000), false);

    assert.equal(tracker.isNonSyntheticEvent(null), false);
    assert.equal(tracker.isNonSyntheticEvent({id: 'ev-1', data: {type: 'object'}}, {lastCreatedId: 'ev-1'}), false);
    assert.equal(tracker.isNonSyntheticEvent({id: 'ev-2', sub_label: 'eufy', data: {type: 'object'}}), false);
    assert.equal(tracker.isNonSyntheticEvent({id: 'ev-3', source_type: 'api'}), false);
    assert.equal(tracker.isNonSyntheticEvent({id: 'ev-4', sub_label: 'Alice'}, {person: 'Alice'}), false);
    assert.equal(
      tracker.isNonSyntheticEvent({id: 'ev-5', sub_label: 'Alice', data: {type: 'object'}}, {person: 'Alice'}),
      true
    );

    const syntheticOnly = tracker.evaluateEventsActivity(
      [
        {id: 'ev-1', data: {type: 'object'}},
        {id: 'ev-2', source_type: 'api'},
      ],
      20000,
      {startedAt: 5000, lastCreatedId: 'ev-1'}
    );
    assert.deepEqual(syntheticOnly, {active: false, hasInProgressObject: false, latestEventMs: 20000});

    const recentEnded = tracker.evaluateEventsActivity([{id: 'ev-real', data: {type: 'object'}, end_time: 12}], 20000, {
      startedAt: 5000,
      recentTailMs: 15000,
    });
    assert.deepEqual(recentEnded, {active: true, hasInProgressObject: false, latestEventMs: 12000});

    tracker.confirmObjectDetected(recentEnded.latestEventMs);
    assert.equal(tracker.hasSawObject(), true);
    assert.equal(tracker.hasRecentObjectActivity(25000, 15000), true);
    assert.equal(tracker.hasRecentObjectActivity(28000, 15000), false);

    tracker.resetForSession();
    assert.equal(tracker.hasSawObject(), false);
    assert.equal(tracker.hasRecentObjectActivity(12500, 15000), false);
  });

  it('tracks in-progress non-synthetic objects separately from ended tails with bounded recency and clear', () => {
    // Verify: evaluateEventsActivity reports hasInProgressObject only for non-synthetic events without end_time,
    // recordInProgressObjectState clears immediately on false, expires after windowMs, and resets on resetForSession.
    const tracker = new FrigateActivityTracker();
    assert.equal(tracker.hasInProgressObject(20000), false);

    const syntheticOpen = tracker.evaluateEventsActivity(
      [{id: 'ev-api', source_type: 'api', data: {type: 'api'}, end_time: null}],
      20000,
      {startedAt: 5000}
    );
    assert.deepEqual(syntheticOpen, {active: false, hasInProgressObject: false, latestEventMs: 20000});

    const inProgressNull = tracker.evaluateEventsActivity(
      [{id: 'ev-live', data: {type: 'object'}, end_time: null}],
      20000,
      {startedAt: 5000}
    );
    assert.deepEqual(inProgressNull, {active: true, hasInProgressObject: true, latestEventMs: 20000});

    const inProgressUndef = tracker.evaluateEventsActivity([{id: 'ev-live-2', data: {type: 'object'}}], 21000, {
      startedAt: 5000,
    });
    assert.deepEqual(inProgressUndef, {active: true, hasInProgressObject: true, latestEventMs: 21000});

    const endedTail = tracker.evaluateEventsActivity([{id: 'ev-ended', data: {type: 'object'}, end_time: 19}], 22000, {
      startedAt: 5000,
      recentTailMs: 15000,
    });
    assert.deepEqual(endedTail, {active: true, hasInProgressObject: false, latestEventMs: 19000});

    tracker.recordInProgressObjectState(true, 20000);
    assert.equal(tracker.hasInProgressObject(20000), true);
    assert.equal(tracker.hasInProgressObject(35000), true);
    assert.equal(tracker.hasInProgressObject(35001), false, 'Stale in-progress state must expire after default 15s');

    tracker.recordInProgressObjectState(true, 40000);
    assert.equal(tracker.hasInProgressObject(42000), true);
    tracker.recordInProgressObjectState(false, 42000);
    assert.equal(tracker.hasInProgressObject(42000), false, 'Ended object must immediately stop suppressing');

    tracker.recordInProgressObjectState(true, 50000);
    tracker.resetForSession();
    assert.equal(tracker.hasInProgressObject(50000), false);
  });
});

describe('FrigateActivityTracker hold-extension and early-sleep poll gating', () => {
  it('evaluates hold-extension polls with 4s cooldown and allows one final check at hold expiry', () => {
    // Verify: evaluateHoldOrBackfillPoll enforces checkWindowMs, maxMs safety margin, 4s cooldown, and final expiry
    // bypass (RT-21, AT-11).
    const tracker = new FrigateActivityTracker();
    const baseCtx = {
      canEvaluate: true,
      startedAt: 1000,
      maxMs: 900000,
      holdUntil: 31000,
      eventActive: true,
      hasPendingDispatch: false,
      eventUntil: 31000,
      needsBackfillObjectCheck: false,
    };

    assert.deepEqual(tracker.evaluateHoldOrBackfillPoll(15000, baseCtx), NO_FRIGATE_POLL);

    const dueNearHold = tracker.evaluateHoldOrBackfillPoll(20000, baseCtx);
    assert.deepEqual(dueNearHold, {shouldPoll: true, needsTimeoutExtendCheck: true});
    assert.equal(tracker.getLastExtendCheckAt(), 0, 'pure evaluation does not mutate lastExtendCheckAt');

    tracker.markExtendChecked(29000);
    assert.equal(tracker.getLastExtendCheckAt(), 29000);
    assert.deepEqual(tracker.evaluateHoldOrBackfillPoll(30500, baseCtx), NO_FRIGATE_POLL, '4s cooldown blocks');
    assert.deepEqual(
      tracker.evaluateHoldOrBackfillPoll(31000, baseCtx),
      {shouldPoll: true, needsTimeoutExtendCheck: true},
      'final expiry check bypasses cooldown when lastExtendCheckAt < holdUntil'
    );

    tracker.setLastExtendCheckAt(31000);
    tracker.setExtendCheckInFlight(true);
    assert.equal(tracker.isExtendCheckInFlight(), true);
    assert.deepEqual(tracker.evaluateHoldOrBackfillPoll(36000, baseCtx), NO_FRIGATE_POLL);
  });

  it('evaluates early-sleep due checks for Eufy-cleared settle and quiet-timeout windows', () => {
    // Verify: evaluateEarlySleepDue distinguishes clearedByEufy (>=5s settle) from quiet-timeout and respects 5s poll
    // interval (AT-12).
    const tracker = new FrigateActivityTracker();
    const baseCtx = {
      canCheck: true,
      earlySleepMs: 20000,
      gotVideo: true,
      firstVideoAt: 2000,
      lastMotionAt: 1000,
      motionClearedAt: 5000,
    };

    assert.deepEqual(tracker.evaluateEarlySleepDue(15000, baseCtx), {due: false, clearedByEufy: false});
    const clearedDue = tracker.evaluateEarlySleepDue(22000, baseCtx);
    assert.deepEqual(clearedDue, {due: true, clearedByEufy: true});

    tracker.markEarlySleepChecked(22000);
    assert.deepEqual(tracker.evaluateEarlySleepDue(25000, baseCtx), {due: false, clearedByEufy: false});

    const quietDue = tracker.evaluateEarlySleepDue(28000, {...baseCtx, motionClearedAt: 0});
    assert.deepEqual(quietDue, {due: true, clearedByEufy: false});
  });
});
