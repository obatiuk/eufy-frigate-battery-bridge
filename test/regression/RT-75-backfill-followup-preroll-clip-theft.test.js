// Regression: backfill follow-up query stole next queued event's pre-roll clip (4s before queued trigger).
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-75 (docs/regression/RT-75-backfill-followup-preroll-clip-theft.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Camera} = require('../../src/domain/camera');

describe('Regression RT-75: Backfill Follow-Up Query Pre-Roll Clip Theft Guard', () => {
  it('RT-75: prevents follow-up query from stealing queued event pre-roll clip while keeping AT-16 split clips', () => {
    const cam = new Camera({
      name: 'front_doorbell',
      serial: 'T8214T7575757575',
      mode: 'backfill',
    });

    // Exact production timeline: Event #1 triggers at 20:37:03, clears at 20:37:22 (19s span >= 15s follow-up cutoff)
    const tEvent1 = Date.parse('2026-12-08T20:37:03Z');
    const tEvent1Clear = Date.parse('2026-12-08T20:37:22Z');
    const tEvent2 = Date.parse('2026-12-08T20:38:00Z');
    const tEvent2Clip = Date.parse('2026-12-08T20:37:56Z');

    cam.queueEventBackfill(tEvent1, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
    });
    cam.recordMotionCleared(tEvent1Clear, {settleMs: 4000, minVideoMs: 10000, eventName: 'motion detected'});

    // Event #1 matches and completes Clip 1 -> schedules follow-up query on pending
    assert.equal(
      cam.getBackfill().tryMatchCandidate({
        devSn: 'T8214T7575757575',
        storagePath: '/zx/20261208203700.zxvideo',
        cipherId: 1,
        clipMs: tEvent1 - 3000,
      }),
      true
    );
    const clip1 = cam.getBackfill().getNextClip();
    assert.ok(clip1);
    cam.beginBackfillDownload(clip1, false, tEvent1Clear + 5000);
    cam.endSession(tEvent1Clear + 20000, {hadVideo: true, preemptedByViewer: false, closedMode: 'download'});
    assert.equal(cam.getBackfill().getPendingJob()?.hasFollowUpQueried(), true);

    // Event #2 arrives at 20:38:00 while Event #1 follow-up query is still pending -> queued behind Event #1
    cam.queueEventBackfill(tEvent2, {
      eventName: 'person detected',
      personName: 'Alice',
      reason: 'person detected (Alice)',
      evPriority: 200,
      recordingActive: true,
    });
    assert.equal(cam.getBackfill().getQueuedJob()?.getTriggerAt(), tEvent2);

    // HomeBase returns Event #2's clip starting at 20:37:56 (4s pre-roll): Event #1 MUST NOT steal it
    const event2Candidate = {
      devSn: 'T8214T7575757575',
      storagePath: '/zx/20261208203756.zxvideo',
      cipherId: 2,
      clipMs: tEvent2Clip,
    };
    assert.equal(
      cam.getBackfill().tryMatchCandidate(event2Candidate),
      false,
      'Event #1 follow-up query must yield Event #2 4s pre-roll clip instead of stealing it'
    );

    // Event #2 clears at 20:38:08 -> Event #1 STILL must not steal Event #2's pre-roll clip
    cam.recordMotionCleared(tEvent2 + 8000, {settleMs: 4000, minVideoMs: 10000, eventName: 'person detected'});
    assert.equal(
      cam.getBackfill().tryMatchCandidate(event2Candidate),
      false,
      'Event #1 follow-up query must still yield pre-roll clip after Event #2 settles'
    );

    // A genuine AT-16 split clip recorded during Event #1's activity span (20:37:18) STILL matches Event #1
    const event1Split2 = {
      devSn: 'T8214T7575757575',
      storagePath: '/zx/20261208203718.zxvideo',
      cipherId: 3,
      clipMs: Date.parse('2026-12-08T20:37:18Z'),
    };
    assert.equal(
      cam.getBackfill().tryMatchCandidate(event1Split2),
      true,
      'Split clip recorded during Event #1 activity span must still match Event #1 (AT-16)'
    );

    // Complete Event #1 split clip -> promotes Event #2 to pending, which cleanly matches its own 20:37:56 clip
    const matchedSplit2 = cam.getBackfill().getNextClip();
    assert.ok(matchedSplit2);
    assert.equal(matchedSplit2.storagePath, event1Split2.storagePath);
    cam.beginBackfillDownload(matchedSplit2, false, tEvent2 + 10000);
    cam.endSession(tEvent2 + 18000, {hadVideo: true, preemptedByViewer: false, closedMode: 'download'});
    assert.equal(cam.getBackfill().getPendingJob()?.getTriggerAt(), tEvent2);
    assert.equal(cam.getBackfill().tryMatchCandidate(event2Candidate), true);
    assert.equal(cam.getBackfill().getNextClip()?.storagePath, event2Candidate.storagePath);
  });
});
