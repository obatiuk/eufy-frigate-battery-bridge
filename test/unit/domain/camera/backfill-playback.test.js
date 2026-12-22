// Verify: BackfillPlayback owns backfill frame buffering, watermarks, Bresenham VFR decimation, and wallclock pacing.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the BackfillPlayback domain sub-model (src/domain/camera/backfill-playback.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  DOWNLOAD_FRAME_HIGH_WATERMARK,
  DOWNLOAD_FRAME_LOW_WATERMARK,
  BackfillPlayback,
} = require('../../../../src/domain/camera/backfill-playback');

describe('BackfillPlayback frame buffering, watermarks, and continuation markers', () => {
  it('commits Frame 0 directly, enforces high/low watermarks and buffer cap, and clears host continuation', () => {
    // Verify: bufferFrame skips buffering before Frame 0, triggers decoder pause at DOWNLOAD_FRAME_HIGH_WATERMARK,
    // drops frames above maxBufferFrames, reports isBelowLowWatermark at DOWNLOAD_FRAME_LOW_WATERMARK, and clears
    // continuation on recordFirstActiveFrame.
    const hostState = {continuation: true};
    const pb = new BackfillPlayback({
      hasContinuation: () => hostState.continuation,
      clearContinuation: () => {
        hostState.continuation = false;
      },
    });

    assert.equal(pb.hasBufferedFrames(), false);
    assert.equal(pb.hasDecodedAnyFrame(), false);
    assert.equal(pb.hasPlayedPastFirstFrame(1), true, 'active continuation reports past first frame during handshake');
    assert.equal(pb.bufferFrame(false, Buffer.alloc(4), 50).buffered, false, 'Frame 0 commits directly');

    pb.markPlaybackStarted(5000);
    pb.recordFirstActiveFrame();
    assert.equal(hostState.continuation, false, 'Frame 0 clears continuation on host');
    assert.equal(pb.getPlaybackStartedAt(), 5000);
    assert.equal(pb.hasDecodedAnyFrame(), true);
    assert.equal(pb.getDecodedFrames(), 1);
    assert.equal(pb.getPlayedFrames(), 1);
    assert.equal(pb.hasPlayedPastFirstFrame(1), false);

    let paused = false;
    for (let i = 0; i < DOWNLOAD_FRAME_HIGH_WATERMARK; i++) {
      const res = pb.bufferFrame(true, Buffer.alloc(4, i), DOWNLOAD_FRAME_HIGH_WATERMARK);
      paused = paused || res.shouldPauseDecoder;
      assert.equal(res.dropped, false);
    }
    assert.equal(paused, true);
    assert.equal(pb.hasBufferedFrames(), true);
    assert.equal(pb.getBufferedFrames().length, DOWNLOAD_FRAME_HIGH_WATERMARK);
    assert.equal(pb.isBelowLowWatermark(), false);
    assert.equal(pb.getDecodedFrames(), DOWNLOAD_FRAME_HIGH_WATERMARK + 1);

    const overflow = pb.bufferFrame(true, Buffer.alloc(4, 0xff), DOWNLOAD_FRAME_HIGH_WATERMARK);
    assert.equal(overflow.buffered, true);
    assert.equal(overflow.dropped, true);
    assert.equal(pb.getBufferedFrames().length, DOWNLOAD_FRAME_HIGH_WATERMARK);

    while (pb.getBufferedFrames().length > DOWNLOAD_FRAME_LOW_WATERMARK) {
      assert.notEqual(pb.consumeBufferedFrame(), null);
    }
    assert.equal(pb.isBelowLowWatermark(), true);
    assert.equal(pb.hasPlayedPastFirstFrame(1), true);

    pb.resetBufferAndPacing();
    assert.equal(pb.hasBufferedFrames(), false);
    assert.equal(pb.getDecodedFrames(), DOWNLOAD_FRAME_HIGH_WATERMARK + 2, 'transfer reset preserves clip counters');

    pb.resetForDownload();
    assert.equal(pb.getDecodedFrames(), 0);
    assert.equal(pb.getPlayedFrames(), 0);
    assert.equal(pb.getVideoPackets(), 0);
    assert.equal(pb.getPlaybackStartedAt(), 0);
  });
});

