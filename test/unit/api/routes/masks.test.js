// Verify: /api/masks/:camera/* snapshot JPEG, immediate probe, and timed debug-overlay HTTP route handlers
// in src/api/routes/masks.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for /api/masks/:camera/* route handlers (src/api/routes/masks.js).
 */
'use strict';

const {afterEach, mock, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {PassThrough} = require('node:stream');

require('../../../helpers/test-env');
const {createFakeFfmpegProcess, finishFakeFfmpegProcess} = require('../../../helpers/media-mocks');
const {installDefaultFetchStub} = require('../../../helpers/service-mocks');
const {FRAME, resolveCameraConfig} = require('../../../../src/infra/config');
const {Camera} = require('../../../../src/domain/camera');
const {PrivacyMaskTracker} = require('../../../../src/detection/tracker');
const {createHttpRequestHandler} = require('../../../../src/api/http-server');

installDefaultFetchStub();

afterEach(() => {
  mock.timers.reset();
});

describe('Privacy Mask HTTP Route Handlers (src/api/routes/masks.js)', () => {
  it('serves clean rate-limited/deduped JPEGs on GET /api/masks/:camera/snapshot.jpg and handles errors', async (t) => {
    // Verify: GET /api/masks/:camera/snapshot.jpg encodes clean lastFrame (deduping concurrent calls and
    // rate-limiting rapid repeats), returns 404 on unknown camera, 400 on bad encoding, and 503 when unavailable.
    const cleanFrame = Buffer.alloc(FRAME, 0x3a);
    const camWithFrame = new Camera(
      {name: 'nursery_cam', title: 'Nursery Cam', mode: 'rtsp', rtsp_url: 'rtsp://192.0.2.20/live0'},
      {frame: cleanFrame, lastSeen: '10:00'}
    );
    const camNoFrame = new Camera({
      name: 'empty_cam',
      title: 'Empty Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.21/live0',
    });

    let clockMs = 50000;
    let shuttingDown = false;
    let encodeCalls = 0;
    /** @type {Array<{ resolve: (buf: Buffer|null) => void, frameCopy: Uint8Array }>} */
    const pendingEncodes = [];
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    const handler = createHttpRequestHandler([camWithFrame, camNoFrame], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => shuttingDown,
      now: () => clockMs,
      encodeSnapshotJpeg: (frameCopy) => {
        encodeCalls += 1;
        return new Promise((resolve) => {
          pendingEncodes.push({resolve, frameCopy});
        });
      },
    });

    const invokeBuf = (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      const done = new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            headers[String(k).toLowerCase()] = String(v);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              headers[String(k).toLowerCase()] = String(v);
            }
          },
          end(/** @type {unknown} */ chunk) {
            if (chunk) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            resolve({status, headers, body: Buffer.concat(chunks)});
          },
        };
        void handler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
      });
      req.end();
      return done;
    };

    const notFound = await invokeBuf('GET', '/api/masks/missing_cam/snapshot.jpg');
    assert.equal(notFound.status, 404);
    assert.equal(JSON.parse(notFound.body.toString('utf8')).error_code, 'CAMERA_NOT_FOUND');

    const badUri = await invokeBuf('GET', '/api/masks/%E0%A4%A/snapshot.jpg');
    assert.equal(badUri.status, 400);
    assert.equal(JSON.parse(badUri.body.toString('utf8')).error_code, 'INVALID_TARGET_ENCODING');

    const noFrame = await invokeBuf('GET', '/api/masks/empty_cam/snapshot.jpg');
    assert.equal(noFrame.status, 503);
    assert.equal(JSON.parse(noFrame.body.toString('utf8')).error_code, 'SNAPSHOT_UNAVAILABLE');

    const headOk = await invokeBuf('HEAD', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(headOk.status, 200);
    assert.equal(headOk.headers['content-type'], 'image/jpeg');
    assert.equal(headOk.body.length, 0);
    assert.equal(encodeCalls, 0);

    const p1 = invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    const p2 = invokeBuf('GET', '/api/masks/Nursery%20Cam/snapshot.jpg');
    await new Promise((r) => setImmediate(r));
    assert.equal(encodeCalls, 1);
    assert.equal(pendingEncodes.length, 1);
    assert.notEqual(pendingEncodes[0].frameCopy, cleanFrame, 'Encoder must receive an isolated copy of lastFrame');
    assert.equal(pendingEncodes[0].frameCopy[0], 0x3a);
    pendingEncodes.shift()?.resolve(fakeJpeg);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.headers['content-type'], 'image/jpeg');
    assert.equal(r1.headers['cache-control'], 'no-store');
    assert.deepEqual(r1.body, fakeJpeg);
    assert.deepEqual(r2.body, fakeJpeg);

    clockMs += 500;
    const rCached = await invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(rCached.status, 200);
    assert.deepEqual(rCached.body, fakeJpeg);
    assert.equal(encodeCalls, 1);

    clockMs += 2000;
    const pFail = invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    await new Promise((r) => setImmediate(r));
    assert.equal(encodeCalls, 2);
    pendingEncodes.shift()?.resolve(null);
    const rFail = await pFail;
    assert.equal(rFail.status, 503);
    assert.equal(JSON.parse(rFail.body.toString('utf8')).error_code, 'SNAPSHOT_UNAVAILABLE');

    shuttingDown = true;
    const rDown = await invokeBuf('GET', '/api/masks/nursery_cam/snapshot.jpg');
    assert.equal(rDown.status, 503);
    assert.equal(JSON.parse(rDown.body.toString('utf8')).error_code, 'BRIDGE_SHUTTING_DOWN');

    const httpServerExports = require('../../../../src/api/http-server');
    assert.equal('encodeCleanFrameToJpeg' in httpServerExports, false);
    /** @type {string[]} */
    let capturedArgs = [];
    const fakeProc = createFakeFfmpegProcess();
    t.mock.method(childProcess, 'spawn', (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      capturedArgs = [...args];
      setImmediate(() => {
        finishFakeFfmpegProcess(fakeProc, {status: 0, stdout: fakeJpeg});
      });
      return fakeProc;
    });
    const defaultHandler = createHttpRequestHandler([camWithFrame], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      now: () => clockMs,
    });
    const defaultReq = Object.assign(new PassThrough(), {
      method: 'GET',
      url: '/api/masks/nursery_cam/snapshot.jpg',
      headers: {},
    });
    const defaultRes = await new Promise((resolve) => {
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      const res = {
        setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
          headers[String(k).toLowerCase()] = String(v);
        },
        writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
          status = code;
          for (const [k, v] of Object.entries(hdrs)) {
            headers[String(k).toLowerCase()] = String(v);
          }
        },
        end(/** @type {unknown} */ chunk) {
          if (chunk) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
          resolve({status, headers, body: Buffer.concat(chunks)});
        },
      };
      void defaultHandler(
        /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (defaultReq)),
        /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
      );
      defaultReq.end();
    });
    assert.equal(defaultRes.status, 200);
    assert.deepEqual(defaultRes.body, fakeJpeg);
    assert.ok(capturedArgs.includes('-f') && capturedArgs.includes('mjpeg') && capturedArgs.includes('pipe:1'));
    assert.ok(capturedArgs.includes('-threads') && capturedArgs.includes('1'));
  });

  it('handles POST /api/masks/:camera/probe and POST /api/masks/:camera/debug with full validation', async () => {
    // Verify: POST /api/masks/:camera/probe triggers injected or tracker probe (404 unknown, 422 unmasked,
    // 413 oversized, 503 missing frame), and POST /api/masks/:camera/debug validates mode/ttl_secs (default 600),
    // updates setDebugOverlayOverride, and invokes the sleeping-card re-render hook.
    const cleanFrame = Buffer.alloc(FRAME, 0x44);
    const maskedCfg = {
      name: 'nursery_cam',
      title: 'Nursery Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.20/live0',
      privacy_masks: [
        {
          id: 'living_tv',
          target: 'region',
          approx_box: [0.5, 0.15, 0.3, 0.3],
          cover: 'frost',
        },
      ],
    };
    const maskedCam = new Camera(maskedCfg, {
      frame: cleanFrame,
      lastSeen: '10:00',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(maskedCfg)),
    });
    const unmaskedCam = new Camera({
      name: 'porch_cam',
      title: 'Porch Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.22/live0',
    });

    let clockMs = 100000;
    let shuttingDown = false;
    /** @type {Camera[]} */
    const probeTargets = [];
    /** @type {Camera[]} */
    const rerenderedCams = [];

    const createInvoker = (/** @type {ReturnType<typeof createHttpRequestHandler>} */ handler) => {
      /**
       * @param {string} method - HTTP method.
       * @param {string} url - Request path.
       * @param {string} [bodyText=''] - Raw body text.
       * @param {Record<string, string>} [reqHeaders={}] - Request headers.
       */
      return async (method, url, bodyText = '', reqHeaders = {}) => {
        const req = Object.assign(new PassThrough(), {method, url, headers: reqHeaders});
        /** @type {Record<string, string>} */
        const headers = {};
        let status = 0;
        let body = '';
        const done = new Promise((resolve) => {
          const res = {
            setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
              headers[String(k).toLowerCase()] = String(v);
            },
            writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
              status = code;
              for (const [k, v] of Object.entries(hdrs)) {
                headers[String(k).toLowerCase()] = String(v);
              }
            },
            end(/** @type {unknown} */ chunk = '') {
              body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              resolve(null);
            },
          };
          void handler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        });
        req.end(bodyText);
        await done;
        return {status, headers, body};
      };
    };

    const invoke = createInvoker(
      createHttpRequestHandler([maskedCam, unmaskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => shuttingDown,
        now: () => clockMs,
        probeCameraMasks: async (cam) => {
          probeTargets.push(cam);
          return {applied: true, boxesChanged: true, stale: false};
        },
        rerenderSleepingCards: (cam) => {
          rerenderedCams.push(cam);
        },
      })
    );

    assert.equal((await invoke('POST', '/api/masks/unknown_cam/probe')).status, 404);
    assert.equal((await invoke('POST', '/api/masks/%E0%A4%A/probe')).status, 400);
    const unmaskedProbe = await invoke('POST', '/api/masks/porch_cam/probe');
    assert.equal(unmaskedProbe.status, 422);
    assert.equal(JSON.parse(unmaskedProbe.body).error_code, 'UNSUPPORTED_OPERATION');

    const hugeBody = JSON.stringify({pad: 'x'.repeat(20000)});
    const probeTooLarge = await invoke('POST', '/api/masks/nursery_cam/probe', hugeBody, {
      'content-type': 'application/json',
    });
    assert.equal(probeTooLarge.status, 413);

    const probeOk = await invoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(probeOk.status, 200);
    const probeJson = JSON.parse(probeOk.body);
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.camera, 'nursery_cam');
    assert.equal(probeJson.applied, true);
    assert.equal(probeJson.boxes_changed, true);
    assert.equal(probeJson.stale, false);
    assert.equal('error' in probeJson, false);
    assert.equal('top_scores' in probeJson, false);
    assert.equal(probeTargets.length, 1);
    assert.equal(probeTargets[0], maskedCam);

    const diagInvoke = createInvoker(
      createHttpRequestHandler([maskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => false,
        now: () => clockMs,
        probeCameraMasks: async () => ({
          applied: false,
          boxesChanged: false,
          stale: false,
          error: 'onnx timeout',
          topScores: {tv: 0.31},
        }),
      })
    );
    const diagProbe = await diagInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(diagProbe.status, 200);
    const diagJson = JSON.parse(diagProbe.body);
    assert.equal(diagJson.error, 'onnx timeout');
    assert.deepEqual(diagJson.top_scores, {tv: 0.31});

    const jsonHeaders = {'content-type': 'application/json'};
    assert.equal((await invoke('POST', '/api/masks/unknown_cam/debug', '{"mode":"outline"}', jsonHeaders)).status, 404);
    assert.equal((await invoke('POST', '/api/masks/porch_cam/debug', '{"mode":"outline"}', jsonHeaders)).status, 422);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{}', jsonHeaders)).status, 400);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"bogus"}', jsonHeaders)).status, 400);
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":-5}', jsonHeaders)).status,
      400
    );
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":true}', jsonHeaders)).status,
      400
    );
    assert.equal(
      (await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline","ttl_secs":999999}', jsonHeaders))
        .status,
      400
    );
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', hugeBody, jsonHeaders)).status, 413);

    const debugOutline = await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"outline"}', jsonHeaders);
    assert.equal(debugOutline.status, 200);
    const debugOutlineJson = JSON.parse(debugOutline.body);
    assert.equal(debugOutlineJson.ok, true);
    assert.equal(debugOutlineJson.camera, 'nursery_cam');
    assert.equal(debugOutlineJson.mode, 'outline');
    assert.equal(debugOutlineJson.ttl_secs, 600);
    assert.equal(debugOutlineJson.expires_at, clockMs + 600000);
    const tracker = maskedCam.getPrivacyMasks();
    assert.ok(tracker);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 599999), 'outline');
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 600000), 'off');
    assert.equal(rerenderedCams.length, 1);
    assert.equal(rerenderedCams[0], maskedCam);

    const debugGrid = await invoke(
      'POST',
      '/api/masks/nursery_cam/debug',
      '{"mode":"grid","ttl_secs":120}',
      jsonHeaders
    );
    assert.equal(debugGrid.status, 200);
    assert.equal(JSON.parse(debugGrid.body).expires_at, clockMs + 120000);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs + 119999), 'grid');
    assert.equal(rerenderedCams.length, 2);

    const debugOff = await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"off"}', jsonHeaders);
    assert.equal(debugOff.status, 200);
    const debugOffJson = JSON.parse(debugOff.body);
    assert.equal(debugOffJson.mode, 'off');
    assert.equal(debugOffJson.ttl_secs, 0);
    assert.equal(debugOffJson.expires_at, null);
    assert.equal(tracker.getEffectiveDebugOverlay(clockMs), 'off');
    assert.equal(rerenderedCams.length, 3);

    const fallbackInvoke = createInvoker(
      createHttpRequestHandler([maskedCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => false,
        now: () => clockMs,
      })
    );
    const fallbackProbe = await fallbackInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(fallbackProbe.status, 200);
    assert.equal(JSON.parse(fallbackProbe.body).applied, true);

    maskedCam.getFrames().setLastFrame(null);
    const fallbackNoFrame = await fallbackInvoke('POST', '/api/masks/nursery_cam/probe');
    assert.equal(fallbackNoFrame.status, 503);
    assert.equal(JSON.parse(fallbackNoFrame.body).error_code, 'SNAPSHOT_UNAVAILABLE');

    shuttingDown = true;
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/probe')).status, 503);
    assert.equal((await invoke('POST', '/api/masks/nursery_cam/debug', '{"mode":"full"}', jsonHeaders)).status, 503);

    let manualLocateCalls = 0;
    const eventOnlyCfg = {
      name: 'event_probe_cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://127.0.0.1:8554/event_probe_cam',
      mask_tracking: {probe_interval_secs: 0, settle_secs: 2},
      privacy_masks: [{id: 'living_tv', target: 'tv', detector: 'onnx', approx_box: [0.5, 0.2, 0.3, 0.25]}],
    };
    const eventOnlyCam = new Camera(eventOnlyCfg, {
      frame: Buffer.alloc(1280 * 720 * 1.5, 0x40),
      lastSeen: '',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(eventOnlyCfg), {
        locators: {
          get: (name) =>
            name === 'onnx'
              ? {
                  name: 'onnx',
                  async locate() {
                    manualLocateCalls += 1;
                    return Object.freeze({
                      detector: 'onnx',
                      ok: true,
                      durationMs: 2,
                      detections: Object.freeze([
                        {target: 'tv', box: /** @type {const} */ ([0.5, 0.2, 0.3, 0.25]), score: 0.91},
                      ]),
                    });
                  },
                }
              : undefined,
        },
      }),
    });
    const eventOnlyInvoke = createInvoker(
      createHttpRequestHandler([eventOnlyCam], {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => false,
        now: () => clockMs,
      })
    );
    const eventOnlyProbe = await eventOnlyInvoke('POST', '/api/masks/event_probe_cam/probe');
    assert.equal(eventOnlyProbe.status, 200);
    assert.equal(JSON.parse(eventOnlyProbe.body).applied, true);
    assert.equal(manualLocateCalls, 1);
  });

  it('catches encode rejection, handles probe ok=false, query fallback, and socket close', async () => {
    // Verify: handleMaskSnapshotRequest catches encode rejections and clears inFlight, handleMaskProbeRequest
    // handles probeResult.ok === false (default and custom), parseMaskDebugParams falls back to query params and
    // rejects empty/object ttl_secs, and respondMaskBodyError destroys the socket on closeConnection (413).
    const {EventEmitter} = require('node:events');
    const cleanFrame = Buffer.alloc(FRAME, 0x55);
    const maskedCfg = {
      name: 'edge_mask_cam',
      title: 'Edge Mask Cam',
      mode: 'rtsp',
      rtsp_url: 'rtsp://192.0.2.30/live0',
      privacy_masks: [{id: 'tv', target: 'region', approx_box: [0.2, 0.2, 0.2, 0.2], cover: 'black'}],
    };
    const cam = new Camera(maskedCfg, {
      frame: cleanFrame,
      lastSeen: '10:00',
      privacyMasks: new PrivacyMaskTracker(resolveCameraConfig(maskedCfg)),
    });

    /**
     * Invokes handler with EventEmitter req/res supporting res.once('finish') and req.socket.destroySoon().
     *
     * @param {ReturnType<typeof createHttpRequestHandler>} handler - Request listener.
     * @param {string} method - HTTP method.
     * @param {string} url - Request URL.
     * @param {string} [bodyText=''] - Raw body text.
     * @param {Record<string, string>} [reqHeaders={}] - Request headers.
     */
    const invokeWithSocket = async (handler, method, url, bodyText = '', reqHeaders = {}) => {
      let destroySoonCalls = 0;
      const req = Object.assign(new EventEmitter(), {
        method,
        url,
        headers: reqHeaders,
        pause() {},
        socket: {
          destroySoon() {
            destroySoonCalls += 1;
          },
        },
      });
      const resEmitter = new EventEmitter();
      let status = 0;
      let bodyChunks = /** @type {Buffer[]} */ ([]);
      let contentType = '';
      const done = new Promise((resolve) => {
        const res = Object.assign(resEmitter, {
          setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
            if (String(k).toLowerCase() === 'content-type') {
              contentType = String(v);
            }
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
            status = code;
            for (const [k, v] of Object.entries(hdrs)) {
              if (String(k).toLowerCase() === 'content-type') {
                contentType = String(v);
              }
            }
          },
          end(/** @type {unknown} */ chunk = '') {
            if (chunk) {
              bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            resEmitter.emit('finish');
            resolve(null);
          },
        });
        const pending = Promise.resolve(
          handler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          )
        );
        queueMicrotask(() => {
          if (bodyText) {
            req.emit('data', Buffer.from(bodyText, 'utf8'));
          }
          req.emit('end');
        });
        void pending;
      });
      await done;
      const bodyBuf = Buffer.concat(bodyChunks);
      const isJson = contentType.includes('application/json') && bodyBuf.length > 0;
      return {status, json: isJson ? JSON.parse(bodyBuf.toString('utf8')) : {}, destroySoonCalls};
    };

    // 1. Snapshot encode rejection is caught, returns 503 SNAPSHOT_UNAVAILABLE, and clears inFlight for retries.
    let encodeAttempts = 0;
    const snapHandler = createHttpRequestHandler([cam], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      now: () => 200_000,
      encodeSnapshotJpeg: async () => {
        encodeAttempts += 1;
        if (encodeAttempts === 1) {
          throw new Error('ffmpeg crashed');
        }
        return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      },
    });
    const rejectedSnap = await invokeWithSocket(snapHandler, 'GET', '/api/masks/edge_mask_cam/snapshot.jpg');
    assert.equal(rejectedSnap.status, 503);
    assert.equal(rejectedSnap.json.error_code, 'SNAPSHOT_UNAVAILABLE');
    const retrySnap = await invokeWithSocket(snapHandler, 'GET', '/api/masks/edge_mask_cam/snapshot.jpg');
    assert.equal(retrySnap.status, 200);
    assert.equal(encodeAttempts, 2);

    // 2. handleMaskProbeRequest returns error payload when probeResult.ok === false (default and custom).
    /** @type {Record<string, unknown>} */
    let nextProbeResult = {ok: false};
    const probeHandler = createHttpRequestHandler([cam], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      now: () => 200_000,
      probeCameraMasks: async () => nextProbeResult,
    });
    const defaultFail = await invokeWithSocket(probeHandler, 'POST', '/api/masks/edge_mask_cam/probe');
    assert.equal(defaultFail.status, 503);
    assert.deepEqual(defaultFail.json, {
      ok: false,
      error_code: 'SNAPSHOT_UNAVAILABLE',
      error: 'Mask probe unavailable',
    });

    nextProbeResult = {ok: false, statusCode: 429, errorCode: 'PROBE_BUSY', error: 'Probe already running'};
    const customFail = await invokeWithSocket(probeHandler, 'POST', '/api/masks/edge_mask_cam/probe');
    assert.equal(customFail.status, 429);
    assert.deepEqual(customFail.json, {
      ok: false,
      error_code: 'PROBE_BUSY',
      error: 'Probe already running',
    });

    // 3. parseMaskDebugParams query-string fallback and empty-string / object ttl_secs rejection.
    const queryDebug = await invokeWithSocket(
      probeHandler,
      'POST',
      '/api/masks/edge_mask_cam/debug?mode=grid&ttl_secs=90'
    );
    assert.equal(queryDebug.status, 200);
    assert.equal(queryDebug.json.mode, 'grid');
    assert.equal(queryDebug.json.ttl_secs, 90);
    assert.equal(queryDebug.json.expires_at, 290_000);

    const jsonHeaders = {'content-type': 'application/json'};
    for (const badBody of [
      '{"mode":"outline","ttl_secs":""}',
      '{"mode":"outline","ttl_secs":"   "}',
      '{"mode":"outline","ttl_secs":{}}',
      '{"mode":"outline","ttl_secs":[]}',
    ]) {
      const badRes = await invokeWithSocket(
        probeHandler,
        'POST',
        '/api/masks/edge_mask_cam/debug',
        badBody,
        jsonHeaders
      );
      assert.equal(badRes.status, 400);
      assert.equal(badRes.json.error_code, 'INVALID_REQUEST');
      assert.equal(badRes.destroySoonCalls, 0);
    }

    // 4. respondMaskBodyError calls req.socket.destroySoon() on closeConnection (413 oversized body).
    const hugeBody = JSON.stringify({pad: 'x'.repeat(20_000)});
    const oversized = await invokeWithSocket(
      probeHandler,
      'POST',
      '/api/masks/edge_mask_cam/debug',
      hugeBody,
      jsonHeaders
    );
    assert.equal(oversized.status, 413);
    assert.equal(oversized.destroySoonCalls, 1);

    const invalidJson = await invokeWithSocket(
      probeHandler,
      'POST',
      '/api/masks/edge_mask_cam/debug',
      '{bad',
      jsonHeaders
    );
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.destroySoonCalls, 0);

    // 5. handleMaskProbeRequest forwards injected statusSources and debug/probe reject bad URI / blank tokens.
    /** @type {string[]} */
    const queriedMaskSyncCams = [];
    const statusSourcesHandler = createHttpRequestHandler([cam], {
      wakeCameraExternal: () => ({}),
      isShuttingDown: () => false,
      now: () => 200_000,
      probeCameraMasks: async () => ({applied: true, boxesChanged: false, stale: false}),
      getStatusSources: () => ({
        isEufyReady: () => false,
        isEufyTelemetryLoaded: () => false,
        isFrigateConnected: () => true,
        getCameraPrivacyMaskSyncSummary: (camName) => {
          queriedMaskSyncCams.push(camName);
          return Object.freeze({connected: true, motionCount: 1, objectsCount: 0, lastPushAt: 199_000});
        },
        isGo2rtcConnected: () => true,
      }),
    });
    const probeWithSources = await invokeWithSocket(statusSourcesHandler, 'POST', '/api/masks/edge_mask_cam/probe');
    assert.equal(probeWithSources.status, 200);
    assert.deepEqual(queriedMaskSyncCams, ['edge_mask_cam']);

    const badDebugUri = await invokeWithSocket(
      statusSourcesHandler,
      'POST',
      '/api/masks/%E0%A4%A/debug',
      '{"mode":"outline"}',
      jsonHeaders
    );
    assert.equal(badDebugUri.status, 400);
    assert.equal(badDebugUri.json.error_code, 'INVALID_TARGET_ENCODING');

    const blankTokenProbe = await invokeWithSocket(statusSourcesHandler, 'POST', '/api/masks/%20%20/probe');
    assert.equal(blankTokenProbe.status, 404);
    assert.equal(blankTokenProbe.json.error_code, 'CAMERA_NOT_FOUND');
  });
});
