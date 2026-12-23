// Verify: Eufy RTSP/P2P livestream lifecycle, external wake adoption, mid-session RTSP re-wake, wedged-radio stop,
// and livestream packet handlers in src/session/livestream-events.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Eufy livestream lifecycle, external RTSP/P2P adoption, mid-session RTSP drop
 * re-wakes, wedged-radio stops, and livestream packet routing (src/session/livestream-events.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {withModuleStubs} = require('../../helpers/fresh-modules');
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
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {
  handleLivestreamStoppedEvent,
  forceStopWedgedP2pRadio,
  handleRtspStreamDropped,
  handleLivestreamVideoData,
  handleLivestreamAudioData,
  handleRtspLivestreamStarted,
  handleRtspLivestreamStopped,
  handleLivestreamStarted,
} = require('../../../src/session/livestream-events');
const {onEvent, clearStationReconnectTimers} = require('../../../src/session/event-router');
const orchestrator = require('../../../src/session');

describe('Eufy Livestream Event Handlers (src/session/livestream-events.js)', () => {
  afterEach(() => {
    resetFrigateClientHooks();
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('calls cam.shouldExtendFrigateEvent(now) without hardcoded LIVE_FPS on retrigger and RTSP drop', (t) => {
    // Verify: handleStreamStartedOrRetriggered and handleRtspStreamDropped delegate Frigate event extension checks
    // to cam.shouldExtendFrigateEvent(now) without passing a hardcoded LIVE_FPS override.
    const t0 = Date.now() - 10_000;
    const p2pCam = new Camera({
      serial: 'SN0000000932',
      name: 'retrigger_p2p_cam',
      mode: 'p2p',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000933',
      name: 'drop_rtsp_cam',
      mode: 'rtsp',
      use_rtsp: true,
      startup_snapshot: false,
    });
    const cams = [p2pCam, rtspCam];
    orchestrator.initOrchestrator(
      cams,
      new Map(cams.map((c) => [c.getSerial(), c])),
      () => false,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

    p2pCam.beginSession('p2p', t0, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam
      .getSession()
      .getHold()
      .setMotionUntil(Date.now() + 20_000);
    const p2pExtendSpy = t.mock.method(p2pCam, 'shouldExtendFrigateEvent');

    rtspCam.applyTelemetryProperties({rtspStream: true, rtspStreamUrl: 'rtsp://192.0.2.20/live0'}, false, t0);
    rtspCam.beginSession('rtsp', t0, false);
    rtspCam.getSession().setGotVideo(true);
    rtspCam
      .getSession()
      .getHold()
      .setMotionUntil(Date.now() + 25_000);
    rtspCam.confirmFrigateObjectDetected(Date.now());
    const rtspExtendSpy = t.mock.method(rtspCam, 'shouldExtendFrigateEvent');

    try {
      onEvent({source: 'device', event: 'livestream started', serialNumber: p2pCam.getSerial()});
      assert.equal(p2pExtendSpy.mock.callCount(), 1);
      assert.equal(p2pExtendSpy.mock.calls[0].arguments.length, 1);

      handleRtspStreamDropped(rtspCam, 1, 'connection reset');
      assert.equal(rtspExtendSpy.mock.callCount(), 1);
      assert.equal(rtspExtendSpy.mock.calls[0].arguments.length, 1);
    } finally {
      orchestrator.stop(p2pCam, 'cleanup', {initiator: 'bridge'});
      orchestrator.stop(rtspCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('logs rapid (<5s), repeated (>=2), and non-zero mid-session RTSP drops at INFO with rewakes=N', (t) => {
    // Verify: handleRtspStreamDropped captures isRapidRtspDrop before beginRtspRewake, includes rewakes=N, logs
    // first non-rapid code=0 drops at DEBUG, and elevates rapid (<5s), repeated (rewakes >= 2), or non-zero drops
    // to INFO.
    const t0 = 1_820_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cam = new Camera({
      serial: 'SN0000000936',
      name: 'rewake_log_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 90,
      end_early: false,
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

    /** @type {string[]} */
    const infos = [];
    /** @type {string[]} */
    const debugs = [];
    const origInfo = log.info;
    const origDebug = log.debug;
    log.info = (_scope, ...args) => infos.push(args.join(' '));
    log.debug = (_scope, ...args) => debugs.push(args.join(' '));

    try {
      // Case 1: Non-rapid (>=5s) 1st code=0 drop -> DEBUG with rewakes=1; 2nd non-rapid code=0 drop -> INFO rewakes=2
      cam.beginSession('rtsp', t0, true);
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t0 + 90_000);
      t.mock.timers.tick(1000);
      cam.markRtspFrameReceived(Date.now());

      t.mock.timers.tick(10_000);
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(
        debugs.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=1')),
        true,
        'Non-rapid 1st code=0 drop must log at DEBUG with rewakes=1'
      );
      assert.equal(
        infos.some((line) => line.includes('RTSP stream ended mid-session')),
        false,
        'isRapidRtspDrop must be evaluated before beginRtspRewake overwrites rtspRewakeStartedAt'
      );

      t.mock.timers.tick(2000);
      cam.markRtspFrameReceived(Date.now());
      t.mock.timers.tick(10_000);
      infos.length = 0;
      debugs.length = 0;
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(
        infos.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=2')),
        true,
        'Repeated (rewakes >= 2) code=0 drop must log at INFO with rewakes=2'
      );
      assert.equal(
        debugs.some((line) => line.includes('RTSP stream ended mid-session')),
        false
      );
      orchestrator.stop(cam, 'cleanup-1', {initiator: 'bridge'});

      // Case 2: Rapid (<5s) 1st code=0 drop -> INFO with rewakes=1
      t.mock.timers.tick(5000);
      const t1 = Date.now();
      cam.beginSession('rtsp', t1, true);
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t1 + 90_000);
      t.mock.timers.tick(1000);
      cam.markRtspFrameReceived(Date.now());
      t.mock.timers.tick(1500);
      infos.length = 0;
      debugs.length = 0;
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(
        infos.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=1')),
        true,
        'Rapid (<5s) code=0 drop must log at INFO with rewakes=1'
      );
      assert.equal(
        debugs.some((line) => line.includes('RTSP stream ended mid-session')),
        false
      );
      orchestrator.stop(cam, 'cleanup-2', {initiator: 'bridge'});

      // Case 3: Non-zero exit code (code=1) after >=5s -> INFO with rewakes=1
      t.mock.timers.tick(5000);
      const t2 = Date.now();
      cam.beginSession('rtsp', t2, true);
      cam
        .getSession()
        .getHold()
        .setMotionUntil(t2 + 90_000);
      t.mock.timers.tick(1000);
      cam.markRtspFrameReceived(Date.now());
      t.mock.timers.tick(10_000);
      infos.length = 0;
      debugs.length = 0;
      handleRtspStreamDropped(cam, 1, 'connection reset');
      assert.equal(
        infos.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=1')),
        true,
        'Non-zero mid-session RTSP drop must log at INFO with rewakes=1'
      );
    } finally {
      log.info = origInfo;
      log.debug = origDebug;
      orchestrator.stop(cam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('refuses external P2P adoption when a sibling occupies the station P2P slot', async () => {
    // Verify: tryAdoptExternalP2pWake refuses and logs WARN without sending a bogus stop_livestream when a sibling
    // holds live P2P or in-transfer backfill on the same HomeBase, allows adoption after transfer end / on other
    // stations / alongside RTSP, and preserves backfill-mode trigger-paired queueing.
    const t0 = Date.now() - 10_000;
    const cam1 = new Camera({
      serial: 'SN0000000941',
      name: 'hb1_occ_cam1',
      mode: 'p2p',
      station_serial: 'HB0000000940',
      startup_snapshot: false,
    });
    const cam2 = new Camera({
      serial: 'SN0000000942',
      name: 'hb1_occ_cam2',
      mode: 'p2p',
      station_serial: 'HB0000000940',
      startup_snapshot: false,
    });
    const bfCam = new Camera({
      serial: 'SN0000000943',
      name: 'hb1_occ_bf',
      mode: 'backfill',
      station_serial: 'HB0000000940',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000944',
      name: 'hb1_occ_rtsp',
      mode: 'rtsp',
      station_serial: 'HB0000000940',
      startup_snapshot: false,
    });
    const cams = [cam1, cam2, bfCam, rtspCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    /** @type {string[]} */
    const sentCommands = [];
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      const result =
        msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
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
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      // Sibling live P2P blocks external P2P adoption on cam2 and untriggered bfCam with WARN and 0 stop RPCs.
      sentCommands.length = 0;
      warns.length = 0;
      rtspCam.beginSession('rtsp', t0, true);
      cam1.beginSession('p2p', t0, true);

      onEvent({source: 'device', event: 'livestream started', serialNumber: cam2.getSerial()});
      assert.equal(cam2.isSessionActive(), false);
      assert.equal(
        warns.some((line) => line.includes('refusing external P2P wake adoption') && line.includes('hb1_occ_cam1')),
        true
      );
      assert.equal(sentCommands.includes('device.stop_livestream'), false);

      warns.length = 0;
      onEvent({source: 'device', event: 'livestream started', serialNumber: bfCam.getSerial()});
      assert.equal(bfCam.isSessionActive(), false);
      assert.equal(bfCam.hasPendingBackfill(), false);
      assert.equal(
        warns.some((line) => line.includes('refusing external P2P wake adoption')),
        true
      );

      // Triggered backfill-mode camera still queues/extends its BackfillJob without logging refusal.
      warns.length = 0;
      bfCam.queueEventBackfill(Date.now(), {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: true,
      });
      onEvent({source: 'device', event: 'livestream started', serialNumber: bfCam.getSerial()});
      assert.equal(bfCam.isSessionActive(), false);
      assert.equal(bfCam.hasPendingBackfill(), true);
      assert.equal(
        warns.some((line) => line.includes('refusing external P2P wake adoption')),
        false
      );

      // Sibling in-transfer backfill download blocks adoption; releasing tail allows adoption.
      cam1.endSession(t0 + 2000, {hadVideo: false, closedMode: 'p2p'});
      cam1.beginBackfillDownload(
        {
          storagePath: '/zx/occ.zxvideo',
          cipherId: 1,
          clipMs: 10_000,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        t0 + 3000
      );
      warns.length = 0;
      onEvent({source: 'device', event: 'livestream started', serialNumber: cam2.getSerial()});
      assert.equal(cam2.isSessionActive(), false);
      assert.equal(
        warns.some((line) => line.includes('refusing external P2P wake adoption') && line.includes('download')),
        true
      );

      cam1.markDownloadFinished(t0 + 4000);
      configureFrigateClientHooks({
        onPushFrame: () => {},
        onEventPending: () => {},
        onEventCreated: () => {},
      });
      onEvent({source: 'device', event: 'livestream started', serialNumber: cam2.getSerial()});
      assert.equal(cam2.isSessionActive(), true);
      assert.equal(cam2.getActiveMode(), 'p2p');
    } finally {
      log.warn = origWarn;
      clearStationReconnectTimers();
      orchestrator.stop(cam1, 'cleanup', {initiator: 'bridge'});
      orchestrator.stop(cam2, 'cleanup', {initiator: 'bridge'});
      orchestrator.stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      stopWsClient();
      resetFakeWebSocket();
    }
  });

  it('handles wedged radio, spotlight, unsolicited video, unexpected RTSP, and late start', async (t) => {
    // Verify: forceStopWedgedP2pRadio turns off stuck spotlight and stops wedged radio; unsolicited video sends
    // stopLiveStream; unexpected RTSP disables/stops RTSP and restarts P2P; late livestream started stops when
    // external adoption is rejected.
    const t0 = 1_900_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    /** @type {string[]} */
    const warns = [];
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });

    const cam = new Camera({
      serial: 'SN0000000978',
      name: 'guard_router_cam',
      mode: 'p2p',
      station_serial: 'HB0000000978',
      track_stuck_spotlight: true,
      startup_snapshot: false,
    });
    const bySerial = new Map([[cam.getSerial(), cam]]);

    /** @type {string[]} */
    const stopLiveReasons = [];
    let startLiveCalls = 0;
    /** @type {string[]} */
    const stopRtspReasons = [];
    /** @type {boolean[]} */
    const rtspEnabledValues = [];
    /** @type {boolean[]} */
    const spotlightValues = [];

    orchestrator.initOrchestrator([cam], bySerial, () => false, buildRealSessionPorts());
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
      streamControl: {
        startLiveStream: async () => {
          startLiveCalls += 1;
          return {ok: true};
        },
        stopLiveStream: async (_c, reason) => {
          stopLiveReasons.push(reason);
          return {ok: true};
        },
        prepareP2pRetry: async () => {},
      },
      rtspControl: {
        startRtspStream: async () => ({ok: true}),
        stopRtspStream: async (_c, reason) => {
          stopRtspReasons.push(reason);
          return {ok: true};
        },
        setRtspEnabled: async (_c, enabled) => {
          rtspEnabledValues.push(enabled);
          return {ok: true};
        },
        prepareRtspWake: async () => {},
        ensureRtspUrl: async () => {},
        refreshMissingRtspUrl: async () => {},
      },
      telemetryControl: {
        refreshCameraProperties: async () => {},
        refreshAllTelemetry: async () => {},
        setSpotlightEnabled: async (_c, enabled) => {
          spotlightValues.push(enabled);
          return {ok: true};
        },
        isTrackedPropertyEvent: (propName) => defaultEufyWsPlatform.isTrackedPropertyEvent(propName),
        applyDeviceProperties: (target, props, options) =>
          defaultEufyWsPlatform.applyDeviceProperties(target, props, options),
      },
    });

    // 1. forceStopWedgedP2pRadio with stuck spotlight past 130s grace.
    cam.getTelemetry().updateServiceHealth({wsConnected: true, stationConnected: true}, t0);
    cam.applyTelemetryProperties({state: 1, battery: 90, light: true, wifiRssi: -60}, false);
    cam.beginSession('p2p', t0, false);
    cam.endSession(t0 + 1000, {hadVideo: true, closedMode: 'p2p'});
    t.mock.timers.setTime(t0 + 140_000);
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'wifiRssi', value: -61});
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'wifiRssi', value: -62});
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'wifiRssi', value: -63});
    onEvent({source: 'device', event: 'property changed', serialNumber: cam.getSerial(), name: 'wifiRssi', value: -64});
    await flushAsync(6);
    assert.deepEqual(spotlightValues, [false]);
    assert.equal(cam.getTelemetry().isLightOn(), false);
    assert.equal(stopLiveReasons.includes('wedged-idle-radio'), true);
    assert.equal(
      warns.some((m) => m.includes('detected wedged-awake P2P radio while idle')),
      true
    );
    await orchestrator.waitForStationTransitions();

    // 2. Unsolicited video while inactive past 3s delay forces stopLiveStream('unsolicited-video').
    stopLiveReasons.length = 0;
    t.mock.timers.setTime(t0 + 150_000);
    onEvent({
      source: 'device',
      event: 'livestream video data',
      serialNumber: cam.getSerial(),
      buffer: {data: [0, 0, 0, 1]},
    });
    await flushAsync(4);
    assert.deepEqual(stopLiveReasons, ['unsolicited-video']);

    // 3. Unexpected 'rtsp livestream started' in P2P without video disables rtspStream, stops RTSP, restarts P2P.
    await orchestrator.waitForStationTransitions();
    rtspEnabledValues.length = 0;
    stopRtspReasons.length = 0;
    startLiveCalls = 0;
    cam.beginSession('p2p', t0 + 160_000, false);
    t.mock.timers.setTime(t0 + 161_000);
    onEvent({source: 'device', event: 'rtsp livestream started', serialNumber: cam.getSerial()});
    await flushAsync(8);
    assert.deepEqual(rtspEnabledValues, [false]);
    assert.deepEqual(stopRtspReasons, ['unexpected-rtsp']);
    assert.equal(startLiveCalls, 1);
    cam.endSession(t0 + 162_000, {hadVideo: false, closedMode: 'p2p'});

    // 4. Late 'livestream started' when inactive & external adoption rejected stops immediately.
    stopLiveReasons.length = 0;
    t.mock.timers.setTime(t0 + 170_000);
    t.mock.method(cam, 'canAdoptExternalWake', () => false);
    onEvent({source: 'device', event: 'livestream started', serialNumber: cam.getSerial()});
    await flushAsync(4);
    assert.deepEqual(stopLiveReasons, ['late-start']);
    assert.equal(
      warns.some((m) => m.includes('cause=eufy_late_start')),
      true
    );
  });

  it('routes livestream video/audio packet events through ports.media once with exact arguments', (t) => {
    // Verify: livestream packet handlers invoke getMedia().onVideo and getMedia().onAudio once with (cam, event)
    // and do not invoke src/media/decoder exports directly.
    const t0 = 1_920_000_000_000;
    const decoderMod = require('../../../src/media/decoder');
    const realOnVideoSpy = t.mock.method(decoderMod, 'onVideo', () => {});
    const realOnAudioSpy = t.mock.method(decoderMod, 'onAudio', () => {});
    const livestreamEventsPath = require.resolve('../../../src/session/livestream-events');
    const eventRouterPath = require.resolve('../../../src/session/event-router');
    const realPorts = buildRealSessionPorts();

    const liveCam = new Camera({
      serial: 'SN0000000981',
      name: 'pkt_port_live_cam',
      mode: 'p2p',
      station_serial: 'HB0000000980',
      startup_snapshot: false,
    });
    const cams = [liveCam];
    const bySerial = new Map([[liveCam.getSerial(), liveCam]]);

    /** @type {Array<{ cam: Camera, event: unknown, argCount: number }>} */
    const videoCalls = [];
    /** @type {Array<{ cam: Camera, event: unknown, argCount: number }>} */
    const audioCalls = [];
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      onVideo: function fakeOnVideo(/** @type {Camera} */ cam, /** @type {unknown} */ ev) {
        videoCalls.push({cam, event: ev, argCount: arguments.length});
      },
      onAudio: function fakeOnAudio(/** @type {Camera} */ cam, /** @type {unknown} */ ev) {
        audioCalls.push({cam, event: ev, argCount: arguments.length});
      },
    });

    const liveVideoEvent = {
      source: 'device',
      event: 'livestream video data',
      serialNumber: liveCam.getSerial(),
      buffer: {data: [0, 0, 0, 1, 0x41]},
      metadata: {videoCodec: 'H264', videoFPS: 15, videoWidth: 1280, videoHeight: 720},
    };
    const liveAudioEvent = {
      source: 'device',
      event: 'livestream audio data',
      serialNumber: liveCam.getSerial(),
      buffer: {data: [0xff, 0xf1]},
      metadata: {audioCodec: 'AAC'},
    };

    liveCam.beginSession('p2p', t0, true);

    try {
      withModuleStubs(
        {},
        () => {
          const freshRouter = /** @type {typeof import('../../../src/session/event-router')} */ (
            require('../../../src/session/event-router')
          );
          orchestrator.initOrchestrator(cams, bySerial, () => false, {
            media: fakeMedia,
            frigate: realPorts.frigate,
          });

          freshRouter.onEvent(liveVideoEvent);
          assert.equal(videoCalls.length, 1);
          assert.equal(videoCalls[0].cam, liveCam);
          assert.equal(videoCalls[0].event, liveVideoEvent);
          assert.equal(videoCalls[0].argCount, 2);

          freshRouter.onEvent(liveAudioEvent);
          assert.equal(audioCalls.length, 1);
          assert.equal(audioCalls[0].cam, liveCam);
          assert.equal(audioCalls[0].event, liveAudioEvent);
          assert.equal(audioCalls[0].argCount, 2);
        },
        {unload: [livestreamEventsPath, eventRouterPath]}
      );

      assert.equal(realOnVideoSpy.mock.callCount(), 0);
      assert.equal(realOnAudioSpy.mock.callCount(), 0);
    } finally {
      liveCam.endSession(t0 + 1000, {hadVideo: false, closedMode: 'p2p'});
    }
  });

  it('routes card rendering, encoder, decoder, and Frigate event calls through injected session ports', (t) => {
    // Verify: non-packet livestream and trigger transitions delegate renderCameraCards, pushFrameToEncoder,
    // resumeOfflineEncoder, startRtspDecoder, stopDecoder, and frigateEvent exclusively to injected ports.
    const t0 = 1_930_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cardRendererMod = require('../../../src/overlay/card-renderer');
    const encoderMod = require('../../../src/media/encoder');
    const decoderMod = require('../../../src/media/decoder');
    const frigateClientMod = require('../../../src/adapters/frigate/client');
    const realRenderSpy = t.mock.method(cardRendererMod, 'renderCameraCards', () => {});
    const realPushSpy = t.mock.method(encoderMod, 'pushFrameToEncoder', () => {});
    const realResumeSpy = t.mock.method(encoderMod, 'resumeOfflineEncoder', () => false);
    const realStartRtspDecSpy = t.mock.method(decoderMod, 'startRtspDecoder', () => {});
    const realStopDecSpy = t.mock.method(decoderMod, 'stopDecoder', async () => {});
    const realFrigateEventSpy = t.mock.method(frigateClientMod, 'frigateEvent', () => {});
    const livestreamEventsPath = require.resolve('../../../src/session/livestream-events');
    const eventRouterPath = require.resolve('../../../src/session/event-router');
    const realPorts = buildRealSessionPorts();

    const p2pCam = new Camera({
      serial: 'SN0000000983',
      name: 'port_ev_p2p',
      mode: 'p2p',
      station_serial: 'HB0000000983',
      end_early: false,
      startup_snapshot: false,
    });
    const bfCam = new Camera({
      serial: 'SN0000000984',
      name: 'port_ev_bf',
      mode: 'backfill',
      station_serial: 'HB0000000984',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000985',
      name: 'port_ev_rtsp',
      mode: 'rtsp',
      use_rtsp: true,
      hold_secs: 60,
      end_early: false,
      station_serial: 'HB0000000985',
      startup_snapshot: false,
    });
    const directCam = new Camera({
      name: 'port_ev_direct',
      rtsp_url: 'rtsp://127.0.0.1:8554/port_ev_direct',
      startup_snapshot: false,
    });
    const cams = [p2pCam, bfCam, rtspCam, directCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    /** @type {string[]} */
    const portCalls = [];
    let resumeResult = false;
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      renderCameraCards: (/** @type {Camera} */ cam) => {
        portCalls.push('render:' + cam.getName());
      },
      pushFrameToEncoder: (/** @type {Camera} */ cam) => {
        portCalls.push('push:' + cam.getName());
      },
      resumeOfflineEncoder: (/** @type {Camera} */ cam) => {
        portCalls.push('resume:' + cam.getName());
        return resumeResult;
      },
      startRtspDecoder: (/** @type {Camera} */ cam) => {
        portCalls.push('startRtspDec:' + cam.getName());
      },
      stopDecoder: async (/** @type {Camera} */ cam) => {
        portCalls.push('stopDec:' + cam.getName());
      },
    });
    const fakeFrigate = Object.freeze({
      ...realPorts.frigate,
      frigateEvent: (/** @type {Camera} */ cam, /** @type {string} */ label) => {
        portCalls.push('frigate:' + cam.getName() + ':' + label);
      },
    });

    rtspCam.updateDiscoveredRtspConfig('HB0000000985', 'rtsp://192.0.2.30/live0', true);

    try {
      withModuleStubs(
        {},
        () => {
          const freshLivestream = /** @type {typeof import('../../../src/session/livestream-events')} */ (
            require('../../../src/session/livestream-events')
          );
          const freshRouter = /** @type {typeof import('../../../src/session/event-router')} */ (
            require('../../../src/session/event-router')
          );
          orchestrator.initOrchestrator(cams, bySerial, () => false, {
            media: fakeMedia,
            frigate: fakeFrigate,
          });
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
          });

          // 1. Backfill-only trigger + RTSP/P2P idle events push busy card via port.
          freshRouter.onEvent({
            source: 'device',
            event: 'motion detected',
            serialNumber: bfCam.getSerial(),
            state: true,
          });
          freshRouter.onEvent({source: 'device', event: 'rtsp livestream started', serialNumber: bfCam.getSerial()});
          freshRouter.onEvent({source: 'device', event: 'livestream started', serialNumber: bfCam.getSerial()});
          assert.equal(portCalls.includes('push:port_ev_bf'), true);

          // 2. External P2P wake adoption + mid-stream retrigger + interrupted livestream stop + active trigger.
          t.mock.timers.setTime(t0 + 10_000);
          freshRouter.onEvent({source: 'device', event: 'livestream started', serialNumber: p2pCam.getSerial()});
          assert.equal(portCalls.includes('push:port_ev_p2p'), true);
          assert.equal(portCalls.includes('frigate:port_ev_p2p:motion detected'), true);

          p2pCam.getSession().setGotVideo(true);
          p2pCam.confirmFrigateObjectDetected(t0 + 18_000);
          t.mock.timers.setTime(t0 + 18_000);
          freshRouter.onEvent({source: 'device', event: 'livestream started', serialNumber: p2pCam.getSerial()});
          freshRouter.onEvent({
            source: 'device',
            event: 'person detected',
            serialNumber: p2pCam.getSerial(),
            state: true,
          });
          assert.equal(portCalls.includes('frigate:port_ev_p2p:person detected'), true);

          freshRouter.onEvent({source: 'device', event: 'livestream stopped', serialNumber: p2pCam.getSerial()});
          assert.equal(portCalls.includes('stopDec:port_ev_p2p'), true);
          p2pCam.endSession(t0 + 19_000, {hadVideo: true, closedMode: 'p2p'});

          // 3. External RTSP wake adoption + mid-session drop with recent start retry.
          t.mock.timers.setTime(t0 + 30_000);
          freshRouter.onEvent({source: 'device', event: 'rtsp livestream started', serialNumber: rtspCam.getSerial()});
          assert.equal(portCalls.includes('startRtspDec:port_ev_rtsp'), true);
          assert.equal(portCalls.includes('frigate:port_ev_rtsp:motion detected'), true);

          rtspCam.markRtspFrameReceived(t0 + 30_500);
          rtspCam.getSession().markRtspAttemptStart(t0 + 30_800);
          rtspCam.confirmFrigateObjectDetected(t0 + 31_000);
          portCalls.length = 0;
          t.mock.timers.setTime(t0 + 31_000);
          freshLivestream.handleRtspStreamDropped(rtspCam, 1, 'connection reset');
          assert.equal(portCalls.includes('stopDec:port_ev_rtsp'), true);
          assert.equal(portCalls.includes('render:port_ev_rtsp'), true);
          assert.equal(portCalls.includes('push:port_ev_rtsp'), true);
          t.mock.timers.tick(800);
          assert.equal(portCalls.includes('startRtspDec:port_ev_rtsp'), true);
          rtspCam.endSession(t0 + 32_000, {hadVideo: true, closedMode: 'rtsp'});

          // 4. Direct RTSP drop calls renderCameraCards, resumeOfflineEncoder, and pushFrameToEncoder via port.
          portCalls.length = 0;
          directCam.beginRtspDirectProbeSession(t0 + 40_000);
          t.mock.timers.setTime(t0 + 41_000);
          freshLivestream.handleRtspStreamDropped(directCam, 1, 'Connection refused');
          assert.equal(portCalls.includes('render:port_ev_direct'), true);
          assert.equal(portCalls.includes('resume:port_ev_direct'), true);
          assert.equal(portCalls.includes('push:port_ev_direct'), true);

          resumeResult = true;
          directCam.beginRtspDirectProbeSession(t0 + 47_000);
          t.mock.timers.setTime(t0 + 48_000);
          freshLivestream.handleRtspStreamDropped(directCam, 1, '404 Not Found');
          assert.equal(portCalls.filter((c) => c === 'resume:port_ev_direct').length, 2);
        },
        {unload: [livestreamEventsPath, eventRouterPath]}
      );

      assert.equal(realRenderSpy.mock.callCount(), 0);
      assert.equal(realPushSpy.mock.callCount(), 0);
      assert.equal(realResumeSpy.mock.callCount(), 0);
      assert.equal(realStartRtspDecSpy.mock.callCount(), 0);
      assert.equal(realStopDecSpy.mock.callCount(), 0);
      assert.equal(realFrigateEventSpy.mock.callCount(), 0);
    } finally {
      bfCam.clearPendingBackfill();
      p2pCam.clearPendingBackfill();
      rtspCam.clearPendingBackfill();
    }
  });

  it('covers livestream stop actions, RTSP drop endings, backfill isolation, and wedged-radio cleanup', async (t) => {
    // Verify: handleLivestreamStoppedEvent handles inactive/clean_end/interrupted/expired outcomes;
    // handleRtspStreamDropped ends non-rewaking sessions cleanly; handleRtspLivestreamStarted/Stopped cover
    // missing-URL refresh, capped retriggers, post-sleep guard, backfill playback, and duplicate unexpected RTSP;
    // packet handlers ignore backfill/stopping P2P; and forceStopWedgedP2pRadio clears in-flight state on rejection.
    const t0 = 1_940_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const p2pCam = new Camera({
      serial: 'SN0000000991',
      name: 'lse_p2p_cam',
      mode: 'p2p',
      hold_secs: 20,
      stream_max_secs: 20,
      end_early: true,
      station_serial: 'HB0000000990',
      startup_snapshot: false,
    });
    const rtspCam = new Camera({
      serial: 'SN0000000992',
      name: 'lse_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 20,
      stream_max_secs: 20,
      end_early: true,
      station_serial: 'HB0000000990',
      startup_snapshot: false,
    });
    const cams = [p2pCam, rtspCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    /** @type {string[]} */
    const debugs = [];
    /** @type {string[]} */
    const warns = [];
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });

    let refreshMissingUrlCalls = 0;
    let startLiveCalls = 0;
    let stopRtspCalls = 0;
    let stopLiveShouldReject = false;
    let videoHookCalls = 0;
    let audioHookCalls = 0;
    const realPorts = buildRealSessionPorts();
    orchestrator.initOrchestrator(cams, bySerial, () => false, {
      media: Object.freeze({
        ...realPorts.media,
        onVideo: () => {
          videoHookCalls += 1;
        },
        onAudio: () => {
          audioHookCalls += 1;
        },
        startRtspDecoder: () => {},
        stopDecoder: async () => {},
        pushFrameToEncoder: () => {},
        renderCameraCards: () => {},
      }),
      frigate: Object.freeze({
        ...realPorts.frigate,
        frigateEvent: () => {},
      }),
    });
    const configurePorts = (/** @type {boolean} */ withStreamControl) => {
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
        streamControl: withStreamControl
          ? {
              startLiveStream: async () => {
                startLiveCalls += 1;
                return {ok: true};
              },
              stopLiveStream: async () => {
                if (stopLiveShouldReject) {
                  throw new Error('stop rpc failed');
                }
                return {ok: true};
              },
              prepareP2pRetry: async () => {},
            }
          : null,
        rtspControl: {
          startRtspStream: async () => ({ok: true}),
          stopRtspStream: async () => {
            stopRtspCalls += 1;
            return {ok: true};
          },
          setRtspEnabled: async () => ({ok: true}),
          prepareRtspWake: async () => {},
          ensureRtspUrl: async () => {},
          refreshMissingRtspUrl: async () => {
            refreshMissingUrlCalls += 1;
          },
        },
      });
    };
    configurePorts(true);

    // 1. handleLivestreamStoppedEvent while inactive with pending backfill records motion cleared.
    p2pCam.queueEventBackfill(t0, {
      eventName: 'livestream started',
      personName: '',
      reason: 'livestream started',
      evPriority: 10,
      recordingActive: true,
    });
    t.mock.timers.setTime(t0 + 2000);
    handleLivestreamStoppedEvent(p2pCam);
    assert.equal(p2pCam.getSession().getHold().getMotionClearedAt(), t0 + 2000);
    p2pCam.clearPendingBackfill();

    // 2. handleLivestreamStoppedEvent clean_end vs expired outcomes.
    const t1 = t0 + 10_000;
    t.mock.timers.setTime(t1);
    p2pCam.applyMotionTrigger(t1, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
    p2pCam.beginSession('p2p', t1, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam.getSession().setFirstVideoAt(t1 + 500);
    p2pCam.recordMotionCleared(t1 + 12_000, {settleMs: 5000, minVideoMs: 10_000});
    t.mock.timers.setTime(t1 + 13_000);
    handleLivestreamStoppedEvent(p2pCam);
    assert.equal(p2pCam.isSessionActive(), false);
    await flushAsync(4);
    t.mock.timers.tick(300);
    await orchestrator.waitForStationTransitions();

    const t2 = t1 + 25_000;
    t.mock.timers.setTime(t2);
    p2pCam.beginSession('p2p', t2, true);
    p2pCam.getSession().setGotVideo(true);
    p2pCam
      .getSession()
      .getHold()
      .setMotionUntil(t2 + 5000);
    t.mock.timers.setTime(t2 + 6000);
    handleLivestreamStoppedEvent(p2pCam);
    assert.equal(p2pCam.isSessionActive(), false);
    await flushAsync(4);
    t.mock.timers.tick(300);
    await orchestrator.waitForStationTransitions();

    // 3. Post-sleep 3s guard ignores non-live RTSP/P2P started events, and stoppingP2p ignores stray video packets.
    const tGuard = Date.now();
    handleRtspLivestreamStarted(rtspCam);
    p2pCam.markP2pStopInFlight();
    handleLivestreamVideoData(p2pCam, {source: 'device', event: 'livestream video data'});
    p2pCam.clearP2pStopInFlight();
    t.mock.timers.setTime(tGuard + 500);
    handleLivestreamStarted(p2pCam);
    assert.equal(p2pCam.isSessionActive(), false);
    assert.equal(videoHookCalls, 0);

    // 4. Active RTSP handleRtspLivestreamStarted refreshes missing URL, handles capped mid-stream retrigger,
    //    and handleRtspStreamDropped stops cleanly when shouldRewakeRtspOnDrop is false.
    const t3 = Date.now() + 10_000;
    t.mock.timers.setTime(t3);
    rtspCam.applyMotionTrigger(t3, {reason: 'motion detected', ms: 20_000, initiator: 'eufy-event', evPriority: 10});
    rtspCam.beginRtspWakeSession(t3);
    handleRtspLivestreamStarted(rtspCam);
    assert.equal(refreshMissingUrlCalls, 1);

    rtspCam.updateDiscoveredRtspConfig('HB0000000990', 'rtsp://192.0.2.92/live0', true);
    rtspCam.markRtspFrameReceived(t3 + 500);
    debugs.length = 0;
    t.mock.timers.setTime(t3 + 18_000);
    handleRtspLivestreamStarted(rtspCam);
    assert.equal(
      debugs.some((m) => m.includes('eufy RTSP livestream re-triggered while active (holdRemaining=')),
      true
    );

    // Expired hold -> handleRtspLivestreamStopped drops without re-wake; custom reason also formats code/info.
    t.mock.timers.setTime(t3 + 25_000);
    handleRtspLivestreamStopped(rtspCam);
    assert.equal(rtspCam.isSessionActive(), false);
    await flushAsync(4);
    t.mock.timers.tick(300);
    await orchestrator.waitForStationTransitions();

    const t4 = Date.now() + 10_000;
    t.mock.timers.setTime(t4);
    rtspCam.beginRtspWakeSession(t4);
    t.mock.timers.setTime(t4 + 25_000);
    handleRtspStreamDropped(rtspCam, 1, 'tcp eof');
    assert.equal(rtspCam.isSessionActive(), false);
    await flushAsync(4);
    t.mock.timers.tick(300);
    await orchestrator.waitForStationTransitions();

    // Idle camera with pending backfill marks motion cleared on 'rtsp livestream stopped'.
    const t5 = Date.now() + 10_000;
    t.mock.timers.setTime(t5);
    rtspCam.queueEventBackfill(t5, {
      eventName: 'rtsp livestream started',
      personName: '',
      reason: 'rtsp livestream started',
      evPriority: 10,
      recordingActive: true,
    });
    handleRtspLivestreamStopped(rtspCam);
    assert.equal(rtspCam.getSession().getHold().getMotionClearedAt(), t5);
    rtspCam.clearPendingBackfill();

    // 5. Backfill playback ignores live video/audio/started and queues follow-on RTSP trigger; duplicate unexpected
    //    RTSP start in P2P session is ignored cleanly on second arrival.
    const t6 = t5 + 10_000;
    t.mock.timers.setTime(t6);
    p2pCam.beginBackfillDownload(
      {
        storagePath: '/zx/lse.zxvideo',
        cipherId: 1,
        clipMs: t6 - 5000,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      t6
    );
    handleLivestreamVideoData(p2pCam, {source: 'device', event: 'livestream video data'});
    handleLivestreamAudioData(p2pCam, {source: 'device', event: 'livestream audio data'});
    handleLivestreamStarted(p2pCam);
    handleRtspLivestreamStarted(p2pCam);
    assert.equal(videoHookCalls, 0);
    assert.equal(audioHookCalls, 0);
    assert.equal(p2pCam.hasPendingBackfill(), true);
    p2pCam.endSession(t6 + 1000, {hadVideo: false, closedMode: 'download'});
    p2pCam.clearPendingBackfill();

    const t7 = t6 + 10_000;
    t.mock.timers.setTime(t7);
    stopRtspCalls = 0;
    p2pCam.beginSession('p2p', t7, false);
    handleRtspLivestreamStarted(p2pCam);
    handleRtspLivestreamStarted(p2pCam);
    await flushAsync(4);
    assert.equal(stopRtspCalls, 1, 'Repeated unexpected RTSP in same P2P session must stop RTSP only once');
    assert.equal(
      debugs.some((m) => m.includes('ignoring RTSP livestream started event while in P2P/idle mode')),
      true
    );
    p2pCam.endSession(t7 + 1000, {hadVideo: false, closedMode: 'p2p'});

    // 6. forceStopWedgedP2pRadio handles null streamControl and clears in-flight state on stopLiveStream rejection.
    configurePorts(false);
    forceStopWedgedP2pRadio(p2pCam);
    assert.equal(p2pCam.isStoppingP2p(), false);

    configurePorts(true);
    stopLiveShouldReject = true;
    forceStopWedgedP2pRadio(p2pCam);
    assert.equal(p2pCam.isStoppingP2p(), true);
    await orchestrator.waitForStationTransitions();
    await flushAsync(4);
    assert.equal(p2pCam.isStoppingP2p(), false);
    assert.equal(startLiveCalls >= 0 && warns.length >= 1, true);
  });

  it('Verify D9: external P2P and RTSP wake adoption logs eufy-sdk and ha-eufy-sdk-bridge', () => {
    const {withModuleStubs} = require('../../helpers/fresh-modules');
    const configPath = require.resolve('../../../src/infra/config');
    const realConfig = require('../../../src/infra/config');
    const livestreamEventsPath = require.resolve('../../../src/session/livestream-events');
    const cameraPath = require.resolve('../../../src/domain/camera');
    const policiesPath = require.resolve('../../../src/domain/camera/camera-policies');
    /** @type {string[]} */
    const infos = [];
    const origInfo = log.info;
    log.info = (_scope, ...args) => infos.push(args.join(' '));
    try {
      withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: 'eufy-sdk'}),
          },
        },
        () => {
          const {Camera: FreshCamera} = require('../../../src/domain/camera');
          const freshEvents = require('../../../src/session/livestream-events');
          const p2pCam = new FreshCamera({serial: 'SN0000002201', name: 'sdk_ext_p2p', mode: 'p2p'});
          const rtspCam = new FreshCamera({serial: 'SN0000002202', name: 'sdk_ext_rtsp', mode: 'rtsp'});
          rtspCam.applyTelemetryProperties(
            {rtspStream: true, rtspStreamUrl: 'rtsp://127.0.0.1:554/live0'},
            false,
            1000
          );
          const stubPlatform = {
            isReady: () => true,
            isInitialTelemetryLoaded: () => true,
            isSettledForEvents: () => true,
            canRunStartupProbeNow: () => false,
            isCloudDriverOffline: () => false,
            noteActivity: () => {},
            recordWakeTimeout: async () => {},
            isConnectionRecycling: () => false,
            recoverConnection: async () => true,
            onCameraConnectivity: () => {},
            scheduleReconnect: () => {},
          };
          orchestrator.initOrchestrator(
            [p2pCam, rtspCam],
            new Map([
              [p2pCam.getSerial(), p2pCam],
              [rtspCam.getSerial(), rtspCam],
            ]),
            () => false,
            {
              ...buildRealSessionPorts(),
              eufyPlatform: stubPlatform,
              media: {
                ...buildRealSessionPorts().media,
                pushFrameToEncoder: () => {},
                startRtspDecoder: () => {},
              },
              frigate: {
                ...buildRealSessionPorts().frigate,
                frigateEvent: () => {},
              },
            }
          );

          freshEvents.handleLivestreamStarted(p2pCam);
          assert.equal(p2pCam.getWakeInitiator(), 'eufy-sdk');
          assert.equal(
            infos.some((m) => m.includes('initiator=eufy-sdk, reason="external P2P wake - ha-eufy-sdk-bridge"')),
            true
          );

          freshEvents.handleRtspLivestreamStarted(rtspCam);
          assert.equal(rtspCam.getWakeInitiator(), 'eufy-sdk');
          assert.equal(
            infos.some((m) => m.includes('initiator=eufy-sdk, reason="external RTSP wake - ha-eufy-sdk-bridge"')),
            true
          );
        },
        {unload: [livestreamEventsPath, cameraPath, policiesPath]}
      );
    } finally {
      log.info = origInfo;
    }
  });
});
