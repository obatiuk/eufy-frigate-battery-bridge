// Verify: Optional privacy-mask detection feature composition, shared locator scoping,
// and pending-save drain in src/detection/index.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for optional privacy-mask detection feature composition (src/detection/index.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {FRAME, MASK_DETECTOR_TIMEOUT_MS, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {MaskLocatorRegistry} = require('../../../src/detection/locators/locators');
const {createDetectionFeature, createSharedMaskLocators, resolveCameraMaskLocators} = require('../../../src/detection');

describe('Optional Detection Feature (src/detection/index.js)', () => {
  it('returns null when no camera enables privacy masks', () => {
    // Verify: createDetectionFeature returns null for empty lists and cameras without enabled privacy masks.
    const plainCam = new Camera({
      name: 'plain_det_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.10:554/live0',
    });
    const disabledCam = new Camera({
      name: 'disabled_det_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.11:554/live0',
      mask_tracking: {enabled: false},
      privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });

    assert.equal(createDetectionFeature([], {}), null);
    assert.equal(createDetectionFeature([plainCam, disabledCam], {}), null);
  });

  it('returns a frozen feature facade with probe, inspect, and maskUi hooks when enabled', () => {
    // Verify: createDetectionFeature binds probeCamera, inspectCamera, maskUi, and waitForPendingSaves.
    const maskedCam = new Camera(
      {
        name: 'enabled_det_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.12:554/live0',
        privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {
        frame: Buffer.alloc(FRAME, 0x40),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(
          resolveCameraConfig({
            name: 'enabled_det_cam',
            mode: 'rtsp',
            rtsp_url: 'rtsp://192.0.2.12:554/live0',
            privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
          })
        ),
      }
    );

    const feature = createDetectionFeature([maskedCam], {
      isShuttingDown: () => false,
      renderCameraCards: () => {},
      syncFrigateMotionMasks: async () => {},
    });
    assert.ok(feature);
    assert.equal(Object.isFrozen(feature), true);
    assert.equal(typeof feature.probeCamera, 'function');
    assert.equal(typeof feature.inspectCamera, 'function');
    assert.equal(typeof feature.waitForPendingSaves, 'function');
    assert.equal(typeof feature.maskUi.isMaskUiPathname, 'function');
    assert.equal(typeof feature.maskUi.writeMaskUiResponse, 'function');
    assert.equal(feature.maskUi.isMaskUiPathname('/ui/masks'), true);
  });

  it('probeCamera runs detection, renders cards, syncs Frigate, honors shutdown, and reports 503', async () => {
    // Verify: probeCamera executes probes, updates cards/Frigate, skips sync on shutdown, and returns 503.
    const camCfg = resolveCameraConfig({
      name: 'probe_det_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.13:554/live0',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const registry = new MaskLocatorRegistry().register('onnx', {
      name: 'onnx',
      locate: async () => ({
        detector: 'onnx',
        detections: [{target: 'tv', box: [0.5, 0.4, 0.2, 0.2], score: 0.92, detector: 'onnx'}],
        durationMs: 4,
        ok: true,
      }),
    });
    const tracker = new PrivacyMaskTracker(camCfg, {locators: registry});
    const cam = new Camera(
      {
        name: 'probe_det_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.13:554/live0',
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {frame: Buffer.alloc(FRAME, 0x40), lastSeen: '12:00', privacyMasks: tracker}
    );
    const camNoFrame = new Camera(
      {
        name: 'empty_probe_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.14:554/live0',
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {frame: null, lastSeen: '', privacyMasks: new PrivacyMaskTracker(camCfg, {locators: registry})}
    );

    let shuttingDown = false;
    /** @type {string[]} */
    const rendered = [];
    /** @type {Array<{cams: number, forceResync: boolean, shuttingDown: boolean, now: number}>} */
    const syncCalls = [];
    /** @type {string[]} */
    const loggedSteps = [];
    const feature = createDetectionFeature([cam, camNoFrame], {
      isShuttingDown: () => shuttingDown,
      renderCameraCards: (target) => rendered.push(target.getName()),
      syncFrigateMotionMasks: async (cams, opts) => {
        syncCalls.push({
          cams: cams.length,
          forceResync: opts.forceResync,
          shuttingDown: opts.shuttingDown,
          now: opts.now,
        });
        if (opts.now === 6000) {
          throw new Error('frigate unreachable');
        }
      },
      logError: ({step}) => loggedSteps.push(step),
    });
    assert.ok(feature);

    const missingRes = await feature.probeCamera(camNoFrame, {now: 4000});
    assert.deepEqual(missingRes, {
      ok: false,
      statusCode: 503,
      errorCode: 'SNAPSHOT_UNAVAILABLE',
      error: 'No clean snapshot frame available for camera: empty_probe_cam',
    });

    const changedRes = await feature.probeCamera(cam, {now: 5000});
    assert.equal('applied' in changedRes && changedRes.applied, true);
    assert.equal('boxesChanged' in changedRes && changedRes.boxesChanged, true);
    assert.deepEqual(rendered, ['probe_det_cam']);
    assert.deepEqual(syncCalls, [{cams: 2, forceResync: false, shuttingDown: false, now: 5000}]);

    // When shutting down, Frigate sync is skipped even if boxes change.
    shuttingDown = true;
    const camShutdownCfg = resolveCameraConfig({
      name: 'shutdown_probe_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.15:554/live0',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const camShutdown = new Camera(
      {
        name: 'shutdown_probe_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.15:554/live0',
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {
        frame: Buffer.alloc(FRAME, 0x40),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(camShutdownCfg, {locators: registry}),
      }
    );
    await feature.probeCamera(camShutdown, {now: 5500});
    assert.deepEqual(rendered, ['probe_det_cam', 'shutdown_probe_cam']);
    assert.equal(syncCalls.length, 1);

    // Sync failures are routed to logError without rejecting probeCamera.
    shuttingDown = false;
    const camErrCfg = resolveCameraConfig({
      name: 'err_probe_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.16:554/live0',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const camErr = new Camera(
      {
        name: 'err_probe_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.16:554/live0',
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {
        frame: Buffer.alloc(FRAME, 0x40),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(camErrCfg, {locators: registry}),
      }
    );
    await feature.probeCamera(camErr, {now: 6000});
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(loggedSteps, ['privacy-mask-sync']);
  });

  it('inspectCamera probes clean frames once and skips while shutting down or unchanged', async () => {
    // Verify: inspectCamera gates probes by shutdown state and frame changes.
    let locateCalls = 0;
    /** @type {() => void} */
    let resolveFirstLocate = () => {};
    const firstLocateDone = new Promise((resolve) => {
      resolveFirstLocate = () => resolve(undefined);
    });
    const camCfg = resolveCameraConfig({
      name: 'inspect_det_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.17:554/live0',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const registry = new MaskLocatorRegistry().register('onnx', {
      name: 'onnx',
      locate: async () => {
        locateCalls += 1;
        resolveFirstLocate();
        return {
          detector: 'onnx',
          detections: [{target: 'tv', box: [0.4, 0.4, 0.2, 0.2], score: 0.9, detector: 'onnx'}],
          durationMs: 2,
          ok: true,
        };
      },
    });
    const cam = new Camera(
      {
        name: 'inspect_det_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.17:554/live0',
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {
        frame: Buffer.alloc(FRAME, 0x40),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(camCfg, {locators: registry}),
      }
    );

    let shuttingDown = true;
    /** @type {number[]} */
    const syncCalls = [];
    const feature = createDetectionFeature([cam], {
      isShuttingDown: () => shuttingDown,
      syncFrigateMotionMasks: async (_cams, opts) => {
        syncCalls.push(opts.now);
      },
    });
    assert.ok(feature);

    feature.inspectCamera(cam, 1000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locateCalls, 0);

    shuttingDown = false;
    feature.inspectCamera(cam, 2000);
    await firstLocateDone;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locateCalls, 1);
    assert.deepEqual(syncCalls, [2000]);

    // Same unchanged frame while sleeping and stable must not trigger a second probe.
    feature.inspectCamera(cam, 3000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locateCalls, 1);
  });

  it('waitForPendingSaves awaits in-flight tracker saves and tolerates individual rejections', async (t) => {
    // Verify: waitForPendingSaves waits for all cameras' pending saves via Promise.allSettled.
    const camCfgA = resolveCameraConfig({
      name: 'save_cam_a',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.18:554/live0',
      privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const camCfgB = resolveCameraConfig({
      name: 'save_cam_b',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.19:554/live0',
      privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const trackerA = new PrivacyMaskTracker(camCfgA);
    const trackerB = new PrivacyMaskTracker(camCfgB);
    /** @type {() => void} */
    let releaseA = () => {};
    const pendingA = new Promise((resolve) => {
      releaseA = () => resolve(undefined);
    });
    t.mock.method(trackerA, 'waitForPendingSaves', () => pendingA);
    t.mock.method(trackerB, 'waitForPendingSaves', async () => {
      throw new Error('disk full');
    });

    const camA = new Camera(
      {
        name: 'save_cam_a',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.18:554/live0',
        privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {frame: null, lastSeen: '', privacyMasks: trackerA}
    );
    const camB = new Camera(
      {
        name: 'save_cam_b',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.19:554/live0',
        privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {frame: null, lastSeen: '', privacyMasks: trackerB}
    );
    const feature = createDetectionFeature([camA, camB]);
    assert.ok(feature);

    let drained = false;
    const waitPromise = feature.waitForPendingSaves().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false);

    releaseA();
    await waitPromise;
    assert.equal(drained, true);
  });

  it('createSharedMaskLocators returns nulls when disabled and static-only registry without ONNX/HTTP', () => {
    // Verify: disabled cameras allocate nothing; static-only cameras skip ONNX and HTTP locators.
    const disabledCam = resolveCameraConfig({
      name: 'disabled_shared',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.20:554/live0',
    });
    const emptyShared = createSharedMaskLocators([disabledCam]);
    assert.deepEqual(emptyShared, {locators: null, onnxLocator: null, httpLocatorsByFallback: null});
    assert.equal(resolveCameraMaskLocators(disabledCam, emptyShared), null);

    const staticCam = resolveCameraConfig({
      name: 'static_shared',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.21:554/live0',
      privacy_masks: [{id: 'win', target: 'region', detector: 'static', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const staticShared = createSharedMaskLocators([staticCam]);
    assert.ok(staticShared.locators);
    assert.equal(staticShared.onnxLocator, null);
    assert.equal(staticShared.httpLocatorsByFallback, null);
    assert.ok(staticShared.locators.get('static'));
    assert.ok(staticShared.locators.get('scene_shift'));
    assert.equal(staticShared.locators.get('onnx'), undefined);
    assert.equal(resolveCameraMaskLocators(staticCam, staticShared), staticShared.locators);
  });

  it('shares one lazy ONNX locator using max idleUnloadMs and scopes HTTP locators per fallback_detector', () => {
    // Verify: ONNX is shared lazily (including HTTP fallback_detector:'onnx') with max idleUnloadMs and HTTP is scoped.
    /** @type {number[]} */
    const onnxIdleOpts = [];
    /** @type {Array<{url: string, model: string, token: string, timeoutMs: number, fallbackLocator: unknown}>} */
    const httpCreateOpts = [];

    const onnxCam = resolveCameraConfig({
      name: 'onnx_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.22:554/live0',
      mask_tracking: {worker_idle_unload_secs: 120},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx'}],
    });
    const hybridCam = resolveCameraConfig({
      name: 'hybrid_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.23:554/live0',
      mask_tracking: {worker_idle_unload_secs: 600},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'hybrid'}],
    });
    const httpOnnxCam = resolveCameraConfig({
      name: 'http_onnx_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.24:554/live0',
      mask_tracking: {fallback_detector: 'onnx', worker_idle_unload_secs: 300},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'http'}],
    });
    const httpShiftA = resolveCameraConfig({
      name: 'http_shift_a',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.25:554/live0',
      mask_tracking: {fallback_detector: 'scene_shift'},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'http'}],
    });
    const httpShiftB = resolveCameraConfig({
      name: 'http_shift_b',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.26:554/live0',
      mask_tracking: {fallback_detector: 'scene_shift'},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'http'}],
    });
    const httpNoneCam = resolveCameraConfig({
      name: 'http_none_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.27:554/live0',
      mask_tracking: {fallback_detector: 'none'},
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'http'}],
    });

    const fakeOnnx = {
      name: 'onnx',
      locate: async () => ({detector: 'onnx', detections: [], durationMs: 0, ok: true}),
      shutdown: async () => {},
    };
    const shared = createSharedMaskLocators([onnxCam, hybridCam, httpOnnxCam, httpShiftA, httpShiftB, httpNoneCam], {
      maskDetectorUrl: '  https://det.example.invalid/v1  ',
      maskDetectorModel: '  demo-model  ',
      maskDetectorToken: '  tok  ',
      maskDetectorTimeoutMs: 1234.9,
      createOnnxLocator: ({idleUnloadMs}) => {
        onnxIdleOpts.push(idleUnloadMs);
        return fakeOnnx;
      },
      createHttpLocator: (opts) => {
        httpCreateOpts.push(opts);
        return {
          name: 'http',
          locate: async () => ({detector: 'http', detections: [], durationMs: 0, ok: true}),
        };
      },
    });

    assert.deepEqual(onnxIdleOpts, [600000]);
    assert.equal(shared.onnxLocator, fakeOnnx);
    assert.ok(shared.locators);
    assert.ok(shared.httpLocatorsByFallback);
    assert.equal(shared.httpLocatorsByFallback.size, 3);
    assert.equal(httpCreateOpts.length, 3);

    assert.equal(httpCreateOpts[0].url, 'https://det.example.invalid/v1');
    assert.equal(httpCreateOpts[0].model, 'demo-model');
    assert.equal(httpCreateOpts[0].token, 'tok');
    assert.equal(httpCreateOpts[0].timeoutMs, 1234);
    assert.equal(httpCreateOpts[0].fallbackLocator, fakeOnnx);
    assert.equal(httpCreateOpts[1].fallbackLocator, shared.locators.get('scene_shift'));
    assert.equal(httpCreateOpts[2].fallbackLocator, null);

    // Non-HTTP cameras receive the base shared registry directly.
    assert.equal(resolveCameraMaskLocators(onnxCam, shared), shared.locators);

    // HTTP cameras receive frozen lookups scoped to their configured fallback_detector.
    const lookupOnnx = resolveCameraMaskLocators(httpOnnxCam, shared);
    const lookupShiftA = resolveCameraMaskLocators(httpShiftA, shared);
    const lookupShiftB = resolveCameraMaskLocators(httpShiftB, shared);
    const lookupNone = resolveCameraMaskLocators(httpNoneCam, shared);
    assert.ok(lookupOnnx && lookupShiftA && lookupShiftB && lookupNone);
    assert.equal(Object.isFrozen(lookupOnnx), true);
    assert.equal(lookupOnnx.get('http'), shared.httpLocatorsByFallback.get('onnx'));
    assert.equal(lookupShiftA.get('http'), shared.httpLocatorsByFallback.get('scene_shift'));
    assert.equal(lookupShiftB.get('http'), shared.httpLocatorsByFallback.get('scene_shift'));
    assert.equal(lookupNone.get('http'), shared.httpLocatorsByFallback.get('none'));
    assert.equal(lookupOnnx.get('onnx'), fakeOnnx);
    assert.equal(lookupOnnx.get('static'), shared.locators.get('static'));

    // Missing fallback entry in map falls back to base shared registry.
    const partialShared = {locators: shared.locators, httpLocatorsByFallback: new Map()};
    assert.equal(resolveCameraMaskLocators(httpNoneCam, partialShared), shared.locators);

    // HTTP-only camera with fallback_detector:'onnx' still initializes shared ONNX and default timeout.
    /** @type {number[]} */
    const fallbackOnlyOnnx = [];
    /** @type {number[]} */
    const fallbackOnlyTimeouts = [];
    createSharedMaskLocators([httpOnnxCam], {
      maskDetectorTimeoutMs: -5,
      createOnnxLocator: ({idleUnloadMs}) => {
        fallbackOnlyOnnx.push(idleUnloadMs);
        return fakeOnnx;
      },
      createHttpLocator: (opts) => {
        fallbackOnlyTimeouts.push(opts.timeoutMs);
        return {
          name: 'http',
          locate: async () => ({detector: 'http', detections: [], durationMs: 0, ok: true}),
        };
      },
    });
    assert.deepEqual(fallbackOnlyOnnx, [300000]);
    assert.deepEqual(fallbackOnlyTimeouts, [MASK_DETECTOR_TIMEOUT_MS]);
  });
});
