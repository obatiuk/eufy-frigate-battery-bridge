/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the StreamSession domain model (src/domain/camera/stream-session.js): active stream session state,
 * duration cap math, direct RTSP probe rules, RTSP/P2P health watchdogs, and composed HoldWindow / DecoderLink.
 */
'use strict';

const {describe, it, mock, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  StreamSession,
  SessionAttempt,
  RTSP_REWAKE_FAST_RETRY_MS,
} = require('../../../../src/domain/camera/stream-session');
const {Camera} = require('../../../../src/domain/camera');

afterEach(() => {
  mock.timers.reset();
});

/**
 * Builds a StreamSession with default test timers.
 *
 * @param {{
 *   directRtsp?: boolean,
 *   timers?: Partial<ConstructorParameters<typeof StreamSession>[0]['timers']>,
 *   onDecoderTransition?: (prev: string, next: string, reason: string) => void,
 *   onDecoderRefused?: (prev: string, next: string, reason: string) => void,
 * }} [overrides] - Optional constructor overrides.
 * @returns {StreamSession}
 */
function makeSession(overrides = {}) {
  return new StreamSession({
    directRtsp: Boolean(overrides.directRtsp),
    timers: {
      holdMs: 30000,
      lowBatHoldMs: 15000,
      maxMs: 900000,
      viewMaxMs: 300000,
      lingerMs: 15000,
      earlySleepMs: 20000,
      letEufyDecideEnd: false,
      ...(overrides.timers || {}),
    },
    onDecoderTransition: overrides.onDecoderTransition,
    onDecoderRefused: overrides.onDecoderRefused,
  });
}

