// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-camera persistent FFmpeg encoder process lifecycle, keyframe burst windows, live/download frame pacing,
 * rolling FPS measurement, hardware acceleration fallback flag, and in-place hot-path YUV420p frame pools.
 */
'use strict';

const {
  W,
  H,
  FRAME,
  LIVE_FPS,
  IDLE_FPS,
  AUDIO_TICK,
  KEYFRAME_BURST_MS,
  SHORT_KEYFRAME_BURST_MS,
  ACTIVE_HWACCEL,
  PROCESS_SIGNALS,
} = require('../../config');
const {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  hashYuvFrame64,
  traceEmit,
  triggerTraceWindow,
} = require('../../trace');
const {DOWNLOAD_FRAME_HIGH_WATERMARK} = require('./backfill-state');
const {ManagedTimer} = require('../timers');

const MS_PER_SECOND = 1000;
const MIN_TRACE_CAM_ID = 0;
const MAX_TRACE_CAM_ID = 254;
const DEFAULT_TRACE_CAM_ID = 255;
const TRACE_EMIT_VEC_LEN = 7;
const TRACE_HASH_PAIR_LEN = 2;
const LUMA_PLANE_BYTES = W * H;
const pipelineTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;
const pipelineHashPair = TRACE_ENABLED ? new Int32Array(TRACE_HASH_PAIR_LEN) : null;
const TENTHS_ROUNDING_FACTOR = 10;
const INITIAL_KEYFRAME_BURST_MS = 2000;
const DOWNLOAD_POOL_EXTRA_SLOTS = 2;
const DOWNLOAD_POOL_MAX_BUFFERS = DOWNLOAD_FRAME_HIGH_WATERMARK + DOWNLOAD_POOL_EXTRA_SLOTS;
const MAX_LIVE_BURST_FRAMES = 30;
const DEFAULT_DOWNLOAD_PACE_LEAD_MS = 4;
const DEFAULT_LIVE_FRAME_PACE_MS = Math.max(1, Math.floor(MS_PER_SECOND / LIVE_FPS) - DEFAULT_DOWNLOAD_PACE_LEAD_MS);
const RAWVIDEO_TIMEBASE_MULTIPLIER = 6;
const MIN_WRITE_TICK_NUMERATOR = 3;
const MIN_WRITE_TICK_DENOMINATOR = 2;
const MIN_ENCODER_WRITE_INTERVAL_MS = 6;
const MIN_RAWVIDEO_THREAD_QUEUE_SIZE = 2;
const RAWVIDEO_QUEUE_CATCHUP_FACTOR = 2;
const DEFAULT_ENCODER_WEDGED_TIMEOUT_MS = 10000;
const ENCODER_SIGKILL_DELAY_MS = 2000;
const DEFAULT_LIVE_HEARTBEAT_WRITE_MS = 200;
const ENCODER_AUDIO_PIPE_INDEX = 3;
const SOFTWARE_VIDEO_CODEC = 'libx264';
const HW_VIDEO_CODEC_PREFIX = 'h264_';
/** @type {Readonly<Record<string, string>>} */
const HW_VIDEO_CODECS = Object.freeze({
  vaapi: 'h264_vaapi',
  qsv: 'h264_qsv',
  nvenc: 'h264_nvenc',
  v4l2m2m: 'h264_v4l2m2m',
});
const DEFAULT_ENCODER_STATUS_OPTS = Object.freeze({pausedForOffline: false, sessionActive: false});
const LIVE_FRAME_NOT_BUFFERED = Object.freeze({buffered: false, dropped: false});
const LIVE_FRAME_BUFFERED = Object.freeze({buffered: true, dropped: false});
const LIVE_FRAME_DROPPED = Object.freeze({buffered: true, dropped: true});

/**
 * Rounds a floating-point value to 1 decimal place.
 *
 * @param {number} val - Numeric value to round.
 * @returns {number}
 */
function roundTenths(val) {
  return Math.round(val * TENTHS_ROUNDING_FACTOR) / TENTHS_ROUNDING_FACTOR;
}

/**
 * Normalizes an integer trace camera ID into `0..254`, defaulting to `255` when unset or out of range.
 *
 * @param {number|undefined} rawId - Candidate zero-based camera index.
 * @returns {number}
 */
function normalizeTraceCamId(rawId) {
  if (typeof rawId === 'number' && Number.isInteger(rawId) && rawId >= MIN_TRACE_CAM_ID && rawId <= MAX_TRACE_CAM_ID) {
    return rawId;
  }
  return DEFAULT_TRACE_CAM_ID;
}

/**
 * Computes the minimum safe millisecond spacing between consecutive encoder stdin video writes so two frames
 * never quantize into the same `1 / (liveFps * RAWVIDEO_TIMEBASE_MULTIPLIER)` wallclock PTS tick.
 *
 * @param {number} [liveFps=LIVE_FPS] - Configured live output frame rate.
 * @returns {number}
 */
function computeMinEncoderWriteIntervalMs(liveFps = LIVE_FPS) {
  return Math.max(
    MIN_ENCODER_WRITE_INTERVAL_MS,
    Math.ceil(
      (MS_PER_SECOND * MIN_WRITE_TICK_NUMERATOR) /
        (Math.max(1, liveFps) * RAWVIDEO_TIMEBASE_MULTIPLIER * MIN_WRITE_TICK_DENOMINATOR)
    )
  );
}

