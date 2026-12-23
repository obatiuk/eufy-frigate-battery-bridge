// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure Camera policy helpers, start/end reason and wake log builders, initial coordinator flag resolution,
 * RTSP/mask eligibility rules, label normalization, and hold/duration/cutoff math without Camera imports.
 */
'use strict';

const {cfg, CAMERA_MODES, LIVE_FPS, STREAM_MODES, clampNum} = require('../../infra/config');
const {EUFY_ADAPTERS, resolveEufyBackendLabel} = require('../../infra/config/constants');
const {log} = require('../../infra/logger');
const {ERROR_RTSP_WAKE_TIMEOUT_INITIATOR, ERROR_WATCHDOG_TIMEOUT_INITIATOR} = require('./states');
const {shouldProbeStartupSnapshot} = require('./camera-config-summary');

const MS_PER_SECOND = 1000;
const DEFAULT_MIN_CLEAN_VIDEO_MS = 3000;
const DEFAULT_MID_STREAM_GRACE_MS = 3000;
const DEFAULT_MIN_EXTEND_MS = 5000;
const DEFAULT_EVENT_EXTEND_MARGIN_MS = 5000;
const MOTION_LABEL = 'motion';
const MOTION_EVENT = 'motion detected';
const OBJECTS_MASK_SECTION = 'objects';
const DEFAULT_TRIGGER_LOG_DEBOUNCE_MS = 3000;
const DEFAULT_CANCEL_BACKFILL_VIDEO_MS = 5000;
const SUSTAINED_LIVE_VIDEO_CUTOFF_RATIO = 0.2;
const MIN_SUSTAINED_LIVE_VIDEO_CUTOFF_MS = 3000;
const MAX_SUSTAINED_LIVE_VIDEO_CUTOFF_MS = 15000;
const DEFAULT_MOTION_CLEAR_SETTLE_MS = 5000;
const DEFAULT_MIN_EVENT_VIDEO_MS = 10000;
const DEFAULT_WAKE_INITIATOR = 'bridge';
const EXTERNAL_P2P_WAKE_REASON = 'external P2P wake - eufy-security-ws';
const EXTERNAL_RTSP_WAKE_REASON = 'external RTSP wake - eufy-security-ws';
const EXTERNAL_WAKE_INITIATOR = 'eufy-ws';
const ARBITRATOR_INITIATOR_PREFIX = 'bridge-arbitrator/';

/** @type {ReturnType<import('./frigate-event-filing').FrigateEventFiling['request']>} */
const SUPPRESSED_FRIGATE_EVENT_RESULT = Object.freeze({
  status: /** @type {'cooldown'} */ ('cooldown'),
  upgradedLabel: false,
  attachedPerson: false,
});

const NO_UNEXPECTED_RTSP_ACTION = Object.freeze({
  shouldStopRtsp: false,
  shouldDisableRtspProp: false,
  shouldRestartP2p: false,
});

/**
 * Resolves the transition reason logged when a camera session starts.
 *
 * @param {string} mode - Active stream mode.
 * @returns {string}
 */
function resolveSessionStartReason(mode) {
  if (mode === STREAM_MODES.RTSP) {
    return 'session start: rtsp';
  }
  return mode === STREAM_MODES.DOWNLOAD ? 'session start: backfill download' : 'session start: p2p';
}

/**
 * Resolves the IDLE transition reason logged when a live session ends without entering COOLDOWN.
 *
 * @param {boolean|undefined} hadVideo - Whether the session decoded video.
 * @param {boolean} preemptedByViewer - Whether stopped by a viewer switching cameras.
 * @returns {string}
 */
function resolveLiveEndIdleReason(hadVideo, preemptedByViewer) {
  if (preemptedByViewer) {
    return 'preempted by viewer';
  }
  return hadVideo ? 'direct rtsp session ended' : 'session ended without video';
}

/**
 * Resolves the wake reason string logged when adopting an external Eufy backend wake.
 *
 * @param {string} mode - Adopted stream mode ('rtsp' or 'p2p').
 * @returns {string}
 */
function resolveExternalWakeReason(mode) {
  const prefix = mode === STREAM_MODES.RTSP ? 'external RTSP wake - ' : 'external P2P wake - ';
  return prefix + resolveEufyBackendLabel(cfg.eufy_adapter);
}

