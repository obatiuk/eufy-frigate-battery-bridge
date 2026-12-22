// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pre-built frozen digit/label lookup tables, fixed-width padding helpers, cell/telemetry/hardware formatters, and
 * left-rail stage/status resolvers for the diagnostic "hud" status card theme.
 */
'use strict';

const {
  CAMERA_MODES,
  STREAM_MODES,
  CARD_STATUS_TITLES,
  FRAME_STAGE_MARKERS,
  POWER_WORKING_MODES,
  OPTIMAL_BATTERY_MAX_CLIP_SECS,
  SURVEILLANCE_HOLD_SECS,
  MAX_STREAMING_QUALITY,
} = require('../../infra/config');
const {SESSION_STATES, FRIGATE_EVENT_STATES, DECODER_STATES} = require('./states');

/**
 * @typedef {Readonly<{
 *   _wsOk: boolean,
 *   _stationOk: boolean,
 *   _frigateOk: boolean,
 *   _go2rtcOk: boolean
 * }>} HudServicesSource
 */

/**
 * @typedef {Readonly<{
 *   _hwPowerMode: unknown,
 *   _hwClipLength: unknown,
 *   _hwEndEarly: unknown,
 *   _hwQuality: unknown,
 *   _rtspEnabled: boolean
 * }>} HudHardwareSource
 */

/**
 * @typedef {Readonly<{
 *   _frameMarkerOverride: string|null,
 *   _active: boolean,
 *   _backfillContinuation: boolean,
 *   _hasPendingBackfill: boolean,
 *   _streamingLive: boolean,
 *   _gotVideo: boolean,
 *   _activeMode: string|null,
 *   _downloadPlayedFrames: number
 * }>} HudFrameMarkerSource
 */

/**
 * @typedef {Readonly<{
 *   _statusTitleOverride: string|null,
 *   _streamingLive: boolean,
 *   _activeMode: string|null,
 *   _active: boolean,
 *   _passiveProbe: boolean,
 *   _waiting: boolean,
 *   _wsOk: boolean,
 *   _stationOk: boolean,
 *   _frigateOk: boolean,
 *   _go2rtcOk: boolean,
 *   _lowBattery: boolean
 * }>} HudStatusTitleSource
 */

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
const HUD_STATE_PAD_WIDTH = 7;
const HUD_DEC_PAD_WIDTH = 6;
const HUD_SECS_PAD_WIDTH = 3;
const HUD_FPS_PAD_WIDTH = 2;
const HUD_SINGLE_DIGIT_WIDTH = 1;
const HUD_TEMP_POS_DIGITS = 2;
const HUD_EVENT_STATE_PAD_WIDTH = 6;
const HUD_FRAME_COUNT_PAD_WIDTH = 4;

const HUD_COL1_WIDTH = 13;
const HUD_COL2_WIDTH = 12;
const HUD_COL3_WIDTH = 10;
const HUD_COL4_WIDTH = 10;
const HUD_COL5_WIDTH = 9;
const HUD_COL6_WIDTH = 25;
const HUD_COL7_WIDTH = 13;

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
const HUD_POWER_CHARGING_LABEL = 'CHG';
const HUD_POWER_LOW_LABEL = 'LOW';
const HUD_POWER_BATTERY_LABEL = 'BAT';
const HUD_SESSION_NONE_LABEL = 'NONE';
const HUD_SESSION_BACKFILL_LABEL = 'BF';
const HUD_SESSION_P2P_FALLBACK = 'P2P';
const HUD_SERVICE_OK_LABEL = 'OK';
const HUD_SERVICE_DOWN_LABEL = 'DN';
const HUD_UNKNOWN_CHAR = '-';
const HUD_UNKNOWN_CLIP_SECS = '---s';
const HUD_QUALITY_ULTRA_LABEL = 'U';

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
    return 'EF:' + ws + ' HB:' + hb + ' FRG:' + frg + ' RTC:' + rtc;
  })
);
const HUD_CLIP_M0 = THREE_DIGIT_STRINGS[OPTIMAL_BATTERY_MAX_CLIP_SECS] + 's';
const HUD_CLIP_M1 = THREE_DIGIT_STRINGS[SURVEILLANCE_HOLD_SECS] + 's';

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
  recording: 'ACTIVE',
  settling: 'WAIT_Q',
  ready_to_query: 'QUERY',
  matched: 'MATCH',
  downloading: 'PLAYING',
  completed: 'DONE',
  expired: 'EXPIRED',
});

/** @type {Readonly<Record<string, string>>} */
const SHORT_FRIGATE_EVENT_STATE_LABELS = Object.freeze({
  [FRIGATE_EVENT_STATES.IDLE]: 'IDLE',
  [FRIGATE_EVENT_STATES.QUEUED]: 'QUEUED',
  [FRIGATE_EVENT_STATES.WAITING_SNAPSHOT]: 'WAIT_S',
  [FRIGATE_EVENT_STATES.COOLDOWN]: 'RECORD',
});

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
 * @param {HudServicesSource} b - HUD builder or service-flag slice.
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
 * @param {HudHardwareSource} b - HUD builder or hardware-settings slice.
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
 * @param {HudFrameMarkerSource} b - HUD builder or frame-stage slice.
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
 * @param {HudStatusTitleSource} b - HUD builder or status-title slice.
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

module.exports = {
  HUD_COL_WIDTHS,
  HUD_STATE_PAD_WIDTH,
  HUD_DEC_PAD_WIDTH,
  HUD_FPS_PAD_WIDTH,
  HUD_SINGLE_DIGIT_WIDTH,
  HUD_EVENT_STATE_PAD_WIDTH,
  HUD_FRAME_COUNT_PAD_WIDTH,
  HUD_FLAG_YES,
  HUD_FLAG_NO,
  HUD_SESSION_P2P_FALLBACK,
  DEBUG_HUD_MODE_TAGS,
  SINGLE_DIGIT_STRINGS,
  TWO_DIGIT_STRINGS,
  THREE_DIGIT_STRINGS,
  SESSION_TAG_STRINGS,
  SERVICE_STATUS_STRINGS,
  SHORT_SESSION_STATE_LABELS,
  SHORT_DECODER_STATE_LABELS,
  SHORT_BACKFILL_STATE_LABELS,
  SHORT_FRIGATE_EVENT_STATE_LABELS,
  padFixedWidth,
  formatHudSplitCell,
  formatZeroPaddedInt,
  formatHudDuration,
  formatShortSessionState,
  formatShortDecoderState,
  formatShortBackfillState,
  formatShortEvState,
  formatServicesCell,
  formatBatteryPercent,
  formatPowerModeTag,
  formatWifiBars,
  formatRssi,
  formatTemperature,
  isKnownHwValue,
  formatHudQuality,
  formatHardwareSummary,
  formatSessionMode,
  formatHudModeTag,
  formatHudSessionTag,
  resolveHudFrameMarker,
  resolveHudStatusTitle,
};
