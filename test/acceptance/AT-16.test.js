// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-16`: Backfill `15 fps` Frame-0 Playback, Multi-Clip Continuity, Live `P2P`
 * Isolation & Download Retry (docs/acceptance/AT-16.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-16.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver, withBridgeConfig} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {pushFrameToEncoder, startEncoder, stopMediaTickers} = require('../../src/media/encoder');
const {stop, runHousekeepingTick} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-16 (docs/acceptance/AT-16.md)', () => {
  it(
    'AT-16: Streams Backfill clips chronologically from Frame 0 at 15 fps with audio lockstep, 30/10 frame ' +
      'backpressure watermarks, EOF flush, and 2.5s final hold (0s across back-to-back clips)',
    async (t) => {
      const cam = new Camera(
        {
          serial: 'T8214T0000000028',
          name: 'doorbell',
          mode: 'backfill',
          station_serial: 'T8030P0000000027',
        },
        {frame: Buffer.alloc(1382400, 0x10), lastSeen: '12:00'},
        renderCameraCards
      );
      const autoDlCam = new Camera({
        serial: 'T8161T0000000094',
        name: 'auto_dl_cam',
        mode: 'auto',
        station_serial: 'T8030P0000000028',
      });
      const maxClipCam = new Camera({
        serial: 'T8214T0000000096',
        name: 'doorbell_long_clip',
        mode: 'backfill',
        hold_secs: 30,
        stream_max_secs: 60,
        station_serial: 'T8030P0000000029',
      });

      const t0 = 50000;
      const driver = await createScenarioDriver(t, [cam, autoDlCam, maxClipCam], {now: t0});
      startEncoder(cam);
      stopMediaTickers();
      await driver.givenDeviceProperties(
        autoDlCam,
        {
          stationSerialNumber: {value: 'T8030P0000000028'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://192.0.2.10/live0'},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      // 1. Companion upgrade ('Alice'), active-recording DB ignore, timestamp-less clip reject, chronological sort
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(2000);
      driver.emitDeviceEvent(cam, 'identity person detected', {state: true, person: 'Alice'});
      assert.equal(driver.getBackfillStatus(cam).label, 'identity person detected');

      await driver.advance(500);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/premature.zxvideo',
            cipher_id: 98,
            start_time: new Date(t0 + 1000).toISOString(),
          },
        ],
      });
      assert.equal(
        driver.getBackfillStatus(cam).queued_clips,
        0,
        'AT-16: Camera actively recording must ignore station-wide database query rows before settle/timeout'
      );

      await driver.advance(2500);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      driver.emitDeviceEvent(cam, 'identity person detected', {state: false});
      assert.equal(cam.canQueryBackfill(t0 + 10000, 8000, 12000), true);

      await driver.advance(5000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/missing-ts.zxvideo',
            cipher_id: 99,
          },
        ],
      });
      assert.equal(
        driver.getBackfillStatus(cam).queued_clips,
        0,
        'AT-16: Normal BackfillJob must reject timestamp-less database candidates (clipMs <= 0)'
      );

      // Match two clips out of order -> sorted chronologically (oldest -> newest) so clip1 downloads first
      driver.clearCaptures();
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip2.zxvideo',
            cipher_id: 2,
            start_time: new Date(t0 + 20000).toISOString(),
          },
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip1.zxvideo',
            cipher_id: 1,
            start_time: new Date(t0 + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      const firstDlRpc = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(firstDlRpc);
      assert.equal(firstDlRpc.payload.path, '/zx/clip1.zxvideo');
      assert.equal(cam.getActiveMode(), 'download');

      // 2. Decode Frame 0 (0x90) + 30 frames (0x91..) to hit the 30-frame high watermark
      driver.emitDeviceEvent(cam, 'download started');
      const scratch = Buffer.alloc(1382400, 0x90);
      driver.pushDecodedFrame(cam, scratch);
      assert.equal(cam.getFrameMarker(), 'FB');
      const videoDec = driver.spawnedDecoders.find((d) => d.exitCode === null && d.kind === 'p2p-video');
      const audioDec = driver.spawnedDecoders.find((d) => d.exitCode === null && d.kind === 'p2p-audio');
      assert.ok(videoDec);

      for (let i = 1; i <= 30; i++) {
        scratch.fill(0x90 + (i % 50));
        driver.pushDecodedFrame(cam, scratch);
      }
      assert.equal(videoDec.stdoutPausedCount, 1, 'Pauses decoder stdout at 30 buffered frames');

      // Drain down to the 10-frame low watermark at 15 fps
      while (driver.getSessionStatus(cam).queued_download_frames > 10) {
        await driver.advance(67);
        pushFrameToEncoder(cam, driver.now());
      }
      assert.equal(videoDec.stdoutResumedCount, 1, 'Resumes decoder stdout at 10 buffered frames');
      assert.equal(cam.getFrameMarker(), 'B');
      assert.equal(driver.frigateEventPosts.length, 1);
      assert.equal(driver.frigateEventPosts[0].body.sub_label, 'Alice');

      // Drain remaining frames and flush EOF; because clip2 is queued next, skips 2.5s post-playback hold!
      while (driver.getSessionStatus(cam).queued_download_frames > 0) {
        await driver.advance(67);
        pushFrameToEncoder(cam, driver.now());
      }
      driver.emitDeviceEvent(cam, 'download finished');
      assert.equal(videoDec.stdinEnded, true);

      // Live P2P events ('livestream stopped', etc.), /api/wake, and hardware 'rtsp livestream started' during
      // 'download' must never stop backfill playback
      const stopEval = cam.evaluateExternalLivestreamStop(driver.now() + 50, 3000);
      assert.equal(
        stopEval.action,
        'inactive',
        'AT-16: External livestream stopped must be ignored during backfill playback'
      );
      driver.emitDeviceEvent(cam, 'livestream stopped');
      assert.equal(
        cam.isP2pReady(),
        true,
        'AT-16: External livestream stopped must not clear p2pReady during backfill playback'
      );
      assert.equal(
        cam.shouldBackfillOnlyOnApiWake(),
        true,
        'AT-16: /api/wake during active backfill playback stays in backfill mode'
      );
      assert.equal(
        cam.evaluateUnexpectedRtspStart().shouldStopRtsp,
        false,
        'AT-16: Hardware RTSP start during active backfill playback must not stop RTSP'
      );
      if (audioDec) {
        audioDec.emitExit(0);
      }
      videoDec.emitExit(0);
      assert.equal(
        cam.isDownloadComplete(driver.now() + 100, {
          idleCompleteMs: 3000,
          postPlaybackHoldMs: 2500,
          minPlaybackMs: 0,
        }),
        true,
        'AT-16: Skips 2.5s post-playback hold when Clip 2 is queued next'
      );

      // 3. Clip 2 download failure/0-frame timeout re-queues the clip up to 3 attempts with a 4s retry cooldown
      driver.onWsCommand((cmd) => {
        if (cmd.command === 'device.start_download') {
          return {response: {success: false, errorCode: 'download_failed'}};
        }
        return null;
      });
      driver.clearCaptures();
      stop(cam, 'post-event clip download stream completed', {
        preemptedByViewer: false,
        initiator: 'eufy/download-finished',
      });
      await driver.advance(500, {stepMs: 500, housekeeping: true});

      // Attempt 1 fails with hadVideo=false -> re-queued at front of backfillClipQueue with 4s cooldown
      const clip2Attempt1 = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(clip2Attempt1);
      assert.equal(clip2Attempt1.payload.path, '/zx/clip2.zxvideo');
      assert.equal(driver.getBackfillStatus(cam).state, 'matched');
      assert.equal(cam.hasPendingBackfill(), true);
      const tFail1 = driver.now();
      assert.equal(
        cam.canStartBackfillDownloadNow([cam], tFail1 + 1700, {delayMs: 0, retryCooldownMs: 4000}),
        false,
        'AT-16: Waits for 4s cooldown before retrying failed download'
      );
      assert.equal(
        cam.canStartBackfillDownloadNow([cam], tFail1 + 4000, {delayMs: 0, retryCooldownMs: 4000}),
        true,
        'AT-16: Ready to retry failed download after 4s cooldown'
      );

      // Attempt 2 fails with hadVideo=false -> re-queued again (proving storagePath was removed from downloadedPaths)
      driver.clearCaptures();
      await driver.advance(4000, {stepMs: 4000, housekeeping: true});
      await driver.flush();
      const clip2Attempt2 = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(clip2Attempt2);
      assert.equal(clip2Attempt2.payload.path, '/zx/clip2.zxvideo');
      assert.equal(cam.hasPendingBackfill(), true);

      // Attempt 3 fails with hadVideo=false -> gives up after 3 attempts
      driver.clearCaptures();
      await driver.advance(4000, {stepMs: 4000, housekeeping: true});
      await driver.flush();
      const clip2Attempt3 = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(clip2Attempt3);
      assert.equal(clip2Attempt3.payload.path, '/zx/clip2.zxvideo');
      assert.equal(
        driver.getBackfillStatus(cam).queued_clips,
        0,
        'AT-16: Gives up on backfill clip after 3 failed download attempts'
      );
      driver.onWsCommand(null);

      // 4. A transfer cut after Frame 0 (station disconnect, preemption, cancel) is interrupted, not complete:
      //    the clip is re-queued and replayed from Frame 0 within the same 3 attempt budget and 4s cooldown
      await driver.advance(305000);
      const t3 = driver.now();
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(5000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      driver.clearCaptures();
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip3.zxvideo',
            cipher_id: 3,
            start_time: new Date(t3 + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      assert.equal(cam.getActiveMode(), 'download');
      driver.pushDecodedFrame(cam, scratch);
      driver.emitStationEvent('T8030P0000000027', 'close');

      const tInt1 = driver.now();
      assert.equal(
        driver.getBackfillStatus(cam).state,
        'matched',
        'AT-16: Interrupted transfer after Frame 0 re-queues the clip'
      );
      assert.equal(cam.hasPendingBackfill(), true);
      assert.equal(
        cam.canStartBackfillDownloadNow([cam], tInt1 + 1800, {delayMs: 0, retryCooldownMs: 4000}),
        false,
        'AT-16: Waits for 4s cooldown before retrying an interrupted transfer'
      );
      assert.equal(cam.canStartBackfillDownloadNow([cam], tInt1 + 4100, {delayMs: 0, retryCooldownMs: 4000}), true);

      // An interruption on every attempt gives up after 3 attempts like a failed start
      driver.emitStationEvent('T8030P0000000027', 'connect');
      driver.clearCaptures();
      await driver.advance(4500, {stepMs: 500, housekeeping: true});
      const clip3Attempt2 = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(clip3Attempt2);
      assert.equal(
        clip3Attempt2.payload.path,
        '/zx/clip3.zxvideo',
        'AT-16: Interrupted transfer after Frame 0 is not marked downloaded'
      );
      driver.pushDecodedFrame(cam, scratch);
      driver.emitStationEvent('T8030P0000000027', 'close');
      assert.equal(cam.hasPendingBackfill(), true);

      driver.emitStationEvent('T8030P0000000027', 'connect');
      await driver.advance(4500, {stepMs: 500, housekeeping: true});
      driver.pushDecodedFrame(cam, scratch);
      driver.emitStationEvent('T8030P0000000027', 'close');
      assert.equal(
        driver.getBackfillStatus(cam).queued_clips,
        0,
        'AT-16: Gives up on an interrupted clip after 3 attempts'
      );
      driver.emitStationEvent('T8030P0000000027', 'connect');
      await driver.advance(305000);

      // 5. A raw-packet-only transfer that never decodes Frame 0 (firstFrameAt === 0) must NOT complete after 3s idle
      //    or 'download finished', must time out after 15s, and must re-queue the clip for retry
      const tRaw = driver.now();
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(5000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip0frame.zxvideo',
            cipher_id: 39,
            start_time: new Date(tRaw + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      const tRawStart = driver.now();
      await driver.advance(200);
      driver.emitDeviceEvent(cam, 'download video data', {
        buffer: {data: [0, 0, 0, 1, 0x41, 0x9a]},
        metadata: {videoCodec: 'H264'},
      });
      assert.equal(
        cam.isDownloadComplete(tRawStart + 4000, {
          idleCompleteMs: 3000,
          postPlaybackHoldMs: 2500,
          minPlaybackMs: 0,
        }),
        false,
        'AT-16: Raw compressed packets without decoded Frame 0 must not complete via 3s idle fallback'
      );
      assert.equal(
        cam.hasDownloadTimedOut(tRawStart + 15200, 15000),
        false,
        'AT-16: Download timeout waits full 15s from last packet while waiting for Frame 0'
      );
      assert.equal(
        cam.hasDownloadTimedOut(tRawStart + 15201, 15000),
        true,
        'AT-16: Stalled download without decoded Frame 0 times out after 15s even if raw packets arrived'
      );
      await driver.advance(15001);
      driver.emitDeviceEvent(cam, 'download finished');
      assert.equal(
        cam.isDownloadComplete(tRawStart + 19000, {
          idleCompleteMs: 3000,
          postPlaybackHoldMs: 2500,
          minPlaybackMs: 0,
        }),
        false,
        'AT-16: downloadFinished without decoded Frame 0 must not mark playback complete'
      );
      await driver.advance(3799);
      stop(cam, 'post-event clip download timed out', {
        preemptedByViewer: false,
        initiator: 'eufy/download-finished',
      });
      assert.equal(
        driver.getBackfillStatus(cam).state,
        'matched',
        'AT-16: 0-decoded-frame transfer re-queues the clip at the front of backfillClipQueue'
      );
      driver.clearCaptures();
      await driver.advance(4500, {stepMs: 500, housekeeping: true});
      const retry0FrameRpc = driver.sentRpc.find((rpc) => rpc.command === 'device.start_download');
      assert.ok(retry0FrameRpc);
      assert.equal(
        retry0FrameRpc.payload.path,
        '/zx/clip0frame.zxvideo',
        'AT-16: 0-decoded-frame transfer removes storagePath from downloadedPaths'
      );
      driver.pushDecodedFrame(cam, scratch);
      driver.emitDeviceEvent(cam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(cam.isSessionActive(), false);

      // 6. Once Frame 0 has decoded, a finished transfer or 3s idle-fallback playback is complete and stays downloaded
      await driver.advance(305000, {stepMs: 305000, housekeeping: true});
      const t4 = driver.now();
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(5000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip4.zxvideo',
            cipher_id: 4,
            start_time: new Date(t4 + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      driver.pushDecodedFrame(cam, scratch);
      pushFrameToEncoder(cam, driver.now() + 50);
      driver.emitDeviceEvent(cam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(driver.getBackfillStatus(cam).queued_clips, 0, 'AT-16: Finished transfer is not re-queued');

      await driver.advance(5000);
      const t5 = driver.now();
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(5000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      // Re-offering /zx/clip4.zxvideo inside the new match window must be ignored because it stayed in downloadedPaths
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip4.zxvideo',
            cipher_id: 4,
            start_time: new Date(t5 + 500).toISOString(),
          },
        ],
      });
      assert.equal(driver.getBackfillStatus(cam).queued_clips, 0, 'AT-16: Finished transfer stays downloaded');

      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip5.zxvideo',
            cipher_id: 5,
            start_time: new Date(t5 + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      driver.pushDecodedFrame(cam, scratch);
      pushFrameToEncoder(cam, driver.now() + 50);
      // Complete via 3s idle fallback (> 4.5s minPlaybackMs and > 3s idle without 'download finished')
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(cam.isSessionActive(), false);
      assert.equal(driver.getBackfillStatus(cam).queued_clips, 0, 'AT-16: Idle-fallback completion is not re-queued');

      // 7. Split-clip follow-up queries reset the 10-attempt budget across 3+ clips without a redundant 4s settle wait
      await driver.advance(5000);
      const tSplit = driver.now();
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(40000);
      driver.emitDeviceEvent(cam, 'person detected', {state: true});
      await driver.advance(2000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      driver.emitDeviceEvent(cam, 'person detected', {state: false});
      await driver.advance(4000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/clip5.zxvideo',
            cipher_id: 5,
            start_time: new Date(tSplit + 500).toISOString(),
          },
        ],
      });
      assert.equal(driver.getBackfillStatus(cam).queued_clips, 0, 'AT-16: Idle-fallback completion stays downloaded');

      for (let attempt = 1; attempt <= 9; attempt++) {
        await driver.advance(5000, {stepMs: 5000, housekeeping: true});
        assert.equal(driver.getBackfillStatus(cam).query_attempts, attempt);
      }

      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/split1.zxvideo',
            cipher_id: 6,
            start_time: new Date(tSplit + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      driver.pushDecodedFrame(cam, scratch);
      pushFrameToEncoder(cam, driver.now() + 100);
      driver.emitDeviceEvent(cam, 'download finished');
      stop(cam, 'post-event clip download stream completed', {
        preemptedByViewer: false,
        initiator: 'eufy/download-finished',
      });
      assert.equal(
        cam.canQueryBackfill(driver.now(), 4000, 12000),
        true,
        'AT-16: Follow-up split-clip query is ready immediately without a redundant 4s settle stall'
      );
      assert.equal(
        driver.getBackfillStatus(cam).query_attempts,
        0,
        'AT-16: Follow-up split-clip query resets the 10-attempt query budget'
      );

      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/split2.zxvideo',
            cipher_id: 7,
            start_time: new Date(tSplit + 20000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      driver.pushDecodedFrame(cam, scratch);
      pushFrameToEncoder(cam, driver.now() + 100);
      driver.emitDeviceEvent(cam, 'download finished');
      stop(cam, 'post-event clip download stream completed', {
        preemptedByViewer: false,
        initiator: 'eufy/download-finished',
      });
      assert.equal(
        cam.canQueryBackfill(driver.now(), 4000, 12000),
        true,
        'AT-16: Matching Clip 2 resets followUpQueried so a 3rd split clip is also queried'
      );

      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/split3.zxvideo',
            cipher_id: 70,
            start_time: new Date(tSplit + 41000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      driver.pushDecodedFrame(cam, scratch);
      driver.emitDeviceEvent(cam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(cam.hasPendingBackfill(), false);

      // 8. Inter-job continuation holds Clip 1's final frame with 0s post-playback hold while Job 2 settles
      await driver.advance(5000);
      const tCont = driver.now();
      const contFrame = Buffer.alloc(1382400, 0xa5);
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(3000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: 'T8214T0000000028',
            storage_path: '/zx/cont1.zxvideo',
            cipher_id: 8,
            start_time: new Date(tCont + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      driver.pushDecodedFrame(cam, contFrame);
      pushFrameToEncoder(cam, driver.now() + 100);
      // Back-to-back Event 2 triggers while Clip 1 is playing -> queued in pendingBackfill/queuedBackfillJob
      driver.emitDeviceEvent(cam, 'person detected', {state: true});
      driver.emitDeviceEvent(cam, 'download finished');
      for (const dec of driver.spawnedDecoders) {
        if (dec.exitCode === null && dec.cameraName === cam.getName()) {
          dec.emitExit(0);
        }
      }
      assert.equal(
        cam.isDownloadComplete(driver.now() + 100, {
          idleCompleteMs: 3000,
          postPlaybackHoldMs: 2500,
          minPlaybackMs: 0,
        }),
        true,
        'AT-16: Skips 2.5s post-playback hold when a back-to-back BackfillJob is pending'
      );
      await driver.advance(100);
      runHousekeepingTick(driver.now());
      const heldBetweenJobs = driver.getSelectedFrame(cam);
      assert.notEqual(
        heldBetweenJobs.frame,
        cam.getAsleepCardBuffer(),
        'AT-16: Holds final video frame instead of flashing Asleep card while Job 2 settles'
      );
      assert.notEqual(
        heldBetweenJobs.frame,
        cam.getBusyCardBuffer(),
        'AT-16: Holds final video frame instead of flashing Waiting card while Job 2 settles'
      );
      driver.emitDeviceEvent(cam, 'person detected', {state: false});
      await driver.playBackfillClip(cam, {
        stationSerial: 'T8030P0000000027',
        triggerAt: tCont,
        slug: 'cont2_drain',
      });

      // 9. Verify auto/rtsp camera in STREAM_MODES.DOWNLOAD queues BackfillJob on hardware 'rtsp livestream started'
      const tAutoEv1 = driver.now();
      driver.emitDeviceEvent(autoDlCam, 'motion detected', {state: true});
      await driver.flush();
      stop(autoDlCam, 'rtsp wake failed before video', {
        preemptedByViewer: false,
        initiator: 'error/rtsp-wake-timeout',
      });
      driver.emitDeviceEvent(autoDlCam, 'motion detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000028', 'database query by date', {
        data: [
          {
            device_sn: autoDlCam.getSerial(),
            storage_path: '/zx/auto_ev1.zxvideo',
            cipher_id: 9,
            start_time: new Date(tAutoEv1 + 1000).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      assert.equal(autoDlCam.getActiveMode(), 'download');

      driver.emitDeviceEvent(autoDlCam, 'rtsp livestream started');
      assert.equal(
        autoDlCam.getActiveMode(),
        'download',
        'AT-16: Hardware RTSP start on auto/rtsp camera must not interrupt active backfill download'
      );
      assert.equal(
        autoDlCam.hasPendingBackfill(),
        true,
        'AT-16: Hardware RTSP start on auto/rtsp camera during backfill download queues Event 2 BackfillJob'
      );
      driver.pushDecodedFrame(autoDlCam, scratch);
      driver.emitDeviceEvent(autoDlCam, 'download finished');
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitDeviceEvent(autoDlCam, 'rtsp livestream stopped');
      await driver.playBackfillClip(autoDlCam, {
        stationSerial: 'T8030P0000000028',
        triggerAt: driver.now() - 4000,
        slug: 'auto_ev2_drain',
      });

      // 10. A 90s-120s HomeBase clip draining from RAM at 15 fps must play to completion without being terminated by
      //     runHousekeepingTick when stream_max_secs < 120 (e.g., stream_max_secs: 60)
      const tLongEv = driver.now();
      driver.emitDeviceEvent(maxClipCam, 'person detected', {state: true});
      driver.emitDeviceEvent(maxClipCam, 'person detected', {state: false});
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      driver.emitStationEvent('T8030P0000000029', 'database query by date', {
        data: [
          {
            device_sn: maxClipCam.getSerial(),
            storage_path: '/zx/clip_120s.zxvideo',
            cipher_id: 12,
            start_time: new Date(tLongEv + 500).toISOString(),
          },
        ],
      });
      await driver.advance(3000, {stepMs: 1000, housekeeping: true});
      const tLong = maxClipCam.getSessionStartedAt();
      driver.pushDecodedFrame(maxClipCam, scratch);
      driver.pushDecodedFrame(maxClipCam, scratch);
      await driver.advance(4000);
      driver.emitDeviceEvent(maxClipCam, 'download finished');
      await driver.advance(91000);
      runHousekeepingTick(tLong + 95000);
      assert.equal(
        maxClipCam.getActiveMode(),
        'download',
        'AT-16: 95s into a 120s backfill clip, runHousekeepingTick must not cut off playback at stream_max_secs (60s)'
      );
      assert.equal(driver.getBackfillStatus(maxClipCam).queued_clips, 0);

      // Drain buffered frame, finish session, and verify /zx/clip_120s.zxvideo remained in downloadedPaths
      startEncoder(maxClipCam);
      stopMediaTickers();
      await driver.advance(100);
      pushFrameToEncoder(maxClipCam, driver.now());
      await driver.advance(6000, {stepMs: 1000, housekeeping: true});
      assert.equal(maxClipCam.isSessionActive(), false);
      driver.emitDeviceEvent(maxClipCam, 'person detected', {state: true});
      driver.emitDeviceEvent(maxClipCam, 'person detected', {state: false});
      await driver.advance(6000);
      driver.emitStationEvent('T8030P0000000029', 'database query by date', {
        data: [
          {
            device_sn: maxClipCam.getSerial(),
            storage_path: '/zx/clip_120s.zxvideo',
            cipher_id: 12,
            start_time: new Date(driver.now() - 5000).toISOString(),
          },
        ],
      });
      assert.equal(driver.getBackfillStatus(maxClipCam).queued_clips, 0);

      // 11. Backfill download decoder topology: spawns 1 video + 1 audio ffmpeg child when audio is enabled
      //     (0 audio children when disabled), and stopDecoder() / stop() sends SIGTERM to both and escalates to
      //     SIGKILL after 2s if still alive
      await driver.advance(5000);
      const tDecTopo = driver.now();
      const bfDecStart = driver.spawnedDecoders.length;
      driver.emitDeviceEvent(cam, 'motion detected', {state: true});
      await driver.advance(3000);
      driver.emitDeviceEvent(cam, 'motion detected', {state: false});
      await driver.advance(5000);
      driver.emitStationEvent('T8030P0000000027', 'database query by date', {
        data: [
          {
            device_sn: cam.getSerial(),
            storage_path: '/zx/clip_topology.zxvideo',
            cipher_id: 15,
            start_time: new Date(tDecTopo + 1000).toISOString(),
          },
        ],
      });
      await driver.flush();
      driver.emitDeviceEvent(cam, 'download started');
      driver.pushDecodedFrame(cam, scratch);
      assert.equal(cam.getActiveMode(), 'download');

      const bfSessionDecoders = driver.spawnedDecoders.slice(bfDecStart);
      const bfVideoDecoders = bfSessionDecoders.filter((d) => d.kind === 'p2p-video');
      const bfAudioDecoders = bfSessionDecoders.filter((d) => d.kind === 'p2p-audio');
      assert.equal(bfVideoDecoders.length, 1, 'AT-16: Backfill session must spawn 1 video ffmpeg child');
      assert.equal(bfAudioDecoders.length, 1, 'AT-16: Backfill session must spawn 1 audio ffmpeg child when enabled');

      const bfVideoChild = bfVideoDecoders[0];
      const bfAudioChild = bfAudioDecoders[0];
      bfVideoChild.ignoreSigterm = true;
      bfAudioChild.ignoreSigterm = true;
      stop(cam, 'backfill decoder teardown check', {preemptedByViewer: false, initiator: 'bridge-test'});
      assert.deepEqual(bfVideoChild.signals, ['SIGTERM']);
      assert.deepEqual(bfAudioChild.signals, ['SIGTERM']);
      await driver.advance(1999);
      assert.deepEqual(bfVideoChild.signals, ['SIGTERM']);
      assert.deepEqual(bfAudioChild.signals, ['SIGTERM']);
      await driver.advance(1);
      assert.deepEqual(bfVideoChild.signals, ['SIGTERM', 'SIGKILL']);
      assert.deepEqual(bfAudioChild.signals, ['SIGTERM', 'SIGKILL']);

      driver.dispose();
      await withBridgeConfig(
        'audio: false\ncameras:\n  - serial: SN0000000001\n    mode: backfill\n',
        async ({Camera, createScenarioDriver: createMuteDriver, stopDecoder: stopMuteDecoder, stop: stopMute}) => {
          const muteBfCam = new Camera({
            serial: 'SN0000000058',
            name: 'doorbell_bf_mute',
            mode: 'backfill',
            station_serial: 'SN0000000030',
          });
          const muteDriver = await createMuteDriver(t, [muteBfCam], {now: 400000});
          const tMuteBf = muteDriver.now();
          muteDriver.emitDeviceEvent(muteBfCam, 'motion detected', {state: true});
          await muteDriver.advance(3000);
          muteDriver.emitDeviceEvent(muteBfCam, 'motion detected', {state: false});
          await muteDriver.advance(5000);
          muteDriver.emitStationEvent('SN0000000030', 'database query by date', {
            data: [
              {
                device_sn: muteBfCam.getSerial(),
                storage_path: '/zx/clip_mute_topology.zxvideo',
                cipher_id: 16,
                start_time: new Date(tMuteBf + 1000).toISOString(),
              },
            ],
          });
          await muteDriver.flush();
          muteDriver.emitDeviceEvent(muteBfCam, 'download started');
          muteDriver.pushDecodedFrame(muteBfCam, scratch);
          assert.equal(muteBfCam.getActiveMode(), 'download');

          const muteVideoDecoders = muteDriver.spawnedDecoders.filter((d) => d.kind === 'p2p-video');
          const muteAudioDecoders = muteDriver.spawnedDecoders.filter((d) => d.kind === 'p2p-audio');
          assert.equal(muteVideoDecoders.length, 1);
          assert.equal(
            muteAudioDecoders.length,
            0,
            'AT-16: Backfill session must spawn 0 audio ffmpeg children when audio is disabled'
          );

          const muteVideoChild = muteVideoDecoders[0];
          muteVideoChild.ignoreSigterm = true;
          stopMuteDecoder(muteBfCam);
          assert.deepEqual(muteVideoChild.signals, ['SIGTERM']);
          await muteDriver.advance(2000);
          assert.deepEqual(muteVideoChild.signals, ['SIGTERM', 'SIGKILL']);
          stopMute(muteBfCam, 'mute backfill stop', {preemptedByViewer: false, initiator: 'bridge-test'});
        }
      );
    }
  );
});
