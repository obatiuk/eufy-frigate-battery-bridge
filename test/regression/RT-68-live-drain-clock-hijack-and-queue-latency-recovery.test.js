// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-68: Live Drain Clock Hijack, Standing Queue Latency Recovery & Trace Calibration
 * (docs/regression/RT-68-live-drain-clock-hijack-and-queue-latency-recovery.md).
 */
'use strict';

const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const {spawn: realSpawn} = require('node:child_process');
const {afterEach, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../helpers/test-env');
const {withFreshSrcModules} = require('../helpers/fresh-modules');
const {FRAME} = require('../../src/infra/config');
const {stopMediaTickers} = require('../../src/media/encoder');

const LOOPBACK_HOST = '127.0.0.1';
const RTP_MAGIC = 0x24;
const RTP_MARKER = 0x80;
const RTP_HDR_BYTES = 12;

afterEach(() => {
  stopMediaTickers();
});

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

/**
 * Reserves an ephemeral TCP port on 127.0.0.1 and closes the probe socket.
 *
 * @returns {Promise<number>}
 */
function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = /** @type {net.AddressInfo} */ (srv.address());
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

/**
 * Sends a loopback HTTP GET request and returns status + parsed body text.
 *
 * @param {number} port - Target TCP port.
 * @param {string} reqPath - Request URL path.
 * @returns {Promise<{ status: number, body: string }>}
 */
function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: LOOPBACK_HOST, port, method: 'GET', path: reqPath}, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({status: res.statusCode || 0, body}));
    });
    req.once('error', reject);
    req.end();
  });
}

