// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared parent-side Layer 1 ONNX MaskLocatorBackend (`name = 'onnx'`): lazy child_process.fork(),
 * pre-warm on MOVING, serialized single-worker FIFO queue across cameras, worker_idle_unload_secs
 * clean child exit for full OS RSS reclamation, BRIDGE_MASK_MODEL_PATH override, and fail-safe recovery.
 */
'use strict';

const childProcess = require('node:child_process');
const path = require('node:path');
const {cfg, MASK_DETECTORS, MASK_MODEL_PATH, PROCESS_SIGNALS} = require('../../config');
const {ManagedTimer} = require('../../domain/timers');
const {log, formatErrorMessage} = require('../../logger');
const {IPC_TYPES, DEFAULT_CONTAINER_MODEL_PATH, resolveCocoClassId} = require('./onnx-worker');

/** @typedef {import('node:child_process').ChildProcess} ChildProcess */
/** @typedef {import('../../domain/privacy-mask').NormalizedBox} NormalizedBox */
/** @typedef {import('../../domain/privacy-mask').MaskDetection} MaskDetection */
/** @typedef {import('../../domain/privacy-mask').MaskLocateRequest} MaskLocateRequest */
/** @typedef {import('../../domain/privacy-mask').MaskLocateResult} MaskLocateResult */

/**
 * @typedef {(
 *   modulePath: string,
 *   args: readonly string[],
 *   options: import('node:child_process').ForkOptions
 * ) => ChildProcess} ForkFn
 */

/**
 * @typedef {{
 *   modelPath?: string,
 *   idleUnloadMs?: number,
 *   initTimeoutMs?: number,
 *   inferTimeoutMs?: number,
 *   shutdownGraceMs?: number,
 *   numThreads?: number,
 *   workerPath?: string,
 *   forkFn?: ForkFn,
 * }} OnnxMaskLocatorOptions
 */

/**
 * @typedef {{
 *   req: MaskLocateRequest,
 *   targets: ReadonlyArray<{ target: string, minConfidence: number }>,
 *   startMs: number,
 *   resolve: (result: MaskLocateResult) => void,
 * }} QueuedLocateJob
 */

/**
 * @typedef {{
 *   id: number,
 *   job: QueuedLocateJob,
 * }} ActiveInferJob
 */

const DEFAULT_ONNX_MODEL_PATH = DEFAULT_CONTAINER_MODEL_PATH;
const DEFAULT_INIT_TIMEOUT_MS = 15000;
const DEFAULT_INFER_TIMEOUT_MS = 10000;
const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
const YUV420_NUMERATOR = 3;
const YUV420_DENOMINATOR = 2;
const BOX_COORDINATE_COUNT = 4;
const WORKER_SCRIPT_FILENAME = 'onnx-worker.js';
const FORK_SERIALIZATION_ADVANCED = 'advanced';
const LOG_SCOPE_BRIDGE = 'bridge';
const IPC_PHASE_INIT = 'init';
const IPC_PHASE_INFER = 'inference';
const MAX_STDERR_TAIL_CHARS = 1024;

/** @type {ReadonlyArray<MaskDetection>} */
const EMPTY_DETECTIONS = Object.freeze([]);

/**
 * Parses and freezes optional per-target best raw confidence scores returned by the worker.
 *
 * @param {unknown} raw - Candidate topScores map from IPC message.
 * @returns {Readonly<Record<string, number>>|undefined}
 */
function parseWorkerTopScores(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  /** @type {Record<string, number>} */
  const out = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? Object.freeze(out) : undefined;
}

/**
 * Parses and normalizes raw worker detection objects across the IPC wire boundary into frozen `MaskDetection`s.
 *
 * @param {unknown} rawList - Candidate detections array from worker IPC reply.
 * @param {string} detectorName - Detector identifier (`'onnx'`).
 * @returns {ReadonlyArray<MaskDetection>}
 */
