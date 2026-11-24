// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Declarative 7-column / 110-character row builder (HudRowBuilder) and domain-sliced HUD builder (DebugHudBuilder)
 * for the diagnostic "hud" status card theme (left-rail frame stage badge, mode tag, session counter, and 4 rows).
 */
'use strict';

const {
  LIVE_FPS,
  IDLE_FPS,
  CAMERA_MODES,
  STREAM_MODES,
  CARD_STATUS_TITLES,
  FRAME_STAGE_MARKERS,
  POWER_WORKING_MODES,
  OPTIMAL_BATTERY_MAX_CLIP_SECS,
  SURVEILLANCE_HOLD_SECS,
  MAX_STREAMING_QUALITY,
  COLOR_RED,
  COLOR_GREEN,
} = require('../../config');
const {STATUS_KINDS, WIFI_SIGNAL_LEVELS, resolveStatusVisual} = require('../telemetry-visuals');
const {BACKFILL_STATES, BACKFILL_MAX_QUERY_ATTEMPTS} = require('../backfill-job');
const {SESSION_STATES, FRIGATE_EVENT_STATES, DECODER_STATES} = require('./states');

/**
 * @typedef {{
 *   sessionState: string, prevSessionState: string, sessionStateChangedAt: number, decoderState: string,
 *   holdUntilMs: number|null, live: boolean, measuredFps: number,
 *   backfillState: string, backfillAttempts: number, backfillWaitSince: number|null, backfillClipQueueLength: number,
 *   wsOk: boolean, stationOk: boolean, frigateOk: boolean, go2rtcOk: boolean,
 *   liveQueueLength: number, downloadQueueLength: number, droppedFrames: number, restarts: number,
 *   lightOn: boolean, battery: number|null, charging: boolean, lowBattery: boolean,
 *   wifi: number|null, rssi: number|null, idleRssiChangeCount: number, temp: number|null,
 *   hwPowerMode: unknown, hwClipLength: unknown, hwEndEarly: unknown, hwQuality: unknown,
 *   rtspEnabled: boolean, lastSeen: string|null,
 *   active: boolean, activeMode: string|null, lastMotionAt: number, lastVideoAt: number,
 *   wakingViewers: number, viewers: number, triggersActive: boolean, motionClearedAt: number, stoppingP2p: boolean,
 *   eventState: string, eventUntil: number, lastCreatedEventId: unknown,
 *   downloadPlayedFrames: number, downloadDecodedFrames: number, backfillContinuation: boolean, wakeInitiator: unknown
 * }} DebugHudSnapshot
 */

/**
 * @typedef {Readonly<{
 *   frameMarker: string,
 *   statusKind: string,
 *   badgeRgb: readonly number[],
 *   modeTag: string,
 *   sessionTag: string
 * }>} DebugHudRail
 */

/**
 * @typedef {Readonly<{
 *   rail: DebugHudRail,
 *   rows: ReadonlyArray<string>
 * }>} DebugHudModel
 */

/**
 * @typedef {{
 *   mode: string,
 *   directRtsp: boolean,
 *   sessionId: number,
 *   frameMarkerOverride: string|null,
 *   statusTitleOverride: string|null,
 *   sessionState: string,
 *   prevSessionState: string,
 *   sessionStateChangedAt: number,
 *   live: boolean,
 *   streamingLive: boolean,
 *   waiting: boolean,
 *   measuredFps: number,
 *   liveQueueLength: number,
 *   stoppingP2p: boolean,
 *   active: boolean,
 *   activeMode: string|null,
 *   gotVideo: boolean,
 *   passiveProbe: boolean,
 *   decoderState: string,
 *   holdUntilMs: number|null,
 *   lastMotionAt: number,
 *   lastVideoAt: number,
 *   motionClearedAt: number,
 *   droppedFrames: number,
 *   restarts: number,
 *   wakeInitiator: unknown,
 *   wakingViewers: number,
 *   viewers: number,
 *   triggersActive: boolean,
 *   wsOk: boolean,
 *   stationOk: boolean,
 *   frigateOk: boolean,
 *   go2rtcOk: boolean,
 *   lightOn: boolean,
 *   battery: number|null,
 *   charging: boolean,
 *   lowBattery: boolean,
 *   wifi: number|null,
 *   rssi: number|null,
 *   idleRssiChangeCount: number,
 *   temp: number|null,
 *   lastSeen: string|null,
 *   hwPowerMode: unknown,
 *   hwClipLength: unknown,
 *   hwEndEarly: unknown,
 *   hwQuality: unknown,
 *   rtspEnabled: boolean,
 *   backfillState: string,
 *   backfillAttempts: number,
 *   backfillWaitSince: number|null,
 *   backfillClipQueueLength: number,
 *   downloadQueueLength: number,
 *   downloadPlayedFrames: number,
 *   downloadDecodedFrames: number,
 *   backfillContinuation: boolean,
 *   hasPendingBackfill: boolean,
 *   eventState: string,
 *   eventUntil: number,
 *   lastCreatedEventId: unknown
 * }} DebugHudState
 */

const DEBUG_HUD_ROW_CHARS = 110;
const MS_PER_SECOND = 1000;
const DECIMAL_BASE = 10;

const HUD_MAX_SECONDS_DISPLAY = 999;
const SECS_PER_MINUTE = 60;
const SECS_PER_HOUR = 3600;
const SECS_PER_DAY = 86400;
const SECS_PER_WEEK = 604800;
const SECS_PER_YEAR = 31536000;
const HUD_MAX_VIDEO_AGE_SECS_DISPLAY = 9.9;
const HUD_STATE_PAD_WIDTH = 7;
const HUD_DEC_PAD_WIDTH = 6;
const HUD_SECS_PAD_WIDTH = 3;
const HUD_FPS_PAD_WIDTH = 2;
const HUD_QUEUE_PAD_WIDTH = 2;
const HUD_SINGLE_DIGIT_WIDTH = 1;
const HUD_TEMP_POS_DIGITS = 2;
const HUD_TEMP_PAD_WIDTH = 3;
const HUD_SEEN_PAD_WIDTH = 5;
const HUD_SESSION_MODE_PAD_WIDTH = 4;
const HUD_RESTARTS_PAD_WIDTH = 2;
const HUD_STOP_PAD_WIDTH = 3;
const HUD_EVENT_STATE_PAD_WIDTH = 6;
const HUD_EVENT_ID_SLICE_LEN = 6;
const HUD_FRAME_COUNT_PAD_WIDTH = 4;
const HUD_INITIATOR_PAD_WIDTH = 8;

const HUD_COL_SEP = ' | ';
const HUD_COL1_WIDTH = 13;
const HUD_COL2_WIDTH = 12;
const HUD_COL3_WIDTH = 10;
const HUD_COL4_WIDTH = 10;
const HUD_COL5_WIDTH = 9;
const HUD_COL6_WIDTH = 25;
const HUD_COL7_WIDTH = 13;
const HUD_COL_SPAN_2 = 2;

const HUD_COL_WIDTHS = Object.freeze([
  HUD_COL1_WIDTH,
  HUD_COL2_WIDTH,
  HUD_COL3_WIDTH,
  HUD_COL4_WIDTH,
  HUD_COL5_WIDTH,
  HUD_COL6_WIDTH,
  HUD_COL7_WIDTH,
]);

const DEBUG_HUD_MAX_SESSION_DISPLAY = 99;
const DEBUG_HUD_SESSION_PAD_LEN = 2;
const DEBUG_HUD_MODE_TAG_LEN = 4;
const DEBUG_HUD_DIRECT_RTSP_TAG = 'DIR ';
const FIRST_BACKFILL_PLAYED_FRAME_COUNT = 1;
const FIRST_BACKFILL_BADGE_R = 234;
const FIRST_BACKFILL_BADGE_G = 179;
const FIRST_BACKFILL_BADGE_B = 8;
const HUD_FIRST_BACKFILL_RGB = Object.freeze([FIRST_BACKFILL_BADGE_R, FIRST_BACKFILL_BADGE_G, FIRST_BACKFILL_BADGE_B]);

