// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-session FFmpeg P2P Annex-B video + standalone AAC audio decoder pair, keyframe detection,
 * detached backfill queueing, EOF flush coordination, and shared decoder pipe helpers.
 */
'use strict';

const {spawn} = require('node:child_process');
const {W, H, FRAME, LIVE_FPS, AUDIO, RATE, STDERR_TAIL_MAX_CHARS} = require('../../infra/config');
const {log, formatLocalHm, formatErrorMessage} = require('../../infra/logger');
const {FramePipeline} = require('../../domain/camera/frame-pipeline');
const {ManagedTimer, computeBackoffMs} = require('../../infra/timers');
const {TRACE_ENABLED} = require('../../infra/trace');
const {
  DEC_TRACE_MODE_P2P,
  DEC_TRACE_MODE_DOWNLOAD,
  DEC_TRACE_MODE_RTSP,
  emitDecSpawnTrace,
  emitDecExitTrace,
  emitDecodedFrameTrace,
  emitP2pVideoPktTrace,
  emitP2pAudioPktTrace,
  attachDecoderProgressPipeTracer,
  attachDecoderStderrLineTracer,
} = require('../../infra/trace/codecs');
const {pushFrameToEncoder} = require('../encoder');
const {DEFAULT_VIDEO_COLOR_SPACE, SCALE_BT709_TV_OPTIONS, FfmpegArgsBuilder} = require('../../infra/ffmpeg-args');

/** @typedef {import("../../domain/camera").Camera} Camera */
/**
 * @typedef {{
 *   buffer?: Buffer | { type?: string, data?: number[] } | ArrayLike<number>,
 *   metadata?: {
 *     videoCodec?: string,
 *     videoFPS?: number,
 *     videoWidth?: number,
 *     videoHeight?: number,
 *   } & Record<string, unknown>,
 * } & Record<string, unknown>} EufyWsEventPayload
 */

const P2P_VIDEO_PROBESIZE_BYTES = '32768';
const P2P_AUDIO_PROBESIZE_BYTES = '1024';
const P2P_PIPE_THREAD_QUEUE_SIZE = '16';
const DECODER_VIDEO_THREADS = '2';
const P2P_SPAWN_RETRY_DELAY_MS = 1000;
const P2P_MAX_SPAWN_BACKOFF_MS = 15000;
const AUDIO_EOF_FLUSH_TIMEOUT_MS = 5000;
const STARTUP_PROBE_CAPTURE_MS = 2000;
const MAX_DOWNLOAD_BUFFER_SECS = 120;
const RTSP_AUDIO_STDOUT_FD = 4;
const P2P_PROGRESS_FD = 3;
const RTSP_PROGRESS_FD = 5;
const DEC_STATS_PERIOD_SECS = '0.5';
const P2P_PROGRESS_PIPE_SPEC = 'pipe:3';
const KEY_PACKET_SCAN_BYTES = 4096;
const MIN_ANNEXB_PACKET_BYTES = 4;
const START_CODE_3_LEN = 3;
const START_CODE_4_LEN = 4;
const H264_NAL_TYPE_MASK = 0x1f;
const HEVC_NAL_TYPE_MASK = 0x3f;
const H264_NAL_NON_IDR_MIN = 1;
const H264_NAL_NON_IDR_MAX = 4;
const H264_NAL_IDR = 5;
const H264_NAL_SEI = 6;
const H264_NAL_SPS = 7;
const H264_NAL_PPS = 8;
const HEVC_NAL_NON_IDR_MAX = 9;
const HEVC_NAL_IRAP_MIN = 16;
const HEVC_NAL_IRAP_MAX = 21;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_NAL_PPS = 34;
const HEVC_NAL_PREFIX_SEI = 39;
const HEVC_NAL_SUFFIX_SEI = 40;
const NAL_MASK_VPS = 1;
const NAL_MASK_SPS = 2;
const NAL_MASK_PPS = 4;
const NAL_MASK_IDR = 8;
const NAL_MASK_NON_IDR = 16;
const NAL_MASK_SEI = 32;
const KEYFRAME_TRACE_NAL_MASK = NAL_MASK_VPS | NAL_MASK_SPS | NAL_MASK_IDR;
const HEVC_CODEC_REGEX = /265|hevc/i;
const LUMA_PLANE_BYTES = W * H;
const EMPTY_PACKET_BUFFER = Buffer.alloc(0);

