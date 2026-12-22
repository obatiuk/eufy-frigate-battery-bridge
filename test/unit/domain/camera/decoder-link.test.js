// Verify: DecoderLink owns the decoder backpressure FSM, refuses illegal transitions, mutates pre-allocated A/V packet
// queues in place, and manages P2P/RTSP spawn backoff and retry timers identically to StreamSession.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the DecoderLink domain sub-model (src/domain/camera/decoder-link.js).
 */
'use strict';

const {describe, it, mock, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  DecoderLink,
  MAX_LIVE_PENDING_VIDEO_PACKETS,
  MAX_DOWNLOAD_PENDING_VIDEO_PACKETS,
  MAX_LIVE_PENDING_AUDIO_PACKETS,
  MAX_DOWNLOAD_PENDING_AUDIO_PACKETS,
} = require('../../../../src/domain/camera/decoder-link');

afterEach(() => {
  mock.timers.reset();
});

/**
 * Builds a standalone DecoderSessionHost test stub and paired DecoderLink instance without Camera or StreamSession.
 *
 * @param {{
 *   id?: number,
 *   active?: boolean,
 *   mode?: string,
 *   p2pReady?: boolean,
 *   onTransition?: (prev: string, next: string, reason: string) => void,
 *   onRefused?: (prev: string, next: string, reason: string) => void,
 * }} [overrides] - Initial host state and FSM callbacks.
 * @returns {{
 *   link: DecoderLink,
 *   state: {
 *     id: number,
 *     active: boolean,
 *     mode: string,
 *     p2pReady: boolean,
 *     droppedFrames: number,
 *     firstFrameAt: number,
 *     rtspRetryCleared: number,
 *     videoCodec: string,
 *     videoWidth: number,
 *     videoHeight: number,
 *   },
 * }}
 */
function makeDecoderFixture(overrides = {}) {
  const state = {
    id: overrides.id ?? 0,
    active: overrides.active ?? false,
    mode: overrides.mode ?? '',
    p2pReady: overrides.p2pReady ?? false,
    droppedFrames: 0,
    firstFrameAt: 0,
    rtspRetryCleared: 0,
    videoCodec: 'h264',
    videoWidth: 1920,
    videoHeight: 1080,
  };
  /** @type {DecoderLink|null} */
  let linkRef = null;
  const host = {
    get active() {
      return state.active;
    },
    get mode() {
      return state.mode;
    },
    getDecoder() {
      if (!linkRef) {
        throw new Error('DecoderLink not initialized');
      }
      return linkRef;
    },
    getId() {
      return state.id;
    },
    isCurrent(/** @type {number} */ sessionId, mode = '') {
      return Boolean(state.active && state.id === sessionId && (!mode || state.mode === mode));
    },
    isBackfillPlayback() {
      return Boolean(state.active && state.mode === 'download');
    },
    canIngestP2pPacket() {
      return Boolean(state.active && state.p2pReady);
    },
    recordDroppedFrame() {
      state.droppedFrames++;
    },
    setFirstFrameAt(/** @type {number} */ ts) {
      state.firstFrameAt = ts;
    },
    clearRtspRetryTimer() {
      state.rtspRetryCleared++;
    },
    updateStreamFormat(/** @type {string} */ codec, /** @type {number} */ width, /** @type {number} */ height) {
      state.videoCodec = codec;
      state.videoWidth = width;
      state.videoHeight = height;
    },
  };
  const link = new DecoderLink(
    {
      get active() {
        return host.active;
      },
      get mode() {
        return host.mode;
      },
      getDecoder: () => host.getDecoder(),
      getId: () => host.getId(),
      isCurrent: (sessionId, mode = '') =>
        Boolean(state.active && state.id === sessionId && (!mode || state.mode === mode)),
      isBackfillPlayback: () => host.isBackfillPlayback(),
      canIngestP2pPacket: () => host.canIngestP2pPacket(),
      recordDroppedFrame: () => host.recordDroppedFrame(),
      setFirstFrameAt: (ts) => host.setFirstFrameAt(ts),
      clearRtspRetryTimer: () => host.clearRtspRetryTimer(),
      updateStreamFormat: (codec, width, height) => host.updateStreamFormat(codec, width, height),
    },
    {
      onTransition: overrides.onTransition,
      onRefused: overrides.onRefused,
    }
  );
  linkRef = link;
  return {link, state};
}

