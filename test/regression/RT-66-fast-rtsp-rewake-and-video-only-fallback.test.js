// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-66: Fast 3s HomeBase RTSP Re-Wake & Video-Only RTSP Fallback
 * (docs/regression/RT-66-fast-rtsp-rewake-and-video-only-fallback.md).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const net = require('node:net');
const {afterEach, describe, it, mock} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {FRAME} = require('../../src/infra/config');
const {Camera, SESSION_STATES} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureEncoderHooks} = require('../../src/media/encoder');
const {configureDecoderHooks, setRtspDropHandler, startRtspDecoder, stopDecoder} = require('../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../src/adapters/eufy/eufy-ws');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  trigger,
  runHousekeepingTick,
  stop,
  handleRtspStreamDropped,
} = require('../../src/session');

installDefaultFetchStub();

const LOOPBACK_HOST = '127.0.0.1';
const RTP_MAGIC = 0x24;
const RTP_MARKER = 0x80;
const RTP_MTU = 1300;
const H264_TYPE_MASK = 0x1f;
const H264_SLICE = 1;
const H264_IDR = 5;
const H264_SPS = 7;
const H264_PPS = 8;
const H264_FU_A = 28;
const MAX_EXEC_BUF = 16 * 1024 * 1024;

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  configureEncoderHooks({spawn: null});
  setRtspDropHandler(handleRtspStreamDropped);
});

/**
 * Generates a short 6-frame H.264 Annex-B fixture and parses SPS, PPS, and per-frame NAL arrays.
 *
 * @returns {{ sps: Buffer, pps: Buffer, aus: Buffer[][] }}
 */
function buildShortH264Fixture() {
  const buf = execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=15:duration=0.4',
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
      'keyint=6:min-keyint=6:scenecut=0:slices=1',
      '-f',
      'h264',
      'pipe:1',
    ],
    {maxBuffer: MAX_EXEC_BUF}
  );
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
    if (t === H264_SPS && sps.length === 0) sps = raw;
    if (t === H264_PPS && pps.length === 0) pps = raw;
    cur.push(raw);
    if (t === H264_SLICE || t === H264_IDR) {
      aus.push(cur);
      cur = [];
    }
  }
  return {sps, pps, aus};
}

/**
 * Wraps one RTP packet inside a 4-byte TCP interleaved frame.
 *
 * @param {number} seq - RTP sequence number.
 * @param {number} ts90k - 90 kHz RTP timestamp.
 * @param {boolean} marker - RTP marker bit.
 * @param {Buffer} payload - H.264 NAL or FU-A payload.
 * @returns {Buffer}
 */
function wrapVideoRtp(seq, ts90k, marker, payload) {
  const hdr = Buffer.allocUnsafe(16);
  hdr[0] = RTP_MAGIC;
  hdr[1] = 0;
  hdr.writeUInt16BE(12 + payload.length, 2);
  hdr[4] = 0x80;
  hdr[5] = (marker ? RTP_MARKER : 0) | 96;
  hdr.writeUInt16BE(seq & 0xffff, 6);
  hdr.writeUInt32BE(ts90k >>> 0, 8);
  hdr.writeUInt32BE(0x22446688, 12);
  return Buffer.concat([hdr, payload]);
}

/**
 * Packetizes H.264 access units into interleaved TCP RTP frames.
 *
 * @param {Buffer[][]} aus - Access units.
 * @returns {Buffer}
 */
