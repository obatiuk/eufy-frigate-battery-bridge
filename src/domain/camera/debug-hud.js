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
const MAX_SINGLE_DIGIT = 9;
const MAX_TWO_DIGIT = 99;
const MAX_THREE_DIGIT = 999;
const MAX_FOUR_DIGIT = 9999;
const SINGLE_DIGIT_COUNT = 10;
const TWO_DIGIT_COUNT = 100;
const THREE_DIGIT_COUNT = 1000;
const SERVICE_MASK_WS = 8;
const SERVICE_MASK_HB = 4;
const SERVICE_MASK_FRG = 2;
const SERVICE_MASK_COUNT = 16;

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
const HUD_SPAN_1_2_WIDTH = HUD_COL1_WIDTH + HUD_COL_SEP.length + HUD_COL2_WIDTH;
const HUD_SPAN_3_4_WIDTH = HUD_COL3_WIDTH + HUD_COL_SEP.length + HUD_COL4_WIDTH;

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

/** @type {ReadonlyArray<string>} */
const SINGLE_DIGIT_STRINGS = Object.freeze(Array.from({length: SINGLE_DIGIT_COUNT}, (_, i) => String(i)));
/** @type {ReadonlyArray<string>} */
const TWO_DIGIT_STRINGS = Object.freeze(
  Array.from({length: TWO_DIGIT_COUNT}, (_, i) => String(i).padStart(HUD_FPS_PAD_WIDTH, '0'))
);
/** @type {ReadonlyArray<string>} */
const THREE_DIGIT_STRINGS = Object.freeze(
  Array.from({length: THREE_DIGIT_COUNT}, (_, i) => String(i).padStart(HUD_SECS_PAD_WIDTH, '0'))
);
/** @type {ReadonlyArray<string>} */
const SESSION_TAG_STRINGS = Object.freeze(
  Array.from({length: TWO_DIGIT_COUNT}, (_, i) => '#' + TWO_DIGIT_STRINGS[i] + ' ')
);
/** @type {ReadonlyArray<string>} */
const SERVICE_STATUS_STRINGS = Object.freeze(
  Array.from({length: SERVICE_MASK_COUNT}, (_, mask) => {
    const ws = (mask & SERVICE_MASK_WS) !== 0 ? HUD_SERVICE_OK_LABEL : HUD_SERVICE_DOWN_LABEL;
    const hb = (mask & SERVICE_MASK_HB) !== 0 ? HUD_SERVICE_OK_LABEL : HUD_SERVICE_DOWN_LABEL;
    const frg = (mask & SERVICE_MASK_FRG) !== 0 ? HUD_SERVICE_OK_LABEL : HUD_SERVICE_DOWN_LABEL;
    const rtc = (mask & 1) !== 0 ? HUD_SERVICE_OK_LABEL : HUD_SERVICE_DOWN_LABEL;
    return 'WS:' + ws + ' HB:' + hb + ' FRG:' + frg + ' RTC:' + rtc;
  })
);
const HUD_CLIP_M0 = THREE_DIGIT_STRINGS[OPTIMAL_BATTERY_MAX_CLIP_SECS] + 's';
const HUD_CLIP_M1 = THREE_DIGIT_STRINGS[SURVEILLANCE_HOLD_SECS] + 's';

/**
 * Pads or truncates a value to an exact fixed character width so diagnostic HUD columns never shift.
 *
 * @param {unknown} val - Value to format.
 * @param {number} width - Fixed character width.
 * @param {boolean} [alignRight=false] - Whether to right-align within width.
 * @returns {string}
 */
function padFixedWidth(val, width, alignRight = false) {
  const raw = typeof val === 'string' ? val : String(val ?? '');
  if (raw.length === width) {
    return raw;
  }
  const s = raw.length > width ? raw.slice(0, width) : raw;
  return alignRight ? s.padStart(width, ' ') : s.padEnd(width, ' ');
}

/**
 * Formats a split cell with a left-aligned prefix and right-aligned suffix across `width` characters.
 *
 * @param {string} leftText - Left-aligned prefix.
 * @param {string} rightText - Right-aligned suffix.
 * @param {number} width - Total cell width in characters.
 * @returns {string}
 */
function formatHudSplitCell(leftText, rightText, width) {
  const right = rightText.length > width ? rightText.slice(0, width) : rightText;
  const leftWidth = Math.max(0, width - right.length);
  return padFixedWidth(leftText, leftWidth) + right;
}

