// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for FfmpegArgsBuilder stage assembly, encoder/decoder CLI argument arrays, and rolling stderr
 * tail collection (src/media/ffmpeg-args.js).
 */
'use strict';

const {EventEmitter} = require('node:events');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {Camera} = require('../../../src/domain/camera');
const {buildScaleFilter, buildP2pDecoderArgs, buildRtspDecoderArgs} = require('../../../src/media/decoder');
const {buildVideoCodecArgs, buildEncoderArgs} = require('../../../src/media/encoder');
const {FfmpegArgsBuilder} = require('../../../src/media/ffmpeg-args');

describe('FfmpegArgsBuilder & Media CLI Arguments (src/media/ffmpeg-args.js)', () => {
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
    const x264ParamsIdx = swCodec.indexOf('-x264-params');
    assert.notEqual(x264ParamsIdx, -1, 'libx264 must enable VFR timestamp-based VBV via -x264-params force-cfr=0');
    assert.equal(swCodec[x264ParamsIdx + 1], 'force-cfr=0');

    const scaledNvenc = new FfmpegArgsBuilder().withH264Codec('nvenc', '15', 6).build();
    assert.equal(scaledNvenc[scaledNvenc.indexOf('-maxrate') + 1], '21000k');
    assert.equal(scaledNvenc[scaledNvenc.indexOf('-bufsize') + 1], '3500k');

    const scaledQsv = new FfmpegArgsBuilder().withH264Codec('qsv', '15', 6).build();
    assert.equal(scaledQsv[scaledQsv.indexOf('-maxrate') + 1], '21000k');
    assert.equal(scaledQsv[scaledQsv.indexOf('-bufsize') + 1], '3500k');

    const scaledV4l2 = new FfmpegArgsBuilder().withH264Codec('v4l2m2m', '15', 6).build();
    assert.equal(scaledV4l2[scaledV4l2.indexOf('-b:v') + 1], '18000k');

    const nvencFullArgs = buildEncoderArgs(cam, 'nvenc');
    assert.equal(
      nvencFullArgs[nvencFullArgs.indexOf('-maxrate') + 1],
      '21000k',
      'buildEncoderArgs must scale CFR hardware -maxrate by the 6x rawvideo timebase multiplier'
    );
    assert.equal(nvencFullArgs[nvencFullArgs.indexOf('-bufsize') + 1], '3500k');

    const swFullArgs = buildEncoderArgs(cam, '');
    assert.equal(swFullArgs[swFullArgs.indexOf('-maxrate') + 1], '3500k');
    assert.equal(swFullArgs[swFullArgs.indexOf('-x264-params') + 1], 'force-cfr=0');
    const pipe0Pos = swFullArgs.indexOf('pipe:0');
    const pipe3Pos = swFullArgs.indexOf('pipe:3');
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
      'buildEncoderArgs must set -probesize 32 before pipe:3 so video and audio wallclock start_time stay aligned'
    );

    const vaapiFullArgs = buildEncoderArgs(cam, 'vaapi');
    assert.ok(vaapiFullArgs.includes('-init_hw_device'));
    assert.ok(vaapiFullArgs.some((a) => a.includes('/front_door')));

    const qsvFullArgs = buildEncoderArgs(cam, 'qsv');
    assert.ok(qsvFullArgs.includes('-filter_hw_device'));
    assert.equal(qsvFullArgs[qsvFullArgs.indexOf('-maxrate') + 1], '21000k');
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
        .withRawYuvInput({wallclockTimestamps: true, threadQueueSize: '16', framerate: 90, width: 1280, height: 720})
        .build(),
      [
        '-use_wallclock_as_timestamps',
        '1',
        '-thread_queue_size',
        '16',
        '-f',
        'rawvideo',
        '-framerate',
        '90',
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

  it('builds aspect-preserving or exact-fill scale filters and P2P/RTSP decoder CLI arguments', () => {
    // Verify: builds aspect-preserving or exact-fill scale filters and P2P/RTSP decoder CLI arguments.
    const paddedScale = buildScaleFilter(true);
    assert.ok(
      paddedScale.startsWith("colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\\,1280)+gte(h\\,720)',scale="),
      'Aspect-preserving decoder scale filter must tag >=720p untagged streams as BT.709 ahead of swscale'
    );
    assert.ok(paddedScale.includes('force_original_aspect_ratio=decrease'));
    assert.ok(
      paddedScale.includes('out_color_matrix=bt709:out_range=tv'),
      'Aspect-preserving decoder scale filter must normalize full-range camera frames to BT.709 limited (tv) range'
    );
    assert.ok(paddedScale.includes('pad='));

    const fillScale = buildScaleFilter(false);
    assert.ok(
      fillScale.startsWith("colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\\,1280)+gte(h\\,720)',scale="),
      'Exact-fill decoder scale filter must tag >=720p untagged streams as BT.709 ahead of swscale'
    );
    assert.ok(!fillScale.includes('pad='));
    assert.ok(
      fillScale.includes('out_color_matrix=bt709:out_range=tv'),
      'Exact-fill decoder scale filter must normalize full-range camera frames to BT.709 limited (tv) range'
    );

    const p2pArgs = buildP2pDecoderArgs('hevc', paddedScale);
    assert.ok(p2pArgs.includes('hevc'));
    assert.ok(p2pArgs.includes('pipe:0'));
    assert.ok(
      p2pArgs.includes('+genpts') && !p2pArgs.includes('+genpts+nobuffer'),
      'Decoder must use -fflags +genpts without +nobuffer so avformat_find_stream_info never discards Frame 0'
    );
    assert.equal(
      p2pArgs.includes('-use_wallclock_as_timestamps'),
      false,
      'P2P/backfill decoder must never stamp burst-transferred packets with wall-clock arrival timestamps'
    );
    // P2P video decoder no longer includes audio - audio is decoded by a separate child process
    assert.equal(
      p2pArgs.includes('pipe:3'),
      false,
      'P2P video decoder must not include audio pipe:3 input (audio uses separate decoder)'
    );

    const rtspArgs = buildRtspDecoderArgs('rtsp://192.168.1.50/live0', fillScale);
    assert.ok(rtspArgs.includes('rtsp://192.168.1.50/live0'));
    assert.ok(rtspArgs.includes('-rtsp_transport'));
    const rtspFragArgs = buildRtspDecoderArgs('rtsp://user:pa#ss@192.0.2.10/live0#backchannel=0', fillScale);
    assert.ok(
      rtspFragArgs.includes('rtsp://user:pa#ss@192.0.2.10/live0'),
      'buildRtspDecoderArgs must strip URI #fragment suffixes (such as #backchannel=0) while ' +
        'preserving # in credentials'
    );

    // Test P2P audio decoder args (separate from video decoder)
    const {buildP2pAudioDecoderArgs} = require('../../../src/media/decoder');
    if (buildP2pAudioDecoderArgs) {
      const audioArgs = buildP2pAudioDecoderArgs();
      assert.ok(audioArgs.includes('aac'), 'P2P audio decoder must accept AAC input');
      assert.ok(audioArgs.includes('pipe:0'), 'P2P audio decoder must read from pipe:0');
      assert.ok(audioArgs.includes('s16le'), 'P2P audio decoder must output s16le PCM');
      assert.ok(audioArgs.includes('pipe:1'), 'P2P audio decoder must write to pipe:1');
      assert.ok(
        audioArgs.includes('1024'),
        'P2P audio decoder must use a 1024-byte probesize so initial AAC frames decode without buffering delay'
      );
    }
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

    // 2048x1536 (3,145,728 px) is 3.4133x 1280x720 (921,600 px) -> ~11947k software VBV and ~71680k 6x CFR NVENC
    const sw2k = new FfmpegArgsBuilder().withH264Codec('', '15', {width: 2048, height: 1536}).build();
    assert.equal(sw2k[sw2k.indexOf('-maxrate') + 1], '11947k');
    assert.equal(sw2k[sw2k.indexOf('-bufsize') + 1], '11947k');

    const nvenc2k = new FfmpegArgsBuilder()
      .withH264Codec('nvenc', '15', {rateMultiplier: 6, width: 2048, height: 1536})
      .build();
    assert.equal(nvenc2k[nvenc2k.indexOf('-maxrate') + 1], '71680k');
    assert.equal(nvenc2k[nvenc2k.indexOf('-bufsize') + 1], '11947k');
  });
});
