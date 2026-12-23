// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared upstream (Frigate, go2rtc, and eufy-security-ws) helpers: bounded error snippets, request timeouts,
 * service health flag propagation, edge-triggered UpstreamHealthTracker, and bounded EpisodeLogGate.
 */
'use strict';

/**
 * @typedef {{
 *   wsConnected?: boolean,
 *   frigateConnected?: boolean,
 *   go2rtcConnected?: boolean,
 * }} ServiceHealthFlags
 */

/**
 * @typedef {{
 *   getName(): string,
 *   getTelemetry(): {
 *     updateServiceHealth(flags: ServiceHealthFlags): boolean,
 *   },
 * }} UpstreamHealthCamera
 */

/**
 * @typedef {{
 *   onRenderCards?(cam: UpstreamHealthCamera): void,
 *   onPushFrame?(cam: UpstreamHealthCamera): void,
 * }} UpstreamHealthHooks
 */

const upstreamHealthHooks = {
  /** @type {((cam: UpstreamHealthCamera) => void)|null} */
  onRenderCards: null,
  /** @type {((cam: UpstreamHealthCamera) => void)|null} */
  onPushFrame: null,
};

/**
 * Returns the wired upstream health hook or throws loudly naming the missing hook.
 *
 * @template {Function} T
 * @param {T|null} hook - Currently wired hook reference.
 * @param {string} hookName - Missing hook property name reported in the error message.
 * @returns {T}
 */
function requireUpstreamHealthHook(hook, hookName) {
  if (typeof hook !== 'function') {
    throw new Error('Upstream health hook "' + hookName + '" is not configured (call configureUpstreamHealthHooks)');
  }
  return hook;
}

/**
 * Registers media and overlay callbacks invoked when service health changes require redrawing a sleeping card.
 *
 * @param {UpstreamHealthHooks} [hooks={}] - Card render and encoder push callbacks.
 */
function configureUpstreamHealthHooks(hooks = {}) {
  if (typeof hooks.onRenderCards === 'function') {
    upstreamHealthHooks.onRenderCards = hooks.onRenderCards;
  }
  if (typeof hooks.onPushFrame === 'function') {
    upstreamHealthHooks.onPushFrame = hooks.onPushFrame;
  }
}

/**
 * Resets configured upstream health hooks back to unwired defaults so unconfigured calls fail loudly.
 */
function resetUpstreamHealthHooks() {
  upstreamHealthHooks.onRenderCards = null;
  upstreamHealthHooks.onPushFrame = null;
}

const FRIGATE_API_TIMEOUT_MS = 5000;
const FRIGATE_FAST_QUERY_TIMEOUT_MS = 2500;
const ERROR_SNIPPET_MAX_CHARS = 1024;
const DEFAULT_MAX_LOG_GATE_KEYS = 128;

const SUPPRESSED_GATE_DECISION = Object.freeze({allowed: false, suppressed: 0});
const ALLOWED_INITIAL_GATE_DECISION = Object.freeze({allowed: true, suppressed: 0});

/**
 * Updates upstream service connectivity flags on all cameras and re-renders sleeping cards when changed.
 *
 * @param {ReadonlyArray<UpstreamHealthCamera>} cams - Array of camera instances.
 * @param {ServiceHealthFlags} flags - Service health flags.
 */
function syncServiceHealthFlags(cams, flags) {
  for (const cam of cams) {
    const telemetry = cam.getTelemetry();
    if (telemetry.updateServiceHealth(flags)) {
      const onRenderCards = requireUpstreamHealthHook(upstreamHealthHooks.onRenderCards, 'onRenderCards');
      const onPushFrame = requireUpstreamHealthHook(upstreamHealthHooks.onPushFrame, 'onPushFrame');
      onRenderCards(cam);
      onPushFrame(cam);
    }
  }
}

/**
 * Reads a bounded diagnostic body snippet from a failed HTTP Response when available.
 *
 * @param {{ status: number, text?: () => Promise<string> }} res - Fetch response object.
 * @returns {Promise<string>}
 */
async function readHttpErrorSnippet(res) {
  if (!res || typeof res.text !== 'function') {
    return '';
  }
  const raw = await res.text().catch(() => {
    // Best-effort diagnostic snippet; return empty string if response body cannot be read.
    return '';
  });
  return String(raw || '')
    .trim()
    .slice(0, ERROR_SNIPPET_MAX_CHARS);
}

/**
 * Tracks upstream service connectivity with edge-triggered outage (WARN -> DEBUG) and recovery (INFO)
 * callbacks plus automatic camera service-health flag propagation.
 *
 * @template [TOutageDetail=unknown]
 * @template [TRecoveryDetail=unknown]
 */
