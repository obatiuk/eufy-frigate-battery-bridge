// Verify: SessionAttempt value object, uptime/hold math, and pure RTSP/backfill predicates
// in src/domain/camera/session-attempt.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for SessionAttempt, uptime/hold math, and pure RTSP/backfill predicates
 * (src/domain/camera/session-attempt.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {
  SessionAttempt,
  roundTenths,
  computeSessionUptimeSecs,
  computeSessionHoldRemainingSecs,
  isStandby404,
  classifyDirectRtspProbeFailure,
  formatDirectProbeStopWhy,
  formatDirectProbeStatusLog,
  isOccupyingP2pChannel,
  hasSustainedVideo,
  hasActiveSustainedVideo,
  isLikelyRtspRpcEcho,
  hasRecentRtspStartAttempt,
  isPassiveRtspDirectProbe,
  shouldStartRtspDirect,
  isRtspDecoderHandshaking,
  hasRtspAudioForUrl,
  shouldDeferDecoderDetachOnExit,
  isRapidRtspDrop,
} = require('../../../../src/domain/camera/session-attempt');

describe('SessionAttempt value object', () => {
  it('freezes normalized attempt fields and delegates currency checks', () => {
    // Verify: SessionAttempt coerces fields, freezes the instance, and invokes isCurrentFn(id, mode).
    let currentId = 7;
    let currentMode = 'rtsp';
    const attempt = new SessionAttempt({
      id: 7,
      mode: 'rtsp',
      stationSerial: 'SN0000000900',
      isCurrentFn: (id, mode) => id === currentId && (!mode || mode === currentMode),
    });
    assert.equal(Object.isFrozen(attempt), true);
    assert.equal(attempt.id, 7);
    assert.equal(attempt.mode, 'rtsp');
    assert.equal(attempt.stationSerial, 'SN0000000900');
    assert.equal(attempt.isCurrent(), true);

    currentMode = 'p2p';
    assert.equal(attempt.isCurrent(), false);
    currentMode = 'rtsp';
    currentId = 8;
    assert.equal(attempt.isCurrent(), false);
  });

  it('defaults missing optional fields to safe primitives', () => {
    // Verify: invalid/missing id, mode, and stationSerial coerce to 0 and empty strings.
    const attempt = new SessionAttempt({
      id: Number.NaN,
      isCurrentFn: () => false,
    });
    assert.equal(attempt.id, 0);
    assert.equal(attempt.mode, '');
    assert.equal(attempt.stationSerial, '');
    assert.equal(attempt.isCurrent(), false);
  });
});

describe('session uptime and hold math', () => {
  it('rounds floating-point values to one decimal place', () => {
    // Verify: roundTenths preserves exact tenths and clamps floating noise cleanly.
    assert.equal(roundTenths(0), 0);
    assert.equal(roundTenths(1.24), 1.2);
    assert.equal(roundTenths(1.25), 1.3);
    assert.equal(roundTenths(12.96), 13);
    assert.equal(roundTenths(-0.34), -0.3);
  });

  it('computes active session uptime in non-negative rounded seconds', () => {
    // Verify: idle or zero-startedAt sessions return null; active sessions round elapsed ms and clamp at 0.
    assert.equal(computeSessionUptimeSecs({active: false, startedAt: 1000}, 5000), null);
    assert.equal(computeSessionUptimeSecs({active: true, startedAt: 0}, 5000), null);
    assert.equal(computeSessionUptimeSecs({active: true, startedAt: 1000}, 3499), 2);
    assert.equal(computeSessionUptimeSecs({active: true, startedAt: 1000}, 3500), 3);
    assert.equal(computeSessionUptimeSecs({active: true, startedAt: 5000}, 4000), 0);
  });

  it('computes remaining finite hold seconds with direct/backfill suppression and opt overrides', () => {
    // Verify: inactive, direct-RTSP, backfill, unset, and non-finite holds return null; finite holds clamp at 0.
    const makeHold = (/** @type {number} */ until) => ({wantUntil: () => until});
    const baseSession = {
      active: true,
      directRtsp: false,
      isBackfillPlayback: () => false,
      getHold: () => makeHold(25000),
    };
    assert.equal(computeSessionHoldRemainingSecs({...baseSession, active: false}, 10000, undefined), null);
    assert.equal(computeSessionHoldRemainingSecs({...baseSession, directRtsp: true}, 10000, undefined), null);
    assert.equal(
      computeSessionHoldRemainingSecs({...baseSession, isBackfillPlayback: () => true}, 10000, undefined),
      null
    );
    assert.equal(computeSessionHoldRemainingSecs({...baseSession, getHold: () => makeHold(0)}, 10000, undefined), null);
    assert.equal(
      computeSessionHoldRemainingSecs(
        {...baseSession, getHold: () => makeHold(Number.POSITIVE_INFINITY)},
        10000,
        undefined
      ),
      null
    );
    assert.equal(computeSessionHoldRemainingSecs(baseSession, 10000, undefined), 15);
    assert.equal(computeSessionHoldRemainingSecs(baseSession, 30000, undefined), 0);
    assert.equal(
      computeSessionHoldRemainingSecs(baseSession, 10000, {
        queuedLiveFrames: 0,
        queuedDownloadFrames: 0,
        isRtspDirect: true,
      }),
      null
    );
    assert.equal(
      computeSessionHoldRemainingSecs(baseSession, 10000, {
        queuedLiveFrames: 0,
        queuedDownloadFrames: 0,
        isBackfillPlayback: true,
      }),
      null
    );
    assert.equal(
      computeSessionHoldRemainingSecs({...baseSession, directRtsp: true}, 10000, {
        queuedLiveFrames: 0,
        queuedDownloadFrames: 0,
        isRtspDirect: false,
      }),
      15
    );
  });
});

describe('pure RTSP and backfill predicates', () => {
  it('detects standby 404 lines and classifies/formats direct RTSP probe failures', () => {
    // Verify: 404/not-found lines count as reachable standby, bare invalid-data errors are clarified, and stop/status
    // messages match the standby, unreachable, and handshake branches.
    assert.equal(isStandby404('Server returned 404 Not Found'), true);
    assert.equal(isStandby404('HTTP 404x'), true);
    assert.equal(isStandby404('not found'), true);
    assert.equal(isStandby404('Connection refused'), false);
    assert.equal(isStandby404(''), false);

    assert.deepEqual(classifyDirectRtspProbeFailure('Invalid data found when processing input'), {
      clarifiedReason: 'RTSP server closed connection or sent invalid reply (Invalid data found when processing input)',
      isNetworkUnreachable: false,
    });
    assert.deepEqual(classifyDirectRtspProbeFailure('[rtsp @ 0x1234] Invalid data found when processing input'), {
      clarifiedReason: '[rtsp @ 0x1234] Invalid data found when processing input',
      isNetworkUnreachable: false,
    });
    assert.deepEqual(classifyDirectRtspProbeFailure('Connection refused'), {
      clarifiedReason: 'Connection refused',
      isNetworkUnreachable: true,
    });
    assert.deepEqual(classifyDirectRtspProbeFailure('  '), {
      clarifiedReason: '',
      isNetworkUnreachable: true,
    });

    assert.equal(
      formatDirectProbeStopWhy(true, false, '404'),
      'direct RTSP server reachable in standby (404 Not Found)'
    );
    assert.equal(formatDirectProbeStopWhy(false, true, ''), 'direct RTSP probe failed (no video)');
    assert.equal(formatDirectProbeStopWhy(false, true, 'timed out'), 'direct RTSP probe failed (timed out)');
    assert.equal(formatDirectProbeStopWhy(false, false, 'bad sdp'), 'direct RTSP handshake failed (bad sdp)');

    assert.equal(
      formatDirectProbeStatusLog(true, false, '404'),
      'direct RTSP endpoint reachable in standby (404 Not Found) -> Asleep'
    );
    assert.equal(
      formatDirectProbeStatusLog(false, true, ''),
      'direct RTSP endpoint unreachable (connection failed) -> Disconnected'
    );
    assert.equal(
      formatDirectProbeStatusLog(false, true, 'no route to host'),
      'direct RTSP endpoint unreachable (no route to host) -> Disconnected'
    );
    assert.equal(
      formatDirectProbeStatusLog(false, false, 'bad sdp'),
      'direct RTSP handshake failed (bad sdp) -> Disconnected'
    );
  });

  it('evaluates P2P slot occupancy, RTSP echo windows, start dedup, and rapid drops', () => {
    // Verify: RTSP never occupies P2P slots, completed downloads release them, RPC echoes respect in-flight and
    // 1000ms windows, start dedup checks < 2000ms, and rapid drop checks < 5000ms from latest ref timestamp.
    assert.equal(isOccupyingP2pChannel({active: false, mode: 'p2p'}, false), false);
    assert.equal(isOccupyingP2pChannel({active: true, mode: 'rtsp'}, false), false);
    assert.equal(isOccupyingP2pChannel({active: true, mode: 'p2p'}, true), true);
    assert.equal(isOccupyingP2pChannel({active: true, mode: 'download'}, false), true);
    assert.equal(isOccupyingP2pChannel({active: true, mode: 'download'}, true), false);

    assert.equal(isLikelyRtspRpcEcho({rtspStartRpcInFlight: true, lastRtspStartRpcSettledAt: 0}, 99999), true);
    assert.equal(isLikelyRtspRpcEcho({rtspStartRpcInFlight: false, lastRtspStartRpcSettledAt: 0}, 1000), false);
    assert.equal(isLikelyRtspRpcEcho({rtspStartRpcInFlight: false, lastRtspStartRpcSettledAt: 5000}, 6000), true);
    assert.equal(isLikelyRtspRpcEcho({rtspStartRpcInFlight: false, lastRtspStartRpcSettledAt: 5000}, 6001), false);

    assert.equal(hasRecentRtspStartAttempt({lastStartAt: 0}, 1000), false);
    assert.equal(hasRecentRtspStartAttempt({lastStartAt: 5000}, 6999), true);
    assert.equal(hasRecentRtspStartAttempt({lastStartAt: 5000}, 7000), false);
    assert.equal(hasRecentRtspStartAttempt({lastStartAt: 5000}, 5499, 500), true);

    assert.equal(
      isRapidRtspDrop({active: false, rtspRewakeStartedAt: 0, firstVideoAt: 0, startedAt: 1000}, 2000),
      false
    );
    assert.equal(isRapidRtspDrop({active: true, rtspRewakeStartedAt: 0, firstVideoAt: 0, startedAt: 1000}, 5999), true);
    assert.equal(
      isRapidRtspDrop({active: true, rtspRewakeStartedAt: 0, firstVideoAt: 0, startedAt: 1000}, 6000),
      false
    );
    assert.equal(
      isRapidRtspDrop({active: true, rtspRewakeStartedAt: 10000, firstVideoAt: 3000, startedAt: 1000}, 14999),
      true
    );
  });

  it('evaluates sustained video history separately from active frame freshness', () => {
    // Verify: hasSustainedVideo checks maxSustainedVideoMs >= 10000 while hasActiveSustainedVideo requires fresh
    // frames within 5000ms spanning >= 10000ms from stableVideoSince.
    const sustained = {
      active: true,
      gotVideo: true,
      firstVideoAt: 1000,
      stableVideoSince: 2000,
      lastVideoAt: 12000,
      maxSustainedVideoMs: 10000,
    };
    assert.equal(hasSustainedVideo(sustained), true);
    assert.equal(hasSustainedVideo({...sustained, maxSustainedVideoMs: 9999}), false);
    assert.equal(hasSustainedVideo({...sustained, firstVideoAt: 0}), false);
    assert.equal(hasSustainedVideo({...sustained, active: false}), false);
    assert.equal(hasSustainedVideo({...sustained, gotVideo: false}), false);

    assert.equal(hasActiveSustainedVideo(sustained, 17000), true);
    assert.equal(hasActiveSustainedVideo(sustained, 17001), false);
    assert.equal(hasActiveSustainedVideo({...sustained, lastVideoAt: 11999}, 12000), false);
    assert.equal(hasActiveSustainedVideo({...sustained, stableVideoSince: 0}, 12000), false);
    assert.equal(hasActiveSustainedVideo(sustained, 13000, {minDurationMs: 5000, maxFrameAgeMs: 1000}), true);
    assert.equal(hasActiveSustainedVideo(sustained, 13001, {minDurationMs: 5000, maxFrameAgeMs: 1000}), false);
  });

  it('evaluates direct RTSP probe rules, decoder handshaking, no-audio latch, and backfill exit deferral', () => {
    // Verify: passive probe detection, direct RTSP start pacing (1s reconnect vs 5s probe), handshake window,
    // normalized URL audio latch, and backfill stdout close deferral match contract.
    assert.equal(
      isPassiveRtspDirectProbe({directRtsp: true, active: true, gotVideo: false, initiator: 'rtsp-direct-probe'}),
      true
    );
    assert.equal(
      isPassiveRtspDirectProbe({directRtsp: true, active: true, gotVideo: true, initiator: 'rtsp-direct-probe'}),
      false
    );
    assert.equal(
      isPassiveRtspDirectProbe({directRtsp: true, active: true, gotVideo: false, initiator: 'viewer'}),
      false
    );

    const idleDirect = {
      directRtsp: true,
      active: false,
      lastEndedHadVideo: false,
      lastStoppedAt: 1000,
      getHold: () => ({wantUntil: () => 0}),
    };
    assert.equal(shouldStartRtspDirect(idleDirect, 5999), false);
    assert.equal(shouldStartRtspDirect(idleDirect, 6000), true);
    assert.equal(shouldStartRtspDirect({...idleDirect, lastEndedHadVideo: true}, 1999), false);
    assert.equal(shouldStartRtspDirect({...idleDirect, lastEndedHadVideo: true}, 2000), true);
    assert.equal(shouldStartRtspDirect({...idleDirect, getHold: () => ({wantUntil: () => 2000})}, 1500), true);
    assert.equal(shouldStartRtspDirect({...idleDirect, active: true}, 9000), false);
    assert.equal(shouldStartRtspDirect(idleDirect, 3000, 2000), true);

    const makeHandshakingSession = (/** @type {unknown} */ proc, /** @type {number} */ spawnedAt) => ({
      getDecoder: () => ({hasProcess: () => Boolean(proc), getSpawnedAt: () => spawnedAt}),
    });
    const handshaking = makeHandshakingSession({}, 1000);
    assert.equal(isRtspDecoderHandshaking(handshaking, 1399), false);
    assert.equal(isRtspDecoderHandshaking(handshaking, 1400), true);
    assert.equal(isRtspDecoderHandshaking(handshaking, 8499), true);
    assert.equal(isRtspDecoderHandshaking(handshaking, 8500), false);
    assert.equal(isRtspDecoderHandshaking(handshaking, 1499, {minActiveMs: 500, maxStallMs: 3000}), false);
    assert.equal(isRtspDecoderHandshaking(handshaking, 1500, {minActiveMs: 500, maxStallMs: 3000}), true);
    assert.equal(isRtspDecoderHandshaking(handshaking, 4000, {minActiveMs: 500, maxStallMs: 3000}), false);
    assert.equal(isRtspDecoderHandshaking(makeHandshakingSession(null, 1000), 2000), false);

    const audioSession = {noAudioRtspUrl: 'rtsp://192.0.2.10:554/live0'};
    assert.equal(hasRtspAudioForUrl(audioSession, 'rtsp://192.0.2.10:554/live0#backchannel=0', true), false);
    assert.equal(hasRtspAudioForUrl(audioSession, 'rtsp://192.0.2.10:554/live1', true), true);
    assert.equal(hasRtspAudioForUrl(audioSession, 'rtsp://192.0.2.10:554/live1', false), false);
    assert.equal(hasRtspAudioForUrl(audioSession, '', true), true);

    const makeExitSession = (/** @type {unknown} */ activeProc, /** @type {string} */ mode) => ({
      getDecoder: () => ({isProcess: (/** @type {unknown} */ cand) => activeProc === cand}),
      active: true,
      mode,
    });
    const dec = {stdout: {readableEnded: false, closed: false, once() {}}};
    assert.equal(shouldDeferDecoderDetachOnExit(makeExitSession(dec, 'download'), dec), true);
    assert.equal(shouldDeferDecoderDetachOnExit(makeExitSession(dec, 'p2p'), dec), false);
    assert.equal(shouldDeferDecoderDetachOnExit(makeExitSession({}, 'download'), dec), false);
    const endedDec = {stdout: {readableEnded: true, closed: false, once() {}}};
    assert.equal(shouldDeferDecoderDetachOnExit(makeExitSession(endedDec, 'download'), endedDec), false);
    const uncloseableDec = {stdout: {}};
    assert.equal(shouldDeferDecoderDetachOnExit(makeExitSession(uncloseableDec, 'download'), uncloseableDec), false);
  });
});
