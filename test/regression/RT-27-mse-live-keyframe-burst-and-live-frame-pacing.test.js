/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-27: MSE Live Keyframe Burst, Live Frame Drain Drift & High-FPS RTSP Overflow
 * (docs/regression/RT-27-mse-live-keyframe-burst-and-live-frame-pacing.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {FRAME, LIVE_FPS} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {handleDecodedRtspFrame, buildScaleFilter, buildRtspDecoderArgs} = require('../../src/media/decoder');
const {shouldWriteEncoderFrame, startMediaTickers, stopMediaTickers} = require('../../src/media/encoder');

describe('RT-27: MSE Live Keyframe Burst, Live Frame Drain Drift & High-FPS RTSP Overflow', () => {
  it(
    'RT-27: paces live keyframe bursts at 15 fps for fast MSE attach, drains due liveFrames without ' +
      'drift lag, and caps >15 fps RTSP inputs',
    (t) => {
      // Regression: (1) shouldWriteEncoderFrame ignored inBurst when isLive=true, delaying
      // H.264 -g 15 keyframes up to 7.5s on VFR/night streams when Frigate Grid View attached
      // MSE; (2) handleDecodedRtspFrame/handleDecodedP2pFrame did not flush due frames when
      // buffering into liveFrames, causing 66.67ms (15 fps) streams to drift behind
      // setInterval(67ms) up to 12 frames (800ms lag + head drops); (3) buildRtspDecoderArgs
      // lacked a non-duplicating VFR 15 fps cap for 20-30 fps cameras.
      const burstCam = new Camera(
        {serial: 'T8161T9900000027', name: 'nursery_grid', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '21:00'},
        renderCameraCards
      );
      const t0 = 500000;
      burstCam.getFrames().setLastWriteAt(t0);
      burstCam.getFrames().setFrameNew(false);

      assert.equal(
        shouldWriteEncoderFrame(burstCam, t0 + 10, {isLive: true, stateChanged: false, inBurst: true}),
        false,
        'Live keyframe burst must still block sub-frame duplicate floods 10ms after lastWrite'
      );
      assert.equal(
        shouldWriteEncoderFrame(burstCam, t0 + 67, {isLive: true, stateChanged: false, inBurst: true}),
        true,
        'Live keyframe burst must write at 15 fps cadence (>=62ms) even when frameNew is false ' +
          'so MSE receives an IDR keyframe within 1s'
      );
      assert.equal(
        shouldWriteEncoderFrame(burstCam, t0 + 67, {isLive: true, stateChanged: false, inBurst: false}),
        false,
        'Outside keyframe burst, static/VFR live streams with frameNew=false must remain ' +
          'throttled to heartbeat interval'
      );

      // Continuous 15.00 fps ([67, 66, 67]ms) RTSP decode after a 2-frame Wi-Fi jitter pair must drain on the
      // fractional 66.6667ms video deadline clock instead of accumulating a 12-frame backlog behind setInterval(67ms).
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: t0});
      /** @type {number[]} */
      const encodedFirstBytes = [];
      const mockStdin = {
        writable: true,
        writableNeedDrain: false,
        write(/** @type {Uint8Array} */ buf) {
          encodedFirstBytes.push(buf[0]);
          return true;
        },
      };
      burstCam.attachEncoder({stdin: mockStdin}, t0);
      burstCam.beginSession('rtsp', t0, true);
      const scratch = Buffer.alloc(FRAME, 0x51);
      const sid = burstCam.getSession().getId();

      try {
        t.mock.timers.tick(100);
        startMediaTickers([burstCam]);
        // Frame A and Frame B arrive 2ms apart -> A encodes immediately, B queues in liveFrames (length=1)
        handleDecodedRtspFrame(burstCam, scratch, {now: Date.now(), sessionId: sid});
        t.mock.timers.tick(2);
        scratch.fill(0x52);
        handleDecodedRtspFrame(burstCam, scratch, {now: Date.now(), sessionId: sid});
        assert.deepEqual(encodedFirstBytes, [0x51]);
        assert.equal(burstCam.toStatusSummary(Date.now()).session.queued_live_frames, 1);

        // Steady 15.00 fps frames arrive across 20 fractional intervals -> stepVideoTicker drains each due frame
        const streamStart = t0 + 100;
        for (let i = 1; i <= 20; i++) {
          const targetAt = streamStart + Math.round((i * 1000) / LIVE_FPS);
          t.mock.timers.tick(targetAt - Date.now());
          scratch.fill(0x60 + i);
          handleDecodedRtspFrame(burstCam, scratch, {now: Date.now(), sessionId: sid});
          assert.equal(
            burstCam.toStatusSummary(Date.now()).session.queued_live_frames,
            1,
            'Continuous 15.00 fps RTSP stream must stay at 1 queued frame on fractional 66.67ms ticker without drift'
          );
        }
        assert.equal(encodedFirstBytes.length, 21);
        burstCam.endSession(Date.now() + 100, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      } finally {
        stopMediaTickers();
      }

      // Verify RTSP decoder -vf prepends a non-duplicating select= VFR cap at LIVE_FPS (15 fps) ahead of scale=
      const scale = buildScaleFilter(false);
      const rtspArgs = buildRtspDecoderArgs('rtsp://127.0.0.1:8554/nursery', scale);
      const vfIdx = rtspArgs.indexOf('-vf');
      assert.notEqual(vfIdx, -1);
      const vfVal = rtspArgs[vfIdx + 1];
      assert.equal(
        vfVal.startsWith("select='if(isnan(t),1,") && vfVal.includes('1/' + LIVE_FPS) && vfVal.endsWith(',' + scale),
        true,
        'RTSP decoder -vf must prepend non-duplicating select VFR framerate cap ahead of scale filter'
      );
      assert.equal(
        vfVal.includes('fps='),
        false,
        'RTSP decoder must not use duplicating fps= filter that adds 1-frame lookahead ' +
          'latency and duplicates 10 fps IR night frames'
      );
    }
  );
});
