// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-34: Real ffmpeg trace-envelope replay + mux pacing.
 */
'use strict';

const {spawn} = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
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
const US_PER_MS = 1_000;
const RTP_TICKS_PER_MS = 90;
const RTP_MARKER_BIT = 0x80;
const RTP_HEADER_BYTES = 12;
const RTSP_INTERLEAVED_MAGIC = 0x24;
const RTSP_INTERLEAVED_HDR_BYTES = 4;
const DEFAULT_REPLAY_SECS = 4;
const KEYINT_FRAMES = 30;
const BURST_STALL_FRAME_INDEX = 18;
const BURST_PACKET_COUNT = 5;
const BURST_STALL_EXTRA_US = 260_000;
const BURST_PACKET_STEP_US = 8_000;
const FAST_FORWARD_GAP_MAX_MS = 30;
const CLUMP_GAP_MAX_MS = 5;
const RECORD_READY_TIMEOUT_MS = 2_000;
const COMPLETE_TIMEOUT_MS = 8_000;
const COMPLETE_TIMEOUT_MARGIN_MS = 5_000;
const LIVE_HOLD_MIN_MS = 60_000;
const POST_FEED_DRAIN_MS = 350;
const MIN_SLEEP_STEP_MS = 4;
const PROGRESS_LOG_INTERVAL_MS = 2_000;
const DISTINCT_FRAME_VARIANTS = 4;
const VARIANT_LUMA_DELTA = 17;
const P99_QUANTILE = 0.99;

/**
 * Builds the default Zero-PII `schema: 1` `cam_0` replay envelope (Wi-Fi stall + 5-frame burst + Grafana probes).
 *
 * @returns {import('../../scripts/trace-tool').ReplayEnvelope}
 */
function buildDefaultReplayEnvelope() {
  const totalFrames = DEFAULT_REPLAY_SECS * CLIP_FPS;
  const nominalStepUs = Math.round((MS_PER_SEC * US_PER_MS) / CLIP_FPS);
  /** @type {Array<{ atUs: number, bytes: number, key: boolean, fps: number }>} */
  const videoPackets = [];
  let cursorUs = 0;
  for (let i = 0; i < totalFrames; i++) {
    if (i === BURST_STALL_FRAME_INDEX) {
      cursorUs += BURST_STALL_EXTRA_US;
    } else if (i > BURST_STALL_FRAME_INDEX && i < BURST_STALL_FRAME_INDEX + BURST_PACKET_COUNT) {
      cursorUs += BURST_PACKET_STEP_US;
    } else if (i > 0) {
      cursorUs += nominalStepUs;
    }
    const isKey = i % KEYINT_FRAMES === 0;
    videoPackets.push({
      atUs: cursorUs,
      bytes: isKey ? 28_000 : 4_200,
      key: isKey,
      fps: CLIP_FPS,
    });
  }

  const audioTotal = Math.floor(((totalFrames / CLIP_FPS) * CLIP_SAMPLE_RATE) / AAC_SAMPLES_PER_FRAME);
  const audioStepUs = Math.round((AAC_SAMPLES_PER_FRAME * MS_PER_SEC * US_PER_MS) / CLIP_SAMPLE_RATE);
  /** @type {Array<{ atUs: number, bytes: number }>} */
  const audioPackets = [];
  for (let a = 0; a < audioTotal; a++) {
    audioPackets.push({
      atUs: a * audioStepUs,
      bytes: 128,
    });
  }

  const burstPeakUs = videoPackets[BURST_STALL_FRAME_INDEX].atUs;
  const probes = [
    {atUs: 500_000, kind: 'http_status', durationUs: 3_500},
    {atUs: burstPeakUs, kind: 'http_status', durationUs: 4_800},
    {atUs: burstPeakUs + 15_000, kind: 'go2rtc_streams', durationUs: 2_200},
    {atUs: burstPeakUs + 30_000, kind: 'ws_parse', durationUs: 1_900},
    {atUs: 2_500_000, kind: 'http_config', durationUs: 2_100},
  ];

  return {
    schema: 1,
    camera: 'cam_0',
    mode: 'p2p',
    fps: CLIP_FPS,
    durationMs: DEFAULT_REPLAY_SECS * MS_PER_SEC,
    videoPackets,
    audioPackets,
    probes,
  };
}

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
 * Replays a Zero-PII packet + probe timing envelope (`PERF_TRACE_PROFILE` / `PERF_TRACE_SESSION` or embedded default)
 * over cached `lavfi` HEVC/AAC Access Units (or synthetic YUV420p frames for `mode === 'rtsp'`) through the real
 * `ffmpeg` decoder and persistent `RTSP` encoder.
 *
 * @param {{
 *   profilePath?: string,
 *   sessionSelector?: string,
 *   ffmpegBin?: string,
 *   cacheDir?: string,
 * }} [opts={}] - Optional replay overrides.
 * @returns {Promise<Readonly<Record<string, string|number>>>}
 */
