// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Bounded temp-file MP4 spooling, ffprobe stream inspection, and single-pass FFmpeg demuxing
 * into Annex-B H.264/H.265 video + ADTS AAC audio elementary streams for ha-eufy-sdk-bridge backfill.
 */
'use strict';

const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ManagedTimer} = require('../../../infra/timers');
const {EUFY_ERROR_CODES} = require('../contract');
const {AnnexBAccessUnitFramer, openSdkRecordingDownload} = require('./sdk-media');

/** @typedef {import("./sdk-media").SdkStreamFetchLike} SdkStreamFetchLike */
/** @typedef {import("../contract").EufyErrorCode} EufyErrorCode */

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB;
const MAX_RECORDING_MIB = 128;
const MAX_RECORDING_BYTES = MAX_RECORDING_MIB * BYTES_PER_MIB;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_DEMUX_TIMEOUT_MS = 120000;
const KILL_ESCALATION_MS = 2000;
const MAX_PROBE_STDOUT_BYTES = 65536;
const MAX_STDERR_BYTES = 4096;
const SPOOL_DIR_PREFIX = 'eufy-sdk-rec-';
const SPOOL_FILE_NAME = 'clip.mp4';
const HEVC_CODEC_REGEX = /^(?:hevc|h265)$/i;
const H264_CODEC_REGEX = /^(?:h264|avc1?)$/i;
const AAC_CODEC_REGEX = /^aac$/i;

/**
 * @typedef {Readonly<{
 *   videoCodec: 'H264'|'H265',
 *   hasAudio: boolean,
 *   audioCodec: string,
 * }>} Mp4StreamProbe
 */
/**
 * @typedef {{
 *   filePath: string,
 *   write: (chunk: Uint8Array) => Promise<void>,
 *   finish: () => Promise<void>,
 *   cleanup: () => Promise<void>,
 * }} SdkRecordingSpool
 */
/**
 * @typedef {Readonly<{
 *   cancel: () => void,
 *   done: Promise<Mp4StreamProbe>,
 * }>} DemuxJobHandle
 */

/**
 * Appends `chunk` to a bounded UTF-8 diagnostic tail buffer string.
 *
 * @param {string} current - Existing tail string.
 * @param {Buffer|Uint8Array|string} chunk - Newly read stderr chunk.
 * @returns {string}
 */
function appendBoundedStderr(current, chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  const combined = current + text;
  return combined.length > MAX_STDERR_BYTES ? combined.slice(-MAX_STDERR_BYTES) : combined;
}

/**
 * Sends `SIGTERM` to a child process and schedules an `.unref()` `SIGKILL` escalation after `2s`.
 *
 * @param {import('node:child_process').ChildProcess} proc - Child process to stop.
 * @returns {() => void} Cleanup function clearing the escalation timer.
 */
function terminateChildWithEscalation(proc) {
  try {
    proc.kill('SIGTERM');
  } catch (err) {
    // Ignore ESRCH when child exited concurrently.
  }
  const killTimer = new ManagedTimer();
  killTimer.after(KILL_ESCALATION_MS, () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch (err) {
        // Ignore ESRCH during escalation.
      }
    }
  });
  return () => killTimer.clear();
}

/**
 * Creates a temp-file MP4 recording spool enforcing `maxBytes`, write serialization with
 * `drain` backpressure, and idempotent cleanup.
 *
 * @param {{ maxBytes?: number }} [opts={}] - Optional spool byte cap override.
 * @returns {Promise<SdkRecordingSpool>}
 */
