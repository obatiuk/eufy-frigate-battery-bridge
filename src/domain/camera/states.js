// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Finite-state enums and validated transition maps for the Camera streaming session, Frigate event filing, and
 * FFmpeg decoder backpressure lifecycles.
 */
'use strict';

const {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
} = require('../../infra/trace');

const TRACE_EMIT_VEC_LEN = 7;
const MIN_TRACE_CAM_ID = 0;
const MAX_TRACE_CAM_ID = 254;
const DEFAULT_TRACE_CAM_ID = 255;
const SESSION_WAKE_TRACE_HOLD_MS = 40000;
const SESSION_TAIL_TRACE_HOLD_MS = 10000;
const fsmTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;

/**
 * Enumerates the finite states of a Camera streaming session.
 *
 * @readonly
 * @enum {string}
 */
const SESSION_STATES = Object.freeze({
  IDLE: 'idle',
  WAKING_RTSP: 'waking_rtsp',
  WAKING_P2P: 'waking_p2p',
  HANDSHAKING_BACKFILL: 'handshaking_backfill',
  STREAMING_LIVE: 'streaming_live',
  PLAYING_BACKFILL: 'playing_backfill',
  DRAINING_BACKFILL_TAIL: 'draining_backfill_tail',
  COOLDOWN: 'cooldown',
});

/**
 * Validated transition map for the Camera session finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_SESSION_TRANSITIONS = Object.freeze({
  [SESSION_STATES.IDLE]: Object.freeze(
    new Set([
      SESSION_STATES.IDLE,
      SESSION_STATES.WAKING_RTSP,
      SESSION_STATES.WAKING_P2P,
      SESSION_STATES.HANDSHAKING_BACKFILL,
    ])
  ),
  [SESSION_STATES.WAKING_RTSP]: Object.freeze(
    new Set([SESSION_STATES.WAKING_RTSP, SESSION_STATES.STREAMING_LIVE, SESSION_STATES.COOLDOWN, SESSION_STATES.IDLE])
  ),
  [SESSION_STATES.WAKING_P2P]: Object.freeze(
    new Set([SESSION_STATES.WAKING_P2P, SESSION_STATES.STREAMING_LIVE, SESSION_STATES.COOLDOWN, SESSION_STATES.IDLE])
  ),
  [SESSION_STATES.HANDSHAKING_BACKFILL]: Object.freeze(
    new Set([
      SESSION_STATES.HANDSHAKING_BACKFILL,
      SESSION_STATES.PLAYING_BACKFILL,
      SESSION_STATES.DRAINING_BACKFILL_TAIL,
      SESSION_STATES.IDLE,
    ])
  ),
  [SESSION_STATES.STREAMING_LIVE]: Object.freeze(
    new Set([SESSION_STATES.STREAMING_LIVE, SESSION_STATES.WAKING_RTSP, SESSION_STATES.COOLDOWN, SESSION_STATES.IDLE])
  ),
  [SESSION_STATES.PLAYING_BACKFILL]: Object.freeze(
    new Set([SESSION_STATES.PLAYING_BACKFILL, SESSION_STATES.DRAINING_BACKFILL_TAIL, SESSION_STATES.IDLE])
  ),
  [SESSION_STATES.DRAINING_BACKFILL_TAIL]: Object.freeze(
    new Set([SESSION_STATES.DRAINING_BACKFILL_TAIL, SESSION_STATES.IDLE])
  ),
  [SESSION_STATES.COOLDOWN]: Object.freeze(
    new Set([
      SESSION_STATES.COOLDOWN,
      SESSION_STATES.WAKING_RTSP,
      SESSION_STATES.WAKING_P2P,
      SESSION_STATES.HANDSHAKING_BACKFILL,
      SESSION_STATES.IDLE,
    ])
  ),
});

/**
 * Returns true if transitioning a Camera session from fromState to toState is permitted by the FSM.
 *
 * @param {string} fromState - Current session state.
 * @param {string} toState - Target session state.
 * @returns {boolean}
 */
function canTransitionSession(fromState, toState) {
  if (!Object.hasOwn(ALLOWED_SESSION_TRANSITIONS, fromState)) {
    return false;
  }
  return ALLOWED_SESSION_TRANSITIONS[fromState].has(toState);
}

