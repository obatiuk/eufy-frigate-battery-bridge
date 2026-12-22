// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-67: Unified Playout Clocks, 45-Frame FIFO, Detach Guard & 50 ms Drain Gate
 * (docs/regression/RT-67-unified-playout-clocks-and-drain-backpressure-gate.md).
 */
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {spawn: realSpawn} = require('node:child_process');
const {afterEach, describe, it, mock} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const {withFreshSrcModules} = require('../helpers/fresh-modules');
const {FRAME} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {MAX_LIVE_BURST_FRAMES} = require('../../src/domain/camera/frame-pipeline');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {handleDecodedRtspFrame, stopDecoder} = require('../../src/media/decoder');
const {
  configureEncoderHooks,
  startEncoder,
  startMediaTickers,
  stopEncoder,
  stopMediaTickers,
} = require('../../src/media/encoder');

const LOOPBACK_HOST = '127.0.0.1';
const RTP_MAGIC = 0x24;
const RTP_MARKER = 0x80;
const RTP_HDR_BYTES = 12;

afterEach(() => {
  stopMediaTickers();
  mock.timers.reset();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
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

describe('RT-67: Unified Playout Clocks, 45-Frame FIFO, Detach Guard & 50 ms Drain Gate', () => {
  it(
    'RT-67: absorbs a 36-frame Wi-Fi stall burst in the 45-frame FIFO, paces real FFmpeg RTSP at 15.00 fps ' +
      'without 50 fps catch-up clumps, and guards mid-session detach snapshots',
    async (t) => {
      // Regression RT-67: (1) competing video callers (33ms liveCatchupTimer, 20ms 50 fps catch-up sprints, and
      // synchronous decoder.js Frame 1..N pushFrameToEncoder double-calls) dumped bursts at 50 fps into FFmpeg CFR
      // grid-snap, causing visible fast-forward clumps and drops; (2) MAX_LIVE_BURST_FRAMES=30 dropped frames on 2.4s
      // Wi-Fi TCP stalls; (3) resetActiveFrames() left lastFrame aliasing liveFrameRing[0|1] and leaked liveFrames.
      assert.equal(MAX_LIVE_BURST_FRAMES, 45, 'MAX_LIVE_BURST_FRAMES must hold 45 frames (3.0s at 15 fps)');

      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      /** @type {number[]} */
      const videoRtpTs = [];
      /** @type {Array<{ rtpTs: number, auHdrBits: number }>} */
      const audioRtp = [];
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
              if (ch === videoCh && rtp.length >= RTP_HDR_BYTES && (rtp[1] & RTP_MARKER) !== 0) {
                videoRtpTs.push(rtp.readUInt32BE(4));
              } else if (ch === audioCh && rtp.length >= RTP_HDR_BYTES + 4) {
                audioRtp.push({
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
              buf = buf.subarray(end + 4 + bodyLen);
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
                    '\r\nSession: 67\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 67\r\n\r\n');
                if (method === 'RECORD') {
                  markRecordReady();
                }
              }
            }
          }
        });
      });

      const sinkPort = await listenLoopback(sinkServer);
      const cam = new Camera(
        {serial: 'SN0000000671', name: 'rt67_rtsp_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '12:00'},
        renderCameraCards
      );

      /** @type {import('node:child_process').ChildProcess|null} */
      let spawnedEnc = null;
      /** @type {number[]} */
      const liveWriteMonoTimes = [];
      let trackingBurstWrites = false;
      let stderr = '';
      let shuttingDown = false;

      configureEncoderHooks({
        isShuttingDown: () => shuttingDown,
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            (
              /** @type {string} */ cmd,
              /** @type {readonly string[]} */ args,
              /** @type {import('node:child_process').SpawnOptions} */ opts
            ) => {
              const patched = [...args];
              patched[patched.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/rt67_rtsp_cam';
              const proc = realSpawn(cmd, patched, opts);
              if (proc.stderr) {
                proc.stderr.on('data', (d) => {
                  stderr += String(d);
                });
              }
              if (proc.stdin) {
                const origWrite = proc.stdin.write.bind(proc.stdin);
                proc.stdin.write = /** @type {typeof proc.stdin.write} */ (
                  (/** @type {Uint8Array} */ chunk, /** @type {unknown[]} */ ...rest) => {
                    if (trackingBurstWrites) {
                      liveWriteMonoTimes.push(performance.now());
                    }
                    return origWrite(
                      chunk,
                      .../** @type {[BufferEncoding, (error: Error|null|undefined) => void]} */ (rest)
                    );
                  }
                );
              }
              spawnedEnc = proc;
              return proc;
            }
          )
        ),
      });

      try {
        startEncoder(cam);
        startMediaTickers([cam]);
        await Promise.race([recordReady, delay(2000)]);
        await delay(80);

        const wakeAt = Date.now();
        cam.beginRtspWakeSession(wakeAt);
        cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: 60_000});

        const selectSpy = t.mock.method(cam, 'selectEncoderFrame');
        const wedgedSpy = t.mock.method(cam.getFrames(), 'isEncoderWedged');

        const burstSample = Buffer.alloc(FRAME, 0x40);
        trackingBurstWrites = true;
        const rtpBeforeBurst = videoRtpTs.length;

        // Frame 0 commits and writes immediately; Frames 1..36 (2.4s burst > old 30-frame cap) queue in liveFrames
        handleDecodedRtspFrame(cam, burstSample, Date.now());
        const callsAfterFrame0 = selectSpy.mock.callCount() + wedgedSpy.mock.callCount();
        assert.equal(callsAfterFrame0, 1, 'Frame 0 must invoke pushFrameToEncoder once');

        const burstBase = Date.now();
        for (let b = 1; b <= 36; b++) {
          burstSample[0] = (0x40 + b) & 0xff;
          handleDecodedRtspFrame(cam, burstSample, burstBase + (b % 4));
        }
        assert.equal(
          selectSpy.mock.callCount() + wedgedSpy.mock.callCount(),
          callsAfterFrame0,
          'Burst Frames 1..36 must append to liveFrames with 0 synchronous pushFrameToEncoder calls'
        );
        assert.equal(
          cam.toStatusSummary().session.dropped_frames,
          0,
          '45-frame FIFO must absorb a 36-frame (2.4s) Wi-Fi TCP stall burst with 0 dropped frames'
        );
        assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 36);

        // Drain ~18 frames over ~1.25s via startMediaTickers (leaving ~18 queued for mid-session detach check)
        const drainDeadline = Date.now() + 2500;
        while (cam.getFrames().getBufferedLiveFrameCount() > 18 && Date.now() < drainDeadline) {
          await delay(20);
        }
        trackingBurstWrites = false;

        assert.equal(liveWriteMonoTimes.length >= 15, true, 'Expected >=15 paced live frame writes during burst drain');
        for (let i = 2; i < liveWriteMonoTimes.length; i++) {
          const deltaMs = liveWriteMonoTimes[i] - liveWriteMonoTimes[i - 1];
          assert.equal(
            deltaMs >= 50,
            true,
            'Burst drain must pace at ~66.7ms (15 fps) without 20ms (50 fps) or 33ms catch-up sprints, got ' +
              deltaMs.toFixed(1) +
              'ms'
          );
        }

        // Mid-session RTSP clip-boundary stopDecoder() while queued liveFrames > 0 and lastFrame aliases liveFrameRing
        const queuedBeforeDetach = cam.getFrames().getBufferedLiveFrameCount();
        assert.equal(queuedBeforeDetach >= 8, true);
        const liveRing = cam.getFrames().getLiveFrameRing();
        assert.ok(liveRing, 'Expected liveFrameRing to be initialized');
        // Commit two ring slots so prevFrame -> lastFrame aliases liveFrameRing[0|1] right before mid-session detach
        const aliasSlot0 = cam.getFrames().acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xab));
        cam.recordDecodedFrame(aliasSlot0, aliasSlot0, {now: Date.now(), lastSeenHm: '12:05'});
        const aliasSlot1 = cam.getFrames().acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xac));
        cam.recordDecodedFrame(aliasSlot1, aliasSlot1, {now: Date.now(), lastSeenHm: '12:05'});
        assert.equal(
          cam.getFrames().getLastFrame() === liveRing[0] || cam.getFrames().getLastFrame() === liveRing[1],
          true
        );

        const poolBeforeDetach = cam.getFrames().getDownloadFramePoolCount();
        cam.getSession().getDecoder().attach({pid: 0, stdin: null, stdout: null});
        stopDecoder(cam);

        assert.equal(cam.getFrames().getBufferedLiveFrameCount(), 0);
        assert.equal(
          cam.getFrames().getDownloadFramePoolCount() >= poolBeforeDetach + queuedBeforeDetach,
          true,
          'resetActiveFrames() on mid-session detach must recycle all queued liveFrames into downloadFramePool'
        );
        const detachedSnap = cam.getFrames().getLastFrame();
        assert.ok(detachedSnap);
        assert.equal(detachedSnap[0], 0xab);
        assert.equal(detachedSnap !== liveRing[0] && detachedSnap !== liveRing[1], true);

        // Overwrite both liveFrameRing slots on re-wake: detached snapshotHoldBuf must stay untouched (0xab)
        cam.getFrames().acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xcd));
        cam.getFrames().acquireNextLiveFrameSlot(Buffer.alloc(FRAME, 0xef));
        assert.equal(detachedSnap[0], 0xab, 'snapshotHoldBuf must guard lastFrame across re-wake liveFrameRing writes');

        await delay(250);
        shuttingDown = true;
        stopMediaTickers();
        const proc = /** @type {import('node:child_process').ChildProcess|null} */ (spawnedEnc);
        if (proc) {
          if (proc.stdin) {
            proc.stdin.end();
          }
          const aud = proc.stdio ? proc.stdio[3] : null;
          if (aud && 'end' in aud && typeof aud.end === 'function') {
            aud.end();
          }
          await Promise.race([new Promise((r) => proc.once('close', r)), delay(1500)]);
        }

        assert.equal(
          (stderr.match(/Non-monotonic DTS/gi) || []).length,
          0,
          'Real FFmpeg must emit 0 Non-monotonic DTS'
        );
        const burstRtp = videoRtpTs.slice(rtpBeforeBurst + 2);
        assert.equal(burstRtp.length >= 12, true, 'Expected >=12 RTP video packets from burst drain');
        for (let i = 1; i < burstRtp.length; i++) {
          assert.equal(
            (burstRtp[i] - burstRtp[i - 1]) >>> 0,
            6000,
            '15.00 fps CFR output must emit exact 6000-tick (66.67ms) 90 kHz RTP steps'
          );
        }
        assert.equal(audioRtp.length >= 12, true, 'Expected >=12 unbatched AAC RTP packets');
        for (let i = 0; i < audioRtp.length; i++) {
          assert.equal(audioRtp[i].auHdrBits, 16);
          if (i > 0) {
            assert.equal((audioRtp[i].rtpTs - audioRtp[i - 1].rtpTs) >>> 0, 1024);
          }
        }
      } finally {
        shuttingDown = true;
        stopMediaTickers();
        stopEncoder(cam);
        const proc = /** @type {import('node:child_process').ChildProcess|null} */ (spawnedEnc);
        if (proc && proc.exitCode === null) {
          proc.kill('SIGKILL');
        }
        for (const s of sockets) {
          s.destroy();
        }
        sinkServer.close();
      }
    }
  );

  it(
    'RT-67: gates adaptive trace windows and ENC_FRAME_SKIP on >=50ms stdin drain stalls ' +
      'while preserving the 10s wedged-pipe SIGKILL watchdog',
    async () => {
      // Regression RT-67: emitEncStdinWriteTrace triggered adaptive trace windows on routine 1-5ms 1.38 MB pipe:0
      // backpressure, and handleBackpressuredEncoderTick emitted ENC_FRAME_SKIP without a >=50ms drain gate.
      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt67-adaptive-gate-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
          /** @type {typeof import('../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {typeof import('../../src/media/encoder')|null} */
          let isolatedEncoder = null;
          /** @type {import('node:child_process').ChildProcess|null} */
          let realEncProc = null;
          let stoppedProc = false;

          try {
            isolatedTrace = /** @type {typeof import('../../src/infra/trace')} */ (require('../../src/infra/trace'));
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../src/domain/camera')} */ (
              require('../../src/domain/camera')
            );
            const {renderCameraCards: isolatedRenderCards} =
              /** @type {typeof import('../../src/overlay/card-renderer')} */ (
                require('../../src/overlay/card-renderer')
              );
            isolatedEncoder = /** @type {typeof import('../../src/media/encoder')} */ (
              require('../../src/media/encoder')
            );
            const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;

            const cam = new IsolatedCamera(
              {serial: 'SN0000000672', name: 'rt67_trace_gate_cam', mode: 'rtsp', card_show_on_live: false},
              {frame: Buffer.alloc(FRAME, 0x25), lastSeen: '12:00'},
              isolatedRenderCards
            );
            cam.getFrames().setTraceCamId(1);

            let shuttingDown = false;
            let outBytes = 0;
            isolatedEncoder.configureEncoderHooks({
              isShuttingDown: () => shuttingDown,
              spawn: /** @type {typeof import('node:child_process').spawn} */ (
                /** @type {unknown} */ (
                  (/** @type {string} */ cmd, /** @type {readonly string[]} */ args) => {
                    const patched = [...args];
                    const rtspIdx = patched.indexOf('rtsp');
                    if (rtspIdx > 0 && patched[rtspIdx - 1] === '-f') {
                      patched.splice(rtspIdx - 1, 5, '-f', 'mpegts', 'pipe:1');
                    }
                    const proc = realSpawn(cmd, patched, {stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe']});
                    if (proc.stdout) {
                      proc.stdout.on('data', (chunk) => {
                        outBytes += chunk.length;
                      });
                    }
                    realEncProc = proc;
                    return proc;
                  }
                )
              ),
            });

            // Warm up real FFmpeg encoder with startMediaTickers and complete WAKING_RTSP -> STREAMING_LIVE BEFORE
            // starting adaptive trace capture so neither cold mux probing nor SESSION_WAKE_TRACE_HOLD_MS pre-opens
            // window.
            isolatedEncoder.startEncoder(cam);
            isolatedEncoder.startMediaTickers([cam]);
            const readyDeadline = Date.now() + 2500;
            while (outBytes === 0 && Date.now() < readyDeadline) {
              await delay(20);
            }
            assert.equal(outBytes > 0, true, 'Expected real FFmpeg mpegts stdout bytes after warmup');
            const wakeNow = Date.now();
            cam.beginRtspWakeSession(wakeNow);
            cam.applyMotionTrigger(wakeNow, {reason: 'motion detected', ms: 60_000});
            cam.markRtspFrameReceived(wakeNow + 5);
            const liveBuf = Buffer.alloc(FRAME, 0x50);
            cam.recordDecodedFrame(liveBuf, liveBuf, {now: Date.now(), lastSeenHm: '12:06'});
            await delay(90);

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'adaptive',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });
            const initSum = isolatedTrace.getTraceSummary();
            assert.equal(initSum.enabled && initSum.window_active, false);

            // 1. Routine 1.38 MB real pipe:0 writes (<50ms drain) + sub-50ms backpressured tick must NOT open adaptive
            //    trace window or emit ENC_FRAME_SKIP.
            for (let i = 0; i < 5; i++) {
              await delay(67);
              liveBuf[0] = 0x52 + i;
              cam.recordDecodedFrame(liveBuf, liveBuf, {now: Date.now(), lastSeenHm: '12:06'});
              isolatedEncoder.pushFrameToEncoder(cam, Date.now());
              if (cam.getFrames().isEncoderStdinBackpressured()) {
                // Immediate sub-50ms tick while 1.38 MB frame is still draining into FFmpeg
                isolatedEncoder.pushFrameToEncoder(cam, Date.now() + 2);
              }
            }
            await delay(30);
            const routineSum = isolatedTrace.getTraceSummary();
            assert.equal(
              routineSum.enabled && routineSum.window_active,
              false,
              'Routine <50ms 1.38 MB pipe:0 backpressure must NOT trigger adaptive trace window'
            );

            // 2. Freeze real FFmpeg with SIGSTOP so pipe:0 genuinely stalls >=50ms, tick encoder, then resume SIGCONT
            const encProc = /** @type {import('node:child_process').ChildProcess|null} */ (realEncProc);
            assert.ok(encProc && encProc.stdin);
            encProc.kill('SIGSTOP');
            stoppedProc = true;

            for (let fill = 0; fill < 6 && !cam.getFrames().isEncoderStdinBackpressured(); fill++) {
              liveBuf[0] = 0x80 + fill;
              cam.recordDecodedFrame(liveBuf, liveBuf, {now: Date.now() + fill, lastSeenHm: '12:06'});
              isolatedEncoder.pushFrameToEncoder(cam, Date.now() + fill);
            }
            assert.equal(
              cam.getFrames().isEncoderStdinBackpressured(),
              true,
              'SIGSTOPped FFmpeg pipe:0 must backpressure'
            );
            const preGateSum = isolatedTrace.getTraceSummary();
            assert.equal(
              preGateSum.enabled && preGateSum.window_active,
              false,
              'emitEncStdinWriteTrace must record backpressureSinceMonoMs without opening adaptive window at 0ms'
            );

            await delay(65);
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
            const postGateSum = isolatedTrace.getTraceSummary();
            assert.equal(
              postGateSum.enabled && postGateSum.window_active,
              true,
              '>=50ms pipe:0 drain stall must open adaptive trace window in handleBackpressuredEncoderTick'
            );

            encProc.kill('SIGCONT');
            stoppedProc = false;
            await delay(80);

            // 3. Verify >10s wedged-pipe SIGKILL watchdog remains intact
            /** @type {string[]} */
            const wedgedSignals = [];
            const wedgedCam = new IsolatedCamera(
              {serial: 'SN0000000673', name: 'rt67_wedged_cam', mode: 'rtsp'},
              {frame: Buffer.alloc(FRAME, 0x30), lastSeen: '12:00'},
              isolatedRenderCards
            );
            wedgedCam.attachEncoder(
              {
                pid: 9991,
                stdin: {writable: true, writableNeedDrain: true, write: () => false},
                kill(sig) {
                  wedgedSignals.push(String(sig || ''));
                  return true;
                },
              },
              10_000
            );
            isolatedEncoder.pushFrameToEncoder(wedgedCam, 15_000);
            assert.deepEqual(wedgedSignals, []);
            isolatedEncoder.pushFrameToEncoder(wedgedCam, 20_500);
            assert.deepEqual(wedgedSignals, ['SIGKILL'], '>10s wedged stdin must still SIGKILL encoder process');

            shuttingDown = true;
            isolatedEncoder.stopMediaTickers();
            await new Promise((resolve) => {
              encProc.once('close', () => resolve(null));
              if (encProc.stdin) {
                encProc.stdin.end();
              }
              const aud = encProc.stdio ? encProc.stdio[3] : null;
              if (aud && 'end' in aud && typeof aud.end === 'function') {
                aud.end();
              }
            });

            await isolatedTrace.closeTraceSession();
            isolatedTrace = null;

            const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
            const headerLen = ebtrBuf.readUInt32LE(8);
            /** @type {Array<{ eventId: number, camId: number, flags: number, v0: number, v3: number }>} */
            const records = [];
            for (let off = 12 + headerLen; off < ebtrBuf.length; off += 32) {
              records.push({
                eventId: ebtrBuf.readUInt16LE(off + 8),
                camId: ebtrBuf.readUInt8(off + 10),
                flags: ebtrBuf.readUInt8(off + 11),
                v0: ebtrBuf.readInt32LE(off + 16),
                v3: ebtrBuf.readInt32LE(off + 28),
              });
            }

            const bpSkips = records.filter(
              (r) =>
                r.eventId === TRACE_EVENTS.ENC_FRAME_SKIP &&
                r.camId === 1 &&
                (r.flags & TRACE_FLAGS.BACKPRESSURED) !== 0
            );
            assert.equal(
              bpSkips.length >= 1,
              true,
              'Expected >=1 backpressured ENC_FRAME_SKIP on >=50ms SIGSTOP stall'
            );
            for (const sk of bpSkips) {
              assert.equal(sk.v3, 1, 'Expected SKIP_REASON_BACKPRESSURE (1)');
              assert.equal(
                sk.flags,
                TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.ANOMALY,
                'Every backpressured ENC_FRAME_SKIP must pass the >=50ms gate and carry BACKPRESSURED | ANOMALY'
              );
            }
            const camDrains = records.filter((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_DRAIN && r.camId === 1);
            assert.equal(
              camDrains.some((d) => d.v0 >= 50_000 && (d.flags & TRACE_FLAGS.ANOMALY) !== 0),
              true,
              'Expected ENC_STDIN_DRAIN with blockedUs >= 50000 and ANOMALY after SIGCONT'
            );
          } finally {
            const proc = /** @type {import('node:child_process').ChildProcess|null} */ (realEncProc);
            if (proc && proc.exitCode === null) {
              if (stoppedProc) {
                proc.kill('SIGCONT');
              }
              proc.kill('SIGKILL');
            }
            if (isolatedEncoder) {
              isolatedEncoder.stopMediaTickers();
              isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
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
});
