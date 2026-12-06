/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the FramePipeline domain model (src/domain/camera/frame-pipeline.js): persistent FFmpeg encoder
 * lifecycle, keyframe burst windows, live/download frame pacing, FPS measurement, and zero-allocation hot-path buffers.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {describe, it, mock, afterEach} = require('node:test');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../../helpers/test-env');

const {W, H, FRAME} = require('../../../../src/config');
const {TRACE_EVENTS, TRACE_FLAGS, hashYuvFrame64} = require('../../../../src/trace');
const {
  DEFAULT_LIVE_FRAME_PACE_MS,
  MAX_LIVE_BURST_FRAMES,
  computeRawvideoThreadQueueSize,
  FramePipeline,
} = require('../../../../src/domain/camera/frame-pipeline');

afterEach(() => {
  mock.timers.reset();
});

/**
 * @typedef {EventEmitter & {
 *   pid: number,
 *   exitCode: number|null,
 *   signalCode: string|null,
 *   signals: Array<NodeJS.Signals|number|undefined>,
 *   videoWrites: Uint8Array[],
 *   audioWrites: Uint8Array[],
 *   kill: (sig?: NodeJS.Signals|number) => boolean,
 *   stdin: { writable: boolean, writableNeedDrain: boolean, write: (buf: Uint8Array) => boolean },
 *   stdio: Array<{ writable: boolean, writableNeedDrain: boolean, write: (buf: Uint8Array) => boolean }|null>,
 * }} FakeEncoderProcess
 */

/**
 * Creates a fake FFmpeg encoder ChildProcess with writable stdin and optional audio pipe (stdio[3]).
 *
 * @param {Record<string, unknown>} [overrides] - Optional property overrides.
 * @returns {FakeEncoderProcess}
 */
function makeFakeEncoder(overrides = {}) {
  /** @type {Array<NodeJS.Signals|number|undefined>} */
  const signals = [];
  /** @type {Uint8Array[]} */
  const videoWrites = [];
  /** @type {Uint8Array[]} */
  const audioWrites = [];
  const stdin = {
    writable: true,
    writableNeedDrain: false,
    /** @param {Uint8Array} buf */
    write: (buf) => {
      videoWrites.push(buf);
      return true;
    },
  };
  const audioPipe = {
    writable: true,
    writableNeedDrain: false,
    /** @param {Uint8Array} buf */
    write: (buf) => {
      audioWrites.push(buf);
      return true;
    },
  };
  return Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    signals,
    videoWrites,
    audioWrites,
    /** @param {NodeJS.Signals|number} [sig] */
    kill: (sig) => {
      signals.push(sig);
      return true;
    },
    stdin,
    stdio: [stdin, null, null, audioPipe],
    ...overrides,
  });
}