describe('StreamSession lifecycle and P2P/RTSP state', () => {
  it('initializes idle fields, increments id on begin and end, and tracks slot occupancy', () => {
    // Verify: begin() and end() advance monotonic session id, reset per-session counters, and release P2P channel on
    // completed download transfer.
    const s = makeSession();
    assert.equal(s.id, 0);
    assert.equal(s.active, false);
    assert.equal(s.usesP2pSlot(), false);

    const nextState = s.begin('p2p', 1000, false);
    assert.equal(nextState, 'waking_p2p');
    assert.equal(s.id, 1);
    assert.equal(s.active, true);
    assert.equal(s.mode, 'p2p');
    assert.equal(s.p2pReady, false);
    assert.equal(s.startedAt, 1000);
    assert.equal(s.lastStartAt, 1000);
    assert.equal(s.isCurrent(1, 'p2p'), true);
    assert.equal(s.isCurrent(1, 'rtsp'), false);
    assert.equal(s.isActiveLive(), true);
    assert.equal(s.usesP2pSlot(), true);
    assert.equal(s.isOccupyingP2pChannel(false), true);

    s.markDeviceHeard();
    assert.equal(s.heardFromDevice, true);

    const p2pPacket = s.markP2pVideoPacketReceived(2500);
    assert.deepEqual(p2pPacket, {isFirstVideo: true, elapsedSec: '1.5'});
    assert.equal(s.gotVideo, true);
    assert.equal(s.firstVideoAt, 2500);
    assert.deepEqual(s.markP2pVideoPacketReceived(2600), {isFirstVideo: false, elapsedSec: '0.0'});

    s.end(4000, true);
    assert.equal(s.id, 2);
    assert.equal(s.active, false);
    assert.equal(s.mode, '');
    assert.equal(s.lastStoppedAt, 4000);
    assert.equal(s.heardFromDevice, false);
    assert.equal(s.gotVideo, true, 'gotVideo stays true after a session that had video for recent snapshot checks');

    assert.equal(s.begin('download', 5000, true), 'handshaking_backfill');
    assert.equal(s.isBackfillPlayback(), true);
    assert.equal(s.isActiveLive(), false);
    assert.equal(s.isOccupyingP2pChannel(false), true);
    assert.equal(s.isOccupyingP2pChannel(true), false);

    s.end(6000, false);
    assert.equal(s.gotVideo, false, 'ending with hadVideo=false clears gotVideo');
  });

  it('captures frozen SessionAttempt tokens that invalidate on session end, mode change, or restart', () => {
    // Verify: SessionAttempt exposes {id, mode, stationSerial, isCurrent()} and reflects live session currency.
    const cam = new Camera({
      serial: 'SN0000000802',
      name: 'attempt_cam',
      mode: 'rtsp',
      station_serial: 'SN0000000800',
    });
    const idleAttempt = cam.captureSessionAttempt('rtsp');
    assert.equal(idleAttempt instanceof SessionAttempt, true);
    assert.equal(Object.isFrozen(idleAttempt), true);
    assert.equal(idleAttempt.isCurrent(), false);

    cam.beginSession('rtsp', 1000, true);
    const rtspAttempt = cam.captureSessionAttempt('rtsp');
    const wrongModeAttempt = cam.captureSessionAttempt('p2p');
    const anyModeAttempt = cam.captureSessionAttempt();

    assert.equal(rtspAttempt.id, cam.getSession().getId());
    assert.equal(rtspAttempt.mode, 'rtsp');
    assert.equal(rtspAttempt.stationSerial, 'SN0000000800');
    assert.equal(rtspAttempt.isCurrent(), true);
    assert.equal(wrongModeAttempt.isCurrent(), false);
    assert.equal(anyModeAttempt.isCurrent(), true);

    cam.endSession(2000, {hadVideo: false, closedMode: 'rtsp'});
    assert.equal(rtspAttempt.isCurrent(), false);
    assert.equal(anyModeAttempt.isCurrent(), false);

    cam.beginSession('rtsp', 3000, true);
    assert.equal(rtspAttempt.isCurrent(), false);
  });

  it('tracks P2P start attempts, failed start backoff, and RTSP re-wake transitions', () => {
    // Verify: P2P start locking, backoff, RTSP attempt dedup, re-wake minimum hold, and retry timer cleanup work.
    mock.timers.enable({apis: ['setTimeout']});
    const s = makeSession();
    s.begin('p2p', 1000, false);
    assert.equal(s.canBeginP2pStart(), true);
    const sid = s.beginP2pStartAttempt();
    assert.equal(sid, 1);
    assert.equal(s.canBeginP2pStart(), false);
    s.applyFailedStartBackoff(sid, 3000, 5000);
    assert.equal(s.lastStartAt, -2000);
    s.markP2pStreamReady(3500, true);
    assert.equal(s.canIngestP2pPacket(), true);
    assert.equal(s.lastStartAt, 3500);
    s.markP2pStreamNotReady();
    assert.equal(s.canIngestP2pPacket(), false);
    s.finishP2pStartAttempt(sid);
    assert.equal(s.starting, false);

    assert.equal(s.begin('rtsp', 10000, true), 'waking_rtsp');
    assert.equal(s.isActiveRtsp(), true);
    assert.equal(s.markRtspAttemptStart(10500), 2);
    assert.equal(s.hasRecentRtspStartAttempt(11500, 2000), true);
    assert.equal(s.hasRecentRtspStartAttempt(13000, 2000), false);
    assert.equal(s.resetStalledRtspWake(25000, 10000), true);
    assert.equal(s.startedAt, 25000);

    const firstRtsp = s.markRtspFrameReceived(26200);
    assert.deepEqual(firstRtsp, {isFirstVideo: true, isRewakeResume: false, elapsedSec: '1.2'});
    assert.equal(s.isEstablishedRtsp(), true);

    s.getHold().setMotionUntil(29000);
    const {remainingSecs: remSecs} = s.prepareRtspRewake(27000, {
      minHoldMs: 10000,
      canExtendHold: false,
      baseHoldMs: 30000,
    });
    assert.equal(remSecs, 10);
    assert.equal(s.rtspRewaking, true);
    assert.equal(s.isEstablishedRtsp(), false);
    assert.deepEqual(s.markRtspFrameReceived(28400), {isFirstVideo: false, isRewakeResume: true, elapsedSec: '1.4'});

    let retried = 0;
    s.scheduleRtspDecoderRetry(750, () => retried++);
    mock.timers.tick(750);
    assert.equal(retried, 1);
  });

  it('evaluates RTSP and P2P watchdog retries, handshakes, and timeouts', () => {
    // Verify: evaluateRtspHealth honors decoder handshake windows, retries up to maxRetries, and times out cleanly;
    // evaluateP2pHealth distinguishes viewer linger expiry from stalled stream retries and timeout.
    const s = makeSession();
    s.begin('rtsp', 1000, true);
    s.getDecoder().attach({}, 10500, false);
    assert.equal(s.evaluateRtspHealth(11500).action, 'none', 'active RTSP handshake suppresses wake retry');

    s.getDecoder().attach({}, 1000, false);
    const retry1 = s.evaluateRtspHealth(12000);
    assert.equal(retry1.action, 'retry');
    assert.equal(retry1.killStalledDec, true);
    assert.equal(s.restarts, 1);

    s.restarts = 5;
    s.getHold().setMotionUntil(40000);
    const timeout = s.evaluateRtspHealth(30000);
    assert.equal(timeout.action, 'timeout');
    assert.equal(s.getHold().getMotionUntil(), 0);

    s.begin('p2p', 50000, true);
    s.getHold().setMotionUntil(80000);
    const p2pRetry = s.evaluateP2pHealth(56000, {hasWakingViewer: false, isPiggybackedExternal: false});
    assert.equal(p2pRetry.action, 'retry');
    assert.equal(s.restarts, 1);

    s.gotVideo = true;
    s.getHold().setMotionUntil(0);
    const p2pExpired = s.evaluateP2pHealth(65000, {hasWakingViewer: false, isPiggybackedExternal: false});
    assert.equal(p2pExpired.action, 'expired');
  });
});

