// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * StatusCard domain model and CardLayoutBuilder encapsulating card theme/position/background
 * settings, pre-computed immutable card geometry (surfaces, slot coordinates, and bounds),
 * pre-rendered YUV420p card buffers, and Frigate motion/object mask polygon calculation.
 */
'use strict';

const {
  W,
  H,
  FRAME,
  CARD_THEMES,
  CARD_POSITIONS,
  CARD_STATUS_TITLES,
  GLOBAL_AUTO_FRIGATE_MASK,
  GLOBAL_CARD_SHOW_ON_LIVE,
  resolveCardConfig,
  resolveTelemetryConfig,
} = require('../config');

const CARD_CORNER_MARGIN_PX = 24;
const MASK_NORMALIZED_COORD_DECIMALS = 3;
const HUD_WIDTH_DENOMINATOR = 3;
const MIN_HUD_CARD_WIDTH = 240;

const MINIMAL_CARD_HEIGHT = 12;
const MINIMAL_PILL_WIDTH = 26;
const MINIMAL_DOT_SIZE = 12;
const MINIMAL_ITEM_GAP = 7;
const MINIMAL_CY_OFFSET = 6;

const GLANCE_CARD_HEIGHT = 44;
const GLANCE_CARD_PAD_X = 16;
const GLANCE_CARD_ITEM_GAP = 14;
const GLANCE_CY_OFFSET = 22;
const GLANCE_ICON_HALF_H = 12;
const GLANCE_STATUS_WIDTH = 24;
const GLANCE_BATTERY_WIDTH = 30;
const GLANCE_WIFI_WIDTH = 24;
const GLANCE_TEMP_WIDTH = 20;
const GLANCE_CLOCK_WIDTH = 24;

const PEBBLE_SIZE = 44;
const PEBBLES_GAP_PX = 8;
const PEBBLES_ICON_OFFSET_X = 10;
const PEBBLES_BATTERY_OFFSET_X = 9;
const PEBBLES_TEMP_OFFSET_X = 12;

const HUD_CARD_MAX_WIDTH = 832;
const HUD_CARD_HEIGHT = 76;
const FRIGATE_MASK_SAFETY_PAD_PX = 6;

const CARD_SLOT_KINDS = Object.freeze({
  STATUS: 'status',
  BATTERY: 'battery',
  WIFI: 'wifi',
  TEMPERATURE: 'temperature',
  CLOCK: 'clock',
});

const CARD_SLOT_STYLES = Object.freeze({
  PILL: 'pill',
  DOT: 'dot',
  GLYPH: 'glyph',
});

const CARD_SURFACE_ROLES = Object.freeze({
  CAPSULE: 'capsule',
  STATUS_PEBBLE: 'status_pebble',
  SENSOR_PEBBLE: 'sensor_pebble',
  HUD: 'hud',
});

/**
 * @typedef {Readonly<{ boxX: number, boxY: number, boxW: number, boxH: number }>} CardBox
 */

/**
 * @typedef {Readonly<{
 *   role: string,
 *   boxX: number,
 *   boxY: number,
 *   boxW: number,
 *   boxH: number
 * }>} CardSurfaceLayout
 */

/**
 * @typedef {Readonly<{
 *   kind: string,
 *   style: string,
 *   x: number,
 *   y: number,
 *   cy: number,
 *   width: number
 * }>} CardSlotLayout
 */

/**
 * @typedef {Readonly<{
 *   theme: string,
 *   position: string,
 *   isCorner: boolean,
 *   isVisible: boolean,
 *   isDynamic: boolean,
 *   hasExtendedTelemetry: boolean,
 *   showPowerSource: boolean,
 *   box: CardBox|null,
 *   maskBounds: CardBox|null,
 *   surfaces: ReadonlyArray<CardSurfaceLayout>,
 *   slots: ReadonlyArray<CardSlotLayout>
 * }>} CardLayout
 */

/** @type {ReadonlyArray<CardSurfaceLayout>} */
const EMPTY_SURFACES = Object.freeze([]);
/** @type {ReadonlyArray<CardSlotLayout>} */
const EMPTY_SLOTS = Object.freeze([]);

/**
 * Capabilities of each theme: whether it paints anything, whether it repaints every frame from live diagnostics
 * (so it also overlays live video at any position), and whether it can show temperature and last-seen slots.
 *
 * @type {Readonly<Record<string, Readonly<{ isVisible: boolean, isDynamic: boolean, hasExtendedTelemetry: boolean }>>>}
 */
