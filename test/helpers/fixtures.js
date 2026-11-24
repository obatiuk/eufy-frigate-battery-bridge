// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Fluent raw-config and Eufy property-bag fixture builders for unlocked unit tests under test/config/,
 * test/domain/, and test/services/. Never import this module inside locked test/acceptance/AT-NN.test.js suites.
 */
'use strict';

/** @type {ReadonlyArray<[string, string]>} */
const MOTION_DETECTION_PROP_MAP = Object.freeze([
  ['enabled', 'motionDetection'],
  ['human', 'motionDetectionTypeHuman'],
  ['face', 'motionDetectionTypeHumanRecognition'],
  ['vehicle', 'motionDetectionTypeVehicle'],
  ['pet', 'motionDetectionTypePet'],
  ['dog', 'motionDetectionTypeDog'],
  ['petStandalone', 'petDetection'],
  ['allOther', 'motionDetectionTypeAllOtherMotions'],
  ['otherLegacy', 'motionDetectionTypeOtherMotions'],
  ['loitering', 'loiteringDetection'],
  ['sound', 'soundDetection'],
  ['crying', 'cryingDetection'],
]);

/**
 * Assigns every key in `pairs` onto `target` when its value is not `undefined`.
 *
 * @param {Record<string, unknown>} target - Mutable draft dictionary.
 * @param {ReadonlyArray<[string, unknown]>} pairs - `[targetKey, candidateValue]` pairs.
 */
function assignDefinedEntries(target, pairs) {
  for (const [key, value] of pairs) {
    if (value !== undefined) {
      target[key] = value;
    }
  }
}

/**
 * Freezes a shallow clone of a nested array or plain object value when building an immutable fixture snapshot.
 *
 * @param {unknown} value - Raw property value.
 * @returns {unknown}
 */
function freezeFixtureValue(value) {
  if (Array.isArray(value)) {
    return Object.freeze([...value]);
  }
  if (value && typeof value === 'object') {
    return Object.freeze({...value});
  }
  return value;
}

/**
 * Fluent builder producing deeply frozen raw `config.yaml` camera entries for unlocked unit tests.
 */
class CameraRawConfigBuilder {
  /**
   * @param {Record<string, unknown>} [initial={}] - Initial raw camera fields.
   */
  constructor(initial = {}) {
    /** @type {Record<string, unknown>} */
    this._raw = {...initial};
  }

  /**
   * Starts a raw Eufy camera configuration fixture.
   *
   * @param {string} [serial='SN0000000001'] - Camera hardware serial placeholder.
   * @param {string} [name=''] - Optional camera name.
   * @returns {CameraRawConfigBuilder}
   */
  static eufy(serial = 'SN0000000001', name = '') {
    /** @type {Record<string, unknown>} */
    const base = {serial};
    if (name) {
      base.name = name;
    }
    return new CameraRawConfigBuilder(base);
  }

  /**
   * Starts a raw Eufy battery doorbell configuration fixture (`T8214*` P2P-only serial).
   *
   * @param {string} [serial='T8214T0000000001'] - Doorbell hardware serial placeholder.
   * @param {string} [name='doorbell'] - Optional doorbell name.
   * @returns {CameraRawConfigBuilder}
   */
  static doorbell(serial = 'T8214T0000000001', name = 'doorbell') {
    return CameraRawConfigBuilder.eufy(serial, name);
  }

  /**
   * Starts a raw standalone direct-RTSP camera configuration fixture (`rtsp_url` without Eufy WS).
   *
   * @param {string} [name='direct_cam'] - Camera name.
   * @param {string} [rtspUrl='rtsp://127.0.0.1:8554/live0'] - Direct RTSP pull URL.
   * @returns {CameraRawConfigBuilder}
   */
  static directRtsp(name = 'direct_cam', rtspUrl = 'rtsp://127.0.0.1:8554/live0') {
    return new CameraRawConfigBuilder({name, mode: 'rtsp', rtsp_url: rtspUrl});
  }

