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

const {COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE} = require('../config');
const {POWER_LABELS, STATUS_KINDS} = require('../domain/telemetry');
const {CARD_SLOT_KINDS} = require('../domain/status-card');
const {blendYuvPixel, fillYuvRect} = require('./yuv-canvas');
const {LUCIDE_ICON_SPRITES, blitAlphaSprite, getClockHandsSprite} = require('./ui-glyphs');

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

const WIFI_STD_HALF = 12;
const WIFI_LIT_OPACITY = 1;
const WIFI_NA_OPACITY = 0.45;

const THERM_STD_HALF = 12;
const THERM_ACTIVE_OPACITY = 1;
const THERM_NA_OPACITY = 0.72;

const CLOCK_STD_SIZE = 24;
const MAX_CLOCK_POS_CACHE = 64;

const RGB_CHANNEL_MASK = 0xff;
const SEMANTIC_PALETTE = [COLOR_WHITE, COLOR_RED, COLOR_GREY, COLOR_BLUE, COLOR_YELLOW, COLOR_PURPLE];

/** @typedef {import('../domain/telemetry-visuals').EvaluatedTelemetryVisualState} EvaluatedTelemetryVisualState */
/** @typedef {import('../domain/status-card').CardLayout} CardLayout */
/** @typedef {import('../domain/status-card').CardSlotLayout} CardSlotLayout */
/**
 * @typedef {Readonly<{
 *   x: number,
 *   y: number,
 *   sprite: Readonly<{ width: number, height: number, mask: Uint8Array }>
 * }>} FrozenSpritePos
 */
/** @typedef {Readonly<{ rgb: readonly number[], opacity: number, shadow: boolean }>} FrozenGlyphStyle */
/**
 * @typedef {Readonly<{
 *   kind: string,
 *   showPowerSource: boolean,
 *   standbyPos: FrozenSpritePos|null,
 *   livePos: FrozenSpritePos|null,
 *   backfillPos: FrozenSpritePos|null,
 *   wakingPos: FrozenSpritePos|null,
 *   waitingPos: FrozenSpritePos|null,
 *   disconnectedPos: FrozenSpritePos|null,
 *   fillX: number,
 *   plainFillY: number,
 *   badgeFillY: number,
 *   plainShellPos: FrozenSpritePos|null,
 *   cutoutShellPos: Readonly<Record<'solar'|'plugged'|'bolt'|'unknown', FrozenSpritePos>>|null,
 *   badgePos: Readonly<Record<'solar'|'plugged'|'bolt'|'unknown', FrozenSpritePos>>|null,
 *   wifiTierPos: ReadonlyArray<FrozenSpritePos>|null,
 *   thermPos: FrozenSpritePos|null,
 *   clockY: number,
 *   clockRingPos: FrozenSpritePos|null,
 *   handsPosBySprite: Map<Readonly<{ width: number, height: number, mask: Uint8Array }>, FrozenSpritePos>|null
 * }>} CachedCardSlotDescriptor
 */

/**
 * Builds a Map of pre-frozen glyph style descriptors for the 6 semantic palette colors at `opacity`.
 *
 * @param {number} opacity - Foreground opacity (0..1).
 * @returns {Map<readonly number[], FrozenGlyphStyle>}
 */
function createGlyphStyleMap(opacity) {
  /** @type {Map<readonly number[], FrozenGlyphStyle>} */
  const map = new Map();
  for (const rgb of SEMANTIC_PALETTE) {
    map.set(rgb, Object.freeze({rgb, opacity, shadow: false}));
  }
  return map;
}

const STYLE_MAP_FULL = createGlyphStyleMap(STATUS_GLYPH_OPACITY);
const STYLE_MAP_MUTED = createGlyphStyleMap(BAT_NA_OPACITY);
const STYLE_MAP_DIM = createGlyphStyleMap(WIFI_NA_OPACITY);
const STYLE_WHITE_FULL = /** @type {FrozenGlyphStyle} */ (STYLE_MAP_FULL.get(COLOR_WHITE));
const STYLE_GREY_MUTED = /** @type {FrozenGlyphStyle} */ (STYLE_MAP_MUTED.get(COLOR_GREY));
const STYLE_GREY_DIM = /** @type {FrozenGlyphStyle} */ (STYLE_MAP_DIM.get(COLOR_GREY));
const STYLE_WHITE_DIM = /** @type {FrozenGlyphStyle} */ (STYLE_MAP_DIM.get(COLOR_WHITE));