const CARD_THEME_TRAITS = Object.freeze({
  [CARD_THEMES.NONE]: Object.freeze({isVisible: false, isDynamic: false, hasExtendedTelemetry: false}),
  [CARD_THEMES.MINIMAL]: Object.freeze({isVisible: true, isDynamic: false, hasExtendedTelemetry: false}),
  [CARD_THEMES.GLANCE]: Object.freeze({isVisible: true, isDynamic: false, hasExtendedTelemetry: true}),
  [CARD_THEMES.PEBBLES]: Object.freeze({isVisible: true, isDynamic: false, hasExtendedTelemetry: true}),
  [CARD_THEMES.HUD]: Object.freeze({isVisible: true, isDynamic: true, hasExtendedTelemetry: true}),
});

/**
 * Freezes the CardLayout value object of a theme, deriving the corner flag, Frigate mask bounds, and capabilities
 * from its box, placement, and CARD_THEME_TRAITS.
 *
 * @param {string} theme - Resolved card theme.
 * @param {string} position - Normalized card placement.
 * @param {{
 *   showPowerSource: boolean,
 *   box: CardBox|null,
 *   surfaces: ReadonlyArray<CardSurfaceLayout>,
 *   slots: ReadonlyArray<CardSlotLayout>
 * }} parts - Theme-specific geometry.
 * @returns {CardLayout}
 */
function makeCardLayout(theme, position, parts) {
  const isCorner = Boolean(parts.box) && position !== CARD_POSITIONS.CENTER;
  return Object.freeze({
    theme,
    position,
    isCorner,
    ...CARD_THEME_TRAITS[theme],
    showPowerSource: parts.showPowerSource,
    box: parts.box,
    maskBounds: isCorner ? parts.box : null,
    surfaces: parts.surfaces,
    slots: parts.slots,
  });
}

/**
 * Computes the top-left (boxX, boxY) coordinates for a card of size (boxW, boxH)
 * based on the configured card_position.
 *
 * @param {string} position - Normalized position string.
 * @param {number} boxW - Card width in pixels.
 * @param {number} boxH - Card height in pixels.
 * @returns {Readonly<{ boxX: number, boxY: number }>}
 */
function getCardBoxCoords(position, boxW, boxH) {
  const margin = CARD_CORNER_MARGIN_PX;
  const centerBoxX = Math.round((W - boxW) / 2) & ~1;
  switch (position) {
    case CARD_POSITIONS.TOP_LEFT:
      return Object.freeze({boxX: margin, boxY: margin});
    case CARD_POSITIONS.TOP_CENTER:
      return Object.freeze({boxX: centerBoxX, boxY: margin});
    case CARD_POSITIONS.TOP_RIGHT:
      return Object.freeze({boxX: W - boxW - margin, boxY: margin});
    case CARD_POSITIONS.BOTTOM_LEFT:
      return Object.freeze({boxX: margin, boxY: H - boxH - margin});
    case CARD_POSITIONS.BOTTOM_CENTER:
      return Object.freeze({boxX: centerBoxX, boxY: H - boxH - margin});
    case CARD_POSITIONS.BOTTOM_RIGHT:
      return Object.freeze({boxX: W - boxW - margin, boxY: H - boxH - margin});
    case CARD_POSITIONS.CENTER:
    default:
      return Object.freeze({
        boxX: centerBoxX,
        boxY: Math.round((H - boxH) / 2) & ~1,
      });
  }
}

/**
 * Computes the bounding box { boxX, boxY, boxW, boxH } for the diagnostic "hud" theme
 * at the configured card_position, strictly capped at <= 2/3 of the frame width.
 *
 * @param {string} position - Normalized card_position string.
 * @returns {CardBox}
 */
function computeHudCardBounds(position) {
  const maxTwoThirds = Math.floor((W * 2) / HUD_WIDTH_DENOMINATOR) & ~1;
  const boxW = Math.min(HUD_CARD_MAX_WIDTH, Math.max(MIN_HUD_CARD_WIDTH, maxTwoThirds));
  const boxH = HUD_CARD_HEIGHT;
  const {boxX, boxY} = getCardBoxCoords(position, boxW, boxH);
  return Object.freeze({boxX, boxY, boxW, boxH});
}

/**
 * Collects the ordered visible glyph descriptors for the "glance" and "pebbles" themes.
 *
 * @param {{
 *   showBat: boolean,
 *   showWifi: boolean,
 *   showTemp: boolean,
 *   showClock: boolean
 * }} flags - Enabled telemetry icon flags.
 * @returns {Array<{ kind: string, width: number, pebbleOffsetX: number, role: string }>}
 */