describe('StreamSession composed HoldWindow and duration caps', () => {
  it('composes HoldWindow once and enforces max_secs, view_max_secs, early sleep, and external wake adoption', () => {
    // Verify: StreamSession composes HoldWindow via getHold() and enforces expireMaxDurationHold,
    // getViewMaxDurationReason, markEarlySleep, prepareExternalWake, and motion/viewer predicates.
    const s = makeSession({timers: {holdMs: 30000, maxMs: 120000, viewMaxMs: 60000, letEufyDecideEnd: true}});
    const hold = s.getHold();
    assert.equal(s.getHold(), hold, 'HoldWindow is composed once per StreamSession');

    s.prepareExternalWake(500, {
      reason: 'external RTSP wake',
      initiator: 'eufy-ws',
      eventHoldMs: 15000,
      baseHoldMs: 30000,
    });
    assert.equal(hold.getLastMotionAt(), 500);
    assert.equal(hold.getMotionUntil(), 15500);
    assert.equal(hold.getViewSince(), 500);
    assert.equal(hold.getViewUntil(), 30500);

    s.begin('rtsp', 1000, true);
    assert.equal(s.isInMotion(10000), true);
    assert.equal(s.isActivelyViewing(10000), true);
    assert.equal(s.isMotionOnlyActive(10000), false);
    hold.clearViewerHold();
    assert.equal(s.isMotionOnlyActive(10000), true);

    assert.equal(s.markEarlySleep(8500), 8);
    assert.equal(hold.getMotionUntil(), 8500);
    assert.equal(s.hasExpiredLiveHold(8500), true);

    hold.setMotionUntil(200000);
    assert.equal(s.expireMaxDurationHold(120999), '');
    assert.equal(s.expireMaxDurationHold(121000), 'reached max_secs limit (2m)');
    assert.equal(hold.getMotionUntil(), 0);

    hold.setViewUntil(200000);
    assert.equal(s.getViewMaxDurationReason(60999), '');
    assert.equal(s.getViewMaxDurationReason(61000), 'reached view_max_secs limit (1m)');
  });
});

