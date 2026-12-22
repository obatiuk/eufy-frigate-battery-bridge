// Verify: Frigate event label mapping, snapshot delays, tri-state idle checks, and wire event narrowing
// in src/adapters/frigate/client.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Frigate event label mapping, snapshot delays, tri-state idle checks,
 * and wire-boundary event narrowing (src/adapters/frigate/client.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules, withModuleStubs} = require('../../../helpers/fresh-modules');
const {installDefaultFetchStub} = require('../../../helpers/service-mocks');
const {Camera} = require('../../../../src/domain/camera');
const {
  configureFrigateClientHooks,
  resetFrigateClientHooks,
  frigateEvent,
  resolveFrigateEventLabel,
  computeRequiredSnapshotDelay,
  BACKFILL_SNAP_DELAY_MS,
  FRIGATE_TRACE_STEPS,
  FRIGATE_IDLE_POLL_OUTCOMES,
} = require('../../../../src/adapters/frigate/client');
const {
  buildFrigateMaskPayload,
  buildFrigateMaskDeletePayload,
  isFrigateMaskIntact,
  parseFrigateCameraMasks,
} = require('../../../../src/adapters/frigate/masks');
const {parseGo2rtcStreamTable} = require('../../../../src/adapters/go2rtc/viewers');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('Frigate HTTP Client & Facade (src/adapters/frigate/client.js)', () => {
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

  it('keeps mask sync, viewer polling, and upstream helpers separate across adapters and infra', () => {
    // Verify: mask sync (adapters/frigate/masks.js) and go2rtc viewer polling (adapters/go2rtc/viewers.js) own their
    // state in separate modules, shared HTTP helpers live in infra/upstream-health.js, and adapters/frigate/index.js
    // re-exports Frigate client and mask functions without pulling in go2rtc viewers.
    const frigate = require('../../../../src/adapters/frigate');
    const client = require('../../../../src/adapters/frigate/client');
    const masks = require('../../../../src/adapters/frigate/masks');
    const viewers = require('../../../../src/adapters/go2rtc/viewers');
    const health = require('../../../../src/infra/upstream-health');
    assert.equal(buildFrigateMaskPayload, masks.buildFrigateMaskPayload);
    assert.equal(buildFrigateMaskDeletePayload, masks.buildFrigateMaskDeletePayload);
    assert.equal(isFrigateMaskIntact, masks.isFrigateMaskIntact);
    assert.equal(parseFrigateCameraMasks, masks.parseFrigateCameraMasks);
    assert.equal(parseGo2rtcStreamTable, viewers.parseGo2rtcStreamTable);
    const frigateMap = /** @type {Record<string, unknown>} */ (frigate);
    const masksMap = /** @type {Record<string, unknown>} */ (masks);
    const viewersMap = /** @type {Record<string, unknown>} */ (viewers);
    for (const name of ['syncSingleFrigateMaskSection', 'syncFrigateMotionMasks', 'handleEncoderReconnectMaskSync']) {
      assert.equal(typeof masksMap[name], 'function', name + ' must be exported by masks.js');
      assert.equal(frigateMap[name], masksMap[name], name + ' must be re-exported unchanged by adapters/frigate');
    }
    for (const name of ['classifyViewerAction', 'pollViewers']) {
      assert.equal(typeof viewersMap[name], 'function', name + ' must be exported by viewers.js');
      assert.equal(Object.hasOwn(frigateMap, name), false, 'adapters/frigate must not re-export ' + name);
    }
    assert.equal(frigate.frigateEvent, client.frigateEvent);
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
    const {isFrigateCameraIdle, FRIGATE_CAMERA_STATES} = require('../../../../src/adapters/frigate/client');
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

  it('skips camera activity mutation when isSessionCurrent returns false after fetch', async () => {
    // Regression: a stale session /api/events reply must not mutate frigateActivity or cancel pending backfill.
    const {isFrigateCameraIdle, FRIGATE_CAMERA_STATES} = require('../../../../src/adapters/frigate/client');
    const cam = new Camera({serial: 'SN0000000471', name: 'stale_guard_cam', mode: 'p2p'});
    const t0 = 1_700_000_000_000;
    cam.beginSession('p2p', t0, true);
    cam.queueEventBackfill(t0, {
      eventName: 'motion detected',
      personName: '',
      reason: 'motion detected',
      evPriority: 10,
      recordingActive: false,
    });
    const origFetch = global.fetch;
    try {
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [
                  {id: 'ev-stale', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
                ];
              },
            })
          )
      );
      const state = await isFrigateCameraIdle(cam, t0 + 1000, () => false);
      assert.equal(state, FRIGATE_CAMERA_STATES.UNKNOWN);
      assert.equal(cam.hasInProgressFrigateObject(t0 + 1000), false);
      assert.equal(cam.frigateActivity.hasSawObject(), false);
      assert.notEqual(cam.getBackfill().getPendingJob(), null);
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
      const client = require('../../../../src/adapters/frigate/client');
      const masks = require('../../../../src/adapters/frigate/masks');
      const viewers = require('../../../../src/adapters/go2rtc/viewers');

      assert.equal(typeof client.parseFrigateEventsResponse, 'function');
      assert.equal(typeof masks.parseFrigateCameraMasks, 'function');
      assert.equal(typeof viewers.parseGo2rtcStreamTable, 'function');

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
    const {flushAsync} = require('../../../helpers/async');
    const {FRAME} = require('../../../../src/infra/config');
    const {frigateEvent} = require('../../../../src/adapters/frigate/client');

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
      configureFrigateClientHooks({
        onPushFrame: () => {},
        onEventPending: () => {},
        onEventCreated: () => {},
      });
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
      resetFrigateClientHooks();
      global.fetch = origFetch;
      cam.getEventFiling().abort('test cleanup');
    }
  });

  it(
    'emits FRIGATE_EVENT_STEP milestones (queued, snap_wait_done, clean_snap_inject, created/failed, idle_poll) ' +
      'with interned eventId when TRACE_ENABLED is true',
    async () => {
      // Verify: when TRACE_ENABLED is true, frigateEvent and isFrigateCameraIdle emit FRIGATE_EVENT_STEP milestones
      // across queued, snap_wait_done, clean_snap_inject, created (interned eventId), failed, and idle_poll outcomes.
      const fs = require('node:fs');
      const path = require('node:path');
      const {flushAsync} = require('../../../helpers/async');
      const {FRAME} = require('../../../../src/infra/config');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'frigate-trace-'));
      try {
        await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
          /** @type {typeof import('../../../../src/infra/trace')|null} */
          let isolatedTrace = null;
          /** @type {import('../../../../src/domain/camera').Camera|null} */
          let cam = null;
          const origFetch = global.fetch;
          try {
            mock.timers.enable({apis: ['setTimeout', 'Date'], now: 80_000});

            isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
              require('../../../../src/infra/trace')
            );
            const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
              require('../../../../src/domain/camera')
            );
            const isolatedFrigate = /** @type {typeof import('../../../../src/adapters/frigate/client')} */ (
              require('../../../../src/adapters/frigate/client')
            );
            isolatedFrigate.configureFrigateClientHooks({
              onPushFrame: () => {},
              onEventPending: () => {},
              onEventCreated: () => {},
            });

            assert.equal(isolatedTrace.TRACE_ENABLED, true);
            const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;
            assert.equal(Object.isFrozen(FRIGATE_TRACE_STEPS), true);
            assert.equal(Object.isFrozen(FRIGATE_IDLE_POLL_OUTCOMES), true);

            cam = new IsolatedCamera(
              {serial: 'SN0000000488', name: 'frigate_step_cam', mode: 'p2p', startup_snapshot: false},
              {frame: Buffer.alloc(FRAME, 0x30), lastSeen: '08:00'}
            );
            cam.getFrames().setTraceCamId(5);

            await isolatedTrace.initTraceSession([cam], {
              traceDir,
              mode: 'adaptive',
              maxMb: 4,
              redact: 'default',
              autoProbes: false,
            });

            // 1. Wake session that ends without video while filing -> clean_snap_inject + created with interned eventId
            cam.beginSession('p2p', 80_000, false);
            cam.endSession(80_100, {hadVideo: false, preemptedByViewer: false, closedMode: 'p2p'});

            let failCreate = false;
            global.fetch = /** @type {typeof fetch} */ (
              async (url) => {
                const target = String(url);
                if (target.endsWith('/create')) {
                  if (failCreate) {
                    return /** @type {Response} */ (
                      /** @type {unknown} */ ({
                        ok: false,
                        status: 502,
                        async text() {
                          return 'Bad Gateway';
                        },
                      })
                    );
                  }
                  return /** @type {Response} */ (
                    /** @type {unknown} */ ({
                      ok: true,
                      status: 200,
                      async json() {
                        return {event_id: '1700000088.1234-frg99'};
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

            isolatedFrigate.frigateEvent(cam, 'person detected', '');
            mock.timers.tick(650);
            await flushAsync(6);
            mock.timers.tick(500);
            await flushAsync(8);
            mock.timers.tick(1600);
            await flushAsync(6);

            // 2. Advance past event cooldown and exercise failed POST /create (HTTP 502)
            mock.timers.tick(60_000);
            failCreate = true;
            isolatedFrigate.frigateEvent(cam, 'test signal', '');
            mock.timers.tick(650);
            await flushAsync(8);

            // 3. Exercise idle_poll outcomes ('idle', 'active', 'unknown')
            const pollTs = Date.now();
            cam.beginSession('rtsp', pollTs, true);
            global.fetch = /** @type {typeof fetch} */ (
              async () =>
                /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: true,
                    status: 200,
                    async json() {
                      return [];
                    },
                  })
                )
            );
            assert.equal(await isolatedFrigate.isFrigateCameraIdle(cam, pollTs), 'idle');

            global.fetch = /** @type {typeof fetch} */ (
              async () =>
                /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: true,
                    status: 200,
                    async json() {
                      return [{id: 'obj-1', label: 'person', data: {type: 'object'}, start_time: pollTs / 1000}];
                    },
                  })
                )
            );
            assert.equal(await isolatedFrigate.isFrigateCameraIdle(cam, pollTs), 'active');

            global.fetch = /** @type {typeof fetch} */ (
              async () =>
                /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: false,
                    status: 503,
                    async json() {
                      return [];
                    },
                  })
                )
            );
            assert.equal(await isolatedFrigate.isFrigateCameraIdle(cam, pollTs), 'unknown');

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

            const stepRecs = records.filter((r) => r.eventId === TRACE_EVENTS.FRIGATE_EVENT_STEP);
            const stepKinds = new Set(stepRecs.map((r) => r.v0));
            for (const expectedStep of [
              FRIGATE_TRACE_STEPS.QUEUED,
              FRIGATE_TRACE_STEPS.SNAP_WAIT_DONE,
              FRIGATE_TRACE_STEPS.CLEAN_SNAP_INJECT,
              FRIGATE_TRACE_STEPS.CREATED,
              FRIGATE_TRACE_STEPS.FAILED,
              FRIGATE_TRACE_STEPS.IDLE_POLL,
            ]) {
              assert.equal(stepKinds.has(expectedStep), true, 'Expected FRIGATE_EVENT_STEP kind ' + expectedStep);
            }
            assert.equal(
              stepRecs.every((r) => r.camId === 5),
              true
            );

            const createdRec = stepRecs.find((r) => r.v0 === FRIGATE_TRACE_STEPS.CREATED);
            assert.ok(createdRec);
            assert.ok(createdRec.v1 > 0, 'CREATED step must carry positive interned eventId string ID in v1');
            assert.equal(createdRec.v3, 1, 'CREATED step with cached snapshot fallback must record noVideo=1');

            const failedRec = stepRecs.find((r) => r.v0 === FRIGATE_TRACE_STEPS.FAILED);
            assert.ok(failedRec);
            assert.equal(failedRec.v2, 502);
            assert.ok((failedRec.flags & TRACE_FLAGS.ANOMALY) !== 0);

            const idlePolls = stepRecs.filter((r) => r.v0 === FRIGATE_TRACE_STEPS.IDLE_POLL);
            assert.deepEqual(
              idlePolls.map((r) => r.v1),
              [FRIGATE_IDLE_POLL_OUTCOMES.IDLE, FRIGATE_IDLE_POLL_OUTCOMES.ACTIVE, FRIGATE_IDLE_POLL_OUTCOMES.UNKNOWN]
            );

            const stringsLines = fs
              .readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8')
              .trim()
              .split('\n')
              .map((line) => /** @type {{ id: number, ts: string, str: string }} */ (JSON.parse(line)));
            const internedEvent = stringsLines.find((entry) => entry.id === createdRec.v1);
            assert.ok(internedEvent);
            assert.equal(internedEvent.id, createdRec.v1);
            assert.equal(internedEvent.str, '1700000088.1234-frg99');
            assert.match(internedEvent.ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
          } finally {
            global.fetch = origFetch;
            if (cam) {
              cam.getEventFiling().abort('test cleanup');
            }
            if (isolatedTrace) {
              await isolatedTrace.closeTraceSession();
            }
            mock.timers.reset();
          }
        });
      } finally {
        fs.rmSync(traceDir, {recursive: true, force: true});
      }
    }
  );

  it('routes clean-snapshot encoder pushes and HA notifications through explicit hooks', async () => {
    // Verify: frigate-client.js invokes configured onPushFrame, onEventPending, and onEventCreated hooks without
    // importing media/encoder or ha-notifier, and resets safely to no-op defaults.
    const {flushAsync} = require('../../../helpers/async');
    const {FRAME} = require('../../../../src/infra/config');

    mock.timers.enable({apis: ['setTimeout', 'Date'], now: 90_000});
    const cam = new Camera(
      {serial: 'SN0000000499', name: 'hook_frigate_cam', mode: 'p2p', startup_snapshot: false},
      {frame: Buffer.alloc(FRAME, 0x33), lastSeen: '09:00'}
    );
    cam.beginSession('p2p', 90_000, false);
    cam.endSession(90_100, {hadVideo: false, preemptedByViewer: false, closedMode: 'p2p'});

    /** @type {string[]} */
    const pushedFrames = [];
    /** @type {string[]} */
    const pendingEvents = [];
    /** @type {Array<{ name: string, detail: { event_id: string, review_id: string, no_video: boolean } }>} */
    const createdEvents = [];
    const origFetch = global.fetch;

    try {
      configureFrigateClientHooks({
        onPushFrame: (/** @type {Camera} */ c) => {
          pushedFrames.push(c.getName());
        },
        onEventPending: (/** @type {Camera} */ c) => {
          pendingEvents.push(c.getName());
        },
        onEventCreated: (
          /** @type {Camera} */ c,
          /** @type {{ event_id: string, review_id: string, no_video: boolean }} */ detail
        ) => {
          createdEvents.push({name: c.getName(), detail});
        },
      });

      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          const target = String(url);
          if (target.endsWith('/create')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {event_id: 'ev-hook-1'};
                },
              })
            );
          }
          if (target.includes('/api/review')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return [{id: 'rev-hook-1', data: {detections: ['ev-hook-1']}}];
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

      frigateEvent(cam, 'person detected', '');
      mock.timers.tick(650);
      await flushAsync(6);
      mock.timers.tick(500);
      await flushAsync(8);
      mock.timers.tick(1600);
      await flushAsync(6);

      assert.deepEqual(pendingEvents, ['hook_frigate_cam']);
      assert.deepEqual(pushedFrames, ['hook_frigate_cam', 'hook_frigate_cam']);
      assert.deepEqual(createdEvents, [
        {
          name: 'hook_frigate_cam',
          detail: {event_id: 'ev-hook-1', review_id: 'rev-hook-1', no_video: true},
        },
      ]);

      // After reset, hooks are unwired and fail loudly naming each missing hook.
      resetFrigateClientHooks();
      pushedFrames.length = 0;
      pendingEvents.length = 0;
      createdEvents.length = 0;
      mock.timers.tick(60_000);
      assert.throws(() => frigateEvent(cam, 'person detected', ''), /onPushFrame/);
      configureFrigateClientHooks({onPushFrame: () => {}});
      assert.throws(() => frigateEvent(cam, 'person detected', ''), /onEventPending/);
      configureFrigateClientHooks({onEventPending: () => {}});
      assert.throws(() => frigateEvent(cam, 'person detected', ''), /onEventCreated/);
      assert.deepEqual(pendingEvents, []);
      assert.deepEqual(pushedFrames, []);
      assert.deepEqual(createdEvents, []);
    } finally {
      resetFrigateClientHooks();
      cam.getEventFiling().abort('test cleanup');
      global.fetch = origFetch;
      mock.timers.reset();
    }
  });

  it(
    'Verify: handles missing event_id rollback, committed vs uncommitted throws, ' +
      'post-sleep abort restoring card suppression, and sub_label payload',
    async (t) => {
      const {flushAsync} = require('../../../helpers/async');
      const {FRAME} = require('../../../../src/infra/config');

      mock.timers.enable({apis: ['setTimeout', 'Date'], now: 120_000});
      const origFetch = global.fetch;
      /** @type {string[]} */
      const errors = [];
      const origError = require('../../../../src/infra/logger').log.error;
      require('../../../../src/infra/logger').log.error = (_scope, ...args) => errors.push(args.join(' '));

      const cam = new Camera(
        {serial: 'SN0000000501', name: 'frigate_branch_cam', mode: 'p2p', startup_snapshot: false},
        {frame: Buffer.alloc(FRAME, 0x31), lastSeen: '10:00'}
      );
      /** @type {Array<Record<string, unknown>>} */
      const postedBodies = [];
      /** @type {Array<unknown>} */
      const createdDetails = [];
      let pushCount = 0;
      let throwFirstPush = false;
      /** @type {'missing_id'|'empty_id'|'throw_fetch'|'ok'} */
      let createMode = 'missing_id';

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {
            pushCount += 1;
            if (throwFirstPush && pushCount === 1) {
              throw new Error('pre-commit push boom');
            }
          },
          onEventPending: () => {},
          onEventCreated: (_c, detail) => {
            createdDetails.push(detail);
          },
        });
        global.fetch = /** @type {typeof fetch} */ (
          async (url, init) => {
            if (String(url).endsWith('/create')) {
              if (createMode === 'throw_fetch') {
                throw new Error('socket hang up');
              }
              if (init && typeof init.body === 'string') {
                postedBodies.push(JSON.parse(init.body));
              }
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    if (createMode === 'missing_id') return {};
                    if (createMode === 'empty_id') return {event_id: ''};
                    return {event_id: 'ev-sub-label-1'};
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

        // 1. Missing event_id rolls back cooldown and logs error.
        cam.beginSession('p2p', 120_000, false);
        cam.endSession(120_100, {hadVideo: false, preemptedByViewer: false, closedMode: 'p2p'});
        const rollbackSpy = t.mock.method(cam.getEventFiling(), 'rollback');
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        assert.equal(rollbackSpy.mock.callCount(), 1);
        assert.equal(
          errors.some((line) => line.includes('missing event_id in response')),
          true
        );

        // 2. Empty event_id also rolls back cooldown immediately without waiting for 60s cooldown.
        createMode = 'empty_id';
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        assert.equal(rollbackSpy.mock.callCount(), 2);

        // 3. fetch throw when committed === true rolls back cooldown.
        createMode = 'throw_fetch';
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        assert.equal(rollbackSpy.mock.callCount(), 3);
        assert.equal(
          errors.some((line) => line.includes('socket hang up')),
          true
        );

        // 4. Pre-commit throw (committed === false) must NOT roll back and finally restores card suppression.
        const disableSpy = t.mock.method(cam.getCard(), 'disableLiveCardSuppression');
        pushCount = 0;
        throwFirstPush = true;
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(8);
        assert.equal(rollbackSpy.mock.callCount(), 3);
        assert.equal(disableSpy.mock.callCount(), 1);
        assert.equal(pushCount, 2);
        throwFirstPush = false;

        // 5. Post-clean-snapshot-sleep abort returns null without POST and finally restores card suppression.
        cam.getEventFiling().abort('reset after uncommitted throw');
        cam.getEventFiling().resetWindow();
        postedBodies.length = 0;
        pushCount = 0;
        const disableBeforeAbort = disableSpy.mock.callCount();
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        cam.getEventFiling().abort('session replaced');
        mock.timers.tick(500);
        await flushAsync(8);
        assert.equal(postedBodies.length, 0);
        assert.equal(disableSpy.mock.callCount(), disableBeforeAbort + 1);
        assert.equal(pushCount, 2);

        // 6. sub_label included in POST /create body when personName is present.
        cam.getEventFiling().resetWindow();
        createMode = 'ok';
        frigateEvent(cam, 'person detected', 'Alice');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        mock.timers.tick(1600);
        await flushAsync(6);
        assert.equal(postedBodies.length, 1);
        assert.equal(postedBodies[0].sub_label, 'Alice');
        assert.equal(createdDetails.length, 1);
      } finally {
        require('../../../../src/infra/logger').log.error = origError;
        resetFrigateClientHooks();
        cam.getEventFiling().abort('test cleanup');
        global.fetch = origFetch;
        mock.timers.reset();
      }
    }
  );

  it(
    'Verify: handles upgraded/cooldown states, beginSnapshotWait=false, aborted snapshot wait, ' +
      'review lookup edge cases, and empty frigate_url',
    async (t) => {
      const {flushAsync} = require('../../../helpers/async');
      const {FRAME} = require('../../../../src/infra/config');

      mock.timers.enable({apis: ['setTimeout', 'Date'], now: 150_000});
      const origFetch = global.fetch;
      const cam = new Camera(
        {serial: 'SN0000000502', name: 'frigate_states_cam', mode: 'p2p', startup_snapshot: false},
        {frame: Buffer.alloc(FRAME, 0x32), lastSeen: '11:00'}
      );
      /** @type {Array<{url: string, body: Record<string, unknown>}>} */
      const createPosts = [];
      /** @type {Array<{event_id: string, review_id: string, no_video: boolean}>} */
      const createdDetails = [];
      /** @type {'numeric'|'non_array'|'reject'} */
      let reviewMode = 'numeric';
      let nextEventId = 'ev-num-1';
      let pendingCalls = 0;

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {
            pendingCalls += 1;
          },
          onEventCreated: (_c, detail) => {
            createdDetails.push(detail);
          },
        });
        global.fetch = /** @type {typeof fetch} */ (
          async (url, init) => {
            const target = String(url);
            if (target.endsWith('/create')) {
              createPosts.push({url: target, body: JSON.parse(String(init?.body || '{}'))});
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return {event_id: nextEventId};
                  },
                })
              );
            }
            if (target.includes('/api/review')) {
              if (reviewMode === 'reject') {
                throw new Error('review timeout');
              }
              if (reviewMode === 'non_array') {
                return /** @type {Response} */ (
                  /** @type {unknown} */ ({
                    ok: true,
                    status: 200,
                    async json() {
                      return {items: []};
                    },
                  })
                );
              }
              return /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: true,
                  status: 200,
                  async json() {
                    return [{id: 42, data: {detections: [nextEventId]}}];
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

        // 1. Upgraded label + attached person + numeric review ID coercion.
        cam.beginSession('p2p', 150_000, false);
        cam.endSession(150_100, {hadVideo: false, preemptedByViewer: false, closedMode: 'p2p'});
        frigateEvent(cam, 'motion detected', '');
        frigateEvent(cam, 'person detected', 'Alice');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        mock.timers.tick(1600);
        await flushAsync(6);
        assert.equal(createPosts.length, 1);
        assert.equal(createPosts[0].url.includes('/person/create'), true);
        assert.equal(createPosts[0].body.sub_label, 'Alice');
        assert.deepEqual(createdDetails[0], {event_id: 'ev-num-1', review_id: '42', no_video: true});

        // 2. Cooldown short-circuits immediately.
        frigateEvent(cam, 'motion detected', '');
        mock.timers.tick(650);
        await flushAsync(4);
        assert.equal(createPosts.length, 1);

        // 3. Non-array /api/review response -> review_id: ''.
        mock.timers.tick(60_000);
        reviewMode = 'non_array';
        nextEventId = 'ev-nonarr-2';
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        mock.timers.tick(1600);
        await flushAsync(6);
        assert.deepEqual(createdDetails[1], {event_id: 'ev-nonarr-2', review_id: '', no_video: true});

        // 4. Rejecting /api/review fetch -> review_id: ''.
        mock.timers.tick(60_000);
        reviewMode = 'reject';
        nextEventId = 'ev-rej-3';
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        mock.timers.tick(500);
        await flushAsync(8);
        mock.timers.tick(1600);
        await flushAsync(6);
        assert.deepEqual(createdDetails[2], {event_id: 'ev-rej-3', review_id: '', no_video: true});

        // 5. beginSnapshotWait === false returns before calling onEventPendingHook.
        mock.timers.tick(60_000);
        const pendingBefore = pendingCalls;
        t.mock.method(cam.getEventFiling(), 'beginSnapshotWait', () => false);
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        assert.equal(pendingCalls, pendingBefore);

        // 6. waitForFrigateEventSnapshot returns aborted: true when aborted during snapshot polling loop.
        t.mock.restoreAll();
        cam.getEventFiling().resetWindow();
        cam.beginSession('p2p', Date.now(), false);
        const postsBeforeAbort = createPosts.length;
        frigateEvent(cam, 'person detected', '');
        mock.timers.tick(650);
        await flushAsync(6);
        cam.getEventFiling().abort('session ended without video');
        mock.timers.tick(250);
        await flushAsync(6);
        assert.equal(createPosts.length, postsBeforeAbort);

        // 7. Empty cfg.frigate_url makes frigateEvent a no-op and isFrigateCameraIdle return 'idle' with 0 fetches.
        const configPath = require.resolve('../../../../src/infra/config');
        const clientPath = require.resolve('../../../../src/adapters/frigate/client');
        const origCfgExports = require('../../../../src/infra/config');
        let fetchCalls = 0;
        global.fetch = async () => {
          fetchCalls += 1;
          throw new Error('must not fetch');
        };
        await withModuleStubs(
          {[configPath]: {...origCfgExports, cfg: {...origCfgExports.cfg, frigate_url: ''}}},
          async () => {
            const isolated = /** @type {typeof import('../../../../src/adapters/frigate/client')} */ (
              require('../../../../src/adapters/frigate/client')
            );
            isolated.frigateEvent(cam, 'person detected', '');
            assert.equal(await isolated.isFrigateCameraIdle(cam), 'idle');
            assert.equal(fetchCalls, 0);
          },
          {unload: [clientPath]}
        );
      } finally {
        resetFrigateClientHooks();
        cam.getEventFiling().abort('test cleanup');
        global.fetch = origFetch;
        mock.timers.reset();
      }
    }
  );
});