/**
 * Computes the FFmpeg `rawvideo` `-thread_queue_size` needed to buffer `2x` `liveFps` burst catch-up across one
 * `64ms` `AAC` mux-interleave tick (`2` at `<=15 fps`, scaling up to `8` at `60 fps`).
 *
 * @param {number} [liveFps=LIVE_FPS] - Configured live output frame rate.
 * @param {number} [audioTickMs=AUDIO_TICK] - PCM audio tick interval in milliseconds.
 * @returns {number}
 */
function computeRawvideoThreadQueueSize(liveFps = LIVE_FPS, audioTickMs = AUDIO_TICK) {
  return Math.max(
    MIN_RAWVIDEO_THREAD_QUEUE_SIZE,
    Math.ceil((Math.max(1, liveFps) * RAWVIDEO_QUEUE_CATCHUP_FACTOR * audioTickMs) / MS_PER_SECOND)
  );
}

/**
 * @typedef {{
 *   pid?: number,
 *   exitCode?: number|null,
 *   signalCode?: string|null,
 *   stdin?: { writable?: boolean, writableNeedDrain?: boolean, write: (chunk: Uint8Array) => unknown }|null,
 *   stdio?: ReadonlyArray<
 *     | { writable?: boolean, writableNeedDrain?: boolean, write?: (chunk: Uint8Array) => unknown }
 *     | import('node:stream').Readable
 *     | import('node:events').EventEmitter
 *     | null
 *     | undefined
 *   >,
 *   kill?: (signal?: NodeJS.Signals|number) => unknown,
 *   once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 * } & object} EncoderProcessLike
 */

/**
 * Owns one camera's persistent FFmpeg encoder handle, burst pacing, FPS counters, and zero-allocation frame pools.
 */
class FramePipeline {
  /**
   * @param {{
   *   initialSnapshot?: Uint8Array|null,
   *   useHwaccel?: boolean,
   *   now?: number,
   *   traceCamId?: number,
   * }} [opts={}] - Initial snapshot buffer, hardware-acceleration default, startup clock, and trace camera ID.
   */
  constructor(opts = {}) {
    const startNow = opts.now ?? Date.now();
    this.traceCamId = normalizeTraceCamId(opts.traceCamId);
    this.useHwaccel = Boolean(opts.useHwaccel ?? ACTIVE_HWACCEL);
    /** @type {EncoderProcessLike|null} */
    this.enc = null;
    /** @type {ManagedTimer} */
    this.encKillTimer = new ManagedTimer();
    this.encoderConsumerConnected = false;
    this.burstUntil = startNow + INITIAL_KEYFRAME_BURST_MS;
    /** @type {Uint8Array|null} */
    this.frame = null;
    /** @type {Uint8Array|null} */
    this.lastFrame = opts.initialSnapshot || null;
    /** @type {Uint8Array|null} */
    this.lastRenderedSnapshot = null;
    this.frameAt = 0;
    this.frameNew = false;
    this.lastWrite = startNow;
    this.lastDrainAt = 0;
    /** @type {Uint8Array|null} */
    this.lastSent = null;
    this.fpsWindowStartAt = 0;
    this.fpsFrameCount = 0;
    this.measuredFps = 0;
    /** @type {Uint8Array[]} */
    this.liveFrames = [];
    /** @type {Buffer[]|null} */
    this.liveFrameRing = null;
    this.liveFrameRingIdx = 0;
    /** @type {Buffer|null} */
    this.decoderReadBuf = null;
    /** @type {Buffer[]} */
    this.downloadFramePool = [];
  }

  /**
   * Returns true if proc can safely receive a POSIX signal without triggering libuv kill(0, sig) on an unspawned
   * ChildProcess handle whose pid is undefined or 0.
   *
   * @param {unknown} proc - Candidate ChildProcess or test double.
   * @returns {proc is {
   *   kill: (signal?: NodeJS.Signals|number) => unknown,
   *   pid?: number,
   *   once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
   *   removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown,
   * }}
   */
  static canSignalProcess(proc) {
    if (!proc || typeof proc !== 'object') {
      return false;
    }
    const candidate = /** @type {Record<string, unknown>} */ (proc);
    if (typeof candidate.kill !== 'function') {
      return false;
    }
    if ('pid' in candidate) {
      return typeof candidate.pid === 'number' && candidate.pid > 0;
    }
    return true;
  }

  /**
   * Returns true if proc has already reported an exit code or terminating signal.
   *
   * @param {unknown} proc - Candidate ChildProcess or test double.
   * @returns {boolean}
   */
  static hasProcessExited(proc) {
    if (!proc || typeof proc !== 'object') {
      return false;
    }
    const candidate = /** @type {Record<string, unknown>} */ (proc);
    return Boolean(
      (candidate.exitCode !== null && candidate.exitCode !== undefined) ||
      (candidate.signalCode !== null && candidate.signalCode !== undefined)
    );
  }

  /**
   * Returns the integer flight-recorder camera ID (`0..254`, or `255` before stamping).
   *
   * @returns {number}
   */
  getTraceCamId() {
    return this.traceCamId;
  }

  /**
   * Stamps the integer flight-recorder camera ID (`0..254`) at most once per Camera instance.
   *
   * @param {number} camId - Zero-based camera index (`0..254`).
   * @returns {boolean} True when stamped, false if already stamped or out of range.
   */
  setTraceCamId(camId) {
    if (this.traceCamId !== DEFAULT_TRACE_CAM_ID) {
      return false;
    }
    const normalized = normalizeTraceCamId(camId);
    if (normalized === DEFAULT_TRACE_CAM_ID) {
      return false;
    }
    this.traceCamId = normalized;
    return true;
  }

