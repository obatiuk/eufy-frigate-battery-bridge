// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * On-demand performance runner (enforces 0-GC budgets for PT-33/35/36 and B/iter caps for PT-35/36):
 *   - Runs every (scenario, run) sequentially in a fresh Node child process with --expose-gc and pinned
 *     64 MB semi-spaces, scrubbed external service env vars, and stubbed globalThis.fetch.
 *   - Saves <UTC-ts>-<sha>[-dirty]-<step>-<label>.json plus an INDEX.jsonl line under --out.
 *   - Covers PT-01 (cold module load), PT-02..PT-16 (overlay + visual SHA-1 digests), PT-17..PT-19 & PT-29 (ingest),
 *     PT-20..PT-25, PT-33 & PT-35..PT-36 (API payloads, housekeeping, AudioQueue, flight recorder, privacy masks),
 *     and PT-26..PT-28, PT-30..PT-32 & PT-34 (real-ffmpeg P2P/RTSP decode, mux pacing, and trace replay).
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawn} = require('node:child_process');

const {SAMPLER_FLAGS, measureSample, summarizeMetricSamples, aggregateScenarioRuns} = require('./helpers/measure');
const {PERF_CONFIG_YAML} = require('./helpers/fixtures');
const {SCENARIO: PT_01} = require('./PT-01.perf');
const {SCENARIO: PT_02} = require('./PT-02.perf');
const {SCENARIO: PT_03} = require('./PT-03.perf');
const {SCENARIO: PT_04} = require('./PT-04.perf');
const {SCENARIO: PT_05} = require('./PT-05.perf');
const {SCENARIO: PT_06} = require('./PT-06.perf');
const {SCENARIO: PT_07} = require('./PT-07.perf');
const {SCENARIO: PT_08} = require('./PT-08.perf');
const {SCENARIO: PT_09} = require('./PT-09.perf');
const {SCENARIO: PT_10} = require('./PT-10.perf');
const {SCENARIO: PT_11} = require('./PT-11.perf');
const {SCENARIO: PT_12} = require('./PT-12.perf');
const {SCENARIO: PT_13} = require('./PT-13.perf');
const {SCENARIO: PT_14} = require('./PT-14.perf');
const {SCENARIO: PT_15} = require('./PT-15.perf');
const {SCENARIO: PT_16} = require('./PT-16.perf');
const {SCENARIO: PT_17} = require('./PT-17.perf');
const {SCENARIO: PT_18} = require('./PT-18.perf');
const {SCENARIO: PT_19} = require('./PT-19.perf');
const {SCENARIO: PT_20} = require('./PT-20.perf');
const {SCENARIO: PT_21} = require('./PT-21.perf');
const {SCENARIO: PT_22} = require('./PT-22.perf');
const {SCENARIO: PT_23} = require('./PT-23.perf');
const {SCENARIO: PT_24} = require('./PT-24.perf');
const {SCENARIO: PT_25} = require('./PT-25.perf');
const {SCENARIO: PT_26} = require('./PT-26.perf');
const {SCENARIO: PT_27} = require('./PT-27.perf');
const {SCENARIO: PT_28} = require('./PT-28.perf');
const {SCENARIO: PT_29} = require('./PT-29.perf');
const {SCENARIO: PT_30} = require('./PT-30.perf');
const {SCENARIO: PT_31} = require('./PT-31.perf');
const {SCENARIO: PT_32} = require('./PT-32.perf');
const {SCENARIO: PT_33} = require('./PT-33.perf');
const {SCENARIO: PT_34} = require('./PT-34.perf');
const {SCENARIO: PT_35} = require('./PT-35.perf');
const {SCENARIO: PT_36} = require('./PT-36.perf');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_REPORT_DIR = path.join(ROOT, '.perf', 'reports');
const DEFAULT_RUNS = 3;
const SCHEMA_VERSION = 1;
const HARNESS_NAME = 'perf';
const HASH_LEN = 12;
const DIGEST_SHORT_LEN = 8;
const TWO_DECIMALS = 2;
const MS_PER_SECOND = 1000;

