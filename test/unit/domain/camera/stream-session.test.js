/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the StreamSession domain model (src/domain/camera/stream-session.js): active stream session state,
 * hold window and duration cap math, direct RTSP probe rules, RTSP/P2P health watchdogs, and decoder backpressure.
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

    s.motionUntil = 29000;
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
    s.dec = {};
    s.decSpawnedAt = 10500;
    assert.equal(s.evaluateRtspHealth(11500).action, 'none', 'active RTSP handshake suppresses wake retry');

    s.decSpawnedAt = 1000;
    const retry1 = s.evaluateRtspHealth(12000);
    assert.equal(retry1.action, 'retry');
    assert.equal(retry1.killStalledDec, true);
    assert.equal(s.restarts, 1);

    s.restarts = 5;
    s.motionUntil = 40000;
    const timeout = s.evaluateRtspHealth(30000);
    assert.equal(timeout.action, 'timeout');
    assert.equal(s.motionUntil, 0);

    s.begin('p2p', 50000, true);
    s.motionUntil = 80000;
    const p2pRetry = s.evaluateP2pHealth(56000, {hasWakingViewer: false, isPiggybackedExternal: false});
    assert.equal(p2pRetry.action, 'retry');
    assert.equal(s.restarts, 1);

    s.gotVideo = true;
    s.motionUntil = 0;
    const p2pExpired = s.evaluateP2pHealth(65000, {hasWakingViewer: false, isPiggybackedExternal: false});
    assert.equal(p2pExpired.action, 'expired');
  });
});

