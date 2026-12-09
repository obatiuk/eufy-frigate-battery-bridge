/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-summaries.js pure projections and runtime status resolution.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {resolveCameraConfig} = require('../../../../src/config');
const {StatusCard} = require('../../../../src/domain/status-card');
const {Telemetry} = require('../../../../src/domain/telemetry');
const {IdleRadioGuard} = require('../../../../src/domain/camera/idle-radio-guard');
const {BackfillState} = require('../../../../src/domain/camera/backfill-state');
const {HardwareTriggerLedger} = require('../../../../src/domain/camera/hardware-trigger-ledger');
const {SessionLifecycle} = require('../../../../src/domain/camera/session-lifecycle');
const {StreamSession} = require('../../../../src/domain/camera/stream-session');
const {FrigateEventFiling} = require('../../../../src/domain/camera/frigate-event-filing');
const {OfflineState} = require('../../../../src/domain/camera/offline-state');
const {FramePipeline} = require('../../../../src/domain/camera/frame-pipeline');
const {ViewerSet} = require('../../../../src/domain/camera/viewer-set');
const {
  API_WAKE_STATUSES,
  CAMERA_RUNTIME_STATUSES,
  CameraStatusBuilder,
  shouldProbeStartupSnapshot,
  buildCameraConfigSummary,
  createCameraConfigSummaryMemo,
  createCameraStatusSummaryContext,
  buildCameraStatusSummary,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
} = require('../../../../src/domain/camera/camera-summaries');

