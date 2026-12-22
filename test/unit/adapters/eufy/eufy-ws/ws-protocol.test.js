// Verify: Pure eufy-security-ws wire decoding, message narrowing, RPC error formatting,
// and reconnect backoff math in src/adapters/eufy/eufy-ws/ws-protocol.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure eufy-security-ws wire decoding, message narrowing, RPC error formatting,
 * and reconnect backoff math (src/adapters/eufy/eufy-ws/ws-protocol.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  INBOUND_WS_MESSAGE_KINDS,
  EMPTY_WS_EVENT_PAYLOAD,
  computeWsReconnectDelayMs,
  isPlainWsObject,
  decodeWsJsonObject,
  narrowDecodedWsMessage,
  parseInboundWsMessage,
  formatRpcError,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-protocol');

describe('Eufy WebSocket Protocol Helpers (src/adapters/eufy/eufy-ws/ws-protocol.js)', () => {
  it('Verify: exports frozen message kind enum and empty event payload sentinel', () => {
    assert.deepEqual(INBOUND_WS_MESSAGE_KINDS, {
      VERSION: 'version',
      RESULT: 'result',
      EVENT: 'event',
      INVALID: 'invalid',
    });
    assert.equal(Object.isFrozen(INBOUND_WS_MESSAGE_KINDS), true);
    assert.deepEqual(EMPTY_WS_EVENT_PAYLOAD, {});
    assert.equal(Object.isFrozen(EMPTY_WS_EVENT_PAYLOAD), true);
  });

  it('Verify: computeWsReconnectDelayMs applies bounded exponential backoff, jitter, and clamping', () => {
    assert.equal(
      computeWsReconnectDelayMs(0, () => 0),
      10_000
    );
    assert.equal(
      computeWsReconnectDelayMs(0, () => 0.5),
      10_200
    );
    assert.equal(
      computeWsReconnectDelayMs(0, () => 1),
      10_400
    );

    assert.equal(
      computeWsReconnectDelayMs(-3, () => 0),
      10_000
    );
    assert.equal(
      computeWsReconnectDelayMs(Number.NaN, () => 1),
      10_400
    );

    assert.equal(
      computeWsReconnectDelayMs(1, () => 0),
      16_000
    );
    assert.equal(
      computeWsReconnectDelayMs(1, () => 0.5),
      20_000
    );
    assert.equal(
      computeWsReconnectDelayMs(1, () => 1),
      24_000
    );

    assert.equal(
      computeWsReconnectDelayMs(2, () => 0),
      32_000
    );
    assert.equal(
      computeWsReconnectDelayMs(2, () => 0.5),
      40_000
    );
    assert.equal(
      computeWsReconnectDelayMs(2, () => 1),
      48_000
    );

    assert.equal(
      computeWsReconnectDelayMs(3, () => 0),
      48_000
    );
    assert.equal(
      computeWsReconnectDelayMs(3, () => 0.5),
      60_000
    );
    assert.equal(
      computeWsReconnectDelayMs(3, () => 1),
      60_000
    );

    assert.equal(
      computeWsReconnectDelayMs(50, () => 0),
      48_000
    );
    assert.equal(
      computeWsReconnectDelayMs(50, () => 1),
      60_000
    );
  });

  it('Verify: isPlainWsObject accepts plain objects and rejects null, arrays, and primitives', () => {
    assert.equal(isPlainWsObject({}), true);
    assert.equal(isPlainWsObject({type: 'event'}), true);
    assert.equal(isPlainWsObject(Object.create(null)), true);

    assert.equal(isPlainWsObject(null), false);
    assert.equal(isPlainWsObject(undefined), false);
    assert.equal(isPlainWsObject([]), false);
    assert.equal(isPlainWsObject('object'), false);
    assert.equal(isPlainWsObject(42), false);
    assert.equal(isPlainWsObject(true), false);
    assert.equal(
      isPlainWsObject(() => {}),
      false
    );
  });

  it('Verify: decodeWsJsonObject decodes strings and Buffers and rejects empty, malformed, and non-objects', () => {
    const sample = {type: 'result', messageId: 'b1', success: true};
    assert.deepEqual(decodeWsJsonObject(JSON.stringify(sample)), sample);
    assert.deepEqual(decodeWsJsonObject(Buffer.from(JSON.stringify(sample), 'utf8')), sample);
    assert.deepEqual(decodeWsJsonObject({toString: () => JSON.stringify(sample)}), sample);

    assert.equal(decodeWsJsonObject(null), 'empty WebSocket frame');
    assert.equal(decodeWsJsonObject(undefined), 'empty WebSocket frame');

    for (const nonObjRaw of ['null', '[]', '42', '"hello"', 'true']) {
      assert.equal(decodeWsJsonObject(nonObjRaw), 'expected JSON object frame');
    }

    const emptyErr = decodeWsJsonObject('');
    assert.equal(typeof emptyErr === 'string' && emptyErr.length > 0, true);

    const truncatedErr = decodeWsJsonObject('{truncated');
    assert.equal(typeof truncatedErr === 'string' && truncatedErr.length > 0, true);

    const nonJsonFallbackErr = decodeWsJsonObject({});
    assert.equal(typeof nonJsonFallbackErr === 'string' && nonJsonFallbackErr.length > 0, true);
  });

  it('Verify: narrowDecodedWsMessage returns frozen discriminated unions and handles missing fields', () => {
    const verWithStr = narrowDecodedWsMessage({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21});
    assert.equal(Object.isFrozen(verWithStr), true);
    assert.deepEqual(verWithStr, {
      kind: 'version',
      message: {type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21},
      serverVersion: '1.9.9',
      maxSchemaVersion: 21,
    });

    const verMissingStr = narrowDecodedWsMessage({type: 'version', serverVersion: 199, maxSchemaVersion: 18});
    assert.equal(verMissingStr.kind, 'version');
    if (verMissingStr.kind === 'version') {
      assert.equal(verMissingStr.serverVersion, '');
      assert.equal(verMissingStr.maxSchemaVersion, 18);
    }

    const resRaw = {type: 'result', messageId: 'b12', success: false, errorCode: 'no_reply'};
    const resMsg = narrowDecodedWsMessage(resRaw);
    assert.equal(Object.isFrozen(resMsg), true);
    assert.deepEqual(resMsg, {kind: 'result', messageId: 'b12', response: resRaw});

    for (const badResult of [
      {type: 'result', success: true},
      {type: 'result', messageId: '', success: true},
      {type: 'result', messageId: 12, success: true},
    ]) {
      const invalid = narrowDecodedWsMessage(badResult);
      assert.equal(Object.isFrozen(invalid), true);
      assert.deepEqual(invalid, {kind: 'invalid', error: 'missing result messageId', malformedJson: false});
    }

    const evPayload = {source: 'device', event: 'person detected', serialNumber: 'SN0000000101'};
    const evMsg = narrowDecodedWsMessage({type: 'event', event: evPayload});
    assert.equal(Object.isFrozen(evMsg), true);
    assert.deepEqual(evMsg, {kind: 'event', event: evPayload});

    for (const badEventPayload of [undefined, null, [], 'rings', 7]) {
      const evFallback = narrowDecodedWsMessage({type: 'event', event: badEventPayload});
      assert.equal(evFallback.kind, 'event');
      if (evFallback.kind === 'event') {
        assert.equal(evFallback.event, EMPTY_WS_EVENT_PAYLOAD);
      }
    }

    for (const unknownFrame of [{}, {type: 'custom_notice'}, {type: 123}]) {
      const unsupported = narrowDecodedWsMessage(unknownFrame);
      assert.equal(Object.isFrozen(unsupported), true);
      assert.deepEqual(unsupported, {kind: 'invalid', error: 'unsupported message type', malformedJson: false});
    }
  });

  it('Verify: parseInboundWsMessage parses valid frames and classifies empty, non-object, and malformed input', () => {
    const verMsg = parseInboundWsMessage(
      Buffer.from(JSON.stringify({type: 'version', serverVersion: '2.0.0', maxSchemaVersion: 21}), 'utf8')
    );
    assert.equal(Object.isFrozen(verMsg), true);
    assert.equal(verMsg.kind, 'version');

    const resMsg = parseInboundWsMessage(
      JSON.stringify({type: 'result', messageId: 'b9', success: true, result: {connected: true}})
    );
    assert.equal(resMsg.kind, 'result');

    const evMsg = parseInboundWsMessage(
      JSON.stringify({type: 'event', event: {source: 'station', event: 'connect', serialNumber: 'SN0000000100'}})
    );
    assert.equal(evMsg.kind, 'event');

    for (const emptyRaw of [null, undefined]) {
      const emptyRes = parseInboundWsMessage(emptyRaw);
      assert.equal(Object.isFrozen(emptyRes), true);
      assert.deepEqual(emptyRes, {kind: 'invalid', error: 'empty WebSocket frame', malformedJson: true});
    }

    for (const nonObjRaw of ['null', '[]', '42', '"hello"', 'false']) {
      const nonObjRes = parseInboundWsMessage(nonObjRaw);
      assert.equal(Object.isFrozen(nonObjRes), true);
      assert.deepEqual(nonObjRes, {kind: 'invalid', error: 'expected JSON object frame', malformedJson: true});
    }

    const malformed = parseInboundWsMessage('{bad');
    assert.equal(Object.isFrozen(malformed), true);
    assert.equal(malformed.kind, 'invalid');
    if (malformed.kind === 'invalid') {
      assert.equal(malformed.malformedJson, true);
      assert.equal(malformed.error.length > 0, true);
    }

    const missingId = parseInboundWsMessage(JSON.stringify({type: 'result', success: true}));
    assert.deepEqual(missingId, {kind: 'invalid', error: 'missing result messageId', malformedJson: false});

    const unknownType = parseInboundWsMessage(JSON.stringify({type: 'ping_ack'}));
    assert.deepEqual(unknownType, {kind: 'invalid', error: 'unsupported message type', malformedJson: false});
  });

  it('Verify: formatRpcError combines errorCode and detail across string, Error, duplicate, and empty shapes', () => {
    assert.equal(formatRpcError({errorCode: 'unknown_error', message: 'timeout'}), 'unknown_error (timeout)');
    assert.equal(formatRpcError({errorCode: '  unknown_error  ', error: '  boom  '}), 'unknown_error (boom)');
    assert.equal(
      formatRpcError({errorCode: 'unknown_error', error: new Error('socket reset')}),
      'unknown_error (socket reset)'
    );
    assert.equal(formatRpcError({errorCode: 'unknown_error', message: 'unknown_error'}), 'unknown_error');
    assert.equal(formatRpcError({errorCode: ' station_not_connected '}), 'station_not_connected');
    assert.equal(formatRpcError({message: ' only message '}), 'only message');
    assert.equal(formatRpcError({error: new Error('only error')}), 'only error');
    assert.equal(formatRpcError({errorCode: '   ', message: '   '}), 'unknown');
    assert.equal(formatRpcError({}), 'unknown');
    assert.equal(formatRpcError(null), 'unknown');
    assert.equal(formatRpcError(undefined), 'unknown');
  });
});
