// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for go2rtc bulk stream polling, VIEWER_BLOCKER_GUARDS classification,
 * direct rtsp_url grid handling, and recorder sentinel reuse (src/services/go2rtc-viewers.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {log, initLogger} = require('../../../src/logger');
const {Camera} = require('../../../src/domain/camera');
const {
  classifyViewerAction,
  parseGo2rtcStreamTable,
  unpackGo2rtcStreamObsRecord,
  pollViewers,
} = require('../../../src/services/go2rtc-viewers');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('go2rtc Bulk Viewer Polling & Classification (src/services/go2rtc-viewers.js)', () => {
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
        initLogger('error');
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
      const {VIEWER_BLOCKER_GUARDS} = require('../../../src/services/go2rtc-viewers');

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
        /** @type {import('../../../src/services/go2rtc-viewers').ViewerActionParams} */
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
      const srcPrefix = path.join(REPO_ROOT, 'src') + path.sep;
      /** @type {Array<[string, NodeModule]>} */
      const savedCache = [];
      for (const [key, mod] of Object.entries(require.cache)) {
        if (key.startsWith(srcPrefix) && mod) {
          savedCache.push([key, mod]);
          delete require.cache[key];
        }
      }
      const prevTraceDir = process.env.BRIDGE_TRACE_DIR;
      const prevTraceMode = process.env.BRIDGE_TRACE_MODE;
      process.env.BRIDGE_TRACE_DIR = traceDir;
      process.env.BRIDGE_TRACE_MODE = 'adaptive';

      /** @type {typeof import('../../../src/trace')|null} */
      let isolatedTrace = null;
      const origFetch = global.fetch;
      try {
        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const isolatedViewers = /** @type {typeof import('../../../src/services/go2rtc-viewers')} */ (
          require('../../../src/services/go2rtc-viewers')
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

        // Poll 2: Frigate consumer ID resets ('frigate-conn-101' -> 'frigate-conn-202') + transient probe & human MSE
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
        assert.notEqual(obs2.frigateConsumerIdHash, obs1.frigateConsumerIdHash, 'Frigate ID reset must change hash');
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
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(srcPrefix)) {
            delete require.cache[key];
          }
        }
        for (const [key, mod] of savedCache) {
          require.cache[key] = mod;
        }
        if (prevTraceDir === undefined) {
          delete process.env.BRIDGE_TRACE_DIR;
        } else {
          process.env.BRIDGE_TRACE_DIR = prevTraceDir;
        }
        if (prevTraceMode === undefined) {
          delete process.env.BRIDGE_TRACE_MODE;
        } else {
          process.env.BRIDGE_TRACE_MODE = prevTraceMode;
        }
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );
});
