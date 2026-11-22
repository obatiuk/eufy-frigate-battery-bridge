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

const {COLOR_WHITE} = require('../../config');
const {STATUS_KINDS} = require('../../domain/telemetry');
const {CARD_SURFACE_ROLES} = require('../../domain/status-card');
const {drawGlyphSlots} = require('../card-glyphs');
const {drawCrystalSurface} = require('../yuv-canvas');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */

const PEBBLES_JEWEL_ALPHA = 0.72;
const PEBBLES_JEWEL_FROST_ALPHA = 0.06;
const PEBBLES_CALM_FROST_ALPHA = 0.12;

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

    for (let i = 0; i < layout.surfaces.length; i++) {
      const surface = layout.surfaces[i];
      if (surface.role === CARD_SURFACE_ROLES.STATUS_PEBBLE) {
        drawCrystalSurface(canvas, surface, {
          blurBackdrop,
          jewelRgb: useJewel ? st.statusRgb : null,
          jewelAlpha: useJewel ? PEBBLES_JEWEL_ALPHA : 0,
          whiteFrostAlpha: useJewel ? PEBBLES_JEWEL_FROST_ALPHA : PEBBLES_CALM_FROST_ALPHA,
        });
      } else {
        drawCrystalSurface(canvas, surface, {blurBackdrop});
      }
    }

    drawGlyphSlots(canvas, layout, {st, statusRgbOverride: useJewel ? COLOR_WHITE : null});
  }
}

module.exports = {PebblesCardRenderer};