class UpstreamHealthTracker {
  /**
   * @param {{
   *   flagKey?: 'wsConnected'|'frigateConnected'|'go2rtcConnected'|'',
   *   onFirstOutage?: (detail: TOutageDetail) => void,
   *   onRepeatOutage?: (detail: TOutageDetail) => void,
   *   onRecovered?: (cams: ReadonlyArray<UpstreamHealthCamera>, detail: TRecoveryDetail) => void,
   *   onInitialHealthy?: (cams: ReadonlyArray<UpstreamHealthCamera>, detail: TRecoveryDetail) => void,
   * }} [opts={}] - Service health flag key and edge-transition callbacks.
   */
  constructor(opts = {}) {
    /** @type {'wsConnected'|'frigateConnected'|'go2rtcConnected'|''} */
    this._flagKey = opts.flagKey || '';
    /** @type {((detail: TOutageDetail) => void)|null} */
    this._onFirstOutage = typeof opts.onFirstOutage === 'function' ? opts.onFirstOutage : null;
    /** @type {((detail: TOutageDetail) => void)|null} */
    this._onRepeatOutage = typeof opts.onRepeatOutage === 'function' ? opts.onRepeatOutage : null;
    /** @type {((cams: ReadonlyArray<UpstreamHealthCamera>, detail: TRecoveryDetail) => void)|null} */
    this._onRecovered = typeof opts.onRecovered === 'function' ? opts.onRecovered : null;
    /** @type {((cams: ReadonlyArray<UpstreamHealthCamera>, detail: TRecoveryDetail) => void)|null} */
    this._onInitialHealthy = typeof opts.onInitialHealthy === 'function' ? opts.onInitialHealthy : null;
    /** @type {boolean} */
    this._isDown = false;
    /** @type {boolean} */
    this._outageWarned = false;
  }

  /** @returns {boolean} */
  isConnected() {
    return !this._isDown;
  }

  /** @returns {boolean} */
  isDown() {
    return this._isDown;
  }

  /**
   * Marks the service down without invoking outage log callbacks, propagating `{[flagKey]: false}` to `cams`.
   *
   * @param {ReadonlyArray<UpstreamHealthCamera>} [cams=[]] - Cameras to update with `{[flagKey]: false}`.
   * @param {{ suppressOutageWarn?: boolean }} [opts={}] - Whether subsequent `markDown()` calls treat outage as warned.
   */
  markDownSilent(cams = [], opts = {}) {
    this._isDown = true;
    if (opts.suppressOutageWarn !== false) {
      this._outageWarned = true;
    }
    if (this._flagKey && cams.length > 0) {
      syncServiceHealthFlags(cams, {[this._flagKey]: false});
    }
  }

  /**
   * Records an upstream outage, propagating `{[flagKey]: false}` to `cams` and invoking `onFirstOutage`
   * on the leading edge or `onRepeatOutage` on subsequent polls during the same outage.
   *
   * @param {ReadonlyArray<UpstreamHealthCamera>} [cams=[]] - Cameras to update with `{[flagKey]: false}`.
   * @param {TOutageDetail} [detail] - Diagnostic context passed to outage callbacks.
   * @returns {boolean} True when this call was the first warned outage in the episode.
   */
  markDown(cams = [], detail = undefined) {
    const isFirstWarn = !this._outageWarned;
    this._isDown = true;
    this._outageWarned = true;
    if (this._flagKey && cams.length > 0) {
      syncServiceHealthFlags(cams, {[this._flagKey]: false});
    }
    if (isFirstWarn) {
      if (this._onFirstOutage) {
        this._onFirstOutage(/** @type {TOutageDetail} */ (detail));
      }
    } else if (this._onRepeatOutage) {
      this._onRepeatOutage(/** @type {TOutageDetail} */ (detail));
    }
    return isFirstWarn;
  }

  /**
   * Marks the service healthy, propagating `{[flagKey]: true}` to `cams` and invoking `onRecovered`
   * when recovering from a prior outage (or `onInitialHealthy` when healthy without a prior outage).
   *
   * @param {ReadonlyArray<UpstreamHealthCamera>} [cams=[]] - Cameras to update with `{[flagKey]: true}`.
   * @param {TRecoveryDetail} [detail] - Diagnostic context passed to recovery callbacks.
   * @returns {boolean} True if the service just recovered from a down state.
   */
  markHealthy(cams = [], detail = undefined) {
    const wasDown = this._isDown;
    this._isDown = false;
    this._outageWarned = false;
    if (this._flagKey && cams.length > 0) {
      syncServiceHealthFlags(cams, {[this._flagKey]: true});
    }
    if (wasDown) {
      if (this._onRecovered) {
        this._onRecovered(cams, /** @type {TRecoveryDetail} */ (detail));
      }
    } else if (this._onInitialHealthy) {
      this._onInitialHealthy(cams, /** @type {TRecoveryDetail} */ (detail));
    }
    return wasDown;
  }

  /**
   * Resets outage and warning flags (and propagates `{[flagKey]: true}` when `cams` are provided).
   *
   * @param {ReadonlyArray<UpstreamHealthCamera>} [cams=[]] - Optional cameras whose health flag should be restored.
   */
  reset(cams = []) {
    const wasDown = this._isDown;
    this._isDown = false;
    this._outageWarned = false;
    if (wasDown && this._flagKey && cams.length > 0) {
      syncServiceHealthFlags(cams, {[this._flagKey]: true});
    }
  }
}