function collectRichThemeSpecs(flags) {
  /** @type {Array<{ kind: string, width: number, pebbleOffsetX: number, role: string }>} */
  const specs = [
    {
      kind: CARD_SLOT_KINDS.STATUS,
      width: GLANCE_STATUS_WIDTH,
      pebbleOffsetX: PEBBLES_ICON_OFFSET_X,
      role: CARD_SURFACE_ROLES.STATUS_PEBBLE,
    },
  ];
  if (flags.showBat) {
    specs.push({
      kind: CARD_SLOT_KINDS.BATTERY,
      width: GLANCE_BATTERY_WIDTH,
      pebbleOffsetX: PEBBLES_BATTERY_OFFSET_X,
      role: CARD_SURFACE_ROLES.SENSOR_PEBBLE,
    });
  }
  if (flags.showWifi) {
    specs.push({
      kind: CARD_SLOT_KINDS.WIFI,
      width: GLANCE_WIFI_WIDTH,
      pebbleOffsetX: PEBBLES_ICON_OFFSET_X,
      role: CARD_SURFACE_ROLES.SENSOR_PEBBLE,
    });
  }
  if (flags.showTemp) {
    specs.push({
      kind: CARD_SLOT_KINDS.TEMPERATURE,
      width: GLANCE_TEMP_WIDTH,
      pebbleOffsetX: PEBBLES_TEMP_OFFSET_X,
      role: CARD_SURFACE_ROLES.SENSOR_PEBBLE,
    });
  }
  if (flags.showClock) {
    specs.push({
      kind: CARD_SLOT_KINDS.CLOCK,
      width: GLANCE_CLOCK_WIDTH,
      pebbleOffsetX: PEBBLES_ICON_OFFSET_X,
      role: CARD_SURFACE_ROLES.SENSOR_PEBBLE,
    });
  }
  return specs;
}

/**
 * Builds the backgroundless "minimal" card layout (stadium status pill + optional battery and Wi-Fi dots).
 *
 * @param {string} position - Normalized card placement.
 * @param {{ showBat: boolean, showWifi: boolean, showPowerSource: boolean }} flags - Enabled slot flags.
 * @returns {CardLayout}
 */
function buildMinimalCardLayout(position, flags) {
  /** @type {Array<{ kind: string, style: string, relX: number, width: number }>} */
  const relSlots = [{kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.PILL, relX: 0, width: MINIMAL_PILL_WIDTH}];
  let cursor = MINIMAL_PILL_WIDTH;
  if (flags.showBat) {
    cursor += MINIMAL_ITEM_GAP;
    relSlots.push({kind: CARD_SLOT_KINDS.BATTERY, style: CARD_SLOT_STYLES.DOT, relX: cursor, width: MINIMAL_DOT_SIZE});
    cursor += MINIMAL_DOT_SIZE;
  }
  if (flags.showWifi) {
    cursor += MINIMAL_ITEM_GAP;
    relSlots.push({kind: CARD_SLOT_KINDS.WIFI, style: CARD_SLOT_STYLES.DOT, relX: cursor, width: MINIMAL_DOT_SIZE});
    cursor += MINIMAL_DOT_SIZE;
  }

  const boxW = cursor;
  const boxH = MINIMAL_CARD_HEIGHT;
  const {boxX, boxY} = getCardBoxCoords(position, boxW, boxH);
  const box = Object.freeze({boxX, boxY, boxW, boxH});
  const cy = boxY + MINIMAL_CY_OFFSET;
  const slots = Object.freeze(
    relSlots.map((item) =>
      Object.freeze({
        kind: item.kind,
        style: item.style,
        x: boxX + item.relX,
        y: boxY,
        cy,
        width: item.width,
      })
    )
  );

  return makeCardLayout(CARD_THEMES.MINIMAL, position, {
    showPowerSource: flags.showPowerSource,
    box,
    surfaces: EMPTY_SURFACES,
    slots,
  });
}

/**
 * Builds the single-capsule "glance" card layout.
 *
 * @param {string} position - Normalized card placement.
 * @param {{
 *   showBat: boolean,
 *   showPowerSource: boolean,
 *   showWifi: boolean,
 *   showTemp: boolean,
 *   showClock: boolean
 * }} flags - Enabled slot flags.
 * @returns {CardLayout}
 */
