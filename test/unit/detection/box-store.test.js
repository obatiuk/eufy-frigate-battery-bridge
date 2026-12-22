// Verify: Atomic file box store cleans up temp files on rename failure and tracker round-trips via an in-memory store.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for persisted privacy-mask box storage and payload helpers (src/detection/box-store.js).
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../helpers/test-env');
const {resolveCameraConfig} = require('../../../src/infra/config');
const {MASK_BOX_STATUSES} = require('../../../src/domain/mask-states');
const {computeMaskConfigFingerprint} = require('../../../src/detection/mask-matching');
const {
  createFileBoxStore,
  resolveMaskCacheFileName,
  parsePersistedMaskPayload,
  serializePersistedMaskPayload,
} = require('../../../src/detection/box-store');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');

const TEST_W = 192;
const TEST_H = 108;

/**
 * Resolves a camera config fixture with one dynamic ONNX privacy mask.
 *
 * @param {Record<string, unknown>} [overrides={}] - Optional config overrides.
 * @returns {import('../../../src/infra/config/camera-config').ResolvedCameraConfig}
 */
function buildMaskCameraConfig(overrides = {}) {
  return resolveCameraConfig({
    name: 'nursery_cam',
    rtsp_url: 'rtsp://192.0.2.20:554/live0',
    privacy_masks: [
      {
        id: 'living_tv',
        target: 'tv',
        detector: 'onnx',
        approx_box: [0.5, 0.15, 0.35, 0.35],
        min_confidence: 0.45,
        max_instances: 1,
        cover: 'frost',
        frigate_mask: 'motion',
        padding: 0.04,
      },
    ],
    ...overrides,
  });
}

/**
 * Creates a deterministic textured YUV420p frame buffer for probe tests.
 *
 * @returns {Uint8Array}
 */
function createTestFrame() {
  const ySize = TEST_W * TEST_H;
  const buf = new Uint8Array((ySize * 3) / 2);
  buf.fill(128, ySize);
  for (let i = 0; i < ySize; i++) {
    buf[i] = 40 + (i % 160);
  }
  return buf;
}

/**
 * Builds an in-memory fake box store backed by a `Map`.
 *
 * @returns {{
 *   files: Map<string, string>,
 *   store: {
 *     read: (filePath: string) => Promise<string|null>,
 *     writeAtomic: (filePath: string, text: string) => Promise<void>,
 *   },
 * }}
 */
function createMemoryBoxStore() {
  /** @type {Map<string, string>} */
  const files = new Map();
  const store = {
    async read(/** @type {string} */ filePath) {
      return files.get(filePath) ?? null;
    },
    async writeAtomic(/** @type {string} */ filePath, /** @type {string} */ text) {
      files.set(filePath, text);
    },
  };
  return {files, store};
}

