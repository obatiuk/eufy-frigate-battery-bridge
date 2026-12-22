// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Fractional video deadline clock and 64ms PCM audio silence/FIFO deadline clock for persistent encoders.
 */
'use strict';

const {LIVE_FPS, AUDIO, RATE, AUDIO_TICK, AUDIO_CHUNK, SILENCE} = require('../../infra/config');
const {ManagedTimer} = require('../../infra/timers');
const {TRACE_ENABLED, TRACE_EVENTS} = require('../../infra/trace');
const {emitTickerJitterTrace, emitAudioTickOutTrace} = require('../../infra/trace/codecs');
const {pushFrameToEncoder} = require('./frame-pump');
const {clearActiveDrainTimers} = require('./supervisor');

/** @typedef {import("../../domain/camera").Camera} Camera */

const MS_PER_SECOND = 1000;
const US_PER_MS = 1000;
const DEFAULT_TRACE_CAM_ID = 255;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_BYTES_PER_MS = (RATE * PCM_BYTES_PER_SAMPLE) / MS_PER_SECOND;

const videoTickerTimer = new ManagedTimer();
const audioTickerTimer = new ManagedTimer();
let mediaTickersActive = false;

/**
 * Stops the periodic video and PCM audio tickers when shutting down or resetting tests.
 */
function stopMediaTickers() {
  mediaTickersActive = false;
  videoTickerTimer.clear();
  audioTickerTimer.clear();
  clearActiveDrainTimers();
}

/**
 * Writes one 64ms PCM chunk to a camera's encoder audio pipe and emits `AUDIO_TICK_OUT` media-vs-wallclock drift.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} monoMs - Current `performance.now()` timestamp in milliseconds.
 */
function runTracedCameraAudioTick(cam, monoMs) {
  const frames = cam.getFrames();
  if (!frames.hasEncoderProcess()) {
    return;
  }
  const retryState = frames.getEncoderRetryState();
  if (retryState.spawnMonoMs <= 0) {
    retryState.spawnMonoMs = monoMs;
  }
  let usedSilence = true;
  const written = frames.writeAudioTick(() => {
    const chunk = cam.consumeAudioChunk(AUDIO_CHUNK, SILENCE);
    usedSilence = chunk === SILENCE;
    return chunk;
  });
  if (written) {
    retryState.audioBytesWritten += AUDIO_CHUNK;
  }
  const audioMediaMs = Math.round(retryState.audioBytesWritten / PCM_BYTES_PER_MS);
  const wallElapsedMs = Math.max(0, Math.round(monoMs - retryState.spawnMonoMs));
  const driftMs = audioMediaMs - wallElapsedMs;
  const queuedAudioBytes = cam.getAudioQueue().getQueuedBytes();
  emitAudioTickOutTrace(cam, {
    monoMs,
    written,
    usedSilence,
    audioMediaMs,
    wallElapsedMs,
    driftMs,
    queuedAudioBytes,
  });
}

/**
 * Starts the fractional `1000 / LIVE_FPS` video deadline clock and `64ms` PCM audio deadline clock across all
 * configured cameras.
 *
 * @param {Camera[]} cams - Array of Camera instances.
 */
function startMediaTickers(cams) {
  stopMediaTickers();
  mediaTickersActive = true;
  const videoStepMs = MS_PER_SECOND / LIVE_FPS;
  const maxVideoDriftMs = videoStepMs * 2;
  const videoIntervalUs = Math.round(videoStepMs * US_PER_MS);
  const maxAudioDriftMs = AUDIO_TICK * 2;
  const audioIntervalUs = AUDIO_TICK * US_PER_MS;

  if (TRACE_ENABLED) {
    const initMonoMs = performance.now();
    for (let i = 0; i < cams.length; i++) {
      const cam = cams[i];
      const frames = cam.getFrames();
      frames.setTraceCamId(i);
      if (frames.hasEncoderProcess()) {
        const retryState = frames.getEncoderRetryState();
        if (retryState.spawnMonoMs <= 0) {
          retryState.spawnMonoMs = initMonoMs;
        }
      }
    }
  }

  let nextVideoDeadlineAt = Date.now() + videoStepMs;
  const firstVideoWaitMs = Math.max(1, Math.round(nextVideoDeadlineAt - Date.now()));
  let expectedVideoMonoMs = TRACE_ENABLED ? performance.now() + firstVideoWaitMs : 0;

  const stepVideoTicker = () => {
    const now = Date.now();
    if (Math.abs(now - nextVideoDeadlineAt) > maxVideoDriftMs) {
      nextVideoDeadlineAt = now + videoStepMs;
    } else {
      nextVideoDeadlineAt += videoStepMs;
    }
    if (TRACE_ENABLED) {
      const monoMs = performance.now();
      emitTickerJitterTrace(TRACE_EVENTS.TICK_VIDEO, monoMs, {
        camId: DEFAULT_TRACE_CAM_ID,
        corrId: 0,
        expectedMonoMs: expectedVideoMonoMs,
        intervalUs: videoIntervalUs,
        auxCount: cams.length,
      });
    }
    for (let i = 0; i < cams.length; i++) {
      pushFrameToEncoder(cams[i], now);
    }
    if (!mediaTickersActive) {
      return;
    }
    const waitMs = Math.max(1, Math.round(nextVideoDeadlineAt - Date.now()));
    if (TRACE_ENABLED) {
      expectedVideoMonoMs = performance.now() + waitMs;
    }
    videoTickerTimer.after(waitMs, stepVideoTicker);
  };
  videoTickerTimer.after(firstVideoWaitMs, stepVideoTicker);

  if (AUDIO) {
    let nextAudioDeadlineAt = Date.now() + AUDIO_TICK;
    const firstAudioWaitMs = Math.max(1, Math.round(nextAudioDeadlineAt - Date.now()));
    let expectedAudioMonoMs = TRACE_ENABLED ? performance.now() + firstAudioWaitMs : 0;

    const stepAudioTicker = () => {
      const now = Date.now();
      if (Math.abs(now - nextAudioDeadlineAt) > maxAudioDriftMs) {
        nextAudioDeadlineAt = now + AUDIO_TICK;
      } else {
        nextAudioDeadlineAt += AUDIO_TICK;
      }
      if (!TRACE_ENABLED) {
        for (let i = 0; i < cams.length; i++) {
          cams[i].writeEncoderAudioTick(AUDIO_CHUNK, SILENCE);
        }
      } else {
        const monoMs = performance.now();
        emitTickerJitterTrace(TRACE_EVENTS.TICK_AUDIO, monoMs, {
          camId: DEFAULT_TRACE_CAM_ID,
          corrId: 0,
          expectedMonoMs: expectedAudioMonoMs,
          intervalUs: audioIntervalUs,
          auxCount: cams.length,
        });
        for (let i = 0; i < cams.length; i++) {
          runTracedCameraAudioTick(cams[i], monoMs);
        }
      }
      if (!mediaTickersActive) {
        return;
      }
      const waitMs = Math.max(1, Math.round(nextAudioDeadlineAt - Date.now()));
      if (TRACE_ENABLED) {
        expectedAudioMonoMs = performance.now() + waitMs;
      }
      audioTickerTimer.after(waitMs, stepAudioTicker);
    };
    audioTickerTimer.after(firstAudioWaitMs, stepAudioTicker);
  }
}

module.exports = {
  startMediaTickers,
  stopMediaTickers,
};
