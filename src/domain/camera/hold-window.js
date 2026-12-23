// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Motion and viewer hold-window timestamps, mid-stream additive half-duration extensions, companion burst coalescing,
 * and end_early clear shortening composed once per StreamSession.
 */
'use strict';

const {MS_PER_SECOND} = require('./session-attempt');
const {getExternalWakeInitiator} = require('./camera-policies');

const DEFAULT_MIN_EXTEND_MS = 5000;
const DEFAULT_MOTION_CLEAR_SETTLE_MS = 5000;
const DEFAULT_MIN_EVENT_VIDEO_MS = 10000;
const API_WAKE_INITIATOR = 'api-wake';
const LOG_ACTIVITY_TRIGGER_PREFIX = 'activity trigger "';
const LOG_INITIATOR_PREFIX = '" (initiator=';
const LOG_ALREADY_LIVE_HOLD_PREFIX = ', already live, holdExtendedTo=';
const LOG_PRIORITY_PREFIX = 's, priority=';
const LOG_LOW_BAT_ECO_PREFIX = ', low-battery eco hold ';
const LOG_API_WAKE_ALREADY_LIVE_PREFIX = '" (initiator=api-wake, already live, holdExtendedTo=';
const LOG_SECS_UNIT = 's';
const LOG_SECS_CLOSE_SUFFIX = 's)';
const LOG_CLOSE_PAREN = ')';

/**
 * @typedef {{
 *   timers: { maxMs: number },
 *   shouldLetEufyDecideEnd: () => boolean,
 *   isActive: () => boolean,
 *   isActiveLive: () => boolean,
 *   hasGotVideo: () => boolean,
 *   getStartedAt: () => number,
 *   getFirstVideoAt: () => number,
 *   getVideoStartRef: () => number,
 *   setReason: (reason: string) => void,
 *   setWakeMeta: (reason: string, initiator: string) => void,
 *   markRuntimeExtended: () => void,
 *   recordApiWakeMotionHold: (targetUntil: number, now: number) => void,
 * }} HoldSessionHost
 */

/**
 * Owns motion and viewer hold timing for one StreamSession.
 */
class HoldWindow {
  /**
   * @param {HoldSessionHost} session - Owning StreamSession host contract.
   */
  constructor(session) {
    this.session = session;
    this.motionUntil = 0;
    this.viewUntil = 0;
    this.viewSince = 0;
    this.lastMotionAt = 0;
    this.motionClearedAt = 0;
  }

  /**
   * Returns the timestamp until which the session wants to stay awake.
   *
   * @returns {number}
   */
  wantUntil() {
    return Math.max(this.motionUntil, this.viewUntil);
  }

  /**
   * Clears viewer hold timestamps.
   */
  clearViewerHold() {
    this.viewUntil = 0;
    this.viewSince = 0;
  }

  /**
   * Computes the target expiration timestamp for a motion or view trigger, guaranteeing at least now + ms and
   * extending an active mid-stream session by half-hold up to maxMs while coalescing companion bursts.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} ms - Requested hold duration in milliseconds.
   * @param {{
   *   minExtendMs?: number,
   *   isMidStream?: boolean,
   *   isCompanionBurst?: boolean,
   * }} [opts={}] - Extension options.
   * @returns {number}
   */
  computeTriggerHoldUntil(now, ms, opts = {}) {
    const minExtendMs = opts.minExtendMs ?? DEFAULT_MIN_EXTEND_MS;
    if (!opts.isMidStream) {
      return now + ms;
    }
    const halfMs = Math.max(minExtendMs, Math.round(ms / 2));
    const maxMs = this.session.timers.maxMs;
    const startedAt = this.session.getStartedAt();
    const maxAllowedUntil = this.session.isActive() && startedAt ? startedAt + maxMs : now + maxMs;
    const extendedFromCurrent = opts.isCompanionBurst ? this.wantUntil() : Math.max(this.wantUntil(), now) + halfMs;
    return Math.min(maxAllowedUntil, Math.max(now + ms, extendedFromCurrent));
  }

  /**
   * Extends the active motion or viewer hold by half of baseHoldMs up to maxMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   baseHoldMs: number,
   *   minExtendMs?: number,
   *   capAtFullHold?: boolean,
   *   hasActiveTriggers?: boolean,
   *   markRuntimeExtended?: boolean,
   * }} opts - Active hold extension parameters.
   * @returns {Readonly<{ extended: boolean, extendMs: number, holdSecs: number }>}
   */
  extendActiveHold(now, opts) {
    const baseHoldMs = opts.baseHoldMs;
    const minExtendMs = opts.minExtendMs ?? DEFAULT_MIN_EXTEND_MS;
    const capAtFullHold = opts.capAtFullHold ?? true;
    const prevUntil = this.wantUntil();
    const stepMs = Math.max(minExtendMs, Math.round(baseHoldMs / 2));
    const maxAllowedUntil = this.session.getStartedAt() + this.session.timers.maxMs;
    const uncappedNext = Math.min(maxAllowedUntil, Math.max(prevUntil, now) + stepMs);
    const nextUntil = capAtFullHold ? Math.min(now + baseHoldMs, uncappedNext) : uncappedNext;
    const extendMotionHold =
      now < this.motionUntil ||
      Boolean(opts.hasActiveTriggers) ||
      (this.motionUntil > 0 && this.motionUntil >= this.viewUntil);
    if (extendMotionHold) {
      this.motionUntil = Math.max(this.motionUntil, nextUntil);
    } else {
      this.viewUntil = Math.max(this.viewUntil, nextUntil);
    }
    const extendMs = Math.max(0, this.wantUntil() - Math.max(prevUntil, now));
    const extended = extendMs > 0;
    if (extended && opts.markRuntimeExtended !== false) {
      this.session.markRuntimeExtended();
    }
    return Object.freeze({
      extended,
      extendMs,
      holdSecs: Math.round((this.wantUntil() - now) / MS_PER_SECOND),
    });
  }

