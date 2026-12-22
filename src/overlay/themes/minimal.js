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

const {COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE} = require('../../infra/config');
const {STATUS_KINDS} = require('../../domain/telemetry');
const {CARD_SLOT_KINDS, CARD_SLOT_STYLES} = require('../../domain/status-card');
const {LUCIDE_ICON_SPRITES, blitAlphaSprite} = require('../ui-glyphs');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */

const MINIMAL_FG_OPACITY = 0.98;
const SEMANTIC_PALETTE = [COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE];

/** @type {Map<readonly number[], Readonly<{ rgb: readonly number[], opacity: number, shadow: boolean }>>} */
const MINIMAL_STYLE_BY_RGB = new Map();
for (const rgb of SEMANTIC_PALETTE) {
  MINIMAL_STYLE_BY_RGB.set(rgb, Object.freeze({rgb, opacity: MINIMAL_FG_OPACITY, shadow: true}));
}

/**
 * Returns a pre-frozen minimal sprite style descriptor for the given RGB tuple.
 *
 * @param {readonly number[]} rgb - Semantic foreground RGB array.
 * @returns {Readonly<{ rgb: readonly number[], opacity: number, shadow: boolean }>}
 */
function resolveMinimalStyle(rgb) {
  let style = MINIMAL_STYLE_BY_RGB.get(rgb);
  if (!style) {
    style = Object.freeze({rgb, opacity: MINIMAL_FG_OPACITY, shadow: true});
    MINIMAL_STYLE_BY_RGB.set(rgb, style);
  }
  return style;
}

/** Paints the status pill and sensor dots straight over the video with no background surface. */
class MinimalCardRenderer {
  /**
   * @param {CardLayout} layout - Minimal card layout.
   */
  constructor(layout) {
    this.layout = layout;
    this.needsHud = false;
    const minSprites = LUCIDE_ICON_SPRITES.minimal;
    this._slots = Object.freeze(
      layout.slots.map((slot) =>
        Object.freeze({
          kind: slot.kind,
          style: slot.style,
          pillFgPos: Object.freeze({x: slot.x, y: slot.y, sprite: minSprites.pillFg}),
          pillRingPos: Object.freeze({x: slot.x, y: slot.y, sprite: minSprites.pillRing}),
          dotPos: Object.freeze({x: slot.x, y: slot.y, sprite: minSprites.dotFg}),
        })
      )
    );
  }

  /**
   * @param {Uint8Array} canvas - Target YUV420p frame buffer.
   * @param {CardStatus} status - Carries the evaluated telemetry state.
   */
  draw(canvas, status) {
    const st = status.visual;
    const isBackfill = st.statusKind === STATUS_KINDS.BACKFILL;
    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i];
      if (slot.style === CARD_SLOT_STYLES.PILL) {
        blitAlphaSprite(canvas, isBackfill ? slot.pillRingPos : slot.pillFgPos, resolveMinimalStyle(st.statusRgb));
      } else {
        const dotRgb = slot.kind === CARD_SLOT_KINDS.BATTERY ? st.batRgb : st.wifiRgb;
        blitAlphaSprite(canvas, slot.dotPos, resolveMinimalStyle(dotRgb));
      }
    }
  }
}

module.exports = {MinimalCardRenderer};
