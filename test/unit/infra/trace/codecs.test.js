// Verify: Encoder .ebtr trace codecs round-trip records, classify scenes, and filter stderr without media imports.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for encoder binary .ebtr trace record codecs and tracers (src/infra/trace/codecs.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {FRAME, W, H} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {TRACE_FLAGS, SCENE_TAGS} = require('../../../../src/infra/trace');
const {
  encodeEncStdinWriteRecord,
  unpackEncStdinWriteRecord,
  encodeEncProgressRecord,
  unpackEncProgressRecord,
  resolveEncoderSceneTag,
  attachEncoderProgressTracer,
  attachEncoderStderrTracer,
  emitTickerJitterTrace,
  emitEncFrameSkipTrace,
  emitEncStdinWriteTrace,
  emitEncStdinDrainTrace,
  emitAudioTickOutTrace,
  emitEncoderSpawnTrace,
  emitEncoderExitTrace,
  DEC_TRACE_MODE_P2P,
  DEC_TRACE_MODE_DOWNLOAD,
  DEC_TRACE_MODE_RTSP,
  packDimensions,
  encodeDecProgressRecord,
  unpackDecProgressRecord,
  encodeP2pVideoPktRecord,
  unpackP2pVideoPktRecord,
  createProgressParserState,
  consumeDecoderProgressChunk,
  WS_MSG_TRACE_KINDS,
  WS_RPC_COMMANDS,
  encodeWsMsgInRecord,
  unpackWsMsgInRecord,
  encodeWsRpcRecord,
  unpackWsRpcRecord,
  encodeGo2rtcStreamObsRecord,
  unpackGo2rtcStreamObsRecord,
} = require('../../../../src/infra/trace/codecs');

