// Regression: RT-81 API wake RTSP re-wake under end_early and re-wake count observability.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-81: API Wake RTSP Re-Wake Under end_early & Re-Wake Observability
 * (docs/regression/RT-81-api-wake-rtsp-rewake-under-end-early-and-rewake-observability.md).
 */
'use strict';

const EventEmitter = require('node:events');
const {beforeEach, afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {FakeWebSocket, installDefaultFetchStub, resetFakeWebSocket} = require('../helpers/service-mocks');
const {FRAME} = require('../../src/infra/config');
const {log} = require('../../src/infra/logger');
const {Camera} = require('../../src/domain/camera');
const {stations} = require('../../src/domain/station');
const {configureEncoderHooks} = require('../../src/media/encoder');
const {configureDecoderHooks} = require('../../src/media/decoder');
const {
  defaultEufyWsPlatform,
  configureEufyClientHooks,
  connectWs,
  stopWsClient,
} = require('../../src/adapters/eufy/eufy-ws');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  onEvent,
  wakeCameraExternal,
  handleRtspStreamDropped,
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
          pid: 9810,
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
        const proc = Object.assign(new EventEmitter(), {
          pid: 9811,
          exitCode: /** @type {number|null} */ (null),
          signalCode: /** @type {NodeJS.Signals|null} */ (null),
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdio: [null, new EventEmitter(), new EventEmitter(), null, new EventEmitter()],
          kill() {
            proc.exitCode = 0;
          },
        });
        return proc;
      }
    )
  );

/**
 * Connects a hermetic FakeWebSocket with an online HomeBase RTSP camera ready for wake/re-wake RPCs.
 *
 * @param {Camera} cam - Camera instance to register.
 * @param {string[]} sentCommands - Array collecting dispatched Eufy WS command names.
 * @returns {Promise<void>}
 */
async function connectRtspHarness(cam, sentCommands) {
  const cams = [cam];
  const bySerial = new Map([[cam.getSerial(), cam]]);
  configureEncoderHooks({spawn: createFakeEncoderSpawn()});
  configureDecoderHooks({spawn: createFakeDecoderSpawn()});
  initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
  configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

  FakeWebSocket.onSend = (sock, msg) => {
    const cmd = String(msg.command || '');
    sentCommands.push(cmd);
    let result = /** @type {Record<string, unknown>} */ ({});
    if (cmd === 'start_listening') {
      result = {state: {driver: {connected: true}, stations: [], devices: []}};
    } else if (cmd === 'station.is_connected') {
      result = {connected: true};
    } else if (cmd === 'device.get_properties') {
      result = {
        properties: {
          stationSerialNumber: {value: cam.getStationSerial()},
          rtspStream: {value: true},
          rtspStreamUrl: {value: cam.getRtspUrl()},
          battery: {value: 92},
          state: {value: 1},
        },
      };
    }
    sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
  };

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
}

/**
 * Creates a configured RTSP camera with `end_early: true` and discovered HomeBase RTSP URL.
 *
 * @param {string} serial - Synthetic camera serial.
 * @param {string} name - Camera slug name.
 * @param {Record<string, unknown>} [extra={}] - Additional config overrides.
 * @returns {Camera}
 */
function makeEndEarlyRtspCam(serial, name, extra = {}) {
  const cam = new Camera({
    serial,
    name,
    mode: 'rtsp',
    hold_secs: 20,
    stream_max_secs: 120,
    end_early: true,
    station_serial: 'HB0000000810',
    startup_snapshot: false,
    ...extra,
  });
  cam.updateDiscoveredRtspConfig('HB0000000810', 'rtsp://192.0.2.81/live0', true);
  cam.setRtspPropertyChecked(true);
  return cam;
}

beforeEach(() => {
  configureFrigateClientHooks({
    onPushFrame: () => {},
    onEventPending: () => {},
    onEventCreated: () => {},
  });
});

afterEach(async () => {
  await flushAsync(6);
  resetFrigateClientHooks();
  initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
  configureEncoderHooks({spawn: null});
  configureDecoderHooks({spawn: null});
  stopWsClient();
  resetFakeWebSocket();
  stations.resetRecovery();
  stations.resetOrchestration();
});

