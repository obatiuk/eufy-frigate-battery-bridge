// Verify: fixed-width debug HUD lookup tables and cell formatters live in src/domain/camera/debug-hud-format.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for fixed-width diagnostic HUD string tables and cell formatters
 * (src/domain/camera/debug-hud-format.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {DEBUG_HUD_ROW_CHARS, buildDebugHudLines} = require('../../../../src/domain/camera/debug-hud');
const {
  SINGLE_DIGIT_STRINGS,
  TWO_DIGIT_STRINGS,
  THREE_DIGIT_STRINGS,
  SESSION_TAG_STRINGS,
  SERVICE_STATUS_STRINGS,
  SHORT_SESSION_STATE_LABELS,
  SHORT_DECODER_STATE_LABELS,
  SHORT_BACKFILL_STATE_LABELS,
  SHORT_FRIGATE_EVENT_STATE_LABELS,
  DEBUG_HUD_MODE_TAGS,
  HUD_COL_WIDTHS,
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
} = require('../../../../src/domain/camera/debug-hud-format');

describe('Debug HUD Text Formatters & Frozen Lookup Tables (src/domain/camera/debug-hud-format.js)', () => {
  it('formats the four fixed-width debug HUD rows from a plain snapshot without touching the Camera', () => {
    // Verify: buildDebugHudLines remains a pure adapter over DebugHudBuilder, and Camera.buildDebugHudLines() returns
    // identical 110-character rows.
    const hudCam = new Camera({serial: 'T8161T0000000042', name: 'hud_golden_cam'});
    const now = 1000000;
    const idleRows = [
      'ST:IDLE -> IDLE        +000s | DEC:DETACH | BF:IDLE    | FPS:15/15 | WS:OK HB:OK FRG:OK RTC:OK | DROP:0 RST:0 ',
      'LIGHT:OFF     | BAT:---% BAT | WIFI:-/4 ----dBm IDLE:0 | TMP:--C   | HW:M-/---s/EE:-/Q-/RTSP:N | SEEN:----    ',
      'SES:NONE R:00 | HOLD:---     | IDLE:---   | VID:---    | VW:0/0    | TRIG:CLEAR  ---   Q:00/00 | STOP:N       ',
      'EV:IDLE   --- /------        | BFQ:---  TRY:0/10 Q:0   | CONT:N    | CLIP:0000/0000f           | INIT:none    ',
    ];
    const snapshot = Object.freeze({
      sessionState: 'IDLE',
      prevSessionState: 'IDLE',
      sessionStateChangedAt: 0,
      decoderState: 'DETACHED',
      holdUntilMs: null,
      live: true,
      measuredFps: 0,
      backfillState: '',
      backfillAttempts: 0,
      backfillWaitSince: null,
      backfillClipQueueLength: 0,
      wsOk: true,
      stationOk: true,
      frigateOk: true,
      go2rtcOk: true,
      liveQueueLength: 0,
      downloadQueueLength: 0,
      droppedFrames: 0,
      restarts: 0,
      lightOn: false,
      battery: null,
      charging: false,
      lowBattery: false,
      wifi: null,
      rssi: null,
      idleRssiChangeCount: 0,
      temp: null,
      hwPowerMode: null,
      hwClipLength: null,
      hwEndEarly: null,
      hwQuality: null,
      rtspEnabled: false,
      lastSeen: '',
      active: false,
      activeMode: '',
      lastMotionAt: 0,
      lastVideoAt: 0,
      wakingViewers: 0,
      viewers: 0,
      triggersActive: false,
      motionClearedAt: 0,
      stoppingP2p: false,
      eventState: 'IDLE',
      eventUntil: 0,
      lastCreatedEventId: '',
      downloadPlayedFrames: 0,
      downloadDecodedFrames: 0,
      backfillContinuation: false,
      wakeInitiator: '',
    });

    assert.equal(DEBUG_HUD_ROW_CHARS, 110);
    assert.deepEqual([...buildDebugHudLines(snapshot, now)], idleRows);
    assert.deepEqual([...hudCam.buildDebugHudLines(now)], idleRows);

    const busyRows = buildDebugHudLines({...snapshot, droppedFrames: 5, restarts: 3, rtspEnabled: true}, now);
    assert.ok(Object.isFrozen(busyRows));
    assert.ok(busyRows[0].endsWith('| DROP:5 RST:3 '));
    assert.ok(busyRows[1].includes('/RTSP:Y |'));
    assert.ok(busyRows[2].startsWith('SES:NONE R:03 |'));
    assert.deepEqual([...buildDebugHudLines(snapshot, now)], idleRows, 'formatting must not mutate the snapshot');

    // Verify M0/M1/M3+ effective clip/end-early display and QU formatting for Ultra (10) without column shift
    hudCam.applyTelemetryProperties(
      {
        state: 1,
        battery: 91,
        powerWorkingMode: 0,
        recordingClipLength: 60,
        recordingEndClipMotionStops: false,
        videoStreamingQuality: 10,
      },
      false
    );
    const m0Lines = hudCam.buildDebugHudLines(now);
    assert.ok(
      m0Lines[1].includes('HW:M0/020s/EE:Y/QU/RTSP:N |'),
      'M0 must display effective 020s/EE:Y instead of leftover M2 060s/EE:N, and quality 10 must render as QU'
    );
    assert.equal(m0Lines[1].length, idleRows[1].length);
    assert.equal(m0Lines[1].indexOf('| SEEN:'), idleRows[1].indexOf('| SEEN:'));
    assert.deepEqual(hudCam.toStatusSummary(now).telemetry?.hardware_settings, {
      power_working_mode: 0,
      recording_clip_length: 20,
      recording_end_early: true,
      streaming_quality: 10,
    });

    hudCam.applyTelemetryProperties(
      {
        powerWorkingMode: 1,
        recordingClipLength: 20,
        recordingEndClipMotionStops: false,
        videoStreamingQuality: 9,
      },
      false
    );
    assert.ok(
      hudCam.buildDebugHudLines(now)[1].includes('HW:M1/060s/EE:Y/Q9/RTSP:N |'),
      'M1 must display effective 060s/EE:Y and Q9'
    );
    assert.deepEqual(hudCam.toStatusSummary(now).telemetry?.hardware_settings, {
      power_working_mode: 1,
      recording_clip_length: 60,
      recording_end_early: true,
      streaming_quality: 9,
    });

    hudCam.applyTelemetryProperties(
      {
        powerWorkingMode: 3,
        recordingClipLength: 60,
        recordingEndClipMotionStops: false,
        videoStreamingQuality: 0,
      },
      false
    );
    assert.ok(
      hudCam.buildDebugHudLines(now)[1].includes('HW:M3/---s/EE:-/Q0/RTSP:N |'),
      'Schedule mode (M3) must not display leftover M2 clip length or end-early flags'
    );
    assert.deepEqual(hudCam.toStatusSummary(now).telemetry?.hardware_settings, {
      power_working_mode: 3,
      recording_clip_length: null,
      recording_end_early: null,
      streaming_quality: 0,
    });
  });

  it('exposes frozen lookup tables and formats fixed-width cells, telemetry, hardware, and rail tokens', () => {
    // Verify: pre-built digit/label tables stay frozen module-level constants and individual cell formatters preserve
    // exact fixed-width tokens across edge cases.
    assert.equal(Object.isFrozen(SINGLE_DIGIT_STRINGS), true);
    assert.equal(SINGLE_DIGIT_STRINGS.length, 10);
    assert.equal(SINGLE_DIGIT_STRINGS[0], '0');
    assert.equal(SINGLE_DIGIT_STRINGS[9], '9');

    assert.equal(Object.isFrozen(TWO_DIGIT_STRINGS), true);
    assert.equal(TWO_DIGIT_STRINGS.length, 100);
    assert.equal(TWO_DIGIT_STRINGS[7], '07');
    assert.equal(TWO_DIGIT_STRINGS[99], '99');

    assert.equal(Object.isFrozen(THREE_DIGIT_STRINGS), true);
    assert.equal(THREE_DIGIT_STRINGS.length, 1000);
    assert.equal(THREE_DIGIT_STRINGS[42], '042');
    assert.equal(THREE_DIGIT_STRINGS[999], '999');

    assert.equal(Object.isFrozen(SESSION_TAG_STRINGS), true);
    assert.equal(SESSION_TAG_STRINGS.length, 100);
    assert.equal(SESSION_TAG_STRINGS[0], '#00 ');
    assert.equal(SESSION_TAG_STRINGS[7], '#07 ');
    assert.equal(SESSION_TAG_STRINGS[99], '#99 ');

    assert.equal(Object.isFrozen(SERVICE_STATUS_STRINGS), true);
    assert.equal(SERVICE_STATUS_STRINGS.length, 16);
    assert.equal(SERVICE_STATUS_STRINGS[0], 'WS:DN HB:DN FRG:DN RTC:DN');
    assert.equal(SERVICE_STATUS_STRINGS[4], 'WS:DN HB:OK FRG:DN RTC:DN');
    assert.equal(SERVICE_STATUS_STRINGS[15], 'WS:OK HB:OK FRG:OK RTC:OK');

    assert.equal(Object.isFrozen(SHORT_SESSION_STATE_LABELS), true);
    assert.equal(Object.isFrozen(SHORT_DECODER_STATE_LABELS), true);
    assert.equal(Object.isFrozen(SHORT_BACKFILL_STATE_LABELS), true);
    assert.equal(Object.isFrozen(SHORT_FRIGATE_EVENT_STATE_LABELS), true);
    assert.equal(Object.isFrozen(DEBUG_HUD_MODE_TAGS), true);
    assert.equal(Object.isFrozen(HUD_COL_WIDTHS), true);
    assert.deepEqual(HUD_COL_WIDTHS, [13, 12, 10, 10, 9, 25, 13]);
    assert.equal(DEBUG_HUD_MODE_TAGS.backfill, 'BF  ');
    assert.equal(SHORT_BACKFILL_STATE_LABELS.recording, 'ACTIVE');
    assert.equal(SHORT_DECODER_STATE_LABELS.decoding, 'DECODE');
    assert.equal(SHORT_FRIGATE_EVENT_STATE_LABELS.cooldown, 'RECORD');
    assert.equal(SHORT_SESSION_STATE_LABELS.streaming_live, 'LIVE');

    assert.equal(padFixedWidth('ABC', 5), 'ABC  ');
    assert.equal(padFixedWidth('ABC', 5, true), '  ABC');
    assert.equal(padFixedWidth('ABCDEFG', 5), 'ABCDE');
    assert.equal(padFixedWidth('ABCDE', 5), 'ABCDE');
    assert.equal(padFixedWidth(null, 3), '   ');
    assert.equal(formatHudSplitCell('ST:IDLE', '+005s', 15), 'ST:IDLE   +005s');
    assert.equal(formatHudSplitCell('VERY_LONG_LEFT', 'Q:01/02', 10), 'VERQ:01/02');

    assert.equal(formatZeroPaddedInt(5, 1), '5');
    assert.equal(formatZeroPaddedInt(42, 1), '9');
    assert.equal(formatZeroPaddedInt(7, 2), '07');
    assert.equal(formatZeroPaddedInt(45, 3), '045');
    assert.equal(formatZeroPaddedInt(45, 4), '0045');
    assert.equal(formatZeroPaddedInt(1450, 4), '1450');
    assert.equal(formatZeroPaddedInt(12, 5), '00012');

    assert.equal(formatHudDuration(0), '000s');
    assert.equal(formatHudDuration(999), '999s');
    assert.equal(formatHudDuration(1020), '017m');
    assert.equal(formatHudDuration(7200), '002h');
    assert.equal(formatHudDuration(259200), '003d');
    assert.equal(formatHudDuration(1209600), '002w');
    assert.equal(formatHudDuration(31536000), '001y');

    assert.equal(formatShortSessionState('waking_rtsp'), 'WK_RTSP');
    assert.equal(formatShortSessionState('STREAMING_LIVE'), 'LIVE');
    assert.equal(formatShortSessionState(''), 'IDLE');
    assert.equal(formatShortDecoderState('paused_backpressure'), 'PAUSED');
    assert.equal(formatShortDecoderState('DECODING'), 'DECODE');
    assert.equal(formatShortDecoderState(''), 'DETACH');
    assert.equal(formatShortBackfillState(''), 'IDLE');
    assert.equal(formatShortBackfillState('recording'), 'ACTIVE');
    assert.equal(formatShortBackfillState('DOWNLOADING'), 'PLAYING');
    assert.equal(formatShortEvState('waiting_snapshot'), 'WAIT_S');
    assert.equal(formatShortEvState('COOLDOWN'), 'RECORD');
    assert.equal(formatShortEvState(''), 'IDLE');

    assert.equal(
      formatServicesCell({_wsOk: true, _stationOk: true, _frigateOk: true, _go2rtcOk: true}),
      'WS:OK HB:OK FRG:OK RTC:OK'
    );
    assert.equal(
      formatServicesCell({_wsOk: false, _stationOk: true, _frigateOk: false, _go2rtcOk: false}),
      'WS:DN HB:OK FRG:DN RTC:DN'
    );

    assert.equal(formatBatteryPercent(null), '---%');
    assert.equal(formatBatteryPercent(83), '083%');
    assert.equal(formatPowerModeTag(true, true), 'CHG');
    assert.equal(formatPowerModeTag(false, true), 'LOW');
    assert.equal(formatPowerModeTag(false, false), 'BAT');
    assert.equal(formatWifiBars(null), '-');
    assert.equal(formatWifiBars(4), '4');
    assert.equal(formatRssi(null), '----dBm');
    assert.equal(formatRssi(-71), '-071dBm');
    assert.equal(formatTemperature(null), '--C');
    assert.equal(formatTemperature(5), '05C');
    assert.equal(formatTemperature(21), '21C');
    assert.equal(formatTemperature(-4), '-4C');

    assert.equal(isKnownHwValue(null), false);
    assert.equal(isKnownHwValue(undefined), false);
    assert.equal(isKnownHwValue(0), true);
    assert.equal(isKnownHwValue(false), true);
    assert.equal(formatHudQuality(null), '-');
    assert.equal(formatHudQuality(7), '7');
    assert.equal(formatHudQuality(10), 'U');

    assert.equal(
      formatHardwareSummary({
        _hwPowerMode: 2,
        _hwClipLength: 45,
        _hwEndEarly: false,
        _hwQuality: 7,
        _rtspEnabled: true,
      }),
      'M2/045s/EE:N/Q7/RTSP:Y'
    );
    assert.equal(formatSessionMode(false, 'rtsp'), 'NONE');
    assert.equal(formatSessionMode(true, 'download'), 'BF');
    assert.equal(formatSessionMode(true, 'rtsp'), 'RTSP');
    assert.equal(formatSessionMode(true, null), 'P2P');
    assert.equal(formatHudModeTag('rtsp', true), 'DIR ');
    assert.equal(formatHudModeTag('backfill', false), 'BF  ');
    assert.equal(formatHudModeTag('', false), 'AUTO');
    assert.equal(formatHudSessionTag(7), '#07 ');
    assert.equal(formatHudSessionTag(142), '#99 ');

    const baseMarkerSrc = {
      _frameMarkerOverride: null,
      _active: false,
      _backfillContinuation: false,
      _hasPendingBackfill: false,
      _streamingLive: false,
      _gotVideo: false,
      _activeMode: null,
      _downloadPlayedFrames: 0,
    };
    assert.equal(resolveHudFrameMarker({...baseMarkerSrc, _frameMarkerOverride: 'FB'}), 'FB');
    assert.equal(resolveHudFrameMarker(baseMarkerSrc), 'S');
    assert.equal(
      resolveHudFrameMarker({...baseMarkerSrc, _backfillContinuation: true, _hasPendingBackfill: true}),
      'B'
    );
    assert.equal(
      resolveHudFrameMarker({
        ...baseMarkerSrc,
        _active: true,
        _activeMode: 'download',
        _gotVideo: true,
        _downloadPlayedFrames: 1,
      }),
      'FB'
    );
    assert.equal(resolveHudFrameMarker({...baseMarkerSrc, _active: true, _activeMode: 'rtsp', _gotVideo: true}), 'L');

    const baseTitleSrc = {
      _statusTitleOverride: null,
      _streamingLive: false,
      _activeMode: null,
      _active: false,
      _passiveProbe: false,
      _waiting: false,
      _wsOk: true,
      _stationOk: true,
      _frigateOk: true,
      _go2rtcOk: true,
      _lowBattery: false,
    };
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _statusTitleOverride: 'Custom'}), 'Custom');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _streamingLive: true, _activeMode: 'download'}), 'Backfill');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _streamingLive: true, _activeMode: 'rtsp'}), 'Live');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _active: true, _activeMode: 'p2p'}), 'Waking Up...');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _waiting: true}), 'Waiting');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _wsOk: false}), 'Disconnected');
    assert.equal(resolveHudStatusTitle({...baseTitleSrc, _lowBattery: true}), 'Asleep (Low Battery)');
    assert.equal(resolveHudStatusTitle(baseTitleSrc), 'Asleep');
  });
});