/** @type {Readonly<Record<string, string>>} */
const DEBUG_HUD_MODE_TAGS = Object.freeze({
  [CAMERA_MODES.AUTO]: 'AUTO',
  [CAMERA_MODES.RTSP]: 'RTSP',
  [CAMERA_MODES.P2P]: 'P2P ',
  [CAMERA_MODES.BACKFILL]: 'BF  ',
  [CAMERA_MODES.CUSTOM]: 'CUST',
});

const HUD_FLAG_YES = 'Y';
const HUD_FLAG_NO = 'N';
const HUD_LIGHT_ON_LABEL = 'ON ';
const HUD_LIGHT_OFF_LABEL = 'OFF';
const HUD_POWER_CHARGING_LABEL = 'CHG';
const HUD_POWER_LOW_LABEL = 'LOW';
const HUD_POWER_BATTERY_LABEL = 'BAT';
const HUD_SESSION_NONE_LABEL = 'NONE';
const HUD_SESSION_BACKFILL_LABEL = 'BF';
const HUD_SESSION_P2P_FALLBACK = 'P2P';
const HUD_TRIGGER_ACTIVE_LABEL = 'ACTIVE ';
const HUD_TRIGGER_CLEAR_LABEL = 'CLEAR  ';
const HUD_SERVICE_OK_LABEL = 'OK';
const HUD_SERVICE_DOWN_LABEL = 'DN';
const HUD_EMPTY_DURATION_4 = '--- ';
const HUD_EMPTY_SEEN_4 = '----';
const HUD_EMPTY_EVENT_ID_6 = '------';
const HUD_UNKNOWN_CHAR = '-';
const HUD_UNKNOWN_CLIP_SECS = '---s';
const HUD_QUALITY_ULTRA_LABEL = 'U';
const HUD_DEFAULT_INITIATOR = 'none';

/**
 * Pads or truncates a value to an exact fixed character width so diagnostic HUD columns never shift.
 *
 * @param {unknown} val - Value to format.
 * @param {number} width - Fixed character width.
 * @param {boolean} [alignRight=false] - Whether to right-align within width.
 * @returns {string}
 */
function padFixedWidth(val, width, alignRight = false) {
  const s = String(val ?? '').slice(0, width);
  return alignRight ? s.padStart(width, ' ') : s.padEnd(width, ' ');
}

/**
 * Formats an integer with leading zeros up to digits width (clamped to width).
 *
 * @param {number} num - Integer value.
 * @param {number} width - Fixed digit width.
 * @returns {string}
 */
function formatZeroPaddedInt(num, width) {
  const clamped = Math.max(0, Math.min(Math.pow(DECIMAL_BASE, width) - 1, Math.round(Number(num) || 0)));
  return String(clamped).padStart(width, '0');
}

/**
 * Formats a non-negative duration in seconds as a fixed 4-character '<3 digits><unit>' token,
 * showing seconds up to 999s ('000s'..'999s') and scaling to minutes ('m'), hours ('h'),
 * days ('d'), weeks ('w'), and years ('y') beyond 999s.
 *
 * @param {number} rawSecs - Duration in seconds.
 * @returns {string}
 */
function formatHudDuration(rawSecs) {
  const secs = Math.max(0, Math.round(Number(rawSecs) || 0));
  if (secs <= HUD_MAX_SECONDS_DISPLAY) {
    return formatZeroPaddedInt(secs, HUD_SECS_PAD_WIDTH) + 's';
  }
  if (secs < SECS_PER_HOUR) {
    return formatZeroPaddedInt(Math.floor(secs / SECS_PER_MINUTE), HUD_SECS_PAD_WIDTH) + 'm';
  }
  if (secs < SECS_PER_DAY) {
    return formatZeroPaddedInt(Math.floor(secs / SECS_PER_HOUR), HUD_SECS_PAD_WIDTH) + 'h';
  }
  if (secs < SECS_PER_WEEK) {
    return formatZeroPaddedInt(Math.floor(secs / SECS_PER_DAY), HUD_SECS_PAD_WIDTH) + 'd';
  }
  if (secs < SECS_PER_YEAR) {
    return formatZeroPaddedInt(Math.floor(secs / SECS_PER_WEEK), HUD_SECS_PAD_WIDTH) + 'w';
  }
  return formatZeroPaddedInt(Math.floor(secs / SECS_PER_YEAR), HUD_SECS_PAD_WIDTH) + 'y';
}

/** @type {Readonly<Record<string, string>>} */
const SHORT_SESSION_STATE_LABELS = Object.freeze({
  [SESSION_STATES.IDLE]: 'IDLE',
  [SESSION_STATES.WAKING_RTSP]: 'WK_RTSP',
  [SESSION_STATES.WAKING_P2P]: 'WK_P2P',
  [SESSION_STATES.STREAMING_LIVE]: 'LIVE',
  [SESSION_STATES.HANDSHAKING_BACKFILL]: 'BF_HSHK',
  [SESSION_STATES.PLAYING_BACKFILL]: 'BF_PLAY',
  [SESSION_STATES.DRAINING_BACKFILL_TAIL]: 'BF_TAIL',
  [SESSION_STATES.COOLDOWN]: 'COOLDWN',
});

/** @type {Readonly<Record<string, string>>} */
const SHORT_DECODER_STATE_LABELS = Object.freeze({
  [DECODER_STATES.DETACHED]: 'DETACH',
  [DECODER_STATES.HANDSHAKING]: 'HSHK',
  [DECODER_STATES.DECODING]: 'DECODE',
  [DECODER_STATES.PAUSED_BACKPRESSURE]: 'PAUSED',
  [DECODER_STATES.FLUSHING_EOF]: 'FLUSH',
});

/** @type {Readonly<Record<string, string>>} */
const SHORT_BACKFILL_STATE_LABELS = Object.freeze({
  [BACKFILL_STATES.RECORDING]: 'ACTIVE',
  [BACKFILL_STATES.SETTLING]: 'WAIT_Q',
  [BACKFILL_STATES.READY_TO_QUERY]: 'QUERY',
  [BACKFILL_STATES.MATCHED]: 'MATCH',
  [BACKFILL_STATES.DOWNLOADING]: 'PLAYING',
  [BACKFILL_STATES.COMPLETED]: 'DONE',
  [BACKFILL_STATES.EXPIRED]: 'EXPIRED',
});

/** @type {Readonly<Record<string, string>>} */
const SHORT_FRIGATE_EVENT_STATE_LABELS = Object.freeze({
  [FRIGATE_EVENT_STATES.IDLE]: 'IDLE',
  [FRIGATE_EVENT_STATES.QUEUED]: 'QUEUED',
  [FRIGATE_EVENT_STATES.WAITING_SNAPSHOT]: 'WAIT_S',
  [FRIGATE_EVENT_STATES.COOLDOWN]: 'RECORD',
});

/**
 * Abbreviates a SESSION_STATES value to fit inside a 7-character fixed column.
 *
 * @param {string} state - Session state value.
 * @returns {string}
 */
function formatShortSessionState(state) {
  const key = String(state || '').toLowerCase();
  return (
    SHORT_SESSION_STATE_LABELS[key] ||
    String(state || SHORT_SESSION_STATE_LABELS[SESSION_STATES.IDLE])
      .toUpperCase()
      .slice(0, HUD_STATE_PAD_WIDTH)
  );
}

/**
 * Abbreviates a DECODER_STATES value to fit inside a 6-character fixed column.
 *
 * @param {string} state - Decoder state value.
 * @returns {string}
 */
