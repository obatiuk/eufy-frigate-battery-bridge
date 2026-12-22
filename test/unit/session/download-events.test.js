// Verify: HomeBase backfill download start and video/audio packet handlers in src/session/download-events.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase backfill download start and video/audio packet handlers
 * (src/session/download-events.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {Camera} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {flushAsync} = require('../../helpers/async');
const {
  handleDownloadVideoData,
  handleDownloadAudioData,
  handleDownloadStarted,
} = require('../../../src/session/download-events');
const {onEvent} = require('../../../src/session/event-router');
const orchestrator = require('../../../src/session');

describe('Eufy Backfill Download Event Handlers (src/session/download-events.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('cancels stale download started events outside DOWNLOAD mode and marks active downloads ready', async (t) => {
    // Verify: stale 'download started' cancels download when not in DOWNLOAD mode, tolerates a null recordingSource,
    // and marks P2P stream ready when an active DOWNLOAD session is running.
    const t0 = 1_900_000_000_000;
    t.mock.timers.enable({apis: ['Date'], now: t0});

    const cam = new Camera({
      serial: 'SN0000000978',
      name: 'guard_download_cam',
      mode: 'p2p',
      station_serial: 'HB0000000978',
      startup_snapshot: false,
    });
    const bySerial = new Map([[cam.getSerial(), cam]]);
    let cancelDownloadCalls = 0;

    orchestrator.initOrchestrator([cam], bySerial, () => false, buildRealSessionPorts());
    assert.doesNotThrow(() => handleDownloadStarted(cam));

    orchestrator.configureOrchestratorPorts({
      recordingSource: {
        queryRecordings: async () => ({ok: true}),
        startDownload: async () => ({ok: true}),
        cancelDownload: async () => {
          cancelDownloadCalls += 1;
          return {ok: true};
        },
      },
    });

    onEvent({source: 'device', event: 'download started', serialNumber: cam.getSerial()});
    await flushAsync(4);
    assert.equal(cancelDownloadCalls, 1);

    cam.beginBackfillDownload(
      {
        storagePath: '/zx/active_dl.zxvideo',
        cipherId: 1,
        clipMs: t0,
        event: 'motion detected',
        personName: '',
        reason: 'motion detected',
      },
      t0 + 1000
    );
    t.mock.timers.setTime(t0 + 1500);
    onEvent({source: 'device', event: 'download started', serialNumber: cam.getSerial()});
    await flushAsync(4);
    assert.equal(cancelDownloadCalls, 1);
    assert.equal(cam.getSession().isP2pReady(), true);

    cam.endSession(t0 + 2000, {hadVideo: false, closedMode: 'download'});
  });

  it('routes download video/audio packet events through ports.media once with exact arguments', (t) => {
    // Verify: download packet handlers invoke getMedia().onVideo and getMedia().onAudio once with (cam, event) only
    // in DOWNLOAD mode and do not invoke src/media/decoder exports directly.
    const t0 = 1_920_000_000_000;
    const decoderMod = require('../../../src/media/decoder');
    const realOnVideoSpy = t.mock.method(decoderMod, 'onVideo', () => {});
    const realOnAudioSpy = t.mock.method(decoderMod, 'onAudio', () => {});
    const downloadEventsPath = require.resolve('../../../src/session/download-events');
    const eventRouterPath = require.resolve('../../../src/session/event-router');
    const realPorts = buildRealSessionPorts();

    const dlCam = new Camera({
      serial: 'SN0000000982',
      name: 'pkt_port_dl_cam',
      mode: 'backfill',
      station_serial: 'HB0000000981',
      startup_snapshot: false,
    });
    const cams = [dlCam];
    const bySerial = new Map([[dlCam.getSerial(), dlCam]]);

    /** @type {Array<{ cam: Camera, event: unknown, argCount: number }>} */
    const videoCalls = [];
    /** @type {Array<{ cam: Camera, event: unknown, argCount: number }>} */
    const audioCalls = [];
    const fakeMedia = Object.freeze({
      ...realPorts.media,
      onVideo: function fakeOnVideo(/** @type {Camera} */ cam, /** @type {unknown} */ ev) {
        videoCalls.push({cam, event: ev, argCount: arguments.length});
      },
      onAudio: function fakeOnAudio(/** @type {Camera} */ cam, /** @type {unknown} */ ev) {
        audioCalls.push({cam, event: ev, argCount: arguments.length});
      },
    });

    const dlVideoEvent = {
      source: 'device',
      event: 'download video data',
      serialNumber: dlCam.getSerial(),
      buffer: {data: [0, 0, 0, 1, 0x41]},
      metadata: {videoCodec: 'H264', videoFPS: 15, videoWidth: 1280, videoHeight: 720},
    };
    const dlAudioEvent = {
      source: 'device',
      event: 'download audio data',
      serialNumber: dlCam.getSerial(),
      buffer: {data: [0xff, 0xf1]},
      metadata: {audioCodec: 'AAC'},
    };

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false, {
        media: fakeMedia,
        frigate: realPorts.frigate,
      });
      handleDownloadVideoData(dlCam, dlVideoEvent);
      handleDownloadAudioData(dlCam, dlAudioEvent);
      assert.equal(videoCalls.length, 0);
      assert.equal(audioCalls.length, 0);

      dlCam.beginBackfillDownload(
        {
          storagePath: '/zx/pkt.zxvideo',
          cipherId: 1,
          clipMs: t0,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        t0
      );

      withModuleStubs(
        {},
        () => {
          const freshRouter = /** @type {typeof import('../../../src/session/event-router')} */ (
            require('../../../src/session/event-router')
          );
          orchestrator.initOrchestrator(cams, bySerial, () => false, {
            media: fakeMedia,
            frigate: realPorts.frigate,
          });

          freshRouter.onEvent(dlVideoEvent);
          assert.equal(videoCalls.length, 1);
          assert.equal(videoCalls[0].cam, dlCam);
          assert.equal(videoCalls[0].event, dlVideoEvent);
          assert.equal(videoCalls[0].argCount, 2);

          freshRouter.onEvent(dlAudioEvent);
          assert.equal(audioCalls.length, 1);
          assert.equal(audioCalls[0].cam, dlCam);
          assert.equal(audioCalls[0].event, dlAudioEvent);
          assert.equal(audioCalls[0].argCount, 2);
        },
        {unload: [downloadEventsPath, eventRouterPath]}
      );

      assert.equal(realOnVideoSpy.mock.callCount(), 0);
      assert.equal(realOnAudioSpy.mock.callCount(), 0);
    } finally {
      if (dlCam.isSessionActive()) {
        dlCam.endSession(t0 + 1000, {hadVideo: false, closedMode: 'download'});
      }
    }
  });
});
