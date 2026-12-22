// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Eufy device property serialization, Power Manager & streaming quality enforcement,
 * periodic battery/offline telemetry sync, and recognized person name extraction.
 */
'use strict';

const {FORWARD_FACE_NAMES, TELEMETRY_POLL_MS, sleep} = require('../../../infra/config');
const {log, formatErrorMessage} = require('../../../infra/logger');
const {unwrapProperty, hasMotionDetectionProperty} = require('../../../domain/telemetry');
const {stations} = require('../../../domain/station');
const {ManagedTimer} = require('../../../infra/timers');
const {
  PROPERTY_SYNC_KINDS,
  eufySession,
  isWsReady,
  isInitialTelemetryLoaded,
  getCams,
  getOfflineStopCallback,
  getOnlineResumeCallback,
  getOpenWsSocket,
  markInitialTelemetryLoaded,
  invokeRecoverDriverAndStations,
  formatRpcError,
  call,
  ensureCameraEncodersStarted,
} = require('./ws-transport');
const {PTZ_TRACKED_PROPERTY_NAMES, syncPtzCapabilitiesFromProperties} = require('./ptz-control');

/** @typedef {import("../../../domain/camera").Camera} Camera */

const POLL_REFRESH_SETTLE_MS = 2000;
const OFFLINE_POLL_REFRESH_COOLDOWN_MS = 3600000;
const RTSP_ENABLE_CONFIRM_TIMEOUT_MS = 3000;
const RTSP_ENABLE_CONFIRM_POLL_MS = 500;
const WS_CLOSED_ERROR_CODE = 'ws_closed';
const NO_REPLY_ERROR_CODE = 'no_reply';
const RTSP_CONFIRM_STATUS = Object.freeze({
  CONFIRMED: 'confirmed',
  PENDING: 'pending',
  CLOSED: 'closed',
});
const UNKNOWN_PERSON_PLACEHOLDER_REGEX = /^(?:unknown|stranger)$/i;
const PERMANENT_SET_PROPERTY_ERROR_CODES = new Set([
  'device_invalid_property',
  'device_invalid_property_value',
  'device_not_supported',
  'device_property_not_supported',
  'read_only_property',
]);

const TRACKED_PROPERTY_NAMES = new Set([
  'state',
  'battery',
  'batteryLevel',
  'chargingStatus',
  'batteryIsCharging',
  'powerSource',
  'wifiSignalLevel',
  'wifiRssi',
  'cellularSignalLevel',
  'cellularRSSI',
  'batteryTemperature',
  'temperature',
  'videoStreamingQuality',
  'powerWorkingMode',
  'recordingClipLength',
  'recordingEndClipMotionStops',
  'recordingRetriggerInterval',
  'rtspStream',
  'rtspStreamUrl',
  'light',
  'motionDetection',
  'motionDetectionType',
  'motionDetectionTypeHuman',
  'motionDetectionTypeHumanRecognition',
  'motionDetectionTypeVehicle',
  'motionDetectionTypePet',
  'motionDetectionTypeDog',
  'petDetection',
  'motionDetectionTypeAllOtherMotions',
  'motionDetectionTypeOtherMotions',
  'loiteringDetection',
  'soundDetection',
  'cryingDetection',
  ...PTZ_TRACKED_PROPERTY_NAMES,
]);

/**
 * Maps Eufy boolean detection property names emitted via 'property changed' events
 * to their canonical Eufy trigger event names.
 *
 * @type {Readonly<Record<string, string>>}
 */
const DETECTION_PROPERTY_EVENT_MAP = Object.freeze({
  motionDetected: 'motion detected',
  radarMotionDetected: 'radar motion detected',
  personDetected: 'person detected',
  loiteringDetected: 'someone loitering',
  someoneLoitering: 'someone loitering',
  packageDelivered: 'package delivered',
  packageStranded: 'package stranded',
  packageTaken: 'package taken',
  petDetected: 'pet detected',
  vehicleDetected: 'vehicle detected',
  dogDetected: 'dog detected',
  dogLickDetected: 'dog lick detected',
  dogPoopDetected: 'dog poop detected',
  strangerPersonDetected: 'stranger person detected',
  identityPersonDetected: 'identity person detected',
  soundDetected: 'sound detected',
  cryingDetected: 'crying detected',
  ringing: 'rings',
});

const FAILED_PROPERTY_WRITE = Object.freeze({ok: false, permanentRejection: false});

/**
 * Returns true if a Eufy 'property changed' event name is tracked by the bridge.
 *
 * @param {string} propName - Property name from Eufy event.
 * @returns {boolean}
 */
function isTrackedPropertyEvent(propName) {
  return TRACKED_PROPERTY_NAMES.has(propName);
}

/**
 * Resolves a Eufy boolean detection property name (from a 'property changed' event)
 * to its canonical Eufy trigger event string, or returns an empty string if not a detection property.
 *
 * @param {string} propName - Property name from Eufy 'property changed' event.
 * @returns {string}
 */
function resolvePropertyTriggerEvent(propName) {
  return DETECTION_PROPERTY_EVENT_MAP[String(propName || '')] || '';
}

/**
 * Returns true if a serialized `device.set_property` outcome either succeeded or was permanently rejected
 * as unsupported by the camera hardware (so the one-shot check flag should latch instead of retrying).
 *
 * @param {{ok: boolean, permanentRejection: boolean}} res - Property write result.
 * @returns {boolean}
 */
