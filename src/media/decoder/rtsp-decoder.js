// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * HomeBase and direct RTSP pull FFmpeg decoder, VFR framerate cap filter, exponential spawn-error
 * backoff, and video-only fallback when an RTSP stream has no audio track.
 */
'use strict';

const {AUDIO, RATE, LIVE_FPS, STREAM_MODES, stripRtspUrlFragment} = require('../../infra/config');
const {log, formatErrorMessage} = require('../../infra/logger');
const {computeBackoffMs} = require('../../infra/timers');
const {TRACE_ENABLED} = require('../../infra/trace');
const {
  DEC_TRACE_MODE_RTSP,
  emitDecSpawnTrace,
  emitDecExitTrace,
  emitDecodedFrameTrace,
} = require('../../infra/trace/codecs');
const {resumeOfflineEncoder} = require('../encoder');
const {DEFAULT_VIDEO_COLOR_SPACE, FfmpegArgsBuilder} = require('../../infra/ffmpeg-args');
const {
  DECODER_VIDEO_THREADS,
  LUMA_PLANE_BYTES,
  getDecoderSpawnFn,
  isInStreamFrameDispatch,
  buildScaleFilter,
  commitDecodedFrame,
  attachDecoderStreams,
} = require('./p2p-decoder');

/** @typedef {import("../../domain/camera").Camera} Camera */

const RTSP_PROBESIZE_BYTES = '131072';
const RTSP_ANALYZEDURATION_US = '100000';
const RTSP_THREAD_QUEUE_SIZE = '32';
const RTSP_SOCKET_TIMEOUT_US = '5000000';
const RTSP_DIRECT_SOCKET_TIMEOUT_US = '15000000';
const RTSP_RETRY_DELAY_MS = 750;
const RTSP_MAX_SPAWN_BACKOFF_MS = 15000;
const RTSP_PROGRESS_PIPE_SPEC = 'pipe:5';
const RTSP_VIDEO_ENC_TIME_BASE = '1/90000';
const RTSP_STATS_MUX_PRE_FMT = '{n} {pts}';
const RTSP_SETPTS_MONOTONIC_FILTER = "setpts='if(isnan(PREV_OUTPTS),PTS,max(PTS,PREV_OUTPTS+1))'";
const RTSP_NO_AUDIO_STREAM_STDERR_REGEX = /Output file does not contain any stream/i;

/** @type {((cam: Camera, code: number|null, lastLine: string) => void)|null} */
let rtspDropCallback = null;

/**
 * Computes the RTSP decoder retry delay: exponential backoff on consecutive spawn errors in the
 * same session, or standard RTSP_RETRY_DELAY_MS when FFmpeg ran and exited normally.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Session ID of the RTSP stream.
 * @param {boolean} isSpawnError - True when FFmpeg failed to spawn ('error' event or throw).
 * @returns {number} Retry delay in milliseconds.
 */
function computeRtspDecoderRetryDelay(cam, sessionId, isSpawnError) {
  const state = cam.getSession().getDecoder().getSpawnState();
  if (state.rtspSessionId !== sessionId || !isSpawnError) {
    state.rtspSessionId = sessionId;
    state.rtspSpawnFailures = 0;
    if (!isSpawnError) {
      return RTSP_RETRY_DELAY_MS;
    }
  }
  const delayMs = computeBackoffMs({
    baseMs: RTSP_RETRY_DELAY_MS,
    maxMs: RTSP_MAX_SPAWN_BACKOFF_MS,
    attempt: state.rtspSpawnFailures,
  });
  state.rtspSpawnFailures++;
  return delayMs;
}

/**
 * Registers the callback invoked immediately when an active RTSP stream drops mid-session.
 *
 * @param {((cam: Camera, code: number|null, lastLine: string) => void)|null} fn - RTSP drop handler.
 */
function setRtspDropHandler(fn) {
  rtspDropCallback = fn;
}

/**
 * Prepends a non-duplicating Bresenham VFR framerate cap (`<= LIVE_FPS`) ahead of the RTSP
 * decoder scale filter so 20/25/30 fps standalone or Eufy Baby RTSP streams are decimated to
 * LIVE_FPS before Lanczos scaling and pipe:1 rawvideo output, while <= LIVE_FPS streams (including
 * 10 fps IR night vision) pass through untouched with zero Frame 0 lookahead delay.
 *
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @returns {string}
 */
