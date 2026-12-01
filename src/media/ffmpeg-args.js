// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Fluent FFmpeg CLI argument builder and stderr tail collector shared by the encoder, decoder,
 * and snapshot cache modules.
 */
'use strict';

const {STDERR_TAIL_MAX_CHARS, HWACCEL_MODES, HWACCEL_DEVICE, W, H, RATE} = require('../config');
const {extractFfmpegStderrLines} = require('../logger');

const FFMPEG_SINGLE_FILTER_THREAD = '1';
const SINGLE_VIDEO_FRAME = '1';
const WALLCLOCK_TIMESTAMPS_ENABLED = '1';
const MONO_AUDIO_CHANNELS = '1';
const DEFAULT_AUDIO_PIPE_QUEUE_SIZE = '8';
const DEFAULT_SNAPSHOT_THREADS = '1';
const DEFAULT_JPEG_QUALITY = '2';
const VAAPI_QP = '18';
const VAAPI_ASYNC_DEPTH = '1';
const QSV_GLOBAL_QUALITY = '19';
const QSV_EXTRA_HW_FRAMES = '8';
const NVENC_CQ = '19';
const SOFTWARE_CRF = '19';
const SOFTWARE_ENCODER_THREADS = '2';
const DEFAULT_VBV_RATE_MULTIPLIER = 1;
const BASE_CANVAS_WIDTH = 1280;
const BASE_CANVAS_HEIGHT = 720;
const BASE_CANVAS_PIXELS = BASE_CANVAS_WIDTH * BASE_CANVAS_HEIGHT;
const BASE_MAX_VIDEO_BITRATE_KBPS = 3500;
const BASE_V4L2_VIDEO_BITRATE_KBPS = 3000;
const DEFAULT_VIDEO_COLOR_RANGE = 'tv';
const DEFAULT_VIDEO_COLOR_SPACE = 'bt709';
const HD_BT709_COLORSPACE_PREFIX = "colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\\,1280)+gte(h\\,720)',";
const SCALE_BT709_TV_OPTIONS = ':out_color_matrix=bt709:out_range=tv';
const SNAPSHOT_SWS_ACCURATE_FLAGS = 'lanczos+accurate_rnd+full_chroma_int';
const SNAPSHOT_DECODE_COLOR_TAIL =
  ':in_range=pc:out_range=pc,format=yuv420p,' +
  'setparams=range=pc:colorspace=bt470bg:color_primaries=bt709:color_trc=bt709,' +
  'colorspace=all=bt709:range=tv:dither=none';
const SNAPSHOT_JPEG_COLOR_FILTER =
  'colorspace=space=bt470bg:primaries=bt709:trc=bt709:range=pc:iall=bt709:irange=tv:dither=none,format=yuvj420p';
const X264_VFR_PARAMS = 'force-cfr=0';
const DEC_PCM_PTS_FILTER = 'asetpts=N/(SR*10)/TB';

/**
 * Resolves VBV rate-multiplier and pixel-area scaling factors for software and CFR hardware H.264 encoders.
 *
 * @param {number|{ rateMultiplier?: number, width?: number, height?: number }} [vbvOpts] - VBV rate/resolution options.
 * @returns {{ rateScale: number, resScale: number }}
 */
function resolveVbvScales(vbvOpts = DEFAULT_VBV_RATE_MULTIPLIER) {
  const isObj = typeof vbvOpts === 'object' && vbvOpts !== null;
  const rawRate = isObj ? Number(vbvOpts.rateMultiplier ?? DEFAULT_VBV_RATE_MULTIPLIER) : Number(vbvOpts);
  const rateScale = Number.isFinite(rawRate) && rawRate >= 1 ? Math.round(rawRate) : DEFAULT_VBV_RATE_MULTIPLIER;
  const width = (isObj ? Number(vbvOpts.width) : 0) || W;
  const height = (isObj ? Number(vbvOpts.height) : 0) || H;
  const resScale = Math.max(1, (width * height) / BASE_CANVAS_PIXELS);
  return {rateScale, resScale};
}

/**
 * Fluent builder for constructing immutable FFmpeg CLI argument arrays across encoder, decoder, and snapshot modules.
 */
class FfmpegArgsBuilder {
  constructor() {
    /** @type {string[]} */
    this._args = [];
  }

  /**
   * Prepends -hide_banner and -loglevel <level>.
   *
   * @param {string} [logLevel='error'] - FFmpeg log level.
   * @returns {this}
   */
  hideBanner(logLevel = 'error') {
    return this.flag('-hide_banner').option('-loglevel', String(logLevel));
  }

