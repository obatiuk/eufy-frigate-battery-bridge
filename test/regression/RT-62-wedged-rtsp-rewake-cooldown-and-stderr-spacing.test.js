// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-62: Wedged HomeBase RTSP Re-Wake, Stuck Waking State & FFmpeg Status Spacing
 * (docs/regression/RT-62-wedged-rtsp-rewake-cooldown-and-stderr-spacing.md).
 */
'use strict';

const EventEmitter = require('node:events');
const {beforeEach, afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {extractFfmpegStderrLines} = require('../../src/infra/logger');
const {Camera, SESSION_STATES} = require('../../src/domain/camera');
const {stations} = require('../../src/domain/station');
const {StreamSession} = require('../../src/domain/camera/stream-session');
const {FfmpegArgsBuilder} = require('../../src/infra/ffmpeg-args');
const {configureEncoderHooks, stopEncoder} = require('../../src/media/encoder');
const {configureDecoderHooks, startRtspDecoder} = require('../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
  setCameraProperty,
} = require('../../src/adapters/eufy/eufy-ws');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  onEvent,
  trigger,
  runHousekeepingTick,
  stop,
} = require('../../src/session');

installDefaultFetchStub();

const createFakeEncoderSpawn = () =>
  /** @type {typeof import('node:child_process').spawn} */ (
    /** @type {unknown} */ (
      () => {
        const stdin = Object.assign(new EventEmitter(), {
          writable: true,
          write: () => true,
          end() {},
        });
        return Object.assign(new EventEmitter(), {
          pid: 9500,
          exitCode: /** @type {number|null} */ (null),
          signalCode: /** @type {NodeJS.Signals|null} */ (null),
          stdin,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdio: [stdin, new EventEmitter(), new EventEmitter(), stdin],
          kill() {
            this.exitCode = 0;
          },
        });
      }
    )
  );

beforeEach(() => {
  configureFrigateClientHooks({
    onPushFrame: () => {},
    onEventPending: () => {},
    onEventCreated: () => {},
  });
});

afterEach(() => {
  resetFrigateClientHooks();
  mock.timers.reset();
  configureEncoderHooks({spawn: null});
  configureDecoderHooks({spawn: null});
});

