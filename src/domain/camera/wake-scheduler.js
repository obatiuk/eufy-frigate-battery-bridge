// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Wake requests of one camera: the immutable WakeRequest value object, the paced /api/wake timer, and the live wake
 * deferred until active backfill playback finishes.
 */
'use strict';

const {DEFAULT_EVENT_PRIORITY} = require('../../config');

const DEFAULT_DEFERRED_INITIATOR = 'api-wake';

/**
 * Wake trigger kinds distinguishing motion/detection events from human viewer/API requests.
 *
 * @readonly
 * @enum {string}
 */
const WAKE_KINDS = Object.freeze({
  MOTION: 'motion',
  VIEW: 'view',
});

/**
 * Fluent builder producing immutable wake/hold request value objects for Camera.applyWakeRequest().
 */
class WakeRequest {
  /**
   * @param {'motion'|'view'} kind - Wake trigger kind.
   * @param {string} reason - Human-readable trigger description.
   * @param {number} durationMs - Requested hold duration in milliseconds.
   */
  constructor(kind, reason, durationMs) {
    /** @type {'motion'|'view'} */
    this._kind = kind === WAKE_KINDS.MOTION ? WAKE_KINDS.MOTION : WAKE_KINDS.VIEW;
    this._reason = String(reason || '');
    this._durationMs = Number(durationMs) || 0;
    this._initiator = 'bridge';
    this._priority = DEFAULT_EVENT_PRIORITY;
    this._createEvent = false;
    this._delayMs = 0;
  }

  /**
   * Creates a motion/event wake request builder.
   *
   * @param {string} reason - Motion or detection event description.
   * @param {number} durationMs - Hold duration in milliseconds.
   * @returns {WakeRequest}
   */
  static motion(reason, durationMs) {
    return new WakeRequest(WAKE_KINDS.MOTION, reason, durationMs);
  }

  /**
   * Creates a viewer or external API wake request builder.
   *
   * @param {string} reason - Viewer or API wake description.
   * @param {number} durationMs - Hold duration in milliseconds.
   * @returns {WakeRequest}
   */
  static view(reason, durationMs) {
    return new WakeRequest(WAKE_KINDS.VIEW, reason, durationMs);
  }

  /**
   * Creates a motion or viewer wake request builder from a runtime trigger specification,
   * selecting `WAKE_KINDS.MOTION` (and optional event `priority`) when `createEvent` is truthy
   * and `WAKE_KINDS.VIEW` otherwise.
   *
   * @param {{
   *   reason?: string,
   *   durationMs?: number,
   *   initiator?: string,
   *   priority?: number,
   *   createEvent?: boolean,
   * }} [spec={}] - Runtime wake trigger specification.
   * @returns {WakeRequest}
   */
  static fromTrigger(spec = {}) {
    const shouldCreateEvent = Boolean(spec.createEvent);
    const builder = shouldCreateEvent
      ? WakeRequest.motion(spec.reason || '', spec.durationMs || 0)
      : WakeRequest.view(spec.reason || '', spec.durationMs || 0);
    if (shouldCreateEvent && spec.priority !== undefined) {
      builder.withPriority(spec.priority);
    }
    if (spec.initiator !== undefined) {
      builder.withInitiator(spec.initiator);
    }
    return builder.withCreateEvent(shouldCreateEvent);
  }

  /**
   * Sets the structured initiator tag on this wake request.
   *
   * @param {string} initiator - Initiator tag (e.g. 'eufy-event', 'viewer', 'api-wake').
   * @returns {this}
   */
  withInitiator(initiator) {
    this._initiator = String(initiator || 'bridge');
    return this;
  }

  /**
   * Sets the event priority boost score on this wake request.
   *
   * @param {number} priority - Priority score.
   * @returns {this}
   */
  withPriority(priority) {
    this._priority = Number(priority) || 0;
    return this;
  }

  /**
   * Sets whether this wake request should also file a synthetic Frigate event.
   *
   * @param {boolean} createEvent - Whether to create a Frigate event.
   * @returns {this}
   */
  withCreateEvent(createEvent) {
    this._createEvent = Boolean(createEvent);
    return this;
  }