/**
 * Enumerates the finite states of a Camera's Frigate detection event filing lifecycle.
 *
 * @readonly
 * @enum {string}
 */
const FRIGATE_EVENT_STATES = Object.freeze({
  IDLE: 'idle',
  QUEUED: 'queued',
  WAITING_SNAPSHOT: 'waiting_snapshot',
  COOLDOWN: 'cooldown',
});

/**
 * Validated transition map for the Frigate event lifecycle finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_FRIGATE_EVENT_TRANSITIONS = Object.freeze({
  [FRIGATE_EVENT_STATES.IDLE]: Object.freeze(new Set([FRIGATE_EVENT_STATES.IDLE, FRIGATE_EVENT_STATES.QUEUED])),
  [FRIGATE_EVENT_STATES.QUEUED]: Object.freeze(
    new Set([
      FRIGATE_EVENT_STATES.QUEUED,
      FRIGATE_EVENT_STATES.WAITING_SNAPSHOT,
      FRIGATE_EVENT_STATES.COOLDOWN,
      FRIGATE_EVENT_STATES.IDLE,
    ])
  ),
  [FRIGATE_EVENT_STATES.WAITING_SNAPSHOT]: Object.freeze(
    new Set([FRIGATE_EVENT_STATES.WAITING_SNAPSHOT, FRIGATE_EVENT_STATES.COOLDOWN, FRIGATE_EVENT_STATES.IDLE])
  ),
  [FRIGATE_EVENT_STATES.COOLDOWN]: Object.freeze(
    new Set([FRIGATE_EVENT_STATES.COOLDOWN, FRIGATE_EVENT_STATES.QUEUED, FRIGATE_EVENT_STATES.IDLE])
  ),
});

/**
 * Enumerates the finite states of a Camera's FFmpeg decoder backpressure and EOF flush pipeline.
 *
 * @readonly
 * @enum {string}
 */
const DECODER_STATES = Object.freeze({
  DETACHED: 'detached',
  HANDSHAKING: 'handshaking',
  DECODING: 'decoding',
  PAUSED_BACKPRESSURE: 'paused_backpressure',
  FLUSHING_EOF: 'flushing_eof',
});

/**
 * Validated transition map for the decoder backpressure finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_DECODER_TRANSITIONS = Object.freeze({
  [DECODER_STATES.DETACHED]: Object.freeze(new Set([DECODER_STATES.DETACHED, DECODER_STATES.HANDSHAKING])),
  [DECODER_STATES.HANDSHAKING]: Object.freeze(
    new Set([
      DECODER_STATES.HANDSHAKING,
      DECODER_STATES.DECODING,
      DECODER_STATES.PAUSED_BACKPRESSURE,
      DECODER_STATES.FLUSHING_EOF,
      DECODER_STATES.DETACHED,
    ])
  ),
  [DECODER_STATES.DECODING]: Object.freeze(
    new Set([
      DECODER_STATES.DECODING,
      DECODER_STATES.PAUSED_BACKPRESSURE,
      DECODER_STATES.FLUSHING_EOF,
      DECODER_STATES.DETACHED,
    ])
  ),
  [DECODER_STATES.PAUSED_BACKPRESSURE]: Object.freeze(
    new Set([
      DECODER_STATES.PAUSED_BACKPRESSURE,
      DECODER_STATES.DECODING,
      DECODER_STATES.FLUSHING_EOF,
      DECODER_STATES.DETACHED,
    ])
  ),
  [DECODER_STATES.FLUSHING_EOF]: Object.freeze(
    new Set([DECODER_STATES.FLUSHING_EOF, DECODER_STATES.PAUSED_BACKPRESSURE, DECODER_STATES.DETACHED])
  ),
});

const ERROR_RTSP_WAKE_TIMEOUT_INITIATOR = 'error/rtsp-wake-timeout';
const ERROR_WATCHDOG_TIMEOUT_INITIATOR = 'error/watchdog-timeout';

/**
 * Compact numeric identifiers for the four bridge finite state machines in `TRACE_EVENTS.FSM_TRANSITION`.
 *
 * @readonly
 * @enum {number}
 */