/**
 * Bounded per-key log deduplicator supporting episode-latched warnings (re-armed via `clearKey()`
 * or `signature` change) and optional cooldown-window rate limiting with suppressed-repeat counts.
 */
class EpisodeLogGate {
  /**
   * @param {{ maxKeys?: number, cooldownMs?: number }} [opts={}] - Capacity and optional cooldown window in ms.
   */
  constructor(opts = {}) {
    /** @type {number} */
    this._maxKeys =
      typeof opts.maxKeys === 'number' && opts.maxKeys > 0 ? Math.floor(opts.maxKeys) : DEFAULT_MAX_LOG_GATE_KEYS;
    /** @type {number} */
    this._cooldownMs = typeof opts.cooldownMs === 'number' && opts.cooldownMs > 0 ? opts.cooldownMs : 0;
    /** @type {Map<string, { lastLoggedAt: number, suppressed: number, signature: string }>} */
    this._entries = new Map();
  }

  /**
   * Evaluates whether `key` should emit its primary log line now, counting suppressed repeats within
   * an active episode or cooldown window and evicting the oldest key when capacity is reached.
   *
   * @param {string} key - Scope or episode identifier.
   * @param {{ now?: number, signature?: string }} [opts={}] - Optional timestamp and signature token.
   * @returns {Readonly<{ allowed: boolean, suppressed: number }>}
   */
  evaluate(key, opts = {}) {
    const normalizedKey = String(key || '');
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const signature = opts.signature !== undefined ? String(opts.signature) : '';
    const existing = this._entries.get(normalizedKey);

    if (existing) {
      const signatureChanged = opts.signature !== undefined && existing.signature !== signature;
      const cooldownElapsed = this._cooldownMs > 0 && now - existing.lastLoggedAt >= this._cooldownMs;
      if (!signatureChanged && !cooldownElapsed) {
        existing.suppressed += 1;
        return SUPPRESSED_GATE_DECISION;
      }
      const priorSuppressed = signatureChanged ? 0 : existing.suppressed;
      existing.lastLoggedAt = now;
      existing.suppressed = 0;
      existing.signature = signature;
      return priorSuppressed === 0
        ? ALLOWED_INITIAL_GATE_DECISION
        : Object.freeze({allowed: true, suppressed: priorSuppressed});
    }

    if (this._entries.size >= this._maxKeys) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey !== undefined) {
        this._entries.delete(oldestKey);
      }
    }
    this._entries.set(normalizedKey, {lastLoggedAt: now, suppressed: 0, signature});
    return ALLOWED_INITIAL_GATE_DECISION;
  }

  /**
   * Convenience boolean wrapper around `evaluate()` returning true once per episode/signature/cooldown.
   *
   * @param {string} key - Scope or episode identifier.
   * @param {{ now?: number, signature?: string }} [opts={}] - Optional timestamp and signature token.
   * @returns {boolean}
   */
  acquire(key, opts = {}) {
    return this.evaluate(key, opts).allowed;
  }

  /**
   * Clears a single key when its condition resolves so a future episode will log again.
   *
   * @param {string} key - Scope or episode identifier to re-arm.
   */
  clearKey(key) {
    this._entries.delete(String(key || ''));
  }

  /**
   * Clears all tracked episode and cooldown state.
   */
  reset() {
    this._entries.clear();
  }
}

const EUFY_SDK_WS_SUFFIX = '/ws';
const TRAILING_SLASHES_REGEX = /\/+$/;

/**
 * Converts a `ws://` or `wss://` `ha-eufy-sdk-bridge` endpoint URL into its paired HTTP(S) base URL,
 * stripping any trailing `/ws` segment and trailing slashes while preserving a base path prefix before `/ws`.
 * Returns `''` on blank, malformed, or non-WebSocket URLs.
 *
 * @param {unknown} wsUrl - Candidate WebSocket URL.
 * @returns {string}
 */
function deriveSdkHttpBaseUrl(wsUrl) {
  const trimmed = typeof wsUrl === 'string' ? wsUrl.trim() : '';
  if (!trimmed) {
    return '';
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return '';
  }
  const httpProtocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  let pathname = parsed.pathname.replace(TRAILING_SLASHES_REGEX, '');
  if (pathname.endsWith(EUFY_SDK_WS_SUFFIX)) {
    pathname = pathname.slice(0, -EUFY_SDK_WS_SUFFIX.length).replace(TRAILING_SLASHES_REGEX, '');
  }
  return httpProtocol + '//' + parsed.host + pathname;
}

module.exports = {
  FRIGATE_API_TIMEOUT_MS,
  FRIGATE_FAST_QUERY_TIMEOUT_MS,
  deriveSdkHttpBaseUrl,
  configureUpstreamHealthHooks,
  resetUpstreamHealthHooks,
  syncServiceHealthFlags,
  readHttpErrorSnippet,
  UpstreamHealthTracker,
  EpisodeLogGate,
};
