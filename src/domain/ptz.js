// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure PTZ domain state sub-model encapsulating discovered capability resolution, preset catalog + virtual
 * calibrate/rotate360 presets, motion-blur settle window, coalesced Wake-on-PTZ command queue, critical-battery
 * brownout guard, bounded per-preset privacy-mask box cache, and home auto-park state (zero I/O).
 */
'use strict';

const {
  MIN_PTZ_PRESETS,
  MAX_PTZ_PRESETS,
  DEFAULT_PTZ_CONFIG,
  resolveRootPtzConfig,
} = require('../infra/config/ptz-config');

/** @typedef {import('../infra/config/ptz-config').PtzConfig} PtzConfig */
/** @typedef {readonly [number, number, number, number]} NormalizedBox */
/** @typedef {Readonly<Record<string, ReadonlyArray<NormalizedBox>>>} PresetMaskSnapshot */

/**
 * @typedef {Readonly<{
 *   token: string,
 *   name: string,
 * }>} PtzPreset
 */

/**
 * @typedef {Readonly<{
 *   kind: 'continuous_move'|'move'|'relative_move'|'preset'|'calibrate'|'home',
 *   direction?: string,
 *   pan?: number,
 *   tilt?: number,
 *   timeoutMs?: number,
 *   token?: string,
 *   at: number,
 * }>} PtzDeferredCommand
 */

/**
 * @typedef {{
 *   supported?: boolean|null,
 *   authoritative?: boolean,
 *   canCalibrate?: boolean,
 *   canSavePresets?: boolean,
 *   presets?: ReadonlyArray<{ token: string|number, name?: string }>,
 * }} DiscoveredPtzCapabilities
 */

/**
 * @typedef {{
 *   getBatteryPct?(): number|null,
 *   isCharging?(): boolean,
 *   isCriticalBattery?(): boolean,
 *   getCriticalBatteryThreshold?(): number,
 *   charging?: boolean,
 * }} PtzTelemetryPort
 */

/**
 * @typedef {{
 *   getLastFrame(): Uint8Array|null,
 *   getCurrentFrame(): Uint8Array|null,
 *   setLastFrame(frame: Uint8Array|null): void,
 * }} PtzSnapshotFramesPort
 */

/**
 * @typedef {Readonly<{
 *   supported: boolean,
 *   enabled_mode: 'auto'|boolean,
 *   moving: boolean,
 *   direction: string|null,
 *   settling: boolean,
 *   last_preset: string|null,
 *   home_preset: number|null,
 *   deferred: boolean,
 * }>} PtzStatusSummary
 */

const DEFAULT_PTZ_SETTLE_MS = 1500;
const MAX_PRESET_MASK_CACHE_ENTRIES = 16;
const DECIMAL_RADIX = 10;
const NORMALIZED_BOX_TUPLE_LEN = 4;

const PTZ_VIRTUAL_TOKENS = Object.freeze({
  CALIBRATE: 'calibrate',
  ROTATE_360: 'rotate360',
});

const PTZ_VIRTUAL_PRESETS = Object.freeze({
  CALIBRATE: Object.freeze({token: PTZ_VIRTUAL_TOKENS.CALIBRATE, name: 'Calibrate'}),
  ROTATE_360: Object.freeze({token: PTZ_VIRTUAL_TOKENS.ROTATE_360, name: '360 Pan'}),
});

/** @type {ReadonlyArray<PtzPreset>} */
const EMPTY_PRESETS = Object.freeze([]);

/**
 * Normalizes and freezes a `{ token, name }` preset entry.
 *
 * @param {string|number} rawToken - Raw preset token.
 * @param {string|undefined} rawName - Optional human-readable preset name.
 * @returns {PtzPreset|null}
 */
function normalizePresetEntry(rawToken, rawName) {
  const token = String(rawToken ?? '').trim();
  if (!token) {
    return null;
  }
  const trimmedName = typeof rawName === 'string' ? rawName.trim() : '';
  return Object.freeze({
    token,
    name: trimmedName || 'Preset ' + token,
  });
}

