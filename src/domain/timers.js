// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared timer lifecycle wrapper (ManagedTimer) and bounded exponential backoff helper (computeBackoffMs).
 * Defers global timer function lookups to call time so node:test mock.timers intercepts every call cleanly.
 */
'use strict';

const DEFAULT_BACKOFF_FACTOR = 2;
const JITTER_MIDPOINT = 0.5;
const JITTER_CENTERED_SCALE = 2;

/**
 * @typedef {{
 *   baseMs: number,
 *   maxMs?: number,
 *   factor?: number,
 *   attempt?: number,
 *   initialJitterMs?: number,
 *   jitterRatio?: number,
 *   randomFn?: () => number,
 * }} BackoffPolicy
 */

/**
 * Calls `.unref()` on a timer handle when supported by the active runtime or test stub.
 *
 * @param {unknown} handle - Timer handle returned by setTimeout or setInterval.
 */
function unrefTimerHandle(handle) {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref();
  }
}

/**
 * Normalizes a candidate numeric option to a finite non-negative number.
 *
 * @param {number|undefined} val - Candidate numeric option.
 * @param {number} [fallback=0] - Fallback when undefined or non-finite.
 * @returns {number}
 */
function toNonNegativeNum(val, fallback = 0) {
  if (val === undefined) {
    return fallback;
  }
  const num = Number(val);
  return Number.isFinite(num) ? Math.max(0, num) : fallback;
}

/**
 * Samples `randomFn` and clamps the result to `[0, 1]`.
 *
 * @param {() => number} randomFn - Uniform `[0, 1)` random generator.
 * @returns {number}
 */
function sampleUnitRandom(randomFn) {
  return Math.min(1, Math.max(0, Number(randomFn()) || 0));
}

/**
 * Encapsulates a single background timeout or interval handle, clearing any prior handle before
 * re-arming and calling `.unref()` when available without capturing global timer functions at import time.
 */
class ManagedTimer {
  constructor() {
    /** @type {ReturnType<typeof setTimeout>|ReturnType<typeof setInterval>|null} */
    this._handle = null;
    /** @type {boolean} */
    this._isInterval = false;
  }

  /**
   * Returns true while a timeout or interval handle is currently armed.
   *
   * @returns {boolean}
   */
  isActive() {
    return this._handle !== null;
  }

  /**
   * Returns the underlying active timer handle, or null when idle.
   *
   * @returns {ReturnType<typeof setTimeout>|ReturnType<typeof setInterval>|null}
   */
  getHandle() {
    return this._handle;
  }

  /**
   * Cancels any armed timeout or interval handle and resets active state.
   */
  clear() {
    const handle = this._handle;
    if (handle !== null) {
      const wasInterval = this._isInterval;
      this._handle = null;
      this._isInterval = false;
      if (wasInterval) {
        clearInterval(handle);
      } else {
        clearTimeout(handle);
      }
    }
  }

  /**
   * Arms a one-shot `.unref()` timeout after `ms` milliseconds, cancelling any prior handle first
   * and clearing active state before invoking `fn` so `fn` may safely re-arm this timer.
   *
   * @param {number} ms - Delay in milliseconds.
   * @param {() => void} fn - One-shot timer callback.
   * @returns {ReturnType<typeof setTimeout>|ReturnType<typeof setInterval>|null}
   */
  after(ms, fn) {
    this.clear();
    let fired = false;
    const handle = setTimeout(() => {
      fired = true;
      if (this._handle === handle) {
        this._handle = null;
        this._isInterval = false;
      }
      fn();
    }, ms);
    unrefTimerHandle(handle);
    if (!fired) {
      this._handle = handle ?? null;
      this._isInterval = false;
    }
    return this._handle;
  }

  /**
   * Arms a repeating `.unref()` interval every `ms` milliseconds, cancelling any prior handle first
   * and passing `fn` directly to `setInterval` with zero per-tick wrapper allocations.
   *
   * @param {number} ms - Interval period in milliseconds.
   * @param {() => void} fn - Repeating interval callback.
   * @returns {ReturnType<typeof setTimeout>|ReturnType<typeof setInterval>|null}
   */
  every(ms, fn) {
    this.clear();
    const handle = setInterval(fn, ms);
    unrefTimerHandle(handle);
    this._handle = handle ?? null;
    this._isInterval = this._handle !== null;
    return this._handle;
  }

  /**
   * Adopts an externally created timeout handle (or clears when null/undefined), unrefing it if needed.
   *
   * @param {ReturnType<typeof setTimeout>|null|undefined} handle - External timeout handle or null.
   * @returns {ReturnType<typeof setTimeout>|ReturnType<typeof setInterval>|null}
   */
  adopt(handle) {
    this.clear();
    if (handle !== null && handle !== undefined) {
      unrefTimerHandle(handle);
      this._handle = handle;
      this._isInterval = false;
    }
    return this._handle;
  }
}

/**
 * Computes a bounded exponential backoff delay in milliseconds with optional initial additive
 * jitter (`attempt === 0` when `initialJitterMs` is set) and centered proportional jitter,
 * clamped to `[baseMs, maxMs]`.
 *
 * @param {BackoffPolicy} policy - Exponential backoff policy parameters.
 * @returns {number}
 */
function computeBackoffMs(policy) {
  const safePolicy = policy || {baseMs: 0};
  const baseMs = toNonNegativeNum(safePolicy.baseMs);
  const maxMs = safePolicy.maxMs !== undefined ? Math.max(baseMs, toNonNegativeNum(safePolicy.maxMs)) : baseMs;
  const rawFactor = safePolicy.factor !== undefined ? Number(safePolicy.factor) : DEFAULT_BACKOFF_FACTOR;
  const factor = rawFactor > 0 && Number.isFinite(rawFactor) ? rawFactor : DEFAULT_BACKOFF_FACTOR;
  const rawAttempt = safePolicy.attempt !== undefined ? Number(safePolicy.attempt) : 0;
  const safeAttempt = Number.isFinite(rawAttempt) ? Math.max(0, Math.floor(rawAttempt)) : 0;
  const randomFn = typeof safePolicy.randomFn === 'function' ? safePolicy.randomFn : Math.random;

  if (safeAttempt === 0 && safePolicy.initialJitterMs !== undefined) {
    const initialJitterMs = toNonNegativeNum(safePolicy.initialJitterMs);
    const rand = initialJitterMs > 0 ? sampleUnitRandom(randomFn) : 0;
    return Math.min(maxMs, baseMs + Math.round(rand * initialJitterMs));
  }

  const expDelay = Math.min(maxMs, Math.round(baseMs * factor ** safeAttempt));
  const jitterRatio = toNonNegativeNum(safePolicy.jitterRatio);
  if (jitterRatio <= 0) {
    return expDelay;
  }
  const centered = (sampleUnitRandom(randomFn) - JITTER_MIDPOINT) * JITTER_CENTERED_SCALE;
  const jittered = Math.round(expDelay * (1 + centered * jitterRatio));
  return Math.min(maxMs, Math.max(baseMs, jittered));
}

module.exports = {
  ManagedTimer,
  computeBackoffMs,
};
