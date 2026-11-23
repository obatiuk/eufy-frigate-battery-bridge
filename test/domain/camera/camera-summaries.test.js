/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for src/domain/camera/camera-summaries.js pure projections and runtime status resolution.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  API_WAKE_STATUSES,
  CAMERA_RUNTIME_STATUSES,
  shouldProbeStartupSnapshot,
  resolveRuntimeStatus,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
} = require('../../../src/domain/camera/camera-summaries');

describe('camera-summaries pure projections', () => {
  it('evaluates startup snapshot probe eligibility from sleep_screen and cached frame presence', () => {
    // Verify: startup probe runs only when sleep_screen is snapshot and either forced ('always') or missing cache.
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, null), true);
    assert.equal(shouldProbeStartupSnapshot('snapshot', true, Buffer.alloc(4)), false);
    assert.equal(shouldProbeStartupSnapshot('snapshot', 'always', Buffer.alloc(4)), true);
    assert.equal(shouldProbeStartupSnapshot('slate', 'always', null), false);
  });

  it('resolves priority-ordered runtime status labels across live, backfill, waking, waiting, and sleep states', () => {
    // Verify: resolveRuntimeStatus maps camera state combinations to canonical CAMERA_RUNTIME_STATUSES tokens.
    const base = {
      streaming: false,
      backfillOrCont: false,
      active: false,
      backfillPlayback: false,
      directRtsp: false,
      waiting: false,
      disrupted: false,
      lowBattery: false,
    };
    assert.equal(resolveRuntimeStatus(base), CAMERA_RUNTIME_STATUSES.ASLEEP);
    assert.equal(resolveRuntimeStatus({...base, lowBattery: true}), CAMERA_RUNTIME_STATUSES.LOW_BATTERY);
    assert.equal(resolveRuntimeStatus({...base, lowBattery: true, directRtsp: true}), CAMERA_RUNTIME_STATUSES.ASLEEP);
    assert.equal(
      resolveRuntimeStatus({...base, disrupted: true, lowBattery: true}),
      CAMERA_RUNTIME_STATUSES.DISCONNECTED
    );
    assert.equal(resolveRuntimeStatus({...base, waiting: true, disrupted: true}), CAMERA_RUNTIME_STATUSES.WAITING);
    assert.equal(resolveRuntimeStatus({...base, active: true, waiting: true}), CAMERA_RUNTIME_STATUSES.WAKING);
    assert.equal(resolveRuntimeStatus({...base, streaming: true, active: true}), CAMERA_RUNTIME_STATUSES.LIVE);
    assert.equal(
      resolveRuntimeStatus({...base, streaming: true, backfillOrCont: true}),
      CAMERA_RUNTIME_STATUSES.BACKFILL
    );
  });

  it('builds /api/wake success and error envelopes with rounded hold seconds', () => {
    // Verify: buildApiWakeResponse and buildApiWakeErrorResponse preserve camera metadata and status codes.
    const meta = {name: 'front', title: 'Front Door', mode: resolveApiWakeMode('', true)};
    assert.equal(meta.mode, 'rtsp');
    assert.deepEqual(buildApiWakeResponse(meta, API_WAKE_STATUSES.WAKING, {durationMs: 20400, delayMs: 250}), {
      camera: 'front',
      title: 'Front Door',
      status: 'waking',
      mode: 'rtsp',
      hold_secs: 20,
      delay_ms: 250,
    });
    const err = buildApiWakeErrorResponse(meta, API_WAKE_STATUSES.UNSUPPORTED);
    assert.equal(err.status, 'unsupported');
    assert.equal(err.hold_secs, 0);
    assert.match(err.error, /Direct rtsp_url/);
  });
});
