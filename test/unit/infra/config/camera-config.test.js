// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for CameraConfig identity helpers, RTSP fragment stripping, and CameraCapabilities
 * (src/infra/config/camera-config.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {
  CameraConfig,
  resolveCameraCapabilities,
  stripRtspUrlFragment,
  hasDirectRtspUrl,
} = require('../../../../src/infra/config/camera-config');
const {resolveCameraConfig} = require('../../../../src/infra/config/builder');

describe('CameraConfig & CameraCapabilities (src/infra/config/camera-config.js)', () => {
  it('normalizes camera identities without mutating input objects and constructs fixed CameraConfig shapes', () => {
    // Verify camera-config.js strips RTSP fragments, keeps normalizeIdentity pure, and avoids Object.assign(this).
    assert.equal(
      stripRtspUrlFragment('rtsp://user:pa#ss@127.0.0.1:8554/cam#backchannel=0'),
      'rtsp://user:pa#ss@127.0.0.1:8554/cam'
    );
    assert.equal(hasDirectRtspUrl({rtsp_url: 'rtsp://127.0.0.1:8554/cam'}), true);
    assert.equal(hasDirectRtspUrl({serial: 'SN0000000401'}), false);

    /** @type {Record<string, unknown>} */
    const rawEufy = {serial: 'SN0000000401'};
    const id = CameraConfig.normalizeIdentity(rawEufy);
    assert.deepEqual(id, {serial: 'SN0000000401', name: 'SN0000000401', explicitSerial: 'SN0000000401'});
    assert.equal(rawEufy.name, undefined, 'normalizeIdentity must not mutate rawCam.name in place');

    /** @type {Record<string, unknown>} */
    const rawDirect = {name: 'nursery', rtsp_url: 'rtsp://127.0.0.1:8554/nursery'};
    const directId = CameraConfig.normalizeIdentity(rawDirect);
    assert.deepEqual(directId, {serial: 'nursery', name: 'nursery', explicitSerial: ''});
    assert.equal(rawDirect.serial, undefined, 'normalizeIdentity must not mutate rawDirect.serial in place');
    assert.equal(Object.getOwnPropertySymbols(rawDirect).length, 0, 'normalizeIdentity must not attach symbols');

    const cfgObj = new CameraConfig({serial: 'SN0000000401', unexpectedDynamicProp: 42});
    assert.equal('unexpectedDynamicProp' in cfgObj, false, 'CameraConfig constructor must assign fixed fields only');
    const snapAt = new Date(2026, 10, 19, 18, 16, 4);
    assert.equal(CameraConfig.formatCacheFilePrefix('porch', 'SN0000000401'), 'porch_SN0000000401_snapshot_');
    assert.equal(
      CameraConfig.formatCacheFileName('porch', 'SN0000000401', snapAt),
      'porch_SN0000000401_snapshot_2026-11-19_18-16-04.jpg'
    );
  });

  it('stamps frozen CameraCapabilities traits onto CameraConfig across all camera modes and hardware types', () => {
    // Verify: stamps usesEufyWs, supportsApiWake, supportsBackfill, backfillOnlyOnEvent, supportsRtspPull,
    // supportsPowerSync, and supportsTelemetry once onto resolved CameraConfig instances.
    const directCam = resolveCameraConfig({
      name: 'nursery_direct',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
    });
    assert.equal(Object.isFrozen(directCam.capabilities), true);
    assert.deepEqual(directCam.getCapabilities(), {
      usesEufyWs: false,
      supportsApiWake: false,
      supportsBackfill: false,
      backfillOnlyOnEvent: false,
      supportsRtspPull: true,
      supportsPowerSync: false,
      supportsTelemetry: false,
      supportsPrivacyMasks: false,
    });

    const keepAutoCam = resolveCameraConfig({
      serial: 'SN0000000410',
      mode: 'auto',
      power_mode: 'keep',
    });
    assert.deepEqual(keepAutoCam.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: true,
      backfillOnlyOnEvent: false,
      supportsRtspPull: true,
      supportsPowerSync: false,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });

    const doorbellBackfill = resolveCameraConfig({
      serial: 'T8214T0000000411',
      mode: 'backfill',
      use_rtsp: false,
    });
    assert.deepEqual(doorbellBackfill.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: true,
      backfillOnlyOnEvent: true,
      supportsRtspPull: false,
      supportsPowerSync: false,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });

    const p2pSurveillanceNoBf = resolveCameraConfig({
      serial: 'SN0000000412',
      mode: 'p2p',
      backfill_enabled: false,
      power_mode: 'surveillance',
    });
    assert.deepEqual(p2pSurveillanceNoBf.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: false,
      backfillOnlyOnEvent: false,
      supportsRtspPull: false,
      supportsPowerSync: true,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });

    const customBackfillPower = resolveCameraConfig({
      serial: 'SN0000000413',
      mode: 'custom',
      backfill_only: true,
      use_rtsp: true,
      power_mode: 'custom',
    });
    assert.deepEqual(customBackfillPower.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: true,
      backfillOnlyOnEvent: true,
      supportsRtspPull: true,
      supportsPowerSync: true,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });
  });

  it('enforces CameraCapabilities non-contradiction invariants on direct and un-timed CameraConfig inputs', () => {
    // Verify resolveCameraCapabilities never sets backfillOnlyOnEvent=true when supportsBackfill=false, does not
    // disable RTSP by serial prefix (requires explicit use_rtsp: false), and stamps mode-accurate traits on direct
    // new CameraConfig(...) calls.
    assert.deepEqual(
      resolveCameraCapabilities({
        serial: 'SN0000000414',
        useRtsp: true,
        alwaysBackfill: true,
        backfillDownloads: false,
      }),
      {
        usesEufyWs: true,
        supportsApiWake: true,
        supportsBackfill: false,
        backfillOnlyOnEvent: false,
        supportsRtspPull: true,
        supportsPowerSync: false,
        supportsTelemetry: true,
        supportsPrivacyMasks: false,
      }
    );
    assert.equal('isDoorbellSerial' in CameraConfig, false);
    assert.equal(resolveCameraCapabilities({serial: 't8214t0000000415', useRtsp: true}).supportsRtspPull, true);
    assert.equal(resolveCameraCapabilities({serial: 't8214t0000000415', useRtsp: false}).supportsRtspPull, false);

    const untimedP2p = new CameraConfig({
      serial: 'SN0000000416',
      mode: 'p2p',
      backfill_enabled: false,
    });
    assert.deepEqual(untimedP2p.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: false,
      backfillOnlyOnEvent: false,
      supportsRtspPull: false,
      supportsPowerSync: false,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });

    const untimedBackfill = new CameraConfig({
      serial: 'SN0000000417',
      mode: 'backfill',
    });
    assert.deepEqual(untimedBackfill.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: true,
      backfillOnlyOnEvent: true,
      supportsRtspPull: true,
      supportsPowerSync: false,
      supportsTelemetry: true,
      supportsPrivacyMasks: false,
    });
  });

  it('attaches frozen maskTracking, privacyMasks, accessors, and supportsPrivacyMasks on CameraConfig', () => {
    // Verify: CameraConfig exposes frozen maskTracking and privacyMasks accessors plus hasPrivacyMasks() and
    // supportsPrivacyMasks capability across direct RTSP and Eufy cameras.
    const defaultCam = resolveCameraConfig({serial: 'SN0000000418'});
    assert.equal(Object.isFrozen(defaultCam.maskTracking), true);
    assert.equal(Object.isFrozen(defaultCam.privacyMasks), true);
    assert.equal(defaultCam.getMaskTracking(), defaultCam.maskTracking);
    assert.equal(defaultCam.getPrivacyMasks(), defaultCam.privacyMasks);
    assert.equal(defaultCam.getMaskTracking().enabled, false);
    assert.deepEqual(defaultCam.getPrivacyMasks(), []);
    assert.equal(defaultCam.hasPrivacyMasks(), false);
    assert.equal(defaultCam.getCapabilities().supportsPrivacyMasks, false);

    const directMaskedCam = resolveCameraConfig({
      name: 'nursery_masked',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      privacy_masks: [{id: 'living_tv', target: 'tv', approx_box: [0.55, 0.15, 0.35, 0.35]}],
    });
    assert.equal(Object.isFrozen(directMaskedCam.getMaskTracking()), true);
    assert.equal(Object.isFrozen(directMaskedCam.getPrivacyMasks()), true);
    assert.equal(Object.isFrozen(directMaskedCam.getPrivacyMasks()[0]), true);
    assert.equal(Object.isFrozen(directMaskedCam.getPrivacyMasks()[0].approxBox), true);
    assert.equal(directMaskedCam.getMaskTracking().enabled, true);
    assert.equal(directMaskedCam.getPrivacyMasks().length, 1);
    assert.equal(directMaskedCam.hasPrivacyMasks(), true);
    assert.equal(directMaskedCam.getCapabilities().supportsPrivacyMasks, true);

    const disabledMaskedCam = resolveCameraConfig({
      serial: 'SN0000000419',
      mask_tracking: {enabled: false},
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    assert.equal(disabledMaskedCam.getMaskTracking().enabled, false);
    assert.equal(disabledMaskedCam.getPrivacyMasks().length, 1);
    assert.equal(disabledMaskedCam.hasPrivacyMasks(), false);
    assert.equal(disabledMaskedCam.getCapabilities().supportsPrivacyMasks, false);

    const directConstructed = new CameraConfig({
      serial: 'SN0000000420',
      maskTracking: Object.freeze({
        enabled: true,
        detector: null,
        probeIntervalMs: 5000,
        settleMs: 2000,
        missThreshold: 3,
        workerIdleUnloadMs: 300000,
        debugOverlay: 'off',
        debugColor: 'yellow',
      }),
      privacyMasks: [
        Object.freeze({
          id: 'tv',
          target: 'tv',
          detector: 'onnx',
          approxBox: null,
          searchScope: 'full_frame',
          minConfidence: 0.4,
          maxInstances: 1,
          cover: 'frost',
          frigateMask: 'none',
          padding: 0.04,
          frigateBottomPad: 0,
        }),
      ],
    });
    assert.equal(Object.isFrozen(directConstructed.getPrivacyMasks()), true);
    assert.equal(directConstructed.hasPrivacyMasks(), true);
    assert.equal(directConstructed.getCapabilities().supportsPrivacyMasks, true);
  });

  it('defaults fallbackDetector to "none" and supports Layer 2 detector "http" on CameraConfig', () => {
    // Verify: DEFAULT_DISABLED_MASK_TRACKING defaults fallbackDetector to "none" and resolved CameraConfig
    // preserves detector "http" and fallback_detector across direct RTSP and Eufy cameras.
    const bareCam = new CameraConfig({serial: 'SN0000000421'});
    assert.equal(Object.isFrozen(bareCam.getMaskTracking()), true);
    assert.equal(bareCam.getMaskTracking().enabled, false);
    assert.equal(bareCam.getMaskTracking().detector, null);
    assert.equal(bareCam.getMaskTracking().fallbackDetector, 'none');

    const defaultResolved = resolveCameraConfig({serial: 'SN0000000422'});
    assert.equal(defaultResolved.getMaskTracking().fallbackDetector, 'none');

    const httpMaskedCam = resolveCameraConfig({
      name: 'playroom_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/playroom',
      mask_tracking: {
        detector: 'http',
        fallback_detector: 'onnx',
      },
      privacy_masks: [{id: 'wall_tv', target: 'television screen'}],
    });
    assert.equal(Object.isFrozen(httpMaskedCam.getMaskTracking()), true);
    assert.equal(httpMaskedCam.getMaskTracking().enabled, true);
    assert.equal(httpMaskedCam.getMaskTracking().detector, 'http');
    assert.equal(httpMaskedCam.getMaskTracking().fallbackDetector, 'onnx');
    assert.equal(httpMaskedCam.getPrivacyMasks()[0].detector, 'http');
    assert.equal(httpMaskedCam.hasPrivacyMasks(), true);
    assert.equal(httpMaskedCam.getCapabilities().supportsPrivacyMasks, true);
  });

  it('Verify: attaches frozen PtzConfig and getPtzConfig() on CameraConfig across Eufy and direct RTSP cameras', () => {
    const bareCam = new CameraConfig({serial: 'SN0000000430'});
    assert.equal(Object.isFrozen(bareCam.getPtzConfig()), true);
    assert.deepEqual(bareCam.getPtzConfig(), {
      enabled: 'auto',
      stepMs: 700,
      maxSteps: 15,
      presets: 4,
      homePreset: null,
      exposeCalibrate: false,
    });

    const configuredCam = new CameraConfig({
      serial: 'SN0000000431',
      ptz: {
        enabled: true,
        step_ms: 1000,
        max_steps: 10,
        presets: 6,
        home_preset: 1,
        expose_calibrate: true,
      },
    });
    assert.equal(Object.isFrozen(configuredCam.getPtzConfig()), true);
    assert.deepEqual(configuredCam.getPtzConfig(), {
      enabled: true,
      stepMs: 1000,
      maxSteps: 10,
      presets: 6,
      homePreset: 1,
      exposeCalibrate: true,
    });

    const directCam = new CameraConfig({
      name: 'nursery_direct_ptz',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, step_ms: 1000},
    });
    assert.equal(Object.isFrozen(directCam.getPtzConfig()), true);
    assert.equal(directCam.getPtzConfig().enabled, false);

    // Verify: hybrid rtsp_url + explicit serial retains resolved PtzConfig while staying direct RTSP.
    const hybridCam = resolveCameraConfig({
      name: 'nursery_hybrid_ptz',
      serial: 'T8352P0000000002',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, step_ms: 850},
    });
    assert.equal(hybridCam.getCapabilities().usesEufyWs, false);
    assert.equal(hybridCam.explicitSerial, 'T8352P0000000002');
    assert.equal(hybridCam.getPtzConfig().enabled, true);
    assert.equal(hybridCam.getPtzConfig().stepMs, 850);
  });
});
