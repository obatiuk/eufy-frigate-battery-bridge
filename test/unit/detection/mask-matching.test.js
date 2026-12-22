// Verify: Pure privacy-mask matching, candidate selection, config fingerprinting, and polygon projection helpers.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure privacy-mask matching, candidate filtering, Frigate key formatting, config
 * fingerprinting, and tracked instance geometry projection (src/detection/mask-matching.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {resolveCameraConfig} = require('../../../src/infra/config');
const {
  extractLocatorError,
  mergeTopScores,
  formatFrigateMaskKey,
  computeMaskConfigFingerprint,
  pickCandidateForMask,
  matchesMaskCriteria,
  isShiftCapableMask,
  isDynamicMask,
  usesFrigateObjectPad,
  matchDetectionsForMask,
  buildConfiguredHints,
  resolveTrackedPolygon,
  buildTrackedInstance,
} = require('../../../src/detection/mask-matching');

/**
 * Resolves a camera config fixture with privacy masks enabled.
 *
 * @param {Record<string, unknown>} [overrides={}] - Camera config overrides.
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

describe('PrivacyMask Matching, Fingerprinting & Instance Projection Helpers', () => {
  it('matches detections by priority across max_instances 1, N, and 0 with hint_region filtering', () => {
    // Verify: max_instances matcher selects nearest locked box -> nearest approx_box -> highest score,
    // supports max_instances=1, N, and 0 (all), enforces hint_region scope, and formats Frigate mask keys.
    const detections = Object.freeze([
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.05, 0.1, 0.2, 0.2]), score: 0.96}),
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.5, 0.15, 0.3, 0.3]), score: 0.72}),
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.75, 0.6, 0.2, 0.2]), score: 0.85}),
      Object.freeze({target: 'laptop', box: /** @type {const} */ ([0.5, 0.15, 0.3, 0.3]), score: 0.99}),
      Object.freeze({target: 'tv', box: /** @type {const} */ ([0.52, 0.16, 0.3, 0.3]), score: 0.3}),
    ]);

    const noHintMask = buildMaskCameraConfig({
      privacy_masks: [{id: 'tv1', target: 'tv', min_confidence: 0.45, max_instances: 1}],
    }).privacyMasks[0];
    const highestOnly = matchDetectionsForMask(noHintMask, detections, []);
    assert.equal(highestOnly.length, 1);
    assert.deepEqual(highestOnly[0].detection.box, [0.05, 0.1, 0.2, 0.2]);

    const hintMask = buildMaskCameraConfig({
      privacy_masks: [
        {id: 'tv1', target: 'tv', approx_box: [0.52, 0.16, 0.3, 0.3], min_confidence: 0.45, max_instances: 1},
      ],
    }).privacyMasks[0];
    const nearestHint = matchDetectionsForMask(hintMask, detections, []);
    assert.equal(nearestHint.length, 1);
    assert.deepEqual(nearestHint[0].detection.box, [0.5, 0.15, 0.3, 0.3]);

    const lockedBottomRight = [/** @type {const} */ ([0.74, 0.58, 0.2, 0.2])];
    const nearestLocked = matchDetectionsForMask(hintMask, detections, lockedBottomRight);
    assert.equal(nearestLocked.length, 1);
    assert.deepEqual(nearestLocked[0].detection.box, [0.75, 0.6, 0.2, 0.2]);
    assert.equal(nearestLocked[0].prevIndex, 0);

    const multi2Mask = buildMaskCameraConfig({
      privacy_masks: [
        {id: 'tvs', target: 'tv', approx_box: [0.52, 0.16, 0.3, 0.3], min_confidence: 0.45, max_instances: 2},
      ],
    }).privacyMasks[0];
    const twoMatches = matchDetectionsForMask(multi2Mask, detections, lockedBottomRight);
    assert.equal(twoMatches.length, 2);
    assert.deepEqual(twoMatches[0].detection.box, [0.75, 0.6, 0.2, 0.2]);
    assert.deepEqual(twoMatches[1].detection.box, [0.5, 0.15, 0.3, 0.3]);

    const allMask = buildMaskCameraConfig({
      privacy_masks: [{id: 'all_tvs', target: 'tv', min_confidence: 0.45, max_instances: 0}],
    }).privacyMasks[0];
    const allMatches = matchDetectionsForMask(allMask, detections, []);
    assert.equal(allMatches.length, 3);

    const scopedMask = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'scoped_tv',
          target: 'tv',
          approx_box: [0.5, 0.15, 0.3, 0.3],
          search_scope: 'hint_region',
          min_confidence: 0.45,
          max_instances: 0,
        },
      ],
    }).privacyMasks[0];
    const scopedMatches = matchDetectionsForMask(scopedMask, detections, []);
    assert.equal(scopedMatches.length, 1);
    assert.deepEqual(scopedMatches[0].detection.box, [0.5, 0.15, 0.3, 0.3]);

    assert.equal(formatFrigateMaskKey('living_tv', 0), 'eufy_bridge_mask_living_tv');
    assert.equal(formatFrigateMaskKey('living_tv', 1), 'eufy_bridge_mask_living_tv_2');
    assert.equal(formatFrigateMaskKey('living_tv', 2), 'eufy_bridge_mask_living_tv_3');
  });

  it('evaluates detection criteria, sub-threshold candidates, score merging, and locator errors', () => {
    // Verify: matchesMaskCriteria, pickCandidateForMask, extractLocatorError, mergeTopScores, and mask predicates
    // enforce detector type, confidence, shape, and Frigate mode semantics cleanly.
    const cfg = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'static_region',
          target: 'region',
          detector: 'static',
          approx_box: [0.1, 0.1, 0.2, 0.2],
          frigate_mask: 'none',
        },
        {
          id: 'tv_hybrid',
          target: 'tv',
          detector: 'hybrid',
          polygon: [
            [0.2, 0.2],
            [0.5, 0.2],
            [0.5, 0.5],
            [0.2, 0.5],
          ],
          min_confidence: 0.5,
          frigate_mask: 'objects',
          frigate_bottom_pad: 0.1,
        },
        {
          id: 'tv_onnx',
          target: 'tv',
          detector: 'onnx',
          frigate_mask: 'both',
        },
      ],
    });
    const [staticMask, hybridMask, onnxMask] = cfg.getPrivacyMasks();

    assert.equal(isDynamicMask(staticMask), false);
    assert.equal(isDynamicMask(hybridMask), true);
    assert.equal(isShiftCapableMask(staticMask, true), false);
    assert.equal(isShiftCapableMask(hybridMask, false), true);
    assert.equal(isShiftCapableMask(onnxMask, false), false);
    assert.equal(isShiftCapableMask(onnxMask, true), true);
    assert.equal(usesFrigateObjectPad(staticMask), false);
    assert.equal(usesFrigateObjectPad(hybridMask), true);
    assert.equal(usesFrigateObjectPad(onnxMask), true);

    assert.equal(
      matchesMaskCriteria(
        {id: 'static_region', target: 'region', box: [0.1, 0.1, 0.2, 0.2], score: 0.05, detector: 'static'},
        staticMask
      ),
      true
    );
    assert.equal(
      matchesMaskCriteria(
        {id: 'wrong_id', target: 'region', box: [0.1, 0.1, 0.2, 0.2], score: 1, detector: 'static'},
        staticMask
      ),
      false
    );
    assert.equal(
      matchesMaskCriteria({target: 'tv', box: [0.2, 0.2, 0.3, 0.3], score: 0.49, detector: 'onnx'}, hybridMask),
      false
    );

    const cand = pickCandidateForMask(
      {config: hybridMask},
      [
        {target: 'tv', box: [0.2, 0.2, 0.3, 0.3], score: 0.25, detector: 'onnx'},
        {target: 'tv', box: [0.22, 0.22, 0.3, 0.3], score: 0.42, detector: 'onnx'},
        {target: 'tv', box: [0.25, 0.25, 0.3, 0.3], score: 0.65, detector: 'onnx'},
      ],
      {width: 1280, height: 720, minConfidence: 0.5}
    );
    assert.ok(cand);
    assert.equal(cand.id, 'tv_hybrid');
    assert.equal(cand.score, 0.42);
    assert.equal(cand.polygon.length, 4);

    assert.equal(extractLocatorError(null), '');
    assert.equal(
      extractLocatorError({detector: 'http', detections: [], durationMs: 1, ok: false, error: 'HTTP 503'}),
      'HTTP 503'
    );

    /** @type {Record<string, number>} */
    const scores = {tv: 0.4};
    assert.equal(mergeTopScores(scores, undefined), false);
    assert.equal(mergeTopScores(scores, {tv: 0.75, laptop: 0.31}), true);
    assert.equal(mergeTopScores(scores, {tv: 0.5}), true);
    assert.deepEqual(scores, {tv: 0.75, laptop: 0.31});
  });

  it('computes config fingerprints, extracts hints, and resolves tracked polygon instances', () => {
    // Verify: computeMaskConfigFingerprint hashes canonical identity fields, buildConfiguredHints freezes hints,
    // resolveTrackedPolygon self-heals mismatched persisted bounds and resizes cold scene_shift boxes, and
    // buildTrackedInstance precomputes cover and Frigate boxes/polygons.
    const poly = /** @type {const} */ ([
      [0.1, 0.1],
      [0.3, 0.1],
      [0.3, 0.3],
      [0.1, 0.3],
    ]);
    const cfgA = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'tv_poly',
          target: 'tv',
          detector: 'hybrid',
          polygon: poly,
          padding: 0.05,
          frigate_mask: 'objects',
          frigate_bottom_pad: 0.1,
        },
      ],
    });
    const cfgB = buildMaskCameraConfig({
      privacy_masks: [
        {
          id: 'tv_poly',
          target: 'laptop',
          detector: 'hybrid',
          polygon: poly,
        },
      ],
    });
    const maskA = cfgA.getPrivacyMasks()[0];
    assert.notEqual(
      computeMaskConfigFingerprint(cfgA.getPrivacyMasks()),
      computeMaskConfigFingerprint(cfgB.getPrivacyMasks())
    );

    const hints = buildConfiguredHints(cfgA.getPrivacyMasks());
    assert.equal(hints.length, 1);
    assert.equal(hints[0].id, 'tv_poly');
    assert.deepEqual(hints[0].polygon, poly);

    // Persisted polygon with stale bounds vs tighter box must re-project to target box
    const tightBox = /** @type {const} */ ([0.2, 0.2, 0.1, 0.1]);
    const stalePersisted = Object.freeze(
      poly.map(([x, y]) => Object.freeze(/** @type {const} */ ([x + 0.1, y + 0.1])))
    );
    const healedPoly = resolveTrackedPolygon(maskA, tightBox, {
      detector: 'scene_shift',
      persistedPolygon: stalePersisted,
    });
    assert.notEqual(healedPoly, stalePersisted);
    assert.ok(Math.abs(healedPoly[2][0] - 0.3) < 1e-9);
    assert.ok(Math.abs(healedPoly[2][1] - 0.3) < 1e-9);

    // Cold scene_shift with same dimensions translates; resized dimensions project
    const shiftedSameSize = resolveTrackedPolygon(maskA, [0.25, 0.2, 0.2, 0.2], {detector: 'scene_shift'});
    assert.ok(Math.abs(shiftedSameSize[0][0] - 0.25) < 1e-9);
    assert.ok(Math.abs(shiftedSameSize[0][1] - 0.2) < 1e-9);
    assert.ok(Math.abs(shiftedSameSize[2][0] - 0.45) < 1e-9);
    assert.ok(Math.abs(shiftedSameSize[2][1] - 0.4) < 1e-9);

    const inst = buildTrackedInstance(maskA, [0.2, 0.2, 0.2, 0.2], {
      score: 0.9,
      detector: 'onnx',
      updatedAt: 1234,
    });
    assert.ok(inst.coverBox[2] > inst.box[2]);
    assert.ok(inst.frigateBox[3] > inst.coverBox[3]);
    assert.equal(inst.updatedAt, 1234);
  });
});