  /**
   * Sets an optional scheduling delay in milliseconds for API wake pacing.
   *
   * @param {number} delayMs - Delay in milliseconds.
   * @returns {this}
   */
  withDelay(delayMs) {
    this._delayMs = Math.max(0, Number(delayMs) || 0);
    return this;
  }

  /**
   * Builds and returns a deeply frozen immutable wake request object.
   *
   * @returns {Readonly<{
   *   kind: 'motion'|'view',
   *   reason: string,
   *   durationMs: number,
   *   initiator: string,
   *   priority: number,
   *   createEvent: boolean,
   *   delayMs: number,
   * }>}
   */
  build() {
    return Object.freeze({
      kind: this._kind,
      reason: this._reason,
      durationMs: this._durationMs,
      initiator: this._initiator,
      priority: this._priority,
      createEvent: this._createEvent,
      delayMs: this._delayMs,
    });
  }
}

/**
 * Owns the paced /api/wake timer (its pending options and schedule time) and the single deferred live wake.
 */
class WakeScheduler {
  constructor() {
    /** @type {ReturnType<typeof setTimeout>|null} Paced /api/wake timer. */
    this.apiTimer = null;
    /** @type {{durationMs: number, reason: string, createEvent: boolean}|null} Options of the pending paced wake. */
    this.apiPendingOpts = null;
    /** Epoch ms at which the paced wake timer fires (0 when none is scheduled). */
    this.apiScheduledAt = 0;
    /** @type {ReturnType<WakeRequest['build']>|null} Live wake queued behind active backfill playback. */
    this.deferred = null;
  }

  /**
   * Returns true if a paced /api/wake timer is currently scheduled.
   *
   * @returns {boolean}
   */
  hasPendingApiTimer() {
    return Boolean(this.apiTimer);
  }

  /**
   * Returns the hold duration (in ms) of the pending paced wake, or 0 when none is pending.
   *
   * @returns {number}
   */
  getScheduledApiDurationMs() {
    return this.apiPendingOpts ? this.apiPendingOpts.durationMs : 0;
  }

  /**
   * Cancels the paced wake timer and forgets its options and schedule time.
   */
  clearApiTimer() {
    if (this.apiTimer) {
      clearTimeout(this.apiTimer);
      this.apiTimer = null;
    }
    this.apiPendingOpts = null;
    this.apiScheduledAt = 0;
  }

  /**
   * Schedules a paced /api/wake timer, replacing any pending one.
   *
   * @param {{
   *   durationMs: number,
   *   reason: string,
   *   createEvent: boolean,
   *   delayMs: number,
   *   now: number,
   * }} spec - Paced wake specification (durationMs: requested wake duration in ms; reason: wake reason string;
   *   createEvent: whether to file a synthetic Frigate event; delayMs: pacing delay in ms; now: current epoch ms).
   * @param {(pending: {durationMs: number, reason: string, createEvent: boolean}) => void} onFire - Timer callback.
   */
  scheduleApi(spec, onFire) {
    const {durationMs, reason, createEvent, delayMs, now} = spec;
    this.clearApiTimer();
    this.apiPendingOpts = {durationMs, reason, createEvent};
    this.apiScheduledAt = now + delayMs;
    this.apiTimer = setTimeout(() => {
      const pending = this.apiPendingOpts || {durationMs, reason, createEvent};
      this.clearApiTimer();
      onFire(pending);
    }, delayMs);
    if (this.apiTimer && typeof this.apiTimer.unref === 'function') {
      this.apiTimer.unref();
    }
  }

