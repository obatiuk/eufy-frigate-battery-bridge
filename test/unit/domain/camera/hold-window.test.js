// Verify: HoldWindow owns motion and viewer hold timing, mid-stream additive half-duration extensions, companion
// burst coalescing, and end_early clear shortening identically to StreamSession.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the HoldWindow domain sub-model (src/domain/camera/hold-window.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {HoldWindow} = require('../../../../src/domain/camera/hold-window');

/**
 * Builds a standalone HoldSessionHost test stub and paired HoldWindow instance without Camera or StreamSession.
 *
 * @param {{
 *   maxMs?: number,
 *   letEufyDecideEnd?: boolean,
 *   active?: boolean,
 *   activeLive?: boolean,
 *   gotVideo?: boolean,
 *   startedAt?: number,
 *   firstVideoAt?: number,
 *   firstFrameAt?: number,
 * }} [overrides] - Optional host timer and session state overrides.
 * @returns {{
 *   hold: HoldWindow,
 *   state: {
 *     maxMs: number,
 *     letEufyDecideEnd: boolean,
 *     active: boolean,
 *     activeLive: boolean,
 *     gotVideo: boolean,
 *     startedAt: number,
 *     firstVideoAt: number,
 *     firstFrameAt: number,
 *     reason: string,
 *     initiator: string,
 *     runtimeExtended: boolean,
 *     apiWakeHoldUntil: number,
 *     apiWakeTriggeredAt: number,
 *   },
 * }}
 */
function makeHoldFixture(overrides = {}) {
  const state = {
    maxMs: overrides.maxMs ?? 120_000,
    letEufyDecideEnd: overrides.letEufyDecideEnd ?? true,
    active: overrides.active ?? false,
    activeLive: overrides.activeLive ?? Boolean(overrides.active),
    gotVideo: overrides.gotVideo ?? false,
    startedAt: overrides.startedAt ?? 0,
    firstVideoAt: overrides.firstVideoAt ?? 0,
    firstFrameAt: overrides.firstFrameAt ?? 0,
    reason: '',
    initiator: '',
    runtimeExtended: false,
    apiWakeHoldUntil: 0,
    apiWakeTriggeredAt: 0,
  };
  const timers = {
    get maxMs() {
      return state.maxMs;
    },
  };
  const hold = new HoldWindow({
    timers,
    shouldLetEufyDecideEnd: () => state.letEufyDecideEnd,
    isActive: () => state.active,
    isActiveLive: () => state.activeLive,
    hasGotVideo: () => state.gotVideo,
    getStartedAt: () => state.startedAt,
    getFirstVideoAt: () => state.firstVideoAt,
    getVideoStartRef: () => state.firstFrameAt || state.firstVideoAt,
    setReason: (reason) => {
      state.reason = reason;
    },
    setWakeMeta: (reason, initiator) => {
      state.reason = reason;
      state.initiator = initiator;
    },
    markRuntimeExtended: () => {
      state.runtimeExtended = true;
    },
    recordApiWakeMotionHold: (targetUntil, now) => {
      state.apiWakeHoldUntil = Math.max(state.apiWakeHoldUntil, targetUntil);
      state.apiWakeTriggeredAt = now;
    },
  });
  return {hold, state};
}