const FSM_KINDS = Object.freeze({
  SESSION: 1,
  BACKFILL: 2,
  FRIGATE_EVENT: 3,
  DECODER: 4,
});

/**
 * Compact integer state codes for `SESSION_STATES`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const SESSION_STATE_CODES = Object.freeze({
  [SESSION_STATES.IDLE]: 1,
  [SESSION_STATES.WAKING_RTSP]: 2,
  [SESSION_STATES.WAKING_P2P]: 3,
  [SESSION_STATES.HANDSHAKING_BACKFILL]: 4,
  [SESSION_STATES.STREAMING_LIVE]: 5,
  [SESSION_STATES.PLAYING_BACKFILL]: 6,
  [SESSION_STATES.DRAINING_BACKFILL_TAIL]: 7,
  [SESSION_STATES.COOLDOWN]: 8,
});

/**
 * Compact integer state codes for `BACKFILL_STATES`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const BACKFILL_STATE_CODES = Object.freeze({
  recording: 1,
  settling: 2,
  ready_to_query: 3,
  matched: 4,
  downloading: 5,
  completed: 6,
  expired: 7,
});

/**
 * Compact integer state codes for `FRIGATE_EVENT_STATES`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const FRIGATE_EVENT_STATE_CODES = Object.freeze({
  [FRIGATE_EVENT_STATES.IDLE]: 1,
  [FRIGATE_EVENT_STATES.QUEUED]: 2,
  [FRIGATE_EVENT_STATES.WAITING_SNAPSHOT]: 3,
  [FRIGATE_EVENT_STATES.COOLDOWN]: 4,
});

/**
 * Compact integer state codes for `DECODER_STATES`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const DECODER_STATE_CODES = Object.freeze({
  [DECODER_STATES.DETACHED]: 1,
  [DECODER_STATES.HANDSHAKING]: 2,
  [DECODER_STATES.DECODING]: 3,
  [DECODER_STATES.PAUSED_BACKPRESSURE]: 4,
  [DECODER_STATES.FLUSHING_EOF]: 5,
});

/** @type {Readonly<Record<number, Readonly<Record<string, number>>>>} */
const STATE_CODES_BY_FSM_KIND = Object.freeze({
  [FSM_KINDS.SESSION]: SESSION_STATE_CODES,
  [FSM_KINDS.BACKFILL]: BACKFILL_STATE_CODES,
  [FSM_KINDS.FRIGATE_EVENT]: FRIGATE_EVENT_STATE_CODES,
  [FSM_KINDS.DECODER]: DECODER_STATE_CODES,
});

/**
 * @typedef {{
 *   prev: string,
 *   next: string,
 *   accepted: boolean,
 *   reason?: string,
 *   monoMs?: number,
 * }} FsmTransitionTraceSpec
 */

/**
 * Returns true when `state` is an inactive/sleeping camera session state (`IDLE` or `COOLDOWN`).
 *
 * @param {string} state - Candidate session state.
 * @returns {boolean}
 */
function isInactiveSessionState(state) {
  return state === SESSION_STATES.IDLE || state === SESSION_STATES.COOLDOWN;
}

/**
 * Clamps a candidate integer camera ID into `0..254`, returning `255` when unset or out of range.
 *
 * @param {unknown} rawId - Candidate camera ID.
 * @returns {number}
 */
function normalizeFsmCamId(rawId) {
  return typeof rawId === 'number' && Number.isInteger(rawId) && rawId >= MIN_TRACE_CAM_ID && rawId <= MAX_TRACE_CAM_ID
    ? rawId
    : DEFAULT_TRACE_CAM_ID;
}

/**
 * Resolves the integer flight-recorder camera ID (`0..254`, or `255` default) from a Camera aggregate,
 * scope descriptor, or raw numeric ID.
 *
 * @param {unknown} scopeOrCamId - Camera instance, scope object, or numeric camera ID.
 * @returns {number}
 */