function isSettledPropertyWrite(res) {
  return Boolean(res.ok || res.permanentRejection);
}

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate record value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainPropBag(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}

/**
 * Runs an async per-camera property sync task guarded against duplicate concurrent runs,
 * WebSocket map resets (`inFlightMap.clear()`), and HomeBase station sync-epoch increments.
 *
 * @param {Map<string, object>} inFlightMap - Per-camera-serial in-flight token map.
 * @param {Camera} cam - Target Camera domain instance.
 * @param {(isCurrentEpoch: () => boolean) => Promise<void>} taskFn - Async property sync work.
 * @returns {Promise<boolean>} Resolves true when launched, or false when already in flight.
 */
async function runEpochGuardedSync(inFlightMap, cam, taskFn) {
  const serial = cam.getSerial();
  if (inFlightMap.has(serial)) {
    return false;
  }
  const token = {};
  const epoch = cam.getPropertySyncEpoch();
  inFlightMap.set(serial, token);
  const isCurrentEpoch = () => inFlightMap.get(serial) === token && cam.getPropertySyncEpoch() === epoch;
  try {
    await taskFn(isCurrentEpoch);
    return true;
  } finally {
    if (inFlightMap.get(serial) === token) {
      inFlightMap.delete(serial);
    }
  }
}

/**
 * Marks or clears an intentional per-camera `rtspStream` toggle/recovery window bound to the
 * current WebSocket instance so stale reads never enqueue duplicate auto-enables.
 *
 * @param {string} serial - Camera hardware serial number.
 * @param {boolean} active - Whether an intentional RTSP toggle or confirmation is in flight.
 */
function setRtspToggleInFlight(serial, active) {
  eufySession.setRtspToggleInFlight(serial, active);
}

/**
 * Returns true while an intentional `rtspStream` toggle is in flight for `serial` on the active
 * ready WebSocket connection, auto-clearing stale entries on WS close or socket rotation.
 *
 * @param {string} serial - Camera hardware serial number.
 * @returns {boolean}
 */
function isRtspToggleInFlight(serial) {
  return eufySession.isRtspToggleInFlight(serial);
}

/**
 * Returns true while at least one `waitForRtspStreamEnabled` waiter is active for `serial` on a
 * ready WebSocket connection.
 *
 * @param {string} serial - Camera hardware serial number.
 * @returns {boolean}
 */
function hasRtspEnableWaiters(serial) {
  return eufySession.hasRtspEnableWaiters(serial);
}

/**
 * Registers a per-serial `rtspStream=true` confirmation wakeup callback and returns an idempotent
 * cleanup function removing it.
 *
 * @param {string} serial - Camera hardware serial number.
 * @param {() => void} onConfirm - Callback invoked when `rtspStream=true` is observed.
 * @returns {() => void}
 */
function registerRtspEnableWaiter(serial, onConfirm) {
  return eufySession.registerRtspEnableWaiter(serial, onConfirm);
}

/**
 * Wakes all active `waitForRtspStreamEnabled` waiters registered for `serial`.
 *
 * @param {string} serial - Camera hardware serial number.
 */
function notifyRtspEnableWaiters(serial) {
  eufySession.notifyRtspEnableWaiters(serial);
}

/**
 * Queries `device.get_properties` once to classify whether HomeBase confirms `rtspStream=true`,
 * still reports `false`, or disconnected.
 *
 * @param {Camera} cam - Camera domain instance.
 * @returns {Promise<'confirmed'|'pending'|'closed'>}
 */
async function probeRtspStreamEnabled(cam) {
  const propsRes = await call({command: 'device.get_properties', serialNumber: cam.getSerial()});
  if (!isWsReady() || propsRes.errorCode === WS_CLOSED_ERROR_CODE) {
    return RTSP_CONFIRM_STATUS.CLOSED;
  }
  if (!propsRes.success) {
    return RTSP_CONFIRM_STATUS.PENDING;
  }
  const props = propsRes.result && isPlainPropBag(propsRes.result.properties) ? propsRes.result.properties : null;
  const rtspStreamVal = props ? unwrapProperty(props.rtspStream) : undefined;
  if (rtspStreamVal === true) {
    if (cam.supportsRtspPull() && !cam.hasRtspPropertyChecked()) {
      eufySession.clearRtspCheckedByObservedTrue(cam);
      cam.setRtspPropertyChecked(true);
    }
    return RTSP_CONFIRM_STATUS.CONFIRMED;
  }
  return rtspStreamVal === false ? RTSP_CONFIRM_STATUS.PENDING : RTSP_CONFIRM_STATUS.CONFIRMED;
}

/**
 * Waits for HomeBase to confirm `rtspStream=true` for `cam`, returning immediately (0ms delay) when
 * `device.get_properties` already reports `true` or omits `rtspStream`, and otherwise polling in
 * bounded 500ms steps up to 3000ms while racing against `property changed` (`rtspStream=true`)
 * wakeups and abort predicates.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{timeoutMs?: number, pollMs?: number, shouldAbort?: () => boolean}} [opts={}] - Confirmation options.
 * @returns {Promise<boolean>} True when confirmed or omitted, false on timeout, abort, or disconnect.
 */
