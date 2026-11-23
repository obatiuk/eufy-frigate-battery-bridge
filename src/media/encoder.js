// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Persistent per-camera FFmpeg RTSP encoder, drain-aware frame pipe,
 * hardware acceleration fallback, and continuous A/V tickers.
 */
'use strict';

const {spawn} = require('node:child_process');
const {
  cfg,
  W,
  H,
  LIVE_FPS,
  IDLE_FPS,
  AUDIO,
  RATE,
  AUDIO_TICK,
  AUDIO_CHUNK,
  SILENCE,
  SHORT_KEYFRAME_BURST_MS,
  STDERR_TAIL_MAX_CHARS,
  HWACCEL_MODES,
  ACTIVE_HWACCEL,
  HWACCEL_DEVICE,
} = require('../config');
const {log, formatErrorMessage} = require('../logger');
const {renderLiveFrameWithCard} = require('../overlay/card-renderer');
const {FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} Camera */

const DOWNLOAD_PACE_LEAD_MS = 4;
const FRESH_FRAME_MAX_AGE_MS = 2000;
const LIVE_HEARTBEAT_WRITE_MS = 500;
const ENCODER_WEDGED_TIMEOUT_MS = 10000;
const HWACCEL_FAIL_WINDOW_MS = 5000;
const HWACCEL_FALLBACK_RESTART_MS = 1000;
const ENCODER_DROP_MIN_UPTIME_MS = 10000;
const ENCODER_RESTART_DELAY_MS = 3000;
const ENCODER_MAX_RESTART_DELAY_MS = 30000;
const OFFLINE_SNAPSHOT_SEED_MS = 6000;
const OFFLINE_SNAPSHOT_MAX_WAIT_MS = 30000;
const MS_PER_SECOND = 1000;
const WRITE_STATE_COMBINATIONS = 8;
const WRITE_LIVE_BIT = 4;
const WRITE_CHANGED_BIT = 2;
const WRITE_BURST_BIT = 1;
const WRITE_OPTS_BY_MASK = Object.freeze(
  Array.from({length: WRITE_STATE_COMBINATIONS}, (_, mask) =>
    Object.freeze({
      isLive: Boolean(mask & WRITE_LIVE_BIT),
      stateChanged: Boolean(mask & WRITE_CHANGED_BIT),
      inBurst: Boolean(mask & WRITE_BURST_BIT),
      liveFps: LIVE_FPS,
      idleFps: IDLE_FPS,
      downloadPaceLeadMs: DOWNLOAD_PACE_LEAD_MS,
      liveHeartbeatWriteMs: LIVE_HEARTBEAT_WRITE_MS,
    })
  )
);
const HWACCEL_FAILURE_STDERR_REGEX = new RegExp(
  [
    'vaapi',
    'qsv',
    'nvenc',
    'v4l2m2m',
    'hwupload',
    'init_hw_device',
    '/dev/dri',
    'libva',
    'cuda',
    '\\bmfx\\b',
    'AVHW(?:Device|Frames)Context',
    'Device creation failed',
    'Function not implemented',
  ].join('|'),
  'i'
);
const MIN_GOP_FRAMES = 4;
const VAAPI_QP = '18';
const VAAPI_ASYNC_DEPTH = '1';
const QSV_GLOBAL_QUALITY = '19';
const QSV_EXTRA_HW_FRAMES = '8';
const NVENC_CQ = '19';
const SOFTWARE_CRF = '19';
const SOFTWARE_ENCODER_THREADS = '2';
const MAX_VIDEO_BITRATE = '3500k';
const VIDEO_BUFSIZE = '3500k';
const V4L2_VIDEO_BITRATE = '3000k';
const AUDIO_BITRATE = '32k';
const RAWVIDEO_THREAD_QUEUE_SIZE = '2';
const AUDIO_PIPE_THREAD_QUEUE_SIZE = '8';

let onEncoderDropCallback = null;
let isShuttingDownFn = () => false;
/** @type {typeof spawn} */
let encoderSpawnFn = spawn;
/** @type {WeakMap<Camera, { failures: number, retryTimer: ReturnType<typeof setTimeout> | null }>} */
const encoderRetryStateByCam = new WeakMap();

