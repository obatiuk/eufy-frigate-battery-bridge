// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Per-session FFmpeg decoder backpressure finite state machine, pre-allocated compressed A/V packet queues,
 * P2P/RTSP spawn failure backoff counters, and P2P retry timer owned by StreamSession.
 */
'use strict';

const {AUDIO} = require('../../infra/config');
const {ManagedTimer} = require('../../infra/timers');
const {DECODER_STATES, ALLOWED_DECODER_TRANSITIONS} = require('./states');
const sessionAttempt = require('./session-attempt');
const {DEFAULT_RTSP_HANDSHAKE_MIN_MS, DEFAULT_RTSP_DEC_STALL_MS} = require('./session-attempt');

const DECODER_AUDIO_STDOUT_INDEX = 4;
const MAX_LIVE_PENDING_VIDEO_PACKETS = 150;
const MAX_DOWNLOAD_PENDING_VIDEO_PACKETS = 2400;
const MAX_LIVE_PENDING_AUDIO_PACKETS = 200;
const MAX_DOWNLOAD_PENDING_AUDIO_PACKETS = 3000;

/**
 * @typedef {{
 *   writable?: boolean,
 *   writableNeedDrain?: boolean,
 *   write?: (chunk: Uint8Array) => unknown,
 *   end?: () => unknown,
 * } & object} DecoderWritablePipeLike
 */
/**
 * @typedef {{
 *   readableEnded?: boolean,
 *   closed?: boolean,
 *   readableLength?: number,
 *   pause?: () => unknown,
 *   resume?: () => unknown,
 *   once?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   on?: (event: string, listener: (...args: unknown[]) => void) => unknown,
 * } & object} DecoderReadablePipeLike
 */
/**
 * @typedef {{
 *   pid?: number,
 *   exitCode?: number|null,
 *   signalCode?: string|null,
 *   stdin?: DecoderWritablePipeLike|null,
 *   stdout?: DecoderReadablePipeLike|null,
 *   audioStdin?: DecoderWritablePipeLike|null,
 *   audioStdout?: DecoderReadablePipeLike|null,
 *   markInputFlushing?: () => void,
 *   stdio?: ReadonlyArray<
 *     DecoderWritablePipeLike|import('node:stream').Readable|import('node:events').EventEmitter|null|undefined
 *   >,
 *   kill?: (signal?: NodeJS.Signals|number) => unknown,
 * } & object} DecoderProcessLike
 */
/**
 * @typedef {{
 *   p2pFailures: number,
 *   p2pRetryAfterAt: number,
 *   p2pSessionId: number,
 *   p2pRetryTimer: ManagedTimer,
 *   rtspSpawnFailures: number,
 *   rtspSessionId: number,
 *   pendingStops: Set<Promise<void>>,
 * }} DecoderSpawnState
 */
/**
 * @typedef {{
 *   active: boolean,
 *   mode: string,
 *   getDecoder: () => DecoderLink,
 *   getId: () => number,
 *   isCurrent: (sessionId: number, mode?: string) => boolean,
 *   isBackfillPlayback: () => boolean,
 *   canIngestP2pPacket: () => boolean,
 *   recordDroppedFrame: () => void,
 *   setFirstFrameAt: (ts: number) => void,
 *   clearRtspRetryTimer: () => void,
 *   updateStreamFormat: (codec: string, width: number, height: number) => void,
 * }} DecoderSessionHost
 */

/**
 * Owns the per-session FFmpeg decoder backpressure FSM, bounded A/V packet queues, and spawn backoff state.
 */