  /**
   * Returns the latest decoded YUV420p frame buffer (or null if none).
   *
   * @returns {Uint8Array|null}
   */
  getCurrentFrame() {
    return this.frame;
  }

  /**
   * Sets the current YUV420p frame buffer.
   *
   * @param {Uint8Array|null} frame - Frame buffer or null.
   */
  setCurrentFrame(frame) {
    this.frame = frame;
  }

  /**
   * Returns true when a current session frame buffer is present.
   *
   * @returns {boolean}
   */
  hasCurrentFrame() {
    return Boolean(this.frame);
  }

  /**
   * Returns the latest clean snapshot YUV420p frame buffer (or null if none).
   *
   * @returns {Uint8Array|null}
   */
  getLastFrame() {
    return this.lastFrame;
  }

  /**
   * Sets the clean snapshot YUV420p frame buffer.
   *
   * @param {Uint8Array|null} frame - Clean snapshot frame buffer or null.
   */
  setLastFrame(frame) {
    this.lastFrame = frame;
  }

  /**
   * Returns true when a cached Buffer snapshot is held in lastFrame.
   *
   * @returns {boolean}
   */
  hasCachedSnapshot() {
    return Buffer.isBuffer(this.lastFrame);
  }

  /**
   * Returns true when lastFrame is a full-length YUV420p Buffer of size FRAME.
   *
   * @returns {boolean}
   */
  hasValidSnapshotFrame() {
    return Buffer.isBuffer(this.lastFrame) && this.lastFrame.length === FRAME;
  }

  /**
   * Returns true when frame is a full-length YUV420p Buffer of size FRAME.
   *
   * @returns {boolean}
   */
  hasFreshSessionFrame() {
    return Buffer.isBuffer(this.frame) && this.frame.length === FRAME;
  }

  /**
   * Copies the current session frame into an independent lastFrame Buffer when valid, returning true if copied.
   *
   * @returns {boolean}
   */
  preserveCurrentAsLastFrame() {
    if (!this.hasFreshSessionFrame() || !this.frame) {
      return false;
    }
    this.lastFrame = Buffer.from(this.frame);
    return true;
  }

  /**
   * Returns the epoch timestamp when the latest decoded frame was committed.
   *
   * @returns {number}
   */
  getFrameTimestamp() {
    return this.frameAt;
  }

  /**
   * Sets the epoch timestamp when the latest decoded frame arrived.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setFrameTimestamp(ts) {
    this.frameAt = ts;
  }

  /**
   * Returns true when a current frame exists and is newer than maxAgeMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} maxAgeMs - Maximum frame age in milliseconds.
   * @returns {boolean}
   */
  hasFreshFrame(now, maxAgeMs) {
    return Boolean(this.frame && now - this.frameAt < maxAgeMs);
  }

  /**
   * Returns true when a newly committed frame is waiting to be written to the encoder.
   *
   * @returns {boolean}
   */
  isFrameNew() {
    return Boolean(this.frameNew);
  }

  /**
   * Sets whether a newly decoded frame is waiting to be written to the encoder.
   *
   * @param {boolean} isNew - Pending frame flag.
   */
  setFrameNew(isNew) {
    this.frameNew = Boolean(isNew);
  }

  /**
   * Returns the epoch timestamp of the most recent encoder frame write.
   *
   * @returns {number}
   */
  getLastWriteAt() {
    return this.lastWrite;
  }

  /**
   * Sets the epoch timestamp of the most recent encoder frame write.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setLastWriteAt(ts) {
    this.lastWrite = ts;
  }

  /**
   * Returns the last YUV420p frame buffer written to encoder stdin.
   *
   * @returns {Uint8Array|null}
   */
  getLastSentFrame() {
    return this.lastSent;
  }

  /**
   * Returns true if frame differs from the last buffer sent to the encoder.
   *
   * @param {Uint8Array|null} frame - Candidate source frame buffer.
   * @returns {boolean}
   */
  hasEncoderSourceChanged(frame) {
    return frame !== this.lastSent;
  }

  /**
   * Returns true when lastFrame is a Buffer that has changed since the sleeping status cards were last rendered.
   *
   * @returns {boolean}
   */
  needsCardSnapshotRefresh() {
    return Boolean(Buffer.isBuffer(this.lastFrame) && this.lastRenderedSnapshot !== this.lastFrame);
  }

  /**
   * Records that sleeping status cards have been rendered against the current lastFrame snapshot.
   */
  markCardsRendered() {
    this.lastRenderedSnapshot = this.lastFrame;
  }

  /**
   * Lazily allocates and returns the reusable 1.38 MB decoder stdout assembly buffer.
   *
   * @returns {Buffer}
   */
  acquireDecoderReadBuffer() {
    if (!this.decoderReadBuf) {
      this.decoderReadBuf = Buffer.allocUnsafe(FRAME);
    }
    return this.decoderReadBuf;
  }

  /**
   * Returns the decoder stdout assembly buffer (or null before first decode).
   *
   * @returns {Buffer|null}
   */
  getDecoderReadBuffer() {
    return this.decoderReadBuf;
  }

