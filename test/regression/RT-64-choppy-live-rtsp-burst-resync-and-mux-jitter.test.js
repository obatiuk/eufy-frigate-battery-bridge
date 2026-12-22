// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-64: Choppy Live RTSP Burst Drops, Sub-2s RTCP Resync Drops & AAC Mux Clumping.
 */
'use strict';

const {execFileSync, spawn, spawnSync} = require('node:child_process');
const net = require('node:net');
const {afterEach, describe, it, mock} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO_CHUNK, AUDIO_TICK, FRAME, LIVE_FPS, SILENCE} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {MAX_LIVE_BURST_FRAMES} = require('../../src/domain/camera/frame-pipeline');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {
  attachDecoderStreams,
  buildRtspDecoderArgs,
  buildScaleFilter,
  configureDecoderHooks,
  handleDecodedRtspFrame,
} = require('../../src/media/decoder');
const {
  buildEncoderArgs,
  configureEncoderHooks,
  pushFrameToEncoder,
  stopMediaTickers,
} = require('../../src/media/encoder');

const LOOPBACK_HOST = '127.0.0.1';
const RTP_MAGIC = 0x24;
const RTP_MARKER = 0x80;
const RTP_HDR_BYTES = 12;
const INTERLEAVED_HDR_BYTES = 4;
const H264_TYPE_MASK = 0x1f;
const H264_SLICE = 1;
const H264_IDR = 5;
const H264_SPS = 7;
const H264_PPS = 8;
const H264_FU_A = 28;
const RTP_MTU = 1350;
const BASE_VIDEO_RTP_TS = 900_000;
const BASE_AUDIO_RTP_TS = 160_000;
const MAX_EXEC_BUF_BYTES = 16 * 1024 * 1024;

afterEach(() => {
  stopMediaTickers();
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  configureEncoderHooks({spawn: null});
});

/**
 * Splits an Annex-B H.264 stream (encoded with slices=1) into SPS, PPS, and per-frame NAL arrays.
 *
 * @param {Buffer} buf - Raw Annex-B H.264 buffer.
 * @returns {{ sps: Buffer, pps: Buffer, aus: Buffer[][] }}
 */
function parseH264SingleSliceStream(buf) {
  /** @type {Array<{ start: number, hdr: number }>} */
  const nals = [];
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      nals.push({start: i, hdr: i + 3});
      i += 2;
    } else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      nals.push({start: i, hdr: i + 4});
      i += 3;
    }
  }
  let sps = Buffer.alloc(0);
  let pps = Buffer.alloc(0);
  /** @type {Buffer[][]} */
  const aus = [];
  /** @type {Buffer[]} */
  let cur = [];
  for (let idx = 0; idx < nals.length; idx++) {
    const end = idx + 1 < nals.length ? nals[idx + 1].start : buf.length;
    const raw = buf.subarray(nals[idx].hdr, end);
    const t = raw[0] & H264_TYPE_MASK;
    if (t === H264_SPS && sps.length === 0) {
      sps = raw;
    } else if (t === H264_PPS && pps.length === 0) {
      pps = raw;
    }
    cur.push(raw);
    if (t === H264_SLICE || t === H264_IDR) {
      aus.push(cur);
      cur = [];
    }
  }
  return {sps, pps, aus};
}

/**
 * Splits ADTS AAC stream into raw AAC frame payloads without ADTS headers.
 *
 * @param {Buffer} buf - Raw ADTS stream.
 * @returns {Buffer[]}
 */
function parseAdtsPayloads(buf) {
  /** @type {Buffer[]} */
  const out = [];
  let off = 0;
  while (off + 7 <= buf.length) {
    const hdrLen = (buf[off + 1] & 0x01) === 0 ? 9 : 7;
    const len = ((buf[off + 3] & 0x03) << 11) | (buf[off + 4] << 3) | ((buf[off + 5] >> 5) & 0x07);
    if (len < hdrLen || off + len > buf.length) {
      break;
    }
    out.push(buf.subarray(off + hdrLen, off + len));
    off += len;
  }
  return out;
}

/**
 * Wraps an RTP packet inside a 4-byte TCP interleaved frame.
 *
 * @param {number} ch - Interleaved channel.
 * @param {number} pt - Payload type.
 * @param {number} seq - RTP sequence number.
 * @param {number} ts - RTP timestamp.
 * @param {boolean} marker - RTP marker bit.
 * @param {Buffer} payload - RTP payload.
 * @returns {Buffer}
 */
function buildInterleavedRtp(ch, pt, seq, ts, marker, payload) {
  const hdr = Buffer.allocUnsafe(INTERLEAVED_HDR_BYTES + RTP_HDR_BYTES);
  hdr[0] = RTP_MAGIC;
  hdr[1] = ch & 0xff;
  hdr.writeUInt16BE(RTP_HDR_BYTES + payload.length, 2);
  hdr[4] = 0x80;
  hdr[5] = (marker ? RTP_MARKER : 0) | (pt & 0x7f);
  hdr.writeUInt16BE(seq & 0xffff, 6);
  hdr.writeUInt32BE(ts >>> 0, 8);
  hdr.writeUInt32BE(ch === 0 ? 0x11223344 : 0x55667788, 12);
  return Buffer.concat([hdr, payload]);
}

