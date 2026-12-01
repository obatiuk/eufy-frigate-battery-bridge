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
  LIVE_FPS,
  IDLE_FPS,
  AUDIO,
  RATE,
  AUDIO_TICK,
  AUDIO_CHUNK,
  SILENCE,
  SHORT_KEYFRAME_BURST_MS,
  STDERR_TAIL_MAX_CHARS,
  ACTIVE_HWACCEL,
  HWACCEL_DEVICE,
} = require('../config');
const {log, formatErrorMessage} = require('../logger');
const {
  DEFAULT_LIVE_FRAME_PACE_MS,
  DEFAULT_ENCODER_WEDGED_TIMEOUT_MS,
  RAWVIDEO_TIMEBASE_MULTIPLIER,
  computeMinEncoderWriteIntervalMs,
  computeRawvideoThreadQueueSize,
} = require('../domain/camera/frame-pipeline');
const {ManagedTimer, computeBackoffMs} = require('../domain/timers');
const {renderLiveFrameWithCard} = require('../overlay/card-renderer');
const {DEFAULT_VIDEO_COLOR_RANGE, DEFAULT_VIDEO_COLOR_SPACE, FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} Camera */

const DOWNLOAD_PACE_LEAD_MS = 4;
const FRESH_FRAME_MAX_AGE_MS = 2000;
const LIVE_HEARTBEAT_WRITE_MS = 200;
const LIVE_BURST_CATCHUP_MIN_QUEUE = 2;
const CATCHUP_PACE_NUMERATOR_MS = 300;
const LIVE_BURST_CATCHUP_PACE_MS = Math.min(
  DEFAULT_LIVE_FRAME_PACE_MS,
  Math.max(computeMinEncoderWriteIntervalMs(LIVE_FPS), Math.round(CATCHUP_PACE_NUMERATOR_MS / LIVE_FPS))
);
const RTP_VIDEO_ENC_TIME_BASE = '1/90000';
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
const AUDIO_BITRATE = '32k';
const RAW_PIPE_PROBESIZE_BYTES = '32';
const ZERO_ANALYZE_DURATION = '0';
const RAWVIDEO_THREAD_QUEUE_SIZE = String(computeRawvideoThreadQueueSize(LIVE_FPS, AUDIO_TICK));
const AUDIO_PIPE_THREAD_QUEUE_SIZE = '8';
const MIN_MUX_INTERLEAVE_DELTA_US = '1';

/** @type {(() => void)|null} */
let onEncoderDropCallback = null;
let isShuttingDownFn = () => false;
/** @type {typeof spawn} */
let encoderSpawnFn = spawn;
/** @type {WeakMap<Camera, { failures: number, retryTimer: ManagedTimer, drainTimer: ManagedTimer }>} */
const encoderRetryStateByCam = new WeakMap();
/** @type {WeakSet<Camera>} */
const managedEncoderCams = new WeakSet();
/** @type {Set<ManagedTimer>} */
const activeDrainTimers = new Set();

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
 * Returns or initializes the per-camera encoder spawn retry and post-drain timer state.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {{ failures: number, retryTimer: ManagedTimer, drainTimer: ManagedTimer }}
 */
function getEncoderRetryState(cam) {
  let state = encoderRetryStateByCam.get(cam);
  if (!state) {
    state = {failures: 0, retryTimer: new ManagedTimer(), drainTimer: new ManagedTimer()};
    encoderRetryStateByCam.set(cam, state);
  }
  return state;
}

/**
 * Clears any pending encoder restart backoff and post-drain flush timers for a camera.
 *
 * @param {Camera} cam - Camera state object.
 */