/**
 * Formats the structured WAKE log line for an RTSP session start.
 *
 * @param {string} initiator - Session wake initiator.
 * @param {string} reason - Session wake reason.
 * @param {{ priority: number, sessionId: number }} meta - Effective priority and session id.
 * @returns {string}
 */
function formatRtspWakeLog(initiator, reason, meta) {
  return (
    'WAKE [RTSP] (initiator=' +
    (initiator || DEFAULT_WAKE_INITIATOR) +
    ', reason="' +
    reason +
    '", priority=' +
    meta.priority +
    ', session=' +
    meta.sessionId +
    ')'
  );
}

/**
 * Formats the structured WAKE log line for a P2P session start.
 *
 * @param {string} initiator - Session wake initiator.
 * @param {string} reason - Session wake reason.
 * @param {{ stationKey: string, priority: number, sessionId: number, lowBattery: boolean }} meta - Log metadata.
 * @returns {string}
 */
function formatP2pWakeLog(initiator, reason, meta) {
  const ecoTag = meta.lowBattery ? ' [low-battery economy mode]' : '';
  return (
    'WAKE (initiator=' +
    (initiator || DEFAULT_WAKE_INITIATOR) +
    ', reason="' +
    reason +
    '", station=' +
    meta.stationKey +
    ', priority=' +
    meta.priority +
    ', session=' +
    meta.sessionId +
    ')' +
    ecoTag
  );
}

/**
 * Formats the structured WAKE log line for a backfill clip download start.
 *
 * @param {{ reason: string, storagePath: string }} clip - Queued backfill clip descriptor.
 * @param {number} sessionId - Started download session id.
 * @returns {string}
 */
function formatBackfillDownloadWakeLog(clip, sessionId) {
  return (
    'WAKE [BACKFILL DOWNLOAD] (initiator=bridge-backfill, reason="' +
    clip.reason +
    '", path="' +
    clip.storagePath +
    '", session=' +
    sessionId +
    ')'
  );
}

/**
 * Resolves initial RTSP-support and startup-snapshot probe flags from frozen camera configuration.
 *
 * @param {import('../../infra/config/camera-config').ResolvedCameraConfig} resolvedCfg - Normalized frozen config.
 * @param {{
 *   rawCamCfg: import('../../infra/config').CameraConfig|Record<string, unknown>,
 *   sleepScreen: string,
 *   cachedFrame: Uint8Array|null,
 * }} boot - Raw input config, resolved card sleep_screen, and initial cached snapshot buffer.
 * @returns {{ rtspSupported: boolean, needsStartupSnapshot: boolean }}
 */
function resolveInitialCoordinatorFlags(resolvedCfg, boot) {
  const caps = resolvedCfg.getCapabilities();
  const explicitUseRtsp = Boolean(boot.rawCamCfg && boot.rawCamCfg.use_rtsp === true);
  const rtspSupported = Boolean(
    !caps.usesEufyWs ||
    (caps.supportsRtspPull &&
      (resolvedCfg.timers.mode === CAMERA_MODES.RTSP || resolvedCfg.use_rtsp === true || explicitUseRtsp))
  );
  const needsStartupSnapshot = caps.usesEufyWs
    ? shouldProbeStartupSnapshot(boot.sleepScreen, resolvedCfg.startupSnapshot, boot.cachedFrame)
    : false;
  return {rtspSupported, needsStartupSnapshot};
}

/**
 * Resolves the effective base hold window in milliseconds, honoring mirrored Eufy clip length when unset.
 *
 * @param {{ hasExplicitHoldSecs: boolean, holdMs: number }} timers - Frozen camera timer config.
 * @param {boolean} directRtsp - True for direct rtsp_url cameras.
 * @param {number|null} mirroredHoldSecs - Mirrored hardware clip length in seconds, or null.
 * @returns {number}
 */
function resolveMirroredHoldMs(timers, directRtsp, mirroredHoldSecs) {
  if (!directRtsp && !timers.hasExplicitHoldSecs && mirroredHoldSecs !== null) {
    return mirroredHoldSecs * MS_PER_SECOND;
  }
  return timers.holdMs;
}

