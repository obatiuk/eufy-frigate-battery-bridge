// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Decoded backfill frame buffering, high/low decoder backpressure watermarks, per-frame source FPS run queueing,
 * Bresenham VFR decimation, and cumulative wallclock deadline pacing composed once per BackfillState.
 */
'use strict';

const {LIVE_FPS} = require('../../infra/config');

const MS_PER_SECOND = 1000;
const DOWNLOAD_FRAME_HIGH_WATERMARK = 30;
const DOWNLOAD_FRAME_LOW_WATERMARK = 10;
const DEFAULT_BACKFILL_PACE_LEAD_MS = 4;
const MIN_SOURCE_VIDEO_FPS = 1;
const MAX_SOURCE_VIDEO_FPS = 120;
const MAX_BACKFILL_DRIFT_STEPS = 2;
const FIRST_PLAYED_FRAME_INDEX = 1;

/**
 * @typedef {{
 *   hasContinuation: () => boolean,
 *   clearContinuation: () => void,
 * }} BackfillPlaybackHost
 */

/**
 * Owns decoded YUV420p frame buffering, backpressure watermarks, VFR decimation, and paced playback deadlines
 * for one camera's BackfillState.
 */
class BackfillPlayback {
  /**
   * @param {BackfillPlaybackHost|null} [host=null] - Optional owning BackfillState continuation host.
   */
  constructor(host = null) {
    /** @type {BackfillPlaybackHost|null} */
    this.host = host;
    /** @type {Uint8Array[]} */
    this.frames = [];
    this.playbackStartedAt = 0;
    this.playbackAnchorAt = 0;
    this.playbackAnchorFrame = 0;
    this.lastFrameTargetAt = 0;
    this.sourceFps = 0;
    this.latestPacketSourceFps = 0;
    this.headDecodeCount = 0;
    /** @type {Array<{ sourceFps: number, count: number }>} */
    this.decodeFpsRuns = [];
    this.playbackFps = LIVE_FPS;
    this.latestBufferedFps = 0;
    this.headFrameFpsCount = 0;
    /** @type {Array<{ fps: number, count: number }>} */
    this.frameFpsRuns = [];
    this.fpsDecimatorAccum = 0;
    this.expectedOutputFrames = 0;
    this.videoPackets = 0;
    this.decodedFrames = 0;
    this.playedFrames = 0;
  }

  /**
   * Returns true when decoded backfill frames are buffered waiting for paced output.
   *
   * @returns {boolean}
   */
  hasBufferedFrames() {
    return this.frames.length > 0;
  }

  /**
   * Returns true when the buffered backfill frame queue is at or below DOWNLOAD_FRAME_LOW_WATERMARK.
   *
   * @returns {boolean}
   */
  isBelowLowWatermark() {
    return this.frames.length <= DOWNLOAD_FRAME_LOW_WATERMARK;
  }

  /**
   * Returns true when at least one backfill video frame has been decoded in the active download.
   *
   * @returns {boolean}
   */
  hasDecodedAnyFrame() {
    return this.decodedFrames > 0;
  }

  /**
   * Returns true once backfill playback has advanced past Frame 0 (or is in a multi-clip continuation).
   *
   * @param {number} [threshold=1] - Played frame count threshold for Frame 0.
   * @returns {boolean}
   */
  hasPlayedPastFirstFrame(threshold = 1) {
    return this.playedFrames > threshold || Boolean(this.host && this.host.hasContinuation());
  }

  /**
   * Returns the array of decoded YUV420p frames buffered for paced backfill playback.
   *
   * @returns {Uint8Array[]}
   */
  getBufferedFrames() {
    return this.frames;
  }

  /**
   * Returns the effective backfill output frame rate (`<= LIVE_FPS`, honoring lower source rates like 10 fps IR).
   *
   * @returns {number}
   */
  getPlaybackFps() {
    return this.playbackFps > 0 ? this.playbackFps : LIVE_FPS;
  }