function buildInterleavedVideoBurst(aus) {
  /** @type {Buffer[]} */
  const chunks = [];
  let seq = 1;
  for (let f = 0; f < aus.length; f++) {
    const ts90k = 900_000 + f * 6_000;
    const nals = aus[f];
    for (let ni = 0; ni < nals.length; ni++) {
      const nal = nals[ni];
      const lastNal = ni === nals.length - 1;
      if (nal.length <= RTP_MTU) {
        chunks.push(wrapVideoRtp(seq++, ts90k, lastNal, nal));
        continue;
      }
      const fuInd = (nal[0] & 0xe0) | H264_FU_A;
      const nalType = nal[0] & H264_TYPE_MASK;
      let off = 1;
      while (off < nal.length) {
        const take = Math.min(RTP_MTU - 2, nal.length - off);
        const fuHdr = (off === 1 ? 0x80 : 0) | (off + take >= nal.length ? 0x40 : 0) | nalType;
        const body = Buffer.concat([Buffer.from([fuInd, fuHdr]), nal.subarray(off, off + take)]);
        chunks.push(wrapVideoRtp(seq++, ts90k, lastNal && off + take >= nal.length, body));
        off += take;
      }
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Listens a TCP server on 127.0.0.1:0 and resolves its bound port.
 *
 * @param {import('node:net').Server} srv - TCP server.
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

describe('RT-66: Fast 3s HomeBase RTSP Re-Wake & Video-Only RTSP Fallback', () => {
  const fixture = buildShortH264Fixture();
  const rtpBurst = buildInterleavedVideoBurst(fixture.aus);

  it(
    'RT-66: fast-retries wedged HomeBase RTSP re-wakes after 3s once 3 handshakes fail ' +
      'while keeping cold wakes at 10s',
    async (t) => {
      // Regression RT-66: During mid-session HomeBase RTSP clip-boundary re-wakes, >=3 consecutive pre-video non-zero
      // FFmpeg RTSP exits on an already-awake camera waited a full 10s before Retry 1 toggled rtspStream false->true.
      // Verify cold wakes (and <=2 re-wake exits) keep 10s Retry 1 while >=3 re-wake handshake failures retry at 3s.
      let serverMode = /** @type {'404'|'live'} */ ('404');
      let holdLivePlayOpen = true;
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      const rtspServer = net.createServer((sock) => {
        sockets.add(sock);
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
              if (serverMode === '404') {
                sock.write('RTSP/1.0 404 Not Found\r\nCSeq: ' + cseq + '\r\n\r\n');
                sock.end();
                return;
              }
              const sdp = [
                'v=0',
                'o=- 0 0 IN IP4 127.0.0.1',
                's=RT66',
                'c=IN IP4 127.0.0.1',
                't=0 0',
                'm=video 0 RTP/AVP 96',
                'a=rtpmap:96 H264/90000',
                'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' +
                  fixture.sps.toString('base64') +
                  ',' +
                  fixture.pps.toString('base64'),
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
              sock.write(rtpBurst, () => {
                if (!holdLivePlayOpen) sock.end();
              });
            }
          }
        });
      });

      const port = await listenLoopback(rtspServer);
      const rtspUrl = 'rtsp://' + LOOPBACK_HOST + ':' + port + '/live0';

      let fakeNow = 1_760_600_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera(
        {
          serial: 'SN0000000661',
          name: 'driveway_rtsp_66',
          mode: 'rtsp',
          station_serial: 'HB0000000660',
          card_show_on_live: false,
        },
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      cam.applyTelemetryProperties(
        {
          stationSerialNumber: 'HB0000000660',
          rtspStream: true,
          rtspStreamUrl: rtspUrl,
          state: 1,
          battery: 95,
          wifiRssi: -63,
        },
        false,
        fakeNow
      );
      cam.setRtspPropertyChecked(true);

      /** @type {string[]} */
      const startRpcReasons = [];
      /** @type {string[]} */
      const propToggles = [];
      let rewakePhase = false;

      class FakeEufyWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          if (msg.command === 'device.set_property') {
            propToggles.push(msg.name + '=' + msg.value);
            if (rewakePhase && msg.name === 'rtspStream' && msg.value === true) {
              serverMode = 'live';
            }
          }
          if (msg.command === 'device.start_rtsp_livestream') {
            startRpcReasons.push(rewakePhase ? 'rewake' : 'cold');
          }
          if (cb) cb(null);
          queueMicrotask(() => {
            if (msg.command === 'start_listening') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    state: {
                      driver: {connected: true},
                      stations: [{serialNumber: 'HB0000000660', connected: true}],
                      devices: [],
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'station.is_connected') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {serialNumber: msg.serialNumber, connected: true},
                })
              );
              return;
            }
            if (msg.command === 'device.get_properties') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    properties: {
                      stationSerialNumber: {value: 'HB0000000660'},
                      rtspStream: {value: true},
                      rtspStreamUrl: {value: rtspUrl},
                      battery: {value: 95},
                      state: {value: 1},
                      wifiRssi: {value: -63},
                    },
                  },
                })
              );
              return;
            }
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          });
        }
        close() {
          this.readyState = 3;
        }
      }

      configureEncoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            () => {
              const stdin = Object.assign(new EventEmitter(), {writable: true, write: () => true, end() {}});
              return Object.assign(new EventEmitter(), {
                pid: 9660,
                exitCode: /** @type {number|null} */ (null),
                signalCode: null,
                stdin,
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                stdio: [stdin, new EventEmitter(), new EventEmitter(), stdin],
                kill() {
                  this.exitCode = 0;
                },
              });
            }
          )
        ),
      });

      /** @type {import('node:child_process').ChildProcess[]} */
      const realDecoders = [];
      let waitExitResolve = /** @type {(() => void)|null} */ (null);
      const waitNextDecoderExit = () =>
        new Promise((resolve) => {
          const latest = realDecoders[realDecoders.length - 1];
          if (latest && (latest.exitCode !== null || latest.signalCode !== null)) {
            resolve(undefined);
            return;
          }
          waitExitResolve = () => resolve(undefined);
        });

      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            (
              /** @type {string} */ cmd,
              /** @type {readonly string[]} */ args,
              /** @type {import('node:child_process').SpawnOptions} */ opts
            ) => {
              const child = spawn(cmd, args, opts);
              realDecoders.push(child);
              child.once('exit', () => {
                const fn = waitExitResolve;
                waitExitResolve = null;
                if (fn) fn();
              });
              return child;
            }
          )
        ),
      });

      /** @type {FakeEufyWs[]} */
      const wsInstances = [];
      const cams = [cam];
      const bySerial = new Map([[cam.getSerial(), cam]]);
      initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        isShuttingDown: () => false,
        WebSocket: /** @type {import('../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (
            function MockRt66Ws() {
              const ws = new FakeEufyWs();
              wsInstances.push(ws);
              return ws;
            }
          )
        ),
      });
      setRtspDropHandler(handleRtspStreamDropped);

      try {
        connectWs();
        assert.ok(wsInstances[0]);
        wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(8);
        // Active viewer wake -> Cold wake with 3 real FFmpeg 404 exits must NOT retry at 3.6s
        cam.registerNewViewer(91, fakeNow);
        cam.setViewerWakingStatus(91, true);
        trigger(cam, {reason: 'live view opened', ms: 45_000, kind: 'view', initiator: 'viewer'});
        await flushAsync(8);
        assert.equal(startRpcReasons.length, 1);

        for (let attempt = 0; attempt < 3; attempt++) {
          await waitNextDecoderExit();
          advanceClock(800);
        }
        advanceClock(1200); // +3600ms total on cold wake
        runHousekeepingTick(fakeNow);
        await flushAsync(4);
        assert.equal(
          startRpcReasons.length,
          1,
          'Cold RTSP wake must stay at 10s Retry 1 even after 3 early 404 exits so camera radio wake is not restarted'
        );

        // Now allow initial wake to deliver real H.264 RTP video frames (and auto-fallback video-only SDP)
        serverMode = 'live';
        advanceClock(800);
        const liveStartWall = performance.now();
        // First live connect with AUDIO=true hits video-only SDP fallback and immediately respawns video-only
        await new Promise((resolve) => {
          const checkFrame = () => {
            if (cam.getSession().isEstablishedRtsp() || performance.now() - liveStartWall > 3000) {
              resolve(undefined);
              return;
            }
            const timer = setImmediate(checkFrame);
            timer.unref();
          };
          checkFrame();
        });
        assert.equal(cam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);

        // Advance past 2s dedup window, wedge HomeBase /live0 back to 404, and close active RTP clip socket!
        advanceClock(2500);
        cam
          .getSession()
          .getHold()
          .extendViewUntil(fakeNow + 45_000);
        serverMode = '404';
        rewakePhase = true;
        propToggles.length = 0;
        for (const s of sockets) {
          s.end();
        }
        await waitNextDecoderExit();
        await flushAsync(8);
        assert.equal(cam.getSession().isRtspRewaking(), true);
        const rewakeStartCount = startRpcReasons.filter((r) => r === 'rewake').length;
        assert.equal(rewakeStartCount, 1);

        // 2 non-zero 404 exits during re-wake -> still <=2, so Retry 1 does NOT fire at +3.1s if no 3rd exit occurred
        await waitNextDecoderExit();
        advanceClock(800);
        await waitNextDecoderExit();
        assert.equal(cam.getSession().rewakeHandshakeFailures, 2);

        // 3rd real FFmpeg 404 exit -> rewakeHandshakeFailures reaches 3!
        advanceClock(800);
        await waitNextDecoderExit();
        assert.equal(cam.getSession().rewakeHandshakeFailures, 3);

        // Advance to +3100ms since re-wake start (well before 10s!) -> fast 3s Retry 1 toggles rtspStream false->true
        advanceClock(1500);
        runHousekeepingTick(fakeNow);
        await flushAsync(10);
        advanceClock(500);
        await flushAsync(10);

        assert.deepEqual(
          propToggles,
          ['rtspStream=false', 'rtspStream=true'],
          '3 pre-video RTSP exits during re-wake must trigger Retry 1 rtspStream reset at ~3s instead of waiting 10s'
        );
        assert.equal(startRpcReasons.filter((r) => r === 'rewake').length, 2);

        // Toggle restored serverMode = 'live', so real FFmpeg immediately resumes decoding live RTSP frames!
        const resumeStartWall = performance.now();
        await new Promise((resolve) => {
          const pollResume = () => {
            if (cam.getSession().isEstablishedRtsp() || performance.now() - resumeStartWall > 3000) {
              resolve(undefined);
              return;
            }
            const timer = setImmediate(pollResume);
            timer.unref();
          };
          pollResume();
        });
        assert.equal(cam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);
        assert.equal(cam.getSession().rewakeHandshakeFailures, 0);
      } finally {
        stop(cam, 'test cleanup');
        stopDecoder(cam);
        stopWsClient();
        for (const d of realDecoders) {
          if (d.exitCode === null && d.signalCode === null) d.kill('SIGKILL');
        }
        for (const s of sockets) s.destroy();
        rtspServer.close();
      }
    }
  );

  it(
    'RT-66: latches video-only RTSP fallback without firing rtspDropCallback ' + 'when SDP has no audio stream',
    async () => {
      // Regression RT-66: When an RTSP server advertised video-only SDP (no m=audio) while AUDIO=true, -map 0:a:0?
      // onto pipe:4 (-f s16le) exited with code 234 ("Output file does not contain any stream"), firing
      // rtspDropCallback on direct rtsp_url cameras (marking them Disconnected) and looping HomeBase wakes.
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      let playHoldOpen = true;
      const videoOnlyServer = net.createServer((sock) => {
        sockets.add(sock);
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
                's=VideoOnlyDirect',
                'c=IN IP4 127.0.0.1',
                't=0 0',
                'm=video 0 RTP/AVP 96',
                'a=rtpmap:96 H264/90000',
                'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=' +
                  fixture.sps.toString('base64') +
                  ',' +
                  fixture.pps.toString('base64'),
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
              sock.write(rtpBurst, () => {
                if (!playHoldOpen) sock.end();
              });
            }
          }
        });
      });

      const port = await listenLoopback(videoOnlyServer);
      const videoOnlyUrl = 'rtsp://' + LOOPBACK_HOST + ':' + port + '/live0';

      /** @type {Array<{ args: readonly string[], stdio: unknown }>} */
      const spawnCalls = [];
      /** @type {import('node:child_process').ChildProcess[]} */
      const spawnedProcs = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            (
              /** @type {string} */ cmd,
              /** @type {readonly string[]} */ args,
              /** @type {import('node:child_process').SpawnOptions} */ opts
            ) => {
              spawnCalls.push({args, stdio: opts.stdio});
              const child = spawn(cmd, args, opts);
              spawnedProcs.push(child);
              return child;
            }
          )
        ),
      });

      /** @type {Array<{ code: number|null, line: string }>} */
      const dropCalls = [];
      setRtspDropHandler((_cam, code, line) => {
        dropCalls.push({code, line});
      });

      const directCam = new Camera(
        {
          serial: 'SN0000000662',
          name: 'shed_direct_rtsp',
          mode: 'rtsp',
          rtsp_url: videoOnlyUrl,
          card_show_on_live: false,
        },
        {frame: Buffer.alloc(FRAME, 0x18), lastSeen: '12:00'},
        renderCameraCards
      );
      directCam.attachEncoder({stdin: {writable: true, writableNeedDrain: false, write: () => true}}, Date.now());

      try {
        directCam.beginRtspDirectProbeSession(Date.now());
        startRtspDecoder(directCam);

        const deadline = Date.now() + 2000;
        while (!directCam.getSession().hasGotVideo() && Date.now() < deadline) {
          await delay(20);
        }

        assert.equal(directCam.getSession().hasGotVideo(), true, 'Direct video-only RTSP stream must decode frames');
        assert.equal(
          dropCalls.length,
          0,
          'Pre-video no-audio fallback must respawn without invoking rtspDropCallback, got ' + JSON.stringify(dropCalls)
        );
        assert.equal(spawnCalls.length, 2, 'Expected 1st audio-enabled spawn + 2nd immediate video-only respawn');
        assert.equal(spawnCalls[0].args.includes('pipe:4'), true);
        assert.equal(spawnCalls[1].args.includes('pipe:4'), false);
        assert.equal(
          Array.isArray(spawnCalls[1].stdio) && spawnCalls[1].stdio[4],
          'ignore',
          'Video-only respawn must set stdio[4] to "ignore"'
        );
        assert.equal(directCam.getSession().hasRtspAudioForUrl(videoOnlyUrl), false);

        // End session and reconnect on the same URL -> spawns video-only on the very first attempt!
        stopDecoder(directCam);
        directCam.endSession(Date.now(), {hadVideo: true, closedMode: 'rtsp'});
        spawnCalls.length = 0;
        playHoldOpen = false;

        directCam.beginRtspDirectProbeSession(Date.now() + 6000);
        startRtspDecoder(directCam);
        const secondDeadline = Date.now() + 5000;
        while (!directCam.getSession().hasGotVideo() && Date.now() < secondDeadline) {
          await delay(20);
        }
        assert.equal(directCam.getSession().hasGotVideo(), true);
        assert.equal(spawnCalls.length, 1, 'Latched noAudioRtspUrl must skip pipe:4 on the first try of next session');
        assert.equal(spawnCalls[0].args.includes('pipe:4'), false);
      } finally {
        stopDecoder(directCam);
        for (const p of spawnedProcs) {
          if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
        }
        for (const s of sockets) s.destroy();
        videoOnlyServer.close();
      }
    }
  );
});
