// Verify: Hardware acceleration codec selection and fallback heuristics in src/media/encoder/hwaccel.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for hardware acceleration codec selection and fallback heuristics (src/media/encoder/hwaccel.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {FRAME} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {buildVideoCodecArgs, tryFallbackHwaccelEncoder} = require('../../../../src/media/encoder/hwaccel');

describe('Encoder Hardware Acceleration (src/media/encoder/hwaccel.js)', () => {
  it(
    'falls back across real FFmpeg h264_vaapi VBR -> QP 24 -> software libx264 (<5s exits) ' +
      'and publishes 15 fps CFR RTSP + unbatched AAC RTP with 0 Non-monotonic DTS',
    async () => {
      // Verify: when BRIDGE_HWACCEL=vaapi, <5s VBR rate-control rejection latches vaapiCqpFallback=true, logs WARN,
      // and restarts with -qp 24 after 1s; a second <5s failure disables hwaccel -> libx264, which streams 15 fps CFR
      // SPS VUI (1/30, fix=1) and 1-frame RFC 3640 AAC RTP with 0 Non-monotonic DTS.
      const net = require('node:net');
      const {spawn: realSpawn, spawnSync} = require('node:child_process');
      const {setTimeout: delay} = require('node:timers/promises');

      await withFreshSrcModules({BRIDGE_HWACCEL: 'vaapi', BRIDGE_HWACCEL_DEVICE: __filename}, async () => {
        /** @type {Array<{ args: string[], proc: import('node:child_process').ChildProcess }>} */
        const spawned = [];
        /** @type {Set<import('node:net').Socket>} */
        const sockets = new Set();
        /** @type {number[]} */
        const videoRtpTs = [];
        /** @type {number[]} */
        const audioAuHdrBits = [];
        /** @type {Buffer[]} */
        const videoNals = [];
        let announceSdp = '';
        let videoCh = 0;
        let audioCh = 2;
        let markRecord = () => {};
        const recordReady = new Promise((resolve) => {
          markRecord = () => resolve(undefined);
        });

        const sink = net.createServer((sock) => {
          sockets.add(sock);
          sock.on('error', () => {});
          let buf = Buffer.alloc(0);
          sock.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length > 0) {
              if (buf[0] === 0x24) {
                if (buf.length < 4) break;
                const ch = buf[1];
                const len = buf.readUInt16BE(2);
                if (buf.length < 4 + len) break;
                const rtp = buf.subarray(4, 4 + len);
                buf = buf.subarray(4 + len);
                if (ch === videoCh && rtp.length > 12) {
                  const payload = rtp.subarray(12);
                  const nalType = payload[0] & 0x1f;
                  if (nalType >= 1 && nalType <= 23 && videoNals.length < 4) {
                    videoNals.push(Buffer.from(payload));
                  }
                  if ((rtp[1] & 0x80) !== 0) {
                    videoRtpTs.push(rtp.readUInt32BE(4));
                  }
                } else if (ch === audioCh && rtp.length >= 16) {
                  audioAuHdrBits.push(rtp.readUInt16BE(12));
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
                const body = buf.subarray(end + 4, end + 4 + bodyLen).toString('utf8');
                buf = buf.subarray(end + 4 + bodyLen);
                if (method === 'ANNOUNCE') announceSdp = body;
                if (method === 'SETUP') {
                  const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                  const m = tr.match(/interleaved=(\d+-\d+)/i);
                  const inter = m ? m[1] : '0-1';
                  if ((uri || '').includes('streamid=0')) videoCh = Number(inter.split('-')[0]);
                  if ((uri || '').includes('streamid=1')) audioCh = Number(inter.split('-')[0]);
                  sock.write(
                    'RTSP/1.0 200 OK\r\nCSeq: ' +
                      cseq +
                      '\r\nSession: 5\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                      inter +
                      '\r\n\r\n'
                  );
                } else {
                  sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 5\r\n\r\n');
                  if (method === 'RECORD') markRecord();
                }
              }
            }
          });
        });

        const port = await new Promise((resolve, reject) => {
          sink.once('error', reject);
          sink.listen(0, '127.0.0.1', () => {
            const addr = sink.address();
            resolve(addr && typeof addr === 'object' ? addr.port : 0);
          });
        });

        /** @type {typeof import('../../../../src/media/encoder')|null} */
        let isolatedEncoder = null;
        /** @type {typeof import('../../../../src/infra/logger')|null} */
        let isolatedLogger = null;
        /** @type {(() => void)|null} */
        let restoreWarn = null;
        /** @type {string[]} */
        const warnMessages = [];
        /** @type {import('../../../../src/domain/camera').Camera|null} */
        let fallbackCam = null;
        let swStderr = '';

        try {
          isolatedLogger = /** @type {typeof import('../../../../src/infra/logger')} */ (
            require('../../../../src/infra/logger')
          );
          const origWarn = isolatedLogger.log.warn;
          isolatedLogger.log.warn = (_scope, ...parts) => {
            warnMessages.push(parts.join(' '));
          };
          restoreWarn = () => {
            if (isolatedLogger) {
              isolatedLogger.log.warn = origWarn;
            }
          };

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

          const cam = new IsolatedCamera(
            {serial: 'SN0000000505', name: 'vaapi_fallback_cam', mode: 'rtsp', card_show_on_live: false},
            {frame: Buffer.alloc(FRAME, 0x24), lastSeen: '12:00'},
            isolatedRenderCards
          );
          fallbackCam = cam;

          isolatedEncoder.configureEncoderHooks({
            isShuttingDown: () => false,
            spawn: /** @type {typeof import('node:child_process').spawn} */ (
              /** @type {unknown} */ (
                (
                  /** @type {string} */ cmd,
                  /** @type {readonly string[]} */ args,
                  /** @type {import('node:child_process').SpawnOptions} */ opts
                ) => {
                  const origArgs = [...args];
                  const patched = [...args];
                  patched[patched.length - 1] = 'rtsp://127.0.0.1:' + port + '/vaapi_fallback_cam';
                  if (patched.includes('-rc_mode')) {
                    // Trigger a real FFmpeg h264_vaapi rc_mode rate-control rejection at ost_add before hwdevice open
                    const hwInitIdx = patched.indexOf('-init_hw_device');
                    if (hwInitIdx !== -1) {
                      patched.splice(hwInitIdx, 4);
                    }
                    const vfIdx = patched.indexOf('-vf');
                    if (vfIdx !== -1) {
                      patched[vfIdx + 1] = patched[vfIdx + 1].replace(',format=nv12,hwupload', ',format=vaapi');
                    }
                    patched[patched.indexOf('-rc_mode') + 1] = 'UNSUPPORTED_VBR';
                  } else if (patched.includes('h264_vaapi')) {
                    // Tier 2 (-qp 24): point init_hw_device at a non-DRM node so real FFmpeg fails VAAPI initialization
                    const hwInitIdx = patched.indexOf('-init_hw_device');
                    if (hwInitIdx !== -1) {
                      patched[hwInitIdx + 1] = 'vaapi=va:/nonexistent/dri/renderD999';
                    }
                  }
                  const proc = realSpawn(cmd, patched, opts);
                  if (origArgs.includes('libx264') && proc.stderr) {
                    proc.stderr.on('data', (d) => {
                      swStderr += String(d);
                    });
                  }
                  spawned.push({args: origArgs, proc});
                  return proc;
                }
              )
            ),
          });

          isolatedEncoder.startEncoder(cam);
          isolatedEncoder.startMediaTickers([cam]);

          // Wait for Tier 1 (vaapi VBR) -> 1s -> Tier 2 (vaapi -qp 24) -> 1s -> Tier 3 (libx264) RTSP RECORD
          const fallbackDeadline = Date.now() + 3800;
          while (spawned.length < 3 && Date.now() < fallbackDeadline) {
            await delay(40);
          }
          assert.equal(spawned.length, 3, 'Expected VBR -> QP 24 -> libx264 three-stage spawn sequence');

          // Stage 1: h264_vaapi with VBR 2500k/3500k
          assert.equal(spawned[0].args.includes('h264_vaapi'), true);
          assert.equal(spawned[0].args[spawned[0].args.indexOf('-rc_mode') + 1], 'VBR');
          assert.equal(spawned[0].args[spawned[0].args.indexOf('-b:v') + 1], '2500k');
          assert.equal(spawned[0].args[spawned[0].args.indexOf('-maxrate') + 1], '3500k');
          assert.equal(spawned[0].args[spawned[0].args.indexOf('-bufsize') + 1], '3500k');

          // Stage 2: h264_vaapi with Constant QP (-qp 24)
          assert.equal(spawned[1].args.includes('h264_vaapi'), true);
          assert.equal(spawned[1].args[spawned[1].args.indexOf('-qp') + 1], '24');
          assert.equal(spawned[1].args.includes('-rc_mode'), false);

          // Stage 3: software libx264 CFR
          assert.equal(spawned[2].args.includes('libx264'), true);
          assert.equal(spawned[2].args.includes('-x264-params'), false);
          assert.equal(cam.toStatusSummary().encoder.codec, 'libx264');
          assert.equal(cam.toStatusSummary().encoder.hwaccel_fallback, true);
          assert.equal(warnMessages.length >= 2, true, 'Expected WARN logs for VBR->QP24 and QP24->libx264 fallbacks');

          /** @type {ReturnType<typeof setTimeout>|undefined} */
          let recordReadyTimer;
          try {
            await Promise.race([
              recordReady,
              new Promise((_resolve, reject) => {
                recordReadyTimer = setTimeout(
                  () => reject(new Error('Timed out waiting for RTSP RECORD on fallback libx264 encoder')),
                  2000
                );
                recordReadyTimer.unref();
              }),
            ]);
          } finally {
            clearTimeout(recordReadyTimer);
          }
          // Stream 400ms of 5 fps idle via startMediaTickers, then wake into 15 fps live frames
          await delay(420);
          const wakeNow = Date.now();
          cam.beginRtspWakeSession(wakeNow);
          cam.applyMotionTrigger(wakeNow, {reason: 'motion detected', ms: 60_000});
          const liveBuf = Buffer.alloc(FRAME, 0x52);
          for (let i = 0; i < 8; i++) {
            await delay(67);
            liveBuf[0] = 0x52 + i;
            cam.recordDecodedFrame(liveBuf, liveBuf, {now: Date.now(), lastSeenHm: '12:05'});
            isolatedEncoder.pushFrameToEncoder(cam, Date.now());
          }
          await delay(200);

          isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
          isolatedEncoder.stopMediaTickers();
          const swProc = spawned[2].proc;
          if (swProc.stdin) swProc.stdin.end();
          const audIn = swProc.stdio ? swProc.stdio[3] : null;
          if (audIn && 'end' in audIn && typeof audIn.end === 'function') audIn.end();
          /** @type {ReturnType<typeof setTimeout>|undefined} */
          let swCloseTimer;
          try {
            await Promise.race([
              new Promise((r) => swProc.once('close', r)),
              new Promise((_resolve, reject) => {
                swCloseTimer = setTimeout(() => reject(new Error('Timed out waiting for libx264 encoder close')), 1500);
                swCloseTimer.unref();
              }),
            ]);
          } finally {
            clearTimeout(swCloseTimer);
          }

          assert.equal((swStderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Expected 0 Non-monotonic DTS');
          assert.equal(videoRtpTs.length >= 10, true, 'Expected >=10 RTP video packets on fallback libx264 stream');
          for (let i = 1; i < videoRtpTs.length; i++) {
            assert.equal((videoRtpTs[i] - videoRtpTs[i - 1]) >>> 0, 6000);
          }
          assert.equal(audioAuHdrBits.length >= 8, true);
          assert.equal(
            audioAuHdrBits.every((bits) => bits === 16),
            true
          );

          const sprop = /sprop-parameter-sets=([A-Za-z0-9+/=]+),([A-Za-z0-9+/=]+)/.exec(announceSdp);
          assert.ok(sprop);
          const sc = Buffer.from([0, 0, 0, 1]);
          const traceOut = spawnSync(
            'ffmpeg',
            [
              '-hide_banner',
              '-f',
              'h264',
              '-i',
              'pipe:0',
              '-c:v',
              'copy',
              '-bsf:v',
              'trace_headers',
              '-f',
              'null',
              '-',
            ],
            {
              input: Buffer.concat([
                sc,
                Buffer.from(sprop[1], 'base64'),
                sc,
                Buffer.from(sprop[2], 'base64'),
                ...videoNals.flatMap((n) => [sc, n]),
              ]),
              encoding: 'utf8',
            }
          );
          assert.match(traceOut.stderr, /num_units_in_tick\s+[01]+\s*=\s*1\b/);
          assert.match(traceOut.stderr, /time_scale\s+[01]+\s*=\s*30\b/);
          assert.match(traceOut.stderr, /fixed_frame_rate_flag\s+1\s*=\s*1\b/);
        } finally {
          if (isolatedEncoder) {
            isolatedEncoder.configureEncoderHooks({isShuttingDown: () => true});
            isolatedEncoder.stopMediaTickers();
            if (fallbackCam) {
              isolatedEncoder.stopEncoder(fallbackCam);
            }
          }
          for (const entry of spawned) {
            if (entry.proc.exitCode === null) entry.proc.kill('SIGKILL');
          }
          await Promise.all(
            spawned.map((entry) => {
              if (entry.proc.exitCode !== null) {
                return Promise.resolve();
              }
              return new Promise((resolve) => {
                const timer = setTimeout(() => resolve(undefined), 1500);
                timer.unref();
                entry.proc.once('close', () => {
                  clearTimeout(timer);
                  resolve(undefined);
                });
              });
            })
          );
          if (isolatedEncoder) {
            isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
          }
          if (restoreWarn) restoreWarn();
          for (const s of sockets) s.destroy();
          sink.close();
        }
      });
    }
  );

  it(
    'records vaapiCqpFallback, concise hwaccelFallbackReason for vaapi/qsv/nvenc/v4l2m2m, ' +
      'and encoderRestarts on unexpected respawns only',
    (t) => {
      // Verify: VAAPI VBR -> CQP -> libx264 and QSV/NVENC/V4L2M2M fallbacks record concise literal reasons on
      // FramePipeline; encoderRestarts increments only on unexpected respawns (never on initial start or offline
      // resume, and not when shutdown cancels a pending backoff).
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 120_000});
      const {EventEmitter} = require('node:events');

      const makeProc = (/** @type {number} */ pid) => {
        const stdin = Object.assign(new EventEmitter(), {
          writable: true,
          writableNeedDrain: false,
          write: () => true,
        });
        const stderr = new EventEmitter();
        return Object.assign(new EventEmitter(), {
          pid,
          exitCode: null,
          signalCode: null,
          stdin,
          stderr,
          stdio: [stdin, null, stderr, null],
          kill() {
            return true;
          },
        });
      };

      const runWithHwaccel = (/** @type {string} */ hwMode, /** @type {(ctx: any) => void} */ fn) =>
        withFreshSrcModules({BRIDGE_HWACCEL: hwMode, BRIDGE_HWACCEL_DEVICE: __filename}, () => {
          /** @type {typeof import('../../../../src/media/encoder')|null} */
          let isolatedEncoder = null;
          try {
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
            fn({IsolatedCamera, isolatedRenderCards, isolatedEncoder});
          } finally {
            if (isolatedEncoder) {
              isolatedEncoder.stopMediaTickers();
              isolatedEncoder.configureEncoderHooks({spawn: null, isShuttingDown: () => false});
            }
          }
        });

      // 1. VAAPI VBR -> CQP -> libx264
      runWithHwaccel('vaapi', ({IsolatedCamera, isolatedRenderCards, isolatedEncoder}) => {
        const spawnedProcs = [makeProc(6101), makeProc(6102), makeProc(6103), makeProc(6104)];
        const procs = [...spawnedProcs];
        let shuttingDown = false;
        isolatedEncoder.configureEncoderHooks({
          isShuttingDown: () => shuttingDown,
          spawn: () => procs.shift(),
        });
        const cam = new IsolatedCamera(
          {serial: 'SN0000000801', name: 'hw_vaapi_cam', mode: 'rtsp'},
          {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
          isolatedRenderCards
        );
        const frames = cam.getFrames();
        isolatedEncoder.startEncoder(cam);
        assert.equal(frames.isVaapiCqpFallback(), false);
        assert.equal(frames.getHwaccelFallbackReason(), '');
        assert.equal(frames.getEncoderRestarts(), 0);

        // Stage 1 exits with VBR rate control rejection
        const p1 = spawnedProcs[0];
        p1.stderr.emit('data', Buffer.from('rc_mode VBR not supported\n'));
        p1.emit('exit', 1);
        assert.equal(frames.isVaapiCqpFallback(), true);
        assert.equal(frames.getHwaccelFallbackReason(), 'vaapi_vbr_unsupported');
        t.mock.timers.tick(1000);
        assert.equal(frames.getEncoderRestarts(), 1);

        // Stage 2 exits under CQP -> falls back to libx264
        const p2 = spawnedProcs[1];
        p2.stderr.emit('data', Buffer.from('Device creation failed: -542398533\n'));
        p2.emit('exit', 1);
        assert.equal(frames.isVaapiCqpFallback(), true);
        assert.equal(frames.getHwaccelFallbackReason(), 'vaapi_cqp_failed');
        t.mock.timers.tick(1000);
        assert.equal(frames.getEncoderRestarts(), 2);
        assert.equal(frames.resolveEncoderCodec('vaapi'), 'libx264');

        // Unexpected exit backoff increments encoderRestarts; offline stop/start does not
        const p3 = spawnedProcs[2];
        p3.emit('exit', 1);
        t.mock.timers.tick(3000);
        assert.equal(frames.getEncoderRestarts(), 3);

        shuttingDown = true;
        isolatedEncoder.stopEncoder(cam);
      });

      // 2. QSV, NVENC, and V4L2M2M fallback reasons
      const modeCases = [
        {mode: 'qsv', stderr: 'mfx init_hw_device failed\n', expectedReason: 'qsv_failed'},
        {mode: 'nvenc', stderr: 'cuda Device creation failed\n', expectedReason: 'nvenc_failed'},
        {mode: 'v4l2m2m', stderr: 'v4l2m2m Function not implemented\n', expectedReason: 'v4l2m2m_failed'},
      ];
      for (const {mode, stderr, expectedReason} of modeCases) {
        runWithHwaccel(mode, ({IsolatedCamera, isolatedRenderCards, isolatedEncoder}) => {
          const spawnedProcs = [makeProc(6201), makeProc(6202)];
          const procs = [...spawnedProcs];
          let shuttingDown = false;
          isolatedEncoder.configureEncoderHooks({
            isShuttingDown: () => shuttingDown,
            spawn: () => procs.shift(),
          });
          const cam = new IsolatedCamera(
            {serial: 'SN0000000802', name: 'hw_' + mode + '_cam', mode: 'rtsp'},
            {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
            isolatedRenderCards
          );
          const frames = cam.getFrames();
          isolatedEncoder.startEncoder(cam);
          const p1 = spawnedProcs[0];
          p1.stderr.emit('data', Buffer.from(stderr));
          p1.emit('exit', 1);
          assert.equal(frames.getHwaccelFallbackReason(), expectedReason);
          assert.equal(frames.isVaapiCqpFallback(), false);
          t.mock.timers.tick(1000);
          assert.equal(frames.getEncoderRestarts(), 1);
          assert.equal(frames.resolveEncoderCodec(mode), 'libx264');

          // Shutdown during pending backoff must not increment encoderRestarts
          const p2 = spawnedProcs[1];
          p2.emit('exit', 1);
          shuttingDown = true;
          t.mock.timers.tick(5000);
          assert.equal(frames.getEncoderRestarts(), 1);
          isolatedEncoder.stopEncoder(cam);
        });
      }

      // 3. Offline stop + resumeOfflineEncoder does not increment encoderRestarts
      runWithHwaccel('', ({IsolatedCamera, isolatedRenderCards, isolatedEncoder}) => {
        const procs = [makeProc(6301), makeProc(6302)];
        isolatedEncoder.configureEncoderHooks({
          isShuttingDown: () => false,
          spawn: () => procs.shift(),
        });
        const cam = new IsolatedCamera(
          {serial: 'SN0000000803', name: 'hw_resume_cam', mode: 'rtsp'},
          {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
          isolatedRenderCards
        );
        isolatedEncoder.startEncoder(cam);
        cam.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
        isolatedEncoder.stopEncoder(cam);
        cam.applyTelemetryProperties({battery: 80, chargingStatus: 0}, false);
        isolatedEncoder.resumeOfflineEncoder(cam, 'battery swapped');
        assert.equal(cam.getFrames().getEncoderRestarts(), 0);
        isolatedEncoder.stopEncoder(cam);
      });
    }
  );

  it('returns 0 when uptime >= 5s or stderr is unrelated, and returns 1000ms when fallback latches', () => {
    // Verify: tryFallbackHwaccelEncoder gates fallback strictly on hwMode, <5s uptime, and matching stderr patterns.
    const cam = new Camera({serial: 'SN0000000809', name: 'hw_direct_cam', mode: 'rtsp'});
    assert.equal(buildVideoCodecArgs('', '15').includes('libx264'), true);
    assert.equal(
      tryFallbackHwaccelEncoder(cam, '', {uptimeMs: 100, tail: 'Device creation failed', errSummary: 'err'}),
      0
    );
    assert.equal(
      tryFallbackHwaccelEncoder(cam, 'vaapi', {uptimeMs: 5000, tail: 'Device creation failed', errSummary: 'err'}),
      0
    );
    assert.equal(
      tryFallbackHwaccelEncoder(cam, 'vaapi', {uptimeMs: 500, tail: 'Connection refused', errSummary: 'refused'}),
      0
    );
    assert.equal(
      tryFallbackHwaccelEncoder(cam, 'vaapi', {uptimeMs: 500, tail: 'rc_mode VBR not supported', errSummary: 'vbr'}),
      1000
    );
    assert.equal(cam.getFrames().isVaapiCqpFallback(), true);
    assert.equal(cam.getFrames().getHwaccelFallbackReason(), 'vaapi_vbr_unsupported');
  });
});