/**
 * Deeply freezes a preset privacy-mask box snapshot keyed by mask ID.
 *
 * @param {Readonly<Record<string, ReadonlyArray<readonly number[]>>>} snapshot - Raw mask box map.
 * @returns {PresetMaskSnapshot|null}
 */
function freezePresetMaskSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return null;
  }
  /** @type {Record<string, ReadonlyArray<NormalizedBox>>} */
  const out = {};
  let count = 0;
  for (const [maskId, boxes] of Object.entries(snapshot)) {
    if (!maskId || !Array.isArray(boxes) || boxes.length === 0) {
      continue;
    }
    /** @type {NormalizedBox[]} */
    const frozenBoxes = [];
    for (const box of boxes) {
      if (Array.isArray(box) && box.length >= NORMALIZED_BOX_TUPLE_LEN) {
        frozenBoxes.push(Object.freeze([Number(box[0]), Number(box[1]), Number(box[2]), Number(box[3])]));
      }
    }
    if (frozenBoxes.length > 0) {
      out[maskId] = Object.freeze(frozenBoxes);
      count += 1;
    }
  }
  return count > 0 ? Object.freeze(out) : null;
}

/**
 * Per-camera PTZ capability, preset, motion-settle, wake-queue, and preset-mask state sub-model.
 */
class PtzState {
  /**
   * @param {PtzConfig|Record<string, unknown>|null|undefined} ptzConfig - Resolved or raw camera PTZ configuration.
   * @param {{ isRtspDirect?: boolean, hasHybridSerial?: boolean }} [opts={}] - Camera transport options.
   */
  constructor(ptzConfig, opts = {}) {
    /** @type {PtzConfig} */
    this._cfg = ptzConfig ? resolveRootPtzConfig({ptz: ptzConfig}) : DEFAULT_PTZ_CONFIG;
    /** @type {boolean} */
    this._isRtspDirect = Boolean(opts.isRtspDirect);
    /** @type {boolean} */
    this._hasHybridSerial = Boolean(opts.hasHybridSerial);
    /** @type {boolean|null} */
    this._discoveredSupported = null;
    /** @type {boolean} */
    this._canCalibrate = false;
    /** @type {boolean} */
    this._canSavePresets = false;
    /** @type {ReadonlyArray<PtzPreset>} */
    this._discoveredPresets = EMPTY_PRESETS;
    /** @type {Map<string, PtzPreset>} */
    this._savedPresets = new Map();
    /** @type {Set<string>} */
    this._removedPresetTokens = new Set();
    /** @type {boolean} */
    this._moving = false;
    /** @type {string|null} */
    this._movingDirection = null;
    /** @type {number} */
    this._lastMoveAt = 0;
    /** @type {number} */
    this._settlingUntil = 0;
    /** @type {string|null} */
    this._lastPresetToken = null;
    /** @type {number|null} */
    this._runtimeHomePreset = this._cfg.homePreset;
    /** @type {boolean} */
    this._pannedAwayFromHome = false;
    /** @type {boolean} */
    this._postMoveSnapshotDirty = false;
    /** @type {Buffer|null} */
    this._heldSnapshot = null;
    /** @type {PtzDeferredCommand|null} */
    this._deferredCommand = null;
    /** @type {Map<string, PresetMaskSnapshot>} */
    this._presetMasks = new Map();
  }

  /** @returns {boolean} */
  isRtspDirect() {
    return this._isRtspDirect;
  }

  /** @returns {boolean} */
  isPtzControlBlocked() {
    return this._isRtspDirect ? !this._hasHybridSerial : false;
  }

  /** @returns {boolean} */
  isSupported() {
    if (this.isPtzControlBlocked() || this._cfg.enabled === false) {
      return false;
    }
    if (this._cfg.enabled === true) {
      return true;
    }
    return Boolean(this._discoveredSupported);
  }