/**
 * Resolves a pre-frozen glyph style descriptor from `styleMap`, caching non-palette RGB fallbacks.
 *
 * @param {Map<readonly number[], FrozenGlyphStyle>} styleMap - Pre-seeded style map for `opacity`.
 * @param {number} opacity - Foreground opacity (0..1).
 * @param {readonly number[]} rgb - Foreground RGB array.
 * @returns {FrozenGlyphStyle}
 */
function resolveGlyphStyle(styleMap, opacity, rgb) {
  let style = styleMap.get(rgb);
  if (!style) {
    style = Object.freeze({rgb, opacity, shadow: false});
    styleMap.set(rgb, style);
  }
  return style;
}

/** @type {{ x: number, y: number, w: number, rgb: readonly number[], alpha: number, keepMap: Uint8Array|null }} */
const batteryBarScratch = {
  x: 0,
  y: 0,
  w: 0,
  rgb: COLOR_WHITE,
  alpha: 0,
  keepMap: null,
};

/** @type {WeakMap<CardLayout, ReadonlyArray<CachedCardSlotDescriptor>>} */
const layoutSlotCache = new WeakMap();

/**
 * Builds a pre-frozen descriptor for a single CardLayout slot so per-frame painting allocates zero pos objects.
 *
 * @param {CardSlotLayout} slot - Layout slot geometry.
 * @param {boolean} showPowerSource - Whether power-source badges are enabled on the layout.
 * @returns {CachedCardSlotDescriptor}
 */
function buildCachedSlotDescriptor(slot, showPowerSource) {
  const sprites = LUCIDE_ICON_SPRITES;
  const isStatus = slot.kind === CARD_SLOT_KINDS.STATUS;
  const isBattery = slot.kind === CARD_SLOT_KINDS.BATTERY;
  const isWifi = slot.kind === CARD_SLOT_KINDS.WIFI;
  const isTemp = slot.kind === CARD_SLOT_KINDS.TEMPERATURE;
  const isClock = slot.kind === CARD_SLOT_KINDS.CLOCK;

  const plainTopY = Math.round(slot.cy - sprites.batteryShell.height / 2);
  const badgeTopY = plainTopY + BADGE_BATTERY_SHIFT_DOWN_Y;
  const badgeX = slot.x + POWER_BADGE_OFFSET_X;
  const badgeY = badgeTopY + POWER_BADGE_OFFSET_Y;
  const clockY = slot.cy - CLOCK_STD_SIZE / 2;

  return Object.freeze({
    kind: slot.kind,
    showPowerSource,
    standbyPos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.standby}) : null,
    livePos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.live}) : null,
    backfillPos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.backfill}) : null,
    wakingPos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.waking}) : null,
    waitingPos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.waiting}) : null,
    disconnectedPos: isStatus ? Object.freeze({x: slot.x, y: slot.y, sprite: sprites.status.disconnected}) : null,
    fillX: slot.x + BAT_FILL_X,
    plainFillY: plainTopY + BAT_FILL_Y,
    badgeFillY: badgeTopY + BAT_FILL_Y,
    plainShellPos: isBattery ? Object.freeze({x: slot.x, y: plainTopY, sprite: sprites.batteryShell}) : null,
    cutoutShellPos: isBattery
      ? Object.freeze({
          solar: Object.freeze({x: slot.x, y: badgeTopY, sprite: sprites.batteryCutout.solar}),
          plugged: Object.freeze({x: slot.x, y: badgeTopY, sprite: sprites.batteryCutout.plugged}),
          bolt: Object.freeze({x: slot.x, y: badgeTopY, sprite: sprites.batteryCutout.bolt}),
          unknown: Object.freeze({x: slot.x, y: badgeTopY, sprite: sprites.batteryCutout.unknown}),
        })
      : null,
    badgePos: isBattery
      ? Object.freeze({
          solar: Object.freeze({x: badgeX, y: badgeY, sprite: sprites.powerBadge15.solar}),
          plugged: Object.freeze({x: badgeX, y: badgeY, sprite: sprites.powerBadge15.plugged}),
          bolt: Object.freeze({x: badgeX, y: badgeY, sprite: sprites.powerBadge15.bolt}),
          unknown: Object.freeze({x: badgeX, y: badgeY, sprite: sprites.powerBadge15.unknown}),
        })
      : null,
    wifiTierPos: isWifi
      ? Object.freeze(sprites.wifiTiers.map((sprite) => Object.freeze({x: slot.x, y: slot.cy - WIFI_STD_HALF, sprite})))
      : null,
    thermPos: isTemp ? Object.freeze({x: slot.x, y: slot.cy - THERM_STD_HALF, sprite: sprites.thermometer}) : null,
    clockY,
    clockRingPos: isClock ? Object.freeze({x: slot.x, y: clockY, sprite: sprites.clockRing}) : null,
    handsPosBySprite: isClock ? new Map() : null,
  });
}

