/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the per-theme card renderers and their layout-keyed registry (src/overlay/themes/*).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('../../helpers/test-env');
const {FRAME, CARD_THEMES, FRAME_STAGE_MARKERS} = require('../../../src/config');
const {DebugHudBuilder} = require('../../../src/domain/camera/debug-hud');
const {CardLayoutBuilder} = require('../../../src/domain/status-card');
const {evaluateTelemetryState} = require('../../../src/domain/telemetry');
const {rendererFor} = require('../../../src/overlay/themes');

const BLANK_LUMA = 0x40;
const ALL_TELEMETRY = {enabled: true, battery: true, powerSource: true, wifi: true, rssi: true};

/**
 * Builds the layout of a theme with battery and Wi-Fi slots enabled.
 *
 * @param {string} theme - card_theme value.
 * @returns {import('../../../src/domain/status-card').CardLayout}
 */
function layoutFor(theme) {
  return CardLayoutBuilder.forTheme(theme, 'bottom-left').withTelemetry(ALL_TELEMETRY).build();
}

describe('Card theme renderers (src/overlay/themes/)', () => {
  it('creates exactly one renderer per theme, cached by layout identity', () => {
    // Verify: every CARD_THEMES value resolves to a renderer that is bound once to its layout, and only the HUD asks
    // the caller for a diagnostic model.
    for (const theme of Object.values(CARD_THEMES)) {
      const layout = layoutFor(theme);
      const renderer = rendererFor(layout);
      assert.equal(typeof renderer.draw, 'function', theme);
      assert.equal(renderer.needsHud, theme === CARD_THEMES.HUD, theme);
      assert.equal(rendererFor(layout), renderer, theme + ' renderer must be cached per layout object');
      assert.notEqual(rendererFor(layoutFor(theme)), renderer, theme + ' renderers must not be shared across layouts');
    }
  });

  it('draws from only the bound layout and the supplied status', () => {
    // Verify: renderers need no Camera, StatusCard, or config; visible themes paint, the "none" null object does not.
    const visual = evaluateTelemetryState('Live', {telCfg: ALL_TELEMETRY, battery: 50, wifi: 3});
    const hud = DebugHudBuilder.at(0)
      .withIdentity({frameMarker: FRAME_STAGE_MARKERS.SNAPSHOT, statusTitle: 'Live'})
      .build();
    for (const theme of Object.values(CARD_THEMES)) {
      const canvas = Buffer.alloc(FRAME, BLANK_LUMA);
      rendererFor(layoutFor(theme)).draw(canvas, {visual, backdrop: true, hud});
      const untouched = canvas.every((byte) => byte === BLANK_LUMA);
      assert.equal(untouched, theme === CARD_THEMES.NONE, theme + ' paint expectation');
    }
  });

  it('keeps renderer sources free of FFmpeg, fonts, and Camera internals', () => {
    // Verify: renderers stay pure JavaScript pixel code and consume only the frozen layout and status models.
    const overlayDir = path.join(__dirname, '..', '..', '..', 'src', 'overlay');
    const themesDir = path.join(overlayDir, 'themes');
    const files = [
      path.join(overlayDir, 'card-renderer.js'),
      path.join(overlayDir, 'card-glyphs.js'),
      ...fs.readdirSync(themesDir).map((name) => path.join(themesDir, name)),
    ];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const banned of ['spawnSync', 'FONT_FILE', 'getConfiguredMode', 'getSessionId', 'status.cam']) {
        assert.equal(src.includes(banned), false, path.basename(file) + ' must not reference ' + banned);
      }
    }
  });
});
