// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared YUV420p glyph slot painters (status icon, battery, Wi-Fi arcs, thermometer, analog clock) used by the
 * 'glance' and 'pebbles' themes. Positions come from CardLayout slots; colors come from the evaluated telemetry state.
 */
'use strict';

const {COLOR_WHITE, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW} = require('../config');
const {POWER_LABELS, STATUS_KINDS} = require('../domain/telemetry');
const {CARD_SLOT_KINDS} = require('../domain/status-card');
const {blendYuvPixel, fillYuvRect} = require('./yuv-canvas');
const {LUCIDE_ICON_SPRITES, blitAlphaSprite, getClockHandsMask} = require('./ui-glyphs');

const POWER_BADGE_KINDS = Object.freeze({
  SOLAR: 'solar',
  PLUGGED: 'plugged',
  BOLT: 'bolt',
  UNKNOWN: 'unknown',
  NONE: 'none',
});

const STATUS_GLYPH_OPACITY = 1;

const BAT_FILL_PCT_MAX = 100;
const BAT_MIN_FILL_W = 2;
const BAT_FILL_X = 4;
const BAT_FILL_Y = 5;
const BAT_FILL_MAX_W = 17;
const BAT_FILL_H = 10;
const BAT_LOW_FILL_ALPHA = 0.92;
const BAT_NORMAL_FILL_ALPHA = 0.86;
const BAT_NA_OPACITY = 0.72;
const BAT_SHELL_OPACITY = 1;
const BADGE_BATTERY_SHIFT_DOWN_Y = 1;
const POWER_BADGE_OFFSET_X = 14;
const POWER_BADGE_OFFSET_Y = -4;
const POWER_BADGE_OPACITY = 1;

const WIFI_STD_HALF = 12;
const WIFI_STD_WIDTH = 24;
const WIFI_LIT_OPACITY = 1;
const WIFI_NA_OPACITY = 0.45;
const WIFI_UNLIT_OPACITY = 0.45;

const THERM_STD_HALF = 12;
const THERM_ACTIVE_OPACITY = 1;
const THERM_NA_OPACITY = 0.72;

const CLOCK_STD_SIZE = 24;
const CLOCK_RING_OPACITY = 1;
const CLOCK_HANDS_OPACITY = 1;
const CLOCK_NA_OPACITY = 0.72;

const RGB_CHANNEL_MASK = 0xff;
/** @typedef {import('../domain/telemetry-visuals').EvaluatedTelemetryVisualState} EvaluatedTelemetryVisualState */

/**
 * Resolves which Lucide inline power icon ('solar', 'plugged', 'bolt', 'unknown', or 'none') accompanies the battery.
 *
 * @param {string} powerLabel - Parsed power source label ('Solar', 'Plugged', 'Charging', or '').
 * @param {boolean} showBadge - Whether power-source iconography is active for this battery state.
 * @param {boolean} [hasBat=true] - Whether a numeric battery charge percentage is available.
 * @returns {'solar'|'plugged'|'bolt'|'unknown'|'none'}
 */
function resolvePowerBadgeKind(powerLabel, showBadge, hasBat = true) {
  if (!showBadge) {
    return hasBat ? POWER_BADGE_KINDS.NONE : POWER_BADGE_KINDS.UNKNOWN;
  }
  if (powerLabel === POWER_LABELS.SOLAR) {
    return POWER_BADGE_KINDS.SOLAR;
  }
  if (powerLabel === POWER_LABELS.PLUGGED) {
    return POWER_BADGE_KINDS.PLUGGED;
  }
  return POWER_BADGE_KINDS.BOLT;
}

/**
 * Draws a solid-filled Lucide status icon ('standby' crescent moon, 'live' play,
 * 'backfill' rewind, 'waking' zap, 'waiting' three-dot ellipsis, or 'disconnected' wifi-off)
 * with strictly zero circular glare or halo disc underneath.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{
 *   x: number,
 *   y: number,
 *   rgbOverride?: readonly number[]|null
 * }} pos - Top-left position and optional color override.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state from evaluateTelemetryState().
 */
