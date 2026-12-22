// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Persistent FFmpeg RTSP encoder process supervisor: CLI args, spawn, exit handling, restart backoff,
 * post-drain wake timer, and offline snapshot seeding.
 */
'use strict';

const {spawn} = require('node:child_process');
const {
  cfg,
  LIVE_FPS,
  AUDIO,
  RATE,
  AUDIO_TICK,
  AUDIO_CHUNK,
  SILENCE,
  SHORT_KEYFRAME_BURST_MS,
  STDERR_TAIL_MAX_CHARS,
  ACTIVE_HWACCEL,
  HWACCEL_DEVICE,
} = require('../../infra/config');
const {log, formatErrorMessage} = require('../../infra/logger');
const {DEFAULT_LIVE_FRAME_PACE_MS, computeRawvideoThreadQueueSize} = require('../../domain/camera/frame-pipeline');
const {computeBackoffMs} = require('../../infra/timers');
const {renderCameraCards} = require('../../overlay/card-renderer');
const {TRACE_ENABLED, TRACE_EVENTS} = require('../../infra/trace');
const {
  attachEncoderProgressTracer,
  attachEncoderStderrTracer,
  emitTickerJitterTrace,
  emitEncStdinDrainTrace,
  emitEncoderSpawnTrace,
  emitEncoderExitTrace,
} = require('../../infra/trace/codecs');
const {DEFAULT_VIDEO_COLOR_RANGE, DEFAULT_VIDEO_COLOR_SPACE, FfmpegArgsBuilder} = require('../../infra/ffmpeg-args');
const {tryFallbackHwaccelEncoder} = require('./hwaccel');
const {pushFrameToEncoder} = require('./frame-pump');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("../../infra/timers").ManagedTimer} ManagedTimer */

const ENCODER_DROP_MIN_UPTIME_MS = 10000;
const ENCODER_RESTART_DELAY_MS = 3000;
const ENCODER_MAX_RESTART_DELAY_MS = 30000;
const OFFLINE_SNAPSHOT_SEED_MS = 6000;
const OFFLINE_SNAPSHOT_MAX_WAIT_MS = 30000;
const MS_PER_SECOND = 1000;
const US_PER_MS = 1000;
const MIN_GOP_FRAMES = 4;
const AUDIO_BITRATE = '32k';
const RAW_PIPE_PROBESIZE_BYTES = '32';
const ZERO_ANALYZE_DURATION = '0';
const ZERO_MUX_MAX_DELAY = '0';
const RAWVIDEO_THREAD_QUEUE_SIZE = String(computeRawvideoThreadQueueSize(LIVE_FPS, AUDIO_TICK));
const AUDIO_PIPE_THREAD_QUEUE_SIZE = '8';
const ENC_STATS_PERIOD_SECS = '0.5';
const ENC_PROGRESS_PIPE_SPEC = 'pipe:4';
const ENC_AUDIO_STDIN_FD = 3;
const ENC_PROGRESS_STDOUT_FD = 4;

/** @type {(() => void)|null} */
let onEncoderDropCallback = null;
let isShuttingDownFn = () => false;
/** @type {typeof spawn} */
let encoderSpawnFn = spawn;
/** @type {Set<ManagedTimer>} */
const activeDrainTimers = new Set();
const ignoreEncoderPipeError = () => {};

/**
 * Registers lifecycle callbacks used by the encoder manager when an established
 * encoder process exits or when checking shutdown state.
 *
 * @param {{
 *   isShuttingDown?: () => boolean,
 *   onEncoderDrop?: (() => void)|null,
 *   spawn?: typeof spawn | null
 * }} [hooks={}] - Lifecycle hooks.
 */
function configureEncoderHooks(hooks = {}) {
  if (typeof hooks.isShuttingDown === 'function') {
    isShuttingDownFn = hooks.isShuttingDown;
  }
  if (hooks.onEncoderDrop === null) {
    onEncoderDropCallback = null;
  } else if (typeof hooks.onEncoderDrop === 'function') {
    onEncoderDropCallback = hooks.onEncoderDrop;
  }
  if (hooks.spawn === null) {
    encoderSpawnFn = spawn;
  } else if (typeof hooks.spawn === 'function') {
    encoderSpawnFn = hooks.spawn;
  }
}

/**
 * Resolves the active session ID for a camera (`0` when idle so sleeping encoder frames do not inherit stale IDs).
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveActiveSessionId(cam) {
  return cam.isSessionActive() ? cam.getSession().getId() : 0;
}

/**
 * Attaches a no-op `'error'` guard onto a child stdio pipe when supported.
 *
 * @param {unknown} stream - Candidate readable/writable stream or mock EventEmitter.
 */
