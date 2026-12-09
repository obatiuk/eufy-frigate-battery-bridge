// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate motion/object mask payload builders, polygon verification,
 * named eufy_bridge_card deletion, and PUT /api/config/set synchronization (src/services/frigate-masks.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {log} = require('../../../src/logger');
const {Camera} = require('../../../src/domain/camera');
const {
  resetFrigateMaskSyncState,
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  syncFrigateMotionMasks,
  syncSingleFrigateMaskSection,
} = require('../../../src/services/frigate-masks');
const {parseFrigateEventsResponse} = require('../../../src/services/frigate-client');
const {parseGo2rtcStreamTable} = require('../../../src/services/go2rtc-viewers');
const {isWsReady, stopWsClient} = require('../../../src/services/eufy/ws-transport');
const {syncStartupFrigateMasks} = require('../../../src/app');

installDefaultFetchStub();

afterEach(() => {
  resetFrigateMaskSyncState();
  mock.timers.reset();
});

describe('Frigate Motion & Object Mask Sync (src/services/frigate-masks.js)', () => {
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

      await syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown: false});
      assert.equal(putCalls.length, 4, 'Follow-up non-forced mask sync must not re-PUT synced masks');
    } finally {
      global.fetch = origFetch;
    }
  });
});
