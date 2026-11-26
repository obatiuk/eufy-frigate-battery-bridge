// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * 'glance' card renderer: one 44px Smoked Obsidian Crystal capsule with 24x24 glyph slots.
 */
'use strict';

const {drawGlyphSlots} = require('../card-glyphs');
const {drawCrystalSurface} = require('../yuv-canvas');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */

const GLANCE_SURFACE_BLUR_ON = Object.freeze({blurBackdrop: true});
const GLANCE_SURFACE_BLUR_OFF = Object.freeze({blurBackdrop: false});

/** Paints the single capsule surface, then every glyph slot in the calm-white palette. */
class GlanceCardRenderer {
  /**
   * @param {CardLayout} layout - Glance card layout.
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
    const surfaceOpts = status.backdrop ? GLANCE_SURFACE_BLUR_ON : GLANCE_SURFACE_BLUR_OFF;
    for (let i = 0; i < layout.surfaces.length; i++) {
      drawCrystalSurface(canvas, layout.surfaces[i], surfaceOpts);
    }
    drawGlyphSlots(canvas, layout, status.visual);
  }
}

module.exports = {GlanceCardRenderer};
