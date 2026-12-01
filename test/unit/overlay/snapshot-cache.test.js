/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for persistent timestamped JPEG <-> YUV420p snapshot cache paths, legacy migration, startup log
 * formatting, and non-blocking async FFmpeg load/save operations (src/overlay/snapshot-cache.js, src/app.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('../../helpers/test-env');
const {waitUntil} = require('../../helpers/async');
const {createFakeFfmpegProcess, finishFakeFfmpegProcess} = require('../../helpers/media-mocks');
const {CACHE_DIR, FRAME, W, H} = require('../../../src/config');
const {log} = require('../../../src/logger');
const {Camera} = require('../../../src/domain/camera');
const {FfmpegArgsBuilder} = require('../../../src/media/ffmpeg-args');
const {
  getCacheFilePath,
  migrateLegacyCacheFile,
  formatLoadedSnapshotLog,
  buildDecodeJpegArgs,
  buildEncodeJpegArgs,
  loadCachedFrame,
  saveCachedFrame,
  waitForPendingSnapshotSaves,
} = require('../../../src/overlay/snapshot-cache');
const {logStartupSnapshots} = require('../../../src/app');

afterEach(() => {
  mock.timers.reset();
});

describe('Snapshot Cache Event-Loop Safety & Timestamped Naming (src/overlay/snapshot-cache.js)', () => {
  it('builds timestamped snapshot paths, migrates legacy files, and builds FFmpeg CLI args', async () => {
    // Verify cache paths format <name>[_<serial>]_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg and migrate legacy last_*.jpg
    // files using their filesystem modification timestamp.
    const snapAt = new Date(2026, 10, 19, 18, 16, 4);
    const cam = new Camera({serial: 'T8161T0000000000', name: 'front_yard'});
    const cachePath = getCacheFilePath(cam, snapAt);
    assert.equal(cachePath, path.join(CACHE_DIR, 'front_yard_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg'));

    const serialOnlyCam = new Camera({serial: 'T8161T0000000000'});
    assert.equal(
      getCacheFilePath(serialOnlyCam, snapAt),
      path.join(CACHE_DIR, 'T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg')
    );

    const directCam = new Camera({name: 'nursery_cam', rtsp_url: 'rtsp://192.0.2.10/live0'});
    assert.equal(
      getCacheFilePath(directCam, snapAt),
      path.join(CACHE_DIR, 'nursery_cam_snapshot_2026-11-19_18-16-04.jpg')
    );

    const migDir = fs.mkdtempSync(path.join(CACHE_DIR, 'mig-'));
    try {
      const legacyNamed = path.join(migDir, 'last_front_yard_T8161T0000000000.jpg');
      fs.writeFileSync(legacyNamed, 'jpeg-named');
      fs.utimesSync(legacyNamed, snapAt, snapAt);
      await migrateLegacyCacheFile(cam, migDir);
      const migratedNamed = path.join(migDir, 'front_yard_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg');
      assert.equal(fs.existsSync(legacyNamed), false);
      assert.equal(fs.readFileSync(migratedNamed, 'utf8'), 'jpeg-named');

      const legacyDup = path.join(migDir, 'last_nursery_cam_nursery_cam.jpg');
      fs.writeFileSync(legacyDup, 'jpeg-bytes-1');
      fs.utimesSync(legacyDup, snapAt, snapAt);
      await migrateLegacyCacheFile(directCam, migDir);
      const migratedDirect = path.join(migDir, 'nursery_cam_snapshot_2026-11-19_18-16-04.jpg');
      assert.equal(fs.existsSync(legacyDup), false);
      assert.equal(fs.readFileSync(migratedDirect, 'utf8'), 'jpeg-bytes-1');

      // When a timestamped snapshot already exists, any leftover legacy last_*.jpg files are removed cleanly.
      const legacySingle = path.join(migDir, 'last_nursery_cam.jpg');
      fs.writeFileSync(migratedDirect, 'jpeg-bytes-fresh');
      fs.writeFileSync(legacySingle, 'jpeg-bytes-stale');
      fs.writeFileSync(legacyDup, 'jpeg-bytes-stale-dup');
      await migrateLegacyCacheFile(directCam, migDir);
      assert.equal(fs.existsSync(legacySingle), false);
      assert.equal(fs.existsSync(legacyDup), false);
      assert.equal(fs.readFileSync(migratedDirect, 'utf8'), 'jpeg-bytes-fresh');
    } finally {
      fs.rmSync(migDir, {recursive: true, force: true});
    }

    const decArgs = buildDecodeJpegArgs(cachePath);
    assert.ok(decArgs.includes(cachePath));
    assert.ok(decArgs.includes('rawvideo'));

    const encArgs = buildEncodeJpegArgs(cachePath);
    assert.ok(encArgs.includes('-q:v'));
    assert.ok(encArgs.includes(cachePath));
  });

  it('decodes the newest snapshot asynchronously, removes older ones, and logs INFO on boot', async (t) => {
    // Verify: loadCachedFrame discovers timestamped files without knowing the timestamp ahead of time, picks the
    // newest valid snapshot, removes superseded older snapshots, never calls spawnSync, and formats user-friendly
    // startup INFO logs with capture time and relative age.
    const childProcess = require('node:child_process');
    const olderAt = new Date(2026, 10, 19, 16, 10, 0);
    const newerAt = new Date(2026, 10, 19, 18, 16, 4);
    const bootNow = new Date(2026, 10, 19, 20, 51, 9).getTime();
    const camCfg = {serial: 'T8161T0000009992', name: 'snap_async_cam'};
    const olderFile = getCacheFilePath(camCfg, olderAt);
    const newerFile = getCacheFilePath(camCfg, newerAt);
    fs.writeFileSync(olderFile, Buffer.from('older-jpeg'));
    fs.writeFileSync(newerFile, Buffer.from('newer-jpeg'));

    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    let spawnSyncCalls = 0;
    t.mock.method(childProcess, 'spawnSync', () => {
      spawnSyncCalls += 1;
      throw new Error('spawnSync must not be used for snapshot cache FFmpeg calls');
    });
    t.mock.method(
      childProcess,
      'spawn',
      (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
        const proc = createFakeFfmpegProcess();
        spawned.push({cmd, args, opts, proc});
        return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
      }
    );
    try {
      const pending = loadCachedFrame(camCfg);
      assert.ok(pending instanceof Promise, 'loadCachedFrame must be asynchronous');
      await waitUntil(() => spawned.length > 0);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].cmd, 'ffmpeg');
      assert.ok(spawned[0].args.includes(newerFile), 'newest timestamped snapshot must be decoded first');
      assert.equal(spawned[0].opts.killSignal, 'SIGKILL');
      assert.ok(Number(spawned[0].opts.timeout) > 0, 'a hung FFmpeg decode must be killed after a timeout');

      let loopTicked = false;
      setImmediate(() => {
        loopTicked = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(loopTicked, true, 'event loop must keep running while FFmpeg decodes');

      spawned[0].proc.stdout.emit('data', Buffer.alloc(FRAME - 10, 0x44));
      finishFakeFfmpegProcess(spawned[0].proc, {status: 0, stdout: Buffer.alloc(10, 0x44)});
      const loaded = await pending;
      assert.ok(loaded.frame);
      assert.equal(loaded.frame.length, FRAME);
      assert.equal(loaded.lastSeen, '18:16');
      assert.equal(loaded.fileName, 'snap_async_cam_T8161T0000009992_snapshot_2026-11-19_18-16-04.jpg');
      assert.equal(loaded.takenAtMs, newerAt.getTime());
      assert.equal(fs.existsSync(olderFile), false, 'superseded older snapshot must be removed once newest decodes');
      assert.equal(fs.existsSync(newerFile), true);
      assert.equal(spawnSyncCalls, 0);

      assert.equal(
        formatLoadedSnapshotLog(loaded, bootNow),
        'loaded snapshot snap_async_cam_T8161T0000009992_snapshot_2026-11-19_18-16-04.jpg ' +
          '(taken 2026-11-19 18:16:04, 2h 35m ago)'
      );
      assert.equal(formatLoadedSnapshotLog({frame: null, lastSeen: ''}, bootNow), '');

      const constructedCam = new Camera(camCfg, loaded);
      const missingCam = new Camera({serial: 'T8161T0000009999', name: 'empty_cam'}, {frame: null, lastSeen: ''});
      /** @type {string[]} */
      const infoLines = [];
      const origInfo = log.info;
      log.info = (scope, ...args) => {
        const scopeObj = /** @type {{getLogScope?: () => {name: string, state?: string}}|string} */ (scope);
        const resolved =
          typeof scopeObj === 'object' && scopeObj && typeof scopeObj.getLogScope === 'function'
            ? scopeObj.getLogScope()
            : {name: String(scope)};
        infoLines.push('[' + resolved.name + '] [' + (resolved.state || '').toUpperCase() + '] ' + args.join(' '));
      };
      try {
        logStartupSnapshots([constructedCam, missingCam], [loaded, {frame: null, lastSeen: ''}], bootNow);
      } finally {
        log.info = origInfo;
      }
      assert.deepEqual(infoLines, [
        '[snap_async_cam] [IDLE] loaded snapshot snap_async_cam_T8161T0000009992_snapshot_2026-11-19_18-16-04.jpg ' +
          '(taken 2026-11-19 18:16:04, 2h 35m ago)',
      ]);
    } finally {
      fs.rmSync(olderFile, {force: true});
      fs.rmSync(newerFile, {force: true});
    }
  });

  it('saves cached snapshots atomically to a timestamped file and removes the previous snapshot', async (t) => {
    // Verify: stop() must not block on a synchronous JPEG encode; the previous snapshot must stay intact until the new
    // timestamped JPEG is renamed into place, and once renamed the previous snapshot file is removed cleanly.
    const childProcess = require('node:child_process');
    const prevAt = new Date(2026, 10, 19, 9, 55, 0);
    const nextAt = new Date(2026, 10, 19, 10, 0, 0);
    const cam = new Camera({serial: 'T8161T0000009993', name: 'snap_save_cam'});
    const prevFile = getCacheFilePath(cam, prevAt);
    fs.writeFileSync(prevFile, 'previous-good-snapshot');
    cam.recordDecodedFrame(Buffer.alloc(FRAME, 0x33), Buffer.alloc(FRAME, 0x33), {
      now: nextAt.getTime(),
      lastSeenHm: '10:00',
    });
    const finalFile = getCacheFilePath(cam);
    assert.notEqual(finalFile, prevFile);

    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    t.mock.method(childProcess, 'spawnSync', () => {
      throw new Error('spawnSync must not be used for snapshot cache FFmpeg calls');
    });
    t.mock.method(
      childProcess,
      'spawn',
      (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
        const proc = createFakeFfmpegProcess();
        spawned.push({cmd, args, opts, proc});
        return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
      }
    );
    try {
      const saving = saveCachedFrame(cam);
      assert.ok(saving instanceof Promise, 'saveCachedFrame must be asynchronous');
      const lastSnapBuf = cam.getFrames().getLastFrame();
      assert.ok(lastSnapBuf);
      lastSnapBuf.fill(0x77);
      await waitUntil(() => spawned.length > 0);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].opts.killSignal, 'SIGKILL');
      assert.ok(Number(spawned[0].opts.timeout) > 0, 'a hung FFmpeg encode must be killed after a timeout');

      const tempFile = spawned[0].args[spawned[0].args.length - 1];
      assert.notEqual(tempFile, finalFile, 'FFmpeg must write to a temp file, never straight to the snapshot');
      assert.equal(path.dirname(tempFile), path.dirname(finalFile));
      assert.ok(tempFile.endsWith('.jpg'), 'temp file keeps the .jpg extension so FFmpeg picks the JPEG muxer');
      const written = spawned[0].proc.stdinChunks[0];
      assert.equal(written.length, FRAME);
      assert.equal(written[0], 0x33, 'encoded bytes must come from a copy taken when the save started');
      assert.equal(written[FRAME - 1], 0x33);
      assert.equal(fs.readFileSync(prevFile, 'utf8'), 'previous-good-snapshot');

      fs.writeFileSync(tempFile, 'new-jpeg');
      finishFakeFfmpegProcess(spawned[0].proc, {status: 0});
      await saving;
      assert.equal(fs.readFileSync(finalFile, 'utf8'), 'new-jpeg');
      assert.equal(fs.existsSync(prevFile), false, 'previous timestamped snapshot must be deleted after rename');
      assert.equal(fs.existsSync(tempFile), false);
    } finally {
      fs.rmSync(prevFile, {force: true});
      fs.rmSync(finalFile, {force: true});
    }
  });

  it('skips a new save for a camera while its previous save is still running even if frameAt changed', async (t) => {
    // Verify: repeated session stops must not pile up concurrent FFmpeg encodes for the same camera even when the
    // timestamped target filename advances between saves.
    const childProcess = require('node:child_process');
    const t1 = new Date(2026, 10, 19, 10, 0, 0).getTime();
    const t2 = new Date(2026, 10, 19, 10, 0, 5).getTime();
    const cam = new Camera({serial: 'T8161T0000009995', name: 'snap_dedupe_cam'});
    cam.recordDecodedFrame(Buffer.alloc(FRAME, 0x33), Buffer.alloc(FRAME, 0x33), {now: t1, lastSeenHm: '10:00'});
    const file1 = getCacheFilePath(cam, t1);
    const file2 = getCacheFilePath(cam, t2);
    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    t.mock.method(
      childProcess,
      'spawn',
      (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
        const proc = createFakeFfmpegProcess();
        spawned.push({cmd, args, opts, proc});
        return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
      }
    );
    try {
      const first = saveCachedFrame(cam);
      cam.recordDecodedFrame(Buffer.alloc(FRAME, 0x44), Buffer.alloc(FRAME, 0x44), {now: t2, lastSeenHm: '10:00'});
      const second = saveCachedFrame(cam);
      await waitUntil(() => spawned.length > 0);
      assert.equal(spawned.length, 1, 'a second save while one is running must not spawn another FFmpeg');
      finishFakeFfmpegProcess(spawned[0].proc, {status: 1});
      await Promise.all([first, second]);

      const third = saveCachedFrame(cam);
      await waitUntil(() => spawned.length > 1);
      assert.equal(spawned.length, 2, 'a save after the previous one finished must run again');
      finishFakeFfmpegProcess(spawned[1].proc, {status: 1});
      await third;
    } finally {
      fs.rmSync(file1, {force: true});
      fs.rmSync(file2, {force: true});
    }
  });

  it('waits for all in-flight snapshot saves via waitForPendingSnapshotSaves', async (t) => {
    // Verify: shutdown can await waitForPendingSnapshotSaves so un-awaited stop() snapshot encodes finish writing.
    const childProcess = require('node:child_process');
    const cam = new Camera({serial: 'T8161T0000009996', name: 'snap_drain_cam'});
    cam.recordDecodedFrame(Buffer.alloc(FRAME, 0x55), Buffer.alloc(FRAME, 0x55), {now: 25000, lastSeenHm: '10:05'});
    const finalFile = getCacheFilePath(cam);
    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    t.mock.method(
      childProcess,
      'spawn',
      (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
        const proc = createFakeFfmpegProcess();
        spawned.push({cmd, args, opts, proc});
        return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
      }
    );
    try {
      void saveCachedFrame(cam);
      await waitUntil(() => spawned.length > 0);
      let drained = false;
      const draining = waitForPendingSnapshotSaves().then(() => {
        drained = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(drained, false, 'waitForPendingSnapshotSaves must stay pending while FFmpeg encode runs');

      const tempFile = spawned[0].args[spawned[0].args.length - 1];
      fs.writeFileSync(tempFile, 'shutdown-final-jpeg');
      finishFakeFfmpegProcess(spawned[0].proc, {status: 0});
      await draining;
      assert.equal(drained, true);
      assert.equal(fs.readFileSync(finalFile, 'utf8'), 'shutdown-final-jpeg');
    } finally {
      fs.rmSync(finalFile, {force: true});
    }
  });

  it('routes snapshot JPEG decode and encode CLI arrays through FfmpegArgsBuilder stages', (t) => {
    // Verify: routes buildDecodeJpegArgs and buildEncodeJpegArgs through FfmpegArgsBuilder while preserving
    // exact CLI argument arrays.
    const buildExpectedDecVf = (/** @type {number} */ w, /** @type {number} */ h) =>
      'scale=' +
      w +
      ':' +
      h +
      ':flags=lanczos+accurate_rnd+full_chroma_int:in_range=pc:out_range=pc,format=yuv420p,' +
      'setparams=range=pc:colorspace=bt470bg:color_primaries=bt709:color_trc=bt709,' +
      'colorspace=all=bt709:range=tv:dither=none';
    assert.deepEqual(new FfmpegArgsBuilder().withSingleFrameScaledYuvOutput({width: 1280, height: 720}).build(), [
      '-vf',
      buildExpectedDecVf(1280, 720),
      '-pix_fmt',
      'yuv420p',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const expectedJpegVf =
      'colorspace=space=bt470bg:primaries=bt709:trc=bt709:range=pc:iall=bt709:irange=tv:dither=none,format=yuvj420p';
    assert.deepEqual(
      new FfmpegArgsBuilder().withSingleFrameJpegOutput('/config/cache/out.jpg', {threads: '1', quality: '2'}).build(),
      ['-vf', expectedJpegVf, '-threads', '1', '-frames:v', '1', '-q:v', '2', '/config/cache/out.jpg']
    );

    const decSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withSingleFrameScaledYuvOutput');
    const yuvInSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withRawYuvInput');
    const encSpy = t.mock.method(FfmpegArgsBuilder.prototype, 'withSingleFrameJpegOutput');

    const decArgs = buildDecodeJpegArgs('/config/cache/snap.jpg');
    assert.equal(Object.isFrozen(decArgs), true);
    assert.equal(decSpy.mock.callCount(), 1);
    assert.deepEqual(decArgs, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-filter_threads',
      '1',
      '-threads',
      '1',
      '-i',
      '/config/cache/snap.jpg',
      '-vf',
      buildExpectedDecVf(W, H),
      '-pix_fmt',
      'yuv420p',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);

    const encArgs = buildEncodeJpegArgs('/config/cache/snap.tmp.jpg');
    assert.equal(Object.isFrozen(encArgs), true);
    assert.equal(yuvInSpy.mock.callCount(), 1);
    assert.equal(encSpy.mock.callCount(), 1);
    assert.deepEqual(encArgs, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-filter_threads',
      '1',
      '-y',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'yuv420p',
      '-color_range',
      'tv',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-s',
      W + 'x' + H,
      '-i',
      'pipe:0',
      '-vf',
      expectedJpegVf,
      '-threads',
      '1',
      '-frames:v',
      '1',
      '-q:v',
      '2',
      '/config/cache/snap.tmp.jpg',
    ]);
  });

  it('preserves BT.709 tv luma and U/V chroma across 5x JFIF save/load round-trips without drift', async (t) => {
    // Verify: saveCachedFrame and loadCachedFrame pass symmetric BT.709 tv <-> JFIF BT.601 pc scale flags so JFIF
    // files on disk store standard BT.601 pc bytes and 1x..5x save/load cycles preserve BT.709 tv luma and chroma.
    const childProcess = require('node:child_process');
    const yLen = W * H;
    const uLen = (W >> 1) * (H >> 1);

    /**
     * Converts an RGB tuple to YUV under either BT.709 tv or BT.601 pc.
     *
     * @param {[number, number, number]} rgb
     * @param {'bt709'|'bt601'} matrix
     * @param {'tv'|'pc'} range
     * @returns {[number, number, number]}
     */
    const rgbToYuv = ([r, g, b], matrix, range) => {
      const kr = matrix === 'bt709' ? 0.2126 : 0.299;
      const kb = matrix === 'bt709' ? 0.0722 : 0.114;
      const kg = 1 - kr - kb;
      const yn = (kr * r + kg * g + kb * b) / 255;
      const pb = (b / 255 - yn) / (2 * (1 - kb));
      const pr = (r / 255 - yn) / (2 * (1 - kr));
      if (range === 'pc') {
        return [
          Math.max(0, Math.min(255, Math.round(yn * 255))),
          Math.max(0, Math.min(255, Math.round(128 + pb * 255))),
          Math.max(0, Math.min(255, Math.round(128 + pr * 255))),
        ];
      }
      return [
        Math.max(16, Math.min(235, Math.round(16 + yn * 219))),
        Math.max(16, Math.min(240, Math.round(128 + pb * 224))),
        Math.max(16, Math.min(240, Math.round(128 + pr * 224))),
      ];
    };

    /**
     * Converts a YUV tuple to RGB under either BT.709 or BT.601 and tv or pc range.
     *
     * @param {number} yVal
     * @param {number} uVal
     * @param {number} vVal
     * @param {'bt709'|'bt601'} matrix
     * @param {'tv'|'pc'} range
     * @returns {[number, number, number]}
     */
    const yuvToRgb = (yVal, uVal, vVal, matrix, range) => {
      const kr = matrix === 'bt709' ? 0.2126 : 0.299;
      const kb = matrix === 'bt709' ? 0.0722 : 0.114;
      const kg = 1 - kr - kb;
      const yn = range === 'pc' ? yVal / 255 : (yVal - 16) / 219;
      const pb = range === 'pc' ? (uVal - 128) / 255 : (uVal - 128) / 224;
      const pr = range === 'pc' ? (vVal - 128) / 255 : (vVal - 128) / 224;
      const r = yn + 2 * (1 - kr) * pr;
      const b = yn + 2 * (1 - kb) * pb;
      const g = (yn - kr * r - kb * b) / kg;
      return [
        Math.max(0, Math.min(255, Math.round(r * 255))),
        Math.max(0, Math.min(255, Math.round(g * 255))),
        Math.max(0, Math.min(255, Math.round(b * 255))),
      ];
    };

    /**
     * Applies an FFmpeg -vf scale matrix/range transform to a planar YUV420p buffer.
     *
     * @param {Buffer} src
     * @param {'bt709'|'bt601'} inMatrix
     * @param {'tv'|'pc'} inRange
     * @param {'bt709'|'bt601'} outMatrix
     * @param {'tv'|'pc'} outRange
     * @returns {Buffer}
     */
    const convertPlanarYuv = (src, inMatrix, inRange, outMatrix, outRange) => {
      if (inMatrix === outMatrix && inRange === outRange) {
        return Buffer.from(src);
      }
      const dst = Buffer.allocUnsafe(FRAME);
      for (let cy = 0; cy < H >> 1; cy++) {
        for (let cx = 0; cx < W >> 1; cx++) {
          const cIdx = cy * (W >> 1) + cx;
          const u = src[yLen + cIdx];
          const v = src[yLen + uLen + cIdx];
          let uSum = 0;
          let vSum = 0;
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const pIdx = (cy * 2 + dy) * W + (cx * 2 + dx);
              const rgb = yuvToRgb(src[pIdx], u, v, inMatrix, inRange);
              const [ny, nu, nv] = rgbToYuv(rgb, outMatrix, outRange);
              dst[pIdx] = ny;
              uSum += nu;
              vSum += nv;
            }
          }
          dst[yLen + cIdx] = Math.round(uSum / 4);
          dst[yLen + uLen + cIdx] = Math.round(vSum / 4);
        }
      }
      return dst;
    };

    const barRgbs = /** @type {Array<[number, number, number]>} */ ([
      [191, 191, 191],
      [191, 191, 0],
      [0, 191, 191],
      [0, 191, 0],
      [191, 0, 191],
      [191, 0, 0],
      [0, 0, 191],
    ]);
    const refYuv = Buffer.alloc(FRAME);
    for (let barIdx = 0; barIdx < barRgbs.length; barIdx++) {
      const [by, bu, bv] = rgbToYuv(barRgbs[barIdx], 'bt709', 'tv');
      const x0 = Math.floor((barIdx * W) / 7) & ~1;
      const x1 = Math.floor(((barIdx + 1) * W) / 7) & ~1;
      for (let py = 0; py < H; py++) {
        refYuv.fill(by, py * W + x0, py * W + x1);
      }
      for (let cy = 0; cy < H >> 1; cy++) {
        refYuv.fill(bu, yLen + cy * (W >> 1) + (x0 >> 1), yLen + cy * (W >> 1) + (x1 >> 1));
        refYuv.fill(bv, yLen + uLen + cy * (W >> 1) + (x0 >> 1), yLen + uLen + cy * (W >> 1) + (x1 >> 1));
      }
    }

    t.mock.method(childProcess, 'spawn', (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      const proc = createFakeFfmpegProcess();
      const vfArg = args[args.indexOf('-vf') + 1] || '';
      const isEncode = args.includes('pipe:0');
      if (isEncode) {
        proc.stdin.end = (/** @type {Buffer|undefined} */ finalChunk) => {
          const rawIn = finalChunk ? Buffer.from(finalChunk) : Buffer.alloc(0);
          const inMat =
            vfArg.includes('in_color_matrix=bt709') || vfArg.includes('iall=bt709') || args.includes('bt709')
              ? 'bt709'
              : 'bt601';
          const inRng =
            vfArg.includes('in_range=tv') || vfArg.includes('irange=tv') || args.includes('tv') ? 'tv' : 'pc';
          const outMat = vfArg.includes('out_color_matrix=bt601') || vfArg.includes('space=bt470bg') ? 'bt601' : inMat;
          const outRng =
            vfArg.includes('out_range=pc') || vfArg.includes('range=pc') || vfArg.includes('yuvj420p') ? 'pc' : inRng;
          const jfifBuf = convertPlanarYuv(rawIn, inMat, inRng, outMat, outRng);
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, jfifBuf);
          queueMicrotask(() => finishFakeFfmpegProcess(proc, {status: 0}));
        };
      } else {
        // JFIF carries no color-matrix tag, so mjpeg always decodes on-disk files as bt601 + pc.
        const inPath = args[args.indexOf('-i') + 1];
        const jfifIn = fs.readFileSync(inPath);
        const outMat =
          vfArg.includes('out_color_matrix=bt709') || vfArg.includes('colorspace=all=bt709') ? 'bt709' : 'bt601';
        const outRng = vfArg.includes('out_range=tv') || vfArg.includes('range=tv') ? 'tv' : 'pc';
        const yuvOut = convertPlanarYuv(jfifIn, 'bt601', 'pc', outMat, outRng);
        queueMicrotask(() => finishFakeFfmpegProcess(proc, {status: 0, stdout: yuvOut}));
      }
      return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
    });

    const cam = new Camera({serial: 'T8161T0000009998', name: 'snap_color_cam'});
    const baseAtMs = new Date(2026, 10, 19, 12, 0, 0).getTime();
    let currentFrame = Buffer.from(refYuv);
    let lastSavedPath = '';

    try {
      for (let cycle = 1; cycle <= 5; cycle++) {
        cam.recordDecodedFrame(currentFrame, currentFrame, {now: baseAtMs + cycle * 1000, lastSeenHm: '12:00'});
        await saveCachedFrame(cam);
        const loaded = await loadCachedFrame(cam);
        assert.ok(loaded.frame, 'Expected decoded snapshot frame at cycle ' + cycle);
        lastSavedPath = loaded.filePath;
        currentFrame = Buffer.from(loaded.frame);

        if (cycle === 1) {
          const diskJfif = fs.readFileSync(loaded.filePath);
          const cx = Math.floor((5.5 * W) / 7) & ~1;
          const cy = Math.floor(H * 0.25) & ~1;
          const cIdx = (cy >> 1) * (W >> 1) + (cx >> 1);
          const diskRgb = yuvToRgb(
            diskJfif[cy * W + cx],
            diskJfif[yLen + cIdx],
            diskJfif[yLen + uLen + cIdx],
            'bt601',
            'pc'
          );
          assert.equal(Math.abs(diskRgb[0] - 191) <= 2 && diskRgb[1] <= 3 && diskRgb[2] <= 3, true);
        }

        let barMaxY = 0;
        let barMaxU = 0;
        let barMaxV = 0;
        for (let barIdx = 0; barIdx < barRgbs.length; barIdx++) {
          const cx = Math.floor(((barIdx + 0.5) * W) / 7) & ~1;
          const cy = Math.floor(H * 0.25) & ~1;
          const cIdx = (cy >> 1) * (W >> 1) + (cx >> 1);
          barMaxY = Math.max(barMaxY, Math.abs(currentFrame[cy * W + cx] - refYuv[cy * W + cx]));
          barMaxU = Math.max(barMaxU, Math.abs(currentFrame[yLen + cIdx] - refYuv[yLen + cIdx]));
          barMaxV = Math.max(barMaxV, Math.abs(currentFrame[yLen + uLen + cIdx] - refYuv[yLen + uLen + cIdx]));
        }
        assert.equal(barMaxY <= 2, true, 'Cycle ' + cycle + ' luma bar drift exceeded 2: ' + barMaxY);
        assert.equal(barMaxU <= 2, true, 'Cycle ' + cycle + ' U chroma bar drift exceeded 2: ' + barMaxU);
        assert.equal(barMaxV <= 2, true, 'Cycle ' + cycle + ' V chroma bar drift exceeded 2: ' + barMaxV);
      }
    } finally {
      if (lastSavedPath) {
        fs.rmSync(lastSavedPath, {force: true});
      }
    }
  });
});
