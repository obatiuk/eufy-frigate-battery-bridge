/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-summaries.js pure projections and runtime status resolution.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {resolveCameraConfig} = require('../../../src/config');
const {StatusCard} = require('../../../src/domain/status-card');
const {Telemetry} = require('../../../src/domain/telemetry');
const {IdleRadioGuard} = require('../../../src/domain/camera/idle-radio-guard');
const {BackfillState} = require('../../../src/domain/camera/backfill-state');
const {HardwareTriggerLedger} = require('../../../src/domain/camera/hardware-trigger-ledger');
const {SessionLifecycle} = require('../../../src/domain/camera/session-lifecycle');
const {StreamSession} = require('../../../src/domain/camera/stream-session');
const {FrigateEventFiling} = require('../../../src/domain/camera/frigate-event-filing');
const {OfflineState} = require('../../../src/domain/camera/offline-state');
const {FramePipeline} = require('../../../src/domain/camera/frame-pipeline');
const {ViewerSet} = require('../../../src/domain/camera/viewer-set');
const {
  API_WAKE_STATUSES,
  CAMERA_RUNTIME_STATUSES,
  CameraConfigSummaryBuilder,
  CameraStatusBuilder,
  shouldProbeStartupSnapshot,
  resolveRuntimeStatus,
  buildCameraConfigSummary,
  buildCameraStatusSummary,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
} = require('../../../src/domain/camera/camera-summaries');

describe('camera-summaries pure projections', () => {
  it('evaluates startup snapshot probe eligibility from sleep_screen and cached frame presence', () => {
    // Verify: startup probe runs only when sleep_screen is snapshot and either forced ('always') or missing cache.
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, null), true);
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, Buffer.alloc(4)), false);
    assert.equal(shouldProbeStartupSnapshot('snapshot', 'always', Buffer.alloc(4)), true);
    assert.equal(shouldProbeStartupSnapshot('slate', 'always', null), false);
  });

  it('resolves priority-ordered runtime status labels across live, backfill, waking, waiting, and sleep states', () => {
    // Verify: resolveRuntimeStatus maps camera state combinations to canonical CAMERA_RUNTIME_STATUSES tokens.
    const base = {
      streaming: false,
      backfillOrCont: false,
      active: false,
      backfillPlayback: false,
      directRtsp: false,
      waiting: false,
      disrupted: false,
      lowBattery: false,
    };
    assert.equal(resolveRuntimeStatus(base), CAMERA_RUNTIME_STATUSES.ASLEEP);
    assert.equal(resolveRuntimeStatus({...base, lowBattery: true}), CAMERA_RUNTIME_STATUSES.LOW_BATTERY);
    assert.equal(resolveRuntimeStatus({...base, lowBattery: true, directRtsp: true}), CAMERA_RUNTIME_STATUSES.ASLEEP);
    assert.equal(
      resolveRuntimeStatus({...base, disrupted: true, lowBattery: true}),
      CAMERA_RUNTIME_STATUSES.DISCONNECTED
    );
    assert.equal(resolveRuntimeStatus({...base, waiting: true, disrupted: true}), CAMERA_RUNTIME_STATUSES.WAITING);
    assert.equal(resolveRuntimeStatus({...base, active: true, waiting: true}), CAMERA_RUNTIME_STATUSES.WAKING);
    assert.equal(resolveRuntimeStatus({...base, streaming: true, active: true}), CAMERA_RUNTIME_STATUSES.LIVE);
    assert.equal(
      resolveRuntimeStatus({...base, streaming: true, backfillOrCont: true}),
      CAMERA_RUNTIME_STATUSES.BACKFILL
    );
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

  it('governs 36-key /api/config camera summaries via CameraConfigSummaryBuilder with identical key order', () => {
    // Verify: CameraConfigSummaryBuilder preserves exact 36-key schema order across Eufy live, backfill-only, and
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
      'auto_frigate_mask',
      'preserve_aspect_ratio',
      'telemetry',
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
    const eufyBuilt = new CameraConfigSummaryBuilder(eufyCtx)
      .withIdentityAndRouting(eufyCtx)
      .withEufyTimersAndBattery(eufyCtx)
      .withEufyHardware(eufyCtx)
      .withCardAndTelemetry(eufyCtx)
      .build();
    assert.equal(Object.isFrozen(eufyBuilt), true);
    assert.deepEqual(Object.keys(eufyBuilt), expectedKeys);
    assert.deepEqual(eufyBuilt, buildCameraConfigSummary(eufyCtx));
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
    assert.equal(directBuilt.rtsp_url, 'rtsp://***@127.0.0.1:8554/stream');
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

  it('keeps canonical 36-key order in CameraConfigSummaryBuilder across stage order and defaults', () => {
    // Verify CameraConfigSummaryBuilder emits the exact 36-key /api/config schema even when stages run in reverse
    // order or when build() auto-completes uncalled stages from constructor context.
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
    const reversed = new CameraConfigSummaryBuilder(ctx)
      .withCardAndTelemetry(ctx)
      .withEufyHardware(ctx)
      .withEufyTimersAndBattery(ctx)
      .withIdentityAndRouting(ctx)
      .build();
    const autoBuilt = new CameraConfigSummaryBuilder(ctx).build();

    assert.deepEqual(Object.keys(reversed), Object.keys(canonical));
    assert.deepEqual(reversed, canonical);
    assert.deepEqual(Object.keys(autoBuilt), Object.keys(canonical));
    assert.deepEqual(autoBuilt, canonical);
    assert.equal(canonical.startup_snapshot, null);
    assert.equal(canonical.rtsp_url, null);
  });
});
