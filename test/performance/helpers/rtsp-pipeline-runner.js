// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Real-ffmpeg loopback RTSP pull decoder and persistent RTSP encoder runners for PT-30 and PT-31:
 *   - PT-30: Serves deterministic RFC 6184 H.264 + RFC 3640 16 kHz AAC over 127.0.0.1 TCP RTSP into
 *     production `buildRtspDecoderArgs` + `attachDecoderStreams` + `handleDecodedRtspFrame` + `pushFrameToEncoder`,
 *     injecting a Wi-Fi TCP retransmission stall/burst and a sub-2s backward RTP timestamp resync.
 *   - PT-31: Runs production `buildEncoderArgs` publishing over 127.0.0.1 TCP RTSP ANNOUNCE/RECORD into a
 *     loopback RTP sink while feeding 15 fps YUV420p frames + 64ms PCM audio ticks and a 540ms source pause.
 *   - Gracefully reports `skipped (ffmpeg not found)` when ffmpeg is unavailable.
 */
'use strict';

const {spawn} = require('node:child_process');
const net = require('node:net');
const {setTimeout: delay} = require('node:timers/promises');

const {createBackdropFrame, createIdleCamera} = require('./fixtures');
const {
  CLIP_FPS,
  CLIP_SAMPLE_RATE,
  AAC_SAMPLES_PER_FRAME,
  resolveFfmpegBin,
  hasFfmpegAvailable,
  ensureCachedH264RtspClip,
} = require('./media-fixtures');

const LOOPBACK_HOST = '127.0.0.1';
const MS_PER_SEC = 1_000;
const RTP_VIDEO_CLOCK_HZ = 90_000;
const RTP_TICKS_PER_MS = 90;
const RTP_VERSION_BYTE = 0x80;
const RTP_MARKER_BIT = 0x80;
const RTP_PT_MASK = 0x7f;
const RTP_VIDEO_PT = 96;
const RTP_AUDIO_PT = 97;
const RTP_VIDEO_SSRC = 0x11223344;
const RTP_AUDIO_SSRC = 0x55667788;
const RTP_HEADER_BYTES = 12;
const RTSP_INTERLEAVED_MAGIC = 0x24;
const RTSP_INTERLEAVED_HDR_BYTES = 4;
const RTP_MTU_BYTES = 1_350;
const H264_FU_A_TYPE = 28;
const H264_NRI_MASK = 0xe0;
const H264_TYPE_MASK = 0x1f;
const H264_FU_START_BIT = 0x80;
const H264_FU_END_BIT = 0x40;
const AAC_AU_HEADER_BITS = 16;
const AAC_LEN_SHIFT = 3;
const AAC_LEN_MASK = 0xfff8;
const BASE_VIDEO_RTP_TS = 900_000;
const BASE_AUDIO_RTP_TS = 160_000;

const DEFAULT_PULL_TOTAL_FRAMES = 60;
const DEFAULT_PULL_CLIP_SEC = 5;
const DEFAULT_STALL_START_FRAME = 18;
const DEFAULT_STALL_END_FRAME = 36;
const DEFAULT_RESYNC_FRAME = 45;
const DEFAULT_RESYNC_SHIFT_MS = -800;
const SERVER_TICK_MS = 10;
const RTSP_EOF_GRACE_MS = 120;
const DECODER_SAFETY_KILL_MS = 4_500;
const LIVE_HOLD_MS = 60_000;

const DEFAULT_ENC_STEADY_FRAMES = 33;
const DEFAULT_ENC_PAUSE_MS = 540;
const DEFAULT_ENC_BURST_FRAMES = 3;
const DEFAULT_ENC_BURST_STEP_MS = 20;
const DEFAULT_ENC_TAIL_FRAMES = 6;
const ENC_HANDSHAKE_SKIP_FRAMES = 5;
const ENC_FAST_FORWARD_GAP_MAX_MS = 30;
const ENC_CLUMP_GAP_MAX_MS = 5;
const ENC_FLUSH_WAIT_MS = 250;
const ENC_EXIT_TIMEOUT_MS = 1_500;
const ENC_RECORD_READY_TIMEOUT_MS = 1_500;
const ENC_RECORD_SETTLE_MS = 25;
const DISTINCT_FRAME_VARIANTS = 4;
const VARIANT_LUMA_DELTA = 17;
const P99_QUANTILE = 0.99;

/**
 * Wraps a raw RTP packet in a 4-byte RFC 2326 TCP interleaved `$` frame.
 *
 * @param {number} channel - Interleaved channel ID (0 for video, 2 for audio).
 * @param {Buffer} rtpPacket - Complete RTP packet buffer.
 * @returns {Buffer}
 */
