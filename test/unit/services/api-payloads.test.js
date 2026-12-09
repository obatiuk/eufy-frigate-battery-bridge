/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure unit tests for assembleConfigPayload, assembleStatusPayload, buildConfigPayload, and
 * buildStatusPayload (src/services/api-payloads.js) verifying synthetic BridgeConfigBuilder inputs,
 * capability nulling, key order, and atomic summary rollups.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const {BridgeConfigBuilder} = require('../../../src/config');
const {
  assembleConfigPayload,
  assembleStatusPayload,
  buildConfigPayload,
  buildStatusPayload,
} = require('../../../src/services/api-payloads');

describe('API payload helpers (src/services/api-payloads.js)', () => {
  it('builds /api/config purely from synthetic BridgeConfigBuilder instances with exact 30-key order', () => {
    // Verify: assembleConfigPayload reads injected bridgeConfig without global singletons, preserves exact key order,
    // exposes root mask_tracking and mask_model_path without leaking secrets, demotes top-level power_mode="custom"
    // when no custom Eufy camera exists, and nulls all 14 Eufy keys on direct-RTSP-only bridges.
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
        BRIDGE_HWACCEL: 'nvenc',
        BRIDGE_HTTP_TOKEN: 'super-secret-token',
        BRIDGE_MASK_MODEL_PATH: '/config/models/custom-coco.onnx',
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
    assert.equal(JSON.stringify(eufyPayload).includes('super-secret-token'), false);
    assert.equal(eufyPayload.ha_webhook_configured, true);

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
      ws_connected: false,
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
    assert.equal(directShutdown.services.ws_connected, null);
    assert.equal(directShutdown.services.initial_telemetry_loaded, null);
    assert.deepEqual(directShutdown.stations, []);

    const viaStatusFacade = buildStatusPayload([], {
      shuttingDown: false,
      startMs: 1000,
      now: 6000,
      wsConnected: false,
      initialTelemetryLoaded: false,
    });
    assert.equal(viaStatusFacade.services.ws_connected, false);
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
      {}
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
      ws_connected: null,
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
      {}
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
    assert.equal(Object.keys(cfgPayload).length, 30);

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

  it('exposes polygon on hints and polygon/cover_polygon/frigate_polygon on active masks in /api/masks', async () => {
    // Verify: GET /api/masks includes polygon on polygon-configured hints (omitting on rect-only hints)
    // and exposes polygon, cover_polygon, and frigate_polygon on active mask summaries.
    const {Camera} = require('../../../src/domain/camera');
    const {buildMasksPayload} = require('../../../src/services/api-payloads');
    const poly = [
      [0.1, 0.1],
      [0.4, 0.15],
      [0.35, 0.45],
      [0.1, 0.4],
    ];
    const cam = new Camera({
      name: 'poly_api_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.44:554/live0',
      privacy_masks: [
        {id: 'angled_zone', target: 'region', detector: 'static', polygon: poly, cover: 'black', frigate_mask: 'both'},
        {id: 'rect_zone', target: 'region', detector: 'static', approx_box: [0.6, 0.6, 0.2, 0.2], cover: 'frost'},
      ],
    });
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

    // Verify debug_ttl_remaining_secs and frigate_sync status summary
    const {resetFrigateMaskSyncState} = require('../../../src/services/frigate-masks');
    resetFrigateMaskSyncState();
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);
    tracker.setDebugOverlayOverride('outline', 120000, 1000);
    const withDebug = buildMasksPayload([cam], {now: 31000}).cameras[0];
    assert.equal(withDebug.debug_overlay, 'outline');
    assert.equal(withDebug.debug_ttl_remaining_secs, 90);
    assert.deepEqual(withDebug.frigate_sync, {
      connected: true,
      configured_count: 1,
      motion_count: 0,
      objects_count: 0,
      synced: false,
      last_push_at: null,
    });
    assert.deepEqual(withDebug.candidates, []);

    // Verify sub-threshold candidates surface in GET /api/masks when tracker has unmatched candidates
    /** @type {import('../../../src/domain/privacy-mask').MaskLocatorBackend} */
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
    const candCam = new Camera(
      {
        name: 'cand_api_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.45:554/live0',
        privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', min_confidence: 0.4}],
      },
      {
        frame: null,
        lastSeen: '',
        maskLocators: {get: (name) => (name === 'onnx' ? candOnnxLocator : undefined)},
      }
    );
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
  });
});