/**
 * Resolves configured Frigate event duration in seconds, honoring mirrored Eufy clip length when unset.
 *
 * @param {{ hasExplicitEventSecs: boolean, hasExplicitHoldSecs: boolean, eventSecs: number }} timers - Timer config.
 * @param {boolean} directRtsp - True for direct rtsp_url cameras.
 * @param {number|null} mirroredHoldSecs - Mirrored hardware clip length in seconds, or null.
 * @returns {number}
 */
function resolveMirroredEventSecs(timers, directRtsp, mirroredHoldSecs) {
  if (!directRtsp && !timers.hasExplicitEventSecs && !timers.hasExplicitHoldSecs && mirroredHoldSecs !== null) {
    return mirroredHoldSecs;
  }
  return timers.eventSecs;
}

/**
 * Resolves whether Eufy controls early stream end, honoring mirrored device settings when unset.
 *
 * @param {{ hasExplicitEndEarly: boolean, letEufyDecideEnd: boolean }} timers - Frozen camera timer config.
 * @param {boolean} directRtsp - True for direct rtsp_url cameras.
 * @param {boolean|null} mirroredEndEarly - Mirrored hardware end-early setting, or null.
 * @returns {boolean}
 */
function resolveMirroredEndEarly(timers, directRtsp, mirroredEndEarly) {
  if (directRtsp) {
    return false;
  }
  if (!timers.hasExplicitEndEarly && mirroredEndEarly !== null) {
    return mirroredEndEarly;
  }
  return Boolean(timers.letEufyDecideEnd);
}

/**
 * Computes the clamped 20% safety-net cutoff for cancelling pending backfill once live video sustains.
 *
 * @param {unknown} recordingClipLength - Reported hardware clip length in seconds.
 * @param {number} baseHoldMs - Effective base hold duration in milliseconds.
 * @returns {number}
 */
function computeSustainedLiveVideoCutoffMs(recordingClipLength, baseHoldMs) {
  const baseMs =
    typeof recordingClipLength === 'number' && recordingClipLength > 0
      ? recordingClipLength * MS_PER_SECOND
      : baseHoldMs;
  return clampNum(
    Math.round(baseMs * SUSTAINED_LIVE_VIDEO_CUTOFF_RATIO),
    MIN_SUSTAINED_LIVE_VIDEO_CUTOFF_MS,
    MAX_SUSTAINED_LIVE_VIDEO_CUTOFF_MS,
    DEFAULT_CANCEL_BACKFILL_VIDEO_MS
  );
}

/**
 * Selects the playback frame rate for backfill scaling, preferring the clip clock over the default live rate.
 *
 * @param {number} clipFps - Clip playback FPS tracked by BackfillState.
 * @param {number|undefined} overrideFps - Optional caller FPS override.
 * @returns {number}
 */
function resolveEffectiveBackfillFps(clipFps, overrideFps) {
  return overrideFps === undefined || (overrideFps === LIVE_FPS && clipFps < LIVE_FPS) ? clipFps : overrideFps;
}

/**
 * Returns true when download frame pacing should follow the backfill clip clock instead of a caller interval.
 *
 * @param {number|undefined} frameIntervalMs - Optional caller interval in milliseconds.
 * @param {number} clipFps - Clip playback FPS tracked by BackfillState.
 * @param {number} defaultPaceMs - Default live frame pace in milliseconds.
 * @returns {boolean}
 */
function shouldUseBackfillClipClock(frameIntervalMs, clipFps, defaultPaceMs) {
  return frameIntervalMs === undefined || (frameIntervalMs === defaultPaceMs && clipFps < LIVE_FPS);
}

/**
 * Computes effective Frigate event duration in seconds for either active backfill playback or live hold.
 *
 * @param {{
 *   configuredEventSecs: number,
 *   isBackfillPlayback: boolean,
 *   clipFps: number,
 *   liveFps: number|undefined,
 *   remainingFrames: number,
 *   marginSecs: number,
 *   isActive: boolean,
 *   wantUntil: number,
 *   now: number,
 * }} spec - Duration calculation inputs.
 * @returns {number}
 */
function computeEffectiveEventDurationSecs(spec) {
  if (spec.isBackfillPlayback) {
    const backfillFps = resolveEffectiveBackfillFps(spec.clipFps, spec.liveFps);
    return (
      Math.max(spec.configuredEventSecs, Math.ceil(spec.remainingFrames / Math.max(1, backfillFps))) + spec.marginSecs
    );
  }
  const remainingHoldSecs = spec.isActive ? Math.ceil(Math.max(0, spec.wantUntil - spec.now) / MS_PER_SECOND) : 0;
  return Math.max(spec.configuredEventSecs, remainingHoldSecs);
}

