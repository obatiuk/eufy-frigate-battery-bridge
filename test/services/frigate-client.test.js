/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate motion/object mask sync, go2rtc bulk viewer polling, and upstream health
 * (src/services/frigate-client.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {log, initLogger} = require('../../src/logger');
const {Camera} = require('../../src/domain/camera');
const {
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  parseFrigateEventsResponse,
  parseGo2rtcStreamTable,
  syncFrigateMotionMasks,
  syncSingleFrigateMaskSection,
  pollViewers,
  resolveFrigateEventLabel,
  computeRequiredSnapshotDelay,
  BACKFILL_SNAP_DELAY_MS,
  classifyViewerAction,
} = require('../../src/services/frigate-client');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('Frigate & go2rtc Service Helpers (src/services/frigate-client.js)', () => {
  it('builds and verifies Frigate motion and object mask payloads across string and array coordinate formats', () => {
    // Verify: mask payload builders and isFrigateMaskIntact accept options objects and string/array coordinates.
    const poly = '0.015,0.920,0.220,0.920,0.220,0.985,0.015,0.985';

    const payload = buildFrigateMaskPayload('driveway', 'motion', {enabled: true, coordinates: poly});
    assert.equal(payload.requires_restart, 0);
    assert.equal(payload.update_topic, 'config/cameras/driveway/motion');
    const cardEntry = /** @type {{ coordinates: string }} */ (
      payload.config_data.cameras.driveway.motion.mask.eufy_bridge_card
    );
    assert.equal(cardEntry.coordinates, poly);

    const deletePayload = buildFrigateMaskDeletePayload('driveway', 'objects');
    assert.equal(deletePayload.requires_restart, 0);
    assert.equal(deletePayload.update_topic, 'config/cameras/driveway/objects');
    assert.equal(deletePayload.config_data.cameras.driveway.objects.mask.eufy_bridge_card, '');

    assert.equal(isFrigateMaskIntact({enabled: true, coordinates: poly}, poly), true);
    assert.equal(isFrigateMaskIntact({enabled: true, coordinates: [poly]}, poly), true);
    assert.equal(isFrigateMaskIntact({enabled: false, coordinates: poly}, poly), false);
    assert.equal(isFrigateMaskIntact({enabled: true, coordinates: '0.1,0.1'}, poly), false);
    assert.equal(isFrigateMaskIntact(null, poly), false);
    assert.equal(parseFrigateCameraMasks(null, 'driveway').found, false);
    assert.equal(parseFrigateEventsResponse(null).ok, false);
    assert.equal(parseGo2rtcStreamTable(null).ok, false);
  });

  it('Verify deleting only bridge-created eufy_bridge_card masks when card_theme="none"', async () => {
    // Verify: deleting only bridge-created eufy_bridge_card masks when card_theme="none".
    const applyCam = new Camera({
      serial: 'T8161T0000000000',
      name: 'driveway',
      card_theme: 'glance',
      card_position: 'bottom-left',
      auto_frigate_mask: true,
    });
    const intactCam = new Camera({
      serial: 'T8161T1111111111',
      name: 'garage',
      card_theme: 'minimal',
      card_position: 'top-right',
      auto_frigate_mask: true,
    });
    const deleteCam = new Camera({
      serial: 'T8214T2222222222',
      name: 'doorbell',
      card_theme: 'none',
      auto_frigate_mask: true,
    });
    const userOnlyCam = new Camera({
      serial: 'T8214T3333333333',
      name: 'patio',
      card_theme: 'none',
      auto_frigate_mask: true,
    });
    const legacyListCam = new Camera({
      serial: 'T8214T4444444444',
      name: 'porch',
      card_theme: 'none',
      auto_frigate_mask: true,
    });

    const intactPoly = intactCam.getCard().computeMaskPolygon();
    /**
     * @type {Array<{
     *   update_topic: string,
     *   config_data: {
     *     cameras: Record<string, {
     *       motion: { mask: Record<string, { enabled?: boolean, coordinates?: string } | string> },
     *       objects: { mask: Record<string, { enabled?: boolean, coordinates?: string } | string> },
     *     }>,
     *   },
     * }>}
     */
    const putCalls = [];
    const origFetch = global.fetch;

    global.fetch = /** @type {typeof fetch} */ (
      async (url, opts = {}) => {
        if (String(url).endsWith('/api/config')) {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async json() {
                return {
                  cameras: {
                    driveway: {
                      motion: {mask: {}},
                      objects: {mask: {}},
                    },
                    garage: {
                      motion: {mask: {eufy_bridge_card: {enabled: true, coordinates: intactPoly}}},
                      objects: {mask: {eufy_bridge_card: {enabled: true, coordinates: [intactPoly]}}},
                    },
                    doorbell: {
                      motion: {
                        mask: {
                          eufy_bridge_card: {enabled: true, coordinates: intactPoly},
                          user_trees: {enabled: true, coordinates: '0.1,0.1,0.2,0.2'},
                        },
                      },
                      objects: {
                        mask: {
                          eufy_bridge_card: {enabled: false, coordinates: intactPoly},
                          user_street: {enabled: true, coordinates: '0.3,0.3,0.4,0.4'},
                        },
                      },
                    },
                    patio: {
                      motion: {mask: {user_hedge: {enabled: true, coordinates: '0.1,0.1,0.2,0.2'}}},
                      objects: {mask: {user_car: {enabled: true, coordinates: '0.3,0.3,0.4,0.4'}}},
                    },
                    porch: {
                      motion: {mask: ['0.1,0.1,0.2,0.2']},
                      objects: {mask: ['0.3,0.3,0.4,0.4']},
                    },
                  },
                };
              },
            })
          );
        }
        if (String(url).includes('/api/config/set')) {
          putCalls.push(JSON.parse(String(opts.body || '')));
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async text() {
                return '';
              },
            })
          );
        }
        throw new Error('Unexpected URL: ' + url);
      }
    );

    try {
      await syncFrigateMotionMasks([applyCam, intactCam, deleteCam, userOnlyCam, legacyListCam], {
        forceResync: true,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
      });
    } finally {
      global.fetch = origFetch;
    }

    // driveway: applies motion and objects masks; doorbell: deletes only eufy_bridge_card motion and objects
    // masks (even if disabled); garage, patio (user-only masks), porch (legacy list masks): 0 PUTs
    assert.equal(putCalls.length, 4);
    assert.equal(putCalls[0].update_topic, 'config/cameras/driveway/motion');
    const drivewayMotion = /** @type {{ enabled: boolean, coordinates: string }} */ (
      putCalls[0].config_data.cameras.driveway.motion.mask.eufy_bridge_card
    );
    assert.equal(drivewayMotion.enabled, true);
    assert.equal(drivewayMotion.coordinates, applyCam.getCard().computeMaskPolygon());
    assert.equal(putCalls[1].update_topic, 'config/cameras/driveway/objects');
    const drivewayObjects = /** @type {{ enabled: boolean, coordinates: string }} */ (
      putCalls[1].config_data.cameras.driveway.objects.mask.eufy_bridge_card
    );
    assert.equal(drivewayObjects.enabled, true);

    assert.equal(putCalls[2].update_topic, 'config/cameras/doorbell/motion');
    assert.equal(putCalls[2].config_data.cameras.doorbell.motion.mask.eufy_bridge_card, '');
    assert.deepEqual(Object.keys(putCalls[2].config_data.cameras.doorbell.motion.mask), ['eufy_bridge_card']);
    assert.equal(putCalls[3].update_topic, 'config/cameras/doorbell/objects');
    assert.equal(putCalls[3].config_data.cameras.doorbell.objects.mask.eufy_bridge_card, '');
    assert.deepEqual(Object.keys(putCalls[3].config_data.cameras.doorbell.objects.mask), ['eufy_bridge_card']);
  });

  it('Verify syncSingleFrigateMaskSection returns failed on non-2xx or network error during delete', async () => {
    // Verify: syncSingleFrigateMaskSection returns failed on non-2xx or network error during delete.
    const cam = new Camera({
      serial: 'T8214T5555555555',
      name: 'doorbell',
      card_theme: 'none',
      auto_frigate_mask: true,
    });
    const camCfg = {
      motion: {mask: {eufy_bridge_card: {enabled: true, coordinates: '0,0,1,1'}}},
    };
    const origFetch = global.fetch;

    global.fetch = /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: false,
            status: 500,
            async text() {
              return 'internal error';
            },
          })
        )
    );
    let statusHttpErr;
    try {
      statusHttpErr = await syncSingleFrigateMaskSection(cam, camCfg, {
        section: 'motion',
        poly: '',
        frigateUrl: 'http://frigate.local:5000',
      });
    } finally {
      global.fetch = origFetch;
    }
    assert.equal(statusHttpErr, 'failed');

    global.fetch = async () => {
      throw new Error('network down');
    };
    let statusNetErr;
    try {
      statusNetErr = await syncSingleFrigateMaskSection(cam, camCfg, {
        section: 'motion',
        poly: '',
        frigateUrl: 'http://frigate.local:5000',
      });
    } finally {
      global.fetch = origFetch;
    }
    assert.equal(statusNetErr, 'failed');
  });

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

  it('maps Eufy event strings to Frigate detection labels and computes mode-specific snapshot delays', () => {
    // Verify: maps Eufy event strings to Frigate detection labels and computes mode-specific snapshot delays.
    assert.equal(resolveFrigateEventLabel('person detected'), 'person');
    assert.equal(resolveFrigateEventLabel('identity person detected'), 'person');
    assert.equal(resolveFrigateEventLabel('stranger person detected'), 'person');
    assert.equal(resolveFrigateEventLabel('pet detected'), 'dog');
    assert.equal(resolveFrigateEventLabel('vehicle detected'), 'car');
    assert.equal(resolveFrigateEventLabel('rings'), 'person');
    assert.equal(resolveFrigateEventLabel('test signal'), 'test');
    assert.equal(resolveFrigateEventLabel('motion detected'), 'motion');

    assert.equal(computeRequiredSnapshotDelay('download'), BACKFILL_SNAP_DELAY_MS);
    assert.ok(computeRequiredSnapshotDelay('p2p') >= 1000);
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
});