/**
 * Parses binary 32-byte `.ebtr` records from a segment file path.
 *
 * @param {string} filePath - Absolute path to `trace-N.ebtr`.
 * @returns {Array<{
 *   monoMs: number,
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
function readEbtrRecords(filePath) {
  const buf = fs.readFileSync(filePath);
  const headerLen = buf.readUInt32LE(8);
  const records = [];
  for (let off = 12 + headerLen; off + 32 <= buf.length; off += 32) {
    records.push({
      monoMs: buf.readDoubleLE(off),
      eventId: buf.readUInt16LE(off + 8),
      camId: buf.readUInt8(off + 10),
      flags: buf.readUInt8(off + 11),
      corrId: buf.readUInt32LE(off + 12),
      v0: buf.readInt32LE(off + 16),
      v1: buf.readInt32LE(off + 20),
      v2: buf.readInt32LE(off + 24),
      v3: buf.readInt32LE(off + 28),
    });
  }
  return records;
}

describe('RT-68: Live Drain Clock Hijack, Standing Queue Latency Recovery & Trace Calibration', () => {
  it(
    'RT-68: drives live RTSP at 15.00 fps with 0 live TICK_DRAIN hijacks, 0 >=50ms muxer drain stalls, ' +
      'and recovers a 26-frame connect burst backlog back toward low latency on real FFmpeg',
    async () => {
      // Regression: (1) handleEncoderStdinDrain armed a 62ms (16.13 fps) drainTimer on every routine <5ms live
      // pipe:0 drain whenever liveFrames > 0, hijacking stepVideoTicker (66.67ms) and causing FFmpeg's 15 fps CFR +
      // 64ms audio muxer to block pipe:0 for 67-133ms every ~3 frames; (2) standing liveFrames bursts (24-45 frames)
      // never drained under steady 15.00 fps input, pinning live latency at 1.6-3.0s forever.
      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt68-live-drain-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
          /** @type {Set<import('node:net').Socket>} */
          const sockets = new Set();
          /** @type {number[]} */
          const videoRtpTs = [];
          let markRecordReady = () => {};
          const recordReady = new Promise((resolve) => {
            markRecordReady = () => resolve(undefined);
          });

          const sinkServer = net.createServer((sock) => {
            sockets.add(sock);
            sock.on('error', () => {});
            let buf = Buffer.alloc(0);
            let videoCh = 0;
            sock.on('data', (chunk) => {
              buf = Buffer.concat([buf, chunk]);
              while (buf.length > 0) {
                if (buf[0] === RTP_MAGIC) {
                  if (buf.length < 4) break;
                  const ch = buf[1];
                  const len = buf.readUInt16BE(2);
                  if (buf.length < 4 + len) break;
                  const rtp = buf.subarray(4, 4 + len);
                  buf = buf.subarray(4 + len);
                  if (ch === videoCh && rtp.length >= RTP_HDR_BYTES && (rtp[1] & RTP_MARKER) !== 0) {
                    videoRtpTs.push(rtp.readUInt32BE(4));
                  }
                } else {
                  const end = buf.indexOf('\r\n\r\n');
                  if (end < 0) break;
                  const lines = buf.subarray(0, end).toString('utf8').split('\r\n');
                  const [method, uri] = (lines[0] || '').split(' ');
                  const cseq = (((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1') + '').trim();
                  const cl = lines.find((l) => /^content-length:/i.test(l));
                  const bodyLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
                  if (buf.length < end + 4 + bodyLen) break;
                  buf = buf.subarray(end + 4 + bodyLen);
                  if (method === 'SETUP') {
                    const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                    const m = tr.match(/interleaved=(\d+-\d+)/i);
                    const inter = m ? m[1] : '0-1';
                    if ((uri || '').includes('streamid=0')) videoCh = Number(inter.split('-')[0]);
                    sock.write(
                      'RTSP/1.0 200 OK\r\nCSeq: ' +
                        cseq +
                        '\r\nSession: 68\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                        inter +
                        '\r\n\r\n'
                    );
                  } else {
                    sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 68\r\n\r\n');
                    if (method === 'RECORD') markRecordReady();
                  }
                }
              }
            });
          });

          const sinkPort = await listenLoopback(sinkServer);
          /** @type {typeof import('../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {typeof import('../../src/media/encoder')|null} */
          let isolatedEncoder = null;
          /** @type {import('node:child_process').ChildProcess|null} */
          let realEncProc = null;
          /** @type {import('../../src/domain/camera').Camera|null} */
          let rt68Cam = null;
          let shuttingDown = false;
          let encStderr = '';

          try {
            isolatedTrace = /** @type {typeof import('../../src/infra/trace')} */ (require('../../src/infra/trace'));
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../src/domain/camera')} */ (
              require('../../src/domain/camera')
            );
            const {renderCameraCards: isolatedRenderCards} =
              /** @type {typeof import('../../src/overlay/card-renderer')} */ (
                require('../../src/overlay/card-renderer')
              );
            const {handleDecodedRtspFrame: isolatedHandleRtsp} =
              /** @type {typeof import('../../src/media/decoder')} */ (require('../../src/media/decoder'));
            isolatedEncoder = /** @type {typeof import('../../src/media/encoder')} */ (
              require('../../src/media/encoder')
            );
            const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;

            const cam = new IsolatedCamera(
              {serial: 'SN0000000681', name: 'rt68_rtsp_cam', mode: 'rtsp', card_show_on_live: false},
              {frame: Buffer.alloc(FRAME, 0x24), lastSeen: '12:00'},
              isolatedRenderCards
            );
            rt68Cam = cam;

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'full',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            isolatedEncoder.configureEncoderHooks({
              isShuttingDown: () => shuttingDown,
              spawn: /** @type {typeof import('node:child_process').spawn} */ (
                /** @type {unknown} */ (
                  (
                    /** @type {string} */ cmd,
                    /** @type {readonly string[]} */ args,
                    /** @type {import('node:child_process').SpawnOptions} */ opts
                  ) => {
                    const patched = [...args];
                    const rtspUrlIdx = patched.findIndex((a) => a.startsWith('rtsp://'));
                    assert.equal(rtspUrlIdx >= 0, true, 'Expected rtsp:// publish URL in encoder args');
                    patched[rtspUrlIdx] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/rt68_rtsp_cam';
                    const proc = realSpawn(cmd, patched, opts);
                    if (proc.stderr) {
                      proc.stderr.on('data', (d) => {
                        encStderr += String(d);
                      });
                    }
                    realEncProc = proc;
                    return proc;
                  }
                )
              ),
            });

            isolatedEncoder.startEncoder(cam);
            isolatedEncoder.startMediaTickers([cam]);
            await Promise.race([recordReady, delay(2000)]);
            await delay(100);

            const wakeAt = Date.now();
            cam.beginRtspWakeSession(wakeAt);
            cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: 60_000});

            const frameBuf = Buffer.alloc(FRAME, 0x42);
            const rtpBefore = videoRtpTs.length;
            // Frame 0 + 26-frame initial RTSP connect burst (matching real garage_camera connect burst)
            isolatedHandleRtsp(cam, frameBuf, Date.now());
            const frame0Enc = /** @type {import('node:child_process').ChildProcess|null} */ (realEncProc);
            if (frame0Enc && frame0Enc.stdin && frame0Enc.stdin.writableNeedDrain) {
              await Promise.race([once(frame0Enc.stdin, 'drain'), delay(40)]);
            }
            for (let b = 1; b <= 26; b++) {
              frameBuf[0] = (0x42 + b) & 0xff;
              isolatedHandleRtsp(cam, frameBuf, Date.now());
            }
            assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 26);

            // Stream steady 15.00 fps arrivals for 7.5s (112 frames) via wallclock deadline loop
            const steadyT0 = performance.now();
            for (let i = 1; i <= 112; i++) {
              const dueMs = (i * 1000) / 15;
              const remain = dueMs - (performance.now() - steadyT0);
              if (remain > 1) {
                await delay(Math.floor(remain));
              }
              frameBuf[0] = (0x60 + i) & 0xff;
              isolatedHandleRtsp(cam, frameBuf, Date.now());
            }
            await delay(100);

            const remainingQueue = cam.getFrames().getBufferedLiveFrameCount();
            assert.equal(
              cam.toStatusSummary(Date.now()).session.dropped_frames,
              0,
              'Connect burst + steady 15 fps must suffer 0 overflow drops'
            );
            assert.equal(
              remainingQueue <= 10,
              true,
              'Standing 26-frame connect burst backlog must recover down to <=10 frames under steady 15 fps, got ' +
                remainingQueue
            );

            shuttingDown = true;
            isolatedEncoder.stopMediaTickers();
            const proc = /** @type {import('node:child_process').ChildProcess|null} */ (realEncProc);
            if (proc) {
              if (proc.stdin) proc.stdin.end();
              const aud = proc.stdio ? proc.stdio[3] : null;
              if (aud && 'end' in aud && typeof aud.end === 'function') aud.end();
              await Promise.race([new Promise((r) => proc.once('close', r)), delay(1500)]);
            }
            await isolatedTrace.closeTraceSession();
            isolatedTrace = null;

            const records = readEbtrRecords(path.join(traceDir, 'trace-0.ebtr'));
            const activeSessionId = cam.getSession().getId();
            const liveTickDrains = records.filter(
              (r) => r.eventId === TRACE_EVENTS.TICK_DRAIN && r.camId === 0 && r.corrId === activeSessionId
            );
            assert.equal(
              liveTickDrains.length,
              0,
              'Live RTSP streams must not arm competing 62ms TICK_DRAIN timers, got ' + liveTickDrains.length
            );

            const stalledDrains = records.filter(
              (r) =>
                r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN &&
                r.camId === 0 &&
                r.corrId === activeSessionId &&
                r.v0 >= 50_000
            );
            assert.equal(
              stalledDrains.length,
              0,
              'Unified 15.00 fps live cadence must cause 0 >=50ms muxer drain stalls, got ' + stalledDrains.length
            );

            const bpSkips = records.filter(
              (r) =>
                r.eventId === TRACE_EVENTS.ENC_FRAME_SKIP &&
                r.camId === 0 &&
                r.corrId === activeSessionId &&
                (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0
            );
            assert.equal(bpSkips.length, 0, 'Steady 15.00 fps live cadence must emit 0 backpressured frame skips');

            const liveWrites = records.filter(
              (r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE && r.camId === 0 && r.corrId === activeSessionId
            );
            // Skip index 0 (Frame 0's intentional 0ms wake commit right after the preceding waking/asleep card write).
            const steadyLiveWrites = liveWrites.slice(1);
            assert.equal(steadyLiveWrites.length >= 90, true, 'Expected >=90 steady live encoder writes');
            const fastForwardWrites = steadyLiveWrites.filter((r) => r.v1 > 0 && r.v1 < 30_000);
            assert.equal(
              fastForwardWrites.length,
              0,
              'Latency recovery thinning must emit 0 <30ms fast-forward writes'
            );
            assert.equal((encStderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Expected 0 Non-monotonic DTS');

            const steadyRtp = videoRtpTs.slice(rtpBefore + 3);
            assert.equal(steadyRtp.length >= 90, true, 'Expected >=90 RTP video packets over 7.5s live run');
            for (let i = 1; i < steadyRtp.length; i++) {
              assert.equal(
                (steadyRtp[i] - steadyRtp[i - 1]) >>> 0,
                6000,
                'Expected exact 6000-tick 15 fps CFR RTP steps'
              );
            }
          } finally {
            shuttingDown = true;
            if (isolatedEncoder) {
              isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
              isolatedEncoder.stopMediaTickers();
              if (rt68Cam) {
                isolatedEncoder.stopEncoder(rt68Cam);
              }
            }
            const proc = /** @type {import('node:child_process').ChildProcess|null} */ (realEncProc);
            if (proc && proc.exitCode === null) {
              proc.kill('SIGKILL');
              await Promise.race([new Promise((r) => proc.once('close', r)), delay(1000)]);
            }
            if (isolatedEncoder) {
              isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
            }
            if (isolatedTrace) await isolatedTrace.closeTraceSession();
            for (const s of sockets) s.destroy();
            sinkServer.close();
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'RT-68: awaits initTraceSession before spawning boot encoders so trace-0.ebtr ' + 'captures initial ENC_SPAWN',
    async () => {
      // Regression: src/app.js invoked void initTraceSession(cams) without awaiting before spawning boot encoders,
      // causing every initial boot ENC_SPAWN record to fire before trace-0.ebtr opened (0 ENC_SPAWN recorded on boot).
      const bootDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt68-boot-trace-'));
      const binDir = path.join(bootDir, 'bin');
      const traceDir = path.join(bootDir, 'traces');
      fs.mkdirSync(binDir, {recursive: true});
      fs.writeFileSync(path.join(binDir, 'ffmpeg'), '#!/bin/sh\ncat >/dev/null\n', {mode: 0o755});
      const configPath = path.join(bootDir, 'config.yaml');
      fs.writeFileSync(
        configPath,
        'cameras:\n  - serial: SN0000000682\n    name: boot_cam_a\n    mode: rtsp\n' +
          '  - serial: SN0000000683\n    name: boot_cam_b\n    mode: rtsp\n',
        'utf8'
      );

      const httpPort = await reservePort();
      const baseCleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) =>
            k !== 'NODE_TEST_CONTEXT' &&
            !k.startsWith('BRIDGE_') &&
            !k.startsWith('EUFY_WS_') &&
            !k.startsWith('EUFY_SDK_') &&
            !k.startsWith('FRIGATE_') &&
            !k.startsWith('GO2RTC_') &&
            k !== 'HA_WEBHOOK_URL'
        )
      );

      const child = realSpawn(process.execPath, [path.join(REPO_ROOT, 'src/app.js')], {
        cwd: REPO_ROOT,
        env: {
          ...baseCleanEnv,
          PATH: binDir + path.delimiter + (process.env.PATH || ''),
          BRIDGE_CONFIG: configPath,
          BRIDGE_CACHE_DIR: path.join(bootDir, 'cache'),
          BRIDGE_HTTP_PORT: String(httpPort),
          BRIDGE_LOG_LEVEL: 'error',
          BRIDGE_TRACE_DIR: traceDir,
          BRIDGE_TRACE_MODE: 'full',
          BRIDGE_EUFY_ADAPTER: 'eufy-ws',
          EUFY_WS_URL: 'ws://127.0.0.1:1',
          FRIGATE_URL: 'http://127.0.0.1:1',
          GO2RTC_URL: 'http://127.0.0.1:1',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });

      try {
        const readyDeadline = Date.now() + 5000;
        let traceActive = false;
        while (Date.now() < readyDeadline) {
          try {
            const [traceResp, statusResp] = await Promise.all([
              httpGet(httpPort, '/api/trace/summary'),
              httpGet(httpPort, '/api/status'),
            ]);
            if (traceResp.status === 200 && statusResp.status === 200) {
              const traceParsed = JSON.parse(traceResp.body);
              const statusParsed = JSON.parse(statusResp.body);
              const cams = Array.isArray(statusParsed.cameras) ? statusParsed.cameras : [];
              const bothRunning =
                cams.length === 2 &&
                cams.every((/** @type {{ encoder?: { running?: boolean } }} */ c) =>
                  Boolean(c.encoder && c.encoder.running)
                );
              if (traceParsed.enabled && traceParsed.active && bothRunning) {
                traceActive = true;
                break;
              }
            }
          } catch {
            // Wait until HTTP listener binds, trace opens, and both encoders boot.
          }
          await delay(50);
        }
        assert.equal(traceActive, true, 'Expected /api/trace/summary active and both boot encoders running');

        const exitPromise = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await Promise.race([exitPromise, delay(3000)]);

        const {TRACE_EVENTS} = require('../../src/infra/trace');
        const records = readEbtrRecords(path.join(traceDir, 'trace-0.ebtr'));
        const encSpawns = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_SPAWN);
        assert.equal(
          encSpawns.length >= 2,
          true,
          'trace-0.ebtr must capture initial ENC_SPAWN for both boot cameras, got ' + encSpawns.length
        );
        const camIds = new Set(encSpawns.map((r) => r.camId));
        assert.equal(camIds.has(0) && camIds.has(1), true, 'Expected boot ENC_SPAWN for cam 0 and cam 1');
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(bootDir, {recursive: true, force: true});
      }
    }
  );
});
