// Verify: Finite-state enums, transition matrices, timeout initiator constants, and binary FSM trace
// recording/unpacking in src/domain/camera/states.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for finite-state enums, transition matrices, timeout initiator constants, and binary FSM trace
 * recording/unpacking in src/domain/camera/states.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');

const {
  SESSION_STATES,
  ALLOWED_SESSION_TRANSITIONS,
  canTransitionSession,
  FRIGATE_EVENT_STATES,
  ALLOWED_FRIGATE_EVENT_TRANSITIONS,
  DECODER_STATES,
  ALLOWED_DECODER_TRANSITIONS,
  ERROR_RTSP_WAKE_TIMEOUT_INITIATOR,
  ERROR_WATCHDOG_TIMEOUT_INITIATOR,
  FSM_KINDS,
  SESSION_STATE_CODES,
  BACKFILL_STATE_CODES,
  FRIGATE_EVENT_STATE_CODES,
  DECODER_STATE_CODES,
  recordFsmTransitionTrace,
  unpackFsmTransitionRecord,
} = require('../../../../src/domain/camera/states');
const {TRACE_EVENTS, TRACE_FLAGS} = require('../../../../src/infra/trace');

/**
 * Verifies a transition map is frozen, has exact keys matching enum values, and maps only to frozen Sets of valid
 * enum values.
 *
 * @param {Readonly<Record<string, string>>} stateEnum - Frozen state enum object.
 * @param {Readonly<Record<string, ReadonlySet<string>>>} transitionMap - Allowed transition map.
 * @param {Readonly<Record<string, ReadonlyArray<string>>>} expectedTargets - Expected target list per state.
 */
function assertClosedTransitionMap(stateEnum, transitionMap, expectedTargets) {
  assert.equal(Object.isFrozen(stateEnum), true);
  assert.equal(Object.isFrozen(transitionMap), true);
  const validValues = new Set(Object.values(stateEnum));
  assert.deepEqual(Object.keys(transitionMap).sort(), [...validValues].sort());
  assert.deepEqual(Object.keys(expectedTargets).sort(), [...validValues].sort());
  for (const fromState of validValues) {
    const allowedSet = transitionMap[fromState];
    assert.equal(allowedSet instanceof Set, true);
    assert.equal(Object.isFrozen(allowedSet), true);
    for (const target of allowedSet) {
      assert.equal(validValues.has(target), true, 'unexpected target ' + target + ' from ' + fromState);
    }
    assert.deepEqual([...allowedSet].sort(), [...expectedTargets[fromState]].sort());
  }
}

