// Verify: Frozen Eufy device/station/driver event dispatch table, trigger routing, and property synchronization
// in src/session/event-router.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the frozen Eufy device/station/driver event dispatch table, trigger routing,
 * and property updates (src/session/event-router.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {Camera} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {log} = require('../../../src/infra/logger');
const {FakeWebSocket, resetFakeWebSocket} = require('../../helpers/service-mocks');
const {flushAsync} = require('../../helpers/async');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../../src/adapters/eufy/eufy-ws');
const {eufySession} = require('../../../src/adapters/eufy/eufy-ws/ws-transport');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {orchestratorContext} = require('../../../src/session/context');
const {handleRtspStreamDropped} = require('../../../src/session/livestream-events');
const {onEvent, clearStationReconnectTimers, DEVICE_EVENT_HANDLERS} = require('../../../src/session/event-router');
const orchestrator = require('../../../src/session');

describe('Eufy Device & Station Event Router (src/session/event-router.js)', () => {
  afterEach(() => {
    resetFrigateClientHooks();
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('exposes a frozen device event handler table in event-router.js', () => {
    // Verify event-router.js dispatches device events through a frozen lookup table and ignores unknown serials.
    assert.equal(Object.isFrozen(DEVICE_EVENT_HANDLERS), true);
    for (const key of [
      'livestream video data',
      'livestream audio data',
      'download video data',
      'download audio data',
      'download started',
      'download finished',
      'rtsp livestream started',
      'rtsp livestream stopped',
      'livestream started',
      'livestream stopped',
      'property changed',
    ]) {
      assert.equal(typeof DEVICE_EVENT_HANDLERS[key], 'function', 'missing handler for ' + key);
    }
    onEvent({source: 'device', event: 'motion detected', serialNumber: 'SN0000000999', state: true});
  });

  it('handles canonical driver/station connectivity transitions and ignores idle RTSP drops safely', () => {
    // Verify: onEvent applies canonical driver/station connect/disconnect events, ignores unknown sources, and
    // handleRtspStreamDropped is a no-op when IDLE.
    const cam = new Camera({
      serial: 'SN0000000931',
      name: 'idle_rtsp_drop_cam',
      mode: 'rtsp',
      station_serial: 'T8030P0000000930',
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

    try {
      onEvent({source: 'driver', event: 'disconnect'});
      assert.equal(eufySession.isCloudDriverOffline(), true);
      onEvent({source: 'driver', event: 'connect'});
      assert.equal(eufySession.isCloudDriverOffline(), false);

      onEvent({source: 'station', event: 'close', serialNumber: 'T8030P0000000930'});
      assert.equal(stations.get('T8030P0000000930').disconnected, true);
      onEvent({source: 'station', event: 'connect', serialNumber: 'T8030P0000000930'});
      assert.equal(stations.get('T8030P0000000930').disconnected, false);

      onEvent({source: 'unknown', event: 'ignored'});
      handleRtspStreamDropped(cam, 1, 'eof while idle');
      assert.equal(cam.isSessionActive(), false);
    } finally {
      clearStationReconnectTimers();
    }
  });

  it('isolates direct rtsp_url cameras from HomeBase station health and reconnect events', (t) => {
    // Verify: direct rtsp_url cameras sharing station_serial with Eufy cameras are excluded from
    // station disconnected, connection error, and connect event routing in mixed configs.
    const eufyCam = new Camera({
      serial: 'T8161T0000000020',
      name: 'eufy_p2p_cam',
      mode: 'p2p',
      station_serial: 'T8030P0000000001',
      startup_snapshot: false,
    });
    const directRtspCam = new Camera({
      name: 'direct_rtsp_cam',
      title: 'Direct RTSP Cam',
      rtsp_url: 'rtsp://admin:secret@192.168.1.50:554/live0',
      station_serial: 'T8030P0000000001',
      startup_snapshot: false,
    });
    const cams = [eufyCam, directRtspCam];
    orchestrator.initOrchestrator(
      cams,
      new Map(cams.map((c) => [c.getSerial(), c])),
      () => false,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

    directRtspCam.beginSession('rtsp', Date.now(), false);
    const directSessionId = directRtspCam.getSession().getId();
    const eufyHandleDisconnectSpy = t.mock.method(eufyCam, 'handleStationDisconnected');
    const eufyResetSyncSpy = t.mock.method(eufyCam, 'resetStationSyncFlags');
    const directHandleDisconnectSpy = t.mock.method(directRtspCam, 'handleStationDisconnected');
    const directResetSyncSpy = t.mock.method(directRtspCam, 'resetStationSyncFlags');
    const directStartAttemptSpy = t.mock.method(directRtspCam.getSession(), 'markRtspAttemptStart');

    try {
      // Verify isOnStation isolation before events
      assert.equal(eufyCam.isOnStation('T8030P0000000001'), true);
      assert.equal(directRtspCam.isOnStation('T8030P0000000001'), false);

      // 1. Station 'close' event: eufyCam gets handled, directRtspCam stays active and untouched
      onEvent({source: 'station', event: 'close', serialNumber: 'T8030P0000000001'});
      assert.equal(stations.get('T8030P0000000001').disconnected, true);
      assert.equal(eufyHandleDisconnectSpy.mock.callCount(), 1);
      assert.equal(directHandleDisconnectSpy.mock.callCount(), 0);
      assert.equal(directRtspCam.isSessionActive(), true);
      assert.equal(directRtspCam.getSession().getId(), directSessionId);

      // 2. Station 'connection error' event: same isolation
      onEvent({source: 'station', event: 'connection error', serialNumber: 'T8030P0000000001'});
      assert.equal(stations.get('T8030P0000000001').disconnected, true);
      assert.equal(eufyHandleDisconnectSpy.mock.callCount(), 2);
      assert.equal(directHandleDisconnectSpy.mock.callCount(), 0);
      assert.equal(directRtspCam.isSessionActive(), true);
      assert.equal(directRtspCam.getSession().getId(), directSessionId);

      // 3. Station 'connect' event: eufyCam resets sync flags, directRtspCam is not reset or restarted
      onEvent({source: 'station', event: 'connect', serialNumber: 'T8030P0000000001'});
      assert.equal(stations.get('T8030P0000000001').disconnected, false);
      assert.equal(eufyResetSyncSpy.mock.callCount(), 1);
      assert.equal(directResetSyncSpy.mock.callCount(), 0);
      assert.equal(directStartAttemptSpy.mock.callCount(), 0);
      assert.equal(directRtspCam.isSessionActive(), true);
      assert.equal(directRtspCam.getSession().getId(), directSessionId);
    } finally {
      clearStationReconnectTimers();
      orchestrator.stop(directRtspCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('deduplicates driver and push outage warnings and restores cloud polling on reconnect', async () => {
    // Verify: driver disconnect/connect and push disconnect/connect emit edge-triggered WARN/INFO logs,
    // toggle cloudDriverOffline, refresh telemetry on driver connect, and reset gates on context reset.
    const cam = new Camera({
      serial: 'SN0000000935',
      name: 'cloud_driver_cam',
      mode: 'p2p',
      station_serial: 'T8030P0000000935',
      startup_snapshot: false,
    });
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const infos = [];
    const origWarn = log.warn;
    const origInfo = log.info;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    log.info = (_scope, ...args) => infos.push(args.join(' '));

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : msg.command === 'device.get_properties'
            ? {properties: {battery: {value: 92}, state: {value: 1}}}
            : {connected: true};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      // Push connect without prior outage stays silent.
      warns.length = 0;
      infos.length = 0;
      onEvent({source: 'driver', event: 'push connect'});
      assert.equal(infos.length, 0, 'Initial push connect without prior outage must not log INFO');

      // Repeated driver & push disconnects emit exactly 1 WARN per outage episode.
      onEvent({source: 'driver', event: 'disconnect'});
      onEvent({source: 'driver', event: 'disconnect'});
      assert.equal(eufySession.isCloudDriverOffline(), true);
      assert.equal(
        warns.filter((w) => w.includes('cloud driver disconnected')).length,
        1,
        'Expected 1 WARN for repeated driver disconnect events'
      );

      onEvent({source: 'driver', event: 'push disconnect'});
      onEvent({source: 'driver', event: 'push disconnect'});
      assert.equal(
        warns.filter((w) => w.includes('push notification channel disconnected')).length,
        1,
        'Expected 1 WARN for repeated push disconnect events'
      );

      // Recovery clears gates, re-enables cloud driver, refreshes telemetry, and logs push recovery once.
      sentCommands.length = 0;
      infos.length = 0;
      onEvent({source: 'driver', event: 'connect'});
      await flushAsync(4);
      assert.equal(eufySession.isCloudDriverOffline(), false);
      assert.equal(
        infos.some((line) => line.includes('cloud driver connected')),
        true
      );
      assert.equal(sentCommands.includes('device.get_properties'), true);

      onEvent({source: 'driver', event: 'push connect'});
      onEvent({source: 'driver', event: 'push connect'});
      assert.equal(
        infos.filter((line) => line.includes('push notification channel reconnected')).length,
        1,
        'Expected 1 INFO for push recovery'
      );

      // Context reset re-arms both outage gates.
      onEvent({source: 'driver', event: 'disconnect'});
      onEvent({source: 'driver', event: 'push disconnect'});
      orchestrator.resetOrchestratorContext();
      orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      warns.length = 0;
      onEvent({source: 'driver', event: 'disconnect'});
      onEvent({source: 'driver', event: 'push disconnect'});
      assert.equal(warns.filter((w) => w.includes('cloud driver disconnected')).length, 1);
      assert.equal(warns.filter((w) => w.includes('push notification channel disconnected')).length, 1);
    } finally {
      log.warn = origWarn;
      log.info = origInfo;
      stopWsClient();
      resetFakeWebSocket();
    }
  });

  it('tracks station reconnect telemetry timers and cancels on connect, disconnect, and shutdown', async (t) => {
    // Verify: station connect replaces any prior reconnect telemetry timer, close/connection error cancels it,
    // onEvent during shutdown clears all pending timers, and clearStationReconnectTimers() clears cleanly.
    const t0 = 1_880_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    let shuttingDown = false;
    const cam1 = new Camera({
      serial: 'SN0000000951',
      name: 'reconnect_timer_hb1',
      mode: 'p2p',
      station_serial: 'HB0000000951',
      startup_snapshot: false,
    });
    const cam2 = new Camera({
      serial: 'SN0000000952',
      name: 'reconnect_timer_hb2',
      mode: 'p2p',
      station_serial: 'HB0000000952',
      startup_snapshot: false,
    });
    const cams = [cam1, cam2];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    let telemetryPolls = 0;
    FakeWebSocket.onSend = (sock, msg) => {
      if (msg.command === 'device.get_properties') {
        telemetryPolls += 1;
      }
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : msg.command === 'device.get_properties'
            ? {properties: {battery: {value: 90}, state: {value: 1}}}
            : {};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => shuttingDown, buildRealSessionPorts());
      orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: FakeWebSocket,
        isShuttingDown: () => shuttingDown,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);
      telemetryPolls = 0;

      // 1. Subsequent connect cancels first timer and reschedules 3s from the latest connect.
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      t.mock.timers.tick(1000);
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      t.mock.timers.tick(2500);
      await flushAsync(4);
      assert.equal(telemetryPolls, 0, 'First reconnect timer must have been canceled by second connect');

      t.mock.timers.tick(600);
      await flushAsync(4);
      assert.ok(telemetryPolls >= 1, 'Second reconnect timer must fire once at +3s');

      // 2. Station close cancels pending timer.
      telemetryPolls = 0;
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      t.mock.timers.tick(1000);
      onEvent({source: 'station', event: 'close', serialNumber: 'HB0000000951'});
      t.mock.timers.tick(3500);
      await flushAsync(4);
      assert.equal(telemetryPolls, 0, 'Station close must cancel pending reconnect telemetry timer');

      // 3. Shutdown via onEvent while isShuttingDown() is true clears pending timers across stations.
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000952'});
      shuttingDown = true;
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      shuttingDown = false;
      t.mock.timers.tick(4000);
      await flushAsync(4);
      assert.equal(telemetryPolls, 0, 'Shutdown must clear all pending reconnect telemetry timers');

      // 4. Direct clearStationReconnectTimers() and resetStationOrchestration() cancel pending timers cleanly.
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000952'});
      assert.equal(orchestratorContext.hasStationReconnectTimer('HB0000000952'), true);
      clearStationReconnectTimers();
      assert.equal(orchestratorContext.hasStationReconnectTimer('HB0000000952'), false);
      onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000951'});
      assert.equal(orchestratorContext.hasStationReconnectTimer('HB0000000951'), true);
      orchestratorContext.resetStationOrchestration();
      assert.equal(orchestratorContext.hasStationReconnectTimer('HB0000000951'), false);
      t.mock.timers.tick(4000);
      await flushAsync(4);
      assert.equal(telemetryPolls, 0);
    } finally {
      clearStationReconnectTimers();
      stopWsClient();
      resetFakeWebSocket();
    }
  });

  it('handles trigger state=false/backfill_only/during-backfill/active-live and device added events', (t) => {
    // Verify: handleTriggerEvent handles state=false (shorten vs evaluateAfterMotionCleared), backfill_only skip,
    // routing during active backfill playback, and active live Frigate event filing; 'device added' updates only
    // matching Eufy cameras.
    const t0 = 1_890_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    /** @type {string[]} */
    const infos = [];
    /** @type {string[]} */
    const debugs = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infos.push(String(msg));
    });
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });

    const p2pCam = new Camera({
      serial: 'SN0000000975',
      name: 'trig_p2p_cam',
      mode: 'p2p',
      station_serial: 'HB0000000975',
      startup_snapshot: false,
    });
    const bfCam = new Camera({
      serial: 'SN0000000976',
      name: 'trig_bf_cam',
      mode: 'backfill',
      station_serial: 'HB0000000975',
      startup_snapshot: false,
    });
    const directCam = new Camera({
      serial: 'SN0000000977',
      name: 'trig_direct_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/trig_direct',
      startup_snapshot: false,
    });
    const cams = [p2pCam, bfCam, directCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    orchestrator.initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: {
        isReady: () => true,
        isInitialTelemetryLoaded: () => true,
        isSettledForEvents: () => true,
        canRunStartupProbeNow: () => false,
        isCloudDriverOffline: () => false,
        noteActivity: () => {},
        recordWakeTimeout: async () => {},
        isConnectionRecycling: () => false,
        recoverConnection: async () => false,
        onCameraConnectivity: () => {},
        scheduleReconnect: () => {},
      },
      telemetryControl: defaultEufyWsPlatform,
    });

    // 1. 'device added' applies properties only to matching Eufy cameras.
    onEvent({
      event: 'device added',
      device: {serialNumber: p2pCam.getSerial(), battery: 77, state: 1},
    });
    assert.equal(p2pCam.toStatusSummary(t0).telemetry?.battery_pct, 77);
    onEvent({
      event: 'device added',
      device: {serialNumber: directCam.getSerial(), battery: 55, state: 1},
    });
    assert.notEqual(directCam.toStatusSummary(t0).telemetry?.battery_pct, 55);

    // 2. state=false during active motion shortens stream; state=false while idle evaluates backfill cleared.
    p2pCam.beginSession('p2p', t0, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam.applyMotionTrigger(t0, {reason: 'motion detected', ms: 60_000, initiator: 'eufy-event', evPriority: 10});
    t.mock.timers.setTime(t0 + 20_000);
    onEvent({source: 'device', event: 'motion detected', serialNumber: p2pCam.getSerial(), state: false});
    assert.equal(
      infos.some((m) => m.includes('eufy reported activity cleared (event="motion detected")')),
      true
    );
    orchestrator.stop(p2pCam, 'cleanup', {initiator: 'bridge'});

    t.mock.timers.setTime(t0 + 25_000);
    onEvent({source: 'device', event: 'motion detected', serialNumber: bfCam.getSerial(), state: false});
    assert.equal(debugs.length > 0 || infos.length > 0, true);

    // 3. state=true on backfill_only camera skips live wake and queues backfill.
    infos.length = 0;
    t.mock.timers.setTime(t0 + 30_000);
    onEvent({source: 'device', event: 'person detected', serialNumber: bfCam.getSerial(), state: true});
    assert.equal(bfCam.isSessionActive(), false);
    assert.equal(bfCam.hasPendingBackfill(), true);
    assert.equal(
      infos.some((m) => m.includes('backfill_only=true, skipping live wake')),
      true
    );
    bfCam.clearPendingBackfill();

    // 4. state=true during active backfill playback routes trigger while playback finishes.
    infos.length = 0;
    p2pCam.beginBackfillDownload(
      {
        storagePath: '/zx/bf_trig.zxvideo',
        cipherId: 1,
        clipMs: t0,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      t0 + 35_000
    );
    t.mock.timers.setTime(t0 + 36_000);
    onEvent({source: 'device', event: 'person detected', serialNumber: p2pCam.getSerial(), state: true});
    assert.equal(
      infos.some(
        (m) => m.includes('event trigger "person detected"') && m.includes('active backfill playback finishes')
      ),
      true
    );
    p2pCam.endSession(t0 + 37_000, {hadVideo: false, closedMode: 'download'});
    p2pCam.clearPendingBackfill();

    // 5. state=true during active live session files a Frigate event immediately.
    configureFrigateClientHooks({
      onPushFrame: () => {},
      onEventPending: () => {},
      onEventCreated: () => {},
    });
    const eventSpy = t.mock.method(p2pCam, 'tryUpgradeOrQueueFrigateEvent');
    p2pCam.beginSession('p2p', t0 + 40_000, true);
    p2pCam.getSession().setGotVideo(true);
    t.mock.timers.setTime(t0 + 41_000);
    onEvent({source: 'device', event: 'motion detected', serialNumber: p2pCam.getSerial(), state: true});
    assert.equal(eventSpy.mock.callCount() >= 1, true);
    orchestrator.stop(p2pCam, 'cleanup', {initiator: 'bridge'});
  });

  it('Verify: delegates event-routing helpers through telemetryControl and handles null or partial ports', (t) => {
    const t0 = 1_910_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    const cam = new Camera({
      serial: 'SN0000000979',
      name: 'port_router_cam',
      mode: 'backfill',
      station_serial: 'HB0000000979',
      startup_snapshot: false,
    });
    const basePlatform = {
      isReady: () => true,
      isInitialTelemetryLoaded: () => true,
      isSettledForEvents: () => true,
      canRunStartupProbeNow: () => false,
      isCloudDriverOffline: () => false,
      noteActivity: () => {},
      recordWakeTimeout: async () => {},
      isConnectionRecycling: () => false,
      recoverConnection: async () => false,
      onCameraConnectivity: () => {},
      scheduleReconnect: () => {},
    };
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    eufySession.setCloudDriverOffline(false);

    // 1. Null platform and telemetryControl are safe no-ops across all 6 helper sites.
    orchestrator.configureOrchestratorPorts({eufyPlatform: null, telemetryControl: null});
    assert.doesNotThrow(() =>
      onEvent({event: 'device added', device: {serialNumber: cam.getSerial(), battery: 61, state: 1}})
    );
    assert.doesNotThrow(() =>
      onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'battery', value: 62})
    );
    assert.doesNotThrow(() =>
      onEvent({
        source: 'device',
        event: 'property changed',
        serialNumber: cam.getSerial(),
        name: 'motionDetected',
        value: true,
      })
    );
    assert.doesNotThrow(() => onEvent({source: 'driver', event: 'disconnect'}));
    assert.doesNotThrow(() => onEvent({source: 'driver', event: 'connect'}));
    assert.doesNotThrow(() =>
      onEvent({
        source: 'device',
        event: 'identity person detected',
        serialNumber: cam.getSerial(),
        state: true,
        person: 'Bob',
      })
    );
    assert.equal(cam.getTelemetry().hasBatteryReading(), false);
    assert.equal(eufySession.isCloudDriverOffline(), false);

    // 2. Partial telemetryControl lacking optional event-routing methods stays safe.
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: basePlatform,
      telemetryControl: {
        refreshCameraProperties: async () => {},
        refreshAllTelemetry: async () => {},
      },
    });
    assert.doesNotThrow(() =>
      onEvent({event: 'device added', device: {serialNumber: cam.getSerial(), battery: 63, state: 1}})
    );
    assert.doesNotThrow(() =>
      onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'battery', value: 64})
    );
    assert.doesNotThrow(() => onEvent({source: 'driver', event: 'disconnect'}));
    assert.doesNotThrow(() => onEvent({source: 'driver', event: 'connect'}));
    assert.equal(cam.getTelemetry().hasBatteryReading(), false);
    assert.equal(eufySession.isCloudDriverOffline(), false);

    // 3. Full telemetryControl receives all 6 event-routing helper calls with exact arguments.
    /** @type {string[]} */
    const trackedCalls = [];
    /** @type {string[]} */
    const resolvedCalls = [];
    /** @type {Array<{props: Record<string, unknown>, options: unknown}>} */
    const applyCalls = [];
    /** @type {Array<Record<string, unknown>>} */
    const personCalls = [];
    let disconnectCalls = 0;
    let connectCalls = 0;
    let refreshAllCalls = 0;

    orchestrator.configureOrchestratorPorts({
      eufyPlatform: basePlatform,
      telemetryControl: {
        refreshCameraProperties: async () => {},
        refreshAllTelemetry: async () => {
          refreshAllCalls += 1;
        },
        isTrackedPropertyEvent: (propName) => {
          trackedCalls.push(propName);
          return propName === 'battery';
        },
        resolvePropertyTriggerEvent: (propName) => {
          resolvedCalls.push(propName);
          return propName === 'motionDetected' ? 'motion detected' : '';
        },
        applyDeviceProperties: (_c, props, options) => {
          applyCalls.push({props, options});
        },
        noteCloudDriverDisconnected: () => {
          disconnectCalls += 1;
        },
        noteCloudDriverConnected: () => {
          connectCalls += 1;
        },
        extractRecognizedPerson: (ev) => {
          personCalls.push(ev);
          return ev.person === 'Bob' ? 'Bob' : '';
        },
      },
    });

    onEvent({event: 'device added', device: {serialNumber: cam.getSerial(), battery: 88, state: 1}});
    assert.deepEqual(applyCalls, [{props: {serialNumber: cam.getSerial(), battery: 88, state: 1}, options: undefined}]);

    applyCalls.length = 0;
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'battery', value: 87});
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'untracked', value: 1});
    assert.deepEqual(trackedCalls, ['battery', 'untracked']);
    assert.deepEqual(applyCalls, [{props: {battery: 87}, options: {allowCardRebuild: false, fullSync: false}}]);

    onEvent({
      source: 'device',
      event: 'property changed',
      serialNumber: cam.getSerial(),
      name: 'motionDetected',
      value: true,
    });
    assert.deepEqual(resolvedCalls, ['battery', 'untracked', 'motionDetected']);
    assert.equal(cam.hasPendingBackfill(), true);
    cam.clearPendingBackfill();

    onEvent({
      source: 'device',
      event: 'identity person detected',
      serialNumber: cam.getSerial(),
      state: true,
      person: 'Bob',
    });
    assert.equal(personCalls.length, 2);
    assert.equal(personCalls[1].person, 'Bob');
    assert.equal(cam.getBackfill().getReason(), 'identity person detected (Bob)');
    cam.clearPendingBackfill();

    onEvent({source: 'driver', event: 'disconnect'});
    onEvent({source: 'driver', event: 'connect'});
    assert.equal(disconnectCalls, 1);
    assert.equal(connectCalls, 1);
    assert.equal(refreshAllCalls, 1);
    assert.equal(eufySession.isCloudDriverOffline(), false);
  });

  it(
    'ignores station close during recycle, stops active cameras on disconnect, resumes RTSP on connect, ' +
      'and suppresses duplicate triggers',
    async (t) => {
      // Verify: handleStationEvent skips disconnect/RTSP-resume while platform.isConnectionRecycling is true,
      // stops active station cameras on unrecycled disconnect, restarts unestablished RTSP wakes on connect,
      // routes database query station events, and ignores duplicate triggers and unknown driver/station events.
      const t0 = 1_950_000_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

      const rtspCam = new Camera({
        serial: 'SN0000000988',
        name: 'router_station_rtsp',
        mode: 'rtsp',
        station_serial: 'HB0000000988',
        startup_snapshot: false,
      });
      let recycling = true;
      let startRtspCalls = 0;
      let parsedQueryEvents = 0;

      orchestrator.initOrchestrator(
        [rtspCam],
        new Map([[rtspCam.getSerial(), rtspCam]]),
        () => false,
        buildRealSessionPorts()
      );
      orchestrator.configureOrchestratorPorts({
        eufyPlatform: {
          isReady: () => true,
          isInitialTelemetryLoaded: () => true,
          isSettledForEvents: () => true,
          canRunStartupProbeNow: () => false,
          isCloudDriverOffline: () => false,
          noteActivity: () => {},
          recordWakeTimeout: async () => {},
          isConnectionRecycling: () => recycling,
          recoverConnection: async () => false,
          onCameraConnectivity: () => {},
          scheduleReconnect: () => {},
        },
        rtspControl: {
          startRtspStream: async () => {
            startRtspCalls += 1;
            return {ok: true};
          },
          stopRtspStream: async () => ({ok: true}),
          setRtspEnabled: async () => ({ok: true}),
          prepareRtspWake: async () => {},
          ensureRtspUrl: async () => {},
          refreshMissingRtspUrl: async () => {},
        },
        recordingSource: {
          queryRecordings: async () => ({ok: true}),
          startDownload: async () => ({ok: true}),
          cancelDownload: async () => ({ok: true}),
          parseDatabaseQueryEvent: () => {
            parsedQueryEvents += 1;
            return Object.freeze({eventLog: 'query parsed', matches: Object.freeze([])});
          },
        },
      });

      try {
        // 1. Active RTSP camera stays active when station 'close' arrives during recycle, and 'connect' skips re-start.
        rtspCam.beginRtspWakeSession(t0);
        onEvent({source: 'station', event: 'close', serialNumber: 'HB0000000988'});
        assert.equal(rtspCam.isSessionActive(), true);
        onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000988'});
        await flushAsync(4);
        assert.equal(startRtspCalls, 0);

        // 2. When not recycling, station 'connect' resumes unestablished RTSP wake, and 'close' stops active session.
        recycling = false;
        onEvent({source: 'station', event: 'connect', serialNumber: 'HB0000000988'});
        await flushAsync(6);
        assert.equal(startRtspCalls, 1);

        onEvent({source: 'station', event: 'close', serialNumber: 'HB0000000988'});
        assert.equal(rtspCam.isSessionActive(), false);
        onEvent({source: 'station', event: 'close', serialNumber: 'HB0000009999'});

        // 3. Station database query event routes to backfill query parser; unknown station/driver events no-op.
        onEvent({source: 'station', event: 'database query latest', serialNumber: 'HB0000000988', returnCode: 0});
        onEvent({source: 'station', event: 'other station event', serialNumber: 'HB0000000988'});
        onEvent({source: 'driver', event: 'other driver event'});
        assert.equal(parsedQueryEvents, 1);

        // 4. Duplicate hardware trigger start within dedup window is suppressed.
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        onEvent({source: 'device', event: 'motion detected', serialNumber: rtspCam.getSerial(), state: true});
        const queueSpy = t.mock.method(rtspCam, 'queueEventBackfill');
        onEvent({source: 'device', event: 'motion detected', serialNumber: rtspCam.getSerial(), state: true});
        assert.equal(queueSpy.mock.callCount(), 0);
        rtspCam.clearPendingBackfill();
      } finally {
        clearStationReconnectTimers();
        orchestrator.stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      }
    }
  );
});