function formatShortDecoderState(state) {
  const key = String(state || '').toLowerCase();
  return (
    SHORT_DECODER_STATE_LABELS[key] ||
    String(state || SHORT_DECODER_STATE_LABELS[DECODER_STATES.DETACHED])
      .toUpperCase()
      .slice(0, HUD_DEC_PAD_WIDTH)
  );
}

/**
 * Abbreviates a BackfillJob state value to fit inside a 7-character fixed column.
 *
 * @param {string} state - BackfillJob state value, or an empty string when no job exists.
 * @returns {string}
 */
function formatShortBackfillState(state) {
  if (!state) {
    return SHORT_SESSION_STATE_LABELS[SESSION_STATES.IDLE];
  }
  const key = String(state).toLowerCase();
  return SHORT_BACKFILL_STATE_LABELS[key] || String(state).toUpperCase().slice(0, HUD_STATE_PAD_WIDTH);
}

/**
 * Abbreviates a FRIGATE_EVENT_STATES value to fit inside a 6-character fixed column.
 *
 * @param {string} state - Frigate event state value.
 * @returns {string}
 */
function formatShortEvState(state) {
  const key = String(state || '').toLowerCase();
  return (
    SHORT_FRIGATE_EVENT_STATE_LABELS[key] ||
    String(state || SHORT_FRIGATE_EVENT_STATE_LABELS[FRIGATE_EVENT_STATES.IDLE])
      .toUpperCase()
      .slice(0, HUD_EVENT_STATE_PAD_WIDTH)
  );
}

/**
 * Formats a service connectivity flag as the 2-character HUD label.
 *
 * @param {boolean} ok - Whether the service is connected.
 * @returns {string}
 */
function formatServiceStatus(ok) {
  return ok ? HUD_SERVICE_OK_LABEL : HUD_SERVICE_DOWN_LABEL;
}

/**
 * Formats the battery percentage as a fixed 4-character token ('---%' when unknown).
 *
 * @param {number|null} battery - Battery percentage.
 * @returns {string}
 */
function formatBatteryPercent(battery) {
  return battery !== null ? formatZeroPaddedInt(battery, HUD_SECS_PAD_WIDTH) + '%' : '---%';
}

/**
 * Returns the 3-character power tag (charging, low battery, or on battery).
 *
 * @param {{ charging: boolean, lowBattery: boolean }} state - Charging and low-battery flags.
 * @returns {string}
 */
function formatPowerModeTag(state) {
  if (state.charging) {
    return HUD_POWER_CHARGING_LABEL;
  }
  return state.lowBattery ? HUD_POWER_LOW_LABEL : HUD_POWER_BATTERY_LABEL;
}

/**
 * Formats the Wi-Fi bar count as a single digit ('-' when unknown).
 *
 * @param {number|null} wifi - Wi-Fi signal bars.
 * @returns {string}
 */
function formatWifiBars(wifi) {
  return wifi !== null ? formatZeroPaddedInt(wifi, HUD_SINGLE_DIGIT_WIDTH) : '-';
}

/**
 * Formats the Wi-Fi RSSI as '-NNNdBm' ('----dBm' when unknown).
 *
 * @param {number|null} rssi - Wi-Fi RSSI in dBm.
 * @returns {string}
 */
function formatRssi(rssi) {
  return rssi !== null ? '-' + formatZeroPaddedInt(Math.abs(rssi), HUD_SECS_PAD_WIDTH) + 'dBm' : '----dBm';
}

/**
 * Formats the temperature in Celsius ('--C' when unknown).
 *
 * @param {number|null} temp - Temperature in degrees Celsius.
 * @returns {string}
 */
function formatTemperature(temp) {
  if (temp === null) {
    return '--C';
  }
  const digits =
    temp < 0
      ? '-' + formatZeroPaddedInt(Math.abs(temp), HUD_SINGLE_DIGIT_WIDTH)
      : formatZeroPaddedInt(temp, HUD_TEMP_POS_DIGITS);
  return digits + 'C';
}

/**
 * Returns true when a snapshot hardware value is neither null nor undefined.
 *
 * @param {unknown} value - Candidate hardware reading.
 * @returns {boolean}
 */
function isKnownHwValue(value) {
  return value !== null ? value !== undefined : false;
}

/**
 * Formats the single-character quality slot (`0`..`9`, `U` for Ultra `10+`, or `-` when unknown).
 *
 * @param {unknown} hwQuality - Reported Eufy `videoStreamingQuality` value.
 * @returns {string}
 */
function formatHudQuality(hwQuality) {
  if (!isKnownHwValue(hwQuality)) {
    return HUD_UNKNOWN_CHAR;
  }
  return Math.round(Number(hwQuality)) >= MAX_STREAMING_QUALITY
    ? HUD_QUALITY_ULTRA_LABEL
    : formatZeroPaddedInt(Number(hwQuality), HUD_SINGLE_DIGIT_WIDTH);
}

/**
 * Resolves effective clip-length and early-end tokens for the HUD `HW:` column so preset modes
 * (`M0` -> `020s/EE:Y`, `M1` -> `060s/EE:Y`, `M3+` -> `---s/EE:-`) never display leftover `M2` values.
 *
 * @param {{ hwPowerMode: unknown, hwClipLength: unknown, hwEndEarly: unknown }} hw - Hardware settings slice.
 * @returns {{ clipLength: string, endEarly: string }}
 */
function resolveHudClipAndEndEarly(hw) {
  if (hw.hwPowerMode === POWER_WORKING_MODES.BATTERY_SAVER) {
    return {clipLength: formatHudDuration(OPTIMAL_BATTERY_MAX_CLIP_SECS), endEarly: HUD_FLAG_YES};
  }
  if (hw.hwPowerMode === POWER_WORKING_MODES.SURVEILLANCE) {
    return {clipLength: formatHudDuration(SURVEILLANCE_HOLD_SECS), endEarly: HUD_FLAG_YES};
  }
  if (isKnownHwValue(hw.hwPowerMode) && Number(hw.hwPowerMode) > POWER_WORKING_MODES.CUSTOMIZE_RECORDING) {
    return {clipLength: HUD_UNKNOWN_CLIP_SECS, endEarly: HUD_UNKNOWN_CHAR};
  }
  const clipLength = isKnownHwValue(hw.hwClipLength)
    ? formatHudDuration(Number(hw.hwClipLength))
    : HUD_UNKNOWN_CLIP_SECS;
  const endEarly = !isKnownHwValue(hw.hwEndEarly) ? HUD_UNKNOWN_CHAR : hw.hwEndEarly ? HUD_FLAG_YES : HUD_FLAG_NO;
  return {clipLength, endEarly};
}

/**
 * Formats the hardware recording settings summary (power mode, clip length, end-early, quality, RTSP flag).
 *
 * @param {{
 *   hwPowerMode: unknown,
 *   hwClipLength: unknown,
 *   hwEndEarly: unknown,
 *   hwQuality: unknown,
 *   rtspEnabled: boolean,
 * }} hw - Hardware slice.
 * @returns {string}
 */
function formatHardwareSummary(hw) {
  const powerMode = isKnownHwValue(hw.hwPowerMode)
    ? String(hw.hwPowerMode).slice(0, HUD_SINGLE_DIGIT_WIDTH)
    : HUD_UNKNOWN_CHAR;
  const {clipLength, endEarly} = resolveHudClipAndEndEarly(hw);
  const quality = formatHudQuality(hw.hwQuality);
  const rtspFlag = hw.rtspEnabled ? HUD_FLAG_YES : HUD_FLAG_NO;
  return 'M' + powerMode + '/' + clipLength + '/EE:' + endEarly + '/Q' + quality + '/RTSP:' + rtspFlag;
}

