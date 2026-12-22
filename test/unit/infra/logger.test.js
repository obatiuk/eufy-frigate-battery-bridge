/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for structured Alloy/Loki logging and local timestamp formatting (src/infra/logger.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {
  formatLocalTimestamp,
  formatLocalHm,
  formatFileTimestamp,
  parseFileTimestampMs,
  formatRelativeAge,
  normalizeLevelName,
  formatErrorMessage,
  formatLogLine,
  initLogger,
} = require('../../../src/infra/logger');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('Structured Alloy/Loki Logger & Root-Cause Error Diagnostics (src/infra/logger.js)', () => {
  it('formats local timestamps, normalizes log severity levels, and formats scoped log lines', () => {
    // Verify: formats local timestamps, normalizes log severity levels, and formats scoped log lines.
    const fixedDate = new Date(2026, 10, 5, 8, 4, 9);
    assert.equal(formatLocalTimestamp(fixedDate), '2026-11-05 08:04:09');
    assert.equal(formatLocalHm(fixedDate), '08:04');

    assert.equal(normalizeLevelName('WARNING'), 'warn');
    assert.equal(normalizeLevelName('DEBUG'), 'debug');
    assert.equal(normalizeLevelName('invalid_level'), 'info');

    const camScope = {name: 'T8214T2222222222', state: 'handshaking_backfill'};
    const warnLine = formatLogLine('warn', camScope, ['stream stalled', 'retrying'], fixedDate);
    const infoLine = formatLogLine('info', camScope, ['WAKE'], fixedDate);
    const debugLine = formatLogLine('debug', camScope, ['started FFmpeg decoder'], fixedDate);
    const errorLine = formatLogLine('error', camScope, ['socket closed'], fixedDate);
    assert.equal(
      warnLine,
      '2026-11-05 08:04:09 - [WARN ] - [T8214T2222222222] [HANDSHAKING_BACKFILL] stream stalled retrying'
    );
    assert.equal(infoLine, '2026-11-05 08:04:09 - [INFO ] - [T8214T2222222222] [HANDSHAKING_BACKFILL] WAKE');
    assert.equal(
      debugLine,
      '2026-11-05 08:04:09 - [DEBUG] - [T8214T2222222222] [HANDSHAKING_BACKFILL] started FFmpeg decoder'
    );
    assert.equal(errorLine, '2026-11-05 08:04:09 - [ERROR] - [T8214T2222222222] [HANDSHAKING_BACKFILL] socket closed');
    assert.equal(warnLine.indexOf('[T8214T2222222222]'), debugLine.indexOf('[T8214T2222222222]'));
    assert.equal(infoLine.indexOf('[T8214T2222222222]'), errorLine.indexOf('[T8214T2222222222]'));
    const backfillScope = {name: 'doorbell', state: 'ready_to_query'};
    assert.equal(
      formatLogLine('info', backfillScope, ['querying HomeBase'], fixedDate),
      '2026-11-05 08:04:09 - [INFO ] - [doorbell] [READY_TO_QUERY] querying HomeBase'
    );
    const decoderScope = {name: 'doorbell', state: 'paused_backpressure'};
    assert.equal(
      formatLogLine('debug', decoderScope, ['decoder paused'], fixedDate),
      '2026-11-05 08:04:09 - [DEBUG] - [doorbell] [PAUSED_BACKPRESSURE] decoder paused'
    );
    const eventScope = {name: 'doorbell', state: 'waiting_snapshot'};
    assert.equal(
      formatLogLine('debug', eventScope, ['waiting for clean snapshot'], fixedDate),
      '2026-11-05 08:04:09 - [DEBUG] - [doorbell] [WAITING_SNAPSHOT] waiting for clean snapshot'
    );
    assert.equal(
      formatLogLine('debug', 'bridge', ['polling HomeBase'], fixedDate),
      '2026-11-05 08:04:09 - [DEBUG] - [bridge] polling HomeBase'
    );
    assert.equal(
      formatLogLine('info', null, ['listening'], fixedDate),
      '2026-11-05 08:04:09 - [INFO ] - [bridge] listening'
    );

    assert.equal(initLogger('debug'), 'debug');
    assert.equal(initLogger('error'), 'error');
  });

  it('resolves explicit log scopes: a name string, {name, state}, or an object that provides getLogScope()', () => {
    // Verify: the logger reads one explicit contract (a string, {name, state}, or getLogScope()), never the
    // sessionState / decoderState / evState / cameraName / getName() fields of whatever object it is handed.
    const fixedDate = new Date(2026, 10, 5, 8, 4, 9);
    const stamp = '2026-11-05 08:04:09 - [INFO ] - ';

    const provider = {getLogScope: () => ({name: 'porch', state: 'streaming_live'})};
    assert.equal(formatLogLine('info', provider, ['hello'], fixedDate), stamp + '[porch] [STREAMING_LIVE] hello');

    const stateless = {getLogScope: () => ({name: 'porch'})};
    assert.equal(formatLogLine('info', stateless, ['hello'], fixedDate), stamp + '[porch] hello');

    assert.equal(formatLogLine('info', {name: 'porch'}, ['hello'], fixedDate), stamp + '[porch] hello');
    assert.equal(formatLogLine('info', '', ['hello'], fixedDate), stamp + '[bridge] hello');
    assert.equal(formatLogLine('info', {}, ['hello'], fixedDate), stamp + '[bridge] hello');

    const legacyScopes = [
      {name: 'porch', sessionState: 'idle'},
      {name: 'porch', decoderState: 'detached'},
      {name: 'porch', evState: 'idle'},
    ];
    for (const legacy of legacyScopes) {
      assert.equal(
        formatLogLine('info', legacy, ['hello'], fixedDate),
        stamp + '[porch] hello',
        'legacy duck-typed state key must not add a state tag: ' + JSON.stringify(legacy)
      );
    }
    const wrongNameScope = /** @type {import('../../../src/infra/logger').LogScopeInput} */ (
      /** @type {unknown} */ ({cameraName: 'porch'})
    );
    const wrongGetterScope = /** @type {import('../../../src/infra/logger').LogScopeInput} */ (
      /** @type {unknown} */ ({getName: () => 'porch'})
    );
    assert.equal(formatLogLine('info', wrongNameScope, ['hello'], fixedDate), stamp + '[bridge] hello');
    assert.equal(formatLogLine('info', wrongGetterScope, ['hello'], fixedDate), stamp + '[bridge] hello');
  });

  it('formats and parses filesystem-safe timestamps and formats human-friendly relative ages', () => {
    // Verify: snapshot filenames round-trip local timestamps without colons and format friendly relative ages.
    const fixedDate = new Date(2026, 10, 19, 18, 16, 4);
    const stamp = formatFileTimestamp(fixedDate);
    assert.equal(stamp, '2026-11-19_18-16-04');
    assert.equal(parseFileTimestampMs(stamp), fixedDate.getTime());
    assert.equal(parseFileTimestampMs('2026-02-31_12-00-00'), 0);
    assert.equal(parseFileTimestampMs('not-a-timestamp'), 0);
    assert.equal(parseFileTimestampMs(''), 0);

    assert.equal(formatRelativeAge(0), 'just now');
    assert.equal(formatRelativeAge(4_000), 'just now');
    assert.equal(formatRelativeAge(45_000), '45s ago');
    assert.equal(formatRelativeAge(12 * 60_000 + 19_000), '12m ago');
    assert.equal(formatRelativeAge(2 * 3_600_000), '2h ago');
    assert.equal(formatRelativeAge(2 * 3_600_000 + 35 * 60_000), '2h 35m ago');
    assert.equal(formatRelativeAge(3 * 86_400_000), '3d ago');
    assert.equal(formatRelativeAge(3 * 86_400_000 + 4 * 3_600_000), '3d 4h ago');
    assert.equal(formatRelativeAge(NaN), '');
    assert.equal(formatRelativeAge(Infinity), '');
    assert.equal(formatRelativeAge(-Infinity), '');
    assert.equal(formatRelativeAge(-5_000), 'just now');
  });

  it('warns on invalid initLogger level and escapes CR/LF log injection in scope, state, and message', (t) => {
    // Verify: initLogger('invalid') logs a warning and falls back to info; formatLogLine escapes CR/LF and secrets.
    /** @type {string[]} */
    const lines = [];
    t.mock.method(console, 'log', (/** @type {string} */ line) => {
      lines.push(line);
    });
    t.after(() => {
      initLogger('info');
    });

    assert.equal(initLogger('invalid'), 'info');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('[WARN ]'));
    assert.ok(lines[0].includes('[bridge]'));
    assert.ok(lines[0].includes('unknown BRIDGE_LOG_LEVEL "invalid", defaulting to "info"'));

    const fixedDate = new Date(2026, 10, 5, 8, 4, 9);
    const injected = formatLogLine(
      'info',
      {name: 'cam\r\nFAKE', state: 'idle\nERROR'},
      ['user=rtsp://admin:secret@192.0.2.10/live\r\nforged'],
      fixedDate
    );
    assert.equal(
      injected,
      '2026-11-05 08:04:09 - [INFO ] - [cam\\r\\nFAKE] [IDLE\\nERROR] user=rtsp://***@192.0.2.10/live\\r\\nforged'
    );
  });

  it('formats error chains with cycles, depth limits, null-prototype objects, and includeStack', () => {
    // Verify: formatErrorMessage breaks cycles, caps cause depth, handles null-prototype objects, and includes stack.
    assert.equal(formatErrorMessage(null), 'unknown error');
    assert.equal(formatErrorMessage(undefined), 'unknown error');

    const cycleA = new Error('cycle alpha');
    const cycleB = new Error('cycle beta', {cause: cycleA});
    Object.defineProperty(cycleA, 'cause', {value: cycleB, configurable: true});
    assert.equal(formatErrorMessage(cycleA), 'cycle alpha (cause: cycle beta)');

    let deep = new Error('level-5');
    for (let i = 4; i >= 0; i -= 1) {
      deep = new Error('level-' + String(i), {cause: deep});
    }
    const deepText = formatErrorMessage(deep);
    assert.equal(deepText, 'level-0 (cause: level-1 -> level-2 -> level-3 -> level-4)');

    const bareNullProto = Object.create(null);
    assert.equal(formatErrorMessage(bareNullProto), 'unknown error');

    const codedNullProto = Object.create(null);
    codedNullProto.code = 'ECONNRESET';
    assert.equal(formatErrorMessage(codedNullProto), 'ECONNRESET');

    const rootCause = new Error('connect refused rtsp://admin:pw@192.0.2.10/live');
    const topErr = new Error('fetch failed', {cause: rootCause});
    const withStack = formatErrorMessage(topErr, true);
    assert.ok(withStack.includes('Error: fetch failed'));
    assert.ok(withStack.includes('(cause: connect refused rtsp://***@192.0.2.10/live)'));
    assert.equal(withStack.includes('admin:pw'), false);
  });
});
