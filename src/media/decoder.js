// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-session FFmpeg P2P Annex-B and HomeBase RTSP pull decoders,
 * keyframe detection, and raw A/V packet ingestion.
 */
'use strict';

const {spawn} = require('node:child_process');
const {
  W,
  H,
  FRAME,
  LIVE_FPS,
  AUDIO,
  RATE,
  STDERR_TAIL_MAX_CHARS,
  PROCESS_SIGNALS,
  STREAM_MODES,
  stripRtspUrlFragment,
} = require('../config');
const {log, formatLocalHm, formatErrorMessage} = require('../logger');
const {Camera} = require('../domain/camera');
const {ManagedTimer, computeBackoffMs} = require('../domain/timers');
const {pushFrameToEncoder} = require('./encoder');
const {HD_BT709_COLORSPACE_PREFIX, SCALE_BT709_TV_OPTIONS, FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} CameraInstance */

const P2P_VIDEO_PROBESIZE_BYTES = '32768';
const P2P_AUDIO_PROBESIZE_BYTES = '1024';
const P2P_PIPE_THREAD_QUEUE_SIZE = '16';
const RTSP_PROBESIZE_BYTES = '131072';
const RTSP_ANALYZEDURATION_US = '100000';
const RTSP_THREAD_QUEUE_SIZE = '32';
const DECODER_VIDEO_THREADS = '2';
const RTSP_SOCKET_TIMEOUT_US = '5000000';
const RTSP_DIRECT_SOCKET_TIMEOUT_US = '15000000';
const RTSP_RETRY_DELAY_MS = 750;
const RTSP_MAX_SPAWN_BACKOFF_MS = 15000;
const P2P_SPAWN_RETRY_DELAY_MS = 1000;
const P2P_MAX_SPAWN_BACKOFF_MS = 15000;
const DECODER_SIGKILL_DELAY_MS = 2000;
const AUDIO_EOF_FLUSH_TIMEOUT_MS = 5000;
const STARTUP_PROBE_CAPTURE_MS = 2000;
const MAX_DOWNLOAD_BUFFER_SECS = 120;
const RTSP_AUDIO_STDOUT_FD = 4;
const KEY_PACKET_SCAN_BYTES = 4096;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const H264_NAL_SPS = 7;
const HEVC_CODEC_REGEX = /265|hevc/i;

/** @type {((cam: Camera, why: string, opts?: { preemptedByViewer?: boolean, initiator?: string }) => void)|null} */
let stopCameraCallback = null;
/** @type {((cam: Camera, code: number|null, lastLine: string) => void)|null} */
let rtspDropCallback = null;
/** @type {typeof spawn} */
let decoderSpawnFn = spawn;
/**
 * @type {WeakMap<Camera, {
 *   p2pFailures: number,
 *   p2pRetryAfterAt: number,
 *   p2pSessionId: number,
 *   p2pRetryTimer: ManagedTimer,
 *   rtspSpawnFailures: number,
 *   rtspSessionId: number
 * }>}
 */
const decoderSpawnStateByCam = new WeakMap();

/**
 * Registers optional test/runtime hooks for the FFmpeg decoder manager.
 *
 * @param {{ spawn?: typeof spawn | null }} [hooks={}] - Decoder hooks.
 */
function configureDecoderHooks(hooks = {}) {
  if (hooks.spawn === null) {
    decoderSpawnFn = spawn;
  } else if (typeof hooks.spawn === 'function') {
    decoderSpawnFn = hooks.spawn;
  }
}

/**
 * Returns or initializes per-camera decoder spawn failure backoff tracking.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {{
 *   p2pFailures: number,
 *   p2pRetryAfterAt: number,
 *   p2pSessionId: number,
 *   p2pRetryTimer: ManagedTimer,
 *   rtspSpawnFailures: number,
 *   rtspSessionId: number
 * }}
 */
function getDecoderSpawnState(cam) {
  let state = decoderSpawnStateByCam.get(cam);
  if (!state) {
    state = {
      p2pFailures: 0,
      p2pRetryAfterAt: 0,
      p2pSessionId: -1,
      p2pRetryTimer: new ManagedTimer(),
      rtspSpawnFailures: 0,
      rtspSessionId: -1,
    };
    decoderSpawnStateByCam.set(cam, state);
  }
  return state;
}

/**
 * Records a P2P/backfill FFmpeg spawn failure and sets the exponential retry cooldown timestamp.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Session ID in which the spawn failed.
 * @returns {number} Backoff delay in milliseconds before the next P2P decoder spawn attempt.
 */
function recordP2pDecoderSpawnFailure(cam, sessionId) {
  const state = getDecoderSpawnState(cam);
  if (state.p2pSessionId !== sessionId) {
    state.p2pSessionId = sessionId;
    state.p2pFailures = 0;
  }
  const delayMs = computeBackoffMs({
    baseMs: P2P_SPAWN_RETRY_DELAY_MS,
    maxMs: P2P_MAX_SPAWN_BACKOFF_MS,
    attempt: state.p2pFailures,
  });
  state.p2pFailures++;
  state.p2pRetryAfterAt = Date.now() + delayMs;
  return delayMs;
}