  /**
   * Records motionClearedAt and shortens motionUntil when end_early (letEufyDecideEnd) is enabled.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [settleMs=DEFAULT_MOTION_CLEAR_SETTLE_MS] - Post-clear settle duration in ms.
   * @param {number} [minVideoMs=DEFAULT_MIN_EVENT_VIDEO_MS] - Minimum event video duration in ms.
   * @returns {number|null} Shortened remaining seconds if applied, or null.
   */
  shortenHoldOnMotionClear(now, settleMs = DEFAULT_MOTION_CLEAR_SETTLE_MS, minVideoMs = DEFAULT_MIN_EVENT_VIDEO_MS) {
    this.motionClearedAt = now;
    if (
      this.session.shouldLetEufyDecideEnd() &&
      this.session.isActive() &&
      now < this.motionUntil &&
      this.session.hasGotVideo()
    ) {
      const minEnd = Math.max(now + settleMs, (this.session.getFirstVideoAt() || now) + minVideoMs);
      if (this.motionUntil > minEnd) {
        this.motionUntil = minEnd;
        return Math.round((minEnd - now) / MS_PER_SECOND);
      }
    }
    return null;
  }

  /**
   * Applies a motion/event wake or mid-stream hold extension on this hold window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   ms: number,
   *   initiator: string,
   *   evPriority: number,
   *   prevPriority: number,
   *   midStreamGraceMs: number,
   *   minExtendMs: number,
   *   debounceMs: number,
   *   companionBurstMs: number,
   *   lowBattery: boolean,
   *   effectivePriorityFn: () => number,
   * }} ctx - Resolved motion trigger parameters and camera state callbacks.
   * @returns {{
   *   nextEventPriority: number,
   *   sustainedLive: boolean,
   *   shouldLog: boolean,
   *   isDebug: boolean,
   *   message: string,
   * }}
   */
  applyMotionHold(now, ctx) {
    if (now >= this.wantUntil()) {
      this.session.setWakeMeta(ctx.reason, ctx.initiator);
    }
    const nextEventPriority = this._resolveMotionTriggerMeta(now, ctx);
    const prevMotionAt = this.lastMotionAt || 0;
    const isCompanionBurst = prevMotionAt > 0 && now - prevMotionAt < ctx.companionBurstMs;
    const videoStartRef = this.session.getVideoStartRef();
    const sustainedLive =
      this.session.isActiveLive() &&
      this.session.hasGotVideo() &&
      videoStartRef > 0 &&
      now - videoStartRef >= ctx.minExtendMs;
    const isMidStream = sustainedLive && now - this.session.getStartedAt() > ctx.midStreamGraceMs;
    const targetUntil = this.computeTriggerHoldUntil(now, ctx.ms, {
      minExtendMs: ctx.minExtendMs,
      isMidStream,
      isCompanionBurst,
    });
    this.extendMotionUntil(targetUntil);
    this.lastMotionAt = now;
    if (ctx.initiator === API_WAKE_INITIATOR) {
      this.session.recordApiWakeMotionHold(targetUntil, now);
    }
    if (sustainedLive) {
      this.session.markRuntimeExtended();
    }
    if (!this.session.isActive()) {
      return {nextEventPriority, sustainedLive, shouldLog: false, isDebug: false, message: ''};
    }
    const holdSecs = Math.round((this.wantUntil() - now) / MS_PER_SECOND);
    const ecoNote = ctx.lowBattery ? LOG_LOW_BAT_ECO_PREFIX + Math.round(ctx.ms / MS_PER_SECOND) + LOG_SECS_UNIT : '';
    const isDebug = now - prevMotionAt < ctx.debounceMs && ctx.evPriority <= ctx.prevPriority;
    const message =
      LOG_ACTIVITY_TRIGGER_PREFIX +
      ctx.reason +
      LOG_INITIATOR_PREFIX +
      ctx.initiator +
      LOG_ALREADY_LIVE_HOLD_PREFIX +
      holdSecs +
      LOG_PRIORITY_PREFIX +
      ctx.effectivePriorityFn() +
      ecoNote +
      LOG_CLOSE_PAREN;
    return {nextEventPriority, sustainedLive, shouldLog: true, isDebug, message};
  }