  /**
   * Merges a duplicate /api/wake request into the pending options (longest duration, sticky createEvent, latest
   * reason) and returns the remaining delay until the timer fires.
   *
   * @param {{durationMs: number, reason: string, createEvent: boolean}} spec - Duplicate wake request options
   *   (durationMs: requested wake hold duration in ms; reason: wake reason string; createEvent: whether to file a
   *   synthetic Frigate event).
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @returns {number} Remaining scheduled delay in milliseconds (never negative).
   */
  coalesceApi(spec, now) {
    const {durationMs, reason, createEvent} = spec;
    const prevDuration = this.getScheduledApiDurationMs();
    const prevCreateEvent = Boolean(this.apiPendingOpts && this.apiPendingOpts.createEvent);
    this.apiPendingOpts = {
      durationMs: Math.max(prevDuration, durationMs),
      reason,
      createEvent: Boolean(prevCreateEvent || createEvent),
    };
    return Math.max(0, (this.apiScheduledAt || now) - now);
  }

  /**
   * Returns true while a live wake is deferred behind backfill playback.
   *
   * @returns {boolean}
   */
  hasDeferred() {
    return Boolean(this.deferred);
  }

  /**
   * Drops the deferred live wake.
   */
  clearDeferred() {
    this.deferred = null;
  }

  /**
   * Queues a live wake, merging it into an already deferred one: longest duration, highest priority, sticky
   * createEvent, and the previous reason or initiator when the new request has none.
   *
   * @param {ReturnType<WakeRequest['build']>} req - Frozen WakeRequest value object.
   * @returns {number} Merged wake duration in milliseconds (0 when req is not an object).
   */
  defer(req) {
    if (!req || typeof req !== 'object') {
      return 0;
    }
    const prev = this.deferred;
    const mergedCreateEvent = Boolean((prev && prev.createEvent) || req.createEvent);
    const mergedDurationMs = Math.max(prev ? prev.durationMs : 0, req.durationMs);
    const mergedPriority = Math.max(prev ? prev.priority : 0, req.priority);
    const mergedReason = req.reason || (prev ? prev.reason : '');
    const mergedInitiator = req.initiator || (prev ? prev.initiator : DEFAULT_DEFERRED_INITIATOR);
    this.deferred = WakeRequest.fromTrigger({
      reason: mergedReason,
      durationMs: mergedDurationMs,
      initiator: mergedInitiator,
      priority: mergedPriority,
      createEvent: mergedCreateEvent,
    }).build();
    return mergedDurationMs;
  }

  /**
   * Removes and returns the deferred live wake.
   *
   * @returns {ReturnType<WakeRequest['build']>|null}
   */
  takeDeferred() {
    const deferred = this.deferred;
    this.deferred = null;
    return deferred;
  }

  /**
   * Merges the deferred wake priority into an incoming hardware event priority and drops the deferred wake.
   *
   * @param {number} evPriority - Incoming Eufy trigger priority boost.
   * @returns {number} The higher of the two priorities (evPriority when nothing is deferred).
   */
  absorbPriority(evPriority) {
    if (!this.deferred) {
      return evPriority;
    }
    const merged = Math.max(evPriority, this.deferred.priority);
    this.deferred = null;
    return merged;
  }
}

/**
 * Normalizes endSession options across `{hadVideo, preemptedByViewer, closedMode}` and AT-* positional args.
 *
 * @param {*} optsOrHadVideo - Options object or legacy hadVideo boolean.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @param {string} fallbackMode - Default stream mode when closedMode is omitted.
 * @returns {{ hadVideo: boolean|undefined, preemptedByViewer: boolean, closedMode: string }}
 */
function normalizeEndSessionOpts(optsOrHadVideo, rawArgs, fallbackMode) {
  if (optsOrHadVideo !== null && typeof optsOrHadVideo === 'object') {
    return {
      hadVideo: optsOrHadVideo.hadVideo,
      preemptedByViewer: Boolean(optsOrHadVideo.preemptedByViewer),
      closedMode: optsOrHadVideo.closedMode || fallbackMode,
    };
  }
  return {
    hadVideo: optsOrHadVideo,
    preemptedByViewer: Boolean(rawArgs[2]),
    closedMode: rawArgs[3] || fallbackMode,
  };
}

/**
 * Normalizes terminateSession options across `{preemptedByViewer, initiator}` and AT-* positional args.
 *
 * @param {*} optsOrPreempted - Options object or legacy preemptedByViewer boolean.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ preemptedByViewer: boolean, initiator: string }}
 */
