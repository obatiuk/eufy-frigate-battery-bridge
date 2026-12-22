// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Real-ffmpeg P2P Annex-B HEVC + standalone AAC ADTS decoder runner for PT-26..PT-28:
 *   - PT-26: Backfill-paced P2P decode (HomeBase 3 style 3x video bursts every 200ms + clumped AAC every 2s).
 *   - PT-27: Live-paced P2P decode (1x real-time pacing across 4s of 1080p15 HEVC + 16 kHz mono AAC).
 *   - PT-28: Real-ffmpeg resource footprint (Pss MB, total peakThreads, peakVideoThreads, CPU s, processCount).
 *   - Gracefully reports `skipped (ffmpeg not found)` when ffmpeg is unavailable.
 */
'use strict';

const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {createProcSampler} = require('./proc-stats');
const {
  DEFAULT_CLIP_DURATION_SEC,
  CLIP_FPS,
  CLIP_SAMPLE_RATE,
  AAC_SAMPLES_PER_FRAME,
  resolveFfmpegBin,
  hasFfmpegAvailable,
  ensureCachedMediaClip,
} = require('./media-fixtures');

const BACKFILL_SPEED_MULTIPLIER = 3;
const LIVE_SPEED_MULTIPLIER = 1;
const BACKFILL_BURST_MS = 200;
const BACKFILL_AUDIO_CLUMP_MS = 2_000;
const LIVE_AUDIO_CLUMP_MS = 64;
const MS_PER_SEC = 1_000;
const BYTES_PER_S16LE_SAMPLE = 2;
const P99_QUANTILE = 0.99;
const TWO_DECIMALS = 2;
const GNU_TIME_BIN = '/usr/bin/time';

/**
 * Checks whether /usr/bin/time is present and executable for exact wait4 rusage CPU accounting.
 *
 * @returns {boolean}
 */
function hasGnuTimeBinary() {
  try {
    fs.accessSync(GNU_TIME_BIN, fs.constants.X_OK);
    return true;
  } catch (err) {
    // Fall back to /proc/<pid>/stat CPU ticks when /usr/bin/time is absent.
    return false;
  }
}

/**
 * Parses `/usr/bin/time -f '%U %S %M'` output into user + system CPU seconds, or null if unreadable.
 *
 * @param {string} filePath - Temporary output file written by /usr/bin/time.
 * @returns {number|null}
 */
function readGnuTimeCpuSeconds(filePath) {
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1] || '';
    const parts = lastLine.trim().split(/\s+/);
    if (parts.length < 2) {
      return null;
    }
    const userSec = Number(parts[0]);
    const sysSec = Number(parts[1]);
    if (!Number.isFinite(userSec) || !Number.isFinite(sysSec)) {
      return null;
    }
    return userSec + sysSec;
  } catch (err) {
    // Missing or unreadable /usr/bin/time output falls back to /proc ticks.
    return null;
  }
}

/**
 * Resolves a promise once a ChildProcess emits 'close' (or 'error' before spawn completes).
 *
 * @param {import('node:child_process').ChildProcess} proc - Spawned child process.
 * @returns {Promise<void>}
 */
function waitForChildClose(proc) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    proc.once('close', finish);
    proc.once('error', finish);
  });
}

/**
 * Resolves a promise once a Readable stream emits 'close' or 'end'.
 *
 * @param {import('node:stream').Readable} stream - Child stdout stream.
 * @returns {Promise<void>}
 */
function waitForReadableClose(stream) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    stream.once('close', finish);
    stream.once('end', finish);
    stream.once('error', finish);
  });
}

/**
 * Runs one real-ffmpeg P2P video + standalone AAC audio decode session using exact production argv
 * builders (`buildP2pDecoderArgs` + `buildP2pAudioDecoderArgs`).
 *
 * @param {{
 *   pacing: 'backfill'|'live',
 *   clipDurationSec?: number,
 *   maxSeconds?: number,
 *   collectFootprint?: boolean,
 *   ffmpegBin?: string,
 *   cacheDir?: string,
 * }} opts - Pacing mode, clip duration, and resource footprint collection options.
 * @returns {Promise<{
 *   status: 'ok'|'skipped',
 *   reason?: string,
 *   firstFrameMs?: number,
 *   firstPcmMs?: number,
 *   maxGapMs?: number,
 *   p99GapMs?: number,
 *   framesOut?: number,
 *   framesBeforeEof?: number,
 *   eofTailMs?: number,
 *   pcmBytes?: number,
 *   expectedPcmBytes?: number,
 *   peakPssMB?: number,
 *   peakThreads?: number,
 *   peakVideoThreads?: number,
 *   cpuSec?: number,
 *   cpuMs?: number,
 *   processCount?: number,
 * }>}
 */