function parseWorkerDetections(rawList, detectorName) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return EMPTY_DETECTIONS;
  }
  /** @type {MaskDetection[]} */
  const parsed = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const obj = /** @type {Record<string, unknown>} */ (item);
    const target = typeof obj.target === 'string' ? obj.target.trim().toLowerCase() : '';
    const score = typeof obj.score === 'number' && Number.isFinite(obj.score) ? obj.score : -1;
    const rawBox = obj.box;
    if (!target || score < 0 || !Array.isArray(rawBox) || rawBox.length !== BOX_COORDINATE_COUNT) {
      continue;
    }
    const bx = Number(rawBox[0]);
    const by = Number(rawBox[1]);
    const bw = Number(rawBox[2]);
    const bh = Number(rawBox[3]);
    if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bw) || !Number.isFinite(bh)) {
      continue;
    }
    /** @type {NormalizedBox} */
    const box = Object.freeze([bx, by, bw, bh]);
    parsed.push(
      Object.freeze({
        target,
        box,
        score,
        detector: detectorName,
      })
    );
  }
  return Object.freeze(parsed);
}

/**
 * Extracts unique valid COCO target specs from a locate request's configured privacy masks.
 *
 * @param {MaskLocateRequest} req - Incoming locate request.
 * @returns {ReadonlyArray<{ target: string, minConfidence: number }>}
 */
function extractCocoTargets(req) {
  /** @type {Map<string, number>} */
  const byTarget = new Map();
  for (const mask of req.masks) {
    const classId = resolveCocoClassId(mask.target);
    if (classId < 0) {
      continue;
    }
    const prev = byTarget.get(mask.target);
    if (prev === undefined || mask.minConfidence < prev) {
      byTarget.set(mask.target, mask.minConfidence);
    }
  }
  /** @type {Array<{ target: string, minConfidence: number }>} */
  const targets = [];
  for (const [target, minConfidence] of byTarget.entries()) {
    targets.push({target, minConfidence});
  }
  return Object.freeze(targets);
}

/**
 * Builds a frozen error `MaskLocateResult` without throwing into callers.
 *
 * @param {string} detectorName - Detector name (`'onnx'`).
 * @param {number} startMs - Monotonic start timestamp.
 * @param {string} error - Human-readable error message.
 * @returns {MaskLocateResult}
 */
function buildErrorLocateResult(detectorName, startMs, error) {
  return Object.freeze({
    detector: detectorName,
    detections: EMPTY_DETECTIONS,
    durationMs: Math.max(0, performance.now() - startMs),
    ok: false,
    error,
  });
}

/**
 * Calls `.ref()` on an active in-flight deadline timer handle so awaiting an in-memory promise
 * cannot exit the Node.js event loop prematurely before the deadline fires.
 *
 * @param {unknown} handle - Timer handle returned by `ManagedTimer.after()`.
 */
function refDeadlineHandle(handle) {
  if (handle && typeof handle === 'object' && 'ref' in handle && typeof handle.ref === 'function') {
    handle.ref();
  }
}

/**
 * Shared parent-side Layer 1 ONNX locator managing one lazily forked child worker across all cameras.
 * Implements `MaskLocatorBackend` (`name`, `locate`, `prewarm`) plus explicit `shutdown()`.
 */