function buildGlanceCardLayout(position, flags) {
  const specs = collectRichThemeSpecs(flags);
  let contentW = 0;
  for (let i = 0; i < specs.length; i++) {
    contentW += specs[i].width;
  }
  contentW += GLANCE_CARD_ITEM_GAP * (specs.length - 1);
  const boxW = (contentW + GLANCE_CARD_PAD_X * 2 + 1) & ~1;
  const boxH = GLANCE_CARD_HEIGHT;
  const {boxX, boxY} = getCardBoxCoords(position, boxW, boxH);
  const box = Object.freeze({boxX, boxY, boxW, boxH});
  const cy = boxY + GLANCE_CY_OFFSET;
  const iconTopY = cy - GLANCE_ICON_HALF_H;

  let cursorX = boxX + GLANCE_CARD_PAD_X;
  const slots = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    slots.push(
      Object.freeze({
        kind: spec.kind,
        style: CARD_SLOT_STYLES.GLYPH,
        x: cursorX,
        y: iconTopY,
        cy,
        width: spec.width,
      })
    );
    cursorX += spec.width + GLANCE_CARD_ITEM_GAP;
  }

  const surfaces = Object.freeze([Object.freeze({role: CARD_SURFACE_ROLES.CAPSULE, boxX, boxY, boxW, boxH})]);

  return makeCardLayout(CARD_THEMES.GLANCE, position, {
    showPowerSource: flags.showPowerSource,
    box,
    surfaces,
    slots: Object.freeze(slots),
  });
}

/**
 * Builds the multi-pebble "pebbles" card layout with separate 44x44 circular crystal surfaces.
 *
 * @param {string} position - Normalized card placement.
 * @param {{
 *   showBat: boolean,
 *   showPowerSource: boolean,
 *   showWifi: boolean,
 *   showTemp: boolean,
 *   showClock: boolean
 * }} flags - Enabled slot flags.
 * @returns {CardLayout}
 */
function buildPebblesCardLayout(position, flags) {
  const specs = collectRichThemeSpecs(flags);
  const gapPx = specs.length > 1 ? PEBBLES_GAP_PX : 0;
  const boxW = specs.length * PEBBLE_SIZE + gapPx * (specs.length - 1);
  const boxH = PEBBLE_SIZE;
  const {boxX, boxY} = getCardBoxCoords(position, boxW, boxH);
  const box = Object.freeze({boxX, boxY, boxW, boxH});
  const cy = boxY + GLANCE_CY_OFFSET;
  const iconTopY = cy - GLANCE_ICON_HALF_H;

  const surfaces = [];
  const slots = [];
  let pebbleX = boxX;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    surfaces.push(
      Object.freeze({
        role: spec.role,
        boxX: pebbleX,
        boxY,
        boxW: PEBBLE_SIZE,
        boxH: PEBBLE_SIZE,
      })
    );
    slots.push(
      Object.freeze({
        kind: spec.kind,
        style: CARD_SLOT_STYLES.GLYPH,
        x: pebbleX + spec.pebbleOffsetX,
        y: iconTopY,
        cy,
        width: spec.width,
      })
    );
    pebbleX += PEBBLE_SIZE + gapPx;
  }

  return makeCardLayout(CARD_THEMES.PEBBLES, position, {
    showPowerSource: flags.showPowerSource,
    box,
    surfaces: Object.freeze(surfaces),
    slots: Object.freeze(slots),
  });
}

/**
 * Builds the diagnostic "hud" card surface layout.
 *
 * @param {string} position - Normalized card placement.
 * @param {{ showPowerSource: boolean }} flags - Enabled slot flags.
 * @returns {CardLayout}
 */
function buildHudCardLayout(position, flags) {
  const box = computeHudCardBounds(position);
  const surfaces = Object.freeze([
    Object.freeze({
      role: CARD_SURFACE_ROLES.HUD,
      boxX: box.boxX,
      boxY: box.boxY,
      boxW: box.boxW,
      boxH: box.boxH,
    }),
  ]);
  return makeCardLayout(CARD_THEMES.HUD, position, {
    showPowerSource: flags.showPowerSource,
    box,
    surfaces,
    slots: EMPTY_SLOTS,
  });
}

/**
 * Builds the layout of the hidden "none" theme: no box, surfaces, or slots.
 *
 * @param {string} position - Normalized card placement.
 * @returns {CardLayout}
 */
function buildNoneCardLayout(position) {
  return makeCardLayout(CARD_THEMES.NONE, position, {
    showPowerSource: false,
    box: null,
    surfaces: EMPTY_SURFACES,
    slots: EMPTY_SLOTS,
  });
}

/**
 * Layout builder per theme; unknown themes fall back to "minimal".
 *
 * @type {Readonly<Record<string, (position: string, flags: {
 *   showBat: boolean,
 *   showPowerSource: boolean,
 *   showWifi: boolean,
 *   showTemp: boolean,
 *   showClock: boolean,
 * }) => CardLayout>>}
 */
const CARD_LAYOUT_BUILDERS = Object.freeze({
  [CARD_THEMES.NONE]: buildNoneCardLayout,
  [CARD_THEMES.MINIMAL]: buildMinimalCardLayout,
  [CARD_THEMES.GLANCE]: buildGlanceCardLayout,
  [CARD_THEMES.PEBBLES]: buildPebblesCardLayout,
  [CARD_THEMES.HUD]: buildHudCardLayout,
});