class DecoderLink {
  /**
   * @param {DecoderSessionHost} session - Owning StreamSession host contract.
   * @param {{
   *   onTransition?: (prev: string, next: string, reason: string) => void,
   *   onRefused?: (prev: string, next: string, reason: string) => void,
   * }} [callbacks={}] - Optional FSM transition logger callbacks.
   */
  constructor(session, callbacks = {}) {
    this.session = session;
    this.onTransition = typeof callbacks.onTransition === 'function' ? callbacks.onTransition : () => {};
    this.onRefused = typeof callbacks.onRefused === 'function' ? callbacks.onRefused : () => {};
    /** @type {string} */
    this.state = DECODER_STATES.DETACHED;
    /** @type {DecoderProcessLike|null} */
    this.proc = null;
    this.spawnedAt = 0;
    /** @type {Uint8Array[]} */
    this.pendingVideoPackets = [];
    /** @type {Uint8Array[]} */
    this.pendingAudioPackets = [];
    this.inputEnded = false;
    this.stdoutPaused = false;
    /** @type {DecoderSpawnState} */
    this.spawnState = {
      p2pFailures: 0,
      p2pRetryAfterAt: 0,
      p2pSessionId: -1,
      p2pRetryTimer: new ManagedTimer(),
      rtspSpawnFailures: 0,
      rtspSessionId: -1,
      pendingStops: new Set(),
    };
  }

  /**
   * Returns true if proc is the currently attached decoder process.
   *
   * @param {unknown} proc - Candidate FFmpeg decoder process.
   * @returns {boolean}
   */
  isProcess(proc) {
    return this.proc === proc;
  }

  /**
   * Returns true if dec is the active decoder for sessionId (and optional mode).
   *
   * @param {unknown} dec - Spawned FFmpeg decoder process.
   * @param {number} sessionId - Expected session identifier.
   * @param {string} [mode=''] - Optional expected stream mode.
   * @returns {boolean}
   */
  isActive(dec, sessionId, mode = '') {
    return this.proc === dec ? this.session.isCurrent(sessionId, mode) : false;
  }

  /**
   * Returns true if a decoder process is currently attached.
   *
   * @returns {boolean}
   */
  hasProcess() {
    return Boolean(this.proc);
  }

  /**
   * Returns true when compressed video packets are queued waiting for decoder drain.
   *
   * @returns {boolean}
   */
  hasPendingVideoPackets() {
    return this.pendingVideoPackets.length > 0;
  }

  /**
   * Returns true if an RTSP pull decoder has stayed alive past initial 404 exit and is negotiating handshake.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [minActiveMs] - Minimum process age indicating 404 did not immediately exit.
   * @param {number} [maxStallMs] - Maximum time to wait for Frame 0 before considering stalled.
   * @returns {boolean}
   */
  isRtspHandshaking(now, minActiveMs = undefined, maxStallMs = undefined) {
    const useDefaults =
      (minActiveMs === undefined || minActiveMs === DEFAULT_RTSP_HANDSHAKE_MIN_MS) &&
      (maxStallMs === undefined || maxStallMs === DEFAULT_RTSP_DEC_STALL_MS);
    return sessionAttempt.isRtspDecoderHandshaking(
      this.session,
      now,
      useDefaults ? undefined : {minActiveMs, maxStallMs}
    );
  }

  /**
   * Returns true when an attached decoder has been running at or past stallMs without producing video.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} stallMs - Stall threshold in milliseconds.
   * @returns {boolean}
   */
  isStalledPast(now, stallMs) {
    return this.proc ? now - (this.spawnedAt || 0) >= stallMs : false;
  }

  /**
   * Returns true when the attached FFmpeg decoder stdout stream is paused for backpressure.
   *
   * @returns {boolean}
   */
  isStdoutPaused() {
    return Boolean(this.stdoutPaused);
  }

  /**
   * Returns true once EOF has been signaled on decoder input pipes.
   *
   * @returns {boolean}
   */
  isInputEnded() {
    return Boolean(this.inputEnded);
  }

