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
  DOWNLOAD_FRAME_HIGH_WATERMARK,
  MAX_DOWNLOADED_PATHS_HISTORY,
  BackfillState,
} = require('../../../../src/domain/camera/backfill-state');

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

  it('bounds downloadedPaths FIFO history and signals decoder pause at high watermark', () => {
    // Verify: recordDownloadedPath caps Set size at MAX_DOWNLOADED_PATHS_HISTORY and bufferFrame triggers pause at
    // DOWNLOAD_FRAME_HIGH_WATERMARK.
    const bf = makeBackfill();
    for (let i = 0; i < MAX_DOWNLOADED_PATHS_HISTORY + 5; i++) {
      bf.recordDownloadedPath('/clip_' + i + '.zxvideo');
    }
    assert.equal(bf.downloadedPaths.size, MAX_DOWNLOADED_PATHS_HISTORY);
    assert.equal(bf.downloadedPaths.has('/clip_0.zxvideo'), false);
    assert.equal(bf.downloadedPaths.has('/clip_' + (MAX_DOWNLOADED_PATHS_HISTORY + 4) + '.zxvideo'), true);

    assert.equal(bf.bufferFrame(false, Buffer.alloc(4), 50).buffered, false, 'Frame 0 commits directly');
    let paused = false;
    for (let i = 0; i < DOWNLOAD_FRAME_HIGH_WATERMARK; i++) {
      const res = bf.bufferFrame(true, Buffer.alloc(4), 50);
      paused = paused || res.shouldPauseDecoder;
    }
    assert.equal(paused, true);
    assert.equal(bf.decodedFrames, DOWNLOAD_FRAME_HIGH_WATERMARK);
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
    assert.ok(bf.clip);
    bf.prepareDownload(bf.clip, 2000);
    bf.bufferFrame(true, Buffer.alloc(4), 10);
    bf.markTransferFinished(3000, 0);
    bf.continuation = true;

    assert.equal(bf.hasContinuation(), true);
    bf.resetTransferState();
    assert.equal(bf.finished, false);
    assert.equal(bf.finishedAt, 0);
    assert.equal(bf.frames.length, 0);

    bf.clearActiveForLiveSession();
    assert.equal(bf.active, null);
    assert.equal(bf.hasContinuation(), false);

    bf.continuation = true;
    bf.clearActiveClipAfterLiveEnd();
    assert.equal(bf.activeClip, null);
    assert.equal(bf.hasContinuation(), false);
  });

  it(
    'tracks source videoFPS for 10 fps night-vision pacing, 20/30 fps Bresenham decimation, ' +
      'and wallclock deadlines',
    () => {
      // Verify: BackfillState paces < LIVE_FPS clips natively (e.g. 10 fps night vision), decimates > LIVE_FPS clips
      // (20/30 fps -> 15 fps) from Frame 0 without inflating remaining frame estimates, and computes drift-free
      // wallclock target timestamps that re-anchor cleanly after transfer pauses.
      const bf10 = makeBackfill({alwaysBackfill: true});
      bf10.prepareDownload(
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
      for (let i = 0; i < 60; i++) {
        bf10.recordVideoPacket(10);
      }
      assert.equal(bf10.getPlaybackFps(), 10);
      assert.equal(bf10.getFramePaceMs(), 96);
      bf10.markPlaybackStarted(10_000);
      bf10.recordFirstActiveFrame();
      bf10.bufferFrame(true, Buffer.alloc(4), 100);
      bf10.bufferFrame(true, Buffer.alloc(4), 100);
      assert.equal(bf10.resolveNextFrameAt(10_005), 10_100, 'Frame 1 on 10 fps clip targets +100ms');
      assert.equal(
        bf10.formatTransferCompleteLog(59, 0, {sessionId: 1}).includes('at 10 fps') &&
          bf10.formatTransferCompleteLog(59, 0, {sessionId: 1}).includes('estClipDuration=6.0s'),
        true,
        'Transfer complete log on 10 fps 60-packet clip must report 10 fps and 6.0s duration'
      );

      // Re-anchoring after a >2-frame transfer stall prevents fast-forwarding buffered frames
      assert.equal(bf10.resolveNextFrameAt(10_800), 10_800);
      bf10.consumeBufferedFrame(10_800);
      assert.equal(bf10.resolveNextFrameAt(10_810), 10_900, 'Subsequent frame steps +100ms from re-anchored clock');

      // 20 fps source clip (120 frames = 6.0s) decimates cleanly to 90 frames at 15 fps (Frame 0 always kept)
      const bf20 = makeBackfill({alwaysBackfill: true});
      bf20.prepareDownload(
        {
          storagePath: '/day_20fps.zxvideo',
          cipherId: 2,
          clipMs: 2000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        6000
      );
      for (let i = 0; i < 120; i++) {
        bf20.recordVideoPacket(20);
      }
      assert.equal(bf20.getPlaybackFps(), 15);
      let kept = 0;
      for (let i = 0; i < 120; i++) {
        const hasCurrent = i > 0;
        if (bf20.acceptDecodedFrame(hasCurrent)) {
          kept++;
          if (!hasCurrent) {
            bf20.markPlaybackStarted(20_000);
            bf20.recordFirstActiveFrame();
          } else {
            bf20.bufferFrame(true, Buffer.alloc(4), 200);
          }
        }
      }
      assert.equal(kept, 90, '120 frames at 20 fps must Bresenham-decimate to 90 frames at 15 fps');
      assert.equal(bf20.decodedFrames, 90);
      while (bf20.consumeBufferedFrame()) {
        // Drain all 89 buffered frames so playedFrames === 90.
      }
      assert.equal(
        bf20.computeRemainingFrames(0),
        1,
        'computeRemainingFrames must scale 20 fps packet count to 15 fps output frames (0 buffered + 1 active, not 30)'
      );
    }
  );

  it('queues per-frame playback FPS across mid-clip metadata.videoFPS transitions and re-anchors deadlines', () => {
    // Verify: mid-clip metadata.videoFPS transitions (15 fps -> 10 fps and 10 fps -> 15 fps) during 6x burst arrival
    // preserve the earlier segment's playbackFps while queued frames drain and re-anchor playbackAnchorAt /
    // playbackAnchorFrame at consumption time without jumping +2s into the future or fast-forwarding.
    const bf = makeBackfill({alwaysBackfill: true});
    bf.prepareDownload(
      {
        storagePath: '/mixed_15_to_10fps.zxvideo',
        cipherId: 3,
        clipMs: 3000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      9000
    );

    // 60 packets arrive at 15 fps; Frame 0 + 9 frames play out while 20 frames sit buffered and 30 remain in decoder
    for (let i = 0; i < 60; i++) {
      bf.recordVideoPacket(15);
    }
    for (let i = 0; i < 30; i++) {
      const hasCurrent = i > 0;
      assert.equal(bf.acceptDecodedFrame(hasCurrent), true);
      if (!hasCurrent) {
        bf.markPlaybackStarted(10_000);
        bf.recordFirstActiveFrame();
      } else {
        bf.bufferFrame(true, Buffer.alloc(4, i), 200);
      }
    }
    for (let step = 1; step <= 9; step++) {
      const tickNow = 10_000 + Math.round((step * 1000) / 15);
      bf.consumeBufferedFrame(tickNow);
    }
    assert.equal(bf.playedFrames, 10);
    assert.equal(bf.frames.length, 20);
    assert.equal(bf.getPlaybackFps(), 15);

    // Now 60 IR night-vision packets arrive in a 6x burst with videoFPS = 10 while 50 15-fps frames remain unplayed!
    for (let i = 0; i < 60; i++) {
      bf.recordVideoPacket(10);
    }
    assert.equal(
      bf.getPlaybackFps(),
      15,
      'Arrival of 10 fps burst packets must not overwrite playbackFps while 15 fps frames remain queued'
    );
    assert.equal(bf.getFramePaceMs(), 62);

    // Decode remaining 30 15-fps frames + first 20 10-fps frames into bf.frames
    for (let i = 30; i < 80; i++) {
      assert.equal(bf.acceptDecodedFrame(true), true);
      bf.bufferFrame(true, Buffer.alloc(4, i), 200);
    }
    assert.equal(bf.getPlaybackFps(), 15);

    // Consume remaining 50 15-fps frames (playedFrames 10 -> 60, ending at t = 13_933)
    let last15At = 10_600;
    for (let step = 10; step < 60; step++) {
      const expectedAt = 10_000 + Math.round((step * 1000) / 15);
      assert.equal(bf.getPlaybackFps(), 15, 'Frame ' + step + ' must still pace at 15 fps');
      assert.equal(bf.resolveNextFrameAt(expectedAt - 20), expectedAt);
      bf.consumeBufferedFrame(expectedAt);
      last15At = expectedAt;
    }
    assert.equal(bf.playedFrames, 60);
    assert.equal(last15At, 13_933);

    // Frame 60 (first 10 fps frame) is now at the head of bf.frames: playbackFps switches to 10 and re-anchors cleanly
    assert.equal(bf.getPlaybackFps(), 10, 'Head of queue at Frame 60 must switch playbackFps to 10');
    assert.equal(bf.getFramePaceMs(), 96);
    assert.equal(
      bf.resolveNextFrameAt(13_935),
      14_033,
      'Re-anchored 10 fps deadline must step +100ms from 13_933 (14_033), never jumping +2s to 16_000'
    );
    bf.consumeBufferedFrame(14_033);
    assert.equal(bf.resolveNextFrameAt(14_040), 14_133);

    // Reverse transition: 10 fps -> 15 fps after 30 frames re-anchors without fast-forwarding past frames
    const bfRev = makeBackfill({alwaysBackfill: true});
    bfRev.prepareDownload(
      {
        storagePath: '/mixed_10_to_15fps.zxvideo',
        cipherId: 4,
        clipMs: 4000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      9500
    );
    for (let i = 0; i < 30; i++) bfRev.recordVideoPacket(10);
    for (let i = 0; i < 30; i++) bfRev.recordVideoPacket(15);
    for (let i = 0; i < 60; i++) {
      const hasCurrent = i > 0;
      assert.equal(bfRev.acceptDecodedFrame(hasCurrent), true);
      if (!hasCurrent) {
        bfRev.markPlaybackStarted(20_000);
        bfRev.recordFirstActiveFrame();
      } else {
        bfRev.bufferFrame(true, Buffer.alloc(4, i), 200);
      }
    }
    assert.equal(bfRev.getPlaybackFps(), 10);
    let last10At = 20_000;
    for (let step = 1; step < 30; step++) {
      const expectedAt = 20_000 + step * 100;
      assert.equal(bfRev.getPlaybackFps(), 10);
      bfRev.consumeBufferedFrame(expectedAt);
      last10At = expectedAt;
    }
    assert.equal(last10At, 22_900);
    assert.equal(bfRev.getPlaybackFps(), 15);
    assert.equal(bfRev.resolveNextFrameAt(22_905), 22_967);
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
});
