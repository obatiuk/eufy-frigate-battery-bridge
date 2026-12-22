// Verify: LinkOutageTracker tracks direct-RTSP and HomeBase link outages across offline_grace_secs.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the LinkOutageTracker domain leaf (src/domain/link-outage.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');

const {LinkOutageTracker} = require('../../../src/domain/link-outage');

describe('LinkOutageTracker', () => {
  it('tracks direct-RTSP unreachability, ignores syncEufyHealth, and latches offline after grace window', () => {
    // Verify: direct-RTSP tracker latches unstable timestamps once, ignores Eufy health updates, trips offline at
    // offlineGraceMs, and resets cleanly on markStable().
    const tracker = new LinkOutageTracker(45_000, false);
    assert.equal(tracker.isOffline(), false);
    assert.equal(tracker.isTracking(), false);
    assert.equal(tracker.evaluateOffline(50_000, true, true), false);

    tracker.markUnstable(10_000);
    tracker.markUnstable(20_000);
    assert.equal(tracker.isTracking(), true);
    assert.equal(tracker.isOffline(), false);

    tracker.syncEufyHealth({stationConnected: true, wsConnected: false}, false, 25_000);
    assert.equal(tracker.isTracking(), true);
    assert.equal(tracker.evaluateOffline(54_999, false, false), false);
    assert.equal(tracker.evaluateOffline(55_000, false, false), true);
    assert.equal(tracker.isOffline(), true);
    assert.equal(tracker.evaluateOffline(60_000, false, false), false, 'does not re-emit once latched');
    assert.equal(tracker.formatOfflineReason(), 'direct RTSP unreachable for >=45s');

    assert.equal(tracker.markStable(), true);
    assert.equal(tracker.isOffline(), false);
    assert.equal(tracker.isTracking(), false);
    assert.equal(tracker.markStable(), false);
  });

  it('tracks HomeBase disconnects while keeping encoders alive during eufy-security-ws outages', () => {
    // Verify: Eufy WS tracker clears unlatched downSince when WS disconnects, skips offline evaluation while WS is
    // down or station is connected, latches offline once grace elapses, and formats minutes and seconds.
    const tracker = new LinkOutageTracker(120_000, true);
    tracker.syncEufyHealth({stationConnected: false}, true, 10_000);
    assert.equal(tracker.isTracking(), true);
    assert.equal(tracker.evaluateOffline(129_999, true, false), false);

    // WS drop before offline latch resets downSince
    tracker.syncEufyHealth({wsConnected: false}, false, 50_000);
    assert.equal(tracker.isTracking(), false);
    tracker.syncEufyHealth({stationConnected: false}, false, 60_000);
    assert.equal(tracker.isTracking(), false, 'station disconnect while wsConnected=false does not start tracking');

    // Reconnected WS with station down starts fresh timer; station up cancels it
    tracker.syncEufyHealth({stationConnected: false}, true, 100_000);
    assert.equal(tracker.evaluateOffline(220_000, false, false), false);
    assert.equal(tracker.evaluateOffline(220_000, true, true), false);
    assert.equal(tracker.evaluateOffline(220_000, true, false), true);
    assert.equal(tracker.isOffline(), true);
    assert.equal(tracker.formatOfflineReason(), 'HomeBase station disconnected for >=2m');

    // WS drop after offline is already latched preserves offline state until station reconnects
    tracker.syncEufyHealth({wsConnected: false}, false, 230_000);
    assert.equal(tracker.isOffline(), true);
    tracker.syncEufyHealth({stationConnected: true}, true, 240_000);
    assert.equal(tracker.isOffline(), false);
    assert.equal(tracker.isTracking(), false);

    // Non-minute seconds formatting and disabled (0 ms) grace window
    const secsTracker = new LinkOutageTracker(45_000, true);
    assert.equal(secsTracker.formatOfflineReason(), 'HomeBase station disconnected for >=45s');
    const tinyTracker = new LinkOutageTracker(300, false);
    assert.equal(tinyTracker.formatOfflineReason(), 'direct RTSP unreachable for >=1s');
    const disabledTracker = new LinkOutageTracker(0, false);
    disabledTracker.markUnstable(1000);
    assert.equal(disabledTracker.evaluateOffline(999_999, true, true), false);
    assert.equal(disabledTracker.isOffline(), false);
  });
});