describe('StreamSession direct rtsp_url probe rules', () => {
  it('runs passive probes, classifies 404 vs network failures, and bypasses session timeouts', () => {
    // Verify: directRtsp cameras identify passive probes, classify 404 Not Found as reachable standby, and never
    // expire holds or max durations.
    const s = makeSession({directRtsp: true});
    assert.equal(s.shouldStartRtspDirect(1000, true, 5000), false);
    assert.equal(s.shouldStartRtspDirect(6000, true, 5000), true);

    s.markRtspDirectProbeMeta();
    s.begin('rtsp', 6000, true);
    s.getHold().extendMotionUntil(36000);
    assert.equal(s.isPassiveRtspDirectProbe(), true);
    assert.equal(s.hasExpiredLiveHold(999999), false);
    assert.equal(s.hasReachedMaxDuration(999999), false);
    assert.equal(s.hasReachedViewMaxDuration(999999), false);

    assert.equal(StreamSession.isStandby404('Server returned 404 Not Found'), true);
    assert.equal(StreamSession.isStandby404('Connection refused'), false);

    const standbyDrop = s.evaluateRtspDirectDrop(1, 'Server returned 404 Not Found', () => ({
      isReachableStandby: true,
      disruptionChanged: true,
    }));
    assert.equal(standbyDrop.stopInitiator, 'rtsp-direct-probe');
    assert.equal(standbyDrop.isReachableStandby, true);
    assert.match(standbyDrop.statusLog, /Asleep$/);

    const netDrop = s.evaluateRtspDirectDrop(1, 'Connection refused', () => ({
      isReachableStandby: false,
      disruptionChanged: true,
    }));
    assert.equal(netDrop.isReachableStandby, false);
    assert.match(netDrop.statusLog, /Disconnected$/);

    s.gotVideo = true;
    const endedDrop = s.evaluateRtspDirectDrop(0, 'EOF', () => ({
      isReachableStandby: false,
      disruptionChanged: false,
    }));
    assert.equal(endedDrop.stopInitiator, 'rtsp-direct-end');
    assert.equal(endedDrop.isReachableStandby, true);
  });

  it('requires continuous frames for sustained video and separates active freshness from drop history', () => {
    // Verify: 1-frame stalls and >5s freezes do not satisfy sustained video; active stability checks require fresh
    // frames while drop evaluation retains long-lived sustained video history across a late mid-stream stall.
    const s = makeSession({directRtsp: true});
    const t0 = 10_000;
    s.begin('rtsp', t0, true);

    // 1. Single decoded frame followed by 10.5s / 15.5s stall must never count as sustained video.
    s.markRtspFrameReceived(t0 + 500);
    assert.equal(s.hasSustainedVideo(), false);
    assert.equal(s.hasActiveSustainedVideo(t0 + 11_000), false);
    assert.equal(s.evaluateRtspHealth(t0 + 16_000).action, 'dropped');
    assert.equal(s.hasSustainedVideo(), false);
    assert.equal(s.hasActiveSustainedVideo(t0 + 16_000), false);

    // 2. Two frames separated by a >5s freeze (10.5s apart) must reset the continuous run, not satisfy >=10s.
    s.end(t0 + 16_000, true);
    s.begin('rtsp', t0 + 20_000, true);
    s.markRtspFrameReceived(t0 + 20_500);
    s.markRtspFrameReceived(t0 + 31_000);
    assert.equal(s.hasSustainedVideo(), false);
    assert.equal(s.hasActiveSustainedVideo(t0 + 31_000), false);

    // 3. Continuous multi-frame delivery across >=10s satisfies both sustained and active checks.
    s.end(t0 + 32_000, true);
    const t1 = 100_000;
    s.begin('rtsp', t1, true);
    for (let elapsed = 0; elapsed <= 8000; elapsed += 2000) {
      s.markRtspFrameReceived(t1 + elapsed);
    }
    assert.equal(s.hasSustainedVideo(), false);
    assert.equal(s.hasActiveSustainedVideo(t1 + 8000), false);

    s.markRtspFrameReceived(t1 + 10_000);
    assert.equal(s.hasSustainedVideo(), true);
    assert.equal(s.hasActiveSustainedVideo(t1 + 10_000), true);
    assert.equal(s.hasActiveSustainedVideo(t1 + 14_500), true);

    // 4. Once frames stall >5s, active stability turns false while session history keeps hasSustainedVideo() true.
    assert.equal(s.hasActiveSustainedVideo(t1 + 15_500), false);
    assert.equal(s.evaluateRtspHealth(t1 + 25_500).action, 'dropped');
    assert.equal(s.hasSustainedVideo(), true);
    assert.equal(s.hasActiveSustainedVideo(t1 + 25_500), false);

    // 5. Starting a new session resets sustained-video tracking so a fresh 1-frame stall starts from 0.
    s.end(t1 + 25_500, true);
    s.begin('rtsp', t1 + 30_000, true);
    s.markRtspFrameReceived(t1 + 30_500);
    assert.equal(s.hasSustainedVideo(), false);
    assert.equal(s.hasActiveSustainedVideo(t1 + 41_000), false);
  });
});