async function waitForRtspStreamEnabled(cam, opts = {}) {
  const shouldAbort = opts && typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null;
  const isAborted = () => !isWsReady() || Boolean(shouldAbort && shouldAbort());
  if (isAborted()) {
    return false;
  }
  const timeoutMs =
    opts && typeof opts.timeoutMs === 'number' && opts.timeoutMs >= 0 ? opts.timeoutMs : RTSP_ENABLE_CONFIRM_TIMEOUT_MS;
  const pollMs = opts && typeof opts.pollMs === 'number' && opts.pollMs > 0 ? opts.pollMs : RTSP_ENABLE_CONFIRM_POLL_MS;
  const serial = cam.getSerial();
  const deadline = Date.now() + timeoutMs;
  const stepTimer = new ManagedTimer();
  let confirmedByEvent = false;
  /** @type {(() => void)|null} */
  let wakeSleep = null;
  const unregisterWaiter = registerRtspEnableWaiter(serial, () => {
    confirmedByEvent = true;
    if (wakeSleep) {
      const wake = wakeSleep;
      wakeSleep = null;
      wake();
    }
  });
  try {
    for (;;) {
      if (confirmedByEvent) {
        eufySession.clearRtspCheckedByObservedTrue(cam);
        return true;
      }
      if (isAborted()) {
        return false;
      }
      const status = await probeRtspStreamEnabled(cam);
      if (confirmedByEvent || status === RTSP_CONFIRM_STATUS.CONFIRMED) {
        eufySession.clearRtspCheckedByObservedTrue(cam);
        return true;
      }
      if (status === RTSP_CONFIRM_STATUS.CLOSED || isAborted()) {
        return false;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return false;
      }
      const stepMs = Math.min(pollMs, remainingMs);
      await new Promise((resolve) => {
        if (confirmedByEvent || isAborted()) {
          resolve(undefined);
          return;
        }
        const finishStep = () => {
          stepTimer.clear();
          if (wakeSleep === finishStep) {
            wakeSleep = null;
          }
          resolve(undefined);
        };
        wakeSleep = finishStep;
        stepTimer.after(stepMs, finishStep);
      });
    }
  } finally {
    stepTimer.clear();
    wakeSleep = null;
    unregisterWaiter();
  }
}

/**
 * Coordinates mutually recursive HomeBase RTSP property discovery, serialized `device.set_property`
 * writes, and post-enable RTSP URL refreshes without module-level mutable state.
 */
class RtspPropertySync {
  /**
   * Queries `device.get_properties` for `cam` and synchronizes only its discovered station serial,
   * `rtspStreamUrl`, and `rtspStream` flag without feeding cached battery/state fields into
   * `applyTelemetryProperties` (preserving `wakeTimedOutOffline` on dead cameras).
   *
   * @param {Camera} cam - Camera domain instance.
   */
  static async refreshCameraRtspProperties(cam) {
    const propsRes = await call({command: 'device.get_properties', serialNumber: cam.getSerial()});
    if (propsRes.success && propsRes.result && isPlainPropBag(propsRes.result.properties)) {
      const p = propsRes.result.properties;
      RtspPropertySync.syncCameraRtspProperties(cam, {
        stationSn: unwrapProperty(p.stationSerialNumber),
        rtspUrlProp: unwrapProperty(p.rtspStreamUrl),
        rtspStreamProp: unwrapProperty(p.rtspStream),
      });
    }
  }

  /**
   * Sends a serialized `device.set_property` RPC command for `cam`, distinguishing confirmed writes
   * (`ok: true`) from permanent device rejections (`permanentRejection: true`) vs transient RPC failures.
   *
   * @param {Camera} cam - Camera state object.
   * @param {string} name - Eufy property name.
   * @param {unknown} value - Target property value.
   * @returns {Promise<Readonly<{ok: boolean, permanentRejection: boolean}>>}
   */
  static setCameraPropertyDetailed(cam, name, value) {
    const targetWs = getOpenWsSocket();
    if (!targetWs) {
      return Promise.resolve(FAILED_PROPERTY_WRITE);
    }
    const serial = cam.getSerial();
    return eufySession.enqueuePropertyWrite(serial, async () => {
      if (getOpenWsSocket() !== targetWs) {
        return FAILED_PROPERTY_WRITE;
      }
      try {
        const res = await call({
          command: 'device.set_property',
          serialNumber: serial,
          name,
          value,
        });
        if (!res.success) {
          const permanentRejection = PERMANENT_SET_PROPERTY_ERROR_CODES.has(String(res.errorCode || ''));
          const suffix = permanentRejection ? ' (unsupported by device, skipping retries): ' : ': ';
          log.warn(cam, 'could not set ' + name + suffix + formatRpcError(res));
          return Object.freeze({ok: false, permanentRejection});
        }
        if (name === 'rtspStream' && value === true) {
          eufySession.clearRtspCheckedByObservedTrue(cam);
          if (!cam.getRtspUrl()) {
            await RtspPropertySync.refreshCameraRtspProperties(cam);
          }
        }
        return Object.freeze({ok: true, permanentRejection: false});
      } catch (err) {
        log.warn(cam, 'could not set ' + name + ': ' + formatErrorMessage(err));
        return FAILED_PROPERTY_WRITE;
      }
    });
  }