/**
 * Normalizes raw 'motion detected' labels to Frigate's canonical 'motion' label.
 *
 * @param {string} label - Raw event label.
 * @returns {string}
 */
function normalizeFrigateEventLabel(label) {
  return label === MOTION_EVENT ? MOTION_LABEL : label;
}

/**
 * Returns true when an active in-progress Frigate object suppresses filing a duplicate event.
 *
 * @param {{
 *   isActiveLive: boolean,
 *   dispatchedAt: number,
 *   sessionStartedAt: number,
 *   isInFlight: boolean,
 *   hasInProgressObject: boolean,
 *   currentLabel: string,
 *   nextLabel: string,
 *   currentPerson: string,
 *   personName: string,
 * }} spec - Event upgrade evaluation inputs.
 * @returns {boolean}
 */
function shouldSuppressFrigateEventUpgrade(spec) {
  const dispatchedInSession = spec.dispatchedAt > 0 && spec.dispatchedAt >= spec.sessionStartedAt;
  const isLabelUpgrade = spec.currentLabel === MOTION_LABEL && spec.nextLabel !== MOTION_LABEL;
  const isPersonAttachment = Boolean(spec.personName && !spec.currentPerson);
  return Boolean(
    spec.isActiveLive &&
    dispatchedInSession &&
    !spec.isInFlight &&
    spec.hasInProgressObject &&
    !isLabelUpgrade &&
    !isPersonAttachment
  );
}

/**
 * Returns the active external Eufy wake initiator (`'eufy-sdk'` or `'eufy-ws'`) from runtime config.
 *
 * @returns {'eufy-ws'|'eufy-sdk'}
 */
function getExternalWakeInitiator() {
  return cfg.eufy_adapter === EUFY_ADAPTERS.EUFY_SDK ? EUFY_ADAPTERS.EUFY_SDK : EUFY_ADAPTERS.EUFY_WS;
}

/**
 * Returns true when an active session is a piggybacked external wake in backfill-only mode without a waking viewer.
 *
 * @param {boolean} isActive - Whether a session is active.
 * @param {boolean} alwaysBackfill - Whether the camera operates in backfill-only mode.
 * @param {{ initiator: string, hasWakingViewer: boolean }} meta - Session initiator and viewer status.
 * @returns {boolean}
 */
function isPiggybackedExternalSession(isActive, alwaysBackfill, meta) {
  return Boolean(isActive && alwaysBackfill && meta.initiator === getExternalWakeInitiator() && !meta.hasWakingViewer);
}

/**
 * Returns true when the termination initiator represents a wake timeout error.
 *
 * @param {string} initiator - Termination initiator string.
 * @returns {boolean}
 */
function isWakeTimeoutInitiator(initiator) {
  return initiator === ERROR_WATCHDOG_TIMEOUT_INITIATOR || initiator === ERROR_RTSP_WAKE_TIMEOUT_INITIATOR;
}

/**
 * Returns true when a preempted live event still has remaining hold time and should be requeued for backfill.
 *
 * @param {{
 *   wasEventActive: boolean,
 *   isDownload: boolean,
 *   preemptedByViewer: boolean,
 *   initiator: string,
 *   prevMotionUntil: number,
 * }} snap - Pre-end session snapshot.
 * @param {number} effectiveNow - Clamped termination timestamp in milliseconds.
 * @returns {boolean}
 */
function shouldRequeuePreemptedEvent(snap, effectiveNow) {
  const isPreemptInitiator = snap.preemptedByViewer || String(snap.initiator).startsWith(ARBITRATOR_INITIATOR_PREFIX);
  return Boolean(snap.wasEventActive && !snap.isDownload && isPreemptInitiator && snap.prevMotionUntil > effectiveNow);
}

/**
 * Returns true when the Frigate 'objects' mask section already matches the synced polygon.
 *
 * @param {'motion'|'objects'|string} section - Frigate mask section.
 * @param {boolean} matchesSyncedPolygon - Whether the polygon matches the last synced objects mask.
 * @returns {boolean}
 */
