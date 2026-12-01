// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for post-mortem 63: P2P Backfill Two-Pipe FFmpeg Audio/Video Mux Scheduler Stall.
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {afterEach, describe, it, mock} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');
const jsYaml = require('js-yaml');

const {REPO_ROOT} = require('../helpers/test-env');
const {AUDIO, RATE, STREAM_MODES} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {
  buildP2pAudioDecoderArgs,
  configureDecoderHooks,
  flushDecoderInput,
  onAudio,
  onVideo,
  stopDecoder,
} = require('../../src/media/decoder');
const {configureEncoderHooks, pushFrameToEncoder} = require('../../src/media/encoder');

const H264_NAL_SLICE = 1;
const H264_NAL_IDR = 5;
const ADTS_HEADER_MIN_BYTES = 7;
const SPARSE_AUDIO_STEP_MS = 300;
const SPARSE_AUDIO_STEPS = 7;
const TICK_INTERVAL_MS = 50;
const WAIT_POLL_MS = 20;
const WAIT_TIMEOUT_MS = 3000;
const FIXTURE_TOTAL_VIDEO_FRAMES = 45;
const MIN_PRE_EOF_DECODED_VIDEO = 40;
const MIN_PRE_EOF_ENCODED_VIDEO = 36;
const BACKFILL_EOF_AUDIO_REPEATS = 38;
const BACKFILL_EOF_VIDEO_PACKETS = 12;
const BACKFILL_EOF_MIN_DECODED_VIDEO = 8;
const BACKFILL_EOF_FLUSH_TIMEOUT_MS = 4000;
const MAX_ENCODER_INTER_FRAME_GAP_MS = 800;
const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  configureEncoderHooks({spawn: null});
});

/**
 * Splits a raw Annex-B H.264 byte stream into per-access-unit packet buffers.
 *
 * @param {Buffer} annexBBuf - Raw H.264 Annex-B stream from FFmpeg.
 * @returns {Buffer[]}
 */
function splitAnnexBAccessUnits(annexBBuf) {
  /** @type {number[]} */
  const startOffsets = [];
  for (let i = 0; i < annexBBuf.length - 4; i++) {
    if (annexBBuf[i] === 0 && annexBBuf[i + 1] === 0 && annexBBuf[i + 2] === 0 && annexBBuf[i + 3] === 1) {
      startOffsets.push(i);
      i += 3;
    } else if (annexBBuf[i] === 0 && annexBBuf[i + 1] === 0 && annexBBuf[i + 2] === 1) {
      startOffsets.push(i);
      i += 2;
    }
  }
  /** @type {Buffer[]} */
  const accessUnits = [];
  /** @type {Buffer[]} */
  let pendingNals = [];
  for (let idx = 0; idx < startOffsets.length; idx++) {
    const start = startOffsets[idx];
    const end = idx + 1 < startOffsets.length ? startOffsets[idx + 1] : annexBBuf.length;
    const nal = annexBBuf.subarray(start, end);
    const hdrOffset = nal[2] === 1 ? 3 : 4;
    const nalType = nal[hdrOffset] & 0x1f;
    pendingNals.push(nal);
    if (nalType === H264_NAL_SLICE || nalType === H264_NAL_IDR) {
      accessUnits.push(Buffer.concat(pendingNals));
      pendingNals = [];
    }
  }
  if (pendingNals.length > 0) {
    accessUnits.push(Buffer.concat(pendingNals));
  }
  return accessUnits;
}

/**
 * Splits a raw ADTS AAC byte stream into individual ADTS frame buffers.
 *
 * @param {Buffer} adtsBuf - Raw ADTS AAC stream from FFmpeg.
 * @returns {Buffer[]}
 */
function splitAdtsFrames(adtsBuf) {
  /** @type {Buffer[]} */
  const frames = [];
  let offset = 0;
  while (offset + ADTS_HEADER_MIN_BYTES <= adtsBuf.length) {
    if (adtsBuf[offset] !== 0xff || (adtsBuf[offset + 1] & 0xf0) !== 0xf0) {
      break;
    }
    const frameLen =
      ((adtsBuf[offset + 3] & 0x03) << 11) | (adtsBuf[offset + 4] << 3) | ((adtsBuf[offset + 5] >> 5) & 0x07);
    if (frameLen < ADTS_HEADER_MIN_BYTES || offset + frameLen > adtsBuf.length) {
      break;
    }
    frames.push(adtsBuf.subarray(offset, offset + frameLen));
    offset += frameLen;
  }
  return frames;
}

