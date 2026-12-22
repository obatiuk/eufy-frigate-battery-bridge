// Verify: Encoder public facade and end-to-end trace emission in src/media/encoder/index.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the encoder public facade and end-to-end trace emission (src/media/encoder/index.js).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {AUDIO, AUDIO_CHUNK, FRAME, H, W} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {
  buildEncoderArgs,
  configureEncoderHooks,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
  unpackEncStdinWriteRecord,
  unpackEncProgressRecord,
  stopMediaTickers,
} = require('../../../../src/media/encoder');

afterEach(() => {
  stopMediaTickers();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
});

describe('Encoder Facade (src/media/encoder/index.js)', () => {
  it('keeps default buildEncoderArgs unchanged when trace is disabled and parses -progress chunks in place', () => {
    // Verify: TRACE_ENABLED === false adds 0 CLI arguments to buildEncoderArgs, and consumeEncoderProgressChunk
    // parses fragmented FFmpeg -progress blocks (frame, out_time_us, total_size, qTenths, dup/drop) in place.
    const {TRACE_ENABLED} = require('../../../../src/infra/trace');
    assert.equal(TRACE_ENABLED, false);

    const cam = new Camera({serial: 'T8161T0000000401', name: 'enc_args_untouched', mode: 'rtsp'});
    const defaultArgs = buildEncoderArgs(cam, '');
    assert.equal(defaultArgs.includes('-progress'), false);
    assert.equal(defaultArgs.includes('-stats_period'), false);
    assert.equal(defaultArgs[defaultArgs.length - 1].endsWith('/enc_args_untouched'), true);

    assert.equal(typeof createEncoderProgressState, 'function');
    assert.equal(typeof consumeEncoderProgressChunk, 'function');

    const state = createEncoderProgressState();
    /**
     * @type {Array<{
     *   frame: number,
     *   outTimeMs: number,
     *   totalSizeKB: number,
     *   qTenths: number,
     *   dupDropPacked: number,
     * }>}
     */
    const blocks = [];
    const rawProgress = Buffer.from(
      'frame=  15\r\n' +
        'fps=15.00\r\n' +
        'stream_0_0_q=23.4\r\n' +
        'bitrate= 128.0kbits/s\r\n' +
        'total_size=65536\r\n' +
        'out_time_us=1000400\r\n' +
        'dup_frames=3\r\n' +
        'drop_frames=1\r\n' +
        'progress=continue\r\n' +
        'frame=30\n' +
        'stream_0_0_q=-1.0\n' +
        'total_size=N/A\n' +
        'out_time_us=N/A\n' +
        'dup_frames=0\n' +
        'drop_frames=0\n' +
        'progress=end\n',
      'ascii'
    );
    const onBlock = (/** @type {typeof state} */ snap) => {
      blocks.push({
        frame: snap.frame,
        outTimeMs: snap.outTimeMs,
        totalSizeKB: snap.totalSizeKB,
        qTenths: snap.qTenths,
        dupDropPacked: snap.dupDropPacked,
      });
    };

    const secondBlockOffset = rawProgress.indexOf('frame=30');
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(0, 29), state, onBlock), 0);
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(29, secondBlockOffset), state, onBlock), 1);
    assert.equal(consumeEncoderProgressChunk(rawProgress.subarray(secondBlockOffset), state, onBlock), 1);
    assert.deepEqual(blocks, [
      {
        frame: 15,
        outTimeMs: 1000,
        totalSizeKB: 64,
        qTenths: 234,
        dupDropPacked: ((3 << 16) | 1) >>> 0,
      },
      {
        frame: 30,
        outTimeMs: 0,
        totalSizeKB: 0,
        qTenths: -10,
        dupDropPacked: 0,
      },
    ]);
  });

  it(
    'emits ENC_STDIN_WRITE (interWriteDeltaUs/sceneTag/frameHash32), ENC_STDIN_DRAIN (blockedUs), ' +
      'AUDIO_TICK_OUT drift, ticker jitter, and ENC_STDERR when TRACE_ENABLED is true',
    async (t) => {
      // Verify: enabled trace records ENC_STDIN_WRITE interWriteDeltaUs/sceneTag/frameHash32/backpressured,
      // ENC_FRAME_SKIP, ENC_STDIN_DRAIN blockedUs, AUDIO_TICK_OUT audioMediaMs vs wallclock drift, and ENC_STDERR.
      const fs = require('node:fs');
      const path = require('node:path');
      const {EventEmitter} = require('node:events');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'enc-trace-unit-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
          /** @type {typeof import('../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {typeof import('../../../../src/media/encoder')|null} */
          let isolatedEncoder = null;
          try {
            isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
              require('../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
              require('../../../../src/domain/camera')
            );
            const {renderCameraCards: isolatedRenderCards} =
              /** @type {typeof import('../../../../src/overlay/card-renderer')} */ (
                require('../../../../src/overlay/card-renderer')
              );
            isolatedEncoder = /** @type {typeof import('../../../../src/media/encoder')} */ (
              require('../../../../src/media/encoder')
            );

            assert.equal(isolatedTrace.TRACE_ENABLED, true);
            const {TRACE_EVENTS, TRACE_FLAGS, SCENE_TAGS, hashYuvFrame64} = isolatedTrace;

            let fakeNowMs = 50_000;
            t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: fakeNowMs});
            t.mock.method(performance, 'now', () => fakeNowMs);
            const advanceClock = (/** @type {number} */ deltaMs) => {
              fakeNowMs += deltaMs;
              t.mock.timers.tick(deltaMs);
            };

            const cleanSnap = Buffer.alloc(FRAME, 0x32);
            const cam = new IsolatedCamera(
              {
                serial: 'T8161T0000000402',
                name: 'trace_enc_cam',
                mode: 'p2p',
                card_theme: 'glance',
                card_position: 'bottom-left',
                card_show_on_live: true,
              },
              {frame: cleanSnap, lastSeen: '12:00'},
              isolatedRenderCards
            );
            assert.equal(cam.getFrames().setTraceCamId(4), true);

            const enabledArgs = isolatedEncoder.buildEncoderArgs(cam, '');
            assert.deepEqual(enabledArgs.slice(-4), ['-stats_period', '0.5', '-progress', 'pipe:4']);

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'full',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            let backpressureNextWrite = false;
            /** @type {Uint8Array[]} */
            const writtenFrames = [];
            const fakeStdin = Object.assign(new EventEmitter(), {
              writable: true,
              writableNeedDrain: false,
              write(/** @type {Uint8Array} */ chunk) {
                writtenFrames.push(Buffer.from(chunk));
                if (backpressureNextWrite) {
                  this.writableNeedDrain = true;
                  backpressureNextWrite = false;
                }
                return !this.writableNeedDrain;
              },
            });
            const fakeAudio = Object.assign(new EventEmitter(), {
              writable: true,
              writableNeedDrain: false,
              write() {
                return true;
              },
            });
            const fakeStderr = new EventEmitter();
            const fakeProgress = new EventEmitter();
            /** @type {import('node:child_process').StdioOptions|undefined} */
            let capturedStdio;
            const fakeEnc = /** @type {import('node:child_process').ChildProcess} */ (
              /** @type {unknown} */ (
                Object.assign(new EventEmitter(), {
                  pid: 5100,
                  exitCode: null,
                  signalCode: null,
                  stdin: fakeStdin,
                  stderr: fakeStderr,
                  stdio: [fakeStdin, null, fakeStderr, fakeAudio, fakeProgress],
                  kill() {
                    return true;
                  },
                })
              )
            );
            isolatedEncoder.configureEncoderHooks({
              spawn: /** @type {typeof import('node:child_process').spawn} */ (
                /** @type {unknown} */ (
                  (
                    /** @type {string} */ _cmd,
                    /** @type {readonly string[]} */ _args,
                    /** @type {{ stdio?: import('node:child_process').StdioOptions }} */ opts
                  ) => {
                    capturedStdio = opts ? opts.stdio : undefined;
                    return fakeEnc;
                  }
                )
              ),
            });

            // 1. Spawn encoder -> writes initial CARD_ASLEEP frame (interWriteDeltaUs = 0)
            isolatedEncoder.startEncoder(cam);
            assert.equal(Array.isArray(capturedStdio) && capturedStdio[4] === 'pipe', true);

            // 2. Waiting for slot -> CARD_BUSY
            advanceClock(40);
            cam
              .getSession()
              .getHold()
              .setMotionUntil(Date.now() + 30_000);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            // 3. Begin P2P wake -> CARD_WAKING, then suppressLiveCard -> CARD_SUPPRESSED
            advanceClock(40);
            cam.beginSession('p2p', Date.now(), false);
            const activeSessionId = cam.getSession().getId();
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            advanceClock(40);
            cam.getCard().setLiveCardSuppressed(true);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
            cam.getCard().setLiveCardSuppressed(false);

            // 4. Live frame with overlay (LIVE_CARD), sub-tick skip (ENC_FRAME_SKIP), then RAW_LIVE with backpressure
            advanceClock(40);
            cam.markP2pVideoPacketReceived(Date.now());
            const liveBuf1 = Buffer.alloc(FRAME, 0x54);
            cam.recordDecodedFrame(liveBuf1, liveBuf1, {now: Date.now(), lastSeenHm: '12:01'});
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            // Unaligned 5ms tick with no new frame -> skipped for pace (ENC_FRAME_SKIP)
            advanceClock(5);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            // Suppress live overlay -> writes RAW_LIVE at +25ms (25000 us) & backpressures stdin
            advanceClock(20);
            const liveBuf2 = Buffer.alloc(FRAME, 0x68);
            cam.recordDecodedFrame(liveBuf2, liveBuf2, {now: Date.now(), lastSeenHm: '12:01'});
            cam.getCard().setLiveCardSuppressed(true);
            backpressureNextWrite = true;
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
            cam.getCard().setLiveCardSuppressed(false);

            // <50ms backpressured tick (+30ms) skips trace; >=50ms tick (+60ms) emits BACKPRESSURED | ANOMALY
            advanceClock(30);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
            advanceClock(30);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            // Drain 135ms after RAW_LIVE write (+75ms more) -> ENC_STDIN_DRAIN records blockedUs = 135000
            fakeNowMs += 75;
            fakeStdin.writableNeedDrain = false;
            fakeStdin.emit('drain');

            // 5. Stale live frame (> 2000ms without fresh frame while gotVideo holds lastFrame) -> SNAPSHOT_FALLBACK
            fakeNowMs += 2100;
            t.mock.timers.setTime(fakeNowMs);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());

            // 6. Start media tickers: first 64ms tick emits SILENCE, then queue 3072B PCM and simulate +180ms slip
            isolatedEncoder.startMediaTickers([cam]);
            advanceClock(64);
            cam.appendAudioChunk(Buffer.alloc(AUDIO_CHUNK + 1024, 0x11), 32_000, 32_000);
            fakeNowMs += 180;
            advanceClock(64);

            // 7. Emit encoder -progress block on pipe:4 and Non-monotonic DTS warning on stderr
            fakeProgress.emit(
              'data',
              Buffer.from(
                'frame=42\nout_time_us=2800000\ntotal_size=131072\nstream_0_0_q=21.5\ndup_frames=2\ndrop_frames=1\n' +
                  'progress=continue\n',
                'ascii'
              )
            );
            fakeStderr.emit(
              'data',
              Buffer.from(
                '   frame=   42 fps= 15 q=21.5 size=     128KiB time=00:00:02.80 bitrate= 374.5kbits/s\r' +
                  '   size=     128KiB time=00:00:02.80 bitrate= 374.5kbits/s\n' +
                  '[rtsp @ 0x100] Non-monotonic DTS in output stream 0:0; previous: 9000, current: 9000\n' +
                  '[tcp @ 0x100] Connection to tcp://127.0.0.1:8554 failed: Connection refused\n' +
                  'Error opening output file rtsp://127.0.0.1:8554/trace_enc_cam.\n' +
                  'Error opening output files: Connection refused\n' +
                  'Error opening input file pipe:0.\n' +
                  '[out#0/rtsp @ 0x100] Error muxing a packet\n' +
                  '[vost#0:0/libx264 @ 0x100] Error submitting a packet to the muxer\n' +
                  '[vost#0:0/h264_vaapi @ 0x100] Could not open encoder before EOF\n' +
                  '[vost#0:0/libx264 @ 0x100] Task finished with error code: -5 (Input/output error)\n' +
                  '[out#0/rtsp @ 0x100] Terminating thread with return code 0 (success)\n' +
                  'Conversion failed!\n',
                'utf8'
              )
            );

            isolatedEncoder.stopMediaTickers();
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

            const writeRecs = records
              .filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE)
              .map((r) => unpackEncStdinWriteRecord(r));
            assert.ok(writeRecs.length >= 7);
            assert.equal(writeRecs[0].interWriteDeltaUs, 0, 'First encoder frame write has 0 interWriteDeltaUs');
            assert.equal(writeRecs[0].sceneTag, SCENE_TAGS.CARD_ASLEEP);
            const expectedFrame0Hash = hashYuvFrame64(writtenFrames[0], W * H, new Int32Array(2));
            assert.equal(writeRecs[0].frameHash32, expectedFrame0Hash[0]);
            assert.equal(writeRecs[0].meanY, expectedFrame0Hash[1]);

            const observedTags = new Set(writeRecs.map((w) => w.sceneTag));
            for (const expectedTag of [
              SCENE_TAGS.CARD_ASLEEP,
              SCENE_TAGS.CARD_BUSY,
              SCENE_TAGS.CARD_WAKING,
              SCENE_TAGS.CARD_SUPPRESSED,
              SCENE_TAGS.LIVE_CARD,
              SCENE_TAGS.RAW_LIVE,
              SCENE_TAGS.SNAPSHOT_FALLBACK,
            ]) {
              assert.equal(
                observedTags.has(expectedTag),
                true,
                'Expected sceneTag ' + expectedTag + ' in ENC_STDIN_WRITE'
              );
            }

            const bpWrite = writeRecs.find((w) => w.backpressured);
            assert.ok(bpWrite, 'Expected backpressured ENC_STDIN_WRITE record');
            assert.equal(bpWrite.sceneTag, SCENE_TAGS.RAW_LIVE);
            assert.equal(bpWrite.interWriteDeltaUs, 25_000);
            assert.equal(bpWrite.sessionId, activeSessionId);

            const skipRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_FRAME_SKIP);
            const paceSkips = skipRecs.filter((r) => r.v3 === 3);
            const bpSkips = skipRecs.filter((r) => r.v3 === 1);
            assert.ok(paceSkips.length >= 1, 'Expected SKIP_REASON_PACE (3) on unaligned active tick');
            assert.equal(paceSkips[0].camId, 4);
            assert.equal(bpSkips.length, 1, 'Expected 1 >=50ms backpressure skip (30ms tick gated out)');
            assert.equal(bpSkips[0].camId, 4);
            assert.equal(
              bpSkips[0].flags,
              TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.ANOMALY,
              '>=50ms backpressure skip must stamp BACKPRESSURED | ANOMALY'
            );

            const drainRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN);
            assert.equal(drainRecs.length, 1);
            assert.equal(drainRecs[0].camId, 4);
            assert.equal(drainRecs[0].v0, 135_000, 'ENC_STDIN_DRAIN must record exact blockedUs (135000 us)');
            assert.ok((drainRecs[0].flags & TRACE_FLAGS.ANOMALY) !== 0);

            if (AUDIO) {
              const audioRecs = records.filter((r) => r.eventId === TRACE_EVENTS.AUDIO_TICK_OUT);
              assert.ok(audioRecs.length >= 2);
              const silentTick = audioRecs[0];
              assert.equal(silentTick.camId, 4);
              assert.ok((silentTick.flags & TRACE_FLAGS.SILENCE) !== 0);

              const pcmTick = audioRecs[audioRecs.length - 1];
              assert.equal(pcmTick.camId, 4);
              assert.equal((pcmTick.flags & TRACE_FLAGS.SILENCE) === 0, true, 'Real PCM tick must clear SILENCE flag');
              assert.equal(pcmTick.v3, 1024, 'AUDIO_TICK_OUT must report remaining queuedAudioBytes (1024)');
              assert.equal(pcmTick.v2, pcmTick.v0 - pcmTick.v1, 'driftMs must equal audioMediaMs - wallElapsedMs');
              assert.ok(pcmTick.v2 <= -180, 'AUDIO_TICK_OUT must capture negative audioMediaMs lag after clock slip');
            }

            const audioTickJitterRecs = records.filter((r) => r.eventId === TRACE_EVENTS.TICK_AUDIO);
            assert.ok(audioTickJitterRecs.length >= 2);
            assert.equal(audioTickJitterRecs[0].v0, 0);
            assert.equal(audioTickJitterRecs[1].v0, 180_000);
            assert.ok((audioTickJitterRecs[1].flags & TRACE_FLAGS.ANOMALY) !== 0);

            const progressRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_PROGRESS);
            assert.equal(progressRecs.length, 1);
            const unpackedProg = unpackEncProgressRecord(progressRecs[0]);
            assert.deepEqual(unpackedProg, {
              frame: 42,
              outTimeMs: 2800,
              totalSizeKB: 128,
              qTenths: 215,
              dupDropPacked: ((2 << 16) | 1) >>> 0,
              dupFrames: 2,
              dropFrames: 1,
            });

            const stderrRecs = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDERR);
            assert.equal(
              stderrRecs.length,
              2,
              'Expected only root-cause ENC_STDERR lines without wrappers/boilerplate'
            );
            assert.ok((stderrRecs[0].flags & TRACE_FLAGS.ANOMALY) !== 0);
            assert.equal((stderrRecs[1].flags & TRACE_FLAGS.ANOMALY) === 0, true);
            const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
            assert.equal(stringsText.includes('Non-monotonic DTS'), true);
            assert.equal(stringsText.includes('Connection refused'), true);
            assert.equal(stringsText.includes('Conversion failed'), false);
            assert.equal(stringsText.includes('Error opening'), false);
            assert.equal(stringsText.includes('Task finished with error code'), false);
            assert.equal(stringsText.includes('Terminating thread'), false);
            assert.equal(stringsText.includes('Error muxing a packet'), false);
            assert.equal(stringsText.includes('Could not open encoder before EOF'), false);
            assert.equal(stringsText.includes('bitrate='), false);
          } finally {
            if (isolatedEncoder) {
              isolatedEncoder.stopMediaTickers();
              isolatedEncoder.configureEncoderHooks({spawn: null});
            }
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

  it('re-exports progress parser and encoder trace unpackers from src/infra/trace modules', () => {
    // Verify: encoder.js keeps the exact public API by re-exporting shared src/infra/trace helpers directly.
    const progressParser = require('../../../../src/infra/trace/progress-parser');
    const traceCodecs = require('../../../../src/infra/trace/codecs');

    assert.equal(createEncoderProgressState, progressParser.createEncoderProgressState);
    assert.equal(consumeEncoderProgressChunk, progressParser.consumeEncoderProgressChunk);
    assert.equal(unpackEncStdinWriteRecord, traceCodecs.unpackEncStdinWriteRecord);
    assert.equal(unpackEncProgressRecord, traceCodecs.unpackEncProgressRecord);
  });

  it('preserves the exact public module.exports surface on src/media/encoder/index.js', () => {
    // Verify: splitting src/media/encoder.js into src/media/encoder/* keeps every prior export key intact.
    const encoderFacade = require('../../../../src/media/encoder');
    assert.deepEqual(Object.keys(encoderFacade).sort(), [
      'OFFLINE_SNAPSHOT_SEED_MS',
      'buildEncoderArgs',
      'buildVideoCodecArgs',
      'configureEncoderHooks',
      'consumeEncoderProgressChunk',
      'createEncoderProgressState',
      'pushFrameToEncoder',
      'resumeOfflineEncoder',
      'seedOfflineCameraSnapshot',
      'seedOfflineCameraSnapshots',
      'selectEncoderFrame',
      'shouldWriteEncoderFrame',
      'startEncoder',
      'startMediaTickers',
      'stopEncoder',
      'stopMediaTickers',
      'unpackEncProgressRecord',
      'unpackEncStdinWriteRecord',
    ]);
  });
});