/**
 * Packetizes one H.264 access unit into RFC 6184 interleaved TCP RTP packets.
 *
 * @param {Buffer[]} nals - NAL units for one frame.
 * @param {{ v: number, a: number }} seq - Sequence state.
 * @param {number} ts90k - 90 kHz RTP timestamp.
 * @returns {Buffer}
 */
function packetizeH264Au(nals, seq, ts90k) {
  /** @type {Buffer[]} */
  const parts = [];
  for (let i = 0; i < nals.length; i++) {
    const nal = nals[i];
    const lastNal = i === nals.length - 1;
    if (nal.length <= RTP_MTU) {
      parts.push(buildInterleavedRtp(0, 96, seq.v++, ts90k, lastNal, nal));
      continue;
    }
    const fuInd = (nal[0] & 0xe0) | H264_FU_A;
    const nalType = nal[0] & H264_TYPE_MASK;
    let off = 1;
    while (off < nal.length) {
      const take = Math.min(RTP_MTU - 2, nal.length - off);
      const fuHdr = (off === 1 ? 0x80 : 0) | (off + take >= nal.length ? 0x40 : 0) | nalType;
      const body = Buffer.concat([Buffer.from([fuInd, fuHdr]), nal.subarray(off, off + take)]);
      parts.push(buildInterleavedRtp(0, 96, seq.v++, ts90k, lastNal && off + take >= nal.length, body));
      off += take;
    }
  }
  return Buffer.concat(parts);
}

/**
 * Listens a server on 127.0.0.1:0 and resolves its bound port.
 *
 * @param {import('node:net').Server} srv - TCP server.
 * @returns {Promise<number>}
 */