class OnnxMaskLocator {
  /**
   * @param {OnnxMaskLocatorOptions} [opts={}] - Model path, idle unload timeout, and fork overrides.
   */
  constructor(opts = {}) {
    /** @type {string} */
    this.name = MASK_DETECTORS.ONNX;
    /** @type {string} */
    this._modelPath =
      typeof opts.modelPath === 'string' && opts.modelPath.trim()
        ? opts.modelPath.trim()
        : MASK_MODEL_PATH || DEFAULT_ONNX_MODEL_PATH;
    /** @type {number} */
    this._idleUnloadMs =
      opts.idleUnloadMs !== undefined ? Math.max(0, opts.idleUnloadMs) : cfg.mask_tracking.workerIdleUnloadMs;
    /** @type {number} */
    this._initTimeoutMs =
      opts.initTimeoutMs !== undefined && opts.initTimeoutMs > 0 ? opts.initTimeoutMs : DEFAULT_INIT_TIMEOUT_MS;
    /** @type {number} */
    this._inferTimeoutMs =
      opts.inferTimeoutMs !== undefined && opts.inferTimeoutMs > 0 ? opts.inferTimeoutMs : DEFAULT_INFER_TIMEOUT_MS;
    /** @type {number} */
    this._shutdownGraceMs =
      opts.shutdownGraceMs !== undefined && opts.shutdownGraceMs > 0 ? opts.shutdownGraceMs : DEFAULT_SHUTDOWN_GRACE_MS;
    /** @type {number} */
    this._numThreads = typeof opts.numThreads === 'number' && opts.numThreads > 0 ? Math.floor(opts.numThreads) : 0;
    /** @type {string} */
    this._workerPath = opts.workerPath || path.join(__dirname, WORKER_SCRIPT_FILENAME);
    /** @type {ForkFn} */
    this._forkFn = typeof opts.forkFn === 'function' ? opts.forkFn : childProcess.fork;

    /** @type {ChildProcess|null} */
    this._child = null;
    /** @type {boolean} */
    this._ready = false;
    /** @type {boolean} */
    this._shuttingDown = false;
    /** @type {number} */
    this._nextReqId = 0;
    /** @type {number} */
    this._initReqId = 0;
    /** @type {Promise<void>|null} */
    this._initPromise = null;
    /** @type {(() => void)|null} */
    this._resolveInit = null;
    /** @type {((err: Error) => void)|null} */
    this._rejectInit = null;
    /** @type {QueuedLocateJob[]} */
    this._queue = [];
    /** @type {ActiveInferJob|null} */
    this._activeJob = null;
    /** @type {boolean} */
    this._draining = false;
    /** @type {string} */
    this._stderrTail = '';
    /** @type {ManagedTimer} */
    this._idleTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this._initTimer = new ManagedTimer();
    /** @type {ManagedTimer} */
    this._inferTimer = new ManagedTimer();
  }

  /**
   * Returns true while an isolated ONNX worker child process is currently alive.
   *
   * @returns {boolean}
   */
  isWorkerRunning() {
    return this._child !== null;
  }

  /**
   * Returns true when the isolated ONNX worker has completed model initialization.
   *
   * @returns {boolean}
   */
  isWorkerReady() {
    return this._child !== null && this._ready;
  }

  /**
   * Returns the number of queued + in-flight inference requests waiting on the shared worker.
   *
   * @returns {number}
   */
  getPendingCount() {
    return this._queue.length + (this._activeJob ? 1 : 0);
  }

  /**
   * Pre-warms the isolated ONNX worker as soon as a camera transitions to `MOVING` so the model
   * finishes loading well before the `2-3s` settle window completes. Idempotent and fire-and-forget.
   */
  prewarm() {
    if (this._shuttingDown) {
      return;
    }
    this._idleTimer.clear();
    if (this._child && (this._ready || this._initPromise)) {
      if (this._ready) {
        this._scheduleIdleUnloadIfQuiet();
      }
      return;
    }
    void this._ensureWorkerReady()
      .then(() => {
        this._scheduleIdleUnloadIfQuiet();
      })
      .catch((err) => {
        log.warn(LOG_SCOPE_BRIDGE, 'ONNX mask worker pre-warm failed: ' + formatErrorMessage(err));
      });
  }