function normalizeTerminateOpts(optsOrPreempted, rawArgs) {
  if (typeof optsOrPreempted === 'boolean') {
    return {preemptedByViewer: optsOrPreempted, initiator: String(rawArgs[3] || 'bridge')};
  }
  const safe = optsOrPreempted || {};
  return {preemptedByViewer: Boolean(safe.preemptedByViewer), initiator: safe.initiator || 'bridge'};
}

/**
 * Normalizes applyMotionTrigger options across monomorphic spec objects and AT-* positional args.
 *
 * @param {*} specOrReason - Motion trigger spec object or legacy reason string.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{
 *   reason: string,
 *   ms: number,
 *   initiator?: string,
 *   evPriority?: number,
 *   midStreamGraceMs?: number,
 *   minExtendMs?: number,
 *   debounceMs?: number,
 * }}
 */
function normalizeMotionTriggerSpec(specOrReason, rawArgs) {
  if (typeof specOrReason === 'string') {
    return {
      reason: specOrReason,
      ms: Number(rawArgs[2]) || 0,
      initiator: rawArgs[3],
      evPriority: rawArgs[4],
      midStreamGraceMs: rawArgs[5],
      minExtendMs: rawArgs[6],
      debounceMs: rawArgs[7],
    };
  }
  return specOrReason || {reason: '', ms: 0};
}

/**
 * Normalizes recordMotionCleared options across `{settleMs, minVideoMs, eventName}` and AT-* positional args.
 *
 * @param {*} optsOrSettleMs - Options object or legacy settleMs number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ settleMs?: number, minVideoMs?: number, eventName?: string }}
 */
function normalizeMotionClearedOpts(optsOrSettleMs, rawArgs) {
  if (typeof optsOrSettleMs === 'number') {
    return {settleMs: optsOrSettleMs, minVideoMs: rawArgs[2], eventName: rawArgs[3]};
  }
  return optsOrSettleMs || {};
}

/**
 * Normalizes queueEventBackfill options across monomorphic spec objects and AT-* positional args.
 *
 * @param {*} specOrEventName - Event backfill spec or legacy eventName string.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{
 *   eventName: string,
 *   personName: string,
 *   reason: string,
 *   evPriority: number,
 *   recordingActive: boolean,
 * }}
 */
function normalizeQueueEventSpec(specOrEventName, rawArgs) {
  if (typeof specOrEventName === 'string') {
    return {
      eventName: specOrEventName,
      personName: String(rawArgs[2] || ''),
      reason: String(rawArgs[3] || ''),
      evPriority: Number(rawArgs[4]) || 0,
      recordingActive: rawArgs[5] === undefined ? true : Boolean(rawArgs[5]),
    };
  }
  const safe = specOrEventName || {};
  return {
    eventName: String(safe.eventName || ''),
    personName: String(safe.personName || ''),
    reason: String(safe.reason || ''),
    evPriority: Number(safe.evPriority) || 0,
    recordingActive: safe.recordingActive === undefined ? true : Boolean(safe.recordingActive),
  };
}

/**
 * Normalizes canQueryBackfillNow options across `{minEventAgeMs, queryCooldownMs, delayMs}` and AT-* positional args.
 *
 * @param {*} optsOrMinAge - Options object or legacy minEventAgeMs number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ minEventAgeMs: number, queryCooldownMs: number, delayMs: number }}
 */
function normalizeCanQueryOpts(optsOrMinAge, rawArgs) {
  if (typeof optsOrMinAge === 'number') {
    return {
      minEventAgeMs: optsOrMinAge,
      queryCooldownMs: Number(rawArgs[3]),
      delayMs: Number(rawArgs[4]),
    };
  }
  return optsOrMinAge;
}

/**
 * Normalizes isDownloadComplete options across `{idleCompleteMs, postPlaybackHoldMs, minPlaybackMs}` and AT-* args.
 *
 * @param {*} optsOrIdleMs - Options object or legacy idleCompleteMs number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ idleCompleteMs?: number, postPlaybackHoldMs?: number, minPlaybackMs?: number }}
 */
