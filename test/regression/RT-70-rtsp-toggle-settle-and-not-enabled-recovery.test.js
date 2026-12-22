// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-70: RTSP Property Toggle Settle & RTSPPropertyNotEnabledError Recovery
 * (docs/regression/RT-70-rtsp-toggle-settle-and-not-enabled-recovery.md).
 */
'use strict';

const EventEmitter = require('node:events');
const {beforeEach, afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {Camera} = require('../../src/domain/camera');
const {configureEncoderHooks} = require('../../src/media/encoder');
const {configureDecoderHooks} = require('../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
  cycleRtspStreamProperty,
  fetchAllCameraTelemetry,
} = require('../../src/adapters/eufy/eufy-ws');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  onEvent,
  trigger,
  wakeCameraExternal,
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
          pid: 9600,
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

const createFakeDecoderSpawn = () =>
  /** @type {typeof import('node:child_process').spawn} */ (
    /** @type {unknown} */ (
      () => {
        const p = Object.assign(new EventEmitter(), {
          pid: 9700,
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
  configureEncoderHooks({spawn: null});
  configureDecoderHooks({spawn: null});
  stopWsClient();
});

describe('RT-70: RTSP Property Toggle Settle & RTSPPropertyNotEnabledError Recovery', () => {
  it('RT-70: paces rtspStream false->true toggle by 500ms and blocks ' + 'concurrent wakes while false', async (t) => {
    // Regression: back-to-back 0ms rtspStream=false -> rtspStream=true writes raced on HomeBase P2P and allowed a
    // concurrent api-wake refresh to call device.start_rtsp_livestream while rtspStream was still disabled.
    let fakeNow = 1_760_600_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
    const advanceClock = (/** @type {number} */ ms) => {
      fakeNow += ms;
      t.mock.timers.tick(ms);
    };

    const cam = new Camera({
      serial: 'SN0000000701',
      name: 'garage_camera',
      mode: 'auto',
      station_serial: 'HB0000000700',
    });
    cam.applyTelemetryProperties(
      {
        stationSerialNumber: 'HB0000000700',
        rtspStream: true,
        rtspStreamUrl: 'rtsp://192.0.2.70/live0',
        state: 1,
        battery: 80,
        wifiRssi: -66,
      },
      false,
      fakeNow
    );
    cam.updateDiscoveredRtspConfig('HB0000000700', 'rtsp://192.0.2.70/live0', true);
    cam.setRtspPropertyChecked(true);
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);

    /** @type {Array<{at: number, cmd: string, detail: string}>} */
    const wireLog = [];
    /** @type {EventEmitter[]} */
    const wsInstances = [];
    let rtspEnabledOnStation = true;

    class RaceWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        const detail = msg.command === 'device.set_property' ? msg.name + '=' + msg.value : '';
        wireLog.push({at: fakeNow, cmd: msg.command, detail});
        if (msg.command === 'device.set_property' && msg.name === 'rtspStream') {
          rtspEnabledOnStation = Boolean(msg.value);
        }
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
                    stations: [{serialNumber: 'HB0000000700', connected: true}],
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
                    stationSerialNumber: {value: 'HB0000000700'},
                    rtspStream: {value: rtspEnabledOnStation},
                    rtspStreamUrl: {value: 'rtsp://192.0.2.70/live0'},
                    battery: {value: 80},
                    state: {value: 1},
                  },
                },
              })
            );
            return;
          }
          if (msg.command === 'device.start_rtsp_livestream' && !rtspEnabledOnStation) {
            this.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: false,
                errorCode: 'unknown_error',
                message: 'RTSPPropertyNotEnabledError: RTSP setting for this device must be enabled first',
              })
            );
            return;
          }
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }

    configureEncoderHooks({spawn: createFakeEncoderSpawn()});
    configureDecoderHooks({spawn: createFakeDecoderSpawn()});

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
            function MockRaceWs() {
              const ws = new RaceWs();
              wsInstances.push(ws);
              return ws;
            }
          )
        ),
      });
      connectWs();
      wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(6);

      wireLog.length = 0;
      trigger(cam, {reason: 'Ratgdo opening', ms: 60000, kind: 'motion', initiator: 'api-wake', evPriority: 250});
      runHousekeepingTick(fakeNow);
      await flushAsync(6);

      // Advance past 10s so Retry 1 starts toggling rtspStream false -> true
      wireLog.length = 0;
      advanceClock(10500);
      runHousekeepingTick(fakeNow);
      await flushAsync(6);

      const propWritesBeforeSettle = wireLog.filter((w) => w.cmd === 'device.set_property');
      assert.deepEqual(
        propWritesBeforeSettle.map((w) => w.detail),
        ['rtspStream=false'],
        'rtspStream=true must wait for the settle pause instead of firing 0ms after rtspStream=false'
      );

      // Concurrent api-wake refresh arrives 100ms into the settle pause (would supersede Retry 1's attempt)
      advanceClock(100);
      wakeCameraExternal(cam, {durationMs: 60000, reason: 'Ratgdo open', createEvent: true, delayMs: 0});
      await flushAsync(6);
      assert.equal(
        wireLog.filter((w) => w.cmd === 'device.start_rtsp_livestream').length,
        0,
        'Concurrent wake must wait for the in-flight rtspStream toggle instead of calling ' +
          'start_rtsp_livestream while false'
      );

      // Complete the remaining 400ms settle pause -> rtspStream=true fires BEFORE start_rtsp_livestream
      advanceClock(400);
      await flushAsync(8);

      const falseEvt = wireLog.find((w) => w.detail === 'rtspStream=false');
      const trueEvt = wireLog.find((w) => w.detail === 'rtspStream=true');
      const startEvt = wireLog.find((w) => w.cmd === 'device.start_rtsp_livestream');
      assert.ok(falseEvt && trueEvt && startEvt, 'Expected false -> true -> start_rtsp_livestream sequence');
      assert.ok(
        trueEvt.at - falseEvt.at >= 500,
        'Expected >=500ms between rtspStream=false and rtspStream=true, got ' + (trueEvt.at - falseEvt.at) + 'ms'
      );
      assert.ok(
        wireLog.indexOf(trueEvt) < wireLog.indexOf(startEvt),
        'rtspStream=true must complete before device.start_rtsp_livestream is dispatched'
      );
      assert.equal(rtspEnabledOnStation, true, 'Camera must never be stranded with rtspStream=false');

      stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      await flushAsync(4);
      advanceClock(500);
      await flushAsync(4);
    } finally {
      t.mock.timers.reset();
    }
  });

  it(
    'RT-70: re-enables rtspStream=true and retries start_rtsp_livestream ' + 'on RTSPPropertyNotEnabledError',
    async (t) => {
      // Regression: when eufy-security-ws rejected device.start_rtsp_livestream with RTSPPropertyNotEnabledError,
      // startRtspStream logged at debug and swallowed the failure until the 25s RTSP wake timeout fired.
      let fakeNow = 1_760_610_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000702',
        name: 'garage_camera',
        mode: 'auto',
        station_serial: 'HB0000000702',
      });
      cam.applyTelemetryProperties(
        {
          stationSerialNumber: 'HB0000000702',
          rtspStream: true,
          rtspStreamUrl: 'rtsp://192.0.2.72/live0',
          state: 1,
          battery: 80,
          wifiRssi: -66,
        },
        false,
        fakeNow
      );
      cam.updateDiscoveredRtspConfig('HB0000000702', 'rtsp://192.0.2.72/live0', true);
      cam.setRtspPropertyChecked(true);
      const cams = [cam];
      const bySerial = new Map([[cam.getSerial(), cam]]);

      let rtspEnabledOnStation = false;
      let startAttempts = 0;
      let startSuccesses = 0;
      /** @type {string[]} */
      const setProps = [];
      /** @type {EventEmitter[]} */
      const wsInstances = [];

      class DisabledRtspWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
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
                      stations: [{serialNumber: 'HB0000000702', connected: true}],
                      devices: [],
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'device.set_property') {
              setProps.push(msg.name + '=' + msg.value);
              if (msg.name === 'rtspStream') {
                rtspEnabledOnStation = Boolean(msg.value);
              }
              this.emit(
                'message',
                JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}})
              );
              return;
            }
            if (msg.command === 'device.start_rtsp_livestream') {
              startAttempts += 1;
              if (!rtspEnabledOnStation) {
                this.emit(
                  'message',
                  JSON.stringify({
                    type: 'result',
                    messageId: msg.messageId,
                    success: false,
                    errorCode: 'unknown_error',
                    message: 'RTSPPropertyNotEnabledError: RTSP setting for this device must be enabled first',
                  })
                );
                return;
              }
              startSuccesses += 1;
              this.emit(
                'message',
                JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}})
              );
              return;
            }
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          });
        }
        close() {
          this.readyState = 3;
        }
      }

      configureEncoderHooks({spawn: createFakeEncoderSpawn()});
      configureDecoderHooks({spawn: createFakeDecoderSpawn()});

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
              function MockDisabledWs() {
                const ws = new DisabledRtspWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        trigger(cam, {reason: 'Motion Sensor (on)', ms: 60000, kind: 'motion', initiator: 'api-wake', evPriority: 250});
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        advanceClock(500);
        await flushAsync(8);

        assert.deepEqual(
          setProps,
          ['rtspStream=true'],
          'Must re-enable rtspStream=true on RTSPPropertyNotEnabledError'
        );
        assert.equal(
          startAttempts,
          2,
          'Must retry device.start_rtsp_livestream once after re-enabling rtspStream=true'
        );
        assert.equal(startSuccesses, 1, 'Retry after re-enabling rtspStream=true must succeed');

        stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);
      } finally {
        t.mock.timers.reset();
      }
    }
  );

  it('RT-70: resets rtspEnabledChecked when cycleRtspStreamProperty cannot re-enable RTSP', async (t) => {
    // Regression: if eufy-security-ws disconnects during the 500ms settle pause or rtspStream=true fails,
    // rtspEnabledChecked stayed true so reconnect telemetry sync and the next wake skipped re-enabling RTSP.
    let fakeNow = 1_760_620_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
    const advanceClock = (/** @type {number} */ ms) => {
      fakeNow += ms;
      t.mock.timers.tick(ms);
    };

    const cam = new Camera({
      serial: 'SN0000000703',
      name: 'garage_camera',
      mode: 'auto',
      station_serial: 'HB0000000703',
    });
    cam.applyTelemetryProperties(
      {
        stationSerialNumber: 'HB0000000703',
        rtspStream: true,
        rtspStreamUrl: 'rtsp://192.0.2.73/live0',
        state: 1,
        battery: 80,
        wifiRssi: -66,
      },
      false,
      fakeNow
    );
    cam.updateDiscoveredRtspConfig('HB0000000703', 'rtsp://192.0.2.73/live0', true);
    cam.setRtspPropertyChecked(true);
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);

    let rtspEnabledOnStation = true;
    let failEnableWrite = false;
    /** @type {string[]} */
    const setProps = [];
    /** @type {EventEmitter[]} */
    const wsInstances = [];

    class ReconnectWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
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
                    stations: [{serialNumber: 'HB0000000703', connected: true}],
                    devices: [],
                  },
                },
              })
            );
            return;
          }
          if (msg.command === 'device.set_property') {
            setProps.push(msg.name + '=' + msg.value);
            if (msg.name === 'rtspStream' && msg.value === true && failEnableWrite) {
              this.emit(
                'message',
                JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'no_reply'})
              );
              return;
            }
            if (msg.name === 'rtspStream') {
              rtspEnabledOnStation = Boolean(msg.value);
            }
            this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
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
                    stationSerialNumber: {value: 'HB0000000703'},
                    rtspStream: {value: rtspEnabledOnStation},
                    rtspStreamUrl: {value: 'rtsp://192.0.2.73/live0'},
                    battery: {value: 80},
                    state: {value: 1},
                  },
                },
              })
            );
            return;
          }
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }

    configureEncoderHooks({spawn: createFakeEncoderSpawn()});
    configureDecoderHooks({spawn: createFakeDecoderSpawn()});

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
            function MockReconnectWs() {
              const ws = new ReconnectWs();
              wsInstances.push(ws);
              return ws;
            }
          )
        ),
      });
      connectWs();
      wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(6);

      // Case 1: WS disconnects during the 500ms settle pause after rtspStream=false.
      setProps.length = 0;
      const cycle1 = cycleRtspStreamProperty(cam);
      await flushAsync(4);
      assert.deepEqual(setProps, ['rtspStream=false']);
      wsInstances[0].emit('close');
      advanceClock(500);
      await cycle1;
      await flushAsync(4);

      assert.equal(
        cam.hasRtspPropertyChecked(),
        false,
        'rtspEnabledChecked must reset when WS disconnects before rtspStream=true is sent'
      );
      assert.equal(cam.shouldEnableRtspProperty(false), true);

      // Reconnect WS -> telemetry sync must proactively re-enable rtspStream=true.
      setProps.length = 0;
      connectWs();
      wsInstances[wsInstances.length - 1].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(8);
      await fetchAllCameraTelemetry(false);
      await flushAsync(8);
      assert.equal(
        setProps.includes('rtspStream=true'),
        true,
        'Reconnect telemetry sync must proactively re-enable rtspStream=true'
      );
      assert.equal(rtspEnabledOnStation, true);

      // Case 2: WS stays open, but the rtspStream=true write fails transiently.
      setProps.length = 0;
      cam.setRtspPropertyChecked(true);
      failEnableWrite = true;
      const cycle2 = cycleRtspStreamProperty(cam);
      await flushAsync(4);
      advanceClock(500);
      await cycle2;
      await flushAsync(4);

      assert.equal(
        cam.hasRtspPropertyChecked(),
        false,
        'rtspEnabledChecked must reset when the rtspStream=true write fails'
      );
      assert.equal(rtspEnabledOnStation, false);
    } finally {
      t.mock.timers.reset();
    }
  });
});
