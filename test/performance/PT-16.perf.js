// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-16: Rendered frame SHA-1 visual digest per theme.
 */
'use strict';

const crypto = require('node:crypto');
const {BASE_NOW_MS, LIVE_TICK_MS, IDLE_TICK_MS, createBackdropFrame, createIdleCamera} = require('./harness/fixtures');

const DIGEST_THEMES = Object.freeze(['minimal', 'glance', 'pebbles', 'hud', 'none']);
const DIGEST_WAKE_OFFSET_MS = 1_000;
const DIGEST_STOP_OFFSET_MS = 1_200;
const DIGEST_IDLE_OFFSET_MS = 6_000;
const DIGEST_LIVE_OFFSET_MS = 8_000;
const DIGEST_LIVE_FRAME_OFFSET_MS = 8_500;
const DIGEST_BF_START_OFFSET_MS = 12_000;
const DIGEST_BF_RENDER_OFFSET_MS = 12_500;
const DIGEST_HOLD_MS = 30_000;
const DIGEST_CLIP_MS = 15_000;
const DIGEST_MOTION_PRIORITY = 10;
const DIGEST_BURST_STEP_MS = 10;

/** @type {import('./harness/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-16',
  title: 'Rendered frame SHA-1 visual digest per theme',
  group: 'digest',
  kind: 'digest',
  warmup: 0,
  iterations: 1,
  computeDigests: () => {
    const {renderCameraCards, renderLiveFrameWithCard} = require('../../src/overlay/card-renderer');
    const {handleDecodedP2pFrame} = require('../../src/media/decoder');
    const {pushFrameToEncoder} = require('../../src/media/encoder');

    const backdropFrame = createBackdropFrame();
    const origDateNow = Date.now;
    let pinnedNow = BASE_NOW_MS;
    Date.now = () => pinnedNow;

    try {
      /** @type {Record<string, string>} */
      const digests = {};
      for (let idx = 0; idx < DIGEST_THEMES.length; idx++) {
        const theme = DIGEST_THEMES[idx];
        pinnedNow = BASE_NOW_MS;
        const {cam} = createIdleCamera({
          theme,
          serial: 'SN000000090' + String(idx + 1),
          name: 'digest_' + theme,
          mode: 'backfill',
          backdropFrame,
          now: BASE_NOW_MS,
          attachEncoder: true,
        });

        const hash = crypto.createHash('sha1');
        renderCameraCards(cam);
        hash.update(cam.getAsleepCardBuffer());

        const wakeAt = BASE_NOW_MS + DIGEST_WAKE_OFFSET_MS;
        pinnedNow = wakeAt;
        cam.beginSession('p2p', wakeAt, false);
        hash.update(cam.selectEncoderFrame(wakeAt).frame);
        cam.terminateSession(BASE_NOW_MS + DIGEST_STOP_OFFSET_MS, 'digest waking probe');
        cam.clearP2pStopInFlight();

        const idleAt = BASE_NOW_MS + DIGEST_IDLE_OFFSET_MS;
        pinnedNow = idleAt;
        cam.advanceSessionCooldown(idleAt);
        cam.queueEventBackfill(idleAt, {
          eventName: 'motion detected',
          reason: 'motion detected',
          evPriority: DIGEST_MOTION_PRIORITY,
          recordingActive: true,
        });
        hash.update(cam.selectEncoderFrame(idleAt).frame);
        cam.clearPendingBackfill();
        hash.update(renderLiveFrameWithCard(cam, backdropFrame, idleAt));

        const liveStartAt = BASE_NOW_MS + DIGEST_LIVE_OFFSET_MS;
        const liveRenderAt = BASE_NOW_MS + DIGEST_LIVE_FRAME_OFFSET_MS;
        pinnedNow = liveStartAt;
        cam.beginSession('p2p', liveStartAt, true);
        cam.applyMotionTrigger(liveStartAt, {reason: 'motion detected', ms: DIGEST_HOLD_MS});
        cam.markP2pVideoPacketReceived(liveStartAt);
        handleDecodedP2pFrame(cam, backdropFrame, liveStartAt);
        pinnedNow = liveRenderAt;
        hash.update(renderLiveFrameWithCard(cam, backdropFrame, liveRenderAt));
        cam.terminateSession(liveRenderAt + IDLE_TICK_MS, 'digest live done');
        cam.clearP2pStopInFlight();

        const bfStartAt = BASE_NOW_MS + DIGEST_BF_START_OFFSET_MS;
        const bfRenderAt = BASE_NOW_MS + DIGEST_BF_RENDER_OFFSET_MS;
        pinnedNow = bfStartAt;
        cam.advanceSessionCooldown(bfStartAt);
        cam.beginBackfillDownload(
          {
            storagePath: '/media/mmcblk0p1/video/20261128/digest.zxvideo',
            cipherId: 1,
            clipMs: DIGEST_CLIP_MS,
            event: 'motion detected',
            personName: '',
            reason: 'motion detected',
          },
          bfStartAt
        );
        cam.markP2pVideoPacketReceived(bfStartAt);
        handleDecodedP2pFrame(cam, backdropFrame, bfStartAt);
        handleDecodedP2pFrame(cam, backdropFrame, bfStartAt + DIGEST_BURST_STEP_MS);
        handleDecodedP2pFrame(cam, backdropFrame, bfStartAt + DIGEST_BURST_STEP_MS * 2);
        pushFrameToEncoder(cam, bfStartAt + LIVE_TICK_MS);
        pushFrameToEncoder(cam, bfStartAt + LIVE_TICK_MS * 2);
        pinnedNow = bfRenderAt;
        hash.update(renderLiveFrameWithCard(cam, backdropFrame, bfRenderAt));

        digests[theme] = hash.digest('hex');
      }
      return Object.freeze(digests);
    } finally {
      Date.now = origDateNow;
    }
  },
});

module.exports = {SCENARIO};