  /**
   * Enqueues a serialized rtspStream property write and marks rtspEnabledChecked on confirmation
   * or permanent rejection.
   *
   * @param {Camera} cam - Camera state object.
   * @param {boolean} targetEnabled - Target rtspStream boolean value.
   */
  static #enqueueRtspStreamPropertySync(cam, targetEnabled) {
    const rtspSyncMap = eufySession.getPropertySyncMap(PROPERTY_SYNC_KINDS.RTSP);
    void runEpochGuardedSync(rtspSyncMap, cam, async (isCurrentEpoch) => {
      const verb = targetEnabled
        ? 'enabling HomeBase RTSP stream (rtspStream=true)'
        : 'disabling HomeBase RTSP stream (rtspStream=false)';
      log.info(cam, verb + ' via eufy-security-ws');
      const res = await RtspPropertySync.setCameraPropertyDetailed(cam, 'rtspStream', targetEnabled);
      if (isSettledPropertyWrite(res) && isCurrentEpoch()) {
        eufySession.clearRtspCheckedByObservedTrue(cam);
        cam.setRtspPropertyChecked(true);
      }
    });
  }

  /**
   * Applies RTSP URL discovery and automatic rtspStream property enabling/disabling from device properties.
   *
   * @param {Camera} cam - Camera state object.
   * @param {{stationSn: unknown, rtspUrlProp: unknown, rtspStreamProp: unknown}} rtspProps - Unwrapped RTSP values.
   */
  static syncCameraRtspProperties(cam, rtspProps) {
    const {stationSn, rtspUrlProp, rtspStreamProp} = rtspProps;
    const serial = cam.getSerial();
    stations.registerKnown(stationSn);
    const session = cam.getSession();
    if (cam.updateDiscoveredRtspConfig(stationSn, rtspUrlProp, rtspStreamProp)) {
      log.info(cam, 'discovered HomeBase RTSP URL (' + cam.getMaskedRtspUrl() + ')');
      if (session.isActiveRtsp() && !session.isEstablishedRtsp() && session.hasDecoderProcess()) {
        eufySession.invokeStopDecoder(cam);
      }
      if (cam.canSpawnRtspDecoder()) {
        eufySession.invokeStartRtspDecoder(cam);
      }
    }
    if (rtspStreamProp === true) {
      notifyRtspEnableWaiters(serial);
      if (cam.supportsRtspPull() && !cam.hasRtspPropertyChecked()) {
        cam.setRtspPropertyChecked(true);
        eufySession.markRtspCheckedByObservedTrue(cam);
      }
    }
    if (
      eufySession.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.RTSP, serial) ||
      isRtspToggleInFlight(serial) ||
      hasRtspEnableWaiters(serial)
    ) {
      return;
    }
    if (
      rtspStreamProp === false &&
      cam.supportsRtspPull() &&
      cam.hasRtspPropertyChecked() &&
      eufySession.isRtspCheckedByObservedTrue(cam)
    ) {
      eufySession.clearRtspCheckedByObservedTrue(cam);
      cam.setRtspPropertyChecked(false);
    }
    if (cam.shouldEnableRtspProperty(rtspStreamProp)) {
      RtspPropertySync.#enqueueRtspStreamPropertySync(cam, true);
    } else if (cam.shouldDisableRtspProperty(rtspStreamProp)) {
      RtspPropertySync.#enqueueRtspStreamPropertySync(cam, false);
    }
  }
}

const {refreshCameraRtspProperties, setCameraPropertyDetailed, syncCameraRtspProperties} = RtspPropertySync;

/**
 * Sends a device.set_property RPC command for a camera serialized per device serial so
 * HomeBase does not drop concurrent P2P CMD_SET_PAYLOAD writes on initial mode sync.
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} name - Eufy property name.
 * @param {unknown} value - Target property value.
 * @returns {Promise<boolean>} True only when device.set_property resolves with success === true.
 */
function setCameraProperty(cam, name, value) {
  return setCameraPropertyDetailed(cam, name, value).then((res) => res.ok);
}

/**
 * Emits a clear `WARN` log printing the camera's existing Eufy streaming quality before overriding it.
 *
 * @param {Camera} cam - Camera state object.
 * @param {number} currentQuality - Reported numeric `videoStreamingQuality` on the camera.
 * @param {number} targetQuality - Target numeric `videoStreamingQuality` to apply.
 */
function logStreamingQualityOverride(cam, currentQuality, targetQuality) {
  const telemetry = cam.getTelemetry();
  const override = telemetry.describeQualityOverride(currentQuality, targetQuality);
  log.warn(
    cam,
    'overriding existing Eufy streaming quality with configured streaming_quality=' +
      override.configuredQuality +
      ' (existing: ' +
      override.existingSummary +
      ' -> applying: ' +
      override.targetSummary +
      ')'
  );
}

/**
 * Emits a deduplicated `WARN` log when read-only Eufy Motion Detection properties indicate that
 * active `trigger_events` on `cam` are disabled in the Eufy app.
 *
 * @param {Camera} cam - Camera domain instance.
 */
function logTriggerDetectionWarningIfNeeded(cam) {
  const telemetry = cam.getTelemetry();
  const warn = telemetry.consumeTriggerDetectionWarning();
  if (!warn) {
    return;
  }
  if (warn.kind === 'master_off') {
    log.warn(
      cam,
      'Eufy camera has motionDetection=false in the Eufy app; motion and AI trigger_events will not fire ' +
        'until Motion Detection is enabled'
    );
    return;
  }
  const triggerSource = warn.explicitTriggers ? 'configured trigger_events' : 'default trigger_events';
  const remedy = warn.explicitTriggers
    ? 'enable them in the Eufy app or update trigger_events'
    : 'enable them in the Eufy app or set trigger_events to match';
  log.warn(
    cam,
    triggerSource +
      ' includes detection types disabled in the Eufy app: ' +
      warn.disabledSummary +
      '; enabled on camera: ' +
      warn.enabledSummary +
      ' (' +
      remedy +
      ')'
  );
}