describe('StreamSession hold window and duration caps', () => {
  it('computes trigger holds, extends active holds, and enforces max_secs and view_max_secs', () => {
    // Verify: computeTriggerHoldUntil, extendActiveHold, expireMaxDurationHold,getViewMaxDurationReason, and
    // shortenHoldOnMotionClear match AT-11 and AT-12 math.
    const s = makeSession({timers: {holdMs: 30000, maxMs: 120000, viewMaxMs: 60000, letEufyDecideEnd: true}});
    assert.equal(s.computeTriggerHoldUntil(1000, 30000, {isMidStream: false}), 31000);

    s.begin('rtsp', 1000, true);
    s.gotVideo = true;
    s.firstVideoAt = 2000;
    s.motionUntil = 31000;
    s.lastMotionAt = 1000;

    assert.equal(
      s.computeTriggerHoldUntil(20000, 30000, {minExtendMs: 5000, isMidStream: true, isCompanionBurst: false}),
      50000
    );
    assert.equal(
      s.computeTriggerHoldUntil(20000, 30000, {minExtendMs: 5000, isMidStream: true, isCompanionBurst: true}),
      50000,
      'companion burst still guarantees at least a full hold window from now'
    );

    const ext = s.extendActiveHold(25000, {
      baseHoldMs: 30000,
      minExtendMs: 5000,
      capAtFullHold: true,
      hasActiveTriggers: true,
    });
    assert.deepEqual(ext, {extended: true, extendMs: 15000, holdSecs: 21});
    assert.equal(s.motionUntil, 46000);
    assert.equal(s.runtimeExtended, true);

    const shortened = s.shortenHoldOnMotionClear(15000, 5000, 10000);
    assert.equal(shortened, 5);
    assert.equal(s.motionUntil, 20000);

    assert.equal(s.expireMaxDurationHold(120999), '');
    assert.equal(s.expireMaxDurationHold(121000), 'reached max_secs limit (2m)');
    assert.equal(s.motionUntil, 0);

    s.viewUntil = 200000;
    assert.equal(s.getViewMaxDurationReason(61000), 'reached view_max_secs limit (1m)');
  });

  it('stacks half-duration extensions on mid-stream events and api-wake while coalescing companion bursts', () => {
    // Verify: new mid-stream events and /api/wake triggers arriving in the first half of an active hold extend
    // wantUntil additively by half of the requested duration (up to maxMs), while companion bursts coalesce.
    const s = makeSession({timers: {holdMs: 60000, maxMs: 120000, viewMaxMs: 60000, letEufyDecideEnd: true}});
    const t0 = 100_000;
    s.begin('rtsp', t0, true);
    s.gotVideo = true;
    s.firstVideoAt = t0 + 1000;
    s.motionUntil = t0 + 60000;
    s.lastMotionAt = t0;

    // 1. New mid-stream motion event at t0+15s (first half of 60s hold, past 5s companion burst & 5s grace):
    //    wantUntil (t0+60s) + 60s/2 (30s) = t0+90s, which exceeds now + 60s (t0+75s).
    const motionOut = s.applyMotionHold(t0 + 15000, {
      reason: 'Garage Door (on)',
      ms: 60000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 300,
    });
    assert.equal(s.motionUntil, t0 + 90000);
    assert.equal(motionOut.shouldLog, true);
    assert.match(motionOut.message, /holdExtendedTo=75s/);

    // 2. Companion burst 2s later (<5s companionBurstMs) must NOT stack another +30s past existing t0+90s.
    s.applyMotionHold(t0 + 17000, {
      reason: 'person detected',
      ms: 60000,
      initiator: 'eufy-event',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 300,
    });
    assert.equal(s.motionUntil, t0 + 90000);

    // 3. Another distinct mid-stream event 10s later stacks +30s (t0+90s + 30s = t0+120s, clamped to maxMs).
    s.applyMotionHold(t0 + 27000, {
      reason: 'Motion Sensor (on)',
      ms: 60000,
      initiator: 'api-wake',
      evPriority: 250,
      prevPriority: 250,
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      companionBurstMs: 5000,
      debounceMs: 5000,
      lowBattery: false,
      effectivePriorityFn: () => 300,
    });
    assert.equal(s.motionUntil, t0 + 120000);

    // 4. Mid-stream view-only /api/wake (create_event: false) also extends additively by half-duration up to maxMs.
    const sv = makeSession({timers: {holdMs: 60000, maxMs: 120000, viewMaxMs: 120000, letEufyDecideEnd: true}});
    sv.begin('rtsp', t0, false);
    sv.viewUntil = t0 + 60000;
    sv.applyViewHold(t0 + 15000, {
      reason: 'api-view-wake',
      ms: 60000,
      initiator: 'api-wake',
      midStreamGraceMs: 5000,
      minExtendMs: 6000,
      debounceMs: 5000,
      lastApiLogAt: 0,
    });
    assert.equal(sv.viewUntil, t0 + 90000);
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
    s.extendMotionUntil(36000);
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
    assert.equal(endedDrop.stopInitiator, 'eufy/rtsp-end');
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

describe('StreamSession decoder backpressure FSM and packet queues', () => {
  it('transitions decoder states, pauses/resumes stdout, and drains bounded A/V packets to EOF', () => {
    // Verify: decoder FSM transitions DETACHED -> HANDSHAKING -> DECODING -> PAUSED_BACKPRESSURE -> FLUSHING_EOF ->
    // DETACHED while preserving queued packets and counting evictions.
    /** @type {string[]} */
    const transitions = [];
    const s = makeSession({
      onDecoderTransition: (prev, next, reason) => transitions.push(prev + '->' + next + ':' + reason),
    });
    s.begin('download', 1000, true);

    /** @type {Uint8Array[]} */
    const writtenVideo = [];
    /** @type {Uint8Array[]} */
    const writtenAudio = [];
    let paused = 0;
    let resumed = 0;
    let videoEnded = false;
    let audioEnded = false;
    let inputFlushingMarked = 0;
    const audioOut = {readableLength: 64};
    const dec = {
      stdin: {
        writable: true,
        writableNeedDrain: false,
        /** @param {Uint8Array} pkt */
        write(pkt) {
          writtenVideo.push(pkt);
        },
        end() {
          videoEnded = true;
        },
      },
      stdout: {
        readableEnded: false,
        closed: false,
        on() {},
        pause() {
          paused++;
        },
        resume() {
          resumed++;
        },
      },
      audioStdin: {
        writable: true,
        writableNeedDrain: false,
        /** @param {Uint8Array} pkt */
        write(pkt) {
          writtenAudio.push(pkt);
        },
        end() {
          audioEnded = true;
        },
      },
      audioStdout: audioOut,
      markInputFlushing() {
        inputFlushingMarked++;
      },
    };

    assert.equal(s.enqueueOrWriteAudioPacket(Buffer.from([1]), true), true, 'queues audio while decoder spawns');
    s.attachDecoder(dec, 1000, true);
    assert.equal(s.decoderState, 'handshaking');
    assert.equal(writtenAudio.length, 1);
    assert.equal(s.isDecoderPipeDrained(), false, 'unread audioStdout bytes keep pipe undrained');
    audioOut.readableLength = 0;
    assert.equal(s.isDecoderPipeDrained(), true);

    s.markDecoderDecoding();
    assert.equal(s.decoderState, 'decoding');

    s.pauseDecoderStdout();
    assert.equal(s.decoderState, 'paused_backpressure');
    assert.equal(paused, 1);

    s.enqueueOrWriteVideoPacket(Buffer.from([9]), true);
    assert.equal(writtenVideo.length, 0, 'video packet stays queued while stdout is paused');
    assert.equal(s.hasPendingVideoPackets(), true);

    s.markDecoderInputEnded(true);
    assert.equal(inputFlushingMarked, 1, 'markDecoderInputEnded notifies decoder pair inputFlushing');
    assert.equal(videoEnded, false, 'stdin stays open until paused video packet drains');
    assert.equal(audioEnded, true, 'audio pipe closes immediately when audio queue is empty');

    s.resumeDecoderStdout(true);
    assert.equal(resumed, 1);
    assert.equal(writtenVideo.length, 1);
    assert.equal(videoEnded, true);
    assert.equal(s.decoderState, 'flushing_eof');
    assert.equal(s.shouldDeferDecoderDetachOnExit(dec), true);

    s.updateStreamFormat('h264', 1920, 1080);
    assert.equal(s.hasResolutionChanged(2560, 1440), true);
    assert.equal(s.hasCodecChanged('hevc'), true);

    assert.equal(s.detachDecoder(), dec);
    assert.equal(s.decoderState, 'detached');
    assert.equal(s.videoCodec, '');
    assert.deepEqual(transitions, [
      'detached->handshaking:decoder attached',
      'handshaking->decoding:first frame decoded',
      'decoding->paused_backpressure:high watermark reached',
      'paused_backpressure->decoding:low watermark resumed',
      'decoding->flushing_eof:input pipe ended',
      'flushing_eof->detached:decoder detached',
    ]);
  });

  it('reports refused decoder state transitions via onDecoderRefused without mutating decoderState', () => {
    // Verify: disallowed decoder transitions invoke onDecoderRefused and preserve the current decoderState.
    /** @type {string[]} */
    const refused = [];
    const s = makeSession({
      onDecoderRefused: (prev, next, reason) => {
        refused.push(prev + '->' + next + ':' + reason);
      },
    });
    assert.equal(s.transitionDecoderTo('decoding', 'skipped handshaking'), 'detached');
    assert.equal(s.decoderState, 'detached');
    assert.deepEqual(refused, ['detached->decoding:skipped handshaking']);
  });

  it('queues detached backfill video packets during spawn backoff and latches EOF before attachDecoder', () => {
    // Verify: enqueueOrWriteVideoPacket queues packets while detached only when isBackfillPlayback() &&
    // canIngestP2pPacket() && !decoderInputEnded, and attachDecoder invokes markInputFlushing() if EOF arrived early.
    const s = makeSession();
    s.begin('p2p', 1000, true);
    assert.equal(
      s.enqueueOrWriteVideoPacket(Buffer.from([0x11]), true),
      false,
      'Live P2P must drop compressed video packets when no decoder is attached'
    );
    assert.equal(s.hasPendingVideoPackets(), false);

    s.begin('download', 2000, false);
    assert.equal(
      s.enqueueOrWriteVideoPacket(Buffer.from([0x22]), true),
      false,
      'Backfill must not queue packets while !canIngestP2pPacket()'
    );
    s.markP2pStreamReady(2050, false);
    assert.equal(s.enqueueOrWriteVideoPacket(Buffer.from([0x31]), true), true);
    assert.equal(s.enqueueOrWriteVideoPacket(Buffer.from([0x32]), true), true);
    assert.equal(s.enqueueOrWriteAudioPacket(Buffer.from([0xa1]), true), true);
    assert.equal(s.getPendingVideoPacketCount(), 2);

    s.markDecoderInputEnded(true);
    assert.equal(
      s.enqueueOrWriteVideoPacket(Buffer.from([0x33]), true),
      false,
      'Must stop queuing detached backfill packets once decoderInputEnded is latched'
    );
    assert.equal(s.getPendingVideoPacketCount(), 2);

    /** @type {Uint8Array[]} */
    const drainedVideo = [];
    /** @type {Uint8Array[]} */
    const drainedAudio = [];
    let flushingMarked = 0;
    let videoEnded = false;
    let audioEnded = false;
    s.attachDecoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write(pkt) {
            drainedVideo.push(pkt);
            return true;
          },
          end() {
            videoEnded = true;
          },
        },
        audioStdin: {
          writable: true,
          writableNeedDrain: false,
          write(pkt) {
            drainedAudio.push(pkt);
            return true;
          },
          end() {
            audioEnded = true;
          },
        },
        markInputFlushing() {
          flushingMarked++;
        },
      },
      3050,
      true
    );
    assert.equal(flushingMarked, 1, 'attachDecoder must call markInputFlushing() when decoderInputEnded was set early');
    assert.equal(drainedVideo.length, 2);
    assert.equal(drainedAudio.length, 1);
    assert.equal(videoEnded, true);
    assert.equal(audioEnded, true);
    assert.equal(s.decoderState, 'flushing_eof');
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
    s.motionUntil = 45000;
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
});
