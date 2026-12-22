// Regression: RT-79 RTSP toggle confirmation, initial sync latch, and established-live guard.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-79: RTSP Toggle Confirmation, Initial Sync Latch & Established-Live Guard
 * (docs/regression/RT-79-rtsp-toggle-confirmation-and-live-guard.md).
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
  fetchAllCameraTelemetry,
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
          pid: 9790,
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
          pid: 9791,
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

describe('RT-79: RTSP Toggle Confirmation, Initial Sync Latch & Established-Live Guard', () => {
  it(
    'RT-79: waits for delayed HomeBase rtspStream=true confirmation ' + 'before retrying start_rtsp_livestream',
    async (t) => {
      // Regression: cycleRtspStreamProperty returned immediately on set_property(true) RPC ack while HomeBase P2P
      // still reported rtspStream=false for 1-3s, triggering RTSPPropertyNotEnabledError and redundant auto-enables.
      let fakeNow = 1_760_790_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000791',
        name: 'driveway_cam',
        mode: 'rtsp',
        station_serial: 'HB0000000790',
      });
      const cams = [cam];
      const bySerial = new Map([[cam.getSerial(), cam]]);

      let rtspEnabledOnStation = true;
      let enableConfirmAt = 0;
      let notEnabledErrors = 0;
      let startSuccesses = 0;
      /** @type {Array<{at: number, cmd: string, detail: string}>} */
      const wireLog = [];
      /** @type {EventEmitter[]} */
      const wsInstances = [];

      class DelayedConfirmWs extends EventEmitter {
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
            if (msg.value === false) {
              rtspEnabledOnStation = false;
              enableConfirmAt = 0;
            } else if (msg.value === true) {
              enableConfirmAt = fakeNow + 1200;
            }
          }
          queueMicrotask(() => {
            const isConfirmed = enableConfirmAt > 0 ? fakeNow >= enableConfirmAt : rtspEnabledOnStation;
            if (isConfirmed) {
              rtspEnabledOnStation = true;
            }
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
                      stations: [{serialNumber: 'HB0000000790', connected: true}],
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
                      stationSerialNumber: {value: 'HB0000000790'},
                      rtspStream: {value: isConfirmed},
                      rtspStreamUrl: {value: 'rtsp://192.0.2.79/live0'},
                      battery: {value: 84},
                      state: {value: 1},
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'device.start_rtsp_livestream') {
              if (!isConfirmed) {
                notEnabledErrors += 1;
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
              function MockDelayedConfirmWs() {
                const ws = new DelayedConfirmWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(8);

        // Initial telemetry with rtspStream=true must latch rtspEnabledChecked so wake and stale reads skip writes.
        assert.equal(
          cam.hasRtspPropertyChecked(),
          true,
          'Initial rtspStream=true telemetry must latch rtspEnabledChecked'
        );

        wireLog.length = 0;
        startSuccesses = 0;
        trigger(cam, {reason: 'person detected', ms: 20000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        assert.deepEqual(
          wireLog.filter((w) => w.cmd === 'device.set_property'),
          [],
          'First wake after initial rtspStream=true sync must not send redundant rtspStream=true'
        );
        assert.equal(startSuccesses, 1);

        // Advance past 10s -> Retry 1 runs cycleRtspStreamProperty (false -> 500ms -> true -> delayed 1.2s confirm)
        wireLog.length = 0;
        notEnabledErrors = 0;
        startSuccesses = 0;
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(8);

        // Complete 500ms false->true settle: rtspStream=true is sent, but HomeBase still reports false for 1200ms
        advanceClock(500);
        await flushAsync(8);
        assert.equal(
          wireLog.filter((w) => w.cmd === 'device.start_rtsp_livestream').length,
          0,
          'Must not call device.start_rtsp_livestream while device.get_properties still reports rtspStream=false'
        );

        // Advance 1000ms (still < 1200ms lag): still waiting, no premature start_rtsp_livestream
        advanceClock(500);
        await flushAsync(8);
        advanceClock(500);
        await flushAsync(8);
        assert.equal(
          wireLog.filter((w) => w.cmd === 'device.start_rtsp_livestream').length,
          0,
          'Must keep waiting across poll steps until HomeBase confirms rtspStream=true'
        );

        // Advance another 500ms (1500ms >= 1200ms lag): get_properties confirms rtspStream=true -> start fires cleanly
        advanceClock(500);
        await flushAsync(10);

        const propWrites = wireLog.filter((w) => w.cmd === 'device.set_property').map((w) => w.detail);
        assert.deepEqual(
          propWrites,
          ['rtspStream=false', 'rtspStream=true'],
          'Retry toggle must not enqueue redundant rtspStream=true writes during stale confirmation reads'
        );
        assert.equal(notEnabledErrors, 0, 'Confirmed toggle must produce zero RTSPPropertyNotEnabledError failures');
        assert.equal(startSuccesses, 1, 'device.start_rtsp_livestream must succeed immediately after confirmation');

        stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);
      } finally {
        t.mock.timers.reset();
      }
    }
  );

  it('RT-79: wakes toggle confirmation immediately on property changed rtspStream=true before poll step', async (t) => {
    // Regression: waiting for a fixed 500ms poll step adds avoidable latency once eufy-security-ws emits
    // property changed (rtspStream=true).
    let fakeNow = 1_760_791_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
    const advanceClock = (/** @type {number} */ ms) => {
      fakeNow += ms;
      t.mock.timers.tick(ms);
    };

    const cam = new Camera({
      serial: 'SN0000000792',
      name: 'porch_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000792',
    });
    cam.applyTelemetryProperties(
      {
        stationSerialNumber: 'HB0000000792',
        rtspStream: true,
        rtspStreamUrl: 'rtsp://192.0.2.79/live1',
        state: 1,
        battery: 88,
      },
      false,
      fakeNow
    );
    cam.updateDiscoveredRtspConfig('HB0000000792', 'rtsp://192.0.2.79/live1', true);
    cam.setRtspPropertyChecked(true);
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);

    let rtspEnabledOnStation = true;
    /** @type {Array<{at: number, cmd: string}>} */
    const startCalls = [];
    /** @type {EventEmitter[]} */
    const wsInstances = [];

    class EventConfirmWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        if (msg.command === 'device.set_property' && msg.name === 'rtspStream' && msg.value === false) {
          rtspEnabledOnStation = false;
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
                    stations: [{serialNumber: 'HB0000000792', connected: true}],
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
                    stationSerialNumber: {value: 'HB0000000792'},
                    rtspStream: {value: rtspEnabledOnStation},
                    rtspStreamUrl: {value: 'rtsp://192.0.2.79/live1'},
                    battery: {value: 88},
                    state: {value: 1},
                  },
                },
              })
            );
            return;
          }
          if (msg.command === 'device.start_rtsp_livestream') {
            startCalls.push({at: fakeNow, cmd: msg.command});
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
            function MockEventConfirmWs() {
              const ws = new EventConfirmWs();
              wsInstances.push(ws);
              return ws;
            }
          )
        ),
      });
      connectWs();
      const ws = wsInstances[0];
      ws.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(8);

      trigger(cam, {reason: 'person detected', ms: 20000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
      runHousekeepingTick(fakeNow);
      await flushAsync(8);

      startCalls.length = 0;
      advanceClock(10500);
      runHousekeepingTick(fakeNow);
      await flushAsync(8);

      // Complete 500ms false->true settle: get_properties still returns false, so waiter sleeps on 500ms step
      advanceClock(500);
      const reenableAt = fakeNow;
      await flushAsync(8);
      assert.equal(startCalls.length, 0, 'Waiter must hold start_rtsp_livestream while rtspStream is still false');

      // 120ms later (< 500ms poll step), WS emits property changed rtspStream=true
      advanceClock(120);
      rtspEnabledOnStation = true;
      ws.emit(
        'message',
        JSON.stringify({
          type: 'event',
          event: {
            source: 'device',
            event: 'property changed',
            serialNumber: cam.getSerial(),
            name: 'rtspStream',
            value: true,
          },
        })
      );
      await flushAsync(8);

      assert.equal(startCalls.length, 1, 'property changed rtspStream=true must wake waiter immediately (<500ms)');
      assert.equal(startCalls[0].at - reenableAt, 120);

      stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      await flushAsync(4);
      advanceClock(500);
      await flushAsync(4);
    } finally {
      t.mock.timers.reset();
    }
  });

  it('RT-79: aborts in-flight RTSP retry before toggling or re-starting once live video is established', async (t) => {
    // Regression: prepareRtspWakeAttempt and startRtspStream only checked isEstablishedRtsp() once before async
    // awaits, so a retry awaiting station.is_connected or cycleRtspStreamProperty tore down an already-live stream.
    let fakeNow = 1_760_792_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
    const advanceClock = (/** @type {number} */ ms) => {
      fakeNow += ms;
      t.mock.timers.tick(ms);
    };

    const cam = new Camera({
      serial: 'SN0000000793',
      name: 'yard_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000793',
    });
    cam.applyTelemetryProperties(
      {
        stationSerialNumber: 'HB0000000793',
        rtspStream: true,
        rtspStreamUrl: 'rtsp://192.0.2.79/live2',
        state: 1,
        battery: 90,
      },
      false,
      fakeNow
    );
    cam.updateDiscoveredRtspConfig('HB0000000793', 'rtsp://192.0.2.79/live2', true);
    cam.setRtspPropertyChecked(true);
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);

    let holdStationCheck = false;
    /** @type {(() => void)|null} */
    let releaseStationCheck = null;
    /** @type {string[]} */
    const retryCommands = [];
    /** @type {EventEmitter[]} */
    const wsInstances = [];

    class LiveRaceWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        retryCommands.push(
          msg.command === 'device.set_property' ? 'set:' + msg.name + '=' + msg.value : String(msg.command)
        );
        if (msg.command === 'station.is_connected' && holdStationCheck) {
          releaseStationCheck = () => {
            this.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {serialNumber: msg.serialNumber, connected: true},
              })
            );
          };
          return;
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
                    stations: [{serialNumber: 'HB0000000793', connected: true}],
                    devices: [],
                  },
                },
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
                    stationSerialNumber: {value: 'HB0000000793'},
                    rtspStream: {value: true},
                    rtspStreamUrl: {value: 'rtsp://192.0.2.79/live2'},
                    battery: {value: 90},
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
            function MockLiveRaceWs() {
              const ws = new LiveRaceWs();
              wsInstances.push(ws);
              return ws;
            }
          )
        ),
      });
      connectWs();
      wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(8);

      trigger(cam, {reason: 'person detected', ms: 30000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
      runHousekeepingTick(fakeNow);
      await flushAsync(8);

      // Hold station.is_connected during Retry 1; live RTSP frame arrives before station check finishes!
      holdStationCheck = true;
      retryCommands.length = 0;
      advanceClock(10500);
      runHousekeepingTick(fakeNow);
      await flushAsync(6);
      assert.ok(releaseStationCheck, 'Retry 1 must be awaiting station.is_connected');

      // Live RTSP video establishes while station.is_connected is in flight (even if restarts were still 1)
      cam.getSession().setGotVideo(true);
      assert.equal(cam.getSession().isEstablishedRtsp(), true);

      const releaseFn = /** @type {() => void} */ (releaseStationCheck);
      releaseStationCheck = null;
      holdStationCheck = false;
      releaseFn();
      await flushAsync(8);
      advanceClock(500);
      await flushAsync(8);

      assert.equal(
        retryCommands.includes('set:rtspStream=false'),
        false,
        'Established live stream must never be torn down by rtspStream=false after station.is_connected resolves'
      );
      assert.equal(
        retryCommands.includes('device.start_rtsp_livestream'),
        false,
        'Established live stream must not receive a redundant device.start_rtsp_livestream from a stale retry'
      );

      stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      await flushAsync(4);
      advanceClock(500);
      await flushAsync(4);
    } finally {
      t.mock.timers.reset();
    }
  });

  it(
    'RT-79: aborts cycleRtspStreamProperty confirmation and skips ' + 'start_rtsp_livestream once live video arrives',
    async (t) => {
      // Regression: if live RTSP video establishes while Retry 1 is inside cycleRtspStreamProperty, confirmation wait
      // must abort cleanly and startRtspStream must not re-dispatch device.start_rtsp_livestream onto the live stream.
      let fakeNow = 1_760_792_500_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000795',
        name: 'patio_cam',
        mode: 'rtsp',
        station_serial: 'HB0000000795',
      });
      cam.applyTelemetryProperties(
        {
          stationSerialNumber: 'HB0000000795',
          rtspStream: true,
          rtspStreamUrl: 'rtsp://192.0.2.79/live5',
          state: 1,
          battery: 87,
        },
        false,
        fakeNow
      );
      cam.updateDiscoveredRtspConfig('HB0000000795', 'rtsp://192.0.2.79/live5', true);
      cam.setRtspPropertyChecked(true);
      const cams = [cam];
      const bySerial = new Map([[cam.getSerial(), cam]]);

      let rtspPropValue = true;
      /** @type {string[]} */
      const retryCommands = [];
      /** @type {EventEmitter[]} */
      const wsInstances = [];

      class CycleLiveRaceWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          if (cb) cb(null);
          retryCommands.push(
            msg.command === 'device.set_property' ? 'set:' + msg.name + '=' + msg.value : String(msg.command)
          );
          if (msg.command === 'device.set_property' && msg.name === 'rtspStream' && msg.value === false) {
            rtspPropValue = false;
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
                      stations: [{serialNumber: 'HB0000000795', connected: true}],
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
                      stationSerialNumber: {value: 'HB0000000795'},
                      rtspStream: {value: rtspPropValue},
                      rtspStreamUrl: {value: 'rtsp://192.0.2.79/live5'},
                      battery: {value: 87},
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
              function MockCycleLiveRaceWs() {
                const ws = new CycleLiveRaceWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(8);

        trigger(cam, {reason: 'person detected', ms: 30000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
        runHousekeepingTick(fakeNow);
        await flushAsync(8);

        // Retry 1 begins cycleRtspStreamProperty (rtspStream=false -> 500ms settle -> rtspStream=true -> confirm wait).
        retryCommands.length = 0;
        advanceClock(10500);
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        assert.equal(retryCommands.includes('set:rtspStream=false'), true);

        // Complete 500ms settle: rtspStream=true sent, confirmation wait starts because rtspPropValue is still false.
        advanceClock(500);
        await flushAsync(8);
        assert.equal(retryCommands.includes('set:rtspStream=true'), true);
        assert.equal(retryCommands.includes('device.start_rtsp_livestream'), false);
        const getPropsBeforeLive = retryCommands.filter((c) => c === 'device.get_properties').length;

        // Live video establishes while confirmation wait is pending -> next step aborts without extra polls or start!
        cam.getSession().setGotVideo(true);
        assert.equal(cam.getSession().isEstablishedRtsp(), true);
        advanceClock(500);
        await flushAsync(8);
        advanceClock(2500);
        await flushAsync(8);

        assert.equal(
          retryCommands.filter((c) => c === 'device.get_properties').length,
          getPropsBeforeLive,
          'Confirmation wait must abort immediately once live video establishes without polling or syncing properties'
        );
        assert.equal(
          retryCommands.includes('device.start_rtsp_livestream'),
          false,
          'startRtspStream must abort after cycleRtspStreamProperty once live video is established'
        );

        stop(cam, 'test cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);
      } finally {
        t.mock.timers.reset();
      }
    }
  );

  it(
    'RT-79: confirms rtspStream=true in RTSPPropertyNotEnabledError ' + 'fallback and resets latch on timeout',
    async (t) => {
      // Regression: RTSPPropertyNotEnabledError fallback retried after 500ms without confirming rtspStream=true,
      // failing a second time when HomeBase needed 1-3s, and left stale latch state on timeout.
      let fakeNow = 1_760_793_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000794',
        name: 'side_cam',
        mode: 'rtsp',
        station_serial: 'HB0000000794',
      });
      const cams = [cam];
      const bySerial = new Map([[cam.getSerial(), cam]]);

      let initialTelemetryMode = true;
      let confirmDelayMs = 1200;
      let enableConfirmAt = 0;
      let rtspEnabledOnStation = false;
      let startAttempts = 0;
      let startSuccesses = 0;
      /** @type {string[]} */
      const setProps = [];
      /** @type {EventEmitter[]} */
      const wsInstances = [];

      class FallbackConfirmWs extends EventEmitter {
        constructor() {
          super();
          this.readyState = 1;
        }
        send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
          const msg = JSON.parse(raw);
          if (cb) cb(null);
          if (msg.command === 'device.set_property') {
            setProps.push(msg.name + '=' + msg.value);
            if (msg.name === 'rtspStream' && msg.value === true) {
              enableConfirmAt = confirmDelayMs >= 0 ? fakeNow + confirmDelayMs : Number.POSITIVE_INFINITY;
            }
          }
          queueMicrotask(() => {
            const confirmed = initialTelemetryMode
              ? true
              : enableConfirmAt > 0 && fakeNow >= enableConfirmAt
                ? true
                : rtspEnabledOnStation;
            if (!initialTelemetryMode && confirmed) {
              rtspEnabledOnStation = true;
            }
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
                      stations: [{serialNumber: 'HB0000000794', connected: true}],
                      devices: [],
                    },
                  },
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
                      stationSerialNumber: {value: 'HB0000000794'},
                      rtspStream: {value: confirmed},
                      rtspStreamUrl: {value: 'rtsp://192.0.2.79/live3'},
                      battery: {value: 82},
                      state: {value: 1},
                    },
                  },
                })
              );
              return;
            }
            if (msg.command === 'device.start_rtsp_livestream') {
              startAttempts += 1;
              if (!confirmed) {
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
              function MockFallbackConfirmWs() {
                const ws = new FallbackConfirmWs();
                wsInstances.push(ws);
                return ws;
              }
            )
          ),
        });
        connectWs();
        wsInstances[0].emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(8);
        await fetchAllCameraTelemetry(false);
        await flushAsync(8);
        assert.equal(cam.hasRtspPropertyChecked(), true);

        // Case A: HomeBase silently dropped rtspStream, and re-enable takes 1200ms to confirm.
        initialTelemetryMode = false;
        rtspEnabledOnStation = false;
        enableConfirmAt = 0;
        confirmDelayMs = 1200;
        setProps.length = 0;
        startAttempts = 0;
        startSuccesses = 0;

        trigger(cam, {reason: 'person detected', ms: 20000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        assert.equal(startAttempts, 1, 'Initial start_rtsp_livestream must reject with RTSPPropertyNotEnabledError');

        // After 500ms settle, HomeBase still reports false -> retry must wait for confirmation instead of failing early
        advanceClock(500);
        await flushAsync(8);
        assert.equal(startAttempts, 1, 'Retry must wait for rtspStream=true confirmation beyond the 500ms settle');

        // Advance 1000ms more (1500ms >= 1200ms delay) -> confirmed, retry fires and succeeds!
        advanceClock(500);
        await flushAsync(8);
        advanceClock(500);
        await flushAsync(10);
        assert.deepEqual(setProps, ['rtspStream=true'], 'Must send exactly one rtspStream=true during fallback');
        assert.equal(startAttempts, 2);
        assert.equal(startSuccesses, 1, 'Retry after delayed confirmation must succeed');
        assert.equal(cam.hasRtspPropertyChecked(), true);

        stop(cam, 'cleanup case A', {preemptedByViewer: false, initiator: 'bridge-test'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);

        // Case B: Confirmation never arrives within 3000ms timeout -> rtspEnabledChecked must remain false
        advanceClock(5000);
        cam.advanceSessionCooldown(fakeNow);
        cam.setRtspPropertyChecked(true);
        rtspEnabledOnStation = false;
        enableConfirmAt = 0;
        confirmDelayMs = -1;
        setProps.length = 0;
        startAttempts = 0;
        startSuccesses = 0;

        trigger(cam, {reason: 'person detected', ms: 20000, kind: 'motion', initiator: 'eufy-event', evPriority: 200});
        runHousekeepingTick(fakeNow);
        await flushAsync(8);
        // 500ms settle + 3000ms confirmation timeout (in 500ms steps)
        for (let i = 0; i < 7; i++) {
          advanceClock(500);
          await flushAsync(8);
        }
        assert.equal(
          cam.hasRtspPropertyChecked(),
          false,
          'rtspEnabledChecked must remain false when fallback confirmation times out'
        );

        stop(cam, 'cleanup case B', {preemptedByViewer: false, initiator: 'bridge-test'});
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);
      } finally {
        t.mock.timers.reset();
      }
    }
  );
});
