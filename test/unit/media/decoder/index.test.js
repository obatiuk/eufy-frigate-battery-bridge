// Verify: Media decoder public facade, export parity, buffer reuse, tracing integration,
// and bounded stopDecoder Promise semantics in src/media/decoder/index.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the media decoder public facade, export parity, buffer reuse, tracing integration, and bounded
 * stopDecoder Promise semantics (src/media/decoder/index.js).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {execFileSync} = require('node:child_process');
const {EventEmitter} = require('node:events');
const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {AUDIO, W, H, FRAME, resolveCameraConfig} = require('../../../../src/infra/config');
const {TRACE_ENABLED, TRACE_EVENTS, TRACE_FLAGS, hashYuvFrame64} = require('../../../../src/infra/trace');
const {Camera} = require('../../../../src/domain/camera');
const {FramePipeline} = require('../../../../src/domain/camera/frame-pipeline');
const {StatusCard} = require('../../../../src/domain/status-card');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {extractBlurredRegion} = require('../../../../src/overlay/yuv-canvas');
const p2pDecoder = require('../../../../src/media/decoder/p2p-decoder');
const decoderFacade = require('../../../../src/media/decoder');
const {
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  buildRtspDecoderArgs,
  configureDecoderHooks,
  setDecoderStopHandler,
  setRtspDropHandler,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  createProgressParserState,
  consumeDecoderProgressChunk,
  handleDecodedP2pFrame,
  handleDecodedRtspFrame,
  onVideo,
  startRtspDecoder,
  stopDecoder,
} = require('../../../../src/media/decoder');
const {pushFrameToEncoder, buildEncoderArgs, selectEncoderFrame} = require('../../../../src/media/encoder');
const {FfmpegArgsBuilder} = require('../../../../src/infra/ffmpeg-args');

const EXPECTED_DECODER_EXPORTS = [
  'configureDecoderHooks',
  'setDecoderStopHandler',
  'setRtspDropHandler',
  'buildScaleFilter',
  'buildP2pDecoderArgs',
  'buildP2pAudioDecoderArgs',
  'buildRtspDecoderArgs',
  'findNalHeaderOffset',
  'scanAnnexBNalMask',
  'isKeyPacket',
  'createProgressParserState',
  'consumeDecoderProgressChunk',
  'attachDecoderStreams',
  'handleDecodedP2pFrame',
  'handleDecodedRtspFrame',
  'handleP2pDecoderExit',
  'appendAudioPcmChunk',
  'startRtspDecoder',
  'flushDecoderInput',
  'stopDecoder',
  'onVideo',
  'onAudio',
];

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  setDecoderStopHandler(null);
  setRtspDropHandler(null);
});