let inStreamFrameDispatch = false;
/** @type {((cam: Camera, why: string, opts?: { preemptedByViewer?: boolean, initiator?: string }) => void)|null} */
let stopCameraCallback = null;
/** @type {typeof spawn} */
let decoderSpawnFn = spawn;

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
 * Returns the active child-process spawn function configured via configureDecoderHooks.
 *
 * @returns {typeof spawn}
 */
function getDecoderSpawnFn() {
  return decoderSpawnFn;
}

/**
 * Returns true while attachDecoderStreams is synchronously dispatching a complete frame callback.
 *
 * @returns {boolean}
 */
function isInStreamFrameDispatch() {
  return inStreamFrameDispatch;
}

/**
 * Resolves the numeric decoder trace mode code for a P2P or backfill download session.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {number}
 */
function resolveP2pTraceMode(cam) {
  return cam.getSession().isBackfillPlayback() ? DEC_TRACE_MODE_DOWNLOAD : DEC_TRACE_MODE_P2P;
}

/**
 * Records a P2P/backfill FFmpeg spawn failure and sets the exponential retry cooldown timestamp.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} sessionId - Session ID in which the spawn failed.
 * @returns {number} Backoff delay in milliseconds before the next P2P decoder spawn attempt.
 */
function recordP2pDecoderSpawnFailure(cam, sessionId) {
  const state = cam.getSession().getDecoder().getSpawnState();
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
 * Builds the FFmpeg video scale filter string for a camera (preserving aspect ratio with dark
 * padding when preserveAspect is true, or scaling to WxH directly).
 *
 * @param {boolean} preserveAspect - Whether to preserve native aspect ratio.
 * @returns {string}
 */
function buildScaleFilter(preserveAspect) {
  if (!preserveAspect) {
    return 'scale=' + W + ':' + H + ':flags=lanczos' + SCALE_BT709_TV_OPTIONS;
  }
  return (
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
  const builder = new FfmpegArgsBuilder()
    .hideBanner()
    .withSingleFilterThreads()
    .withLowLatencyFlags({discardCorrupt: true})
    .append('-probesize', P2P_VIDEO_PROBESIZE_BYTES, '-analyzeduration', '0')
    .append('-thread_queue_size', P2P_PIPE_THREAD_QUEUE_SIZE, '-threads', DECODER_VIDEO_THREADS)
    .append('-colorspace', DEFAULT_VIDEO_COLOR_SPACE, '-f', vfmt, '-i', 'pipe:0')
    .append('-map', '0:v', '-vf', scaleFilter)
    .withRawYuvOutput();
  if (TRACE_ENABLED) {
    builder.append('-stats_period', DEC_STATS_PERIOD_SECS, '-progress', P2P_PROGRESS_PIPE_SPEC);
  }
  return builder.build();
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
  const session = cam.getSession();
  session.getDecoder().resetP2pBackoff();
  if (TRACE_ENABLED && !inStreamFrameDispatch) {
    emitDecodedFrameTrace(cam, rawBuf, {
      sessionId: session.getId(),
      mode: resolveP2pTraceMode(cam),
      lumaBytes: LUMA_PLANE_BYTES,
    });
  }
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

  if (!cam.bufferLiveFrame(rawBuf, now)) {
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

const ignorePipeWriteError = () => {};

/**
 * Attaches an `'error'` listener onto a readable/writable child pipe when supported.
 *
 * @param {unknown} stream - Candidate pipe stream or mock emitter.
 */
function bindPipeErrorGuard(stream) {
  if (stream && typeof stream === 'object' && 'on' in stream && typeof stream.on === 'function') {
    stream.on('error', ignorePipeWriteError);
  }
}

/**
 * Reads an indexed stdio stream from a ChildProcess or mock handle safely beyond Node's 5-tuple typedef.
 *
 * @param {{ stdio?: ReadonlyArray<unknown> }|null|undefined} proc - Child process or test double.
 * @param {number} fdIndex - File descriptor index (`3`, `4`, or `5`).
 * @returns {import("node:events").EventEmitter|null}
 */
function getChildStdioStream(proc, fdIndex) {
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
 * Closes stdin and terminates an FFmpeg child process via FramePipeline's shared SIGTERM/SIGKILL/reap-grace helper.
 *
 * @param {SignallableDecoderChild|null|undefined} proc - Target FFmpeg child process or test double.
 * @param {ManagedTimer} killTimer - Timer governing the SIGKILL escalation window.
 * @param {ManagedTimer} [reapTimer] - Timer governing the post-SIGKILL reap grace window.
 * @returns {Promise<void>}
 */
function stopDecoderChild(proc, killTimer, reapTimer = new ManagedTimer()) {
  if (!proc) {
    killTimer.clear();
    reapTimer.clear();
    return Promise.resolve();
  }
  try {
    if (proc.stdin && proc.stdin.end) {
      proc.stdin.end();
    }
  } catch (err) {
    // Ignore errors when closing decoder stdin.
  }
  return FramePipeline.terminateProcessWithGrace(proc, killTimer, reapTimer);
}

/**
 * Owns a P2P video FFmpeg child and optional standalone AAC audio FFmpeg child together with their
 * EOF audio drain coordination and SIGTERM/SIGKILL teardown.
 */
class P2pDecoderPair {
  /**
   * @param {import("node:child_process").ChildProcess} videoProc - Spawned video FFmpeg child.
   * @param {import("node:child_process").ChildProcess|null} audioProc - Optional spawned AAC audio FFmpeg child.
   * @param {number} [traceMode=DEC_TRACE_MODE_P2P] - Numeric decoder trace mode (`DEC_TRACE_MODE_*`).
   */
  constructor(videoProc, audioProc, traceMode = DEC_TRACE_MODE_P2P) {
    /** @type {import("node:child_process").ChildProcess} */
    this.videoProc = videoProc;
    /** @type {import("node:child_process").ChildProcess|null} */
    this.audioProc = audioProc;
    /** @type {number} */
    this.traceMode = traceMode;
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
    this.videoReapTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.audioKillTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this.audioReapTimer = new ManagedTimer();
    /** @type {Promise<void>|null} */
    this.videoStopPromise = null;
    /** @type {Promise<void>|null} */
    this.audioStopPromise = null;
    /** @type {(() => void)|null} */
    this.onAudioSettled = null;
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
   *
   * @returns {Promise<void>}
   */
  stopAudio() {
    this.audioSettled = true;
    this.audioEofTimer.clear();
    this.onAudioSettled = null;
    this.audioStdin = null;
    if (!this.audioStopPromise) {
      this.audioStopPromise = stopDecoderChild(this.audioProc, this.audioKillTimer, this.audioReapTimer);
    }
    return this.audioStopPromise;
  }

  /**
   * Terminates both the standalone AAC audio child and the video FFmpeg child.
   *
   * @returns {Promise<void>}
   */
  stop() {
    const audioDone = this.stopAudio();
    if (!this.videoStopPromise) {
      this.videoStopPromise = stopDecoderChild(this.videoProc, this.videoKillTimer, this.videoReapTimer);
    }
    return Promise.all([audioDone, this.videoStopPromise]).then(() => undefined);
  }
}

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
 * Attaches stdout rawvideo frame chunking, audio PCM pipe ingestion, and stderr tail
 * buffering to a spawned FFmpeg decoder process or P2P decoder pair.
 *
 * @param {Camera} cam - Camera state object.
 * @param {P2pDecoderPair|import("node:child_process").ChildProcess} decoder - Spawned decoder pair or RTSP process.
 * @param {{
 *   sessionId: number,
 *   audioEnabled?: boolean,
 *   onCompleteFrame: (buf: Uint8Array, now: number) => void,
 * }} streamOpts - Decoder session ID, audio flag, and complete-frame callback.
 * @returns {(includeAllLines?: boolean) => string} Getter returning cleaned stderr diagnostic line(s).
 */
function attachDecoderStreams(cam, decoder, streamOpts) {
  const {sessionId, onCompleteFrame, audioEnabled = AUDIO} = streamOpts;
  const isPair = decoder instanceof P2pDecoderPair;
  const frames = cam.getFrames();
  const frameScratchBuffer = frames.acquireDecoderReadBuffer();
  let bufferedBytes = 0;
  const decoderLink = cam.getSession().getDecoder();
  if (decoder.stdout) {
    bindPipeErrorGuard(decoder.stdout);
    decoder.stdout.on('data', (/** @type {Buffer} */ rawChunk) => {
      if (!decoderLink.isActive(decoder, sessionId)) {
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
          if (decoderLink.isActive(decoder, sessionId)) {
            if (TRACE_ENABLED) {
              emitDecodedFrameTrace(cam, frameScratchBuffer, {
                sessionId,
                mode: isPair ? decoder.traceMode : DEC_TRACE_MODE_RTSP,
                lumaBytes: LUMA_PLANE_BYTES,
              });
            }
            inStreamFrameDispatch = true;
            try {
              onCompleteFrame(frameScratchBuffer, Date.now());
            } finally {
              inStreamFrameDispatch = false;
            }
          }
          bufferedBytes = 0;
        }
      }
    });
  }

  const audioStdout = audioEnabled
    ? isPair
      ? decoder.audioStdout
      : getChildStdioStream(decoder, RTSP_AUDIO_STDOUT_FD)
    : null;
  if (audioStdout && typeof audioStdout.on === 'function') {
    bindPipeErrorGuard(audioStdout);
    audioStdout.on('data', (/** @type {Uint8Array} */ audioChunk) => {
      if (decoderLink.isActive(decoder, sessionId)) {
        appendAudioPcmChunk(cam, audioChunk);
      }
    });
  }

  const stderrSource = isPair ? decoder.videoProc : decoder;
  if (stderrSource && stderrSource.stderr) {
    bindPipeErrorGuard(stderrSource.stderr);
  }
  const stderrCollector = FfmpegArgsBuilder.attachStderrTailCollector(stderrSource, STDERR_TAIL_MAX_CHARS);
  if (TRACE_ENABLED) {
    const traceMode = isPair ? decoder.traceMode : DEC_TRACE_MODE_RTSP;
    const progressStream = isPair
      ? getChildStdioStream(decoder.videoProc, P2P_PROGRESS_FD)
      : getChildStdioStream(decoder, RTSP_PROGRESS_FD);
    attachDecoderProgressPipeTracer(cam, progressStream, {sessionId, isRtsp: !isPair, traceMode});
    attachDecoderStderrLineTracer(cam, stderrSource, {sessionId, traceMode});
  }
  return (includeAllLines = false) =>
    includeAllLines ? stderrCollector.getSummary() || stderrCollector.getLastLine() : stderrCollector.getLastLine();
}

/**
 * Defers detaching `dec` until video stdout closes and any active EOF audio flush finishes (bounded by timeout).
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../../domain/camera/stream-session").DecoderProcessLike} dec - Exiting decoder handle.
 * @param {P2pDecoderPair|null} pairWaitingAudio - Active P2P pair when waiting for audio EOF, else null.
 */
function deferP2pDecoderDetach(cam, dec, pairWaitingAudio) {
  const decoder = cam.getSession().getDecoder();
  let videoStdoutDone = !decoder.shouldDeferDetachOnExit(dec);
  let audioFlushDone = !pairWaitingAudio;
  const finishDeferredDetach = () => {
    if (!videoStdoutDone || !audioFlushDone) {
      return;
    }
    if (decoder.isProcess(dec)) {
      decoder.resumeStdout();
    }
    decoder.detachIfMatch(dec, false);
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
        if (decoder.isProcess(pairWaitingAudio)) {
          decoder.drainPendingInput(AUDIO);
        }
      },
      onSettled: () => {
        audioFlushDone = true;
        finishDeferredDetach();
      },
    });
  }
  if (cam.shouldResumePausedDecoderOnExit()) {
    decoder.resumeStdout();
  }
}

/**
 * Handles FFmpeg P2P/backfill decoder process exit without discarding unread tail frames
 * or queued/buffered PCM audio that are still flushing on EOF.
 *
 * @param {Camera} cam - Camera state object.
 * @param {import("../../domain/camera/stream-session").DecoderProcessLike} dec - Exiting FFmpeg decoder handle.
 * @param {{
 *   sessionId: number,
 *   code: number|null,
 *   uptimeMs?: number,
 *   frames?: number,
 *   getLastStderrLine?: (includeAllLines?: boolean) => string,
 * }} exitMeta - Exiting session identifier, exit code, trace metrics, and optional stderr getter.
 */
function handleP2pDecoderExit(cam, dec, exitMeta) {
  const {sessionId: mySession, code, uptimeMs = 0, frames = 0, getLastStderrLine = () => ''} = exitMeta;
  const session = cam.getSession();
  const decoder = session.getDecoder();
  const pair = dec instanceof P2pDecoderPair ? dec : null;
  if (TRACE_ENABLED && (pair || decoder.isProcess(dec))) {
    emitDecExitTrace(cam, mySession, {mode: pair ? pair.traceMode : resolveP2pTraceMode(cam), code, uptimeMs, frames});
  }
  const waitAudioFlush = Boolean(
    pair && decoder.isProcess(pair) && pair.shouldWaitForAudioEof(session.isBackfillPlayback(), code)
  );
  if (pair && !waitAudioFlush) {
    pair.stopAudio();
  }
  if (decoder.shouldDeferDetachOnExit(dec) || waitAudioFlush) {
    deferP2pDecoderDetach(cam, dec, waitAudioFlush ? pair : null);
    return;
  }
  if (decoder.isProcess(dec)) {
    decoder.resumeStdout();
  }
  if (decoder.detachIfMatch(dec, false) && cam.shouldLogUnexpectedDecoderExit(mySession, code)) {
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

/**
 * Spawns the standalone lightweight P2P AAC audio decoder child when AUDIO is enabled.
 *
 * @param {Camera} cam - Camera state object.
 * @returns {import("node:child_process").ChildProcess|null}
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
  const decoder = cam.getSession().getDecoder();
  audioDec.on('error', (/** @type {Error} */ err) => {
    pair.clearAudioStdin();
    if (decoder.isProcess(pair)) {
      decoder.drainPendingInput(AUDIO);
    }
    log.debug(cam, 'audio decoder error (non-fatal): ' + formatErrorMessage(err));
    pair.settleAudio();
  });
  audioDec.on('exit', (/** @type {number|null} */ code) => {
    pair.clearAudioStdin();
    if (decoder.isProcess(pair)) {
      decoder.drainPendingInput(AUDIO);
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

/** @type {(cam: Camera, mySession: number, delayMs: number) => void} */
let scheduleP2pDecoderSpawnRetry;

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

  /** @type {import("node:child_process").ChildProcess} */
  let videoProc;
  try {
    const p2pStdio = /** @type {import("node:child_process").StdioOptions} */ (
      TRACE_ENABLED ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe']
    );
    videoProc = decoderSpawnFn('ffmpeg', /** @type {string[]} */ (args), {
      stdio: p2pStdio,
    });
  } catch (err) {
    log.error(cam, 'decoder process error: ' + formatErrorMessage(err));
    if (session.isCurrent(mySession)) {
      const delayMs = recordP2pDecoderSpawnFailure(cam, mySession);
      scheduleP2pDecoderSpawnRetry(cam, mySession, delayMs);
    }
    return;
  }

  const p2pTraceMode = resolveP2pTraceMode(cam);
  const pair = new P2pDecoderPair(videoProc, spawnP2pAudioChild(cam), p2pTraceMode);
  const decoder = session.getDecoder();
  bindP2pAudioLifecycle(cam, pair);
  if (pair.stdin) {
    pair.stdin.on('error', ignorePipeWriteError);
    pair.stdin.on('drain', () => decoder.drainPendingInput(AUDIO, true));
  }
  if (pair.audioStdin) {
    pair.audioStdin.on('error', ignorePipeWriteError);
    pair.audioStdin.on('drain', () => decoder.drainPendingInput(AUDIO, true));
  }

  const spawnMonoMs = TRACE_ENABLED ? performance.now() : 0;
  let decodedFramesInSpawn = 0;
  const getLastStderrLine = attachDecoderStreams(cam, pair, {
    sessionId: mySession,
    onCompleteFrame: (frameBuf, now) => {
      decodedFramesInSpawn += 1;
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
    if (TRACE_ENABLED) {
      const uptimeMs = performance.now() - spawnMonoMs;
      emitDecExitTrace(cam, mySession, {mode: pair.traceMode, code: -1, uptimeMs, frames: decodedFramesInSpawn});
    }
    pair.stopAudio();
    if (decoder.isProcess(pair)) {
      decoder.resumeStdout();
    }
    const wasAttached = decoder.detachIfMatch(pair, false);
    if ((wasAttached || !decoder.hasProcess()) && session.isCurrent(mySession)) {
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
      uptimeMs: TRACE_ENABLED ? performance.now() - spawnMonoMs : 0,
      frames: decodedFramesInSpawn,
      getLastStderrLine,
    });
  });

  if (settled) {
    return;
  }
  if (TRACE_ENABLED) {
    emitDecSpawnTrace(cam, pair.traceMode, videoProc.pid || 0);
  }
  decoder.attach(pair);
  log.debug(cam, 'started FFmpeg decoder (codec=' + vfmt + ', session=' + mySession + ')');
}

/**
 * Schedules a deferred P2P/backfill decoder spawn retry when queued packets remain on the active session.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} mySession - Session identifier.
 * @param {number} delayMs - Backoff delay in milliseconds.
 */
scheduleP2pDecoderSpawnRetry = (cam, mySession, delayMs) => {
  const decoder = cam.getSession().getDecoder();
  decoder.scheduleP2pRetry(delayMs, () => {
    if (!decoder.hasProcess() && cam.getSession().isCurrent(mySession) && decoder.hasPendingVideoPackets()) {
      startDecoder(cam);
    }
  });
};

/**
 * Closes the active FFmpeg decoder's video and audio input pipes on EOF (such as when a
 * HomeBase clip download completes) so FFmpeg flushes any buffered frames in its H.265/H.264
 * reorder buffer to stdout before exiting cleanly.
 *
 * @param {Camera} cam - Camera state object.
 */
function flushDecoderInput(cam) {
  const decoder = cam.getSession().getDecoder();
  if (!decoder.hasProcess() && !decoder.hasPendingVideoPackets()) {
    return;
  }
  decoder.markInputEnded();
}

/**
 * Stops a camera's active FFmpeg decoder process (or P2P video/audio pair), clears its temporary A/V buffers,
 * and returns a bounded Promise that resolves once attached (or still-draining) decoder child(ren) exit/close.
 *
 * @param {Camera} targetCam - Camera state object.
 * @returns {Promise<void>}
 */
function stopDecoder(targetCam) {
  const decoder = targetCam.getSession().getDecoder();
  const spawnState = decoder.getSpawnState();
  decoder.clearP2pRetryTimer();
  const activeDec = targetCam.detachDecoder();
  if (activeDec) {
    const stopPromise =
      activeDec instanceof P2pDecoderPair
        ? activeDec.stop()
        : stopDecoderChild(activeDec, new ManagedTimer(), new ManagedTimer());
    spawnState.pendingStops.add(stopPromise);
    void stopPromise.finally(() => {
      spawnState.pendingStops.delete(stopPromise);
    });
  }
  if (spawnState.pendingStops.size === 0) {
    return Promise.resolve();
  }
  if (spawnState.pendingStops.size === 1) {
    return spawnState.pendingStops.values().next().value || Promise.resolve();
  }
  return Promise.all(spawnState.pendingStops).then(() => undefined);
}

/**
 * Converts a serialized Buffer payload from eufy-security-ws into a Node.js Buffer.
 *
 * @param {EufyWsEventPayload|null|undefined} eventPayload - Event payload.
 * @returns {Uint8Array}
 */
function extractPacketBytes(eventPayload) {
  const rawBuffer = eventPayload && eventPayload.buffer;
  if (!rawBuffer) {
    return EMPTY_PACKET_BUFFER;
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
    return scanOffset + START_CODE_3_LEN;
  }
  if (thirdByte === 0 && packetBuf[scanOffset + START_CODE_3_LEN] === 1) {
    return scanOffset + START_CODE_4_LEN;
  }
  return -1;
}

/**
 * Maps a 5-bit H.264 `nal_unit_type` (`0..31`) to its 8-bit NAL mask bit (`0` when untracked).
 *
 * @param {number} unitType - H.264 NAL unit type (`headerByte & 0x1f`).
 * @returns {number}
 */
function classifyH264NalBit(unitType) {
  if (unitType === H264_NAL_SPS) {
    return NAL_MASK_SPS;
  }
  if (unitType === H264_NAL_PPS) {
    return NAL_MASK_PPS;
  }
  if (unitType === H264_NAL_IDR) {
    return NAL_MASK_IDR;
  }
  if (unitType >= H264_NAL_NON_IDR_MIN && unitType <= H264_NAL_NON_IDR_MAX) {
    return NAL_MASK_NON_IDR;
  }
  return unitType === H264_NAL_SEI ? NAL_MASK_SEI : 0;
}

/**
 * Maps a 6-bit HEVC `nal_unit_type` (`0..63`) to its 8-bit NAL mask bit (`0` when untracked).
 *
 * @param {number} unitType - HEVC NAL unit type (`(headerByte >>> 1) & 0x3f`).
 * @returns {number}
 */
function classifyHevcNalBit(unitType) {
  if (unitType === HEVC_NAL_VPS) {
    return NAL_MASK_VPS;
  }
  if (unitType === HEVC_NAL_SPS) {
    return NAL_MASK_SPS;
  }
  if (unitType === HEVC_NAL_PPS) {
    return NAL_MASK_PPS;
  }
  if (unitType >= HEVC_NAL_IRAP_MIN && unitType <= HEVC_NAL_IRAP_MAX) {
    return NAL_MASK_IDR;
  }
  if (unitType <= HEVC_NAL_NON_IDR_MAX) {
    return NAL_MASK_NON_IDR;
  }
  return unitType === HEVC_NAL_PREFIX_SEI || unitType === HEVC_NAL_SUFFIX_SEI ? NAL_MASK_SEI : 0;
}

/**
 * Scans up to the first 4096 bytes of an Annex-B packet and returns an 8-bit NAL presence mask
 * (`1=VPS`, `2=SPS`, `4=PPS`, `8=IDR`, `16=NON_IDR`, `32=SEI`) without heap allocations.
 *
 * @param {Uint8Array} packetBuf - Raw Annex-B video packet buffer.
 * @param {string} codecName - Video codec string ('H264' or 'H265'/'HEVC').
 * @returns {number}
 */
function scanAnnexBNalMask(packetBuf, codecName) {
  if (!packetBuf || packetBuf.length < MIN_ANNEXB_PACKET_BYTES) {
    return 0;
  }
  const isHevcCodec = HEVC_CODEC_REGEX.test(codecName);
  const scanLimit = Math.min(packetBuf.length, KEY_PACKET_SCAN_BYTES);
  const maxStartPos = scanLimit - START_CODE_3_LEN;
  let mask = 0;
  for (let pos = 0; pos < maxStartPos; pos++) {
    const headerOffset = findNalHeaderOffset(packetBuf, pos);
    if (headerOffset < 0 || headerOffset >= scanLimit) {
      continue;
    }
    const headerByte = packetBuf[headerOffset];
    if (isHevcCodec) {
      mask |= classifyHevcNalBit((headerByte >>> 1) & HEVC_NAL_TYPE_MASK);
    } else {
      mask |= classifyH264NalBit(headerByte & H264_NAL_TYPE_MASK);
    }
    pos = headerOffset;
  }
  return mask;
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
  const maxScanOffset = Math.min(packetBuf.length - MIN_ANNEXB_PACKET_BYTES, KEY_PACKET_SCAN_BYTES);
  for (let pos = 0; pos < maxScanOffset; pos++) {
    const headerOffset = findNalHeaderOffset(packetBuf, pos);
    if (headerOffset < 0 || headerOffset >= packetBuf.length) {
      continue;
    }
    const headerByte = packetBuf[headerOffset];
    const unitType = isHevcCodec ? (headerByte >>> 1) & HEVC_NAL_TYPE_MASK : headerByte & H264_NAL_TYPE_MASK;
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
 * @param {EufyWsEventPayload} videoEvent - Livestream video data event.
 */
function onVideo(targetCam, videoEvent) {
  const session = targetCam.getSession();
  if (!session.canIngestP2pPacket()) {
    return;
  }

  const decoder = session.getDecoder();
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
  } else if (decoder.hasProcess() && session.hasResolutionChanged(width, height)) {
    log.debug(
      targetCam,
      'stream resolution changed in-band (' + session.getDimensionsSummary() + ' -> ' + width + 'x' + height + ')'
    );
    session.updateStreamFormat(codec, width, height);
  }

  const packetNow = Date.now();
  const packetBytes = extractPacketBytes(videoEvent);
  const hasDecoder = decoder.hasProcess();
  const backedOff = !hasDecoder && decoder.isP2pSpawnBackedOff(packetNow);
  const dropBeforeKeyframe =
    !hasDecoder && !session.isBackfillPlayback() && (backedOff || !isKeyPacket(packetBytes, codec));
  if (TRACE_ENABLED) {
    const nalMask = scanAnnexBNalMask(packetBytes, codec);
    emitP2pVideoPktTrace(targetCam, {
      sessionId: session.getId(),
      byteLength: packetBytes.byteLength,
      nalMask,
      sourceFps,
      width,
      height,
      isKey: (nalMask & KEYFRAME_TRACE_NAL_MASK) !== 0,
      dropped: dropBeforeKeyframe,
    });
  }
  if (dropBeforeKeyframe) {
    return;
  }
  if (!hasDecoder) {
    session.updateStreamFormat(codec, width, height);
    if (!backedOff) {
      startDecoder(targetCam);
    }
  }
  decoder.enqueueOrWriteVideoPacket(packetBytes);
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
 * @param {EufyWsEventPayload} audioEvent - Livestream audio data event.
 */
function onAudio(targetCam, audioEvent) {
  const session = targetCam.getSession();
  if (session.canIngestP2pPacket() && AUDIO) {
    const packetBytes = extractPacketBytes(audioEvent);
    if (TRACE_ENABLED) {
      emitP2pAudioPktTrace(targetCam, session.getId(), packetBytes.byteLength);
    }
    session.getDecoder().enqueueOrWriteAudioPacket(packetBytes);
  }
}

module.exports = {
  DECODER_VIDEO_THREADS,
  LUMA_PLANE_BYTES,
  configureDecoderHooks,
  getDecoderSpawnFn,
  isInStreamFrameDispatch,
  setDecoderStopHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  attachDecoderStreams,
  commitDecodedFrame,
  handleDecodedP2pFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
};
