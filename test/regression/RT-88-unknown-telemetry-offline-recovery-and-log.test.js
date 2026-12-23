// Regression: Empty or partial telemetry payloads with null deviceState and battery must not clear
// wakeTimedOutOffline, and offline->online recovery without battery telemetry must not log n/a% -> null%.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test RT-88: require known online/battery evidence before clearing wakeTimedOutOffline,
 * and log an accurate online-restored message when battery telemetry is unavailable.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Telemetry} = require('../../src/domain/telemetry');

describe('RT-88: unknown telemetry offline recovery and null-battery log', () => {
  it('RT-88: does not clear wakeTimedOutOffline on empty telemetry and logs cleanly when state=1 arrives', () => {
    const tel = new Telemetry({serial: 'SN0000000161'});
    tel.markWakeTimedOut();
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(tel.getOfflineReason(), 'unreachable (wake timed out)');

    // An empty or metadata-only refresh with null deviceState and null battery is not proof of online recovery.
    const emptyChange = tel.applyProperties({});
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(emptyChange.offlineChanged, false);
    const emptyOut = tel.resolveLogOutput(emptyChange);
    assert.equal(emptyOut.logLevel, 'warn');
    assert.equal(emptyOut.logMsg.includes('OFFLINE: unreachable (wake timed out)'), true);

    const rssiOnlyChange = tel.applyProperties({wifiRssi: -68});
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(rssiOnlyChange.offlineChanged, false);

    // Explicit state=1 clears wakeTimedOutOffline and logs an accurate message without "n/a% -> null%".
    const onlineChange = tel.applyProperties({state: 1});
    assert.equal(tel.isDeviceOffline(), false);
    assert.equal(onlineChange.offlineChanged, true);
    const out = tel.resolveLogOutput(onlineChange);
    assert.equal(out.logLevel, 'info');
    assert.equal(out.logMsg.includes('null%'), false);
    assert.equal(out.logMsg.includes('n/a%'), false);
    assert.match(out.logMsg, /online/i);

    // Once battery telemetry exists, normal battery state transition logs remain unchanged.
    const batTel = new Telemetry({serial: 'SN0000000162'});
    batTel.applyProperties({battery: 80, state: 1});
    batTel.markWakeTimedOut();
    const recoveredWithBat = batTel.applyProperties({battery: 85, state: 1});
    const batOut = batTel.resolveLogOutput(recoveredWithBat);
    assert.equal(batOut.logLevel, 'info');
    assert.match(batOut.logMsg, /^battery state updated /);
    assert.equal(batOut.logMsg.includes('80% -> 85%'), true);
  });
});
