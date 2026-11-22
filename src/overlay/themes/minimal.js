// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Backgroundless 'minimal' card renderer: a 26x12 stadium status pill (hollow during Backfill) and 12x12 dots for
 * battery and Wi-Fi, blitted from pre-baked sprites at pre-computed CardLayout slot coordinates.
 */
'use strict';

const {STATUS_KINDS} = require('../../domain/telemetry');
const {CARD_SLOT_KINDS, CARD_SLOT_STYLES} = require('../../domain/status-card');
const {LUCIDE_ICON_SPRITES, blitAlphaSprite} = require('../ui-glyphs');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */

const MINIMAL_FG_OPACITY = 0.98;

/** Paints the status pill and sensor dots straight over the video with no background surface. */
class MinimalCardRenderer {
  /**
   * @param {CardLayout} layout - Minimal card layout.
   */
  constructor(layout) {
    this.layout = layout;
    this.needsHud = false;
  }

  /**
   * @param {Uint8Array} canvas - Target YUV420p frame buffer.
   * @param {CardStatus} status - Carries the evaluated telemetry state.
   */
  draw(canvas, status) {
    const {layout} = this;
    const st = status.visual;
    const minSprites = LUCIDE_ICON_SPRITES.minimal;
    const statusSprite = st.statusKind === STATUS_KINDS.BACKFILL ? minSprites.pillRing : minSprites.pillFg;
    for (let i = 0; i < layout.slots.length; i++) {
      const slot = layout.slots[i];
      if (slot.style === CARD_SLOT_STYLES.PILL) {
        blitAlphaSprite(
          canvas,
          {x: slot.x, y: slot.y, sprite: statusSprite},
          {rgb: st.statusRgb, opacity: MINIMAL_FG_OPACITY, shadow: true}
        );
      } else {
        const dotRgb = slot.kind === CARD_SLOT_KINDS.BATTERY ? st.batRgb : st.wifiRgb;
        blitAlphaSprite(
          canvas,
          {x: slot.x, y: slot.y, sprite: minSprites.dotFg},
          {rgb: dotRgb, opacity: MINIMAL_FG_OPACITY, shadow: true}
        );
      }
    }
  }
}

module.exports = {MinimalCardRenderer};