function drawStatusGlyph(canvas, pos, st) {
  const spriteSet = LUCIDE_ICON_SPRITES.status;
  let sprite = spriteSet.standby;
  switch (st.statusKind) {
    case STATUS_KINDS.LIVE:
      sprite = spriteSet.live;
      break;
    case STATUS_KINDS.BACKFILL:
      sprite = spriteSet.backfill;
      break;
    case STATUS_KINDS.WAKING:
      sprite = spriteSet.waking;
      break;
    case STATUS_KINDS.WAITING:
      sprite = spriteSet.waiting;
      break;
    case STATUS_KINDS.DISCONNECTED:
      sprite = spriteSet.disconnected;
      break;
    default:
      break;
  }
  const fgRgb = pos.rgbOverride || st.statusRgb;
  blitAlphaSprite(canvas, {x: pos.x, y: pos.y, sprite}, {rgb: fgRgb, opacity: STATUS_GLYPH_OPACITY, shadow: false});
}

/**
 * Draws the charge fill bar inside the battery shell, attenuating pixels inside the top-right badge cutout.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{
 *   x: number,
 *   y: number,
 *   w: number,
 *   rgb: readonly number[],
 *   alpha: number,
 *   keepMap: Uint8Array|null
 * }} bar - Charge bar geometry and color.
 */
function drawBatteryFillBar(canvas, bar) {
  const {x, y, w, rgb, alpha, keepMap} = bar;
  if (!keepMap) {
    fillYuvRect(canvas, x, y, w, BAT_FILL_H, rgb[0], rgb[1], rgb[2], alpha);
    return;
  }
  for (let fy = 0; fy < BAT_FILL_H; fy++) {
    const rowOff = fy * BAT_FILL_MAX_W;
    for (let fx = 0; fx < w; fx++) {
      const keep = keepMap[rowOff + fx];
      if (keep > 0) {
        blendYuvPixel(canvas, x + fx, y + fy, rgb[0], rgb[1], rgb[2], (alpha * keep) / RGB_CHANNEL_MASK);
      }
    }
  }
}

/**
 * Draws the Lucide contour battery shell, proportional charge fill (sky-blue when charging,
 * calm white when unplugged and healthy, yellow when low, purple when critical), and optional
 * top-right overlaid Solar/Plugged/Charging/Unknown 15x15 badge with a crystal cutout, returning
 * total horizontal advance.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, cy: number }} pos - Left X and vertical center Y.
 * @param {{
 *   hasBat: boolean,
 *   batPct: number,
 *   batRgb?: readonly number[],
 *   charging: boolean,
 *   economyMode: boolean,
 *   badgeKind: 'solar'|'plugged'|'bolt'|'unknown'|'none'
 * }} opts - Battery visual state.
 * @returns {number}
 */
