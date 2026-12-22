// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for POST /api/ptz/:camera JSON REST endpoint: discrete/velocity moves, stop, preset recall/save/delete,
 * calibrate, home, and structured 400/404/422/503 error responses (src/api/routes/ptz.js).
 */
'use strict';

const {PassThrough} = require('node:stream');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {extractPtzCameraToken, handlePtzHttpRequest} = require('../../../../src/api/routes/ptz');

/**
 * Invokes `handlePtzHttpRequest` using in-memory `PassThrough` streams (zero TCP sockets).
 *
 * @param {{
 *   pathname: string,
 *   body: Record<string, unknown>,
 *   cams: Camera[],
 *   ptzHandlers?: import('../../../../src/api/routes/ptz').HttpPtzHandlers|null,
 * }} spec - Invocation parameters.
 * @returns {Promise<{ status: number, json: Record<string, unknown> }>}
 */
async function invokePtzRest(spec) {
  const req = Object.assign(new PassThrough(), {
    method: 'POST',
    url: spec.pathname,
    headers: {'content-type': 'application/json'},
  });
  let status = 0;
  let raw = '';
  const done = new Promise((resolve) => {
    const res = {
      setHeader() {},
      writeHead(/** @type {number} */ code) {
        status = code;
      },
      end(/** @type {unknown} */ chunk = '') {
        raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        resolve(null);
      },
    };
    void handlePtzHttpRequest(
      /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
      /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res)),
      {
        urlObj: new URL('http://192.0.2.10:8080' + spec.pathname),
        cams: spec.cams,
        now: () => 1_700_000_000_000,
        ptzHandlers: spec.ptzHandlers ?? null,
        isShuttingDown: () => false,
      }
    );
  });
  req.end(JSON.stringify(spec.body));
  await done;
  return {status, json: /** @type {Record<string, unknown>} */ (JSON.parse(raw))};
}

describe('REST PTZ Route Handler (src/api/routes/ptz.js)', () => {
  it('extracts :camera tokens and dispatches move, stop, preset, save/delete, calibrate, and home', async () => {
    assert.equal(extractPtzCameraToken('/api/ptz/patio_cam'), 'patio_cam');
    assert.equal(extractPtzCameraToken('/api/ptz/patio/extra'), '');
    assert.equal(extractPtzCameraToken('/api/ptz/'), '');
    assert.equal(extractPtzCameraToken('/api/wake/patio'), '');

    const cam = new Camera({
      serial: 'SN0000003101',
      name: 'patio_ptz',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, home_preset: 1},
    });
    /** @type {string[]} */
    const logCalls = [];
    /** @type {import('../../../../src/api/routes/ptz').HttpPtzHandlers} */
    const ptzHandlers = {
      startContinuousMove: async (_c, vel) => {
        logCalls.push('cont:' + vel.pan + ':' + vel.tilt);
        return {ok: true, code: 'WAKING_QUEUED', queued: true};
      },
      stopMove: () => {
        logCalls.push('stop');
        return {ok: true, code: 'OK'};
      },
      moveStep: async (_c, dir) => {
        logCalls.push('move:' + dir);
        return {ok: true, code: 'OK'};
      },
      moveRelative: async () => ({ok: true, code: 'OK'}),
      gotoPreset: async (_c, token) => {
        logCalls.push('preset:' + token);
        return {ok: true, code: 'OK'};
      },
      savePreset: async (_c, spec) => {
        logCalls.push('save:' + (spec?.token || '') + ':' + (spec?.name || ''));
        return {ok: true, code: 'OK', preset: Object.freeze({token: '2', name: 'Gate'})};
      },
      deletePreset: async (_c, token) => {
        logCalls.push('del:' + token);
        return {ok: true, code: 'OK'};
      },
      calibrate: async () => {
        logCalls.push('cal');
        return {ok: false, code: 'PTZ_NOT_SUPPORTED', detail: 'unsupported'};
      },
      gotoHome: async () => {
        logCalls.push('home');
        return {ok: false, code: 'EUFY_DISCONNECTED', detail: 'offline'};
      },
      setHomePosition: async () => ({ok: true, code: 'OK'}),
    };

    const notFound = await invokePtzRest({
      pathname: '/api/ptz/unknown_cam',
      body: {action: 'stop'},
      cams: [cam],
      ptzHandlers,
    });
    assert.equal(notFound.status, 404);

    const stepRes = await invokePtzRest({
      pathname: '/api/ptz/patio_ptz',
      body: {action: 'move', direction: 'left'},
      cams: [cam],
      ptzHandlers,
    });
    assert.equal(stepRes.status, 200);
    assert.equal(stepRes.json.status, 'ok');

    const contRes = await invokePtzRest({
      pathname: '/api/ptz/patio_ptz',
      body: {action: 'move', pan: 0.5, tilt: -0.5},
      cams: [cam],
      ptzHandlers,
    });
    assert.equal(contRes.status, 200);
    assert.equal(contRes.json.status, 'waking_queued');

    assert.equal(
      (await invokePtzRest({pathname: '/api/ptz/patio_ptz', body: {action: 'stop'}, cams: [cam], ptzHandlers})).status,
      200
    );
    assert.equal(
      (
        await invokePtzRest({
          pathname: '/api/ptz/patio_ptz',
          body: {action: 'preset', preset: 2},
          cams: [cam],
          ptzHandlers,
        })
      ).status,
      200
    );
    const savedRes = await invokePtzRest({
      pathname: '/api/ptz/patio_ptz',
      body: {action: 'save_preset', preset: '2', name: 'Gate'},
      cams: [cam],
      ptzHandlers,
    });
    assert.equal(savedRes.status, 200);
    assert.deepEqual(savedRes.json.preset, {token: '2', name: 'Gate'});

    assert.equal(
      (
        await invokePtzRest({
          pathname: '/api/ptz/patio_ptz',
          body: {action: 'delete_preset', preset: '2'},
          cams: [cam],
          ptzHandlers,
        })
      ).status,
      200
    );
    assert.equal(
      (await invokePtzRest({pathname: '/api/ptz/patio_ptz', body: {action: 'calibrate'}, cams: [cam], ptzHandlers}))
        .status,
      422
    );
    const homeRes = await invokePtzRest({
      pathname: '/api/ptz/patio_ptz',
      body: {action: 'home'},
      cams: [cam],
      ptzHandlers,
    });
    assert.equal(homeRes.status, 503);
    assert.equal(homeRes.json.error_code, 'EUFY_DISCONNECTED');
    assert.equal(
      (await invokePtzRest({pathname: '/api/ptz/patio_ptz', body: {action: 'unknown'}, cams: [cam], ptzHandlers}))
        .status,
      400
    );

    assert.deepEqual(logCalls, [
      'move:left',
      'cont:0.5:-0.5',
      'stop',
      'preset:2',
      'save:2:Gate',
      'del:2',
      'cal',
      'home',
    ]);
  });
});
