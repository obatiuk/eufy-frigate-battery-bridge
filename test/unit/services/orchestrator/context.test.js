// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for OrchestratorContext camera registry, station transition tracking, housekeeping timers,
 * and error rate limiting (src/services/orchestrator/context.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {StationRegistry, stations} = require('../../../../src/domain/station');
const {
  OrchestratorContext,
  orchestratorContext,
  resetOrchestratorContext,
  configureOrchestratorContext,
  getCams,
  findCameraBySerial,
  getActiveStationTransitionCount,
} = require('../../../../src/services/orchestrator/context');
const orchestrator = require('../../../../src/services/stream-orchestrator');

describe('OrchestratorContext State & Transitions (src/services/orchestrator/context.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('tracks configured cameras, serial lookup, and station transitions in context.js', () => {
    // Verify context.js stores camera collections, serial lookup, and active station transition counts.
    const cam = new Camera({serial: 'SN0000000301', name: 'ctx_cam', mode: 'p2p'});
    const map = new Map([[cam.getSerial(), cam]]);
    configureOrchestratorContext([cam], map, () => false);
    assert.deepEqual(getCams(), [cam]);
    assert.equal(findCameraBySerial('SN0000000301'), cam);
    assert.equal(findCameraBySerial('MISSING'), undefined);
    assert.equal(getActiveStationTransitionCount(), 0);
  });

  it(
    'encapsulates camera list, serial map, shutdown predicate, arbitrator, and housekeeping ' +
      'in OrchestratorContext',
    async (t) => {
      // Verify OrchestratorContext constructs isolated state, resets in one call, and leaves zero module-level let
      // globals or import-time registerArbitrator() calls across src/services/orchestrator/*.
      assert.equal(typeof OrchestratorContext, 'function');
      assert.equal(orchestrator.OrchestratorContext, OrchestratorContext);
      assert.equal(orchestrator.resetOrchestratorContext, resetOrchestratorContext);
      assert.equal(orchestratorContext instanceof OrchestratorContext, true);

      t.mock.timers.enable({apis: ['setInterval', 'setTimeout']});
      const isoCam = new Camera({serial: 'SN0000000821', name: 'iso_orch_cam', mode: 'p2p'});
      const isoMap = new Map([[isoCam.getSerial(), isoCam]]);
      const isoStations = new StationRegistry();
      /** @type {Array<number|undefined>} */
      const arbitrated = [];
      let shuttingDown = false;

      const ctx = new OrchestratorContext({
        cams: [isoCam],
        bySerial: isoMap,
        isShuttingDown: () => shuttingDown,
        arbitrate: (now) => arbitrated.push(now),
        stationRegistry: isoStations,
      });

      // Isolated context never mutates the module-level default orchestratorContext.
      assert.deepEqual(getCams(), []);
      assert.equal(findCameraBySerial('SN0000000821'), undefined);
      assert.deepEqual(ctx.getCams(), [isoCam]);
      assert.equal(ctx.findCameraBySerial('SN0000000821'), isoCam);
      assert.equal(ctx.isShuttingDown(), false);
      shuttingDown = true;
      assert.equal(ctx.isShuttingDown(), true);

      ctx.invokeArbitrate(42_000);
      assert.deepEqual(arbitrated, [42_000]);

      // Station transitions, housekeeping timer, and error rate-limit gate live on OrchestratorContext.
      /** @type {(() => void)|null} */
      let releaseTransition = null;
      const transitionDone = new Promise((resolve) => {
        releaseTransition = /** @type {() => void} */ (resolve);
      });
      ctx.setStationTransition(isoCam, transitionDone);
      assert.equal(ctx.getActiveStationTransitionCount(), 1);
      assert.equal(getActiveStationTransitionCount(), 0, 'isolated context must not touch global station transitions');
      const releaseFn = /** @type {(() => void)|null} */ (releaseTransition);
      if (releaseFn) releaseFn();
      await ctx.waitForStationTransitions();
      assert.equal(ctx.getActiveStationTransitionCount(), 0);

      let ticks = 0;
      ctx.startHousekeepingLoop(500, () => {
        ticks += 1;
      });
      t.mock.timers.tick(1_500);
      assert.equal(ticks, 3);

      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 10_000).allowed, true);
      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 15_000).allowed, false);

      // Override arbitrator temporarily, then verify single-call reset() clears state and restores default arbitrator.
      ctx.registerArbitrator(() => arbitrated.push(-1));
      ctx.invokeArbitrate(99_000);
      assert.deepEqual(arbitrated, [42_000, -1]);

      ctx.reset();
      assert.deepEqual(ctx.getCams(), []);
      assert.equal(ctx.findCameraBySerial('SN0000000821'), undefined);
      assert.equal(ctx.isShuttingDown(), false);
      assert.equal(ctx.evaluateHousekeepingError('iso_orch_cam:camera-tick', 15_000).allowed, true);
      t.mock.timers.tick(1_000);
      assert.equal(ticks, 3, 'reset() must stop the context housekeeping loop');
      ctx.invokeArbitrate(77_000);
      assert.deepEqual(arbitrated, [42_000, -1, 77_000], 'reset() must restore initial default arbitrator');

      // Default facade resetOrchestratorContext() clears configured cameras and restores wired arbitrate in one call.
      configureOrchestratorContext([isoCam], isoMap, () => true);
      assert.deepEqual(getCams(), [isoCam]);
      resetOrchestratorContext();
      assert.deepEqual(getCams(), []);

      const repoRoot = path.resolve(__dirname, '../../../..');
      for (const rel of [
        'src/services/stream-orchestrator.js',
        'src/services/orchestrator/context.js',
        'src/services/orchestrator/wake.js',
        'src/services/orchestrator/arbitration.js',
        'src/services/orchestrator/backfill-queue.js',
        'src/services/orchestrator/event-router.js',
        'src/services/orchestrator/housekeeping.js',
      ]) {
        const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.equal(/^let\s+/m.test(code), false, rel + ' must not declare module-level let state');
      }
      const arbCode = fs.readFileSync(path.join(repoRoot, 'src/services/orchestrator/arbitration.js'), 'utf8');
      assert.equal(
        arbCode.includes('registerArbitrator('),
        false,
        'arbitration.js must not perform import-time registerArbitrator() side effects'
      );
    }
  );
});
