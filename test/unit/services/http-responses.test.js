// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HTTP status constants, frozen ERROR_CODES, and JSON response writers
 * (src/services/http-responses.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {
  HTTP_STATUS_OK,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_METHOD_NOT_ALLOWED,
  HTTP_STATUS_REQUEST_TIMEOUT,
  HTTP_STATUS_PAYLOAD_TOO_LARGE,
  HTTP_STATUS_UNPROCESSABLE,
  HTTP_STATUS_INTERNAL_ERROR,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  ERROR_CODES,
  sendJson,
  sendJsonClose,
  sendJsonHead,
} = require('../../../src/services/http-responses');

/**
 * Creates a minimal ServerResponse spy recording statusCode, headers, and serialized body.
 *
 * @returns {{
 *   res: import("node:http").ServerResponse,
 *   state: { statusCode: number, headers: Record<string, unknown>, body: string, ended: boolean }
 * }}
 */
function createResponseSpy() {
  const state = {statusCode: 0, headers: /** @type {Record<string, unknown>} */ ({}), body: '', ended: false};
  const raw = {
    writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
      state.statusCode = code;
      state.headers = hdrs;
    },
    end(/** @type {unknown} */ chunk) {
      state.ended = true;
      state.body = chunk === undefined ? '' : String(chunk);
    },
  };
  return {
    res: /** @type {import("node:http").ServerResponse} */ (/** @type {unknown} */ (raw)),
    state,
  };
}

describe('HTTP Response Helpers & Error Codes (src/services/http-responses.js)', () => {
  it('exports standard HTTP status codes and deeply frozen ERROR_CODES', () => {
    // Verify: status constants match RFC codes and ERROR_CODES is frozen.
    assert.equal(HTTP_STATUS_OK, 200);
    assert.equal(HTTP_STATUS_BAD_REQUEST, 400);
    assert.equal(HTTP_STATUS_NOT_FOUND, 404);
    assert.equal(HTTP_STATUS_METHOD_NOT_ALLOWED, 405);
    assert.equal(HTTP_STATUS_REQUEST_TIMEOUT, 408);
    assert.equal(HTTP_STATUS_PAYLOAD_TOO_LARGE, 413);
    assert.equal(HTTP_STATUS_UNPROCESSABLE, 422);
    assert.equal(HTTP_STATUS_INTERNAL_ERROR, 500);
    assert.equal(HTTP_STATUS_SERVICE_UNAVAILABLE, 503);
    assert.equal(Object.isFrozen(ERROR_CODES), true);
    assert.equal(ERROR_CODES.CAMERA_NOT_FOUND, 'CAMERA_NOT_FOUND');
    assert.equal(ERROR_CODES.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
    assert.equal(ERROR_CODES.PAYLOAD_TOO_LARGE, 'PAYLOAD_TOO_LARGE');
    assert.equal(ERROR_CODES.REQUEST_TIMEOUT, 'REQUEST_TIMEOUT');
    assert.equal(ERROR_CODES.BRIDGE_SHUTTING_DOWN, 'BRIDGE_SHUTTING_DOWN');
  });

  it('writes application/json bodies, Connection: close error frames, and bodyless HEAD responses', () => {
    // Verify: sendJson, sendJsonClose, and sendJsonHead write frozen headers and exact JSON payloads.
    const jsonOut = createResponseSpy();
    sendJson(jsonOut.res, HTTP_STATUS_OK, {ok: true, count: 2});
    assert.equal(jsonOut.state.statusCode, 200);
    assert.equal(Object.isFrozen(jsonOut.state.headers), true);
    assert.deepEqual(jsonOut.state.headers, {'Content-Type': 'application/json'});
    assert.deepEqual(JSON.parse(jsonOut.state.body), {ok: true, count: 2});

    const closeOut = createResponseSpy();
    sendJsonClose(closeOut.res, HTTP_STATUS_PAYLOAD_TOO_LARGE, {
      ok: false,
      error_code: ERROR_CODES.PAYLOAD_TOO_LARGE,
    });
    assert.equal(closeOut.state.statusCode, 413);
    assert.equal(Object.isFrozen(closeOut.state.headers), true);
    assert.deepEqual(closeOut.state.headers, {'Content-Type': 'application/json', Connection: 'close'});
    assert.deepEqual(JSON.parse(closeOut.state.body), {ok: false, error_code: 'PAYLOAD_TOO_LARGE'});

    const headOut = createResponseSpy();
    sendJsonHead(headOut.res, HTTP_STATUS_SERVICE_UNAVAILABLE);
    assert.equal(headOut.state.statusCode, 503);
    assert.deepEqual(headOut.state.headers, {'Content-Type': 'application/json'});
    assert.equal(headOut.state.body, '');
    assert.equal(headOut.state.ended, true);
  });
});
