/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for camera mode, timer, status card, telemetry, and Power Manager configuration resolvers
 * (src/infra/config/resolvers.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jsYaml = require('js-yaml');

const {REPO_ROOT, TEST_CACHE_DIR} = require('../../../helpers/test-env');
const {
  resolveCameraMode,
  resolveCameraTimers,
  resolveHardwareRecordingConfig,
  CAMERA_MODES,
  resolveTelemetryConfig,
  validateConfig,
  BridgeConfigBuilder,
  stripRtspUrlFragment,
  resolveCameraConfig,
  resolveFrameRates,
  resolveCameraTriggers,
  TRIGGERS,
  resolveCardConfig,
  normalizeCardTheme,
  normalizeCardPosition,
  normalizeSleepScreen,
  cfg,
  CameraConfig,
  PROCESS_SIGNALS,
  CARD_THEMES,
  CARD_POSITIONS,
  SLEEP_SCREENS,
  CARD_STATUS_TITLES,
  STREAM_MODES,
  HWACCEL_MODES,
  FRAME_STAGE_MARKERS,
  POWER_WORKING_MODES,
  BRIDGE_VERSION,
  BRIDGE_COMMIT,
  resolveBuildInfo,
} = require('../../../../src/infra/config');
const {
  resolveRootMaskTrackingConfig,
  resolveMaskTrackingConfig,
  resolvePrivacyMasksConfig,
} = require('../../../../src/infra/config/resolvers');
const {log} = require('../../../../src/infra/logger');
const {Camera} = require('../../../../src/domain/camera');

describe('Camera Mode Presets & Non-Invasive power_mode / streaming_quality Resolution', () => {
  it('resolves "auto" mode when mode is omitted (30s hold, end_early=true, non-invasive keep defaults)', () => {
    // Verify: resolves "auto" mode when mode is omitted (30s hold, end_early=true, non-invasive keep defaults).
    const rawCam = {serial: 'T8161T0000000000'};
    const mode = resolveCameraMode(rawCam);
    const timers = resolveCameraTimers(rawCam);
    const hw = resolveHardwareRecordingConfig(rawCam, timers);
    assert.equal(mode, 'auto');
    assert.equal(timers.mode, 'auto');
    assert.equal(timers.useRtsp, true);
    assert.equal(timers.alwaysBackfill, false);
    assert.equal(timers.holdMs, 30000);
    assert.equal(timers.eventSecs, 30);
    assert.equal(timers.letEufyDecideEnd, true);
    assert.equal(hw.powerMode, 'keep');
    assert.equal(hw.streamingQuality, 'keep');
    assert.equal(hw.powerWorkingMode, null);
    assert.equal(hw.recordingClipLength, null);
    assert.equal(hw.recordingEndClipMotionStops, null);
    assert.equal(hw.recordingRetriggerInterval, null);
  });

  it('resolves "rtsp" mode with 30s hold, end_early=true, and non-invasive power_mode="keep"', () => {
    // Verify: resolves "rtsp" mode with 30s hold, end_early=true, and non-invasive power_mode="keep".
    const rawCam = {serial: 'T8161T0000000000', mode: 'rtsp'};
    const timers = resolveCameraTimers(rawCam);
    const hw = resolveHardwareRecordingConfig(rawCam, timers);
    assert.equal(timers.mode, 'rtsp');
    assert.equal(timers.useRtsp, true);
    assert.equal(timers.alwaysBackfill, false);
    assert.equal(timers.holdMs, 30000);
    assert.equal(timers.eventSecs, 30);
    assert.equal(timers.letEufyDecideEnd, true);
    assert.equal(hw.powerMode, 'keep');
    assert.equal(hw.powerWorkingMode, null);
    assert.equal(hw.recordingClipLength, null);
    assert.equal(hw.recordingEndClipMotionStops, null);
  });

  it(
    'resolves "backfill" mode with 20s hold, end_early=true, useRtsp=true (so RTSP cameras keep RTSP ' +
      'Live View while backfilling events), and non-invasive power_mode="keep"',
    () => {
      // Verify: resolves "backfill" mode with 20s hold, end_early=true, useRtsp=true, and power_mode="keep".
      const rawCam = {serial: 'T8214T2222222222', mode: 'backfill'};
      const timers = resolveCameraTimers(rawCam);
      const hw = resolveHardwareRecordingConfig(rawCam, timers);
      assert.equal(timers.mode, 'backfill');
      assert.equal(timers.useRtsp, true);
      assert.equal(timers.alwaysBackfill, true);
      assert.equal(timers.holdMs, 20000);
      assert.equal(timers.eventSecs, 20);
      assert.equal(timers.letEufyDecideEnd, true);
      assert.equal(hw.powerMode, 'keep');
      assert.equal(hw.powerWorkingMode, null);
      assert.equal(hw.recordingClipLength, null);
      assert.equal(hw.recordingEndClipMotionStops, null);
    }
  );

  it('resolves "p2p" mode with 30s hold, end_early=true, useRtsp=false, and alwaysBackfill=false', () => {
    // Verify: resolves "p2p" mode with 30s hold, end_early=true, useRtsp=false, and alwaysBackfill=false.
    const rawCam = {serial: 'T8140T0000000000', mode: 'p2p'};
    const timers = resolveCameraTimers(rawCam);
    const hw = resolveHardwareRecordingConfig(rawCam, timers);
    assert.equal(timers.mode, 'p2p');
    assert.equal(timers.useRtsp, false);
    assert.equal(timers.alwaysBackfill, false);
    assert.equal(timers.holdMs, 30000);
    assert.equal(timers.eventSecs, 30);
    assert.equal(timers.letEufyDecideEnd, true);
    assert.equal(hw.powerMode, 'keep');
    assert.equal(hw.recordingClipLength, null);
    assert.equal(hw.recordingEndClipMotionStops, null);
  });

  it(
    'resolves grouped power_mode ("battery", "surveillance", "custom") and custom streaming_quality ' +
      'while allowing independent frigate_event_secs in "custom" mode',
    () => {
      // Verify: resolves grouped power_mode ("battery", "surveillance", "custom") and custom streaming_quality
      // while allowing independent frigate_event_secs in "custom" mode.
      const batRtsp = {
        serial: 'T8161T0000000000',
        mode: 'rtsp',
        power_mode: 'battery',
        streaming_quality: 'medium',
      };
      const batTimers = resolveCameraTimers(batRtsp);
      const batHw = resolveHardwareRecordingConfig(batRtsp, batTimers);
      assert.equal(batTimers.holdMs, 20000);
      assert.equal(batTimers.eventSecs, 20);
      assert.equal(batTimers.letEufyDecideEnd, true);
      assert.equal(batHw.powerMode, 'battery');
      assert.equal(batHw.powerWorkingMode, 0);
      assert.equal(batHw.recordingClipLength, null);
      assert.equal(batHw.streamingQuality, 'medium');

      const survRtsp = {
        serial: 'T8161T0000000002',
        mode: 'rtsp',
        power_mode: 'surveillance',
      };
      const survTimers = resolveCameraTimers(survRtsp);
      const survHw = resolveHardwareRecordingConfig(survRtsp, survTimers);
      assert.equal(survTimers.holdMs, 60000);
      assert.equal(survTimers.eventSecs, 60);
      assert.equal(survHw.powerMode, 'surveillance');
      assert.equal(survHw.powerWorkingMode, 1);

      const customCam = {
        serial: 'T8161T1111111111',
        mode: 'custom',
        power_mode: 'custom',
        hold_secs: 60,
        frigate_event_secs: 45,
        end_early: false,
        recording_retrigger_interval: 10,
        streaming_quality: 7,
      };
      const customTimers = resolveCameraTimers(customCam);
      const customHw = resolveHardwareRecordingConfig(customCam, customTimers);
      assert.equal(customTimers.holdMs, 60000);
      assert.equal(customTimers.eventSecs, 45);
      assert.equal(customHw.powerMode, 'custom');
      assert.equal(customHw.powerWorkingMode, 2);
      assert.equal(customHw.recordingClipLength, 60);
      assert.equal(customHw.recordingEndClipMotionStops, false);
      assert.equal(customHw.recordingRetriggerInterval, 10);
      assert.equal(customHw.streamingQuality, 7);
    }
  );

  it(
    'resolves direct rtsp_url cameras to mode "rtsp" with optional serial/eufy_security_ws_url, disabled ' +
      'backfill/power/telemetry, and rejects incompatible modes or homebase_rtsp_url',
    () => {
      // Verify explicit rtsp_url resolves mode="rtsp" (even when mode is omitted or "auto"), disables
      // backfill/power/telemetry, and rejects p2p/backfill/custom or homebase_rtsp_url
      assert.equal('RTSP_DIRECT' in CAMERA_MODES, false);
      const rawCam = {
        name: 'baby_crib',
        title: 'Baby Crib Camera',
        rtsp_url: 'rtsp://admin:secret@192.168.1.50:554/live0',
      };
      const mode = resolveCameraMode(rawCam);
      const timers = resolveCameraTimers(rawCam);
      const hw = resolveHardwareRecordingConfig(rawCam, timers);
      const tel = resolveTelemetryConfig(rawCam);
      assert.equal(mode, 'rtsp');
      assert.equal(resolveCameraMode({...rawCam, mode: 'auto'}), 'rtsp');
      assert.equal(timers.mode, 'rtsp');
      assert.equal(timers.useRtsp, true);
      assert.equal(timers.alwaysBackfill, false);
      assert.equal(timers.backfillDownloads, false);
      assert.equal(timers.letEufyDecideEnd, false);
      assert.equal(hw.powerMode, null);
      assert.equal(hw.streamingQuality, null);
      assert.equal(hw.powerWorkingMode, null);
      assert.equal(hw.recordingClipLength, null);
      assert.equal(hw.recordingEndClipMotionStops, null);
      assert.equal(hw.recordingRetriggerInterval, null);
      assert.deepEqual(tel, {
        enabled: false,
        battery: false,
        powerSource: false,
        wifi: false,
        rssi: false,
        temperature: false,
        lastSeen: false,
      });

      // Pure direct rtsp_url config can omit camera serial (deriving internal serial from name while tracking
      // explicitSerial='')
      const directOnlyCfg = {
        cameras: [
          /** @type {Record<string, unknown>} */ ({
            name: 'baby_crib',
            mode: 'rtsp',
            rtsp_url: 'rtsp://192.168.1.50:554/live0',
          }),
        ],
      };
      assert.doesNotThrow(() => validateConfig(directOnlyCfg));
      assert.equal(directOnlyCfg.cameras[0].serial, undefined);
      assert.equal(directOnlyCfg.cameras[0].name, 'baby_crib');
      const builtDirect = new BridgeConfigBuilder(directOnlyCfg).build();
      assert.equal(builtDirect.eufy_security_ws_url, '');
      assert.equal(builtDirect.cameras[0].serial, 'baby_crib');
      assert.equal(builtDirect.cameras[0].mode, 'rtsp');
      assert.equal(builtDirect.cameras[0].rtsp_url, 'rtsp://192.168.1.50:554/live0');
      assert.equal(builtDirect.cameras[0].explicitSerial, '');
      assert.equal('homebase_rtsp_url' in builtDirect.cameras[0], false);
      assert.equal(builtDirect.cameras[0].startupSnapshot, false);

      // Strips go2rtc-style URI #fragment options (e.g. #backchannel=0) from rtsp_url while preserving # in passwords
      assert.equal(
        stripRtspUrlFragment('rtsp://user:123@192.0.2.10/live0#backchannel=0'),
        'rtsp://user:123@192.0.2.10/live0'
      );
      assert.equal(
        stripRtspUrlFragment('rtsp://user:pa#ss@192.0.2.10/live0#backchannel=0'),
        'rtsp://user:pa#ss@192.0.2.10/live0'
      );
      assert.equal(stripRtspUrlFragment('rtsp://user:pa#ss@192.0.2.10#backchannel=0'), 'rtsp://user:pa#ss@192.0.2.10');
      const resolvedWithFragment = resolveCameraConfig({
        name: 'play_mat_camera',
        mode: 'rtsp',
        rtsp_url: 'rtsp://user:pa#ss@192.0.2.10/live0#backchannel=0',
      });
      assert.equal(resolvedWithFragment.rtsp_url, 'rtsp://user:pa#ss@192.0.2.10/live0');

      // Rejects invalid rtsp_url, incompatible modes with rtsp_url, and removed homebase_rtsp_url key
      assert.throws(
        () =>
          validateConfig({
            cameras: [{serial: 'T8352P0000000001', name: 'baby_crib', rtsp_url: 'http://192.168.1.50/live0'}],
          }),
        /cameras\[0\] "rtsp_url" must start with rtsp:\/\/ or rtsps:\/\//
      );
      for (const badMode of ['p2p', 'backfill', 'custom', 'rtsp_direct']) {
        assert.throws(
          () =>
            validateConfig({
              cameras: [{name: 'baby_crib', mode: badMode, rtsp_url: 'rtsp://192.168.1.50:554/live0'}],
            }),
          /cannot combine "rtsp_url" with mode/
        );
      }
      assert.throws(
        () =>
          validateConfig({
            cameras: [{serial: 'T8161T0000000001', homebase_rtsp_url: 'rtsp://192.168.1.50/live0'}],
          }),
        /unknown camera key "cameras\[0\]\.homebase_rtsp_url"/
      );
    }
  );
});

describe('Defensive Non-Contradiction Validation ("custom" mode & frame rates)', () => {
  it('clamps idle_fps down to live_fps when idle_fps exceeds live_fps', () => {
    // Verify: clamps idle_fps down to live_fps when idle_fps exceeds live_fps.
    const rates = resolveFrameRates({live_fps: 12, idle_fps: 25});
    assert.equal(rates.liveFps, 12);
    assert.equal(rates.idleFps, 12);
  });

  it(
    'allows useRtsp and alwaysBackfill to coexist so RTSP-capable cameras in backfill/custom mode can ' +
      'stream Live View over RTSP while backfilling motion clips',
    () => {
      // Verify: allows useRtsp and alwaysBackfill to coexist so RTSP-capable cameras in backfill/custom mode can
      // stream Live View over RTSP while backfilling motion clips.
      const timers = resolveCameraTimers({
        serial: 'T8161CUSTOM0001',
        mode: 'custom',
        use_rtsp: true,
        backfill_only: true,
      });
      assert.equal(timers.mode, 'custom');
      assert.equal(timers.alwaysBackfill, true);
      assert.equal(timers.useRtsp, true);
    }
  );

  it(
    'clamps stream_max_secs >= hold_secs, view_max_secs >= view_linger_secs, ' +
      'low_battery_hold_secs <= hold_secs, and 0 < critical_battery_threshold < low_battery_threshold <= 99',
    () => {
      // Verify timer and battery threshold non-contradiction clamping (1 <= critical < low <= 99)
      const timers = resolveCameraTimers({
        serial: 'T8161CUSTOM0001',
        mode: 'custom',
        hold_secs: 60,
        stream_max_secs: 25,
        view_linger_secs: 45,
        view_max_secs: 20,
        low_battery_hold_secs: 90,
        low_battery_threshold: 100,
        critical_battery_threshold: 0,
        recording_end_early: true,
      });
      assert.equal(timers.holdMs, 60000);
      assert.equal(timers.maxMs, 60000);
      assert.equal(timers.lingerMs, 45000);
      assert.equal(timers.viewMaxMs, 45000);
      assert.equal(timers.lowBatHoldMs, 60000);
      assert.equal(timers.lowBatThreshold, 99);
      assert.equal(timers.criticalBatThreshold, 1);
      assert.equal(timers.letEufyDecideEnd, true);

      const invertedBatTimers = resolveCameraTimers({
        serial: 'T8161CUSTOM0002',
        low_battery_threshold: 15,
        critical_battery_threshold: 20,
      });
      assert.equal(invertedBatTimers.lowBatThreshold, 15);
      assert.equal(invertedBatTimers.criticalBatThreshold, 14);
    }
  );

  it('disables hardware Power Manager sync when power_mode="keep"', () => {
    // Verify: disables hardware Power Manager sync when power_mode="keep".
    const hw = resolveHardwareRecordingConfig({
      serial: 'T8161CUSTOM0003',
      mode: 'rtsp',
      power_mode: 'keep',
    });
    assert.equal(hw.powerMode, 'keep');
    assert.equal(hw.powerWorkingMode, null);
    assert.equal(hw.recordingClipLength, null);
    assert.equal(hw.recordingEndClipMotionStops, null);
    assert.equal(hw.recordingRetriggerInterval, null);
  });

  it('raises recording_clip_length >= hold_secs when end_early=false under mode="custom" + power_mode="custom"', () => {
    // Verify: raises recording_clip_length >= hold_secs when end_early=false under mode="custom" + power_mode="custom".
    const rawCam = {
      serial: 'T8161CUSTOM0001',
      mode: 'custom',
      power_mode: 'custom',
      hold_secs: 60,
      end_early: false,
      recording_clip_length: 20,
    };
    const timers = resolveCameraTimers(rawCam);
    const hw = resolveHardwareRecordingConfig(rawCam, timers);
    assert.equal(hw.powerMode, 'custom');
    assert.equal(hw.powerWorkingMode, 2);
    assert.equal(hw.recordingClipLength, 60);
    assert.equal(hw.recordingEndClipMotionStops, false);
    assert.equal(hw.recordingRetriggerInterval, 5);
  });

  it('keeps native Eufy presets (power_mode="battery" -> 0, "surveillance" -> 1) without promoting to 2', () => {
    // Verify: keeps native Eufy presets (power_mode="battery" -> 0, "surveillance" -> 1) without promoting to 2.
    const batWithLongHold = {
      serial: 'T8161CUSTOM0002',
      mode: 'rtsp',
      hold_secs: 60,
      end_early: false,
      power_mode: 'battery',
    };
    const batTimers = resolveCameraTimers(batWithLongHold);
    const batHw = resolveHardwareRecordingConfig(batWithLongHold, batTimers);
    assert.equal(batHw.powerWorkingMode, 0);
    assert.equal(batHw.recordingClipLength, null);
    assert.equal(batHw.recordingEndClipMotionStops, null);
    assert.equal(batHw.recordingRetriggerInterval, null);

    const surveillanceMode1 = {
      serial: 'T8161CUSTOM0004',
      mode: 'rtsp',
      power_mode: 'surveillance',
    };
    const surveillanceHw = resolveHardwareRecordingConfig(surveillanceMode1, resolveCameraTimers(surveillanceMode1));
    assert.equal(surveillanceHw.powerWorkingMode, 1);
    assert.equal(surveillanceHw.recordingClipLength, null);
    assert.equal(surveillanceHw.recordingEndClipMotionStops, null);
  });

  it(
    'supports per-camera backfill_enabled, trigger_events, low_battery_threshold, ' +
      'critical_battery_threshold, and low_battery_wake_on_view while protecting backfill mode',
    () => {
      // Verify: supports per-camera backfill_enabled, trigger_events, low_battery_threshold,
      // critical_battery_threshold, and low_battery_wake_on_view while protecting backfill mode.
      const standaloneP2p = resolveCameraTimers({
        serial: 'T8134STANDALONE1',
        mode: 'p2p',
        backfill_enabled: false,
        low_battery_threshold: 15,
        critical_battery_threshold: 3,
        low_battery_wake_on_view: true,
      });
      assert.equal(standaloneP2p.backfillDownloads, false);
      assert.equal(standaloneP2p.lowBatThreshold, 15);
      assert.equal(standaloneP2p.criticalBatThreshold, 3);
      assert.equal(standaloneP2p.lowBatWakeOnView, true);

      const protectedBackfill = resolveCameraTimers({
        serial: 'T8214T2222222222',
        mode: 'backfill',
        backfill_enabled: false,
      });
      assert.equal(
        protectedBackfill.backfillDownloads,
        true,
        'backfill mode must keep backfillDownloads=true even if backfill_enabled=false is passed'
      );

      const customTriggers = resolveCameraTriggers({
        serial: 'T8214T2222222222',
        trigger_events: ['person', 'ring'],
      });
      assert.equal(customTriggers.has('person detected'), true);
      assert.equal(customTriggers.has('identity person detected'), true);
      assert.equal(customTriggers.has('rings'), true);
      assert.equal(customTriggers.has('motion detected'), false);

      const fallbackTriggers = resolveCameraTriggers({serial: 'T8161T0000000000'});
      assert.equal(fallbackTriggers, TRIGGERS);
    }
  );
});

describe('Status Card Theme, Position, Sleep Screen, Telemetry & Event Priority Rules', () => {
  it('defaults to "minimal" theme at "bottom-left" position with "snapshot" sleep_screen', () => {
    // Verify: defaults to "minimal" theme at "bottom-left" position with "snapshot" sleep_screen.
    const cardCfg = resolveCardConfig({});
    assert.equal(cardCfg.theme, 'minimal');
    assert.equal(cardCfg.position, 'bottom-left');
    assert.equal(cardCfg.sleepScreen, 'snapshot');
  });

  it(
    'supports all documented card_theme ("glance", "minimal", "pebbles", "hud", "none"), card_position, ' +
      'and sleep_screen values',
    () => {
      // Verify: supports all documented card_theme ("glance", "minimal", "pebbles", "hud", "none"), card_position,
      // and sleep_screen values.
      assert.equal(normalizeCardTheme('glance'), 'glance');
      assert.equal(normalizeCardTheme('minimal'), 'minimal');
      assert.equal(normalizeCardTheme('pebbles'), 'pebbles');
      assert.equal(normalizeCardTheme('hud'), 'hud');
      assert.equal(normalizeCardTheme('none'), 'none');
      assert.equal(normalizeCardTheme(false), 'none');
      // Verify clean cutover: removed theme names fall back to default "minimal"
      assert.equal(normalizeCardTheme('detailed'), 'minimal');
      assert.equal(normalizeCardTheme('icons'), 'minimal');
      assert.equal(normalizeCardTheme('debug'), 'minimal');

      assert.equal(normalizeCardPosition('bottom-left'), 'bottom-left');
      assert.equal(normalizeCardPosition('bottom-center'), 'bottom-center');
      assert.equal(normalizeCardPosition('center-bottom'), 'bottom-center');
      assert.equal(normalizeCardPosition('bottom-right'), 'bottom-right');
      assert.equal(normalizeCardPosition('top-left'), 'top-left');
      assert.equal(normalizeCardPosition('top-center'), 'top-center');
      assert.equal(normalizeCardPosition('center-top'), 'top-center');
      assert.equal(normalizeCardPosition('top-right'), 'top-right');
      assert.equal(normalizeCardPosition('center'), 'center');

      assert.equal(normalizeSleepScreen('snapshot'), 'snapshot');
      assert.equal(normalizeSleepScreen('slate'), 'slate');
      assert.equal(normalizeSleepScreen('black'), 'black');
    }
  );

  it('honors per-camera card_theme, card_position, and sleep_screen overrides', () => {
    // Verify: honors per-camera card_theme, card_position, and sleep_screen overrides.
    const customCard = resolveCardConfig({
      serial: 'T8161T0000000000',
      card_theme: 'pebbles',
      card_position: 'top-right',
      sleep_screen: 'slate',
    });
    assert.equal(customCard.theme, 'pebbles');
    assert.equal(customCard.position, 'top-right');
    assert.equal(customCard.sleepScreen, 'slate');
  });

  it(
    'resolves telemetry boolean and granular item flags (battery, power_source, wifi, rssi default true; ' +
      'temperature, last_seen default false)',
    () => {
      // Verify: resolves telemetry boolean and granular item flags (battery, power_source, wifi, rssi default true;
      // temperature, last_seen default false).
      const telDefault = resolveTelemetryConfig({});
      assert.equal(telDefault.enabled, true);
      assert.equal(telDefault.battery, true);
      assert.equal(telDefault.powerSource, true);
      assert.equal(telDefault.wifi, true);
      assert.equal(telDefault.rssi, true);
      assert.equal(telDefault.temperature, false);
      assert.equal(telDefault.lastSeen, false);

      const telOff = resolveTelemetryConfig({telemetry: false});
      assert.equal(telOff.enabled, false);
      assert.equal(telOff.battery, false);
      assert.equal(telOff.powerSource, false);
      assert.equal(telOff.wifi, false);
      assert.equal(telOff.rssi, false);
      assert.equal(telOff.temperature, false);
      assert.equal(telOff.lastSeen, false);

      const telCustom = resolveTelemetryConfig({
        telemetry: {
          power_source: false,
          rssi: false,
          temperature: true,
          last_seen: true,
        },
      });
      assert.equal(telCustom.enabled, true);
      assert.equal(telCustom.battery, true);
      assert.equal(telCustom.powerSource, false);
      assert.equal(telCustom.wifi, true);
      assert.equal(telCustom.rssi, false);
      assert.equal(telCustom.temperature, true);
      assert.equal(telCustom.lastSeen, true);
    }
  );

  it('returns deeply frozen immutable configuration value objects across all resolvers', () => {
    // Verify: returns deeply frozen immutable configuration value objects across all resolvers.
    const timers = resolveCameraTimers({serial: 'T8161T0000000000', mode: 'rtsp'});
    const hwCfg = resolveHardwareRecordingConfig({serial: 'T8161T0000000000', mode: 'rtsp'}, timers);
    const telCfg = resolveTelemetryConfig({serial: 'T8161T0000000000'});
    const cardCfg = resolveCardConfig({serial: 'T8161T0000000000'});
    const rates = resolveFrameRates({live_fps: 15, idle_fps: 5});

    assert.equal(Object.isFrozen(timers), true);
    assert.equal(Object.isFrozen(hwCfg), true);
    assert.equal(Object.isFrozen(telCfg), true);
    assert.equal(Object.isFrozen(cardCfg), true);
    assert.equal(Object.isFrozen(rates), true);
  });

  it(
    'builds a single deeply frozen immutable configuration instance via BridgeConfigBuilder and reuses ' +
      'pre-built camera sub-configs across domain models',
    () => {
      // Verify: builds a single deeply frozen immutable configuration instance via BridgeConfigBuilder and reuses
      // pre-built camera sub-configs across domain models.
      assert.equal(typeof BridgeConfigBuilder, 'function');
      assert.equal(typeof resolveCameraConfig, 'function');
      assert.equal(Object.isFrozen(cfg), true, 'Global cfg instance must be frozen');
      assert.equal(Object.isFrozen(cfg.cameras), true, 'cfg.cameras array must be frozen');
      assert.ok(cfg.cameras.length > 0);
      for (const camCfg of cfg.cameras) {
        assert.equal(Object.isFrozen(camCfg), true);
        assert.equal(Object.isFrozen(camCfg.timers), true);
        assert.equal(Object.isFrozen(camCfg.cardConfig), true);
        assert.equal(Object.isFrozen(camCfg.telemetryConfig), true);
        assert.equal(Object.isFrozen(camCfg.hwRecordingConfig), true);
      }

      const builtCfg = new BridgeConfigBuilder(
        {
          live_fps: 15,
          idle_fps: 5,
          cameras: [{serial: 'T8161T0000000000', name: 'driveway', mode: 'rtsp', hold_secs: 45}],
        },
        {
          BRIDGE_EUFY_ADAPTER: 'eufy-ws',
          FRIGATE_HOST: 'frigate',
          FRIGATE_PORT: '5000',
          BRIDGE_HTTP_PORT: '9090',
          BRIDGE_HWACCEL: 'vaapi',
          BRIDGE_HWACCEL_DEVICE: '/dev/dri/nonexistent',
        }
      )
        .withEndpoints()
        .withVideoAndAudio()
        .withTimersAndArbitration()
        .withEventsAndOverlays()
        .withCameras()
        .build();

      assert.equal(Object.isFrozen(builtCfg), true);
      assert.equal(builtCfg.frigate_url, 'http://frigate:5000');
      assert.equal(builtCfg.go2rtc_url, 'http://frigate:1984');
      assert.equal(builtCfg.rtsp_publish_url, 'rtsp://frigate:8554/{name}');
      assert.equal(builtCfg.http_port, 9090);
      assert.equal(builtCfg.activeHwaccel, '');
      assert.equal(Object.isFrozen(builtCfg.cameras), true);
      const camSlice = builtCfg.cameras[0];
      assert.equal(Object.isFrozen(camSlice), true);
      assert.equal(camSlice.timers.holdMs, 45000);

      // Constructing a Camera from the pre-built immutable camera config reuses exact frozen sub-objects
      // without re-building
      const cam = new Camera(camSlice);
      assert.equal(cam.getEventHoldMs(), camSlice.timers.holdMs);
      assert.equal(cam.shouldTriggerOnEvent('person detected'), camSlice.triggers.has('person detected'));
      assert.equal(cam.getTelemetry().getConfig(), camSlice.telemetryConfig);
      assert.equal(cam.toConfigSummary().power_mode, camSlice.hwRecordingConfig.powerMode);

      // CameraConfig and Camera share unified identity domain methods
      // (no duplicated cam && !cam.name && cam.serial checks)
      assert.equal(typeof CameraConfig, 'function');
      assert.equal(camSlice instanceof CameraConfig, true);
      const snapAt = new Date(2026, 10, 19, 18, 16, 4);
      assert.equal(camSlice.getName(), 'driveway');
      assert.equal(camSlice.getSerial(), 'T8161T0000000000');
      assert.equal(camSlice.getScopeName(), 'driveway');
      assert.equal(camSlice.getCacheFileName(snapAt), 'driveway_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg');
      assert.equal(camSlice.hasValidIdentity(), true);

      assert.equal(cam.getName(), 'driveway');
      assert.equal(cam.getSerial(), 'T8161T0000000000');
      assert.equal(cam.getScopeName(), 'driveway');
      assert.equal(cam.getCacheFileName(snapAt), 'driveway_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg');
      assert.equal(cam.hasValidIdentity(), true);
      assert.equal(cam.hasPendingViewerWake(), false);

      /** @type {Record<string, unknown>} */
      const unnamedRaw = {serial: '  T8214T2222222222  '};
      assert.equal(CameraConfig.hasValidIdentity(unnamedRaw), true);
      assert.equal(unnamedRaw.name, undefined);
      assert.equal(CameraConfig.resolveScopeName(unnamedRaw), 'T8214T2222222222');
      assert.equal(CameraConfig.resolveScopeName({}), 'bridge');
      assert.equal(
        CameraConfig.resolveCacheFileName(camSlice, snapAt),
        'driveway_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg'
      );
      assert.equal(
        CameraConfig.resolveCacheFileName(cam, snapAt),
        'driveway_T8161T0000000000_snapshot_2026-11-19_18-16-04.jpg'
      );
      assert.equal(
        CameraConfig.resolveCacheFileName(unnamedRaw, snapAt),
        'T8214T2222222222_snapshot_2026-11-19_18-16-04.jpg'
      );
      const directUnnamedSerialCfg = new BridgeConfigBuilder({
        cameras: [{name: 'nursery_cam', mode: 'rtsp', rtsp_url: 'rtsp://192.0.2.10/live0'}],
      }).build();
      assert.equal(
        directUnnamedSerialCfg.cameras[0].getCacheFileName(snapAt),
        'nursery_cam_snapshot_2026-11-19_18-16-04.jpg'
      );
      assert.equal(
        CameraConfig.resolveCacheFileName(directUnnamedSerialCfg.cameras[0], snapAt),
        'nursery_cam_snapshot_2026-11-19_18-16-04.jpg'
      );
      assert.equal(CameraConfig.hasValidIdentity({}), false);
      assert.equal(CameraConfig.hasValidIdentity(null), false);
    }
  );

  it(
    'exports deeply frozen, semantically separated cross-layer constant groups for signals, themes, ' +
      'positions, sleep screens, titles, modes, and hwaccel',
    () => {
      // Verify: exports deeply frozen, semantically separated cross-layer constant groups for signals, themes,
      // positions, sleep screens, titles, modes, and hwaccel.
      assert.equal(Object.isFrozen(PROCESS_SIGNALS), true);
      assert.deepEqual(PROCESS_SIGNALS, {
        SIGTERM: 'SIGTERM',
        SIGINT: 'SIGINT',
        SIGKILL: 'SIGKILL',
        SIGUSR1: 'SIGUSR1',
        SIGUSR2: 'SIGUSR2',
      });

      assert.equal(Object.isFrozen(CARD_THEMES), true);
      assert.deepEqual(CARD_THEMES, {
        GLANCE: 'glance',
        MINIMAL: 'minimal',
        PEBBLES: 'pebbles',
        HUD: 'hud',
        NONE: 'none',
      });

      assert.equal(Object.isFrozen(CARD_POSITIONS), true);
      assert.deepEqual(CARD_POSITIONS, {
        CENTER: 'center',
        TOP_LEFT: 'top-left',
        TOP_CENTER: 'top-center',
        TOP_RIGHT: 'top-right',
        BOTTOM_LEFT: 'bottom-left',
        BOTTOM_CENTER: 'bottom-center',
        BOTTOM_RIGHT: 'bottom-right',
      });

      assert.equal(Object.isFrozen(SLEEP_SCREENS), true);
      assert.deepEqual(SLEEP_SCREENS, {
        SNAPSHOT: 'snapshot',
        SLATE: 'slate',
        BLACK: 'black',
      });

      assert.equal(Object.isFrozen(CARD_STATUS_TITLES), true);
      assert.deepEqual(CARD_STATUS_TITLES, {
        ASLEEP: 'Asleep',
        ASLEEP_LOW_BATTERY: 'Asleep (Low Battery)',
        DISCONNECTED: 'Disconnected',
        WAKING_UP: 'Waking Up...',
        WAITING: 'Waiting',
        LIVE: 'Live',
        BACKFILL: 'Backfill',
      });

      assert.equal(Object.isFrozen(CAMERA_MODES), true);
      assert.deepEqual(CAMERA_MODES, {
        AUTO: 'auto',
        RTSP: 'rtsp',
        P2P: 'p2p',
        BACKFILL: 'backfill',
        CUSTOM: 'custom',
      });

      assert.equal(Object.isFrozen(STREAM_MODES), true);
      assert.deepEqual(STREAM_MODES, {
        RTSP: 'rtsp',
        P2P: 'p2p',
        DOWNLOAD: 'download',
      });

      assert.equal(Object.isFrozen(HWACCEL_MODES), true);
      assert.deepEqual(HWACCEL_MODES, {
        NONE: '',
        VAAPI: 'vaapi',
        QSV: 'qsv',
        NVENC: 'nvenc',
        V4L2M2M: 'v4l2m2m',
      });

      assert.equal(Object.isFrozen(FRAME_STAGE_MARKERS), true);
      assert.deepEqual(FRAME_STAGE_MARKERS, {
        SNAPSHOT: 'S',
        FIRST_BACKFILL: 'FB',
        BACKFILL: 'B',
        LIVE: 'L',
      });

      assert.equal(Object.isFrozen(POWER_WORKING_MODES), true);
      assert.deepEqual(POWER_WORKING_MODES, {
        BATTERY_SAVER: 0,
        SURVEILLANCE: 1,
        CUSTOMIZE_RECORDING: 2,
      });

      assert.equal(normalizeCardTheme(CARD_THEMES.GLANCE), CARD_THEMES.GLANCE);
      assert.equal(normalizeCardTheme(CARD_THEMES.PEBBLES), CARD_THEMES.PEBBLES);
      assert.equal(normalizeCardTheme(CARD_THEMES.HUD), CARD_THEMES.HUD);
      assert.equal(normalizeCardTheme('test'), CARD_THEMES.MINIMAL);
      assert.equal(normalizeCardTheme(CARD_THEMES.NONE), CARD_THEMES.NONE);
      assert.equal(normalizeCardPosition(CARD_POSITIONS.CENTER), CARD_POSITIONS.CENTER);
      assert.equal(normalizeSleepScreen(SLEEP_SCREENS.SLATE), SLEEP_SCREENS.SLATE);
      assert.equal(resolveCameraMode({mode: CAMERA_MODES.BACKFILL}), CAMERA_MODES.BACKFILL);

      assert.equal(typeof BRIDGE_VERSION, 'string');
      assert.ok(BRIDGE_VERSION.length > 0);
      assert.equal(typeof BRIDGE_COMMIT, 'string');
      assert.ok(BRIDGE_COMMIT.length > 0);
      const customBuild = resolveBuildInfo({BRIDGE_VERSION: 'v0.0.1', BRIDGE_COMMIT: 'a1b2c3d-dirty'});
      assert.equal(Object.isFrozen(customBuild), true);
      assert.deepEqual(customBuild, {version: 'v0.0.1', commit: 'a1b2c3d-dirty'});
      const fallbackBuild = resolveBuildInfo({});
      assert.equal(fallbackBuild.version, '0.0.7');
      assert.equal(fallbackBuild.commit, 'dev');
      const trimmedBuild = resolveBuildInfo({BRIDGE_VERSION: '  v1.5.0  ', BRIDGE_COMMIT: '  abc1234  '});
      assert.deepEqual(trimmedBuild, {version: 'v1.5.0', commit: 'abc1234'});
    }
  );

  it('defaults experimental track_stuck_spotlight to false and resolves global and per-camera overrides', () => {
    // Verify track_stuck_spotlight defaults to false and supports independent global and per-camera boolean overrides
    const defaultBuilt = new BridgeConfigBuilder({
      cameras: [{serial: 'T8161T0000000001'}],
    }).build();
    assert.equal(defaultBuilt.track_stuck_spotlight, false);
    assert.equal(defaultBuilt.cameras[0].trackStuckSpotlight, false);

    const globalEnabledBuilt = new BridgeConfigBuilder({
      track_stuck_spotlight: true,
      cameras: [{serial: 'T8161T0000000001'}, {serial: 'T8161T0000000002', track_stuck_spotlight: false}],
    }).build();
    assert.equal(globalEnabledBuilt.track_stuck_spotlight, true);
    assert.equal(globalEnabledBuilt.cameras[0].trackStuckSpotlight, true);
    assert.equal(globalEnabledBuilt.cameras[1].trackStuckSpotlight, false);

    const camOverrideBuilt = new BridgeConfigBuilder({
      power_mode: 'keep',
      cameras: [{serial: 'T8161T0000000003', track_stuck_spotlight: true}],
    }).build();
    assert.equal(camOverrideBuilt.track_stuck_spotlight, false);
    assert.equal(camOverrideBuilt.cameras[0].trackStuckSpotlight, true);
  });

  it(
    'logs startup warnings when explicitly specified top-level or per-camera configuration ' + 'options are ignored',
    () => {
      // Verify: logs startup warnings when explicitly specified top-level or per-camera configuration options are
      // ignored.
      /** @param {() => void} fn @returns {Array<{scope: string, msg: string}>} */
      const captureWarnings = (fn) => {
        /** @type {Array<{scope: string, msg: string}>} */
        const warnings = [];
        const origWarn = log.warn;
        log.warn = (scope, ...args) => {
          warnings.push({scope: String(scope), msg: args.join(' ')});
        };
        try {
          fn();
        } finally {
          log.warn = origWarn;
        }
        return warnings;
      };

      // 1. Clean full example config emits zero ignored-option warnings
      const fullExample = /** @type {Record<string, unknown>} */ (
        jsYaml.load(fs.readFileSync(path.join(REPO_ROOT, 'deploy/config.example.full.yaml'), 'utf8'))
      );
      const fullWarnings = captureWarnings(() => {
        new BridgeConfigBuilder(fullExample, {
          BRIDGE_EUFY_ADAPTER: 'eufy-ws',
          BRIDGE_HWACCEL: 'vaapi',
          BRIDGE_HWACCEL_DEVICE: '/dev/dri/renderD128',
        }).build();
      }).filter((w) => w.msg.includes('ignoring '));
      assert.deepEqual(fullWarnings, []);

      // 2. Per-camera options ignored when direct rtsp_url is configured
      const directWarnings = captureWarnings(() => {
        resolveCameraConfig({
          name: 'crib_cam',
          mode: 'rtsp',
          rtsp_url: 'rtsp://192.168.1.50:554/live0',
          hold_secs: 60,
          stream_max_secs: 900,
          view_linger_secs: 20,
          view_max_secs: 300,
          idle_timeout_secs: 15,
          end_early: true,
          frigate_event_secs: 30,
          station_serial: 'T8030P0000000001',
          priority: 100,
          use_rtsp: true,
          backfill_only: false,
          backfill_enabled: false,
          low_battery_threshold: 25,
          low_battery_hold_secs: 20,
          low_battery_wake_on_view: false,
          power_mode: 'battery',
          track_stuck_spotlight: true,
          recording_clip_length: 60,
          recording_end_early: false,
          recording_retrigger_interval: 5,
          streaming_quality: 'medium',
          trigger_events: ['motion'],
          startup_snapshot: true,
          telemetry: {battery: true},
        });
      });
      assert.equal(directWarnings.length, 1);
      assert.equal(directWarnings[0].scope, 'crib_cam');
      assert.match(
        directWarnings[0].msg,
        /ignoring .*hold_secs.*stream_max_secs.*startup_snapshot.*telemetry.* when rtsp_url is set/
      );

      // 3. Per-camera mode-specific ignored options (backfill_only outside custom, use_rtsp overridden,
      //    idle_timeout_secs in backfill)
      const modeSpecificWarnings = captureWarnings(() => {
        resolveCameraConfig({
          serial: 'T8161T0000000010',
          name: 'driveway',
          mode: 'rtsp',
          backfill_only: true,
          use_rtsp: false,
        });
        resolveCameraConfig({
          serial: 'T8214T0000000011',
          name: 'doorbell',
          mode: 'backfill',
          idle_timeout_secs: 20,
        });
      });
      assert.equal(
        modeSpecificWarnings.some(
          (w) => w.scope === 'driveway' && w.msg.includes('ignoring backfill_only=true in mode="rtsp"')
        ),
        true
      );
      assert.equal(
        modeSpecificWarnings.some(
          (w) => w.scope === 'driveway' && w.msg.includes('ignoring use_rtsp=false in mode="rtsp"')
        ),
        true
      );
      assert.equal(
        modeSpecificWarnings.some(
          (w) => w.scope === 'doorbell' && w.msg.includes('ignoring idle_timeout_secs=20 in backfill-only mode')
        ),
        true
      );

      // 4. Custom recording/quality options ignored outside mode="custom" or when power_mode !== "custom"
      const powerWarnings = captureWarnings(() => {
        resolveCameraConfig({
          serial: 'T8161T0000000013',
          name: 'shed',
          mode: 'rtsp',
          power_mode: 'custom',
          streaming_quality: 7,
          recording_clip_length: 60,
          recording_end_early: false,
          recording_retrigger_interval: 5,
        });
        resolveCameraConfig({
          serial: 'T8161T0000000019',
          name: 'shed_keep',
          mode: 'custom',
          power_mode: 'battery',
          recording_clip_length: 45,
          recording_retrigger_interval: 10,
        });
      });
      assert.equal(
        powerWarnings.some(
          (w) =>
            w.scope === 'shed' &&
            w.msg.includes(
              'ignoring power_mode="custom" in mode="rtsp" (power_mode="custom" only applies in mode="custom")'
            )
        ),
        true
      );
      assert.equal(
        powerWarnings.some((w) => w.scope === 'shed' && w.msg.includes('ignoring streaming_quality=7 in mode="rtsp"')),
        true
      );
      assert.equal(
        powerWarnings.some(
          (w) =>
            w.scope === 'shed_keep' &&
            w.msg.includes('ignoring recording_clip_length, recording_retrigger_interval because power_mode="battery"')
        ),
        true
      );

      // 5. Status card, telemetry, and sleep_screen ignored options
      const cardWarnings = captureWarnings(() => {
        resolveCameraConfig({
          serial: 'T8161T0000000014',
          name: 'no_card_cam',
          card_theme: 'none',
          card_position: 'top-right',
          card_show_on_live: true,
          telemetry: {battery: true},
          sleep_screen: 'slate',
          startup_snapshot: true,
        });
        resolveCameraConfig({
          serial: 'T8161T0000000015',
          name: 'center_glance_cam',
          card_theme: 'glance',
          card_position: 'center',
          card_show_on_live: true,
          telemetry: {enabled: false, battery: true, wifi: true},
        });
        resolveCameraConfig({
          serial: 'T8161T0000000016',
          name: 'minimal_cam',
          card_theme: 'minimal',
          telemetry: {temperature: true, last_seen: true},
        });
      });
      assert.equal(
        cardWarnings.some(
          (w) =>
            w.scope === 'no_card_cam' &&
            w.msg.includes('ignoring card_position, card_show_on_live, telemetry when card_theme="none"')
        ),
        true
      );
      assert.equal(
        cardWarnings.some(
          (w) => w.scope === 'no_card_cam' && w.msg.includes('ignoring startup_snapshot=true when sleep_screen="slate"')
        ),
        true
      );
      assert.equal(
        cardWarnings.some(
          (w) =>
            w.scope === 'center_glance_cam' &&
            w.msg.includes('ignoring card_show_on_live=true when card_position="center"')
        ),
        true
      );
      assert.equal(
        cardWarnings.some(
          (w) =>
            w.scope === 'center_glance_cam' &&
            w.msg.includes('ignoring telemetry.battery, telemetry.wifi because telemetry.enabled=false')
        ),
        true
      );
      assert.equal(
        cardWarnings.some(
          (w) =>
            w.scope === 'minimal_cam' &&
            w.msg.includes('ignoring telemetry.temperature, telemetry.last_seen when card_theme="minimal"')
        ),
        true
      );

      // 6. Top-level bridge and env ignored options
      const topWarnings = captureWarnings(() => {
        new BridgeConfigBuilder(
          {
            power_mode: 'custom',
            card_theme: 'none',
            card_position: 'top-left',
            sleep_screen: 'slate',
            startup_snapshot: true,
            cameras: [{serial: 'T8161T0000000017', name: 'front', mode: 'rtsp'}],
          },
          {
            BRIDGE_EUFY_ADAPTER: 'eufy-ws',
            BRIDGE_HWACCEL: 'false',
            BRIDGE_HWACCEL_DEVICE: '/dev/dri/renderD128',
          }
        )
          .withVideoAndAudio()
          .withEventsAndOverlays()
          .withCameras()
          .build();
      });
      assert.equal(
        topWarnings.some(
          (w) =>
            w.scope === 'bridge' && w.msg.includes('ignoring power_mode="custom" because no camera uses mode="custom"')
        ),
        true
      );
      assert.equal(
        topWarnings.some(
          (w) => w.scope === 'bridge' && w.msg.includes('ignoring BRIDGE_HWACCEL_DEVICE="/dev/dri/renderD128"')
        ),
        true
      );
      assert.equal(
        topWarnings.some(
          (w) => w.scope === 'bridge' && w.msg.includes('ignoring card_position when card_theme="none"')
        ),
        true
      );
      assert.equal(
        topWarnings.some(
          (w) => w.scope === 'bridge' && w.msg.includes('ignoring startup_snapshot=true when sleep_screen="slate"')
        ),
        true
      );
    }
  );

  it('evaluates frozen IGNORED_CAMERA_OPTION_RULES and IGNORED_TOP_OPTION_RULES tables with exact messages', () => {
    // Verify: declarative ignored-option rule tables are deeply frozen and preserve exact warning messages
    // across custom recording_end_early fallback, HUD center live cards, all-direct top keys, and hwaccel modes.
    const {
      IGNORED_CAMERA_OPTION_RULES,
      IGNORED_TOP_OPTION_RULES,
      warnIgnoredCameraModeOptions,
      warnIgnoredCameraCardOptions,
      warnIgnoredTopLevelOptions,
    } = require('../../../../src/infra/config/resolvers');
    const {CameraRawConfigBuilder} = require('../../helpers/fixtures');

    assert.equal(Array.isArray(IGNORED_CAMERA_OPTION_RULES), true);
    assert.equal(Object.isFrozen(IGNORED_CAMERA_OPTION_RULES), true);
    assert.equal(IGNORED_CAMERA_OPTION_RULES.length >= 11, true);
    for (const rule of IGNORED_CAMERA_OPTION_RULES) {
      assert.equal(Object.isFrozen(rule), true);
      assert.equal(typeof rule.id, 'string');
      assert.equal(rule.stage === 'mode' || rule.stage === 'card', true);
      assert.equal(typeof rule.when, 'function');
    }

    assert.equal(Array.isArray(IGNORED_TOP_OPTION_RULES), true);
    assert.equal(Object.isFrozen(IGNORED_TOP_OPTION_RULES), true);
    assert.equal(IGNORED_TOP_OPTION_RULES.length, 8);
    for (const rule of IGNORED_TOP_OPTION_RULES) {
      assert.equal(Object.isFrozen(rule), true);
      assert.equal(typeof rule.id, 'string');
      assert.equal(typeof rule.when, 'function');
    }

    /** @param {() => void} fn @returns {Array<{scope: string, msg: string}>} */
    const collectWarns = (fn) => {
      /** @type {Array<{scope: string, msg: string}>} */
      const out = [];
      const origWarn = log.warn;
      log.warn = (scope, ...args) => out.push({scope: String(scope), msg: args.join(' ')});
      try {
        fn();
      } finally {
        log.warn = origWarn;
      }
      return out;
    };

    // recording_end_early feeds end_early in mode="custom" when end_early is omitted, but warns when end_early is set
    const customFallbackCam = CameraRawConfigBuilder.eufy('SN0000000501', 'custom_fallback')
      .withMode('custom')
      .withPowerAndQuality({powerMode: 'battery', recordingEndEarly: false})
      .build();
    const customOverriddenCam = CameraRawConfigBuilder.eufy('SN0000000502', 'custom_overridden')
      .withMode('custom')
      .withTimers({endEarly: true})
      .withPowerAndQuality({powerMode: 'battery', recordingEndEarly: false})
      .build();
    const hudCenterCam = CameraRawConfigBuilder.eufy('SN0000000503', 'hud_center')
      .withCard({cardTheme: 'hud', cardPosition: 'center', cardShowOnLive: true})
      .build();

    const edgeWarns = collectWarns(() => {
      resolveCameraConfig(customFallbackCam);
      resolveCameraConfig(customOverriddenCam);
      resolveCameraConfig(hudCenterCam);
    });
    assert.deepEqual(
      edgeWarns.filter((w) => w.scope === 'custom_fallback'),
      []
    );
    assert.deepEqual(edgeWarns, [
      {scope: 'custom_overridden', msg: 'ignoring recording_end_early because power_mode="battery"'},
    ]);

    const topAllDirectWarns = collectWarns(() => {
      warnIgnoredTopLevelOptions(
        {
          hold_secs: 30,
          power_mode: 'battery',
          card_theme: 'none',
          card_position: 'top-left',
          telemetry: {battery: true},
          cameras: [CameraRawConfigBuilder.directRtsp('direct_a', 'rtsp://127.0.0.1:8554/a').build()],
        },
        '',
        {BRIDGE_HWACCEL_DEVICE: '/dev/dri/renderD129'}
      );
    });
    assert.deepEqual(topAllDirectWarns, [
      {
        scope: 'bridge',
        msg: 'ignoring BRIDGE_HWACCEL_DEVICE="/dev/dri/renderD129" because BRIDGE_HWACCEL is disabled',
      },
      {
        scope: 'bridge',
        msg: 'ignoring hold_secs, power_mode, telemetry because all cameras specify rtsp_url',
      },
      {
        scope: 'bridge',
        msg: 'ignoring card_position when card_theme="none"',
      },
    ]);

    assert.deepEqual(
      collectWarns(() => {
        warnIgnoredCameraModeOptions(null, {timers: resolveCameraTimers({}), scope: 'noop'});
        warnIgnoredCameraCardOptions(null, {
          timers: resolveCameraTimers({}),
          cardConfig: resolveCardConfig({}),
          scope: 'noop',
        });
        warnIgnoredTopLevelOptions(null, '');
      }),
      []
    );
  });
});

describe('Privacy-Mask & Mask-Tracking Config Resolvers (src/infra/config/resolvers.js)', () => {
  it('resolves frozen root and per-camera mask_tracking defaults, auto-enable rules, overrides, and clamping', () => {
    // Verify: root and per-camera mask_tracking resolvers return frozen values with auto-enable when privacy_masks
    // is non-empty unless disabled, inherit root defaults cleanly, and clamp numeric timers and thresholds.
    const rootDefaults = resolveRootMaskTrackingConfig({});
    assert.equal(Object.isFrozen(rootDefaults), true);
    assert.deepEqual(rootDefaults, {
      enabled: null,
      detector: null,
      fallbackDetector: 'none',
      probeIntervalMs: 5000,
      settleMs: 2000,
      missThreshold: 3,
      workerIdleUnloadMs: 300000,
      debugOverlay: 'off',
      debugColor: 'yellow',
      irMode: 'boost',
      irConfidenceBoost: 0.15,
    });

    const rootCustom = resolveRootMaskTrackingConfig({
      mask_tracking: {
        enabled: false,
        detector: 'scene_shift',
        fallback_detector: 'scene_shift',
        probe_interval_secs: 10,
        settle_secs: 2.5,
        miss_threshold: 5,
        worker_idle_unload_secs: 0,
        debug_overlay: 'outline',
        debug_color: 'magenta',
        ir_mode: 'scene_shift',
        ir_confidence_boost: 0.2,
      },
    });
    assert.equal(Object.isFrozen(rootCustom), true);
    assert.deepEqual(rootCustom, {
      enabled: false,
      detector: 'scene_shift',
      fallbackDetector: 'scene_shift',
      probeIntervalMs: 10000,
      settleMs: 2500,
      missThreshold: 5,
      workerIdleUnloadMs: 0,
      debugOverlay: 'outline',
      debugColor: 'magenta',
      irMode: 'scene_shift',
      irConfidenceBoost: 0.2,
    });
    assert.equal(resolveRootMaskTrackingConfig({mask_tracking: rootCustom}), rootCustom);

    const rootClampedLow = resolveRootMaskTrackingConfig({
      mask_tracking: {
        probe_interval_secs: 0.1,
        settle_secs: 0.1,
        miss_threshold: 0,
        worker_idle_unload_secs: -10,
      },
    });
    assert.equal(rootClampedLow.probeIntervalMs, 1000);
    assert.equal(rootClampedLow.settleMs, 500);
    assert.equal(rootClampedLow.missThreshold, 1);
    assert.equal(rootClampedLow.workerIdleUnloadMs, 0);

    const rootClampedHigh = resolveRootMaskTrackingConfig({
      mask_tracking: {
        probe_interval_secs: 9999,
        settle_secs: 120,
        miss_threshold: 99,
        worker_idle_unload_secs: 100000,
      },
    });
    assert.equal(rootClampedHigh.probeIntervalMs, 3600000);
    assert.equal(rootClampedHigh.settleMs, 60000);
    assert.equal(rootClampedHigh.missThreshold, 20);
    assert.equal(rootClampedHigh.workerIdleUnloadMs, 86400000);

    // Per-camera auto-enable and explicit enable/disable precedence
    const noMasksCam = resolveMaskTrackingConfig({serial: 'SN0000000601'}, {mask_tracking: {enabled: true}});
    assert.equal(Object.isFrozen(noMasksCam), true);
    assert.equal(noMasksCam.enabled, false);

    const emptyMasksCam = resolveMaskTrackingConfig({serial: 'SN0000000602', privacy_masks: []}, {});
    assert.equal(emptyMasksCam.enabled, false);

    const autoEnabledCam = resolveMaskTrackingConfig(
      {
        name: 'nursery_cam',
        rtsp_url: 'rtsp://192.0.2.20:554/live0',
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      },
      {mask_tracking: {settle_secs: 3, debug_color: 'cyan'}}
    );
    assert.equal(Object.isFrozen(autoEnabledCam), true);
    assert.deepEqual(autoEnabledCam, {
      enabled: true,
      detector: null,
      fallbackDetector: 'none',
      probeIntervalMs: 5000,
      settleMs: 3000,
      missThreshold: 3,
      workerIdleUnloadMs: 300000,
      debugOverlay: 'off',
      debugColor: 'cyan',
      irMode: 'boost',
      irConfidenceBoost: 0.15,
    });

    const camDisabledWithMasks = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000603',
        mask_tracking: {enabled: false, debug_overlay: 'grid'},
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      },
      {}
    );
    assert.equal(camDisabledWithMasks.enabled, false);
    assert.equal(camDisabledWithMasks.debugOverlay, 'grid');

    const rootDisabledCam = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000604',
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      },
      {mask_tracking: rootCustom}
    );
    assert.equal(rootDisabledCam.enabled, false);
    assert.equal(rootDisabledCam.detector, 'scene_shift');
    assert.equal(rootDisabledCam.probeIntervalMs, 10000);
    assert.equal(rootDisabledCam.settleMs, 2500);
    assert.equal(rootDisabledCam.missThreshold, 5);
    assert.equal(rootDisabledCam.workerIdleUnloadMs, 0);
    assert.equal(rootDisabledCam.debugOverlay, 'outline');
    assert.equal(rootDisabledCam.debugColor, 'magenta');

    const camOverrideRootDisable = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000605',
        mask_tracking: {enabled: true, detector: 'onnx', settle_secs: 1.5, debug_overlay: 'full'},
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      },
      {mask_tracking: rootCustom}
    );
    assert.equal(camOverrideRootDisable.enabled, true);
    assert.equal(camOverrideRootDisable.detector, 'onnx');
    assert.equal(camOverrideRootDisable.settleMs, 1500);
    assert.equal(camOverrideRootDisable.debugOverlay, 'full');
    assert.equal(camOverrideRootDisable.probeIntervalMs, 10000);

    const explicitOptInNoMasks = resolveMaskTrackingConfig(
      {serial: 'SN0000000606', mask_tracking: {enabled: true, debug_overlay: 'grid'}},
      {}
    );
    assert.equal(explicitOptInNoMasks.enabled, true);
    assert.equal(explicitOptInNoMasks.debugOverlay, 'grid');

    assert.equal(resolveMaskTrackingConfig({maskTracking: autoEnabledCam}, {}), autoEnabledCam);

    // probe_interval_secs: 0 disables periodic polling (event-driven), inherits to cameras, and overrides cleanly;
    // values in (0, 1) and negative values still clamp to MIN_MASK_PROBE_INTERVAL_SECS (1s).
    const rootEventOnly = resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: 0}});
    assert.equal(rootEventOnly.probeIntervalMs, 0);
    const rootNegClamped = resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: -1}});
    assert.equal(rootNegClamped.probeIntervalMs, 1000);
    const rootHalfClamped = resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: 0.5}});
    assert.equal(rootHalfClamped.probeIntervalMs, 1000);
    const camInheritZero = resolveMaskTrackingConfig(
      {name: 'inherit_zero', privacy_masks: [{id: 'tv', target: 'tv'}]},
      {mask_tracking: rootEventOnly}
    );
    assert.equal(camInheritZero.probeIntervalMs, 0);
    const camOverrideZeroToNum = resolveMaskTrackingConfig(
      {name: 'override_num', mask_tracking: {probe_interval_secs: 15}, privacy_masks: [{id: 'tv', target: 'tv'}]},
      {mask_tracking: rootEventOnly}
    );
    assert.equal(camOverrideZeroToNum.probeIntervalMs, 15000);
    const camOverrideNumToZero = resolveMaskTrackingConfig(
      {name: 'override_zero', mask_tracking: {probe_interval_secs: 0}, privacy_masks: [{id: 'tv', target: 'tv'}]},
      {mask_tracking: {probe_interval_secs: 10}}
    );
    assert.equal(camOverrideNumToZero.probeIntervalMs, 0);
  });

  it('resolves frozen per-camera privacy_masks[] with inferred detectors, defaults, overrides, and approx_box', () => {
    // Verify: resolvePrivacyMasksConfig infers detector by target, applies default cover/confidence/frigate_mask/
    // search_scope/max_instances/padding/frigate_bottom_pad, freezes approx_box copies, and respects detector cascade.
    const emptyMasks = resolvePrivacyMasksConfig({serial: 'SN0000000610'}, {});
    assert.equal(Object.isFrozen(emptyMasks), true);
    assert.deepEqual(emptyMasks, []);

    const inputBox = [0.55, 0.15, 0.35, 0.35];
    const resolvedDefaults = resolvePrivacyMasksConfig(
      {
        name: 'nursery_cam',
        privacy_masks: [
          {id: ' living_tv ', target: ' TV '},
          {id: 'public_sidewalk', target: 'region', approx_box: inputBox},
        ],
      },
      {}
    );
    inputBox[0] = 0.01;

    assert.equal(Object.isFrozen(resolvedDefaults), true);
    assert.equal(resolvedDefaults.length, 2);
    assert.equal(Object.isFrozen(resolvedDefaults[0]), true);
    assert.deepEqual(resolvedDefaults[0], {
      id: 'living_tv',
      target: 'tv',
      detector: 'onnx',
      approxBox: null,
      polygon: null,
      searchScope: 'full_frame',
      minConfidence: 0.4,
      maxInstances: 1,
      cover: 'frost',
      frigateMask: 'none',
      padding: 0.04,
      frigateBottomPad: 0,
      maxAspectRatioDrift: 1.8,
      maxAreaRatioDrift: 2.8,
    });
    assert.equal(Object.isFrozen(resolvedDefaults[1]), true);
    assert.equal(Object.isFrozen(resolvedDefaults[1].approxBox), true);
    assert.deepEqual(resolvedDefaults[1], {
      id: 'public_sidewalk',
      target: 'region',
      detector: 'static',
      approxBox: [0.55, 0.15, 0.35, 0.35],
      polygon: null,
      searchScope: 'full_frame',
      minConfidence: 0.4,
      maxInstances: 1,
      cover: 'frost',
      frigateMask: 'none',
      padding: 0.04,
      frigateBottomPad: 0,
      maxAspectRatioDrift: 1.8,
      maxAreaRatioDrift: 2.8,
    });

    // Detector cascade (per-mask > per-camera mask_tracking > root mask_tracking > target-inferred) and overrides
    const resolvedRootTracking = resolveRootMaskTrackingConfig({mask_tracking: {detector: 'scene_shift'}});
    const cascaded = resolvePrivacyMasksConfig(
      {
        serial: 'SN0000000611',
        mask_tracking: {detector: 'static'},
        privacy_masks: [
          {
            id: 'tv_override',
            target: 'tv',
            detector: 'onnx',
            approx_box: [0.1, 0.2, 0.3, 0.4],
            search_scope: 'hint_region',
            min_confidence: 0.45,
            max_instances: 0,
            cover: 'pixelate',
            frigate_mask: 'both',
            padding: 0,
            frigate_bottom_pad: 0.05,
          },
          {
            id: 'window_cam_default',
            target: 'region',
            approx_box: [0.02, 0.08, 0.24, 0.3],
            cover: 'black',
            frigate_mask: 'objects',
          },
        ],
      },
      {mask_tracking: resolvedRootTracking}
    );
    assert.deepEqual(cascaded[0], {
      id: 'tv_override',
      target: 'tv',
      detector: 'onnx',
      approxBox: [0.1, 0.2, 0.3, 0.4],
      polygon: null,
      searchScope: 'hint_region',
      minConfidence: 0.45,
      maxInstances: 0,
      cover: 'pixelate',
      frigateMask: 'both',
      padding: 0,
      frigateBottomPad: 0.05,
      maxAspectRatioDrift: 1.8,
      maxAreaRatioDrift: 2.8,
    });
    assert.equal(cascaded[1].detector, 'static');
    assert.equal(cascaded[1].cover, 'black');
    assert.equal(cascaded[1].frigateMask, 'objects');

    const rootInherited = resolvePrivacyMasksConfig(
      {
        serial: 'SN0000000612',
        privacy_masks: [{id: 'neighbor_window', target: 'region', approx_box: [0, 0, 0.5, 0.5]}],
      },
      {mask_tracking: resolvedRootTracking}
    );
    assert.equal(rootInherited[0].detector, 'scene_shift');

    // Defensive non-contradiction and numeric clamping when resolver is invoked directly
    const clampedDirect = resolvePrivacyMasksConfig(
      {
        serial: 'SN0000000613',
        mask_tracking: {detector: 'onnx'},
        privacy_masks: [
          {
            id: 'clamped_region',
            target: 'region',
            approx_box: [0.1, 0.1, 0.2, 0.2],
            min_confidence: 2,
            max_instances: 99,
            padding: 1,
            frigate_bottom_pad: -0.5,
          },
          {
            id: 'hint_without_box',
            target: 'tv',
            search_scope: 'hint_region',
            min_confidence: 0.01,
            max_instances: -3,
            cover: 'none',
            frigate_mask: 'motion',
          },
        ],
      },
      {}
    );
    assert.equal(clampedDirect[0].detector, 'static');
    assert.equal(clampedDirect[0].minConfidence, 1);
    assert.equal(clampedDirect[0].maxInstances, 20);
    assert.equal(clampedDirect[0].padding, 0.5);
    assert.equal(clampedDirect[0].frigateBottomPad, 0);
    assert.equal(clampedDirect[1].searchScope, 'full_frame');
    assert.equal(clampedDirect[1].minConfidence, 0.05);
    assert.equal(clampedDirect[1].maxInstances, 0);
    assert.equal(clampedDirect[1].cover, 'none');
    assert.equal(clampedDirect[1].frigateMask, 'motion');

    assert.equal(resolvePrivacyMasksConfig({privacyMasks: resolvedDefaults}, {}), resolvedDefaults);
  });

  it('resolves frozen arbitrary N-point polygon and derives enclosing approxBox when approx_box is omitted', () => {
    // Verify: polygon is frozen per vertex, derives enclosing approxBox when omitted, preserves explicit approx_box,
    // and enables hint_region scope when polygon provides the bounding hint.
    const inputPoly = [
      [0.1, 0.2],
      [0.5, 0.1],
      [0.6, 0.5],
      [0.2, 0.6],
    ];
    const resolved = resolvePrivacyMasksConfig(
      {
        serial: 'SN0000000620',
        privacy_masks: [
          {
            id: 'poly_only',
            target: 'tv',
            search_scope: 'hint_region',
            polygon: inputPoly,
          },
          {
            id: 'poly_and_box',
            target: 'region',
            approx_box: [0.05, 0.05, 0.7, 0.7],
            polygon: [
              [0.1, 0.1],
              [0.4, 0.1],
              [0.4, 0.4],
            ],
          },
        ],
      },
      {}
    );

    assert.equal(resolved.length, 2);
    assert.equal(Object.isFrozen(resolved[0].polygon), true);
    assert.equal(Object.isFrozen(resolved[0].polygon?.[0]), true);
    inputPoly[0][0] = 0.99;
    assert.deepEqual(resolved[0].polygon, [
      [0.1, 0.2],
      [0.5, 0.1],
      [0.6, 0.5],
      [0.2, 0.6],
    ]);
    assert.ok(resolved[0].approxBox);
    assert.ok(Math.abs(resolved[0].approxBox[0] - 0.1) < 1e-6);
    assert.ok(Math.abs(resolved[0].approxBox[1] - 0.1) < 1e-6);
    assert.ok(Math.abs(resolved[0].approxBox[2] - 0.5) < 1e-6);
    assert.ok(Math.abs(resolved[0].approxBox[3] - 0.5) < 1e-6);
    assert.equal(resolved[0].searchScope, 'hint_region');

    assert.deepEqual(resolved[1].approxBox, [0.05, 0.05, 0.7, 0.7]);
    assert.equal(resolved[1].polygon?.length, 3);
  });

  it('resolves Layer 2 detector "http", fallback_detector inheritance, and region/http defensive fallback', () => {
    // Verify: root and per-camera mask_tracking resolve detector "http" and fallback_detector
    // ("none"|"onnx"|"scene_shift", default "none") with root -> camera inheritance, and privacy_masks
    // cascades "http" to semantic targets while defensively falling back region + "http" to "static".
    const rootHttp = resolveRootMaskTrackingConfig({
      mask_tracking: {
        detector: ' HTTP ',
        fallback_detector: ' ONNX ',
      },
    });
    assert.equal(Object.isFrozen(rootHttp), true);
    assert.equal(rootHttp.detector, 'http');
    assert.equal(rootHttp.fallbackDetector, 'onnx');

    const rootInvalidFallback = resolveRootMaskTrackingConfig({
      mask_tracking: {
        detector: 'http',
        fallback_detector: 'hybrid',
      },
    });
    assert.equal(rootInvalidFallback.detector, 'http');
    assert.equal(rootInvalidFallback.fallbackDetector, 'none');

    // Camera inherits root detector="http" and fallback_detector="onnx"
    const inheritedTracking = resolveMaskTrackingConfig(
      {
        name: 'playroom_cam',
        privacy_masks: [{id: 'wall_tv', target: 'television screen'}],
      },
      {mask_tracking: rootHttp}
    );
    assert.equal(inheritedTracking.enabled, true);
    assert.equal(inheritedTracking.detector, 'http');
    assert.equal(inheritedTracking.fallbackDetector, 'onnx');

    // Per-camera fallback_detector overrides root (including resetting back to "none" or "scene_shift")
    const overrideShift = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000630',
        mask_tracking: {fallback_detector: 'scene_shift'},
        privacy_masks: [{id: 'wall_tv', target: 'tv'}],
      },
      {mask_tracking: rootHttp}
    );
    assert.equal(overrideShift.detector, 'http');
    assert.equal(overrideShift.fallbackDetector, 'scene_shift');

    const overrideNone = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000631',
        mask_tracking: {fallback_detector: 'none'},
        privacy_masks: [{id: 'wall_tv', target: 'tv'}],
      },
      {mask_tracking: rootHttp}
    );
    assert.equal(overrideNone.fallbackDetector, 'none');

    const invalidCamFallback = resolveMaskTrackingConfig(
      {
        serial: 'SN0000000632',
        mask_tracking: {fallback_detector: 'http'},
        privacy_masks: [{id: 'wall_tv', target: 'tv'}],
      },
      {mask_tracking: rootHttp}
    );
    assert.equal(invalidCamFallback.fallbackDetector, 'onnx');

    // Privacy mask detector cascade and defensive region + "http" fallback to "static"
    const cascadedMasks = resolvePrivacyMasksConfig(
      {
        name: 'playroom_cam',
        privacy_masks: [
          {id: 'wall_tv', target: 'television screen'},
          {id: 'hallway_mirror', target: 'wall mirror', detector: 'http'},
          {id: 'onnx_override', target: 'tv', detector: 'onnx'},
          {id: 'region_inherited_http', target: 'region', approx_box: [0.05, 0.1, 0.2, 0.3]},
          {id: 'region_explicit_http', target: 'region', detector: 'http', approx_box: [0.1, 0.1, 0.2, 0.2]},
          {id: 'region_shift', target: 'region', detector: 'scene_shift', approx_box: [0.2, 0.2, 0.2, 0.2]},
        ],
      },
      {mask_tracking: rootHttp}
    );
    assert.equal(cascadedMasks[0].detector, 'http');
    assert.equal(cascadedMasks[0].target, 'television screen');
    assert.equal(cascadedMasks[1].detector, 'http');
    assert.equal(cascadedMasks[2].detector, 'onnx');
    assert.equal(cascadedMasks[3].detector, 'static');
    assert.equal(cascadedMasks[4].detector, 'static');
    assert.equal(cascadedMasks[5].detector, 'scene_shift');

    const camHttpMasks = resolvePrivacyMasksConfig(
      {
        serial: 'SN0000000633',
        mask_tracking: {detector: 'http'},
        privacy_masks: [
          {id: 'bedroom_window', target: 'bedroom window'},
          {id: 'cam_region_http', target: 'region', approx_box: [0.1, 0.2, 0.3, 0.4]},
        ],
      },
      {}
    );
    assert.equal(camHttpMasks[0].detector, 'http');
    assert.equal(camHttpMasks[1].detector, 'static');
  });

  it('logs opt-in Layer 2 ignored-option warnings without leaking secrets and stays silent by default', () => {
    // Verify: BRIDGE_MASK_DETECTOR_* env vars and root/per-camera mask_tracking.fallback_detector emit exact
    // ignored-option warnings without leaking token/URL values when unused or missing BRIDGE_MASK_DETECTOR_URL,
    // while default, Layer 1, and active Layer 2 configurations emit zero warnings.
    const {warnIgnoredTopLevelOptions} = require('../../../../src/infra/config/resolvers');
    /** @param {() => void} fn @returns {Array<{scope: string, msg: string}>} */
    const collectWarns = (fn) => {
      /** @type {Array<{scope: string, msg: string}>} */
      const out = [];
      const origWarn = log.warn;
      log.warn = (scope, ...args) => out.push({scope: String(scope), msg: args.join(' ')});
      try {
        fn();
      } finally {
        log.warn = origWarn;
      }
      return out;
    };

    // 1. Default setup, pure Layer 1 setup, explicit fallback_detector="none", and whitespace-only env emit 0 warnings
    const baseEnv = {BRIDGE_CACHE_DIR: TEST_CACHE_DIR};
    const eufyEnv = {...baseEnv, BRIDGE_EUFY_ADAPTER: 'eufy-ws'};
    const silentWarns = collectWarns(() => {
      new BridgeConfigBuilder({cameras: [{serial: 'SN0000000701', name: 'plain_cam'}]}, eufyEnv).build();
      new BridgeConfigBuilder(
        {
          mask_tracking: {detector: 'onnx', fallback_detector: 'none'},
          cameras: [
            {
              name: 'layer1_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/layer1',
              mask_tracking: {fallback_detector: 'none'},
              privacy_masks: [{id: 'living_tv', target: 'tv'}],
            },
          ],
        },
        {
          ...baseEnv,
          BRIDGE_MASK_DETECTOR_URL: '   ',
          BRIDGE_MASK_DETECTOR_MODEL: '  ',
          BRIDGE_MASK_DETECTOR_TOKEN: ' ',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '',
        }
      ).build();
      new BridgeConfigBuilder(
        {
          mask_tracking: {detector: 'http', fallback_detector: 'onnx'},
          cameras: [
            {
              name: 'active_http_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/active_http',
              mask_tracking: {fallback_detector: 'scene_shift'},
              privacy_masks: [{id: 'wall_tv', target: 'television screen'}],
            },
          ],
        },
        {
          ...baseEnv,
          BRIDGE_MASK_DETECTOR_URL: 'http://127.0.0.1:11434/v1',
          BRIDGE_MASK_DETECTOR_MODEL: 'qwen3-vl:8b',
          BRIDGE_MASK_DETECTOR_TOKEN: 'active-secret-token',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '15000',
        }
      ).build();
    });
    assert.deepEqual(silentWarns, []);

    // 2. Top-level BRIDGE_MASK_DETECTOR_* env vars ignored when no camera has enabled detector="http"
    //    (covers plain, disabled enabled=false, and region+http falling back to static) without leaking secret values
    const unusedEnvWarns = collectWarns(() => {
      warnIgnoredTopLevelOptions(
        {
          cameras: [
            {serial: 'SN0000000702', name: 'plain_cam'},
            {
              name: 'disabled_http_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/disabled',
              mask_tracking: {enabled: false, detector: 'http'},
              privacy_masks: [{id: 'tv', target: 'tv'}],
            },
            {
              name: 'region_only_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/region_only',
              mask_tracking: {detector: 'http'},
              privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
            },
          ],
        },
        '',
        {
          BRIDGE_MASK_DETECTOR_URL: 'https://det_user:secret_url_pass@detector.example:8090/detect',
          BRIDGE_MASK_DETECTOR_MODEL: 'qwen3-vl:8b',
          BRIDGE_MASK_DETECTOR_TOKEN: 'raw-layer2-secret-token',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '12000',
        }
      );
    });
    assert.deepEqual(unusedEnvWarns, [
      {
        scope: 'bridge',
        msg:
          'ignoring BRIDGE_MASK_DETECTOR_URL, BRIDGE_MASK_DETECTOR_MODEL, ' +
          'BRIDGE_MASK_DETECTOR_TOKEN, BRIDGE_MASK_DETECTOR_TIMEOUT_MS because no camera uses detector="http"',
      },
    ]);
    for (const leaked of ['secret_url_pass', 'det_user', 'detector.example', 'raw-layer2-secret-token', 'qwen3-vl']) {
      assert.equal(unusedEnvWarns[0].msg.includes(leaked), false, 'Warning must not leak ' + leaked);
    }

    const subsetEnvWarns = collectWarns(() => {
      warnIgnoredTopLevelOptions({cameras: [{serial: 'SN0000000703', name: 'plain_subset'}]}, '', {
        BRIDGE_MASK_DETECTOR_TOKEN: 'another-secret-token',
        BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '9000',
      });
    });
    assert.deepEqual(subsetEnvWarns, [
      {
        scope: 'bridge',
        msg:
          'ignoring BRIDGE_MASK_DETECTOR_TOKEN, BRIDGE_MASK_DETECTOR_TIMEOUT_MS ' +
          'because no camera uses detector="http"',
      },
    ]);
    assert.equal(subsetEnvWarns[0].msg.includes('another-secret-token'), false);

    // 3. Dependent BRIDGE_MASK_DETECTOR_* env vars ignored when an HTTP camera is enabled but URL is unset
    const missingUrlEnvWarns = collectWarns(() => {
      warnIgnoredTopLevelOptions(
        {
          cameras: [
            {
              name: 'http_no_url_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/http_no_url',
              privacy_masks: [{id: 'wall_tv', target: 'television screen', detector: 'http'}],
            },
          ],
        },
        '',
        {
          BRIDGE_MASK_DETECTOR_MODEL: 'qwen3-vl:8b',
          BRIDGE_MASK_DETECTOR_TOKEN: 'orphan-secret-token',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '15000',
        }
      );
    });
    assert.deepEqual(missingUrlEnvWarns, [
      {
        scope: 'bridge',
        msg:
          'ignoring BRIDGE_MASK_DETECTOR_MODEL, BRIDGE_MASK_DETECTOR_TOKEN, ' +
          'BRIDGE_MASK_DETECTOR_TIMEOUT_MS because BRIDGE_MASK_DETECTOR_URL is not set',
      },
    ]);
    assert.equal(missingUrlEnvWarns[0].msg.includes('orphan-secret-token'), false);
    assert.equal(missingUrlEnvWarns[0].msg.includes('qwen3-vl'), false);

    // Active HTTP camera with no env vars emits zero top-level ignored-option warnings
    const activeHttpNoEnvWarns = collectWarns(() => {
      warnIgnoredTopLevelOptions(
        {
          cameras: [
            {
              name: 'http_bare_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/http_bare',
              mask_tracking: {detector: 'http'},
              privacy_masks: [{id: 'tv', target: 'tv'}],
            },
          ],
        },
        '',
        {}
      );
    });
    assert.deepEqual(activeHttpNoEnvWarns, []);

    // 4. Root mask_tracking.fallback_detector ignored when no camera has enabled detector="http"
    const rootFallbackWarns = collectWarns(() => {
      new BridgeConfigBuilder(
        {
          mask_tracking: {fallback_detector: 'onnx'},
          cameras: [
            {
              name: 'onnx_only_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/onnx_only',
              privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx'}],
            },
          ],
        },
        baseEnv
      ).build();
      new BridgeConfigBuilder(
        {
          mask_tracking: {enabled: false, detector: 'http', fallback_detector: 'scene_shift'},
          cameras: [
            {
              name: 'root_disabled_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/root_disabled',
              privacy_masks: [{id: 'tv', target: 'tv'}],
            },
          ],
        },
        baseEnv
      ).build();
    });
    assert.deepEqual(rootFallbackWarns, [
      {
        scope: 'bridge',
        msg: 'ignoring mask_tracking.fallback_detector="onnx" because no camera uses detector="http"',
      },
      {
        scope: 'bridge',
        msg: 'ignoring mask_tracking.fallback_detector="scene_shift" because no camera uses detector="http"',
      },
    ]);

    // Camera overriding root enabled=false with enabled=true + detector="http" satisfies root fallback_detector
    const rootOverrideActiveWarns = collectWarns(() => {
      new BridgeConfigBuilder(
        {
          mask_tracking: {enabled: false, detector: 'http', fallback_detector: 'onnx'},
          cameras: [
            {
              name: 're_enabled_http_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/re_enabled',
              mask_tracking: {enabled: true},
              privacy_masks: [{id: 'tv', target: 'tv'}],
            },
          ],
        },
        {...baseEnv, BRIDGE_MASK_DETECTOR_URL: 'http://127.0.0.1:8090/detect'}
      ).build();
    });
    assert.deepEqual(rootOverrideActiveWarns, []);

    // 5. Per-camera mask_tracking.fallback_detector ignored when camera has no enabled detector="http" mask
    const camFallbackWarns = collectWarns(() => {
      resolveCameraConfig({
        serial: 'SN0000000704',
        name: 'no_masks_fallback',
        mask_tracking: {fallback_detector: 'onnx'},
      });
      resolveCameraConfig({
        name: 'direct_onnx_fallback',
        rtsp_url: 'rtsp://127.0.0.1:8554/direct_onnx',
        mask_tracking: {fallback_detector: 'scene_shift'},
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx'}],
      });
      resolveCameraConfig({
        name: 'disabled_http_fallback',
        rtsp_url: 'rtsp://127.0.0.1:8554/disabled_http',
        mask_tracking: {enabled: false, detector: 'http', fallback_detector: 'onnx'},
        privacy_masks: [{id: 'tv', target: 'tv'}],
      });
      resolveCameraConfig(
        {
          name: 'per_mask_http_ok',
          rtsp_url: 'rtsp://127.0.0.1:8554/per_mask_http',
          mask_tracking: {fallback_detector: 'onnx'},
          privacy_masks: [{id: 'mirror', target: 'wall mirror', detector: 'http'}],
        },
        {}
      );
      resolveCameraConfig(
        {
          name: 'inherited_http_ok',
          rtsp_url: 'rtsp://127.0.0.1:8554/inherited_http',
          mask_tracking: {fallback_detector: 'scene_shift'},
          privacy_masks: [{id: 'tv', target: 'television screen'}],
        },
        {mask_tracking: {detector: 'http'}}
      );
    });
    assert.deepEqual(camFallbackWarns, [
      {
        scope: 'no_masks_fallback',
        msg: 'ignoring mask_tracking.fallback_detector="onnx" because camera does not use detector="http"',
      },
      {
        scope: 'direct_onnx_fallback',
        msg: 'ignoring mask_tracking.fallback_detector="scene_shift" because camera does not use detector="http"',
      },
      {
        scope: 'disabled_http_fallback',
        msg: 'ignoring mask_tracking.fallback_detector="onnx" because camera does not use detector="http"',
      },
    ]);
  });
});
