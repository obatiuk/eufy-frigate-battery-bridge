// Regression: self-heal persisted polygons with mismatched bounds and project resized cold scene_shift locks.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-76 (docs/regression/RT-76-persisted-polygon-bounds-self-heal-and-cold-shift-resize.md).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const {MASK_DETECTORS, resolveCameraConfig} = require('../../src/infra/config');
const {PrivacyMaskTracker, MASK_BOX_STATUSES} = require('../../src/detection/tracker');
const {computeMaskConfigFingerprint} = require('../../src/detection/mask-matching');

const W = 192;
const H = 108;

/**
 * Generates a deterministic color YUV420p frame for probe tests.
 *
 * @returns {Uint8Array}
 */
function createColorFrame() {
  const ySize = W * H;
  const uvSize = (W >> 1) * (H >> 1);
  const buf = new Uint8Array(ySize + uvSize * 2);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      buf[y * W + x] = 60 + ((x + y) & 63);
    }
  }
  buf.fill(104, ySize, ySize + uvSize);
  buf.fill(152, ySize + uvSize);
  return buf;
}

describe('Regression RT-76: Persisted Polygon Bounds Self-Heal & Cold Shift Resize', () => {
  it('RT-76: repairs stale shifted persisted polygon on startup so deadband probes do not lock in skew', async (t) => {
    const cacheDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt76-'));
    t.after(() => {
      fs.rmSync(cacheDir, {recursive: true, force: true});
    });

    const configuredPoly = /** @type {const} */ ([
      [0.081, 0.123],
      [0.214, 0.077],
      [0.225, 0.225],
      [0.09, 0.284],
    ]);
    const camCfg = resolveCameraConfig({
      name: 'rt76_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/rt76_cam',
      privacy_masks: [
        {
          id: 'mask_tv',
          target: 'tv',
          detector: MASK_DETECTORS.HYBRID,
          polygon: configuredPoly,
          cover: 'frost',
          frigate_mask: 'both',
          padding: 0.04,
        },
      ],
    });

    const tightBox = /** @type {const} */ ([0.0909, 0.0949, 0.1281, 0.1939]);
    // Pre-RT-74 cache corruption: full-size 0.144x0.207 polygon shifted by top-left delta (+0.0099, +0.0179)
    const shiftedCorruptPoly = configuredPoly.map(([x, y]) => [x + 0.0099, y + 0.0179]);
    const cacheFile = path.join(cacheDir, 'rt76_cam_privacy_masks.json');
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 1,
        fingerprint: computeMaskConfigFingerprint(camCfg.getPrivacyMasks()),
        updatedAt: 1000,
        masks: {
          mask_tv: [
            {
              box: tightBox,
              polygon: shiftedCorruptPoly,
              score: 0.95,
              detector: MASK_DETECTORS.SCENE_SHIFT,
              updatedAt: 1000,
            },
          ],
        },
      }),
      'utf8'
    );

    const tracker = new PrivacyMaskTracker(camCfg, {
      cacheDir,
      width: W,
      height: H,
      locators: {
        scene_shift: {
          name: MASK_DETECTORS.SCENE_SHIFT,
          async locate() {
            return Object.freeze({
              detector: MASK_DETECTORS.SCENE_SHIFT,
              ok: true,
              durationMs: 1,
              detections: Object.freeze([
                Object.freeze({
                  id: 'mask_tv',
                  target: 'tv',
                  box: tightBox,
                  score: 0.95,
                  detector: MASK_DETECTORS.SCENE_SHIFT,
                }),
              ]),
            });
          },
        },
        onnx: {
          name: MASK_DETECTORS.ONNX,
          async locate() {
            return Object.freeze({
              detector: MASK_DETECTORS.ONNX,
              ok: true,
              durationMs: 1,
              detections: Object.freeze([]),
            });
          },
        },
      },
    });

    assert.equal(await tracker.loadPersistedBoxes(), true);
    await tracker.waitForPendingSaves();

    // Run a deadband scene_shift probe (matching tightBox exactly) -> must keep healed polygon, never corrupt bounds
    await tracker.runProbe(createColorFrame(), 5000);
    const active = tracker.getActiveMasks()[0];
    assert.equal(active.status, MASK_BOX_STATUSES.LOCKED);
    assert.deepEqual(active.box, tightBox);
    const xs = active.polygon.map((pt) => pt[0]);
    const ys = active.polygon.map((pt) => pt[1]);
    assert.ok(Math.abs(Math.min(...xs) - tightBox[0]) < 1e-4);
    assert.ok(Math.abs(Math.max(...xs) - (tightBox[0] + tightBox[2])) < 1e-4);
    assert.ok(Math.abs(Math.min(...ys) - tightBox[1]) < 1e-4);
    assert.ok(Math.abs(Math.max(...ys) - (tightBox[1] + tightBox[3])) < 1e-4);
  });
});