/**
 * Enqueues a `videoStreamingQuality` update for `cam` after metadata/target resolution and latches
 * `qualityChecked` once confirmed or permanently rejected in the same sync epoch.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Record<string, unknown>} props - Properties dictionary from device.get_properties.
 * @param {() => boolean} isCurrentEpoch - Active in-flight token and sync-epoch predicate.
 * @returns {Promise<void>}
 */
async function applyResolvedStreamingQuality(cam, props, isCurrentEpoch) {
  const telemetry = cam.getTelemetry();
  const {shouldUpdate, currentQuality, targetQuality} = telemetry.evaluateQualityChange(props);
  if (!shouldUpdate || targetQuality === null) {
    if (
      targetQuality !== null &&
      'videoStreamingQuality' in props &&
      !Number.isNaN(Number(unwrapProperty(props.videoStreamingQuality))) &&
      isCurrentEpoch()
    ) {
      telemetry.markQualityChecked();
    }
    return;
  }
  logStreamingQualityOverride(cam, currentQuality, targetQuality);
  const res = await setCameraPropertyDetailed(cam, 'videoStreamingQuality', targetQuality);
  if (isCurrentEpoch()) {
    if (res.ok) {
      telemetry.applyConfirmedStreamingQuality(targetQuality);
    }
    if (isSettledPropertyWrite(res)) {
      telemetry.markQualityChecked();
    }
  }
}

/**
 * Checks the camera's `videoStreamingQuality` property when an opt-in `streaming_quality` profile or
 * custom integer is configured (`"keep"` never writes), resolving named tiers against the camera's
 * `device.get_properties_metadata` `states` map once before syncing via `device.set_property`.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Record<string, unknown>} props - Properties dictionary from device.get_properties.
 */
function checkStreamingQuality(cam, props) {
  const serial = cam.getSerial();
  if (eufySession.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.QUALITY, serial) || !props) {
    return;
  }
  const telemetry = cam.getTelemetry();
  if (!('videoStreamingQuality' in props)) {
    const qual = telemetry.getHardwareRecordingConfig().streamingQuality;
    if (qual !== null && qual !== 'keep') cam.warnUnsupportedTuningOnce('streaming_quality', 'videoStreamingQuality');
    return;
  }
  const qualitySyncMap = eufySession.getPropertySyncMap(PROPERTY_SYNC_KINDS.QUALITY);
  if (!telemetry.needsQualityMetadataLookup()) {
    const {shouldUpdate, currentQuality, targetQuality} = telemetry.evaluateQualityChange(props);
    if (!shouldUpdate || targetQuality === null) {
      if (targetQuality !== null && !Number.isNaN(Number(unwrapProperty(props.videoStreamingQuality)))) {
        telemetry.markQualityChecked();
      }
      return;
    }
    void runEpochGuardedSync(qualitySyncMap, cam, async (isCurrentEpoch) => {
      logStreamingQualityOverride(cam, currentQuality, targetQuality);
      const res = await setCameraPropertyDetailed(cam, 'videoStreamingQuality', targetQuality);
      if (isCurrentEpoch()) {
        if (res.ok) {
          telemetry.applyConfirmedStreamingQuality(targetQuality);
        }
        if (isSettledPropertyWrite(res)) {
          telemetry.markQualityChecked();
        }
      }
    });
    return;
  }
  if (!getOpenWsSocket()) {
    return;
  }
  void runEpochGuardedSync(qualitySyncMap, cam, async (isCurrentEpoch) => {
    const metaRes = await call({command: 'device.get_properties_metadata', serialNumber: serial});
    if (!isCurrentEpoch()) {
      return;
    }
    if (metaRes.success) {
      const metaProps = metaRes.result && isPlainPropBag(metaRes.result.properties) ? metaRes.result.properties : null;
      const qualMeta =
        metaProps && isPlainPropBag(metaProps.videoStreamingQuality) ? metaProps.videoStreamingQuality : null;
      const states = qualMeta && isPlainPropBag(qualMeta.states) ? qualMeta.states : null;
      telemetry.setQualityMetadataStates(states);
    } else if (PERMANENT_SET_PROPERTY_ERROR_CODES.has(String(metaRes.errorCode || ''))) {
      telemetry.setQualityMetadataStates(null);
    } else {
      return;
    }
    await applyResolvedStreamingQuality(cam, props, isCurrentEpoch);
  });
}

/**
 * Checks the camera's Eufy Power Manager recording properties and applies any opted-in
 * `power_mode` overrides (`powerWorkingMode` for `"battery"`/`"surveillance"`, or all 4 recording
 * properties for `"custom"`) via `eufy-security-ws` on full property sync.
 *
 * @param {Camera} cam - Camera state object.
 * @param {Record<string, unknown>} props - Properties dictionary from device.get_properties.
 */