/**
 * Formats the session mode column ('NONE' when idle, 'BF' for backfill downloads, otherwise the stream mode).
 *
 * @param {{ active: boolean, activeMode: string|null }} state - Active session flags.
 * @returns {string}
 */
function formatSessionMode(state) {
  if (!state.active) {
    return HUD_SESSION_NONE_LABEL;
  }
  if (state.activeMode === STREAM_MODES.DOWNLOAD) {
    return HUD_SESSION_BACKFILL_LABEL;
  }
  return String(state.activeMode || HUD_SESSION_P2P_FALLBACK).toUpperCase();
}

/**
 * Formats the 4-character left-rail mode tag ('DIR ', 'AUTO', 'RTSP', 'P2P ', 'BF  ', or 'CUST').
 *
 * @param {string} mode - Configured camera mode.
 * @param {boolean} directRtsp - Whether a direct rtsp_url is configured.
 * @returns {string}
 */
function formatHudModeTag(mode, directRtsp) {
  if (directRtsp) {
    return DEBUG_HUD_DIRECT_RTSP_TAG;
  }
  const modeKey = mode ? String(mode).toLowerCase() : CAMERA_MODES.AUTO;
  return (
    DEBUG_HUD_MODE_TAGS[modeKey] ||
    String(modeKey).toUpperCase().slice(0, DEBUG_HUD_MODE_TAG_LEN).padEnd(DEBUG_HUD_MODE_TAG_LEN, ' ')
  );
}

/**
 * Formats the 4-character left-rail session counter tag ('#00 ' .. '#99 ', clamped at 99).
 *
 * @param {number} sessionId - Monotonic session counter.
 * @returns {string}
 */
function formatHudSessionTag(sessionId) {
  const clamped = Math.max(0, Math.min(DEBUG_HUD_MAX_SESSION_DISPLAY, Math.trunc(Number(sessionId) || 0)));
  return '#' + String(clamped).padStart(DEBUG_HUD_SESSION_PAD_LEN, '0') + ' ';
}

/**
 * Resolves the left-rail frame stage marker ('S', 'FB', 'B', or 'L').
 *
 * @param {{
 *   frameMarkerOverride: string|null,
 *   active: boolean,
 *   activeMode: string|null,
 *   streamingLive: boolean,
 *   gotVideo: boolean,
 *   downloadPlayedFrames: number,
 *   backfillContinuation: boolean,
 *   hasPendingBackfill: boolean
 * }} state - HUD builder state.
 * @returns {string}
 */
function resolveHudFrameMarker(state) {
  if (state.frameMarkerOverride) {
    return state.frameMarkerOverride;
  }
  if (!state.active) {
    return state.backfillContinuation && state.hasPendingBackfill
      ? FRAME_STAGE_MARKERS.BACKFILL
      : FRAME_STAGE_MARKERS.SNAPSHOT;
  }
  if (!state.streamingLive && !state.gotVideo) {
    return FRAME_STAGE_MARKERS.SNAPSHOT;
  }
  if (state.activeMode === STREAM_MODES.DOWNLOAD) {
    return state.downloadPlayedFrames > FIRST_BACKFILL_PLAYED_FRAME_COUNT || state.backfillContinuation
      ? FRAME_STAGE_MARKERS.BACKFILL
      : FRAME_STAGE_MARKERS.FIRST_BACKFILL;
  }
  return FRAME_STAGE_MARKERS.LIVE;
}

/**
 * Resolves the status card title driving the left-rail semantic status kind when no override is supplied.
 *
 * @param {{
 *   statusTitleOverride: string|null,
 *   streamingLive: boolean,
 *   active: boolean,
 *   activeMode: string|null,
 *   passiveProbe: boolean,
 *   waiting: boolean,
 *   wsOk: boolean,
 *   stationOk: boolean,
 *   frigateOk: boolean,
 *   go2rtcOk: boolean,
 *   lowBattery: boolean
 * }} state - HUD builder state.
 * @returns {string}
 */
function resolveHudStatusTitle(state) {
  if (state.statusTitleOverride) {
    return state.statusTitleOverride;
  }
  if (state.streamingLive) {
    return state.activeMode === STREAM_MODES.DOWNLOAD ? CARD_STATUS_TITLES.BACKFILL : CARD_STATUS_TITLES.LIVE;
  }
  if (state.active && state.activeMode !== STREAM_MODES.DOWNLOAD && !state.passiveProbe) {
    return CARD_STATUS_TITLES.WAKING_UP;
  }
  if (state.waiting) {
    return CARD_STATUS_TITLES.WAITING;
  }
  if (!state.wsOk || !state.stationOk || !state.frigateOk || !state.go2rtcOk) {
    return CARD_STATUS_TITLES.DISCONNECTED;
  }
  return state.lowBattery ? CARD_STATUS_TITLES.ASLEEP_LOW_BATTERY : CARD_STATUS_TITLES.ASLEEP;
}

/**
 * Resolves the frozen left-rail descriptor (`{ frameMarker, statusKind, badgeRgb, modeTag, sessionTag }`).
 *
 * @param {DebugHudState} state - HUD builder state.
 * @returns {DebugHudRail}
 */
function buildHudRail(state) {
  const frameMarker = resolveHudFrameMarker(state);
  const serviceDisrupted = Boolean(!state.wsOk || !state.stationOk || !state.frigateOk || !state.go2rtcOk);
  const titleText = resolveHudStatusTitle(state);
  const {statusKind, statusRgb} = resolveStatusVisual(titleText, Boolean(state.lowBattery), serviceDisrupted);

  let badgeRgb = statusRgb;
  if (frameMarker === FRAME_STAGE_MARKERS.FIRST_BACKFILL) {
    badgeRgb = HUD_FIRST_BACKFILL_RGB;
  } else if (frameMarker === FRAME_STAGE_MARKERS.BACKFILL || frameMarker === FRAME_STAGE_MARKERS.LIVE) {
    badgeRgb = COLOR_RED;
  } else if (statusKind === STATUS_KINDS.ASLEEP || statusKind === STATUS_KINDS.LOW_BATTERY) {
    badgeRgb = COLOR_GREEN;
  }

  return Object.freeze({
    frameMarker,
    statusKind,
    badgeRgb,
    modeTag: formatHudModeTag(state.mode, Boolean(state.directRtsp)),
    sessionTag: formatHudSessionTag(state.sessionId),
  });
}

/**
 * Declarative row primitive owning the 7-column HUD width vector and computing exact single- and multi-column span
 * widths (including internal `' | '` separators) so every built row is guaranteed to align at 110 characters.
 */
class HudRowBuilder {
  /**
   * @param {ReadonlyArray<number>} [colWidths=HUD_COL_WIDTHS] - Per-column character widths.
   */
  constructor(colWidths = HUD_COL_WIDTHS) {
    /** @type {ReadonlyArray<number>} */
    this._colWidths = colWidths;
    /** @type {number} */
    this._colIndex = 0;
    /** @type {string[]} */
    this._parts = [];
  }

  /**
   * Reserves `span` consecutive columns and returns their combined character width including internal separators.
   *
   * @param {number} span - Number of columns to span (`>= 1`).
   * @returns {number}
   */
  _takeWidth(span) {
    if (!Number.isInteger(span) || span < 1) {
      throw new RangeError('HUD cell span must be a positive integer, got ' + span);
    }
    if (this._colIndex + span > this._colWidths.length) {
      throw new RangeError(
        'HUD row overflow: span ' + span + ' at column ' + this._colIndex + ' exceeds ' + this._colWidths.length
      );
    }
    let width = 0;
    for (let i = 0; i < span; i++) {
      width += this._colWidths[this._colIndex + i];
    }
    width += (span - 1) * HUD_COL_SEP.length;
    this._colIndex += span;
    return width;
  }

