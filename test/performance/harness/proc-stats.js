// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Linux /proc sampler for real-ffmpeg child processes:
 *   - Reads /proc/<pid>/smaps_rollup (Pss, falling back to VmRSS), /proc/<pid>/status (Threads, VmRSS),
 *     and /proc/<pid>/stat (utime + stime clock ticks).
 *   - Resolves grandchild ffmpeg PIDs via /proc/<pid>/task/<pid>/children when wrapped under /usr/bin/time.
 *   - Tracks co-resident peakPssMB, total peakThreads, peakVideoThreads, and accumulated CPU time.
 */
'use strict';

const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PROC_ROOT = '/proc';
const DEFAULT_SAMPLE_INTERVAL_MS = 15;
const DEFAULT_CLK_TCK = 100;
const KB_PER_MB = 1024;
const MS_PER_SEC = 1000;
const SINGLE_DECIMAL = 1;
const TWO_DECIMALS = 2;

const STAT_UTIME_AFTER_COMM_INDEX = 11;
const STAT_STIME_AFTER_COMM_INDEX = 12;

const VM_RSS_REGEX = /^VmRSS:\s+(\d+)/m;
const THREADS_REGEX = /^Threads:\s+(\d+)/m;
const PSS_REGEX = /^Pss:\s+(\d+)/m;

/** @type {number|null} */
let cachedSystemClkTck = null;

/**
 * @typedef {Readonly<{
 *   pid: number,
 *   pssKB: number,
 *   vmRssKB: number,
 *   threads: number,
 *   cpuTicks: number,
 * }>} ProcessSample
 */

/**
 * @typedef {{
 *   pid: number | undefined,
 *   role?: string,
 *   followChild?: boolean,
 * }} TrackedProcessTarget
 */

/**
 * @typedef {Readonly<{
 *   peakPssKB: number,
 *   peakPssMB: number,
 *   peakThreads: number,
 *   peakVideoThreads: number,
 *   cpuTicks: number,
 *   cpuMs: number,
 *   cpuSec: number,
 * }>} ProcSamplerSummary
 */

/**
 * Queries POSIX CLK_TCK once per process, falling back to 100 Hz if getconf is unavailable.
 *
 * @returns {number}
 */
