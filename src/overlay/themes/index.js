// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Registry of the per-theme card renderers. A renderer is bound once to the immutable CardLayout of a camera and then
 * paints from only that layout plus the current CardStatus, so callers never branch on theme names.
 */
'use strict';

const {CARD_THEMES} = require('../../infra/config');
const {GlanceCardRenderer} = require('./glance');
const {HudCardRenderer} = require('./hud');
const {MinimalCardRenderer} = require('./minimal');
const {NoneCardRenderer} = require('./none');
const {PebblesCardRenderer} = require('./pebbles');

/**
 * Current state a card is painted with.
 *
 * @typedef {Readonly<{
 *   visual: import("../../domain/telemetry-visuals").EvaluatedTelemetryVisualState,
 *   backdrop: boolean,
 *   hud: import("../../domain/camera/debug-hud").DebugHudModel|null
 * }>} CardStatus
 */

/**
 * Paints one card theme onto a YUV420p frame. `needsHud` tells the caller whether `status.hud` must be built;
 * `status.backdrop` tells whether a real picture sits behind the card (so crystal surfaces blur it).
 *
 * @typedef {Readonly<{
 *   needsHud: boolean,
 *   draw(canvas: Uint8Array, status: CardStatus): void
 * }>} CardRenderer
 */

/** @type {Readonly<Record<string, (layout: import("../../domain/status-card").CardLayout) => CardRenderer>>} */
const CARD_RENDERER_FACTORIES = Object.freeze({
  [CARD_THEMES.NONE]: () => new NoneCardRenderer(),
  [CARD_THEMES.MINIMAL]: (layout) => new MinimalCardRenderer(layout),
  [CARD_THEMES.GLANCE]: (layout) => new GlanceCardRenderer(layout),
  [CARD_THEMES.PEBBLES]: (layout) => new PebblesCardRenderer(layout),
  [CARD_THEMES.HUD]: (layout) => new HudCardRenderer(layout),
});

/**
 * One renderer per layout object: a StatusCard builds its layout once at startup, so the renderer lives exactly as
 * long as the card and the domain layer never holds an overlay object.
 *
 * @type {WeakMap<import("../../domain/status-card").CardLayout, CardRenderer>}
 */
const boundRenderers = new WeakMap();

/**
 * Returns the renderer bound to a card layout, creating it on first use.
 *
 * @param {import("../../domain/status-card").CardLayout} layout - Immutable card layout of a StatusCard.
 * @returns {CardRenderer}
 */
function rendererFor(layout) {
  let renderer = boundRenderers.get(layout);
  if (!renderer) {
    renderer = CARD_RENDERER_FACTORIES[layout.theme](layout);
    boundRenderers.set(layout, renderer);
  }
  return renderer;
}

module.exports = {rendererFor};