describe('FramePipeline hot-path buffers and frame state', () => {
  it('reuses decoderReadBuf, alternates 2-slot liveFrameRing without aliasing, and recycles downloadFramePool', () => {
    // Verify: hot-path buffers allocate lazily once and mutate in place without aliasing frame and lastFrame.
    const initialSnap = Buffer.alloc(FRAME, 7);
    const fp = new FramePipeline({initialSnapshot: initialSnap, useHwaccel: false, now: 1000});

    assert.equal(fp.getLastFrame(), initialSnap);
    assert.equal(fp.hasCachedSnapshot(), true);
    assert.equal(fp.hasValidSnapshotFrame(), true);
    assert.equal(fp.getDecoderReadBuffer(), null);
    assert.equal(fp.getLiveFrameRing(), null);

    const readBuf1 = fp.acquireDecoderReadBuffer();
    const readBuf2 = fp.acquireDecoderReadBuffer();
    assert.equal(readBuf1, readBuf2);
    assert.equal(readBuf1.length, FRAME);

    const rawA = Buffer.alloc(FRAME, 11);
    const rawB = Buffer.alloc(FRAME, 22);
    const slot1 = fp.acquireNextLiveFrameSlot(rawA);
    fp.commitDecodedFrame(slot1, slot1, 1100);
    assert.equal(fp.getCurrentFrame(), slot1);
    assert.equal(fp.getLastFrame(), slot1);
    assert.equal(fp.getFrameTimestamp(), 1100);
    assert.equal(fp.isFrameNew(), true);
    assert.equal(fp.hasFreshFrame(2500, 2000), true);
    assert.equal(fp.hasFreshFrame(3500, 2000), false);

    const slot2 = fp.acquireNextLiveFrameSlot(rawB);
    assert.notEqual(slot1, slot2);
    const liveRing = fp.getLiveFrameRing();
    assert.ok(liveRing);
    assert.equal(liveRing.length, 2);
    fp.commitDecodedFrame(slot2, slot2, 1200);
    assert.equal(fp.getCurrentFrame(), slot2);
    assert.equal(fp.getLastFrame(), slot1, 'prevFrame becomes clean snapshot so liveFrame and lastFrame never alias');

    const dl1 = fp.acquireDownloadFrameBuffer(rawA);
    const dl2 = fp.acquireDownloadFrameBuffer(rawB);
    fp.commitDownloadFrame(dl1, 1300);
    fp.commitDownloadFrame(dl2, 1400);
    assert.equal(fp.getDownloadFramePoolCount(), 1, 'previous download frame is recycled into downloadFramePool');

    const recycled = fp.acquireDownloadFrameBuffer(rawA);
    assert.equal(recycled, dl1);
    assert.equal(fp.getDownloadFramePoolCount(), 0);

    fp.commitDownloadFrame(recycled, 1500);
    fp.commitDownloadFrame(dl2, 1600);
    assert.equal(fp.getDownloadFramePoolCount(), 2);
    fp.clearDownloadFramePool();
    assert.equal(fp.getDownloadFramePoolCount(), 0);
  });

  it('tracks snapshot card render freshness and preserves fresh session frames into lastFrame', () => {
    // Verify: needsCardSnapshotRefresh, markCardsRendered, preserveCurrentAsLastFrame, and resetActiveFrames work.
    const fp = new FramePipeline({now: 1000});
    assert.equal(fp.hasCachedSnapshot(), false);
    assert.equal(fp.hasValidSnapshotFrame(), false);
    assert.equal(fp.hasFreshSessionFrame(), false);
    assert.equal(fp.preserveCurrentAsLastFrame(), false);

    const snap = Buffer.alloc(FRAME, 33);
    fp.setLastFrame(snap);
    assert.equal(fp.needsCardSnapshotRefresh(), true);
    fp.markCardsRendered();
    assert.equal(fp.needsCardSnapshotRefresh(), false);

    const live = Buffer.alloc(FRAME, 44);
    fp.setCurrentFrame(live);
    fp.setFrameTimestamp(1250);
    fp.setFrameNew(true);
    assert.equal(fp.hasCurrentFrame(), true);
    assert.equal(fp.hasFreshSessionFrame(), true);
    assert.equal(fp.preserveCurrentAsLastFrame(), true);
    const preservedLast = fp.getLastFrame();
    assert.ok(preservedLast);
    assert.notEqual(preservedLast, live, 'preserved snapshot is an independent Buffer copy');
    assert.equal(preservedLast[0], 44);

    fp.resetActiveFrames();
    assert.equal(fp.getCurrentFrame(), null);
    assert.equal(fp.isFrameNew(), false);
    assert.equal(fp.getBufferedLiveFrameCount(), 0);

    // Mid-session detach (resetActiveFrames) copies lastFrame into snapshotHoldBuf when aliasing liveFrameRing[0|1]
    // and recycles all queued liveFrames into downloadFramePool without mutating an in-flight backpressured lastSent.
    const detachEnc = makeFakeEncoder();
    fp.attachEncoder(detachEnc, 1500);
    const ringSlot0 = fp.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xaa));
    fp.commitDecodedFrame(ringSlot0, ringSlot0, 1500);
    assert.equal(fp.getLastFrame(), ringSlot0);

    for (let b = 0; b < 3; b++) {
      const buffered = fp.bufferLiveFrame(Buffer.alloc(FRAME, 0xb0 + b), 1501 + b);
      assert.equal(buffered.buffered, true);
    }
    assert.equal(fp.getBufferedLiveFrameCount(), 3);
    assert.equal(fp.getDownloadFramePoolCount(), 0);

    fp.resetActiveFrames();
    assert.equal(fp.getBufferedLiveFrameCount(), 0);
    assert.equal(fp.getDownloadFramePoolCount(), 3, 'resetActiveFrames must recycle queued liveFrames into pool');
    const heldSnap1 = fp.getLastFrame();
    assert.ok(heldSnap1);
    assert.notEqual(heldSnap1, ringSlot0, 'resetActiveFrames must detach lastFrame from liveFrameRing[0|1]');
    assert.equal(heldSnap1[0], 0xaa);

    // Overwrite both liveFrameRing slots on re-wake: heldSnap1 must remain intact (0xaa)
    fp.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xcc));
    const ringSlotNext = fp.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xdd));
    assert.equal(heldSnap1[0], 0xaa, 'snapshotHoldBuf must isolate lastFrame from subsequent liveFrameRing writes');

    // If heldSnap1 was written to stdin and stdin is still backpressured, a subsequent detach must not overwrite it
    fp.writeVideoFrame(heldSnap1, heldSnap1, 1600);
    detachEnc.stdin.writableNeedDrain = true;
    fp.commitDecodedFrame(ringSlotNext, ringSlotNext, 1610);
    fp.resetActiveFrames();
    const heldSnap2 = fp.getLastFrame();
    assert.ok(heldSnap2);
    assert.equal(heldSnap2[0], 0xdd);
    assert.equal(heldSnap1[0], 0xaa, 'in-flight backpressured snapshotHoldBuf must not be mutated in place');
  });

  it('paces live burst frames, drops oldest above maxBurstFrames, and advances download frames', () => {
    // Verify: bufferLiveFrame queues TCP bursts, caps at MAX_LIVE_BURST_FRAMES, and consumeNextLiveFrame drains at
    // DEFAULT_LIVE_FRAME_PACE_MS without recycling ring slots into downloadFramePool.
    const fp = new FramePipeline({now: 1000});
    const enc = makeFakeEncoder();
    fp.attachEncoder(enc, 1000);
    assert.equal(MAX_LIVE_BURST_FRAMES, 45, 'MAX_LIVE_BURST_FRAMES must hold 3.0s (45 frames) at 15 fps');

    const baseSlot = fp.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 1));
    fp.commitDecodedFrame(baseSlot, baseSlot, 1000);

    for (let i = 0; i < MAX_LIVE_BURST_FRAMES + 2; i++) {
      const res = fp.bufferLiveFrame(Buffer.alloc(FRAME, i + 10), 1010 + i, {
        canBuffer: true,
        maxBurstFrames: MAX_LIVE_BURST_FRAMES,
        minIntervalMs: DEFAULT_LIVE_FRAME_PACE_MS,
      });
      assert.equal(res.buffered, true);
      assert.equal(res.dropped, i >= MAX_LIVE_BURST_FRAMES);
    }
    assert.equal(fp.getBufferedLiveFrameCount(), MAX_LIVE_BURST_FRAMES);
    assert.equal(fp.getDownloadFramePoolCount(), 0, 'evicted burst buffers are immediately reused in place');

    fp.markFrameEncoded(baseSlot, 1020);
    assert.equal(fp.canAdvanceLiveFrame(1050, DEFAULT_LIVE_FRAME_PACE_MS, true), false);
    assert.equal(fp.consumeNextLiveFrame(1050, DEFAULT_LIVE_FRAME_PACE_MS, true), null);

    const nextLive = fp.consumeNextLiveFrame(1090, DEFAULT_LIVE_FRAME_PACE_MS, true);
    assert.ok(Buffer.isBuffer(nextLive));
    assert.equal(nextLive[0], 12);
    assert.equal(fp.getBufferedLiveFrameCount(), MAX_LIVE_BURST_FRAMES - 1);
    assert.equal(fp.getDownloadFramePoolCount(), 0, 'liveFrameRing slot is never pushed into downloadFramePool');

    fp.markFrameEncoded(nextLive, 1100);
    assert.equal(fp.canAdvanceDownloadFrame(1120, DEFAULT_LIVE_FRAME_PACE_MS, true), false);
    assert.equal(fp.canAdvanceDownloadFrame(1170, DEFAULT_LIVE_FRAME_PACE_MS, true), true);

    assert.equal(computeRawvideoThreadQueueSize(5), 2);
    assert.equal(computeRawvideoThreadQueueSize(15), 2);
    assert.equal(computeRawvideoThreadQueueSize(30), 4);
    assert.equal(computeRawvideoThreadQueueSize(60), 8);
  });

  it(
    'records LIVE_QUEUE_BUF, triggers adaptive trace window on >45 burst overflow, ' +
      'and traces BF_FRAME_COMMIT stamped with the active session corrId',
    async () => {
      // Verify: FramePipeline stamps traceCamId once, emits LIVE_QUEUE_BUF with dropped flag, opens the adaptive trace
      // window on burst overflow (> 45 frames), and emits BF_FRAME_COMMIT in commitDownloadFrame; both events carry
      // the session ID set via setTraceSessionId() in corrId (0 before any session and after it is cleared).
      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'fp-trace-overflow-'));
      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
      const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
      process.env.BRIDGE_TRACE_DIR = traceDir;
      process.env.BRIDGE_TRACE_MODE = 'adaptive';

      /** @type {typeof import('../../../../src/trace')|null} */
      let isolatedTrace = null;
      try {
        isolatedTrace = /** @type {typeof import('../../../../src/trace')} */ (require('../../../../src/trace'));
        const {FramePipeline: IsolatedFramePipeline, MAX_LIVE_BURST_FRAMES: IsolatedMaxBurst} =
          /** @type {typeof import('../../../../src/domain/camera/frame-pipeline')} */ (
            require('../../../../src/domain/camera/frame-pipeline')
          );
        assert.equal(IsolatedMaxBurst, 45);

        assert.equal(isolatedTrace.TRACE_ENABLED, true);
        await isolatedTrace.initTraceSession([{name: 'burst_cam', mode: 'rtsp'}], {
          traceDir,
          mode: 'adaptive',
          maxMb: 4,
          redact: 'default',
          autoProbes: false,
        });

        const fp = new IsolatedFramePipeline({now: 1000});
        assert.equal(fp.getTraceCamId(), 255);
        assert.equal(fp.setTraceCamId(-1), false);
        assert.equal(fp.setTraceCamId(255), false);
        assert.equal(fp.setTraceCamId(2), true);
        assert.equal(fp.getTraceCamId(), 2);
        assert.equal(fp.setTraceCamId(4), false, 'traceCamId must be settable at most once per Camera');
        assert.equal(fp.getTraceCamId(), 2);

        const enc = makeFakeEncoder();
        fp.attachEncoder(enc, 1000);
        const baseSlot = fp.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 1));
        fp.commitDecodedFrame(baseSlot, baseSlot, 1000);
        const preSessionDl = fp.acquireDownloadFrameBuffer(Buffer.alloc(FRAME, 170));
        fp.commitDownloadFrame(preSessionDl, 1005);
        fp.setTraceSessionId(7);

        // Buffer 45 burst frames: adaptive window stays closed while <= MAX_LIVE_BURST_FRAMES (45)
        for (let i = 0; i < IsolatedMaxBurst; i++) {
          const res = fp.bufferLiveFrame(Buffer.alloc(FRAME, 10 + i), 1010 + i);
          assert.equal(res.buffered, true);
          assert.equal(res.dropped, false);
        }
        const preOverflowSummary = isolatedTrace.getTraceSummary();
        assert.equal(preOverflowSummary.enabled, true);
        assert.equal(preOverflowSummary.window_active, false);

        // Frame 46 overflows liveFrames (> 45): evicts oldest, sets dropped=true, and opens adaptive trace window!
        const overflowRes = fp.bufferLiveFrame(Buffer.alloc(FRAME, 99), 1060);
        assert.equal(overflowRes.buffered, true);
        assert.equal(overflowRes.dropped, true);
        const postOverflowSummary = isolatedTrace.getTraceSummary();
        assert.equal(postOverflowSummary.enabled, true);
        assert.equal(postOverflowSummary.window_active, true);

        // While adaptive window is open, commitDownloadFrame records BF_FRAME_COMMIT with YUV hash
        const dlBuf = fp.acquireDownloadFrameBuffer(Buffer.alloc(FRAME, 180));
        fp.commitDownloadFrame(dlBuf, 1200);
        fp.setTraceSessionId(0);
        const postSessionDl = fp.acquireDownloadFrameBuffer(Buffer.alloc(FRAME, 190));
        fp.commitDownloadFrame(postSessionDl, 1300);

        await isolatedTrace.closeTraceSession();
        isolatedTrace = null;

        const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
        const headerLen = ebtrBuf.readUInt32LE(8);
        const recordsOffset = 12 + headerLen;
        /**
         * @type {Array<{
         *   eventId: number,
         *   camId: number,
         *   flags: number,
         *   corrId: number,
         *   v0: number,
         *   v1: number,
         *   v2: number,
         *   v3: number,
         * }>}
         */
        const records = [];
        for (let off = recordsOffset; off < ebtrBuf.length; off += 32) {
          records.push({
            eventId: ebtrBuf.readUInt16LE(off + 8),
            camId: ebtrBuf.readUInt8(off + 10),
            flags: ebtrBuf.readUInt8(off + 11),
            corrId: ebtrBuf.readUInt32LE(off + 12),
            v0: ebtrBuf.readInt32LE(off + 16),
            v1: ebtrBuf.readInt32LE(off + 20),
            v2: ebtrBuf.readInt32LE(off + 24),
            v3: ebtrBuf.readInt32LE(off + 28),
          });
        }

        const queueRecs = records.filter((r) => r.eventId === TRACE_EVENTS.LIVE_QUEUE_BUF);
        assert.equal(queueRecs.length, IsolatedMaxBurst + 1);
        assert.equal(queueRecs[0].camId, 2);
        assert.equal(queueRecs[0].v0, 1);
        assert.equal(queueRecs[0].v2, 0);
        assert.deepEqual(
          queueRecs.map((r) => r.corrId),
          new Array(IsolatedMaxBurst + 1).fill(7),
          'every LIVE_QUEUE_BUF during session 7 carries corrId 7'
        );

        const overflowRec = queueRecs[IsolatedMaxBurst];
        assert.equal(overflowRec.camId, 2);
        assert.equal(overflowRec.v0, IsolatedMaxBurst);
        assert.equal(overflowRec.v1, 0);
        assert.equal(overflowRec.v2, 1);
        assert.ok((overflowRec.flags & TRACE_FLAGS.DROPPED) !== 0);

        const bfRecs = records.filter((r) => r.eventId === TRACE_EVENTS.BF_FRAME_COMMIT);
        assert.equal(bfRecs.length, 3);
        const expectedHash = hashYuvFrame64(dlBuf, W * H, new Int32Array(2));
        assert.equal(bfRecs[1].camId, 2);
        assert.equal(bfRecs[1].v0, expectedHash[0]);
        assert.equal(bfRecs[1].v1, expectedHash[1]);
        assert.deepEqual(
          bfRecs.map((r) => r.corrId),
          [0, 7, 0],
          'BF_FRAME_COMMIT corrId is 0 before the session, 7 during it, and 0 after it is cleared'
        );
      } finally {
        if (isolatedTrace) {
          await isolatedTrace.closeTraceSession();
        }
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) {
            delete require.cache[key];
          }
        }
        for (const [key, mod] of savedCache) {
          require.cache[key] = mod;
        }
        if (prevTraceDir === undefined) {
          delete process.env.BRIDGE_TRACE_DIR;
        } else {
          process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        }
        if (prevTraceMode === undefined) {
          delete process.env.BRIDGE_TRACE_MODE;
        } else {
          process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        }
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );
});