function wrapRtspInterleaved(channel, rtpPacket) {
  const hdr = Buffer.allocUnsafe(RTSP_INTERLEAVED_HDR_BYTES);
  hdr[0] = RTSP_INTERLEAVED_MAGIC;
  hdr[1] = channel & 0xff;
  hdr.writeUInt16BE(rtpPacket.length, 2);
  return Buffer.concat([hdr, rtpPacket]);
}

/**
 * Builds an RFC 3550 12-byte RTP header concatenated with payload.
 *
 * @param {{
 *   pt: number,
 *   seq: number,
 *   ts: number,
 *   ssrc: number,
 *   marker: boolean,
 *   payload: Buffer,
 * }} spec - RTP header fields and payload slice.
 * @returns {Buffer}
 */
function buildRtpPacket(spec) {
  const hdr = Buffer.allocUnsafe(RTP_HEADER_BYTES);
  hdr[0] = RTP_VERSION_BYTE;
  hdr[1] = (spec.marker ? RTP_MARKER_BIT : 0) | (spec.pt & RTP_PT_MASK);
  hdr.writeUInt16BE(spec.seq & 0xffff, 2);
  hdr.writeUInt32BE(spec.ts >>> 0, 4);
  hdr.writeUInt32BE(spec.ssrc >>> 0, 8);
  return Buffer.concat([hdr, spec.payload]);
}

/**
 * Packetizes one H.264 access unit (array of raw NAL buffers) into RFC 6184 single-NAL or FU-A interleaved frames.
 *
 * @param {ReadonlyArray<Buffer>} nals - Raw NAL buffers for one video frame.
 * @param {{ videoSeq: number, audioSeq: number }} seqState - Mutable sequence number state.
 * @param {number} ts90k - 90 kHz RTP timestamp.
 * @returns {Buffer}
 */
function packetizeH264AccessUnit(nals, seqState, ts90k) {
  /** @type {Buffer[]} */
  const chunks = [];
  for (let idx = 0; idx < nals.length; idx++) {
    const nal = nals[idx];
    const isLastNal = idx === nals.length - 1;
    if (nal.length <= RTP_MTU_BYTES) {
      chunks.push(
        wrapRtspInterleaved(
          0,
          buildRtpPacket({
            pt: RTP_VIDEO_PT,
            seq: seqState.videoSeq++,
            ts: ts90k,
            ssrc: RTP_VIDEO_SSRC,
            marker: isLastNal,
            payload: nal,
          })
        )
      );
      continue;
    }
    const nalHeader = nal[0];
    const fuIndicator = (nalHeader & H264_NRI_MASK) | H264_FU_A_TYPE;
    const nalType = nalHeader & H264_TYPE_MASK;
    let offset = 1;
    while (offset < nal.length) {
      const take = Math.min(RTP_MTU_BYTES - 2, nal.length - offset);
      const isStart = offset === 1;
      const isEnd = offset + take >= nal.length;
      const fuHeader = (isStart ? H264_FU_START_BIT : 0) | (isEnd ? H264_FU_END_BIT : 0) | nalType;
      const payload = Buffer.concat([Buffer.from([fuIndicator, fuHeader]), nal.subarray(offset, offset + take)]);
      chunks.push(
        wrapRtspInterleaved(
          0,
          buildRtpPacket({
            pt: RTP_VIDEO_PT,
            seq: seqState.videoSeq++,
            ts: ts90k,
            ssrc: RTP_VIDEO_SSRC,
            marker: isLastNal && isEnd,
            payload,
          })
        )
      );
      offset += take;
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Packetizes one raw AAC frame into an RFC 3640 `AAC-hbr` interleaved RTP frame on channel 2.
 *
 * @param {Buffer} rawAac - Raw AAC frame without ADTS header.
 * @param {{ videoSeq: number, audioSeq: number }} seqState - Mutable sequence number state.
 * @param {number} ts16k - 16 kHz RTP timestamp.
 * @returns {Buffer}
 */
function packetizeAacFrame(rawAac, seqState, ts16k) {
  const auHdr = Buffer.allocUnsafe(RTSP_INTERLEAVED_HDR_BYTES);
  auHdr.writeUInt16BE(AAC_AU_HEADER_BITS, 0);
  auHdr.writeUInt16BE((rawAac.length << AAC_LEN_SHIFT) & AAC_LEN_MASK, 2);
  return wrapRtspInterleaved(
    2,
    buildRtpPacket({
      pt: RTP_AUDIO_PT,
      seq: seqState.audioSeq++,
      ts: ts16k,
      ssrc: RTP_AUDIO_SSRC,
      marker: true,
      payload: Buffer.concat([auHdr, rawAac]),
    })
  );
}

/**
 * Computes max and p99 gap in milliseconds from an ordered list of frame timestamps.
 *
 * @param {readonly number[]} timestampsMs - Monotonic frame arrival timestamps in ms.
 * @returns {{ maxGapMs: number, p99GapMs: number, gaps: number[] }}
 */
function summarizeFrameGaps(timestampsMs) {
  /** @type {number[]} */
  const gaps = [];
  let maxGapMs = 0;
  for (let i = 1; i < timestampsMs.length; i++) {
    const gap = timestampsMs[i] - timestampsMs[i - 1];
    gaps.push(gap);
    if (gap > maxGapMs) {
      maxGapMs = gap;
    }
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * P99_QUANTILE));
  return {
    maxGapMs: Math.round(maxGapMs),
    p99GapMs: sorted.length > 0 ? Math.round(sorted[p99Idx]) : 0,
    gaps,
  };
}

/**
 * Listens a net.Server on an ephemeral loopback port and returns the bound port number.
 *
 * @param {import('node:net').Server} server - Unbound TCP server.
 * @returns {Promise<number>}
 */
function listenLoopbackEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK_HOST, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP AddressInfo for loopback server'));
        return;
      }
      resolve(addr.port);
    });
  });
}

