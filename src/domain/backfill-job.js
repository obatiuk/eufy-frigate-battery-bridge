// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * BackfillJob domain model encapsulating missed-event clip requests, HomeBase
 * database record parsing (.zxvideo / crop_local_path), and time-window matching.
 */
'use strict';

const {DEFAULT_EVENT_PRIORITY} = require('../config');
const {log} = require('../logger');
const DEFAULT_BACKFILL_MAX_AGE_MS = 300000;
const BACKFILL_MATCH_LOOKBACK_MS = 45000;
const BACKFILL_PREROLL_GUARD_MS = 10000;
const BACKFILL_MATCH_LOOKAHEAD_MS = 180000;
const BACKFILL_MAX_QUERY_ATTEMPTS = 10;
const BACKFILL_POST_CLEAR_SETTLE_MS = 4000;
const BACKFILL_RECORDING_WAIT_CAP_MS = 35000;
const BACKFILL_MAX_TOTAL_RECORDING_WAIT_MS = 124000;
const INITIAL_COMPANION_ACTIVITY_WINDOW_MS = 5000;
const DEFAULT_MIN_EVENT_AGE_MS = 8000;
const BACKFILL_FOLLOWUP_ACTIVITY_MS = 15000;
const BACKFILL_DATE_WINDOW_MS = 86400000;
const TEST_BACKFILL_OFFSET_MS = 10000;
const TEST_BACKFILL_PRIORITY = 9999;
const MS_PER_SECOND = 1000;
const EPOCH_MS_THRESHOLD = 100000000000;
const NUMERIC_TIMESTAMP_REGEX = /^\d+(?:\.\d+)?$/;
const STORAGE_PATH_TIMESTAMP_REGEX = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/;
const CROP_LOCAL_PATH_REGEX = /^(.*\/(\d{14}))\/[^/]+$/;
const PATH_SEPARATOR = '/';
const ZXVIDEO_EXTENSION = '.zxvideo';

/**
 * Frozen key-alias lookup tuples across HomeBase local database query schemas.
 */
const RECORD_KEY_SPECS = Object.freeze({
  DEVICE_SN: Object.freeze(['device_sn', 'deviceSN', 'deviceSerial', 'serialNumber']),
  STORAGE_PATH: Object.freeze(['storage_path', 'storagePath', 'local_path', 'localPath']),
  CROP_PATH: Object.freeze(['crop_local_path', 'cropLocalPath', 'thumb_path']),
  CIPHER_ID: Object.freeze(['cipher_id', 'cipherId']),
  START_TIME: Object.freeze(['start_time', 'startTime', 'create_time', 'createTime']),
});

/**
 * Enumerates the finite states of a BackfillJob lifecycle from initial trigger to completion or expiry.
 *
 * @readonly
 * @enum {string}
 */
const BACKFILL_STATES = Object.freeze({
  RECORDING: 'recording',
  SETTLING: 'settling',
  READY_TO_QUERY: 'ready_to_query',
  MATCHED: 'matched',
  DOWNLOADING: 'downloading',
  COMPLETED: 'completed',
  EXPIRED: 'expired',
});

/** @type {ReadonlySet<string>} */
const PRE_DOWNLOAD_BACKFILL_STATES = Object.freeze(
  new Set([
    BACKFILL_STATES.RECORDING,
    BACKFILL_STATES.SETTLING,
    BACKFILL_STATES.READY_TO_QUERY,
    BACKFILL_STATES.MATCHED,
  ])
);

/** @type {ReadonlySet<string>} */
const TERMINAL_BACKFILL_STATES = Object.freeze(new Set([BACKFILL_STATES.COMPLETED, BACKFILL_STATES.EXPIRED]));

/**
 * Validated transition map for the BackfillJob finite state machine.
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_BACKFILL_TRANSITIONS = Object.freeze({
  [BACKFILL_STATES.RECORDING]: Object.freeze(
    new Set([
      BACKFILL_STATES.RECORDING,
      BACKFILL_STATES.SETTLING,
      BACKFILL_STATES.READY_TO_QUERY,
      BACKFILL_STATES.MATCHED,
      BACKFILL_STATES.EXPIRED,
    ])
  ),
  [BACKFILL_STATES.SETTLING]: Object.freeze(
    new Set([
      BACKFILL_STATES.RECORDING,
      BACKFILL_STATES.SETTLING,
      BACKFILL_STATES.READY_TO_QUERY,
      BACKFILL_STATES.MATCHED,
      BACKFILL_STATES.EXPIRED,
    ])
  ),
  [BACKFILL_STATES.READY_TO_QUERY]: Object.freeze(
    new Set([BACKFILL_STATES.READY_TO_QUERY, BACKFILL_STATES.MATCHED, BACKFILL_STATES.EXPIRED])
  ),
  [BACKFILL_STATES.MATCHED]: Object.freeze(
    new Set([BACKFILL_STATES.MATCHED, BACKFILL_STATES.DOWNLOADING, BACKFILL_STATES.EXPIRED])
  ),
  [BACKFILL_STATES.DOWNLOADING]: Object.freeze(
    new Set([
      BACKFILL_STATES.DOWNLOADING,
      BACKFILL_STATES.MATCHED,
      BACKFILL_STATES.READY_TO_QUERY,
      BACKFILL_STATES.COMPLETED,
      BACKFILL_STATES.EXPIRED,
    ])
  ),
  [BACKFILL_STATES.COMPLETED]: Object.freeze(new Set([BACKFILL_STATES.COMPLETED])),
  [BACKFILL_STATES.EXPIRED]: Object.freeze(new Set([BACKFILL_STATES.EXPIRED])),
});

/**
 * Returns true if transitioning a BackfillJob from fromState to toState is permitted by the FSM.
 *
 * @param {string} fromState - Current BackfillJob state.
 * @param {string} toState - Target BackfillJob state.
 * @returns {boolean}
 */
