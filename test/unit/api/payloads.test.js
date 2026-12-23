/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure unit tests for assembleConfigPayload, assembleStatusPayload, buildConfigPayload, and
 * buildStatusPayload (src/api/payloads.js) verifying synthetic BridgeConfigBuilder inputs,
 * capability nulling, key order, and atomic summary rollups.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const {BridgeConfigBuilder} = require('../../../src/infra/config');
const {
  assembleConfigPayload,
  assembleStatusPayload,
  buildConfigPayload,
  buildStatusPayload,
} = require('../../../src/api/payloads');

describe('API payload helpers (src/api/payloads.js)', () => {
  it('builds /api/config purely from synthetic BridgeConfigBuilder instances with exact 36-key order', () => {
    // Verify: assembleConfigPayload reads injected bridgeConfig without global singletons, preserves exact key order,
    // exposes root mask_tracking, mask_model_path, and experimental Layer 2 HTTP detector config with masked URL
    // credentials and zero raw token leakage, demotes top-level power_mode="custom" when no custom Eufy camera exists,
    // exposes eufy_adapter for Eufy setups, and nulls all 16 Eufy keys on direct-RTSP-only bridges.
    const expectedTopKeys = [
      'version',
      'commit',
      'log_level',
      'width',
      'height',
      'live_fps',
      'idle_fps',
      'audio',
      'hwaccel',
      'eufy_adapter',
      'use_rtsp',
      'backfill_enabled',
      'backfill_delay_secs',
      'view_has_priority',
      'instant_event_snapshot',
      'snapshot_capture_delay_secs',
      'view_cooldown_secs',
      'telemetry_poll_secs',
      'offline_grace_secs',
      'low_battery_threshold',
      'critical_battery_threshold',
      'power_mode',
      'streaming_quality',
      'track_stuck_spotlight',
      'forward_face_names',
      'card_frigate_mask',
      'card_show_on_live',
      'mask_tracking',
      'mask_model_path',
      'mask_detector_url',
      'mask_detector_model',
      'mask_detector_token_configured',
      'mask_detector_timeout_ms',
      'ptz',
      'ha_webhook_configured',
      'cameras',
    ];

    const syntheticCfg = new BridgeConfigBuilder(
      {
        width: 1920,
        height: 1080,
        live_fps: 20,
        idle_fps: 4,
        audio: false,
        use_rtsp: false,
        backfill_enabled: false,
        backfill_delay_secs: 12,
        view_has_priority: false,
        instant_event_snapshot: false,
        snapshot_capture_delay_secs: 4,
        view_cooldown_secs: 9,
        telemetry_poll_secs: 120,
        low_battery_threshold: 25,
        critical_battery_threshold: 8,
        power_mode: 'custom',
        streaming_quality: 'high',
        track_stuck_spotlight: true,
        forward_face_names: false,
        card_frigate_mask: false,
        card_show_on_live: false,
        mask_tracking: {
          detector: 'onnx',
          fallback_detector: 'onnx',
          probe_interval_secs: 6.5,
          settle_secs: 2.5,
          miss_threshold: 4,
          worker_idle_unload_secs: 180,
          debug_overlay: 'grid',
          debug_color: 'magenta',
        },
        cameras: [{serial: 'SN0000000601', mode: 'rtsp'}],
      },
      {
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        BRIDGE_HWACCEL: 'nvenc',
        BRIDGE_HTTP_TOKEN: 'super-secret-token',
        BRIDGE_MASK_MODEL_PATH: '/config/models/custom-coco.onnx',
        BRIDGE_MASK_DETECTOR_URL: 'https://detector_user:p@ss:word@mask-detector:8090/detect',
        BRIDGE_MASK_DETECTOR_MODEL: 'qwen3-vl:8b',
        BRIDGE_MASK_DETECTOR_TOKEN: 'detector-secret-token',
        BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '8500',
        HA_WEBHOOK_URL: 'http://192.0.2.10:8123/api/webhook/hook',
      }
    ).build();

    const eufyPayload = assembleConfigPayload(syntheticCfg, {
      version: '9.9.9',
      commit: 'deadbeef',
      logLevel: 'debug',
      hasEufyCameras: true,
      hasCustomEufyCamera: false,
      hasLiveCardTarget: true,
      cameraSummaries: [Object.freeze({name: 'cam1'})],
    });

    assert.equal(Object.isFrozen(eufyPayload), true);
    assert.equal(Object.isFrozen(eufyPayload.cameras), true);
    assert.deepEqual(Object.keys(eufyPayload), expectedTopKeys);
    assert.equal(eufyPayload.version, '9.9.9');
    assert.equal(eufyPayload.commit, 'deadbeef');
    assert.equal(eufyPayload.log_level, 'debug');
    assert.equal(eufyPayload.width, 1920);
    assert.equal(eufyPayload.height, 1080);
    assert.equal(eufyPayload.live_fps, 20);
    assert.equal(eufyPayload.idle_fps, 4);
    assert.equal(eufyPayload.audio, false);
    assert.equal(eufyPayload.hwaccel, 'nvenc');
    assert.equal(eufyPayload.eufy_adapter, 'eufy-ws');
    assert.equal(eufyPayload.use_rtsp, false);
    assert.equal(eufyPayload.backfill_enabled, false);
    assert.equal(eufyPayload.backfill_delay_secs, 12);
    assert.equal(eufyPayload.view_has_priority, false);
    assert.equal(eufyPayload.instant_event_snapshot, false);
    assert.equal(eufyPayload.snapshot_capture_delay_secs, 4);
    assert.equal(eufyPayload.view_cooldown_secs, 9);
    assert.equal(eufyPayload.telemetry_poll_secs, 120);
    assert.equal(eufyPayload.low_battery_threshold, 25);
    assert.equal(eufyPayload.critical_battery_threshold, 8);
    assert.equal(eufyPayload.power_mode, 'keep');
    assert.equal(eufyPayload.streaming_quality, 'high');
    assert.equal(eufyPayload.track_stuck_spotlight, true);
    assert.equal(eufyPayload.forward_face_names, false);
    assert.equal(eufyPayload.card_frigate_mask, false);
    assert.equal(eufyPayload.card_show_on_live, false);
    assert.equal(Object.isFrozen(eufyPayload.mask_tracking), true);
    assert.deepEqual(eufyPayload.mask_tracking, {
      enabled: null,
      detector: 'onnx',
      fallback_detector: 'onnx',
      probe_interval_secs: 6.5,
      settle_secs: 2.5,
      miss_threshold: 4,
      worker_idle_unload_secs: 180,
      debug_overlay: 'grid',
      debug_color: 'magenta',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });
    assert.equal(eufyPayload.mask_model_path, '/config/models/custom-coco.onnx');
    assert.equal(eufyPayload.mask_detector_url, 'https://***@mask-detector:8090/detect');
    assert.equal(eufyPayload.mask_detector_model, 'qwen3-vl:8b');
    assert.equal(eufyPayload.mask_detector_token_configured, true);
    assert.equal(eufyPayload.mask_detector_timeout_ms, 8500);
    assert.equal('mask_detector_token' in eufyPayload, false);
    const serializedEufy = JSON.stringify(eufyPayload);
    assert.equal(serializedEufy.includes('super-secret-token'), false);
    assert.equal(serializedEufy.includes('detector-secret-token'), false);
    assert.equal(serializedEufy.includes('detector_user'), false);
    assert.equal(serializedEufy.includes('p@ss:word'), false);
    assert.equal(eufyPayload.ha_webhook_configured, true);
    assert.deepEqual(eufyPayload.ptz, {
      enabled: 'auto',
      step_ms: 700,
      max_steps: 15,
      presets: 4,
      home_preset: null,
      expose_calibrate: false,
    });

    const customKeptPayload = assembleConfigPayload(syntheticCfg, {
      version: '9.9.9',
      commit: 'deadbeef',
      logLevel: 'info',
      hasEufyCameras: true,
      hasCustomEufyCamera: true,
      hasLiveCardTarget: false,
      cameraSummaries: [],
    });
    assert.equal(customKeptPayload.power_mode, 'custom');
    assert.equal(customKeptPayload.card_show_on_live, null);

    const directOnlyPayload = assembleConfigPayload(syntheticCfg, {
      version: '9.9.9',
      commit: 'deadbeef',
      logLevel: 'info',
      hasEufyCameras: false,
      hasCustomEufyCamera: false,
      hasLiveCardTarget: false,
      cameraSummaries: [],
    });
    assert.deepEqual(Object.keys(directOnlyPayload), expectedTopKeys);
    for (const eufyKey of [
      'eufy_adapter',
      'use_rtsp',
      'backfill_enabled',
      'backfill_delay_secs',
      'view_has_priority',
      'instant_event_snapshot',
      'snapshot_capture_delay_secs',
      'view_cooldown_secs',
      'telemetry_poll_secs',
      'low_battery_threshold',
      'critical_battery_threshold',
      'power_mode',
      'streaming_quality',
      'track_stuck_spotlight',
      'forward_face_names',
      'ptz',
    ]) {
      assert.equal(directOnlyPayload[eufyKey], null, eufyKey + ' must be null when hasEufyCameras is false');
    }

    const viaFacade = buildConfigPayload([], {
      bridgeConfig: syntheticCfg,
      version: '1.0.0',
      commit: 'abc',
      logLevel: 'warn',
    });
    assert.equal(viaFacade.width, 1920);
    assert.equal(viaFacade.version, '1.0.0');
    assert.equal(viaFacade.eufy_adapter, 'eufy-ws');

    const sdkCfg = new BridgeConfigBuilder(
      {cameras: [{serial: 'SN0000000602', mode: 'rtsp'}]},
      {BRIDGE_EUFY_ADAPTER: 'eufy-sdk'}
    ).build();
    assert.equal(assembleConfigPayload(sdkCfg, {hasEufyCameras: true}).eufy_adapter, 'eufy-sdk');
    assert.equal(assembleConfigPayload(sdkCfg, {hasEufyCameras: false}).eufy_adapter, null);
  });

  it('builds /api/status purely via assembleStatusPayload and keeps summary counts locked to cameras', () => {
    // Verify: assembleStatusPayload computes summary counters directly from cameraSummaries, clamps negative uptime,
    // nulls Eufy WS fields on direct-RTSP-only bridges, and returns a deeply frozen 9-key payload.
    const expectedStatusKeys = [
      'ok',
      'shutting_down',
      'version',
      'commit',
      'uptime_secs',
      'services',
      'stations',
      'summary',
      'cameras',
    ];

    const sampleCameras = [
      {
        name: 'live_cam',
        status: 'live',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: false},
        backfill: {pending: false, playing: false},
        viewers: {connected: 2},
      },
      {
        name: 'bf_cam',
        status: 'backfill',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: true},
        backfill: {pending: false, playing: true},
        viewers: {connected: 1},
      },
      {
        name: 'waking_cam',
        status: 'waking',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: false},
        backfill: {pending: false, playing: false},
        viewers: {connected: 0},
      },
      {
        name: 'waiting_cam',
        status: 'waiting',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: false},
        backfill: {pending: true, playing: false},
        viewers: {connected: 0},
      },
      {
        name: 'low_bat_cam',
        status: 'low_battery',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: true},
        backfill: {pending: false, playing: false},
        viewers: {connected: 0},
      },
      {
        name: 'offline_cam',
        status: 'disconnected',
        disrupted: true,
        offline: true,
        telemetry: {low_battery: true},
        backfill: {pending: false, playing: false},
        viewers: {connected: 0},
      },
    ];

    const stationItem = Object.freeze({serial: 'SN0000000600', connected: false});
    const built = assembleStatusPayload({
      now: 50_000,
      version: '2.0.0',
      commit: 'cafebabe',
      startMs: 20_000,
      shuttingDown: false,
      hasEufyCameras: true,
      services: {
        hasEufyCameras: true,
        eufyAdapter: 'eufy-sdk',
        wsConnected: false,
        initialTelemetryLoaded: false,
        frigateConnected: true,
        go2rtcConnected: false,
        haWebhookConfigured: true,
      },
      stationsSummary: [stationItem],
      cameraSummaries: sampleCameras,
    });

    assert.equal(Object.isFrozen(built), true);
    assert.equal(Object.isFrozen(built.services), true);
    assert.equal(Object.isFrozen(built.stations), true);
    assert.equal(Object.isFrozen(built.summary), true);
    assert.equal(Object.isFrozen(built.cameras), true);
    assert.deepEqual(Object.keys(built), expectedStatusKeys);
    assert.equal(built.ok, true);
    assert.equal(built.shutting_down, false);
    assert.equal(built.uptime_secs, 30);
    assert.deepEqual(built.services, {
      eufy_adapter: 'eufy-sdk',
      eufy_connected: false,
      initial_telemetry_loaded: false,
      frigate_connected: true,
      go2rtc_connected: false,
      ha_webhook_configured: true,
    });
    assert.deepEqual(built.stations, [stationItem]);
    assert.deepEqual(built.summary, {
      total_cameras: 6,
      streaming_cameras: 2,
      waking_cameras: 1,
      waiting_cameras: 1,
      sleeping_cameras: 1,
      disrupted_cameras: 1,
      offline_cameras: 1,
      low_battery_cameras: 2,
      pending_backfills: 2,
      connected_viewers: 3,
    });

    const directShutdown = assembleStatusPayload({
      now: 10_000,
      version: '2.0.0',
      commit: 'cafebabe',
      startMs: 25_000,
      shuttingDown: true,
      hasEufyCameras: false,
      services: {
        hasEufyCameras: false,
        eufyAdapter: 'eufy-sdk',
        wsConnected: true,
        initialTelemetryLoaded: true,
        frigateConnected: true,
        go2rtcConnected: true,
        haWebhookConfigured: false,
      },
      stationsSummary: [stationItem],
      cameraSummaries: [],
    });

    assert.equal(directShutdown.ok, false);
    assert.equal(directShutdown.shutting_down, true);
    assert.equal(directShutdown.uptime_secs, 0);
    assert.equal(directShutdown.services.eufy_adapter, null);
    assert.equal(directShutdown.services.eufy_connected, null);
    assert.equal(directShutdown.services.initial_telemetry_loaded, null);
    assert.deepEqual(directShutdown.stations, []);

    const viaStatusFacade = buildStatusPayload([], {
      shuttingDown: false,
      startMs: 1000,
      now: 6000,
      wsConnected: false,
      initialTelemetryLoaded: false,
      eufyAdapter: 'eufy-sdk',
    });
    assert.equal(viaStatusFacade.services.eufy_adapter, 'eufy-sdk');
    assert.equal(viaStatusFacade.services.eufy_connected, false);
    assert.equal(viaStatusFacade.uptime_secs, 5);
  });

  it('keeps canonical key order and default sub-objects across minimal or updated payload inputs', () => {
    // Verify: assembleConfigPayload and assembleStatusPayload emit complete schemas in canonical key order with
    // omitted options defaulted without singletons, and recompute summary counts across camera arrays.
    const syntheticCfg = new BridgeConfigBuilder(
      {
        width: 1280,
        height: 720,
        cameras: [{serial: 'SN0000000610', mode: 'auto'}],
      },
      {BRIDGE_EUFY_ADAPTER: 'eufy-ws'}
    ).build();

    const canonicalCfg = assembleConfigPayload(syntheticCfg, {
      version: '3.0.0',
      commit: 'f00dbabe',
      logLevel: 'info',
      hasEufyCameras: true,
      hasCustomEufyCamera: false,
      hasLiveCardTarget: true,
      cameraSummaries: [Object.freeze({name: 'cam_a'})],
    });

    const defaultedCfg = assembleConfigPayload(syntheticCfg);
    assert.deepEqual(Object.keys(defaultedCfg), Object.keys(canonicalCfg));
    assert.equal(defaultedCfg.version, null);
    assert.equal(defaultedCfg.commit, null);
    assert.equal(defaultedCfg.log_level, null);
    assert.equal(defaultedCfg.width, 1280);
    assert.deepEqual(defaultedCfg.mask_tracking, {
      enabled: null,
      detector: null,
      fallback_detector: 'none',
      probe_interval_secs: 5,
      settle_secs: 2,
      miss_threshold: 3,
      worker_idle_unload_secs: 300,
      debug_overlay: 'off',
      debug_color: 'yellow',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });
    assert.equal(defaultedCfg.mask_model_path, null);
    assert.equal(defaultedCfg.mask_detector_url, null);
    assert.equal(defaultedCfg.mask_detector_token_configured, false);
    assert.equal(defaultedCfg.mask_detector_timeout_ms, null);
    assert.deepEqual(defaultedCfg.cameras, []);

    const initialStatus = assembleStatusPayload({
      now: 20_000,
      cameraSummaries: [
        {
          name: 'asleep_cam',
          status: 'asleep',
          disrupted: false,
          offline: false,
          telemetry: {low_battery: false},
          backfill: {pending: false, playing: false},
          viewers: {connected: 0},
        },
      ],
    });
    assert.deepEqual(initialStatus.services, {
      eufy_adapter: null,
      eufy_connected: null,
      initial_telemetry_loaded: null,
      frigate_connected: false,
      go2rtc_connected: false,
      ha_webhook_configured: false,
    });
    assert.equal(initialStatus.summary.total_cameras, 1);
    assert.equal(initialStatus.summary.sleeping_cameras, 1);

    const updatedStatus = assembleStatusPayload({
      now: 20_000,
      cameraSummaries: [
        {
          name: 'live_cam_1',
          status: 'live',
          disrupted: false,
          offline: false,
          telemetry: null,
          backfill: null,
          viewers: {connected: 4},
        },
        {
          name: 'live_cam_2',
          status: 'live',
          disrupted: false,
          offline: false,
          telemetry: null,
          backfill: null,
          viewers: {connected: 1},
        },
      ],
    });
    assert.equal(updatedStatus.summary.total_cameras, 2);
    assert.equal(updatedStatus.summary.streaming_cameras, 2);
    assert.equal(updatedStatus.summary.sleeping_cameras, 0);
    assert.equal(updatedStatus.summary.connected_viewers, 5);
  });

  it('assembles config and status payloads without slice freezes or redundant empty rollups', (t) => {
    // Verify: assembleConfigPayload and assembleStatusPayload freeze only the final root payload when
    // station/camera arrays are empty, reusing shared frozen empty arrays and empty summary sentinels.
    const syntheticCfg = new BridgeConfigBuilder(
      {
        width: 1280,
        height: 720,
        cameras: [{serial: 'SN0000000620', mode: 'auto'}],
      },
      {BRIDGE_EUFY_ADAPTER: 'eufy-ws'}
    ).build();

    const freezeSpy = t.mock.method(Object, 'freeze');
    const cfgPayload = assembleConfigPayload(syntheticCfg, {
      version: '1.0.0',
      commit: 'abc1234',
      logLevel: 'info',
      hasEufyCameras: true,
      hasCustomEufyCamera: false,
      hasLiveCardTarget: true,
      cameraSummaries: [],
    });
    assert.equal(freezeSpy.mock.callCount(), 1, 'assembleConfigPayload freezes only the final root payload');
    assert.equal(Object.isFrozen(cfgPayload), true);
    assert.equal(Object.isFrozen(cfgPayload.cameras), true);
    assert.equal(Object.isFrozen(cfgPayload.mask_tracking), true);
    assert.equal(Object.isFrozen(cfgPayload.ptz), true);
    assert.equal(Object.keys(cfgPayload).length, 36);

    freezeSpy.mock.resetCalls();
    const emptyStatusA = assembleStatusPayload({
      now: 50_000,
      hasEufyCameras: true,
      stationsSummary: [],
      cameraSummaries: [],
    });
    assert.equal(freezeSpy.mock.callCount(), 1, 'Empty assembleStatusPayload freezes only the final root payload');
    const emptyStatusB = assembleStatusPayload({now: 60_000});
    assert.equal(Object.isFrozen(emptyStatusA), true);
    assert.equal(emptyStatusA.services, emptyStatusB.services);
    assert.equal(emptyStatusA.summary, emptyStatusB.summary);
    assert.equal(emptyStatusA.cameras, emptyStatusB.cameras);
    assert.equal(emptyStatusA.stations, emptyStatusB.stations);
  });

  it('redacts experimental Layer 2 HTTP detector fields and detects non-default root fallback_detector', () => {
    // Verify: non-default root fallback_detector bypasses the default summary sentinel, plain HTTP detector URLs
    // expose default timeout with token_configured=false, token_configured is false whenever mask_detector_url is
    // empty/unset even if a token is set, and credentials never leak.
    const fallbackOnlyCfg = new BridgeConfigBuilder(
      {
        mask_tracking: {fallback_detector: 'scene_shift'},
        cameras: [{serial: 'SN0000000630', mode: 'auto'}],
      },
      {
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        BRIDGE_MASK_DETECTOR_URL: 'http://mask-detector:8090/detect',
      }
    ).build();
    const fallbackOnlyPayload = assembleConfigPayload(fallbackOnlyCfg);
    assert.equal(fallbackOnlyPayload.mask_tracking.fallback_detector, 'scene_shift');
    assert.equal(fallbackOnlyPayload.mask_detector_url, 'http://mask-detector:8090/detect');
    assert.equal(fallbackOnlyPayload.mask_detector_model, null);
    assert.equal(fallbackOnlyPayload.mask_detector_token_configured, false);
    assert.equal(fallbackOnlyPayload.mask_detector_timeout_ms, 5000);
    assert.equal('mask_detector_token' in fallbackOnlyPayload, false);

    const orphanTokenCfg = new BridgeConfigBuilder(
      {
        cameras: [{serial: 'SN0000000631', mode: 'auto'}],
      },
      {
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        BRIDGE_MASK_DETECTOR_MODEL: 'orphan-model',
        BRIDGE_MASK_DETECTOR_TOKEN: 'orphan-layer2-secret',
        BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '7500',
      }
    ).build();
    const orphanTokenPayload = assembleConfigPayload(orphanTokenCfg);
    assert.equal(orphanTokenPayload.mask_tracking.fallback_detector, 'none');
    assert.equal(orphanTokenPayload.mask_detector_url, null);
    assert.equal(orphanTokenPayload.mask_detector_model, null);
    assert.equal(orphanTokenPayload.mask_detector_token_configured, false);
    assert.equal(orphanTokenPayload.mask_detector_timeout_ms, null);
    assert.equal('mask_detector_token' in orphanTokenPayload, false);
    assert.equal(JSON.stringify(orphanTokenPayload).includes('orphan-layer2-secret'), false);

    const emptyUrlWithTokenPayload = assembleConfigPayload({
      ...orphanTokenCfg,
      mask_detector_url: '   ',
      mask_detector_token: 'empty-url-secret',
    });
    assert.equal(emptyUrlWithTokenPayload.mask_detector_url, null);
    assert.equal(emptyUrlWithTokenPayload.mask_detector_token_configured, false);
    assert.equal(JSON.stringify(emptyUrlWithTokenPayload).includes('empty-url-secret'), false);

    const configuredUrlAndTokenCfg = new BridgeConfigBuilder(
      {
        cameras: [{serial: 'SN0000000632', mode: 'auto'}],
      },
      {
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        BRIDGE_MASK_DETECTOR_URL: 'http://mask-detector:8090/detect',
        BRIDGE_MASK_DETECTOR_TOKEN: 'configured-layer2-secret',
      }
    ).build();
    const configuredUrlAndTokenPayload = assembleConfigPayload(configuredUrlAndTokenCfg);
    assert.equal(configuredUrlAndTokenPayload.mask_detector_url, 'http://mask-detector:8090/detect');
    assert.equal(configuredUrlAndTokenPayload.mask_detector_token_configured, true);
    assert.equal(JSON.stringify(configuredUrlAndTokenPayload).includes('configured-layer2-secret'), false);
  });

  it('exposes polygon on hints and polygon/cover_polygon/frigate_polygon on active masks in /api/masks', async () => {
    // Verify: GET /api/masks includes polygon on polygon-configured hints (omitting on rect-only hints)
    // and exposes polygon, cover_polygon, and frigate_polygon on active mask summaries.
    const {Camera} = require('../../../src/domain/camera');
    const {buildMasksPayload} = require('../../../src/api/payloads');
    const poly = [
      [0.1, 0.1],
      [0.4, 0.15],
      [0.35, 0.45],
      [0.1, 0.4],
    ];
    const {createPrivacyMaskTracker} = require('../../../src/detection');
    const polyCfg = {
      name: 'poly_api_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.44:554/live0',
      privacy_masks: [
        {id: 'angled_zone', target: 'region', detector: 'static', polygon: poly, cover: 'black', frigate_mask: 'both'},
        {id: 'rect_zone', target: 'region', detector: 'static', approx_box: [0.6, 0.6, 0.2, 0.2], cover: 'frost'},
      ],
    };
    const cam = new Camera(polyCfg, {frame: null, lastSeen: '', privacyMasks: createPrivacyMaskTracker(polyCfg)});
    const payload = buildMasksPayload([cam], {now: 1000});
    assert.equal(payload.cameras.length, 1);
    const camSummary = payload.cameras[0];
    const polyHint = camSummary.hints.find((h) => h.id === 'angled_zone');
    const rectHint = camSummary.hints.find((h) => h.id === 'rect_zone');
    assert.deepEqual(polyHint?.polygon, poly);
    assert.equal('polygon' in (rectHint || {}), false);

    const activePoly = camSummary.masks.find((m) => m.id === 'angled_zone');
    const activeRect = camSummary.masks.find((m) => m.id === 'rect_zone');
    assert.deepEqual(activePoly?.polygon, poly);
    assert.deepEqual(activePoly?.cover_polygon, poly);
    assert.deepEqual(activePoly?.frigate_polygon, poly);
    assert.equal(activeRect?.polygon.length, 4);
    assert.equal(activeRect?.cover_polygon.length, 4);
    assert.equal(activeRect?.frigate_polygon.length, 4);

    // Verify debug_ttl_remaining_secs and default disconnected frigate_sync status summary
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);
    tracker.setDebugOverlayOverride('outline', 120000, 1000);
    const withDebug = buildMasksPayload([cam], {now: 31000}).cameras[0];
    assert.equal(withDebug.debug_overlay, 'outline');
    assert.equal(withDebug.debug_ttl_remaining_secs, 90);
    assert.deepEqual(withDebug.frigate_sync, {
      connected: false,
      configured_count: 1,
      motion_count: 0,
      objects_count: 0,
      synced: false,
      last_push_at: null,
    });
    assert.deepEqual(withDebug.candidates, []);

    // Verify sub-threshold candidates surface in GET /api/masks when tracker has unmatched candidates
    /** @type {import('../../../src/detection/locators/contract').MaskLocatorBackend} */
    const candOnnxLocator = {
      name: 'onnx',
      async locate() {
        return Object.freeze({
          detector: 'onnx',
          ok: true,
          durationMs: 2,
          detections: Object.freeze([]),
          candidates: Object.freeze([
            Object.freeze({
              target: 'tv',
              box: /** @type {const} */ ([0.3, 0.2, 0.2, 0.2]),
              score: 0.27,
              detector: 'onnx',
            }),
          ]),
        });
      },
    };
    const candCfg = {
      name: 'cand_api_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.45:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', min_confidence: 0.4}],
    };
    const candCam = new Camera(candCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: createPrivacyMaskTracker(candCfg, {
        locators: {get: (name) => (name === 'onnx' ? candOnnxLocator : undefined)},
      }),
    });
    const candTracker = candCam.getPrivacyMasks();
    assert.ok(candTracker);
    const frame = Buffer.alloc(1280 * 720 * 1.5, 0x40);
    await candTracker.runProbe(frame, 2000);
    const candSummary = buildMasksPayload([candCam], {now: 2000}).cameras[0];
    assert.equal(candSummary.masks.length, 0);
    assert.equal(candSummary.candidates.length, 1);
    assert.equal(candSummary.candidates[0].id, 'living_tv');
    assert.equal(candSummary.candidates[0].score, 0.27);
    assert.equal(candSummary.candidates[0].min_confidence, 0.4);

    // Verify numeric 0 probe_interval_secs is preserved in /api/config root and camera summaries
    const eventOnlyBuilt = new BridgeConfigBuilder(
      {
        mask_tracking: {probe_interval_secs: 0},
        cameras: [
          {
            name: 'event_only_api_cam',
            mode: 'rtsp',
            rtsp_url: 'rtsp://192.0.2.46:554/live0',
            privacy_masks: [{id: 'living_tv', target: 'tv'}],
          },
        ],
      },
      {}
    ).build();
    const eventOnlyCam = new Camera(eventOnlyBuilt.cameras[0], {
      frame: null,
      lastSeen: '',
      privacyMasks: createPrivacyMaskTracker(eventOnlyBuilt.cameras[0]),
    });
    const eventOnlyConfig = buildConfigPayload([eventOnlyCam], {bridgeConfig: eventOnlyBuilt});
    const eventOnlyCamTracking = /** @type {Readonly<Record<string, unknown>>|null} */ (
      eventOnlyConfig.cameras[0].mask_tracking
    );
    assert.strictEqual(eventOnlyConfig.mask_tracking.probe_interval_secs, 0);
    assert.strictEqual(eventOnlyCamTracking?.probe_interval_secs, 0);
  });

  it('exposes per-camera encoder diagnostics and metrics through buildStatusPayload', () => {
    // Verify: buildStatusPayload surfaces encoder hwaccel/go2rtc diagnostic fields and floored metrics for both
    // Eufy and direct-RTSP cameras with null/zero defaults before first go2rtc poll.
    const {Camera} = require('../../../src/domain/camera');
    const eufyCam = new Camera({
      serial: 'SN0000000640',
      name: 'status_diag_eufy',
      station_serial: 'T8030P0000000640',
      mode: 'rtsp',
    });
    const directCam = new Camera({
      name: 'status_diag_direct',
      rtsp_url: 'rtsp://192.0.2.47:554/live0',
    });

    const initialPayload = buildStatusPayload([eufyCam, directCam], {now: 100_000, startMs: 90_000});
    assert.equal(initialPayload.cameras.length, 2);
    for (const camStatus of initialPayload.cameras) {
      assert.equal(camStatus.encoder.vaapi_cqp_fallback, false);
      assert.equal(camStatus.encoder.hwaccel_fallback_reason, null);
      assert.equal(camStatus.encoder.go2rtc_producer_active, null);
      assert.equal(camStatus.encoder.go2rtc_stalled_secs, 0);
      assert.deepEqual(camStatus.metrics, {
        wakes_live: 0,
        wakes_backfill: 0,
        live_secs: 0,
        backfill_secs: 0,
        encoder_restarts: 0,
        rewakes: 0,
      });
    }

    const frames = eufyCam.getFrames();
    frames.attachEncoder({pid: 2001, stdin: {writable: true, writableNeedDrain: false, write: () => true}}, 100_000);
    frames.recordGo2rtcProducerSample({producerCount: 1, totalRecvBytes: 1024}, 116_000);
    frames.enableVaapiCqpFallback('vaapi_rc_rejected');
    frames.recordEncoderRestart();
    eufyCam.sessionLifecycle.transitionTo('handshaking_backfill', 120_000, 'clip');
    eufyCam.sessionLifecycle.transitionTo('playing_backfill', 121_000, 'frame 0');

    const updatedPayload = buildStatusPayload([eufyCam, directCam], {now: 147_900, startMs: 90_000});
    const updatedEufy = updatedPayload.cameras[0];
    assert.equal(updatedEufy.encoder.vaapi_cqp_fallback, true);
    assert.equal(updatedEufy.encoder.hwaccel_fallback_reason, 'vaapi_rc_rejected');
    assert.equal(updatedEufy.encoder.go2rtc_producer_active, true);
    assert.equal(updatedEufy.encoder.go2rtc_stalled_secs, 31.9);
    assert.deepEqual(updatedEufy.metrics, {
      wakes_live: 0,
      wakes_backfill: 1,
      live_secs: 0,
      backfill_secs: 26,
      encoder_restarts: 1,
      rewakes: 0,
    });
  });

  it(
    'reads upstream health and Frigate mask sync state from injected statusSources ' + 'in /api/status and /api/masks',
    () => {
      // Verify: DISCONNECTED_STATUS_SOURCES provides disconnected defaults when statusSources is omitted, injected
      // statusSources callbacks surface distinctly in buildStatusPayload and buildMasksPayload, and explicit boolean
      // opts on buildStatusPayload still override statusSources.
      const {Camera} = require('../../../src/domain/camera');
      const {createPrivacyMaskTracker} = require('../../../src/detection');
      const payloadsModule = /** @type {typeof import('../../../src/api/payloads')} */ (
        require('../../../src/api/payloads')
      );
      const {DISCONNECTED_STATUS_SOURCES, buildMasksPayload} = payloadsModule;

      assert.equal(Object.isFrozen(DISCONNECTED_STATUS_SOURCES), true);
      assert.equal(DISCONNECTED_STATUS_SOURCES.isEufyReady(), false);
      assert.equal(DISCONNECTED_STATUS_SOURCES.isEufyTelemetryLoaded(), false);
      assert.equal(DISCONNECTED_STATUS_SOURCES.isFrigateConnected(), false);
      assert.equal(DISCONNECTED_STATUS_SOURCES.isGo2rtcConnected(), false);
      const defaultMaskSync = DISCONNECTED_STATUS_SOURCES.getCameraPrivacyMaskSyncSummary('any_cam');
      assert.equal(Object.isFrozen(defaultMaskSync), true);
      assert.deepEqual(defaultMaskSync, {
        connected: false,
        motionCount: 0,
        objectsCount: 0,
        lastPushAt: null,
      });

      const maskCfg = {
        name: 'mask_port_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.61:554/live0',
        privacy_masks: [
          {
            id: 'desk_monitor',
            target: 'region',
            detector: 'static',
            approx_box: [0.2, 0.2, 0.3, 0.3],
            cover: 'black',
            frigate_mask: 'both',
          },
        ],
      };
      const maskedCam = new Camera(maskCfg, {
        frame: null,
        lastSeen: '',
        privacyMasks: createPrivacyMaskTracker(maskCfg),
      });

      const defaultStatus = buildStatusPayload([], {now: 40_000, startMs: 10_000});
      assert.deepEqual(defaultStatus.services, {
        eufy_adapter: 'eufy-ws',
        eufy_connected: false,
        initial_telemetry_loaded: false,
        frigate_connected: false,
        go2rtc_connected: false,
        ha_webhook_configured: false,
      });
      const defaultMasks = buildMasksPayload([maskedCam], {now: 40_000});
      assert.deepEqual(defaultMasks.cameras[0].frigate_sync, {
        connected: false,
        configured_count: 1,
        motion_count: 0,
        objects_count: 0,
        synced: false,
        last_push_at: null,
      });

      /** @type {string[]} */
      const queriedCams = [];
      const statusSourcesA = Object.freeze({
        isEufyReady: () => true,
        isEufyTelemetryLoaded: () => false,
        isFrigateConnected: () => true,
        isGo2rtcConnected: () => false,
        getCameraPrivacyMaskSyncSummary: (/** @type {string} */ camName) => {
          queriedCams.push(camName);
          return Object.freeze({
            connected: true,
            motionCount: 2,
            objectsCount: 3,
            lastPushAt: 1_700_000_040_000,
          });
        },
      });

      const statusA = buildStatusPayload([], {
        now: 40_000,
        startMs: 10_000,
        haWebhookConfigured: false,
        statusSources: statusSourcesA,
      });
      assert.deepEqual(statusA.services, {
        eufy_adapter: 'eufy-ws',
        eufy_connected: true,
        initial_telemetry_loaded: false,
        frigate_connected: true,
        go2rtc_connected: false,
        ha_webhook_configured: false,
      });

      const masksA = buildMasksPayload([maskedCam], {now: 40_000, statusSources: statusSourcesA});
      assert.deepEqual(queriedCams, ['mask_port_cam']);
      assert.deepEqual(masksA.cameras[0].frigate_sync, {
        connected: true,
        configured_count: 1,
        motion_count: 2,
        objects_count: 3,
        synced: true,
        last_push_at: 1_700_000_040_000,
      });

      const statusSourcesB = Object.freeze({
        isEufyReady: () => false,
        isEufyTelemetryLoaded: () => true,
        isFrigateConnected: () => false,
        isGo2rtcConnected: () => true,
        getCameraPrivacyMaskSyncSummary: () =>
          Object.freeze({
            connected: false,
            motionCount: 1,
            objectsCount: 0,
            lastPushAt: null,
          }),
      });

      const statusB = buildStatusPayload([], {
        now: 50_000,
        startMs: 10_000,
        haWebhookConfigured: true,
        statusSources: statusSourcesB,
      });
      assert.deepEqual(statusB.services, {
        eufy_adapter: 'eufy-ws',
        eufy_connected: false,
        initial_telemetry_loaded: true,
        frigate_connected: false,
        go2rtc_connected: true,
        ha_webhook_configured: true,
      });

      const masksB = buildMasksPayload([maskedCam], {now: 50_000, statusSources: statusSourcesB});
      assert.deepEqual(masksB.cameras[0].frigate_sync, {
        connected: false,
        configured_count: 1,
        motion_count: 1,
        objects_count: 0,
        synced: false,
        last_push_at: null,
      });

      const overriddenStatus = buildStatusPayload([], {
        now: 50_000,
        startMs: 10_000,
        statusSources: statusSourcesA,
        wsConnected: false,
        initialTelemetryLoaded: true,
        frigateConnected: false,
        go2rtcConnected: true,
      });
      assert.equal(overriddenStatus.services.eufy_connected, false);
      assert.equal(overriddenStatus.services.initial_telemetry_loaded, true);
      assert.equal(overriddenStatus.services.frigate_connected, false);
      assert.equal(overriddenStatus.services.go2rtc_connected, true);
    }
  );
});