describe('RT-62: Wedged HomeBase RTSP Re-Wake, Stuck Waking State & FFmpeg Status Spacing', () => {
  it('RT-62: transitions WAKING_RTSP and WAKING_P2P sessions with prior video into COOLDOWN -> IDLE', () => {
    // Regression RT-62: when an RTSP stream decoded video, dropped mid-session into WAKING_RTSP, and timed out,
    // endSession() tried transitioning WAKING_RTSP -> COOLDOWN, which ALLOWED_SESSION_TRANSITIONS refused, leaving
    // the camera permanently stuck in WAKING_RTSP after SLEEP.
    /** @type {string[]} */
    const refused = [];
    const origDebug = console.log;
    const {initLogger} = require('../../src/infra/logger');
    initLogger('debug');
    console.log = (/** @type {unknown} */ line) => {
      const text = String(line);
      if (text.includes('refused session state:')) {
        refused.push(text);
      }
    };

    try {
      const t0 = 1_000_000;
      const rtspCam = new Camera({
        serial: 'SN0000000621',
        name: 'garage_camera',
        mode: 'backfill',
        station_serial: 'HB0000000620',
      });
      rtspCam.updateDiscoveredRtspConfig('HB0000000620', 'rtsp://192.0.2.10/live0', true);

      rtspCam.beginSession('rtsp', t0, true);
      assert.equal(rtspCam.getStoredSessionState(), SESSION_STATES.WAKING_RTSP);
      rtspCam.markRtspFrameReceived(t0 + 9400);
      assert.equal(rtspCam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);

      rtspCam.beginRtspRewake(t0 + 16000, 20000);
      assert.equal(rtspCam.getStoredSessionState(), SESSION_STATES.WAKING_RTSP);

      rtspCam.terminateSession(t0 + 44000, 'HomeBase RTSP stream yielded no video after 25s (2 retries)', {
        preemptedByViewer: false,
        initiator: 'error/rtsp-wake-timeout',
      });
      assert.deepEqual(refused, [], 'WAKING_RTSP -> COOLDOWN must not be refused when prior session video existed');
      assert.equal(
        rtspCam.getStoredSessionState(),
        SESSION_STATES.COOLDOWN,
        'Re-waking RTSP session with prior video must enter COOLDOWN instead of staying stuck in WAKING_RTSP'
      );
      assert.equal(rtspCam.advanceSessionCooldown(t0 + 50000), SESSION_STATES.IDLE);
      assert.equal(rtspCam.getStoredSessionState(), SESSION_STATES.IDLE);

      const p2pCam = new Camera({
        serial: 'SN0000000622',
        name: 'front_doorbell',
        mode: 'backfill',
        station_serial: 'HB0000000620',
      });
      p2pCam.beginSession('p2p', t0, true);
      p2pCam.markP2pVideoPacketReceived(t0 + 500);
      assert.equal(p2pCam.getStoredSessionState(), SESSION_STATES.WAKING_P2P);
      p2pCam.endSession(t0 + 9000, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'});
      assert.deepEqual(refused, [], 'WAKING_P2P -> COOLDOWN must not be refused when P2P packets arrived pre-decode');
      assert.equal(p2pCam.getStoredSessionState(), SESSION_STATES.COOLDOWN);
      assert.equal(p2pCam.advanceSessionCooldown(t0 + 15000), SESSION_STATES.IDLE);
    } finally {
      console.log = origDebug;
      initLogger('error');
    }
  });

  it(
    'RT-62: resets wedged HomeBase RTSP mounts on retry and timeout even when rtspStreamUrl is populated ' +
      'without letting echoed rtsp livestream started mask unresponsive wakes',
    async (t) => {
      // Regression RT-62: when HomeBase /live0 wedged open (populated rtspStreamUrl, 0 RTP packets, immediate echoed
      // 'rtsp livestream started' on start_rtsp_livestream), prepareRtspWakeAttempt skipped rtspStream false->true
      // toggling both during mid-session re-wakes (gotVideo===true) and on cold wakes with a non-empty rtspUrl, and
      // handleRtspLivestreamStarted marked heardFromDevice=true on HomeBase's 0ms RPC echo.
      let fakeNow = 1_760_500_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const garageCam = new Camera({
        serial: 'SN0000000623',
        name: 'garage_camera',
        mode: 'backfill',
        station_serial: 'HB0000000625',
      });
      garageCam.applyTelemetryProperties(
        {
          stationSerialNumber: 'HB0000000625',
          rtspStream: true,
          rtspStreamUrl: 'rtsp://192.0.2.10/live0',
          state: 1,
          battery: 100,
          wifiRssi: -71,
        },
        false,
        fakeNow
      );
      garageCam.setRtspPropertyChecked(true);
      const cams = [garageCam];
      const bySerial = new Map([[garageCam.getSerial(), garageCam]]);

      /** @type {string[]} */
      const sentCommands = [];
      /** @type {string[]} */
      const setPropCalls = [];
      let currentRtspUrl = 'rtsp://192.0.2.10/live0';
      let sawToggleFalse = false;
      /** @type {WedgedRtspWs[]} */
      const wsInstances = [];

      class WedgedRtspWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          sentCommands.push(msg.command);
          if (msg.command === 'device.set_property') {
            setPropCalls.push(msg.name + '=' + msg.value);
            if (msg.name === 'rtspStream' && msg.value === false) {
              sawToggleFalse = true;
            } else if (msg.name === 'rtspStream' && msg.value === true && sawToggleFalse) {
              currentRtspUrl = 'rtsp://viewer:secret@192.0.2.10/live0';
            }
          }
          if (cb) cb(null);
          queueMicrotask(() => {
            if (msg.command === 'start_listening') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    state: {
                      driver: {connected: true},
                      stations: [{serialNumber: 'HB0000000625', connected: true}],
                      devices: [],
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'station.is_connected') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {serialNumber: msg.serialNumber, connected: true},
                })
              );
              return;
            }
            if (msg.command === 'device.get_properties') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    properties: {
                      stationSerialNumber: {value: 'HB0000000625'},
                      rtspStream: {value: true},
                      rtspStreamUrl: {value: currentRtspUrl},
                      battery: {value: 100},
                      state: {value: 1},
                      wifiRssi: {value: -71},
                    },
                  },
                })
              );
              return;
            }
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
            if (msg.command === 'device.start_rtsp_livestream') {
              // HomeBase immediately echoes 'rtsp livestream started' even when the camera never wakes.
              this.emit(
                'message',
                JSON.stringify({
                  type: 'event',
                  event: {
                    source: 'device',
                    event: 'rtsp livestream started',
                    serialNumber: msg.serialNumber,
                  },
                })
              );
            }
          });
        }
        close() {
          this.readyState = 3;
        }
      }

      /** @type {Array<{ args: string[], emit: (ev: string, ...a: unknown[]) => boolean }>} */
      const spawnedDecoders = [];
      configureEncoderHooks({spawn: createFakeEncoderSpawn()});
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
              const p = Object.assign(new EventEmitter(), {
                pid: 9000 + spawnedDecoders.length,
                exitCode: /** @type {number|null} */ (null),
                signalCode: /** @type {NodeJS.Signals|null} */ (null),
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                stdio: [null, new EventEmitter(), new EventEmitter(), null, new EventEmitter()],
                kill() {
                  p.exitCode = 183;
                },
              });
              spawnedDecoders.push({args, emit: p.emit.bind(p)});
              return p;
            }
          )
        ),
      });

      try {
        initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
        configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
        configureEufyClientHooks({
          cams,
          bySerial,
          isShuttingDown: () => false,
          onEvent,
          onDeviceOnlineResume: () => {},
          WebSocket: /** @type {import('../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
            /** @type {unknown} */ (
              function MockWedgedWs() {
                const ws = new WedgedRtspWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        const wsInst = wsInstances[0];
        assert.ok(wsInst);
        wsInst.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // 1. Session 1: wakes, decodes video, drops mid-session into WAKING_RTSP, and hits Retry 1 after 10s
        sentCommands.length = 0;
        setPropCalls.length = 0;
        spawnedDecoders.length = 0;

        garageCam.registerNewViewer(91, fakeNow);
        garageCam.setViewerWakingStatus(91, true);
        trigger(garageCam, {reason: 'live view opened', ms: 30000, kind: 'view', initiator: 'viewer'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(spawnedDecoders.length, 1);

        advanceClock(9400);
        garageCam.markRtspFrameReceived(fakeNow);
        assert.equal(garageCam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);

        // Stream stalls for >5.0s -> mid-session re-wake (gotVideo === true, rtspRewaking === true)
        advanceClock(6000);
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(garageCam.getStoredSessionState(), SESSION_STATES.WAKING_RTSP);
        assert.equal(setPropCalls.length, 0, 'Initial re-wake attempt must not toggle rtspStream prematurely');

        // Simulate FFmpeg exiting with code=183 right before the 10s retry tick (schedules 750ms rtspRetryTimer)
        advanceClock(10100);
        const exitingRewakeDec = spawnedDecoders[spawnedDecoders.length - 1];
        exitingRewakeDec.emit('exit', 183);
        assert.equal(
          garageCam.toStatusSummary(fakeNow).session.decoder_state,
          'detached',
          'RTSP decoder process exit must transition decoder_state from handshaking to detached'
        );

        setPropCalls.length = 0;
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        advanceClock(500);
        await flushAsync(8);

        assert.deepEqual(
          setPropCalls,
          ['rtspStream=false', 'rtspStream=true'],
          'Mid-session RTSP re-wake Retry 1 must cycle rtspStream false->true even when rtspUrl was already populated'
        );
        assert.equal(
          garageCam.getRtspUrl(),
          'rtsp://viewer:secret@192.0.2.10/live0',
          'Retry 1 toggle must refresh device.get_properties so updated HomeBase RTSP URLs take effect immediately'
        );
        const latestDecoderArgs = spawnedDecoders[spawnedDecoders.length - 1].args;
        assert.equal(
          latestDecoderArgs.includes('rtsp://viewer:secret@192.0.2.10/live0'),
          true,
          'Post-retry FFmpeg decoder must pull from the refreshed rtspStreamUrl'
        );

        stop(garageCam, 'cleanup session 1', {preemptedByViewer: false, initiator: 'bridge-timer'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);

        // 2. Session 2: cold RTSP wake with populated rtspUrl where camera never wakes (only HomeBase 0ms echo)
        advanceClock(70000);
        garageCam.advanceSessionCooldown(fakeNow);
        sentCommands.length = 0;
        setPropCalls.length = 0;

        trigger(garageCam, {reason: 'live view opened', ms: 30000, kind: 'view', initiator: 'viewer'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(
          garageCam.getSession().hasHeardFromDevice(),
          false,
          'HomeBase 0ms "rtsp livestream started" echo on bridge wake must not mark camera hardware heard'
        );

        // Retry 1 at +10.5s cycles rtspStream false->true even when rtspUrl is already set
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        advanceClock(500);
        await flushAsync(8);
        assert.deepEqual(setPropCalls, ['rtspStream=false', 'rtspStream=true']);

        // Retry 2 at +21.0s with zero camera telemetry recycles the wedged HomeBase P2P session
        sentCommands.length = 0;
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(10);
        assert.equal(
          sentCommands.includes('station.disconnect') && sentCommands.includes('station.connect'),
          true,
          'RTSP Retry 2 with zero camera telemetry/frames must recycle wedged HomeBase station P2P session'
        );

        // Timeout at +29s (past Retry 2's 7.5s handshake guard) marks viewer wake timeout offline, sequences station
        // timeout recovery before rtspStream false->true teardown, and refreshes device.get_properties for next wake.
        setPropCalls.length = 0;
        sentCommands.length = 0;
        sawToggleFalse = false;
        // Reset the 60s station recycle cooldown so recordStationWakeTimeout exercises station.disconnect -> connect
        stations.resetRecovery();
        advanceClock(8000);
        // Queue a concurrent property write right as timeout fires to verify per-camera serialization (AT-10)
        let activeSetProps = 0;
        let maxConcurrentSetProps = 0;
        const origSend = wsInst.send.bind(wsInst);
        wsInst.send = (/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) => {
          const parsed = JSON.parse(raw);
          if (parsed.command === 'device.set_property') {
            sentCommands.push(parsed.command);
            setPropCalls.push(parsed.name + '=' + parsed.value);
            if (parsed.name === 'rtspStream' && parsed.value === false) {
              sawToggleFalse = true;
            }
            activeSetProps += 1;
            if (activeSetProps > maxConcurrentSetProps) {
              maxConcurrentSetProps = activeSetProps;
            }
            if (parsed.name === 'rtspStream' && parsed.value === true && sawToggleFalse) {
              currentRtspUrl = 'rtsp://viewer:rotated@192.0.2.10/live1';
            }
            if (cb) cb(null);
            setTimeout(() => {
              activeSetProps -= 1;
              wsInst.emit(
                'message',
                JSON.stringify({type: 'result', messageId: parsed.messageId, success: true, result: {}})
              );
            }, 50);
            return;
          }
          origSend(raw, cb);
        };

        void setCameraProperty(garageCam, 'light', false);
        runHousekeepingTick(fakeNow);
        for (let step = 0; step < 10; step++) {
          await flushAsync(8);
          advanceClock(100);
        }
        await flushAsync(8);

        wsInst.send = origSend;
        assert.equal(garageCam.isSessionActive(), false);
        assert.equal(
          garageCam.isDeviceOffline(),
          true,
          'Unresponsive viewer RTSP wake timeout with zero camera replies must mark wakeTimedOutOffline'
        );
        assert.equal(
          maxConcurrentSetProps,
          1,
          'error/rtsp-wake-timeout rtspStream toggles must serialize per camera via setCameraProperty (AT-10)'
        );
        assert.deepEqual(
          setPropCalls,
          ['light=false', 'rtspStream=false', 'rtspStream=true'],
          'error/rtsp-wake-timeout teardown must cycle rtspStream false->true after queued per-camera writes'
        );
        const disconnectIdx = sentCommands.lastIndexOf('station.disconnect');
        const firstRtspToggleIdx = sentCommands.indexOf('device.set_property', disconnectIdx >= 0 ? 0 : 0);
        if (disconnectIdx >= 0) {
          const lastSetPropIdx = sentCommands.lastIndexOf('device.set_property');
          assert.equal(
            disconnectIdx < lastSetPropIdx,
            true,
            'Station wake-timeout recycle must not race after or drop post-timeout rtspStream toggle writes'
          );
        }
        void firstRtspToggleIdx;
        assert.equal(
          garageCam.getRtspUrl(),
          'rtsp://viewer:rotated@192.0.2.10/live1',
          'error/rtsp-wake-timeout teardown must refresh device.get_properties after toggling rtspStream false->true'
        );

        // 3. Session 3: active cold wake (attempt.isCurrent() === true): 0ms RPC echo leaves heardFromDevice=false,
        // whereas a genuine delayed camera 'rtsp livestream started' (>1s post-RPC) clears offline & marks heard.
        advanceClock(70000);
        garageCam.getTelemetry().markDeviceOnline();
        garageCam.advanceSessionCooldown(fakeNow);
        trigger(garageCam, {reason: 'live view opened', ms: 30000, kind: 'view', initiator: 'viewer'});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(garageCam.isSessionActive(), true);
        assert.equal(garageCam.getSession().hasHeardFromDevice(), false);

        // Simulate stale offline state reported mid-handshake before the camera's genuine start event arrives
        garageCam.applyTelemetryProperties({state: 3, battery: 5, wifiRssi: -71}, false, fakeNow);
        assert.equal(garageCam.isDeviceOffline(), true);

        advanceClock(3000);
        wsInst.emit(
          'message',
          JSON.stringify({
            type: 'event',
            event: {
              source: 'device',
              event: 'rtsp livestream started',
              serialNumber: garageCam.getSerial(),
            },
          })
        );
        await flushAsync(4);
        assert.equal(
          garageCam.isDeviceOffline(),
          false,
          'Genuine asynchronous camera "rtsp livestream started" past the RPC echo window must clear offline state'
        );
        assert.equal(
          garageCam.getSession().hasHeardFromDevice(),
          true,
          'Genuine asynchronous camera "rtsp livestream started" must mark device heard in session'
        );
      } finally {
        stop(garageCam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge'});
        stopEncoder(garageCam);
        stopWsClient();
        stations.resetRecovery();
        stations.resetOrchestration();
        configureEufyClientHooks({isShuttingDown: () => true});
      }
    }
  );

  it(
    'RT-62: preserves safety-net backfill across slow mid-session RTSP re-wake Retry 1 and recycles ' +
      'wedged HomeBase on mid-session Retry 2 without duplicate station-connect wake races',
    async (t) => {
      // Regression RT-62: (1) During a mid-session RTSP re-wake (gotVideo===true, rtspRewaking===true),
      // slow pre-start RPCs (>5s) caused HomeBase's 0ms 'rtsp livestream started' echo to match isMidStreamRetrigger,
      // wiping the pending safety-net BackfillJob while stalled in WAKING_RTSP. (2) Prior in-session device events
      // left heardFromDevice===true and hasActiveVideoOnStation===true, blocking station recycle on Re-Wake Retry 2+,
      // while station 'connect' during recycle lacked an isStationRecycling guard.
      let fakeNow = 1_760_600_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const patioCam = new Camera({
        serial: 'SN0000000626',
        name: 'patio_cam',
        mode: 'rtsp',
        end_early: false,
        hold_secs: 40,
        station_serial: 'HB0000000627',
      });
      patioCam.applyTelemetryProperties(
        {
          stationSerialNumber: 'HB0000000627',
          rtspStream: true,
          rtspStreamUrl: 'rtsp://192.0.2.20/live0',
          state: 1,
          battery: 92,
          wifiRssi: -68,
        },
        false,
        fakeNow
      );
      patioCam.setRtspPropertyChecked(true);
      const cams = [patioCam];
      const bySerial = new Map([[patioCam.getSerial(), patioCam]]);

      /** @type {string[]} */
      const sentCommands = [];
      let slowSetPropMs = 0;
      /** @type {RewakeWs[]} */
      const wsInstances = [];

      class RewakeWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          sentCommands.push(msg.command);
          if (cb) cb(null);
          const reply = () => {
            if (msg.command === 'start_listening') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    state: {
                      driver: {connected: true},
                      stations: [{serialNumber: 'HB0000000627', connected: true}],
                      devices: [],
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'station.is_connected') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {serialNumber: msg.serialNumber, connected: true},
                })
              );
              return;
            }
            if (msg.command === 'device.get_properties') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'result',
                  messageId: msg.messageId,
                  success: true,
                  result: {
                    properties: {
                      stationSerialNumber: {value: 'HB0000000627'},
                      rtspStream: {value: true},
                      rtspStreamUrl: {value: 'rtsp://192.0.2.20/live0'},
                      battery: {value: 92},
                      state: {value: 1},
                      wifiRssi: {value: -68},
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'station.connect') {
              // Real eufy-security-ws emits station 'connect' right as station.connect succeeds
              this.emit(
                'message',
                JSON.stringify({
                  type: 'event',
                  event: {source: 'station', event: 'connect', serialNumber: msg.serialNumber},
                })
              );
            }
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
            if (msg.command === 'device.start_rtsp_livestream') {
              this.emit(
                'message',
                JSON.stringify({
                  type: 'event',
                  event: {source: 'device', event: 'rtsp livestream started', serialNumber: msg.serialNumber},
                })
              );
            }
          };
          if (msg.command === 'device.set_property' && slowSetPropMs > 0) {
            setTimeout(reply, slowSetPropMs);
          } else {
            queueMicrotask(reply);
          }
        }
        close() {
          this.readyState = 3;
        }
      }

      configureEncoderHooks({spawn: createFakeEncoderSpawn()});
      configureDecoderHooks({
        spawn: /** @type {typeof import('node:child_process').spawn} */ (
          /** @type {unknown} */ (
            () => {
              const p = Object.assign(new EventEmitter(), {
                pid: 9200,
                exitCode: /** @type {number|null} */ (null),
                signalCode: /** @type {NodeJS.Signals|null} */ (null),
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                stdio: [null, new EventEmitter(), new EventEmitter(), null, new EventEmitter()],
                kill() {
                  p.exitCode = 183;
                },
              });
              return p;
            }
          )
        ),
      });

      try {
        initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
        configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
        configureEufyClientHooks({
          cams,
          bySerial,
          isShuttingDown: () => false,
          onEvent,
          onDeviceOnlineResume: () => {},
          WebSocket: /** @type {import('../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
            /** @type {unknown} */ (
              function MockRewakeWs() {
                const ws = new RewakeWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        const wsInst = wsInstances[0];
        assert.ok(wsInst);
        wsInst.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);
        advanceClock(6000);

        // Motion wakes patioCam in RTSP mode and queues safety-net backfill; in-session telemetry marks heard
        wsInst.emit(
          'message',
          JSON.stringify({
            type: 'event',
            event: {source: 'device', event: 'motion detected', state: true, serialNumber: patioCam.getSerial()},
          })
        );
        await flushAsync(6);
        wsInst.emit(
          'message',
          JSON.stringify({
            type: 'event',
            event: {
              source: 'device',
              event: 'property changed',
              name: 'wifiRssi',
              value: -66,
              serialNumber: patioCam.getSerial(),
            },
          })
        );
        await flushAsync(4);
        assert.equal(patioCam.hasPendingBackfill(), true);
        assert.equal(patioCam.getSession().hasHeardFromDevice(), true);

        // Decode brief video (2s < 8s 20% safety-net cutoff), then stall >5s into mid-session RTSP re-wake
        advanceClock(2000);
        patioCam.markRtspFrameReceived(fakeNow);
        assert.equal(patioCam.getStoredSessionState(), SESSION_STATES.STREAMING_LIVE);
        assert.equal(patioCam.hasPendingBackfill(), true);

        advanceClock(5500);
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(patioCam.getStoredSessionState(), SESSION_STATES.WAKING_RTSP);
        assert.equal(
          patioCam.getSession().hasHeardFromDevice(),
          false,
          'Entering mid-session RTSP re-wake must reset heardFromDevice so dead post-stall links are detected'
        );

        // Re-Wake Retry 1 with slow 3s set_property RPCs (6s + 500ms settle > 5s MID_STREAM_RETRIGGER_GRACE_MS)
        slowSetPropMs = 3000;
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        advanceClock(3100);
        await flushAsync(6);
        advanceClock(500);
        await flushAsync(6);
        advanceClock(3100);
        await flushAsync(8);
        slowSetPropMs = 0;

        assert.equal(
          patioCam.hasPendingBackfill(),
          true,
          'HomeBase 0ms echo after slow Retry 1 pre-start RPCs must not match isMidStreamRetrigger or wipe backfill'
        );
        assert.equal(patioCam.getSession().hasHeardFromDevice(), false);

        // Re-Wake Retry 2 with zero post-stall device replies must recycle HomeBase without station 'connect' racing
        sentCommands.length = 0;
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(12);

        assert.equal(
          sentCommands.includes('station.disconnect') && sentCommands.includes('station.connect'),
          true,
          'Mid-session RTSP re-wake Retry 2 with zero post-stall device replies must recycle wedged HomeBase'
        );
        const startRtspCount = sentCommands.filter((c) => c === 'device.start_rtsp_livestream').length;
        assert.equal(
          startRtspCount,
          2,
          'Self-inflicted station "connect" during recycle must not spawn a 3rd concurrent startRtspStream call'
        );

        // Genuine asynchronous station 'connect' (outside recycle) while re-waking must restart startRtspStream
        sentCommands.length = 0;
        wsInst.emit(
          'message',
          JSON.stringify({
            type: 'event',
            event: {source: 'station', event: 'connect', serialNumber: 'HB0000000627'},
          })
        );
        await flushAsync(6);
        assert.equal(
          sentCommands.includes('device.start_rtsp_livestream'),
          true,
          'Genuine non-recycle station reconnect during mid-session RTSP re-wake must restart startRtspStream'
        );
      } finally {
        stop(patioCam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge'});
        stopEncoder(patioCam);
        stopWsClient();
        stations.resetRecovery();
        stations.resetOrchestration();
        configureEufyClientHooks({isShuttingDown: () => true});
      }
    }
  );

  it(
    'RT-62: inserts missing space in FFmpeg RTSP status lines (404Stream Not Found) and strips ' +
      'FFmpeg 8 secondary filter/vost EOF cascade lines',
    async () => {
      // Regression RT-62: FFmpeg 7/8 prints HomeBase RTSP status replies as "method DESCRIBE failed: 404Stream Not
      // Found"
      // without a space after the 3-digit status code, and appends 6 secondary [vf#0:0]/[vost#0:0] EOF thread-exit
      // lines after "[in#0/rtsp] Error during demuxing: Operation timed out" that hid the root cause on re-wake exits.
      const spaced = extractFfmpegStderrLines(
        '[rtsp @ 0x7fb6843c2380] method DESCRIBE failed: 404Stream Not Found\r\n' +
          'Error opening input file rtsp://192.0.2.10/live0.\r\n' +
          'Error opening input files: Server returned 404 Not Found\r\n'
      );
      assert.deepEqual(spaced, ['[rtsp @ 0x7fb6843c2380] method DESCRIBE failed: 404 Stream Not Found']);
      assert.equal(StreamSession.isStandby404('[rtsp @ 0x7fb6843c2380] method DESCRIBE failed: 404Stream'), true);

      const mockProc = Object.assign(new EventEmitter(), {stderr: new EventEmitter()});
      const collector = FfmpegArgsBuilder.attachStderrTailCollector(
        /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (mockProc))
      );
      mockProc.stderr.emit(
        'data',
        Buffer.from(
          '[in#0/rtsp @ 0x7fefb322d980] Error during demuxing: Operation timed out\n' +
            '[vf#0:0 @ 0x7fefb18485c0] Cannot determine format of input 0:0 after EOF\n' +
            '[vf#0:0 @ 0x7fefb18485c0] Task finished with error code: -1094995529 ' +
            '(Invalid data found when processing input)\n' +
            '[vf#0:0 @ 0x7fefb18485c0] Terminating thread with return code -1094995529 ' +
            '(Invalid data found when processing input)\n' +
            '[vost#0:0/rawvideo @ 0x7fefba76cb80] [enc:rawvideo @ 0x7fefb3239ec0] ' +
            'Could not open encoder before EOF\n' +
            '[vost#0:0/rawvideo @ 0x7fefba76cb80] Task finished with error code: -22 (Invalid argument)\n' +
            '[vost#0:0/rawvideo @ 0x7fefba76cb80] Terminating thread with return code -22 (Invalid argument)\n'
        )
      );
      assert.equal(collector.getLastLine(), '[in#0/rtsp @ 0x7fefb322d980] Error during demuxing: Operation timed out');
      assert.equal(collector.getSummary(), '[in#0/rtsp @ 0x7fefb322d980] Error during demuxing: Operation timed out');

      // Also verify mid-session RTSP re-wake passes includeAllLines=true (!isEstablishedRtspStream) on decoder exit
      const rewakeCam = new Camera({serial: 'SN0000000629', name: 'rewake_stderr_cam', mode: 'rtsp'});
      rewakeCam.updateDiscoveredRtspConfig('HB0000000620', 'rtsp://192.0.2.10/live0', true);
      rewakeCam.beginSession('rtsp', 1000, true);
      rewakeCam.markRtspFrameReceived(2000);
      rewakeCam.beginRtspRewake(8000, 20000);

      /** @type {string[]} */
      const debugLogs = [];
      const {initLogger} = require('../../src/infra/logger');
      const origConsole = console.log;
      try {
        initLogger('debug');
        console.log = (/** @type {unknown} */ l) => debugLogs.push(String(l));
        configureDecoderHooks({
          spawn: /** @type {typeof import('node:child_process').spawn} */ (
            /** @type {unknown} */ (
              () => {
                const p = Object.assign(new EventEmitter(), {
                  pid: 9991,
                  stdout: new EventEmitter(),
                  stderr: new EventEmitter(),
                  stdio: [null, new EventEmitter(), new EventEmitter(), null, new EventEmitter()],
                  kill() {},
                });
                setImmediate(() => {
                  p.stderr.emit(
                    'data',
                    Buffer.from(
                      '[rtsp @ 0x7f01] Nonmatching transport in server reply\n' +
                        '[rtsp @ 0x7f01] method SETUP failed: 461Unsupported Transport\n'
                    )
                  );
                  p.emit('exit', 8);
                });
                return p;
              }
            )
          ),
        });
        startRtspDecoder(rewakeCam);
        await new Promise((resolve) => setImmediate(resolve));
        rewakeCam.getSession().clearRtspRetryTimer();
        assert.equal(
          debugLogs.some(
            (l) =>
              l.includes('Nonmatching transport in server reply') &&
              l.includes('method SETUP failed: 461 Unsupported Transport')
          ),
          true,
          'Mid-session RTSP re-wake decoder exit must log full normalized root-cause summary'
        );
      } finally {
        console.log = origConsole;
        initLogger('error');
      }
    }
  );
});
