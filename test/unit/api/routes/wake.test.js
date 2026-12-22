/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for wake request parsing and dispatch (src/api/routes/wake.js): target selection, JSON body
 * reading, parameter validation, and per-camera dispatch for GET/POST /api/wake/:cameras.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../../helpers/test-env');

const {
  parseWakeParams,
  readJsonBody,
  resolveTargetSelection,
  normalizeLookupKey,
  dispatchWakeTargets,
  isWakeSuccessResult,
  canServeWakeRequest,
  handleWakeHttpRequest,
} = require('../../../../src/api/routes/wake');
const wakeRequestModule = require('../../../../src/api/routes/wake');
const httpServer = require('../../../../src/api/http-server');
const {Camera} = require('../../../../src/domain/camera');

const BASE_URL = 'http://127.0.0.1:8080';

/**
 * Parses wake params from a JSON body object and a query string.
 *
 * @param {Record<string, unknown>} body - Parsed JSON body.
 * @param {string} [query=''] - Query string without the question mark.
 * @returns {ReturnType<typeof parseWakeParams>}
 */
function parse(body, query = '') {
  return parseWakeParams(body, new URL(BASE_URL + '/api/wake/all' + (query ? '?' + query : '')));
}

/**
 * Builds a minimal request that emits the given body chunks, then ends (or errors).
 *
 * @param {Array<string|Buffer>} chunks - Body chunks.
 * @param {boolean} [fail=false] - Emit an error instead of end.
 * @param {Record<string, string|undefined>|undefined} [headers] - Optional request headers override.
 * @returns {Promise<Awaited<ReturnType<typeof readJsonBody>>>}
 */