function buildRtspVideoFilter(scaleFilter) {
  return (
    "select='if(isnan(t),1,if(not(ld(1))+lt(t,ld(2)-0.004),st(1,1)*0+st(0,t+1/" +
    LIVE_FPS +
    ')*0+st(2,t)*0+1,st(2,t)*0+if(gte(t,ld(0)-0.004),st(0,max(t-0.5/' +
    LIVE_FPS +
    ',ld(0))+1/' +
    LIVE_FPS +
    ")*0+1,0)))'," +
    RTSP_SETPTS_MONOTONIC_FILTER +
    ',' +
    scaleFilter
  );
}

/**
 * Builds the FFmpeg CLI arguments for a low-latency HomeBase or direct RTSP pull decoder.
 *
 * @param {string} rtspUrl - HomeBase or direct RTSP stream URL.
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @param {{ directRtsp?: boolean, audioEnabled?: boolean }} [opts={}] - RTSP decoder transport and audio options.
 * @returns {readonly string[]}
 */
function buildRtspDecoderArgs(rtspUrl, scaleFilter, opts = {}) {
  const socketTimeoutUs = opts && opts.directRtsp ? RTSP_DIRECT_SOCKET_TIMEOUT_US : RTSP_SOCKET_TIMEOUT_US;
  const audioEnabled = opts && opts.audioEnabled !== undefined ? Boolean(opts.audioEnabled) : AUDIO;
  const builder = new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags({discardCorrupt: true})
    .append('-rtsp_transport', 'tcp', '-timeout', socketTimeoutUs)
    .append('-probesize', RTSP_PROBESIZE_BYTES, '-analyzeduration', RTSP_ANALYZEDURATION_US)
    .append('-thread_queue_size', RTSP_THREAD_QUEUE_SIZE, '-threads', DECODER_VIDEO_THREADS)
    .append('-colorspace', DEFAULT_VIDEO_COLOR_SPACE, '-i', stripRtspUrlFragment(rtspUrl))
    .append('-map', '0:v:0', '-vf', buildRtspVideoFilter(scaleFilter), '-enc_time_base', RTSP_VIDEO_ENC_TIME_BASE);
  if (TRACE_ENABLED) {
    builder.append('-stats_mux_pre:v:0', RTSP_PROGRESS_PIPE_SPEC, '-stats_mux_pre_fmt:v:0', RTSP_STATS_MUX_PRE_FMT);
  }
  return builder.withRawYuvOutput().withS16leAudioOutput(audioEnabled, '0:a:0?', RATE).build();
}

/**
 * Processes a complete decoded YUV420p frame from a HomeBase RTSP pull decoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} rawBuf - Raw frame buffer of length FRAME.
 * @param {number|{ now: number, sessionId: number }} nowOrMeta - Frame timestamp or `{now, sessionId}` metadata.
 */
function handleDecodedRtspFrame(cam, rawBuf, nowOrMeta) {
  const isNum = typeof nowOrMeta === 'number';
  const now = isNum ? nowOrMeta : nowOrMeta.now;
  const session = cam.getSession();
  session.getDecoder().resetRtspBackoff();
  const {isFirstVideo, isRewakeResume, elapsedSec} = cam.markRtspFrameReceived(now);
  resumeOfflineEncoder(cam, 'direct RTSP stream stabilized', now);
  const resolvedSessionId = isNum ? session.getId() : nowOrMeta.sessionId;
  if (TRACE_ENABLED && !isInStreamFrameDispatch()) {
    emitDecodedFrameTrace(cam, rawBuf, {
      sessionId: resolvedSessionId,
      mode: DEC_TRACE_MODE_RTSP,
      lumaBytes: LUMA_PLANE_BYTES,
    });
  }
  if (isFirstVideo) {
    log.info(cam, 'first RTSP video ' + elapsedSec + ' s after wake (session=' + resolvedSessionId + ')');
  } else if (isRewakeResume) {
    log.debug(
      cam,
      'RTSP video resumed ' + elapsedSec + ' s after mid-session re-wake (session=' + resolvedSessionId + ')'
    );
  }
  const frames = cam.getFrames();
  if (!cam.bufferLiveFrame(rawBuf, now)) {
    const slot = frames.acquireNextLiveFrameSlot(rawBuf);
    commitDecodedFrame(cam, slot, now);
  }
}

/** @type {(cam: Camera, mySession: number, delayMs: number) => void} */
let scheduleRtspRetryForSession;

/**
 * Spawns a low-latency FFmpeg RTSP client decoder that pulls directly from a camera's HomeBase
 * RTSP URL without using the shared P2P livestream slot.
 *
 * @param {Camera} cam - Camera state object.
 * @param {{ audioEnabled?: boolean }} [opts={}] - Optional RTSP audio pipe override.
 */
