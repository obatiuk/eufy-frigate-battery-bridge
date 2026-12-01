// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-02`: `"backfill"` Mode on `P2P`-Only Cameras & Doorbells - Motion, `/api/wake` &
 * Hardware Events While `IDLE` (docs/acceptance/AT-02.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-02.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');

describe('Locked Acceptance Criterion AT-02 (docs/acceptance/AT-02.md)', () => {
  it(
    'AT-02: "backfill" mode on P2P camera/doorbell (T8214) never wakes live on motion/ring or trigger-paired ' +
      '"livestream started" (showing Yellow Waiting), and piggybacks on standalone Eufy app "livestream started"',
    async (t) => {
      const doorbellBf = new Camera(
        {
          serial: 'T8214T0000000002',
          name: 'doorbell',
          mode: 'backfill',
          station_serial: 'T8030P0000000001',
        },
        {frame: Buffer.alloc(1382400, 0x22), lastSeen: '12:00'},
        renderCameraCards
      );
      const driver = await createScenarioDriver(t, [doorbellBf], {now: 100000});

      // 1. Trigger event + paired "livestream started" queues/extends BackfillJob, stays IDLE,
      //    and selects Yellow Waiting (card.busy)
      const tRing1 = driver.now();
      driver.emitDeviceEvent(doorbellBf, 'rings', {state: true});
      assert.equal(doorbellBf.getStoredSessionState(), 'idle');
      assert.equal(doorbellBf.isSessionActive(), false);
      assert.equal(doorbellBf.hasPendingBackfill(), true);
      assert.equal(driver.getCameraStatus(doorbellBf).status, 'waiting');
      const waitingSelection = driver.getSelectedFrame(doorbellBf);
      assert.equal(waitingSelection.isLive, false);
      assert.equal(
        waitingSelection.frame,
        doorbellBf.getBusyCardBuffer(),
        'AT-02: IDLE doorbell with pending BackfillJob must select Yellow Waiting (card.busy) frame'
      );
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);

      driver.emitDeviceEvent(doorbellBf, 'livestream started');
      assert.equal(doorbellBf.getStoredSessionState(), 'idle');
      assert.equal(doorbellBf.isSessionActive(), false);
      assert.equal(
        doorbellBf.hasPendingBackfill(),
        true,
        'AT-02: Trigger-paired "livestream started" while IDLE in backfill mode must queue/extend BackfillJob'
      );

      driver.emitDeviceEvent(doorbellBf, 'rings', {state: false});
      driver.emitDeviceEvent(doorbellBf, 'livestream stopped');
      assert.equal(
        driver.getBackfillStatus(doorbellBf).state,
        'settling',
        'AT-02: "livestream stopped" must mark the backfill trigger cleared so settling begins'
      );

      // 2. Standalone "livestream started" with no active trigger/backfill (Eufy mobile app) piggybacks on P2P
      //    and stops immediately on "livestream stopped"
      await driver.playBackfillClip(doorbellBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tRing1,
        slug: 'at02_sec1',
      });
      assert.equal(doorbellBf.hasPendingBackfill(), false);
      await driver.advance(1000);
      driver.clearCaptures();
      driver.emitDeviceEvent(doorbellBf, 'livestream started');
      assert.equal(doorbellBf.getStoredSessionState(), 'waking_p2p');
      assert.equal(doorbellBf.getActiveMode(), 'p2p');
      assert.equal(doorbellBf.isP2pReady(), true);
      assert.notEqual(driver.getSelectedFrame(doorbellBf).frame, waitingSelection.frame);
      assert.equal(driver.sentCommands.includes('device.start_livestream'), false);
      driver.emitDeviceEvent(doorbellBf, 'livestream video data', {
        buffer: {data: [0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 0, 1, 0x65, 0x88]},
        metadata: {videoCodec: 'H264'},
      });
      assert.equal(driver.getSessionStatus(doorbellBf).got_video, true);

      driver.emitDeviceEvent(doorbellBf, 'livestream stopped');
      assert.equal(
        doorbellBf.isSessionActive(),
        false,
        'AT-02: Piggybacked Eufy app stream on doorbell in backfill mode must stop immediately on "livestream stopped"'
      );

      // 3. Stale hardware trigger without state=false expires after 130s or device offline transition
      const tStale = 600000;
      await driver.advance(tStale - driver.now());
      driver.emitDeviceEvent(doorbellBf, 'rings', {state: true});
      await driver.playBackfillClip(doorbellBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tStale,
        slug: 'at02_stale_1',
      });
      assert.equal(doorbellBf.hasPendingBackfill(), false);
      assert.equal(doorbellBf.shouldBackfillOnlyOnApiWake(tStale + 130000), true);
      assert.equal(doorbellBf.shouldBackfillOnlyOnApiWake(tStale + 130001), false);

      await driver.advance(tStale + 200000 - driver.now());
      driver.emitDeviceEvent(doorbellBf, 'rings', {state: true});
      await driver.playBackfillClip(doorbellBf, {
        stationSerial: 'T8030P0000000001',
        triggerAt: tStale + 200000,
        slug: 'at02_stale_2',
      });
      assert.equal(doorbellBf.hasPendingBackfill(), false);
      assert.equal(doorbellBf.shouldBackfillOnlyOnApiWake(tStale + 201000), true);
      await driver.givenDeviceProperties(doorbellBf, {state: 3, battery: 2, chargingStatus: 2, wifiRssi: -100}, false);
      assert.equal(
        doorbellBf.shouldBackfillOnlyOnApiWake(tStale + 201000),
        false,
        'AT-02: Device offline transition clears active hardware triggers'
      );
    }
  );
});
