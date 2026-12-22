// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * The streaming session state machine of one camera plus the cooldown that follows a finished live session.
 */
'use strict';

const {SESSION_STATES, canTransitionSession} = require('./states');

/**
 * Returns true when state is an inactive/sleeping session state (idle or cooldown).
 *
 * @param {string} state - Session state to inspect.
 * @returns {boolean}
 */
function isInactiveState(state) {
  return state === SESSION_STATES.IDLE || state === SESSION_STATES.COOLDOWN;
}

/**
 * Returns true when state represents a live wake transition target (RTSP or P2P).
 *
 * @param {string} state - Session state to inspect.
 * @returns {boolean}
 */
function isLiveWakeState(state) {
  return state === SESSION_STATES.WAKING_RTSP || state === SESSION_STATES.WAKING_P2P;
}

/**
 * Returns true when state represents active backfill clip playback (streaming or draining tail).
 *
 * @param {string} state - Session state to inspect.
 * @returns {boolean}
 */
function isBackfillPlaybackState(state) {
  return state === SESSION_STATES.PLAYING_BACKFILL || state === SESSION_STATES.DRAINING_BACKFILL_TAIL;
}

/**
 * @typedef {{
 *   onTransition?: (prev: string, next: string, reason: string) => void,
 *   onRefused?: (prev: string, next: string, reason: string) => void,
 *   createdAt?: number,
 * }} SessionLifecycleOptions
 */

/**
 * Owns the session state, the previous state and its change time, and the time the camera last went to sleep,
 * which drives the cooldown that blocks immediate viewer re-wakes.
 */
class SessionLifecycle {
  /**
   * @param {number} cooldownMs - How long the camera stays in cooldown after a live session ends.
   * @param {SessionLifecycleOptions} [callbacks={}] - Optional lifecycle callbacks and start timestamp.
   * @param {number} [createdAt=Date.now()] - Epoch ms the lifecycle starts at.
   */
  constructor(cooldownMs, callbacks = {}, createdAt = Date.now()) {
    const opts = callbacks || {};
    this.cooldownMs = cooldownMs;
    this.onTransition = typeof opts.onTransition === 'function' ? opts.onTransition : () => {};
    this.onRefused = typeof opts.onRefused === 'function' ? opts.onRefused : () => {};
    /** @type {string} */
    this.state = SESSION_STATES.IDLE;
    /** @type {string} */
    this.prevState = SESSION_STATES.IDLE;
    /** Epoch ms of the last real state change. */
    this.changedAt = typeof opts.createdAt === 'number' ? opts.createdAt : createdAt;
    /** Epoch ms the camera last finished a live session (0 when it never slept). */
    this.sleptAt = 0;
    /** Since-startup count of live wakes from idle or cooldown. */
    this.wakesLive = 0;
    /** Since-startup count of backfill wakes from idle or cooldown. */
    this.wakesBackfill = 0;
    /** Accumulated completed live streaming duration in ms. */
    this.liveMs = 0;
    /** Accumulated completed backfill playback duration in ms (including tail drain). */
    this.backfillMs = 0;
    /** Since-startup count of mid-session RTSP re-wakes. */
    this.rewakes = 0;
  }

  /**
   * Moves to next when the state machine permits it, recording the previous state and change time.
   *
   * @param {string} next - Target SESSION_STATES value.
   * @param {number} now - Epoch timestamp in milliseconds.
   * @param {string} [reason=''] - Human-readable transition reason.
   * @returns {string} The resulting state.
   */
  transitionTo(next, now, reason = '') {
    const prev = this.state;
    if (prev && !canTransitionSession(prev, next)) {
      this.onRefused(prev, next, reason);
      return this.state;
    }
    this.state = next;
    if (next === SESSION_STATES.COOLDOWN && !this.sleptAt) {
      this.sleptAt = now;
    }
    if (prev && prev !== next) {
      this._recordTransitionMetrics(prev, next, now);
      this.prevState = prev;
      this.changedAt = now;
      this.onTransition(prev, next, reason);
    }
    return this.state;
  }

