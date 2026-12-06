/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for P2P/RTSP FFmpeg decoders, Annex-B NAL detection, backpressure watermarks, and zero-allocation
 * frame buffer reuse (src/media/decoder.js).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');
const {AUDIO, W, H, FRAME, resolveCameraConfig} = require('../../../src/config');
const {TRACE_ENABLED, TRACE_EVENTS, TRACE_FLAGS, hashYuvFrame64} = require('../../../src/trace');
const {Camera} = require('../../../src/domain/camera');
const {
  DOWNLOAD_FRAME_HIGH_WATERMARK,
  DOWNLOAD_FRAME_LOW_WATERMARK,
} = require('../../../src/domain/camera/backfill-state');
const {FramePipeline} = require('../../../src/domain/camera/frame-pipeline');
const {StatusCard} = require('../../../src/domain/status-card');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {extractBlurredRegion} = require('../../../src/overlay/yuv-canvas');
const {
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  buildRtspDecoderArgs,
  configureDecoderHooks,
  findNalHeaderOffset,
  isKeyPacket,
  scanAnnexBNalMask,
  createProgressParserState,
  consumeDecoderProgressChunk,
  handleDecodedP2pFrame,
  appendAudioPcmChunk,
  onAudio,
  flushDecoderInput,
  handleDecodedRtspFrame,
  setDecoderStopHandler,
  onVideo,
  handleP2pDecoderExit,
  attachDecoderStreams,
  stopDecoder,
} = require('../../../src/media/decoder');
const {pushFrameToEncoder, buildEncoderArgs, selectEncoderFrame} = require('../../../src/media/encoder');
const {FfmpegArgsBuilder} = require('../../../src/media/ffmpeg-args');

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
});

