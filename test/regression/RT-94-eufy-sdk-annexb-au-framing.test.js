// Regression: eufy-sdk MP4 demux emitted raw pipe chunks instead of Annex-B access units,
// causing backfill packets and estClipDuration logs to undercount decoded frames.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression tests for RT-94: Annex-B access-unit framing in sdk-mp4-demux.js.
 */
'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../helpers/test-env');
const {BackfillPlayback} = require('../../src/domain/camera/backfill-playback');
const {demuxMp4ToElementaryStreams} = require('../../src/adapters/eufy/eufy-sdk/sdk-mp4-demux');

/**
 * Generates an MP4 fixture via real `ffmpeg`.
 *
 * @param {string} outPath - Destination MP4 path.
 * @param {{ codec: 'libx264'|'libx265', duration: string, rate: number, gop: number, extraArgs?: string[] }} spec
 *   Fixture options.
 */
function makeMp4(outPath, spec) {
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=' + spec.duration + ':size=160x120:rate=' + String(spec.rate),
    '-c:v',
    spec.codec,
    '-pix_fmt',
    'yuv420p',
    '-g',
    String(spec.gop),
    ...(spec.extraArgs || []),
    outPath,
  ]);
}

describe('RT-94: eufy-sdk Annex-B access-unit framing', () => {
  let tmpDir = '';
  let h264Path = '';
  let hevcPath = '';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-rt94-'));
    h264Path = path.join(tmpDir, 'h264-15.mp4');
    hevcPath = path.join(tmpDir, 'hevc-6.mp4');
    makeMp4(h264Path, {codec: 'libx264', duration: '1.0', rate: 15, gop: 5, extraArgs: ['-bf', '0']});
    makeMp4(hevcPath, {codec: 'libx265', duration: '0.6', rate: 10, gop: 3});
  });

  after(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it('RT-94: emits one Annex-B access unit per H.264 and HEVC frame for accurate duration', async () => {
    /** @type {Uint8Array[]} */
    const h264Units = [];
    const playback = new BackfillPlayback();
    const h264Job = demuxMp4ToElementaryStreams(h264Path, {
      audioEnabled: false,
      onVideoChunk: (chunk) => {
        h264Units.push(chunk);
        playback.recordVideoPacket(15);
      },
    });
    const h264Meta = await h264Job.done;
    assert.equal(h264Meta.videoCodec, 'H264');
    assert.equal(h264Units.length, 15);
    assert.equal(playback.estimateOutputFramesFromPackets(), 15);

    /** @type {Uint8Array[]} */
    const hevcUnits = [];
    const hevcJob = demuxMp4ToElementaryStreams(hevcPath, {
      audioEnabled: false,
      onVideoChunk: (chunk) => hevcUnits.push(chunk),
    });
    const hevcMeta = await hevcJob.done;
    assert.equal(hevcMeta.videoCodec, 'H265');
    assert.equal(hevcUnits.length, 6);
  });

  it('RT-94: handles 1-byte splits, mixed start codes, SPS+PPS+IDR, and multi-slice frames', async () => {
    // Frame 1: SPS(7) + PPS(8) + IDR(5, first_mb=0 -> 0x80) + continuation slice(5, first_mb=1 -> 0x40)
    // Frame 2: non-IDR(1, first_mb_in_slice=0 -> 0x80) with 3-byte start code
    // Frame 3: AUD(9) + non-IDR(1, first_mb_in_slice=0 -> 0x80)
    const rawStream = Buffer.from([
      0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x01, 0, 0, 1,
      0x65, 0x44, 0x02, 0, 0, 1, 0x41, 0x9a, 0x03, 0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x41, 0x9b, 0x04,
    ]);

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
        kill: () => true,
      });
    };

    const spawnFn = /** @type {any} */ (
      (/** @type {string} */ cmd) => {
        const child = makeFakeChild();
        queueMicrotask(() => {
          if (cmd === 'ffprobe') {
            child.stdout.emit('data', JSON.stringify({streams: [{codec_type: 'video', codec_name: 'h264'}]}));
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          for (let i = 0; i < rawStream.length; i++) {
            child.stdout.emit('data', rawStream.subarray(i, i + 1));
          }
          child.stdout.emit('close');
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      }
    );

    /** @type {Uint8Array[]} */
    const units = [];
    const job = demuxMp4ToElementaryStreams(h264Path, {
      audioEnabled: false,
      spawnFn,
      onVideoChunk: (chunk) => units.push(chunk),
    });
    await job.done;
    assert.equal(units.length, 3);
    assert.deepEqual(Buffer.concat(units), rawStream);
  });
});
