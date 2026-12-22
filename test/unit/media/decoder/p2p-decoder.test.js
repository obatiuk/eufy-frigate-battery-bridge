// Verify: P2P/backfill FFmpeg decoders, Annex-B NAL detection, backpressure watermarks,
// and zero-allocation frame buffer reuse in src/media/decoder/p2p-decoder.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for P2P/backfill FFmpeg decoders, Annex-B NAL detection, backpressure watermarks, and zero-allocation
 * frame buffer reuse (src/media/decoder/p2p-decoder.js).
 */
'use strict';

const {execFileSync, spawn, spawnSync} = require('node:child_process');
const {EventEmitter} = require('node:events');
const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {AUDIO, FRAME} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {
  DOWNLOAD_FRAME_HIGH_WATERMARK,
  DOWNLOAD_FRAME_LOW_WATERMARK,
} = require('../../../../src/domain/camera/backfill-state');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {
  configureDecoderHooks,
  setDecoderStopHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  attachDecoderStreams,
  handleDecodedP2pFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
} = require('../../../../src/media/decoder/p2p-decoder');
const {pushFrameToEncoder} = require('../../../../src/media/encoder');

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  setDecoderStopHandler(null);
});

describe('FFmpeg P2P Decoder & Annex-B NAL Parser (src/media/decoder/p2p-decoder.js)', () => {
  it('detects H.264 SPS (NAL=7) and H.265 VPS/SPS (NAL=32/33) across 3-byte and 4-byte Annex-B start codes', () => {
    // Verify: detects H.264 SPS (NAL=7) and H.265 VPS/SPS (NAL=32/33) across 3-byte and 4-byte Annex-B start codes.
    const nonStartBuf = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]);
    assert.equal(findNalHeaderOffset(nonStartBuf, 0), -1);

    // 3-byte start code (00 00 01) + H.264 SPS (NAL type 7 -> 0x67 & 0x1f === 7)
    const h264Sps3Byte = Buffer.from([0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]);
    assert.equal(findNalHeaderOffset(h264Sps3Byte, 0), 3);
    assert.equal(isKeyPacket(h264Sps3Byte, 'H264'), true);
    assert.equal(isKeyPacket(h264Sps3Byte, 'H265'), false);

    // 4-byte start code (00 00 00 01) + H.264 non-IDR slice (NAL type 1 -> 0x41 & 0x1f === 1)
    const h264PFrame = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24, 0x6c]);
    assert.equal(findNalHeaderOffset(h264PFrame, 0), 4);
    assert.equal(isKeyPacket(h264PFrame, 'H264'), false);

    // 4-byte start code + H.265 VPS (NAL type 32 -> (0x40 >> 1) & 0x3f === 32)
    const hevcVps4Byte = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01]);
    assert.equal(isKeyPacket(hevcVps4Byte, 'H265'), true);
    assert.equal(isKeyPacket(hevcVps4Byte, 'H264'), false);

    // 3-byte start code + H.265 SPS (NAL type 33 -> (0x42 >> 1) & 0x3f === 33)
    const hevcSps3Byte = Buffer.from([0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01]);
    assert.equal(isKeyPacket(hevcSps3Byte, 'HEVC'), true);
  });

  it('routes decoded P2P/backfill frames, flushes decoder pipes on EOF, and completes startup probes', () => {
    // Verify: routes decoded P2P/backfill frames, flushes decoder pipes on EOF, and completes startup probes.
    const cam = new Camera(
      {serial: 'T8214T2222222222', mode: 'backfill'},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );

    const t0 = 100000;
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/hdd_data0/Camera02/202611/20261105200709/20261105200709.zxvideo',
        cipherId: 0,
        clipMs: t0 - 20000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      t0
    );

    const frame0 = Buffer.alloc(FRAME, 0x61);
    const frame1 = Buffer.alloc(FRAME, 0x62);

    // Frame 0 in download mode is committed immediately to cam.frame; Frame 1 is buffered into downloadFrames
    handleDecodedP2pFrame(cam, frame0, t0 + 100);
    const sel0 = cam.selectEncoderFrame(t0 + 100).frame;
    assert.ok(sel0);
    assert.equal(sel0[0], 0x61);
    assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, 0);

    handleDecodedP2pFrame(cam, frame1, t0 + 120);
    const sel1 = cam.selectEncoderFrame(t0 + 120).frame;
    assert.ok(sel1);
    assert.equal(sel1[0], 0x61, 'Frame 0 remains current until encoder advances at 15 fps');
    assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, 1);
    assert.equal(cam.getBackfill().getPlayback().getBufferedFrames()[0][0], 0x62);

    // Audio PCM chunk buffering and flushDecoderInput on EOF
    const silenceCheckBuf = Buffer.alloc(3200, 0);
    appendAudioPcmChunk(cam, Buffer.alloc(6400, 0x01));
    assert.notEqual(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);
    assert.notEqual(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);
    assert.equal(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);

    let stdinEnded = false;
    let audioEnded = false;
    let audioWritten = 0;
    cam
      .getSession()
      .getDecoder()
      .attach({
        stdin: {
          writable: true,
          end() {
            stdinEnded = true;
          },
        },
        audioStdin: {
          writable: true,
          write(/** @type {Uint8Array} */ buf) {
            audioWritten += buf.length;
            return true;
          },
          end() {
            audioEnded = true;
          },
        },
      });
    onAudio(cam, {buffer: Buffer.from([1, 2, 3, 4])});
    assert.equal(audioWritten, 4);
    flushDecoderInput(cam);
    assert.equal(stdinEnded, true);
    assert.equal(audioEnded, true);

    // P2P startup snapshot probe auto-stop callback
    const probeCam = new Camera(
      {serial: 'T8161T1111111111', mode: 'p2p'},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    let stoppedReason = '';
    setDecoderStopHandler((_c, reason) => {
      stoppedReason = reason;
    });
    probeCam.beginSession('p2p', t0, false);
    probeCam.startStartupProbe();
    handleDecodedP2pFrame(probeCam, Buffer.alloc(FRAME, 0x71), t0 + 500);
    assert.equal(stoppedReason, '', 'Probe waits until 2s (STARTUP_PROBE_CAPTURE_MS) of video is captured');
    handleDecodedP2pFrame(probeCam, Buffer.alloc(FRAME, 0x72), t0 + 2600);
    assert.equal(stoppedReason, 'startup snapshot captured after 2s stable video');
    setDecoderStopHandler(null);
  });

  it(
    'bounds backfill memory by pausing decoder stdout at DOWNLOAD_FRAME_HIGH_WATERMARK and ' +
      'resuming at DOWNLOAD_FRAME_LOW_WATERMARK',
    () => {
      // Verify: bounds backfill memory by pausing decoder stdout at DOWNLOAD_FRAME_HIGH_WATERMARK and resuming at
      // DOWNLOAD_FRAME_LOW_WATERMARK.
      assert.equal(DOWNLOAD_FRAME_HIGH_WATERMARK, 30);
      assert.equal(DOWNLOAD_FRAME_LOW_WATERMARK, 10);

      const cam = new Camera(
        {serial: 'T8214T2222222222', mode: 'backfill'},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      cam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write() {},
          },
        },
        1000
      );

      const t0 = 10000;
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/hdd_data0/Camera02/202611/20261105200709/20261105200709.zxvideo',
          cipherId: 0,
          clipMs: t0 - 30000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        t0
      );

      let pauseCount = 0;
      let resumeCount = 0;
      let stdinWriteCount = 0;
      let stdinEnded = false;
      let audioEnded = false;
      cam
        .getSession()
        .getDecoder()
        .attach({
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write() {
              stdinWriteCount++;
            },
            end() {
              stdinEnded = true;
            },
          },
          stdout: {
            pause() {
              pauseCount++;
            },
            resume() {
              resumeCount++;
            },
          },
          audioStdin: {
            writable: true,
            writableNeedDrain: false,
            write() {},
            end() {
              audioEnded = true;
            },
          },
        });

      const reusableRaw = Buffer.alloc(FRAME, 0x42);
      // Frame 0 commits immediately to cam.frame
      handleDecodedP2pFrame(cam, reusableRaw, t0 + 100);
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, 0);
      assert.equal(pauseCount, 0);

      // Push frames 1 .. HIGH_WATERMARK (30) into downloadFrames
      for (let i = 1; i <= DOWNLOAD_FRAME_HIGH_WATERMARK; i++) {
        handleDecodedP2pFrame(cam, reusableRaw, t0 + 100 + i);
        if (i < DOWNLOAD_FRAME_HIGH_WATERMARK) {
          assert.equal(pauseCount, 0, 'Must not pause before reaching DOWNLOAD_FRAME_HIGH_WATERMARK');
        }
      }
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, DOWNLOAD_FRAME_HIGH_WATERMARK);
      assert.equal(pauseCount, 1, 'Must pause decoder.stdout at DOWNLOAD_FRAME_HIGH_WATERMARK (30 frames)');
      assert.equal(cam.toStatusSummary(t0).session.decoder_state, 'paused_backpressure');

      // While decoder.stdout is paused, incoming compressed H.264 packets queue in cam.pendingVideoPackets
      // instead of overflowing FFmpeg stdin, and flushDecoderInput defers stdin.end() until drained
      const h264Packet1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x01]);
      const h264Packet2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x02]);
      onVideo(cam, {buffer: h264Packet1, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      onVideo(cam, {buffer: h264Packet2, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      assert.equal(
        cam.getSession().getDecoder().hasPendingVideoPackets(),
        true,
        'Compressed H.264 packets must queue in RAM while decoder stdout is paused'
      );
      assert.equal(stdinWriteCount, 0);

      flushDecoderInput(cam);
      assert.equal(
        stdinEnded,
        false,
        'Must not end dec.stdin while compressed packets are still queued in pendingVideoPackets'
      );
      assert.equal(
        audioEnded,
        true,
        'Must end dec.stdio[3] (audio pipe) immediately on EOF when pendingAudioPackets is empty ' +
          'so FFmpeg never deadlocks waiting for audio while video packets are still queued'
      );

      // Drain frames at 15 fps after Frame 0 warmup down to LOW_WATERMARK + 1 (11 frames) -> still paused
      let tTick = t0 + 3200;
      while (cam.getBackfill().getPlayback().getBufferedFrames().length > DOWNLOAD_FRAME_LOW_WATERMARK + 1) {
        tTick += 67;
        pushFrameToEncoder(cam, tTick);
      }
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, DOWNLOAD_FRAME_LOW_WATERMARK + 1);
      assert.equal(resumeCount, 0, 'Must remain paused above DOWNLOAD_FRAME_LOW_WATERMARK');
      assert.equal(cam.getSession().getDecoder().hasPendingVideoPackets(), true);

      // Next 15 fps tick drains to DOWNLOAD_FRAME_LOW_WATERMARK (10 frames) -> resumes decoder.stdout,
      // drains pendingVideoPackets into dec.stdin, and closes dec.stdin for EOF flush
      tTick += 67;
      pushFrameToEncoder(cam, tTick);
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, DOWNLOAD_FRAME_LOW_WATERMARK);
      assert.equal(resumeCount, 1, 'Must resume decoder.stdout at DOWNLOAD_FRAME_LOW_WATERMARK (10 frames)');
      assert.notEqual(cam.toStatusSummary(tTick).session.decoder_state, 'paused_backpressure');
      assert.equal(
        cam.getSession().getDecoder().hasPendingVideoPackets(),
        false,
        'Queued compressed H.264 packets must drain into dec.stdin on resume'
      );
      assert.equal(stdinWriteCount, 2);
      assert.equal(stdinEnded, true, 'dec.stdin.end() must fire once all queued compressed packets have drained');

      // If FFmpeg child process emits "exit" while dec.stdout is paused at HIGH_WATERMARK with tail frames
      // still buffered in stdout, handleP2pDecoderExit must NOT detach cam.dec until stdout emits "close"
      /** @type {(() => void)|null} */
      let stdoutCloseCb = null;
      const exitDec = {
        stdin: {writable: false, end() {}},
        stdout: {
          readableEnded: false,
          closed: false,
          readableLength: FRAME * 2,
          pause() {
            pauseCount++;
          },
          resume() {
            resumeCount++;
          },
          once(/** @type {string} */ ev, /** @type {() => void} */ fn) {
            if (ev === 'close') {
              stdoutCloseCb = fn;
            }
          },
          on(/** @type {string} */ ev, /** @type {() => void} */ fn) {
            if (ev === 'close') {
              stdoutCloseCb = fn;
            }
          },
        },
        stdio: [null, null, null, null],
      };
      cam.getSession().getDecoder().attach(exitDec);
      while (cam.getBackfill().getPlayback().getBufferedFrames().length < DOWNLOAD_FRAME_HIGH_WATERMARK) {
        handleDecodedP2pFrame(cam, reusableRaw, tTick + 10);
      }
      assert.equal(cam.toStatusSummary(tTick + 10).session.decoder_state, 'paused_backpressure');
      handleP2pDecoderExit(cam, exitDec, {sessionId: cam.getSession().getId(), code: 0});
      assert.equal(
        cam.getSession().hasDecoderProcess(),
        true,
        'Must keep cam.dec attached when process exits while stdout is still paused with unread tail frames'
      );
      while (cam.getBackfill().getPlayback().getBufferedFrames().length > DOWNLOAD_FRAME_LOW_WATERMARK) {
        tTick += 67;
        pushFrameToEncoder(cam, tTick);
      }
      assert.notEqual(
        cam.toStatusSummary(tTick).session.decoder_state,
        'paused_backpressure',
        'Draining to LOW_WATERMARK must resume stdout even after process exit'
      );
      handleDecodedP2pFrame(cam, reusableRaw, tTick + 20);
      const closeCb = /** @type {(() => void)|null} */ (stdoutCloseCb);
      if (closeCb) {
        closeCb();
      }
      assert.equal(cam.getSession().hasDecoderProcess(), false, 'Detaches cam.dec once stdout emits close');
    }
  );

  it(
    'paces backfill playback at 15 fps without slow-motion stalls when encoder stdin emits ' +
      'drain events or unaligned ticks fire',
    () => {
      // Verify: paces backfill playback at 15 fps without slow-motion stalls when encoder stdin emits drain events or
      // unaligned ticks fire.
      const cam = new Camera(
        {serial: 'T8214T2222222222', mode: 'backfill', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );

      /** @type {number[]} */
      const encodedBytes = [];
      const encoderStdin = {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ buf) {
          encodedBytes.push(buf[0]);
          this.writableNeedDrain = true;
          return false;
        },
      };
      const t0 = 50000;
      cam.attachEncoder({stdin: encoderStdin}, t0);

      cam.beginBackfillDownload(
        {
          storagePath: '/zx/hdd_data0/Camera02/202611/20261105200709/20261105200709.zxvideo',
          cipherId: 0,
          clipMs: t0 - 20000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        t0
      );

      const rawBuf = Buffer.alloc(FRAME, 0);
      // Decode 6 distinct backfill frames (0x10 .. 0x15)
      for (let i = 0; i < 6; i++) {
        rawBuf.fill(0x10 + i);
        handleDecodedP2pFrame(cam, rawBuf, t0 + 100 + i);
      }

      // Frame 0 (0x10) was committed and written immediately at t0 + 100; Frames 1..5 are queued
      assert.deepEqual(encodedBytes, [0x10]);
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, 5);
      assert.equal(cam.canAdvanceDownloadFrame(t0 + 161, 62), false);
      assert.equal(cam.canAdvanceDownloadFrame(t0 + 162, 62), true);
      assert.equal(
        cam.getFrames().isInKeyframeBurst(t0 + 105),
        false,
        'Backfill frame writes must not trigger a 1,200ms keyframe burst that forces duplicate writes on drain'
      );

      // 10ms later (t0 + 110), FFmpeg finishes reading Frame 0 from enc.stdin and emits "drain"
      encoderStdin.writableNeedDrain = false;
      assert.equal(
        cam.shouldDrainEncoderOnReady(t0 + 110, 62),
        false,
        'shouldDrainEncoderOnReady must return false 10ms after a write when the next backfill ' +
          'frame is not due yet (< 62ms)'
      );

      // Even if an unaligned setInterval ticker calls pushFrameToEncoder 20ms after Frame 0 (t0 + 120),
      // it must NOT re-write Frame 0 or reset cam.lastWrite
      pushFrameToEncoder(cam, t0 + 120);
      assert.deepEqual(encodedBytes, [0x10]);
      assert.equal(cam.canAdvanceDownloadFrame(t0 + 162, 62), true, 'Unaligned early tick must not reset lastWrite');

      // Now simulate five 15 fps ticks (every 67ms) after the 3100ms Frame 0 warmup window,
      // each followed 10ms later by an enc.stdin "drain" event
      let tTick = t0 + 100 + 3100 - 67;
      for (let step = 1; step <= 5; step++) {
        tTick += 67;
        pushFrameToEncoder(cam, tTick);
        assert.equal(
          encodedBytes.length,
          step + 1,
          'Each 67ms tick must advance and encode the next backfill frame without slow-motion freeze'
        );
        assert.equal(encodedBytes[step], 0x10 + step);
        if (step < 5) {
          assert.equal(cam.canAdvanceDownloadFrame(tTick + 61, 62), false);
          assert.equal(cam.canAdvanceDownloadFrame(tTick + 62, 62), true);
        }

        // 10ms after each frame write, enc.stdin drains
        encoderStdin.writableNeedDrain = false;
        if (cam.shouldDrainEncoderOnReady(tTick + 10, 62)) {
          pushFrameToEncoder(cam, tTick + 10);
        }
        assert.equal(
          encodedBytes.length,
          step + 1,
          'enc.stdin drain 10ms after frame write must not re-encode the same frame or reset lastWrite'
        );
        if (step < 5) {
          assert.equal(cam.canAdvanceDownloadFrame(tTick + 62, 62), true);
        }
      }
      assert.equal(cam.getBackfill().getPlayback().getBufferedFrames().length, 0);

      // Verify decoder stdin drain and audio EOF coordination when pendingVideoPackets and
      // pendingAudioPackets are queued
      let decVideoWrites = 0;
      let decAudioWrites = 0;
      let decVideoEnded = false;
      let decAudioEnded = false;
      const decStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          decVideoWrites++;
          this.writableNeedDrain = true;
          return false;
        },
        end() {
          decVideoEnded = true;
        },
      };
      const decAudioPipe = {
        writable: true,
        writableNeedDrain: false,
        write() {
          decAudioWrites++;
          return true;
        },
        end() {
          decAudioEnded = true;
        },
      };
      cam
        .getSession()
        .getDecoder()
        .attach({
          stdin: decStdin,
          stdout: {pause() {}, resume() {}},
          audioStdin: decAudioPipe,
        });
      cam.getSession().getDecoder().pauseStdout();
      cam
        .getSession()
        .getDecoder()
        .enqueueOrWriteVideoPacket(Buffer.from([1, 2, 3]), true);
      cam
        .getSession()
        .getDecoder()
        .enqueueOrWriteVideoPacket(Buffer.from([4, 5, 6]), true);
      cam
        .getSession()
        .getDecoder()
        .enqueueOrWriteAudioPacket(Buffer.from([7, 8]), true);
      assert.equal(
        decAudioWrites,
        1,
        'Compressed AAC audio packets must write directly to pipe:3 even while video stdout ' +
          '(pipe:1) is paused for backpressure'
      );
      cam.getSession().getDecoder().markInputEnded(true);

      // Effective event duration and markDownloadFinished account for both downloadFrames and
      // compressed pendingVideoPackets
      for (let i = 0; i < 30; i++) {
        cam.bufferDownloadFrame(Buffer.alloc(10), 900);
      }
      for (let i = 0; i < 118; i++) {
        cam
          .getSession()
          .getDecoder()
          .enqueueOrWriteVideoPacket(Buffer.from([1]), true);
      }
      assert.equal(
        cam.getEffectiveEventDurationSecs(15),
        Math.max(Number(cam.toConfigSummary().frigate_event_secs), Math.ceil((30 + 120 + 1) / 15)) + 6
      );
      assert.equal(
        cam.markDownloadFinished(tTick + 50),
        150,
        'markDownloadFinished must include both decoded downloadFrames and compressed pendingVideoPackets'
      );
      renderCameraCards(cam);
      assert.equal(
        cam.getFrames().isInKeyframeBurst(tTick + 60),
        false,
        'Re-rendering cards during backfill playback must not trigger a keyframe burst'
      );
      cam.getBackfill().getPlayback().getBufferedFrames().length = 0;
      // Drain down to 2 queued compressed video packets so we verify step-by-step stdin drain below
      for (let i = 0; i < 118; i++) {
        decStdin.writableNeedDrain = false;
        cam.getSession().getDecoder().drainPendingInput(true, true);
      }
      decVideoWrites = 0;
      decStdin.writableNeedDrain = false;

      cam.getSession().getDecoder().resumeStdout();
      assert.equal(
        cam.toStatusSummary(tTick + 60).session.decoder_state,
        'decoding',
        'Resuming at low watermark while compressed packets remain in pendingVideoPackets must ' +
          'stay in decoding state until stdin.end()'
      );
      assert.equal(decVideoWrites, 1, 'First video packet writes until decStdin.writableNeedDrain becomes true');
      assert.equal(decAudioWrites, 1, 'Audio packet writes to pipe:3');
      assert.equal(
        decAudioEnded,
        true,
        'Must close audio pipe:3 immediately once pendingAudioPackets is empty so FFmpeg does not ' +
          'block waiting on pipe:3 while video packets remain queued'
      );
      assert.equal(decVideoEnded, false, 'Video stdin remains open until all pendingVideoPackets drain');

      // Even if decoderStdoutPaused becomes true again from buffered stdout frames, dec.stdin
      // "drain" must continue draining pendingVideoPackets
      cam.getSession().getDecoder().pauseStdout();
      decStdin.writableNeedDrain = false;
      cam.getSession().getDecoder().drainPendingInput(true, true);
      assert.equal(decVideoWrites, 2, 'dec.stdin drain callback must drain remaining video packet');
      assert.equal(decVideoEnded, true, 'Both video and audio pipes close once all pending packets have drained');
      assert.equal(decAudioEnded, true);
      cam.getSession().getDecoder().resumeStdout();
      assert.equal(
        cam.toStatusSummary(tTick + 60).session.decoder_state,
        'flushing_eof',
        'Once all pending compressed packets have drained and stdin ended, resuming transitions to flushing_eof'
      );
    }
  );

  it(
    'reuses a single per-camera decoder stdout assembly buffer across restarts and ignores ' + 'stale exiting decoders',
    () => {
      // Verify: reuses a single per-camera decoder stdout assembly buffer across restarts and ignores stale exiting
      // decoders.
      assert.equal(typeof attachDecoderStreams, 'function');

      const cam = new Camera({serial: 'T8161T0000000000', name: 'nursery_cam', mode: 'rtsp'});

      const makeMockDecoder = () => ({
        stdout: Object.assign(new EventEmitter(), {
          readableEnded: false,
          closed: false,
          readableLength: 0,
          pause() {},
          resume() {},
        }),
        stderr: new EventEmitter(),
        stdio: [null, null, null, null, new EventEmitter()],
      });

      cam.beginSession('rtsp', 1000, true);
      const session1 = cam.getSession().getId();
      const dec1 = makeMockDecoder();
      cam.getSession().getDecoder().attach(dec1, 1000);
      /** @type {Array<{buf: Uint8Array, byte0: number}>} */
      const seenBuffers = [];
      attachDecoderStreams(
        cam,
        /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (dec1)),
        {
          sessionId: session1,
          onCompleteFrame: (/** @type {Uint8Array} */ buf) => {
            seenBuffers.push({buf, byte0: buf[0]});
          },
        }
      );

      dec1.stdout.emit('data', Buffer.alloc(FRAME, 0x21));
      assert.equal(seenBuffers.length, 1);
      const sharedReadBuf = seenBuffers[0].buf;
      assert.ok(Buffer.isBuffer(sharedReadBuf) && sharedReadBuf.length === FRAME);
      assert.equal(seenBuffers[0].byte0, 0x21);

      // Replace dec1 with dec2: stale dec1 stdout data must not touch sharedReadBuf, and dec1
      // exit must not resume paused dec2
      const dec2 = makeMockDecoder();
      cam.getSession().getDecoder().attach(dec2, 2000);
      attachDecoderStreams(
        cam,
        /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (dec2)),
        {
          sessionId: session1,
          onCompleteFrame: (/** @type {Uint8Array} */ buf) => {
            seenBuffers.push({buf, byte0: buf[0]});
          },
        }
      );

      // Emit half a frame on dec2 (0x44), then trailing stale chunk on dec1 (0x99), then remaining half on dec2 (0x44)
      const halfFrame = FRAME / 2;
      dec2.stdout.emit('data', Buffer.alloc(halfFrame, 0x44));
      dec1.stdout.emit('data', Buffer.alloc(FRAME, 0x99));
      dec2.stdout.emit('data', Buffer.alloc(halfFrame, 0x44));
      assert.equal(seenBuffers.length, 2);
      assert.equal(seenBuffers[1].buf, sharedReadBuf, 'Second decoder must reuse the existing 1.38 MB decoderReadBuf');
      assert.equal(
        seenBuffers[1].byte0,
        0x44,
        'Stale exited decoder stdout chunks must never corrupt active decoderReadBuf'
      );
      assert.equal(sharedReadBuf[FRAME - 1], 0x44);

      // Pause dec2 for backpressure, then trigger late exit of stale dec1
      cam.getSession().getDecoder().pauseStdout();
      assert.equal(cam.toStatusSummary(2500).session.decoder_state, 'paused_backpressure');
      handleP2pDecoderExit(cam, dec1, {sessionId: session1, code: 0, getLastStderrLine: () => ''});
      assert.equal(
        cam.toStatusSummary(2500).session.decoder_state,
        'paused_backpressure',
        'Stale decoder exit must not call resumeDecoderStdout() on the newly attached paused decoder'
      );
      assert.equal(cam.getSession().getDecoder().isProcess(dec2), true);
    }
  );

  it('owns P2P video and audio FFmpeg children in one decoder pair without mutating ChildProcess stdio', () => {
    // Verify: startDecoder spawns dedicated video and audio children without mutating videoChild.stdio or skipping
    // audio on pre-populated mock stdio slots, routes AAC/PCM via the pair, and escalates SIGTERM -> 2s SIGKILL on
    // both children during stopDecoder.
    mock.timers.enable({apis: ['Date', 'setTimeout'], now: 50_000});

    /**
     * @type {Array<{
     *   args: readonly string[],
     *   stdinChunks: Uint8Array[],
     *   stdinEnded: boolean,
     *   signals: string[],
     *   stdout: import('node:events').EventEmitter,
     *   stdio: readonly unknown[],
     * }>}
     */
    const spawned = [];
    configureDecoderHooks({
      spawn: /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (
          (/** @type {string} */ _cmd, /** @type {readonly string[]} */ args) => {
            /** @type {Uint8Array[]} */
            const stdinChunks = [];
            /** @type {string[]} */
            const signals = [];
            const stdin = Object.assign(new EventEmitter(), {
              writable: true,
              writableNeedDrain: false,
              write(/** @type {Uint8Array} */ chunk) {
                stdinChunks.push(chunk);
                return true;
              },
              end() {
                record.stdinEnded = true;
                this.writable = false;
              },
            });
            const stdout = Object.assign(new EventEmitter(), {
              readableEnded: false,
              closed: false,
              readableLength: 0,
              pause() {},
              resume() {},
            });
            const stderr = new EventEmitter();
            const frozenStdio = Object.freeze([stdin, stdout, stderr, {preFilledMockSlot: true}, null]);
            const record = {
              args,
              stdinChunks,
              stdinEnded: false,
              signals,
              stdout,
              stdio: frozenStdio,
            };
            spawned.push(record);
            return Object.assign(new EventEmitter(), {
              pid: 41_000 + spawned.length,
              exitCode: null,
              signalCode: null,
              stdin,
              stdout,
              stderr,
              stdio: frozenStdio,
              kill(/** @type {string} */ sig) {
                signals.push(sig);
                return true;
              },
            });
          }
        )
      ),
    });

    const cam = new Camera({serial: 'SN0000000209', name: 'pair_topology_cam', mode: 'p2p'});
    cam.beginSession('p2p', Date.now(), true);

    const aacPacket = Buffer.from([0xff, 0xf1, 0x50, 0x40, 0x01, 0x1f, 0xfc, 0xaa]);
    const h264Keyframe = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65]);
    onAudio(cam, {buffer: aacPacket});
    onVideo(cam, {buffer: h264Keyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});

    assert.equal(spawned.length, AUDIO ? 2 : 1, 'Must spawn 1 video + 1 audio child regardless of mock stdio slots');
    const videoChild = spawned[0];
    assert.equal(videoChild.args.includes('h264'), true);
    assert.equal(Object.isFrozen(videoChild.stdio), true);
    assert.equal(videoChild.stdinChunks.length, 1);

    if (AUDIO) {
      const audioChild = spawned[1];
      assert.equal(audioChild.args.includes('aac'), true);
      assert.equal(audioChild.stdinChunks.length, 1, 'Pre-keyframe queued AAC packet drains into audioChild.stdin');
      const silence = Buffer.alloc(3200, 0);
      const pcmChunk = Buffer.alloc(3200, 0x3c);
      audioChild.stdout.emit('data', pcmChunk);
      assert.equal(cam.consumeAudioChunk(3200, silence), pcmChunk, 'Audio child stdout feeds camera AudioQueue');
    }

    stopDecoder(cam);
    assert.equal(cam.getSession().hasDecoderProcess(), false);
    assert.equal(videoChild.stdinEnded, true);
    assert.deepEqual(videoChild.signals, ['SIGTERM']);
    if (AUDIO) {
      assert.equal(spawned[1].stdinEnded, true);
      assert.deepEqual(spawned[1].signals, ['SIGTERM']);
    }

    mock.timers.tick(2000);
    assert.deepEqual(videoChild.signals, ['SIGTERM', 'SIGKILL'], 'Video child escalates to SIGKILL after 2s');
    if (AUDIO) {
      assert.deepEqual(spawned[1].signals, ['SIGTERM', 'SIGKILL'], 'Audio child escalates to SIGKILL after 2s');
    }
  });

  it('honors metadata.videoFPS during backfill for 10 fps night-vision pacing and 20 fps decimation', () => {
    // Verify: onVideo forwards metadata.videoFPS so 10 fps night-vision backfill clips pace at 100ms/frame (1.0x)
    // while 20 fps backfill clips decimate to 15 fps (3 of 4 frames) before copying 1.38 MB frame buffers.
    const nightCam = new Camera(
      {serial: 'SN0000000210', name: 'night_doorbell', mode: 'backfill', card_show_on_live: false},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    /** @type {number[]} */
    const nightEncoded = [];
    nightCam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write(/** @type {Uint8Array} */ buf) {
            nightEncoded.push(buf[0]);
            return true;
          },
        },
      },
      20_000
    );
    nightCam.beginBackfillDownload(
      {
        storagePath: '/zx/night.zxvideo',
        cipherId: 1,
        clipMs: 15_000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      20_000
    );
    nightCam
      .getSession()
      .getDecoder()
      .attach({stdin: {writable: true, write: () => true, end() {}}});
    const pkt = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01]);
    onVideo(nightCam, {buffer: pkt, metadata: {videoCodec: 'H265', videoWidth: 2048, videoHeight: 1536, videoFPS: 10}});

    const raw = Buffer.alloc(FRAME, 0);
    for (let i = 0; i < 3; i++) {
      raw.fill(0x30 + i);
      handleDecodedP2pFrame(nightCam, raw, 20_100 + i);
    }
    assert.deepEqual(nightEncoded, [0x30]);
    // At +67ms (15 fps tick), a 10 fps night-vision clip must NOT advance early to 1.5x fast-forward!
    pushFrameToEncoder(nightCam, 20_167);
    assert.deepEqual(nightEncoded, [0x30], '10 fps night-vision backfill clip must not advance at +67ms');
    pushFrameToEncoder(nightCam, 20_200);
    assert.deepEqual(nightEncoded, [0x30, 0x31], '10 fps night-vision backfill clip advances at +100ms');

    // 20 fps clip: 8 decoded frames -> Frame 0 committed + 5 buffered (6 total = 3/4 of 8)
    const fastCam = new Camera(
      {serial: 'SN0000000211', name: 'fast_doorbell', mode: 'backfill', card_show_on_live: false},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    fastCam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
        },
      },
      30_000
    );
    fastCam.beginBackfillDownload(
      {
        storagePath: '/zx/fast20.zxvideo',
        cipherId: 2,
        clipMs: 25_000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      30_000
    );
    fastCam
      .getSession()
      .getDecoder()
      .attach({stdin: {writable: true, write: () => true, end() {}}});
    onVideo(fastCam, {buffer: pkt, metadata: {videoCodec: 'H265', videoWidth: 2048, videoHeight: 1536, videoFPS: 20}});
    for (let i = 0; i < 8; i++) {
      raw.fill(0x50 + i);
      handleDecodedP2pFrame(fastCam, raw, 30_100 + i);
    }
    assert.equal(
      fastCam.getBackfill().getPlayback().getBufferedFrames().length,
      5,
      '8 frames at 20 fps -> Frame 0 + 5 buffered'
    );
  });

  it('scans 8-bit Annex-B NAL unit masks across H.264 and HEVC within 4096 bytes with zero allocations', () => {
    // Verify: scanAnnexBNalMask returns u8 bitmask (1=VPS, 2=SPS, 4=PPS, 8=IDR, 16=NON_IDR, 32=SEI) within 4096 bytes.
    assert.equal(typeof scanAnnexBNalMask, 'function');
    assert.equal(scanAnnexBNalMask(Buffer.alloc(0), 'H264'), 0);
    assert.equal(scanAnnexBNalMask(Buffer.from([0x00, 0x00, 0x01]), 'H264'), 0);

    // H.264: SPS (7 -> 2), PPS (8 -> 4), SEI (6 -> 32), IDR (5 -> 8), P-slice (1 -> 16)
    const h264Sps = Buffer.from([0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]);
    const h264Pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80]);
    const h264Sei = Buffer.from([0x00, 0x00, 0x01, 0x06, 0x05, 0x04]);
    const h264Idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const h264NonIdr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24]);
    assert.equal(scanAnnexBNalMask(h264Sps, 'H264'), 2);
    assert.equal(scanAnnexBNalMask(h264Pps, 'H264'), 4);
    assert.equal(scanAnnexBNalMask(h264Sei, 'H264'), 32);
    assert.equal(scanAnnexBNalMask(h264Idr, 'H264'), 8);
    assert.equal(scanAnnexBNalMask(h264NonIdr, 'H264'), 16);
    assert.equal(scanAnnexBNalMask(Buffer.concat([h264Sps, h264Pps, h264Sei, h264Idr]), 'H264'), 2 | 4 | 32 | 8);

    // HEVC: VPS (32 -> 1), SPS (33 -> 2), PPS (34 -> 4), PREFIX_SEI (39 -> 32), IDR_W_RADL (19 -> 8), TRAIL_R (1 -> 16)
    const hevcVps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c]);
    const hevcSps = Buffer.from([0x00, 0x00, 0x01, 0x42, 0x01, 0x01]);
    const hevcPps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xc0]);
    const hevcSei = Buffer.from([0x00, 0x00, 0x01, 0x4e, 0x01, 0x05]);
    const hevcIdrWRadl = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf]);
    const hevcTrailR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x02, 0x01, 0xd0]);
    assert.equal(scanAnnexBNalMask(hevcVps, 'HEVC'), 1);
    assert.equal(scanAnnexBNalMask(hevcSps, 'H265'), 2);
    assert.equal(scanAnnexBNalMask(hevcPps, 'HEVC'), 4);
    assert.equal(scanAnnexBNalMask(hevcSei, 'HEVC'), 32);
    assert.equal(scanAnnexBNalMask(hevcIdrWRadl, 'HEVC'), 8);
    assert.equal(scanAnnexBNalMask(hevcTrailR, 'HEVC'), 16);
    assert.equal(
      scanAnnexBNalMask(Buffer.concat([hevcVps, hevcSps, hevcPps, hevcSei, hevcIdrWRadl]), 'HEVC'),
      1 | 2 | 4 | 32 | 8
    );

    // NAL units past the 4096-byte scan ceiling are ignored
    const padded = Buffer.alloc(4200, 0xff);
    h264NonIdr.copy(padded, 0);
    h264Idr.copy(padded, 4100);
    assert.equal(scanAnnexBNalMask(padded, 'H264'), 16);
  });

  it('discards corrupt P-slices via -err_detect explode and queues detached backfill across EAGAIN', async () => {
    // Verify: (1) buildP2pDecoderArgs drops a corrupted mid-GOP P-slice on real FFmpeg instead of outputting a smeared
    // concealed frame; (2) detached backfill sessions queue pendingVideoPackets and latch EOF during EAGAIN spawn
    // backoff without calling startDecoder repeatedly while backedOff, then decode all frames once backoff expires.
    const cleanH264 = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=15:duration=1',
      '-threads',
      '1',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-bf',
      '0',
      '-g',
      '8',
      '-x264-params',
      'slices=1',
      '-f',
      'h264',
      'pipe:1',
    ]);
    const corruptedH264 = Buffer.from(cleanH264);
    const corruptStart = Math.floor(corruptedH264.length * 0.55);
    for (let i = corruptStart; i + 5 < corruptedH264.length; i++) {
      if (
        corruptedH264[i] === 0 &&
        corruptedH264[i + 1] === 0 &&
        corruptedH264[i + 2] === 0 &&
        corruptedH264[i + 3] === 1 &&
        (corruptedH264[i + 4] & 0x1f) === 1
      ) {
        for (let k = i + 12; k < Math.min(i + 120, corruptedH264.length); k++) {
          corruptedH264[k] ^= 0xff;
        }
        break;
      }
    }
    const explodeRes = spawnSync('ffmpeg', [...buildP2pDecoderArgs('h264', buildScaleFilter(false))], {
      input: corruptedH264,
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(explodeRes.status, 0);
    const decodedCorruptFrames = explodeRes.stdout.length / FRAME;
    assert.equal(
      decodedCorruptFrames,
      14,
      'Corrupt P-slice must be discarded (14/15 frames) instead of concealed into a smeared 15th frame'
    );

    // Split cleanH264 into 15 per-frame Annex-B access units for detached backfill EAGAIN queue verification
    /** @type {number[]} */
    const starts = [];
    for (let i = 0; i + 4 < cleanH264.length; i++) {
      if (cleanH264[i] === 0 && cleanH264[i + 1] === 0 && cleanH264[i + 2] === 0 && cleanH264[i + 3] === 1) {
        starts.push(i);
        i += 3;
      } else if (cleanH264[i] === 0 && cleanH264[i + 1] === 0 && cleanH264[i + 2] === 1) {
        starts.push(i);
        i += 2;
      }
    }
    /** @type {Buffer[]} */
    const aus = [];
    /** @type {Buffer[]} */
    let curNals = [];
    for (let idx = 0; idx < starts.length; idx++) {
      const s = starts[idx];
      const e = idx + 1 < starts.length ? starts[idx + 1] : cleanH264.length;
      const slice = cleanH264.subarray(s, e);
      const nt = slice[slice[2] === 1 ? 3 : 4] & 0x1f;
      curNals.push(slice);
      if (nt === 1 || nt === 5) {
        aus.push(Buffer.concat(curNals));
        curNals = [];
      }
    }
    assert.equal(aus.length, 15);

    let videoSpawnAttempts = 0;
    configureDecoderHooks({
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            if (!args.includes('aac')) {
              videoSpawnAttempts++;
              if (videoSpawnAttempts === 1) {
                throw Object.assign(new Error('spawn ffmpeg EAGAIN'), {code: 'EAGAIN'});
              }
            }
            return spawn(cmd, args, opts);
          }
        )
      ),
    });

    const bfCam = new Camera({serial: 'SN0000000399', name: 'eagain_bf_cam', mode: 'backfill'});
    const now0 = Date.now();
    bfCam.beginBackfillDownload(
      {
        storagePath: '/zx/eagain_clip.zxvideo',
        cipherId: 1,
        clipMs: now0 - 5000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      now0
    );
    let totalDecoded = 0;
    const origRecord = bfCam.recordDecodedFrame.bind(bfCam);
    const origBuffer = bfCam.bufferDownloadFrame.bind(bfCam);
    bfCam.recordDecodedFrame = function (f, l, o) {
      totalDecoded++;
      return origRecord(f, l, o);
    };
    bfCam.bufferDownloadFrame = function (fc, mf) {
      const buffered = origBuffer(fc, mf);
      if (buffered) {
        totalDecoded++;
      }
      return buffered;
    };

    try {
      for (const au of aus) {
        onVideo(bfCam, {buffer: au, metadata: {videoCodec: 'H264', videoWidth: 640, videoHeight: 360, videoFPS: 15}});
      }
      assert.equal(videoSpawnAttempts, 1, 'onVideo must skip startDecoder while backedOff');
      assert.equal(
        bfCam.getSession().getDecoder().getPendingVideoPacketCount(),
        15,
        'All 15 backfill packets (including Frame 0 keyframe) must queue while detached under EAGAIN backoff'
      );
      flushDecoderInput(bfCam);
      assert.equal(
        bfCam.getSession().getDecoder().isInputEnded(),
        true,
        'flushDecoderInput must latch EOF while queued'
      );

      const waitDeadline = Date.now() + 4500;
      while ((totalDecoded < 15 || bfCam.getSession().hasDecoderProcess()) && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(videoSpawnAttempts, 2, 'Scheduled backoff timer must respawn FFmpeg once');
      assert.equal(totalDecoded, 15, 'Respawned FFmpeg must decode all 15 queued backfill frames to EOF');
    } finally {
      bfCam.recordDecodedFrame = origRecord;
      bfCam.bufferDownloadFrame = origBuffer;
      stopDecoder(bfCam);
    }
  });

  it(
    'commits P2P Frame 0 with 0ms wake latency and appends burst Frames 1..N without synchronous ' +
      'pushFrameToEncoder calls',
    (t) => {
      // Verify: handleDecodedP2pFrame calls pushFrameToEncoder once on Frame 0 (0ms wake latency) and 0 times
      // synchronously when Frames 1..N buffer into liveFrames.
      const t0 = 20_000;
      const raw = Buffer.alloc(FRAME, 0x51);
      const p2pCam = new Camera(
        {serial: 'SN0000000679', name: 'p2p_single_push', mode: 'p2p', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      let p2pWrites = 0;
      const p2pStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          p2pWrites++;
          this.writableNeedDrain = true;
          return false;
        },
      };
      p2pCam.attachEncoder({stdin: p2pStdin}, t0);
      p2pCam.beginSession('p2p', t0, false);
      const p2pSelectSpy = t.mock.method(p2pCam, 'selectEncoderFrame');
      const p2pWedgedSpy = t.mock.method(p2pCam.getFrames(), 'isEncoderWedged');

      handleDecodedP2pFrame(p2pCam, raw, t0 + 10);
      assert.equal(p2pWrites, 1, 'P2P Frame 0 must write immediately with 0ms wake latency');
      assert.equal(p2pSelectSpy.mock.callCount(), 1);
      assert.equal(p2pWedgedSpy.mock.callCount(), 0);

      for (let i = 1; i <= 5; i++) {
        raw[0] = 0x51 + i;
        handleDecodedP2pFrame(p2pCam, raw, t0 + 10 + i);
      }
      assert.equal(p2pCam.getFrames().getBufferedLiveFrameCount(), 5);
      assert.equal(
        p2pSelectSpy.mock.callCount() + p2pWedgedSpy.mock.callCount(),
        1,
        'Burst P2P Frames 1..5 must not invoke pushFrameToEncoder synchronously while buffering'
      );
    }
  );

  it(
    'waits for both video stdout close and audio EOF flush (bounded by 5s timeout) before detaching ' +
      'P2P decoder pairs',
    () => {
      // Verify: deferP2pDecoderDetach combines open video stdout + pending audio EOF, enforces
      // AUDIO_EOF_FLUSH_TIMEOUT_MS (5000ms) on hung audio children, honors inputFlushing on non-zero exits, and waits
      // for open audio stdout close before settling.
      mock.timers.enable({apis: ['Date', 'setTimeout'], now: 60_000});

      const makePairChild = (/** @type {number} */ pid) => {
        /** @type {string[]} */
        const signals = [];
        const stdin = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
          end() {
            this.writable = false;
          },
        });
        const stdout = Object.assign(new EventEmitter(), {
          readableEnded: false,
          closed: false,
          readableLength: 0,
          pause() {},
          resume() {},
        });
        const stderr = new EventEmitter();
        const proc = Object.assign(new EventEmitter(), {
          pid,
          exitCode: /** @type {number|null} */ (null),
          signalCode: /** @type {string|null} */ (null),
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null],
          signals,
          kill(/** @type {string} */ sig) {
            signals.push(sig);
            return true;
          },
        });
        return proc;
      };

      /** @type {Array<ReturnType<typeof makePairChild>>} */
      const spawned = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            () => {
              const child = makePairChild(42_000 + spawned.length);
              spawned.push(child);
              return child;
            }
          )
        ),
      });

      const keyframe = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65]);

      // Case A: backfill code=0 waits for both open video stdout close and audio EOF timeout (5000ms).
      const bfCam = new Camera({serial: 'SN0000000220', name: 'eof_timeout_cam', mode: 'backfill'});
      bfCam.beginBackfillDownload(
        {storagePath: '/zx/eof.zxvideo', cipherId: 0, event: 'motion', personName: '', reason: 'motion'},
        Date.now()
      );
      onVideo(bfCam, {buffer: keyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      const videoA = spawned[0];
      const audioA = AUDIO ? spawned[1] : null;
      assert.ok(audioA, 'Expected standalone AAC audio child when AUDIO is enabled');

      videoA.emit('exit', 0);
      assert.equal(bfCam.getSession().hasDecoderProcess(), true, 'Must stay attached while stdout and audio are open');
      videoA.stdout.closed = true;
      videoA.stdout.emit('close');
      assert.equal(
        bfCam.getSession().hasDecoderProcess(),
        true,
        'Must stay attached after video stdout closes while audio EOF flush is pending'
      );

      mock.timers.tick(4999);
      assert.deepEqual(audioA.signals, []);
      assert.equal(bfCam.getSession().hasDecoderProcess(), true);

      mock.timers.tick(1);
      assert.deepEqual(audioA.signals, ['SIGTERM'], 'AUDIO_EOF_FLUSH_TIMEOUT_MS (5000ms) must stop hung audio child');
      assert.equal(bfCam.getSession().hasDecoderProcess(), false);

      // Case B: P2P flushDecoderInput marks inputFlushing so non-zero exit still waits for audio stdout close.
      const p2pCam = new Camera({serial: 'SN0000000221', name: 'eof_flush_cam', mode: 'p2p'});
      p2pCam.beginSession('p2p', Date.now(), true);
      onVideo(p2pCam, {buffer: keyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      const videoB = spawned[2];
      const audioB = spawned[3];
      flushDecoderInput(p2pCam);
      videoB.stdout.closed = true;
      videoB.emit('exit', 1);
      assert.equal(p2pCam.getSession().hasDecoderProcess(), true, 'inputFlushing waits for audio EOF even on code=1');

      audioB.emit('exit', 0);
      assert.equal(
        p2pCam.getSession().hasDecoderProcess(),
        true,
        'Audio exit with open stdout must wait for audio stdout close before settling'
      );
      audioB.stdout.closed = true;
      audioB.stdout.emit('close');
      assert.equal(p2pCam.getSession().hasDecoderProcess(), false);

      // Case C: audio child close event alone settles deferred detach when video stdout already ended.
      const closeCam = new Camera({serial: 'SN0000000222', name: 'eof_close_cam', mode: 'backfill'});
      closeCam.beginBackfillDownload(
        {storagePath: '/zx/eof2.zxvideo', cipherId: 0, event: 'motion', personName: '', reason: 'motion'},
        Date.now()
      );
      onVideo(closeCam, {buffer: keyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      const videoC = spawned[4];
      const audioC = spawned[5];
      videoC.stdout.readableEnded = true;
      videoC.emit('exit', 0);
      assert.equal(closeCam.getSession().hasDecoderProcess(), true);
      audioC.emit('close');
      assert.equal(closeCam.getSession().hasDecoderProcess(), false);
    }
  );

  it(
    'handles audio spawn throw, audio/video child errors, unexpected-exit warning logs, ' +
      'and mid-stream codec/resolution changes',
    () => {
      // Verify: spawnP2pAudioChild throw is non-fatal, audio error settles pair, videoProc error stops audio and
      // honors settled guard, unexpected exit logs WARN with stderr tail, and onVideo updates resolution in-place
      // or resets the decoder on codec change.
      mock.timers.enable({apis: ['Date', 'setTimeout'], now: 70_000});
      const {log} = require('../../../../src/infra/logger');

      const makeChild = (/** @type {number} */ pid) => {
        /** @type {string[]} */
        const signals = [];
        const stdin = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write() {
            return true;
          },
          end() {
            this.writable = false;
          },
        });
        const stdout = Object.assign(new EventEmitter(), {
          readableEnded: true,
          closed: true,
          readableLength: 0,
          pause() {},
          resume() {},
        });
        const stderr = new EventEmitter();
        return Object.assign(new EventEmitter(), {
          pid,
          exitCode: /** @type {number|null} */ (null),
          signalCode: /** @type {string|null} */ (null),
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null],
          signals,
          kill(/** @type {string} */ sig) {
            signals.push(sig);
            return true;
          },
        });
      };

      let throwNextAudioSpawn = true;
      /** @type {Array<{ args: readonly string[], proc: ReturnType<typeof makeChild> }>} */
      const spawned = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            (/** @type {string} */ _cmd, /** @type {readonly string[]} */ args) => {
              if (args.includes('aac') && throwNextAudioSpawn) {
                throwNextAudioSpawn = false;
                throw new Error('audio spawn ENFILE');
              }
              const proc = makeChild(43_000 + spawned.length);
              spawned.push({args, proc});
              return proc;
            }
          )
        ),
      });

      const h264Key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65]);
      const h264P = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24]);
      const hevcKey = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01]);

      // 1. Audio spawn throw is non-fatal; video child still starts and handles mid-stream resolution & codec changes.
      const cam = new Camera({serial: 'SN0000000223', name: 'codec_switch_cam', mode: 'p2p'});
      cam.beginSession('p2p', Date.now(), true);
      onVideo(cam, {buffer: h264Key, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      assert.equal(spawned.length, 1, 'Video child still spawns when audio child spawn throws');
      assert.equal(cam.getSession().getDimensionsSummary(), '1280x720');
      const firstVideo = spawned[0].proc;

      // Resolution change updates metadata in place without respawning.
      onVideo(cam, {buffer: h264P, metadata: {videoCodec: 'H264', videoWidth: 1920, videoHeight: 1080}});
      assert.equal(spawned.length, 1);
      assert.equal(cam.getSession().getDimensionsSummary(), '1920x1080');

      // Codec change stops H.264 decoder and spawns HEVC decoder pair on incoming keyframe.
      onVideo(cam, {buffer: hevcKey, metadata: {videoCodec: 'H265', videoWidth: 1920, videoHeight: 1080}});
      assert.deepEqual(firstVideo.signals, ['SIGTERM']);
      assert.equal(cam.getSession().getVideoCodec(), 'H265');
      const hevcVideo = spawned[1].proc;
      const hevcAudio = spawned[2].proc;
      assert.equal(spawned[1].args.includes('hevc'), true);
      assert.equal(spawned[2].args.includes('aac'), true);

      // 2. Audio child error settles audio safely without stopping video child.
      hevcAudio.emit('error', new Error('aac pipe broke'));
      assert.equal(cam.getSession().hasDecoderProcess(), true);

      // 3. Unexpected video exit logs WARN containing initiator, code, session, and stderr line.
      /** @type {string[]} */
      const warnings = [];
      const origWarn = log.warn;
      log.warn = (_scope, msg) => {
        warnings.push(String(msg));
      };
      try {
        hevcVideo.stderr.emit('data', Buffer.from('corrupt bitstream header\n'));
        hevcVideo.emit('exit', 2);
      } finally {
        log.warn = origWarn;
      }
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /decoder exited while stream active \(initiator=ffmpeg-decoder, code=2, session=/);
      assert.match(warnings[0], /corrupt bitstream header/);

      // 4. videoProc 'error' stops paired audio child and settled guard ignores subsequent 'exit'.
      const errCam = new Camera({serial: 'SN0000000224', name: 'video_err_cam', mode: 'p2p'});
      errCam.beginSession('p2p', Date.now(), true);
      onVideo(errCam, {buffer: h264Key, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      const errVideo = spawned[3].proc;
      const errAudio = spawned[4].proc;
      const origWarn2 = log.warn;
      /** @type {string[]} */
      const dupWarnings = [];
      log.warn = (_scope, msg) => {
        dupWarnings.push(String(msg));
      };
      try {
        errVideo.emit('error', new Error('ffmpeg video ENOENT'));
        errVideo.emit('exit', 1);
      } finally {
        log.warn = origWarn2;
      }
      assert.deepEqual(errAudio.signals, ['SIGTERM']);
      assert.equal(errCam.getSession().hasDecoderProcess(), false);
      assert.equal(dupWarnings.length, 0, 'settled guard must suppress exit handling after videoProc error');
    }
  );
});
