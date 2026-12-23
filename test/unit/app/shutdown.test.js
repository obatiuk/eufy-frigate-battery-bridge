// Verify: Graceful shutdown drain, media child reaping, privacy-mask flush, and shared ONNX worker stop
// in src/app/shutdown.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for graceful shutdown drain, privacy-mask flush, and shared ONNX worker stop (src/app/shutdown.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {flushAsync} = require('../../helpers/async');
const {PROCESS_SIGNALS, READY_MARKER_FILE, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {log} = require('../../../src/infra/logger');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {resetFrigateMaskSyncState} = require('../../../src/adapters/frigate/masks');
const {initCameras} = require('../../../src/app/bootstrap');
const orchestrator = require('../../../src/session');
const {
  SHUTDOWN_MAX_DRAIN_MS,
  setActiveEufyPlatform,
  setSharedOnnxMaskLocator,
  shutdownBridge,
  handleUncaughtException,
  registerSignalHandlers,
  resetBridgeShutdownForTests,
} = require('../../../src/app/shutdown');

describe('Application Graceful Shutdown (src/app/shutdown.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    resetBridgeShutdownForTests();
    resetFrigateClientHooks();
    resetFrigateMaskSyncState();
  });

  it('awaits pending privacy-mask saves and stops the shared ONNX worker during graceful shutdown', async (t) => {
    // Verify: shutdownBridge(cams, 0) waits for tracker.waitForPendingSaves() and shared ONNX locator shutdown()
    // within SHUTDOWN_MAX_DRAIN_MS before invoking process.exit(0).
    assert.equal(SHUTDOWN_MAX_DRAIN_MS, 5000);
    /** @type {() => void} */
    let releaseSave = () => {};
    const saveGate = new Promise((resolve) => {
      releaseSave = () => resolve(undefined);
    });
    /** @type {() => void} */
    let releaseOnnxShutdown = () => {};
    const onnxShutdownGate = new Promise((resolve) => {
      releaseOnnxShutdown = () => resolve(undefined);
    });
    let onnxShutdownCalls = 0;

    /** @type {Camera[]} */
    const cams = [];
    await initCameras(cams, {
      cameras: [
        resolveCameraConfig({
          name: 'shutdown_mask_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/shutdown_mask',
          privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'frost'}],
        }),
      ],
      loadCachedFrame: async () => Object.freeze({frame: null, lastSeen: '', fileName: '', filePath: '', takenAtMs: 0}),
      createOnnxLocator: () => ({
        name: 'onnx',
        async locate() {
          return Object.freeze({detector: 'onnx', detections: Object.freeze([]), durationMs: 0, ok: true});
        },
        async shutdown() {
          onnxShutdownCalls += 1;
          await onnxShutdownGate;
        },
      }),
    });

    const tracker = cams[0].getPrivacyMasks();
    assert.ok(tracker);
    t.mock.method(tracker, 'waitForPendingSaves', () => saveGate);

    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });

    const shutdownPromise = shutdownBridge(cams, 0);
    await flushAsync(6);
    assert.equal(onnxShutdownCalls, 1, 'Shared ONNX locator shutdown must be triggered during shutdown');
    assert.deepEqual(exitCodes, [], 'Must not exit while privacy-mask save and ONNX shutdown are pending');

    releaseSave();
    await flushAsync(6);
    assert.deepEqual(exitCodes, [], 'Must wait until shared ONNX worker shutdown completes');

    releaseOnnxShutdown();
    await shutdownPromise;
    assert.deepEqual(exitCodes, [0]);
  });

  it('ignores duplicate shutdownBridge, handles exitCode!==0 drain, and enforces max drain timeout', async (t) => {
    // Verify: duplicate shutdownBridge() is idempotent, exitCode!==0 exits after 1500ms while calling platform stop,
    // and exitCode===0 falls back to SHUTDOWN_MAX_DRAIN_MS (5000ms) if a drain promise never settles.
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_800_000_000_000});
    /** @type {number[]} */
    const exitCodes = [];
    /** @type {string[]} */
    const infoLogs = [];
    let platformStops = 0;
    let onnxStops = 0;
    const mockPlatform = /** @type {import('../../../src/adapters/eufy/eufy-ws').EufyWsPlatform} */ (
      /** @type {unknown} */ ({
        stop: async () => {
          platformStops += 1;
        },
      })
    );
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });
    t.mock.method(fs, 'rmSync', () => {});
    t.mock.method(log, 'info', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      infoLogs.push(String(msg));
    });

    // 1. Non-zero exit drain path (1500ms) + duplicate shutdownBridge idempotency.
    setActiveEufyPlatform(mockPlatform);
    setSharedOnnxMaskLocator({
      async shutdown() {
        onnxStops += 1;
      },
    });
    const first = shutdownBridge([], 1);
    const second = shutdownBridge([], 0);
    await second;
    assert.equal(infoLogs.filter((m) => m.includes('received shutdown signal')).length, 1);
    assert.equal(onnxStops, 1);
    assert.deepEqual(exitCodes, []);

    t.mock.timers.tick(1499);
    await flushAsync(4);
    assert.deepEqual(exitCodes, []);

    t.mock.timers.tick(1);
    await first;
    assert.equal(platformStops, 1);
    assert.deepEqual(exitCodes, [1]);

    // 2. exitCode === 0 falls back to SHUTDOWN_MAX_DRAIN_MS (5000ms) when a privacy-mask save hangs forever.
    resetBridgeShutdownForTests();
    exitCodes.length = 0;
    platformStops = 0;
    setActiveEufyPlatform(mockPlatform);
    const hangingCfg = resolveCameraConfig({
      name: 'hanging_save_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/hanging_save',
      privacy_masks: [{id: 'tv', target: 'tv', detector: 'static', approx_box: [0.1, 0.1, 0.2, 0.2]}],
    });
    const hangingCam = new Camera(hangingCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(hangingCfg),
    });
    const tracker = hangingCam.getPrivacyMasks();
    assert.ok(tracker);
    t.mock.method(tracker, 'waitForPendingSaves', () => new Promise(() => {}));

    const drainPromise = shutdownBridge([hangingCam], 0);
    t.mock.timers.tick(4999);
    await flushAsync(4);
    assert.deepEqual(exitCodes, []);

    t.mock.timers.tick(1);
    await drainPromise;
    assert.equal(platformStops, 1);
    assert.deepEqual(exitCodes, [0]);
  });

  it('handles re-entrant handleUncaughtException during shutdown by clearing marker and exiting after 1500ms', (t) => {
    // Verify: handleUncaughtException when bridgeShuttingDown is already true logs the fatal error, clears the
    // readiness marker, and forces process.exit(1) after 1500ms.
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_800_000_000_000});
    /** @type {number[]} */
    const exitCodes = [];
    /** @type {string[]} */
    const errorLogs = [];
    /** @type {unknown[]} */
    const removedPaths = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });
    t.mock.method(fs, 'rmSync', (/** @type {unknown} */ targetPath) => {
      removedPaths.push(targetPath);
    });
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errorLogs.push(String(msg));
    });

    void shutdownBridge([], 0);
    removedPaths.length = 0;
    handleUncaughtException([], new Error('reentrant fatal boom'));
    assert.equal(
      errorLogs.some(
        (m) => m.includes('fatal uncaught exception, shutting down:') && m.includes('reentrant fatal boom')
      ),
      true
    );
    assert.deepEqual(removedPaths, [READY_MARKER_FILE]);
    assert.deepEqual(exitCodes, []);

    t.mock.timers.tick(1499);
    assert.deepEqual(exitCodes, []);
    t.mock.timers.tick(1);
    assert.deepEqual(exitCodes, [1]);
  });

  it('registers signal handlers and drives SIGUSR1 backfill test, SIGUSR2, exit, and error handlers', async (t) => {
    // Verify: registerSignalHandlers hooks SIGUSR1 (preempts non-motion P2P, clears idle non-RTSP queue, prefers
    // non-RTSP Eufy camera, and drains backfill after 300ms), SIGUSR2, SIGTERM, SIGINT, exit, uncaughtException,
    // and unhandledRejection without leaking listeners across tests.
    const t0 = 1_850_000_000_000;
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

    const rtspCam = new Camera({
      serial: 'SN0000000801',
      name: 'sig_rtsp_cam',
      mode: 'rtsp',
      station_serial: 'HB0000000800',
      startup_snapshot: false,
    });
    const p2pCam = new Camera({
      serial: 'SN0000000802',
      name: 'sig_p2p_cam',
      mode: 'p2p',
      station_serial: 'HB0000000800',
      startup_snapshot: false,
    });
    const idleQueuedCam = new Camera({
      serial: 'SN0000000803',
      name: 'sig_idle_cam',
      mode: 'backfill',
      station_serial: 'HB0000000800',
      startup_snapshot: false,
    });
    const directCam = new Camera({
      name: 'sig_direct_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/sig_direct',
      startup_snapshot: false,
    });
    const cams = [directCam, rtspCam, p2pCam, idleQueuedCam];

    let queryCalls = 0;
    orchestrator.initOrchestrator(
      cams,
      new Map([
        [rtspCam.getSerial(), rtspCam],
        [p2pCam.getSerial(), p2pCam],
      ]),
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
        isConnectionRecycling: () => false,
        recoverConnection: async () => false,
        onCameraConnectivity: () => {},
        scheduleReconnect: () => {},
      },
      recordingSource: {
        queryRecordings: async () => {
          queryCalls += 1;
          return {ok: true};
        },
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => ({ok: true}),
      },
    });

    /** @type {Array<{ scope: unknown, msg: string }>} */
    const infoLogs = [];
    /** @type {string[]} */
    const errorLogs = [];
    /** @type {number[]} */
    const exitCodes = [];
    /** @type {unknown[]} */
    const removedPaths = [];
    t.mock.method(log, 'info', (/** @type {unknown} */ scope, /** @type {unknown} */ msg) => {
      infoLogs.push({scope, msg: String(msg)});
    });
    t.mock.method(log, 'error', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      errorLogs.push(String(msg));
    });
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });
    t.mock.method(fs, 'rmSync', (/** @type {unknown} */ targetPath) => {
      removedPaths.push(targetPath);
    });

    const watchedEvents = /** @type {const} */ ([
      PROCESS_SIGNALS.SIGUSR1,
      PROCESS_SIGNALS.SIGUSR2,
      PROCESS_SIGNALS.SIGTERM,
      PROCESS_SIGNALS.SIGINT,
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    /** @param {string|NodeJS.Signals} ev */
    const getListeners = (ev) =>
      /** @type {Array<(...args: unknown[]) => void>} */ (process.listeners(/** @type {NodeJS.Signals} */ (ev)));
    /** @type {Map<string, Set<(...args: unknown[]) => void>>} */
    const beforeListeners = new Map(watchedEvents.map((ev) => [ev, new Set(getListeners(ev))]));

    /** @type {Array<{ ev: NodeJS.Signals | string, fn: (...args: unknown[]) => void }>} */
    const added = [];
    const collectAdded = () => {
      for (const ev of watchedEvents) {
        const before = beforeListeners.get(ev);
        for (const fn of getListeners(ev)) {
          if (!before || !before.has(fn)) {
            added.push({ev, fn});
          }
        }
      }
    };

    try {
      // 1. Direct-only SIGUSR1 is a safe no-op.
      registerSignalHandlers([directCam]);
      collectAdded();
      const directSigUsr1 = added.filter((entry) => entry.ev === PROCESS_SIGNALS.SIGUSR1);
      assert.equal(directSigUsr1.length, 1);
      directSigUsr1[0].fn();
      t.mock.timers.tick(500);
      await flushAsync(4);
      assert.equal(queryCalls, 0);
      for (const entry of added.splice(0)) {
        process.removeListener(entry.ev, entry.fn);
      }

      // 2. Mixed cameras: SIGUSR1 stops non-motion P2P cam, clears idle non-RTSP viewer queue, selects p2pCam.
      registerSignalHandlers(cams);
      collectAdded();
      const getAdded = (/** @type {string} */ ev) => added.find((entry) => entry.ev === ev)?.fn;

      p2pCam.beginSession('p2p', t0, true);
      idleQueuedCam.registerNewViewer('v-sig1', t0);
      idleQueuedCam.setViewerWakingStatus('v-sig1', true);
      const sigUsr1 = getAdded(PROCESS_SIGNALS.SIGUSR1);
      assert.ok(sigUsr1);
      sigUsr1();
      assert.equal(p2pCam.isSessionActive(), false);
      assert.equal(idleQueuedCam.hasWakingViewer(), false);
      assert.equal(p2pCam.hasPendingBackfill(), true);
      assert.equal(
        infoLogs.some(
          (entry) => entry.scope === p2pCam && entry.msg.includes('received SIGUSR1 signal, queueing test backfill')
        ),
        true
      );
      assert.equal(queryCalls, 0);
      t.mock.timers.tick(300);
      await flushAsync(6);
      assert.equal(queryCalls, 1);

      // 3. SIGUSR2 logs synthetic test event, unhandledRejection logs without exiting, exit clears ready marker.
      configureFrigateClientHooks({
        onPushFrame: () => {},
        onEventPending: () => {},
        onEventCreated: () => {},
      });
      const sigUsr2 = getAdded(PROCESS_SIGNALS.SIGUSR2);
      assert.ok(sigUsr2);
      sigUsr2();
      assert.equal(
        infoLogs.some((entry) => entry.msg.includes('received SIGUSR2 signal, triggering synthetic test event')),
        true
      );

      const onUnhandled = getAdded('unhandledRejection');
      assert.ok(onUnhandled);
      onUnhandled(new Error('non-fatal rejection'));
      assert.equal(
        errorLogs.some(
          (m) => m.includes('unhandled promise rejection (service continuing):') && m.includes('non-fatal rejection')
        ),
        true
      );
      assert.deepEqual(exitCodes, []);

      const onExit = getAdded('exit');
      assert.ok(onExit);
      removedPaths.length = 0;
      onExit();
      assert.deepEqual(removedPaths, [READY_MARKER_FILE]);

      // 4. SIGTERM invokes shutdownBridge (with no pending saves, exits 0 after drain resolves).
      const onSigTerm = getAdded(PROCESS_SIGNALS.SIGTERM);
      assert.ok(onSigTerm);
      onSigTerm();
      await flushAsync(8);
      assert.deepEqual(exitCodes, [0]);

      // 5. uncaughtException handler invokes handleUncaughtException (re-entrant path logs and exits 1 after 1500ms).
      const onUncaught = getAdded('uncaughtException');
      assert.ok(onUncaught);
      exitCodes.length = 0;
      onUncaught(new Error('signal uncaught boom'));
      t.mock.timers.tick(1500);
      assert.deepEqual(exitCodes, [1]);
    } finally {
      for (const entry of added) {
        process.removeListener(entry.ev, entry.fn);
      }
      p2pCam.clearPendingBackfill();
    }
  });

  it('awaits Camera.stopEncoderProcess once per camera and catches non-zero ONNX shutdown rejections', async (t) => {
    // Verify: shutdownBridge(cams, 0) calls cam.stopEncoderProcess() once (without duplicating getFrames() teardown)
    // and awaits its returned Promise before exiting, while shutdownBridge(cams, 1) suppresses ONNX shutdown errors.
    const {EventEmitter} = require('node:events');
    const cam = new Camera({
      name: 'enc_drain_cam',
      rtsp_url: 'rtsp://127.0.0.1:8554/enc_drain',
      startup_snapshot: false,
    });
    const fakeEnc = Object.assign(new EventEmitter(), {
      exitCode: /** @type {number|null} */ (null),
      signalCode: /** @type {NodeJS.Signals|null} */ (null),
      stdin: {writable: false, writableNeedDrain: false, write: () => true, end() {}},
      kill() {
        return true;
      },
    });
    cam.attachEncoder(fakeEnc, 1000);

    const camStopSpy = t.mock.method(cam, 'stopEncoderProcess');
    const framesStopSpy = t.mock.method(cam.getFrames(), 'stopEncoderProcess');
    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });
    t.mock.method(fs, 'rmSync', () => {});

    const drainPromise = shutdownBridge([cam], 0);
    await flushAsync(6);
    assert.equal(camStopSpy.mock.callCount(), 1);
    assert.equal(framesStopSpy.mock.callCount(), 1, 'FramePipeline.stopEncoderProcess must only run once');
    assert.deepEqual(exitCodes, [], 'shutdownBridge must wait for encoder process exit');

    fakeEnc.exitCode = 0;
    fakeEnc.emit('close', 0, null);
    await drainPromise;
    assert.deepEqual(exitCodes, [0]);

    // Non-zero exit path must not leak unhandledRejection when sharedOnnxMaskLocator.shutdown() rejects.
    resetBridgeShutdownForTests();
    exitCodes.length = 0;
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_800_000_000_000});
    /** @type {unknown[]} */
    const unhandled = [];
    const onUnhandled = (/** @type {unknown} */ err) => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      setSharedOnnxMaskLocator({
        async shutdown() {
          throw new Error('onnx worker crashed during fatal exit');
        },
      });
      const crashPromise = shutdownBridge([], 1);
      await flushAsync(6);
      t.mock.timers.tick(1500);
      await crashPromise;
      await flushAsync(4);
      assert.deepEqual(unhandled, []);
      assert.deepEqual(exitCodes, [1]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('Verify: setActiveEufyPlatform accepts EufySdkPlatform and stops it during shutdown', async (t) => {
    const {EufySdkPlatform} = require('../../../src/adapters/eufy/eufy-sdk');
    const sdkPlatform = new EufySdkPlatform({cams: []});
    const stopSpy = t.mock.method(sdkPlatform, 'stop', async () => {});
    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => {
      exitCodes.push(code);
    });
    t.mock.method(fs, 'rmSync', () => {});

    setActiveEufyPlatform(sdkPlatform);
    await shutdownBridge([], 0);
    assert.equal(stopSpy.mock.callCount(), 1);
    assert.deepEqual(exitCodes, [0]);
  });

  it('Verify: startSdkTelemetryPoller ticks when interval > 0, skips <= 0, and clears on shutdown', async (t) => {
    const shutdownMod = require('../../../src/app/shutdown');
    assert.equal(typeof shutdownMod.startSdkTelemetryPoller, 'function');
    t.mock.timers.enable({apis: ['setInterval', 'setTimeout', 'Date'], now: 1000});
    let ticks = 0;
    shutdownMod.startSdkTelemetryPoller(0, () => {
      ticks += 1;
    });
    t.mock.timers.tick(10_000);
    assert.equal(ticks, 0);

    shutdownMod.startSdkTelemetryPoller(5000, () => {
      ticks += 1;
    });
    t.mock.timers.tick(10_000);
    assert.equal(ticks, 2);

    /** @type {number[]} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {number} */ code) => exitCodes.push(code));
    t.mock.method(fs, 'rmSync', () => {});
    await shutdownBridge([], 0);
    t.mock.timers.tick(15_000);
    assert.equal(ticks, 2);
  });
});