function readBody(chunks, fail = false, headers = chunks.length > 0 ? {'content-type': 'application/json'} : {}) {
  const req = Object.assign(new EventEmitter(), {headers});
  const pending = readJsonBody(/** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)));
  for (const chunk of chunks) {
    req.emit('data', chunk);
  }
  if (fail) {
    req.emit('error', new Error('socket hang up'));
  } else {
    req.emit('end');
  }
  return pending;
}

/**
 * Builds a fake camera that matches one slug.
 *
 * @param {string} name - Camera name and slug.
 * @returns {Camera}
 */
function fakeCam(name) {
  /** @param {string} _lower @param {string} slug @returns {boolean} */
  const matchesTargetToken = (_lower, slug) => slug === name;
  const stub = {name, matchesTargetToken};
  return /** @type {Camera} */ (/** @type {unknown} */ (stub));
}

describe('parseWakeParams', () => {
  it('defaults to no duration, event creation on, and the external api wake reason', () => {
    // Verify: defaults to no duration, event creation on, and the external api wake reason.
    assert.deepEqual(parse({}), {
      ok: true,
      params: {rawDuration: null, reason: 'external api wake', createEvent: true},
    });
  });

  it('reads duration, create_event, and reason from the body before the query string', () => {
    // Verify: reads duration, create_event, and reason from the body before the query string.
    const fromBody = parse({duration: 30, create_event: false, reason: ' doorbell '}, 'duration=45&reason=query');
    assert.deepEqual(fromBody, {ok: true, params: {rawDuration: 30, reason: 'doorbell', createEvent: false}});
    const fromQuery = parse({}, 'duration=45&create_event=TRUE&reason=garage%20door');
    assert.deepEqual(fromQuery, {ok: true, params: {rawDuration: '45', reason: 'garage door', createEvent: true}});
  });

  it('rejects a duration that is not a positive number of seconds', () => {
    // Verify: rejects a duration that is not a positive number of seconds.
    for (const bad of [-1, 0, true, {}, '', '  ', 'abc']) {
      assert.deepEqual(parse({duration: bad}), {ok: false, error: 'duration must be a positive number of seconds'});
    }
  });

  it('rejects a create_event that is not a boolean or a true/false string', () => {
    // Verify: rejects a create_event that is not a boolean or a true/false string.
    assert.deepEqual(parse({create_event: 'maybe'}), {ok: false, error: 'create_event must be a boolean'});
    assert.deepEqual(parse({create_event: 1}), {ok: false, error: 'create_event must be a boolean'});
    const parsedFalse = parse({create_event: ' False '});
    assert.equal(parsedFalse.ok, true);
    if (parsedFalse.ok) {
      assert.equal(parsedFalse.params.createEvent, false);
    }
  });

  it('rejects a reason that is not a string and falls back to the default for a blank one', () => {
    // Verify: rejects a reason that is not a string and falls back to the default for a blank one.
    assert.deepEqual(parse({reason: 5}), {ok: false, error: 'reason must be a string'});
    const parsedBlank = parse({reason: '   '});
    assert.equal(parsedBlank.ok, true);
    if (parsedBlank.ok) {
      assert.equal(parsedBlank.params.reason, 'external api wake');
    }
  });
});

describe('resolveTargetSelection', () => {
  const cams = [fakeCam('garage'), fakeCam('porch')];

  it('selects every camera for "all", matches by slug, and de-duplicates', () => {
    // Verify: selects every camera for "all", matches by slug, and de-duplicates.
    assert.deepEqual(resolveTargetSelection('all', cams).targets, cams);
    assert.deepEqual(resolveTargetSelection('garage,garage', cams).targets, [cams[0]]);
  });

  it('reports unknown tokens next to the matched cameras', () => {
    // Verify: reports unknown tokens next to the matched cameras.
    assert.deepEqual(resolveTargetSelection('garage,missing', cams), {
      invalidEncoding: false,
      targets: [cams[0]],
      unknown: ['missing'],
    });
  });

  it('flags malformed percent encoding and treats an empty spec as no targets', () => {
    // Verify: flags malformed percent encoding and treats an empty spec as no targets.
    assert.deepEqual(resolveTargetSelection('%', cams), {invalidEncoding: true, targets: [], unknown: []});
    assert.deepEqual(resolveTargetSelection('', cams), {invalidEncoding: false, targets: [], unknown: []});
  });

  it('normalizes lookup keys to lowercase slugs', () => {
    // Verify: normalizes lookup keys to lowercase slugs.
    assert.equal(normalizeLookupKey('  Front Door #1 '), 'front_door_1');
    assert.equal(normalizeLookupKey(null), '');
  });
});

describe('readJsonBody', () => {
  it('treats an empty body as an empty object and parses a JSON object', async () => {
    // Verify: treats an empty body as an empty object and parses a JSON object.
    assert.deepEqual(await readBody([]), {ok: true, body: {}});
    assert.deepEqual(await readBody(['{"duration":', '30}']), {ok: true, body: {duration: 30}});
  });

  it('requires Content-Type: application/json for non-empty POST bodies and allows empty bodies', async () => {
    // Verify: non-empty POST bodies require application/json (with optional charset), while empty bodies do not.
    assert.deepEqual(await readBody([], false, {}), {ok: true, body: {}});
    assert.deepEqual(await readBody([], false, {'content-type': 'text/plain'}), {ok: true, body: {}});
    assert.deepEqual(await readBody(['{"duration":20}'], false, {'content-type': 'APPLICATION/JSON; charset=utf-8'}), {
      ok: true,
      body: {duration: 20},
    });

    for (const headers of [
      {},
      {'content-type': ''},
      {'content-type': 'text/plain'},
      {'content-type': 'text/plain; charset=utf-8'},
      {'content-type': 'application/x-www-form-urlencoded'},
      {'content-type': 'application/json-patch+json'},
    ]) {
      const rejected = await readBody(['{"duration":20}'], false, headers);
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.statusCode, 415);
        assert.equal(rejected.errorCode, 'UNSUPPORTED_MEDIA_TYPE');
        assert.equal(rejected.error, 'Content-Type must be application/json');
      }
    }
  });

  it('rejects invalid JSON and non-object JSON with 400', async () => {
    // Verify: rejects invalid JSON and non-object JSON with 400.
    const invalid = await readBody(['{nope']);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.equal(invalid.statusCode, 400);
      assert.equal(invalid.errorCode, 'INVALID_REQUEST');
      assert.equal(invalid.error, 'Invalid JSON request body');
    }
    const array = await readBody(['[1]']);
    assert.equal(array.ok, false);
    if (!array.ok) {
      assert.equal(array.statusCode, 400);
      assert.equal(array.error, 'JSON request body must be an object');
    }
  });

  it('rejects a body over 16384 bytes with 413 and reports a read error with 400', async () => {
    // Verify: rejects a body over 16384 bytes with 413 and reports a read error with 400.
    const tooLarge = await readBody([Buffer.alloc(16385, 0x61)]);
    assert.equal(tooLarge.ok, false);
    if (!tooLarge.ok) {
      assert.equal(tooLarge.statusCode, 413);
      assert.equal(tooLarge.errorCode, 'PAYLOAD_TOO_LARGE');
    }
    const failed = await readBody([], true);
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.statusCode, 400);
      assert.equal(failed.error, 'Failed to read request body');
    }
  });

  it(
    'short-circuits oversized Content-Length or streaming chunks before end and ' + 'times out stalled bodies',
    async (t) => {
      // Verify readJsonBody resolves 413/408, calls req.pause(), and attaches a post-abort error listener.
      t.mock.timers.enable({apis: ['setTimeout']});

      let headerPaused = 0;
      const headerOversizedReq = Object.assign(new EventEmitter(), {
        headers: {'content-length': '20000'},
        pause() {
          headerPaused += 1;
        },
      });
      let headerSettled = false;
      const headerPending = readJsonBody(
        /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (headerOversizedReq))
      ).then((res) => {
        headerSettled = true;
        return res;
      });
      await Promise.resolve();
      if (!headerSettled) {
        headerOversizedReq.emit('end');
      }
      assert.equal(headerSettled, true, 'Must resolve 413 upfront from Content-Length without waiting for end');
      assert.equal(headerPaused, 1);
      const byHeader = await headerPending;
      assert.equal(byHeader.ok, false);
      if (!byHeader.ok) {
        assert.equal(byHeader.statusCode, 413);
        assert.equal(byHeader.errorCode, 'PAYLOAD_TOO_LARGE');
      }

      let streamPaused = 0;
      const streamOversizedReq = Object.assign(new EventEmitter(), {
        pause() {
          streamPaused += 1;
        },
      });
      let streamSettled = false;
      const streamPending = readJsonBody(
        /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (streamOversizedReq))
      ).then((res) => {
        streamSettled = true;
        return res;
      });
      streamOversizedReq.emit('data', Buffer.alloc(16385, 0x62));
      await Promise.resolve();
      if (!streamSettled) {
        streamOversizedReq.emit('end');
      }
      assert.equal(streamSettled, true, 'Must resolve 413 on oversized chunk without waiting for end');
      assert.equal(streamPaused, 1);
      assert.equal(streamOversizedReq.listenerCount('error'), 1);
      assert.doesNotThrow(() => streamOversizedReq.emit('error', new Error('late abort error')));
      const byChunk = await streamPending;
      if (!byChunk.ok) {
        assert.equal(byChunk.statusCode, 413);
        assert.equal(byChunk.errorCode, 'PAYLOAD_TOO_LARGE');
      }

      let stalledPaused = 0;
      const stalledReq = Object.assign(new EventEmitter(), {
        pause() {
          stalledPaused += 1;
        },
      });
      let timeoutSettled = false;
      const stalledPending = readJsonBody(
        /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (stalledReq))
      ).then((res) => {
        timeoutSettled = true;
        return res;
      });
      stalledReq.emit('data', Buffer.from('{"duration":'));
      t.mock.timers.tick(4999);
      await Promise.resolve();
      assert.equal(timeoutSettled, false);
      t.mock.timers.tick(1);
      await Promise.resolve();
      if (!timeoutSettled) {
        stalledReq.emit('end');
      }
      assert.equal(timeoutSettled, true, 'Must resolve 408 after 5000ms body read timeout');
      assert.equal(stalledPaused, 1);
      assert.equal(stalledReq.listenerCount('error'), 1);
      assert.doesNotThrow(() => stalledReq.emit('error', new Error('late timeout error')));
      const timedOut = await stalledPending;
      assert.equal(timedOut.ok, false);
      if (!timedOut.ok) {
        assert.equal(timedOut.statusCode, 408);
        assert.equal(timedOut.errorCode, 'REQUEST_TIMEOUT');
      }
    }
  );
});