  /**
   * Copies rawBuf in place into the next alternating slot of liveFrameRing so consecutive live frames never alias.
   *
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @returns {Buffer}
   */
  acquireNextLiveFrameSlot(rawBuf) {
    if (!this.liveFrameRing) {
      this.liveFrameRing = [Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME)];
    }
    this.liveFrameRingIdx = (this.liveFrameRingIdx + 1) & 1;
    const slot = this.liveFrameRing[this.liveFrameRingIdx];
    slot.set(rawBuf);
    return slot;
  }

  /**
   * Returns the two-slot live frame ring buffer (or null before first live frame).
   *
   * @returns {Buffer[]|null}
   */
  getLiveFrameRing() {
    return this.liveFrameRing;
  }

  /**
   * Acquires a recycled YUV420p frame buffer from downloadFramePool (or allocates one) and copies rawBuf in place.
   *
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @returns {Buffer}
   */
  acquireDownloadFrameBuffer(rawBuf) {
    const popped = this.downloadFramePool.pop();
    const buf = popped || Buffer.allocUnsafe(FRAME);
    buf.set(rawBuf);
    return buf;
  }

  /**
   * Returns a pooled Buffer to downloadFramePool when below DOWNLOAD_POOL_MAX_BUFFERS and outside liveFrameRing.
   *
   * @param {Uint8Array|null} buf - Candidate buffer to recycle.
   * @param {boolean} [checkRing=false] - Whether to exclude liveFrameRing buffers.
   */
  _recyclePoolBuffer(buf, checkRing = false) {
    if (!Buffer.isBuffer(buf) || this.downloadFramePool.length >= DOWNLOAD_POOL_MAX_BUFFERS) {
      return;
    }
    if (checkRing && this.liveFrameRing && (buf === this.liveFrameRing[0] || buf === this.liveFrameRing[1])) {
      return;
    }
    this.downloadFramePool.push(buf);
  }

  /**
   * Returns the number of reusable frame buffers currently pooled in downloadFramePool.
   *
   * @returns {number}
   */
  getDownloadFramePoolCount() {
    return this.downloadFramePool.length;
  }

  /**
   * Releases all pooled download frame buffers in place when a session ends.
   */
  clearDownloadFramePool() {
    this.downloadFramePool.length = 0;
  }

  /**
   * Returns the number of decoded live frames currently queued for paced output.
   *
   * @returns {number}
   */
  getBufferedLiveFrameCount() {
    return this.liveFrames.length;
  }

  /**
   * Clears queued live burst frames and active session frame pointers.
   */
  resetActiveFrames() {
    this.liveFrames = [];
    this.frame = null;
    this.frameNew = false;
  }

  /**
   * Returns true if an incoming decoded live video frame should be queued in liveFrames rather than overwriting frame.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ canBuffer?: boolean, minIntervalMs?: number }} [opts={}] - Session eligibility and minimum pace interval.
   * @returns {boolean}
   */
  shouldBufferLiveFrame(now, opts = {}) {
    const canBuffer = opts.canBuffer ?? true;
    const minIntervalMs = opts.minIntervalMs ?? DEFAULT_LIVE_FRAME_PACE_MS;
    if (!canBuffer || !this.hasWritableEncoderStdin() || !this.frame) {
      return false;
    }
    return Boolean(
      this.frameNew ||
      this.isEncoderStdinBackpressured() ||
      this.liveFrames.length > 0 ||
      now - this.lastWrite < minIntervalMs
    );
  }

  /**
   * Buffers a decoded live video frame during a multi-frame TCP burst, dropping and recycling the oldest frame if full.
   *
   * @param {Uint8Array} rawBuf - Raw decoded YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number|{
   *   canBuffer?: boolean,
   *   maxBurstFrames?: number,
   *   minIntervalMs?: number,
   * }} [optsOrMaxBurst] - Burst queue capacity number or options object.
   * @returns {Readonly<{ buffered: boolean, dropped: boolean }>}
   */
  bufferLiveFrame(rawBuf, now, optsOrMaxBurst = undefined) {
    const isNum = typeof optsOrMaxBurst === 'number';
    const opts = isNum ? undefined : optsOrMaxBurst;
    if (!this.shouldBufferLiveFrame(now, opts)) {
      return LIVE_FRAME_NOT_BUFFERED;
    }
    const maxBurstFrames = isNum ? optsOrMaxBurst : (opts?.maxBurstFrames ?? MAX_LIVE_BURST_FRAMES);
    let dropped = false;
    if (this.liveFrames.length >= maxBurstFrames) {
      const evicted = this.liveFrames.shift() || null;
      this._recyclePoolBuffer(evicted, false);
      dropped = true;
    }
    const frameCopy = this.acquireDownloadFrameBuffer(rawBuf);
    this.liveFrames.push(frameCopy);
    this.frameAt = now;
    if (TRACE_ENABLED) {
      this._emitLiveQueueTrace(dropped, maxBurstFrames);
    }
    return dropped ? LIVE_FRAME_DROPPED : LIVE_FRAME_BUFFERED;
  }

  /**
   * Emits `TRACE_EVENTS.LIVE_QUEUE_BUF` and triggers the adaptive trace window on burst overflow drops.
   *
   * @param {boolean} dropped - Whether the oldest queued live frame was evicted.
   * @param {number} maxBurstFrames - Configured live burst queue capacity.
   */
  _emitLiveQueueTrace(dropped, maxBurstFrames) {
    if (!pipelineTraceVec) {
      return;
    }
    const monoMs = performance.now();
    if (dropped) {
      triggerTraceWindow(monoMs);
    }
    const dropFlags = dropped ? TRACE_FLAGS.DROPPED | TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE;
    const bpFlag = this.isEncoderStdinBackpressured() ? TRACE_FLAGS.BACKPRESSURED : TRACE_FLAGS.NONE;
    pipelineTraceVec[0] = this.traceCamId;
    pipelineTraceVec[1] = dropFlags | bpFlag;
    pipelineTraceVec[2] = 0;
    pipelineTraceVec[3] = this.liveFrames.length;
    pipelineTraceVec[4] = this.downloadFramePool.length;
    pipelineTraceVec[5] = dropped ? 1 : 0;
    pipelineTraceVec[6] = maxBurstFrames;
    traceEmit(TRACE_EVENTS.LIVE_QUEUE_BUF, pipelineTraceVec, monoMs);
  }

  /**
   * Returns true when buffered live burst frames are ready to advance without overwriting an unencoded frame.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} frameIntervalMs - Minimum interval between live frames in milliseconds.
   * @param {boolean} isActiveLive - Whether the camera is in an active live (non-download) session.
   * @returns {boolean}
   */
  canAdvanceLiveFrame(now, frameIntervalMs, isActiveLive) {
    return Boolean(
      isActiveLive &&
      this.liveFrames.length > 0 &&
      !this.frameNew &&
      now - this.lastWrite >= frameIntervalMs &&
      this.hasClearedMinWriteSpacing(now)
    );
  }

  /**
   * Advances liveFrames by one frame when due and recycles the previous non-ring buffer into downloadFramePool.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} frameIntervalMs - Minimum interval between live frames in milliseconds.
   * @param {boolean} isActiveLive - Whether the camera is in an active live session.
   * @returns {Uint8Array|null}
   */
  consumeNextLiveFrame(now, frameIntervalMs, isActiveLive) {
    if (!this.canAdvanceLiveFrame(now, frameIntervalMs, isActiveLive)) {
      return null;
    }
    const prevFrame = this.frame;
    const nextBuf = this.liveFrames.shift() || null;
    if (prevFrame !== nextBuf) {
      this._recyclePoolBuffer(prevFrame, true);
    }
    this.frame = nextBuf;
    this.frameAt = now;
    this.frameNew = true;
    this.lastFrame = nextBuf;
    return nextBuf;
  }

  /**
   * Returns true when buffered backfill download frames are ready to advance without overwriting an unencoded frame.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} frameIntervalMs - Minimum interval between download frames in milliseconds.
   * @param {boolean} hasBufferedDownload - Whether backfill playback has queued frames.
   * @returns {boolean}
   */
  canAdvanceDownloadFrame(now, frameIntervalMs, hasBufferedDownload) {
    return Boolean(
      hasBufferedDownload &&
      !this.frameNew &&
      now - this.lastWrite >= frameIntervalMs &&
      this.hasClearedMinWriteSpacing(now)
    );
  }

  /**
   * Commits the next buffered backfill download frame and recycles the previous buffer into downloadFramePool.
   *
   * @param {Uint8Array} nextBuf - Next buffered backfill frame.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {Uint8Array}
   */
  commitDownloadFrame(nextBuf, now) {
    const prevFrame = this.frame;
    if (prevFrame !== nextBuf) {
      this._recyclePoolBuffer(prevFrame, true);
    }
    this.frame = nextBuf;
    this.frameAt = now;
    this.frameNew = true;
    this.lastFrame = nextBuf;
    if (TRACE_ENABLED) {
      this._emitBackfillCommitTrace(nextBuf, now);
    }
    return nextBuf;
  }

  /**
   * Emits `TRACE_EVENTS.BF_FRAME_COMMIT` with YUV420p luma hash, pool depth, and elapsed write delta.
   *
   * @param {Uint8Array} nextBuf - Committed backfill YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  _emitBackfillCommitTrace(nextBuf, now) {
    if (!pipelineTraceVec || !pipelineHashPair) {
      return;
    }
    hashYuvFrame64(nextBuf, LUMA_PLANE_BYTES, pipelineHashPair);
    const bpFlag = this.isEncoderStdinBackpressured() ? TRACE_FLAGS.BACKPRESSURED : TRACE_FLAGS.NONE;
    pipelineTraceVec[0] = this.traceCamId;
    pipelineTraceVec[1] = TRACE_FLAGS.OK | bpFlag;
    pipelineTraceVec[2] = 0;
    pipelineTraceVec[3] = pipelineHashPair[0];
    pipelineTraceVec[4] = pipelineHashPair[1];
    pipelineTraceVec[5] = this.downloadFramePool.length;
    pipelineTraceVec[6] = Math.max(0, Math.round(now - this.lastWrite));
    traceEmit(TRACE_EVENTS.BF_FRAME_COMMIT, pipelineTraceVec);
  }

  /**
   * Commits a newly decoded YUV420p frame and preserves an non-aliasing clean snapshot in lastFrame.
   *
   * @param {Uint8Array} liveFrame - Frame buffer assigned to frame.
   * @param {Uint8Array} snapshotCopy - Independent snapshot buffer (or liveFrame when alternating ring slots).
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  commitDecodedFrame(liveFrame, snapshotCopy, now) {
    const prevFrame = this.frame;
    this.frame = liveFrame;
    this.frameAt = now;
    this.frameNew = true;
    this.lastFrame = snapshotCopy === liveFrame && prevFrame && prevFrame !== liveFrame ? prevFrame : snapshotCopy;
  }

  /**
   * Extends the encoder keyframe burst window by durationMs from now.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [durationMs=SHORT_KEYFRAME_BURST_MS] - Burst duration in milliseconds.
   */
  triggerKeyframeBurst(now = Date.now(), durationMs = SHORT_KEYFRAME_BURST_MS) {
    this.burstUntil = Math.max(this.burstUntil || 0, now + durationMs);
  }

  /**
   * Configures the burst window on session start or end (0ms during backfill download start, KEYFRAME_BURST_MS else).
   *
   * @param {boolean} suppressBurst - True when starting a backfill download session.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  configureSessionBurst(suppressBurst, now) {
    this.burstUntil = suppressBurst ? 0 : now + KEYFRAME_BURST_MS;
  }

  /**
   * Returns true when now is inside an active keyframe burst window.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isInKeyframeBurst(now = Date.now()) {
    return now < (this.burstUntil || 0);
  }

  /**
   * Marks that no go2rtc consumers are currently connected to the encoder output.
   */
  clearConsumerConnected() {
    this.encoderConsumerConnected = false;
  }

  /**
   * Marks that a go2rtc consumer attached to the encoder output and triggers a keyframe burst on first attach.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} isBackfill - Whether the camera is currently in backfill playback.
   * @returns {boolean} True on a new consumer attach transition.
   */
  markConsumerConnected(now, isBackfill) {
    if (this.encoderConsumerConnected) {
      return false;
    }
    this.encoderConsumerConnected = true;
    if (!isBackfill) {
      this.triggerKeyframeBurst(now, KEYFRAME_BURST_MS);
    }
    return true;
  }

  /**
   * Attaches a newly spawned persistent FFmpeg encoder process and initializes burst state.
   *
   * @param {EncoderProcessLike|null} enc - Spawned FFmpeg encoder ChildProcess.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  attachEncoder(enc, now = Date.now()) {
    this.clearEncoderKillTimer();
    this.enc = enc;
    this.encoderConsumerConnected = false;
    this.lastSent = null;
    this.lastWrite = now;
    this.lastDrainAt = 0;
    this.burstUntil = now + KEYFRAME_BURST_MS;
  }

  /**
   * Records when a backpressured encoder stdin pipe finished draining into FFmpeg (`ff_read_packet` stamps wallclock
   * `PTS` at end-of-frame read) so the next write honors minimum inter-frame wallclock PTS spacing without shifting
   * normal frame-cadence `lastWrite` anchors.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  recordEncoderStdinDrain(now = Date.now()) {
    if (now > this.lastDrainAt) {
      this.lastDrainAt = now;
    }
  }

  /**
   * Returns the remaining milliseconds required before the next encoder stdin write can safely proceed without
   * colliding in FFmpeg's `rawvideo` input timebase (`0` when ready immediately).
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps=LIVE_FPS] - Target live frame rate.
   * @returns {number}
   */
  getRemainingMinWriteSpacingMs(now, liveFps = LIVE_FPS) {
    if (this.lastSent === null) {
      return 0;
    }
    const minIntervalMs = computeMinEncoderWriteIntervalMs(liveFps);
    const sinceWrite = minIntervalMs - (now - this.lastWrite);
    const sinceDrain = this.lastDrainAt > 0 ? minIntervalMs - (now - this.lastDrainAt) : 0;
    return Math.max(0, sinceWrite, sinceDrain);
  }

  /**
   * Returns true when enough wallclock time has elapsed since the previous frame write and any recent stdin drain
   * to avoid colliding in FFmpeg's `rawvideo` input timebase.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [liveFps=LIVE_FPS] - Target live frame rate.
   * @returns {boolean}
   */
  hasClearedMinWriteSpacing(now, liveFps = LIVE_FPS) {
    return this.getRemainingMinWriteSpacingMs(now, liveFps) <= 0;
  }

  /**
   * Clears the attached encoder if it matches enc.
   *
   * @param {unknown} enc - Exiting FFmpeg encoder process.
   * @returns {boolean} True if matched and detached.
   */
  detachEncoderIfMatch(enc) {
    if (this.enc === enc) {
      this.clearEncoderKillTimer();
      this.enc = null;
      this.encoderConsumerConnected = false;
      return true;
    }
    return false;
  }

  /**
   * Detaches and SIGKILLs any running encoder process for an offline camera, returning true if a process was attached.
   *
   * @returns {boolean}
   */
  killForOffline() {
    this.clearEncoderKillTimer();
    this.encoderConsumerConnected = false;
    if (!this.enc) {
      return false;
    }
    const enc = this.enc;
    this.enc = null;
    if (FramePipeline.canSignalProcess(enc)) {
      try {
        enc.kill(PROCESS_SIGNALS.SIGKILL);
      } catch (err) {
        // Ignore errors when stopping encoder for offline state.
      }
    }
    return true;
  }

  /**
   * Clears any pending encoder SIGKILL escalation timer.
   */
  clearEncoderKillTimer() {
    this.encKillTimer.clear();
  }

  /**
   * Terminates the persistent FFmpeg encoder process on shutdown, escalating to SIGKILL after ENCODER_SIGKILL_DELAY_MS.
   */
  stopEncoderProcess() {
    this.clearEncoderKillTimer();
    const targetEnc = this.enc;
    if (!FramePipeline.canSignalProcess(targetEnc)) {
      return;
    }
    let exited = FramePipeline.hasProcessExited(targetEnc);
    const onExit = () => {
      exited = true;
      this.clearEncoderKillTimer();
    };
    if (typeof targetEnc.once === 'function') {
      targetEnc.once('exit', onExit);
    }
    try {
      targetEnc.kill(PROCESS_SIGNALS.SIGTERM);
    } catch (err) {
      // Ignore errors when stopping encoder on shutdown.
    }
    if (exited || FramePipeline.hasProcessExited(targetEnc)) {
      this.clearEncoderKillTimer();
      return;
    }
    this.encKillTimer.after(ENCODER_SIGKILL_DELAY_MS, () => {
      if (typeof targetEnc.removeListener === 'function') {
        targetEnc.removeListener('exit', onExit);
      }
      if (exited || !FramePipeline.canSignalProcess(targetEnc) || FramePipeline.hasProcessExited(targetEnc)) {
        return;
      }
      try {
        targetEnc.kill(PROCESS_SIGNALS.SIGKILL);
      } catch (err) {
        // Ignore errors if encoder already exited before SIGKILL.
      }
    });
  }

  /**
   * Returns true when an FFmpeg encoder process is currently attached.
   *
   * @returns {boolean}
   */
  hasEncoderProcess() {
    return Boolean(this.enc);
  }

  /**
   * Returns true when the attached FFmpeg encoder has a writable stdin pipe.
   *
   * @returns {boolean}
   */
  hasWritableEncoderStdin() {
    return Boolean(this.enc && this.enc.stdin && this.enc.stdin.writable);
  }

  /**
   * Returns true when the attached FFmpeg encoder stdin pipe is currently applying backpressure.
   *
   * @returns {boolean}
   */
  isEncoderStdinBackpressured() {
    return Boolean(this.enc && this.enc.stdin && this.enc.stdin.writableNeedDrain);
  }

  /**
   * Returns true if the encoder has not accepted a frame within timeoutMs.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [timeoutMs=DEFAULT_ENCODER_WEDGED_TIMEOUT_MS] - Wedged timeout threshold in ms.
   * @returns {boolean}
   */
  isEncoderWedged(now = Date.now(), timeoutMs = DEFAULT_ENCODER_WEDGED_TIMEOUT_MS) {
    return Boolean(now - this.lastWrite > timeoutMs);
  }

  /**
   * Force-kills a wedged FFmpeg encoder process with SIGKILL.
   */
  killWedgedEncoder() {
    if (!FramePipeline.canSignalProcess(this.enc)) {
      return;
    }
    try {
      this.enc.kill(PROCESS_SIGNALS.SIGKILL);
    } catch (err) {
      // Ignore kill errors on wedged encoder.
    }
  }

  /**
   * Records that frame was written to encoder stdin and updates the rolling FPS measurement window.
   *
   * @param {Uint8Array} frame - Frame buffer written to encoder.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  markFrameEncoded(frame, now) {
    if (!this.fpsWindowStartAt || now < this.fpsWindowStartAt) {
      this.fpsWindowStartAt = now;
      this.fpsFrameCount = 1;
    } else {
      this.fpsFrameCount++;
      const elapsedMs = now - this.fpsWindowStartAt;
      if (elapsedMs >= MS_PER_SECOND) {
        this.measuredFps = (this.fpsFrameCount * MS_PER_SECOND) / elapsedMs;
        this.fpsWindowStartAt = now;
        this.fpsFrameCount = 0;
      } else if (this.measuredFps === 0 && elapsedMs > 0) {
        this.measuredFps = (Math.max(1, this.fpsFrameCount - 1) * MS_PER_SECOND) / elapsedMs;
      }
    }
    this.lastWrite = now;
    this.lastSent = frame;
    this.frameNew = false;
  }

  /**
   * Determines whether a frame should be written to encoder stdin on the current tick.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   isLive: boolean,
   *   isBackfill?: boolean,
   *   stateChanged: boolean,
   *   inBurst: boolean,
   *   liveFps?: number,
   *   idleFps?: number,
   *   downloadPaceLeadMs?: number,
   *   liveHeartbeatWriteMs?: number,
   * }} opts - Frame pacing parameters.
   * @param {boolean|number} [backfillOrFps] - Explicit backfill flag or positive backfill playback FPS.
   * @returns {boolean}
   */
  shouldWriteEncoderFrame(now, opts, backfillOrFps = undefined) {
    const liveFps = opts.liveFps ?? LIVE_FPS;
    if (!this.hasClearedMinWriteSpacing(now, liveFps)) {
      return false;
    }
    const idleFps = opts.idleFps ?? IDLE_FPS;
    const hasExplicitBackfillFps = typeof backfillOrFps === 'number' && backfillOrFps > 0;
    const backfill =
      typeof backfillOrFps === 'number' ? hasExplicitBackfillFps : (backfillOrFps ?? Boolean(opts.isBackfill));
    const cadenceFps = hasExplicitBackfillFps ? backfillOrFps : liveFps;
    const downloadPaceLeadMs = opts.downloadPaceLeadMs ?? DEFAULT_DOWNLOAD_PACE_LEAD_MS;
    const liveHeartbeatWriteMs = opts.liveHeartbeatWriteMs ?? DEFAULT_LIVE_HEARTBEAT_WRITE_MS;
    const elapsedMs = now - this.lastWrite;
    const livePaceMs = Math.floor(MS_PER_SECOND / cadenceFps) - downloadPaceLeadMs;
    const liveBurstMs = Math.ceil(MS_PER_SECOND / liveFps);
    const liveIntervalMs = backfill ? livePaceMs : opts.inBurst ? liveBurstMs : liveHeartbeatWriteMs;
    const idleIntervalMs = opts.inBurst ? livePaceMs : MS_PER_SECOND / idleFps;
    return opts.isLive
      ? Boolean(this.frameNew || opts.stateChanged || elapsedMs >= liveIntervalMs)
      : Boolean(opts.stateChanged || elapsedMs >= idleIntervalMs);
  }

  /**
   * Writes outFrame to encoder stdin when writable and updates lastWrite/lastSent/frameNew.
   *
   * @param {Uint8Array} outFrame - Frame buffer to write to stdin.
   * @param {Uint8Array} rawFrame - Underlying source frame buffer for change tracking.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  writeVideoFrame(outFrame, rawFrame, now = Date.now()) {
    if (this.hasWritableEncoderStdin() && this.enc && this.enc.stdin) {
      this.enc.stdin.write(outFrame);
      this.markFrameEncoded(rawFrame, now);
    }
  }

  /**
   * Writes one 64ms PCM audio chunk to encoder stdio[3] only when writable and not backpressured.
   *
   * @param {() => Uint8Array} produceChunk - Lazy callback producing the PCM or silence chunk.
   * @returns {boolean} True when written to the audio pipe.
   */
  writeAudioTick(produceChunk) {
    const audioPipe = this.enc && this.enc.stdio ? this.enc.stdio[ENCODER_AUDIO_PIPE_INDEX] : null;
    if (
      !audioPipe ||
      !('writable' in audioPipe) ||
      !audioPipe.writable ||
      audioPipe.writableNeedDrain ||
      typeof audioPipe.write !== 'function'
    ) {
      return false;
    }
    audioPipe.write(produceChunk());
    return true;
  }

  /**
   * Resolves the effective hardware acceleration mode ('', 'vaapi', 'qsv', 'nvenc', 'v4l2m2m').
   *
   * @param {string} globalHwaccel - Configured global hardware acceleration mode.
   * @returns {string}
   */
  resolveActiveHwaccel(globalHwaccel) {
    return this.useHwaccel ? String(globalHwaccel || '') : '';
  }

  /**
   * Resolves the FFmpeg video encoder codec name ('h264_*' or 'libx264').
   *
   * @param {string} [globalHwaccel=ACTIVE_HWACCEL] - Configured global hardware acceleration mode.
   * @returns {string}
   */
  resolveEncoderCodec(globalHwaccel = ACTIVE_HWACCEL) {
    const hwMode = this.resolveActiveHwaccel(globalHwaccel);
    return hwMode ? HW_VIDEO_CODECS[hwMode] || HW_VIDEO_CODEC_PREFIX + hwMode : SOFTWARE_VIDEO_CODEC;
  }

  /**
   * Disables hardware acceleration on this camera so subsequent spawns fall back to software libx264.
   */
  disableHwaccel() {
    this.useHwaccel = false;
  }

  /**
   * Returns the rolling measured output frame rate in frames per second.
   *
   * @returns {number}
   */
  getMeasuredFps() {
    return this.measuredFps;
  }

  /**
   * Builds the frozen FFmpeg encoder status sub-object for GET /api/status.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   pausedForOffline: boolean,
   *   sessionActive: boolean,
   *   globalHwaccel?: string,
   * }} [opts=DEFAULT_ENCODER_STATUS_OPTS] - Offline pause, active session, and global hwaccel state.
   * @returns {Readonly<{
   *   running: boolean,
   *   paused_for_offline: boolean,
   *   codec: string,
   *   hwaccel_fallback: boolean,
   *   consumer_connected: boolean,
   *   stdin_backpressured: boolean,
   *   target_fps: number,
   *   measured_fps: number,
   *   last_write_ago_secs: number,
   *   has_cached_snapshot: boolean,
   * }>}
   */
  toEncoderStatusSummary(now, opts = DEFAULT_ENCODER_STATUS_OPTS) {
    const globalHwaccel = opts.globalHwaccel ?? ACTIVE_HWACCEL;
    return Object.freeze({
      running: this.hasEncoderProcess(),
      paused_for_offline: Boolean(opts.pausedForOffline),
      codec: this.resolveEncoderCodec(globalHwaccel),
      hwaccel_fallback: Boolean(globalHwaccel && !this.useHwaccel),
      consumer_connected: Boolean(this.encoderConsumerConnected),
      stdin_backpressured: this.isEncoderStdinBackpressured(),
      target_fps: opts.sessionActive || this.isInKeyframeBurst(now) ? LIVE_FPS : IDLE_FPS,
      measured_fps: this.measuredFps > 0 ? roundTenths(this.measuredFps) : 0,
      last_write_ago_secs: Math.max(0, roundTenths((now - this.lastWrite) / MS_PER_SECOND)),
      has_cached_snapshot: this.hasCachedSnapshot(),
    });
  }
}

module.exports = {
  DEFAULT_LIVE_FRAME_PACE_MS,
  MAX_LIVE_BURST_FRAMES,
  DEFAULT_ENCODER_WEDGED_TIMEOUT_MS,
  RAWVIDEO_TIMEBASE_MULTIPLIER,
  computeMinEncoderWriteIntervalMs,
  computeRawvideoThreadQueueSize,
  FramePipeline,
};