  /**
   * Returns true if the current session is inside a post-spawn-error P2P decoder backoff window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isP2pSpawnBackedOff(now) {
    return this.spawnState.p2pSessionId === this.session.getId() ? now < this.spawnState.p2pRetryAfterAt : false;
  }

  /**
   * Returns true when decoder input packets, stdout backpressure, and unread stdout bytes are all drained.
   *
   * @returns {boolean}
   */
  isPipeDrained() {
    const hasUnreadStdout = Boolean(this.proc && this.proc.stdout && (this.proc.stdout.readableLength || 0) > 0);
    const rawAudioOut = this.proc
      ? this.proc.audioStdout || (this.proc.stdio ? this.proc.stdio[DECODER_AUDIO_STDOUT_INDEX] : null)
      : null;
    const hasUnreadAudioStdout = Boolean(
      rawAudioOut &&
      'readableLength' in rawAudioOut &&
      typeof rawAudioOut.readableLength === 'number' &&
      rawAudioOut.readableLength > 0
    );
    return (
      this.pendingVideoPackets.length === 0 &&
      this.pendingAudioPackets.length === 0 &&
      !this.stdoutPaused &&
      !hasUnreadStdout &&
      !hasUnreadAudioStdout
    );
  }

  /**
   * Returns true if an exiting backfill decoder still has unread stdout frames that must finish draining first.
   *
   * @param {unknown} dec - Exiting FFmpeg decoder process.
   * @returns {boolean}
   */
  shouldDeferDetachOnExit(dec) {
    return sessionAttempt.shouldDeferDecoderDetachOnExit(this.session, dec);
  }

  /**
   * Returns the current DECODER_STATES value.
   *
   * @returns {string}
   */
  getState() {
    return this.state;
  }

  /**
   * Returns the epoch timestamp when the active decoder process was attached (`0` when detached).
   *
   * @returns {number}
   */
  getSpawnedAt() {
    return this.spawnedAt;
  }

  /**
   * Returns the per-session decoder spawn backoff, retry timer, and in-flight stop tracking state.
   *
   * @returns {DecoderSpawnState}
   */
  getSpawnState() {
    return this.spawnState;
  }

  /**
   * Returns the count of queued compressed video packets awaiting decoder consumption.
   *
   * @returns {number}
   */
  getPendingVideoPacketCount() {
    return this.pendingVideoPackets.length;
  }

  /**
   * Returns the count of queued compressed audio packets awaiting decoder consumption.
   *
   * @returns {number}
   */
  getPendingAudioPacketCount() {
    return this.pendingAudioPackets.length;
  }

  /**
   * Transitions the decoder backpressure FSM to nextState when permitted by ALLOWED_DECODER_TRANSITIONS.
   *
   * @param {string} nextState - Target DECODER_STATES value.
   * @param {string} [reason=''] - Human-readable transition reason.
   * @returns {string}
   */
  transitionTo(nextState, reason = '') {
    const prevState = this.state;
    const allowed = Object.hasOwn(ALLOWED_DECODER_TRANSITIONS, prevState)
      ? ALLOWED_DECODER_TRANSITIONS[prevState]
      : undefined;
    if (prevState && !(allowed && allowed.has(nextState))) {
      this.onRefused(prevState, nextState, reason);
      return this.state;
    }
    this.state = nextState;
    if (prevState && prevState !== nextState) {
      this.onTransition(prevState, nextState, reason);
    }
    return this.state;
  }

  /**
   * Mutates pre-allocated packet queues empty in place, clears pause/EOF flags, and resets firstFrameAt.
   */
  resetPipeState() {
    this.pendingVideoPackets.length = 0;
    this.pendingAudioPackets.length = 0;
    this.inputEnded = false;
    this.stdoutPaused = false;
    this.session.setFirstFrameAt(0);
  }

  /**
   * Resets pipe state, P2P retry timer, spawn backoffs, and decoder FSM state when a stream session ends.
   */
  resetForSessionEnd() {
    this.resetPipeState();
    this.clearP2pRetryTimer();
    this.resetP2pBackoff();
    this.resetRtspBackoff();
    this.transitionTo(DECODER_STATES.DETACHED, 'session ended');
    this.spawnedAt = 0;
  }