function clearEncoderRetryTimer(cam) {
  const state = encoderRetryStateByCam.get(cam);
  if (state) {
    state.retryTimer.clear();
    state.drainTimer.clear();
    activeDrainTimers.delete(state.drainTimer);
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
  if (resetBackoff) {
    state.failures = 0;
  }
  const delayMs = computeBackoffMs({
    baseMs: ENCODER_RESTART_DELAY_MS,
    maxMs: ENCODER_MAX_RESTART_DELAY_MS,
    attempt: state.failures,
  });
  state.failures++;
  const frames = cam.getFrames();
  state.retryTimer.after(delayMs, () => {
    if (!frames.hasEncoderProcess() && !isShuttingDownFn()) {
      startEncoder(cam, cam.isSeedingOfflineSnapshot());
    }
  });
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
  cam.consumeNextDownloadFrame(now, undefined, true);
}

/**
 * Resolves the target live frame pace interval for a camera (`LIVE_BURST_CATCHUP_PACE_MS` during multi-frame bursts,
 * else `DEFAULT_LIVE_FRAME_PACE_MS`).
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveLiveFramePaceMs(cam) {
  return cam.getFrames().getBufferedLiveFrameCount() >= LIVE_BURST_CATCHUP_MIN_QUEUE
    ? LIVE_BURST_CATCHUP_PACE_MS
    : DEFAULT_LIVE_FRAME_PACE_MS;
}

/**
 * Advances the buffered live burst frame queue by one frame at LIVE_FPS pacing when a live
 * RTSP or P2P stream delivers multi-frame Wi-Fi/TCP bursts.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceLivePlaybackFrame(cam, now) {
  cam.consumeNextLiveFrame(now, resolveLiveFramePaceMs(cam), true);
}

/**
 * Arms a camera's post-drain / burst catch-up timer to flush the next ready frame after `waitMs`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} waitMs - Delay in milliseconds before invoking `pushFrameToEncoder`.
 */
function armEncoderDrainTimer(cam, waitMs) {
  const frames = cam.getFrames();
  const drainTimer = getEncoderRetryState(cam).drainTimer;
  activeDrainTimers.add(drainTimer);
  drainTimer.after(waitMs, () => {
    activeDrainTimers.delete(drainTimer);
    if (frames.hasEncoderProcess() && !isShuttingDownFn()) {
      pushFrameToEncoder(cam, Date.now());
    }
  });
}

/**
 * Flushes ready frames on encoder stdin `'drain'` or schedules a bounded post-drain wakeup once minimum write/catch-up
 * spacing clears.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} drainNow - Epoch timestamp when stdin emitted `'drain'`.
 */
function handleEncoderStdinDrain(cam, drainNow) {
  const frames = cam.getFrames();
  frames.recordEncoderStdinDrain(drainNow);
  const paceMs = resolveLiveFramePaceMs(cam);
  const readyIntervalMs = cam.isBackfillPlayback() ? undefined : paceMs;
  if (cam.shouldDrainEncoderOnReady(drainNow, readyIntervalMs)) {
    pushFrameToEncoder(cam, drainNow);
    return;
  }
  const waitMs = cam.resolveEncoderWakeDelayMs(drainNow, paceMs);
  if (waitMs <= 0 || !cam.shouldDrainEncoderOnReady(drainNow + waitMs, readyIntervalMs)) {
    return;
  }
  armEncoderDrainTimer(cam, waitMs);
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
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {{
 *   isLive: boolean,
 *   stateChanged: boolean,
 *   inBurst: boolean,
 *   liveFps?: number,
 *   idleFps?: number,
 *   downloadPaceLeadMs?: number,
 *   liveHeartbeatWriteMs?: number,
 * }} state - Selected frame state flags.
 * @returns {boolean}
 */
function shouldWriteEncoderFrame(cam, now, state) {
  const opts =
    typeof state.liveFps === 'number'
      ? state
      : getWriteOptsForFlags(Boolean(state.isLive), Boolean(state.stateChanged), Boolean(state.inBurst));
  return cam.shouldWriteEncoderFrame(now, opts);
}

/**
 * Pushes the appropriate video frame to a camera's persistent FFmpeg encoder stdin.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 */
function pushFrameToEncoder(cam, now = Date.now()) {
  const frames = cam.getFrames();
  if (!frames.hasWritableEncoderStdin()) {
    return;
  }
  if (frames.isEncoderStdinBackpressured()) {
    if (frames.isEncoderWedged(now, DEFAULT_ENCODER_WEDGED_TIMEOUT_MS)) {
      log.error(
        cam,
        'encoder stdin wedged for >10s (initiator=bridge-watchdog, reason=encoder_stdin_backpressure), ' +
          'killing encoder process'
      );
      frames.killWedgedEncoder();
    }
    return;
  }

  advanceDownloadPlaybackFrame(cam, now);
  advanceLivePlaybackFrame(cam, now);
  const {frame, isLive} = selectEncoderFrame(cam, now);
  const stateChanged = frames.hasEncoderSourceChanged(frame);
  if (stateChanged && !isLive) {
    frames.triggerKeyframeBurst(now, SHORT_KEYFRAME_BURST_MS);
  }
  const inBurst = frames.isInKeyframeBurst(now);

  if (shouldWriteEncoderFrame(cam, now, getWriteOptsForFlags(isLive, stateChanged, inBurst))) {
    const card = cam.getCard();
    const outFrame = (isLive || card.hasDynamicOverlay()) && frame ? renderLiveFrameWithCard(cam, frame, now) : frame;
    frames.writeVideoFrame(outFrame, frame, now);
    if (managedEncoderCams.has(cam) && !frames.isEncoderStdinBackpressured()) {
      if (frames.getBufferedLiveFrameCount() >= LIVE_BURST_CATCHUP_MIN_QUEUE) {
        armEncoderDrainTimer(cam, LIVE_BURST_CATCHUP_PACE_MS);
      } else if (cam.hasBufferedBackfillFrames()) {
        const waitMs = cam.resolveEncoderWakeDelayMs(now, LIVE_BURST_CATCHUP_PACE_MS);
        if (waitMs > 0) {
          armEncoderDrainTimer(cam, waitMs);
        }
      }
    }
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
  return new FfmpegArgsBuilder().withH264Codec(hwMode, gop).build();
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
  const rawInputFps = LIVE_FPS * RAWVIDEO_TIMEBASE_MULTIPLIER;
  const builder = new FfmpegArgsBuilder()
    .hideBanner('warning')
    .withSingleFilterThreads()
    .withHwDevice(hwMode, HWACCEL_DEVICE)
    .withRawYuvInput({
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      wallclockTimestamps: true,
      threadQueueSize: RAWVIDEO_THREAD_QUEUE_SIZE,
      framerate: rawInputFps,
      colorRange: DEFAULT_VIDEO_COLOR_RANGE,
      colorSpace: DEFAULT_VIDEO_COLOR_SPACE,
    })
    .withSilentOrPipeAudioInput(AUDIO, {
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      sampleRate: RATE,
      threadQueueSize: AUDIO_PIPE_THREAD_QUEUE_SIZE,
    })
    .option('-fps_mode', 'passthrough')
    .option('-enc_time_base', RTP_VIDEO_ENC_TIME_BASE)
    .withH264Codec(hwMode, gop, RAWVIDEO_TIMEBASE_MULTIPLIER);

  if (AUDIO) {
    builder.option('-af', 'aresample=async=1').option('-c:a', 'aac').option('-b:a', AUDIO_BITRATE);
  }
  builder
    .option('-max_interleave_delta', MIN_MUX_INTERLEAVE_DELTA_US)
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
  managedEncoderCams.delete(cam);
  clearEncoderRetryTimer(cam);
  const frames = cam.getFrames();
  const hadProcess = frames.hasEncoderProcess();
  if (hadProcess) {
    getEncoderRetryState(cam).failures = 0;
  }
  const stopped = cam.pauseEncoderForOffline();
  const telemetry = cam.getTelemetry();
  if (stopped) {
    const reason = telemetry.getOfflineReason() || 'offline';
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
  const telemetry = cam.getTelemetry();
  if (!telemetry.isDeviceOffline()) {
    return 'online';
  }
  if (!cam.hasOfflineSnapshotToSeed()) {
    stopEncoder(cam);
    return 'stopped';
  }
  const now = Date.now();
  const waitMs = Math.max(1, Number(seedDurationMs) || OFFLINE_SNAPSHOT_MAX_WAIT_MS);
  const frames = cam.getFrames();
  if (!frames.hasEncoderProcess()) {
    startEncoder(cam, true);
  }
  frames.triggerKeyframeBurst(now, waitMs + SHORT_KEYFRAME_BURST_MS);
  pushFrameToEncoder(cam, now);
  cam.markEncoderStoppedForOffline();
  log.info(
    cam,
    'seeding cached snapshot to Frigate before stopping offline encoder (' +
      (telemetry.getOfflineReason() || 'offline') +
      ')'
  );
  cam.scheduleOfflineSeedStop(waitMs, () => {
    if (telemetry.isDeviceOffline() && !isShuttingDownFn()) {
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
    if (!cam) {
      continue;
    }
    const telemetry = cam.getTelemetry();
    if (telemetry.isDeviceOffline() && cam.hasOfflineSnapshotToSeed()) {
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
  const frames = cam.getFrames();
  const telemetry = cam.getTelemetry();
  if (isShuttingDownFn() || frames.hasEncoderProcess() || (telemetry.isDeviceOffline() && !allowOfflineSeed)) {
    return;
  }

  clearEncoderRetryTimer(cam);
  const wasPausedForOffline = !allowOfflineSeed && cam.clearEncoderOfflinePause();
  const hwMode = frames.resolveActiveHwaccel(ACTIVE_HWACCEL);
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

  managedEncoderCams.add(cam);
  cam.attachEncoder(enc, spawnAt);
  if (AUDIO) {
    cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
  }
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
    managedEncoderCams.delete(cam);
    const retryState = encoderRetryStateByCam.get(cam);
    if (retryState) {
      retryState.drainTimer.clear();
      activeDrainTimers.delete(retryState.drainTimer);
    }
    const wasAttached = frames.detachEncoderIfMatch(enc);
    if (isShuttingDownFn() || !wasAttached || (telemetry.isDeviceOffline() && !cam.isSeedingOfflineSnapshot())) {
      return;
    }
    const tail = stderrCollector.getRaw();
    const errSummary = stderrCollector.getSummary();
    const uptimeMs = Date.now() - spawnAt;

    if (!spawnErr && hwMode && uptimeMs < HWACCEL_FAIL_WINDOW_MS && HWACCEL_FAILURE_STDERR_REGEX.test(tail)) {
      frames.disableHwaccel();
      log.warn(cam, 'hwaccel (' + hwMode + ') encoder failed (' + errSummary + '), falling back to software libx264');
      getEncoderRetryState(cam).retryTimer.after(HWACCEL_FALLBACK_RESTART_MS, () => {
        if (!frames.hasEncoderProcess() && !isShuttingDownFn()) {
          startEncoder(cam, cam.isSeedingOfflineSnapshot());
        }
      });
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
    enc.stdin.on('drain', () => handleEncoderStdinDrain(cam, Date.now()));
  }
  const audioStdin = AUDIO && enc.stdio ? enc.stdio[3] : null;
  if (audioStdin && typeof audioStdin.on === 'function') {
    audioStdin.on('error', ignoreEncoderPipeError);
  }

  enc.on('exit', (exitCode) => {
    handleEncoderTerminated(exitCode, null);
  });

  const codecLabel = frames.resolveEncoderCodec(ACTIVE_HWACCEL);
  const resumeSuffix = wasPausedForOffline ? ' (resumed after offline recovery)' : '';
  log.info(cam, 'encoder (' + codecLabel + ') publishing to go2rtc' + resumeSuffix);
}

const videoTickerTimer = new ManagedTimer();
const liveCatchupTimer = new ManagedTimer();
const audioTickerTimer = new ManagedTimer();

/**
 * Stops the periodic video and PCM audio tickers when shutting down or resetting tests.
 */
function stopMediaTickers() {
  videoTickerTimer.clear();
  liveCatchupTimer.clear();
  audioTickerTimer.clear();
  for (const timer of activeDrainTimers) {
    timer.clear();
  }
  activeDrainTimers.clear();
}

/**
 * Starts the periodic video frame ticker (at LIVE_FPS, with mid-tick burst catch-up) and 64ms PCM audio ticker
 * across all configured cameras.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 */
function startMediaTickers(cams) {
  stopMediaTickers();
  const videoTickIntervalMs = Math.round(MS_PER_SECOND / LIVE_FPS);
  const catchupDelayMs = Math.max(1, Math.floor(videoTickIntervalMs / 2));
  const runVideoFrameTick = () => {
    const tickTimestamp = Date.now();
    let needsCatchup = false;
    for (let i = 0; i < cams.length; i++) {
      pushFrameToEncoder(cams[i], tickTimestamp);
      const camFrames = cams[i].getFrames();
      const queuedLive = camFrames.getBufferedLiveFrameCount();
      const hasBackfill = cams[i].hasBufferedBackfillFrames();
      if (
        queuedLive >= LIVE_BURST_CATCHUP_MIN_QUEUE ||
        camFrames.isFrameNew() ||
        ((queuedLive > 0 || hasBackfill) && !camFrames.hasClearedMinWriteSpacing(tickTimestamp))
      ) {
        needsCatchup = true;
      }
    }
    if (needsCatchup) {
      liveCatchupTimer.after(catchupDelayMs, () => {
        const catchupTimestamp = Date.now();
        for (let i = 0; i < cams.length; i++) {
          const camFrames = cams[i].getFrames();
          if (
            camFrames.getBufferedLiveFrameCount() > 0 ||
            cams[i].hasBufferedBackfillFrames() ||
            camFrames.isFrameNew()
          ) {
            pushFrameToEncoder(cams[i], catchupTimestamp);
          }
        }
      });
    }
  };
  videoTickerTimer.every(videoTickIntervalMs, runVideoFrameTick);

  if (AUDIO) {
    const runAudioChunkTick = () => {
      for (let i = 0; i < cams.length; i++) {
        cams[i].writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
      }
    };
    audioTickerTimer.every(AUDIO_TICK, runAudioChunkTick);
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
