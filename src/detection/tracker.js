// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Privacy-mask tracking domain model: frozen tracker FSM, zero-allocation 48x27 mask-excluded
 * scene-change gate, hold-on-pan & dark-IR miss-threshold grace, EMA/deadband box updates,
 * injectable box persistence store, and pluggable locator interface.
 */
'use strict';

const {W, H, CACHE_DIR, MASK_DEBUG_OVERLAYS, MASK_DETECTORS, MASK_IR_MODES} = require('../infra/config');
const {log, formatErrorMessage} = require('../infra/logger');
const {MASK_TRACKER_STATES, MASK_BOX_STATUSES} = require('../domain/mask-states');
const {
  MASK_OUTAGE_RETRY_INTERVAL_MS,
  resolveStableProbeIntervalMs,
  isMonochromeIrFrame,
  resolveEffectiveMinConfidence,
  collectRebaseMasks,
  dispatchDetectorGroup,
  formatMaskDuration,
  formatMaskProbeInterval,
  formatMaskStartupLogs,
} = require('./guards');
const {normalizeBox, computeBoxIoU, computeMaxEdgeDelta, blendBoxEma} = require('./geometry');
const {SCENE_GRID_W, SCENE_GRID_H, SCENE_GRID_CELLS, SceneChangeGate} = require('./scene-change-gate');
const {
  extractLocatorError,
  mergeTopScores,
  computeMaskConfigFingerprint,
  pickCandidateForMask,
  matchesMaskCriteria,
  isShiftCapableMask,
  isDynamicMask,
  matchDetectionsForMask,
  buildConfiguredHints,
  buildTrackedInstance,
  buildInitialMaskRecord,
  buildActiveMasksSnapshot,
} = require('./mask-matching');
const {
  createFileBoxStore,
  resolveMaskCacheLocation,
  parsePersistedMaskPayload,
  serializePersistedMaskPayload,
} = require('./box-store');

/** @typedef {import('../infra/config/camera-config').CameraConfig} CameraConfigType */
/** @typedef {import('../infra/config/camera-config').MaskTrackingConfig} MaskTrackingConfig */
/** @typedef {import('../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {import('../infra/config/camera-config').NormalizedPolygon} NormalizedPolygon */
/** @typedef {import('./locators/contract').NormalizedBox} NormalizedBox */
/** @typedef {import('./locators/contract').MaskDetection} MaskDetection */
/** @typedef {import('./locators/contract').MaskLocateRequest} MaskLocateRequest */
/** @typedef {import('./locators/contract').MaskLocateResult} MaskLocateResult */
/** @typedef {import('./locators/contract').MaskLocatorBackend} MaskLocatorBackend */
/** @typedef {import('./locators/contract').MaskLocatorLookup} MaskLocatorLookup */
/** @typedef {import('./mask-matching').MatchedDetection} MatchedDetection */
/** @typedef {import('./mask-matching').CandidatePrivacyMask} CandidatePrivacyMask */
/** @typedef {import('./mask-matching').TrackedBoxInstance} TrackedBoxInstance */
/** @typedef {import('./mask-matching').ActivePrivacyMask} ActivePrivacyMask */
/** @typedef {import('./mask-matching').MaskRuntimeRecord} MaskRuntimeRecord */
/** @typedef {import('./box-store').BoxStore} BoxStore */

/**
 * @typedef {{
 *   state: string,
 *   moved: boolean,
 *   shouldProbe: boolean,
 *   changedFraction: number,
 * }} FrameEvaluation
 */

/**
 * @typedef {Readonly<{
 *   applied: boolean,
 *   boxesChanged: boolean,
 *   stale: boolean,
 *   error?: string,
 *   topScores?: Readonly<Record<string, number>>,
 * }>} ProbeApplyResult
 */

/**
 * Validated transition map for the privacy-mask scene-tracking finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_MASK_TRACKER_TRANSITIONS = Object.freeze({
  [MASK_TRACKER_STATES.STABLE]: Object.freeze(
    new Set([MASK_TRACKER_STATES.STABLE, MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.MOVING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.SETTLING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.SETTLING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.SETTLING, MASK_TRACKER_STATES.MOVING, MASK_TRACKER_STATES.PROBING])
  ),
  [MASK_TRACKER_STATES.PROBING]: Object.freeze(
    new Set([MASK_TRACKER_STATES.PROBING, MASK_TRACKER_STATES.STABLE, MASK_TRACKER_STATES.MOVING])
  ),
});

const BOX_DEADBAND_EDGE_DELTA = 0.015;
const BOX_DEADBAND_IOU = 0.92;
const BOX_SNAP_EDGE_DELTA = 0.1;
const BOX_EMA_ALPHA = 0.4;
const SCORE_LOG_DECIMALS = 2;

/** @type {ReadonlyArray<ActivePrivacyMask>} */
const EMPTY_ACTIVE_MASKS = Object.freeze([]);
/** @type {ReadonlyArray<CandidatePrivacyMask>} */
const EMPTY_CANDIDATE_MASKS = Object.freeze([]);
/** @type {ReadonlySet<string>} */
const VALID_DEBUG_OVERLAYS = Object.freeze(new Set(Object.values(MASK_DEBUG_OVERLAYS)));

const ignoreStoreError = () => {};

/**
 * Returns true when transitioning the privacy-mask tracker from `fromState` to `toState` is permitted by the FSM.
 *
 * @param {string} fromState - Current tracker state.
 * @param {string} toState - Candidate next tracker state.
 * @returns {boolean}
 */