function drawBatteryIcon(canvas, pos, opts) {
  const activeBadge = opts.badgeKind && opts.badgeKind !== POWER_BADGE_KINDS.NONE ? opts.badgeKind : null;
  const hasBadge = activeBadge !== null;
  const shell = activeBadge ? LUCIDE_ICON_SPRITES.batteryCutout[activeBadge] : LUCIDE_ICON_SPRITES.batteryShell;
  const topY = Math.round(pos.cy - shell.height / 2) + (hasBadge ? BADGE_BATTERY_SHIFT_DOWN_Y : 0);
  const lowCrit = opts.hasBat && opts.economyMode && !opts.charging;
  const isPowered = opts.charging || (activeBadge !== null && activeBadge !== POWER_BADGE_KINDS.UNKNOWN);
  const alertRgb = opts.batRgb || COLOR_YELLOW;
  const shellRgb = !opts.hasBat ? COLOR_GREY : lowCrit ? alertRgb : COLOR_WHITE;

  if (opts.hasBat && opts.batPct > 0) {
    const fillRgb = lowCrit ? alertRgb : isPowered ? COLOR_BLUE : COLOR_WHITE;
    const fillAlpha = lowCrit ? BAT_LOW_FILL_ALPHA : BAT_NORMAL_FILL_ALPHA;
    const fillW = Math.max(BAT_MIN_FILL_W, Math.round((BAT_FILL_MAX_W * opts.batPct) / BAT_FILL_PCT_MAX));
    drawBatteryFillBar(canvas, {
      x: pos.x + BAT_FILL_X,
      y: topY + BAT_FILL_Y,
      w: fillW,
      rgb: fillRgb,
      alpha: fillAlpha,
      keepMap: activeBadge ? LUCIDE_ICON_SPRITES.batteryFillKeep[activeBadge] : null,
    });
  }

  blitAlphaSprite(
    canvas,
    {x: pos.x, y: topY, sprite: shell},
    {rgb: shellRgb, opacity: opts.hasBat ? BAT_SHELL_OPACITY : BAT_NA_OPACITY, shadow: false}
  );

  if (activeBadge) {
    const badge = LUCIDE_ICON_SPRITES.powerBadge15[activeBadge];
    blitAlphaSprite(
      canvas,
      {x: pos.x + POWER_BADGE_OFFSET_X, y: topY + POWER_BADGE_OFFSET_Y, sprite: badge},
      {rgb: COLOR_WHITE, opacity: POWER_BADGE_OPACITY, shadow: false}
    );
  }
  return shell.width;
}

/**
 * Draws the 4-tier Lucide Wi-Fi fan (calm white when >= 2 bars, amber when <= 1 bar, grey when unavailable).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, cy: number }} pos - Left X and vertical center Y.
 * @param {{ hasSignal: boolean, wifiBars: number, rgb: readonly number[] }} opts - Signal bar tier and active RGB.
 * @returns {number}
 */
function drawWifiArcsIcon(canvas, pos, opts) {
  const tiers = LUCIDE_ICON_SPRITES.wifiTiers;
  const weakAlert = opts.hasSignal && opts.wifiBars <= 1;

  for (let i = 0; i < tiers.length; i++) {
    const lit = !opts.hasSignal ? false : weakAlert ? i <= 1 : opts.wifiBars >= i + 1;
    blitAlphaSprite(
      canvas,
      {x: pos.x, y: pos.cy - WIFI_STD_HALF, sprite: tiers[i]},
      {
        rgb: lit ? opts.rgb : !opts.hasSignal ? COLOR_GREY : COLOR_WHITE,
        opacity: lit ? WIFI_LIT_OPACITY : !opts.hasSignal ? WIFI_NA_OPACITY : WIFI_UNLIT_OPACITY,
        shadow: false,
      }
    );
  }
  return WIFI_STD_WIDTH;
}

/**
 * Draws the Lucide contour thermometer icon colored by thermal state.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, cy: number }} pos - Left X and vertical center Y.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state.
 * @returns {number}
 */
function drawThermometerIcon(canvas, pos, st) {
  const sprite = LUCIDE_ICON_SPRITES.thermometer;
  blitAlphaSprite(
    canvas,
    {x: pos.x, y: pos.cy - THERM_STD_HALF, sprite},
    {
      rgb: st.tempRgb,
      opacity: st.hasTemp ? THERM_ACTIVE_OPACITY : THERM_NA_OPACITY,
      shadow: false,
    }
  );
  return sprite.width;
}

/**
 * Draws the Lucide hollow clock ring and cached dynamic HH:MM hands mask.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {{ x: number, cy: number }} pos - Left X and vertical center Y.
 * @param {string} seenVal - Formatted 'HH:MM' timestamp.
 */