function bindEncoderPipeErrorGuard(stream) {
  if (stream && typeof stream === 'object' && 'on' in stream && typeof stream.on === 'function') {
    stream.on('error', ignoreEncoderPipeError);
  }
}

/**
 * Reads an indexed stdio stream from a ChildProcess or mock handle safely.
 *
 * @param {{ stdio?: ReadonlyArray<unknown> }|null|undefined} proc - Child process or test double.
 * @param {number} fdIndex - File descriptor index (`3` or `4`).
 * @returns {import("node:events").EventEmitter|null}
 */
function getEncoderStdioStream(proc, fdIndex) {
  if (!proc || !Array.isArray(proc.stdio)) {
    return null;
  }
  const candidate = proc.stdio[fdIndex];
  if (candidate && typeof candidate === 'object' && 'on' in candidate && typeof candidate.on === 'function') {
    return /** @type {import("node:events").EventEmitter} */ (candidate);
  }
  return null;
}

/**
 * Clears any pending encoder restart backoff and post-drain flush timers for a camera.
 *
 * @param {Camera} cam - Camera state object.
 */
function clearEncoderRetryTimer(cam) {
  const drainTimer = cam.getFrames().clearEncoderRetryTimers();
  activeDrainTimers.delete(drainTimer);
}

/**
 * Clears every active post-drain wakeup timer across all cameras.
 */
function clearActiveDrainTimers() {
  for (const timer of activeDrainTimers) {
    timer.clear();
  }
  activeDrainTimers.clear();
}

/**
 * Arms a camera's post-drain timer to flush the next ready frame after `waitMs`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} waitMs - Delay in milliseconds before invoking `pushFrameToEncoder`.
 */
function armEncoderDrainTimer(cam, waitMs) {
  const frames = cam.getFrames();
  const retryState = frames.getEncoderRetryState();
  const drainTimer = retryState.drainTimer;
  const targetAt = Date.now() + waitMs;
  if (TRACE_ENABLED) {
    retryState.drainExpectedMonoMs = performance.now() + waitMs;
    retryState.drainWaitMs = waitMs;
  }
  activeDrainTimers.add(drainTimer);
  drainTimer.after(waitMs, () => {
    activeDrainTimers.delete(drainTimer);
    if (TRACE_ENABLED) {
      const monoMs = performance.now();
      emitTickerJitterTrace(TRACE_EVENTS.TICK_DRAIN, monoMs, {
        camId: frames.getTraceCamId(),
        corrId: resolveActiveSessionId(cam),
        expectedMonoMs: retryState.drainExpectedMonoMs,
        intervalUs: Math.round(retryState.drainWaitMs * US_PER_MS),
        auxCount: frames.getBufferedLiveFrameCount(),
      });
    }
    if (frames.hasEncoderProcess() && !isShuttingDownFn()) {
      pushFrameToEncoder(cam, Math.max(Date.now(), targetAt));
    }
  });
}

/**
 * Flushes ready frames on encoder stdin `'drain'` or schedules a bounded post-drain wakeup once frame pacing clears.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} drainNow - Epoch timestamp when stdin emitted `'drain'`.
 */
function handleEncoderStdinDrain(cam, drainNow) {
  if (TRACE_ENABLED) {
    emitEncStdinDrainTrace(cam, cam.getFrames().getEncoderRetryState(), performance.now());
  }
  const readyIntervalMs = cam.isBackfillPlayback() ? undefined : DEFAULT_LIVE_FRAME_PACE_MS;
  if (cam.shouldDrainEncoderOnReady(drainNow, readyIntervalMs)) {
    pushFrameToEncoder(cam, drainNow);
    return;
  }
  const waitMs = cam.resolveEncoderWakeDelayMs(drainNow);
  if (waitMs <= 0 || !cam.shouldDrainEncoderOnReady(drainNow + waitMs, readyIntervalMs)) {
    return;
  }
  armEncoderDrainTimer(cam, waitMs);
}

/**
 * Builds the full FFmpeg CLI argument list for a camera's persistent RTSP encoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [hwMode=''] - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @param {{ vaapiCqpFallback?: boolean }} [opts={}] - Optional VA-API Constant QP fallback override.
 * @returns {ReadonlyArray<string>}
 */