describe('RT-81: API Wake RTSP Re-Wake Under end_early & Re-Wake Observability', () => {
  it('RT-81: re-wakes cold api-wake (create_event=true) RTSP drops at live=1s under end_early=true', async (t) => {
    // Regression: external /api/wake (create_event: true, duration: 60) on an end_early: true RTSP camera died after
    // 0-2s on code=0 because shouldRewakeRtspOnDrop disabled activeMotionNeedsRewake when end_early=true.
    const t0 = 1_810_000_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cam = makeEndEarlyRtspCam('SN0000000811', 'porch_rt81');
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {string[]} */
    const infoLogs = [];
    /** @type {string[]} */
    const debugLogs = [];
    const origInfo = log.info;
    const origDebug = log.debug;
    log.info = (_scope, ...args) => infoLogs.push(args.join(' '));
    log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));

    try {
      await connectRtspHarness(cam, sentCommands);
      // Settle past WS_READY_EVENT_SETTLE_MS (5s)
      t.mock.timers.tick(6000);
      await flushAsync(2);

      const res = wakeCameraExternal(cam, {
        durationMs: 60_000,
        reason: 'Motion Sensor (on)',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(res.status, 'waking');
      assert.equal(cam.isSessionActive(), true);
      assert.equal(cam.getActiveMode(), 'rtsp');

      // Frame 0 arrives at +500ms, then stale HomeBase mount emits code=0 drop at live=1s (+1500ms)
      t.mock.timers.tick(500);
      const frame = Buffer.alloc(FRAME, 0x41);
      cam.markRtspFrameReceived(Date.now());
      cam.recordDecodedFrame(frame, frame, {now: Date.now(), lastSeenHm: '12:00'});

      t.mock.timers.tick(1000);
      assert.equal(
        cam.shouldRewakeRtspOnDrop(Date.now()),
        true,
        'Cold api-wake (create_event=true) must re-wake on mid-hold RTSP drop under end_early=true'
      );

      infoLogs.length = 0;
      debugLogs.length = 0;
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(cam.isSessionActive(), true, 'Camera must stay active and re-wake instead of sleeping');
      assert.equal(cam.getSession().isRtspRewaking(), true);
      assert.equal(cam.getSession().getRewakeCount(), 1);
      assert.equal(
        infoLogs.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=1')),
        true,
        'Rapid (<5s) code=0 RTSP drop must log at INFO with rewakes=1'
      );
      assert.equal(
        debugLogs.some((line) => line.includes('RTSP stream ended mid-session')),
        false,
        'Rapid (<5s) code=0 RTSP drop must not be hidden at DEBUG'
      );

      // Once the 60s api-wake hold expires, a subsequent drop sleeps cleanly and reports rewakes=1 in SLEEP
      t.mock.timers.tick(60_000);
      assert.equal(cam.shouldRewakeRtspOnDrop(Date.now()), false);
      infoLogs.length = 0;
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(cam.isSessionActive(), false);
      assert.equal(
        infoLogs.some((line) => line.includes('SLEEP (') && line.includes(', rewakes=1,')),
        true,
        'SLEEP summary must append ", rewakes=1" when session performed mid-session RTSP re-wakes'
      );
      assert.equal(cam.getSession().getRewakeCount(), 0, 'end() must reset rewakeCount to 0');
    } finally {
      log.info = origInfo;
      log.debug = origDebug;
      stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  });

  it('RT-81: re-wakes cleared eufy-event extended by api-wake (create_event=true) at live=37s', async (t) => {
    // Regression: when an active eufy-event session cleared and was then extended by an external door-sensor
    // api-wake (create_event: true, 60s), a mid-hold drop at live=37s slept instead of re-waking because
    // session.initiator stayed "eufy-event" and end_early=true disabled activeMotionNeedsRewake.
    const t0 = 1_810_001_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cam = makeEndEarlyRtspCam('SN0000000812', 'entry_rt81');
    /** @type {string[]} */
    const sentCommands = [];

    try {
      await connectRtspHarness(cam, sentCommands);
      t.mock.timers.tick(6000);
      await flushAsync(2);

      // 1. Eufy motion wakes the camera and decodes video
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: true});
      await flushAsync(2);
      assert.equal(cam.isSessionActive(), true);
      assert.equal(cam.getWakeInitiator(), 'eufy-event');

      t.mock.timers.tick(1000);
      const frame = Buffer.alloc(FRAME, 0x42);
      cam.markRtspFrameReceived(Date.now());
      cam.recordDecodedFrame(frame, frame, {now: Date.now(), lastSeenHm: '12:01'});

      // 2. Eufy motion clears at +12s -> post-clear drop would sleep cleanly
      t.mock.timers.tick(11_000);
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: false});
      assert.equal(cam.shouldRewakeRtspOnDrop(Date.now()), false);

      // 3. Door sensor /api/wake (create_event: true, duration: 60s) extends the active session at +14s
      t.mock.timers.tick(2000);
      const ext = wakeCameraExternal(cam, {
        durationMs: 60_000,
        reason: 'Door Sensor (on)',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(ext.status, 'extended');
      assert.equal(cam.getWakeInitiator(), 'eufy-event', 'Extending keeps original session initiator');

      // 4. Advance to live=37s (+23s more) and simulate mid-hold stall drop -> MUST re-wake!
      t.mock.timers.tick(23_000);
      assert.equal(
        cam.shouldRewakeRtspOnDrop(Date.now()),
        true,
        'Mid-hold drop at live=37s during api-wake extension must re-wake under end_early=true'
      );
      handleRtspStreamDropped(cam, null, 'no frames for 5.3s');
      assert.equal(cam.isSessionActive(), true);
      assert.equal(cam.getSession().isRtspRewaking(), true);
      assert.equal(cam.getSession().getRewakeCount(), 1);
    } finally {
      stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  });

  it('RT-81: respects end_early post-clear sleep after Eufy motion fires and clears following api-wake', async (t) => {
    // Regression: when /api/wake (create_event: true) is followed by real Eufy motion that starts and cleanly clears
    // (state: false) after the API wake, motionClearedAt > apiWakeTriggeredAt must honor Eufy's end_early boundary.
    const t0 = 1_810_002_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cam = makeEndEarlyRtspCam('SN0000000813', 'patio_rt81');
    /** @type {string[]} */
    const sentCommands = [];
    /** @type {string[]} */
    const infoLogs = [];
    const origInfo = log.info;
    log.info = (_scope, ...args) => infoLogs.push(args.join(' '));

    try {
      await connectRtspHarness(cam, sentCommands);
      t.mock.timers.tick(6000);
      await flushAsync(2);

      // 1. Cold api-wake (create_event: true, 60s)
      const wake = wakeCameraExternal(cam, {
        durationMs: 60_000,
        reason: 'Exterior Sensor (on)',
        createEvent: true,
        delayMs: 0,
      });
      assert.equal(wake.status, 'waking');

      t.mock.timers.tick(1000);
      const frame = Buffer.alloc(FRAME, 0x43);
      cam.markRtspFrameReceived(Date.now());
      cam.recordDecodedFrame(frame, frame, {now: Date.now(), lastSeenHm: '12:02'});

      // 2. Real Eufy motion starts at +5s, then cleanly clears at +15s (motionClearedAt > apiWakeTriggeredAt)
      t.mock.timers.tick(4000);
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: true});
      t.mock.timers.tick(10_000);
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: false});

      // 3. Post-clear RTSP drop at +16s must sleep cleanly without re-waking and omit rewakes= from SLEEP
      t.mock.timers.tick(1000);
      assert.equal(cam.shouldRewakeRtspOnDrop(Date.now()), false);
      infoLogs.length = 0;
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(cam.isSessionActive(), false);
      const sleepLine = infoLogs.find((line) => line.includes('SLEEP ('));
      assert.ok(sleepLine, 'Expected SLEEP log line');
      assert.equal(sleepLine.includes('rewakes='), false, 'SLEEP must omit rewakes= when rewakeCount is 0');
    } finally {
      log.info = origInfo;
      stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  });

  it('RT-81: preserves AT-12 by never re-waking view-only api-wake (create_event=false) drops', async (t) => {
    // Regression: applyViewHold (create_event: false) must never set apiWakeHoldUntil/apiWakeTriggeredAt so view-only
    // /api/wake holds keep AT-12 post-clear drop behavior (shouldRewakeRtspOnDrop === false).
    const t0 = 1_810_003_000_000;
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

    const cam = makeEndEarlyRtspCam('SN0000000814', 'garage_rt81');
    /** @type {string[]} */
    const sentCommands = [];

    try {
      await connectRtspHarness(cam, sentCommands);
      t.mock.timers.tick(6000);
      await flushAsync(2);

      // 1. Cold view-only /api/wake (create_event: false)
      const viewWake = wakeCameraExternal(cam, {
        durationMs: 60_000,
        reason: 'api-view-only',
        createEvent: false,
        delayMs: 0,
      });
      assert.equal(viewWake.status, 'waking');
      t.mock.timers.tick(1000);
      cam.markRtspFrameReceived(Date.now());
      assert.equal(cam.getSession().hasActiveApiWakeMotionHold(Date.now()), false);
      assert.equal(cam.shouldRewakeRtspOnDrop(Date.now()), false);
      handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
      assert.equal(cam.isSessionActive(), false);

      // 2. Cleared eufy-event extended by view-only /api/wake (create_event: false)
      t.mock.timers.tick(5000);
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: true});
      await flushAsync(2);
      t.mock.timers.tick(1000);
      cam.markRtspFrameReceived(Date.now());
      t.mock.timers.tick(11_000);
      onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: false});
      const extView = wakeCameraExternal(cam, {
        durationMs: 55_000,
        reason: 'api-view-hold',
        createEvent: false,
        delayMs: 0,
      });
      assert.equal(extView.status, 'extended');
      t.mock.timers.tick(2000);
      assert.equal(cam.getSession().hasActiveApiWakeMotionHold(Date.now()), false);
      assert.equal(cam.shouldRewakeRtspOnDrop(Date.now()), false);
    } finally {
      stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
  });

  it(
    'RT-81: tracks monotonic rewakeCount, logs rapid or repeated code=0 drops at INFO, ' + 'and appends SLEEP rewakes',
    async (t) => {
      // Regression: prepareRtspRewake and markRtspFrameReceived both reset restarts=0 and handleRtspStreamDropped
      // logged all code=0 drops at DEBUG, hiding rapid and repeated mid-session RTSP re-wakes in operational logs.
      const t0 = 1_810_004_000_000;
      t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: t0});

      const cam = makeEndEarlyRtspCam('SN0000000815', 'driveway_rt81', {
        hold_secs: 90,
        stream_max_secs: 300,
        end_early: false,
      });
      /** @type {string[]} */
      const sentCommands = [];
      /** @type {string[]} */
      const infoLogs = [];
      /** @type {string[]} */
      const debugLogs = [];
      const origInfo = log.info;
      const origDebug = log.debug;
      log.info = (_scope, ...args) => infoLogs.push(args.join(' '));
      log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));

      try {
        await connectRtspHarness(cam, sentCommands);
        t.mock.timers.tick(6000);
        await flushAsync(2);

        // Start session and establish video
        onEvent({source: 'device', event: 'motion detected', serialNumber: cam.getSerial(), state: true});
        await flushAsync(2);
        t.mock.timers.tick(1000);
        cam.markRtspFrameReceived(Date.now());

        // 1. First non-rapid (>=5s) code=0 clip boundary drop at +60s -> DEBUG with rewakes=1
        t.mock.timers.tick(60_000);
        infoLogs.length = 0;
        debugLogs.length = 0;
        handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
        assert.equal(cam.getSession().getRewakeCount(), 1);
        assert.equal(
          debugLogs.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=1')),
          true,
          'Single non-rapid code=0 clip rotation should remain at DEBUG with rewakes=1'
        );
        assert.equal(
          infoLogs.some((line) => line.includes('RTSP stream ended mid-session')),
          false,
          'Single non-rapid code=0 clip rotation should not spam INFO'
        );

        // Video resumes -> restarts resets to 0, but rewakeCount stays 1
        t.mock.timers.tick(2000);
        cam.markRtspFrameReceived(Date.now());
        assert.equal(cam.getSession().getRestartCount(), 0);
        assert.equal(cam.getSession().getRewakeCount(), 1);

        // 2. Second non-rapid (>=5s) code=0 drop at +20s -> INFO because rewakes >= 2
        t.mock.timers.tick(20_000);
        infoLogs.length = 0;
        debugLogs.length = 0;
        handleRtspStreamDropped(cam, 0, 'rtsp livestream stopped event');
        assert.equal(cam.getSession().getRewakeCount(), 2);
        assert.equal(
          infoLogs.some((line) => line.includes('RTSP stream ended mid-session') && line.includes(', rewakes=2')),
          true,
          'Repeated (rewakes >= 2) code=0 drop must log at INFO with rewakes=2'
        );
        assert.equal(
          debugLogs.some((line) => line.includes('RTSP stream ended mid-session')),
          false
        );

        // Video resumes again, then session stops -> SLEEP reports restarts=0, rewakes=2
        t.mock.timers.tick(1000);
        cam.markRtspFrameReceived(Date.now());
        infoLogs.length = 0;
        stop(cam, 'hold expired', {preemptedByViewer: false, initiator: 'bridge-timer'});
        const sleepLine = infoLogs.find((line) => line.includes('SLEEP ('));
        assert.ok(sleepLine, 'Expected SLEEP log line');
        assert.equal(sleepLine.includes('restarts=0, rewakes=2,'), true, 'Expected restarts=0, rewakes=2 in SLEEP');
        assert.equal(cam.getSession().getRewakeCount(), 0, 'Next idle state must have rewakeCount=0');
      } finally {
        log.info = origInfo;
        log.debug = origDebug;
        stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );
});
