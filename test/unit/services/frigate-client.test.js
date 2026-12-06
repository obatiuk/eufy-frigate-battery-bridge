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

const {REPO_ROOT, TEST_TMP_DIR} = require('../../helpers/test-env');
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
  FRIGATE_TRACE_STEPS,
  FRIGATE_IDLE_POLL_OUTCOMES,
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

  it(
    'emits FRIGATE_EVENT_STEP milestones (queued, snap_wait_done, clean_snap_inject, created/failed, idle_poll) ' +
      'with interned eventId when TRACE_ENABLED is true',
    async () => {
      // Verify: when TRACE_ENABLED is true, frigateEvent and isFrigateCameraIdle emit FRIGATE_EVENT_STEP milestones
      // across queued, snap_wait_done, clean_snap_inject, created (interned eventId), failed, and idle_poll outcomes.
      const fs = require('node:fs');
      const path = require('node:path');
      const {flushAsync} = require('../../helpers/async');
      const {FRAME} = require('../../../src/config');

      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'frigate-trace-'));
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
      /** @type {import('../../../src/domain/camera').Camera|null} */
      let cam = null;
      const origFetch = global.fetch;
      try {
        mock.timers.enable({apis: ['setTimeout', 'Date'], now: 80_000});

        isolatedTrace = /** @type {typeof import('../../../src/trace')} */ (require('../../../src/trace'));
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
          require('../../../src/domain/camera')
        );
        const isolatedFrigate = /** @type {typeof import('../../../src/services/frigate-client')} */ (
          require('../../../src/services/frigate-client')
        );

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