describe('FFmpeg Decoder Facade (src/media/decoder/index.js)', () => {
  it('preserves the exact public module.exports surface', () => {
    // Verify: src/media/decoder/index.js exports the exact same 22 API keys as pre-split src/media/decoder.js.
    assert.deepEqual(Object.keys(decoderFacade).sort(), [...EXPECTED_DECODER_EXPORTS].sort());
    const facadeRecord = /** @type {Record<string, unknown>} */ (decoderFacade);
    for (const key of EXPECTED_DECODER_EXPORTS) {
      assert.equal(typeof facadeRecord[key], 'function', 'Export ' + key + ' must be a function');
    }
    assert.equal(findNalHeaderOffset, p2pDecoder.findNalHeaderOffset);
    assert.equal(scanAnnexBNalMask, p2pDecoder.scanAnnexBNalMask);
    assert.equal(isKeyPacket, p2pDecoder.isKeyPacket);
  });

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
        2000
      );
      handleDecodedP2pFrame(cam, rawScratch, 2100); // Frame 0
      const frame0Ref = selectEncoderFrame(cam, 2100).frame;
      assert.ok(frame0Ref);
      cam.getFrames().writeVideoFrame(frame0Ref, frame0Ref, 2100);
      handleDecodedP2pFrame(cam, rawScratch, 2110); // Frame 1 (queued in downloadFrames)
      const queuedBuf = cam.getBackfill().getPlayback().getBufferedFrames()[0];
      const consumedBuf = cam.consumeNextDownloadFrame(2200, 62, '12:01');
      assert.ok(consumedBuf === queuedBuf, 'consumeNextDownloadFrame must advance to queued Frame 1');
      handleDecodedP2pFrame(cam, rawScratch, 2210); // Frame 2 (Consumed Frame 0 is now recycled into pool)
      assert.equal(
        cam.getBackfill().getPlayback().getBufferedFrames()[0],
        frame0Ref,
        'Recycled Frame 0 buffer must be reused from downloadFramePool on next decode'
      );
      cam.endSession(3000);

      // 6. Preserve Whole Object: startRtspDecoder accepts only (cam) and queries cam.getRtspUrl() internally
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
        4000
      );
      const earlyAacPkt = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x3f, 0xfc]);
      assert.equal(
        cam.getSession().getDecoder().enqueueOrWriteAudioPacket(earlyAacPkt, true),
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
      cam
        .getSession()
        .getDecoder()
        .attach({
          stdin: mockStdin,
          stdout: {pause() {}, resume() {}},
          audioStdin: mockAudioPipe,
        });
      cam.getSession().getDecoder().drainPendingInput(true);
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
    cam.getSession().getHold().setMotionUntil(60000);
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
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
          /** @type {typeof import('../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          try {
            isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
              require('../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
              require('../../../../src/domain/camera')
            );
            const isolatedDecoder = /** @type {typeof import('../../../../src/media/decoder')} */ (
              require('../../../../src/media/decoder')
            );
            assert.equal(isolatedTrace.TRACE_ENABLED, true);

            const enabledP2pArgs = isolatedDecoder.buildP2pDecoderArgs('h264', 'scale=1280:720');
            const enabledRtspArgs = isolatedDecoder.buildRtspDecoderArgs(
              'rtsp://192.0.2.10:554/live0',
              'scale=1280:720'
            );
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

            // Spawn real FFmpeg RTSP pull decoder (video-only SDP -> falls back to audioEnabled: false, emits pipe:5)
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
            const mockRtspDec = {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              stdio: [null, null, null, null, new EventEmitter(), new EventEmitter()],
            };
            cam.beginSession('rtsp', t0 + 6000, false);
            const rtspSessionId = cam.getSession().getId();
            cam
              .getSession()
              .getDecoder()
              .attach(mockRtspDec, t0 + 6000);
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

            // Verify RTSP pipe:5 {n} {pts} rebases basePts (0ms on frame 0), emits >=500ms, flushes on close (900ms)
            assert.equal(
              rtspProgressRecs.length,
              3,
              'Expected RTSP pipe:5 DEC_PROGRESS on frame 0, >=500ms, and close, got ' +
                JSON.stringify(rtspProgressRecs)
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
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'returns a bounded Promise from stopDecoder covering idle, RTSP exit/close, P2P pair exit, ' +
      'SIGKILL grace, and in-flight re-calls',
    async () => {
      // Verify: stopDecoder() returns a Promise resolving immediately when detached/exited, waiting for both P2P
      // video and audio children (or RTSP child) to exit/close, escalating to SIGKILL at 2s + 200ms reap grace, and
      // returning the pending stop Promise when invoked again while teardown is still draining.
      mock.timers.enable({apis: ['setTimeout']});
      const idleCam = new Camera({serial: 'SN0000000850', name: 'stop_dec_idle', mode: 'p2p'});
      const idleStop = stopDecoder(idleCam);
      assert.equal(idleStop instanceof Promise, true);
      await idleStop;

      /** @param {number} pid */
      const makeChild = (pid) => {
        /** @type {Array<NodeJS.Signals|number|undefined>} */
        const signals = [];
        return Object.assign(new EventEmitter(), {
          pid,
          /** @type {number|null} */
          exitCode: null,
          /** @type {string|null} */
          signalCode: null,
          signals,
          stdin: Object.assign(new EventEmitter(), {
            writable: true,
            ended: false,
            write() {
              return true;
            },
            end() {
              this.ended = true;
            },
          }),
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdio: [null, new EventEmitter(), new EventEmitter()],
          /** @param {NodeJS.Signals|number} [sig] */
          kill(sig) {
            signals.push(sig);
            return true;
          },
        });
      };

      // 1. RTSP decoder: resolves on exit and re-calling stopDecoder while draining returns the pending Promise.
      const rtspChild = makeChild(8501);
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => rtspChild)),
      });
      const rtspCam = new Camera({serial: 'SN0000000851', name: 'stop_dec_rtsp', mode: 'rtsp'});
      rtspCam.beginRtspWakeSession(Date.now());
      startRtspDecoder(rtspCam, {audioEnabled: false});
      let rtspResolved = false;
      const rtspStop = stopDecoder(rtspCam);
      const rtspStopAgain = stopDecoder(rtspCam);
      assert.equal(rtspStopAgain instanceof Promise, true);
      void rtspStopAgain.then(() => {
        rtspResolved = true;
      });
      assert.deepEqual(rtspChild.signals, ['SIGTERM']);
      await Promise.resolve();
      assert.equal(rtspResolved, false);
      rtspChild.exitCode = 0;
      rtspChild.emit('exit', 0, null);
      await rtspStop;
      await rtspStopAgain;
      assert.equal(rtspResolved, true);
      mock.timers.tick(2500);
      assert.deepEqual(rtspChild.signals, ['SIGTERM']);

      // 2. P2P video + audio decoder pair: stays pending until BOTH children exit.
      /** @type {Array<ReturnType<typeof makeChild>>} */
      const pairChildren = [];
      let nextPid = 8510;
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            () => {
              const child = makeChild(nextPid++);
              pairChildren.push(child);
              return child;
            }
          )
        ),
      });
      const p2pCam = new Camera({serial: 'SN0000000852', name: 'stop_dec_pair', mode: 'p2p'});
      p2pCam.beginSession('p2p', Date.now(), true);
      const h264Keyframe = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65]);
      onVideo(p2pCam, {buffer: h264Keyframe, metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720}});
      assert.equal(pairChildren.length, AUDIO ? 2 : 1);

      let pairResolved = false;
      const pairStop = stopDecoder(p2pCam);
      void pairStop.then(() => {
        pairResolved = true;
      });
      pairChildren[0].exitCode = 0;
      pairChildren[0].emit('exit', 0, null);
      await Promise.resolve();
      if (AUDIO) {
        assert.equal(pairResolved, false, 'Must wait for standalone AAC audio child exit as well');
        pairChildren[1].emit('close', 0, null);
      }
      await pairStop;
      assert.equal(pairResolved, true);
      mock.timers.tick(2500);
      for (const child of pairChildren) {
        assert.deepEqual(child.signals, ['SIGTERM']);
      }

      // 3. Wedged RTSP decoder escalates to SIGKILL at 2000ms and resolves after 200ms reap grace.
      const stuckRtsp = makeChild(8520);
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => stuckRtsp)),
      });
      const stuckCam = new Camera({serial: 'SN0000000853', name: 'stop_dec_stuck', mode: 'rtsp'});
      stuckCam.beginRtspWakeSession(Date.now());
      startRtspDecoder(stuckCam, {audioEnabled: false});
      let stuckResolved = false;
      const stuckStop = stopDecoder(stuckCam);
      void stuckStop.then(() => {
        stuckResolved = true;
      });
      mock.timers.tick(2000);
      assert.deepEqual(stuckRtsp.signals, ['SIGTERM', 'SIGKILL']);
      mock.timers.tick(199);
      await Promise.resolve();
      assert.equal(stuckResolved, false);
      mock.timers.tick(1);
      await stuckStop;
      assert.equal(stuckResolved, true);
    }
  );

  it('re-exports decoder progress parser helpers directly from src/infra/trace/codecs.js', () => {
    // Verify: decoder.js preserves export identity with shared codecs in src/infra/trace/codecs.js.
    const traceCodecs = require('../../../../src/infra/trace/codecs');
    assert.equal(createProgressParserState, traceCodecs.createProgressParserState);
    assert.equal(consumeDecoderProgressChunk, traceCodecs.consumeDecoderProgressChunk);
  });
});