  /**
   * Queues a serialized Layer 1 ONNX detection pass on the shared forked worker. Always resolves
   * to a frozen `MaskLocateResult` (`ok: false` on failure/timeout) and never throws into callers.
   *
   * @param {MaskLocateRequest} req - Clean YUV420p frame and configured masks.
   * @returns {Promise<MaskLocateResult>}
   */
  locate(req) {
    const startMs = performance.now();
    if (this._shuttingDown) {
      return Promise.resolve(buildErrorLocateResult(this.name, startMs, 'ONNX locator shut down'));
    }
    const requiredBytes = (req.width * req.height * YUV420_NUMERATOR) / YUV420_DENOMINATOR;
    if (!req.frame || req.width <= 0 || req.height <= 0 || req.frame.length < requiredBytes) {
      return Promise.resolve(buildErrorLocateResult(this.name, startMs, 'invalid frame buffer size'));
    }
    const targets = extractCocoTargets(req);
    if (targets.length === 0) {
      return Promise.resolve(
        Object.freeze({
          detector: this.name,
          detections: EMPTY_DETECTIONS,
          durationMs: 0,
          ok: true,
        })
      );
    }

    return new Promise((resolve) => {
      this._idleTimer.clear();
      this._queue.push({req, targets, startMs, resolve});
      void this._drainQueue();
    });
  }

  /**
   * Cleanly shuts down the shared worker child (sending `shutdown` IPC with a `SIGTERM` fallback),
   * resolves any pending queued requests with `ok: false`, and clears all timers.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    this._shuttingDown = true;
    this._idleTimer.clear();
    this._clearDeadlineTimers();
    this._failQueuedJobs('ONNX locator shut down');
    if (this._activeJob) {
      const active = this._activeJob;
      this._activeJob = null;
      active.job.resolve(buildErrorLocateResult(this.name, active.job.startMs, 'ONNX locator shut down'));
    }
    if (this._rejectInit) {
      const rejectInit = this._rejectInit;
      this._clearInitWaiters();
      rejectInit(new Error('ONNX locator shut down'));
    }
    await this._stopChildCleanly();
    this._shuttingDown = false;
  }

  /**
   * Lazily forks the isolated worker process and waits for its `ready` IPC handshake.
   *
   * @returns {Promise<void>}
   */
  _ensureWorkerReady() {
    if (this._child && this._ready) {
      return Promise.resolve();
    }
    if (this._initPromise) {
      return this._initPromise;
    }

    let child;
    try {
      child = this._forkFn(this._workerPath, [], {
        serialization: FORK_SERIALIZATION_ADVANCED,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch (err) {
      return Promise.reject(err);
    }
    this._child = child;
    this._ready = false;
    this._stderrTail = '';

    const initId = ++this._nextReqId;
    this._initReqId = initId;
    /** @type {Promise<void>} */
    const initPromise = new Promise((resolve, reject) => {
      this._resolveInit = resolve;
      this._rejectInit = reject;
    });
    this._initPromise = initPromise;

    this._wireChildListeners(child);
    refDeadlineHandle(
      this._initTimer.after(this._initTimeoutMs, () => {
        this._handleWorkerFailure(child, 'ONNX worker initialization timed out');
      })
    );

    this._sendWorkerMessage(
      child,
      {
        type: IPC_TYPES.INIT,
        id: initId,
        modelPath: this._modelPath,
        numThreads: this._numThreads,
      },
      IPC_PHASE_INIT
    );
    return initPromise;
  }

  /**
   * Attaches `message`, `error`, and `exit` handlers before any IPC payload is sent to `child`.
   *
   * @param {ChildProcess} child - Newly forked worker child process.
   */
  _wireChildListeners(child) {
    child.on('message', (rawMsg) => {
      if (child !== this._child) {
        return;
      }
      this._handleWorkerMessage(rawMsg);
    });
    child.on('error', (err) => {
      if (child !== this._child) {
        return;
      }
      this._handleWorkerFailure(child, 'ONNX worker process error: ' + formatErrorMessage(err));
    });
    child.on('exit', (code, signal) => {
      if (child !== this._child) {
        return;
      }
      const detail = signal ? 'signal ' + signal : 'exit code ' + String(code);
      this._handleWorkerExit(child, detail);
    });
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (child !== this._child) {
          return;
        }
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const combined = this._stderrTail + text;
        this._stderrTail = combined.length > MAX_STDERR_TAIL_CHARS ? combined.slice(-MAX_STDERR_TAIL_CHARS) : combined;
      });
      child.stderr.on('error', () => {
        // Ignore broken stderr pipe errors during abrupt child termination.
      });
    }
  }

