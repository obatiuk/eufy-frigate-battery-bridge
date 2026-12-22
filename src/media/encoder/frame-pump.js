// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Zero-allocation encoder frame selection, pacing gates, stdin backpressure guard, and frame pump.
 */
'use strict';

const {W, H, LIVE_FPS, IDLE_FPS, SHORT_KEYFRAME_BURST_MS} = require('../../infra/config');
const {log} = require('../../infra/logger');
const {DEFAULT_LIVE_FRAME_PACE_MS, DEFAULT_ENCODER_WEDGED_TIMEOUT_MS} = require('../../domain/camera/frame-pipeline');
const {renderLiveFrameWithCard} = require('../../overlay/card-renderer');
const {TRACE_ENABLED, TRACE_FLAGS, triggerTraceWindow} = require('../../infra/trace');
const {emitEncFrameSkipTrace, emitEncStdinWriteTrace} = require('../../infra/trace/codecs');

/** @typedef {import("../../domain/camera").Camera} Camera */

const DOWNLOAD_PACE_LEAD_MS = 4;
const FRESH_FRAME_MAX_AGE_MS = 2000;
const LIVE_HEARTBEAT_WRITE_MS = 200;
const DRAIN_BACKPRESSURE_TRACE_GATE_MS = 50;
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
const LUMA_PLANE_BYTES = W * H;
const US_PER_MS = 1000;
const SKIP_REASON_BACKPRESSURE = 1;
const SKIP_REASON_PACE = 3;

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
 * Advances the buffered live burst frame queue by one frame at LIVE_FPS pacing when a live
 * RTSP or P2P stream delivers multi-frame Wi-Fi/TCP bursts.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function advanceLivePlaybackFrame(cam, now) {
  cam.consumeNextLiveFrame(now, DEFAULT_LIVE_FRAME_PACE_MS, true);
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
 * Handles a backpressured encoder stdin pipe on a frame tick: records trace skip/backpressure window and kills
 * wedged encoder processes exceeding `DEFAULT_ENCODER_WEDGED_TIMEOUT_MS`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} now - Current epoch timestamp in milliseconds.
 */
function handleBackpressuredEncoderTick(cam, now) {
  const frames = cam.getFrames();
  const isWedged = frames.isEncoderWedged(now, DEFAULT_ENCODER_WEDGED_TIMEOUT_MS);
  if (TRACE_ENABLED) {
    const monoMs = performance.now();
    const retryState = frames.getEncoderRetryState();
    if (retryState.backpressureSinceMonoMs <= 0) {
      retryState.backpressureSinceMonoMs = monoMs;
    }
    const blockedMs = monoMs - retryState.backpressureSinceMonoMs;
    if (blockedMs >= DRAIN_BACKPRESSURE_TRACE_GATE_MS || isWedged) {
      triggerTraceWindow(monoMs);
      emitEncFrameSkipTrace(cam, {
        reason: SKIP_REASON_BACKPRESSURE,
        flags: TRACE_FLAGS.BACKPRESSURED | TRACE_FLAGS.ANOMALY,
        monoMs,
      });
    }
  }
  if (isWedged) {
    log.error(
      cam,
      'encoder stdin wedged for >10s (initiator=bridge-watchdog, reason=encoder_stdin_backpressure), ' +
        'killing encoder process'
    );
    frames.killWedgedEncoder();
  }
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
    handleBackpressuredEncoderTick(cam, now);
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

  if (!shouldWriteEncoderFrame(cam, now, getWriteOptsForFlags(isLive, stateChanged, inBurst))) {
    if (TRACE_ENABLED && cam.isSessionActive()) {
      emitEncFrameSkipTrace(cam, {
        reason: SKIP_REASON_PACE,
        flags: TRACE_FLAGS.NONE,
      });
    }
    return;
  }

  const card = cam.getCard();
  const needsOverlay = Boolean((isLive || card.hasDynamicOverlay()) && frame);
  if (!TRACE_ENABLED) {
    const outFrame = needsOverlay ? renderLiveFrameWithCard(cam, frame, now) : frame;
    frames.writeVideoFrame(outFrame, frame, now);
  } else {
    const isFirstWrite = frames.getLastSentFrame() === null;
    const overlayStartMonoMs = needsOverlay ? performance.now() : 0;
    const outFrame = needsOverlay ? renderLiveFrameWithCard(cam, frame, now) : frame;
    const writeStartMonoMs = performance.now();
    const overlayRenderUs = needsOverlay
      ? Math.max(0, Math.round((writeStartMonoMs - overlayStartMonoMs) * US_PER_MS))
      : 0;
    frames.writeVideoFrame(outFrame, frame, now);
    const writeEndMonoMs = performance.now();
    emitEncStdinWriteTrace(cam, frames.getEncoderRetryState(), {
      frame,
      outFrame,
      isLive,
      inBurst,
      isFirstWrite,
      now,
      overlayRenderUs,
      writeStartMonoMs,
      writeEndMonoMs,
      lumaBytes: LUMA_PLANE_BYTES,
      freshFrameMaxAgeMs: FRESH_FRAME_MAX_AGE_MS,
    });
  }
}

module.exports = {
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
};