describe('camera FSM enums, closed transition maps, and initiator constants', () => {
  it('freezes and closes SESSION_STATES, FRIGATE_EVENT_STATES, and DECODER_STATES transition maps', () => {
    // Verify: every FSM enum and transition map is frozen and closed over its own valid state values.
    const expectedSession = {
      idle: ['idle', 'waking_rtsp', 'waking_p2p', 'handshaking_backfill'],
      waking_rtsp: ['waking_rtsp', 'streaming_live', 'cooldown', 'idle'],
      waking_p2p: ['waking_p2p', 'streaming_live', 'cooldown', 'idle'],
      handshaking_backfill: ['handshaking_backfill', 'playing_backfill', 'draining_backfill_tail', 'idle'],
      streaming_live: ['streaming_live', 'waking_rtsp', 'cooldown', 'idle'],
      playing_backfill: ['playing_backfill', 'draining_backfill_tail', 'idle'],
      draining_backfill_tail: ['draining_backfill_tail', 'idle'],
      cooldown: ['cooldown', 'waking_rtsp', 'waking_p2p', 'handshaking_backfill', 'idle'],
    };
    const expectedFrigate = {
      idle: ['idle', 'queued'],
      queued: ['queued', 'waiting_snapshot', 'cooldown', 'idle'],
      waiting_snapshot: ['waiting_snapshot', 'cooldown', 'idle'],
      cooldown: ['cooldown', 'queued', 'idle'],
    };
    const expectedDecoder = {
      detached: ['detached', 'handshaking'],
      handshaking: ['handshaking', 'decoding', 'paused_backpressure', 'flushing_eof', 'detached'],
      decoding: ['decoding', 'paused_backpressure', 'flushing_eof', 'detached'],
      paused_backpressure: ['paused_backpressure', 'decoding', 'flushing_eof', 'detached'],
      flushing_eof: ['flushing_eof', 'paused_backpressure', 'detached'],
    };

    assertClosedTransitionMap(SESSION_STATES, ALLOWED_SESSION_TRANSITIONS, expectedSession);
    assertClosedTransitionMap(FRIGATE_EVENT_STATES, ALLOWED_FRIGATE_EVENT_TRANSITIONS, expectedFrigate);
    assertClosedTransitionMap(DECODER_STATES, ALLOWED_DECODER_TRANSITIONS, expectedDecoder);

    assert.equal(ERROR_RTSP_WAKE_TIMEOUT_INITIATOR, 'error/rtsp-wake-timeout');
    assert.equal(ERROR_WATCHDOG_TIMEOUT_INITIATOR, 'error/watchdog-timeout');
  });

  it('evaluates canTransitionSession exhaustively across all state pairs and unknown states', () => {
    // Verify: canTransitionSession returns true only for permitted (from, to) pairs and false for unknown states.
    const allStates = Object.values(SESSION_STATES);
    const expectedSession = {
      idle: ['idle', 'waking_rtsp', 'waking_p2p', 'handshaking_backfill'],
      waking_rtsp: ['waking_rtsp', 'streaming_live', 'cooldown', 'idle'],
      waking_p2p: ['waking_p2p', 'streaming_live', 'cooldown', 'idle'],
      handshaking_backfill: ['handshaking_backfill', 'playing_backfill', 'draining_backfill_tail', 'idle'],
      streaming_live: ['streaming_live', 'waking_rtsp', 'cooldown', 'idle'],
      playing_backfill: ['playing_backfill', 'draining_backfill_tail', 'idle'],
      draining_backfill_tail: ['draining_backfill_tail', 'idle'],
      cooldown: ['cooldown', 'waking_rtsp', 'waking_p2p', 'handshaking_backfill', 'idle'],
    };
    for (const fromState of allStates) {
      const allowedSet = new Set(expectedSession[fromState]);
      for (const toState of allStates) {
        assert.equal(canTransitionSession(fromState, toState), allowedSet.has(toState), fromState + ' -> ' + toState);
      }
      assert.equal(canTransitionSession(fromState, 'unknown_state'), false);
    }
    assert.equal(canTransitionSession('unknown_state', 'idle'), false);
    assert.equal(canTransitionSession('toString', 'idle'), false);
  });

  it('freezes compact FSM trace kinds and state code tables', () => {
    // Verify: FSM kind identifiers and numeric state-code maps are frozen with non-zero unique codes.
    assert.equal(Object.isFrozen(FSM_KINDS), true);
    assert.deepEqual(FSM_KINDS, {SESSION: 1, BACKFILL: 2, FRIGATE_EVENT: 3, DECODER: 4});
    assert.equal(Object.isFrozen(SESSION_STATE_CODES), true);
    assert.equal(Object.isFrozen(BACKFILL_STATE_CODES), true);
    assert.equal(Object.isFrozen(FRIGATE_EVENT_STATE_CODES), true);
    assert.equal(Object.isFrozen(DECODER_STATE_CODES), true);
    assert.deepEqual(Object.keys(SESSION_STATE_CODES).sort(), Object.values(SESSION_STATES).sort());
    assert.deepEqual(Object.keys(FRIGATE_EVENT_STATE_CODES).sort(), Object.values(FRIGATE_EVENT_STATES).sort());
    assert.deepEqual(Object.keys(DECODER_STATE_CODES).sort(), Object.values(DECODER_STATES).sort());
    assert.equal(BACKFILL_STATE_CODES.recording, 1);
    assert.equal(BACKFILL_STATE_CODES.expired, 7);
  });
});