  /**
   * Sends an IPC payload to `child` without treating normal socket backpressure (`false`) as failure.
   * Checks `child.connected === false` beforehand, guards against synchronous throws, and handles
   * asynchronous send callback errors via `_handleWorkerFailure`.
   *
   * @param {ChildProcess} child - Active worker process.
   * @param {import('node:child_process').Serializable} payload - Structured-cloneable IPC message.
   * @param {string} phase - Diagnostic phase label (`init` or `inference`).
   */
  _sendWorkerMessage(child, payload, phase) {
    if (child.connected === false) {
      this._handleWorkerFailure(child, 'ONNX worker IPC channel closed during ' + phase);
      return;
    }
    try {
      child.send(payload, (err) => {
        if (err) {
          this._handleWorkerFailure(
            child,
            'ONNX worker IPC send failed during ' + phase + ': ' + formatErrorMessage(err)
          );
        }
      });
    } catch (err) {
      this._handleWorkerFailure(child, 'ONNX worker IPC send failed during ' + phase + ': ' + formatErrorMessage(err));
    }
  }

  /**
   * Formats any captured worker stderr tail into a diagnostic suffix for crash or timeout logs.
   *
   * @returns {string}
   */
  _formatStderrSuffix() {
    const trimmed = this._stderrTail.trim();
    return trimmed ? ' (stderr: ' + trimmed + ')' : '';
  }

  /**
   * Processes validated IPC replies from the active child worker (`ready`, `result`, `error`).
   *
   * @param {unknown} rawMsg - Incoming IPC message.
   */
  _handleWorkerMessage(rawMsg) {
    if (!rawMsg || typeof rawMsg !== 'object') {
      return;
    }
    const msg = /** @type {Record<string, unknown>} */ (rawMsg);
    const type = typeof msg.type === 'string' ? msg.type : '';
    const id = typeof msg.id === 'number' ? msg.id : 0;

    if (type === IPC_TYPES.READY && id === this._initReqId) {
      this._initTimer.clear();
      this._ready = true;
      const resolveInit = this._resolveInit;
      this._clearInitWaiters();
      const loadMs = typeof msg.loadMs === 'number' ? Math.round(msg.loadMs) : 0;
      log.debug(LOG_SCOPE_BRIDGE, 'ONNX mask worker ready (loadMs=' + String(loadMs) + ')');
      if (resolveInit) {
        resolveInit();
      }
      return;
    }

    if (type === IPC_TYPES.RESULT && this._activeJob && id === this._activeJob.id) {
      this._inferTimer.clear();
      const active = this._activeJob;
      this._activeJob = null;
      const detections = parseWorkerDetections(msg.detections, this.name);
      const candidates = parseWorkerDetections(msg.candidates, this.name);
      const topScores = parseWorkerTopScores(msg.topScores);
      active.job.resolve(
        Object.freeze({
          detector: this.name,
          detections,
          durationMs: Math.max(0, performance.now() - active.job.startMs),
          ok: true,
          ...(candidates.length > 0 ? {candidates} : {}),
          ...(topScores ? {topScores} : {}),
        })
      );
      return;
    }

    if (type === IPC_TYPES.ERROR) {
      const errText = typeof msg.error === 'string' && msg.error ? msg.error : 'ONNX worker error';
      if (id === this._initReqId && this._rejectInit) {
        this._handleWorkerFailure(this._child, errText);
        return;
      }
      if (this._activeJob && id === this._activeJob.id) {
        this._inferTimer.clear();
        const active = this._activeJob;
        this._activeJob = null;
        log.warn(LOG_SCOPE_BRIDGE, 'ONNX mask inference failed: ' + errText);
        active.job.resolve(buildErrorLocateResult(this.name, active.job.startMs, errText));
      }
    }
  }