/**
 * Registers lifecycle callbacks used by the encoder manager when an established
 * encoder process exits or when checking shutdown state.
 *
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   onEncoderDrop?: () => void,
 *   spawn?: typeof spawn | null
 * }} [hooks={}] - Lifecycle hooks.
 */
function configureEncoderHooks(hooks = {}) {
  if (typeof hooks.isShuttingDown === 'function') {
    isShuttingDownFn = hooks.isShuttingDown;
  }
  if (typeof hooks.onEncoderDrop === 'function') {
    onEncoderDropCallback = hooks.onEncoderDrop;
  }
  if (hooks.spawn === null) {
    encoderSpawnFn = spawn;
  } else if (typeof hooks.spawn === 'function') {
    encoderSpawnFn = hooks.spawn;
  }
}

/**
 * Returns or initializes the per-camera encoder spawn retry backoff state.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {{ failures: number, retryTimer: ReturnType<typeof setTimeout> | null }}
 */
function getEncoderRetryState(cam) {
  let state = encoderRetryStateByCam.get(cam);
  if (!state) {
    state = {failures: 0, retryTimer: null};
    encoderRetryStateByCam.set(cam, state);
  }
  return state;
}

/**
 * Clears any pending encoder restart backoff timer for a camera.
 *
 * @param {Camera} cam - Camera state object.
 */