/**
 * Returns true if a P2P/backfill session is inside a post-spawn-error backoff window.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean}
 */
function isP2pDecoderSpawnBackedOff(cam, now) {
  const state = decoderSpawnStateByCam.get(cam);
  const session = cam.getSession();
  if (!state || state.p2pSessionId !== session.getId()) {
    return false;
  }
  return now < state.p2pRetryAfterAt;
}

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
  const state = getDecoderSpawnState(cam);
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
 * Registers the callback used to stop a camera session once a 2-second startup snapshot probe completes.
 *
 * @param {((
 *   cam: Camera,
 *   why: string,
 *   opts?: { preemptedByViewer?: boolean, initiator?: string }
 * ) => void)|null} fn - Handler.
 */
function setDecoderStopHandler(fn) {
  stopCameraCallback = fn;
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
 * Builds the FFmpeg video scale filter string for a camera (preserving aspect ratio with dark
 * padding when preserveAspect is true, or scaling to WxH directly).
 *
 * @param {boolean} preserveAspect - Whether to preserve native aspect ratio.
 * @returns {string}
 */
function buildScaleFilter(preserveAspect) {
  if (!preserveAspect) {
    return HD_BT709_COLORSPACE_PREFIX + 'scale=' + W + ':' + H + ':flags=lanczos' + SCALE_BT709_TV_OPTIONS;
  }
  return (
    HD_BT709_COLORSPACE_PREFIX +
    'scale=' +
    W +
    ':' +
    H +
    ':flags=lanczos:force_original_aspect_ratio=decrease' +
    SCALE_BT709_TV_OPTIONS +
    ',pad=' +
    W +
    ':' +
    H +
    ':(ow-iw)/2:(oh-ih)/2:color=0x1c1c1c'
  );
}

/**
 * Builds the FFmpeg CLI arguments for a low-latency P2P Annex-B video-only decoder.
 * Audio is decoded by a separate lightweight FFmpeg child to prevent audio pipe
 * starvation from blocking video decoder output during bursty HomeBase 3 P2P backfill.
 *
 * @param {string} vfmt - Input video format ('hevc' or 'h264').
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @returns {readonly string[]}
 */
function buildP2pDecoderArgs(vfmt, scaleFilter) {
  return new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags()
    .append(
      '-probesize',
      P2P_VIDEO_PROBESIZE_BYTES,
      '-analyzeduration',
      '0',
      '-thread_queue_size',
      P2P_PIPE_THREAD_QUEUE_SIZE,
      '-threads',
      DECODER_VIDEO_THREADS,
      '-f',
      vfmt,
      '-i',
      'pipe:0'
    )
    .append('-map', '0:v', '-vf', scaleFilter)
    .withRawYuvOutput()
    .build();
}

/**
 * Builds the FFmpeg CLI arguments for a lightweight standalone P2P AAC audio decoder.
 * This separate child process decodes AAC to s16le PCM, preventing the mux scheduler
 * stall that occurs when sparse AAC frames arrive during bursty video playback.
 *
 * @returns {readonly string[]}
 */
function buildP2pAudioDecoderArgs() {
  return new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags()
    .append(
      '-probesize',
      P2P_AUDIO_PROBESIZE_BYTES,
      '-analyzeduration',
      '0',
      '-thread_queue_size',
      P2P_PIPE_THREAD_QUEUE_SIZE,
      '-f',
      'aac',
      '-i',
      'pipe:0',
      '-ar',
      String(RATE),
      '-ac',
      '1',
      '-f',
      's16le',
      'pipe:1'
    )
    .build();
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
    scaleFilter
  );
}

/**
 * Builds the FFmpeg CLI arguments for a low-latency HomeBase or direct RTSP pull decoder.
 *
 * @param {string} rtspUrl - HomeBase or direct RTSP stream URL.
 * @param {string} scaleFilter - FFmpeg -vf scale filter string.
 * @param {{ directRtsp?: boolean }} [opts={}] - RTSP decoder transport options.
 * @returns {readonly string[]}
 */
function buildRtspDecoderArgs(rtspUrl, scaleFilter, opts = {}) {
  const socketTimeoutUs = opts && opts.directRtsp ? RTSP_DIRECT_SOCKET_TIMEOUT_US : RTSP_SOCKET_TIMEOUT_US;
  return new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags()
    .append(
      '-rtsp_transport',
      'tcp',
      '-timeout',
      socketTimeoutUs,
      '-probesize',
      RTSP_PROBESIZE_BYTES,
      '-analyzeduration',
      RTSP_ANALYZEDURATION_US,
      '-thread_queue_size',
      RTSP_THREAD_QUEUE_SIZE,
      '-threads',
      DECODER_VIDEO_THREADS,
      '-i',
      stripRtspUrlFragment(rtspUrl),
      '-map',
      '0:v:0',
      '-vf',
      buildRtspVideoFilter(scaleFilter)
    )
    .withRawYuvOutput()
    .withS16leAudioOutput(AUDIO, '0:a:0?', RATE)
    .build();
}