  /**
   * Returns the minimum inter-frame gate interval in milliseconds for the active clip's playback FPS.
   *
   * @returns {number}
   */
  getFramePaceMs() {
    return Math.max(1, Math.floor(MS_PER_SECOND / this.getPlaybackFps()) - DEFAULT_BACKFILL_PACE_LEAD_MS);
  }

  /**
   * Returns the epoch timestamp when Frame 0 of the active backfill clip began playback (`0` before Frame 0).
   *
   * @returns {number}
   */
  getPlaybackStartedAt() {
    return this.playbackStartedAt;
  }

  /**
   * Returns the compressed P2P video packet count recorded in the active backfill download.
   *
   * @returns {number}
   */
  getVideoPackets() {
    return this.videoPackets;
  }

  /**
   * Returns the decoded backfill frame count in the active backfill download.
   *
   * @returns {number}
   */
  getDecodedFrames() {
    return this.decodedFrames;
  }

  /**
   * Returns the played backfill frame count in the active backfill download.
   *
   * @returns {number}
   */
  getPlayedFrames() {
    return this.playedFrames;
  }

  /**
   * Scales compressed packet counts to expected output frames when decimating > LIVE_FPS clips.
   *
   * @returns {number}
   */
  estimateOutputFramesFromPackets() {
    return this.expectedOutputFrames > 0 ? Math.ceil(this.expectedOutputFrames) : this.videoPackets;
  }

  /**
   * Resets per-session frame queue and FPS/pacing anchor fields when any stream session ends.
   */
  resetBufferAndPacing() {
    this.playbackAnchorAt = 0;
    this.playbackAnchorFrame = 0;
    this.lastFrameTargetAt = 0;
    this.sourceFps = 0;
    this.latestPacketSourceFps = 0;
    this.headDecodeCount = 0;
    this.decodeFpsRuns = [];
    this.playbackFps = LIVE_FPS;
    this.latestBufferedFps = 0;
    this.headFrameFpsCount = 0;
    this.frameFpsRuns = [];
    this.fpsDecimatorAccum = 0;
    this.expectedOutputFrames = 0;
    this.frames = [];
  }

  /**
   * Resets all frame queues, FPS pacing runs, and packet/frame counters when starting a new clip download.
   */
  resetForDownload() {
    this.playbackStartedAt = 0;
    this.resetBufferAndPacing();
    this.videoPackets = 0;
    this.decodedFrames = 0;
    this.playedFrames = 0;
  }

  /**
   * Buffers a decoded backfill frame after Frame 0 and reports whether to pause decoder stdout.
   *
   * @param {boolean} hasCurrentFrame - True once Frame 0 has already been committed.
   * @param {Uint8Array} frameCopy - Independent Buffer copy of the decoded frame.
   * @param {number} maxBufferFrames - Maximum frames retained in RAM.
   * @returns {{ buffered: boolean, dropped: boolean, shouldPauseDecoder: boolean }}
   */
  bufferFrame(hasCurrentFrame, frameCopy, maxBufferFrames) {
    if (!hasCurrentFrame) {
      return {buffered: false, dropped: false, shouldPauseDecoder: false};
    }
    this.decodedFrames++;
    let dropped = false;
    if (this.frames.length < maxBufferFrames) {
      this.frames.push(frameCopy);
      const frameFps = this.sourceFps > 0 ? Math.min(LIVE_FPS, this.sourceFps) : this.playbackFps;
      if (this.frames.length === 1) {
        this.frameFpsRuns.length = 0;
        this.latestBufferedFps = frameFps;
        this.headFrameFpsCount = 1;
        this._activateHeadFrameFps(frameFps);
      } else if (frameFps === this.latestBufferedFps) {
        if (this.frameFpsRuns.length === 0) {
          this.headFrameFpsCount++;
        } else {
          this.frameFpsRuns[this.frameFpsRuns.length - 1].count++;
        }
      } else {
        this.latestBufferedFps = frameFps;
        this.frameFpsRuns.push({fps: frameFps, count: 1});
      }
    } else {
      dropped = true;
    }
    return {
      buffered: true,
      dropped,
      shouldPauseDecoder: this.frames.length >= DOWNLOAD_FRAME_HIGH_WATERMARK,
    };
  }