function isObjectsMaskSectionSynced(section, matchesSyncedPolygon) {
  return Boolean(section === OBJECTS_MASK_SECTION && matchesSyncedPolygon);
}

/**
 * Evaluates corrective actions when hardware emits an unexpected 'rtsp livestream started' event.
 *
 * @param {{
 *   unexpectedRtspActive: boolean,
 *   isBackfillPlayback: boolean,
 *   isRtspCurrent: boolean,
 *   isP2pCurrent: boolean,
 *   hasGotVideo: boolean,
 *   supportsRtspPull: boolean,
 *   usesEufyWs: boolean,
 *   rtspUrl: string,
 * }} spec - Current session and capability state.
 * @returns {Readonly<{ shouldStopRtsp: boolean, shouldDisableRtspProp: boolean, shouldRestartP2p: boolean }>}
 */
function evaluateUnexpectedRtspStartPolicy(spec) {
  if (
    spec.unexpectedRtspActive ||
    spec.isBackfillPlayback ||
    spec.isRtspCurrent ||
    (spec.isP2pCurrent && spec.hasGotVideo) ||
    (spec.supportsRtspPull && !spec.isP2pCurrent)
  ) {
    return NO_UNEXPECTED_RTSP_ACTION;
  }
  const shouldDisableRtspProp = Boolean(spec.usesEufyWs && (!spec.supportsRtspPull || !spec.rtspUrl));
  const shouldRestartP2p = Boolean(spec.isP2pCurrent && !spec.hasGotVideo);
  return Object.freeze({shouldStopRtsp: true, shouldDisableRtspProp, shouldRestartP2p});
}

/**
 * Computes updated station serial, RTSP URL, and RTSP support flags from discovered device properties.
 *
 * @param {{
 *   currentStationSerial: string,
 *   currentRtspUrl: string,
 *   currentRtspSupported: boolean,
 *   supportsRtspPull: boolean,
 *   adapterSupportsRtsp?: boolean,
 *   usesEufyWs: boolean,
 *   stationSn: unknown,
 *   rtspUrlProp: unknown,
 *   rtspStreamProp: unknown,
 * }} spec - Existing config and incoming property values.
 * @returns {{ nextStationSerial: string, nextRtspUrl: string, nextRtspSupported: boolean, urlChanged: boolean }}
 */
function evaluateDiscoveredRtspConfig(spec) {
  const nextStationSerial =
    spec.stationSn && typeof spec.stationSn === 'string' ? spec.stationSn : spec.currentStationSerial;
  if (!spec.supportsRtspPull || spec.adapterSupportsRtsp === false) {
    return {nextStationSerial, nextRtspUrl: spec.currentRtspUrl, nextRtspSupported: false, urlChanged: false};
  }
  const nextRtspSupported = typeof spec.rtspStreamProp === 'boolean' ? true : spec.currentRtspSupported;
  if (
    spec.usesEufyWs &&
    spec.rtspUrlProp &&
    typeof spec.rtspUrlProp === 'string' &&
    spec.currentRtspUrl !== spec.rtspUrlProp
  ) {
    return {nextStationSerial, nextRtspUrl: spec.rtspUrlProp, nextRtspSupported: true, urlChanged: true};
  }
  return {nextStationSerial, nextRtspUrl: spec.currentRtspUrl, nextRtspSupported, urlChanged: false};
}

/**
 * Returns true when a pending backfill clip should be cancelled because live streaming is confirmed.
 *
 * @param {{
 *   hasPendingJob: boolean,
 *   urgentTest: boolean,
 *   activeMode: string,
 *   videoStartRef: number,
 *   effectiveVideoEnd: number,
 *   minVideoMs: number,
 *   runtimeExtended: boolean,
 *   sawObject: boolean,
 * }} spec - Cancellation inputs.
 * @returns {boolean}
 */
function shouldCancelBackfillForLive(spec) {
  if (!spec.hasPendingJob || spec.urgentTest || spec.activeMode === STREAM_MODES.DOWNLOAD) {
    return false;
  }
  const hasSustainedLiveVideo =
    spec.videoStartRef > 0 && spec.effectiveVideoEnd - spec.videoStartRef >= spec.minVideoMs;
  return Boolean(spec.runtimeExtended || spec.sawObject || hasSustainedLiveVideo);
}

