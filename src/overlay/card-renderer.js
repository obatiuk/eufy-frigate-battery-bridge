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

const {FRAME, SHORT_KEYFRAME_BURST_MS, CARD_STATUS_TITLES, SLEEP_SCREENS} = require('../config');
const {evaluateTelemetryState} = require('../domain/telemetry');
const {prepareBackgroundCanvas} = require('./yuv-canvas');
const {rendererFor} = require('./themes');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("../domain/telemetry-visuals").EvaluatedTelemetryVisualState} EvaluatedTelemetryVisualState */
/** @typedef {import("../domain/camera/debug-hud").DebugHudModel} DebugHudModel */
/** @typedef {import("./themes").CardStatus} CardStatus */

const DEFAULT_LIVE_OVERLAY_MAX_AGE_MS = 2000;
const SOLID_BLACK_BACKDROP = Object.freeze({screen: SLEEP_SCREENS.BLACK});
const SOLID_SLATE_BACKDROP = Object.freeze({screen: SLEEP_SCREENS.SLATE});
/** @type {WeakMap<EvaluatedTelemetryVisualState, Readonly<CardStatus>>} */
const liveCardStatusByVisual = new WeakMap();
/** @type {{ canvas: Uint8Array|null, backdrop: boolean, sleepingSource: object|null }} */
const dynamicBackdropScratch = {canvas: null, backdrop: true, sleepingSource: null};
/**
 * @type {{
 *   visual: EvaluatedTelemetryVisualState|null,
 *   backdrop: boolean,
 *   hud: DebugHudModel|null,
 *   sleepingSource: object|null
 * }}
 */
const dynamicHudStatusScratch = {visual: null, backdrop: true, hud: null, sleepingSource: null};

/**
 * Resolves the stable cache identity for a sleeping card background (the snapshot Buffer or solid screen sentinel).
 *
 * @param {{ sleepScreen: string }} cardCfg - Resolved card configuration.
 * @param {Uint8Array|null} lastFrame - Cached camera snapshot buffer, if any.
 * @param {boolean} hasBackground - Whether lastFrame is rendered as a snapshot backdrop.
 * @returns {object}
 */
function resolveSleepingSource(cardCfg, lastFrame, hasBackground) {
  if (hasBackground && lastFrame) {
    return lastFrame;
  }
  return cardCfg.sleepScreen === SLEEP_SCREENS.BLACK ? SOLID_BLACK_BACKDROP : SOLID_SLATE_BACKDROP;
}

/**
 * Snapshots everything one render pass needs from a camera: its card context and the prepared sleeping background.
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {Readonly<{
 *   ctx: ReturnType<Camera["prepareCardRenderContext"]>,
 *   background: { baseCanvas: Uint8Array, hasBackground: boolean },
 *   sleepingSource: object
 * }>}
 */
function captureCardScene(cam) {
  const ctx = cam.prepareCardRenderContext();
  const background = prepareBackgroundCanvas(ctx.cardConfig, ctx.lastFrame);
  const sleepingSource = resolveSleepingSource(ctx.cardConfig, ctx.lastFrame, background.hasBackground);
  return Object.freeze({ctx, background, sleepingSource});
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
  const {ctx, background, sleepingSource} = scene;
  const canvas = Buffer.isBuffer(targetBuf) && targetBuf.length === FRAME ? targetBuf : Buffer.allocUnsafe(FRAME);
  canvas.set(background.baseCanvas);
  const renderer = rendererFor(ctx.cardLayout);
  const cardStatus = {
    visual: evaluateTelemetryState(titleText, ctx.status),
    backdrop: background.hasBackground,
    hud: renderer.needsHud ? ctx.buildHud(titleText) : null,
    sleepingSource,
  };
  renderer.draw(canvas, cardStatus);
  return canvas;
}

/**
 * Renders the asleep, waking, and busy status cards for a camera using its Telemetry
 * and StatusCard domain models and a single shared background buffer.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function renderCameraCards(cam) {
  const card = cam.getCard();
  card.setLazyCardRenderer((titleText, targetBuf) => paintStatusCard(titleText, captureCardScene(cam), targetBuf));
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
 * the prepared sleeping background (avoiding an extra 1.38 MB scratch copy when lastFrame is a valid snapshot).
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {Uint8Array} rawFrame - Source YUV420p frame buffer.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {{ canvas: Uint8Array, backdrop: boolean, sleepingSource: object|null }}
 */
function resolveDynamicBackdrop(cam, rawFrame, now) {
  if (cam.isStreamingLive(now, DEFAULT_LIVE_OVERLAY_MAX_AGE_MS)) {
    dynamicBackdropScratch.canvas = rawFrame;
    dynamicBackdropScratch.backdrop = true;
    dynamicBackdropScratch.sleepingSource = null;
    return /** @type {{ canvas: Uint8Array, backdrop: boolean, sleepingSource: object|null }} */ (
      dynamicBackdropScratch
    );
  }
  const card = cam.getCard();
  const frames = cam.getFrames();
  const cardCfg = card.getConfig();
  const lastFrame = frames.getLastFrame();
  if (cardCfg.sleepScreen === SLEEP_SCREENS.SNAPSHOT && Buffer.isBuffer(lastFrame) && lastFrame.length === FRAME) {
    dynamicBackdropScratch.canvas = lastFrame;
    dynamicBackdropScratch.backdrop = true;
    dynamicBackdropScratch.sleepingSource = lastFrame;
    return /** @type {{ canvas: Uint8Array, backdrop: boolean, sleepingSource: object|null }} */ (
      dynamicBackdropScratch
    );
  }
  const {baseCanvas} = prepareBackgroundCanvas(cardCfg, null);
  dynamicBackdropScratch.canvas = baseCanvas;
  dynamicBackdropScratch.backdrop = false;
  dynamicBackdropScratch.sleepingSource =
    cardCfg.sleepScreen === SLEEP_SCREENS.BLACK ? SOLID_BLACK_BACKDROP : SOLID_SLATE_BACKDROP;
  return /** @type {{ canvas: Uint8Array, backdrop: boolean, sleepingSource: object|null }} */ (dynamicBackdropScratch);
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
  const card = cam.getCard();
  if (!card.shouldOverlayOnLive() && !card.hasDynamicOverlay()) {
    return rawFrame;
  }
  const layout = card.getLayout();
  const renderer = rendererFor(layout);
  if (!layout.isDynamic && !renderer.needsHud) {
    const {out, st} = cam.prepareLiveCardOverlay(rawFrame);
    let cardStatus = liveCardStatusByVisual.get(st);
    if (!cardStatus) {
      cardStatus = Object.freeze({visual: st, backdrop: true, hud: null});
      liveCardStatusByVisual.set(st, cardStatus);
    }
    renderer.draw(out, cardStatus);
    return out;
  }
  const base = layout.isDynamic ? resolveDynamicBackdrop(cam, rawFrame, now) : null;
  const baseCanvas = base ? base.canvas : rawFrame;
  const backdrop = base ? base.backdrop : true;
  const {out, st} = cam.prepareLiveCardOverlay(baseCanvas);
  dynamicHudStatusScratch.visual = st;
  dynamicHudStatusScratch.backdrop = backdrop;
  dynamicHudStatusScratch.hud = renderer.needsHud ? cam.buildDebugHud(now) : null;
  dynamicHudStatusScratch.sleepingSource = base ? base.sleepingSource : null;
  renderer.draw(out, /** @type {import('./themes').CardStatus} */ (dynamicHudStatusScratch));
  return out;
}

module.exports = {
  renderCameraCards,
  renderLiveFrameWithCard,
};
