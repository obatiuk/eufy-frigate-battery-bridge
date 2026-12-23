// Verify: SDK MP4 recording spool size cap/cleanup, ffprobe stream inspection, and real-FFmpeg
// MP4-to-Annex-B/ADTS demuxing (with AAC, silent, and HEVC) in sdk-mp4-demux.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for SDK MP4 backfill spooling and real-FFmpeg demuxing
 * (src/adapters/eufy/eufy-sdk/sdk-mp4-demux.js).
 */
'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../../../../helpers/test-env');

const {
  MAX_RECORDING_BYTES,
  createSdkRecordingSpool,
  probeMp4Streams,
  demuxMp4ToElementaryStreams,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-mp4-demux');

/**
 * Generates a short synthetic non-fragmented MP4 test fixture (`moov` at end) via `ffmpeg`.
 *
 * @param {string} outPath - Output MP4 file path.
 * @param {{ codec: 'libx264'|'libx265', withAudio: boolean, audioOnly?: boolean }} spec - Fixture spec.
 */
function makeMp4Fixture(outPath, spec) {
  /** @type {string[]} */
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (!spec.audioOnly) {
    args.push('-f', 'lavfi', '-i', 'testsrc=duration=0.5:size=160x120:rate=10');
  }
  if (spec.withAudio || spec.audioOnly) {
    args.push('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5');
  }
  if (!spec.audioOnly) {
    args.push('-c:v', spec.codec, '-pix_fmt', 'yuv420p', '-g', '5');
  }
  if (spec.withAudio || spec.audioOnly) {
    args.push('-c:a', 'aac', '-b:a', '32k', '-ar', '16000', '-ac', '1');
  }
  if (!spec.audioOnly) {
    args.push('-shortest');
  }
  args.push(outPath);
  execFileSync('ffmpeg', args);
}

/**
 * Returns true when `buf` contains an Annex-B start code (`00 00 01` or `00 00 00 01`).
 *
 * @param {Buffer} buf - Elementary video buffer.
 * @returns {boolean}
 */
function hasAnnexBStartCode(buf) {
  return buf.indexOf(Buffer.from([0, 0, 0, 1])) >= 0 || buf.indexOf(Buffer.from([0, 0, 1])) >= 0;
}

describe('SDK MP4 spool and real-FFmpeg demux (src/adapters/eufy/eufy-sdk/sdk-mp4-demux.js)', () => {
  let fixtureDir = '';
  let h264AacPath = '';
  let silentH264Path = '';
  let hevcPath = '';
  let audioOnlyPath = '';

  before(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-sdk-demux-fix-'));
    h264AacPath = path.join(fixtureDir, 'h264-aac.mp4');
    silentH264Path = path.join(fixtureDir, 'h264-silent.mp4');
    hevcPath = path.join(fixtureDir, 'hevc.mp4');
    audioOnlyPath = path.join(fixtureDir, 'audio-only.mp4');
    makeMp4Fixture(h264AacPath, {codec: 'libx264', withAudio: true});
    makeMp4Fixture(silentH264Path, {codec: 'libx264', withAudio: false});
    makeMp4Fixture(hevcPath, {codec: 'libx265', withAudio: false});
    makeMp4Fixture(audioOnlyPath, {codec: 'libx264', withAudio: true, audioOnly: true});
  });

  after(() => {
    if (fixtureDir) {
      fs.rmSync(fixtureDir, {recursive: true, force: true});
    }
  });

  it('Verify: exports 128 MiB MAX_RECORDING_BYTES and enforces spool maxBytes and idempotent cleanup', async () => {
    assert.equal(MAX_RECORDING_BYTES, 128 * 1024 * 1024);

    const spool = await createSdkRecordingSpool({maxBytes: 10});
    const spoolDir = path.dirname(spool.filePath);
    assert.equal(fs.existsSync(spoolDir), true);
    await spool.write(new Uint8Array([1, 2, 3, 4, 5]));
    await spool.write(new Uint8Array([6, 7, 8, 9, 10]));
    await spool.finish();
    assert.deepEqual(fs.readFileSync(spool.filePath), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    await spool.cleanup();
    await spool.cleanup();
    assert.equal(fs.existsSync(spoolDir), false);

    const capped = await createSdkRecordingSpool({maxBytes: 8});
    const cappedDir = path.dirname(capped.filePath);
    await capped.write(new Uint8Array(6));
    await assert.rejects(() => capped.write(new Uint8Array(4)), /max size|exceeds/i);
    await capped.cleanup();
    assert.equal(fs.existsSync(cappedDir), false);
  });

  it('Verify: probeMp4Streams identifies H264+AAC, silent H264, HEVC, and rejects audio-only/abort', async () => {
    const h264Info = await probeMp4Streams(h264AacPath);
    assert.equal(h264Info.videoCodec, 'H264');
    assert.equal(h264Info.hasAudio, true);
    assert.equal(h264Info.audioCodec, 'aac');

    const silentInfo = await probeMp4Streams(silentH264Path);
    assert.equal(silentInfo.videoCodec, 'H264');
    assert.equal(silentInfo.hasAudio, false);

    const hevcInfo = await probeMp4Streams(hevcPath);
    assert.equal(hevcInfo.videoCodec, 'H265');
    assert.equal(hevcInfo.hasAudio, false);

    await assert.rejects(() => probeMp4Streams(audioOnlyPath), /video/i);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => probeMp4Streams(h264AacPath, {signal: ac.signal}), /abort|cancel/i);
  });

  it('Verify: demuxMp4ToElementaryStreams emits Annex-B video + ADTS AAC for H264, silent H264, and HEVC', async () => {
    /** @type {Uint8Array[]} */
    const vChunks = [];
    /** @type {Uint8Array[]} */
    const aChunks = [];
    const h264Job = demuxMp4ToElementaryStreams(h264AacPath, {
      audioEnabled: true,
      onVideoChunk: (chunk) => vChunks.push(chunk),
      onAudioChunk: (chunk) => aChunks.push(chunk),
    });
    const h264Meta = await h264Job.done;
    assert.equal(h264Meta.videoCodec, 'H264');
    assert.equal(h264Meta.hasAudio, true);
    const vBuf = Buffer.concat(vChunks);
    const aBuf = Buffer.concat(aChunks);
    assert.equal(vBuf.byteLength > 0 && hasAnnexBStartCode(vBuf), true);
    assert.equal(aBuf.byteLength > 0 && aBuf[0] === 0xff && (aBuf[1] & 0xf0) === 0xf0, true);

    /** @type {Uint8Array[]} */
    const silentV = [];
    /** @type {Uint8Array[]} */
    const silentA = [];
    const silentJob = demuxMp4ToElementaryStreams(silentH264Path, {
      audioEnabled: true,
      onVideoChunk: (chunk) => silentV.push(chunk),
      onAudioChunk: (chunk) => silentA.push(chunk),
    });
    const silentMeta = await silentJob.done;
    assert.equal(silentMeta.videoCodec, 'H264');
    assert.equal(silentMeta.hasAudio, false);
    assert.equal(hasAnnexBStartCode(Buffer.concat(silentV)), true);
    assert.equal(silentA.length, 0);

    /** @type {Uint8Array[]} */
    const hevcV = [];
    const hevcJob = demuxMp4ToElementaryStreams(hevcPath, {
      audioEnabled: false,
      onVideoChunk: (chunk) => hevcV.push(chunk),
    });
    const hevcMeta = await hevcJob.done;
    assert.equal(hevcMeta.videoCodec, 'H265');
    assert.equal(hasAnnexBStartCode(Buffer.concat(hevcV)), true);
  });

  it('Verify: demuxMp4ToElementaryStreams supports mid-demux cancellation and reports invalid MP4 errors', async () => {
    const badPath = path.join(fixtureDir, 'corrupt.mp4');
    fs.writeFileSync(badPath, Buffer.from('not-an-mp4-container'));
    const badJob = demuxMp4ToElementaryStreams(badPath, {
      audioEnabled: true,
      onVideoChunk: () => {},
    });
    await assert.rejects(() => badJob.done);

    const cancelJob = demuxMp4ToElementaryStreams(h264AacPath, {
      audioEnabled: true,
      onVideoChunk: () => {},
    });
    cancelJob.cancel();
    await assert.rejects(() => cancelJob.done, /cancel|abort/i);
  });

  it('Verify: demuxMp4ToElementaryStreams enforces a wall-clock timeout on a hung ffmpeg child', async () => {
    /** @type {string[]} */
    const signals = [];
    const makeFakeChild = () => {
      const proc = new EventEmitter();
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      return Object.assign(proc, {
        stdout,
        stderr,
        stdio: [null, stdout, stderr],
        exitCode: /** @type {number|null} */ (null),
        signalCode: /** @type {NodeJS.Signals|null} */ (null),
        kill(/** @type {NodeJS.Signals} */ sig) {
          signals.push(sig);
          this.signalCode = sig;
          stdout.emit('close');
          proc.emit('close', null);
          return true;
        },
      });
    };

    const spawnFn = /** @type {any} */ (
      (/** @type {string} */ cmd) => {
        const child = makeFakeChild();
        if (cmd === 'ffprobe') {
          queueMicrotask(() => {
            child.stdout.emit('data', JSON.stringify({streams: [{codec_type: 'video', codec_name: 'h264'}]}));
            child.exitCode = 0;
            child.emit('close', 0);
          });
        }
        return child;
      }
    );

    const job = demuxMp4ToElementaryStreams(h264AacPath, {
      audioEnabled: false,
      spawnFn,
      demuxTimeoutMs: 40,
      onVideoChunk: () => {},
    });
    /** @type {ReturnType<typeof setTimeout>|null} */
    let guardTimer = null;
    const outcome = await Promise.race([
      job.done.then(
        () => 'resolved',
        (err) => err
      ),
      new Promise((resolve) => {
        guardTimer = setTimeout(() => resolve('hung'), 300);
      }),
    ]);
    if (guardTimer) {
      clearTimeout(guardTimer);
    }
    assert.equal(outcome instanceof Error, true, 'hung ffmpeg child must reject on timeout');
    assert.match(outcome.message, /timed out/i);
    assert.deepEqual(signals, ['SIGTERM']);
  });

  it('Verify: createSdkRecordingSpool rejects backpressured write when cleanup destroys stream', async (t) => {
    const emitter = new EventEmitter();
    const fakeWs = Object.assign(emitter, {
      destroyed: false,
      write() {
        return false;
      },
      end(/** @type {() => void} */ cb) {
        cb();
      },
      destroy() {
        this.destroyed = true;
        queueMicrotask(() => emitter.emit('close'));
        return this;
      },
    });
    t.mock.method(fs, 'createWriteStream', () => fakeWs);
    const spool = await createSdkRecordingSpool({maxBytes: 1024 * 1024});
    const writePromise = spool.write(Buffer.alloc(256 * 1024));
    await new Promise((resolve) => setImmediate(resolve));
    const cleanupPromise = spool.cleanup();
    /** @type {ReturnType<typeof setTimeout>|null} */
    let guardTimer = null;
    const outcome = await Promise.race([
      writePromise.then(
        () => 'resolved',
        (err) => err
      ),
      new Promise((resolve) => {
        guardTimer = setTimeout(() => resolve('hung'), 300);
      }),
    ]);
    if (guardTimer) {
      clearTimeout(guardTimer);
    }
    await cleanupPromise;
    assert.equal(outcome instanceof Error, true, 'backpressured write must reject instead of hanging on cleanup');
    assert.match(outcome.message, /closed/i);
  });
});
