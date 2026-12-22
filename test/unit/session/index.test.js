// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for stream orchestrator facade re-exports, log levels, direct RTSP streaming,
 * and scheduled /api/wake disconnect rollback (src/session/index.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {flushAsync} = require('../../helpers/async');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {FRAME} = require('../../../src/infra/config');
const {log} = require('../../../src/infra/logger');
const {Camera} = require('../../../src/domain/camera');
const {handleDecodedRtspFrame} = require('../../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  fetchAllCameraTelemetry,
  isWsReady,
} = require('../../../src/adapters/eufy/eufy-ws');
const {syncFrigateMotionMasks} = require('../../../src/adapters/frigate');
const {pollViewers} = require('../../../src/adapters/go2rtc/viewers');
const {buildHealthPayload, canServeWakeRequest} = require('../../../src/api/http-server');
const {
  getActiveStationTransitionCount,
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  getMedia,
  getFrigate,
  isPlatformReady,
} = require('../../../src/session/context');
const {wakeCameraExternal, trigger, stop} = require('../../../src/session/wake');
const {arbitrate} = require('../../../src/session/arbitrator');
const {processBackfillQueue} = require('../../../src/session/backfill');
const {handleRtspStreamDropped} = require('../../../src/session/livestream-events');
const {onEvent} = require('../../../src/session/event-router');
const {
  runHousekeepingTick,
  startHousekeepingLoop,
  resetHousekeepingErrorState,
} = require('../../../src/session/housekeeping');
const orchestrator = require('../../../src/session');
const {
  OrchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorPorts,
  initOrchestrator,
} = require('../../../src/session');

installDefaultFetchStub();

afterEach(() => {
  resetOrchestratorContext();
  mock.timers.reset();
});

describe('Stream Orchestrator Facade & Lifecycle (src/session/index.js)', () => {
  it('re-exports the full orchestrator API from src/session/index.js with <=3 param wake.js', () => {
    // Verify wake.js takes <=3 params while stream-orchestrator.js exposes the full facade contract.
    assert.deepEqual(new OrchestratorContext().getCams(), []);
    assert.equal(trigger.length, 2);
    assert.equal(stop.length, 2);
    assert.equal(orchestrator.getActiveStationTransitionCount, getActiveStationTransitionCount);
    assert.equal(orchestrator.wakeCameraExternal, wakeCameraExternal);
    assert.equal(orchestrator.trigger, trigger);
    assert.equal(orchestrator.stop, stop);
    assert.equal(orchestrator.arbitrate, arbitrate);
    assert.equal(orchestrator.onEvent, onEvent);
    assert.equal(orchestrator.handleRtspStreamDropped, handleRtspStreamDropped);
    assert.equal(orchestrator.processBackfillQueue, processBackfillQueue);
    assert.equal(orchestrator.runHousekeepingTick, runHousekeepingTick);
    assert.equal(orchestrator.startHousekeepingLoop, startHousekeepingLoop);
    assert.equal(typeof orchestrator.waitForStationTransitions, 'function');
    assert.equal(typeof configureOrchestratorPorts, 'function');
    assert.equal(typeof resetHousekeepingErrorState, 'function');
    assert.equal(typeof orchestrator.startContinuousMove, 'function');
    assert.equal(typeof orchestrator.stopMove, 'function');
    assert.equal(typeof orchestrator.moveStep, 'function');
    assert.equal(typeof orchestrator.gotoPreset, 'function');
    assert.equal(typeof orchestrator.ptzHandlers, 'object');
    assert.equal(Object.isFrozen(orchestrator.ptzHandlers), true);
  });

  it('does not register the arbitrator on module load and registers it in initOrchestrator', () => {
    // Verify: requiring src/session performs zero arbitrator registration side effects;
    // initOrchestrator registers arbitrate as the baseline default restored by resetOrchestratorContext.
    const prevCtx = require('../../../src/session/context');
    const arbitratorPath = require.resolve('../../../src/session/arbitrator');
    /** @type {Array<number|undefined>} */
    const spyCalls = [];
    const spyArbitrate = (/** @type {number|undefined} */ now) => {
      spyCalls.push(now);
    };

    withModuleStubs({[arbitratorPath]: {arbitrate: spyArbitrate}}, () => {
      const freshCtx = require('../../../src/session/context');
      const freshSession = require('../../../src/session');
      assert.equal(freshCtx !== prevCtx, true);

      freshCtx.invokeArbitrate(101);
      assert.deepEqual(spyCalls, [], 'require(src/session) must not register arbitrator at module load');

      freshSession.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
      freshCtx.invokeArbitrate(202);
      assert.deepEqual(spyCalls, [202], 'initOrchestrator must register arbitrator');

      freshSession.resetOrchestratorContext();
      freshCtx.invokeArbitrate(303);
      assert.deepEqual(spyCalls, [202, 303], 'resetOrchestratorContext must restore registered default arbitrator');
    });
  });

  it('leaves platform and role ports null when initOrchestrator runs without explicit platform wiring', () => {
    // Verify: initOrchestrator configures optional {media, frigate} ports without auto-attaching defaultEufyWsPlatform.
    const directCam = new Camera({name: 'no_auto_port_direct', rtsp_url: 'rtsp://127.0.0.1:8554/direct'});
    const ports = buildRealSessionPorts();
    resetOrchestratorContext();
    initOrchestrator([directCam], new Map(), () => false, ports);
    assert.equal(getPlatform(), null);
    assert.equal(getStreamControl(), null);
    assert.equal(getRtspControl(), null);
    assert.equal(getRecordingSource(), null);
    assert.equal(getTelemetryControl(), null);
    assert.equal(getMedia(), ports.media);
    assert.equal(getFrigate(), ports.frigate);
    assert.equal(isPlatformReady(), false);
  });

  it('registers handleRtspStreamDropped on ports.media.bindRtspDropHandler once in initOrchestrator', (t) => {
    // Verify: initOrchestrator registers handleRtspStreamDropped through ports.media.bindRtspDropHandler once
    // after configuring ports, without calling src/media/decoder.setRtspDropHandler directly.
    const decoderMod = require('../../../src/media/decoder');
    const realSetDropSpy = t.mock.method(decoderMod, 'setRtspDropHandler', () => {});
    const indexPath = require.resolve('../../../src/session/index');
    const realPorts = buildRealSessionPorts();
    /** @type {Array<unknown>} */
    const registeredHandlers = [];
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      bindRtspDropHandler: (/** @type {(typeof handleRtspStreamDropped)|null} */ fn) => {
        registeredHandlers.push(fn);
      },
    });

    withModuleStubs(
      {},
      () => {
        const freshSession = /** @type {typeof import('../../../src/session')} */ (require('../../../src/session'));
        freshSession.resetOrchestratorContext();
        freshSession.initOrchestrator([], new Map(), () => false, {
          media: fakeMedia,
          frigate: realPorts.frigate,
        });
      },
      {unload: [indexPath]}
    );

    assert.deepEqual(registeredHandlers, [handleRtspStreamDropped]);
    assert.equal(realSetDropSpy.mock.callCount(), 0);
  });

  it(
    'keeps routine backfill polls, unchanged mask verification, secondary viewer joins, and ' +
      'initial stream-start chatter at debug while keeping limit stops at warn',
    async () => {
      // Verify: keeps routine backfill polls, unchanged mask verification, secondary viewer joins, and initial
      // stream-start chatter at debug while keeping limit stops at warn.
      const bfCam = new Camera({
        serial: 'T8161T9300000001',
        name: 'quiet_bf_cam',
        mode: 'backfill',
        station_serial: 'T8030P9300000001',
      });
      const liveCam = new Camera({
        serial: 'T8161T9300000002',
        name: 'quiet_live_cam',
        mode: 'p2p',
        station_serial: 'T8030P9300000002',
      });
      const coolCam = new Camera({
        serial: 'T8161T9300000003',
        name: 'quiet_cool_cam',
        mode: 'p2p',
        station_serial: 'T8030P9300000003',
      });
      const maskCam = new Camera({
        serial: 'T8161T9300000004',
        name: 'quiet_mask_cam',
        mode: 'rtsp',
        card_frigate_mask: true,
        card_position: 'bottom-left',
      });

      /** @type {string[]} */
      const warnings = [];
      /** @type {string[]} */
      const infos = [];
      /** @type {string[]} */
      const debugs = [];
      const origWarn = log.warn;
      const origInfo = log.info;
      const origDebug = log.debug;
      const origFetch = global.fetch;
      log.warn = (_s, ...a) => warnings.push(a.join(' '));
      log.info = (_s, ...a) => infos.push(a.join(' '));
      log.debug = (_s, ...a) => debugs.push(a.join(' '));

      try {
        initOrchestrator(
          [bfCam, liveCam, coolCam, maskCam],
          new Map([
            [bfCam.getSerial(), bfCam],
            [liveCam.getSerial(), liveCam],
            [coolCam.getSerial(), coolCam],
            [maskCam.getSerial(), maskCam],
          ]),
          () => false,
          buildRealSessionPorts()
        );
        configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

        // 1. Empty HomeBase DB query response logs at debug, not info
        onEvent({
          source: 'station',
          event: 'database query local',
          serialNumber: 'T8030P9300000001',
          returnCode: 0,
          data: [],
        });
        assert.equal(
          infos.some((m) => m.includes('received HomeBase')),
          false
        );
        assert.equal(
          debugs.some((m) => m.includes('received HomeBase')),
          true
        );

        // 2. Active session 'livestream started' logs at debug instead of duplicating WAKE at info,
        //    and bridge-view-limit SLEEP logs at warn
        liveCam.beginSession('p2p', Date.now(), true);
        onEvent({
          source: 'device',
          event: 'livestream started',
          serialNumber: liveCam.getSerial(),
        });
        assert.equal(
          infos.some((m) => m.includes('eufy livestream started')),
          false
        );
        assert.equal(
          debugs.some((m) => m.includes('eufy livestream started')),
          true
        );
        stop(liveCam, 'viewer hold cap reached', {preemptedByViewer: false, initiator: 'bridge-view-limit'});
        assert.equal(
          warnings.some((m) => m.includes('SLEEP') && m.includes('bridge-view-limit')),
          true,
          'bridge-view-limit SLEEP must log at warn level per logging docs'
        );

        // 3. Unchanged mask verification logs at debug, not info
        const poly = maskCam.getCard().computeMaskPolygon();
        global.fetch = /** @type {typeof fetch} */ (
          async (url) => {
            const u = String(url);
            if (u.includes('/api/config')) {
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return {
                      cameras: {
                        quiet_mask_cam: {
                          motion: {mask: {eufy_bridge_card: {enabled: true, coordinates: poly}}},
                          objects: {mask: {eufy_bridge_card: {enabled: true, coordinates: poly}}},
                        },
                      },
                    };
                  },
                })
              );
            }
            if (u.endsWith('/api/streams')) {
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return {
                      quiet_live_cam: {consumers: [{id: 'v-join', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
                      quiet_cool_cam: {consumers: [{id: 'v-cool', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
                    };
                  },
                })
              );
            }
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {consumers: []};
                },
              })
            );
          }
        );

        await syncFrigateMotionMasks([maskCam], {
          forceResync: true,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
        });
        assert.equal(
          infos.some((m) => m.includes('verified Frigate motion')),
          false
        );
        assert.equal(
          debugs.some((m) => m.includes('verified Frigate motion')),
          true
        );

        // 4. Secondary viewer join on active stream or viewer cooldown bounce logs at debug
        infos.length = 0;
        debugs.length = 0;
        liveCam.beginSession('p2p', Date.now(), true);
        const coolSleptAt = Date.now() - 500;
        coolCam.beginSession('p2p', coolSleptAt - 500, true);
        coolCam.endSession(coolSleptAt, {hadVideo: true, closedMode: 'p2p'});
        await pollViewers([liveCam], {
          isShuttingDown: () => false,
          fetchAllCameraTelemetry: () => {},
          stopCam: () => {},
          triggerCam: () => {},
          onPushFrame: () => {},
          onSeedOfflineSnapshots: () => {},
        });
        await pollViewers([coolCam], {
          isShuttingDown: () => false,
          fetchAllCameraTelemetry: () => {},
          stopCam: () => {},
          triggerCam: () => {},
          onPushFrame: () => {},
          onSeedOfflineSnapshots: () => {},
        });
        assert.equal(
          infos.some((m) => m.includes('joined while live')),
          false
        );
        assert.equal(
          debugs.some((m) => m.includes('joined while live')),
          true
        );
        assert.equal(
          infos.some((m) => m.includes('just went to sleep (cooldown)')),
          false
        );
        assert.equal(
          debugs.some((m) => m.includes('just went to sleep (cooldown)')),
          true
        );
      } finally {
        global.fetch = origFetch;
        log.warn = origWarn;
        log.info = origInfo;
        log.debug = origDebug;
        liveCam.pruneDisconnectedViewers(new Set(), 0);
        coolCam.pruneDisconnectedViewers(new Set(), 0);
        liveCam.clearPendingBackfill();
        coolCam.clearPendingBackfill();
        bfCam.clearPendingBackfill();
        stop(liveCam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        stop(bfCam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );

  it(
    'streams standalone direct rtsp_url cameras without eufy-security-ws RPCs, persists ' +
      'snapshots, and updates Disconnected/Asleep/Live cards across camera outages',
    async () => {
      // Verify direct rtsp_url orchestrator lifecycle connects directly via FFmpeg RTSP without
      // eufy-security-ws RPCs, ignores WS device events, and keeps snapshot encoder running when unreachable
      let fakeNow = 1900000000000;
      const origDateNow = Date.now;
      Date.now = () => fakeNow;

      const babyCam = new Camera(
        {
          serial: 'T8352P0000000001',
          name: 'baby_crib',
          title: 'Baby Crib Camera',
          mode: 'rtsp',
          rtsp_url: 'rtsp://127.0.0.1:1/live0',
        },
        {frame: Buffer.alloc(FRAME, 0x28), lastSeen: '19:00'}
      );
      const cams = [babyCam];
      const bySerial = new Map([[babyCam.getSerial(), babyCam]]);
      /** @type {string[]} */
      const wsSentCommands = [];
      /** @type {string[]} */
      const startedEncoderCams = [];
      let initialTelemetryCalled = 0;

      class NoOpWs {
        constructor() {
          this.readyState = 1;
          /** @type {Map<string, (...args: unknown[]) => unknown>} */
          this.handlers = new Map();
        }
        on(/** @type {string} */ ev, /** @type {(...args: unknown[]) => unknown} */ fn) {
          this.handlers.set(ev, fn);
        }
        send(/** @type {string} */ raw, /** @type {(() => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          wsSentCommands.push(msg.command);
          if (cb) cb();
        }
        close() {}
      }

      const realPorts = buildRealSessionPorts();
      try {
        initOrchestrator(cams, bySerial, () => false, {
          media: Object.freeze({
            ...realPorts.media,
            startRtspDecoder: () => {},
            stopDecoder: () => Promise.resolve(),
          }),
          frigate: realPorts.frigate,
        });
        configureEufyClientHooks({
          cams,
          bySerial,
          isShuttingDown: () => false,
          onDeviceOnlineResume: (cam) => startedEncoderCams.push(cam.getName()),
          onInitialTelemetryLoaded: () => {
            initialTelemetryCalled++;
          },
          WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
            /** @type {unknown} */ (NoOpWs)
          ),
        });

        // 0. connectWs starts the persistent RTSP encoder for direct rtsp_url cameras immediately
        // and triggers initial mask sync
        connectWs();
        configureEufyClientHooks({isShuttingDown: () => true});
        assert.deepEqual(
          startedEncoderCams,
          ['baby_crib'],
          'connectWs must start the outbound FFmpeg RTSP encoder for direct rtsp_url cameras at startup'
        );
        assert.equal(
          initialTelemetryCalled,
          1,
          'connectWs must trigger onInitialTelemetryLoaded mask sync when all cameras specify rtsp_url'
        );

        // 1. /healthz reports ok=true when all cameras specify rtsp_url even if WS is not
        // connected, and /api/wake target gating requires WS and excludes direct rtsp_url cameras
        const health = buildHealthPayload(false);
        assert.deepEqual(health, {ok: true});
        const eufyOnlyCam = new Camera({serial: 'T8161T0000000099', name: 'patio_eufy', mode: 'rtsp'});
        assert.equal(
          canServeWakeRequest([babyCam], false),
          false,
          '/api/wake targeting only direct rtsp_url cameras must not be treated as wakeable'
        );
        assert.equal(
          canServeWakeRequest([babyCam], true),
          false,
          '/api/wake targeting only direct rtsp_url cameras must remain non-wakeable even when WS is connected'
        );
        assert.equal(
          canServeWakeRequest([eufyOnlyCam], false),
          false,
          '/api/wake targeting a Eufy camera must be rejected when eufy-security-ws is ' +
            'disconnected even if another camera uses direct rtsp_url'
        );
        assert.equal(canServeWakeRequest([eufyOnlyCam], true), true);
        assert.equal(canServeWakeRequest([babyCam, eufyOnlyCam], true), true);

        // 2. fetchAllCameraTelemetry and onEvent ignore direct rtsp_url cameras even if serial is also configured
        startedEncoderCams.length = 0;
        await fetchAllCameraTelemetry(true);
        assert.equal(wsSentCommands.includes('device.get_properties'), false);
        onEvent({
          source: 'device',
          event: 'property changed',
          serialNumber: 'T8352P0000000001',
          name: 'battery',
          value: 50,
        });
        assert.equal(
          babyCam.getTelemetry().hasBatteryReading(),
          false,
          'Direct rtsp_url camera must ignore WS device events'
        );

        // 3. Housekeeping starts passive direct rtsp_url session without sending start_rtsp_livestream WS RPCs
        runHousekeepingTick(fakeNow);
        assert.equal(babyCam.isSessionActive(), true);
        assert.equal(babyCam.getActiveMode(), 'rtsp');
        assert.equal(wsSentCommands.includes('device.start_rtsp_livestream'), false);
        assert.equal(
          babyCam.handleStationDisconnected('ws_closed'),
          false,
          'eufy-security-ws disconnect must not abort an active direct rtsp_url stream'
        );

        // 4. First RTSP frame transitions to STREAMING_LIVE and updates lastFrame
        fakeNow += 1000;
        const liveFrame = Buffer.alloc(FRAME, 0x66);
        handleDecodedRtspFrame(babyCam, liveFrame, {now: fakeNow, sessionId: babyCam.getSession().getId()});
        assert.equal(babyCam.getStoredSessionState(), 'streaming_live');
        assert.equal(babyCam.hasServiceDisruption(), false);
        assert.equal(babyCam.getFrames().getLastFrame()?.[0], 0x66);

        // 5. Camera closes RTSP stream cleanly -> returns to sleep keeping Asleep card over new snapshot
        fakeNow += 15000;
        handleRtspStreamDropped(babyCam, 0, 'Server closed stream');
        assert.equal(babyCam.isSessionActive(), false);
        assert.equal(babyCam.hasServiceDisruption(), false);
        assert.equal(babyCam.isDeviceOffline(), false);

        // 6. Camera is powered off -> next probe fails with Connection refused -> marks
        // Disconnected card while keeping encoder running
        fakeNow += 6000;
        runHousekeepingTick(fakeNow);
        assert.equal(babyCam.isSessionActive(), true);
        fakeNow += 500;
        handleRtspStreamDropped(babyCam, 1, 'Connection refused');
        assert.equal(babyCam.isSessionActive(), false);
        assert.equal(babyCam.hasServiceDisruption(), true);
        assert.equal(babyCam.isDeviceOffline(), false);
      } finally {
        stop(babyCam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge'});
        Date.now = origDateNow;
      }
    }
  );

  it('rejects a scheduled /api/wake with a warning and rolls back pacing if WS drops before timer fires', async () => {
    // Verify: rejects a scheduled /api/wake with a warning and rolls back pacing if WS drops before timer fires.
    const stationSn = 'T8030P8888888888';
    const cam1 = new Camera({
      serial: 'T8161T8800000001',
      name: 'ws_drop_cam_1',
      title: 'WS Drop Camera 1',
      mode: 'rtsp',
      station_serial: stationSn,
    });
    const cam2 = new Camera({
      serial: 'T8161T8800000002',
      name: 'ws_drop_cam_2',
      title: 'WS Drop Camera 2',
      mode: 'rtsp',
      station_serial: stationSn,
    });
    const testCams = [cam1, cam2];
    const testBySerial = new Map([
      [cam1.getSerial(), cam1],
      [cam2.getSerial(), cam2],
    ]);

    class DropWs {
      constructor() {
        this.readyState = 1;
        /** @type {Map<string, (...args: unknown[]) => unknown>} */
        this.handlers = new Map();
        queueMicrotask(() => {
          const msgHandler = this.handlers.get('message');
          if (msgHandler) {
            msgHandler(JSON.stringify({type: 'version', maxSchemaVersion: 21}));
          }
        });
      }
      on(/** @type {string} */ ev, /** @type {(...args: unknown[]) => unknown} */ fn) {
        this.handlers.set(ev, fn);
      }
      send(/** @type {string} */ raw, /** @type {(() => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb();
        const msgHandler = this.handlers.get('message');
        if (!msgHandler) return;
        queueMicrotask(() => {
          if (msg.command === 'start_listening') {
            msgHandler(
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {
                  state: {
                    driver: {connected: true},
                    stations: [{serialNumber: stationSn, connected: true}],
                    devices: [
                      {serialNumber: cam1.getSerial(), state: 1},
                      {serialNumber: cam2.getSerial(), state: 1},
                    ],
                  },
                },
              })
            );
          } else {
            msgHandler(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          }
        });
      }
      close() {}
    }

    /** @type {DropWs|null} */
    let wsInst = null;
    /** @type {Array<{ scope: string, msg: string }>} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => {
      warnings.push({scope: String(scope), msg: args.join(' ')});
    };

    try {
      initOrchestrator(testCams, testBySerial, () => false, buildRealSessionPorts());
      configureEufyClientHooks({
        cams: testCams,
        bySerial: testBySerial,
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
        onWsClosedStop: () => {},
        WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (
            function MockDropWs() {
              wsInst = new DropWs();
              return wsInst;
            }
          )
        ),
      });
      connectWs();
      await flushAsync();
      assert.equal(isWsReady(), true);

      mock.timers.enable({apis: ['setTimeout']});
      cam1.getSession().getHold().recordMotionTrigger(100000);
      cam1.queueEventBackfill(100000, {eventName: 'motion detected', recordingActive: true});
      cam1.getBackfill().clearPending();
      cam1.recordMotionCleared(123456, {eventName: 'motion detected'});
      const schedRes = wakeCameraExternal(cam1, {
        durationMs: 30000,
        reason: 'porch sensor',
        createEvent: true,
        delayMs: 25,
      });
      assert.equal(schedRes.status, 'scheduled');

      // Disconnect Eufy WS before the scheduled wake timer fires
      configureEufyClientHooks({isShuttingDown: () => true});
      const activeDropWs = /** @type {DropWs|null} */ (wsInst);
      assert.ok(activeDropWs);
      const dropCloseFn = activeDropWs.handlers.get('close');
      assert.ok(dropCloseFn);
      dropCloseFn();
      assert.equal(isWsReady(), false);

      mock.timers.tick(25);
      await flushAsync();
      assert.ok(
        warnings.some((w) => w.msg.includes('eufy-security-ws disconnected')),
        'Must warn when scheduled /api/wake is aborted due to WS disconnect'
      );
      assert.equal(cam1.hasActiveHardwareTriggers(130000), false, 'Aborted wake must not mutate cam.motionClearedAt');
      assert.equal(cam1.isSessionActive(), false);
      assert.equal(cam1.getMotionUntil(), 0);
      assert.equal(cam1.hasPendingApiWakeTimer(), false);

      // Reconnect WS and verify stale pacing slot from aborted wake was rolled back for cam2
      configureEufyClientHooks({isShuttingDown: () => false});
      connectWs();
      await flushAsync();
      assert.equal(isWsReady(), true);
      const immediateRes = wakeCameraExternal(cam2, {
        durationMs: 30000,
        reason: 'immediate after recovery',
        createEvent: false,
      });
      assert.equal(immediateRes.status, 'waking', 'Aborted wake pacing slot must be rolled back for subsequent wakes');
      assert.equal(immediateRes.delay_ms, 0);
    } finally {
      log.warn = origWarn;
      configureEufyClientHooks({isShuttingDown: () => true});
      const cleanupDropWs = /** @type {DropWs|null} */ (wsInst);
      const cleanupClose = cleanupDropWs ? cleanupDropWs.handlers.get('close') : null;
      if (cleanupClose) {
        cleanupClose();
      }
      configureEufyClientHooks({
        isShuttingDown: () => false,
        onDeviceOnlineResume: () => {},
        onWsClosedStop: () => {},
      });
      for (const c of testCams) {
        c.clearApiWakeTimer();
        stop(c, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  });
});