/**
 * Appends a decoded s16le PCM audio chunk to a camera's audio queue, dropping oldest chunks
 * if the buffer exceeds 1 second of live audio (or MAX_DOWNLOAD_BUFFER_SECS during clip download).
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} chunk - Raw s16le PCM buffer.
 */
function appendAudioPcmChunk(cam, chunk) {
  cam.appendAudioChunk(chunk, RATE * 2, RATE * 2 * MAX_DOWNLOAD_BUFFER_SECS);
}

/**
 * Updates the camera live frame buffers, lastSeen timestamp, and pushes the frame to the encoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} frameBuf - Frame buffer assigned to cam.frame and cam.lastFrame.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function commitDecodedFrame(cam, frameBuf, now) {
  cam.recordDecodedFrame(frameBuf, frameBuf, {now, lastSeenHm: formatLocalHm(new Date(now))});
  pushFrameToEncoder(cam, now);
}

/**
 * Processes a complete decoded YUV420p frame from a P2P livestream or clip download decoder.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Uint8Array} rawBuf - Raw frame buffer of length FRAME.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function handleDecodedP2pFrame(cam, rawBuf, now) {
  const spawnState = decoderSpawnStateByCam.get(cam);
  if (spawnState) {
    spawnState.p2pFailures = 0;
    spawnState.p2pRetryAfterAt = 0;
  }
  const session = cam.getSession();
  const frames = cam.getFrames();
  if (session.isBackfillPlayback()) {
    if (!cam.acceptBackfillDecodedFrame()) {
      return;
    }
    const frameCopy = frames.acquireDownloadFrameBuffer(rawBuf);
    if (!cam.bufferDownloadFrame(frameCopy, LIVE_FPS * MAX_DOWNLOAD_BUFFER_SECS)) {
      commitDecodedFrame(cam, frameCopy, now);
    }
    return;
  }

  if (frames.getBufferedLiveFrameCount() > 0) {
    pushFrameToEncoder(cam, now);
  }
  if (cam.bufferLiveFrame(rawBuf, now)) {
    pushFrameToEncoder(cam, now);
  } else {
    const slot = frames.acquireNextLiveFrameSlot(rawBuf);
    commitDecodedFrame(cam, slot, now);
  }

  if (cam.isStartupProbeCaptureComplete(now, STARTUP_PROBE_CAPTURE_MS) && cam.finishStartupProbe(now)) {
    if (stopCameraCallback) {
      stopCameraCallback(cam, 'startup snapshot captured after 2s stable video', {
        preemptedByViewer: false,
        initiator: 'bridge-startup-probe',
      });
    }
  }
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
  const spawnState = decoderSpawnStateByCam.get(cam);
  if (spawnState) {
    spawnState.rtspSpawnFailures = 0;
  }
  const {isFirstVideo, isRewakeResume, elapsedSec} = cam.markRtspFrameReceived(now);
  const session = cam.getSession();
  if (isFirstVideo) {
    const sessionId = isNum ? session.getId() : nowOrMeta.sessionId;
    log.info(cam, 'first RTSP video ' + elapsedSec + ' s after wake (session=' + sessionId + ')');
  } else if (isRewakeResume) {
    const sessionId = isNum ? session.getId() : nowOrMeta.sessionId;
    log.debug(cam, 'RTSP video resumed ' + elapsedSec + ' s after mid-session re-wake (session=' + sessionId + ')');
  }
  const frames = cam.getFrames();
  if (frames.getBufferedLiveFrameCount() > 0) {
    pushFrameToEncoder(cam, now);
  }
  if (cam.bufferLiveFrame(rawBuf, now)) {
    pushFrameToEncoder(cam, now);
  } else {
    const slot = frames.acquireNextLiveFrameSlot(rawBuf);
    commitDecodedFrame(cam, slot, now);
  }
}

const ignorePipeWriteError = () => {};

/**
 * Returns true when a child process readable pipe is still open and supports `.once('close', ...)`.
 *
 * @param {import("node:stream").Readable|import("node:events").EventEmitter|null|undefined} stream - Candidate pipe.
 * @returns {stream is import("node:stream").Readable}
 */
function hasUnclosedReadablePipe(stream) {
  return Boolean(
    stream &&
    ('closed' in stream || 'readableEnded' in stream) &&
    !('closed' in stream && stream.closed) &&
    !('readableEnded' in stream && stream.readableEnded) &&
    typeof stream.once === 'function'
  );
}

/**
 * @typedef {{
 *   pid?: number,
 *   exitCode?: number|null,
 *   signalCode?: string|null,
 *   stdin?: { end?: () => unknown }|null,
 *   kill?: (signal?: NodeJS.Signals|number) => unknown,
 *   once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 * }} SignallableDecoderChild
 */

/**
 * Returns true when a child process has already reported an exit code or terminating signal.
 *
 * @param {{ exitCode?: number|null, signalCode?: string|null }|null|undefined} proc - Candidate child process.
 * @returns {boolean}
 */
