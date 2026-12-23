// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Locked 1:1 acceptance test for `AT-19`: YAML Config Validation, Env Endpoints, Direct `rtsp_url` Resolution,
 * Clamping, Warnings & `/api/config` (docs/acceptance/AT-19.md).
 * Never weaken or delete this test without an explicit user update to docs/acceptance/AT-19.md.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR: testTmpDir} = require('../helpers/test-env');
const {createScenarioDriver} = require('./helpers/scenario-driver');
const {
  validateConfig,
  loadConfigFile,
  resolveServiceEndpoints,
  resolveCameraMode,
  resolveFrameRates,
  resolveCameraTimers,
  resolveTelemetryConfig,
  resolveHardwareRecordingConfig,
  resolveCameraConfig,
  BridgeConfigBuilder,
} = require('../../src/infra/config');
const {log} = require('../../src/infra/logger');
const {Camera} = require('../../src/domain/camera');
const {StatusCard} = require('../../src/domain/status-card');
const {buildConfigPayload} = require('../../src/api/http-server');

describe('Locked Acceptance Criterion AT-19 (docs/acceptance/AT-19.md)', () => {
  it(
    'AT-19: Enforces YAML config validation (rejecting legacy power/quality keys), env endpoints, direct rtsp_url ' +
      'resolution, defensive clamping, ignored-option warnings, and null-filtered /api/config',
    async (t) => {
      // Verify 1: YAML config validation (no legacy/env-only keys), single-pass error reporting, and env endpoints
      /** @type {{ cameras: Array<Record<string, unknown>> }} */
      const minimalCfg = {
        cameras: [{serial: 'T8161T0000000034'}],
      };
      assert.doesNotThrow(() => validateConfig(minimalCfg));
      assert.equal(minimalCfg.cameras[0].name, 'T8161T0000000034');

      assert.throws(
        () =>
          validateConfig({
            frigate_url: 'http://frigate:5000',
            eufy_ws: 'ws://eufy:3000',
            hwaccel: 'vaapi',
            sync_power: true,
            enforce_streaming_quality: true,
            power_mode: 'invalid_profile',
            streaming_quality: 'super_ultra',
            bogus_top: true,
            cameras: [
              {
                serial: 'T8161T0000000035',
                rtsp_url: 'http://bad-scheme/live',
                power_working_mode: 2,
                bogus_cam: 1,
              },
            ],
          }),
        (err) =>
          err instanceof Error &&
          err.message.includes('unknown key "frigate_url"') &&
          err.message.includes('unknown key "eufy_ws"') &&
          err.message.includes('unknown key "hwaccel"') &&
          err.message.includes('unknown key "sync_power"') &&
          err.message.includes('unknown key "enforce_streaming_quality"') &&
          err.message.includes('"power_mode"') &&
          err.message.includes('"streaming_quality"') &&
          err.message.includes('unknown key "bogus_top"') &&
          err.message.includes('cameras[0] "rtsp_url" must start with rtsp:// or rtsps://') &&
          err.message.includes('unknown camera key "cameras[0].power_working_mode"') &&
          err.message.includes('unknown camera key "cameras[0].bogus_cam"')
      );

      // Verify 1b: YAML file loading + ${ENV_VAR} expansion + hybrid env endpoint resolution
      const yamlDir = fs.mkdtempSync(path.join(testTmpDir, 'at19-yaml-'));
      const yamlPath = path.join(yamlDir, 'config.yaml');
      try {
        fs.writeFileSync(
          yamlPath,
          [
            '# yaml-language-server: $schema=https://example.invalid/config.schema.json',
            '# Comment line',
            'width: 1280',
            'cameras:',
            '  - name: nursery_cam',
            '    mode: rtsp',
            '    rtsp_url: rtsp://${CAM_USER}:${CAM_PASS:-fallback}@127.0.0.1:8554/nursery',
          ].join('\n'),
          'utf8'
        );
        const loadedYaml = loadConfigFile(yamlPath, {CAM_USER: 'viewer'});
        const loadedCameras = /** @type {Array<Record<string, unknown>>} */ (loadedYaml.cameras);
        assert.equal(loadedYaml.width, 1280);
        assert.equal(loadedCameras[0].rtsp_url, 'rtsp://viewer:fallback@127.0.0.1:8554/nursery');
      } finally {
        fs.rmSync(yamlDir, {recursive: true, force: true});
      }

      const defaultEndpoints = resolveServiceEndpoints({});
      assert.equal(defaultEndpoints.eufy_adapter, null);
      assert.equal(defaultEndpoints.eufy_security_ws_url, '');
      assert.equal(defaultEndpoints.eufy_sdk_url, '');
      assert.equal(defaultEndpoints.frigate_url, 'http://frigate:5000');
      assert.equal(defaultEndpoints.go2rtc_url, 'http://frigate:1984');
      assert.equal(defaultEndpoints.rtsp_publish_url, 'rtsp://frigate:8554/{name}');
      assert.equal(defaultEndpoints.ha_webhook_url, '');

      const customEndpoints = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        EUFY_WS_HOST: 'eufy.example.com',
        EUFY_WS_PORT: '3100',
        EUFY_SDK_PORT: 'bad',
        FRIGATE_URL: 'https://nvr.example.com:8971/api/',
        GO2RTC_HOST: 'rtc.example.com',
        GO2RTC_API_PORT: '1985',
        GO2RTC_RTSP_PORT: '8555',
        GO2RTC_RTSP_USER: 'pub',
        GO2RTC_RTSP_PASSWORD: 's@cret',
        HA_WEBHOOK_URL: 'http://ha:8123/api/webhook/hook1',
      });
      assert.equal(customEndpoints.eufy_adapter, 'eufy-ws');
      assert.equal(customEndpoints.eufy_security_ws_url, 'ws://eufy.example.com:3100');
      assert.equal(customEndpoints.eufy_sdk_url, '');
      assert.equal(customEndpoints.frigate_url, 'https://nvr.example.com:8971');
      assert.equal(customEndpoints.go2rtc_url, 'http://rtc.example.com:1985');
      assert.equal(customEndpoints.rtsp_publish_url, 'rtsp://pub:s%40cret@rtc.example.com:8555/{name}');
      assert.equal(customEndpoints.ha_webhook_url, 'http://ha:8123/api/webhook/hook1');

      const sdkDefaultEndpoints = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-sdk',
        EUFY_WS_PORT: 'bad',
      });
      assert.equal(sdkDefaultEndpoints.eufy_adapter, 'eufy-sdk');
      assert.equal(sdkDefaultEndpoints.eufy_security_ws_url, '');
      assert.equal(sdkDefaultEndpoints.eufy_sdk_url, 'ws://ha-eufy-sdk-bridge:3000/ws');

      const sdkCustomEndpoints = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-sdk',
        EUFY_SDK_URL: 'wss://sdk.example.com:3443/ws/',
      });
      assert.equal(sdkCustomEndpoints.eufy_sdk_url, 'wss://sdk.example.com:3443/ws');

      // Verify 2: 5 camera modes, identity/title defaults, and direct rtsp_url isolation
      for (const mode of ['auto', 'rtsp', 'p2p', 'backfill', 'custom']) {
        assert.equal(resolveCameraMode({mode}), mode);
      }
      assert.equal(resolveCameraMode({mode: 'rtsp_direct'}), 'auto');
      assert.equal(resolveCameraMode({rtsp_url: 'rtsp://127.0.0.1:8554/nursery'}), 'rtsp');
      assert.equal(resolveCameraMode({mode: 'auto', rtsp_url: 'rtsps://127.0.0.1:8555/nursery'}), 'rtsp');
      const directOnlyCfg = {
        cameras: [{name: 'nursery_cam', rtsp_url: 'rtsp://admin:secret@127.0.0.1:8554/nursery'}],
      };
      assert.doesNotThrow(() => validateConfig(directOnlyCfg));
      for (const incompatibleMode of ['p2p', 'backfill', 'custom']) {
        assert.throws(
          () =>
            validateConfig({
              cameras: [
                {serial: 'T8161T0000000035', mode: incompatibleMode, rtsp_url: 'rtsp://127.0.0.1:8554/nursery'},
              ],
            }),
          new RegExp('cannot combine "rtsp_url" with mode "' + incompatibleMode + '"')
        );
      }

      const serialOnlyEufyCam = new Camera({serial: 'T8161T0000000036'});
      const directMinimalResolved = resolveCameraConfig({
        name: 'nursery_cam',
        rtsp_url: 'rtsp://admin:secret@127.0.0.1:8554/nursery',
        card_theme: 'minimal',
      });
      const directMinimalCam = new Camera(directMinimalResolved);
      const directMinimalTelCfg = resolveTelemetryConfig(directMinimalResolved);
      const directMinimalCard = new StatusCard(directMinimalResolved);
      const forcedBackfillCam = new Camera({
        serial: 'T8214T0000000037',
        mode: 'backfill',
        backfill_enabled: false,
        card_theme: 'none',
        sleep_screen: 'slate',
      });

      const driver = await createScenarioDriver(t, [serialOnlyEufyCam, directMinimalCam, forcedBackfillCam], {
        now: 100000,
      });

      assert.equal(serialOnlyEufyCam.getName(), 'T8161T0000000036');
      assert.equal(serialOnlyEufyCam.toConfigSummary().title, 'T8161T0000000036');
      await driver.givenDeviceProperties(serialOnlyEufyCam, {name: 'Back Patio'}, false);
      assert.equal(serialOnlyEufyCam.toConfigSummary().title, 'Back Patio');

      assert.equal(directMinimalCam.getConfiguredMode(), 'rtsp');
      assert.equal(directMinimalCam.getSerial(), 'nursery_cam');
      assert.equal(directMinimalCam.hasBackfillDownloadsEnabled(), false);
      assert.equal(directMinimalCam.requiresStartupSnapshot(), false);
      assert.equal(directMinimalCam.hasPowerConservationEnabled(), false);
      assert.equal(directMinimalTelCfg.enabled, false);
      assert.equal(directMinimalTelCfg.battery, false);
      assert.equal(directMinimalTelCfg.powerSource, false);
      assert.equal(directMinimalTelCfg.wifi, false);
      assert.equal(directMinimalTelCfg.rssi, false);
      assert.deepEqual(directMinimalCard.getBounds(), {boxX: 24, boxY: 684, boxW: 26, boxH: 12});

      // Verify 3: Defensive clamping (FPS, timers, backfill_enabled in "backfill", and custom clip length >= hold_secs
      // without silently promoting power_mode="battery" to 2)
      const rates = resolveFrameRates({live_fps: 10, idle_fps: 20});
      assert.equal(rates.idleFps, 10);
      const clampedTimers = resolveCameraTimers({
        serial: 'T8161T0000000034',
        mode: 'custom',
        hold_secs: 60,
        stream_max_secs: 20,
        view_linger_secs: 30,
        view_max_secs: 10,
        low_battery_hold_secs: 90,
        low_battery_threshold: 20,
        critical_battery_threshold: 25,
      });
      assert.equal(clampedTimers.maxMs, 60000);
      assert.equal(clampedTimers.viewMaxMs, 30000);
      assert.equal(clampedTimers.lowBatHoldMs, 60000);
      assert.equal(clampedTimers.lowBatThreshold, 20);
      assert.equal(clampedTimers.criticalBatThreshold, 19);
      const clampedHw = resolveHardwareRecordingConfig(
        {
          serial: 'T8161T0000000034',
          mode: 'custom',
          power_mode: 'custom',
          hold_secs: 60,
          end_early: false,
          recording_clip_length: 20,
        },
        clampedTimers
      );
      assert.equal(clampedHw.powerWorkingMode, 2);
      assert.equal(clampedHw.recordingClipLength, 60);
      const unpromotedBatHw = resolveHardwareRecordingConfig({
        serial: 'T8161T0000000038',
        mode: 'rtsp',
        power_mode: 'battery',
        hold_secs: 60,
      });
      assert.equal(unpromotedBatHw.powerWorkingMode, 0, 'power_mode="battery" must never silently promote to 2');

      assert.equal(forcedBackfillCam.hasBackfillDownloadsEnabled(), true);

      // Verify 4: Ignored-option startup warnings and null-filtered GET /api/config with credential masking
      const directCfgPayload = buildConfigPayload([directMinimalCam]);
      assert.equal(directCfgPayload.use_rtsp, null);
      assert.equal(directCfgPayload.power_mode, null);
      assert.equal(directCfgPayload.streaming_quality, null);
      assert.equal(directCfgPayload.telemetry_poll_secs, null);
      assert.equal(directCfgPayload.cameras[0].serial, null);
      assert.equal(directCfgPayload.cameras[0].mode, 'rtsp');
      assert.equal(directCfgPayload.cameras[0].rtsp_url, 'rtsp://***@127.0.0.1:8554/nursery');
      assert.equal(directCfgPayload.cameras[0].hold_secs, null);
      assert.equal(directCfgPayload.cameras[0].power_mode, null);
      assert.equal(directCfgPayload.cameras[0].streaming_quality, null);
      assert.equal(directCfgPayload.cameras[0].telemetry, null);

      const mixedCfgPayload = buildConfigPayload([forcedBackfillCam]);
      assert.equal(mixedCfgPayload.use_rtsp, true);
      assert.equal(mixedCfgPayload.power_mode, 'keep');
      assert.equal(mixedCfgPayload.streaming_quality, 'keep');
      assert.equal(mixedCfgPayload.card_show_on_live, null);
      assert.equal(mixedCfgPayload.cameras[0].hold_secs, 20);
      assert.equal(mixedCfgPayload.cameras[0].end_early, true);
      assert.equal(mixedCfgPayload.cameras[0].power_mode, 'keep');
      assert.equal(mixedCfgPayload.cameras[0].streaming_quality, 'keep');
      assert.equal(mixedCfgPayload.cameras[0].idle_timeout_secs, null);
      assert.equal(mixedCfgPayload.cameras[0].recording_clip_length, null);
      assert.equal(mixedCfgPayload.cameras[0].card_position, null);
      assert.equal(mixedCfgPayload.cameras[0].card_show_on_live, null);
      assert.equal(mixedCfgPayload.cameras[0].startup_snapshot, null);
      assert.equal(mixedCfgPayload.cameras[0].telemetry, null);

      /** @type {Array<{ scope: string, msg: string }>} */
      const capturedWarnings = [];
      const origWarn = log.warn;
      log.warn = (scope, ...args) => {
        capturedWarnings.push({scope: String(scope), msg: args.join(' ')});
      };
      try {
        const defaultEufyBuilt = new BridgeConfigBuilder(
          {cameras: [{serial: 'T8161T0000000039', name: 'default_adapter_cam', mode: 'rtsp'}]},
          {}
        ).build();
        assert.equal(defaultEufyBuilt.eufy_adapter, 'eufy-ws');
        assert.equal(defaultEufyBuilt.eufy_security_ws_url, 'ws://eufy-security-ws:3000');
        assert.equal(defaultEufyBuilt.eufy_sdk_url, '');
        assert.throws(
          () =>
            new BridgeConfigBuilder(
              {cameras: [{serial: 'T8161T0000000039', name: 'missing_sdk_adapter_cam', mode: 'rtsp'}]},
              {EUFY_SDK_HOST: 'ha-eufy-sdk-bridge'}
            ).withEndpoints(),
          /BRIDGE_EUFY_ADAPTER.*eufy-sdk.*EUFY_SDK_HOST/
        );
        const directBuilt = new BridgeConfigBuilder(
          {
            hold_secs: 45,
            cameras: [
              {
                name: 'nursery_cam',
                mode: 'rtsp',
                rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
                hold_secs: 60,
                stream_max_secs: 300,
                power_mode: 'battery',
                streaming_quality: 'medium',
                telemetry: {battery: true},
              },
            ],
          },
          {
            BRIDGE_HWACCEL: 'nvenc',
            BRIDGE_HWACCEL_DEVICE: '/dev/dri/renderD128',
            EUFY_WS_HOST: 'stale-ws',
            EUFY_SDK_HOST: 'stale-sdk',
          }
        ).build();
        assert.equal(directBuilt.eufy_adapter, null);
        new BridgeConfigBuilder(
          {
            cameras: [
              {
                serial: 'T8161T0000000039',
                name: 'non_custom_cam',
                mode: 'rtsp',
                power_mode: 'custom',
                streaming_quality: 7,
                recording_clip_length: 30,
              },
            ],
          },
          {BRIDGE_EUFY_ADAPTER: 'eufy-sdk', EUFY_WS_HOST: 'inactive-ws'}
        ).build();
      } finally {
        log.warn = origWarn;
      }
      assert.equal(
        capturedWarnings.some((w) => w.scope === 'bridge' && w.msg.includes('EUFY_WS_HOST')),
        true,
        'AT-19: Must warn when inactive Eufy adapter env vars are set'
      );
      assert.equal(
        capturedWarnings.some((w) => w.scope === 'bridge' && w.msg.includes('BRIDGE_HWACCEL_DEVICE')),
        true,
        'AT-19: Must warn when BRIDGE_HWACCEL_DEVICE is specified with non-device hwaccel'
      );
      assert.equal(
        capturedWarnings.some((w) => w.scope === 'bridge' && w.msg.includes('hold_secs') && w.msg.includes('rtsp_url')),
        true,
        'AT-19: Must warn when top-level Eufy/timeout options are specified while all cameras specify rtsp_url'
      );
      assert.equal(
        capturedWarnings.some(
          (w) =>
            w.scope === 'nursery_cam' &&
            w.msg.includes('hold_secs') &&
            w.msg.includes('stream_max_secs') &&
            w.msg.includes('power_mode') &&
            w.msg.includes('streaming_quality') &&
            w.msg.includes('telemetry')
        ),
        true,
        'AT-19: Must warn when per-camera timeout/Eufy/telemetry options are ignored on a direct rtsp_url camera'
      );
      assert.equal(
        capturedWarnings.some(
          (w) =>
            w.scope === 'non_custom_cam' && w.msg.includes('power_mode="custom"') && w.msg.includes('mode="custom"')
        ),
        true,
        'AT-19: Must warn when power_mode="custom" is specified outside camera mode="custom"'
      );
    }
  );
});