  /**
   * Attaches a spawned FFmpeg decoder process, transitions to HANDSHAKING, and drains queued packets.
   *
   * @param {DecoderProcessLike|null} dec - Spawned FFmpeg ChildProcess or decoder pair.
   * @param {number} [spawnedAt=0] - Spawn timestamp in milliseconds.
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio pipe draining is enabled.
   */
  attach(dec, spawnedAt = 0, audioEnabled = AUDIO) {
    this.proc = dec;
    this.spawnedAt = spawnedAt;
    if (this.inputEnded && dec && typeof dec.markInputFlushing === 'function') {
      dec.markInputFlushing();
    }
    this.transitionTo(DECODER_STATES.HANDSHAKING, 'decoder attached');
    this.drainPendingInput(audioEnabled);
  }

  /**
   * Resets P2P/backfill decoder spawn failure backoff counters after a decoded frame or session teardown.
   */
  resetP2pBackoff() {
    this.spawnState.p2pFailures = 0;
    this.spawnState.p2pRetryAfterAt = 0;
  }

  /**
   * Resets RTSP decoder spawn failure backoff count after a decoded frame or session teardown.
   */
  resetRtspBackoff() {
    this.spawnState.rtspSpawnFailures = 0;
  }

  /**
   * Clears any pending P2P/backfill decoder spawn retry timer.
   */
  clearP2pRetryTimer() {
    this.spawnState.p2pRetryTimer.clear();
  }

  /**
   * Schedules a deferred P2P/backfill decoder spawn retry timer after delayMs, replacing any pending timer.
   *
   * @param {number} delayMs - Backoff delay in milliseconds.
   * @param {() => void} onRetry - Callback invoked when the retry timer fires.
   */
  scheduleP2pRetry(delayMs, onRetry) {
    this.spawnState.p2pRetryTimer.after(delayMs, onRetry);
  }

  /**
   * Clears RTSP and P2P retry timers, resets decoder pipes and format state, transitions to DETACHED, and returns proc.
   *
   * @returns {DecoderProcessLike|null} Detached FFmpeg ChildProcess or null.
   */
  detach() {
    this.session.clearRtspRetryTimer();
    this.clearP2pRetryTimer();
    const dec = this.proc;
    this.proc = null;
    this.spawnedAt = 0;
    this.resetPipeState();
    this.transitionTo(DECODER_STATES.DETACHED, 'decoder detached');
    this.session.updateStreamFormat('', 0, 0);
    return dec;
  }

  /**
   * Clears proc (and optionally spawnedAt) when it matches the exiting decoder process.
   *
   * @param {unknown} dec - Exiting FFmpeg decoder process.
   * @param {boolean} [clearSpawnedAt=false] - Whether to reset spawnedAt = 0.
   * @returns {boolean} True if matched and cleared.
   */
  detachIfMatch(dec, clearSpawnedAt = false) {
    if (this.proc === dec) {
      this.proc = null;
      if (clearSpawnedAt) {
        this.spawnedAt = 0;
      }
      this.transitionTo(DECODER_STATES.DETACHED, 'decoder exited');
      return true;
    }
    return false;
  }

  /**
   * Marks the attached FFmpeg decoder as actively decoding media.
   *
   * @returns {string} Resulting decoder FSM state.
   */
  markDecoding() {
    if (!this.stdoutPaused && !this.inputEnded) {
      return this.transitionTo(DECODER_STATES.DECODING, 'first frame decoded');
    }
    return this.state;
  }

  /**
   * Pauses decoder stdout when backfill frame buffering hits high watermark and transitions to PAUSED_BACKPRESSURE.
   *
   * @returns {string} Resulting decoder FSM state.
   */
  pauseStdout() {
    this.stdoutPaused = true;
    this.transitionTo(DECODER_STATES.PAUSED_BACKPRESSURE, 'high watermark reached');
    if (this.proc && this.proc.stdout && typeof this.proc.stdout.pause === 'function') {
      this.proc.stdout.pause();
    }
    return this.state;
  }

