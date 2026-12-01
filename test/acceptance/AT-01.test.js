// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-01`: `"backfill"` Mode on `RTSP`-Capable Cameras - Motion, `/api/wake` &
 * Hardware Events While `IDLE` (docs/acceptance/AT-01.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-01.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');

describe('Locked Acceptance Criterion AT-01 (docs/acceptance/AT-01.md)', () => {
  it(
    'AT-01: "backfill" mode on RTSP-capable camera (T8161) never wakes live on Eufy motion or idle ' +
      '"rtsp livestream started" (showing Yellow Waiting), and piggybacks on standalone Eufy app ' +
      '"livestream started"',
    async (t) => {
      const garageRtspBf = new Camera(
        {
          serial: 'T8161T0000000001',
          name: 'garage',
          mode: 'backfill',
          station_serial: 'T8030P0000000001',
        },
        {frame: Buffer.alloc(1382400, 0x22), lastSeen: '12:00'},
        renderCameraCards
      );
      const driver = await createScenarioDriver(t, [garageRtspBf], {now: 100000});

      await driver.givenDeviceProperties(
        garageRtspBf,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      // 1. Eufy motion/person trigger events queue BackfillJob, keep camera IDLE, and select Yellow Waiting (card.busy)
      const tMotion1 = driver.now();
      driver.emitDeviceEvent(garageRtspBf, 'motion detected', {state: true});
      driver.emitDeviceEvent(garageRtspBf, 'person detected', {state: true});

      assert.equal(garageRtspBf.getStoredSessionState(), 'idle');
      assert.equal(garageRtspBf.isSessionActive(), false);
      assert.equal(garageRtspBf.hasPendingBackfill(), true);
      assert.equal(driver.getCameraStatus(garageRtspBf).status, 'waiting');
      const waitingSelection = driver.getSelectedFrame(garageRtspBf);
      assert.equal(waitingSelection.isLive, false);
      assert.equal(
        waitingSelection.frame,
        garageRtspBf.getBusyCardBuffer(),
        'AT-01: IDLE camera with pending BackfillJob must select Yellow Waiting (card.busy) frame'
      );
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), false);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);

      // 2. Hardware "rtsp livestream started" while IDLE never adopts a live stream,
      //    never stops RTSP or disables rtspStream, and queues/extends the BackfillJob window
      driver.emitDeviceEvent(garageRtspBf, 'motion detected', {state: false});
      driver.emitDeviceEvent(garageRtspBf, 'person detected', {state: false});
      await driver.playBackfillClip(garageRtspBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tMotion1,
        slug: 'at01_sec1',
      });
      assert.equal(garageRtspBf.hasPendingBackfill(), false);
      await driver.advance(1000);
      driver.clearCaptures();

      const tRtspBf = driver.now();
      driver.emitDeviceEvent(garageRtspBf, 'rtsp livestream started');
      assert.equal(garageRtspBf.getStoredSessionState(), 'idle');
      assert.equal(garageRtspBf.isSessionActive(), false);
      assert.equal(garageRtspBf.isRtspCapable(), true);
      assert.equal(
        garageRtspBf.hasPendingBackfill(),
        true,
        'AT-01: "rtsp livestream started" while IDLE in backfill mode must queue/extend BackfillJob'
      );
      assert.equal(driver.sentCommands.includes('device.stop_rtsp_livestream'), false);
      assert.equal(driver.setPropCalls.includes('rtspStream=false'), false);

      driver.emitDeviceEvent(garageRtspBf, 'rtsp livestream stopped');
      assert.equal(
        driver.getBackfillStatus(garageRtspBf).state,
        'settling',
        'AT-01: "rtsp livestream stopped" must mark the backfill trigger cleared so settling begins'
      );

      // 3. Standalone "livestream started" with no active trigger/backfill (Eufy mobile app) piggybacks on P2P
      //    without sending start_livestream and stops immediately on "livestream stopped"
      await driver.playBackfillClip(garageRtspBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tRtspBf,
        slug: 'at01_sec2',
      });
      assert.equal(garageRtspBf.hasPendingBackfill(), false);
      await driver.advance(1000);
      driver.clearCaptures();
      driver.emitDeviceEvent(garageRtspBf, 'livestream started');
      assert.equal(garageRtspBf.getStoredSessionState(), 'waking_p2p');
      assert.equal(garageRtspBf.getActiveMode(), 'p2p');
      assert.equal(garageRtspBf.isP2pReady(), true);
      assert.notEqual(driver.getSelectedFrame(garageRtspBf).frame, waitingSelection.frame);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), false);
      driver.emitDeviceEvent(garageRtspBf, 'livestream video data', {
        buffer: {data: [0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 0, 1, 0x65, 0x88]},
        metadata: {videoCodec: 'H264'},
      });
      assert.equal(driver.getSessionStatus(garageRtspBf).got_video, true);

      driver.emitDeviceEvent(garageRtspBf, 'livestream stopped');
      assert.equal(
        garageRtspBf.isSessionActive(),
        false,
        'AT-01: Piggybacked Eufy app stream in backfill mode must stop immediately on "livestream stopped"'
      );

      // 4. Stale hardware trigger without state=false expires after 130s or station/WS disconnect
      const tStale = 500000;
      await driver.advance(tStale - driver.now());
      driver.emitDeviceEvent(garageRtspBf, 'motion detected', {state: true});
      await driver.playBackfillClip(garageRtspBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tStale,
        slug: 'at01_stale_1',
      });
      assert.equal(garageRtspBf.hasPendingBackfill(), false);
      assert.equal(
        garageRtspBf.shouldBackfillOnlyOnApiWake(tStale + 130000),
        true,
        'AT-01: Unexpired hardware trigger (<= 130s) keeps /api/wake in backfill-only mode'
      );
      assert.equal(
        garageRtspBf.shouldBackfillOnlyOnApiWake(tStale + 130001),
        false,
        'AT-01: Stale hardware trigger (> 130s without state=false) expires so /api/wake is not stuck in backfill'
      );

      await driver.advance(tStale + 200000 - driver.now());
      driver.emitDeviceEvent(garageRtspBf, 'person detected', {state: true});
      await driver.playBackfillClip(garageRtspBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tStale + 200000,
        slug: 'at01_stale_2',
      });
      assert.equal(garageRtspBf.hasPendingBackfill(), false);
      assert.equal(garageRtspBf.shouldBackfillOnlyOnApiWake(tStale + 201000), true);
      driver.disconnectWs();
      assert.equal(
        garageRtspBf.shouldBackfillOnlyOnApiWake(tStale + 201000),
        false,
        'AT-01: Station/WebSocket disconnect clears active hardware triggers'
      );
    }
  );
});
