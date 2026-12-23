// Verify: Pure ha-eufy-sdk-bridge wire decoding, command building, error mapping, benign PTZ timeout
// handling, capability normalization, trigger mapping, recordings parsing, and reconnect backoff math.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for pure ha-eufy-sdk-bridge wire-protocol helpers
 * (src/adapters/eufy/eufy-sdk/sdk-protocol.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  INBOUND_SDK_MESSAGE_KINDS,
  SDK_EVENT_TRIGGERS,
  computeSdkReconnectDelayMs,
  isPlainSdkObject,
  decodeSdkJsonObject,
  narrowDecodedSdkMessage,
  parseInboundSdkMessage,
  buildSdkCommand,
  formatSdkError,
  mapSdkErrorCode,
  isBenignPtzTimeoutError,
  normalizeSdkCapabilities,
  mapSdkEventToTrigger,
  parseSdkRecordingsResponse,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-protocol');

describe('Eufy SDK Protocol Helpers (src/adapters/eufy/eufy-sdk/sdk-protocol.js)', () => {
  it('Verify: exports frozen inbound message kind enum', () => {
    assert.deepEqual(INBOUND_SDK_MESSAGE_KINDS, {
      HELLO: 'hello',
      RESULT: 'result',
      EVENT: 'event',
      INVALID: 'invalid',
    });
    assert.equal(Object.isFrozen(INBOUND_SDK_MESSAGE_KINDS), true);
  });

  it('Verify: isPlainSdkObject accepts plain objects and rejects null, arrays, and primitives', () => {
    assert.equal(isPlainSdkObject({}), true);
    assert.equal(isPlainSdkObject({event: 'hello'}), true);
    assert.equal(isPlainSdkObject(Object.create(null)), true);

    assert.equal(isPlainSdkObject(null), false);
    assert.equal(isPlainSdkObject(undefined), false);
    assert.equal(isPlainSdkObject([]), false);
    assert.equal(isPlainSdkObject('object'), false);
    assert.equal(isPlainSdkObject(42), false);
    assert.equal(isPlainSdkObject(true), false);
    assert.equal(
      isPlainSdkObject(() => {}),
      false
    );
  });

  it('Verify: decodeSdkJsonObject decodes strings and Buffers and rejects empty, malformed, and non-objects', () => {
    const sample = {id: 'c1', ok: true, result: {}};
    assert.deepEqual(decodeSdkJsonObject(JSON.stringify(sample)), sample);
    assert.deepEqual(decodeSdkJsonObject(Buffer.from(JSON.stringify(sample), 'utf8')), sample);
    assert.deepEqual(decodeSdkJsonObject({toString: () => JSON.stringify(sample)}), sample);

    assert.equal(decodeSdkJsonObject(null), 'empty WebSocket frame');
    assert.equal(decodeSdkJsonObject(undefined), 'empty WebSocket frame');

    for (const nonObjRaw of ['null', '[]', '42', '"hello"', 'true']) {
      assert.equal(decodeSdkJsonObject(nonObjRaw), 'expected JSON object frame');
    }

    const emptyErr = decodeSdkJsonObject('');
    assert.equal(typeof emptyErr === 'string' && emptyErr.length > 0, true);

    const truncatedErr = decodeSdkJsonObject('{truncated');
    assert.equal(typeof truncatedErr === 'string' && truncatedErr.length > 0, true);

    const nonJsonObjErr = decodeSdkJsonObject({});
    assert.equal(typeof nonJsonObjErr === 'string' && nonJsonObjErr.length > 0, true);
  });

  it('Verify: narrowDecodedSdkMessage returns frozen hello, result, event, and invalid unions', () => {
    const helloRaw = {
      event: 'hello',
      schemaVersion: 1,
      bridgeId: 'sdk-bridge-01',
      auth: {state: 'authenticated'},
    };
    const helloMsg = narrowDecodedSdkMessage(helloRaw);
    assert.equal(Object.isFrozen(helloMsg), true);
    assert.deepEqual(helloMsg, {
      kind: 'hello',
      schemaVersion: 1,
      bridgeId: 'sdk-bridge-01',
      authState: 'authenticated',
      message: helloRaw,
    });

    const helloMissing = narrowDecodedSdkMessage({
      event: 'hello',
      schemaVersion: Number.POSITIVE_INFINITY,
      bridgeId: 123,
      auth: null,
    });
    assert.equal(helloMissing.kind, 'hello');
    if (helloMissing.kind === 'hello') {
      assert.equal(Number.isNaN(helloMissing.schemaVersion), true);
      assert.equal(helloMissing.bridgeId, '');
      assert.equal(helloMissing.authState, '');
    }

    const okRaw = {id: 'c1', ok: true, devices: []};
    const okMsg = narrowDecodedSdkMessage(okRaw);
    assert.equal(Object.isFrozen(okMsg), true);
    assert.deepEqual(okMsg, {kind: 'result', id: 'c1', ok: true, response: okRaw});

    const errRaw = {id: 'c2', ok: false, error: 'timeout'};
    const errMsg = narrowDecodedSdkMessage(errRaw);
    assert.equal(Object.isFrozen(errMsg), true);
    assert.deepEqual(errMsg, {kind: 'result', id: 'c2', ok: false, response: errRaw});

    const evRaw = {event: 'motion', sn: 'SN0000000001'};
    const evMsg = narrowDecodedSdkMessage(evRaw);
    assert.equal(Object.isFrozen(evMsg), true);
    assert.deepEqual(evMsg, {kind: 'event', eventName: 'motion', payload: evRaw});

    const evWithId = {event: 'personDetected', id: 'ev-9', sn: 'SN0000000001'};
    const evWithIdMsg = narrowDecodedSdkMessage(evWithId);
    assert.equal(evWithIdMsg.kind, 'event');
    if (evWithIdMsg.kind === 'event') {
      assert.equal(evWithIdMsg.eventName, 'personDetected');
      assert.equal(evWithIdMsg.payload, evWithId);
    }

    for (const badResult of [{id: '', ok: true}, {id: 12, ok: true}, {id: 'c3'}, {ok: true}, {id: 'c4', ok: 'yes'}]) {
      const invalid = narrowDecodedSdkMessage(badResult);
      assert.equal(Object.isFrozen(invalid), true);
      assert.equal(invalid.kind, 'invalid');
      if (invalid.kind === 'invalid') {
        assert.equal(invalid.malformedJson, false);
        assert.equal(invalid.error.length > 0, true);
      }
    }

    for (const unknownShape of [{}, {event: ''}, {event: 42}, {foo: 'bar'}]) {
      const invalid = narrowDecodedSdkMessage(unknownShape);
      assert.equal(Object.isFrozen(invalid), true);
      assert.equal(invalid.kind, 'invalid');
      if (invalid.kind === 'invalid') {
        assert.equal(invalid.malformedJson, false);
        assert.equal(invalid.error.length > 0, true);
      }
    }
  });

  it('Verify: parseInboundSdkMessage parses valid frames and classifies malformed inputs', () => {
    const hello = parseInboundSdkMessage(
      Buffer.from(JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}), 'utf8')
    );
    assert.equal(hello.kind, 'hello');

    const result = parseInboundSdkMessage(JSON.stringify({id: 'cmd-1', ok: true}));
    assert.equal(result.kind, 'result');

    const event = parseInboundSdkMessage(JSON.stringify({event: 'ptzNotify', sn: 'SN0000000002'}));
    assert.equal(event.kind, 'event');

    for (const emptyRaw of [null, undefined]) {
      const invalid = parseInboundSdkMessage(emptyRaw);
      assert.equal(Object.isFrozen(invalid), true);
      assert.deepEqual(invalid, {kind: 'invalid', error: 'empty WebSocket frame', malformedJson: true});
    }

    for (const nonObjRaw of ['null', '[]', '42', '"hello"', 'false']) {
      const invalid = parseInboundSdkMessage(nonObjRaw);
      assert.equal(Object.isFrozen(invalid), true);
      assert.deepEqual(invalid, {kind: 'invalid', error: 'expected JSON object frame', malformedJson: true});
    }

    const malformed = parseInboundSdkMessage('{bad');
    assert.equal(Object.isFrozen(malformed), true);
    assert.equal(malformed.kind, 'invalid');
    if (malformed.kind === 'invalid') {
      assert.equal(malformed.malformedJson, true);
      assert.equal(malformed.error.length > 0, true);
    }

    const badResult = parseInboundSdkMessage(JSON.stringify({id: 'x', ok: 1}));
    assert.equal(badResult.kind, 'invalid');
    if (badResult.kind === 'invalid') {
      assert.equal(badResult.malformedJson, false);
    }
  });

  it('Verify: buildSdkCommand validates id/cmd, merges params safely, and freezes output', () => {
    const bare = buildSdkCommand('req-1', 'devices.list');
    assert.equal(Object.isFrozen(bare), true);
    assert.deepEqual(bare, {id: 'req-1', cmd: 'devices.list'});

    const merged = buildSdkCommand('req-2', 'device.set', {
      sn: 'SN0000000001',
      name: 'rotationSpeed',
      value: 3,
      id: 'hijack-id',
      cmd: 'hijack-cmd',
    });
    assert.equal(Object.isFrozen(merged), true);
    assert.deepEqual(merged, {
      id: 'req-2',
      cmd: 'device.set',
      sn: 'SN0000000001',
      name: 'rotationSpeed',
      value: 3,
    });

    const nullProtoParams = Object.create(null);
    nullProtoParams.sn = 'SN0000000002';
    assert.deepEqual(buildSdkCommand('req-3', 'device.state', nullProtoParams), {
      id: 'req-3',
      cmd: 'device.state',
      sn: 'SN0000000002',
    });

    for (const badId of ['', '   ', null, undefined, 42]) {
      assert.throws(() => buildSdkCommand(/** @type {string} */ (badId), 'devices.list'), TypeError);
    }
    for (const badCmd of ['', '   ', null, undefined, 42]) {
      assert.throws(() => buildSdkCommand('req-4', /** @type {string} */ (badCmd)), TypeError);
    }
  });

  it('Verify: formatSdkError formats string and Error values and falls back to unknown', () => {
    assert.equal(formatSdkError({error: '  connection closed  '}), 'connection closed');
    assert.equal(formatSdkError({error: new Error('command failed')}), 'command failed');
    assert.equal(formatSdkError({error: '   '}), 'unknown');
    assert.equal(formatSdkError({}), 'unknown');
    assert.equal(formatSdkError(null), 'unknown');
    assert.equal(formatSdkError(undefined), 'unknown');
  });

  it('Verify: mapSdkErrorCode maps known SDK errors to canonical EUFY_ERROR_CODES values', () => {
    assert.equal(mapSdkErrorCode('ws_closed'), 'closed');
    assert.equal(mapSdkErrorCode('WebSocket closed'), 'closed');
    assert.equal(mapSdkErrorCode('Client disconnected'), 'closed');
    assert.equal(mapSdkErrorCode('Operation timed out'), 'timeout');
    assert.equal(mapSdkErrorCode('timeout'), 'timeout');
    assert.equal(mapSdkErrorCode('no_reply'), 'timeout');
    assert.equal(mapSdkErrorCode('CommandResultError: device did not answer command 1700 within 30000ms'), 'timeout');
    assert.equal(mapSdkErrorCode('already connected'), 'already_connected');
    assert.equal(mapSdkErrorCode('already_connected'), 'already_connected');
    assert.equal(mapSdkErrorCode('Action not supported on device'), 'not_supported');
    assert.equal(mapSdkErrorCode('unsupported command'), 'not_supported');
    assert.equal(mapSdkErrorCode('read_only_property'), 'not_supported');
    assert.equal(mapSdkErrorCode('invalid value for rotationSpeed'), 'invalid_value');
    assert.equal(mapSdkErrorCode('device_invalid_property_value'), 'invalid_value');
    assert.equal(mapSdkErrorCode('invalid argument'), 'invalid_value');
    assert.equal(mapSdkErrorCode('driver offline'), 'driver_offline');
    assert.equal(mapSdkErrorCode('driver_not_connected'), 'driver_offline');
    assert.equal(mapSdkErrorCode('station_not_connected'), 'driver_offline');
    assert.equal(mapSdkErrorCode('session lost'), 'driver_offline');
    assert.equal(mapSdkErrorCode(new Error('Session offline')), 'driver_offline');
    assert.equal(mapSdkErrorCode('unexpected internal error'), 'failed');
    assert.equal(mapSdkErrorCode(''), 'failed');
    assert.equal(mapSdkErrorCode(null), 'failed');
  });

  it('Verify: isBenignPtzTimeoutError returns true only for step actions with command 1700 timeout', () => {
    const sdkTimeout = 'CommandResultError: SN0000000001 did not answer command 1700 within 30000ms';
    const altTimeout = 'CommandResultError: timeout waiting for command 1700';

    for (const action of ['rotate', 'left', 'right', 'up', 'down', 'rotate360']) {
      assert.equal(isBenignPtzTimeoutError(action, sdkTimeout), true);
      assert.equal(isBenignPtzTimeoutError(action, altTimeout), true);
      assert.equal(isBenignPtzTimeoutError(action, new Error(sdkTimeout)), true);
    }

    for (const action of ['preset.list', 'preset.goto', 'preset.save', 'preset.delete', 'calibrate', '']) {
      assert.equal(isBenignPtzTimeoutError(action, sdkTimeout), false);
    }

    assert.equal(
      isBenignPtzTimeoutError('left', 'CommandResultError: did not answer command 1701 within 30000ms'),
      false
    );
    assert.equal(isBenignPtzTimeoutError('right', 'CommandResultError: command 1700 rejected: invalid value'), false);
    assert.equal(isBenignPtzTimeoutError('up', 'timeout'), false);
    assert.equal(isBenignPtzTimeoutError('down', 'connection closed'), false);
    assert.equal(isBenignPtzTimeoutError('left', null), false);
  });

  it('Verify: normalizeSdkCapabilities produces frozen boolean map for known capabilities only', () => {
    const normalized = normalizeSdkCapabilities(['ptz', 'RTSP', 'battery', 'unknownCap', 123, null, '  audio  ']);
    assert.equal(Object.isFrozen(normalized), true);
    assert.deepEqual(normalized, {
      ptz: true,
      rtsp: true,
      light: false,
      battery: true,
      doorbell: false,
      audio: true,
      siren: false,
      link: false,
      info: false,
      arming: false,
      storage: false,
    });

    const empty = normalizeSdkCapabilities(null);
    assert.equal(Object.isFrozen(empty), true);
    assert.equal(
      Object.values(empty).every((flag) => flag === false),
      true
    );
    assert.deepEqual(Object.keys(empty), [
      'ptz',
      'rtsp',
      'light',
      'battery',
      'doorbell',
      'audio',
      'siren',
      'link',
      'info',
      'arming',
      'storage',
    ]);
  });

  it('Verify: SDK_EVENT_TRIGGERS and mapSdkEventToTrigger map verified SDK events to canonical repo triggers', () => {
    assert.equal(Object.isFrozen(SDK_EVENT_TRIGGERS), true);
    assert.deepEqual(SDK_EVENT_TRIGGERS, {
      motion: 'motion detected',
      personDetected: 'person detected',
      strangerDetected: 'stranger person detected',
      doorbellPress: 'rings',
      petDetection: 'pet detected',
      packageDelivered: 'package delivered',
      packageTaken: 'package taken',
      packageStranded: 'package stranded',
      soundDetected: 'sound detected',
      cryingDetected: 'crying detected',
      vehicleDetected: 'vehicle detected',
      dogDetected: 'dog detected',
    });

    assert.equal(mapSdkEventToTrigger('motion'), 'motion detected');
    assert.equal(mapSdkEventToTrigger('personDetected'), 'person detected');
    assert.equal(mapSdkEventToTrigger('strangerDetected'), 'stranger person detected');
    assert.equal(mapSdkEventToTrigger('doorbellPress'), 'rings');
    assert.equal(mapSdkEventToTrigger('petDetection'), 'pet detected');
    assert.equal(mapSdkEventToTrigger('packageDelivered'), 'package delivered');
    assert.equal(mapSdkEventToTrigger('packageTaken'), 'package taken');
    assert.equal(mapSdkEventToTrigger('packageStranded'), 'package stranded');
    assert.equal(mapSdkEventToTrigger('soundDetected'), 'sound detected');
    assert.equal(mapSdkEventToTrigger('cryingDetected'), 'crying detected');
    assert.equal(mapSdkEventToTrigger('vehicleDetected'), 'vehicle detected');
    assert.equal(mapSdkEventToTrigger('dogDetected'), 'dog detected');
    assert.equal(mapSdkEventToTrigger('ptzNotify'), '');
    assert.equal(mapSdkEventToTrigger('toString'), '');
    assert.equal(mapSdkEventToTrigger(''), '');
    assert.equal(mapSdkEventToTrigger(null), '');
  });

  it('Verify: parseSdkRecordingsResponse extracts epoch-ms clipMs from start and skips malformed rows', () => {
    const isoStart = '2026-12-22T12:00:00.000Z';
    const parsed = parseSdkRecordingsResponse({
      recordings: [
        {name: 'clip-ms.mp4', cipherId: 7, start: 1766400000123, end: 1766400015123, frames: 200, trigger: 'motion'},
        {name: '  clip-sec.mp4  ', cipherId: 'bad', start: 1766400000, end: 1766400015},
        {name: 'clip-str-sec.mp4', cipherId: 3, start: '1766400005.25', end: '1766400020'},
        {name: 'clip-str-ms.mp4', cipherId: 4, start: ' 1766400005250 ', end: '1766400020250'},
        {name: 'clip-iso.mp4', cipherId: 5, start: isoStart, end: '2026-12-22T12:00:15.000Z'},
        {name: 'clip-zero.mp4', start: 0, end: 5000},
        {name: 'clip-neg.mp4', start: -100, end: 5000},
        {name: 'clip-nan.mp4', start: Number.NaN, end: 5000},
        {name: 'clip-inf.mp4', start: Number.POSITIVE_INFINITY, end: 5000},
        {name: 'clip-bad-str.mp4', start: 'not-a-timestamp', end: 5000},
        {name: 'clip-missing-start.mp4', end: 5000},
        {name: '', cipherId: 1, start: 1766400000, end: 1766400015},
        {cipherId: 2, start: 1766400000, end: 1766400015},
        null,
        'invalid',
      ],
    });
    assert.equal(Object.isFrozen(parsed), true);
    assert.deepEqual(parsed, [
      {storagePath: 'clip-ms.mp4', cipherId: 7, clipMs: 1766400000123},
      {storagePath: 'clip-sec.mp4', cipherId: 0, clipMs: 1766400000000},
      {storagePath: 'clip-str-sec.mp4', cipherId: 3, clipMs: 1766400005250},
      {storagePath: 'clip-str-ms.mp4', cipherId: 4, clipMs: 1766400005250},
      {storagePath: 'clip-iso.mp4', cipherId: 5, clipMs: Date.parse(isoStart)},
      {storagePath: 'clip-zero.mp4', cipherId: 0, clipMs: 0},
      {storagePath: 'clip-neg.mp4', cipherId: 0, clipMs: 0},
      {storagePath: 'clip-nan.mp4', cipherId: 0, clipMs: 0},
      {storagePath: 'clip-inf.mp4', cipherId: 0, clipMs: 0},
      {storagePath: 'clip-bad-str.mp4', cipherId: 0, clipMs: 0},
      {storagePath: 'clip-missing-start.mp4', cipherId: 0, clipMs: 0},
    ]);
    for (const entry of parsed) {
      assert.equal(Object.isFrozen(entry), true);
    }

    for (const badPayload of [null, undefined, {}, {recordings: 'nope'}, []]) {
      const empty = parseSdkRecordingsResponse(badPayload);
      assert.equal(Object.isFrozen(empty), true);
      assert.deepEqual(empty, []);
    }
  });

  it('Verify: computeSdkReconnectDelayMs applies bounded exponential backoff, jitter, and clamping', () => {
    assert.equal(
      computeSdkReconnectDelayMs(0, () => 0),
      10_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(0, () => 0.5),
      10_200
    );
    assert.equal(
      computeSdkReconnectDelayMs(0, () => 1),
      10_400
    );
    assert.equal(
      computeSdkReconnectDelayMs(1, () => 0),
      16_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(1, () => 0.5),
      20_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(1, () => 1),
      24_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(3, () => 0.5),
      60_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(50, () => 1),
      60_000
    );
    assert.equal(
      computeSdkReconnectDelayMs(-2, () => 0),
      10_000
    );
  });
});