  /**
   * Appends a left-aligned cell spanning `span` columns.
   *
   * @param {unknown} text - Cell text content.
   * @param {number} [span=1] - Column span (`1..N`).
   * @returns {HudRowBuilder}
   */
  cell(text, span = 1) {
    const width = this._takeWidth(span);
    this._parts.push(padFixedWidth(text, width));
    return this;
  }

  /**
   * Appends a cell with a left-aligned prefix and a right-aligned suffix across `span` columns.
   *
   * @param {unknown} leftText - Left-aligned label/value text.
   * @param {unknown} rightText - Right-aligned suffix text.
   * @param {number} [span=1] - Column span (`1..N`).
   * @returns {HudRowBuilder}
   */
  splitCell(leftText, rightText, span = 1) {
    const width = this._takeWidth(span);
    const right = String(rightText ?? '').slice(0, width);
    const leftWidth = Math.max(0, width - right.length);
    this._parts.push(padFixedWidth(leftText, leftWidth) + right);
    return this;
  }

  /**
   * Joins all spanned cells with `' | '`, throwing if fewer than all columns were populated.
   *
   * @returns {string}
   */
  build() {
    if (this._colIndex !== this._colWidths.length) {
      throw new Error('HUD row consumed ' + this._colIndex + ' of ' + this._colWidths.length + ' columns');
    }
    return this._parts.join(HUD_COL_SEP);
  }
}

/**
 * Builds Row 1 (FSM states, transition age, decoder/backfill states, FPS, upstream services, drops & restarts).
 *
 * @param {DebugHudState} state - HUD builder state.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow1(state, now) {
  const curState = formatShortSessionState(state.sessionState);
  const prevState = formatShortSessionState(state.prevSessionState);
  const stateAgeSecs = Math.max(0, Math.round((now - (state.sessionStateChangedAt || now)) / MS_PER_SECOND));
  const targetFps = state.live ? LIVE_FPS : IDLE_FPS;
  const rawFps = state.measuredFps > 0 ? state.measuredFps : targetFps;
  const fpsStr =
    formatZeroPaddedInt(Math.round(rawFps), HUD_FPS_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(targetFps, HUD_FPS_PAD_WIDTH);
  const svcStr =
    'WS:' +
    formatServiceStatus(state.wsOk) +
    ' HB:' +
    formatServiceStatus(state.stationOk) +
    ' FRG:' +
    formatServiceStatus(state.frigateOk) +
    ' RTC:' +
    formatServiceStatus(state.go2rtcOk);
  const dropRstStr =
    'DROP:' +
    formatZeroPaddedInt(state.droppedFrames, HUD_SINGLE_DIGIT_WIDTH) +
    ' RST:' +
    formatZeroPaddedInt(state.restarts, HUD_SINGLE_DIGIT_WIDTH);

  return new HudRowBuilder()
    .splitCell('ST:' + prevState + ' -> ' + curState, '+' + formatHudDuration(stateAgeSecs), HUD_COL_SPAN_2)
    .cell('DEC:' + padFixedWidth(formatShortDecoderState(state.decoderState), HUD_DEC_PAD_WIDTH))
    .cell('BF:' + padFixedWidth(formatShortBackfillState(state.backfillState), HUD_STATE_PAD_WIDTH))
    .cell('FPS:' + fpsStr)
    .cell(svcStr)
    .cell(dropRstStr)
    .build();
}

/**
 * Builds Row 2 (spotlight, battery & power mode, Wi-Fi bars/RSSI/idle churn, temperature, hardware settings, seen).
 *
 * @param {DebugHudState} state - HUD builder state.
 * @returns {string}
 */
function buildHudRow2(state) {
  const wifiStr =
    'WIFI:' +
    formatWifiBars(state.wifi) +
    '/' +
    WIFI_SIGNAL_LEVELS.FULL +
    ' ' +
    formatRssi(state.rssi) +
    ' IDLE:' +
    formatZeroPaddedInt(state.idleRssiChangeCount, HUD_SINGLE_DIGIT_WIDTH);

  return new HudRowBuilder()
    .cell('LIGHT:' + (state.lightOn ? HUD_LIGHT_ON_LABEL : HUD_LIGHT_OFF_LABEL))
    .cell('BAT:' + formatBatteryPercent(state.battery) + ' ' + formatPowerModeTag(state))
    .cell(wifiStr, HUD_COL_SPAN_2)
    .cell('TMP:' + padFixedWidth(formatTemperature(state.temp), HUD_TEMP_PAD_WIDTH))
    .cell('HW:' + formatHardwareSummary(state))
    .cell('SEEN:' + padFixedWidth(state.lastSeen || HUD_EMPTY_SEEN_4, HUD_SEEN_PAD_WIDTH))
    .build();
}

/**
 * Builds Row 3 (session mode & retries, hold/idle/video ages, viewer counts, hardware triggers & queues, P2P stop).
 *
 * @param {DebugHudState} state - HUD builder state.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow3(state, now) {
  const holdUntilMs = state.holdUntilMs;
  const hasFiniteHold = holdUntilMs !== null;
  const holdRemSecs = hasFiniteHold ? Math.max(0, Math.round((holdUntilMs - now) / MS_PER_SECOND)) : 0;
  const holdRemStr = hasFiniteHold ? formatHudDuration(holdRemSecs) : HUD_EMPTY_DURATION_4;
  const idleAgeStr =
    !state.active && state.lastMotionAt > 0
      ? formatHudDuration(Math.round((now - state.lastMotionAt) / MS_PER_SECOND))
      : HUD_EMPTY_DURATION_4;
  const vidAgeStr =
    state.active && state.lastVideoAt > 0
      ? Math.min(HUD_MAX_VIDEO_AGE_SECS_DISPLAY, Math.max(0, (now - state.lastVideoAt) / MS_PER_SECOND)).toFixed(1) +
        's'
      : HUD_EMPTY_DURATION_4;
  const vwStr =
    formatZeroPaddedInt(state.wakingViewers, HUD_SINGLE_DIGIT_WIDTH) +
    '/' +
    formatZeroPaddedInt(state.viewers, HUD_SINGLE_DIGIT_WIDTH);
  const trigRefAt = state.triggersActive ? state.lastMotionAt : state.motionClearedAt || state.lastMotionAt;
  const trigAgeStr =
    trigRefAt > 0 ? formatHudDuration(Math.round((now - trigRefAt) / MS_PER_SECOND)) : HUD_EMPTY_DURATION_4;
  const trigStr = (state.triggersActive ? HUD_TRIGGER_ACTIVE_LABEL : HUD_TRIGGER_CLEAR_LABEL) + trigAgeStr;
  const qShortStr =
    formatZeroPaddedInt(state.liveQueueLength, HUD_QUEUE_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(state.downloadQueueLength, HUD_QUEUE_PAD_WIDTH);
  const stopStr = padFixedWidth(state.stoppingP2p ? HUD_SESSION_P2P_FALLBACK : HUD_FLAG_NO, HUD_STOP_PAD_WIDTH);

  return new HudRowBuilder()
    .cell(
      'SES:' +
        padFixedWidth(formatSessionMode(state), HUD_SESSION_MODE_PAD_WIDTH) +
        ' R:' +
        formatZeroPaddedInt(state.restarts, HUD_RESTARTS_PAD_WIDTH)
    )
    .cell('HOLD:' + holdRemStr)
    .cell('IDLE:' + idleAgeStr)
    .cell('VID:' + vidAgeStr)
    .cell('VW:' + vwStr)
    .splitCell('TRIG:' + trigStr, 'Q:' + qShortStr)
    .cell('STOP:' + stopStr)
    .build();
}

/**
 * Builds Row 4 (Frigate event state/window/ID, backfill query wait/tries/queue, continuation, clip frames, initiator).
 *
 * @param {DebugHudState} state - HUD builder state.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow4(state, now) {
  const evRemStr =
    state.eventUntil > now && Number.isFinite(state.eventUntil)
      ? formatHudDuration(Math.round((state.eventUntil - now) / MS_PER_SECOND))
      : HUD_EMPTY_DURATION_4;
  const evIdStr = padFixedWidth(
    state.lastCreatedEventId ? String(state.lastCreatedEventId).slice(-HUD_EVENT_ID_SLICE_LEN) : HUD_EMPTY_EVENT_ID_6,
    HUD_EVENT_ID_SLICE_LEN
  );
  const bfqWaitStr =
    state.backfillWaitSince !== null
      ? formatHudDuration(Math.max(0, Math.round((now - (state.backfillWaitSince || now)) / MS_PER_SECOND)))
      : HUD_EMPTY_DURATION_4;
  const bfqStr =
    bfqWaitStr +
    ' TRY:' +
    formatZeroPaddedInt(state.backfillAttempts, HUD_SINGLE_DIGIT_WIDTH) +
    '/' +
    formatZeroPaddedInt(BACKFILL_MAX_QUERY_ATTEMPTS, HUD_FPS_PAD_WIDTH) +
    ' Q:' +
    formatZeroPaddedInt(state.backfillClipQueueLength, HUD_SINGLE_DIGIT_WIDTH);
  const clipStr =
    formatZeroPaddedInt(state.downloadPlayedFrames, HUD_FRAME_COUNT_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(state.downloadDecodedFrames, HUD_FRAME_COUNT_PAD_WIDTH) +
    'f';
  const initStr = padFixedWidth(
    String(state.wakeInitiator || HUD_DEFAULT_INITIATOR).replace('bridge-backfill', 'backfill'),
    HUD_INITIATOR_PAD_WIDTH
  );

  return new HudRowBuilder()
    .cell(
      'EV:' +
        padFixedWidth(formatShortEvState(state.eventState), HUD_EVENT_STATE_PAD_WIDTH) +
        ' ' +
        evRemStr +
        '/' +
        evIdStr,
      HUD_COL_SPAN_2
    )
    .cell('BFQ:' + bfqStr, HUD_COL_SPAN_2)
    .cell('CONT:' + (state.backfillContinuation ? HUD_FLAG_YES : HUD_FLAG_NO))
    .cell('CLIP:' + clipStr)
    .cell('INIT:' + initStr)
    .build();
}

/**
 * Fluent domain-sliced builder assembling the immutable `{ rail, rows }` model for the diagnostic `"hud"` theme.
 * Pre-populates idle defaults so unit tests and sub-model `applyHud()` methods supply only their own slice.
 */