describe('dispatchWakeTargets and result classification', () => {
  it('marks direct rtsp_url cameras unsupported and Eufy cameras unavailable while eufy-security-ws is down', () => {
    // Verify: marks direct rtsp_url cameras unsupported and Eufy cameras unavailable while eufy-security-ws is down.
    const direct = new Camera({serial: 'SN0000000201', name: 'direct_cam', rtsp_url: 'rtsp://127.0.0.1:8554/direct'});
    const eufy = new Camera({serial: 'SN0000000202', name: 'eufy_cam', mode: 'p2p'});
    const results = dispatchWakeTargets([eufy, direct], {
      rawDuration: null,
      reason: 'test',
      createEvent: true,
      wakeCameraExternal: () => assert.fail('must not wake while eufy-security-ws is down'),
    });
    const byCamera = Object.fromEntries(results.map((r) => [r.camera, r.status]));
    assert.deepEqual(byCamera, {direct_cam: 'unsupported', eufy_cam: 'unavailable'});
    assert.equal(
      isWakeSuccessResult({status: 'unsupported'}) ||
        isWakeSuccessResult({status: 'offline'}) ||
        isWakeSuccessResult({status: 'unavailable'}),
      false
    );
    assert.equal(isWakeSuccessResult({status: 'waking'}), true);
    assert.equal(isWakeSuccessResult({status: 'scheduled'}), true);
  });

  it('serves a wake request only when eufy-security-ws is connected and a target can be woken', () => {
    // Verify: serves a wake request only when eufy-security-ws is connected and a target can be woken.
    const direct = new Camera({serial: 'SN0000000203', name: 'direct_only', rtsp_url: 'rtsp://127.0.0.1:8554/direct'});
    const eufy = new Camera({serial: 'SN0000000204', name: 'eufy_only', mode: 'p2p'});
    assert.equal(canServeWakeRequest([eufy], true), true);
    assert.equal(canServeWakeRequest([eufy], false), false);
    assert.equal(canServeWakeRequest([direct], true), false);
  });
});

