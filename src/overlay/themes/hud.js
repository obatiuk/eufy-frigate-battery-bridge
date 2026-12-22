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

const {W, H, FRAME_STAGE_MARKERS} = require('../../infra/config');
const yuvCanvas = require('../yuv-canvas');

/** @typedef {import("../../domain/status-card").CardLayout} CardLayout */
/** @typedef {import("./index").CardStatus} CardStatus */
/** @typedef {CardStatus & Readonly<{ sleepingSource?: object|null }>} HudCardStatus */
/**
 * @typedef {Readonly<{
 *   px0: number,
 *   py0: number,
 *   pw: number,
 *   ph: number,
 *   cw: number,
 *   ch: number,
 *   lumaBytes: number,
 *   chromaBytes: number,
 *   totalBytes: number,
 *   blurX0: number,
 *   blurY0: number,
 *   blurW: number,
 *   blurH: number
 * }>} HudPatchGeom
 */
/**
 * @typedef {{
 *   surface: Readonly<{ boxX: number, boxY: number, boxW: number, boxH: number }>,
 *   geom: HudPatchGeom,
 *   source: object|null,
 *   stamp: number,
 *   patch: Buffer|null
 * }} HudBackdropCache
 */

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
  yuvCanvas.fillYuvRect(canvas, pos.x, pos.top, BLOCK_B_STEM_W, BLOCK_B_H, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  yuvCanvas.fillYuvRect(canvas, pos.x, pos.top, BLOCK_B_BAR_W, BLOCK_B_BAR_H, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  yuvCanvas.fillYuvRect(canvas, pos.x, pos.top + BLOCK_B_MID_Y, BLOCK_B_BAR_W, 2, r, g, b, DEBUG_STAGE_GLYPH_OPACITY);
  yuvCanvas.fillYuvRect(
    canvas,
    pos.x,
    pos.top + BLOCK_B_BOT_Y,
    BLOCK_B_BAR_W,
    BLOCK_B_BAR_H,
    r,
    g,
    b,
    DEBUG_STAGE_GLYPH_OPACITY
  );
  yuvCanvas.fillYuvRect(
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
  yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(canvas, fx, top, BLOCK_B_STEM_W, BLOCK_B_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      yuvCanvas.fillYuvRect(canvas, fx, top, BLOCK_B_BAR_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      yuvCanvas.fillYuvRect(
        canvas,
        fx,
        top + BLOCK_B_MID_Y,
        STAGE_F_MID_W,
        BLOCK_B_BAR_H,
        dr,
        dg,
        db,
        DEBUG_STAGE_GLYPH_OPACITY
      );
      drawBlockLetterB(canvas, stageSlots.fbBPos, DEBUG_STAGE_DARK_TEXT_RGB);
      return;
    }
    case FRAME_STAGE_MARKERS.BACKFILL:
      yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(canvas, lx, top, BLOCK_B_STEM_W, BLOCK_B_H, lr, lg, lb, DEBUG_STAGE_GLYPH_OPACITY);
      yuvCanvas.fillYuvRect(
        canvas,
        lx,
        top + BLOCK_B_BOT_Y,
        STAGE_L_W,
        BLOCK_B_BAR_H,
        lr,
        lg,
        lb,
        DEBUG_STAGE_GLYPH_OPACITY
      );
      return;
    }
    case FRAME_STAGE_MARKERS.SNAPSHOT:
    default: {
      yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(canvas, sx, top, STAGE_S_W, BLOCK_B_BAR_H, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      yuvCanvas.fillYuvRect(
        canvas,
        sx,
        top + STAGE_S_STEP,
        BLOCK_B_STEM_W,
        STAGE_S_STEP,
        dr,
        dg,
        db,
        DEBUG_STAGE_GLYPH_OPACITY
      );
      yuvCanvas.fillYuvRect(canvas, sx, top + BLOCK_B_MID_Y, STAGE_S_W, 2, dr, dg, db, DEBUG_STAGE_GLYPH_OPACITY);
      yuvCanvas.fillYuvRect(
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
      yuvCanvas.fillYuvRect(
        canvas,
        sx,
        top + BLOCK_B_BOT_Y,
        STAGE_S_W,
        BLOCK_B_BAR_H,
        dr,
        dg,
        db,
        DEBUG_STAGE_GLYPH_OPACITY
      );
      return;
    }
  }
}

const HUD_BLUR_PAD_PX = 28;
const STAMP_GRID_STEPS = 4;
const STAMP_FNV_OFFSET = 0x811c9dc5;
const STAMP_FNV_PRIME = 0x01000193;
const SMI_30_MASK = 0x3fffffff;

/**
 * Computes the even-aligned YUV420p patch geometry and blur sample region for a HUD card box.
 *
 * @param {Readonly<{ boxX: number, boxY: number, boxW: number, boxH: number }>} surface - HUD surface bounds.
 * @returns {HudPatchGeom}
 */
function buildHudPatchGeom(surface) {
  const {boxX, boxY, boxW, boxH} = surface;
  const px0 = Math.max(0, boxX & ~1);
  const py0 = Math.max(0, boxY & ~1);
  const px1 = Math.min(W, (boxX + boxW + 1) & ~1);
  const py1 = Math.min(H, (boxY + boxH + 1) & ~1);
  const pw = px1 - px0;
  const ph = py1 - py0;
  const cw = pw >> 1;
  const ch = ph >> 1;
  const lumaBytes = pw * ph;
  const chromaBytes = cw * ch;
  const blurX0 = Math.max(0, (boxX - HUD_BLUR_PAD_PX) & ~1);
  const blurY0 = Math.max(0, (boxY - HUD_BLUR_PAD_PX) & ~1);
  const blurX1 = Math.min(W, (boxX + boxW + HUD_BLUR_PAD_PX + 1) & ~1);
  const blurY1 = Math.min(H, (boxY + boxH + HUD_BLUR_PAD_PX + 1) & ~1);
  return Object.freeze({
    px0,
    py0,
    pw,
    ph,
    cw,
    ch,
    lumaBytes,
    chromaBytes,
    totalBytes: lumaBytes + chromaBytes * 2,
    blurX0,
    blurY0,
    blurW: blurX1 - blurX0,
    blurH: blurY1 - blurY0,
  });
}

/**
 * Samples a fast 30-bit Smi FNV-1a stamp over the HUD blur region so in-place test buffer edits still invalidate.
 *
 * @param {Uint8Array} canvas - Clean source YUV420p frame buffer before HUD surface painting.
 * @param {HudPatchGeom} geom - Pre-computed HUD patch geometry.
 * @returns {number}
 */
function computeHudBackdropStamp(canvas, geom) {
  const {blurX0, blurY0, blurW, blurH} = geom;
  if (blurW <= 0 || blurH <= 0) {
    return 0;
  }
  const halfW = W >> 1;
  const uBase = W * H;
  const vBase = uBase + halfW * (H >> 1);
  const maxStep = STAMP_GRID_STEPS - 1;
  let hash = STAMP_FNV_OFFSET | 0;
  for (let sy = 0; sy < STAMP_GRID_STEPS; sy++) {
    const gy = blurY0 + ((((blurH - 1) * sy) / maxStep) | 0);
    const yRow = gy * W;
    const cRow = (gy >> 1) * halfW;
    for (let sx = 0; sx < STAMP_GRID_STEPS; sx++) {
      const gx = blurX0 + ((((blurW - 1) * sx) / maxStep) | 0);
      hash = Math.imul(hash ^ canvas[yRow + gx], STAMP_FNV_PRIME);
      const cIdx = cRow + (gx >> 1);
      hash = Math.imul(hash ^ canvas[uBase + cIdx], STAMP_FNV_PRIME);
      hash = Math.imul(hash ^ canvas[vBase + cIdx], STAMP_FNV_PRIME);
    }
  }
  return hash & SMI_30_MASK;
}

/**
 * Captures the rendered YUV420p HUD surface rectangle from canvas into patchBuf without subarray allocations.
 *
 * @param {Uint8Array} canvas - Rendered YUV420p frame buffer.
 * @param {HudPatchGeom} geom - Pre-computed HUD patch geometry.
 * @param {Buffer} patchBuf - Destination planar YUV420p patch buffer.
 */
function captureHudPatch(canvas, geom, patchBuf) {
  const {px0, py0, pw, ph, cw, ch, lumaBytes, chromaBytes} = geom;
  for (let y = 0; y < ph; y++) {
    const srcOff = (py0 + y) * W + px0;
    const dstOff = y * pw;
    for (let x = 0; x < pw; x++) {
      patchBuf[dstOff + x] = canvas[srcOff + x];
    }
  }
  const fullCw = W >> 1;
  const fullChromaBytes = fullCw * (H >> 1);
  for (let cy = 0; cy < ch; cy++) {
    const srcU = W * H + ((py0 >> 1) + cy) * fullCw + (px0 >> 1);
    const srcV = srcU + fullChromaBytes;
    const dstU = lumaBytes + cy * cw;
    const dstV = dstU + chromaBytes;
    for (let cx = 0; cx < cw; cx++) {
      patchBuf[dstU + cx] = canvas[srcU + cx];
      patchBuf[dstV + cx] = canvas[srcV + cx];
    }
  }
}

/**
 * Blits a cached planar YUV420p HUD surface rectangle onto canvas with zero JS object allocations.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {HudPatchGeom} geom - Pre-computed HUD patch geometry.
 * @param {Buffer} patchBuf - Cached planar YUV420p patch buffer.
 */
function blitHudPatch(canvas, geom, patchBuf) {
  const {px0, py0, pw, ph, cw, ch, lumaBytes, chromaBytes} = geom;
  for (let y = 0; y < ph; y++) {
    const srcOff = y * pw;
    const dstOff = (py0 + y) * W + px0;
    patchBuf.copy(canvas, dstOff, srcOff, srcOff + pw);
  }
  const fullCw = W >> 1;
  const fullChromaBytes = fullCw * (H >> 1);
  for (let cy = 0; cy < ch; cy++) {
    const srcU = lumaBytes + cy * cw;
    const srcV = srcU + chromaBytes;
    const dstU = W * H + ((py0 >> 1) + cy) * fullCw + (px0 >> 1);
    const dstV = dstU + fullChromaBytes;
    patchBuf.copy(canvas, dstU, srcU, srcU + cw);
    patchBuf.copy(canvas, dstV, srcV, srcV + cw);
  }
}

/**
 * Renders or blits the frosted HUD surface, caching the blurred + scrimmed panel per unchanged sleeping picture.
 *
 * @param {HudBackdropCache} cache - Per-layout sleeping backdrop cache.
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {HudCardStatus} status - Current card status with optional sleepingSource identity.
 */
function paintHudBackdrop(cache, canvas, status) {
  const sleepingSource = status.sleepingSource || null;
  if (!sleepingSource) {
    yuvCanvas.drawHudSurface(canvas, cache.surface, status.backdrop);
    return;
  }
  const stamp = computeHudBackdropStamp(canvas, cache.geom);
  if (cache.source === sleepingSource && cache.stamp === stamp && cache.patch !== null) {
    blitHudPatch(canvas, cache.geom, cache.patch);
    return;
  }
  yuvCanvas.drawHudSurface(canvas, cache.surface, status.backdrop);
  if (!cache.patch) {
    cache.patch = Buffer.allocUnsafe(cache.geom.totalBytes);
  }
  captureHudPatch(canvas, cache.geom, cache.patch);
  cache.source = sleepingSource;
  cache.stamp = stamp;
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
    /** @type {HudBackdropCache} */
    this._backdropCache = {
      surface: this._surface,
      geom: buildHudPatchGeom(this._surface),
      source: null,
      stamp: 0,
      patch: null,
    };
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
   * @param {HudCardStatus} status - Carries the DebugHudModel and whether a real backdrop exists to blur.
   */
  draw(canvas, status) {
    // needsHud guarantees callers supply the model.
    const {rail, rows} = /** @type {import("../../domain/camera/debug-hud").DebugHudModel} */ (status.hud);
    paintHudBackdrop(this._backdropCache, canvas, status);
    drawDebugStageSquare(canvas, this._stageSlots, rail);
    yuvCanvas.drawMonospaceText(canvas, this._modePos, rail.modeTag);
    yuvCanvas.drawMonospaceText(canvas, this._sessionPos, rail.sessionTag);

    for (let i = 0; i < rows.length; i++) {
      yuvCanvas.drawMonospaceText(canvas, this._rowPositions[i], rows[i]);
    }
  }
}

module.exports = {HudCardRenderer};
