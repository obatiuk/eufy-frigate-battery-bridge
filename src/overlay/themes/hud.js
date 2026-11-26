// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Diagnostic 'hud' card renderer: a deep-slate matte scrim, a colored frame-stage square ('S', 'FB', 'B', 'L'), and
 * 4 haloed monospace rows painted from a pre-built DebugHudModel.
 */
'use strict';

const {FRAME_STAGE_MARKERS} = require('../../config');
const {drawHudSurface, drawMonospaceText, fillYuvRect} = require('../yuv-canvas');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */

const BLOCK_B_STEM_W = 3;
const BLOCK_B_H = 14;
const BLOCK_B_BAR_W = 9;
const BLOCK_B_BAR_H = 3;
const BLOCK_B_MID_Y = 6;
const BLOCK_B_BOT_Y = 11;
const BLOCK_B_R_X = 8;
const BLOCK_B_LOBE_H = 4;
const BLOCK_B_BOT_LOBE_Y = 8;

const STAGE_BOX_X = 8;
const STAGE_BOX_HALF_Y = 10;
const STAGE_BOX_W = 26;
const STAGE_BOX_H = 20;
const STAGE_TOP_OFFSET = 7;
const STAGE_F_X = 10;
const STAGE_F_MID_W = 7;
const STAGE_FB_B_X = 21;
const STAGE_SINGLE_X = 16;
const STAGE_L_W = 10;
const STAGE_S_X = 15;
const STAGE_S_W = 12;
const STAGE_S_R_X = 9;
const STAGE_S_STEP = 3;

const RGB_SHIFT_R = 16;
const RGB_SHIFT_G = 8;
const RGB_CHANNEL_MASK = 0xff;

/**
 * Unpack a 24-bit `0xRRGGBB` constant into a frozen `[r, g, b]` tuple.
 *
 * @param {number} hex
 * @return {readonly [number, number, number]}
 */
function rgbTuple(hex) {
  return Object.freeze([
    (hex >> RGB_SHIFT_R) & RGB_CHANNEL_MASK,
    (hex >> RGB_SHIFT_G) & RGB_CHANNEL_MASK,
    hex & RGB_CHANNEL_MASK,
  ]);
}

const DEBUG_STAGE_DARK_TEXT_HEX = 0x0f0f14;
const DEBUG_STAGE_LIGHT_TEXT_HEX = 0xffffff;

const DEBUG_STAGE_DARK_TEXT_RGB = rgbTuple(DEBUG_STAGE_DARK_TEXT_HEX);
const DEBUG_STAGE_LIGHT_TEXT_RGB = rgbTuple(DEBUG_STAGE_LIGHT_TEXT_HEX);
const DEBUG_STAGE_BOX_OPACITY = 0.96;
const DEBUG_STAGE_SNAPSHOT_BOX_OPACITY = 0.92;
const DEBUG_STAGE_GLYPH_OPACITY = 0.98;
const DEBUG_HUD_LEFT_COL_OFFSET_X = 12;
const DEBUG_HUD_STAGE_SQUARE_OFFSET_X = 4;
const DEBUG_HUD_STAGE_SQUARE_CENTER_Y = 19;
const DEBUG_HUD_MODE_ROW_INDEX = 2;
const DEBUG_HUD_SESSION_ROW_INDEX = 3;
const DEBUG_HUD_TEXT_LEFT_OFFSET_X = 52;
const DEBUG_HUD_TEXT_TOP_OFFSET_Y = 9;
const DEBUG_HUD_LINE_STEP_Y = 15;
const DEBUG_HUD_ROW_COUNT = 4;

/**
 * Draws a bold 11x14 block letter 'B' at (pos.x, pos.top) using the given RGB color.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, top: number }} pos - Left and top coordinates of the 'B' glyph.
 * @param {readonly number[]} rgb - RGB color array [r, g, b].
 */