describe('camera-summaries pure projections', () => {
  it('evaluates startup snapshot probe eligibility from sleep_screen and cached frame presence', () => {
    // Verify: startup probe runs only when sleep_screen is snapshot and either forced ('always') or missing cache.
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, null), true);
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, Buffer.alloc(4)), false);
    assert.equal(shouldProbeStartupSnapshot('snapshot', 'always', Buffer.alloc(4)), true);
    assert.equal(shouldProbeStartupSnapshot('slate', 'always', null), false);
  });

  it('resolves priority-ordered runtime status labels across live, backfill, waking, waiting, and sleep states', () => {
    // Verify: buildCameraStatusSummary (via CameraStatusBuilder.reset) maps camera state combinations in priority
    // order across asleep, low_battery, direct-RTSP asleep, disconnected, waiting, waking, live, and backfill.
    const buildCtx = (/** @type {Record<string, unknown>} */ raw) => {
      const cfg = resolveCameraConfig(raw);
      const card = new StatusCard(cfg);
      const telemetry = new Telemetry(cfg, '10:00', cfg.timers);
      telemetry.updateServiceHealth({
        wsConnected: true,
        stationConnected: true,
        frigateConnected: true,
        go2rtcConnected: true,
      });
      const backfill = new BackfillState({
        name: cfg.name,
        priority: cfg.priority,
        holdMs: cfg.timers.holdMs,
        alwaysBackfill: Boolean(cfg.timers.alwaysBackfill),
        backfillDownloads: Boolean(cfg.timers.backfillDownloads),
      });
      const session = new StreamSession({
        directRtsp: !cfg.getCapabilities().usesEufyWs,
        timers: cfg.timers,
        shouldLetEufyDecideEnd: () => true,
      });
      return createCameraStatusSummaryContext(cfg, {
        card,
        telemetry,
        session,
        sessionLifecycle: new SessionLifecycle(5000),
        frames: new FramePipeline({}),
        viewerSet: new ViewerSet(),
        eventFiling: new FrigateEventFiling(),
        backfill,
        hardwareTriggers: new HardwareTriggerLedger(),
        offline: new OfflineState(),
      });
    };

    const eufyCtx = buildCtx({serial: 'SN0000000501', name: 'front_cam', mode: 'auto'});
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_000).status, CAMERA_RUNTIME_STATUSES.ASLEEP);

    eufyCtx.telemetry.applyProperties({battery: 15, state: 1, wifiRssi: -65}, 10_000);
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_100).status, CAMERA_RUNTIME_STATUSES.LOW_BATTERY);

    const directCtx = buildCtx({name: 'direct_cam', rtsp_url: 'rtsp://192.0.2.50:554/live'});
    assert.equal(buildCameraStatusSummary(directCtx, 10_100).status, CAMERA_RUNTIME_STATUSES.ASLEEP);

    eufyCtx.telemetry.updateServiceHealth({wsConnected: false});
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_200).status, CAMERA_RUNTIME_STATUSES.DISCONNECTED);

    eufyCtx.waitingForSlotOrBackfill = true;
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_300).status, CAMERA_RUNTIME_STATUSES.WAITING);

    eufyCtx.session.begin('rtsp', 10_400, true);
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_400).status, CAMERA_RUNTIME_STATUSES.WAKING);

    eufyCtx.streamingLive = true;
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_500).status, CAMERA_RUNTIME_STATUSES.LIVE);

    eufyCtx.session.begin('download', 10_600, true);
    assert.equal(buildCameraStatusSummary(eufyCtx, 10_600).status, CAMERA_RUNTIME_STATUSES.BACKFILL);
  });

  it('builds /api/wake success and error envelopes with rounded hold seconds', () => {
    // Verify: buildApiWakeResponse and buildApiWakeErrorResponse preserve camera metadata and status codes.
    const meta = {name: 'front', title: 'Front Door', mode: resolveApiWakeMode('', true)};
    assert.equal(meta.mode, 'rtsp');
    assert.deepEqual(buildApiWakeResponse(meta, API_WAKE_STATUSES.WAKING, {durationMs: 20400, delayMs: 250}), {
      camera: 'front',
      title: 'Front Door',
      status: 'waking',
      mode: 'rtsp',
      hold_secs: 20,
      delay_ms: 250,
    });
    const err = buildApiWakeErrorResponse(meta, API_WAKE_STATUSES.UNSUPPORTED);
    assert.equal(err.status, 'unsupported');
    assert.equal(err.hold_secs, 0);
    assert.match(err.error, /Direct rtsp_url/);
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
      probe_interval_secs: 8,
      settle_secs: 2.5,
      miss_threshold: 3,
      worker_idle_unload_secs: 300,
      debug_overlay: 'outline',
      debug_color: 'cyan',
      ir_mode: 'boost',
      ir_confidence_boost: 0.15,
    });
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
  });

  it('builds 26-key /api/status camera summaries via CameraStatusBuilder for Eufy and direct-RTSP cameras', () => {
    // Verify: CameraStatusBuilder preserves exact 26-key order and capability-gates services, backfill, triggers, and
    // telemetry between Eufy and direct-RTSP cameras.
    const expectedStatusKeys = [
      'name',
      'serial',
      'title',
      'station_serial',
      'mode',
      'rtsp_direct',
      'rtsp_capable',
      'rtsp_url',
      'status',
      'session_state',
      'state_duration_secs',
      'active',
      'passive_probe',
      'reachable',
      'disrupted',
      'offline',
      'offline_reason',
      'last_seen',
      'services',
      'encoder',
      'session',
      'viewers',
      'frigate_event',
      'backfill',
      'triggers',
      'telemetry',
    ];
    const now = 100_000;
    const makeStatusCtx = (/** @type {Record<string, unknown>} */ raw) => {
      const cfg = resolveCameraConfig(raw);
      const card = new StatusCard(cfg);
      const telemetry = new Telemetry(cfg, '11:30', cfg.timers);
      const backfill = new BackfillState({
        name: cfg.name,
        priority: cfg.priority,
        holdMs: cfg.timers.holdMs,
        alwaysBackfill: Boolean(cfg.timers.alwaysBackfill),
        backfillDownloads: Boolean(cfg.timers.backfillDownloads),
      });
      const hardwareTriggers = new HardwareTriggerLedger();
      const sessionLifecycle = new SessionLifecycle(5000);
      const session = new StreamSession({
        directRtsp: !cfg.getCapabilities().usesEufyWs,
        timers: cfg.timers,
        shouldLetEufyDecideEnd: () => true,
      });
      const eventFiling = new FrigateEventFiling();
      const offline = new OfflineState();
      const frames = new FramePipeline({initialSnapshot: null, useHwaccel: false});
      const viewerSet = new ViewerSet();
      return {
        name: cfg.name,
        serial: cfg.serial,
        explicitSerial: cfg.explicitSerial,
        displayTitle: cfg.title || cfg.name,
        stationSerial: cfg.station_serial,
        capabilities: cfg.getCapabilities(),
        directRtsp: !cfg.getCapabilities().usesEufyWs,
        mode: cfg.mode,
        useRtsp: Boolean(cfg.timers.useRtsp),
        rtspCapable: cfg.getCapabilities().supportsRtspPull,
        maskedRtspUrl: cfg.rtsp_url ? 'rtsp://***@127.0.0.1:8554/crib' : '',
        sessionState: 'idle',
        eventState: 'idle',
        streamingLive: false,
        waitingForSlotOrBackfill: false,
        activeTriggers: false,
        card,
        telemetry,
        session,
        sessionLifecycle,
        frames,
        viewerSet,
        eventFiling,
        backfill,
        hardwareTriggers,
        offline,
      };
    };

    const eufyCtx = makeStatusCtx({serial: 'SN0000000510', name: 'yard_cam', station_serial: 'SN0000000500'});
    const eufyStatus = new CameraStatusBuilder(now, eufyCtx.capabilities)
      .withIdentity(eufyCtx)
      .withLifecycleAndHealth(eufyCtx)
      .withSubsystems(eufyCtx, '')
      .withEufyRuntime(eufyCtx)
      .build();
    assert.equal(Object.isFrozen(eufyStatus), true);
    assert.deepEqual(Object.keys(eufyStatus), expectedStatusKeys);
    assert.deepEqual(eufyStatus, buildCameraStatusSummary(eufyCtx, now));
    assert.equal(eufyStatus.services.ws_connected, true);
    assert.equal(eufyStatus.services.endpoint_reachable, null);
    assert.notEqual(eufyStatus.backfill, null);
    assert.notEqual(eufyStatus.triggers, null);
    assert.notEqual(eufyStatus.telemetry, null);

    const directCtx = makeStatusCtx({name: 'crib_direct', rtsp_url: 'rtsp://u:p@127.0.0.1:8554/crib'});
    const directStatus = buildCameraStatusSummary(directCtx, now);
    assert.deepEqual(Object.keys(directStatus), expectedStatusKeys);
    assert.equal(directStatus.serial, null);
    assert.equal(directStatus.station_serial, null);
    assert.equal(directStatus.services.ws_connected, null);
    assert.equal(directStatus.services.station_connected, null);
    assert.equal(directStatus.services.endpoint_reachable, true);
    assert.equal(directStatus.backfill, null);
    assert.equal(directStatus.triggers, null);
    assert.equal(directStatus.telemetry, null);

    const reversedStatus = new CameraStatusBuilder(now, eufyCtx.capabilities)
      .withEufyRuntime(eufyCtx)
      .withSubsystems(eufyCtx, '')
      .withLifecycleAndHealth(eufyCtx)
      .withIdentity(eufyCtx)
      .build();
    assert.deepEqual(Object.keys(reversedStatus), expectedStatusKeys);
    assert.deepEqual(reversedStatus, eufyStatus);
  });

  it('keeps canonical 36-key order in buildCameraConfigSummary across capability fallback and defaults', () => {
    // Verify: buildCameraConfigSummary emits the exact 36-key /api/config schema whether capabilities are pre-stamped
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

  it('assembles buildCameraConfigSummary and CameraStatusBuilder in one flat pass without slice freezes', (t) => {
    // Verify: buildCameraConfigSummary and CameraStatusBuilder avoid intermediate scalar slice freezes,
    // idle triggers reuse a shared frozen empty array, and both return frozen canonical 36-key and 26-key summaries.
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
    const backfill = new BackfillState({
      name: cfg.name,
      priority: cfg.priority,
      holdMs: cfg.timers.holdMs,
      alwaysBackfill: false,
      backfillDownloads: true,
    });
    const hardwareTriggers = new HardwareTriggerLedger();
    const sessionLifecycle = new SessionLifecycle(5000);
    const session = new StreamSession({
      directRtsp: false,
      timers: cfg.timers,
      shouldLetEufyDecideEnd: () => true,
    });
    const eventFiling = new FrigateEventFiling();
    const offline = new OfflineState();
    const frames = new FramePipeline({initialSnapshot: null, useHwaccel: false});
    const viewerSet = new ViewerSet();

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
    const statusCtx = {
      name: cfg.name,
      serial: cfg.serial,
      explicitSerial: cfg.explicitSerial,
      displayTitle: cfg.name,
      stationSerial: cfg.station_serial,
      capabilities: cfg.getCapabilities(),
      mode: cfg.mode,
      useRtsp: Boolean(cfg.timers.useRtsp),
      rtspCapable: true,
      maskedRtspUrl: 'rtsp://***@127.0.0.1:8554/deck',
      sessionState: 'idle',
      eventState: 'idle',
      streamingLive: false,
      waitingForSlotOrBackfill: false,
      activeTriggers: false,
      card,
      telemetry,
      session,
      sessionLifecycle,
      frames,
      viewerSet,
      eventFiling,
      backfill,
      hardwareTriggers,
      offline,
    };

    const freezeSpy = t.mock.method(Object, 'freeze');
    const builtCfg = buildCameraConfigSummary(cfgCtx);
    assert.equal(Object.isFrozen(builtCfg), true);
    assert.equal(Object.keys(builtCfg).length, 39);
    const expectedFreezeTargets = freezeSpy.mock.calls.filter(
      (call) => call.arguments[0] === builtCfg || call.arguments[0] === builtCfg.telemetry
    ).length;
    assert.equal(
      freezeSpy.mock.callCount() - expectedFreezeTargets <= 1,
      true,
      'buildCameraConfigSummary must not freeze intermediate identity/timer/hardware stage slices'
    );

    freezeSpy.mock.resetCalls();
    const statusBuilder = new CameraStatusBuilder(100_000, statusCtx.capabilities)
      .withIdentity(statusCtx)
      .withLifecycleAndHealth(statusCtx);
    assert.equal(
      freezeSpy.mock.callCount(),
      0,
      'CameraStatusBuilder identity and lifecycle stages must not freeze intermediate slice objects'
    );
    const statusA = statusBuilder.withSubsystems(statusCtx, '').withEufyRuntime(statusCtx).build();
    const statusB = buildCameraStatusSummary(statusCtx, 101_000);
    assert.equal(Object.isFrozen(statusA), true);
    assert.equal(Object.keys(statusA).length, 26);
    assert.equal(Object.isFrozen(statusA.triggers?.active_events), true);
    assert.equal(
      statusA.triggers?.active_events,
      statusB.triggers?.active_events,
      'Idle triggers summary must reuse a shared frozen empty array'
    );
  });

  it('keeps prior config summaries immutable, invalidates config memo, and filters expired triggers', () => {
    // Verify: buildCameraConfigSummary returns independent frozen summaries across context changes,
    // createCameraConfigSummaryMemo invalidates on runtime changes, and status omits >130s expired triggers.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000540',
      name: 'patio_cam',
      mode: 'auto',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '09:15', cfg.timers);
    const radioGuard = new IdleRadioGuard({trackStuckSpotlight: false});
    const backfill = new BackfillState({
      name: cfg.name,
      priority: cfg.priority,
      holdMs: cfg.timers.holdMs,
      alwaysBackfill: false,
      backfillDownloads: false,
    });
    const hardwareTriggers = new HardwareTriggerLedger();
    const sessionLifecycle = new SessionLifecycle(5000);
    const session = new StreamSession({
      directRtsp: false,
      timers: cfg.timers,
      shouldLetEufyDecideEnd: () => true,
    });
    const eventFiling = new FrigateEventFiling();
    const offline = new OfflineState();
    const frames = new FramePipeline({initialSnapshot: null, useHwaccel: false});
    const viewerSet = new ViewerSet();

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

    // Simulate an older uncleared trigger (>130s) alongside a fresh trigger when backfill_enabled=false skipped expiry.
    hardwareTriggers.start('motion detected', 10_000);
    hardwareTriggers.start('person detected', 120_000);
    session.setLastMotionAt(120_000);
    const status = buildCameraStatusSummary(
      {
        name: cfg.name,
        serial: cfg.serial,
        explicitSerial: cfg.explicitSerial,
        displayTitle: cfg.name,
        stationSerial: '',
        capabilities: cfg.getCapabilities(),
        mode: cfg.mode,
        useRtsp: true,
        rtspCapable: false,
        maskedRtspUrl: '',
        sessionState: 'streaming_live',
        eventState: 'cooldown',
        streamingLive: true,
        waitingForSlotOrBackfill: false,
        activeTriggers: true,
        card,
        telemetry,
        session,
        sessionLifecycle,
        frames,
        viewerSet,
        eventFiling,
        backfill,
        hardwareTriggers,
        offline,
      },
      150_000
    );
    assert.deepEqual(
      status.triggers?.active_events,
      ['person detected'],
      'Status triggers.active_events must exclude >130s expired triggers even when backfill expiry was fast-pathed'
    );
  });

  it('reuses pre-frozen encoder/session status option bags and avoids Camera wrapper churn post-wake', (t) => {
    // Verify: Camera.toStatusSummary, toEncoderStatusSummary, and StreamSession.toStatusSummary avoid per-call
    // option/wrapper allocations across fresh_boot and post_wake_idle.
    const {Camera} = require('../../../../src/domain/camera');
    const cam = new Camera({
      serial: 'SN0000000550',
      name: 'status_reuse_cam',
      station_serial: 'T8030P0000000550',
      mode: 'p2p',
    });
    const frames = cam.getFrames();
    const session = cam.getSession();
    const eventFiling = cam.getEventFiling();

    assert.equal(session.toStatusSummary(10_000).id, 0);

    const encSpy = t.mock.method(frames, 'toEncoderStatusSummary');
    const sesSpy = t.mock.method(session, 'toStatusSummary');

    const freshA = cam.toStatusSummary(10_000);
    const freshB = cam.toStatusSummary(11_000);
    assert.equal(freshA.session.id, 0);
    assert.equal(freshA.session, freshB.session, 'fresh_boot idle session summary must reuse INITIAL_IDLE sentinel');

    const encOptsA = encSpy.mock.calls[0].arguments[1];
    const encOptsB = encSpy.mock.calls[1].arguments[1];
    assert.equal(Object.isFrozen(encOptsA), true, 'toEncoderStatusSummary default opts must be pre-frozen');
    assert.equal(encOptsA, encOptsB, 'Consecutive idle calls must reuse identical pre-frozen encoder opts');

    const sesOptsA = sesSpy.mock.calls[0].arguments[1];
    const sesOptsB = sesSpy.mock.calls[1].arguments[1];
    assert.equal(Object.isFrozen(sesOptsA), true, 'StreamSession.toStatusSummary zero-queue opts must be pre-frozen');
    assert.equal(sesOptsA, sesOptsB, 'Consecutive zero-queue calls must reuse identical pre-frozen session opts');

    cam.beginSession('p2p', 20_000, true);
    session.setGotVideo(true);
    session.setLastVideoAt(21_000);
    session.setLastMotionAt(20_000);
    cam.queueEventBackfill(20_000, {eventName: 'person detected', reason: 'person detected', recordingActive: true});
    eventFiling.request({label: 'person', personName: '', now: 20_000, shouldExtend: () => false});
    eventFiling.complete(20_500, 30);
    eventFiling.recordCreatedId('1700000020-evt001');
    cam.endSession(25_000, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'});
    cam.advanceSessionCooldown(60_000);
    eventFiling.refresh(60_000);

    encSpy.mock.resetCalls();
    sesSpy.mock.resetCalls();
    const postWakeA = cam.toStatusSummary(60_000);
    const postWakeB = cam.toStatusSummary(61_000);
    assert.equal(postWakeA.session.id, 2);
    assert.equal(postWakeA.frigate_event.last_event_id, '1700000020-evt001');
    assert.equal(postWakeA.triggers?.last_event, 'person detected');
    assert.equal(encSpy.mock.calls[0].arguments[1], encSpy.mock.calls[1].arguments[1]);
    assert.equal(sesSpy.mock.calls[0].arguments[1], sesSpy.mock.calls[1].arguments[1]);
    assert.equal(postWakeB.session.last_video_ago_secs, 40);
  });

  it('guards in-flight asleep, waking, and busy card buffers via _spareCardBuf when stdin is backpressured', (t) => {
    // Verify: when frames.isEncoderStdinBackpressured() is true and asleep, _waking, or _busy aliases
    // frames.getLastSentFrame(), prepareCardRenderContext routes rendering into _spareCardBuf and swaps on commit
    // so an in-flight enc.stdin.write buffer is never mutated before drain with zero steady-state allocations.
    const {Camera} = require('../../../../src/domain/camera');
    const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
    const cam = new Camera(
      {
        serial: 'SN0000000560',
        name: 'inflight_guard_cam',
        station_serial: 'T8030P0000000560',
        card_theme: 'glance',
        card_position: 'top-left',
      },
      {frame: null, lastSeen: '10:00'},
      renderCameraCards
    );
    cam.getCard().getWakingBuffer();
    cam.getCard().getBusyBuffer();
    renderCameraCards(cam);

    const mockStdin = {
      writable: true,
      writableNeedDrain: false,
      write() {
        mockStdin.writableNeedDrain = true;
        return false;
      },
    };
    cam.attachEncoder({pid: 4242, stdin: mockStdin}, 10_000);

    assert.equal(cam.getFrames().isEncoderStdinBackpressured(), false);
    const idleCtx = cam.prepareCardRenderContext();
    assert.equal(idleCtx.asleepBuf, cam.getCard().getAsleepBuffer());
    assert.equal(cam.getCard()._spareCardBuf, null);

    const inFlightAsleep = cam.getCard().getAsleepBuffer();
    cam.getFrames().writeVideoFrame(inFlightAsleep, inFlightAsleep, 10_200);
    const expectedAsleepSnapshot = Buffer.from(inFlightAsleep);
    assert.equal(cam.getFrames().isEncoderStdinBackpressured(), true);
    assert.equal(cam.getFrames().getLastSentFrame(), inFlightAsleep);

    cam.getTelemetry().updateServiceHealth({wsConnected: false});
    renderCameraCards(cam);
    assert.equal(
      Buffer.compare(inFlightAsleep, expectedAsleepSnapshot),
      0,
      'in-flight asleep buffer must not be mutated in place before drain'
    );
    assert.notEqual(cam.getCard().getAsleepBuffer(), inFlightAsleep);
    assert.notEqual(Buffer.compare(cam.getCard().getAsleepBuffer(), expectedAsleepSnapshot), 0);
    assert.equal(cam.getCard()._spareCardBuf, inFlightAsleep);

    cam.getTelemetry().updateServiceHealth({wsConnected: true});
    renderCameraCards(cam);
    assert.equal(
      Buffer.compare(inFlightAsleep, expectedAsleepSnapshot),
      0,
      'repeated pre-drain card renders must keep the original in-flight buffer untouched'
    );

    mockStdin.writableNeedDrain = false;
    const allocSpy = t.mock.method(Buffer, 'allocUnsafe');

    const inFlightWaking = cam.getCard().getWakingBuffer();
    cam.getFrames().writeVideoFrame(inFlightWaking, inFlightWaking, 10_400);
    const expectedWakingSnapshot = Buffer.from(inFlightWaking);
    cam.applyTelemetryProperties({battery: 12, chargingStatus: 0, wifiRssi: -85}, true, 10_450);
    renderCameraCards(cam);
    assert.equal(Buffer.compare(inFlightWaking, expectedWakingSnapshot), 0);
    assert.notEqual(cam.getCard().getWakingBuffer(), inFlightWaking);
    assert.equal(allocSpy.mock.callCount(), 0);

    mockStdin.writableNeedDrain = false;
    const inFlightBusy = cam.getCard().getBusyBuffer();
    cam.getFrames().writeVideoFrame(inFlightBusy, inFlightBusy, 10_600);
    const expectedBusySnapshot = Buffer.from(inFlightBusy);
    cam.applyTelemetryProperties({battery: 90, chargingStatus: 4, wifiRssi: -55}, true, 10_650);
    renderCameraCards(cam);
    assert.equal(Buffer.compare(inFlightBusy, expectedBusySnapshot), 0);
    assert.notEqual(cam.getCard().getBusyBuffer(), inFlightBusy);
    assert.equal(allocSpy.mock.callCount(), 0);
  });
});