  /**
   * Sets camera identity and HomeBase station pairing fields.
   *
   * @param {{ serial?: string, name?: string, title?: string, stationSerial?: string }} [opts={}] - Identity fields.
   * @returns {this}
   */
  withIdentity(opts = {}) {
    assignDefinedEntries(this._raw, [
      ['serial', opts.serial],
      ['name', opts.name],
      ['title', opts.title],
      ['station_serial', opts.stationSerial],
    ]);
    return this;
  }

  /**
   * Sets camera mode and optional transport/backfill toggles.
   *
   * @param {string} mode - Raw camera `mode` value.
   * @param {{ useRtsp?: boolean, backfillOnly?: boolean, backfillEnabled?: boolean }} [opts={}] - Mode flags.
   * @returns {this}
   */
  withMode(mode, opts = {}) {
    assignDefinedEntries(this._raw, [
      ['mode', mode],
      ['use_rtsp', opts.useRtsp],
      ['backfill_only', opts.backfillOnly],
      ['backfill_enabled', opts.backfillEnabled],
    ]);
    return this;
  }

  /**
   * Sets session hold, duration cap, early-end, and viewer linger timers.
   *
   * @param {{
   *   holdSecs?: number,
   *   streamMaxSecs?: number,
   *   frigateEventSecs?: number,
   *   endEarly?: boolean,
   *   idleTimeoutSecs?: number,
   *   viewLingerSecs?: number,
   *   viewMaxSecs?: number
   * }} [opts={}] - Raw timer options.
   * @returns {this}
   */
  withTimers(opts = {}) {
    assignDefinedEntries(this._raw, [
      ['hold_secs', opts.holdSecs],
      ['stream_max_secs', opts.streamMaxSecs],
      ['frigate_event_secs', opts.frigateEventSecs],
      ['end_early', opts.endEarly],
      ['idle_timeout_secs', opts.idleTimeoutSecs],
      ['view_linger_secs', opts.viewLingerSecs],
      ['view_max_secs', opts.viewMaxSecs],
    ]);
    return this;
  }

  /**
   * Sets low-battery and critical-battery economy thresholds and overrides.
   *
   * @param {{
   *   lowBatteryThreshold?: number,
   *   criticalBatteryThreshold?: number,
   *   lowBatteryHoldSecs?: number,
   *   lowBatteryWakeOnView?: boolean
   * }} [opts={}] - Raw battery economy options.
   * @returns {this}
   */
  withBatterySaver(opts = {}) {
    assignDefinedEntries(this._raw, [
      ['low_battery_threshold', opts.lowBatteryThreshold],
      ['critical_battery_threshold', opts.criticalBatteryThreshold],
      ['low_battery_hold_secs', opts.lowBatteryHoldSecs],
      ['low_battery_wake_on_view', opts.lowBatteryWakeOnView],
    ]);
    return this;
  }

  /**
   * Sets Eufy Power Manager (`power_mode`, `recording_*`), `streaming_quality`, and spotlight options.
   *
   * @param {{
   *   powerMode?: string,
   *   streamingQuality?: string|number,
   *   recordingClipLength?: number,
   *   recordingEndEarly?: boolean,
   *   recordingRetriggerInterval?: number,
   *   trackStuckSpotlight?: boolean
   * }} [opts={}] - Raw hardware profile options.
   * @returns {this}
   */
  withPowerAndQuality(opts = {}) {
    assignDefinedEntries(this._raw, [
      ['power_mode', opts.powerMode],
      ['streaming_quality', opts.streamingQuality],
      ['recording_clip_length', opts.recordingClipLength],
      ['recording_end_early', opts.recordingEndEarly],
      ['recording_retrigger_interval', opts.recordingRetriggerInterval],
      ['track_stuck_spotlight', opts.trackStuckSpotlight],
    ]);
    return this;
  }

  /**
   * Sets explicit `trigger_events` categories for this camera.
   *
   * @param {ReadonlyArray<string>} events - Trigger event category strings.
   * @returns {this}
   */
  withTriggers(events) {
    this._raw.trigger_events = [...events];
    return this;
  }