function normalizeDownloadCompleteOpts(optsOrIdleMs, rawArgs) {
  if (typeof optsOrIdleMs === 'number') {
    return {idleCompleteMs: optsOrIdleMs, postPlaybackHoldMs: rawArgs[2], minPlaybackMs: rawArgs[3]};
  }
  return optsOrIdleMs || {};
}

/**
 * Normalizes recordDecodedFrame options across `{now, lastSeenHm, cancelBackfillMs}` and AT-* positional args.
 *
 * @param {*} nowOrOpts - Options object or epoch timestamp in milliseconds.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @param {number} defaultCancelMs - Default backfill cancellation cutoff in milliseconds.
 * @returns {{ now: number, lastSeenHm: string, cancelBackfillMs: number }}
 */
function normalizeRecordFrameOpts(nowOrOpts, rawArgs, defaultCancelMs) {
  if (nowOrOpts !== null && typeof nowOrOpts === 'object') {
    return {
      now: nowOrOpts.now ?? Date.now(),
      lastSeenHm: String(nowOrOpts.lastSeenHm || ''),
      cancelBackfillMs: nowOrOpts.cancelBackfillMs ?? defaultCancelMs,
    };
  }
  return {
    now: typeof nowOrOpts === 'number' ? nowOrOpts : Date.now(),
    lastSeenHm: String(rawArgs[3] || ''),
    cancelBackfillMs: typeof rawArgs[4] === 'number' ? rawArgs[4] : defaultCancelMs,
  };
}

/**
 * Normalizes shouldWriteEncoderFrame options across `(now, opts)` and legacy AT-18 8-arg positional calls.
 *
 * @param {*} nowOrIsLive - Epoch timestamp `now` or legacy `isLive` boolean.
 * @param {*} optsOrStateChanged - Options object or legacy `stateChanged` boolean.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ now: number, opts: Record<string, *> }}
 */
function normalizeShouldWriteOpts(nowOrIsLive, optsOrStateChanged, rawArgs) {
  if (typeof nowOrIsLive === 'boolean') {
    return {
      now: Number(rawArgs[3]),
      opts: {
        isLive: nowOrIsLive,
        stateChanged: Boolean(optsOrStateChanged),
        inBurst: Boolean(rawArgs[2]),
        liveFps: Number(rawArgs[4]),
        idleFps: Number(rawArgs[5]),
        downloadPaceLeadMs: rawArgs[6],
        liveHeartbeatWriteMs: rawArgs[7],
      },
    };
  }
  return {now: Number(nowOrIsLive), opts: optsOrStateChanged || {}};
}

/**
 * Normalizes applyViewTrigger options across `{reason, ms, ...}` and legacy positional args.
 *
 * @param {*} specOrReason - Viewer trigger spec or legacy `reason` string.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{
 *   reason: string,
 *   ms: number,
 *   initiator?: string,
 *   allCams?: *,
 *   midStreamGraceMs?: number,
 *   minExtendMs?: number,
 *   debounceMs?: number,
 * }}
 */
function normalizeViewTriggerSpec(specOrReason, rawArgs) {
  if (typeof specOrReason === 'string') {
    return {
      reason: specOrReason,
      ms: Number(rawArgs[2]) || 0,
      initiator: rawArgs[3],
      allCams: rawArgs[4],
      midStreamGraceMs: rawArgs[5],
      minExtendMs: rawArgs[6],
      debounceMs: rawArgs[7],
    };
  }
  return specOrReason || {reason: '', ms: 0};
}

/**
 * Normalizes evaluateRtspHealth options across options objects and AT-* positional args.
 *
 * @param {*} optsOrQuietSince - Options object or legacy `quietSince` timestamp.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {Record<string, *>}
 */