  /**
   * Serially drains queued locate jobs one-at-a-time onto the single shared worker process.
   *
   * @returns {Promise<void>}
   */
  async _drainQueue() {
    if (this._draining) {
      return;
    }
    this._draining = true;
    try {
      while (this._queue.length > 0 && !this._shuttingDown) {
        const job = this._queue.shift();
        if (!job) {
          break;
        }
        await this._executeSingleJob(job);
      }
    } finally {
      this._draining = false;
      this._scheduleIdleUnloadIfQuiet();
    }
  }

  /**
   * Ensures the worker is warm and executes a single inference job with a bounded timeout.
   *
   * @param {QueuedLocateJob} job - Next FIFO locate job.
   * @returns {Promise<void>}
   */
  async _executeSingleJob(job) {
    try {
      await this._ensureWorkerReady();
    } catch (err) {
      const msg = formatErrorMessage(err);
      log.warn(LOG_SCOPE_BRIDGE, 'ONNX mask worker unavailable: ' + msg);
      job.resolve(buildErrorLocateResult(this.name, job.startMs, msg));
      return;
    }

    const child = this._child;
    if (!child || !this._ready) {
      job.resolve(buildErrorLocateResult(this.name, job.startMs, 'ONNX worker not ready'));
      return;
    }

    await new Promise((done) => {
      const reqId = ++this._nextReqId;
      /** @type {QueuedLocateJob} */
      const wrappedJob = {
        req: job.req,
        targets: job.targets,
        startMs: job.startMs,
        resolve: (result) => {
          job.resolve(result);
          done(undefined);
        },
      };
      this._activeJob = {id: reqId, job: wrappedJob};
      refDeadlineHandle(
        this._inferTimer.after(this._inferTimeoutMs, () => {
          this._handleWorkerFailure(child, 'ONNX worker inference timed out');
        })
      );

      this._sendWorkerMessage(
        child,
        {
          type: IPC_TYPES.INFER,
          id: reqId,
          width: job.req.width,
          height: job.req.height,
          frame: job.req.frame,
          targets: job.targets,
        },
        IPC_PHASE_INFER
      );
    });
  }

  /**
   * Handles a worker timeout, IPC failure, or init error by killing the stuck child and resolving in-flight callers.
   *
   * @param {ChildProcess|null} child - Failing worker process reference.
   * @param {string} reason - Failure description.
   */
  _handleWorkerFailure(child, reason) {
    if (!child || child !== this._child) {
      return;
    }
    const fullReason = reason + this._formatStderrSuffix();
    log.warn(LOG_SCOPE_BRIDGE, fullReason);
    this._detachChildState(fullReason);
    try {
      child.kill(PROCESS_SIGNALS.SIGTERM);
    } catch (err) {
      // Child may already have exited before SIGTERM delivery.
    }
  }

  /**
   * Handles an unexpected child process exit, clearing worker references and failing only the in-flight request
   * so subsequent queued requests spawn a fresh worker cleanly.
   *
   * @param {ChildProcess} child - Exited worker process reference.
   * @param {string} detail - Exit code or signal summary.
   */
  _handleWorkerExit(child, detail) {
    if (child !== this._child) {
      return;
    }
    const reason = 'ONNX worker exited unexpectedly (' + detail + ')' + this._formatStderrSuffix();
    if (this._activeJob || this._rejectInit) {
      log.warn(LOG_SCOPE_BRIDGE, reason);
    }
    this._detachChildState(reason);
  }