  /**
   * Sets status card theme, placement, sleeping screen, startup snapshot, and Frigate mask options.
   *
   * @param {{
   *   cardTheme?: string|boolean,
   *   cardPosition?: string,
   *   cardShowOnLive?: boolean,
   *   sleepScreen?: string|boolean,
   *   startupSnapshot?: boolean|string,
   *   autoFrigateMask?: boolean
   * }} [opts={}] - Raw card and snapshot options.
   * @returns {this}
   */
  withCard(opts = {}) {
    assignDefinedEntries(this._raw, [
      ['card_theme', opts.cardTheme],
      ['card_position', opts.cardPosition],
      ['card_show_on_live', opts.cardShowOnLive],
      ['sleep_screen', opts.sleepScreen],
      ['startup_snapshot', opts.startupSnapshot],
      ['auto_frigate_mask', opts.autoFrigateMask],
    ]);
    return this;
  }

  /**
   * Sets the camera `telemetry` visibility block (boolean or object).
   *
   * @param {boolean|Record<string, unknown>} telemetry - Raw telemetry configuration.
   * @returns {this}
   */
  withTelemetry(telemetry) {
    this._raw.telemetry = typeof telemetry === 'boolean' ? telemetry : {...telemetry};
    return this;
  }

  /**
   * Merges arbitrary raw camera configuration keys (for ignored-option or schema-validation tests).
   *
   * @param {Record<string, unknown>} [extra={}] - Additional raw keys to set.
   * @returns {this}
   */
  withOverrides(extra = {}) {
    for (const [key, value] of Object.entries(extra)) {
      this._raw[key] = value;
    }
    return this;
  }

  /**
   * Builds a deeply frozen plain raw camera configuration snapshot isolated from subsequent builder calls.
   *
   * @returns {Readonly<Record<string, unknown>>}
   */
  build() {
    /** @type {Record<string, unknown>} */
    const snapshot = {};
    for (const [key, value] of Object.entries(this._raw)) {
      snapshot[key] = freezeFixtureValue(value);
    }
    return Object.freeze(snapshot);
  }
}

/**
 * Fluent builder producing frozen `eufy-security-ws` device property bags in either direct scalar
 * (API schema 10+) or metadata-wrapped `{value}` (older schema) form for unlocked unit tests.
 */
class EufyPropertyBagBuilder {
  /**
   * @param {{ wrapped?: boolean }} [opts={}] - Property encoding options.
   */
  constructor(opts = {}) {
    this._wrapped = Boolean(opts.wrapped);
    /** @type {Record<string, unknown>} */
    this._props = {};
  }

  /**
   * Creates a scalar Eufy property bag builder (or `{value}` wrapped when `opts.wrapped` is true).
   *
   * @param {{ wrapped?: boolean }} [opts={}] - Property encoding options.
   * @returns {EufyPropertyBagBuilder}
   */
  static create(opts = {}) {
    return new EufyPropertyBagBuilder(opts);
  }

  /**
   * Creates a metadata-wrapped (`{value}`) Eufy property bag builder.
   *
   * @returns {EufyPropertyBagBuilder}
   */
  static schemaWrapped() {
    return new EufyPropertyBagBuilder({wrapped: true});
  }

  /**
   * Sets device identity properties (`name`, `model`, `softwareVersion`).
   *
   * @param {{ name?: string, model?: string, softwareVersion?: string }} [opts={}] - Device identity fields.
   * @returns {this}
   */
  withIdentity(opts = {}) {
    assignDefinedEntries(this._props, [
      ['name', opts.name],
      ['model', opts.model],
      ['softwareVersion', opts.softwareVersion],
    ]);
    return this;
  }

  /**
   * Sets the numeric Eufy `state` property (`1` online, `0` standby/offline, `2` disabled, `3` low-battery offline).
   *
   * @param {number} [state=1] - Eufy device state code.
   * @returns {this}
   */
  withOnlineState(state = 1) {
    this._props.state = state;
    return this;
  }

