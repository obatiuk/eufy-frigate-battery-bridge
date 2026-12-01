/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for fixed-width diagnostic HUD formatting and camera state enums
 * (src/domain/camera/debug-hud.js, states.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {FRAME, CARD_THEMES, FRAME_STAGE_MARKERS} = require('../../../../src/config');
const {Camera, SESSION_STATES} = require('../../../../src/domain/camera');
const {renderCameraCards, renderLiveFrameWithCard} = require('../../../../src/overlay/card-renderer');

describe('Camera Diagnostic HUD Layout & Doorbell Unexpected RTSP Recovery', () => {
  it(
    'renders fixed-width diagnostic HUD rows across positions and duration scales and ' +
      'guards unexpected doorbell RTSP',
    () => {
      // Verify: renders fixed-width diagnostic HUD rows across positions and duration scales and guards unexpected
      // doorbell RTSP.
      const tClip1 = 2000000;
      // 12. Diagnostic HUD theme (card_theme: "hud") supports all card_position placements like any other theme
      const debugCam = new Camera(
        {
          serial: 'T8161T5555555555',
          name: 'debug_cam',
          mode: 'backfill',
          card_theme: 'hud',
          card_position: 'top-right',
        },
        {frame: Buffer.alloc(FRAME, 0x22), lastSeen: '20:45'},
        renderCameraCards
      );
      assert.equal(debugCam.getCard().getConfig().theme, CARD_THEMES.HUD);
      assert.equal(debugCam.getCard().hasDynamicOverlay(), true);
      const bounds = debugCam.getCard().getBounds();
      assert.ok(bounds);
      assert.ok(bounds.boxW <= Math.floor((1280 * 2) / 3), 'Debug HUD width must be <= 2/3 of frame width');
      assert.deepEqual(
        bounds,
        {boxX: 1280 - 832 - 24, boxY: 24, boxW: 832, boxH: 76},
        'Debug HUD in top-right must use standard 24px corner margins at the top-right of the frame'
      );
      assert.ok(
        debugCam.getCard().computeMaskPolygon().includes(','),
        'Debug HUD on perimeter must generate a Frigate motion/object mask polygon'
      );

      const centerHudCam = new Camera({
        serial: 'T8161T5555555556',
        name: 'center_hud_cam',
        card_theme: 'hud',
        card_position: 'center',
      });
      assert.equal(centerHudCam.getCard().getBounds(), null, 'Centered HUD must not generate a perimeter Frigate mask');
      assert.equal(centerHudCam.getCard().computeMaskPolygon(), '');

      debugCam.applyTelemetryProperties(
        {
          state: 1,
          battery: 83,
          chargingStatus: 2,
          wifiSignalLevel: 4,
          wifiRssi: -71,
          batteryTemperature: 21,
          light: true,
          rtspStream: false,
          powerWorkingMode: 2,
          recordingClipLength: 30,
          recordingEndClipMotionStops: true,
          videoStreamingQuality: 7,
        },
        false
      );
      const idleLines = debugCam.buildDebugHudLines(tClip1 + 5000);
      assert.equal(idleLines.length, 4);
      assert.ok(idleLines[0].includes('ST:IDLE -> IDLE'));
      assert.ok(idleLines[1].includes('LIGHT:ON '));
      assert.ok(idleLines[1].includes('HW:M2/030s/EE:Y/Q7/RTSP:N'));

      // Verify BACKFILL_STATES.RECORDING and BACKFILL_STATES.SETTLING map to ACTIVE and WAIT_Q in the Debug HUD
      debugCam.queueEventBackfill(tClip1 + 6000, {
        eventName: 'person detected',
        personName: 'Alice',
        reason: 'person detected',
        evPriority: 200,
        recordingActive: true,
      });
      const recLines = debugCam.buildDebugHudLines(tClip1 + 6500);
      assert.ok(recLines[0].includes('BF:ACTIVE '), 'BACKFILL_STATES.RECORDING must render as BF:ACTIVE in Debug HUD');
      debugCam.recordMotionCleared(tClip1 + 7000, {settleMs: 4000, minVideoMs: 30000, eventName: 'person detected'});
      const settleLines = debugCam.buildDebugHudLines(tClip1 + 7500);
      assert.ok(
        settleLines[0].includes('BF:WAIT_Q '),
        'BACKFILL_STATES.SETTLING must render as BF:WAIT_Q in Debug HUD'
      );

      // Transition to streaming backfill and verify fixed column layout does not shift horizontally
      debugCam.beginBackfillDownload(
        {
          storagePath: '/zx/debug_clip.zxvideo',
          cipherId: 0,
          clipMs: tClip1,
          event: 'person detected',
          personName: 'Alice',
          reason: 'person detected',
        },
        false,
        tClip1 + 10000
      );
      const liveFrame = Buffer.alloc(FRAME, 0x55);
      debugCam.recordDecodedFrame(liveFrame, liveFrame, {
        now: tClip1 + 10500,
        lastSeenHm: '20:46',
        cancelBackfillMs: 5000,
      });
      assert.equal(
        debugCam.getFrameMarker(),
        FRAME_STAGE_MARKERS.FIRST_BACKFILL,
        'First decoded backfill frame must return FRAME_STAGE_MARKERS.FIRST_BACKFILL (FB)'
      );
      debugCam.attachEncoder({stdin: {writable: true, writableNeedDrain: false, write() {}}}, tClip1);
      debugCam.getFrames().writeVideoFrame(liveFrame, liveFrame, tClip1 + 10500);
      debugCam.getFrames().writeVideoFrame(liveFrame, liveFrame, tClip1 + 10566);
      debugCam.applyTelemetryProperties({light: false, battery: 100}, false);
      const activeLines = debugCam.buildDebugHudLines(tClip1 + 11000);
      assert.equal(activeLines.length, 4);
      assert.ok(
        activeLines[0].includes('BF:PLAYING'),
        'BACKFILL_STATES.PLAYING must render as BF:PLAYING in Debug HUD'
      );
      assert.equal(activeLines[0].length, idleLines[0].length, 'Row 1 must have fixed character width');
      assert.equal(activeLines[1].length, idleLines[1].length, 'Row 2 must have fixed character width');
      assert.equal(activeLines[2].length, idleLines[2].length, 'Row 3 must have fixed character width');
      assert.equal(activeLines[3].length, idleLines[3].length, 'Row 4 must have fixed character width');
      assert.equal(activeLines[0].indexOf('| DEC:'), idleLines[0].indexOf('| DEC:'));
      assert.equal(activeLines[0].indexOf('| BF:'), idleLines[0].indexOf('| BF:'));
      assert.equal(activeLines[0].indexOf('| FPS:'), idleLines[0].indexOf('| FPS:'));
      assert.equal(activeLines[0].indexOf('| WS:'), idleLines[0].indexOf('| WS:'));
      assert.equal(activeLines[0].indexOf('| DROP:'), idleLines[0].indexOf('| DROP:'));
      assert.equal(activeLines[1].indexOf('| BAT:'), idleLines[1].indexOf('| BAT:'));
      assert.equal(activeLines[1].indexOf('| WIFI:'), idleLines[1].indexOf('| WIFI:'));
      assert.equal(activeLines[1].indexOf('| HW:'), idleLines[1].indexOf('| HW:'));
      assert.equal(activeLines[2].indexOf('| HOLD:'), idleLines[2].indexOf('| HOLD:'));
      assert.equal(activeLines[2].indexOf('| TRIG:'), idleLines[2].indexOf('| TRIG:'));
      assert.equal(activeLines[3].indexOf('| BFQ:'), idleLines[3].indexOf('| BFQ:'));
      assert.equal(activeLines[3].indexOf('| CLIP:'), idleLines[3].indexOf('| CLIP:'));
      assert.equal(activeLines[3].indexOf('| INIT:'), idleLines[3].indexOf('| INIT:'));
      // Verify vertical column alignment across all 4 HUD rows (with 2-column spans for ST, EV, WIFI, and BFQ)
      assert.ok(activeLines[0].includes('ST:BF_HSHK -> BF_PLAY'));
      assert.ok(activeLines[0].includes('WS:OK HB:OK FRG:OK RTC:OK'));
      assert.ok(activeLines[2].includes('  Q:00/00'));
      assert.equal(activeLines[0].indexOf('s | DEC:'), activeLines[0].indexOf('| DEC:') - 2);
      assert.equal(activeLines[1].indexOf('| BAT:'), activeLines[2].indexOf('| HOLD:'));
      assert.equal(activeLines[0].indexOf('| DEC:'), activeLines[1].indexOf('| WIFI:'));
      assert.equal(activeLines[0].indexOf('| DEC:'), activeLines[2].indexOf('| IDLE:'));
      assert.equal(activeLines[0].indexOf('| DEC:'), activeLines[3].indexOf('| BFQ:'));
      assert.equal(activeLines[0].indexOf('| BF:'), activeLines[2].indexOf('| VID:'));
      assert.equal(activeLines[0].indexOf('| FPS:'), activeLines[1].indexOf('| TMP:'));
      assert.equal(activeLines[0].indexOf('| FPS:'), activeLines[2].indexOf('| VW:'));
      assert.equal(activeLines[0].indexOf('| FPS:'), activeLines[3].indexOf('| CONT:'));
      assert.equal(activeLines[0].indexOf('| WS:'), activeLines[1].indexOf('| HW:'));
      assert.equal(activeLines[0].indexOf('| WS:'), activeLines[2].indexOf('| TRIG:'));
      assert.equal(activeLines[0].indexOf('| WS:'), activeLines[3].indexOf('| CLIP:'));
      assert.equal(activeLines[0].indexOf('| DROP:'), activeLines[1].indexOf('| SEEN:'));
      assert.equal(activeLines[0].indexOf('| DROP:'), activeLines[2].indexOf('| STOP:'));
      assert.equal(activeLines[0].indexOf('| DROP:'), activeLines[3].indexOf('| INIT:'));
      assert.ok(activeLines[1].includes('LIGHT:OFF'));

      // Service disruption switches WS/HB/FRG/RTC from OK to DN and marks hasServiceDisruption() true
      assert.equal(debugCam.hasServiceDisruption(), false);
      assert.equal(
        debugCam
          .getTelemetry()
          .updateServiceHealth({wsConnected: false, frigateConnected: false, go2rtcConnected: false}),
        true
      );
      assert.equal(debugCam.hasServiceDisruption(), true);
      const downLines = debugCam.buildDebugHudLines(tClip1 + 11000);
      assert.ok(downLines[0].includes('WS:DN HB:OK FRG:DN RTC:DN'));
      assert.equal(downLines[0].length, activeLines[0].length);
      debugCam.getTelemetry().updateServiceHealth({wsConnected: true, frigateConnected: true, go2rtcConnected: true});
      assert.equal(debugCam.hasServiceDisruption(), false);

      const overlaidLive = renderLiveFrameWithCard(debugCam, liveFrame, tClip1 + 11000);
      assert.notEqual(overlaidLive, liveFrame, 'Debug HUD must composite onto live frames via scratch buffer');

      // Verify Debug HUD scales elapsed/remaining durations past 999s into minutes (m), hours (h),
      // days (d), weeks (w), and years (y) without shifting any column delimiter
      debugCam.markDownloadFinished(tClip1);
      debugCam.getSession().setMotionUntil(tClip1 + 1200000);
      const hud999s = debugCam.buildDebugHudLines(tClip1 + 999000);
      const hud20m = debugCam.buildDebugHudLines(tClip1 + 1200000 - 180000);
      const hud2h = debugCam.buildDebugHudLines(tClip1 + 7200000);
      const hud3d = debugCam.buildDebugHudLines(tClip1 + 259200000);
      const hud2w = debugCam.buildDebugHudLines(tClip1 + 1209600000);
      const hud1y = debugCam.buildDebugHudLines(tClip1 + 31536000000);
      assert.ok(hud999s[0].includes('+999s | DEC:'));
      assert.ok(hud20m[0].includes('+017m | DEC:'));
      assert.ok(hud2h[0].includes('+002h | DEC:'));
      assert.ok(hud3d[0].includes('+003d | DEC:'));
      assert.ok(hud2w[0].includes('+002w | DEC:'));
      assert.ok(hud1y[0].includes('+001y | DEC:'));
      assert.equal(hud20m[0].indexOf('| DEC:'), activeLines[0].indexOf('| DEC:'));
      assert.equal(hud2h[0].indexOf('| DEC:'), activeLines[0].indexOf('| DEC:'));
      assert.equal(hud3d[0].indexOf('| DEC:'), activeLines[0].indexOf('| DEC:'));
      assert.equal(hud2w[0].indexOf('| DEC:'), activeLines[0].indexOf('| DEC:'));
      assert.equal(hud1y[0].indexOf('| DEC:'), activeLines[0].indexOf('| DEC:'));

      // Verify getFrameMarker() returns FRAME_STAGE_MARKERS.SNAPSHOT ('S') while idle, and
      // shouldEnableRtspProperty recovers rtspStream=false on backfill RTSP cameras
      const rtspBackfillCam = new Camera({
        serial: 'T8161T6666666666',
        name: 'garage_rtsp_bf',
        mode: 'backfill',
      });
      assert.equal(rtspBackfillCam.shouldBackfillOnlyOnApiWake(), false);
      assert.equal(rtspBackfillCam.isViewerBlockedByBackfill(), false);
      assert.equal(rtspBackfillCam.isWaitingForSlotOrBackfill(tClip1), false);
      rtspBackfillCam.queueEventBackfill(tClip1, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 10,
        recordingActive: true,
      });
      assert.equal(rtspBackfillCam.shouldBackfillOnlyOnApiWake(), true);
      assert.equal(rtspBackfillCam.isViewerBlockedByBackfill(), true);
      assert.equal(rtspBackfillCam.isWaitingForSlotOrBackfill(tClip1), true);
      rtspBackfillCam.clearPendingBackfill();
      assert.equal(
        rtspBackfillCam.getFrameMarker(),
        FRAME_STAGE_MARKERS.SNAPSHOT,
        'Frame marker must be FRAME_STAGE_MARKERS.SNAPSHOT (S) while camera is idle'
      );
      assert.equal(
        rtspBackfillCam.shouldEnableRtspProperty(false),
        true,
        'RTSP-capable camera in backfill mode must re-enable rtspStream=true when ' +
          'eufy-security-ws reports rtspStream=false'
      );
      rtspBackfillCam.beginSession('rtsp', tClip1 + 12000, true);
      assert.equal(
        rtspBackfillCam.getSession().hasGotVideo(),
        false,
        'gotVideo remains false while waking before first video frame arrives'
      );
      rtspBackfillCam.markRtspFrameReceived(tClip1 + 13000);
      assert.equal(
        rtspBackfillCam.getFrameMarker(),
        FRAME_STAGE_MARKERS.LIVE,
        'Frame marker is FRAME_STAGE_MARKERS.LIVE (L) once RTSP video frame arrives'
      );

      // Doorbell (T8214) in backfill mode must never enable RTSP, must recover from unexpected
      // RTSP start during P2P wake, and must not be marked offline on watchdog timeout when
      // device telemetry/events arrived in session
      const doorbellBf = new Camera({
        serial: 'T8214T5555555555',
        name: 'doorbell_bf',
        mode: 'backfill',
      });
      assert.equal(doorbellBf.isDoorbell(), true);
      assert.equal(doorbellBf.isRtspCapable(), false);
      assert.equal(doorbellBf.shouldEnableRtspProperty(false), false);
      assert.equal(doorbellBf.shouldDisableRtspProperty(true), true);

      doorbellBf.beginSession('p2p', tClip1 + 14000, true);
      doorbellBf.getSession().markDeviceHeard();
      assert.deepEqual(doorbellBf.evaluateUnexpectedRtspStart(), {
        shouldStopRtsp: true,
        shouldDisableRtspProp: true,
        shouldRestartP2p: true,
      });
      doorbellBf.markUnexpectedRtspStarted();
      // Regression: subsequent 'rtsp livestream started' in the same session must be ignored to prevent restart loops
      assert.deepEqual(doorbellBf.evaluateUnexpectedRtspStart(), {
        shouldStopRtsp: false,
        shouldDisableRtspProp: false,
        shouldRestartP2p: false,
      });
      const termHeard = doorbellBf.terminateSession(tClip1 + 45000, 'camera stopped sending video after 3 retries', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      assert.equal(termHeard.hadUnexpectedRtsp, true);

      // Regression: spurious 'rtsp livestream started' after P2P video has already arrived
      // (gotVideo=true) must be ignored
      doorbellBf.beginSession('p2p', tClip1 + 46000, true);
      doorbellBf.markP2pVideoPacketReceived(tClip1 + 47000);
      assert.deepEqual(
        doorbellBf.evaluateUnexpectedRtspStart(),
        {
          shouldStopRtsp: false,
          shouldDisableRtspProp: false,
          shouldRestartP2p: false,
        },
        'Spurious rtsp livestream started on a doorbell already receiving P2P video must not ' +
          'stop RTSP or set rtspStream=false'
      );
      doorbellBf.endSession(tClip1 + 48000, {hadVideo: true, preemptedByViewer: false, closedMode: 'p2p'});
      assert.equal(
        doorbellBf.isDeviceOffline(),
        false,
        'Online camera that sent telemetry or stream events during session must not be marked ' +
          'offline on watchdog timeout'
      );

      // Unresponsive camera that sent zero events during session is still marked offline on watchdog timeout
      doorbellBf.beginSession('p2p', tClip1 + 50000, true);
      doorbellBf.terminateSession(tClip1 + 80000, 'camera stopped sending video after 3 retries', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      assert.equal(doorbellBf.isDeviceOffline(), true);
    }
  );
});

describe('Camera State Enums & Debug HUD Modules (src/domain/camera/)', () => {
  it('shares the session, Frigate event, and decoder state enums from camera/states.js', () => {
    // Verify: the finite-state enums and transition maps live in camera/states.js and camera.js re-exports the
    // canonical SESSION_STATES enum unchanged.
    const states = require('../../../../src/domain/camera/states');
    const stateExports = /** @type {Record<string, unknown>} */ (states);
    const cameraModule = require('../../../../src/domain/camera');
    for (const name of [
      'SESSION_STATES',
      'ALLOWED_SESSION_TRANSITIONS',
      'canTransitionSession',
      'FRIGATE_EVENT_STATES',
      'DECODER_STATES',
    ]) {
      assert.ok(stateExports[name], name + ' must be exported by camera/states.js');
    }
    assert.equal(cameraModule.SESSION_STATES, states.SESSION_STATES, 'SESSION_STATES must be re-exported unchanged');
    assert.ok(Object.isFrozen(states.FRIGATE_EVENT_STATES));
    assert.ok(Object.isFrozen(states.DECODER_STATES));
  });

  it('formats the four fixed-width debug HUD rows from a plain snapshot without touching the Camera', () => {
    // Verify: buildDebugHudLines remains a pure adapter over DebugHudBuilder, and Camera.buildDebugHudLines() returns
    // identical 110-character rows.
    const {DEBUG_HUD_ROW_CHARS, buildDebugHudLines} = require('../../../../src/domain/camera/debug-hud');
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

  it('builds exact 110-char spanned rows and enforces column invariants in HudRowBuilder', () => {
    // Verify: HudRowBuilder computes multi-column span widths automatically and rejects underflow, overflow, or
    // invalid span counts instead of drawing misaligned pipe separators.
    const {HUD_COL_WIDTHS, DEBUG_HUD_ROW_CHARS, HudRowBuilder} = require('../../../../src/domain/camera/debug-hud');

    assert.deepEqual(HUD_COL_WIDTHS, [13, 12, 10, 10, 9, 25, 13]);
    assert.equal(Object.isFrozen(HUD_COL_WIDTHS), true);

    const rowA = new HudRowBuilder()
      .splitCell('ST:IDLE -> LIVE', '+007s', 2)
      .cell('DEC:DECODE')
      .cell('BF:IDLE')
      .cell('FPS:15/15')
      .cell('WS:OK HB:OK FRG:OK RTC:OK')
      .cell('DROP:0 RST:0')
      .build();
    const rowB = new HudRowBuilder()
      .cell('LIGHT:ON')
      .cell('BAT:088% CHG')
      .cell('WIFI:4/4 -062dBm IDLE:0', 2)
      .cell('TMP:22C')
      .splitCell('TRIG:VERY_LONG_LEFT_PREFIX_TEXT', 'Q:03/12')
      .cell('SEEN:14:05')
      .build();

    assert.equal(rowA.length, DEBUG_HUD_ROW_CHARS);
    assert.equal(rowB.length, DEBUG_HUD_ROW_CHARS);
    assert.equal(rowA.indexOf('| DEC:'), rowB.indexOf('| WIFI:'));
    assert.equal(rowA.indexOf('| FPS:'), rowB.indexOf('| TMP:'));
    assert.equal(rowA.indexOf('| WS:'), rowB.indexOf('| TRIG:'));
    assert.equal(rowA.indexOf('| DROP:'), rowB.indexOf('| SEEN:'));
    assert.equal(rowB.includes('Q:03/12 | SEEN:'), true, 'splitCell must preserve right suffix when left overflows');

    const custom = new HudRowBuilder([6, 8, 10]).cell('AB', 2).cell('END').build();
    assert.equal(custom, 'AB                | END       ');
    assert.equal(custom.length, 6 + 3 + 8 + 3 + 10);

    assert.throws(() => new HudRowBuilder().cell('ONLY_ONE').build(), /consumed 1 of 7 columns/);
    assert.throws(() => new HudRowBuilder().cell('ALL', 7).cell('EXTRA'), /overflow/i);
    assert.throws(() => new HudRowBuilder().cell('BAD', 0), /span/i);
  });

  it('assembles independent domain slices and left-rail tags/badges in DebugHudBuilder', () => {
    // Verify: DebugHudBuilder pre-populates idle defaults, formats isolated slices without 50-key setup, and resolves
    // left-rail frame markers, mode tags, session counters, and stage badge colors.
    const {
      COLOR_GREEN,
      COLOR_BLUE,
      COLOR_YELLOW,
      COLOR_RED,
      COLOR_GREY,
      FRAME_STAGE_MARKERS,
    } = require('../../../../src/config');
    const {DEBUG_HUD_ROW_CHARS, DebugHudBuilder} = require('../../../../src/domain/camera/debug-hud');
    const now = 1_700_000_000_000;

    const idleHud = DebugHudBuilder.at(now).build();
    assert.equal(Object.isFrozen(idleHud), true);
    assert.equal(Object.isFrozen(idleHud.rail), true);
    assert.equal(Object.isFrozen(idleHud.rows), true);
    assert.deepEqual(idleHud.rail, {
      frameMarker: FRAME_STAGE_MARKERS.SNAPSHOT,
      statusKind: 'asleep',
      badgeRgb: COLOR_GREEN,
      modeTag: 'AUTO',
      sessionTag: '#00 ',
    });
    assert.equal(idleHud.rows.length, 4);
    for (const row of idleHud.rows) {
      assert.equal(row.length, DEBUG_HUD_ROW_CHARS);
    }
    assert.equal(idleHud.rows[0].includes('FPS:05/05'), true);

    // Hardware-only slice test requires zero unrelated session/backfill/event fields
    const hwOnly = new DebugHudBuilder(now)
      .withHardware({powerMode: 2, clipLength: 45, endEarly: false, quality: 7, rtspEnabled: true})
      .build();
    assert.equal(hwOnly.rows[1].includes('HW:M2/045s/EE:N/Q7/RTSP:Y'), true);
    assert.equal(hwOnly.rows[1].length, DEBUG_HUD_ROW_CHARS);

    // Mode tags and session counter clamping (#00..#99)
    assert.equal(DebugHudBuilder.at(now).withIdentity({mode: 'backfill', sessionId: 7}).build().rail.modeTag, 'BF  ');
    assert.equal(
      DebugHudBuilder.at(now).withIdentity({mode: 'backfill', sessionId: 7}).build().rail.sessionTag,
      '#07 '
    );
    assert.equal(
      DebugHudBuilder.at(now).withIdentity({mode: 'rtsp', directRtsp: true, sessionId: 142}).build().rail.modeTag,
      'DIR '
    );
    assert.equal(DebugHudBuilder.at(now).withIdentity({sessionId: 142}).build().rail.sessionTag, '#99 ');
    assert.equal(DebugHudBuilder.at(now).withIdentity({mode: 'custom'}).build().rail.modeTag, 'CUST');
    assert.equal(DebugHudBuilder.at(now).withIdentity({mode: 'p2p'}).build().rail.modeTag, 'P2P ');

    // Rail stage square colors & markers across waking, waiting, disconnected, FB, B, and L
    const wakingHud = DebugHudBuilder.at(now).withSession({active: true, activeMode: 'p2p', gotVideo: false}).build();
    assert.equal(wakingHud.rail.frameMarker, 'S');
    assert.deepEqual(wakingHud.rail.badgeRgb, COLOR_BLUE);

    const waitingHud = DebugHudBuilder.at(now).withLifecycle({waiting: true}).build();
    assert.equal(waitingHud.rail.frameMarker, 'S');
    assert.deepEqual(waitingHud.rail.badgeRgb, COLOR_YELLOW);

    const downHud = DebugHudBuilder.at(now).withServices({wsOk: false}).build();
    assert.equal(downHud.rail.frameMarker, 'S');
    assert.deepEqual(downHud.rail.badgeRgb, COLOR_GREY);

    const fbHud = DebugHudBuilder.at(now)
      .withLifecycle({streamingLive: true})
      .withSession({active: true, activeMode: 'download', gotVideo: true})
      .withBackfill({playedFrames: 1, decodedFrames: 30})
      .build();
    assert.equal(fbHud.rail.frameMarker, 'FB');
    assert.deepEqual(fbHud.rail.badgeRgb, [234, 179, 8]);

    const contHud = DebugHudBuilder.at(now).withBackfill({continuation: true, hasPending: true}).build();
    assert.equal(contHud.rail.frameMarker, 'B');
    assert.deepEqual(contHud.rail.badgeRgb, COLOR_RED);

    const liveHud = DebugHudBuilder.at(now)
      .withLifecycle({
        sessionState: 'STREAMING_LIVE',
        prevSessionState: 'WAKING_RTSP',
        sessionStateChangedAt: now - 12000,
        live: true,
        streamingLive: true,
        measuredFps: 14.6,
        liveQueueLength: 2,
        stoppingP2p: true,
      })
      .withSession({
        active: true,
        activeMode: 'rtsp',
        gotVideo: true,
        decoderState: 'DECODING',
        holdUntilMs: now + 25000,
        lastMotionAt: now - 8000,
        lastVideoAt: now - 400,
        droppedFrames: 3,
        restarts: 1,
        wakeInitiator: 'bridge-backfill',
      })
      .withTriggersAndViewers({wakingViewers: 1, viewers: 3, triggersActive: true})
      .withTelemetry({
        lightOn: true,
        battery: 24,
        charging: false,
        lowBattery: true,
        wifi: 3,
        rssi: -68,
        idleRssiChangeCount: 2,
        temp: -4,
        lastSeen: '21:15',
      })
      .withBackfill({
        state: 'DOWNLOADING',
        attempts: 3,
        waitSince: now - 9000,
        clipQueueLength: 2,
        downloadQueueLength: 5,
        playedFrames: 120,
        decodedFrames: 450,
        continuation: true,
      })
      .withFrigateEvent({state: 'COOLDOWN', until: now + 18000, lastCreatedId: '1700000000-abc123'})
      .build();

    assert.equal(liveHud.rail.frameMarker, 'L');
    assert.deepEqual(liveHud.rail.badgeRgb, COLOR_RED);
    assert.equal(liveHud.rows[0].includes('ST:WK_RTSP -> LIVE     +012s'), true);
    assert.equal(liveHud.rows[0].includes('DEC:DECODE | BF:PLAYING | FPS:15/15'), true);
    assert.equal(liveHud.rows[1].includes('BAT:024% LOW | WIFI:3/4 -068dBm IDLE:2 | TMP:-4C'), true);
    assert.equal(liveHud.rows[2].includes('SES:RTSP R:01 | HOLD:025s'), true);
    assert.equal(liveHud.rows[2].includes('VID:0.4s   | VW:1/3    | TRIG:ACTIVE 008s  Q:02/05 | STOP:P2P'), true);
    assert.equal(liveHud.rows[3].includes('EV:RECORD 018s/abc123'), true);
    assert.equal(liveHud.rows[3].includes('BFQ:009s TRY:3/10 Q:2   | CONT:Y    | CLIP:0120/0450f'), true);
    assert.equal(liveHud.rows[3].includes('INIT:backfill'), true);
  });

  it('encapsulates sub-model HUD slices via applyHud() without Camera field reach-through', () => {
    // Verify: SessionLifecycle, StreamSession, ViewerSet, Telemetry, BackfillState, and FrigateEventFiling each
    // populate their own DebugHudBuilder slice and match Camera.buildDebugHud().
    const {DebugHudBuilder} = require('../../../../src/domain/camera/debug-hud');
    const {SessionLifecycle} = require('../../../../src/domain/camera/session-lifecycle');
    const {StreamSession} = require('../../../../src/domain/camera/stream-session');
    const {ViewerSet} = require('../../../../src/domain/camera/viewer-set');
    const {Telemetry} = require('../../../../src/domain/telemetry');
    const {BackfillState} = require('../../../../src/domain/camera/backfill-state');
    const {FrigateEventFiling} = require('../../../../src/domain/camera/frigate-event-filing');

    const now = 5_000_000;
    const lifecycle = new SessionLifecycle(3000, {createdAt: now - 4000});
    lifecycle.transitionTo(SESSION_STATES.WAKING_P2P, now - 2000, 'wake');
    const session = new StreamSession({
      directRtsp: false,
      timers: {holdMs: 30000, maxMs: 180000, viewMaxMs: 300000},
    });
    session.begin('p2p', now - 2000, true);
    session.motionUntil = now + 28000;
    session.initiator = 'api-wake';
    const viewers = new ViewerSet();
    viewers.register('c1');
    viewers.setWaking('c1', true);
    viewers.prune(new Set(['c1']), 2);
    const telemetry = new Telemetry({serial: 'T8161T0000000088'}, '08:30');
    telemetry.applyProperties({battery: 76, chargingStatus: 4, wifiRssi: -63, batteryTemperature: 19, light: true});
    const backfill = new BackfillState({
      name: 'patio',
      priority: 10,
      holdMs: 30000,
      alwaysBackfill: true,
      backfillDownloads: true,
    });
    const eventFiling = new FrigateEventFiling();
    eventFiling.request({label: 'person', personName: 'Alice', now, shouldExtend: () => false});
    eventFiling.complete(now, 30);
    eventFiling.recordCreatedId('evt-998877');

    const hudBuilder = DebugHudBuilder.at(now).withIdentity({mode: 'backfill'});
    lifecycle.applyHud(hudBuilder);
    session.applyHud(hudBuilder);
    viewers.applyHud(hudBuilder, true);
    telemetry.applyHud(hudBuilder, {rtspEnabled: true, idleRssiChangeCount: 1});
    backfill.applyHud(hudBuilder);
    eventFiling.applyHud(hudBuilder);
    const composed = hudBuilder.build();

    assert.equal(composed.rail.modeTag, 'BF  ');
    assert.equal(composed.rail.sessionTag, '#01 ');
    assert.equal(composed.rail.frameMarker, 'S');
    assert.equal(composed.rows[0].includes('ST:IDLE -> WK_P2P      +002s'), true);
    assert.equal(composed.rows[1].includes('LIGHT:ON      | BAT:076% CHG | WIFI:4/4 -063dBm IDLE:1'), true);
    assert.equal(composed.rows[2].includes('SES:P2P  R:00 | HOLD:028s'), true);
    assert.equal(composed.rows[2].includes('VW:1/2'), true);
    assert.equal(composed.rows[3].includes('EV:RECORD 030s/998877'), true);
    assert.equal(composed.rows[3].includes('INIT:api-wake'), true);

    const cam = new Camera({serial: 'T8161T0000000089', name: 'patio_cam', mode: 'p2p', card_theme: 'hud'});
    const camHud = cam.buildDebugHud(now);
    assert.equal(camHud.rail.modeTag, 'P2P ');
    assert.deepEqual(camHud.rows, cam.buildDebugHudLines(now));
  });

  it('slims HUD allocations via DebugHudBuilder.reset(), scalar slices, and string mono text', (t) => {
    // Verify: DebugHudBuilder.reset(now) restores clean idle defaults, Camera.buildDebugHud(now) avoids
    // intermediate HudRowBuilder and .with*({...}) option-bag churn, and drawMonospaceText accepts plain strings
    // with byte-identical rendering to legacy {text, syntaxHighlight} options.
    const {HudRowBuilder, DebugHudBuilder} = require('../../../../src/domain/camera/debug-hud');
    const {drawMonospaceText} = require('../../../../src/overlay/yuv-canvas');
    const now = 9_000_000;

    const reusable = DebugHudBuilder.at(now)
      .withIdentity({mode: 'backfill', sessionId: 12, frameMarker: 'B', statusTitle: 'Backfill'})
      .withLifecycle({sessionState: 'PLAYING_BACKFILL', prevSessionState: 'HANDSHAKING_BACKFILL', live: true})
      .withSession({active: true, activeMode: 'download', gotVideo: true, restarts: 4, droppedFrames: 2})
      .withServices({wsOk: false, frigateOk: false})
      .withTelemetry({lightOn: true, battery: 19, lowBattery: true, wifi: 1, rssi: -88, temp: 41, lastSeen: '23:59'})
      .withHardware({powerMode: 2, clipLength: 45, endEarly: false, quality: 10, rtspEnabled: true})
      .withBackfill({state: 'DOWNLOADING', attempts: 4, playedFrames: 50, decodedFrames: 120, continuation: true})
      .withFrigateEvent({state: 'COOLDOWN', until: now + 20_000, lastCreatedId: 'evt-reset1'});
    assert.equal(reusable.build().rail.frameMarker, 'B');

    const resetBuilt = reusable.reset(now + 5_000).build();
    assert.deepEqual(resetBuilt, DebugHudBuilder.at(now + 5_000).build());
    assert.equal(Object.isFrozen(resetBuilt), true);
    assert.equal(Object.isFrozen(resetBuilt.rail), true);
    assert.equal(Object.isFrozen(resetBuilt.rows), true);

    const hudCam = new Camera({serial: 'T8161T0000000091', name: 'slim_hud_cam', mode: 'rtsp', card_theme: 'hud'});
    hudCam.applyTelemetryProperties({state: 1, battery: 82, wifiRssi: -64, batteryTemperature: 21}, false, now);
    const rowBuilderSpy = t.mock.method(HudRowBuilder.prototype, 'build');
    const withSessionSpy = t.mock.method(DebugHudBuilder.prototype, 'withSession');
    const builtA = hudCam.buildDebugHud(now);
    const builtB = hudCam.buildDebugHud(now + 1000);
    assert.equal(rowBuilderSpy.mock.callCount(), 0, 'Hot-path Camera.buildDebugHud must skip HudRowBuilder instances');
    assert.equal(withSessionSpy.mock.callCount(), 0, 'Hot-path applyHud() must avoid .withSession({...}) option bags');
    assert.equal(builtA.rows.length, 4);
    assert.equal(builtB.rows[0].length, 110);

    const canvasLegacy = Buffer.alloc(FRAME, 0x22);
    const canvasDirect = Buffer.alloc(FRAME, 0x22);
    const sampleRow = builtA.rows[0];
    drawMonospaceText(canvasLegacy, {x: 52, y: 24}, {text: sampleRow, syntaxHighlight: true});
    drawMonospaceText(canvasDirect, {x: 52, y: 24, syntaxHighlight: true}, sampleRow);
    assert.equal(canvasDirect.equals(canvasLegacy), true, 'Direct string drawMonospaceText must be byte-identical');
  });
});