describe('DecoderLink backpressure FSM and packet queues', () => {
  it('transitions decoder states, pauses/resumes stdout, and drains bounded A/V packets to EOF', () => {
    // Verify: decoder FSM transitions DETACHED -> HANDSHAKING -> DECODING -> PAUSED_BACKPRESSURE -> FLUSHING_EOF ->
    // DETACHED while preserving queued packets across pause/resume.
    /** @type {string[]} */
    const transitions = [];
    const {link, state} = makeDecoderFixture({
      id: 1,
      active: true,
      mode: 'download',
      p2pReady: true,
      onTransition: (prev, next, reason) => transitions.push(prev + '->' + next + ':' + reason),
    });

    /** @type {Uint8Array[]} */
    const writtenVideo = [];
    /** @type {Uint8Array[]} */
    const writtenAudio = [];
    let paused = 0;
    let resumed = 0;
    let videoEnded = false;
    let audioEnded = false;
    let inputFlushingMarked = 0;
    const audioOut = {readableLength: 64};
    const dec = {
      stdin: {
        writable: true,
        writableNeedDrain: false,
        /** @param {Uint8Array} pkt */
        write(pkt) {
          writtenVideo.push(pkt);
        },
        end() {
          videoEnded = true;
        },
      },
      stdout: {
        readableEnded: false,
        closed: false,
        on() {},
        pause() {
          paused++;
        },
        resume() {
          resumed++;
        },
      },
      audioStdin: {
        writable: true,
        writableNeedDrain: false,
        /** @param {Uint8Array} pkt */
        write(pkt) {
          writtenAudio.push(pkt);
        },
        end() {
          audioEnded = true;
        },
      },
      audioStdout: audioOut,
      markInputFlushing() {
        inputFlushingMarked++;
      },
    };

    assert.equal(link.hasProcess(), false);
    assert.equal(link.enqueueOrWriteAudioPacket(Buffer.from([1]), true), true, 'queues audio while decoder spawns');
    link.attach(dec, 1000, true);
    assert.equal(link.hasProcess(), true);
    assert.equal(link.isProcess(dec), true);
    assert.equal(link.isActive(dec, 1, 'download'), true);
    assert.equal(link.isActive(dec, 1, 'p2p'), false);
    assert.equal(link.isActive(dec, 2), false);
    assert.equal(link.getState(), 'handshaking');
    assert.equal(writtenAudio.length, 1);
    assert.equal(link.isPipeDrained(), false, 'unread audioStdout bytes keep pipe undrained');
    audioOut.readableLength = 0;
    assert.equal(link.isPipeDrained(), true);

    link.markDecoding();
    assert.equal(link.getState(), 'decoding');

    link.pauseStdout();
    assert.equal(link.getState(), 'paused_backpressure');
    assert.equal(link.isStdoutPaused(), true);
    assert.equal(paused, 1);

    link.enqueueOrWriteVideoPacket(Buffer.from([9]), true);
    assert.equal(writtenVideo.length, 0, 'video packet stays queued while stdout is paused');
    assert.equal(link.hasPendingVideoPackets(), true);

    link.markInputEnded(true);
    assert.equal(link.isInputEnded(), true);
    assert.equal(inputFlushingMarked, 1, 'markInputEnded notifies decoder pair inputFlushing');
    assert.equal(videoEnded, false, 'stdin stays open until paused video packet drains');
    assert.equal(audioEnded, true, 'audio pipe closes immediately when audio queue is empty');

    link.resumeStdout(true);
    assert.equal(link.isStdoutPaused(), false);
    assert.equal(resumed, 1);
    assert.equal(writtenVideo.length, 1);
    assert.equal(videoEnded, true);
    assert.equal(link.getState(), 'flushing_eof');
    assert.equal(link.shouldDeferDetachOnExit(dec), true);

    state.firstFrameAt = 1500;
    assert.equal(link.detach(), dec);
    assert.equal(link.getState(), 'detached');
    assert.equal(link.hasProcess(), false);
    assert.equal(state.firstFrameAt, 0);
    assert.equal(state.rtspRetryCleared, 1);
    assert.equal(state.videoCodec, '');
    assert.equal(state.videoWidth, 0);
    assert.equal(state.videoHeight, 0);
    assert.deepEqual(transitions, [
      'detached->handshaking:decoder attached',
      'handshaking->decoding:first frame decoded',
      'decoding->paused_backpressure:high watermark reached',
      'paused_backpressure->decoding:low watermark resumed',
      'decoding->flushing_eof:input pipe ended',
      'flushing_eof->detached:decoder detached',
    ]);
  });

  it('reports refused decoder state transitions via onRefused without mutating state', () => {
    // Verify: disallowed decoder transitions invoke onRefused and preserve the current decoder state.
    /** @type {string[]} */
    const refused = [];
    const {link} = makeDecoderFixture({
      onRefused: (prev, next, reason) => {
        refused.push(prev + '->' + next + ':' + reason);
      },
    });
    assert.equal(link.transitionTo('decoding', 'skipped handshaking'), 'detached');
    assert.equal(link.getState(), 'detached');
    assert.deepEqual(refused, ['detached->decoding:skipped handshaking']);
  });

  it('queues detached backfill video packets during spawn backoff and latches EOF before attach', () => {
    // Verify: enqueueOrWriteVideoPacket queues packets while detached only when isBackfillPlayback() &&
    // canIngestP2pPacket() && !isInputEnded(), and attach invokes markInputFlushing() if EOF arrived early.
    const {link, state} = makeDecoderFixture({id: 1, active: true, mode: 'p2p', p2pReady: true});
    assert.equal(
      link.enqueueOrWriteVideoPacket(Buffer.from([0x11]), true),
      false,
      'Live P2P must drop compressed video packets when no decoder is attached'
    );
    assert.equal(link.hasPendingVideoPackets(), false);

    state.id = 2;
    state.mode = 'download';
    state.p2pReady = false;
    link.resetPipeState();
    assert.equal(
      link.enqueueOrWriteVideoPacket(Buffer.from([0x22]), true),
      false,
      'Backfill must not queue packets while !canIngestP2pPacket()'
    );

    state.p2pReady = true;
    assert.equal(link.enqueueOrWriteVideoPacket(Buffer.from([0x31]), true), true);
    assert.equal(link.enqueueOrWriteVideoPacket(Buffer.from([0x32]), true), true);
    assert.equal(link.enqueueOrWriteAudioPacket(Buffer.from([0xa1]), true), true);
    assert.equal(link.getPendingVideoPacketCount(), 2);
    assert.equal(link.getPendingAudioPacketCount(), 1);

    link.markInputEnded(true);
    assert.equal(
      link.enqueueOrWriteVideoPacket(Buffer.from([0x33]), true),
      false,
      'Must stop queuing detached backfill packets once inputEnded is latched'
    );
    assert.equal(link.getPendingVideoPacketCount(), 2);

    /** @type {Uint8Array[]} */
    const drainedVideo = [];
    /** @type {Uint8Array[]} */
    const drainedAudio = [];
    let flushingMarked = 0;
    let videoEnded = false;
    let audioEnded = false;
    link.attach(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write(pkt) {
            drainedVideo.push(pkt);
            return true;
          },
          end() {
            videoEnded = true;
          },
        },
        audioStdin: {
          writable: true,
          writableNeedDrain: false,
          write(pkt) {
            drainedAudio.push(pkt);
            return true;
          },
          end() {
            audioEnded = true;
          },
        },
        markInputFlushing() {
          flushingMarked++;
        },
      },
      3050,
      true
    );
    assert.equal(flushingMarked, 1, 'attach must call markInputFlushing() when inputEnded was set early');
    assert.equal(drainedVideo.length, 2);
    assert.equal(drainedAudio.length, 1);
    assert.equal(videoEnded, true);
    assert.equal(audioEnded, true);
    assert.equal(link.getState(), 'flushing_eof');
  });

  it('evicts oldest packets in place and increments droppedFrames when pending A/V queues overflow', () => {
    // Verify: live/download video and audio queues enforce MAX_*_PENDING_*_PACKETS bounds with drop-oldest eviction,
    // reset pending counts cleanly, and increment droppedFrames by evicted packet counts.
    const makeSeqPacket = (/** @type {number} */ seq) => {
      const buf = Buffer.alloc(2);
      buf.writeUInt16BE(seq);
      return buf;
    };
    const makeDecoderPipes = () => {
      /** @type {Uint8Array[]} */
      const drainedVideo = [];
      /** @type {Uint8Array[]} */
      const drainedAudio = [];
      const dec = {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          /** @param {Uint8Array} pkt */
          write(pkt) {
            drainedVideo.push(pkt);
            return true;
          },
          end() {},
        },
        stdout: {readableEnded: false, closed: false, on() {}, pause() {}, resume() {}},
        audioStdin: {
          writable: true,
          writableNeedDrain: true,
          /** @param {Uint8Array} pkt */
          write(pkt) {
            drainedAudio.push(pkt);
            return true;
          },
          end() {},
        },
        markInputFlushing() {},
      };
      return {dec, drainedVideo, drainedAudio};
    };

    // 1. Live video (150) overflow by 3
    const liveVideo = makeDecoderFixture({id: 1, active: true, mode: 'p2p', p2pReady: true});
    const liveVidPipes = makeDecoderPipes();
    liveVideo.link.attach(liveVidPipes.dec, 1000, true);
    liveVideo.link.markDecoding();
    liveVideo.link.pauseStdout();
    for (let i = 0; i < MAX_LIVE_PENDING_VIDEO_PACKETS + 3; i++) {
      assert.equal(liveVideo.link.enqueueOrWriteVideoPacket(makeSeqPacket(i), true), true);
    }
    assert.equal(liveVideo.link.getPendingVideoPacketCount(), 150);
    assert.equal(liveVideo.state.droppedFrames, 3);
    liveVideo.link.resumeStdout();
    liveVideo.link.drainPendingInput(true);
    assert.equal(liveVidPipes.drainedVideo.length, 150);
    assert.equal(Buffer.from(liveVidPipes.drainedVideo[0]).readUInt16BE(0), 3);

    liveVideo.link.pauseStdout();
    liveVideo.link.enqueueOrWriteVideoPacket(makeSeqPacket(999), true);
    assert.equal(liveVideo.link.getPendingVideoPacketCount(), 1);
    liveVideo.link.resetPipeState();
    assert.equal(liveVideo.link.getPendingVideoPacketCount(), 0);
    assert.equal(liveVideo.link.getPendingAudioPacketCount(), 0);

    // 2. Live audio (200) overflow by 2
    const liveAudio = makeDecoderFixture({id: 1, active: true, mode: 'p2p', p2pReady: true});
    const liveAudPipes = makeDecoderPipes();
    liveAudio.link.attach(liveAudPipes.dec, 1000, true);
    for (let i = 0; i < MAX_LIVE_PENDING_AUDIO_PACKETS + 2; i++) {
      assert.equal(liveAudio.link.enqueueOrWriteAudioPacket(makeSeqPacket(i), true), true);
    }
    assert.equal(liveAudio.link.getPendingAudioPacketCount(), 200);
    assert.equal(liveAudio.state.droppedFrames, 2);
    liveAudPipes.dec.audioStdin.writableNeedDrain = false;
    liveAudio.link.drainPendingInput(true);
    assert.equal(liveAudPipes.drainedAudio.length, 200);
    assert.equal(Buffer.from(liveAudPipes.drainedAudio[0]).readUInt16BE(0), 2);

    // 3. Download video (2400) overflow by 4
    const dlVideo = makeDecoderFixture({id: 2, active: true, mode: 'download', p2pReady: true});
    for (let i = 0; i < MAX_DOWNLOAD_PENDING_VIDEO_PACKETS + 4; i++) {
      assert.equal(dlVideo.link.enqueueOrWriteVideoPacket(makeSeqPacket(i), true), true);
    }
    assert.equal(dlVideo.link.getPendingVideoPacketCount(), 2400);
    assert.equal(dlVideo.state.droppedFrames, 4);
    const dlVidPipes = makeDecoderPipes();
    dlVideo.link.attach(dlVidPipes.dec, 1000, true);
    assert.equal(dlVidPipes.drainedVideo.length, 2400);
    assert.equal(Buffer.from(dlVidPipes.drainedVideo[0]).readUInt16BE(0), 4);

    // 4. Download audio (3000) overflow by 5
    const dlAudio = makeDecoderFixture({id: 2, active: true, mode: 'download', p2pReady: true});
    for (let i = 0; i < MAX_DOWNLOAD_PENDING_AUDIO_PACKETS + 5; i++) {
      assert.equal(dlAudio.link.enqueueOrWriteAudioPacket(makeSeqPacket(i), true), true);
    }
    assert.equal(dlAudio.link.getPendingAudioPacketCount(), 3000);
    assert.equal(dlAudio.state.droppedFrames, 5);
    const dlAudPipes = makeDecoderPipes();
    dlAudPipes.dec.audioStdin.writableNeedDrain = false;
    dlAudio.link.attach(dlAudPipes.dec, 1000, true);
    assert.equal(dlAudPipes.drainedAudio.length, 3000);
    assert.equal(Buffer.from(dlAudPipes.drainedAudio[0]).readUInt16BE(0), 5);
  });

  it('owns spawn backoff state, P2P retry timer, RTSP handshake checks, and detachIfMatch lifecycle', () => {
    // Verify: DecoderLink owns spawnState, scopes P2P backoff to the active session ID, schedules and clears P2P retry
    // timers, evaluates RTSP handshake/stall windows, and preserves pendingStops across detach and session end.
    mock.timers.enable({apis: ['setTimeout']});
    const {link, state: hostState} = makeDecoderFixture({id: 1, active: true, mode: 'p2p', p2pReady: true});
    const spawnState = link.getSpawnState();
    assert.equal(spawnState.p2pFailures, 0);
    assert.equal(spawnState.p2pRetryAfterAt, 0);
    assert.equal(spawnState.p2pSessionId, -1);
    assert.equal(spawnState.rtspSpawnFailures, 0);
    assert.equal(spawnState.rtspSessionId, -1);
    assert.equal(spawnState.pendingStops instanceof Set, true);
    assert.equal(spawnState.pendingStops.size, 0);

    assert.equal(link.isP2pSpawnBackedOff(1500), false);
    spawnState.p2pSessionId = 1;
    spawnState.p2pFailures = 2;
    spawnState.p2pRetryAfterAt = 5000;
    spawnState.rtspSessionId = 1;
    spawnState.rtspSpawnFailures = 3;
    assert.equal(link.isP2pSpawnBackedOff(4999), true);
    assert.equal(link.isP2pSpawnBackedOff(5000), false);
    hostState.id = 2;
    assert.equal(link.isP2pSpawnBackedOff(4999), false, 'backoff from an older session ID must not block new session');
    hostState.id = 1;

    link.resetP2pBackoff();
    assert.equal(spawnState.p2pFailures, 0);
    assert.equal(spawnState.p2pRetryAfterAt, 0);
    assert.equal(link.isP2pSpawnBackedOff(1500), false);

    link.resetRtspBackoff();
    assert.equal(spawnState.rtspSpawnFailures, 0);

    let fired = 0;
    link.scheduleP2pRetry(1000, () => {
      fired++;
    });
    mock.timers.tick(999);
    assert.equal(fired, 0);
    mock.timers.tick(1);
    assert.equal(fired, 1);

    link.scheduleP2pRetry(1000, () => {
      fired++;
    });
    link.clearP2pRetryTimer();
    mock.timers.tick(1500);
    assert.equal(fired, 1);

    const stopToken = Promise.resolve();
    spawnState.pendingStops.add(stopToken);
    link.scheduleP2pRetry(1000, () => {
      fired++;
    });
    link.detach();
    mock.timers.tick(1500);
    assert.equal(fired, 1, 'detach must clear p2pRetryTimer');
    assert.equal(spawnState.pendingStops.has(stopToken), true, 'detach must preserve in-flight pendingStops');

    const decA = {pid: 101};
    const decB = {pid: 102};
    link.attach(decA, 1000, false);
    assert.equal(link.getSpawnedAt(), 1000);
    assert.equal(link.isRtspHandshaking(1399), false);
    assert.equal(link.isRtspHandshaking(1400), true);
    assert.equal(link.isStalledPast(8499, 7500), false);
    assert.equal(link.isStalledPast(8500, 7500), true);
    assert.equal(link.detachIfMatch(decB, true), false);
    assert.equal(link.isProcess(decA), true);
    assert.equal(link.getSpawnedAt(), 1000);
    assert.equal(link.detachIfMatch(decA, true), true);
    assert.equal(link.hasProcess(), false);
    assert.equal(link.getSpawnedAt(), 0);
    assert.equal(link.getState(), 'detached');

    spawnState.p2pFailures = 2;
    spawnState.p2pRetryAfterAt = 9000;
    spawnState.rtspSpawnFailures = 4;
    link.scheduleP2pRetry(1000, () => {
      fired++;
    });
    hostState.firstFrameAt = 4200;
    link.resetForSessionEnd();
    mock.timers.tick(1500);
    assert.equal(fired, 1, 'resetForSessionEnd must clear p2pRetryTimer');
    assert.equal(spawnState.p2pFailures, 0);
    assert.equal(spawnState.p2pRetryAfterAt, 0);
    assert.equal(spawnState.rtspSpawnFailures, 0);
    assert.equal(hostState.firstFrameAt, 0);
    assert.equal(spawnState.pendingStops.has(stopToken), true);
  });
});