  /**
   * Sets `battery` percentage alongside optional charging, power-source, and temperature properties.
   *
   * @param {number} battery - Battery percentage (`0..100`).
   * @param {{
   *   chargingStatus?: number,
   *   batteryIsCharging?: boolean,
   *   powerSource?: number,
   *   temperature?: number
   * }} [opts={}] - Optional charging and temperature fields.
   * @returns {this}
   */
  withBattery(battery, opts = {}) {
    assignDefinedEntries(this._props, [
      ['battery', battery],
      ['chargingStatus', opts.chargingStatus],
      ['batteryIsCharging', opts.batteryIsCharging],
      ['powerSource', opts.powerSource],
      ['batteryTemperature', opts.temperature],
    ]);
    return this;
  }

  /**
   * Sets `wifiRssi` (dBm) and optional `wifiSignalLevel` (`0..4`).
   *
   * @param {number} wifiRssi - Negative Wi-Fi RSSI in dBm.
   * @param {number} [wifiSignalLevel] - Optional discrete Wi-Fi bar count.
   * @returns {this}
   */
  withWifi(wifiRssi, wifiSignalLevel = undefined) {
    assignDefinedEntries(this._props, [
      ['wifiRssi', wifiRssi],
      ['wifiSignalLevel', wifiSignalLevel],
    ]);
    return this;
  }

  /**
   * Sets the camera spotlight `light` boolean property.
   *
   * @param {boolean} light - Spotlight state.
   * @returns {this}
   */
  withSpotlight(light) {
    this._props.light = light;
    return this;
  }

  /**
   * Sets Eufy Power Manager (`powerWorkingMode`, `recording*`) and `videoStreamingQuality` properties.
   *
   * @param {{
   *   powerWorkingMode?: number,
   *   recordingClipLength?: number,
   *   recordingEndClipMotionStops?: boolean,
   *   recordingRetriggerInterval?: number,
   *   videoStreamingQuality?: number
   * }} [opts={}] - Hardware recording and quality properties.
   * @returns {this}
   */
  withPowerManager(opts = {}) {
    assignDefinedEntries(this._props, [
      ['powerWorkingMode', opts.powerWorkingMode],
      ['recordingClipLength', opts.recordingClipLength],
      ['recordingEndClipMotionStops', opts.recordingEndClipMotionStops],
      ['recordingRetriggerInterval', opts.recordingRetriggerInterval],
      ['videoStreamingQuality', opts.videoStreamingQuality],
    ]);
    return this;
  }

  /**
   * Sets read-only Eufy Motion Detection toggle properties across camera schemas.
   *
   * @param {{
   *   enabled?: boolean,
   *   human?: boolean,
   *   face?: boolean,
   *   vehicle?: boolean,
   *   pet?: boolean,
   *   dog?: boolean,
   *   petStandalone?: boolean,
   *   allOther?: boolean,
   *   otherLegacy?: boolean,
   *   loitering?: boolean,
   *   sound?: boolean,
   *   crying?: boolean
   * }} [opts={}] - Detection channel toggle booleans.
   * @returns {this}
   */
  withMotionDetection(opts = {}) {
    const rec = /** @type {Record<string, boolean|undefined>} */ (opts);
    for (const [optKey, propName] of MOTION_DETECTION_PROP_MAP) {
      if (rec[optKey] !== undefined) {
        this._props[propName] = rec[optKey];
      }
    }
    return this;
  }

  /**
   * Sets an arbitrary raw property key on this bag.
   *
   * @param {string} name - Eufy property name.
   * @param {unknown} value - Raw property value.
   * @returns {this}
   */
  withProperty(name, value) {
    this._props[name] = value;
    return this;
  }

  /**
   * Builds a deeply frozen property bag in scalar or `{value}`-wrapped format.
   *
   * @returns {Readonly<Record<string, unknown>>}
   */
  build() {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, rawVal] of Object.entries(this._props)) {
      const frozenVal = freezeFixtureValue(rawVal);
      out[key] = this._wrapped ? Object.freeze({value: frozenVal}) : frozenVal;
    }
    return Object.freeze(out);
  }
}

module.exports = {
  CameraRawConfigBuilder,
  EufyPropertyBagBuilder,
};
