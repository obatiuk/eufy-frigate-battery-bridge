/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-summaries.js pure projections and runtime status resolution.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {TRACE_EVENTS} = require('../../../../src/infra/trace');
const {resolveCameraConfig} = require('../../../../src/infra/config');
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
const {PtzState} = require('../../../../src/domain/ptz');
const {
  CAMERA_RUNTIME_STATUSES,
  CameraStatusBuilder,
  createCameraStatusSummaryContext,
  createCameraDebugHudContext,
  buildCameraStatusSummary,
  buildCameraDebugHud,
  createFsmTransitionLoggers,
  resolveFrameMarker,
} = require('../../../../src/domain/camera/camera-summaries');

describe('camera-summaries pure projections', () => {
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

  it('builds 27-key /api/status camera summaries via CameraStatusBuilder for Eufy and direct-RTSP cameras', () => {
    // Verify: CameraStatusBuilder preserves exact 27-key order and capability-gates services, backfill, triggers, and
    // telemetry between Eufy and direct-RTSP cameras while exposing metrics on both.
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
      'unsupported_mode_reason',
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
      'metrics',
      'ptz',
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
      const ptz = new PtzState(cfg.getPtzConfig(), {isRtspDirect: !cfg.getCapabilities().usesEufyWs});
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
        ptz,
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
    assert.equal(eufyStatus.services.eufy_connected, true);
    assert.equal(eufyStatus.services.endpoint_reachable, null);
    assert.notEqual(eufyStatus.backfill, null);
    assert.notEqual(eufyStatus.triggers, null);
    assert.notEqual(eufyStatus.telemetry, null);
    assert.deepEqual(eufyStatus.ptz, {
      supported: false,
      enabled_mode: 'auto',
      moving: false,
      direction: null,
      settling: false,
      last_preset: null,
      home_preset: null,
      deferred: false,
    });

    const directCtx = makeStatusCtx({name: 'crib_direct', rtsp_url: 'rtsp://u:p@127.0.0.1:8554/crib'});
    const directStatus = buildCameraStatusSummary(directCtx, now);
    assert.deepEqual(Object.keys(directStatus), expectedStatusKeys);
    assert.equal(directStatus.serial, null);
    assert.equal(directStatus.station_serial, null);
    assert.equal(directStatus.services.eufy_connected, null);
    assert.equal(directStatus.services.station_connected, null);
    assert.equal(directStatus.services.endpoint_reachable, true);
    assert.equal(directStatus.backfill, null);
    assert.equal(directStatus.triggers, null);
    assert.equal(directStatus.telemetry, null);
    assert.equal(directStatus.ptz, null);

    const reversedStatus = new CameraStatusBuilder(now, eufyCtx.capabilities)
      .withEufyRuntime(eufyCtx)
      .withSubsystems(eufyCtx, '')
      .withLifecycleAndHealth(eufyCtx)
      .withIdentity(eufyCtx)
      .build();
    assert.deepEqual(Object.keys(reversedStatus), expectedStatusKeys);
    assert.deepEqual(reversedStatus, eufyStatus);
  });

  it('assembles CameraStatusBuilder in one flat pass without slice freezes', (t) => {
    // Verify: CameraStatusBuilder avoids intermediate scalar slice freezes, idle triggers reuse a shared frozen
    // empty array, and build() returns a frozen canonical 27-key summary.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000530',
      name: 'deck_cam',
      station_serial: 'SN0000000500',
      mode: 'rtsp',
      power_mode: 'battery',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '08:45', cfg.timers);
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
    assert.equal(Object.keys(statusA).length, 29);
    assert.equal(Object.isFrozen(statusA.triggers?.active_events), true);
    assert.equal(
      statusA.triggers?.active_events,
      statusB.triggers?.active_events,
      'Idle triggers summary must reuse a shared frozen empty array'
    );
  });

  it('filters >130s expired triggers from status triggers.active_events', () => {
    // Verify: status omits >130s expired triggers even when backfill_enabled=false skipped expiry.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000540',
      name: 'patio_cam',
      mode: 'auto',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '09:15', cfg.timers);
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

    // Simulate an older uncleared trigger (>130s) alongside a fresh trigger when backfill_enabled=false skipped expiry.
    hardwareTriggers.start('motion detected', 10_000);
    hardwareTriggers.start('person detected', 120_000);
    session.getHold().recordMotionTrigger(120_000);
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
    session.getHold().recordMotionTrigger(20_000);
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

  it('projects encoder diagnostics and floored metrics with null/zero defaults before first go2rtc poll', () => {
    // Verify: CameraStatusBuilder exposes vaapi_cqp_fallback, nullable hwaccel_fallback_reason, nullable
    // go2rtc_producer_active, go2rtc_stalled_secs, and flat floored integer metrics while preserving existing
    // encoder.codec and encoder.hwaccel_fallback fields.
    const cfg = resolveCameraConfig({
      serial: 'SN0000000580',
      name: 'diag_cam',
      station_serial: 'T8030P0000000580',
      mode: 'rtsp',
    });
    const card = new StatusCard(cfg);
    const telemetry = new Telemetry(cfg, '12:00', cfg.timers);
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
    const frames = new FramePipeline({initialSnapshot: null, useHwaccel: true});
    const viewerSet = new ViewerSet();
    const statusCtx = createCameraStatusSummaryContext(cfg, {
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
    });

    const initial = buildCameraStatusSummary(statusCtx, 10_000);
    const initialAgain = buildCameraStatusSummary(statusCtx, 11_000);
    assert.equal(initial.encoder.codec, 'libx264');
    assert.equal(initial.encoder.hwaccel_fallback, false);
    assert.equal(initial.encoder.vaapi_cqp_fallback, false);
    assert.equal(initial.encoder.hwaccel_fallback_reason, null);
    assert.equal(initial.encoder.go2rtc_producer_active, null);
    assert.equal(initial.encoder.go2rtc_stalled_secs, 0);
    assert.deepEqual(initial.metrics, {
      wakes_live: 0,
      wakes_backfill: 0,
      live_secs: 0,
      backfill_secs: 0,
      encoder_restarts: 0,
      rewakes: 0,
    });
    assert.equal(Object.isFrozen(initial.metrics), true);
    assert.equal(initial.metrics, initialAgain.metrics, 'Zero metrics should reuse frozen sentinel');

    frames.attachEncoder({pid: 1001, stdin: {writable: true, writableNeedDrain: false, write: () => true}}, 10_000);
    frames.recordGo2rtcProducerSample({producerCount: 0, totalRecvBytes: 0}, 30_000);
    const missing = buildCameraStatusSummary(statusCtx, 45_500);
    assert.equal(missing.encoder.go2rtc_producer_active, false);
    assert.equal(missing.encoder.go2rtc_stalled_secs, 15.5);

    frames.recordGo2rtcProducerSample({producerCount: 1, totalRecvBytes: 2048}, 50_000);
    frames.enableVaapiCqpFallback('vaapi_cqp_failed');
    frames.disableHwaccel('hwaccel_init_failed');
    frames.recordEncoderRestart();
    frames.recordEncoderRestart();

    sessionLifecycle.transitionTo('waking_rtsp', 51_000, 'motion');
    sessionLifecycle.transitionTo('streaming_live', 52_000, 'frame 0');
    sessionLifecycle.transitionTo('waking_rtsp', 55_900, 'drop');
    sessionLifecycle.transitionTo('streaming_live', 56_500, 'rewake');
    const active = new CameraStatusBuilder(58_400, cfg.getCapabilities())
      .withIdentity(statusCtx)
      .withLifecycleAndHealth(statusCtx)
      .withSubsystems(statusCtx, 'vaapi')
      .withEufyRuntime(statusCtx)
      .build();
    assert.equal(active.encoder.codec, 'libx264');
    assert.equal(active.encoder.hwaccel_fallback, true);
    assert.equal(active.encoder.vaapi_cqp_fallback, true);
    assert.equal(active.encoder.hwaccel_fallback_reason, 'hwaccel_init_failed');
    assert.equal(active.encoder.go2rtc_producer_active, true);
    assert.equal(active.encoder.go2rtc_stalled_secs, 0);
    assert.deepEqual(active.metrics, {
      wakes_live: 1,
      wakes_backfill: 0,
      live_secs: 5,
      backfill_secs: 0,
      encoder_restarts: 2,
      rewakes: 1,
    });
  });

  it('reports offline camera as disconnected status with offline=true and non-null reason', () => {
    // Verify: device offline takes precedence over asleep/low_battery in buildCameraStatusSummary.
    const cfg = resolveCameraConfig({serial: 'SN0000000590', name: 'offline_cam', mode: 'auto'});
    const telemetry = new Telemetry(cfg, '07:00', cfg.timers);
    telemetry.markWakeTimedOut();
    const ctx = createCameraStatusSummaryContext(cfg, {
      card: new StatusCard(cfg),
      telemetry,
      session: new StreamSession({directRtsp: false, timers: cfg.timers, shouldLetEufyDecideEnd: () => true}),
      sessionLifecycle: new SessionLifecycle(5000),
      frames: new FramePipeline({}),
      viewerSet: new ViewerSet(),
      eventFiling: new FrigateEventFiling(),
      backfill: new BackfillState({
        name: cfg.name,
        priority: cfg.priority,
        holdMs: cfg.timers.holdMs,
        alwaysBackfill: false,
        backfillDownloads: true,
      }),
      hardwareTriggers: new HardwareTriggerLedger(),
      offline: new OfflineState(),
    });
    const summary = buildCameraStatusSummary(ctx, 20_000);
    assert.equal(summary.status, CAMERA_RUNTIME_STATUSES.DISCONNECTED);
    assert.equal(summary.offline, true);
    assert.equal(summary.offline_reason, 'unreachable (wake timed out)');
    assert.equal(summary.reachable, false);
  });

  it('covers debug HUD context/builder and frame markers', () => {
    // Verify: pure frame-marker and DebugHud context helpers behave deterministically.
    assert.equal(
      resolveFrameMarker({
        active: false,
        backfillPlayback: false,
        continuationWithPending: false,
        playedPastFirst: false,
      }),
      'S'
    );
    assert.equal(
      resolveFrameMarker({
        active: false,
        backfillPlayback: false,
        continuationWithPending: true,
        playedPastFirst: false,
      }),
      'B'
    );
    assert.equal(
      resolveFrameMarker({
        active: true,
        backfillPlayback: false,
        continuationWithPending: false,
        playedPastFirst: false,
      }),
      'L'
    );
    assert.equal(
      resolveFrameMarker({
        active: true,
        backfillPlayback: true,
        continuationWithPending: false,
        playedPastFirst: false,
      }),
      'FB'
    );
    assert.equal(
      resolveFrameMarker({
        active: true,
        backfillPlayback: true,
        continuationWithPending: false,
        playedPastFirst: true,
      }),
      'B'
    );

    const cfg = resolveCameraConfig({serial: 'SN0000000591', name: 'hud_cam', mode: 'rtsp'});
    const hudCtx = createCameraDebugHudContext(cfg, {
      sessionLifecycle: new SessionLifecycle(5000),
      session: new StreamSession({directRtsp: false, timers: cfg.timers, shouldLetEufyDecideEnd: () => true}),
      frames: new FramePipeline({now: 10_000}),
      radioGuard: new IdleRadioGuard({trackStuckSpotlight: false}),
      viewerSet: new ViewerSet(),
      telemetry: new Telemetry(cfg, '08:00', cfg.timers),
      backfill: new BackfillState({
        name: cfg.name,
        priority: cfg.priority,
        holdMs: cfg.timers.holdMs,
        alwaysBackfill: false,
        backfillDownloads: true,
      }),
      eventFiling: new FrigateEventFiling(),
    });
    const hud = buildCameraDebugHud(hudCtx, 10_500, {frameMarker: 'L', statusTitle: 'Live'});
    assert.equal(Object.isFrozen(hud), true);
    assert.equal(hud.rail.frameMarker, 'L');
    assert.equal(hud.rail.statusKind, 'live');
    assert.equal(hud.rows.length > 0, true);
  });

  it('creates FSM transition loggers for both TRACE_ENABLED=false and TRACE_ENABLED=true branches', async () => {
    // Verify: createFsmTransitionLoggers logs accepted/refused transitions with and without reason and emits
    // TRACE_EVENTS.FSM_TRANSITION records across session, decoder, and frigate_event callbacks when tracing is on.
    /** @type {Array<{ scope: unknown, msg: string }>} */
    const entries = [];
    const fakeLogger = {
      debug: (/** @type {unknown} */ scope, /** @type {string} */ msg) => {
        entries.push({scope, msg});
      },
    };
    const camScope = {name: 'fsm_log_cam', state: 'idle'};
    const loggers = createFsmTransitionLoggers(fakeLogger, camScope, 'fsm_log_cam');
    assert.equal(Object.isFrozen(loggers), true);
    loggers.sessionCallbacks.onTransition('idle', 'waking_rtsp', 'motion');
    loggers.sessionCallbacks.onRefused('idle', 'playing_backfill', '');
    loggers.decoderCallbacks.onDecoderTransition('detached', 'handshaking', 'spawn');
    loggers.decoderCallbacks.onDecoderRefused('detached', 'decoding', 'bad');
    loggers.onEventTransition('idle', 'queued', 'trigger');
    loggers.onEventRefused('idle', 'cooldown', '');
    assert.deepEqual(
      entries.map((e) => e.msg),
      [
        'session state: idle -> waking_rtsp (motion)',
        'refused session state: idle -> playing_backfill',
        'decoder state: detached -> handshaking (spawn)',
        'refused decoder state: detached -> decoding (bad)',
        'frigate event state: idle -> queued (trigger)',
        'refused frigate event state: idle -> cooldown',
      ]
    );

    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'summaries-fsm-trace-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        try {
          isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
            require('../../../../src/infra/trace')
          );
          const {createFsmTransitionLoggers: createTracedLoggers} =
            /** @type {typeof import('../../../../src/domain/camera/camera-summaries')} */ (
              require('../../../../src/domain/camera/camera-summaries')
            );
          await isolatedTrace.initTraceSession([{name: 'traced_cam', mode: 'rtsp'}], {
            traceDir,
            mode: 'adaptive',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          entries.length = 0;
          const tracedScope = {
            name: 'traced_cam',
            state: 'idle',
            traceCamId: 2,
            getSession: () => ({isActive: () => true, getId: () => 5}),
          };
          const tracedLoggers = createTracedLoggers(fakeLogger, tracedScope, 'traced_cam');
          tracedLoggers.sessionCallbacks.onTransition('idle', 'waking_rtsp', 'motion');
          tracedLoggers.sessionCallbacks.onRefused('waking_rtsp', 'playing_backfill', 'invalid');
          tracedLoggers.decoderCallbacks.onDecoderTransition('detached', 'handshaking', 'attached');
          tracedLoggers.decoderCallbacks.onDecoderRefused('detached', 'decoding', 'no handshake');
          tracedLoggers.onEventTransition('idle', 'queued', 'person');
          tracedLoggers.onEventRefused('idle', 'cooldown', 'not filed');

          // Also verify fallback traceScope = name when camScope is empty string
          const fallbackLoggers = createTracedLoggers(fakeLogger, '', 'traced_cam');
          fallbackLoggers.onEventTransition('queued', 'waiting_snapshot', 'ready');

          await isolatedTrace.closeTraceSession();
          isolatedTrace = null;

          assert.equal(entries.length, 7);
          const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
          const recordsOffset = 12 + ebtrBuf.readUInt32LE(8);
          let fsmCount = 0;
          for (let off = recordsOffset; off < ebtrBuf.length; off += 32) {
            if (ebtrBuf.readUInt16LE(off + 8) === TRACE_EVENTS.FSM_TRANSITION) {
              fsmCount += 1;
            }
          }
          assert.equal(fsmCount, 7);
        } finally {
          if (isolatedTrace) {
            await isolatedTrace.closeTraceSession();
          }
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });
});