function hasChildProcessExited(proc) {
  return proc
    ? (proc.exitCode !== null && proc.exitCode !== undefined) ||
        (proc.signalCode !== null && proc.signalCode !== undefined)
    : true;
}

/**
 * Closes stdin and terminates an FFmpeg child process with SIGTERM followed by a 2s SIGKILL escalation.
 *
 * @param {SignallableDecoderChild|null|undefined} proc - Target FFmpeg child process or test double.
 * @param {ManagedTimer} killTimer - Timer governing the SIGKILL escalation window.
 */
function stopDecoderChild(proc, killTimer) {
  killTimer.clear();
  if (!proc) {
    return;
  }
  try {
    if (proc.stdin && proc.stdin.end) {
      proc.stdin.end();
    }
  } catch (err) {
    // Ignore errors when closing decoder stdin.
  }
  if (!Camera.canSignalProcess(proc) || hasChildProcessExited(proc)) {
    return;
  }
  let exited = false;
  const onExit = () => {
    exited = true;
    killTimer.clear();
  };
  if (typeof proc.once === 'function') {
    proc.once('exit', onExit);
  }
  try {
    if (proc.kill) {
      proc.kill(PROCESS_SIGNALS.SIGTERM);
    }
  } catch (err) {
    // Ignore errors when sending SIGTERM.
  }
  if (exited || hasChildProcessExited(proc)) {
    if (typeof proc.removeListener === 'function') {
      proc.removeListener('exit', onExit);
    }
    killTimer.clear();
    return;
  }
  killTimer.after(DECODER_SIGKILL_DELAY_MS, () => {
    if (typeof proc.removeListener === 'function') {
      proc.removeListener('exit', onExit);
    }
    if (exited || !Camera.canSignalProcess(proc) || hasChildProcessExited(proc)) {
      return;
    }
    try {
      if (proc.kill) {
        proc.kill(PROCESS_SIGNALS.SIGKILL);
      }
    } catch (err) {
      // Ignore errors if decoder already exited before SIGKILL.
    }
  });
}

/**
 * Owns a P2P video FFmpeg child and optional standalone AAC audio FFmpeg child together with their
 * EOF audio drain coordination and SIGTERM/SIGKILL teardown.
 */
class P2pDecoderPair {
  /**
   * @param {import("child_process").ChildProcess} videoProc - Spawned video FFmpeg child.
   * @param {import("child_process").ChildProcess|null} audioProc - Optional spawned AAC audio FFmpeg child.
   */
  constructor(videoProc, audioProc) {
    /** @type {import("child_process").ChildProcess} */
    this.videoProc = videoProc;
    /** @type {import("child_process").ChildProcess|null} */
    this.audioProc = audioProc;
    /** @type {import("node:stream").Writable|null} */
    this.stdin = videoProc.stdin;
    /** @type {import("node:stream").Readable|null} */
    this.stdout = videoProc.stdout;
    /** @type {import("node:stream").Readable|null} */
    this.stderr = videoProc.stderr;
    /** @type {import("node:stream").Writable|null} */
    this.audioStdin = audioProc ? audioProc.stdin : null;
    /** @type {import("node:stream").Readable|null} */
    this.audioStdout = audioProc ? audioProc.stdout : null;
    /** @type {boolean} */
    this.inputFlushing = false;
    /** @type {boolean} */
    this.audioSettled = !audioProc;
    /** @type {ManagedTimer} */
    this.audioEofTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.videoKillTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.audioKillTimer = new ManagedTimer();
    /** @type {(() => void)|null} */
    this.onAudioSettled = null;
  }

  /**
   * Marks input pipes as flushing EOF so an exiting video child waits for trailing PCM audio.
   */
  markInputFlushing() {
    if (!this.audioSettled) {
      this.inputFlushing = true;
    }
  }

  /**
   * Detaches the audio child stdin reference once the audio child errors or exits.
   */
  clearAudioStdin() {
    this.audioStdin = null;
  }

  /**
   * Marks the standalone AAC audio child settled, clears its EOF timer, and runs any deferred detach callback.
   */
  settleAudio() {
    if (this.audioSettled) {
      return;
    }
    this.audioSettled = true;
    this.audioEofTimer.clear();
    const cb = this.onAudioSettled;
    this.onAudioSettled = null;
    if (cb) {
      cb();
    }
  }

  /**
   * Returns true when an exiting video decoder should wait for the standalone audio child to finish EOF drain.
   *
   * @param {boolean} isBackfill - Whether the session is playing a backfill clip.
   * @param {number|null} code - Video FFmpeg exit code.
   * @returns {boolean}
   */
  shouldWaitForAudioEof(isBackfill, code) {
    return !this.audioSettled ? Boolean(this.inputFlushing || (isBackfill && code === 0)) : false;
  }

  /**
   * Registers a bounded EOF drain callback for the standalone audio child.
   *
   * @param {{ timeoutMs: number, onTimeout: () => void, onSettled: () => void }} opts - EOF wait callbacks.
   */
  waitForAudioEof(opts) {
    if (this.audioSettled) {
      opts.onSettled();
      return;
    }
    this.onAudioSettled = opts.onSettled;
    this.audioEofTimer.after(opts.timeoutMs, () => {
      const pendingCb = this.onAudioSettled;
      this.stopAudio();
      opts.onTimeout();
      if (pendingCb) {
        pendingCb();
      }
    });
  }