  /**
   * Returns the stored session state without mutating an elapsed cooldown.
   *
   * @returns {string}
   */
  getState() {
    return this.state;
  }

  /**
   * Returns the epoch timestamp (ms) of the last real state change.
   *
   * @returns {number}
   */
  getChangedAt() {
    return this.changedAt;
  }

  /**
   * Returns the epoch timestamp (ms) when the camera last finished a live session (0 when never).
   *
   * @returns {number}
   */
  getSleptAt() {
    return this.sleptAt;
  }

  /**
   * Records that the camera finished a live session at now.
   *
   * @param {number} now - Epoch timestamp in milliseconds.
   */
  markSlept(now) {
    this.sleptAt = now;
  }

  /**
   * Returns the state, advancing an elapsed cooldown to idle.
   *
   * @param {number} now - Epoch timestamp in milliseconds.
   * @returns {string}
   */
  refresh(now) {
    if (this.state === SESSION_STATES.COOLDOWN && now - this.sleptAt >= this.cooldownMs) {
      this.transitionTo(SESSION_STATES.IDLE, now, 'cooldown elapsed');
    }
    return this.state;
  }

  /**
   * Returns the effective state at now without mutating anything (an elapsed cooldown reads as idle).
   *
   * @param {number} now - Epoch timestamp in milliseconds.
   * @returns {string}
   */
  peekEffective(now) {
    return this.state === SESSION_STATES.COOLDOWN && now - this.sleptAt >= this.cooldownMs
      ? SESSION_STATES.IDLE
      : this.state;
  }

  /**
   * Populates the session state-machine slice on a DebugHudBuilder.
   *
   * @param {import('./debug-hud').DebugHudBuilder} hud - Target HUD builder.
   */
  applyHud(hud) {
    hud.setLifecycleStates(this.state, this.prevState, this.changedAt);
  }

  /**
   * Returns the since-startup count of live wakes from idle or cooldown.
   *
   * @returns {number}
   */
  getWakesLive() {
    return this.wakesLive;
  }

  /**
   * Returns the since-startup count of backfill wakes from idle or cooldown.
   *
   * @returns {number}
   */
  getWakesBackfill() {
    return this.wakesBackfill;
  }

  /**
   * Returns total live streaming duration in ms, including the active in-progress window.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getLiveMs(now = Date.now()) {
    return this.state === SESSION_STATES.STREAMING_LIVE ? this.liveMs + Math.max(0, now - this.changedAt) : this.liveMs;
  }

  /**
   * Returns total backfill playback duration in ms (including tail drain and active in-progress window).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getBackfillMs(now = Date.now()) {
    return isBackfillPlaybackState(this.state) ? this.backfillMs + Math.max(0, now - this.changedAt) : this.backfillMs;
  }

  /**
   * Returns the since-startup count of mid-session RTSP re-wakes.
   *
   * @returns {number}
   */
  getRewakes() {
    return this.rewakes;
  }

  /**
   * Updates since-startup numeric wake, re-wake, and duration counters on an accepted state transition.
   *
   * @param {string} prev - Previous session state.
   * @param {string} next - Target session state.
   * @param {number} now - Epoch timestamp in milliseconds.
   */
  _recordTransitionMetrics(prev, next, now) {
    const elapsedMs = Math.max(0, now - this.changedAt);
    if (prev === SESSION_STATES.STREAMING_LIVE) {
      this.liveMs += elapsedMs;
    } else if (isBackfillPlaybackState(prev)) {
      this.backfillMs += elapsedMs;
    }
    if (isInactiveState(prev) && isLiveWakeState(next)) {
      this.wakesLive += 1;
    } else if (isInactiveState(prev) && next === SESSION_STATES.HANDSHAKING_BACKFILL) {
      this.wakesBackfill += 1;
    } else if (prev === SESSION_STATES.STREAMING_LIVE && next === SESSION_STATES.WAKING_RTSP) {
      this.rewakes += 1;
    }
  }
}

module.exports = {SessionLifecycle};
