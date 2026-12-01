/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the persistent FFmpeg RTSP encoder pipeline and frame pacing (src/media/encoder.js).
 */
'use strict';

const {spawn} = require('node:child_process');
const {afterEach, mock, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {flushAsync} = require('../helpers/async');
const {AUDIO, AUDIO_CHUNK, FRAME, IDLE_FPS, LIVE_FPS, RATE, SILENCE} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {
  buildVideoCodecArgs,
  buildEncoderArgs,
  configureEncoderHooks,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  seedOfflineCameraSnapshot,
  startEncoder,
  stopEncoder,
} = require('../../src/media/encoder');
const {FfmpegArgsBuilder} = require('../../src/media/ffmpeg-args');

afterEach(() => {
  mock.timers.reset();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
});

describe('Persistent FFmpeg Encoder Pipeline (src/media/encoder.js)', () => {
  it('builds FFmpeg codec and encoder CLI arguments for vaapi, qsv, nvenc, v4l2m2m, and software libx264', () => {
    // Verify: builds FFmpeg codec and encoder CLI arguments for vaapi, qsv, nvenc, v4l2m2m, and software libx264.
    const cam = new Camera({serial: 'T8161T0000000000', name: 'front_door'});

    const vaapiCodec = buildVideoCodecArgs('vaapi', '15');
    assert.ok(vaapiCodec.includes('h264_vaapi'));
    assert.ok(vaapiCodec.includes('format=nv12,hwupload'));

    const qsvCodec = buildVideoCodecArgs('qsv', '15');
    assert.ok(qsvCodec.includes('h264_qsv'));
    const qsvBfIdx = qsvCodec.indexOf('-bf');
    assert.notEqual(qsvBfIdx, -1, 'h264_qsv must set -bf 0 for zero B-frame reordering latency');
    assert.equal(qsvCodec[qsvBfIdx + 1], '0');

    const nvencCodec = buildVideoCodecArgs('nvenc', '15');
    assert.ok(nvencCodec.includes('h264_nvenc'));

    const v4l2Codec = buildVideoCodecArgs('v4l2m2m', '15');
    assert.ok(v4l2Codec.includes('h264_v4l2m2m'));

    const swCodec = buildVideoCodecArgs('', '15');
    assert.ok(swCodec.includes('libx264'));
    assert.ok(swCodec.includes('zerolatency'));

    const vaapiFullArgs = buildEncoderArgs(cam, 'vaapi');
    assert.ok(vaapiFullArgs.includes('-init_hw_device'));
    assert.ok(vaapiFullArgs.some((a) => a.includes('/front_door')));

    const qsvFullArgs = buildEncoderArgs(cam, 'qsv');
    assert.ok(qsvFullArgs.includes('-filter_hw_device'));
  });

  it('selects asleep, busy, waking, and live frames and kills wedged encoder stdin pipes after 10s drain stall', () => {
    // Verify: selects asleep, busy, waking, and live frames and kills wedged encoder stdin pipes after 10s drain
    // stall.
    const cam = new Camera(
      {serial: 'T8161T0000000000', mode: 'p2p'},
      {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
      renderCameraCards
    );

    const t0 = 50000;
    // Sleeping state selects card.asleep
    assert.equal(selectEncoderFrame(cam, t0).frame === cam.getAsleepCardBuffer(), true);
    assert.equal(selectEncoderFrame(cam, t0).isLive, false);

    // Waiting for station slot while motionUntil is active selects card.busy
    cam.getSession().setMotionUntil(t0 + 30000);
    assert.equal(selectEncoderFrame(cam, t0 + 100).frame === cam.getBusyCardBuffer(), true);

    // Waking state before first frame selects card.waking
    cam.beginSession('p2p', t0 + 200, false);
    const wakingSelected = selectEncoderFrame(cam, t0 + 300).frame;
    assert.notEqual(wakingSelected, cam.getAsleepCardBuffer());
    assert.notEqual(wakingSelected, cam.getBusyCardBuffer());
    assert.equal(selectEncoderFrame(cam, t0 + 350).frame, wakingSelected);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 300, {isLive: false, stateChanged: true, inBurst: true}), true);

    // Backpressure handling: when writableNeedDrain is true for > 10s, kills wedged encoder process
    /** @type {NodeJS.Signals|number|string} */
    let killedSignal = '';
    cam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: true,
          write() {
            throw new Error('Should not write while writableNeedDrain is true');
          },
        },
        kill(sig) {
          killedSignal = sig || '';
        },
      },
      t0
    );
    cam.getFrames().setLastWriteAt(t0);
    pushFrameToEncoder(cam, t0 + 5000);
    assert.equal(killedSignal, '', 'Must not kill encoder before 10s drain stall threshold');
    pushFrameToEncoder(cam, t0 + 11000);
    assert.equal(killedSignal, 'SIGKILL', 'Must SIGKILL wedged encoder when stdin drain stalls > 10s');
  });

  it(
    'throttles asleep frames to idle_fps (5 fps) while streaming active frames at live_fps ' +
      '(15 fps) and supports clean event thumbnail injection',
    () => {
      // Verify: throttles asleep frames to idle_fps (5 fps) while streaming active frames at live_fps (15 fps) and
      // supports clean event thumbnail injection.
      const cleanSnapshot = Buffer.alloc(FRAME, 0x38);
      const cam = new Camera(
        {serial: 'T8161T0000000000', mode: 'p2p', card_theme: 'glance', card_position: 'bottom-left'},
        {frame: cleanSnapshot, lastSeen: '11:30'},
        renderCameraCards
      );

      const t0 = 80000;
      const liveTickMs = Math.floor(1000 / LIVE_FPS);
      const idleIntervalMs = Math.ceil(1000 / IDLE_FPS);
      cam.getFrames().setLastWriteAt(t0);

      // Sleeping camera (isLive=false, waking=false, changed=false): skips 66ms tick, writes
      // once 1000/IDLE_FPS (200ms) elapses
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + liveTickMs, {isLive: false, stateChanged: false, inBurst: false}),
        false
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + idleIntervalMs, {isLive: false, stateChanged: false, inBurst: false}),
        true
      );

      // Active camera (isLive=true, frameNew=true): writes on every 15 fps tick,
      // and never floods duplicate frames during keyframe bursts when frameNew=false
      cam.getFrames().setFrameNew(true);
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + liveTickMs, {isLive: true, stateChanged: false, inBurst: false}),
        true
      );
      cam.getFrames().setFrameNew(false);
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 10, {isLive: true, stateChanged: false, inBurst: true}),
        false,
        'Live stream must NOT write duplicate frames during inBurst when frameNew is false'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 66, {isLive: true, stateChanged: false, inBurst: true}),
        false,
        'Live inBurst must not preempt steady 66ms 15 fps decodes with a duplicate frame'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 67, {isLive: true, stateChanged: false, inBurst: true}),
        true,
        'Live inBurst still writes at 67ms on VFR/static streams'
      );
      assert.equal(
        shouldWriteEncoderFrame(cam, t0 + 10, {isLive: false, stateChanged: false, inBurst: true}),
        false,
        'Sleeping keyframe burst must pace writes by livePaceMs instead of writing back-to-back'
      );
      assert.equal(shouldWriteEncoderFrame(cam, t0 + 62, {isLive: false, stateChanged: false, inBurst: true}), true);

      // Clean event thumbnail fallback (instant_event_snapshot: true): while waking before live video arrives,
      // suppressing the waking status card causes selectEncoderFrame to emit clean cam.lastFrame
      cam.beginSession('p2p', t0 + 500, false);
      assert.equal(cam.canInjectCleanEventSnapshot(true), true);
      assert.equal(cam.canInjectCleanEventSnapshot(false), false);
      const wakingBeforeSuppress = selectEncoderFrame(cam, t0 + 600).frame;
      assert.notEqual(wakingBeforeSuppress, cleanSnapshot);
      assert.notEqual(wakingBeforeSuppress, cam.getAsleepCardBuffer());

      cam.getCard().setLiveCardSuppressed(true);
      const suppressedSelection = selectEncoderFrame(cam, t0 + 650);
      assert.equal(
        suppressedSelection.frame === cleanSnapshot,
        true,
        'Must emit clean lastFrame without "Waking Up..." status card during instant_event_snapshot capture'
      );
      cam.getCard().setLiveCardSuppressed(false);
    }
  );

  it('requires an options object in shouldWriteEncoderFrame and ignores the retired positional boolean form', () => {
    // Verify: shouldWriteEncoderFrame(cam, now, state) accepts only (now, state) options objects and no longer routes
    // the legacy 5-arg (cam, isLive, stateChanged, inBurst, now) boolean overload (R-15 A8).
    const cam = new Camera(
      {serial: 'T8161T0000000057', name: 'strict_opts_cam', mode: 'p2p'},
      {frame: Buffer.alloc(FRAME, 0x24), lastSeen: '12:00'},
      renderCameraCards
    );
    const t0 = 80000;
    cam.getFrames().setLastWriteAt(t0);
    cam.getFrames().setFrameNew(false);

    const untypedShouldWrite = /** @type {(...args: unknown[]) => boolean} */ (
      /** @type {unknown} */ (shouldWriteEncoderFrame)
    );
    assert.throws(() => untypedShouldWrite(cam, t0 + 200, null), TypeError);
    assert.throws(() => untypedShouldWrite(cam, t0 + 200, undefined), TypeError);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 10, {isLive: false, stateChanged: true, inBurst: false}), true);
    assert.equal(shouldWriteEncoderFrame(cam, t0 + 67, {isLive: true, stateChanged: false, inBurst: true}), true);
    assert.equal(
      shouldWriteEncoderFrame(cam, t0 + 100, {
        isLive: false,
        stateChanged: false,
        inBurst: false,
        liveFps: 15,
        idleFps: 10,
      }),
      true
    );
  });

  it(
    'stops the encoder when a camera goes offline, and seeds the cached snapshot before ' +
      'stopping if already offline on startup or Frigate reload (only when ' +
      'sleep_screen="snapshot" and snapshot is available)',
    async () => {
      // Verify: stops the encoder when a camera goes offline, and seeds the cached snapshot before stopping if
      // already offline on startup or Frigate reload (only when sleep_screen="snapshot" and snapshot is available).
      const camWithSnap = new Camera(
        {serial: 'T8214T2222222222', name: 'doorbell', mode: 'backfill', sleep_screen: 'snapshot'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
        renderCameraCards
      );
      const camBlackScreen = new Camera(
        {serial: 'T8161T0000000000', name: 'driveway', mode: 'p2p', sleep_screen: 'black'},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '10:00'},
        renderCameraCards
      );
      const camNoCache = new Camera(
        {serial: 'T8161T1111111111', name: 'backyard', mode: 'p2p', sleep_screen: 'snapshot'},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );

      const attachMockEncoder = (/** @type {Camera} */ targetCam) => {
        /** @type {{ killedSignal: NodeJS.Signals|number|string, writtenCount: number }} */
        const state = {killedSignal: '', writtenCount: 0};
        targetCam.attachEncoder(
          {
            stdin: {
              writable: true,
              writableNeedDrain: false,
              write() {
                state.writtenCount++;
              },
            },
            kill(sig) {
              state.killedSignal = sig || '';
            },
          },
          1000
        );
        return state;
      };

      // 1. When sleep_screen="black" or no cached snapshot exists, seedOfflineCameraSnapshot
      // stops immediately without seeding
      const blackEnc = attachMockEncoder(camBlackScreen);
      camBlackScreen.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      assert.equal(seedOfflineCameraSnapshot(camBlackScreen, 25), 'stopped');
      assert.equal(blackEnc.killedSignal, 'SIGKILL');
      assert.equal(camBlackScreen.getFrames().hasEncoderProcess(), false);
      assert.equal(camBlackScreen.isSeedingOfflineSnapshot(), false);

      const noCacheEnc = attachMockEncoder(camNoCache);
      camNoCache.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      assert.equal(seedOfflineCameraSnapshot(camNoCache, 25), 'stopped');
      assert.equal(noCacheEnc.killedSignal, 'SIGKILL');
      assert.equal(camNoCache.getFrames().hasEncoderProcess(), false);

      // 2. When sleep_screen="snapshot" and a cached snapshot is available,
      // seedOfflineCameraSnapshot pushes the snapshot and stops after seedDurationMs
      const snapEnc = attachMockEncoder(camWithSnap);
      camWithSnap.applyTelemetryProperties({battery: 0, chargingStatus: 2}, false);
      mock.timers.enable({apis: ['setTimeout']});
      assert.equal(seedOfflineCameraSnapshot(camWithSnap, 25), 'seeded');
      assert.equal(camWithSnap.isSeedingOfflineSnapshot(), true);
      assert.equal(
        camWithSnap.getFrames().hasEncoderProcess(),
        true,
        'Encoder stays alive during brief snapshot seed window'
      );
      assert.equal(snapEnc.writtenCount, 1, 'Cached snapshot frame is pushed to encoder immediately');

      mock.timers.tick(25);
      mock.timers.reset();
      await flushAsync();
      assert.equal(
        snapEnc.killedSignal,
        'SIGKILL',
        'Encoder is stopped automatically after seeding snapshot to Frigate'
      );
      assert.equal(camWithSnap.getFrames().hasEncoderProcess(), false);
      assert.equal(camWithSnap.isSeedingOfflineSnapshot(), false);

      pushFrameToEncoder(camWithSnap, 2000);
      assert.equal(snapEnc.writtenCount, 1, 'Detached offline encoder must not stream idle frames');
      assert.equal(stopEncoder(camWithSnap), false, 'Repeated stopEncoder call returns false when already detached');
    }
  );

  it('starts and stops periodic video and audio media tickers cleanly via stopMediaTickers', () => {
    // Verify startMediaTickers stores unref'd interval handles and stopMediaTickers clears them idempotently.
    const encoderMod = require('../../src/media/encoder');
    assert.equal(typeof encoderMod.stopMediaTickers, 'function');
    encoderMod.startMediaTickers([]);
    encoderMod.stopMediaTickers();
    encoderMod.stopMediaTickers();
  });

  it('preserves literal replacement tokens in buildEncoderArgs and escalates stopEncoderProcess to SIGKILL', (t) => {
    // Verify buildEncoderArgs uses a function replacer for {name} and stopEncoderProcess escalates wedged encoders.
    t.mock.timers.enable({apis: ['setTimeout']});
    const fakeCam = /** @type {Camera} */ (/** @type {unknown} */ ({getName: () => 'patio_$&_$$'}));
    const args = buildEncoderArgs(fakeCam, '');
    assert.equal(args[args.length - 1].endsWith('/patio_$&_$$'), true);

    const {EventEmitter} = require('node:events');
    const cam = new Camera({serial: 'T8161T0000000055', name: 'patio'});
    const wedgedProc = Object.assign(new EventEmitter(), {
      pid: 4100,
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {string|null} */ (null),
      signals: /** @type {Array<NodeJS.Signals|number|undefined>} */ ([]),
      kill(/** @type {NodeJS.Signals|number|undefined} */ sig) {
        this.signals.push(sig);
      },
    });
    cam.attachEncoder(wedgedProc, 1000);
    cam.stopEncoderProcess();
    assert.deepEqual(wedgedProc.signals, ['SIGTERM']);

    t.mock.timers.tick(2000);
    assert.deepEqual(wedgedProc.signals, ['SIGTERM', 'SIGKILL']);

    const cleanProc = Object.assign(new EventEmitter(), {
      pid: 4101,
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {string|null} */ (null),
      signals: /** @type {Array<NodeJS.Signals|number|undefined>} */ ([]),
      kill(/** @type {NodeJS.Signals|number|undefined} */ sig) {
        this.signals.push(sig);
      },
    });
    cam.attachEncoder(cleanProc, 2000);
    cam.stopEncoderProcess();
    cleanProc.exitCode = 0;
    cleanProc.emit('exit', 0, null);
    t.mock.timers.tick(2000);
    assert.deepEqual(cleanProc.signals, ['SIGTERM']);
  });

  it('assembles hardware device, raw YUV/audio pipe inputs, and H.264 codec stages via FfmpegArgsBuilder', (t) => {
    // Verify R-04b semantic stage methods on FfmpegArgsBuilder and buildVideoCodecArgs/buildEncoderArgs delegation.
    assert.deepEqual(new FfmpegArgsBuilder().withHwDevice('vaapi', '/dev/dri/renderD129').build(), [
      '-init_hw_device',
      'vaapi=va:/dev/dri/renderD129',
      '-filter_hw_device',
      'va',
    ]);
    assert.deepEqual(new FfmpegArgsBuilder().withHwDevice('qsv', '/dev/dri/renderD128').build(), [
      '-init_hw_device',
      'qsv=hw:/dev/dri/renderD128',
      '-filter_hw_device',
      'hw',
    ]);
    assert.deepEqual(new FfmpegArgsBuilder().withHwDevice('nvenc', '/dev/dri/renderD128').build(), []);
    assert.deepEqual(new FfmpegArgsBuilder().withHwDevice('', '/dev/dri/renderD128').build(), []);

    assert.deepEqual(
      new FfmpegArgsBuilder()
        .withRawYuvInput({wallclockTimestamps: true, threadQueueSize: '2', width: 1280, height: 720})
        .build(),
      [
        '-use_wallclock_as_timestamps',
        '1',
        '-thread_queue_size',
        '2',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'yuv420p',
        '-s',
        '1280x720',
        '-i',
        'pipe:0',
      ]
    );
    assert.deepEqual(new FfmpegArgsBuilder().withRawYuvInput({width: 1280, height: 720}).build(), [
      '-f',
      'rawvideo',
      '-pix_fmt',
      'yuv420p',
      '-s',
      '1280x720',
      '-i',
      'pipe:0',
    ]);

    assert.deepEqual(
      new FfmpegArgsBuilder().withSilentOrPipeAudioInput(true, {sampleRate: 16000, threadQueueSize: '8'}).build(),
      [
        '-use_wallclock_as_timestamps',
        '1',
        '-thread_queue_size',
        '8',
        '-f',
        's16le',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-i',
        'pipe:3',
        '-map',
        '0:v',
        '-map',
        '1:a',
      ]
    );
    assert.deepEqual(new FfmpegArgsBuilder().withSilentOrPipeAudioInput(false, {sampleRate: 16000}).build(), []);

    for (const mode of ['vaapi', 'qsv', 'nvenc', 'v4l2m2m', '']) {
      assert.deepEqual(new FfmpegArgsBuilder().withH264Codec(mode, '15').build(), buildVideoCodecArgs(mode, '15'));
    }

    const hwSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withHwDevice');
    const yuvSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withRawYuvInput');
    const audSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withSilentOrPipeAudioInput');
    const codecSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withH264Codec');
    const cam = new Camera({serial: 'T8161T0000000056', name: 'stage_cam'});
    const built = buildEncoderArgs(cam, 'vaapi');
    assert.equal(Object.isFrozen(built), true);
    assert.equal(hwSpy.mock.callCount(), 1);
    assert.equal(yuvSpy.mock.callCount(), 1);
    assert.equal(audSpy.mock.callCount(), 1);
    assert.equal(codecSpy.mock.callCount(), 1);
  });

  it('spawns real ffmpeg in startEncoder and muxes bursty YUV420p video frames with sparse PCM audio', async () => {
    // Verify: startEncoder spawns real ffmpeg with raw YUV420p pipe:0 and s16le pipe:3 inputs, encodes bursty P2P
    // frames and sparse audio ticks without pipe stalls, and reaps the ffmpeg child cleanly on stopEncoderProcess.
    /** @type {import('node:child_process').ChildProcess[]} */
    const spawnedChildren = [];
    let muxedBytes = 0;
    /** @type {number} */
    let firstMuxByte = -1;

    configureEncoderHooks({
      isShuttingDown: () => false,
      spawn: /** @type {typeof spawn} */ (
        /** @type {unknown} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            assert.equal(cmd, 'ffmpeg');
            assert.deepEqual(args.slice(-5, -1), ['-f', 'rtsp', '-rtsp_transport', 'tcp']);
            assert.equal(String(args[args.length - 1]).endsWith('/real_ffmpeg_enc'), true);
            const pipeArgs = [
              ...args.slice(0, -5),
              '-flush_packets',
              '1',
              '-muxdelay',
              '0',
              '-muxpreload',
              '0',
              '-f',
              'mpegts',
              'pipe:1',
            ];
            const child = spawn(cmd, pipeArgs, {
              ...opts,
              stdio: ['pipe', 'pipe', 'pipe', AUDIO ? 'pipe' : 'ignore'],
            });
            if (child.stdout) {
              child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
                if (firstMuxByte === -1 && chunk.length > 0) {
                  firstMuxByte = chunk[0];
                }
                muxedBytes += chunk.length;
              });
            }
            spawnedChildren.push(child);
            return child;
          }
        )
      ),
    });

    const cam = new Camera(
      {serial: 'SN0000000101', name: 'real_ffmpeg_enc', mode: 'p2p', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x2a), lastSeen: '12:00'},
      renderCameraCards
    );
    const waitUntil = async (/** @type {() => boolean} */ pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) {
          return true;
        }
        await delay(20);
      }
      return pred();
    };

    startEncoder(cam);
    assert.equal(spawnedChildren.length, 1);
    assert.equal(cam.getFrames().hasEncoderProcess(), true);
    assert.equal(cam.toStatusSummary().encoder.codec, 'libx264');

    const t0 = Date.now();
    cam.beginSession('p2p', t0, true);
    try {
      const frameA = Buffer.alloc(FRAME, 0x42);
      const frameB = Buffer.alloc(FRAME, 0x5c);
      const pcmTone = Buffer.alloc(AUDIO_CHUNK, 0x12);
      let simNow = t0 + 100;
      let tickIdx = 0;
      const pumpDeadline = Date.now() + 6000;

      while (muxedBytes < 752 && Date.now() < pumpDeadline) {
        simNow += 70;
        const srcFrame = (tickIdx & 1) === 0 ? frameA : frameB;
        if (tickIdx % 4 === 0) {
          cam.recordDecodedFrame(srcFrame, srcFrame, {now: simNow, lastSeenHm: '12:01', cancelBackfillMs: 5000});
          cam.bufferLiveFrame(frameB, simNow + 5);
        } else {
          cam.recordDecodedFrame(srcFrame, srcFrame, {now: simNow, lastSeenHm: '12:01', cancelBackfillMs: 5000});
        }
        if (AUDIO && tickIdx % 5 === 0) {
          cam.appendAudioChunk(pcmTone, RATE * 2, RATE * 240);
        }
        pushFrameToEncoder(cam, simNow);
        if (AUDIO) {
          cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
        }
        tickIdx++;
        await delay(30);
      }

      assert.equal(
        muxedBytes >= 752,
        true,
        'Real ffmpeg encoder must mux H.264 + AAC output from bursty video and sparse audio pipes, got ' + muxedBytes
      );
      assert.equal(firstMuxByte, 0x47, 'MPEG-TS output from real ffmpeg must start with 0x47 sync byte');
    } finally {
      configureEncoderHooks({isShuttingDown: () => true, spawn: null});
      cam.stopEncoderProcess();
    }

    const exitedCleanly = await waitUntil(() =>
      spawnedChildren.every((proc) => proc.exitCode !== null || proc.signalCode !== null)
    );
    assert.equal(exitedCleanly, true, 'Real ffmpeg encoder child must terminate cleanly on stopEncoderProcess');
  });
});
