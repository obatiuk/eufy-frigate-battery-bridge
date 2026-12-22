// Verify: go2rtc /api/streams viewer polling, dashboard-grid wake suppression, same-station P2P switching,
// and observe-only producer stall detection in src/adapters/go2rtc/viewers.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for go2rtc bulk stream polling, VIEWER_BLOCKER_GUARDS classification,
 * direct rtsp_url grid handling, and recorder sentinel reuse (src/adapters/go2rtc/viewers.js).
 */
'use strict';

const {beforeEach, afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {installDefaultFetchStub} = require('../../../helpers/service-mocks');
const {log, initLogger} = require('../../../../src/infra/logger');
const {Camera} = require('../../../../src/domain/camera');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../../src/infra/upstream-health');
const {
  configureGo2rtcViewerHooks,
  resetGo2rtcViewerHooks,
  isGo2rtcConnected,
  classifyViewerAction,
  parseGo2rtcStreamTable,
  unpackGo2rtcStreamObsRecord,
  pollViewers,
} = require('../../../../src/adapters/go2rtc/viewers');

installDefaultFetchStub();

const NOOP = () => {};

beforeEach(() => {
  configureUpstreamHealthHooks({onRenderCards: NOOP, onPushFrame: NOOP});
  configureGo2rtcViewerHooks({
    onPushFrame: NOOP,
    onSeedOfflineSnapshots: NOOP,
  });
});

afterEach(() => {
  resetGo2rtcViewerHooks();
  resetUpstreamHealthHooks();
  mock.timers.reset();
});

describe('go2rtc Bulk Viewer Polling & Classification (src/adapters/go2rtc/viewers.js)', () => {
  it('polls go2rtc once for all cameras through the bulk streams endpoint and ignores unrelated streams', async () => {
    // Verify: viewer detection costs one go2rtc request per tick regardless of camera count, picks each camera's
    // consumers by stream name, ignores streams the bridge does not own, treats a stream that is not registered yet
    // as having no consumers (not as a go2rtc outage), and still reports an outage when the single request fails.
    const pollCams = [1, 2, 3].map(
      (n) => new Camera({serial: 'T8161T771000000' + n, name: 'poll_bulk_' + n, mode: 'rtsp'})
    );
    const hooks = {
      isShuttingDown: () => false,
      fetchAllCameraTelemetry: () => {},
      stopCam: () => {},
      triggerCam: () => {},
    };
    /** @type {string[]} */
    const requestedUrls = [];
    const origFetch = global.fetch;
    try {
      global.fetch = async (url) => {
        requestedUrls.push(String(url));
        throw new Error('connect ECONNREFUSED');
      };
      await pollViewers(pollCams, hooks);
      assert.equal(requestedUrls.length, 1, 'a failing go2rtc must cost a single request, not one per camera');
      assert.equal(
        pollCams.every((c) => c.getTelemetry().isGo2rtcConnected()),
        false,
        'one failed bulk request marks go2rtc down for every camera'
      );

      requestedUrls.length = 0;
      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          requestedUrls.push(String(url));
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {
                  poll_bulk_1: {producers: [], consumers: []},
                  poll_bulk_3: {
                    producers: [{url: 'rtsp://user:pw@192.0.2.9:554/live'}],
                    consumers: [{id: 'viewer-bulk-3', user_agent: 'Mozilla/5.0', format_name: 'mse'}],
                  },
                  unrelated_frigate_cam: {
                    consumers: [{id: 'viewer-unrelated', user_agent: 'Mozilla/5.0', format_name: 'mse'}],
                  },
                };
              },
            })
          );
        }
      );
      await pollViewers(pollCams, hooks);
      assert.equal(requestedUrls.length, 1);
      assert.ok(requestedUrls[0].endsWith('/api/streams'), 'must use the bulk endpoint without a src filter');
      assert.equal(pollCams[2].hasRegisteredViewer('viewer-bulk-3'), true);
      assert.equal(pollCams[0].hasRegisteredViewer('viewer-bulk-3'), false);
      assert.equal(pollCams[1].hasRegisteredViewer('viewer-bulk-3'), false);
      assert.equal(
        pollCams.some((c) => c.hasRegisteredViewer('viewer-unrelated')),
        false,
        'consumers of streams the bridge does not own must be ignored'
      );
      assert.equal(
        pollCams.every((c) => c.getTelemetry().isGo2rtcConnected()),
        true,
        'a stream missing from the response (poll_bulk_2) is not a go2rtc outage'
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  it('warns once when go2rtc answers with an unusable stream list so missed viewers are never silent', async () => {
    // Verify: a reachable go2rtc whose reply is not a stream table (wrong shape or unreadable body) must not look
    // like "nobody is watching"; it is logged once per episode and re-armed after a good reply.
    const shapeCam = new Camera({serial: 'T8161T7720000001', name: 'poll_shape_cam', mode: 'rtsp'});
    const hooks = {
      isShuttingDown: () => false,
      fetchAllCameraTelemetry: () => {},
      stopCam: () => {},
      triggerCam: () => {},
    };
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    const origFetch = global.fetch;
    log.warn = (scope, ...args) => {
      warnings.push(String(scope) + ': ' + args.join(' '));
    };
    const replyWith = (/** @type {unknown} */ body) => {
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return body;
              },
            })
          )
      );
    };
    const unusableWarnings = () => warnings.filter((w) => w.includes('unusable stream list')).length;
    try {
      replyWith([]);
      await pollViewers([shapeCam], hooks);
      await pollViewers([shapeCam], hooks);
      assert.equal(unusableWarnings(), 1, 'repeated unusable replies must warn once');
      assert.equal(shapeCam.getTelemetry().isGo2rtcConnected(), true, 'a reachable go2rtc is not an outage');

      replyWith({poll_shape_cam: {consumers: []}});
      await pollViewers([shapeCam], hooks);
      assert.equal(unusableWarnings(), 1);

      replyWith(null);
      await pollViewers([shapeCam], hooks);
      assert.equal(unusableWarnings(), 2, 'a new episode after a good reply must warn again');
    } finally {
      log.warn = origWarn;
      global.fetch = origFetch;
    }
  });

  it(
    'classifies all 6 go2rtc viewer connection branches (wake, extend, grid, live-join, ' +
      'motion-blocked, eco-blocked, cooldown)',
    () => {
      // Verify: classifies all 6 go2rtc viewer connection branches (wake, extend, grid, live-join, motion-blocked,
      // eco-blocked, cooldown).
      // 1. Sleeping camera + single viewer -> wakes the camera
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: true, actionDesc: 'waking the camera'}
      );

      // 2. Active live-view session -> extends active live view
      assert.deepEqual(
        classifyViewerAction({
          camActive: true,
          alreadyViewing: true,
          isDashboardGrid: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: true, actionDesc: 'extending active live view'}
      );

      // 3. Multi-camera dashboard grid view -> ignored
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: true,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, multi-camera dashboard grid view'}
      );

      // 4. Camera active on motion or backfill download (!alreadyViewing) -> joined while live, does not extend it
      assert.deepEqual(
        classifyViewerAction({
          camActive: true,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'joined while live, does not extend it'}
      );

      // 5. Blocked by another P2P camera with active motion on the same station
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByP2pMotion: true,
          activeMotionCamName: 'front_doorbell',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, front_doorbell is active with P2P motion/event'}
      );

      // 6. Blocked by Low-Battery Economy Mode
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: true,
          batteryPct: 12,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, camera is in low-battery economy mode (12%)'}
      );

      // 7. Blocked by post-sleep viewer cooldown
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: true,
        }),
        {asked: false, actionDesc: 'ignored, camera just went to sleep (cooldown)'}
      );

      // 8. Blocked because camera is offline / battery depleted
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByOffline: true,
          offlineReason: 'battery depleted (0%)',
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 0,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, camera is offline (battery depleted (0%))'}
      );

      // 9. Blocked while IDLE with a pending HomeBase BackfillJob
      assert.deepEqual(
        classifyViewerAction({
          camActive: false,
          alreadyViewing: false,
          isDashboardGrid: false,
          blockedByBackfill: true,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: false,
          batteryPct: 80,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, waiting for HomeBase clip backfill'}
      );
    }
  );

  it(
    'keeps direct rtsp_url cameras active and connects idle direct rtsp_url cameras in ' +
      'multi-camera dashboard grids',
    async () => {
      // Verify: keeps direct rtsp_url cameras active and connects idle direct rtsp_url cameras in multi-camera
      // dashboard grids.
      // Constant-stream rtsp_url cameras must never log 'ignored, multi-camera dashboard grid view' or
      // 'joined while live, does not extend it', and must connect immediately when IDLE even in a multi-camera grid.
      const batteryGridCam = new Camera({
        serial: 'T8161T4444444444',
        name: 'yard_battery_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000001',
      });
      const directActiveCam = new Camera({
        name: 'baby_crib_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/baby_crib',
      });
      const directIdleCam = new Camera({
        name: 'baby_playroom_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/baby_playroom',
      });
      directActiveCam.prepareRtspDirectStart(50000);
      directActiveCam.markRtspFrameReceived(50500);

      /** @type {string[]} */
      const capturedLogs = [];
      /** @type {string[]} */
      const triggeredCams = [];
      const origFetch = global.fetch;
      const origStdoutWrite = process.stdout.write;
      const origLogLevel = process.env.BRIDGE_LOG_LEVEL || 'error';
      initLogger('info');
      process.stdout.write = (chunk) => {
        capturedLogs.push(String(chunk));
        return true;
      };
      try {
        global.fetch = /** @type {typeof fetch} */ (
          async () =>
            /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {
                    yard_battery_cam: {consumers: [{id: 'v-yard', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
                    baby_crib_cam: {consumers: [{id: 'v-crib', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
                    baby_playroom_cam: {consumers: [{id: 'v-play', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
                  };
                },
              })
            )
        );

        await pollViewers([batteryGridCam, directActiveCam, directIdleCam], {
          isShuttingDown: () => false,
          fetchAllCameraTelemetry: async () => {},
          stopCam: () => {},
          triggerCam: (cam) => {
            triggeredCams.push(cam.getName());
          },
        });
      } finally {
        process.stdout.write = origStdoutWrite;
        initLogger(origLogLevel);
        global.fetch = origFetch;
        directActiveCam.endSession(55000, {hadVideo: true, preemptedByViewer: false, closedMode: 'rtsp'});
      }

      const logText = capturedLogs.join('');
      assert.equal(
        logText.includes(
          '[yard_battery_cam] [IDLE] viewer connected (mse) - ignored, multi-camera dashboard grid view'
        ),
        true,
        'Sleeping battery camera in mixed dashboard grid must still be ignored'
      );
      assert.equal(
        logText.includes('[baby_crib_cam]') &&
          logText.includes('multi-camera dashboard grid view') &&
          capturedLogs.some((l) => l.includes('[baby_crib_cam]') && l.includes('multi-camera dashboard grid view')),
        false,
        'Active direct rtsp_url camera must never log multi-camera dashboard grid view'
      );
      assert.equal(
        capturedLogs.some((l) => l.includes('[baby_playroom_cam]') && l.includes('multi-camera dashboard grid view')),
        false,
        'Idle direct rtsp_url camera must never log multi-camera dashboard grid view'
      );
      assert.equal(
        capturedLogs.some((l) => l.includes('[baby_crib_cam]') && l.includes('streaming direct RTSP')),
        true,
        'Active direct rtsp_url camera must log streaming direct RTSP'
      );
      assert.equal(
        capturedLogs.some((l) => l.includes('[baby_playroom_cam]') && l.includes('connecting direct RTSP stream')),
        true,
        'Idle direct rtsp_url camera must log connecting direct RTSP stream'
      );
      assert.deepEqual(
        triggeredCams,
        ['baby_playroom_cam'],
        'Only the idle direct rtsp_url camera should be triggered to start pulling RTSP'
      );
    }
  );

  it(
    'evaluates classifyViewerAction through frozen VIEWER_BLOCKER_GUARDS so asked and ' + 'actionDesc never diverge',
    () => {
      // Verify: VIEWER_BLOCKER_GUARDS unifies viewer wake classification onto an ordered frozen guard list so asked
      // and actionDesc share
      // one evaluation path across all blocker combinations, including active viewer sessions blocked by eco/motion.
      const {VIEWER_BLOCKER_GUARDS} = require('../../../../src/adapters/go2rtc/viewers');

      assert.equal(Array.isArray(VIEWER_BLOCKER_GUARDS), true);
      assert.equal(Object.isFrozen(VIEWER_BLOCKER_GUARDS), true);
      assert.equal(VIEWER_BLOCKER_GUARDS.length, 7);
      for (const guard of VIEWER_BLOCKER_GUARDS) {
        assert.equal(Object.isFrozen(guard), true);
        assert.equal(typeof guard.id, 'string');
        assert.equal(typeof guard.matches, 'function');
        assert.equal(typeof guard.describe, 'function');
      }

      // Active viewing session blocked by eco or station P2P motion must report the actual blocker
      // rather than joined-while-live.
      assert.deepEqual(
        classifyViewerAction({
          camActive: true,
          alreadyViewing: true,
          isDashboardGrid: false,
          blockedByOffline: false,
          blockedByBackfill: false,
          blockedByP2pMotion: false,
          activeMotionCamName: '',
          blockedByEco: true,
          batteryPct: 14,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, camera is in low-battery economy mode (14%)'}
      );
      assert.deepEqual(
        classifyViewerAction({
          camActive: true,
          alreadyViewing: true,
          isDashboardGrid: false,
          blockedByOffline: false,
          blockedByBackfill: false,
          blockedByP2pMotion: true,
          activeMotionCamName: 'porch',
          blockedByEco: false,
          batteryPct: 85,
          inCooldown: false,
        }),
        {asked: false, actionDesc: 'ignored, porch is active with P2P motion/event'}
      );

      // Exhaustive truth-table check across all 2^8 = 256 non-direct viewer flag combinations
      const flags = [
        'camActive',
        'alreadyViewing',
        'isDashboardGrid',
        'blockedByOffline',
        'blockedByBackfill',
        'blockedByP2pMotion',
        'blockedByEco',
        'inCooldown',
      ];
      for (let mask = 0; mask < 1 << flags.length; mask++) {
        /** @type {import('../../../../src/adapters/go2rtc/viewers').ViewerActionParams} */
        const params = {offlineReason: 'offline', activeMotionCamName: 'other_cam', batteryPct: 15};
        flags.forEach((flag, idx) => {
          params[flag] = Boolean(mask & (1 << idx));
        });
        const res = classifyViewerAction(params);
        const firstGuard = VIEWER_BLOCKER_GUARDS.find((g) => g.matches(params));
        assert.equal(Object.isFrozen(res), true);
        assert.equal(res.asked, !firstGuard);
        if (firstGuard) {
          assert.equal(res.actionDesc, firstGuard.describe(params));
        } else {
          assert.equal(res.actionDesc, params.camActive ? 'extending active live view' : 'waking the camera');
        }
      }
    }
  );

  it('skips unmanaged streams, filters recorder consumers before allocation, and fast-paths idle polls', async (t) => {
    // Verify: parseGo2rtcStreamTable(json, allowedStreamNames) skips unmanaged streams and non-human
    // consumers before allocating objects, and idle pollViewers ticks avoid Array.prototype.filter churn.
    const allowed = new Set(['porch', 'driveway', 'idle_cam']);
    const parsed = parseGo2rtcStreamTable(
      {
        porch: {
          consumers: [
            {id: 101, user_agent: 'Mozilla/5.0', format_name: 'webrtc', remote_addr: '198.51.100.4'},
            {id: 'rec-1', user_agent: 'FFmpeg Frigate'},
          ],
        },
        driveway: {
          consumers: [
            {id: 'rec-2', user_agent: 'FFmpeg Frigate'},
            {id: 'rec-3', user_agent: 'go2rtc/1.9.4'},
          ],
        },
        idle_cam: {consumers: []},
        unmanaged_sub: {
          consumers: [{id: 999, user_agent: 'Mozilla/5.0', format_name: 'mse'}],
        },
      },
      allowed
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal('unmanaged_sub' in parsed.streams, false, 'Unmanaged streams must be skipped');
      assert.equal(parsed.streams.porch.consumers.length, 1);
      assert.equal(parsed.streams.porch.consumers[0].id, 101);
      assert.equal(parsed.streams.driveway.consumers.length, 0);
      assert.equal(
        parsed.streams.driveway.consumers,
        parsed.streams.idle_cam.consumers,
        'Empty human consumer lists must reuse a shared frozen empty array'
      );
    }

    const camA = new Camera({serial: 'SN0000000711', name: 'idle_poll_a', mode: 'rtsp'});
    const camB = new Camera({serial: 'SN0000000712', name: 'idle_poll_b', mode: 'p2p'});
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return {
                idle_poll_a: {consumers: [{id: 'rec-a', user_agent: 'FFmpeg Frigate'}]},
                idle_poll_b: {consumers: [{id: 'rec-b', user_agent: 'go2rtc/1.9.4'}]},
                extra_frigate_stream: {consumers: [{id: 'v-extra', user_agent: 'Mozilla/5.0'}]},
              };
            },
          })
        )
    );
    const pruneA = t.mock.method(camA, 'pruneDisconnectedViewers');
    const pruneB = t.mock.method(camB, 'pruneDisconnectedViewers');
    try {
      await pollViewers([camA, camB], {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: () => {},
      });
      assert.equal(pruneA.mock.callCount(), 0, 'Idle zero-viewer pollViewers tick must skip pruneDisconnectedViewers');
      assert.equal(pruneB.mock.callCount(), 0, 'Idle zero-viewer pollViewers tick must skip pruneDisconnectedViewers');

      // Recorder-only stream must still report totalConsumers > 0 to notifyEncoderConsumersObserved, and replacing a
      // camera in-place inside the same cams array (same length) must invalidate streamNamesByCamList.
      const camC = new Camera({serial: 'SN0000000713', name: 'replaced_cam_c', mode: 'rtsp'});
      const mutableCams = [camA];
      /** @type {string[]} */
      const triggeredNames = [];
      const observedCounts = /** @type {number[]} */ ([]);
      t.mock.method(camA, 'notifyEncoderConsumersObserved', (/** @type {number} */ count) => {
        observedCounts.push(count);
        return false;
      });
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {
                  idle_poll_a: {consumers: [{id: 'rec-a', user_agent: 'FFmpeg Frigate'}]},
                  replaced_cam_c: {
                    consumers: [{id: 501, user_agent: 'Mozilla/5.0', format_name: 'webrtc', remote_addr: '192.0.2.9'}],
                  },
                };
              },
            })
          )
      );
      await pollViewers(mutableCams, {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: (c) => triggeredNames.push(c.getName()),
      });
      assert.deepEqual(observedCounts, [1], 'Internal recorder must still notify encoder consumer count > 0');

      mutableCams.splice(0, 1, camC);
      await pollViewers(mutableCams, {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: (c) => triggeredNames.push(c.getName()),
      });
      assert.deepEqual(
        triggeredNames,
        ['replaced_cam_c'],
        'In-place camera replacement of equal length must refresh allowed stream names and wake replaced_cam_c'
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  it('preserves exact totalConsumers on multi-recorder streams via 1..4 sentinels and >4 fallback', async (t) => {
    // Verify: parseGo2rtcStreamTable reuses pre-frozen recorder-only sentinels for counts 1..4 and returns exact
    // frozen {consumers: EMPTY_CONSUMERS, totalConsumers} above 4 without clamping multi-recorder streams to 1.
    const makeRecorders = (/** @type {number} */ count) =>
      Array.from({length: count}, (_, idx) => ({
        id: 'rec-' + idx,
        user_agent: idx % 2 === 0 ? 'FFmpeg Frigate' : 'go2rtc/1.9.4',
      }));
    const payload = {
      rec0: {consumers: []},
      rec1: {consumers: makeRecorders(1)},
      rec2: {consumers: makeRecorders(2)},
      rec3: {consumers: makeRecorders(3)},
      rec4: {consumers: makeRecorders(4)},
      rec5: {consumers: makeRecorders(5)},
    };
    const first = parseGo2rtcStreamTable(payload);
    const second = parseGo2rtcStreamTable(payload);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.equal(first.streams.rec0.totalConsumers, 0);
      assert.equal(first.streams.rec1.totalConsumers, 1);
      assert.equal(first.streams.rec2.totalConsumers, 2);
      assert.equal(first.streams.rec3.totalConsumers, 3);
      assert.equal(first.streams.rec4.totalConsumers, 4);
      assert.equal(first.streams.rec5.totalConsumers, 5);

      for (const key of ['rec0', 'rec1', 'rec2', 'rec3', 'rec4', 'rec5']) {
        assert.equal(Object.isFrozen(first.streams[key]), true, key + ' stream info must be frozen');
        assert.equal(first.streams[key].consumers, first.streams.rec0.consumers, key + ' must share EMPTY_CONSUMERS');
      }
      for (const sentinelKey of ['rec0', 'rec1', 'rec2', 'rec3', 'rec4']) {
        assert.equal(
          first.streams[sentinelKey],
          second.streams[sentinelKey],
          sentinelKey + ' must reuse pre-frozen recorder-only sentinel identity'
        );
      }
    }

    const multiRecCam = new Camera({serial: 'SN0000000719', name: 'multi_rec_cam', mode: 'rtsp'});
    /** @type {number[]} */
    const observedTotals = [];
    t.mock.method(multiRecCam, 'notifyEncoderConsumersObserved', (/** @type {number} */ total) => {
      observedTotals.push(total);
      return false;
    });
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return {multi_rec_cam: {consumers: makeRecorders(3)}};
            },
          })
        )
    );
    try {
      await pollViewers([multiRecCam], {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: () => {},
      });
      assert.deepEqual(observedTotals, [3], 'pollViewers must pass exact multi-recorder totalConsumers to camera');
    } finally {
      global.fetch = origFetch;
    }
  });

  it(
    'emits GO2RTC_STREAM_OBS on pollViewers with Frigate consumer ID reset and ' + 'User-Agent interning without IPs',
    async () => {
      // Verify: when TRACE_ENABLED is true, pollViewers inspects raw json[streamName] (0 extra HTTP calls) to emit
      // GO2RTC_STREAM_OBS with producer/Frigate/human counts, Frigate ID reset anomaly, and IP-free User-Agent strings.
      const fs = require('node:fs');
      const path = require('node:path');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'go2rtc-trace-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
          /** @type {typeof import('../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          const origFetch = global.fetch;
          try {
            isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
              require('../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
              require('../../../../src/domain/camera')
            );
            const isolatedViewers = /** @type {typeof import('../../../../src/adapters/go2rtc/viewers')} */ (
              require('../../../../src/adapters/go2rtc/viewers')
            );

            assert.equal(isolatedTrace.TRACE_ENABLED, true);
            assert.equal(typeof isolatedViewers.unpackGo2rtcStreamObsRecord, 'function');
            const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;

            const cam = new IsolatedCamera({serial: 'SN0000000744', name: 'porch_obs_cam', mode: 'rtsp'});
            cam.getFrames().setTraceCamId(2);

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'adaptive',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            const hooks = {
              isShuttingDown: () => false,
              fetchAllCameraTelemetry: () => {},
              stopCam: () => {},
              triggerCam: () => {},
              onPushFrame: () => {},
              onSeedOfflineSnapshots: () => {},
            };

            let fetchCount = 0;
            /** @type {Record<string, unknown>} */
            let currentPayload = {
              porch_obs_cam: {
                producers: [{id: 10, format_name: 'rtsp', bytes_recv: 65536}],
                consumers: [
                  {
                    id: 'frigate-conn-101',
                    user_agent: 'FFmpeg Frigate/0.18.0',
                    format_name: 'rtsp',
                    remote_addr: '198.51.100.10:50120',
                  },
                ],
              },
            };

            global.fetch = /** @type {typeof fetch} */ (
              async () => {
                fetchCount += 1;
                return /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: true,
                    status: 200,
                    async json() {
                      return currentPayload;
                    },
                  })
                );
              }
            );

            // Poll 1: steady Frigate consumer (adaptive window stays closed)
            await isolatedViewers.pollViewers([cam], hooks);
            assert.equal(fetchCount, 1);
            const firstSummary = isolatedTrace.getTraceSummary();
            assert.equal(firstSummary.enabled && firstSummary.window_active, false);

            // Poll 2: Frigate consumer ID resets ('frigate-conn-101' -> 'frigate-conn-202') + probe & human MSE
            currentPayload = {
              porch_obs_cam: {
                producers: [{id: 10, format_name: 'rtsp', bytes_recv: 131072}],
                consumers: [
                  {
                    id: 'frigate-conn-202',
                    user_agent: 'FFmpeg Frigate/0.18.0',
                    format_name: 'rtsp',
                    remote_addr: '198.51.100.10:50999',
                  },
                  {
                    id: 801,
                    user_agent: 'Mozilla/5.0',
                    format_name: 'mse',
                    remote_addr: '203.0.113.77:61400',
                  },
                  {
                    id: 802,
                    user_agent: 'Blackbox Exporter/0.25.0',
                    format_name: 'rtsp',
                    remote_addr: '192.0.2.88:44321',
                  },
                ],
              },
            };
            await isolatedViewers.pollViewers([cam], hooks);
            assert.equal(fetchCount, 2, 'pollViewers must perform 0 extra HTTP requests when TRACE_ENABLED is true');
            const secondSummary = isolatedTrace.getTraceSummary();
            assert.equal(secondSummary.enabled && secondSummary.window_active, true);

            await isolatedTrace.closeTraceSession();
            isolatedTrace = null;

            const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
            const headerLen = ebtrBuf.readUInt32LE(8);
            const recordsOffset = 12 + headerLen;
            /**
             * @type {Array<{
             *   eventId: number,
             *   camId: number,
             *   flags: number,
             *   corrId: number,
             *   v0: number,
             *   v1: number,
             *   v2: number,
             *   v3: number,
             * }>}
             */
            const records = [];
            for (let off = recordsOffset; off < ebtrBuf.length; off += 32) {
              records.push({
                eventId: ebtrBuf.readUInt16LE(off + 8),
                camId: ebtrBuf.readUInt8(off + 10),
                flags: ebtrBuf.readUInt8(off + 11),
                corrId: ebtrBuf.readUInt32LE(off + 12),
                v0: ebtrBuf.readInt32LE(off + 16),
                v1: ebtrBuf.readInt32LE(off + 20),
                v2: ebtrBuf.readInt32LE(off + 24),
                v3: ebtrBuf.readInt32LE(off + 28),
              });
            }

            const obsRecs = records.filter((r) => r.eventId === TRACE_EVENTS.GO2RTC_STREAM_OBS);
            assert.equal(obsRecs.length, 2);
            assert.equal(obsRecs[0].camId, 2);
            assert.equal(obsRecs[1].camId, 2);

            const obs1 = unpackGo2rtcStreamObsRecord(obsRecs[0]);
            const obs2 = unpackGo2rtcStreamObsRecord(obsRecs[1]);

            assert.equal(obs1.producerCount, 1);
            assert.equal(obs1.producerRecvKB, 64);
            assert.equal(obs1.frigateConsumerCount, 1);
            assert.notEqual(obs1.frigateConsumerIdHash, 0);
            assert.equal(obs1.humanConsumerCount, 0);
            assert.equal(obs1.consumerStrId, 0);
            assert.equal(obs1.frigateIdReset, false);

            assert.equal(obs2.producerCount, 1);
            assert.equal(obs2.producerRecvKB, 128);
            assert.equal(obs2.frigateConsumerCount, 1);
            assert.notEqual(obs2.frigateConsumerIdHash, 0);
            assert.notEqual(
              obs2.frigateConsumerIdHash,
              obs1.frigateConsumerIdHash,
              'Frigate ID reset must change hash'
            );
            assert.equal(obs2.humanConsumerCount, 2);
            assert.ok(obs2.consumerStrId > 0);
            assert.equal(obs2.frigateIdReset, true);
            assert.ok((obsRecs[1].flags & TRACE_FLAGS.ANOMALY) !== 0);

            const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
            assert.equal(stringsText.includes('Mozilla/5.0'), true);
            assert.equal(stringsText.includes('mse'), true);
            assert.equal(stringsText.includes('Blackbox Exporter/0.25.0'), true);
            assert.equal(stringsText.includes('198.51.100.10'), false, 'Must never intern Frigate remote_addr IP');
            assert.equal(stringsText.includes('203.0.113.77'), false, 'Must never intern viewer remote_addr IP');
            assert.equal(stringsText.includes('192.0.2.88'), false, 'Must never intern probe remote_addr IP');
          } finally {
            global.fetch = origFetch;
            if (isolatedTrace) {
              await isolatedTrace.closeTraceSession();
            }
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'tracks observe-only go2rtc producer stalls with TRACE disabled, deduplicated WARN, ' +
      'recovery INFO, and outage suppression',
    async (t) => {
      // Verify: pollViewers reuses summarizeGo2rtcProducers on GET /api/streams with zero extra HTTP calls even when
      // TRACE_ENABLED is false: (a) healthy climbing bytes_recv stays silent, (b) producerCount === 0 for >= 15s emits
      // WARN once with zero encoder kills, (c) frozen bytes_recv for >= 30s warns once, stays latched when producer
      // drops to 0, and emits INFO once on recovery, and (d) unreachable go2rtc suppresses false stall warnings.
      t.mock.timers.enable({apis: ['Date'], now: 1000});
      const cam = new Camera({serial: 'SN0000000755', name: 'stall_obs_cam', mode: 'rtsp'});
      let killCount = 0;
      const enc = {
        pid: 9001,
        exitCode: null,
        signalCode: null,
        stdin: {writable: true, writableNeedDrain: false, write: () => true},
        kill: () => {
          killCount += 1;
          return true;
        },
      };
      cam.attachEncoder(enc, 1000);

      /** @type {string[]} */
      const warnings = [];
      /** @type {string[]} */
      const infos = [];
      const origWarn = log.warn;
      const origInfo = log.info;
      const origFetch = global.fetch;
      let fetchCalls = 0;
      /** @type {Record<string, unknown>|'unreachable'} */
      let nextReply = {stall_obs_cam: {producers: [{id: 1, bytes_recv: 1000}], consumers: []}};

      log.warn = (_scope, ...args) => {
        warnings.push(args.join(' '));
      };
      log.info = (_scope, ...args) => {
        infos.push(args.join(' '));
      };
      global.fetch = /** @type {typeof fetch} */ (
        async () => {
          fetchCalls += 1;
          if (nextReply === 'unreachable') {
            throw new Error('connect ECONNREFUSED');
          }
          const body = nextReply;
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return body;
              },
            })
          );
        }
      );

      const hooks = {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: () => {},
      };
      const sampleSpy = t.mock.method(cam.getFrames(), 'recordGo2rtcProducerSample');
      const stallWarnings = () => warnings.filter((w) => w.includes('go2rtc producer'));
      const recoveryInfos = () => infos.filter((m) => m.includes('go2rtc producer recovered'));

      try {
        // (a) Healthy climbing bytes_recv
        await pollViewers([cam], hooks);
        assert.deepEqual(sampleSpy.mock.calls.at(-1)?.arguments[0], {producerCount: 1, totalRecvBytes: 1000});
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(10000), 0);
        t.mock.timers.setTime(16000);
        nextReply = {stall_obs_cam: {producers: [{id: 1, bytes_recv: 5000}], consumers: []}};
        await pollViewers([cam], hooks);
        assert.deepEqual(sampleSpy.mock.calls.at(-1)?.arguments[0], {producerCount: 1, totalRecvBytes: 5000});
        assert.equal(stallWarnings().length, 0);
        assert.equal(killCount, 0);

        // (b) producerCount === 0 for >= 15s -> one WARN, zero kills, recovery INFO on return
        t.mock.timers.setTime(20000);
        nextReply = {stall_obs_cam: {producers: [], consumers: []}};
        await pollViewers([cam], hooks);
        assert.deepEqual(sampleSpy.mock.calls.at(-1)?.arguments[0], {producerCount: 0, totalRecvBytes: 0});
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(20000), 0);
        assert.equal(stallWarnings().length, 0);

        t.mock.timers.setTime(34999);
        await pollViewers([cam], hooks);
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(34999), 0);
        assert.equal(stallWarnings().length, 0);

        t.mock.timers.setTime(35000);
        await pollViewers([cam], hooks);
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(35000), 15);
        assert.equal(stallWarnings().length, 1);
        t.mock.timers.setTime(40000);
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 1, 'Repeated polls during same missing episode must warn once');
        assert.equal(killCount, 0, 'Observe-only stall detection must never kill encoder');
        assert.equal(cam.getFrames().hasEncoderProcess(), true);

        t.mock.timers.setTime(42000);
        nextReply = {stall_obs_cam: {producers: [{id: 2, bytes_recv: 2048}], consumers: []}};
        await pollViewers([cam], hooks);
        assert.equal(recoveryInfos().length, 1);
        assert.deepEqual(sampleSpy.mock.calls.at(-1)?.arguments[0], {producerCount: 1, totalRecvBytes: 2048});
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(42000), 0);

        // (c) Frozen bytes_recv for >= 30s -> one WARN, no false recovery when producer drops to 0, INFO on climb
        t.mock.timers.setTime(71999);
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 1);

        t.mock.timers.setTime(72000);
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 2);
        t.mock.timers.setTime(78000);
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 2, 'Repeated polls while bytes_recv stays frozen must warn once');

        t.mock.timers.setTime(79000);
        nextReply = {stall_obs_cam: {producers: [], consumers: []}};
        await pollViewers([cam], hooks);
        assert.equal(recoveryInfos().length, 1, 'Dropping from frozen producer to 0 must not log false recovery');

        t.mock.timers.setTime(80000);
        nextReply = {stall_obs_cam: {producers: [{id: 3, bytes_recv: 4096}], consumers: []}};
        await pollViewers([cam], hooks);
        assert.equal(recoveryInfos().length, 2);
        assert.equal(killCount, 0);

        // (d) Unreachable go2rtc suppresses false stall warnings and resets baselines
        t.mock.timers.setTime(85000);
        nextReply = {stall_obs_cam: {producers: [], consumers: []}};
        await pollViewers([cam], hooks);
        t.mock.timers.setTime(105000);
        nextReply = 'unreachable';
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 2, 'Unreachable go2rtc must suppress false stall warnings');

        t.mock.timers.setTime(110000);
        nextReply = {stall_obs_cam: {producers: [], consumers: []}};
        await pollViewers([cam], hooks);
        assert.equal(stallWarnings().length, 2, 'First reachable poll after outage must re-arm missing timer');
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(124999), 0);
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(125000), 15);
        assert.equal(killCount, 0);
        assert.equal(fetchCalls, 15, 'Must issue exactly one HTTP request per pollViewers tick');
      } finally {
        log.warn = origWarn;
        log.info = origInfo;
        global.fetch = origFetch;
      }
    }
  );

  it('re-exports unpackGo2rtcStreamObsRecord directly from src/infra/trace/codecs.js', () => {
    // Verify: go2rtc-viewers.js preserves export identity with shared codecs in src/infra/trace/codecs.js.
    const traceCodecs = require('../../../../src/infra/trace/codecs');
    assert.equal(unpackGo2rtcStreamObsRecord, traceCodecs.unpackGo2rtcStreamObsRecord);
  });

  it('routes frame pushes, seed window ms, and recovery callbacks through explicit hooks', async (t) => {
    // Verify: go2rtc-viewers.js invokes configured onPushFrame, offlineSnapshotSeedMs, and onSeedOfflineSnapshots
    // hooks without importing media/encoder, and fails loudly when unwired.
    t.mock.timers.enable({apis: ['Date'], now: 20_000});

    const cam = new Camera({serial: 'SN0000000791', name: 'hook_viewer_cam', mode: 'rtsp'});
    /** @type {Array<{ name: string, now: number|undefined }>} */
    const pushedFrames = [];
    /** @type {Camera[][]} */
    const seededBatches = [];
    /** @type {number[]} */
    const observedSeedMs = [];

    const origNotify = cam.notifyEncoderConsumersObserved.bind(cam);
    t.mock.method(cam, 'notifyEncoderConsumersObserved', (/** @type {number} */ count, /** @type {number} */ ms) => {
      observedSeedMs.push(ms);
      void origNotify(count, ms, Date.now());
      return true;
    });

    const pollHooks = {
      isShuttingDown: () => false,
      fetchAllCameraTelemetry: () => {},
      stopCam: () => {},
      triggerCam: () => {},
    };
    const origFetch = global.fetch;
    try {
      configureGo2rtcViewerHooks({
        offlineSnapshotSeedMs: 4321,
        onPushFrame: (/** @type {Camera} */ c, /** @type {number|undefined} */ now) => {
          pushedFrames.push({name: c.getName(), now});
        },
        onSeedOfflineSnapshots: (/** @type {Camera[]} */ cams) => {
          seededBatches.push(cams);
        },
      });

      // Trigger go2rtc outage then recovery with one new viewer and consumer-observed push
      global.fetch = async () => {
        throw new Error('connect ECONNREFUSED');
      };
      await pollViewers([cam], pollHooks);
      assert.equal(seededBatches.length, 0);

      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {
                  hook_viewer_cam: {
                    consumers: [{id: 'v-hook-1', user_agent: 'Mozilla/5.0', format_name: 'mse'}],
                  },
                };
              },
            })
          )
      );
      await pollViewers([cam], pollHooks);

      assert.deepEqual(observedSeedMs, [4321]);
      assert.equal(pushedFrames.length, 2, 'must push once on consumer observation and once on single-viewer attach');
      assert.equal(pushedFrames[0].name, 'hook_viewer_cam');
      assert.equal(pushedFrames[1].name, 'hook_viewer_cam');
      assert.equal(seededBatches.length, 1);
      assert.deepEqual(seededBatches[0], [cam]);

      // Reset clears module hooks back to null so unwired pollViewers fails loudly before fetch/try-catch.
      resetGo2rtcViewerHooks();
      pushedFrames.length = 0;
      observedSeedMs.length = 0;
      seededBatches.length = 0;
      let unwiredFetchCalls = 0;
      global.fetch = async () => {
        unwiredFetchCalls += 1;
        throw new Error('should not fetch when viewer hooks are unwired');
      };
      await assert.rejects(() => pollViewers([cam], pollHooks), /onPushFrame/);
      await assert.rejects(
        () =>
          pollViewers([cam], {
            ...pollHooks,
            onPushFrame: () => {},
          }),
        /onSeedOfflineSnapshots/
      );
      assert.equal(unwiredFetchCalls, 0, 'unwired viewer hooks must fail before issuing go2rtc fetch or catch block');

      // With explicit callbacks provided, omitted offlineSnapshotSeedMs falls back to default 6000ms.
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {
                  hook_viewer_cam: {
                    consumers: [{id: 'v-hook-1', user_agent: 'Mozilla/5.0', format_name: 'mse'}],
                  },
                };
              },
            })
          )
      );
      await pollViewers([cam], {
        ...pollHooks,
        onPushFrame: () => {},
        onSeedOfflineSnapshots: () => {},
      });
      assert.deepEqual(observedSeedMs, [6000]);
      assert.equal(pushedFrames.length, 0);

      // Per-call overrides work cleanly when module hooks are unset
      /** @type {string[]} */
      const callPushes = [];
      /** @type {Camera[][]} */
      const callSeeds = [];
      const perCallHooks = {
        ...pollHooks,
        offlineSnapshotSeedMs: 2500,
        onPushFrame: (/** @type {Camera} */ c) => {
          callPushes.push(c.getName());
        },
        onSeedOfflineSnapshots: (/** @type {Camera[]} */ cams) => {
          callSeeds.push(cams);
        },
      };
      global.fetch = async () => {
        throw new Error('connect ECONNREFUSED');
      };
      await pollViewers([cam], perCallHooks);
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {hook_viewer_cam: {consumers: []}};
              },
            })
          )
      );
      await pollViewers([cam], perCallHooks);
      assert.equal(observedSeedMs[observedSeedMs.length - 1], 2500);
      assert.deepEqual(callPushes, ['hook_viewer_cam']);
      assert.equal(callSeeds.length, 1);
    } finally {
      resetGo2rtcViewerHooks();
      global.fetch = origFetch;
    }
  });

  it(
    'Verify: isGo2rtcConnected tracks reachability and pollViewers enforces ' +
      're-entrancy, shutdown guard, and startup-probe promotion loop',
    async () => {
      const {flushAsync} = require('../../../helpers/async');
      const camPromote = new Camera({serial: 'SN0000000792', name: 'promote_cam', mode: 'p2p'});
      const camDirectPromote = new Camera({name: 'direct_promote_cam', rtsp_url: 'rtsp://192.0.2.92/live0'});
      const camDirectActive = new Camera({name: 'direct_active_cam', rtsp_url: 'rtsp://192.0.2.93/live0'});
      camDirectPromote.prepareRtspDirectStart(1_000);
      camDirectActive.beginSession('rtsp', 1_000, true);

      /** @type {Array<{cam: Camera, spec: Record<string, unknown>}>} */
      const triggers = [];
      let fetchCalls = 0;
      /** @type {(() => void)|null} */
      let releaseFetch = null;
      const origFetch = global.fetch;
      const baseHooks = {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: (/** @type {Camera} */ cam, /** @type {Record<string, unknown>} */ spec) => {
          triggers.push({cam, spec});
        },
      };
      try {
        // Shutdown guard skips fetch entirely.
        global.fetch = async () => {
          fetchCalls += 1;
          throw new Error('must not fetch');
        };
        await pollViewers([camPromote], {...baseHooks, isShuttingDown: () => true});
        assert.equal(fetchCalls, 0);

        // Non-2xx HTTP response marks go2rtc disconnected; JSON parse throw stays reachable and warns once.
        global.fetch = /** @type {typeof fetch} */ (
          async () =>
            /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: false,
                status: 502,
                async text() {
                  return 'bad gateway';
                },
              })
            )
        );
        await pollViewers([camPromote], baseHooks);
        assert.equal(isGo2rtcConnected(), false);

        global.fetch = /** @type {typeof fetch} */ (
          async () =>
            /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  throw new SyntaxError('Unexpected end of JSON input');
                },
              })
            )
        );
        await pollViewers([camPromote], baseHooks);
        assert.equal(isGo2rtcConnected(), true);

        // Re-entrancy guard blocks overlapping pollViewers ticks and startup-probe promotion triggers only camPromote.
        const origPromote = camPromote.promoteStartupProbeToViewerWake.bind(camPromote);
        const origDirectPromote = camDirectPromote.promoteStartupProbeToViewerWake.bind(camDirectPromote);
        const origPassive = camDirectPromote.promotePassiveRtspDirectProbeToViewer.bind(camDirectPromote);
        const origActivePromote = camDirectActive.promoteStartupProbeToViewerWake.bind(camDirectActive);
        camPromote.promoteStartupProbeToViewerWake = () => true;
        camDirectPromote.promoteStartupProbeToViewerWake = () => true;
        camDirectPromote.promotePassiveRtspDirectProbeToViewer = () => true;
        camDirectActive.promoteStartupProbeToViewerWake = () => true;
        try {
          fetchCalls = 0;
          global.fetch = async () => {
            fetchCalls += 1;
            await new Promise((resolve) => {
              releaseFetch = /** @type {() => void} */ (resolve);
            });
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {
                    promote_cam: {consumers: []},
                    direct_promote_cam: {consumers: []},
                    direct_active_cam: {consumers: []},
                  };
                },
              })
            );
          };
          const p1 = pollViewers([camPromote, camDirectPromote, camDirectActive], baseHooks);
          const p2 = pollViewers([camPromote, camDirectPromote, camDirectActive], baseHooks);
          await flushAsync(2);
          assert.equal(fetchCalls, 1);
          const releaseFn = /** @type {(() => void)|null} */ (releaseFetch);
          assert.ok(releaseFn);
          releaseFn();
          await Promise.all([p1, p2]);
          assert.equal(triggers.length, 1);
          assert.equal(triggers[0].cam, camPromote);
          assert.deepEqual(triggers[0].spec, {
            reason: 'live view opened',
            ms: camPromote.getViewLingerMs(),
            kind: 'view',
            initiator: 'viewer',
          });
        } finally {
          camPromote.promoteStartupProbeToViewerWake = origPromote;
          camDirectPromote.promoteStartupProbeToViewerWake = origDirectPromote;
          camDirectPromote.promotePassiveRtspDirectProbeToViewer = origPassive;
          camDirectActive.promoteStartupProbeToViewerWake = origActivePromote;
        }
      } finally {
        camDirectActive.endSession(2_000, {hadVideo: false, closedMode: 'rtsp'});
        global.fetch = origFetch;
      }
    }
  );

  it(
    'Verify: summarizes prod.recv aliases cleanly, resets producer stall state on encoder stop/offline, ' +
      'and logs viewer disconnect pruning',
    async (t) => {
      t.mock.timers.enable({apis: ['Date'], now: 50_000});
      const cam = new Camera({serial: 'SN0000000794', name: 'recv_alias_cam', mode: 'rtsp'});
      cam.attachEncoder({
        pid: 9100,
        exitCode: null,
        signalCode: null,
        stdin: {writable: true, writableNeedDrain: false, write: () => true},
        kill: () => true,
      });

      /** @type {string[]} */
      const warnings = [];
      /** @type {string[]} */
      const debugs = [];
      const origWarn = log.warn;
      const origDebug = log.debug;
      const origFetch = global.fetch;
      log.warn = (_scope, ...args) => warnings.push(args.join(' '));
      log.debug = (_scope, ...args) => debugs.push(args.join(' '));

      /** @type {Record<string, unknown>} */
      let payload = {
        recv_alias_cam: {
          producers: [
            null,
            'bad',
            {recv: 2048},
            {bytes_recv: -10},
            {bytes_recv: Number.NaN},
            {bytes_recv: Number.POSITIVE_INFINITY},
            {bytes_recv: 1024},
          ],
          consumers: [{id: 'disc-1', user_agent: 'Mozilla/5.0', format_name: 'mse'}],
        },
      };
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return payload;
              },
            })
          )
      );
      const hooks = {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: () => {},
        stopCam: () => {},
        triggerCam: () => {},
      };

      const sampleSpy = t.mock.method(cam.getFrames(), 'recordGo2rtcProducerSample');
      const resetSpy = t.mock.method(cam.getFrames(), 'resetGo2rtcProducerState');

      try {
        await pollViewers([cam], hooks);
        assert.deepEqual(sampleSpy.mock.calls.at(-1)?.arguments[0], {producerCount: 5, totalRecvBytes: 3072});
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(50_000), 0);

        // Disconnecting consumer logs pruning debug line; missing producer starts timer.
        payload = {recv_alias_cam: {producers: [], consumers: []}};
        await pollViewers([cam], hooks);
        assert.equal(
          debugs.some((line) => line.includes('viewer disconnected (id=disc-1') && line.includes('remainingViewers=0')),
          true
        );

        t.mock.timers.setTime(65_000);
        await pollViewers([cam], hooks);
        assert.equal(warnings.filter((w) => w.includes('go2rtc producer missing')).length, 1);

        // Encoder stop resets producer stall state and clears warning gate so re-attach warns again.
        const resetsBeforeStop = resetSpy.mock.callCount();
        cam.attachEncoder(null);
        await pollViewers([cam], hooks);
        assert.equal(resetSpy.mock.callCount() > resetsBeforeStop, true);
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(65_000), 0);

        cam.attachEncoder({
          pid: 9101,
          exitCode: null,
          signalCode: null,
          stdin: {writable: true, writableNeedDrain: false, write: () => true},
          kill: () => true,
        });
        t.mock.timers.setTime(70_000);
        await pollViewers([cam], hooks);
        t.mock.timers.setTime(85_000);
        await pollViewers([cam], hooks);
        assert.equal(warnings.filter((w) => w.includes('go2rtc producer missing')).length, 2);

        // Offline transition also resets producer state and clears warning gate.
        const resetsBeforeOffline = resetSpy.mock.callCount();
        cam.applyTelemetryProperties({state: 3, battery: 0}, false);
        await pollViewers([cam], hooks);
        assert.equal(resetSpy.mock.callCount() > resetsBeforeOffline, true);
        assert.equal(cam.getFrames().getGo2rtcStalledSecs(85_000), 0);
      } finally {
        cam.attachEncoder(null);
        log.warn = origWarn;
        log.debug = origDebug;
        global.fetch = origFetch;
      }
    }
  );

  it(
    'Verify: handleNewViewerConnections preempts same-station P2P camera and triggers ' +
      'telemetry refresh for offline battery-swap viewer',
    async () => {
      const camA = new Camera({
        serial: 'SN0000000795',
        name: 'station_cam_a',
        mode: 'p2p',
        station_serial: 'T8030P0000000795',
      });
      const camB = new Camera({
        serial: 'SN0000000796',
        name: 'station_cam_b',
        mode: 'p2p',
        station_serial: 'T8030P0000000795',
      });
      const offlineCam = new Camera({
        serial: 'SN0000000797',
        name: 'offline_viewer_cam',
        mode: 'p2p',
        station_serial: 'T8030P0000000797',
      });
      camA.beginSession('p2p', 100_000, false);
      offlineCam.applyTelemetryProperties({state: 3, battery: 0}, false);
      assert.equal(offlineCam.isDeviceOffline(), true);

      /** @type {Array<{cam: Camera, reason: string, opts: unknown}>} */
      const stopped = [];
      /** @type {boolean[]} */
      const telemetryRefreshes = [];
      const origFetch = global.fetch;
      /** @type {Record<string, {consumers: Array<Record<string, unknown>>}>} */
      let payload = {
        station_cam_a: {consumers: []},
        station_cam_b: {consumers: [{id: 'v-b', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}]},
        offline_viewer_cam: {consumers: []},
      };
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return payload;
              },
            })
          )
      );
      const hooks = {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: (/** @type {boolean|undefined} */ force) => {
          telemetryRefreshes.push(Boolean(force));
        },
        stopCam: (/** @type {Camera} */ cam, /** @type {string} */ reason, /** @type {unknown} */ opts) => {
          stopped.push({cam, reason, opts});
        },
        triggerCam: () => {},
      };
      const origYield = camA.shouldYieldToNewStationViewer.bind(camA);
      const origRefresh = offlineCam.shouldRefreshOfflineOnView.bind(offlineCam);
      camA.shouldYieldToNewStationViewer = () => true;
      offlineCam.shouldRefreshOfflineOnView = () => true;

      try {
        // 1. Opening viewer on camB preempts active same-station P2P camA.
        await pollViewers([camA, camB], hooks);
        assert.equal(stopped.length, 1);
        assert.equal(stopped[0].cam, camA);
        assert.deepEqual(stopped[0].opts, {preemptedByViewer: true, initiator: 'viewer-preempt'});
        assert.equal(stopped[0].reason, 'preempted by live view opened on station_cam_b');

        // 2. Single viewer connecting to offline camera triggers forced telemetry refresh for battery swap.
        payload = {
          station_cam_a: {consumers: []},
          station_cam_b: {consumers: [{id: 'v-b', user_agent: 'Mozilla/5.0', format_name: 'webrtc'}]},
          offline_viewer_cam: {consumers: [{id: 'v-off', user_agent: 'Mozilla/5.0', format_name: 'mse'}]},
        };
        await pollViewers([offlineCam], hooks);
        assert.deepEqual(telemetryRefreshes, [true]);
      } finally {
        camA.shouldYieldToNewStationViewer = origYield;
        offlineCam.shouldRefreshOfflineOnView = origRefresh;
        camA.endSession(101_000, {hadVideo: false, closedMode: 'p2p'});
        global.fetch = origFetch;
      }
    }
  );
});