function checkHardwareRecordingSettings(cam, props) {
  if (eufySession.hasPropertySyncInFlight(PROPERTY_SYNC_KINDS.RECORDING, cam.getSerial())) {
    return;
  }
  const telemetry = cam.getTelemetry();
  if (props && !('powerWorkingMode' in props)) {
    const pm = telemetry.getHardwareRecordingConfig().powerMode;
    if (pm !== null && pm !== 'keep') cam.warnUnsupportedTuningOnce('power_mode', 'powerWorkingMode');
  }
  const updates = telemetry.evaluateRecordingModeChanges(props);
  if (updates.length === 0) {
    if (telemetry.isRecordingModeAligned(props)) {
      telemetry.markRecordingModeChecked();
    }
    return;
  }
  const recordingSyncMap = eufySession.getPropertySyncMap(PROPERTY_SYNC_KINDS.RECORDING);
  void runEpochGuardedSync(recordingSyncMap, cam, async (isCurrentEpoch) => {
    const override = telemetry.describeRecordingOverride(props, updates);
    log.warn(
      cam,
      'overriding existing Eufy power settings with configured power_mode="' +
        override.powerMode +
        '" (existing: ' +
        override.existingSummary +
        ' -> applying: ' +
        override.targetSummary +
        ')'
    );
    const writes = updates.map((upd) => {
      log.debug(
        cam,
        'syncing Eufy hardware property ' +
          upd.name +
          ' (' +
          (upd.currentValue ?? 'n/a') +
          ' -> ' +
          upd.targetValue +
          ')'
      );
      return setCameraPropertyDetailed(cam, upd.name, upd.targetValue);
    });
    const results = await Promise.all(writes);
    if (isCurrentEpoch()) {
      for (let i = 0; i < updates.length; i++) {
        if (results[i] && results[i].ok) {
          telemetry.applyConfirmedRecordingProperty(updates[i].name, updates[i].targetValue);
        }
      }
      if (results.every(isSettledPropertyWrite)) {
        telemetry.markRecordingModeChecked();
      }
    }
  });
}

const PARTIAL_NO_REBUILD_OPTS = Object.freeze({allowCardRebuild: false, fullSync: false});
const PARTIAL_REBUILD_OPTS = Object.freeze({allowCardRebuild: true, fullSync: false});
const FULL_NO_REBUILD_OPTS = Object.freeze({allowCardRebuild: false, fullSync: true});
const FULL_REBUILD_OPTS = Object.freeze({allowCardRebuild: true, fullSync: true});

/**
 * Resolves card-rebuild and full-sync flags for applyDeviceProperties.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{allowCardRebuild?: boolean, fullSync?: boolean}} [options={}] - Sync options.
 * @returns {Readonly<{allowCardRebuild: boolean, fullSync: boolean}>}
 */
function resolveApplyDeviceOptions(cam, options = {}) {
  const isObj = options !== null && typeof options === 'object';
  const fullSync = !isObj || options.fullSync !== false;
  const telemetry = cam.getTelemetry();
  const allowCardRebuild =
    isObj && typeof options.allowCardRebuild === 'boolean'
      ? options.allowCardRebuild
      : fullSync
        ? !telemetry.hasBatteryReading()
        : false;
  if (fullSync) {
    return allowCardRebuild ? FULL_REBUILD_OPTS : FULL_NO_REBUILD_OPTS;
  }
  return allowCardRebuild ? PARTIAL_REBUILD_OPTS : PARTIAL_NO_REBUILD_OPTS;
}

/**
 * Emits any info/warn/debug log message produced by `cam.applyTelemetryProperties()`.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {{ logLevel: string, logMsg: string }} outcome - Telemetry application outcome.
 */
function emitTelemetryOutcomeLog(cam, outcome) {
  switch (outcome.logLevel) {
    case 'warn':
      log.warn(cam, outcome.logMsg);
      break;
    case 'info':
      log.info(cam, outcome.logMsg);
      break;
    case 'debug':
      log.debug(cam, outcome.logMsg);
      break;
    default:
      break;
  }
}

/**
 * Applies device telemetry properties from eufy-security-ws to a camera's Telemetry domain model.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {Record<string, unknown>} props - Properties dictionary from device.get_properties, start_listening, or event.
 * @param {{allowCardRebuild?: boolean, fullSync?: boolean}} [options] - Sync options.
 */
function applyDeviceProperties(cam, props, options) {
  if (!props || typeof props !== 'object') return;
  const {allowCardRebuild, fullSync} = resolveApplyDeviceOptions(cam, options);
  syncPtzCapabilitiesFromProperties(cam, props, fullSync);

  if (fullSync && cam.hasPowerConservationEnabled()) {
    checkHardwareRecordingSettings(cam, props);
  }
  if (fullSync || 'stationSerialNumber' in props || 'rtspStreamUrl' in props || 'rtspStream' in props) {
    syncCameraRtspProperties(cam, {
      stationSn: unwrapProperty(props.stationSerialNumber),
      rtspUrlProp: unwrapProperty(props.rtspStreamUrl),
      rtspStreamProp: unwrapProperty(props.rtspStream),
    });
  }
  if (fullSync) {
    checkStreamingQuality(cam, props);
  }
  const outcome = cam.applyTelemetryProperties(props, allowCardRebuild);
  if (fullSync || hasMotionDetectionProperty(props)) {
    logTriggerDetectionWarningIfNeeded(cam);
  }
  emitTelemetryOutcomeLog(cam, outcome);

  const onOfflineStop = getOfflineStopCallback();
  const onOnlineResume = getOnlineResumeCallback();
  const telemetry = cam.getTelemetry();
  const session = cam.getSession();
  if (telemetry.isDeviceOffline()) {
    if (session.isActive() && onOfflineStop) {
      onOfflineStop(cam);
      return;
    }
    if (!outcome.hadInitialTelemetry) {
      if (outcome.shouldRebuildCard && cam.hasOfflineSnapshotToSeed()) {
        eufySession.invokeRenderCards(cam);
      }
      eufySession.invokeSeedOfflineSnapshot(cam);
      return;
    }
    if (!cam.isSeedingOfflineSnapshot()) {
      eufySession.invokeStopEncoder(cam);
    }
    return;
  }

  if (outcome.shouldRebuildCard) {
    eufySession.invokeRenderCards(cam);
    if (!session.isBackfillPlayback()) {
      eufySession.invokePushFrame(cam);
    }
  }
  const frames = cam.getFrames();
  if ((cam.shouldResumeOfflineEncoder() || !frames.hasEncoderProcess()) && onOnlineResume) {
    onOnlineResume(cam);
  }
}