/**
 * Formats an integer with leading zeros up to digits width (clamped to width).
 *
 * @param {number} num - Integer value.
 * @param {number} width - Fixed digit width.
 * @returns {string}
 */
function formatZeroPaddedInt(num, width) {
  const rounded = Math.max(0, Math.round(Number(num) || 0));
  if (width === HUD_SINGLE_DIGIT_WIDTH) {
    return SINGLE_DIGIT_STRINGS[Math.min(MAX_SINGLE_DIGIT, rounded)];
  }
  if (width === HUD_FPS_PAD_WIDTH) {
    return TWO_DIGIT_STRINGS[Math.min(MAX_TWO_DIGIT, rounded)];
  }
  if (width === HUD_SECS_PAD_WIDTH) {
    return THREE_DIGIT_STRINGS[Math.min(MAX_THREE_DIGIT, rounded)];
  }
  if (width === HUD_FRAME_COUNT_PAD_WIDTH) {
    const clamped4 = Math.min(MAX_FOUR_DIGIT, rounded);
    return clamped4 < THREE_DIGIT_COUNT ? '0' + THREE_DIGIT_STRINGS[clamped4] : String(clamped4);
  }
  const clamped = Math.min(Math.pow(DECIMAL_BASE, width) - 1, rounded);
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
  if (SHORT_SESSION_STATE_LABELS[state]) {
    return SHORT_SESSION_STATE_LABELS[state];
  }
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
  if (SHORT_DECODER_STATE_LABELS[state]) {
    return SHORT_DECODER_STATE_LABELS[state];
  }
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
  if (SHORT_BACKFILL_STATE_LABELS[state]) {
    return SHORT_BACKFILL_STATE_LABELS[state];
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
  if (SHORT_FRIGATE_EVENT_STATE_LABELS[state]) {
    return SHORT_FRIGATE_EVENT_STATE_LABELS[state];
  }
  const key = String(state || '').toLowerCase();
  return (
    SHORT_FRIGATE_EVENT_STATE_LABELS[key] ||
    String(state || SHORT_FRIGATE_EVENT_STATE_LABELS[FRIGATE_EVENT_STATES.IDLE])
      .toUpperCase()
      .slice(0, HUD_EVENT_STATE_PAD_WIDTH)
  );
}

/**
 * Formats the 4-service connectivity cell from boolean flags via a pre-built 16-entry lookup table.
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {string}
 */
function formatServicesCell(b) {
  const mask =
    (b._wsOk ? SERVICE_MASK_WS : 0) |
    (b._stationOk ? SERVICE_MASK_HB : 0) |
    (b._frigateOk ? SERVICE_MASK_FRG : 0) |
    (b._go2rtcOk ? 1 : 0);
  return SERVICE_STATUS_STRINGS[mask];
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
 * @param {boolean} charging - Charging flag.
 * @param {boolean} lowBattery - Low-battery economy flag.
 * @returns {string}
 */
function formatPowerModeTag(charging, lowBattery) {
  if (charging) {
    return HUD_POWER_CHARGING_LABEL;
  }
  return lowBattery ? HUD_POWER_LOW_LABEL : HUD_POWER_BATTERY_LABEL;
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
 * Formats the hardware recording settings summary (power mode, clip length, end-early, quality, RTSP flag)
 * without intermediate object allocations, mapping preset modes (`M0` -> `020s/EE:Y`, `M1` -> `060s/EE:Y`,
 * `M3+` -> `---s/EE:-`) cleanly.
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {string}
 */
function formatHardwareSummary(b) {
  const hwPowerMode = b._hwPowerMode;
  const powerMode = isKnownHwValue(hwPowerMode)
    ? String(hwPowerMode).slice(0, HUD_SINGLE_DIGIT_WIDTH)
    : HUD_UNKNOWN_CHAR;
  let clipLength = HUD_UNKNOWN_CLIP_SECS;
  let endEarly = HUD_UNKNOWN_CHAR;
  if (hwPowerMode === POWER_WORKING_MODES.BATTERY_SAVER) {
    clipLength = HUD_CLIP_M0;
    endEarly = HUD_FLAG_YES;
  } else if (hwPowerMode === POWER_WORKING_MODES.SURVEILLANCE) {
    clipLength = HUD_CLIP_M1;
    endEarly = HUD_FLAG_YES;
  } else if (!isKnownHwValue(hwPowerMode) || Number(hwPowerMode) <= POWER_WORKING_MODES.CUSTOMIZE_RECORDING) {
    clipLength = isKnownHwValue(b._hwClipLength) ? formatHudDuration(Number(b._hwClipLength)) : HUD_UNKNOWN_CLIP_SECS;
    endEarly = !isKnownHwValue(b._hwEndEarly) ? HUD_UNKNOWN_CHAR : b._hwEndEarly ? HUD_FLAG_YES : HUD_FLAG_NO;
  }
  const quality = formatHudQuality(b._hwQuality);
  const rtspFlag = b._rtspEnabled ? HUD_FLAG_YES : HUD_FLAG_NO;
  return 'M' + powerMode + '/' + clipLength + '/EE:' + endEarly + '/Q' + quality + '/RTSP:' + rtspFlag;
}

/**
 * Formats the session mode column ('NONE' when idle, 'BF' for backfill downloads, otherwise the stream mode).
 *
 * @param {boolean} active - Whether a stream session is active.
 * @param {string|null} activeMode - Active stream mode.
 * @returns {string}
 */
function formatSessionMode(active, activeMode) {
  if (!active) {
    return HUD_SESSION_NONE_LABEL;
  }
  if (activeMode === STREAM_MODES.DOWNLOAD) {
    return HUD_SESSION_BACKFILL_LABEL;
  }
  return String(activeMode || HUD_SESSION_P2P_FALLBACK).toUpperCase();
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
  if (DEBUG_HUD_MODE_TAGS[mode]) {
    return DEBUG_HUD_MODE_TAGS[mode];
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
  return SESSION_TAG_STRINGS[clamped];
}

/**
 * Resolves the left-rail frame stage marker ('S', 'FB', 'B', or 'L').
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {string}
 */
function resolveHudFrameMarker(b) {
  if (b._frameMarkerOverride) {
    return b._frameMarkerOverride;
  }
  if (!b._active) {
    return b._backfillContinuation && b._hasPendingBackfill
      ? FRAME_STAGE_MARKERS.BACKFILL
      : FRAME_STAGE_MARKERS.SNAPSHOT;
  }
  if (!b._streamingLive && !b._gotVideo) {
    return FRAME_STAGE_MARKERS.SNAPSHOT;
  }
  if (b._activeMode === STREAM_MODES.DOWNLOAD) {
    return b._downloadPlayedFrames > FIRST_BACKFILL_PLAYED_FRAME_COUNT || b._backfillContinuation
      ? FRAME_STAGE_MARKERS.BACKFILL
      : FRAME_STAGE_MARKERS.FIRST_BACKFILL;
  }
  return FRAME_STAGE_MARKERS.LIVE;
}

/**
 * Resolves the status card title driving the left-rail semantic status kind when no override is supplied.
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {string}
 */
function resolveHudStatusTitle(b) {
  if (b._statusTitleOverride) {
    return b._statusTitleOverride;
  }
  if (b._streamingLive) {
    return b._activeMode === STREAM_MODES.DOWNLOAD ? CARD_STATUS_TITLES.BACKFILL : CARD_STATUS_TITLES.LIVE;
  }
  if (b._active && b._activeMode !== STREAM_MODES.DOWNLOAD && !b._passiveProbe) {
    return CARD_STATUS_TITLES.WAKING_UP;
  }
  if (b._waiting) {
    return CARD_STATUS_TITLES.WAITING;
  }
  if (!b._wsOk || !b._stationOk || !b._frigateOk || !b._go2rtcOk) {
    return CARD_STATUS_TITLES.DISCONNECTED;
  }
  return b._lowBattery ? CARD_STATUS_TITLES.ASLEEP_LOW_BATTERY : CARD_STATUS_TITLES.ASLEEP;
}

/**
 * Resolves the frozen left-rail descriptor (`{ frameMarker, statusKind, badgeRgb, modeTag, sessionTag }`).
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {DebugHudRail}
 */
function buildHudRail(b) {
  const frameMarker = resolveHudFrameMarker(b);
  const serviceDisrupted = Boolean(!b._wsOk || !b._stationOk || !b._frigateOk || !b._go2rtcOk);
  const titleText = resolveHudStatusTitle(b);
  const {statusKind, statusRgb} = resolveStatusVisual(titleText, Boolean(b._lowBattery), serviceDisrupted);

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
    modeTag: formatHudModeTag(b._mode, Boolean(b._directRtsp)),
    sessionTag: formatHudSessionTag(b._sessionId),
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
    /** @type {string} */
    this._line = '';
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
    const sep = this._colIndex > 0 ? HUD_COL_SEP : '';
    const width = this._takeWidth(span);
    this._line += sep + padFixedWidth(text, width);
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
    const sep = this._colIndex > 0 ? HUD_COL_SEP : '';
    const width = this._takeWidth(span);
    this._line += sep + formatHudSplitCell(String(leftText ?? ''), String(rightText ?? ''), width);
    return this;
  }

  /**
   * Returns all spanned cells joined with `' | '`, throwing if fewer than all columns were populated.
   *
   * @returns {string}
   */
  build() {
    if (this._colIndex !== this._colWidths.length) {
      throw new Error('HUD row consumed ' + this._colIndex + ' of ' + this._colWidths.length + ' columns');
    }
    return this._line;
  }
}

/**
 * Builds Row 1 (FSM states, transition age, decoder/backfill states, FPS, upstream services, drops & restarts).
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow1(b, now) {
  const curState = formatShortSessionState(b._sessionState);
  const prevState = formatShortSessionState(b._prevSessionState);
  const stateAgeSecs = Math.max(0, Math.round((now - (b._sessionStateChangedAt || now)) / MS_PER_SECOND));
  const targetFps = b._live ? LIVE_FPS : IDLE_FPS;
  const rawFps = b._measuredFps > 0 ? b._measuredFps : targetFps;
  const fpsStr =
    formatZeroPaddedInt(Math.round(rawFps), HUD_FPS_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(targetFps, HUD_FPS_PAD_WIDTH);
  const dropRstStr =
    'DROP:' +
    formatZeroPaddedInt(b._droppedFrames, HUD_SINGLE_DIGIT_WIDTH) +
    ' RST:' +
    formatZeroPaddedInt(b._restarts, HUD_SINGLE_DIGIT_WIDTH);

  return (
    formatHudSplitCell(
      'ST:' + prevState + ' -> ' + curState,
      '+' + formatHudDuration(stateAgeSecs),
      HUD_SPAN_1_2_WIDTH
    ) +
    HUD_COL_SEP +
    padFixedWidth('DEC:' + padFixedWidth(formatShortDecoderState(b._decoderState), HUD_DEC_PAD_WIDTH), HUD_COL3_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth(
      'BF:' + padFixedWidth(formatShortBackfillState(b._backfillState), HUD_STATE_PAD_WIDTH),
      HUD_COL4_WIDTH
    ) +
    HUD_COL_SEP +
    padFixedWidth('FPS:' + fpsStr, HUD_COL5_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth(formatServicesCell(b), HUD_COL6_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth(dropRstStr, HUD_COL7_WIDTH)
  );
}

/**
 * Builds Row 2 (spotlight, battery & power mode, Wi-Fi bars/RSSI/idle churn, temperature, hardware settings, seen).
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @returns {string}
 */
function buildHudRow2(b) {
  const wifiStr =
    'WIFI:' +
    formatWifiBars(b._wifi) +
    '/' +
    WIFI_SIGNAL_LEVELS.FULL +
    ' ' +
    formatRssi(b._rssi) +
    ' IDLE:' +
    formatZeroPaddedInt(b._idleRssiChangeCount, HUD_SINGLE_DIGIT_WIDTH);

  return (
    padFixedWidth('LIGHT:' + (b._lightOn ? HUD_LIGHT_ON_LABEL : HUD_LIGHT_OFF_LABEL), HUD_COL1_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth(
      'BAT:' + formatBatteryPercent(b._battery) + ' ' + formatPowerModeTag(b._charging, b._lowBattery),
      HUD_COL2_WIDTH
    ) +
    HUD_COL_SEP +
    padFixedWidth(wifiStr, HUD_SPAN_3_4_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('TMP:' + padFixedWidth(formatTemperature(b._temp), HUD_TEMP_PAD_WIDTH), HUD_COL5_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('HW:' + formatHardwareSummary(b), HUD_COL6_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('SEEN:' + padFixedWidth(b._lastSeen || HUD_EMPTY_SEEN_4, HUD_SEEN_PAD_WIDTH), HUD_COL7_WIDTH)
  );
}

/**
 * Builds Row 3 (session mode & retries, hold/idle/video ages, viewer counts, hardware triggers & queues, P2P stop).
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow3(b, now) {
  const holdUntilMs = b._holdUntilMs;
  const hasFiniteHold = holdUntilMs !== null;
  const holdRemSecs = hasFiniteHold ? Math.max(0, Math.round((holdUntilMs - now) / MS_PER_SECOND)) : 0;
  const holdRemStr = hasFiniteHold ? formatHudDuration(holdRemSecs) : HUD_EMPTY_DURATION_4;
  const idleAgeStr =
    !b._active && b._lastMotionAt > 0
      ? formatHudDuration(Math.round((now - b._lastMotionAt) / MS_PER_SECOND))
      : HUD_EMPTY_DURATION_4;
  const vidAgeStr =
    b._active && b._lastVideoAt > 0
      ? Math.min(HUD_MAX_VIDEO_AGE_SECS_DISPLAY, Math.max(0, (now - b._lastVideoAt) / MS_PER_SECOND)).toFixed(1) + 's'
      : HUD_EMPTY_DURATION_4;
  const vwStr =
    formatZeroPaddedInt(b._wakingViewers, HUD_SINGLE_DIGIT_WIDTH) +
    '/' +
    formatZeroPaddedInt(b._viewers, HUD_SINGLE_DIGIT_WIDTH);
  const trigRefAt = b._triggersActive ? b._lastMotionAt : b._motionClearedAt || b._lastMotionAt;
  const trigAgeStr =
    trigRefAt > 0 ? formatHudDuration(Math.round((now - trigRefAt) / MS_PER_SECOND)) : HUD_EMPTY_DURATION_4;
  const trigStr = (b._triggersActive ? HUD_TRIGGER_ACTIVE_LABEL : HUD_TRIGGER_CLEAR_LABEL) + trigAgeStr;
  const qShortStr =
    formatZeroPaddedInt(b._liveQueueLength, HUD_QUEUE_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(b._downloadQueueLength, HUD_QUEUE_PAD_WIDTH);
  const stopStr = padFixedWidth(b._stoppingP2p ? HUD_SESSION_P2P_FALLBACK : HUD_FLAG_NO, HUD_STOP_PAD_WIDTH);
  const sesStr =
    'SES:' +
    padFixedWidth(formatSessionMode(b._active, b._activeMode), HUD_SESSION_MODE_PAD_WIDTH) +
    ' R:' +
    formatZeroPaddedInt(b._restarts, HUD_RESTARTS_PAD_WIDTH);

  return (
    padFixedWidth(sesStr, HUD_COL1_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('HOLD:' + holdRemStr, HUD_COL2_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('IDLE:' + idleAgeStr, HUD_COL3_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('VID:' + vidAgeStr, HUD_COL4_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('VW:' + vwStr, HUD_COL5_WIDTH) +
    HUD_COL_SEP +
    formatHudSplitCell('TRIG:' + trigStr, 'Q:' + qShortStr, HUD_COL6_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('STOP:' + stopStr, HUD_COL7_WIDTH)
  );
}

/**
 * Builds Row 4 (Frigate event state/window/ID, backfill query wait/tries/queue, continuation, clip frames, initiator).
 *
 * @param {DebugHudBuilder} b - HUD builder instance.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function buildHudRow4(b, now) {
  const evRemStr =
    b._eventUntil > now && Number.isFinite(b._eventUntil)
      ? formatHudDuration(Math.round((b._eventUntil - now) / MS_PER_SECOND))
      : HUD_EMPTY_DURATION_4;
  const evIdStr = padFixedWidth(
    b._lastCreatedEventId ? String(b._lastCreatedEventId).slice(-HUD_EVENT_ID_SLICE_LEN) : HUD_EMPTY_EVENT_ID_6,
    HUD_EVENT_ID_SLICE_LEN
  );
  const bfqWaitStr =
    b._backfillWaitSince !== null
      ? formatHudDuration(Math.max(0, Math.round((now - (b._backfillWaitSince || now)) / MS_PER_SECOND)))
      : HUD_EMPTY_DURATION_4;
  const bfqStr =
    bfqWaitStr +
    ' TRY:' +
    formatZeroPaddedInt(b._backfillAttempts, HUD_SINGLE_DIGIT_WIDTH) +
    '/' +
    formatZeroPaddedInt(BACKFILL_MAX_QUERY_ATTEMPTS, HUD_FPS_PAD_WIDTH) +
    ' Q:' +
    formatZeroPaddedInt(b._backfillClipQueueLength, HUD_SINGLE_DIGIT_WIDTH);
  const clipStr =
    formatZeroPaddedInt(b._downloadPlayedFrames, HUD_FRAME_COUNT_PAD_WIDTH) +
    '/' +
    formatZeroPaddedInt(b._downloadDecodedFrames, HUD_FRAME_COUNT_PAD_WIDTH) +
    'f';
  const rawInit = String(b._wakeInitiator || HUD_DEFAULT_INITIATOR);
  const initStr = padFixedWidth(
    rawInit === 'bridge-backfill' ? 'backfill' : rawInit.replace('bridge-backfill', 'backfill'),
    HUD_INITIATOR_PAD_WIDTH
  );
  const evStr =
    'EV:' +
    padFixedWidth(formatShortEvState(b._eventState), HUD_EVENT_STATE_PAD_WIDTH) +
    ' ' +
    evRemStr +
    '/' +
    evIdStr;

  return (
    padFixedWidth(evStr, HUD_SPAN_1_2_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('BFQ:' + bfqStr, HUD_SPAN_3_4_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('CONT:' + (b._backfillContinuation ? HUD_FLAG_YES : HUD_FLAG_NO), HUD_COL5_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('CLIP:' + clipStr, HUD_COL6_WIDTH) +
    HUD_COL_SEP +
    padFixedWidth('INIT:' + initStr, HUD_COL7_WIDTH)
  );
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
   * Resets all builder fields to clean idle defaults anchored at `now` for zero-allocation per-frame reuse.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   * @returns {DebugHudBuilder}
   */
  reset(now = Date.now()) {
    this._now = Number.isFinite(now) ? now : Date.now();
    this._mode = CAMERA_MODES.AUTO;
    this._directRtsp = false;
    this._sessionId = 0;
    this._frameMarkerOverride = null;
    this._statusTitleOverride = null;
    this._sessionState = SESSION_STATES.IDLE;
    this._prevSessionState = SESSION_STATES.IDLE;
    this._sessionStateChangedAt = 0;
    this._live = false;
    this._streamingLive = false;
    this._waiting = false;
    this._measuredFps = 0;
    this._liveQueueLength = 0;
    this._stoppingP2p = false;
    this._active = false;
    this._activeMode = null;
    this._gotVideo = false;
    this._passiveProbe = false;
    this._decoderState = DECODER_STATES.DETACHED;
    this._holdUntilMs = null;
    this._lastMotionAt = 0;
    this._lastVideoAt = 0;
    this._motionClearedAt = 0;
    this._droppedFrames = 0;
    this._restarts = 0;
    this._wakeInitiator = HUD_DEFAULT_INITIATOR;
    this._wakingViewers = 0;
    this._viewers = 0;
    this._triggersActive = false;
    this._wsOk = true;
    this._stationOk = true;
    this._frigateOk = true;
    this._go2rtcOk = true;
    this._lightOn = false;
    this._battery = null;
    this._charging = false;
    this._lowBattery = false;
    this._wifi = null;
    this._rssi = null;
    this._idleRssiChangeCount = 0;
    this._temp = null;
    this._lastSeen = null;
    this._hwPowerMode = null;
    this._hwClipLength = null;
    this._hwEndEarly = null;
    this._hwQuality = null;
    this._rtspEnabled = false;
    this._backfillState = '';
    this._backfillAttempts = 0;
    this._backfillWaitSince = null;
    this._backfillClipQueueLength = 0;
    this._downloadQueueLength = 0;
    this._downloadPlayedFrames = 0;
    this._downloadDecodedFrames = 0;
    this._backfillContinuation = false;
    this._hasPendingBackfill = false;
    this._eventState = FRIGATE_EVENT_STATES.IDLE;
    this._eventUntil = 0;
    this._lastCreatedEventId = '';
    return this;
  }

  /**
   * @param {string} mode - Configured camera mode.
   * @param {boolean} directRtsp - Direct rtsp_url flag.
   * @returns {DebugHudBuilder}
   */
  setIdentity(mode, directRtsp) {
    this._mode = mode || CAMERA_MODES.AUTO;
    this._directRtsp = Boolean(directRtsp);
    return this;
  }

  /**
   * @param {string|null} frameMarker - Optional left-rail frame marker override.
   * @param {string|null} statusTitle - Optional status card title override.
   * @returns {DebugHudBuilder}
   */
  setRailOverrides(frameMarker, statusTitle) {
    this._frameMarkerOverride = frameMarker || null;
    this._statusTitleOverride = statusTitle || null;
    return this;
  }

  /**
   * @param {string} sessionState - Current session FSM state.
   * @param {string} prevSessionState - Previous session FSM state.
   * @param {number} sessionStateChangedAt - Epoch ms of last transition.
   * @returns {DebugHudBuilder}
   */
  setLifecycleStates(sessionState, prevSessionState, sessionStateChangedAt) {
    this._sessionState = sessionState;
    this._prevSessionState = prevSessionState;
    this._sessionStateChangedAt = sessionStateChangedAt;
    return this;
  }

  /**
   * @param {boolean} live - Target live FPS flag.
   * @param {boolean} streamingLive - Fresh live frame flag.
   * @param {boolean} waiting - Waiting for slot or backfill flag.
   * @returns {DebugHudBuilder}
   */
  setPacing(live, streamingLive, waiting) {
    this._live = Boolean(live);
    this._streamingLive = Boolean(streamingLive);
    this._waiting = Boolean(waiting);
    return this;
  }

  /**
   * @param {number} measuredFps - Rolling measured FPS.
   * @param {number} liveQueueLength - Queued live burst frames.
   * @param {boolean} stoppingP2p - In-flight P2P stop flag.
   * @returns {DebugHudBuilder}
   */
  setFrameQueues(measuredFps, liveQueueLength, stoppingP2p) {
    this._measuredFps = measuredFps;
    this._liveQueueLength = liveQueueLength;
    this._stoppingP2p = Boolean(stoppingP2p);
    return this;
  }

  /**
   * @param {number} sessionId - Monotonic session counter.
   * @param {boolean} active - Active session flag.
   * @param {string|null} activeMode - Active stream mode.
   * @returns {DebugHudBuilder}
   */
  setSessionIdentity(sessionId, active, activeMode) {
    this._sessionId = Number(sessionId) || 0;
    this._active = Boolean(active);
    this._activeMode = activeMode;
    return this;
  }

  /**
   * @param {boolean} gotVideo - Video received flag.
   * @param {boolean} passiveProbe - Direct RTSP passive probe flag.
   * @param {string} decoderState - Decoder FSM state.
   * @returns {DebugHudBuilder}
   */
  setSessionProgress(gotVideo, passiveProbe, decoderState) {
    this._gotVideo = Boolean(gotVideo);
    this._passiveProbe = Boolean(passiveProbe);
    this._decoderState = decoderState;
    return this;
  }

  /**
   * @param {number|null} holdUntilMs - Active hold expiry ms or null.
   * @param {number} lastMotionAt - Latest motion timestamp ms.
   * @param {number} lastVideoAt - Latest video timestamp ms.
   * @returns {DebugHudBuilder}
   */
  setSessionTimestamps(holdUntilMs, lastMotionAt, lastVideoAt) {
    this._holdUntilMs = holdUntilMs;
    this._lastMotionAt = lastMotionAt;
    this._lastVideoAt = lastVideoAt;
    return this;
  }

  /**
   * @param {number} motionClearedAt - Motion cleared timestamp ms.
   * @param {number} droppedFrames - Dropped frame counter.
   * @param {number} restarts - Session restart counter.
   * @returns {DebugHudBuilder}
   */
  setSessionCounters(motionClearedAt, droppedFrames, restarts) {
    this._motionClearedAt = motionClearedAt;
    this._droppedFrames = droppedFrames;
    this._restarts = restarts;
    return this;
  }

  /**
   * @param {unknown} wakeInitiator - Session wake initiator tag.
   * @returns {DebugHudBuilder}
   */
  setWakeInitiator(wakeInitiator) {
    this._wakeInitiator = wakeInitiator;
    return this;
  }

  /**
   * @param {number} wakingViewers - Waking go2rtc viewer count.
   * @param {number} viewers - Total go2rtc viewer count.
   * @param {boolean} triggersActive - Unexpired Eufy trigger flag.
   * @returns {DebugHudBuilder}
   */
  setViewersAndTriggers(wakingViewers, viewers, triggersActive) {
    this._wakingViewers = wakingViewers;
    this._viewers = viewers;
    this._triggersActive = Boolean(triggersActive);
    return this;
  }

  /**
   * @param {boolean} wsOk - eufy-security-ws connectivity.
   * @param {boolean} stationOk - HomeBase/camera connectivity.
   * @returns {DebugHudBuilder}
   */
  setUpstreamServices(wsOk, stationOk) {
    this._wsOk = Boolean(wsOk);
    this._stationOk = Boolean(stationOk);
    return this;
  }

  /**
   * @param {boolean} frigateOk - Frigate API connectivity.
   * @param {boolean} go2rtcOk - go2rtc API connectivity.
   * @returns {DebugHudBuilder}
   */
  setMediaServices(frigateOk, go2rtcOk) {
    this._frigateOk = Boolean(frigateOk);
    this._go2rtcOk = Boolean(go2rtcOk);
    return this;
  }

  /**
   * @param {boolean} lightOn - Spotlight on flag.
   * @param {number|null} battery - Battery percentage.
   * @param {boolean} charging - Charging flag.
   * @returns {DebugHudBuilder}
   */
  setBatteryAndLight(lightOn, battery, charging) {
    this._lightOn = Boolean(lightOn);
    this._battery = battery;
    this._charging = Boolean(charging);
    return this;
  }

  /**
   * @param {boolean} lowBattery - Low-battery economy flag.
   * @param {number|null} temp - Temperature in Celsius.
   * @param {string|null} lastSeen - Formatted HH:MM timestamp.
   * @returns {DebugHudBuilder}
   */
  setEconomyAndTemp(lowBattery, temp, lastSeen) {
    this._lowBattery = Boolean(lowBattery);
    this._temp = temp;
    this._lastSeen = lastSeen;
    return this;
  }

  /**
   * @param {number|null} wifi - Wi-Fi bars.
   * @param {number|null} rssi - Wi-Fi RSSI in dBm.
   * @param {number} idleRssiChangeCount - Idle RSSI change counter.
   * @returns {DebugHudBuilder}
   */
  setWifiReadings(wifi, rssi, idleRssiChangeCount) {
    this._wifi = wifi;
    this._rssi = rssi;
    this._idleRssiChangeCount = idleRssiChangeCount;
    return this;
  }

  /**
   * @param {unknown} powerMode - Reported powerWorkingMode.
   * @param {unknown} clipLength - Reported recordingClipLength.
   * @param {unknown} endEarly - Reported recordingEndClipMotionStops.
   * @returns {DebugHudBuilder}
   */
  setHardwareMode(powerMode, clipLength, endEarly) {
    this._hwPowerMode = powerMode;
    this._hwClipLength = clipLength;
    this._hwEndEarly = endEarly;
    return this;
  }

  /**
   * @param {unknown} quality - Reported videoStreamingQuality.
   * @param {boolean} rtspEnabled - RTSP capability/URL flag.
   * @returns {DebugHudBuilder}
   */
  setHardwareStream(quality, rtspEnabled) {
    this._hwQuality = quality;
    this._rtspEnabled = Boolean(rtspEnabled);
    return this;
  }

  /**
   * @param {string} state - BackfillJob FSM state.
   * @param {number} attempts - Backfill DB query attempts.
   * @param {number|null} waitSince - Pending backfill wait start ms or null.
   * @returns {DebugHudBuilder}
   */
  setBackfillJob(state, attempts, waitSince) {
    this._backfillState = state;
    this._backfillAttempts = attempts;
    this._backfillWaitSince = waitSince;
    return this;
  }

  /**
   * @param {number} clipQueueLength - Queued matched clips.
   * @param {number} downloadQueueLength - Buffered decoded download frames.
   * @param {boolean} continuation - Multi-clip continuation flag.
   * @returns {DebugHudBuilder}
   */
  setBackfillQueues(clipQueueLength, downloadQueueLength, continuation) {
    this._backfillClipQueueLength = clipQueueLength;
    this._downloadQueueLength = downloadQueueLength;
    this._backfillContinuation = Boolean(continuation);
    return this;
  }

  /**
   * @param {number} playedFrames - Played backfill frames.
   * @param {number} decodedFrames - Decoded backfill frames.
   * @param {boolean} hasPending - Pending backfill flag.
   * @returns {DebugHudBuilder}
   */
  setBackfillFrames(playedFrames, decodedFrames, hasPending) {
    this._downloadPlayedFrames = playedFrames;
    this._downloadDecodedFrames = decodedFrames;
    this._hasPendingBackfill = Boolean(hasPending);
    return this;
  }

  /**
   * @param {string} state - FrigateEventFiling FSM state.
   * @param {number} until - Filed Frigate event window end ms.
   * @param {unknown} lastCreatedId - Last created Frigate event ID.
   * @returns {DebugHudBuilder}
   */
  setFrigateEvent(state, until, lastCreatedId) {
    this._eventState = state;
    this._eventUntil = until;
    this._lastCreatedEventId = lastCreatedId;
    return this;
  }

  /**
   * Builds and deeply freezes `{ rail, rows }` for the diagnostic HUD.
   *
   * @returns {DebugHudModel}
   */
  build() {
    const now = this._now;
    return Object.freeze({
      rail: buildHudRail(this),
      rows: Object.freeze([
        buildHudRow1(this, now),
        buildHudRow2(this),
        buildHudRow3(this, now),
        buildHudRow4(this, now),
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
