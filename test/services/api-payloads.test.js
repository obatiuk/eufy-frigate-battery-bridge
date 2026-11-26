/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure unit tests for ConfigPayloadBuilder and StatusPayloadBuilder (src/services/api-payloads.js)
 * verifying synthetic BridgeConfigBuilder inputs, capability nulling, key order, and atomic summary rollups.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');

const {BridgeConfigBuilder} = require('../../src/config');
const {
  ConfigPayloadBuilder,
  StatusPayloadBuilder,
  buildConfigPayload,
  buildStatusPayload,
} = require('../../src/services/api-payloads');

describe('ConfigPayloadBuilder & StatusPayloadBuilder (src/services/api-payloads.js)', () => {
  it('builds /api/config purely from synthetic BridgeConfigBuilder instances with exact 27-key order', () => {
    // Verify: ConfigPayloadBuilder reads injected bridgeConfig without global singletons, preserves exact key order,
    // demotes top-level power_mode="custom" when no custom Eufy camera exists, and nulls all 14 Eufy keys on direct.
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
      'low_battery_threshold',
      'critical_battery_threshold',
      'power_mode',
      'streaming_quality',
      'track_stuck_spotlight',
      'forward_face_names',
      'auto_frigate_mask',
      'card_show_on_live',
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
        auto_frigate_mask: false,
        card_show_on_live: false,
        cameras: [{serial: 'SN0000000601', mode: 'rtsp'}],
      },
      {
        BRIDGE_HWACCEL: 'nvenc',
        HA_WEBHOOK_URL: 'http://192.0.2.10:8123/api/webhook/hook',
      }
    ).build();

    const eufyPayload = new ConfigPayloadBuilder(syntheticCfg)
      .withBuildInfo({version: '9.9.9', commit: 'deadbeef', logLevel: 'debug'})
      .withVideoAndAudio()
      .withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false})
      .withOverlayAndWebhook({hasLiveCardTarget: true})
      .withCameras([Object.freeze({name: 'cam1'})])
      .build();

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
    assert.equal(eufyPayload.auto_frigate_mask, false);
    assert.equal(eufyPayload.card_show_on_live, false);
    assert.equal(eufyPayload.ha_webhook_configured, true);

    const customKeptPayload = new ConfigPayloadBuilder(syntheticCfg)
      .withBuildInfo({version: '9.9.9', commit: 'deadbeef', logLevel: 'info'})
      .withVideoAndAudio()
      .withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: true})
      .withOverlayAndWebhook({hasLiveCardTarget: false})
      .withCameras([])
      .build();
    assert.equal(customKeptPayload.power_mode, 'custom');
    assert.equal(customKeptPayload.card_show_on_live, null);

    const directOnlyPayload = new ConfigPayloadBuilder(syntheticCfg)
      .withBuildInfo({version: '9.9.9', commit: 'deadbeef', logLevel: 'info'})
      .withVideoAndAudio()
      .withEufyRuntime({hasEufyCameras: false, hasCustomEufyCamera: false})
      .withOverlayAndWebhook({hasLiveCardTarget: false})
      .withCameras([])
      .build();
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

  it('builds /api/status purely via StatusPayloadBuilder and keeps summary counts locked to cameras', () => {
    // Verify: StatusPayloadBuilder computes summary counters directly from withCameras(), clamps negative uptime,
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
    const built = new StatusPayloadBuilder(50_000)
      .withRuntimeMeta({version: '2.0.0', commit: 'cafebabe', startMs: 20_000, shuttingDown: false})
      .withServices({
        hasEufyCameras: true,
        wsConnected: false,
        initialTelemetryLoaded: false,
        frigateConnected: true,
        go2rtcConnected: false,
        haWebhookConfigured: true,
      })
      .withStations(true, [stationItem])
      .withCameras(sampleCameras)
      .build();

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

    const directShutdown = new StatusPayloadBuilder(10_000)
      .withRuntimeMeta({version: '2.0.0', commit: 'cafebabe', startMs: 25_000, shuttingDown: true})
      .withServices({
        hasEufyCameras: false,
        wsConnected: true,
        initialTelemetryLoaded: true,
        frigateConnected: true,
        go2rtcConnected: true,
        haWebhookConfigured: false,
      })
      .withStations(false, [stationItem])
      .withCameras([])
      .build();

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

  it('keeps canonical key order and default sub-objects across out-of-order or partial builder calls', () => {
    // Verify ConfigPayloadBuilder and StatusPayloadBuilder emit complete schemas in canonical key order regardless
    // of stage call order, fill omitted stages without singletons, and recompute summary on camera updates.
    const syntheticCfg = new BridgeConfigBuilder(
      {
        width: 1280,
        height: 720,
        cameras: [{serial: 'SN0000000610', mode: 'auto'}],
      },
      {}
    ).build();

    const canonicalCfg = new ConfigPayloadBuilder(syntheticCfg)
      .withBuildInfo({version: '3.0.0', commit: 'f00dbabe', logLevel: 'info'})
      .withVideoAndAudio()
      .withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false})
      .withOverlayAndWebhook({hasLiveCardTarget: true})
      .withCameras([Object.freeze({name: 'cam_a'})])
      .build();

    const reversedCfg = new ConfigPayloadBuilder(syntheticCfg)
      .withCameras([Object.freeze({name: 'cam_a'})])
      .withOverlayAndWebhook({hasLiveCardTarget: true})
      .withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false})
      .withVideoAndAudio()
      .withBuildInfo({version: '3.0.0', commit: 'f00dbabe', logLevel: 'info'})
      .build();

    assert.deepEqual(Object.keys(reversedCfg), Object.keys(canonicalCfg));
    assert.deepEqual(reversedCfg, canonicalCfg);

    const defaultedCfg = new ConfigPayloadBuilder(syntheticCfg).build();
    assert.deepEqual(Object.keys(defaultedCfg), Object.keys(canonicalCfg));
    assert.equal(defaultedCfg.version, null);
    assert.equal(defaultedCfg.commit, null);
    assert.equal(defaultedCfg.log_level, null);
    assert.equal(defaultedCfg.width, 1280);
    assert.deepEqual(defaultedCfg.cameras, []);

    const statusBuilder = new StatusPayloadBuilder(20_000).withCameras([
      {
        name: 'asleep_cam',
        status: 'asleep',
        disrupted: false,
        offline: false,
        telemetry: {low_battery: false},
        backfill: {pending: false, playing: false},
        viewers: {connected: 0},
      },
    ]);
    const initialStatus = statusBuilder.build();
    assert.deepEqual(initialStatus.services, {
      ws_connected: null,
      initial_telemetry_loaded: null,
      frigate_connected: false,
      go2rtc_connected: false,
      ha_webhook_configured: false,
    });
    assert.equal(initialStatus.summary.total_cameras, 1);
    assert.equal(initialStatus.summary.sleeping_cameras, 1);

    const updatedStatus = statusBuilder
      .withCameras([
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
      ])
      .build();
    assert.equal(updatedStatus.summary.total_cameras, 2);
    assert.equal(updatedStatus.summary.streaming_cameras, 2);
    assert.equal(updatedStatus.summary.sleeping_cameras, 0);
    assert.equal(updatedStatus.summary.connected_viewers, 5);
  });

  it('stages ConfigPayloadBuilder and StatusPayloadBuilder without slice freezes or redundant empty rollups', (t) => {
    // Verify R-11 Slice 1: ConfigPayloadBuilder stages store fields without intermediate Object.freeze() slices,
    // empty station/camera lists reuse shared frozen arrays, and new StatusPayloadBuilder() reuses an empty summary.
    const syntheticCfg = new BridgeConfigBuilder(
      {
        width: 1280,
        height: 720,
        cameras: [{serial: 'SN0000000620', mode: 'auto'}],
      },
      {}
    ).build();

    const freezeSpy = t.mock.method(Object, 'freeze');
    const cfgBuilder = new ConfigPayloadBuilder(syntheticCfg)
      .withBuildInfo({version: '1.0.0', commit: 'abc1234', logLevel: 'info'})
      .withVideoAndAudio()
      .withEufyRuntime({hasEufyCameras: true, hasCustomEufyCamera: false})
      .withOverlayAndWebhook({hasLiveCardTarget: true})
      .withCameras([]);
    assert.equal(freezeSpy.mock.callCount(), 0, 'ConfigPayloadBuilder stages must not freeze intermediate slices');
    const cfgPayload = cfgBuilder.build();
    assert.equal(freezeSpy.mock.callCount(), 1, 'ConfigPayloadBuilder.build() freezes only the final root payload');
    assert.equal(Object.isFrozen(cfgPayload), true);
    assert.equal(Object.isFrozen(cfgPayload.cameras), true);
    assert.equal(Object.keys(cfgPayload).length, 27);

    freezeSpy.mock.resetCalls();
    const statusBuilder = new StatusPayloadBuilder(50_000);
    assert.equal(freezeSpy.mock.callCount(), 0, 'StatusPayloadBuilder constructor must reuse pre-frozen empty summary');
    statusBuilder.withStations(true, []).withCameras([]);
    assert.equal(freezeSpy.mock.callCount(), 0, 'Empty stations and cameras must reuse shared frozen sentinels');
    const emptyStatusA = statusBuilder.build();
    const emptyStatusB = new StatusPayloadBuilder(60_000).build();
    assert.equal(Object.isFrozen(emptyStatusA), true);
    assert.equal(emptyStatusA.summary, emptyStatusB.summary);
    assert.equal(emptyStatusA.cameras, emptyStatusB.cameras);
    assert.equal(emptyStatusA.stations, emptyStatusB.stations);
  });
});
