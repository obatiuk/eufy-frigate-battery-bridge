// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Frigate object-detection activity and poll-pacing tracker of one camera: filters out bridge-created synthetic API
 * events, tracks active or recently-ended real objects, and gates hold-extension and early-sleep Frigate polls.
 */
'use strict';

const MS_PER_SECOND = 1000;
const DEFAULT_HOLD_EXTEND_WINDOW_MS = 12000;
const DEFAULT_HOLD_SAFETY_MARGIN_MS = 5000;
const DEFAULT_FRIGATE_POLL_COOLDOWN_MS = 4000;
const DEFAULT_RECENT_FRIGATE_OBJECT_MS = 15000;
const DEFAULT_EARLY_SLEEP_POLL_MS = 5000;
const DEFAULT_EARLY_SLEEP_SETTLE_MS = 5000;

const NO_FRIGATE_POLL = Object.freeze({shouldPoll: false, needsTimeoutExtendCheck: false});
const NOT_EARLY_SLEEP_DUE = Object.freeze({due: false, clearedByEufy: false});

/**
 * Returns true when a Frigate event payload carries synthetic bridge or API markers.
 *
 * @param {Record<string, unknown>|null|undefined} ev - Candidate Frigate event object.
 * @param {string} lastCreatedId - Latest Frigate event ID created by the bridge.
 * @returns {boolean}
 */
function hasSyntheticBridgeMarkers(ev, lastCreatedId) {
  if (!ev) {
    return true;
  }
  if (lastCreatedId && ev.id === lastCreatedId) {
    return true;
  }
  const evData =
    ev.data !== null && typeof ev.data === 'object' ? /** @type {Record<string, unknown>} */ (ev.data) : null;
  return ev.sub_label === 'eufy' || ev.source_type === 'api' || (evData !== null && evData.type === 'api');
}

/**
 * Owns per-camera Frigate object-detection confirmation timestamps and poll cooldowns.
 */
class FrigateActivityTracker {
  constructor() {
    this.lastEarlySleepCheckAt = 0;
    this.lastExtendCheckAt = 0;
    this.extendCheckInFlight = false;
    this.frigateSawObject = false;
    this.lastFrigateObjectAt = 0;
    this.lastInProgressObjectAt = 0;
  }

  /**
   * Returns true once Frigate has confirmed a real object during the active session.
   *
   * @returns {boolean}
   */
  hasSawObject() {
    return Boolean(this.frigateSawObject);
  }

  /**
   * Returns true when Frigate reported real object activity within windowMs.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [windowMs=DEFAULT_RECENT_FRIGATE_OBJECT_MS] - Activity recency window in ms.
   * @returns {boolean}
   */
  hasRecentObjectActivity(now = Date.now(), windowMs = DEFAULT_RECENT_FRIGATE_OBJECT_MS) {
    return Boolean(this.lastFrigateObjectAt > 0 && now - this.lastFrigateObjectAt <= windowMs);
  }

  /**
   * Returns true when Frigate reported an in-progress non-synthetic object detection within windowMs.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [windowMs=DEFAULT_RECENT_FRIGATE_OBJECT_MS] - Freshness window for in-progress poll state in ms.
   * @returns {boolean}
   */
  hasInProgressObject(now = Date.now(), windowMs = DEFAULT_RECENT_FRIGATE_OBJECT_MS) {
    return this.lastInProgressObjectAt > 0 ? now - this.lastInProgressObjectAt <= windowMs : false;
  }

  /**
   * Returns true if ev is a real non-synthetic Frigate object detection rather than a bridge-injected event.
   *
   * @param {Record<string, unknown>|null|undefined} ev - Frigate event object from /api/events.
   * @param {{ lastCreatedId?: string, person?: string }} [filing={}] - Bridge event filing identifiers.
   * @returns {boolean}
   */
  isNonSyntheticEvent(ev, filing = {}) {
    if (hasSyntheticBridgeMarkers(ev, filing.lastCreatedId || '')) {
      return false;
    }
    const evData =
      ev && ev.data !== null && typeof ev.data === 'object' ? /** @type {Record<string, unknown>} */ (ev.data) : null;
    if (evData !== null && evData.type === 'object') {
      return true;
    }
    return Boolean(ev && (!filing.person || ev.sub_label !== filing.person));
  }

