/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for split configuration modules under src/config/:
 * constants, camera-config, env, validation, resolvers, builder, and index.js re-exports.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');

const {CAMERA_MODES, CARD_THEMES, clampNum} = require('../../src/config/constants');
const {
  CameraConfig,
  resolveCameraCapabilities,
  stripRtspUrlFragment,
  hasDirectRtspUrl,
} = require('../../src/config/camera-config');
const {resolveBuildInfo, resolveServiceEndpoints, expandConfigEnvVars} = require('../../src/config/env');
const {isConfigRootMapping, isCameraConfigEntry, validateConfig} = require('../../src/config/validation');
const {getEventPriority, resolveCameraMode} = require('../../src/config/resolvers');
const {BridgeConfigBuilder, CameraConfigBuilder, resolveCameraConfig} = require('../../src/config/builder');
const {log} = require('../../src/logger');
const configIndex = require('../../src/config/index');
const configRoot = require('../../src/config');

describe('src/config split modules', () => {
  it('provides frozen enums and clampNum in constants.js', () => {
    // Verify constants.js freezes mode/theme enums and clamps numeric inputs with fallbacks.
    assert.equal(Object.isFrozen(CAMERA_MODES), true);
    assert.equal(Object.isFrozen(CARD_THEMES), true);
    assert.equal(clampNum(200, 5, 60, 15), 60);
    assert.equal(clampNum('', 5, 60, 15), 15);
  });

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

  it('resolves build metadata, service endpoints, and env placeholders in env.js', () => {
    // Verify env.js derives go2rtc host from FRIGATE_HOST and expands ${VAR:-default} placeholders.
    const build = resolveBuildInfo({BRIDGE_VERSION: '1.2.3', BRIDGE_COMMIT: 'abc1234'});
    assert.deepEqual(build, {version: '1.2.3', commit: 'abc1234'});
    const endpoints = resolveServiceEndpoints({FRIGATE_HOST: 'nvr.local'});
    assert.equal(endpoints.frigate_url, 'http://nvr.local:5000');
    assert.equal(endpoints.go2rtc_url, 'http://nvr.local:1984');
    assert.equal(endpoints.rtsp_publish_url, 'rtsp://nvr.local:8554/{name}');
    assert.deepEqual(expandConfigEnvVars({a: '${CAM_NAME:-front}', b: '$${LITERAL}'}, {}), {
      a: 'front',
      b: '${LITERAL}',
    });
  });

  it('validates single-pass config schemas in validation.js and builds frozen configs in resolvers/builder', () => {
    // Verify validation.js collects multiple errors in one pass and BridgeConfigBuilder freezes the result.
    assert.throws(() => validateConfig({cameras: [], bad_top: 1}), /cameras.*bad_top/);
    assert.equal(getEventPriority('someone loitering'), 200);
    assert.equal(getEventPriority('doorbell rings'), 1000);
    assert.equal(resolveCameraMode({rtsp_url: 'rtsp://127.0.0.1:8554/baby'}), 'rtsp');

    const built = new BridgeConfigBuilder({cameras: [{serial: 'SN0000000402', mode: 'backfill'}]}, {}).build();
    assert.equal(Object.isFrozen(built), true);
    assert.equal(Object.isFrozen(built.cameras[0]), true);
    assert.equal(built.cameras[0].timers.alwaysBackfill, true);
  });

  it('exposes the frozen cfg singleton and re-exports all modules from src/config/index.js', () => {
    // Verify require('../src/config') resolves src/config/index.js and preserves every exported reference.
    assert.equal(configRoot, configIndex);
    assert.equal(Object.isFrozen(configRoot.cfg), true);
    assert.equal(configRoot.CameraConfig, CameraConfig);
    assert.equal(configRoot.resolveCameraCapabilities, resolveCameraCapabilities);
    assert.equal(configRoot.BridgeConfigBuilder, BridgeConfigBuilder);
    assert.equal(configRoot.CameraConfigBuilder, CameraConfigBuilder);
    assert.equal(configRoot.validateConfig, validateConfig);
    assert.equal(configRoot.resolveCameraConfig, resolveCameraConfig);
    assert.equal(configRoot.resolveServiceEndpoints, resolveServiceEndpoints);
    assert.equal(configRoot.clampNum, clampNum);
  });

  it('stamps frozen CameraCapabilities traits onto CameraConfig across all camera modes and hardware types', () => {
    // Verify R-07d stamps usesEufyWs, supportsApiWake, supportsBackfill, backfillOnlyOnEvent, supportsRtspPull,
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

  it('builds frozen CameraConfig instances across ordered CameraConfigBuilder stages and prerequisites', (t) => {
    // Verify R-04a resolves per-camera config through CameraConfigBuilder stages, enforces cross-stage prerequisites,
    // emits deduplicated warnings, stamps CameraCapabilities, and delegates resolveCameraConfig() to fromRaw().
    const rawCam = {
      serial: 'SN0000000420',
      name: 'porch_cam',
      mode: 'custom',
      power_mode: 'custom',
      hold_secs: 45,
      end_early: false,
      recording_retrigger_interval: 10,
      streaming_quality: 7,
      trigger_events: ['person', 'ring'],
      card_theme: 'glance',
      card_position: 'top-right',
      sleep_screen: 'slate',
      telemetry: {temperature: true},
    };
    const built = CameraConfigBuilder.fromRaw(rawCam, {preserve_aspect_ratio: false})
      .withIdentity()
      .withTimers()
      .withTriggers()
      .withCard()
      .withTelemetry()
      .withHardwareRecording()
      .emitConfigWarnings()
      .build();

    assert.equal(built instanceof CameraConfig, true);
    assert.equal(Object.isFrozen(built), true);
    assert.equal(Object.isFrozen(built.getCapabilities()), true);
    assert.equal('explicitSerial' in rawCam, false, 'CameraConfigBuilder must not mutate input rawCam');
    assert.equal(built.getName(), 'porch_cam');
    assert.equal(built.getSerial(), 'SN0000000420');
    assert.equal(built.preserveAspect, false);
    assert.equal(built.timers.holdMs, 45000);
    assert.equal(built.hwRecordingConfig.powerWorkingMode, 2);
    assert.equal(built.hwRecordingConfig.recordingClipLength, 45);
    assert.equal(built.hwRecordingConfig.streamingQuality, 7);
    assert.equal(built.triggers.has('person') && built.triggers.has('ring'), true);
    assert.equal(built.cardConfig.theme, 'glance');
    assert.equal(built.cardConfig.position, 'top-right');
    assert.equal(built.cardConfig.sleepScreen, 'slate');
    assert.equal(built.telemetryConfig.temperature, true);
    assert.equal(built.getCapabilities().supportsPowerSync, true);

    const outOfOrder = CameraConfigBuilder.fromRaw({
      serial: 'SN0000000421',
      mode: 'rtsp',
      power_mode: 'surveillance',
    })
      .withHardwareRecording()
      .build();
    assert.equal(outOfOrder.getName(), 'SN0000000421');
    assert.equal(outOfOrder.timers.holdMs, 60000);
    assert.equal(outOfOrder.hwRecordingConfig.powerWorkingMode, 1);
    assert.equal(outOfOrder.getCapabilities().supportsPowerSync, true);

    const directShorthand = CameraConfigBuilder.fromRaw({
      name: 'direct_only',
      rtsp_url: 'rtsp://127.0.0.1:8554/ch0#backchannel=0',
    }).build();
    assert.equal(directShorthand.rtsp_url, 'rtsp://127.0.0.1:8554/ch0');
    assert.equal(directShorthand.startupSnapshot, false);
    assert.equal(directShorthand.getCapabilities().usesEufyWs, false);
    assert.equal(directShorthand.getCapabilities().supportsRtspPull, true);

    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      CameraConfigBuilder.fromRaw({
        serial: 'SN0000000422',
        mode: 'p2p',
        use_rtsp: true,
        sleep_screen: 'black',
        startup_snapshot: true,
      })
        .emitConfigWarnings()
        .emitConfigWarnings()
        .build();
    } finally {
      log.warn = origWarn;
    }
    assert.equal(warns.filter((w) => w.includes('ignoring use_rtsp=true')).length, 1);
    assert.equal(warns.filter((w) => w.includes('ignoring startup_snapshot=true')).length, 1);

    const fromRawSpy = t.mock.method(CameraConfigBuilder, 'fromRaw');
    const viaResolver = resolveCameraConfig({serial: 'SN0000000423', mode: 'backfill'});
    assert.equal(fromRawSpy.mock.callCount(), 1);
    assert.equal(resolveCameraConfig(viaResolver), viaResolver);
    assert.equal(CameraConfigBuilder.fromRaw(viaResolver).build(), viaResolver);
  });

  it('builds deeply frozen raw camera fixtures via CameraRawConfigBuilder without mutating prior snapshots', () => {
    // Verify R-04d CameraRawConfigBuilder produces frozen raw Eufy, doorbell, and direct-RTSP camera configs that
    // pass validateConfig() and resolveCameraConfig() cleanly while isolating subsequent builder mutations.
    const {CameraRawConfigBuilder} = require('../helpers/fixtures');

    const builder = CameraRawConfigBuilder.eufy('SN0000000490', 'garden_cam')
      .withIdentity({title: 'Garden Camera', stationSerial: 'SN0000000400'})
      .withMode('custom', {useRtsp: false, backfillOnly: true, backfillEnabled: true})
      .withTimers({
        holdSecs: 40,
        streamMaxSecs: 300,
        frigateEventSecs: 50,
        endEarly: false,
        idleTimeoutSecs: 0,
        viewLingerSecs: 25,
        viewMaxSecs: 180,
      })
      .withBatterySaver({
        lowBatteryThreshold: 25,
        criticalBatteryThreshold: 8,
        lowBatteryHoldSecs: 15,
        lowBatteryWakeOnView: true,
      })
      .withPowerAndQuality({
        powerMode: 'custom',
        streamingQuality: 7,
        recordingClipLength: 45,
        recordingEndEarly: false,
        recordingRetriggerInterval: 10,
        trackStuckSpotlight: true,
      })
      .withTriggers(['person', 'vehicle'])
      .withCard({
        cardTheme: 'glance',
        cardPosition: 'top-left',
        cardShowOnLive: false,
        sleepScreen: 'slate',
        startupSnapshot: false,
        autoFrigateMask: false,
      })
      .withTelemetry({temperature: true, last_seen: true});

    const firstSnapshot = builder.build();
    builder.withMode('rtsp').withTriggers(['motion']);
    const secondSnapshot = builder.build();

    assert.equal(Object.isFrozen(firstSnapshot), true);
    assert.equal(Object.isFrozen(firstSnapshot.trigger_events), true);
    assert.equal(Object.isFrozen(firstSnapshot.telemetry), true);
    assert.equal(firstSnapshot.mode, 'custom');
    assert.deepEqual(firstSnapshot.trigger_events, ['person', 'vehicle']);
    assert.equal(secondSnapshot.mode, 'rtsp');
    assert.deepEqual(secondSnapshot.trigger_events, ['motion']);

    validateConfig({cameras: [firstSnapshot]});
    const resolved = resolveCameraConfig(firstSnapshot);
    assert.equal(resolved.getName(), 'garden_cam');
    assert.equal(resolved.getSerial(), 'SN0000000490');
    assert.equal(resolved.timers.alwaysBackfill, true);
    assert.equal(resolved.timers.holdMs, 40000);
    assert.equal(resolved.hwRecordingConfig.recordingClipLength, 45);
    assert.equal(resolved.hwRecordingConfig.streamingQuality, 7);
    assert.equal(resolved.trackStuckSpotlight, true);

    const doorbellRaw = CameraRawConfigBuilder.doorbell('T8214T0000000491', 'entry_bell').withMode('backfill').build();
    const resolvedDoorbell = resolveCameraConfig(doorbellRaw);
    assert.equal(resolvedDoorbell.getCapabilities().supportsRtspPull, false);
    assert.equal(resolvedDoorbell.getCapabilities().backfillOnlyOnEvent, true);

    const directRaw = CameraRawConfigBuilder.directRtsp('crib_cam', 'rtsp://127.0.0.1:8554/crib')
      .withOverrides({card_theme: 'minimal'})
      .build();
    validateConfig({cameras: [directRaw]});
    const resolvedDirect = resolveCameraConfig(directRaw);
    assert.equal(resolvedDirect.getCapabilities().usesEufyWs, false);
    assert.equal(resolvedDirect.cardConfig.theme, 'minimal');
  });

  it('narrows unknown YAML root and camera entries via isConfigRootMapping and isCameraConfigEntry', () => {
    // Verify R-08e narrows unknown YAML values with pure root/camera predicates before schema key inspection.
    assert.equal(typeof isConfigRootMapping, 'function');
    assert.equal(typeof isCameraConfigEntry, 'function');
    assert.equal(configRoot.isConfigRootMapping, isConfigRootMapping);
    assert.equal(configRoot.isCameraConfigEntry, isCameraConfigEntry);

    assert.equal(isConfigRootMapping({cameras: []}), true);
    assert.equal(isCameraConfigEntry({serial: 'SN0000000499'}), true);
    for (const nonMapping of [null, undefined, [], ['serial'], 'str', 42, true]) {
      assert.equal(isConfigRootMapping(nonMapping), false);
      assert.equal(isCameraConfigEntry(nonMapping), false);
    }

    for (const invalidRoot of [null, undefined, [], 'scalar']) {
      assert.throws(() => validateConfig(invalidRoot), /configuration must be a YAML mapping/);
    }
    assert.throws(
      () => validateConfig({cameras: [['not_a_mapping']]}),
      (err) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.equal(message.includes('"cameras" must list at least one'), true);
        assert.equal(message.includes('unknown camera key'), false);
        return true;
      }
    );
  });
});