/**
 * Generates deterministic single-slice 3-second 15 fps H.264 Annex-B (> 1 KB/frame) and 16 kbps 16 kHz mono ADTS AAC
 * fixtures via real FFmpeg so raw Annex-B 1024-byte reads and CPU core counts never vary packet count across hosts.
 *
 * @returns {{ videoPackets: Buffer[], audioPackets: Buffer[] }}
 */
function generateBackfillFixtures() {
  const h264Stream = execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=15:duration=3',
    '-threads',
    '1',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-b:v',
    '400k',
    '-minrate',
    '400k',
    '-maxrate',
    '400k',
    '-bufsize',
    '400k',
    '-x264-params',
    'nal-hrd=cbr',
    '-g',
    '15',
    '-bf',
    '0',
    '-f',
    'h264',
    'pipe:1',
  ]);
  const aacStream = execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=3',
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
  return {
    videoPackets: splitAnnexBAccessUnits(h264Stream),
    audioPackets: splitAdtsFrames(aacStream),
  };
}

/**
 * Polls `predicate` every WAIT_POLL_MS up to `timeoutMs`.
 *
 * @param {() => boolean} predicate - Completion check.
 * @param {number} [timeoutMs=WAIT_TIMEOUT_MS] - Maximum wait duration.
 * @returns {Promise<boolean>}
 */
async function waitUntil(predicate, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await delay(WAIT_POLL_MS);
  }
  return predicate();
}