  /**
   * Applies a viewer or external API wake hold extension on this hold window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   ms: number,
   *   initiator: string,
   *   midStreamGraceMs: number,
   *   minExtendMs: number,
   *   debounceMs: number,
   *   lastApiLogAt: number,
   * }} ctx - Resolved viewer trigger parameters.
   * @returns {{
   *   newViewerWindow: boolean,
   *   isMidStreamView: boolean,
   *   nextApiLogAt: number,
   *   shouldLog: boolean,
   *   isDebug: boolean,
   *   message: string,
   * }}
   */
  applyViewHold(now, ctx) {
    if (now >= this.wantUntil()) {
      this.session.setWakeMeta(ctx.reason, ctx.initiator);
    }
    const newViewerWindow = now >= this.viewUntil;
    if (newViewerWindow) {
      this.viewSince = now;
    }
    const isMidStreamView =
      this.session.isActiveLive() &&
      now - this.session.getStartedAt() > ctx.midStreamGraceMs &&
      (ctx.initiator === getExternalWakeInitiator() || ctx.initiator === API_WAKE_INITIATOR);
    const targetUntil = this.computeTriggerHoldUntil(now, ctx.ms, {
      minExtendMs: ctx.minExtendMs,
      isMidStream: isMidStreamView,
    });
    this.extendViewUntil(targetUntil);
    if (isMidStreamView) {
      this.session.markRuntimeExtended();
    }
    if (!this.session.isActiveLive() || ctx.initiator !== API_WAKE_INITIATOR) {
      return {
        newViewerWindow,
        isMidStreamView,
        nextApiLogAt: ctx.lastApiLogAt,
        shouldLog: false,
        isDebug: false,
        message: '',
      };
    }
    const holdSecs = Math.round((this.wantUntil() - now) / MS_PER_SECOND);
    const isDebug = now - ctx.lastApiLogAt < ctx.debounceMs;
    const message =
      LOG_ACTIVITY_TRIGGER_PREFIX + ctx.reason + LOG_API_WAKE_ALREADY_LIVE_PREFIX + holdSecs + LOG_SECS_CLOSE_SUFFIX;
    return {newViewerWindow, isMidStreamView, nextApiLogAt: now, shouldLog: true, isDebug, message};
  }

  /**
   * Returns the motion/event hold expiry timestamp in milliseconds.
   *
   * @returns {number}
   */
  getMotionUntil() {
    return this.motionUntil;
  }

  /**
   * Sets the motion/event hold expiry timestamp in milliseconds.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setMotionUntil(ts) {
    this.motionUntil = ts;
  }

  /**
   * Extends motionUntil to at least until.
   *
   * @param {number} until - Target expiry timestamp in milliseconds.
   */
  extendMotionUntil(until) {
    this.motionUntil = Math.max(this.motionUntil, until);
  }

  /**
   * Returns the live viewer hold expiry timestamp in milliseconds.
   *
   * @returns {number}
   */
  getViewUntil() {
    return this.viewUntil;
  }

  /**
   * Sets the live viewer hold expiry timestamp in milliseconds.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setViewUntil(ts) {
    this.viewUntil = ts;
  }

  /**
   * Extends viewUntil to at least until.
   *
   * @param {number} until - Target expiry timestamp in milliseconds.
   */
  extendViewUntil(until) {
    this.viewUntil = Math.max(this.viewUntil, until);
  }

  /**
   * Returns the epoch timestamp when the current viewer session started.
   *
   * @returns {number}
   */
  getViewSince() {
    return this.viewSince;
  }

  /**
   * Sets the epoch timestamp when the current viewer session started.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setViewSince(ts) {
    this.viewSince = ts;
  }

  /**
   * Returns the latest motion trigger timestamp in milliseconds.
   *
   * @returns {number}
   */
  getLastMotionAt() {
    return this.lastMotionAt;
  }

  /**
   * Records the latest motion trigger timestamp in milliseconds.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  recordMotionTrigger(ts) {
    this.lastMotionAt = ts;
  }

  /**
   * Returns the epoch timestamp when Eufy reported motion cleared in the current session.
   *
   * @returns {number}
   */
  getMotionClearedAt() {
    return this.motionClearedAt;
  }

  /**
   * Records (or resets when 0) the epoch timestamp when Eufy reported motion cleared.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  recordMotionCleared(ts) {
    this.motionClearedAt = ts;
  }

  /**
   * Updates wake metadata and resolves the resulting event priority for an incoming motion trigger.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   reason: string,
   *   initiator: string,
   *   evPriority: number,
   *   prevPriority: number,
   * }} ctx - Motion trigger metadata.
   * @returns {number}
   */
  _resolveMotionTriggerMeta(now, ctx) {
    if (now >= this.motionUntil && !this.session.isActive()) {
      this.session.setWakeMeta(ctx.reason, ctx.initiator);
      return ctx.evPriority;
    }
    if (ctx.evPriority >= ctx.prevPriority) {
      this.session.setReason(ctx.reason);
      return ctx.evPriority;
    }
    return ctx.prevPriority;
  }
}

module.exports = {
  HoldWindow,
};
