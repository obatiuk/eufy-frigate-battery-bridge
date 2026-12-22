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

const {STDERR_TAIL_MAX_CHARS, HWACCEL_MODES, HWACCEL_DEVICE, W, H, LIVE_FPS, RATE} = require('./config');
const {extractFfmpegStderrLines} = require('./logger');

const FFMPEG_SINGLE_FILTER_THREAD = '1';
const SINGLE_VIDEO_FRAME = '1';
const WALLCLOCK_TIMESTAMPS_ENABLED = '1';
const MONO_CHANNEL_LAYOUT = 'mono';
const DEFAULT_AUDIO_PIPE_QUEUE_SIZE = '8';
const DEFAULT_SNAPSHOT_THREADS = '1';
const DEFAULT_JPEG_QUALITY = '2';
const VAAPI_FALLBACK_QP = '24';
const VAAPI_RC_MODE_VBR = 'VBR';
const VAAPI_ASYNC_DEPTH = '1';
const QSV_GLOBAL_QUALITY = '19';
const QSV_EXTRA_HW_FRAMES = '8';
const NVENC_CQ = '19';
const SOFTWARE_CRF = '19';
const SOFTWARE_ENCODER_THREADS = '2';
const CFR_FPS_MODE = 'cfr';
const BASE_CANVAS_WIDTH = 1280;
const BASE_CANVAS_HEIGHT = 720;
const BASE_CANVAS_PIXELS = BASE_CANVAS_WIDTH * BASE_CANVAS_HEIGHT;
const BASE_VAAPI_TARGET_BITRATE_KBPS = 2500;
const BASE_MAX_VIDEO_BITRATE_KBPS = 3500;
const BASE_V4L2_VIDEO_BITRATE_KBPS = 3000;
const DEFAULT_VIDEO_COLOR_RANGE = 'tv';
const DEFAULT_VIDEO_COLOR_SPACE = 'bt709';
const SCALE_BT709_TV_OPTIONS = ':out_color_matrix=bt709:out_range=tv';
const SNAPSHOT_SWS_ACCURATE_FLAGS = 'lanczos+accurate_rnd+full_chroma_int';
const SNAPSHOT_DECODE_COLOR_TAIL =
  ':in_range=pc:out_range=pc,format=yuv420p,' +
  'setparams=range=pc:colorspace=bt470bg:color_primaries=bt709:color_trc=bt709,' +
  'colorspace=all=bt709:range=tv:dither=none';
const SNAPSHOT_JPEG_COLOR_FILTER =
  'colorspace=space=bt470bg:primaries=bt709:trc=bt709:range=pc:iall=bt709:irange=tv:dither=none,format=yuvj420p';
const DEC_PCM_PTS_FILTER = 'asetpts=N/(SR*10)/TB';

/**
 * Builds the `settb` + monotonic `setpts` filter prefix that snaps wallclock `rawvideo` frames onto a `1 / fps`
 * CFR grid while advancing sub-tick arrivals by `+1` tick instead of colliding or dropping.
 *
 * @param {number} fps - Target CFR output frame rate.
 * @returns {string}
 */
function buildCfrGridSnapFilter(fps) {
  const fpsStr = String(fps);
  return (
    'settb=1/' +
    fpsStr +
    ",setpts='if(eq(N,0),st(0,0),st(0,max(ld(0)+1,floor((PTS-STARTPTS)*TB*" +
    fpsStr +
    "+0.25))))'"
  );
}

/**
 * Resolves the canvas pixel-area VBV scaling factor relative to 1280x720 (`>= 1`).
 *
 * @param {{ width?: number, height?: number }} [vbvOpts={}] - Optional canvas dimensions for VBV scaling.
 * @returns {{ resScale: number }}
 */