  /**
   * Terminates only the standalone AAC audio child and clears any pending EOF timer.
   */
  stopAudio() {
    this.audioSettled = true;
    this.audioEofTimer.clear();
    this.onAudioSettled = null;
    this.audioStdin = null;
    stopDecoderChild(this.audioProc, this.audioKillTimer);
  }

  /**
   * Terminates both the standalone AAC audio child and the video FFmpeg child.
   */
  stop() {
    this.stopAudio();
    stopDecoderChild(this.videoProc, this.videoKillTimer);
  }
}

/**
 * Attaches stdout rawvideo frame chunking, audio PCM pipe ingestion, and stderr tail
 * buffering to a spawned FFmpeg decoder process or P2P decoder pair.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair|import("child_process").ChildProcess} decoder - Spawned decoder pair or RTSP process.
 * @param {{
 *   sessionId: number,
 *   onCompleteFrame: (buf: Uint8Array, now: number) => void,
 * }} streamOpts - Decoder session ID and complete-frame callback.
 * @returns {(includeAllLines?: boolean) => string} Getter returning cleaned stderr diagnostic line(s).
 */
function attachDecoderStreams(cam, decoder, streamOpts) {
  const {sessionId, onCompleteFrame} = streamOpts;
  const frames = cam.getFrames();
  const frameScratchBuffer = frames.acquireDecoderReadBuffer();
  let bufferedBytes = 0;
  const session = cam.getSession();
  if (decoder.stdout) {
    decoder.stdout.on('data', (/** @type {Buffer} */ rawChunk) => {
      if (!session.isActiveDecoder(decoder, sessionId)) {
        bufferedBytes = 0;
        return;
      }
      let readCursor = 0;
      const chunkByteLen = rawChunk.length;
      while (readCursor < chunkByteLen) {
        const remainingFrameBytes = FRAME - bufferedBytes;
        const availableChunkBytes = chunkByteLen - readCursor;
        const copyByteCount = remainingFrameBytes < availableChunkBytes ? remainingFrameBytes : availableChunkBytes;
        rawChunk.copy(frameScratchBuffer, bufferedBytes, readCursor, readCursor + copyByteCount);
        bufferedBytes += copyByteCount;
        readCursor += copyByteCount;
        if (bufferedBytes >= FRAME) {
          if (session.isActiveDecoder(decoder, sessionId)) {
            onCompleteFrame(frameScratchBuffer, Date.now());
          }
          bufferedBytes = 0;
        }
      }
    });
  }

  const audioStdout = AUDIO
    ? decoder instanceof P2pDecoderPair
      ? decoder.audioStdout
      : decoder.stdio
        ? decoder.stdio[RTSP_AUDIO_STDOUT_FD]
        : null
    : null;
  if (audioStdout && typeof audioStdout.on === 'function') {
    audioStdout.on('data', (/** @type {Uint8Array} */ audioChunk) => {
      if (session.isActiveDecoder(decoder, sessionId)) {
        appendAudioPcmChunk(cam, audioChunk);
      }
    });
  }

  const stderrSource = decoder instanceof P2pDecoderPair ? decoder.videoProc : decoder;
  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(stderrSource, STDERR_TAIL_MAX_CHARS);
  return (includeAllLines = false) =>
    includeAllLines ? stderrCollector.getSummary() || stderrCollector.getLastLine() : stderrCollector.getLastLine();
}

/**
 * Defers detaching `dec` until video stdout closes and any active EOF audio flush finishes (bounded by timeout).
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting decoder handle.
 * @param {P2pDecoderPair|null} pairWaitingAudio - Active P2P pair when waiting for audio EOF, else null.
 */
function deferP2pDecoderDetach(cam, dec, pairWaitingAudio) {
  const session = cam.getSession();
  let videoStdoutDone = !session.shouldDeferDecoderDetachOnExit(dec);
  let audioFlushDone = !pairWaitingAudio;
  const finishDeferredDetach = () => {
    if (!videoStdoutDone || !audioFlushDone) {
      return;
    }
    if (session.isDecoderProcess(dec)) {
      session.resumeDecoderStdout();
    }
    session.detachDecoderIfMatch(dec, false);
  };
  if (!videoStdoutDone) {
    const onVideoStdoutClose = () => {
      videoStdoutDone = true;
      finishDeferredDetach();
    };
    if (dec.stdout && typeof dec.stdout.once === 'function') {
      dec.stdout.once('close', onVideoStdoutClose);
    } else if (dec.stdout && typeof dec.stdout.on === 'function') {
      dec.stdout.on('close', onVideoStdoutClose);
    }
  }
  if (pairWaitingAudio) {
    pairWaitingAudio.waitForAudioEof({
      timeoutMs: AUDIO_EOF_FLUSH_TIMEOUT_MS,
      onTimeout: () => {
        if (session.isDecoderProcess(pairWaitingAudio)) {
          session.drainPendingDecoderInput(AUDIO);
        }
      },
      onSettled: () => {
        audioFlushDone = true;
        finishDeferredDetach();
      },
    });
  }
  if (cam.shouldResumePausedDecoderOnExit()) {
    session.resumeDecoderStdout();
  }
}