function buildEncoderArgs(cam, hwMode = '', opts = {}) {
  const gop = String(Math.max(MIN_GOP_FRAMES, LIVE_FPS));
  const frames = cam && typeof cam === 'object' && typeof cam.getFrames === 'function' ? cam.getFrames() : null;
  const vaapiCqpFallback = Boolean(opts.vaapiCqpFallback ?? frames?.isVaapiCqpFallback());
  const builder = new FfmpegArgsBuilder()
    .hideBanner('warning')
    .withSingleFilterThreads()
    .withHwDevice(hwMode, HWACCEL_DEVICE)
    .withRawYuvInput({
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      wallclockTimestamps: true,
      threadQueueSize: RAWVIDEO_THREAD_QUEUE_SIZE,
      framerate: LIVE_FPS,
      colorRange: DEFAULT_VIDEO_COLOR_RANGE,
      colorSpace: DEFAULT_VIDEO_COLOR_SPACE,
    })
    .withSilentOrPipeAudioInput(AUDIO, {
      probesize: RAW_PIPE_PROBESIZE_BYTES,
      analyzeduration: ZERO_ANALYZE_DURATION,
      sampleRate: RATE,
      threadQueueSize: AUDIO_PIPE_THREAD_QUEUE_SIZE,
    })
    .withH264Codec(hwMode, gop, {vaapiCqpFallback});

  if (AUDIO) {
    builder.option('-c:a', 'aac').option('-b:a', AUDIO_BITRATE);
  }
  builder
    .option('-max_delay', ZERO_MUX_MAX_DELAY)
    .option('-f', 'rtsp')
    .option('-rtsp_transport', 'tcp')
    .output(cfg.rtsp_publish_url.replace('{name}', () => cam.getName()));
  if (TRACE_ENABLED) {
    builder.append('-stats_period', ENC_STATS_PERIOD_SECS, '-progress', ENC_PROGRESS_PIPE_SPEC);
  }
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
  const frames = cam.getFrames();
  const hadProcess = frames.hasEncoderProcess();
  if (hadProcess) {
    frames.resetEncoderLifecycleState();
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
 * Returns true when `proc.stderr` is a live Node.js Readable stream whose EOF/close event has not fired yet,
 * ensuring fast `< 5ms` FFmpeg startup exits drain buffered `stderr` diagnostics before exit classification.
 *
 * @param {import("node:child_process").ChildProcess} proc - Spawned encoder process or test double.
 * @returns {boolean}
 */
function hasOpenReadableStderr(proc) {
  const stderr = proc && proc.stderr;
  return stderr && typeof stderr === 'object' && 'readableEnded' in stderr
    ? Boolean(!stderr.readableEnded && !stderr.destroyed && typeof stderr.once === 'function')
    : false;
}

/** @type {(cam: Camera, resetBackoff: boolean) => number} */
let scheduleEncoderRestartBackoff;

/** @type {(cam: Camera, delayMs: number) => void} */
let scheduleEncoderRespawn;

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
  const args = buildEncoderArgs(cam, hwMode, {vaapiCqpFallback: frames.isVaapiCqpFallback()});
  const spawnAt = Date.now();
  /** @type {import("node:child_process").ChildProcess} */
  let enc;
  try {
    const audioPipeSpec = AUDIO ? 'pipe' : 'ignore';
    const encStdio = /** @type {import("node:child_process").StdioOptions} */ (
      TRACE_ENABLED ? ['pipe', 'ignore', 'pipe', audioPipeSpec, 'pipe'] : ['pipe', 'ignore', 'pipe', audioPipeSpec]
    );
    enc = encoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: encStdio,
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    const delayMs = scheduleEncoderRestartBackoff(cam, false);
    log.error(cam, 'encoder process error: ' + msg + ' - restarting in ' + Math.round(delayMs / MS_PER_SECOND) + ' s');
    return;
  }

  bindEncoderPipeErrorGuard(enc.stderr);
  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(enc, STDERR_TAIL_MAX_CHARS);
  if (TRACE_ENABLED) {
    attachEncoderProgressTracer(cam, getEncoderStdioStream(enc, ENC_PROGRESS_STDOUT_FD));
    attachEncoderStderrTracer(cam, enc, hwMode);
  }
  let settled = false;
  let encoderAttached = false;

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
    const wasAttached = frames.detachEncoderIfMatch(enc);
    const handledUnattachedInit = !encoderAttached && !frames.hasEncoderProcess();
    if (!wasAttached && !handledUnattachedInit) {
      return;
    }
    activeDrainTimers.delete(frames.clearEncoderDrainState());
    if (TRACE_ENABLED) {
      emitEncoderExitTrace(cam, frames.getEncoderRetryState(), {code, spawnErr, isShuttingDown: isShuttingDownFn()});
    }
    if (isShuttingDownFn() || (telemetry.isDeviceOffline() && !cam.isSeedingOfflineSnapshot())) {
      return;
    }
    const tail = stderrCollector.getRaw();
    const errSummary = stderrCollector.getSummary();
    const uptimeMs = Date.now() - spawnAt;

    if (!spawnErr) {
      const fallbackDelayMs = tryFallbackHwaccelEncoder(cam, hwMode, {uptimeMs, tail, errSummary});
      if (fallbackDelayMs > 0) {
        scheduleEncoderRespawn(cam, fallbackDelayMs);
        return;
      }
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

  enc.on('error', (e) => {
    log.error(cam, 'encoder process error: ' + formatErrorMessage(e));
    handleEncoderTerminated(null, e);
  });
  if (enc.stdin) {
    enc.stdin.on('error', ignoreEncoderPipeError);
    enc.stdin.on('drain', () => handleEncoderStdinDrain(cam, Date.now()));
  }
  const audioStdin = AUDIO ? getEncoderStdioStream(enc, ENC_AUDIO_STDIN_FD) : null;
  if (audioStdin) {
    bindEncoderPipeErrorGuard(audioStdin);
  }

  enc.on('exit', (exitCode) => {
    if (hasOpenReadableStderr(enc) && enc.stderr) {
      enc.stderr.once('close', () => handleEncoderTerminated(exitCode, null));
      return;
    }
    handleEncoderTerminated(exitCode, null);
  });

  if (settled) {
    return;
  }

  if (TRACE_ENABLED) {
    const spawnMonoMs = performance.now();
    frames.resetEncoderSpawnTraceState(spawnMonoMs);
    emitEncoderSpawnTrace(cam, {monoMs: spawnMonoMs, pid: enc.pid || 0, hwMode, allowOfflineSeed});
  }

  encoderAttached = true;
  cam.attachEncoder(enc, spawnAt);
  if (AUDIO) {
    cam.writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
  }
  pushFrameToEncoder(cam, spawnAt);

  const codecLabel = frames.resolveEncoderCodec(ACTIVE_HWACCEL);
  const resumeSuffix = wasPausedForOffline ? ' (resumed after offline recovery)' : '';
  log.info(cam, 'encoder (' + codecLabel + ') publishing to go2rtc' + resumeSuffix);
}

/**
 * Schedules an unexpected encoder respawn after `delayMs`, incrementing `encoderRestarts` only if spawned.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} delayMs - Delay before respawn attempt in milliseconds.
 */
scheduleEncoderRespawn = (cam, delayMs) => {
  const frames = cam.getFrames();
  const telemetry = cam.getTelemetry();
  frames.getEncoderRetryState().retryTimer.after(delayMs, () => {
    const allowOfflineSeed = cam.isSeedingOfflineSnapshot();
    if (!frames.hasEncoderProcess() && !isShuttingDownFn() && !(telemetry.isDeviceOffline() && !allowOfflineSeed)) {
      frames.recordEncoderRestart();
      startEncoder(cam, allowOfflineSeed);
    }
  });
};

/**
 * Computes the exponential backoff delay and schedules an encoder restart timer.
 *
 * @param {Camera} cam - Camera state object.
 * @param {boolean} resetBackoff - True when the encoder ran healthily past ENCODER_DROP_MIN_UPTIME_MS.
 * @returns {number} Scheduled restart delay in milliseconds.
 */
scheduleEncoderRestartBackoff = (cam, resetBackoff) => {
  const state = cam.getFrames().getEncoderRetryState();
  if (resetBackoff) {
    state.failures = 0;
  }
  const delayMs = computeBackoffMs({
    baseMs: ENCODER_RESTART_DELAY_MS,
    maxMs: ENCODER_MAX_RESTART_DELAY_MS,
    attempt: state.failures,
  });
  state.failures++;
  scheduleEncoderRespawn(cam, delayMs);
  return delayMs;
};

/**
 * Restarts a camera's persistent RTSP encoder if it was paused for offline and is now back online.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} reason - Recovery reason for INFO logging.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {boolean} True if the encoder was resumed.
 */
function resumeOfflineEncoder(cam, reason, now = Date.now()) {
  if (!cam.shouldResumeOfflineEncoder()) {
    return false;
  }
  log.info(cam, reason + ', resuming RTSP encoder');
  renderCameraCards(cam);
  startEncoder(cam);
  if (!cam.isBackfillPlayback()) {
    pushFrameToEncoder(cam, now);
  }
  return true;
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

module.exports = {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  buildEncoderArgs,
  stopEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  resumeOfflineEncoder,
  clearActiveDrainTimers,
};
