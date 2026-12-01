// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for CameraConfig identity helpers, RTSP fragment stripping, and CameraCapabilities
 * (src/config/camera-config.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  CameraConfig,
  resolveCameraCapabilities,
  stripRtspUrlFragment,
  hasDirectRtspUrl,
} = require('../../../src/config/camera-config');
const {resolveCameraConfig} = require('../../../src/config/builder');

describe('CameraConfig & CameraCapabilities (src/config/camera-config.js)', () => {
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
    });

    const doorbellBackfill = resolveCameraConfig({
      serial: 'T8214T0000000411',
      mode: 'backfill',
    });
    assert.deepEqual(doorbellBackfill.getCapabilities(), {
      usesEufyWs: true,
      supportsApiWake: true,
      supportsBackfill: true,
      backfillOnlyOnEvent: true,
      supportsRtspPull: false,
      supportsPowerSync: false,
      supportsTelemetry: true,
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
    });
  });

  it('enforces CameraCapabilities non-contradiction invariants on direct and un-timed CameraConfig inputs', () => {
    // Verify resolveCameraCapabilities never sets backfillOnlyOnEvent=true when supportsBackfill=false, detects
    // doorbell serials case-insensitively, and stamps mode-accurate traits on direct new CameraConfig(...) calls.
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
      }
    );
    assert.equal(CameraConfig.isDoorbellSerial('t8214t0000000415'), true);
    assert.equal(resolveCameraCapabilities({serial: 't8214t0000000415', useRtsp: true}).supportsRtspPull, false);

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
    });
  });
});
