// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Deterministic status card frame fixtures: renders every card state of one camera and returns a SHA-1 digest of the
 * pixels so renderer refactors can be proven byte-identical without storing 1.4 MB frames.
 */
'use strict';

const crypto = require('node:crypto');
const {mock} = require('node:test');

const {FRAME} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {renderCameraCards, renderLiveFrameWithCard} = require('../../../src/overlay/card-renderer');

const FRAME_W = 1280;
const FRAME_H = 720;
const LUMA_BYTES = FRAME_W * FRAME_H;
const CHROMA_W = FRAME_W / 2;
const CHROMA_ROW_MASK = 0x3f;
const FIXED_NOW_MS = 1_700_000_000_000;
const LIVE_NOW_MS = 1500;
const FIRST_FRAME_AT_MS = 1000;
const STALE_FRAME_AT_MS = -10000;
const BACKFILL_PLAYED_FRAMES = 2;

const ALL_TELEMETRY = Object.freeze({
  battery: true,
  power_source: true,
  wifi: true,
  rssi: true,
  temperature: true,
  last_seen: true,
});

/**
 * Telemetry scenarios: the property bag is applied to the camera (null keeps the camera without any telemetry).
 *
 * @typedef {Readonly<{ telemetry: Record<string, boolean>|null, props: Record<string, unknown>|null }>} CardVariant
 * @type {Readonly<Record<string, CardVariant>>}
 */
const CARD_VARIANTS = Object.freeze({
  unknown: Object.freeze({telemetry: null, props: null}),
  healthy: Object.freeze({
    telemetry: ALL_TELEMETRY,
    props: Object.freeze({battery: 88, chargingStatus: 4, wifiRssi: -61, temperature: 23}),
  }),
  critical: Object.freeze({
    telemetry: ALL_TELEMETRY,
    props: Object.freeze({battery: 4, chargingStatus: 0, wifiRssi: -88, temperature: 46}),
  }),
});

/**
 * Builds a deterministic YUV420p frame with luma and chroma gradients so crystal blur and sprite blending are visible.
 *
 * @returns {Buffer}
 */
function buildBackdropFrame() {
  const frame = Buffer.alloc(FRAME);
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      frame[y * FRAME_W + x] = (x * 3 + y * 5) & 0xff;
    }
  }
  const chromaPlane = LUMA_BYTES / 4;
  for (let y = 0; y < FRAME_H / 2; y++) {
    for (let x = 0; x < CHROMA_W; x++) {
      frame[LUMA_BYTES + y * CHROMA_W + x] = 0x60 + (x & CHROMA_ROW_MASK);
      frame[LUMA_BYTES + chromaPlane + y * CHROMA_W + x] = 0xa0 - (y & CHROMA_ROW_MASK);
    }
  }
  return frame;
}

/**
 * Renders the asleep, waking, busy, idle-overlay, live, and backfill frames of one camera and digests them in order.
 *
 * @param {string} theme - card_theme value.
 * @param {string} position - card_position value.
 * @param {string} variantName - Key of CARD_VARIANTS.
 * @returns {string} Hex SHA-1 of all rendered frames.
 */
function digestCardFrames(theme, position, variantName) {
  const variant = CARD_VARIANTS[variantName];
  const backdrop = buildBackdropFrame();
  /** @type {Record<string, unknown>} */
  const rawCfg = {serial: 'T8161T0000000000', card_theme: theme, card_position: position};
  if (variant.telemetry) {
    rawCfg.telemetry = variant.telemetry;
  }
  const clock = mock.method(Date, 'now', () => FIXED_NOW_MS);
  try {
    const cam = new Camera(rawCfg, {frame: backdrop, lastSeen: '14:30'}, renderCameraCards);
    if (variant.props) {
      cam.applyTelemetryProperties(variant.props, false, FIXED_NOW_MS);
    }
    cam.getSession().setActive(true);
    cam.selectEncoderFrame(FIXED_NOW_MS);
    cam.getSession().setActive(false);
    renderCameraCards(cam);

    const wakingBuf = /** @type {Uint8Array} */ (cam.prepareCardRenderContext().wakingBuf);
    const digest = crypto.createHash('sha1');
    digest.update(cam.getAsleepCardBuffer());
    digest.update(wakingBuf);
    digest.update(/** @type {Uint8Array} */ (cam.getBusyCardBuffer()));
    digest.update(renderLiveFrameWithCard(cam, backdrop, LIVE_NOW_MS));

    cam.getSession().setActive(true);
    cam.getSession().setMode('p2p');
    cam.getSession().setFirstFrameAt(FIRST_FRAME_AT_MS);
    cam.getSession().setGotVideo(true);
    digest.update(renderLiveFrameWithCard(cam, backdrop, LIVE_NOW_MS));

    cam.getSession().setMode('download');
    for (let i = 0; i < BACKFILL_PLAYED_FRAMES; i++) {
      cam.getBackfill().getPlayback().getBufferedFrames().push(backdrop);
      cam.getFrames().setFrameNew(false);
      cam.getFrames().setLastWriteAt(STALE_FRAME_AT_MS);
      cam.consumeNextDownloadFrame(STALE_FRAME_AT_MS, 0);
    }
    cam.getSession().setLastVideoAt(0);
    digest.update(renderLiveFrameWithCard(cam, backdrop, LIVE_NOW_MS));
    return digest.digest('hex');
  } finally {
    clock.mock.restore();
  }
}

module.exports = {CARD_VARIANTS, digestCardFrames};