/**
 * Returns true if the 60-minute unforced offline HomeBase poll_refresh cooldown has elapsed.
 *
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean}
 */
function isOfflinePollRefreshDue(now) {
  return eufySession.isOfflinePollRefreshDue(now, OFFLINE_POLL_REFRESH_COOLDOWN_MS);
}

/**
 * Returns true when `cam` is offline due to a recoverable power, link, or timeout condition.
 *
 * @param {Camera} cam - Configured Eufy camera.
 * @returns {boolean}
 */
function needsOfflinePollRefresh(cam) {
  const telemetry = cam.getTelemetry();
  return telemetry.shouldPollRefreshWhileOffline();
}

/**
 * Records that the eufy-security-ws cloud driver is disconnected (e.g., during a WAN outage),
 * suppressing unforced `driver.poll_refresh` calls once initial telemetry is loaded.
 */
function noteCloudDriverDisconnected() {
  eufySession.setCloudDriverOffline(true);
}

/**
 * Records that the eufy-security-ws cloud driver is connected, clearing any burned unforced poll cooldown
 * on an offline -> online transition so WAN recovery can refresh offline cameras immediately.
 */
function noteCloudDriverConnected() {
  if (eufySession.isCloudDriverOffline()) {
    eufySession.clearPollRefreshCooldown();
  }
  eufySession.setCloudDriverOffline(false);
}

/**
 * Returns true if HomeBase should run driver.poll_refresh before querying device.get_properties.
 *
 * @param {Camera[]} eufyCams - Configured non-direct Eufy cameras.
 * @param {boolean} forceRefresh - Explicit forced refresh flag.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {boolean}
 */
function shouldPollRefreshHomeBase(eufyCams, forceRefresh, now) {
  if (eufyCams.length === 0) return false;
  if (forceRefresh) return true;
  if (eufySession.isCloudDriverOffline() && isInitialTelemetryLoaded()) return false;
  return eufyCams.some(needsOfflinePollRefresh) && isOfflinePollRefreshDue(now);
}

/**
 * Resumes sleeping encoders for online cameras when telemetry refresh could not be completed.
 *
 * @param {Camera[]} eufyCams - Configured non-direct Eufy cameras.
 * @param {((cam: Camera) => void)|null} onOnlineResume - Callback resuming sleeping encoders.
 */
function resumeOnlineEncodersWithoutTelemetry(eufyCams, onOnlineResume) {
  if (!onOnlineResume) {
    return;
  }
  for (const cam of eufyCams) {
    const telemetry = cam.getTelemetry();
    const frames = cam.getFrames();
    if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess()) {
      onOnlineResume(cam);
    }
  }
}

/**
 * Queries `device.get_properties` for each camera in `targetCams`, applying received telemetry or resuming
 * online encoders on RPC failure.
 *
 * @param {Camera[]} targetCams - Cameras whose properties should be queried.
 * @param {((cam: Camera) => void)|null} onOnlineResume - Callback resuming sleeping encoders.
 * @returns {Promise<boolean>} True if the loop finished while WebSocket remained ready.
 */
async function fetchDevicePropertiesForCameras(targetCams, onOnlineResume) {
  if (!isWsReady()) {
    return false;
  }
  for (const cam of targetCams) {
    if (!isWsReady()) {
      return false;
    }
    const res = await call({command: 'device.get_properties', serialNumber: cam.getSerial()});
    if (!isWsReady() || res.errorCode === WS_CLOSED_ERROR_CODE) {
      return false;
    }
    const telemetry = cam.getTelemetry();
    const frames = cam.getFrames();
    if (res.success && res.result && isPlainPropBag(res.result.properties)) {
      applyDeviceProperties(cam, res.result.properties);
    } else if (!res.success) {
      log.warn(cam, 'device.get_properties failed: ' + formatRpcError(res));
      if (!telemetry.isDeviceOffline() && !frames.hasEncoderProcess() && onOnlineResume) {
        onOnlineResume(cam);
      }
    }
  }
  return isWsReady();
}

/**
 * Executes one serialized HomeBase poll_refresh (when due) and per-camera device.get_properties pass.
 *
 * @param {boolean} forceRefresh - Whether to force driver.poll_refresh regardless of cooldown.
 */
