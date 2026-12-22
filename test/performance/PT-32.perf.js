// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-32: Real ffmpeg HomeBase backfill decode + RTSP mux pacing.
 */
'use strict';

const {spawn} = require('node:child_process');
const net = require('node:net');
const {setTimeout: delay} = require('node:timers/promises');

const {createBackdropFrame, createIdleCamera} = require('./helpers/fixtures');
const {
  AAC_SAMPLES_PER_FRAME,
  CLIP_FPS,
  CLIP_SAMPLE_RATE,
  ensureCachedMediaClip,
  hasFfmpegAvailable,
  resolveFfmpegBin,
} = require('./helpers/media-fixtures');

const LOOPBACK_HOST = '127.0.0.1';
const MS_PER_SEC = 1_000;
const RTP_TICKS_PER_MS = 90;
const RTP_MARKER_BIT = 0x80;
const RTP_HEADER_BYTES = 12;
const RTSP_INTERLEAVED_MAGIC = 0x24;
const RTSP_INTERLEAVED_HDR_BYTES = 4;
const DEFAULT_BACKFILL_CLIP_SECS = 4;
const BACKFILL_BURST_SPEED = 6;
const BURST_FEED_STEP_MS = 30;
const FAST_FORWARD_GAP_MAX_MS = 30;
const CLUMP_GAP_MAX_MS = 5;
const RECORD_READY_TIMEOUT_MS = 2_000;
const COMPLETE_TIMEOUT_MS = 8_000;
const P99_QUANTILE = 0.99;

/**
 * Listens a TCP server on 127.0.0.1:0 and resolves its bound port.
 *
 * @param {import('node:net').Server} srv - Unbound TCP server.
 * @returns {Promise<number>}
 */
function listenLoopback(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP AddressInfo'));
        return;
      }
      resolve(addr.port);
    });
  });
}

/**
 * Runs end-to-end HomeBase 3 `.zxvideo` burst backfill (`6x` HEVC + 16 kHz AAC transfer -> `P2pDecoderPair` ->
 * `BackfillState` -> persistent `RTSP` encoder over loopback TCP `RECORD`) and measures mux clumping, `90 kHz` RTP
 * step jitter, steady frame gaps, and effective playback FPS.
 *
 * @param {{ durationSec?: number, ffmpegBin?: string, cacheDir?: string }} [opts={}] - Optional overrides.
 * @returns {Promise<Readonly<Record<string, string|number>>>}
 */