function canTransitionBackfill(fromState, toState) {
  const allowed = ALLOWED_BACKFILL_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

/**
 * @typedef {Readonly<{
 *   devSn: string,
 *   storagePath: string,
 *   cipherId: number,
 *   clipMs: number,
 * }>} DatabaseClipCandidate
 */

/**
 * Parses the recording timestamp (ms) from a HomeBase database record's start_time or storage_path.
 *
 * @param {unknown} startVal - ISO string or numeric epoch timestamp from the database record.
 * @param {string} storagePath - HomeBase internal storage path containing YYYYMMDDHHMMSS.
 * @returns {number}
 */
function parseClipTimestampMs(startVal, storagePath) {
  if (typeof startVal === 'number' && Number.isFinite(startVal) && startVal > 0) {
    return startVal < EPOCH_MS_THRESHOLD ? Math.round(startVal * MS_PER_SECOND) : Math.round(startVal);
  }
  const trimmedStart = typeof startVal === 'string' ? startVal.trim() : '';
  if (trimmedStart && NUMERIC_TIMESTAMP_REGEX.test(trimmedStart)) {
    const numTs = Number(trimmedStart);
    if (Number.isFinite(numTs) && numTs > 0) {
      return numTs < EPOCH_MS_THRESHOLD ? Math.round(numTs * MS_PER_SECOND) : Math.round(numTs);
    }
  }
  const parsedDirect = trimmedStart ? Date.parse(trimmedStart) : 0;
  if (parsedDirect > 0 && !Number.isNaN(parsedDirect)) {
    return parsedDirect;
  }
  const tm = STORAGE_PATH_TIMESTAMP_REGEX.exec(String(storagePath || ''));
  if (!tm) {
    return 0;
  }
  return new Date(
    Number(tm[1]),
    Number(tm[2]) - 1,
    Number(tm[3]),
    Number(tm[4]),
    Number(tm[5]),
    Number(tm[6])
  ).getTime();
}

/**
 * Unwraps an inner `record` dictionary when present on a HomeBase database row, or returns null.
 *
 * @param {unknown} item - Raw row from station database query response.
 * @returns {Record<string, unknown>|null}
 */
function unwrapDatabaseRecord(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return null;
  }
  const obj = /** @type {Record<string, unknown>} */ (item);
  return obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
    ? /** @type {Record<string, unknown>} */ (obj.record)
    : obj;
}

/**
 * Returns the first truthy property value across `keys` on `record`, or `''` when none match.
 *
 * @param {Record<string, unknown>} record - Unwrapped HomeBase database record.
 * @param {ReadonlyArray<string>} keys - Ordered candidate property names.
 * @returns {unknown}
 */
function pickFirstTruthyValue(record, keys) {
  for (const key of keys) {
    if (record[key]) {
      return record[key];
    }
  }
  return '';
}

/**
 * Returns `Number(record[key])` for the first defined non-null key in `keys`, or `fallback`.
 *
 * @param {Record<string, unknown>} record - Unwrapped HomeBase database record.
 * @param {ReadonlyArray<string>} keys - Ordered candidate property names.
 * @param {number} [fallback=0] - Fallback numeric value.
 * @returns {number}
 */
function pickFirstDefinedNumber(record, keys, fallback = 0) {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) {
      return Number(record[key]);
    }
  }
  return fallback;
}

/**
 * Synthesizes a `.zxvideo` path from a `crop_local_path` / `thumb_path` directory when `storage_path` is omitted.
 *
 * @param {unknown} cropPath - Candidate thumbnail path on the record.
 * @returns {string}
 */
function synthesizeStoragePathFromCrop(cropPath) {
  if (!cropPath) {
    return '';
  }
  const match = CROP_LOCAL_PATH_REGEX.exec(String(cropPath));
  return match ? match[1] + PATH_SEPARATOR + match[2] + ZXVIDEO_EXTENSION : '';
}