  /**
   * Queues a compressed Annex-B video packet when paused/backpressured or writes it directly to decoder stdin.
   *
   * @param {Uint8Array} packetBuf - Raw compressed H.264/H.265 packet.
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio pipe draining is enabled.
   * @returns {boolean} True if written or queued.
   */
  enqueueOrWriteVideoPacket(packetBuf, audioEnabled = AUDIO) {
    const isBackfill = this.session.isBackfillPlayback();
    const maxVideoPkts = isBackfill ? MAX_DOWNLOAD_PENDING_VIDEO_PACKETS : MAX_LIVE_PENDING_VIDEO_PACKETS;
    if (!this.proc) {
      if (isBackfill && this.session.canIngestP2pPacket() && !this.inputEnded) {
        this._pushBoundedPacket(this.pendingVideoPackets, packetBuf, maxVideoPkts);
        return true;
      }
      return false;
    }
    const stdin = this.proc.stdin;
    if (!stdin || !stdin.writable || typeof stdin.write !== 'function') {
      return false;
    }
    if (this.stdoutPaused || this.pendingVideoPackets.length > 0 || stdin.writableNeedDrain) {
      this._pushBoundedPacket(this.pendingVideoPackets, packetBuf, maxVideoPkts);
      if (!this.stdoutPaused && !stdin.writableNeedDrain) {
        this.drainPendingInput(audioEnabled);
      }
      return true;
    }
    stdin.write(packetBuf);
    return true;
  }

  /**
   * Writes a compressed AAC audio packet to decoder audioStdin or queues it while spawning/backpressured.
   *
   * @param {Uint8Array} packetBuf - Raw compressed AAC packet.
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio is enabled.
   * @returns {boolean} True if written or queued.
   */
  enqueueOrWriteAudioPacket(packetBuf, audioEnabled = AUDIO) {
    if (!audioEnabled) {
      return false;
    }
    const maxAudioPkts = this.session.isBackfillPlayback()
      ? MAX_DOWNLOAD_PENDING_AUDIO_PACKETS
      : MAX_LIVE_PENDING_AUDIO_PACKETS;
    if (!this.proc && this.session.canIngestP2pPacket()) {
      this._pushBoundedPacket(this.pendingAudioPackets, packetBuf, maxAudioPkts);
      return true;
    }
    const audioStream = this.proc && this.proc.audioStdin ? this.proc.audioStdin : null;
    if (!audioStream || !audioStream.writable || typeof audioStream.write !== 'function') {
      return false;
    }
    if (this.pendingAudioPackets.length > 0 || audioStream.writableNeedDrain) {
      this._pushBoundedPacket(this.pendingAudioPackets, packetBuf, maxAudioPkts);
      if (!audioStream.writableNeedDrain) {
        this.drainPendingInput(audioEnabled);
      }
      return true;
    }
    audioStream.write(packetBuf);
    return true;
  }

  /**
   * Drains queued video/audio packets into FFmpeg decoder pipes and closes pipes once markInputEnded was set.
   *
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio pipe draining is enabled.
   * @param {boolean} [fromPipeDrain=false] - Whether invoked from an input pipe drain event.
   */
  drainPendingInput(audioEnabled = AUDIO, fromPipeDrain = false) {
    if (!this.proc) {
      return;
    }
    const stdin = this.proc.stdin;
    if (!this.stdoutPaused || fromPipeDrain) {
      while (
        this.pendingVideoPackets.length > 0 &&
        stdin &&
        stdin.writable &&
        !stdin.writableNeedDrain &&
        typeof stdin.write === 'function'
      ) {
        const nextVideo = this.pendingVideoPackets.shift();
        if (nextVideo) {
          stdin.write(nextVideo);
        }
      }
    }
    const audioStream = this._drainPendingAudioPackets(audioEnabled);
    if (this.inputEnded) {
      this._closeEndedPipes(stdin, audioStream);
    }
  }

  /**
   * Marks decoder input as ended (on backfill download EOF) and drains/closes input pipes.
   *
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio pipe is enabled.
   */
  markInputEnded(audioEnabled = AUDIO) {
    this.inputEnded = true;
    if (this.proc && typeof this.proc.markInputFlushing === 'function') {
      this.proc.markInputFlushing();
    }
    if (
      this.proc &&
      !this.stdoutPaused &&
      this.pendingVideoPackets.length === 0 &&
      this.pendingAudioPackets.length === 0
    ) {
      this.transitionTo(DECODER_STATES.FLUSHING_EOF, 'input pipe ended');
    }
    this.drainPendingInput(audioEnabled);
  }