/**
 * Returns the cached array of pre-frozen slot descriptors for `layout`.
 *
 * @param {CardLayout} layout - Card layout.
 * @returns {ReadonlyArray<CachedCardSlotDescriptor>}
 */
function getCachedLayoutSlots(layout) {
  let cached = layoutSlotCache.get(layout);
  if (!cached) {
    cached = Object.freeze(layout.slots.map((slot) => buildCachedSlotDescriptor(slot, layout.showPowerSource)));
    layoutSlotCache.set(layout, cached);
  }
  return cached;
}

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
 * Resolves the pre-frozen status icon sprite position descriptor matching `statusKind`.
 *
 * @param {CachedCardSlotDescriptor} desc - Cached status slot descriptor.
 * @param {string} statusKind - Evaluated semantic status kind.
 * @returns {FrozenSpritePos}
 */
function resolveStatusSpritePos(desc, statusKind) {
  switch (statusKind) {
    case STATUS_KINDS.LIVE:
      return /** @type {FrozenSpritePos} */ (desc.livePos);
    case STATUS_KINDS.BACKFILL:
      return /** @type {FrozenSpritePos} */ (desc.backfillPos);
    case STATUS_KINDS.WAKING:
      return /** @type {FrozenSpritePos} */ (desc.wakingPos);
    case STATUS_KINDS.WAITING:
      return /** @type {FrozenSpritePos} */ (desc.waitingPos);
    case STATUS_KINDS.DISCONNECTED:
      return /** @type {FrozenSpritePos} */ (desc.disconnectedPos);
    default:
      return /** @type {FrozenSpritePos} */ (desc.standbyPos);
  }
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
 * Draws the Lucide contour battery shell, proportional charge fill, and optional top-right power badge
 * using pre-frozen cached slot descriptors.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CachedCardSlotDescriptor} desc - Cached battery slot descriptor.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state.
 */
function drawCachedBatterySlot(canvas, desc, st) {
  const badgeKind = resolveSlotBatteryBadge(desc.showPowerSource, st);
  const activeBadge = badgeKind !== POWER_BADGE_KINDS.NONE ? badgeKind : null;
  const hasBat = Boolean(st.hasBat);
  const charging = Boolean(st.charging);
  const lowCrit = hasBat && Boolean(st.economyMode) && !charging;
  const isPowered = charging || (activeBadge !== null && activeBadge !== POWER_BADGE_KINDS.UNKNOWN);
  const alertRgb = st.batRgb || COLOR_YELLOW;
  const shellRgb = !hasBat ? COLOR_GREY : lowCrit ? alertRgb : COLOR_WHITE;

  if (hasBat && st.batPct > 0) {
    batteryBarScratch.x = desc.fillX;
    batteryBarScratch.y = activeBadge ? desc.badgeFillY : desc.plainFillY;
    batteryBarScratch.w = Math.max(BAT_MIN_FILL_W, Math.round((BAT_FILL_MAX_W * st.batPct) / BAT_FILL_PCT_MAX));
    batteryBarScratch.rgb = lowCrit ? alertRgb : isPowered ? COLOR_BLUE : COLOR_WHITE;
    batteryBarScratch.alpha = lowCrit ? BAT_LOW_FILL_ALPHA : BAT_NORMAL_FILL_ALPHA;
    batteryBarScratch.keepMap = activeBadge ? LUCIDE_ICON_SPRITES.batteryFillKeep[activeBadge] : null;
    drawBatteryFillBar(canvas, batteryBarScratch);
  }

  const shellPos = activeBadge
    ? /** @type {Readonly<Record<'solar'|'plugged'|'bolt'|'unknown', FrozenSpritePos>>} */ (desc.cutoutShellPos)[
        activeBadge
      ]
    : /** @type {FrozenSpritePos} */ (desc.plainShellPos);
  const shellStyle = hasBat ? resolveGlyphStyle(STYLE_MAP_FULL, BAT_SHELL_OPACITY, shellRgb) : STYLE_GREY_MUTED;
  blitAlphaSprite(canvas, shellPos, shellStyle);

  if (activeBadge) {
    const badgePos = /** @type {Readonly<Record<'solar'|'plugged'|'bolt'|'unknown', FrozenSpritePos>>} */ (
      desc.badgePos
    )[activeBadge];
    blitAlphaSprite(canvas, badgePos, STYLE_WHITE_FULL);
  }
}