  /**
   * Returns true while an asynchronous Frigate object-detection poll is in flight.
   *
   * @returns {boolean}
   */
  isExtendCheckInFlight() {
    return Boolean(this.extendCheckInFlight);
  }

  /**
   * Resets per-session object detection and hold-extension poll state on session begin or end.
   */
  resetForSession() {
    this.frigateSawObject = false;
    this.lastFrigateObjectAt = 0;
    this.lastInProgressObjectAt = 0;
    this.lastExtendCheckAt = 0;
    this.extendCheckInFlight = false;
  }

  /**
   * Records that Frigate detected an active or recently-ended real object at now.
   *
   * @param {number} [now=Date.now()] - Object timestamp in milliseconds.
   */
  confirmObjectDetected(now = Date.now()) {
    this.frigateSawObject = true;
    this.lastFrigateObjectAt = Math.max(this.lastFrigateObjectAt || 0, now);
  }

  /**
   * Updates whether Frigate currently has an in-progress non-synthetic object detection at now.
   *
   * @param {boolean} hasInProgress - True when a non-synthetic Frigate event currently has no end_time.
   * @param {number} [now=Date.now()] - Poll evaluation timestamp in milliseconds.
   */
  recordInProgressObjectState(hasInProgress, now = Date.now()) {
    this.lastInProgressObjectAt = hasInProgress ? now : 0;
  }

  /**
   * Pure evaluation of a Frigate /api/events list for in-progress or recently-ended real object detections.
   *
   * @param {ReadonlyArray<Record<string, unknown>>} events - Frigate events array from /api/events.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {{
   *   startedAt?: number,
   *   lastCreatedId?: string,
   *   person?: string,
   *   recentTailMs?: number,
   * }} [ctx={}] - Session start, filing context, and occlusion tail window.
   * @returns {Readonly<{ active: boolean, hasInProgressObject: boolean, latestEventMs: number }>}
   */
  evaluateEventsActivity(events, now = Date.now(), ctx = {}) {
    if (!Array.isArray(events)) {
      return Object.freeze({active: false, hasInProgressObject: false, latestEventMs: now});
    }
    const recentTailMs = ctx.recentTailMs ?? DEFAULT_RECENT_FRIGATE_OBJECT_MS;
    const minEndMs = Math.max(ctx.startedAt || 0, now - recentTailMs);
    let sawActiveOrRecent = false;
    let sawInProgress = false;
    let latestEventMs = 0;

    for (const ev of events) {
      if (!this.isNonSyntheticEvent(ev, ctx)) {
        continue;
      }
      const endSec = ev.end_time;
      if (endSec === null || endSec === undefined) {
        sawActiveOrRecent = true;
        sawInProgress = true;
        latestEventMs = Math.max(latestEventMs, now);
        continue;
      }
      const endMs = Number(endSec) * MS_PER_SECOND;
      if (!Number.isNaN(endMs) && endMs >= minEndMs) {
        sawActiveOrRecent = true;
        latestEventMs = Math.max(latestEventMs, Math.min(now, Math.round(endMs)));
      }
    }
    return Object.freeze({
      active: sawActiveOrRecent,
      hasInProgressObject: sawInProgress,
      latestEventMs: latestEventMs || now,
    });
  }

  /**
   * Updates whether an asynchronous Frigate object-detection poll is in flight.
   *
   * @param {boolean} inFlight - In-flight flag.
   */
  setExtendCheckInFlight(inFlight) {
    this.extendCheckInFlight = Boolean(inFlight);
  }

  /**
   * Returns the epoch timestamp of the last Frigate hold-extension poll.
   *
   * @returns {number}
   */
  getLastExtendCheckAt() {
    return this.lastExtendCheckAt;
  }