async function createSdkRecordingSpool(opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : MAX_RECORDING_BYTES;
  const dirPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), SPOOL_DIR_PREFIX));
  const filePath = path.join(dirPath, SPOOL_FILE_NAME);
  const ws = fs.createWriteStream(filePath);
  /** @type {Error|null} */
  let writeError = null;
  let totalBytes = 0;
  let cleaned = false;
  let finished = false;
  /** @type {Promise<void>} */
  let writeChain = Promise.resolve();

  ws.on('error', (err) => {
    writeError = err instanceof Error ? err : new Error(String(err));
  });

  /**
   * @param {Buffer} buf - Chunk buffer to flush sequentially.
   * @returns {Promise<void>}
   */
  const writeOne = (buf) =>
    new Promise((resolve, reject) => {
      if (cleaned || ws.destroyed) {
        reject(new Error('recording spool closed'));
        return;
      }
      if (writeError) {
        reject(writeError);
        return;
      }
      const ac = new AbortController();
      const onError = (/** @type {Error} */ err) => {
        ac.abort();
        reject(err);
      };
      const onClose = () => {
        ac.abort();
        reject(writeError || new Error('recording spool closed'));
      };
      const onDrain = () => {
        ac.abort();
        resolve();
      };
      ws.once('error', onError);
      ws.once('close', onClose);
      const ok = ws.write(buf, (err) => {
        if (err) {
          ws.off('error', onError);
          ws.off('close', onClose);
          ac.abort();
          reject(err);
        }
      });
      if (ok) {
        ws.off('error', onError);
        ws.off('close', onClose);
        resolve();
        return;
      }
      ac.signal.addEventListener(
        'abort',
        () => {
          ws.off('error', onError);
          ws.off('close', onClose);
          ws.off('drain', onDrain);
        },
        {once: true}
      );
      ws.once('drain', onDrain);
    });

  return {
    filePath,
    write(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        const err = new Error('recording exceeds max size (' + maxBytes + ' bytes)');
        writeError = err;
        return Promise.reject(err);
      }
      const next = writeChain.then(() => writeOne(buf));
      writeChain = next.catch(() => {
        // Latch failure on caller promise without poisoning chain rejection handling.
      });
      return next;
    },
    async finish() {
      await writeChain;
      if (writeError) {
        throw writeError;
      }
      if (finished || cleaned) {
        return;
      }
      finished = true;
      await new Promise((resolve, reject) => {
        const onError = (/** @type {Error} */ err) => reject(err);
        ws.once('error', onError);
        ws.end(() => {
          ws.off('error', onError);
          if (writeError) {
            reject(writeError);
          } else {
            resolve(undefined);
          }
        });
      });
    },
    async cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      try {
        if (!ws.destroyed) {
          ws.destroy();
        }
      } catch (err) {
        // Ignore stream destroy errors during idempotent cleanup.
      }
      await fs.promises.rm(dirPath, {recursive: true, force: true});
    },
  };
}

/**
 * Parses `ffprobe -of json` stdout into a validated `Mp4StreamProbe`.
 *
 * @param {string} rawJson - UTF-8 JSON output from `ffprobe`.
 * @returns {Mp4StreamProbe}
 */
function parseProbeJson(rawJson) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error('invalid ffprobe JSON output', {cause: err});
  }
  const streams =
    parsed && typeof parsed === 'object' && Array.isArray(/** @type {Record<string, unknown>} */ (parsed).streams)
      ? /** @type {Array<Record<string, unknown>>} */ (/** @type {Record<string, unknown>} */ (parsed).streams)
      : [];
  /** @type {'H264'|'H265'|''} */
  let videoCodec = '';
  let hasAudio = false;
  let audioCodec = '';
  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') {
      continue;
    }
    const kind = typeof stream.codec_type === 'string' ? stream.codec_type : '';
    const codec = typeof stream.codec_name === 'string' ? stream.codec_name : '';
    if (kind === 'video' && !videoCodec) {
      if (HEVC_CODEC_REGEX.test(codec)) {
        videoCodec = 'H265';
      } else if (H264_CODEC_REGEX.test(codec)) {
        videoCodec = 'H264';
      }
    } else if (kind === 'audio' && !hasAudio) {
      hasAudio = true;
      audioCodec = codec.toLowerCase();
    }
  }
  if (!videoCodec) {
    throw new Error('MP4 recording has no supported H264/H265 video stream');
  }
  return Object.freeze({videoCodec, hasAudio, audioCodec});
}

