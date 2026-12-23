// Verify: Session PTZ Coordinator guards, Wake-on-PTZ coalescing across P2P and HomeBase RTSP handshakes,
// ACK-paced ContinuousMove stepping, instant Stop, preset privacy-mask seeding, and home_preset auto-park.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Session PTZ Coordinator: precondition guards (unsupported, WS offline, critical battery),
 * Wake-on-PTZ with coalesced deferred execution, ACK-paced ContinuousMove step loop + diagonal alternation,
 * instant zero-overshoot Stop, preset privacy-mask seeding, and home_preset auto-park before sleep
 * (src/session/ptz.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {flushAsync} = require('../../helpers/async');
const {resolveCameraConfig} = require('../../../src/infra/config');
const {Camera, SESSION_STATES} = require('../../../src/domain/camera');
const {stations} = require('../../../src/domain/station');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {orchestratorContext} = require('../../../src/session/context');
const {startLivestream, startRtspStream, stop} = require('../../../src/session/wake');
const orchestrator = require('../../../src/session');
const {
  PTZ_RESULT_CODES,
  resolveMoveDirections,
  startContinuousMove,
  stopMove,
  moveStep,
  gotoPreset,
  savePreset,
  deletePreset,
  calibrate,
  gotoHome,
  setHomePosition,
  registerPtzSessionHooks,
} = require('../../../src/session/ptz');

/**
 * Creates a ready mock platform + PTZ recorder for session PTZ tests.
 *
 * @param {{ ready?: boolean }} [opts={}] - Readiness override.
 */
function createMockPtzPlatform(opts = {}) {
  let ready = opts.ready ?? true;
  /** @type {string[]} */
  const calls = [];
  const platform = {
    isReady: () => ready,
    setReady(/** @type {boolean} */ next) {
      ready = next;
    },
    isInitialTelemetryLoaded: () => true,
    isSettledForEvents: () => true,
    canRunStartupProbeNow: () => false,
    isCloudDriverOffline: () => false,
    noteActivity: () => {},
    recordWakeTimeout: async () => {},
    isConnectionRecycling: () => false,
    recoverConnection: async () => true,
    onCameraConnectivity: () => {},
    scheduleReconnect: () => {},
    startLiveStream: async (/** @type {Camera} */ cam) => {
      calls.push('startLiveStream:' + cam.getName());
      return {ok: true};
    },
    stopLiveStream: async (/** @type {Camera} */ cam, /** @type {string} */ reason) => {
      calls.push('stopLiveStream:' + cam.getName() + ':' + reason);
      return {ok: true};
    },
    prepareP2pRetry: async () => {},
    ptzMove: async (/** @type {Camera} */ cam, /** @type {string} */ direction) => {
      calls.push('move:' + cam.getName() + ':' + direction);
      return {ok: true};
    },
    ptzGotoPreset: async (/** @type {Camera} */ cam, /** @type {string} */ token) => {
      calls.push('preset:' + cam.getName() + ':' + token);
      return {ok: true};
    },
    ptzSavePreset: async (/** @type {Camera} */ cam, /** @type {string} */ token) => {
      calls.push('savePreset:' + cam.getName() + ':' + token);
      return {ok: true};
    },
    ptzDeletePreset: async (/** @type {Camera} */ cam, /** @type {string} */ token) => {
      calls.push('deletePreset:' + cam.getName() + ':' + token);
      return {ok: true};
    },
    ptzCalibrate: async (/** @type {Camera} */ cam) => {
      calls.push('calibrate:' + cam.getName());
      return {ok: true};
    },
  };
  return {platform, calls};
}

describe('Session PTZ Coordinator (src/session/ptz.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('rejects unsupported cameras, disconnected WS, and critical non-charging battery', async () => {
    const fixedCam = new Camera({serial: 'SN0000002001', name: 'fixed_cam', mode: 'p2p', startup_snapshot: false});
    const ptzCam = new Camera({
      serial: 'SN0000002002',
      name: 'ptz_cam',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    const cams = [fixedCam, ptzCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));
    const {platform, calls} = createMockPtzPlatform({ready: true});
    orchestrator.initOrchestrator(cams, bySerial, () => false, {...buildRealSessionPorts(), eufyPlatform: platform});
    registerPtzSessionHooks();

    const unsupportedRes = await moveStep(fixedCam, 'left');
    assert.equal(unsupportedRes.ok, false);
    assert.equal(unsupportedRes.code, PTZ_RESULT_CODES.PTZ_NOT_SUPPORTED);

    platform.setReady(false);
    const offlineRes = await moveStep(ptzCam, 'left');
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.code, PTZ_RESULT_CODES.EUFY_DISCONNECTED);

    platform.setReady(true);
    ptzCam.applyTelemetryProperties({state: 1, battery: 3, chargingStatus: 0, batteryIsCharging: false}, false);
    const critRes = await moveStep(ptzCam, 'left');
    assert.equal(critRes.ok, false);
    assert.equal(critRes.code, PTZ_RESULT_CODES.CRITICAL_BATTERY);
    assert.deepEqual(calls, []);
  });

  it('wakes sleeping/cooldown cameras on PTZ, coalesces commands, and runs deferred command live', async () => {
    const cam = new Camera({
      serial: 'SN0000002003',
      name: 'wake_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, step_ms: 400, max_steps: 3},
    });
    cam.applyTelemetryProperties({state: 1, battery: 85, chargingStatus: 0}, false);
    const {platform, calls} = createMockPtzPlatform({ready: true});
    /** @type {number} */
    let frigateMaskSyncs = 0;
    const stubFrigate = {
      ...buildRealSessionPorts().frigate,
      syncFrigateMotionMasks: async () => {
        frigateMaskSyncs += 1;
      },
    };
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
      frigate: stubFrigate,
    });
    registerPtzSessionHooks();

    // Put camera into COOLDOWN first to verify PTZ wake bypasses viewer cooldown!
    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);
    cam.terminateSession(2000, 'idle');
    assert.equal(cam.getLogScope().state, SESSION_STATES.COOLDOWN);

    // First command wakes camera; rapid second command while startLiveStream is in-flight coalesces!
    const first = await moveStep(cam, 'left');
    assert.equal(first.ok, true);
    assert.equal(first.code, PTZ_RESULT_CODES.WAKING_QUEUED);

    const second = await gotoPreset(cam, '2');
    assert.equal(second.ok, true);
    assert.equal(second.code, PTZ_RESULT_CODES.WAKING_QUEUED);

    await flushAsync(10);
    assert.deepEqual(calls, ['startLiveStream:wake_ptz', 'preset:wake_ptz:2']);
    assert.equal(cam.getPtz().getLastPresetToken(), '2');
  });

  it('runs ACK-paced ContinuousMove with diagonal alternation, instant Stop, and detection settle', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    assert.deepEqual(resolveMoveDirections(-0.5, 0.4), ['left', 'up']);
    assert.deepEqual(resolveMoveDirections(0.8, 0), ['right']);
    assert.deepEqual(resolveMoveDirections(0, -1), ['down']);
    assert.deepEqual(resolveMoveDirections(0, 0), []);

    const cam = new Camera({
      serial: 'SN0000002004',
      name: 'loop_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, step_ms: 500, max_steps: 5},
    });
    const {platform, calls} = createMockPtzPlatform({ready: true});
    /** @type {string[]} */
    const maskEvents = [];
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();
    orchestratorContext.setDetectionPtzHooks({
      onPtzMoveStarted: (c) => {
        maskEvents.push('started:' + c.getName());
      },
      onPtzMoveSettled: (c) => {
        maskEvents.push('settled:' + c.getName());
      },
    });

    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);

    const startRes = await startContinuousMove(cam, {pan: -0.6, tilt: 0.6});
    assert.equal(startRes.ok, true);
    assert.deepEqual(calls, ['move:loop_ptz:left']);
    assert.deepEqual(maskEvents, ['started:loop_ptz']);

    t.mock.timers.tick(500);
    await flushAsync(4);
    assert.deepEqual(calls, ['move:loop_ptz:left', 'move:loop_ptz:up']);

    t.mock.timers.tick(500);
    await flushAsync(4);
    assert.deepEqual(calls, ['move:loop_ptz:left', 'move:loop_ptz:up', 'move:loop_ptz:left']);

    // Instant Stop must halt any future steps (0 post-stop steps) and notify detection after 1500ms settle.
    const stopRes = stopMove(cam);
    assert.equal(stopRes.ok, true);
    t.mock.timers.tick(1000);
    await flushAsync(4);
    assert.equal(calls.length, 3, '0 post-stop pan_and_tilt RPCs may fire after stopMove()');
    assert.deepEqual(maskEvents, ['started:loop_ptz']);

    t.mock.timers.tick(600);
    await flushAsync(4);
    assert.deepEqual(maskEvents, ['started:loop_ptz', 'settled:loop_ptz']);
  });

  it('caches and seeds per-preset privacy masks and auto-parks to home_preset on natural live stop', async () => {
    const rawCfg = {
      serial: 'SN0000002005',
      name: 'home_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, home_preset: 1},
      privacy_masks: [
        {
          id: 'wall_tv',
          target: 'television screen',
          detector: 'onnx',
          cover: 'black',
          frigate_mask: 'both',
        },
      ],
    };
    const tracker = new PrivacyMaskTracker(resolveCameraConfig(rawCfg), {cacheDir: '', width: 192, height: 108});
    tracker.applyPresetMaskSeed({wall_tv: [/** @type {const} */ ([0.1, 0.15, 0.2, 0.2])]}, 1000);
    const cam = new Camera(rawCfg, {frame: null, lastSeen: '', privacyMasks: tracker});
    cam.applyTelemetryProperties({state: 1, battery: 90, chargingStatus: 0}, false);

    const {platform, calls} = createMockPtzPlatform({ready: true});
    /** @type {number} */
    let frigateMaskSyncs = 0;
    const stubFrigate = {
      ...buildRealSessionPorts().frigate,
      syncFrigateMotionMasks: async () => {
        frigateMaskSyncs += 1;
      },
    };
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
      frigate: stubFrigate,
    });
    registerPtzSessionHooks();

    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);

    // Save preset 1 (records current locked masks [0.1, 0.15, 0.2, 0.2] under preset '1').
    const saved = await savePreset(cam, {token: '1', name: 'Home View'});
    assert.equal(saved.ok, true);

    // Move to preset 2, change mask position, then return to preset 1 and verify instant frame-1 mask seed!
    await gotoPreset(cam, '2');
    tracker.applyPresetMaskSeed({wall_tv: [/** @type {const} */ ([0.55, 0.35, 0.2, 0.2])]}, 2000);
    await gotoPreset(cam, '1');
    assert.deepEqual(tracker.getActiveMasks()[0].box, [0.1, 0.15, 0.2, 0.2]);
    assert.equal(frigateMaskSyncs, 1);

    // Pan away from home, then stop naturally -> auto-parks to preset '1' before stopLiveStream!
    await moveStep(cam, 'right');
    assert.equal(cam.getPtz().shouldAutoParkHome(), true);
    calls.length = 0;

    stop(cam, 'hold/view timer expired', {preemptedByViewer: false, initiator: 'bridge-timer'});
    await orchestrator.waitForStationTransitions();
    assert.deepEqual(calls, ['preset:home_ptz:1', 'stopLiveStream:home_ptz:bridge-timer']);
    assert.equal(cam.getPtz().shouldAutoParkHome(), false);

    // Also cover calibrate, gotoHome, setHomePosition, and deletePreset helpers.
    cam.beginSession('p2p', 9000, true);
    cam.getSession().setGotVideo(true);
    assert.equal((await calibrate(cam)).ok, true);
    assert.equal((await setHomePosition(cam, '2')).ok, true);
    assert.equal(cam.getPtz().getHomePreset(), 2);
    assert.equal((await gotoHome(cam)).ok, true);
    assert.equal((await deletePreset(cam, '2')).ok, true);
  });

  it('holds and coalesces PTZ commands across slow or failed HomeBase RTSP wakes until ready', async () => {
    // Regression: while HomeBase RTSP prepareRtspWake / startRtspStream is in-flight (or failed without video),
    // runHousekeepingTick and concurrent PTZ commands must NOT fire prematurely against a sleeping radio.
    const cam = new Camera({
      serial: 'SN0000002006',
      name: 'rtsp_wake_ptz',
      mode: 'rtsp',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    cam.applyTelemetryProperties(
      {state: 1, battery: 90, chargingStatus: 0, rtspStream: true, rtspStreamUrl: 'rtsp://192.0.2.10:554/live0'},
      false
    );

    const {platform: basePlatform, calls} = createMockPtzPlatform({ready: true});
    /** @type {() => void} */
    let releasePrepare = () => {};
    /** @type {(res: {ok: boolean, errorCode?: 'timeout'}) => void} */
    let resolveStartRtsp = () => {};
    const rtspPlatform = {
      ...basePlatform,
      prepareRtspWake: async (/** @type {Camera} */ c) => {
        calls.push('prepareRtspWake:' + c.getName());
        await new Promise((resolve) => {
          releasePrepare = () => resolve(undefined);
        });
      },
      startRtspStream: async (/** @type {Camera} */ c) => {
        calls.push('startRtspStream:' + c.getName());
        return new Promise((resolve) => {
          resolveStartRtsp = resolve;
        });
      },
      stopRtspStream: async (/** @type {Camera} */ c, /** @type {string} */ reason) => {
        calls.push('stopRtspStream:' + c.getName() + ':' + reason);
        return {ok: true};
      },
      setRtspEnabled: async () => ({ok: true}),
      ensureRtspUrl: async () => {},
      refreshMissingRtspUrl: async () => {},
    };
    const basePorts = buildRealSessionPorts();
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      eufyPlatform: rtspPlatform,
      media: {
        ...basePorts.media,
        startRtspDecoder: () => {
          calls.push('startRtspDecoder:' + cam.getName());
        },
        stopDecoder: async () => {},
      },
      frigate: {
        ...basePorts.frigate,
        checkPeriodicMaskSync: () => {},
      },
    });
    registerPtzSessionHooks();

    // 1. First PTZ command wakes RTSP and queues as WAKING_QUEUED
    const first = await moveStep(cam, 'left');
    assert.equal(first.ok, true);
    assert.equal(first.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    await flushAsync(6);
    assert.deepEqual(calls, ['prepareRtspWake:rtsp_wake_ptz']);

    // 2. While prepareRtspWake is in-flight: housekeeping tick must NOT replay, and second command must coalesce
    orchestrator.runHousekeepingTick(Date.now());
    await flushAsync(6);
    assert.deepEqual(calls, ['prepareRtspWake:rtsp_wake_ptz']);

    const second = await gotoPreset(cam, '3');
    assert.equal(second.ok, true);
    assert.equal(second.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    assert.deepEqual(calls, ['prepareRtspWake:rtsp_wake_ptz']);

    // 3. Advance into startRtspStream: if attempt 1 fails (!r.ok) with gotVideo=false, still do NOT replay!
    assert.ok(releasePrepare);
    releasePrepare();
    await flushAsync(6);
    assert.deepEqual(calls, ['prepareRtspWake:rtsp_wake_ptz', 'startRtspStream:rtsp_wake_ptz']);

    assert.ok(resolveStartRtsp);
    resolveStartRtsp({ok: false, errorCode: 'timeout'});
    await flushAsync(6);
    orchestrator.runHousekeepingTick(Date.now());
    await flushAsync(6);
    assert.equal(
      calls.some((c) => c.startsWith('move:') || c.startsWith('preset:')),
      false,
      'Failed startRtspStream with gotVideo=false must not replay deferred PTZ command prematurely'
    );

    // 4. Retry startRtspStream succeeds ({ok: true}) -> coalesced preset 3 fires once, and subsequent commands run live
    const retryPromise = startRtspStream(cam);
    await flushAsync(4);
    assert.ok(releasePrepare);
    releasePrepare();
    await flushAsync(4);
    assert.ok(resolveStartRtsp);
    resolveStartRtsp({ok: true});
    await retryPromise;
    await flushAsync(6);

    assert.deepEqual(
      calls.filter((c) => c.startsWith('move:') || c.startsWith('preset:')),
      ['preset:rtsp_wake_ptz:3']
    );

    const liveFollowUp = await moveStep(cam, 'right');
    assert.equal(liveFollowUp.ok, true);
    assert.equal(liveFollowUp.code, PTZ_RESULT_CODES.OK);
    assert.deepEqual(
      calls.filter((c) => c.startsWith('move:') || c.startsWith('preset:')),
      ['preset:rtsp_wake_ptz:3', 'move:rtsp_wake_ptz:right']
    );
  });

  it('withholds deferred PTZ replay after failed P2P startLiveStream until video flows or retry succeeds', async () => {
    // Regression: when initial P2P startLiveStream fails (!r.ok), clearing session.starting must NOT cause the next
    // housekeeping tick or follow-up PTZ request to fire until video flows or a retry succeeds.
    const cam = new Camera({
      serial: 'SN0000002007',
      name: 'p2p_fail_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true},
    });
    cam.applyTelemetryProperties({state: 1, battery: 90, chargingStatus: 0}, false);

    const {platform: basePlatform, calls} = createMockPtzPlatform({ready: true});
    let nextLiveOk = false;
    const p2pPlatform = {
      ...basePlatform,
      startLiveStream: async (/** @type {Camera} */ c) => {
        calls.push('startLiveStream:' + c.getName() + ':' + (nextLiveOk ? 'ok' : 'fail'));
        return nextLiveOk ? {ok: true} : {ok: false, errorCode: /** @type {const} */ ('timeout')};
      },
    };
    const basePorts = buildRealSessionPorts();
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      eufyPlatform: p2pPlatform,
      media: {
        ...basePorts.media,
        stopDecoder: async () => {},
      },
      frigate: {
        ...basePorts.frigate,
        checkPeriodicMaskSync: () => {},
      },
    });
    registerPtzSessionHooks();

    // 1. Initial startLiveStream fails -> housekeeping tick and second PTZ command must hold/coalesce
    const first = await moveStep(cam, 'up');
    assert.equal(first.ok, true);
    assert.equal(first.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    await flushAsync(8);
    assert.deepEqual(calls, ['startLiveStream:p2p_fail_ptz:fail']);
    assert.equal(cam.getSession().canBeginP2pStart(), true);
    assert.equal(cam.getSession().hasGotVideo(), false);

    orchestrator.runHousekeepingTick(Date.now());
    await flushAsync(6);
    assert.deepEqual(calls, ['startLiveStream:p2p_fail_ptz:fail']);

    const coalesced = await gotoPreset(cam, '4');
    assert.equal(coalesced.ok, true);
    assert.equal(coalesced.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    assert.deepEqual(calls, ['startLiveStream:p2p_fail_ptz:fail']);

    // 2. Once video begins flowing (setGotVideo(true)), housekeeping replays coalesced preset 4 once
    cam.getSession().setGotVideo(true);
    orchestrator.runHousekeepingTick(Date.now());
    await flushAsync(6);
    assert.deepEqual(calls, ['startLiveStream:p2p_fail_ptz:fail', 'preset:p2p_fail_ptz:4']);

    // 3. Also verify retry startLivestream({ok: true}) replays immediately even before Frame 0 decodes
    stop(cam, 'reset for retry test', {initiator: 'bridge'});
    await orchestrator.waitForStationTransitions();
    calls.length = 0;
    nextLiveOk = false;

    const retryWake = await moveStep(cam, 'down');
    assert.equal(retryWake.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    await flushAsync(8);
    assert.deepEqual(calls, ['startLiveStream:p2p_fail_ptz:fail']);

    nextLiveOk = true;
    await startLivestream(cam);
    await flushAsync(6);
    assert.deepEqual(calls, [
      'startLiveStream:p2p_fail_ptz:fail',
      'startLiveStream:p2p_fail_ptz:ok',
      'move:p2p_fail_ptz:down',
    ]);
  });

  it('Verify: hybrid direct rtsp_url + serial camera dispatches PTZ immediately without Wake-on-PTZ', async () => {
    const hybridCam = new Camera({
      name: 'nursery_hybrid_ptz',
      serial: 'T8352P0000002099',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, step_ms: 400, max_steps: 2},
    });
    const {platform, calls} = createMockPtzPlatform({ready: true});
    orchestrator.initOrchestrator([hybridCam], new Map([[hybridCam.getSerial(), hybridCam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();

    const res = await moveStep(hybridCam, 'left');
    assert.equal(res.ok, true);
    assert.equal(res.code, PTZ_RESULT_CODES.OK);
    assert.equal(hybridCam.isSessionActive(), false);
    assert.deepEqual(calls, ['move:nursery_hybrid_ptz:left']);
  });

  it('Regression: replays both pan and tilt for diagonal moveRelative after Wake-on-PTZ', async () => {
    const {moveRelative} = require('../../../src/session/ptz');
    assert.equal(typeof moveRelative, 'function');
    const cam = new Camera({
      serial: 'SN0000002102',
      name: 'diag_rel_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, step_ms: 400, max_steps: 2},
    });
    const {platform, calls} = createMockPtzPlatform({ready: true});
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();

    const queued = await moveRelative(cam, {pan: 0.4, tilt: -0.3}, 1000);
    assert.equal(queued.ok, true);
    assert.equal(queued.code, PTZ_RESULT_CODES.WAKING_QUEUED);
    assert.equal(queued.queued, true);
    await flushAsync(8);
    assert.deepEqual(calls, ['startLiveStream:diag_rel_ptz', 'move:diag_rel_ptz:right', 'move:diag_rel_ptz:down']);
  });

  it('Regression: steps hybrid RTSP continuous move without hold extension and clears moving state', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const hybridCam = new Camera({
      name: 'nursery_cont_ptz',
      serial: 'T8352P0000002103',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, step_ms: 400, max_steps: 2},
    });
    let holdExtensions = 0;
    const origExtend = hybridCam.extendActiveHold.bind(hybridCam);
    hybridCam.extendActiveHold = (now) => {
      holdExtensions += 1;
      return origExtend(now);
    };
    const {platform, calls} = createMockPtzPlatform({ready: true});
    /** @type {string[]} */
    const maskEvents = [];
    orchestrator.initOrchestrator([hybridCam], new Map([[hybridCam.getSerial(), hybridCam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();
    orchestratorContext.setDetectionPtzHooks({
      onPtzMoveStarted: (c) => {
        maskEvents.push('started:' + c.getName());
      },
      onPtzMoveSettled: (c) => {
        maskEvents.push('settled:' + c.getName());
      },
    });

    assert.equal(hybridCam.getSession().isActiveLive(), false);
    const startRes = await startContinuousMove(hybridCam, {pan: 0.6});
    assert.equal(startRes.ok, true);
    assert.deepEqual(calls, ['move:nursery_cont_ptz:right']);
    assert.equal(hybridCam.getPtz().isMoving(), true);
    assert.equal(holdExtensions, 0);

    t.mock.timers.tick(400);
    await flushAsync(4);
    assert.deepEqual(calls, ['move:nursery_cont_ptz:right', 'move:nursery_cont_ptz:right']);
    assert.equal(hybridCam.getPtz().isMoving(), false);
    assert.equal(holdExtensions, 0);

    t.mock.timers.tick(1600);
    await flushAsync(4);
    assert.deepEqual(maskEvents, ['started:nursery_cont_ptz', 'settled:nursery_cont_ptz']);
  });

  it('Regression: clears moving state and schedules settle when non-hybrid live session drops mid-move', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const cam = new Camera({
      serial: 'SN0000002104',
      name: 'drop_cont_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, step_ms: 400, max_steps: 4},
    });
    const {platform, calls} = createMockPtzPlatform({ready: true});
    /** @type {string[]} */
    const maskEvents = [];
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();
    orchestratorContext.setDetectionPtzHooks({
      onPtzMoveStarted: (c) => {
        maskEvents.push('started:' + c.getName());
      },
      onPtzMoveSettled: (c) => {
        maskEvents.push('settled:' + c.getName());
      },
    });

    cam.beginSession('p2p', 1000, true);
    cam.getSession().setGotVideo(true);

    const startRes = await startContinuousMove(cam, {pan: 0.6});
    assert.equal(startRes.ok, true);
    assert.deepEqual(calls, ['move:drop_cont_ptz:right']);
    assert.equal(cam.getPtz().isMoving(), true);

    cam.endSession(1200);
    assert.equal(cam.getSession().isActiveLive(), false);

    t.mock.timers.tick(400);
    await flushAsync(4);
    assert.deepEqual(calls, ['move:drop_cont_ptz:right']);
    assert.equal(cam.getPtz().isMoving(), false);

    t.mock.timers.tick(1600);
    await flushAsync(4);
    assert.deepEqual(maskEvents, ['started:drop_cont_ptz', 'settled:drop_cont_ptz']);
  });

  it('Verify: hybrid direct-RTSP PTZ stop does not mark home reached when auto-park RPC is skipped', async () => {
    const cam = new Camera({
      serial: 'SN0000002105',
      name: 'hybrid_park_ptz',
      rtsp_url: 'rtsp://127.0.0.1:8554/nursery',
      ptz: {enabled: true, auto_park_home: true, home_preset: 1, step_ms: 400},
    });
    assert.equal(cam.isRtspDirect(), true);
    assert.equal(cam.usesEufyPtz(), true);
    assert.equal(cam.usesEufyWs(), false);
    const {platform, calls} = createMockPtzPlatform({ready: true});
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, {
      ...buildRealSessionPorts(),
      eufyPlatform: platform,
    });
    registerPtzSessionHooks();

    cam.beginSession('rtsp', 1000, false);
    cam.getSession().setGotVideo(true);
    await moveStep(cam, 'right');
    assert.equal(cam.getPtz().shouldAutoParkHome(), true);
    calls.length = 0;

    stop(cam, 'manual stop', {preemptedByViewer: false, initiator: 'bridge-manual'});
    await orchestrator.waitForStationTransitions();

    assert.deepEqual(calls, []);
    assert.equal(
      cam.getPtz().shouldAutoParkHome(),
      true,
      'must not mark home preset reached when wake.js skips enqueueStopStationTeardown for direct RTSP'
    );
  });
});
