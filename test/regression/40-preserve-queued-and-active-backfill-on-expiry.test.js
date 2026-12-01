/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for post-mortem 40. Queued Backfill & Active Download Preservation on Pending Job Expiry
 * (docs/regression/40-preserve-queued-and-active-backfill-on-expiry.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Camera} = require('../../src/domain/camera');

describe('Regression 40. Queued Backfill & Active Download Preservation on Pending Job Expiry', () => {
  it(
    'Regression 40: preserves queuedBackfillJob and active downloads when ' +
      'pendingBackfill expires or exhausts query attempts',
    () => {
      // Regression: expirePendingBackfillIfNeeded and beginBackfillDatabaseQuery called clearPendingBackfill(),
      // wiping queuedBackfillJob, activeBackfillJob, activeBackfillClip, and backfillClipQueue whenever Job 1
      // yielded no HomeBase clip or expired during active playback.
      const cam = new Camera({
        serial: 'T8214T0000000105',
        name: 'doorbell_queue_keep',
        mode: 'backfill',
        priority: 100,
      });
      const t0 = 1200000;

      // 1. Job 1 settles -> Job 2 arrives into queuedBackfillJob -> /api/wake upgrades queuedBackfillJob ->
      //    Job 1 exhausts all 10 query attempts -> Job 2 promotes into pendingBackfill without losing trigger state
      cam.queueEventBackfill(t0, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: true,
      });
      cam.recordMotionCleared(t0 + 4000, {settleMs: 4000, minVideoMs: 10000, eventName: 'motion detected'});
      assert.equal(cam.beginBackfillDatabaseQuery(t0 + 9000, 10).allowed, true);

      const tJob2 = t0 + 15000;
      cam.queueEventBackfill(tJob2, {
        eventName: 'person detected',
        personName: 'Alice',
        reason: 'person detected (Alice)',
        evPriority: 200,
        recordingActive: true,
      });
      assert.ok(cam.getBackfill().getQueuedJob(), 'Job 2 is isolated in queuedBackfillJob while Job 1 is querying');
      assert.equal(
        cam.queueOrUpgradeApiWakeBackfill(tJob2 + 500, 'porch doorbell automation', {evPriority: 250}),
        true
      );
      assert.equal(
        cam.getBackfill().getQueuedJob()?.priority,
        350,
        '/api/wake upgrades queuedBackfillJob priority in place'
      );
      assert.equal(cam.getBackfill().getQueuedJob()?.reason, 'porch doorbell automation');
      assert.equal(cam.getBackfill().getQueuedJob()?.personName, 'Alice');

      for (let attempt = 2; attempt <= 10; attempt++) {
        assert.equal(cam.beginBackfillDatabaseQuery(tJob2 + attempt * 12000, 10).allowed, true);
      }
      const exhausted = cam.beginBackfillDatabaseQuery(tJob2 + 132000, 10);
      assert.equal(exhausted.allowed, false);
      assert.equal(
        cam.getBackfill().getPendingJob()?.at,
        tJob2,
        'Exhausting Job 1 query attempts must promote queuedBackfillJob (Job 2) into pendingBackfill'
      );
      assert.equal(cam.getBackfill().getQueuedJob(), null);
      cam.recordMotionCleared(tJob2 + 5000, {settleMs: 4000, minVideoMs: 10000, eventName: 'rings'});
      assert.equal(
        cam.canQueryBackfill(tJob2 + 121000, 4000, 12000),
        true,
        'Promoted Job 2 must not inherit a 12s cooldown from exhausted Job 1'
      );

      // 2. While Clip 1 (activeBackfillJob + activeBackfillClip + queued Clip 1b) is actively playing in DOWNLOAD,
      //    expiring pendingBackfill (Job 2) promotes Job 3 without wiping Clip 1, Clip 1b, or activeBackfillJob
      const tPlay = 2000000;
      cam.clearPendingBackfill();
      cam.queueEventBackfill(tPlay, {
        eventName: 'person detected',
        personName: '',
        reason: 'person detected',
        evPriority: 200,
        recordingActive: true,
      });
      cam.recordMotionCleared(tPlay + 5000, {settleMs: 4000, minVideoMs: 10000, eventName: 'person detected'});
      assert.equal(
        cam.getBackfill().tryMatchCandidate({
          devSn: 'T8214T0000000105',
          storagePath: '/zx/job1_part1.zxvideo',
          cipherId: 1,
          clipMs: tPlay + 1000,
        }),
        true
      );
      assert.equal(
        cam.getBackfill().tryMatchCandidate({
          devSn: 'T8214T0000000105',
          storagePath: '/zx/job1_part2.zxvideo',
          cipherId: 2,
          clipMs: tPlay + 20000,
        }),
        true
      );
      const job1Part1 = cam.getBackfill().getNextClip();
      assert.ok(job1Part1);
      cam.beginBackfillDownload(job1Part1, false, tPlay + 10000);
      assert.equal(cam.getBackfill().getNextClip()?.storagePath, '/zx/job1_part2.zxvideo');

      // Queue stale Job 2 into pendingBackfill, then fresh Job 3 behind it while Clip 1 is playing
      cam.queueEventBackfill(tPlay - 285000, {
        eventName: 'rings',
        personName: '',
        reason: 'stale job 2',
        evPriority: 1100,
        recordingActive: true,
      });
      cam.recordMotionCleared(tPlay - 281000, {settleMs: 4000, minVideoMs: 10000, eventName: 'rings'});
      assert.equal(cam.beginBackfillDatabaseQuery(tPlay - 275000, 10).allowed, true);
      const staleJob2 = cam.getBackfill().getPendingJob();
      assert.ok(staleJob2);
      cam.expirePendingBackfillIfNeeded(tPlay + 10000, 4000);
      assert.equal(cam.getBackfill().getPendingJob(), staleJob2);
      const tJob3 = tPlay + 12000;
      cam.queueEventBackfill(tJob3, {
        eventName: 'rings',
        personName: '',
        reason: 'rings',
        evPriority: 1000,
        recordingActive: true,
      });
      assert.equal(cam.getBackfill().getQueuedJob()?.at, tJob3);

      // Advance past staleJob2's 300s max age while Clip 1 is still active -> staleJob2 expires, Job 3 promotes,
      // and activeBackfillJob + activeBackfillClip + backfillClipQueue ('/zx/job1_part2.zxvideo') remain intact!
      const expiredReason = cam.expirePendingBackfillIfNeeded(tPlay + 20000, 4000);
      assert.equal(expiredReason, 'stale job 2');
      assert.equal(
        cam.getBackfill().getNextClip()?.storagePath,
        '/zx/job1_part2.zxvideo',
        'Remaining matched split clip in backfillClipQueue must remain intact when pendingBackfill expires'
      );
      assert.equal(
        cam.getBackfill().getPendingJob()?.at,
        tJob3,
        'Expiring pendingBackfill must promote queuedBackfillJob (Job 3) into pendingBackfill'
      );
      assert.equal(cam.getBackfill().getQueuedJob(), null);

      // Verify activeBackfillClip ('/zx/job1_part1.zxvideo') and activeBackfillJob survived by ending without video
      // so _requeueFailedClip restores '/zx/job1_part1.zxvideo' at the front of the download queue
      cam.endSession(tPlay + 20500, {hadVideo: false, preemptedByViewer: false, closedMode: 'download'});
      assert.equal(
        cam.getBackfill().getNextClip()?.storagePath,
        '/zx/job1_part1.zxvideo',
        'Active download clip must remain intact so interrupted transfers can still re-queue'
      );
    }
  );
});