  /**
   * Resumes decoder stdout when paused for backfill backpressure and drains queued compressed packets.
   *
   * @param {boolean} [audioEnabled=AUDIO] - Whether audio pipe draining is enabled.
   */
  resumeStdout(audioEnabled = AUDIO) {
    if (!this.stdoutPaused && this.state !== DECODER_STATES.PAUSED_BACKPRESSURE) {
      return;
    }
    this.stdoutPaused = false;
    const allInputDrained =
      this.inputEnded && this.pendingVideoPackets.length === 0 && this.pendingAudioPackets.length === 0;
    this.transitionTo(
      allInputDrained ? DECODER_STATES.FLUSHING_EOF : DECODER_STATES.DECODING,
      allInputDrained ? 'input pipe ended' : 'low watermark resumed'
    );
    if (this.proc && this.proc.stdout && typeof this.proc.stdout.resume === 'function') {
      this.proc.stdout.resume();
    }
    this.drainPendingInput(audioEnabled);
  }

  /**
   * Appends a compressed packet to a bounded queue using a drop-oldest policy.
   *
   * @param {Uint8Array[]} queue - Target pending packet queue.
   * @param {Uint8Array} packetBuf - Compressed packet buffer.
   * @param {number} maxPackets - Maximum packets retained before evicting oldest.
   */
  _pushBoundedPacket(queue, packetBuf, maxPackets) {
    while (queue.length >= maxPackets) {
      queue.shift();
      this.session.recordDroppedFrame();
    }
    queue.push(packetBuf);
  }

  /**
   * Drains queued AAC audio packets into decoder audioStdin (or clears them when no writable audio pipe is attached).
   *
   * @param {boolean} audioEnabled - Whether audio pipe draining is enabled.
   * @returns {DecoderWritablePipeLike|null} Active decoder audio writable pipe, if any.
   */
  _drainPendingAudioPackets(audioEnabled) {
    const audioStream = audioEnabled && this.proc && this.proc.audioStdin ? this.proc.audioStdin : null;
    if (!audioStream || !audioStream.writable) {
      this.pendingAudioPackets.length = 0;
      return audioStream;
    }
    while (
      this.pendingAudioPackets.length > 0 &&
      !audioStream.writableNeedDrain &&
      typeof audioStream.write === 'function'
    ) {
      const nextAudio = this.pendingAudioPackets.shift();
      if (nextAudio) {
        audioStream.write(nextAudio);
      }
    }
    return audioStream;
  }

  /**
   * Closes drained FFmpeg decoder input pipes after EOF has been signaled.
   *
   * @param {DecoderWritablePipeLike|null|undefined} stdin - Decoder video stdin pipe.
   * @param {DecoderWritablePipeLike|null|undefined} audioStream - Decoder audio stdin pipe.
   */
  _closeEndedPipes(stdin, audioStream) {
    if (this.pendingAudioPackets.length === 0) {
      try {
        if (audioStream && audioStream.writable && typeof audioStream.end === 'function') {
          audioStream.end();
        }
      } catch (err) {
        // Ignore errors when closing decoder audio pipe after draining.
      }
    }
    if (this.pendingVideoPackets.length === 0) {
      if (!this.stdoutPaused && this.pendingAudioPackets.length === 0) {
        this.transitionTo(DECODER_STATES.FLUSHING_EOF, 'input pipe ended');
      }
      try {
        if (stdin && stdin.writable && typeof stdin.end === 'function') {
          stdin.end();
        }
      } catch (err) {
        // Ignore errors when closing decoder video pipe after draining.
      }
    }
  }
}

module.exports = {
  MAX_LIVE_PENDING_VIDEO_PACKETS,
  MAX_DOWNLOAD_PENDING_VIDEO_PACKETS,
  MAX_LIVE_PENDING_AUDIO_PACKETS,
  MAX_DOWNLOAD_PENDING_AUDIO_PACKETS,
  DecoderLink,
};
