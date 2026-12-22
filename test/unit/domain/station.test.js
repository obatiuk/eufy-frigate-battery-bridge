/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the Station and StationRegistry domain models (src/domain/station.js): per-station transition
 * serialization, wake pacing and instant slot handover, serialized backfill drains, query pacing, recovery cooldowns,
 * reconnect timers, and /api/status station summaries.
 */
'use strict';

const {describe, it, mock, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const {Station, StationRegistry} = require('../../../src/domain/station');

afterEach(() => {
  mock.timers.reset();
});

describe('Station wake pacing, transition locks, and backfill serialization', () => {
  it('paces consecutive wakes by 2500ms and clears pacing on P2P slot release', () => {
    // Verify: reserveWakeSlot spaces consecutive wakes while releaseWakeSlot enables instant back-to-back switching
    // (AT-13.5, AT-17.1).
    const st = new Station('SN_HB1');
    const first = st.reserveWakeSlot(1000, undefined, 2500);
    assert.deepEqual(first, {delayMs: 0, scheduledSlotAt: 3500});

    const second = st.reserveWakeSlot(2000, undefined, 2500);
    assert.deepEqual(second, {delayMs: 1500, scheduledSlotAt: 6000});

    st.releaseWakeSlotIfMatches(9999);
    assert.equal(st.nextWakeAt, 6000, 'mismatched slot timestamp leaves pacing intact');
    st.releaseWakeSlotIfMatches(6000);
    assert.equal(st.nextWakeAt, 0);

    st.paceDirectWake(5000, 2500);
    assert.equal(st.nextWakeAt, 7500);
    st.releaseWakeSlot();
    assert.equal(st.nextWakeAt, 0);
  });

  it('tracks transition promises and cleans up settled locks', async () => {
    // Verify: trackTransition serializes teardown promises and removes itself from active count once settled.
    const reg = new StationRegistry();
    assert.equal(reg.activeTransitionCount(), 0);
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const st = reg.get('SN_HB1');
    st.trackTransition(gate);
    assert.equal(reg.activeTransitionCount(), 1);
    release();
    await st.getTransition();
    assert.equal(reg.activeTransitionCount(), 0);
  });

  it('serializes backfill steps per station, coalesces re-entrant ticks, and tracks query cooldown', async () => {
    // Verify: scheduleBackfill runs steps sequentially with the latest coalesced timestamp (RT-42).
    const st = new Station('SN_HB1');
    /** @type {number[]} */
    const seen = [];
    /** @type {() => void} */
    let releaseFirst = () => {};
    const firstBlock = new Promise((resolve) => {
      releaseFirst = () => resolve(undefined);
    });

    const p1 = st.scheduleBackfill(
      1000,
      async (stepNow) => {
        seen.push(stepNow);
        if (seen.length === 1) {
          await firstBlock;
        }
      },
      () => {}
    );
    const p2 = st.scheduleBackfill(
      1500,
      async () => {},
      () => {}
    );
    const p3 = st.scheduleBackfill(
      2200,
      async () => {},
      () => {}
    );
    assert.equal(p1, p2);
    assert.equal(p1, p3);
    releaseFirst();
    await p1;
    assert.deepEqual(seen, [1000, 2200]);

    st.markBackfillQueried(5000);
    assert.equal(st.getLastBackfillQueryAt(), 5000);
    st.clearBackfillQueryCooldown();
    assert.equal(st.getLastBackfillQueryAt(), 0);
  });
});

describe('Station recovery state, reconnect timer, and status summary', () => {
  it('enforces 60s recycle cooldown, suppresses disconnect during recycle, and schedules reconnects', () => {
    // Verify: beginRecycle enforces cooldown, sets recycling flag, and noteActivity clears timeouts and timers.
    mock.timers.enable({apis: ['setTimeout']});
    const st = new Station('SN_HB1');
    assert.equal(st.getSerial(), 'SN_HB1');
    assert.equal(st.isKnown(), false);
    st.markKnown();
    assert.equal(st.isKnown(), true);
    st.markDisconnected(true);
    assert.equal(st.disconnected, true);

    assert.equal(st.recordWakeTimeout(), 1);
    assert.equal(st.canRecycle(10000, false, 60000), true);
    assert.equal(st.canRecycle(10000, true, 60000), false, 'active video blocks station recycle');

    st.markRecycleStarted(10000);
    assert.equal(st.isRecycling(), true);
    assert.equal(st.unresponsiveTimeouts, 0);
    assert.equal(st.canRecycle(30000, false, 60000), false, '60s cooldown blocks back-to-back recycle');
    st.markRecycleFinished();
    assert.equal(st.isRecycling(), false);

    let fired = 0;
    st.scheduleReconnect(10000, () => {
      fired++;
    });
    assert.equal(st.isReconnecting(), true);
    st.scheduleReconnect(10000, () => {
      fired += 10;
    });
    mock.timers.tick(10000);
    assert.equal(fired, 1);
    assert.equal(st.isReconnecting(), false);

    st.scheduleReconnect(10000, () => {
      fired++;
    });
    st.noteActivity();
    assert.equal(st.disconnected, false);
    assert.equal(st.isReconnecting(), false);
  });

  it('builds frozen /api/status summaries across configured and discovered stations', () => {
    // Verify: StationRegistry.buildSummaries merges camera and known station serials and reports P2P slot occupancy.
    const {Camera} = require('../../../src/domain/camera');
    const reg = new StationRegistry();
    const cam1 = new Camera({serial: 'T8161T0000000001', name: 'front', station_serial: 'SN_HB1'});
    cam1.beginSession('p2p', 1000, true);
    const cam2 = new Camera({serial: 'T8161T0000000002', name: 'back', station_serial: 'SN_HB1'});
    const cams = [cam1, cam2];
    reg.bindCameras(cams);
    reg.registerKnown('SN_HB2');

    const summaries = reg.buildSummaries(cams, true);
    assert.deepEqual(summaries, [
      {
        serial: 'SN_HB1',
        connected: true,
        recycling: false,
        reconnecting: false,
        p2p_busy: true,
        active_p2p_camera: 'front',
        cameras: ['front', 'back'],
      },
      {
        serial: 'SN_HB2',
        connected: true,
        recycling: false,
        reconnecting: false,
        p2p_busy: false,
        active_p2p_camera: null,
        cameras: [],
      },
    ]);
  });

  it(
    'catches backfill errors, waits for active transitions, collects serials, resets state, ' +
      'and reflects disconnects',
    async () => {
      // Verify: scheduleBackfill routes thrown errors to onErrorFn and releases its lock, waitForTransitions awaits
      // settled/rejected promises, collectKnownSerials/getKnownSerials enforce camera binding, resetRecovery and
      // resetOrchestration clear state, and toStatusSummary marks connected=false on WS, station, or camera disconnect.
      mock.timers.enable({apis: ['setTimeout']});
      const {Camera} = require('../../../src/domain/camera');
      const st = new Station('SN_ERR');
      const boom = new Error('backfill failed');
      /** @type {unknown[]} */
      const errors = [];

      await st.scheduleBackfill(
        1000,
        async () => {
          throw boom;
        },
        (err) => {
          errors.push(err);
        }
      );
      assert.equal(errors.length, 1);
      assert.equal(errors[0], boom);
      assert.equal(st.backfillPromise, null);

      let retried = false;
      await st.scheduleBackfill(
        2000,
        async () => {
          retried = true;
        },
        (err) => {
          errors.push(err);
        }
      );
      assert.equal(retried, true);
      assert.equal(errors.length, 1);

      const reg = new StationRegistry();
      await reg.waitForTransitions();
      /** @type {(err: Error) => void} */
      let rejectTx = () => {};
      const failingTx = new Promise((_resolve, reject) => {
        rejectTx = reject;
      });
      const txStation = reg.get('SN_HB1');
      txStation.trackTransition(failingTx);
      let waited = false;
      const waitPromise = reg.waitForTransitions().then(() => {
        waited = true;
      });
      assert.equal(waited, false);
      rejectTx(new Error('tx fail'));
      await waitPromise;
      assert.equal(waited, true);
      assert.equal(reg.activeTransitionCount(), 0);

      const camA = new Camera({serial: 'T8161T0000000011', name: 'side', station_serial: 'SN_HB3'});
      const camNoStation = new Camera({name: 'direct_only', rtsp_url: 'rtsp://127.0.0.1:8554/direct_only'});
      assert.deepEqual(reg.collectKnownSerials([camA, camNoStation]), ['SN_HB3']);
      assert.deepEqual(reg.getKnownSerials([camA]), [], 'unbound camera list returns frozen empty array');
      reg.bindCameras([camA]);
      assert.equal(Object.isFrozen(reg.getKnownSerials([camA])), true);
      assert.deepEqual(reg.getKnownSerials([camA]), []);

      const boundCams = [camA];
      reg.bindCameras(boundCams);
      assert.deepEqual(reg.getKnownSerials(boundCams), ['SN_HB3']);

      // resetRecovery and resetOrchestration clear all flags, counters, locks, and timers
      const s3 = reg.get('SN_HB3');
      s3.markDisconnected(true);
      s3.markRecycleStarted(5000);
      s3.recordWakeTimeout();
      s3.scheduleReconnect(10_000, () => {});
      s3.trackTransition(new Promise(() => {}));
      s3.paceDirectWake(5000, 2500);
      s3.markBackfillQueried(5000);
      reg.resetRecovery();
      assert.equal(s3.isKnown(), false);
      assert.equal(s3.disconnected, false);
      assert.equal(s3.isRecycling(), false);
      assert.equal(s3.unresponsiveTimeouts, 0);
      assert.equal(s3.lastRecoveryAt, 0);
      assert.equal(s3.isReconnecting(), false);
      reg.resetOrchestration();
      assert.equal(s3.hasActiveTransition(), false);
      assert.equal(s3.nextWakeAt, 0);
      assert.equal(s3.backfillPromise, null);
      assert.equal(s3.backfillPendingAt, null);
      assert.equal(s3.getLastBackfillQueryAt(), 0);

      // toStatusSummary connected=false under wsConnected=false, disconnected=true, and !telemetry.isStationConnected()
      const summaryCam = new Camera({serial: 'T8161T0000000012', name: 'gate', station_serial: 'SN_SUM'});
      const sumStation = new Station('SN_SUM');
      assert.equal(sumStation.toStatusSummary([summaryCam], false).connected, false);
      sumStation.markDisconnected(true);
      assert.equal(sumStation.toStatusSummary([summaryCam], true).connected, false);
      sumStation.markDisconnected(false);
      summaryCam.getTelemetry().updateServiceHealth({stationConnected: false});
      assert.equal(sumStation.toStatusSummary([summaryCam], true).connected, false);
    }
  );
});
