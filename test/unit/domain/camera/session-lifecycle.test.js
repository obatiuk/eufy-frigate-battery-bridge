/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the SessionLifecycle domain model (src/domain/camera/session-lifecycle.js): the streaming session
 * state machine of one camera plus the cooldown that follows a finished live session.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {afterEach, describe, it, mock} = require('node:test');
const assert = require('node:assert/strict');

const {REPO_ROOT, TEST_TMP_DIR} = require('../../../helpers/test-env');

const {BACKFILL_STATES} = require('../../../../src/domain/backfill-job');
const {
  SESSION_STATES,
  FRIGATE_EVENT_STATES,
  DECODER_STATES,
  FSM_KINDS,
  SESSION_STATE_CODES,
  BACKFILL_STATE_CODES,
  FRIGATE_EVENT_STATE_CODES,
  DECODER_STATE_CODES,
  recordFsmTransitionTrace,
  unpackFsmTransitionRecord,
} = require('../../../../src/domain/camera/states');
const {SessionLifecycle} = require('../../../../src/domain/camera/session-lifecycle');
const {TRACE_ENABLED, getTraceSummary} = require('../../../../src/trace');

const COOLDOWN_MS = 5000;

/**
 * Builds a lifecycle that records every reported state change.
 *
 * @param {number} [createdAt=1000] - Epoch ms the lifecycle starts at.
 * @returns {{ lifecycle: SessionLifecycle, changes: string[] }}
 */
function createRecordingLifecycle(createdAt = 1000) {
  /** @type {string[]} */
  const changes = [];
  const lifecycle = new SessionLifecycle(
    COOLDOWN_MS,
    (prev, next, reason) => {
      changes.push(prev + '->' + next + (reason ? ' (' + reason + ')' : ''));
    },
    createdAt
  );
  return {lifecycle, changes};
}