function resolveFsmTraceCamId(scopeOrCamId) {
  if (typeof scopeOrCamId === 'number') {
    return normalizeFsmCamId(scopeOrCamId);
  }
  if (!scopeOrCamId || typeof scopeOrCamId !== 'object') {
    return DEFAULT_TRACE_CAM_ID;
  }
  const obj = /** @type {Record<string, unknown>} */ (scopeOrCamId);
  if (typeof obj.getFrames === 'function') {
    const frames = /** @type {Record<string, unknown>|null} */ (obj.getFrames());
    if (frames && typeof frames.getTraceCamId === 'function') {
      return normalizeFsmCamId(frames.getTraceCamId());
    }
  }
  if (typeof obj.traceCamId === 'number') {
    return normalizeFsmCamId(obj.traceCamId);
  }
  return typeof obj.camId === 'number' ? normalizeFsmCamId(obj.camId) : DEFAULT_TRACE_CAM_ID;
}

/**
 * Resolves the active (or just-ended) camera session correlation ID for an FSM transition record.
 *
 * @param {unknown} scopeOrCamId - Camera instance or scope descriptor.
 * @param {number} kind - FSM kind from `FSM_KINDS`.
 * @param {boolean} returningToInactive - True when `SESSION` is returning from an active state to `IDLE`/`COOLDOWN`.
 * @returns {number}
 */
function resolveFsmSessionCorrId(scopeOrCamId, kind, returningToInactive) {
  if (!scopeOrCamId || typeof scopeOrCamId !== 'object') {
    return 0;
  }
  const obj = /** @type {Record<string, unknown>} */ (scopeOrCamId);
  if (typeof obj.getSession !== 'function') {
    return 0;
  }
  const session = /** @type {{ isActive?: () => boolean, getId?: () => number }|null} */ (obj.getSession());
  if (!session || typeof session.getId !== 'function') {
    return 0;
  }
  const rawId = session.getId() | 0;
  if (typeof session.isActive === 'function' && session.isActive()) {
    return rawId;
  }
  if (kind === FSM_KINDS.SESSION && returningToInactive && rawId > 0) {
    return rawId - 1;
  }
  return kind === FSM_KINDS.DECODER && rawId > 0 ? rawId : 0;
}

/**
 * Normalizes positional or object FSM transition arguments into a uniform descriptor.
 *
 * @param {ReadonlyArray<string|boolean|number|FsmTransitionTraceSpec|undefined>} transitionArgs - Raw args.
 * @returns {{ prev: string, next: string, accepted: boolean, reason: string, monoMs: number|undefined }}
 */
function normalizeFsmTransitionArgs(transitionArgs) {
  const firstArg = transitionArgs[0];
  if (firstArg && typeof firstArg === 'object') {
    const spec = /** @type {FsmTransitionTraceSpec} */ (firstArg);
    return {
      prev: String(spec.prev || ''),
      next: String(spec.next || ''),
      accepted: Boolean(spec.accepted),
      reason: spec.reason ? String(spec.reason) : '',
      monoMs: spec.monoMs,
    };
  }
  const rawReason = transitionArgs[3];
  return {
    prev: typeof transitionArgs[0] === 'string' ? transitionArgs[0] : '',
    next: typeof transitionArgs[1] === 'string' ? transitionArgs[1] : '',
    accepted: Boolean(transitionArgs[2]),
    reason: typeof rawReason === 'string' ? rawReason : '',
    monoMs: undefined,
  };
}

/**
 * Triggers a `40s` wake capture window when leaving `IDLE`/`COOLDOWN` or extends a `10s` post-session tail
 * when returning from an active session to `IDLE`/`COOLDOWN`, returning true when returning to inactive.
 *
 * @param {number} kind - FSM kind from `FSM_KINDS`.
 * @param {{ prev: string, next: string, accepted: boolean }} step - Transition states and acceptance flag.
 * @param {number} monoMs - Monotonic event timestamp in milliseconds.
 * @returns {boolean}
 */
function applySessionTraceWindow(kind, step, monoMs) {
  if (!step.accepted || kind !== FSM_KINDS.SESSION || !step.prev || !step.next) {
    return false;
  }
  const prevInactive = isInactiveSessionState(step.prev);
  const nextInactive = isInactiveSessionState(step.next);
  if (prevInactive && !nextInactive) {
    triggerTraceWindow(monoMs, SESSION_WAKE_TRACE_HOLD_MS);
    return false;
  }
  if (!prevInactive && nextInactive) {
    triggerTraceWindow(monoMs, SESSION_TAIL_TRACE_HOLD_MS);
    return true;
  }
  return false;
}