function clearEncoderRetryTimer(cam) {
  const state = encoderRetryStateByCam.get(cam);
  if (state && state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

/**
 * Computes the exponential backoff delay and schedules an encoder restart timer.
 *
 * @param {Camera} cam - Camera state object.
 * @param {boolean} resetBackoff - True when the encoder ran healthily past ENCODER_DROP_MIN_UPTIME_MS.
 * @returns {number} Scheduled restart delay in milliseconds.
 */
function scheduleEncoderRestartBackoff(cam, resetBackoff) {
  const state = getEncoderRetryState(cam);
  clearEncoderRetryTimer(cam);
  if (resetBackoff) {
    state.failures = 0;
  }
  const delayMs = Math.min(ENCODER_MAX_RESTART_DELAY_MS, ENCODER_RESTART_DELAY_MS * 2 ** state.failures);
  state.failures++;
  const timer = setTimeout(() => {
    state.retryTimer = null;
    if (!cam.hasEncoderProcess() && !isShuttingDownFn()) {
      startEncoder(cam, cam.isSeedingOfflineSnapshot());
    }
  }, delayMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  state.retryTimer = timer;
  return delayMs;
}

/**
 * Advances the buffered download frame queue by one frame at LIVE_FPS pacing when a camera
 * is replaying a post-event HomeBase clip download.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceDownloadPlaybackFrame(cam, now) {
  const frameIntervalMs = Math.floor(MS_PER_SECOND / LIVE_FPS) - DOWNLOAD_PACE_LEAD_MS;
  cam.consumeNextDownloadFrame(now, frameIntervalMs, true);
}

/**
 * Advances the buffered live burst frame queue by one frame at LIVE_FPS pacing when a live
 * RTSP or P2P stream delivers multi-frame Wi-Fi/TCP bursts.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceLivePlaybackFrame(cam, now) {
  const frameIntervalMs = Math.floor(MS_PER_SECOND / LIVE_FPS) - DOWNLOAD_PACE_LEAD_MS;
  cam.consumeNextLiveFrame(now, frameIntervalMs, true);
}

/**
 * Selects the source YUV420p frame buffer to feed to the camera's encoder (raw live video,
 * clean snapshot fallback, waking card, busy card, or asleep card).
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {{ frame: Uint8Array, isLive: boolean }}
 */
function selectEncoderFrame(cam, now) {
  return cam.selectEncoderFrame(now, FRESH_FRAME_MAX_AGE_MS);
}

/**
 * Maps `(isLive, stateChanged, inBurst)` booleans to a pre-frozen encoder write options entry.
 *
 * @param {boolean} isLive - Whether the selected frame is live video.
 * @param {boolean} stateChanged - Whether the source frame reference changed.
 * @param {boolean} inBurst - Whether the camera is in a keyframe burst window.
 * @returns {Readonly<{
 *   isLive: boolean,
 *   stateChanged: boolean,
 *   inBurst: boolean,
 *   liveFps: number,
 *   idleFps: number,
 *   downloadPaceLeadMs: number,
 *   liveHeartbeatWriteMs: number,
 * }>}
 */
function getWriteOptsForFlags(isLive, stateChanged, inBurst) {
  const mask = (isLive ? WRITE_LIVE_BIT : 0) | (stateChanged ? WRITE_CHANGED_BIT : 0) | (inBurst ? WRITE_BURST_BIT : 0);
  return WRITE_OPTS_BY_MASK[mask];
}

/**
 * Determines whether a frame should be written to the FFmpeg encoder stdin on the current tick.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number|boolean} nowOrIsLive - Current epoch timestamp in ms (or legacy AT-18 `isLive` boolean).
 * @param {{ isLive: boolean, stateChanged: boolean, inBurst: boolean }|boolean} state - Selected frame state flags.
 * @returns {boolean}
 */
function shouldWriteEncoderFrame(cam, nowOrIsLive, state) {
  if (typeof nowOrIsLive === 'boolean') {
    const opts = getWriteOptsForFlags(nowOrIsLive, Boolean(state), Boolean(arguments[3]));
    return cam.shouldWriteEncoderFrame(Number(arguments[4]), opts);
  }
  const flags = /** @type {Record<string, *>} */ (state);
  const opts =
    'liveFps' in flags
      ? flags
      : getWriteOptsForFlags(Boolean(flags.isLive), Boolean(flags.stateChanged), Boolean(flags.inBurst));
  return cam.shouldWriteEncoderFrame(nowOrIsLive, opts);
}

/**
 * Pushes the appropriate video frame to a camera's persistent FFmpeg encoder stdin.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function pushFrameToEncoder(cam, now = Date.now()) {
  if (!cam.hasWritableEncoderStdin()) {
    return;
  }
  if (cam.isEncoderStdinBackpressured()) {
    if (cam.isEncoderWedged(now, ENCODER_WEDGED_TIMEOUT_MS)) {
      log.error(
        cam,
        'encoder stdin wedged for >10s (initiator=bridge-watchdog, reason=encoder_stdin_backpressure), ' +
          'killing encoder process'
      );
      cam.killWedgedEncoder();
    }
    return;
  }

  advanceDownloadPlaybackFrame(cam, now);
  advanceLivePlaybackFrame(cam, now);
  const {frame, isLive} = selectEncoderFrame(cam, now);
  const stateChanged = cam.hasEncoderSourceChanged(frame);
  if (stateChanged && !isLive) {
    cam.triggerKeyframeBurst(now, SHORT_KEYFRAME_BURST_MS);
  }
  const inBurst = cam.isInKeyframeBurst(now);

  if (shouldWriteEncoderFrame(cam, now, getWriteOptsForFlags(isLive, stateChanged, inBurst))) {
    const outFrame = (isLive || cam.hasDynamicDebugCard()) && frame ? renderLiveFrameWithCard(cam, frame, now) : frame;
    cam.writeEncoderVideoFrame(outFrame, frame, now);
  }
}

/**
 * Builds the video encoder codec arguments for the requested hardware acceleration mode.
 *
 * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @param {string} gop - Keyframe interval (GOP size) string.
 * @returns {readonly string[]}
 */
function buildVideoCodecArgs(hwMode, gop) {
  switch (hwMode) {
    case HWACCEL_MODES.VAAPI:
      return Object.freeze([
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
        gop,
      ]);
    case HWACCEL_MODES.QSV:
      return Object.freeze([
        '-vf',
        'format=nv12,hwupload=extra_hw_frames=' + QSV_EXTRA_HW_FRAMES,
        '-c:v',
        'h264_qsv',
        '-bf',
        '0',
        '-global_quality',
        QSV_GLOBAL_QUALITY,
        '-maxrate',
        MAX_VIDEO_BITRATE,
        '-bufsize',
        VIDEO_BUFSIZE,
        '-g',
        gop,
      ]);
    case HWACCEL_MODES.NVENC:
      return Object.freeze([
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
        MAX_VIDEO_BITRATE,
        '-bufsize',
        VIDEO_BUFSIZE,
        '-g',
        gop,
      ]);
    case HWACCEL_MODES.V4L2M2M:
      return Object.freeze(['-c:v', 'h264_v4l2m2m', '-pix_fmt', 'yuv420p', '-b:v', V4L2_VIDEO_BITRATE, '-g', gop]);
    default:
      return Object.freeze([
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
        MAX_VIDEO_BITRATE,
        '-bufsize',
        VIDEO_BUFSIZE,
        '-g',
        gop,
      ]);
  }
}

/**
 * Builds the full FFmpeg CLI argument list for a camera's persistent RTSP encoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [hwMode=''] - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @returns {ReadonlyArray<string>}
 */
function buildEncoderArgs(cam, hwMode = '') {
  const gop = String(Math.max(MIN_GOP_FRAMES, LIVE_FPS));
  const builder = new FfmpegArgsBuilder().hideBanner('warning').withSingleFilterThreads();

  switch (hwMode) {
    case HWACCEL_MODES.VAAPI:
      builder.option('-init_hw_device', 'vaapi=va:' + HWACCEL_DEVICE).option('-filter_hw_device', 'va');
      break;
    case HWACCEL_MODES.QSV:
      builder.option('-init_hw_device', 'qsv=hw:' + HWACCEL_DEVICE).option('-filter_hw_device', 'hw');
      break;
    default:
      break;
  }

  builder
    .option('-use_wallclock_as_timestamps', '1')
    .option('-thread_queue_size', RAWVIDEO_THREAD_QUEUE_SIZE)
    .option('-f', 'rawvideo')
    .option('-pix_fmt', 'yuv420p')
    .option('-s', W + 'x' + H)
    .option('-i', 'pipe:0');

  if (AUDIO) {
    builder
      .option('-use_wallclock_as_timestamps', '1')
      .option('-thread_queue_size', AUDIO_PIPE_THREAD_QUEUE_SIZE)
      .option('-f', 's16le')
      .option('-ar', RATE)
      .option('-ac', '1')
      .option('-i', 'pipe:3')
      .option('-map', '0:v')
      .option('-map', '1:a');
  }

  builder.option('-fps_mode', 'passthrough').append(...buildVideoCodecArgs(hwMode, gop));

  if (AUDIO) {
    builder.option('-af', 'aresample=async=1').option('-c:a', 'aac').option('-b:a', AUDIO_BITRATE);
  }
  builder
    .option('-f', 'rtsp')
    .option('-rtsp_transport', 'tcp')
    .output(cfg.rtsp_publish_url.replace('{name}', () => cam.getName()));
  return builder.build();
}

/**
 * Stops a camera's persistent FFmpeg RTSP encoder when the camera is offline so go2rtc and
 * Frigate detect that the stream is offline and display Frigate's offline state.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {boolean} True if an active encoder process was stopped or newly marked paused for offline.
 */
function stopEncoder(cam) {
  clearEncoderRetryTimer(cam);
  const hadProcess = cam.hasEncoderProcess();
  if (hadProcess) {
    getEncoderRetryState(cam).failures = 0;
  }
  const stopped = cam.pauseEncoderForOffline();
  if (stopped) {
    const reason = cam.getOfflineReason() || 'offline';
    const msg = hadProcess
      ? 'stopping RTSP encoder because camera is offline (' + reason + ') so Frigate marks device offline'
      : 'camera is offline (' +
        reason +
        ') with no cached snapshot to seed; keeping RTSP encoder stopped so Frigate marks device offline';
    log.warn(cam, msg);
  }
  return stopped;
}

/**
 * Briefly runs an offline camera's RTSP encoder to push its cached snapshot frame to Frigate
 * (on bridge startup or Frigate reload) at 15 fps keyframe burst rate and then stops the encoder
 * so Frigate displays its offline state over the last available snapshot. Stops the encoder
 * immediately without seeding if sleep_screen is not "snapshot" or no cached snapshot exists.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} [seedDurationMs=OFFLINE_SNAPSHOT_MAX_WAIT_MS] - Max wait duration before stopping encoder.
 * @returns {'online'|'stopped'|'seeded'} Resulting offline snapshot seed action.
 */
function seedOfflineCameraSnapshot(cam, seedDurationMs = OFFLINE_SNAPSHOT_MAX_WAIT_MS) {
  if (!cam.isDeviceOffline()) {
    return 'online';
  }
  if (!cam.hasOfflineSnapshotToSeed()) {
    stopEncoder(cam);
    return 'stopped';
  }
  const now = Date.now();
  const waitMs = Math.max(1, Number(seedDurationMs) || OFFLINE_SNAPSHOT_MAX_WAIT_MS);
  if (!cam.hasEncoderProcess()) {
    startEncoder(cam, true);
  }
  cam.triggerKeyframeBurst(now, waitMs + SHORT_KEYFRAME_BURST_MS);
  pushFrameToEncoder(cam, now);
  cam.markEncoderStoppedForOffline();
  log.info(
    cam,
    'seeding cached snapshot to Frigate before stopping offline encoder (' + (cam.getOfflineReason() || 'offline') + ')'
  );
  cam.scheduleOfflineSeedStop(waitMs, () => {
    if (cam.isDeviceOffline() && !isShuttingDownFn()) {
      stopEncoder(cam);
    }
  });
  return 'seeded';
}

/**
 * Seeds cached snapshots for any offline cameras in cams that have a valid snapshot and
 * sleep_screen="snapshot" (used when Frigate recovers or reloads).
 *
 * @param {Camera[]} cams - Array of Camera instances.
 * @param {number} [seedDurationMs=OFFLINE_SNAPSHOT_MAX_WAIT_MS] - Max wait duration in milliseconds.
 */
function seedOfflineCameraSnapshots(cams, seedDurationMs = OFFLINE_SNAPSHOT_MAX_WAIT_MS) {
  if (!Array.isArray(cams)) {
    return;
  }
  for (const cam of cams) {
    if (cam && cam.isDeviceOffline() && cam.hasOfflineSnapshotToSeed()) {
      seedOfflineCameraSnapshot(cam, seedDurationMs);
    }
  }
}

/**
 * Spawns the persistent FFmpeg encoder process for a camera.
 *
 * @param {Camera} cam - Camera state object.
 * @param {boolean} [allowOfflineSeed=false] - Whether to allow spawning while offline for snapshot seeding.
 */
function startEncoder(cam, allowOfflineSeed = false) {
  if (isShuttingDownFn() || cam.hasEncoderProcess() || (cam.isDeviceOffline() && !allowOfflineSeed)) {
    return;
  }

  clearEncoderRetryTimer(cam);
  const wasPausedForOffline = !allowOfflineSeed && cam.clearEncoderOfflinePause();
  const hwMode = cam.resolveActiveHwaccel(ACTIVE_HWACCEL);
  const args = buildEncoderArgs(cam, hwMode);
  const spawnAt = Date.now();
  /** @type {import("child_process").ChildProcess} */
  let enc;
  try {
    enc = encoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: ['pipe', 'ignore', 'pipe', AUDIO ? 'pipe' : 'ignore'],
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    const delayMs = scheduleEncoderRestartBackoff(cam, false);
    log.error(cam, 'encoder process error: ' + msg + ' - restarting in ' + Math.round(delayMs / MS_PER_SECOND) + ' s');
    return;
  }

  cam.attachEncoder(enc, spawnAt);
  pushFrameToEncoder(cam, spawnAt);

  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(enc, STDERR_TAIL_MAX_CHARS);
  let settled = false;

  /**
   * Detaches the terminated encoder process once and schedules fallback or backoff recovery.
   *
   * @param {number|null} code - Process exit code, or null on spawn error.
   * @param {Error|null} spawnErr - Spawn error when terminated via 'error' event.
   */
  const handleEncoderTerminated = (code, spawnErr) => {
    if (settled) {
      return;
    }
    settled = true;
    const wasAttached = cam.detachEncoderIfMatch(enc);
    if (isShuttingDownFn() || !wasAttached || (cam.isDeviceOffline() && !cam.isSeedingOfflineSnapshot())) {
      return;
    }
    const tail = stderrCollector.getRaw();
    const errSummary = stderrCollector.getSummary();
    const uptimeMs = Date.now() - spawnAt;

    if (!spawnErr && hwMode && uptimeMs < HWACCEL_FAIL_WINDOW_MS && HWACCEL_FAILURE_STDERR_REGEX.test(tail)) {
      cam.disableHwaccel();
      log.warn(cam, 'hwaccel (' + hwMode + ') encoder failed (' + errSummary + '), falling back to software libx264');
      const fallbackTimer = setTimeout(() => {
        if (!cam.hasEncoderProcess() && !isShuttingDownFn()) {
          startEncoder(cam, cam.isSeedingOfflineSnapshot());
        }
      }, HWACCEL_FALLBACK_RESTART_MS);
      if (fallbackTimer && typeof fallbackTimer.unref === 'function') {
        fallbackTimer.unref();
      }
      return;
    }

    const hadHealthyUptime = !spawnErr && uptimeMs > ENCODER_DROP_MIN_UPTIME_MS;
    const delayMs = scheduleEncoderRestartBackoff(cam, hadHealthyUptime);
    if (!spawnErr) {
      log.error(
        cam,
        'encoder exited (code=' +
          code +
          ') ' +
          (errSummary || 'no stderr output') +
          ' - restarting in ' +
          Math.round(delayMs / MS_PER_SECOND) +
          ' s'
      );
    }
    if (hadHealthyUptime && onEncoderDropCallback) {
      onEncoderDropCallback();
    }
  };

  const ignoreEncoderPipeError = () => {};
  enc.on('error', (e) => {
    log.error(cam, 'encoder process error: ' + formatErrorMessage(e));
    handleEncoderTerminated(null, e);
  });
  if (enc.stdin) {
    enc.stdin.on('error', ignoreEncoderPipeError);
    enc.stdin.on('drain', () => {
      const frameIntervalMs = Math.floor(MS_PER_SECOND / LIVE_FPS) - DOWNLOAD_PACE_LEAD_MS;
      if (cam.shouldDrainEncoderOnReady(Date.now(), frameIntervalMs)) {
        pushFrameToEncoder(cam);
      }
    });
  }
  if (AUDIO && enc.stdio && enc.stdio[3]) {
    enc.stdio[3].on('error', ignoreEncoderPipeError);
  }

  enc.on('exit', (exitCode) => {
    handleEncoderTerminated(exitCode, null);
  });

  const codecLabel = cam.resolveEncoderCodec(ACTIVE_HWACCEL);
  const resumeSuffix = wasPausedForOffline ? ' (resumed after offline recovery)' : '';
  log.info(cam, 'encoder (' + codecLabel + ') publishing to go2rtc' + resumeSuffix);
}

/** @type {ReturnType<typeof setInterval>|null} */
let videoTickerTimer = null;
/** @type {ReturnType<typeof setInterval>|null} */
let audioTickerTimer = null;

/**
 * Stops the periodic video and PCM audio tickers when shutting down or resetting tests.
 */
function stopMediaTickers() {
  if (videoTickerTimer) {
    clearInterval(videoTickerTimer);
    videoTickerTimer = null;
  }
  if (audioTickerTimer) {
    clearInterval(audioTickerTimer);
    audioTickerTimer = null;
  }
}

/**
 * Starts the periodic video frame ticker (at LIVE_FPS) and 100ms PCM audio ticker
 * across all configured cameras.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 */
function startMediaTickers(cams) {
  stopMediaTickers();
  const videoTickIntervalMs = Math.round(MS_PER_SECOND / LIVE_FPS);
  const runVideoFrameTick = () => {
    const tickTimestamp = Date.now();
    for (let i = 0; i < cams.length; i++) {
      pushFrameToEncoder(cams[i], tickTimestamp);
    }
  };
  videoTickerTimer = setInterval(runVideoFrameTick, videoTickIntervalMs);
  if (videoTickerTimer && typeof videoTickerTimer.unref === 'function') {
    videoTickerTimer.unref();
  }

  if (AUDIO) {
    const runAudioChunkTick = () => {
      for (let i = 0; i < cams.length; i++) {
        cams[i].writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
      }
    };
    audioTickerTimer = setInterval(runAudioChunkTick, AUDIO_TICK);
    if (audioTickerTimer && typeof audioTickerTimer.unref === 'function') {
      audioTickerTimer.unref();
    }
  }
}

module.exports = {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  buildVideoCodecArgs,
  buildEncoderArgs,
  stopEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  startMediaTickers,
  stopMediaTickers,
};