/**
 * Handles FFmpeg P2P/backfill decoder process exit without discarding unread tail frames
 * or queued/buffered PCM audio that are still flushing on EOF.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting FFmpeg decoder handle.
 * @param {{
 *   sessionId: number,
 *   code: number|null,
 *   getLastStderrLine?: (includeAllLines?: boolean) => string,
 * }} exitMeta - Exiting session identifier, exit code, and optional stderr getter.
 */
function handleP2pDecoderExit(cam, dec, exitMeta) {
  const {sessionId: mySession, code, getLastStderrLine = () => ''} = exitMeta;
  const session = cam.getSession();
  const pair = dec instanceof P2pDecoderPair ? dec : null;
  const waitAudioFlush = Boolean(
    pair && session.isDecoderProcess(pair) && pair.shouldWaitForAudioEof(session.isBackfillPlayback(), code)
  );
  if (pair && !waitAudioFlush) {
    pair.stopAudio();
  }
  if (session.shouldDeferDecoderDetachOnExit(dec) || waitAudioFlush) {
    deferP2pDecoderDetach(cam, dec, waitAudioFlush ? pair : null);
    return;
  }
  if (session.isDecoderProcess(dec)) {
    session.resumeDecoderStdout();
  }
  if (session.detachDecoderIfMatch(dec, false)) {
    if (cam.shouldLogUnexpectedDecoderExit(mySession, code)) {
      log.warn(
        cam,
        'decoder exited while stream active (initiator=ffmpeg-decoder, code=' +
          code +
          ', session=' +
          mySession +
          '): ' +
          getLastStderrLine(!session.hasGotVideo())
      );
    }
  }
}

/**
 * Schedules a deferred P2P/backfill decoder spawn retry when queued packets remain on the active session.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Backoff delay in milliseconds.
 */
function scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs) {
  const session = cam.getSession();
  getDecoderSpawnState(cam).p2pRetryTimer.after(delayMs, () => {
    if (!session.hasDecoderProcess() && session.isCurrent(mySession) && session.hasPendingVideoPackets()) {
      startDecoder(cam);
    }
  });
}

/**
 * Spawns the standalone lightweight P2P AAC audio decoder child when AUDIO is enabled.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {import("child_process").ChildProcess|null}
 */
