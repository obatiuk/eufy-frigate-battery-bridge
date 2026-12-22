// Verify: EufyWsPlatform contract compliance, vendor RPC error mapping, RTSP/P2P start/stop guards,
// backfill query/download delegation, and station recovery in src/adapters/eufy/eufy-ws/index.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit and contract tests for EufyWsPlatform (src/adapters/eufy/eufy-ws/index.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../../../helpers/test-env');
const {flushAsync} = require('../../../../helpers/async');
const {Camera} = require('../../../../../src/domain/camera');
const {stations} = require('../../../../../src/domain/station');
const {log} = require('../../../../../src/infra/logger');
const {EUFY_ERROR_CODES} = require('../../../../../src/adapters/eufy/contract');
const {assertEufyPlatformContract} = require('../contract.test');
const {
  EUFY_WS_CAPABILITIES,
  EufyWsPlatform,
  mapEufyErrorCode,
  callStartLivestreamGuarded,
} = require('../../../../../src/adapters/eufy/eufy-ws');
const {
  EufyWsSession,
  eufySession,
  resetEufyWsSession,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-transport');

/**
 * Minimal fake WebSocket that records outbound RPC commands and answers via `replyFor`.
 */
class ScriptedWs extends EventEmitter {
  /** @type {ScriptedWs|null} */
  static last = null;
  /** @type {((msg: Record<string, unknown>) => Record<string, unknown>)|null} */
  static replyFor = null;
  /** @type {Array<Record<string, unknown>>} */
  static sent = [];

  constructor() {
    super();
    this.readyState = 1;
    ScriptedWs.last = this;
  }

  /**
   * @param {string} raw - Serialized JSON-RPC frame.
   * @param {(err?: Error|null) => void} [cb] - Optional send callback.
   */
  send(raw, cb) {
    const msg = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
    ScriptedWs.sent.push(msg);
    if (cb) cb(null);
    setImmediate(() => {
      const base =
        msg.command === 'start_listening'
          ? {success: true, result: {state: {driver: {connected: true}, stations: [], devices: []}}}
          : msg.command === 'station.is_connected'
            ? {success: true, result: {connected: true}}
            : {success: true, result: {}};
      const reply = ScriptedWs.replyFor ? ScriptedWs.replyFor(msg) : base;
      this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, ...reply}));
    });
  }

  close() {
    this.readyState = 3;
  }
}

/**
 * @param {EufyWsSession} session - Target session instance.
 * @param {Camera[]} cams - Configured cameras.
 * @returns {Promise<ScriptedWs>}
 */
async function connectScriptedSession(session, cams) {
  ScriptedWs.sent = [];
  ScriptedWs.replyFor = null;
  ScriptedWs.last = null;
  session.configureHooks({
    cams,
    bySerial: new Map(cams.map((c) => [c.getSerial(), c])),
    isShuttingDown: () => false,
    WebSocket: /** @type {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
      /** @type {unknown} */ (ScriptedWs)
    ),
  });
  session.connect();
  const ws = /** @type {ScriptedWs|null} */ (ScriptedWs.last);
  assert.ok(ws);
  ws.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
  await flushAsync(8);
  return ws;
}