class DebugHudBuilder {
  /**
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  constructor(now = Date.now()) {
    /** @type {number} */
    this._now = Number.isFinite(now) ? now : Date.now();
    /** @type {string} */
    this._mode = CAMERA_MODES.AUTO;
    /** @type {boolean} */
    this._directRtsp = false;
    /** @type {number} */
    this._sessionId = 0;
    /** @type {string|null} */
    this._frameMarkerOverride = null;
    /** @type {string|null} */
    this._statusTitleOverride = null;

    /** @type {string} */
    this._sessionState = SESSION_STATES.IDLE;
    /** @type {string} */
    this._prevSessionState = SESSION_STATES.IDLE;
    /** @type {number} */
    this._sessionStateChangedAt = 0;
    /** @type {boolean} */
    this._live = false;
    /** @type {boolean} */
    this._streamingLive = false;
    /** @type {boolean} */
    this._waiting = false;
    /** @type {number} */
    this._measuredFps = 0;
    /** @type {number} */
    this._liveQueueLength = 0;
    /** @type {boolean} */
    this._stoppingP2p = false;

    /** @type {boolean} */
    this._active = false;
    /** @type {string|null} */
    this._activeMode = null;
    /** @type {boolean} */
    this._gotVideo = false;
    /** @type {boolean} */
    this._passiveProbe = false;
    /** @type {string} */
    this._decoderState = DECODER_STATES.DETACHED;
    /** @type {number|null} */
    this._holdUntilMs = null;
    /** @type {number} */
    this._lastMotionAt = 0;
    /** @type {number} */
    this._lastVideoAt = 0;
    /** @type {number} */
    this._motionClearedAt = 0;
    /** @type {number} */
    this._droppedFrames = 0;
    /** @type {number} */
    this._restarts = 0;
    /** @type {unknown} */
    this._wakeInitiator = HUD_DEFAULT_INITIATOR;

    /** @type {number} */
    this._wakingViewers = 0;
    /** @type {number} */
    this._viewers = 0;
    /** @type {boolean} */
    this._triggersActive = false;

    /** @type {boolean} */
    this._wsOk = true;
    /** @type {boolean} */
    this._stationOk = true;
    /** @type {boolean} */
    this._frigateOk = true;
    /** @type {boolean} */
    this._go2rtcOk = true;

    /** @type {boolean} */
    this._lightOn = false;
    /** @type {number|null} */
    this._battery = null;
    /** @type {boolean} */
    this._charging = false;
    /** @type {boolean} */
    this._lowBattery = false;
    /** @type {number|null} */
    this._wifi = null;
    /** @type {number|null} */
    this._rssi = null;
    /** @type {number} */
    this._idleRssiChangeCount = 0;
    /** @type {number|null} */
    this._temp = null;
    /** @type {string|null} */
    this._lastSeen = null;

    /** @type {unknown} */
    this._hwPowerMode = null;
    /** @type {unknown} */
    this._hwClipLength = null;
    /** @type {unknown} */
    this._hwEndEarly = null;
    /** @type {unknown} */
    this._hwQuality = null;
    /** @type {boolean} */
    this._rtspEnabled = false;

    /** @type {string} */
    this._backfillState = '';
    /** @type {number} */
    this._backfillAttempts = 0;
    /** @type {number|null} */
    this._backfillWaitSince = null;
    /** @type {number} */
    this._backfillClipQueueLength = 0;
    /** @type {number} */
    this._downloadQueueLength = 0;
    /** @type {number} */
    this._downloadPlayedFrames = 0;
    /** @type {number} */
    this._downloadDecodedFrames = 0;
    /** @type {boolean} */
    this._backfillContinuation = false;
    /** @type {boolean} */
    this._hasPendingBackfill = false;

