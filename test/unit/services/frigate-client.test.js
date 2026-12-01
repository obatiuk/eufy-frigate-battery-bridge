// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate event label mapping, snapshot delays, tri-state idle checks,
 * wire-boundary event narrowing, and facade re-exports (src/services/frigate-client.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {Camera} = require('../../../src/domain/camera');
const {
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
  parseGo2rtcStreamTable,
  resolveFrigateEventLabel,
  computeRequiredSnapshotDelay,
  BACKFILL_SNAP_DELAY_MS,
} = require('../../../src/services/frigate-client');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('Frigate HTTP Client & Facade (src/services/frigate-client.js)', () => {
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

  it('splits mask sync, viewer polling, and upstream helpers while frigate-client.js re-exports them', () => {
    // Verify: mask sync (frigate-masks.js) and go2rtc viewer polling (go2rtc-viewers.js) own their state in separate
    // modules, shared HTTP helpers live in upstream-health.js, and frigate-client.js re-exports the identical
    // functions so every existing import keeps working.
    const client = require('../../../src/services/frigate-client');
    const masks = require('../../../src/services/frigate-masks');
    const viewers = require('../../../src/services/go2rtc-viewers');
    const health = require('../../../src/services/upstream-health');
    assert.equal(buildFrigateMaskPayload, masks.buildFrigateMaskPayload);
    assert.equal(buildFrigateMaskDeletePayload, masks.buildFrigateMaskDeletePayload);
    assert.equal(isFrigateMaskIntact, masks.isFrigateMaskIntact);
    assert.equal(parseFrigateCameraMasks, masks.parseFrigateCameraMasks);
    assert.equal(parseGo2rtcStreamTable, viewers.parseGo2rtcStreamTable);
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
    const {isFrigateCameraIdle, FRIGATE_CAMERA_STATES} = require('../../../src/services/frigate-client');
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

  it(
    'narrows Frigate events, Frigate camera masks, and go2rtc stream tables at wire boundaries ' +
      '(parseFrigateEventsResponse, parseFrigateCameraMasks, parseGo2rtcStreamTable)',
    () => {
      // Verify: boundary parsers normalize unknown Frigate and go2rtc JSON payloads into frozen discriminated
      // outcomes without propagating untyped records.
      const client = require('../../../src/services/frigate-client');
      const masks = require('../../../src/services/frigate-masks');
      const viewers = require('../../../src/services/go2rtc-viewers');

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

  it('files 10 fps 600-packet backfill Frigate events with 66s duration without hardcoded LIVE_FPS', async (t) => {
    // Verify: postFrigateCreateEvent delegates duration computation to cam.completeFrigateEventFiling(now) without
    // passing a hardcoded LIVE_FPS override, filing 66s (not 46s) on a 600-packet 10 fps night-vision backfill clip.
    const {flushAsync} = require('../../helpers/async');
    const {FRAME} = require('../../../src/config');
    const {frigateEvent} = require('../../../src/services/frigate-client');

    mock.timers.enable({apis: ['setTimeout', 'Date'], now: 50_000});
    const cam = new Camera({serial: 'SN0000000479', name: 'night_bf_cam', mode: 'backfill', startup_snapshot: false});
    cam.beginBackfillDownload(
      {
        storagePath: '/zx/night_600_10fps.zxvideo',
        cipherId: 3,
        clipMs: 40_000,
        event: 'person detected',
        personName: '',
        reason: 'person detected',
      },
      50_000
    );
    for (let i = 0; i < 600; i++) {
      cam.markP2pVideoPacketReceived(50_010, 10);
    }
    const frameBuf = Buffer.alloc(FRAME, 0x22);
    cam.recordDecodedFrame(frameBuf, frameBuf, {now: 50_020, lastSeenHm: '02:00'});
    mock.timers.tick(900);
    cam.recordDecodedFrame(frameBuf, frameBuf, {now: 50_920, lastSeenHm: '02:00'});

    const completeSpy = t.mock.method(cam, 'completeFrigateEventFiling');
    /** @type {Array<Record<string, unknown>>} */
    const postedBodies = [];
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url, init) => {
        if (String(url).endsWith('/create') && init && typeof init.body === 'string') {
          postedBodies.push(JSON.parse(init.body));
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {event_id: 'ev-66s'};
              },
            })
          );
        }
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return [];
            },
          })
        );
      }
    );

    try {
      frigateEvent(cam, 'person detected', '');
      mock.timers.tick(650);
      await flushAsync(8);

      assert.equal(completeSpy.mock.callCount(), 1);
      assert.equal(completeSpy.mock.calls[0].arguments.length, 1);
      assert.equal(postedBodies.length, 1);
      assert.equal(postedBodies[0].duration, 66);
      mock.timers.tick(1600);
      await flushAsync(6);
    } finally {
      global.fetch = origFetch;
      cam.getEventFiling().abort('test cleanup');
    }
  });
});