describe('FileBoxStore & Persisted Box Payload Helpers', () => {
  it('reads and writes files atomically and returns null when missing', async (t) => {
    // Verify: createFileBoxStore returns null on missing files, creates parent directories on writeAtomic,
    // and leaves no temp file behind after a successful write.
    const tmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'box-store-rw-'));
    t.after(() => {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    const store = createFileBoxStore();
    const targetFile = path.join(tmpDir, 'nested', 'nursery_cam_privacy_masks.json');
    assert.equal(await store.read(targetFile), null);

    await store.writeAtomic(targetFile, '{"version":1}\n');
    assert.equal(await store.read(targetFile), '{"version":1}\n');
    const entries = fs.readdirSync(path.dirname(targetFile));
    assert.deepEqual(entries, ['nursery_cam_privacy_masks.json']);
  });

  it('leaves no temp file behind after a simulated rename failure', async (t) => {
    // Verify: writeAtomic cleans up its temp file in finally when fs.promises.rename rejects, leaving zero .tmp files.
    const tmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'box-store-fail-'));
    t.after(() => {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    const store = createFileBoxStore();
    const targetFile = path.join(tmpDir, 'nursery_cam_privacy_masks.json');
    fs.writeFileSync(targetFile, '{"previous":true}', 'utf8');

    t.mock.method(fsp, 'rename', async () => {
      throw Object.assign(new Error('EXDEV simulated cross-device rename failure'), {code: 'EXDEV'});
    });

    await assert.rejects(() => store.writeAtomic(targetFile, '{"next":true}'), /EXDEV/);

    const remaining = fs.readdirSync(tmpDir);
    assert.equal(
      remaining.some((name) => name.includes('.tmp.')),
      false,
      'writeAtomic must remove temp file after rename failure'
    );
    assert.deepEqual(remaining, ['nursery_cam_privacy_masks.json']);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"previous":true}');
  });

  it('round-trips locked boxes through PrivacyMaskTracker via an in-memory fake store off disk', async () => {
    // Verify: PrivacyMaskTracker savePersistedBoxes() and loadPersistedBoxes() round-trip locked boxes via an injected
    // in-memory store without creating or reading any directory on disk.
    const {files, store} = createMemoryBoxStore();
    const nonExistentDiskDir = path.join(TEST_TMP_DIR, 'never-created-box-store-dir-' + String(process.pid));
    fs.rmSync(nonExistentDiskDir, {recursive: true, force: true});

    const camCfg = buildMaskCameraConfig();
    const lockedBox = /** @type {const} */ ([0.42, 0.18, 0.32, 0.28]);
    const mockLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 2,
          detections: Object.freeze([{target: 'tv', box: lockedBox, score: 0.93, detector: 'onnx'}]),
        });
      },
    };

    const writer = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: nonExistentDiskDir,
      store,
      width: TEST_W,
      height: TEST_H,
    });
    const frame = createTestFrame();
    writer.evaluateFrame(frame, 1000);
    await writer.runProbe(frame, 1000);
    await writer.waitForPendingSaves();

    assert.equal(fs.existsSync(nonExistentDiskDir), false, 'in-memory store must not create cacheDir on disk');
    assert.equal(files.size, 1);

    const reader = new PrivacyMaskTracker(camCfg, {
      locators: {onnx: mockLocator},
      cacheDir: nonExistentDiskDir,
      store,
      width: TEST_W,
      height: TEST_H,
    });
    assert.equal(reader.getActiveMasks()[0].status, MASK_BOX_STATUSES.PROVISIONAL);
    assert.equal(await reader.loadPersistedBoxes(), true);
    assert.equal(reader.getActiveMasks()[0].status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(reader.getActiveMasks()[0].box, [0.42, 0.18, 0.32, 0.28]);
    assert.equal(fs.existsSync(nonExistentDiskDir), false);
  });

  it('resolves cache filenames and validates persisted JSON payloads against schema and fingerprint', () => {
    // Verify: resolveMaskCacheFileName includes distinct serials, and parse/serialize helpers round-trip locked masks
    // while rejecting corrupt JSON, wrong schema versions, and mismatched fingerprints.
    const namedOnly = buildMaskCameraConfig({name: 'nursery_cam'});
    assert.equal(resolveMaskCacheFileName(namedOnly), 'nursery_cam_privacy_masks.json');

    const withSerial = resolveCameraConfig({
      name: 'patio_cam',
      serial: 'T8161T0000000001',
      mode: 'rtsp',
      privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    assert.equal(resolveMaskCacheFileName(withSerial), 'patio_cam_T8161T0000000001_privacy_masks.json');

    const fp = computeMaskConfigFingerprint(namedOnly.getPrivacyMasks());
    const poly = Object.freeze([
      Object.freeze(/** @type {const} */ ([0.1, 0.2])),
      Object.freeze(/** @type {const} */ ([0.4, 0.2])),
      Object.freeze(/** @type {const} */ ([0.4, 0.5])),
    ]);
    const serialized = serializePersistedMaskPayload(
      [
        {
          config: {...namedOnly.getPrivacyMasks()[0], polygon: poly},
          status: MASK_BOX_STATUSES.LOCKED,
          instances: [
            {
              box: Object.freeze(/** @type {const} */ ([0.1, 0.2, 0.3, 0.3])),
              polygon: poly,
              score: 0.91,
              detector: 'onnx',
              updatedAt: 5000,
            },
          ],
        },
        {
          config: {...namedOnly.getPrivacyMasks()[0], id: 'provisional_only'},
          status: MASK_BOX_STATUSES.PROVISIONAL,
          instances: [
            {
              box: Object.freeze(/** @type {const} */ ([0.5, 0.5, 0.2, 0.2])),
              polygon: poly,
              score: 0,
              detector: 'onnx',
              updatedAt: 0,
            },
          ],
        },
      ],
      fp,
      5000
    );

    const parsed = parsePersistedMaskPayload(serialized, fp);
    assert.ok(parsed);
    assert.equal(parsed.size, 1);
    const restored = parsed.get('living_tv');
    assert.ok(restored);
    assert.deepEqual(restored[0].box, [0.1, 0.2, 0.3, 0.3]);
    assert.deepEqual(restored[0].polygon, poly);
    assert.equal(restored[0].score, 0.91);

    assert.equal(parsePersistedMaskPayload(serialized, 'different_fingerprint'), null);
    assert.equal(parsePersistedMaskPayload('{invalid-json', fp), null);
    assert.equal(parsePersistedMaskPayload(JSON.stringify({version: 99, fingerprint: fp, masks: {}}), fp), null);
    assert.equal(parsePersistedMaskPayload(JSON.stringify([]), fp), null);
    assert.equal(parsePersistedMaskPayload(JSON.stringify({version: 1, fingerprint: fp, masks: null}), fp), null);
    assert.equal(parsePersistedMaskPayload(JSON.stringify({version: 1, fingerprint: fp, masks: []}), fp), null);
    const malformedMasks = parsePersistedMaskPayload(
      JSON.stringify({
        version: 1,
        fingerprint: fp,
        masks: {
          not_array: 'bad',
          living_tv: [null, 'bad-entry', {box: [0.1, 0.2, -0.5, 0.3], score: 0.9}, {box: [0.1, 0.2, 0.3], score: 0.9}],
        },
      }),
      fp
    );
    assert.ok(malformedMasks);
    assert.equal(malformedMasks.size, 0);
  });
});