  /**
   * Sets the epoch timestamp of the last Frigate hold-extension poll.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setLastExtendCheckAt(ts) {
    this.lastExtendCheckAt = ts;
  }

  /**
   * Records that a Frigate hold-extension or backfill-confirmation poll was dispatched at now.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  markExtendChecked(now = Date.now()) {
    this.lastExtendCheckAt = now;
  }

  /**
   * Pure evaluation of whether an active live session is due for a Frigate object-detection poll.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   canEvaluate: boolean,
   *   startedAt: number,
   *   maxMs: number,
   *   holdUntil: number,
   *   eventActive: boolean,
   *   hasPendingDispatch: boolean,
   *   eventUntil: number,
   *   needsBackfillObjectCheck: boolean,
   *   checkWindowMs?: number,
   *   safetyMarginMs?: number,
   *   pollCooldownMs?: number,
   * }} ctx - Session hold, event window, and poll cooldown parameters.
   * @returns {Readonly<{ shouldPoll: boolean, needsTimeoutExtendCheck: boolean }>}
   */
  evaluateHoldOrBackfillPoll(now, ctx) {
    if (!ctx.canEvaluate || this.extendCheckInFlight) {
      return NO_FRIGATE_POLL;
    }
    const checkWindowMs = ctx.checkWindowMs ?? DEFAULT_HOLD_EXTEND_WINDOW_MS;
    const safetyMarginMs = ctx.safetyMarginMs ?? DEFAULT_HOLD_SAFETY_MARGIN_MS;
    const pollCooldownMs = ctx.pollCooldownMs ?? DEFAULT_FRIGATE_POLL_COOLDOWN_MS;
    const nearMaxLimit = now - ctx.startedAt >= ctx.maxMs - safetyMarginMs;
    const nearHoldExpiry = ctx.holdUntil - now <= checkWindowMs;
    const nearEventExpiry = Boolean(
      ctx.eventActive &&
      !ctx.hasPendingDispatch &&
      ctx.eventUntil > ctx.startedAt &&
      ctx.eventUntil - now <= checkWindowMs
    );
    const needsTimeoutExtendCheck = (nearHoldExpiry || nearEventExpiry) && !nearMaxLimit;
    if (!needsTimeoutExtendCheck && !ctx.needsBackfillObjectCheck) {
      return NO_FRIGATE_POLL;
    }
    const isFinalExpiryCheck = Boolean(
      needsTimeoutExtendCheck && now >= ctx.holdUntil && (this.lastExtendCheckAt || 0) < ctx.holdUntil
    );
    if (!isFinalExpiryCheck && now - (this.lastExtendCheckAt || 0) < pollCooldownMs) {
      return NO_FRIGATE_POLL;
    }
    return Object.freeze({shouldPoll: true, needsTimeoutExtendCheck});
  }

  /**
   * Records that an early-sleep Frigate idle poll was dispatched at now.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  markEarlySleepChecked(now = Date.now()) {
    this.lastEarlySleepCheckAt = now;
  }

  /**
   * Pure evaluation of whether a motion-only active session is due for an early-sleep Frigate idle check.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   canCheck: boolean,
   *   earlySleepMs: number,
   *   gotVideo: boolean,
   *   firstVideoAt: number,
   *   lastMotionAt: number,
   *   motionClearedAt: number,
   *   pollIntervalMs?: number,
   *   settleMs?: number,
   * }} ctx - Motion-only session timestamps and early-sleep thresholds.
   * @returns {Readonly<{ due: boolean, clearedByEufy: boolean }>}
   */
  evaluateEarlySleepDue(now, ctx) {
    const pollIntervalMs = ctx.pollIntervalMs ?? DEFAULT_EARLY_SLEEP_POLL_MS;
    const settleMs = ctx.settleMs ?? DEFAULT_EARLY_SLEEP_SETTLE_MS;
    if (!ctx.canCheck || ctx.earlySleepMs <= 0 || !ctx.gotVideo || now - ctx.firstVideoAt < ctx.earlySleepMs) {
      return NOT_EARLY_SLEEP_DUE;
    }
    if (now - this.lastEarlySleepCheckAt < pollIntervalMs) {
      return NOT_EARLY_SLEEP_DUE;
    }
    const clearedByEufy = ctx.motionClearedAt > ctx.lastMotionAt && now - ctx.motionClearedAt >= settleMs;
    const elapsedQuiet = now - ctx.lastMotionAt >= ctx.earlySleepMs;
    if (!clearedByEufy && !elapsedQuiet) {
      return NOT_EARLY_SLEEP_DUE;
    }
    return Object.freeze({due: true, clearedByEufy});
  }
}

module.exports = {
  NO_FRIGATE_POLL,
  DEFAULT_HOLD_EXTEND_WINDOW_MS,
  DEFAULT_HOLD_SAFETY_MARGIN_MS,
  DEFAULT_FRIGATE_POLL_COOLDOWN_MS,
  DEFAULT_RECENT_FRIGATE_OBJECT_MS,
  DEFAULT_EARLY_SLEEP_POLL_MS,
  DEFAULT_EARLY_SLEEP_SETTLE_MS,
  FrigateActivityTracker,
};