describe('FFmpeg P2P/RTSP Decoder & Annex-B NAL Parser (src/media/decoder.js)', () => {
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

  it('routes decoded P2P/backfill and RTSP frames, flushes decoder pipes on EOF, and completes startup probes', () => {
    // Verify: routes decoded P2P/backfill and RTSP frames, flushes decoder pipes on EOF, and completes startup probes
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
      false,
      t0
    );

    const frame0 = Buffer.alloc(FRAME, 0x61);
    const frame1 = Buffer.alloc(FRAME, 0x62);

    // Frame 0 in download mode is committed immediately to cam.frame; Frame 1 is buffered into downloadFrames
    handleDecodedP2pFrame(cam, frame0, t0 + 100);
    const sel0 = cam.selectEncoderFrame(t0 + 100).frame;
    assert.ok(sel0);
    assert.equal(sel0[0], 0x61);
    assert.equal(cam.getBackfill().getBufferedFrames().length, 0);

    handleDecodedP2pFrame(cam, frame1, t0 + 120);
    const sel1 = cam.selectEncoderFrame(t0 + 120).frame;
    assert.ok(sel1);
    assert.equal(sel1[0], 0x61, 'Frame 0 remains current until encoder advances at 15 fps');
    assert.equal(cam.getBackfill().getBufferedFrames().length, 1);
    assert.equal(cam.getBackfill().getBufferedFrames()[0][0], 0x62);

    // Audio PCM chunk buffering and flushDecoderInput on EOF
    const silenceCheckBuf = Buffer.alloc(3200, 0);
    appendAudioPcmChunk(cam, Buffer.alloc(6400, 0x01));
    assert.notEqual(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);
    assert.notEqual(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);
    assert.equal(cam.consumeAudioChunk(3200, silenceCheckBuf), silenceCheckBuf);

    let stdinEnded = false;
    let audioEnded = false;
    let audioWritten = 0;
    cam.getSession().attachDecoder({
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

    // RTSP frame decoding + P2P startup snapshot probe auto-stop callback
    const rtspCam = new Camera(
      {serial: 'T8161T0000000000', mode: 'rtsp'},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    rtspCam.updateDiscoveredRtspConfig('T8030P0000000000', 'rtsp://10.0.0.1/live0');
    rtspCam.beginSession('rtsp', t0, false);
    handleDecodedRtspFrame(rtspCam, Buffer.alloc(FRAME, 0x70), {
      now: t0 + 500,
      sessionId: rtspCam.getSession().getId(),
    });
    assert.equal(rtspCam.getSession().hasGotVideo(), true);
    const rtspSel = rtspCam.selectEncoderFrame(t0 + 500).frame;
    assert.ok(rtspSel);
    assert.equal(rtspSel[0], 0x70);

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
        false,
        t0
      );

      let pauseCount = 0;
      let resumeCount = 0;
      let stdinWriteCount = 0;
      let stdinEnded = false;
      let audioEnded = false;
      cam.getSession().attachDecoder({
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
      assert.equal(cam.getBackfill().getBufferedFrames().length, 0);
      assert.equal(pauseCount, 0);

      // Push frames 1 .. HIGH_WATERMARK (30) into downloadFrames
      for (let i = 1; i <= DOWNLOAD_FRAME_HIGH_WATERMARK; i++) {
        handleDecodedP2pFrame(cam, reusableRaw, t0 + 100 + i);
        if (i < DOWNLOAD_FRAME_HIGH_WATERMARK) {
          assert.equal(pauseCount, 0, 'Must not pause before reaching DOWNLOAD_FRAME_HIGH_WATERMARK');
        }
      }
      assert.equal(cam.getBackfill().getBufferedFrames().length, DOWNLOAD_FRAME_HIGH_WATERMARK);
      assert.equal(pauseCount, 1, 'Must pause decoder.stdout at DOWNLOAD_FRAME_HIGH_WATERMARK (30 frames)');
      assert.equal(cam.toStatusSummary(t0).session.decoder_state, 'paused_backpressure');

      // While decoder.stdout is paused, incoming compressed H.264 packets queue in cam.pendingVideoPackets
      // instead of overflowing FFmpeg stdin, and flushDecoderInput defers stdin.end() until drained
      const h264Packet1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x01]);
      const h264Packet2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x02]);
      onVideo(cam, {buffer: h264Packet1, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      onVideo(cam, {buffer: h264Packet2, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      assert.equal(
        cam.getSession().hasPendingVideoPackets(),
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
      while (cam.getBackfill().getBufferedFrames().length > DOWNLOAD_FRAME_LOW_WATERMARK + 1) {
        tTick += 67;
        pushFrameToEncoder(cam, tTick);
      }
      assert.equal(cam.getBackfill().getBufferedFrames().length, DOWNLOAD_FRAME_LOW_WATERMARK + 1);
      assert.equal(resumeCount, 0, 'Must remain paused above DOWNLOAD_FRAME_LOW_WATERMARK');
      assert.equal(cam.getSession().hasPendingVideoPackets(), true);

      // Next 15 fps tick drains to DOWNLOAD_FRAME_LOW_WATERMARK (10 frames) -> resumes decoder.stdout,
      // drains pendingVideoPackets into dec.stdin, and closes dec.stdin for EOF flush
      tTick += 67;
      pushFrameToEncoder(cam, tTick);
      assert.equal(cam.getBackfill().getBufferedFrames().length, DOWNLOAD_FRAME_LOW_WATERMARK);
      assert.equal(resumeCount, 1, 'Must resume decoder.stdout at DOWNLOAD_FRAME_LOW_WATERMARK (10 frames)');
      assert.notEqual(cam.toStatusSummary(tTick).session.decoder_state, 'paused_backpressure');
      assert.equal(
        cam.getSession().hasPendingVideoPackets(),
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
      cam.getSession().attachDecoder(exitDec);
      while (cam.getBackfill().getBufferedFrames().length < DOWNLOAD_FRAME_HIGH_WATERMARK) {
        handleDecodedP2pFrame(cam, reusableRaw, tTick + 10);
      }
      assert.equal(cam.toStatusSummary(tTick + 10).session.decoder_state, 'paused_backpressure');
      handleP2pDecoderExit(cam, exitDec, {sessionId: cam.getSession().getId(), code: 0});
      assert.equal(
        cam.getSession().hasDecoderProcess(),
        true,
        'Must keep cam.dec attached when process exits while stdout is still paused with unread tail frames'
      );
      while (cam.getBackfill().getBufferedFrames().length > DOWNLOAD_FRAME_LOW_WATERMARK) {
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
        false,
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
      assert.equal(cam.getBackfill().getBufferedFrames().length, 5);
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
      assert.equal(cam.getBackfill().getBufferedFrames().length, 0);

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
      cam.getSession().attachDecoder({
        stdin: decStdin,
        stdout: {pause() {}, resume() {}},
        audioStdin: decAudioPipe,
      });
      cam.getSession().pauseDecoderStdout();
      cam.getSession().enqueueOrWriteVideoPacket(Buffer.from([1, 2, 3]), true);
      cam.getSession().enqueueOrWriteVideoPacket(Buffer.from([4, 5, 6]), true);
      cam.getSession().enqueueOrWriteAudioPacket(Buffer.from([7, 8]), true);
      assert.equal(
        decAudioWrites,
        1,
        'Compressed AAC audio packets must write directly to pipe:3 even while video stdout ' +
          '(pipe:1) is paused for backpressure'
      );
      cam.getSession().markDecoderInputEnded(true);

      // Effective event duration and markDownloadFinished account for both downloadFrames and
      // compressed pendingVideoPackets
      for (let i = 0; i < 30; i++) {
        cam.bufferDownloadFrame(Buffer.alloc(10), 900);
      }
      for (let i = 0; i < 118; i++) {
        cam.getSession().enqueueOrWriteVideoPacket(Buffer.from([1]), true);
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
      cam.getBackfill().getBufferedFrames().length = 0;
      // Drain down to 2 queued compressed video packets so we verify step-by-step stdin drain below
      for (let i = 0; i < 118; i++) {
        decStdin.writableNeedDrain = false;
        cam.getSession().drainPendingDecoderInput(true, true);
      }
      decVideoWrites = 0;
      decStdin.writableNeedDrain = false;

      cam.getSession().resumeDecoderStdout();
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
      cam.getSession().pauseDecoderStdout();
      decStdin.writableNeedDrain = false;
      cam.getSession().drainPendingDecoderInput(true, true);
      assert.equal(decVideoWrites, 2, 'dec.stdin drain callback must drain remaining video packet');
      assert.equal(decVideoEnded, true, 'Both video and audio pipes close once all pending packets have drained');
      assert.equal(decAudioEnded, true);
      cam.getSession().resumeDecoderStdout();
      assert.equal(
        cam.toStatusSummary(tTick + 60).session.decoder_state,
        'flushing_eof',
        'Once all pending compressed packets have drained and stdin ended, resuming transitions to flushing_eof'
      );
    }
  );

  it(
    'eliminates per-frame heap allocations via FfmpegArgsBuilder, StatusCard buffer reuse, ' +
      'liveFrameRing, downloadFramePool, and O(1) audio consumption',
    () => {
      // Verify: eliminates per-frame heap allocations via FfmpegArgsBuilder, StatusCard buffer reuse, liveFrameRing,
      // downloadFramePool, and O(1) audio consumption.
      // 1. Fluent FfmpegArgsBuilder produces frozen CLI arrays
      assert.ok(FfmpegArgsBuilder);
      const customArgs = new FfmpegArgsBuilder()
        .hideBanner('error')
        .flag('-an')
        .option('-f', 'rawvideo')
        .output('pipe:1')
        .build();
      assert.ok(Object.isFrozen(customArgs));
      assert.deepEqual(customArgs, ['-hide_banner', '-loglevel', 'error', '-an', '-f', 'rawvideo', 'pipe:1']);

      const cam = new Camera(
        {serial: 'T8161T0000000000', name: 'front_door', card_theme: 'glance'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      assert.ok(Object.isFrozen(buildEncoderArgs(cam)));
      assert.ok(Object.isFrozen(buildP2pDecoderArgs('h264', 'none')));

      // 2. StatusCard buffer reuse: re-rendering telemetry cards mutates existing 1.38 MB buffers in-place
      const asleepBufBefore = cam.getAsleepCardBuffer();
      cam.getSession().setActive(true);
      const wakingBufBefore = selectEncoderFrame(cam, 500).frame;
      cam.getSession().setActive(false);
      const busyBufBefore = cam.getBusyCardBuffer();
      cam.applyTelemetryProperties({battery: 75, wifiRssi: -62});
      renderCameraCards(cam);
      assert.equal(
        cam.getAsleepCardBuffer(),
        asleepBufBefore,
        'Must reuse pre-allocated card.asleep buffer across telemetry renders'
      );
      cam.getSession().setActive(true);
      assert.equal(
        selectEncoderFrame(cam, 600).frame,
        wakingBufBefore,
        'Must reuse pre-allocated card.waking buffer across telemetry renders'
      );
      cam.getSession().setActive(false);
      assert.equal(
        cam.getBusyCardBuffer(),
        busyBufBefore,
        'Must reuse pre-allocated card.busy buffer across telemetry renders'
      );

      // 3. extractBlurredRegion reuses scratch buffer view without heap allocation
      const blurView1 = extractBlurredRegion(cam.getAsleepCardBuffer(), 24, 24, 200, 44);
      const blurView2 = extractBlurredRegion(cam.getAsleepCardBuffer(), 24, 24, 200, 44);
      assert.equal(
        blurView1.buf.buffer,
        blurView2.buf.buffer,
        'extractBlurredRegion must reuse underlying scratch ArrayBuffer'
      );

      // 4. Live P2P/RTSP decoding alternates between 2 pre-allocated liveFrameRing slots (zero Buffer.from per frame)
      cam.beginSession('p2p', 1000, false);
      const rawScratch = Buffer.alloc(FRAME, 0x31);
      handleDecodedP2pFrame(cam, rawScratch, 1100);
      const firstSlot = selectEncoderFrame(cam, 1100).frame;
      rawScratch.fill(0x32);
      handleDecodedP2pFrame(cam, rawScratch, 1166);
      const secondSlot = selectEncoderFrame(cam, 1166).frame;
      assert.notEqual(
        firstSlot,
        secondSlot,
        'Two consecutive frames use distinct ring slots so lastFrame and frame never alias'
      );
      const lastBuf = cam.getFrames().getLastFrame();
      assert.equal(lastBuf, firstSlot);
      assert.ok(lastBuf);
      assert.equal(
        lastBuf[0],
        0x31,
        'lastFrame retains previous frame contents when next frame overwrites other ring slot'
      );
      rawScratch.fill(0x33);
      handleDecodedP2pFrame(cam, rawScratch, 1233);
      assert.equal(selectEncoderFrame(cam, 1233).frame, firstSlot, 'Third frame wraps around to reuse first ring slot');

      // 5. Backfill download recycles buffers via downloadFramePool and frees pool on endSession
      cam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write() {
              return true;
            },
          },
        },
        1900
      );
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/clip.zxvideo',
          cipherId: 0,
          clipMs: 500,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        false,
        2000
      );
      handleDecodedP2pFrame(cam, rawScratch, 2100); // Frame 0
      const frame0Ref = selectEncoderFrame(cam, 2100).frame;
      assert.ok(frame0Ref);
      cam.getFrames().writeVideoFrame(frame0Ref, frame0Ref, 2100);
      handleDecodedP2pFrame(cam, rawScratch, 2110); // Frame 1 (queued in downloadFrames)
      const queuedBuf = cam.getBackfill().getBufferedFrames()[0];
      const consumedBuf = cam.consumeNextDownloadFrame(2200, 62, '12:01');
      assert.ok(consumedBuf === queuedBuf, 'consumeNextDownloadFrame must advance to queued Frame 1');
      handleDecodedP2pFrame(cam, rawScratch, 2210); // Frame 2 (Consumed Frame 0 is now recycled into pool)
      assert.equal(
        cam.getBackfill().getBufferedFrames()[0],
        frame0Ref,
        'Recycled Frame 0 buffer must be reused from downloadFramePool on next decode'
      );
      cam.endSession(3000);

      // 6. Preserve Whole Object: startRtspDecoder accepts only (cam) and queries cam.getRtspUrl() internally
      const {startRtspDecoder} = require('../../../src/media/decoder');
      assert.equal(
        startRtspDecoder.length,
        1,
        'startRtspDecoder must accept only (cam) and read cam.getRtspUrl() internally'
      );

      // 7. Pre-decoder AAC packet queueing & backfill Frame 0 audio lockstep
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/clip_audio.zxvideo',
          cipherId: 0,
          clipMs: 600,
          event: 'ring',
          personName: '',
          reason: 'ring',
        },
        false,
        4000
      );
      const earlyAacPkt = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x3f, 0xfc]);
      assert.equal(
        cam.getSession().enqueueOrWriteAudioPacket(earlyAacPkt, true),
        true,
        'Must queue early AAC packets arriving while p2pReady before first video keyframe spawns decoder'
      );

      /** @type {Uint8Array[]} */
      const writtenAudioPkts = [];
      const mockAudioPipe = {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ chunk) {
          writtenAudioPkts.push(chunk);
          return true;
        },
        end() {},
      };
      const mockStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          return true;
        },
        end() {},
      };
      cam.getSession().attachDecoder({
        stdin: mockStdin,
        stdout: {pause() {}, resume() {}},
        audioStdin: mockAudioPipe,
      });
      cam.getSession().drainPendingDecoderInput(true);
      assert.equal(writtenAudioPkts.length, 1);
      assert.equal(writtenAudioPkts[0], earlyAacPkt);

      const silenceBuf = Buffer.alloc(3200, 0);
      const pcmPayload = Buffer.alloc(3200, 0x55);
      cam.appendAudioChunk(pcmPayload, 32000, 320000);
      assert.equal(cam.getStoredSessionState(), 'handshaking_backfill');
      assert.equal(
        cam.consumeAudioChunk(3200, silenceBuf),
        silenceBuf,
        'Must hold buffered backfill PCM audio and emit silence while handshaking before Frame 0 is decoded'
      );

      handleDecodedP2pFrame(cam, rawScratch, 4100); // Frame 0 decoded -> playing_backfill
      assert.equal(cam.getStoredSessionState(), 'playing_backfill');
      assert.equal(
        cam.consumeAudioChunk(3200, silenceBuf),
        pcmPayload,
        'Must consume buffered PCM audio in lockstep immediately once Frame 0 is decoded'
      );

      cam.appendAudioChunk(pcmPayload, 32000, 320000);
      cam.endSession(5000);
      assert.equal(cam.consumeAudioChunk(3200, silenceBuf), silenceBuf, 'endSession must clear residual PCM audio');

      // 8. Live RTSP/P2P multi-frame TCP burst buffering & 15 fps pacing without dropping intermediate frames
      const liveCam = new Camera(
        {serial: 'T8161T0000000000', name: 'garage', mode: 'rtsp', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      /** @type {number[]} */
      const liveEncodedBytes = [];
      const liveEncoderStdin = {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ buf) {
          liveEncodedBytes.push(buf[0]);
          this.writableNeedDrain = true;
          return false;
        },
      };
      const tLive = 200000;
      liveCam.attachEncoder({stdin: liveEncoderStdin}, tLive);
      liveCam.beginSession('rtsp', tLive, true);

      // Simulate a 4-frame TCP read burst (0x41, 0x42, 0x43, 0x44) arriving within 3ms
      for (let i = 0; i < 4; i++) {
        rawScratch.fill(0x41 + i);
        handleDecodedRtspFrame(liveCam, rawScratch, {now: tLive + 100 + i, sessionId: liveCam.getSession().getId()});
      }

      assert.deepEqual(
        liveEncodedBytes,
        [0x41],
        'Frame 0 of a live TCP burst encodes immediately while Frames 1..3 queue in liveFrames'
      );
      assert.equal(
        liveCam.toStatusSummary(tLive + 105).session.queued_live_frames,
        3,
        'Must queue all 3 trailing frames of the TCP burst in liveFrames without overwriting or dropping them'
      );

      // 10ms later, enc.stdin drains, but next frame is not due yet (< 62ms)
      liveEncoderStdin.writableNeedDrain = false;
      assert.equal(liveCam.shouldDrainEncoderOnReady(tLive + 110, 62), false);

      // Drain all 3 queued live burst frames across the next three 15 fps ticks (every 67ms)
      let tLiveTick = tLive + 100;
      for (let step = 1; step <= 3; step++) {
        tLiveTick += 67;
        liveEncoderStdin.writableNeedDrain = false;
        pushFrameToEncoder(liveCam, tLiveTick);
        assert.equal(liveEncodedBytes.length, step + 1);
        assert.equal(liveEncodedBytes[step], 0x41 + step);
      }
      assert.equal(liveCam.toStatusSummary(tLiveTick).session.queued_live_frames, 0);
    }
  );

  it(
    'reuses a single per-camera decoder stdout assembly buffer across restarts and ignores ' + 'stale exiting decoders',
    () => {
      // Verify: reuses a single per-camera decoder stdout assembly buffer across restarts and ignores stale exiting
      // decoders.
      const {EventEmitter} = require('node:events');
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
      cam.getSession().attachDecoder(dec1, 1000);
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
      cam.getSession().attachDecoder(dec2, 2000);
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
      cam.getSession().pauseDecoderStdout();
      assert.equal(cam.toStatusSummary(2500).session.decoder_state, 'paused_backpressure');
      handleP2pDecoderExit(cam, dec1, {sessionId: session1, code: 0, getLastStderrLine: () => ''});
      assert.equal(
        cam.toStatusSummary(2500).session.decoder_state,
        'paused_backpressure',
        'Stale decoder exit must not call resumeDecoderStdout() on the newly attached paused decoder'
      );
      assert.equal(cam.getSession().isDecoderProcess(dec2), true);
    }
  );

  it('lazy-allocates StatusCard and FramePipeline frame buffers only when first needed', () => {
    // Verify: lazy-allocates StatusCard waking, busy, liveOverlayBufs, and FramePipeline liveFrameRing only when first
    // needed.
    const rawStandbyCfg = {serial: 'T8161T0000000000', name: 'standby_cam', mode: 'backfill', card_theme: 'glance'};
    const card = new StatusCard(resolveCameraConfig(rawStandbyCfg));
    const pipeline = new FramePipeline({initialSnapshot: Buffer.alloc(FRAME, 0x18), useHwaccel: false});
    const cam = new Camera(rawStandbyCfg, {frame: Buffer.alloc(FRAME, 0x18), lastSeen: '09:00'}, renderCameraCards);

    // At startup, only card.asleep is allocated; waking, busy, liveOverlayBufs, and liveFrameRing are all null
    assert.ok(Buffer.isBuffer(card.getAsleepBuffer()) && card.getAsleepBuffer().length === FRAME);
    assert.equal(card.peekWakingBuffer(), null);
    assert.equal(card.peekBusyBuffer(), null);
    assert.equal(card.getLiveOverlayBuffers(), null);
    assert.equal(pipeline.getDecoderReadBuffer(), null);
    assert.equal(pipeline.getLiveFrameRing(), null);

    // Telemetry card refreshes while idle keep waking & busy unallocated
    cam.applyTelemetryProperties({battery: 88, wifiRssi: -58});
    renderCameraCards(cam);
    assert.equal(cam.prepareCardRenderContext().wakingBuf, null);
    assert.equal(cam.prepareCardRenderContext().busyBuf, null);

    // Entering waiting state lazily allocates & renders card.busy once, then reuses it in-place
    cam.getSession().setMotionUntil(60000);
    const selectedBusy = selectEncoderFrame(cam, 1000).frame;
    assert.ok(Buffer.isBuffer(cam.prepareCardRenderContext().busyBuf));
    assert.equal(selectedBusy, cam.getBusyCardBuffer());
    assert.equal(cam.prepareCardRenderContext().wakingBuf, null, 'Reading card.busy must not allocate card.waking');

    const busyBeforeUpdate = cam.getBusyCardBuffer();
    cam.applyTelemetryProperties({battery: 42});
    renderCameraCards(cam);
    assert.equal(
      cam.getBusyCardBuffer(),
      busyBeforeUpdate,
      'Allocated card.busy buffer must be reused in-place on subsequent renders'
    );

    // Backfill download playback uses downloadFramePool and keeps liveFrameRing unallocated
    const dlBuf = pipeline.acquireDownloadFrameBuffer(Buffer.alloc(FRAME, 0x30));
    pipeline.commitDownloadFrame(dlBuf, 2100);
    assert.equal(pipeline.getLiveFrameRing(), null, 'Backfill playback must not allocate liveFrameRing');
    pipeline.clearDownloadFramePool();
    assert.equal(pipeline.getDownloadFramePoolCount(), 0);

    // Live overlay scratch buffers stay null until prepareLiveOverlayBuffer is called
    assert.equal(card.getLiveOverlayBuffers(), null);
    const overlayOut = card.prepareLiveOverlayBuffer(Buffer.alloc(FRAME, 0x25));
    const liveOverlayBufs = card.getLiveOverlayBuffers();
    assert.ok(Array.isArray(liveOverlayBufs) && liveOverlayBufs.length === 2);
    assert.equal(overlayOut.length, FRAME);

    // Live P2P/RTSP decoding lazily initializes liveFrameRing
    pipeline.acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0x35));
    const liveFrameRing = pipeline.getLiveFrameRing();
    assert.ok(Array.isArray(liveFrameRing) && liveFrameRing.length === 2);
  });

  it('owns P2P video and audio FFmpeg children in one decoder pair without mutating ChildProcess stdio', () => {
    // Verify: startDecoder spawns dedicated video and audio children without mutating videoChild.stdio or skipping
    // audio on pre-populated mock stdio slots, routes AAC/PCM via the pair, and escalates SIGTERM -> 2s SIGKILL on
    // both children during stopDecoder.
    const {EventEmitter} = require('node:events');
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
    nightCam.getSession().attachDecoder({stdin: {writable: true, write: () => true, end() {}}});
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
    fastCam.getSession().attachDecoder({stdin: {writable: true, write: () => true, end() {}}});
    onVideo(fastCam, {buffer: pkt, metadata: {videoCodec: 'H265', videoWidth: 2048, videoHeight: 1536, videoFPS: 20}});
    for (let i = 0; i < 8; i++) {
      raw.fill(0x50 + i);
      handleDecodedP2pFrame(fastCam, raw, 30_100 + i);
    }
    assert.equal(fastCam.getBackfill().getBufferedFrames().length, 5, '8 frames at 20 fps -> Frame 0 + 5 buffered');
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

  it('parses FFmpeg -progress blocks in place across split chunks and keeps CLI args unchanged when disabled', () => {
    // Verify: TRACE_ENABLED === false leaves P2P/audio/RTSP CLI args untouched, and consumeDecoderProgressChunk parses
    // frame=, out_time_us=, and drop_frames= across arbitrary byte boundaries.
    assert.equal(TRACE_ENABLED, false);
    const p2pArgs = buildP2pDecoderArgs('h264', 'scale=1280:720');
    const audioArgs = buildP2pAudioDecoderArgs();
    const rtspArgs = buildRtspDecoderArgs('rtsp://192.0.2.10:554/live0', 'scale=1280:720');
    for (const args of [p2pArgs, audioArgs, rtspArgs]) {
      assert.equal(args.includes('-stats_period'), false);
      assert.equal(args.includes('-progress'), false);
      assert.equal(args.includes('-stats_mux_pre:v:0'), false);
      assert.equal(args.includes('-stats_mux_pre_fmt:v:0'), false);
    }

    assert.equal(typeof createProgressParserState, 'function');
    assert.equal(typeof consumeDecoderProgressChunk, 'function');
    const state = createProgressParserState();
    /** @type {Array<{frame: number, outTimeMs: number, dropFrames: number}>} */
    const parsedBlocks = [];
    const onBlock = (
      /** @type {number} */ frame,
      /** @type {number} */ outTimeMs,
      /** @type {number} */ dropFrames
    ) => {
      parsedBlocks.push({frame, outTimeMs, dropFrames});
    };

    const rawProgressText =
      'frame=   12\r\nfps=15.0\r\nout_time_us=800400\r\ndrop_frames=2\r\nprogress=continue\r\n' +
      'frame=13\nout_time_us=N/A\ndrop_frames=2\nprogress=continue\n' +
      'frame=14\nout_time_us=-5770143238264\ndrop_frames=2\nprogress=continue\n' +
      'frame=45\nout_time_us=3600000000\ndrop_frames=0\nprogress=end\n';
    const fullBytes = Buffer.from(rawProgressText, 'utf8');
    // Feed in awkward split slices (mid-key, mid-number, 1-byte boundaries)
    assert.equal(consumeDecoderProgressChunk(fullBytes.subarray(0, 19), state, onBlock), 0);
    assert.equal(consumeDecoderProgressChunk(fullBytes.subarray(19, 41), state, onBlock), 0);
    assert.equal(consumeDecoderProgressChunk(fullBytes.subarray(41, 79), state, onBlock), 1);
    assert.equal(consumeDecoderProgressChunk(fullBytes.subarray(79), state, onBlock), 3);
    assert.deepEqual(parsedBlocks, [
      {frame: 12, outTimeMs: 800, dropFrames: 2},
      {frame: 13, outTimeMs: 800, dropFrames: 2},
      {frame: 14, outTimeMs: 800, dropFrames: 2},
      {frame: 45, outTimeMs: 3600000, dropFrames: 0},
    ]);
  });

  it(
    'emits P2P packet, DEC_SPAWN/PROGRESS/STDERR/EXIT, and DEC_FRAME_OUT YUV hashes ' + 'on real FFmpeg when enabled',
    async () => {
      // Verify: when TRACE_ENABLED is true, real FFmpeg P2P decode emits P2P_VIDEO_PKT, P2P_AUDIO_PKT, DEC_SPAWN,
      // DEC_PROGRESS (pipe:3), DEC_FRAME_OUT (hashYuvFrame64), DEC_STDERR (filtering boilerplate, frame=/size=, and
      // single-line secondary wrappers), RTSP pipe:5 {n} {pts} DEC_PROGRESS, and DEC_EXIT records into trace-0.ebtr.
      const net = require('node:net');
      const h264Buf = execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x240:rate=10:duration=1',
        '-threads',
        '1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '10',
        '-bf',
        '0',
        '-x264-params',
        'slices=1',
        '-f',
        'h264',
        'pipe:1',
      ]);
      const adtsBuf = execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=0.4',
        '-c:a',
        'aac',
        '-b:a',
        '16k',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-f',
        'adts',
        'pipe:1',
      ]);

      // Extract SPS, PPS, and single-slice H.264 access units for loopback RTSP pipe:5 verification
      /** @type {Array<{ start: number, hdr: number }>} */
      const nalOffsets = [];
      for (let i = 0; i + 3 < h264Buf.length; i++) {
        if (h264Buf[i] === 0 && h264Buf[i + 1] === 0 && h264Buf[i + 2] === 1) {
          nalOffsets.push({start: i, hdr: i + 3});
          i += 2;
        } else if (h264Buf[i] === 0 && h264Buf[i + 1] === 0 && h264Buf[i + 2] === 0 && h264Buf[i + 3] === 1) {
          nalOffsets.push({start: i, hdr: i + 4});
          i += 3;
        }
      }
      let spsNal = Buffer.alloc(0);
      let ppsNal = Buffer.alloc(0);
      /** @type {Buffer[][]} */
      const rtspAus = [];
      /** @type {Buffer[]} */
      let pendingAu = [];
      for (let idx = 0; idx < nalOffsets.length; idx++) {
        const end = idx + 1 < nalOffsets.length ? nalOffsets[idx + 1].start : h264Buf.length;
        const nal = h264Buf.subarray(nalOffsets[idx].hdr, end);
        const nt = nal[0] & 0x1f;
        if (nt === 7 && spsNal.length === 0) spsNal = nal;
        if (nt === 8 && ppsNal.length === 0) ppsNal = nal;
        pendingAu.push(nal);
        if (nt === 1 || nt === 5) {
          rtspAus.push(pendingAu);
          pendingAu = [];
        }
      }

      /** @type {Set<import('node:net').Socket>} */
      const rtspSockets = new Set();
      const rtspServer = net.createServer((sock) => {
        rtspSockets.add(sock);
        sock.on('error', () => {});
        let reqBuf = '';
        sock.on('data', (chunk) => {
          reqBuf += chunk.toString('latin1');
          while (reqBuf.includes('\r\n\r\n')) {
            const idx = reqBuf.indexOf('\r\n\r\n');
            const head = reqBuf.slice(0, idx).split('\r\n');
            reqBuf = reqBuf.slice(idx + 4);
            const [method, uri] = (head[0] || '').split(' ');
            const cseq = (((head.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1') + '').trim();
            if (method === 'OPTIONS') {
              sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nPublic: OPTIONS, DESCRIBE, SETUP, PLAY\r\n\r\n');
            } else if (method === 'DESCRIBE') {
              const sdp = [
                'v=0',
                'o=- 0 0 IN IP4 127.0.0.1',
                's=TraceRtsp',
                'c=IN IP4 127.0.0.1',
                't=0 0',
                'm=video 0 RTP/AVP 96',
                'a=rtpmap:96 H264/90000',
                'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' +
                  spsNal.toString('base64') +
                  ',' +
                  ppsNal.toString('base64'),
                'a=control:trackID=0',
                '',
              ].join('\r\n');
              sock.write(
                'RTSP/1.0 200 OK\r\nCSeq: ' +
                  cseq +
                  '\r\nContent-Type: application/sdp\r\nContent-Length: ' +
                  Buffer.byteLength(sdp) +
                  '\r\n\r\n' +
                  sdp
              );
            } else if (method === 'SETUP') {
              sock.write(
                'RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\nTransport: RTP/AVP/TCP;interleaved=0-1\r\n\r\n'
              );
            } else if (method === 'PLAY') {
              sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\nRTP-Info: url=' + uri + '\r\n\r\n');
              let seq = 1;
              for (let f = 0; f < rtspAus.length; f++) {
                const ts90k = 900_000 + f * 9_000;
                const nals = rtspAus[f];
                for (let ni = 0; ni < nals.length; ni++) {
                  const nal = nals[ni];
                  const isLast = ni === nals.length - 1;
                  if (nal.length <= 1300) {
                    const hdr = Buffer.allocUnsafe(16);
                    hdr[0] = 0x24;
                    hdr[1] = 0;
                    hdr.writeUInt16BE(12 + nal.length, 2);
                    hdr[4] = 0x80;
                    hdr[5] = (isLast ? 0x80 : 0) | 96;
                    hdr.writeUInt16BE(seq++ & 0xffff, 6);
                    hdr.writeUInt32BE(ts90k >>> 0, 8);
                    hdr.writeUInt32BE(0x11223344, 12);
                    sock.write(Buffer.concat([hdr, nal]));
                  } else {
                    const fuInd = (nal[0] & 0xe0) | 28;
                    const nalType = nal[0] & 0x1f;
                    let off = 1;
                    while (off < nal.length) {
                      const take = Math.min(1298, nal.length - off);
                      const fuHdr = (off === 1 ? 0x80 : 0) | (off + take >= nal.length ? 0x40 : 0) | nalType;
                      const body = Buffer.concat([Buffer.from([fuInd, fuHdr]), nal.subarray(off, off + take)]);
                      const hdr = Buffer.allocUnsafe(16);
                      hdr[0] = 0x24;
                      hdr[1] = 0;
                      hdr.writeUInt16BE(12 + body.length, 2);
                      hdr[4] = 0x80;
                      hdr[5] = (isLast && off + take >= nal.length ? 0x80 : 0) | 96;
                      hdr.writeUInt16BE(seq++ & 0xffff, 6);
                      hdr.writeUInt32BE(ts90k >>> 0, 8);
                      hdr.writeUInt32BE(0x11223344, 12);
                      sock.write(Buffer.concat([hdr, body]));
                      off += take;
                    }
                  }
                }
              }
              sock.end();
            }
          }
        });
      });
      const rtspPort = await new Promise((resolve, reject) => {
        rtspServer.once('error', reject);
        rtspServer.listen(0, '127.0.0.1', () => {
          const addr = rtspServer.address();
          resolve(addr && typeof addr === 'object' ? addr.port : 0);
        });
      });

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'dec-trace-real-'));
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
      process.env.BRIDGE_TRACE_MODE = 'full';

      /** @type {typeof import('../../../src/trace')|null} */
      let isolatedTrace = null;
      try {
        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const isolatedDecoder = /** @type {typeof import('../../../src/media/decoder')} */ (
          require('../../../src/media/decoder')
        );
        assert.equal(isolatedTrace.TRACE_ENABLED, true);

        const enabledP2pArgs = isolatedDecoder.buildP2pDecoderArgs('h264', 'scale=1280:720');
        const enabledRtspArgs = isolatedDecoder.buildRtspDecoderArgs('rtsp://192.0.2.10:554/live0', 'scale=1280:720');
        assert.deepEqual(enabledP2pArgs.slice(-4), ['-stats_period', '0.5', '-progress', 'pipe:3']);
        assert.equal(enabledRtspArgs.includes('-progress'), false);
        const statsMuxIdx = enabledRtspArgs.indexOf('-stats_mux_pre:v:0');
        const pipe1Idx = enabledRtspArgs.indexOf('pipe:1');
        assert.equal(
          statsMuxIdx > -1 && statsMuxIdx < pipe1Idx && enabledRtspArgs[statsMuxIdx + 1] === 'pipe:5',
          true,
          'buildRtspDecoderArgs must place -stats_mux_pre:v:0 pipe:5 before pipe:1 rawvideo output'
        );
        const statsFmtIdx = enabledRtspArgs.indexOf('-stats_mux_pre_fmt:v:0');
        assert.equal(
          statsFmtIdx > -1 && statsFmtIdx < pipe1Idx && enabledRtspArgs[statsFmtIdx + 1] === '{n} {pts}',
          true,
          'buildRtspDecoderArgs must place -stats_mux_pre_fmt:v:0 "{n} {pts}" before pipe:1'
        );

        const cam = new IsolatedCamera({serial: 'SN0000000301', name: 'trace_p2p_cam', mode: 'backfill'});
        assert.equal(cam.getFrames().setTraceCamId(3), true);
        const rtspTraceCam = new IsolatedCamera({serial: 'SN0000000302', name: 'trace_rtsp_cam', mode: 'rtsp'});
        assert.equal(rtspTraceCam.getFrames().setTraceCamId(4), true);
        rtspTraceCam.updateDiscoveredRtspConfig('HB0000000300', 'rtsp://127.0.0.1:' + rtspPort + '/live0', true);

        await isolatedTrace.initTraceSession([cam, rtspTraceCam], {
          traceDir,
          mode: 'full',
          maxMb: 4,
          redact: 'default',
          autoProbes: false,
        });

        const t0 = 50_000;
        cam.beginBackfillDownload(
          {
            storagePath: '/zx/trace_clip.zxvideo',
            cipherId: 1,
            clipMs: t0 - 5000,
            event: 'person detected',
            personName: '',
            reason: 'person detected',
          },
          false,
          t0
        );
        const sessionId = cam.getSession().getId();

        isolatedDecoder.onAudio(cam, {buffer: adtsBuf});
        isolatedDecoder.onVideo(cam, {
          buffer: h264Buf,
          metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240, videoFPS: 10},
        });
        isolatedDecoder.flushDecoderInput(cam);

        // Wait for real FFmpeg decoder children to finish flushing all 10 frames and exit cleanly
        const deadline = Date.now() + 5000;
        while (cam.getSession().hasDecoderProcess() && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(
          cam.getSession().hasDecoderProcess(),
          false,
          'Real FFmpeg P2P decoder pair must exit cleanly on EOF'
        );
        const firstDecodedFrame = cam.getFrames().getCurrentFrame();
        assert.ok(firstDecodedFrame);

        // Spawn real FFmpeg RTSP pull decoder (video-only SDP -> falls back to audioEnabled: false and emits pipe:5)
        rtspTraceCam.beginSession('rtsp', t0 + 2000, true);
        const realRtspSid = rtspTraceCam.getSession().getId();
        isolatedDecoder.startRtspDecoder(rtspTraceCam, {audioEnabled: false});
        const rtspDeadline = Date.now() + 5000;
        while (rtspTraceCam.getFrames().getLastFrame() === null && Date.now() < rtspDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        while (rtspTraceCam.getSession().hasDecoderProcess() && Date.now() < rtspDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        isolatedDecoder.stopDecoder(rtspTraceCam);

        // Verify non-boilerplate stderr interning skips boilerplate, frame=/size= lines, and secondary wrappers
        const {EventEmitter} = require('node:events');
        const mockRtspDec = {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdio: [null, null, null, null, new EventEmitter(), new EventEmitter()],
        };
        cam.beginSession('rtsp', t0 + 6000, false);
        const rtspSessionId = cam.getSession().getId();
        cam.getSession().attachDecoder(mockRtspDec, t0 + 6000);
        isolatedDecoder.attachDecoderStreams(
          cam,
          /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (mockRtspDec)),
          {
            sessionId: rtspSessionId,
            onCompleteFrame: () => {},
          }
        );
        mockRtspDec.stderr.emit(
          'data',
          Buffer.from(
            'rtsp://admin:s3cr3t@192.0.2.10:554/live0: Server returned 404 Not Found\n' +
              'Error opening output file pipe:4.\n' +
              'Error opening input files: Invalid argument\n' +
              '  frame=   12 fps=15.0 q=-0.0 Lsize=   20250KiB time=00:00:00.80 bitrate=207360.0kbits/s\n' +
              '  size=     128KiB time=00:00:00.80 bitrate=1310.7kbits/s\n' +
              '[vist#0:0/h264 @ 0x55d5bc001000] [dec:h264 @ 0x55d5bc002000] ' +
              'Task finished with error code: -1094995529\n' +
              '[out#0/rawvideo @ 0x55d5bc003000] Terminating thread with return code 0 (success)\n' +
              'Conversion failed!\n',
            'utf8'
          )
        );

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

        const vidPkts = records.filter((r) => r.eventId === TRACE_EVENTS.P2P_VIDEO_PKT && r.camId === 3);
        const audPkts = records.filter((r) => r.eventId === TRACE_EVENTS.P2P_AUDIO_PKT && r.camId === 3);
        const spawns = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_SPAWN && r.camId === 3);
        const exits = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_EXIT && r.camId === 3);
        const progressRecs = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_PROGRESS && r.camId === 3);
        const rtspProgressRecs = records.filter(
          (r) => r.eventId === TRACE_EVENTS.DEC_PROGRESS && r.camId === 4 && r.corrId === realRtspSid
        );
        const frameRecs = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_FRAME_OUT && r.camId === 3);
        const stderrRecs = records.filter(
          (r) => r.eventId === TRACE_EVENTS.DEC_STDERR && r.camId === 3 && r.corrId === rtspSessionId
        );

        assert.equal(vidPkts.length, 1);
        assert.equal(vidPkts[0].camId, 3);
        assert.equal(vidPkts[0].corrId, sessionId);
        assert.equal(vidPkts[0].v0, h264Buf.byteLength);
        assert.ok((vidPkts[0].v1 & (2 | 4 | 8)) === (2 | 4 | 8), 'Expected SPS+PPS+IDR bits in nalMask');
        assert.equal(vidPkts[0].v2, 10);
        assert.equal(vidPkts[0].v3, (320 << 16) | 240);
        assert.ok((vidPkts[0].flags & TRACE_FLAGS.KEYFRAME) !== 0);

        if (AUDIO) {
          assert.equal(audPkts.length, 1);
          assert.equal(audPkts[0].camId, 3);
          assert.equal(audPkts[0].corrId, sessionId);
          assert.equal(audPkts[0].v0, adtsBuf.byteLength);
        }

        assert.equal(spawns.length, 1);
        assert.equal(spawns[0].camId, 3);
        assert.equal(spawns[0].corrId, sessionId);

        assert.equal(exits.length, 1);
        assert.equal(exits[0].camId, 3);
        assert.equal(exits[0].corrId, sessionId);
        assert.equal(exits[0].v1, 0);

        assert.ok(progressRecs.length >= 1, 'Expected real FFmpeg -progress pipe:3 block');
        const finalProgress = progressRecs[progressRecs.length - 1];
        assert.equal(finalProgress.camId, 3);
        assert.equal(finalProgress.corrId, sessionId);
        assert.equal(finalProgress.v0, 10);
        assert.ok(finalProgress.v1 >= 900);
        assert.equal(finalProgress.v2, 0);

        // Verify RTSP pipe:5 {n} {pts} rebases basePts (0ms on frame 0), emits at >=500ms, and flushes on close (900ms)
        assert.equal(
          rtspProgressRecs.length,
          3,
          'Expected RTSP pipe:5 DEC_PROGRESS on frame 0, >=500ms, and close, got ' + JSON.stringify(rtspProgressRecs)
        );
        assert.equal(rtspProgressRecs[0].v0, 1);
        assert.equal(rtspProgressRecs[0].v1, 0);
        assert.ok(rtspProgressRecs[1].v1 >= 500 && rtspProgressRecs[1].v1 <= 650);
        assert.equal(rtspProgressRecs[2].v0, 10);
        assert.equal(rtspProgressRecs[2].v1, 900);

        assert.equal(frameRecs.length, 10, 'Expected 10 DEC_FRAME_OUT records without duplicate emission');
        const expectedPair = hashYuvFrame64(firstDecodedFrame, W * H, new Int32Array(2));
        assert.equal(frameRecs[0].camId, 3);
        assert.equal(frameRecs[0].corrId, sessionId);
        assert.equal(frameRecs[0].v0, expectedPair[0]);
        assert.equal(frameRecs[0].v1, expectedPair[1]);
        assert.equal(frameRecs[0].v2, 0, 'First decoded frame of session has 0 interFrameUs');
        assert.ok(frameRecs[1].v2 >= 0);

        assert.equal(
          stderrRecs.length,
          1,
          'Expected boilerplate, frame=/size=, and single-line secondary wrappers to be skipped'
        );
        assert.equal(stderrRecs[0].corrId, rtspSessionId);
        const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
        assert.equal(stringsText.includes('s3cr3t'), false);
        assert.equal(stringsText.includes('Server returned 404 Not Found'), true);
        assert.equal(stringsText.includes('Conversion failed'), false);
        assert.equal(stringsText.includes('Error opening output file'), false);
        assert.equal(stringsText.includes('Task finished with error code'), false);
        assert.equal(stringsText.includes('Terminating thread'), false);
        assert.equal(stringsText.includes('Lsize='), false);
      } finally {
        for (const s of rtspSockets) s.destroy();
        rtspServer.close();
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

  it('discards corrupt P-slices via -err_detect explode and queues detached backfill across EAGAIN', async () => {
    // Verify: (1) buildP2pDecoderArgs drops a corrupted mid-GOP P-slice on real FFmpeg instead of outputting a smeared
    // concealed frame; (2) detached backfill sessions queue pendingVideoPackets and latch EOF during EAGAIN spawn
    // backoff without calling startDecoder repeatedly while backedOff, then decode all frames once backoff expires.
    const {spawn, spawnSync} = require('node:child_process');
    const {buildScaleFilter} = require('../../../src/media/decoder');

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
      false,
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
        bfCam.getSession().getPendingVideoPacketCount(),
        15,
        'All 15 backfill packets (including Frame 0 keyframe) must queue while detached under EAGAIN backoff'
      );
      flushDecoderInput(bfCam);
      assert.equal(bfCam.getSession().decoderInputEnded, true, 'flushDecoderInput must latch EOF while queued');

      const waitDeadline = Date.now() + 4500;
      while ((totalDecoded < 15 || bfCam.getSession().hasDecoderProcess()) && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(videoSpawnAttempts, 2, 'Scheduled backoff timer must respawn FFmpeg once');
      assert.equal(totalDecoded, 15, 'Respawned FFmpeg must decode all 15 queued backfill frames to EOF');
    } finally {
      stopDecoder(bfCam);
    }
  });

  it(
    'commits Frame 0 with 0ms wake latency and appends burst Frames 1..N without synchronous ' +
      'pushFrameToEncoder calls',
    (t) => {
      // Verify: handleDecodedRtspFrame and handleDecodedP2pFrame call pushFrameToEncoder once on Frame 0 (0ms wake
      // latency) and 0 times synchronously when Frames 1..N buffer into liveFrames.
      const rtspCam = new Camera(
        {serial: 'SN0000000670', name: 'rtsp_single_push', mode: 'rtsp', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      let rtspWrites = 0;
      const rtspStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          rtspWrites++;
          this.writableNeedDrain = true;
          return false;
        },
      };
      const t0 = 20_000;
      rtspCam.attachEncoder({stdin: rtspStdin}, t0);
      rtspCam.beginRtspWakeSession(t0);
      const rtspSelectSpy = t.mock.method(rtspCam, 'selectEncoderFrame');
      const rtspWedgedSpy = t.mock.method(rtspCam.getFrames(), 'isEncoderWedged');

      const raw = Buffer.alloc(FRAME, 0x31);
      handleDecodedRtspFrame(rtspCam, raw, t0 + 10);
      assert.equal(rtspWrites, 1, 'RTSP Frame 0 must write immediately with 0ms wake latency');
      assert.equal(rtspSelectSpy.mock.callCount(), 1);
      assert.equal(rtspWedgedSpy.mock.callCount(), 0);
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 0);

      for (let i = 1; i <= 5; i++) {
        raw[0] = 0x31 + i;
        handleDecodedRtspFrame(rtspCam, raw, t0 + 10 + i);
      }
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 5);
      assert.equal(
        rtspSelectSpy.mock.callCount() + rtspWedgedSpy.mock.callCount(),
        1,
        'Burst RTSP Frames 1..5 must not invoke pushFrameToEncoder synchronously while buffering'
      );

      // Even after stdin drains, sub-62ms burst arrivals must queue without calling pushFrameToEncoder
      rtspStdin.writableNeedDrain = false;
      raw[0] = 0x40;
      handleDecodedRtspFrame(rtspCam, raw, t0 + 20);
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 6);
      assert.equal(rtspSelectSpy.mock.callCount() + rtspWedgedSpy.mock.callCount(), 1);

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

      raw[0] = 0x51;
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
    'records non-zero uptimeMs and decoded frame count in DEC_EXIT trace records ' + 'for P2P and RTSP decoders',
    async () => {
      // Verify: emitDecExitTrace populates v2 (uptimeMs) and v3 (decodedFrames) on both P2P and RTSP decoder exits.
      const {EventEmitter} = require('node:events');
      const fs = require('node:fs');
      const path = require('node:path');
      const {setTimeout: delay} = require('node:timers/promises');
      const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'dec-exit-metrics-'));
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
      process.env.BRIDGE_TRACE_MODE = 'full';

      /** @type {typeof import('../../../src/trace')|null} */
      let isolatedTrace = null;
      /** @type {typeof import('../../../src/media/decoder')|null} */
      let isolatedDecoder = null;

      try {
        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const {renderCameraCards: isolatedRenderCards} =
          /** @type {typeof import('../../../src/overlay/card-renderer')} */ (
            require('../../../src/overlay/card-renderer')
          );
        isolatedDecoder = /** @type {typeof import('../../../src/media/decoder')} */ (
          require('../../../src/media/decoder')
        );
        const {TRACE_EVENTS} = isolatedTrace;

        const cam = new IsolatedCamera(
          {serial: 'SN0000000685', name: 'dec_exit_cam', mode: 'rtsp', rtsp_url: 'rtsp://127.0.0.1/live0'},
          {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
          isolatedRenderCards
        );
        cam.getFrames().setTraceCamId(0);
        await isolatedTrace.initTraceSession([cam], {
          traceDir,
          mode: 'full',
          maxMb: 4,
          redact: 'default',
          autoProbes: false,
        });

        const rtspStdout = new EventEmitter();
        const rtspStderr = new EventEmitter();
        const rtspProc = Object.assign(new EventEmitter(), {
          pid: 46101,
          stdout: rtspStdout,
          stderr: rtspStderr,
          stdio: [null, rtspStdout, rtspStderr, null, null, null],
          kill() {},
        });
        isolatedDecoder.configureDecoderHooks({
          spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => rtspProc)),
        });

        cam.beginRtspWakeSession(Date.now());
        isolatedDecoder.startRtspDecoder(cam, {audioEnabled: false});
        await delay(15);
        const sample = Buffer.alloc(FRAME, 0x33);
        rtspStdout.emit('data', sample);
        rtspStdout.emit('data', sample);
        rtspStdout.emit('data', sample);
        rtspProc.emit('exit', 0);

        await isolatedTrace.closeTraceSession();
        isolatedTrace = null;

        const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
        const headerLen = ebtrBuf.readUInt32LE(8);
        const records = [];
        for (let off = 12 + headerLen; off + 32 <= ebtrBuf.length; off += 32) {
          records.push({
            eventId: ebtrBuf.readUInt16LE(off + 8),
            v0: ebtrBuf.readInt32LE(off + 16),
            v1: ebtrBuf.readInt32LE(off + 20),
            v2: ebtrBuf.readInt32LE(off + 24),
            v3: ebtrBuf.readInt32LE(off + 28),
          });
        }
        const exitRecs = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_EXIT);
        assert.equal(exitRecs.length, 1);
        assert.equal(
          exitRecs[0].v2 >= 10,
          true,
          'DEC_EXIT v2 must record decoder uptimeMs >= 10, got ' + exitRecs[0].v2
        );
        assert.equal(exitRecs[0].v3, 3, 'DEC_EXIT v3 must record exact decoded frame count (3)');
      } finally {
        if (isolatedDecoder) isolatedDecoder.configureDecoderHooks({spawn: null});
        if (isolatedTrace) await isolatedTrace.closeTraceSession();
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) delete require.cache[key];
        }
        for (const [key, mod] of savedCache) require.cache[key] = mod;
        if (prevTraceDir === undefined) delete process.env.BRIDGE_TRACE_DIR;
        else process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        if (prevTraceMode === undefined) delete process.env.BRIDGE_TRACE_MODE;
        else process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );
});