describe('BackfillPlayback source FPS tracking, Bresenham decimation, and wallclock pacing', () => {
  it(
    'tracks source videoFPS for 10 fps night-vision pacing, 20/30 fps Bresenham decimation, ' +
      'and wallclock deadlines',
    () => {
      // Verify: BackfillPlayback paces < LIVE_FPS clips natively (e.g. 10 fps night vision), decimates > LIVE_FPS
      // clips (20/30 fps -> 15 fps) from Frame 0 without inflating remaining frame estimates, and computes drift-free
      // wallclock target timestamps that re-anchor cleanly after transfer pauses.
      const pb10 = new BackfillPlayback();
      for (let i = 0; i < 60; i++) {
        pb10.recordVideoPacket(10);
      }
      assert.equal(pb10.getVideoPackets(), 60);
      assert.equal(pb10.estimateOutputFramesFromPackets(), 60);
      assert.equal(pb10.getPlaybackFps(), 10);
      assert.equal(pb10.getFramePaceMs(), 96);
      pb10.markPlaybackStarted(10_000);
      pb10.recordFirstActiveFrame();
      pb10.bufferFrame(true, Buffer.alloc(4), 100);
      pb10.bufferFrame(true, Buffer.alloc(4), 100);
      assert.equal(pb10.resolveNextFrameAt(10_005), 10_100, 'Frame 1 on 10 fps clip targets +100ms');

      // Re-anchoring after a >2-frame transfer stall prevents fast-forwarding buffered frames
      assert.equal(pb10.resolveNextFrameAt(10_800), 10_800);
      pb10.consumeBufferedFrame(10_800);
      assert.equal(pb10.resolveNextFrameAt(10_810), 10_900, 'Subsequent frame steps +100ms from re-anchored clock');

      // 20 fps source clip (120 frames = 6.0s) decimates cleanly to 90 frames at 15 fps (Frame 0 always kept)
      const pb20 = new BackfillPlayback();
      for (let i = 0; i < 120; i++) {
        pb20.recordVideoPacket(20);
      }
      assert.equal(pb20.getPlaybackFps(), 15);
      let kept = 0;
      for (let i = 0; i < 120; i++) {
        const hasCurrent = i > 0;
        if (pb20.acceptDecodedFrame(hasCurrent)) {
          kept++;
          if (!hasCurrent) {
            pb20.markPlaybackStarted(20_000);
            pb20.recordFirstActiveFrame();
          } else {
            pb20.bufferFrame(true, Buffer.alloc(4), 200);
          }
        }
      }
      assert.equal(kept, 90, '120 frames at 20 fps must Bresenham-decimate to 90 frames at 15 fps');
      assert.equal(pb20.getDecodedFrames(), 90);
      while (pb20.consumeBufferedFrame()) {
        // Drain all 89 buffered frames so playedFrames === 90.
      }
      assert.equal(
        pb20.computeRemainingFrames(0),
        1,
        'computeRemainingFrames must scale 20 fps packet count to 15 fps output frames (0 buffered + 1 active, not 30)'
      );
    }
  );

  it('queues per-frame playback FPS across mid-clip metadata.videoFPS transitions and re-anchors deadlines', () => {
    // Verify: mid-clip metadata.videoFPS transitions (15 fps -> 10 fps and 10 fps -> 15 fps) during 6x burst arrival
    // preserve the earlier segment's playbackFps while queued frames drain and re-anchor playbackAnchorAt /
    // playbackAnchorFrame at consumption time without jumping +2s into the future or fast-forwarding.
    const pb = new BackfillPlayback();

    // 60 packets arrive at 15 fps; Frame 0 + 9 frames play out while 20 frames sit buffered and 30 remain in decoder
    for (let i = 0; i < 60; i++) {
      pb.recordVideoPacket(15);
    }
    for (let i = 0; i < 30; i++) {
      const hasCurrent = i > 0;
      assert.equal(pb.acceptDecodedFrame(hasCurrent), true);
      if (!hasCurrent) {
        pb.markPlaybackStarted(10_000);
        pb.recordFirstActiveFrame();
      } else {
        pb.bufferFrame(true, Buffer.alloc(4, i), 200);
      }
    }
    for (let step = 1; step <= 9; step++) {
      const tickNow = 10_000 + Math.round((step * 1000) / 15);
      pb.consumeBufferedFrame(tickNow);
    }
    assert.equal(pb.getPlayedFrames(), 10);
    assert.equal(pb.getBufferedFrames().length, 20);
    assert.equal(pb.getPlaybackFps(), 15);

    // Now 60 IR night-vision packets arrive in a 6x burst with videoFPS = 10 while 50 15-fps frames remain unplayed!
    for (let i = 0; i < 60; i++) {
      pb.recordVideoPacket(10);
    }
    assert.equal(
      pb.getPlaybackFps(),
      15,
      'Arrival of 10 fps burst packets must not overwrite playbackFps while 15 fps frames remain queued'
    );
    assert.equal(pb.getFramePaceMs(), 62);

    // Decode remaining 30 15-fps frames + first 20 10-fps frames into pb.getBufferedFrames()
    for (let i = 30; i < 80; i++) {
      assert.equal(pb.acceptDecodedFrame(true), true);
      pb.bufferFrame(true, Buffer.alloc(4, i), 200);
    }
    assert.equal(pb.getPlaybackFps(), 15);

    // Consume remaining 50 15-fps frames (playedFrames 10 -> 60, ending at t = 13_933)
    let last15At = 10_600;
    for (let step = 10; step < 60; step++) {
      const expectedAt = 10_000 + Math.round((step * 1000) / 15);
      assert.equal(pb.getPlaybackFps(), 15, 'Frame ' + step + ' must still pace at 15 fps');
      assert.equal(pb.resolveNextFrameAt(expectedAt - 20), expectedAt);
      pb.consumeBufferedFrame(expectedAt);
      last15At = expectedAt;
    }
    assert.equal(pb.getPlayedFrames(), 60);
    assert.equal(last15At, 13_933);

    // Frame 60 (first 10 fps frame) is now at the head of buffered frames: playbackFps switches to 10 and re-anchors
    assert.equal(pb.getPlaybackFps(), 10, 'Head of queue at Frame 60 must switch playbackFps to 10');
    assert.equal(pb.getFramePaceMs(), 96);
    assert.equal(
      pb.resolveNextFrameAt(13_935),
      14_033,
      'Re-anchored 10 fps deadline must step +100ms from 13_933 (14_033), never jumping +2s to 16_000'
    );
    pb.consumeBufferedFrame(14_033);
    assert.equal(pb.resolveNextFrameAt(14_040), 14_133);

    // Reverse transition: 10 fps -> 15 fps after 30 frames re-anchors without fast-forwarding past frames
    const pbRev = new BackfillPlayback();
    for (let i = 0; i < 30; i++) pbRev.recordVideoPacket(10);
    for (let i = 0; i < 30; i++) pbRev.recordVideoPacket(15);
    for (let i = 0; i < 60; i++) {
      const hasCurrent = i > 0;
      assert.equal(pbRev.acceptDecodedFrame(hasCurrent), true);
      if (!hasCurrent) {
        pbRev.markPlaybackStarted(20_000);
        pbRev.recordFirstActiveFrame();
      } else {
        pbRev.bufferFrame(true, Buffer.alloc(4, i), 200);
      }
    }
    assert.equal(pbRev.getPlaybackFps(), 10);
    let last10At = 20_000;
    for (let step = 1; step < 30; step++) {
      const expectedAt = 20_000 + step * 100;
      assert.equal(pbRev.getPlaybackFps(), 10);
      pbRev.consumeBufferedFrame(expectedAt);
      last10At = expectedAt;
    }
    assert.equal(last10At, 22_900);
    assert.equal(pbRev.getPlaybackFps(), 15);
    assert.equal(pbRev.resolveNextFrameAt(22_905), 22_967);
  });
});