/**
 * Fluent immutable builder computing status card screen bounds, Frigate corner mask bounds,
 * background crystal/HUD surfaces, and per-slot glyph coordinates from (theme, position) and
 * enabled telemetry flags. Built once per StatusCard so mask sync and frame rendering share
 * a single source of truth with zero per-frame allocations.
 */
class CardLayoutBuilder {
  /**
   * @param {string} [theme=CARD_THEMES.MINIMAL] - Resolved card theme.
   * @param {string} [position=CARD_POSITIONS.BOTTOM_LEFT] - Resolved card placement.
   */
  constructor(theme = CARD_THEMES.MINIMAL, position = CARD_POSITIONS.BOTTOM_LEFT) {
    /** @type {string} */
    this._theme = String(theme || CARD_THEMES.MINIMAL);
    /** @type {string} */
    this._position = String(position || CARD_POSITIONS.BOTTOM_LEFT);
    /** @type {boolean} */
    this._showBattery = false;
    /** @type {boolean} */
    this._showPowerSource = false;
    /** @type {boolean} */
    this._showWifi = false;
    /** @type {boolean} */
    this._showTemperature = false;
    /** @type {boolean} */
    this._showClock = false;
  }

  /**
   * Creates a new CardLayoutBuilder for the given theme and placement.
   *
   * @param {string} theme - Card theme ('none', 'minimal', 'glance', 'pebbles', or 'hud').
   * @param {string} [position=CARD_POSITIONS.BOTTOM_LEFT] - Card placement.
   * @returns {CardLayoutBuilder}
   */
  static forTheme(theme, position = CARD_POSITIONS.BOTTOM_LEFT) {
    return new CardLayoutBuilder(theme, position);
  }

  /**
   * Enables or disables the battery slot (and its optional top-right power-source badge).
   *
   * @param {boolean} enabled - Whether the battery indicator is visible.
   * @param {boolean} [showPowerSource=true] - Whether power-source badges are enabled when charging.
   * @returns {CardLayoutBuilder}
   */
  withBattery(enabled, showPowerSource = true) {
    const on = Boolean(enabled);
    this._showBattery = on;
    this._showPowerSource = Boolean(on && showPowerSource);
    return this;
  }

  /**
   * Enables or disables the Wi-Fi signal slot.
   *
   * @param {boolean} enabled - Whether the Wi-Fi indicator is visible.
   * @returns {CardLayoutBuilder}
   */
  withWifi(enabled) {
    this._showWifi = Boolean(enabled);
    return this;
  }

  /**
   * Enables or disables the thermometer slot (ignored by "minimal").
   *
   * @param {boolean} enabled - Whether the temperature indicator is visible.
   * @returns {CardLayoutBuilder}
   */
  withTemperature(enabled) {
    this._showTemperature = Boolean(enabled);
    return this;
  }

  /**
   * Enables or disables the last-seen analog clock slot (ignored by "minimal").
   *
   * @param {boolean} enabled - Whether the clock indicator is visible.
   * @returns {CardLayoutBuilder}
   */
  withClock(enabled) {
    this._showClock = Boolean(enabled);
    return this;
  }

  /**
   * Applies all slot visibility flags from a resolved telemetry configuration object.
   *
   * @param {Record<string, boolean>|null|undefined} telCfg - Resolved telemetry config from resolveTelemetryConfig().
   * @returns {CardLayoutBuilder}
   */
  withTelemetry(telCfg) {
    const on = Boolean(telCfg && telCfg.enabled);
    return this.withBattery(on && Boolean(telCfg && telCfg.battery), on && Boolean(telCfg && telCfg.powerSource))
      .withWifi(on && Boolean(telCfg && telCfg.wifi))
      .withTemperature(on && Boolean(telCfg && telCfg.temperature))
      .withClock(on && Boolean(telCfg && telCfg.lastSeen));
  }

  /**
   * Resolves and deeply freezes the CardLayout value object.
   *
   * @returns {CardLayout}
   */
  build() {
    const flags = {
      showBat: this._showBattery,
      showPowerSource: this._showPowerSource,
      showWifi: this._showWifi,
      showTemp: this._showTemperature,
      showClock: this._showClock,
    };

    const buildLayout = CARD_LAYOUT_BUILDERS[this._theme] || buildMinimalCardLayout;
    return buildLayout(this._position, flags);
  }
}

/**
 * Computes the individual 44x44 crystal pebble widths (Status, Battery, Wi-Fi, Temperature, Clock),
 * inter-pebble gap, and total bounding width for the "pebbles" theme via CardLayoutBuilder.
 *
 * @param {{ showBat?: boolean, showWifi?: boolean, showTemp?: boolean, showClock?: boolean }} [flags={}] - Icon flags.
 * @returns {Readonly<{
 *   statusW: number,
 *   batW: number,
 *   wifiW: number,
 *   tempW: number,
 *   clockW: number,
 *   gapPx: number,
 *   pebbleWidths: ReadonlyArray<number>,
 *   totalW: number
 * }>}
 */
