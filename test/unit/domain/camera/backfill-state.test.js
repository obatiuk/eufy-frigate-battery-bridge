/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the BackfillState domain model (src/domain/camera/backfill-state.js): pending/queued/active
 * BackfillJob queues, chronological clip matching, bounded downloaded path history, and retry/follow-up rules.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  DOWNLOAD_COMPLETED_INITIATOR,
  MAX_BACKFILL_CLIP_QUEUE,
  MAX_DOWNLOADED_PATHS_HISTORY,
  isCompletedDownloadStop,
  BackfillState,
} = require('../../../../src/domain/camera/backfill-state');
const {log} = require('../../../../src/infra/logger');

/**
 * Builds a BackfillState instance with default test parameters.
 *
 * @param {Partial<ConstructorParameters<typeof BackfillState>[0]>} [overrides] - Optional constructor overrides.
 * @returns {BackfillState}
 */
function makeBackfill(overrides = {}) {
  return new BackfillState({
    name: 'porch',
    priority: 100,
    holdMs: 30000,
    alwaysBackfill: false,
    backfillDownloads: true,
    ...overrides,
  });
}

describe('BackfillState job queuing, upgrades, and settled split-job preservation', () => {
  it('queues events, upgrades companion labels in place, and queues a follow-on job once settled', () => {
    // Verify: companion events upgrade an in-recording pending job, while a new trigger after settle keeps the
    // settled job queryable and creates queuedBackfillJob (AT-15, AT-16).
    const bf = makeBackfill({alwaysBackfill: true});
    assert.equal(bf.hasPending(), false);

    bf.queueEvent(1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
      activeEvents: ['motion detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.equal(bf.hasPending(), true);
    assert.equal(bf.getPriority(), 110);

    bf.queueEvent(2000, {
      eventName: 'person detected',
      personName: 'Alice',
      reason: 'person detected (Alice)',
      evPriority: 300,
      recordingActive: true,
      activeEvents: ['motion detected', 'person detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bf.pending);
    assert.equal(bf.pending.personName, 'Alice');
    assert.equal(bf.getPriority(), 400);
    assert.equal(bf.queued, null);

    bf.markTriggersCleared(5000, '', []);
    assert.equal(bf.isRecordingCleared(), true);
    assert.equal(bf.canQuery(9500, true, {minEventAgeMs: 4000, queryCooldownMs: 4000}), true);

    bf.queueEvent(10000, {
      eventName: 'vehicle detected',
      personName: '',
      reason: 'vehicle detected',
      evPriority: 100,
      recordingActive: true,
      activeEvents: ['vehicle detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bf.pending);
    assert.equal(bf.pending.recordingActive, false, 'settled pending job stays settled');
    const queuedJob = bf.getQueuedJob();
    assert.ok(queuedJob, 'follow-on trigger queues a second BackfillJob');
    assert.equal(queuedJob.event, 'vehicle detected');
  });

  it('upgrades existing jobs on /api/wake without clobbering specific Eufy event labels', () => {
    // Verify: queueOrUpgradeApiWake raises priority and reason while keeping the hardware event label.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(1000, {
      eventName: 'person detected',
      personName: 'Bob',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: true,
      activeEvents: ['person detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    const upgraded = bf.queueOrUpgradeApiWake(2000, 'gate sensor', {evPriority: 250});
    assert.equal(upgraded, true);
    assert.ok(bf.pending);
    assert.equal(bf.pending.event, 'person detected');
    assert.equal(bf.pending.personName, 'Bob');
    assert.equal(bf.pending.reason, 'gate sensor');
    assert.equal(bf.getPriority(), 350);
  });
});

describe('BackfillState clip matching, download retries, and bounded history', () => {
  it('matches clips chronologically and retries interrupted downloads up to 3 attempts', () => {
    // Verify: tryMatchCandidate sorts oldest-first, prepareDownload advances attempts, and finalizeDownloadEnd
    // re-queues failed clips below 3 attempts and schedules follow-up queries on extended activity (AT-16).
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(10000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });

    assert.equal(bf.tryMatchCandidate({devSn: 'SN1', storagePath: '/b.zxvideo', cipherId: 2, clipMs: 12000}), true);
    assert.equal(bf.tryMatchCandidate({devSn: 'SN1', storagePath: '/a.zxvideo', cipherId: 1, clipMs: 9000}), true);
    assert.ok(bf.clip);
    assert.equal(bf.clip.storagePath, '/a.zxvideo');
    assert.equal(bf.clipQueue.length, 2);

    const activeClip1 = bf.prepareDownload(bf.clip, 20000);
    assert.equal(activeClip1.downloadAttempts, 1);
    assert.equal(bf.downloadedPaths.has('/a.zxvideo'), true);
    assert.ok(bf.clip);
    assert.equal(bf.clip.storagePath, '/b.zxvideo');

    bf.finalizeDownloadEnd(22000, false, false);
    assert.ok(bf.clip);
    assert.equal(bf.clip.storagePath, '/a.zxvideo', 'failed attempt 1 re-queues at front of clipQueue');
    assert.equal(bf.downloadedPaths.has('/a.zxvideo'), false);
    assert.equal(bf.isReadyForDownload(23000, false, 4000), false, '4s retry cooldown blocks immediate retry');
    assert.equal(bf.isReadyForDownload(26500, false, 4000), true);

    bf.prepareDownload(bf.clip, 27000);
    bf.finalizeDownloadEnd(28000, true, false);
    assert.equal(bf.continuation, true, 'remaining clip keeps continuation true');
    assert.ok(bf.clip);
    assert.equal(bf.clip.storagePath, '/b.zxvideo');
  });

  it('schedules an immediate follow-up database query when activity extends at least 15s past the clip', () => {
    // Verify: finalizeDownloadEnd resets lastQueryAt and sets followUpQueried when activity outlasts clipMs by >=15s.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(10000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bf.pending);
    bf.pending.lastActivityAt = 35000;
    assert.equal(bf.tryMatchCandidate({devSn: 'SN1', storagePath: '/c.zxvideo', cipherId: 3, clipMs: 12000}), true);
    assert.ok(bf.clip);
    bf.prepareDownload(bf.clip, 20000);
    bf.finalizeDownloadEnd(25000, true, false);
    assert.equal(bf.shouldClearStationQueryCooldown('download'), true);
    assert.ok(bf.pending);
    assert.equal(bf.pending.followUpQueried, true);
  });

  it('bounds downloadedPaths FIFO history', () => {
    // Verify: recordDownloadedPath caps Set size at MAX_DOWNLOADED_PATHS_HISTORY in FIFO order.
    const bf = makeBackfill();
    for (let i = 0; i < MAX_DOWNLOADED_PATHS_HISTORY + 5; i++) {
      bf.recordDownloadedPath('/clip_' + i + '.zxvideo');
    }
    assert.equal(bf.downloadedPaths.size, MAX_DOWNLOADED_PATHS_HISTORY);
    assert.equal(bf.downloadedPaths.has('/clip_0.zxvideo'), false);
    assert.equal(bf.downloadedPaths.has('/clip_' + (MAX_DOWNLOADED_PATHS_HISTORY + 4) + '.zxvideo'), true);
  });

  it('preserves active download and promotes queuedBackfillJob when pendingBackfill exhausts queries', () => {
    // Verify: RT-40 behavior - exhausting query attempts on pending promotes queued without dropping active.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(1000, {
      eventName: 'motion',
      personName: '',
      reason: 'first',
      evPriority: 10,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bf.pending);
    bf.pending.clearedAt = 1000;
    bf.queueEvent(10000, {
      eventName: 'person',
      personName: '',
      reason: 'second',
      evPriority: 200,
      recordingActive: true,
      activeEvents: ['person'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    const out = bf.beginDatabaseQuery(12000, false, 0);
    assert.equal(out.allowed, false);
    assert.ok(bf.pending);
    assert.equal(bf.pending.reason, 'second');
    assert.equal(bf.queued, null);
  });

  it('manages live session reset helpers and continuation state via explicit methods', () => {
    // Verify: resetTransferState, clearActiveForLiveSession, clearActiveClipAfterLiveEnd, and hasContinuation
    // encapsulate live/download session transitions without external field mutation.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    bf.tryMatchCandidate({
      devSn: 'SN0000000901',
      storagePath: '/clip_live_reset.zxvideo',
      cipherId: 1,
      clipMs: 1000,
    });
    const playback = bf.getPlayback();
    assert.equal(bf.getPlayback(), playback, 'BackfillPlayback is composed once per BackfillState');
    assert.ok(bf.clip);
    bf.prepareDownload(bf.clip, 2000);
    playback.bufferFrame(true, Buffer.alloc(4), 10);
    bf.markTransferFinished(3000, 0);
    bf.continuation = true;

    assert.equal(bf.hasContinuation(), true);
    bf.resetTransferState();
    assert.equal(bf.finished, false);
    assert.equal(bf.finishedAt, 0);
    assert.equal(playback.getBufferedFrames().length, 0);

    bf.clearActiveForLiveSession();
    assert.equal(bf.active, null);
    assert.equal(bf.hasContinuation(), false);

    bf.continuation = true;
    bf.clearActiveClipAfterLiveEnd();
    assert.equal(bf.activeClip, null);
    assert.equal(bf.hasContinuation(), false);
  });

  it('projects composed BackfillPlayback counters and clip FPS into status, transfer, and sleep logs', () => {
    // Verify: BackfillState reads composed BackfillPlayback state for toStatusSummary, formatTransferCompleteLog,
    // and formatSleepSummary without pass-through methods.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.prepareDownload(
      {
        storagePath: '/night_10fps.zxvideo',
        cipherId: 1,
        clipMs: 1000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      5000
    );
    const pb = bf.getPlayback();
    for (let i = 0; i < 60; i++) {
      pb.recordVideoPacket(10);
    }
    pb.markPlaybackStarted(10_000);
    pb.recordFirstActiveFrame();
    pb.bufferFrame(true, Buffer.alloc(4), 100);
    pb.bufferFrame(true, Buffer.alloc(4), 100);

    const status = bf.toStatusSummary(true, 'idle');
    assert.equal(status.played_frames, 1);
    assert.equal(status.decoded_frames, 3);
    const transferLog = bf.formatTransferCompleteLog(59, 0, {sessionId: 1});
    assert.equal(transferLog.includes('at 10 fps') && transferLog.includes('estClipDuration=6.0s'), true);
    const sleepLog = bf.formatSleepSummary(18_500, 16_000);
    assert.equal(sleepLog.includes('decodedFrames=3, playedFrames=1, packets=60, playbackSpan=6.0s'), true);
  });

  it('yields queued event pre-roll clips during follow-up queries while matching own split clips', () => {
    // Verify: tryMatchCandidate rejects a newer queued event's pre-roll clip during an earlier job's follow-up query,
    // still accepts split clips recorded during the earlier job's activity window (AT-16), and lets the promoted
    // queued job match its own pre-roll clip cleanly.
    const bf = makeBackfill({alwaysBackfill: true});
    const t0 = 1_700_000_000_000;

    // Event #1: triggers at t0, extended activity until t0+19s -> triggers follow-up query after Clip 1 completes
    bf.queueEvent(t0, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
      activeEvents: ['motion detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    bf.markTriggersCleared(t0 + 19_000, 'motion detected', []);
    assert.equal(
      bf.tryMatchCandidate({devSn: 'SN1', storagePath: '/event1_clip1.zxvideo', cipherId: 1, clipMs: t0 - 2_000}),
      true
    );
    assert.ok(bf.clip);
    bf.prepareDownload(bf.clip, t0 + 25_000);
    bf.finalizeDownloadEnd(t0 + 40_000, true, false);
    assert.ok(bf.pending && bf.pending.hasFollowUpQueried());

    // Event #2 arrives at t0+57s while Event #1 is running its follow-up query
    bf.queueEvent(t0 + 57_000, {
      eventName: 'person detected',
      personName: 'Alice',
      reason: 'person detected (Alice)',
      evPriority: 200,
      recordingActive: true,
      activeEvents: ['person detected'],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bf.queued && bf.queued.getTriggerAt() === t0 + 57_000);

    // Event #2's clip started at t0+53s (4s pre-roll): Event #1 follow-up query MUST NOT steal it
    const event2PreRollClip = {
      devSn: 'SN1',
      storagePath: '/event2_preroll.zxvideo',
      cipherId: 2,
      clipMs: t0 + 53_000,
    };
    assert.equal(bf.tryMatchCandidate(event2PreRollClip), false);
    assert.equal(bf.hasDownloadedPath('/event2_preroll.zxvideo'), false);

    // Genuine AT-16 split clip from Event #1's own activity span (t0+16s <= clearedAt t0+19s) MUST still match Event #1
    const event1SplitClip = {
      devSn: 'SN1',
      storagePath: '/event1_split2.zxvideo',
      cipherId: 3,
      clipMs: t0 + 16_000,
    };
    assert.equal(bf.tryMatchCandidate(event1SplitClip), true);
    assert.equal(bf.clip?.storagePath, '/event1_split2.zxvideo');

    // Once Event #1 finishes/drops and Event #2 promotes to pending, Event #2 matches its pre-roll clip cleanly
    bf.dropUnfulfilledPending(t0 + 70_000, false);
    assert.equal(bf.pending?.getTriggerAt(), t0 + 57_000);
    assert.equal(bf.tryMatchCandidate(event2PreRollClip), true);
    assert.equal(bf.clip?.storagePath, '/event2_preroll.zxvideo');
  });

  it('caps clipQueue at MAX_BACKFILL_CLIP_QUEUE (64), dropping oldest clips and logging drops', () => {
    // Verify: clipQueue never exceeds MAX_BACKFILL_CLIP_QUEUE when matching new candidates or requeueing a failed
    // download, dropping the oldest queued clip and logging a warning.
    assert.equal(MAX_BACKFILL_CLIP_QUEUE, 64);
    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    try {
      for (let i = 0; i < 70; i++) {
        assert.equal(
          bf.tryMatchCandidate({
            devSn: 'SN1',
            storagePath: '/clip_' + i + '.zxvideo',
            cipherId: i + 1,
            clipMs: 1000 + i * 1000,
          }),
          true
        );
      }
      const job = bf.getPendingJob();
      assert.ok(job);
      assert.equal(bf.clipQueue.length, 64);
      assert.equal(bf.clip?.storagePath, '/clip_6.zxvideo');
      assert.equal(bf.clipQueue[63].storagePath, '/clip_69.zxvideo');
      assert.deepEqual(
        job.getMatchedClipPaths(),
        bf.clipQueue.map((c) => c.storagePath)
      );
      assert.equal(warnings.length, 6);

      // A clip older than every queued clip is immediately dropped without displacing newer clips.
      assert.equal(
        bf.tryMatchCandidate({
          devSn: 'SN1',
          storagePath: '/clip_too_old.zxvideo',
          cipherId: 999,
          clipMs: 500,
        }),
        false
      );
      assert.equal(bf.clipQueue.length, 64);
      assert.equal(bf.clip?.storagePath, '/clip_6.zxvideo');
      assert.equal(job.hasMatchedClipPath('/clip_too_old.zxvideo'), false);
      assert.equal(job.getMatchedClipPaths().length, 64);
      assert.equal(warnings.length, 7);

      // Requeueing an active clip when clipQueue is already at capacity preserves activeClip at index 0.
      bf.prepareDownload(
        {
          storagePath: '/clip_retry.zxvideo',
          cipherId: 1000,
          clipMs: 2000,
          downloadAttempts: 0,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        80_000
      );
      bf.finalizeDownloadEnd(80_000, false, false);
      assert.equal(bf.clipQueue.length, 64);
      assert.equal(bf.clip?.storagePath, '/clip_retry.zxvideo');
      assert.equal(bf.clipQueue[1].storagePath, '/clip_7.zxvideo');
      assert.equal(job.hasMatchedClipPath('/clip_6.zxvideo'), false);
      assert.equal(job.getMatchedClipPaths().length, 63);
      assert.equal(warnings.length, 8);

      while (job.shiftNextClipForDownload()) {
        // Drain all kept clips.
      }
      assert.equal(job.completeCurrentDownload(), 'completed');
    } finally {
      log.warn = origWarn;
    }
  });

  it('drops an unrecoverable clip once downloadAttempts reaches 3 and honors viewer preemption', () => {
    // Verify: a clip failing on attempt 3 is not re-queued (remains in downloadedPaths), viewer preemption never
    // re-queues or starts continuation, and isCompletedDownloadStop recognizes DOWNLOAD_COMPLETED_INITIATOR.
    assert.equal(DOWNLOAD_COMPLETED_INITIATOR, 'eufy/download-finished');
    assert.equal(isCompletedDownloadStop(true, 'bridge-timer'), true);
    assert.equal(isCompletedDownloadStop(false, 'eufy/download-finished'), true);
    assert.equal(isCompletedDownloadStop(false, 'bridge-timer'), false);

    const bf = makeBackfill({alwaysBackfill: true});
    bf.queueEvent(1000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.equal(bf.tryMatchCandidate({devSn: 'SN1', storagePath: '/bad.zxvideo', cipherId: 1, clipMs: 1200}), true);
    assert.ok(bf.clip);

    // Attempt 1 and 2 re-queue; attempt 3 drops the clip permanently
    const a1 = bf.prepareDownload(bf.clip, 2000);
    assert.equal(a1.downloadAttempts, 1);
    bf.finalizeDownloadEnd(2500, false, false);
    assert.equal(bf.clip?.storagePath, '/bad.zxvideo');

    const a2 = bf.prepareDownload(bf.clip, 7000);
    assert.equal(a2.downloadAttempts, 2);
    bf.finalizeDownloadEnd(7500, false, false);
    assert.equal(bf.clip?.storagePath, '/bad.zxvideo');

    const a3 = bf.prepareDownload(bf.clip, 12000);
    assert.equal(a3.downloadAttempts, 3);
    bf.finalizeDownloadEnd(12500, false, false);
    assert.equal(bf.clip, null);
    assert.equal(bf.clipQueue.length, 0);
    assert.equal(bf.hasDownloadedPath('/bad.zxvideo'), true);
    assert.equal(bf.continuation, false);

    // Preempted failed download does not re-queue, does not set continuation, and does not schedule follow-up query
    const bfPreempt = makeBackfill({alwaysBackfill: true});
    bfPreempt.queueEvent(10_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
      activeEvents: [],
      isLiveWithVideo: false,
      runtimeExtended: false,
    });
    assert.ok(bfPreempt.pending);
    bfPreempt.pending.lastActivityAt = 40_000;
    assert.equal(
      bfPreempt.tryMatchCandidate({devSn: 'SN1', storagePath: '/preempt.zxvideo', cipherId: 2, clipMs: 11_000}),
      true
    );
    assert.ok(bfPreempt.clip);
    bfPreempt.prepareDownload(bfPreempt.clip, 15_000);
    bfPreempt.finalizeDownloadEnd(16_000, false, true);
    assert.equal(bfPreempt.activeClip, null);
    assert.equal(bfPreempt.clip, null);
    assert.equal(bfPreempt.clipQueue.length, 0);
    assert.equal(bfPreempt.lastDownloadFailedAt, 0);
    assert.equal(bfPreempt.continuation, false);
    assert.equal(bfPreempt.pending, null);
    assert.equal(bfPreempt.active, null);
  });
});