/**
 * Extracts a normalized clip candidate { devSn, storagePath, cipherId, clipMs } from a raw
 * HomeBase database query row, or returns null if the row is incomplete.
 *
 * @param {unknown} item - Raw row from station database query response.
 * @returns {DatabaseClipCandidate|null}
 */
function extractDatabaseRecordCandidate(item) {
  const rec = unwrapDatabaseRecord(item);
  if (!rec) {
    return null;
  }
  const devSn = String(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.DEVICE_SN));
  if (!devSn) {
    return null;
  }
  const storagePath =
    String(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.STORAGE_PATH)) ||
    synthesizeStoragePathFromCrop(pickFirstTruthyValue(rec, RECORD_KEY_SPECS.CROP_PATH));
  if (!storagePath) {
    return null;
  }
  const cipherId = pickFirstDefinedNumber(rec, RECORD_KEY_SPECS.CIPHER_ID, 0);
  const startVal = pickFirstTruthyValue(rec, RECORD_KEY_SPECS.START_TIME);
  const clipMs = parseClipTimestampMs(startVal, storagePath);

  return Object.freeze({devSn, storagePath, cipherId, clipMs});
}

/**
 * Domain model representing a pending missed-event clip backfill request on a HomeBase camera,
 * governed by a strict finite state machine (BACKFILL_STATES).
 */
class BackfillJob {
  /**
   * @param {{
   *   name?: string,
   *   cameraName?: string,
   *   at?: number,
   *   lastActivityAt?: number,
   *   event?: string,
   *   personName?: string,
   *   reason?: string,
   *   priority?: number,
   *   attempts?: number,
   *   ignoreTimeWindow?: boolean,
   *   recordingActive?: boolean,
   *   clearedAt?: number,
   *   followUpQueried?: boolean,
   *   activeEvents?: string[],
   * } & Record<string, unknown>} [opts={}] - Backfill job parameters.
   */
  constructor(opts = {}) {
    this.name = String(opts.name || opts.cameraName || 'backfill');
    this.at = typeof opts.at === 'number' ? opts.at : Date.now();
    this.lastActivityAt = typeof opts.lastActivityAt === 'number' ? opts.lastActivityAt : this.at;
    this.event = opts.event ? String(opts.event) : 'motion detected';
    this.personName = opts.personName ? String(opts.personName) : '';
    this.reason = opts.reason ? String(opts.reason) : this.event;
    this.priority = typeof opts.priority === 'number' ? opts.priority : DEFAULT_EVENT_PRIORITY;
    this.attempts = typeof opts.attempts === 'number' ? opts.attempts : 0;
    this.ignoreTimeWindow = Boolean(opts.ignoreTimeWindow);
    this.recordingActive = opts.recordingActive !== undefined ? Boolean(opts.recordingActive) : !this.ignoreTimeWindow;
    this.clearedAt = typeof opts.clearedAt === 'number' ? opts.clearedAt : 0;
    this.followUpQueried = Boolean(opts.followUpQueried);
    this.activeEvents = new Set(Array.isArray(opts.activeEvents) ? opts.activeEvents.map(String) : []);
    if (this.recordingActive && this.event && !this.ignoreTimeWindow) {
      this.activeEvents.add(String(this.event).toLowerCase());
    }
    /**
     * @type {Array<{
     *   storagePath: string,
     *   cipherId: number,
     *   clipMs: number,
     *   event: string,
     *   personName: string,
     *   reason: string
     * }>}
     */
    this.matchedClips = [];
    /** @type {string} */
    this.state = this.ignoreTimeWindow
      ? BACKFILL_STATES.READY_TO_QUERY
      : this.recordingActive
        ? BACKFILL_STATES.RECORDING
        : this.clearedAt > 0
          ? BACKFILL_STATES.SETTLING
          : BACKFILL_STATES.READY_TO_QUERY;
  }

  /**
   * Creates a high-priority synthetic BackfillJob for the SIGUSR1 test hook.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @param {string} [cameraName='backfill'] - Camera name for scoped logging.
   * @returns {BackfillJob}
   */
  static createSigUsr1TestJob(now = Date.now(), cameraName = 'backfill') {
    return new BackfillJob({
      name: cameraName,
      at: now - TEST_BACKFILL_OFFSET_MS,
      ignoreTimeWindow: true,
      event: 'motion detected',
      personName: '',
      reason: 'SIGUSR1 backfill test',
      priority: TEST_BACKFILL_PRIORITY,
      attempts: 0,
    });
  }