describe('Regression 63: P2P Backfill Two-Pipe FFmpeg Audio/Video Mux Scheduler Stall', () => {
  const fixtures = generateBackfillFixtures();

  it(
    'Regression 63: decodes bursty HomeBase 3 P2P backfill video continuously without ~2s mux stalls ' +
      'and reaps both FFmpeg children cleanly',
    async () => {
      // Regression 63: Feeding bursty H.264 video plus sparse 16 kbps ADTS AAC audio into a single two-pipe FFmpeg
      // decoder (pipe:0 + pipe:3 with asetpts=N/(SR*10)/TB) stalled pipe:1 rawvideo around frame 20-33 until pipe:3
      // closed on EOF. Verify real FFmpeg decodes >= 40/45 frames (holding only the 2-4 frame raw Annex-B parser,
      // +genpts, and 2-thread decoder pipeline tail while pipe:0 stays open) with < 800ms max gap BEFORE EOF.
      assert.equal(
        fixtures.videoPackets.length,
        FIXTURE_TOTAL_VIDEO_FRAMES,
        'Single-slice H.264 fixture must emit one access unit per frame across all CPU core counts'
      );
      /** @type {import('node:child_process').ChildProcess[]} */
      const spawnedChildren = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            (
              /** @type {string} */ cmd,
              /** @type {readonly string[]} */ args,
              /** @type {import('node:child_process').SpawnOptions} */ opts
            ) => {
              const child = spawn(cmd, args, opts);
              spawnedChildren.push(child);
              return child;
            }
          )
        ),
      });

      const cam = new Camera({
        serial: 'SN0000000631',
        name: 'front_doorbell_63',
        mode: 'backfill',
        station_serial: 'HB0000000630',
        card_show_on_live: false,
      });
      /** @type {number[]} */
      const encodedDistinctFrameTimes = [];
      /** @type {Uint8Array|null} */
      let lastEncodedBuf = null;
      cam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write(/** @type {Uint8Array} */ buf) {
              if (buf !== lastEncodedBuf) {
                lastEncodedBuf = buf;
                encodedDistinctFrameTimes.push(Date.now());
              }
              return true;
            },
          },
        },
        Date.now()
      );
      const startNow = Date.now();
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/hdd_data0/Camera01/202611/clip63.zxvideo',
          cipherId: 0,
          clipMs: startNow - 20000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        false,
        startNow
      );

      /** @type {number[]} */
      const decodedTimes = [];
      let decodedPcmBytes = 0;
      const origRecordFrame = cam.recordDecodedFrame.bind(cam);
      const origBufferFrame = cam.bufferDownloadFrame.bind(cam);
      const origAppendAudio = cam.appendAudioChunk.bind(cam);
      cam.recordDecodedFrame = function (frame, last, opts) {
        decodedTimes.push(Date.now());
        return origRecordFrame(frame, last, opts);
      };
      cam.bufferDownloadFrame = function (frameCopy, maxFrames) {
        decodedTimes.push(Date.now());
        return origBufferFrame(frameCopy, maxFrames);
      };
      cam.appendAudioChunk = function (chunk, maxLive, maxDownload) {
        decodedPcmBytes += chunk.length;
        return origAppendAudio(chunk, maxLive, maxDownload);
      };

      let simTickNow = startNow + 3500;
      const ticker = setInterval(() => {
        simTickNow += 70;
        pushFrameToEncoder(cam, simTickNow);
      }, TICK_INTERVAL_MS);
      ticker.unref();

      try {
        for (const vp of fixtures.videoPackets) {
          onVideo(cam, {buffer: vp, metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240}});
        }
        const halfAudio = Math.floor(fixtures.audioPackets.length / 2);
        for (let i = 0; i < halfAudio; i++) {
          onAudio(cam, {buffer: fixtures.audioPackets[i]});
        }

        for (let step = 0; step < SPARSE_AUDIO_STEPS; step++) {
          await delay(SPARSE_AUDIO_STEP_MS);
          const idx = halfAudio + step;
          if (idx < fixtures.audioPackets.length) {
            onAudio(cam, {buffer: fixtures.audioPackets[idx]});
          }
        }

        const framesBeforeEof = decodedTimes.length;
        let maxEncoderGapMs = 0;
        for (let i = 1; i < encodedDistinctFrameTimes.length; i++) {
          const gap = encodedDistinctFrameTimes[i] - encodedDistinctFrameTimes[i - 1];
          if (gap > maxEncoderGapMs) {
            maxEncoderGapMs = gap;
          }
        }
        const lastEncodedAt = encodedDistinctFrameTimes[encodedDistinctFrameTimes.length - 1];
        const trailingFreezeMs = lastEncodedAt !== undefined ? Date.now() - lastEncodedAt : Infinity;
        if (encodedDistinctFrameTimes.length < MIN_PRE_EOF_DECODED_VIDEO && trailingFreezeMs > maxEncoderGapMs) {
          maxEncoderGapMs = trailingFreezeMs;
        }

        assert.ok(
          framesBeforeEof >= MIN_PRE_EOF_DECODED_VIDEO,
          'Expected >= ' +
            MIN_PRE_EOF_DECODED_VIDEO +
            '/' +
            FIXTURE_TOTAL_VIDEO_FRAMES +
            ' video frames decoded BEFORE flushDecoderInput, got ' +
            framesBeforeEof
        );
        assert.ok(
          encodedDistinctFrameTimes.length >= MIN_PRE_EOF_ENCODED_VIDEO &&
            maxEncoderGapMs < MAX_ENCODER_INTER_FRAME_GAP_MS,
          'Expected continuous backfill playback (< ' +
            MAX_ENCODER_INTER_FRAME_GAP_MS +
            'ms max frame gap) BEFORE flushDecoderInput, got ' +
            encodedDistinctFrameTimes.length +
            ' frames with maxGap=' +
            maxEncoderGapMs +
            'ms'
        );

        for (let i = halfAudio + SPARSE_AUDIO_STEPS; i < fixtures.audioPackets.length; i++) {
          onAudio(cam, {buffer: fixtures.audioPackets[i]});
        }
        flushDecoderInput(cam);
        await waitUntil(
          () => decodedTimes.length >= FIXTURE_TOTAL_VIDEO_FRAMES && (!AUDIO || decodedPcmBytes >= RATE * 2 * 2)
        );
        if (AUDIO) {
          assert.ok(
            decodedPcmBytes >= RATE * 2 * 2,
            'Expected >= 2s of decoded s16le PCM audio, got ' + decodedPcmBytes
          );
        }
      } finally {
        clearInterval(ticker);
        stopDecoder(cam);
      }

      const allExited = await waitUntil(() =>
        spawnedChildren.every((proc) => proc.exitCode !== null || proc.signalCode !== null)
      );
      assert.equal(allExited, true, 'All spawned video and audio FFmpeg children must exit cleanly on stopDecoder');
    }
  );

  it('Regression 63: drains pre-keyframe queued P2P audio packets immediately when startDecoder attaches', async () => {
    // Regression 63: When Eufy emits onAudio packets before the first H.264 SPS/IDR keyframe spawns startDecoder,
    // audioDec must already be wired onto decoderProcess.stdio[3] before attachDecoder drains pendingAudioPackets so
    // pre-keyframe audio decodes immediately without waiting for another audio packet or EOF.
    if (!AUDIO) {
      return;
    }
    const cam = new Camera({
      serial: 'SN0000000632',
      name: 'doorbell_pre_audio_63',
      mode: 'p2p',
      station_serial: 'HB0000000630',
    });
    cam.beginSession(STREAM_MODES.P2P, Date.now(), true);

    let decodedPcmBytes = 0;
    const origAppendAudio = cam.appendAudioChunk.bind(cam);
    cam.appendAudioChunk = function (chunk, maxLive, maxDownload) {
      decodedPcmBytes += chunk.length;
      return origAppendAudio(chunk, maxLive, maxDownload);
    };

    try {
      for (let i = 0; i < 20; i++) {
        onAudio(cam, {buffer: fixtures.audioPackets[i]});
      }
      for (let i = 0; i < 15; i++) {
        onVideo(cam, {
          buffer: fixtures.videoPackets[i],
          metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240},
        });
      }

      const drainedPromptly = await waitUntil(() => decodedPcmBytes >= RATE * 2);
      assert.equal(
        drainedPromptly,
        true,
        'Pre-keyframe queued AAC packets must drain and decode into PCM immediately on startDecoder attach ' +
          '(got ' +
          decodedPcmBytes +
          ' bytes)'
      );
    } finally {
      stopDecoder(cam);
    }
  });

  it(
    'Regression 63: spawns dedicated video and audio children via spawn hook without mutating stdio ' +
      'and clears queued audio if audio spawn fails',
    () => {
      // Regression 63: startDecoder spawns dedicated video and audio children via configureDecoderHooks without
      // rewiring videoProc.stdio[3]/[4], and if the standalone audio FFmpeg child fails to spawn, flushDecoderInput
      // must still clear queued audio and reach FLUSHING_EOF cleanly.
      /**
       * @type {Array<{
       *   args: readonly string[],
       *   chunks: Uint8Array[],
       *   stdout: EventEmitter,
       *   stdio: readonly unknown[],
       * }>}
       */
      const spawned = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            (/** @type {string} */ _cmd, /** @type {readonly string[]} */ args) => {
              /** @type {Uint8Array[]} */
              const chunks = [];
              const stdin = Object.assign(new EventEmitter(), {
                writable: true,
                writableNeedDrain: false,
                write(/** @type {Uint8Array} */ buf) {
                  chunks.push(buf);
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
              const stdio = Object.freeze([stdin, stdout, stderr]);
              spawned.push({args, chunks, stdout, stdio});
              return Object.assign(new EventEmitter(), {
                pid: 42420 + spawned.length,
                exitCode: /** @type {number|null} */ (null),
                signalCode: /** @type {string|null} */ (null),
                stdin,
                stdout,
                stderr,
                stdio,
                kill() {
                  this.exitCode = 0;
                  return true;
                },
              });
            }
          )
        ),
      });

      const mockCam = new Camera({serial: 'SN0000000633', name: 'mock_pair_63', mode: 'p2p'});
      mockCam.beginSession(STREAM_MODES.P2P, 1_760_500_000_000, true);
      onAudio(mockCam, {buffer: Buffer.from([0xff, 0xf1, 0x50, 0x40, 0x01, 0x1f, 0xfc, 0xaa])});
      onVideo(mockCam, {
        buffer: fixtures.videoPackets[0],
        metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240},
      });
      assert.equal(spawned.length, AUDIO ? 2 : 1, 'Spawn hook must spawn video and audio children separately');
      assert.equal(spawned[0].stdio.length, 3, 'Video child stdio must remain untouched');
      if (AUDIO) {
        assert.equal(spawned[1].chunks.length, 1, 'Queued audio packet must drain into standalone audio child stdin');
      }
      stopDecoder(mockCam);

      // Now simulate synchronous EAGAIN failure on the 2nd spawn (audio child) during backfill:
      // flushDecoderInput must still reach flushing_eof instead of wedging on undrained pendingAudioPackets.
      let callIdx = 0;
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            () => {
              callIdx++;
              if (callIdx === 2) {
                throw Object.assign(new Error('spawn ffmpeg EAGAIN'), {code: 'EAGAIN'});
              }
              return Object.assign(new EventEmitter(), {
                pid: 42500,
                exitCode: null,
                signalCode: null,
                stdin: Object.assign(new EventEmitter(), {
                  writable: true,
                  writableNeedDrain: false,
                  write() {
                    return true;
                  },
                  end() {
                    this.writable = false;
                  },
                }),
                stdout: Object.assign(new EventEmitter(), {
                  readableEnded: false,
                  closed: false,
                  readableLength: 0,
                  pause() {},
                  resume() {},
                }),
                stderr: new EventEmitter(),
                stdio: [null, null, null],
                kill() {
                  return true;
                },
              });
            }
          )
        ),
      });

      const dlCam = new Camera({serial: 'SN0000000634', name: 'dl_audio_fail_63', mode: 'backfill'});
      dlCam.beginSession(STREAM_MODES.DOWNLOAD, 1_760_500_005_000, true);
      onAudio(dlCam, {buffer: Buffer.from([0xff, 0xf1, 0x50, 0x40, 0x01, 0x1f, 0xfc, 0xbb])});
      onVideo(dlCam, {
        buffer: fixtures.videoPackets[0],
        metadata: {videoCodec: 'H264', videoWidth: 320, videoHeight: 240},
      });
      flushDecoderInput(dlCam);
      assert.equal(
        dlCam.toStatusSummary(1_760_500_006_000).session.decoder_state,
        'flushing_eof',
        'Backfill EOF must still transition to flushing_eof even when standalone audio decoder failed to spawn'
      );
      stopDecoder(dlCam);
    }
  );

  it(
    'Regression 63: flushes all queued and buffered P2P backfill audio on EOF ' + 'even when video decoder exits first',
    async () => {
      // Regression 63: When HomeBase 3 finishes a clip transfer and video pipe:0 reaches EOF while ADTS AAC packets
      // remain queued behind audio pipe backpressure, video FFmpeg exit must not SIGTERM or detach audio decoding
      // before all PCM audio flushes into AudioQueue.
      if (!AUDIO) {
        return;
      }
      const hdH264Stream = execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=15:duration=2',
        '-frames:v',
        String(BACKFILL_EOF_VIDEO_PACKETS),
        '-threads',
        '1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '15',
        '-bf',
        '0',
        '-f',
        'h264',
        'pipe:1',
      ]);
      const hdVideoPackets = splitAnnexBAccessUnits(hdH264Stream);
      assert.equal(
        hdVideoPackets.length,
        BACKFILL_EOF_VIDEO_PACKETS,
        'Single-slice 720p H.264 fixture must emit one access unit per frame across all CPU core counts'
      );
      const highBitrateAdts = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=16000:duration=3',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          '-ar',
          '16000',
          '-ac',
          '1',
          '-f',
          'adts',
          'pipe:1',
        ],
        {maxBuffer: MAX_EXEC_BUFFER_BYTES}
      );
      const baseAdtsFrames = splitAdtsFrames(highBitrateAdts);
      /** @type {Buffer[]} */
      const burstAudioPackets = [];
      for (let rep = 0; rep < BACKFILL_EOF_AUDIO_REPEATS; rep++) {
        for (const pkt of baseAdtsFrames) {
          burstAudioPackets.push(pkt);
        }
      }
      const expectedPcmBytes = execFileSync('ffmpeg', /** @type {string[]} */ (buildP2pAudioDecoderArgs()), {
        input: Buffer.concat(burstAudioPackets),
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
      }).length;

      const cam = new Camera({
        serial: 'SN0000000635',
        name: 'doorbell_eof_audio_63',
        mode: 'backfill',
        station_serial: 'HB0000000630',
      });
      const startNow = Date.now();
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/hdd_data0/Camera01/202611/clip63_eof_audio.zxvideo',
          cipherId: 0,
          clipMs: startNow - 20000,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        false,
        startNow
      );

      let decodedFrames = 0;
      let decodedPcmBytes = 0;
      const origRecordFrame = cam.recordDecodedFrame.bind(cam);
      const origBufferFrame = cam.bufferDownloadFrame.bind(cam);
      const origAppendAudio = cam.appendAudioChunk.bind(cam);
      cam.recordDecodedFrame = function (frame, last, opts) {
        decodedFrames++;
        return origRecordFrame(frame, last, opts);
      };
      cam.bufferDownloadFrame = function (frameCopy, maxFrames) {
        decodedFrames++;
        return origBufferFrame(frameCopy, maxFrames);
      };
      cam.appendAudioChunk = function (chunk, maxLive, maxDownload) {
        decodedPcmBytes += chunk.length;
        return origAppendAudio(chunk, maxLive, maxDownload);
      };

      try {
        for (const vp of hdVideoPackets) {
          onVideo(cam, {
            buffer: vp,
            metadata: {videoCodec: 'H264', videoWidth: 1280, videoHeight: 720},
          });
        }
        const videoDecoded = await waitUntil(() => decodedFrames >= BACKFILL_EOF_MIN_DECODED_VIDEO);
        assert.equal(videoDecoded, true, 'Expected initial backfill video frames to decode before audio burst');

        for (const audioPkt of burstAudioPackets) {
          onAudio(cam, {buffer: audioPkt});
        }
        flushDecoderInput(cam);

        const flushedAllAudio = await waitUntil(
          () => decodedPcmBytes >= expectedPcmBytes,
          BACKFILL_EOF_FLUSH_TIMEOUT_MS
        );
        assert.equal(
          flushedAllAudio,
          true,
          'Expected full ' +
            expectedPcmBytes +
            ' PCM bytes flushed on backfill EOF after video exit, got ' +
            decodedPcmBytes
        );
      } finally {
        stopDecoder(cam);
      }
    }
  );

  it('Regression 63: installs ffmpeg in the Dockerfile builder stage and CI jobs before running tests', () => {
    // Regression 63: deploy/Dockerfile runs node --test inside the Stage 1 node:22-alpine builder before building the
    // runtime image, and .github/workflows/release.yml runs make docker-build / make publish (which execute make test
    // on the Ubuntu runner before podman build), so both must install ffmpeg for real-binary P2P decoder pipe tests.
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'Dockerfile'), 'utf8');
    const [builderStage = ''] = dockerfile.split(/\nFROM\s+/);
    assert.match(
      builderStage,
      /\bapk add\b[^\n]*\bffmpeg\b/,
      'deploy/Dockerfile builder stage must install ffmpeg so node --test can spawn real ffmpeg'
    );

    const releaseYmlPath = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
    if (fs.existsSync(releaseYmlPath)) {
      const parsed = jsYaml.load(fs.readFileSync(releaseYmlPath, 'utf8'));
      const jobs =
        parsed && typeof parsed === 'object' && 'jobs' in parsed && parsed.jobs && typeof parsed.jobs === 'object'
          ? /** @type {Record<string, {steps?: Array<{run?: unknown}>}>} */ (parsed.jobs)
          : null;
      assert.ok(jobs, 'release.yml must define a jobs mapping');
      const jobEntries = Object.entries(jobs);
      assert.ok(jobEntries.length >= 2, 'release.yml must define verify and publish jobs');
      for (const [jobName, job] of jobEntries) {
        const steps = Array.isArray(job.steps) ? job.steps : [];
        const makeStepIdx = steps.findIndex((s) => typeof s.run === 'string' && /\bmake\b/.test(s.run));
        if (makeStepIdx === -1) {
          continue;
        }
        const installIdx = steps.findIndex(
          (s) => typeof s.run === 'string' && /\bapt-get\s+install\b[^\n]*\bffmpeg\b/.test(s.run)
        );
        assert.ok(
          installIdx !== -1 && installIdx < makeStepIdx,
          'release.yml job "' + jobName + '" must install ffmpeg via apt-get before running make'
        );
      }
    }
  });
});
