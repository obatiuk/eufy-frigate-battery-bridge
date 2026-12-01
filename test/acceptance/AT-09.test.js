// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-09`: Post-Viewer Linger Clean Termination & Trigger-Bypassed Viewer Cooldown
 * (docs/acceptance/AT-09.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-09.md.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const at09ConfigPath = path.join(TEST_TMP_DIR, 'at09-config.yaml');
fs.writeFileSync(at09ConfigPath, 'view_cooldown_secs: 180\ncameras:\n  - serial: T8161T0000000000\n    mode: rtsp\n');
process.env.BRIDGE_CONFIG = at09ConfigPath;

const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {classifyViewerAction} = require('../../src/services/frigate-client');

describe('Locked Acceptance Criterion AT-09 (docs/acceptance/AT-09.md)', () => {
  it('AT-09: Post-viewer linger terminates cleanly on stream drop without re-waking in a loop', async (t) => {
    t.after(() => {
      fs.rmSync(at09ConfigPath, {force: true});
    });

    const rtspCam = new Camera({
      serial: 'T8161T0000000011',
      name: 'storage',
      mode: 'rtsp',
      station_serial: 'T8030P0000000001',
    });
    const p2pCam = new Camera({
      serial: 'T8214T0000000012',
      name: 'doorbell',
      mode: 'backfill',
      station_serial: 'T8030P0000000002',
    });
    const driver = await createScenarioDriver(t, [rtspCam, p2pCam], {now: 500_000});

    await driver.givenDeviceProperties(
      rtspCam,
      {
        stationSerialNumber: {value: 'T8030P0000000001'},
        rtspStream: {value: true},
        rtspStreamUrl: {value: 'rtsp://192.168.1.50/live0'},
        battery: {value: 90},
        state: {value: 1},
      },
      false
    );
    await driver.givenDeviceProperties(
      p2pCam,
      {
        stationSerialNumber: {value: 'T8030P0000000002'},
        rtspStream: {value: false},
        battery: {value: 80},
        state: {value: 1},
      },
      false
    );
    driver.clearCaptures();

    // 1. RTSP Live View re-wakes on drop while viewer is connected, and sleeps cleanly after viewer disconnects
    driver.setViewers({
      [rtspCam.getName()]: [{id: 'v1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
    });
    await driver.pollViewers();
    driver.emitDeviceEvent(rtspCam, 'rtsp livestream started');
    driver.pushDecodedFrame(rtspCam, 0x41);
    await driver.advance(5000);
    assert.equal(rtspCam.shouldRewakeRtspOnDrop(driver.now()), true);
    driver.clearCaptures();
    driver.emitDeviceEvent(rtspCam, 'rtsp livestream stopped');
    await driver.flush();
    assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), true);
    driver.emitDeviceEvent(rtspCam, 'rtsp livestream started');
    driver.pushDecodedFrame(rtspCam, 0x41);

    driver.setViewers({});
    await driver.pollViewers();
    assert.equal(rtspCam.hasWakingViewer(), false);
    await driver.advance(5000);
    assert.equal(
      rtspCam.shouldRewakeRtspOnDrop(driver.now()),
      false,
      'RTSP camera must not re-wake on drop after viewer disconnected'
    );
    driver.clearCaptures();
    driver.emitDeviceEvent(rtspCam, 'rtsp livestream stopped');
    await driver.flush();
    assert.equal(rtspCam.isSessionActive(), false, 'RTSP camera must sleep on drop after viewer disconnected');
    assert.equal(
      driver.sentCommands.includes('device.start_rtsp_livestream'),
      false,
      'RTSP camera must not re-wake on drop after viewer disconnected'
    );

    // 2. P2P Live View expires cleanly on external stop or watchdog video stall during post-viewer linger
    driver.setViewers({
      [p2pCam.getName()]: [{id: 'v2', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
    });
    await driver.pollViewers();
    driver.emitDeviceEvent(p2pCam, 'livestream started');
    await driver.advance(2000);
    driver.pushDecodedFrame(p2pCam, 0x42);
    driver.setViewers({});
    await driver.pollViewers();
    assert.equal(p2pCam.hasWakingViewer(), false);

    await driver.advance(8000);
    assert.equal(
      p2pCam.evaluateExternalLivestreamStop(driver.now()).action,
      'expired',
      'P2P camera must expire cleanly on stop after viewer disconnected'
    );
    driver.clearCaptures();
    driver.emitDeviceEvent(p2pCam, 'livestream stopped');
    await driver.flush();
    assert.equal(p2pCam.isSessionActive(), false, 'P2P camera must sleep on stop after viewer disconnected');
    assert.equal(
      driver.sentCommands.includes('device.start_livestream'),
      false,
      'P2P camera must not restart livestream after viewer disconnected'
    );

    await driver.advance(181_000, {stepMs: 30_000, housekeeping: true});
    driver.setViewers({
      [p2pCam.getName()]: [{id: 'v3', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
    });
    await driver.pollViewers();
    driver.emitDeviceEvent(p2pCam, 'livestream started');
    await driver.advance(2000);
    const lastFrameAt = driver.now();
    driver.pushDecodedFrame(p2pCam, 0x43);
    driver.setViewers({});
    await driver.pollViewers();
    assert.equal(
      p2pCam.evaluateP2pHealth(driver.now() + 10000, {quietSince: lastFrameAt}).action,
      'expired',
      'P2P watchdog must expire cleanly on video stop after viewer disconnected'
    );
    driver.clearCaptures();
    for (let step = 0; step < 12 && p2pCam.isSessionActive(); step++) {
      await driver.advance(1000, {housekeeping: true});
    }
    assert.equal(p2pCam.isSessionActive(), false, 'P2P watchdog must stop session after viewer disconnected');
    assert.equal(
      driver.sentCommands.includes('device.start_livestream'),
      false,
      'P2P watchdog must not restart livestream after viewer disconnected'
    );

    // 3. Verify post-viewer cooldown blocks pure viewer re-wakes, and never blocks wakes when Eufy hardware
    //    triggers are active
    await driver.advance(1000);
    const tCooldown = driver.now();
    assert.equal(p2pCam.isInViewerCooldown(tCooldown), true);
    assert.equal(
      classifyViewerAction({
        camActive: false,
        alreadyViewing: false,
        isDashboardGrid: false,
        blockedByOffline: false,
        blockedByBackfill: false,
        blockedByP2pMotion: false,
        activeMotionCamName: '',
        blockedByEco: false,
        batteryPct: 80,
        inCooldown: p2pCam.isInViewerCooldown(tCooldown),
      }).asked,
      false,
      'AT-09: Post-viewer cooldown must guard pure viewer re-wakes when no hardware trigger is active'
    );

    await driver.advance(500);
    const tStale = driver.now();
    driver.emitDeviceEvent(p2pCam, 'person detected', {state: true});
    assert.equal(
      p2pCam.isInViewerCooldown(tStale),
      false,
      'AT-09: Post-viewer cooldown must be bypassed while an Eufy hardware trigger is active'
    );
    assert.equal(
      classifyViewerAction({
        camActive: false,
        alreadyViewing: false,
        isDashboardGrid: false,
        blockedByOffline: false,
        blockedByBackfill: false,
        blockedByP2pMotion: false,
        activeMotionCamName: '',
        blockedByEco: false,
        batteryPct: 80,
        inCooldown: p2pCam.isInViewerCooldown(tStale),
      }).asked,
      true,
      'AT-09: Viewer wake must proceed immediately during cooldown when an Eufy hardware trigger is active'
    );

    await driver.playBackfillClip(p2pCam, {
      stationSerial: 'T8030P0000000002',
      triggerAt: tStale,
      slug: 'at09_stale_1',
    });
    assert.equal(p2pCam.hasPendingBackfill(), false);
    assert.equal(
      p2pCam.isInViewerCooldown(tStale + 130000),
      false,
      'AT-09: Unexpired hardware trigger (<= 130s) bypasses post-viewer cooldown'
    );
    assert.equal(
      p2pCam.isInViewerCooldown(tStale + 130001),
      true,
      'AT-09: Stale hardware trigger (> 130s) expires so post-viewer cooldown guards pure viewer wakes again'
    );

    const tDisc = tStale + 140000;
    await driver.advance(tDisc - driver.now());
    driver.emitDeviceEvent(p2pCam, 'person detected', {state: true});
    assert.equal(p2pCam.isInViewerCooldown(tDisc), false);
    driver.disconnectWs();
    await driver.flush();
    assert.equal(
      p2pCam.isInViewerCooldown(tDisc),
      true,
      'AT-09: Station/WebSocket disconnect clears hardware triggers and restores post-viewer cooldown'
    );
  });
});