  /**
   * Evaluates whether the backfill settle or recording wait window has elapsed.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} minEventAgeMs - Fallback minimum event age in milliseconds.
   * @param {number} maxRecordingWaitMs - Maximum wait while recordingActive is true.
   * @returns {boolean}
   */
  hasElapsedQuerySettleWindow(now, minEventAgeMs, maxRecordingWaitMs) {
    if (this.isUrgentTest()) {
      return true;
    }
    if (!this.recordingActive && this.clearedAt > 0) {
      return now - this.clearedAt >= BACKFILL_POST_CLEAR_SETTLE_MS;
    }
    if (this.recordingActive) {
      const hasSubsequentRetrigger = (this.lastActivityAt || this.at) - this.at > INITIAL_COMPANION_ACTIVITY_WINDOW_MS;
      const refAt = hasSubsequentRetrigger ? this.lastActivityAt : this.at;
      return now - refAt >= maxRecordingWaitMs || now - this.at >= BACKFILL_MAX_TOTAL_RECORDING_WAIT_MS;
    }
    return now - this.at >= minEventAgeMs;
  }

  /**
   * Pure predicate returning true if enough time has elapsed (or Eufy reported all activity
   * cleared + 4s settle) to query the HomeBase local database for the recorded clip.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventAgeMs=DEFAULT_MIN_EVENT_AGE_MS] - Fallback minimum event age in milliseconds.
   * @param {number} [maxRecordingWaitMs] - Maximum wait while recordingActive is true.
   * @returns {boolean}
   */
  isReadyToQuery(now = Date.now(), minEventAgeMs = DEFAULT_MIN_EVENT_AGE_MS, maxRecordingWaitMs = undefined) {
    return this.hasElapsedQuerySettleWindow(
      now,
      minEventAgeMs,
      this.resolveMaxRecordingWaitMs(minEventAgeMs, maxRecordingWaitMs)
    );
  }

  /**
   * Pure predicate returning true if this backfill request is older than maxAgeMs (default 5 minutes).
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @param {number} [maxAgeMs=300000] - Maximum age in milliseconds.
   * @returns {boolean}
   */
  isExpired(now = Date.now(), maxAgeMs = DEFAULT_BACKFILL_MAX_AGE_MS) {
    return now - Math.max(this.at, this.lastActivityAt || this.at) > maxAgeMs;
  }

  /**
   * Returns true if this backfill job was triggered by SIGUSR1 and ignores event time windows.
   *
   * @returns {boolean}
   */
  isUrgentTest() {
    return Boolean(this.ignoreTimeWindow);
  }

  /**
   * Returns true while hardware clip recording is still active on this job.
   *
   * @returns {boolean}
   */
  isRecordingActive() {
    return Boolean(this.recordingActive);
  }

  /**
   * Returns true if a post-download split-clip follow-up query was scheduled on this job.
   *
   * @returns {boolean}
   */
  hasFollowUpQueried() {
    return Boolean(this.followUpQueried);
  }

  /**
   * Returns true if hardware recording is active and clipMs is at or after this job's trigger start.
   *
   * @param {number} clipMs - Candidate clip start timestamp in milliseconds.
   * @returns {boolean}
   */
  isRecordingNewerOrAt(clipMs) {
    return Boolean(this.recordingActive && clipMs >= this.at);
  }

  /**
   * Returns true when `clipMs` should be yielded to this newer queued job rather than claimed by `priorJob`,
   * protecting this job's recording and pre-roll clips while preserving `AT-16` split clips during `priorJob`'s span.
   *
   * @param {number} clipMs - Candidate clip start timestamp in milliseconds.
   * @param {BackfillJob} priorJob - Earlier pending or active job attempting to match the candidate.
   * @returns {boolean}
   */
  shouldClaimCandidateFrom(clipMs, priorJob) {
    if (clipMs <= 0) {
      return false;
    }
    if (this.isRecordingNewerOrAt(clipMs) || clipMs >= this.at) {
      return true;
    }
    const priorEnd = priorJob.getActivityEndAt();
    if (clipMs <= priorEnd || clipMs < this.at - BACKFILL_MATCH_LOOKBACK_MS) {
      return false;
    }
    const distToQueued = this.at - clipMs;
    const distToPrior = clipMs - priorEnd;
    return distToQueued <= distToPrior || distToQueued <= BACKFILL_PREROLL_GUARD_MS;
  }

  /**
   * Returns true once this job has matched a clip, started querying, or completed its post-clear settle window.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} [settleMs=BACKFILL_POST_CLEAR_SETTLE_MS] - Post-clear settle window in milliseconds.
   * @returns {boolean}
   */
  isSettledOrMatched(now, settleMs = BACKFILL_POST_CLEAR_SETTLE_MS) {
    return Boolean(
      this.state === BACKFILL_STATES.MATCHED ||
      this.attempts > 0 ||
      (!this.recordingActive && this.clearedAt > 0 && now - this.clearedAt >= settleMs)
    );
  }

  /**
   * Returns true if this job currently holds at least one matched clip waiting to be dequeued.
   *
   * @returns {boolean}
   */
  hasMatchedClips() {
    return this.matchedClips.length > 0;
  }