function spawnP2pAudioChild(cam) {
  if (!AUDIO) {
    return null;
  }
  const audioArgs = buildP2pAudioDecoderArgs();
  try {
    return decoderSpawnFn('ffmpeg', /** @type {string[]} */ (audioArgs), {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    log.debug(cam, 'audio decoder spawn error (non-fatal): ' + formatErrorMessage(err));
    return null;
  }
}

/**
 * Wires error, exit, and close lifecycle handlers onto a P2P decoder pair's standalone audio child.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair} pair - Owning P2P decoder pair.
 */
function bindP2pAudioLifecycle(cam, pair) {
  const audioDec = pair.audioProc;
  if (!audioDec) {
    return;
  }
  const session = cam.getSession();
  audioDec.on('error', (/** @type {Error} */ err) => {
    pair.clearAudioStdin();
    if (session.isDecoderProcess(pair)) {
      session.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder error (non-fatal): ' + formatErrorMessage(err));
    pair.settleAudio();
  });
  audioDec.on('exit', (/** @type {number|null} */ code) => {
    pair.clearAudioStdin();
    if (session.isDecoderProcess(pair)) {
      session.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder exited (code=' + code + ')');
    if (hasUnclosedReadablePipe(audioDec.stdout)) {
      audioDec.stdout.once('close', () => pair.settleAudio());
      return;
    }
    pair.settleAudio();
  });
  if (typeof audioDec.on === 'function') {
    audioDec.on('close', () => pair.settleAudio());
  }
}

/**
 * Spawns a low-latency per-session FFmpeg decoder pair for an active camera livestream or backfill download.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [codec=cam.getSession().getVideoCodec()] - Video codec name reported by eufy-security-ws.
 */
function startDecoder(cam, codec = cam.getSession().getVideoCodec()) {
  const session = cam.getSession();
  const mySession = session.getId();
  const vfmt = HEVC_CODEC_REGEX.test(codec) ? 'hevc' : 'h264';
  const scaleFilter = buildScaleFilter(cam.getPreserveAspect());
  const args = buildP2pDecoderArgs(vfmt, scaleFilter);

  /** @type {import("child_process").ChildProcess} */
  let videoProc;
  try {
    videoProc = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
    return;
  }

  const pair = new P2pDecoderPair(videoProc, spawnP2pAudioChild(cam));
  bindP2pAudioLifecycle(cam, pair);
  if (pair.stdin) {
    pair.stdin.on('error', ignorePipeWriteError);
    pair.stdin.on('drain', () => session.drainPendingDecoderInput(AUDIO, true));
  }
  if (pair.audioStdin) {
    pair.audioStdin.on('error', ignorePipeWriteError);
    pair.audioStdin.on('drain', () => session.drainPendingDecoderInput(AUDIO, true));
  }

  const getLastStderrLine = attachDecoderStreams(cam, pair, {
    sessionId: mySession,
    onCompleteFrame: (frameBuf, now) => {
      handleDecodedP2pFrame(cam, frameBuf, now);
    },
  });

  let settled = false;
  videoProc.on('error', (/** @type {Error} */ e) => {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(e));
    if (settled) {
      return;
    }
    settled = true;
    pair.stopAudio();
    if (session.isDecoderProcess(pair)) {
      session.resumeDecoderStdout();
    }
    if (session.detachDecoderIfMatch(pair, false) && session.isCurrent(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
  });

  videoProc.on('exit', (/** @type {number|null} */ exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    handleP2pDecoderExit(cam, pair, {
      sessionId: mySession,
      code: exitCode,
      getLastStderrLine,
    });
  });

  if (settled) {
    return;
  }
  session.attachDecoder(pair);
  log.debug(cam, 'started FFmpeg decoder (codec=' + vfmt + ', session=' + mySession + ')');
}

/**
 * Schedules an RTSP decoder retry timer for a specific session ID.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Retry delay in milliseconds.
 */
function scheduleRtspRetryForSession(cam, mySession, delayMs) {
  const session = cam.getSession();
  session.scheduleRtspDecoderRetry(delayMs, () => {
    if (cam.canSpawnRtspDecoder(mySession)) {
      startRtspDecoder(cam);
    }
  });
}

/**
 * Spawns a low-latency FFmpeg RTSP client decoder that pulls directly from a camera's HomeBase
 * RTSP URL without using the shared P2P livestream slot.
 *
 * @param {Camera} cam - Camera state object.
 */
function startRtspDecoder(cam) {
  const session = cam.getSession();
  session.clearRtspRetryTimer();
  const mySession = session.getId();
  const rtspUrl = cam.getRtspUrl();
  const scaleFilter = buildScaleFilter(cam.getPreserveAspect());
  const args = buildRtspDecoderArgs(rtspUrl, scaleFilter, {directRtsp: cam.isRtspDirect()});

  /** @type {import("child_process").ChildProcess} */
  let rtspProcess;
  try {
    rtspProcess = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: ['ignore', 'pipe', 'pipe', 'ignore', AUDIO ? 'pipe' : 'ignore'],
    });
  } catch (err) {
    log.error(cam, 'RTSP decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
    return;
  }
  session.attachDecoder(rtspProcess, Date.now());
  log.debug(cam, 'started FFmpeg RTSP pull decoder (session=' + mySession + ')');

  const getLastStderrLine = attachDecoderStreams(cam, rtspProcess, {
    sessionId: mySession,
    onCompleteFrame: (frameBuf, now) => {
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
    if (session.detachDecoderIfMatch(rtspProcess, true) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  rtspProcess.on('exit', (exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    if (session.detachDecoderIfMatch(rtspProcess, true) && session.isCurrent(mySession, STREAM_MODES.RTSP)) {
      const lastLine = getLastStderrLine(!session.isEstablishedRtsp());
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
}

/**
 * Closes the active FFmpeg decoder's video and audio input pipes on EOF (such as when a
 * HomeBase clip download completes) so FFmpeg flushes any buffered frames in its H.265/H.264
 * reorder buffer to stdout before exiting cleanly.
 *
 * @param {Camera} cam - Camera state object.
 */
function flushDecoderInput(cam) {
  const session = cam.getSession();
  if (!session.hasDecoderProcess()) {
    return;
  }
  session.markDecoderInputEnded();
}

/**
 * Stops a camera's active FFmpeg decoder process (or P2P video/audio pair) and clears its temporary A/V buffers.
 *
 * @param {Camera} targetCam - Camera state object.
 */
function stopDecoder(targetCam) {
  const spawnState = decoderSpawnStateByCam.get(targetCam);
  if (spawnState) {
    spawnState.p2pRetryTimer.clear();
  }
  const activeDec = targetCam.detachDecoder();
  if (!activeDec) {
    return;
  }
  if (activeDec instanceof P2pDecoderPair) {
    activeDec.stop();
    return;
  }
  stopDecoderChild(activeDec, new ManagedTimer());
}

/**
 * Converts a serialized Buffer payload from eufy-security-ws into a Node.js Buffer.
 *
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload|null|undefined} eventPayload - Event payload.
 * @returns {Uint8Array}
 */
function extractPacketBytes(eventPayload) {
  const rawBuffer = eventPayload && eventPayload.buffer;
  if (!rawBuffer) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(rawBuffer)) {
    return rawBuffer;
  }
  if (typeof rawBuffer === 'object' && 'data' in rawBuffer && Array.isArray(rawBuffer.data)) {
    return Buffer.from(rawBuffer.data);
  }
  return Buffer.from(/** @type {ArrayLike<number>} */ (rawBuffer));
}

/**
 * Returns the byte index immediately following an Annex-B start code (00 00 01 or 00 00 00 01)
 * at position 'scanOffset', or -1 if no start code begins at 'scanOffset'.
 *
 * @param {Uint8Array} packetBuf - Raw video packet buffer.
 * @param {number} scanOffset - Current scan index.
 * @returns {number}
 */
function findNalHeaderOffset(packetBuf, scanOffset) {
  if (packetBuf[scanOffset] !== 0 || packetBuf[scanOffset + 1] !== 0) {
    return -1;
  }
  const thirdByte = packetBuf[scanOffset + 2];
  if (thirdByte === 1) {
    return scanOffset + 3;
  }
  if (thirdByte === 0 && packetBuf[scanOffset + 3] === 1) {
    return scanOffset + 4;
  }
  return -1;
}

/**
 * Inspects an Annex-B video packet to determine whether it contains codec parameter sets
 * (HEVC VPS=32 / SPS=33, or H.264 SPS=7) required for FFmpeg to initialize a decoder cleanly.
 *
 * @param {Uint8Array} packetBuf - Raw video packet buffer.
 * @param {string} codecName - Video codec string ('H264' or 'H265').
 * @returns {boolean} True if the packet starts with a keyframe parameter set.
 */
function isKeyPacket(packetBuf, codecName) {
  const isHevcCodec = HEVC_CODEC_REGEX.test(codecName);
  const maxScanOffset = Math.min(packetBuf.length - 4, KEY_PACKET_SCAN_BYTES);
  for (let pos = 0; pos < maxScanOffset; pos++) {
    const headerOffset = findNalHeaderOffset(packetBuf, pos);
    if (headerOffset < 0 || headerOffset >= packetBuf.length) {
      continue;
    }
    const headerByte = packetBuf[headerOffset];
    const unitType = isHevcCodec ? (headerByte >>> 1) & 0x3f : headerByte & 0x1f;
    const matchesParameterSet = isHevcCodec
      ? unitType === HEVC_NAL_VPS || unitType === HEVC_NAL_SPS
      : unitType === H264_NAL_SPS;
    if (matchesParameterSet) {
      return true;
    }
    pos = headerOffset;
  }
  return false;
}

/**
 * Handles an incoming raw video packet from eufy-security-ws.
 *
 * @param {Camera} targetCam - Camera state object.
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload} videoEvent - Livestream video data event.
 */
function onVideo(targetCam, videoEvent) {
  const session = targetCam.getSession();
  if (!session.canIngestP2pPacket()) {
    return;
  }

  const meta = videoEvent.metadata || {};
  const codec = meta.videoCodec || 'H265';
  const width = Number(meta.videoWidth) || 0;
  const height = Number(meta.videoHeight) || 0;
  const sourceFps = Number(meta.videoFPS) || 0;

  if (session.hasCodecChanged(codec)) {
    log.info(
      targetCam,
      'stream codec changed (' +
        session.getVideoCodec() +
        ' -> ' +
        codec +
        '), resetting decoder (initiator=camera-stream)'
    );
    stopDecoder(targetCam);
  } else if (session.hasDecoderProcess() && session.hasResolutionChanged(width, height)) {
    log.debug(
      targetCam,
      'stream resolution changed in-band (' + session.getDimensionsSummary() + ' -> ' + width + 'x' + height + ')'
    );
    session.updateStreamFormat(codec, width, height);
  }

  const packetNow = Date.now();
  const packetBytes = extractPacketBytes(videoEvent);
  if (!session.hasDecoderProcess()) {
    if (
      isP2pDecoderSpawnBackedOff(targetCam, packetNow) ||
      (!isKeyPacket(packetBytes, codec) && !session.isBackfillPlayback())
    ) {
      return;
    }
    session.updateStreamFormat(codec, width, height);
    startDecoder(targetCam);
  }
  session.enqueueOrWriteVideoPacket(packetBytes);
  const {isFirstVideo, elapsedSec} = targetCam.markP2pVideoPacketReceived(packetNow, sourceFps);
  if (isFirstVideo) {
    log.info(
      targetCam,
      'first video (' +
        codec +
        ' ' +
        width +
        'x' +
        height +
        ') ' +
        elapsedSec +
        ' s after wake (session=' +
        session.getId() +
        ')'
    );
  }
}

/**
 * Handles an incoming raw AAC audio packet from eufy-security-ws and forwards it to the active decoder.
 *
 * @param {Camera} targetCam - Camera state object.
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload} audioEvent - Livestream audio data event.
 */
function onAudio(targetCam, audioEvent) {
  const session = targetCam.getSession();
  if (session.canIngestP2pPacket() && AUDIO) {
    session.enqueueOrWriteAudioPacket(extractPacketBytes(audioEvent));
  }
}

module.exports = {
  configureDecoderHooks,
  setDecoderStopHandler,
  setRtspDropHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  buildRtspDecoderArgs,
  findNalHeaderOffset,
  isKeyPacket,
  attachDecoderStreams,
  handleDecodedP2pFrame,
  handleDecodedRtspFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  startRtspDecoder,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
};
