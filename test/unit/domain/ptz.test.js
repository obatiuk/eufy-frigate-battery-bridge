// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for PtzState domain model: auto/explicit capability resolution, preset catalog + virtual presets,
 * motion-blur settle window, coalesced deferred wake command, critical-battery guard, preset mask cache,
 * home auto-park predicate, and frozen status summaries (src/domain/ptz.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {resolvePtzConfig} = require('../../../src/infra/config');
const {
  DEFAULT_PTZ_SETTLE_MS,
  MAX_PRESET_MASK_CACHE_ENTRIES,
  PTZ_VIRTUAL_TOKENS,
  PtzState,
} = require('../../../src/domain/ptz');

describe('PtzState domain model', () => {
  it('resolves isSupported across auto, true, false, and direct rtsp_url cameras', () => {
    const autoState = new PtzState(resolvePtzConfig({ptz: {enabled: 'auto'}}));
    assert.equal(autoState.isSupported(), false);
    assert.equal(autoState.getDiscoveredSupported(), null);

    autoState.applyDiscoveredCapabilities({supported: true, canCalibrate: true, canSavePresets: true});
    assert.equal(autoState.isSupported(), true);
    assert.equal(autoState.canCalibrate(), true);
    assert.equal(autoState.canSavePresets(), true);

    // Incremental partial property delta without supported field must not erase discovered support.
    autoState.applyDiscoveredCapabilities({});
    assert.equal(autoState.isSupported(), true);

    const disabledState = new PtzState(resolvePtzConfig({ptz: {enabled: false}}));
    disabledState.applyDiscoveredCapabilities({supported: true});
    assert.equal(disabledState.isSupported(), false);

    const forcedEufy = new PtzState(resolvePtzConfig({ptz: {enabled: true}}), {isRtspDirect: false});
    assert.equal(forcedEufy.isSupported(), true);

    const forcedDirectRtsp = new PtzState(resolvePtzConfig({ptz: {enabled: true}}), {isRtspDirect: true});
    forcedDirectRtsp.applyDiscoveredCapabilities({supported: true});
    assert.equal(forcedDirectRtsp.isSupported(), false);
    assert.equal(forcedDirectRtsp.canCalibrate(), false);

    // Verify: hybrid direct rtsp_url + explicit serial enables PTZ capability while keeping isRtspDirect() true.
    const hybridPtz = new PtzState(resolvePtzConfig({ptz: {enabled: true}}), {
      isRtspDirect: true,
      hasHybridSerial: true,
    });
    assert.equal(hybridPtz.isRtspDirect(), true);
    assert.equal(hybridPtz.isSupported(), true);
    assert.equal(hybridPtz.canCalibrate(), true);
    assert.equal(hybridPtz.canSavePresets(), true);
  });

  it('builds effective presets with discovered names, saved/removed overrides, and virtual calibrate/rotate360', () => {
    const ptz = new PtzState(resolvePtzConfig({ptz: {enabled: 'auto', presets: 3, expose_calibrate: true}}));
    assert.deepEqual(ptz.getEffectivePresets(), [
      {token: '1', name: 'Preset 1'},
      {token: '2', name: 'Preset 2'},
      {token: '3', name: 'Preset 3'},
    ]);

    ptz.applyDiscoveredCapabilities({
      supported: true,
      canCalibrate: true,
      presets: [
        {token: '1', name: 'Driveway'},
        {token: '2', name: 'Gate'},
      ],
    });
    assert.deepEqual(ptz.getEffectivePresets(), [
      {token: '1', name: 'Driveway'},
      {token: '2', name: 'Gate'},
      {token: PTZ_VIRTUAL_TOKENS.CALIBRATE, name: 'Calibrate'},
      {token: PTZ_VIRTUAL_TOKENS.ROTATE_360, name: '360 Pan'},
    ]);

    const saved = ptz.recordSavedPreset('3', 'Porch');
    assert.deepEqual(saved, {token: '3', name: 'Porch'});
    assert.equal(Object.isFrozen(saved), true);
    assert.deepEqual(
      ptz.getEffectivePresets().map((p) => p.token),
      ['1', '2', '3', 'calibrate', 'rotate360']
    );

    ptz.removeSavedPreset('2');
    assert.deepEqual(
      ptz.getEffectivePresets().map((p) => p.token),
      ['1', '3', 'calibrate', 'rotate360']
    );
    assert.equal(ptz.allocatePresetToken(''), '2');
  });

  it('tracks active motion, settle window, home auto-park state, and frozen status summaries', () => {
    const ptz = new PtzState(resolvePtzConfig({ptz: {enabled: true, home_preset: 1}}));
    assert.equal(DEFAULT_PTZ_SETTLE_MS, 1500);
    assert.equal(ptz.isMotionBlurWindow(1000), false);
    assert.equal(ptz.shouldAutoParkHome(), false);

    ptz.markMoveStarted('left', 1000);
    assert.equal(ptz.isMoving(), true);
    assert.equal(ptz.getMovingDirection(), 'left');
    assert.equal(ptz.isMotionBlurWindow(1200), true);
    assert.equal(ptz.isPostMoveSnapshotDirty(), true);
    assert.equal(ptz.shouldAutoParkHome(), true);

    ptz.markMoveStopped(2000, 1500);
    assert.equal(ptz.isMoving(), false);
    assert.equal(ptz.getMovingDirection(), null);
    assert.equal(ptz.isSettling(3499), true);
    assert.equal(ptz.isMotionBlurWindow(3499), true);
    assert.equal(ptz.isSettling(3500), false);
    assert.equal(ptz.isMotionBlurWindow(3500), false);

    const midSettleSummary = ptz.toStatusSummary(2500);
    assert.equal(Object.isFrozen(midSettleSummary), true);
    assert.deepEqual(midSettleSummary, {
      supported: true,
      enabled_mode: true,
      moving: false,
      direction: null,
      settling: true,
      last_preset: null,
      home_preset: 1,
      deferred: false,
    });

    ptz.markPresetReached('2', 4000, 1500);
    assert.equal(ptz.getLastPresetToken(), '2');
    assert.equal(ptz.shouldAutoParkHome(), true);
    assert.equal(ptz.isMotionBlurWindow(5400), true);

    ptz.markPresetReached('1', 6000, 1500);
    assert.equal(ptz.getLastPresetToken(), '1');
    assert.equal(ptz.shouldAutoParkHome(), false);
    ptz.markPostMoveSnapshotCaptured();
    assert.equal(ptz.isPostMoveSnapshotDirty(), false);
  });

  it('coalesces deferred Wake-on-PTZ commands to the most recent command', () => {
    const ptz = new PtzState(resolvePtzConfig({ptz: {enabled: true}}));
    assert.equal(ptz.hasDeferredCommand(), false);
    assert.equal(ptz.consumeDeferredCommand(), null);

    ptz.setDeferredCommand({kind: 'move', direction: 'left', at: 100});
    ptz.setDeferredCommand({kind: 'preset', token: '2', at: 150});
    assert.equal(ptz.hasDeferredCommand(), true);

    const consumed = ptz.consumeDeferredCommand();
    assert.deepEqual(consumed, {kind: 'preset', token: '2', at: 150});
    assert.equal(ptz.hasDeferredCommand(), false);

    ptz.setDeferredCommand({kind: 'calibrate', at: 200});
    ptz.clearDeferredCommand();
    assert.equal(ptz.hasDeferredCommand(), false);
  });

  it('blocks PTZ on critical battery unless charging or battery reading is unknown', () => {
    const ptz = new PtzState(resolvePtzConfig({ptz: {enabled: true}}));
    const timers = {criticalBatThreshold: 7};

    assert.equal(
      ptz.isBlockedByCriticalBattery({getBatteryPct: () => null, isCharging: () => false}, timers),
      false,
      'unknown battery reading must not block PTZ'
    );
    assert.equal(ptz.isBlockedByCriticalBattery({getBatteryPct: () => 8, isCharging: () => false}, timers), false);
    assert.equal(ptz.isBlockedByCriticalBattery({getBatteryPct: () => 7, isCharging: () => false}, timers), true);
    assert.equal(ptz.isBlockedByCriticalBattery({getBatteryPct: () => 3, charging: false}, timers), true);
    assert.equal(ptz.isBlockedByCriticalBattery({getBatteryPct: () => 3, isCharging: () => true}, timers), false);
    assert.equal(ptz.isBlockedByCriticalBattery({getBatteryPct: () => 3, charging: true}, timers), false);
  });

  it('caches per-preset privacy-mask snapshots up to MAX_PRESET_MASK_CACHE_ENTRIES with LRU eviction', () => {
    const ptz = new PtzState(resolvePtzConfig({ptz: {enabled: true}}));
    assert.equal(MAX_PRESET_MASK_CACHE_ENTRIES, 16);

    for (let i = 1; i <= MAX_PRESET_MASK_CACHE_ENTRIES + 2; i++) {
      ptz.rememberPresetMasks(String(i), {
        wall_tv: [[0.1, 0.2, 0.3, 0.4]],
      });
    }
    assert.equal(ptz.getPresetMasks('1'), null);
    assert.equal(ptz.getPresetMasks('2'), null);
    const hit3 = ptz.getPresetMasks('3');
    assert.deepEqual(hit3, {wall_tv: [[0.1, 0.2, 0.3, 0.4]]});
    assert.equal(Object.isFrozen(hit3), true);

    ptz.forgetPresetMasks('3');
    assert.equal(ptz.getPresetMasks('3'), null);
  });
});