  /**
   * Caps FFmpeg simple and complex filtergraph worker pools to a single thread so multi-core hosts
   * do not spawn dozens of idle filter threads per persistent camera process.
   *
   * @returns {this}
   */
  withSingleFilterThreads() {
    this._args.push(
      '-filter_threads',
      FFMPEG_SINGLE_FILTER_THREAD,
      '-filter_complex_threads',
      FFMPEG_SINGLE_FILTER_THREAD
    );
    return this;
  }

  /**
   * Appends VA-API or Quick Sync hardware device initialization flags when applicable.
   *
   * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
   * @param {string} [hwDevice=HWACCEL_DEVICE] - Render node path.
   * @returns {this}
   */
  withHwDevice(hwMode, hwDevice = HWACCEL_DEVICE) {
    switch (hwMode) {
      case HWACCEL_MODES.VAAPI:
        this._args.push('-init_hw_device', 'vaapi=va:' + hwDevice, '-filter_hw_device', 'va');
        break;
      case HWACCEL_MODES.QSV:
        this._args.push('-init_hw_device', 'qsv=hw:' + hwDevice, '-filter_hw_device', 'hw');
        break;
      default:
        break;
    }
    return this;
  }

  /**
   * Appends raw YUV420p stdin (`pipe:0`) video input flags.
   *
   * @param {{
   *   probesize?: string|number,
   *   analyzeduration?: string|number,
   *   wallclockTimestamps?: boolean,
   *   threadQueueSize?: string|number,
   *   framerate?: string|number,
   *   colorRange?: string,
   *   colorSpace?: string,
   *   width?: number,
   *   height?: number,
   * }} [opts={}] - Raw YUV420p input options.
   * @returns {this}
   */
  withRawYuvInput(opts = {}) {
    if (opts.probesize !== undefined && opts.probesize !== null && opts.probesize !== '') {
      this._args.push('-probesize', String(opts.probesize));
    }
    if (opts.analyzeduration !== undefined && opts.analyzeduration !== null && opts.analyzeduration !== '') {
      this._args.push('-analyzeduration', String(opts.analyzeduration));
    }
    if (opts.wallclockTimestamps) {
      this._args.push('-use_wallclock_as_timestamps', WALLCLOCK_TIMESTAMPS_ENABLED);
    }
    if (opts.threadQueueSize !== undefined && opts.threadQueueSize !== null && opts.threadQueueSize !== '') {
      this._args.push('-thread_queue_size', String(opts.threadQueueSize));
    }
    const width = opts.width ?? W;
    const height = opts.height ?? H;
    this._args.push('-f', 'rawvideo');
    if (opts.framerate !== undefined && opts.framerate !== null && opts.framerate !== '') {
      this._args.push('-framerate', String(opts.framerate));
    }
    this._args.push('-pix_fmt', 'yuv420p');
    if (opts.colorRange) {
      this._args.push('-color_range', String(opts.colorRange));
    }
    if (opts.colorSpace) {
      const cs = String(opts.colorSpace);
      this._args.push('-colorspace', cs, '-color_primaries', cs, '-color_trc', cs);
    }
    this._args.push('-s', width + 'x' + height, '-i', 'pipe:0');
    return this;
  }

  /**
   * Appends mono s16le PCM audio pipe (`pipe:3`) input and A/V stream mappings when audio is enabled.
   *
   * @param {boolean} enabled - Whether audio pipe input is enabled.
   * @param {{
   *   probesize?: string|number,
   *   analyzeduration?: string|number,
   *   sampleRate?: number,
   *   threadQueueSize?: string|number,
   * }} [opts={}] - Audio pipe options.
   * @returns {this}
   */
  withSilentOrPipeAudioInput(enabled, opts = {}) {
    if (!enabled) {
      return this;
    }
    if (opts.probesize !== undefined && opts.probesize !== null && opts.probesize !== '') {
      this._args.push('-probesize', String(opts.probesize));
    }
    if (opts.analyzeduration !== undefined && opts.analyzeduration !== null && opts.analyzeduration !== '') {
      this._args.push('-analyzeduration', String(opts.analyzeduration));
    }
    const sampleRate = opts.sampleRate ?? RATE;
    const threadQueueSize = opts.threadQueueSize ?? DEFAULT_AUDIO_PIPE_QUEUE_SIZE;
    this._args.push(
      '-use_wallclock_as_timestamps',
      WALLCLOCK_TIMESTAMPS_ENABLED,
      '-thread_queue_size',
      String(threadQueueSize),
      '-f',
      's16le',
      '-ar',
      String(sampleRate),
      '-ac',
      MONO_AUDIO_CHANNELS,
      '-i',
      'pipe:3',
      '-map',
      '0:v',
      '-map',
      '1:a'
    );
    return this;
  }