function resolveVbvScales(vbvOpts = {}) {
  const isObj = typeof vbvOpts === 'object' && vbvOpts !== null;
  const width = (isObj ? Number(vbvOpts.width) : 0) || W;
  const height = (isObj ? Number(vbvOpts.height) : 0) || H;
  const resScale = Math.max(1, (width * height) / BASE_CANVAS_PIXELS);
  return {resScale};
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
   * Attaches a bounded rolling stderr tail listener to an FFmpeg child process.
   *
   * @param {import("node:child_process").ChildProcess} proc - Spawned FFmpeg child process.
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
      '-thread_queue_size',
      String(threadQueueSize),
      '-f',
      's16le',
      '-ar',
      String(sampleRate),
      '-ch_layout',
      MONO_CHANNEL_LAYOUT,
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
   * Appends 15 fps CFR grid-snap H.264 encoder filter/codec flags for VA-API, QSV, NVENC, V4L2 M2M, or libx264.
   *
   * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
   * @param {string|number} gop - Keyframe interval (GOP size).
   * @param {{
   *   width?: number,
   *   height?: number,
   *   fps?: number,
   *   vaapiCqpFallback?: boolean,
   * }} [codecOpts={}] - Optional canvas dimensions, target CFR frame rate, and VA-API Constant QP fallback flag.
   * @returns {this}
   */
  withH264Codec(hwMode, gop, codecOpts = {}) {
    const gopStr = String(gop);
    const isObj = typeof codecOpts === 'object' && codecOpts !== null;
    const targetFps = (isObj && typeof codecOpts.fps === 'number' && codecOpts.fps > 0 ? codecOpts.fps : 0) || LIVE_FPS;
    const vaapiCqpFallback = Boolean(isObj && codecOpts.vaapiCqpFallback);
    const gridSnap = buildCfrGridSnapFilter(targetFps);
    const {resScale} = resolveVbvScales(isObj ? codecOpts : {});
    const maxVideoBitrate = Math.round(BASE_MAX_VIDEO_BITRATE_KBPS * resScale) + 'k';
    const videoBufsize = maxVideoBitrate;
    const vaapiTargetBitrate = Math.round(BASE_VAAPI_TARGET_BITRATE_KBPS * resScale) + 'k';
    const v4l2VideoBitrate = Math.round(BASE_V4L2_VIDEO_BITRATE_KBPS * resScale) + 'k';
    switch (hwMode) {
      case HWACCEL_MODES.VAAPI:
        this._args.push(
          '-vf',
          gridSnap + ',format=nv12,hwupload',
          '-c:v',
          'h264_vaapi',
          '-async_depth',
          VAAPI_ASYNC_DEPTH,
          '-bf',
          '0'
        );
        if (vaapiCqpFallback) {
          this._args.push('-qp', VAAPI_FALLBACK_QP, '-g', gopStr);
        } else {
          this._args.push(
            '-rc_mode',
            VAAPI_RC_MODE_VBR,
            '-b:v',
            vaapiTargetBitrate,
            '-maxrate',
            maxVideoBitrate,
            '-bufsize',
            videoBufsize,
            '-g',
            gopStr
          );
        }
        break;
      case HWACCEL_MODES.QSV:
        this._args.push(
          '-vf',
          gridSnap + ',format=nv12,hwupload=extra_hw_frames=' + QSV_EXTRA_HW_FRAMES,
          '-c:v',
          'h264_qsv',
          '-bf',
          '0',
          '-global_quality',
          QSV_GLOBAL_QUALITY,
          '-maxrate',
          maxVideoBitrate,
          '-bufsize',
          videoBufsize,
          '-g',
          gopStr
        );
        break;
      case HWACCEL_MODES.NVENC:
        this._args.push(
          '-vf',
          gridSnap,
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
          maxVideoBitrate,
          '-bufsize',
          videoBufsize,
          '-g',
          gopStr
        );
        break;
      case HWACCEL_MODES.V4L2M2M:
        this._args.push(
          '-vf',
          gridSnap,
          '-c:v',
          'h264_v4l2m2m',
          '-pix_fmt',
          'yuv420p',
          '-b:v',
          v4l2VideoBitrate,
          '-g',
          gopStr
        );
        break;
      default:
        this._args.push(
          '-vf',
          gridSnap,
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
          maxVideoBitrate,
          '-bufsize',
          videoBufsize,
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
      DEFAULT_VIDEO_COLOR_SPACE,
      '-r',
      String(targetFps),
      '-fps_mode',
      CFR_FPS_MODE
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
   * Appends low-latency stream demuxing flags (-fflags +genpts -flags low_delay), optionally
   * discarding corrupt packets/slices (-fflags +genpts+discardcorrupt ... -err_detect explode)
   * on video decoders so damaged mid-GOP P-slices are dropped instead of smeared across frames.
   * Avoids +nobuffer so avformat_find_stream_info retains initial probed keyframe packets (Frame 0).
   *
   * @param {{ discardCorrupt?: boolean }} [opts={}] - Optional corrupt-slice discard flag.
   * @returns {this}
   */
  withLowLatencyFlags(opts = {}) {
    if (opts && opts.discardCorrupt) {
      this._args.push('-fflags', '+genpts+discardcorrupt', '-flags', 'low_delay', '-err_detect', 'explode');
      return this;
    }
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
}

module.exports = {
  DEFAULT_VIDEO_COLOR_RANGE,
  DEFAULT_VIDEO_COLOR_SPACE,
  SCALE_BT709_TV_OPTIONS,
  FfmpegArgsBuilder,
};
