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
  buildCameraConfigSummary,
  createCameraConfigSummaryMemo,
  createCameraStatusSummaryContext,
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

  it('assembles CameraConfigSummaryBuilder and CameraStatusBuilder in one flat build() without slice freezes', (t) => {
    // Verify R-11 Slice 1: staging methods store inputs without freezing intermediate slice objects, idle triggers
    // reuse a shared frozen empty array, and build() returns frozen canonical 36-key and 26-key summaries.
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
    const cfgBuilder = new CameraConfigSummaryBuilder(cfgCtx)
      .withIdentityAndRouting(cfgCtx)
      .withEufyTimersAndBattery(cfgCtx)
      .withEufyHardware(cfgCtx);
    assert.equal(
      freezeSpy.mock.callCount(),
      0,
      'CameraConfigSummaryBuilder scalar stages must not freeze intermediate slice objects'
    );
    const builtCfg = cfgBuilder.withCardAndTelemetry(cfgCtx).build();
    assert.equal(Object.isFrozen(builtCfg), true);
    assert.equal(Object.keys(builtCfg).length, 36);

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

  it('clones post-build drafts, invalidates config memo, and filters expired triggers', () => {
    // Verify post-build .with*() calls clone without mutating frozen outputs, createCameraConfigSummaryMemo invalidates
    // on runtime title/station/RTSP/mirror changes, and buildCameraStatusSummary omits >130s expired triggers.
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

    const reusableCfgBuilder = new CameraConfigSummaryBuilder(cfgCtx);
    const firstBuiltCfg = reusableCfgBuilder.build();
    const secondBuiltCfg = reusableCfgBuilder
      .withIdentityAndRouting({...cfgCtx, displayTitle: 'Patio HD', rtspCapable: true})
      .build();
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
    // Verify F-03: buildStatusSummaryFromCamera, CameraCoordinator.toStatusSummary, toEncoderStatusSummary, and
    // StreamSession.toStatusSummary avoid per-call option/wrapper allocations across fresh_boot and post_wake_idle.
    const {Camera} = require('../../../src/domain/camera');
    const {CameraCoordinator} = require('../../../src/domain/camera/camera-coordinator');
    const {CameraSummaries} = require('../../../src/domain/camera/camera-summaries');
    const cfg = resolveCameraConfig({
      serial: 'SN0000000550',
      name: 'f03_cam',
      station_serial: 'T8030P0000000550',
      mode: 'p2p',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '10:00', cfg.timers);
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
    const {FrigateActivityTracker} = require('../../../src/domain/camera/frigate-activity');
    const {WakeScheduler} = require('../../../src/domain/camera/wake-scheduler');
    const {AudioQueue} = require('../../../src/domain/camera/audio-queue');
    const coordinator = new CameraCoordinator({
      resolvedCfg: cfg,
      explicitUseRtsp: false,
      doorbell: false,
      initialSnapshot: null,
      card,
      telemetry,
      radioGuard,
      backfill,
      hardwareTriggers,
      sessionLifecycle,
      session,
      frigateActivity: new FrigateActivityTracker(),
      wake: new WakeScheduler(),
      eventFiling,
      offline,
      frames,
      audioQueue: new AudioQueue(3200),
      viewerSet,
      onRenderCards: () => {},
    });
    const cam = new Camera({serial: 'SN0000000550', name: 'f03_cam', station_serial: 'T8030P0000000550', mode: 'p2p'});

    // StreamSession.toStatusSummary must also accept omitted opts using its own directRtsp and playback state.
    assert.equal(session.toStatusSummary(10_000).id, 0);

    const encSpy = t.mock.method(frames, 'toEncoderStatusSummary');
    const sesSpy = t.mock.method(session, 'toStatusSummary');
    const coordSpy = t.mock.method(coordinator, 'toStatusSummary');

    const freshA = CameraSummaries.buildStatusSummaryFromCamera(cam, coordinator, 10_000);
    const freshB = CameraSummaries.buildStatusSummaryFromCamera(cam, coordinator, 11_000);
    assert.equal(coordSpy.mock.calls[0].arguments[1], cam, 'buildStatusSummaryFromCamera must pass cam directly');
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

    // Simulate post_wake_idle (completed session id=1, recorded trigger & filed event, returned to IDLE).
    coordinator.beginSession('p2p', 20_000, true);
    session.setGotVideo(true);
    session.setLastVideoAt(21_000);
    session.setLastMotionAt(20_000);
    hardwareTriggers.start('person detected', 20_000);
    eventFiling.request({label: 'person', personName: '', now: 20_000, shouldExtend: () => false});
    eventFiling.complete(20_500, 30);
    eventFiling.recordCreatedId('1700000020-evt001');
    coordinator.endSession(25_000, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'}, () => {});
    sessionLifecycle.refresh(60_000);
    eventFiling.refresh(60_000);

    encSpy.mock.resetCalls();
    sesSpy.mock.resetCalls();
    const postWakeA = coordinator.toStatusSummary(60_000, cam);
    const postWakeB = coordinator.toStatusSummary(61_000, cam);
    assert.equal(postWakeA.session.id, 2);
    assert.equal(postWakeA.frigate_event.last_event_id, '1700000020-evt001');
    assert.equal(postWakeA.triggers?.last_event, 'person detected');
    assert.equal(encSpy.mock.calls[0].arguments[1], encSpy.mock.calls[1].arguments[1]);
    assert.equal(sesSpy.mock.calls[0].arguments[1], sesSpy.mock.calls[1].arguments[1]);
    assert.equal(postWakeB.session.last_video_ago_secs, 40);
  });
});