function drawAnalogClockIcon(canvas, pos, seenVal) {
  const half = CLOCK_STD_SIZE / 2;
  const hasSeen = Boolean(seenVal);
  const rgb = hasSeen ? COLOR_WHITE : COLOR_GREY;
  const ringSprite = LUCIDE_ICON_SPRITES.clockRing;
  blitAlphaSprite(
    canvas,
    {x: pos.x, y: pos.cy - half, sprite: ringSprite},
    {rgb, opacity: hasSeen ? CLOCK_RING_OPACITY : CLOCK_NA_OPACITY, shadow: false}
  );
  const handsSprite = {
    width: CLOCK_STD_SIZE,
    height: CLOCK_STD_SIZE,
    mask: getClockHandsMask(seenVal, CLOCK_STD_SIZE),
  };
  blitAlphaSprite(
    canvas,
    {x: pos.x, y: pos.cy - half, sprite: handsSprite},
    {rgb, opacity: hasSeen ? CLOCK_HANDS_OPACITY : CLOCK_NA_OPACITY, shadow: false}
  );
}

/**
 * Resolves the top-right 15x15 power badge kind for a visible battery slot given live telemetry state.
 *
 * @param {boolean} showPowerSource - Whether power-source badges are enabled on the layout.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state.
 * @returns {'solar'|'plugged'|'bolt'|'unknown'|'none'}
 */
function resolveSlotBatteryBadge(showPowerSource, st) {
  const showBadge = Boolean(showPowerSource && (st.charging || st.powerLabel));
  return resolvePowerBadgeKind(st.powerLabel, showBadge, Boolean(st.hasBat));
}

/**
 * Draws one pre-positioned glyph slot ('status', 'battery', 'wifi', 'temperature', or 'clock')
 * for the 'glance' and 'pebbles' themes using coordinates from CardLayout.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {import("../domain/status-card").CardSlotLayout} slot - Pre-computed slot layout.
 * @param {{
 *   st: EvaluatedTelemetryVisualState,
 *   showPowerSource: boolean,
 *   statusRgbOverride: readonly number[]|null
 * }} ctx - Evaluated telemetry state and theme overrides.
 */
function drawCardGlyphSlot(canvas, slot, ctx) {
  const {st, showPowerSource, statusRgbOverride} = ctx;
  switch (slot.kind) {
    case CARD_SLOT_KINDS.STATUS:
      drawStatusGlyph(canvas, {x: slot.x, y: slot.y, rgbOverride: statusRgbOverride}, st);
      return;
    case CARD_SLOT_KINDS.BATTERY:
      drawBatteryIcon(
        canvas,
        {x: slot.x, cy: slot.cy},
        {
          hasBat: Boolean(st.hasBat),
          batPct: st.batPct,
          batRgb: st.batRgb,
          charging: Boolean(st.charging),
          economyMode: Boolean(st.economyMode),
          badgeKind: resolveSlotBatteryBadge(showPowerSource, st),
        }
      );
      return;
    case CARD_SLOT_KINDS.WIFI:
      drawWifiArcsIcon(
        canvas,
        {x: slot.x, cy: slot.cy},
        {hasSignal: Boolean(st.hasWifi || st.hasRssi), wifiBars: st.wifiBars, rgb: st.wifiRgb}
      );
      return;
    case CARD_SLOT_KINDS.TEMPERATURE:
      drawThermometerIcon(canvas, {x: slot.x, cy: slot.cy}, st);
      return;
    case CARD_SLOT_KINDS.CLOCK:
      drawAnalogClockIcon(canvas, {x: slot.x, cy: slot.cy}, st.seenVal);
      return;
    default:
      return;
  }
}

/**
 * Draws every glyph slot of a layout.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {import("../domain/status-card").CardLayout} layout - Card layout whose slots are drawn.
 * @param {{ st: EvaluatedTelemetryVisualState, statusRgbOverride: readonly number[]|null }} opts - Evaluated telemetry
 *   state and optional status icon color override.
 */
function drawGlyphSlots(canvas, layout, opts) {
  const slotCtx = {st: opts.st, showPowerSource: layout.showPowerSource, statusRgbOverride: opts.statusRgbOverride};
  for (let i = 0; i < layout.slots.length; i++) {
    drawCardGlyphSlot(canvas, layout.slots[i], slotCtx);
  }
}

module.exports = {drawGlyphSlots};
