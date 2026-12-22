// Verify: Privacy-mask probe execution, coalescing, frame-change gating, debug-overlay sleeping-card refresh,
// and debug TTL expiry in src/detection/probe-runner.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for privacy-mask probe execution, coalescing, frame-change gating, and debug TTL expiry
 * (src/detection/probe-runner.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_CACHE_DIR} = require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');
const {FRAME, W, H, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {PrivacyMaskTracker, MASK_TRACKER_STATES} = require('../../../src/detection/tracker');
const {createProbeRunner, probeCameraPrivacyMasks} = require('../../../src/detection/probe-runner');

/**
 * Builds a high-contrast 1280x720 checkerboard YUV420p frame shifted horizontally by `shiftX` pixels.
 *
 * @param {number} shiftX - Horizontal pixel shift.
 * @returns {Buffer}
 */
function createTexturedFrame(shiftX) {
  const buf = Buffer.alloc(FRAME);
  for (let y = 0; y < H; y++) {
    const rowOff = y * W;
    const by = Math.floor(y / 90) & 1;
    for (let x = 0; x < W; x++) {
      const bx = Math.floor((x + shiftX) / 128) & 1;
      buf[rowOff + x] = (bx ^ by) === 0 ? 50 : 210;
    }
  }
  buf.fill(128, W * H);
  return buf;
}

/**
 * Creates a Camera with an explicitly attached PrivacyMaskTracker.
 *
 * @param {Record<string, unknown>} rawCfg - Raw camera config.
 * @param {Uint8Array|null} frame - Initial clean snapshot buffer.
 * @param {import('../../../src/detection/locators/contract').MaskLocatorLookup} [maskLocators] - Locator lookup.
 * @param {((cam: Camera) => void)|null} [onRender] - Optional card renderer callback.
 * @returns {Camera}
 */
function createMaskedCamera(rawCfg, frame, maskLocators, onRender = null) {
  const resolved = resolveCameraConfig(rawCfg);
  const tracker = new PrivacyMaskTracker(resolved, maskLocators ? {locators: maskLocators} : undefined);
  return new Camera(resolved, {frame, lastSeen: '12:00', privacyMasks: tracker}, onRender);
}

describe('Privacy Mask Probe Runner (src/detection/probe-runner.js)', () => {
  it('expires timed debug_overlay overrides and immediately re-renders sleeping cards', () => {
    // Verify: inspectCamera calls tracker.expireDebugOverlay(now) and re-renders sleeping cards once TTL expires.
    const baseFrame = Buffer.alloc(FRAME);
    baseFrame.fill(180, 0, W * H);
    baseFrame.fill(128, W * H);

    const cam = createMaskedCamera(
      {
        name: 'probe_ttl_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/probe_ttl',
        sleep_screen: 'snapshot',
        card_theme: 'none',
        privacy_masks: [
          {id: 'win', target: 'region', detector: 'static', approx_box: [0.4, 0.2, 0.3, 0.3], cover: 'none'},
        ],
      },
      baseFrame,
      undefined,
      renderCameraCards
    );
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);
    const cleanSleepingBuf = Buffer.from(cam.getCard().getAsleepBuffer());

    const t0 = Date.now();
    tracker.setDebugOverlayOverride('outline', 10_000, t0);
    renderCameraCards(cam);
    const debugSleepingBuf = Buffer.from(cam.getCard().getAsleepBuffer());
    assert.notEqual(Buffer.compare(cleanSleepingBuf, debugSleepingBuf), 0);

    const runner = createProbeRunner({
      getCams: () => [cam],
      isShuttingDown: () => false,
      renderCameraCards,
      syncFrigateMotionMasks: async () => {},
    });

    runner.inspectCamera(cam, t0 + 5_000);
    assert.equal(tracker.getEffectiveDebugOverlay(t0 + 5_000), 'outline');
    assert.equal(Buffer.compare(debugSleepingBuf, cam.getCard().getAsleepBuffer()), 0);

    runner.inspectCamera(cam, t0 + 10_000);
    assert.equal(tracker.getEffectiveDebugOverlay(t0 + 10_000), 'off');
    assert.equal(Buffer.compare(cleanSleepingBuf, cam.getCard().getAsleepBuffer()), 0);
  });

  it(
    'evaluates clean frames, coalesces overlapping async probes, refreshes sleeping cards, ' +
      'and triggers Frigate mask sync when tracked boxes change',
    async () => {
      // Verify: non-overlapping probes coalesce, lock updates trigger card render + Frigate sync, and pans settle.
      let locateCalls = 0;
      let prewarmCalls = 0;
      let syncCalls = 0;
      /** @type {readonly [number, number, number, number]} */
      let nextBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
      /** @type {() => void} */
      let releaseFirstProbe = () => {};
      const firstProbeGate = new Promise((resolve) => {
        releaseFirstProbe = () => resolve(undefined);
      });

      const fakeOnnxLocator = {
        name: 'onnx',
        prewarm() {
          prewarmCalls += 1;
        },
        async locate() {
          locateCalls += 1;
          if (locateCalls === 1) {
            await firstProbeGate;
          }
          return Object.freeze({
            detector: 'onnx',
            detections: Object.freeze([{target: 'tv', box: nextBox, score: 0.91, detector: 'onnx'}]),
            durationMs: 6,
            ok: true,
          });
        },
      };

      const frame0 = createTexturedFrame(0);
      const cacheFile = path.join(TEST_CACHE_DIR, 'pr_mask_cam_privacy_masks.json');
      const cam = createMaskedCamera(
        {
          name: 'pr_mask_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/pr_mask',
          sleep_screen: 'snapshot',
          card_theme: 'none',
          card_frigate_mask: false,
          mask_tracking: {settle_secs: 2, probe_interval_secs: 5},
          privacy_masks: [
            {id: 'living_tv', target: 'tv', detector: 'onnx', cover: 'black', frigate_mask: 'motion', padding: 0},
          ],
        },
        Buffer.from(frame0),
        {get: (n) => (n === 'onnx' ? fakeOnnxLocator : undefined)},
        renderCameraCards
      );
      const tracker = cam.getPrivacyMasks();
      assert.ok(tracker);
      const runner = createProbeRunner({
        getCams: () => [cam],
        isShuttingDown: () => false,
        renderCameraCards,
        syncFrigateMotionMasks: async () => {
          syncCalls += 1;
        },
      });
      const sampleY = (/** @type {Uint8Array} */ buf, /** @type {number} */ nx, /** @type {number} */ ny) =>
        buf[Math.floor(ny * H) * W + Math.floor(nx * W)];

      try {
        const t0 = 2_000_000;
        cam.beginSession('rtsp', t0, false);
        cam.recordDecodedFrame(frame0, frame0, {now: t0, lastSeenHm: '12:00'});

        runner.inspectCamera(cam, t0);
        await flushAsync(4);
        assert.equal(locateCalls, 1);

        const joined = runner.probeCamera(cam, {now: t0 + 500});
        runner.inspectCamera(cam, t0 + 6_000);
        await flushAsync(4);
        assert.equal(locateCalls, 1);

        releaseFirstProbe();
        await joined;
        await flushAsync(8);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
        assert.equal(sampleY(cam.getCard().getAsleepBuffer(), 0.65, 0.35), 16);
        assert.equal(syncCalls, 1);

        const pannedFrame = createTexturedFrame(64);
        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 7_000, lastSeenHm: '12:01'});
        runner.inspectCamera(cam, t0 + 7_000);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
        assert.equal(prewarmCalls, 1);

        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 7_500, lastSeenHm: '12:01'});
        runner.inspectCamera(cam, t0 + 7_500);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
        assert.equal(locateCalls, 1);

        nextBox = Object.freeze([0.1, 0.2, 0.3, 0.3]);
        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 9_500, lastSeenHm: '12:01'});
        runner.inspectCamera(cam, t0 + 9_500);
        await flushAsync(8);
        assert.equal(locateCalls, 2);
        assert.deepEqual(tracker.getActiveMasks()[0].box, [0.1, 0.2, 0.3, 0.3]);
        assert.equal(sampleY(cam.getCard().getAsleepBuffer(), 0.25, 0.35), 16);

        await tracker.waitForPendingSaves();
      } finally {
        fs.rmSync(cacheFile, {force: true});
      }
    }
  );

  it('avoids repeated probing on unchanged sleeping snapshots and returns 503 when no frame exists', async () => {
    // Verify: unchanged sleeping snapshots probe once; missing frames return 503 SNAPSHOT_UNAVAILABLE.
    let locateCalls = 0;
    /** @type {readonly [number, number, number, number]} */
    const sleepTvBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
    const fakeLocator = {
      name: 'onnx',
      async locate() {
        locateCalls += 1;
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: sleepTvBox, score: 0.9})]),
          durationMs: 3,
          ok: true,
        });
      },
    };
    const snapshot = Buffer.alloc(FRAME);
    snapshot.fill(150, 0, W * H);
    snapshot.fill(128, W * H);
    const cacheFile = path.join(TEST_CACHE_DIR, 'pr_sleep_cam_privacy_masks.json');

    const cam = createMaskedCamera(
      {
        serial: 'SN0000000911',
        name: 'pr_sleep_cam',
        mode: 'backfill',
        startup_snapshot: false,
        mask_tracking: {probe_interval_secs: 5},
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'black'}],
      },
      snapshot,
      {get: (n) => (n === 'onnx' ? fakeLocator : undefined)},
      renderCameraCards
    );
    const noSnapCam = createMaskedCamera(
      {
        name: 'pr_nosnap_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/pr_nosnap',
        privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.2, 0.2, 0.2, 0.2]}],
      },
      null
    );
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);

    try {
      const runner = createProbeRunner({
        getCams: () => [cam],
        isShuttingDown: () => false,
        renderCameraCards,
        syncFrigateMotionMasks: async () => {},
      });
      const t0 = 3_000_000;
      runner.inspectCamera(cam, t0);
      await flushAsync(6);
      assert.equal(locateCalls, 1);

      runner.inspectCamera(cam, t0 + 6_000);
      runner.inspectCamera(cam, t0 + 12_000);
      runner.inspectCamera(cam, t0 + 60_000);
      await flushAsync(6);
      assert.equal(locateCalls, 1);
      await tracker.waitForPendingSaves();

      const missingRes = await probeCameraPrivacyMasks(noSnapCam, {now: t0});
      assert.deepEqual(missingRes, {
        ok: false,
        statusCode: 503,
        errorCode: 'SNAPSHOT_UNAVAILABLE',
        error: 'No clean snapshot frame available for camera: pr_nosnap_cam',
      });
    } finally {
      fs.rmSync(cacheFile, {force: true});
    }
  });

  it('handles unmasked cameras, debug-overlay sleeping-card refresh without box change, and probe errors', async () => {
    // Verify: unmasked cameras return EMPTY_PROBE_RESULT and no-op on inspectCamera; applied probes with active
    // debug_overlay re-render sleeping cards even when boxesChanged=false; and inspectCamera logs rejected probes.
    const unmaskedCam = new Camera({
      name: 'pr_unmasked_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/pr_unmasked',
    });
    const unmaskedRes = await probeCameraPrivacyMasks(unmaskedCam, {now: 1000});
    assert.deepEqual(unmaskedRes, {applied: false, boxesChanged: false, stale: false});

    let renders = 0;
    /** @type {string[]} */
    const errorSteps = [];
    const baseFrame = Buffer.alloc(FRAME, 0x60);
    const cacheFile = path.join(TEST_CACHE_DIR, 'pr_debug_refresh_cam_privacy_masks.json');
    const fixedBox = Object.freeze(/** @type {const} */ ([0.2, 0.2, 0.3, 0.3]));
    let shouldThrow = false;
    const locator = {
      name: 'onnx',
      async locate() {
        if (shouldThrow) {
          throw new Error('locator exploded');
        }
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: fixedBox, score: 0.92})]),
          durationMs: 2,
          ok: true,
        });
      },
    };
    const cam = createMaskedCamera(
      {
        name: 'pr_debug_refresh_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/pr_debug_refresh',
        mask_tracking: {probe_interval_secs: 5},
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.2, 0.2, 0.3, 0.3], padding: 0}],
      },
      baseFrame,
      {get: (n) => (n === 'onnx' ? locator : undefined)}
    );
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);
    const runner = createProbeRunner({
      getCams: () => [cam],
      isShuttingDown: () => false,
      renderCameraCards: () => {
        renders += 1;
      },
      logError: ({step}) => {
        errorSteps.push(step);
      },
    });

    try {
      runner.inspectCamera(unmaskedCam, 1000);
      assert.equal(renders, 0);

      // First probe transitions provisional -> locked (boxesChanged=true); second probe on same locked box with
      // active debug overlay hits the applied && !boxesChanged debug-card refresh branch.
      tracker.setDebugOverlayOverride('outline', 60_000, 2000);
      const firstProbe = await runner.probeCamera(cam, {now: 2000});
      assert.equal('applied' in firstProbe && firstProbe.applied, true);
      assert.equal('boxesChanged' in firstProbe && firstProbe.boxesChanged, true);
      assert.equal(renders, 1);

      const secondProbe = await runner.probeCamera(cam, {now: 3000});
      assert.equal('applied' in secondProbe && secondProbe.applied, true);
      assert.equal('boxesChanged' in secondProbe && secondProbe.boxesChanged, false);
      assert.equal(renders, 2);
      await tracker.waitForPendingSaves();

      // Rejected runProbe inside inspectCamera routes error to logError({step: 'privacy-mask-probe'}).
      shouldThrow = true;
      cam.beginSession('rtsp', 10_000, true);
      const nextFrame = createTexturedFrame(32);
      cam.recordDecodedFrame(nextFrame, nextFrame, {now: 10_000, lastSeenHm: '12:05'});
      const origRunProbe = tracker.runProbe.bind(tracker);
      tracker.runProbe = async () => {
        throw new Error('runProbe fatal');
      };
      try {
        runner.inspectCamera(cam, 10_000);
        await flushAsync(6);
        assert.deepEqual(errorSteps, ['privacy-mask-probe']);
      } finally {
        tracker.runProbe = origRunProbe;
      }
    } finally {
      fs.rmSync(cacheFile, {force: true});
    }
  });
});
