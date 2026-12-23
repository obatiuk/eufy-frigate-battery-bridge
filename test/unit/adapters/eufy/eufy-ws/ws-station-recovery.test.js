// Verify: HomeBase station P2P recovery, activity tracking, and SessionAttempt wake guards
// in src/adapters/eufy/eufy-ws/ws-station-recovery.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase station P2P recovery, activity tracking, and SessionAttempt wake guards
 * (src/adapters/eufy/eufy-ws/ws-station-recovery.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../../helpers/test-env');
const {flushAsync} = require('../../../../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../../helpers/service-mocks');
const {Camera} = require('../../../../../src/domain/camera');
const {StreamSession} = require('../../../../../src/domain/camera/stream-session');
const {stations} = require('../../../../../src/domain/station');
const {
  eufySession,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-transport');
const {applyDeviceProperties} = require('../../../../../src/adapters/eufy/eufy-ws/ws-telemetry');
const {
  isStationRecycling,
  updateStationHealth,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  cycleRtspStreamProperty,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  recordStationWakeTimeout,
  scheduleStationReconnect,
  recoverDriverAndStations,
  ensureInitialDriverAndStationsConnected,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-station-recovery');

describe('HomeBase Station Recovery & Wake Attempt Guards (src/adapters/eufy/eufy-ws/ws-station-recovery.js)', () => {
  afterEach(() => {
    resetFakeWebSocket();
  });

  it('reconnects disconnected HomeBase stations and tracks activity in ws-station-recovery.js', async () => {
    // Verify ws-station-recovery sends station.connect when station.is_connected reports connected=false.
    /** @type {Array<{command: string, serialNumber: string|undefined}>} */
    const sentCommands = [];
    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push({
        command: String(msg.command || ''),
        serialNumber: typeof msg.serialNumber === 'string' ? msg.serialNumber : undefined,
      });
      if (msg.command === 'set_api_schema' || msg.command === 'station.connect') {
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      } else if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {state: {driver: {connected: true}, stations: [], devices: []}},
          })
        );
      } else if (msg.command === 'station.is_connected') {
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: false}})
        );
      }
    };

    configureEufyClientHooks({cams: [], bySerial: new Map(), WebSocket: FakeWebSocket, isShuttingDown: () => false});
    connectWs();
    assert.ok(FakeWebSocket.lastInstance);
    FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    sentCommands.length = 0;
    assert.equal(isStationRecycling('SN0000000010'), false);
    const recovered = await recoverUnresponsiveStation('SN0000000010', 'wake_timeout', false);
    assert.equal(recovered, true);
    assert.deepEqual(sentCommands, [
      {command: 'station.is_connected', serialNumber: 'SN0000000010'},
      {command: 'station.connect', serialNumber: 'SN0000000010'},
    ]);
    assert.equal(stations.get('SN0000000010').disconnected, false);
    noteStationActivity('SN0000000010');
    assert.equal(stations.get('SN0000000010').known, true);
  });

  it('passes 2-arg (cam, attempt) SessionAttempt guards through ws-station-recovery.js helpers', async () => {
    // Verify ws-station-recovery RTSP/P2P wake helpers take (cam, attempt) instead of 3-arg triples and abort
    // when stale.
    assert.equal(ensureStationReadyForP2pRetry.length, 2);
    assert.equal(prepareRtspWakeAttempt.length, 2);
    assert.equal(ensureRtspUrlAfterWakeStart.length, 2);
    assert.equal(refreshMissingRtspUrlOnStart.length, 2);

    const cam = new Camera({
      serial: 'SN0000000804',
      name: 'rtsp_attempt_cam',
      mode: 'rtsp',
      station_serial: 'SN0000000800',
    });
    cam.beginSession('rtsp', 1_000, true);
    const staleAttempt = cam.captureSessionAttempt('rtsp');
    cam.endSession(2_000, {hadVideo: false, closedMode: 'rtsp'});

    FakeWebSocket.onSend = (sock, msg) => {
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
    };
    configureEufyClientHooks({
      cams: [cam],
      bySerial: new Map([[cam.getSerial(), cam]]),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
    });
    connectWs();
    assert.ok(FakeWebSocket.lastInstance);
    FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    FakeWebSocket.lastInstance.sent.length = 0;

    await prepareRtspWakeAttempt(cam, staleAttempt);
    await ensureRtspUrlAfterWakeStart(cam, staleAttempt);
    await ensureStationReadyForP2pRetry(cam, staleAttempt);
    assert.deepEqual(FakeWebSocket.lastInstance.sent, []);
  });

  it('routes ws-station-recovery.js and ws-telemetry.js session checks via Camera.getSession()', async (t) => {
    // Verify: ws-station-recovery.js and ws-telemetry.js reach StreamSession directly via Camera.getSession().
    const cam = new Camera({
      serial: 'SN0000000840',
      name: 'station_active_cam',
      station_serial: 'T8030P0000000840',
      startup_snapshot: false,
    });
    const getSessionSpy = t.mock.method(Camera.prototype, 'getSession');
    const activeVideoSpy = t.mock.method(StreamSession.prototype, 'hasActiveVideoFlow');

    FakeWebSocket.onSend = (sock, msg) => {
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : {connected: true};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      cam.beginSession('p2p', 1_000, true);
      cam.getSession().setGotVideo(true);

      const beforeRecoveryCalls = getSessionSpy.mock.callCount();
      const recycled = await recoverUnresponsiveStation('T8030P0000000840', 'test_active_video', true);
      assert.equal(recycled, false, 'Station with active video flow must not be recycled');
      assert.equal(activeVideoSpy.mock.callCount(), 1);
      assert.equal(getSessionSpy.mock.callCount() > beforeRecoveryCalls, true);

      const beforeSyncCalls = getSessionSpy.mock.callCount();
      applyDeviceProperties(
        cam,
        {stationSerialNumber: 'T8030P0000000840', state: 1, battery: 85},
        {allowCardRebuild: false, fullSync: true}
      );
      assert.equal(getSessionSpy.mock.callCount() > beforeSyncCalls, true);
    } finally {
      cam.endSession(2_000, {hadVideo: true, closedMode: 'p2p'});
      stopWsClient();
    }
  });

  it('connects HomeBase station on startup without awaiting hung driver.connect', async () => {
    // Verify: ensureInitialDriverAndStationsConnected fires driver.connect non-blocking so LAN station.connect
    // completes immediately during a WAN outage while preserving driver.connect -> station.connect wire order.
    const cam = new Camera({
      serial: 'SN0000000841',
      name: 'wan_outage_cam',
      station_serial: 'T8030P0000000841',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      if (msg.command === 'driver.connect') {
        // Simulate hung cloud login during WAN outage: never reply.
        return;
      }
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : {connected: true};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      sentCommands.length = 0;
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timeoutId;
      let done;
      try {
        done = await Promise.race([
          ensureInitialDriverAndStationsConnected({
            driver: {connected: false},
            stations: [{serialNumber: 'T8030P0000000841', connected: false}],
          }).then(() => 'completed'),
          new Promise((resolve) => {
            timeoutId = setTimeout(() => resolve('timed_out'), 200);
          }),
        ]);
      } finally {
        clearTimeout(timeoutId);
      }

      assert.equal(done, 'completed', 'Startup station connect must not block on hung driver.connect');
      const drvIdx = sentCommands.indexOf('driver.connect');
      const stIdx = sentCommands.indexOf('station.connect');
      assert.ok(drvIdx >= 0, 'Expected driver.connect to be dispatched');
      assert.ok(stIdx > drvIdx, 'Expected driver.connect before station.connect');
      assert.equal(stations.get('T8030P0000000841').disconnected, false);
    } finally {
      stopWsClient();
    }
  });

  it('preserves connected HomeBase stations on driver_not_connected ' + 'and recycles on no_reply', async () => {
    // Verify: non-timeout cloud errors keep healthy LAN P2P sessions intact; no_reply still recycles wedged stations.
    const cam = new Camera({
      serial: 'SN0000000842',
      name: 'lan_keep_cam',
      station_serial: 'T8030P0000000842',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sentCommands = [];

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      if (msg.command === 'driver.connect' && sentCommands.length <= 3) {
        return;
      }
      const result =
        msg.command === 'start_listening'
          ? {state: {driver: {connected: true}, stations: [], devices: []}}
          : {connected: true};
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
    };

    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(4);

      sentCommands.length = 0;
      await recoverDriverAndStations('driver.poll_refresh driver_not_connected');
      assert.equal(sentCommands.includes('driver.connect'), true);
      assert.equal(sentCommands.includes('station.is_connected'), true);
      assert.equal(
        sentCommands.includes('station.disconnect'),
        false,
        'Connected HomeBase must not be disconnected on driver_not_connected'
      );

      sentCommands.length = 0;
      FakeWebSocket.onSend = (sock, msg) => {
        sentCommands.push(String(msg.command || ''));
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
        );
      };
      await recoverDriverAndStations('driver.poll_refresh no_reply');
      assert.equal(sentCommands.includes('driver.connect'), true);
      assert.equal(sentCommands.includes('station.disconnect'), true);
      assert.equal(sentCommands.includes('station.connect'), true);
    } finally {
      stopWsClient();
    }
  });

  it(
    'resets rtspEnabledChecked on confirmation timeout and aborts ' + 'prepareRtspWakeAttempt once established live',
    async (t) => {
      // Verify: cycleRtspStreamProperty waits for rtspStream=true confirmation and resets latch on timeout,
      // and prepareRtspWakeAttempt aborts after station.is_connected if session.isEstablishedRtsp() becomes true.
      let fakeNow = 1_865_000_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: fakeNow});
      const advanceClock = (/** @type {number} */ ms) => {
        fakeNow += ms;
        t.mock.timers.tick(ms);
      };

      const cam = new Camera({
        serial: 'SN0000000843',
        name: 'rtsp_guard_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000843',
        startup_snapshot: false,
      });
      cam.updateDiscoveredRtspConfig('T8030P0000000843', 'rtsp://192.0.2.84/live0', true);
      cam.setRtspPropertyChecked(true);

      let rtspPropValue = false;
      let holdStationCheck = false;
      /** @type {(() => void)|null} */
      let releaseStationCheck = null;
      /** @type {string[]} */
      const sentCommands = [];

      FakeWebSocket.onSend = (sock, msg) => {
        sentCommands.push(msg.command === 'device.set_property' ? msg.name + '=' + msg.value : String(msg.command));
        if (msg.command === 'station.is_connected' && holdStationCheck) {
          releaseStationCheck = () => {
            sock.emit(
              'message',
              JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
            );
          };
          return;
        }
        queueMicrotask(() => {
          if (msg.command === 'start_listening') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
            return;
          }
          if (msg.command === 'device.get_properties') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {
                  properties: {
                    stationSerialNumber: {value: 'T8030P0000000843'},
                    rtspStream: {value: rtspPropValue},
                    rtspStreamUrl: {value: 'rtsp://192.0.2.84/live0'},
                  },
                },
              })
            );
            return;
          }
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
          );
        });
      };

      try {
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // 1. cycleRtspStreamProperty times out confirmation when get_properties stays false -> resets latch.
        sentCommands.length = 0;
        const cyclePromise = cycleRtspStreamProperty(cam);
        await flushAsync(4);
        advanceClock(500);
        await flushAsync(4);
        for (let i = 0; i < 6; i++) {
          advanceClock(500);
          await flushAsync(4);
        }
        await cyclePromise;
        assert.equal(cam.hasRtspPropertyChecked(), false);
        assert.deepEqual(
          sentCommands.filter((c) => c.startsWith('rtspStream=')),
          ['rtspStream=false', 'rtspStream=true']
        );

        // 2. prepareRtspWakeAttempt aborts after ensureStationConnected when live video establishes mid-await
        rtspPropValue = true;
        cam.setRtspPropertyChecked(true);
        cam.beginSession('rtsp', fakeNow, true);
        cam.getSession().markRtspAttemptStart(fakeNow);
        cam.getSession().evaluateRtspHealth(fakeNow + 10_500);
        assert.equal(cam.getSession().getRestartCount(), 1);
        const attempt = cam.captureSessionAttempt('rtsp');

        holdStationCheck = true;
        sentCommands.length = 0;
        const prepPromise = prepareRtspWakeAttempt(cam, attempt);
        await flushAsync(4);
        assert.ok(releaseStationCheck, 'prepareRtspWakeAttempt must be awaiting station.is_connected');

        cam.getSession().setGotVideo(true);
        const releaseFn = /** @type {() => void} */ (releaseStationCheck);
        releaseStationCheck = null;
        holdStationCheck = false;
        releaseFn();
        await prepPromise;

        assert.equal(
          sentCommands.includes('rtspStream=false'),
          false,
          'prepareRtspWakeAttempt must not toggle rtspStream=false after session becomes established live'
        );
        cam.endSession(fakeNow + 12_000, {hadVideo: true, closedMode: 'rtsp'});
      } finally {
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );

  it(
    'invokes injected onResumeOfflineEncoder, onRenderCards, and onPushFrame hooks on ' + 'station health updates',
    () => {
      // Verify: updateStationHealth invokes onResumeOfflineEncoder on reconnect and onRenderCards/onPushFrame
      // on health changes with expected camera, reason, and timestamp arguments.
      const cam = new Camera({
        serial: 'SN0000000921',
        name: 'station_hook_cam',
        station_serial: 'T8030P0000000920',
        startup_snapshot: false,
      });
      /** @type {Camera[]} */
      const renderCalls = [];
      /** @type {Array<[Camera, number|undefined]>} */
      const pushCalls = [];
      /** @type {Array<[Camera, string, number|undefined]>} */
      const resumeCalls = [];
      let resumeReturn = false;

      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        onRenderCards: (target) => renderCalls.push(target),
        onPushFrame: (target, now) => pushCalls.push([target, now]),
        onResumeOfflineEncoder: (target, reason, now) => {
          resumeCalls.push([target, reason, now]);
          return resumeReturn;
        },
      });

      try {
        // Disconnect updates health -> renders card and pushes frame with timestamp.
        updateStationHealth('T8030P0000000920', false);
        assert.equal(renderCalls.length, 1);
        assert.equal(renderCalls[0], cam);
        assert.equal(pushCalls.length, 1);
        assert.equal(pushCalls[0][0], cam);
        assert.equal(typeof pushCalls[0][1], 'number');

        // Reconnect with onResumeOfflineEncoder returning true skips redundant card render and push.
        renderCalls.length = 0;
        pushCalls.length = 0;
        resumeReturn = true;
        updateStationHealth('T8030P0000000920', true);
        assert.equal(resumeCalls.length, 1);
        assert.equal(resumeCalls[0][0], cam);
        assert.equal(resumeCalls[0][1], 'HomeBase station (T8030P0000000920) reconnected');
        assert.equal(typeof resumeCalls[0][2], 'number');
        assert.equal(renderCalls.length, 0);
        assert.equal(pushCalls.length, 0);

        // Disconnect again when resume is not triggered -> renders card and pushes frame.
        resumeCalls.length = 0;
        resumeReturn = false;
        updateStationHealth('T8030P0000000920', false);
        assert.equal(renderCalls.length, 1);
        assert.equal(renderCalls[0], cam);
        assert.equal(pushCalls.length, 1);
        assert.equal(pushCalls[0][0], cam);
      } finally {
        eufySession.reset();
      }
    }
  );

  it(
    'Verify: cycleRtspStreamProperty deduplicates concurrent calls and guards ' + 'against WS close mid-settle',
    async (t) => {
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 50_000});
      const cam = new Camera({
        serial: 'SN0000000931',
        name: 'cycle_dedup_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000930',
        startup_snapshot: false,
      });
      cam.setRtspPropertyChecked(true);
      /** @type {Array<{command: string, value?: unknown}>} */
      const sent = [];
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push({command: String(msg.command || ''), value: msg.value});
        queueMicrotask(() => {
          if (msg.command === 'start_listening') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
            return;
          }
          if (msg.command === 'device.get_properties') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {properties: {rtspStream: {value: true}, rtspStreamUrl: {value: 'rtsp://192.0.2.31/live0'}}},
              })
            );
            return;
          }
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        });
      };
      try {
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // Concurrent dedup: only one false -> true toggle pair sent.
        sent.length = 0;
        const p1 = cycleRtspStreamProperty(cam);
        const p2 = cycleRtspStreamProperty(cam);
        await flushAsync(4);
        t.mock.timers.tick(500);
        await flushAsync(6);
        await Promise.all([p1, p2]);
        assert.deepEqual(
          sent.filter((m) => m.command === 'device.set_property').map((m) => m.value),
          [false, true]
        );

        // WS closes mid-settle: does not send rtspStream=true and resets rtspPropertyChecked.
        sent.length = 0;
        const closedCycle = cycleRtspStreamProperty(cam);
        await flushAsync(4);
        FakeWebSocket.lastInstance.close();
        t.mock.timers.tick(500);
        await closedCycle;
        assert.deepEqual(
          sent.filter((m) => m.command === 'device.set_property').map((m) => m.value),
          [false]
        );
        assert.equal(cam.hasRtspPropertyChecked(), false);
      } finally {
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );

  it(
    'Verify: scheduleStationReconnect retries disconnected stations and ' +
      'ensureStationConnected escalates no_reply and connect failure',
    async (t) => {
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 60_000});
      const cam = new Camera({
        serial: 'SN0000000932',
        name: 'st_reconnect_cam',
        station_serial: 'T8030P0000000932',
        startup_snapshot: false,
      });
      /** @type {string[]} */
      const sent = [];
      let isConnectedReply = 'connected';
      let connectShouldSucceed = true;
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push(String(msg.command || ''));
        queueMicrotask(() => {
          if (msg.command === 'start_listening') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
            return;
          }
          if (msg.command === 'station.is_connected') {
            if (isConnectedReply === 'no_reply') {
              sock.emit(
                'message',
                JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'no_reply'})
              );
              return;
            }
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {connected: isConnectedReply === 'connected'},
              })
            );
            return;
          }
          if (msg.command === 'station.connect') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: connectShouldSucceed,
                errorCode: connectShouldSucceed ? undefined : 'failed',
              })
            );
            return;
          }
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
          );
        });
      };
      try {
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // Empty station is a no-op.
        sent.length = 0;
        scheduleStationReconnect('');
        t.mock.timers.tick(10_000);
        await flushAsync(4);
        assert.deepEqual(
          sent.filter((c) => c.startsWith('station.')),
          []
        );

        // station.connect failure inside ensureStationConnected schedules follow-up reconnect.
        sent.length = 0;
        isConnectedReply = 'disconnected';
        connectShouldSucceed = false;
        await ensureInitialDriverAndStationsConnected({driver: {connected: true}, stations: []});
        assert.deepEqual(sent.slice(0, 3), ['driver.is_connected', 'station.is_connected', 'station.connect']);
        sent.length = 0;
        t.mock.timers.tick(10_000);
        await flushAsync(6);
        assert.equal(sent.includes('station.is_connected'), true);
        assert.equal(sent.includes('station.connect'), true);

        // no_reply from station.is_connected escalates to recoverUnresponsiveStation (disconnect -> connect).
        sent.length = 0;
        isConnectedReply = 'no_reply';
        connectShouldSucceed = true;
        await ensureInitialDriverAndStationsConnected({driver: {connected: true}, stations: []});
        assert.equal(sent.includes('station.disconnect'), true);
        assert.equal(sent.includes('station.connect'), true);
      } finally {
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );

  it(
    'Verify: ensureStationReadyForP2pRetry checks connectivity on retry 1 and ' +
      'recycles only when unheard on retry >= 2',
    async () => {
      const cam = new Camera({
        serial: 'SN0000000933',
        name: 'p2p_retry_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000933',
        startup_snapshot: false,
      });
      /** @type {string[]} */
      const sent = [];
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push(String(msg.command || ''));
        const result =
          msg.command === 'start_listening'
            ? {state: {driver: {connected: true}, stations: [], devices: []}}
            : {connected: true};
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
      };
      try {
        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(4);

        // First wake attempt skips connectivity check.
        sent.length = 0;
        cam.beginSession('p2p', 1_000, false);
        const attempt = cam.captureSessionAttempt('p2p');
        await ensureStationReadyForP2pRetry(cam, attempt);
        assert.deepEqual(sent, []);

        // Retry 1 checks station.is_connected without disconnecting.
        sent.length = 0;
        cam.getSession().evaluateP2pHealth(21_000, {maxRetries: 5});
        await ensureStationReadyForP2pRetry(cam, attempt);
        assert.deepEqual(sent, ['station.is_connected']);

        // Retry 2 without device replies recycles via station.disconnect -> station.connect.
        sent.length = 0;
        cam.getSession().evaluateP2pHealth(41_000, {maxRetries: 5});
        await ensureStationReadyForP2pRetry(cam, attempt);
        assert.deepEqual(sent, ['station.is_connected', 'station.disconnect', 'station.connect']);

        // Retry 3 after device reply only checks station.is_connected.
        sent.length = 0;
        stations.resetRecovery();
        cam.getSession().evaluateP2pHealth(61_000, {maxRetries: 5});
        cam.getSession().markDeviceHeard();
        await ensureStationReadyForP2pRetry(cam, attempt);
        assert.deepEqual(sent, ['station.is_connected']);
        cam.endSession(5_000, {hadVideo: false, closedMode: 'p2p'});
      } finally {
        stopWsClient();
      }
    }
  );

  it('Verify: prepareRtspWakeAttempt handles first-wake enablement and retry toggle + refresh', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 70_000});
    const cam = new Camera({
      serial: 'SN0000000934',
      name: 'rtsp_prep_cam',
      mode: 'rtsp',
      station_serial: 'T8030P0000000934',
      startup_snapshot: false,
    });
    /** @type {string[]} */
    const sent = [];
    let replyUrl = '';
    FakeWebSocket.onSend = (sock, msg) => {
      sent.push(msg.command === 'device.set_property' ? msg.name + '=' + msg.value : String(msg.command));
      queueMicrotask(() => {
        if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {state: {driver: {connected: true}, stations: [], devices: []}},
            })
          );
          return;
        }
        if (msg.command === 'device.get_properties') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {
                properties: {
                  stationSerialNumber: {value: 'T8030P0000000934'},
                  rtspStream: {value: true},
                  rtspStreamUrl: {value: replyUrl},
                },
              },
            })
          );
          return;
        }
        sock.emit(
          'message',
          JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
        );
      });
    };
    try {
      configureEufyClientHooks({
        cams: [cam],
        bySerial: new Map([[cam.getSerial(), cam]]),
        WebSocket: FakeWebSocket,
        isShuttingDown: () => false,
      });
      connectWs();
      assert.ok(FakeWebSocket.lastInstance);
      FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
      await flushAsync(6);

      // First wake with missing rtspUrl sends rtspStream=true and refreshes missing URL.
      replyUrl = 'rtsp://192.0.2.34/live0';
      sent.length = 0;
      cam.beginSession('rtsp', 70_000, true);
      const attempt = cam.captureSessionAttempt('rtsp');
      await prepareRtspWakeAttempt(cam, attempt);
      assert.equal(sent.includes('rtspStream=true'), true);
      assert.equal(cam.getRtspUrl(), 'rtsp://192.0.2.34/live0');

      // First wake when both rtspPropertyChecked and rtspUrl exist sends zero RPCs.
      cam.setRtspPropertyChecked(true);
      sent.splice(0);
      await prepareRtspWakeAttempt(cam, attempt);
      assert.equal(sent.length, 0);

      // Retry 1 checks station, toggles rtspStream false -> true, confirms, and refreshes device.get_properties.
      cam.getSession().markRtspAttemptStart(70_000);
      cam.getSession().evaluateRtspHealth(80_500);
      sent.splice(0);
      const retryPromise = prepareRtspWakeAttempt(cam, attempt);
      await flushAsync(6);
      t.mock.timers.tick(500);
      await flushAsync(8);
      await retryPromise;
      assert.equal(sent.includes('station.is_connected'), true);
      assert.deepEqual(
        sent.filter((c) => c.startsWith('rtspStream=')),
        ['rtspStream=false', 'rtspStream=true']
      );
      assert.equal(sent.includes('device.get_properties'), true);
      cam.endSession(81_000, {hadVideo: true, closedMode: 'rtsp'});
    } finally {
      t.mock.timers.reset();
      stopWsClient();
    }
  });

  it(
    'Verify: ensureRtspUrlAfterWakeStart, refreshMissingRtspUrlOnStart, ' +
      'recordStationWakeTimeout, and startup station edge cases',
    async (t) => {
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 90_000});
      const cam = new Camera({
        serial: 'SN0000000935',
        name: 'rtsp_url_recovery_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000935',
        startup_snapshot: false,
      });
      /** @type {string[]} */
      const sent = [];
      let replyUrl = '';
      FakeWebSocket.onSend = (sock, msg) => {
        sent.push(msg.command === 'device.set_property' ? msg.name + '=' + msg.value : String(msg.command));
        queueMicrotask(() => {
          if (msg.command === 'start_listening') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {state: {driver: {connected: true}, stations: [], devices: []}},
              })
            );
            return;
          }
          if (msg.command === 'device.get_properties') {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {
                  properties: {
                    stationSerialNumber: {value: 'T8030P0000000935'},
                    rtspStream: {value: true},
                    rtspStreamUrl: {value: replyUrl},
                  },
                },
              })
            );
            return;
          }
          if (msg.command === 'station.connect' && msg.serialNumber === 'T8030P0000000936') {
            sock.emit(
              'message',
              JSON.stringify({type: 'result', messageId: msg.messageId, success: false, errorCode: 'conn_fail'})
            );
            return;
          }
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {connected: true}})
          );
        });
      };
      try {
        // recordStationWakeTimeout no-ops while WS is not ready.
        await recordStationWakeTimeout('T8030P0000000935', 'error/watchdog-timeout');
        assert.equal(sent.length, 0);

        configureEufyClientHooks({
          cams: [cam],
          bySerial: new Map([[cam.getSerial(), cam]]),
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
        await flushAsync(6);

        // ensureRtspUrlAfterWakeStart refreshes empty URL, recycles on retry 1 empty URL, and restarts stream.
        cam.beginSession('rtsp', 90_000, true);
        cam.getSession().markRtspAttemptStart(90_000);
        cam.getSession().evaluateRtspHealth(100_500);
        const attempt = cam.captureSessionAttempt('rtsp');
        sent.length = 0;
        await ensureRtspUrlAfterWakeStart(cam, attempt);
        assert.equal(sent.includes('device.get_properties'), true);
        assert.equal(sent.includes('station.disconnect'), true);
        assert.equal(sent.includes('station.connect'), true);
        assert.equal(sent.includes('rtspStream=true'), true);
        assert.equal(sent.includes('device.start_rtsp_livestream'), true);

        // refreshMissingRtspUrlOnStart toggles rtspStream when URL remains empty, and skips toggle when populated.
        sent.length = 0;
        const togglePromise = refreshMissingRtspUrlOnStart(cam, attempt);
        await flushAsync(6);
        t.mock.timers.tick(500);
        await flushAsync(8);
        await togglePromise;
        assert.deepEqual(
          sent.filter((c) => c.startsWith('rtspStream=')),
          ['rtspStream=false', 'rtspStream=true']
        );

        replyUrl = 'rtsp://192.0.2.35/live0';
        sent.length = 0;
        await refreshMissingRtspUrlOnStart(cam, attempt);
        assert.equal(cam.getRtspUrl(), 'rtsp://192.0.2.35/live0');
        assert.deepEqual(
          sent.filter((c) => c.startsWith('rtspStream=')),
          []
        );
        cam.endSession(101_000, {hadVideo: true, closedMode: 'rtsp'});

        // recordStationWakeTimeout no-ops on empty stationSn, otherwise recycles station.
        sent.splice(0);
        await recordStationWakeTimeout('', 'error/watchdog-timeout');
        assert.equal(sent.length, 0);
        stations.resetRecovery();
        await recordStationWakeTimeout('T8030P0000000935', 'error/watchdog-timeout');
        assert.equal(sent.includes('station.disconnect'), true);
        assert.equal(sent.includes('station.connect'), true);

        // ensureInitialDriverAndStationsConnected: driver.is_connected check, string station, failing connect.
        sent.length = 0;
        await ensureInitialDriverAndStationsConnected({
          stations: ['T8030P0000000937', {serialNumber: 'T8030P0000000936', connected: false}, 123],
        });
        assert.equal(sent.includes('driver.is_connected'), true);
        assert.equal(sent.includes('station.connect'), true);
        assert.equal(sent.includes('station.is_connected'), true);
      } finally {
        t.mock.timers.reset();
        stopWsClient();
      }
    }
  );
});