  /** @returns {boolean} */
  canCalibrate() {
    return !this.isPtzControlBlocked() && (this._canCalibrate || this._cfg.enabled === true);
  }

  /** @returns {boolean} */
  canSavePresets() {
    return !this.isPtzControlBlocked() && (this._canSavePresets || this.isSupported());
  }

  /** @returns {boolean} */
  isMoving() {
    return this._moving;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isSettling(now = Date.now()) {
    return !this._moving && now < this._settlingUntil;
  }

  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isMotionBlurWindow(now = Date.now()) {
    return this._moving || now < this._settlingUntil;
  }

  /** @returns {boolean} */
  isPostMoveSnapshotDirty() {
    return this._postMoveSnapshotDirty;
  }

  /** @returns {boolean} */
  isPannedAwayFromHome() {
    return this._pannedAwayFromHome;
  }

  /** @returns {boolean} */
  hasDeferredCommand() {
    return this._deferredCommand !== null;
  }

  /** @returns {boolean} */
  shouldAutoParkHome() {
    return this.isSupported() && this._runtimeHomePreset !== null && this._pannedAwayFromHome;
  }

  /**
   * Returns true when a known non-charging battery reading is at or below `criticalBatThreshold`.
   *
   * @param {PtzTelemetryPort|null|undefined} telemetry - Camera telemetry reader.
   * @param {{ criticalBatThreshold?: number }|null|undefined} [timers] - Camera timer/threshold settings.
   * @returns {boolean}
   */
  isBlockedByCriticalBattery(telemetry, timers = undefined) {
    if (!telemetry) {
      return false;
    }
    const rawPct = typeof telemetry.getBatteryPct === 'function' ? telemetry.getBatteryPct() : null;
    if (rawPct === null || rawPct === undefined) {
      return !timers && typeof telemetry.isCriticalBattery === 'function' ? telemetry.isCriticalBattery() : false;
    }
    const pct = Number(rawPct);
    if (Number.isNaN(pct)) {
      return false;
    }
    const charging = typeof telemetry.isCharging === 'function' ? telemetry.isCharging() : Boolean(telemetry.charging);
    if (charging) {
      return false;
    }
    const threshold =
      timers && typeof timers.criticalBatThreshold === 'number'
        ? timers.criticalBatThreshold
        : typeof telemetry.getCriticalBatteryThreshold === 'function'
          ? telemetry.getCriticalBatteryThreshold()
          : 0;
    return threshold > 0 && pct <= threshold;
  }

  /** @returns {PtzConfig} */
  getConfig() {
    return this._cfg;
  }

  /** @returns {boolean|null} */
  getDiscoveredSupported() {
    return this._discoveredSupported;
  }

  /** @returns {string|null} */
  getMovingDirection() {
    return this._movingDirection;
  }

  /** @returns {number} */
  getLastMoveAt() {
    return this._lastMoveAt;
  }

  /** @returns {number} */
  getSettlingUntil() {
    return this._settlingUntil;
  }

  /** @returns {string|null} */
  getLastPresetToken() {
    return this._lastPresetToken;
  }

  /** @returns {number|null} */
  getHomePreset() {
    return this._runtimeHomePreset;
  }

  /**
   * Updates the runtime home preset slot (`1..8` or `null`) for ONVIF `SetHomePosition`.
   *
   * @param {number|string|null} tokenOrNumber - Target home preset index or `null`.
   * @returns {number|null}
   */
  setHomePreset(tokenOrNumber) {
    if (tokenOrNumber === null || tokenOrNumber === '') {
      this._runtimeHomePreset = null;
      return null;
    }
    const parsed = Number.parseInt(String(tokenOrNumber), DECIMAL_RADIX);
    if (Number.isInteger(parsed) && parsed >= MIN_PTZ_PRESETS && parsed <= MAX_PTZ_PRESETS) {
      this._runtimeHomePreset = parsed;
      this._pannedAwayFromHome = false;
    }
    return this._runtimeHomePreset;
  }

  /**
   * Applies dynamically discovered PTZ capability flags and preset labels from the upstream adapter.
   *
   * @param {DiscoveredPtzCapabilities} caps - Discovered PTZ capability descriptor.
   */
  applyDiscoveredCapabilities(caps) {
    if (!caps || typeof caps !== 'object') {
      return;
    }
    if (caps.supported === true) {
      this._discoveredSupported = true;
    } else if (caps.supported === false && (this._discoveredSupported === null || caps.authoritative === true)) {
      this._discoveredSupported = false;
    }
    if (caps.canCalibrate === true) {
      this._canCalibrate = true;
    } else if (caps.canCalibrate === false && caps.authoritative === true) {
      this._canCalibrate = false;
    }
    if (caps.canSavePresets === true) {
      this._canSavePresets = true;
    } else if (caps.canSavePresets === false && caps.authoritative === true) {
      this._canSavePresets = false;
    }
    if (Array.isArray(caps.presets)) {
      /** @type {PtzPreset[]} */
      const normalized = [];
      for (const entry of caps.presets) {
        const item = entry ? normalizePresetEntry(entry.token, entry.name) : null;
        if (item) {
          normalized.push(item);
        }
      }
      this._discoveredPresets = normalized.length > 0 ? Object.freeze(normalized) : EMPTY_PRESETS;
    }
  }

  /**
   * Builds the effective ordered preset list combining discovered or default numeric slots, runtime saved/removed
   * preset overrides, and optional virtual `calibrate` / `rotate360` presets.
   *
   * @returns {ReadonlyArray<PtzPreset>}
   */
  getEffectivePresets() {
    /** @type {Map<string, PtzPreset>} */
    const merged = new Map();
    if (this._discoveredPresets.length > 0) {
      for (const item of this._discoveredPresets) {
        if (!this._removedPresetTokens.has(item.token)) {
          merged.set(item.token, item);
        }
      }
    } else {
      for (let i = 1; i <= this._cfg.presets; i++) {
        const token = String(i);
        if (!this._removedPresetTokens.has(token)) {
          merged.set(token, Object.freeze({token, name: 'Preset ' + token}));
        }
      }
    }
    for (const [token, preset] of this._savedPresets.entries()) {
      merged.set(token, preset);
    }
    const ordered = [...merged.values()].sort((a, b) => {
      const aNum = Number.parseInt(a.token, DECIMAL_RADIX);
      const bNum = Number.parseInt(b.token, DECIMAL_RADIX);
      if (!Number.isNaN(aNum) && !Number.isNaN(bNum) && aNum !== bNum) {
        return aNum - bNum;
      }
      return a.token.localeCompare(b.token);
    });
    if (this._cfg.exposeCalibrate && this.canCalibrate()) {
      ordered.push(PTZ_VIRTUAL_PRESETS.CALIBRATE, PTZ_VIRTUAL_PRESETS.ROTATE_360);
    }
    return Object.freeze(ordered);
  }

  /**
   * Allocates a numeric preset slot (`1..8`) for ONVIF `SetPreset` when no explicit valid token was provided.
   *
   * @param {string} [requestedToken=''] - Optional client-requested preset token.
   * @returns {string}
   */
  allocatePresetToken(requestedToken = '') {
    const reqNum = Number.parseInt(String(requestedToken).trim(), DECIMAL_RADIX);
    if (Number.isInteger(reqNum) && reqNum >= MIN_PTZ_PRESETS && reqNum <= MAX_PTZ_PRESETS) {
      return String(reqNum);
    }
    const occupied = new Set(this.getEffectivePresets().map((p) => p.token));
    const maxSlot = Math.max(this._cfg.presets, MAX_PTZ_PRESETS);
    for (let i = MIN_PTZ_PRESETS; i <= maxSlot; i++) {
      const candidate = String(i);
      if (!occupied.has(candidate)) {
        return candidate;
      }
    }
    return String(MIN_PTZ_PRESETS);
  }

  /**
   * Records a saved preset slot and returns the frozen preset entry.
   *
   * @param {string|number} token - Preset token (`1..8`).
   * @param {string} [name] - Optional preset display label.
   * @returns {PtzPreset|null}
   */
  recordSavedPreset(token, name = undefined) {
    const entry = normalizePresetEntry(token, name);
    if (!entry) {
      return null;
    }
    this._removedPresetTokens.delete(entry.token);
    this._savedPresets.set(entry.token, entry);
    return entry;
  }

  /**
   * Removes a preset slot and evicts any cached privacy-mask snapshot for that preset.
   *
   * @param {string|number} token - Preset token to remove.
   */
  removeSavedPreset(token) {
    const key = String(token ?? '').trim();
    if (!key) {
      return;
    }
    this._savedPresets.delete(key);
    this._removedPresetTokens.add(key);
    this.forgetPresetMasks(key);
    if (this._lastPresetToken === key) {
      this._lastPresetToken = null;
    }
  }

  /**
   * Marks the start of a PTZ motor movement step.
   *
   * @param {string} direction - Direction label (`left`, `right`, `up`, `down`, `rotate360`).
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  markMoveStarted(direction, now = Date.now()) {
    this._moving = true;
    this._movingDirection = String(direction);
    this._lastMoveAt = now;
    this._pannedAwayFromHome = true;
    this._postMoveSnapshotDirty = true;
    this._lastPresetToken = null;
  }

  /**
   * Marks PTZ motor halt and opens the mechanical settle blur guard window.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [settleMs=DEFAULT_PTZ_SETTLE_MS] - Mechanical settle window in milliseconds.
   */
  markMoveStopped(now = Date.now(), settleMs = DEFAULT_PTZ_SETTLE_MS) {
    this._moving = false;
    this._movingDirection = null;
    this._settlingUntil = Math.max(this._settlingUntil, now + Math.max(0, settleMs));
  }

  /**
   * Marks arrival/dispatch of a preset move, updating home-deviation and opening the mechanical settle window.
   *
   * @param {string|number} token - Target preset token.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [settleMs=DEFAULT_PTZ_SETTLE_MS] - Mechanical settle window in milliseconds.
   */
  markPresetReached(token, now = Date.now(), settleMs = DEFAULT_PTZ_SETTLE_MS) {
    const normalized = String(token);
    this._moving = false;
    this._movingDirection = null;
    this._lastPresetToken = normalized;
    if (normalized === PTZ_VIRTUAL_TOKENS.ROTATE_360) {
      this._pannedAwayFromHome = true;
    } else if (normalized !== PTZ_VIRTUAL_TOKENS.CALIBRATE) {
      this._pannedAwayFromHome = this._runtimeHomePreset !== null && String(this._runtimeHomePreset) !== normalized;
    }
    this._settlingUntil = Math.max(this._settlingUntil, now + Math.max(0, settleMs));
    this._postMoveSnapshotDirty = true;
  }

  /**
   * Clears the post-move dirty snapshot marker once a settled clean frame has been captured.
   */
  markPostMoveSnapshotCaptured() {
    this._postMoveSnapshotDirty = false;
    this._heldSnapshot = null;
  }

  /**
   * Detaches and holds a clean pre-pan `lastFrame` snapshot once when entering a PTZ motion-blur window.
   *
   * @param {PtzSnapshotFramesPort} frames - Camera `FramePipeline` snapshot port.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  capturePreBlurSnapshot(frames, now = Date.now()) {
    if (!this._moving && now >= this._settlingUntil) {
      return;
    }
    if (this._heldSnapshot === null) {
      const last = frames.getLastFrame();
      if (Buffer.isBuffer(last)) {
        this._heldSnapshot = Buffer.from(last);
      }
    }
  }

  /**
   * Restores the pre-pan snapshot during an active motion-blur window, or captures an independent fresh clean
   * snapshot and clears `_postMoveSnapshotDirty` on the first frame after settling finishes.
   *
   * @param {PtzSnapshotFramesPort} frames - Camera `FramePipeline` snapshot port.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  reconcileFrameSnapshot(frames, now = Date.now()) {
    if (this._moving || now < this._settlingUntil) {
      if (this._heldSnapshot !== null) {
        frames.setLastFrame(this._heldSnapshot);
      }
      return;
    }
    if (this._heldSnapshot !== null || this._postMoveSnapshotDirty) {
      const cur = frames.getCurrentFrame();
      if (Buffer.isBuffer(cur)) {
        frames.setLastFrame(Buffer.from(cur));
      }
      this._heldSnapshot = null;
      this._postMoveSnapshotDirty = false;
    }
  }

  /**
   * Coalesces a deferred Wake-on-PTZ command so rapid inputs while waking replace earlier queued commands.
   *
   * @param {PtzDeferredCommand} cmd - Deferred PTZ command descriptor.
   */
  setDeferredCommand(cmd) {
    this._deferredCommand = Object.freeze({...cmd});
  }

  /**
   * Atomically consumes and clears the coalesced deferred Wake-on-PTZ command (or returns `null`).
   *
   * @returns {PtzDeferredCommand|null}
   */
  consumeDeferredCommand() {
    const cmd = this._deferredCommand;
    this._deferredCommand = null;
    return cmd;
  }

  /**
   * Clears any pending deferred Wake-on-PTZ command without executing it.
   */
  clearDeferredCommand() {
    this._deferredCommand = null;
  }

  /**
   * Stores a frozen privacy-mask locked-box snapshot for `presetToken` with LRU eviction above 16 entries.
   *
   * @param {string|number} presetToken - Preset token (`1..8`).
   * @param {Readonly<Record<string, ReadonlyArray<readonly number[]>>>} snapshot - Locked boxes keyed by mask ID.
   * @returns {boolean}
   */
  rememberPresetMasks(presetToken, snapshot) {
    const key = String(presetToken ?? '').trim();
    const frozen = key ? freezePresetMaskSnapshot(snapshot) : null;
    if (!key || !frozen) {
      return false;
    }
    if (this._presetMasks.has(key)) {
      this._presetMasks.delete(key);
    } else if (this._presetMasks.size >= MAX_PRESET_MASK_CACHE_ENTRIES) {
      const oldestKey = this._presetMasks.keys().next().value;
      if (oldestKey !== undefined) {
        this._presetMasks.delete(oldestKey);
      }
    }
    this._presetMasks.set(key, frozen);
    return true;
  }

  /**
   * Retrieves the cached frozen privacy-mask box snapshot for `presetToken` (or `null` on miss).
   *
   * @param {string|number} presetToken - Preset token (`1..8`).
   * @returns {PresetMaskSnapshot|null}
   */
  getPresetMasks(presetToken) {
    const key = String(presetToken ?? '').trim();
    return key ? (this._presetMasks.get(key) ?? null) : null;
  }

  /**
   * Evicts any cached privacy-mask snapshot for `presetToken`.
   *
   * @param {string|number} presetToken - Preset token (`1..8`).
   */
  forgetPresetMasks(presetToken) {
    const key = String(presetToken ?? '').trim();
    if (key) {
      this._presetMasks.delete(key);
    }
  }

  /**
   * Serializes a frozen status summary for `GET /api/status`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {PtzStatusSummary}
   */
  toStatusSummary(now = Date.now()) {
    return Object.freeze({
      supported: this.isSupported(),
      enabled_mode: this._cfg.enabled,
      moving: this._moving,
      direction: this._movingDirection,
      settling: this.isSettling(now),
      last_preset: this._lastPresetToken,
      home_preset: this._runtimeHomePreset,
      deferred: this._deferredCommand !== null,
    });
  }
}

module.exports = {
  DEFAULT_PTZ_SETTLE_MS,
  MAX_PRESET_MASK_CACHE_ENTRIES,
  PTZ_VIRTUAL_TOKENS,
  PtzState,
};