describe('FSM transition tracing and unpacking', () => {
  it('no-ops recordFsmTransitionTrace when tracing is disabled and unpacks binary records cleanly', () => {
    // Verify: recordFsmTransitionTrace returns safely when TRACE_ENABLED is false and unpackFsmTransitionRecord
    // decodes signed ints, unsigned sessionId, and TRACE_FLAGS.OK.
    assert.doesNotThrow(() => {
      recordFsmTransitionTrace(FSM_KINDS.SESSION, 0, 'idle', 'waking_rtsp', true, 'motion');
      recordFsmTransitionTrace(FSM_KINDS.SESSION, {camId: 1}, {prev: 'waking_rtsp', next: 'idle', accepted: true});
    });

    const unpackedOk = unpackFsmTransitionRecord({
      flags: TRACE_FLAGS.OK,
      corrId: 0x80000005,
      v0: 1,
      v1: 2,
      v2: 5,
      v3: 17,
    });
    assert.equal(Object.isFrozen(unpackedOk), true);
    assert.deepEqual(unpackedOk, {
      fsmKind: 1,
      prevCode: 2,
      nextCode: 5,
      accepted: true,
      reasonStrId: 17,
      sessionId: 0x80000005,
    });

    const unpackedRefused = unpackFsmTransitionRecord({
      flags: TRACE_FLAGS.NONE,
      corrId: 0,
      v0: 4,
      v1: 1,
      v2: 3,
      v3: 0,
    });
    assert.equal(unpackedRefused.accepted, false);
    assert.equal(unpackedRefused.sessionId, 0);
  });

  it('traces object-spec form, camId resolution edge paths, unmapped codes, and sessionId branches', async () => {
    // Verify: when TRACE_ENABLED is true, recordFsmTransitionTrace handles object-spec and positional args,
    // clamps camId across getFrames()/traceCamId/camId/number/invalid inputs, emits code 0 on unmapped states/kinds,
    // and resolves sessionId for active sessions, SESSION returning to inactive (rawId - 1), and DECODER.
    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'states-trace-'));
    try {
      await withFreshSrcModules({BRIDGE_TRACE_DIR: traceDir, BRIDGE_TRACE_MODE: 'adaptive'}, async () => {
        /** @type {typeof import('../../../../src/infra/trace')|null} */
        let isolatedTrace = null;
        try {
          isolatedTrace = /** @type {typeof import('../../../../src/infra/trace')} */ (
            require('../../../../src/infra/trace')
          );
          const isolatedStates = /** @type {typeof import('../../../../src/domain/camera/states')} */ (
            require('../../../../src/domain/camera/states')
          );
          assert.equal(isolatedTrace.TRACE_ENABLED, true);
          await isolatedTrace.initTraceSession([{name: 'state_cam', mode: 'rtsp'}], {
            traceDir,
            mode: 'adaptive',
            maxMb: 4,
            redact: 'default',
            autoProbes: false,
          });

          // 0: Active wake transition via object-spec form with getFrames().getTraceCamId()=3 and active sessionId=9
          const activeCamScope = {
            getFrames: () => ({getTraceCamId: () => 3}),
            getSession: () => ({isActive: () => true, getId: () => 9}),
          };
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, activeCamScope, {
            prev: 'idle',
            next: 'waking_rtsp',
            accepted: true,
            reason: 'motion wake',
            monoMs: 1000,
          });
          const summaryAfterWake = isolatedTrace.getTraceSummary();
          assert.equal(summaryAfterWake.enabled, true);
          assert.equal(summaryAfterWake.window_active, true);

          // 1: SESSION returning to inactive with inactive session rawId=10 -> corrId is rawId - 1 (9); traceCamId=4
          const endedSessionScope = {
            traceCamId: 4,
            getSession: () => ({isActive: () => false, getId: () => 10}),
          };
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, endedSessionScope, {
            prev: 'streaming_live',
            next: 'cooldown',
            accepted: true,
            reason: 'hold expired',
            monoMs: 2000,
          });

          // 2: SESSION returning to inactive with rawId=0 -> corrId=0; camId=5
          const zeroIdScope = {
            camId: 5,
            getSession: () => ({isActive: () => false, getId: () => 0}),
          };
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, zeroIdScope, {
            prev: 'streaming_live',
            next: 'idle',
            accepted: true,
            monoMs: 2500,
          });

          // 3: DECODER with inactive session rawId=12 -> corrId stays 12; raw numeric camId=7
          const decoderScope = {
            getFrames: () => ({getTraceCamId: () => 255}),
            getSession: () => ({isActive: () => false, getId: () => 12}),
          };
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.DECODER,
            decoderScope,
            'decoding',
            'detached',
            true,
            'decoder exited'
          );

          // 4: FRIGATE_EVENT with inactive session rawId=12 -> corrId=0; out-of-range numeric camId (-1 -> 255)
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.FRIGATE_EVENT, -1, {
            prev: 'idle',
            next: 'queued',
            accepted: true,
            monoMs: 3000,
          });

          // 5: traceCamId > 254 (255 -> 255), non-integer camId (1.5 -> 255), unmapped state -> 0
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.SESSION,
            {traceCamId: 255, getSession: () => null},
            {prev: 'not_a_state', next: 'also_unknown', accepted: false, monoMs: 3100}
          );
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.BACKFILL,
            {camId: 1.5, getSession: () => ({})},
            {prev: 'recording', next: 'missing', accepted: true, monoMs: 3200}
          );

          // 6: unmapped kind (99) -> state codes 0, null scope -> camId 255, primitive string scope -> camId 255
          isolatedStates.recordFsmTransitionTrace(99, null, {
            prev: 'idle',
            next: 'waking_rtsp',
            accepted: true,
            monoMs: 3300,
          });
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.DECODER, 'raw_scope', {
            prev: 'detached',
            next: 'handshaking',
            accepted: false,
            monoMs: 3400,
          });

          // 7: positional form with non-string args defaults cleanly
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, 7, undefined, undefined, false);

          // 8: getFrames returning null falls through to camId/255, and raw numeric > 254 clamps to 255
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.SESSION,
            {getFrames: () => null, camId: 6},
            {prev: 'idle', next: 'idle', accepted: true, monoMs: 3500}
          );
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, 255, {
            prev: 'idle',
            next: 'idle',
            accepted: true,
            monoMs: 3600,
          });
          isolatedStates.recordFsmTransitionTrace(isolatedStates.FSM_KINDS.SESSION, 2.5, {
            prev: 'idle',
            next: 'idle',
            accepted: true,
            monoMs: 3700,
          });

          // 9: getSession returning null / without getId resolves corrId=0; DECODER with rawId=0 resolves corrId=0
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.DECODER,
            {traceCamId: 8, getSession: () => ({isActive: () => false, getId: () => 12})},
            {prev: 'detached', next: 'handshaking', accepted: true, monoMs: 3800}
          );
          isolatedStates.recordFsmTransitionTrace(
            isolatedStates.FSM_KINDS.DECODER,
            {traceCamId: 8, getSession: () => ({isActive: () => false, getId: () => 0})},
            {prev: 'detached', next: 'handshaking', accepted: true, monoMs: 3900}
          );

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
          const fsmRecs = records.filter((r) => r.eventId === TRACE_EVENTS.FSM_TRANSITION);
          assert.equal(fsmRecs.length, 15);

          const u0 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[0]);
          assert.equal(fsmRecs[0].camId, 3);
          assert.equal(u0.fsmKind, 1);
          assert.equal(u0.prevCode, 1);
          assert.equal(u0.nextCode, 2);
          assert.equal(u0.accepted, true);
          assert.ok(u0.reasonStrId > 0);
          assert.equal(u0.sessionId, 9);

          const u1 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[1]);
          assert.equal(fsmRecs[1].camId, 4);
          assert.equal(u1.prevCode, 5);
          assert.equal(u1.nextCode, 8);
          assert.equal(u1.sessionId, 9);

          const u2 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[2]);
          assert.equal(fsmRecs[2].camId, 5);
          assert.equal(u2.sessionId, 0);
          assert.equal(u2.reasonStrId, 0);

          const u3 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[3]);
          assert.equal(fsmRecs[3].camId, 255);
          assert.equal(u3.fsmKind, 4);
          assert.equal(u3.prevCode, 3);
          assert.equal(u3.nextCode, 1);
          assert.ok(u3.reasonStrId > 0);
          assert.equal(u3.sessionId, 12);

          const u4 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[4]);
          assert.equal(fsmRecs[4].camId, 255);
          assert.equal(u4.fsmKind, 3);
          assert.equal(u4.prevCode, 1);
          assert.equal(u4.nextCode, 2);
          assert.equal(u4.sessionId, 0);

          const u5 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[5]);
          assert.equal(fsmRecs[5].camId, 255);
          assert.equal(u5.prevCode, 0);
          assert.equal(u5.nextCode, 0);
          assert.equal(u5.accepted, false);
          assert.equal(u5.sessionId, 0);

          const u6 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[6]);
          assert.equal(fsmRecs[6].camId, 255);
          assert.equal(u6.fsmKind, 2);
          assert.equal(u6.prevCode, 1);
          assert.equal(u6.nextCode, 0);
          assert.equal(u6.sessionId, 0);

          const u7 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[7]);
          assert.equal(fsmRecs[7].camId, 255);
          assert.equal(u7.fsmKind, 99);
          assert.equal(u7.prevCode, 0);
          assert.equal(u7.nextCode, 0);

          const u8 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[8]);
          assert.equal(fsmRecs[8].camId, 255);
          assert.equal(u8.fsmKind, 4);
          assert.equal(u8.accepted, false);

          const u9 = isolatedStates.unpackFsmTransitionRecord(fsmRecs[9]);
          assert.equal(fsmRecs[9].camId, 7);
          assert.equal(u9.prevCode, 0);
          assert.equal(u9.nextCode, 0);
          assert.equal(u9.accepted, false);

          assert.equal(fsmRecs[10].camId, 6);
          assert.equal(fsmRecs[11].camId, 255);
          assert.equal(fsmRecs[12].camId, 255);
          assert.equal(isolatedStates.unpackFsmTransitionRecord(fsmRecs[13]).sessionId, 12);
          assert.equal(isolatedStates.unpackFsmTransitionRecord(fsmRecs[14]).sessionId, 0);
        } finally {
          if (isolatedTrace) {
            await isolatedTrace.closeTraceSession();
          }
        }
      });
    } finally {
      fs.rmSync(traceDir, {recursive: true, force: true});
    }
  });
});