describe('SessionLifecycle (src/domain/camera/session-lifecycle.js)', () => {
  it('starts idle, remembering when it was created', () => {
    // Verify: a new camera is idle, has never slept, and its state age counts from creation.
    const {lifecycle} = createRecordingLifecycle(1000);
    assert.equal(lifecycle.state, 'idle');
    assert.equal(lifecycle.prevState, 'idle');
    assert.equal(lifecycle.changedAt, 1000);
    assert.equal(lifecycle.sleptAt, 0);
  });

  it('only follows permitted transitions and reports each real change or refusal', () => {
    // Verify: idle cannot jump straight to live streaming, refused transitions invoke onRefused, same-state transitions
    // change nothing, and an accepted change records prevState, changedAt, and invokes onTransition.
    /** @type {string[]} */
    const changes = [];
    /** @type {string[]} */
    const refused = [];
    const lifecycle = new SessionLifecycle(COOLDOWN_MS, {
      onTransition: (prev, next, reason) => {
        changes.push(prev + '->' + next + (reason ? ' (' + reason + ')' : ''));
      },
      onRefused: (prev, next, reason) => {
        refused.push(prev + '->' + next + (reason ? ' (' + reason + ')' : ''));
      },
      createdAt: 1000,
    });

    assert.equal(lifecycle.transitionTo('streaming_live', 2000, 'skipped ahead'), 'idle');
    assert.equal(lifecycle.transitionTo('idle', 2100, 'same state'), 'idle');
    assert.equal(lifecycle.changedAt, 1000, 'refused and same-state transitions leave the change time alone');
    assert.deepEqual(changes, []);
    assert.deepEqual(refused, ['idle->streaming_live (skipped ahead)']);

    assert.equal(lifecycle.transitionTo('waking_rtsp', 3000, 'rtsp wake'), 'waking_rtsp');
    assert.equal(lifecycle.prevState, 'idle');
    assert.equal(lifecycle.changedAt, 3000);
    assert.equal(lifecycle.transitionTo('streaming_live', 4000), 'streaming_live');
    assert.equal(lifecycle.prevState, 'waking_rtsp');
    assert.deepEqual(changes, ['idle->waking_rtsp (rtsp wake)', 'waking_rtsp->streaming_live']);
  });

  it('starts the cooldown clock when a live session ends and keeps an earlier sleep time', () => {
    // Verify: entering cooldown stamps the sleep time unless one was already recorded for this stop.
    const {lifecycle} = createRecordingLifecycle();
    lifecycle.transitionTo('waking_rtsp', 2000);
    lifecycle.transitionTo('streaming_live', 3000);
    lifecycle.transitionTo('cooldown', 9000, 'live session ended');
    assert.equal(lifecycle.sleptAt, 9000);

    const marked = createRecordingLifecycle();
    marked.lifecycle.transitionTo('waking_rtsp', 2000);
    marked.lifecycle.transitionTo('streaming_live', 3000);
    marked.lifecycle.markSlept(8000);
    marked.lifecycle.transitionTo('cooldown', 9000);
    assert.equal(marked.lifecycle.sleptAt, 8000, 'an explicitly recorded sleep time is kept');
  });

  it('returns to idle once the cooldown has elapsed', () => {
    // Verify: refresh() moves cooldown to idle exactly when the cooldown time has passed since the camera slept.
    const {lifecycle, changes} = createRecordingLifecycle();
    lifecycle.transitionTo('waking_rtsp', 2000);
    lifecycle.transitionTo('streaming_live', 3000);
    lifecycle.markSlept(10000);
    lifecycle.transitionTo('cooldown', 10000, 'ended');

    assert.equal(lifecycle.refresh(14999), 'cooldown');
    assert.equal(lifecycle.refresh(15000), 'idle');
    assert.deepEqual(changes.slice(-1), ['cooldown->idle (cooldown elapsed)']);
    assert.equal(lifecycle.refresh(99999), 'idle');
  });

  it('peeks the effective state without mutating the lifecycle', () => {
    // Verify: peeking reports idle once the cooldown elapsed but leaves the stored state and callback untouched.
    const {lifecycle, changes} = createRecordingLifecycle();
    lifecycle.transitionTo('waking_rtsp', 2000);
    lifecycle.transitionTo('streaming_live', 3000);
    lifecycle.markSlept(10000);
    lifecycle.transitionTo('cooldown', 10000);
    const changeCount = changes.length;

    assert.equal(lifecycle.peekEffective(14999), 'cooldown');
    assert.equal(lifecycle.peekEffective(15000), 'idle');
    assert.equal(lifecycle.state, 'cooldown');
    assert.equal(changes.length, changeCount);
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it('exports frozen FSM_KINDS and state code maps for all 4 state machines and no-ops when disabled', () => {
    // Verify: states.js exports frozen FSM_KINDS + compact integer state maps for SESSION, BACKFILL, FRIGATE_EVENT,
    // and DECODER with 0 overhead when TRACE_ENABLED === false.
    assert.equal(TRACE_ENABLED, false);
    assert.equal(Object.isFrozen(FSM_KINDS), true);
    assert.deepEqual(FSM_KINDS, {
      SESSION: 1,
      BACKFILL: 2,
      FRIGATE_EVENT: 3,
      DECODER: 4,
    });

    const mapPairs = [
      [SESSION_STATES, SESSION_STATE_CODES],
      [BACKFILL_STATES, BACKFILL_STATE_CODES],
      [FRIGATE_EVENT_STATES, FRIGATE_EVENT_STATE_CODES],
      [DECODER_STATES, DECODER_STATE_CODES],
    ];
    for (const [statesEnum, codesMap] of mapPairs) {
      assert.equal(Boolean(codesMap) && Object.isFrozen(codesMap), true);
      const expectedStates = Object.values(statesEnum).sort();
      assert.deepEqual(Object.keys(codesMap).sort(), expectedStates);
      const codes = Object.values(codesMap);
      assert.equal(
        codes.every((c) => Number.isInteger(c) && c >= 1),
        true
      );
      assert.equal(new Set(codes).size, codes.length);
    }

    assert.equal(typeof recordFsmTransitionTrace, 'function');
    assert.equal(typeof unpackFsmTransitionRecord, 'function');
    recordFsmTransitionTrace(FSM_KINDS.SESSION, 0, 'idle', 'waking_rtsp', true, 'disabled no-op');
    assert.deepEqual(getTraceSummary(), {ok: true, enabled: false});
  });

  it(
    'emits FSM_TRANSITION across accepted/refused states, flushes adaptive ring on wake, ' +
      'and extends 10s tail on return',
    async (t) => {
      // Verify: accepted and refused transitions emit FSM_TRANSITION with interned reasons, leaving IDLE/COOLDOWN
      // flushes the adaptive pre-wake ring with a 40s window, and returning to IDLE/COOLDOWN extends a 10s tail.
      const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'fsm-trace-'));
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

      let fakeMonoMs = 500;
      t.mock.method(performance, 'now', () => fakeMonoMs);

      /** @type {typeof import('../../../../src/trace')|null} */
      let isolatedTrace = null;
      /** @type {import('../../../../src/domain/camera').Camera|null} */
      let cam = null;
      try {
        isolatedTrace = /** @type {typeof import('../../../../src/trace')} */ (require('../../../../src/trace'));
        const isolatedStates = /** @type {typeof import('../../../../src/domain/camera/states')} */ (
          require('../../../../src/domain/camera/states')
        );
        const {Camera: IsolatedCamera} = /** @type {typeof import('../../../../src/domain/camera')} */ (
          require('../../../../src/domain/camera')
        );

        assert.equal(isolatedTrace.TRACE_ENABLED, true);
        const {TRACE_EVENTS, TRACE_FLAGS} = isolatedTrace;

        cam = new IsolatedCamera({serial: 'SN0000000501', name: 'driveway_fsm_cam', mode: 'rtsp'});
        cam.getFrames().setTraceCamId(3);

        await isolatedTrace.initTraceSession([cam], {
          traceDir,
          mode: 'adaptive',
          maxMb: 4,
          redact: 'default',
          autoProbes: false,
        });

        /** @param {number} ts @returns {boolean} */
        const isWindowActiveAt = (ts) => {
          const summary = /** @type {typeof import('../../../../src/trace')} */ (isolatedTrace).getTraceSummary(ts);
          return Boolean(summary.enabled && summary.window_active);
        };

        // Buffer two idle pre-wake events in the adaptive circular ring before waking.
        const preWakeVec = new Int32Array([3, TRACE_FLAGS.OK, 0, 111, 0, 0, 0]);
        fakeMonoMs = 500;
        isolatedTrace.traceEmit(TRACE_EVENTS.ENC_STDIN_WRITE, preWakeVec, 500);
        fakeMonoMs = 700;
        preWakeVec[3] = 222;
        isolatedTrace.traceEmit(TRACE_EVENTS.ENC_STDIN_WRITE, preWakeVec, 700);
        assert.equal(isWindowActiveAt(700), false);

        // Refused SESSION transition while IDLE must record accepted=false without opening the wake window.
        fakeMonoMs = 900;
        assert.equal(cam.sessionLifecycle.transitionTo('streaming_live', 900, 'invalid skip ahead'), 'idle');
        assert.equal(isWindowActiveAt(900), false);

        // Accepted wake leaving IDLE -> WAKING_RTSP flushes pre-wake ring and opens 40_000ms adaptive window.
        fakeMonoMs = 1_000;
        cam.beginSession('rtsp', 1_000);
        assert.equal(isWindowActiveAt(1_000), true);
        assert.equal(isWindowActiveAt(40_999), true);
        assert.equal(isWindowActiveAt(41_001), false);

        // Exercise DECODER, FRIGATE_EVENT, and BACKFILL accepted + refused transitions during the session.
        fakeMonoMs = 1_500;
        assert.equal(cam.getSession().transitionDecoderTo('decoding', 'bad order'), 'detached');
        cam.getSession().attachDecoder({pid: 4321, kill: () => {}}, 1_500, false);

        fakeMonoMs = 1_800;
        assert.equal(cam.getEventFiling().transitionTo('waiting_snapshot', 'skipped queue'), 'idle');
        cam.getEventFiling().request({
          label: 'person',
          personName: '',
          now: 1_800,
          shouldExtend: () => false,
        });

        fakeMonoMs = 2_000;
        cam.sessionLifecycle.transitionTo('streaming_live', 2_000, 'first rtsp frame');
        isolatedStates.recordFsmTransitionTrace(
          isolatedStates.FSM_KINDS.BACKFILL,
          cam,
          'recording',
          'settling',
          true,
          'all triggers cleared'
        );
        isolatedStates.recordFsmTransitionTrace(
          isolatedStates.FSM_KINDS.BACKFILL,
          cam,
          'completed',
          'recording',
          false,
          'terminal job'
        );

        // Returning STREAMING_LIVE -> COOLDOWN at 45_000ms (after initial 40s window elapsed) extends a 10_000ms tail.
        fakeMonoMs = 45_000;
        cam.endSession(45_000, {hadVideo: true, closedMode: 'rtsp'});
        assert.equal(cam.sessionLifecycle.getState(), 'cooldown');
        assert.equal(isWindowActiveAt(54_999), true);
        assert.equal(isWindowActiveAt(55_001), false);

        // Elapsed COOLDOWN -> IDLE must NOT re-open a 40s wake window or extend a fresh 10s tail.
        fakeMonoMs = 56_000;
        assert.equal(cam.advanceSessionCooldown(56_000), 'idle');
        assert.equal(isWindowActiveAt(56_100), false);

        // Leaving COOLDOWN -> WAKING_P2P also opens a 40_000ms wake window, and returning to IDLE extends 10_000ms.
        fakeMonoMs = 60_000;
        cam.beginSession('rtsp', 60_000);
        fakeMonoMs = 61_000;
        cam.sessionLifecycle.transitionTo('streaming_live', 61_000, 'resumed');
        fakeMonoMs = 62_000;
        cam.endSession(62_000, {hadVideo: true, closedMode: 'rtsp'});
        assert.equal(cam.sessionLifecycle.getState(), 'cooldown');
        fakeMonoMs = 105_000;
        assert.equal(isWindowActiveAt(105_000), false);
        assert.equal(
          cam.sessionLifecycle.transitionTo('waking_p2p', 105_000, 'viewer wake from cooldown'),
          'waking_p2p'
        );
        assert.equal(isWindowActiveAt(144_999), true);
        assert.equal(isWindowActiveAt(145_001), false);

        fakeMonoMs = 150_000;
        assert.equal(cam.sessionLifecycle.transitionTo('idle', 150_000, 'aborted without video'), 'idle');
        assert.equal(isWindowActiveAt(159_999), true);
        assert.equal(isWindowActiveAt(160_001), false);

        await isolatedTrace.closeTraceSession();
        isolatedTrace = null;

        const ebtrBuf = fs.readFileSync(path.join(traceDir, 'trace-0.ebtr'));
        const headerLen = ebtrBuf.readUInt32LE(8);
        const recordsOffset = 12 + headerLen;
        /**
         * @type {Array<{
         *   monoMs: number,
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
            monoMs: ebtrBuf.readDoubleLE(off),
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

        // Pre-wake ENC_STDIN_WRITE ring records must flush chronologically ahead of the wake FSM_TRANSITION at 1000ms.
        const firstWakeIdx = records.findIndex(
          (r) =>
            r.eventId === TRACE_EVENTS.FSM_TRANSITION &&
            r.v0 === isolatedStates.FSM_KINDS.SESSION &&
            r.v2 === isolatedStates.SESSION_STATE_CODES.waking_rtsp
        );
        const preWakeIdx0 = records.findIndex((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE && r.v0 === 111);
        const preWakeIdx1 = records.findIndex((r) => r.eventId === TRACE_EVENTS.ENC_STDIN_WRITE && r.v0 === 222);
        assert.ok(preWakeIdx0 >= 0 && preWakeIdx1 > preWakeIdx0);
        assert.ok(firstWakeIdx > preWakeIdx1, 'Pre-wake ring must flush before wake FSM_TRANSITION record');

        const fsmRecs = records.filter((r) => r.eventId === TRACE_EVENTS.FSM_TRANSITION);
        assert.equal(
          fsmRecs.every((r) => r.camId === 3),
          true
        );
        const unpacked = fsmRecs.map((r) => isolatedStates.unpackFsmTransitionRecord(r));

        // Refused SESSION idle -> streaming_live
        const refusedSession = unpacked.find(
          (u) =>
            u.fsmKind === isolatedStates.FSM_KINDS.SESSION &&
            u.prevCode === isolatedStates.SESSION_STATE_CODES.idle &&
            u.nextCode === isolatedStates.SESSION_STATE_CODES.streaming_live
        );
        assert.ok(refusedSession);
        assert.equal(refusedSession.accepted, false);
        assert.ok(refusedSession.reasonStrId > 0);

        // Accepted SESSION idle -> waking_rtsp
        const acceptedWake = unpacked.find(
          (u) =>
            u.fsmKind === isolatedStates.FSM_KINDS.SESSION &&
            u.prevCode === isolatedStates.SESSION_STATE_CODES.idle &&
            u.nextCode === isolatedStates.SESSION_STATE_CODES.waking_rtsp
        );
        assert.ok(acceptedWake);
        assert.equal(acceptedWake.accepted, true);
        assert.ok(acceptedWake.reasonStrId > 0);

        // DECODER, FRIGATE_EVENT, and BACKFILL accepted + refused transitions
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.DECODER && u.accepted === false),
          true
        );
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.DECODER && u.accepted === true),
          true
        );
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.FRIGATE_EVENT && u.accepted === false),
          true
        );
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.FRIGATE_EVENT && u.accepted === true),
          true
        );
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.BACKFILL && u.accepted === false),
          true
        );
        assert.equal(
          unpacked.some((u) => u.fsmKind === isolatedStates.FSM_KINDS.BACKFILL && u.accepted === true),
          true
        );

        const stringsText = fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8');
        assert.equal(stringsText.includes('invalid skip ahead'), true);
        assert.equal(stringsText.includes('session start: rtsp'), true);
        assert.equal(stringsText.includes('all triggers cleared'), true);
      } finally {
        if (cam) {
          cam.getEventFiling().abort('test cleanup');
        }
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