describe('Frigate and go2rtc Client Modules (src/services/)', () => {
  it('splits mask sync, viewer polling, and upstream helpers while frigate-client.js re-exports them', () => {
    // Verify: mask sync (frigate-masks.js) and go2rtc viewer polling (go2rtc-viewers.js) own their state in separate
    // modules, shared HTTP helpers live in upstream-health.js, and frigate-client.js re-exports the identical
    // functions so every existing import keeps working.
    const client = require('../../src/services/frigate-client');
    const masks = require('../../src/services/frigate-masks');
    const viewers = require('../../src/services/go2rtc-viewers');
    const health = require('../../src/services/upstream-health');
    const clientMap = /** @type {Record<string, unknown>} */ (client);
    const masksMap = /** @type {Record<string, unknown>} */ (masks);
    const viewersMap = /** @type {Record<string, unknown>} */ (viewers);
    for (const name of [
      'isFrigateConnected',
      'buildFrigateMaskPayload',
      'buildFrigateMaskDeletePayload',
      'isFrigateMaskIntact',
      'syncSingleFrigateMaskSection',
      'syncFrigateMotionMasks',
      'handleEncoderReconnectMaskSync',
      'checkPeriodicMaskSync',
    ]) {
      assert.equal(typeof masksMap[name], 'function', name + ' must be exported by frigate-masks.js');
      assert.equal(clientMap[name], masksMap[name], name + ' must be re-exported unchanged by frigate-client.js');
    }
    for (const name of ['isGo2rtcConnected', 'classifyViewerAction', 'pollViewers']) {
      assert.equal(typeof viewersMap[name], 'function', name + ' must be exported by go2rtc-viewers.js');
      assert.equal(clientMap[name], viewersMap[name], name + ' must be re-exported unchanged by frigate-client.js');
    }
    assert.equal(typeof health.syncServiceHealthFlags, 'function');
    assert.equal(typeof health.readHttpErrorSnippet, 'function');
    assert.equal(health.FRIGATE_API_TIMEOUT_MS, 5000);
    assert.equal(health.FRIGATE_FAST_QUERY_TIMEOUT_MS, 2500);
    assert.equal(typeof client.frigateEvent, 'function');
    assert.equal(typeof client.isFrigateCameraIdle, 'function');
    assert.deepEqual(client.FRIGATE_CAMERA_STATES, {
      IDLE: 'idle',
      ACTIVE: 'active',
      UNKNOWN: 'unknown',
    });
  });

  it('returns tri-state idle, active, and unknown from isFrigateCameraIdle across HTTP and JSON failures', async () => {
    // Verify isFrigateCameraIdle distinguishes idle/active event arrays from HTTP 500, timeout, and malformed JSON.
    const {isFrigateCameraIdle, FRIGATE_CAMERA_STATES} = require('../../src/services/frigate-client');
    const cam = new Camera({serial: 'SN0000000470', name: 'idle_tri_state_cam', mode: 'rtsp'});
    const t0 = 1_700_000_000_000;
    const origFetch = global.fetch;

    const mockJsonFetch = (/** @type {boolean} */ ok, /** @type {number} */ status, /** @type {() => unknown} */ fn) =>
      /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok,
              status,
              async json() {
                return fn();
              },
            })
          )
      );

    try {
      global.fetch = mockJsonFetch(true, 200, () => []);
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.IDLE);

      global.fetch = mockJsonFetch(true, 200, () => [
        {id: 'ev-1', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
      ]);
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.ACTIVE);

      global.fetch = mockJsonFetch(false, 500, () => []);
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.UNKNOWN);

      global.fetch = async () => {
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      };
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.UNKNOWN);

      global.fetch = mockJsonFetch(true, 200, () => {
        throw new SyntaxError('Unexpected token < in JSON');
      });
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.UNKNOWN);

      global.fetch = mockJsonFetch(true, 200, () => ({detail: 'unexpected object'}));
      assert.equal(await isFrigateCameraIdle(cam, t0), FRIGATE_CAMERA_STATES.UNKNOWN);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('skips legacy query-string PUT fallback on mask errors and warns once per missing Frigate camera', async () => {
    // Verify syncSingleFrigateMaskSection never issues ?cameras.<name>... PUT and syncFrigateMotionMasks warns once
    // when a configured camera is absent from Frigate /api/config.
    const cam = new Camera({
      serial: 'T8161T0000000057',
      name: 'shed_cam',
      card_theme: 'glance',
      card_position: 'bottom-left',
      auto_frigate_mask: true,
    });
    /** @type {string[]} */
    const putUrls = [];
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    const origFetch = global.fetch;
    log.warn = (scope, ...args) => {
      const scopeName =
        typeof scope === 'object' && scope !== null && 'getLogScope' in scope
          ? scope.getLogScope().name
          : typeof scope === 'object' && scope !== null
            ? scope.name
            : String(scope);
      warnings.push(scopeName + ': ' + args.join(' '));
    };

    try {
      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          putUrls.push(String(url));
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: false,
              status: 422,
              async text() {
                return 'validation failed';
              },
            })
          );
        }
      );
      const status = await syncSingleFrigateMaskSection(
        cam,
        {motion: {mask: {}}},
        {section: 'motion', poly: cam.getCard().computeMaskPolygon(), frigateUrl: 'http://127.0.0.1:5000'}
      );
      assert.equal(status, 'failed');
      assert.deepEqual(putUrls, ['http://127.0.0.1:5000/api/config/set']);
      assert.equal(
        warnings.some((w) => w.includes('HTTP 422') && w.includes('validation failed')),
        true
      );

      warnings.length = 0;
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {cameras: {other_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
              },
            })
          )
      );
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://127.0.0.1:5000',
      });
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://127.0.0.1:5000',
      });
      assert.equal(warnings.filter((w) => w.includes('shed_cam')).length, 1);
    } finally {
      log.warn = origWarn;
      global.fetch = origFetch;
    }
  });

  it(
    'evaluates classifyViewerAction through frozen VIEWER_BLOCKER_GUARDS so asked and ' + 'actionDesc never diverge',
    () => {
      // Verify R-07c unifies viewer wake classification onto an ordered frozen guard list so asked and actionDesc share
      // one evaluation path across all blocker combinations, including active viewer sessions blocked by eco/motion.
      const {VIEWER_BLOCKER_GUARDS} = require('../../src/services/go2rtc-viewers');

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
        /** @type {import('../../src/services/go2rtc-viewers').ViewerActionParams} */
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

  it(
    'narrows Frigate events, Frigate camera masks, and go2rtc stream tables at wire boundaries ' +
      '(parseFrigateEventsResponse, parseFrigateCameraMasks, parseGo2rtcStreamTable)',
    () => {
      // Verify R-08e boundary parsers normalize unknown Frigate and go2rtc JSON payloads into frozen discriminated
      // outcomes without propagating untyped records.
      const client = require('../../src/services/frigate-client');
      const masks = require('../../src/services/frigate-masks');
      const viewers = require('../../src/services/go2rtc-viewers');

      assert.equal(typeof client.parseFrigateEventsResponse, 'function');
      assert.equal(typeof masks.parseFrigateCameraMasks, 'function');
      assert.equal(client.parseFrigateCameraMasks, masks.parseFrigateCameraMasks);
      assert.equal(typeof viewers.parseGo2rtcStreamTable, 'function');
      assert.equal(client.parseGo2rtcStreamTable, viewers.parseGo2rtcStreamTable);

      const okEvents = client.parseFrigateEventsResponse([{id: 'ev-1', label: 'person'}, null, 'stray']);
      assert.equal(Object.isFrozen(okEvents), true);
      assert.equal(okEvents.ok, true);
      if (okEvents.ok) {
        assert.equal(Object.isFrozen(okEvents.events), true);
        assert.deepEqual(okEvents.events, [{id: 'ev-1', label: 'person'}]);
      }
      for (const badEvents of [null, undefined, 'bad', 42, {detail: 'err'}]) {
        const res = client.parseFrigateEventsResponse(badEvents);
        assert.equal(Object.isFrozen(res), true);
        assert.deepEqual(res, {ok: false, events: null});
      }

      const missingMask = masks.parseFrigateCameraMasks({cameras: {other: {}}}, 'driveway');
      assert.equal(Object.isFrozen(missingMask), true);
      assert.equal(missingMask.found, false);
      assert.equal(missingMask.cameraConfig, null);
      assert.deepEqual(missingMask.motion, {hasBridgeMask: false, bridgeMask: null});
      assert.deepEqual(missingMask.objects, {hasBridgeMask: false, bridgeMask: null});
      assert.equal(masks.parseFrigateCameraMasks(null, 'driveway').found, false);
      assert.equal(masks.parseFrigateCameraMasks({cameras: []}, 'driveway').found, false);

      const poly = '0.01,0.90,0.20,0.90,0.20,0.99,0.01,0.99';
      const foundMask = masks.parseFrigateCameraMasks(
        {
          cameras: {
            driveway: {
              motion: {mask: {eufy_bridge_card: {enabled: true, coordinates: poly}}},
              objects: {mask: ['0.1,0.1,0.2,0.2']},
            },
          },
        },
        'driveway'
      );
      assert.equal(Object.isFrozen(foundMask), true);
      assert.equal(foundMask.found, true);
      if (foundMask.found) {
        assert.equal(foundMask.motion.hasBridgeMask, true);
        assert.deepEqual(foundMask.motion.bridgeMask, {enabled: true, coordinates: poly});
        assert.equal(foundMask.objects.hasBridgeMask, false);
        assert.equal(foundMask.objects.bridgeMask, null);
      }

      const okStreams = viewers.parseGo2rtcStreamTable({
        porch: {
          consumers: [
            {id: 101, user_agent: 'Mozilla/5.0', format_name: 'webrtc', remote_addr: '198.51.100.4'},
            {user_agent: 'FFmpeg Frigate'},
          ],
        },
        idle_null: null,
        idle_empty: {},
      });
      assert.equal(Object.isFrozen(okStreams), true);
      assert.equal(okStreams.ok, true);
      if (okStreams.ok) {
        assert.equal(okStreams.error, '');
        assert.equal(okStreams.streams.porch.consumers.length, 1);
        assert.equal(okStreams.streams.porch.consumers[0].id, 101);
        assert.equal(okStreams.streams.porch.consumers[0].format_name, 'webrtc');
        assert.deepEqual(okStreams.streams.idle_null.consumers, []);
        assert.deepEqual(okStreams.streams.idle_empty.consumers, []);
      }

      for (const badStreams of [null, [], 'not-json-obj', {porch: 'bad'}, {porch: {consumers: 'bad'}}]) {
        const res = viewers.parseGo2rtcStreamTable(badStreams);
        assert.equal(Object.isFrozen(res), true);
        assert.equal(res.ok, false);
        assert.equal(res.streams, null);
        assert.equal(res.error.length > 0, true);
      }
    }
  );

  it('skips unmanaged streams, filters recorder consumers before allocation, and fast-paths idle polls', async (t) => {
    // Verify R-11 Slice 3: parseGo2rtcStreamTable(json, allowedStreamNames) skips unmanaged streams and non-human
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
    // Verify F-05: parseGo2rtcStreamTable reuses pre-frozen recorder-only sentinels for counts 1..4 and returns exact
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
});
