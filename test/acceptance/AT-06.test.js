// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-06`: Per-Station `P2P` Arbitration vs. Parallel `RTSP` Independence
 * (docs/acceptance/AT-06.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-06.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');

describe('Locked Acceptance Criterion AT-06 (docs/acceptance/AT-06.md)', () => {
  it('AT-06: RTSP sessions run in parallel without blocking P2P backfill downloads on the same HomeBase', async (t) => {
    const rtspCam1 = new Camera({
      serial: 'T8161T0000000006',
      name: 'storage',
      mode: 'rtsp',
      station_serial: 'T8030P0000000001',
    });
    const rtspCam2 = new Camera({
      serial: 'T8161T0000000007',
      name: 'garage',
      mode: 'backfill',
      station_serial: 'T8030P0000000001',
    });
    const doorbellBf = new Camera({
      serial: 'T8214T0000000008',
      name: 'doorbell',
      mode: 'backfill',
      station_serial: 'T8030P0000000001',
    });
    const driver = await createScenarioDriver(t, [rtspCam1, rtspCam2, doorbellBf], {now: 100000});

    await driver.givenDeviceProperties(
      rtspCam1,
      {
        stationSerialNumber: {value: 'T8030P0000000001'},
        rtspStream: {value: true},
        rtspStreamUrl: {value: 'rtsp://127.0.0.1:8554/storage'},
        battery: {value: 90},
        state: {value: 1},
      },
      false
    );
    await driver.givenDeviceProperties(
      rtspCam2,
      {
        stationSerialNumber: {value: 'T8030P0000000001'},
        rtspStream: {value: true},
        rtspStreamUrl: {value: 'rtsp://127.0.0.1:8554/garage'},
        battery: {value: 90},
        state: {value: 1},
      },
      false
    );
    await driver.givenDeviceProperties(
      doorbellBf,
      {
        stationSerialNumber: {value: 'T8030P0000000001'},
        rtspStream: {value: false},
        battery: {value: 90},
        state: {value: 1},
      },
      false
    );
    driver.clearCaptures();

    driver.emitDeviceEvent(rtspCam1, 'motion detected', {state: true});
    driver.setViewers({
      [rtspCam2.getName()]: [{id: 'viewer-garage-1', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}],
    });
    await driver.pollViewers();
    driver.emitDeviceEvent(rtspCam1, 'rtsp livestream started');
    driver.emitDeviceEvent(rtspCam2, 'rtsp livestream started');
    driver.pushDecodedFrame(rtspCam1, 0x41);
    driver.pushDecodedFrame(rtspCam2, 0x42);

    assert.equal(rtspCam1.getActiveMode(), 'rtsp');
    assert.equal(rtspCam2.getActiveMode(), 'rtsp');
    assert.equal(rtspCam1.isOccupyingStationP2pChannel(), false);
    assert.equal(rtspCam2.isOccupyingStationP2pChannel(), false);
    const stationSummary = driver.getStationStatus('T8030P0000000001');
    assert.equal(stationSummary.p2p_busy, false);
    assert.equal(stationSummary.active_p2p_camera, null);

    assert.equal(
      doorbellBf.isStationIdleForBackfill([rtspCam1, rtspCam2, doorbellBf], driver.now() + 10000, 5000),
      true,
      'Active RTSP sessions must never block P2P backfill downloads on the same HomeBase'
    );

    const ringAt = driver.now();
    driver.emitDeviceEvent(doorbellBf, 'rings', {state: true});
    driver.emitDeviceEvent(doorbellBf, 'rings', {state: false});
    await driver.advance(5000, {stepMs: 1000, housekeeping: true});
    driver.emitStationEvent('T8030P0000000001', 'database query by date', {
      data: [
        {
          device_sn: doorbellBf.getSerial(),
          storage_path: '/media/mmcblk0p1/video/at06_ring.zxvideo',
          cipher_id: 0,
          start_time: new Date(ringAt + 500).toISOString(),
        },
      ],
    });
    await driver.advance(2000, {stepMs: 1000, housekeeping: true});
    assert.equal(driver.sentCommands.includes('device.start_download'), true);
    assert.equal(driver.getStationStatus('T8030P0000000001').active_p2p_camera, 'doorbell');
    assert.equal(rtspCam1.isSessionActive(), true);
    assert.equal(rtspCam2.isSessionActive(), true);
  });
});
