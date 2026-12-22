// Verify: HomeBase local database query matching, serialized backfill queue execution,
// and RPC/exception resilience in src/session/backfill.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase local database query matching, serialized backfill queue execution,
 * and RPC/exception resilience (src/session/backfill.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {Camera} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {log} = require('../../../src/infra/logger');
const {defaultEufyWsPlatform, configureEufyClientHooks, connectWs} = require('../../../src/adapters/eufy/eufy-ws');
const {handleDatabaseQueryResult, processBackfillQueue} = require('../../../src/session/backfill');
const orchestrator = require('../../../src/session');
const {initOrchestrator, stop} = orchestrator;

describe('HomeBase Backfill Queue & Database Matching (src/session/backfill.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('ignores unknown device serials and matches settled clips in backfill-queue.js handleDatabaseQueryResult', () => {
    // Verify handleDatabaseQueryResult skips unknown serials safely and routes clip matching via Camera.getBackfill().
    const now = Date.now();
    const bfCam = new Camera({
      serial: 'SN0000000902',
      name: 'db_match_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000092',
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
    bfCam.queueEventBackfill(now - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
    });
    const beforeBf = bfCam.toStatusSummary(now).backfill;
    assert.ok(beforeBf);
    assert.equal(beforeBf.state, 'ready_to_query');

    handleDatabaseQueryResult({
      source: 'station',
      event: 'database query local',
      serialNumber: 'T8030P0000000092',
      returnCode: 0,
      data: [
        {
          device_sn: 'SN_UNCONFIGURED',
          storage_path: '/zx/20261128120000.zxvideo',
          start_time: now - 19_000,
          cipher_id: 1,
        },
        {
          device_sn: 'SN0000000902',
          storage_path: '/zx/20261128120001.zxvideo',
          start_time: now - 19_000,
          cipher_id: 7,
        },
      ],
    });
    const afterBf = bfCam.toStatusSummary(now).backfill;
    assert.ok(afterBf);
    assert.equal(afterBf.state, 'matched');
    bfCam.clearPendingBackfill();
  });

  it('logs failed backfill query and cancel_download RPCs and catches processBackfillQueue exceptions', async () => {
    // Verify backfill database query RPC failures warn, unexpected cancel_download RPC errors log at debug,
    // and thrown exceptions inside processBackfillQueue are caught and logged at error level instead of rejecting.
    const bfCam = new Camera({
      serial: 'SN0000000091',
      name: 'bf_err_cam',
      mode: 'backfill',
      station_serial: 'SN0000000090',
    });

    class FailingBackfillWs {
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
        if (cb) cb();
        const msgHandler = this.handlers.get('message');
        if (!msgHandler) return;
        queueMicrotask(() => {
          if (msg.command === 'set_api_schema' || msg.command === 'start_listening') {
            msgHandler(
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: true,
                result: {
                  state: {
                    driver: {connected: true},
                    stations: [{serialNumber: 'SN0000000090', connected: true}],
                    devices: [],
                  },
                },
              })
            );
            return;
          }
          msgHandler(
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: false,
              errorCode: msg.command === 'device.cancel_download' ? 'command_failed' : 'station_not_connected',
            })
          );
        });
      }
      close() {}
    }

    /** @type {FailingBackfillWs|null} */
    let wsInstance = null;
    configureEufyClientHooks({
      cams: [bfCam],
      bySerial: new Map([[bfCam.getSerial(), bfCam]]),
      isShuttingDown: () => false,
      WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
        /** @type {unknown} */ (
          function MockWs() {
            wsInstance = new FailingBackfillWs();
            return wsInstance;
          }
        )
      ),
    });
    connectWs();
    configureEufyClientHooks({isShuttingDown: () => true});
    const activeFailWs = /** @type {FailingBackfillWs|null} */ (wsInstance);
    assert.ok(activeFailWs);
    const failMsgHandler = activeFailWs.handlers.get('message');
    assert.ok(failMsgHandler);
    await failMsgHandler(JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await new Promise((resolve) => setImmediate(resolve));

    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});

    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const debugs = [];
    /** @type {string[]} */
    const errors = [];
    const origWarn = log.warn;
    const origDebug = log.debug;
    const origError = log.error;
    log.warn = (_scope, msg) => warns.push(String(msg));
    log.debug = (_scope, msg) => debugs.push(String(msg));
    log.error = (_scope, msg) => errors.push(String(msg));

    try {
      const now = Date.now();
      bfCam.queueEventBackfill(now - 20000, {
        eventName: 'person detected',
        personName: '',
        reason: 'person detected',
        evPriority: 200,
        recordingActive: true,
      });
      bfCam.recordMotionCleared(now - 10000, {settleMs: 4000, minVideoMs: 10000, eventName: 'person detected'});
      await processBackfillQueue(now);

      assert.equal(
        warns.some((m) => m.includes('station.database_query_by_date failed') && m.includes('station_not_connected')),
        true,
        'Failed station.database_query_by_date RPC must log a warning with errorCode'
      );
      assert.equal(
        warns.some(
          (m) => m.includes('station.database_query_latest_info failed') && m.includes('station_not_connected')
        ),
        true,
        'Failed station.database_query_latest_info RPC must log a warning with errorCode'
      );

      bfCam.beginBackfillDownload(
        {
          storagePath: '/zx/cancel_err.zxvideo',
          cipherId: 1,
          clipMs: now - 15000,
          event: 'person detected',
          personName: '',
          reason: 'person detected',
        },
        now
      );
      stop(bfCam, 'preempted download test', {
        preemptedByViewer: false,
        initiator: 'bridge-arbitrator/live-over-download',
      });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        debugs.some((m) => m.includes('device.cancel_download returned errorCode=command_failed')),
        true,
        'Unexpected device.cancel_download failure must be logged at debug level'
      );

      const throwingCam = Object.create(bfCam);
      throwingCam.expirePendingBackfillIfNeeded = () => {
        throw new Error('synthetic_backfill_tick_boom');
      };
      initOrchestrator(
        [throwingCam],
        new Map([[bfCam.getSerial(), throwingCam]]),
        () => false,
        buildRealSessionPorts()
      );
      await assert.doesNotReject(() => processBackfillQueue(now + 5000));
      assert.equal(
        errors.some((m) => m.includes('synthetic_backfill_tick_boom')),
        true,
        'processBackfillQueue must catch thrown exceptions and log the error stack/message'
      );
    } finally {
      log.warn = origWarn;
      log.debug = origDebug;
      log.error = origError;
    }
  });

  it('extends 10 fps backfill Frigate events and logs 10 fps clip duration on download finished', (t) => {
    // Verify: handleDownloadFinishedEvent omits hardcoded LIVE_FPS overrides when checking Frigate event extensions
    // and transfer-complete logs, extending 600-packet 10 fps clips to 66s and logging estClipDuration=60.0s.
    const {FRAME} = require('../../../src/infra/config');
    const {handleDownloadFinishedEvent} = require('../../../src/session/backfill');
    const now = Date.now();
    const bfCam = new Camera({
      serial: 'SN0000000909',
      name: 'night_dl_done_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000099',
      startup_snapshot: false,
    });
    const realPorts = buildRealSessionPorts();
    /** @type {string[]} */
    const portCalls = [];
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      flushDecoderInput: (/** @type {Camera} */ c) => {
        portCalls.push('flushDecoderInput:' + c.getName());
      },
    });
    const fakeFrigate = Object.freeze({
      ...realPorts.frigate,
      frigateEvent: (/** @type {Camera} */ c, /** @type {string} */ label, /** @type {string} */ person = '') => {
        portCalls.push('frigateEvent:' + c.getName() + ':' + label + ':' + person);
      },
    });
    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false, {
      media: fakeMedia,
      frigate: fakeFrigate,
    });
    orchestrator.configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
    bfCam.beginBackfillDownload(
      {
        storagePath: '/zx/night_done_600_10fps.zxvideo',
        cipherId: 4,
        clipMs: now - 70_000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      now - 500
    );
    for (let i = 0; i < 600; i++) {
      bfCam.markP2pVideoPacketReceived(now - 400, 10);
    }
    const frame0 = Buffer.alloc(FRAME, 0x11);
    bfCam.recordDecodedFrame(frame0, frame0, {now: now - 350, lastSeenHm: '01:00'});
    bfCam.bufferDownloadFrame(Buffer.alloc(FRAME, 0x12), 1000);
    bfCam.tryUpgradeOrQueueFrigateEvent('person', '', now - 400);
    bfCam.getEventFiling().beginSnapshotWait();
    bfCam.getEventFiling().complete(now - 100, 46);

    const extendSpy = t.mock.method(bfCam, 'shouldExtendFrigateEvent');
    const logFmtSpy = t.mock.method(bfCam, 'formatBackfillTransferCompleteLog');
    /** @type {string[]} */
    const debugs = [];
    const origDebug = log.debug;
    log.debug = (_scope, msg) => debugs.push(String(msg));

    try {
      handleDownloadFinishedEvent(bfCam);
      assert.equal(extendSpy.mock.callCount() >= 1, true);
      assert.equal(
        extendSpy.mock.calls.every((c) => c.arguments.length === 1),
        true
      );
      assert.equal(logFmtSpy.mock.callCount(), 1);
      assert.equal(logFmtSpy.mock.calls[0].arguments.length, 1);
      assert.deepEqual(portCalls, [
        'flushDecoderInput:night_dl_done_cam',
        'frigateEvent:night_dl_done_cam:person detected:',
      ]);
      assert.equal(
        debugs.some((m) => m.includes('at 10 fps') && m.includes('estClipDuration=60.0s')),
        true
      );
    } finally {
      log.debug = origDebug;
    }
  });

  it('Verify: accepts nullable or injected RecordingSource without vendor commands', async () => {
    const now = Date.now();
    const bfCam = new Camera({
      serial: 'SN0000000963',
      name: 'role_bf_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000963',
      startup_snapshot: false,
    });
    bfCam.queueEventBackfill(now - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'person detected',
      evPriority: 200,
      recordingActive: false,
    });

    // Null RecordingSource is a safe no-op.
    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: null,
      recordingSource: null,
    });
    await processBackfillQueue(now);
    assert.equal(bfCam.toStatusSummary(now).backfill?.query_attempts, 0);

    // Injected RecordingSource handles queryRecordings with canonical RecordingQueryRange.
    /** @type {Array<{cam: Camera, range: {startDate: string, endDate: string}, includeLatest: boolean}>} */
    const queried = [];
    const mockPlatform = {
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
    };
    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: mockPlatform,
      recordingSource: {
        queryRecordings: async (cam, range, includeLatest) => {
          queried.push({cam, range, includeLatest});
          return {ok: true};
        },
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => ({ok: true}),
      },
    });
    await processBackfillQueue(now);
    assert.equal(queried.length, 1);
    assert.equal(queried[0].cam, bfCam);
    assert.equal(queried[0].includeLatest, true);
    assert.match(queried[0].range.startDate, /^\d{8}$/);
    assert.match(queried[0].range.endDate, /^\d{8}$/);
    bfCam.clearPendingBackfill();
  });

  it('expires stale jobs, guards download races, handles start/query/station errors, and empty finish', async (t) => {
    // Verify: runStationBackfillStep expires stale backfill jobs, guards against post-transition session loss,
    // stops and re-arbitrates on startDownload !ok, gives up after max query attempts, warns when stationSerial is
    // unknown, and handleDownloadFinishedEvent skips stale sessions and logs bufferedCount === 0.
    const {handleDownloadFinishedEvent} = require('../../../src/session/backfill');
    const t0 = 1_850_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    /** @type {string[]} */
    const warns = [];
    /** @type {string[]} */
    const debugs = [];
    t.mock.method(log, 'warn', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      warns.push(String(msg));
    });
    t.mock.method(log, 'debug', (/** @type {unknown} */ _scope, /** @type {unknown} */ msg) => {
      debugs.push(String(msg));
    });

    const readyPlatform = {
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
    };

    const cam = new Camera({
      serial: 'SN0000000971',
      name: 'bf_step_cam',
      mode: 'backfill',
      station_serial: 'HB0000000971',
      startup_snapshot: false,
    });
    let queryCalls = 0;
    let startDownloadCalls = 0;
    /** @type {import('../../../src/adapters/eufy/contract').EufyActionResult} */
    let startDownloadResult = {ok: true};
    const realPorts = buildRealSessionPorts();
    /** @type {string[]} */
    const portCalls = [];
    const fakePorts = {
      media: Object.freeze({
        ...realPorts.media,
        pushFrameToEncoder: (/** @type {Camera} */ c) => {
          portCalls.push('push:' + c.getName());
        },
        flushDecoderInput: (/** @type {Camera} */ c) => {
          portCalls.push('flush:' + c.getName());
        },
      }),
      frigate: Object.freeze({
        ...realPorts.frigate,
        frigateEvent: (/** @type {Camera} */ c, /** @type {string} */ label, /** @type {string} */ person = '') => {
          portCalls.push('frigate:' + c.getName() + ':' + label + ':' + person);
        },
      }),
    };

    initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, fakePorts);
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: readyPlatform,
      recordingSource: {
        queryRecordings: async () => {
          queryCalls += 1;
          return {ok: true};
        },
        startDownload: async () => {
          startDownloadCalls += 1;
          return startDownloadResult;
        },
        cancelDownload: async () => ({ok: true}),
      },
    });

    // 1. Stale pending job expires (> 300s old) and triggers arbitrate when wantsWake is true.
    cam.queueEventBackfill(t0 - 301_000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'stale-motion',
      evPriority: 100,
      recordingActive: false,
    });
    cam.registerNewViewer('v-exp', t0);
    cam.setViewerWakingStatus('v-exp', true);
    cam
      .getSession()
      .getHold()
      .setViewUntil(t0 + 20_000);
    await processBackfillQueue(t0);
    assert.equal(cam.hasPendingBackfill(), false);
    assert.equal(
      debugs.some((m) => m.includes('expired unfulfilled backfill request (stale-motion)')),
      true
    );
    assert.equal(cam.isSessionActive(), true);
    assert.equal(cam.getActiveMode(), 'p2p');
    cam.endSession(t0 + 1, {hadVideo: false, closedMode: 'p2p'});
    cam.clearViewerQueue('cleanup');

    // 2. readyCam post-transition !attempt.isCurrent() skips startDownload.
    /** @type {() => void} */
    let releaseTransition = () => {};
    stations.get(cam.getStationKey()).trackTransition(
      new Promise((resolve) => {
        releaseTransition = () => resolve(undefined);
      })
    );
    cam.queueEventBackfill(t0 - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'race-guard',
      evPriority: 200,
      recordingActive: false,
    });
    cam.getBackfill().tryMatchCandidate({
      storagePath: '/zx/race.zxvideo',
      cipherId: 2,
      clipMs: t0 - 19_000,
    });
    const raceStep = processBackfillQueue(t0);
    await new Promise((r) => setImmediate(r));
    assert.equal(cam.getActiveMode(), 'download');
    cam.endSession(t0 + 100, {hadVideo: false, closedMode: 'download'});
    releaseTransition();
    await raceStep;
    assert.equal(startDownloadCalls, 0);
    cam.clearPendingBackfill();

    // 3. startDownload !res.ok warns, stops with error/download-failed, and re-arbitrates.
    stations.resetOrchestration();
    startDownloadCalls = 0;
    startDownloadResult = {ok: false, errorCode: 'failed', detail: 'download_busy'};
    cam.queueEventBackfill(t0 - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'dl-fail',
      evPriority: 200,
      recordingActive: false,
    });
    cam.getBackfill().tryMatchCandidate({
      storagePath: '/zx/fail.zxvideo',
      cipherId: 3,
      clipMs: t0 - 19_000,
    });
    await processBackfillQueue(t0);
    assert.equal(startDownloadCalls, 1);
    assert.equal(cam.isSessionActive(), false);
    assert.equal(
      warns.some((m) => m.includes('device.start_download failed (errorCode=download_busy)')),
      true
    );
    cam.clearPendingBackfill();

    // 4. !queryState.allowed gives up after 10 attempts and warns without calling queryRecordings.
    warns.length = 0;
    queryCalls = 0;
    cam.queueEventBackfill(t0 - 20_000, {
      eventName: 'person detected',
      personName: '',
      reason: 'max-query',
      evPriority: 200,
      recordingActive: false,
    });
    const pendingJob = cam.getBackfill().getPendingJob();
    assert.ok(pendingJob);
    for (let i = 0; i < 10; i++) {
      pendingJob.consumeQueryAttempt();
    }
    await processBackfillQueue(t0 + 10_000);
    assert.equal(queryCalls, 0);
    assert.equal(cam.hasPendingBackfill(), false);
    assert.equal(
      warns.some((m) => m.includes('giving up on backfill query after 10 attempts (max-query)')),
      true
    );
    assert.equal(portCalls.includes('push:bf_step_cam'), true);
    assert.equal(portCalls.includes('frigate:bf_step_cam:person detected:'), true);
    cam.clearPendingBackfill();

    // 5. Missing stationSerial warns and skips queryRecordings.
    const noStationCam = new Camera({
      serial: 'SN0000000972',
      name: 'bf_no_station',
      mode: 'backfill',
      startup_snapshot: false,
    });
    warns.length = 0;
    queryCalls = 0;
    initOrchestrator(
      [noStationCam],
      new Map([[noStationCam.getSerial(), noStationCam]]),
      () => false,
      buildRealSessionPorts()
    );
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: readyPlatform,
      recordingSource: {
        queryRecordings: async () => {
          queryCalls += 1;
          return {ok: true};
        },
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => ({ok: true}),
      },
    });
    noStationCam.queueEventBackfill(t0 - 20_000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'no-station',
      evPriority: 100,
      recordingActive: false,
    });
    await processBackfillQueue(t0);
    assert.equal(queryCalls, 0);
    assert.equal(
      warns.some((m) => m.includes('cannot query backfill clip: stationSerial not yet known')),
      true
    );
    noStationCam.clearPendingBackfill();

    // 6. handleDownloadFinishedEvent ignores stale non-download sessions and logs bufferedCount === 0.
    debugs.length = 0;
    handleDownloadFinishedEvent(cam);
    assert.equal(
      debugs.some((m) => m.includes('eufy clip transfer complete')),
      false
    );

    initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, fakePorts);
    orchestrator.configureOrchestratorPorts({eufyPlatform: readyPlatform});
    portCalls.length = 0;
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/empty_done.zxvideo',
        cipherId: 5,
        clipMs: t0 - 15_000,
        event: 'motion detected',
        personName: '',
        reason: 'empty-done',
      },
      t0
    );
    const sid = cam.getSession().getId();
    handleDownloadFinishedEvent(cam);
    assert.deepEqual(portCalls, ['flush:bf_step_cam', 'frigate:bf_step_cam:motion detected:']);
    assert.equal(
      debugs.some(
        (m) =>
          m.includes('eufy clip transfer complete, flushing decoder and holding final frame before sleep') &&
          m.includes('session=' + sid)
      ),
      true
    );
    cam.endSession(t0 + 100, {hadVideo: false, closedMode: 'download'});
    cam.clearPendingBackfill();
  });

  it('Verify: handleDatabaseQueryResult delegates parsing to RecordingSource and handles missing parser', () => {
    const t0 = 1_850_000_000_000;
    const now = Date.now();
    const readyCam = new Camera({
      serial: 'SN0000000981',
      name: 'bf_port_ready',
      mode: 'backfill',
      station_serial: 'HB0000000981',
      startup_snapshot: false,
    });
    const recordingCam = new Camera({
      serial: 'SN0000000982',
      name: 'bf_port_recording',
      mode: 'backfill',
      station_serial: 'HB0000000981',
      startup_snapshot: false,
    });
    readyCam.queueEventBackfill(now - 20_000, {
      eventName: 'person detected',
      personName: 'Alex',
      reason: 'person detected (Alex)',
      evPriority: 200,
      recordingActive: false,
    });
    recordingCam.queueEventBackfill(now - 1_000, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: true,
    });

    const cams = [readyCam, recordingCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));
    const rawEvent = {
      source: 'station',
      event: 'database query latest',
      serialNumber: 'HB0000000981',
      returnCode: 0,
      data: [],
    };

    // 1. Null recordingSource is a safe no-op.
    initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
    orchestrator.configureOrchestratorPorts({eufyPlatform: null, recordingSource: null});
    assert.doesNotThrow(() => handleDatabaseQueryResult(rawEvent));
    assert.equal(readyCam.toStatusSummary(now).backfill?.state, 'ready_to_query');

    // 2. RecordingSource without parseDatabaseQueryEvent is a safe no-op.
    orchestrator.configureOrchestratorPorts({
      eufyPlatform: null,
      recordingSource: {
        queryRecordings: async () => ({ok: true}),
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => ({ok: true}),
      },
    });
    assert.doesNotThrow(() => handleDatabaseQueryResult(rawEvent));
    assert.equal(readyCam.toStatusSummary(now).backfill?.state, 'ready_to_query');

    // 3. Injected parser receives raw event, preserves label/person, and skips unknown or recording cameras.
    /** @type {unknown[]} */
    const seenEvents = [];
    /** @type {string[]} */
    const debugs = [];
    const origDebug = log.debug;
    log.debug = (_scope, msg) => debugs.push(String(msg));
    try {
      orchestrator.configureOrchestratorPorts({
        eufyPlatform: null,
        recordingSource: {
          queryRecordings: async () => ({ok: true}),
          startDownload: async () => ({ok: true}),
          cancelDownload: async () => ({ok: true}),
          parseDatabaseQueryEvent: (ev) => {
            seenEvents.push(ev);
            return {
              eventLog: 'port-parsed database query (matches=3)',
              matches: [
                {
                  serialNumber: 'SN_UNKNOWN_PORT',
                  record: {storagePath: '/zx/unknown.zxvideo', cipherId: 1, clipMs: now - 19_000},
                },
                {
                  serialNumber: recordingCam.getSerial(),
                  record: {storagePath: '/zx/recording.zxvideo', cipherId: 2, clipMs: now - 500},
                },
                {
                  serialNumber: readyCam.getSerial(),
                  record: {storagePath: '/zx/ready_newer.zxvideo', cipherId: 7, clipMs: now - 18_000},
                },
                {
                  serialNumber: readyCam.getSerial(),
                  record: {storagePath: '/zx/ready_older.zxvideo', cipherId: 6, clipMs: now - 19_500},
                },
              ],
            };
          },
        },
      });
      handleDatabaseQueryResult(rawEvent);
      assert.equal(seenEvents.length, 1);
      assert.equal(seenEvents[0], rawEvent);
      assert.equal(
        debugs.some((m) => m.includes('port-parsed database query (matches=3)')),
        true
      );
      assert.equal(recordingCam.getBackfill().getNextClip(), null);
      const firstClip = readyCam.getBackfill().getNextClip();
      assert.ok(firstClip);
      assert.equal(firstClip.storagePath, '/zx/ready_older.zxvideo');
      assert.equal(firstClip.event, 'person detected');
      assert.equal(firstClip.personName, 'Alex');
      assert.equal(readyCam.toStatusSummary(t0).backfill?.state, 'matched');
    } finally {
      log.debug = origDebug;
      readyCam.clearPendingBackfill();
      recordingCam.clearPendingBackfill();
    }
  });
});