/**
 * Resolves once a spawned child process closes or emits a spawn error.
 *
 * @param {import('node:child_process').ChildProcess} proc - Spawned child process.
 * @returns {Promise<void>}
 */
function waitForProcessClose(proc) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    proc.once('close', finish);
    proc.once('error', finish);
  });
}

/**
 * Runs PT-30: real-ffmpeg live RTSP pull decode across startup probe, Wi-Fi TCP stall/burst, and sub-2s
 * negative RTP timestamp resync.
 *
 * @param {{
 *   clipDurationSec?: number,
 *   totalFrames?: number,
 *   stallStartFrame?: number,
 *   stallEndFrame?: number,
 *   resyncFrame?: number,
 *   resyncShiftMs?: number,
 *   ffmpegBin?: string,
 *   cacheDir?: string,
 * }} [opts={}] - Optional frame counts, stall/resync schedule, binary, and media cache path.
 * @returns {Promise<Readonly<{
 *   status: 'ok'|'skipped',
 *   reason?: string,
 *   firstFrameMs?: number,
 *   maxGapMs?: number,
 *   p99GapMs?: number,
 *   framesOut?: number,
 *   expectedFrames?: number,
 *   burstDroppedFrames?: number,
 *   filterDroppedFrames?: number,
 *   standingQueueFrames?: number,
 * }>>}
 */
