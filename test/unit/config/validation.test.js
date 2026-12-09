// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for single-pass YAML schema validation, narrowing predicates, and deploy schema/example parity
 * (src/config/validation.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jsYaml = require('js-yaml');

const {REPO_ROOT} = require('../../helpers/test-env');
const configRoot = require('../../../src/config');
const {BACKFILL_DELAY_MS, isConfigRootMapping, isCameraConfigEntry} = require('../../../src/config');
const {BridgeConfigBuilder} = require('../../../src/config/builder');
const {getEventPriority, resolveCameraMode} = require('../../../src/config/resolvers');
const {validateConfig} = require('../../../src/config/validation');

describe('Configuration Schema Validation & Example Parity (src/config/validation.js)', () => {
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

      const {isTrackedPropertyEvent, extractRecognizedPerson} = require('../../../src/services/eufy-client');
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

    const built = new BridgeConfigBuilder({cameras: [{serial: 'SN0000000402', mode: 'backfill'}]}, {}).build();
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
});