function listenEphemeral(srv) {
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

describe('RT-64: Choppy Live RTSP Burst Drops, Sub-2s RTCP Resync Drops & AAC Mux Clumping', () => {
  it(
    'RT-64: drains RTSP startup and Wi-Fi bursts without head drops, catches up to <=1 queued frame, ' +
      'and survives sub-2s backward RTP resyncs',
    async () => {
      // Regression RT-64: (1) buildRtspDecoderArgs buffered 1.0s (-analyzeduration 1000000) and dumped ~15 frames at
      // start while MAX_LIVE_BURST_FRAMES=12 and evict-before-drain dropped frames on 15-20 frame Wi-Fi TCP stalls and
      // left liveFrames permanently full; (2) buildRtspVideoFilter dropped 0.1-1.99s of frames when RTCP Sender Reports
      // shifted PTS backward by <2s; (3) 30 fps RTSP streams must still be decimated to <= LIVE_FPS.
      assert.equal(
        MAX_LIVE_BURST_FRAMES >= 45,
        true,
        'MAX_LIVE_BURST_FRAMES must hold at least 3s (45 frames) of Wi-Fi TCP retransmission burst'
      );

      // Part A: In-memory 20-frame Wi-Fi TCP burst + 20 steady 15.00 fps arrivals + out-of-phase 67ms ticker ticks
      // must drop 0 frames inside the 45-frame FIFO (without 50 fps sprints) and drain cleanly once arrivals pause.
      const memCam = new Camera(
        {serial: 'T8161T0000640001', name: 'rtsp_burst_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      let memWrites = 0;
      memCam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write() {
              memWrites++;
              return true;
            },
          },
        },
        10_000
      );
      memCam.beginRtspWakeSession(10_000);
      memCam.applyMotionTrigger(10_000, {reason: 'motion detected', ms: 60_000});

      const sampleFrame = Buffer.alloc(FRAME, 0x55);
      // 20-frame Wi-Fi TCP burst (1ms apart)
      for (let b = 0; b < 20; b++) {
        sampleFrame[0] = b;
        handleDecodedRtspFrame(memCam, sampleFrame, 11_000 + b);
      }
      // 20 steady 15.00 fps frames ([67, 67, 66] ms) interleaved with out-of-phase 15.00 fps ticker ticks (+25ms)
      const steadyStart = 11_067;
      for (let s = 0; s < 20; s++) {
        const arrivalNow = steadyStart + Math.round((s * 200) / 3);
        sampleFrame[0] = 40 + s;
        handleDecodedRtspFrame(memCam, sampleFrame, arrivalNow);
        pushFrameToEncoder(memCam, arrivalNow + 25);
      }
      assert.equal(memCam.toStatusSummary(steadyStart + 1400).session.dropped_frames, 0, '20-frame burst must drop 0');
      // Drain remaining burst FIFO cushion at steady 15.00 fps once burst arrivals complete
      for (let d = 0; d < 20; d++) {
        pushFrameToEncoder(memCam, steadyStart + 1400 + Math.round((d * 200) / 3));
      }
      const memSummary = memCam.toStatusSummary(steadyStart + 2800);
      assert.equal(memSummary.session.dropped_frames, 0, '20-frame Wi-Fi burst must drop 0 frames');
      assert.equal(
        memSummary.session.queued_live_frames <= 1,
        true,
        '15.00 fps steady drain must empty burst backlog back to <=1 frame, got ' +
          memSummary.session.queued_live_frames
      );
      assert.equal(memWrites >= 39, true, 'All burst + steady frames must be forwarded to encoder');

      // Part B: Real FFmpeg loopback RTSP pull decode with 15-frame Wi-Fi stall/burst + -0.8s backward RTP resync,
      // plus 30 fps -> 15 fps VFR decimation check.
      const h264Raw = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=640x360:rate=15:duration=3',
          '-pix_fmt',
          'yuv420p',
          '-threads',
          '1',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-bf',
          '0',
          '-x264-params',
          'keyint=15:min-keyint=15:scenecut=0:slices=1',
          '-f',
          'h264',
          'pipe:1',
        ],
        {maxBuffer: MAX_EXEC_BUF_BYTES}
      );
      const aacRaw = execFileSync(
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
          '16k',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-f',
          'adts',
          'pipe:1',
        ],
        {maxBuffer: MAX_EXEC_BUF_BYTES}
      );

      const {sps, pps, aus} = parseH264SingleSliceStream(h264Raw);
      const aacPayloads = parseAdtsPayloads(aacRaw);
      const totalFrames = 36;
      const videoSlice = aus.slice(0, totalFrames);
      const audioSlice = aacPayloads.slice(0, 36);

      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      /** @type {NodeJS.Timeout|null} */
      let feedTimer = null;

      const rtspServer = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('error', () => {});
        let reqBuf = '';
        sock.on('data', (chunk) => {
          let ascii = '';
          for (let i = 0; i < chunk.length; i++) {
            if (chunk[i] === RTP_MAGIC && i + 4 <= chunk.length) {
              i += 3 + chunk.readUInt16BE(i + 2);
              continue;
            }
            ascii += String.fromCharCode(chunk[i]);
          }
          reqBuf += ascii;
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
                's=RT64',
                'c=IN IP4 127.0.0.1',
                't=0 0',
                'm=video 0 RTP/AVP 96',
                'a=rtpmap:96 H264/90000',
                'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' +
                  sps.toString('base64') +
                  ',' +
                  pps.toString('base64'),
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
              const tr = head.find((l) => /^transport:/i.test(l)) || '';
              const m = tr.match(/interleaved=(\d+-\d+)/i);
              const inter = m ? m[1] : (uri || '').includes('trackID=1') ? '2-3' : '0-1';
              sock.write(
                'RTSP/1.0 200 OK\r\nCSeq: ' +
                  cseq +
                  '\r\nSession: 1\r\nTransport: RTP/AVP/TCP;unicast;interleaved=' +
                  inter +
                  '\r\n\r\n'
              );
            } else if (method === 'PLAY') {
              sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\nRTP-Info: url=' + uri + '\r\n\r\n');
              const start = performance.now();
              const seq = {v: 1, a: 1};
              /** @type {Buffer[]} */
              const held = [];
              let vIdx = 0;
              let aIdx = 0;
              feedTimer = setInterval(() => {
                if (sock.destroyed) {
                  if (feedTimer) {
                    clearInterval(feedTimer);
                  }
                  return;
                }
                const elapsed = performance.now() - start;
                const targetV = Math.min(videoSlice.length, Math.floor((elapsed * 15) / 1000) + 1);
                const stalling = targetV > 8 && targetV <= 22;
                while (vIdx < targetV) {
                  // At frame 26, shift RTP clock backward by -0.8s (-72,000 ticks at 90 kHz).
                  const shift = vIdx >= 26 ? -72_000 : 0;
                  const ts90k = BASE_VIDEO_RTP_TS + vIdx * 6000 + shift;
                  const pkt = packetizeH264Au(videoSlice[vIdx], seq, ts90k);
                  const holdThis = vIdx >= 8 && vIdx < 22 && stalling;
                  vIdx++;
                  if (holdThis) {
                    held.push(pkt);
                  } else {
                    while (held.length > 0) {
                      const nextHeld = held.shift();
                      if (nextHeld) {
                        sock.write(nextHeld);
                      }
                    }
                    sock.write(pkt);
                  }
                }
                if (!stalling && held.length > 0) {
                  while (held.length > 0) {
                    const nextHeld = held.shift();
                    if (nextHeld) {
                      sock.write(nextHeld);
                    }
                  }
                }
                const targetA = Math.min(audioSlice.length, Math.floor((elapsed * 16000) / (1000 * 1024)) + 1);
                while (aIdx < targetA) {
                  const auHdr = Buffer.allocUnsafe(4);
                  auHdr.writeUInt16BE(16, 0);
                  auHdr.writeUInt16BE((audioSlice[aIdx].length << 3) & 0xfff8, 2);
                  sock.write(
                    buildInterleavedRtp(
                      2,
                      97,
                      seq.a++,
                      BASE_AUDIO_RTP_TS + aIdx * 1024,
                      true,
                      Buffer.concat([auHdr, audioSlice[aIdx]])
                    )
                  );
                  aIdx++;
                }
                if (vIdx >= videoSlice.length && elapsed >= 2500) {
                  if (feedTimer) {
                    clearInterval(feedTimer);
                    feedTimer = null;
                  }
                  sock.end();
                }
              }, 10);
              feedTimer.unref();
            }
          }
        });
      });

      const port = await listenEphemeral(rtspServer);
      const liveCam = new Camera(
        {serial: 'T8161T0000640002', name: 'rtsp_pull_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x30), lastSeen: '12:00'},
        renderCameraCards
      );
      liveCam.attachEncoder({stdin: {writable: true, writableNeedDrain: false, write: () => true}}, Date.now());
      liveCam.beginRtspWakeSession(Date.now());
      const sid = liveCam.getSession().getId();

      const decArgs = [
        ...buildRtspDecoderArgs('rtsp://' + LOOPBACK_HOST + ':' + port + '/live0', buildScaleFilter(false)),
      ];
      const tSpawn = performance.now();
      const dec = spawn('ffmpeg', decArgs, {stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe']});
      liveCam.getSession().getDecoder().attach(dec, Date.now());

      let decodedCount = 0;
      let firstFrameMs = -1;
      attachDecoderStreams(liveCam, dec, {
        sessionId: sid,
        onCompleteFrame: (buf, now) => {
          if (firstFrameMs < 0) {
            firstFrameMs = performance.now() - tSpawn;
          }
          decodedCount++;
          handleDecodedRtspFrame(liveCam, buf, now);
        },
      });

      const ticker = setInterval(() => pushFrameToEncoder(liveCam, Date.now()), Math.round(1000 / LIVE_FPS));
      ticker.unref();

      try {
        const deadline = Date.now() + 5000;
        while (dec.exitCode === null && dec.signalCode === null && Date.now() < deadline) {
          await delay(25);
        }
        assert.equal(
          firstFrameMs >= 0 && firstFrameMs < 750,
          true,
          'RTSP pull decoder must emit Frame 0 in <750ms without a 1.0s analyzeduration stall, got ' + firstFrameMs
        );
        assert.equal(
          decodedCount,
          totalFrames,
          'buildRtspVideoFilter must resync on -0.8s backward RTP shift without dropping frames, got ' +
            decodedCount +
            '/' +
            totalFrames
        );
        assert.equal(
          liveCam.toStatusSummary().session.dropped_frames,
          0,
          '15-frame Wi-Fi TCP burst must be absorbed with 0 dropped live frames'
        );

        // Verify 30 fps input is still decimated to LIVE_FPS (15 frames over 1s) by buildRtspDecoderArgs -vf.
        const probeArgs = buildRtspDecoderArgs('rtsp://127.0.0.1/probe', 'scale=320:180:flags=bilinear');
        const vfExpr = probeArgs[probeArgs.indexOf('-vf') + 1];
        const decimatedRaw = execFileSync(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=size=320x180:rate=30:duration=1',
            '-vf',
            vfExpr,
            '-pix_fmt',
            'yuv420p',
            '-fps_mode',
            'passthrough',
            '-f',
            'rawvideo',
            'pipe:1',
          ],
          {maxBuffer: MAX_EXEC_BUF_BYTES}
        );
        const decimatedFrames = decimatedRaw.length / ((320 * 180 * 3) / 2);
        assert.equal(decimatedFrames, LIVE_FPS, '30 fps stream must still decimate to exact LIVE_FPS (15 fps)');
      } finally {
        clearInterval(ticker);
        if (feedTimer) {
          clearInterval(feedTimer);
        }
        dec.kill('SIGKILL');
        for (const s of sockets) {
          s.destroy();
        }
        rtspServer.close();
      }
    }
  );

  it(
    'RT-64: paces persistent FFmpeg RTSP encoder RTP timestamps and 64ms AAC mux ticks ' +
      'without 40ms quantization or 100-200ms packet clumping',
    async () => {
      // Regression RT-64: withRawYuvInput defaulted to 25 fps (40ms timebase -> [80, 80, 40] ms RTP steps and 27ms
      // jitter), while 100ms (1600-sample = 1.5625 AAC frame) audio ticks stalled FFmpeg 7.1's mux scheduler into
      // [100, 0] ms packet clumps.
      assert.equal(AUDIO_TICK, 64, 'AUDIO_TICK must equal 64ms (1024 samples = 1 AAC-LC frame at 16 kHz)');
      assert.equal(AUDIO_CHUNK, 2048, 'AUDIO_CHUNK must equal 2048 bytes (1024 mono s16le samples)');

      /** @type {Array<{ wallMs: number, rtpTs: number }>} */
      const receivedVideo = [];
      /** @type {Array<{ rtpTs: number, auHdrBits: number }>} */
      const receivedAudio = [];
      /** @type {Buffer[]} */
      const receivedVideoNals = [];
      let announceSdp = '';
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
        let videoCh = 0;
        let audioCh = 2;
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            if (buf[0] === RTP_MAGIC) {
              if (buf.length < 4) {
                break;
              }
              const ch = buf[1];
              const len = buf.readUInt16BE(2);
              if (buf.length < 4 + len) {
                break;
              }
              const rtp = buf.subarray(4, 4 + len);
              buf = buf.subarray(4 + len);
              if (ch === videoCh && rtp.length >= RTP_HDR_BYTES) {
                if (rtp.length > RTP_HDR_BYTES && receivedVideoNals.length < 4) {
                  const nalType = rtp[RTP_HDR_BYTES] & H264_TYPE_MASK;
                  if (nalType >= 1 && nalType <= 23) {
                    receivedVideoNals.push(Buffer.from(rtp.subarray(RTP_HDR_BYTES)));
                  }
                }
                if ((rtp[1] & RTP_MARKER) !== 0) {
                  receivedVideo.push({wallMs: performance.now() - t0, rtpTs: rtp.readUInt32BE(4)});
                }
              } else if (ch === audioCh && rtp.length >= RTP_HDR_BYTES + 4) {
                receivedAudio.push({
                  rtpTs: rtp.readUInt32BE(4),
                  auHdrBits: rtp.readUInt16BE(RTP_HDR_BYTES),
                });
              }
            } else {
              const end = buf.indexOf('\r\n\r\n');
              if (end < 0) {
                break;
              }
              const lines = buf.subarray(0, end).toString('utf8').split('\r\n');
              const [method, uri] = (lines[0] || '').split(' ');
              const cseq = (((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1') + '').trim();
              const cl = lines.find((l) => /^content-length:/i.test(l));
              const bodyLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
              if (buf.length < end + 4 + bodyLen) {
                break;
              }
              const body = buf.subarray(end + 4, end + 4 + bodyLen).toString('utf8');
              buf = buf.subarray(end + 4 + bodyLen);
              if (method === 'ANNOUNCE') {
                announceSdp = body;
              }
              if (method === 'SETUP') {
                const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                const m = tr.match(/interleaved=(\d+-\d+)/i);
                const inter = m ? m[1] : '0-1';
                if ((uri || '').includes('streamid=0')) {
                  videoCh = Number(inter.split('-')[0]);
                } else if ((uri || '').includes('streamid=1')) {
                  audioCh = Number(inter.split('-')[0]);
                }
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' +
                    cseq +
                    '\r\nSession: 9\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 9\r\n\r\n');
                if (method === 'RECORD') {
                  markRecordReady();
                }
              }
            }
          }
        });
      });

      const sinkPort = await listenEphemeral(sinkServer);
      const cam = new Camera(
        {serial: 'T8161T0000640003', name: 'rtsp_enc_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x30), lastSeen: '12:00'},
        renderCameraCards
      );
      const encArgs = [...buildEncoderArgs(cam, '')];
      encArgs[encArgs.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/rtsp_enc_cam';

      t0 = performance.now();
      const enc = spawn('ffmpeg', encArgs, {stdio: ['pipe', 'ignore', 'pipe', 'pipe']});
      let stderr = '';
      if (enc.stderr) {
        enc.stderr.on('data', (d) => {
          stderr += String(d);
        });
      }
      if (enc.stdin) {
        enc.stdin.on('error', () => {});
      }
      const audioPipe = enc.stdio[3];
      if (audioPipe && 'on' in audioPipe && typeof audioPipe.on === 'function') {
        audioPipe.on('error', () => {});
      }

      const initNow = Date.now();
      cam.attachEncoder(enc, initNow);
      pushFrameToEncoder(cam, initNow);
      cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);

      const frameA = Buffer.alloc(FRAME, 0x42);
      const frameB = Buffer.alloc(FRAME, 0x76);
      const audioTimer = setInterval(() => {
        cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
      }, AUDIO_TICK);
      audioTimer.unref();

      try {
        await Promise.race([recordReady, delay(1500)]);
        // Exercise 5 fps idle pacing (200ms steps) after startup before transitioning to 15 fps live
        cam.getFrames().configureSessionBurst(true, Date.now());
        for (let idleIdx = 0; idleIdx < 2; idleIdx++) {
          await delay(205);
          pushFrameToEncoder(cam, Date.now());
        }
        const videoBeforeLive = receivedVideo.length;
        const wakeNow = Date.now();
        cam.beginRtspWakeSession(wakeNow);
        cam.applyMotionTrigger(wakeNow, {reason: 'motion detected', ms: 60_000});

        const feedStart = performance.now();
        for (let i = 0; i < 26; i++) {
          const targetMs = Math.round((i * 1000) / LIVE_FPS);
          while (performance.now() - feedStart < targetMs) {
            await delay(4);
          }
          const src = (i & 1) === 0 ? frameA : frameB;
          src[i % 512] = i & 0xff;
          cam.recordDecodedFrame(src, src, {now: Date.now(), lastSeenHm: '12:01'});
          pushFrameToEncoder(cam, Date.now());
        }
        const waitDeadline = Date.now() + 1500;
        while (receivedVideo.length < videoBeforeLive + 23 && Date.now() < waitDeadline) {
          await delay(20);
        }

        const steady = receivedVideo.slice(videoBeforeLive + 3, videoBeforeLive + 23);
        assert.equal(steady.length >= 12, true, 'Expected steady RTP frames on loopback sink');

        let maxRtpJitterMs = 0;
        let clumpedCount = 0;
        for (let i = 1; i < steady.length; i++) {
          const rtpMs = ((steady[i].rtpTs - steady[i - 1].rtpTs) >>> 0) / 90;
          const jitter = Math.abs(rtpMs - 1000 / LIVE_FPS);
          if (jitter > maxRtpJitterMs) {
            maxRtpJitterMs = jitter;
          }
          if (steady[i].wallMs - steady[i - 1].wallMs <= 5) {
            clumpedCount++;
          }
        }

        assert.equal(
          maxRtpJitterMs <= 1,
          true,
          '15 fps CFR grid-snap RTP timestamp step jitter must stay <=1ms (exact 6000 ticks), got ' +
            maxRtpJitterMs.toFixed(2)
        );
        assert.equal(
          clumpedCount <= 2,
          true,
          '64ms AAC-aligned audio ticks must prevent [100, 0] ms mux clumping, got clumpedCount=' + clumpedCount
        );
        assert.equal((stderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Encoder must emit 0 Non-monotonic DTS');

        assert.equal(receivedAudio.length >= 20, true, 'Expected >=20 unbatched AAC RTP packets');
        for (let i = 0; i < receivedAudio.length; i++) {
          assert.equal(
            receivedAudio[i].auHdrBits,
            16,
            'Expected 16-bit AU-headers-length (1 unbatched AAC-LC frame per RFC 3640 RTP packet)'
          );
          if (i > 0) {
            assert.equal((receivedAudio[i].rtpTs - receivedAudio[i - 1].rtpTs) >>> 0, 1024);
          }
        }

        const sprop = /sprop-parameter-sets=([A-Za-z0-9+/=]+),([A-Za-z0-9+/=]+)/.exec(announceSdp);
        assert.ok(sprop, 'Expected sprop-parameter-sets in RTSP ANNOUNCE SDP');
        const sc = Buffer.from([0, 0, 0, 1]);
        const traceOut = spawnSync(
          'ffmpeg',
          ['-hide_banner', '-f', 'h264', '-i', 'pipe:0', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'],
          {
            input: Buffer.concat([
              sc,
              Buffer.from(sprop[1], 'base64'),
              sc,
              Buffer.from(sprop[2], 'base64'),
              ...receivedVideoNals.flatMap((n) => [sc, n]),
            ]),
            encoding: 'utf8',
          }
        );
        assert.match(traceOut.stderr, /num_units_in_tick\s+[01]+\s*=\s*1\b/);
        assert.match(traceOut.stderr, /time_scale\s+[01]+\s*=\s*30\b/);
        assert.match(traceOut.stderr, /fixed_frame_rate_flag\s+1\s*=\s*1\b/);
      } finally {
        clearInterval(audioTimer);
        enc.kill('SIGKILL');
        for (const s of sockets) {
          s.destroy();
        }
        sinkServer.close();
      }
    }
  );

  it(
    'RT-64: sustains >=2500 kbps VBV bitrate over 5s noisy 15 fps video, drains live_fps 5 and 60 bursts ' +
      'with 0 drops or Non-monotonic DTS, and spaces sub-tick transitions',
    async () => {
      // Regression RT-64: (1) -framerate 90 without VFR/VBV compensation starved libx264 and
      // hardware codecs by 6x (~583 kbps steady after 1s VBV drain); (2) hardcoded 62ms/20ms live pacing dropped
      // frames at live_fps=60 and collided PTS ticks at live_fps=5; (3) sub-tick (<17ms) Waking->Frame0 writes
      // emitted Non-monotonic DTS.
      const noisyRaw = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=1280x720:rate=15:duration=5,noise=alls=35:allf=t,format=yuv420p',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        {maxBuffer: 128 * 1024 * 1024}
      );
      const totalVbvFrames = Math.floor(noisyRaw.length / FRAME);
      assert.equal(totalVbvFrames, 75);

      /** @type {Array<{ rtpTs: number, bytes: number }>} */
      const vbvFrames = [];
      let curFrameBytes = 0;
      /** @type {Set<import('node:net').Socket>} */
      const vbvSockets = new Set();
      let markVbvRecord = () => {};
      const vbvRecordReady = new Promise((resolve) => {
        markVbvRecord = () => resolve(undefined);
      });

      const vbvSink = net.createServer((sock) => {
        vbvSockets.add(sock);
        sock.on('error', () => {});
        let buf = Buffer.alloc(0);
        let videoCh = 0;
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            if (buf[0] === RTP_MAGIC) {
              if (buf.length < 4) {
                break;
              }
              const ch = buf[1];
              const len = buf.readUInt16BE(2);
              if (buf.length < 4 + len) {
                break;
              }
              const rtp = buf.subarray(4, 4 + len);
              buf = buf.subarray(4 + len);
              if (ch === videoCh && rtp.length >= RTP_HDR_BYTES) {
                curFrameBytes += rtp.length - RTP_HDR_BYTES;
                if ((rtp[1] & RTP_MARKER) !== 0) {
                  vbvFrames.push({rtpTs: rtp.readUInt32BE(4), bytes: curFrameBytes});
                  curFrameBytes = 0;
                }
              }
            } else {
              const end = buf.indexOf('\r\n\r\n');
              if (end < 0) {
                break;
              }
              const lines = buf.subarray(0, end).toString('utf8').split('\r\n');
              const [method, uri] = (lines[0] || '').split(' ');
              const cseq = (((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1') + '').trim();
              const cl = lines.find((l) => /^content-length:/i.test(l));
              const bodyLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
              if (buf.length < end + 4 + bodyLen) {
                break;
              }
              buf = buf.subarray(end + 4 + bodyLen);
              if (method === 'SETUP') {
                const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                const m = tr.match(/interleaved=(\d+-\d+)/i);
                const inter = m ? m[1] : '0-1';
                if ((uri || '').includes('streamid=0')) {
                  videoCh = Number(inter.split('-')[0]);
                }
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' +
                    cseq +
                    '\r\nSession: 11\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 11\r\n\r\n');
                if (method === 'RECORD') {
                  markVbvRecord();
                }
              }
            }
          }
        });
      });

      const vbvPort = await listenEphemeral(vbvSink);
      const vbvCam = new Camera(
        {serial: 'T8161T0000640004', name: 'rtsp_vbv_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x28), lastSeen: '12:00'},
        renderCameraCards
      );
      const vbvEncArgs = [...buildEncoderArgs(vbvCam, '')];
      vbvEncArgs[vbvEncArgs.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + vbvPort + '/rtsp_vbv_cam';

      const vbvEnc = spawn('ffmpeg', vbvEncArgs, {stdio: ['pipe', 'ignore', 'pipe', 'pipe']});
      let vbvStderr = '';
      if (vbvEnc.stderr) {
        vbvEnc.stderr.on('data', (d) => {
          vbvStderr += String(d);
        });
      }
      if (vbvEnc.stdin) {
        vbvEnc.stdin.on('error', () => {});
      }
      const vbvAudioPipe = vbvEnc.stdio[3];
      if (vbvAudioPipe && 'on' in vbvAudioPipe && typeof vbvAudioPipe.on === 'function') {
        vbvAudioPipe.on('error', () => {});
      }

      const vbvInitAt = Date.now();
      vbvCam.attachEncoder(vbvEnc, vbvInitAt);
      pushFrameToEncoder(vbvCam, vbvInitAt);
      vbvCam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
      const vbvAudioTimer = setInterval(() => {
        vbvCam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
      }, AUDIO_TICK);
      vbvAudioTimer.unref();

      try {
        await Promise.race([vbvRecordReady, delay(1500)]);
        await delay(25);

        // Sub-tick Waking -> Frame 0 transition check (2ms apart) before feeding 5s noisy stream
        const wakeAt = Date.now();
        vbvCam.beginRtspWakeSession(wakeAt);
        vbvCam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: 60_000});
        pushFrameToEncoder(vbvCam, wakeAt);
        await delay(2);
        const firstNoisy = noisyRaw.subarray(0, FRAME);
        vbvCam.recordDecodedFrame(firstNoisy, firstNoisy, {now: Date.now(), lastSeenHm: '12:02'});
        pushFrameToEncoder(vbvCam, Date.now());
        await delay(22);
        pushFrameToEncoder(vbvCam, Date.now());
        assert.equal(vbvCam.getFrames().isFrameNew(), false, 'Deferred sub-tick Frame 0 must flush after spacing');

        const vbvFeedStart = performance.now();
        for (let i = 1; i < totalVbvFrames; i++) {
          const targetMs = Math.round((i * 1000) / LIVE_FPS);
          while (performance.now() - vbvFeedStart < targetMs) {
            await delay(3);
          }
          const slice = noisyRaw.subarray(i * FRAME, (i + 1) * FRAME);
          vbvCam.recordDecodedFrame(slice, slice, {now: Date.now(), lastSeenHm: '12:02'});
          pushFrameToEncoder(vbvCam, Date.now());
        }
        const flushDeadline = Date.now() + 1500;
        while (vbvFrames.length < totalVbvFrames && Date.now() < flushDeadline) {
          await delay(20);
        }

        assert.equal(vbvFrames.length >= 70, true, 'Expected >=70 RTP video frames over 5s clip');
        const fullClip = vbvFrames.slice(1);
        const fullDurSec = ((fullClip[fullClip.length - 1].rtpTs - fullClip[0].rtpTs) >>> 0) / 90_000;
        const fullBits = fullClip.reduce((sum, f) => sum + f.bytes * 8, 0);
        const fullKbps = fullBits / (fullDurSec * 1000);

        const steadyClip = vbvFrames.slice(30);
        const steadyDurSec = ((steadyClip[steadyClip.length - 1].rtpTs - steadyClip[0].rtpTs) >>> 0) / 90_000;
        const steadyBits = steadyClip.reduce((sum, f) => sum + f.bytes * 8, 0);
        const steadyKbps = steadyBits / (steadyDurSec * 1000);

        assert.equal(
          fullKbps >= 2500 && steadyKbps >= 2500,
          true,
          '5s noisy 15 fps VBV bitrate must stay >=2500 kbps (not 6x-starved ~583-1200 kbps), got full=' +
            Math.round(fullKbps) +
            ' kbps, steady=' +
            Math.round(steadyKbps) +
            ' kbps'
        );
        assert.equal((vbvStderr.match(/VBV underflow/gi) || []).length, 0, 'Encoder must emit 0 VBV underflow');
        assert.equal((vbvStderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Encoder must emit 0 Non-monotonic DTS');
      } finally {
        clearInterval(vbvAudioTimer);
        vbvEnc.kill('SIGKILL');
        for (const s of vbvSockets) {
          s.destroy();
        }
        vbvSink.close();
      }

      // Verify live_fps=60 and live_fps=5 burst drain in isolated config child processes with real ffmpeg
      const runLiveFpsChild = (/** @type {number} */ liveFps) => {
        const childScript = [
          'const fs = require("node:fs");',
          'const {spawn} = require("node:child_process");',
          'const {setTimeout: delay} = require("node:timers/promises");',
          'const origExists = fs.existsSync;',
          'const origRead = fs.readFileSync;',
          'const VCFG = "/virtual/rt64-fps.yaml";',
          'const YAML = "live_fps: ' +
            liveFps +
            '\\nidle_fps: 5\\ncameras:\\n  - serial: T8161T0000640099\\n    mode: rtsp\\n";',
          'fs.existsSync = (p) => (p === VCFG ? true : origExists(p));',
          'fs.readFileSync = (p, ...r) => (p === VCFG ? YAML : origRead(p, ...r));',
          'process.env.NODE_ENV = "test";',
          'process.env.BRIDGE_LOG_LEVEL = "error";',
          'process.env.BRIDGE_CONFIG = VCFG;',
          'process.env.BRIDGE_CACHE_DIR = ".tmp/cache";',
          'process.env.TMPDIR = ".tmp";',
          '(async () => {',
          '  const {FRAME, LIVE_FPS} = require("./src/infra/config");',
          '  const {Camera} = require("./src/domain/camera");',
          '  const {renderCameraCards} = require("./src/overlay/card-renderer");',
          '  const {handleDecodedRtspFrame} = require("./src/media/decoder");',
          '  const {',
          '    buildEncoderArgs,',
          '    configureEncoderHooks,',
          '    pushFrameToEncoder,',
          '    startEncoder,',
          '    startMediaTickers,',
          '    stopMediaTickers,',
          '  } = require("./src/media/encoder");',
          '  const cam = new Camera(',
          '    {serial: "T8161T0000640099", name: "fps_bound_cam", mode: "rtsp", card_show_on_live: false},',
          '    {frame: Buffer.alloc(FRAME, 0x20), lastSeen: "12:00"},',
          '    renderCameraCards',
          '  );',
          '  const rawEncArgs = [...buildEncoderArgs(cam, "")];',
          '  const rawFps = Number(rawEncArgs[rawEncArgs.indexOf("-framerate") + 1]);',
          '  let stderr = "";',
          '  let outBytes = 0;',
          '  let shuttingDown = false;',
          '  let encProc = null;',
          '  configureEncoderHooks({',
          '    isShuttingDown: () => shuttingDown,',
          '    spawn: (_cmd, args) => {',
          '      const fIdx = args.lastIndexOf("-f");',
          '      const muxArgs = [...args.slice(0, fIdx), "-f", "mpegts", "pipe:1"];',
          '      encProc = spawn("ffmpeg", muxArgs, {stdio: ["pipe", "pipe", "pipe", "pipe"]});',
          '      encProc.stdout.on("data", (c) => { outBytes += c.length; });',
          '      encProc.stderr.on("data", (c) => { stderr += String(c); });',
          '      return encProc;',
          '    },',
          '  });',
          '  startEncoder(cam);',
          '  startMediaTickers([cam]);',
          '  const readyDeadline = Date.now() + 2500;',
          '  while (outBytes === 0 && Date.now() < readyDeadline) { await delay(20); }',
          '  await delay(40);',
          '  const wakeAt = Date.now();',
          '  cam.beginRtspWakeSession(wakeAt);',
          '  cam.applyMotionTrigger(wakeAt, {reason: "motion", ms: 60000});',
          '  const buf = Buffer.alloc(FRAME, 0x50);',
          '  const burstCount = LIVE_FPS === 60 ? 6 : 8;',
          '  for (let b = 0; b < burstCount; b++) { buf[0] = b; handleDecodedRtspFrame(cam, buf, Date.now()); }',
          '  if (LIVE_FPS === 60) {',
          '    const tStart = performance.now();',
          '    for (let s = 0; s < 180; s++) {',
          '      const target = (s * 1000) / 60;',
          '      while (performance.now() - tStart < target) await delay(1);',
          '      buf[0] = (20 + s) & 0xff;',
          '      handleDecodedRtspFrame(cam, buf, Date.now());',
          '    }',
          '    await delay(160);',
          '  } else {',
          '    for (let d = 0; d < 85; d++) {',
          '      await delay(20);',
          '      pushFrameToEncoder(cam, Date.now());',
          '    }',
          '  }',
          '  shuttingDown = true;',
          '  stopMediaTickers();',
          '  encProc.stdin.end();',
          '  encProc.stdio[3].end();',
          '  await new Promise((r) => encProc.once("close", r));',
          '  const summary = cam.toStatusSummary(Date.now());',
          '  console.log(JSON.stringify({',
          '    rawFps,',
          '    dropped: summary.session.dropped_frames,',
          '    queued: summary.session.queued_live_frames,',
          '    dtsWarn: (stderr.match(/Non-monotonic DTS/gi) || []).length,',
          '  }));',
          '})();',
        ].join('\n');
        const stdout = execFileSync(process.execPath, ['-e', childScript], {
          env: {...process.env, NODE_PATH: '.venv/node_modules'},
          encoding: 'utf8',
          maxBuffer: MAX_EXEC_BUF_BYTES,
        });
        return /** @type {{ rawFps: number, dropped: number, queued: number, dtsWarn: number }} */ (
          JSON.parse(stdout.trim())
        );
      };

      const res60 = runLiveFpsChild(60);
      assert.equal(res60.rawFps, 60, 'live_fps=60 must set rawvideo -framerate 60 (1x LIVE_FPS CFR grid-snap)');
      assert.equal(res60.dropped, 0, 'live_fps=60 must drain startup burst without dropping steady 60 fps frames');
      assert.equal(res60.queued <= 2, true, 'live_fps=60 must drain burst backlog back to <=2 queued frames');
      assert.equal(res60.dtsWarn, 0, 'live_fps=60 must emit 0 Non-monotonic DTS');

      const res5 = runLiveFpsChild(5);
      assert.equal(res5.rawFps, 5, 'live_fps=5 must set rawvideo -framerate 5 (1x LIVE_FPS CFR grid-snap)');
      assert.equal(res5.dropped, 0, 'live_fps=5 must absorb 8-frame burst with 0 drops');
      assert.equal(res5.queued, 0, 'live_fps=5 must drain all 8 burst frames cleanly');
      assert.equal(res5.dtsWarn, 0, 'live_fps=5 burst drain must emit 0 Non-monotonic DTS');
    }
  );
});