function canTransitionMaskTracker(fromState, toState) {
  const allowed = ALLOWED_MASK_TRACKER_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

/**
 * Per-camera privacy-mask tracking domain model coordinating the scene-change gate, hold-on-pan FSM,
 * dark-IR grace, multi-instance matcher, EMA/deadband smoothing, injectable persistence store, and pluggable locators.
 */
class PrivacyMaskTracker {
  /**
   * @param {CameraConfigType} camConfig - Frozen resolved camera configuration.
   * @param {{
   *   locators?: MaskLocatorLookup|Readonly<Record<string, MaskLocatorBackend>>|null,
   *   cacheDir?: string,
   *   store?: BoxStore,
   *   width?: number,
   *   height?: number,
   * }} [opts={}] - Optional locator registry, cache directory override, box store, and frame dimensions.
   */
  constructor(camConfig, opts = {}) {
    /** @type {CameraConfigType} */
    this._camConfig = camConfig;
    /** @type {string} */
    this._cameraName = camConfig.getName();
    /** @type {MaskTrackingConfig} */
    this._tracking = camConfig.getMaskTracking();
    /** @type {ReadonlyArray<PrivacyMaskConfig>} */
    this._masks = camConfig.getPrivacyMasks();
    /** @type {number} */
    this._width = opts.width && opts.width > 0 ? opts.width : W;
    /** @type {number} */
    this._height = opts.height && opts.height > 0 ? opts.height : H;
    /** @type {string} */
    this._cacheDir = opts.cacheDir !== undefined ? String(opts.cacheDir) : CACHE_DIR;
    /** @type {boolean} */
    this._hasCustomStore = Boolean(opts.store);
    /** @type {BoxStore} */
    this._store = opts.store || createFileBoxStore();
    /** @type {MaskLocatorLookup|Readonly<Record<string, MaskLocatorBackend>>|null} */
    this._locators = opts.locators || null;
    /** @type {string} */
    this._fingerprint = computeMaskConfigFingerprint(this._masks);
    /** @type {string} */
    this._state = MASK_TRACKER_STATES.STABLE;
    /** @type {number} */
    this._stateChangedAt = 0;
    /** @type {number} */
    this._settlingSince = 0;
    /** @type {number} */
    this._lastProbeAt = 0;
    /** @type {number} */
    this._probeEpoch = 0;
    /** @type {boolean} */
    this._probeErrorPending = false;
    /** @type {boolean} */
    this._bgProbingLogged = false;
    /** @type {boolean} */
    this._steadyProbeSilent = false;
    /** @type {number} */
    this._restoredCount = 0;
    /** @type {Promise<void>|null} */
    this._pendingSave = null;
    /** @type {'off'|'outline'|'grid'|'full'|null} */
    this._debugOverlayOverride = null;
    /** @type {number} */
    this._debugOverlayExpiresAt = 0;
    /** @type {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>} */
    this._configuredHints = buildConfiguredHints(this._masks);
    /** @type {ReadonlyArray<ActivePrivacyMask>} */
    this._activeMasksCache = EMPTY_ACTIVE_MASKS;
    /** @type {ReadonlyArray<CandidatePrivacyMask>} */
    this._candidatesCache = EMPTY_CANDIDATE_MASKS;
    /** @type {boolean} */
    this._hasActiveCovers = false;
    /** @type {SceneChangeGate} */
    this._gate = new SceneChangeGate(this._width, this._height);
    /** @type {NormalizedBox[]} */
    this._activeBoxScratch = [];
    /** @type {FrameEvaluation} */
    this._evalOutput = {
      state: MASK_TRACKER_STATES.STABLE,
      moved: false,
      shouldProbe: false,
      changedFraction: 0,
    };
    /** @type {MaskRuntimeRecord[]} */
    this._records = this._masks.map(buildInitialMaskRecord);
    this._rebuildActiveMasksCache();
  }

  /**
   * Returns true when any configured mask uses a dynamic (non-`static`) detector.
   *
   * @returns {boolean}
   */
  hasDynamicMasks() {
    return this._masks.some(isDynamicMask);
  }

  /**
   * Returns true when at least one currently active mask has a visible in-stream cover (`black`/`frost`/`pixelate`).
   *
   * @returns {boolean}
   */
  hasActiveCovers() {
    return this._hasActiveCovers;
  }

  /**
   * Returns true when the effective in-feed debug overlay mode is active (non-`off`) at `now`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActiveDebugOverlay(now = Date.now()) {
    return this.getEffectiveDebugOverlay(now) !== MASK_DEBUG_OVERLAYS.OFF;
  }

  /**
   * Returns true when either an in-stream privacy cover or the calibration debug overlay must paint at `now`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  hasActiveOverlay(now = Date.now()) {
    return this._hasActiveCovers || this.hasActiveDebugOverlay(now);
  }

  /**
   * Returns true when a timed runtime `debug_overlay` override has reached or passed its expiry timestamp.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  isDebugOverlayExpired(now = Date.now()) {
    return Boolean(
      this._debugOverlayOverride !== null && this._debugOverlayExpiresAt > 0 && now >= this._debugOverlayExpiresAt
    );
  }

  /**
   * Returns the current FSM state (`stable`, `moving`, `settling`, or `probing`).
   *
   * @returns {string}
   */
  getState() {
    return this._state;
  }

  /**
   * Returns the epoch millisecond timestamp of the most recent FSM state transition (`0` before first transition).
   *
   * @returns {number}
   */
  getStateChangedAt() {
    return this._stateChangedAt;
  }

  /**
   * Returns the remaining settle countdown in milliseconds while in `settling` state (or `0` otherwise).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getSettlingRemainingMs(now = Date.now()) {
    if (this._state !== MASK_TRACKER_STATES.SETTLING || this._settlingSince <= 0) {
      return 0;
    }
    return Math.max(0, this._tracking.settleMs - Math.max(0, now - this._settlingSince));
  }

  /**
   * Returns the configured primary debug outline color (`yellow`, `magenta`, or `cyan`).
   *
   * @returns {'yellow'|'magenta'|'cyan'}
   */
  getDebugColor() {
    return this._tracking.debugColor;
  }

  /**
   * Returns the effective in-feed debug overlay mode (`off`, `outline`, `grid`, or `full`) at `now`,
   * honoring any unexpired runtime override before falling back to the configured default.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {'off'|'outline'|'grid'|'full'}
   */
  getEffectiveDebugOverlay(now = Date.now()) {
    if (this._debugOverlayOverride !== null && !this.isDebugOverlayExpired(now)) {
      return this._debugOverlayOverride;
    }
    return this._tracking.debugOverlay;
  }

  /**
   * Returns the remaining milliseconds on an active timed `debug_overlay` override at `now`, or `0` when
   * no timed override is active (or it has expired or is persistent with `ttl=0`).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {number}
   */
  getDebugOverlayRemainingMs(now = Date.now()) {
    if (this._debugOverlayOverride === null || this._debugOverlayExpiresAt <= 0 || now >= this._debugOverlayExpiresAt) {
      return 0;
    }
    return Math.max(0, this._debugOverlayExpiresAt - now);
  }

  /**
   * Applies a runtime `debug_overlay` override with an optional TTL (`ttlMs <= 0` means no expiry).
   *
   * @param {'off'|'outline'|'grid'|'full'|null} mode - Target debug overlay mode, or `null` to clear.
   * @param {number} [ttlMs=0] - Time-to-live in milliseconds (`0` = persistent until cleared).
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  setDebugOverlayOverride(mode, ttlMs = 0, now = Date.now()) {
    if (mode === null || !VALID_DEBUG_OVERLAYS.has(mode)) return this.clearDebugOverlayOverride();
    this._debugOverlayOverride = mode;
    this._debugOverlayExpiresAt = ttlMs > 0 ? now + ttlMs : 0;
  }

  /**
   * Clears any active runtime `debug_overlay` override, reverting to the configured YAML default.
   */
  clearDebugOverlayOverride() {
    this._debugOverlayOverride = null;
    this._debugOverlayExpiresAt = 0;
  }

  /**
   * Clears an expired runtime `debug_overlay` override at `now`, returning `true` when an override expired.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  expireDebugOverlay(now = Date.now()) {
    if (!this.isDebugOverlayExpired(now)) return false;
    this.clearDebugOverlayOverride();
    return true;
  }

  /**
   * Returns the pre-allocated `48x27` scene-change tile bitmap updated by `evaluateFrame()`.
   *
   * @returns {Uint8Array}
   */
  getChangedTiles() {
    return this._gate.getChangedTiles();
  }

  /**
   * Returns the frozen configured `approx_box` / `polygon` hints built once at initialization.
   *
   * @returns {ReadonlyArray<Readonly<{ id: string, approxBox: NormalizedBox, polygon: NormalizedPolygon|null }>>}
   */
  getConfiguredHints() {
    return this._configuredHints;
  }

  /**
   * Returns all currently active tracked mask instances flattened across configured masks (cached zero-alloc).
   *
   * @returns {ReadonlyArray<ActivePrivacyMask>}
   */
  getActiveMasks() {
    return this._activeMasksCache;
  }

  /**
   * Returns sub-threshold candidate detections (`0.15 <= score < min_confidence`) for currently unmatched masks,
   * used only for `/ui/masks` and `debug_overlay` calibration previews (never for cover or Frigate masking).
   *
   * @returns {ReadonlyArray<CandidatePrivacyMask>}
   */
  getCandidateMasks() {
    return this._candidatesCache;
  }

  /**
   * Returns per-mask runtime status summaries (including `uninitialized` and `cleared` entries).
   *
   * @returns {ReadonlyArray<Readonly<{ id: string, status: string, missCount: number, instanceCount: number }>>}
   */
  getMaskStates() {
    return Object.freeze(
      this._records.map((rec) =>
        Object.freeze({
          id: rec.config.id,
          status: rec.status,
          missCount: rec.missCount,
          instanceCount: rec.instances.length,
        })
      )
    );
  }

  /**
   * Validates and executes a tracker FSM state transition, logging accepted transitions at `DEBUG`.
   *
   * @param {string} nextState - Target state from `MASK_TRACKER_STATES`.
   * @param {string} [reason=''] - Transition reason for diagnostic logging.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  transitionTo(nextState, reason = '', now = Date.now()) {
    if (!canTransitionMaskTracker(this._state, nextState)) {
      log.debug(this._camConfig, 'rejected mask tracker transition: ' + this._state + ' -> ' + nextState);
      return false;
    }
    const prev = this._state;
    this._state = nextState;
    if (prev !== nextState) {
      this._stateChangedAt = now;
      const isSilentSteady =
        (prev === MASK_TRACKER_STATES.STABLE && nextState === MASK_TRACKER_STATES.PROBING) ||
        (prev === MASK_TRACKER_STATES.PROBING && nextState === MASK_TRACKER_STATES.STABLE && this._steadyProbeSilent);
      if (!isSilentSteady) {
        const suffix = reason ? ' (' + reason + ')' : '';
        log.debug(this._camConfig, 'mask tracker state: ' + prev + ' -> ' + nextState + suffix);
      }
    }
    return true;
  }

  /**
   * Evaluates a clean `YUV420p` frame against the mask-excluded `48x27` scene-change gate and advances the
   * `STABLE -> MOVING -> SETTLING -> PROBING` FSM with zero per-frame heap allocations.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {FrameEvaluation}
   */
  evaluateFrame(yuvFrame, now = Date.now()) {
    this._fillActiveBoxScratch();
    const gateRes = this._gate.evaluate(yuvFrame, this._activeBoxScratch);
    let shouldProbe = false;

    if (gateRes.moved) {
      if (this._state === MASK_TRACKER_STATES.PROBING) {
        this._probeEpoch += 1;
      }
      if (this._state !== MASK_TRACKER_STATES.MOVING) {
        this.transitionTo(MASK_TRACKER_STATES.MOVING, 'scene_change', now);
        this._prewarmLocators(yuvFrame);
      }
      this._settlingSince = 0;
    } else if (this._state === MASK_TRACKER_STATES.MOVING) {
      this.transitionTo(MASK_TRACKER_STATES.SETTLING, 'scene_quiet', now);
      this._settlingSince = now;
    } else if (this._state === MASK_TRACKER_STATES.SETTLING) {
      if (now - this._settlingSince >= this._tracking.settleMs) {
        shouldProbe = this.hasDynamicMasks();
      }
    } else if (this._state === MASK_TRACKER_STATES.STABLE && this.hasDynamicMasks()) {
      const inGrace = this._hasRecordsInGrace();
      if (!inGrace && !this._probeErrorPending && this._gate.hasConfirmedPoseChange(this._activeBoxScratch)) {
        this.transitionTo(MASK_TRACKER_STATES.MOVING, 'scene_drift', now);
        this._prewarmLocators(yuvFrame);
        this._settlingSince = 0;
      } else {
        const retryMs = resolveStableProbeIntervalMs(this._tracking.probeIntervalMs, inGrace, this._probeErrorPending);
        const needsInit =
          this._lastProbeAt === 0 ||
          (gateRes.initialized && !this._probeErrorPending && !this._gate.hasLockReference());
        shouldProbe = needsInit || (retryMs > 0 && now - this._lastProbeAt >= retryMs);
      }
    }

    this._evalOutput.state = this._state;
    this._evalOutput.moved = gateRes.moved;
    this._evalOutput.shouldProbe = shouldProbe;
    this._evalOutput.changedFraction = gateRes.changedFraction;
    return this._evalOutput;
  }

  /**
   * Dispatches an asynchronous detection pass across configured pluggable locator backends, applies
   * `max_instances` matching, EMA/deadband smoothing, and dark-IR grace, and persists changed locked boxes.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {Promise<ProbeApplyResult>}
   */
  async runProbe(yuvFrame, now = Date.now()) {
    const wasStable = this._state === MASK_TRACKER_STATES.STABLE;
    this._logBackgroundProbingOnce();
    this._steadyProbeSilent = wasStable;
    if (!this.transitionTo(MASK_TRACKER_STATES.PROBING, 'probe', now)) {
      this._steadyProbeSilent = false;
      return Object.freeze({applied: false, boxesChanged: false, stale: false});
    }
    const epoch = ++this._probeEpoch;
    this._fillActiveBoxScratch();
    const poseChanged = this._gate.hasConfirmedPoseChange(this._activeBoxScratch);
    const isIr =
      this._tracking.irMode !== MASK_IR_MODES.OFF && isMonochromeIrFrame(yuvFrame, this._width, this._height);
    const settledGroups = await this._dispatchProbeGroups(yuvFrame, now, isIr);
    if (epoch !== this._probeEpoch) {
      return Object.freeze({applied: false, boxesChanged: false, stale: true});
    }

    const applied = this._applySettledProbeGroups(settledGroups, {poseChanged, now, isIr});
    applied.rebaseTargets.forEach((target) => this._rebaseHybridShiftReference(target, yuvFrame, now));
    if (applied.anyApplied) {
      this._rebuildActiveMasksCache();
      this._candidatesCache =
        applied.nextCandidates.length > 0 ? Object.freeze(applied.nextCandidates) : EMPTY_CANDIDATE_MASKS;
    }
    const probeErrored = Boolean(applied.firstError);
    this._probeErrorPending = probeErrored;
    if (!probeErrored && (!this._gate.hasLockReference() || (applied.anyApplied && !this._hasRecordsInGrace()))) {
      this._gate.captureLockReference();
    }
    this._lastProbeAt = now;
    this._settlingSince = 0;
    this.transitionTo(MASK_TRACKER_STATES.STABLE, 'probe_done', now);
    this._steadyProbeSilent = false;

    if (applied.boxesChanged && resolveMaskCacheLocation(this._camConfig, this._cacheDir, this._hasCustomStore)) {
      void this.savePersistedBoxes(now);
    }
    return Object.freeze({
      applied: true,
      boxesChanged: applied.boxesChanged,
      stale: false,
      ...(applied.firstError ? {error: applied.firstError} : {}),
      ...(applied.hasTopScores ? {topScores: Object.freeze(applied.mergedTopScores)} : {}),
    });
  }

  /**
   * Formats startup INFO log lines summarizing the camera's privacy-mask tracking parameters, cache restore status,
   * and each configured mask's effective settings.
   *
   * @returns {Readonly<{ summary: string, details: ReadonlyArray<string> }>}
   */
  formatStartupLogs() {
    return formatMaskStartupLogs(this._tracking, this._records, this._restoredCount);
  }

  /**
   * Loads persisted locked boxes from the box store when the stored config fingerprint matches the current
   * camera mask configuration; returns `false` cleanly on missing, mismatched, or corrupt entries.
   *
   * @returns {Promise<boolean>}
   */
  async loadPersistedBoxes() {
    const resolved = resolveMaskCacheLocation(this._camConfig, this._cacheDir, this._hasCustomStore);
    if (!resolved) return false;
    /** @type {string|null|undefined} */
    let rawText = null;
    try {
      rawText = await this._store.read(resolved.filePath);
    } catch {
      // Missing or unreadable cache entry is expected on cold start.
      return false;
    }
    if (rawText === null || rawText === undefined) return false;
    const parsed = parsePersistedMaskPayload(rawText, this._fingerprint, this._camConfig);
    if (!parsed) return false;
    let restoredCount = 0;
    let repairedPolygons = 0;
    for (const rec of this._records) {
      const savedEntries = parsed.get(rec.config.id);
      if (!savedEntries || savedEntries.length === 0) continue;
      rec.instances = savedEntries.map((entry) => {
        const inst = buildTrackedInstance(rec.config, entry.box, {
          score: entry.score,
          detector: entry.detector || rec.config.detector,
          updatedAt: entry.updatedAt,
          persistedPolygon: entry.polygon,
        });
        if (entry.polygon && inst.polygon !== entry.polygon) {
          repairedPolygons += 1;
        }
        return inst;
      });
      rec.status = MASK_BOX_STATUSES.LOCKED;
      rec.missCount = 0;
      restoredCount += 1;
    }
    this._restoredCount = restoredCount;
    if (restoredCount > 0) {
      this._rebuildActiveMasksCache();
      log.debug(
        this._camConfig,
        `restored ${restoredCount}/${this._records.length} persisted privacy mask(s) from ${resolved.fileName}`
      );
      if (repairedPolygons > 0) {
        log.debug(this._camConfig, `repaired ${repairedPolygons} persisted privacy mask polygon(s)`);
        void this.savePersistedBoxes();
      }
    }
    return restoredCount > 0;
  }

  /**
   * Atomically persists currently locked boxes to `<cacheDir>/<stem>_privacy_masks.json` via the box store.
   *
   * @param {number} [now=Date.now()] - Persistence timestamp in milliseconds.
   * @returns {Promise<void>}
   */
  async savePersistedBoxes(now = Date.now()) {
    const resolved = resolveMaskCacheLocation(this._camConfig, this._cacheDir, this._hasCustomStore);
    if (!resolved) return;
    const payload = serializePersistedMaskPayload(this._records, this._fingerprint, now);
    const prior = this._pendingSave || Promise.resolve();
    const saveOp = prior.catch(ignoreStoreError).then(() => this._writePersistedPayload(resolved.filePath, payload));
    this._pendingSave = saveOp;
    await saveOp;
  }

  /**
   * Resolves once any in-flight atomic persistence write to the box store completes.
   *
   * @returns {Promise<void>}
   */
  async waitForPendingSaves() {
    if (this._pendingSave) await this._pendingSave.catch(ignoreStoreError);
  }

  /**
   * Immediately transitions a dynamic tracker into `MOVING` when a PTZ motor command starts, cancelling any
   * in-flight async probe and pre-warming registered dynamic locators.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  notifyPtzMoveStarted(now = Date.now()) {
    if (!this.hasDynamicMasks()) return false;
    if (this._state === MASK_TRACKER_STATES.PROBING) this._probeEpoch += 1;
    if (this._state !== MASK_TRACKER_STATES.MOVING) {
      this.transitionTo(MASK_TRACKER_STATES.MOVING, 'ptz_move', now);
      this._prewarmLocators();
    }
    this._settlingSince = 0;
    return true;
  }

  /**
   * Transitions a dynamic tracker into `SETTLING` with `_settlingSince` backdated by `settleMs` once the PTZ
   * mechanical settle timer finishes so the very next quiet frame triggers `shouldProbe: true`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  notifyPtzMoveSettled(now = Date.now()) {
    if (!this.hasDynamicMasks()) return false;
    if (this._state === MASK_TRACKER_STATES.STABLE) this.transitionTo(MASK_TRACKER_STATES.MOVING, 'ptz_move', now);
    if (this._state === MASK_TRACKER_STATES.MOVING) this.transitionTo(MASK_TRACKER_STATES.SETTLING, 'ptz_settled', now);
    if (this._state !== MASK_TRACKER_STATES.SETTLING) return false;
    this._settlingSince = now - this._tracking.settleMs;
    return true;
  }

  /**
   * Captures a frozen map of currently locked dynamic mask boxes keyed by mask ID for per-preset caching.
   *
   * @returns {Readonly<Record<string, ReadonlyArray<NormalizedBox>>>}
   */
  captureLockedBoxesById() {
    /** @type {Record<string, ReadonlyArray<NormalizedBox>>} */
    const out = {};
    for (const rec of this._records) {
      const held = rec.status === MASK_BOX_STATUSES.LOCKED || rec.status === MASK_BOX_STATUSES.GRACE;
      if (rec.config.detector !== MASK_DETECTORS.STATIC && held && rec.instances.length > 0) {
        out[rec.config.id] = Object.freeze(rec.instances.map((inst) => inst.box));
      }
    }
    return Object.freeze(out);
  }

  /**
   * Seeds dynamic mask records immediately from a cached per-preset box snapshot on `GotoPreset` before the
   * post-settle verification probe runs.
   *
   * @param {(
   *   Readonly<Record<string, ReadonlyArray<NormalizedBox>>>|
   *   ReadonlyMap<string, ReadonlyArray<NormalizedBox>>
   * )} boxesById - Cached boxes keyed by mask ID.
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {boolean}
   */
  applyPresetMaskSeed(boxesById, now = Date.now()) {
    if (!boxesById || typeof boxesById !== 'object') return false;
    let changed = false;
    for (const rec of this._records) {
      if (rec.config.detector === MASK_DETECTORS.STATIC) continue;
      const rawBoxes =
        boxesById instanceof Map
          ? boxesById.get(rec.config.id)
          : /** @type {Readonly<Record<string, ReadonlyArray<NormalizedBox>>>} */ (boxesById)[rec.config.id];
      if (!Array.isArray(rawBoxes) || rawBoxes.length === 0) continue;
      const meta = {score: 1, detector: rec.config.detector, updatedAt: now};
      const seeded = rawBoxes
        .map((c) => normalizeBox(c))
        .filter((b) => b !== null)
        .map((b) => buildTrackedInstance(rec.config, /** @type {NormalizedBox} */ (b), meta));
      if (seeded.length > 0) {
        rec.instances = seeded;
        rec.status = MASK_BOX_STATUSES.LOCKED;
        rec.missCount = 0;
        changed = true;
      }
    }
    if (changed) this._rebuildActiveMasksCache();
    return changed;
  }

  /**
   * Writes serialized JSON through the injected box store, logging a warning if the store rejects.
   *
   * @param {string} targetFile - Destination cache path.
   * @param {string} payload - Serialized JSON string.
   * @returns {Promise<void>}
   */
  async _writePersistedPayload(targetFile, payload) {
    try {
      await this._store.writeAtomic(targetFile, payload);
    } catch (err) {
      log.warn(this._camConfig, 'failed to persist privacy mask cache: ' + formatErrorMessage(err));
    }
  }

  /**
   * Rebuilds the cached frozen active-mask array and `hasActiveCovers` flag whenever runtime records mutate.
   */
  _rebuildActiveMasksCache() {
    const snapshot = buildActiveMasksSnapshot(this._records);
    this._activeMasksCache = snapshot.activeMasks;
    this._hasActiveCovers = snapshot.hasActiveCovers;
  }

  /**
   * Dispatches all detector groups for one probe pass, memoizing `scene_shift` across sibling groups.
   *
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} isIr - Whether `yuvFrame` is monochrome IR.
   * @returns {Promise<Array<{
   *   records: MaskRuntimeRecord[],
   *   result: MaskLocateResult|null,
   *   holdOnly: boolean,
   *   rebaseShiftBackend: MaskLocatorBackend|null,
   * }>>}
   */
  async _dispatchProbeGroups(yuvFrame, now, isIr) {
    const dims = {width: this._width, height: this._height};
    const lockedMap = this._buildLockedBoxesMap();
    const shiftMasks = this._collectSceneShiftMasks();
    /** @type {MaskLocateResult|null|undefined} */
    let cachedShiftResult;
    const settled = [];
    for (const [detectorName, records] of this._groupRecordsByDetector()) {
      const req = Object.freeze({
        cameraName: this._cameraName,
        frame: yuvFrame,
        width: this._width,
        height: this._height,
        masks: Object.freeze(records.map((r) => r.config)),
        lockedBoxes: lockedMap,
        now,
      });
      const dispatched = await dispatchDetectorGroup(detectorName, records, {
        isIr,
        tracking: this._tracking,
        dims,
        req,
        resolveLocator: (name) => this._resolveLocator(name),
        invokeLocator: async (backend, r) => {
          if (backend.name !== MASK_DETECTORS.SCENE_SHIFT || shiftMasks.length === 0) {
            return this._invokeLocatorSafely(backend, r);
          }
          if (cachedShiftResult === undefined) {
            const effReq = shiftMasks.length > r.masks.length ? Object.freeze({...r, masks: shiftMasks}) : r;
            cachedShiftResult = await this._invokeLocatorSafely(backend, effReq);
          }
          return cachedShiftResult;
        },
        filterFn: (det, cfg) => matchesMaskCriteria(det, cfg, dims),
        warnMissing: (name) => log.warn(this._camConfig, 'no mask locator registered for detector "' + name + '"'),
      });
      settled.push({records, ...dispatched});
    }
    return settled;
  }

  /**
   * Applies detections and collects candidates across all settled detector groups for one probe pass.
   *
   * @param {Array<{
   *   records: MaskRuntimeRecord[],
   *   result: MaskLocateResult|null,
   *   holdOnly: boolean,
   *   rebaseShiftBackend: MaskLocatorBackend|null,
   * }>} settledGroups - Dispatched group results.
   * @param {{ poseChanged: boolean, now: number, isIr: boolean }} ctx - Probe context.
   * @returns {{
   *   boxesChanged: boolean,
   *   anyApplied: boolean,
   *   firstError: string,
   *   rebaseTargets: Array<{ backend: MaskLocatorBackend, records: MaskRuntimeRecord[] }>,
   *   mergedTopScores: Record<string, number>,
   *   hasTopScores: boolean,
   *   nextCandidates: CandidatePrivacyMask[],
   * }}
   */
  _applySettledProbeGroups(settledGroups, ctx) {
    /** @type {{
     *   boxesChanged: boolean,
     *   anyApplied: boolean,
     *   firstError: string,
     *   rebaseTargets: Array<{ backend: MaskLocatorBackend, records: MaskRuntimeRecord[] }>,
     *   mergedTopScores: Record<string, number>,
     *   hasTopScores: boolean,
     *   nextCandidates: CandidatePrivacyMask[],
     * }} */
    const out = {
      boxesChanged: false,
      anyApplied: false,
      firstError: '',
      rebaseTargets: [],
      mergedTopScores: {},
      hasTopScores: false,
      nextCandidates: [],
    };
    for (const group of settledGroups) {
      if (group.holdOnly) {
        out.anyApplied = true;
        continue;
      }
      if (!group.result || !group.result.ok) {
        out.firstError = out.firstError || extractLocatorError(group.result);
        continue;
      }
      out.anyApplied = true;
      out.hasTopScores = mergeTopScores(out.mergedTopScores, group.result.topScores) || out.hasTopScores;
      const outcome = this._applyGroupDetections(group.records, group.result.detections, ctx);
      out.boxesChanged = out.boxesChanged || outcome.boxesChanged;
      if (group.rebaseShiftBackend && outcome.matchedCount > 0) {
        out.rebaseTargets.push({backend: group.rebaseShiftBackend, records: group.records});
      }
      this._collectGroupCandidates(group.records, group.result.candidates, {out: out.nextCandidates, isIr: ctx.isIr});
    }
    return out;
  }

  /**
   * Collects all configured masks on this camera that participate in `scene_shift` background registration.
   *
   * @returns {ReadonlyArray<PrivacyMaskConfig>}
   */
  _collectSceneShiftMasks() {
    const irShift = this._tracking.irMode === MASK_IR_MODES.SCENE_SHIFT;
    return Object.freeze(this._masks.filter((mask) => isShiftCapableMask(mask, irShift)));
  }

  /**
   * Rebases a `scene_shift` (or fallback-delegating `http`) Sobel-edge reference after confirmed accepted detections,
   * preserving shift-capable sibling masks and using only tracker-accepted `lockedBoxes`.
   *
   * @param {{ backend: MaskLocatorBackend, records: MaskRuntimeRecord[] }} target - Backend and confirmed records.
   * @param {Uint8Array} yuvFrame - Clean raw YUV420p frame buffer.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  _rebaseHybridShiftReference(target, yuvFrame, now) {
    const backend = target && target.backend;
    if (!backend || typeof backend.rebaseReference !== 'function') return;
    backend.rebaseReference(
      this._cameraName,
      Object.freeze({
        cameraName: this._cameraName,
        frame: yuvFrame,
        width: this._width,
        height: this._height,
        masks: collectRebaseMasks(this._collectSceneShiftMasks(), target.records),
        lockedBoxes: this._buildLockedBoxesMap(),
        now,
      })
    );
  }

  /**
   * Collects sub-threshold candidate preview boxes for mask records that currently have no locked match.
   *
   * @param {MaskRuntimeRecord[]} records - Runtime records sharing one detector.
   * @param {ReadonlyArray<MaskDetection>|undefined} candidates - Sub-threshold locator candidates.
   * @param {{ out: CandidatePrivacyMask[], isIr: boolean }} ctx - Destination list and IR flag.
   */
  _collectGroupCandidates(records, candidates, ctx) {
    if (!candidates || candidates.length === 0) return;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.status === MASK_BOX_STATUSES.LOCKED && rec.instances.length > 0) continue;
      const minConfidence = resolveEffectiveMinConfidence(rec.config, this._tracking, ctx.isIr);
      const cand = pickCandidateForMask(rec, candidates, {width: this._width, height: this._height, minConfidence});
      if (cand) ctx.out.push(cand);
    }
  }

  /**
   * Emits a single one-time INFO log when dynamic background probing starts for this camera.
   */
  _logBackgroundProbingOnce() {
    if (this._bgProbingLogged || !this.hasDynamicMasks()) return;
    this._bgProbingLogged = true;
    log.info(
      this._camConfig,
      'background privacy-mask probing started (interval=' +
        formatMaskProbeInterval(this._tracking.probeIntervalMs) +
        ', settle=' +
        formatMaskDuration(this._tracking.settleMs) +
        ')'
    );
  }

  /**
   * Logs immediate lifecycle updates when a mask locks, re-acquires, or changes coordinates.
   *
   * @param {MaskRuntimeRecord} rec - Matched runtime record.
   * @param {string} prevStatus - Prior status before this probe.
   * @param {{ updated: boolean, score: number }} info - Match update flag and top score.
   */
  _logMaskMatch(rec, prevStatus, info) {
    const detail = ' (' + rec.config.detector + ', score=' + info.score.toFixed(SCORE_LOG_DECIMALS) + ')';
    if (prevStatus === MASK_BOX_STATUSES.CLEARED) {
      log.info(this._camConfig, 'privacy mask "' + rec.config.id + '" re-acquired' + detail);
    } else if (prevStatus !== MASK_BOX_STATUSES.LOCKED) {
      log.info(this._camConfig, 'privacy mask "' + rec.config.id + '" locked' + detail);
    } else if (info.updated) {
      log.debug(this._camConfig, 'privacy mask "' + rec.config.id + '" updated' + detail);
    }
  }

  /**
   * Returns true when any configured mask record is currently in `grace` awaiting miss confirmation.
   *
   * @returns {boolean}
   */
  _hasRecordsInGrace() {
    for (let i = 0; i < this._records.length; i++) {
      if (this._records[i].status === MASK_BOX_STATUSES.GRACE) return true;
    }
    return false;
  }

  /**
   * Populates `this._activeBoxScratch` in-place with active cover boxes for zero-alloc scene-gate exclusion.
   */
  _fillActiveBoxScratch() {
    this._activeBoxScratch.length = 0;
    for (let i = 0; i < this._records.length; i++) {
      const instances = this._records[i].instances;
      for (let j = 0; j < instances.length; j++) {
        this._activeBoxScratch.push(instances[j].coverBox);
      }
    }
  }

  /**
   * Resolves a pluggable locator backend by detector name.
   *
   * @param {string} detectorName - Detector identifier (`static`, `scene_shift`, `onnx`, ...).
   * @returns {MaskLocatorBackend|undefined}
   */
  _resolveLocator(detectorName) {
    if (!this._locators) return undefined;
    if (typeof (/** @type {MaskLocatorLookup} */ (this._locators).get) === 'function') {
      return /** @type {MaskLocatorLookup} */ (this._locators).get(detectorName);
    }
    const map = /** @type {Readonly<Record<string, MaskLocatorBackend>>} */ (this._locators);
    return Object.hasOwn(map, detectorName) ? map[detectorName] : undefined;
  }

  /**
   * Pre-warms every distinct dynamic locator backend registered for this camera when `MOVING` starts,
   * skipping `onnx` on monochrome IR frames when `ir_mode` is `"hold"` or `"scene_shift"`.
   *
   * @param {Uint8Array} [yuvFrame] - Clean raw YUV420p frame that triggered `MOVING`.
   */
  _prewarmLocators(yuvFrame) {
    const skipOnnxForIr =
      Boolean(yuvFrame) &&
      (this._tracking.irMode === MASK_IR_MODES.HOLD || this._tracking.irMode === MASK_IR_MODES.SCENE_SHIFT) &&
      isMonochromeIrFrame(/** @type {Uint8Array} */ (yuvFrame), this._width, this._height);
    /** @type {Set<string>} */
    const seen = new Set();
    for (const mask of this._masks) {
      if (!isDynamicMask(mask)) {
        continue;
      }
      const targetName = mask.detector === MASK_DETECTORS.HYBRID ? MASK_DETECTORS.ONNX : mask.detector;
      if (skipOnnxForIr && targetName === MASK_DETECTORS.ONNX) {
        continue;
      }
      if (seen.has(targetName)) {
        continue;
      }
      seen.add(targetName);
      const backend = this._resolveLocator(targetName);
      if (backend && typeof backend.prewarm === 'function') {
        backend.prewarm();
      }
    }
  }

  /**
   * Groups runtime mask records by their configured detector name.
   *
   * @returns {Map<string, MaskRuntimeRecord[]>}
   */
  _groupRecordsByDetector() {
    /** @type {Map<string, MaskRuntimeRecord[]>} */
    const groups = new Map();
    for (const rec of this._records) {
      const list = groups.get(rec.config.detector);
      if (list) {
        list.push(rec);
      } else {
        groups.set(rec.config.detector, [rec]);
      }
    }
    return groups;
  }

  /**
   * Snapshots currently locked (or grace-held) raw boxes per mask ID to pass to locator backends,
   * excluding `PROVISIONAL` / `UNINITIALIZED` entries so cold starts honor `approx_box` cleanly.
   *
   * @returns {ReadonlyMap<string, ReadonlyArray<NormalizedBox>>}
   */
  _buildLockedBoxesMap() {
    /** @type {Map<string, ReadonlyArray<NormalizedBox>>} */
    const map = new Map();
    for (const rec of this._records) {
      if (
        (rec.status !== MASK_BOX_STATUSES.LOCKED && rec.status !== MASK_BOX_STATUSES.GRACE) ||
        rec.instances.length === 0
      ) {
        continue;
      }
      map.set(rec.config.id, Object.freeze(rec.instances.map((inst) => inst.box)));
    }
    return map;
  }

  /**
   * Invokes a locator backend inside a guarded try/catch so errors never crash the tracker or clear held boxes.
   *
   * @param {MaskLocatorBackend} backend - Registered locator backend.
   * @param {MaskLocateRequest} req - Frozen locate request.
   * @returns {Promise<MaskLocateResult|null>}
   */
  async _invokeLocatorSafely(backend, req) {
    try {
      return await backend.locate(req);
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      log.warn(this._camConfig, 'mask locator "' + backend.name + '" failed: ' + errMsg);
      return Object.freeze({
        detector: backend.name,
        detections: Object.freeze([]),
        durationMs: 0,
        ok: false,
        error: errMsg,
      });
    }
  }

  /**
   * Applies matched detections for one detector group with EMA/deadband updates and dark-IR miss grace.
   *
   * @param {MaskRuntimeRecord[]} records - Runtime records sharing one detector.
   * @param {ReadonlyArray<MaskDetection>} detections - Detections returned by the detector.
   * @param {{ poseChanged: boolean, now: number, isIr?: boolean }} ctx - Probe context.
   * @returns {{ boxesChanged: boolean, matchedCount: number }}
   */
  _applyGroupDetections(records, detections, ctx) {
    let boxesChanged = false;
    let matchedCount = 0;

    for (const rec of records) {
      const prevStatus = rec.status;
      const prevBoxes = rec.instances.map((inst) => inst.box);
      const minConfidence = resolveEffectiveMinConfidence(rec.config, this._tracking, Boolean(ctx.isIr));
      const matchOpts = {width: this._width, height: this._height, minConfidence};
      const eligible = detections.filter((det) => matchesMaskCriteria(det, rec.config, matchOpts));
      const matches = matchDetectionsForMask(rec.config, eligible, prevBoxes);
      if (matches.length > 0) {
        const updated = this._updateRecordInstances(rec, matches, ctx);
        boxesChanged = boxesChanged || updated;
        matchedCount += 1;
        rec.status = MASK_BOX_STATUSES.LOCKED;
        rec.missCount = 0;
        this._logMaskMatch(rec, prevStatus, {updated, score: matches[0].detection.score});
        continue;
      }
      if (rec.config.detector === MASK_DETECTORS.STATIC || rec.instances.length === 0) {
        continue;
      }
      if (!ctx.poseChanged) {
        // Dark-IR resilience: background pose is unchanged, so hold existing locked/provisional boxes.
        continue;
      }
      rec.missCount += 1;
      if (rec.missCount >= this._tracking.missThreshold) {
        rec.instances = [];
        rec.status = MASK_BOX_STATUSES.CLEARED;
        boxesChanged = true;
        log.info(
          this._camConfig,
          'privacy mask "' + rec.config.id + '" cleared after ' + String(rec.missCount) + ' misses'
        );
      } else {
        rec.status = MASK_BOX_STATUSES.GRACE;
        log.debug(
          this._camConfig,
          'privacy mask "' +
            rec.config.id +
            '" missed (' +
            String(rec.missCount) +
            '/' +
            String(this._tracking.missThreshold) +
            ')'
        );
      }
    }
    return {boxesChanged, matchedCount};
  }

  /**
   * Updates `rec.instances` from `matches` applying deadband, EMA smoothing, or post-pan snap, returning
   * `true` when any tracked box changed or transitioned from provisional/uninitialized to locked.
   *
   * @param {MaskRuntimeRecord} rec - Target runtime mask record.
   * @param {ReadonlyArray<MatchedDetection>} matches - Matched detections for this mask.
   * @param {{ poseChanged: boolean, now: number }} ctx - Probe context.
   * @returns {boolean}
   */
  _updateRecordInstances(rec, matches, ctx) {
    const wasLocked = rec.status === MASK_BOX_STATUSES.LOCKED;
    const hadLockedShape = wasLocked || rec.status === MASK_BOX_STATUSES.GRACE;
    let changed = !wasLocked || rec.instances.length !== matches.length;
    /** @type {TrackedBoxInstance[]} */
    const nextInstances = [];

    for (const match of matches) {
      const det = match.detection;
      const prevInst = match.prevIndex >= 0 ? rec.instances[match.prevIndex] : null;
      let nextBox = det.box;
      if (prevInst && wasLocked) {
        const edgeDelta = computeMaxEdgeDelta(prevInst.box, det.box);
        const iou = computeBoxIoU(prevInst.box, det.box);
        if (edgeDelta < BOX_DEADBAND_EDGE_DELTA && iou >= BOX_DEADBAND_IOU) {
          nextInstances.push({
            ...prevInst,
            score: det.score,
            detector: det.detector || rec.config.detector,
            updatedAt: ctx.now,
          });
          continue;
        } else if (ctx.poseChanged || edgeDelta >= BOX_SNAP_EDGE_DELTA) {
          nextBox = det.box;
          changed = true;
        } else {
          nextBox = blendBoxEma(prevInst.box, det.box, BOX_EMA_ALPHA);
          changed = true;
        }
      } else {
        changed = true;
      }
      nextInstances.push(
        buildTrackedInstance(rec.config, nextBox, {
          score: det.score,
          detector: det.detector || rec.config.detector,
          updatedAt: ctx.now,
          prevInstance: prevInst && hadLockedShape ? prevInst : null,
        })
      );
    }
    rec.instances = nextInstances;
    return changed;
  }
}

module.exports = {
  MASK_TRACKER_STATES,
  ALLOWED_MASK_TRACKER_TRANSITIONS,
  MASK_BOX_STATUSES,
  MASK_OUTAGE_RETRY_INTERVAL_MS,
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
  canTransitionMaskTracker,
  computeBoxIoU,
  computeMaxEdgeDelta,
  SceneChangeGate,
  PrivacyMaskTracker,
};
