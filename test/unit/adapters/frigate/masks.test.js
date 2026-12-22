// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate motion/object mask payload builders, polygon verification,
 * named eufy_bridge_card deletion, and PUT /api/config/set synchronization (src/adapters/frigate/masks.js).
 */
'use strict';

const {beforeEach, afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {installDefaultFetchStub} = require('../../../helpers/service-mocks');
const {log} = require('../../../../src/infra/logger');
const {Camera} = require('../../../../src/domain/camera');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../../src/infra/upstream-health');
const {
  PRIVACY_MASK_SYNC_COOLDOWN_MS,
  PRIVACY_MASK_EDGE_DELTA_THRESHOLD,
  PRIVACY_MASK_IOU_THRESHOLD,
  configureFrigateMasksHooks,
  resetFrigateMasksHooks,
  resetFrigateMaskSyncState,
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  formatBoxToFrigatePolygon,
  parseFrigatePolygonToBox,
  exceedsFrigateMaskDeadband,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  syncFrigateMotionMasks,
  syncSingleFrigateMaskSection,
  handleEncoderReconnectMaskSync,
  checkPeriodicMaskSync,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
} = require('../../../../src/adapters/frigate/masks');
const {PrivacyMaskTracker} = require('../../../../src/detection/tracker');
const {resolveCameraConfig} = require('../../../../src/infra/config');
const {parseFrigateEventsResponse} = require('../../../../src/adapters/frigate/client');
const {parseGo2rtcStreamTable} = require('../../../../src/adapters/go2rtc/viewers');
const {isWsReady, stopWsClient} = require('../../../../src/adapters/eufy/eufy-ws/ws-transport');
const {syncStartupFrigateMasks} = require('../../../../src/app');

installDefaultFetchStub();

const NOOP = () => {};

beforeEach(() => {
  configureUpstreamHealthHooks({onRenderCards: NOOP, onPushFrame: NOOP});
});

afterEach(() => {
  resetFrigateMaskSyncState();
  resetUpstreamHealthHooks();
  mock.timers.reset();
});

describe('Frigate Motion & Object Mask Sync (src/adapters/frigate/masks.js)', () => {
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
      card_frigate_mask: true,
    });
    const intactCam = new Camera({
      serial: 'T8161T1111111111',
      name: 'garage',
      card_theme: 'minimal',
      card_position: 'top-right',
      card_frigate_mask: true,
    });
    const deleteCam = new Camera({
      serial: 'T8214T2222222222',
      name: 'doorbell',
      card_theme: 'none',
      card_frigate_mask: true,
    });
    const userOnlyCam = new Camera({
      serial: 'T8214T3333333333',
      name: 'patio',
      card_theme: 'none',
      card_frigate_mask: true,
    });
    const legacyListCam = new Camera({
      serial: 'T8214T4444444444',
      name: 'porch',
      card_theme: 'none',
      card_frigate_mask: true,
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
      card_frigate_mask: true,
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

  it('skips legacy query-string PUT fallback on mask errors and warns once per missing Frigate camera', async () => {
    // Verify syncSingleFrigateMaskSection never issues ?cameras.<name>... PUT and syncFrigateMotionMasks warns once
    // when a configured camera is absent from Frigate /api/config.
    const cam = new Camera({
      serial: 'T8161T0000000057',
      name: 'shed_cam',
      card_theme: 'glance',
      card_position: 'bottom-left',
      card_frigate_mask: true,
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
      assert.equal(warnings.filter((w) => w.includes('shed_cam') && w.includes('card_frigate_mask')).length, 1);
    } finally {
      log.warn = origWarn;
      global.fetch = origFetch;
    }
  });

  it('syncStartupFrigateMasks applies masks while Eufy WS is offline ' + 'without duplicate PUTs', async () => {
    // Verify: startup Frigate mask sync runs immediately before Eufy WS connects and stays idempotent on follow-up.
    stopWsClient();
    assert.equal(isWsReady(), false);

    const directCam = new Camera({
      serial: 'SN0000000801',
      name: 'porch_direct',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.10:554/live0',
      card_theme: 'glance',
      card_frigate_mask: true,
    });
    const eufyCam = new Camera({
      serial: 'SN0000000802',
      name: 'driveway_eufy',
      mode: 'p2p',
      card_theme: 'glance',
      card_frigate_mask: true,
    });
    const cams = [directCam, eufyCam];

    /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
    const frigateCameras = {
      porch_direct: {motion: {mask: {}}, objects: {mask: {}}},
      driveway_eufy: {motion: {mask: {}}, objects: {mask: {}}},
    };
    /**
     * @type {Array<{
     *   update_topic: string,
     *   config_data: {cameras: Record<string, Record<string, {mask: Record<string, unknown>}>>},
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
                return {cameras: frigateCameras};
              },
            })
          );
        }
        if (String(url).includes('/api/config/set')) {
          const payload = JSON.parse(String(opts.body || ''));
          putCalls.push(payload);
          for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
            if (sections.motion && sections.motion.mask) {
              Object.assign(frigateCameras[camName].motion.mask, sections.motion.mask);
            }
            if (sections.objects && sections.objects.mask) {
              Object.assign(frigateCameras[camName].objects.mask, sections.objects.mask);
            }
          }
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
      await syncStartupFrigateMasks(cams);
      assert.equal(putCalls.length, 4);
      assert.deepEqual(
        putCalls.map((p) => p.update_topic),
        [
          'config/cameras/porch_direct/motion',
          'config/cameras/porch_direct/objects',
          'config/cameras/driveway_eufy/motion',
          'config/cameras/driveway_eufy/objects',
        ]
      );
      for (const cam of cams) {
        const expectedPoly = cam.getCard().computeMaskPolygon();
        assert.deepEqual(frigateCameras[cam.getName()].motion.mask.eufy_bridge_card, {
          enabled: true,
          coordinates: expectedPoly,
          friendly_name: 'Eufy Bridge Status Card',
        });
        assert.deepEqual(frigateCameras[cam.getName()].objects.mask.eufy_bridge_card, {
          enabled: true,
          coordinates: expectedPoly,
          friendly_name: 'Eufy Bridge Status Card',
        });
      }

      await syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown: false});
      assert.equal(putCalls.length, 4, 'Follow-up non-forced mask sync must not re-PUT synced masks');
    } finally {
      global.fetch = origFetch;
    }
  });

  it('Verify polygon conversion and deadband thresholds (>= 2.5% edge delta or IoU < 0.92)', () => {
    // Verify: formatBoxToFrigatePolygon, parseFrigatePolygonToBox, and exceedsFrigateMaskDeadband enforce
    // normalized 3-decimal Frigate polygon format and the 2.5% edge-delta / 0.92 IoU deadband thresholds.
    assert.equal(PRIVACY_MASK_SYNC_COOLDOWN_MS, 15000);
    assert.equal(PRIVACY_MASK_EDGE_DELTA_THRESHOLD, 0.025);
    assert.equal(PRIVACY_MASK_IOU_THRESHOLD, 0.92);

    const poly = formatBoxToFrigatePolygon([0.5, 0.2, 0.3, 0.3]);
    assert.equal(poly, '0.500,0.200,0.500,0.500,0.800,0.500,0.800,0.200');
    assert.deepEqual(parseFrigatePolygonToBox(poly), [0.5, 0.2, 0.3, 0.3]);
    assert.deepEqual(parseFrigatePolygonToBox([poly]), [0.5, 0.2, 0.3, 0.3]);
    assert.equal(parseFrigatePolygonToBox('invalid'), null);
    assert.equal(parseFrigatePolygonToBox('0.1,0.1,0.1,0.1'), null);
    assert.equal(parseFrigatePolygonToBox(null), null);

    // Absent synced box always exceeds deadband (triggers initial creation)
    assert.equal(exceedsFrigateMaskDeadband(null, [0.5, 0.2, 0.3, 0.3]), true);

    // Small jitter: 1% edge delta and IoU ~0.935 (>= 0.92) -> within deadband
    assert.equal(exceedsFrigateMaskDeadband([0.5, 0.2, 0.3, 0.3], [0.51, 0.2, 0.3, 0.3]), false);

    // Large box shifted by exact 2.5% edge delta (IoU ~0.939 >= 0.92) -> exceeds deadband via edge delta
    assert.equal(exceedsFrigateMaskDeadband([0.1, 0.1, 0.8, 0.8], [0.125, 0.1, 0.8, 0.8]), true);

    // Small box shifted by 1% edge delta (< 2.5%) but IoU = 0.667 (< 0.92) -> exceeds deadband via IoU
    assert.equal(exceedsFrigateMaskDeadband([0.5, 0.5, 0.05, 0.05], [0.51, 0.5, 0.05, 0.05]), true);
  });

  it(
    'Verify syncing privacy masks per frigate_mask mode (motion/objects/both/none) ' +
      'independent of card_frigate_mask',
    async () => {
      // Verify: active eufy_bridge_mask_<id> entries sync to motion.mask and/or objects.mask according to each
      // mask's frigateMask ('motion', 'objects', 'both', 'none'), applying frigateBottomPad to objects.mask,
      // even when card_frigate_mask is false.
      const camCfg = {
        name: 'nursery_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.20:554/live0',
        card_theme: 'glance',
        card_frigate_mask: false,
        privacy_masks: [
          {
            id: 'tv_motion',
            target: 'region',
            detector: 'static',
            approx_box: [0.5, 0.1, 0.3, 0.2],
            frigate_mask: 'motion',
          },
          {
            id: 'tv_objects',
            target: 'region',
            detector: 'static',
            approx_box: [0.1, 0.2, 0.2, 0.2],
            frigate_mask: 'objects',
            frigate_bottom_pad: 0.05,
          },
          {
            id: 'tv_both',
            target: 'region',
            detector: 'static',
            approx_box: [0.4, 0.5, 0.2, 0.2],
            frigate_mask: 'both',
            frigate_bottom_pad: 0.05,
          },
          {
            id: 'tv_none',
            target: 'region',
            detector: 'static',
            approx_box: [0.05, 0.05, 0.1, 0.1],
            frigate_mask: 'none',
          },
        ],
      };
      const cam = new Camera(camCfg, {
        frame: null,
        lastSeen: '',
        privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(camCfg)),
      });

      /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
      const frigateCameras = {
        nursery_cam: {
          motion: {mask: {user_crib: {enabled: true, coordinates: '0.01,0.01,0.01,0.1,0.1,0.1,0.1,0.01'}}},
          objects: {mask: {user_bed: {enabled: true, coordinates: '0.02,0.02,0.02,0.1,0.1,0.1,0.1,0.02'}}},
        },
      };
      /**
       * @type {Array<{
       *   update_topic: string,
       *   config_data: {cameras: Record<string, Record<string, {mask: Record<string, unknown>}>>},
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
                  return {cameras: frigateCameras};
                },
              })
            );
          }
          if (String(url).includes('/api/config/set')) {
            const payload = JSON.parse(String(opts.body || ''));
            putCalls.push(payload);
            for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
              for (const sec of ['motion', 'objects']) {
                const maskPatch = sections[sec] && sections[sec].mask;
                if (!maskPatch) continue;
                const target =
                  sec === 'motion' ? frigateCameras[camName].motion.mask : frigateCameras[camName].objects.mask;
                for (const [key, val] of Object.entries(maskPatch)) {
                  if (val === '') {
                    delete target[key];
                  } else {
                    target[key] = val;
                  }
                }
              }
            }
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
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 100000,
        });

        assert.equal(putCalls.length, 2);
        const motionMask = frigateCameras.nursery_cam.motion.mask;
        const objectsMask = frigateCameras.nursery_cam.objects.mask;

        // Motion has tv_motion + tv_both (coverBox without frigate_bottom_pad) + preserved user_crib
        assert.deepEqual(Object.keys(motionMask).sort(), [
          'eufy_bridge_mask_tv_both',
          'eufy_bridge_mask_tv_motion',
          'user_crib',
        ]);
        assert.equal(
          /** @type {{coordinates: string}} */ (motionMask.eufy_bridge_mask_tv_motion).coordinates,
          '0.500,0.100,0.500,0.300,0.800,0.300,0.800,0.100'
        );
        assert.equal(
          /** @type {{coordinates: string}} */ (motionMask.eufy_bridge_mask_tv_both).coordinates,
          '0.400,0.500,0.400,0.700,0.600,0.700,0.600,0.500'
        );

        // Objects has tv_objects + tv_both (with frigate_bottom_pad: +0.05 * 0.2 = +0.01 bottom) + preserved user_bed
        assert.deepEqual(Object.keys(objectsMask).sort(), [
          'eufy_bridge_mask_tv_both',
          'eufy_bridge_mask_tv_objects',
          'user_bed',
        ]);
        assert.equal(
          /** @type {{coordinates: string}} */ (objectsMask.eufy_bridge_mask_tv_objects).coordinates,
          '0.100,0.200,0.100,0.410,0.300,0.410,0.300,0.200'
        );
        assert.equal(
          /** @type {{coordinates: string}} */ (objectsMask.eufy_bridge_mask_tv_both).coordinates,
          '0.400,0.500,0.400,0.710,0.600,0.710,0.600,0.500'
        );

        // Neither section receives tv_none or eufy_bridge_card
        assert.equal(motionMask.eufy_bridge_mask_tv_none, undefined);
        assert.equal(objectsMask.eufy_bridge_mask_tv_none, undefined);
        assert.equal(motionMask.eufy_bridge_card, undefined);
        assert.equal(objectsMask.eufy_bridge_card, undefined);

        // Follow-up sync after cooldown with identical masks issues zero PUTs
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 120000,
        });
        assert.equal(putCalls.length, 2);
      } finally {
        global.fetch = origFetch;
      }
    }
  );

  it('Verify multi-instance _2/_3 Frigate mask keys and automatic cleanup when instances shrink', async () => {
    // Verify: multi-instance detections sync eufy_bridge_mask_<id>, _2, _3 keys and delete orphaned
    // _2/_3 entries once the instance count drops while keeping user masks intact.
    /** @type {Array<{target: string, box: readonly [number, number, number, number], score: number}>} */
    let nextDetections = [
      {target: 'tv', box: [0.1, 0.1, 0.2, 0.2], score: 0.95},
      {target: 'tv', box: [0.4, 0.1, 0.2, 0.2], score: 0.9},
      {target: 'tv', box: [0.7, 0.1, 0.2, 0.2], score: 0.85},
    ];
    const camCfg = resolveCameraConfig({
      name: 'playroom_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.21:554/live0',
      card_frigate_mask: false,
      privacy_masks: [
        {
          id: 'screen',
          target: 'tv',
          detector: 'onnx',
          max_instances: 0,
          padding: 0,
          frigate_mask: 'both',
        },
      ],
    });
    const cam = new Camera(camCfg);
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          locate: async () =>
            Object.freeze({detector: 'onnx', detections: Object.freeze(nextDetections), durationMs: 5, ok: true}),
        },
      },
      cacheDir: '',
    });
    cam.privacyMasks = tracker;

    const dummyFrame = new Uint8Array(1280 * 720 * 1.5);
    await tracker.runProbe(dummyFrame, 10000);
    assert.equal(tracker.getActiveMasks().length, 3);

    /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
    const frigateCameras = {
      playroom_cam: {
        motion: {mask: {user_window: {enabled: true, coordinates: '0,0,0,0.1,0.1,0.1,0.1,0'}}},
        objects: {mask: {}},
      },
    };
    /**
     * @type {Array<{
     *   update_topic: string,
     *   config_data: {cameras: Record<string, Record<string, {mask: Record<string, unknown>}>>},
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
                return {cameras: frigateCameras};
              },
            })
          );
        }
        if (String(url).includes('/api/config/set')) {
          const payload = JSON.parse(String(opts.body || ''));
          putCalls.push(payload);
          for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
            for (const sec of ['motion', 'objects']) {
              const maskPatch = sections[sec] && sections[sec].mask;
              if (!maskPatch) continue;
              const target =
                sec === 'motion' ? frigateCameras[camName].motion.mask : frigateCameras[camName].objects.mask;
              for (const [key, val] of Object.entries(maskPatch)) {
                if (val === '') {
                  delete target[key];
                } else {
                  target[key] = val;
                }
              }
            }
          }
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
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 10000,
      });

      assert.deepEqual(Object.keys(frigateCameras.playroom_cam.motion.mask).sort(), [
        'eufy_bridge_mask_screen',
        'eufy_bridge_mask_screen_2',
        'eufy_bridge_mask_screen_3',
        'user_window',
      ]);
      assert.deepEqual(Object.keys(frigateCameras.playroom_cam.objects.mask).sort(), [
        'eufy_bridge_mask_screen',
        'eufy_bridge_mask_screen_2',
        'eufy_bridge_mask_screen_3',
      ]);

      // Shrink to 1 active instance and sync after >= 15s cooldown -> deletes _2 and _3
      nextDetections = [{target: 'tv', box: [0.1, 0.1, 0.2, 0.2], score: 0.95}];
      await tracker.runProbe(dummyFrame, 30000);
      assert.equal(tracker.getActiveMasks().length, 1);

      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 30000,
      });

      assert.deepEqual(Object.keys(frigateCameras.playroom_cam.motion.mask).sort(), [
        'eufy_bridge_mask_screen',
        'user_window',
      ]);
      assert.deepEqual(Object.keys(frigateCameras.playroom_cam.objects.mask).sort(), ['eufy_bridge_mask_screen']);
    } finally {
      global.fetch = origFetch;
    }
  });

  it(
    'Verify deadband and >= 15s per-camera cooldown gating before pushing updated ' + 'eufy_bridge_mask_* polygons',
    async () => {
      // Verify: small jitter within deadband does not PUT; large shifts wait for >= 15s per-camera cooldown without
      // blocking sibling cameras; IoU < 0.92 triggers update even with < 2.5% edge delta; forceResync skips cooldown.
      /** @type {readonly [number, number, number, number]} */
      let camABox = [0.2, 0.2, 0.4, 0.4];
      /** @type {readonly [number, number, number, number]} */
      let camBBox = [0.5, 0.5, 0.05, 0.05];

      const camACfg = resolveCameraConfig({
        name: 'cam_a',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.30:554/live0',
        card_frigate_mask: false,
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', padding: 0, frigate_mask: 'motion'}],
      });
      const camBCfg = resolveCameraConfig({
        name: 'cam_b',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.31:554/live0',
        card_frigate_mask: false,
        privacy_masks: [{id: 'lamp', target: 'tv', detector: 'onnx', padding: 0, frigate_mask: 'motion'}],
      });
      const camA = new Camera(camACfg);
      const camB = new Camera(camBCfg);
      const trackerA = new PrivacyMaskTracker(camACfg, {
        locators: {
          onnx: {
            name: 'onnx',
            locate: async () =>
              Object.freeze({
                detector: 'onnx',
                detections: Object.freeze([{target: 'tv', box: camABox, score: 0.95}]),
                durationMs: 5,
                ok: true,
              }),
          },
        },
        cacheDir: '',
      });
      const trackerB = new PrivacyMaskTracker(camBCfg, {
        locators: {
          onnx: {
            name: 'onnx',
            locate: async () =>
              Object.freeze({
                detector: 'onnx',
                detections: Object.freeze([{target: 'tv', box: camBBox, score: 0.95}]),
                durationMs: 5,
                ok: true,
              }),
          },
        },
        cacheDir: '',
      });
      camA.privacyMasks = trackerA;
      camB.privacyMasks = trackerB;

      const dummyFrame = new Uint8Array(1280 * 720 * 1.5);
      await trackerA.runProbe(dummyFrame, 10000);
      await trackerB.runProbe(dummyFrame, 10000);

      /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
      const frigateCameras = {
        cam_a: {motion: {mask: {}}, objects: {mask: {}}},
        cam_b: {motion: {mask: {}}, objects: {mask: {}}},
      };
      /**
       * @type {Array<{
       *   update_topic: string,
       *   config_data: {cameras: Record<string, Record<string, {mask: Record<string, unknown>}>>},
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
                  return {cameras: frigateCameras};
                },
              })
            );
          }
          if (String(url).includes('/api/config/set')) {
            const payload = JSON.parse(String(opts.body || ''));
            putCalls.push(payload);
            for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
              if (sections.motion && sections.motion.mask) {
                Object.assign(frigateCameras[camName].motion.mask, sections.motion.mask);
              }
            }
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
        // 1. Initial sync for camA only at t=10000
        await syncFrigateMotionMasks([camA], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 10000,
        });
        assert.equal(putCalls.length, 1);

        // 2. Large pan on camA at t=20000 (10s < 15s cooldown): camA is throttled, camB still pushes independently!
        camABox = [0.35, 0.2, 0.4, 0.4];
        await trackerA.runProbe(dummyFrame, 20000);
        await syncFrigateMotionMasks([camA, camB], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 20000,
        });
        assert.equal(putCalls.length, 2);
        assert.equal(putCalls[1].update_topic, 'config/cameras/cam_b/motion');
        assert.equal(
          /** @type {{coordinates: string}} */ (frigateCameras.cam_a.motion.mask.eufy_bridge_mask_tv).coordinates,
          '0.200,0.200,0.200,0.600,0.600,0.600,0.600,0.200'
        );

        // 3. At t=25000 (15s since camA's last push): camA cooldown expires and pushes updated polygon
        await syncFrigateMotionMasks([camA], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 25000,
        });
        assert.equal(putCalls.length, 3);
        assert.equal(putCalls[2].update_topic, 'config/cameras/cam_a/motion');
        assert.equal(
          /** @type {{coordinates: string}} */ (frigateCameras.cam_a.motion.mask.eufy_bridge_mask_tv).coordinates,
          '0.350,0.200,0.350,0.600,0.750,0.600,0.750,0.200'
        );

        // 4. Small jitter on camA (< 2.5% edge delta and IoU >= 0.92) at t=50000 (well past cooldown): 0 PUTs
        camABox = [0.37, 0.2, 0.4, 0.4]; // 0.02 shift -> EMA 0.4*0.02 = 0.008 (< 0.025), IoU ~0.96
        await trackerA.runProbe(dummyFrame, 50000);
        await syncFrigateMotionMasks([camA], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 50000,
        });
        assert.equal(putCalls.length, 3);

        // 5. Small box shift on camB (< 2.5% edge delta, IoU < 0.92) at t=50000 (30s after camB push): pushes!
        camBBox = [0.518, 0.5, 0.05, 0.05]; // EMA shifts by ~0.0072 -> IoU = (0.0428)/(0.0572) = 0.748 < 0.92
        await trackerB.runProbe(dummyFrame, 50000);
        await syncFrigateMotionMasks([camB], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 50000,
        });
        assert.equal(putCalls.length, 4);
        assert.equal(putCalls[3].update_topic, 'config/cameras/cam_b/motion');

        // 6. forceResync bypasses cooldown immediately (e.g., Frigate restart recovery)
        camABox = [0.5, 0.2, 0.4, 0.4];
        await trackerA.runProbe(dummyFrame, 52000);
        await syncFrigateMotionMasks([camA], {
          forceResync: true,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 52000,
        });
        assert.equal(putCalls.length, 5);
        assert.equal(putCalls[4].update_topic, 'config/cameras/cam_a/motion');
      } finally {
        global.fetch = origFetch;
      }
    }
  );

  it(
    'Verify orphan cleanup independent of card_frigate_mask while preserving user masks ' + 'and AT-17 card parity',
    async () => {
      // Verify: orphaned eufy_bridge_mask_* keys are removed when privacy_masks are removed, set to
      // frigate_mask='none', or cleared, even when card_frigate_mask is false; user masks and eufy_bridge_card stay
      // untouched; and AT-17 card mask sync/deletion runs independently of privacy mask cooldowns.
      const removedMasksCam = new Camera({
        name: 'removed_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.40:554/live0',
        card_theme: 'glance',
        card_frigate_mask: false,
      });
      const disabledMaskCfg = {
        name: 'disabled_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.41:554/live0',
        card_theme: 'glance',
        card_frigate_mask: false,
        privacy_masks: [
          {
            id: 'tv',
            target: 'region',
            detector: 'static',
            approx_box: [0.5, 0.2, 0.3, 0.3],
            frigate_mask: 'none',
          },
        ],
      };
      const disabledMaskCam = new Camera(disabledMaskCfg, {
        frame: null,
        lastSeen: '',
        privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(disabledMaskCfg)),
      });
      const cardNoneWithPrivacyCfg = {
        name: 'card_none_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.42:554/live0',
        card_theme: 'none',
        card_frigate_mask: true,
        privacy_masks: [
          {
            id: 'tv',
            target: 'region',
            detector: 'static',
            approx_box: [0.5, 0.2, 0.3, 0.3],
            frigate_mask: 'motion',
          },
        ],
      };
      const cardNoneWithPrivacyCam = new Camera(cardNoneWithPrivacyCfg, {
        frame: null,
        lastSeen: '',
        privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(cardNoneWithPrivacyCfg)),
      });

      /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
      const frigateCameras = {
        removed_cam: {
          motion: {
            mask: {
              eufy_bridge_mask_old_tv: {enabled: true, coordinates: '0.5,0.2,0.5,0.5,0.8,0.5,0.8,0.2'},
              eufy_bridge_card: {enabled: true, coordinates: '0.01,0.9,0.01,0.99,0.2,0.99,0.2,0.9'},
              user_trees: {enabled: true, coordinates: '0.1,0.1,0.1,0.2,0.2,0.2,0.2,0.1'},
            },
          },
          objects: {
            mask: {
              eufy_bridge_mask_old_tv_2: {enabled: false, coordinates: '0.5,0.2,0.5,0.5,0.8,0.5,0.8,0.2'},
              user_street: {enabled: true, coordinates: '0.2,0.2,0.2,0.4,0.4,0.4,0.4,0.2'},
            },
          },
        },
        disabled_cam: {
          motion: {
            mask: {
              eufy_bridge_mask_tv: {enabled: true, coordinates: '0.5,0.2,0.5,0.5,0.8,0.5,0.8,0.2'},
              user_porch: {enabled: true, coordinates: '0.1,0.1,0.1,0.2,0.2,0.2,0.2,0.1'},
            },
          },
          objects: {
            mask: {
              eufy_bridge_mask_tv: {enabled: true, coordinates: '0.5,0.2,0.5,0.5,0.8,0.5,0.8,0.2'},
            },
          },
        },
        card_none_cam: {
          motion: {
            mask: {
              eufy_bridge_card: {enabled: true, coordinates: '0.01,0.9,0.01,0.99,0.2,0.99,0.2,0.9'},
              eufy_bridge_mask_stale: {enabled: true, coordinates: '0.1,0.1,0.1,0.2,0.2,0.2,0.2,0.1'},
              user_crib: {enabled: true, coordinates: '0.2,0.2,0.2,0.3,0.3,0.3,0.3,0.2'},
            },
          },
          objects: {
            mask: {
              eufy_bridge_card: {enabled: false, coordinates: '0.01,0.9,0.01,0.99,0.2,0.99,0.2,0.9'},
              eufy_bridge_mask_tv: {enabled: true, coordinates: '0.5,0.2,0.5,0.5,0.8,0.5,0.8,0.2'},
              user_floor: {enabled: true, coordinates: '0.3,0.3,0.3,0.4,0.4,0.4,0.4,0.3'},
            },
          },
        },
      };
      const origFetch = global.fetch;

      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          if (String(url).endsWith('/api/config')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                async json() {
                  return {cameras: frigateCameras};
                },
              })
            );
          }
          if (String(url).includes('/api/config/set')) {
            const payload = JSON.parse(String(opts.body || ''));
            for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
              for (const sec of ['motion', 'objects']) {
                const maskPatch = sections[sec] && sections[sec].mask;
                if (!maskPatch) continue;
                const target =
                  sec === 'motion' ? frigateCameras[camName].motion.mask : frigateCameras[camName].objects.mask;
                for (const [key, val] of Object.entries(maskPatch)) {
                  if (val === '') {
                    delete target[key];
                  } else {
                    target[key] = val;
                  }
                }
              }
            }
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
        await syncFrigateMotionMasks([removedMasksCam, disabledMaskCam, cardNoneWithPrivacyCam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 10000,
        });

        // removed_cam: orphans removed; eufy_bridge_card (card_frigate_mask=false) and user masks untouched
        assert.deepEqual(Object.keys(frigateCameras.removed_cam.motion.mask).sort(), [
          'eufy_bridge_card',
          'user_trees',
        ]);
        assert.deepEqual(Object.keys(frigateCameras.removed_cam.objects.mask).sort(), ['user_street']);

        // disabled_cam: frigate_mask='none' cleans both motion & objects orphans while keeping user_porch
        assert.deepEqual(Object.keys(frigateCameras.disabled_cam.motion.mask).sort(), ['user_porch']);
        assert.deepEqual(Object.keys(frigateCameras.disabled_cam.objects.mask).sort(), []);

        // card_none_cam: card_theme='none' deletes eufy_bridge_card (AT-17), applies active eufy_bridge_mask_tv
        // to motion only, removes orphaned eufy_bridge_mask_stale (motion) & eufy_bridge_mask_tv (objects),
        // and keeps user_crib + user_floor untouched
        assert.deepEqual(Object.keys(frigateCameras.card_none_cam.motion.mask).sort(), [
          'eufy_bridge_mask_tv',
          'user_crib',
        ]);
        assert.deepEqual(Object.keys(frigateCameras.card_none_cam.objects.mask).sort(), ['user_floor']);
      } finally {
        global.fetch = origFetch;
      }
    }
  );

  it('Verify cleared dynamic masks remove Frigate orphans and AT-17 card sync ignores privacy cooldown', async () => {
    // Verify: a tracked privacy mask cleared after miss_threshold removes its Frigate key while preserving
    // user masks, and eufy_bridge_card sync (AT-17) is never blocked by privacy-mask cooldown.
    let detectTv = true;
    const camCfg = resolveCameraConfig({
      name: 'living_room',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.50:554/live0',
      card_theme: 'glance',
      card_position: 'bottom-left',
      card_frigate_mask: true,
      mask_tracking: {miss_threshold: 1},
      privacy_masks: [
        {
          id: 'tv',
          target: 'tv',
          detector: 'onnx',
          padding: 0,
          frigate_mask: 'motion',
        },
      ],
    });
    const cam = new Camera(camCfg);
    const tracker = new PrivacyMaskTracker(camCfg, {
      locators: {
        onnx: {
          name: 'onnx',
          locate: async () =>
            Object.freeze({
              detector: 'onnx',
              detections: Object.freeze(
                detectTv ? [{target: 'tv', box: /** @type {const} */ ([0.5, 0.2, 0.3, 0.3]), score: 0.9}] : []
              ),
              durationMs: 5,
              ok: true,
            }),
        },
      },
      cacheDir: '',
      width: 96,
      height: 54,
    });
    cam.privacyMasks = tracker;

    // Build two distinct textured luma frames so SceneChangeGate confirms a real camera pose change
    const buildFrame = (/** @type {number} */ shift) => {
      const buf = new Uint8Array((96 * 54 * 3) / 2);
      buf.fill(128, 96 * 54);
      for (let y = 0; y < 54; y++) {
        for (let x = 0; x < 96; x++) {
          buf[y * 96 + x] = (Math.floor((x + shift) / 12) + Math.floor(y / 9)) & 1 ? 200 : 40;
        }
      }
      return buf;
    };
    const frameA = buildFrame(0);
    const frameB = buildFrame(12);
    tracker.evaluateFrame(frameA, 10000);
    await tracker.runProbe(frameA, 10000);
    assert.equal(tracker.getActiveMasks().length, 1);

    /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
    const frigateCameras = {
      living_room: {
        motion: {mask: {user_zone: {enabled: true, coordinates: '0.01,0.01,0.01,0.1,0.1,0.1,0.1,0.01'}}},
        objects: {mask: {}},
      },
    };
    const origFetch = global.fetch;

    global.fetch = /** @type {typeof fetch} */ (
      async (url, opts = {}) => {
        if (String(url).endsWith('/api/config')) {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async json() {
                return {cameras: frigateCameras};
              },
            })
          );
        }
        if (String(url).includes('/api/config/set')) {
          const payload = JSON.parse(String(opts.body || ''));
          for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
            for (const sec of ['motion', 'objects']) {
              const maskPatch = sections[sec] && sections[sec].mask;
              if (!maskPatch) continue;
              const target =
                sec === 'motion' ? frigateCameras[camName].motion.mask : frigateCameras[camName].objects.mask;
              for (const [key, val] of Object.entries(maskPatch)) {
                if (val === '') {
                  delete target[key];
                } else {
                  target[key] = val;
                }
              }
            }
          }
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
      configureFrigateMasksHooks({onSeedOfflineSnapshots: () => {}});
      // Initial sync applies both eufy_bridge_card and eufy_bridge_mask_tv
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 10000,
      });
      assert.deepEqual(Object.keys(frigateCameras.living_room.motion.mask).sort(), [
        'eufy_bridge_card',
        'eufy_bridge_mask_tv',
        'user_zone',
      ]);
      assert.deepEqual(Object.keys(frigateCameras.living_room.objects.mask).sort(), ['eufy_bridge_card']);

      // Simulate Frigate losing eufy_bridge_card while privacy mask is within 15s cooldown (t=15000)
      delete frigateCameras.living_room.motion.mask.eufy_bridge_card;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 15000,
      });
      assert.ok(
        frigateCameras.living_room.motion.mask.eufy_bridge_card,
        'AT-17 eufy_bridge_card must re-apply immediately even during privacy-mask cooldown'
      );

      // Now pan camera and clear the TV mask after miss_threshold=1
      detectTv = false;
      tracker.evaluateFrame(frameB, 26000);
      await tracker.runProbe(frameB, 26000);
      assert.equal(tracker.getActiveMasks().length, 0);

      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 26000,
      });
      assert.deepEqual(Object.keys(frigateCameras.living_room.motion.mask).sort(), ['eufy_bridge_card', 'user_zone']);
    } finally {
      resetFrigateMasksHooks();
      global.fetch = origFetch;
    }
  });

  it('syncs native arbitrary N-point polygons to Frigate motion.mask and objects.mask with bottom pad', async () => {
    // Verify: N-point polygon masks push exact comma-separated normalized vertex coordinates to Frigate
    // motion.mask (coverPolygon) and objects.mask (frigatePolygon with downward frigate_bottom_pad).
    const polyCfg = {
      name: 'poly_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.55:554/live0',
      card_frigate_mask: false,
      privacy_masks: [
        {
          id: 'pentagon_tv',
          target: 'region',
          detector: 'static',
          polygon: [
            [0.2, 0.2],
            [0.4, 0.1],
            [0.6, 0.2],
            [0.55, 0.5],
            [0.25, 0.5],
          ],
          cover: 'frost',
          frigate_mask: 'both',
          frigate_bottom_pad: 0.1,
        },
      ],
    };
    const cam = new Camera(polyCfg, {
      frame: null,
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(polyCfg)),
    });
    /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
    const frigateCameras = {poly_cam: {motion: {mask: {}}, objects: {mask: {}}}};
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url, opts = {}) => {
        if (String(url).endsWith('/api/config')) {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async json() {
                return {cameras: frigateCameras};
              },
            })
          );
        }
        const payload = JSON.parse(String(opts.body || ''));
        for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
          if (sections.motion && sections.motion.mask) {
            Object.assign(frigateCameras[camName].motion.mask, sections.motion.mask);
          }
          if (sections.objects && sections.objects.mask) {
            Object.assign(frigateCameras[camName].objects.mask, sections.objects.mask);
          }
        }
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            async text() {
              return '';
            },
          })
        );
      }
    );
    try {
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        now: 10000,
      });
      const motionEntry = /** @type {{ coordinates: string }} */ (
        /** @type {Record<string, unknown>} */ (frigateCameras.poly_cam.motion.mask).eufy_bridge_mask_pentagon_tv
      );
      const objectsEntry = /** @type {{ coordinates: string }} */ (
        /** @type {Record<string, unknown>} */ (frigateCameras.poly_cam.objects.mask).eufy_bridge_mask_pentagon_tv
      );
      assert.equal(motionEntry.coordinates, '0.200,0.200,0.400,0.100,0.600,0.200,0.550,0.500,0.250,0.500');
      assert.equal(objectsEntry.coordinates, '0.200,0.200,0.400,0.100,0.600,0.200,0.550,0.540,0.250,0.540');

      const {getCameraPrivacyMaskSyncSummary} = require('../../../../src/adapters/frigate/masks');
      const syncSummary = getCameraPrivacyMaskSyncSummary('poly_cam');
      assert.deepEqual(syncSummary, {
        connected: true,
        motionCount: 1,
        objectsCount: 1,
        lastPushAt: 10000,
      });
    } finally {
      global.fetch = origFetch;
    }
  });

  it('routes offline snapshot re-seeding on Frigate recovery and mask reapply through explicit hooks', async () => {
    // Verify: frigate-masks.js invokes configured (or per-call) onSeedOfflineSnapshots on Frigate API recovery
    // and when a previously synced card mask is re-applied, without importing media/encoder.
    const cam = new Camera({
      serial: 'T8161T0000000909',
      name: 'hook_mask_cam',
      mode: 'rtsp',
      card_theme: 'glance',
      card_position: 'bottom-left',
      card_frigate_mask: true,
    });
    /** @type {Camera[][]} */
    const seededBatches = [];
    /** @type {Camera[][]} */
    const perCallSeeds = [];
    let failConfig = true;
    /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
    const frigateCameras = {hook_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}};
    const origFetch = global.fetch;

    try {
      configureFrigateMasksHooks({
        onSeedOfflineSnapshots: (/** @type {Camera[]} */ cams) => {
          seededBatches.push(cams);
        },
      });
      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          if (String(url).endsWith('/api/config')) {
            if (failConfig) {
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: false,
                  status: 503,
                  async text() {
                    return 'unavailable';
                  },
                })
              );
            }
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                async json() {
                  return {cameras: frigateCameras};
                },
              })
            );
          }
          const payload = JSON.parse(String(opts.body || ''));
          for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
            if (sections.motion && sections.motion.mask) {
              Object.assign(frigateCameras[camName].motion.mask, sections.motion.mask);
            }
            if (sections.objects && sections.objects.mask) {
              Object.assign(frigateCameras[camName].objects.mask, sections.objects.mask);
            }
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async text() {
                return '';
              },
            })
          );
        }
      );

      // 1. Outage -> recovery invokes configured onSeedOfflineSnapshots
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
      });
      assert.equal(seededBatches.length, 0);

      failConfig = false;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
      });
      assert.equal(seededBatches.length, 1);
      assert.deepEqual(seededBatches[0], [cam]);

      // 2. Prior mask disappeared -> re-apply invokes per-call onSeedOfflineSnapshots override
      delete frigateCameras.hook_mask_cam.motion.mask.eufy_bridge_card;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        onSeedOfflineSnapshots: (/** @type {Camera[]} */ cams) => {
          perCallSeeds.push(cams);
        },
      });
      assert.equal(seededBatches.length, 1);
      assert.equal(perCallSeeds.length, 1);
      assert.deepEqual(perCallSeeds[0], [cam]);

      // 3. Reset clears module hook back to unwired state and fails loudly on recovery without a per-call override.
      resetFrigateMasksHooks();
      failConfig = true;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
      });
      failConfig = false;
      await assert.rejects(
        () =>
          syncFrigateMotionMasks([cam], {
            forceResync: false,
            shuttingDown: false,
            frigateUrl: 'http://frigate.local:5000',
          }),
        /onSeedOfflineSnapshots/
      );
      assert.equal(seededBatches.length, 1);

      // 4. Subsequent sync with per-call override still succeeds (isSyncingMasks released by finally).
      failConfig = true;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
      });
      failConfig = false;
      await syncFrigateMotionMasks([cam], {
        forceResync: false,
        shuttingDown: false,
        frigateUrl: 'http://frigate.local:5000',
        onSeedOfflineSnapshots: (/** @type {Camera[]} */ cams) => {
          perCallSeeds.push(cams);
        },
      });
      assert.equal(perCallSeeds.length, 2);
    } finally {
      resetFrigateMasksHooks();
      global.fetch = origFetch;
    }
  });

  it('Verify: handleEncoderReconnectMaskSync and checkPeriodicMaskSync schedule and guard mask resyncs', async (t) => {
    const {flushAsync} = require('../../../helpers/async');
    mock.timers.enable({apis: ['setTimeout', 'Date'], now: 200_000});
    const cam = new Camera({
      serial: 'T8161T0000000910',
      name: 'periodic_mask_cam',
      mode: 'rtsp',
      card_theme: 'glance',
      card_frigate_mask: true,
    });
    let fetchCalls = 0;
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        fetchCalls += 1;
        if (String(url).endsWith('/api/config')) {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async json() {
                return {cameras: {periodic_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
              },
            })
          );
        }
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            async text() {
              return '';
            },
          })
        );
      }
    );
    try {
      configureFrigateMasksHooks({onSeedOfflineSnapshots: () => {}});
      // Reconnect sync marks down immediately and resyncs after 6s when not shutting down.
      let shuttingDown = false;
      handleEncoderReconnectMaskSync([cam], () => shuttingDown);
      assert.equal(isFrigateConnected(), false);
      mock.timers.tick(5_999);
      await flushAsync(4);
      assert.equal(fetchCalls, 0);
      mock.timers.tick(1);
      await flushAsync(6);
      assert.equal(fetchCalls, 3);
      assert.equal(isFrigateConnected(), true);

      // Shutting down skips the delayed reconnect sync.
      fetchCalls = 0;
      shuttingDown = true;
      handleEncoderReconnectMaskSync([cam], () => shuttingDown);
      mock.timers.tick(6_000);
      await flushAsync(4);
      assert.equal(fetchCalls, 0);

      // checkPeriodicMaskSync waits 60s since last sync before polling again.
      await syncFrigateMotionMasks([cam], {forceResync: false, shuttingDown: false, frigateUrl: 'http://frigate:5000'});
      const afterSync = fetchCalls;
      checkPeriodicMaskSync([cam], Date.now() + 59_999, false);
      await flushAsync(4);
      assert.equal(fetchCalls, afterSync);
      checkPeriodicMaskSync([cam], Date.now() + 60_000, false);
      await flushAsync(6);
      assert.equal(fetchCalls > afterSync, true);
      void t;
    } finally {
      resetFrigateMasksHooks();
      global.fetch = origFetch;
      mock.timers.reset();
    }
  });

  it(
    'Verify: syncFrigateMotionMasks enforces re-entrancy, shutdown/empty-URL guards, ' +
      'empty-cams health reset, and /api/config network throws',
    async () => {
      const {flushAsync} = require('../../../helpers/async');
      const cam = new Camera({
        serial: 'T8161T0000000911',
        name: 'guard_mask_cam',
        mode: 'rtsp',
        card_theme: 'glance',
        card_frigate_mask: true,
      });
      const origFetch = global.fetch;
      let fetchCalls = 0;
      /** @type {(() => void)|null} */
      let releaseConfig = null;
      try {
        global.fetch = async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            await new Promise((resolve) => {
              releaseConfig = /** @type {() => void} */ (resolve);
            });
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async json() {
                return {cameras: {guard_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
              },
              async text() {
                return '';
              },
            })
          );
        };

        await syncFrigateMotionMasks([cam], {shuttingDown: true, frigateUrl: 'http://frigate:5000'});
        await syncFrigateMotionMasks([cam], {shuttingDown: false, frigateUrl: ''});
        assert.equal(fetchCalls, 0);

        // Concurrent call while first GET /api/config is in flight is dropped.
        const first = syncFrigateMotionMasks([cam], {shuttingDown: false, frigateUrl: 'http://frigate:5000'});
        const second = syncFrigateMotionMasks([cam], {shuttingDown: false, frigateUrl: 'http://frigate:5000'});
        await flushAsync(2);
        assert.equal(fetchCalls, 1);
        const releaseFn = /** @type {(() => void)|null} */ (releaseConfig);
        assert.ok(releaseFn);
        releaseFn();
        await Promise.all([first, second]);

        // GET /api/config network throw marks Frigate down; cams.length === 0 resets health back to connected.
        global.fetch = async () => {
          throw new Error('ECONNREFUSED frigate:5000');
        };
        await syncFrigateMotionMasks([cam], {shuttingDown: false, frigateUrl: 'http://frigate:5000'});
        assert.equal(isFrigateConnected(), false);

        await syncFrigateMotionMasks([], {shuttingDown: false, frigateUrl: 'http://frigate:5000'});
        assert.equal(isFrigateConnected(), true);
      } finally {
        global.fetch = origFetch;
      }
    }
  );

  it(
    'Verify: preserves cached privacy state on PUT failures, falls back to cache when mask dict omitted, ' +
      're-applies disabled entries, short-circuits synced card sections, and skips markMaskSynced on partial failure',
    async () => {
      const camCfg = resolveCameraConfig({
        name: 'resilience_cam',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.91/live0',
        card_theme: 'glance',
        card_frigate_mask: false,
        privacy_masks: [
          {
            id: 'tv',
            target: 'region',
            detector: 'static',
            approx_box: [0.2, 0.2, 0.3, 0.3],
            frigate_mask: 'motion',
          },
        ],
      });
      const cam = new Camera(camCfg, {
        frame: null,
        lastSeen: '',
        privacyMasks: new PrivacyMaskTracker(camCfg),
      });
      /** @type {Record<string, unknown>} */
      let motionObj = {mask: {}};
      /** @type {'ok'|'http_500'|'throw'} */
      let putMode = 'ok';
      let putCalls = 0;
      const origFetch = global.fetch;

      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          if (String(url).endsWith('/api/config')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                async json() {
                  return {cameras: {resilience_cam: {motion: motionObj, objects: {mask: {}}}}};
                },
              })
            );
          }
          putCalls += 1;
          if (putMode === 'throw') {
            throw new Error('PUT network failure');
          }
          if (putMode === 'http_500') {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: false,
                status: 500,
                async text() {
                  return 'server error';
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        // 1. Seed initial synced privacy mask at t=10000.
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 10_000,
        });
        assert.deepEqual(getCameraPrivacyMaskSyncSummary('resilience_cam'), {
          connected: true,
          motionCount: 1,
          objectsCount: 0,
          lastPushAt: 10_000,
        });

        // 2. When Frigate omits motion.mask dict (!hasMaskDict), cached box satisfies deadband -> 0 PUTs.
        putCalls = 0;
        motionObj = {};
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 30_000,
        });
        assert.equal(putCalls, 0);

        // 3. Disabled entry (enabled: false) triggers re-apply; HTTP 500 and throw preserve lastPushAt/sections.
        motionObj = {
          mask: {
            eufy_bridge_mask_tv: {
              enabled: false,
              coordinates: '0.200,0.200,0.200,0.500,0.500,0.500,0.500,0.200',
            },
          },
        };
        putMode = 'http_500';
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 30_000,
        });
        assert.equal(putCalls, 1);
        assert.equal(getCameraPrivacyMaskSyncSummary('resilience_cam').lastPushAt, 10_000);
        assert.equal(getCameraPrivacyMaskSyncSummary('resilience_cam').motionCount, 1);

        putMode = 'throw';
        await syncFrigateMotionMasks([cam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 31_000,
        });
        assert.equal(putCalls, 2);
        assert.equal(getCameraPrivacyMaskSyncSummary('resilience_cam').lastPushAt, 10_000);
        assert.equal(getCameraPrivacyMaskSyncSummary('resilience_cam').motionCount, 1);

        // 4. syncSingleFrigateMaskSection short-circuits synced objects sections and catches throws.
        const cardCam = new Camera({
          serial: 'T8161T0000000912',
          name: 'card_partial_cam',
          mode: 'rtsp',
          card_theme: 'glance',
          card_frigate_mask: true,
        });
        const cardPoly = cardCam.getCard().computeMaskPolygon();
        cardCam.getCard().markMaskSynced(cardPoly);
        putCalls = 0;
        const shortCircuited = await syncSingleFrigateMaskSection(
          cardCam,
          {objects: {mask: {}}},
          {section: 'objects', poly: cardPoly, frigateUrl: 'http://frigate.local:5000'}
        );
        assert.equal(shortCircuited, 'verified');
        assert.equal(putCalls, 0);

        cardCam.getCard().resetMaskSync();
        putMode = 'throw';
        const thrownStatus = await syncSingleFrigateMaskSection(
          cardCam,
          {motion: {mask: {}}},
          {section: 'motion', poly: cardPoly, frigateUrl: 'http://frigate.local:5000'}
        );
        assert.equal(thrownStatus, 'failed');

        // 5. Partial-section failure in syncCameraCardMasks (motion ok, objects 500) skips markMaskSynced.
        let setCalls = 0;
        global.fetch = /** @type {typeof fetch} */ (
          async (url, opts = {}) => {
            if (String(url).endsWith('/api/config')) {
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  async json() {
                    return {cameras: {card_partial_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
                  },
                })
              );
            }
            setCalls += 1;
            const body = JSON.parse(String(opts.body || '{}'));
            const isObjects = String(body.update_topic).endsWith('/objects');
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: !isObjects,
                status: isObjects ? 500 : 200,
                async text() {
                  return isObjects ? 'objects fail' : '';
                },
              })
            );
          }
        );
        await syncFrigateMotionMasks([cardCam], {
          forceResync: false,
          shuttingDown: false,
          frigateUrl: 'http://frigate.local:5000',
          now: 40_000,
        });
        assert.equal(setCalls, 2);
        assert.equal(cardCam.getCard().hasSyncedMaskPolygon(), false);
      } finally {
        global.fetch = origFetch;
      }
    }
  );
});
