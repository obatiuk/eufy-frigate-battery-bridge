// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * 'pebbles' card renderer: separate 44px Smoked Obsidian crystal pebbles with 8px untouched video gaps; the status
 * pebble floods with the semantic jewel tint whenever the camera is active or faulted.
 */
'use strict';

const {COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE} = require('../../infra/config');
const {STATUS_KINDS} = require('../../domain/telemetry');
const {CARD_SURFACE_ROLES} = require('../../domain/status-card');
const {drawGlyphSlots, drawWhiteStatusGlyphSlots} = require('../card-glyphs');
const {drawCrystalSurface} = require('../yuv-canvas');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */
/**
 * @typedef {Readonly<{
 *   blurBackdrop: boolean,
 *   jewelRgb?: readonly number[]|null,
 *   jewelAlpha?: number,
 *   whiteFrostAlpha?: number
 * }>} PebblesSurfaceOptions
 */

const PEBBLES_JEWEL_ALPHA = 0.72;
const PEBBLES_JEWEL_FROST_ALPHA = 0.06;
const PEBBLES_CALM_FROST_ALPHA = 0.12;
const SEMANTIC_PALETTE = [COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE];

const PEBBLES_SURFACE_BLUR_ON = Object.freeze({blurBackdrop: true});
const PEBBLES_SURFACE_BLUR_OFF = Object.freeze({blurBackdrop: false});
const PEBBLES_CALM_STATUS_BLUR_ON = Object.freeze({
  blurBackdrop: true,
  jewelRgb: null,
  jewelAlpha: 0,
  whiteFrostAlpha: PEBBLES_CALM_FROST_ALPHA,
});
const PEBBLES_CALM_STATUS_BLUR_OFF = Object.freeze({
  blurBackdrop: false,
  jewelRgb: null,
  jewelAlpha: 0,
  whiteFrostAlpha: PEBBLES_CALM_FROST_ALPHA,
});

/** @type {Map<readonly number[], PebblesSurfaceOptions>} */
const PEBBLES_JEWEL_BLUR_ON = new Map();
/** @type {Map<readonly number[], PebblesSurfaceOptions>} */
const PEBBLES_JEWEL_BLUR_OFF = new Map();
for (const rgb of SEMANTIC_PALETTE) {
  PEBBLES_JEWEL_BLUR_ON.set(
    rgb,
    Object.freeze({
      blurBackdrop: true,
      jewelRgb: rgb,
      jewelAlpha: PEBBLES_JEWEL_ALPHA,
      whiteFrostAlpha: PEBBLES_JEWEL_FROST_ALPHA,
    })
  );
  PEBBLES_JEWEL_BLUR_OFF.set(
    rgb,
    Object.freeze({
      blurBackdrop: false,
      jewelRgb: rgb,
      jewelAlpha: PEBBLES_JEWEL_ALPHA,
      whiteFrostAlpha: PEBBLES_JEWEL_FROST_ALPHA,
    })
  );
}

/**
 * Resolves pre-frozen crystal options for a jewel-flooded status pebble.
 *
 * @param {readonly number[]} jewelRgb - Semantic status RGB array.
 * @param {boolean} blurBackdrop - Whether backdrop blur is active.
 * @returns {PebblesSurfaceOptions}
 */
function resolveJewelPebbleOptions(jewelRgb, blurBackdrop) {
  const map = blurBackdrop ? PEBBLES_JEWEL_BLUR_ON : PEBBLES_JEWEL_BLUR_OFF;
  let opts = map.get(jewelRgb);
  if (!opts) {
    opts = Object.freeze({
      blurBackdrop,
      jewelRgb,
      jewelAlpha: PEBBLES_JEWEL_ALPHA,
      whiteFrostAlpha: PEBBLES_JEWEL_FROST_ALPHA,
    });
    map.set(jewelRgb, opts);
  }
  return opts;
}

/** Paints one crystal pebble per surface, then every glyph slot inside its pebble. */
class PebblesCardRenderer {
  /**
   * @param {CardLayout} layout - Pebbles card layout.
   */
  constructor(layout) {
    this.layout = layout;
    this.needsHud = false;
  }

  /**
   * @param {Uint8Array} canvas - Target YUV420p frame buffer.
   * @param {CardStatus} status - Carries the evaluated telemetry state and the blur flag.
   */
  draw(canvas, status) {
    const {layout} = this;
    const st = status.visual;
    const blurBackdrop = status.backdrop;
    const useJewel = st.statusKind !== STATUS_KINDS.ASLEEP && st.statusKind !== STATUS_KINDS.LOW_BATTERY;
    const sensorOpts = blurBackdrop ? PEBBLES_SURFACE_BLUR_ON : PEBBLES_SURFACE_BLUR_OFF;
    const statusOpts = useJewel
      ? resolveJewelPebbleOptions(st.statusRgb, blurBackdrop)
      : blurBackdrop
        ? PEBBLES_CALM_STATUS_BLUR_ON
        : PEBBLES_CALM_STATUS_BLUR_OFF;

    for (let i = 0; i < layout.surfaces.length; i++) {
      const surface = layout.surfaces[i];
      drawCrystalSurface(canvas, surface, surface.role === CARD_SURFACE_ROLES.STATUS_PEBBLE ? statusOpts : sensorOpts);
    }

    if (useJewel) {
      drawWhiteStatusGlyphSlots(canvas, layout, st);
    } else {
      drawGlyphSlots(canvas, layout, st);
    }
  }
}

module.exports = {PebblesCardRenderer};
