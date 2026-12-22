// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for FfmpegArgsBuilder stage assembly, encoder/decoder CLI argument arrays, and rolling stderr
 * tail collection (src/infra/ffmpeg-args.js).
 */
'use strict';

const {spawn, spawnSync} = require('node:child_process');
const {EventEmitter} = require('node:events');
const net = require('node:net');
const {describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {AUDIO_CHUNK, AUDIO_TICK, FRAME, LIVE_FPS, SILENCE} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {buildScaleFilter, buildP2pDecoderArgs, buildRtspDecoderArgs} = require('../../../src/media/decoder');
const {buildVideoCodecArgs, buildEncoderArgs} = require('../../../src/media/encoder');
const ffmpegArgsMod = require('../../../src/infra/ffmpeg-args');
const {FfmpegArgsBuilder} = ffmpegArgsMod;

describe('FfmpegArgsBuilder & Media CLI Arguments (src/infra/ffmpeg-args.js)', () => {
  it('builds FFmpeg codec and encoder CLI arguments for vaapi, qsv, nvenc, v4l2m2m, and software libx264', () => {
    // Verify: builds 15 fps CFR grid-snap FFmpeg codec and encoder CLI arguments for vaapi (VBR + QP 24 fallback),
    // qsv, nvenc, v4l2m2m, and software libx264 with sample-counted pipe:3 audio and -max_delay 0 unbatched RTSP.
    const cam = new Camera({serial: 'T8161T0000000000', name: 'front_door'});
    const expectedGridSnap =
      "settb=1/15,setpts='if(eq(N,0),st(0,0),st(0,max(ld(0)+1,floor((PTS-STARTPTS)*TB*15+0.25))))'";

    const vaapiCodec = buildVideoCodecArgs('vaapi', '15');
    assert.ok(vaapiCodec.includes('h264_vaapi'));
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-vf') + 1], expectedGridSnap + ',format=nv12,hwupload');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-async_depth') + 1], '1');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-bf') + 1], '0');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-rc_mode') + 1], 'VBR');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-b:v') + 1], '2500k');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-maxrate') + 1], '3500k');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-bufsize') + 1], '3500k');
    assert.equal(vaapiCodec.includes('-qp'), false, 'Default vaapi VBR mode must not pass -qp');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-r') + 1], '15');
    assert.equal(vaapiCodec[vaapiCodec.indexOf('-fps_mode') + 1], 'cfr');

    const vaapiCqpCodec = buildVideoCodecArgs('vaapi', '15', {vaapiCqpFallback: true});
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-vf') + 1], expectedGridSnap + ',format=nv12,hwupload');
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-async_depth') + 1], '1');
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-bf') + 1], '0');
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-qp') + 1], '24');
    assert.equal(vaapiCqpCodec.includes('-rc_mode'), false, 'vaapiCqpFallback must omit -rc_mode VBR');
    assert.equal(vaapiCqpCodec.includes('-b:v'), false, 'vaapiCqpFallback must omit -b:v');
    assert.equal(vaapiCqpCodec.includes('-maxrate'), false, 'vaapiCqpFallback must omit -maxrate');
    assert.equal(vaapiCqpCodec.includes('-bufsize'), false, 'vaapiCqpFallback must omit -bufsize');
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-r') + 1], '15');
    assert.equal(vaapiCqpCodec[vaapiCqpCodec.indexOf('-fps_mode') + 1], 'cfr');

    const qsvCodec = buildVideoCodecArgs('qsv', '15');
    assert.ok(qsvCodec.includes('h264_qsv'));
    assert.equal(qsvCodec[qsvCodec.indexOf('-vf') + 1], expectedGridSnap + ',format=nv12,hwupload=extra_hw_frames=8');
    const qsvBfIdx = qsvCodec.indexOf('-bf');
    assert.notEqual(qsvBfIdx, -1, 'h264_qsv must set -bf 0 for zero B-frame reordering latency');
    assert.equal(qsvCodec[qsvBfIdx + 1], '0');
    assert.equal(qsvCodec[qsvCodec.indexOf('-maxrate') + 1], '3500k');
    assert.equal(qsvCodec[qsvCodec.indexOf('-bufsize') + 1], '3500k');
    assert.equal(qsvCodec[qsvCodec.indexOf('-r') + 1], '15');
    assert.equal(qsvCodec[qsvCodec.indexOf('-fps_mode') + 1], 'cfr');

    const nvencCodec = buildVideoCodecArgs('nvenc', '15');
    assert.ok(nvencCodec.includes('h264_nvenc'));
    assert.equal(nvencCodec[nvencCodec.indexOf('-vf') + 1], expectedGridSnap);
    assert.equal(nvencCodec[nvencCodec.indexOf('-maxrate') + 1], '3500k');
    assert.equal(nvencCodec[nvencCodec.indexOf('-bufsize') + 1], '3500k');
    assert.equal(nvencCodec[nvencCodec.indexOf('-r') + 1], '15');
    assert.equal(nvencCodec[nvencCodec.indexOf('-fps_mode') + 1], 'cfr');

    const v4l2Codec = buildVideoCodecArgs('v4l2m2m', '15');
    assert.ok(v4l2Codec.includes('h264_v4l2m2m'));
    assert.equal(v4l2Codec[v4l2Codec.indexOf('-vf') + 1], expectedGridSnap);
    assert.equal(v4l2Codec[v4l2Codec.indexOf('-b:v') + 1], '3000k');
    assert.equal(v4l2Codec[v4l2Codec.indexOf('-r') + 1], '15');
    assert.equal(v4l2Codec[v4l2Codec.indexOf('-fps_mode') + 1], 'cfr');

    const swCodec = buildVideoCodecArgs('', '15');
    assert.ok(swCodec.includes('libx264'));
    assert.ok(swCodec.includes('zerolatency'));
    assert.equal(swCodec[swCodec.indexOf('-vf') + 1], expectedGridSnap);
    assert.equal(swCodec.includes('-x264-params'), false, 'CFR libx264 must not pass -x264-params force-cfr=0');
    assert.equal(swCodec.includes('force-cfr=0'), false);
    assert.equal(swCodec[swCodec.indexOf('-maxrate') + 1], '3500k');
    assert.equal(swCodec[swCodec.indexOf('-bufsize') + 1], '3500k');
    assert.equal(swCodec[swCodec.indexOf('-r') + 1], '15');
    assert.equal(swCodec[swCodec.indexOf('-fps_mode') + 1], 'cfr');

    const nvencFullArgs = buildEncoderArgs(cam, 'nvenc');
    assert.equal(
      nvencFullArgs[nvencFullArgs.indexOf('-maxrate') + 1],
      '3500k',
      'buildEncoderArgs must use unmultiplied 1x resScale VBV -maxrate at 1280x720'
    );
    assert.equal(nvencFullArgs[nvencFullArgs.indexOf('-bufsize') + 1], '3500k');

    const swFullArgs = buildEncoderArgs(cam, '');
    const pipe0Pos = swFullArgs.indexOf('pipe:0');
    const pipe3Pos = swFullArgs.indexOf('pipe:3');
    assert.equal(swFullArgs[swFullArgs.indexOf('-framerate') + 1], '15', 'rawvideo input must use -framerate LIVE_FPS');
    assert.equal(
      swFullArgs.slice(0, pipe0Pos).includes('-use_wallclock_as_timestamps'),
      true,
      'pipe:0 rawvideo must keep -use_wallclock_as_timestamps 1'
    );
    assert.equal(
      swFullArgs.slice(pipe0Pos + 1, pipe3Pos).includes('-use_wallclock_as_timestamps'),
      false,
      'pipe:3 s16le audio must use sample-counted timestamps without -use_wallclock_as_timestamps 1'
    );
    const chLayoutPos = swFullArgs.indexOf('-ch_layout', pipe0Pos);
    assert.equal(
      chLayoutPos > pipe0Pos && chLayoutPos < pipe3Pos && swFullArgs[chLayoutPos + 1] === 'mono',
      true,
      'pipe:3 s16le audio must pass -ch_layout mono instead of -ac 1'
    );
    assert.equal(swFullArgs.slice(pipe0Pos + 1, pipe3Pos).includes('-ac'), false);
    assert.equal(swFullArgs.includes('passthrough'), false, 'buildEncoderArgs must not use -fps_mode passthrough');
    assert.equal(swFullArgs.includes('-enc_time_base'), false, 'buildEncoderArgs must remove -enc_time_base 1/90000');
    assert.equal(swFullArgs.includes('-x264-params'), false);
    assert.equal(swFullArgs.includes('-af'), false, 'buildEncoderArgs must remove -af aresample=async=1');
    assert.equal(swFullArgs.includes('-max_interleave_delta'), false, 'buildEncoderArgs must remove 1us mux delta');
    const maxDelayPos = swFullArgs.indexOf('-max_delay');
    const rtspFmtPos = swFullArgs.lastIndexOf('-f');
    assert.equal(
      maxDelayPos > pipe3Pos && maxDelayPos < rtspFmtPos && swFullArgs[maxDelayPos + 1] === '0',
      true,
      'buildEncoderArgs must pass -max_delay 0 before -f rtsp to unbatch RFC 3640 AAC RTP packets'
    );
    assert.equal(swFullArgs[swFullArgs.indexOf('-maxrate') + 1], '3500k');
    const firstProbePos = swFullArgs.indexOf('-probesize');
    const secondProbePos = swFullArgs.indexOf('-probesize', firstProbePos + 1);
    assert.equal(
      firstProbePos > 0 && firstProbePos < pipe0Pos && swFullArgs[firstProbePos + 1] === '32',
      true,
      'buildEncoderArgs must set -probesize 32 before pipe:0 so avformat_find_stream_info never buffers multi-MB frames'
    );
    assert.equal(
      secondProbePos > pipe0Pos && secondProbePos < pipe3Pos && swFullArgs[secondProbePos + 1] === '32',
      true,
      'buildEncoderArgs must set -probesize 32 before pipe:3 so audio probing never stalls Frame 0'
    );

    const vaapiFullArgs = buildEncoderArgs(cam, 'vaapi');
    assert.ok(vaapiFullArgs.includes('-init_hw_device'));
    assert.equal(vaapiFullArgs[vaapiFullArgs.indexOf('-rc_mode') + 1], 'VBR');
    assert.ok(vaapiFullArgs.some((a) => a.includes('/front_door')));

    const vaapiFallbackArgs = buildEncoderArgs(cam, 'vaapi', {vaapiCqpFallback: true});
    assert.equal(vaapiFallbackArgs[vaapiFallbackArgs.indexOf('-qp') + 1], '24');
    assert.equal(vaapiFallbackArgs.includes('-rc_mode'), false);

    const qsvFullArgs = buildEncoderArgs(cam, 'qsv');
    assert.ok(qsvFullArgs.includes('-filter_hw_device'));
    assert.equal(qsvFullArgs[qsvFullArgs.indexOf('-maxrate') + 1], '3500k');
  });

  it('assembles hardware device, raw YUV/audio pipe inputs, and H.264 codec stages via FfmpegArgsBuilder', (t) => {
    // Verify: semantic stage methods on FfmpegArgsBuilder and buildVideoCodecArgs/buildEncoderArgs delegation.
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
        .withRawYuvInput({wallclockTimestamps: true, threadQueueSize: '2', framerate: 15, width: 1280, height: 720})
        .build(),
      [
        '-use_wallclock_as_timestamps',
        '1',
        '-thread_queue_size',
        '2',
        '-f',
        'rawvideo',
        '-framerate',
        '15',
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
      new FfmpegArgsBuilder()
        .withSilentOrPipeAudioInput(true, {
          probesize: '32',
          analyzeduration: '0',
          sampleRate: 16000,
          threadQueueSize: '8',
        })
        .build(),
      [
        '-probesize',
        '32',
        '-analyzeduration',
        '0',
        '-thread_queue_size',
        '8',
        '-f',
        's16le',
        '-ar',
        '16000',
        '-ch_layout',
        'mono',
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

  it('builds aspect-preserving or exact-fill scale filters and P2P/RTSP decoder CLI arguments', () => {
    // Verify: builds aspect-preserving or exact-fill scale filters and P2P/RTSP decoder CLI arguments without
    // HD_BT709_COLORSPACE_PREFIX, passing pre-input -colorspace bt709, +genpts+discardcorrupt + -err_detect explode on
    // video decoders, monotonic RTSP setpts + -enc_time_base 1/90000, and optional audioEnabled on RTSP pull decoders.
    assert.equal(
      Object.hasOwn(ffmpegArgsMod, 'HD_BT709_COLORSPACE_PREFIX'),
      false,
      'HD_BT709_COLORSPACE_PREFIX (iall=bt709) must be removed so explicit BT.601 HD streams convert cleanly'
    );
    const paddedScale = buildScaleFilter(true);
    assert.equal(
      paddedScale.startsWith('scale='),
      true,
      'Aspect-preserving decoder scale filter must start directly with scale= without iall=bt709 override'
    );
    assert.equal(paddedScale.includes('iall=bt709'), false);
    assert.ok(paddedScale.includes('force_original_aspect_ratio=decrease'));
    assert.ok(
      paddedScale.includes('out_color_matrix=bt709:out_range=tv'),
      'Aspect-preserving decoder scale filter must normalize full-range camera frames to BT.709 limited (tv) range'
    );
    assert.ok(paddedScale.includes('pad='));

    const fillScale = buildScaleFilter(false);
    assert.equal(
      fillScale.startsWith('scale='),
      true,
      'Exact-fill decoder scale filter must start directly with scale= without iall=bt709 override'
    );
    assert.ok(!fillScale.includes('pad='));
    assert.ok(
      fillScale.includes('out_color_matrix=bt709:out_range=tv'),
      'Exact-fill decoder scale filter must normalize full-range camera frames to BT.709 limited (tv) range'
    );

    const p2pArgs = buildP2pDecoderArgs('hevc', paddedScale);
    assert.ok(p2pArgs.includes('hevc'));
    const p2pInIdx = p2pArgs.indexOf('-i');
    assert.equal(p2pArgs[p2pInIdx + 1], 'pipe:0');
    const p2pCsIdx = p2pArgs.indexOf('-colorspace');
    assert.equal(
      p2pCsIdx > -1 && p2pCsIdx < p2pInIdx && p2pArgs[p2pCsIdx + 1] === 'bt709',
      true,
      'buildP2pDecoderArgs must pass pre-input -colorspace bt709 fallback before -i pipe:0'
    );
    assert.equal(
      p2pArgs[p2pArgs.indexOf('-fflags') + 1],
      '+genpts+discardcorrupt',
      'P2P video decoder must set -fflags +genpts+discardcorrupt without +nobuffer'
    );
    assert.equal(p2pArgs[p2pArgs.indexOf('-flags') + 1], 'low_delay');
    const p2pErrIdx = p2pArgs.indexOf('-err_detect');
    assert.equal(
      p2pErrIdx > -1 && p2pErrIdx < p2pInIdx && p2pArgs[p2pErrIdx + 1] === 'explode',
      true,
      'P2P video decoder must pass pre-input -err_detect explode so corrupt P-slices are discarded'
    );
    assert.equal(
      p2pArgs.includes('-use_wallclock_as_timestamps'),
      false,
      'P2P/backfill decoder must never stamp burst-transferred packets with wall-clock arrival timestamps'
    );
    assert.equal(
      p2pArgs.includes('pipe:3'),
      false,
      'P2P video decoder must not include audio pipe:3 input (audio uses separate decoder)'
    );

    const rtspArgs = buildRtspDecoderArgs('rtsp://192.0.2.10/live0', fillScale);
    const rtspInIdx = rtspArgs.indexOf('-i');
    assert.equal(rtspArgs[rtspInIdx + 1], 'rtsp://192.0.2.10/live0');
    assert.ok(rtspArgs.includes('-rtsp_transport'));
    const rtspCsIdx = rtspArgs.indexOf('-colorspace');
    assert.equal(
      rtspCsIdx > -1 && rtspCsIdx < rtspInIdx && rtspArgs[rtspCsIdx + 1] === 'bt709',
      true,
      'buildRtspDecoderArgs must pass pre-input -colorspace bt709 fallback before -i'
    );
    assert.equal(rtspArgs[rtspArgs.indexOf('-fflags') + 1], '+genpts+discardcorrupt');
    assert.equal(rtspArgs[rtspArgs.indexOf('-flags') + 1], 'low_delay');
    const rtspErrIdx = rtspArgs.indexOf('-err_detect');
    assert.equal(rtspErrIdx > -1 && rtspErrIdx < rtspInIdx && rtspArgs[rtspErrIdx + 1] === 'explode', true);
    const rtspVf = rtspArgs[rtspArgs.indexOf('-vf') + 1];
    assert.equal(
      rtspVf.endsWith(",setpts='if(isnan(PREV_OUTPTS),PTS,max(PTS,PREV_OUTPTS+1))'," + fillScale),
      true,
      'buildRtspVideoFilter must clamp backward RTP PTS shifts via setpts immediately ahead of scaleFilter'
    );
    const encTbIdx = rtspArgs.indexOf('-enc_time_base');
    const pixFmtIdx = rtspArgs.indexOf('-pix_fmt');
    assert.equal(
      encTbIdx > -1 && encTbIdx < pixFmtIdx && rtspArgs[encTbIdx + 1] === '1/90000',
      true,
      'buildRtspDecoderArgs must pass -enc_time_base 1/90000 before withRawYuvOutput()'
    );

    const rtspNoAudioArgs = buildRtspDecoderArgs('rtsp://192.0.2.10/live0', fillScale, {audioEnabled: false});
    assert.equal(rtspNoAudioArgs.includes('pipe:4'), false, 'audioEnabled: false must omit pipe:4 s16le output');
    assert.equal(rtspNoAudioArgs.includes('0:a:0?'), false, 'audioEnabled: false must omit 0:a:0? audio map');

    const rtspFragArgs = buildRtspDecoderArgs('rtsp://user:pa#ss@192.0.2.10/live0#backchannel=0', fillScale);
    assert.ok(
      rtspFragArgs.includes('rtsp://user:pa#ss@192.0.2.10/live0'),
      'buildRtspDecoderArgs must strip URI #fragment suffixes (such as #backchannel=0) while ' +
        'preserving # in credentials'
    );

    // Test P2P audio decoder args (separate from video decoder)
    const {buildP2pAudioDecoderArgs} = require('../../../src/media/decoder');
    const audioArgs = buildP2pAudioDecoderArgs();
    assert.ok(audioArgs.includes('aac'), 'P2P audio decoder must accept AAC input');
    assert.ok(audioArgs.includes('pipe:0'), 'P2P audio decoder must read from pipe:0');
    assert.ok(audioArgs.includes('s16le'), 'P2P audio decoder must output s16le PCM');
    assert.ok(audioArgs.includes('pipe:1'), 'P2P audio decoder must write to pipe:1');
    assert.equal(
      audioArgs[audioArgs.indexOf('-fflags') + 1],
      '+genpts',
      'P2P AAC audio decoder must stay on -fflags +genpts without +discardcorrupt'
    );
    assert.equal(audioArgs[audioArgs.indexOf('-flags') + 1], 'low_delay');
    assert.equal(audioArgs.includes('-err_detect'), false, 'P2P AAC audio decoder must not set -err_detect explode');
    assert.ok(
      audioArgs.includes('1024'),
      'P2P audio decoder must use a 1024-byte probesize so initial AAC frames decode without buffering delay'
    );
    assert.ok(
      rtspArgs.includes('asetpts=N/(SR*10)/TB') && !rtspArgs.includes('aresample=async=1:first_pts=0'),
      'RTSP decoder audio pipe must sanitize non-monotonic RTP audio timestamps via ' +
        'asetpts=N/(SR*10)/TB without dropping samples'
    );
    assert.ok(
      rtspArgs.includes('5000000'),
      'RTSP pull decoder must use a 5s (5000000us) socket timeout to tolerate brief weak-Wi-Fi retransmission jitter'
    );
  });

  it('builds filter-thread, low-latency, raw-output, PCM-audio, and rolling stderr collector stages', () => {
    // Verify: FfmpegArgsBuilder freezes stage arrays and bounds rolling stderr tail collection.
    const args = new FfmpegArgsBuilder()
      .hideBanner('warning')
      .withSingleFilterThreads()
      .withLowLatencyFlags()
      .append('-c:v', 'h264')
      .withRawYuvOutput()
      .withS16leAudioOutput(true, '0:a:0?', 16000)
      .withS16leAudioOutput(false, '0:a:0?', 16000)
      .build();
    assert.equal(Object.isFrozen(args), true);
    assert.deepEqual(args, [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-filter_threads',
      '1',
      '-filter_complex_threads',
      '1',
      '-fflags',
      '+genpts',
      '-flags',
      'low_delay',
      '-c:v',
      'h264',
      '-pix_fmt',
      'yuv420p',
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      'pipe:1',
      '-map',
      '0:a:0?',
      '-af',
      'asetpts=N/(SR*10)/TB',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-f',
      's16le',
      'pipe:4',
    ]);

    const stderr = new EventEmitter();
    const proc = /** @type {import("node:child_process").ChildProcess} */ (/** @type {unknown} */ ({stderr}));
    const tail = FfmpegArgsBuilder.attachStderrTailCollector(proc, 24);
    assert.equal(tail.getLastLine(), 'no stderr output');
    stderr.emit('data', 'first line\nsecond line\nfinal fatal err\n');
    assert.equal(tail.getRaw().length <= 24, true);
    assert.equal(tail.getLastLine(), 'final fatal err');
    assert.equal(tail.getSummary().includes('final fatal err'), true);
  });

  it('signals BT.709 limited-range VUI metadata and scales VBV bitrate/bufsize above 1280x720', () => {
    // Verify: raw YUV inputs accept explicit colorRange/colorSpace, H.264 encoders emit BT.709 tv VUI tags across all
    // hwaccel modes, and VBV bitrates/bufsizes scale proportionally for higher-resolution canvases (e.g. 2K 2048x1536).
    const taggedRawIn = new FfmpegArgsBuilder()
      .withRawYuvInput({width: 1280, height: 720, colorRange: 'tv', colorSpace: 'bt709'})
      .build();
    assert.deepEqual(taggedRawIn, [
      '-f',
      'rawvideo',
      '-pix_fmt',
      'yuv420p',
      '-color_range',
      'tv',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-s',
      '1280x720',
      '-i',
      'pipe:0',
    ]);

    for (const mode of ['', 'vaapi', 'qsv', 'nvenc', 'v4l2m2m']) {
      const codecArgs = buildVideoCodecArgs(mode, '15');
      assert.equal(codecArgs[codecArgs.indexOf('-color_range') + 1], 'tv');
      assert.equal(codecArgs[codecArgs.indexOf('-colorspace') + 1], 'bt709');
      assert.equal(codecArgs[codecArgs.indexOf('-color_primaries') + 1], 'bt709');
      assert.equal(codecArgs[codecArgs.indexOf('-color_trc') + 1], 'bt709');
    }

    // 2048x1536 (3,145,728 px) is 3.4133x 1280x720 (921,600 px) -> ~11947k maxrate/bufsize and ~8533k vaapi VBR target
    const sw2k = new FfmpegArgsBuilder().withH264Codec('', '15', {width: 2048, height: 1536}).build();
    assert.equal(sw2k[sw2k.indexOf('-maxrate') + 1], '11947k');
    assert.equal(sw2k[sw2k.indexOf('-bufsize') + 1], '11947k');

    const nvenc2k = new FfmpegArgsBuilder().withH264Codec('nvenc', '15', {width: 2048, height: 1536}).build();
    assert.equal(nvenc2k[nvenc2k.indexOf('-maxrate') + 1], '11947k');
    assert.equal(nvenc2k[nvenc2k.indexOf('-bufsize') + 1], '11947k');

    const vaapi2k = new FfmpegArgsBuilder().withH264Codec('vaapi', '15', {width: 2048, height: 1536}).build();
    assert.equal(vaapi2k[vaapi2k.indexOf('-b:v') + 1], '8533k');
    assert.equal(vaapi2k[vaapi2k.indexOf('-maxrate') + 1], '11947k');
    assert.equal(vaapi2k[vaapi2k.indexOf('-bufsize') + 1], '11947k');

    const v4l22k = new FfmpegArgsBuilder().withH264Codec('v4l2m2m', '15', {width: 2048, height: 1536}).build();
    assert.equal(v4l22k[v4l22k.indexOf('-b:v') + 1], '10240k');
  });

  it(
    'spawns real FFmpeg with buildEncoderArgs and emits 15 fps CFR SPS VUI (1/30, fix=1), ' +
      '0 Non-monotonic DTS across startup + 5 fps idle + 15 fps live, and unbatched RFC 3640 AAC RTP',
    async () => {
      // Verify: real FFmpeg RTSP muxer configured by buildEncoderArgs signals H.264 SPS VUI 15 fps CFR (1/30, fix=1),
      // emits 0 Non-monotonic DTS across startup + 5 fps idle + 15 fps live, and sends 1 AAC-LC frame per RTP packet.
      /** @type {number[]} */
      const videoRtpTs = [];
      /** @type {Array<{ rtpTs: number, auHdrBits: number }>} */
      const audioRtpPkts = [];
      /** @type {Buffer[]} */
      const videoNals = [];
      let announceSdp = '';
      let videoCh = 0;
      let audioCh = 2;
      let markRecord = () => {};
      const recordReady = new Promise((resolve) => {
        markRecord = () => resolve(undefined);
      });
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();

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
                if (nalType >= 1 && nalType <= 23 && videoNals.length < 6) {
                  videoNals.push(Buffer.from(payload));
                }
                if ((rtp[1] & 0x80) !== 0) {
                  videoRtpTs.push(rtp.readUInt32BE(4));
                }
              } else if (ch === audioCh && rtp.length >= 16) {
                audioRtpPkts.push({
                  rtpTs: rtp.readUInt32BE(4),
                  auHdrBits: rtp.readUInt16BE(12),
                });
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
              if (method === 'ANNOUNCE') {
                announceSdp = body;
              }
              if (method === 'SETUP') {
                const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                const m = tr.match(/interleaved=(\d+-\d+)/i);
                const inter = m ? m[1] : '0-1';
                if ((uri || '').includes('streamid=0')) videoCh = Number(inter.split('-')[0]);
                if ((uri || '').includes('streamid=1')) audioCh = Number(inter.split('-')[0]);
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' +
                    cseq +
                    '\r\nSession: 1\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\n\r\n');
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

      const cam = new Camera({serial: 'SN0000000501', name: 'cfr_sps_cam'});
      const encArgs = [...buildEncoderArgs(cam, '')];
      encArgs[encArgs.length - 1] = 'rtsp://127.0.0.1:' + port + '/cfr_sps_cam';

      const enc = spawn('ffmpeg', encArgs, {stdio: ['pipe', 'ignore', 'pipe', 'pipe']});
      let stderr = '';
      if (enc.stderr) {
        enc.stderr.on('data', (d) => {
          stderr += String(d);
        });
      }
      if (enc.stdin) enc.stdin.on('error', () => {});
      const audPipe = enc.stdio[3];
      if (audPipe && 'on' in audPipe && typeof audPipe.on === 'function') {
        audPipe.on('error', () => {});
      }

      const frame = Buffer.alloc(FRAME, 0x34);
      if (audPipe && 'write' in audPipe && typeof audPipe.write === 'function') {
        audPipe.write(SILENCE);
      }
      if (enc.stdin) enc.stdin.write(frame);

      const audioInterval = setInterval(() => {
        if (audPipe && 'write' in audPipe && typeof audPipe.write === 'function' && !audPipe.writableNeedDrain) {
          audPipe.write(Buffer.alloc(AUDIO_CHUNK, 0));
        }
      }, AUDIO_TICK);
      audioInterval.unref();

      try {
        await Promise.race([recordReady, delay(2000)]);
        // 3 frames at 5 fps idle (200ms), then 10 frames at 15 fps live (67ms)
        for (let i = 0; i < 3; i++) {
          await delay(200);
          frame[0] = 0x40 + i;
          if (enc.stdin && !enc.stdin.writableNeedDrain) enc.stdin.write(frame);
        }
        const liveStart = performance.now();
        for (let i = 0; i < 10; i++) {
          const target = Math.round(((i + 1) * 1000) / LIVE_FPS);
          while (performance.now() - liveStart < target) await delay(4);
          frame[0] = 0x60 + i;
          if (enc.stdin && !enc.stdin.writableNeedDrain) enc.stdin.write(frame);
        }
        await delay(200);
        clearInterval(audioInterval);
        if (enc.stdin) enc.stdin.end();
        if (audPipe && 'end' in audPipe && typeof audPipe.end === 'function') audPipe.end();
        await Promise.race([new Promise((r) => enc.once('close', r)), delay(1500)]);

        assert.equal((stderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Expected 0 Non-monotonic DTS: ' + stderr);
        assert.equal(videoRtpTs.length >= 15, true, 'Expected >=15 CFR video RTP packets, got ' + videoRtpTs.length);
        for (let i = 1; i < videoRtpTs.length; i++) {
          const stepTicks = (videoRtpTs[i] - videoRtpTs[i - 1]) >>> 0;
          assert.equal(stepTicks, 6000, 'Every 15 fps CFR video RTP step must equal 6000 ticks (90kHz / 15)');
        }

        assert.equal(audioRtpPkts.length >= 10, true, 'Expected >=10 AAC RTP packets, got ' + audioRtpPkts.length);
        for (let i = 0; i < audioRtpPkts.length; i++) {
          assert.equal(
            audioRtpPkts[i].auHdrBits,
            16,
            'RFC 3640 AU-headers-length must be 16 bits (1 unbatched AAC-LC frame per RTP packet)'
          );
          if (i > 0) {
            assert.equal((audioRtpPkts[i].rtpTs - audioRtpPkts[i - 1].rtpTs) >>> 0, 1024);
          }
        }

        const spropMatch = /sprop-parameter-sets=([A-Za-z0-9+/=]+),([A-Za-z0-9+/=]+)/.exec(announceSdp);
        assert.ok(spropMatch, 'Expected sprop-parameter-sets in RTSP ANNOUNCE SDP: ' + announceSdp);
        const startCode = Buffer.from([0, 0, 0, 1]);
        const annexB = Buffer.concat([
          startCode,
          Buffer.from(spropMatch[1], 'base64'),
          startCode,
          Buffer.from(spropMatch[2], 'base64'),
          ...videoNals.flatMap((n) => [startCode, n]),
        ]);
        const traceRes = spawnSync(
          'ffmpeg',
          ['-hide_banner', '-f', 'h264', '-i', 'pipe:0', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'],
          {input: annexB, encoding: 'utf8'}
        );
        assert.match(traceRes.stderr, /num_units_in_tick\s+[01]+\s*=\s*1\b/);
        assert.match(traceRes.stderr, /time_scale\s+[01]+\s*=\s*30\b/);
        assert.match(traceRes.stderr, /fixed_frame_rate_flag\s+1\s*=\s*1\b/);
      } finally {
        clearInterval(audioInterval);
        enc.kill('SIGKILL');
        for (const s of sockets) s.destroy();
        sink.close();
      }
    }
  );
});
