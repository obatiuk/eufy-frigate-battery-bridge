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
const {FfmpegArgsBuilder} = require('./ffmpeg-args');

/** @typedef {import("../domain/camera").Camera} CameraInstance */

const P2P_VIDEO_PROBESIZE_BYTES = '32768';
const P2P_AUDIO_PROBESIZE_BYTES = '1024';
const P2P_PIPE_THREAD_QUEUE_SIZE = '16';
const RTSP_PROBESIZE_BYTES = '524288';
const RTSP_ANALYZEDURATION_US = '1000000';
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
 * @typedef {{
 *   proc: import("child_process").ChildProcess,
 *   inputFlushing: boolean,
 *   settled: boolean,
 *   eofTimer: ManagedTimer,
 *   onSettled: (() => void)|null,
 * }} AudioDecoderEntry
 */
/** @type {WeakMap<Camera, import("../domain/camera/stream-session").DecoderProcessLike>} */
const activeP2pDecoderByCam = new WeakMap();
/** @type {WeakMap<import("../domain/camera/stream-session").DecoderProcessLike, AudioDecoderEntry>} */
const audioDecoderByVideoDecoder = new WeakMap();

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
  if (!state || state.p2pSessionId !== cam.getSessionId()) {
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
    return 'scale=' + W + ':' + H + ':flags=lanczos';
  }
  return (
    'scale=' +
    W +
    ':' +
    H +
    ':flags=lanczos:force_original_aspect_ratio=decrease,pad=' +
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
    "select='if(isnan(t),1,if(not(ld(1))+lt(t,ld(0)-2),st(1,1)*0+st(0,t+1/" +
    LIVE_FPS +
    ')+1,if(gte(t,ld(0)-0.004),st(0,max(t-0.5/' +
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
  if (cam.isBackfillPlayback()) {
    const frameCopy = cam.acquireDownloadFrameBuffer(rawBuf);
    if (!cam.bufferDownloadFrame(frameCopy, LIVE_FPS * MAX_DOWNLOAD_BUFFER_SECS)) {
      commitDecodedFrame(cam, frameCopy, now);
    }
    return;
  }

  if (cam.bufferLiveFrame(rawBuf, now)) {
    pushFrameToEncoder(cam, now);
  } else {
    const slot = cam.acquireNextLiveFrameSlot(rawBuf);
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
  if (isFirstVideo) {
    const sessionId = isNum ? cam.getSessionId() : nowOrMeta.sessionId;
    log.info(cam, 'first RTSP video ' + elapsedSec + ' s after wake (session=' + sessionId + ')');
  } else if (isRewakeResume) {
    const sessionId = isNum ? cam.getSessionId() : nowOrMeta.sessionId;
    log.debug(cam, 'RTSP video resumed ' + elapsedSec + ' s after mid-session re-wake (session=' + sessionId + ')');
  }
  if (cam.bufferLiveFrame(rawBuf, now)) {
    pushFrameToEncoder(cam, now);
  } else {
    const slot = cam.acquireNextLiveFrameSlot(rawBuf);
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
 * Marks a standalone P2P audio decoder entry settled, clears its EOF timer, and fires any deferred detach callback.
 *
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} videoDec - Parent video decoder process.
 * @param {AudioDecoderEntry} audioEntry - Tracked audio decoder state.
 */
function settleAudioDecoderEntry(videoDec, audioEntry) {
  if (audioEntry.settled) {
    return;
  }
  audioEntry.settled = true;
  audioEntry.eofTimer.clear();
  audioDecoderByVideoDecoder.delete(videoDec);
  const cb = audioEntry.onSettled;
  audioEntry.onSettled = null;
  if (cb) {
    cb();
  }
}

/**
 * Stops the audio decoder child process spawned alongside the video decoder.
 *
 * @param {import("../domain/camera/stream-session").DecoderProcessLike|null} videoDec - Video decoder process.
 */
function stopAudioDecoderChild(videoDec) {
  if (!videoDec) {
    return;
  }
  const audioEntry = audioDecoderByVideoDecoder.get(videoDec);
  if (!audioEntry) {
    return;
  }
  audioEntry.settled = true;
  audioEntry.eofTimer.clear();
  audioEntry.onSettled = null;
  audioDecoderByVideoDecoder.delete(videoDec);
  const audioDec = audioEntry.proc;
  try {
    if (audioDec.stdin && audioDec.stdin.end) {
      audioDec.stdin.end();
    }
  } catch (err) {
    // Ignore errors when closing audio decoder stdin.
  }
  if (!Camera.canSignalProcess(audioDec)) {
    return;
  }
  try {
    if (audioDec.kill) {
      audioDec.kill(PROCESS_SIGNALS.SIGTERM);
    }
  } catch (err) {
    // Ignore errors when sending SIGTERM.
  }
  new ManagedTimer().after(DECODER_SIGKILL_DELAY_MS, () => {
    if (!Camera.canSignalProcess(audioDec)) {
      return;
    }
    try {
      if (audioDec.kill) {
        audioDec.kill(PROCESS_SIGNALS.SIGKILL);
      }
    } catch (err) {
      // Ignore errors if audio decoder already exited.
    }
  });
}

/**
 * Attaches stdout rawvideo frame chunking, audio PCM pipe ingestion, and stderr tail
 * buffering to a spawned FFmpeg decoder process.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("child_process").ChildProcess} decoderProcess - Spawned FFmpeg decoder.
 * @param {{
 *   sessionId: number,
 *   onCompleteFrame: (buf: Uint8Array, now: number) => void,
 * }} streamOpts - Decoder session ID and complete-frame callback.
 * @returns {(includeAllLines?: boolean) => string} Getter returning cleaned stderr diagnostic line(s).
 */
function attachDecoderStreams(cam, decoderProcess, streamOpts) {
  const {sessionId, onCompleteFrame} = streamOpts;
  const frameScratchBuffer = cam.acquireDecoderReadBuffer();
  let bufferedBytes = 0;
  if (decoderProcess.stdout) {
    decoderProcess.stdout.on('data', (/** @type {Buffer} */ rawChunk) => {
      if (!cam.isActiveDecoder(decoderProcess, sessionId)) {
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
          if (cam.isActiveDecoder(decoderProcess, sessionId)) {
            onCompleteFrame(frameScratchBuffer, Date.now());
          }
          bufferedBytes = 0;
        }
      }
    });
  }

  const audioStdout = AUDIO && decoderProcess.stdio ? decoderProcess.stdio[4] : null;
  if (audioStdout && typeof audioStdout.on === 'function') {
    audioStdout.on('data', (/** @type {Uint8Array} */ audioChunk) => {
      if (cam.isActiveDecoder(decoderProcess, sessionId)) {
        appendAudioPcmChunk(cam, audioChunk);
      }
    });
  }

  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(decoderProcess, STDERR_TAIL_MAX_CHARS);
  return (includeAllLines = false) =>
    includeAllLines ? stderrCollector.getSummary() || stderrCollector.getLastLine() : stderrCollector.getLastLine();
}

/**
 * Returns true when an exiting P2P video decoder has an active standalone audio decoder still flushing EOF audio.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting video decoder process.
 * @param {number|null} code - Video decoder exit code.
 * @returns {boolean}
 */
function shouldWaitForAudioEofFlush(cam, dec, code) {
  const audioEntry = audioDecoderByVideoDecoder.get(dec);
  return cam.isDecoderProcess(dec) && Boolean(audioEntry && !audioEntry.settled)
    ? Boolean(audioEntry && (audioEntry.inputFlushing || (cam.isBackfillPlayback() && code === 0)))
    : false;
}

/**
 * Defers detaching `dec` until video stdout closes and any active EOF audio flush finishes (bounded by timeout).
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting video decoder process.
 * @param {AudioDecoderEntry|null} audioEntry - Active audio decoder entry when waiting for audio EOF, else null.
 */
function deferP2pDecoderDetach(cam, dec, audioEntry) {
  let videoStdoutDone = !cam.shouldDeferDecoderDetachOnExit(dec);
  let audioFlushDone = !audioEntry;
  const finishDeferredDetach = () => {
    if (!videoStdoutDone || !audioFlushDone) {
      return;
    }
    if (cam.isDecoderProcess(dec)) {
      cam.resumeDecoderStdout();
    }
    if (activeP2pDecoderByCam.get(cam) === dec) {
      activeP2pDecoderByCam.delete(cam);
    }
    cam.detachDecoderIfMatch(dec, false);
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
  if (audioEntry) {
    audioEntry.onSettled = () => {
      audioFlushDone = true;
      finishDeferredDetach();
    };
    audioEntry.eofTimer.after(AUDIO_EOF_FLUSH_TIMEOUT_MS, () => {
      const pendingCb = audioEntry.onSettled;
      stopAudioDecoderChild(dec);
      if (cam.isDecoderProcess(dec)) {
        cam.drainPendingDecoderInput(AUDIO);
      }
      if (pendingCb) {
        pendingCb();
      }
    });
  }
  if (cam.shouldResumePausedDecoderOnExit()) {
    cam.resumeDecoderStdout();
  }
}

/**
 * Handles FFmpeg P2P/backfill decoder process exit without discarding unread tail frames
 * or queued/buffered PCM audio that are still flushing on EOF.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../domain/camera/stream-session").DecoderProcessLike} dec - Exiting FFmpeg decoder process.
 * @param {{
 *   sessionId: number,
 *   code: number|null,
 *   getLastStderrLine?: (includeAllLines?: boolean) => string,
 * }} exitMeta - Exiting session identifier, exit code, and optional stderr getter.
 */
function handleP2pDecoderExit(cam, dec, exitMeta) {
  const {sessionId: mySession, code, getLastStderrLine = () => ''} = exitMeta;
  const waitAudioFlush = shouldWaitForAudioEofFlush(cam, dec, code);
  if (!waitAudioFlush) {
    stopAudioDecoderChild(dec);
  }
  const pendingAudioEntry = waitAudioFlush ? audioDecoderByVideoDecoder.get(dec) || null : null;
  if (cam.shouldDeferDecoderDetachOnExit(dec) || pendingAudioEntry) {
    deferP2pDecoderDetach(cam, dec, pendingAudioEntry);
    return;
  }
  if (cam.isDecoderProcess(dec)) {
    cam.resumeDecoderStdout();
  }
  if (activeP2pDecoderByCam.get(cam) === dec) {
    activeP2pDecoderByCam.delete(cam);
  }
  if (cam.detachDecoderIfMatch(dec, false)) {
    if (cam.shouldLogUnexpectedDecoderExit(mySession, code)) {
      log.warn(
        cam,
        'decoder exited while stream active (initiator=ffmpeg-decoder, code=' +
          code +
          ', session=' +
          mySession +
          '): ' +
          getLastStderrLine(!cam.hasGotVideo())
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
  getDecoderSpawnState(cam).p2pRetryTimer.after(delayMs, () => {
    if (!cam.hasDecoderProcess() && cam.isCurrentSession(mySession) && cam.hasPendingVideoPackets()) {
      startDecoder(cam);
    }
  });
}

/**
 * Spawns the standalone lightweight P2P AAC audio decoder child when AUDIO is enabled and proxies
 * its stdin/stdout onto `decoderProcess.stdio[3]` and `decoderProcess.stdio[4]` (leaving pre-populated
 * mock stdio pipes untouched in unit tests).
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("child_process").ChildProcess} decoderProcess - Spawned video FFmpeg decoder process.
 */
function wireP2pAudioDecoderChild(cam, decoderProcess) {
  if (!AUDIO || !Array.isArray(decoderProcess.stdio) || decoderProcess.stdio[3] || decoderProcess.stdio[4]) {
    return;
  }
  const audioArgs = buildP2pAudioDecoderArgs();
  /** @type {import("child_process").ChildProcess|null} */
  let audioDec;
  try {
    audioDec = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (audioArgs), {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    log.debug(cam, 'audio decoder spawn error (non-fatal): ' + formatErrorMessage(err));
    audioDec = null;
  }
  if (!audioDec) {
    return;
  }
  /** @type {AudioDecoderEntry} */
  const audioEntry = {
    proc: audioDec,
    inputFlushing: false,
    settled: false,
    eofTimer: new ManagedTimer(),
    onSettled: null,
  };
  audioDecoderByVideoDecoder.set(decoderProcess, audioEntry);
  decoderProcess.stdio[3] = audioDec.stdin;
  decoderProcess.stdio[4] = audioDec.stdout;
  audioDec.on('error', (/** @type {Error} */ err) => {
    if (decoderProcess.stdio && decoderProcess.stdio[3] === audioDec.stdin) {
      decoderProcess.stdio[3] = null;
    }
    if (cam.isDecoderProcess(decoderProcess)) {
      cam.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder error (non-fatal): ' + formatErrorMessage(err));
    settleAudioDecoderEntry(decoderProcess, audioEntry);
  });
  audioDec.on('exit', (/** @type {number|null} */ code) => {
    if (decoderProcess.stdio && decoderProcess.stdio[3] === audioDec.stdin) {
      decoderProcess.stdio[3] = null;
    }
    if (cam.isDecoderProcess(decoderProcess)) {
      cam.drainPendingDecoderInput(AUDIO);
    }
    log.debug(cam, 'audio decoder exited (code=' + code + ')');
    if (hasUnclosedReadablePipe(audioDec.stdout)) {
      audioDec.stdout.once('close', () => settleAudioDecoderEntry(decoderProcess, audioEntry));
      return;
    }
    settleAudioDecoderEntry(decoderProcess, audioEntry);
  });
  if (typeof audioDec.on === 'function') {
    audioDec.on('close', () => settleAudioDecoderEntry(decoderProcess, audioEntry));
  }
}

/**
 * Spawns a low-latency per-session FFmpeg decoder for an active camera livestream.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} [codec=cam.getVideoCodec()] - Video codec name reported by eufy-security-ws ('H264' or 'H265').
 */
function startDecoder(cam, codec = cam.getVideoCodec()) {
  const mySession = cam.getSessionId();
  const vfmt = HEVC_CODEC_REGEX.test(codec) ? 'hevc' : 'h264';
  const scaleFilter = buildScaleFilter(cam.getPreserveAspect());
  const args = buildP2pDecoderArgs(vfmt, scaleFilter);

  /** @type {import("child_process").ChildProcess} */
  let decoderProcess;
  try {
    decoderProcess = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(err));
    if (cam.isCurrentSession(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
    return;
  }

  wireP2pAudioDecoderChild(cam, decoderProcess);
  if (decoderProcess.stdin) {
    decoderProcess.stdin.on('error', ignorePipeWriteError);
    decoderProcess.stdin.on('drain', () => cam.drainPendingDecoderInput(AUDIO, true));
  }
  const audioStdin = AUDIO && decoderProcess.stdio ? decoderProcess.stdio[3] : null;
  if (audioStdin && typeof audioStdin.on === 'function') {
    audioStdin.on('error', ignorePipeWriteError);
    audioStdin.on('drain', () => cam.drainPendingDecoderInput(AUDIO, true));
  }

  const getLastStderrLine = attachDecoderStreams(cam, decoderProcess, {
    sessionId: mySession,
    onCompleteFrame: (frameBuf, now) => {
      handleDecodedP2pFrame(cam, frameBuf, now);
    },
  });

  cam.attachDecoder(decoderProcess);
  activeP2pDecoderByCam.set(cam, decoderProcess);
  log.debug(cam, 'started FFmpeg decoder (codec=' + vfmt + ', session=' + mySession + ')');

  let settled = false;
  decoderProcess.on('error', (/** @type {Error} */ e) => {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(e));
    if (settled) {
      return;
    }
    settled = true;
    stopAudioDecoderChild(decoderProcess);
    if (activeP2pDecoderByCam.get(cam) === decoderProcess) {
      activeP2pDecoderByCam.delete(cam);
    }
    if (cam.isDecoderProcess(decoderProcess)) {
      cam.resumeDecoderStdout();
    }
    if (cam.detachDecoderIfMatch(decoderProcess, false) && cam.isCurrentSession(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
  });

  decoderProcess.on('exit', (/** @type {number|null} */ exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    handleP2pDecoderExit(cam, decoderProcess, {
      sessionId: mySession,
      code: exitCode,
      getLastStderrLine,
    });
  });
}

/**
 * Schedules an RTSP decoder retry timer for a specific session ID.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Retry delay in milliseconds.
 */
function scheduleRtspRetryForSession(cam, mySession, delayMs) {
  cam.scheduleRtspDecoderRetry(delayMs, () => {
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
  cam.clearRtspRetryTimer();
  const mySession = cam.getSessionId();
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
    if (cam.isCurrentSession(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
    return;
  }
  activeP2pDecoderByCam.delete(cam);
  cam.attachDecoder(rtspProcess, Date.now());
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
    if (cam.detachDecoderIfMatch(rtspProcess, true) && cam.isCurrentSession(mySession, STREAM_MODES.RTSP)) {
      const delayMs = computeRtspDecoderRetryDelay(cam, mySession, true);
      scheduleRtspRetryForSession(cam, mySession, delayMs);
    }
  });

  rtspProcess.on('exit', (exitCode) => {
    if (settled) {
      return;
    }
    settled = true;
    if (cam.detachDecoderIfMatch(rtspProcess, true) && cam.isCurrentSession(mySession, STREAM_MODES.RTSP)) {
      const lastLine = getLastStderrLine(!cam.isEstablishedRtspStream());
      if ((cam.isEstablishedRtspStream() || cam.isRtspDirect()) && rtspDropCallback) {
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
  if (!cam.hasDecoderProcess()) {
    return;
  }
  const activeVideoDec = activeP2pDecoderByCam.get(cam);
  const audioEntry = activeVideoDec ? audioDecoderByVideoDecoder.get(activeVideoDec) : undefined;
  if (audioEntry) {
    audioEntry.inputFlushing = true;
  }
  cam.markDecoderInputEnded();
}

/**
 * Stops a camera's active FFmpeg decoder process and clears its temporary A/V buffers.
 *
 * @param {Camera} targetCam - Camera state object.
 */
function stopDecoder(targetCam) {
  const spawnState = decoderSpawnStateByCam.get(targetCam);
  if (spawnState) {
    spawnState.p2pRetryTimer.clear();
  }
  activeP2pDecoderByCam.delete(targetCam);
  const activeDec = targetCam.detachDecoder();
  if (!activeDec) {
    return;
  }
  stopAudioDecoderChild(activeDec);
  try {
    if (activeDec.stdin && activeDec.stdin.end) {
      activeDec.stdin.end();
    }
  } catch (err) {
    // Ignore errors when closing decoder stdin.
  }
  if (!Camera.canSignalProcess(activeDec)) {
    return;
  }
  try {
    if (activeDec.kill) {
      activeDec.kill(PROCESS_SIGNALS.SIGTERM);
    }
  } catch (err) {
    // Ignore errors when sending SIGTERM.
  }
  new ManagedTimer().after(DECODER_SIGKILL_DELAY_MS, () => {
    if (!Camera.canSignalProcess(activeDec)) {
      return;
    }
    try {
      if (activeDec.kill) {
        activeDec.kill(PROCESS_SIGNALS.SIGKILL);
      }
    } catch (err) {
      // Ignore errors if decoder already exited.
    }
  });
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
  if (!targetCam.canIngestP2pPacket()) {
    return;
  }

  const meta = videoEvent.metadata || {};
  const codec = meta.videoCodec || 'H265';
  const width = Number(meta.videoWidth) || 0;
  const height = Number(meta.videoHeight) || 0;

  if (targetCam.hasCodecChanged(codec)) {
    log.info(
      targetCam,
      'stream codec changed (' +
        targetCam.getVideoCodec() +
        ' -> ' +
        codec +
        '), resetting decoder (initiator=camera-stream)'
    );
    stopDecoder(targetCam);
  } else if (targetCam.hasDecoderProcess() && targetCam.hasResolutionChanged(width, height)) {
    log.debug(
      targetCam,
      'stream resolution changed in-band (' +
        targetCam.getStreamDimensionsSummary() +
        ' -> ' +
        width +
        'x' +
        height +
        ')'
    );
    targetCam.updateStreamFormat(codec, width, height);
  }

  const packetNow = Date.now();
  const packetBytes = extractPacketBytes(videoEvent);
  if (!targetCam.hasDecoderProcess()) {
    if (
      isP2pDecoderSpawnBackedOff(targetCam, packetNow) ||
      (!isKeyPacket(packetBytes, codec) && !targetCam.isBackfillPlayback())
    ) {
      return;
    }
    targetCam.updateStreamFormat(codec, width, height);
    startDecoder(targetCam);
  }
  targetCam.enqueueOrWriteVideoPacket(packetBytes);
  const {isFirstVideo, elapsedSec} = targetCam.markP2pVideoPacketReceived(packetNow);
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
        targetCam.getSessionId() +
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
  if (targetCam.canIngestP2pPacket() && AUDIO) {
    targetCam.enqueueOrWriteAudioPacket(extractPacketBytes(audioEvent));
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