  /**
   * Appends H.264 encoder filter/codec flags for VA-API, QSV, NVENC, V4L2 M2M, or software libx264.
   *
   * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
   * @param {string|number} gop - Keyframe interval (GOP size).
   * @param {number|{ rateMultiplier?: number, width?: number, height?: number }} [vbvOpts=DEFAULT_VBV_RATE_MULTIPLIER]
   *   - Rawvideo timebase over-sampling factor and optional canvas dimensions for VBV scaling.
   * @returns {this}
   */
  withH264Codec(hwMode, gop, vbvOpts = DEFAULT_VBV_RATE_MULTIPLIER) {
    const gopStr = String(gop);
    const {rateScale, resScale} = resolveVbvScales(vbvOpts);
    const swMaxVideoBitrate = Math.round(BASE_MAX_VIDEO_BITRATE_KBPS * resScale) + 'k';
    const videoBufsize = swMaxVideoBitrate;
    const hwMaxVideoBitrate = Math.round(BASE_MAX_VIDEO_BITRATE_KBPS * resScale * rateScale) + 'k';
    const v4l2VideoBitrate = Math.round(BASE_V4L2_VIDEO_BITRATE_KBPS * resScale * rateScale) + 'k';
    switch (hwMode) {
      case HWACCEL_MODES.VAAPI:
        this._args.push(
          '-vf',
          'format=nv12,hwupload',
          '-c:v',
          'h264_vaapi',
          '-async_depth',
          VAAPI_ASYNC_DEPTH,
          '-bf',
          '0',
          '-qp',
          VAAPI_QP,
          '-g',
          gopStr
        );
        break;
      case HWACCEL_MODES.QSV:
        this._args.push(
          '-vf',
          'format=nv12,hwupload=extra_hw_frames=' + QSV_EXTRA_HW_FRAMES,
          '-c:v',
          'h264_qsv',
          '-bf',
          '0',
          '-global_quality',
          QSV_GLOBAL_QUALITY,
          '-maxrate',
          hwMaxVideoBitrate,
          '-bufsize',
          videoBufsize,
          '-g',
          gopStr
        );
        break;
      case HWACCEL_MODES.NVENC:
        this._args.push(
          '-c:v',
          'h264_nvenc',
          '-preset',
          'p3',
          '-tune',
          'ull',
          '-pix_fmt',
          'yuv420p',
          '-cq',
          NVENC_CQ,
          '-maxrate',
          hwMaxVideoBitrate,
          '-bufsize',
          videoBufsize,
          '-g',
          gopStr
        );
        break;
      case HWACCEL_MODES.V4L2M2M:
        this._args.push('-c:v', 'h264_v4l2m2m', '-pix_fmt', 'yuv420p', '-b:v', v4l2VideoBitrate, '-g', gopStr);
        break;
      default:
        this._args.push(
          '-c:v',
          'libx264',
          '-threads',
          SOFTWARE_ENCODER_THREADS,
          '-preset',
          'veryfast',
          '-tune',
          'zerolatency',
          '-pix_fmt',
          'yuv420p',
          '-crf',
          SOFTWARE_CRF,
          '-maxrate',
          swMaxVideoBitrate,
          '-bufsize',
          videoBufsize,
          '-x264-params',
          X264_VFR_PARAMS,
          '-g',
          gopStr
        );
        break;
    }
    this._args.push(
      '-color_range',
      DEFAULT_VIDEO_COLOR_RANGE,
      '-colorspace',
      DEFAULT_VIDEO_COLOR_SPACE,
      '-color_primaries',
      DEFAULT_VIDEO_COLOR_SPACE,
      '-color_trc',
      DEFAULT_VIDEO_COLOR_SPACE
    );
    return this;
  }

  /**
   * Appends single-frame Lanczos-scaled raw YUV420p stdout (`pipe:1`) output flags for snapshot decoding.
   *
   * @param {{ width?: number, height?: number }} [opts={}] - Target output dimensions.
   * @returns {this}
   */
  withSingleFrameScaledYuvOutput(opts = {}) {
    const width = opts.width ?? W;
    const height = opts.height ?? H;
    this._args.push(
      '-vf',
      'scale=' + width + ':' + height + ':flags=' + SNAPSHOT_SWS_ACCURATE_FLAGS + SNAPSHOT_DECODE_COLOR_TAIL,
      '-pix_fmt',
      'yuv420p',
      '-frames:v',
      SINGLE_VIDEO_FRAME,
      '-f',
      'rawvideo',
      'pipe:1'
    );
    return this;
  }

