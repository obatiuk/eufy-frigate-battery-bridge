/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression 61: Adding, changing, or removing camera `name` for an existing hardware `serial` must migrate
 * pre-existing same-serial timestamped and `last_*` snapshots instead of orphaning them on disk and leaving
 * low-battery cameras on a dark sleeping screen.
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

require('../helpers/test-env');
const {waitUntil} = require('../helpers/async');
const {createFakeFfmpegProcess, finishFakeFfmpegProcess} = require('../helpers/media-mocks');
const {CACHE_DIR, FRAME} = require('../../src/config');
const {Camera} = require('../../src/domain/camera');
const {getCacheFilePath, migrateLegacyCacheFile, loadCachedFrame} = require('../../src/overlay/snapshot-cache');

afterEach(() => {
  mock.timers.reset();
});

describe('Regression 61: Same-serial snapshot cache migration across camera renames', () => {
  it('Regression 61: migrates serial-only and renamed snapshots so low-battery cameras keep their view', async (t) => {
    // Regression: Adding `name: front_doorbell` to a camera previously configured only by `serial` changed the cache
    // prefix from `<serial>_snapshot_` to `<name>_<serial>_snapshot_`, orphaning `<serial>_snapshot_*.jpg` on disk and
    // leaving low-battery cameras (`<= 30%`, which skip startup probes and block viewer wakes) on a dark screen.
    const preRenameFile = path.join(CACHE_DIR, 'SN0000000061_snapshot_2026-11-22_00-20-02.jpg');
    const migratedDoorbellFile = path.join(CACHE_DIR, 'front_doorbell_SN0000000061_snapshot_2026-11-22_00-20-02.jpg');
    const otherCamFile = path.join(CACHE_DIR, 'SN0000000099_snapshot_2026-11-22_00-20-02.jpg');
    fs.writeFileSync(preRenameFile, Buffer.from('doorbell-pre-rename-jpeg'));
    fs.writeFileSync(otherCamFile, Buffer.from('unrelated-camera-jpeg'));

    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    /**
     * @param {string} cmd - Spawned command.
     * @param {string[]} args - Spawned CLI arguments.
     * @param {Record<string, unknown>} opts - Spawn options.
     * @returns {import('node:child_process').ChildProcess}
     */
    const mockSpawn = (cmd, args, opts) => {
      const proc = createFakeFfmpegProcess();
      spawned.push({cmd, args, opts, proc});
      return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
    };
    t.mock.method(childProcess, 'spawn', mockSpawn);

    try {
      const doorbellCfg = {name: 'front_doorbell', serial: 'SN0000000061', mode: 'backfill'};
      const loading = loadCachedFrame(doorbellCfg);
      await waitUntil(() => spawned.length === 1);
      assert.ok(
        spawned[0].args.includes(migratedDoorbellFile),
        'pre-rename serial snapshot must migrate before decode'
      );
      assert.equal(fs.existsSync(preRenameFile), false, 'old serial-only snapshot file must not stay orphaned');
      assert.equal(fs.existsSync(otherCamFile), true, 'other cameras in CACHE_DIR must remain untouched');

      finishFakeFfmpegProcess(spawned[0].proc, {status: 0, stdout: Buffer.alloc(FRAME, 0x5a)});
      const loaded = await loading;
      assert.equal(loaded.fileName, 'front_doorbell_SN0000000061_snapshot_2026-11-22_00-20-02.jpg');
      assert.equal(loaded.lastSeen, '00:20');

      const cam = new Camera(doorbellCfg, loaded);
      cam.applyTelemetryProperties({battery: 20, chargingStatus: 0, state: 1});
      assert.equal(cam.toStatusSummary().telemetry?.low_battery, true);
      assert.equal(
        cam.getFrames().hasValidSnapshotFrame(),
        true,
        'low-battery camera keeps its migrated snapshot frame'
      );
      assert.equal(cam.requiresStartupSnapshot(), false);
      assert.equal(cam.canStartStartupProbe([cam], Date.now()), false);
    } finally {
      fs.rmSync(preRenameFile, {force: true});
      fs.rmSync(migratedDoorbellFile, {force: true});
      fs.rmSync(otherCamFile, {force: true});
    }
  });

  it('Regression 61: migrates old-name to new-name, named to serial-only, and prunes superseded orphans', async (t) => {
    // Regression: Renaming `<old_name>` -> `<new_name>`, removing `name` back to `<serial>`, or restarting when both
    // an older `<serial>_snapshot_*.jpg` and a newer `<name>_<serial>_snapshot_*.jpg` exist must preserve the newest
    // valid snapshot and clean up all superseded same-serial files (including legacy `last_*` files).
    const snapAt = new Date(2026, 10, 21, 19, 59, 48);
    const migDir = fs.mkdtempSync(path.join(CACHE_DIR, 'reg61-'));
    try {
      // 1. <old_name>_<serial>_snapshot_*.jpg -> <new_name>_<serial>_snapshot_*.jpg
      const oldNamed = path.join(migDir, 'porch_cam_SN0000000062_snapshot_2026-11-21_19-59-48.jpg');
      fs.writeFileSync(oldNamed, 'porch-jpeg');
      await migrateLegacyCacheFile({name: 'front_doorbell', serial: 'SN0000000062'}, migDir);
      const newNamed = path.join(migDir, 'front_doorbell_SN0000000062_snapshot_2026-11-21_19-59-48.jpg');
      assert.equal(fs.existsSync(oldNamed), false);
      assert.equal(fs.readFileSync(newNamed, 'utf8'), 'porch-jpeg');

      // 2. <name>_<serial>_snapshot_*.jpg -> <serial>_snapshot_*.jpg when `name` is removed
      await migrateLegacyCacheFile({serial: 'SN0000000062'}, migDir);
      const serialOnly = path.join(migDir, 'SN0000000062_snapshot_2026-11-21_19-59-48.jpg');
      assert.equal(fs.existsSync(newNamed), false);
      assert.equal(fs.readFileSync(serialOnly, 'utf8'), 'porch-jpeg');

      // 3. Legacy last_<serial>.jpg -> <name>_<serial>_snapshot_<mtime>.jpg when `name` is added
      fs.rmSync(serialOnly, {force: true});
      const legacySerial = path.join(migDir, 'last_SN0000000062.jpg');
      fs.writeFileSync(legacySerial, 'legacy-serial-jpeg');
      fs.utimesSync(legacySerial, snapAt, snapAt);
      await migrateLegacyCacheFile({name: 'front_doorbell', serial: 'SN0000000062'}, migDir);
      assert.equal(fs.existsSync(legacySerial), false);
      assert.equal(fs.readFileSync(newNamed, 'utf8'), 'legacy-serial-jpeg');
    } finally {
      fs.rmSync(migDir, {recursive: true, force: true});
    }

    // 4. Both older <serial>_snapshot_* and newer <name>_<serial>_snapshot_* exist in CACHE_DIR: keep newest, prune old
    const orphanOld = path.join(CACHE_DIR, 'SN0000000063_snapshot_2026-11-21_19-59-48.jpg');
    const canonicalNew = getCacheFilePath(
      {name: 'garage_camera', serial: 'SN0000000063'},
      new Date(2026, 10, 22, 0, 42, 46)
    );
    fs.writeFileSync(orphanOld, Buffer.from('older-orphan-jpeg'));
    fs.writeFileSync(canonicalNew, Buffer.from('newer-canonical-jpeg'));

    /**
     * @type {Array<{
     *   cmd: string,
     *   args: string[],
     *   opts: Record<string, unknown>,
     *   proc: ReturnType<typeof createFakeFfmpegProcess>
     * }>}
     */
    const spawned = [];
    /**
     * @param {string} cmd - Spawned command.
     * @param {string[]} args - Spawned CLI arguments.
     * @param {Record<string, unknown>} opts - Spawn options.
     * @returns {import('node:child_process').ChildProcess}
     */
    const mockSpawn = (cmd, args, opts) => {
      const proc = createFakeFfmpegProcess();
      spawned.push({cmd, args, opts, proc});
      return /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (proc));
    };
    t.mock.method(childProcess, 'spawn', mockSpawn);

    try {
      const loading = loadCachedFrame({name: 'garage_camera', serial: 'SN0000000063'});
      await waitUntil(() => spawned.length === 1);
      assert.ok(spawned[0].args.includes(canonicalNew), 'newer canonical snapshot must still win over older orphan');
      finishFakeFfmpegProcess(spawned[0].proc, {status: 0, stdout: Buffer.alloc(FRAME, 0x3c)});
      const loaded = await loading;
      assert.equal(loaded.fileName, 'garage_camera_SN0000000063_snapshot_2026-11-22_00-42-46.jpg');
      assert.equal(fs.existsSync(orphanOld), false, 'older pre-rename orphan must be removed');
      assert.equal(
        fs.existsSync(path.join(CACHE_DIR, 'garage_camera_SN0000000063_snapshot_2026-11-21_19-59-48.jpg')),
        false,
        'migrated older timestamp must also be pruned once newest decodes'
      );
      assert.equal(fs.existsSync(canonicalNew), true);
    } finally {
      fs.rmSync(orphanOld, {force: true});
      fs.rmSync(canonicalNew, {force: true});
      fs.rmSync(path.join(CACHE_DIR, 'garage_camera_SN0000000063_snapshot_2026-11-21_19-59-48.jpg'), {force: true});
    }
  });
});