async function runTelemetryFetchPass(forceRefresh) {
  ensureCameraEncodersStarted({rtspDirectOnly: true});
  if (!isWsReady()) {
    return;
  }
  const epoch = eufySession.connectionEpoch;
  const eufyCams = getCams().filter((c) => c.usesEufyWs());
  const refreshNow = Date.now();
  const shouldRefreshHomeBase = shouldPollRefreshHomeBase(eufyCams, forceRefresh, refreshNow);
  const onOnlineResume = getOnlineResumeCallback();
  if (shouldRefreshHomeBase) {
    eufySession.markPollRefreshed(refreshNow);
    log.debug('bridge', 'polling HomeBase via driver.poll_refresh for fresh battery telemetry');
    const pollRes = await call({command: 'driver.poll_refresh'});
    if (!isWsReady() || eufySession.connectionEpoch !== epoch || pollRes.errorCode === WS_CLOSED_ERROR_CODE) {
      return;
    }
    if (!pollRes.success) {
      const pollErr = formatRpcError(pollRes);
      const isTimeoutFailure = pollRes.errorCode === NO_REPLY_ERROR_CODE;
      if (!isTimeoutFailure) {
        eufySession.clearPollRefreshCooldown();
        noteCloudDriverDisconnected();
      }
      log.warn(
        'bridge',
        'driver.poll_refresh failed (errorCode=' +
          pollErr +
          '), ' +
          (isTimeoutFailure
            ? 'reconnecting eufy-security-ws driver and stations'
            : 'reconnecting eufy-security-ws cloud driver while preserving connected HomeBase stations')
      );
      await invokeRecoverDriverAndStations('driver.poll_refresh ' + pollErr);
      if (!isWsReady() || eufySession.connectionEpoch !== epoch) {
        return;
      }
      if (isTimeoutFailure) {
        resumeOnlineEncodersWithoutTelemetry(eufyCams, onOnlineResume);
        return;
      }
      const nonOfflineCams = eufyCams.filter((c) => !c.getTelemetry().isDeviceOffline());
      const loadedCached = await fetchDevicePropertiesForCameras(nonOfflineCams, onOnlineResume);
      if (loadedCached) {
        markInitialTelemetryLoaded();
      }
      return;
    }
    eufySession.setCloudDriverOffline(false);
    await sleep(POLL_REFRESH_SETTLE_MS);
    if (!isWsReady() || !getOpenWsSocket() || eufySession.connectionEpoch !== epoch) {
      return;
    }
  }
  const targetCams =
    !shouldRefreshHomeBase && eufySession.isCloudDriverOffline()
      ? eufyCams.filter((c) => !c.getTelemetry().isDeviceOffline())
      : eufyCams;
  const completed = await fetchDevicePropertiesForCameras(targetCams, onOnlineResume);
  if (completed) {
    markInitialTelemetryLoaded();
  }
}

/**
 * Queries device.get_properties for all configured cameras so battery, charging/power mode,
 * Wi-Fi signal/RSSI, temperature, and streaming quality are populated on API schema 13+.
 * Concurrent callers coalesce onto the active pass; a forced request arriving during an
 * unforced pass schedules one forced follow-up pass before resolving.
 *
 * @param {boolean} [forceRefresh=false] - Whether to force a driver.poll_refresh before reading properties.
 * @returns {Promise<void>}
 */
function fetchAllCameraTelemetry(forceRefresh = false) {
  return eufySession.runCoalescedTelemetryFetch(forceRefresh, runTelemetryFetchPass);
}

/**
 * Stops the periodic background telemetry refresh timer when shutting down or resetting tests.
 */
function stopTelemetryPoller() {
  eufySession.stopTelemetryPoller();
}

/**
 * Starts the periodic background telemetry refresh timer if telemetry_poll_secs > 0.
 */
function startTelemetryPoller() {
  eufySession.startTelemetryPoller(TELEMETRY_POLL_MS, () => {
    void fetchAllCameraTelemetry(false);
  });
}

/**
 * Extracts a recognized person's name from an Eufy event payload (such as 'identity person detected'
 * on HomeBase 3) when forward_face_names is enabled.
 *
 * @param {Record<string, unknown>|null|undefined} e - Event object from eufy-security-ws.
 * @param {boolean} [forwardEnabled=FORWARD_FACE_NAMES] - Whether face name forwarding is enabled.
 * @returns {string} Recognized person name, or empty string if unknown/disabled.
 */
function extractRecognizedPerson(e, forwardEnabled = FORWARD_FACE_NAMES) {
  if (!forwardEnabled || !e) {
    return '';
  }
  const rawName = e.person || e.personName || '';
  if (typeof rawName !== 'string') {
    return '';
  }
  const cleaned = rawName.trim();
  if (!cleaned || UNKNOWN_PERSON_PLACEHOLDER_REGEX.test(cleaned)) {
    return '';
  }
  return cleaned;
}

module.exports = {
  isTrackedPropertyEvent,
  resolvePropertyTriggerEvent,
  runEpochGuardedSync,
  setRtspToggleInFlight,
  isRtspToggleInFlight,
  waitForRtspStreamEnabled,
  refreshCameraRtspProperties,
  setCameraProperty,
  setCameraPropertyDetailed,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  noteCloudDriverConnected,
  noteCloudDriverDisconnected,
  startTelemetryPoller,
  stopTelemetryPoller,
  extractRecognizedPerson,
};