const SCRUBBED_ENV_REGEX = /^(?:EUFY_WS_|EUFY_SDK_|FRIGATE_|GO2RTC_|BRIDGE_|HA_WEBHOOK_URL$)/;
const STEP_LABEL_PREFIX_REGEX = /^([A-Z]\d+[a-z]?)-(.+)$/;

const STARTUP_METRIC_KEYS = Object.freeze(['loadMs', 'heapUsedKB', 'oldSpaceKB', 'codeSpaceKB']);

/**
 * Prepares isolated .tmp/perf-env config and cache paths and returns a scrubbed child process env.
 *
 * @returns {NodeJS.ProcessEnv}
 */
function buildIsolatedChildEnv() {
  const baseTmp = path.join(ROOT, '.tmp', 'perf-env');
  const cacheDir = path.join(baseTmp, 'cache');
  const configPath = path.join(baseTmp, 'config.yaml');
  fs.mkdirSync(cacheDir, {recursive: true});
  if (!fs.existsSync(configPath) || fs.readFileSync(configPath, 'utf8') !== PERF_CONFIG_YAML) {
    fs.writeFileSync(configPath, PERF_CONFIG_YAML, 'utf8');
  }

  /** @type {NodeJS.ProcessEnv} */
  const cleanEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (!SCRUBBED_ENV_REGEX.test(key) && val !== undefined) {
      cleanEnv[key] = val;
    }
  }
  cleanEnv.NODE_ENV = 'test';
  cleanEnv.BRIDGE_LOG_LEVEL = 'error';
  cleanEnv.BRIDGE_EUFY_ADAPTER = 'eufy-ws';
  cleanEnv.BRIDGE_CONFIG = configPath;
  cleanEnv.BRIDGE_CACHE_DIR = cacheDir;
  cleanEnv.TMPDIR = baseTmp;
  cleanEnv.NODE_PATH = path.join(ROOT, '.venv', 'node_modules');
  return cleanEnv;
}

/**
 * Installs a deterministic offline globalThis.fetch stub so scenarios never make network calls.
 */
function installOfflineFetchStub() {
  globalThis.fetch = async () =>
    /** @type {Response} */ (
      /** @type {unknown} */ ({
        ok: false,
        status: 503,
        json: async () => ({}),
        text: async () => '',
      })
    );
}

/** @typedef {import('./helpers/fixtures').PerfScenarioSpec} PerfScenarioSpec */

/** @type {readonly PerfScenarioSpec[]} */
const SCENARIOS = Object.freeze([
  PT_01,
  PT_02,
  PT_03,
  PT_04,
  PT_05,
  PT_06,
  PT_07,
  PT_08,
  PT_09,
  PT_10,
  PT_11,
  PT_12,
  PT_13,
  PT_14,
  PT_15,
  PT_16,
  PT_17,
  PT_18,
  PT_19,
  PT_20,
  PT_21,
  PT_22,
  PT_23,
  PT_24,
  PT_25,
  PT_26,
  PT_27,
  PT_28,
  PT_29,
  PT_30,
  PT_31,
  PT_32,
  PT_33,
  PT_34,
  PT_35,
  PT_36,
]);

/**
 * Executes one child-process scenario sample and prints a single JSON line to stdout.
 *
 * @param {string} scenarioId - Scenario ID requested via --child-scenario.
 * @returns {Promise<void>}
 */