describe('Encoder Binary .ebtr Trace Codecs (src/infra/trace/codecs.js)', () => {
  it('round-trips ENC_STDIN_WRITE encode and unpack across signed hashes, flags, and 16-bit clamping', () => {
    // Verify: encodeEncStdinWriteRecord packs into Int32Array(7) and unpackEncStdinWriteRecord restores all fields.
    const vec = new Int32Array(7);
    const out = encodeEncStdinWriteRecord(
      {
        camId: 3,
        sessionId: 0x80000042,
        frameHash32: -123456789,
        interWriteDeltaUs: 66667,
        sceneTag: SCENE_TAGS.LIVE_CARD,
        meanY: 142,
        overlayRenderUs: 70000,
        writeCallUs: -5,
        backpressured: true,
        keyframe: true,
      },
      vec
    );

    assert.equal(out, vec, 'Must mutate and return the caller-owned Int32Array');
    assert.equal(vec[0], 3);
    assert.equal(vec[1], TRACE_FLAGS.OK | TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.KEYFRAME);

    const unpacked = unpackEncStdinWriteRecord({
      flags: vec[1],
      corrId: vec[2],
      v0: vec[3],
      v1: vec[4],
      v2: vec[5],
      v3: vec[6],
    });
    assert.deepEqual(unpacked, {
      sessionId: 0x80000042,
      frameHash32: -123456789,
      interWriteDeltaUs: 66667,
      sceneTag: SCENE_TAGS.LIVE_CARD,
      meanY: 142,
      overlayRenderUs: 65535,
      writeCallUs: 0,
      backpressured: true,
    });

    encodeEncStdinWriteRecord(
      {
        camId: 1,
        sessionId: 7,
        frameHash32: 42,
        interWriteDeltaUs: 200000,
        sceneTag: SCENE_TAGS.CARD_ASLEEP,
        meanY: 16,
        overlayRenderUs: 120,
        writeCallUs: 450,
        backpressured: false,
        keyframe: false,
      },
      vec
    );
    assert.equal(vec[1], TRACE_FLAGS.OK);
    assert.deepEqual(
      unpackEncStdinWriteRecord({
        flags: vec[1],
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        sessionId: 7,
        frameHash32: 42,
        interWriteDeltaUs: 200000,
        sceneTag: SCENE_TAGS.CARD_ASLEEP,
        meanY: 16,
        overlayRenderUs: 120,
        writeCallUs: 450,
        backpressured: false,
      }
    );
  });

  it('round-trips ENC_PROGRESS encode and unpack and sets DROPPED when dropFrames > 0', () => {
    // Verify: encodeEncProgressRecord sets OK vs DROPPED flag and round-trips through unpackEncProgressRecord.
    const vec = new Int32Array(7);
    encodeEncProgressRecord(
      2,
      {
        frame: 42,
        outTimeMs: 2800,
        totalSizeKB: 128,
        qTenths: -15,
        dropFrames: 1,
        dupDropPacked: ((3 << 16) | 1) >>> 0,
      },
      vec
    );
    assert.equal(vec[0], 2);
    assert.equal(vec[1], TRACE_FLAGS.DROPPED);
    assert.deepEqual(
      unpackEncProgressRecord({
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        frame: 42,
        outTimeMs: 2800,
        totalSizeKB: 128,
        qTenths: -15,
        dupDropPacked: ((3 << 16) | 1) >>> 0,
        dupFrames: 3,
        dropFrames: 1,
      }
    );

    encodeEncProgressRecord(
      0,
      {
        frame: 90,
        outTimeMs: 6000,
        totalSizeKB: 256,
        qTenths: 215,
        dropFrames: 0,
        dupDropPacked: ((65535 << 16) | 0) >>> 0,
      },
      vec
    );
    assert.equal(vec[1], TRACE_FLAGS.OK);
    assert.deepEqual(
      unpackEncProgressRecord({
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        frame: 90,
        outTimeMs: 6000,
        totalSizeKB: 256,
        qTenths: 215,
        dupDropPacked: ((65535 << 16) | 0) >>> 0,
        dupFrames: 65535,
        dropFrames: 0,
      }
    );
  });

  it('classifies encoder scene tags accurately and stays safe as a no-op when trace is disabled', () => {
    // Verify: resolveEncoderSceneTag distinguishes UNKNOWN, CARD_*, RAW_LIVE, LIVE_CARD, and SNAPSHOT_FALLBACK.
    const snap = Buffer.alloc(FRAME, 0x30);
    const cam = new Camera(
      {serial: 'SN0000000701', name: 'codec_scene_cam', mode: 'p2p'},
      {frame: snap, lastSeen: '12:00'},
      renderCameraCards
    );
    const t0 = 50_000;
    const maxAgeMs = 2000;

    assert.equal(
      resolveEncoderSceneTag(cam, {frame: null, outFrame: null, isLive: false, now: t0, freshFrameMaxAgeMs: maxAgeMs}),
      SCENE_TAGS.UNKNOWN
    );
    assert.equal(
      resolveEncoderSceneTag(cam, {
        frame: cam.getCard().getAsleepBuffer(),
        outFrame: cam.getCard().getAsleepBuffer(),
        isLive: false,
        now: t0,
        freshFrameMaxAgeMs: maxAgeMs,
      }),
      SCENE_TAGS.CARD_ASLEEP
    );
    assert.equal(
      resolveEncoderSceneTag(cam, {
        frame: Buffer.alloc(FRAME, 0x01),
        outFrame: Buffer.alloc(FRAME, 0x01),
        isLive: false,
        now: t0,
        freshFrameMaxAgeMs: maxAgeMs,
      }),
      SCENE_TAGS.UNKNOWN
    );
    assert.equal(
      resolveEncoderSceneTag(cam, {
        frame: snap,
        outFrame: snap,
        isLive: true,
        now: t0,
        freshFrameMaxAgeMs: maxAgeMs,
      }),
      SCENE_TAGS.SNAPSHOT_FALLBACK
    );

    cam.beginSession('p2p', t0, false);
    cam.markP2pVideoPacketReceived(t0);
    const liveFrame = Buffer.alloc(FRAME, 0x44);
    const cardFrame = Buffer.alloc(FRAME, 0x45);
    cam.recordDecodedFrame(liveFrame, liveFrame, {now: t0, lastSeenHm: '12:00'});
    assert.equal(
      resolveEncoderSceneTag(cam, {
        frame: liveFrame,
        outFrame: liveFrame,
        isLive: true,
        now: t0 + 100,
        freshFrameMaxAgeMs: maxAgeMs,
      }),
      SCENE_TAGS.RAW_LIVE
    );
    assert.equal(
      resolveEncoderSceneTag(cam, {
        frame: liveFrame,
        outFrame: cardFrame,
        isLive: true,
        now: t0 + 100,
        freshFrameMaxAgeMs: maxAgeMs,
      }),
      SCENE_TAGS.LIVE_CARD
    );

    // Calling emitters while TRACE_ENABLED === false must safely no-op without throwing.
    const retryState = {spawnMonoMs: 0, lastWriteMonoMs: 0, backpressureSinceMonoMs: 0, failures: 0};
    attachEncoderProgressTracer(cam, new EventEmitter());
    attachEncoderStderrTracer(cam, /** @type {any} */ ({stderr: new EventEmitter()}), '');
    emitTickerJitterTrace(1, 100, {camId: 0, corrId: 0, expectedMonoMs: 90, intervalUs: 66667, auxCount: 1});
    emitEncFrameSkipTrace(cam, {reason: 3, flags: 0, monoMs: 100});
    emitEncStdinWriteTrace(cam, retryState, {
      frame: liveFrame,
      outFrame: liveFrame,
      isLive: true,
      inBurst: false,
      isFirstWrite: true,
      now: t0,
      overlayRenderUs: 0,
      writeStartMonoMs: 100,
      writeEndMonoMs: 101,
      lumaBytes: W * H,
      freshFrameMaxAgeMs: maxAgeMs,
    });
    emitEncStdinDrainTrace(cam, retryState, 120);
    emitAudioTickOutTrace(cam, {
      monoMs: 120,
      written: true,
      usedSilence: true,
      audioMediaMs: 64,
      wallElapsedMs: 64,
      driftMs: 0,
      queuedAudioBytes: 0,
    });
    emitEncoderSpawnTrace(cam, {monoMs: 100, pid: 123, hwMode: '', allowOfflineSeed: false});
    emitEncoderExitTrace(cam, retryState, {code: 0, spawnErr: null, isShuttingDown: false});
  });

  it('emits packed .ebtr records and filtered stderr strings when TRACE_ENABLED is true', async (t) => {
    // Verify: isolated TRACE_ENABLED session records ENC_SPAWN, ENC_PROGRESS, ENC_STDERR, ENC_STDIN_WRITE,
    // ENC_STDIN_DRAIN, AUDIO_TICK_OUT, ENC_FRAME_SKIP, and ENC_EXIT through src/infra/trace/codecs.js.
    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'trace-codecs-unit-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        try {
          isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
            require('../../../../src/infra/trace')
          );
          const isolatedCodecs = /** @type {typeof import('../../../../src/infra/trace/codecs')} */ (
            require('../../../../src/infra/trace/codecs')
          );
          const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
            require('../../../../src/domain/camera')
          );
          const {renderCameraCards: isolatedRenderCards} =
            /** @type {typeof import('../../../../src/overlay/card-renderer')} */ (
              require('../../../../src/overlay/card-renderer')
            );

          let monoMs = 10_000;
          t.mock.method(performance, 'now', () => monoMs);

          const cam = new IsolatedCamera(
            {serial: 'SN0000000702', name: 'codec_emit_cam', mode: 'p2p'},
            {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '12:00'},
            isolatedRenderCards
          );
          cam.getFrames().setTraceCamId(2);
          await isolatedTrace.initTraceSession([cam], {
            traceDir,
            mode: 'full',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          const retryState = {spawnMonoMs: monoMs, lastWriteMonoMs: 0, backpressureSinceMonoMs: 0, failures: 1};
          const progressStream = new EventEmitter();
          const stderrStream = new EventEmitter();
          isolatedCodecs.attachEncoderProgressTracer(cam, progressStream);
          isolatedCodecs.attachEncoderStderrTracer(cam, /** @type {any} */ ({stderr: stderrStream}), 'vaapi');
          isolatedCodecs.emitEncoderSpawnTrace(cam, {monoMs, pid: 777, hwMode: 'vaapi', allowOfflineSeed: false});

          const frame = cam.getCard().getAsleepBuffer();
          monoMs += 10;
          isolatedCodecs.emitEncStdinWriteTrace(cam, retryState, {
            frame,
            outFrame: frame,
            isLive: false,
            inBurst: true,
            isFirstWrite: true,
            now: 10_010,
            overlayRenderUs: 12,
            writeStartMonoMs: monoMs,
            writeEndMonoMs: monoMs + 2,
            lumaBytes: W * H,
            freshFrameMaxAgeMs: 2000,
          });

          progressStream.emit(
            'data',
            Buffer.from(
              'frame=5\nout_time_us=333000\ntotal_size=8192\nq=22.4\ndup_frames=1\ndrop_frames=2\nprogress=end\n'
            )
          );
          stderrStream.emit(
            'data',
            Buffer.from(
              'Conversion failed!\n' + '[h264_vaapi @ 0x1] VBV buffer underflow\n' + '[rtsp @ 0x2] partial tail',
              'utf8'
            )
          );
          stderrStream.emit('close');

          monoMs += 60;
          retryState.backpressureSinceMonoMs = monoMs - 60;
          isolatedCodecs.emitEncStdinDrainTrace(cam, retryState, monoMs);
          isolatedCodecs.emitAudioTickOutTrace(cam, {
            monoMs,
            written: true,
            usedSilence: false,
            audioMediaMs: 128,
            wallElapsedMs: 70,
            driftMs: 58,
            queuedAudioBytes: 512,
          });
          isolatedCodecs.emitEncFrameSkipTrace(cam, {reason: 3, flags: isolatedTrace.TRACE_FLAGS.NONE, monoMs});
          isolatedCodecs.emitEncoderExitTrace(cam, retryState, {code: 1, spawnErr: null, isShuttingDown: false});

          await isolatedTrace.closeTraceSession();
          const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;
          isolatedTrace = null;

          const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
          const headerLen = ebtrBuf.readUInt32LE(8);
          const records = [];
          for (let off = 12 + headerLen; off + 32 <= ebtrBuf.length; off += 32) {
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

          const spawnRec = records.find((r) => r.eventId === TRACE_EVENTS.ENC_SPAWN);
          assert.ok(spawnRec);
          assert.equal(spawnRec.v0, 777);
          assert.equal(spawnRec.v1, 1);

          const progRec = records.find((r) => r.eventId === TRACE_EVENTS.ENC_PROGRESS);
          assert.ok(progRec);
          assert.deepEqual(isolatedCodecs.unpackEncProgressRecord(progRec), {
            frame: 5,
            outTimeMs: 333,
            totalSizeKB: 8,
            qTenths: 224,
            dupDropPacked: ((1 << 16) | 2) >>> 0,
            dupFrames: 1,
            dropFrames: 2,
          });

          const drainRec = records.find((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN);
          assert.ok(drainRec);
          assert.equal(drainRec.v0, 60_000);
          assert.ok((drainRec.flags & TRACE_FLAGS.ANOMALY) !== 0);

          const audioRec = records.find((r) => r.eventId === TRACE_EVENTS.AUDIO_TICK_OUT);
          assert.ok(audioRec);
          assert.equal(audioRec.v2, 58);
          assert.equal(audioRec.v3, 512);

          const stderrRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDERR);
          assert.equal(stderrRecs.length, 2, 'Expected VBV anomaly line plus flushed close tail without boilerplate');
          assert.ok((stderrRecs[0].flags & TRACE_FLAGS.ANOMALY) !== 0);
          assert.equal((stderrRecs[1].flags & TRACE_FLAGS.ANOMALY) === 0, true);

          const exitRec = records.find((r) => r.eventId === TRACE_EVENTS.ENC_EXIT);
          assert.ok(exitRec);
          assert.equal(exitRec.v0, 1);
          assert.equal(exitRec.v2, 1);
          assert.ok((exitRec.flags & TRACE_FLAGS.ANOMALY) !== 0);
        } finally {
          if (isolatedTrace) {
            await isolatedTrace.closeTraceSession();
          }
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });

  it('round-trips decoder DEC_PROGRESS and P2P_VIDEO_PKT binary records and preserves out_time_us on N/A', () => {
    // Verify: decoder trace encoders/unpackers preserve flags, dimensions, and prior out_time_us/dropFrames on N/A.
    assert.equal(DEC_TRACE_MODE_P2P, 1);
    assert.equal(DEC_TRACE_MODE_DOWNLOAD, 2);
    assert.equal(DEC_TRACE_MODE_RTSP, 3);
    assert.equal(packDimensions(1920, 1080), (1920 << 16) | 1080 | 0);

    const vec = new Int32Array(7);
    encodeDecProgressRecord(
      {
        camId: 4,
        sessionId: 0x80000009,
        mode: DEC_TRACE_MODE_DOWNLOAD,
        frame: 45,
        outTimeMs: 3000,
        dropFrames: 2,
      },
      vec
    );
    assert.equal(vec[0], 4);
    assert.equal(vec[1], TRACE_FLAGS.DROPPED);
    assert.deepEqual(
      unpackDecProgressRecord({
        flags: vec[1],
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        sessionId: 0x80000009,
        frame: 45,
        outTimeMs: 3000,
        dropFrames: 2,
        mode: DEC_TRACE_MODE_DOWNLOAD,
        dropped: true,
      }
    );

    encodeDecProgressRecord(
      {camId: 1, sessionId: 5, mode: DEC_TRACE_MODE_RTSP, frame: 10, outTimeMs: 667, dropFrames: 0},
      vec
    );
    assert.equal(vec[1], TRACE_FLAGS.OK);
    assert.deepEqual(
      unpackDecProgressRecord({
        flags: vec[1],
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        sessionId: 5,
        frame: 10,
        outTimeMs: 667,
        dropFrames: 0,
        mode: DEC_TRACE_MODE_RTSP,
        dropped: false,
      }
    );

    encodeP2pVideoPktRecord(
      {
        camId: 2,
        sessionId: 12,
        byteLength: 40960,
        nalMask: 15,
        sourceFps: 14.6,
        width: 2560,
        height: 1440,
        isKey: true,
        dropped: true,
      },
      vec
    );
    assert.equal(vec[0], 2);
    assert.equal(vec[1], TRACE_FLAGS.DROPPED | TRACE_FLAGS.KEYFRAME);
    assert.deepEqual(
      unpackP2pVideoPktRecord({
        flags: vec[1],
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        sessionId: 12,
        byteLength: 40960,
        nalMask: 15,
        sourceFps: 15,
        width: 2560,
        height: 1440,
        keyframe: true,
        dropped: true,
      }
    );

    const state = createProgressParserState();
    /** @type {Array<{frame: number, outTimeMs: number, dropFrames: number}>} */
    const samples = [];
    const payload = Buffer.from(
      'frame=12\r\nout_time_us=800400\r\ndrop_frames=2\r\nprogress=continue\r\n' +
        'frame=13\nout_time_us=N/A\ndrop_frames=N/A\nprogress=continue\n' +
        'frame=14\nout_time_us=-5000\nprogress=end\n',
      'utf8'
    );
    const count = consumeDecoderProgressChunk(payload, state, (frame, outTimeMs, dropFrames) => {
      samples.push({frame, outTimeMs, dropFrames});
    });
    assert.equal(count, 3);
    assert.deepEqual(samples, [
      {frame: 12, outTimeMs: 800, dropFrames: 2},
      {frame: 13, outTimeMs: 800, dropFrames: 2},
      {frame: 14, outTimeMs: 800, dropFrames: 2},
    ]);
  });

  it('round-trips WS_MSG_IN, WS_RPC, and GO2RTC_STREAM_OBS binary trace records', () => {
    // Verify: WS and go2rtc trace encoders/unpackers match the exact .ebtr binary layouts and frozen enums.
    assert.equal(Object.isFrozen(WS_MSG_TRACE_KINDS), true);
    assert.equal(Object.isFrozen(WS_RPC_COMMANDS), true);

    const vec = new Int32Array(7);
    encodeWsMsgInRecord(
      {
        camId: 3,
        corrId: 9,
        rawBytes: 225280,
        parseUs: 16500,
        kindCode: WS_MSG_TRACE_KINDS.VIDEO_DATA,
        ok: true,
        slowParse: true,
      },
      vec
    );
    assert.equal(vec[0], 3);
    assert.equal(vec[1], TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY);
    assert.equal(vec[2], 9);
    assert.deepEqual(unpackWsMsgInRecord({flags: vec[1], v0: vec[3], v1: vec[4], v2: vec[5]}), {
      rawBytes: 225280,
      parseUs: 16500,
      kindCode: WS_MSG_TRACE_KINDS.VIDEO_DATA,
      slowParse: true,
    });

    encodeWsMsgInRecord(
      {
        camId: 255,
        corrId: 0,
        rawBytes: 42,
        parseUs: 250,
        kindCode: WS_MSG_TRACE_KINDS.OTHER,
        ok: false,
        slowParse: false,
      },
      vec
    );
    assert.equal(vec[1], TRACE_FLAGS.NONE);
    assert.deepEqual(unpackWsMsgInRecord({flags: vec[1], v0: vec[3], v1: vec[4], v2: vec[5]}), {
      rawBytes: 42,
      parseUs: 250,
      kindCode: WS_MSG_TRACE_KINDS.OTHER,
      slowParse: false,
    });

    encodeWsRpcRecord(
      {
        camId: 1,
        corrId: 0x80000015,
        cmdCode: WS_RPC_COMMANDS.GET_PROPERTIES,
        rttUs: 4200,
        ok: false,
        timedOut: true,
        inFlightCount: 3,
      },
      vec
    );
    assert.equal(vec[0], 1);
    assert.equal(vec[1], TRACE_FLAGS.ANOMALY);
    assert.deepEqual(unpackWsRpcRecord({corrId: vec[2], v0: vec[3], v1: vec[4], v2: vec[5], v3: vec[6]}), {
      cmdCode: WS_RPC_COMMANDS.GET_PROPERTIES,
      rttUs: 4200,
      success: 0,
      inFlightRpcCount: 3,
      rpcSeq: 0x80000015,
    });

    encodeGo2rtcStreamObsRecord(
      {
        camId: 2,
        frigateIdHash: 0xdeadbeef,
        producerRecvKB: 128,
        producerCount: 70000,
        frigateConsumerCount: 2,
        humanConsumerCount: 3,
        consumerStrId: 17,
        frigateIdReset: true,
      },
      vec
    );
    assert.equal(vec[0], 2);
    assert.equal(vec[1], TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY);
    assert.deepEqual(
      unpackGo2rtcStreamObsRecord({
        flags: vec[1],
        corrId: vec[2],
        v0: vec[3],
        v1: vec[4],
        v2: vec[5],
        v3: vec[6],
      }),
      {
        producerCount: 65535,
        producerRecvKB: 128,
        frigateConsumerCount: 2,
        frigateConsumerIdHash: 0xdeadbeef,
        humanConsumerCount: 3,
        consumerStrId: 17,
        frigateIdReset: true,
      }
    );
  });

  it('emits decoder, WS, and go2rtc .ebtr records through src/infra/trace/codecs.js when TRACE_ENABLED', async (t) => {
    // Verify: isolated TRACE_ENABLED session records DEC_SPAWN, DEC_PROGRESS, DEC_FRAME_OUT, DEC_STDERR, DEC_EXIT,
    // P2P_VIDEO_PKT, P2P_AUDIO_PKT, WS_MSG_IN, WS_RPC, and GO2RTC_STREAM_OBS without importing media/services.
    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'trace-codecs-ext-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        try {
          isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
            require('../../../../src/infra/trace')
          );
          const isolatedCodecs = /** @type {typeof import('../../../../src/infra/trace/codecs')} */ (
            require('../../../../src/infra/trace/codecs')
          );
          const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
            require('../../../../src/domain/camera')
          );
          const {renderCameraCards: isolatedRenderCards} =
            /** @type {typeof import('../../../../src/overlay/card-renderer')} */ (
              require('../../../../src/overlay/card-renderer')
            );

          let monoMs = 20_000;
          t.mock.method(performance, 'now', () => monoMs);

          const cam = new IsolatedCamera(
            {serial: 'SN0000000703', name: 'codec_ext_cam', mode: 'p2p'},
            {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '12:00'},
            isolatedRenderCards
          );
          cam.getFrames().setTraceCamId(3);
          cam.beginSession('p2p', 20_000, false);
          const bySerial = new Map([[cam.getSerial(), cam]]);

          await isolatedTrace.initTraceSession([cam], {
            traceDir,
            mode: 'full',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          const progressStream = new EventEmitter();
          const stderrStream = new EventEmitter();
          isolatedCodecs.attachDecoderProgressPipeTracer(cam, progressStream, {
            sessionId: cam.getSession().getId(),
            isRtsp: false,
            traceMode: isolatedCodecs.DEC_TRACE_MODE_P2P,
          });
          isolatedCodecs.attachDecoderStderrLineTracer(cam, /** @type {any} */ ({stderr: stderrStream}), {
            sessionId: cam.getSession().getId(),
            traceMode: isolatedCodecs.DEC_TRACE_MODE_P2P,
          });
          isolatedCodecs.emitDecSpawnTrace(cam, isolatedCodecs.DEC_TRACE_MODE_P2P, 4321);
          isolatedCodecs.emitP2pVideoPktTrace(cam, {
            sessionId: cam.getSession().getId(),
            byteLength: 1024,
            nalMask: 15,
            sourceFps: 15,
            width: 1280,
            height: 720,
            isKey: true,
            dropped: false,
          });
          isolatedCodecs.emitP2pAudioPktTrace(cam, cam.getSession().getId(), 256);
          progressStream.emit('data', Buffer.from('frame=3\nout_time_us=200000\ndrop_frames=1\nprogress=end\n'));
          stderrStream.emit('data', Buffer.from('Conversion failed!\n[hevc @ 0x1] PPS id out of range\n', 'utf8'));
          stderrStream.emit('close');
          isolatedCodecs.emitDecodedFrameTrace(cam, Buffer.alloc(FRAME, 0x33), {
            sessionId: cam.getSession().getId(),
            mode: isolatedCodecs.DEC_TRACE_MODE_P2P,
            lumaBytes: W * H,
          });
          isolatedCodecs.emitDecExitTrace(cam, cam.getSession().getId(), {
            mode: isolatedCodecs.DEC_TRACE_MODE_P2P,
            code: 0,
            uptimeMs: 500,
            frames: 3,
          });

          const rawWs = JSON.stringify({
            type: 'event',
            event: {event: 'livestream video data', serialNumber: cam.getSerial()},
          });
          isolatedCodecs.decodeAndTraceWsMessage(rawWs, {
            decodeFn: (raw) => JSON.parse(String(raw)),
            bySerial,
          });
          isolatedCodecs.emitWsRpcTrace({
            camId: 3,
            corrId: 7,
            cmdCode: isolatedCodecs.WS_RPC_COMMANDS.START_LIVESTREAM,
            rttUs: 1200,
            ok: true,
            timedOut: false,
            inFlightCount: 1,
            monoMs,
          });
          isolatedCodecs.emitGo2rtcStreamObsTrace(
            cam,
            {
              consumers: [
                {id: 'f1', user_agent: 'FFmpeg Frigate/0.15'},
                {id: 'v1', format_name: 'mse', user_agent: 'Mozilla/5.0 203.0.113.9:8080', remote_addr: '198.51.100.5'},
              ],
            },
            {producerCount: 1, totalRecvBytes: 65536}
          );

          await isolatedTrace.closeTraceSession();
          const {TRACE_EVENTS} = isolatedTrace;
          isolatedTrace = null;

          const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
          const headerLen = ebtrBuf.readUInt32LE(8);
          const records = [];
          for (let off = 12 + headerLen; off + 32 <= ebtrBuf.length; off += 32) {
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

          const decProg = records.find((r) => r.eventId === TRACE_EVENTS.DEC_PROGRESS);
          assert.ok(decProg);
          assert.deepEqual(isolatedCodecs.unpackDecProgressRecord(decProg), {
            sessionId: cam.getSession().getId(),
            frame: 3,
            outTimeMs: 200,
            dropFrames: 1,
            mode: isolatedCodecs.DEC_TRACE_MODE_P2P,
            dropped: true,
          });
          const vidPkt = records.find((r) => r.eventId === TRACE_EVENTS.P2P_VIDEO_PKT);
          assert.ok(vidPkt);
          assert.equal(isolatedCodecs.unpackP2pVideoPktRecord(vidPkt).byteLength, 1024);
          assert.equal(isolatedCodecs.unpackP2pVideoPktRecord(vidPkt).width, 1280);
          assert.equal(records.filter((r) => r.eventId === TRACE_EVENTS.DEC_STDERR).length, 1);
          assert.ok(records.find((r) => r.eventId === TRACE_EVENTS.DEC_SPAWN));
          assert.ok(records.find((r) => r.eventId === TRACE_EVENTS.DEC_FRAME_OUT));
          assert.ok(records.find((r) => r.eventId === TRACE_EVENTS.DEC_EXIT));
          assert.ok(records.find((r) => r.eventId === TRACE_EVENTS.P2P_AUDIO_PKT));

          const wsMsg = records.find((r) => r.eventId === TRACE_EVENTS.WS_MSG_IN);
          assert.ok(wsMsg);
          assert.equal(
            isolatedCodecs.unpackWsMsgInRecord(wsMsg).kindCode,
            isolatedCodecs.WS_MSG_TRACE_KINDS.VIDEO_DATA
          );

          const wsRpc = records.find((r) => r.eventId === TRACE_EVENTS.WS_RPC);
          assert.ok(wsRpc);
          assert.equal(
            isolatedCodecs.unpackWsRpcRecord(wsRpc).cmdCode,
            isolatedCodecs.WS_RPC_COMMANDS.START_LIVESTREAM
          );

          const obs = records.find((r) => r.eventId === TRACE_EVENTS.GO2RTC_STREAM_OBS);
          assert.ok(obs);
          assert.equal(isolatedCodecs.unpackGo2rtcStreamObsRecord(obs).producerRecvKB, 64);
          const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
          assert.equal(stringsText.includes('Mozilla/5.0'), true);
          assert.equal(stringsText.includes('203.0.113.9'), false);
          assert.equal(stringsText.includes('198.51.100.5'), false);
        } finally {
          if (isolatedTrace) {
            await isolatedTrace.closeTraceSession();
          }
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });
});