  /**
   * Appends single-frame high-quality JPEG file output flags for snapshot encoding, converting
   * limited-range BT.709 YUV420p into standard full-range BT.601 JFIF YUVJ420p so both on-disk
   * JPEGs and save/load round-trips stay symmetric with withSingleFrameScaledYuvOutput.
   *
   * @param {string} targetFile - Destination JPEG path.
   * @param {{ threads?: string|number, quality?: string|number }} [opts={}] - JPEG output options.
   * @returns {this}
   */
  withSingleFrameJpegOutput(targetFile, opts = {}) {
    const threads = opts.threads ?? DEFAULT_SNAPSHOT_THREADS;
    const quality = opts.quality ?? DEFAULT_JPEG_QUALITY;
    this._args.push(
      '-vf',
      SNAPSHOT_JPEG_COLOR_FILTER,
      '-threads',
      String(threads),
      '-frames:v',
      SINGLE_VIDEO_FRAME,
      '-q:v',
      String(quality),
      String(targetFile)
    );
    return this;
  }

  /**
   * Appends low-latency stream demuxing flags (-fflags +genpts -flags low_delay).
   * Avoids +nobuffer so avformat_find_stream_info retains initial probed keyframe packets (Frame 0).
   *
   * @returns {this}
   */
  withLowLatencyFlags() {
    this._args.push('-fflags', '+genpts', '-flags', 'low_delay');
    return this;
  }

  /**
   * Appends raw YUV420p stdout video output flags (-pix_fmt yuv420p -fps_mode passthrough -f rawvideo pipe:1).
   *
   * @returns {this}
   */
  withRawYuvOutput() {
    this._args.push('-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1');
    return this;
  }

  /**
   * Appends s16le mono PCM audio output pipe arguments when audio is enabled.
   * Uses asetpts=N/(SR*10)/TB so s16le output receives strictly monotonic sample-counted
   * timestamps without aresample=async=1 dropping burst-transferred backfill samples and
   * without FFmpeg's muxer scheduler stalling pipe:3 -> pipe:4 audio when pipe:1 rawvideo
   * is paused at the backpressure high watermark.
   *
   * @param {boolean} enabled - Whether audio output is enabled.
   * @param {string} mapSpec - Input audio stream map specifier ('1:a' or '0:a:0?').
   * @param {number} sampleRate - Output sample rate in Hz.
   * @returns {this}
   */
  withS16leAudioOutput(enabled, mapSpec, sampleRate) {
    if (enabled) {
      this._args.push(
        '-map',
        mapSpec,
        '-af',
        DEC_PCM_PTS_FILTER,
        '-ar',
        String(sampleRate),
        '-ac',
        '1',
        '-f',
        's16le',
        'pipe:4'
      );
    }
    return this;
  }

  /**
   * Appends a single CLI flag without value (e.g. '-an' or '-y').
   *
   * @param {string} flagName - CLI flag.
   * @returns {this}
   */
  flag(flagName) {
    this._args.push(String(flagName));
    return this;
  }

  /**
   * Appends a CLI key-value option pair.
   *
   * @param {string} key - Option flag (e.g. '-f').
   * @param {string|number} value - Option value.
   * @returns {this}
   */
  option(key, value) {
    this._args.push(String(key), String(value));
    return this;
  }

  /**
   * Appends one or more raw CLI tokens.
   *
   * @param {...(string|number)} items - Tokens to append.
   * @returns {this}
   */
  append(...items) {
    for (const item of items) {
      this._args.push(String(item));
    }
    return this;
  }

  /**
   * Appends the final output target URI or pipe specifier.
   *
   * @param {string} target - Output path, URL, or pipe.
   * @returns {this}
   */
  output(target) {
    this._args.push(String(target));
    return this;
  }

  /**
   * Returns a frozen copy of the constructed FFmpeg CLI argument array.
   *
   * @returns {ReadonlyArray<string>}
   */
  build() {
    return Object.freeze([...this._args]);
  }

  /**
   * Attaches a bounded rolling stderr tail listener to an FFmpeg child process.
   *
   * @param {import("child_process").ChildProcess} proc - Spawned FFmpeg child process.
   * @param {number} [maxChars=STDERR_TAIL_MAX_CHARS] - Maximum tail buffer characters.
   * @returns {{ getRaw: () => string, getSummary: () => string, getLastLine: () => string }}
   */
  static attachStderrTailCollector(proc, maxChars = STDERR_TAIL_MAX_CHARS) {
    let stderrWindow = '';
    if (proc && proc.stderr) {
      proc.stderr.on('data', (stderrChunk) => {
        const combined = stderrWindow + String(stderrChunk);
        stderrWindow = combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
      });
    }
    return Object.freeze({
      getRaw: () => stderrWindow,
      getSummary: () => extractFfmpegStderrLines(stderrWindow).join(' | '),
      getLastLine: () => extractFfmpegStderrLines(stderrWindow).pop() || 'no stderr output',
    });
  }
}

module.exports = {
  DEFAULT_VIDEO_COLOR_RANGE,
  DEFAULT_VIDEO_COLOR_SPACE,
  HD_BT709_COLORSPACE_PREFIX,
  SCALE_BT709_TV_OPTIONS,
  FfmpegArgsBuilder,
};