function computePebblesCardWidths(flags = {}) {
  const layout = CardLayoutBuilder.forTheme(CARD_THEMES.PEBBLES, CARD_POSITIONS.BOTTOM_LEFT)
    .withBattery(Boolean(flags.showBat))
    .withWifi(Boolean(flags.showWifi))
    .withTemperature(Boolean(flags.showTemp))
    .withClock(Boolean(flags.showClock))
    .build();
  const pebbleWidths = Object.freeze(layout.surfaces.map((s) => s.boxW));
  const gapPx = pebbleWidths.length > 1 ? PEBBLES_GAP_PX : 0;
  return Object.freeze({
    statusW: PEBBLE_SIZE,
    batW: flags.showBat ? PEBBLE_SIZE : 0,
    wifiW: flags.showWifi ? PEBBLE_SIZE : 0,
    tempW: flags.showTemp ? PEBBLE_SIZE : 0,
    clockW: flags.showClock ? PEBBLE_SIZE : 0,
    gapPx,
    pebbleWidths,
    totalW: layout.box ? layout.box.boxW : PEBBLE_SIZE,
  });
}

/**
 * Domain model representing a camera's status overlay card configuration, geometry, and frame buffers.
 */
class StatusCard {
  /**
   * @param {import('../config/camera-config').CameraConfig|Record<string, unknown>} [rawCamCfg={}] - Camera entry from
   *   resolveCameraConfig() or config.yaml.
   */
  constructor(rawCamCfg = {}) {
    const resolved = resolveCardConfig(rawCamCfg);
    const telemetryConfig = resolveTelemetryConfig(rawCamCfg);
    const rec = /** @type {Record<string, unknown>} */ (rawCamCfg);
    this.config = resolved;
    this._telemetryConfig = telemetryConfig;
    this.theme = resolved.theme;
    this.position = resolved.position;
    this.sleepScreen = resolved.sleepScreen;
    /** @type {CardLayout} */
    this.layout = CardLayoutBuilder.forTheme(this.theme, this.position).withTelemetry(telemetryConfig).build();

    this.autoFrigateMask = typeof rec.autoFrigateMask === 'boolean' ? rec.autoFrigateMask : GLOBAL_AUTO_FRIGATE_MASK;
    this.showOnLive = typeof rec.cardShowOnLive === 'boolean' ? rec.cardShowOnLive : GLOBAL_CARD_SHOW_ON_LIVE;
    this._configSummary = Object.freeze({
      card_theme: this.theme,
      card_position: this.layout.isVisible ? this.position : null,
      sleep_screen: this.sleepScreen,
      card_show_on_live: this.supportsLiveCardOverlay() ? Boolean(this.showOnLive) : null,
    });
    this.lastSyncedMaskPoly = '';
    this.suppressLiveCard = false;

    /** @type {Buffer[]|null} */
    this.liveOverlayBufs = null;
    this.liveOverlayIdx = 0;
    /** @type {Uint8Array} */
    this.asleep = Buffer.allocUnsafe(FRAME);
    /** @type {Uint8Array|null} */
    this._waking = null;
    /** @type {Uint8Array|null} */
    this._busy = null;
    this._wakingDirty = true;
    this._busyDirty = true;
    /** @type {((titleText: string, targetBuf: Uint8Array) => Uint8Array)|null} */
    this._lazyRenderFn = null;
  }

  /**
   * Returns the pre-computed immutable card layout built at startup.
   *
   * @returns {CardLayout}
   */
  getLayout() {
    return this.layout;
  }

  /**
   * Returns the resolved status card configuration ({ theme, position, sleepScreen }).
   *
   * @returns {{ theme: string, position: string, sleepScreen: string }}
   */
  getConfig() {
    return this.config;
  }

  /**
   * Returns the resolved sleep_screen mode ('snapshot', 'slate', or 'black').
   *
   * @returns {string}
   */
  getSleepScreen() {
    return this.sleepScreen;
  }

  /**
   * Formats the card theme and placement summary (for example 'glance@top-left').
   *
   * @param {string} [sep='@'] - Separator character.
   * @returns {string}
   */
  formatPlacementSummary(sep = '@') {
    return this.theme + sep + this.position;
  }

  /**
   * Returns true when automatic Frigate motion/object mask synchronization is enabled.
   *
   * @returns {boolean}
   */
  hasAutoFrigateMask() {
    return Boolean(this.autoFrigateMask);
  }