describe('FramePipeline encoder lifecycle, pacing, FPS, and hwaccel fallback', () => {
  it('guards unspawned/exited processes, escalates shutdown SIGTERM to SIGKILL, and kills wedged encoders', () => {
    // Verify: canSignalProcess rejects pid<=0, stopEncoderProcess escalates after 2s, and killForOffline SIGKILLs.
    mock.timers.enable({apis: ['setTimeout']});
    assert.equal(FramePipeline.canSignalProcess(null), false);
    assert.equal(FramePipeline.canSignalProcess({pid: 0, kill: () => true}), false);
    assert.equal(FramePipeline.canSignalProcess({pid: 99, kill: () => true}), true);
    assert.equal(FramePipeline.hasProcessExited({exitCode: 0}), true);
    assert.equal(FramePipeline.hasProcessExited({exitCode: null, signalCode: 'SIGTERM'}), true);
    assert.equal(FramePipeline.hasProcessExited({exitCode: null, signalCode: null}), false);

    const fp = new FramePipeline({useHwaccel: true, now: 1000});
    const enc = makeFakeEncoder();
    fp.attachEncoder(enc, 1000);
    assert.equal(fp.hasEncoderProcess(), true);
    assert.equal(fp.hasWritableEncoderStdin(), true);
    assert.equal(fp.isEncoderStdinBackpressured(), false);
    assert.equal(fp.isEncoderWedged(11001, 10000), true);

    fp.killWedgedEncoder();
    assert.deepEqual(enc.signals, ['SIGKILL']);

    const enc2 = makeFakeEncoder();
    fp.attachEncoder(enc2, 2000);
    fp.stopEncoderProcess();
    assert.deepEqual(enc2.signals, ['SIGTERM']);
    mock.timers.tick(2000);
    assert.deepEqual(enc2.signals, ['SIGTERM', 'SIGKILL']);

    const enc3 = makeFakeEncoder();
    fp.attachEncoder(enc3, 3000);
    assert.equal(fp.detachEncoderIfMatch(enc), false);
    assert.equal(fp.detachEncoderIfMatch(enc3), true);
    assert.equal(fp.hasEncoderProcess(), false);

    const enc4 = makeFakeEncoder();
    fp.attachEncoder(enc4, 4000);
    assert.equal(fp.killForOffline(), true);
    assert.deepEqual(enc4.signals, ['SIGKILL']);
    assert.equal(fp.hasEncoderProcess(), false);
    assert.equal(fp.killForOffline(), false);
  });

  it('controls keyframe bursts, frame write cadence, audio ticks, FPS measurement, and encoder status summary', () => {
    // Verify: shouldWriteEncoderFrame honors idle_fps, live_fps, burst, and backfill lead; writeAudioTick skips
    // backpressured pipes without consuming audio; and resolveEncoderCodec reflects disableHwaccel().
    const fp = new FramePipeline({useHwaccel: true, now: 1000});
    const enc = makeFakeEncoder();
    fp.attachEncoder(enc, 1000);

    assert.equal(fp.isInKeyframeBurst(2499), true);
    assert.equal(fp.isInKeyframeBurst(2500), false);
    fp.configureSessionBurst(true, 3000);
    assert.equal(fp.isInKeyframeBurst(3001), false);
    fp.triggerKeyframeBurst(3000, 1500);
    assert.equal(fp.isInKeyframeBurst(4000), true);

    assert.equal(fp.markConsumerConnected(4000, false), true);
    assert.equal(fp.markConsumerConnected(4100, false), false);
    fp.clearConsumerConnected();
    assert.equal(fp.markConsumerConnected(4200, true), true);

    const frame = Buffer.alloc(FRAME, 5);
    fp.setLastWriteAt(5000);
    assert.equal(
      fp.shouldWriteEncoderFrame(5100, {
        isLive: false,
        isBackfill: false,
        stateChanged: false,
        inBurst: false,
        liveFps: 15,
        idleFps: 5,
      }),
      false
    );
    assert.equal(
      fp.shouldWriteEncoderFrame(5200, {
        isLive: false,
        isBackfill: false,
        stateChanged: false,
        inBurst: false,
        liveFps: 15,
        idleFps: 5,
      }),
      true
    );

    fp.writeVideoFrame(frame, frame, 6000);
    fp.writeVideoFrame(frame, frame, 6500);
    fp.writeVideoFrame(frame, frame, 7000);
    assert.equal(enc.videoWrites.length, 3);
    assert.equal(fp.getLastWriteAt(), 7000);
    assert.equal(fp.getLastSentFrame(), frame);
    assert.equal(fp.hasEncoderSourceChanged(frame), false);
    assert.equal(fp.getMeasuredFps() > 0, true);

    let consumed = 0;
    const pcm = Buffer.alloc(16, 9);
    assert.equal(
      fp.writeAudioTick(() => {
        consumed++;
        return pcm;
      }),
      true
    );
    assert.equal(consumed, 1);
    const audioOut = enc.stdio[3];
    assert.ok(audioOut);
    audioOut.writableNeedDrain = true;
    assert.equal(
      fp.writeAudioTick(() => {
        consumed++;
        return pcm;
      }),
      false
    );
    assert.equal(consumed, 1, 'backpressured audio pipe must not consume queued audio chunks');

    assert.equal(fp.resolveActiveHwaccel('vaapi'), 'vaapi');
    assert.equal(fp.resolveEncoderCodec('vaapi'), 'h264_vaapi');
    fp.disableHwaccel();
    assert.equal(fp.resolveActiveHwaccel('vaapi'), '');
    assert.equal(fp.resolveEncoderCodec('vaapi'), 'libx264');

    const summary = fp.toEncoderStatusSummary(7500, {
      pausedForOffline: false,
      sessionActive: true,
      globalHwaccel: 'vaapi',
    });
    assert.equal(summary.running, true);
    assert.equal(summary.codec, 'libx264');
    assert.equal(summary.hwaccel_fallback, true);
    assert.equal(summary.consumer_connected, true);
    assert.equal(summary.target_fps, 15);
    assert.equal(summary.last_write_ago_secs, 0.5);

    // Backfill at 10 fps uses 10 fps frame cadence (96ms) while keeping persistent encoder LIVE_FPS (15 -> 17ms)
    // minimum write spacing so post-drain wakeups at +20ms are never rejected as < 25ms.
    fp.writeVideoFrame(frame, frame, 8000);
    assert.equal(
      fp.shouldWriteEncoderFrame(
        8070,
        {
          isLive: true,
          stateChanged: false,
          inBurst: false,
          liveFps: 15,
          idleFps: 5,
        },
        10
      ),
      false,
      '10 fps backfill cadence (96ms) must hold steady frames at +70ms even when persistent encoder liveFps is 15'
    );
    assert.equal(
      fp.shouldWriteEncoderFrame(
        8100,
        {
          isLive: true,
          stateChanged: true,
          inBurst: false,
          liveFps: 15,
          idleFps: 5,
        },
        10
      ),
      true,
      '10 fps backfill frame 20ms after a stdin drain is written immediately (no rawvideo min-spacing blackout)'
    );
  });

  it(
    'thins sustained liveFrames standing backlog down to low-latency target ' + 'while leaving transient bursts intact',
    () => {
      // Verify: transient <30-tick bursts drop/thin 0 frames; a sustained >6-frame standing backlog thins 1 oldest
      // frame every 4 consumed ticks down to 6 frames (recycling buffers into downloadFramePool); an overflow at
      // MAX_LIVE_BURST_FRAMES primes immediate thinning; resetActiveFrames() resets backlog counters cleanly.
      const fp = new FramePipeline({now: 1000});
      const fakeEnc = {stdin: {writable: true, writableNeedDrain: false, write: () => true}};
      fp.attachEncoder(fakeEnc, 1000);
      const seed = Buffer.alloc(FRAME, 0x10);
      fp.commitDecodedFrame(seed, seed, 1000);
      fp.markFrameEncoded(seed, 1000);

      // 1. Transient 20-frame burst consumed for 20 ticks (< 30 sustained ticks): 0 frames thinned
      const scratch = Buffer.alloc(FRAME, 0x20);
      for (let i = 1; i <= 20; i++) {
        scratch[0] = i;
        assert.deepEqual(fp.bufferLiveFrame(scratch, 1005 + i), {buffered: true, dropped: false});
      }
      assert.equal(fp.getBufferedLiveFrameCount(), 20);
      let now = 1000;
      for (let t = 1; t <= 20; t++) {
        now += 67;
        scratch[0] = 40 + t;
        fp.bufferLiveFrame(scratch, now - 5);
        const consumed = fp.consumeNextLiveFrame(now, 62, true);
        assert.ok(consumed);
        fp.markFrameEncoded(consumed, now);
      }
      assert.equal(fp.getBufferedLiveFrameCount(), 20, 'Transient <30-tick burst must not thin frames prematurely');

      // 2. Continue steady 15 fps arrivals for 100 more ticks: sustained backlog thins smoothly down to 6 frames
      for (let t = 1; t <= 100; t++) {
        now += 67;
        scratch[0] = (80 + t) & 0xff;
        fp.bufferLiveFrame(scratch, now - 5);
        const consumed = fp.consumeNextLiveFrame(now, 62, true);
        assert.ok(consumed);
        fp.markFrameEncoded(consumed, now);
      }
      assert.equal(
        fp.getBufferedLiveFrameCount() <= 7,
        true,
        'Sustained standing backlog must recover down to low-latency target (<=7), got ' +
          fp.getBufferedLiveFrameCount()
      );
      assert.equal(
        fp.getDownloadFramePoolCount() >= 14,
        true,
        'Thinned liveFrames must be recycled back into downloadFramePool'
      );

      // 3. Overflow at MAX_LIVE_BURST_FRAMES (45) primes immediate thinning without waiting another 30 ticks
      fp.resetActiveFrames();
      fp.commitDecodedFrame(seed, seed, now);
      fp.markFrameEncoded(seed, now);
      let overflowed = false;
      for (let i = 1; i <= MAX_LIVE_BURST_FRAMES + 2; i++) {
        scratch[0] = i & 0xff;
        if (fp.bufferLiveFrame(scratch, now + 1).dropped) {
          overflowed = true;
        }
      }
      assert.equal(overflowed, true);
      assert.equal(fp.getBufferedLiveFrameCount(), MAX_LIVE_BURST_FRAMES);
      for (let t = 1; t <= 12; t++) {
        now += 67;
        scratch[0] = (180 + t) & 0xff;
        fp.bufferLiveFrame(scratch, now - 5);
        const consumed = fp.consumeNextLiveFrame(now, 62, true);
        assert.ok(consumed);
        fp.markFrameEncoded(consumed, now);
      }
      assert.equal(
        fp.getBufferedLiveFrameCount() <= MAX_LIVE_BURST_FRAMES - 2,
        true,
        'Overflow must prime immediate thinning to restore headroom within 12 ticks, got ' +
          fp.getBufferedLiveFrameCount()
      );
    }
  );
});
