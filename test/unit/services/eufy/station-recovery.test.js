// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase station P2P recovery, activity tracking, and SessionAttempt wake guards
 * (src/services/eufy/station-recovery.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {flushAsync} = require('../../../helpers/async');
const {FakeWebSocket, resetFakeWebSocket} = require('../../../helpers/service-mocks');
const {Camera} = require('../../../../src/domain/camera');
const {StreamSession} = require('../../../../src/domain/camera/stream-session');
const {stations} = require('../../../../src/domain/station');
const {configureEufyClientHooks, connectWs, stopWsClient} = require('../../../../src/services/eufy/ws-transport');
const {applyDeviceProperties} = require('../../../../src/services/eufy/telemetry-sync');
const {
  isStationRecycling,
  noteStationActivity,
  recoverUnresponsiveStation,
  ensureStationReadyForP2pRetry,
  prepareRtspWakeAttempt,
  ensureRtspUrlAfterWakeStart,
  refreshMissingRtspUrlOnStart,
  recoverDriverAndStations,
  ensureInitialDriverAndStationsConnected,
} = require('../../../../src/services/eufy/station-recovery');

describe('HomeBase Station Recovery & Wake Attempt Guards (src/services/eufy/station-recovery.js)', () => {
  afterEach(() => {
    resetFakeWebSocket();
  });

  it('reconnects disconnected HomeBase stations and tracks activity in station-recovery.js', async () => {
    // Verify station-recovery sends station.connect when station.is_connected reports connected=false.
    FakeWebSocket.onSend = (sock, msg) => {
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

    assert.equal(isStationRecycling('SN0000000010'), false);
    const recovered = await recoverUnresponsiveStation('SN0000000010', 'wake_timeout', false);
    assert.equal(recovered, true);
    assert.equal(stations.get('SN0000000010').disconnected, false);
    noteStationActivity('SN0000000010');
    assert.equal(stations.get('SN0000000010').known, true);
  });

  it('passes 2-arg (cam, attempt) SessionAttempt guards through station-recovery.js helpers', async () => {
    // Verify station-recovery RTSP/P2P wake helpers take (cam, attempt) instead of 3-arg triples and abort when stale.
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

  it('routes station-recovery.js and telemetry-sync.js session checks via Camera.getSession()', async (t) => {
    // Verify: station-recovery.js and telemetry-sync.js reach StreamSession directly via Camera.getSession().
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
      applyDeviceProperties(cam, {stationSerialNumber: 'T8030P0000000840', state: 1, battery: 85}, false);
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
      const done = await Promise.race([
        ensureInitialDriverAndStationsConnected({
          driver: {connected: false},
          stations: [{serialNumber: 'T8030P0000000841', connected: false}],
        }).then(() => 'completed'),
        new Promise((resolve) => setTimeout(() => resolve('timed_out'), 200)),
      ]);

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
});