  /**
   * Shifts and returns the next buffered backfill frame, incrementing playedFrames and re-anchoring playback clock
   * if a transfer pause caused now to drift more than 2 frame intervals past the ideal deadline or if the next queued
   * frame transitions to a different playback FPS.
   *
   * @param {number} [now=0] - Current epoch timestamp in milliseconds when advancing on a wallclock tick.
   * @returns {Uint8Array|null}
   */
  consumeBufferedFrame(now = 0) {
    const nextBuf = this.frames.shift() || null;
    if (!nextBuf) {
      this.headFrameFpsCount = 0;
      this.frameFpsRuns.length = 0;
      return null;
    }
    if (now > 0) {
      const fps = this.getPlaybackFps();
      const stepMs = MS_PER_SECOND / fps;
      const idealAt =
        this.playbackAnchorAt > 0 && this.playedFrames >= this.playbackAnchorFrame
          ? this.playbackAnchorAt +
            Math.round(((this.playedFrames - this.playbackAnchorFrame + 1) * MS_PER_SECOND) / fps)
          : 0;
      if (idealAt <= 0 || now - idealAt > Math.ceil(stepMs * MAX_BACKFILL_DRIFT_STEPS)) {
        this.playbackAnchorAt = now;
        this.playbackAnchorFrame = this.playedFrames + 1;
        this.lastFrameTargetAt = now;
      } else {
        this.lastFrameTargetAt = idealAt;
      }
    }
    this.playedFrames++;
    if (this.headFrameFpsCount > 0) {
      this.headFrameFpsCount--;
    }
    if (this.headFrameFpsCount === 0 && this.frameFpsRuns.length > 0) {
      const nextRun = /** @type {{ fps: number, count: number }} */ (this.frameFpsRuns.shift());
      this.headFrameFpsCount = nextRun.count;
      this._activateHeadFrameFps(nextRun.fps);
    }
    return nextBuf;
  }

  /**
   * Purely computes the ideal wallclock timestamp for emitting the next buffered backfill frame (`0` when empty).
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  resolveNextFrameAt(now) {
    if (this.frames.length === 0) {
      return 0;
    }
    const fps = this.getPlaybackFps();
    const stepMs = MS_PER_SECOND / fps;
    if (this.playbackAnchorAt <= 0 || this.playedFrames < this.playbackAnchorFrame) {
      return now;
    }
    const idealAt =
      this.playbackAnchorAt + Math.round(((this.playedFrames - this.playbackAnchorFrame + 1) * MS_PER_SECOND) / fps);
    return now - idealAt > Math.ceil(stepMs * MAX_BACKFILL_DRIFT_STEPS) ? now : idealAt;
  }

  /**
   * Decides via Bresenham VFR decimation whether to retain a decoded backfill frame (`true` always on Frame 0 and
   * whenever `sourceFps <= LIVE_FPS`, decimating `20/25/30 fps` clips down to `LIVE_FPS` in real time).
   *
   * @param {boolean} hasCurrentFrame - True once Frame 0 has already been committed.
   * @returns {boolean}
   */
  acceptDecodedFrame(hasCurrentFrame) {
    if (this.headDecodeCount === 0 && this.decodeFpsRuns.length > 0) {
      const nextRun = /** @type {{ sourceFps: number, count: number }} */ (this.decodeFpsRuns.shift());
      this.sourceFps = nextRun.sourceFps;
      this.headDecodeCount = nextRun.count;
      this.fpsDecimatorAccum = 0;
    }
    if (this.headDecodeCount > 0) {
      this.headDecodeCount--;
    }
    if (!hasCurrentFrame || this.sourceFps <= LIVE_FPS) {
      return true;
    }
    this.fpsDecimatorAccum += LIVE_FPS;
    if (this.fpsDecimatorAccum < this.sourceFps) {
      return false;
    }
    this.fpsDecimatorAccum -= this.sourceFps;
    return true;
  }