/**
 * Draws the 4-tier Lucide Wi-Fi fan using pre-frozen tier positions and palette styles.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CachedCardSlotDescriptor} desc - Cached Wi-Fi slot descriptor.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state.
 */
function drawCachedWifiSlot(canvas, desc, st) {
  const tierPos = /** @type {ReadonlyArray<FrozenSpritePos>} */ (desc.wifiTierPos);
  const hasSignal = Boolean(st.hasWifi || st.hasRssi);
  const weakAlert = hasSignal && st.wifiBars <= 1;
  const litStyle = resolveGlyphStyle(STYLE_MAP_FULL, WIFI_LIT_OPACITY, st.wifiRgb);
  const unlitStyle = hasSignal ? STYLE_WHITE_DIM : STYLE_GREY_DIM;

  for (let i = 0; i < tierPos.length; i++) {
    const lit = !hasSignal ? false : weakAlert ? i <= 1 : st.wifiBars >= i + 1;
    blitAlphaSprite(canvas, tierPos[i], lit ? litStyle : unlitStyle);
  }
}

/**
 * Draws the Lucide thermometer icon using pre-frozen position and palette styles.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CachedCardSlotDescriptor} desc - Cached thermometer slot descriptor.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry state.
 */
function drawCachedThermometerSlot(canvas, desc, st) {
  const pos = /** @type {FrozenSpritePos} */ (desc.thermPos);
  const style = st.hasTemp
    ? resolveGlyphStyle(STYLE_MAP_FULL, THERM_ACTIVE_OPACITY, st.tempRgb)
    : resolveGlyphStyle(STYLE_MAP_MUTED, THERM_NA_OPACITY, st.tempRgb);
  blitAlphaSprite(canvas, pos, style);
}

/**
 * Draws the Lucide hollow clock ring and cached dynamic HH:MM hands sprite using pre-frozen descriptors.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CachedCardSlotDescriptor} desc - Cached clock slot descriptor.
 * @param {string} seenVal - Formatted 'HH:MM' timestamp.
 */
function drawCachedClockSlot(canvas, desc, seenVal) {
  const hasSeen = Boolean(seenVal);
  const style = hasSeen ? STYLE_WHITE_FULL : STYLE_GREY_MUTED;
  blitAlphaSprite(canvas, /** @type {FrozenSpritePos} */ (desc.clockRingPos), style);

  const handsSprite = getClockHandsSprite(seenVal, CLOCK_STD_SIZE);
  const posCache = /** @type {Map<Readonly<{ width: number, height: number, mask: Uint8Array }>, FrozenSpritePos>} */ (
    desc.handsPosBySprite
  );
  let handsPos = posCache.get(handsSprite);
  if (!handsPos) {
    if (posCache.size >= MAX_CLOCK_POS_CACHE) {
      const oldest = posCache.keys().next().value;
      if (oldest !== undefined) {
        posCache.delete(oldest);
      }
    }
    handsPos = Object.freeze({
      x: /** @type {FrozenSpritePos} */ (desc.clockRingPos).x,
      y: desc.clockY,
      sprite: handsSprite,
    });
    posCache.set(handsSprite, handsPos);
  }
  blitAlphaSprite(canvas, handsPos, style);
}

/**
 * Draws every cached glyph slot of `layout` with optional status color override.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CardLayout} layout - Card layout whose slots are drawn.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry visual state.
 */
