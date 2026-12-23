// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for BridgeConfigBuilder, resolveCameraConfig, and deploy/config.schema.json default & bound parity
 * (src/infra/config/builder.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jsYaml = require('js-yaml');

const {REPO_ROOT} = require('../../../helpers/test-env');
const {
  MS_PER_SECOND,
  CARD_THEMES,
  CARD_POSITIONS,
  SLEEP_SCREENS,
  CAMERA_MODES,
  POWER_MODES,
  STREAMING_QUALITIES,
  MIN_TELEMETRY_POLL_SECS,
  MAX_TELEMETRY_POLL_SECS,
  DEFAULT_TELEMETRY_POLL_SECS,
  MIN_VIEW_COOLDOWN_SECS,
  MAX_VIEW_COOLDOWN_SECS,
  DEFAULT_VIEW_COOLDOWN_SECS,
  MIN_BACKFILL_DELAY_SECS,
  MAX_BACKFILL_DELAY_SECS,
  DEFAULT_BACKFILL_DELAY_SECS,
  MIN_SNAP_CAPTURE_DELAY_SECS,
  MAX_SNAP_CAPTURE_DELAY_SECS,
  DEFAULT_SNAP_CAPTURE_DELAY_SECS,
  MASK_DETECTORS,
  MASK_FALLBACK_DETECTORS,
  MASK_IR_MODES,
  MASK_COVERS,
  MASK_FRIGATE_MODES,
  MASK_SEARCH_SCOPES,
  MASK_DEBUG_OVERLAYS,
  MASK_DEBUG_COLORS,
} = require('../../../../src/infra/config/constants');
const {CameraConfig} = require('../../../../src/infra/config/camera-config');
const {
  DEFAULT_PTZ_CONFIG,
  DISABLED_DIRECT_PTZ_CONFIG,
  resolveRootPtzConfig,
} = require('../../../../src/infra/config/ptz-config');
const {validateConfig} = require('../../../../src/infra/config/validation');
const {resolveRootMaskTrackingConfig, resolvePrivacyMasksConfig} = require('../../../../src/infra/config/resolvers');
const {BridgeConfigBuilder, resolveCameraConfig} = require('../../../../src/infra/config/builder');
const {log} = require('../../../../src/infra/logger');

describe('BridgeConfigBuilder, resolveCameraConfig & Schema Parity (src/infra/config/builder.js)', () => {
  it('keeps every deploy/config.schema.json top-level and camera default equal to the builder default', () => {
    // Regression: backfill_delay_secs drifted between config.js, the schema, the examples, and the README
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'deploy/config.schema.json'), 'utf8'));
    const built = new BridgeConfigBuilder({
      cameras: [{serial: 'T8161T0000000000'}],
    }).build();
    const cam = built.cameras[0];
    const customCam = new BridgeConfigBuilder({
      cameras: [{serial: 'T8161T0000000001', mode: 'custom', power_mode: 'custom'}],
    }).build().cameras[0];
    const MS = 1000;
    // Schema key -> value resolved when the key is omitted from config.yaml.
    const topDefaults = {
      width: built.width,
      height: built.height,
      live_fps: built.live_fps,
      idle_fps: built.idle_fps,
      audio: built.audio,
      card_theme: cam.cardConfig.theme,
      card_position: cam.cardConfig.position,
      sleep_screen: cam.cardConfig.sleepScreen,
      card_show_on_live: built.card_show_on_live,
      card_frigate_mask: built.card_frigate_mask,
      preserve_aspect_ratio: built.preserve_aspect_ratio,
      startup_snapshot: built.startup_snapshot,
      instant_event_snapshot: built.instant_event_snapshot,
      snapshot_capture_delay_secs: built.snapDelayMs / MS,
      hold_secs: cam.timers.holdMs / MS,
      stream_max_secs: built.maxMs / MS,
      frigate_event_secs: cam.timers.eventSecs,
      end_early: cam.timers.letEufyDecideEnd,
      idle_timeout_secs: built.earlySleepMs / MS,
      view_linger_secs: built.lingerMs / MS,
      view_max_secs: built.viewMaxMs / MS,
      view_cooldown_secs: built.cooldownMs / MS,
      view_has_priority: built.view_has_priority,
      use_rtsp: built.use_rtsp,
      backfill_enabled: built.backfill_enabled,
      backfill_delay_secs: built.backfillDelayMs / MS,
      power_mode: built.power_mode,
      track_stuck_spotlight: built.track_stuck_spotlight,
      streaming_quality: built.streaming_quality,
      low_battery_threshold: built.low_battery_threshold,
      critical_battery_threshold: built.critical_battery_threshold,
      low_battery_hold_secs: built.lowBatHoldMs / MS,
      low_battery_wake_on_view: built.low_battery_wake_on_view,
      telemetry_poll_secs: built.telemetryPollMs / MS,
      offline_grace_secs: built.offlineGraceMs / MS,
      telemetry: cam.telemetryConfig.enabled,
      forward_face_names: built.forward_face_names,
      ring_label: built.ring_label,
    };
    const cameraDefaults = {
      mode: cam.timers.mode,
      priority: cam.priority,
      use_rtsp: cam.timers.useRtsp,
      backfill_only: cam.timers.alwaysBackfill,
      backfill_enabled: cam.timers.backfillDownloads,
      hold_secs: cam.timers.holdMs / MS,
      stream_max_secs: cam.timers.maxMs / MS,
      frigate_event_secs: cam.timers.eventSecs,
      end_early: cam.timers.letEufyDecideEnd,
      idle_timeout_secs: cam.timers.earlySleepMs / MS,
      view_linger_secs: cam.timers.lingerMs / MS,
      view_max_secs: cam.timers.viewMaxMs / MS,
      low_battery_threshold: cam.timers.lowBatThreshold,
      critical_battery_threshold: cam.timers.criticalBatThreshold,
      low_battery_hold_secs: cam.timers.lowBatHoldMs / MS,
      low_battery_wake_on_view: cam.timers.lowBatWakeOnView,
      power_mode: cam.hwRecordingConfig.powerMode,
      track_stuck_spotlight: cam.trackStuckSpotlight,
      recording_retrigger_interval: customCam.hwRecordingConfig.recordingRetriggerInterval,
      streaming_quality: cam.hwRecordingConfig.streamingQuality,
      card_theme: cam.cardConfig.theme,
      card_position: cam.cardConfig.position,
      sleep_screen: cam.cardConfig.sleepScreen,
      card_show_on_live: cam.cardShowOnLive,
      card_frigate_mask: cam.autoFrigateMask,
      preserve_aspect_ratio: cam.preserveAspect,
      startup_snapshot: cam.startupSnapshot,
      offline_grace_secs: cam.timers.offlineGraceMs / MS,
      telemetry: cam.telemetryConfig.enabled,
    };
    // Keys whose schema default is documentation only, with the reason the builder value cannot be compared.
    const exemptKeys = new Set([
      'trigger_events', // array in the schema, resolved to a Set of triggers
    ]);
    /** @param {Record<string, unknown>} prop */
    const effectiveDefault = (prop) =>
      prop.default !== undefined
        ? prop.default
        : typeof prop.$ref === 'string'
          ? schema.definitions[String(prop.$ref.split('/').pop())].default
          : undefined;
    /**
     * @param {string} scopeLabel
     * @param {Record<string, Record<string, unknown>>} properties
     * @param {Record<string, unknown>} resolvedMap
     */
    const assertDefaultParity = (scopeLabel, properties, resolvedMap) => {
      for (const [key, prop] of Object.entries(properties)) {
        const schemaDefault = effectiveDefault(prop);
        if (schemaDefault === undefined || exemptKeys.has(key)) {
          continue;
        }
        assert.ok(
          key in resolvedMap,
          scopeLabel + ' schema default for "' + key + '" has no resolved-default mapping or exemption'
        );
        assert.deepEqual(
          resolvedMap[key],
          schemaDefault,
          scopeLabel + ' schema default for "' + key + '" must match the config builder default'
        );
      }
    };

    assertDefaultParity('top-level', schema.properties, topDefaults);
    assertDefaultParity('camera', schema.definitions.camera.properties, cameraDefaults);
  });

  it(
    'keeps deploy/config.schema.json bounds, enums, even-pixel rules, and key sets in sync with ' +
      'src/infra/config and deploy/config.example.full.yaml',
    () => {
      // Verify deploy/config.schema.json bounds, enums, even-pixel rules, and key sets match src/infra/config
      // and full YAML example
      const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'deploy/config.schema.json'), 'utf8'));
      const full = /** @type {Record<string, unknown> & { cameras: Array<Record<string, unknown>> }} */ (
        jsYaml.load(fs.readFileSync(path.join(REPO_ROOT, 'deploy/config.example.full.yaml'), 'utf8'))
      );
      const MS = 1000;
      /** @param {Record<string, unknown>} prop @returns {Record<string, unknown>} */
      const deref = (prop) =>
        typeof prop.$ref === 'string' ? schema.definitions[String(prop.$ref.split('/').pop())] : prop;
      /** @param {Record<string, unknown>} overrides */
      const buildTop = (overrides) =>
        new BridgeConfigBuilder({
          cameras: [{serial: 'T8161T0000000000'}],
          ...overrides,
        }).build();
      /** @param {Record<string, unknown>} camOverrides */
      const buildCam = (camOverrides) =>
        new BridgeConfigBuilder({
          cameras: [{serial: 'T8161T0000000000', ...camOverrides}],
        }).build().cameras[0];

      /** @type {Record<string, (v: number) => number|null>} */
      const topResolvers = {
        width: (v) => buildTop({width: v}).width,
        height: (v) => buildTop({height: v}).height,
        live_fps: (v) => buildTop({live_fps: v, idle_fps: 1}).live_fps,
        idle_fps: (v) => buildTop({live_fps: 60, idle_fps: v}).idle_fps,
        snapshot_capture_delay_secs: (v) => buildTop({snapshot_capture_delay_secs: v}).snapDelayMs / MS,
        hold_secs: (v) =>
          buildTop({hold_secs: v, stream_max_secs: 86400, low_battery_hold_secs: 5}).cameras[0].timers.holdMs / MS,
        stream_max_secs: (v) => buildTop({hold_secs: 5, stream_max_secs: v}).maxMs / MS,
        frigate_event_secs: (v) => buildTop({frigate_event_secs: v}).cameras[0].timers.eventSecs,
        idle_timeout_secs: (v) => buildTop({idle_timeout_secs: v}).earlySleepMs / MS,
        view_linger_secs: (v) => buildTop({view_linger_secs: v, view_max_secs: 86400}).lingerMs / MS,
        view_max_secs: (v) => buildTop({view_linger_secs: 5, view_max_secs: v}).viewMaxMs / MS,
        view_cooldown_secs: (v) => buildTop({view_cooldown_secs: v}).cooldownMs / MS,
        backfill_delay_secs: (v) => buildTop({backfill_delay_secs: v}).backfillDelayMs / MS,
        low_battery_threshold: (v) =>
          buildTop({critical_battery_threshold: 1, low_battery_threshold: v}).low_battery_threshold,
        critical_battery_threshold: (v) =>
          buildTop({low_battery_threshold: 99, critical_battery_threshold: v}).critical_battery_threshold,
        low_battery_hold_secs: (v) => buildTop({hold_secs: 3600, low_battery_hold_secs: v}).lowBatHoldMs / MS,
        telemetry_poll_secs: (v) => buildTop({telemetry_poll_secs: v}).telemetryPollMs / MS,
        offline_grace_secs: (v) => buildTop({offline_grace_secs: v}).offlineGraceMs / MS,
      };
      /** @type {Record<string, (v: number) => number|null>} */
      const camResolvers = {
        priority: (v) => buildCam({priority: v}).priority,
        hold_secs: (v) => buildCam({hold_secs: v, stream_max_secs: 86400, low_battery_hold_secs: 5}).timers.holdMs / MS,
        stream_max_secs: (v) => buildCam({hold_secs: 5, stream_max_secs: v}).timers.maxMs / MS,
        frigate_event_secs: (v) => buildCam({frigate_event_secs: v}).timers.eventSecs,
        idle_timeout_secs: (v) => buildCam({idle_timeout_secs: v}).timers.earlySleepMs / MS,
        view_linger_secs: (v) => buildCam({view_linger_secs: v, view_max_secs: 86400}).timers.lingerMs / MS,
        view_max_secs: (v) => buildCam({view_linger_secs: 5, view_max_secs: v}).timers.viewMaxMs / MS,
        low_battery_threshold: (v) =>
          buildCam({critical_battery_threshold: 1, low_battery_threshold: v}).timers.lowBatThreshold,
        critical_battery_threshold: (v) =>
          buildCam({low_battery_threshold: 99, critical_battery_threshold: v}).timers.criticalBatThreshold,
        low_battery_hold_secs: (v) => buildCam({hold_secs: 3600, low_battery_hold_secs: v}).timers.lowBatHoldMs / MS,
        recording_clip_length: (v) =>
          buildCam({mode: 'custom', power_mode: 'custom', end_early: true, recording_clip_length: v}).hwRecordingConfig
            .recordingClipLength,
        recording_retrigger_interval: (v) =>
          buildCam({mode: 'custom', power_mode: 'custom', recording_retrigger_interval: v}).hwRecordingConfig
            .recordingRetriggerInterval,
        offline_grace_secs: (v) => buildCam({offline_grace_secs: v}).timers.offlineGraceMs / MS,
      };

      /**
       * @param {string} scopeLabel
       * @param {Record<string, Record<string, unknown>>} properties
       * @param {Record<string, (v: number) => number|null>} resolvers
       */
      const assertBoundParity = (scopeLabel, properties, resolvers) => {
        for (const [key, rawProp] of Object.entries(properties)) {
          const prop = deref(rawProp);
          if (typeof prop.minimum !== 'number' || typeof prop.maximum !== 'number') {
            continue;
          }
          assert.ok(key in resolvers, scopeLabel + ' numeric property "' + key + '" missing bound parity resolver');
          const resolve = resolvers[key];
          assert.equal(
            resolve(prop.minimum - 2),
            prop.minimum,
            scopeLabel + ' "' + key + '" minimum (' + prop.minimum + ') must match src/infra/config clamp floor'
          );
          assert.equal(
            resolve(prop.maximum + 2),
            prop.maximum,
            scopeLabel + ' "' + key + '" maximum (' + prop.maximum + ') must match src/infra/config clamp ceiling'
          );
        }
      };
      assertBoundParity('top-level', schema.properties, topResolvers);
      assertBoundParity('camera', schema.definitions.camera.properties, camResolvers);

      // Even-integer requirement for YUV420p dimensions
      assert.equal(schema.properties.width.multipleOf, 2);
      assert.equal(schema.properties.height.multipleOf, 2);
      assert.equal(buildTop({width: 1281}).width, 1280);
      assert.equal(buildTop({height: 721}).height, 720);

      // Enum parity with src/infra/config
      assert.deepEqual(deref(schema.properties.card_theme).enum, Object.values(CARD_THEMES));
      assert.deepEqual(
        new Set(/** @type {string[]} */ (deref(schema.properties.card_position).enum)),
        new Set(Object.values(CARD_POSITIONS))
      );
      assert.deepEqual(deref(schema.properties.sleep_screen).enum, Object.values(SLEEP_SCREENS));
      assert.deepEqual(new Set(schema.definitions.camera.properties.mode.enum), new Set(Object.values(CAMERA_MODES)));
      assert.deepEqual(deref(schema.properties.power_mode).enum, Object.values(POWER_MODES));
      assert.deepEqual(deref(schema.properties.streaming_quality).enum, Object.values(STREAMING_QUALITIES));
      assert.equal(schema.definitions.camera.properties.station_serial.minLength, 1);

      // Every top-level schema key is accepted by validateConfig and illustrated in deploy/config.example.full.yaml
      for (const key of Object.keys(schema.properties)) {
        assert.ok(key in full, 'deploy/config.example.full.yaml missing top-level schema key: ' + key);
      }
      assert.doesNotThrow(() => validateConfig(full));
      const frontDoorbell = full.cameras.find((c) => c.name === 'front_doorbell');
      assert.ok(frontDoorbell && frontDoorbell.frigate_event_secs === 20);

      // Verify nested maskTracking and privacyMask schema defaults, bounds, enums, and full-example coverage
      assert.ok(schema.properties.mask_tracking, 'schema missing top-level mask_tracking');
      assert.ok(schema.definitions.camera.properties.mask_tracking, 'schema missing camera mask_tracking');
      assert.ok(schema.definitions.camera.properties.privacy_masks, 'schema missing camera privacy_masks');
      const maskTrackingDef = schema.definitions.maskTracking;
      const privacyMaskDef = schema.definitions.privacyMask;
      assert.ok(maskTrackingDef, 'schema missing definitions.maskTracking');
      assert.ok(privacyMaskDef, 'schema missing definitions.privacyMask');

      const rootMaskDefaults = resolveRootMaskTrackingConfig({});
      assert.equal(maskTrackingDef.properties.fallback_detector.default, rootMaskDefaults.fallbackDetector);
      assert.equal(maskTrackingDef.properties.probe_interval_secs.default, rootMaskDefaults.probeIntervalMs / MS);
      assert.equal(maskTrackingDef.properties.settle_secs.default, rootMaskDefaults.settleMs / MS);
      assert.equal(maskTrackingDef.properties.miss_threshold.default, rootMaskDefaults.missThreshold);
      assert.equal(
        maskTrackingDef.properties.worker_idle_unload_secs.default,
        rootMaskDefaults.workerIdleUnloadMs / MS
      );
      assert.equal(maskTrackingDef.properties.debug_overlay.default, rootMaskDefaults.debugOverlay);
      assert.equal(maskTrackingDef.properties.debug_color.default, rootMaskDefaults.debugColor);
      assert.equal(maskTrackingDef.properties.ir_mode.default, rootMaskDefaults.irMode);
      assert.equal(maskTrackingDef.properties.ir_confidence_boost.default, rootMaskDefaults.irConfidenceBoost);

      assert.deepEqual(maskTrackingDef.properties.detector.enum, Object.values(MASK_DETECTORS));
      assert.deepEqual(maskTrackingDef.properties.fallback_detector.enum, Object.values(MASK_FALLBACK_DETECTORS));
      assert.deepEqual(maskTrackingDef.properties.debug_overlay.enum, Object.values(MASK_DEBUG_OVERLAYS));
      assert.deepEqual(maskTrackingDef.properties.debug_color.enum, Object.values(MASK_DEBUG_COLORS));
      assert.deepEqual(maskTrackingDef.properties.ir_mode.enum, Object.values(MASK_IR_MODES));

      assertBoundParity('mask_tracking', maskTrackingDef.properties, {
        settle_secs: (v) => resolveRootMaskTrackingConfig({mask_tracking: {settle_secs: v}}).settleMs / MS,
        miss_threshold: (v) => resolveRootMaskTrackingConfig({mask_tracking: {miss_threshold: v}}).missThreshold,
        worker_idle_unload_secs: (v) =>
          resolveRootMaskTrackingConfig({mask_tracking: {worker_idle_unload_secs: v}}).workerIdleUnloadMs / MS,
        ir_confidence_boost: (v) =>
          resolveRootMaskTrackingConfig({mask_tracking: {ir_confidence_boost: v}}).irConfidenceBoost,
      });

      const probeSchema = maskTrackingDef.properties.probe_interval_secs;
      assert.ok(Array.isArray(probeSchema.oneOf), 'probe_interval_secs schema must use oneOf for 0 or [1..3600]');
      assert.ok(
        probeSchema.oneOf.some((/** @type {Record<string, unknown>} */ b) => b.type === 'number' && b.const === 0),
        'probe_interval_secs schema must permit numeric 0'
      );
      const probeRange = probeSchema.oneOf.find(
        (/** @type {Record<string, unknown>} */ b) => typeof b.minimum === 'number' && typeof b.maximum === 'number'
      );
      assert.ok(probeRange, 'probe_interval_secs schema must define a [1..3600] numeric range branch');
      assert.equal(resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: 0}}).probeIntervalMs / MS, 0);
      assert.equal(
        resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: probeRange.minimum - 0.5}})
          .probeIntervalMs / MS,
        probeRange.minimum
      );
      assert.equal(
        resolveRootMaskTrackingConfig({mask_tracking: {probe_interval_secs: probeRange.maximum + 2}}).probeIntervalMs /
          MS,
        probeRange.maximum
      );

      const defaultPrivacyMask = resolvePrivacyMasksConfig({
        privacy_masks: [{id: 'living_tv', target: 'tv'}],
      })[0];
      assert.equal(privacyMaskDef.properties.search_scope.default, defaultPrivacyMask.searchScope);
      assert.equal(privacyMaskDef.properties.min_confidence.default, defaultPrivacyMask.minConfidence);
      assert.equal(privacyMaskDef.properties.max_instances.default, defaultPrivacyMask.maxInstances);
      assert.equal(privacyMaskDef.properties.cover.default, defaultPrivacyMask.cover);
      assert.equal(privacyMaskDef.properties.frigate_mask.default, defaultPrivacyMask.frigateMask);
      assert.equal(privacyMaskDef.properties.padding.default, defaultPrivacyMask.padding);
      assert.equal(privacyMaskDef.properties.frigate_bottom_pad.default, defaultPrivacyMask.frigateBottomPad);
      assert.equal(privacyMaskDef.properties.max_aspect_ratio_drift.default, defaultPrivacyMask.maxAspectRatioDrift);
      assert.equal(privacyMaskDef.properties.max_area_ratio_drift.default, defaultPrivacyMask.maxAreaRatioDrift);

      assert.deepEqual(privacyMaskDef.properties.detector.enum, Object.values(MASK_DETECTORS));
      assert.deepEqual(privacyMaskDef.properties.search_scope.enum, Object.values(MASK_SEARCH_SCOPES));
      assert.deepEqual(privacyMaskDef.properties.cover.enum, Object.values(MASK_COVERS));
      assert.deepEqual(privacyMaskDef.properties.frigate_mask.enum, Object.values(MASK_FRIGATE_MODES));

      assertBoundParity('privacy_masks', privacyMaskDef.properties, {
        min_confidence: (v) =>
          resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', min_confidence: v}]})[0].minConfidence,
        max_instances: (v) =>
          resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', max_instances: v}]})[0].maxInstances,
        padding: (v) => resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', padding: v}]})[0].padding,
        frigate_bottom_pad: (v) =>
          resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', frigate_bottom_pad: v}]})[0]
            .frigateBottomPad,
        max_aspect_ratio_drift: (v) =>
          resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', max_aspect_ratio_drift: v}]})[0]
            .maxAspectRatioDrift,
        max_area_ratio_drift: (v) =>
          resolvePrivacyMasksConfig({privacy_masks: [{id: 'tv', target: 'tv', max_area_ratio_drift: v}]})[0]
            .maxAreaRatioDrift,
      });

      const maskedCam = full.cameras.find((c) => Array.isArray(c.privacy_masks) && c.privacy_masks.length > 0);
      assert.ok(maskedCam, 'deploy/config.example.full.yaml must include a camera with privacy_masks');
      assert.ok(maskedCam.mask_tracking, 'deploy/config.example.full.yaml must illustrate camera mask_tracking');
      assert.ok(privacyMaskDef.properties.polygon, 'schema missing privacyMask.properties.polygon');
      const exampleMasks = /** @type {Array<Record<string, unknown>>} */ (maskedCam.privacy_masks);
      assert.ok(
        exampleMasks.some((m) => Array.isArray(m.polygon) && m.polygon.length >= 3),
        'deploy/config.example.full.yaml must illustrate a polygon privacy mask'
      );
    }
  );

  it('builds frozen CameraConfig instances directly via resolveCameraConfig', () => {
    // Verify: resolveCameraConfig resolves identity, timers, triggers, card, telemetry, hardware recording,
    // ignored-option warnings, and CameraCapabilities directly into frozen CameraConfig instances.
    const rawCam = {
      serial: 'SN0000000420',
      name: 'porch_cam',
      mode: 'custom',
      power_mode: 'custom',
      hold_secs: 45,
      end_early: false,
      recording_retrigger_interval: 10,
      streaming_quality: 7,
      trigger_events: ['person', 'ring'],
      card_theme: 'glance',
      card_position: 'top-right',
      sleep_screen: 'slate',
      telemetry: {temperature: true},
    };
    const built = resolveCameraConfig(rawCam, {preserve_aspect_ratio: false});

    assert.equal(built instanceof CameraConfig, true);
    assert.equal(Object.isFrozen(built), true);
    assert.equal(Object.isFrozen(built.getCapabilities()), true);
    assert.equal('explicitSerial' in rawCam, false, 'resolveCameraConfig must not mutate input rawCam');
    assert.equal(built.getName(), 'porch_cam');
    assert.equal(built.getSerial(), 'SN0000000420');
    assert.equal(built.preserveAspect, false);
    assert.equal(built.timers.holdMs, 45000);
    assert.equal(built.hwRecordingConfig.powerWorkingMode, 2);
    assert.equal(built.hwRecordingConfig.recordingClipLength, 45);
    assert.equal(built.hwRecordingConfig.streamingQuality, 7);
    assert.equal(built.triggers.has('person') && built.triggers.has('ring'), true);
    assert.equal(built.cardConfig.theme, 'glance');
    assert.equal(built.cardConfig.position, 'top-right');
    assert.equal(built.cardConfig.sleepScreen, 'slate');
    assert.equal(built.telemetryConfig.temperature, true);
    assert.equal(built.getCapabilities().supportsPowerSync, true);

    const surveillanceRtsp = resolveCameraConfig({
      serial: 'SN0000000421',
      mode: 'rtsp',
      power_mode: 'surveillance',
    });
    assert.equal(surveillanceRtsp.getName(), 'SN0000000421');
    assert.equal(surveillanceRtsp.timers.holdMs, 60000);
    assert.equal(surveillanceRtsp.hwRecordingConfig.powerWorkingMode, 1);
    assert.equal(surveillanceRtsp.getCapabilities().supportsPowerSync, true);

    const directShorthand = resolveCameraConfig({
      name: 'direct_only',
      rtsp_url: 'rtsp://127.0.0.1:8554/ch0#backchannel=0',
    });
    assert.equal(directShorthand.rtsp_url, 'rtsp://127.0.0.1:8554/ch0');
    assert.equal(directShorthand.startupSnapshot, false);
    assert.equal(directShorthand.getCapabilities().usesEufyWs, false);
    assert.equal(directShorthand.getCapabilities().supportsRtspPull, true);

    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    try {
      const warnedCam = resolveCameraConfig({
        serial: 'SN0000000422',
        mode: 'p2p',
        use_rtsp: true,
        sleep_screen: 'black',
        startup_snapshot: true,
      });
      assert.equal(resolveCameraConfig(warnedCam), warnedCam);
    } finally {
      log.warn = origWarn;
    }
    assert.equal(warns.filter((w) => w.includes('ignoring use_rtsp=true')).length, 1);
    assert.equal(warns.filter((w) => w.includes('ignoring startup_snapshot=true')).length, 1);

    const viaResolver = resolveCameraConfig({serial: 'SN0000000423', mode: 'backfill'});
    assert.equal(resolveCameraConfig(viaResolver), viaResolver);
  });

  it('applies dedicated defaults and clamp bounds for global timer options in withTimersAndArbitration()', () => {
    // Verify: telemetry_poll_secs, view_cooldown_secs, backfill_delay_secs, and snapshot_capture_delay_secs resolve
    // their dedicated defaults and clamp bounds without altering runtime values.
    /** @param {Record<string, unknown>} [overrides] */
    const buildTimers = (overrides = {}) =>
      new BridgeConfigBuilder({
        cameras: [{serial: 'SN0000000424'}],
        ...overrides,
      })
        .withTimersAndArbitration()
        .build();

    const defaults = buildTimers();
    assert.equal(defaults.telemetryPollMs, DEFAULT_TELEMETRY_POLL_SECS * MS_PER_SECOND);
    assert.equal(defaults.telemetryPollMs, 300000);
    assert.equal(defaults.cooldownMs, DEFAULT_VIEW_COOLDOWN_SECS * MS_PER_SECOND);
    assert.equal(defaults.cooldownMs, 5000);
    assert.equal(defaults.backfillDelayMs, DEFAULT_BACKFILL_DELAY_SECS * MS_PER_SECOND);
    assert.equal(defaults.backfillDelayMs, 2000);
    assert.equal(defaults.snapDelayMs, DEFAULT_SNAP_CAPTURE_DELAY_SECS * MS_PER_SECOND);
    assert.equal(defaults.snapDelayMs, 3000);

    const clampedLow = buildTimers({
      telemetry_poll_secs: -10,
      view_cooldown_secs: -5,
      backfill_delay_secs: 0,
      snapshot_capture_delay_secs: -1,
    });
    assert.equal(clampedLow.telemetryPollMs, MIN_TELEMETRY_POLL_SECS * MS_PER_SECOND);
    assert.equal(clampedLow.telemetryPollMs, 0);
    assert.equal(clampedLow.cooldownMs, MIN_VIEW_COOLDOWN_SECS * MS_PER_SECOND);
    assert.equal(clampedLow.cooldownMs, 0);
    assert.equal(clampedLow.backfillDelayMs, MIN_BACKFILL_DELAY_SECS * MS_PER_SECOND);
    assert.equal(clampedLow.backfillDelayMs, 2000);
    assert.equal(clampedLow.snapDelayMs, MIN_SNAP_CAPTURE_DELAY_SECS * MS_PER_SECOND);
    assert.equal(clampedLow.snapDelayMs, 0);

    const clampedHigh = buildTimers({
      telemetry_poll_secs: 100000,
      view_cooldown_secs: 5000,
      backfill_delay_secs: 200,
      snapshot_capture_delay_secs: 90,
    });
    assert.equal(clampedHigh.telemetryPollMs, MAX_TELEMETRY_POLL_SECS * MS_PER_SECOND);
    assert.equal(clampedHigh.telemetryPollMs, 86400000);
    assert.equal(clampedHigh.cooldownMs, MAX_VIEW_COOLDOWN_SECS * MS_PER_SECOND);
    assert.equal(clampedHigh.cooldownMs, 3600000);
    assert.equal(clampedHigh.backfillDelayMs, MAX_BACKFILL_DELAY_SECS * MS_PER_SECOND);
    assert.equal(clampedHigh.backfillDelayMs, 120000);
    assert.equal(clampedHigh.snapDelayMs, MAX_SNAP_CAPTURE_DELAY_SECS * MS_PER_SECOND);
    assert.equal(clampedHigh.snapDelayMs, 60000);

    const inRange = buildTimers({
      telemetry_poll_secs: 600,
      view_cooldown_secs: 12.5,
      backfill_delay_secs: 7.5,
      snapshot_capture_delay_secs: 4.5,
    });
    assert.equal(inRange.telemetryPollMs, 600000);
    assert.equal(inRange.cooldownMs, 12500);
    assert.equal(inRange.backfillDelayMs, 7500);
    assert.equal(inRange.snapDelayMs, 4500);
  });

  it('resolves offline_grace_secs globally and per-camera for both Eufy WS and direct rtsp_url cameras', () => {
    // Verify: offline_grace_secs defaults to 300s, clamps to 0..86400s, supports per-camera overrides (including 0
    // to disable), and is honored without ignored-option warnings on direct rtsp_url cameras.
    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => {
      warns.push(args.join(' '));
    };
    try {
      const defaults = new BridgeConfigBuilder({
        cameras: [
          {serial: 'SN0000000430', name: 'eufy_cam'},
          {name: 'direct_cam', rtsp_url: 'rtsp://127.0.0.1:8554/direct_cam'},
        ],
      }).build();
      assert.equal(defaults.offlineGraceMs, 300000);
      assert.equal(defaults.cameras[0].timers.offlineGraceMs, 300000);
      assert.equal(defaults.cameras[1].timers.offlineGraceMs, 300000);

      const custom = new BridgeConfigBuilder({
        offline_grace_secs: 180,
        cameras: [
          {serial: 'SN0000000431', name: 'eufy_inherit'},
          {name: 'direct_override', rtsp_url: 'rtsp://127.0.0.1:8554/direct_override', offline_grace_secs: 60},
          {name: 'direct_disabled', rtsp_url: 'rtsp://127.0.0.1:8554/direct_disabled', offline_grace_secs: 0},
        ],
      }).build();
      assert.equal(custom.offlineGraceMs, 180000);
      assert.equal(custom.cameras[0].timers.offlineGraceMs, 180000);
      assert.equal(custom.cameras[1].timers.offlineGraceMs, 60000);
      assert.equal(custom.cameras[2].timers.offlineGraceMs, 0);

      const clamped = new BridgeConfigBuilder({
        offline_grace_secs: 999999,
        cameras: [
          {name: 'direct_low', rtsp_url: 'rtsp://127.0.0.1:8554/direct_low', offline_grace_secs: -10},
          {name: 'direct_high', rtsp_url: 'rtsp://127.0.0.1:8554/direct_high'},
        ],
      }).build();
      assert.equal(clamped.offlineGraceMs, 86400000);
      assert.equal(clamped.cameras[0].timers.offlineGraceMs, 0);
      assert.equal(clamped.cameras[1].timers.offlineGraceMs, 86400000);
    } finally {
      log.warn = origWarn;
    }
    assert.equal(
      warns.some((w) => w.includes('offline_grace_secs')),
      false,
      'offline_grace_secs must not trigger ignored-option warnings on direct rtsp_url cameras'
    );
  });

  it('resolves card_frigate_mask globally and per-camera with true default and per-camera override', () => {
    // Verify: card_frigate_mask defaults to true and supports global false with per-camera true/false overrides.
    const defaultCfg = new BridgeConfigBuilder({
      cameras: [{serial: 'SN0000000440', name: 'default_mask_cam'}],
    }).build();
    assert.equal(defaultCfg.card_frigate_mask, true);
    assert.equal(defaultCfg.cameras[0].autoFrigateMask, true);

    const customCfg = new BridgeConfigBuilder({
      card_frigate_mask: false,
      cameras: [
        {serial: 'SN0000000441', name: 'inherit_false'},
        {serial: 'SN0000000442', name: 'override_true', card_frigate_mask: true},
      ],
    }).build();
    assert.equal(customCfg.card_frigate_mask, false);
    assert.equal(customCfg.cameras[0].autoFrigateMask, false);
    assert.equal(customCfg.cameras[1].autoFrigateMask, true);

    const camOverrideFalse = resolveCameraConfig({serial: 'SN0000000443', card_frigate_mask: false});
    assert.equal(camOverrideFalse.autoFrigateMask, false);
  });

  it('wires root mask_tracking, BRIDGE_MASK_MODEL_PATH, and per-camera privacy_masks in BridgeConfigBuilder', () => {
    // Verify: BridgeConfigBuilder resolves frozen root mask_tracking, BRIDGE_MASK_MODEL_PATH, and per-camera
    // maskTracking / privacyMasks with inheritance, auto-enable, immutability, and zero direct-RTSP warnings.
    const defaultBuilt = new BridgeConfigBuilder({
      cameras: [{serial: 'SN0000000450', name: 'plain_cam'}],
    }).build();
    assert.equal(defaultBuilt.mask_model_path, '');
    assert.equal(Object.isFrozen(defaultBuilt.mask_tracking), true);
    assert.deepEqual(defaultBuilt.mask_tracking, {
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
    assert.equal(defaultBuilt.cameras[0].getMaskTracking().enabled, false);
    assert.deepEqual(defaultBuilt.cameras[0].getPrivacyMasks(), []);
    assert.equal(defaultBuilt.cameras[0].hasPrivacyMasks(), false);

    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    /** @type {ReturnType<BridgeConfigBuilder['build']>} */
    let built;
    const rawApproxBox = [0.55, 0.15, 0.35, 0.35];
    try {
      built = new BridgeConfigBuilder(
        {
          mask_tracking: {
            probe_interval_secs: 8,
            settle_secs: 3,
            debug_color: 'cyan',
          },
          cameras: [
            {
              name: 'nursery_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
              privacy_masks: [
                {
                  id: 'living_tv',
                  target: 'tv',
                  approx_box: rawApproxBox,
                  frigate_mask: 'motion',
                },
              ],
            },
            {
              serial: 'SN0000000451',
              name: 'patio_cam',
              mode: 'rtsp',
              mask_tracking: {
                detector: 'scene_shift',
                debug_overlay: 'outline',
              },
              privacy_masks: [
                {
                  id: 'neighbor_window',
                  target: 'region',
                  approx_box: [0.02, 0.08, 0.24, 0.3],
                  cover: 'black',
                  frigate_mask: 'both',
                },
              ],
            },
            {
              serial: 'SN0000000452',
              name: 'driveway_cam',
              mode: 'backfill',
              mask_tracking: {enabled: false},
              privacy_masks: [
                {
                  id: 'public_sidewalk',
                  target: 'region',
                  approx_box: [0, 0, 1, 0.22],
                },
              ],
            },
            {
              serial: 'SN0000000453',
              name: 'porch_cam',
            },
          ],
        },
        {BRIDGE_EUFY_ADAPTER: 'eufy-ws', BRIDGE_MASK_MODEL_PATH: '  /config/models/custom-coco.onnx  '}
      ).build();
    } finally {
      log.warn = origWarn;
    }

    rawApproxBox[0] = 0.01;
    assert.equal(
      warns.some((w) => w.includes('mask_tracking') || w.includes('privacy_masks')),
      false
    );
    assert.equal(built.mask_model_path, '/config/models/custom-coco.onnx');
    assert.equal(Object.isFrozen(built.mask_tracking), true);
    assert.equal(built.mask_tracking.probeIntervalMs, 8000);
    assert.equal(built.mask_tracking.settleMs, 3000);
    assert.equal(built.mask_tracking.debugColor, 'cyan');

    const [nursery, patio, driveway, porch] = built.cameras;
    assert.equal(nursery.hasPrivacyMasks(), true);
    assert.equal(nursery.getCapabilities().supportsPrivacyMasks, true);
    assert.deepEqual(nursery.getMaskTracking(), {
      enabled: true,
      detector: null,
      fallbackDetector: 'none',
      probeIntervalMs: 8000,
      settleMs: 3000,
      missThreshold: 3,
      workerIdleUnloadMs: 300000,
      debugOverlay: 'off',
      debugColor: 'cyan',
      irMode: 'boost',
      irConfidenceBoost: 0.15,
    });
    assert.deepEqual(nursery.getPrivacyMasks(), [
      {
        id: 'living_tv',
        target: 'tv',
        detector: 'onnx',
        approxBox: [0.55, 0.15, 0.35, 0.35],
        polygon: null,
        searchScope: 'full_frame',
        minConfidence: 0.4,
        maxInstances: 1,
        cover: 'frost',
        frigateMask: 'motion',
        padding: 0.04,
        frigateBottomPad: 0,
        maxAspectRatioDrift: 1.8,
        maxAreaRatioDrift: 2.8,
      },
    ]);

    assert.equal(patio.hasPrivacyMasks(), true);
    assert.equal(patio.getMaskTracking().detector, 'scene_shift');
    assert.equal(patio.getMaskTracking().debugOverlay, 'outline');
    assert.equal(patio.getMaskTracking().settleMs, 3000);
    assert.equal(patio.getPrivacyMasks()[0].detector, 'scene_shift');
    assert.equal(patio.getPrivacyMasks()[0].cover, 'black');
    assert.equal(patio.getPrivacyMasks()[0].frigateMask, 'both');

    assert.equal(driveway.hasPrivacyMasks(), false);
    assert.equal(driveway.getMaskTracking().enabled, false);
    assert.equal(driveway.getPrivacyMasks()[0].detector, 'static');
    assert.equal(driveway.getPrivacyMasks()[0].cover, 'frost');

    assert.equal(porch.hasPrivacyMasks(), false);
    assert.equal(porch.getMaskTracking().enabled, false);
    assert.deepEqual(porch.getPrivacyMasks(), []);

    const directResolved = resolveCameraConfig(
      {
        serial: 'SN0000000454',
        privacy_masks: [{id: 'tv', target: 'tv'}],
      },
      {mask_tracking: {settle_secs: 4}}
    );
    assert.equal(directResolved.getMaskTracking().enabled, true);
    assert.equal(directResolved.getMaskTracking().settleMs, 4000);
    assert.equal(directResolved.getPrivacyMasks()[0].detector, 'onnx');
    assert.equal(resolveCameraConfig(directResolved), directResolved);
  });

  it('propagates BRIDGE_MASK_DETECTOR_* env vars and Layer 2 http/fallback_detector config', () => {
    // Verify: BridgeConfigBuilder propagates mask_detector_url, mask_detector_token, and mask_detector_timeout_ms
    // from resolveRuntimeEnv() onto frozen BridgeConfig and inherits root detector/fallback_detector across cameras.
    const defaults = new BridgeConfigBuilder(
      {cameras: [{serial: 'SN0000000460', name: 'default_http_env'}]},
      {BRIDGE_EUFY_ADAPTER: 'eufy-ws'}
    ).build();
    assert.equal(defaults.mask_detector_url, '');
    assert.equal(defaults.mask_detector_token, '');
    assert.equal(defaults.mask_detector_timeout_ms, 5000);
    assert.equal(defaults.mask_tracking.fallbackDetector, 'none');

    /** @type {string[]} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warns.push(args.join(' '));
    /** @type {ReturnType<BridgeConfigBuilder['build']>} */
    let built;
    try {
      built = new BridgeConfigBuilder(
        {
          mask_tracking: {
            detector: 'http',
            fallback_detector: 'onnx',
          },
          cameras: [
            {
              name: 'playroom_cam',
              rtsp_url: 'rtsp://127.0.0.1:8554/playroom',
              privacy_masks: [
                {id: 'wall_tv', target: 'television screen'},
                {id: 'hallway_mirror', target: 'wall mirror', cover: 'black'},
              ],
            },
            {
              serial: 'SN0000000461',
              name: 'living_cam',
              mode: 'rtsp',
              mask_tracking: {
                fallback_detector: 'scene_shift',
              },
              privacy_masks: [
                {id: 'window_zone', target: 'region', detector: 'scene_shift', approx_box: [0.1, 0.1, 0.3, 0.3]},
                {id: 'living_tv', target: 'television screen'},
              ],
            },
            {
              serial: 'SN0000000462',
              name: 'strict_hold_cam',
              mode: 'rtsp',
              mask_tracking: {
                fallback_detector: 'none',
              },
              privacy_masks: [{id: 'living_tv', target: 'tv'}],
            },
          ],
        },
        {
          BRIDGE_EUFY_ADAPTER: 'eufy-ws',
          BRIDGE_MASK_DETECTOR_URL: '  http://mask-detector:8090/detect  ',
          BRIDGE_MASK_DETECTOR_TOKEN: '  secret-token-123  ',
          BRIDGE_MASK_DETECTOR_TIMEOUT_MS: '8500',
        }
      ).build();
    } finally {
      log.warn = origWarn;
    }

    assert.equal(Object.isFrozen(built), true);
    assert.equal(
      warns.some((w) => w.includes('mask_tracking') || w.includes('privacy_masks') || w.includes('MASK_DETECTOR')),
      false
    );
    assert.equal(built.mask_detector_url, 'http://mask-detector:8090/detect');
    assert.equal(built.mask_detector_token, 'secret-token-123');
    assert.equal(built.mask_detector_timeout_ms, 8500);
    assert.equal(built.mask_tracking.detector, 'http');
    assert.equal(built.mask_tracking.fallbackDetector, 'onnx');

    const [playroom, living, strictHold] = built.cameras;
    assert.equal(playroom.getMaskTracking().detector, 'http');
    assert.equal(playroom.getMaskTracking().fallbackDetector, 'onnx');
    assert.equal(playroom.getPrivacyMasks()[0].detector, 'http');
    assert.equal(playroom.getPrivacyMasks()[1].detector, 'http');

    assert.equal(living.getMaskTracking().detector, 'http');
    assert.equal(living.getMaskTracking().fallbackDetector, 'scene_shift');
    assert.equal(living.getPrivacyMasks()[0].detector, 'scene_shift');
    assert.equal(living.getPrivacyMasks()[1].detector, 'http');

    assert.equal(strictHold.getMaskTracking().detector, 'http');
    assert.equal(strictHold.getMaskTracking().fallbackDetector, 'none');
    assert.equal(strictHold.getPrivacyMasks()[0].detector, 'http');
  });

  it('Verify: wires root and per-camera ptz defaults, schema parity, and direct-RTSP warnings in builder', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'deploy/config.schema.json'), 'utf8'));
    assert.ok(schema.properties.ptz, 'schema missing top-level ptz');
    assert.ok(schema.definitions.camera.properties.ptz, 'schema missing camera ptz');
    const ptzDef = schema.definitions.ptz;
    assert.ok(ptzDef, 'schema missing definitions.ptz');
    assert.equal(ptzDef.properties.enabled.default, DEFAULT_PTZ_CONFIG.enabled);
    assert.equal(ptzDef.properties.step_ms.default, DEFAULT_PTZ_CONFIG.stepMs);
    assert.equal(ptzDef.properties.step_ms.minimum, 250);
    assert.equal(ptzDef.properties.step_ms.maximum, 5000);
    assert.equal(ptzDef.properties.max_steps.default, DEFAULT_PTZ_CONFIG.maxSteps);
    assert.equal(ptzDef.properties.max_steps.minimum, 1);
    assert.equal(ptzDef.properties.max_steps.maximum, 60);
    assert.equal(ptzDef.properties.presets.default, DEFAULT_PTZ_CONFIG.presets);
    assert.equal(ptzDef.properties.presets.minimum, 1);
    assert.equal(ptzDef.properties.presets.maximum, 8);
    assert.equal(ptzDef.properties.home_preset.default, DEFAULT_PTZ_CONFIG.homePreset);
    assert.equal(ptzDef.properties.expose_calibrate.default, DEFAULT_PTZ_CONFIG.exposeCalibrate);
    assert.equal(resolveRootPtzConfig({}).stepMs, 700);

    const built = new BridgeConfigBuilder({
      ptz: {
        step_ms: 900,
        max_steps: 20,
        presets: 6,
        home_preset: 1,
      },
      cameras: [
        {serial: 'SN0000000470', name: 'inherit_ptz'},
        {
          serial: 'SN0000000471',
          name: 'override_ptz',
          ptz: {enabled: true, step_ms: 500, home_preset: null, expose_calibrate: true},
        },
      ],
    }).build();

    assert.equal(Object.isFrozen(built.ptz), true);
    assert.deepEqual(built.ptz, {
      enabled: 'auto',
      stepMs: 900,
      maxSteps: 20,
      presets: 6,
      homePreset: 1,
      exposeCalibrate: false,
    });
    assert.deepEqual(built.cameras[0].getPtzConfig(), built.ptz);
    assert.deepEqual(built.cameras[1].getPtzConfig(), {
      enabled: true,
      stepMs: 500,
      maxSteps: 20,
      presets: 6,
      homePreset: null,
      exposeCalibrate: true,
    });

    /** @type {Array<{ scope: string, msg: string }>} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => warns.push({scope: String(scope), msg: args.join(' ')});
    try {
      const directBuilt = new BridgeConfigBuilder({
        ptz: {step_ms: 800},
        cameras: [
          {
            name: 'direct_ptz_cam',
            rtsp_url: 'rtsp://127.0.0.1:8554/direct',
            ptz: {enabled: true},
          },
        ],
      }).build();
      assert.equal(directBuilt.cameras[0].getPtzConfig(), DISABLED_DIRECT_PTZ_CONFIG);
    } finally {
      log.warn = origWarn;
    }
    assert.equal(
      warns.some((w) => w.scope === 'direct_ptz_cam' && w.msg.includes('ptz') && w.msg.includes('rtsp_url')),
      true
    );
    assert.equal(
      warns.some((w) => w.scope === 'bridge' && w.msg.includes('ptz') && w.msg.includes('rtsp_url')),
      true
    );
  });

  it('Regression: preserves Eufy WS URL and suppresses top-level ptz warning for pure-hybrid PTZ configs', () => {
    const env = {BRIDGE_EUFY_ADAPTER: 'eufy-ws', EUFY_WS_HOST: 'eufy-security-ws'};
    /** @type {Array<{ scope: string, msg: string }>} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => warns.push({scope: String(scope), msg: args.join(' ')});
    try {
      const explicitHybrid = new BridgeConfigBuilder(
        {
          ptz: {step_ms: 800},
          cameras: [
            {
              name: 'nursery_hybrid',
              serial: 'SN0000000480',
              rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
              ptz: {enabled: true},
            },
          ],
        },
        env
      ).build();
      assert.equal(explicitHybrid.eufy_security_ws_url.includes('eufy-security-ws'), true);
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('ignoring top-level ptz')),
        false
      );

      warns.length = 0;
      const inheritedHybrid = new BridgeConfigBuilder(
        {
          ptz: {enabled: true, step_ms: 800},
          cameras: [
            {
              name: 'nursery_inherited',
              serial: 'SN0000000481',
              rtsp_url: 'rtsp://127.0.0.1:8554/nursery2',
            },
          ],
        },
        env
      ).build();
      assert.equal(inheritedHybrid.eufy_security_ws_url.includes('eufy-security-ws'), true);
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('ignoring top-level ptz')),
        false
      );

      warns.length = 0;
      const autoHybrid = new BridgeConfigBuilder(
        {
          ptz: {step_ms: 800},
          cameras: [
            {
              name: 'nursery_auto',
              serial: 'SN0000000482',
              rtsp_url: 'rtsp://127.0.0.1:8554/nursery3',
            },
          ],
        },
        env
      ).build();
      assert.equal(autoHybrid.eufy_security_ws_url, '');
      assert.equal(
        warns.some((w) => w.scope === 'bridge' && w.msg.includes('ignoring top-level ptz')),
        true
      );

      const disabledHybrid = new BridgeConfigBuilder(
        {
          cameras: [
            {
              name: 'nursery_disabled',
              serial: 'SN0000000483',
              rtsp_url: 'rtsp://127.0.0.1:8554/nursery4',
              ptz: {enabled: false},
            },
          ],
        },
        env
      ).build();
      assert.equal(disabledHybrid.eufy_security_ws_url, '');
    } finally {
      log.warn = origWarn;
    }
  });

  it('Verify: pure direct rtsp_url warns instead of throwing on invalid adapter or EUFY_SDK_*', () => {
    /** @type {Array<{ scope: string, msg: string }>} */
    const warns = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => warns.push({scope: String(scope), msg: args.join(' ')});
    try {
      const built = new BridgeConfigBuilder(
        {cameras: [{name: 'direct_only_cam', rtsp_url: 'rtsp://127.0.0.1:8554/direct'}]},
        {BRIDGE_EUFY_ADAPTER: 'invalid', EUFY_SDK_HOST: 'sdk'}
      ).build();
      assert.equal(built.eufy_adapter, null);
    } finally {
      log.warn = origWarn;
    }
    assert.equal(
      warns.some(
        (w) => w.scope === 'bridge' && w.msg.includes('BRIDGE_EUFY_ADAPTER') && w.msg.includes('EUFY_SDK_HOST')
      ),
      true
    );
  });

  it('Verify: hybrid PTZ camera defaults to eufy-ws when unset and rejects omitted adapter with EUFY_SDK_*', () => {
    const hybridRaw = {
      cameras: [
        {
          name: 'hybrid_ptz_cam',
          serial: 'SN0000000490',
          rtsp_url: 'rtsp://127.0.0.1:8554/hybrid',
          ptz: {enabled: true},
        },
      ],
    };
    const defaultBuilt = new BridgeConfigBuilder(hybridRaw, {}).build();
    assert.equal(defaultBuilt.eufy_adapter, 'eufy-ws');
    assert.equal(defaultBuilt.eufy_security_ws_url, 'ws://eufy-security-ws:3000');
    assert.throws(
      () => new BridgeConfigBuilder(hybridRaw, {EUFY_SDK_URL: 'ws://sdk:3000/ws'}).withEndpoints(),
      /BRIDGE_EUFY_ADAPTER must be set to "eufy-sdk" when using EUFY_SDK_URL/
    );
  });
});
