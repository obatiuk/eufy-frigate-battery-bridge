// Verify: HomeBase/direct RTSP pull FFmpeg decoder, retry backoff, audio-absent fallback,
// and burst frame handling in src/media/decoder/rtsp-decoder.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase/direct RTSP pull FFmpeg decoder, retry backoff, audio-absent fallback, and burst
 * frame handling (src/media/decoder/rtsp-decoder.js).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {FRAME} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {
  configureDecoderHooks,
  setDecoderStopHandler,
  stopDecoder,
} = require('../../../../src/media/decoder/p2p-decoder');
const {
  setRtspDropHandler,
  buildRtspDecoderArgs,
  handleDecodedRtspFrame,
  startRtspDecoder,
} = require('../../../../src/media/decoder/rtsp-decoder');

afterEach(() => {
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  setDecoderStopHandler(null);
  setRtspDropHandler(null);
});

describe('FFmpeg RTSP Pull Decoder (src/media/decoder/rtsp-decoder.js)', () => {
  it('routes decoded RTSP frames and enforces single-camera parameter signature', () => {
    // Verify: handleDecodedRtspFrame marks video received and commits frame; startRtspDecoder accepts only (cam).
    const t0 = 100000;
    const rtspCam = new Camera(
      {serial: 'T8161T0000000000', mode: 'rtsp'},
      {frame: null, lastSeen: ''},
      renderCameraCards
    );
    rtspCam.updateDiscoveredRtspConfig('T8030P0000000000', 'rtsp://10.0.0.1/live0');
    rtspCam.beginSession('rtsp', t0, false);
    handleDecodedRtspFrame(rtspCam, Buffer.alloc(FRAME, 0x70), {
      now: t0 + 500,
      sessionId: rtspCam.getSession().getId(),
    });
    assert.equal(rtspCam.getSession().hasGotVideo(), true);
    const rtspSel = rtspCam.selectEncoderFrame(t0 + 500).frame;
    assert.ok(rtspSel);
    assert.equal(rtspSel[0], 0x70);

    assert.equal(
      startRtspDecoder.length,
      1,
      'startRtspDecoder must accept only (cam) and read cam.getRtspUrl() internally'
    );
  });

  it(
    'commits RTSP Frame 0 with 0ms wake latency and appends burst Frames 1..N without synchronous ' +
      'pushFrameToEncoder calls',
    (t) => {
      // Verify: handleDecodedRtspFrame calls pushFrameToEncoder once on Frame 0 (0ms wake latency) and 0 times
      // synchronously when Frames 1..N buffer into liveFrames.
      const rtspCam = new Camera(
        {serial: 'SN0000000670', name: 'rtsp_single_push', mode: 'rtsp', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      let rtspWrites = 0;
      const rtspStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          rtspWrites++;
          this.writableNeedDrain = true;
          return false;
        },
      };
      const t0 = 20_000;
      rtspCam.attachEncoder({stdin: rtspStdin}, t0);
      rtspCam.beginRtspWakeSession(t0);
      const rtspSelectSpy = t.mock.method(rtspCam, 'selectEncoderFrame');
      const rtspWedgedSpy = t.mock.method(rtspCam.getFrames(), 'isEncoderWedged');

      const raw = Buffer.alloc(FRAME, 0x31);
      handleDecodedRtspFrame(rtspCam, raw, t0 + 10);
      assert.equal(rtspWrites, 1, 'RTSP Frame 0 must write immediately with 0ms wake latency');
      assert.equal(rtspSelectSpy.mock.callCount(), 1);
      assert.equal(rtspWedgedSpy.mock.callCount(), 0);
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 0);

      for (let i = 1; i <= 5; i++) {
        raw[0] = 0x31 + i;
        handleDecodedRtspFrame(rtspCam, raw, t0 + 10 + i);
      }
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 5);
      assert.equal(
        rtspSelectSpy.mock.callCount() + rtspWedgedSpy.mock.callCount(),
        1,
        'Burst RTSP Frames 1..5 must not invoke pushFrameToEncoder synchronously while buffering'
      );

      // Even after stdin drains, sub-62ms burst arrivals must queue without calling pushFrameToEncoder
      rtspStdin.writableNeedDrain = false;
      raw[0] = 0x40;
      handleDecodedRtspFrame(rtspCam, raw, t0 + 20);
      assert.equal(rtspCam.getFrames().getBufferedLiveFrameCount(), 6);
      assert.equal(rtspSelectSpy.mock.callCount() + rtspWedgedSpy.mock.callCount(), 1);
    }
  );

  it('records non-zero uptimeMs and decoded frame count in DEC_EXIT trace records ' + 'for RTSP decoders', async () => {
    // Verify: emitDecExitTrace populates v2 (uptimeMs) and v3 (decodedFrames) on RTSP decoder exits.
    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'dec-exit-metrics-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'full'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        /** @type {typeof import('../../../../src/media/decoder')|null} */
        let isolatedDecoder = null;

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
          isolatedDecoder = /** @type {typeof import('../../../../src/media/decoder')} */ (
            require('../../../../src/media/decoder')
          );
          const {TRACE_EVENTS} = isolatedTrace;

          const cam = new IsolatedCamera(
            {serial: 'SN0000000685', name: 'dec_exit_cam', mode: 'rtsp', rtsp_url: 'rtsp://127.0.0.1/live0'},
            {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
            isolatedRenderCards
          );
          cam.getFrames().setTraceCamId(0);
          await isolatedTrace.initTraceSession([cam], {
            traceDir,
            mode: 'full',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          const rtspStdout = new EventEmitter();
          const rtspStderr = new EventEmitter();
          const rtspProc = Object.assign(new EventEmitter(), {
            pid: 46101,
            stdout: rtspStdout,
            stderr: rtspStderr,
            stdio: [null, rtspStdout, rtspStderr, null, null, null],
            kill() {},
          });
          isolatedDecoder.configureDecoderHooks({
            spawn: /** @type {typeof import('node:child_process').spawn} */ (/** @type {unknown} */ (() => rtspProc)),
          });

          cam.beginRtspWakeSession(Date.now());
          isolatedDecoder.startRtspDecoder(cam, {audioEnabled: false});
          await delay(15);
          const sample = Buffer.alloc(FRAME, 0x33);
          rtspStdout.emit('data', sample);
          rtspStdout.emit('data', sample);
          rtspStdout.emit('data', sample);
          rtspProc.emit('exit', 0);

          await isolatedTrace.closeTraceSession();
          isolatedTrace = null;

          const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
          const headerLen = ebtrBuf.readUInt32LE(8);
          const records = [];
          for (let off = 12 + headerLen; off + 32 <= ebtrBuf.length; off += 32) {
            records.push({
              eventId: ebtrBuf.readUInt16LE(off + 8),
              v0: ebtrBuf.readInt32LE(off + 16),
              v1: ebtrBuf.readInt32LE(off + 20),
              v2: ebtrBuf.readInt32LE(off + 24),
              v3: ebtrBuf.readInt32LE(off + 28),
            });
          }
          const exitRecs = records.filter((r) => r.eventId === TRACE_EVENTS.DEC_EXIT);
          assert.equal(exitRecs.length, 1);
          assert.equal(
            exitRecs[0].v2 >= 10,
            true,
            'DEC_EXIT v2 must record decoder uptimeMs >= 10, got ' + exitRecs[0].v2
          );
          assert.equal(exitRecs[0].v3, 3, 'DEC_EXIT v3 must record exact decoded frame count (3)');
        } finally {
          if (isolatedDecoder) isolatedDecoder.configureDecoderHooks({spawn: null});
          if (isolatedTrace) await isolatedTrace.closeTraceSession();
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });

  it('tracks RTSP spawn backoff on DecoderLink and resets it on decoded frame', () => {
    // Verify: consecutive RTSP spawn throws double retry delay on DecoderLink spawnState, and a decoded
    // frame resets rtspSpawnFailures back to 0.
    mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100_000});
    let attempts = 0;
    configureDecoderHooks({
      spawn: /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (
          () => {
            attempts++;
            throw new Error('spawn ffmpeg EAGAIN');
          }
        )
      ),
    });

    const cam = new Camera({serial: 'SN0000000914', name: 'rtsp_backoff_cam', mode: 'rtsp'});
    cam.updateDiscoveredRtspConfig('HB0000000914', 'rtsp://127.0.0.1/live0');
    cam.beginRtspWakeSession(Date.now());

    startRtspDecoder(cam, {audioEnabled: false});
    assert.equal(attempts, 1);
    assert.equal(cam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 1);

    mock.timers.tick(749);
    assert.equal(attempts, 1);
    mock.timers.tick(1);
    assert.equal(attempts, 2);
    assert.equal(cam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 2);

    handleDecodedRtspFrame(cam, Buffer.alloc(FRAME, 0x22), Date.now());
    assert.equal(cam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 0);
    stopDecoder(cam);
  });

  it('builds RTSP args with VFR cap, fragment stripping, and 15s direct vs 5s HomeBase socket timeouts', () => {
    // Verify: buildRtspDecoderArgs strips URL fragments, applies VFR <= LIVE_FPS select + monotonic setpts, and
    // sets -timeout 15000000 for directRtsp vs 5000000 for HomeBase RTSP.
    const hbArgs = buildRtspDecoderArgs('rtsp://192.0.2.10:554/live0#backchannel=0', 'scale=1280:720', {
      directRtsp: false,
      audioEnabled: true,
    });
    assert.equal(hbArgs[hbArgs.indexOf('-timeout') + 1], '5000000');
    assert.equal(hbArgs[hbArgs.indexOf('-i') + 1], 'rtsp://192.0.2.10:554/live0');
    const vfArg = hbArgs[hbArgs.indexOf('-vf') + 1];
    assert.match(vfArg, /select='if\(isnan\(t\),1,/);
    assert.match(vfArg, /setpts='if\(isnan\(PREV_OUTPTS\),PTS,max\(PTS,PREV_OUTPTS\+1\)\)'/);
    assert.equal(vfArg.endsWith(',scale=1280:720'), true);
    assert.equal(hbArgs.includes('s16le'), true);

    const directArgs = buildRtspDecoderArgs('rtsp://192.0.2.20:554/stream#meta=1', 'scale=1280:720', {
      directRtsp: true,
      audioEnabled: false,
    });
    assert.equal(directArgs[directArgs.indexOf('-timeout') + 1], '15000000');
    assert.equal(directArgs[directArgs.indexOf('-i') + 1], 'rtsp://192.0.2.20:554/stream');
    assert.equal(directArgs.includes('s16le'), false);
  });

  it(
    'respawns video-only on no-audio stderr, records rewake failures, invokes drop handler, ' +
      'guards async error/exit settlement, and resets retry backoff on non-spawn exits',
    () => {
      // Verify: pre-video "Output file does not contain any stream" respawns video-only once, pre-video non-zero
      // exits record rewake handshake failures, established/direct drops invoke rtspDropCallback, async 'error'
      // honors settled guard, and non-spawn exits reset rtspSpawnFailures to 0 (750ms retry).
      mock.timers.enable({apis: ['Date', 'setTimeout'], now: 120_000});

      /** @type {Array<{ args: readonly string[], stdio: unknown, proc: EventEmitter, stderr: EventEmitter }>} */
      const spawned = [];
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            (
              /** @type {string} */ _cmd,
              /** @type {readonly string[]} */ args,
              /** @type {{ stdio?: unknown }} */ opts
            ) => {
              const stderr = new EventEmitter();
              const proc = Object.assign(new EventEmitter(), {
                pid: 47_000 + spawned.length,
                stdout: new EventEmitter(),
                stderr,
                stdio: [null, null, stderr, null, new EventEmitter()],
                kill() {
                  return true;
                },
              });
              spawned.push({args, stdio: opts.stdio, proc, stderr});
              return proc;
            }
          )
        ),
      });

      // 1. Pre-video no-audio stderr respawns immediately as video-only and suppresses repeat fallback loops.
      const noAudioCam = new Camera({serial: 'SN0000000920', name: 'rtsp_no_audio', mode: 'rtsp'});
      noAudioCam.updateDiscoveredRtspConfig('HB0000000920', 'rtsp://192.0.2.30/live0');
      noAudioCam.beginRtspWakeSession(Date.now());
      startRtspDecoder(noAudioCam);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].args.includes('s16le'), true);
      spawned[0].stderr.emit('data', Buffer.from('Output file does not contain any stream\n'));
      spawned[0].proc.emit('exit', 1);
      assert.equal(spawned.length, 2, 'Must immediately respawn video-only decoder when no audio track exists');
      assert.equal(spawned[1].args.includes('s16le'), false);
      assert.equal(noAudioCam.getSession().hasRtspAudioForUrl('rtsp://192.0.2.30/live0', true), false);
      assert.equal(Array.isArray(spawned[1].stdio) ? spawned[1].stdio[4] : '', 'ignore');

      // Second pre-video exit with same stderr on video-only decoder must NOT respawn synchronously.
      spawned[1].stderr.emit('data', Buffer.from('Output file does not contain any stream\n'));
      spawned[1].proc.emit('exit', 1);
      assert.equal(spawned.length, 2);
      stopDecoder(noAudioCam);

      // 2. Re-wake handshake failure recording + established/direct drop callback.
      const rewakeCam = new Camera({serial: 'SN0000000921', name: 'rtsp_rewake', mode: 'rtsp'});
      rewakeCam.updateDiscoveredRtspConfig('HB0000000921', 'rtsp://192.0.2.31/live0');
      rewakeCam.beginRtspWakeSession(Date.now());
      rewakeCam.getSession().prepareRtspRewake(Date.now(), {baseHoldMs: 30_000, canExtendHold: true});
      const rewakeSpy = mock.method(rewakeCam.getSession(), 'recordRtspRewakeHandshakeFailure');
      startRtspDecoder(rewakeCam, {audioEnabled: false});
      spawned[2].proc.emit('exit', 1);
      assert.equal(rewakeSpy.mock.callCount(), 1);
      assert.deepEqual(rewakeSpy.mock.calls[0].arguments, [1]);
      stopDecoder(rewakeCam);

      /** @type {Array<{ cam: Camera, code: number|null, line: string }>} */
      const drops = [];
      setRtspDropHandler((cam, code, lastLine) => {
        drops.push({cam, code, line: lastLine});
      });

      const directCam = new Camera({
        name: 'rtsp_direct_drop',
        rtsp_url: 'rtsp://192.0.2.32/live0',
      });
      directCam.beginRtspWakeSession(Date.now());
      startRtspDecoder(directCam, {audioEnabled: false});
      spawned[3].stderr.emit('data', Buffer.from('connection reset by peer\n'));
      spawned[3].proc.emit('exit', 255);
      assert.equal(drops.length, 1);
      assert.equal(drops[0].cam, directCam);
      assert.equal(drops[0].code, 255);
      assert.match(drops[0].line, /connection reset by peer/);

      // 3. Async 'error' increments spawn backoff, honors settled guard, and non-spawn exit resets delay to 750ms.
      setRtspDropHandler(null);
      const retryCam = new Camera({serial: 'SN0000000922', name: 'rtsp_async_err', mode: 'rtsp'});
      retryCam.updateDiscoveredRtspConfig('HB0000000922', 'rtsp://192.0.2.33/live0');
      retryCam.beginRtspWakeSession(Date.now());
      startRtspDecoder(retryCam, {audioEnabled: false});
      spawned[4].proc.emit('error', new Error('spawn ENOENT'));
      spawned[4].proc.emit('exit', 1);
      assert.equal(retryCam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 1);
      assert.equal(spawned.length, 5);

      mock.timers.tick(750);
      assert.equal(spawned.length, 6);
      spawned[5].proc.emit('error', new Error('spawn EAGAIN'));
      assert.equal(retryCam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 2);

      mock.timers.tick(1500);
      assert.equal(spawned.length, 7);
      // Normal non-spawn exit resets rtspSpawnFailures to 0 and schedules 750ms retry.
      spawned[6].proc.emit('exit', 1);
      assert.equal(retryCam.getSession().getDecoder().getSpawnState().rtspSpawnFailures, 0);
      mock.timers.tick(749);
      assert.equal(spawned.length, 7);
      mock.timers.tick(1);
      assert.equal(spawned.length, 8);
      stopDecoder(retryCam);
    }
  );
});
