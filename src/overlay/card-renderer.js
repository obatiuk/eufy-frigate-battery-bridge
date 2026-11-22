// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Status card orchestration: paints the asleep, waking, and busy cards and the live-stream corner overlay by
 * handing each camera's layout-bound theme renderer (src/overlay/themes/*) the current status.
 */
'use strict';

const {FRAME, SHORT_KEYFRAME_BURST_MS, CARD_STATUS_TITLES} = require('../config');
const {evaluateTelemetryState} = require('../domain/telemetry');
const {prepareBackgroundCanvas} = require('./yuv-canvas');
const {rendererFor} = require('./themes');

/** @typedef {import("../domain/camera").Camera} Camera */

const DEFAULT_LIVE_OVERLAY_MAX_AGE_MS = 2000;

/**
 * Snapshots everything one render pass needs from a camera: its card context and the prepared sleeping background.
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {Readonly<{
 *   ctx: ReturnType<Camera["prepareCardRenderContext"]>,
 *   background: { baseCanvas: Uint8Array, hasBackground: boolean }
 * }>}
 */
function captureCardScene(cam) {
  const ctx = cam.prepareCardRenderContext();
  return Object.freeze({ctx, background: prepareBackgroundCanvas(ctx.cardConfig, ctx.lastFrame)});
}

/**
 * Paints one titled status card ('Asleep', 'Waking Up...', 'Waiting', ...) over the prepared sleeping background,
 * mutating targetBuf in place when it is a full frame.
 *
 * @param {string} titleText - Card status heading.
 * @param {ReturnType<typeof captureCardScene>} scene - Camera card context and prepared background.
 * @param {Uint8Array|null} targetBuf - Frame buffer to reuse, or null to allocate one.
 * @returns {Uint8Array} Raw YUV420p frame buffer of length FRAME.
 */
function paintStatusCard(titleText, scene, targetBuf) {
  const {ctx, background} = scene;
  const canvas = Buffer.isBuffer(targetBuf) && targetBuf.length === FRAME ? targetBuf : Buffer.allocUnsafe(FRAME);
  canvas.set(background.baseCanvas);
  const renderer = rendererFor(ctx.cardLayout);
  renderer.draw(canvas, {
    visual: evaluateTelemetryState(titleText, ctx.status),
    backdrop: background.hasBackground,
    hud: renderer.needsHud ? ctx.buildHud(titleText) : null,
  });
  return canvas;
}

/**
 * Renders the asleep, waking, and busy status cards for a camera using its Telemetry
 * and StatusCard domain models and a single shared background buffer.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function renderCameraCards(cam) {
  cam.setLazyCardRenderer((titleText, targetBuf) => paintStatusCard(titleText, captureCardScene(cam), targetBuf));
  const scene = captureCardScene(cam);
  const {ctx} = scene;

  cam.commitRenderedCards(
    {
      asleep: paintStatusCard(ctx.asleepTitle, scene, ctx.asleepBuf),
      waking: ctx.wakingBuf ? paintStatusCard(CARD_STATUS_TITLES.WAKING_UP, scene, ctx.wakingBuf) : null,
      busy: ctx.busyBuf ? paintStatusCard(CARD_STATUS_TITLES.WAITING, scene, ctx.busyBuf) : null,
    },
    Date.now(),
    SHORT_KEYFRAME_BURST_MS
  );
}

/**
 * Picks the picture a repainting (dynamic) card is composited onto: the live frame while video is flowing, otherwise
 * the prepared sleeping background.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {Uint8Array} rawFrame - Source YUV420p frame buffer.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {{ canvas: Uint8Array, backdrop: boolean }}
 */
function resolveDynamicBackdrop(cam, rawFrame, now) {
  if (cam.isStreamingLive(now, DEFAULT_LIVE_OVERLAY_MAX_AGE_MS)) {
    return {canvas: rawFrame, backdrop: true};
  }
  const {baseCanvas, hasBackground} = prepareBackgroundCanvas(cam.getCardConfig(), cam.getLastFrameBuffer());
  return {canvas: baseCanvas, backdrop: hasBackground};
}

/**
 * Composites the camera's status card (or diagnostic HUD) onto a copy of a frame
 * when card_show_on_live is enabled, leaving the original raw frame (and cam.lastFrame) untouched.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {Uint8Array} rawFrame - Source YUV420p frame buffer.
 * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
 * @returns {Uint8Array} YUV420p frame buffer with the card overlay applied (or rawFrame if disabled).
 */
function renderLiveFrameWithCard(cam, rawFrame, now = Date.now()) {
  if (!cam.shouldOverlayCardOnLive() && !cam.hasDynamicDebugCard()) {
    return rawFrame;
  }
  const layout = cam.getCardLayout();
  const renderer = rendererFor(layout);
  const base = layout.isDynamic ? resolveDynamicBackdrop(cam, rawFrame, now) : {canvas: rawFrame, backdrop: true};
  const {out, st} = cam.prepareLiveCardOverlay(base.canvas);
  renderer.draw(out, {visual: st, backdrop: base.backdrop, hud: renderer.needsHud ? cam.buildDebugHud(now) : null});
  return out;
}

module.exports = {
  renderCameraCards,
  renderLiveFrameWithCard,
};