  /**
   * Returns true if storagePath is present in this job's matchedClips queue.
   *
   * @param {string} storagePath - HomeBase clip storage path.
   * @returns {boolean}
   */
  hasMatchedClipPath(storagePath) {
    return this.matchedClips.some((c) => c.storagePath === storagePath);
  }

  /**
   * Checks whether a parsed HomeBase clip candidate falls within this job's trigger time window.
   *
   * @param {{ devSn?: string, storagePath: string, cipherId?: number, clipMs: number }} candidate - Parsed candidate.
   * @param {Set<string>} downloadedPaths - Set of already downloaded storage paths.
   * @returns {boolean}
   */
  matchesCandidate(candidate, downloadedPaths) {
    const endRef = this.getActivityEndAt();
    return candidate && !downloadedPaths.has(candidate.storagePath)
      ? this.isUrgentTest() ||
          (candidate.clipMs > 0 &&
            candidate.clipMs >= this.at - BACKFILL_MATCH_LOOKBACK_MS &&
            candidate.clipMs <= endRef + BACKFILL_MATCH_LOOKAHEAD_MS)
      : false;
  }

  /**
   * Returns the explicit logger scope of this job: the camera name plus the current backfill state.
   *
   * @returns {Readonly<{ name: string, state: string }>}
   */
  getLogScope() {
    return Object.freeze({name: this.name, state: this.state});
  }

  /**
   * Validates and executes a state transition on this BackfillJob, logging accepted and refused
   * transitions at DEBUG level.
   *
   * @param {string} nextState - Target BACKFILL_STATES value.
   * @param {string} [reason=''] - Human-readable reason for the transition.
   * @returns {string} Resulting state.
   */
  transitionTo(nextState, reason = '') {
    const prevState = this.state;
    const suffix = reason ? ' (' + reason + ')' : '';
    if (!canTransitionBackfill(prevState, nextState)) {
      log.debug(this, 'refused backfill state: ' + prevState + ' -> ' + nextState + suffix);
      return prevState;
    }
    this.state = nextState;
    if (prevState && prevState !== nextState) {
      log.debug(this, 'backfill state: ' + prevState + ' -> ' + nextState + suffix);
    }
    return this.state;
  }

  /**
   * Upgrades this backfill job in-place when a higher- or equal-priority companion event
   * arrives during the same motion window while preserving the original start timestamp
   * and re-asserting active recording state when permitted by the FSM.
   *
   * @param {{
   *   event?: string,
   *   personName?: string,
   *   reason?: string,
   *   priority?: number,
   *   at?: number,
   *   now?: number,
   *   recordingActive?: boolean
   * }} opts - Companion event upgrade options.
   * @returns {boolean} True if event/priority or personName was upgraded.
   */
  upgradeEvent(opts) {
    if (typeof opts !== 'object' || opts === null) {
      throw new TypeError('BackfillJob.upgradeEvent requires an options object');
    }
    if (TERMINAL_BACKFILL_STATES.has(this.state)) {
      return false;
    }
    const evName = String(opts.event || this.event);
    const pName = String(opts.personName || '');
    const rsn = String(opts.reason || evName);
    const prio = Number(opts.priority ?? this.priority);
    const ts = Number(opts.at ?? opts.now ?? Date.now());
    const recActive = opts.recordingActive !== undefined ? Boolean(opts.recordingActive) : true;

    if (recActive && !this.ignoreTimeWindow && canTransitionBackfill(this.state, BACKFILL_STATES.RECORDING)) {
      this.lastActivityAt = Math.max(this.lastActivityAt || this.at, ts);
      const next = this.transitionTo(BACKFILL_STATES.RECORDING, 'companion event re-triggered recording');
      if (next === BACKFILL_STATES.RECORDING) {
        if (evName) {
          this.activeEvents.add(evName.toLowerCase());
        }
        this.recordingActive = true;
        this.clearedAt = 0;
      }
    }
    let changed = false;
    if (prio >= this.priority && (this.event !== evName || this.reason !== rsn || this.priority !== prio)) {
      this.event = evName;
      this.reason = rsn;
      this.priority = prio;
      changed = true;
    }
    if (pName && !this.personName) {
      this.personName = pName;
      changed = true;
    }
    return changed;
  }

  /**
   * Records that a Eufy trigger property reported state: false, marking the hardware clip
   * recording as completed (SETTLING) only once all active trigger properties have cleared.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {string} [eventName=''] - Eufy event property that cleared (clears all when omitted).
   * @returns {boolean} True if all active triggers have cleared and recording is now settling.
   */
  markRecordingCleared(now = Date.now(), eventName = '') {
    if (TERMINAL_BACKFILL_STATES.has(this.state)) {
      return false;
    }
    if (eventName) {
      this.activeEvents.delete(String(eventName).toLowerCase());
    } else {
      this.activeEvents.clear();
    }
    if (!this.recordingActive && this.clearedAt > 0) {
      return true;
    }
    this.lastActivityAt = Math.max(this.lastActivityAt || this.at, now);
    if (this.activeEvents.size > 0) {
      return false;
    }
    this.recordingActive = false;
    if (this.state === BACKFILL_STATES.RECORDING) {
      this.clearedAt = now;
      this.transitionTo(BACKFILL_STATES.SETTLING, 'all triggers cleared');
    } else if (this.clearedAt <= 0) {
      this.clearedAt = Math.max(1, now - BACKFILL_POST_CLEAR_SETTLE_MS);
    }
    return true;
  }