function normalizeRtspHealthOpts(optsOrQuietSince, rawArgs) {
  if (typeof optsOrQuietSince === 'number') {
    return {
      quietSince: optsOrQuietSince,
      handshakeMinMs: rawArgs[2],
      decStallMs: rawArgs[3],
      retryMs: rawArgs[4],
      maxRetries: rawArgs[5],
      timeoutMs: rawArgs[6],
      midStallMs: rawArgs[7],
    };
  }
  return optsOrQuietSince || {};
}

/**
 * Normalizes evaluateP2pHealth options across options objects and AT-* positional args.
 *
 * @param {*} optsOrQuietSince - Options object or legacy `quietSince` timestamp.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {Record<string, *>}
 */
function normalizeP2pHealthOpts(optsOrQuietSince, rawArgs) {
  if (typeof optsOrQuietSince === 'number') {
    return {
      quietSince: optsOrQuietSince,
      initialRetryMs: rawArgs[2],
      subsequentRetryMs: rawArgs[3],
      maxRetries: rawArgs[4],
    };
  }
  return optsOrQuietSince || {};
}

/**
 * Normalizes snapshot readiness options across `{requiredDelayMs, freshFrameMs, recentFallbackMs}` and positional args.
 *
 * @param {*} optsOrDelayMs - Options object or legacy `requiredDelayMs` number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ requiredDelayMs: number, freshFrameMs: number, recentFallbackMs: number }}
 */
function normalizeSnapshotReadyOpts(optsOrDelayMs, rawArgs) {
  if (typeof optsOrDelayMs === 'number') {
    return {
      requiredDelayMs: optsOrDelayMs,
      freshFrameMs: Number(rawArgs[2]),
      recentFallbackMs: Number(rawArgs[3]),
    };
  }
  return optsOrDelayMs;
}

/**
 * Normalizes station backfill blocking options across `{delayMs, urgentTest}` and positional args.
 *
 * @param {*} optsOrDelayMs - Options object or legacy `delayMs` number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ delayMs: number, urgentTest: boolean }}
 */
function normalizeBlockingBackfillOpts(optsOrDelayMs, rawArgs) {
  if (typeof optsOrDelayMs === 'number') {
    return {delayMs: optsOrDelayMs, urgentTest: Boolean(rawArgs[3])};
  }
  return {delayMs: optsOrDelayMs.delayMs, urgentTest: Boolean(optsOrDelayMs.urgentTest)};
}

/**
 * Normalizes canStartBackfillDownloadNow options across `{delayMs, retryCooldownMs}` and positional args.
 *
 * @param {*} optsOrDelayMs - Options object or legacy `delayMs` number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ delayMs: number, retryCooldownMs: number|undefined }}
 */
function normalizeCanStartDownloadOpts(optsOrDelayMs, rawArgs) {
  if (typeof optsOrDelayMs === 'number') {
    return {delayMs: optsOrDelayMs, retryCooldownMs: rawArgs[3]};
  }
  return {delayMs: optsOrDelayMs.delayMs, retryCooldownMs: optsOrDelayMs.retryCooldownMs};
}

/**
 * Normalizes shouldPollFrigateForHoldOrBackfill options across `{checkWindowMs, ...}` and AT-12 positional args.
 *
 * @param {*} optsOrWindowMs - Options object or legacy `checkWindowMs` number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ checkWindowMs?: number, safetyMarginMs?: number, pollCooldownMs?: number }}
 */
function normalizePollFrigateOpts(optsOrWindowMs, rawArgs) {
  if (typeof optsOrWindowMs === 'number') {
    return {checkWindowMs: optsOrWindowMs, safetyMarginMs: rawArgs[2], pollCooldownMs: rawArgs[3]};
  }
  return optsOrWindowMs || {};
}

/**
 * Normalizes bufferLiveFrame options across `{lastSeenHm, maxBurstFrames}` and positional args.
 *
 * @param {*} optsOrLastSeen - Options object or legacy `lastSeenHm` string.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ lastSeenHm?: string, maxBurstFrames?: number }}
 */
function normalizeLiveFrameOpts(optsOrLastSeen, rawArgs) {
  if (typeof optsOrLastSeen === 'string') {
    return {lastSeenHm: optsOrLastSeen, maxBurstFrames: rawArgs[3]};
  }
  return optsOrLastSeen || {};
}

