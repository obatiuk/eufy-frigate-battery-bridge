// Verify: camera /api/config, privacy mask, startup banner, and backfill query summary projections in
// src/domain/camera/camera-config-summary.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-config-summary.js pure config, privacy-mask, and startup projections.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {resolveCameraConfig} = require('../../../../src/infra/config');
const {StatusCard} = require('../../../../src/domain/status-card');
const {Telemetry} = require('../../../../src/domain/telemetry');
const {IdleRadioGuard} = require('../../../../src/domain/camera/idle-radio-guard');
const {
  shouldProbeStartupSnapshot,
  buildCameraConfigSummary,
  createCameraConfigSummaryMemo,
  formatStartupSummary,
  formatBackfillQueryAttemptLog,
} = require('../../../../src/domain/camera/camera-config-summary');

describe('camera-config-summary pure projections', () => {
  it('evaluates startup snapshot probe eligibility from sleep_screen and cached frame presence', () => {
    // Verify: startup probe runs only when sleep_screen is snapshot and either forced ('always') or missing cache.
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, null), true);
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, Buffer.alloc(4)), false);
    assert.equal(shouldProbeStartupSnapshot('snapshot', 'always', Buffer.alloc(4)), true);
    assert.equal(shouldProbeStartupSnapshot('slate', 'always', null), false);
  });

  it('governs 39-key /api/config camera summaries via buildCameraConfigSummary with identical key order', () => {
    // Verify: buildCameraConfigSummary preserves exact 39-key schema order across Eufy live, backfill-only, and
    // direct-RTSP cameras while nulling inapplicable capability slices.
    const expectedKeys = [
      'name',
      'serial',
      'title',
      'station_serial',
      'mode',
      'priority',
      'use_rtsp',
      'rtsp_capable',
      'rtsp_url',
      'backfill_only',
      'backfill_enabled',
      'hold_secs',
      'stream_max_secs',
      'frigate_event_secs',
      'end_early',
      'idle_timeout_secs',
      'view_linger_secs',
      'view_max_secs',
      'low_battery_threshold',
      'critical_battery_threshold',
      'low_battery_hold_secs',
      'low_battery_wake_on_view',
      'power_mode',
      'recording_clip_length',
      'recording_end_early',
      'recording_retrigger_interval',
      'streaming_quality',
      'track_stuck_spotlight',
      'card_theme',
      'card_position',
      'sleep_screen',
      'startup_snapshot',
      'card_show_on_live',
      'card_frigate_mask',
      'preserve_aspect_ratio',
      'offline_grace_secs',
      'telemetry',
      'mask_tracking',
      'privacy_masks',
      'ptz',
    ];

    const makeSummaryCtx = (/** @type {Record<string, unknown>} */ raw) => {
      const cfg = resolveCameraConfig(raw);
      const card = new StatusCard(cfg);
      const telemetry = new Telemetry(cfg, '10:15', cfg.timers);
      const radioGuard = new IdleRadioGuard({trackStuckSpotlight: cfg.trackStuckSpotlight});
      return {
        name: cfg.name,
        serial: cfg.serial,
        explicitSerial: cfg.explicitSerial,
        displayTitle: cfg.title || cfg.name,
        stationSerial: cfg.station_serial,
        capabilities: cfg.getCapabilities(),
        directRtsp: Boolean(cfg.rtsp_url),
        mode: cfg.mode,
        priority: cfg.priority,
        useRtsp: Boolean(cfg.timers.useRtsp),
        rtspCapable: cfg.getCapabilities().supportsRtspPull,
        maskedRtspUrl: cfg.rtsp_url ? 'rtsp://***@127.0.0.1:8554/stream' : '',
        alwaysBackfill: Boolean(cfg.timers.alwaysBackfill),
        backfillDownloads: Boolean(cfg.timers.backfillDownloads),
        baseHoldMs: cfg.timers.holdMs,
        configuredEventSecs: cfg.timers.eventSecs,
        endEarly: Boolean(cfg.timers.letEufyDecideEnd),
        timers: cfg.timers,
        startupSnapshot: cfg.startupSnapshot,
        preserveAspect: cfg.preserveAspect,
        card,
        telemetry,
        radioGuard,
        ptzConfig: cfg.getPtzConfig(),
      };
    };

    const eufyCtx = makeSummaryCtx({
      serial: 'SN0000000501',
      name: 'patio_cam',
      station_serial: 'SN0000000500',
      mode: 'rtsp',
      idle_timeout_secs: 15,
      power_mode: 'battery',
      track_stuck_spotlight: true,
    });
    const eufyBuilt = buildCameraConfigSummary(eufyCtx);
    assert.equal(Object.isFrozen(eufyBuilt), true);
    assert.deepEqual(Object.keys(eufyBuilt), expectedKeys);
    assert.equal(eufyBuilt.power_mode, 'battery');
    assert.equal(eufyBuilt.idle_timeout_secs, 15);
    assert.equal(eufyBuilt.track_stuck_spotlight, true);
    assert.deepEqual(eufyBuilt.ptz, {
      enabled: 'auto',
      step_ms: 700,
      max_steps: 15,
      presets: 4,
      home_preset: null,
      expose_calibrate: false,
    });

    const bfCtx = makeSummaryCtx({
      serial: 'T8214T0000000502',
      name: 'doorbell_bf',
      mode: 'backfill',
      idle_timeout_secs: 15,
    });
    const bfBuilt = buildCameraConfigSummary(bfCtx);
    assert.deepEqual(Object.keys(bfBuilt), expectedKeys);
    assert.equal(bfBuilt.backfill_only, true);
    assert.equal(bfBuilt.idle_timeout_secs, null);

    const directCtx = makeSummaryCtx({name: 'crib_direct', rtsp_url: 'rtsp://u:p@127.0.0.1:8554/crib'});
    const directBuilt = buildCameraConfigSummary(directCtx);
    assert.deepEqual(Object.keys(directBuilt), expectedKeys);
    assert.equal(directBuilt.serial, null);
    assert.equal(directBuilt.station_serial, null);
    assert.equal(directBuilt.priority, null);
    assert.equal(directBuilt.hold_secs, null);
    assert.equal(directBuilt.power_mode, null);
    assert.equal(directBuilt.startup_snapshot, null);
    assert.equal(directBuilt.telemetry, null);
    assert.equal(directBuilt.mask_tracking, null);
    assert.deepEqual(directBuilt.privacy_masks, []);
    assert.equal(directBuilt.ptz, null);
    assert.equal(Object.isFrozen(directBuilt.privacy_masks), true);
    assert.equal(directBuilt.rtsp_url, 'rtsp://***@127.0.0.1:8554/stream');
  });

  it('exposes resolved snake_case mask_tracking and privacy_masks in Camera.toConfigSummary()', () => {
    // Verify: Camera.toConfigSummary() exposes resolved snake_case mask_tracking and privacy_masks for cameras with
    // configured masks (both active and disabled) and returns mask_tracking: null with frozen [] when unconfigured.
    const {Camera} = require('../../../../src/domain/camera');
    const plainCam = new Camera({serial: 'SN0000000570', name: 'plain_cam'});
    const plainSummary = plainCam.toConfigSummary();
    assert.equal(plainSummary.mask_tracking, null);
    assert.deepEqual(plainSummary.privacy_masks, []);
    assert.equal(Object.isFrozen(plainSummary.privacy_masks), true);

    const maskedDirectCfg = resolveCameraConfig(
      {
        name: 'nursery_masked',
        rtsp_url: 'rtsp://user:pass@127.0.0.1:8554/nursery',
        mask_tracking: {
          settle_secs: 2.5,
          debug_overlay: 'outline',
          debug_color: 'cyan',
        },
        privacy_masks: [
          {
            id: 'living_tv',
            target: 'tv',
            approx_box: [0.55, 0.15, 0.35, 0.35],
            frigate_mask: 'motion',
            padding: 0.05,
            frigate_bottom_pad: 0.04,
          },
          {
            id: 'desk_laptop',
            target: 'laptop',
          },
        ],
      },
      {mask_tracking: {probe_interval_secs: 8}}
    );
    const maskedDirectCam = new Camera(maskedDirectCfg);
    const maskedSummary = maskedDirectCam.toConfigSummary();
    assert.equal(Object.isFrozen(maskedSummary.mask_tracking), true);
    assert.equal(Object.isFrozen(maskedSummary.privacy_masks), true);
    assert.deepEqual(maskedSummary.mask_tracking, {
      enabled: true,
      detector: null,
      fallback_detector: 'none',
      probe_interval_secs: 8,
      settle_secs: 2.5,
      miss_threshold: 3,
      worker_idle_unload_secs: 300,
      debug_overlay: 'outline',
      debug_color: 'cyan',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });
    assert.equal(maskedSummary.mask_tracking.probe_interval_secs, 8);

    const eventOnlyCam = new Camera(
      resolveCameraConfig({
        name: 'event_only_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/event_only_cam',
        mask_tracking: {probe_interval_secs: 0},
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      })
    );
    const eventOnlySummary = eventOnlyCam.toConfigSummary();
    const eventOnlyTracking = /** @type {Readonly<Record<string, unknown>>|null} */ (eventOnlySummary.mask_tracking);
    assert.ok(eventOnlyTracking);
    assert.strictEqual(eventOnlyTracking.probe_interval_secs, 0);
    assert.deepEqual(maskedSummary.privacy_masks, [
      {
        id: 'living_tv',
        target: 'tv',
        detector: 'onnx',
        approx_box: [0.55, 0.15, 0.35, 0.35],
        search_scope: 'full_frame',
        min_confidence: 0.4,
        max_instances: 1,
        cover: 'frost',
        frigate_mask: 'motion',
        padding: 0.05,
        frigate_bottom_pad: 0.04,
        max_aspect_ratio_drift: 1.8,
        max_area_ratio_drift: 2.8,
      },
      {
        id: 'desk_laptop',
        target: 'laptop',
        detector: 'onnx',
        approx_box: null,
        search_scope: 'full_frame',
        min_confidence: 0.4,
        max_instances: 1,
        cover: 'frost',
        frigate_mask: 'none',
        padding: 0.04,
        frigate_bottom_pad: 0,
        max_aspect_ratio_drift: 1.8,
        max_area_ratio_drift: 2.8,
      },
    ]);

    const disabledMaskCam = new Camera(
      resolveCameraConfig({
        serial: 'SN0000000571',
        name: 'disabled_mask_cam',
        mask_tracking: {enabled: false, detector: 'scene_shift'},
        privacy_masks: [
          {
            id: 'neighbor_window',
            target: 'region',
            approx_box: [0.02, 0.08, 0.24, 0.3],
            cover: 'black',
          },
        ],
      })
    );
    const disabledSummary = disabledMaskCam.toConfigSummary();
    assert.deepEqual(disabledSummary.mask_tracking, {
      enabled: false,
      detector: 'scene_shift',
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
    assert.deepEqual(disabledSummary.privacy_masks, [
      {
        id: 'neighbor_window',
        target: 'region',
        detector: 'scene_shift',
        approx_box: [0.02, 0.08, 0.24, 0.3],
        search_scope: 'full_frame',
        min_confidence: 0.4,
        max_instances: 1,
        cover: 'black',
        frigate_mask: 'none',
        padding: 0.04,
        frigate_bottom_pad: 0,
        max_aspect_ratio_drift: 1.8,
        max_area_ratio_drift: 2.8,
      },
    ]);

    const httpInheritedCam = new Camera(
      resolveCameraConfig(
        {
          name: 'playroom_http_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/playroom',
          privacy_masks: [{id: 'wall_tv', target: 'television screen'}],
        },
        {mask_tracking: {detector: 'http', fallback_detector: 'onnx'}}
      )
    );
    const httpInheritedSummary = httpInheritedCam.toConfigSummary();
    assert.deepEqual(httpInheritedSummary.mask_tracking, {
      enabled: true,
      detector: 'http',
      fallback_detector: 'onnx',
      probe_interval_secs: 5,
      settle_secs: 2,
      miss_threshold: 3,
      worker_idle_unload_secs: 300,
      debug_overlay: 'off',
      debug_color: 'yellow',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });

    const httpOverrideCam = new Camera(
      resolveCameraConfig(
        {
          name: 'hallway_http_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/hallway',
          mask_tracking: {fallback_detector: 'scene_shift'},
          privacy_masks: [{id: 'hall_mirror', target: 'wall mirror'}],
        },
        {mask_tracking: {detector: 'http', fallback_detector: 'onnx'}}
      )
    );
    const httpOverrideSummary = httpOverrideCam.toConfigSummary();
    assert.deepEqual(httpOverrideSummary.mask_tracking, {
      enabled: true,
      detector: 'http',
      fallback_detector: 'scene_shift',
      probe_interval_secs: 5,
      settle_secs: 2,
      miss_threshold: 3,
      worker_idle_unload_secs: 300,
      debug_overlay: 'off',
      debug_color: 'yellow',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });
    assert.equal(httpOverrideSummary.mask_tracking, httpOverrideCam.toConfigSummary().mask_tracking);
  });

  it('keeps canonical 39-key order in buildCameraConfigSummary across capability fallback and defaults', () => {
    // Verify: buildCameraConfigSummary emits the exact 39-key /api/config schema whether capabilities are pre-stamped
    // or derived on demand, and nulls startup_snapshot when sleep_screen is not snapshot.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000520',
      name: 'garage_cam',
      station_serial: 'SN0000000500',
      mode: 'p2p',
      power_mode: 'surveillance',
      sleep_screen: 'slate',
    });
    const ctx = {
      name: cfg.name,
      serial: cfg.serial,
      explicitSerial: cfg.explicitSerial,
      displayTitle: cfg.name,
      stationSerial: cfg.station_serial,
      capabilities: cfg.getCapabilities(),
      mode: cfg.mode,
      priority: cfg.priority,
      useRtsp: Boolean(cfg.timers.useRtsp),
      rtspCapable: cfg.getCapabilities().supportsRtspPull,
      maskedRtspUrl: '',
      baseHoldMs: cfg.timers.holdMs,
      configuredEventSecs: cfg.timers.eventSecs,
      endEarly: Boolean(cfg.timers.letEufyDecideEnd),
      timers: cfg.timers,
      startupSnapshot: cfg.startupSnapshot,
      preserveAspect: cfg.preserveAspect,
      card: new StatusCard(cfg),
      telemetry: new Telemetry(cfg, '12:00', cfg.timers),
      radioGuard: new IdleRadioGuard({trackStuckSpotlight: cfg.trackStuckSpotlight}),
    };

    const canonical = buildCameraConfigSummary(ctx);
    const derivedCapsBuilt = buildCameraConfigSummary({
      ...ctx,
      capabilities: undefined,
      directRtsp: false,
      alwaysBackfill: Boolean(cfg.timers.alwaysBackfill),
      backfillDownloads: Boolean(cfg.timers.backfillDownloads),
    });

    assert.deepEqual(Object.keys(derivedCapsBuilt), Object.keys(canonical));
    assert.deepEqual(derivedCapsBuilt, canonical);
    assert.equal(canonical.startup_snapshot, null);
    assert.equal(canonical.rtsp_url, null);
  });

  it('assembles buildCameraConfigSummary in one flat pass without slice freezes', (t) => {
    // Verify: buildCameraConfigSummary avoids intermediate scalar slice freezes and returns a frozen 39-key summary.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000530',
      name: 'deck_cam',
      station_serial: 'SN0000000500',
      mode: 'rtsp',
      power_mode: 'battery',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '08:45', cfg.timers);
    const radioGuard = new IdleRadioGuard({trackStuckSpotlight: false});
    const cfgCtx = {
      name: cfg.name,
      serial: cfg.serial,
      explicitSerial: cfg.explicitSerial,
      displayTitle: cfg.name,
      stationSerial: cfg.station_serial,
      capabilities: cfg.getCapabilities(),
      mode: cfg.mode,
      priority: cfg.priority,
      useRtsp: Boolean(cfg.timers.useRtsp),
      rtspCapable: true,
      maskedRtspUrl: 'rtsp://***@127.0.0.1:8554/deck',
      baseHoldMs: cfg.timers.holdMs,
      configuredEventSecs: cfg.timers.eventSecs,
      endEarly: Boolean(cfg.timers.letEufyDecideEnd),
      timers: cfg.timers,
      startupSnapshot: cfg.startupSnapshot,
      preserveAspect: cfg.preserveAspect,
      card,
      telemetry,
      radioGuard,
    };

    const freezeSpy = t.mock.method(Object, 'freeze');
    const builtCfg = buildCameraConfigSummary(cfgCtx);
    assert.equal(Object.isFrozen(builtCfg), true);
    assert.equal(Object.keys(builtCfg).length, 40);
    const unexpectedCfgFreezes = freezeSpy.mock.calls.filter(
      (call) => call.arguments[0] !== builtCfg && call.arguments[0] !== builtCfg.telemetry
    );
    assert.equal(
      unexpectedCfgFreezes.length,
      0,
      'buildCameraConfigSummary must not freeze intermediate identity/timer/hardware stage slices'
    );
  });

  it('keeps prior config summaries immutable and invalidates config memo on runtime changes', () => {
    // Verify: buildCameraConfigSummary returns independent frozen summaries across context changes and
    // createCameraConfigSummaryMemo invalidates on runtime changes.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000540',
      name: 'patio_cam',
      mode: 'auto',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '09:15', cfg.timers);
    const radioGuard = new IdleRadioGuard({trackStuckSpotlight: false});
    const cfgCtx = {
      name: cfg.name,
      serial: cfg.serial,
      explicitSerial: cfg.explicitSerial,
      displayTitle: cfg.name,
      stationSerial: '',
      capabilities: cfg.getCapabilities(),
      mode: cfg.mode,
      priority: cfg.priority,
      useRtsp: Boolean(cfg.timers.useRtsp),
      rtspCapable: false,
      maskedRtspUrl: '',
      baseHoldMs: cfg.timers.holdMs,
      configuredEventSecs: cfg.timers.eventSecs,
      endEarly: true,
      timers: cfg.timers,
      startupSnapshot: cfg.startupSnapshot,
      preserveAspect: cfg.preserveAspect,
      card,
      telemetry,
      radioGuard,
    };

    const firstBuiltCfg = buildCameraConfigSummary(cfgCtx);
    const secondBuiltCfg = buildCameraConfigSummary({
      ...cfgCtx,
      displayTitle: 'Patio HD',
      rtspCapable: true,
    });
    assert.equal(firstBuiltCfg.title, 'patio_cam');
    assert.equal(firstBuiltCfg.rtsp_capable, false);
    assert.equal(secondBuiltCfg.title, 'Patio HD');
    assert.equal(secondBuiltCfg.rtsp_capable, true);

    const memo = createCameraConfigSummaryMemo(cfg, {card, telemetry, radioGuard});
    const memoInitial = memo.resolve({
      displayTitle: 'patio_cam',
      stationSerial: '',
      rtspCapable: false,
      maskedRtspUrl: '',
      baseHoldMs: 30_000,
      configuredEventSecs: 30,
      endEarly: true,
    });
    const memoHit = memo.resolve({
      displayTitle: 'patio_cam',
      stationSerial: '',
      rtspCapable: false,
      maskedRtspUrl: '',
      baseHoldMs: 30_000,
      configuredEventSecs: 30,
      endEarly: true,
    });
    assert.equal(memoInitial, memoHit, 'Unchanged dynamic inputs must return cached frozen config summary');

    const memoUpdated = memo.resolve({
      displayTitle: 'Patio Camera',
      stationSerial: 'T8030P0000000540',
      rtspCapable: true,
      maskedRtspUrl: 'rtsp://***@192.0.2.54/live0',
      baseHoldMs: 60_000,
      configuredEventSecs: 60,
      endEarly: false,
    });
    assert.notEqual(memoUpdated, memoInitial);
    assert.equal(memoUpdated.title, 'Patio Camera');
    assert.equal(memoUpdated.station_serial, 'T8030P0000000540');
    assert.equal(memoUpdated.rtsp_capable, true);
    assert.equal(memoUpdated.rtsp_url, 'rtsp://***@192.0.2.54/live0');
    assert.equal(memoUpdated.hold_secs, 60);
    assert.equal(memoUpdated.frigate_event_secs, 60);
    assert.equal(memoUpdated.end_early, false);
  });

  it('formats startup banner camera entries and HomeBase backfill query attempt debug logs', () => {
    // Verify: pure startup banner and HomeBase backfill query attempt formatters behave deterministically.
    assert.equal(
      formatStartupSummary('doorbell', {directRtsp: false, mode: 'backfill', baseHoldMs: 30_400}),
      'doorbell(backfill:30s)'
    );
    assert.equal(formatStartupSummary('crib', {directRtsp: true, mode: 'rtsp', baseHoldMs: 0}), 'crib(rtsp:direct)');

    assert.equal(
      formatBackfillQueryAttemptLog('T8030HB1', {
        attempts: 2,
        maxAttempts: 10,
        reason: 'person detected',
      }),
      'querying HomeBase (T8030HB1) local database for missed event clip (attempt=2/10, reason="person detected")'
    );
  });
});