describe('HoldWindow getters, mutators, and hold extension math', () => {
  it('tracks motion and viewer timestamps, monotonic extensions, and viewer hold clearing', () => {
    // Verify: HoldWindow initializes all 5 fields to 0, updates getters/setters/record* mutators, monotonically
    // extends motionUntil and viewUntil, computes wantUntil(), and clears viewer hold fields.
    const {hold} = makeHoldFixture();
    assert.equal(hold.getMotionUntil(), 0);
    assert.equal(hold.getViewUntil(), 0);
    assert.equal(hold.getViewSince(), 0);
    assert.equal(hold.getLastMotionAt(), 0);
    assert.equal(hold.getMotionClearedAt(), 0);
    assert.equal(hold.wantUntil(), 0);

    hold.recordMotionTrigger(10_000);
    hold.setMotionUntil(25_000);
    hold.extendMotionUntil(20_000);
    assert.equal(hold.getLastMotionAt(), 10_000);
    assert.equal(hold.getMotionUntil(), 25_000);

    hold.extendMotionUntil(40_000);
    assert.equal(hold.getMotionUntil(), 40_000);

    hold.setViewSince(12_000);
    hold.setViewUntil(30_000);
    hold.extendViewUntil(28_000);
    assert.equal(hold.getViewSince(), 12_000);
    assert.equal(hold.getViewUntil(), 30_000);
    assert.equal(hold.wantUntil(), 40_000);

    hold.extendViewUntil(55_000);
    assert.equal(hold.getViewUntil(), 55_000);
    assert.equal(hold.wantUntil(), 55_000);

    hold.recordMotionCleared(18_000);
    assert.equal(hold.getMotionClearedAt(), 18_000);
    hold.recordMotionCleared(0);
    assert.equal(hold.getMotionClearedAt(), 0);

    hold.clearViewerHold();
    assert.equal(hold.getViewSince(), 0);
    assert.equal(hold.getViewUntil(), 0);
    assert.equal(hold.wantUntil(), 40_000);
  });

  it('computes trigger holds, extends active holds, and shortens motion holds on motion clear', () => {
    // Verify: computeTriggerHoldUntil, extendActiveHold, and shortenHoldOnMotionClear match AT-11 and AT-12 math
    // with literal timestamps.
    const {hold, state} = makeHoldFixture({maxMs: 120_000, letEufyDecideEnd: true});
    assert.equal(hold.computeTriggerHoldUntil(1000, 30_000, {isMidStream: false}), 31_000);

    state.active = true;
    state.activeLive = true;
    state.startedAt = 1000;
    state.gotVideo = true;
    state.firstVideoAt = 2000;
    hold.setMotionUntil(31_000);
    hold.recordMotionTrigger(1000);

    assert.equal(
      hold.computeTriggerHoldUntil(20_000, 30_000, {minExtendMs: 5000, isMidStream: true, isCompanionBurst: false}),
      50_000
    );
    assert.equal(
      hold.computeTriggerHoldUntil(20_000, 30_000, {minExtendMs: 5000, isMidStream: true, isCompanionBurst: true}),
      50_000,
      'companion burst still guarantees at least a full hold window from now'
    );

    const ext = hold.extendActiveHold(25_000, {
      baseHoldMs: 30_000,
      minExtendMs: 5000,
      capAtFullHold: true,
      hasActiveTriggers: true,
    });
    assert.deepEqual(ext, {extended: true, extendMs: 15_000, holdSecs: 21});
    assert.equal(hold.getMotionUntil(), 46_000);
    assert.equal(state.runtimeExtended, true);

    // Extending a viewer-only session extends viewUntil and respects markRuntimeExtended: false and no-op caps.
    const {hold: viewHold, state: viewState} = makeHoldFixture({
      maxMs: 120_000,
      active: true,
      activeLive: true,
      startedAt: 1000,
    });
    viewHold.setViewUntil(20_000);
    const viewExt = viewHold.extendActiveHold(15_000, {
      baseHoldMs: 30_000,
      minExtendMs: 5000,
      capAtFullHold: false,
      hasActiveTriggers: false,
      markRuntimeExtended: false,
    });
    assert.deepEqual(viewExt, {extended: true, extendMs: 15_000, holdSecs: 20});
    assert.equal(viewHold.getViewUntil(), 35_000);
    assert.equal(viewHold.getMotionUntil(), 0);
    assert.equal(viewState.runtimeExtended, false);

    viewHold.setViewUntil(110_000);
    const noopExt = viewHold.extendActiveHold(20_000, {
      baseHoldMs: 30_000,
      capAtFullHold: true,
    });
    assert.deepEqual(noopExt, {extended: false, extendMs: 0, holdSecs: 90});

    // shortenHoldOnMotionClear records motionClearedAt and shortens motionUntil only when eligible.
    const shortened = hold.shortenHoldOnMotionClear(15_000, 5000, 10_000);
    assert.equal(shortened, 5);
    assert.equal(hold.getMotionClearedAt(), 15_000);
    assert.equal(hold.getMotionUntil(), 20_000);

    assert.equal(
      hold.shortenHoldOnMotionClear(16_000, 5000, 10_000),
      null,
      'does not shorten when motionUntil <= minEnd'
    );
    assert.equal(hold.getMotionClearedAt(), 16_000);

    state.letEufyDecideEnd = false;
    hold.setMotionUntil(80_000);
    assert.equal(hold.shortenHoldOnMotionClear(20_000, 5000, 10_000), null, 'end_early=false keeps full motion hold');
    assert.equal(hold.getMotionUntil(), 80_000);
  });

  it('stacks half-duration extensions on mid-stream events and api-wake while coalescing companion bursts', () => {
    // Verify: new mid-stream events and /api/wake triggers arriving in the first half of an active hold extend
    // wantUntil additively by half of the requested duration (up to maxMs), while companion bursts coalesce.
    const t0 = 100_000;
    const {hold, state} = makeHoldFixture({
      maxMs: 120_000,
      letEufyDecideEnd: true,
      active: true,
      activeLive: true,
      gotVideo: true,
      startedAt: t0,
      firstVideoAt: t0 + 1000,
    });
    hold.setMotionUntil(t0 + 60_000);
    hold.recordMotionTrigger(t0);

    // 1. New mid-stream motion event at t0+15s (first half of 60s hold, past 5s companion burst & 5s grace):
    //    wantUntil (t0+60s) + 60s/2 (30s) = t0+90s, which exceeds now + 60s (t0+75s).
    const motionOut = hold.applyMotionHold(t0 + 15_000, {
      reason: 'Garage Door (on)',
      ms: 60_000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 300,
    });
    assert.equal(hold.getMotionUntil(), t0 + 90_000);
    assert.equal(state.apiWakeHoldUntil, t0 + 90_000);
    assert.equal(state.apiWakeTriggeredAt, t0 + 15_000);
    assert.equal(state.runtimeExtended, true);
    assert.equal(motionOut.shouldLog, true);
    assert.equal(motionOut.isDebug, false);
    assert.match(motionOut.message, /holdExtendedTo=75s/);

    // 2. Companion burst 2s later (<5s companionBurstMs) must NOT stack another +30s past existing t0+90s.
    const companionOut = hold.applyMotionHold(t0 + 17_000, {
      reason: 'person detected',
      ms: 60_000,
      initiator: 'eufy-event',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: true,
      effectivePriorityFn: () => 300,
    });
    assert.equal(hold.getMotionUntil(), t0 + 90_000);
    assert.equal(companionOut.isDebug, true);
    assert.match(companionOut.message, /low-battery eco hold 60s/);

    // 3. Another distinct mid-stream event 10s later stacks +30s (t0+90s + 30s = t0+120s, clamped to maxMs).
    hold.applyMotionHold(t0 + 27_000, {
      reason: 'Motion Sensor (on)',
      ms: 60_000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 300,
    });
    assert.equal(hold.getMotionUntil(), t0 + 120_000);

    // 4. Mid-stream view-only /api/wake (create_event: false) also extends additively by half-duration up to maxMs.
    const {hold: viewHold, state: viewState} = makeHoldFixture({
      maxMs: 120_000,
      letEufyDecideEnd: true,
      active: true,
      activeLive: true,
      startedAt: t0,
    });
    viewHold.setViewUntil(t0 + 60_000);
    const viewOut = viewHold.applyViewHold(t0 + 15_000, {
      reason: 'api-view-wake',
      ms: 60_000,
      initiator: 'api-wake',
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      debounceMs: 5000,
      lastApiLogAt: 0,
    });
    assert.equal(viewHold.getViewUntil(), t0 + 90_000);
    assert.equal(viewState.runtimeExtended, true);
    assert.equal(viewState.apiWakeHoldUntil, 0);
    assert.equal(viewOut.shouldLog, true);
    assert.equal(viewOut.nextApiLogAt, t0 + 15_000);
    assert.match(viewOut.message, /holdExtendedTo=75s/);
  });

  it('Verify D9: treats active cfg.eufy_adapter as the external view-wake initiator', () => {
    const {withModuleStubs} = require('../../../helpers/fresh-modules');
    const configPath = require.resolve('../../../../src/infra/config');
    const realConfig = require('../../../../src/infra/config');
    const holdPath = require.resolve('../../../../src/domain/camera/hold-window');
    const policiesPath = require.resolve('../../../../src/domain/camera/camera-policies');
    const t0 = 100_000;

    for (const adapter of ['eufy-sdk', 'eufy-ws']) {
      withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: adapter}),
          },
        },
        () => {
          const {HoldWindow: FreshHoldWindow} = require('../../../../src/domain/camera/hold-window');
          const other = adapter === 'eufy-sdk' ? 'eufy-ws' : 'eufy-sdk';
          const buildActiveHold = () => {
            const state = {
              maxMs: 120_000,
              letEufyDecideEnd: true,
              active: true,
              activeLive: true,
              gotVideo: true,
              startedAt: t0,
              firstVideoAt: t0 + 1000,
              firstFrameAt: 0,
              runtimeExtended: false,
            };
            const inst = new FreshHoldWindow({
              timers: {maxMs: state.maxMs},
              shouldLetEufyDecideEnd: () => state.letEufyDecideEnd,
              isActive: () => state.active,
              isActiveLive: () => state.activeLive,
              hasGotVideo: () => state.gotVideo,
              getStartedAt: () => state.startedAt,
              getFirstVideoAt: () => state.firstVideoAt,
              getVideoStartRef: () => state.firstVideoAt,
              setReason: () => {},
              setWakeMeta: () => {},
              markRuntimeExtended: () => {
                state.runtimeExtended = true;
              },
              recordApiWakeMotionHold: () => {},
            });
            inst.setViewUntil(t0 + 60_000);
            return {inst, state};
          };

          const matching = buildActiveHold();
          matching.inst.applyViewHold(t0 + 15_000, {
            reason: 'external-view',
            ms: 60_000,
            initiator: adapter,
            midStreamGraceMs: 5000,
            minExtendMs: 6000,
            debounceMs: 5000,
            lastApiLogAt: 0,
          });
          assert.equal(matching.inst.getViewUntil(), t0 + 90_000);
          assert.equal(matching.state.runtimeExtended, true);

          const staleOther = buildActiveHold();
          staleOther.inst.applyViewHold(t0 + 15_000, {
            reason: 'external-view',
            ms: 60_000,
            initiator: other,
            midStreamGraceMs: 5000,
            minExtendMs: 6000,
            debounceMs: 5000,
            lastApiLogAt: 0,
          });
          assert.equal(staleOther.inst.getViewUntil(), t0 + 75_000);
          assert.equal(staleOther.state.runtimeExtended, false);
        },
        {unload: [holdPath, policiesPath]}
      );
    }
  });
});
