/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for persistent timestamped JPEG <-> YUV420p snapshot cache paths, legacy migration, startup log
 * formatting, and non-blocking async FFmpeg load/save operations (src/infra/snapshot-cache.js, src/app.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../helpers/test-env');
const {withFreshSrcModules} = require('../../helpers/fresh-modules');
const {waitUntil} = require('../../helpers/async');
const {createFakeFfmpegProcess, finishFakeFfmpegProcess} = require('../../helpers/media-mocks');
const {CACHE_DIR, FRAME, W, H} = require('../../../src/infra/config');
const {log} = require('../../../src/infra/logger');
const {Camera} = require('../../../src/domain/camera');
const {FfmpegArgsBuilder} = require('../../../src/infra/ffmpeg-args');
const {
  getCacheFilePath,
  migrateLegacyCacheFile,
  formatLoadedSnapshotLog,
  buildDecodeJpegArgs,
  buildEncodeJpegArgs,
  encodeCleanFrameToJpeg,
  loadCachedFrame,
  saveCachedFrame,
  waitForPendingSnapshotSaves,
} = require('../../../src/infra/snapshot-cache');
const {logStartupSnapshots} = require('../../../src/app');

afterEach(() => {
  mock.timers.reset();
});

describe('Snapshot Cache Event-Loop Safety & Timestamped Naming (src/infra/snapshot-cache.js)', () => {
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

  it('passes symmetric BT.709 tv <-> JFIF BT.601 pc FFmpeg argv and preserves FRAME bytes on save/load', async (t) => {
    // Verify: saveCachedFrame and loadCachedFrame invoke FFmpeg with exact BT.709 tv <-> JFIF BT.601 pc / yuvj420p
    // filter flags, pipe/return raw FRAME-sized YUV420p bytes without mutating the source frame, and rename atomically
    // via .tmp.jpg. Real FFmpeg pixel round-trip verification lives in RT-65.
    const childProcess = require('node:child_process');
    const expectedEncodeVf =
      'colorspace=space=bt470bg:primaries=bt709:trc=bt709:range=pc:iall=bt709:irange=tv:dither=none,format=yuvj420p';
    const expectedDecodeVf =
      'scale=' +
      W +
      ':' +
      H +
      ':flags=lanczos+accurate_rnd+full_chroma_int:in_range=pc:out_range=pc,format=yuv420p,' +
      'setparams=range=pc:colorspace=bt470bg:color_primaries=bt709:color_trc=bt709,' +
      'colorspace=all=bt709:range=tv:dither=none';

    const refYuv = Buffer.alloc(FRAME);
    for (let i = 0; i < FRAME; i++) {
      refYuv[i] = 16 + (i % 200);
    }
    const stubJpegBytes = Buffer.from('stub-jfif-bytes');
    /** @type {string[][]} */
    const encodeCalls = [];
    /** @type {string[][]} */
    const decodeCalls = [];
    /** @type {Buffer[]} */
    const encodeInputs = [];

    t.mock.method(childProcess, 'spawn', (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      const proc = createFakeFfmpegProcess();
      const isEncode = args.includes('pipe:0');
      if (isEncode) {
        encodeCalls.push([...args]);
        proc.stdin.end = (/** @type {Buffer|undefined} */ finalChunk) => {
          encodeInputs.push(finalChunk ? Buffer.from(finalChunk) : Buffer.alloc(0));
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, stubJpegBytes);
          queueMicrotask(() => finishFakeFfmpegProcess(proc, {status: 0}));
        };
      } else {
        decodeCalls.push([...args]);
        const inPath = args[args.indexOf('-i') + 1];
        assert.deepEqual(fs.readFileSync(inPath), stubJpegBytes);
        queueMicrotask(() => finishFakeFfmpegProcess(proc, {status: 0, stdout: Buffer.from(refYuv)}));
      }
      return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
    });

    const cam = new Camera({serial: 'T8161T0000009998', name: 'snap_color_cam'});
    const baseAtMs = new Date(2026, 10, 19, 12, 0, 0).getTime();
    let lastSavedPath = '';

    try {
      cam.recordDecodedFrame(refYuv, refYuv, {now: baseAtMs, lastSeenHm: '12:00'});
      await saveCachedFrame(cam);
      const loaded = await loadCachedFrame(cam);
      lastSavedPath = loaded.filePath;

      assert.equal(encodeCalls.length, 1);
      const tempPath = encodeCalls[0][encodeCalls[0].length - 1];
      assert.equal(tempPath.endsWith('.tmp.jpg'), true);
      assert.equal(path.dirname(tempPath), CACHE_DIR);
      assert.equal(fs.existsSync(tempPath), false, 'Temp snapshot file must be renamed away on success');
      assert.equal(tempPath, lastSavedPath + '.tmp.jpg');
      assert.deepEqual(encodeCalls[0], [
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
        expectedEncodeVf,
        '-threads',
        '1',
        '-frames:v',
        '1',
        '-q:v',
        '2',
        tempPath,
      ]);
      assert.equal(encodeInputs.length, 1);
      assert.equal(encodeInputs[0].length, FRAME);
      assert.deepEqual(encodeInputs[0], refYuv);

      assert.equal(decodeCalls.length, 1);
      assert.deepEqual(decodeCalls[0], [
        '-hide_banner',
        '-loglevel',
        'error',
        '-filter_threads',
        '1',
        '-threads',
        '1',
        '-i',
        lastSavedPath,
        '-vf',
        expectedDecodeVf,
        '-pix_fmt',
        'yuv420p',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        'pipe:1',
      ]);
      assert.ok(loaded.frame, 'Expected decoded snapshot frame');
      assert.equal(loaded.frame.length, FRAME);
      assert.deepEqual(Buffer.from(loaded.frame), refYuv);
    } finally {
      if (lastSavedPath) {
        fs.rmSync(lastSavedPath, {force: true});
      }
    }
  });

  it('Verify encodeCleanFrameToJpeg encodes MJPEG via FFmpeg and returns null on error or overflow', async (t) => {
    assert.equal(typeof encodeCleanFrameToJpeg, 'function');
    const childProcess = require('node:child_process');
    const cleanFrame = Buffer.alloc(FRAME, 0x3a);
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    /** @type {string[]} */
    let capturedArgs = [];
    /** @type {Record<string, unknown>} */
    let capturedOpts = {};
    const okProc = createFakeFfmpegProcess();
    let nextProc = okProc;
    let mode = 'ok';
    t.mock.method(
      childProcess,
      'spawn',
      (/** @type {string} */ _cmd, /** @type {string[]} */ args, /** @type {Record<string, unknown>} */ opts) => {
        capturedArgs = [...args];
        capturedOpts = opts;
        if (mode === 'throw') {
          throw new Error('spawn ENOENT');
        }
        const proc = nextProc;
        setImmediate(() => {
          if (mode === 'ok') {
            finishFakeFfmpegProcess(proc, {status: 0, stdout: fakeJpeg});
          } else if (mode === 'fail') {
            finishFakeFfmpegProcess(proc, {status: 1});
          } else if (mode === 'error') {
            proc.emit('error', new Error('ffmpeg crashed'));
          } else if (mode === 'overflow') {
            proc.stdout.emit('data', Buffer.alloc(4194305, 0xaa));
            finishFakeFfmpegProcess(proc, {status: 0});
          }
        });
        return proc;
      }
    );

    const encoded = await encodeCleanFrameToJpeg(cleanFrame);
    assert.deepEqual(encoded, fakeJpeg);
    assert.ok(capturedArgs.includes('-f') && capturedArgs.includes('mjpeg') && capturedArgs.includes('pipe:1'));
    assert.ok(capturedArgs.includes('-threads') && capturedArgs.includes('1'));
    assert.equal(capturedOpts.timeout, 10000);
    assert.equal(capturedOpts.killSignal, 'SIGKILL');

    mode = 'fail';
    nextProc = createFakeFfmpegProcess();
    assert.equal(await encodeCleanFrameToJpeg(cleanFrame), null);

    mode = 'error';
    nextProc = createFakeFfmpegProcess();
    assert.equal(await encodeCleanFrameToJpeg(cleanFrame), null);

    mode = 'throw';
    assert.equal(await encodeCleanFrameToJpeg(cleanFrame), null);

    mode = 'overflow';
    let killedSignal = '';
    nextProc = createFakeFfmpegProcess();
    nextProc.kill = (/** @type {string} */ sig) => {
      killedSignal = sig;
      return true;
    };
    assert.equal(await encodeCleanFrameToJpeg(cleanFrame), null);
    assert.equal(killedSignal, 'SIGKILL');
  });

  it(
    'migrates same-serial pre-rename snapshots, removes exact duplicates, and guards sibling camera ' +
      'files from capture or deletion',
    async () => {
      // Verify: parseSameSerialTimestampedSnapshot / migrateSameSerialTimestampedFiles rename <serial> and
      // <old_name>_<serial> files while keeping canonical duplicates, and isDistinctConfiguredCamera /
      // isOwnedByForeignCamera protect sibling configured cameras sharing the serial substring.
      const migDir = fs.mkdtempSync(path.join(CACHE_DIR, 'same-serial-'));
      const cfgFile = path.join(TEST_TMP_DIR, 'sibling-snapshot-config.yaml');

      try {
        // 1. Same-serial migration and canonical duplicate cleanup.
        const cam = new Camera({serial: 'T8214T0000000777', name: 'front_door'});
        const rawSerialFile = path.join(migDir, 'T8214T0000000777_snapshot_2026-11-19_10-00-00.jpg');
        const oldNameFile = path.join(migDir, 'old_door_T8214T0000000777_snapshot_2026-11-19_11-00-00.jpg');
        const dupOldFile = path.join(migDir, 'old_door_T8214T0000000777_snapshot_2026-11-19_12-00-00.jpg');
        const canonDupFile = path.join(migDir, 'front_door_T8214T0000000777_snapshot_2026-11-19_12-00-00.jpg');
        const oldLegacy = path.join(migDir, 'last_old_door_T8214T0000000777.jpg');
        const unrelated = path.join(migDir, 'other_T9999T0000000000_snapshot_2026-11-19_12-00-00.jpg');

        fs.writeFileSync(rawSerialFile, 'raw-serial');
        fs.writeFileSync(oldNameFile, 'old-name');
        fs.writeFileSync(dupOldFile, 'dup-old');
        fs.writeFileSync(canonDupFile, 'canon-keep');
        fs.writeFileSync(oldLegacy, 'old-legacy');
        fs.writeFileSync(unrelated, 'unrelated-keep');

        await migrateLegacyCacheFile(cam, migDir);
        assert.equal(fs.existsSync(rawSerialFile), false);
        assert.equal(fs.existsSync(oldNameFile), false);
        assert.equal(fs.existsSync(dupOldFile), false);
        assert.equal(fs.existsSync(oldLegacy), false);
        assert.equal(
          fs.readFileSync(path.join(migDir, 'front_door_T8214T0000000777_snapshot_2026-11-19_10-00-00.jpg'), 'utf8'),
          'raw-serial'
        );
        assert.equal(
          fs.readFileSync(path.join(migDir, 'front_door_T8214T0000000777_snapshot_2026-11-19_11-00-00.jpg'), 'utf8'),
          'old-name'
        );
        assert.equal(fs.readFileSync(canonDupFile, 'utf8'), 'canon-keep');
        assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated-keep');

        // 2. Sibling-camera collision guard with isolated cfg.cameras.
        const siblingDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'sibling-cache-'));
        try {
          fs.writeFileSync(
            cfgFile,
            [
              'cameras:',
              '  - name: porch_cam',
              '    serial: T8214T0000000888',
              '    mode: p2p',
              '  - name: legacy_T8214T0000000888',
              '    rtsp_url: rtsp://192.0.2.88/live0',
              '  - name: side_cam',
              '    serial: T8214T0000000889',
              '    mode: p2p',
              '',
            ].join('\n'),
            'utf8'
          );
          await withFreshSrcModules({BRIDGE_CONFIG: cfgFile, BRIDGE_CACHE_DIR: siblingDir}, async () => {
            const isolatedCache = require('../../../src/infra/snapshot-cache');
            const porchCam = {name: 'porch_cam', serial: 'T8214T0000000888'};
            const foreignSnap = path.join(siblingDir, 'legacy_T8214T0000000888_snapshot_2026-11-19_12-00-00.jpg');
            const foreignLegacy = path.join(siblingDir, 'last_legacy_T8214T0000000888.jpg');
            const foreignTmp = path.join(
              siblingDir,
              'legacy_T8214T0000000888_snapshot_2026-11-19_12-01-00.jpg.tmp.jpg'
            );
            const unclaimedOld = path.join(siblingDir, 'old_porch_T8214T0000000888_snapshot_2026-11-19_11-00-00.jpg');
            fs.writeFileSync(foreignSnap, 'foreign-snap');
            fs.writeFileSync(foreignLegacy, 'foreign-legacy');
            fs.writeFileSync(foreignTmp, 'foreign-tmp');
            fs.writeFileSync(unclaimedOld, 'unclaimed-old');

            await isolatedCache.migrateLegacyCacheFile(porchCam, siblingDir);
            assert.equal(fs.readFileSync(foreignSnap, 'utf8'), 'foreign-snap');
            assert.equal(fs.readFileSync(foreignLegacy, 'utf8'), 'foreign-legacy');
            assert.equal(fs.readFileSync(foreignTmp, 'utf8'), 'foreign-tmp');
            assert.equal(fs.existsSync(unclaimedOld), false);
            assert.equal(
              fs.readFileSync(
                path.join(siblingDir, 'porch_cam_T8214T0000000888_snapshot_2026-11-19_11-00-00.jpg'),
                'utf8'
              ),
              'unclaimed-old'
            );

            // loadCachedFrame cleans orphaned temp files only for porchCam, never the sibling camera.
            await isolatedCache.loadCachedFrame(porchCam);
            assert.equal(fs.existsSync(foreignTmp), true);
          });
        } finally {
          fs.rmSync(siblingDir, {recursive: true, force: true});
        }
      } finally {
        fs.rmSync(cfgFile, {force: true});
        fs.rmSync(migDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'falls back past corrupt newest JPEGs to older or tmpdir snapshots, cleans temp files, ' +
      'handles overflow/truncation/read errors, and leaves previous saves intact on failure',
    async (t) => {
      // Verify: corrupt newest JPEG triggers stdout-overflow SIGKILL + stderr truncation and falls back to older
      // valid candidate or os.tmpdir(), orphaned .tmp.jpg files are removed, empty cache / takenAtMs=0 / idle drain
      // work cleanly, ENOENT/EACCES readdir errors are swallowed, save failures/throws/rename errors preserve prior
      // snapshot and remove tempFile, and 0-byte encodeCleanFrameToJpeg returns null.
      const childProcess = require('node:child_process');
      assert.notEqual(CACHE_DIR, os.tmpdir());

      await waitForPendingSnapshotSaves();
      assert.equal(formatLoadedSnapshotLog({fileName: 'cam_snap.jpg', takenAtMs: 0}), 'loaded snapshot cam_snap.jpg');
      await migrateLegacyCacheFile({serial: 'T8161T0000009900', name: 'missing_dir_cam'}, '/nonexistent/snapshot-dir');

      const emptyCam = {serial: 'T8161T0000009901', name: 'empty_cache_cam'};
      const emptyLoaded = await loadCachedFrame(emptyCam);
      assert.deepEqual(emptyLoaded, {frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0});

      const fbCam = new Camera({serial: 'T8161T0000009902', name: 'fallback_cam'});
      const corruptNew = getCacheFilePath(fbCam, new Date(2026, 10, 19, 14, 0, 0));
      const goodOld = getCacheFilePath(fbCam, new Date(2026, 10, 19, 13, 0, 0));
      const orphanTmp = corruptNew + '.tmp.jpg';
      const oldSerialTmp = path.join(CACHE_DIR, 'T8161T0000009902_snapshot_2026-11-19_12-00-00.jpg.tmp.jpg');
      const tmpdirCam = {serial: 'T8161T0000009903', name: 'tmpdir_cam'};
      const tmpdirSnap = path.join(os.tmpdir(), 'tmpdir_cam_T8161T0000009903_snapshot_2026-11-19_15-00-00.jpg');
      fs.writeFileSync(corruptNew, 'corrupt-jpeg');
      fs.writeFileSync(goodOld, 'good-jpeg');
      fs.writeFileSync(orphanTmp, 'orphan-tmp');
      fs.writeFileSync(oldSerialTmp, 'old-serial-tmp');
      fs.writeFileSync(tmpdirSnap, 'tmpdir-jpeg');

      let spawnMode = 'decode-fallback';
      let overflowKilled = '';
      t.mock.method(childProcess, 'spawn', (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
        if (spawnMode === 'save-throw') {
          throw new Error('spawn EACCES');
        }
        const proc = createFakeFfmpegProcess();
        const origKill = proc.kill.bind(proc);
        proc.kill = (/** @type {string} */ sig) => {
          overflowKilled = sig;
          return origKill();
        };
        setImmediate(() => {
          if (spawnMode === 'decode-fallback') {
            if (args.includes(corruptNew)) {
              proc.stderr.emit('data', Buffer.alloc(20_000, 0x78));
              proc.stdout.emit('data', Buffer.alloc(FRAME * 3, 0x11));
              proc.emit('close', null, 'SIGKILL');
            } else {
              finishFakeFfmpegProcess(proc, {status: 0, stdout: Buffer.alloc(FRAME, 0x42)});
            }
          } else if (spawnMode === 'save-fail') {
            const tmpTarget = args[args.length - 1];
            fs.writeFileSync(tmpTarget, 'partial-bad');
            proc.stderr.emit('data', Buffer.from('encode failed'));
            finishFakeFfmpegProcess(proc, {status: 1});
          } else if (spawnMode === 'save-rename-fail') {
            const tmpTarget = args[args.length - 1];
            fs.writeFileSync(tmpTarget, 'ready-for-rename');
            finishFakeFfmpegProcess(proc, {status: 0});
          } else if (spawnMode === 'encode-empty') {
            finishFakeFfmpegProcess(proc, {status: 0});
          }
        });
        return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
      });

      const prevFile = getCacheFilePath(fbCam, new Date(2026, 10, 19, 11, 0, 0));
      try {
        const loadedFallback = await loadCachedFrame(fbCam);
        assert.equal(overflowKilled, 'SIGKILL', 'Stdout overflow must SIGKILL decoder FFmpeg');
        assert.equal(fs.existsSync(orphanTmp), false);
        assert.equal(fs.existsSync(oldSerialTmp), false);
        assert.equal(loadedFallback.filePath, goodOld);
        assert.equal(loadedFallback.frame?.length, FRAME);

        const loadedFromTmp = await loadCachedFrame(tmpdirCam);
        assert.equal(loadedFromTmp.filePath, tmpdirSnap);

        // readDirEntries swallows EACCES cleanly.
        const origReaddir = fs.promises.readdir;
        const readdirMock = t.mock.method(fs.promises, 'readdir', async () => {
          throw Object.assign(new Error('permission denied'), {code: 'EACCES'});
        });
        await migrateLegacyCacheFile(fbCam, CACHE_DIR);
        readdirMock.mock.restore();
        assert.equal(fs.promises.readdir, origReaddir);

        // saveCachedFrame failure, sync throw, and rename error keep previous snapshot and clean tempFile.
        fs.writeFileSync(prevFile, 'previous-intact');
        fbCam.recordDecodedFrame(Buffer.alloc(FRAME, 0x60), Buffer.alloc(FRAME, 0x60), {
          now: new Date(2026, 10, 19, 16, 0, 0).getTime(),
          lastSeenHm: '16:00',
        });
        const targetSave = getCacheFilePath(fbCam);

        spawnMode = 'save-fail';
        await saveCachedFrame(fbCam);
        assert.equal(fs.readFileSync(prevFile, 'utf8'), 'previous-intact');
        assert.equal(fs.existsSync(targetSave + '.tmp.jpg'), false);

        spawnMode = 'save-throw';
        await saveCachedFrame(fbCam);
        assert.equal(fs.readFileSync(prevFile, 'utf8'), 'previous-intact');
        assert.equal(fs.existsSync(targetSave + '.tmp.jpg'), false);

        spawnMode = 'save-rename-fail';
        const renameMock = t.mock.method(fs.promises, 'rename', async () => {
          throw new Error('EXDEV');
        });
        try {
          await saveCachedFrame(fbCam);
        } finally {
          renameMock.mock.restore();
        }
        assert.equal(fs.readFileSync(prevFile, 'utf8'), 'previous-intact');
        assert.equal(fs.existsSync(targetSave + '.tmp.jpg'), false);

        // encodeCleanFrameToJpeg returns null when FFmpeg exits 0 with 0 bytes.
        spawnMode = 'encode-empty';
        assert.equal(await encodeCleanFrameToJpeg(Buffer.alloc(FRAME, 0x30)), null);
      } finally {
        fs.rmSync(corruptNew, {force: true});
        fs.rmSync(goodOld, {force: true});
        fs.rmSync(orphanTmp, {force: true});
        fs.rmSync(oldSerialTmp, {force: true});
        fs.rmSync(tmpdirSnap, {force: true});
        fs.rmSync(prevFile, {force: true});
      }
    }
  );
});