async function runBackfillMuxBenchmark(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  if (!hasFfmpegAvailable(ffmpegBin)) {
    return Object.freeze({status: 'skipped', reason: 'ffmpeg not found'});
  }

  const {LIVE_FPS} = require('../../src/infra/config');
  const {configureDecoderHooks, flushDecoderInput, onAudio, onVideo, stopDecoder} = require('../../src/media/decoder');
  const {
    configureEncoderHooks,
    startEncoder,
    startMediaTickers,
    stopEncoder,
    stopMediaTickers,
  } = require('../../src/media/encoder');

  const durationSec = opts.durationSec ?? DEFAULT_BACKFILL_CLIP_SECS;
  const totalFrames = durationSec * CLIP_FPS;
  const clip = ensureCachedMediaClip({
    ffmpegBin,
    cacheDir: opts.cacheDir,
    durationSec: Math.max(durationSec, DEFAULT_BACKFILL_CLIP_SECS),
  });
  const videoSlice = clip.videoAus.slice(0, totalFrames);
  const audioTotal = Math.floor(((totalFrames / CLIP_FPS) * CLIP_SAMPLE_RATE) / AAC_SAMPLES_PER_FRAME);
  const audioSlice = clip.audioFrames.slice(0, audioTotal);

  /** @type {Array<{ wallMs: number, rtpTs: number }>} */
  const receivedVideo = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  let t0 = 0;
  let videoChannel = 0;
  let markRecordReady = () => {};
  const recordReady = new Promise((resolve) => {
    markRecordReady = () => resolve(undefined);
  });

  const sinkServer = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (buf[0] === RTSP_INTERLEAVED_MAGIC) {
          if (buf.length < RTSP_INTERLEAVED_HDR_BYTES) break;
          const ch = buf[1];
          const len = buf.readUInt16BE(2);
          if (buf.length < RTSP_INTERLEAVED_HDR_BYTES + len) break;
          const rtp = buf.subarray(RTSP_INTERLEAVED_HDR_BYTES, RTSP_INTERLEAVED_HDR_BYTES + len);
          buf = buf.subarray(RTSP_INTERLEAVED_HDR_BYTES + len);
          if (ch === videoChannel && rtp.length >= RTP_HEADER_BYTES && (rtp[1] & RTP_MARKER_BIT) !== 0) {
            receivedVideo.push({wallMs: performance.now() - t0, rtpTs: rtp.readUInt32BE(4)});
          }
        } else {
          const hdrEnd = buf.indexOf('\r\n\r\n');
          if (hdrEnd < 0) break;
          const lines = buf.subarray(0, hdrEnd).toString('utf8').split('\r\n');
          const [method, uri] = (lines[0] || '').split(' ');
          const cseq = ((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1').trim();
          const cl = lines.find((l) => /^content-length:/i.test(l));
          const contentLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
          if (buf.length < hdrEnd + RTSP_INTERLEAVED_HDR_BYTES + contentLen) break;
          buf = buf.subarray(hdrEnd + RTSP_INTERLEAVED_HDR_BYTES + contentLen);
          if (method === 'OPTIONS') {
            sock.write(
              'RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nPublic: OPTIONS, ANNOUNCE, SETUP, RECORD, TEARDOWN\r\n\r\n'
            );
          } else if (method === 'SETUP') {
            const tr = lines.find((l) => /^transport:/i.test(l)) || '';
            const m = tr.match(/interleaved=(\d+-\d+)/i);
            const inter = m ? m[1] : '0-1';
            if ((uri || '').includes('streamid=0')) videoChannel = Number(inter.split('-')[0]);
            sock.write(
              'RTSP/1.0 200 OK\r\nCSeq: ' +
                cseq +
                '\r\nSession: 1\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                inter +
                '\r\n\r\n'
            );
          } else {
            sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\n\r\n');
            if (method === 'RECORD') markRecordReady();
          }
        }
      }
    });
  });

  const sinkPort = await listenLoopback(sinkServer);
  const idle = createIdleCamera({
    mode: 'backfill',
    theme: 'minimal',
    attachEncoder: false,
    extraConfig: {card_show_on_live: false, preserve_aspect: true},
  });
  const cam = idle.cam;
  cam.getFrames().setLastFrame(createBackdropFrame());

  let encStderr = '';
  configureDecoderHooks({
    spawn: /** @type {typeof spawn} */ (
      /** @type {unknown} */ (
        /**
         * @param {string} cmd
         * @param {readonly string[]} args
         * @param {import('node:child_process').SpawnOptions} spawnOpts
         */
        (cmd, args, spawnOpts) => spawn(ffmpegBin || cmd, args, spawnOpts)
      )
    ),
  });
  configureEncoderHooks({
    spawn: /** @type {typeof spawn} */ (
      /** @type {unknown} */ (
        /**
         * @param {string} _cmd
         * @param {readonly string[]} args
         * @param {import('node:child_process').SpawnOptions} spawnOpts
         */
        (_cmd, args, spawnOpts) => {
          const patched = [...args];
          patched[patched.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/' + cam.getName();
          const proc = spawn(ffmpegBin, patched, spawnOpts);
          if (proc.stderr) {
            proc.stderr.on('data', (c) => {
              encStderr += String(c);
            });
          }
          return proc;
        }
      )
    ),
  });

  t0 = performance.now();
  try {
    startEncoder(cam);
    startMediaTickers([cam]);
    await Promise.race([recordReady, delay(RECORD_READY_TIMEOUT_MS)]);
    await delay(250);

    const bfWakeWall = performance.now() - t0;
    const videoBefore = receivedVideo.length;
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/perf_pt32.zxvideo',
        cipherId: 1,
        clipMs: Date.now() - 10_000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      Date.now()
    );
    cam.getSession().markP2pStreamReady(Date.now(), false);

    let vIdx = 0;
    let aIdx = 0;
    const feedStart = performance.now();
    while (vIdx < videoSlice.length || aIdx < audioSlice.length) {
      const mediaSec = ((performance.now() - feedStart) * BACKFILL_BURST_SPEED) / MS_PER_SEC;
      while (vIdx < videoSlice.length && vIdx / CLIP_FPS <= mediaSec) {
        onVideo(cam, {
          buffer: videoSlice[vIdx++],
          metadata: {videoCodec: 'H265', videoWidth: 1920, videoHeight: 1080, videoFPS: CLIP_FPS},
        });
      }
      while (aIdx < audioSlice.length && (aIdx * AAC_SAMPLES_PER_FRAME) / CLIP_SAMPLE_RATE <= mediaSec) {
        onAudio(cam, {buffer: audioSlice[aIdx++]});
      }
      if (vIdx >= videoSlice.length && aIdx >= audioSlice.length) break;
      await delay(BURST_FEED_STEP_MS);
    }
    flushDecoderInput(cam);
    cam.markDownloadFinished(Date.now());

    const deadline = Date.now() + COMPLETE_TIMEOUT_MS;
    while (!cam.isDownloadComplete(Date.now(), {postPlaybackHoldMs: 50, minPlaybackMs: 0}) && Date.now() < deadline) {
      await delay(20);
    }

    const bfFrames = receivedVideo.slice(videoBefore, videoBefore + totalFrames);
    const firstFrameMs = bfFrames.length > 0 ? Math.max(0, Math.round(bfFrames[0].wallMs - bfWakeWall)) : -1;
    const steady = bfFrames.slice(1);
    /** @type {number[]} */
    const steadyGaps = [];
    let maxSteadyGapMs = 0;
    let maxRtpJitterMs = 0;
    const targetFrameMs = MS_PER_SEC / LIVE_FPS;
    for (let i = 1; i < steady.length; i++) {
      const gap = steady[i].wallMs - steady[i - 1].wallMs;
      steadyGaps.push(gap);
      if (gap > maxSteadyGapMs) maxSteadyGapMs = gap;
      const rtpDeltaMs = ((steady[i].rtpTs - steady[i - 1].rtpTs) >>> 0) / RTP_TICKS_PER_MS;
      const jitter = Math.abs(rtpDeltaMs - targetFrameMs);
      if (jitter > maxRtpJitterMs) maxRtpJitterMs = jitter;
    }
    const sortedGaps = [...steadyGaps].sort((a, b) => a - b);
    const p99Idx = Math.min(sortedGaps.length - 1, Math.floor(sortedGaps.length * P99_QUANTILE));
    const p99GapMs = sortedGaps.length > 0 ? Math.round(sortedGaps[p99Idx]) : 0;
    const fastForwardFrames = steadyGaps.filter((g) => g < FAST_FORWARD_GAP_MAX_MS).length;
    const clumpedFrames = steadyGaps.filter((g) => g <= CLUMP_GAP_MAX_MS).length;
    const dtsMatches = encStderr.match(/Non-monotonic DTS/gi);
    const spanMs = steady.length > 1 ? steady[steady.length - 1].wallMs - steady[0].wallMs : 1;
    const effectiveFps = Number((((steady.length - 1) * MS_PER_SEC) / Math.max(1, spanMs)).toFixed(2));

    return Object.freeze({
      status: 'ok',
      firstFrameMs,
      maxSteadyGapMs: Math.round(maxSteadyGapMs),
      maxGapMs: Math.round(maxSteadyGapMs),
      p99GapMs,
      fastForwardFrames,
      rtpStepJitterMs: Math.round(maxRtpJitterMs),
      clumpedFrames,
      nonMonotonicDtsCount: dtsMatches ? dtsMatches.length : 0,
      framesOut: bfFrames.length,
      effectiveFps,
    });
  } finally {
    stopDecoder(cam);
    stopMediaTickers();
    stopEncoder(cam);
    cam.stopEncoderProcess();
    configureDecoderHooks({spawn: null});
    configureEncoderHooks({spawn: null});
    for (const sock of sockets) sock.destroy();
    sinkServer.close();
    cam.terminateSession(Date.now(), 'perf pt32 backfill complete');
  }
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-32',
  title: 'Real ffmpeg HomeBase backfill decode + RTSP mux pacing',
  group: 'media',
  kind: 'media',
  warmup: 0,
  iterations: 1,
  metricKeys: Object.freeze([
    'firstFrameMs',
    'maxSteadyGapMs',
    'maxGapMs',
    'p99GapMs',
    'fastForwardFrames',
    'rtpStepJitterMs',
    'clumpedFrames',
    'nonMonotonicDtsCount',
    'framesOut',
    'effectiveFps',
  ]),
  runMedia: (opts) => runBackfillMuxBenchmark(opts),
});

module.exports = {SCENARIO};