    /** @type {string} */
    this._eventState = FRIGATE_EVENT_STATES.IDLE;
    /** @type {number} */
    this._eventUntil = 0;
    /** @type {unknown} */
    this._lastCreatedEventId = '';
  }

  /**
   * Creates a new DebugHudBuilder anchored at `now`.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {DebugHudBuilder}
   */
  static at(now = Date.now()) {
    return new DebugHudBuilder(now);
  }

  /**
   * Applies camera mode, direct-RTSP flag, session counter, and optional left-rail overrides.
   *
   * @param {{
   *   mode?: string,
   *   directRtsp?: boolean,
   *   sessionId?: number,
   *   frameMarker?: string|null,
   *   statusTitle?: string|null
   * }} [opts={}] - Identity and left-rail options.
   * @returns {DebugHudBuilder}
   */
  withIdentity(opts = {}) {
    this._mode = opts.mode !== undefined ? String(opts.mode || CAMERA_MODES.AUTO) : this._mode;
    this._directRtsp = opts.directRtsp !== undefined ? Boolean(opts.directRtsp) : this._directRtsp;
    this._sessionId = opts.sessionId !== undefined ? Number(opts.sessionId) || 0 : this._sessionId;
    this._frameMarkerOverride = opts.frameMarker !== undefined ? opts.frameMarker || null : this._frameMarkerOverride;
    this._statusTitleOverride = opts.statusTitle !== undefined ? opts.statusTitle || null : this._statusTitleOverride;
    return this;
  }

  /**
   * Applies session lifecycle FSM state, FPS pacing, live queue depth, and P2P teardown flags.
   *
   * @param {{
   *   sessionState?: string,
   *   prevSessionState?: string,
   *   sessionStateChangedAt?: number,
   *   live?: boolean,
   *   streamingLive?: boolean,
   *   waiting?: boolean,
   *   measuredFps?: number,
   *   liveQueueLength?: number,
   *   stoppingP2p?: boolean
   * }} [opts={}] - Session lifecycle and pacing options.
   * @returns {DebugHudBuilder}
   */
  withLifecycle(opts = {}) {
    this._sessionState = opts.sessionState ?? this._sessionState;
    this._prevSessionState = opts.prevSessionState ?? this._prevSessionState;
    this._sessionStateChangedAt = opts.sessionStateChangedAt ?? this._sessionStateChangedAt;
    this._live = opts.live !== undefined ? Boolean(opts.live) : this._live;
    this._streamingLive = opts.streamingLive !== undefined ? Boolean(opts.streamingLive) : this._streamingLive;
    this._waiting = opts.waiting !== undefined ? Boolean(opts.waiting) : this._waiting;
    this._measuredFps = opts.measuredFps ?? this._measuredFps;
    this._liveQueueLength = opts.liveQueueLength ?? this._liveQueueLength;
    this._stoppingP2p = opts.stoppingP2p !== undefined ? Boolean(opts.stoppingP2p) : this._stoppingP2p;
    return this;
  }

  /**
   * Applies active stream session state, hold/activity timestamps, decoder FSM state, and session counters.
   *
   * @param {{
   *   active?: boolean,
   *   activeMode?: string|null,
   *   gotVideo?: boolean,
   *   passiveProbe?: boolean,
   *   decoderState?: string,
   *   holdUntilMs?: number|null,
   *   lastMotionAt?: number,
   *   lastVideoAt?: number,
   *   motionClearedAt?: number,
   *   droppedFrames?: number,
   *   restarts?: number,
   *   wakeInitiator?: unknown
   * }} [opts={}] - StreamSession slice options.
   * @returns {DebugHudBuilder}
   */
  withSession(opts = {}) {
    this._active = opts.active !== undefined ? Boolean(opts.active) : this._active;
    this._activeMode = opts.activeMode !== undefined ? opts.activeMode : this._activeMode;
    this._gotVideo = opts.gotVideo !== undefined ? Boolean(opts.gotVideo) : this._gotVideo;
    this._passiveProbe = opts.passiveProbe !== undefined ? Boolean(opts.passiveProbe) : this._passiveProbe;
    this._decoderState = opts.decoderState ?? this._decoderState;
    this._holdUntilMs = opts.holdUntilMs !== undefined ? opts.holdUntilMs : this._holdUntilMs;
    this._lastMotionAt = opts.lastMotionAt ?? this._lastMotionAt;
    this._lastVideoAt = opts.lastVideoAt ?? this._lastVideoAt;
    this._motionClearedAt = opts.motionClearedAt ?? this._motionClearedAt;
    this._droppedFrames = opts.droppedFrames ?? this._droppedFrames;
    this._restarts = opts.restarts ?? this._restarts;
    this._wakeInitiator = opts.wakeInitiator !== undefined ? opts.wakeInitiator : this._wakeInitiator;
    return this;
  }

  /**
   * Applies go2rtc viewer counts and active Eufy hardware trigger status.
   *
   * @param {{
   *   wakingViewers?: number,
   *   viewers?: number,
   *   triggersActive?: boolean
   * }} [opts={}] - ViewerSet and HardwareTriggerLedger slice options.
   * @returns {DebugHudBuilder}
   */
  withTriggersAndViewers(opts = {}) {
    this._wakingViewers = opts.wakingViewers ?? this._wakingViewers;
    this._viewers = opts.viewers ?? this._viewers;
    this._triggersActive = opts.triggersActive !== undefined ? Boolean(opts.triggersActive) : this._triggersActive;
    return this;
  }

  /**
   * Applies upstream service connectivity flags (`WS`, `HB`, `FRG`, `RTC`).
   *
   * @param {{
   *   wsOk?: boolean,
   *   stationOk?: boolean,
   *   frigateOk?: boolean,
   *   go2rtcOk?: boolean
   * }} [opts={}] - Service health slice options.
   * @returns {DebugHudBuilder}
   */
  withServices(opts = {}) {
    this._wsOk = opts.wsOk !== undefined ? Boolean(opts.wsOk) : this._wsOk;
    this._stationOk = opts.stationOk !== undefined ? Boolean(opts.stationOk) : this._stationOk;
    this._frigateOk = opts.frigateOk !== undefined ? Boolean(opts.frigateOk) : this._frigateOk;
    this._go2rtcOk = opts.go2rtcOk !== undefined ? Boolean(opts.go2rtcOk) : this._go2rtcOk;
    return this;
  }

  /**
   * Applies camera sensor telemetry (`LIGHT`, `BAT`, `WIFI`, `RSSI`, `IDLE`, `TMP`, `SEEN`).
   *
   * @param {{
   *   lightOn?: boolean,
   *   battery?: number|null,
   *   charging?: boolean,
   *   lowBattery?: boolean,
   *   wifi?: number|null,
   *   rssi?: number|null,
   *   idleRssiChangeCount?: number,
   *   temp?: number|null,
   *   lastSeen?: string|null
   * }} [opts={}] - Telemetry sensor slice options.
   * @returns {DebugHudBuilder}
   */
  withTelemetry(opts = {}) {
    this._lightOn = opts.lightOn !== undefined ? Boolean(opts.lightOn) : this._lightOn;
    this._battery = opts.battery !== undefined ? opts.battery : this._battery;
    this._charging = opts.charging !== undefined ? Boolean(opts.charging) : this._charging;
    this._lowBattery = opts.lowBattery !== undefined ? Boolean(opts.lowBattery) : this._lowBattery;
    this._wifi = opts.wifi !== undefined ? opts.wifi : this._wifi;
    this._rssi = opts.rssi !== undefined ? opts.rssi : this._rssi;
    this._idleRssiChangeCount = opts.idleRssiChangeCount ?? this._idleRssiChangeCount;
    this._temp = opts.temp !== undefined ? opts.temp : this._temp;
    this._lastSeen = opts.lastSeen !== undefined ? opts.lastSeen : this._lastSeen;
    return this;
  }

  /**
   * Applies synced Eufy Power Manager, clip recording, streaming quality, and RTSP capability settings.
   *
   * @param {{
   *   powerMode?: unknown,
   *   clipLength?: unknown,
   *   endEarly?: unknown,
   *   quality?: unknown,
   *   rtspEnabled?: boolean
   * }} [opts={}] - Hardware recording settings slice options.
   * @returns {DebugHudBuilder}
   */
  withHardware(opts = {}) {
    this._hwPowerMode = opts.powerMode !== undefined ? opts.powerMode : this._hwPowerMode;
    this._hwClipLength = opts.clipLength !== undefined ? opts.clipLength : this._hwClipLength;
    this._hwEndEarly = opts.endEarly !== undefined ? opts.endEarly : this._hwEndEarly;
    this._hwQuality = opts.quality !== undefined ? opts.quality : this._hwQuality;
    this._rtspEnabled = opts.rtspEnabled !== undefined ? Boolean(opts.rtspEnabled) : this._rtspEnabled;
    return this;
  }

  /**
   * Applies HomeBase clip backfill FSM state, query retries, queues, continuation, and playback frame counters.
   *
   * @param {{
   *   state?: string,
   *   attempts?: number,
   *   waitSince?: number|null,
   *   clipQueueLength?: number,
   *   downloadQueueLength?: number,
   *   playedFrames?: number,
   *   decodedFrames?: number,
   *   continuation?: boolean,
   *   hasPending?: boolean
   * }} [opts={}] - BackfillState slice options.
   * @returns {DebugHudBuilder}
   */
  withBackfill(opts = {}) {
    this._backfillState = opts.state ?? this._backfillState;
    this._backfillAttempts = opts.attempts ?? this._backfillAttempts;
    this._backfillWaitSince = opts.waitSince !== undefined ? opts.waitSince : this._backfillWaitSince;
    this._backfillClipQueueLength = opts.clipQueueLength ?? this._backfillClipQueueLength;
    this._downloadQueueLength = opts.downloadQueueLength ?? this._downloadQueueLength;
    this._downloadPlayedFrames = opts.playedFrames ?? this._downloadPlayedFrames;
    this._downloadDecodedFrames = opts.decodedFrames ?? this._downloadDecodedFrames;
    this._backfillContinuation =
      opts.continuation !== undefined ? Boolean(opts.continuation) : this._backfillContinuation;
    this._hasPendingBackfill = opts.hasPending !== undefined ? Boolean(opts.hasPending) : this._hasPendingBackfill;
    return this;
  }

  /**
   * Applies Frigate external event filing FSM state, window expiration, and event ID.
   *
   * @param {{
   *   state?: string,
   *   until?: number,
   *   lastCreatedId?: unknown
   * }} [opts={}] - FrigateEventFiling slice options.
   * @returns {DebugHudBuilder}
   */
  withFrigateEvent(opts = {}) {
    this._eventState = opts.state ?? this._eventState;
    this._eventUntil = opts.until ?? this._eventUntil;
    this._lastCreatedEventId = opts.lastCreatedId !== undefined ? opts.lastCreatedId : this._lastCreatedEventId;
    return this;
  }

  /**
   * Builds and deeply freezes `{ rail, rows }` for the diagnostic HUD.
   *
   * @returns {DebugHudModel}
   */
  build() {
    const state = {
      mode: this._mode,
      directRtsp: this._directRtsp,
      sessionId: this._sessionId,
      frameMarkerOverride: this._frameMarkerOverride,
      statusTitleOverride: this._statusTitleOverride,
      sessionState: this._sessionState,
      prevSessionState: this._prevSessionState,
      sessionStateChangedAt: this._sessionStateChangedAt,
      live: this._live,
      streamingLive: this._streamingLive,
      waiting: this._waiting,
      measuredFps: this._measuredFps,
      liveQueueLength: this._liveQueueLength,
      stoppingP2p: this._stoppingP2p,
      active: this._active,
      activeMode: this._activeMode,
      gotVideo: this._gotVideo,
      passiveProbe: this._passiveProbe,
      decoderState: this._decoderState,
      holdUntilMs: this._holdUntilMs,
      lastMotionAt: this._lastMotionAt,
      lastVideoAt: this._lastVideoAt,
      motionClearedAt: this._motionClearedAt,
      droppedFrames: this._droppedFrames,
      restarts: this._restarts,
      wakeInitiator: this._wakeInitiator,
      wakingViewers: this._wakingViewers,
      viewers: this._viewers,
      triggersActive: this._triggersActive,
      wsOk: this._wsOk,
      stationOk: this._stationOk,
      frigateOk: this._frigateOk,
      go2rtcOk: this._go2rtcOk,
      lightOn: this._lightOn,
      battery: this._battery,
      charging: this._charging,
      lowBattery: this._lowBattery,
      wifi: this._wifi,
      rssi: this._rssi,
      idleRssiChangeCount: this._idleRssiChangeCount,
      temp: this._temp,
      lastSeen: this._lastSeen,
      hwPowerMode: this._hwPowerMode,
      hwClipLength: this._hwClipLength,
      hwEndEarly: this._hwEndEarly,
      hwQuality: this._hwQuality,
      rtspEnabled: this._rtspEnabled,
      backfillState: this._backfillState,
      backfillAttempts: this._backfillAttempts,
      backfillWaitSince: this._backfillWaitSince,
      backfillClipQueueLength: this._backfillClipQueueLength,
      downloadQueueLength: this._downloadQueueLength,
      downloadPlayedFrames: this._downloadPlayedFrames,
      downloadDecodedFrames: this._downloadDecodedFrames,
      backfillContinuation: this._backfillContinuation,
      hasPendingBackfill: this._hasPendingBackfill,
      eventState: this._eventState,
      eventUntil: this._eventUntil,
      lastCreatedEventId: this._lastCreatedEventId,
    };
    const now = this._now;
    return Object.freeze({
      rail: buildHudRail(state),
      rows: Object.freeze([
        buildHudRow1(state, now),
        buildHudRow2(state),
        buildHudRow3(state, now),
        buildHudRow4(state, now),
      ]),
    });
  }
}