function drawBlockLetterB(canvas, pos, rgb) {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  fillYuvRect(canvas, pos.x, pos.top, BLOCK_B_STEM_W, BLOCK_B_H, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  fillYuvRect(canvas, pos.x, pos.top, BLOCK_B_BAR_W, BLOCK_B_BAR_H, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  fillYuvRect(canvas, pos.x, pos.top + BLOCK_B_MID_Y, BLOCK_B_BAR_W, 2, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  fillYuvRect(canvas, pos.x, pos.top + BLOCK_B_BOT_Y, BLOCK_B_BAR_W, BLOCK_B_BAR_H, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  fillYuvRect(
    canvas,
    pos.x + BLOCK_B_R_X,
    pos.top + 2,
    BLOCK_B_STEM_W,
    BLOCK_B_LOBE_H,
    r,
    g,
    b,
    DEBUG_STAGE_GLYPH_OPACITY
  );
  fillYuvRect(
    canvas,
    pos.x + BLOCK_B_R_X,
    pos.top + BLOCK_B_BOT_LOBE_Y,
    BLOCK_B_STEM_W,
    BLOCK_B_LOBE_H,
    r,
    g,
    b,
    DEBUG_STAGE_GLYPH_OPACITY
  );
}

/**
 * Draws the colored status square and crisp block-letter frame marker ('S', 'FB', 'B', or 'L')
 * inside the left status slot of the 'hud' diagnostic card using the pre-resolved rail model.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{
 *   boxX: number,
 *   cy: number,
 *   fbBPos: Readonly<{ x: number, top: number }>,
 *   singleBPos: Readonly<{ x: number, top: number }>
 * }} stageSlots - Pre-computed stage slot coordinates.
 * @param {import("../../domain/camera/debug-hud").DebugHudRail} rail - Pre-resolved rail model.
 */
function drawDebugStageSquare(canvas, stageSlots, rail) {
  const {boxX, cy} = stageSlots;
  const top = cy - STAGE_TOP_OFFSET;
  const {badgeRgb} = rail;
  const br = badgeRgb[0];
  const bg = badgeRgb[1];
  const bb = badgeRgb[2];
  const dr = DEBUG_STAGE_DARK_TEXT_RGB[0];
  const dg = DEBUG_STAGE_DARK_TEXT_RGB[1];
  const db = DEBUG_STAGE_DARK_TEXT_RGB[2];
  const lr = DEBUG_STAGE_LIGHT_TEXT_RGB[0];
  const lg = DEBUG_STAGE_LIGHT_TEXT_RGB[1];
  const lb = DEBUG_STAGE_LIGHT_TEXT_RGB[2];
  switch (rail.frameMarker) {
    case FRAME_STAGE_MARKERS.FIRST_BACKFILL: {
      fillYuvRect(
        canvas,
        boxX + STAGE_BOX_X,
        cy - STAGE_BOX_HALF_Y,
        STAGE_BOX_W,
        STAGE_BOX_H,
        br,
        bg,
        bb,
        DEBUG_STAGE_BOX_OPACITY
      );
      const fx = boxX + STAGE_F_X;
      fillYuvRect(canvas, fx, top, BLOCK_B_STEM_W, BLOCK_B_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(canvas, fx, top, BLOCK_B_BAR_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(canvas, fx, top + BLOCK_B_MID_Y, STAGE_F_MID_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      drawBlockLetterB(canvas, stageSlots.fbBPos, DEBUG_STAGE_DARK_TEXT_RGB);
      return;
    }
    case FRAME_STAGE_MARKERS.BACKFILL:
      fillYuvRect(
        canvas,
        boxX + STAGE_BOX_X,
        cy - STAGE_BOX_HALF_Y,
        STAGE_BOX_W,
        STAGE_BOX_H,
        br,
        bg,
        bb,
        DEBUG_STAGE_BOX_OPACITY
      );
      drawBlockLetterB(canvas, stageSlots.singleBPos, DEBUG_STAGE_LIGHT_TEXT_RGB);
      return;
    case FRAME_STAGE_MARKERS.LIVE: {
      fillYuvRect(
        canvas,
        boxX + STAGE_BOX_X,
        cy - STAGE_BOX_HALF_Y,
        STAGE_BOX_W,
        STAGE_BOX_H,
        br,
        bg,
        bb,
        DEBUG_STAGE_BOX_OPACITY
      );
      const lx = boxX + STAGE_SINGLE_X;
      fillYuvRect(canvas, lx, top, BLOCK_B_STEM_W, BLOCK_B_H, lr, lg, lb, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(canvas, lx, top + BLOCK_B_BOT_Y, STAGE_L_W, BLOCK_B_BAR_H, lr, lg, lb, DEBUG_STAGE_GLYPH_OPACITY);
      return;
    }
    case FRAME_STAGE_MARKERS.SNAPSHOT:
    default: {
      fillYuvRect(
        canvas,
        boxX + STAGE_BOX_X,
        cy - STAGE_BOX_HALF_Y,
        STAGE_BOX_W,
        STAGE_BOX_H,
        br,
        bg,
        bb,
        DEBUG_STAGE_SNAPSHOT_BOX_OPACITY
      );
      const sx = boxX + STAGE_S_X;
      fillYuvRect(canvas, sx, top, STAGE_S_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(canvas, sx, top + STAGE_S_STEP, BLOCK_B_STEM_W, STAGE_S_STEP, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(canvas, sx, top + BLOCK_B_MID_Y, STAGE_S_W, 2, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      fillYuvRect(
        canvas,
        sx + STAGE_S_R_X,
        top + BLOCK_B_BOT_LOBE_Y,
        BLOCK_B_STEM_W,
        STAGE_S_STEP,
        dr,
        dg,
        db,
        DEBUG_STAGE_GLYPH_OPACITY
      );
      fillYuvRect(canvas, sx, top + BLOCK_B_BOT_Y, STAGE_S_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      return;
    }
  }
}

/** Paints the diagnostic HUD (any position, repainted every frame) from the model carried by the status. */
class HudCardRenderer {
  /**
   * @param {CardLayout} layout - HUD card layout whose first surface is the scrim.
   */
  constructor(layout) {
    this.layout = layout;
    this.needsHud = true;
    const {boxX, boxY, boxW, boxH} = layout.surfaces[0];
    this._surface = Object.freeze({boxX, boxY, boxW, boxH});
    const stageBoxX = boxX + DEBUG_HUD_STAGE_SQUARE_OFFSET_X;
    const stageCy = boxY + DEBUG_HUD_STAGE_SQUARE_CENTER_Y;
    const stageTop = stageCy - STAGE_TOP_OFFSET;
    this._stageSlots = Object.freeze({
      boxX: stageBoxX,
      cy: stageCy,
      fbBPos: Object.freeze({x: stageBoxX + STAGE_FB_B_X, top: stageTop}),
      singleBPos: Object.freeze({x: stageBoxX + STAGE_SINGLE_X, top: stageTop}),
    });
    const leftColX = boxX + DEBUG_HUD_LEFT_COL_OFFSET_X;
    this._modePos = Object.freeze({
      x: leftColX,
      y: boxY + DEBUG_HUD_TEXT_TOP_OFFSET_Y + DEBUG_HUD_MODE_ROW_INDEX * DEBUG_HUD_LINE_STEP_Y,
      syntaxHighlight: false,
    });
    this._sessionPos = Object.freeze({
      x: leftColX,
      y: boxY + DEBUG_HUD_TEXT_TOP_OFFSET_Y + DEBUG_HUD_SESSION_ROW_INDEX * DEBUG_HUD_LINE_STEP_Y,
      syntaxHighlight: false,
    });
    const textX = boxX + DEBUG_HUD_TEXT_LEFT_OFFSET_X;
    const rowPositions = [];
    for (let i = 0; i < DEBUG_HUD_ROW_COUNT; i++) {
      rowPositions.push(
        Object.freeze({
          x: textX,
          y: boxY + DEBUG_HUD_TEXT_TOP_OFFSET_Y + i * DEBUG_HUD_LINE_STEP_Y,
          syntaxHighlight: true,
        })
      );
    }
    this._rowPositions = Object.freeze(rowPositions);
  }

  /**
   * @param {Uint8Array} canvas - Target YUV420p frame buffer.
   * @param {CardStatus} status - Carries the DebugHudModel and whether a real backdrop exists to blur.
   */
  draw(canvas, status) {
    // needsHud guarantees callers supply the model.
    const {rail, rows} = /** @type {import("../../domain/camera/debug-hud").DebugHudModel} */ (status.hud);
    drawHudSurface(canvas, this._surface, status.backdrop);
    drawDebugStageSquare(canvas, this._stageSlots, rail);
    drawMonospaceText(canvas, this._modePos, rail.modeTag);
    drawMonospaceText(canvas, this._sessionPos, rail.sessionTag);

    for (let i = 0; i < rows.length; i++) {
      drawMonospaceText(canvas, this._rowPositions[i], rows[i]);
    }
  }
}

module.exports = {HudCardRenderer};