  /**
   * Resolves the effective maximum recording wait duration in milliseconds.
   *
   * @param {number} minEventAgeMs - Fallback minimum event age in milliseconds.
   * @param {number} [maxRecordingWaitMs] - Optional explicit maximum wait while recordingActive is true.
   * @returns {number}
   */
  resolveMaxRecordingWaitMs(minEventAgeMs, maxRecordingWaitMs) {
    return maxRecordingWaitMs !== undefined
      ? maxRecordingWaitMs
      : minEventAgeMs > DEFAULT_MIN_EVENT_AGE_MS
        ? minEventAgeMs
        : BACKFILL_RECORDING_WAIT_CAP_MS;
  }

  /**
   * Evaluates readiness via isReadyToQuery() and transitions RECORDING or SETTLING jobs to READY_TO_QUERY.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [minEventAgeMs=DEFAULT_MIN_EVENT_AGE_MS] - Fallback minimum event age in milliseconds.
   * @param {number} [maxRecordingWaitMs] - Maximum wait while recordingActive is true.
   * @returns {boolean}
   */
  markReadyToQueryIfSettled(
    now = Date.now(),
    minEventAgeMs = DEFAULT_MIN_EVENT_AGE_MS,
    maxRecordingWaitMs = undefined
  ) {
    const ready = this.isReadyToQuery(now, minEventAgeMs, maxRecordingWaitMs);
    if (ready && (this.state === BACKFILL_STATES.RECORDING || this.state === BACKFILL_STATES.SETTLING)) {
      this.transitionTo(BACKFILL_STATES.READY_TO_QUERY, 'settle window elapsed');
    }
    return ready;
  }

  /**
   * Evaluates expiry via isExpired() and transitions pre-terminal jobs to EXPIRED when maxAgeMs has elapsed.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp.
   * @param {number} [maxAgeMs=300000] - Maximum age in milliseconds.
   * @returns {boolean}
   */
  expireIfNeeded(now = Date.now(), maxAgeMs = DEFAULT_BACKFILL_MAX_AGE_MS) {
    const expired = this.isExpired(now, maxAgeMs);
    if (expired && canTransitionBackfill(this.state, BACKFILL_STATES.EXPIRED)) {
      this.transitionTo(BACKFILL_STATES.EXPIRED, 'max age exceeded');
    }
    return expired;
  }

  /**
   * Returns the effective priority score of this backfill job.
   *
   * @returns {number}
   */
  getPriority() {
    return this.priority;
  }

  /**
   * Returns the human-readable trigger reason of this backfill job.
   *
   * @returns {string}
   */
  getReason() {
    return this.reason;
  }

  /**
   * Returns the hardware detection event label on this backfill job.
   *
   * @returns {string}
   */
  getEvent() {
    return this.event;
  }

  /**
   * Returns the recognized person name attached to this backfill job ('' when none).
   *
   * @returns {string}
   */
  getPersonName() {
    return this.personName;
  }

  /**
   * Returns the initial trigger epoch timestamp in milliseconds.
   *
   * @returns {number}
   */
  getTriggerAt() {
    return this.at;
  }

  /**
   * Returns the epoch timestamp (ms) when all active triggers cleared (0 while still recording).
   *
   * @returns {number}
   */
  getClearedAt() {
    return this.clearedAt;
  }

  /**
   * Returns the latest known activity timestamp (initial trigger, companion trigger, or clear) of this job.
   *
   * @returns {number}
   */
  getActivityEndAt() {
    return Math.max(this.at, this.lastActivityAt || this.at, this.clearedAt || 0);
  }

  /**
   * Returns the current finite state machine state of this backfill job.
   *
   * @returns {string}
   */
  getState() {
    return this.state;
  }

  /**
   * Returns the number of HomeBase database query attempts made for this job.
   *
   * @returns {number}
   */
  getQueryAttempts() {
    return this.attempts;
  }

  /**
   * Finds and returns the matched clip descriptor for storagePath, or null if absent.
   *
   * @param {string} storagePath - HomeBase clip storage path.
   * @returns {Readonly<{
   *   storagePath: string,
   *   cipherId: number,
   *   clipMs: number,
   *   event: string,
   *   personName: string,
   *   reason: string
   * }>|null}
   */
  findMatchedClipByPath(storagePath) {
    return this.matchedClips.find((c) => c.storagePath === storagePath) || null;
  }

