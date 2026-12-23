/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ${ENV_VAR} config placeholder expansion, environment endpoint validation,
 * and BridgeConfigBuilder option propagation (src/infra/config/env.js, src/infra/config/builder.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {expandConfigEnvVars, loadConfigFile, BridgeConfigBuilder} = require('../../../../src/infra/config');
const {resolveEufyAdapter, warnInactiveEufyEnvVars} = require('../../../../src/infra/config/env');
const {log} = require('../../../../src/infra/logger');
const {resolveRuntimeEnv} = require('../../../../src/infra/config/env');
const {Camera} = require('../../../../src/domain/camera');
const {buildConfigPayload} = require('../../../../src/api/http-server');

describe('Environment Variable Expansion (${ENV_VAR} in config.yaml)', () => {
  it(
    'expands ${ENV_VAR} and ${ENV_VAR:-default} placeholders across strings, arrays, and nested objects ' +
      'without mutating input or double-expanding special characters',
    () => {
      // Verify ${ENV_VAR}, ${ENV_VAR:-default}, $${VAR} escaping, and special $ characters in secrets
      // expand cleanly in one pass
      const rawInput = {
        trigger_events: ['${PRIMARY_TRIGGER:-person}', 'ring'],
        cameras: [
          {
            name: 'play_mat_camera',
            title: 'Play Mat $${LITERAL_TAG}',
            mode: 'rtsp',
            rtsp_url: 'rtsp://${RTSP_USER}:${RTSP_PASSWORD}@192.0.2.10:554/live0',
          },
          {
            name: 'crib_camera',
            rtsp_url: '${CRIB_CAMERA_RTSP_URL}',
          },
        ],
      };
      const env = {
        RTSP_USER: 'cam_user',
        RTSP_PASSWORD: 'p$ss$$w0rd$&$\'"\\${UNEXPANDED_INNER}',
        CRIB_CAMERA_RTSP_URL: 'rtsp://crib_user:crib$pass@192.0.2.11:554/live0',
      };

      const expanded = expandConfigEnvVars(rawInput, env);
      assert.equal(rawInput.cameras[0].rtsp_url, 'rtsp://${RTSP_USER}:${RTSP_PASSWORD}@192.0.2.10:554/live0');
      assert.deepEqual(expanded.trigger_events, ['person', 'ring']);
      assert.equal(expanded.cameras[0].title, 'Play Mat ${LITERAL_TAG}');
      assert.equal(
        expanded.cameras[0].rtsp_url,
        'rtsp://cam_user:p$ss$$w0rd$&$\'"\\${UNEXPANDED_INNER}@192.0.2.10:554/live0'
      );
      assert.equal(expanded.cameras[1].rtsp_url, 'rtsp://crib_user:crib$pass@192.0.2.11:554/live0');
    }
  );

  it(
    'loads config.yaml from disk via loadConfigFile, resolves direct rtsp_url cameras, and masks expanded ' +
      'RTSP credentials in /api/config',
    () => {
      // Verify loadConfigFile parses YAML with comments, expands secrets before validateConfig, and masks
      // credentials in /api/config
      const tmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'bridge-env-cfg-'));
      const cfgPath = path.join(tmpDir, 'custom-bridge.yaml');
      try {
        fs.writeFileSync(
          cfgPath,
          [
            '# yaml-language-server: $schema=https://example.invalid/config.schema.json',
            '# Camera topology configuration',
            'cameras:',
            '  - name: play_mat_camera',
            '    title: Play Mat Camera',
            '    mode: rtsp',
            '    rtsp_url: rtsp://${RTSP_USER}:${RTSP_PASSWORD}@192.0.2.10:554/live0',
            '  - name: nursery_camera',
            '    title: Nursery Camera',
            '    rtsp_url: ${NURSERY_CAMERA_RTSP_URL}',
          ].join('\n'),
          'utf8'
        );

        const loaded = loadConfigFile(cfgPath, {
          RTSP_USER: 'admin',
          RTSP_PASSWORD: 's3cr3t_value',
          NURSERY_CAMERA_RTSP_URL: 'rtsps://viewer:other_s3cr3t@192.0.2.11:8555/live0',
        });
        const built = new BridgeConfigBuilder(loaded, {FRIGATE_HOST: 'frigate'}).build();
        assert.equal(built.frigate_url, 'http://frigate:5000');
        assert.equal(built.eufy_security_ws_url, '');
        assert.equal(built.cameras[0].rtsp_url, 'rtsp://admin:s3cr3t_value@192.0.2.10:554/live0');
        assert.equal(built.cameras[1].rtsp_url, 'rtsps://viewer:other_s3cr3t@192.0.2.11:8555/live0');
        assert.equal(built.cameras[1].timers.mode, 'rtsp');

        const cams = built.cameras.map((camCfg) => new Camera(camCfg));
        assert.equal(cams[0].getRtspUrl(), 'rtsp://admin:s3cr3t_value@192.0.2.10:554/live0');
        const apiPayload = buildConfigPayload(cams);
        const serialized = JSON.stringify(apiPayload);
        const apiCams = /** @type {Array<Record<string, unknown>>} */ (apiPayload.cameras);
        assert.equal(apiCams[0].rtsp_url, 'rtsp://***@192.0.2.10:554/live0');
        assert.equal(apiCams[1].rtsp_url, 'rtsps://***@192.0.2.11:8555/live0');
        assert.equal(serialized.includes('s3cr3t_value'), false);
        assert.equal(serialized.includes('other_s3cr3t'), false);
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'fails in a single pass when any referenced ${ENV_VAR} is unset, empty, or an Object.prototype key ' +
      'without leaking resolved secrets',
    () => {
      // Verify unset, empty, and prototype-named environment placeholders all report in one error without
      // leaking other secrets
      const tmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'bridge-env-missing-'));
      const cfgPath = path.join(tmpDir, 'config.yaml');
      try {
        fs.writeFileSync(
          cfgPath,
          [
            'cameras:',
            '  - name: play_mat_camera',
            '    mode: rtsp',
            '    rtsp_url: rtsp://${MISSING_RTSP_USER}:${EMPTY_RTSP_PASSWORD}@192.0.2.10:554/${toString}',
            '  - name: secret_cam',
            '    mode: rtsp',
            '    rtsp_url: rtsp://user:${VALID_SECRET}@192.0.2.12:554/live0',
          ].join('\n'),
          'utf8'
        );

        assert.throws(
          () =>
            loadConfigFile(cfgPath, {
              VALID_SECRET: 'DO_NOT_LEAK_ME_999',
              EMPTY_RTSP_PASSWORD: '',
            }),
          (err) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.match(msg, /config\.yaml:/);
            assert.match(msg, /environment variable "MISSING_RTSP_USER" is not set \(cameras\[0\]\.rtsp_url\)/);
            assert.match(msg, /environment variable "EMPTY_RTSP_PASSWORD" is not set \(cameras\[0\]\.rtsp_url\)/);
            assert.match(msg, /environment variable "toString" is not set \(cameras\[0\]\.rtsp_url\)/);
            assert.equal(msg.includes('DO_NOT_LEAK_ME_999'), false);
            return true;
          }
        );
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'propagates top-level BridgeConfigBuilder timer and quality defaults into per-camera timers ' +
      'and hwRecordingConfig without module-global bleed',
    () => {
      // Verify: propagates top-level BridgeConfigBuilder timer and quality defaults into per-camera timers and
      // hwRecordingConfig without module-global bleed.
      const built = new BridgeConfigBuilder(
        {
          stream_max_secs: 180,
          view_linger_secs: 15,
          view_max_secs: 120,
          idle_timeout_secs: 25,
          low_battery_hold_secs: 15,
          low_battery_wake_on_view: true,
          power_mode: 'battery',
          streaming_quality: 'medium',
          cameras: [{serial: 'T8161T0000000099', mode: 'rtsp'}],
        },
        {BRIDGE_EUFY_ADAPTER: 'eufy-ws'}
      ).build();

      const camCfg = built.cameras[0];
      assert.equal(camCfg.timers.maxMs, 180000);
      assert.equal(camCfg.timers.lingerMs, 15000);
      assert.equal(camCfg.timers.viewMaxMs, 120000);
      assert.equal(camCfg.timers.earlySleepMs, 25000);
      assert.equal(camCfg.timers.lowBatHoldMs, 15000);
      assert.equal(camCfg.timers.lowBatWakeOnView, true);
      assert.equal(camCfg.hwRecordingConfig.powerMode, 'battery');
      assert.equal(camCfg.hwRecordingConfig.powerWorkingMode, 0);
      assert.equal(camCfg.hwRecordingConfig.streamingQuality, 'medium');
    }
  );

  it('resolves BRIDGE_TRACE_* defaults, valid overrides, and throws on invalid mode, redact, or max MB bounds', () => {
    // Verify: resolveRuntimeEnv resolves traceDir, traceMode, traceMaxMb, traceKeepRuns, and traceRedact bounds.
    const defaults = resolveRuntimeEnv({});
    assert.equal(Object.isFrozen(defaults), true);
    assert.equal(defaults.traceDir, '');
    assert.equal(defaults.traceMode, 'adaptive');
    assert.equal(defaults.traceMaxMb, 64);
    assert.equal(defaults.traceKeepRuns, 5);
    assert.equal(defaults.traceRedact, 'default');

    const custom = resolveRuntimeEnv({
      BRIDGE_TRACE_DIR: '  /traces/session  ',
      BRIDGE_TRACE_MODE: 'FULL',
      BRIDGE_TRACE_MAX_MB: '4',
      BRIDGE_TRACE_KEEP_RUNS: '1',
      BRIDGE_TRACE_REDACT: 'STRICT',
    });
    assert.equal(custom.traceDir, '/traces/session');
    assert.equal(custom.traceMode, 'full');
    assert.equal(custom.traceMaxMb, 4);
    assert.equal(custom.traceKeepRuns, 1);
    assert.equal(custom.traceRedact, 'strict');

    const upperBound = resolveRuntimeEnv({
      BRIDGE_TRACE_MAX_MB: '2048',
      BRIDGE_TRACE_KEEP_RUNS: '100',
      BRIDGE_TRACE_MODE: 'adaptive',
      BRIDGE_TRACE_REDACT: 'default',
    });
    assert.equal(upperBound.traceMaxMb, 2048);
    assert.equal(upperBound.traceKeepRuns, 100);

    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MODE: 'verbose'}), /BRIDGE_TRACE_MODE/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_REDACT: 'none'}), /BRIDGE_TRACE_REDACT/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MAX_MB: '3'}), /BRIDGE_TRACE_MAX_MB/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MAX_MB: '2049'}), /BRIDGE_TRACE_MAX_MB/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MAX_MB: '64.5'}), /BRIDGE_TRACE_MAX_MB/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MAX_MB: '-8'}), /BRIDGE_TRACE_MAX_MB/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_MAX_MB: 'abc'}), /BRIDGE_TRACE_MAX_MB/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_KEEP_RUNS: '0'}), /BRIDGE_TRACE_KEEP_RUNS/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_KEEP_RUNS: '101'}), /BRIDGE_TRACE_KEEP_RUNS/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_KEEP_RUNS: '5.5'}), /BRIDGE_TRACE_KEEP_RUNS/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_KEEP_RUNS: '-2'}), /BRIDGE_TRACE_KEEP_RUNS/);
    assert.throws(() => resolveRuntimeEnv({BRIDGE_TRACE_KEEP_RUNS: 'abc'}), /BRIDGE_TRACE_KEEP_RUNS/);
  });

  it('resolves optional BRIDGE_HTTP_TOKEN, trims whitespace, and rejects control or internal whitespace chars', () => {
    // Verify: resolveRuntimeEnv parses optional BRIDGE_HTTP_TOKEN and rejects whitespace/control chars without leaks.
    assert.equal(resolveRuntimeEnv({}).httpToken, '');
    assert.equal(resolveRuntimeEnv({BRIDGE_HTTP_TOKEN: '   '}).httpToken, '');
    assert.equal(resolveRuntimeEnv({BRIDGE_HTTP_TOKEN: '  tok_12345_abc  '}).httpToken, 'tok_12345_abc');

    for (const invalidToken of ['bad token', 'bad\ttoken', 'bad\ntoken', 'bad\rtoken', 'bad\x00token']) {
      assert.throws(
        () => resolveRuntimeEnv({BRIDGE_HTTP_TOKEN: invalidToken}),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /BRIDGE_HTTP_TOKEN/);
          assert.equal(msg.includes('bad'), false, 'Error message must not leak secret token bytes');
          return true;
        }
      );
    }
  });

  it('resolves optional BRIDGE_MASK_MODEL_PATH, trims whitespace, and rejects ASCII control characters', () => {
    // Verify: resolveRuntimeEnv parses optional BRIDGE_MASK_MODEL_PATH and rejects control characters.
    assert.equal(resolveRuntimeEnv({}).maskModelPath, '');
    assert.equal(resolveRuntimeEnv({BRIDGE_MASK_MODEL_PATH: '   '}).maskModelPath, '');
    assert.equal(
      resolveRuntimeEnv({BRIDGE_MASK_MODEL_PATH: '  /config/models/custom-coco.onnx  '}).maskModelPath,
      '/config/models/custom-coco.onnx'
    );

    for (const invalidPath of [
      '/config/models/bad\nmodel.onnx',
      '/config/models/bad\rmodel.onnx',
      '/config/models/bad\x00model.onnx',
      '/config/models/bad\tmodel.onnx',
    ]) {
      assert.throws(() => resolveRuntimeEnv({BRIDGE_MASK_MODEL_PATH: invalidPath}), /BRIDGE_MASK_MODEL_PATH/);
    }
  });

  it('resolves Layer 2 BRIDGE_MASK_DETECTOR_* env vars and rejects invalid URL, token, or timeout bounds', () => {
    // Verify: resolveRuntimeEnv parses BRIDGE_MASK_DETECTOR_URL, BRIDGE_MASK_DETECTOR_TOKEN (without leaking),
    // and bounded integer BRIDGE_MASK_DETECTOR_TIMEOUT_MS (100..60000, default 5000).
    const defaults = resolveRuntimeEnv({});
    assert.equal(defaults.maskDetectorUrl, '');
    assert.equal(defaults.maskDetectorModel, '');
    assert.equal(defaults.maskDetectorToken, '');
    assert.equal(defaults.maskDetectorTimeoutMs, 5000);

    const blank = resolveRuntimeEnv({
      BRIDGE_MASK_DETECTOR_URL: '   ',
      BRIDGE_MASK_DETECTOR_MODEL: '   ',
      BRIDGE_MASK_DETECTOR_TOKEN: '   ',
      BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '   ',
    });
    assert.equal(blank.maskDetectorUrl, '');
    assert.equal(blank.maskDetectorModel, '');
    assert.equal(blank.maskDetectorToken, '');
    assert.equal(blank.maskDetectorTimeoutMs, 5000);

    const configured = resolveRuntimeEnv({
      BRIDGE_MASK_DETECTOR_URL: '  https://mask-detector.example.com:8090/v1/api/detect  ',
      BRIDGE_MASK_DETECTOR_MODEL: '  qwen3-vl:8b  ',
      BRIDGE_MASK_DETECTOR_TOKEN: '  det_tok_98765  ',
      BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '100',
    });
    assert.equal(configured.maskDetectorUrl, 'https://mask-detector.example.com:8090/v1/api/detect');
    assert.equal(configured.maskDetectorModel, 'qwen3-vl:8b');
    assert.equal(configured.maskDetectorToken, 'det_tok_98765');
    assert.equal(configured.maskDetectorTimeoutMs, 100);

    const upper = resolveRuntimeEnv({
      BRIDGE_MASK_DETECTOR_URL: 'http://127.0.0.1:8090/detect',
      BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '60000',
    });
    assert.equal(upper.maskDetectorUrl, 'http://127.0.0.1:8090/detect');
    assert.equal(upper.maskDetectorTimeoutMs, 60000);

    for (const invalidUrl of ['ftp://detector:8090/detect', 'ws://detector:8090/detect', 'http://', 'not-a-url']) {
      assert.throws(() => resolveRuntimeEnv({BRIDGE_MASK_DETECTOR_URL: invalidUrl}), /BRIDGE_MASK_DETECTOR_URL/);
    }

    for (const invalidToken of ['bad token', 'bad\ttoken', 'bad\ntoken', 'bad\rtoken', 'bad\x00token']) {
      assert.throws(
        () => resolveRuntimeEnv({BRIDGE_MASK_DETECTOR_TOKEN: invalidToken}),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /BRIDGE_MASK_DETECTOR_TOKEN/);
          assert.equal(msg.includes('bad'), false, 'Error message must not leak secret detector token bytes');
          return true;
        }
      );
    }

    for (const invalidModel of ['bad model', 'bad\tmodel', 'bad\nmodel', 'bad\rmodel', 'bad\x00model']) {
      assert.throws(() => resolveRuntimeEnv({BRIDGE_MASK_DETECTOR_MODEL: invalidModel}), /BRIDGE_MASK_DETECTOR_MODEL/);
    }

    for (const invalidTimeout of ['0', '99', '60001', '5000.5', '-100', 'abc']) {
      assert.throws(
        () => resolveRuntimeEnv({BRIDGE_MASK_DETECTOR_TIMEOUT_MS: invalidTimeout}),
        /BRIDGE_MASK_DETECTOR_TIMEOUT_MS/
      );
    }
  });

  it('Verify: resolveEufyAdapter and warnInactiveEufyEnvVars enforce default eufy-ws and SDK guard rules', () => {
    assert.equal(resolveEufyAdapter({}), null);
    assert.equal(resolveEufyAdapter({EUFY_SDK_HOST: 'sdk'}), null);
    assert.equal(resolveEufyAdapter({}, {required: true}), 'eufy-ws');
    assert.equal(resolveEufyAdapter({BRIDGE_EUFY_ADAPTER: '   ', EUFY_WS_HOST: 'ws'}, {required: true}), 'eufy-ws');
    assert.equal(resolveEufyAdapter({EUFY_SDK_HOST: '   '}, {required: true}), 'eufy-ws');
    assert.equal(resolveEufyAdapter({BRIDGE_EUFY_ADAPTER: '  EUFY-WS '}), 'eufy-ws');
    assert.equal(resolveEufyAdapter({BRIDGE_EUFY_ADAPTER: 'eufy-sdk'}, {required: true}), 'eufy-sdk');
    assert.throws(
      () => resolveEufyAdapter({BRIDGE_EUFY_ADAPTER: '   ', EUFY_SDK_HOST: 'sdk'}, {required: true}),
      /BRIDGE_EUFY_ADAPTER must be set to "eufy-sdk" when using EUFY_SDK_HOST/
    );
    assert.throws(
      () => resolveEufyAdapter({EUFY_SDK_PORT: '3000', EUFY_SDK_URL: 'ws://sdk:3000/ws'}, {required: true}),
      /BRIDGE_EUFY_ADAPTER must be set to "eufy-sdk" when using EUFY_SDK_PORT, EUFY_SDK_URL/
    );
    assert.throws(
      () => resolveEufyAdapter({BRIDGE_EUFY_ADAPTER: 'bogus'}),
      /BRIDGE_EUFY_ADAPTER must be "eufy-ws" or "eufy-sdk", got "bogus"/
    );

    /** @type {Array<{scope: string, msg: string}>} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => warns.push({scope: String(scope), msg: args.join(' ')});
    try {
      warnInactiveEufyEnvVars({BRIDGE_EUFY_ADAPTER: 'eufy-ws', EUFY_SDK_HOST: 'sdk'}, null);
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('BRIDGE_EUFY_ADAPTER')),
        true
      );
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('EUFY_SDK_HOST')),
        true
      );

      warns.length = 0;
      warnInactiveEufyEnvVars({BRIDGE_EUFY_ADAPTER: 'eufy-ws', EUFY_SDK_PORT: '3000'}, 'eufy-ws');
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('EUFY_SDK_PORT')),
        true
      );

      warns.length = 0;
      warnInactiveEufyEnvVars({BRIDGE_EUFY_ADAPTER: 'eufy-sdk', EUFY_WS_URL: 'ws://old:3000'}, 'eufy-sdk');
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('EUFY_WS_URL')),
        true
      );

      warns.length = 0;
      warnInactiveEufyEnvVars({BRIDGE_EUFY_ADAPTER: 'eufy-ws', EUFY_WS_HOST: 'ws'}, 'eufy-ws');
      assert.equal(warns.length, 0);
    } finally {
      log.warn = origWarn;
    }
  });
});
