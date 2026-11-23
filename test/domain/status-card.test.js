/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for StatusCard configuration keys, corner bounding boxes, and Frigate polygon masks
 * (src/domain/status-card.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {Camera} = require('../../src/domain/camera');
const {
  CARD_SLOT_KINDS,
  CARD_SLOT_STYLES,
  CARD_SURFACE_ROLES,
  CardLayoutBuilder,
  StatusCard,
} = require('../../src/domain/status-card');

describe('StatusCard configuration keys', () => {
  it('reads the resolved camelCase keys', () => {
    // Verify: reads the resolved camelCase keys.
    const card = new StatusCard({autoFrigateMask: false, cardShowOnLive: false});
    assert.equal(card.autoFrigateMask, false);
    assert.equal(card.showOnLive, false);
  });

  it('ignores raw snake_case config.yaml keys because the camera resolves them before building the card', () => {
    // Verify: only resolveCameraConfig() output reaches StatusCard, so a snake_case fallback is dead code.
    const card = new StatusCard({auto_frigate_mask: false, card_show_on_live: false});
    assert.equal(card.autoFrigateMask, true);
    assert.equal(card.showOnLive, true);
  });
});

describe('StatusCard Bounding Boxes & Frigate Polygon Masks', () => {
  it(
    'computes corner bounding boxes and worst-case invariant Frigate polygon masks across glance, minimal, ' +
      'pebbles, and hud themes',
    () => {
      // Verify: computes corner bounding boxes and worst-case invariant Frigate polygon masks across glance, minimal,
      // pebbles, and hud themes.
      const glanceCam = new Camera({serial: 'T8161T0000000000', card_theme: 'glance', card_position: 'top-left'});
      const pebblesCam = new Camera({serial: 'T8161T0101010101', card_theme: 'pebbles', card_position: 'bottom-left'});
      const minimalCam = new Camera({
        serial: 'T8161T1111111111',
        title: 'Front Patio',
        card_theme: 'minimal',
        card_position: 'bottom-right',
      });
      const centerCam = new Camera({serial: 'T8161T2222222222', card_theme: 'glance', card_position: 'center'});

      assert.equal(glanceCam.shouldOverlayCardOnLive(), true);
      assert.equal(pebblesCam.shouldOverlayCardOnLive(), true);
      assert.equal(minimalCam.shouldOverlayCardOnLive(), true);
      assert.equal(centerCam.shouldOverlayCardOnLive(), false);

      // Verify worst-case Frigate mask invariance when chargingStatus toggles Solar <-> Unplugged or lastSeen arrives
      const glancePolyInitial = glanceCam.computeMaskPolygon();
      const pebblesPolyInitial = pebblesCam.computeMaskPolygon();
      const minimalPolyInitial = minimalCam.computeMaskPolygon();
      assert.match(glancePolyInitial, /^0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3}$/);

      for (const c of [glanceCam, pebblesCam, minimalCam]) {
        c.applyTelemetryProperties({battery: 85, chargingStatus: 4, wifiRssi: -61, batteryTemperature: 23}, false);
        c.recordDecodedFrame(Buffer.alloc(1382400, 0x10), Buffer.alloc(1382400, 0x10), 1000, '14:30');
      }
      assert.equal(
        glanceCam.computeMaskPolygon(),
        glancePolyInitial,
        'Glance mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );
      assert.equal(
        pebblesCam.computeMaskPolygon(),
        pebblesPolyInitial,
        'Pebbles mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );
      assert.equal(
        minimalCam.computeMaskPolygon(),
        minimalPolyInitial,
        'Minimal corner mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );

      for (const c of [glanceCam, pebblesCam, minimalCam]) {
        c.applyTelemetryProperties({battery: 84, chargingStatus: 2}, false);
      }
      assert.equal(glanceCam.computeMaskPolygon(), glancePolyInitial);
      assert.equal(pebblesCam.computeMaskPolygon(), pebblesPolyInitial);
      assert.equal(minimalCam.computeMaskPolygon(), minimalPolyInitial);

      const glanceBounds = glanceCam.getCardBounds();
      assert.deepEqual(
        glanceBounds,
        {boxX: 24, boxY: 24, boxW: 138, boxH: 44},
        'Default Glance card (Status + merged Battery + Wi-Fi, with temperature and last_seen false by default) ' +
          'must be 138x44'
      );
      const pebblesBounds = pebblesCam.getCardBounds();
      assert.deepEqual(
        pebblesBounds,
        {boxX: 24, boxY: 652, boxW: 148, boxH: 44},
        'Default Pebbles card (three 44x44 circles for Status, merged Battery, and Wi-Fi + two 8px gaps) must be 148x44'
      );
      assert.equal(centerCam.computeMaskPolygon(), '');
    }
  );
});

describe('CardLayoutBuilder', () => {
  it('builds deeply frozen theme layouts and conditional slot coordinates across all 5 themes', () => {
    // Verify CardLayoutBuilder computes exact frozen surfaces, slot coordinates, and mask bounds per theme and toggle.
    assert.equal(typeof CardLayoutBuilder, 'function');

    const noneLayout = CardLayoutBuilder.forTheme('none', 'bottom-left')
      .withBattery(true)
      .withWifi(true)
      .withTemperature(true)
      .withClock(true)
      .build();
    assert.equal(Object.isFrozen(noneLayout), true);
    assert.equal(noneLayout.box, null);
    assert.equal(noneLayout.maskBounds, null);
    assert.equal(noneLayout.isCorner, false);
    assert.deepEqual(noneLayout.surfaces, []);
    assert.deepEqual(noneLayout.slots, []);

    const minimalStatusOnly = CardLayoutBuilder.forTheme('minimal', 'bottom-left')
      .withTemperature(true)
      .withClock(true)
      .build();
    assert.deepEqual(minimalStatusOnly.box, {boxX: 24, boxY: 684, boxW: 26, boxH: 12});
    assert.deepEqual(minimalStatusOnly.maskBounds, {boxX: 24, boxY: 684, boxW: 26, boxH: 12});
    assert.deepEqual(minimalStatusOnly.surfaces, []);
    assert.deepEqual(minimalStatusOnly.slots, [
      {kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.PILL, x: 24, y: 684, cy: 690, width: 26},
    ]);

    const minimalFull = CardLayoutBuilder.forTheme('minimal', 'bottom-left')
      .withBattery(true)
      .withWifi(true)
      .withTemperature(true)
      .withClock(true)
      .build();
    assert.deepEqual(minimalFull.box, {boxX: 24, boxY: 684, boxW: 64, boxH: 12});
    assert.deepEqual(minimalFull.slots, [
      {kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.PILL, x: 24, y: 684, cy: 690, width: 26},
      {kind: CARD_SLOT_KINDS.BATTERY, style: CARD_SLOT_STYLES.DOT, x: 57, y: 684, cy: 690, width: 12},
      {kind: CARD_SLOT_KINDS.WIFI, style: CARD_SLOT_STYLES.DOT, x: 76, y: 684, cy: 690, width: 12},
    ]);

    const glanceDefault = CardLayoutBuilder.forTheme('glance', 'top-left')
      .withBattery(true, false)
      .withWifi(true)
      .build();
    assert.equal(glanceDefault.showPowerSource, false);
    assert.deepEqual(glanceDefault.box, {boxX: 24, boxY: 24, boxW: 138, boxH: 44});
    assert.deepEqual(glanceDefault.surfaces, [
      {role: CARD_SURFACE_ROLES.CAPSULE, boxX: 24, boxY: 24, boxW: 138, boxH: 44},
    ]);
    assert.deepEqual(glanceDefault.slots, [
      {kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.GLYPH, x: 40, y: 34, cy: 46, width: 24},
      {kind: CARD_SLOT_KINDS.BATTERY, style: CARD_SLOT_STYLES.GLYPH, x: 78, y: 34, cy: 46, width: 30},
      {kind: CARD_SLOT_KINDS.WIFI, style: CARD_SLOT_STYLES.GLYPH, x: 122, y: 34, cy: 46, width: 24},
    ]);

    const glanceAll = CardLayoutBuilder.forTheme('glance', 'top-left')
      .withTelemetry({
        enabled: true,
        battery: true,
        powerSource: true,
        wifi: true,
        temperature: true,
        lastSeen: true,
      })
      .build();
    assert.equal(glanceAll.showPowerSource, true);
    assert.deepEqual(glanceAll.box, {boxX: 24, boxY: 24, boxW: 210, boxH: 44});
    assert.equal(glanceAll.slots.length, 5);

    const pebblesAll = CardLayoutBuilder.forTheme('pebbles', 'bottom-left')
      .withBattery(true, true)
      .withWifi(true)
      .withTemperature(true)
      .withClock(true)
      .build();
    assert.deepEqual(pebblesAll.box, {boxX: 24, boxY: 652, boxW: 252, boxH: 44});
    assert.deepEqual(
      pebblesAll.surfaces.map((s) => ({role: s.role, boxX: s.boxX, boxW: s.boxW})),
      [
        {role: CARD_SURFACE_ROLES.STATUS_PEBBLE, boxX: 24, boxW: 44},
        {role: CARD_SURFACE_ROLES.SENSOR_PEBBLE, boxX: 76, boxW: 44},
        {role: CARD_SURFACE_ROLES.SENSOR_PEBBLE, boxX: 128, boxW: 44},
        {role: CARD_SURFACE_ROLES.SENSOR_PEBBLE, boxX: 180, boxW: 44},
        {role: CARD_SURFACE_ROLES.SENSOR_PEBBLE, boxX: 232, boxW: 44},
      ]
    );
    assert.deepEqual(
      pebblesAll.slots.map((s) => ({kind: s.kind, x: s.x, cy: s.cy, width: s.width})),
      [
        {kind: CARD_SLOT_KINDS.STATUS, x: 34, cy: 674, width: 24},
        {kind: CARD_SLOT_KINDS.BATTERY, x: 85, cy: 674, width: 30},
        {kind: CARD_SLOT_KINDS.WIFI, x: 138, cy: 674, width: 24},
        {kind: CARD_SLOT_KINDS.TEMPERATURE, x: 192, cy: 674, width: 20},
        {kind: CARD_SLOT_KINDS.CLOCK, x: 242, cy: 674, width: 24},
      ]
    );

    const hudCenter = CardLayoutBuilder.forTheme('hud', 'center').build();
    assert.deepEqual(hudCenter.box, {boxX: 224, boxY: 322, boxW: 832, boxH: 76});
    assert.equal(hudCenter.maskBounds, null, 'Centered HUD must keep screen box for drawing but null maskBounds');
    assert.equal(hudCenter.surfaces[0].role, CARD_SURFACE_ROLES.HUD);
  });

  it(
    'guarantees every surface and slot fits inside layout.box across ' + 'all 448 theme/position/sensor permutations',
    () => {
      // Verify glyphs and surfaces never overflow card bounds or Frigate masks under any theme, position, or toggle.
      const themes = ['minimal', 'glance', 'pebbles', 'hud'];
      const positions = [
        'top-left',
        'top-center',
        'top-right',
        'bottom-left',
        'bottom-center',
        'bottom-right',
        'center',
      ];

      for (const theme of themes) {
        for (const pos of positions) {
          for (let mask = 0; mask < 16; mask++) {
            const layout = CardLayoutBuilder.forTheme(theme, pos)
              .withBattery(Boolean(mask & 1), Boolean(mask & 1))
              .withWifi(Boolean(mask & 2))
              .withTemperature(Boolean(mask & 4))
              .withClock(Boolean(mask & 8))
              .build();

            assert.equal(Object.isFrozen(layout), true);
            assert.equal(Object.isFrozen(layout.surfaces), true);
            assert.equal(Object.isFrozen(layout.slots), true);
            assert.ok(layout.box);
            assert.equal(Object.isFrozen(layout.box), true);

            if (pos === 'center') {
              assert.equal(layout.maskBounds, null);
            } else {
              assert.deepEqual(layout.maskBounds, layout.box);
            }

            for (const surface of layout.surfaces) {
              assert.equal(Object.isFrozen(surface), true);
              assert.ok(surface.boxX >= layout.box.boxX);
              assert.ok(surface.boxY >= layout.box.boxY);
              assert.ok(surface.boxX + surface.boxW <= layout.box.boxX + layout.box.boxW);
              assert.ok(surface.boxY + surface.boxH <= layout.box.boxY + layout.box.boxH);
            }

            layout.slots.forEach((slot, idx) => {
              assert.equal(Object.isFrozen(slot), true);
              assert.ok(slot.x >= layout.box.boxX);
              assert.ok(slot.x + slot.width <= layout.box.boxX + layout.box.boxW);
              if (theme === 'pebbles') {
                const pebble = layout.surfaces[idx];
                assert.ok(slot.x >= pebble.boxX);
                assert.ok(slot.x + slot.width <= pebble.boxX + pebble.boxW);
              }
            });
          }
        }
      }
    }
  );

  it('exposes theme capability flags on every layout so callers never compare theme names', () => {
    // Verify each theme layout carries literal isVisible, isDynamic, and hasExtendedTelemetry capabilities.
    const expected = {
      none: {isVisible: false, isDynamic: false, hasExtendedTelemetry: false},
      minimal: {isVisible: true, isDynamic: false, hasExtendedTelemetry: false},
      glance: {isVisible: true, isDynamic: false, hasExtendedTelemetry: true},
      pebbles: {isVisible: true, isDynamic: false, hasExtendedTelemetry: true},
      hud: {isVisible: true, isDynamic: true, hasExtendedTelemetry: true},
    };
    for (const [theme, flags] of Object.entries(expected)) {
      const layout = CardLayoutBuilder.forTheme(theme, 'bottom-left').build();
      assert.equal(layout.isVisible, flags.isVisible, theme + ' isVisible');
      assert.equal(layout.isDynamic, flags.isDynamic, theme + ' isDynamic');
      assert.equal(layout.hasExtendedTelemetry, flags.hasExtendedTelemetry, theme + ' hasExtendedTelemetry');
    }
    assert.equal(CardLayoutBuilder.forTheme('unknown-theme', 'center').build().theme, 'minimal');

    const hudCenter = new StatusCard({card_theme: 'hud', card_position: 'center'});
    const glanceCenter = new StatusCard({card_theme: 'glance', card_position: 'center'});
    assert.equal(hudCenter.supportsLiveCardOverlay(), true, 'a centered HUD still repaints on live frames');
    assert.equal(glanceCenter.supportsLiveCardOverlay(), false, 'a centered capsule never overlays live video');
  });

  it('caches one immutable CardLayout per StatusCard and exposes it through Camera.getCardLayout()', () => {
    // Verify StatusCard builds its layout once at startup and reuses the exact frozen object without reallocating.
    const cam = new Camera({
      serial: 'SN0000000099',
      card_theme: 'pebbles',
      card_position: 'top-right',
      telemetry: {battery: true, wifi: false, temperature: true, last_seen: false},
    });
    const layoutA = cam.getCardLayout();
    const layoutB = cam.getCardLayout();
    assert.equal(layoutA, layoutB);
    assert.equal(Object.isFrozen(layoutA), true);
    assert.deepEqual(layoutA.maskBounds, cam.getCardBounds());
    assert.equal(layoutA.surfaces.length, 3);
  });
});
