// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the frozen cfg singleton, unified public re-exports, source syntax compilation, and .tmp/
 * isolation (src/infra/config/index.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../../helpers/test-env');
const {
  clampNum,
  MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS,
  MASK_IR_MODES,
  MASK_COVERS,
  MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES,
  MASK_DEBUG_OVERLAYS,
  MASK_DEBUG_COLORS,
} = require('../../../../src/infra/config/constants');
const {CameraConfig, resolveCameraCapabilities} = require('../../../../src/infra/config/camera-config');
const {
  PTZ_ENABLED_AUTO,
  DEFAULT_PTZ_CONFIG,
  DISABLED_DIRECT_PTZ_CONFIG,
  resolveRootPtzConfig,
  resolvePtzConfig,
} = require('../../../../src/infra/config/ptz-config');
const {resolveBuildInfo, resolveServiceEndpoints, expandConfigEnvVars} = require('../../../../src/infra/config/env');
const {validateConfig} = require('../../../../src/infra/config/validation');
const {
  resolveRootMaskTrackingConfig,
  resolveMaskTrackingConfig,
  resolvePrivacyMasksConfig,
} = require('../../../../src/infra/config/resolvers');
const {BridgeConfigBuilder, resolveCameraConfig} = require('../../../../src/infra/config/builder');
const configIndex = require('../../../../src/infra/config');
const configRoot = require('../../../../src/infra/config');
const {
  CACHE_DIR,
  MASK_MODEL_PATH,
  MASK_DETECTOR_URL,
  MASK_DETECTOR_TOKEN,
  MASK_DETECTOR_TIMEOUT_MS,
  MASK_DETECTORS: ROOT_MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS: ROOT_MASK_FALLBACK_DETECTORS,
  MASK_IR_MODES: ROOT_MASK_IR_MODES,
  MASK_COVERS: ROOT_MASK_COVERS,
  MASK_FRIGATE_MODES: ROOT_MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES: ROOT_MASK_SEARCH_SCOPES,
  MASK_DEBUG_OVERLAYS: ROOT_MASK_DEBUG_OVERLAYS,
  MASK_DEBUG_COLORS: ROOT_MASK_DEBUG_COLORS,
  resolveConfigFilePath,
  resolveRootMaskTrackingConfig: rootResolveRootMaskTrackingConfig,
  resolveMaskTrackingConfig: rootResolveMaskTrackingConfig,
  resolvePrivacyMasksConfig: rootResolvePrivacyMasksConfig,
} = require('../../../../src/infra/config');

describe('Configuration Entry Point & Workspace Isolation (src/infra/config/index.js)', () => {
  it('compiles all JavaScript modules in src/ without syntax errors', () => {
    // Verify: compiles all JavaScript modules in src/ without syntax errors.
    /** @param {string} dir */
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.js')) {
          assert.doesNotThrow(
            () => new vm.Script(fs.readFileSync(full, 'utf8'), {filename: full}),
            'Syntax check failed for ' + full
          );
        }
      }
    };
    walk(path.join(REPO_ROOT, 'src'));
  });

  it('confines test temporary and cache directories to project-local .tmp/ instead of external OS temp folders', () => {
    // Verify: test execution resolves CACHE_DIR inside <repo>/.tmp instead of external OS temp folders.
    const projectTmpRoot = path.join(REPO_ROOT, '.tmp');
    assert.ok(
      CACHE_DIR === projectTmpRoot || CACHE_DIR.startsWith(projectTmpRoot + path.sep),
      'Test CACHE_DIR must resolve inside project-local .tmp/ (got ' + CACHE_DIR + ')'
    );
  });

  it(
    'resolves hybrid environment service endpoints ' + '(default derivation, host/port, RTSP auth, and URL overrides)',
    () => {
      // Verify default host/port derivation, go2rtc host inheritance, RTSP credential encoding, and URL overrides
      const defaults = resolveServiceEndpoints({});
      assert.equal(defaults.eufy_adapter, null);
      assert.equal(defaults.eufy_security_ws_url, '');
      assert.equal(defaults.eufy_sdk_url, '');
      assert.equal(defaults.frigate_url, 'http://frigate:5000');
      assert.equal(defaults.go2rtc_url, 'http://frigate:1984');
      assert.equal(defaults.rtsp_publish_url, 'rtsp://frigate:8554/{name}');
      assert.equal(defaults.ha_webhook_url, '');

      const requiredDefaults = resolveServiceEndpoints({}, {requireEufyAdapter: true});
      assert.equal(requiredDefaults.eufy_adapter, 'eufy-ws');
      assert.equal(requiredDefaults.eufy_security_ws_url, 'ws://eufy-security-ws:3000');
      assert.equal(requiredDefaults.eufy_sdk_url, '');

      const splitHostPort = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        EUFY_WS_HOST: 'eufy-ws.internal',
        EUFY_WS_PORT: '3100',
        EUFY_SDK_PORT: 'not-a-port',
        FRIGATE_HOST: 'nvr.internal',
        FRIGATE_PORT: '5001',
        GO2RTC_RTSP_USER: 'bridge',
        GO2RTC_RTSP_PASSWORD: 'p@ss:word/1',
        HA_WEBHOOK_URL: 'http://ha:8123/api/webhook/test',
      });
      assert.equal(splitHostPort.eufy_adapter, 'eufy-ws');
      assert.equal(splitHostPort.eufy_security_ws_url, 'ws://eufy-ws.internal:3100');
      assert.equal(splitHostPort.eufy_sdk_url, '');
      assert.equal(splitHostPort.frigate_url, 'http://nvr.internal:5001');
      assert.equal(splitHostPort.go2rtc_url, 'http://nvr.internal:1984');
      assert.equal(splitHostPort.rtsp_publish_url, 'rtsp://bridge:p%40ss%3Aword%2F1@nvr.internal:8554/{name}');
      assert.equal(splitHostPort.ha_webhook_url, 'http://ha:8123/api/webhook/test');

      const overrides = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        EUFY_WS_URL: 'wss://eufy.example.com/ws',
        FRIGATE_URL: 'https://frigate.example.com:8971/api/',
        GO2RTC_URL: 'http://go2rtc-custom:1985/api/',
        GO2RTC_RTSP_URL: 'rtsps://go2rtc-custom:8555/',
      });
      assert.equal(overrides.eufy_security_ws_url, 'wss://eufy.example.com/ws');
      assert.equal(overrides.frigate_url, 'https://frigate.example.com:8971');
      assert.equal(overrides.go2rtc_url, 'http://go2rtc-custom:1985');
      assert.equal(overrides.rtsp_publish_url, 'rtsps://go2rtc-custom:8555/{name}');

      const sdkDefaults = resolveServiceEndpoints({BRIDGE_EUFY_ADAPTER: 'eufy-sdk', EUFY_WS_PORT: 'bad'});
      assert.equal(sdkDefaults.eufy_adapter, 'eufy-sdk');
      assert.equal(sdkDefaults.eufy_security_ws_url, '');
      assert.equal(sdkDefaults.eufy_sdk_url, 'ws://ha-eufy-sdk-bridge:3000/ws');

      const sdkOverrides = resolveServiceEndpoints({
        BRIDGE_EUFY_ADAPTER: 'eufy-sdk',
        EUFY_SDK_URL: 'wss://sdk.example.com:3443/ws/',
      });
      assert.equal(sdkOverrides.eufy_sdk_url, 'wss://sdk.example.com:3443/ws');

      const customYamlPath = path.join(TEST_TMP_DIR, 'custom.yaml');
      assert.equal(resolveConfigFilePath({BRIDGE_CONFIG: customYamlPath}), customYamlPath);
      assert.equal(resolveConfigFilePath({}), '/config/config.yaml');
    }
  );

  it('resolves build metadata, service endpoints, and env placeholders in env.js', () => {
    // Verify env.js derives go2rtc host from FRIGATE_HOST and expands ${VAR:-default} placeholders.
    const build = resolveBuildInfo({BRIDGE_VERSION: '1.2.3', BRIDGE_COMMIT: 'abc1234'});
    assert.deepEqual(build, {version: '1.2.3', commit: 'abc1234'});
    const endpoints = resolveServiceEndpoints({FRIGATE_HOST: 'nvr.local'});
    assert.equal(endpoints.frigate_url, 'http://nvr.local:5000');
    assert.equal(endpoints.go2rtc_url, 'http://nvr.local:1984');
    assert.equal(endpoints.rtsp_publish_url, 'rtsp://nvr.local:8554/{name}');
    assert.deepEqual(expandConfigEnvVars({a: '${CAM_NAME:-front}', b: '$${LITERAL}'}, {}), {
      a: 'front',
      b: '${LITERAL}',
    });
  });

  it('exposes the frozen cfg singleton and re-exports all modules from src/infra/config/index.js', () => {
    // Verify require('../../../../src/infra/config') resolves src/infra/config/index.js and preserves exports.
    assert.equal(configRoot, configIndex);
    assert.equal(Object.isFrozen(configRoot.cfg), true);
    assert.equal(configRoot.CameraConfig, CameraConfig);
    assert.equal(configRoot.resolveCameraCapabilities, resolveCameraCapabilities);
    assert.equal(configRoot.BridgeConfigBuilder, BridgeConfigBuilder);
    assert.equal(configRoot.validateConfig, validateConfig);
    assert.equal(configRoot.resolveCameraConfig, resolveCameraConfig);
    assert.equal(configRoot.resolveServiceEndpoints, resolveServiceEndpoints);
    assert.equal(configRoot.clampNum, clampNum);
    assert.equal(ROOT_MASK_DETECTORS, MASK_DETECTORS);
    assert.equal(ROOT_MASK_FALLBACK_DETECTORS, MASK_FALLBACK_DETECTORS);
    assert.equal(ROOT_MASK_IR_MODES, MASK_IR_MODES);
    assert.equal(ROOT_MASK_COVERS, MASK_COVERS);
    assert.equal(ROOT_MASK_FRIGATE_MODES, MASK_FRIGATE_MODES);
    assert.equal(ROOT_MASK_SEARCH_SCOPES, MASK_SEARCH_SCOPES);
    assert.equal(ROOT_MASK_DEBUG_OVERLAYS, MASK_DEBUG_OVERLAYS);
    assert.equal(ROOT_MASK_DEBUG_COLORS, MASK_DEBUG_COLORS);
    assert.equal(rootResolveRootMaskTrackingConfig, resolveRootMaskTrackingConfig);
    assert.equal(rootResolveMaskTrackingConfig, resolveMaskTrackingConfig);
    assert.equal(rootResolvePrivacyMasksConfig, resolvePrivacyMasksConfig);
    assert.equal(MASK_MODEL_PATH, configRoot.cfg.mask_model_path);
    assert.equal(MASK_DETECTOR_URL, configRoot.cfg.mask_detector_url);
    assert.equal(MASK_DETECTOR_TOKEN, configRoot.cfg.mask_detector_token);
    assert.equal(MASK_DETECTOR_TIMEOUT_MS, configRoot.cfg.mask_detector_timeout_ms);
    assert.equal(typeof MASK_DETECTOR_URL, 'string');
    assert.equal(typeof MASK_DETECTOR_TOKEN, 'string');
    assert.equal(typeof MASK_DETECTOR_TIMEOUT_MS, 'number');
    assert.equal(configRoot.PTZ_ENABLED_AUTO, PTZ_ENABLED_AUTO);
    assert.equal(configRoot.DEFAULT_PTZ_CONFIG, DEFAULT_PTZ_CONFIG);
    assert.equal(configRoot.DISABLED_DIRECT_PTZ_CONFIG, DISABLED_DIRECT_PTZ_CONFIG);
    assert.equal(configRoot.resolveRootPtzConfig, resolveRootPtzConfig);
    assert.equal(configRoot.resolvePtzConfig, resolvePtzConfig);
  });
});