describe('http-server.js re-exports', () => {
  it('keeps exporting the target helpers that existing imports use, unchanged', () => {
    // Verify: locked tests import these names from http-server.js, so it must re-export the moved functions.
    const wakeExports = /** @type {Record<string, unknown>} */ (wakeRequestModule);
    const httpExports = /** @type {Record<string, unknown>} */ (httpServer);
    for (const name of [
      'normalizeLookupKey',
      'resolveTargetSelection',
      'resolveTargetCameras',
      'canServeWakeRequest',
    ]) {
      assert.equal(typeof wakeExports[name], 'function', name + ' must be exported by wake-request.js');
      assert.equal(httpExports[name], wakeExports[name], name + ' must be re-exported unchanged by http-server.js');
    }
  });
});

describe('handleWakeHttpRequest', () => {
  /**
   * Invokes handleWakeHttpRequest with a synthetic req/res pair tracking socket destruction.
   *
   * @param {{
   *   method?: string,
   *   path: string,
   *   body?: string,
   *   headers?: Record<string, string>,
   *   cams: Camera[],
   *   wakeCameraExternal: (cam: Camera, req: Record<string, unknown>) => Record<string, unknown>,
   *   isShuttingDown?: () => boolean,
   *   statusSources?: { isEufyReady: () => boolean } | null,
   * }} opts - Request and handler context.
   */
  async function invokeWake(opts) {
    let destroySoonCalls = 0;
    const req = Object.assign(new EventEmitter(), {
      method: opts.method || 'POST',
      headers: opts.headers || {},
      pause() {},
      socket: {
        destroySoon() {
          destroySoonCalls += 1;
        },
      },
    });
    const resEmitter = new EventEmitter();
    let statusCode = 0;
    let bodyText = '';
    const res = Object.assign(resEmitter, {
      setHeader() {},
      writeHead(/** @type {number} */ code) {
        statusCode = code;
      },
      end(/** @type {unknown} */ chunk = '') {
        if (chunk) {
          bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        }
        resEmitter.emit('finish');
      },
    });
    const pending = handleWakeHttpRequest(
      /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
      /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res)),
      {
        urlObj: new URL(BASE_URL + opts.path),
        cams: opts.cams,
        wakeCameraExternal:
          /**
           * @type {(
           *   cam: Camera,
           *   req: ReturnType<import('../../../../src/domain/camera').WakeRequest['build']>
           * ) => Record<string, unknown>}
           */ (opts.wakeCameraExternal),
        isShuttingDown: opts.isShuttingDown,
        statusSources: opts.statusSources,
      }
    );
    if (opts.method !== 'GET') {
      queueMicrotask(() => {
        if (opts.body) {
          req.emit('data', Buffer.from(opts.body, 'utf8'));
        }
        req.emit('end');
      });
    }
    await pending;
    return {statusCode, json: bodyText ? JSON.parse(bodyText) : {}, destroySoonCalls};
  }

  it('returns 503 shutdown, 400 encoding, 404 atomic, 422 direct-RTSP, 503 WS/offline, 200 OK', async () => {
    // Verify: handleWakeHttpRequest enforces shutdown (503), malformed encoding (400), partial-unknown atomicity
    // (404), all-direct-RTSP rejection (422), WS-disconnected (503), all-offline (503), and accepted wakes (200),
    // and destroys the socket after a 413 body abort.
    const directCam = new Camera({serial: 'SN0000000211', name: 'direct_http', rtsp_url: 'rtsp://127.0.0.1:8554/d'});
    const eufyCam = new Camera({serial: 'SN0000000212', name: 'eufy_http', mode: 'p2p'});
    const cams = [directCam, eufyCam];
    let wakeCalls = 0;
    let wsReady = false;
    const statusSources = Object.freeze({isEufyReady: () => wsReady});

    // 1. Shutting down -> 503
    const shuttingDown = await invokeWake({
      path: '/api/wake/eufy_http',
      cams,
      isShuttingDown: () => true,
      wakeCameraExternal: () => {
        wakeCalls += 1;
        return {status: 'waking'};
      },
    });
    assert.equal(shuttingDown.statusCode, 503);
    assert.equal(shuttingDown.json.error_code, 'BRIDGE_SHUTTING_DOWN');

    // 2. Malformed percent encoding -> 400 INVALID_TARGET_ENCODING
    const badEncoding = await invokeWake({
      path: '/api/wake/%E0%A4%A',
      cams,
      wakeCameraExternal: () => ({status: 'waking'}),
    });
    assert.equal(badEncoding.statusCode, 400);
    assert.equal(badEncoding.json.error_code, 'INVALID_TARGET_ENCODING');

    // 3. Oversized body -> 413 and req.socket.destroySoon()
    const oversized = await invokeWake({
      path: '/api/wake/eufy_http',
      cams,
      body: JSON.stringify({pad: 'x'.repeat(20_000)}),
      headers: {'content-type': 'application/json'},
      wakeCameraExternal: () => ({status: 'waking'}),
    });
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.destroySoonCalls, 1);

    // 4. Invalid wake parameter -> 400
    const badParam = await invokeWake({
      path: '/api/wake/eufy_http?duration=0',
      method: 'GET',
      cams,
      wakeCameraExternal: () => ({status: 'waking'}),
    });
    assert.equal(badParam.statusCode, 400);
    assert.equal(badParam.json.error_code, 'INVALID_REQUEST');

    // 5. Partial-unknown target -> 404 atomicity (never invokes wakeCameraExternal)
    const partialUnknown = await invokeWake({
      path: '/api/wake/eufy_http,missing',
      cams,
      wakeCameraExternal: () => {
        wakeCalls += 1;
        return {status: 'waking'};
      },
    });
    assert.equal(partialUnknown.statusCode, 404);
    assert.equal(partialUnknown.json.error_code, 'CAMERA_NOT_FOUND');
    assert.deepEqual(partialUnknown.json.unknown, ['missing']);
    assert.equal(wakeCalls, 0);

    // 6. All-direct-RTSP target -> 422 UNSUPPORTED_OPERATION
    const directOnly = await invokeWake({
      path: '/api/wake/direct_http',
      cams,
      wakeCameraExternal: () => {
        wakeCalls += 1;
        return {status: 'waking'};
      },
    });
    assert.equal(directOnly.statusCode, 422);
    assert.equal(directOnly.json.error_code, 'UNSUPPORTED_OPERATION');
    assert.equal(directOnly.json.results[0].status, 'unsupported');
    assert.equal(wakeCalls, 0);

    // 7. Eufy disconnected -> 503 EUFY_DISCONNECTED
    const wsDown = await invokeWake({
      path: '/api/wake/eufy_http',
      cams,
      statusSources,
      wakeCameraExternal: () => {
        wakeCalls += 1;
        return {status: 'waking'};
      },
    });
    assert.equal(wsDown.statusCode, 503);
    assert.equal(wsDown.json.error_code, 'EUFY_DISCONNECTED');
    assert.equal(wakeCalls, 0);

    // 8. All wakeable targets offline -> 503 CAMERA_OFFLINE
    wsReady = true;
    const allOffline = await invokeWake({
      path: '/api/wake/eufy_http',
      cams,
      statusSources,
      wakeCameraExternal: (cam) => cam.toApiWakeErrorResponse('offline', 'Camera is offline'),
    });
    assert.equal(allOffline.statusCode, 503);
    assert.equal(allOffline.json.error_code, 'CAMERA_OFFLINE');
    assert.equal(allOffline.json.results[0].status, 'offline');

    // 9. Accepted wake -> 200 OK
    const okRes = await invokeWake({
      path: '/api/wake/eufy_http',
      cams,
      statusSources,
      body: '{"duration":20,"reason":"porch","create_event":false}',
      headers: {'content-type': 'application/json'},
      wakeCameraExternal: (cam, req) => ({
        camera: cam.getName(),
        status: 'waking',
        reason: req.reason,
        create_event: req.createEvent,
      }),
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.json.ok, true);
    assert.deepEqual(okRes.json.results, [
      {camera: 'eufy_http', status: 'waking', reason: 'porch', create_event: false},
    ]);
  });

  it(
    'evaluates Eufy readiness through injected statusSources.isEufyReady ' + 'without reading global WS state',
    async () => {
      // Verify: handleWakeHttpRequest returns 503 EUFY_DISCONNECTED when statusSources.isEufyReady() is false and
      // dispatches the wake (200) when statusSources.isEufyReady() is true, even while global eufySession is down.
      const eufyCam = new Camera({serial: 'SN0000000299', name: 'eufy_port_http', mode: 'p2p'});
      let wakeCalls = 0;

      const downRes = await invokeWake({
        path: '/api/wake/eufy_port_http',
        cams: [eufyCam],
        statusSources: Object.freeze({isEufyReady: () => false}),
        wakeCameraExternal: () => {
          wakeCalls += 1;
          return {camera: 'eufy_port_http', status: 'waking'};
        },
      });
      assert.equal(downRes.statusCode, 503);
      assert.equal(downRes.json.ok, false);
      assert.equal(downRes.json.error_code, 'EUFY_DISCONNECTED');
      assert.equal(wakeCalls, 0);

      const upRes = await invokeWake({
        path: '/api/wake/eufy_port_http',
        cams: [eufyCam],
        statusSources: Object.freeze({isEufyReady: () => true}),
        wakeCameraExternal: (cam, req) => {
          wakeCalls += 1;
          return {camera: cam.getName(), status: 'waking', reason: req.reason};
        },
      });
      assert.equal(upRes.statusCode, 200);
      assert.equal(upRes.json.ok, true);
      assert.equal(wakeCalls, 1);
      assert.deepEqual(upRes.json.results, [{camera: 'eufy_port_http', status: 'waking', reason: 'external api wake'}]);
    }
  );
});
