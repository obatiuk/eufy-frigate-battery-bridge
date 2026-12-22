/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Telemetry property normalization, change detection, RSSI tiers, and 6-color semantic visuals.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  FRAME,
  PROCESS_SIGNALS,
  CARD_THEMES,
  CARD_POSITIONS,
  CARD_STATUS_TITLES,
  STREAM_MODES,
  COLOR_WHITE,
  COLOR_RED,
  COLOR_GREY,
  COLOR_BLUE,
  COLOR_YELLOW,
  COLOR_PURPLE,
  resolveCameraConfig,
} = require('../../../src/infra/config');
const {WAKE_KINDS, WakeRequest, Camera} = require('../../../src/domain/camera');
const {
  STATUS_KINDS,
  POWER_LABELS,
  EUFY_CHARGING_STATUS,
  EUFY_POWER_SOURCES,
  WIFI_SIGNAL_LEVELS,
  DETECTION_CHANNEL_SPECS,
  MOTION_DETECTION_PROP_SET,
  Telemetry,
  unwrapProperty,
  hasMotionDetectionProperty,
  parseTelemetryProperties,
  detectTelemetryChanges,
  evaluateTelemetryState,
} = require('../../../src/domain/telemetry');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');

const SERIAL = 'T8161T0000000000';

/**
 * Builds a telemetry model that already holds healthy online readings.
 *
 * @returns {Telemetry}
 */
function createOnlineTelemetry() {
  const tel = new Telemetry({serial: SERIAL});
  tel.applyProperties({state: 1, battery: 80, wifiRssi: -60, wifiSignalLevel: 3});
  return tel;
}

describe('Telemetry Wi-Fi tier from RSSI', () => {
  it('uses the same integer-rounded dBm for the stored tier as the card visual does', () => {
    // Verify: -65.4 dBm rounds to -65 dBm (strong, 4 bars) on the card, so the stored tier must be 4 as well.
    // Otherwise the card shows 4 bars while the change detection believes 3 bars.
    const tel = new Telemetry({serial: SERIAL});
    tel.applyProperties({battery: 80, wifiRssi: -65.4});
    const visual = evaluateTelemetryState('Asleep', {telCfg: {enabled: true}, wifi: null, rssi: tel.rssi});
    assert.equal(visual.wifiBars, 4);
    assert.equal(tel.wifi, 4);
  });

  it('maps integer dBm boundaries to 4, 3, 2, and 1 bars', () => {
    // Verify: maps integer dBm boundaries to 4, 3, 2, and 1 bars.
    const expectations = [
      [-65, 4],
      [-66, 3],
      [-72, 3],
      [-73, 2],
      [-80, 2],
      [-81, 1],
    ];
    for (const [dbm, bars] of expectations) {
      const tel = new Telemetry({serial: SERIAL});
      tel.applyProperties({battery: 80, wifiRssi: dbm});
      assert.equal(tel.wifi, bars, 'rssi ' + dbm + ' must give ' + bars + ' bars');
    }
  });
});

describe('Telemetry RSSI reset on state-reported offline', () => {
  it('clears the stale RSSI and Wi-Fi tier when the camera reports low-battery offline (state=3)', () => {
    // Verify: a shut-off camera has no live radio link, so the last RSSI must not keep driving the Wi-Fi bars.
    const tel = createOnlineTelemetry();
    assert.equal(tel.rssi, -60);
    assert.equal(tel.wifi, 4);

    tel.applyProperties({state: 3, battery: 2, chargingStatus: 2});

    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(tel.rssi, null);
    assert.equal(tel.wifi, null);
    assert.equal(tel.toStatusSummary()?.rssi_dbm, null);
  });

  it('clears an RSSI delivered in the same update as the offline state', () => {
    // Verify: clears an RSSI delivered in the same update as the offline state.
    const tel = createOnlineTelemetry();
    tel.applyProperties({state: 3, battery: 2, chargingStatus: 2, wifiRssi: -100});
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(tel.rssi, null);
  });

  it('keeps the dead-link RSSI that defines a state=0 offline classification', () => {
    // Verify: state=0 is offline only because the RSSI is at or below -95 dBm, so resetting it would flip the
    // classification back to online on the next poll and flap.
    const tel = createOnlineTelemetry();
    tel.applyProperties({state: 0, battery: 45, wifiRssi: -100});
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(tel.rssi, -100);
    tel.applyProperties({state: 0, battery: 45, wifiRssi: -100});
    assert.equal(tel.isDeviceOffline(), true);
    assert.equal(tel.rssi, -100);
  });

  it('keeps the RSSI of a camera that is online', () => {
    // Verify: keeps the RSSI of a camera that is online.
    const tel = createOnlineTelemetry();
    tel.applyProperties({state: 1, battery: 79, wifiRssi: -70});
    assert.equal(tel.isDeviceOffline(), false);
    assert.equal(tel.rssi, -70);
    assert.equal(tel.wifi, 3);
  });

  it('restores RSSI and tier from the first reading after the camera comes back online', () => {
    // Verify: restores RSSI and tier from the first reading after the camera comes back online.
    const tel = createOnlineTelemetry();
    tel.applyProperties({state: 3, battery: 2, chargingStatus: 2});
    assert.equal(tel.rssi, null);

    tel.applyProperties({state: 1, battery: 100, chargingStatus: 2, wifiRssi: -72});
    assert.equal(tel.isDeviceOffline(), false);
    assert.equal(tel.rssi, -72);
    assert.equal(tel.wifi, 3);
  });
});

describe('parseTelemetryProperties', () => {
  it('unwraps legacy { value } wrappers, fallback aliases, and trims device strings', () => {
    // Verify: raw Eufy property bags (direct or { value }-wrapped) normalize into one frozen structure.
    const parsed = parseTelemetryProperties({
      name: {value: '  Front Porch  '},
      model: {value: '  T8161  '},
      softwareVersion: {value: ' 3.4.3.0 '},
      state: {value: '1'},
      batteryLevel: {value: '84'},
      cellularSignalLevel: {value: 2},
      cellularRSSI: {value: -76},
      temperature: {value: 22},
      light: {value: true},
      powerWorkingMode: {value: '2'},
      recordingClipLength: {value: '60'},
      recordingEndClipMotionStops: {value: false},
      streamingQuality: {value: '7'},
    });

    assert.equal(Object.isFrozen(parsed), true);
    assert.equal(parsed.deviceName, 'Front Porch');
    assert.equal(parsed.modelName, 'T8161');
    assert.equal(parsed.firmware, '3.4.3.0');
    assert.equal(parsed.model, '  T8161  ');
    assert.equal(parsed.swVer, ' 3.4.3.0 ');
    assert.equal(parsed.hasStateProp, true);
    assert.equal(parsed.deviceState, 1);
    assert.equal(parsed.hasBatteryProp, true);
    assert.equal(parsed.battery, 84);
    assert.equal(parsed.wifi, 2);
    assert.equal(parsed.rssi, -76);
    assert.equal(parsed.temp, 22);
    assert.equal(parsed.light, true);
    assert.equal(parsed.hwPowerMode, 2);
    assert.equal(parsed.hwClipLength, 60);
    assert.equal(parsed.hwEndEarly, false);
    assert.equal(parsed.hwQuality, 7);
  });

  it('ignores non-negative RSSI, NaN hardware numbers, and missing optional fields', () => {
    // Verify: positive/zero RSSI placeholders and NaN numeric properties map to null without corrupting cached state.
    const parsed = parseTelemetryProperties({
      wifiRssi: 0,
      state: 'invalid',
      powerWorkingMode: 'invalid',
      light: 'yes',
    });

    assert.equal(parsed.hasStateProp, true);
    assert.equal(parsed.deviceState, null);
    assert.equal(parsed.hasBatteryProp, false);
    assert.equal(parsed.battery, null);
    assert.equal(parsed.rssi, null);
    assert.equal(parsed.light, null);
    assert.equal(parsed.hwPowerMode, null);
  });
});

