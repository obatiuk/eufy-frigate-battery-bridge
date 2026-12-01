// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-05`: `"rtsp"`, `"p2p"`, and `"auto"` Modes - Motion Wakes, Direct `rtsp_url`
 * Probes & Stream Adoption (docs/acceptance/AT-05.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-05.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {createScenarioDriver, withBridgeConfig} = require('../helpers/scenario-driver');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {stop} = require('../../src/services/stream-orchestrator');

describe('Locked Acceptance Criterion AT-05 (docs/acceptance/AT-05.md)', () => {
  it(
    'AT-05: "rtsp", "p2p", and "auto" modes wake on configured trigger events and adopt external ' +
      '"rtsp livestream started" (as RTSP) and "livestream started" (as P2P) while IDLE outside the 3s ' +
      'post-sleep guard',
    async (t) => {
      const storageRtsp = new Camera({
        serial: 'T8161T0000000005',
        name: 'storage',
        mode: 'rtsp',
        station_serial: 'T8030P0000000001',
      });
      const autoRtsp = new Camera({
        serial: 'T8161T0000000055',
        name: 'driveway_auto',
        mode: 'auto',
        station_serial: 'T8030P0000000001',
      });
      const porchP2p = new Camera({
        serial: 'T8214T0000000056',
        name: 'porch_p2p',
        mode: 'p2p',
        station_serial: 'T8030P0000000001',
      });
      const directCam = new Camera(
        {
          name: 'baby_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/baby_cam',
        },
        {frame: Buffer.alloc(1382400, 0x30), lastSeen: '12:00'},
        renderCameraCards
      );
      const driver = await createScenarioDriver(t, [storageRtsp, autoRtsp, porchP2p, directCam], {now: 100000});

      await driver.givenDeviceProperties(
        storageRtsp,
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
        autoRtsp,
        {
          stationSerialNumber: {value: 'T8030P0000000001'},
          rtspStream: {value: true},
          rtspStreamUrl: {value: 'rtsp://127.0.0.1:8554/driveway_auto'},
          battery: {value: 90},
          state: {value: 1},
        },
        false
      );
      driver.clearCaptures();

      // 1. While IDLE (outside 3s post-sleep guard), external "rtsp livestream started" on "rtsp" and
      //    RTSP-capable "auto" cameras is adopted as an active RTSP stream
      driver.emitDeviceEvent(storageRtsp, 'rtsp livestream started');
      assert.equal(
        storageRtsp.getStoredSessionState(),
        'waking_rtsp',
        'AT-05: mode="rtsp" camera must adopt external "rtsp livestream started" while IDLE'
      );
      assert.equal(storageRtsp.getActiveMode(), 'rtsp');
      assert.equal(storageRtsp.getWakeInitiator(), 'eufy-ws');
      assert.equal(storageRtsp.isEventActive(), true);
      stop(storageRtsp, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(5000);

      driver.emitDeviceEvent(autoRtsp, 'rtsp livestream started');
      assert.equal(
        autoRtsp.getStoredSessionState(),
        'waking_rtsp',
        'AT-05: RTSP-capable mode="auto" camera must adopt external "rtsp livestream started" as RTSP while IDLE'
      );
      assert.equal(autoRtsp.getActiveMode(), 'rtsp');
      stop(autoRtsp, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(5000);

      // 2. While IDLE (outside 3s guard), external "livestream started" (P2P from Eufy app / HA start_p2p_stream)
      //    is adopted as a live P2P session on both "p2p" and "rtsp" cameras
      driver.emitDeviceEvent(porchP2p, 'livestream started');
      assert.equal(
        porchP2p.getStoredSessionState(),
        'waking_p2p',
        'AT-05: mode="p2p" camera must adopt external "livestream started" as P2P while IDLE'
      );
      assert.equal(porchP2p.getActiveMode(), 'p2p');
      assert.equal(porchP2p.getWakeInitiator(), 'eufy-ws');
      stop(porchP2p, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(5000);

      driver.emitDeviceEvent(storageRtsp, 'livestream started');
      assert.equal(
        storageRtsp.getStoredSessionState(),
        'waking_p2p',
        'AT-05: mode="rtsp" camera must adopt external P2P "livestream started" as P2P matching event protocol'
      );
      assert.equal(storageRtsp.getActiveMode(), 'p2p');
      stop(storageRtsp, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});
      await driver.advance(5000);
      driver.clearCaptures();

      // 3. Configured trigger event wakes live RTSP with eventActive=true
      driver.emitDeviceEvent(storageRtsp, 'person detected', {state: true});
      await driver.flush();
      assert.equal(storageRtsp.getStoredSessionState(), 'waking_rtsp');
      assert.equal(storageRtsp.getActiveMode(), 'rtsp');
      assert.equal(storageRtsp.isEventActive(), true);
      assert.equal(driver.sentCommands.includes('device.start_rtsp_livestream'), true);
      stop(storageRtsp, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});

      // 4. Direct rtsp_url camera pulls RTSP without querying eufy-security-ws, keeps sleeping card during
      //    passive 5s probes until Frame 0 decodes, and distinguishes 404 standby (Asleep) from connection
      //    error (Disconnected)
      assert.equal(directCam.getConfiguredMode(), 'rtsp');
      assert.equal(directCam.isRtspDirect(), true);
      driver.disconnectWs();
      assert.equal(storageRtsp.hasServiceDisruption(), true);
      assert.equal(directCam.hasServiceDisruption(), false);
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      const directProbeStatus = driver.getCameraStatus(directCam);
      assert.equal(directCam.isSessionActive(), true);
      assert.equal(directProbeStatus.passive_probe, true);
      assert.equal(
        driver.getSelectedFrame(directCam).frame,
        directCam.getAsleepCardBuffer(),
        'AT-05: Background direct rtsp_url probe must keep sleeping card displayed before Frame 0 decodes'
      );
      driver.failRtspProbe(directCam, 'Connection refused');
      assert.equal(directCam.hasServiceDisruption(), true);
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getCameraStatus(directCam).status, 'disconnected');
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.failRtspProbe(directCam, 'Server returned 404 Not Found');
      assert.equal(directCam.hasServiceDisruption(), false);
      assert.equal(driver.getCameraStatus(directCam).status, 'asleep');
      stop(directCam, 'test stop', {preemptedByViewer: false, initiator: 'bridge-test'});

      // 5. P2P live decoder process topology: spawns 1 video + 1 audio ffmpeg child when audio is enabled
      //    (0 audio children when disabled), and stopDecoder() / stop() sends SIGTERM to both and escalates to
      //    SIGKILL after 2s if still alive
      await driver.reconnectWs();
      await driver.advance(5000);
      const p2pDecStart = driver.spawnedDecoders.length;
      driver.emitDeviceEvent(porchP2p, 'motion detected', {state: true});
      await driver.flush();
      driver.emitDeviceEvent(porchP2p, 'livestream started');
      driver.pushDecodedFrame(porchP2p, 0x52);
      assert.equal(porchP2p.getActiveMode(), 'p2p');

      const p2pSessionDecoders = driver.spawnedDecoders.slice(p2pDecStart);
      const p2pVideoDecoders = p2pSessionDecoders.filter((d) => d.kind === 'p2p-video');
      const p2pAudioDecoders = p2pSessionDecoders.filter((d) => d.kind === 'p2p-audio');
      assert.equal(p2pVideoDecoders.length, 1, 'AT-05: P2P live session must spawn 1 video ffmpeg child');
      assert.equal(p2pAudioDecoders.length, 1, 'AT-05: P2P live session must spawn 1 audio ffmpeg child when enabled');

      const liveVideoChild = p2pVideoDecoders[0];
      const liveAudioChild = p2pAudioDecoders[0];
      liveVideoChild.ignoreSigterm = true;
      liveAudioChild.ignoreSigterm = true;
      stop(porchP2p, 'p2p live teardown check', {preemptedByViewer: false, initiator: 'bridge-test'});
      assert.deepEqual(liveVideoChild.signals, ['SIGTERM']);
      assert.deepEqual(liveAudioChild.signals, ['SIGTERM']);
      await driver.advance(1999);
      assert.deepEqual(liveVideoChild.signals, ['SIGTERM']);
      assert.deepEqual(liveAudioChild.signals, ['SIGTERM']);
      await driver.advance(1);
      assert.deepEqual(liveVideoChild.signals, ['SIGTERM', 'SIGKILL']);
      assert.deepEqual(liveAudioChild.signals, ['SIGTERM', 'SIGKILL']);

      driver.dispose();
      await withBridgeConfig(
        'audio: false\ncameras:\n  - serial: SN0000000001\n    mode: p2p\n',
        async ({Camera, createScenarioDriver: createMuteDriver, stopDecoder: stopMuteDecoder, stop: stopMute}) => {
          const muteP2p = new Camera({
            serial: 'SN0000000057',
            name: 'porch_p2p_mute',
            mode: 'p2p',
            station_serial: 'SN0000000001',
          });
          const muteDriver = await createMuteDriver(t, [muteP2p], {now: 300000});
          muteDriver.emitDeviceEvent(muteP2p, 'motion detected', {state: true});
          await muteDriver.flush();
          muteDriver.emitDeviceEvent(muteP2p, 'livestream started');
          muteDriver.pushDecodedFrame(muteP2p, 0x54);
          assert.equal(muteP2p.getActiveMode(), 'p2p');

          const muteVideoDecoders = muteDriver.spawnedDecoders.filter((d) => d.kind === 'p2p-video');
          const muteAudioDecoders = muteDriver.spawnedDecoders.filter((d) => d.kind === 'p2p-audio');
          assert.equal(muteVideoDecoders.length, 1);
          assert.equal(
            muteAudioDecoders.length,
            0,
            'AT-05: P2P live session must spawn 0 audio ffmpeg children when audio is disabled'
          );

          const muteVideoChild = muteVideoDecoders[0];
          muteVideoChild.ignoreSigterm = true;
          stopMuteDecoder(muteP2p);
          assert.deepEqual(muteVideoChild.signals, ['SIGTERM']);
          await muteDriver.advance(2000);
          assert.deepEqual(muteVideoChild.signals, ['SIGTERM', 'SIGKILL']);
          stopMute(muteP2p, 'mute p2p stop', {preemptedByViewer: false, initiator: 'bridge-test'});
        }
      );
    }
  );
});