/**
 * Normalizes isDuplicateTriggerEvent options across `{personName, now}` and positional args.
 *
 * @param {*} optsOrPerson - Options object or legacy `personName` string.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @returns {{ personName: string, now: number }}
 */
function normalizeDuplicateTriggerOpts(optsOrPerson, rawArgs) {
  const isStr = typeof optsOrPerson === 'string';
  const personName = isStr ? optsOrPerson : String((optsOrPerson && optsOrPerson.personName) || '');
  const now = (isStr ? rawArgs[3] : optsOrPerson && optsOrPerson.now) ?? Date.now();
  return {personName, now};
}

/**
 * Normalizes canPreempt options across `{stallPreemptMs, preemptEnabled}` and AT-* positional args.
 *
 * @param {*} optsOrStallMs - Options object or legacy `stallPreemptMs` number.
 * @param {IArguments|ArrayLike<*>} rawArgs - Raw call arguments.
 * @param {boolean} defaultPreempt - Default `PREEMPT_EVENT_STREAMS` flag.
 * @returns {{ stallPreemptMs: number, preemptEnabled: boolean }}
 */
function normalizePreemptOpts(optsOrStallMs, rawArgs, defaultPreempt) {
  const isNum = typeof optsOrStallMs === 'number';
  const stallPreemptMs = isNum ? optsOrStallMs : optsOrStallMs.stallPreemptMs;
  const preemptEnabled = Boolean((isNum ? rawArgs[3] : optsOrStallMs.preemptEnabled) ?? defaultPreempt);
  return {stallPreemptMs, preemptEnabled};
}

/**
 * Builds an immutable WakeRequest for an external `/api/wake` deferred behind backfill playback.
 *
 * @param {{ reason: string, durationMs: number, createEvent: boolean, evPriority: number }} opts - API wake options.
 * @returns {ReturnType<WakeRequest['build']>}
 */
function buildDeferredApiWakeRequest(opts) {
  return WakeRequest.fromTrigger({
    reason: opts.reason,
    durationMs: opts.durationMs,
    initiator: 'api-wake',
    priority: opts.evPriority,
    createEvent: opts.createEvent,
  }).build();
}

/**
 * Dispatches an immutable WakeRequest onto a Camera aggregate's motion or viewer trigger handler.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {ReturnType<WakeRequest['build']>} req - Frozen WakeRequest object.
 * @param {{ now: number, allCams: Array<Record<string, *>> }} ctx - Evaluation timestamp and camera list.
 * @returns {Readonly<{ accepted: boolean, shouldLog: boolean, isDebug: boolean, message: string }>}
 */
function dispatchCameraWakeRequest(cam, req, ctx) {
  if (!req || typeof req !== 'object') {
    return Object.freeze({accepted: false, shouldLog: false, isDebug: false, message: ''});
  }
  const res =
    req.kind === WAKE_KINDS.MOTION
      ? cam.applyMotionTrigger(ctx.now, {
          reason: req.reason,
          ms: req.durationMs,
          initiator: req.initiator,
          evPriority: req.priority,
        })
      : cam.applyViewTrigger(ctx.now, {
          reason: req.reason,
          ms: req.durationMs,
          initiator: req.initiator,
          allCams: ctx.allCams,
        });
  return Object.freeze({accepted: true, shouldLog: res.shouldLog, isDebug: res.isDebug, message: res.message});
}

/**
 * Routes a hardware trigger arriving while HomeBase backfill playback holds the P2P channel.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {{ backfillDownloads: boolean, reason: string, evPriority: number, now: number }} spec - Trigger routing spec.
 * @returns {'backfill'|'deferred'}
 */
function routeHardwareTriggerDuringBackfill(cam, spec) {
  if (spec.backfillDownloads) {
    return 'backfill';
  }
  const req = WakeRequest.motion(spec.reason, cam.getEventHoldMs())
    .withInitiator('eufy-event')
    .withPriority(spec.evPriority)
    .withCreateEvent(true)
    .build();
  cam.schedulePostBackfillWake(req, spec.now);
  return 'deferred';
}

