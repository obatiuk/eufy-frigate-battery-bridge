// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-17`: `POST /api/wake/:cameras`, Frigate Event Snapshots/Extensions, Auto-Masks &
 * `HA_WEBHOOK_URL` (docs/acceptance/AT-17.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-17.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {syncFrigateMotionMasks} = require('../../src/services/frigate-client');
const {notifyHA} = require('../../src/services/ha-notifier');
const {resolveTargetCameras} = require('../../src/services/http-server');
const {stop} = require('../../src/services/stream-orchestrator');

/**
 * @typedef {{
 *   update_topic: string,
 *   config_data: {
 *     cameras: Record<string, Record<string, { mask: Record<string, unknown> }>>
 *   }
 * }} MaskPutBody
 */

describe('Locked Acceptance Criterion AT-17 (docs/acceptance/AT-17.md)', () => {
  it(
    'AT-17: Resolves /api/wake targets (RTSP before P2P), waits for real video or clean snapshot before ' +
      'filing Frigate events, upgrades/extends events, auto-syncs Frigate masks, and posts ha_webhook',
    async (t) => {
      const p2pCam = new Camera({
        serial: 'T8214T0000000029',
        name: 'doorbell',
        title: 'Front Doorbell',
        mode: 'p2p',
        station_serial: 'T8030P0000000029',
        card_theme: 'glance',
        card_position: 'bottom-left',
        auto_frigate_mask: true,
      });
      const rtspCam = new Camera({
        serial: 'T8161T0000000030',
        name: 'driveway',
        title: 'Front Driveway',
        mode: 'rtsp',
        station_serial: 'T8030P0000000001',
        card_theme: 'none',
        auto_frigate_mask: true,
      });
      const cleanSnap = Buffer.alloc(1382400, 0x55);
      const snapCam = new Camera(
        {
          serial: 'T8161T0000000031',
          name: 'porch',
          mode: 'rtsp',
          hold_secs: 60,
          station_serial: 'T8030P0000000031',
        },
        {frame: cleanSnap, lastSeen: '12:00'},
        renderCameraCards
      );
      const directCam = new Camera({
        name: 'nursery',
        title: 'Nursery Monitor',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      });

      const driver = await createScenarioDriver(t, [rtspCam, p2pCam, snapCam, directCam], {
        now: 400000,
      });
      await driver.givenDeviceProperties(
        rtspCam,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.50/live0'},
          state: {value: 1},
        },
        false
      );
      await driver.givenDeviceProperties(
        snapCam,
        {
          stationSerialNumber: {value: 'T8030P0000000031'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.31/live0'},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      // 1. resolveTargetCameras + RTSP-first sorting
      const targets = resolveTargetCameras('all', [p2pCam, rtspCam]).sort((a, b) => Camera.compareRtspFirst(a, b));
      assert.deepEqual(
        targets.map((c) => c.getName()),
        ['driveway', 'doorbell']
      );

      // 2. Clean event snapshot fallback + Frigate event upgrade/extension
      driver.emitDeviceEvent(snapCam, 'motion detected', {state: true});
      await driver.flush();
      assert.equal(driver.getCameraStatus(snapCam).frigate_event.state, 'queued');
      // Advance into the 450ms clean-snapshot injection window after the no-video snapshot wait elapses
      await driver.advance(25800, {stepMs: 200, turns: 2});
      assert.equal(driver.getSelectedFrame(snapCam).frame, cleanSnap);
      await driver.advance(500, {stepMs: 250});
      assert.equal(driver.frigateEventPosts.length, 1);

      // Decode live video and trigger a companion person event ('Alice') that extends hold past evUntil
      driver.emitDeviceEvent(snapCam, 'rtsp livestream started');
      driver.pushDecodedFrame(snapCam, 0x61);
      await driver.advance(1200, {stepMs: 200});
      driver.pushDecodedFrame(snapCam, 0x62);
      await driver.advance(25000);
      driver.emitDeviceEvent(snapCam, 'identity person detected', {state: true, person: 'Alice'});
      assert.equal(
        driver.getCameraStatus(snapCam).frigate_event.state,
        'queued',
        'AT-17: Re-queues Frigate event when label/person upgrades and hold extends past evUntil'
      );
      await driver.advance(2000, {stepMs: 250});
      assert.equal(driver.frigateEventPosts.length, 2);
      assert.equal(driver.frigateEventPosts[1].label, 'person');
      assert.equal(driver.frigateEventPosts[1].body.sub_label, 'Alice');
      stop(snapCam, 'cleanup porch', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(1000);

      // 3. Auto-sync Frigate masks + ha_webhook
      driver.clearCaptures();
      driver.setFrigateState({
        config: {
          cameras: {
            doorbell: {motion: {mask: {}}, objects: {mask: {}}},
            driveway: {
              motion: {
                mask: {
                  eufy_bridge_card: {enabled: true, coordinates: '0,0,1,1'},
                  user_trees: {enabled: true, coordinates: '0.5,0.5,1,1'},
                },
              },
              objects: {
                mask: {
                  eufy_bridge_card: {enabled: false, coordinates: '0,0,1,1'},
                  user_street: {enabled: true, coordinates: '0.2,0.2,0.4,0.4'},
                },
              },
            },
          },
        },
      });
      await syncFrigateMotionMasks([p2pCam, rtspCam], {
        forceResync: true,
        shuttingDown: false,
        frigateUrl: 'http://frigate:5000',
      });
      const putPayloads = /** @type {MaskPutBody[]} */ (driver.frigateMaskPuts.map((item) => item.body));
      assert.equal(putPayloads.length, 4);
      assert.equal(putPayloads[2].update_topic, 'config/cameras/driveway/motion');
      assert.equal(putPayloads[2].config_data.cameras.driveway.motion.mask.eufy_bridge_card, '');
      assert.equal(putPayloads[2].config_data.cameras.driveway.motion.mask.user_trees, undefined);
      assert.equal(putPayloads[3].update_topic, 'config/cameras/driveway/objects');
      assert.equal(putPayloads[3].config_data.cameras.driveway.objects.mask.eufy_bridge_card, '');
      assert.equal(putPayloads[3].config_data.cameras.driveway.objects.mask.user_street, undefined);

      driver.emitDeviceEvent(p2pCam, 'identity person detected', {state: true, person: 'Alice'});
      await driver.flush();
      driver.emitDeviceEvent(p2pCam, 'livestream started');
      await driver.advance(1000);
      driver.pushDecodedFrame(p2pCam, 0x63);
      await driver.advance(6000);
      driver.pushDecodedFrame(p2pCam, 0x64);
      driver.emitDeviceEvent(p2pCam, 'identity person detected', {state: false});
      driver.clearCaptures();
      await notifyHA(p2pCam, {event_id: 'evt-1', review_id: 'rev-1'}, 'http://ha:8123/api/webhook/test');
      assert.equal(driver.haWebhooks.length, 1);
      assert.equal(driver.haWebhooks[0].body.event_id, 'evt-1');
      assert.equal(driver.haWebhooks[0].body.label, 'person');
      assert.equal(driver.haWebhooks[0].body.person, 'Alice');
      stop(p2pCam, 'cleanup doorbell before section 4', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(4000);
      driver.clearCaptures();

      // 4. Hybrid direct rtsp_url handling, atomic unknown targets, and HTTP error responses on /api/wake
      const directWakeResp = driver.wakeCamera(directCam, {
        durationMs: 30000,
        reason: 'direct wake check',
        createEvent: true,
      });
      assert.equal(directWakeResp.status, 'unsupported');
      assert.equal(directWakeResp.hold_secs, 0);
      assert.equal(directCam.isSessionActive(), false);
      assert.equal(driver.getCameraStatus(directCam).frigate_event.state, 'idle');

      // Ensure only Eufy cameras configured in the HTTP check below participate in /api/wake/all
      const directOnlyHttp = await driver.requestHttp('POST', '/api/wake/nursery', '{"duration": 30}');
      assert.equal(directOnlyHttp.status, 422);
      assert.equal(directOnlyHttp.json.ok, false);
      assert.equal(directOnlyHttp.json.error_code, 'UNSUPPORTED_OPERATION');
      assert.ok(Array.isArray(directOnlyHttp.json.results));
      assert.equal(directOnlyHttp.json.results[0].status, 'unsupported');

      const partialMissHttp = await driver.requestHttp('POST', '/api/wake/driveway,missing_cam', '{"duration": 30}');
      assert.equal(partialMissHttp.status, 404);
      assert.equal(partialMissHttp.json.error_code, 'CAMERA_NOT_FOUND');
      assert.deepEqual(partialMissHttp.json.unknown, ['missing_cam']);
      assert.equal(rtspCam.isSessionActive(), false);

      const badPercentHttp = await driver.requestHttp('POST', '/api/wake/%');
      assert.equal(badPercentHttp.status, 400);
      assert.equal(badPercentHttp.json.error_code, 'INVALID_TARGET_ENCODING');

      const badJsonHttp = await driver.requestHttp('POST', '/api/wake/driveway', '{invalid');
      assert.equal(badJsonHttp.status, 400);
      assert.equal(badJsonHttp.json.error_code, 'INVALID_REQUEST');

      const tooBigHttp = await driver.requestHttp('POST', '/api/wake/driveway', 'a'.repeat(16385));
      assert.equal(tooBigHttp.status, 413);
      assert.equal(tooBigHttp.json.error_code, 'PAYLOAD_TOO_LARGE');

      const badMethodHttp = await driver.requestHttp('DELETE', '/api/wake/driveway');
      assert.equal(badMethodHttp.status, 405);
      assert.equal(badMethodHttp.headers.allow, 'POST, GET');

      const allWakeHttp = await driver.requestHttp('POST', '/api/wake/all', '{"duration": 30, "create_event": false}');
      assert.equal(allWakeHttp.status, 200);
      assert.equal(allWakeHttp.json.ok, true);
      assert.ok(Array.isArray(allWakeHttp.json.results));
      const nurseryResult = allWakeHttp.json.results.find((r) => r.camera === 'nursery');
      assert.ok(nurseryResult);
      assert.equal(nurseryResult.status, 'unsupported');
      assert.equal(directCam.isSessionActive(), false);

      // Verify /api/wake during STREAM_MODES.DOWNLOAD on rtsp/p2p cameras preserves chronological order
      stop(rtspCam, 'reset before download wake test', {preemptedByViewer: false, initiator: 'bridge-test'});
      stop(p2pCam, 'reset before download wake test', {preemptedByViewer: false, initiator: 'bridge-test'});
      stop(snapCam, 'reset snapCam after /api/wake/all', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(4000);

      // Arrange rtspCam in STREAM_MODES.DOWNLOAD for Event 1 ('ev1 clip') with no active hardware trigger
      const tWarmup = driver.now();
      driver.emitDeviceEvent(rtspCam, 'motion detected', {state: true});
      await driver.flush();
      stop(rtspCam, 'rtsp wake failed before video', {
        preemptedByViewer: false,
        initiator: 'error/rtsp-wake-timeout',
      });
      driver.emitDeviceEvent(rtspCam, 'motion detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000001', 'database query by date', {
        data: [
          {
            device_sn: rtspCam.getSerial(),
            storage_path: '/zx/rtsp_warmup.zxvideo',
            cipher_id: 20,
            start_time: new Date(tWarmup + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(rtspCam.getActiveMode(), 'download');

      const tRtspEv1 = driver.now();
      driver.emitDeviceEvent(rtspCam, 'motion detected', {state: true});
      await driver.requestHttp(
        'POST',
        '/api/wake/driveway',
        '{"duration": 20, "reason": "ev1 clip", "create_event": true}'
      );
      driver.pushDecodedFrame(rtspCam, 0x32);
      driver.emitDeviceEvent(rtspCam, 'download finished');
      await driver.advance(4000, {stepMs: 1000, housekeeping: true});
      driver.emitDeviceEvent(rtspCam, 'motion detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000001', 'database query by date', {
        data: [
          {
            device_sn: rtspCam.getSerial(),
            storage_path: '/zx/rtsp_ev1.zxvideo',
            cipher_id: 21,
            start_time: new Date(tRtspEv1 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(rtspCam.getActiveMode(), 'download');

      const deferredHttp = await driver.requestHttp(
        'POST',
        '/api/wake/driveway',
        '{"duration": 20, "reason": "driveway beam", "create_event": true}'
      );
      assert.equal(deferredHttp.status, 200);
      assert.ok(Array.isArray(deferredHttp.json.results));
      assert.equal(
        deferredHttp.json.results[0].status,
        'scheduled',
        'AT-17: /api/wake on rtsp/p2p camera in backfill download without hardware trigger returns scheduled'
      );
      assert.equal(
        rtspCam.getActiveMode(),
        'download',
        'AT-17: /api/wake must let Event 1 backfill download finish first'
      );
      assert.equal(driver.getSessionStatus(rtspCam).reason, 'backfill: ev1 clip');

      // Finish Event 1 30s later (> 20s requested duration) -> Event 2 wakes live RTSP for full 20s!
      driver.pushDecodedFrame(rtspCam, 0x33);
      await driver.advance(30000);
      driver.emitDeviceEvent(rtspCam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(
        rtspCam.getActiveMode(),
        'rtsp',
        'AT-17: Deferred /api/wake wakes live RTSP immediately after Event 1 backfill finishes'
      );
      assert.equal(driver.getSessionStatus(rtspCam).reason, 'driveway beam');
      stop(rtspCam, 'cleanup deferred rtsp wake', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(4000);

      // When an unexpired Eufy hardware trigger IS recording Event 2 during DOWNLOAD, /api/wake upgrades BackfillJob
      const tP2pEv1 = driver.now();
      driver.emitDeviceEvent(p2pCam, 'motion detected', {state: true});
      await driver.flush();
      stop(p2pCam, 'p2p wake failed before video', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      driver.emitDeviceEvent(p2pCam, 'motion detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000029', 'database query by date', {
        data: [
          {
            device_sn: p2pCam.getSerial(),
            storage_path: '/zx/p2p_ev1.zxvideo',
            cipher_id: 22,
            start_time: new Date(tP2pEv1 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(p2pCam.getActiveMode(), 'download');

      const tP2pEv2 = driver.now();
      driver.emitDeviceEvent(p2pCam, 'person detected', {state: true});
      const bfUpgradeHttp = await driver.requestHttp(
        'POST',
        '/api/wake/doorbell',
        '{"duration": 30, "reason": "porch beam", "create_event": true}'
      );
      assert.equal(bfUpgradeHttp.status, 200);
      assert.ok(Array.isArray(bfUpgradeHttp.json.results));
      assert.equal(
        bfUpgradeHttp.json.results[0].status,
        'backfill',
        'AT-17: /api/wake during backfill download with active Eufy hardware trigger stays in backfill mode'
      );

      // Finish Event 1 and verify Event 2 BackfillJob retained upgraded reason 'porch beam'
      driver.pushDecodedFrame(p2pCam, 0x34);
      driver.emitDeviceEvent(p2pCam, 'download finished');
      await driver.advance(4000, {stepMs: 1000, housekeeping: true});
      driver.emitDeviceEvent(p2pCam, 'person detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000029', 'database query by date', {
        data: [
          {
            device_sn: p2pCam.getSerial(),
            storage_path: '/zx/p2p_ev2.zxvideo',
            cipher_id: 23,
            start_time: new Date(tP2pEv2 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(driver.getSessionStatus(p2pCam).reason, 'backfill: porch beam');
      driver.pushDecodedFrame(p2pCam, 0x35);
      driver.emitDeviceEvent(p2pCam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
    }
  );
});