describe('detectTelemetryChanges', () => {
  it('flags major state transitions, Wi-Fi/temperature visual shifts, and minor sensor updates distinctly', () => {
    // Verify: change detection separates card-rebuilding state shifts from Wi-Fi/temperature tier updates and minor
    // debug-only readings.
    const basePrev = {
      hadInitialTelemetry: true,
      prevBattery: 70,
      prevCharging: false,
      prevWifi: 3,
      prevRssi: -70,
      prevTemp: 24,
      prevLight: false,
      wasLowBat: false,
      wasCritBat: false,
      wasOffline: false,
    };

    const minorShift = detectTelemetryChanges(
      basePrev,
      {
        battery: 69,
        charging: false,
        wifi: 3,
        rssi: -71,
        temp: 24,
        lightOn: false,
        nowLowBat: false,
        nowCritBat: false,
        nowOffline: false,
      },
      {model: 'T8161', swVer: '3.4.3.0'}
    );
    assert.equal(Object.isFrozen(minorShift), true);
    assert.equal(minorShift.stateChanged, false);
    assert.equal(minorShift.wifiTierChanged, false);
    assert.equal(minorShift.minorTelemetryChanged, true);

    const tempTierShift = detectTelemetryChanges(
      basePrev,
      {
        battery: 70,
        charging: false,
        wifi: 3,
        rssi: -70,
        temp: 40,
        lightOn: false,
        nowLowBat: false,
        nowCritBat: false,
        nowOffline: false,
      },
      {model: 'T8161', swVer: '3.4.3.0'}
    );
    assert.equal(tempTierShift.stateChanged, false);
    assert.equal(tempTierShift.wifiTierChanged, true);
    assert.equal(tempTierShift.minorTelemetryChanged, true);

    const swapShift = detectTelemetryChanges(
      basePrev,
      {
        battery: 85,
        charging: false,
        wifi: 3,
        rssi: -70,
        temp: 24,
        lightOn: false,
        nowLowBat: false,
        nowCritBat: false,
        nowOffline: false,
      },
      {model: 'T8161', swVer: '3.4.3.0'}
    );
    assert.equal(swapShift.stateChanged, true);
    assert.equal(swapShift.minorTelemetryChanged, false);
  });
});