async function runChildScenario(scenarioId) {
  installOfflineFetchStub();
  const spec = SCENARIOS.find((s) => s.id === scenarioId);
  if (!spec) {
    throw new Error('Unknown perf child scenario: ' + scenarioId);
  }

  if (spec.kind === 'startup') {
    if (typeof spec.runStartup !== 'function') {
      throw new Error('Startup scenario missing runStartup(): ' + scenarioId);
    }
    const startupSample = spec.runStartup();
    process.stdout.write(JSON.stringify(startupSample) + '\n');
    return;
  }

  if (spec.kind === 'digest') {
    if (typeof spec.computeDigests !== 'function') {
      throw new Error('Digest scenario missing computeDigests(): ' + scenarioId);
    }
    const digests = spec.computeDigests();
    process.stdout.write(JSON.stringify({digests}) + '\n');
    return;
  }

  if (spec.kind === 'media') {
    if (typeof spec.runMedia !== 'function') {
      throw new Error('Media scenario missing runMedia(): ' + scenarioId);
    }
    const mediaSample = await spec.runMedia();
    process.stdout.write(JSON.stringify(mediaSample) + '\n');
    return;
  }

  const ctx = spec.setup ? await spec.setup() : undefined;
  try {
    const runFn = /** @type {(c: unknown, idx: number) => unknown} */ (spec.run);
    const sample = await measureSample(runFn, {
      ctx,
      iterations: spec.iterations,
      warmup: spec.warmup,
      isAsync: Boolean(spec.isAsync),
    });
    if ((scenarioId === 'PT-33' || scenarioId === 'PT-35' || scenarioId === 'PT-36') && sample.gcs !== 0) {
      throw new Error(scenarioId + ' expected 0 GCs, observed ' + sample.gcs);
    }
    if (scenarioId === 'PT-35' && sample.bytesPerIter > 640) {
      throw new Error('PT-35 expected near-zero allocations (<= 640 B/iter), observed ' + sample.bytesPerIter + ' B');
    }
    if (scenarioId === 'PT-36' && sample.bytesPerIter > 64) {
      throw new Error('PT-36 expected near-zero allocations (<= 64 B/iter), observed ' + sample.bytesPerIter + ' B');
    }
    const extra = spec.collectExtraMetrics ? spec.collectExtraMetrics(/** @type {never} */ (ctx)) : null;
    process.stdout.write(JSON.stringify(extra ? {...sample, ...extra} : sample) + '\n');
  } finally {
    if (spec.teardown) {
      await Promise.resolve(spec.teardown(/** @type {never} */ (ctx)));
    }
  }
}

/**
 * Spawns one isolated child-process scenario sample, streaming child stderr progress live while capturing
 * its single JSON result line from stdout.
 *
 * @param {string} scenarioId - Scenario ID (`PT-01..PT-36`).
 * @param {NodeJS.ProcessEnv} childEnv - Scrubbed child environment.
 * @returns {Promise<string>} Captured child stdout text.
 */
function runChildProcessScenario(scenarioId, childEnv) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [...SAMPLER_FLAGS, __filename, '--child-scenario', scenarioId], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    if (proc.stdout) {
      proc.stdout.on('data', (/** @type {Buffer} */ chunk) => {
        stdoutChunks.push(chunk);
      });
    }
    proc.once('error', reject);
    proc.once('close', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            'Perf child ' + scenarioId + ' exited with ' + (signal ? 'signal ' + signal : 'code ' + String(code))
          )
        );
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString('utf8'));
    });
  });
}

/**
 * Aggregates multi-run PT-16 visual digest samples and checks cross-run determinism.
 *
 * @param {ReadonlyArray<{ digests?: Record<string, string> }>} rawSamples - Per-run digest samples.
 * @returns {{ runs: number, consistent: boolean, digests: Record<string, string>, samples: unknown[] }}
 */
function aggregateDigestRuns(rawSamples) {
  const firstDigests = rawSamples[0] && rawSamples[0].digests ? {...rawSamples[0].digests} : {};
  const firstJson = JSON.stringify(firstDigests);
  const consistent = rawSamples.every((sample) => JSON.stringify(sample.digests || {}) === firstJson);
  return {
    runs: rawSamples.length,
    consistent,
    digests: firstDigests,
    samples: [...rawSamples],
  };
}

/**
 * Runs git in the repository root and returns trimmed stdout.
 *
 * @param {readonly string[]} args - Git CLI arguments.
 * @returns {string}
 */
