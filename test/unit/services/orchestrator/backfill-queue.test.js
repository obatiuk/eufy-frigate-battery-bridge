// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase local database query matching, serialized backfill queue execution,
 * and RPC/exception resilience (src/services/orchestrator/backfill-queue.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {stations} = require('../../../../src/domain/station');
const {log} = require('../../../../src/logger');
const {configureEufyClientHooks, connectWs} = require('../../../../src/services/eufy-client');
const {
  handleDatabaseQueryResult,
  processBackfillQueue,
} = require('../../../../src/services/orchestrator/backfill-queue');
const orchestrator = require('../../../../src/services/stream-orchestrator');
const {initOrchestrator, stop} = orchestrator;

describe('HomeBase Backfill Queue & Database Matching (src/services/orchestrator/backfill-queue.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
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
    orchestrator.initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false);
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
      WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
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

    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false);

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
        false,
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
      initOrchestrator([throwingCam], new Map([[bfCam.getSerial(), throwingCam]]), () => false);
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
    const {FRAME} = require('../../../../src/config');
    const {handleDownloadFinishedEvent} = require('../../../../src/services/orchestrator/backfill-queue');
    const now = Date.now();
    const bfCam = new Camera({
      serial: 'SN0000000909',
      name: 'night_dl_done_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000099',
      startup_snapshot: false,
    });
    initOrchestrator([bfCam], new Map([[bfCam.getSerial(), bfCam]]), () => false);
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
      assert.equal(bfCam.getEventFiling().hasPendingDispatch(), true);
      assert.equal(
        debugs.some((m) => m.includes('at 10 fps') && m.includes('estClipDuration=60.0s')),
        true
      );
    } finally {
      log.debug = origDebug;
      bfCam.getEventFiling().abort('test cleanup');
    }
  });
});
