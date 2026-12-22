/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for YUV420p sleep screens, card themes (glance, minimal, pebbles, none), embedded Lucide contour
 * sprites, and Smoked Obsidian crystal surfaces (src/overlay/card-renderer.js, ui-glyphs.js, card-glyphs.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {FRAME, resolveCameraConfig} = require('../../../src/infra/config');
const {Camera} = require('../../../src/domain/camera');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {renderCameraCards, renderLiveFrameWithCard} = require('../../../src/overlay/card-renderer');

/**
 * Instantiates a Camera with an explicit PrivacyMaskTracker for overlay unit tests.
 *
 * @param {Record<string, unknown>} rawCfg - Camera configuration containing privacy_masks.
 * @param {Uint8Array|null} frame - Initial clean snapshot buffer.
 * @returns {Camera}
 */
function createMaskedOverlayCamera(rawCfg, frame) {
  return new Camera(
    rawCfg,
    {frame, lastSeen: '12:00', privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(rawCfg))},
    renderCameraCards
  );
}

describe('Card Renderer, Themes & Embedded Glyphs (src/overlay/)', () => {
  it(
    'renders asleep, waking, busy, and live overlay frames across "glance", "minimal", ' +
      '"pebbles", and "none" themes',
    () => {
      // Verify: renders asleep, waking, busy, and live overlay frames across "glance", "minimal", "pebbles", and
      // "none" themes.
      const rawFrame = Buffer.alloc(FRAME, 0x40);
      const glanceCam = new Camera(
        {serial: 'T8161T0000000000', card_theme: 'glance', card_position: 'top-left', sleep_screen: 'snapshot'},
        {frame: rawFrame, lastSeen: '14:30'},
        renderCameraCards
      );
      const minimalCam = new Camera(
        {serial: 'T8161T1111111111', card_theme: 'minimal', card_position: 'bottom-left', sleep_screen: 'slate'},
        {frame: null, lastSeen: '14:30'},
        renderCameraCards
      );
      const pebblesCam = new Camera(
        {serial: 'T8161T3333333333', card_theme: 'pebbles', card_position: 'bottom-left', sleep_screen: 'snapshot'},
        {frame: rawFrame, lastSeen: '14:30'},
        renderCameraCards
      );
      const noneCam = new Camera(
        {serial: 'T8161T2222222222', card_theme: 'none', sleep_screen: 'black'},
        {frame: rawFrame, lastSeen: '14:30'},
        renderCameraCards
      );

      assert.equal(glanceCam.getAsleepCardBuffer().length, FRAME);
      assert.equal(minimalCam.getAsleepCardBuffer().length, FRAME);
      assert.equal(pebblesCam.getAsleepCardBuffer().length, FRAME);
      assert.equal(noneCam.getAsleepCardBuffer().length, FRAME);
      assert.equal(noneCam.getAsleepCardBuffer()[0], 0x10);

      const liveGlance = renderLiveFrameWithCard(glanceCam, rawFrame);
      assert.notEqual(liveGlance, rawFrame, 'Corner card must composite onto scratch buffer without mutating rawFrame');
      assert.equal(rawFrame[0], 0x40);
      const liveGlanceNext = renderLiveFrameWithCard(glanceCam, rawFrame);
      assert.notEqual(
        liveGlanceNext,
        liveGlance,
        'Consecutive live overlay renders must alternate double buffers so in-flight encoder pipe writes never tear'
      );

      const livePebbles = renderLiveFrameWithCard(pebblesCam, rawFrame);
      assert.notEqual(livePebbles, rawFrame, 'Pebbles corner overlay must render onto scratch buffer');
      assert.equal(
        Buffer.from(livePebbles).equals(Buffer.from(liveGlance)),
        false,
        'Pebbles overlay must differ from single-capsule Glance overlay'
      );

      const liveNone = renderLiveFrameWithCard(noneCam, rawFrame);
      assert.equal(liveNone, rawFrame, '"none" theme must return rawFrame directly');
    }
  );

  it(
    'honors startup_snapshot (true, false, "always") and card_show_on_live (true vs false, ' +
      'Live vs Backfill indicator)',
    () => {
      // Verify: honors startup_snapshot (true, false, "always") and card_show_on_live (true vs false, Live vs
      // Backfill indicator).
      const cachedFrame = Buffer.alloc(FRAME, 0x55);

      const startupTrueNoCache = new Camera(
        {serial: 'T8161T0000000000', startup_snapshot: true, sleep_screen: 'snapshot'},
        {frame: null, lastSeen: ''}
      );
      const startupTrueWithCache = new Camera(
        {serial: 'T8161T0000000000', startup_snapshot: true, sleep_screen: 'snapshot'},
        {frame: cachedFrame, lastSeen: '12:00'}
      );
      const startupFalseNoCache = new Camera(
        {serial: 'T8161T1111111111', startup_snapshot: false, sleep_screen: 'snapshot'},
        {frame: null, lastSeen: ''}
      );
      const startupAlwaysWithCache = new Camera(
        {serial: 'T8214T2222222222', startup_snapshot: 'always', sleep_screen: 'snapshot'},
        {frame: cachedFrame, lastSeen: '12:00'}
      );

      assert.equal(startupTrueNoCache.requiresStartupSnapshot(), true);
      assert.equal(startupTrueWithCache.requiresStartupSnapshot(), false);
      assert.equal(startupFalseNoCache.requiresStartupSnapshot(), false);
      assert.equal(startupAlwaysWithCache.requiresStartupSnapshot(), true);

      const hideLiveCardCam = new Camera(
        {serial: 'T8161T0000000000', card_theme: 'glance', card_position: 'bottom-left', card_show_on_live: false},
        {frame: cachedFrame, lastSeen: '12:00'},
        renderCameraCards
      );
      assert.equal(hideLiveCardCam.getCard().shouldOverlayOnLive(), false);

      const showLiveCardCam = new Camera(
        {serial: 'T8214T2222222222', card_theme: 'glance', card_position: 'bottom-left', card_show_on_live: true},
        {frame: cachedFrame, lastSeen: '12:00'},
        renderCameraCards
      );
      assert.equal(showLiveCardCam.getCard().shouldOverlayOnLive(), true);

      // Live stream (activeMode='p2p') vs Backfill playback (activeMode='download') render distinct status glyphs
      showLiveCardCam.getSession().setActive(true);
      showLiveCardCam.getSession().setMode('p2p');
      const liveOverlayBuf = Buffer.from(renderLiveFrameWithCard(showLiveCardCam, cachedFrame));
      showLiveCardCam.getSession().setMode('download');
      const backfillOverlayBuf = Buffer.from(renderLiveFrameWithCard(showLiveCardCam, cachedFrame));
      assert.equal(
        liveOverlayBuf.equals(backfillOverlayBuf),
        false,
        'Backfill playback must render the rewind glyph instead of the live play triangle'
      );

      // Minimal theme renders tight backgroundless 64x12 footprint
      // (26x12 stadium pill [hollow in Backfill] + 7px gaps + two 12x12 dots)
      const minimalMarkerCam = new Camera(
        {serial: 'T8214T2222222222', card_theme: 'minimal', card_position: 'bottom-left', card_show_on_live: true},
        {frame: cachedFrame, lastSeen: '12:00'},
        renderCameraCards
      );
      const minimalBounds = minimalMarkerCam.getCard().getBounds();
      assert.deepEqual(minimalBounds, {boxX: 24, boxY: 684, boxW: 64, boxH: 12});
      const maskPolyBefore = minimalMarkerCam.getCard().computeMaskPolygon();
      assert.equal(minimalMarkerCam.getFrameMarker(), 'S');
      minimalMarkerCam.beginBackfillDownload(
        {storagePath: '/zx/min.zxvideo', cipherId: 0, event: 'motion', personName: '', reason: 'motion'},
        1000
      );
      minimalMarkerCam.recordDecodedFrame(cachedFrame, cachedFrame, {now: 1000});
      assert.equal(minimalMarkerCam.getFrameMarker(), 'FB');
      minimalMarkerCam.bufferDownloadFrame(cachedFrame, 10);
      minimalMarkerCam.getFrames().setFrameNew(false);
      minimalMarkerCam.getFrames().setLastWriteAt(1000);
      minimalMarkerCam.consumeNextDownloadFrame(1100, 62);
      assert.equal(minimalMarkerCam.getFrameMarker(), 'B');
      const bMinimalBuf = Buffer.from(renderLiveFrameWithCard(minimalMarkerCam, cachedFrame));
      minimalMarkerCam.getSession().setMode('p2p');
      assert.equal(minimalMarkerCam.getFrameMarker(), 'L');
      const lMinimalBuf = Buffer.from(renderLiveFrameWithCard(minimalMarkerCam, cachedFrame));
      assert.equal(
        bMinimalBuf.equals(lMinimalBuf),
        false,
        'Minimal card must distinguish hollow Backfill pill ring from solid Live pill'
      );
      assert.equal(
        minimalMarkerCam.getCard().computeMaskPolygon(),
        maskPolyBefore,
        'Minimal card Frigate mask bounds must remain unchanged'
      );

      // HUD theme renders distinct S, FB, B, and L frame stage markers in its status square
      // while keeping green [S] when Asleep
      const hudMarkerCam = new Camera(
        {serial: 'T8214T2222222222', card_theme: 'hud', card_position: 'bottom-left', card_show_on_live: true},
        {frame: cachedFrame, lastSeen: '12:00'},
        renderCameraCards
      );
      const hudAsleepBuf = Buffer.from(renderLiveFrameWithCard(hudMarkerCam, cachedFrame, 1500));
      // Verify [S] stage square in HUD preserves green chroma (U < 120, V < 115) when camera is Asleep
      const hudBounds = hudMarkerCam.getCard().getBounds();
      assert.ok(hudBounds);
      const sqX = hudBounds.boxX + 14;
      const sqY = hudBounds.boxY + 14;
      const sqCIdx = (sqY >> 1) * 640 + (sqX >> 1);
      assert.ok(
        hudAsleepBuf[1280 * 720 + sqCIdx] < 120 && hudAsleepBuf[1280 * 720 + 640 * 360 + sqCIdx] < 115,
        'HUD [S] stage square must remain green when camera is Asleep'
      );

      hudMarkerCam.beginBackfillDownload(
        {storagePath: '/zx/hud.zxvideo', cipherId: 0, event: 'motion', personName: '', reason: 'motion'},
        1000
      );
      hudMarkerCam.recordDecodedFrame(cachedFrame, cachedFrame, {now: 1000});
      const fbDebugBuf = Buffer.from(renderLiveFrameWithCard(hudMarkerCam, cachedFrame, 1500));
      hudMarkerCam.bufferDownloadFrame(cachedFrame, 10);
      hudMarkerCam.getFrames().setFrameNew(false);
      hudMarkerCam.getFrames().setLastWriteAt(1000);
      hudMarkerCam.consumeNextDownloadFrame(1100, 62);
      const bDebugBuf = Buffer.from(renderLiveFrameWithCard(hudMarkerCam, cachedFrame, 1500));
      hudMarkerCam.getSession().setMode('p2p');
      const lDebugBuf = Buffer.from(renderLiveFrameWithCard(hudMarkerCam, cachedFrame, 1500));
      assert.equal(
        fbDebugBuf.equals(bDebugBuf),
        false,
        'HUD must distinguish FB (First Backfill frame) from B (Backfill frames)'
      );
      assert.equal(bDebugBuf.equals(lDebugBuf), false, 'HUD must distinguish B (Backfill frames) from L (Live frames)');
    }
  );

  it(
    'renders embedded Lucide contour sprites (zero glare, sky-blue charging fill, 3-dot waiting ellipsis) ' +
      'without external fonts or FFmpeg',
    () => {
      // Verify embedded Lucide contour sprites, 3-dot waiting ellipsis, clock hands mask, and
      // zero-FFmpeg card rendering
      const fs = require('node:fs');
      const path = require('node:path');
      const {LUCIDE_ICON_SPRITES, getClockHandsSprite} = require('../../../src/overlay/ui-glyphs');

      // Verify bare Lucide contour sprites (crescent moon standby, 3-dot waiting ellipsis, wifi-off
      // disconnected, 15x15 power badges)
      assert.equal(LUCIDE_ICON_SPRITES.wifiTiers.length, 4);
      assert.equal(LUCIDE_ICON_SPRITES.status.waiting.width, 24);
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.plugged.width, 15);
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.bolt.width, 15);
      assert.equal(
        Buffer.from(LUCIDE_ICON_SPRITES.powerBadge15.solar.mask).equals(
          Buffer.from(LUCIDE_ICON_SPRITES.powerBadge15.bolt.mask)
        ),
        false,
        'Lucide Solar sun badge must differ from USB charging bolt badge'
      );
      assert.equal(
        Buffer.from(LUCIDE_ICON_SPRITES.status.disconnected.mask).equals(
          Buffer.from(LUCIDE_ICON_SPRITES.status.standby.mask)
        ),
        false,
        'Disconnected wifi-off sprite must differ from Standby crescent moon'
      );
      assert.equal(
        Buffer.from(LUCIDE_ICON_SPRITES.status.waiting.mask).equals(
          Buffer.from(LUCIDE_ICON_SPRITES.status.standby.mask)
        ),
        false,
        'Waiting 3-dot ellipsis sprite must differ from Standby crescent moon'
      );
      // Verify closed status icons (including 24x24 waking zap) are solid-filled inside without outer glare discs
      assert.equal(LUCIDE_ICON_SPRITES.status.standby.width, 24, 'Standard status icons must be 24x24');
      assert.equal(LUCIDE_ICON_SPRITES.batteryShell.width, 30, 'Standard battery icon must be 30x20');
      assert.equal(LUCIDE_ICON_SPRITES.batteryShell.height, 20, 'Standard battery icon must be 30x20');
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.solar.width, 15, 'Top-right power badge must be 15x15');
      assert.equal(LUCIDE_ICON_SPRITES.wifiTiers[0].width, 24, 'Standard Wi-Fi icon must be 24x24');
      assert.equal(LUCIDE_ICON_SPRITES.thermometer.width, 20, 'Standard thermometer icon must be 20x24');
      assert.equal(LUCIDE_ICON_SPRITES.thermometer.height, 24, 'Standard thermometer icon must be 20x24');
      assert.equal(LUCIDE_ICON_SPRITES.clockRing.width, 24, 'Standard clock icon must be 24x24');
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waking.mask[12 * 24 + 12],
        255,
        'Waking status icon (zap) must be solid-filled at its center'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waking.mask[0],
        0,
        'Status icons must have no solid filled glare disc in outer corners'
      );

      const handsA = getClockHandsSprite('09:15', 24).mask;
      const handsB = getClockHandsSprite('03:45', 24).mask;
      assert.equal(
        handsA,
        getClockHandsSprite('09:15', 24).mask,
        'Clock hands sprite must be cached for identical HH:MM and size'
      );
      assert.equal(Buffer.from(handsA).equals(Buffer.from(handsB)), false);

      // Verify corner Glance card renders without FONT_FILE and blurs live video directly
      const prevFontEnv = process.env.FONT_FILE;
      process.env.FONT_FILE = '/nonexistent/missing.ttf';
      try {
        const darkSnap = Buffer.alloc(FRAME, 0x20);
        darkSnap.fill(0x80, 1280 * 720);
        const cornerGlance = new Camera(
          {
            serial: 'T8161T3333333333',
            title: 'Front Patio',
            card_theme: 'glance',
            card_position: 'bottom-left',
            card_show_on_live: true,
          },
          {frame: darkSnap, lastSeen: '14:30'},
          renderCameraCards
        );
        cornerGlance.applyTelemetryProperties({
          battery: 88,
          chargingStatus: 4,
          wifiRssi: -61,
          temperature: 23,
        });
        renderCameraCards(cornerGlance);

        cornerGlance.getSession().setActive(true);
        cornerGlance.getSession().setMode('p2p');
        const brightLiveFrame = Buffer.alloc(FRAME, 0xc8);
        brightLiveFrame.fill(0x80, 1280 * 720);
        const liveOverDark = Buffer.from(renderLiveFrameWithCard(cornerGlance, darkSnap));
        const liveOverBright = Buffer.from(renderLiveFrameWithCard(cornerGlance, brightLiveFrame));
        const bounds = cornerGlance.getCard().getBounds();
        assert.ok(bounds);
        assert.equal(bounds.boxH, 44, 'Glance corner card must be 44px tall');
        const sampleIdx = (bounds.boxY + 12) * 1280 + (bounds.boxX + 44);
        assert.notEqual(
          liveOverDark[sampleIdx],
          liveOverBright[sampleIdx],
          'Glance live overlay must blur the real live frame backdrop instead of copying a stale sleeping snapshot'
        );

        cornerGlance.getSession().setMode('download');
        const bfOverDark = Buffer.from(renderLiveFrameWithCard(cornerGlance, darkSnap));
        assert.equal(liveOverDark.equals(bfOverDark), false);
      } finally {
        if (prevFontEnv === undefined) {
          delete process.env.FONT_FILE;
        } else {
          process.env.FONT_FILE = prevFontEnv;
        }
      }

      // Verify overlaid Lucide power badges (Solar vs Plugged vs Charging) + sky-blue fill on "glance" theme
      const snap = Buffer.alloc(FRAME, 0x30);
      snap.fill(0x80, 1280 * 720);
      const makeGlanceCardForCharging = (/** @type {number} */ chargingStatus) => {
        const c = new Camera(
          {serial: 'T8161T5555555555', card_theme: 'glance', card_position: 'top-left'},
          {frame: snap, lastSeen: '10:20'}
        );
        c.applyTelemetryProperties({battery: 80, chargingStatus, wifiRssi: -60, temperature: 22});
        renderCameraCards(c);
        return Buffer.from(c.getAsleepCardBuffer());
      };
      const usbChargingBuf = makeGlanceCardForCharging(1);
      const pluggedBuf = makeGlanceCardForCharging(3);
      const solarBuf = makeGlanceCardForCharging(4);
      const unpluggedBuf = makeGlanceCardForCharging(2);
      assert.equal(usbChargingBuf.equals(solarBuf), false, 'Lucide Solar icon must differ from USB Charging bolt');
      assert.equal(usbChargingBuf.equals(pluggedBuf), false, 'Lucide Plugged icon must differ from USB Charging bolt');
      assert.equal(solarBuf.equals(pluggedBuf), false, 'Lucide Solar icon must differ from Plugged icon');
      assert.equal(
        solarBuf.equals(unpluggedBuf),
        false,
        'Charging sky-blue fill + Solar icon must differ from unplugged white fill'
      );

      const rendererSrc = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'src', 'overlay', 'card-renderer.js'),
        'utf8'
      );
      assert.equal(rendererSrc.includes('spawnSync'), false, 'card-renderer.js must not spawn FFmpeg');
      assert.equal(rendererSrc.includes('FONT_FILE'), false, 'card-renderer.js must not read FONT_FILE');
    }
  );

  it(
    'renders backgroundless "minimal" (26x12 pill + hollow Backfill pill + 7px gaps + 12x12 dots), ' +
      'multi-pebble "pebbles" theme, solid-filled status icons, and Smoked Obsidian crystal surface',
    () => {
      // Verify backgroundless minimal geometry, multi-pebble pebbles theme + 8px gaps, solid-filled
      // status icons, and Smoked Obsidian (#080b12) crystal surface
      const fs = require('node:fs');
      const path = require('node:path');
      const {LUCIDE_ICON_SPRITES} = require('../../../src/overlay/ui-glyphs');
      assert.ok(
        LUCIDE_ICON_SPRITES.minimal,
        'LUCIDE_ICON_SPRITES.minimal must provide pre-baked minimal pill & dot sprites'
      );
      assert.equal(LUCIDE_ICON_SPRITES.minimal.pillFg.width, 26);
      assert.equal(LUCIDE_ICON_SPRITES.minimal.pillFg.height, 12);
      assert.equal(LUCIDE_ICON_SPRITES.minimal.pillRing.width, 26);
      assert.equal(LUCIDE_ICON_SPRITES.minimal.pillRing.height, 12);
      assert.equal(LUCIDE_ICON_SPRITES.minimal.dotFg.width, 12);
      assert.equal(LUCIDE_ICON_SPRITES.minimal.dotFg.height, 12);

      // Verify status icons (standby moon, live play, backfill rewind, waiting 3-dot ellipsis)
      // are solid-filled silhouettes
      assert.equal(
        LUCIDE_ICON_SPRITES.status.standby.mask[14 * 24 + 6],
        255,
        'status.standby crescent moon interior must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.live.mask[12 * 24 + 10],
        255,
        'status.live play triangle interior must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.backfill.mask[12 * 24 + 8],
        255,
        'status.backfill rewind triangle interior must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waiting.mask[12 * 24 + 5],
        255,
        'status.waiting left ellipsis dot center (x=5, y=12) must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waiting.mask[12 * 24 + 12],
        255,
        'status.waiting middle ellipsis dot center (x=12, y=12) must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waiting.mask[12 * 24 + 19],
        255,
        'status.waiting right ellipsis dot center (x=19, y=12) must be solid-filled (255)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waiting.mask[12 * 24 + 8],
        0,
        'status.waiting gap between left and middle ellipsis dots (x=8, y=12) must be empty (0)'
      );
      assert.equal(
        LUCIDE_ICON_SPRITES.status.waiting.mask[5 * 24 + 12],
        0,
        'status.waiting top center (x=12, y=5) must be empty (0)'
      );

      const minimalSrc = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'src', 'overlay', 'themes', 'minimal.js'),
        'utf8'
      );
      assert.equal(
        minimalSrc.includes('drawStatusGlyph'),
        false,
        'the minimal renderer must never render icons via drawStatusGlyph'
      );
      assert.equal(
        minimalSrc.includes('drawCrystalSurface'),
        false,
        'the minimal renderer must render with no background surface at all'
      );

      const brightSkyFrame = Buffer.alloc(FRAME, 0xd0);
      brightSkyFrame.fill(0x80, 1280 * 720);
      const minCam = new Camera(
        {serial: 'SN0000000066', card_theme: 'minimal', card_position: 'bottom-left', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      const glanceCam = new Camera(
        {serial: 'SN0000000067', card_theme: 'glance', card_position: 'bottom-left', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      const pebblesCam = new Camera(
        {
          serial: 'SN0000000070',
          card_theme: 'pebbles',
          card_position: 'bottom-left',
          card_show_on_live: true,
          telemetry: {temperature: true, last_seen: true},
        },
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      for (const c of [minCam, glanceCam, pebblesCam]) {
        c.applyTelemetryProperties({battery: 85, chargingStatus: 2, wifiRssi: -60, temperature: 21});
        renderCameraCards(c);
      }

      const minBounds = minCam.getCard().getBounds();
      const glanceBounds = glanceCam.getCard().getBounds();
      const pebblesBounds = pebblesCam.getCard().getBounds();
      assert.ok(minBounds);
      assert.ok(glanceBounds);
      assert.ok(pebblesBounds);
      assert.deepEqual(minBounds, {boxX: 24, boxY: 684, boxW: 64, boxH: 12});
      assert.equal(glanceBounds.boxH, 44, 'Glance capsule must be 44px tall for crisp 24x24 icons');
      assert.equal(pebblesBounds.boxH, 44, 'Pebbles split theme must match 44px height');

      // Verify center-top / top-center and center-bottom / bottom-center positions
      const centerTopCam = new Camera(
        {serial: 'SN0000000072', card_theme: 'minimal', card_position: 'center-top', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      const topCenterCam = new Camera(
        {serial: 'SN0000000073', card_theme: 'minimal', card_position: 'top-center', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      const centerBottomCam = new Camera(
        {serial: 'SN0000000074', card_theme: 'minimal', card_position: 'center-bottom', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      const bottomCenterCam = new Camera(
        {serial: 'SN0000000075', card_theme: 'minimal', card_position: 'bottom-center', card_show_on_live: true},
        {frame: brightSkyFrame, lastSeen: '13:45'},
        renderCameraCards
      );
      assert.equal(centerTopCam.getCard().getConfig().position, 'top-center');
      assert.equal(topCenterCam.getCard().getConfig().position, 'top-center');
      assert.equal(centerBottomCam.getCard().getConfig().position, 'bottom-center');
      assert.equal(bottomCenterCam.getCard().getConfig().position, 'bottom-center');
      assert.deepEqual(centerTopCam.getCard().getBounds(), {boxX: 608, boxY: 24, boxW: 64, boxH: 12});
      assert.deepEqual(topCenterCam.getCard().getBounds(), {boxX: 608, boxY: 24, boxW: 64, boxH: 12});
      assert.deepEqual(centerBottomCam.getCard().getBounds(), {boxX: 608, boxY: 684, boxW: 64, boxH: 12});
      assert.deepEqual(bottomCenterCam.getCard().getBounds(), {boxX: 608, boxY: 684, boxW: 64, boxH: 12});
      assert.equal(centerTopCam.getCard().shouldOverlayOnLive(), true);
      assert.equal(centerBottomCam.getCard().shouldOverlayOnLive(), true);
      assert.ok(centerTopCam.getCard().computeMaskPolygon().length > 0);
      assert.ok(centerBottomCam.getCard().computeMaskPolygon().length > 0);

      // Verify minimal theme has NO background (gap pixel stays untouched 0xd0) and keeps bright semantic dot fill
      const minCy = minBounds.boxY + 6;
      const minGapLuma = minCam.getAsleepCardBuffer()[minCy * 1280 + (minBounds.boxX + 29)];
      const minDotCenterLuma = minCam.getAsleepCardBuffer()[minCy * 1280 + (minBounds.boxX + 39)];
      assert.equal(
        minGapLuma,
        0xd0,
        'Minimal theme must have no background surface (gap between pill and dot stays raw 0xd0 backdrop)'
      );
      assert.ok(minDotCenterLuma >= 0xd8, 'Minimal theme dot center must render bright semantic ink');

      // Verify Smoked Obsidian (#080b12 at 54% alpha, borderless) crystal surface and
      // solid-filled status icon on Glance
      const glanceCy = glanceBounds.boxY + 22;
      const glanceCrystalLuma = glanceCam.getAsleepCardBuffer()[glanceCy * 1280 + (glanceBounds.boxX + 44)];
      const glanceMoonFillLuma = glanceCam.getAsleepCardBuffer()[(glanceCy + 2) * 1280 + (glanceBounds.boxX + 22)];
      assert.ok(
        glanceCrystalLuma >= 0x58 && glanceCrystalLuma <= 0x88,
        'Smoked Obsidian crystal surface must smoke bright 0xd0 scenes into 0x58..0x88 luma'
      );
      assert.ok(
        glanceMoonFillLuma >= 0xd8 && glanceMoonFillLuma - glanceCrystalLuma >= 75,
        'Solid-filled standby moon icon must render bright calm-white (>= 0xd8) over Smoked Obsidian glass'
      );
      const blackGlanceCam = new Camera(
        {serial: 'SN0000000071', card_theme: 'glance', card_position: 'bottom-left', sleep_screen: 'black'},
        {frame: null, lastSeen: '13:45'},
        renderCameraCards
      );
      blackGlanceCam.applyTelemetryProperties({battery: 85, chargingStatus: 2, wifiRssi: -60, temperature: 21});
      renderCameraCards(blackGlanceCam);
      const blackCrystalLuma = blackGlanceCam.getAsleepCardBuffer()[glanceCy * 1280 + (glanceBounds.boxX + 44)];
      const blackMoonFillLuma = blackGlanceCam.getAsleepCardBuffer()[(glanceCy + 2) * 1280 + (glanceBounds.boxX + 22)];
      assert.ok(
        blackCrystalLuma >= 0x1a && blackCrystalLuma <= 0x36,
        'Smoked Obsidian crystal surface on black background must stay near classic 0x1a..0x36 luma'
      );
      assert.ok(
        blackMoonFillLuma >= 0xd8,
        'Solid-filled standby moon icon must stay calm-white (>= 0xd8) on dark/black backgrounds'
      );

      // Verify compacted 7px gaps in tight 64x12 minimal: pill [x=0..25], gap1 [x=26..32], bat dot [x=33..44],
      // gap2 [x=45..51], wifi dot [x=52..63]
      const gap1Luma = minCam.getAsleepCardBuffer()[minCy * 1280 + (minBounds.boxX + 29)];
      const gap2Luma = minCam.getAsleepCardBuffer()[minCy * 1280 + (minBounds.boxX + 48)];
      assert.equal(
        gap1Luma,
        gap2Luma,
        'Both compacted 7px inter-item gaps in minimal must preserve identical backdrop luma'
      );

      // Verify Battery dot (x=33) and Wi-Fi dot (x=52) render identical 12x12 dots when healthy unplugged
      for (let row = 0; row < 12; row++) {
        for (let col = 0; col < 12; col++) {
          /** @type {number} */
          const y = minBounds.boxY + row;
          /** @type {number} */
          const pBat = minCam.getAsleepCardBuffer()[y * 1280 + (minBounds.boxX + 33 + col)];
          /** @type {number} */
          const pWifi = minCam.getAsleepCardBuffer()[y * 1280 + (minBounds.boxX + 52 + col)];
          assert.equal(pBat, pWifi, 'Healthy Battery and Wi-Fi 12x12 dots must match identically');
        }
      }

      // Verify minimal Live renders a solid red stadium pill while Backfill renders a hollow red stadium pill ring
      const darkScene = Buffer.alloc(FRAME, 0x24);
      darkScene.fill(0x80, 1280 * 720);
      minCam.getSession().setActive(true);
      minCam.getSession().setMode('p2p');
      const minLive = Buffer.from(renderLiveFrameWithCard(minCam, darkScene));
      minCam.getSession().setMode('download');
      const minBackfill = Buffer.from(renderLiveFrameWithCard(minCam, darkScene));
      assert.equal(
        minLive.equals(minBackfill),
        false,
        'Minimal must distinguish solid Live pill from hollow Backfill pill ring'
      );

      const pillCx = minBounds.boxX + 13;
      const darkBackdropAtGap = minBackfill[minCy * 1280 + (minBounds.boxX + 29)];
      assert.equal(
        minBackfill[minCy * 1280 + pillCx],
        darkBackdropAtGap,
        'Hollow Backfill pill ring center must expose untouched backdrop without any fill'
      );
      assert.ok(
        minLive[minCy * 1280 + pillCx] > darkBackdropAtGap + 20,
        'Live stadium pill center must be solidly filled'
      );

      // Verify zero glare under status icon in Glance: open corner inside moon curve matches adjacent crystal luma
      glanceCam.recordDecodedFrame(darkScene, darkScene, {now: 2000});
      renderCameraCards(glanceCam);
      const glanceOpenGlass = glanceCam.getAsleepCardBuffer()[glanceCy * 1280 + (glanceBounds.boxX + 46)];
      const insideMoonConcavity = glanceCam.getAsleepCardBuffer()[(glanceCy - 4) * 1280 + (glanceBounds.boxX + 32)];
      assert.ok(
        Math.abs(insideMoonConcavity - glanceOpenGlass) <= 2,
        'Status icon must have zero circular glare or halo disc underneath'
      );

      // Verify Pebbles: every enabled icon renders in an identical 44x44 circular pebble separated by 8px
      // untouched video gaps, and merges the 15x15 power badge on top of the top-right battery corner with
      // a crystal cutout
      assert.ok(
        LUCIDE_ICON_SPRITES.powerBadge15,
        'LUCIDE_ICON_SPRITES.powerBadge15 must provide 15x15 top-right badges'
      );
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.bolt.width, 15);
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.solar.width, 15);
      assert.equal(LUCIDE_ICON_SPRITES.powerBadge15.plugged.width, 15);
      assert.ok(
        LUCIDE_ICON_SPRITES.batteryCutout,
        'LUCIDE_ICON_SPRITES.batteryCutout must provide pre-cutout battery shells'
      );

      const {computePebblesCardWidths} = require('../../../src/domain/status-card');
      assert.deepEqual(
        computePebblesCardWidths({
          showBat: true,
          showWifi: true,
          showTemp: true,
          showClock: true,
        }).pebbleWidths,
        [44, 44, 44, 44, 44],
        'Pebbles must allocate identical 44x44 circular pebbles for Status, Battery, Wi-Fi, Temperature, and Clock'
      );
      assert.deepEqual(
        computePebblesCardWidths({
          showBat: false,
          showWifi: true,
          showTemp: false,
          showClock: true,
        }).pebbleWidths,
        [44, 44, 44],
        'Pebbles must omit any icon pebble configured not to be shown'
      );
      assert.deepEqual(
        computePebblesCardWidths({
          showBat: false,
          showWifi: false,
          showTemp: false,
          showClock: false,
        }).pebbleWidths,
        [44],
        'Pebbles must render only the 44x44 Status pebble when all sensor icons are disabled'
      );

      pebblesCam.recordDecodedFrame(darkScene, darkScene, {now: 2000});
      renderCameraCards(pebblesCam);
      const pebblesCy = pebblesBounds.boxY + 22;
      // All-icons layout: [44, 44, 44, 44, 44] with 8px gaps at x offsets 44..51, 96..103, 148..155, 200..207
      for (const gapStart of [44, 96, 148, 200]) {
        /** @type {number} */
        const gapMidX = pebblesBounds.boxX + gapStart + 4;
        assert.equal(
          pebblesCam.getAsleepCardBuffer()[pebblesCy * 1280 + gapMidX],
          0x24,
          'Each 8px gap between separate icon pebbles (offset ' + gapStart + ') must expose the untouched video frame'
        );
      }
      const noTempClockPebblesCam = new Camera(
        {
          serial: 'SN0000000076',
          card_theme: 'pebbles',
          card_position: 'bottom-left',
          telemetry: {battery: true, power_source: false, wifi: true, temperature: false, last_seen: false},
        },
        {frame: darkScene, lastSeen: '13:45'},
        renderCameraCards
      );
      noTempClockPebblesCam.applyTelemetryProperties({battery: 85, chargingStatus: 2, wifiRssi: -60, temperature: 21});
      renderCameraCards(noTempClockPebblesCam);
      assert.equal(
        noTempClockPebblesCam.getCard().getBounds()?.boxW,
        44 + 8 + 44 + 8 + 44,
        'Pebbles bounds must shrink to match only the configured 44x44 pebbles (Status + Battery + Wi-Fi)'
      );
      assert.equal(
        noTempClockPebblesCam.getAsleepCardBuffer()[pebblesCy * 1280 + (pebblesBounds.boxX + 156 + 22)],
        0x24,
        'Disabled Temperature pebble region must remain untouched background video'
      );

      pebblesCam.getSession().setActive(true);
      pebblesCam.getSession().setMode('p2p');
      const pebblesLive = Buffer.from(renderLiveFrameWithCard(pebblesCam, darkScene));
      // Status Pebble interior (boxX + 6, cy) floods with translucent Red jewel tint on Live (V chroma > 145),
      // while Asleep stays neutral crystal (V ~ 127..128)
      const pebbleSampleX = (pebblesBounds.boxX + 6) & ~1;
      const pebbleSampleY = pebblesCy & ~1;
      const pebbleVIdx = 1280 * 720 + 640 * 360 + (pebbleSampleY >> 1) * 640 + (pebbleSampleX >> 1);
      assert.ok(
        Math.abs(pebblesCam.getAsleepCardBuffer()[pebbleVIdx] - 0x80) <= 2,
        'Pebbles Status Pebble must stay neutral crystal without red jewel flood when Asleep'
      );
      assert.ok(
        pebblesLive[pebbleVIdx] > 145,
        'Pebbles Status Pebble must flood with semantic red jewel tint when Live'
      );

      // Verify hairline-free, borderless smooth anti-aliased Smoked Obsidian crystal surface and 2x2 YUV420p
      // chroma on odd-X pebbles battery
      const outerAboveDark = glanceCam.getAsleepCardBuffer()[(glanceBounds.boxY - 1) * 1280 + (glanceBounds.boxX + 46)];
      const darkTopEdge = glanceCam.getAsleepCardBuffer()[glanceBounds.boxY * 1280 + (glanceBounds.boxX + 46)];
      assert.equal(
        outerAboveDark,
        0x24,
        'Smoked Obsidian crystal surface must have zero outer hairline or shadow halo above boxY'
      );
      assert.ok(
        darkTopEdge >= Math.min(0x24, glanceOpenGlass) && darkTopEdge <= Math.max(0x24, glanceOpenGlass) + 2,
        'Smoked Obsidian crystal top edge must transition monotonically without a dark trench or white rim'
      );
      // Verify odd-X battery fill bar in Pebbles (boxX=24, batPebbleX=76, batX=85, fillX=89) blends sky-blue
      // U chroma (> 134) on its left edge
      pebblesCam.applyTelemetryProperties({battery: 80, chargingStatus: 1, wifiRssi: -60, temperature: 21});
      renderCameraCards(pebblesCam);
      const oddFillLeftX = pebblesBounds.boxX + 52 + 9 + 4;
      const oddFillCIdx = (pebblesCy >> 1) * 640 + (oddFillLeftX >> 1);
      const oddFillU = pebblesCam.getAsleepCardBuffer()[1280 * 720 + oddFillCIdx];
      assert.ok(
        oddFillU > 134,
        'Odd-X battery charge fill bar in Pebbles must blend sky-blue U chroma (> 134) on its left edge ' +
          'without odd-column chroma drop'
      );
      glanceCam.getSession().setActive(true);
      const wakingBuf = glanceCam.selectEncoderFrame(5000).frame;
      glanceCam.getSession().setActive(false);
      const wakingIconCenterLuma = wakingBuf[glanceCy * 1280 + (glanceBounds.boxX + 28)];
      assert.ok(
        wakingIconCenterLuma - glanceOpenGlass >= 55,
        'Waking status icon (zap) must be solid-filled in its interior'
      );
    }
  );

  it(
    'renders the diagnostic HUD rail and rows strictly from Camera.buildDebugHud() without ' + 'Camera reach-through',
    () => {
      // Verify: card-renderer.js consumes the frozen { rail, rows } model from Camera.buildDebugHud() without
      // attaching cam onto status snapshots or reading mode/session fields directly in the renderer.
      const fs = require('node:fs');
      const path = require('node:path');
      const rawFrame = Buffer.alloc(FRAME, 0x2a);
      rawFrame.fill(0x80, 1280 * 720);

      const bfCam = new Camera(
        {serial: 'SN0000000090', mode: 'backfill', card_theme: 'hud', card_position: 'bottom-left'},
        {frame: rawFrame, lastSeen: '16:20'},
        renderCameraCards
      );
      const dirCam = new Camera(
        {
          name: 'nursery_cam',
          rtsp_url: 'rtsp://192.0.2.50:554/stream0',
          card_theme: 'hud',
          card_position: 'bottom-left',
        },
        {frame: rawFrame, lastSeen: '16:20'},
        renderCameraCards
      );

      assert.equal(Object.hasOwn(bfCam.prepareCardRenderContext().status, 'cam'), false);
      assert.equal(bfCam.buildDebugHud(2000).rail.modeTag, 'BF  ');
      assert.equal(dirCam.buildDebugHud(2000).rail.modeTag, 'DIR ');

      const bfBuf = Buffer.from(renderLiveFrameWithCard(bfCam, rawFrame, 2000));
      const dirBuf = Buffer.from(renderLiveFrameWithCard(dirCam, rawFrame, 2000));
      assert.equal(bfBuf.equals(dirBuf), false, 'Different HUD rail mode tags (BF vs DIR) must render distinct pixels');

      const rendererSrc = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'src', 'overlay', 'card-renderer.js'),
        'utf8'
      );
      assert.equal(rendererSrc.includes('getConfiguredMode'), false, 'card-renderer.js must not format HUD mode tags');
      assert.equal(rendererSrc.includes('getSessionId'), false, 'card-renderer.js must not format HUD session tags');
      assert.equal(rendererSrc.includes('status.cam'), false, 'card-renderer.js must not read status.cam');
    }
  );

  it('eliminates per-frame crystal, blur, background, visual, and sprite option allocations across overlays', () => {
    // Verify: extractBlurredRegion and prepareBackgroundCanvas reuse scratch/frozen descriptors, Telemetry caches
    // evaluated visual states until mutated, getClockHandsSprite caches frozen sprites, and minimal/glance/pebbles
    // render byte-identical live overlay frames using cached slot/style descriptors and ring buffers.
    const {getClockHandsSprite} = require('../../../src/overlay/ui-glyphs');
    const {drawGlyphSlots, drawWhiteStatusGlyphSlots} = require('../../../src/overlay/card-glyphs');
    const {Telemetry} = require('../../../src/domain/telemetry');

    const rawFrame = Buffer.alloc(FRAME, 0x48);
    rawFrame.fill(0x80, 1280 * 720);

    const clockSpriteA = getClockHandsSprite('14:35', 24);
    const clockSpriteB = getClockHandsSprite('14:35', 24);
    assert.equal(Object.isFrozen(clockSpriteA), true);
    assert.equal(clockSpriteA, clockSpriteB, 'getClockHandsSprite must cache frozen {width, height, mask} sprites');

    const tel = new Telemetry({serial: 'T8161T0000000095'}, '14:35');
    tel.applyProperties({state: 1, battery: 75, wifiRssi: -62, batteryTemperature: 20}, 1000);
    const liveVisA = tel.evaluateVisualState('Live');
    const liveVisB = tel.evaluateVisualState('Live');
    assert.equal(liveVisA, liveVisB, 'Telemetry.evaluateVisualState must return cached frozen visual state');
    tel.updateLastSeen('14:35');
    assert.equal(tel.evaluateVisualState('Live'), liveVisA, 'Unchanged HH:MM must keep cached visual state');
    tel.updateLastSeen('14:36');
    assert.notEqual(tel.evaluateVisualState('Live'), liveVisA, 'Changed HH:MM must invalidate cached visual state');

    const cams = [
      new Camera(
        {serial: 'SN0000000096', card_theme: 'minimal', card_position: 'bottom-left', card_show_on_live: true},
        {frame: rawFrame, lastSeen: '14:35'},
        renderCameraCards
      ),
      new Camera(
        {
          serial: 'SN0000000097',
          card_theme: 'glance',
          card_position: 'bottom-left',
          card_show_on_live: true,
          telemetry: {temperature: true, last_seen: true},
        },
        {frame: rawFrame, lastSeen: '14:35'},
        renderCameraCards
      ),
      new Camera(
        {
          serial: 'SN0000000098',
          card_theme: 'pebbles',
          card_position: 'bottom-left',
          card_show_on_live: true,
          telemetry: {temperature: true, last_seen: true},
        },
        {frame: rawFrame, lastSeen: '14:35'},
        renderCameraCards
      ),
    ];
    for (const c of cams) {
      c.applyTelemetryProperties({state: 1, battery: 64, chargingStatus: 4, wifiRssi: -65, temperature: 22});
      c.getSession().setActive(true);
      c.getSession().setMode('p2p');

      const out1 = renderLiveFrameWithCard(c, rawFrame, 5000);
      const snap1 = Buffer.from(out1);
      const out2 = renderLiveFrameWithCard(c, rawFrame, 5066);
      const snap2 = Buffer.from(out2);
      const out3 = renderLiveFrameWithCard(c, rawFrame, 5133);
      assert.notEqual(out1, out2, 'Consecutive live overlay frames must alternate 2 ring slots');
      assert.equal(out3, out1, 'Third live overlay frame must reuse first ring slot without reallocating');
      assert.equal(snap1.equals(snap2), true, 'Cached live overlay descriptors must render byte-identical frames');
    }

    const pebblesLayout = cams[2].getCard().getLayout();
    const directStBuf = Buffer.from(rawFrame);
    const whiteFastBuf = Buffer.from(rawFrame);
    drawGlyphSlots(directStBuf, pebblesLayout, liveVisA);
    drawWhiteStatusGlyphSlots(whiteFastBuf, pebblesLayout, liveVisA);
    assert.equal(directStBuf.equals(whiteFastBuf), false);
  });

  it('caches the frosted HUD backdrop per unchanged sleeping picture while repainting text and live video', (t) => {
    // Verify: sleeping HUD cards compute drawHudSurface at most once per unchanged sleeping picture across
    // asleep/waking/busy states and idle dynamic ticks, repaint dynamic HUD text rows as time advances, invalidate
    // when lastFrame changes to a new snapshot, and recompute on every live video frame.
    const yuvCanvas = require('../../../src/overlay/yuv-canvas');
    const drawSurfaceSpy = t.mock.method(yuvCanvas, 'drawHudSurface');

    const snapA = Buffer.alloc(FRAME, 0x28);
    snapA.fill(0x80, 1280 * 720);
    const snapB = Buffer.alloc(FRAME, 0xc4);
    snapB.fill(0x80, 1280 * 720);

    const baseNow = Date.now();
    const hudCam = new Camera(
      {serial: 'SN0000000099', card_theme: 'hud', card_position: 'bottom-left', sleep_screen: 'snapshot'},
      {frame: snapA, lastSeen: '15:00'},
      renderCameraCards
    );
    hudCam.applyTelemetryProperties(
      {state: 1, battery: 82, chargingStatus: 2, wifiRssi: -59, temperature: 21},
      false,
      baseNow + 1000
    );
    renderCameraCards(hudCam);
    void hudCam.getCard().getWakingBuffer();
    void hudCam.getCard().getBusyBuffer();

    const asleepBuf = hudCam.getAsleepCardBuffer();
    const idleTickAt1s = Buffer.from(renderLiveFrameWithCard(hudCam, asleepBuf, baseNow + 1000));
    const idleTickAt1sRepeat = Buffer.from(renderLiveFrameWithCard(hudCam, asleepBuf, baseNow + 1000));
    for (let i = 1; i <= 4; i++) {
      renderLiveFrameWithCard(hudCam, asleepBuf, baseNow + 1000 + i * 200);
    }
    const idleTickAt5s = Buffer.from(renderLiveFrameWithCard(hudCam, asleepBuf, baseNow + 5000));

    assert.equal(
      drawSurfaceSpy.mock.callCount(),
      1,
      'Unchanged sleeping picture must compute frosted HUD surface exactly once across cards and idle ticks'
    );
    assert.equal(idleTickAt1s.equals(idleTickAt1sRepeat), true, 'Same-instant idle HUD ticks must be byte-identical');
    assert.equal(
      idleTickAt1s.equals(idleTickAt5s),
      false,
      'Dynamic HUD elapsed-time text rows must still repaint across idle ticks over the cached surface'
    );
    assert.equal(snapA[0], 0x28, 'Sleeping snapshot buffer must never be mutated in place');

    // Updating the sleeping snapshot to a new Buffer must invalidate the cached HUD surface once, then reuse it.
    hudCam.recordDecodedFrame(snapB, snapB, {now: baseNow + 6000, lastSeenHm: '15:01'});
    renderCameraCards(hudCam);
    const idleSnapB1 = Buffer.from(renderLiveFrameWithCard(hudCam, hudCam.getAsleepCardBuffer(), baseNow + 10000));
    const idleSnapB2 = Buffer.from(renderLiveFrameWithCard(hudCam, hudCam.getAsleepCardBuffer(), baseNow + 10200));
    void idleSnapB2;
    assert.equal(
      drawSurfaceSpy.mock.callCount(),
      2,
      'New sleeping snapshot buffer must recompute the frosted HUD surface once and cache it for subsequent ticks'
    );
    const bounds = hudCam.getCard().getBounds();
    assert.ok(bounds);
    const scrimSampleIdx = (bounds.boxY + 4) * 1280 + (bounds.boxX + 40);
    assert.notEqual(
      idleTickAt1s[scrimSampleIdx],
      idleSnapB1[scrimSampleIdx],
      'Updated sleeping snapshot must alter normalized blurred luma beneath the HUD scrim'
    );

    // Live video frames must recompute the frosted HUD surface on each frame without corrupting the sleeping cache.
    hudCam.getSession().setActive(true);
    hudCam.getSession().setMode('p2p');
    hudCam.getSession().setFirstFrameAt(baseNow + 11000);
    hudCam.getSession().setGotVideo(true);
    const liveFrame1 = Buffer.alloc(FRAME, 0x35);
    liveFrame1.fill(0x80, 1280 * 720);
    const liveFrame2 = Buffer.alloc(FRAME, 0xb8);
    liveFrame2.fill(0x80, 1280 * 720);
    const liveOut1 = Buffer.from(renderLiveFrameWithCard(hudCam, liveFrame1, baseNow + 11500));
    const liveOut2 = Buffer.from(renderLiveFrameWithCard(hudCam, liveFrame2, baseNow + 11567));
    assert.equal(drawSurfaceSpy.mock.callCount(), 4, 'Live HUD overlays must blur each live video frame');
    assert.notEqual(liveOut1[scrimSampleIdx], liveOut2[scrimSampleIdx]);

    // Returning to sleep with snapB unchanged must reuse the cached snapB HUD surface without recomputing.
    hudCam.getSession().setActive(false);
    hudCam.getFrames().setCurrentFrame(null);
    renderLiveFrameWithCard(hudCam, hudCam.getAsleepCardBuffer(), baseNow + 15000);
    renderLiveFrameWithCard(hudCam, hudCam.getAsleepCardBuffer(), baseNow + 15200);
    assert.equal(
      drawSurfaceSpy.mock.callCount(),
      4,
      'Returning to sleep on unchanged lastFrame must reuse the cached sleeping HUD surface'
    );
  });

  it('paints privacy covers and debug overlays beneath StatusCard across live frames and sleeping cards', () => {
    // Verify: deterministic paint order (privacy covers -> debug overlay -> StatusCard) across black/frost/pixelate
    // covers, clean lastFrame/rawFrame immutability, live temporal frost damping vs undamped sleeping cards, and
    // skipping covers/debug on solid black/slate sleep screens.
    const makePatternFrame = (/** @type {number} */ baseY) => {
      const buf = Buffer.alloc(FRAME);
      for (let y = 0; y < 720; y++) {
        const row = y * 1280;
        for (let x = 0; x < 1280; x++) {
          const checker = ((x >> 3) + (y >> 3)) & 1 ? 30 : -30;
          buf[row + x] = Math.max(16, Math.min(235, baseY + checker));
        }
      }
      buf.fill(0x90, 1280 * 720, 1280 * 720 + 640 * 360);
      buf.fill(0x70, 1280 * 720 + 640 * 360);
      return buf;
    };

    const rawSnap = makePatternFrame(190);
    const rawSnapCopy = Buffer.from(rawSnap);

    // 1. Deterministic paint order on live frames for black, frost, and pixelate covers + debug overlay.
    for (const cover of ['black', 'frost', 'pixelate']) {
      const cam = createMaskedOverlayCamera(
        {
          name: 'order_' + cover,
          rtsp_url: 'rtsp://192.0.2.70:554/live0',
          card_theme: 'minimal',
          card_position: 'bottom-left',
          card_show_on_live: true,
          mask_tracking: {debug_overlay: 'grid'},
          privacy_masks: [{id: 'corner_zone', target: 'region', approx_box: [0.0, 0.85, 0.35, 0.15], cover}],
        },
        rawSnap
      );
      cam.getSession().setActive(true);
      cam.getSession().setMode('rtsp');

      const out = Buffer.from(renderLiveFrameWithCard(cam, rawSnap, 20_000));
      assert.equal(rawSnap.equals(rawSnapCopy), true, 'rawFrame must never be mutated in place for cover ' + cover);
      const liveLastFrame = cam.getFrames().getLastFrame();
      assert.ok(liveLastFrame);
      assert.equal(
        Buffer.from(liveLastFrame).equals(rawSnapCopy),
        true,
        'FramePipeline.lastFrame must stay clean and unmasked for cover ' + cover
      );

      // Inside the privacy cover (away from minimal 26x12 pill at x=24..50, y=684..696): pixels must be covered.
      const coveredSampleIdx = 690 * 1280 + 200;
      if (cover === 'black') {
        assert.equal(out[coveredSampleIdx], 16, 'Black cover must fill BT.709 TV black luma (Y=16)');
        const cIdx = (690 >> 1) * 640 + (200 >> 1);
        assert.equal(out[1280 * 720 + cIdx], 128, 'Black cover must fill neutral U=128');
        assert.equal(out[1280 * 720 + 640 * 360 + cIdx], 128, 'Black cover must fill neutral V=128');
      } else {
        assert.notEqual(
          out[coveredSampleIdx],
          rawSnap[coveredSampleIdx],
          cover + ' cover must transform pixels inside covered rectangle'
        );
      }

      // StatusCard live red stadium pill center (x=37, y=690) must be painted ON TOP of the cover and debug overlay.
      const pillBounds = cam.getCard().getBounds();
      assert.ok(pillBounds);
      const pillCx = pillBounds.boxX + 13;
      const pillCy = pillBounds.boxY + 6;
      const pillCIdx = (pillCy >> 1) * 640 + (pillCx >> 1);
      assert.ok(
        out[1280 * 720 + 640 * 360 + pillCIdx] > 165,
        'StatusCard live red pill must stay unobstructed on top of ' + cover + ' cover and debug overlay'
      );

      // Debug overlay state pill at top-center (y=6..20, x=640) must also paint on live frame.
      assert.notEqual(
        out[12 * 1280 + 640],
        rawSnap[12 * 1280 + 640],
        'Debug overlay state pill must paint when debug_overlay is active'
      );
    }

    // 2. Sleeping, waking, and busy snapshot cards paint covers + debug beneath StatusCard and keep lastFrame clean.
    const sleepSnapCam = createMaskedOverlayCamera(
      {
        serial: 'T8161T0000000201',
        card_theme: 'minimal',
        card_position: 'bottom-left',
        sleep_screen: 'snapshot',
        mask_tracking: {debug_overlay: 'outline'},
        privacy_masks: [{id: 'corner_tv', target: 'region', approx_box: [0.0, 0.85, 0.35, 0.15], cover: 'black'}],
      },
      rawSnap
    );
    const asleepBuf = sleepSnapCam.getAsleepCardBuffer();
    const wakingBuf = sleepSnapCam.getCard().getWakingBuffer();
    const busyBuf = sleepSnapCam.getCard().getBusyBuffer();
    /** @type {Array<[string, Uint8Array]>} */
    const sleepCards = [
      ['asleep', asleepBuf],
      ['waking', wakingBuf],
      ['busy', busyBuf],
    ];
    for (const [label, buf] of sleepCards) {
      assert.equal(buf[690 * 1280 + 200], 16, label + ' snapshot card must paint black privacy cover');
      // Minimal StatusCard pill center (x=37, y=690) must be bright (> 100) on top of the Y=16 black cover.
      assert.ok(buf[690 * 1280 + 37] > 100, label + ' snapshot StatusCard must render on top of privacy cover');
    }
    const sleepLastFrame = sleepSnapCam.getFrames().getLastFrame();
    assert.ok(sleepLastFrame);
    assert.equal(
      Buffer.from(sleepLastFrame).equals(rawSnapCopy),
      true,
      'Sleeping card renders must keep FramePipeline.lastFrame completely clean'
    );

    // 3. Solid black and slate sleep screens must SKIP privacy covers and debug overlays completely.
    for (const sleepScreen of ['black', 'slate']) {
      const solidCam = createMaskedOverlayCamera(
        {
          serial: sleepScreen === 'black' ? 'T8161T0000000202' : 'T8161T0000000203',
          card_theme: 'none',
          sleep_screen: sleepScreen,
          mask_tracking: {debug_overlay: 'full'},
          privacy_masks: [{id: 'center_tv', target: 'region', approx_box: [0.25, 0.25, 0.5, 0.5], cover: 'frost'}],
        },
        rawSnap
      );
      const expectedY = sleepScreen === 'black' ? 0x10 : 0x22;
      const solidBuf = solidCam.getAsleepCardBuffer();
      assert.equal(solidBuf[360 * 1280 + 640], expectedY, sleepScreen + ' sleep screen must skip privacy covers');
      assert.equal(solidBuf[12 * 1280 + 640], expectedY, sleepScreen + ' sleep screen must skip debug state pill');
      assert.equal(solidBuf[72 * 1280 + 640], expectedY, sleepScreen + ' sleep screen must skip debug grid lines');
    }

    // 4. Live frost uses per-camera FrostTemporalCache damping while sleeping cards snap undamped.
    const darkFrame = Buffer.alloc(FRAME, 0x20);
    darkFrame.fill(0x80, 1280 * 720);
    const brightFrame = Buffer.alloc(FRAME, 0xd0);
    brightFrame.fill(0x80, 1280 * 720);

    const frostCam = createMaskedOverlayCamera(
      {
        name: 'frost_damping_cam',
        rtsp_url: 'rtsp://192.0.2.71:554/live0',
        card_theme: 'none',
        sleep_screen: 'snapshot',
        privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.25, 0.25, 0.5, 0.5], cover: 'frost'}],
      },
      darkFrame
    );
    const centerIdx = 360 * 1280 + 640;
    const liveFrostDark = Buffer.from(renderLiveFrameWithCard(frostCam, darkFrame, 30_000))[centerIdx];
    const liveFrostBrightStep1 = Buffer.from(renderLiveFrameWithCard(frostCam, brightFrame, 30_066))[centerIdx];

    frostCam.recordDecodedFrame(brightFrame, brightFrame, {now: 31_000, lastSeenHm: '12:01'});
    renderCameraCards(frostCam);
    const sleepingFrostBright = frostCam.getAsleepCardBuffer()[centerIdx];

    assert.ok(
      sleepingFrostBright > liveFrostBrightStep1 + 15,
      'Sleeping snapshot frost must snap undamped (' +
        sleepingFrostBright +
        ') while live frost stays temporally damped (' +
        liveFrostBrightStep1 +
        ' from ' +
        liveFrostDark +
        ')'
    );

    // 5. Dynamic HUD sleeping ticks paint undamped covers on snapshot screens and skip on solid black sleep screens.
    const hudSnapCam = createMaskedOverlayCamera(
      {
        serial: 'T8161T0000000204',
        card_theme: 'hud',
        card_position: 'bottom-left',
        sleep_screen: 'snapshot',
        privacy_masks: [{id: 'top_tv', target: 'region', approx_box: [0.25, 0.1, 0.5, 0.3], cover: 'black'}],
      },
      rawSnap
    );
    const hudSleepTick = Buffer.from(renderLiveFrameWithCard(hudSnapCam, hudSnapCam.getAsleepCardBuffer(), 40_000));
    assert.equal(hudSleepTick[180 * 1280 + 640], 16, 'Dynamic HUD sleeping snapshot tick must keep privacy cover');

    const hudSolidCam = createMaskedOverlayCamera(
      {
        serial: 'T8161T0000000205',
        card_theme: 'hud',
        card_position: 'bottom-left',
        sleep_screen: 'black',
        mask_tracking: {debug_overlay: 'outline'},
        privacy_masks: [{id: 'top_tv', target: 'region', approx_box: [0.25, 0.1, 0.5, 0.3], cover: 'frost'}],
      },
      rawSnap
    );
    const hudSolidTick = Buffer.from(renderLiveFrameWithCard(hudSolidCam, hudSolidCam.getAsleepCardBuffer(), 40_000));
    assert.equal(hudSolidTick[180 * 1280 + 640], 0x10, 'Dynamic HUD solid black sleep screen must skip covers');
    assert.equal(hudSolidTick[12 * 1280 + 640], 0x10, 'Dynamic HUD solid black sleep screen must skip debug pill');
  });

  it(
    'preserves zero-copy live fast path when inactive and paints live covers without StatusCard ' +
      'when card_show_on_live is false',
    () => {
      // Verify: renderLiveFrameWithCard returns rawFrame zero-copy when no privacy covers/debug are active and
      // card_show_on_live is false, and copies into liveOverlayBufs to paint covers + debug without StatusCard
      // when privacy overlays are active and card_show_on_live is false.
      const rawFrame = Buffer.alloc(FRAME, 0xc0);
      rawFrame.fill(0x80, 1280 * 720);
      const rawCopy = Buffer.from(rawFrame);

      // A. Disabled privacy masks + card_show_on_live: false -> strict zero-copy fast path.
      const disabledCam = new Camera(
        {serial: 'T8161T0000000210', card_theme: 'minimal', card_position: 'bottom-left', card_show_on_live: false},
        {frame: rawFrame, lastSeen: '12:00'},
        renderCameraCards
      );
      assert.equal(renderLiveFrameWithCard(disabledCam, rawFrame, 50_000), rawFrame);

      // B. Privacy masks enabled with cover: 'none' and debug_overlay: 'off' + card_show_on_live: false -> zero-copy!
      const inactiveMaskCam = createMaskedOverlayCamera(
        {
          name: 'inactive_mask_cam',
          rtsp_url: 'rtsp://192.0.2.72:554/live0',
          card_theme: 'minimal',
          card_position: 'bottom-left',
          card_show_on_live: false,
          mask_tracking: {debug_overlay: 'off'},
          privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.25, 0.25, 0.5, 0.5], cover: 'none'}],
        },
        rawFrame
      );
      assert.equal(renderLiveFrameWithCard(inactiveMaskCam, rawFrame, 50_000), rawFrame);

      // Enabling a timed debug overlay activates scratch-buffer painting without StatusCard, then reverts to zero-copy.
      const tracker = inactiveMaskCam.getPrivacyMasks();
      assert.ok(tracker);
      tracker.setDebugOverlayOverride('outline', 5000, 50_000);
      const debugOnlyOut = renderLiveFrameWithCard(inactiveMaskCam, rawFrame, 51_000);
      assert.notEqual(debugOnlyOut, rawFrame, 'Active debug overlay must copy rawFrame into liveOverlayBufs');
      assert.equal(rawFrame.equals(rawCopy), true, 'rawFrame must stay untouched when painting debug-only overlay');
      // StatusCard pill location (x=37, y=690) must stay untouched raw luma (0xc0) because card_show_on_live is false.
      assert.equal(debugOnlyOut[690 * 1280 + 37], 0xc0, 'StatusCard must not draw when card_show_on_live is false');
      // After TTL expiry, zero-copy fast path is restored.
      assert.equal(renderLiveFrameWithCard(inactiveMaskCam, rawFrame, 55_000), rawFrame);

      // C. Active cover + card_show_on_live: false -> alternates 2-slot liveOverlayBufs and omits StatusCard.
      const coverOnlyCam = createMaskedOverlayCamera(
        {
          name: 'cover_only_live_cam',
          rtsp_url: 'rtsp://192.0.2.73:554/live0',
          card_theme: 'minimal',
          card_position: 'bottom-left',
          card_show_on_live: false,
          privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.25, 0.25, 0.5, 0.5], cover: 'black'}],
        },
        rawFrame
      );
      const out1 = renderLiveFrameWithCard(coverOnlyCam, rawFrame, 60_000);
      const out2 = renderLiveFrameWithCard(coverOnlyCam, rawFrame, 60_066);
      const out3 = renderLiveFrameWithCard(coverOnlyCam, rawFrame, 60_133);
      assert.notEqual(out1, rawFrame);
      assert.notEqual(out1, out2, 'Cover-only live renders must alternate 2-slot liveOverlayBufs ring');
      assert.equal(out3, out1, 'Third cover-only live render must reuse slot 0');
      assert.equal(out1[360 * 1280 + 640], 16, 'Cover-only live render must paint privacy cover');
      assert.equal(out1[690 * 1280 + 37], 0xc0, 'Cover-only live render must not draw StatusCard');
      assert.equal(rawFrame.equals(rawCopy), true, 'rawFrame must remain clean');
    }
  );

  it(
    'invalidates cached HUD backdrop on in-place snapshot edits, renders unknown battery badge, ' +
      'and evicts the 64-entry clock hands cache',
    (t) => {
      // Verify: computeHudBackdropStamp detects in-place mutation of the same sleeping snapshot Buffer,
      // powerBadge15.unknown renders when hasBat is false, and getClockHandsSprite / card-glyphs evict oldest entries
      // past the 64-entry clock cache cap.
      const yuvCanvas = require('../../../src/overlay/yuv-canvas');
      const {getClockHandsSprite} = require('../../../src/overlay/ui-glyphs');
      const drawSurfaceSpy = t.mock.method(yuvCanvas, 'drawHudSurface');

      // 1. In-place mutation of sleeping snapshot Buffer invalidates HUD backdrop stamp.
      const mutableSnap = Buffer.alloc(FRAME, 0x26);
      mutableSnap.fill(0x80, 1280 * 720);
      const hudCam = new Camera(
        {serial: 'SN0000000230', card_theme: 'hud', card_position: 'bottom-left', sleep_screen: 'snapshot'},
        {frame: mutableSnap, lastSeen: '10:00'},
        renderCameraCards
      );
      const bounds = hudCam.getCard().getBounds();
      assert.ok(bounds);
      const scrimSampleIdx = (bounds.boxY + 4) * 1280 + (bounds.boxX + 40);
      const outBefore = Buffer.from(renderLiveFrameWithCard(hudCam, mutableSnap, 10_000));
      assert.equal(drawSurfaceSpy.mock.callCount(), 1);

      // Mutate the exact same Buffer object in place inside the HUD blur region.
      mutableSnap.fill(0xd2, 0, 1280 * 720);
      const outAfter = Buffer.from(renderLiveFrameWithCard(hudCam, mutableSnap, 10_000));
      assert.equal(drawSurfaceSpy.mock.callCount(), 2, 'In-place snapshot mutation must invalidate HUD backdrop stamp');
      assert.notEqual(outBefore[scrimSampleIdx], outAfter[scrimSampleIdx]);

      // 2. powerBadge15.unknown renders when hasBat is false (distinct from known battery and hidden battery slot).
      const bg = Buffer.alloc(FRAME, 0x30);
      bg.fill(0x80, 1280 * 720);
      const unknownBatCam = new Camera(
        {serial: 'SN0000000231', card_theme: 'glance', card_position: 'bottom-left'},
        {frame: bg, lastSeen: '10:00'},
        renderCameraCards
      );
      const knownBatCam = new Camera(
        {serial: 'SN0000000232', card_theme: 'glance', card_position: 'bottom-left'},
        {frame: bg, lastSeen: '10:00'},
        renderCameraCards
      );
      const hiddenBatCam = new Camera(
        {
          serial: 'SN0000000233',
          card_theme: 'glance',
          card_position: 'bottom-left',
          telemetry: {battery: false},
        },
        {frame: bg, lastSeen: '10:00'},
        renderCameraCards
      );
      knownBatCam.applyTelemetryProperties({battery: 80, chargingStatus: 2, wifiRssi: -60});
      renderCameraCards(unknownBatCam);
      renderCameraCards(knownBatCam);
      renderCameraCards(hiddenBatCam);
      const unknownBuf = Buffer.from(unknownBatCam.getAsleepCardBuffer());
      const knownBuf = Buffer.from(knownBatCam.getAsleepCardBuffer());
      const hiddenBuf = Buffer.from(hiddenBatCam.getAsleepCardBuffer());
      assert.equal(unknownBuf.equals(knownBuf), false, 'Unknown battery badge must differ from known battery');
      assert.equal(unknownBuf.equals(hiddenBuf), false, 'Unknown battery badge must differ from disabled battery slot');

      // 3. 64-entry clock cache FIFO eviction in getClockHandsSprite and card-glyphs slot position cache.
      // Use 05:00..06:04 so hours % 12 does not collide with timestamps from earlier tests in this file.
      const clockCam = new Camera(
        {
          serial: 'SN0000000234',
          card_theme: 'glance',
          card_position: 'bottom-left',
          telemetry: {last_seen: true},
        },
        {frame: bg, lastSeen: '05:00'},
        renderCameraCards
      );
      const firstClock = getClockHandsSprite('05:00', 24);
      const secondClock = getClockHandsSprite('05:01', 24);
      for (let i = 2; i < 64; i++) {
        const hh = String(5 + Math.floor(i / 60)).padStart(2, '0');
        const mm = String(i % 60).padStart(2, '0');
        clockCam.getTelemetry().updateLastSeen(hh + ':' + mm);
        renderCameraCards(clockCam);
      }
      assert.equal(getClockHandsSprite('05:00', 24), firstClock);
      // 65th distinct HH:MM evicts '05:00' while keeping '05:01' (check '05:01' first so '05:00' re-insert does not
      // evict '05:01').
      clockCam.getTelemetry().updateLastSeen('06:04');
      renderCameraCards(clockCam);
      assert.equal(getClockHandsSprite('05:01', 24), secondClock);
      assert.notEqual(getClockHandsSprite('05:00', 24), firstClock);
    }
  );
});
