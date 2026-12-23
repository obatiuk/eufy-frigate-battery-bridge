// Verify: Pure Camera policy helpers, reason/log builders, RTSP/mask eligibility rules,
// label normalization, and hold/duration/cutoff math in src/domain/camera/camera-policies.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure Camera policy helpers, reason/log builders, RTSP/mask eligibility rules,
 * label normalization, and hold/duration/cutoff math (src/domain/camera/camera-policies.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {resolveCameraConfig} = require('../../../../src/infra/config');
const {
  MS_PER_SECOND,
  DEFAULT_CANCEL_BACKFILL_VIDEO_MS,
  MOTION_LABEL,
  MOTION_EVENT,
  EXTERNAL_P2P_WAKE_REASON,
  EXTERNAL_RTSP_WAKE_REASON,
  EXTERNAL_WAKE_INITIATOR,
  SUPPRESSED_FRIGATE_EVENT_RESULT,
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
} = require('../../../../src/domain/camera/camera-policies');

describe('camera-policies start/end reason and wake log builders', () => {
  it('Verify session start, live end idle, and external wake reasons match mode transitions', () => {
    assert.equal(resolveSessionStartReason('rtsp'), 'session start: rtsp');
    assert.equal(resolveSessionStartReason('download'), 'session start: backfill download');
    assert.equal(resolveSessionStartReason('p2p'), 'session start: p2p');

    assert.equal(resolveLiveEndIdleReason(true, true), 'preempted by viewer');
    assert.equal(resolveLiveEndIdleReason(false, true), 'preempted by viewer');
    assert.equal(resolveLiveEndIdleReason(true, false), 'direct rtsp session ended');
    assert.equal(resolveLiveEndIdleReason(false, false), 'session ended without video');

    assert.equal(resolveExternalWakeReason('rtsp'), EXTERNAL_RTSP_WAKE_REASON);
    assert.equal(resolveExternalWakeReason('p2p'), EXTERNAL_P2P_WAKE_REASON);
  });

  it('Verify wake log formatters produce exact RTSP, P2P, and backfill log strings', () => {
    assert.equal(
      formatRtspWakeLog('', 'motion', {priority: 60, sessionId: 3}),
      'WAKE [RTSP] (initiator=bridge, reason="motion", priority=60, session=3)'
    );
    assert.equal(
      formatP2pWakeLog('eufy-event', 'ring', {stationKey: 'T8030A', priority: 110, sessionId: 7, lowBattery: true}),
      'WAKE (initiator=eufy-event, reason="ring", station=T8030A, priority=110, session=7) [low-battery economy mode]'
    );
    assert.equal(
      formatP2pWakeLog('', 'viewer', {stationKey: 'T8030A', priority: 50, sessionId: 8, lowBattery: false}),
      'WAKE (initiator=bridge, reason="viewer", station=T8030A, priority=50, session=8)'
    );
    assert.equal(
      formatBackfillDownloadWakeLog({reason: 'person', storagePath: '/clip/1.h265'}, 12),
      'WAKE [BACKFILL DOWNLOAD] (initiator=bridge-backfill, reason="person", path="/clip/1.h265", session=12)'
    );
  });
});

describe('camera-policies initial coordinator flags', () => {
  it('Verify rtspSupported and needsStartupSnapshot derive cleanly from resolved camera config', () => {
    const rtspCfg = resolveCameraConfig({serial: 'T8161T0000000001', mode: 'rtsp'});
    assert.deepEqual(
      resolveInitialCoordinatorFlags(rtspCfg, {
        rawCamCfg: {serial: 'T8161T0000000001', mode: 'rtsp'},
        sleepScreen: 'snapshot',
        cachedFrame: null,
      }),
      {rtspSupported: true, needsStartupSnapshot: true}
    );

    const directCfg = resolveCameraConfig({
      serial: 'T8161T0000000002',
      rtsp_url: 'rtsp://127.0.0.1:8554/direct',
    });
    assert.deepEqual(
      resolveInitialCoordinatorFlags(directCfg, {
        rawCamCfg: {serial: 'T8161T0000000002', rtsp_url: 'rtsp://127.0.0.1:8554/direct'},
        sleepScreen: 'snapshot',
        cachedFrame: null,
      }),
      {rtspSupported: true, needsStartupSnapshot: false}
    );

    const p2pCfg = resolveCameraConfig({serial: 'T8161T0000000003', mode: 'p2p'});
    assert.deepEqual(
      resolveInitialCoordinatorFlags(p2pCfg, {
        rawCamCfg: {serial: 'T8161T0000000003', mode: 'p2p'},
        sleepScreen: 'snapshot',
        cachedFrame: new Uint8Array([1, 2, 3]),
      }),
      {rtspSupported: false, needsStartupSnapshot: false}
    );

    const customRtspCfg = resolveCameraConfig({serial: 'T8161T0000000004', mode: 'custom', use_rtsp: true});
    assert.equal(
      resolveInitialCoordinatorFlags(customRtspCfg, {
        rawCamCfg: {serial: 'T8161T0000000004', mode: 'custom', use_rtsp: true},
        sleepScreen: 'black',
        cachedFrame: null,
      }).rtspSupported,
      true
    );
  });
});

describe('camera-policies hold, end_early, cutoff, fps, and duration helpers', () => {
  it('Verify mirrored hold, event secs, and end_early resolution', () => {
    assert.equal(resolveMirroredHoldMs({hasExplicitHoldSecs: false, holdMs: 20000}, false, 45), 45 * MS_PER_SECOND);
    assert.equal(resolveMirroredHoldMs({hasExplicitHoldSecs: true, holdMs: 20000}, false, 45), 20000);
    assert.equal(resolveMirroredHoldMs({hasExplicitHoldSecs: false, holdMs: 20000}, true, 45), 20000);
    assert.equal(resolveMirroredHoldMs({hasExplicitHoldSecs: false, holdMs: 20000}, false, null), 20000);

    assert.equal(
      resolveMirroredEventSecs({hasExplicitEventSecs: false, hasExplicitHoldSecs: false, eventSecs: 15}, false, 30),
      30
    );
    assert.equal(
      resolveMirroredEventSecs({hasExplicitEventSecs: true, hasExplicitHoldSecs: false, eventSecs: 15}, false, 30),
      15
    );
    assert.equal(
      resolveMirroredEventSecs({hasExplicitEventSecs: false, hasExplicitHoldSecs: true, eventSecs: 15}, false, 30),
      15
    );

    assert.equal(resolveMirroredEndEarly({hasExplicitEndEarly: false, letEufyDecideEnd: true}, true, true), false);
    assert.equal(resolveMirroredEndEarly({hasExplicitEndEarly: false, letEufyDecideEnd: false}, false, true), true);
    assert.equal(resolveMirroredEndEarly({hasExplicitEndEarly: true, letEufyDecideEnd: false}, false, true), false);
  });

  it('Verify sustained live cutoff clamping and backfill fps/duration scaling', () => {
    assert.equal(computeSustainedLiveVideoCutoffMs(20, 60000), 4000);
    assert.equal(computeSustainedLiveVideoCutoffMs(5, 60000), 3000);
    assert.equal(computeSustainedLiveVideoCutoffMs(120, 60000), 15000);
    assert.equal(computeSustainedLiveVideoCutoffMs(null, 30000), 6000);
    assert.equal(computeSustainedLiveVideoCutoffMs(null, Number.NaN), DEFAULT_CANCEL_BACKFILL_VIDEO_MS);

    assert.equal(resolveEffectiveBackfillFps(10, undefined), 10);
    assert.equal(resolveEffectiveBackfillFps(10, 15), 10);
    assert.equal(resolveEffectiveBackfillFps(15, 20), 20);
    assert.equal(resolveEffectiveBackfillFps(10, 8), 8);

    assert.equal(shouldUseBackfillClipClock(undefined, 15, 66), true);
    assert.equal(shouldUseBackfillClipClock(66, 10, 66), true);
    assert.equal(shouldUseBackfillClipClock(66, 15, 66), false);
    assert.equal(shouldUseBackfillClipClock(50, 10, 66), false);

    assert.equal(
      computeEffectiveEventDurationSecs({
        configuredEventSecs: 10,
        isBackfillPlayback: true,
        clipFps: 10,
        liveFps: 15,
        remainingFrames: 125,
        marginSecs: 5,
        isActive: true,
        wantUntil: 0,
        now: 1000,
      }),
      18
    );
    assert.equal(
      computeEffectiveEventDurationSecs({
        configuredEventSecs: 10,
        isBackfillPlayback: false,
        clipFps: 15,
        liveFps: undefined,
        remainingFrames: 0,
        marginSecs: 5,
        isActive: true,
        wantUntil: 26500,
        now: 1000,
      }),
      26
    );
    assert.equal(
      computeEffectiveEventDurationSecs({
        configuredEventSecs: 10,
        isBackfillPlayback: false,
        clipFps: 15,
        liveFps: undefined,
        remainingFrames: 0,
        marginSecs: 5,
        isActive: false,
        wantUntil: 26500,
        now: 1000,
      }),
      10
    );
  });
});

describe('camera-policies label, initiator, mask, RTSP, and backfill helpers', () => {
  it('Verify motion label normalization and Frigate upgrade suppression rules', () => {
    assert.equal(normalizeFrigateEventLabel(MOTION_EVENT), MOTION_LABEL);
    assert.equal(normalizeFrigateEventLabel('person'), 'person');
    assert.equal(Object.isFrozen(SUPPRESSED_FRIGATE_EVENT_RESULT), true);
    assert.deepEqual(SUPPRESSED_FRIGATE_EVENT_RESULT, {
      status: 'cooldown',
      upgradedLabel: false,
      attachedPerson: false,
    });

    const base = {
      isActiveLive: true,
      dispatchedAt: 2000,
      sessionStartedAt: 1000,
      isInFlight: false,
      hasInProgressObject: true,
      currentLabel: 'person',
      nextLabel: 'person',
      currentPerson: 'Alex',
      personName: '',
    };
    assert.equal(shouldSuppressFrigateEventUpgrade(base), true);
    assert.equal(shouldSuppressFrigateEventUpgrade({...base, currentLabel: 'motion', nextLabel: 'person'}), false);
    assert.equal(shouldSuppressFrigateEventUpgrade({...base, currentPerson: '', personName: 'Alex'}), false);
    assert.equal(shouldSuppressFrigateEventUpgrade({...base, dispatchedAt: 500}), false);
  });

  it('Verify external session, wake-timeout, requeue, and mask sync predicates', () => {
    assert.equal(
      isPiggybackedExternalSession(true, true, {initiator: EXTERNAL_WAKE_INITIATOR, hasWakingViewer: false}),
      true
    );
    assert.equal(
      isPiggybackedExternalSession(true, true, {initiator: EXTERNAL_WAKE_INITIATOR, hasWakingViewer: true}),
      false
    );

    assert.equal(isWakeTimeoutInitiator('error/watchdog-timeout'), true);
    assert.equal(isWakeTimeoutInitiator('error/rtsp-wake-timeout'), true);
    assert.equal(isWakeTimeoutInitiator('bridge'), false);

    assert.equal(
      shouldRequeuePreemptedEvent(
        {
          wasEventActive: true,
          isDownload: false,
          preemptedByViewer: false,
          initiator: 'bridge-arbitrator/cam2',
          prevMotionUntil: 20000,
        },
        10000
      ),
      true
    );
    assert.equal(
      shouldRequeuePreemptedEvent(
        {
          wasEventActive: true,
          isDownload: false,
          preemptedByViewer: true,
          initiator: 'bridge',
          prevMotionUntil: 10000,
        },
        10000
      ),
      false
    );

    assert.equal(isObjectsMaskSectionSynced('objects', true), true);
    assert.equal(isObjectsMaskSectionSynced('motion', true), false);
    assert.equal(isObjectsMaskSectionSynced('objects', false), false);
  });

  it('Verify unexpected RTSP start, discovered RTSP config, and live backfill cancellation', () => {
    assert.deepEqual(
      evaluateUnexpectedRtspStartPolicy({
        unexpectedRtspActive: false,
        isBackfillPlayback: false,
        isRtspCurrent: false,
        isP2pCurrent: true,
        hasGotVideo: false,
        supportsRtspPull: false,
        usesEufyWs: true,
        rtspUrl: '',
      }),
      {shouldStopRtsp: true, shouldDisableRtspProp: true, shouldRestartP2p: true}
    );
    assert.deepEqual(
      evaluateUnexpectedRtspStartPolicy({
        unexpectedRtspActive: false,
        isBackfillPlayback: false,
        isRtspCurrent: false,
        isP2pCurrent: true,
        hasGotVideo: true,
        supportsRtspPull: false,
        usesEufyWs: true,
        rtspUrl: '',
      }),
      {shouldStopRtsp: false, shouldDisableRtspProp: false, shouldRestartP2p: false}
    );

    assert.deepEqual(
      evaluateDiscoveredRtspConfig({
        currentStationSerial: 'OLD',
        currentRtspUrl: '',
        currentRtspSupported: false,
        supportsRtspPull: false,
        usesEufyWs: true,
        stationSn: 'NEW',
        rtspUrlProp: 'rtsp://127.0.0.1/live',
        rtspStreamProp: true,
      }),
      {nextStationSerial: 'NEW', nextRtspUrl: '', nextRtspSupported: false, urlChanged: false}
    );
    assert.deepEqual(
      evaluateDiscoveredRtspConfig({
        currentStationSerial: 'OLD',
        currentRtspUrl: '',
        currentRtspSupported: false,
        supportsRtspPull: true,
        usesEufyWs: true,
        stationSn: 'NEW',
        rtspUrlProp: 'rtsp://127.0.0.1/live',
        rtspStreamProp: false,
      }),
      {
        nextStationSerial: 'NEW',
        nextRtspUrl: 'rtsp://127.0.0.1/live',
        nextRtspSupported: true,
        urlChanged: true,
      }
    );

    assert.equal(
      shouldCancelBackfillForLive({
        hasPendingJob: true,
        urgentTest: false,
        activeMode: 'rtsp',
        videoStartRef: 1000,
        effectiveVideoEnd: 7000,
        minVideoMs: 5000,
        runtimeExtended: false,
        sawObject: false,
      }),
      true
    );
    assert.equal(
      shouldCancelBackfillForLive({
        hasPendingJob: true,
        urgentTest: true,
        activeMode: 'rtsp',
        videoStartRef: 1000,
        effectiveVideoEnd: 7000,
        minVideoMs: 5000,
        runtimeExtended: true,
        sawObject: true,
      }),
      false
    );
  });

  it('Verify D9: resolves external wake initiator dynamically from cfg.eufy_adapter', () => {
    const {withModuleStubs} = require('../../../helpers/fresh-modules');
    const configPath = require.resolve('../../../../src/infra/config');
    const realConfig = require('../../../../src/infra/config');
    const policiesPath = require.resolve('../../../../src/domain/camera/camera-policies');

    for (const adapter of ['eufy-ws', null, 'eufy-sdk']) {
      withModuleStubs(
        {
          [configPath]: {
            ...realConfig,
            cfg: Object.freeze({...realConfig.cfg, eufy_adapter: adapter}),
          },
        },
        () => {
          const freshPolicies = require('../../../../src/domain/camera/camera-policies');
          const expected = adapter === 'eufy-sdk' ? 'eufy-sdk' : 'eufy-ws';
          const expectedLabel = adapter === 'eufy-sdk' ? 'ha-eufy-sdk-bridge' : 'eufy-security-ws';
          const other = expected === 'eufy-sdk' ? 'eufy-ws' : 'eufy-sdk';
          assert.equal(freshPolicies.getExternalWakeInitiator(), expected);
          assert.equal(freshPolicies.resolveExternalWakeReason('p2p'), 'external P2P wake - ' + expectedLabel);
          assert.equal(freshPolicies.resolveExternalWakeReason('rtsp'), 'external RTSP wake - ' + expectedLabel);
          assert.equal(
            freshPolicies.isPiggybackedExternalSession(true, true, {initiator: expected, hasWakingViewer: false}),
            true
          );
          assert.equal(
            freshPolicies.isPiggybackedExternalSession(true, true, {initiator: other, hasWakingViewer: false}),
            false
          );
        },
        {unload: [policiesPath]}
      );
    }
  });

  it('Verify: evaluateDiscoveredRtspConfig blocks RTSP discovery when adapterSupportsRtsp is false', () => {
    assert.deepEqual(
      evaluateDiscoveredRtspConfig({
        currentStationSerial: 'OLD',
        currentRtspUrl: '',
        currentRtspSupported: true,
        supportsRtspPull: true,
        adapterSupportsRtsp: false,
        usesEufyWs: true,
        stationSn: 'NEW',
        rtspUrlProp: 'rtsp://192.0.2.10/live0',
        rtspStreamProp: true,
      }),
      {nextStationSerial: 'NEW', nextRtspUrl: '', nextRtspSupported: false, urlChanged: false}
    );
    assert.deepEqual(
      evaluateDiscoveredRtspConfig({
        currentStationSerial: 'OLD',
        currentRtspUrl: '',
        currentRtspSupported: false,
        supportsRtspPull: true,
        adapterSupportsRtsp: true,
        usesEufyWs: true,
        stationSn: 'NEW',
        rtspUrlProp: 'rtsp://192.0.2.10/live0',
        rtspStreamProp: true,
      }),
      {
        nextStationSerial: 'NEW',
        nextRtspUrl: 'rtsp://192.0.2.10/live0',
        nextRtspSupported: true,
        urlChanged: true,
      }
    );
  });
});