async function runTraceReplayBenchmark(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  if (!hasFfmpegAvailable(ffmpegBin)) {
    return Object.freeze({status: 'skipped', reason: 'ffmpeg not found'});
  }

  const {LIVE_FPS, SILENCE} = require('../../src/infra/config');
  const {
    appendAudioPcmChunk,
    configureDecoderHooks,
    flushDecoderInput,
    handleDecodedRtspFrame,
    onAudio,
    onVideo,
    stopDecoder,
  } = require('../../src/media/decoder');
  const {
    configureEncoderHooks,
    startEncoder,
    startMediaTickers,
    stopEncoder,
    stopMediaTickers,
  } = require('../../src/media/encoder');
  const {buildConfigPayload, buildStatusPayload} = require('../../src/api/payloads');
  const {parseGo2rtcStreamTable} = require('../../src/adapters/go2rtc/viewers');
  const {parseInboundWsMessage} = require('../../src/adapters/eufy/eufy-ws/ws-transport');
  const {loadReplayEnvelope} = require('../../scripts/trace-tool');

  const rawProfilePath =
    typeof opts.profilePath === 'string' && opts.profilePath.trim()
      ? opts.profilePath.trim()
      : (process.env.PERF_TRACE_PROFILE || '').trim();
  const envelope = rawProfilePath
    ? loadReplayEnvelope(rawProfilePath, {sessionSelector: opts.sessionSelector})
    : buildDefaultReplayEnvelope();

  const rawVPkts = envelope.videoPackets;
  const rawAPkts = envelope.audioPackets;
  const rawProbes = envelope.probes;
  const firstVideoUs = rawVPkts.length > 0 ? rawVPkts[0].atUs : Number.POSITIVE_INFINITY;
  const firstAudioUs = rawAPkts.length > 0 ? rawAPkts[0].atUs : Number.POSITIVE_INFINITY;
  const firstMediaUs = Math.min(firstVideoUs, firstAudioUs);
  const mediaOriginUs = Number.isFinite(firstMediaUs) && firstMediaUs > 0 ? firstMediaUs : 0;

  const vPkts =
    mediaOriginUs > 0 ? rawVPkts.map((pkt) => ({...pkt, atUs: Math.max(0, pkt.atUs - mediaOriginUs)})) : rawVPkts;
  const aPkts =
    mediaOriginUs > 0 ? rawAPkts.map((pkt) => ({...pkt, atUs: Math.max(0, pkt.atUs - mediaOriginUs)})) : rawAPkts;
  const preMediaProbes = mediaOriginUs > 0 ? rawProbes.filter((pr) => pr.atUs < mediaOriginUs) : [];
  const probes =
    mediaOriginUs > 0
      ? rawProbes
          .filter((pr) => pr.atUs >= mediaOriginUs)
          .map((pr) => ({...pr, atUs: Math.max(0, pr.atUs - mediaOriginUs)}))
      : rawProbes;

  const lastVUs = vPkts.length > 0 ? vPkts[vPkts.length - 1].atUs : 0;
  const lastAUs = aPkts.length > 0 ? aPkts[aPkts.length - 1].atUs : 0;
  const lastPUs = probes.length > 0 ? probes[probes.length - 1].atUs : 0;
  const totalReplayUs = Math.max(lastVUs, lastAUs, lastPUs);
  const totalReplaySec = (totalReplayUs / (MS_PER_SEC * US_PER_MS)).toFixed(1);
  const trimmedLeadSec = (mediaOriginUs / (MS_PER_SEC * US_PER_MS)).toFixed(1);
  const profileLabel = rawProfilePath ? path.basename(rawProfilePath) : 'default';
  const sessSuffix = envelope.sessionId !== undefined ? ':' + envelope.sessionId : '';
  process.stderr.write(
    '  [PT-34] profile=' +
      profileLabel +
      ' target=' +
      envelope.camera +
      sessSuffix +
      ' mode=' +
      envelope.mode +
      ' span=' +
      totalReplaySec +
      's' +
      (mediaOriginUs > 0 ? ' (trimmedLeadIn=' + trimmedLeadSec + 's)' : '') +
      ' video=' +
      vPkts.length +
      ' audio=' +
      aPkts.length +
      ' probes=' +
      rawProbes.length +
      '\n'
  );

  const isBackfill = envelope.mode === 'backfill';
  const isRtsp = envelope.mode === 'rtsp';
  const expectedFrames = Math.max(1, vPkts.length);
  const expectedPlaybackMs = Math.ceil((expectedFrames * MS_PER_SEC) / (envelope.fps || CLIP_FPS));
  const completeTimeoutMs = Math.max(COMPLETE_TIMEOUT_MS, expectedPlaybackMs + COMPLETE_TIMEOUT_MARGIN_MS);

  /** @type {{ videoAus: readonly Buffer[], audioFrames: readonly Buffer[] } | null} */
  const clip = isRtsp
    ? null
    : ensureCachedMediaClip({
        ffmpegBin,
        cacheDir: opts.cacheDir,
        durationSec: Math.max(DEFAULT_REPLAY_SECS, Math.min(12, Math.ceil(expectedFrames / CLIP_FPS) + 2)),
      });

  /** @type {Buffer[]} */
  const distinctRtspFrames = [];
  if (isRtsp) {
    for (let v = 0; v < DISTINCT_FRAME_VARIANTS; v++) {
      const base = createBackdropFrame();
      const shifted = Buffer.from(base);
      for (let k = 0; k < shifted.length; k += 257) {
        shifted[k] = (shifted[k] + v * VARIANT_LUMA_DELTA) & 0xff;
      }
      distinctRtspFrames.push(shifted);
    }
  }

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
    mode: isBackfill ? 'backfill' : isRtsp ? 'rtsp' : 'p2p',
    theme: 'minimal',
    attachEncoder: false,
    extraConfig: {card_show_on_live: false, preserve_aspect: true},
  });
  const cam = idle.cam;
  cam.getFrames().setLastFrame(createBackdropFrame());
  const camList = [cam];
  const syntheticStreamPayload = {
    [cam.getName()]: {
      producers: [{url: 'rtsp://127.0.0.1:' + sinkPort + '/' + cam.getName(), bytes_recv: 65536}],
      consumers: [{id: 1, user_agent: 'FFmpeg Frigate/0.18', format_name: 'rtsp', protocol: 'rtsp+tcp'}],
    },
  };
  const syntheticWsFrame = JSON.stringify({
    type: 'event',
    event: {source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'wifiRssi', value: -61},
  });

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

  /**
   * Executes one anonymized probe event against in-process bridge handlers.
   *
   * @param {string} kind - Probe kind from replay envelope.
   */
  const runReplayProbe = (kind) => {
    if (kind === 'http_status') {
      JSON.stringify(buildStatusPayload(camList, {shuttingDown: false}));
    } else if (kind === 'http_config') {
      JSON.stringify(buildConfigPayload(camList));
    } else if (kind === 'go2rtc_streams') {
      parseGo2rtcStreamTable(syntheticStreamPayload);
    } else if (kind === 'ws_parse') {
      parseInboundWsMessage(syntheticWsFrame);
    }
  };

  t0 = performance.now();
  try {
    startEncoder(cam);
    startMediaTickers(camList);
    await Promise.race([recordReady, delay(RECORD_READY_TIMEOUT_MS)]);
    await delay(250);

    for (const preProbe of preMediaProbes) {
      runReplayProbe(preProbe.kind);
    }

    const wakeWall = performance.now() - t0;
    const videoBefore = receivedVideo.length;
    if (isBackfill) {
      cam.beginBackfillDownload(
        {
          storagePath: '/zx/perf_pt34.zxvideo',
          cipherId: 1,
          clipMs: Date.now() - 10_000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        Date.now()
      );
      cam.getSession().markP2pStreamReady(Date.now(), false);
    } else if (isRtsp) {
      const rtspWakeAt = Date.now();
      cam.beginRtspWakeSession(rtspWakeAt);
      cam.applyMotionTrigger(rtspWakeAt, {
        reason: 'motion detected',
        ms: Math.max(LIVE_HOLD_MIN_MS, completeTimeoutMs * 2),
      });
    } else {
      cam.beginSession('p2p', Date.now(), true);
      cam.getSession().markP2pStreamReady(Date.now(), false);
    }

    let vIdx = 0;
    let aIdx = 0;
    let pIdx = 0;
    let backfillMediaFlushed = false;
    const replayStart = performance.now();
    let nextProgressLogAtMs = replayStart + PROGRESS_LOG_INTERVAL_MS;

    while (vIdx < vPkts.length || aIdx < aPkts.length || pIdx < probes.length) {
      const nowPerf = performance.now();
      const elapsedUs = (nowPerf - replayStart) * US_PER_MS;
      while (pIdx < probes.length && probes[pIdx].atUs <= elapsedUs) {
        runReplayProbe(probes[pIdx++].kind);
      }
      while (vIdx < vPkts.length && vPkts[vIdx].atUs <= elapsedUs) {
        const pkt = vPkts[vIdx];
        if (isRtsp) {
          const frameBuf = distinctRtspFrames[vIdx % distinctRtspFrames.length];
          vIdx++;
          handleDecodedRtspFrame(cam, frameBuf, Date.now());
        } else if (clip) {
          const auBuf = clip.videoAus[vIdx % clip.videoAus.length];
          vIdx++;
          onVideo(cam, {
            buffer: auBuf,
            metadata: {
              videoCodec: 'H265',
              videoWidth: 1920,
              videoHeight: 1080,
              videoFPS: pkt.fps || envelope.fps || CLIP_FPS,
            },
          });
        } else {
          vIdx++;
        }
      }
      while (aIdx < aPkts.length && aPkts[aIdx].atUs <= elapsedUs) {
        if (isRtsp) {
          aIdx++;
          appendAudioPcmChunk(cam, SILENCE);
        } else if (clip) {
          const aBuf = clip.audioFrames[aIdx % clip.audioFrames.length];
          aIdx++;
          onAudio(cam, {buffer: aBuf});
        } else {
          aIdx++;
        }
      }
      if (isBackfill && !backfillMediaFlushed && vIdx >= vPkts.length && aIdx >= aPkts.length) {
        backfillMediaFlushed = true;
        flushDecoderInput(cam);
        cam.markDownloadFinished(Date.now());
      }
      if (nowPerf >= nextProgressLogAtMs) {
        const elapsedSec = ((nowPerf - replayStart) / MS_PER_SEC).toFixed(1);
        process.stderr.write(
          '  [PT-34] t=' +
            elapsedSec +
            '/' +
            totalReplaySec +
            's | video ' +
            vIdx +
            '/' +
            vPkts.length +
            ' | audio ' +
            aIdx +
            '/' +
            aPkts.length +
            ' | probes ' +
            (preMediaProbes.length + pIdx) +
            '/' +
            rawProbes.length +
            ' | rtpOut ' +
            (receivedVideo.length - videoBefore) +
            '\n'
        );
        nextProgressLogAtMs = nowPerf + PROGRESS_LOG_INTERVAL_MS;
      }
      if (vIdx >= vPkts.length && aIdx >= aPkts.length && pIdx >= probes.length) {
        break;
      }
      const nextV = vIdx < vPkts.length ? vPkts[vIdx].atUs : Number.POSITIVE_INFINITY;
      const nextA = aIdx < aPkts.length ? aPkts[aIdx].atUs : Number.POSITIVE_INFINITY;
      const nextP = pIdx < probes.length ? probes[pIdx].atUs : Number.POSITIVE_INFINITY;
      const nextDueUs = Math.min(nextV, nextA, nextP);
      const waitMs = Math.max(MIN_SLEEP_STEP_MS, Math.min(25, Math.ceil((nextDueUs - elapsedUs) / US_PER_MS)));
      await delay(waitMs);
    }

    process.stderr.write(
      '  [PT-34] draining tail (rtpOut ' + (receivedVideo.length - videoBefore) + '/' + expectedFrames + ') ...\n'
    );

    if (isBackfill) {
      if (!backfillMediaFlushed) {
        flushDecoderInput(cam);
        cam.markDownloadFinished(Date.now());
      }
      const deadline = Date.now() + completeTimeoutMs;
      while (!cam.isDownloadComplete(Date.now(), {postPlaybackHoldMs: 50, minPlaybackMs: 0}) && Date.now() < deadline) {
        await delay(20);
      }
    } else {
      if (!isRtsp) {
        flushDecoderInput(cam);
      }
      const drainDeadline = Date.now() + completeTimeoutMs;
      while (
        (cam.getFrames().getBufferedLiveFrameCount() > 0 || receivedVideo.length - videoBefore < expectedFrames) &&
        Date.now() < drainDeadline
      ) {
        await delay(20);
      }
      await delay(POST_FEED_DRAIN_MS);
    }

    const replayedFrames = receivedVideo.slice(videoBefore, videoBefore + expectedFrames);
    const firstFrameMs = replayedFrames.length > 0 ? Math.max(0, Math.round(replayedFrames[0].wallMs - wakeWall)) : -1;
    const steady = replayedFrames.slice(1);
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
      framesOut: replayedFrames.length,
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
    cam.terminateSession(Date.now(), 'perf pt34 replay complete');
  }
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-34',
  title: 'Real ffmpeg trace-envelope replay + mux pacing',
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
  runMedia: (opts) => runTraceReplayBenchmark(opts),
});

module.exports = {SCENARIO};