  /**
   * Returns true once a non-empty Frigate mask polygon has been synced.
   *
   * @returns {boolean}
   */
  hasSyncedMaskPolygon() {
    return Boolean(this.lastSyncedMaskPoly);
  }

  /**
   * Returns true when poly matches the last synced Frigate mask polygon.
   *
   * @param {string} poly - Candidate normalized polygon string.
   * @returns {boolean}
   */
  matchesSyncedMaskPolygon(poly) {
    return this.lastSyncedMaskPoly === poly;
  }

  /**
   * Returns true when live card rendering is temporarily suppressed for clean event snapshots.
   *
   * @returns {boolean}
   */
  isLiveCardSuppressed() {
    return Boolean(this.suppressLiveCard);
  }

  /**
   * Updates whether live card rendering is temporarily suppressed.
   *
   * @param {boolean} suppressed - Suppression flag.
   */
  setLiveCardSuppressed(suppressed) {
    this.suppressLiveCard = Boolean(suppressed);
  }

  /**
   * Clears live card suppression if active, returning true when cleared.
   *
   * @returns {boolean}
   */
  disableLiveCardSuppression() {
    if (this.suppressLiveCard) {
      this.suppressLiveCard = false;
      return true;
    }
    return false;
  }

  /**
   * Returns the pre-allocated YUV420p sleeping status card buffer.
   *
   * @returns {Uint8Array}
   */
  getAsleepBuffer() {
    return this.asleep;
  }

  /**
   * Returns the YUV420p waking status card buffer (allocating and rendering lazily on first read).
   *
   * @returns {Uint8Array}
   */
  getWakingBuffer() {
    return this.waking;
  }

  /**
   * Returns the YUV420p busy/waiting status card buffer (allocating and rendering lazily on first read).
   *
   * @returns {Uint8Array}
   */
  getBusyBuffer() {
    return this.busy;
  }

  /**
   * Returns the alternating two-slot live overlay scratch buffers (or null before first live overlay).
   *
   * @returns {Buffer[]|null}
   */
  getLiveOverlayBuffers() {
    return this.liveOverlayBufs;
  }

  /**
   * Returns the waking status card frame buffer, allocating and rendering it on first access.
   *
   * @returns {Uint8Array}
   */
  get waking() {
    if (!this._waking) {
      this._waking = Buffer.allocUnsafe(FRAME);
      this._wakingDirty = true;
    }
    if (this._wakingDirty && this._lazyRenderFn) {
      this._wakingDirty = false;
      this._lazyRenderFn(CARD_STATUS_TITLES.WAKING_UP, this._waking);
    }
    return this._waking;
  }

  /**
   * Returns the busy/waiting status card frame buffer, allocating and rendering it on first access.
   *
   * @returns {Uint8Array}
   */
  get busy() {
    if (!this._busy) {
      this._busy = Buffer.allocUnsafe(FRAME);
      this._busyDirty = true;
    }
    if (this._busyDirty && this._lazyRenderFn) {
      this._busyDirty = false;
      this._lazyRenderFn(CARD_STATUS_TITLES.WAITING, this._busy);
    }
    return this._busy;
  }

  /**
   * Returns the already-allocated waking card buffer, or null if it has not been requested yet.
   *
   * @returns {Uint8Array|null}
   */
  peekWakingBuffer() {
    return this._waking;
  }

  /**
   * Returns the already-allocated busy card buffer, or null if it has not been requested yet.
   *
   * @returns {Uint8Array|null}
   */
  peekBusyBuffer() {
    return this._busy;
  }

  /**
   * Registers the on-demand render callback used when waking or busy buffers are first read.
   *
   * @param {((titleText: string, targetBuf: Uint8Array) => Uint8Array)|null} fn - Lazy render callback.
   */
  setLazyCardRenderer(fn) {
    this._lazyRenderFn = typeof fn === 'function' ? fn : null;
  }

  /**
   * Returns true if the card uses a visible theme placed along the frame perimeter (non-center).
   *
   * @returns {boolean}
   */
  isCorner() {
    return this.layout.isCorner;
  }

  /**
   * Returns true if this card theme and placement can render an overlay during live streaming.
   *
   * @returns {boolean}
   */
  supportsLiveCardOverlay() {
    return this.layout.isDynamic || this.isCorner();
  }

  /**
   * Returns true when the theme repaints every frame from live diagnostics and live overlays are not suppressed
   * for a clean Frigate event snapshot.
   *
   * @returns {boolean}
   */
  hasDynamicOverlay() {
    return this.layout.isDynamic && !this.suppressLiveCard;
  }