function drawSlotsInternal(canvas, layout, st) {
  const slots = getCachedLayoutSlots(layout);
  for (let i = 0; i < slots.length; i++) {
    const desc = slots[i];
    switch (desc.kind) {
      case CARD_SLOT_KINDS.STATUS:
        blitAlphaSprite(
          canvas,
          resolveStatusSpritePos(desc, st.statusKind),
          resolveGlyphStyle(STYLE_MAP_FULL, STATUS_GLYPH_OPACITY, st.statusRgb)
        );
        break;
      case CARD_SLOT_KINDS.BATTERY:
        drawCachedBatterySlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.WIFI:
        drawCachedWifiSlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.TEMPERATURE:
        drawCachedThermometerSlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.CLOCK:
        drawCachedClockSlot(canvas, desc, st.seenVal);
        break;
      default:
        break;
    }
  }
}

/**
 * Draws every glyph slot of a layout using calm-white override on the status glyph (for jewel-flooded pebbles).
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CardLayout} layout - Card layout whose slots are drawn.
 * @param {EvaluatedTelemetryVisualState} st - Evaluated telemetry visual state.
 */
function drawWhiteStatusGlyphSlots(canvas, layout, st) {
  const slots = getCachedLayoutSlots(layout);
  for (let i = 0; i < slots.length; i++) {
    const desc = slots[i];
    switch (desc.kind) {
      case CARD_SLOT_KINDS.STATUS:
        blitAlphaSprite(canvas, resolveStatusSpritePos(desc, st.statusKind), STYLE_WHITE_FULL);
        break;
      case CARD_SLOT_KINDS.BATTERY:
        drawCachedBatterySlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.WIFI:
        drawCachedWifiSlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.TEMPERATURE:
        drawCachedThermometerSlot(canvas, desc, st);
        break;
      case CARD_SLOT_KINDS.CLOCK:
        drawCachedClockSlot(canvas, desc, st.seenVal);
        break;
      default:
        break;
    }
  }
}

/**
 * Draws every glyph slot of a layout.
 *
 * @param {Uint8Array} canvas - Target YUV420p frame buffer.
 * @param {CardLayout} layout - Card layout whose slots are drawn.
 * @param {EvaluatedTelemetryVisualState|{
 *   st: EvaluatedTelemetryVisualState,
 *   statusRgbOverride: readonly number[]|null
 * }} stOrOpts - Evaluated telemetry state (or legacy `{st, statusRgbOverride}` bag).
 */
function drawGlyphSlots(canvas, layout, stOrOpts) {
  if ('st' in stOrOpts) {
    if (stOrOpts.statusRgbOverride === COLOR_WHITE) {
      drawWhiteStatusGlyphSlots(canvas, layout, stOrOpts.st);
      return;
    }
    if (stOrOpts.statusRgbOverride) {
      const slots = getCachedLayoutSlots(layout);
      const overrideStyle = resolveGlyphStyle(STYLE_MAP_FULL, STATUS_GLYPH_OPACITY, stOrOpts.statusRgbOverride);
      for (let i = 0; i < slots.length; i++) {
        const desc = slots[i];
        if (desc.kind === CARD_SLOT_KINDS.STATUS) {
          blitAlphaSprite(canvas, resolveStatusSpritePos(desc, stOrOpts.st.statusKind), overrideStyle);
        } else if (desc.kind === CARD_SLOT_KINDS.BATTERY) {
          drawCachedBatterySlot(canvas, desc, stOrOpts.st);
        } else if (desc.kind === CARD_SLOT_KINDS.WIFI) {
          drawCachedWifiSlot(canvas, desc, stOrOpts.st);
        } else if (desc.kind === CARD_SLOT_KINDS.TEMPERATURE) {
          drawCachedThermometerSlot(canvas, desc, stOrOpts.st);
        } else if (desc.kind === CARD_SLOT_KINDS.CLOCK) {
          drawCachedClockSlot(canvas, desc, stOrOpts.st.seenVal);
        }
      }
      return;
    }
    drawSlotsInternal(canvas, layout, stOrOpts.st);
    return;
  }
  drawSlotsInternal(canvas, layout, stOrOpts);
}

module.exports = {
  drawGlyphSlots,
  drawWhiteStatusGlyphSlots,
};
