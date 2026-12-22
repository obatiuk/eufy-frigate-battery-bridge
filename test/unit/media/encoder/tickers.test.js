// Verify: Fractional video and 64ms PCM audio deadline clocks in src/media/encoder/tickers.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for fractional video and 64ms PCM audio deadline clocks (src/media/encoder/tickers.js).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {FRAME} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {handleDecodedRtspFrame} = require('../../../../src/media/decoder');
const {pushFrameToEncoder} = require('../../../../src/media/encoder/frame-pump');
const {configureEncoderHooks, startEncoder, stopEncoder} = require('../../../../src/media/encoder/supervisor');
const {startMediaTickers, stopMediaTickers} = require('../../../../src/media/encoder/tickers');

afterEach(() => {
  stopMediaTickers();
  configureEncoderHooks({spawn: null, isShuttingDown: () => false});
});

describe('Encoder Media Tickers (src/media/encoder/tickers.js)', () => {
  it(
    'paces fractional 66.6667ms video and 64ms audio deadline clocks with bidirectional jump reset ' + 'and clean stop',
    (t) => {
      // Verify: startMediaTickers steps video deadlines by 1000/LIVE_FPS (150 live / 50 idle writes per 10s without
      // 33ms liveCatchupTimer) and audio deadlines by 64ms with bidirectional >2x jump resets and clean stop.
      t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 50_000});
      const liveCam = new Camera(
        {serial: 'SN0000000658', name: 'deadline_live_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );
      const idleCam = new Camera(
        {serial: 'SN0000000657', name: 'deadline_idle_cam', mode: 'rtsp', card_show_on_live: false},
        {frame: Buffer.alloc(FRAME, 0x21), lastSeen: '12:00'},
        renderCameraCards
      );
      let liveWrites = 0;
      let idleWrites = 0;
      let audioWrites = 0;
      const liveStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          liveWrites++;
          return true;
        },
      };
      const idleStdin = {
        writable: true,
        writableNeedDrain: false,
        write() {
          idleWrites++;
          return true;
        },
      };
      const audioPipe = {
        writable: true,
        writableNeedDrain: false,
        write() {
          audioWrites++;
          return true;
        },
      };
      liveCam.attachEncoder({stdin: liveStdin, stdio: [liveStdin, null, null, audioPipe]}, 50_000);
      idleCam.attachEncoder({stdin: idleStdin, stdio: [idleStdin, null, null, null]}, 50_000);
      pushFrameToEncoder(idleCam, 50_000);
      idleWrites = 0;
      idleCam.getFrames().configureSessionBurst(true, 50_000);
      idleCam.getFrames().setLastWriteAt(50_000);
      liveCam.beginRtspWakeSession(50_000);
      liveCam.applyMotionTrigger(50_000, {reason: 'motion detected', ms: 60_000});

      startMediaTickers([liveCam, idleCam]);

      // Deliver a 6-frame TCP burst within 5ms: Frame 0 encodes immediately; Frames 1..5 queue without 33ms mid-tick
      const sample = Buffer.alloc(FRAME, 0x41);
      for (let i = 0; i < 6; i++) {
        sample[0] = 0x41 + i;
        handleDecodedRtspFrame(liveCam, sample, 50_000 + i);
      }
      assert.equal(liveWrites, 1, 'Frame 0 encodes immediately on burst arrival');
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 5, 'Frames 1..5 queue in liveFrames');

      // At +33ms: retired liveCatchupTimer must NOT fire mid-tick
      t.mock.timers.tick(33);
      assert.equal(liveWrites, 1, 'Retired 33ms liveCatchupTimer must not drain burst frames mid-tick');
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 5);

      // At +67ms (50_067): first video deadline drains 1 frame; 64ms audio deadline wrote 1 chunk
      t.mock.timers.tick(34);
      assert.equal(liveWrites, 2);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 4);
      assert.equal(audioWrites, 1);

      // Next two fractional steps (+66ms -> 50_133, +67ms -> 50_200) hit exact 200ms 5 fps idle boundary
      t.mock.timers.tick(66);
      assert.equal(liveWrites, 3);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 3);
      assert.equal(audioWrites, 2);
      assert.equal(idleWrites, 0);

      t.mock.timers.tick(67);
      assert.equal(liveWrites, 4);
      assert.equal(liveCam.getFrames().getBufferedLiveFrameCount(), 2);
      assert.equal(idleWrites, 1, '3 fractional video steps (67+66+67 = 200ms) must hit exact 5 fps idle boundary');

      // Drain remaining 2 burst frames and advance past 1.5s startup burst to measure 10s steady 50 / 150 frame counts
      t.mock.timers.tick(1800);
      const idleBefore10s = idleWrites;
      const liveBefore10s = liveWrites;
      const windowStart = Date.now();
      for (let i = 1; i <= 150; i++) {
        sample[0] = 0x50 + (i & 0x1f);
        handleDecodedRtspFrame(liveCam, sample, Date.now());
        const targetAt = windowStart + Math.round((i * 10_000) / 150);
        t.mock.timers.tick(targetAt - Date.now());
      }
      assert.equal(idleWrites - idleBefore10s, 50, 'Fractional video clock must write exact 50 idle frames over 10s');
      assert.equal(liveWrites - liveBefore10s, 150, 'Fractional video clock must write exact 150 live frames over 10s');

      // Sub-128ms audio slip (+80ms <= 2 * 64ms on CLOCK_REALTIME) catches up early instead of resetting deadline
      let wallOffsetMs = 0;
      const mockedDateNow = Date.now;
      Date.now = () => mockedDateNow() + wallOffsetMs;
      try {
        const audioBeforeSlip = audioWrites;
        wallOffsetMs = 80;
        t.mock.timers.tick(64);
        const afterSlipTick = audioWrites;
        assert.equal(afterSlipTick >= audioBeforeSlip + 1, true);
        t.mock.timers.tick(20);
        assert.equal(audioWrites, afterSlipTick + 1, 'Sub-128ms audio lag must schedule early catch-up (< 64ms)');

        // Forward (> +2x) and backward (< -2x) wallclock jumps reset deadlines cleanly without bursts or 500ms hangs
        wallOffsetMs += 500;
        t.mock.timers.tick(67);
        const audioAfterFwdJump = audioWrites;
        t.mock.timers.tick(10);
        assert.equal(audioWrites, audioAfterFwdJump, '>128ms forward clock jump must reset nextAudioDeadlineAt');

        wallOffsetMs -= 1000;
        t.mock.timers.tick(67);
        const audioAfterBackJump = audioWrites;
        t.mock.timers.tick(64);
        assert.equal(
          audioWrites,
          audioAfterBackJump + 1,
          '<-128ms backward clock jump must reset without stalling 500ms'
        );
      } finally {
        Date.now = mockedDateNow;
      }

      stopMediaTickers();
      stopMediaTickers();
      const liveAtStop = liveWrites;
      const audioAtStop = audioWrites;
      t.mock.timers.tick(500);
      assert.equal(liveWrites, liveAtStop, 'stopMediaTickers must cancel stepVideoTicker');
      assert.equal(audioWrites, audioAtStop, 'stopMediaTickers must cancel stepAudioTicker');
    }
  );

  it('clears active encoder post-drain wakeup timers when stopMediaTickers is called', (t) => {
    // Verify: stopMediaTickers cancels pending backfill post-drain timers registered via activeDrainTimers.
    t.mock.timers.enable({apis: ['Date', 'setTimeout', 'setInterval'], now: 75_000});
    const {EventEmitter} = require('node:events');
    const cam = new Camera(
      {serial: 'SN0000000662', name: 'ticker_drain_stop_cam', mode: 'backfill', card_show_on_live: false},
      {frame: Buffer.alloc(FRAME, 0x11), lastSeen: '12:00'},
      renderCameraCards
    );
    let written = 0;
    let bpNext = false;
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      writableNeedDrain: false,
      write() {
        written++;
        if (bpNext) {
          bpNext = false;
          this.writableNeedDrain = true;
          return false;
        }
        return true;
      },
    });
    configureEncoderHooks({
      isShuttingDown: () => false,
      spawn: /** @type {typeof import('node:child_process').spawn} */ (
        /** @type {unknown} */ (
          () =>
            Object.assign(new EventEmitter(), {
              pid: 45126,
              stdin,
              stderr: new EventEmitter(),
              stdio: [stdin, null, null, null],
              kill() {},
            })
        )
      ),
    });
    startEncoder(cam);
    t.mock.timers.tick(100);
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/ticker_drain_stop.zxvideo',
        cipherId: 1,
        clipMs: Date.now() - 5000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      Date.now()
    );
    cam.markP2pVideoPacketReceived(Date.now(), 15);
    bpNext = true;
    const bf0 = Buffer.alloc(FRAME, 0x71);
    const bf1 = Buffer.alloc(FRAME, 0x72);
    cam.recordDecodedFrame(bf0, bf0, {now: Date.now(), lastSeenHm: '12:00'});
    pushFrameToEncoder(cam, Date.now());
    const afterBf0 = written;
    cam.bufferDownloadFrame(bf1, 100);
    t.mock.timers.tick(2);
    stdin.writableNeedDrain = false;
    stdin.emit('drain');
    stopMediaTickers();
    t.mock.timers.tick(100);
    assert.equal(written, afterBf0, 'stopMediaTickers must cancel armed drain timers');
    stopEncoder(cam);
  });
});