/**
 * Returns true when an active viewer-only P2P stream should yield the station slot to a newly opened sibling camera.
 *
 * @param {Record<string, *>} selfCam - Currently active camera.
 * @param {Record<string, *>|null|undefined} newestViewerCam - Newly opened camera.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean}
 */
function shouldYieldToNewStationViewer(selfCam, newestViewerCam, now) {
  const sameStation = Boolean(
    newestViewerCam && selfCam !== newestViewerCam && selfCam.getStationKey() === newestViewerCam.getStationKey()
  );
  return sameStation && !selfCam.isInMotion(now) && !selfCam.isBackfillPlayback()
    ? !newestViewerCam.isRtspCapable() && !selfCam.isRtspCapable()
    : false;
}

/**
 * Terminates an active session on `cam` through its coordinator and offline-viewer callbacks.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {Record<string, *>} coordinator - Camera runtime coordinator.
 * @param {{ now: number, why: string, preemptedByViewer: boolean, initiator: string }} spec - Termination spec.
 * @returns {Record<string, *>}
 */
function terminateCameraSession(cam, coordinator, spec) {
  return coordinator.terminateSession(spec.now, spec.why, {
    preemptedByViewer: spec.preemptedByViewer,
    initiator: spec.initiator,
    endFn: (effNow, endOpts) => cam.endSession(effNow, endOpts),
    clearOfflineViewersFn: () => cam.clearViewerQueue('device_offline'),
  });
}

/**
 * Returns true when a battery motion-only session is eligible for early-sleep idle polling.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {{ earlySleepMs: number, lastMotionAt: number, now: number, minEventVideoMs: number }} spec - Idle timing.
 * @returns {boolean}
 */
function canSleepCameraEarlyOnIdle(cam, spec) {
  const minIdle = Math.min(spec.earlySleepMs, spec.minEventVideoMs);
  return Boolean(
    cam.usesEufyWs() &&
    spec.earlySleepMs > 0 &&
    cam.isMotionOnlyActiveSession(spec.now) &&
    spec.now - spec.lastMotionAt >= minIdle
  );
}

/**
 * Updates direct-RTSP standby/reachability service health on `cam` and returns the frozen probe outcome.
 *
 * @param {Record<string, *>} cam - Target Camera instance.
 * @param {boolean} isReachableStandby - True when FFmpeg exited with a standby 404 Not Found.
 * @returns {Readonly<{ isReachableStandby: boolean, disruptionChanged: boolean }>}
 */
function recordRtspDirectProbeFailure(cam, isReachableStandby) {
  return Object.freeze({
    isReachableStandby,
    disruptionChanged: cam.updateServiceHealth({stationConnected: isReachableStandby}),
  });
}

const WakeAdapters = Object.freeze({
  normalizeEndSessionOpts,
  normalizeTerminateOpts,
  normalizeMotionTriggerSpec,
  normalizeViewTriggerSpec,
  normalizeMotionClearedOpts,
  normalizeQueueEventSpec,
  normalizeCanQueryOpts,
  normalizeDownloadCompleteOpts,
  normalizeRecordFrameOpts,
  normalizeShouldWriteOpts,
  normalizeRtspHealthOpts,
  normalizeP2pHealthOpts,
  normalizeSnapshotReadyOpts,
  normalizeBlockingBackfillOpts,
  normalizeCanStartDownloadOpts,
  normalizePollFrigateOpts,
  normalizeLiveFrameOpts,
  normalizeDuplicateTriggerOpts,
  normalizePreemptOpts,
  buildDeferredApiWakeRequest,
  dispatchCameraWakeRequest,
  routeHardwareTriggerDuringBackfill,
  shouldYieldToNewStationViewer,
  terminateCameraSession,
  canSleepCameraEarlyOnIdle,
  recordRtspDirectProbeFailure,
});

module.exports = {
  WAKE_KINDS,
  WakeRequest,
  WakeScheduler,
  WakeAdapters,
};