  /**
   * Records the epoch timestamp when Frame 0 of the active backfill clip began playback.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  markPlaybackStarted(now) {
    this.playbackStartedAt = now;
    this.playbackAnchorAt = now;
    this.playbackAnchorFrame = FIRST_PLAYED_FRAME_INDEX;
    this.lastFrameTargetAt = now;
    this.fpsDecimatorAccum = 0;
  }

  /**
   * Clears any continuation latch and increments decodedFrames and playedFrames when Frame 0 of a clip commits.
   */
  recordFirstActiveFrame() {
    if (this.host) {
      this.host.clearContinuation();
    }
    this.decodedFrames++;
    this.playedFrames++;
    if (this.sourceFps > 0) {
      this.playbackFps = Math.min(LIVE_FPS, this.sourceFps);
    }
  }

  /**
   * Increments the compressed P2P video packet count during backfill download and queues valid source metadata FPS
   * runs so mid-clip FPS transitions never overwrite the playback rate of earlier buffered frames.
   *
   * @param {number} [sourceFps=0] - Source video frame rate reported by eufy-security-ws packet metadata.
   */
  recordVideoPacket(sourceFps = 0) {
    this.videoPackets++;
    const roundedFps = Math.round(Number(sourceFps) || 0);
    const validFps =
      roundedFps >= MIN_SOURCE_VIDEO_FPS && roundedFps <= MAX_SOURCE_VIDEO_FPS
        ? roundedFps
        : this.latestPacketSourceFps;
    const effectiveSrcFps = validFps > 0 ? validFps : LIVE_FPS;
    this.expectedOutputFrames += effectiveSrcFps > LIVE_FPS ? LIVE_FPS / effectiveSrcFps : 1;
    if (validFps <= 0) {
      return;
    }
    if (this.latestPacketSourceFps === 0 || (this.headDecodeCount === 0 && this.decodeFpsRuns.length === 0)) {
      if (this.sourceFps !== validFps) {
        this.sourceFps = validFps;
        this.fpsDecimatorAccum = 0;
      }
      this.latestPacketSourceFps = validFps;
      this.headDecodeCount = 1;
      if (this.playedFrames === 0 && this.frames.length === 0) {
        this.playbackFps = Math.min(LIVE_FPS, validFps);
      }
      return;
    }
    if (validFps === this.latestPacketSourceFps) {
      if (this.decodeFpsRuns.length === 0) {
        this.headDecodeCount++;
      } else {
        this.decodeFpsRuns[this.decodeFpsRuns.length - 1].count++;
      }
      return;
    }
    this.latestPacketSourceFps = validFps;
    this.decodeFpsRuns.push({sourceFps: validFps, count: 1});
  }

  /**
   * Computes total remaining backfill frames across buffered frames, queued decoder packets, and packet counters.
   *
   * @param {number} pendingVideoPacketsCount - Queued compressed video packets awaiting decode.
   * @returns {number}
   */
  computeRemainingFrames(pendingVideoPacketsCount) {
    const expectedFrames = Math.max(this.decodedFrames, this.estimateOutputFramesFromPackets());
    const remainingFromPackets = Math.max(0, expectedFrames - this.playedFrames);
    return Math.max(this.frames.length + pendingVideoPacketsCount + 1, remainingFromPackets);
  }

  /**
   * Switches active playback FPS and re-anchors wallclock deadlines when the head of `this.frames` changes rate.
   *
   * @param {number} nextFps - Effective playback FPS of the new head frame.
   */
  _activateHeadFrameFps(nextFps) {
    if (nextFps <= 0 || nextFps === this.playbackFps) {
      return;
    }
    this.playbackFps = nextFps;
    if (this.playbackAnchorAt > 0 && this.playedFrames > 0) {
      this.playbackAnchorAt = this.lastFrameTargetAt || this.playbackAnchorAt;
      this.playbackAnchorFrame = this.playedFrames;
    }
  }
}

module.exports = {
  DOWNLOAD_FRAME_HIGH_WATERMARK,
  DOWNLOAD_FRAME_LOW_WATERMARK,
  BackfillPlayback,
};