function readGitStdout(args) {
  return execFileSync('git', args, {cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
}

/**
 * Probes the first line of `ffmpeg -version`, returning 'unavailable' when ffmpeg is absent.
 *
 * @returns {string}
 */
function readFfmpegBanner() {
  const ffmpegBin = process.env.PERF_FFMPEG_BIN || 'ffmpeg';
  try {
    return execFileSync(ffmpegBin, ['-version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
      .split('\n')[0]
      .trim();
  } catch (err) {
    // Graceful fallback when ffmpeg is not installed.
    return 'unavailable';
  }
}

/**
 * Sanitizes a step or label token for safe report filenames.
 *
 * @param {string} raw - Raw token string.
 * @param {string} fallback - Fallback token when empty.
 * @returns {string}
 */
function sanitizeToken(raw, fallback) {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

/**
 * Resolves (step, label) from --step and --label, splitting `<Step>-<label>` (such as `F1-initial`)
 * automatically when --step is omitted so report filenames follow `<UTC-ts>-<sha>[-dirty]-<step>-<label>.json`.
 *
 * @param {string} rawStep - Explicit --step value (may be empty).
 * @param {string} rawLabel - Explicit --label value (may be empty).
 * @returns {{ step: string, label: string }}
 */
function resolveStepAndLabel(rawStep, rawLabel) {
  if (rawStep.trim()) {
    return {
      step: sanitizeToken(rawStep, 'run'),
      label: sanitizeToken(rawLabel, 'snapshot'),
    };
  }
  const match = STEP_LABEL_PREFIX_REGEX.exec(rawLabel.trim());
  if (match) {
    return {
      step: sanitizeToken(match[1], 'run'),
      label: sanitizeToken(match[2], 'snapshot'),
    };
  }
  return {
    step: 'run',
    label: sanitizeToken(rawLabel, 'snapshot'),
  };
}

/**
 * Verifies that outDir exists and is writable before running benchmarks.
 *
 * @param {string} outDir - Target report directory.
 */
function assertWritableReportDir(outDir) {
  fs.mkdirSync(outDir, {recursive: true});
  const probeFile = path.join(outDir, '.write-probe-' + process.pid);
  fs.writeFileSync(probeFile, 'ok\n', 'utf8');
  fs.unlinkSync(probeFile);
}

/**
 * Prints a concise human-readable summary of the completed perf run and saved report file.
 *
 * @param {Record<string, unknown>} report - Completed report object.
 * @param {string} reportPath - Saved JSON file path.
 */
function printRunSummary(report, reportPath) {
  const lines = [];
  lines.push(
    'Perf report (' +
      String(report.step) +
      '-' +
      String(report.label) +
      ', commit ' +
      String(report.commit) +
      (report.dirty ? '-dirty' : '') +
      ', runs=' +
      String(report.runs) +
      ')'
  );
  const scenarios = /** @type {Record<string, Record<string, unknown>>} */ (report.scenarios);
  for (const [id, scen] of Object.entries(scenarios)) {
    if (scen.status === 'skipped') {
      lines.push('  ' + id.padEnd(16) + ' skipped (' + String(scen.reason || 'unavailable') + ')');
      continue;
    }
    if (scen.group === 'digest') {
      const digests = /** @type {Record<string, string>} */ (scen.digests || {});
      const parts = Object.entries(digests).map(([theme, hex]) => theme + '=' + hex.slice(0, DIGEST_SHORT_LEN));
      lines.push('  ' + id.padEnd(16) + ' ' + parts.join(' | '));
      continue;
    }
    const metrics = /** @type {Record<string, { median: number }>} */ (scen.metrics);
    if (scen.group === 'startup') {
      lines.push(
        '  ' +
          id.padEnd(16) +
          ' loadMs=' +
          metrics.loadMs.median.toFixed(TWO_DECIMALS) +
          ' ms | oldSpace=' +
          metrics.oldSpaceKB.median +
          ' KB | codeSpace=' +
          metrics.codeSpaceKB.median +
          ' KB | heapUsed=' +
          metrics.heapUsedKB.median +
          ' KB'
      );
    } else if (scen.group === 'media') {
      if (metrics.peakPssMB) {
        lines.push(
          '  ' +
            id.padEnd(16) +
            ' peakPss=' +
            metrics.peakPssMB.median.toFixed(1) +
            ' MB | peakThreads=' +
            metrics.peakThreads.median +
            ' (video=' +
            metrics.peakVideoThreads.median +
            ') | cpu=' +
            metrics.cpuSec.median.toFixed(TWO_DECIMALS) +
            ' s | procs=' +
            metrics.processCount.median
        );
      } else if (metrics.rtpStepJitterMs) {
        const ffSuffix =
          metrics.fastForwardFrames !== undefined ? ' | ffFrames=' + metrics.fastForwardFrames.median : '';
        const fpsSuffix = metrics.effectiveFps ? ' | fps=' + metrics.effectiveFps.median.toFixed(TWO_DECIMALS) : '';
        lines.push(
          '  ' +
            id.padEnd(16) +
            ' firstFrame=' +
            metrics.firstFrameMs.median +
            ' ms | steadyGap=' +
            metrics.maxSteadyGapMs.median +
            ' ms | maxGap=' +
            metrics.maxGapMs.median +
            ' ms | rtpJitter=' +
            metrics.rtpStepJitterMs.median +
            ' ms | clumped=' +
            metrics.clumpedFrames.median +
            '/' +
            metrics.framesOut.median +
            ffSuffix +
            ' | dtsWarn=' +
            metrics.nonMonotonicDtsCount.median +
            fpsSuffix
        );
      } else if (metrics.burstDroppedFrames) {
        lines.push(
          '  ' +
            id.padEnd(16) +
            ' firstFrame=' +
            metrics.firstFrameMs.median +
            ' ms | maxGap=' +
            metrics.maxGapMs.median +
            ' ms | frames=' +
            metrics.framesOut.median +
            '/' +
            metrics.expectedFrames.median +
            ' | burstDrop=' +
            metrics.burstDroppedFrames.median +
            ' | filterDrop=' +
            metrics.filterDroppedFrames.median +
            ' | queue=' +
            metrics.standingQueueFrames.median
        );
      } else {
        lines.push(
          '  ' +
            id.padEnd(16) +
            ' firstFrame=' +
            metrics.firstFrameMs.median +
            ' ms | maxGap=' +
            metrics.maxGapMs.median +
            ' ms | p99Gap=' +
            metrics.p99GapMs.median +
            ' ms | beforeEof=' +
            metrics.framesBeforeEof.median +
            '/' +
            metrics.framesOut.median +
            ' | eofTail=' +
            metrics.eofTailMs.median +
            ' ms'
        );
      }
    } else {
      const marker = scen.lowerBound ? '*' : '';
      const extraParts = [];
      if (metrics.standingQueueFrames) {
        extraParts.push('queue=' + metrics.standingQueueFrames.median);
      }
      if (metrics.droppedFramesPerBurst) {
        extraParts.push('burstDrop=' + metrics.droppedFramesPerBurst.median);
      }
      if (metrics.poolSize) {
        extraParts.push('poolSize=' + metrics.poolSize.median);
      }
      if (metrics.frostUsPerIter) {
        extraParts.push('frost=' + metrics.frostUsPerIter.median.toFixed(TWO_DECIMALS) + ' us');
      }
      const extraSuffix = extraParts.length > 0 ? ' | ' + extraParts.join(' | ') : '';
      lines.push(
        '  ' +
          id.padEnd(16) +
          ' bytes/iter=' +
          (scen.lowerBound ? '>=' : '') +
          metrics.bytesPerIter.median +
          ' B' +
          marker +
          ' | wall=' +
          metrics.usPerIter.median.toFixed(TWO_DECIMALS) +
          ' us | cpu=' +
          metrics.cpuUsPerIter.median.toFixed(TWO_DECIMALS) +
          ' us | maxGcs=' +
          String(scen.maxGcs) +
          extraSuffix
      );
    }
  }
  lines.push('Saved: ' + reportPath);
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Parses CLI flags, executes sequential child-process runs for all selected scenarios, and saves
 * the JSON report and INDEX.jsonl line under --out.
 *
 * @param {readonly string[]} argv - CLI arguments after script path.
 * @returns {Promise<void>}
 */
async function main(argv) {
  let childScenario = '';
  let runs = DEFAULT_RUNS;
  let filter = '';
  let rawLabel = '';
  let rawStep = '';
  let outDir = process.env.PERF_REPORT_DIR || DEFAULT_REPORT_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--child-scenario') {
      childScenario = argv[++i] || '';
    } else if (arg === '--runs') {
      runs = Math.max(1, Math.trunc(Number(argv[++i] || DEFAULT_RUNS)));
    } else if (arg === '--filter') {
      filter = (argv[++i] || '').trim();
    } else if (arg === '--label') {
      rawLabel = argv[++i] || '';
    } else if (arg === '--step') {
      rawStep = argv[++i] || '';
    } else if (arg === '--out') {
      outDir = argv[++i] || outDir;
    } else {
      throw new Error('Unknown argument: ' + arg);
    }
  }

  if (childScenario) {
    await runChildScenario(childScenario);
    return;
  }

  const resolvedOutDir = path.resolve(outDir);
  assertWritableReportDir(resolvedOutDir);

  const filterNeedles = filter
    .split('|')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const selected = SCENARIOS.filter((spec) => {
    if (filterNeedles.length === 0) {
      return true;
    }
    const idLower = spec.id.toLowerCase();
    const titleLower = spec.title.toLowerCase();
    return filterNeedles.some((needle) => idLower.includes(needle) || titleLower.includes(needle));
  });

  if (selected.length === 0) {
    throw new Error('No perf scenarios matched --filter ' + JSON.stringify(filter));
  }

  const cpus = os.cpus();
  const host = {
    node: process.version,
    v8: process.versions.v8,
    ffmpeg: readFfmpegBanner(),
    cpuModel: cpus[0] ? cpus[0].model.trim() : 'unknown',
    cpuCount: cpus.length,
    osRelease: os.platform() + '-' + os.release() + '-' + os.arch(),
    loadAvgStart: os.loadavg().map((n) => Number(n.toFixed(TWO_DECIMALS))),
  };
  const hostHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        node: host.node,
        v8: host.v8,
        cpuModel: host.cpuModel,
        cpuCount: host.cpuCount,
        osRelease: host.osRelease,
      })
    )
    .digest('hex')
    .slice(0, HASH_LEN);
  const worktreeHash = crypto.createHash('sha256').update(ROOT).digest('hex').slice(0, HASH_LEN);

  const childEnv = buildIsolatedChildEnv();
  /** @type {Record<string, unknown>} */
  const scenarioResults = {};

  process.stderr.write('[perf] running ' + selected.length + ' scenario(s) x ' + runs + ' run(s) ...\n');

  for (let scenIdx = 0; scenIdx < selected.length; scenIdx++) {
    const spec = selected[scenIdx];
    /** @type {Array<Record<string, unknown>>} */
    const rawSamples = [];
    let skippedReason = '';
    for (let runIdx = 0; runIdx < runs; runIdx++) {
      process.stderr.write(
        '[perf ' +
          (scenIdx + 1) +
          '/' +
          selected.length +
          '] ' +
          spec.id +
          ' (run ' +
          (runIdx + 1) +
          '/' +
          runs +
          '): ' +
          spec.title +
          ' ...\n'
      );
      const runStartMs = performance.now();
      const stdout = await runChildProcessScenario(spec.id, childEnv);
      const elapsedSec = ((performance.now() - runStartMs) / MS_PER_SECOND).toFixed(TWO_DECIMALS);
      const lastLine = stdout.trim().split('\n').pop() || '{}';
      const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(lastLine));
      if (parsed && parsed.status === 'skipped') {
        skippedReason = String(parsed.reason || 'unavailable');
        process.stderr.write('  -> ' + spec.id + ' skipped (' + skippedReason + ')\n');
        break;
      }
      process.stderr.write('  -> ' + spec.id + ' run ' + (runIdx + 1) + '/' + runs + ' done in ' + elapsedSec + 's\n');
      rawSamples.push(parsed);
    }

    if (skippedReason) {
      scenarioResults[spec.id] = {
        id: spec.id,
        title: spec.title,
        group: spec.group,
        status: 'skipped',
        reason: skippedReason,
        runs: 0,
        metrics: {},
        samples: [],
      };
      continue;
    }

    if (spec.kind === 'startup') {
      scenarioResults[spec.id] = {
        id: spec.id,
        title: spec.title,
        group: spec.group,
        status: 'ok',
        runs: rawSamples.length,
        metrics: summarizeMetricSamples(rawSamples, STARTUP_METRIC_KEYS),
        samples: rawSamples,
      };
    } else if (spec.kind === 'digest') {
      scenarioResults[spec.id] = {
        id: spec.id,
        title: spec.title,
        group: spec.group,
        status: 'ok',
        ...aggregateDigestRuns(/** @type {Array<{ digests?: Record<string, string> }>} */ (rawSamples)),
      };
    } else if (spec.kind === 'media') {
      const firstMedia = rawSamples[0] || {};
      const mediaKeys =
        spec.metricKeys && spec.metricKeys.length > 0
          ? spec.metricKeys
          : Object.keys(firstMedia).filter((k) => typeof firstMedia[k] === 'number');
      scenarioResults[spec.id] = {
        id: spec.id,
        title: spec.title,
        group: spec.group,
        status: 'ok',
        runs: rawSamples.length,
        metrics: summarizeMetricSamples(rawSamples, mediaKeys),
        samples: rawSamples,
      };
    } else {
      const heapSamples = /** @type {import('./helpers/measure').SampleResult[]} */ (
        /** @type {unknown} */ (rawSamples)
      );
      const aggregated = aggregateScenarioRuns(heapSamples, {
        warmup: spec.warmup,
        iterations: spec.iterations,
      });
      const extraMetrics =
        spec.extraMetricKeys && spec.extraMetricKeys.length > 0
          ? summarizeMetricSamples(rawSamples, spec.extraMetricKeys)
          : null;
      scenarioResults[spec.id] = {
        id: spec.id,
        title: spec.title,
        group: spec.group,
        status: 'ok',
        ...aggregated,
        metrics: extraMetrics ? Object.freeze({...aggregated.metrics, ...extraMetrics}) : aggregated.metrics,
      };
    }
  }

  const commit = readGitStdout(['rev-parse', '--short=7', 'HEAD']);
  const describe = readGitStdout(['describe', '--tags', '--always', '--dirty']);
  const dirty = Boolean(readGitStdout(['status', '--porcelain']));
  const {step, label} = resolveStepAndLabel(rawStep, rawLabel);

  const createdAt = new Date().toISOString();
  const utcCompact = createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const fileName = utcCompact + '-' + commit + (dirty ? '-dirty' : '') + '-' + step + '-' + label + '.json';
  const reportPath = path.join(resolvedOutDir, fileName);
  const indexPath = path.join(resolvedOutDir, 'INDEX.jsonl');

  const report = {
    schema: SCHEMA_VERSION,
    harness: HARNESS_NAME,
    createdAt,
    step,
    label,
    commit,
    describe,
    dirty,
    runs,
    filter: filter || null,
    samplerFlags: SAMPLER_FLAGS,
    hostHash,
    worktreeHash,
    host,
    scenarios: scenarioResults,
  };

  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  const indexEntry = {
    createdAt,
    commit,
    dirty,
    step,
    label,
    harness: HARNESS_NAME,
    schema: SCHEMA_VERSION,
    hostHash,
    worktreeHash,
    file: fileName,
  };
  fs.appendFileSync(indexPath, JSON.stringify(indexEntry) + '\n', 'utf8');

  printRunSummary(report, reportPath);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
    process.exit(1);
  });
}

module.exports = {
  SCENARIOS,
};
