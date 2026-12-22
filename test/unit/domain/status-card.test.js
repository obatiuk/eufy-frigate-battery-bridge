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

require('../../helpers/test-env');
const {Camera} = require('../../../src/domain/camera');
const {
  CARD_SLOT_KINDS,
  CARD_SLOT_STYLES,
  CARD_SURFACE_ROLES,
  StatusCard,
  buildCardLayout,
} = require('../../../src/domain/status-card');

describe('StatusCard configuration keys', () => {
  it('reads the resolved camelCase keys', () => {
    // Verify: reads the resolved camelCase keys.
    const card = new StatusCard({autoFrigateMask: false, cardShowOnLive: false});
    assert.equal(card.autoFrigateMask, false);
    assert.equal(card.showOnLive, false);
  });

  it('ignores raw snake_case config.yaml keys because the camera resolves them before building the card', () => {
    // Verify: only resolveCameraConfig() output reaches StatusCard, so a snake_case fallback is dead code.
    const card = new StatusCard({card_frigate_mask: false, card_show_on_live: false});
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

      assert.equal(glanceCam.getCard().shouldOverlayOnLive(), true);
      assert.equal(pebblesCam.getCard().shouldOverlayOnLive(), true);
      assert.equal(minimalCam.getCard().shouldOverlayOnLive(), true);
      assert.equal(centerCam.getCard().shouldOverlayOnLive(), false);

      // Verify worst-case Frigate mask invariance when chargingStatus toggles Solar <-> Unplugged or lastSeen arrives
      const glancePolyInitial = glanceCam.getCard().computeMaskPolygon();
      const pebblesPolyInitial = pebblesCam.getCard().computeMaskPolygon();
      const minimalPolyInitial = minimalCam.getCard().computeMaskPolygon();
      assert.match(glancePolyInitial, /^0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3},0\.\d{3}$/);

      for (const c of [glanceCam, pebblesCam, minimalCam]) {
        c.applyTelemetryProperties({battery: 85, chargingStatus: 4, wifiRssi: -61, batteryTemperature: 23}, false);
        c.recordDecodedFrame(Buffer.alloc(1382400, 0x10), Buffer.alloc(1382400, 0x10), {
          now: 1000,
          lastSeenHm: '14:30',
        });
      }
      assert.equal(
        glanceCam.getCard().computeMaskPolygon(),
        glancePolyInitial,
        'Glance mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );
      assert.equal(
        pebblesCam.getCard().computeMaskPolygon(),
        pebblesPolyInitial,
        'Pebbles mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );
      assert.equal(
        minimalCam.getCard().computeMaskPolygon(),
        minimalPolyInitial,
        'Minimal corner mask polygon must remain invariant across Solar and lastSeen telemetry changes'
      );

      for (const c of [glanceCam, pebblesCam, minimalCam]) {
        c.applyTelemetryProperties({battery: 84, chargingStatus: 2}, false);
      }
      assert.equal(glanceCam.getCard().computeMaskPolygon(), glancePolyInitial);
      assert.equal(pebblesCam.getCard().computeMaskPolygon(), pebblesPolyInitial);
      assert.equal(minimalCam.getCard().computeMaskPolygon(), minimalPolyInitial);

      const glanceBounds = glanceCam.getCard().getBounds();
      assert.deepEqual(
        glanceBounds,
        {boxX: 24, boxY: 24, boxW: 138, boxH: 44},
        'Default Glance card (Status + merged Battery + Wi-Fi, with temperature and last_seen false by default) ' +
          'must be 138x44'
      );
      const pebblesBounds = pebblesCam.getCard().getBounds();
      assert.deepEqual(
        pebblesBounds,
        {boxX: 24, boxY: 652, boxW: 148, boxH: 44},
        'Default Pebbles card (three 44x44 circles for Status, merged Battery, and Wi-Fi + two 8px gaps) must be 148x44'
      );
      assert.equal(centerCam.getCard().computeMaskPolygon(), '');
    }
  );
});

describe('buildCardLayout', () => {
  it('builds deeply frozen theme layouts and conditional slot coordinates across all 5 themes', () => {
    // Verify: buildCardLayout computes exact frozen surfaces, slot coordinates, and mask bounds per theme and toggle.
    assert.equal(typeof buildCardLayout, 'function');

    const defaultMinimal = buildCardLayout();
    assert.equal(defaultMinimal.theme, 'minimal');
    assert.equal(defaultMinimal.position, 'bottom-left');
    assert.deepEqual(defaultMinimal.box, {boxX: 24, boxY: 684, boxW: 26, boxH: 12});

    const noneLayout = buildCardLayout('none', 'bottom-left', {
      enabled: true,
      battery: true,
      powerSource: true,
      wifi: true,
      temperature: true,
      lastSeen: true,
    });
    assert.equal(Object.isFrozen(noneLayout), true);
    assert.equal(noneLayout.box, null);
    assert.equal(noneLayout.maskBounds, null);
    assert.equal(noneLayout.isCorner, false);
    assert.deepEqual(noneLayout.surfaces, []);
    assert.deepEqual(noneLayout.slots, []);

    const minimalStatusOnly = buildCardLayout('minimal', 'bottom-left', {
      enabled: true,
      battery: false,
      wifi: false,
      temperature: true,
      lastSeen: true,
    });
    assert.deepEqual(minimalStatusOnly.box, {boxX: 24, boxY: 684, boxW: 26, boxH: 12});
    assert.deepEqual(minimalStatusOnly.maskBounds, {boxX: 24, boxY: 684, boxW: 26, boxH: 12});
    assert.deepEqual(minimalStatusOnly.surfaces, []);
    assert.deepEqual(minimalStatusOnly.slots, [
      {kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.PILL, x: 24, y: 684, cy: 690, width: 26},
    ]);

    const minimalFull = buildCardLayout('minimal', 'bottom-left', {
      enabled: true,
      battery: true,
      powerSource: true,
      wifi: true,
      temperature: true,
      lastSeen: true,
    });
    assert.deepEqual(minimalFull.box, {boxX: 24, boxY: 684, boxW: 64, boxH: 12});
    assert.deepEqual(minimalFull.slots, [
      {kind: CARD_SLOT_KINDS.STATUS, style: CARD_SLOT_STYLES.PILL, x: 24, y: 684, cy: 690, width: 26},
      {kind: CARD_SLOT_KINDS.BATTERY, style: CARD_SLOT_STYLES.DOT, x: 57, y: 684, cy: 690, width: 12},
      {kind: CARD_SLOT_KINDS.WIFI, style: CARD_SLOT_STYLES.DOT, x: 76, y: 684, cy: 690, width: 12},
    ]);

    const glanceDefault = buildCardLayout('glance', 'top-left', {
      enabled: true,
      battery: true,
      powerSource: false,
      wifi: true,
      temperature: false,
      lastSeen: false,
    });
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

    const glanceAll = buildCardLayout('glance', 'top-left', {
      enabled: true,
      battery: true,
      powerSource: true,
      wifi: true,
      temperature: true,
      lastSeen: true,
    });
    assert.equal(glanceAll.showPowerSource, true);
    assert.deepEqual(glanceAll.box, {boxX: 24, boxY: 24, boxW: 210, boxH: 44});
    assert.equal(glanceAll.slots.length, 5);

    const glanceDisabledTelemetry = buildCardLayout('glance', 'top-left', {
      enabled: false,
      battery: true,
      powerSource: true,
      wifi: true,
      temperature: true,
      lastSeen: true,
    });
    assert.equal(glanceDisabledTelemetry.showPowerSource, false);
    assert.equal(glanceDisabledTelemetry.slots.length, 1);

    const pebblesAll = buildCardLayout('pebbles', 'bottom-left', {
      enabled: true,
      battery: true,
      powerSource: true,
      wifi: true,
      temperature: true,
      lastSeen: true,
    });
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

    const hudCenter = buildCardLayout('hud', 'center');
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
            const layout = buildCardLayout(theme, pos, {
              enabled: true,
              battery: Boolean(mask & 1),
              powerSource: Boolean(mask & 1),
              wifi: Boolean(mask & 2),
              temperature: Boolean(mask & 4),
              lastSeen: Boolean(mask & 8),
            });

            assert.equal(Object.isFrozen(layout), true);
            assert.equal(Object.isFrozen(layout.surfaces), true);
            assert.equal(Object.isFrozen(layout.slots), true);
            assert.ok(layout.box);
            const box = layout.box;
            assert.equal(Object.isFrozen(box), true);

            if (pos === 'center') {
              assert.equal(layout.maskBounds, null);
            } else {
              assert.deepEqual(layout.maskBounds, box);
            }

            for (const surface of layout.surfaces) {
              assert.equal(Object.isFrozen(surface), true);
              assert.ok(surface.boxX >= box.boxX);
              assert.ok(surface.boxY >= box.boxY);
              assert.ok(surface.boxX + surface.boxW <= box.boxX + box.boxW);
              assert.ok(surface.boxY + surface.boxH <= box.boxY + box.boxH);
            }

            layout.slots.forEach((slot, idx) => {
              assert.equal(Object.isFrozen(slot), true);
              assert.ok(slot.x >= box.boxX);
              assert.ok(slot.x + slot.width <= box.boxX + box.boxW);
              assert.ok(slot.y >= box.boxY);
              assert.ok(slot.cy >= slot.y);
              assert.ok(slot.cy <= box.boxY + box.boxH);
              if (theme === 'pebbles') {
                const pebble = layout.surfaces[idx];
                assert.ok(slot.x >= pebble.boxX);
                assert.ok(slot.x + slot.width <= pebble.boxX + pebble.boxW);
                assert.ok(slot.y >= pebble.boxY);
                assert.ok(slot.cy >= pebble.boxY);
                assert.ok(slot.cy <= pebble.boxY + pebble.boxH);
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
      const layout = buildCardLayout(theme, 'bottom-left');
      assert.equal(layout.isVisible, flags.isVisible, theme + ' isVisible');
      assert.equal(layout.isDynamic, flags.isDynamic, theme + ' isDynamic');
      assert.equal(layout.hasExtendedTelemetry, flags.hasExtendedTelemetry, theme + ' hasExtendedTelemetry');
    }
    assert.equal(buildCardLayout('unknown-theme', 'center').theme, 'minimal');

    const hudCenter = new StatusCard({card_theme: 'hud', card_position: 'center'});
    const glanceCenter = new StatusCard({card_theme: 'glance', card_position: 'center'});
    assert.equal(hudCenter.supportsLiveCardOverlay(), true, 'a centered HUD still repaints on live frames');
    assert.equal(glanceCenter.supportsLiveCardOverlay(), false, 'a centered capsule never overlays live video');
  });

  it('caches one immutable CardLayout per StatusCard and exposes it through StatusCard.getLayout()', () => {
    // Verify StatusCard builds its layout once at startup and reuses the exact frozen object without reallocating.
    const cam = new Camera({
      serial: 'SN0000000099',
      card_theme: 'pebbles',
      card_position: 'top-right',
      telemetry: {battery: true, wifi: false, temperature: true, last_seen: false},
    });
    const layoutA = cam.getCard().getLayout();
    const layoutB = cam.getCard().getLayout();
    assert.equal(layoutA, layoutB);
    assert.equal(Object.isFrozen(layoutA), true);
    assert.deepEqual(layoutA.maskBounds, cam.getCard().getBounds());
    assert.equal(layoutA.surfaces.length, 3);
  });
});

describe('StatusCard.acquireRenderTarget & setRenderedFrames swap (C-10a)', () => {
  it('returns buf when not in flight, lazily allocates _spareCardBuf once when in flight, and swaps on commit', (t) => {
    // Verify: acquireRenderTarget returns buf untouched when inFlight is false (keeping _spareCardBuf null),
    // lazily allocates one FRAME-sized _spareCardBuf when inFlight is true, and swaps references on setRenderedFrames.
    const card = new StatusCard({card_theme: 'glance', card_position: 'top-left'});
    assert.equal(card._spareCardBuf, null);

    const initialAsleep = card.getAsleepBuffer();
    initialAsleep.fill(0x11);
    assert.equal(card.acquireRenderTarget(initialAsleep, false), initialAsleep);
    assert.equal(card._spareCardBuf, null);

    const allocSpy = t.mock.method(Buffer, 'allocUnsafe');
    const spare = card.acquireRenderTarget(initialAsleep, true);
    assert.equal(Buffer.isBuffer(spare), true);
    assert.equal(spare.length, 1382400);
    assert.notEqual(spare, initialAsleep);
    assert.equal(card._spareCardBuf, spare);
    assert.equal(allocSpy.mock.callCount(), 1);

    spare.fill(0x22);
    assert.equal(initialAsleep[0], 0x11);
    assert.equal(initialAsleep[initialAsleep.length - 1], 0x11);

    card.setRenderedFrames({asleep: spare, waking: null, busy: null});
    assert.equal(card.getAsleepBuffer(), spare);
    assert.equal(card._spareCardBuf, initialAsleep);
    assert.equal(initialAsleep[0], 0x11);

    allocSpy.mock.resetCalls();
    const nextTarget = card.acquireRenderTarget(card.getAsleepBuffer(), true);
    assert.equal(nextTarget, initialAsleep);
    assert.equal(allocSpy.mock.callCount(), 0);

    nextTarget.fill(0x33);
    assert.equal(spare[0], 0x22);
    card.setRenderedFrames({asleep: nextTarget, waking: null, busy: null});
    assert.equal(card.getAsleepBuffer(), initialAsleep);
    assert.equal(card._spareCardBuf, spare);
  });

  it('swaps waking or busy buffers with _spareCardBuf independently without allocating steady-state buffers', (t) => {
    // Verify: setRenderedFrames swaps _waking or _busy with _spareCardBuf when that buffer was painted into
    // _spareCardBuf, keeping non-in-flight sibling buffers in place with zero steady-state allocations.
    const card = new StatusCard({card_theme: 'glance', card_position: 'bottom-left'});
    const asleep0 = card.getAsleepBuffer();
    const waking0 = card.getWakingBuffer();
    const busy0 = card.getBusyBuffer();
    asleep0.fill(0x66);
    waking0.fill(0x44);
    busy0.fill(0x55);

    const asleepTarget = card.acquireRenderTarget(asleep0, false);
    const wakingTarget = card.acquireRenderTarget(waking0, true);
    const busyTarget = card.acquireRenderTarget(busy0, false);
    assert.equal(asleepTarget, asleep0);
    assert.notEqual(wakingTarget, waking0);
    assert.equal(busyTarget, busy0);

    wakingTarget.fill(0x77);
    assert.equal(waking0[0], 0x44);
    card.setRenderedFrames({asleep: asleepTarget, waking: wakingTarget, busy: busyTarget});
    assert.equal(card.getWakingBuffer(), wakingTarget);
    assert.equal(card._spareCardBuf, waking0);
    assert.equal(card.getAsleepBuffer(), asleep0);
    assert.equal(card.getBusyBuffer(), busy0);

    const allocSpy = t.mock.method(Buffer, 'allocUnsafe');
    const nextBusyTarget = card.acquireRenderTarget(busy0, true);
    assert.equal(nextBusyTarget, waking0);
    assert.equal(allocSpy.mock.callCount(), 0);

    nextBusyTarget.fill(0x88);
    assert.equal(busy0[0], 0x55);
    card.setRenderedFrames({asleep: asleep0, waking: wakingTarget, busy: nextBusyTarget});
    assert.equal(card.getBusyBuffer(), nextBusyTarget);
    assert.equal(card._spareCardBuf, busy0);
    assert.equal(busy0[0], 0x55);
  });

  it('alternates 2-slot live overlay scratch buffers and honors telemetry overrides in bounds/masks', () => {
    // Verify: prepareLiveOverlayBuffer alternates two non-aliasing FRAME-sized scratch buffers without mutating the
    // source frame, and getBounds/computeMaskPolygon honor a Telemetry override with a different config.
    const {Telemetry} = require('../../../src/domain/telemetry');
    const card = new StatusCard({
      card_theme: 'glance',
      card_position: 'top-left',
      telemetry: {enabled: true, battery: false, wifi: false, temperature: false, last_seen: false},
    });
    const rawA = Buffer.alloc(1382400, 0x12);
    const rawB = Buffer.alloc(1382400, 0x34);
    const rawC = Buffer.alloc(1382400, 0x56);

    const out1 = card.prepareLiveOverlayBuffer(rawA);
    const out2 = card.prepareLiveOverlayBuffer(rawB);
    assert.notEqual(out1, out2);
    assert.notEqual(out1, rawA);
    assert.equal(out1[0], 0x12);
    assert.equal(out2[0], 0x34);
    out1[0] = 0xff;
    assert.equal(rawA[0], 0x12);

    const out3 = card.prepareLiveOverlayBuffer(rawC);
    assert.equal(out3, out1, 'third call wraps back to the first alternating slot');
    assert.equal(out3[0], 0x56);
    assert.equal(out2[0], 0x34);

    assert.deepEqual(card.getBounds(), {boxX: 24, boxY: 24, boxW: 56, boxH: 44});
    const overrideTel = new Telemetry({
      serial: 'T8161T0000000077',
      telemetry: {enabled: true, battery: true, wifi: true, temperature: false, last_seen: false},
    });
    assert.deepEqual(card.getBounds(overrideTel), {boxX: 24, boxY: 24, boxW: 138, boxH: 44});
    assert.equal(card.computeMaskPolygon(overrideTel), '0.014,0.025,0.014,0.103,0.131,0.103,0.131,0.025');
    assert.equal(card.computeMaskPolygon(), '0.014,0.025,0.014,0.103,0.067,0.103,0.067,0.025');
  });
});