/** @type {WeakMap<object, string>} */
const cameraExplicitModes = new WeakMap();
/** @type {WeakMap<object, string>} */
const cameraUnsupportedModeReasons = new WeakMap();
/** @type {WeakMap<object, boolean>} */
const cameraAdapterSupportsRtsp = new WeakMap();
/** @type {WeakMap<object, Set<string>>} */
const cameraWarnedUnsupportedTuning = new WeakMap();

/**
 * Records the explicitly configured `mode` from `rawCamCfg` (or `''` when omitted) for D5 capability validation.
 *
 * @param {object} cam - Owning Camera instance.
 * @param {Record<string, unknown>|null|undefined} rawCamCfg - Raw camera configuration object.
 */
function registerCameraExplicitMode(cam, rawCamCfg) {
  const rawMode = rawCamCfg && typeof rawCamCfg.mode === 'string' ? rawCamCfg.mode.trim().toLowerCase() : '';
  if (rawMode === CAMERA_MODES.RTSP || rawMode === CAMERA_MODES.BACKFILL) {
    cameraExplicitModes.set(cam, rawMode);
  }
}

/**
 * Returns the active D5 unsupported explicit-mode reason for `cam`, or `''` when supported.
 *
 * @param {object} cam - Owning Camera instance.
 * @returns {string}
 */
function getUnsupportedModeReason(cam) {
  return cameraUnsupportedModeReasons.get(cam) || '';
}

/**
 * Returns whether the active Eufy adapter supports RTSP pull for `cam` (defaults true when unset).
 *
 * @param {object} cam - Owning Camera instance.
 * @returns {boolean}
 */
function getAdapterSupportsRtsp(cam) {
  return cameraAdapterSupportsRtsp.get(cam) !== false;
}

/**
 * Evaluates explicit `mode: "rtsp"` / `"backfill"` against adapter and optional device capabilities (D5).
 * Marks only this camera `Disconnected` via its reason string and logs one loud `[ERROR]` when unsupported.
 *
 * @param {{ isRtspDirect: () => boolean, getScopeName: () => string } &
 *   import('../../infra/logger').LogScopeInput} cam - Owning Camera instance.
 * @param {{ supportsBackfillQuery?: boolean, supportsRtsp?: boolean }|null|undefined} adapterCaps - Adapter caps.
 * @param {{ supportsBackfill?: boolean, supportsRtsp?: boolean }|null} [deviceCaps=null] - Optional device caps.
 * @returns {string}
 */
function evaluateAdapterModeSupport(cam, adapterCaps, deviceCaps = null) {
  if (adapterCaps && typeof adapterCaps.supportsRtsp === 'boolean') {
    cameraAdapterSupportsRtsp.set(cam, adapterCaps.supportsRtsp);
  }
  const explicitMode = cameraExplicitModes.get(cam) || '';
  let nextReason = '';
  let missingCap = '';
  if (explicitMode === CAMERA_MODES.BACKFILL) {
    const adapterMissing = Boolean(adapterCaps && adapterCaps.supportsBackfillQuery === false);
    const deviceMissing = Boolean(deviceCaps && deviceCaps.supportsBackfill === false);
    if (adapterMissing || deviceMissing) {
      missingCap = 'supportsBackfillQuery';
      nextReason = 'mode="backfill" requires adapter/device capability ' + missingCap;
    }
  } else if (explicitMode === CAMERA_MODES.RTSP && !cam.isRtspDirect()) {
    const adapterMissing = Boolean(adapterCaps && adapterCaps.supportsRtsp === false);
    const deviceMissing = Boolean(deviceCaps && deviceCaps.supportsRtsp === false);
    if (adapterMissing || deviceMissing) {
      missingCap = 'supportsRtsp';
      nextReason = 'mode="rtsp" requires adapter/device capability ' + missingCap;
    }
  }
  const prevReason = cameraUnsupportedModeReasons.get(cam) || '';
  if (nextReason) {
    cameraUnsupportedModeReasons.set(cam, nextReason);
    if (prevReason !== nextReason) {
      log.error(cam, 'unsupported camera config: ' + nextReason + ' (marking only this camera Disconnected)');
    }
  } else {
    cameraUnsupportedModeReasons.delete(cam);
  }
  return nextReason;
}