function startRtspDecoder(cam, opts = {}) {
  const session = cam.getSession();
  const decoder = session.getDecoder();
  session.clearRtspRetryTimer();
  const mySession = session.getId();
  const rtspUrl = cam.getRtspUrl();
  const audioEnabled =
    opts.audioEnabled !== undefined ? Boolean(opts.audioEnabled && AUDIO) : session.hasRtspAudioForUrl(rtspUrl, AUDIO);
  const args = buildRtspDecoderArgs(rtspUrl, buildScaleFilter(cam.getPreserveAspect()), {
    directRtsp: cam.isRtspDirect(),
    audioEnabled,
  });

  /** @type {import("node:child_process").ChildProcess} */
  let rtspProcess;
  try {
    const audioPipeSpec = audioEnabled ? 'pipe' : 'ignore';
    const rtspStdio = /** @type {import("node:child_process").StdioOptions} */ (
      TRACE_ENABLED
        ? ['ignore', 'pipe', 'pipe', 'ignore', audioPipeSpec, 'pipe']
        : ['ignore', 'pipe', 'pipe', 'ignore', audioPipeSpec]
    );
    rtspProcess = getDecoderSpawnFn()('ffmpeg', /** @type {string[]} */ (args), {
      stdio: rtspStdio,
    });
  } catch (err) {
    log.error(cam, 'RTSP decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
    return;
  }

  const spawnMonoMs = TRACE_ENABLED ? performance.now() : 0;
  let decodedFramesInSpawn = 0;
  const getLastStderrLine = attachDecoderStreams(cam, rtspProcess, {
    sessionId: mySession,
    audioEnabled,
    onCompleteFrame: (frameBuf, now) => {
      decodedFramesInSpawn += 1;
      handleDecodedRtspFrame(cam, frameBuf, now);
    },
  });

  let settled = false;
  rtspProcess.on('error', (e) => {
    log.error(cam, 'RTSP decoder process error: ' + formatErrorMessage(e));
    if (settled) {
      return;
    }
    settled = true;
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {mode: DEC_TRACE_MODE_RTSP, code: -1, uptimeMs, frames: decodedFramesInSpawn});
    }
    const wasAttached = decoder.detachIfMatch(rtspProcess, true);
    if ((wasAttached || !decoder.hasProcess()) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  rtspProcess.on('exit', (exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {
        mode: DEC_TRACE_MODE_RTSP,
        code: exitCode,
        uptimeMs,
        frames: decodedFramesInSpawn,
      });
    }
    const wasAttached = decoder.detachIfMatch(rtspProcess, true);
    if ((wasAttached || !decoder.hasProcess()) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const lastLine = getLastStderrLine(!session.isEstablishedRtsp());
      const preVideo = decodedFramesInSpawn === 0 && !session.isEstablishedRtsp();
      if (audioEnabled && preVideo && RTSP_NO_AUDIO_STREAM_STDERR_REGEX.test(lastLine)) {
        session.markRtspAudioAbsent(rtspUrl);
        log.debug(cam, 'RTSP stream has no audio track, respawning video-only decoder (session=' + mySession + ')');
        if (cam.canSpawnRtspDecoder(mySession)) {
          startRtspDecoder(cam, {audioEnabled: false});
        }
        return;
      }
      if (preVideo) {
        session.recordRtspRewakeHandshakeFailure(exitCode);
      }
      if ((session.isEstablishedRtsp() || cam.isRtspDirect()) && rtspDropCallback) {
        rtspDropCallback(cam, exitCode, lastLine);
        return;
      }
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, false);
      log.debug(
        cam,
        'RTSP decoder exited while camera waking/streaming (code=' +
          exitCode +
          ', session=' +
          mySession +
          '): ' +
          lastLine +
          ' - retrying in ' +
          delayMs +
          'ms'
      );
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  if (settled) {
    return;
  }
  if (TRACE_ENABLED) {
    emitDecSpawnTrace(cam, DEC_TRACE_MODE_RTSP, rtspProcess.pid || 0);
  }
  decoder.attach(rtspProcess, Date.now(), audioEnabled);
  log.debug(cam, 'started FFmpeg RTSP pull decoder (session=' + mySession + ')');
}

/**
 * Schedules an RTSP decoder retry timer for a specific session ID.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Retry delay in milliseconds.
 */
scheduleRtspRetryForSession = (cam, mySession, delayMs) => {
  const session = cam.getSession();
  session.scheduleRtspDecoderRetry(delayMs, () => {
    if (cam.canSpawnRtspDecoder(mySession)) {
      startRtspDecoder(cam);
    }
  });
};

module.exports = {
  setRtspDropHandler,
  buildRtspDecoderArgs,
  handleDecodedRtspFrame,
  startRtspDecoder,
};