  /**
   * Returns the storage paths of all currently queued matched clips on this job.
   *
   * @returns {string[]}
   */
  getMatchedClipPaths() {
    return this.matchedClips.map((c) => c.storagePath);
  }

  /**
   * Dequeues the next matched clip (if any) and transitions this job into DOWNLOADING.
   *
   * @returns {Readonly<{
   *   storagePath: string,
   *   cipherId: number,
   *   clipMs: number,
   *   event: string,
   *   personName: string,
   *   reason: string
   * }>|null}
   */
  beginDownloadFromQueue() {
    if (this.matchedClips.length > 0) {
      return this.shiftNextClipForDownload();
    }
    if (this.state !== BACKFILL_STATES.MATCHED && this.state !== BACKFILL_STATES.DOWNLOADING) {
      this.transitionTo(BACKFILL_STATES.MATCHED, 'clip matched for download');
    }
    this.transitionTo(BACKFILL_STATES.DOWNLOADING, 'clip dequeued for download');
    return null;
  }

  /**
   * Transitions an interrupted DOWNLOADING job back to MATCHED when re-queuing a failed clip attempt.
   */
  requeueAfterFailedDownload() {
    this.transitionTo(BACKFILL_STATES.MATCHED, 're-queued after failed download');
  }

  /**
   * Increments the HomeBase database query attempt counter and returns true if this job
   * is still within maxAttempts.
   *
   * @param {number} [maxAttempts=BACKFILL_MAX_QUERY_ATTEMPTS] - Maximum allowed database query attempts.
   * @returns {boolean} True if the query attempt is allowed, false if exhausted.
   */
  consumeQueryAttempt(maxAttempts = BACKFILL_MAX_QUERY_ATTEMPTS) {
    this.attempts += 1;
    const allowed = this.attempts <= maxAttempts;
    if (!allowed && canTransitionBackfill(this.state, BACKFILL_STATES.EXPIRED)) {
      this.transitionTo(BACKFILL_STATES.EXPIRED, 'max query attempts exhausted');
    }
    return allowed;
  }

  /**
   * Creates an immutable matched clip descriptor ready for device.start_download and transitions to MATCHED.
   *
   * @param {{ devSn?: string, storagePath: string, cipherId: number, clipMs?: number }} candidate - Matched candidate.
   * @returns {Readonly<{
   *   storagePath: string,
   *   cipherId: number,
   *   clipMs: number,
   *   event: string,
   *   personName: string,
   *   reason: string
   * }>}
   */
  toMatchedClip(candidate) {
    if (PRE_DOWNLOAD_BACKFILL_STATES.has(this.state)) {
      this.transitionTo(BACKFILL_STATES.MATCHED, 'candidate clip matched');
    }
    return Object.freeze({
      storagePath: candidate.storagePath,
      cipherId: candidate.cipherId,
      clipMs: candidate.clipMs || 0,
      event: this.event,
      personName: this.personName,
      reason: this.reason,
    });
  }

  /**
   * Matches and enqueues a candidate clip in chronological order inside this job's matchedClips queue.
   *
   * @param {{ devSn?: string, storagePath: string, cipherId: number, clipMs: number }} candidate - Database candidate.
   * @param {Set<string>} downloadedPaths - Set of already downloaded storage paths.
   * @returns {boolean} True if the candidate matched and was enqueued.
   */
  enqueueMatchedCandidate(candidate, downloadedPaths) {
    if (!this.matchesCandidate(candidate, downloadedPaths)) {
      return false;
    }
    if (this.matchedClips.some((c) => c.storagePath === candidate.storagePath)) {
      return false;
    }
    if (this.isUrgentTest() && this.matchedClips.length > 0) {
      return false;
    }
    this.matchedClips.push(this.toMatchedClip(candidate));
    if (this.followUpQueried && candidate.clipMs > 0) {
      this.followUpQueried = false;
    }
    if (this.matchedClips.length > 1) {
      this.matchedClips.sort((a, b) => (a.clipMs || 0) - (b.clipMs || 0));
    }
    return true;
  }

  /**
   * Shifts the next matched clip for download and transitions the job state to DOWNLOADING.
   *
   * @returns {Readonly<{
   *   storagePath: string,
   *   cipherId: number,
   *   clipMs: number,
   *   event: string,
   *   personName: string,
   *   reason: string
   * }>|null}
   */
  shiftNextClipForDownload() {
    if (this.matchedClips.length === 0) {
      return null;
    }
    const nextClip = this.matchedClips.shift() || null;
    this.transitionTo(BACKFILL_STATES.DOWNLOADING, 'clip dequeued for download');
    return nextClip;
  }