describe('Telemetry Semantic Colors, Segments & Property Parsing', () => {
  it('evaluates 6-color semantic state across status, battery, charging, Wi-Fi RSSI, and temperature', () => {
    // Verify: evaluates 6-color semantic state across status, battery, charging, Wi-Fi RSSI, and temperature.
    assert.equal(unwrapProperty({value: 85}), 85);
    assert.equal(unwrapProperty(42), 42);
    assert.equal(unwrapProperty(null), null);

    const lowBatState = evaluateTelemetryState('Asleep (Low Battery)', {
      telCfg: {
        enabled: true,
        battery: true,
        powerSource: true,
        wifi: true,
        rssi: true,
        temperature: true,
        lastSeen: true,
      },
      battery: 25,
      charging: false,
      economyMode: true,
      wifi: 1,
      rssi: -82,
      temp: 52,
      lastSeen: '19:45',
    });
    assert.equal(lowBatState.statusKind, 'low');
    assert.deepEqual(lowBatState.statusRgb, COLOR_WHITE);
    assert.deepEqual(lowBatState.batRgb, [250, 204, 21]);
    assert.equal(lowBatState.wifiBars, 1);
    assert.deepEqual(lowBatState.tempRgb, [232, 121, 249]);

    const chargingState = evaluateTelemetryState('Waking Up...', {
      telCfg: {
        enabled: true,
        battery: true,
        powerSource: true,
        wifi: true,
        rssi: true,
        temperature: true,
        lastSeen: true,
      },
      battery: 55,
      charging: true,
      powerLabel: 'Charging',
      economyMode: false,
      lowBatThreshold: 20,
      wifi: 4,
      rssi: -55,
      temp: 24,
      lastSeen: '19:45',
    });
    assert.equal(chargingState.statusKind, 'waking');
    assert.deepEqual(chargingState.batRgb, [56, 189, 248]);
    assert.equal(chargingState.wifiBars, 4);
    assert.deepEqual(chargingState.tempRgb, COLOR_WHITE);

    const liveState = evaluateTelemetryState('Live', {
      telCfg: {
        enabled: true,
        battery: true,
        powerSource: true,
        wifi: true,
        rssi: true,
        temperature: true,
        lastSeen: true,
      },
      battery: 90,
      charging: false,
      powerLabel: 'Plugged',
      economyMode: false,
      lowBatThreshold: 20,
      wifi: 2,
      rssi: -72,
      temp: 0,
      lastSeen: '19:45',
    });
    assert.equal(liveState.statusKind, 'live');
    assert.deepEqual(liveState.batRgb, COLOR_WHITE);
    assert.equal(liveState.wifiBars, 3);
    assert.deepEqual(liveState.tempRgb, [56, 189, 248]);
    assert.equal(liveState.powerLabel, 'Plugged');
    assert.equal(liveState.seenVal, '19:45');
  });

  it(
    'matches the calm-white-when-healthy and sky-blue charging palette across Status, Battery, ' +
      'Wi-Fi, and Temperature',
    () => {
      // Verify: matches the calm-white-when-healthy and sky-blue charging palette across Status, Battery, Wi-Fi, and
      // Temperature.
      const allEnabled = {
        enabled: true,
        battery: true,
        powerSource: true,
        wifi: true,
        rssi: true,
        temperature: true,
        lastSeen: true,
      };

      // 1. Status colors: Red (Live / Backfill), Calm White (Asleep & Asleep Low Battery
      // sleep-ready), Grey (Disconnected), Blue (Waking Up...), Yellow (Waiting)
      assert.deepEqual(evaluateTelemetryState('Live', {telCfg: allEnabled}).statusRgb, COLOR_RED);
      assert.equal(evaluateTelemetryState('Live', {telCfg: allEnabled}).statusKind, 'live');
      assert.deepEqual(evaluateTelemetryState('Backfill', {telCfg: allEnabled}).statusRgb, COLOR_RED);
      assert.equal(evaluateTelemetryState('Backfill', {telCfg: allEnabled}).statusKind, 'backfill');
      assert.deepEqual(evaluateTelemetryState('Asleep', {telCfg: allEnabled}).statusRgb, COLOR_WHITE);
      assert.equal(evaluateTelemetryState('Asleep', {telCfg: allEnabled}).statusKind, 'asleep');
      assert.deepEqual(evaluateTelemetryState('Disconnected', {telCfg: allEnabled}).statusRgb, COLOR_GREY);
      assert.equal(evaluateTelemetryState('Disconnected', {telCfg: allEnabled}).statusKind, 'disconnected');
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, serviceDisrupted: true}).statusRgb,
        COLOR_GREY
      );
      assert.equal(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, serviceDisrupted: true}).statusKind,
        'disconnected'
      );
      assert.deepEqual(evaluateTelemetryState('Waking Up...', {telCfg: allEnabled}).statusRgb, COLOR_BLUE);
      assert.equal(evaluateTelemetryState('Waking Up...', {telCfg: allEnabled}).statusKind, 'waking');
      assert.deepEqual(evaluateTelemetryState('Waiting', {telCfg: allEnabled}).statusRgb, COLOR_YELLOW);
      assert.equal(evaluateTelemetryState('Waiting', {telCfg: allEnabled}).statusKind, 'waiting');
      assert.deepEqual(
        evaluateTelemetryState('Asleep (Low Battery)', {telCfg: allEnabled, economyMode: true}).statusRgb,
        COLOR_WHITE
      );
      assert.equal(
        evaluateTelemetryState('Asleep (Low Battery)', {telCfg: allEnabled, economyMode: true}).statusKind,
        'low'
      );

      // 2. Battery colors: Calm White (> lowBatThreshold unplugged, default 30%), Sky-Blue
      // (Charging / Solar / Plugged), Yellow (criticalBatThreshold < bat <= lowBatThreshold unplugged),
      // Purple (<= criticalBatThreshold unplugged, default 5%), Grey (N/A)
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 50, charging: false}).batRgb,
        COLOR_WHITE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 100, charging: false}).batRgb,
        COLOR_WHITE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {
          telCfg: allEnabled,
          battery: 40,
          charging: true,
          powerLabel: 'Solar',
        }).batRgb,
        COLOR_BLUE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 31, charging: false}).batRgb,
        COLOR_WHITE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 30, charging: false}).batRgb,
        COLOR_YELLOW
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 6, charging: false}).batRgb,
        COLOR_YELLOW
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 5, charging: false}).batRgb,
        COLOR_PURPLE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 21, charging: false, lowBatThreshold: 20})
          .batRgb,
        COLOR_WHITE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: 20, charging: false, lowBatThreshold: 20})
          .batRgb,
        COLOR_YELLOW
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {
          telCfg: allEnabled,
          battery: 8,
          charging: false,
          lowBatThreshold: 20,
          criticalBatThreshold: 8,
        }).batRgb,
        COLOR_PURPLE
      );
      assert.deepEqual(
        evaluateTelemetryState('Asleep', {telCfg: allEnabled, battery: null, charging: false}).batRgb,
        COLOR_GREY
      );

      // Verify critical battery (<= 5%) renders Purple in minimal, glance, and pebbles themes (differing from
      // Yellow low battery), while hud theme keeps its non-purple stage/text rendering
      const critTestSnap = Buffer.alloc(FRAME, 0x30);
      critTestSnap.fill(0x80, 1280 * 720);
      for (const theme of ['minimal', 'glance', 'pebbles']) {
        const lowThemeCam = new Camera(
          {serial: 'T8161T0000000080', card_theme: theme, card_position: 'top-left'},
          {frame: critTestSnap, lastSeen: '12:00'}
        );
        lowThemeCam.applyTelemetryProperties({battery: 20, chargingStatus: 2, wifiRssi: -60});
        renderCameraCards(lowThemeCam);

        const critThemeCam = new Camera(
          {serial: 'T8161T0000000081', card_theme: theme, card_position: 'top-left'},
          {frame: critTestSnap, lastSeen: '12:00'}
        );
        critThemeCam.applyTelemetryProperties({battery: 5, chargingStatus: 2, wifiRssi: -60});
        renderCameraCards(critThemeCam);

        assert.equal(
          Buffer.from(lowThemeCam.getAsleepCardBuffer()).equals(Buffer.from(critThemeCam.getAsleepCardBuffer())),
          false,
          theme + ' theme must render critical battery (5% purple) differently from low battery (20% yellow)'
        );
      }

      // 3. Wi-Fi colors & bars: Calm White (2-4 bars >= -80 dBm), Yellow (Weak 1 bar <= -81 dBm), Grey (Not available)
      const wifiStrong = evaluateTelemetryState('Asleep', {telCfg: allEnabled, rssi: -65});
      assert.equal(wifiStrong.wifiBars, 4);
      assert.deepEqual(wifiStrong.wifiRgb, COLOR_WHITE);

      const wifiGood = evaluateTelemetryState('Asleep', {telCfg: allEnabled, rssi: -70});
      assert.equal(wifiGood.wifiBars, 3);
      assert.deepEqual(wifiGood.wifiRgb, COLOR_WHITE);

      const wifiFair = evaluateTelemetryState('Asleep', {telCfg: allEnabled, rssi: -78});
      assert.equal(wifiFair.wifiBars, 2);
      assert.deepEqual(wifiFair.wifiRgb, COLOR_WHITE);

      const wifiWeak = evaluateTelemetryState('Asleep', {telCfg: allEnabled, rssi: -81});
      assert.equal(wifiWeak.wifiBars, 1);
      assert.deepEqual(wifiWeak.wifiRgb, COLOR_YELLOW);

      const wifiMissing = evaluateTelemetryState('Asleep', {telCfg: allEnabled, wifi: null, rssi: null});
      assert.equal(wifiMissing.wifiBars, 0);
      assert.deepEqual(wifiMissing.wifiRgb, COLOR_GREY);

      // 4. Temperature colors: Calm White (Normal 6-35°C), Blue (Cold <=5°C), Yellow (Warm 36-44°C),
      // Purple (Hot >=45°C), Grey (Not available)
      const tempNormal = evaluateTelemetryState('Asleep', {telCfg: allEnabled, temp: 22});
      assert.deepEqual(tempNormal.tempRgb, COLOR_WHITE);

      const tempCold = evaluateTelemetryState('Asleep', {telCfg: allEnabled, temp: 5});
      assert.deepEqual(tempCold.tempRgb, COLOR_BLUE);

      const tempWarm = evaluateTelemetryState('Asleep', {telCfg: allEnabled, temp: 36});
      assert.deepEqual(tempWarm.tempRgb, COLOR_YELLOW);

      const tempHot = evaluateTelemetryState('Asleep', {telCfg: allEnabled, temp: 45});
      assert.deepEqual(tempHot.tempRgb, COLOR_PURPLE);

      const tempMissing = evaluateTelemetryState('Asleep', {telCfg: allEnabled, temp: null});
      assert.deepEqual(tempMissing.tempRgb, COLOR_GREY);
    }
  );

  it(
    'distinguishes major battery/charging state changes from minor telemetry updates and ' +
      'evaluates quality/refresh rules',
    () => {
      // Verify: distinguishes major battery/charging state changes from minor telemetry updates and evaluates
      // quality/refresh rules.
      const tel = new Telemetry({
        mode: 'custom',
        low_battery_threshold: 20,
        streaming_quality: 3,
        power_mode: 'custom',
        recording_clip_length: 60,
        recording_end_early: false,
        recording_retrigger_interval: 5,
      });

      const initial = tel.applyProperties({
        name: {value: 'FrontCam'},
        model: {value: 'T8161'},
        softwareVersion: {value: '3.1.4'},
        battery: {value: 50},
        chargingStatus: {value: 2},
        wifiSignalLevel: {value: 3},
        wifiRssi: {value: -68},
        batteryTemperature: {value: 25},
      });
      assert.equal(initial.hadInitialTelemetry, false);
      assert.equal(initial.nowLowBat, false);
      assert.ok(tel.formatLoadedLog(initial.model, initial.swVer, initial.nowLowBat).includes('T8161'));

      // Minor 2% drop does not trigger stateChanged (card rebuild), only minorTelemetryChanged
      const minor = tel.applyProperties({battery: 48, wifiRssi: -69});
      assert.equal(minor.hadInitialTelemetry, true);
      assert.equal(minor.stateChanged, false);
      assert.equal(minor.minorTelemetryChanged, true);
      assert.ok(tel.formatUpdateLog().includes('battery=48%'));

      // >= 10% jump (e.g. battery swap from 48% to 95%) triggers stateChanged
      const swapped = tel.applyProperties({battery: 95});
      assert.equal(swapped.stateChanged, true);
      assert.ok(tel.formatStateChangeLog(swapped.prevBattery, swapped.nowLowBat).includes('48% -> 95%'));

      assert.deepEqual(tel.evaluateQualityChange({videoStreamingQuality: {value: 1}}), {
        shouldUpdate: true,
        currentQuality: 1,
        targetQuality: 3,
      });
      tel.markQualityChecked();
      assert.deepEqual(
        tel.evaluateQualityChange({videoStreamingQuality: {value: 3}}),
        {shouldUpdate: false, currentQuality: 0, targetQuality: 3},
        'Only checks streaming quality once per session'
      );

      // Offline viewer refresh cooldown (300s / 5m)
      tel.applyProperties({battery: 15, chargingStatus: 2});
      assert.equal(tel.isLowBattery(), true);
      assert.equal(tel.shouldRefreshLowBatteryOnView(400000), true);
      tel.markLowBatteryRefreshedOnView(400000);
      assert.equal(tel.shouldRefreshLowBatteryOnView(500000), false, 'Respects 300s poll cooldown');
      assert.equal(tel.shouldRefreshLowBatteryOnView(705000), true);
    }
  );

  it(
    'uses semantically distinct domain constants for telemetry visual status kinds, segment ' +
      'types, power labels, wake kinds, and process signals',
    () => {
      // Verify: uses semantically distinct domain constants for telemetry visual status kinds, segment types, power
      // labels, wake kinds, and process signals.
      assert.equal(Object.isFrozen(STATUS_KINDS), true);
      assert.deepEqual(STATUS_KINDS, {
        LIVE: 'live',
        BACKFILL: 'backfill',
        WAKING: 'waking',
        WAITING: 'waiting',
        LOW_BATTERY: 'low',
        DISCONNECTED: 'disconnected',
        ASLEEP: 'asleep',
      });

      assert.equal(Object.isFrozen(POWER_LABELS), true);
      assert.deepEqual(POWER_LABELS, {
        CHARGING: 'Charging',
        PLUGGED: 'Plugged',
        SOLAR: 'Solar',
      });

      assert.equal(Object.isFrozen(WAKE_KINDS), true);
      assert.deepEqual(WAKE_KINDS, {
        MOTION: 'motion',
        VIEW: 'view',
      });

      assert.equal(Object.isFrozen(EUFY_CHARGING_STATUS), true);
      assert.deepEqual(EUFY_CHARGING_STATUS, {
        CHARGING: 1,
        UNPLUGGED: 2,
        PLUGGED: 3,
        SOLAR: 4,
      });

      assert.equal(Object.isFrozen(EUFY_POWER_SOURCES), true);
      assert.deepEqual(EUFY_POWER_SOURCES, {
        BATTERY: 0,
        SOLAR: 1,
      });

      assert.equal(Object.isFrozen(WIFI_SIGNAL_LEVELS), true);
      assert.deepEqual(WIFI_SIGNAL_LEVELS, {
        NONE: 0,
        WEAK: 1,
        FAIR: 2,
        GOOD: 3,
        FULL: 4,
      });

      // Verify Telemetry visual states use CARD_STATUS_TITLES input and produce STATUS_KINDS
      // output without mixing meanings
      const camCfg = {
        serial: 'T8161T0000000000',
        name: 'driveway',
        card_theme: CARD_THEMES.GLANCE,
        card_position: CARD_POSITIONS.BOTTOM_LEFT,
        telemetry: {temperature: true, last_seen: true},
      };
      const cam = new Camera(camCfg);
      const resolvedCfg = resolveCameraConfig(camCfg);
      const telemetry = new Telemetry(resolvedCfg, '', resolvedCfg.timers);
      telemetry.applyProperties({battery: 90, chargingStatus: 1, wifiRssi: -58, batteryTemperature: 22});
      const liveVisual = telemetry.evaluateVisualState(CARD_STATUS_TITLES.LIVE);
      const backfillVisual = telemetry.evaluateVisualState(CARD_STATUS_TITLES.BACKFILL);
      const asleepVisual = telemetry.evaluateVisualState(CARD_STATUS_TITLES.ASLEEP);
      assert.equal(liveVisual.statusKind, STATUS_KINDS.LIVE);
      assert.equal(backfillVisual.statusKind, STATUS_KINDS.BACKFILL);
      assert.equal(asleepVisual.statusKind, STATUS_KINDS.ASLEEP);
      assert.equal(asleepVisual.powerLabel, POWER_LABELS.CHARGING);
      const snapshot = telemetry.toStatusSnapshot();
      assert.equal(snapshot.powerLabel, POWER_LABELS.CHARGING);
      assert.equal(snapshot.battery, 90);

      // Verify WakeRequest uses WAKE_KINDS and Camera encoder process control uses PROCESS_SIGNALS
      const motionReq = WakeRequest.motion('person detected', 60000).build();
      const viewReq = WakeRequest.view('live view', 20000).build();
      assert.equal(motionReq.kind, WAKE_KINDS.MOTION);
      assert.equal(viewReq.kind, WAKE_KINDS.VIEW);

      /** @type {Array<NodeJS.Signals|number|undefined>} */
      const signalsSent = [];
      cam.attachEncoder({
        kill(sig) {
          signalsSent.push(sig);
        },
      });
      cam.stopEncoderProcess();
      cam.getFrames().killWedgedEncoder();
      assert.deepEqual(signalsSent, [PROCESS_SIGNALS.SIGTERM, PROCESS_SIGNALS.SIGKILL]);

      // Verify STREAM_MODES vs CARD_STATUS_TITLES vs STATUS_KINDS are never conflated
      assert.notEqual(STREAM_MODES.DOWNLOAD, CARD_STATUS_TITLES.BACKFILL);
      assert.notEqual(STREAM_MODES.DOWNLOAD, STATUS_KINDS.BACKFILL);
      assert.notEqual(CARD_STATUS_TITLES.BACKFILL, STATUS_KINDS.BACKFILL);
    }
  );

  it(
    'rebuilds the status card when Wi-Fi signal bar tier changes after initial battery load, ' +
      'while ignoring minor RSSI jitter within the same bar tier',
    () => {
      // Verify: rebuilds the status card when Wi-Fi signal bar tier changes after initial battery load, while
      // ignoring minor RSSI jitter within the same bar tier.
      const doorbell = new Camera({
        serial: 'T8214T2222222222',
        title: 'Front Doorbell',
        mode: 'backfill',
        card_theme: CARD_THEMES.MINIMAL,
      });

      // 1. Initial battery property arrives before wifiRssi
      const firstOutcome = doorbell.applyTelemetryProperties({battery: 9}, false);
      assert.equal(firstOutcome.shouldRebuildCard, true);
      assert.equal(doorbell.toStatusSummary().telemetry?.wifi_signal, null);

      // 2. Subsequent wifiRssi property arrives (-26 dBm -> wifi=4 bars): must rebuild card so 3rd dot turns Green
      const wifiLoadedOutcome = doorbell.applyTelemetryProperties({wifiRssi: -26}, false);
      assert.equal(doorbell.toStatusSummary().telemetry?.wifi_signal, 4);
      assert.equal(
        wifiLoadedOutcome.shouldRebuildCard,
        true,
        'Must rebuild card when Wi-Fi bars transition from null to 4'
      );

      // 3. Minor 1 dBm RSSI fluctuation within the same 4-bar tier (-26 -> -27 dBm) must not rebuild card
      const jitterOutcome = doorbell.applyTelemetryProperties({wifiRssi: -27}, false);
      assert.equal(doorbell.toStatusSummary().telemetry?.wifi_signal, 4);
      assert.equal(jitterOutcome.shouldRebuildCard, false);

      // 4. Signal drop across bar tiers (-27 -> -76 dBm, 4 -> 2 bars) must rebuild card
      const tierChangeOutcome = doorbell.applyTelemetryProperties({wifiRssi: -76}, false);
      assert.equal(doorbell.toStatusSummary().telemetry?.wifi_signal, 2);
      assert.equal(tierChangeOutcome.shouldRebuildCard, true);

      // 5. Subsequent batteryTemperature property arriving (null -> 21°C) must rebuild card so
      // Grey thermometer turns Green
      const tempLoadedOutcome = doorbell.applyTelemetryProperties({batteryTemperature: 21}, false);
      assert.equal(doorbell.toStatusSummary().telemetry?.temperature_c, 21);
      assert.equal(tempLoadedOutcome.shouldRebuildCard, true);
    }
  );

  it('requires all 4 Power Manager recording keys before evaluating or latching recordingModeChecked', () => {
    // Verify partial 1..3-key recording bags do not latch recordingModeChecked or emit n/a writes.
    const resolved = resolveCameraConfig({
      serial: 'T8161T0000000054',
      name: 'yard',
      mode: 'custom',
      power_mode: 'custom',
    });
    const tel = new Telemetry(resolved, '', resolved.timers);

    assert.deepEqual(tel.evaluateRecordingModeChanges({powerWorkingMode: {value: 2}}), []);
    assert.equal(tel.hasRecordingModeChecked(), false);

    assert.deepEqual(
      tel.evaluateRecordingModeChanges({
        powerWorkingMode: {value: 2},
        recordingClipLength: {value: 60},
        recordingEndClipMotionStops: {value: false},
      }),
      []
    );
    assert.equal(tel.hasRecordingModeChecked(), false);

    const fullUpdates = tel.evaluateRecordingModeChanges({
      powerWorkingMode: {value: 2},
      recordingClipLength: {value: 60},
      recordingEndClipMotionStops: {value: false},
      recordingRetriggerInterval: {value: 5},
    });
    assert.deepEqual(fullUpdates, [
      {name: 'recordingClipLength', currentValue: 60, targetValue: 30},
      {name: 'recordingEndClipMotionStops', currentValue: false, targetValue: true},
    ]);
    assert.equal(tel.hasRecordingModeChecked(), false);
    tel.markRecordingModeChecked();
    assert.equal(tel.hasRecordingModeChecked(), true);

    const cam = new Camera({serial: 'T8161T0000000054', name: 'yard', mode: 'custom', power_mode: 'custom'});

    const recOverride = cam.getTelemetry().describeRecordingOverride(
      {
        powerWorkingMode: {value: 2},
        recordingClipLength: {value: 60},
        recordingEndClipMotionStops: {value: false},
        recordingRetriggerInterval: {value: 5},
      },
      fullUpdates
    );
    assert.deepEqual(recOverride, {
      powerMode: 'custom',
      existingSummary:
        'powerWorkingMode=2 ("Customize Recording"), recordingClipLength=60, ' +
        'recordingEndClipMotionStops=false, recordingRetriggerInterval=5',
      targetSummary: 'recordingClipLength=30, recordingEndClipMotionStops=true',
    });

    const qualCam = new Camera({
      serial: 'T8161T0000000055',
      name: 'porch',
      mode: 'rtsp',
      streaming_quality: 'high',
    });
    qualCam.getTelemetry().setQualityMetadataStates({0: 'Auto', 5: 'Low', 7: 'Medium', 10: 'Ultra'});
    assert.deepEqual(qualCam.getTelemetry().describeQualityOverride(0, 10), {
      configuredQuality: '"high"',
      existingSummary: 'videoStreamingQuality=0 ("Auto")',
      targetSummary: 'videoStreamingQuality=10 ("Ultra")',
    });
  });

  it(
    'evaluates read-only Eufy Motion Detection mismatches across default triggers, explicit aliases, ' +
      'and master motionDetection=false without false positives',
    () => {
      // Verify default trigger_events warns once when camera has non-human types disabled, explicit [person] does not
      // false-warn on face/loitering aliases, explicit [identity person, loitering] warns, and motionDetection=false
      // warns.
      const defaultTriggerCam = new Camera({serial: 'T8161T0000000056', name: 'storage'});
      defaultTriggerCam.applyTelemetryProperties(
        {
          battery: 88,
          motionDetection: true,
          motionDetectionTypeHuman: true,
          motionDetectionTypeHumanRecognition: true,
          motionDetectionTypeVehicle: false,
          motionDetectionTypePet: false,
          motionDetectionTypeAllOtherMotions: false,
        },
        false
      );
      const defaultWarn = defaultTriggerCam.getTelemetry().consumeTriggerDetectionWarning();
      assert.deepEqual(defaultWarn, {
        kind: 'disabled_types',
        explicitTriggers: false,
        disabledSummary:
          'motion (motionDetectionTypeAllOtherMotions=false), vehicle (motionDetectionTypeVehicle=false), ' +
          'pet (motionDetectionTypePet=false)',
        enabledSummary: 'human, face',
      });
      assert.equal(
        defaultTriggerCam.getTelemetry().consumeTriggerDetectionWarning(),
        null,
        'Deduplicates unchanged mismatch'
      );
      assert.deepEqual(defaultTriggerCam.toStatusSummary(1000).telemetry?.motion_detection, {
        enabled: true,
        human: true,
        face: true,
        vehicle: false,
        pet: false,
        all_other_motions: false,
        loitering: null,
        sound: null,
      });

      const personOnlyCam = new Camera({
        serial: 'T8214T0000000057',
        name: 'front_door',
        trigger_events: ['person', 'ring'],
      });
      personOnlyCam.applyTelemetryProperties(
        {
          battery: 90,
          motionDetection: true,
          motionDetectionTypeHuman: true,
          motionDetectionTypeHumanRecognition: false,
          motionDetectionTypeVehicle: false,
          motionDetectionTypePet: false,
          motionDetectionTypeAllOtherMotions: false,
          loiteringDetection: false,
        },
        false
      );
      assert.equal(personOnlyCam.getTelemetry().consumeTriggerDetectionWarning(), null);

      const faceLoiterCam = new Camera({
        serial: 'T8161T0000000058',
        name: 'gate',
        trigger_events: ['identity person', 'loitering', 'sound'],
      });
      faceLoiterCam.applyTelemetryProperties(
        {
          battery: 80,
          motionDetection: true,
          motionDetectionTypeHuman: true,
          motionDetectionTypeHumanRecognition: false,
          loiteringDetection: false,
          soundDetection: false,
        },
        false
      );
      assert.deepEqual(faceLoiterCam.getTelemetry().consumeTriggerDetectionWarning(), {
        kind: 'disabled_types',
        explicitTriggers: true,
        disabledSummary:
          'identity person (motionDetectionTypeHumanRecognition=false), loitering (loiteringDetection=false), ' +
          'sound (soundDetection=false)',
        enabledSummary: 'human',
      });

      const masterOffCam = new Camera({serial: 'T8161T0000000059', name: 'shed', trigger_events: ['person']});
      masterOffCam.applyTelemetryProperties(
        {battery: 75, motionDetection: false, motionDetectionTypeHuman: true},
        false
      );
      assert.deepEqual(masterOffCam.getTelemetry().consumeTriggerDetectionWarning(), {
        kind: 'master_off',
        explicitTriggers: true,
        disabledSummary: 'motionDetection=false',
        enabledSummary: 'none',
      });

      const ringOnlyCam = new Camera({serial: 'T8214T0000000060', name: 'bell_only', trigger_events: ['ring']});
      ringOnlyCam.applyTelemetryProperties({battery: 75, motionDetection: false}, false);
      assert.equal(ringOnlyCam.getTelemetry().consumeTriggerDetectionWarning(), null);
    }
  );

  it('separates pure CQS queries from explicit state-commit commands', () => {
    // Verify: evaluateQualityChange, evaluateRecordingModeChanges, and shouldRefreshLowBatteryOnView are pure queries
    // that only latch state on explicit mark* commands.
    const resolved = resolveCameraConfig({
      serial: 'T8161T0000000061',
      name: 'cqs_tel',
      mode: 'custom',
      power_mode: 'custom',
      streaming_quality: 7,
    });
    const tel = new Telemetry(resolved, '', resolved.timers);

    // 1. evaluateQualityChange is pure (1-arg, repeatable without latching qualityChecked)
    assert.equal(tel.evaluateQualityChange.length, 1);
    assert.deepEqual(tel.evaluateQualityChange({videoStreamingQuality: {value: 3}}), {
      shouldUpdate: true,
      currentQuality: 3,
      targetQuality: 7,
    });
    assert.equal(tel.hasQualityChecked(), false);
    assert.deepEqual(tel.evaluateQualityChange({videoStreamingQuality: {value: 7}}), {
      shouldUpdate: false,
      currentQuality: 7,
      targetQuality: 7,
    });
    assert.equal(tel.hasQualityChecked(), false, 'Pure evaluateQualityChange must not latch qualityChecked on read');
    tel.markQualityChecked();
    assert.equal(tel.hasQualityChecked(), true);

    // 2. evaluateRecordingModeChanges is pure (1-arg, repeatable without latching recordingModeChecked)
    const alignedProps = {
      powerWorkingMode: {value: 2},
      recordingClipLength: {value: 30},
      recordingEndClipMotionStops: {value: true},
      recordingRetriggerInterval: {value: 5},
    };
    const driftProps = {...alignedProps, recordingClipLength: {value: 60}};
    assert.equal(tel.evaluateRecordingModeChanges.length, 1);
    assert.equal(tel.evaluateRecordingModeChanges(driftProps).length, 1);
    assert.equal(tel.hasRecordingModeChecked(), false);
    assert.deepEqual(tel.evaluateRecordingModeChanges(alignedProps), []);
    assert.equal(tel.isRecordingModeAligned(alignedProps), true);
    assert.equal(
      tel.hasRecordingModeChecked(),
      false,
      'Pure evaluateRecordingModeChanges must not latch recordingModeChecked on read'
    );
    tel.markRecordingModeChecked();
    assert.equal(tel.hasRecordingModeChecked(), true);

    // 3. shouldRefreshLowBatteryOnView is pure until markLowBatteryRefreshedOnView commits
    assert.equal(tel.shouldRefreshLowBatteryOnView(400000), true);
    assert.equal(tel.shouldRefreshLowBatteryOnView(400100), true, 'Pure query must not stamp cooldown timestamp');
    tel.markLowBatteryRefreshedOnView(400100);
    assert.equal(tel.shouldRefreshLowBatteryOnView(500000), false);
    assert.equal(tel.shouldRefreshLowBatteryOnView(705000), true);
  });

  it(
    'drives all 11 Eufy motion detection channels from frozen DETECTION_CHANNEL_SPECS ' + 'and EufyPropertyBagBuilder',
    () => {
      // Verify: DETECTION_CHANNEL_SPECS drives parsing, application, presence, status summaries, enabled categories,
      // and disabled trigger warnings across raw scalar and schema-wrapped {value} property bags.
      const {DETECTION_CHANNEL_SPECS} = require('../../../src/domain/telemetry');
      const {CameraRawConfigBuilder, EufyPropertyBagBuilder} = require('../helpers/fixtures');

      assert.equal(Array.isArray(DETECTION_CHANNEL_SPECS), true);
      assert.equal(Object.isFrozen(DETECTION_CHANNEL_SPECS), true);
      assert.equal(DETECTION_CHANNEL_SPECS.length, 11);
      const specIds = DETECTION_CHANNEL_SPECS.map((s) => s.id);
      assert.deepEqual([...specIds].sort(), [
        'allOther',
        'crying',
        'dog',
        'enabled',
        'face',
        'human',
        'loitering',
        'pet',
        'petStandalone',
        'sound',
        'vehicle',
      ]);
      for (const spec of DETECTION_CHANNEL_SPECS) {
        assert.equal(Object.isFrozen(spec), true);
        assert.equal(Object.isFrozen(spec.props), true);
        assert.equal(Object.isFrozen(spec.triggers), true);
      }

      const rawCam = CameraRawConfigBuilder.eufy('SN0000000510', 'spec_cam')
        .withTriggers(['motion', 'pet', 'crying'])
        .build();
      const resolved = resolveCameraConfig(rawCam);
      const tel = new Telemetry(resolved, '', resolved.timers);
      assert.equal(tel.toStatusSummary()?.motion_detection, null, 'Unreported detection channels return null summary');

      // 1. Legacy otherMotions + standalone petDetection=false + soundDetection=false fallback for crying
      const wrappedBag = EufyPropertyBagBuilder.schemaWrapped()
        .withIdentity({name: 'Spec Cam', model: 'T8161', softwareVersion: '3.4.3.0'})
        .withOnlineState(1)
        .withBattery(82, {chargingStatus: 2, temperature: 21})
        .withWifi(-64, 4)
        .withSpotlight(false)
        .withPowerManager({powerWorkingMode: 0, videoStreamingQuality: 2})
        .withMotionDetection({
          enabled: true,
          human: true,
          otherLegacy: false,
          petStandalone: false,
          sound: false,
        })
        .build();
      assert.equal(Object.isFrozen(wrappedBag), true);
      assert.deepEqual(wrappedBag.battery, {value: 82});

      tel.applyProperties(wrappedBag, 1000);
      assert.deepEqual(tel.toStatusSummary()?.motion_detection, {
        enabled: true,
        human: true,
        face: null,
        vehicle: null,
        pet: false,
        all_other_motions: false,
        loitering: null,
        sound: false,
      });
      assert.deepEqual(tel.consumeTriggerDetectionWarning(), {
        kind: 'disabled_types',
        explicitTriggers: true,
        disabledSummary:
          'motion (motionDetectionTypeAllOtherMotions=false), pet (petDetection=false), crying (soundDetection=false)',
        enabledSummary: 'human',
      });

      // 2. Enabling dog=true satisfies pet group; crying=true with sound=null reports crying enabled
      const cryingDogCam = new Camera(
        CameraRawConfigBuilder.eufy('SN0000000511', 'nursery_eufy').withTriggers(['dog', 'crying']).build()
      );
      cryingDogCam.applyTelemetryProperties(
        EufyPropertyBagBuilder.create()
          .withBattery(91)
          .withMotionDetection({enabled: true, pet: false, dog: true, crying: true})
          .withProperty('customVendorProp', 1)
          .build(),
        false
      );
      assert.equal(cryingDogCam.getTelemetry().consumeTriggerDetectionWarning(), null);
      assert.equal(cryingDogCam.toStatusSummary(1000).telemetry?.motion_detection?.pet, true);
      assert.equal(cryingDogCam.toStatusSummary(1000).telemetry?.motion_detection?.sound, true);

      // 3. Dog-only false reports dog (motionDetectionTypeDog=false) while sound+crying both true reports 'sound' once
      const dogFalseCam = new Camera(
        CameraRawConfigBuilder.eufy('SN0000000512', 'kennel_cam').withTriggers(['dog']).build()
      );
      dogFalseCam.applyTelemetryProperties(
        EufyPropertyBagBuilder.create()
          .withBattery(77)
          .withMotionDetection({enabled: true, dog: false, allOther: true, sound: true, crying: true})
          .build(),
        false
      );
      assert.deepEqual(dogFalseCam.getTelemetry().consumeTriggerDetectionWarning(), {
        kind: 'disabled_types',
        explicitTriggers: true,
        disabledSummary: 'dog (motionDetectionTypeDog=false)',
        enabledSummary: 'motion, sound',
      });
    }
  );

  it('caches frozen motion_detection status summaries and invalidates only on detection changes or reset', () => {
    // Verify: Telemetry.toStatusSummary() reuses the cached frozen motion_detection summary across
    // repeated polls and non-detection updates, invalidating only when motion-detection state changes or resets.
    const tel = new Telemetry({serial: SERIAL});
    tel.applyProperties({
      battery: 85,
      wifiRssi: -60,
      motionDetection: true,
      motionDetectionTypeHuman: true,
      motionDetectionTypeVehicle: false,
    });

    const first = tel.toStatusSummary()?.motion_detection;
    const second = tel.toStatusSummary()?.motion_detection;
    assert.ok(first && Object.isFrozen(first));
    assert.equal(first, second, 'Repeated toStatusSummary() calls must reuse cached motion_detection object');

    tel.applyProperties({battery: 84, wifiRssi: -64, batteryTemperature: 23, light: true});
    assert.equal(
      tel.toStatusSummary()?.motion_detection,
      first,
      'Unrelated sensor updates must not invalidate cached motion_detection summary'
    );

    tel.applyProperties({motionDetectionTypeHuman: true});
    assert.equal(
      tel.toStatusSummary()?.motion_detection,
      first,
      'Unchanged motion-detection readings must keep cached motion_detection summary'
    );

    tel.applyProperties({motionDetectionTypeVehicle: true});
    const updated = tel.toStatusSummary()?.motion_detection;
    assert.notEqual(updated, first, 'Changed motion-detection property must invalidate cached summary');
    assert.equal(updated?.vehicle, true);
    assert.equal(tel.toStatusSummary()?.motion_detection, updated);

    tel.resetSyncChecks();
    const afterReset = tel.toStatusSummary()?.motion_detection;
    assert.notEqual(afterReset, updated, 'resetSyncChecks() must invalidate cached motion_detection summary');
    assert.deepEqual(afterReset, updated);
    assert.equal(tel.toStatusSummary()?.motion_detection, afterReset);
  });

  it('short-circuits non-detection property parsing via MOTION_DETECTION_PROP_SET and skips Array.from', (t) => {
    // Verify: parseTelemetryProperties reuses a shared frozen empty hwDetection sentinel when no key
    // in MOTION_DETECTION_PROP_SET is present, and consumeTriggerDetectionWarning iterates Set without Array.from.
    assert.equal(MOTION_DETECTION_PROP_SET instanceof Set, true);
    for (const spec of DETECTION_CHANNEL_SPECS) {
      for (const propName of spec.props) {
        assert.equal(
          MOTION_DETECTION_PROP_SET.has(propName),
          true,
          'MOTION_DETECTION_PROP_SET must include ' + propName
        );
      }
    }
    assert.equal(hasMotionDetectionProperty({wifiRssi: -63, battery: 82, light: false}), false);
    assert.equal(hasMotionDetectionProperty({motionDetectionTypeVehicle: false}), true);

    const parsedRssi = parseTelemetryProperties({wifiRssi: -63});
    const parsedBat = parseTelemetryProperties({battery: 82, batteryTemperature: 21, light: false});
    assert.equal(Object.isFrozen(parsedRssi.hwDetection), true);
    assert.equal(
      parsedRssi.hwDetection,
      parsedBat.hwDetection,
      'Partial sensor updates without motion-detection keys must reuse the shared frozen hwDetection sentinel'
    );

    const parsedDet = parseTelemetryProperties({motionDetection: false});
    assert.notEqual(parsedDet.hwDetection, parsedRssi.hwDetection);
    assert.equal(parsedDet.hwDetection.enabled, false);

    const tel = new Telemetry({serial: SERIAL, trigger_events: ['person']});
    tel.applyProperties({battery: 80, motionDetection: false});
    const arrayFromSpy = t.mock.method(Array, 'from');
    const warn = tel.consumeTriggerDetectionWarning();
    assert.equal(warn?.kind, 'master_off');
    assert.equal(
      arrayFromSpy.mock.callCount(),
      0,
      'consumeTriggerDetectionWarning must iterate Set without Array.from'
    );
  });

  it('tracks sustained direct RTSP and HomeBase disconnects over offline_grace_secs while ignoring WS outages', () => {
    // Verify: sustained unreachable direct RTSP or HomeBase station links latch isDeviceOffline() after
    // offline_grace_secs, ignore eufy-security-ws disconnects, respect offline_grace_secs=0, and clear on recovery
    // without disturbing unrelated battery/state offline flags.
    const t0 = 1_000_000;

    // 1. Direct rtsp_url: stays online during grace window, trips offline at 300s, ignores bare stationConnected=true
    //    until markLinkStable() confirms sustained video or 404 standby.
    const directTel = new Telemetry({name: 'baby_cam', rtsp_url: 'rtsp://127.0.0.1:8554/baby_cam'});
    directTel.updateServiceHealth({stationConnected: false}, t0);
    directTel.markLinkUnstable(t0);
    assert.equal(directTel.evaluateSustainedLinkOffline(t0 + 299_000), false);
    assert.equal(directTel.isDeviceOffline(), false);

    // A brief flapping frame flips stationConnected=true but must NOT clear the outage timer before stability.
    directTel.updateServiceHealth({stationConnected: true}, t0 + 120_000);
    assert.equal(directTel.evaluateSustainedLinkOffline(t0 + 300_000), true);
    assert.equal(directTel.isDeviceOffline(), true);
    assert.match(directTel.getOfflineReason(), /direct RTSP/i);

    directTel.markLinkStable();
    assert.equal(directTel.isDeviceOffline(), false);
    assert.equal(directTel.getOfflineReason(), '');

    // 2. Direct rtsp_url with offline_grace_secs=0 never latches offline.
    const disabledTel = new Telemetry({
      name: 'baby_cam_no_grace',
      rtsp_url: 'rtsp://127.0.0.1:8554/baby_cam',
      offline_grace_secs: 0,
    });
    disabledTel.updateServiceHealth({stationConnected: false}, t0);
    disabledTel.markLinkUnstable(t0);
    assert.equal(disabledTel.evaluateSustainedLinkOffline(t0 + 3_600_000), false);
    assert.equal(disabledTel.isDeviceOffline(), false);

    // 3. HomeBase station disconnect on Eufy WS camera: trips offline at 300s while WS is up, skips background
    //    driver.poll_refresh, and clears when station reconnects while preserving depleted-battery offline.
    const eufyTel = new Telemetry({serial: SERIAL, offline_grace_secs: 300});
    eufyTel.updateServiceHealth({stationConnected: false}, t0);
    assert.equal(eufyTel.evaluateSustainedLinkOffline(t0 + 299_000), false);
    assert.equal(eufyTel.isDeviceOffline(), false);
    assert.equal(eufyTel.evaluateSustainedLinkOffline(t0 + 300_000), true);
    assert.equal(eufyTel.isDeviceOffline(), true);
    assert.match(eufyTel.getOfflineReason(), /HomeBase/i);
    assert.equal(eufyTel.shouldPollRefreshWhileOffline(), false);

    eufyTel.updateServiceHealth({stationConnected: true}, t0 + 305_000);
    assert.equal(eufyTel.isDeviceOffline(), false);

    // 4. eufy-security-ws disconnect alone (or mid-grace) never trips sustained offline.
    const wsOutageTel = new Telemetry({serial: SERIAL, offline_grace_secs: 300});
    wsOutageTel.updateServiceHealth({wsConnected: false}, t0);
    assert.equal(wsOutageTel.evaluateSustainedLinkOffline(t0 + 600_000), false);
    assert.equal(wsOutageTel.isDeviceOffline(), false);

    wsOutageTel.updateServiceHealth({wsConnected: true}, t0 + 601_000);
    wsOutageTel.updateServiceHealth({stationConnected: false}, t0 + 602_000);
    wsOutageTel.updateServiceHealth({wsConnected: false}, t0 + 610_000);
    assert.equal(wsOutageTel.evaluateSustainedLinkOffline(t0 + 1_200_000), false);
    assert.equal(wsOutageTel.isDeviceOffline(), false);
  });

  it('covers confirmed hardware updates, mirrored keep-mode resolvers, timeout/clear helpers, and log output', () => {
    // Verify: applyConfirmedStreamingQuality and applyConfirmedRecordingProperty update cached summaries,
    // resolveMirroredHoldSecs/EndEarly map keep-mode powerWorkingMode accurately, markWakeTimedOut/clearLinkQuality
    // invalidate cached visuals, and resolveLogOutput chooses warn/info/debug/empty levels cleanly.
    const keepTel = new Telemetry({serial: SERIAL, power_mode: 'keep'});
    assert.equal(keepTel.resolveMirroredHoldSecs(), null);
    assert.equal(keepTel.resolveMirroredEndEarly(), null);

    // powerWorkingMode=0 (battery saver)
    keepTel.applyConfirmedRecordingProperty('powerWorkingMode', 0);
    assert.equal(keepTel.resolveMirroredHoldSecs(), 20);
    assert.equal(keepTel.resolveMirroredEndEarly(), true);

    // powerWorkingMode=1 (surveillance)
    keepTel.applyConfirmedRecordingProperty('powerWorkingMode', 1);
    assert.equal(keepTel.resolveMirroredHoldSecs(), 60);
    assert.equal(keepTel.resolveMirroredEndEarly(), true);

    // powerWorkingMode=2 (customize recording) uses clip length clamped to 5..120s and boolean end-early
    keepTel.applyConfirmedRecordingProperty('powerWorkingMode', 2);
    assert.equal(keepTel.resolveMirroredHoldSecs(), null);
    assert.equal(keepTel.resolveMirroredEndEarly(), null);
    keepTel.applyConfirmedRecordingProperty('recordingClipLength', 200);
    keepTel.applyConfirmedRecordingProperty('recordingEndClipMotionStops', false);
    assert.equal(keepTel.resolveMirroredHoldSecs(), 120);
    assert.equal(keepTel.resolveMirroredEndEarly(), false);
    keepTel.applyConfirmedRecordingProperty('recordingClipLength', 2);
    assert.equal(keepTel.resolveMirroredHoldSecs(), 5);

    // powerWorkingMode=3 (schedule) returns null
    keepTel.applyConfirmedRecordingProperty('powerWorkingMode', 3);
    assert.equal(keepTel.resolveMirroredHoldSecs(), null);
    assert.equal(keepTel.resolveMirroredEndEarly(), null);

    // Unknown property name is ignored and streaming quality invalidates cached hardware summary
    const hwBefore = keepTel.toStatusSummary()?.hardware_settings;
    keepTel.applyConfirmedRecordingProperty('unknownProp', 99);
    assert.equal(keepTel.toStatusSummary()?.hardware_settings, hwBefore);
    keepTel.applyConfirmedStreamingQuality(9);
    const hwAfter = keepTel.toStatusSummary()?.hardware_settings;
    assert.notEqual(hwAfter, hwBefore);
    assert.equal(hwAfter?.streaming_quality, 9);
    keepTel.applyConfirmedStreamingQuality(9);
    assert.equal(keepTel.toStatusSummary()?.hardware_settings, hwAfter);

    const customTel = new Telemetry({serial: SERIAL, mode: 'custom', power_mode: 'custom'});
    customTel.applyConfirmedRecordingProperty('powerWorkingMode', 0);
    assert.equal(customTel.resolveMirroredHoldSecs(), null);
    assert.equal(customTel.resolveMirroredEndEarly(), null);

    // clearLinkQuality and markWakeTimedOut clear cached visual state
    const linkTel = createOnlineTelemetry();
    const initialVis = linkTel.evaluateVisualState('Asleep');
    assert.equal(initialVis.wifiBars, 4);
    linkTel.clearLinkQuality();
    assert.equal(linkTel.rssi, null);
    assert.equal(linkTel.wifi, null);
    assert.equal(linkTel.evaluateVisualState('Asleep').wifiBars, 0);

    linkTel.markWakeTimedOut();
    assert.equal(linkTel.isDeviceOffline(), true);
    assert.equal(linkTel.getOfflineReason(), 'unreachable (wake timed out)');
    assert.equal(linkTel.evaluateVisualState('Asleep').statusKind, 'disconnected');

    // resolveLogOutput levels across initial, offline, stateChanged, minor, and no-op updates
    const freshOnline = new Telemetry({serial: SERIAL});
    const initOnlineLog = freshOnline.resolveLogOutput(freshOnline.applyProperties({battery: 80, wifiRssi: -60}));
    assert.equal(initOnlineLog.logLevel, 'info');
    assert.match(initOnlineLog.logMsg, /^telemetry loaded /);

    const minorLog = freshOnline.resolveLogOutput(freshOnline.applyProperties({battery: 79}));
    assert.equal(minorLog.logLevel, 'debug');
    assert.match(minorLog.logMsg, /^telemetry updated /);

    const noopLog = freshOnline.resolveLogOutput(freshOnline.applyProperties({}));
    assert.deepEqual(noopLog, {logLevel: '', logMsg: ''});

    const stateOnlineLog = freshOnline.resolveLogOutput(freshOnline.applyProperties({battery: 95}));
    assert.equal(stateOnlineLog.logLevel, 'info');
    assert.match(stateOnlineLog.logMsg, /^battery state updated /);

    const stateOfflineLog = freshOnline.resolveLogOutput(freshOnline.applyProperties({state: 3, battery: 2}));
    assert.equal(stateOfflineLog.logLevel, 'warn');
    assert.match(stateOfflineLog.logMsg, /offline/);

    const freshOffline = new Telemetry({serial: SERIAL});
    const initOfflineLog = freshOffline.resolveLogOutput(freshOffline.applyProperties({state: 3, battery: 0}));
    assert.equal(initOfflineLog.logLevel, 'warn');
    assert.match(initOfflineLog.logMsg, /OFFLINE/);
  });
});