/**
 * Looks up the compact integer state code for `state` in `kind`'s lookup table (`0` when unmapped).
 *
 * @param {number} kind - FSM kind from `FSM_KINDS`.
 * @param {string} state - State name.
 * @returns {number}
 */
function lookupFsmStateCode(kind, state) {
  const codeTable = STATE_CODES_BY_FSM_KIND[kind];
  return codeTable && Object.hasOwn(codeTable, state) ? codeTable[state] : 0;
}

/**
 * Emits `TRACE_EVENTS.FSM_TRANSITION` when `TRACE_ENABLED` is true, automatically flushing the adaptive
 * pre-wake circular ring with a `40s` capture window when `SESSION` leaves `IDLE`/`COOLDOWN` and extending
 * a `10s` post-session tail when returning from an active state to `IDLE`/`COOLDOWN`.
 *
 * @param {number} kind - State machine identifier from `FSM_KINDS`.
 * @param {unknown} scopeOrCamId - Camera instance, scope descriptor, or numeric `camId` (`0..254`).
 * @param {...(string|boolean|number|FsmTransitionTraceSpec|undefined)} transitionArgs - Either
 *   `(prev, next, accepted, reason?)` positional args or a single `FsmTransitionTraceSpec` object.
 */
function recordFsmTransitionTrace(kind, scopeOrCamId, ...transitionArgs) {
  if (!TRACE_ENABLED || !fsmTraceVec) {
    return;
  }
  const step = normalizeFsmTransitionArgs(transitionArgs);
  const monoMs = step.monoMs !== undefined ? step.monoMs : performance.now();
  const returningToInactive = applySessionTraceWindow(kind, step, monoMs);
  const reasonStrId = step.reason ? internTraceString(step.reason) : 0;

  fsmTraceVec[0] = resolveFsmTraceCamId(scopeOrCamId);
  fsmTraceVec[1] = step.accepted ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  fsmTraceVec[2] = resolveFsmSessionCorrId(scopeOrCamId, kind, returningToInactive);
  fsmTraceVec[3] = kind | 0;
  fsmTraceVec[4] = lookupFsmStateCode(kind, step.prev) | 0;
  fsmTraceVec[5] = lookupFsmStateCode(kind, step.next) | 0;
  fsmTraceVec[6] = reasonStrId | 0;
  traceEmit(TRACE_EVENTS.FSM_TRANSITION, fsmTraceVec, monoMs);
}

/**
 * Unpacks a `TRACE_EVENTS.FSM_TRANSITION` binary record into its decoded state transition fields.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   fsmKind: number,
 *   prevCode: number,
 *   nextCode: number,
 *   accepted: boolean,
 *   reasonStrId: number,
 *   sessionId: number,
 * }>}
 */
function unpackFsmTransitionRecord(rec) {
  return Object.freeze({
    fsmKind: rec.v0 | 0,
    prevCode: rec.v1 | 0,
    nextCode: rec.v2 | 0,
    accepted: (rec.flags & TRACE_FLAGS.OK) !== 0,
    reasonStrId: rec.v3 | 0,
    sessionId: rec.corrId >>> 0,
  });
}

module.exports = {
  SESSION_STATES,
  ALLOWED_SESSION_TRANSITIONS,
  canTransitionSession,
  FRIGATE_EVENT_STATES,
  ALLOWED_FRIGATE_EVENT_TRANSITIONS,
  DECODER_STATES,
  ALLOWED_DECODER_TRANSITIONS,
  ERROR_RTSP_WAKE_TIMEOUT_INITIATOR,
  ERROR_WATCHDOG_TIMEOUT_INITIATOR,
  FSM_KINDS,
  SESSION_STATE_CODES,
  BACKFILL_STATE_CODES,
  FRIGATE_EVENT_STATE_CODES,
  DECODER_STATE_CODES,
  recordFsmTransitionTrace,
  unpackFsmTransitionRecord,
};