/**
 * Logs a loud one-time `[WARN]` for an unsupported opted-in tuning setting (D7) while keeping the camera streaming.
 *
 * @param {object} cam - Owning Camera instance.
 * @param {string} settingKey - `config.yaml` setting key (e.g. `power_mode`, `streaming_quality`).
 * @param {string} missingCap - Missing runtime adapter or device capability.
 */
function warnUnsupportedTuningOnce(cam, settingKey, missingCap) {
  let warned = cameraWarnedUnsupportedTuning.get(cam);
  if (!warned) {
    warned = new Set();
    cameraWarnedUnsupportedTuning.set(cam, warned);
  }
  if (warned.has(settingKey)) {
    return;
  }
  warned.add(settingKey);
  log.warn(
    cam,
    'skipping unsupported opted-in setting "' +
      settingKey +
      '" (missing capability: ' +
      missingCap +
      '); camera will keep streaming'
  );
}

const CameraPolicies = Object.freeze({
  MS_PER_SECOND,
  DEFAULT_MIN_CLEAN_VIDEO_MS,
  DEFAULT_MID_STREAM_GRACE_MS,
  DEFAULT_MIN_EXTEND_MS,
  DEFAULT_EVENT_EXTEND_MARGIN_MS,
  SUPPRESSED_FRIGATE_EVENT_RESULT,
  DEFAULT_TRIGGER_LOG_DEBOUNCE_MS,
  DEFAULT_MOTION_CLEAR_SETTLE_MS,
  DEFAULT_MIN_EVENT_VIDEO_MS,
  DEFAULT_WAKE_INITIATOR,
  EXTERNAL_WAKE_INITIATOR,
  getExternalWakeInitiator,
  registerCameraExplicitMode,
  getUnsupportedModeReason,
  getAdapterSupportsRtsp,
  evaluateAdapterModeSupport,
  warnUnsupportedTuningOnce,
  resolveSessionStartReason,
  resolveLiveEndIdleReason,
  resolveExternalWakeReason,
  formatRtspWakeLog,
  formatP2pWakeLog,
  formatBackfillDownloadWakeLog,
  resolveInitialCoordinatorFlags,
  resolveMirroredHoldMs,
  resolveMirroredEventSecs,
  resolveMirroredEndEarly,
  computeSustainedLiveVideoCutoffMs,
  resolveEffectiveBackfillFps,
  shouldUseBackfillClipClock,
  computeEffectiveEventDurationSecs,
  normalizeFrigateEventLabel,
  shouldSuppressFrigateEventUpgrade,
  isPiggybackedExternalSession,
  isWakeTimeoutInitiator,
  shouldRequeuePreemptedEvent,
  isObjectsMaskSectionSynced,
  evaluateUnexpectedRtspStartPolicy,
  evaluateDiscoveredRtspConfig,
  shouldCancelBackfillForLive,
});

module.exports = {
  MS_PER_SECOND,
  MOTION_LABEL,
  MOTION_EVENT,
  SUPPRESSED_FRIGATE_EVENT_RESULT,
  DEFAULT_CANCEL_BACKFILL_VIDEO_MS,
  EXTERNAL_P2P_WAKE_REASON,
  EXTERNAL_RTSP_WAKE_REASON,
  EXTERNAL_WAKE_INITIATOR,
  getExternalWakeInitiator,
  resolveSessionStartReason,
  resolveLiveEndIdleReason,
  resolveExternalWakeReason,
  formatRtspWakeLog,
  formatP2pWakeLog,
  formatBackfillDownloadWakeLog,
  resolveInitialCoordinatorFlags,
  resolveMirroredHoldMs,
  resolveMirroredEventSecs,
  resolveMirroredEndEarly,
  computeSustainedLiveVideoCutoffMs,
  resolveEffectiveBackfillFps,
  shouldUseBackfillClipClock,
  computeEffectiveEventDurationSecs,
  normalizeFrigateEventLabel,
  shouldSuppressFrigateEventUpgrade,
  isPiggybackedExternalSession,
  isWakeTimeoutInitiator,
  shouldRequeuePreemptedEvent,
  isObjectsMaskSectionSynced,
  evaluateUnexpectedRtspStartPolicy,
  evaluateDiscoveredRtspConfig,
  shouldCancelBackfillForLive,
  CameraPolicies,
};