  /**
   * Clears child references and timers and completes any in-flight init/infer promise with `reason`.
   *
   * @param {string} reason - Error summary.
   */
  _detachChildState(reason) {
    this._child = null;
    this._ready = false;
    this._stderrTail = '';
    this._clearDeadlineTimers();
    this._idleTimer.clear();

    if (this._rejectInit) {
      const rejectInit = this._rejectInit;
      this._clearInitWaiters();
      rejectInit(new Error(reason));
    }
    if (this._activeJob) {
      const active = this._activeJob;
      this._activeJob = null;
      active.job.resolve(buildErrorLocateResult(this.name, active.job.startMs, reason));
    }
  }

  /**
   * Clears all active request and teardown deadline timers.
   */
  _clearDeadlineTimers() {
    this._initTimer.clear();
    this._inferTimer.clear();
  }

  /**
   * Clears pending init promise callbacks after init settles.
   */
  _clearInitWaiters() {
    this._initReqId = 0;
    this._initPromise = null;
    this._resolveInit = null;
    this._rejectInit = null;
  }

  /**
   * Resolves all queued jobs with `ok: false` when shutting down.
   *
   * @param {string} reason - Shutdown error message.
   */
  _failQueuedJobs(reason) {
    while (this._queue.length > 0) {
      const job = this._queue.shift();
      if (job) {
        job.resolve(buildErrorLocateResult(this.name, job.startMs, reason));
      }
    }
  }

  /**
   * Arms the `.unref()` idle-unload timer when the worker is running and no jobs are active or queued.
   */
  _scheduleIdleUnloadIfQuiet() {
    if (this._shuttingDown || !this._child || this._idleUnloadMs <= 0) {
      return;
    }
    if (this._activeJob || this._queue.length > 0 || this._initPromise) {
      return;
    }
    this._idleTimer.after(this._idleUnloadMs, () => {
      void this._unloadIdleWorker();
    });
  }

  /**
   * Gracefully exits the idle worker child so the OS reclaims ~100% of WASM linear memory RSS.
   *
   * @returns {Promise<void>}
   */
  async _unloadIdleWorker() {
    if (!this._child || this._activeJob || this._queue.length > 0 || this._initPromise) {
      return;
    }
    log.debug(LOG_SCOPE_BRIDGE, 'unloading idle ONNX mask worker for OS RSS reclamation');
    await this._stopChildCleanly();
  }

  /**
   * Sends a clean `shutdown` IPC message and awaits child exit, falling back to `SIGTERM` after grace timeout.
   *
   * @returns {Promise<void>}
   */
  _stopChildCleanly() {
    const child = this._child;
    if (!child) {
      return Promise.resolve();
    }
    this._child = null;
    this._ready = false;
    this._stderrTail = '';
    this._clearDeadlineTimers();
    this._idleTimer.clear();
    this._clearInitWaiters();

    return new Promise((resolve) => {
      let settled = false;
      const shutdownTimer = new ManagedTimer();
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        shutdownTimer.clear();
        resolve();
      };
      const forceStop = () => {
        try {
          child.kill(PROCESS_SIGNALS.SIGTERM);
        } catch (err) {
          // Ignore kill errors when IPC is already disconnected or child exited concurrently.
        }
        finish();
      };

      child.once('exit', finish);
      refDeadlineHandle(shutdownTimer.after(this._shutdownGraceMs, forceStop));

      if (child.connected === false) {
        forceStop();
        return;
      }
      try {
        child.send({type: IPC_TYPES.SHUTDOWN, id: ++this._nextReqId}, (err) => {
          if (err) {
            forceStop();
          }
        });
      } catch (err) {
        forceStop();
      }
    });
  }
}

module.exports = {
  DEFAULT_ONNX_MODEL_PATH,
  OnnxMaskLocator,
};