  /**
   * Marks the current download as started or completed, transitioning to MATCHED if more clips remain
   * or COMPLETED if all matched clips have finished.
   *
   * @returns {string} Resulting state.
   */
  completeCurrentDownload() {
    if (this.matchedClips.length > 0) {
      return this.transitionTo(BACKFILL_STATES.MATCHED, 'remaining clips queued');
    }
    return this.transitionTo(BACKFILL_STATES.COMPLETED, 'all matched clips downloaded');
  }

  /**
   * Returns true if camera activity continued at least minSpanMs past the downloaded clip's
   * start timestamp and a follow-up database query has not yet been performed for split clips.
   *
   * @param {number} [lastClipMs=0] - Timestamp (ms) of the last downloaded clip.
   * @param {number} [minSpanMs=BACKFILL_FOLLOWUP_ACTIVITY_MS] - Minimum activity span to trigger follow-up.
   * @returns {boolean}
   */
  needsFollowUpClipQuery(lastClipMs = 0, minSpanMs = BACKFILL_FOLLOWUP_ACTIVITY_MS) {
    if (this.isUrgentTest() || this.followUpQueried) {
      return false;
    }
    const activityEnd = Math.max(this.lastActivityAt || 0, this.clearedAt || 0);
    const clipStartRef = Math.max(this.at || 0, lastClipMs || 0);
    return activityEnd - clipStartRef >= minSpanMs;
  }

  /**
   * Prepares this job for a post-download follow-up database query to catch split clips.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @param {number} [_maxAttempts=BACKFILL_MAX_QUERY_ATTEMPTS] - Maximum allowed query attempts.
   * @returns {boolean} True once transitioned to READY_TO_QUERY.
   */
  prepareFollowUpQuery(now = Date.now(), _maxAttempts = BACKFILL_MAX_QUERY_ATTEMPTS) {
    this.followUpQueried = true;
    this.recordingActive = false;
    if (this.clearedAt <= 0 || now - this.clearedAt < BACKFILL_POST_CLEAR_SETTLE_MS) {
      this.clearedAt = Math.max(1, now - BACKFILL_POST_CLEAR_SETTLE_MS);
    }
    this.attempts = 0;
    this.transitionTo(BACKFILL_STATES.READY_TO_QUERY, 'follow-up query scheduled');
    return true;
  }
}

/**
 * Formats a Date instance as a local YYYYMMDD string for HomeBase database_query_by_date RPCs.
 *
 * @param {Date} d - Date to format.
 * @returns {string}
 */
function formatLocalYmd(d) {
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

/**
 * Builds the +/- 24-hour local YYYYMMDD date range window around now for HomeBase clip lookups.
 *
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Readonly<{ startDate: string, endDate: string }>}
 */
function formatBackfillQueryDateRange(now = Date.now()) {
  return Object.freeze({
    startDate: formatLocalYmd(new Date(now - BACKFILL_DATE_WINDOW_MS)),
    endDate: formatLocalYmd(new Date(now + BACKFILL_DATE_WINDOW_MS)),
  });
}

/**
 * Returns true when candidate is non-null.
 *
 * @param {DatabaseClipCandidate|null} candidate - Extracted candidate or null.
 * @returns {candidate is DatabaseClipCandidate}
 */
function isPresentCandidate(candidate) {
  return candidate !== null;
}

/**
 * Parses a HomeBase "database query local" / "database query latest" station event into a debug
 * log line and newest-first candidate clip descriptors.
 *
 * @param {import('../services/eufy/ws-transport').EufyWsEventPayload} e - Station event payload from eufy-security-ws.
 * @returns {Readonly<{
 *   eventLog: string,
 *   candidates: DatabaseClipCandidate[],
 * }>}
 */
function parseDatabaseQueryEvent(e) {
  const rows = Array.isArray(e.data) ? e.data : [];
  const eventLog =
    'received HomeBase (' +
    (e.serialNumber || 'station') +
    ') event "' +
    e.event +
    '" (returnCode=' +
    (e.returnCode ?? 'n/a') +
    ', records=' +
    rows.length +
    ')';
  if (rows.length === 0) {
    return Object.freeze({eventLog, candidates: []});
  }
  const candidates = rows.map(extractDatabaseRecordCandidate).filter(isPresentCandidate);
  candidates.sort((a, b) => b.clipMs - a.clipMs);
  return Object.freeze({eventLog, candidates});
}

module.exports = {
  BACKFILL_STATES,
  ALLOWED_BACKFILL_TRANSITIONS,
  canTransitionBackfill,
  DEFAULT_BACKFILL_MAX_AGE_MS,
  BACKFILL_MAX_QUERY_ATTEMPTS,
  BACKFILL_POST_CLEAR_SETTLE_MS,
  BACKFILL_RECORDING_WAIT_CAP_MS,
  RECORD_KEY_SPECS,
  BackfillJob,
  extractDatabaseRecordCandidate,
  formatBackfillQueryDateRange,
  parseDatabaseQueryEvent,
};