/**
 * Probes an MP4 file with `ffprobe` to detect H.264/HEVC video and optional audio codecs.
 *
 * @param {string} filePath - Path to local spooled MP4 recording.
 * @param {{
 *   spawnFn?: typeof spawn,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [opts={}] - Optional spawn double, cancellation signal, and timeout.
 * @returns {Promise<Mp4StreamProbe>}
 */
function probeMp4Streams(filePath, opts = {}) {
  const spawnFn = opts.spawnFn || spawn;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const signal = opts.signal;
  if (signal && signal.aborted) {
    return Promise.reject(new Error('MP4 probe cancelled'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutText = '';
    let stderrText = '';
    const timer = new ManagedTimer();
    /** @type {(() => void)|null} */
    let clearKillTimer = null;

    const proc = spawnFn(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', filePath],
      {stdio: ['ignore', 'pipe', 'pipe']}
    );

    const stopProc = () => {
      if (!clearKillTimer) {
        clearKillTimer = terminateChildWithEscalation(proc);
      }
    };
    const onAbort = () => {
      aborted = true;
      stopProc();
    };
    const cleanup = () => {
      timer.clear();
      if (clearKillTimer) {
        clearKillTimer();
        clearKillTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const finishErr = (/** @type {Error} */ err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, {once: true});
    }
    timer.after(timeoutMs, () => {
      timedOut = true;
      stopProc();
    });

    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        if (stdoutText.length < MAX_PROBE_STDOUT_BYTES) {
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          stdoutText += text.slice(0, MAX_PROBE_STDOUT_BYTES - stdoutText.length);
        }
      });
    }
    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        stderrText = appendBoundedStderr(stderrText, chunk);
      });
    }
    proc.once('error', (err) => finishErr(new Error('ffprobe spawn failed: ' + err.message, {cause: err})));
    proc.once('close', (code) => {
      if (settled) {
        return;
      }
      if (aborted) {
        finishErr(new Error('MP4 probe cancelled'));
        return;
      }
      if (timedOut) {
        finishErr(new Error('MP4 probe timed out after ' + timeoutMs + 'ms'));
        return;
      }
      if (code !== 0) {
        const detail = stderrText.trim() || 'exit code ' + String(code);
        finishErr(new Error('ffprobe failed: ' + detail));
        return;
      }
      try {
        const info = parseProbeJson(stdoutText);
        settled = true;
        cleanup();
        resolve(info);
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/**
 * Builds single-pass FFmpeg demux arguments extracting Annex-B video (`pipe:1`) and optional ADTS AAC (`pipe:3`).
 *
 * @param {string} filePath - Path to local spooled MP4 recording.
 * @param {Mp4StreamProbe} probe - Detected video/audio codec summary.
 * @param {boolean} pipeAudio - Whether to output ADTS AAC audio on `pipe:3`.
 * @returns {string[]}
 */
function buildDemuxFfmpegArgs(filePath, probe, pipeAudio) {
  const isHevc = probe.videoCodec === 'H265';
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    filePath,
    '-map',
    '0:v:0',
    '-c:v',
    'copy',
    '-bsf:v',
    isHevc ? 'hevc_mp4toannexb' : 'h264_mp4toannexb',
    '-f',
    isHevc ? 'hevc' : 'h264',
    'pipe:1',
  ];
  if (pipeAudio) {
    args.push('-map', '0:a:0');
    if (AAC_CODEC_REGEX.test(probe.audioCodec)) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-c:a', 'aac', '-b:a', '32k', '-ar', '16000', '-ac', '1');
    }
    args.push('-f', 'adts', 'pipe:3');
  }
  return args;
}

/**
 * Probes and demuxes a local MP4 file via one FFmpeg process into Annex-B video and optional ADTS AAC chunks,
 * waiting for both process exit and pipe `close` events so tail bytes are never dropped.
 *
 * @param {string} filePath - Path to local spooled MP4 recording.
 * @param {{
 *   audioEnabled?: boolean,
 *   signal?: AbortSignal,
 *   spawnFn?: typeof spawn,
 *   probeTimeoutMs?: number,
 *   demuxTimeoutMs?: number,
 *   onVideoChunk: (chunk: Uint8Array, meta: { videoCodec: 'H264'|'H265' }) => void,
 *   onAudioChunk?: (chunk: Uint8Array) => void,
 * }} opts - Demux callbacks, cancellation, and test doubles.
 * @returns {DemuxJobHandle}
 */
function demuxMp4ToElementaryStreams(filePath, opts) {
  const spawnFn = opts.spawnFn || spawn;
  const audioEnabled = opts.audioEnabled !== false;
  const demuxTimeoutMs =
    typeof opts.demuxTimeoutMs === 'number' && opts.demuxTimeoutMs > 0 ? opts.demuxTimeoutMs : DEFAULT_DEMUX_TIMEOUT_MS;
  const ac = new AbortController();
  let cancelled = false;
  /** @type {(() => void)|null} */
  let activeStop = null;

  const cancel = () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    ac.abort();
    if (activeStop) {
      activeStop();
    }
  };
  const onCallerAbort = () => cancel();
  if (opts.signal) {
    if (opts.signal.aborted) {
      cancel();
    } else {
      opts.signal.addEventListener('abort', onCallerAbort, {once: true});
    }
  }

  const done = (async () => {
    try {
      const probe = await probeMp4Streams(filePath, {
        spawnFn,
        signal: ac.signal,
        timeoutMs: opts.probeTimeoutMs,
      });
      if (cancelled) {
        throw new Error('MP4 demux cancelled');
      }
      const pipeAudio = Boolean(probe.hasAudio && audioEnabled && typeof opts.onAudioChunk === 'function');
      const args = buildDemuxFfmpegArgs(filePath, probe, pipeAudio);
      await new Promise((resolve, reject) => {
        let settled = false;
        let exited = false;
        let timedOut = false;
        let videoClosed = false;
        let audioClosed = !pipeAudio;
        /** @type {number|null} */
        let exitCode = null;
        let stderrText = '';
        const demuxTimer = new ManagedTimer();
        /** @type {(() => void)|null} */
        let clearKillTimer = null;

        const proc = spawnFn('ffmpeg', args, {
          stdio: pipeAudio ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        });
        activeStop = () => {
          if (!clearKillTimer) {
            clearKillTimer = terminateChildWithEscalation(proc);
          }
        };
        const finishCleanup = () => {
          activeStop = null;
          demuxTimer.clear();
          if (clearKillTimer) {
            clearKillTimer();
            clearKillTimer = null;
          }
        };
        const maybeSettle = () => {
          if (settled || !exited || !videoClosed || !audioClosed) {
            return;
          }
          settled = true;
          finishCleanup();
          if (cancelled) {
            reject(new Error('MP4 demux cancelled'));
            return;
          }
          if (timedOut) {
            reject(new Error('ffmpeg MP4 demux timed out after ' + demuxTimeoutMs + 'ms'));
            return;
          }
          if (exitCode !== 0) {
            const detail = stderrText.trim() || 'exit code ' + String(exitCode);
            reject(new Error('ffmpeg MP4 demux failed: ' + detail));
            return;
          }
          resolve(undefined);
        };
        demuxTimer.after(demuxTimeoutMs, () => {
          if (settled) {
            return;
          }
          timedOut = true;
          if (activeStop) {
            activeStop();
          }
        });
        const failSpawn = (/** @type {Error} */ err) => {
          if (settled) {
            return;
          }
          settled = true;
          finishCleanup();
          reject(new Error('ffmpeg spawn failed: ' + err.message, {cause: err}));
        };

        if (proc.stdout) {
          const framer = new AnnexBAccessUnitFramer(probe.videoCodec, (accessUnit) => {
            if (!cancelled) {
              opts.onVideoChunk(accessUnit, {videoCodec: probe.videoCodec});
            }
          });
          proc.stdout.on('data', (chunk) => {
            if (!cancelled) {
              framer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
          });
          proc.stdout.once('close', () => {
            if (!cancelled) {
              framer.flush();
            }
            videoClosed = true;
            maybeSettle();
          });
          proc.stdout.once('error', () => {
            videoClosed = true;
            maybeSettle();
          });
        } else {
          videoClosed = true;
        }
        const audioPipe = pipeAudio ? proc.stdio[3] : null;
        if (audioPipe && typeof audioPipe.on === 'function' && typeof opts.onAudioChunk === 'function') {
          const onAudio = opts.onAudioChunk;
          audioPipe.on('data', (chunk) => {
            if (!cancelled) {
              onAudio(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
          });
          audioPipe.once('close', () => {
            audioClosed = true;
            maybeSettle();
          });
          audioPipe.once('error', () => {
            audioClosed = true;
            maybeSettle();
          });
        } else {
          audioClosed = true;
        }
        if (proc.stderr) {
          proc.stderr.on('data', (chunk) => {
            stderrText = appendBoundedStderr(stderrText, chunk);
          });
        }
        proc.once('error', failSpawn);
        proc.once('close', (code) => {
          exited = true;
          exitCode = code;
          maybeSettle();
        });
        if (cancelled) {
          activeStop();
        }
      });
      return probe;
    } finally {
      activeStop = null;
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  })();

  return Object.freeze({cancel, done});
}

/**
 * Streams `GET /recording/<sn>/<name>` into a bounded temp MP4 spool and demuxes into elementary
 * Annex-B video + ADTS AAC audio callbacks while guarding every callback by `isActiveSlot()`.
 *
 * @param {{
 *   httpBaseUrl: string,
 *   serial: string,
 *   storagePath: string,
 *   cipherId?: number,
 *   audioEnabled: boolean,
 *   fetch?: SdkStreamFetchLike,
 *   connectTimeoutMs?: number,
 *   demuxTimeoutMs?: number,
 *   maxBytes?: number,
 *   isActiveSlot: () => boolean,
 *   onStarted: () => void,
 *   onVideoChunk: (chunk: Uint8Array, meta: { videoCodec: 'H264'|'H265' }) => void,
 *   onAudioChunk?: (chunk: Uint8Array) => void,
 *   onFinished: () => void,
 *   onError: (err: unknown) => void,
 *   onSettled: () => void,
 * }} spec - Download pipeline dependencies and callbacks.
 * @returns {Promise<
 *   Readonly<{ ok: true, cancel: () => void, done: Promise<void> }> |
 *   Readonly<{ ok: false, errorCode: EufyErrorCode, error: string, aborted?: boolean }>
 * >}
 */
async function startDemuxedSdkRecordingDownload(spec) {
  /** @type {SdkRecordingSpool} */
  let spool;
  try {
    spool = await createSdkRecordingSpool({maxBytes: spec.maxBytes});
  } catch (err) {
    spec.onSettled();
    return Object.freeze({
      ok: false,
      errorCode: EUFY_ERROR_CODES.FAILED,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!spec.isActiveSlot()) {
    await spool.cleanup();
    spec.onSettled();
    return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, error: 'stopped_by_guard', aborted: true});
  }

  let cancelled = false;
  let settledDone = false;
  /** @type {Error|null} */
  let spoolError = null;
  let errorReported = false;
  /** @type {DemuxJobHandle|null} */
  let demuxJob = null;
  /** @type {(() => void)|null} */
  let cancelHttp = null;
  /** @type {Promise<void>} */
  let pipelineChain = Promise.resolve();
  /** @type {Promise<void>|null} */
  let cleanupPromise = null;
  /** @type {() => void} */
  let resolveDone = () => {};
  const done = new Promise((resolve) => {
    resolveDone = () => resolve(undefined);
  });

  const reportErrorOnce = (/** @type {unknown} */ err) => {
    if (errorReported || cancelled || !spec.isActiveSlot()) {
      return;
    }
    errorReported = true;
    spec.onError(err);
  };
  const cleanupAndSettle = () => {
    if (!cleanupPromise) {
      cleanupPromise = spool.cleanup().finally(() => {
        if (!settledDone) {
          settledDone = true;
          spec.onSettled();
          resolveDone();
        }
      });
    }
    return cleanupPromise;
  };
  const cancel = () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    if (cancelHttp) {
      cancelHttp();
    }
    if (demuxJob) {
      demuxJob.cancel();
    }
    void cleanupAndSettle();
  };

  const failSpool = (/** @type {unknown} */ err) => {
    if (spoolError) {
      return;
    }
    spoolError = err instanceof Error ? err : new Error(String(err));
    reportErrorOnce(spoolError);
    if (cancelHttp) {
      cancelHttp();
    }
    void cleanupAndSettle();
  };

  const streamRes = await openSdkRecordingDownload(
    spec.httpBaseUrl,
    {
      serial: spec.serial,
      storagePath: spec.storagePath,
      ...(spec.cipherId !== undefined ? {cipherId: spec.cipherId} : {}),
    },
    {
      fetch: spec.fetch,
      connectTimeoutMs: spec.connectTimeoutMs,
      onChunk: (chunk) => {
        if (cancelled || spoolError || !spec.isActiveSlot()) {
          return;
        }
        const writeTask = pipelineChain
          .then(() => spool.write(chunk))
          .catch((err) => {
            failSpool(err);
          });
        pipelineChain = writeTask;
        return writeTask;
      },
      onComplete: () => {
        void (async () => {
          try {
            await pipelineChain;
            if (cancelled || spoolError || !spec.isActiveSlot()) {
              return;
            }
            await spool.finish();
            if (cancelled || !spec.isActiveSlot()) {
              return;
            }
            demuxJob = demuxMp4ToElementaryStreams(spool.filePath, {
              audioEnabled: spec.audioEnabled,
              demuxTimeoutMs: spec.demuxTimeoutMs,
              onVideoChunk: (chunk, meta) => {
                if (!cancelled && spec.isActiveSlot()) {
                  spec.onVideoChunk(chunk, meta);
                }
              },
              onAudioChunk: spec.onAudioChunk
                ? (chunk) => {
                    if (!cancelled && spec.isActiveSlot() && spec.onAudioChunk) {
                      spec.onAudioChunk(chunk);
                    }
                  }
                : undefined,
            });
            await demuxJob.done;
            if (!cancelled && spec.isActiveSlot()) {
              spec.onFinished();
            }
          } catch (err) {
            reportErrorOnce(err);
          } finally {
            await cleanupAndSettle();
          }
        })();
      },
      onError: (err) => {
        reportErrorOnce(err);
        void cleanupAndSettle();
      },
    }
  );

  if (!streamRes.ok) {
    await spool.cleanup();
    spec.onSettled();
    resolveDone();
    return Object.freeze({ok: false, errorCode: streamRes.errorCode, error: streamRes.error});
  }
  cancelHttp = streamRes.cancel;
  if (spoolError) {
    streamRes.cancel();
    await cleanupAndSettle();
    const err = /** @type {Error} */ (spoolError);
    return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.FAILED, error: err.message});
  }
  if (cancelled || !spec.isActiveSlot()) {
    streamRes.cancel();
    await cleanupAndSettle();
    return Object.freeze({ok: false, errorCode: EUFY_ERROR_CODES.CLOSED, error: 'stopped_by_guard', aborted: true});
  }
  spec.onStarted();
  void streamRes.done.finally(() => {
    if (cancelled || spoolError) {
      void cleanupAndSettle();
    }
  });
  return Object.freeze({ok: true, cancel, done});
}

module.exports = {
  MAX_RECORDING_BYTES,
  createSdkRecordingSpool,
  probeMp4Streams,
  demuxMp4ToElementaryStreams,
  startDemuxedSdkRecordingDownload,
};