describe('StreamSession composed DecoderLink and RTSP re-wake policies', () => {
  it('exposes composed DecoderLink via getDecoder() and coordinates stream format and session teardown', () => {
    // Verify: StreamSession composes DecoderLink once, delegates hasDecoderProcess(), tracks resolution/codec shifts
    // while attached, clears format and firstFrameAt on detach(), and resets decoder state on end().
    /** @type {string[]} */
    const transitions = [];
    const s = makeSession({
      onDecoderTransition: (prev, next, reason) => transitions.push(prev + '->' + next + ':' + reason),
    });
    const decoder = s.getDecoder();
    assert.equal(s.getDecoder(), decoder, 'DecoderLink is composed once per StreamSession');
    assert.equal(s.hasDecoderProcess(), false);

    s.begin('p2p', 1000, true);
    const dec = {pid: 201};
    decoder.attach(dec, 1100, false);
    assert.equal(s.hasDecoderProcess(), true);
    s.markFirstDecodedFrame(1200, false);
    assert.equal(s.getFirstFrameAt(), 1200);

    s.updateStreamFormat('h264', 1920, 1080);
    assert.equal(s.hasResolutionChanged(2560, 1440), true);
    assert.equal(s.hasCodecChanged('hevc'), true);
    assert.equal(s.hasCodecChanged('h264'), false);

    assert.equal(decoder.detach(), dec);
    assert.equal(s.hasDecoderProcess(), false);
    assert.equal(s.getFirstFrameAt(), 0);
    assert.equal(s.getVideoCodec(), '');
    assert.equal(s.hasCodecChanged('hevc'), false);

    decoder.attach(dec, 2000, false);
    decoder.getSpawnState().p2pSessionId = s.getId();
    decoder.getSpawnState().p2pFailures = 2;
    decoder.getSpawnState().p2pRetryAfterAt = 9000;
    s.end(3000, false);
    assert.equal(decoder.getState(), 'detached');
    assert.equal(decoder.isP2pSpawnBackedOff(4000), false);
    assert.deepEqual(transitions, [
      'detached->handshaking:decoder attached',
      'handshaking->detached:decoder detached',
      'detached->handshaking:decoder attached',
      'handshaking->detached:session ended',
    ]);
  });

  it('shortens RTSP re-wake Retry 1 to 3000ms at >=3 pre-video handshake failures and latches no-audio URLs', () => {
    // Verify: rewakeHandshakeFailures increments only on non-zero pre-video RTSP exits during rtspRewaking, shortens
    // Retry 1 to RTSP_REWAKE_FAST_RETRY_MS (3000ms) at >=3 (keeping <=2 and cold wakes at 10000ms), resets across
    // lifecycle boundaries, and hasRtspAudioForUrl/markRtspAudioAbsent latches per normalized URL.
    assert.equal(RTSP_REWAKE_FAST_RETRY_MS, 3000);
    const s = makeSession();

    // Cold wake: >=3 handshake exits must NOT trigger fast 3s retry
    s.begin('rtsp', 1000, true);
    assert.equal(s.recordRtspRewakeHandshakeFailure(1), 0, 'Cold wake must not increment rewakeHandshakeFailures');
    assert.equal(s.evaluateRtspHealth(4500).action, 'none');
    assert.equal(s.evaluateRtspHealth(11500).action, 'retry');

    // Establish live RTSP video, then enter mid-session re-wake
    s.markRtspFrameReceived(12000);
    s.getHold().setMotionUntil(45000);
    s.prepareRtspRewake(15000, {baseHoldMs: 30000, canExtendHold: false});
    assert.equal(s.rewakeHandshakeFailures, 0);

    // <= 2 non-zero exits (and code 0 / null) stay at 10000ms
    assert.equal(s.recordRtspRewakeHandshakeFailure(0), 0);
    assert.equal(s.recordRtspRewakeHandshakeFailure(null), 0);
    assert.equal(s.recordRtspRewakeHandshakeFailure(1), 1);
    assert.equal(s.recordRtspRewakeHandshakeFailure(183), 2);
    assert.equal(s.evaluateRtspHealth(18500).action, 'none', '<= 2 re-wake failures must keep 10000ms Retry 1');

    // 3rd non-zero exit unlocks 3000ms fast Retry 1, and resets counter so Retry 2 stays 10000ms
    assert.equal(s.recordRtspRewakeHandshakeFailure(1), 3);
    const fastRetry1 = s.evaluateRtspHealth(18500);
    assert.equal(fastRetry1.action, 'retry');
    assert.match(fastRetry1.logMsg, /after 3\.0s \(retry=1\/5\)/);
    assert.equal(s.rewakeHandshakeFailures, 0, 'Retry 1 must reset rewakeHandshakeFailures');

    s.recordRtspRewakeHandshakeFailure(1);
    s.recordRtspRewakeHandshakeFailure(1);
    s.recordRtspRewakeHandshakeFailure(1);
    assert.equal(s.evaluateRtspHealth(22000).action, 'none', 'Retry 2+ must keep 10000ms interval');
    assert.equal(s.evaluateRtspHealth(29000).action, 'retry');

    // Resets on prepareRtspRewake, markRtspFrameReceived, begin, and end
    s.recordRtspRewakeHandshakeFailure(1);
    s.prepareRtspRewake(30000, {baseHoldMs: 30000, canExtendHold: false});
    assert.equal(s.rewakeHandshakeFailures, 0);
    s.recordRtspRewakeHandshakeFailure(1);
    s.markRtspFrameReceived(31000);
    assert.equal(s.rewakeHandshakeFailures, 0);
    s.prepareRtspRewake(32000, {baseHoldMs: 30000, canExtendHold: false});
    s.recordRtspRewakeHandshakeFailure(1);
    s.end(33000, true);
    assert.equal(s.rewakeHandshakeFailures, 0);
    s.begin('rtsp', 35000, true);
    assert.equal(s.rewakeHandshakeFailures, 0);

    // Per-URL noAudioRtspUrl latch
    assert.equal(s.hasRtspAudioForUrl('rtsp://192.0.2.10:554/live0', true), true);
    assert.equal(s.hasRtspAudioForUrl('rtsp://192.0.2.10:554/live0', false), false);
    assert.equal(s.markRtspAudioAbsent(''), false);
    assert.equal(s.markRtspAudioAbsent('rtsp://192.0.2.10:554/live0#backchannel=0'), true);
    assert.equal(s.hasRtspAudioForUrl('rtsp://192.0.2.10:554/live0', true), false);
    assert.equal(s.hasRtspAudioForUrl('rtsp://192.0.2.10:554/live1', true), true);
    s.end(36000, false);
    s.begin('rtsp', 37000, true);
    assert.equal(
      s.hasRtspAudioForUrl('rtsp://192.0.2.10:554/live0', true),
      false,
      'Video-only RTSP URL latch persists across sleep/wake for the same URL'
    );
  });

  it('tracks api-wake motion hold across cold wakes, motion clears, view holds, and session end', () => {
    // Verify: applyMotionHold tracks apiWakeHoldUntil/apiWakeTriggeredAt only for initiator="api-wake", survives
    // begin() on cold wakes, resets in end(), is not set by applyViewHold, and respects post-wake motionClearedAt.
    const s = makeSession({timers: {holdMs: 20000, maxMs: 120000, viewMaxMs: 60000, letEufyDecideEnd: true}});
    const hold = s.getHold();
    const t0 = 500_000;

    // 1. Cold api-wake calls applyMotionHold BEFORE begin() -> begin() must preserve apiWakeHoldUntil
    hold.applyMotionHold(t0, {
      reason: 'Motion Sensor (on)',
      ms: 60_000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 0,
      midStreamGraceMs: 3000,
      minExtendMs: 5000,
      debounceMs: 3000,
      companionBurstMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 250,
    });
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 1000), false, 'Inactive session must return false');

    s.begin('rtsp', t0, true);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 1000), true, 'Cold api-wake hold survives begin()');
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 59_999), true);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 60_000), false, 'Expires once now reaches apiWakeHoldUntil');

    // 2. prepareRtspRewake bumping motionUntil past apiWakeHoldUntil must not extend apiWakeHoldUntil
    s.prepareRtspRewake(t0 + 55_000, {minHoldMs: 20_000, canExtendHold: false, baseHoldMs: 20_000});
    assert.equal(hold.getMotionUntil(), t0 + 75_000);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 58_000), true);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 61_000), false);

    // 3. Eufy motion clear AFTER apiWakeTriggeredAt cancels api-wake motion hold; a newer api-wake restores it
    s.gotVideo = true;
    s.firstVideoAt = t0 + 1000;
    hold.shortenHoldOnMotionClear(t0 + 15_000, 5000, 10_000);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 16_000), false, 'motionClearedAt > apiWakeTriggeredAt clears hold');

    hold.applyMotionHold(t0 + 17_000, {
      reason: 'Door Sensor (on)',
      ms: 60_000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 3000,
      minExtendMs: 5000,
      debounceMs: 3000,
      companionBurstMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 250,
    });
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 37_000), true, 'Post-clear api-wake restores active hold');

    // 4. end() resets apiWakeHoldUntil and apiWakeTriggeredAt so next eufy-event session returns false
    s.end(t0 + 40_000, true);
    hold.applyMotionHold(t0 + 45_000, {
      reason: 'motion detected',
      ms: 20_000,
      initiator: 'eufy-event',
      evPriority: 10,
      prevPriority: 0,
      midStreamGraceMs: 3000,
      minExtendMs: 5000,
      debounceMs: 3000,
      companionBurstMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 10,
    });
    s.begin('rtsp', t0 + 45_000, true);
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 46_000), false);

    // 5. applyViewHold (create_event: false) never sets apiWakeHoldUntil/apiWakeTriggeredAt
    hold.applyViewHold(t0 + 47_000, {
      reason: 'api-view-only',
      ms: 60_000,
      initiator: 'api-wake',
      midStreamGraceMs: 3000,
      minExtendMs: 5000,
      debounceMs: 3000,
      lastApiLogAt: 0,
    });
    assert.equal(s.hasActiveApiWakeMotionHold(t0 + 48_000), false);
  });

  it('tracks monotonic rewakeCount, conditional SLEEP rewakes field, and rapid RTSP drop detection', () => {
    // Verify: rewakeCount increments on prepareRtspRewake, survives markRtspFrameReceived, resets in begin/end,
    // appends ", rewakes=N" to formatSleepLog only when N > 0, and isRapidRtspDrop uses the 5000ms threshold.
    const s = makeSession();
    const t0 = 600_000;

    assert.equal(s.getRewakeCount(), 0);
    assert.equal(s.isRapidRtspDrop(t0 + 1000), false, 'Idle session must not report rapid drop');

    s.begin('rtsp', t0, true);
    assert.equal(s.getRewakeCount(), 0);
    assert.equal(s.isRapidRtspDrop(t0 + 4999), true, 'Pre-video drop <5s from startedAt is rapid');
    assert.equal(s.isRapidRtspDrop(t0 + 5000), false, 'Exact 5000ms boundary is not rapid');

    // Without re-wakes, SLEEP log omits rewakes=
    const noRewakeSleep = s.formatSleepLog({
      initiator: 'bridge-timer',
      why: 'hold expired',
      effectiveNow: t0 + 20_000,
      hadVideo: true,
      backfillSummary: '',
    });
    assert.equal(noRewakeSleep.includes('rewakes='), false);

    // First video updates reference timestamp for rapid-drop checks
    s.markRtspFrameReceived(t0 + 2000);
    assert.equal(s.isRapidRtspDrop(t0 + 6999), true, '<5s from firstVideoAt is rapid');
    assert.equal(s.isRapidRtspDrop(t0 + 7000), false, '>=5s from firstVideoAt is not rapid');

    // First mid-session re-wake increments rewakeCount and moves rapid-drop reference to rtspRewakeStartedAt
    s.getHold().setMotionUntil(t0 + 90_000);
    s.prepareRtspRewake(t0 + 20_000, {minHoldMs: 20_000, canExtendHold: false, baseHoldMs: 30_000});
    assert.equal(s.getRewakeCount(), 1);
    assert.equal(s.isRapidRtspDrop(t0 + 24_999), true, '<5s from rtspRewakeStartedAt is rapid');
    assert.equal(s.isRapidRtspDrop(t0 + 25_000), false);

    // Resuming video resets restarts=0 while keeping rewakeCount=1
    s.restarts = 2;
    s.markRtspFrameReceived(t0 + 22_000);
    assert.equal(s.getRestartCount(), 0);
    assert.equal(s.getRewakeCount(), 1);

    // Second mid-session re-wake increments rewakeCount monotonically to 2
    s.prepareRtspRewake(t0 + 40_000, {minHoldMs: 20_000, canExtendHold: false, baseHoldMs: 30_000});
    assert.equal(s.getRewakeCount(), 2);

    const withRewakesSleep = s.formatSleepLog({
      initiator: 'bridge-timer',
      why: 'hold expired',
      effectiveNow: t0 + 60_000,
      hadVideo: true,
      backfillSummary: '',
    });
    assert.equal(withRewakesSleep.includes('restarts=0, rewakes=2, session=1'), true);

    // end() and begin() reset rewakeCount to 0 and idle session reports isRapidRtspDrop === false
    s.end(t0 + 60_000, true);
    assert.equal(s.getRewakeCount(), 0);
    assert.equal(s.isRapidRtspDrop(t0 + 60_500), false);
    s.begin('rtsp', t0 + 70_000, true);
    assert.equal(s.getRewakeCount(), 0);
  });

  it('evaluates external stops, RTSP RPC echo grace, probe promotion, and motion stream finish boundaries', () => {
    // Verify: evaluateExternalStop covers inactive/clean_end/expired/interrupted branches, isLikelyRtspRpcEcho tracks
    // in-flight and 1000ms post-RPC echo windows, promotePassiveProbeToViewer upgrades only passive probes, and
    // clearViewerHold/didMotionStreamFinishCleanly enforce exact state.
    const s = makeSession();
    const t0 = 50_000;

    // 1. evaluateExternalStop across inactive, clean_end, expired, and interrupted paths
    assert.deepEqual(
      s.evaluateExternalStop(t0, {
        stoppingP2p: false,
        isPiggybackedExternal: false,
        cleanEventEnd: false,
        hasWakingViewer: false,
      }),
      {action: 'inactive', warnMsg: ''}
    );
    s.begin('download', t0, true);
    assert.deepEqual(
      s.evaluateExternalStop(t0 + 1000, {
        stoppingP2p: false,
        isPiggybackedExternal: false,
        cleanEventEnd: false,
        hasWakingViewer: false,
      }),
      {action: 'inactive', warnMsg: ''}
    );

    s.begin('p2p', t0, true);
    s.starting = true;
    assert.equal(
      s.evaluateExternalStop(t0 + 1000, {
        stoppingP2p: true,
        isPiggybackedExternal: false,
        cleanEventEnd: false,
        hasWakingViewer: false,
      }).action,
      'inactive'
    );
    s.starting = false;
    assert.equal(
      s.evaluateExternalStop(t0 + 1000, {
        stoppingP2p: false,
        isPiggybackedExternal: true,
        cleanEventEnd: false,
        hasWakingViewer: false,
      }).action,
      'clean_end'
    );
    assert.equal(
      s.evaluateExternalStop(t0 + 1000, {
        stoppingP2p: false,
        isPiggybackedExternal: false,
        cleanEventEnd: true,
        hasWakingViewer: false,
      }).action,
      'clean_end'
    );

    s.gotVideo = true;
    s.getHold().setMotionUntil(0);
    assert.equal(
      s.evaluateExternalStop(t0 + 1000, {
        stoppingP2p: false,
        isPiggybackedExternal: false,
        cleanEventEnd: false,
        hasWakingViewer: false,
      }).action,
      'expired'
    );

    s.getHold().setMotionUntil(t0 + 20_000);
    s.lastVideoAt = t0 + 500;
    const interrupted = s.evaluateExternalStop(t0 + 2000, {
      stoppingP2p: false,
      isPiggybackedExternal: false,
      cleanEventEnd: false,
      hasWakingViewer: true,
    });
    assert.equal(interrupted.action, 'interrupted');
    assert.match(interrupted.warnMsg, /remainingHold=18s/);

    s.gotVideo = false;
    s.getHold().setMotionUntil(0);
    s.getHold().setViewUntil(0);
    assert.equal(
      s.evaluateExternalStop(t0 + 2000, {
        stoppingP2p: false,
        isPiggybackedExternal: false,
        cleanEventEnd: false,
        hasWakingViewer: true,
      }).action,
      'expired'
    );

    // 2. isLikelyRtspRpcEcho window
    assert.equal(s.isLikelyRtspRpcEcho(t0), false);
    s.markRtspStartCommandSent(t0);
    assert.equal(s.isLikelyRtspRpcEcho(t0 + 5000), true);
    s.markRtspStartCommandSettled(t0 + 5000);
    assert.equal(s.isLikelyRtspRpcEcho(t0 + 6000), true);
    assert.equal(s.isLikelyRtspRpcEcho(t0 + 6001), false);

    // 3. promotePassiveProbeToViewer and clearViewerHold
    const direct = makeSession({directRtsp: true});
    assert.equal(direct.promotePassiveProbeToViewer(t0, 15_000), false);
    direct.markRtspDirectProbeMeta();
    direct.begin('rtsp', t0, true);
    assert.equal(direct.promotePassiveProbeToViewer(t0 + 1000, 15_000), true);
    assert.equal(direct.initiator, 'viewer');
    assert.equal(direct.reason, 'live view opened');
    assert.equal(direct.getHold().getViewSince(), t0 + 1000);
    assert.equal(direct.getHold().getViewUntil(), t0 + 16_000);
    direct.getHold().clearViewerHold();
    assert.equal(direct.getHold().getViewSince(), 0);
    assert.equal(direct.getHold().getViewUntil(), 0);

    // 4. didMotionStreamFinishCleanly boundary checks
    const cleanOpts = {holdMs: 20_000, settleMs: 5000, minVideoMs: 10_000};
    s.begin('p2p', t0, true);
    s.gotVideo = true;
    s.firstVideoAt = t0 + 1000;
    s.getHold().recordMotionTrigger(t0);
    s.getHold().recordMotionCleared(t0 + 15_000);
    assert.equal(s.didMotionStreamFinishCleanly(t0 + 20_000, cleanOpts), true);
    assert.equal(s.didMotionStreamFinishCleanly(t0 + 19_999, cleanOpts), false, 'requires holdMs & settleMs');
    assert.equal(
      s.didMotionStreamFinishCleanly(t0 + 20_000, {holdMs: 10_000, settleMs: 5000, minVideoMs: 20_000}),
      false,
      'requires minVideoMs'
    );
    s.getHold().recordMotionCleared(t0);
    assert.equal(s.didMotionStreamFinishCleanly(t0 + 30_000, cleanOpts), false, 'requires clear after lastMotionAt');
    s.gotVideo = false;
    s.getHold().recordMotionCleared(t0 + 15_000);
    assert.equal(s.didMotionStreamFinishCleanly(t0 + 30_000, cleanOpts), false, 'requires gotVideo');

    // 6. evaluateP2pHealth max-retry timeout clears motionUntil for initial and mid-session stalls
    const p2p = makeSession();
    p2p.begin('p2p', t0, true);
    p2p.getHold().setMotionUntil(t0 + 60_000);
    p2p.restarts = 3;
    const initTimeout = p2p.evaluateP2pHealth(t0 + 10_000, {hasWakingViewer: true, isPiggybackedExternal: false});
    assert.equal(initTimeout.action, 'timeout');
    assert.equal(p2p.getHold().getMotionUntil(), 0);
    assert.match(initTimeout.logMsg, /cause=no_initial_video_after_wake/);

    p2p.gotVideo = true;
    p2p.getHold().setMotionUntil(t0 + 60_000);
    p2p.restarts = 3;
    const midTimeout = p2p.evaluateP2pHealth(t0 + 10_000, {hasWakingViewer: true, isPiggybackedExternal: false});
    assert.equal(midTimeout.action, 'timeout');
    assert.equal(p2p.getHold().getMotionUntil(), 0);
    assert.match(midTimeout.logMsg, /cause=stream_stalled_mid_session/);
  });
});