  /**
   * Returns the sanitized StatusCard configuration fields for GET /api/config, using null
   * for placement and live-overlay flags that are inactive under the resolved theme or position.
   *
   * @returns {Readonly<{
   *   card_theme: string,
   *   card_position: string|null,
   *   sleep_screen: string,
   *   card_show_on_live: boolean|null
   * }>}
   */
  toConfigSummary() {
    return this._configSummary;
  }

  /**
   * Returns true if the corner card should be composited onto live video frames.
   *
   * @returns {boolean}
   */
  shouldOverlayOnLive() {
    return Boolean(this.showOnLive && !this.suppressLiveCard && this.isCorner());
  }

  /**
   * Returns true if the given non-empty polygon is already synced and intact in Frigate.
   *
   * @param {string} poly - Normalized polygon string.
   * @param {boolean} masksIntact - Whether Frigate motion and object masks match poly.
   * @returns {boolean}
   */
  isMaskSynced(poly, masksIntact) {
    return Boolean(poly && this.lastSyncedMaskPoly === poly && masksIntact);
  }

  /**
   * Clears the cached Frigate mask polygon so the next sync cycle re-verifies Frigate config.
   */
  resetMaskSync() {
    this.lastSyncedMaskPoly = '';
  }

  /**
   * Records the normalized polygon string that was verified or applied in Frigate.
   *
   * @param {string} poly - Normalized polygon coordinates.
   */
  markMaskSynced(poly) {
    this.lastSyncedMaskPoly = poly;
  }

  /**
   * Stores the pre-rendered YUV420p status card buffers (asleep, and optional waking/busy).
   *
   * @param {{ asleep: Uint8Array, waking?: Uint8Array|null, busy?: Uint8Array|null }} rendered - Rendered card buffers.
   */
  setRenderedFrames(rendered) {
    this.asleep = rendered.asleep;
    if (rendered.waking) {
      this._waking = rendered.waking;
      this._wakingDirty = false;
    } else {
      this._wakingDirty = true;
    }
    if (rendered.busy) {
      this._busy = rendered.busy;
      this._busyDirty = false;
    } else {
      this._busyDirty = true;
    }
  }

  /**
   * Copies a raw live YUV420p video frame into the next alternating scratch buffer for corner card
   * compositing so an in-flight encoder pipe write is never mutated mid-frame.
   *
   * @param {Uint8Array} rawFrame - Source YUV420p frame buffer.
   * @returns {Uint8Array} Scratch buffer containing a copy of rawFrame.
   */
  prepareLiveOverlayBuffer(rawFrame) {
    if (!this.liveOverlayBufs) {
      this.liveOverlayBufs = [Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME)];
    }
    this.liveOverlayIdx = (this.liveOverlayIdx + 1) & 1;
    const targetBuf = this.liveOverlayBufs[this.liveOverlayIdx];
    targetBuf.set(rawFrame);
    return targetBuf;
  }

  /**
   * Returns the worst-case corner bounding box { boxX, boxY, boxW, boxH } for this StatusCard,
   * or null if the card is centered or hidden.
   *
   * @param {import("./telemetry").Telemetry|null} [telemetry=null] - Optional Telemetry override.
   * @returns {CardBox|null}
   */
  getBounds(telemetry = null) {
    const telCfg = telemetry ? telemetry.getConfig() : null;
    if (telCfg && telCfg !== this._telemetryConfig) {
      return CardLayoutBuilder.forTheme(this.theme, this.position).withTelemetry(telCfg).build().maskBounds;
    }
    return this.layout.maskBounds;
  }

  /**
   * Computes the normalized Frigate mask polygon string for this StatusCard.
   *
   * @param {import("./telemetry").Telemetry|null} [telemetry=null] - Optional Telemetry override.
   * @returns {string}
   */
  computeMaskPolygon(telemetry = null) {
    const bounds = this.getBounds(telemetry);
    if (!bounds) {
      return '';
    }
    const pad = FRIGATE_MASK_SAFETY_PAD_PX;
    const x0 = Math.max(0, (bounds.boxX - pad) / W).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
    const y0 = Math.max(0, (bounds.boxY - pad) / H).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
    const x1 = Math.min(1, (bounds.boxX + bounds.boxW + pad) / W).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
    const y1 = Math.min(1, (bounds.boxY + bounds.boxH + pad) / H).toFixed(MASK_NORMALIZED_COORD_DECIMALS);
    return x0 + ',' + y0 + ',' + x0 + ',' + y1 + ',' + x1 + ',' + y1 + ',' + x1 + ',' + y0;
  }
}

module.exports = {
  CARD_SLOT_KINDS,
  CARD_SLOT_STYLES,
  CARD_SURFACE_ROLES,
  CardLayoutBuilder,
  StatusCard,
  computePebblesCardWidths,
};
