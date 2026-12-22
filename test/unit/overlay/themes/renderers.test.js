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

require('../../../helpers/test-env');
const {FRAME, CARD_THEMES, FRAME_STAGE_MARKERS} = require('../../../../src/infra/config');
const {DebugHudBuilder} = require('../../../../src/domain/camera/debug-hud');
const {buildCardLayout} = require('../../../../src/domain/status-card');
const {evaluateTelemetryState} = require('../../../../src/domain/telemetry');
const {parseChargingState} = require('../../../../src/domain/telemetry-visuals');
const {rendererFor} = require('../../../../src/overlay/themes');

const BLANK_LUMA = 0x40;
const ALL_TELEMETRY = {enabled: true, battery: true, powerSource: true, wifi: true, rssi: true};

/**
 * Builds the layout of a theme with battery and Wi-Fi slots enabled.
 *
 * @param {string} theme - card_theme value.
 * @returns {import('../../../../src/domain/status-card').CardLayout}
 */
function layoutFor(theme) {
  return buildCardLayout(theme, 'bottom-left', ALL_TELEMETRY);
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
    const overlayDir = path.join(__dirname, '..', '..', '..', '..', 'src', 'overlay');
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

  it(
    'renders distinct backdrop=false surfaces, charging badges, calm LOW_BATTERY pebbles, ' +
      'WAITING/DISCONNECTED/WAKING states, and HUD FB stage',
    () => {
      // Verify: theme renderers honor backdrop=false without blurring step edges, distinguish chargingStatus 1 vs 2
      // vs 3, keep LOW_BATTERY pebbles neutral crystal (no jewel flood), render distinct WAITING/DISCONNECTED/WAKING
      // status states, and paint HUD 'FB' distinctly from 'S', 'B', and 'L'.
      const stepBackdrop = Buffer.alloc(FRAME, 0x20);
      stepBackdrop.fill(0x80, 1280 * 720);
      for (let y = 0; y < 720; y++) {
        for (let x = 68; x < 1280; x++) {
          stepBackdrop[y * 1280 + x] = 0xc0;
        }
      }

      // 1. backdrop=false vs backdrop=true differs across Glance, Pebbles, and HUD over a sharp edge.
      const asleep = evaluateTelemetryState('Asleep', {
        telCfg: ALL_TELEMETRY,
        battery: 80,
        charging: false,
        powerLabel: '',
        wifi: 3,
      });
      const hudS = DebugHudBuilder.at(0)
        .withIdentity({frameMarker: FRAME_STAGE_MARKERS.SNAPSHOT, statusTitle: 'Asleep'})
        .build();
      for (const theme of [CARD_THEMES.GLANCE, CARD_THEMES.PEBBLES, CARD_THEMES.HUD]) {
        const layout = layoutFor(theme);
        const renderer = rendererFor(layout);
        const blurredBuf = Buffer.from(stepBackdrop);
        const sharpBuf = Buffer.from(stepBackdrop);
        renderer.draw(blurredBuf, {visual: asleep, backdrop: true, hud: renderer.needsHud ? hudS : null});
        renderer.draw(sharpBuf, {visual: asleep, backdrop: false, hud: renderer.needsHud ? hudS : null});
        assert.equal(blurredBuf.equals(sharpBuf), false, theme + ' backdrop=false must differ from backdrop=true');
      }

      // 2. chargingStatus 1 (bolt) vs 2 (unplugged) vs 3 (plugged) render distinct badges on Glance.
      const base = Buffer.alloc(FRAME, 0x30);
      base.fill(0x80, 1280 * 720);
      const glanceLayout = layoutFor(CARD_THEMES.GLANCE);
      const glanceRenderer = rendererFor(glanceLayout);
      const renderCharging = (/** @type {number} */ chargingStatus) => {
        const buf = Buffer.from(base);
        const {charging, powerLabel} = parseChargingState({chgStatus: chargingStatus});
        const visual = evaluateTelemetryState('Asleep', {
          telCfg: ALL_TELEMETRY,
          battery: 80,
          charging,
          powerLabel,
          wifi: 3,
        });
        glanceRenderer.draw(buf, {visual, backdrop: false, hud: null});
        return buf;
      };
      const boltBuf = renderCharging(1);
      const unpluggedBuf = renderCharging(2);
      const pluggedBuf = renderCharging(3);
      assert.equal(boltBuf.equals(unpluggedBuf), false);
      assert.equal(pluggedBuf.equals(unpluggedBuf), false);
      assert.equal(boltBuf.equals(pluggedBuf), false);

      // 3. Pebbles keeps LOW_BATTERY calm (neutral crystal status pebble) while WAITING/DISCONNECTED/WAKING flood.
      const pebblesLayout = layoutFor(CARD_THEMES.PEBBLES);
      const pebblesRenderer = rendererFor(pebblesLayout);
      const renderPebbles = (/** @type {string} */ title, /** @type {number} */ battery) => {
        const buf = Buffer.from(base);
        const visual = evaluateTelemetryState(title, {
          telCfg: ALL_TELEMETRY,
          battery,
          charging: false,
          powerLabel: '',
          wifi: 3,
        });
        pebblesRenderer.draw(buf, {visual, backdrop: false, hud: null});
        return buf;
      };
      const lowBatBuf = renderPebbles('Asleep · Low Battery', 10);
      const wakingBuf = renderPebbles('Waking Up...', 80);
      const waitingBuf = renderPebbles('Waiting', 80);
      const discBuf = renderPebbles('Disconnected', 80);

      const sampleVIdx = 1280 * 720 + 640 * 360 + (674 >> 1) * 640 + (30 >> 1);
      const sampleUIdx = 1280 * 720 + (674 >> 1) * 640 + (30 >> 1);
      assert.ok(Math.abs(lowBatBuf[sampleVIdx] - 0x80) <= 2, 'LOW_BATTERY pebble must remain calm neutral crystal');
      assert.ok(Math.abs(lowBatBuf[sampleUIdx] - 0x80) <= 2, 'LOW_BATTERY pebble U chroma must stay neutral');
      assert.ok(wakingBuf[sampleUIdx] > 140, 'WAKING pebble must flood blue jewel U chroma');
      assert.equal(waitingBuf.equals(wakingBuf), false);
      assert.equal(discBuf.equals(waitingBuf), false);
      assert.equal(lowBatBuf.equals(discBuf), false);

      // 4. HUD renders distinct 'FB', 'S', 'B', and 'L' stage squares.
      const hudLayout = layoutFor(CARD_THEMES.HUD);
      const hudRenderer = rendererFor(hudLayout);
      const renderHudStage = (/** @type {string} */ marker) => {
        const buf = Buffer.from(base);
        const hud = DebugHudBuilder.at(0).withIdentity({frameMarker: marker, statusTitle: 'Live'}).build();
        hudRenderer.draw(buf, {visual: asleep, backdrop: false, hud});
        return buf;
      };
      const sBuf = renderHudStage(FRAME_STAGE_MARKERS.SNAPSHOT);
      const fbBuf = renderHudStage(FRAME_STAGE_MARKERS.FIRST_BACKFILL);
      const bBuf = renderHudStage(FRAME_STAGE_MARKERS.BACKFILL);
      const lBuf = renderHudStage(FRAME_STAGE_MARKERS.LIVE);
      assert.equal(fbBuf.equals(sBuf), false);
      assert.equal(fbBuf.equals(bBuf), false);
      assert.equal(fbBuf.equals(lBuf), false);
    }
  );
});