describe('EufyWsPlatform Adapter (src/adapters/eufy/eufy-ws/index.js)', () => {
  afterEach(() => {
    ScriptedWs.replyFor = null;
    ScriptedWs.sent = [];
    resetEufyWsSession();
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('Verify: passes assertEufyPlatformContract with frozen capabilities and version checks', () => {
    const session = new EufyWsSession();
    const platform = /** @type {EufyWsPlatform} */ (
      assertEufyPlatformContract(() => new EufyWsPlatform({session, isShuttingDown: () => false}))
    );
    assert.equal(platform.getCapabilities(), EUFY_WS_CAPABILITIES);
    assert.equal(Object.isFrozen(EUFY_WS_CAPABILITIES), true);
    assert.deepEqual(EUFY_WS_CAPABILITIES, {
      supportsRtsp: true,
      supportsBackfillQuery: true,
      supportsSpotlightControl: true,
      supportsPowerModeSync: true,
      supportsStreamingQualitySync: true,
      supportsStationRecycle: true,
      supportsFaceRecognition: true,
      supportsVersionCheck: true,
      supportsPtzControl: true,
    });

    assert.equal(platform.validateVersion({serverVersion: '1.9.9', maxSchemaVersion: 18}).ok, true);
    assert.equal(platform.validateVersion({serverVersion: '1.9.8', maxSchemaVersion: 17}).ok, false);
    session.reset();
  });

  it('Verify: maps vendor RPC error codes to canonical EUFY_ERROR_CODES', () => {
    assert.equal(mapEufyErrorCode('ws_closed'), EUFY_ERROR_CODES.CLOSED);
    assert.equal(mapEufyErrorCode('no_reply'), EUFY_ERROR_CODES.TIMEOUT);
    assert.equal(mapEufyErrorCode('already_connected'), EUFY_ERROR_CODES.ALREADY_CONNECTED);
    assert.equal(mapEufyErrorCode('driver_not_connected'), EUFY_ERROR_CODES.DRIVER_OFFLINE);
    assert.equal(mapEufyErrorCode('station_not_connected'), EUFY_ERROR_CODES.DRIVER_OFFLINE);
    assert.equal(mapEufyErrorCode('device_invalid_property_value'), EUFY_ERROR_CODES.INVALID_VALUE);
    assert.equal(mapEufyErrorCode('device_invalid_property'), EUFY_ERROR_CODES.NOT_SUPPORTED);
    assert.equal(mapEufyErrorCode('device_not_supported'), EUFY_ERROR_CODES.NOT_SUPPORTED);
    assert.equal(mapEufyErrorCode('device_property_not_supported'), EUFY_ERROR_CODES.NOT_SUPPORTED);
    assert.equal(mapEufyErrorCode('read_only_property'), EUFY_ERROR_CODES.NOT_SUPPORTED);
    assert.equal(mapEufyErrorCode('something_else'), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode(''), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode(null), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode(undefined), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode(42), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode({}), EUFY_ERROR_CODES.FAILED);
    assert.equal(mapEufyErrorCode('  WS_CLOSED  '), EUFY_ERROR_CODES.CLOSED);
    assert.equal(mapEufyErrorCode('\tNo_Reply\n'), EUFY_ERROR_CODES.TIMEOUT);
    assert.equal(mapEufyErrorCode('  READ_ONLY_PROPERTY '), EUFY_ERROR_CODES.NOT_SUPPORTED);
  });

  it('Verify: implements camera-centric station, query, download, and connectivity operations', async () => {
    const camA = new Camera({
      serial: 'SN0000000951',
      name: 'ws_cam_a',
      mode: 'backfill',
      station_serial: 'T8030P0000000950',
      startup_snapshot: false,
    });
    const camB = new Camera({
      serial: 'SN0000000952',
      name: 'ws_cam_b',
      mode: 'p2p',
      station_serial: 'T8030P0000000950',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});

    try {
      await connectScriptedSession(eufySession, [camA, camB]);
      ScriptedWs.sent = [];

      assert.equal(platform.isReady(), true);
      assert.equal(platform.isConnectionRecycling(camA), false);

      // Connectivity fan-out updates both sibling cameras on the same HomeBase station.
      platform.onCameraConnectivity(camA, false);
      assert.equal(camA.getTelemetry().isStationConnected(), false);
      assert.equal(camB.getTelemetry().isStationConnected(), false);
      platform.noteActivity(camA);
      assert.equal(camA.getTelemetry().isStationConnected(), true);
      assert.equal(camB.getTelemetry().isStationConnected(), true);

      // queryRecordings resolves stationSn from cam internally and invokes date + latest queries.
      const queryRes = await platform.queryRecordings(camA, {startDate: '20261218', endDate: '20261220'}, true);
      assert.equal(queryRes.ok, true);
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['station.connect', 'station.database_query_by_date', 'station.database_query_latest_info']
      );
      assert.equal(ScriptedWs.sent[1].serialNumber, 'T8030P0000000950');

      // startDownload / cancelDownload / setSpotlightEnabled / recoverConnection / recordWakeTimeout
      ScriptedWs.sent = [];
      const dlRes = await platform.startDownload(camA, {storagePath: '/zx/clip.zxvideo', cipherId: 3, clipMs: 1000});
      assert.equal(dlRes.ok, true);
      const cancelRes = await platform.cancelDownload(camA);
      assert.equal(cancelRes.ok, true);
      const lightRes = await platform.setSpotlightEnabled(camA, false);
      assert.equal(lightRes.ok, true);
      assert.equal(ScriptedWs.sent[0].command, 'device.start_download');
      assert.equal(ScriptedWs.sent[1].command, 'device.cancel_download');
      assert.equal(ScriptedWs.sent[2].command, 'device.set_property');
      assert.equal(ScriptedWs.sent[2].name, 'light');
      assert.equal(ScriptedWs.sent[2].value, false);

      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'station.is_connected'
          ? {success: true, result: {connected: false}}
          : {success: true, result: {}};
      const recovered = await platform.recoverConnection(camA, 'test recycle');
      assert.equal(recovered, true);
      assert.deepEqual(
        ScriptedWs.sent.map((m) => ({command: m.command, serialNumber: m.serialNumber})),
        [
          {command: 'station.is_connected', serialNumber: 'T8030P0000000950'},
          {command: 'station.connect', serialNumber: 'T8030P0000000950'},
        ]
      );
      ScriptedWs.replyFor = null;

      ScriptedWs.sent = [];
      await platform.recordWakeTimeout(camA, 'error/watchdog-timeout');
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.disconnect'),
        true
      );
    } finally {
      resetEufyWsSession();
    }
  });

  it('Verify: consolidates RTSP toggle and observed-true state inside EufyWsSession', () => {
    const cam = new Camera({serial: 'SN0000000953', name: 'ws_rtsp_state', mode: 'rtsp', startup_snapshot: false});
    const sessionA = new EufyWsSession();
    const sessionB = new EufyWsSession();
    sessionA.markRtspCheckedByObservedTrue(cam);
    assert.equal(sessionA.isRtspCheckedByObservedTrue(cam), true);
    assert.equal(sessionB.isRtspCheckedByObservedTrue(cam), false);
    sessionA.reset();
    assert.equal(sessionA.isRtspCheckedByObservedTrue(cam), false);
    sessionB.reset();
  });

  it('Verify: callStartLivestreamGuarded stops newly woken streams when preempted mid-RPC', async () => {
    const cam = new Camera({serial: 'SN0000000954', name: 'ws_guarded_p2p', mode: 'p2p', startup_snapshot: false});
    const session = new EufyWsSession();
    try {
      await connectScriptedSession(session, [cam]);
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_livestream') {
          cam.endSession(Date.now(), {hadVideo: false, closedMode: 'p2p'});
        }
        return {success: true, result: {}};
      };
      cam.beginSession('p2p', 1000, false);
      const attempt = cam.captureSessionAttempt();
      const out = await callStartLivestreamGuarded(cam, attempt, {isRetry: false, session});
      assert.equal(out.preempted, true);
      assert.equal(out.stoppedByGuard, true);
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.start_livestream', 'device.stop_livestream']
      );

      // isRetry: true preemption with success logs restarted stream / retry and stops stream.
      /** @type {string[]} */
      const infos = [];
      const origInfo = log.info;
      log.info = (_scope, ...args) => infos.push(args.join(' '));
      try {
        ScriptedWs.sent = [];
        cam.beginSession('p2p', 2000, false);
        const retryAttempt = cam.captureSessionAttempt();
        const retryOut = await callStartLivestreamGuarded(cam, retryAttempt, {isRetry: true, session});
        assert.equal(retryOut.preempted, true);
        assert.equal(retryOut.stoppedByGuard, true);
        assert.deepEqual(
          ScriptedWs.sent.map((m) => m.command),
          ['device.start_livestream', 'device.stop_livestream']
        );
        assert.equal(
          infos.some((line) => line.includes('restarted stream') && line.includes('during retry')),
          true
        );
      } finally {
        log.info = origInfo;
      }

      // Preempted mid-RPC when start_livestream fails -> stoppedByGuard: false and no stop_livestream.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_livestream') {
          cam.endSession(Date.now(), {hadVideo: false, closedMode: 'p2p'});
          return {success: false, errorCode: 'failed_wake'};
        }
        return {success: true, result: {}};
      };
      cam.beginSession('p2p', 3000, false);
      const failAttempt = cam.captureSessionAttempt();
      const failOut = await callStartLivestreamGuarded(cam, failAttempt, {isRetry: false, session});
      assert.equal(failOut.preempted, true);
      assert.equal(failOut.stoppedByGuard, false);
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.start_livestream']
      );

      // Non-preempted success.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = () => ({success: true, result: {}});
      cam.beginSession('p2p', 4000, false);
      const okAttempt = cam.captureSessionAttempt();
      const okOut = await callStartLivestreamGuarded(cam, okAttempt, {isRetry: false, session});
      assert.equal(okOut.preempted, false);
      assert.equal(okOut.stoppedByGuard, false);
      assert.equal(okOut.response.success, true);
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.start_livestream']
      );
      cam.endSession(4100, {hadVideo: true, closedMode: 'p2p'});
    } finally {
      resetEufyWsSession();
    }
  });

  it('Verify: startLiveStream handles already_running restart, preemption, and wake RPC recovery', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 10_000});
    const cam = new Camera({
      serial: 'SN0000000961',
      name: 'ws_start_live',
      mode: 'p2p',
      station_serial: 'T8030P0000000960',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [cam]);

      // 1. already_running triggers stop_livestream, 1000ms settle, and successful restart.
      let startCalls = 0;
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_livestream') {
          startCalls += 1;
          return startCalls === 1 ? {success: false, errorCode: 'already_running'} : {success: true, result: {}};
        }
        return {success: true, result: {}};
      };
      /** @type {string[]} */
      const staleWarns = [];
      const origWarn = log.warn;
      log.warn = (_scope, ...args) => staleWarns.push(args.join(' '));
      cam.beginSession('p2p', 10_000, false);
      const restartPromise = platform.startLiveStream(cam, cam.captureSessionAttempt());
      await flushAsync(4);
      t.mock.timers.tick(1000);
      const restartRes = await restartPromise;
      log.warn = origWarn;
      assert.deepEqual(restartRes, {ok: true});
      assert.equal(
        staleWarns.some((m) => m.includes('initiator=bridge/stale-stream')),
        true
      );
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.start_livestream', 'device.stop_livestream', 'device.start_livestream']
      );
      cam.endSession(11_000, {hadVideo: true, closedMode: 'p2p'});

      // 2. Preempted during the 1000ms restart sleep -> closed/stopped_by_guard without second start.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'device.start_livestream'
          ? {success: false, errorCode: 'already_running'}
          : {success: true, result: {}};
      cam.beginSession('p2p', 12_000, false);
      const sleepAbortPromise = platform.startLiveStream(cam, cam.captureSessionAttempt());
      await flushAsync(4);
      cam.endSession(12_500, {hadVideo: false, closedMode: 'p2p'});
      t.mock.timers.tick(1000);
      const sleepAbortRes = await sleepAbortPromise;
      assert.deepEqual(sleepAbortRes, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.start_livestream', 'device.stop_livestream']
      );

      // 3. no_reply failure invokes recoverUnresponsiveStation on the backing station.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_livestream') {
          return {success: false, errorCode: 'no_reply'};
        }
        if (msg.command === 'station.is_connected') {
          return {success: true, result: {connected: true}};
        }
        return {success: true, result: {}};
      };
      cam.beginSession('p2p', 13_000, false);
      const noReplyRes = await platform.startLiveStream(cam, cam.captureSessionAttempt());
      await flushAsync(8);
      assert.deepEqual(noReplyRes, {ok: false, errorCode: 'timeout', detail: 'no_reply'});
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.disconnect' && m.serialNumber === 'T8030P0000000960'),
        true
      );
      cam.endSession(13_500, {hadVideo: false, closedMode: 'p2p'});

      // 4. Non-timeout failure does not trigger station recovery.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'device.start_livestream'
          ? {success: false, errorCode: 'unknown_error'}
          : {success: true, result: {}};
      cam.beginSession('p2p', 14_000, false);
      const otherFailRes = await platform.startLiveStream(cam, cam.captureSessionAttempt());
      await flushAsync(4);
      assert.deepEqual(otherFailRes, {ok: false, errorCode: 'failed', detail: 'unknown_error'});
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.is_connected'),
        false
      );
      cam.endSession(14_500, {hadVideo: false, closedMode: 'p2p'});
    } finally {
      t.mock.timers.reset();
      resetEufyWsSession();
    }
  });

  it('Verify: stopLiveStream suppresses benign errors and debug-logs unexpected error codes', async () => {
    const cam = new Camera({serial: 'SN0000000962', name: 'ws_stop_live', mode: 'p2p', startup_snapshot: false});
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    /** @type {string[]} */
    const debugs = [];
    const origDebug = log.debug;
    log.debug = (_scope, ...args) => debugs.push(args.join(' '));
    try {
      await connectScriptedSession(eufySession, [cam]);
      debugs.length = 0;
      ScriptedWs.replyFor = () => ({success: true, result: {}});
      assert.deepEqual(await platform.stopLiveStream(cam, 'idle'), {ok: true});

      ScriptedWs.replyFor = () => ({success: false, errorCode: 'not_running'});
      assert.deepEqual(await platform.stopLiveStream(cam, 'idle'), {
        ok: false,
        errorCode: 'failed',
        detail: 'not_running',
      });
      assert.equal(debugs.length, 0);

      ScriptedWs.replyFor = () => ({success: false, errorCode: 'device_busy'});
      assert.deepEqual(await platform.stopLiveStream(cam, 'idle'), {
        ok: false,
        errorCode: 'failed',
        detail: 'device_busy',
      });
      assert.equal(
        debugs.some((line) => line.includes('errorCode=device_busy')),
        true
      );
    } finally {
      log.debug = origDebug;
      resetEufyWsSession();
    }
  });

  it('Verify: startRtspStream retries after not_enabled, handles abort, and recovers on timeout', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 20_000});
    const cam = new Camera({
      serial: 'SN0000000963',
      name: 'ws_start_rtsp',
      mode: 'rtsp',
      station_serial: 'T8030P0000000963',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [cam]);

      // 1. rtsp_property_not_enabled re-enables rtspStream=true, confirms, and retries start_rtsp_livestream.
      let rtspStartCount = 0;
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_rtsp_livestream') {
          rtspStartCount += 1;
          return rtspStartCount === 1
            ? {success: false, errorCode: 'rtsp_property_not_enabled'}
            : {success: true, result: {}};
        }
        if (msg.command === 'device.get_properties') {
          return {
            success: true,
            result: {
              properties: {
                stationSerialNumber: {value: 'T8030P0000000963'},
                rtspStream: {value: true},
                rtspStreamUrl: {value: 'rtsp://192.0.2.63/live0'},
              },
            },
          };
        }
        return {success: true, result: {}};
      };
      cam.beginSession('rtsp', 20_000, true);
      const retryPromise = platform.startRtspStream(cam, cam.captureSessionAttempt());
      await flushAsync(6);
      t.mock.timers.tick(500);
      await flushAsync(6);
      const retryRes = await retryPromise;
      assert.deepEqual(retryRes, {ok: true});
      assert.equal(cam.hasRtspPropertyChecked(), true);
      assert.deepEqual(ScriptedWs.sent.filter((m) => m.command === 'device.start_rtsp_livestream').length, 2);
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'device.set_property' && m.name === 'rtspStream' && m.value === true),
        true
      );
      cam.endSession(21_000, {hadVideo: true, closedMode: 'rtsp'});

      // 2. Abort during the 500ms settle pause returns closed/stopped_by_guard without second start.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'device.start_rtsp_livestream'
          ? {success: false, errorCode: 'rtsp_property_not_enabled'}
          : {success: true, result: {}};
      cam.beginSession('rtsp', 22_000, true);
      const abortPromise = platform.startRtspStream(cam, cam.captureSessionAttempt());
      await flushAsync(6);
      cam.endSession(22_200, {hadVideo: false, closedMode: 'rtsp'});
      t.mock.timers.tick(500);
      const abortRes = await abortPromise;
      assert.deepEqual(abortRes, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});
      assert.equal(ScriptedWs.sent.filter((m) => m.command === 'device.start_rtsp_livestream').length, 1);

      // 3. station_not_connected triggers recovery, whereas already_running does not.
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'device.start_rtsp_livestream') {
          return {success: false, errorCode: 'station_not_connected'};
        }
        if (msg.command === 'station.is_connected') {
          return {success: true, result: {connected: true}};
        }
        return {success: true, result: {}};
      };
      cam.beginSession('rtsp', 23_000, true);
      const recoverRes = await platform.startRtspStream(cam, cam.captureSessionAttempt());
      await flushAsync(8);
      assert.deepEqual(recoverRes, {ok: false, errorCode: 'driver_offline', detail: 'station_not_connected'});
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.disconnect' && m.serialNumber === 'T8030P0000000963'),
        true
      );
      cam.endSession(23_500, {hadVideo: false, closedMode: 'rtsp'});

      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'device.start_rtsp_livestream'
          ? {success: false, errorCode: 'already_running'}
          : {success: true, result: {}};
      cam.beginSession('rtsp', 24_000, true);
      const alreadyRes = await platform.startRtspStream(cam, cam.captureSessionAttempt());
      await flushAsync(4);
      assert.deepEqual(alreadyRes, {ok: false, errorCode: 'failed', detail: 'already_running'});
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.is_connected'),
        false
      );
      cam.endSession(24_500, {hadVideo: false, closedMode: 'rtsp'});
    } finally {
      t.mock.timers.reset();
      resetEufyWsSession();
    }
  });

  it('Verify: stopRtspStream handles unexpected-rtsp, wake-timeout cycling, and normal settle', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 30_000});
    const cam = new Camera({
      serial: 'SN0000000964',
      name: 'ws_stop_rtsp',
      mode: 'rtsp',
      station_serial: 'T8030P0000000964',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [cam]);

      ScriptedWs.sent = [];
      ScriptedWs.replyFor = () => ({success: true, result: {}});
      assert.deepEqual(await platform.stopRtspStream(cam, 'unexpected-rtsp'), {ok: true});
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['device.stop_rtsp_livestream']
      );

      ScriptedWs.sent = [];
      ScriptedWs.replyFor = (msg) =>
        msg.command === 'device.get_properties'
          ? {
              success: true,
              result: {
                properties: {
                  stationSerialNumber: {value: 'T8030P0000000964'},
                  rtspStream: {value: true},
                  rtspStreamUrl: {value: 'rtsp://192.0.2.64/live0'},
                },
              },
            }
          : {success: true, result: {}};
      const timeoutStopPromise = platform.stopRtspStream(cam, 'error/rtsp-wake-timeout');
      await flushAsync(6);
      t.mock.timers.tick(500);
      await flushAsync(6);
      t.mock.timers.tick(250);
      assert.deepEqual(await timeoutStopPromise, {ok: true});
      assert.deepEqual(
        ScriptedWs.sent.filter((m) => m.command === 'device.set_property').map((m) => m.value),
        [false, true]
      );
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'device.get_properties'),
        true
      );

      ScriptedWs.sent = [];
      const normalStopPromise = platform.stopRtspStream(cam, 'idle');
      t.mock.timers.tick(250);
      assert.deepEqual(await normalStopPromise, {ok: true});
      assert.deepEqual(ScriptedWs.sent, []);
    } finally {
      t.mock.timers.reset();
      resetEufyWsSession();
    }
  });

  it('Verify: setRtspEnabled distinguishes ok, transient failure, and permanentRejection', async () => {
    const cam = new Camera({serial: 'SN0000000965', name: 'ws_set_rtsp', mode: 'rtsp', startup_snapshot: false});
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [cam]);

      ScriptedWs.replyFor = () => ({success: true, result: {}});
      assert.deepEqual(await platform.setRtspEnabled(cam, true), {ok: true});

      ScriptedWs.replyFor = () => ({success: false, errorCode: 'unknown_error'});
      assert.deepEqual(await platform.setRtspEnabled(cam, false), {
        ok: false,
        errorCode: 'failed',
        permanentRejection: false,
      });

      ScriptedWs.replyFor = () => ({success: false, errorCode: 'device_not_supported'});
      assert.deepEqual(await platform.setRtspEnabled(cam, true), {
        ok: false,
        errorCode: 'not_supported',
        permanentRejection: true,
      });
    } finally {
      resetEufyWsSession();
    }
  });

  it('Verify: refreshCameraProperties applies plain property bags and catches RPC throws', async (t) => {
    const cam = new Camera({serial: 'SN0000000966', name: 'ws_refresh_props', mode: 'p2p', startup_snapshot: false});
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [cam]);

      ScriptedWs.replyFor = () => ({success: true, result: {properties: []}});
      await platform.refreshCameraProperties(cam);
      assert.equal(cam.getTelemetry().hasBatteryReading(), false);

      ScriptedWs.replyFor = () => ({
        success: true,
        result: {properties: {state: {value: 1}, battery: {value: 74}}},
      });
      await platform.refreshCameraProperties(cam);
      assert.equal(cam.getTelemetry().getBatteryPct(), 74);

      t.mock.method(eufySession, 'call', async () => {
        throw new Error('simulated call rejection');
      });
      await assert.doesNotReject(() => platform.refreshCameraProperties(cam));
    } finally {
      resetEufyWsSession();
    }
  });

  it('Verify: scheduleReconnect ignores empty stations and schedules station reconnect checks', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const noStationCam = new Camera({serial: 'SN0000000967', name: 'ws_no_station', mode: 'p2p'});
    const stationCam = new Camera({
      serial: 'SN0000000968',
      name: 'ws_has_station',
      mode: 'p2p',
      station_serial: 'T8030P0000000968',
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    try {
      await connectScriptedSession(eufySession, [noStationCam, stationCam]);
      ScriptedWs.sent = [];

      platform.scheduleReconnect(noStationCam);
      t.mock.timers.tick(10_000);
      await flushAsync(4);
      assert.deepEqual(
        ScriptedWs.sent.filter((m) => String(m.command).startsWith('station.')),
        []
      );

      platform.scheduleReconnect(stationCam);
      t.mock.timers.tick(10_000);
      await flushAsync(6);
      assert.equal(
        ScriptedWs.sent.some((m) => m.command === 'station.is_connected' && m.serialNumber === 'T8030P0000000968'),
        true
      );
    } finally {
      t.mock.timers.reset();
      resetEufyWsSession();
    }
  });

  it('Verify: queryRecordings handles missing station, includeLatest=false, and failure precedence', async () => {
    const noStationCam = new Camera({
      serial: 'SN0000000969',
      name: 'ws_query_no_sn',
      mode: 'backfill',
      startup_snapshot: false,
    });
    const cam = new Camera({
      serial: 'SN0000000970',
      name: 'ws_query_sn',
      mode: 'backfill',
      station_serial: 'T8030P0000000970',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
    const range = {startDate: '20261218', endDate: '20261220'};
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    try {
      await connectScriptedSession(eufySession, [noStationCam]);

      ScriptedWs.sent = [];
      const noSnRes = await platform.queryRecordings(noStationCam, range, true);
      assert.deepEqual(noSnRes, {ok: false, errorCode: 'failed', detail: 'stationSerial not yet known'});
      assert.deepEqual(ScriptedWs.sent, []);

      await connectScriptedSession(eufySession, [cam]);
      ScriptedWs.sent = [];
      ScriptedWs.replyFor = () => ({success: true, result: {}});
      const dateOnlyRes = await platform.queryRecordings(cam, range, false);
      assert.deepEqual(dateOnlyRes, {ok: true});
      assert.deepEqual(
        ScriptedWs.sent.map((m) => m.command),
        ['station.connect', 'station.database_query_by_date']
      );

      // byDateRes failure takes precedence over latestRes success, and unexpected station.connect failure warns.
      warnings.length = 0;
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'station.connect') {
          return {success: false, errorCode: 'connect_boom'};
        }
        if (msg.command === 'station.database_query_by_date') {
          return {success: false, errorCode: 'no_reply'};
        }
        return {success: true, result: {}};
      };
      const dateFailRes = await platform.queryRecordings(cam, range, true);
      assert.deepEqual(dateFailRes, {ok: false, errorCode: 'timeout', detail: 'no_reply'});
      assert.equal(
        warnings.some((w) => w.includes('connect_boom')),
        true
      );

      // latestRes failure returned when byDateRes succeeds.
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'station.connect') {
          return {success: false, errorCode: 'already_connected'};
        }
        if (msg.command === 'station.database_query_latest_info') {
          return {success: false, errorCode: 'latest_err'};
        }
        return {success: true, result: {}};
      };
      warnings.length = 0;
      const latestFailRes = await platform.queryRecordings(cam, range, true);
      assert.deepEqual(latestFailRes, {ok: false, errorCode: 'failed', detail: 'latest_err'});
      assert.equal(
        warnings.some((w) => w.includes('already_connected')),
        false
      );
      assert.equal(
        warnings.some((w) => w.includes('latest_err')),
        true
      );

      // Both failing still returns byDateRes error.
      ScriptedWs.replyFor = (msg) => {
        if (msg.command === 'station.database_query_by_date') {
          return {success: false, errorCode: 'date_err'};
        }
        if (msg.command === 'station.database_query_latest_info') {
          return {success: false, errorCode: 'latest_err'};
        }
        return {success: true, result: {}};
      };
      const bothFailRes = await platform.queryRecordings(cam, range, true);
      assert.deepEqual(bothFailRes, {ok: false, errorCode: 'failed', detail: 'date_err'});
    } finally {
      log.warn = origWarn;
      resetEufyWsSession();
    }
  });

  it('Verify: parseDatabaseQueryEvent returns frozen log and normalized newest-first matches', () => {
    const session = new EufyWsSession();
    const platform = new EufyWsPlatform({session, isShuttingDown: () => false});

    const parsed = platform.parseDatabaseQueryEvent({
      source: 'station',
      event: 'database query local',
      serialNumber: 'T8030P0000000051',
      returnCode: 0,
      data: [
        null,
        {device_sn: 'SN0000000051'},
        {
          device_sn: 'SN0000000051',
          storage_path: '/zx/older.zxvideo',
          cipher_id: 3,
          start_time: '2026-11-05T20:00:00Z',
        },
        {
          device_sn: 'SN0000000052',
          crop_local_path: '/zx/hdd_data0/Camera02/202611/20261105200500/pic20261105200500.jpg',
          cipherId: 9,
          create_time: '2026-11-05T20:05:00Z',
        },
      ],
    });

    assert.equal(Object.isFrozen(parsed), true);
    assert.equal(Object.isFrozen(parsed.matches), true);
    assert.equal(
      parsed.eventLog,
      'received HomeBase (T8030P0000000051) event "database query local" (returnCode=0, records=4)'
    );
    assert.deepEqual(parsed.matches, [
      {
        serialNumber: 'SN0000000052',
        record: {
          storagePath: '/zx/hdd_data0/Camera02/202611/20261105200500/20261105200500.zxvideo',
          cipherId: 9,
          clipMs: Date.parse('2026-11-05T20:05:00Z'),
        },
      },
      {
        serialNumber: 'SN0000000051',
        record: {
          storagePath: '/zx/older.zxvideo',
          cipherId: 3,
          clipMs: Date.parse('2026-11-05T20:00:00Z'),
        },
      },
    ]);
    for (const match of parsed.matches) {
      assert.equal(Object.isFrozen(match), true);
      assert.equal(Object.isFrozen(match.record), true);
      assert.equal(Object.hasOwn(match, 'devSn'), false);
    }

    const emptyNull = platform.parseDatabaseQueryEvent(null);
    assert.equal(Object.isFrozen(emptyNull), true);
    assert.equal(Object.isFrozen(emptyNull.matches), true);
    assert.deepEqual(emptyNull.matches, []);
    assert.equal(emptyNull.eventLog.includes('records=0'), true);
  });

  it('Verify: exposes event-routing helper methods delegating to telemetry-sync helpers', () => {
    const cam = new Camera({
      serial: 'SN0000000971',
      name: 'ws_event_helpers',
      mode: 'p2p',
      startup_snapshot: false,
    });
    const platform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});

    assert.equal(platform.isTrackedPropertyEvent('battery'), true);
    assert.equal(platform.isTrackedPropertyEvent('rtspStreamUrl'), true);
    assert.equal(platform.isTrackedPropertyEvent('unknownProp'), false);

    assert.equal(platform.resolvePropertyTriggerEvent('motionDetected'), 'motion detected');
    assert.equal(platform.resolvePropertyTriggerEvent('personDetected'), 'person detected');
    assert.equal(platform.resolvePropertyTriggerEvent('unknownProp'), '');

    assert.equal(platform.extractRecognizedPerson({event: 'identity person detected', person: 'Alice'}), 'Alice');
    assert.equal(platform.extractRecognizedPerson({event: 'person detected', person: 'Stranger'}), '');

    platform.applyDeviceProperties(cam, {battery: 83, state: 1}, {allowCardRebuild: false, fullSync: false});
    assert.equal(cam.getTelemetry().getBatteryPct(), 83);

    platform.noteCloudDriverDisconnected();
    assert.equal(eufySession.isCloudDriverOffline(), true);
    assert.equal(platform.isCloudDriverOffline(), true);
    platform.noteCloudDriverConnected();
    assert.equal(eufySession.isCloudDriverOffline(), false);
    assert.equal(platform.isCloudDriverOffline(), false);
  });

  it(
    'covers lifecycle start/stop, settle/probe predicates, spotlight rejections, cancelDownload debug, ' +
      'and RTSP/retry delegations',
    async (t) => {
      // Verify: EufyWsPlatform delegates start/stop, settle/probe/telemetry predicates, prepareP2pRetry,
      // prepareRtspWake, ensureRtspUrl, refreshMissingRtspUrl, refreshAllTelemetry, spotlight permanent/transient
      // rejections, cancelDownload non-benign debug logs, and startLiveStream retry preemption.
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 40_000});
      const noStationCam = new Camera({
        serial: 'SN0000000972',
        name: 'ws_lifecycle_cam',
        mode: 'rtsp',
        startup_snapshot: false,
      });
      const stationCam = new Camera({
        serial: 'SN0000000973',
        name: 'ws_station_delegate_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000973',
        startup_snapshot: false,
      });
      const session = new EufyWsSession();
      const platform = new EufyWsPlatform({session});
      /** @type {string[]} */
      const debugs = [];
      t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
        debugs.push(String(msg));
      });

      try {
        // 1. start() connects via EufyWsSession; predicates reflect session readiness/telemetry state.
        ScriptedWs.sent = [];
        ScriptedWs.replyFor = null;
        ScriptedWs.last = null;
        session.configureHooks({
          cams: [noStationCam, stationCam],
          bySerial: new Map([
            [noStationCam.getSerial(), noStationCam],
            [stationCam.getSerial(), stationCam],
          ]),
          isShuttingDown: () => false,
          WebSocket:
            /** @type {import('../../../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
              /** @type {unknown} */ (ScriptedWs)
            ),
        });
        await platform.start();
        const ws = /** @type {ScriptedWs|null} */ (ScriptedWs.last);
        assert.ok(ws);
        ws.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
        await flushAsync(8);

        assert.equal(platform.isReady(), true);
        assert.equal(typeof platform.isInitialTelemetryLoaded(), 'boolean');
        assert.equal(platform.isSettledForEvents(40_100, 5000), false);
        assert.equal(platform.isSettledForEvents(50_000, 5000), true);
        assert.equal(platform.canRunStartupProbeNow(40_100, 5000), false);

        // 2. Empty station onCameraConnectivity is a safe no-op; RTSP/P2P preparation & refresh methods delegate.
        assert.doesNotThrow(() => platform.onCameraConnectivity(noStationCam, false));
        stationCam.beginSession('p2p', 40_000, false);
        await platform.prepareP2pRetry(stationCam, stationCam.captureSessionAttempt());
        stationCam.endSession(40_500, {hadVideo: false, closedMode: 'p2p'});

        stationCam.beginRtspWakeSession(41_000);
        const rtspAttempt = stationCam.captureSessionAttempt('rtsp');
        await platform.prepareRtspWake(stationCam, rtspAttempt);
        await platform.ensureRtspUrl(stationCam, rtspAttempt);
        await platform.refreshMissingRtspUrl(stationCam, rtspAttempt);
        stationCam.endSession(41_500, {hadVideo: false, closedMode: 'rtsp'});

        // 3. setSpotlightEnabled transient vs permanent rejection, cancelDownload debug log, refreshAllTelemetry.
        const defaultPlatform = new EufyWsPlatform({session: eufySession, isShuttingDown: () => false});
        await connectScriptedSession(eufySession, [stationCam]);
        ScriptedWs.replyFor = () => ({success: false, errorCode: 'unknown_err'});
        assert.deepEqual(await defaultPlatform.setSpotlightEnabled(stationCam, false), {
          ok: false,
          errorCode: 'failed',
          permanentRejection: false,
        });
        ScriptedWs.replyFor = () => ({success: false, errorCode: 'read_only_property'});
        assert.deepEqual(await defaultPlatform.setSpotlightEnabled(stationCam, false), {
          ok: false,
          errorCode: 'not_supported',
          permanentRejection: true,
        });

        debugs.length = 0;
        ScriptedWs.replyFor = () => ({success: false, errorCode: 'download_wedged'});
        const cancelRes = await defaultPlatform.cancelDownload(stationCam);
        assert.deepEqual(cancelRes, {ok: false, errorCode: 'failed', detail: 'download_wedged'});
        assert.equal(
          debugs.some((m) => m.includes('device.cancel_download returned errorCode=download_wedged')),
          true
        );

        ScriptedWs.replyFor = () => ({success: true, result: {properties: {state: {value: 1}, battery: {value: 85}}}});
        await defaultPlatform.refreshAllTelemetry(false);

        // 4. Preemption mid-RPC on the second start_livestream inside already_running retry returns stopped_by_guard.
        let retryStartCalls = 0;
        ScriptedWs.replyFor = (msg) => {
          if (msg.command === 'device.start_livestream') {
            retryStartCalls += 1;
            if (retryStartCalls === 1) {
              return {success: false, errorCode: 'already_running'};
            }
            stationCam.endSession(45_000, {hadVideo: false, closedMode: 'p2p'});
            return {success: true, result: {}};
          }
          return {success: true, result: {}};
        };
        stationCam.beginSession('p2p', 44_000, false);
        const retryPreempt = defaultPlatform.startLiveStream(stationCam, stationCam.captureSessionAttempt());
        await flushAsync(4);
        t.mock.timers.tick(1000);
        assert.deepEqual(await retryPreempt, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});

        await platform.stop();
        assert.equal(platform.isReady(), false);
      } finally {
        t.mock.timers.reset();
        session.reset();
        resetEufyWsSession();
      }
    }
  );

  it('Verify: implements all PTZ_CONTROL_METHODS on EufyWsPlatform over Schema 21 RPCs', async () => {
    const cam = new Camera({
      serial: 'SN0000001055',
      name: 'ws_ptz_cam',
      mode: 'p2p',
      station_serial: 'SN0000001050',
      startup_snapshot: false,
      ptz: {enabled: true, expose_calibrate: true},
    });
    const session = new EufyWsSession();
    const platform = new EufyWsPlatform({session, isShuttingDown: () => false});

    try {
      await connectScriptedSession(session, [cam]);
      ScriptedWs.sent = [];

      assert.deepEqual(await platform.ptzMove(cam, 'left'), {ok: true});
      assert.deepEqual(await platform.ptzGotoPreset(cam, '1'), {ok: true});
      assert.deepEqual(await platform.ptzSavePreset(cam, '2'), {ok: true});
      assert.deepEqual(await platform.ptzDeletePreset(cam, '2'), {ok: true});
      assert.deepEqual(await platform.ptzCalibrate(cam), {ok: true});

      assert.deepEqual(
        ScriptedWs.sent.map((m) => ({
          command: m.command,
          serialNumber: m.serialNumber,
          ...(m.direction !== undefined ? {direction: m.direction} : {}),
          ...(m.position !== undefined ? {position: m.position} : {}),
        })),
        [
          {command: 'device.pan_and_tilt', serialNumber: 'SN0000001055', direction: 1},
          {command: 'device.preset_position', serialNumber: 'SN0000001055', position: 1},
          {command: 'device.save_preset_position', serialNumber: 'SN0000001055', position: 2},
          {command: 'device.delete_preset_position', serialNumber: 'SN0000001055', position: 2},
          {command: 'device.calibrate', serialNumber: 'SN0000001055'},
        ]
      );
    } finally {
      session.reset();
    }
  });
});