async function runP2pDecodeBenchmark(opts) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  if (!hasFfmpegAvailable(ffmpegBin)) {
    return Object.freeze({
      status: 'skipped',
      reason: 'ffmpeg not found',
    });
  }

  const {FRAME} = require('../../../src/infra/config');
  const {buildScaleFilter, buildP2pDecoderArgs, buildP2pAudioDecoderArgs} = require('../../../src/media/decoder');

  const clipDurationSec = opts.clipDurationSec ?? DEFAULT_CLIP_DURATION_SEC;
  const maxSeconds = opts.maxSeconds ?? clipDurationSec;
  const clip = ensureCachedMediaClip({
    ffmpegBin,
    cacheDir: opts.cacheDir,
    durationSec: clipDurationSec,
  });

  const videoSlice = clip.videoAus.slice(0, maxSeconds * CLIP_FPS);
  const audioSlice = clip.audioFrames.slice(0, Math.floor((maxSeconds * CLIP_SAMPLE_RATE) / AAC_SAMPLES_PER_FRAME));

  const videoArgs = [...buildP2pDecoderArgs('hevc', buildScaleFilter(false))];
  const audioArgs = [...buildP2pAudioDecoderArgs()];

  const useGnuTime = Boolean(opts.collectFootprint) && hasGnuTimeBinary();
  const timeTmpDir = useGnuTime ? fs.mkdtempSync(path.join(os.tmpdir(), 'perf-fftime-')) : '';
  const videoTimeFile = useGnuTime ? path.join(timeTmpDir, 'video.time') : '';
  const audioTimeFile = useGnuTime ? path.join(timeTmpDir, 'audio.time') : '';

  try {
    const t0 = performance.now();

    const vProc = useGnuTime
      ? spawn(GNU_TIME_BIN, ['-o', videoTimeFile, '-f', '%U %S %M', '--', ffmpegBin, ...videoArgs], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn(ffmpegBin, videoArgs, {stdio: ['pipe', 'pipe', 'pipe']});

    const aProc = useGnuTime
      ? spawn(GNU_TIME_BIN, ['-o', audioTimeFile, '-f', '%U %S %M', '--', ffmpegBin, ...audioArgs], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn(ffmpegBin, audioArgs, {stdio: ['pipe', 'pipe', 'pipe']});

    vProc.stderr.on('data', () => {});
    aProc.stderr.on('data', () => {});
    vProc.stdin.on('error', () => {});
    aProc.stdin.on('error', () => {});

    /** @type {number[]} */
    const frameTimes = [];
    let pendingYuvBytes = 0;
    vProc.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      pendingYuvBytes += chunk.length;
      while (pendingYuvBytes >= FRAME) {
        pendingYuvBytes -= FRAME;
        frameTimes.push(performance.now() - t0);
      }
    });

    let pcmBytes = 0;
    let firstPcmMs = -1;
    aProc.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      if (firstPcmMs < 0) {
        firstPcmMs = performance.now() - t0;
      }
      pcmBytes += chunk.length;
    });

    const allClosed = Promise.all([
      waitForReadableClose(vProc.stdout),
      waitForReadableClose(aProc.stdout),
      waitForChildClose(vProc),
      waitForChildClose(aProc),
    ]);

    const sampler = opts.collectFootprint
      ? createProcSampler([
          {pid: vProc.pid, role: 'video', followChild: useGnuTime},
          {pid: aProc.pid, role: 'audio', followChild: useGnuTime},
        ])
      : null;

    const isLive = opts.pacing === 'live';
    const speed = isLive ? LIVE_SPEED_MULTIPLIER : BACKFILL_SPEED_MULTIPLIER;
    const burstMs = isLive ? Math.round(MS_PER_SEC / CLIP_FPS) : BACKFILL_BURST_MS;
    const audioClumpMs = isLive ? LIVE_AUDIO_CLUMP_MS : BACKFILL_AUDIO_CLUMP_MS;

    let videoIdx = 0;
    let audioIdx = 0;
    const feedStart = performance.now();

    try {
      await new Promise((resolve) => {
        const step = () => {
          const elapsedScaledMs = (performance.now() - feedStart) * speed;
          const videoMediaSec = elapsedScaledMs / MS_PER_SEC;
          while (videoIdx < videoSlice.length && videoIdx / CLIP_FPS <= videoMediaSec) {
            vProc.stdin.write(videoSlice[videoIdx++]);
          }
          const audioMediaSec = Math.floor(elapsedScaledMs / audioClumpMs) * (audioClumpMs / MS_PER_SEC);
          while (
            audioIdx < audioSlice.length &&
            (audioIdx * AAC_SAMPLES_PER_FRAME) / CLIP_SAMPLE_RATE <= audioMediaSec
          ) {
            aProc.stdin.write(audioSlice[audioIdx++]);
          }
          if (videoIdx >= videoSlice.length && audioIdx >= audioSlice.length) {
            resolve(undefined);
            return;
          }
          const timer = setTimeout(step, burstMs);
          timer.unref();
        };
        step();
      });

      if (sampler) {
        sampler.sampleNow();
      }
      const feedEndMs = performance.now() - t0;
      vProc.stdin.end();
      aProc.stdin.end();
      await allClosed;
      const wallMs = performance.now() - t0;

      const procSummary = sampler ? sampler.stop() : null;

      let maxGapMs = 0;
      /** @type {number[]} */
      const gaps = [];
      for (let i = 1; i < frameTimes.length; i++) {
        const gap = frameTimes[i] - frameTimes[i - 1];
        gaps.push(gap);
        if (gap > maxGapMs) {
          maxGapMs = gap;
        }
      }
      gaps.sort((a, b) => a - b);
      const p99Index = Math.min(gaps.length - 1, Math.floor(gaps.length * P99_QUANTILE));
      const p99GapMs = gaps.length > 0 ? Math.round(gaps[p99Index]) : 0;
      const framesBeforeEof = frameTimes.filter((ts) => ts <= feedEndMs).length;

      let cpuSec = procSummary ? procSummary.cpuSec : 0;
      let cpuMs = procSummary ? procSummary.cpuMs : 0;
      if (useGnuTime) {
        const vCpu = readGnuTimeCpuSeconds(videoTimeFile);
        const aCpu = readGnuTimeCpuSeconds(audioTimeFile);
        if (vCpu !== null && aCpu !== null) {
          cpuSec = Number((vCpu + aCpu).toFixed(TWO_DECIMALS));
          cpuMs = Math.round((vCpu + aCpu) * MS_PER_SEC);
        }
      }

      return Object.freeze({
        status: 'ok',
        firstFrameMs: Math.round(frameTimes[0] ?? -1),
        firstPcmMs: Math.round(firstPcmMs),
        maxGapMs: Math.round(maxGapMs),
        p99GapMs,
        framesOut: frameTimes.length,
        framesBeforeEof,
        eofTailMs: Math.max(0, Math.round(wallMs - feedEndMs)),
        pcmBytes,
        expectedPcmBytes: audioSlice.length * AAC_SAMPLES_PER_FRAME * BYTES_PER_S16LE_SAMPLE,
        ...(procSummary
          ? {
              peakPssMB: procSummary.peakPssMB,
              peakThreads: procSummary.peakThreads,
              peakVideoThreads: procSummary.peakVideoThreads,
              cpuSec,
              cpuMs,
              processCount: 2,
            }
          : {}),
      });
    } finally {
      if (sampler) {
        sampler.stop();
      }
    }
  } finally {
    if (timeTmpDir) {
      fs.rmSync(timeTmpDir, {recursive: true, force: true});
    }
  }
}

module.exports = {
  runP2pDecodeBenchmark,
};