function resolveSystemClkTck() {
  if (cachedSystemClkTck !== null) {
    return cachedSystemClkTck;
  }
  try {
    const out = execFileSync('getconf', ['CLK_TCK'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parsed = Number(out);
    cachedSystemClkTck = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLK_TCK;
  } catch (err) {
    // Fallback to standard Linux USER_HZ (100) when getconf is absent.
    cachedSystemClkTck = DEFAULT_CLK_TCK;
  }
  return cachedSystemClkTck;
}

/**
 * Parses utime + stime clock ticks from a single /proc/<pid>/stat line, safely skipping past the
 * parenthesized comm field even when comm contains spaces or nested parentheses.
 *
 * @param {string} statText - Raw /proc/<pid>/stat contents.
 * @returns {number}
 */
function parseProcStatTicks(statText) {
  const closeParenIdx = statText.lastIndexOf(')');
  if (closeParenIdx < 0) {
    return 0;
  }
  const fields = statText
    .slice(closeParenIdx + 2)
    .trim()
    .split(/\s+/);
  const utime = Number(fields[STAT_UTIME_AFTER_COMM_INDEX] || 0);
  const stime = Number(fields[STAT_STIME_AFTER_COMM_INDEX] || 0);
  return (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0);
}

/**
 * Reads a single instantaneous /proc/<pid> resource snapshot, returning null if the process has
 * exited or /proc is unavailable on the host OS.
 *
 * @param {number} pid - Target OS process ID.
 * @param {{ procRoot?: string }} [opts={}] - Optional synthetic /proc root override for tests.
 * @returns {ProcessSample|null}
 */
function readProcessSample(pid, opts = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const procRoot = opts.procRoot || DEFAULT_PROC_ROOT;
  const pidDir = path.join(procRoot, String(pid));

  try {
    const statusText = fs.readFileSync(path.join(pidDir, 'status'), 'utf8');
    const vmRssMatch = VM_RSS_REGEX.exec(statusText);
    const threadsMatch = THREADS_REGEX.exec(statusText);
    const vmRssKB = vmRssMatch ? Number(vmRssMatch[1]) : 0;
    const threads = threadsMatch ? Number(threadsMatch[1]) : 0;

    let pssKB = vmRssKB;
    try {
      const rollupText = fs.readFileSync(path.join(pidDir, 'smaps_rollup'), 'utf8');
      const pssMatch = PSS_REGEX.exec(rollupText);
      if (pssMatch) {
        pssKB = Number(pssMatch[1]);
      }
    } catch (err) {
      // Fall back to VmRSS when smaps_rollup is absent or restricted.
    }

    const statText = fs.readFileSync(path.join(pidDir, 'stat'), 'utf8');
    const cpuTicks = parseProcStatTicks(statText);

    return Object.freeze({
      pid,
      pssKB,
      vmRssKB,
      threads,
      cpuTicks,
    });
  } catch (err) {
    // Process exited mid-read or /proc is not mounted on non-Linux hosts.
    return null;
  }
}

/**
 * Resolves the first child PID from /proc/<pid>/task/<pid>/children when following a wrapper
 * process (such as /usr/bin/time), returning null before fork() or after child exit.
 *
 * @param {number} wrapperPid - Wrapper process ID.
 * @param {string} procRoot - Root path of procfs.
 * @returns {number|null}
 */
function resolveFirstChildPid(wrapperPid, procRoot) {
  const childrenPath = path.join(procRoot, String(wrapperPid), 'task', String(wrapperPid), 'children');
  try {
    const raw = fs.readFileSync(childrenPath, 'utf8').trim();
    if (!raw) {
      return null;
    }
    const firstToken = raw.split(/\s+/)[0];
    const childPid = Number(firstToken);
    return Number.isInteger(childPid) && childPid > 0 ? childPid : null;
  } catch (err) {
    // Wrapper process or task children file no longer exists.
    return null;
  }
}

/**
 * Creates a periodic /proc sampler across one or more spawned decoder child processes.
 *
 * @param {ReadonlyArray<number | TrackedProcessTarget>} rawTargets - PIDs or target descriptors.
 * @param {{
 *   procRoot?: string,
 *   intervalMs?: number,
 *   clkTck?: number,
 *   autoInterval?: boolean,
 * }} [opts={}] - Sampling interval and test overrides.
 * @returns {{
 *   sampleNow: () => void,
 *   stop: () => ProcSamplerSummary,
 * }}
 */
function createProcSampler(rawTargets, opts = {}) {
  const procRoot = opts.procRoot || DEFAULT_PROC_ROOT;
  const intervalMs = Math.max(1, Math.trunc(opts.intervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS));
  const clkTck = opts.clkTck ?? resolveSystemClkTck();

  /** @type {TrackedProcessTarget[]} */
  const targets = rawTargets.map((entry) => (typeof entry === 'number' ? {pid: entry} : entry));

  /** @type {Map<number, number>} */
  const lastCpuTicksByPid = new Map();
  let peakPssKB = 0;
  let peakThreads = 0;
  let peakVideoThreads = 0;

  const sampleNow = () => {
    let coResidentPssKB = 0;
    let coResidentThreads = 0;
    let videoThreads = 0;

    for (const target of targets) {
      if (typeof target.pid !== 'number' || target.pid <= 0) {
        continue;
      }
      const sampledPid = target.followChild ? resolveFirstChildPid(target.pid, procRoot) : target.pid;
      if (!sampledPid) {
        continue;
      }
      const sample = readProcessSample(sampledPid, {procRoot});
      if (!sample) {
        continue;
      }
      lastCpuTicksByPid.set(sampledPid, sample.cpuTicks);
      coResidentPssKB += sample.pssKB;
      coResidentThreads += sample.threads;
      if (target.role === 'video' && sample.threads > videoThreads) {
        videoThreads = sample.threads;
      }
    }

    if (coResidentPssKB > peakPssKB) {
      peakPssKB = coResidentPssKB;
    }
    if (coResidentThreads > peakThreads) {
      peakThreads = coResidentThreads;
    }
    if (videoThreads > peakVideoThreads) {
      peakVideoThreads = videoThreads;
    }
  };

  /** @type {NodeJS.Timeout|null} */
  let timer = null;
  if (opts.autoInterval !== false) {
    sampleNow();
    timer = setInterval(sampleNow, intervalMs);
    timer.unref();
  }

  const buildSummary = () => {
    let cpuTicks = 0;
    for (const ticks of lastCpuTicksByPid.values()) {
      cpuTicks += ticks;
    }
    const cpuMs = Math.round((cpuTicks * MS_PER_SEC) / clkTck);
    return Object.freeze({
      peakPssKB,
      peakPssMB: Number((peakPssKB / KB_PER_MB).toFixed(SINGLE_DECIMAL)),
      peakThreads,
      peakVideoThreads,
      cpuTicks,
      cpuMs,
      cpuSec: Number((cpuMs / MS_PER_SEC).toFixed(TWO_DECIMALS)),
    });
  };

  return {
    sampleNow,
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return buildSummary();
    },
  };
}

module.exports = {
  createProcSampler,
};
