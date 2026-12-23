// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for single-pass YAML schema validation, narrowing predicates, and deploy schema/example parity
 * (src/infra/config/validation.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jsYaml = require('js-yaml');

const {REPO_ROOT} = require('../../../helpers/test-env');
const configRoot = require('../../../../src/infra/config');
const {BACKFILL_DELAY_MS, isConfigRootMapping, isCameraConfigEntry} = require('../../../../src/infra/config');
const {BridgeConfigBuilder} = require('../../../../src/infra/config/builder');
const {getEventPriority, resolveCameraMode} = require('../../../../src/infra/config/resolvers');
const {validateConfig} = require('../../../../src/infra/config/validation');

describe('Configuration Schema Validation & Example Parity (src/infra/config/validation.js)', () => {
  it(
    'validates deploy/config.schema.json, deploy/config.example.minimal.yaml, and ' + 'deploy/config.example.full.yaml',
    () => {
      // Verify schema and YAML examples match the YAML/env-first config design
      const schemaPath = path.join(REPO_ROOT, 'deploy/config.schema.json');
      const minPath = path.join(REPO_ROOT, 'deploy/config.example.minimal.yaml');
      const fullPath = path.join(REPO_ROOT, 'deploy/config.example.full.yaml');
      const schemaUrl =
        'https://raw.githubusercontent.com/obatiuk/eufy-frigate-battery-bridge/main/deploy/config.schema.json';
      const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
      assert.equal(schema.$id, schemaUrl);
      assert.equal(schema.type, 'object');
      assert.equal(isConfigRootMapping(schema), true);
      assert.equal(isCameraConfigEntry({serial: 'SN0000000001'}), true);
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, ['cameras']);
      for (const envOnlyKey of [
        '$schema',
        'eufy_security_ws_url',
        'frigate_url',
        'go2rtc_url',
        'rtsp_output_url',
        'ha_webhook_url',
        'http_port',
        'log_level',
        'cache_dir',
        'hwaccel',
        'hwaccel_device',
        'backfill_only',
        'auto_frigate_mask',
      ]) {
        assert.equal(
          envOnlyKey in schema.properties,
          false,
          'Removed/env-only key must not be in schema: ' + envOnlyKey
        );
      }
      assert.ok(schema.definitions && schema.definitions.camera);
      const camDef = schema.definitions.camera;
      assert.equal(camDef.required, undefined);
      assert.deepEqual(camDef.else && camDef.else.required, ['serial']);
      assert.ok(
        camDef.if &&
          Array.isArray(camDef.if.required) &&
          camDef.if.required.includes('rtsp_url') &&
          camDef.then &&
          Array.isArray(camDef.then.allOf),
        'Camera schema definition must conditionally allow name + rtsp_url instead of serial and restrict ' +
          'mode to auto/rtsp'
      );
      assert.equal('homebase_rtsp_url' in camDef.properties, false, 'homebase_rtsp_url must not exist in schema');
      assert.equal(camDef.additionalProperties, false);
      assert.ok(
        new RegExp(camDef.properties.rtsp_url.pattern).test('${NURSERY_CAMERA_RTSP_URL}') &&
          new RegExp(camDef.properties.rtsp_url.pattern).test(
            'rtsp://${RTSP_USER}:${RTSP_PASSWORD}@192.0.2.10:554/live0'
          ),
        'Schema camera rtsp_url pattern must allow full and embedded ${ENV_VAR} placeholders'
      );

      const minText = fs.readFileSync(minPath, 'utf8');
      assert.ok(minText.includes('# yaml-language-server: $schema=' + schemaUrl));
      const minimal = /** @type {Record<string, unknown>} */ (jsYaml.load(minText));
      for (const k of Object.keys(minimal)) {
        assert.ok(k in schema.properties, 'Schema missing top-level property: ' + k);
      }
      assert.doesNotThrow(() => validateConfig(minimal));

      const fullText = fs.readFileSync(fullPath, 'utf8');
      assert.ok(fullText.includes('# yaml-language-server: $schema=' + schemaUrl));
      const full = /** @type {Record<string, unknown> & { cameras: Array<Record<string, unknown>> }} */ (
        jsYaml.load(fullText)
      );
      for (const k of Object.keys(full)) {
        assert.ok(k in schema.properties, 'Schema missing top-level property: ' + k);
      }
      for (const cam of full.cameras) {
        for (const ck of Object.keys(cam)) {
          assert.ok(ck in schema.definitions.camera.properties, 'Schema missing camera property: ' + ck);
        }
        if (cam.rtsp_url) {
          assert.ok(
            Boolean(cam.serial || cam.name),
            'Direct rtsp_url camera in full example must define serial or name'
          );
        } else {
          assert.ok(Boolean(cam.serial), 'Eufy WS camera in full example must define serial');
        }
      }
      assert.doesNotThrow(() => validateConfig(full));
      // Verify backfill_delay_secs defaults to 2s across config singleton, builder, schema, and full example
      assert.equal(BACKFILL_DELAY_MS, 2000, 'Default BACKFILL_DELAY_MS must be 2000ms (2s)');
      assert.equal(
        schema.properties.backfill_delay_secs.default,
        2,
        'Schema default for backfill_delay_secs must be 2'
      );
      assert.equal(full.backfill_delay_secs, 2, 'Full example config backfill_delay_secs must be 2');

      // Verify bridge starts cleanly offline regardless of yaml-language-server schema comment
      const offlineSchemaCfg = {
        cameras: [{serial: 'T8161T0000000000'}],
      };
      assert.doesNotThrow(() => validateConfig(offlineSchemaCfg));
      const builtDefaultCfg = new BridgeConfigBuilder(offlineSchemaCfg).build();
      assert.equal(
        builtDefaultCfg.backfillDelayMs,
        2000,
        'BridgeConfigBuilder.withTimersAndArbitration() must default backfillDelayMs to 2000ms (2s)'
      );

      const {isTrackedPropertyEvent, extractRecognizedPerson} = require('../../../../src/adapters/eufy/eufy-ws');
      assert.equal(isTrackedPropertyEvent('battery'), true);
      assert.equal(isTrackedPropertyEvent('rtspStreamUrl'), true);
      assert.equal(isTrackedPropertyEvent('unknownProp'), false);
      assert.equal(extractRecognizedPerson({event: 'identity person detected', person: 'Alice'}), 'Alice');
      assert.equal(extractRecognizedPerson({event: 'person detected', person: 'Stranger'}), '');
    }
  );

  it('validates minimal YAML camera configuration and rejects unknown, legacy, or env-only keys in one pass', () => {
    // Verify minimal cameras[] validation, identity normalization, and strict single-pass rejection of removed keys
    const quickStartConfig = {
      cameras: [
        {
          serial: 'T8161T0000000000',
          title: 'Storage Room Camera',
          mode: 'rtsp',
          priority: 50,
        },
        {
          serial: 'T8161T1111111111',
          name: 'garage',
          title: 'Garage Camera',
          mode: 'rtsp',
          priority: 50,
        },
      ],
    };
    validateConfig(quickStartConfig);
    assert.equal(quickStartConfig.cameras[0].name, 'T8161T0000000000');
    assert.equal(quickStartConfig.cameras[1].name, 'garage');

    assert.throws(
      () =>
        validateConfig({
          $schema: './config.schema.json',
          eufy_ws: 'ws://e:3000',
          frigate_url: 'http://frigate:5000',
          rtsp_output_url: 'rtsp://frigate:8554/{name}',
          hwaccel: 'vaapi',
          log_level: 'debug',
          backfill_only: true,
          auto_frigate_mask: true,
          unknown_top: 123,
          cameras: [{serial: 'T8161T0000000000', auto_frigate_mask: false, unknown_cam: true}],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /unknown key "\$schema"/);
        assert.match(msg, /unknown key "eufy_ws"/);
        assert.match(msg, /unknown key "frigate_url"/);
        assert.match(msg, /unknown key "rtsp_output_url"/);
        assert.match(msg, /unknown key "hwaccel"/);
        assert.match(msg, /unknown key "log_level"/);
        assert.match(msg, /unknown key "backfill_only"/);
        assert.match(msg, /unknown key "auto_frigate_mask"/);
        assert.match(msg, /unknown key "unknown_top"/);
        assert.match(msg, /unknown camera key "cameras\[0\]\.auto_frigate_mask"/);
        assert.match(msg, /unknown camera key "cameras\[0\]\.unknown_cam"/);
        return true;
      }
    );
    assert.doesNotThrow(() =>
      validateConfig({
        card_frigate_mask: false,
        cameras: [{serial: 'T8161T0000000000', card_frigate_mask: true}],
      })
    );
    assert.throws(
      () =>
        validateConfig({
          card_frigate_mask: 'yes',
          cameras: [{serial: 'T8161T0000000000', card_frigate_mask: 1}],
        }),
      /"card_frigate_mask" must be a boolean.*cameras\[0\] "card_frigate_mask" must be a boolean/
    );
    assert.throws(() => validateConfig({cameras: []}), /"cameras" must list at least one/);
    assert.throws(() => validateConfig({cameras: [{}]}), /"cameras" must list at least one/);
  });

  it('validates single-pass config schemas in validation.js and builds frozen configs in resolvers/builder', () => {
    // Verify validation.js collects multiple errors in one pass and BridgeConfigBuilder freezes the result.
    assert.throws(() => validateConfig({cameras: [], bad_top: 1}), /cameras.*bad_top/);
    assert.equal(getEventPriority('someone loitering'), 200);
    assert.equal(getEventPriority('doorbell rings'), 1000);
    assert.equal(resolveCameraMode({rtsp_url: 'rtsp://127.0.0.1:8554/baby'}), 'rtsp');

    const built = new BridgeConfigBuilder(
      {cameras: [{serial: 'SN0000000402', mode: 'backfill'}]},
      {BRIDGE_EUFY_ADAPTER: 'eufy-ws'}
    ).build();
    assert.equal(Object.isFrozen(built), true);
    assert.equal(Object.isFrozen(built.cameras[0]), true);
    assert.equal(built.cameras[0].timers.alwaysBackfill, true);
  });

  it('narrows unknown YAML root and camera entries via isConfigRootMapping and isCameraConfigEntry', () => {
    // Verify: narrows unknown YAML values with pure root/camera predicates before schema key inspection.
    assert.equal(typeof isConfigRootMapping, 'function');
    assert.equal(typeof isCameraConfigEntry, 'function');
    assert.equal(configRoot.isConfigRootMapping, isConfigRootMapping);
    assert.equal(configRoot.isCameraConfigEntry, isCameraConfigEntry);

    assert.equal(isConfigRootMapping({cameras: []}), true);
    assert.equal(isCameraConfigEntry({serial: 'SN0000000499'}), true);
    for (const nonMapping of [null, undefined, [], ['serial'], 'str', 42, true]) {
      assert.equal(isConfigRootMapping(nonMapping), false);
      assert.equal(isCameraConfigEntry(nonMapping), false);
    }

    for (const invalidRoot of [null, undefined, [], 'scalar']) {
      assert.throws(() => validateConfig(invalidRoot), /configuration must be a YAML mapping/);
    }
    assert.throws(
      () => validateConfig({cameras: [['not_a_mapping']]}),
      (err) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.equal(message.includes('"cameras" must list at least one'), true);
        assert.equal(message.includes('unknown camera key'), false);
        return true;
      }
    );
  });

  it('accepts valid top-level and per-camera mask_tracking and privacy_masks configurations', () => {
    // Verify: validateConfig accepts valid Layer 1 mask_tracking and privacy_masks across onnx, scene_shift, static.
    assert.doesNotThrow(() =>
      validateConfig({
        mask_tracking: {
          enabled: true,
          probe_interval_secs: 5,
          settle_secs: 2.5,
          miss_threshold: 3,
          worker_idle_unload_secs: 300,
          debug_overlay: 'off',
          debug_color: 'yellow',
        },
        cameras: [
          {
            name: 'nursery_cam',
            rtsp_url: 'rtsp://192.0.2.20:554/live0',
            privacy_masks: [
              {
                id: 'living_tv',
                target: 'tv',
                approx_box: [0.55, 0.15, 0.35, 0.35],
                search_scope: 'full_frame',
                min_confidence: 0.4,
                max_instances: 1,
                cover: 'frost',
                frigate_mask: 'motion',
                padding: 0.04,
                frigate_bottom_pad: 0.05,
              },
              {
                id: 'desk_laptop',
                target: 'laptop',
                detector: 'onnx',
                max_instances: 0,
                cover: 'pixelate',
                frigate_mask: 'none',
              },
            ],
          },
          {
            serial: 'SN0000000001',
            mode: 'rtsp',
            mask_tracking: {
              detector: 'scene_shift',
              probe_interval_secs: 10,
              settle_secs: 3,
              debug_overlay: 'outline',
              debug_color: 'magenta',
            },
            privacy_masks: [
              {
                id: 'living_tv',
                target: 'region',
                approx_box: [0.02, 0.08, 0.24, 0.3],
                cover: 'black',
                frigate_mask: 'both',
              },
            ],
          },
          {
            serial: 'SN0000000002',
            mode: 'backfill',
            mask_tracking: {enabled: false, debug_overlay: 'grid', debug_color: 'cyan'},
            privacy_masks: [
              {
                id: 'public_sidewalk',
                target: 'region',
                approx_box: [0, 0, 1, 0.22],
                cover: 'none',
                frigate_mask: 'objects',
              },
            ],
          },
          {
            serial: 'SN0000000003',
            privacy_masks: [],
          },
        ],
      })
    );
  });

  it('rejects invalid mask_tracking values, env-only BRIDGE_MASK_* keys, and unknown nested keys in one pass', () => {
    // Verify: validateConfig rejects BRIDGE_MASK_* / env-only keys and invalid mask_tracking fields in one pass.
    assert.throws(
      () =>
        validateConfig({
          BRIDGE_MASK_MODEL_PATH: '/config/models/custom.onnx',
          mask_model_path: '/config/models/custom.onnx',
          BRIDGE_MASK_DETECTOR_URL: 'http://detector:8090/detect',
          BRIDGE_MASK_DETECTOR_TOKEN: 'secret',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: 5000,
          mask_detector_url: 'http://detector:8090/detect',
          privacy_masks: [],
          mask_tracking: {
            enabled: 'yes',
            detector: 'vlm',
            fallback_detector: 'http',
            probe_interval_secs: 0.5,
            settle_secs: 0.1,
            miss_threshold: 0,
            worker_idle_unload_secs: -1,
            debug_overlay: 'verbose',
            debug_color: 'green',
            ir_mode: 'invalid_ir',
            ir_confidence_boost: 0.9,
            BRIDGE_MASK_MODEL_PATH: '/config/models/custom.onnx',
            BRIDGE_MASK_DETECTOR_URL: 'http://detector:8090/detect',
            unknown_tracking_key: true,
          },
          cameras: [
            {
              serial: 'SN0000000010',
              BRIDGE_MASK_MODEL_PATH: '/config/models/custom.onnx',
              BRIDGE_MASK_DETECTOR_TOKEN: 'secret',
              mask_tracking: 'invalid',
              privacy_masks: 'not-an-array',
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /unknown key "BRIDGE_MASK_MODEL_PATH"/);
        assert.match(msg, /unknown key "mask_model_path"/);
        assert.match(msg, /unknown key "BRIDGE_MASK_DETECTOR_URL"/);
        assert.match(msg, /unknown key "BRIDGE_MASK_DETECTOR_TOKEN"/);
        assert.match(msg, /unknown key "BRIDGE_MASK_DETECTOR_TIMEOUT_MS"/);
        assert.match(msg, /unknown key "mask_detector_url"/);
        assert.match(msg, /unknown key "privacy_masks"/);
        assert.match(msg, /"mask_tracking\.enabled" must be a boolean/);
        assert.match(
          msg,
          /"mask_tracking\.detector" must be one of "static", "scene_shift", "onnx", "hybrid", or "http"/
        );
        assert.match(msg, /"mask_tracking\.fallback_detector" must be one of "none", "onnx", or "scene_shift"/);
        assert.match(msg, /"mask_tracking\.probe_interval_secs"/);
        assert.match(msg, /"mask_tracking\.settle_secs"/);
        assert.match(msg, /"mask_tracking\.miss_threshold"/);
        assert.match(msg, /"mask_tracking\.worker_idle_unload_secs"/);
        assert.match(msg, /"mask_tracking\.debug_overlay"/);
        assert.match(msg, /"mask_tracking\.debug_color"/);
        assert.match(msg, /"mask_tracking\.ir_mode"/);
        assert.match(msg, /"mask_tracking\.ir_confidence_boost"/);
        assert.match(msg, /unknown mask_tracking key "mask_tracking\.BRIDGE_MASK_MODEL_PATH"/);
        assert.match(msg, /unknown mask_tracking key "mask_tracking\.BRIDGE_MASK_DETECTOR_URL"/);
        assert.match(msg, /unknown mask_tracking key "mask_tracking\.unknown_tracking_key"/);
        assert.match(msg, /unknown camera key "cameras\[0\]\.BRIDGE_MASK_MODEL_PATH"/);
        assert.match(msg, /unknown camera key "cameras\[0\]\.BRIDGE_MASK_DETECTOR_TOKEN"/);
        assert.match(msg, /cameras\[0\] "mask_tracking" must be a mapping/);
        assert.match(msg, /cameras\[0\] "privacy_masks" must be an array/);
        return true;
      }
    );
  });

  it('rejects invalid privacy_masks entries, duplicate IDs, bad approx_box, and region constraints in one pass', () => {
    // Verify: validateConfig reports missing id/target, bad approx_box, numeric bounds, duplicates, and region rules.
    assert.throws(
      () =>
        validateConfig({
          cameras: [
            {
              name: 'nursery_cam',
              rtsp_url: 'rtsp://192.0.2.20:554/live0',
              privacy_masks: [
                'not-a-mapping',
                {
                  id: 'bad/id.dot',
                  target: '   ',
                  detector: 'vlm',
                  search_scope: 'crop',
                  cover: 'blur',
                  frigate_mask: 'all',
                  min_confidence: 1.2,
                  max_instances: -1,
                  padding: 0.6,
                  frigate_bottom_pad: -0.05,
                  max_aspect_ratio_drift: -1,
                  max_area_ratio_drift: 99,
                  approx_box: [0.8, 0.1, 0.3, 0.2],
                  unknown_mask_key: true,
                },
                {
                  id: 'living_tv',
                  target: 'tv',
                  max_instances: 1.5,
                  min_confidence: 0,
                  approx_box: [0.1, 0.1, 0, 0.2],
                },
                {
                  id: 'LIVING_TV',
                  target: 'region',
                  detector: 'onnx',
                },
                {
                  id: 'static_no_box',
                  target: 'tv',
                  detector: 'static',
                },
                {
                  id: 'shift_no_box',
                  target: 'tv',
                  detector: 'scene_shift',
                },
                {
                  id: 'hint_no_box',
                  target: 'tv',
                  search_scope: 'hint_region',
                },
              ],
            },
            {
              serial: 'SN0000000020',
              mask_tracking: {detector: 'onnx'},
              privacy_masks: [
                {
                  id: 'inherited_onnx_region',
                  target: 'region',
                  approx_box: [0.1, 0.1, 0.2, 0.2],
                },
              ],
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[0\] must be a mapping/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "id" contains unsafe characters/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "target" must be a non-empty string/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "detector"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "search_scope"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "cover"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "frigate_mask"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "min_confidence"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "max_instances"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "padding"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "frigate_bottom_pad"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "max_aspect_ratio_drift"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "max_area_ratio_drift"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "approx_box"/);
        assert.match(msg, /unknown privacy_masks key "cameras\[0\]\.privacy_masks\[1\]\.unknown_mask_key"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[2\] "max_instances"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[2\] "min_confidence"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[2\] "approx_box"/);
        assert.match(msg, /duplicate privacy_masks id "LIVING_TV" at cameras\[0\]\.privacy_masks\[3\]/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[3\] target "region" cannot use detector "onnx"/);
        assert.match(
          msg,
          /cameras\[0\]\.privacy_masks\[3\] "approx_box" or "polygon" is required when target is "region"/
        );
        assert.match(
          msg,
          /cameras\[0\]\.privacy_masks\[4\] "approx_box" or "polygon" is required for detector "static"/
        );
        assert.match(
          msg,
          /cameras\[0\]\.privacy_masks\[5\] "approx_box" or "polygon" is required for detector "scene_shift"/
        );
        assert.match(
          msg,
          /cameras\[0\]\.privacy_masks\[6\] "approx_box" or "polygon" is required when search_scope is "hint_region"/
        );
        assert.match(msg, /cameras\[1\]\.privacy_masks\[0\] target "region" cannot use detector "onnx"/);
        return true;
      }
    );

    assert.throws(
      () =>
        validateConfig({
          mask_tracking: {miss_threshold: 2.5, worker_idle_unload_secs: 300.5},
          cameras: [
            {
              serial: 'SN0000000030',
              privacy_masks: [
                {},
                {id: 'neg_x', target: 'tv', approx_box: [-0.01, 0.1, 0.2, 0.2]},
                {id: 'short_box', target: 'tv', approx_box: [0.1, 0.1, 0.2]},
                {id: 'nan_box', target: 'tv', approx_box: [0.1, Number.NaN, 0.2, 0.2]},
                {id: 'tall_box', target: 'tv', approx_box: [0.1, 0.8, 0.2, 0.3]},
              ],
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /"mask_tracking\.miss_threshold"/);
        assert.match(msg, /"mask_tracking\.worker_idle_unload_secs"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[0\] "id" must be a non-empty string/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[0\] "target" must be a non-empty string/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "approx_box"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[2\] "approx_box"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[3\] "approx_box"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[4\] "approx_box"/);
        return true;
      }
    );
  });

  it('validates arbitrary N-point polygon privacy_masks entries and accepts polygon without approx_box', () => {
    // Verify: polygon accepts >= 3 normalized [x, y] pairs with non-zero area (alone or with approx_box)
    // across static, scene_shift, hint_region, and onnx, while rejecting < 3 points, out-of-range, or collinear shapes.
    assert.doesNotThrow(() =>
      validateConfig({
        cameras: [
          {
            name: 'poly_cam',
            rtsp_url: 'rtsp://192.0.2.40:554/live0',
            privacy_masks: [
              {
                id: 'angled_window',
                target: 'region',
                detector: 'static',
                polygon: [
                  [0.05, 0.1],
                  [0.32, 0.06],
                  [0.3, 0.42],
                  [0.04, 0.38],
                ],
              },
              {
                id: 'l_shaped_mirror',
                target: 'region',
                detector: 'scene_shift',
                polygon: [
                  [0.5, 0.1],
                  [0.8, 0.1],
                  [0.8, 0.25],
                  [0.65, 0.25],
                  [0.65, 0.5],
                  [0.5, 0.5],
                ],
              },
              {
                id: 'angled_tv',
                target: 'tv',
                detector: 'onnx',
                search_scope: 'hint_region',
                polygon: [
                  [0.4, 0.2],
                  [0.7, 0.18],
                  [0.72, 0.48],
                  [0.42, 0.5],
                ],
              },
            ],
          },
        ],
      })
    );

    assert.throws(
      () =>
        validateConfig({
          cameras: [
            {
              serial: 'SN0000000031',
              privacy_masks: [
                {
                  id: 'too_few',
                  target: 'region',
                  polygon: [
                    [0.1, 0.1],
                    [0.2, 0.2],
                  ],
                },
                {
                  id: 'out_of_bounds',
                  target: 'region',
                  polygon: [
                    [0.1, 0.1],
                    [1.2, 0.1],
                    [0.5, 0.5],
                  ],
                },
                {
                  id: 'collinear',
                  target: 'region',
                  polygon: [
                    [0.1, 0.1],
                    [0.2, 0.2],
                    [0.3, 0.3],
                  ],
                },
                {
                  id: 'bad_point',
                  target: 'tv',
                  polygon: [
                    [0.1, 0.1, 0.2],
                    [0.3, 0.1],
                    [0.2, 0.3],
                  ],
                },
              ],
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[0\] "polygon"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] "polygon"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[2\] "polygon"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[3\] "polygon"/);
        return true;
      }
    );
  });

  it('validates Layer 2 detector: http and fallback_detector options and rejects region/http mismatches', () => {
    // Verify: validateConfig accepts detector "http" and fallback_detector "none"|"onnx"|"scene_shift"
    // across top-level and per-camera mask_tracking, and rejects invalid fallback values or region+http pairs.
    assert.doesNotThrow(() =>
      validateConfig({
        mask_tracking: {
          detector: 'http',
          fallback_detector: 'none',
        },
        cameras: [
          {
            name: 'playroom_cam',
            rtsp_url: 'rtsp://192.0.2.21:554/live0',
            mask_tracking: {
              detector: 'http',
              fallback_detector: 'onnx',
              probe_interval_secs: 4,
              settle_secs: 2.5,
            },
            privacy_masks: [
              {
                id: 'wall_tv',
                target: 'television screen',
                cover: 'frost',
                frigate_mask: 'motion',
                padding: 0.04,
              },
              {
                id: 'hallway_mirror',
                target: 'wall mirror',
                detector: 'http',
                approx_box: [0.05, 0.1, 0.18, 0.55],
                cover: 'black',
                frigate_mask: 'none',
              },
              {
                id: 'fixed_corner',
                target: 'region',
                detector: 'static',
                approx_box: [0.8, 0.05, 0.15, 0.2],
              },
            ],
          },
          {
            serial: 'SN0000000041',
            mask_tracking: {
              fallback_detector: 'scene_shift',
            },
            privacy_masks: [
              {
                id: 'bedroom_window',
                target: 'bedroom window',
                detector: 'http',
              },
            ],
          },
        ],
      })
    );

    assert.throws(
      () =>
        validateConfig({
          cameras: [
            {
              name: 'bad_http_cam',
              rtsp_url: 'rtsp://192.0.2.22:554/live0',
              mask_tracking: {
                detector: 'http',
                fallback_detector: 'hybrid',
              },
              privacy_masks: [
                {
                  id: 'inherited_http_region',
                  target: 'region',
                  approx_box: [0.1, 0.1, 0.2, 0.2],
                },
                {
                  id: 'explicit_http_region',
                  target: 'region',
                  detector: 'http',
                  approx_box: [0.2, 0.2, 0.2, 0.2],
                },
                {
                  id: 'http_hint_no_box',
                  target: 'television screen',
                  detector: 'http',
                  search_scope: 'hint_region',
                  fallback_detector: 'onnx',
                },
              ],
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(
          msg,
          /cameras\[0\] "mask_tracking\.fallback_detector" must be one of "none", "onnx", or "scene_shift"/
        );
        assert.match(msg, /cameras\[0\]\.privacy_masks\[0\] target "region" cannot use detector "http"/);
        assert.match(msg, /cameras\[0\]\.privacy_masks\[1\] target "region" cannot use detector "http"/);
        assert.match(
          msg,
          /cameras\[0\]\.privacy_masks\[2\] "approx_box" or "polygon" is required when search_scope is "hint_region"/
        );
        assert.match(msg, /unknown privacy_masks key "cameras\[0\]\.privacy_masks\[2\]\.fallback_detector"/);
        return true;
      }
    );
  });

  it('allows probe_interval_secs=0 and [1..3600] while rejecting negative and (0, 1) values', () => {
    // Verify: validateConfig accepts probe_interval_secs 0, 1, and 3600 globally and per camera,
    // while rejecting -1, 0.5, 3601, and non-numeric values.
    assert.doesNotThrow(() =>
      validateConfig({
        mask_tracking: {probe_interval_secs: 0},
        cameras: [
          {name: 'event_cam', rtsp_url: 'rtsp://192.0.2.20:554/live0'},
          {
            name: 'min_cam',
            rtsp_url: 'rtsp://192.0.2.21:554/live0',
            mask_tracking: {probe_interval_secs: 1},
          },
          {
            name: 'max_cam',
            rtsp_url: 'rtsp://192.0.2.22:554/live0',
            mask_tracking: {probe_interval_secs: 3600},
          },
          {
            name: 'cam_zero',
            rtsp_url: 'rtsp://192.0.2.23:554/live0',
            mask_tracking: {probe_interval_secs: 0},
          },
        ],
      })
    );

    for (const badVal of [-1, 0.5, 3601, '0', false]) {
      assert.throws(
        () =>
          validateConfig({
            mask_tracking: {probe_interval_secs: badVal},
            cameras: [{name: 'bad_probe', rtsp_url: 'rtsp://192.0.2.24:554/live0'}],
          }),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /"mask_tracking\.probe_interval_secs"/);
          return true;
        },
        'Expected probe_interval_secs=' + String(badVal) + ' to be rejected'
      );
    }
  });

  it('Verify: validates top-level and per-camera ptz mappings and rejects invalid ptz fields in one pass', () => {
    assert.doesNotThrow(() =>
      validateConfig({
        ptz: {
          enabled: 'auto',
          step_ms: 700,
          max_steps: 15,
          presets: 4,
          home_preset: null,
          expose_calibrate: false,
        },
        cameras: [
          {
            serial: 'SN0000000510',
            ptz: {
              enabled: true,
              step_ms: 1200,
              max_steps: 20,
              presets: 6,
              home_preset: 1,
              expose_calibrate: true,
            },
          },
          {
            serial: 'SN0000000511',
            ptz: {enabled: false},
          },
        ],
      })
    );

    assert.throws(
      () =>
        validateConfig({
          ptz: {
            enabled: 'invalid',
            step_ms: 100,
            max_steps: 61,
            presets: 0,
            home_preset: 9,
            expose_calibrate: 1,
            bogus_ptz: true,
          },
          cameras: [
            {
              serial: 'SN0000000512',
              ptz: ['not_a_mapping'],
            },
          ],
        }),
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /"ptz\.enabled" must be "auto" or a boolean/);
        assert.match(msg, /"ptz\.step_ms" must be an integer between 250 and 5000/);
        assert.match(msg, /"ptz\.max_steps" must be an integer between 1 and 60/);
        assert.match(msg, /"ptz\.presets" must be an integer between 1 and 8/);
        assert.match(msg, /"ptz\.home_preset" must be null or an integer between 1 and 8/);
        assert.match(msg, /"ptz\.expose_calibrate" must be a boolean/);
        assert.match(msg, /unknown ptz key "ptz\.bogus_ptz"/);
        assert.match(msg, /cameras\[0\] "ptz" must be a mapping/);
        return true;
      }
    );
  });
});