/**
 * Builds 4 fixed-width monospace diagnostic text lines from a plain DebugHudSnapshot by delegating to DebugHudBuilder.
 *
 * @param {Readonly<DebugHudSnapshot>} snap - Plain diagnostic HUD snapshot.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {ReadonlyArray<string>}
 */
function buildDebugHudLines(snap, now) {
  return DebugHudBuilder.at(now)
    .withLifecycle({
      sessionState: snap.sessionState,
      prevSessionState: snap.prevSessionState,
      sessionStateChangedAt: snap.sessionStateChangedAt,
      live: Boolean(snap.live),
      measuredFps: snap.measuredFps,
      liveQueueLength: snap.liveQueueLength,
      stoppingP2p: Boolean(snap.stoppingP2p),
    })
    .withSession({
      active: Boolean(snap.active),
      activeMode: snap.activeMode,
      decoderState: snap.decoderState,
      holdUntilMs: snap.holdUntilMs,
      lastMotionAt: snap.lastMotionAt,
      lastVideoAt: snap.lastVideoAt,
      motionClearedAt: snap.motionClearedAt,
      droppedFrames: snap.droppedFrames,
      restarts: snap.restarts,
      wakeInitiator: snap.wakeInitiator,
    })
    .withTriggersAndViewers({
      wakingViewers: snap.wakingViewers,
      viewers: snap.viewers,
      triggersActive: Boolean(snap.triggersActive),
    })
    .withServices({
      wsOk: Boolean(snap.wsOk),
      stationOk: Boolean(snap.stationOk),
      frigateOk: Boolean(snap.frigateOk),
      go2rtcOk: Boolean(snap.go2rtcOk),
    })
    .withTelemetry({
      lightOn: Boolean(snap.lightOn),
      battery: snap.battery,
      charging: Boolean(snap.charging),
      lowBattery: Boolean(snap.lowBattery),
      wifi: snap.wifi,
      rssi: snap.rssi,
      idleRssiChangeCount: snap.idleRssiChangeCount,
      temp: snap.temp,
      lastSeen: snap.lastSeen,
    })
    .withHardware({
      powerMode: snap.hwPowerMode,
      clipLength: snap.hwClipLength,
      endEarly: snap.hwEndEarly,
      quality: snap.hwQuality,
      rtspEnabled: Boolean(snap.rtspEnabled),
    })
    .withBackfill({
      state: snap.backfillState,
      attempts: snap.backfillAttempts,
      waitSince: snap.backfillWaitSince,
      clipQueueLength: snap.backfillClipQueueLength,
      downloadQueueLength: snap.downloadQueueLength,
      playedFrames: snap.downloadPlayedFrames,
      decodedFrames: snap.downloadDecodedFrames,
      continuation: Boolean(snap.backfillContinuation),
    })
    .withFrigateEvent({
      state: snap.eventState,
      until: snap.eventUntil,
      lastCreatedId: snap.lastCreatedEventId,
    })
    .build().rows;
}

module.exports = {
  DEBUG_HUD_ROW_CHARS,
  HUD_COL_WIDTHS,
  HudRowBuilder,
  DebugHudBuilder,
  buildDebugHudLines,
};