async function runRtspPullDecodeBenchmark(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  if (!hasFfmpegAvailable(ffmpegBin)) {
    return Object.freeze({status: 'skipped', reason: 'ffmpeg not found'});
  }

  const {LIVE_FPS} = require('../../../src/infra/config');
  const {
    buildScaleFilter,
    buildRtspDecoderArgs,
    attachDecoderStreams,
    handleDecodedRtspFrame,
  } = require('../../../src/media/decoder');
  const {pushFrameToEncoder, startMediaTickers, stopMediaTickers} = require('../../../src/media/encoder');

  const totalFrames = opts.totalFrames ?? DEFAULT_PULL_TOTAL_FRAMES;
  const stallStartFrame = opts.stallStartFrame ?? DEFAULT_STALL_START_FRAME;
  const stallEndFrame = opts.stallEndFrame ?? DEFAULT_STALL_END_FRAME;
  const resyncFrame = opts.resyncFrame ?? DEFAULT_RESYNC_FRAME;
  const resyncShiftTicks = Math.round(
    ((opts.resyncShiftMs ?? DEFAULT_RESYNC_SHIFT_MS) / MS_PER_SEC) * RTP_VIDEO_CLOCK_HZ
  );
  const clipDurationSec = Math.max(
    opts.clipDurationSec ?? DEFAULT_PULL_CLIP_SEC,
    Math.ceil(totalFrames / CLIP_FPS) + 1
  );

  const clip = ensureCachedH264RtspClip({
    ffmpegBin,
    cacheDir: opts.cacheDir,
    durationSec: clipDurationSec,
  });
  const videoSlice = clip.videoAus.slice(0, totalFrames);
  const audioTotal = Math.floor(((totalFrames / CLIP_FPS) * CLIP_SAMPLE_RATE) / AAC_SAMPLES_PER_FRAME);
  const audioSlice = clip.audioPayloads.slice(0, audioTotal);

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  /** @type {NodeJS.Timeout|null} */
  let streamTimer = null;

  const rtspServer = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    let reqBuf = '';

    sock.on('data', (chunk) => {
      let ascii = '';
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === RTSP_INTERLEAVED_MAGIC && i + RTSP_INTERLEAVED_HDR_BYTES <= chunk.length) {
          i += RTSP_INTERLEAVED_HDR_BYTES - 1 + chunk.readUInt16BE(i + 2);
          continue;
        }
        ascii += String.fromCharCode(chunk[i]);
      }
      reqBuf += ascii;
      while (reqBuf.includes('\r\n\r\n')) {
        const endIdx = reqBuf.indexOf('\r\n\r\n');
        const rawReq = reqBuf.slice(0, endIdx);
        reqBuf = reqBuf.slice(endIdx + RTSP_INTERLEAVED_HDR_BYTES);
        const lines = rawReq.split('\r\n');
        const [method, uri] = (lines[0] || '').split(' ');
        const cseqLine = lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1';
        const cseq = (cseqLine.split(':')[1] || '1').trim();

        if (method === 'OPTIONS') {
          sock.write(
            'RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nPublic: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN\r\n\r\n'
          );
        } else if (method === 'DESCRIBE') {
          const sprop = clip.sps.toString('base64') + ',' + clip.pps.toString('base64');
          const sdp = [
            'v=0',
            'o=- 0 0 IN IP4 127.0.0.1',
            's=PerfHomeBase3',
            'c=IN IP4 127.0.0.1',
            't=0 0',
            'm=video 0 RTP/AVP 96',
            'a=rtpmap:96 H264/90000',
            'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' + sprop,
            'a=control:trackID=0',
            'm=audio 0 RTP/AVP 97',
            'a=rtpmap:97 MPEG4-GENERIC/16000/1',
            'a=fmtp:97 streamtype=5;profile-level-id=1;mode=AAC-hbr;' +
              'sizelength=13;indexlength=3;indexdeltalength=3;config=1408',
            'a=control:trackID=1',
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
          const trLine = lines.find((l) => /^transport:/i.test(l)) || '';
          const interMatch = trLine.match(/interleaved=(\d+-\d+)/i);
          const inter = interMatch ? interMatch[1] : (uri || '').includes('trackID=1') ? '2-3' : '0-1';
          sock.write(
            'RTSP/1.0 200 OK\r\nCSeq: ' +
              cseq +
              '\r\nSession: 12345678\r\nTransport: RTP/AVP/TCP;unicast;interleaved=' +
              inter +
              '\r\n\r\n'
          );
        } else if (method === 'PLAY') {
          sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 12345678\r\nRTP-Info: url=' + uri + '\r\n\r\n');
          const playStart = performance.now();
          const seqState = {videoSeq: 1, audioSeq: 1};
          /** @type {Buffer[]} */
          const stalledVideo = [];
          let vIdx = 0;
          let aIdx = 0;
          streamTimer = setInterval(() => {
            if (sock.destroyed) {
              if (streamTimer) {
                clearInterval(streamTimer);
              }
              return;
            }
            const elapsedMs = performance.now() - playStart;
            const targetV = Math.min(videoSlice.length, Math.floor((elapsedMs * CLIP_FPS) / MS_PER_SEC) + 1);
            const inStallWindow = targetV > stallStartFrame && targetV <= stallEndFrame;
            while (vIdx < targetV) {
              const shiftTicks = vIdx >= resyncFrame ? resyncShiftTicks : 0;
              const ts90k = BASE_VIDEO_RTP_TS + Math.round((vIdx * RTP_VIDEO_CLOCK_HZ) / CLIP_FPS) + shiftTicks;
              const pkt = packetizeH264AccessUnit(videoSlice[vIdx], seqState, ts90k);
              const holding = vIdx >= stallStartFrame && vIdx < stallEndFrame && inStallWindow;
              vIdx++;
              if (holding) {
                stalledVideo.push(pkt);
              } else {
                while (stalledVideo.length > 0) {
                  const buffered = stalledVideo.shift();
                  if (buffered) {
                    sock.write(buffered);
                  }
                }
                sock.write(pkt);
              }
            }
            if (!inStallWindow && stalledVideo.length > 0) {
              while (stalledVideo.length > 0) {
                const buffered = stalledVideo.shift();
                if (buffered) {
                  sock.write(buffered);
                }
              }
            }

            const targetA = Math.min(
              audioSlice.length,
              Math.floor((elapsedMs * CLIP_SAMPLE_RATE) / (MS_PER_SEC * AAC_SAMPLES_PER_FRAME)) + 1
            );
            while (aIdx < targetA) {
              const ts16k = BASE_AUDIO_RTP_TS + aIdx * AAC_SAMPLES_PER_FRAME;
              sock.write(packetizeAacFrame(audioSlice[aIdx], seqState, ts16k));
              aIdx++;
            }

            const totalMediaMs = (videoSlice.length * MS_PER_SEC) / CLIP_FPS;
            if (
              vIdx >= videoSlice.length &&
              aIdx >= audioSlice.length &&
              elapsedMs >= totalMediaMs + RTSP_EOF_GRACE_MS
            ) {
              if (streamTimer) {
                clearInterval(streamTimer);
                streamTimer = null;
              }
              sock.end();
            }
          }, SERVER_TICK_MS);
          streamTimer.unref();
        } else if (method === 'TEARDOWN') {
          sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\n\r\n');
          sock.end();
        }
      }
    });
  });

  const port = await listenLoopbackEphemeral(rtspServer);
  const rtspUrl = 'rtsp://' + LOOPBACK_HOST + ':' + port + '/live0';

  /** @type {number[]} */
  const encodedDistinctTimesMs = [];
  /** @type {Buffer|null} */
  let lastWrittenFrame = null;
  let t0 = 0;

  const idle = createIdleCamera({
    mode: 'rtsp',
    theme: 'minimal',
    attachEncoder: false,
    extraConfig: {card_show_on_live: false},
  });
  const cam = idle.cam;
  const videoSink = {
    writable: true,
    writableNeedDrain: false,
    write: (/** @type {Uint8Array} */ chunk) => {
      if (cam.getSession().hasGotVideo()) {
        const bufView = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (!lastWrittenFrame || !lastWrittenFrame.equals(bufView)) {
          lastWrittenFrame = Buffer.from(bufView);
          encodedDistinctTimesMs.push(performance.now() - t0);
        }
      }
      return true;
    },
    on() {},
    once() {},
    end() {},
  };
  const audioSink = {
    writable: true,
    writableNeedDrain: false,
    write: () => true,
    on() {},
    once() {},
    end() {},
  };
  const trackingEncoder = /** @type {import('node:child_process').ChildProcess} */ (
    /** @type {unknown} */ ({
      pid: undefined,
      exitCode: 0,
      killed: true,
      stdin: videoSink,
      stdio: [videoSink, null, null, audioSink],
      kill: () => true,
      on() {
        return this;
      },
      once() {
        return this;
      },
      removeListener() {
        return this;
      },
    })
  );

  const wakeAt = Date.now();
  cam.attachEncoder(trackingEncoder, wakeAt);
  cam.beginRtspWakeSession(wakeAt);
  cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: LIVE_HOLD_MS});
  const sessionId = cam.getSession().getId();

  startMediaTickers([cam]);

  let decodedFrames = 0;
  let firstDecodedMs = -1;
  let standingQueueFrames = 0;
  let sampledStandingQueue = false;

  const decArgs = [...buildRtspDecoderArgs(rtspUrl, buildScaleFilter(false))];
  t0 = performance.now();
  const dec = spawn(ffmpegBin, decArgs, {stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe']});
  cam.getSession().getDecoder().attach(dec, Date.now());

  attachDecoderStreams(cam, dec, {
    sessionId,
    onCompleteFrame: (buf, now) => {
      if (firstDecodedMs < 0) {
        firstDecodedMs = performance.now() - t0;
      }
      decodedFrames++;
      handleDecodedRtspFrame(cam, buf, now);
      if (!sampledStandingQueue && decodedFrames === stallStartFrame) {
        standingQueueFrames = cam.getFrames().getBufferedLiveFrameCount();
        sampledStandingQueue = true;
      }
    },
  });

  const killSafety = setTimeout(() => {
    try {
      dec.kill('SIGKILL');
    } catch (err) {
      // Ignore kill errors after normal exit.
    }
  }, DECODER_SAFETY_KILL_MS);
  killSafety.unref();

  try {
    await waitForProcessClose(dec);
    // Allow videoTicker to drain any remaining queued live frames for one final cycle.
    const drainUntil = Date.now() + MS_PER_SEC;
    let drainNow = Date.now();
    while (cam.getFrames().getBufferedLiveFrameCount() > 0 && drainNow < drainUntil) {
      drainNow += Math.round(MS_PER_SEC / LIVE_FPS);
      pushFrameToEncoder(cam, drainNow);
    }

    const burstDroppedFrames = cam.getSession().toStatusSummary(Date.now()).dropped_frames;
    const filterDroppedFrames = Math.max(0, videoSlice.length - decodedFrames);
    const gapSummary = summarizeFrameGaps(encodedDistinctTimesMs);
    if (!sampledStandingQueue) {
      standingQueueFrames = cam.getFrames().getBufferedLiveFrameCount();
    }

    return Object.freeze({
      status: 'ok',
      firstFrameMs: Math.round(firstDecodedMs),
      maxGapMs: gapSummary.maxGapMs,
      p99GapMs: gapSummary.p99GapMs,
      framesOut: encodedDistinctTimesMs.length,
      expectedFrames: videoSlice.length,
      burstDroppedFrames,
      filterDroppedFrames,
      standingQueueFrames,
    });
  } finally {
    clearTimeout(killSafety);
    stopMediaTickers();
    if (streamTimer) {
      clearInterval(streamTimer);
    }
    for (const sock of sockets) {
      sock.destroy();
    }
    rtspServer.close();
    cam.terminateSession(Date.now(), 'perf rtsp decode complete');
  }
}

/**
 * Runs PT-31: real-ffmpeg persistent RTSP encoder pacing + 64ms audio mux jitter against a loopback RTSP
 * ANNOUNCE/SETUP/RECORD sink.
 *
 * @param {{
 *   steadyFrames?: number,
 *   pauseMs?: number,
 *   burstFrames?: number,
 *   tailFrames?: number,
 *   ffmpegBin?: string,
 * }} [opts={}] - Optional frame count, heartbeat pause duration, and ffmpeg binary overrides.
 * @returns {Promise<Readonly<{
 *   status: 'ok'|'skipped',
 *   reason?: string,
 *   firstFrameMs?: number,
 *   maxSteadyGapMs?: number,
 *   maxGapMs?: number,
 *   p99GapMs?: number,
 *   rtpStepJitterMs?: number,
 *   fastForwardFrames?: number,
 *   clumpedFrames?: number,
 *   nonMonotonicDtsCount?: number,
 *   framesOut?: number,
 * }>>}
 */
async function runRtspEncoderPacingBenchmark(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  if (!hasFfmpegAvailable(ffmpegBin)) {
    return Object.freeze({status: 'skipped', reason: 'ffmpeg not found'});
  }

  const {LIVE_FPS, AUDIO_CHUNK, SILENCE} = require('../../../src/infra/config');
  const {DEFAULT_LIVE_FRAME_PACE_MS} = require('../../../src/domain/camera/frame-pipeline');
  const {handleDecodedRtspFrame} = require('../../../src/media/decoder');
  const {
    buildEncoderArgs,
    pushFrameToEncoder,
    startMediaTickers,
    stopMediaTickers,
  } = require('../../../src/media/encoder');

  const steadyFrames = opts.steadyFrames ?? DEFAULT_ENC_STEADY_FRAMES;
  const pauseMs = opts.pauseMs ?? DEFAULT_ENC_PAUSE_MS;
  const burstFrames = opts.burstFrames ?? DEFAULT_ENC_BURST_FRAMES;
  const tailFrames = opts.tailFrames ?? DEFAULT_ENC_TAIL_FRAMES;

  /** @type {Array<{ wallMs: number, rtpTs: number }>} */
  const receivedVideo = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  let t0 = 0;
  let markRecordReady = () => {};
  const recordReady = new Promise((resolve) => {
    markRecordReady = () => resolve(undefined);
  });

  const sinkServer = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let videoChannel = 0;

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (buf[0] === RTSP_INTERLEAVED_MAGIC) {
          if (buf.length < RTSP_INTERLEAVED_HDR_BYTES) {
            break;
          }
          const channel = buf[1];
          const pktLen = buf.readUInt16BE(2);
          if (buf.length < RTSP_INTERLEAVED_HDR_BYTES + pktLen) {
            break;
          }
          const rtp = buf.subarray(RTSP_INTERLEAVED_HDR_BYTES, RTSP_INTERLEAVED_HDR_BYTES + pktLen);
          buf = buf.subarray(RTSP_INTERLEAVED_HDR_BYTES + pktLen);
          if (channel === videoChannel && rtp.length >= RTP_HEADER_BYTES && (rtp[1] & RTP_MARKER_BIT) !== 0) {
            receivedVideo.push({
              wallMs: performance.now() - t0,
              rtpTs: rtp.readUInt32BE(4),
            });
          }
        } else {
          const hdrEnd = buf.indexOf('\r\n\r\n');
          if (hdrEnd < 0) {
            break;
          }
          const headStr = buf.subarray(0, hdrEnd).toString('utf8');
          const lines = headStr.split('\r\n');
          const [method, uri] = (lines[0] || '').split(' ');
          const cseqLine = lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1';
          const cseq = (cseqLine.split(':')[1] || '1').trim();
          const clLine = lines.find((l) => /^content-length:/i.test(l));
          const contentLen = clLine ? Number((clLine.split(':')[1] || '0').trim()) : 0;
          if (buf.length < hdrEnd + RTSP_INTERLEAVED_HDR_BYTES + contentLen) {
            break;
          }
          buf = buf.subarray(hdrEnd + RTSP_INTERLEAVED_HDR_BYTES + contentLen);

          if (method === 'OPTIONS') {
            sock.write(
              'RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nPublic: OPTIONS, ANNOUNCE, SETUP, RECORD, TEARDOWN\r\n\r\n'
            );
          } else if (method === 'ANNOUNCE' || method === 'RECORD' || method === 'TEARDOWN') {
            sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 87654321\r\n\r\n');
            if (method === 'RECORD') {
              markRecordReady();
            } else if (method === 'TEARDOWN') {
              sock.end();
            }
          } else if (method === 'SETUP') {
            const trLine = lines.find((l) => /^transport:/i.test(l)) || '';
            const interMatch = trLine.match(/interleaved=(\d+-\d+)/i);
            const inter = interMatch ? interMatch[1] : '0-1';
            if ((uri || '').includes('streamid=0')) {
              videoChannel = Number(inter.split('-')[0]);
            }
            sock.write(
              'RTSP/1.0 200 OK\r\nCSeq: ' +
                cseq +
                '\r\nSession: 87654321\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                inter +
                '\r\n\r\n'
            );
          }
        }
      }
    });
  });

  const sinkPort = await listenLoopbackEphemeral(sinkServer);
  const idle = createIdleCamera({
    mode: 'rtsp',
    theme: 'minimal',
    attachEncoder: false,
    extraConfig: {card_show_on_live: false},
  });
  const cam = idle.cam;

  /** @type {Buffer[]} */
  const distinctFrames = [];
  for (let v = 0; v < DISTINCT_FRAME_VARIANTS; v++) {
    const base = createBackdropFrame();
    const shifted = Buffer.from(base);
    for (let k = 0; k < shifted.length; k += 257) {
      shifted[k] = (shifted[k] + v * VARIANT_LUMA_DELTA) & 0xff;
    }
    distinctFrames.push(shifted);
  }

  const encArgs = [...buildEncoderArgs(cam, '')];
  encArgs[encArgs.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/' + cam.getName();

  t0 = performance.now();
  const enc = spawn(ffmpegBin, encArgs, {stdio: ['pipe', 'ignore', 'pipe', 'pipe']});
  let encStderr = '';
  if (enc.stderr) {
    enc.stderr.on('data', (chunk) => {
      encStderr += String(chunk);
    });
  }
  if (enc.stdin) {
    enc.stdin.on('error', () => {});
    enc.stdin.on('drain', () => {
      const drainNow = Date.now();
      if (cam.shouldDrainEncoderOnReady(drainNow, DEFAULT_LIVE_FRAME_PACE_MS)) {
        pushFrameToEncoder(cam, drainNow);
      }
    });
  }
  const audioStdin = enc.stdio[3];
  if (audioStdin && 'on' in audioStdin && typeof audioStdin.on === 'function') {
    audioStdin.on('error', () => {});
  }

  const startWall = Date.now();
  cam.attachEncoder(enc, startWall);
  pushFrameToEncoder(cam, startWall);
  cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
  startMediaTickers([cam]);

  // Build deterministic relative arrival schedule (ms from feedStart):
  //   1. steadyFrames at exact 15.00 fps ([67, 67, 66] ms)
  //   2. pauseMs source gap (> 200ms LIVE_HEARTBEAT_WRITE_MS)
  //   3. burstFrames arriving 20ms apart + tailFrames at 15.00 fps
  /** @type {number[]} */
  const scheduleOffsetsMs = [];
  for (let i = 0; i < steadyFrames; i++) {
    scheduleOffsetsMs.push(Math.round((i * MS_PER_SEC) / LIVE_FPS));
  }
  const lastSteadyMs = scheduleOffsetsMs[scheduleOffsetsMs.length - 1] || 0;
  const resumeBaseMs = lastSteadyMs + pauseMs;
  for (let b = 0; b < burstFrames; b++) {
    scheduleOffsetsMs.push(resumeBaseMs + b * DEFAULT_ENC_BURST_STEP_MS);
  }
  const tailBaseMs = resumeBaseMs + burstFrames * DEFAULT_ENC_BURST_STEP_MS;
  for (let tIdx = 1; tIdx <= tailFrames; tIdx++) {
    scheduleOffsetsMs.push(tailBaseMs + Math.round((tIdx * MS_PER_SEC) / LIVE_FPS));
  }

  try {
    await Promise.race([recordReady, delay(ENC_RECORD_READY_TIMEOUT_MS)]);
    await delay(ENC_RECORD_SETTLE_MS);
    const wakeWall = Date.now();
    cam.beginRtspWakeSession(wakeWall);
    cam.applyMotionTrigger(wakeWall, {reason: 'motion detected', ms: LIVE_HOLD_MS});

    const feedStart = performance.now();
    await new Promise((resolve) => {
      let cursor = 0;
      const runNext = () => {
        if (cursor >= scheduleOffsetsMs.length) {
          const flushTimer = setTimeout(() => resolve(undefined), ENC_FLUSH_WAIT_MS);
          flushTimer.unref();
          return;
        }
        const elapsed = performance.now() - feedStart;
        while (cursor < scheduleOffsetsMs.length && scheduleOffsetsMs[cursor] <= elapsed + 1) {
          const frameBuf = distinctFrames[cursor % distinctFrames.length];
          handleDecodedRtspFrame(cam, frameBuf, Date.now());
          cursor++;
        }
        if (cursor >= scheduleOffsetsMs.length) {
          const flushTimer = setTimeout(() => resolve(undefined), ENC_FLUSH_WAIT_MS);
          flushTimer.unref();
          return;
        }
        const waitMs = Math.max(1, Math.round(scheduleOffsetsMs[cursor] - (performance.now() - feedStart)));
        const nextTimer = setTimeout(runNext, waitMs);
        nextTimer.unref();
      };
      runNext();
    });

    stopMediaTickers();
    if (enc.stdin) {
      enc.stdin.end();
    }
    if (audioStdin && 'end' in audioStdin && typeof audioStdin.end === 'function') {
      audioStdin.end();
    }

    const killTimer = setTimeout(() => {
      try {
        enc.kill('SIGKILL');
      } catch (err) {
        // Ignore post-exit kill errors.
      }
    }, ENC_EXIT_TIMEOUT_MS);
    killTimer.unref();
    await waitForProcessClose(enc);
    clearTimeout(killTimer);

    const firstFrameMs = Math.round(receivedVideo[0]?.wallMs ?? -1);
    const postHandshake = receivedVideo.slice(ENC_HANDSHAKE_SKIP_FRAMES);
    const steadyEndIdx = Math.min(postHandshake.length, Math.max(2, steadyFrames - ENC_HANDSHAKE_SKIP_FRAMES - 2));
    const steadySlice = postHandshake.slice(0, steadyEndIdx);

    const steadyGaps = summarizeFrameGaps(steadySlice.map((f) => f.wallMs));
    const fullGaps = summarizeFrameGaps(postHandshake.map((f) => f.wallMs));

    const targetFrameMs = MS_PER_SEC / LIVE_FPS;
    let maxRtpJitterMs = 0;
    for (let i = 1; i < steadySlice.length; i++) {
      const rtpDeltaTicks = (steadySlice[i].rtpTs - steadySlice[i - 1].rtpTs) >>> 0;
      const rtpDeltaMs = rtpDeltaTicks / RTP_TICKS_PER_MS;
      const jitterMs = Math.abs(rtpDeltaMs - targetFrameMs);
      if (jitterMs > maxRtpJitterMs) {
        maxRtpJitterMs = jitterMs;
      }
    }

    const fastForwardFrames = steadyGaps.gaps.filter((gap) => gap < ENC_FAST_FORWARD_GAP_MAX_MS).length;
    const clumpedFrames = steadyGaps.gaps.filter((gap) => gap <= ENC_CLUMP_GAP_MAX_MS).length;
    const dtsMatches = encStderr.match(/Non-monotonic DTS/gi);
    const nonMonotonicDtsCount = dtsMatches ? dtsMatches.length : 0;

    return Object.freeze({
      status: 'ok',
      firstFrameMs,
      maxSteadyGapMs: steadyGaps.maxGapMs,
      maxGapMs: fullGaps.maxGapMs,
      p99GapMs: steadyGaps.p99GapMs,
      rtpStepJitterMs: Math.round(maxRtpJitterMs),
      fastForwardFrames,
      clumpedFrames,
      nonMonotonicDtsCount,
      framesOut: receivedVideo.length,
    });
  } finally {
    stopMediaTickers();
    try {
      enc.kill('SIGKILL');
    } catch (err) {
      // Ignore post-exit kill errors.
    }
    for (const sock of sockets) {
      sock.destroy();
    }
    sinkServer.close();
    cam.terminateSession(Date.now(), 'perf encoder pacing complete');
  }
}

module.exports = {
  runRtspPullDecodeBenchmark,
  runRtspEncoderPacingBenchmark,
};
