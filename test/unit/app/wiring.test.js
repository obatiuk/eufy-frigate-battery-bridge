// Verify: Static composition-root dependency wiring across session, HTTP API, detection, and adapters
// in src/app/wiring.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for static dependency wiring (src/app/wiring.js).
 */
'use strict';

const http = require('node:http');
const {PassThrough} = require('node:stream');
const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {withModuleStubs} = require('../../helpers/fresh-modules');
const {FRAME, resolveCameraConfig} = require('../../../src/infra/config');
const {resetUpstreamHealthHooks, syncServiceHealthFlags} = require('../../../src/infra/upstream-health');
const {Camera} = require('../../../src/domain/camera');
const {resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {resetFrigateMasksHooks} = require('../../../src/adapters/frigate/masks');
const {resetGo2rtcViewerHooks} = require('../../../src/adapters/go2rtc/viewers');
const {EufyWsPlatform, resetEufyWsSession} = require('../../../src/adapters/eufy/eufy-ws');
const {EufySdkPlatform} = require('../../../src/adapters/eufy/eufy-sdk');
const {
  getCams,
  isShuttingDown,
  getOfflineStopCallback,
  getOnlineResumeCallback,
} = require('../../../src/adapters/eufy/eufy-ws/ws-transport');
const {HaWebhookNotifier} = require('../../../src/adapters/notifier/ha-webhook');
const {PrivacyMaskTracker} = require('../../../src/detection/tracker');
const {setDecoderStopHandler, setRtspDropHandler} = require('../../../src/media/decoder');
const {configureEncoderHooks} = require('../../../src/media/encoder');
const {
  getPlatform,
  getStreamControl,
  getRtspControl,
  getRecordingSource,
  getTelemetryControl,
  getPtzControl,
  getMedia,
  getFrigate,
  resetOrchestratorContext,
} = require('../../../src/session/context');
const {startHttpServer, stopHttpServer} = require('../../../src/api/http-server');
const {wireServices} = require('../../../src/app/wiring');

const NOOP = () => {};

afterEach(() => {
  resetOrchestratorContext();
  resetFrigateClientHooks();
  resetFrigateMasksHooks();
  resetGo2rtcViewerHooks();
  resetEufyWsSession();
  resetUpstreamHealthHooks();
  setDecoderStopHandler(null);
  setRtspDropHandler(null);
  configureEncoderHooks({onEncoderDrop: null, isShuttingDown: () => false});
});

describe('App Static Dependency Wiring (src/app/wiring.js)', () => {
  it('sets eufyPlatform and all vendor roles to null on all-direct-RTSP setups', () => {
    // Verify: direct-RTSP-only configurations construct eufyPlatform = null and pass null for every vendor role.
    const directCam = new Camera({name: 'wire_direct', rtsp_url: 'rtsp://127.0.0.1:8554/wire_direct'});
    const wired = wireServices([directCam], new Map(), {
      isShuttingDown: () => false,
      haWebhookUrl: '',
    });

    assert.equal(wired.eufyPlatform, null);
    assert.equal(wired.notifier, null);
    assert.equal(wired.detection, null);
    assert.equal(getPlatform(), null);
    assert.equal(getStreamControl(), null);
    assert.equal(getRtspControl(), null);
    assert.equal(getRecordingSource(), null);
    assert.equal(getTelemetryControl(), null);
    assert.equal(getPtzControl(), null);
    assert.equal(typeof getMedia().onVideo, 'function');
    assert.equal(typeof getMedia().onAudio, 'function');
    assert.equal(typeof getMedia().flushDecoderInput, 'function');
    assert.equal(typeof getFrigate().frigateEvent, 'function');
    assert.equal(typeof getFrigate().isFrigateCameraIdle, 'function');
    assert.equal(typeof getFrigate().checkPeriodicMaskSync, 'function');
  });

  it('constructs EufyWsPlatform and HaWebhookNotifier statically when Eufy WS and webhook are configured', () => {
    // Verify: wiring creates EufyWsPlatform when any camera uses Eufy WS and HaWebhookNotifier when URL is non-empty,
    // and registers upstream-health and Eufy client hooks from sessionManager.eufyHooks.
    let shuttingDown = false;
    const eufyCam = new Camera(
      {serial: 'T8161T9900000001', name: 'wire_eufy', mode: 'p2p'},
      {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'}
    );
    const wired = wireServices([eufyCam], new Map([[eufyCam.getSerial(), eufyCam]]), {
      isShuttingDown: () => shuttingDown,
      haWebhookUrl: 'http://127.0.0.1:8123/api/webhook/test',
    });

    assert.equal(wired.eufyPlatform instanceof EufyWsPlatform, true);
    assert.equal(wired.notifier instanceof HaWebhookNotifier, true);
    assert.equal(getPlatform(), wired.eufyPlatform);
    assert.equal(getStreamControl(), wired.eufyPlatform);
    assert.equal(getRtspControl(), wired.eufyPlatform);
    assert.equal(getRecordingSource(), wired.eufyPlatform);
    assert.equal(getTelemetryControl(), wired.eufyPlatform);
    assert.equal(getPtzControl(), wired.eufyPlatform);

    // configureEufyClientHooks(sessionManager.eufyHooks) is active
    assert.deepEqual(getCams(), [eufyCam]);
    assert.equal(getOfflineStopCallback(), wired.sessionManager.onDeviceOfflineStop);
    assert.equal(getOnlineResumeCallback(), wired.sessionManager.onDeviceOnlineResume);
    assert.equal(isShuttingDown(), false);
    shuttingDown = true;
    assert.equal(isShuttingDown(), true);

    // configureUpstreamHealthHooks renders sleeping cards and pushes frame on health change
    let pushedFrames = 0;
    eufyCam.attachEncoder(
      {
        stdin: {
          writable: true,
          writableNeedDrain: false,
          write: () => {
            pushedFrames++;
            return true;
          },
        },
        kill: () => true,
      },
      1000
    );
    syncServiceHealthFlags([eufyCam], {go2rtcConnected: false});
    assert.equal(pushedFrames, 1, 'upstream-health hook must push updated sleeping card on service health change');
  });

  it('constructs detection feature facade when a camera has privacy masks enabled', () => {
    // Verify: wireServices builds a non-null detection facade when any camera has an active PrivacyMaskTracker.
    const maskedCam = new Camera(
      {
        name: 'wire_masked',
        mode: 'rtsp',
        rtsp_url: 'rtsp://127.0.0.1:8554/wire_masked',
        privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
      },
      {
        frame: Buffer.alloc(FRAME, 0x30),
        lastSeen: '12:00',
        privacyMasks: new PrivacyMaskTracker(
          resolveCameraConfig({
            name: 'wire_masked',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/wire_masked',
            privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
          })
        ),
      }
    );
    const wired = wireServices([maskedCam], new Map(), {
      isShuttingDown: () => false,
      haWebhookUrl: '',
    });

    assert.notEqual(wired.detection, null);
    assert.equal(typeof wired.detection?.probeCamera, 'function');
    assert.equal(typeof wired.detection?.inspectCamera, 'function');
  });

  it('builds detection once and binds or clears it on the active HTTP server', async (t) => {
    // Verify: wireServices calls createDetectionFeature once, passes the same facade to SessionManager and
    // HTTP server setDetectionHandlers, and binds null when privacy masks are disabled.
    const wiringPath = require.resolve('../../../src/app/wiring');
    const detectionPath = require.resolve('../../../src/detection');
    const httpServerPath = require.resolve('../../../src/api/http-server');
    const realDetection = require('../../../src/detection');
    const realHttpServer = require('../../../src/api/http-server');
    let createDetectionCalls = 0;
    /** @type {Array<unknown>} */
    const boundDetectionCalls = [];

    /** @type {((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown)|null} */
    let capturedHandler = null;
    t.mock.method(
      http,
      'createServer',
      (
        /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} */ fn
      ) => {
        capturedHandler = fn;
        return {on() {}, listen() {}, close() {}, closeAllConnections() {}};
      }
    );

    const invoke = async (/** @type {string} */ method, /** @type {string} */ url) => {
      const req = Object.assign(new PassThrough(), {method, url, headers: {}});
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
        if (capturedHandler) {
          void capturedHandler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        }
      });
      req.end();
      await done;
      return {status, headers, body};
    };

    try {
      const origSetDetection = realHttpServer.setDetectionHandlers;
      await withModuleStubs(
        {
          [detectionPath]: {
            ...realDetection,
            createDetectionFeature: (/** @type {Camera[]} */ cams, /** @type {Record<string, unknown>} */ deps) => {
              createDetectionCalls += 1;
              return realDetection.createDetectionFeature(cams, deps);
            },
          },
          [httpServerPath]: {
            ...realHttpServer,
            setDetectionHandlers: (/** @type {unknown} */ handlers) => {
              boundDetectionCalls.push(handlers);
              if (typeof origSetDetection === 'function') {
                origSetDetection(
                  /** @type {import('../../../src/api/http-server').HttpDetectionHandlers|null} */ (handlers)
                );
              }
            },
          },
        },
        async () => {
          const freshWiring = require('../../../src/app/wiring');

          startHttpServer([], {wakeCameraExternal: () => ({}), isShuttingDown: () => false});
          assert.equal((await invoke('GET', '/ui/masks')).status, 404);

          const maskedCfg = resolveCameraConfig({
            name: 'wire_once_masked',
            mode: 'rtsp',
            rtsp_url: 'rtsp://127.0.0.1:8554/wire_once_masked',
            privacy_masks: [{id: 'win', target: 'region', approx_box: [0.1, 0.1, 0.2, 0.2]}],
          });
          const maskedCam = new Camera(maskedCfg, {
            frame: Buffer.alloc(FRAME, 0x30),
            lastSeen: '12:00',
            privacyMasks: new PrivacyMaskTracker(maskedCfg),
          });
          const wiredMasked = freshWiring.wireServices([maskedCam], new Map(), {
            isShuttingDown: () => false,
            haWebhookUrl: '',
          });
          assert.equal(createDetectionCalls, 1);
          assert.equal(boundDetectionCalls.length, 1);
          assert.equal(boundDetectionCalls[0], wiredMasked.detection);
          assert.equal((await invoke('GET', '/ui/masks')).status, 200);

          const directCam = new Camera({name: 'wire_once_plain', rtsp_url: 'rtsp://127.0.0.1:8554/wire_once_plain'});
          const wiredPlain = freshWiring.wireServices([directCam], new Map(), {
            isShuttingDown: () => false,
            haWebhookUrl: '',
          });
          assert.equal(createDetectionCalls, 2);
          assert.equal(wiredPlain.detection, null);
          assert.equal(boundDetectionCalls.length, 2);
          assert.equal(boundDetectionCalls[1], null);
          assert.equal((await invoke('GET', '/ui/masks')).status, 404);
        },
        {unload: [wiringPath]}
      );
    } finally {
      stopHttpServer();
    }
  });

  it('passes a single platform property and explicit adapter and media dependencies to createSessionManager', () => {
    // Verify: wiring collapses the five duplicated platform keys into one platform property
    // and passes explicit frigate, go2rtc, and media hooks instead of relying on manager defaults.
    const wiringPath = require.resolve('../../../src/app/wiring');
    const sessionPath = require.resolve('../../../src/session');
    const realSession = require('../../../src/session');
    /** @type {Array<Record<string, unknown>>} */
    const capturedDeps = [];

    withModuleStubs(
      {
        [sessionPath]: {
          ...realSession,
          createSessionManager: (/** @type {Record<string, unknown>} */ deps) => {
            capturedDeps.push(deps);
            return {
              attach: NOOP,
              onEncoderDrop: NOOP,
              onEventPending: NOOP,
              onEventCreated: NOOP,
              onWsClosedStop: NOOP,
              onDeviceOfflineStop: NOOP,
              onDeviceOnlineResume: NOOP,
              onInitialTelemetryLoaded: NOOP,
              eufyHooks: {
                cams: [],
                bySerial: new Map(),
                isShuttingDown: () => false,
              },
            };
          },
        },
      },
      () => {
        const freshWiring = require('../../../src/app/wiring');

        const directCam = new Camera({
          name: 'wire_single_direct',
          rtsp_url: 'rtsp://127.0.0.1:8554/wire_single_direct',
        });
        const wiredDirect = freshWiring.wireServices([directCam], new Map(), {
          isShuttingDown: () => false,
          haWebhookUrl: '',
        });
        const eufyCam = new Camera({serial: 'T8161T9900000009', name: 'wire_single_eufy', mode: 'p2p'});
        const wiredEufy = freshWiring.wireServices([eufyCam], new Map([[eufyCam.getSerial(), eufyCam]]), {
          isShuttingDown: () => false,
          haWebhookUrl: '',
        });

        assert.equal(capturedDeps.length, 2);
        assert.equal(capturedDeps[0].platform, null);
        assert.equal(wiredDirect.eufyPlatform, null);
        assert.equal(capturedDeps[1].platform, wiredEufy.eufyPlatform);
        assert.equal(wiredEufy.eufyPlatform instanceof EufyWsPlatform, true);

        for (const deps of capturedDeps) {
          assert.equal(Object.hasOwn(deps, 'eufyPlatform'), false);
          assert.equal(Object.hasOwn(deps, 'streamControl'), false);
          assert.equal(Object.hasOwn(deps, 'rtspControl'), false);
          assert.equal(Object.hasOwn(deps, 'recordings'), false);
          assert.equal(Object.hasOwn(deps, 'telemetry'), false);
          assert.equal(typeof deps.frigate, 'object');
          assert.notEqual(deps.frigate, null);
          assert.equal(typeof deps.go2rtc, 'object');
          assert.notEqual(deps.go2rtc, null);
          assert.equal(typeof deps.media, 'object');
          assert.notEqual(deps.media, null);
          const frigate = /** @type {Record<string, unknown>} */ (deps.frigate);
          for (const key of [
            'bindFrigateClientHooks',
            'bindFrigateMasksHooks',
            'syncFrigateMotionMasks',
            'handleEncoderReconnectMaskSync',
            'frigateEvent',
            'isFrigateCameraIdle',
            'checkPeriodicMaskSync',
          ]) {
            assert.equal(typeof frigate[key], 'function', 'frigate.' + key + ' must be passed explicitly');
          }
          const go2rtc = /** @type {Record<string, unknown>} */ (deps.go2rtc);
          assert.equal(typeof go2rtc.bindViewerHooks, 'function', 'go2rtc.bindViewerHooks must be passed explicitly');
          const media = /** @type {Record<string, unknown>} */ (deps.media);
          for (const key of [
            'bindDecoderStopHandler',
            'bindRtspDropHandler',
            'bindEncoderHooks',
            'startEncoder',
            'stopEncoder',
            'resumeOfflineEncoder',
            'pushFrameToEncoder',
            'seedOfflineCameraSnapshot',
            'seedOfflineCameraSnapshots',
            'startRtspDecoder',
            'stopDecoder',
            'onVideo',
            'onAudio',
            'flushDecoderInput',
            'renderCameraCards',
          ]) {
            assert.equal(typeof media[key], 'function', 'media.' + key + ' must be passed explicitly');
          }
          assert.equal(typeof media.offlineSnapshotSeedMs, 'number');
          assert.equal(Number(media.offlineSnapshotSeedMs) > 0, true);
        }
      },
      {unload: [wiringPath]}
    );
  });

  it('binds frozen StatusSources on the HTTP server right after setDetectionHandlers', () => {
    // Verify: wireServices calls setStatusSources immediately after setDetectionHandlers with live Frigate/go2rtc
    // probes and Eufy probes mapped to false when eufyPlatform is null or delegated to eufyPlatform when active.
    const wiringPath = require.resolve('../../../src/app/wiring');
    const httpServerPath = require.resolve('../../../src/api/http-server');
    const realHttpServer = require('../../../src/api/http-server');
    /** @type {string[]} */
    const callOrder = [];
    /** @type {Array<Record<string, (...args: never[]) => unknown>>} */
    const boundSources = [];

    withModuleStubs(
      {
        [httpServerPath]: {
          ...realHttpServer,
          setDetectionHandlers: () => {
            callOrder.push('setDetectionHandlers');
          },
          setStatusSources: (/** @type {Record<string, (...args: never[]) => unknown>} */ sources) => {
            callOrder.push('setStatusSources');
            boundSources.push(sources);
          },
        },
      },
      () => {
        const freshWiring = require('../../../src/app/wiring');

        const directCam = new Camera({
          name: 'wire_status_direct',
          rtsp_url: 'rtsp://127.0.0.1:8554/wire_status_direct',
        });
        freshWiring.wireServices([directCam], new Map(), {
          isShuttingDown: () => false,
          haWebhookUrl: '',
        });

        assert.deepEqual(callOrder, ['setDetectionHandlers', 'setStatusSources']);
        assert.equal(boundSources.length, 1);
        const directSources = boundSources[0];
        assert.equal(Object.isFrozen(directSources), true);
        assert.equal(directSources.isEufyReady(), false);
        assert.equal(directSources.isEufyTelemetryLoaded(), false);
        assert.equal(typeof directSources.isFrigateConnected(), 'boolean');
        assert.equal(typeof directSources.isGo2rtcConnected(), 'boolean');
        assert.equal(typeof directSources.getCameraPrivacyMaskSyncSummary, 'function');

        const eufyCam = new Camera({serial: 'T8161T9900000042', name: 'wire_status_eufy', mode: 'p2p'});
        const wiredEufy = freshWiring.wireServices([eufyCam], new Map([[eufyCam.getSerial(), eufyCam]]), {
          isShuttingDown: () => false,
          haWebhookUrl: '',
        });
        assert.deepEqual(callOrder, [
          'setDetectionHandlers',
          'setStatusSources',
          'setDetectionHandlers',
          'setStatusSources',
        ]);
        assert.equal(boundSources.length, 2);
        const eufySources = boundSources[1];
        assert.equal(Object.isFrozen(eufySources), true);
        assert.ok(wiredEufy.eufyPlatform);
        assert.equal(eufySources.isEufyReady(), wiredEufy.eufyPlatform.isReady());
        assert.equal(eufySources.isEufyTelemetryLoaded(), wiredEufy.eufyPlatform.isInitialTelemetryLoaded());
      },
      {unload: [wiringPath]}
    );
  });

  it('binds sessionManager.ptz handlers onto the active HTTP server via setPtzHandlers', async (t) => {
    // Verify: wireServices binds sessionManager.ptz onto the active HTTP server so /api/ptz/:camera and /onvif/*
    // transition from early-boot 503 to live session PTZ coordinator dispatch.
    /** @type {((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown)|null} */
    let capturedHandler = null;
    t.mock.method(
      http,
      'createServer',
      (
        /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} */ fn
      ) => {
        capturedHandler = fn;
        return {on() {}, listen() {}, close() {}, closeAllConnections() {}};
      }
    );

    const invokePostJson = async (/** @type {string} */ url, /** @type {Record<string, unknown>} */ payload) => {
      const raw = JSON.stringify(payload);
      const req = Object.assign(new PassThrough(), {
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(raw)),
        },
      });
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
        if (capturedHandler) {
          void capturedHandler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        }
      });
      req.end(raw);
      await done;
      return {status, headers, body};
    };

    const ptzCam = new Camera({
      serial: 'SN0000000911',
      name: 'wire_ptz',
      mode: 'p2p',
      ptz: {enabled: true},
    });
    startHttpServer([ptzCam], {wakeCameraExternal: () => ({}), isShuttingDown: () => false});
    try {
      const beforeWire = await invokePostJson('/api/ptz/wire_ptz', {action: 'stop'});
      assert.equal(beforeWire.status, 503);

      const wired = wireServices([ptzCam], new Map([[ptzCam.getSerial(), ptzCam]]), {
        isShuttingDown: () => false,
        haWebhookUrl: '',
      });
      assert.ok(wired.sessionManager.ptz);

      const afterWire = await invokePostJson('/api/ptz/wire_ptz', {action: 'stop'});
      assert.equal(afterWire.status, 200);
      assert.equal(JSON.parse(afterWire.body).ok, true);
    } finally {
      stopHttpServer();
    }
  });

  it('Verify: constructs EufyWsPlatform for pure-hybrid direct rtsp_url + serial PTZ cameras', () => {
    const hybridCam = new Camera({
      name: 'wire_hybrid_ptz',
      serial: 'T8352P0000000912',
      rtsp_url: 'rtsp://127.0.0.1:8554/wire_hybrid_ptz',
      ptz: {enabled: true},
    });
    const wired = wireServices([hybridCam], new Map(), {
      isShuttingDown: () => false,
      haWebhookUrl: '',
      eufyAdapter: 'eufy-ws',
    });

    assert.equal(wired.eufyPlatform instanceof EufyWsPlatform, true);
    assert.equal(getPlatform(), wired.eufyPlatform);
    assert.equal(getPtzControl(), wired.eufyPlatform);
  });

  it('Verify: wires EufySdkPlatform with detached eufy-ws hooks and adapted event-router payloads', () => {
    const wiringPath = require.resolve('../../../src/app/wiring');
    const sessionPath = require.resolve('../../../src/session');
    const realSession = require('../../../src/session');
    /** @type {Array<Record<string, unknown>>} */
    const routedEvents = [];
    /** @type {Camera[]} */
    const closedCams = [];
    /** @type {string[]} */
    const hookCalls = [];
    /** @type {Record<string, unknown>|null} */
    let capturedPlatform = null;
    const eufyCam = new Camera({serial: 'T8352P0000000920', name: 'sdk_cam', mode: 'rtsp'});
    const directCam = new Camera({name: 'sdk_direct', rtsp_url: 'rtsp://127.0.0.1:8554/sdk_direct'});
    const cams = [eufyCam, directCam];
    const bySerial = new Map([[eufyCam.getSerial(), eufyCam]]);

    withModuleStubs(
      {
        [sessionPath]: {
          ...realSession,
          createSessionManager: (/** @type {Record<string, unknown>} */ deps) => {
            capturedPlatform = /** @type {Record<string, unknown>|null} */ (deps.platform);
            const hooks = {
              cams,
              bySerial,
              isShuttingDown: () => false,
              onEvent: (/** @type {Record<string, unknown>} */ ev) => routedEvents.push(ev),
              onWsClosedStop: (/** @type {Camera} */ cam) => closedCams.push(cam),
              onDeviceOfflineStop: (/** @type {Camera} */ cam) => hookCalls.push('offline:' + cam.getName()),
              onDeviceOnlineResume: (/** @type {Camera} */ cam) => hookCalls.push('online:' + cam.getName()),
              onRenderCards: (/** @type {Camera} */ cam) => hookCalls.push('render:' + cam.getName()),
              onPushFrame: (/** @type {Camera} */ cam) => hookCalls.push('push:' + cam.getName()),
              onStopEncoder: (/** @type {Camera} */ cam) => hookCalls.push('stopEnc:' + cam.getName()),
              onSeedOfflineSnapshot: (/** @type {Camera} */ cam) => hookCalls.push('seed:' + cam.getName()),
              onStartRtspDecoder: (/** @type {Camera} */ cam) => hookCalls.push('startDec:' + cam.getName()),
              onStopDecoder: (/** @type {Camera} */ cam) => hookCalls.push('stopDec:' + cam.getName()),
            };
            return {
              attach: NOOP,
              eufyHooks: hooks,
              ptz: null,
              platform: deps.platform,
            };
          },
        },
      },
      () => {
        const freshWiring = require('../../../src/app/wiring');
        const wired = freshWiring.wireServices(cams, bySerial, {
          isShuttingDown: () => false,
          haWebhookUrl: '',
          eufyAdapter: 'eufy-sdk',
          eufySdkUrl: 'ws://127.0.0.1:3000/ws',
        });

        assert.equal(wired.eufyPlatform instanceof EufySdkPlatform, true);
        assert.deepEqual(getCams(), [], 'eufy-ws singleton hooks must stay detached under eufy-sdk');
        assert.equal(getOfflineStopCallback(), null);

        assert.ok(capturedPlatform !== null);
        const sessionPlatform = /** @type {Record<string, Function>} */ (capturedPlatform);
        assert.equal(sessionPlatform.isConnectionRecycling(eufyCam), false);
        assert.equal(typeof sessionPlatform.noteActivity, 'function');
        assert.equal(typeof sessionPlatform.recordWakeTimeout, 'function');
        assert.equal(typeof sessionPlatform.recoverConnection, 'function');
        assert.equal(typeof sessionPlatform.onCameraConnectivity, 'function');
        assert.equal(typeof sessionPlatform.scheduleReconnect, 'function');
        assert.equal(typeof sessionPlatform.startLiveStream, 'function');
        assert.equal(typeof sessionPlatform.startRtspStream, 'function');
        assert.equal(typeof sessionPlatform.queryRecordings, 'function');
        assert.equal(typeof sessionPlatform.refreshAllTelemetry, 'function');
        assert.equal(typeof sessionPlatform.ptzMove, 'function');

        const sdkPlatform = /** @type {EufySdkPlatform} */ (wired.eufyPlatform);
        sdkPlatform.handleSdkEvent('motion', {sn: 'T8352P0000000920'});
        sdkPlatform.handleSdkEvent('motion', {sn: 'T8352P0000000920', state: false});
        assert.deepEqual(routedEvents, [
          {source: 'device', event: 'motion detected', serialNumber: 'T8352P0000000920', state: true},
          {source: 'device', event: 'motion detected', serialNumber: 'T8352P0000000920', state: false},
        ]);

        routedEvents.length = 0;
        const onDbQuery = /** @type {(ev: Record<string, unknown>) => void} */ (
          Reflect.get(sdkPlatform, '_onDatabaseQueryResult')
        );
        assert.equal(typeof onDbQuery, 'function');
        onDbQuery({
          event: 'sdk_recordings',
          serialNumber: 'T8352P0000000920',
          records: [{storagePath: 'clip.mp4', cipherId: 1, clipMs: 1766400000000}],
        });
        assert.equal(routedEvents.length, 1);
        assert.equal(routedEvents[0].source, 'station');
        assert.equal(
          typeof routedEvents[0].event === 'string' && routedEvents[0].event.includes('database query'),
          true
        );
        assert.equal(routedEvents[0].serialNumber, 'T8352P0000000920');

        const onClose = /** @type {(retrySecs: number) => void} */ (Reflect.get(sdkPlatform, '_onClose'));
        assert.equal(typeof onClose, 'function');
        onClose(10);
        assert.deepEqual(closedCams, [eufyCam]);

        const syncOptions = /** @type {Record<string, (cam: Camera) => void>} */ (
          Reflect.get(sdkPlatform, '_syncOptions')
        );
        assert.equal(typeof syncOptions.onEnsureRtspEnabled, 'function');
        syncOptions.onStopDecoder(eufyCam);
        syncOptions.onStartRtspDecoder(eufyCam);
        syncOptions.onOfflineStop(eufyCam);
        syncOptions.onOnlineResume(eufyCam);
        syncOptions.onRenderCards(eufyCam);
        syncOptions.onPushFrame(eufyCam);
        syncOptions.onStopEncoder(eufyCam);
        syncOptions.onSeedOfflineSnapshot(eufyCam);
        assert.deepEqual(hookCalls, [
          'stopDec:sdk_cam',
          'startDec:sdk_cam',
          'offline:sdk_cam',
          'online:sdk_cam',
          'render:sdk_cam',
          'push:sdk_cam',
          'stopEnc:sdk_cam',
          'seed:sdk_cam',
        ]);

        // Also exercise real applyDeviceProperties flow transitioning online -> offline.
        hookCalls.length = 0;
        sdkPlatform.applyDeviceProperties(eufyCam, {state: 3, battery: 1, chargingStatus: 2}, {fullSync: true});
        assert.equal(hookCalls.includes('seed:sdk_cam'), true);
      },
      {unload: [wiringPath]}
    );
  });

  it('Verify: enforces D5 unsupported explicit modes and D7 unsupported tuning warnings on wiring', () => {
    const {log} = require('../../../src/infra/logger');
    const {applyAdapterCapabilityChecks} = require('../../../src/app/wiring');
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const errors = [];
    const origWarn = log.warn;
    const origError = log.error;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    log.error = (_scope, ...args) => errors.push(args.join(' '));

    try {
      const tunedCam = new Camera({
        serial: 'T8352P0000000931',
        name: 'sdk_tuned',
        mode: 'p2p',
        power_mode: 'battery',
        streaming_quality: 'high',
      });
      const defaultCam = new Camera({
        serial: 'T8352P0000000932',
        name: 'sdk_default',
        mode: 'p2p',
        power_mode: 'keep',
        streaming_quality: 'keep',
      });
      const sdkRtspCam = new Camera({
        serial: 'T8352P0000000930',
        name: 'sdk_rtsp',
        mode: 'rtsp',
      });
      const wired = wireServices([tunedCam, defaultCam, sdkRtspCam], new Map(), {
        isShuttingDown: () => false,
        haWebhookUrl: '',
        eufyAdapter: 'eufy-sdk',
        eufySdkUrl: 'ws://127.0.0.1:3000/ws',
      });
      assert.equal(wired.eufyPlatform instanceof EufySdkPlatform, true);
      assert.equal(tunedCam.hasServiceDisruption(), false);
      assert.equal(defaultCam.hasServiceDisruption(), false);
      assert.equal(tunedCam.toStatusSummary(5000).unsupported_mode_reason, null);
      assert.equal(defaultCam.toStatusSummary(5000).unsupported_mode_reason, null);
      assert.equal(sdkRtspCam.hasServiceDisruption(), false);
      assert.equal(sdkRtspCam.toStatusSummary(5000).unsupported_mode_reason, null);
      assert.equal(errors.length, 0);
      assert.equal(
        warnings.some((w) => w.includes('power_mode') && w.includes('supportsPowerModeSync')),
        true
      );
      assert.equal(
        warnings.some((w) => w.includes('streaming_quality') && w.includes('supportsStreamingQualitySync')),
        true
      );
      assert.equal(warnings.length, 2, 'only non-keep unsupported tuning keys should warn once');

      // Repeating capability check must not spam duplicate warnings.
      assert.equal(typeof applyAdapterCapabilityChecks, 'function');
      const sdkPlatform = /** @type {EufySdkPlatform} */ (wired.eufyPlatform);
      applyAdapterCapabilityChecks([tunedCam, defaultCam], sdkPlatform.getCapabilities());
      assert.equal(warnings.length, 2);

      // D5 + D7 spotlight check via applyAdapterCapabilityChecks.
      warnings.length = 0;
      const rtspCam = new Camera({serial: 'T8352P0000000933', name: 'cap_rtsp', mode: 'rtsp'});
      const bfCam = new Camera({serial: 'T8352P0000000934', name: 'cap_bf', mode: 'backfill'});
      const spotCam = new Camera({
        serial: 'T8352P0000000935',
        name: 'cap_spot',
        mode: 'auto',
        track_stuck_spotlight: true,
      });
      const noSpotCam = new Camera({
        serial: 'T8352P0000000936',
        name: 'cap_nospot',
        mode: 'auto',
        track_stuck_spotlight: false,
      });
      applyAdapterCapabilityChecks([rtspCam, bfCam, spotCam, noSpotCam], {
        supportsRtsp: false,
        supportsBackfillQuery: false,
        supportsPowerModeSync: false,
        supportsStreamingQualitySync: false,
        supportsSpotlightControl: false,
      });
      assert.equal(rtspCam.hasServiceDisruption(), true);
      assert.match(String(rtspCam.toStatusSummary(5000).unsupported_mode_reason), /supportsRtsp/);
      assert.equal(bfCam.hasServiceDisruption(), true);
      assert.match(String(bfCam.toStatusSummary(5000).unsupported_mode_reason), /supportsBackfillQuery/);
      assert.equal(spotCam.hasServiceDisruption(), false);
      assert.equal(spotCam.toStatusSummary(5000).unsupported_mode_reason, null);
      assert.equal(errors.length, 2);
      assert.equal(
        warnings.some((w) => w.includes('track_stuck_spotlight') && w.includes('supportsSpotlightControl')),
        true
      );
      assert.equal(warnings.length, 1);
    } finally {
      log.warn = origWarn;
      log.error = origError;
    }
  });

  it('Verify: wires live/download stream callbacks, ptzNotify, download error, and station registration', () => {
    const wiringPath = require.resolve('../../../src/app/wiring');
    const sessionPath = require.resolve('../../../src/session');
    const realSession = require('../../../src/session');
    const {stations} = require('../../../src/domain/station');
    const {log} = require('../../../src/infra/logger');
    /** @type {Array<Record<string, unknown>>} */
    const routedEvents = [];
    /** @type {string[]} */
    const downloadFailures = [];
    /** @type {string[]} */
    const debugLogs = [];
    /** @type {string[]} */
    const warnLogs = [];
    const origDebug = log.debug;
    const origWarn = log.warn;
    log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));
    log.warn = (_scope, ...args) => warnLogs.push(args.join(' '));
    const cam = new Camera({serial: 'T8352P0000000940', name: 'sdk_media_wire', mode: 'backfill'});
    const bySerial = new Map([[cam.getSerial(), cam]]);
    const rec = {storagePath: 'clip.mp4', cipherId: 0, clipMs: 1766400000000};

    try {
      withModuleStubs(
        {
          [sessionPath]: {
            ...realSession,
            createSessionManager: (/** @type {Record<string, unknown>} */ deps) => ({
              attach: NOOP,
              ptz: null,
              platform: deps.platform,
              eufyHooks: {
                cams: [cam],
                bySerial,
                isShuttingDown: () => false,
                onEvent: (/** @type {Record<string, unknown>} */ ev) => routedEvents.push(ev),
                onDownloadFailedStop: (/** @type {Camera} */ c, /** @type {unknown} */ err) =>
                  downloadFailures.push(c.getName() + ':' + String(err instanceof Error ? err.message : err)),
              },
            }),
          },
        },
        () => {
          const freshWiring = require('../../../src/app/wiring');
          const wired = freshWiring.wireServices([cam], bySerial, {
            isShuttingDown: () => false,
            haWebhookUrl: '',
            eufyAdapter: 'eufy-sdk',
            eufySdkUrl: 'ws://127.0.0.1:3000/ws',
          });
          const sdk = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (wired.eufyPlatform));
          const syncOpts = /** @type {Record<string, Function>} */ (Reflect.get(sdk, '_syncOptions'));
          assert.equal(typeof syncOpts.onRegisterStation, 'function');
          syncOpts.onRegisterStation('T8030P0000000940');
          assert.equal(stations.get('T8030P0000000940').isKnown(), true);

          const chunk = new Uint8Array([0, 0, 0, 1, 0x67]);
          const onVideoChunk = /** @type {Function} */ (Reflect.get(sdk, '_onVideoChunk'));
          const onAudioChunk = /** @type {Function} */ (Reflect.get(sdk, '_onAudioChunk'));
          const onLiveStop = /** @type {Function} */ (Reflect.get(sdk, '_onLivestreamStopped'));
          const onDlStart = /** @type {Function} */ (Reflect.get(sdk, '_onDownloadStarted'));
          const onDlVideo = /** @type {Function} */ (Reflect.get(sdk, '_onDownloadVideoChunk'));
          const onDlAudio = /** @type {Function} */ (Reflect.get(sdk, '_onDownloadAudioChunk'));
          const onDlFinish = /** @type {Function} */ (Reflect.get(sdk, '_onDownloadFinished'));
          const onDlErr = /** @type {Function} */ (Reflect.get(sdk, '_onDownloadError'));
          const onPtz = /** @type {Function} */ (Reflect.get(sdk, '_onPtzNotify'));

          assert.equal(typeof onVideoChunk, 'function');
          assert.equal(typeof onAudioChunk, 'function');
          assert.equal(typeof onLiveStop, 'function');
          assert.equal(typeof onDlStart, 'function');
          assert.equal(typeof onDlVideo, 'function');
          assert.equal(typeof onDlAudio, 'function');
          assert.equal(typeof onDlFinish, 'function');
          assert.equal(typeof onDlErr, 'function');
          assert.equal(typeof onPtz, 'function');

          onVideoChunk(cam, chunk, {videoCodec: 'H264'});
          onAudioChunk(cam, chunk);
          onLiveStop(cam);
          onDlStart(cam, rec);
          onDlVideo(cam, chunk, rec, {videoCodec: 'H265'});
          onDlAudio(cam, chunk, rec);
          onDlFinish(cam, rec);
          assert.deepEqual(
            routedEvents.map((e) => e.event),
            [
              'livestream video data',
              'livestream audio data',
              'livestream stopped',
              'download started',
              'download video data',
              'download audio data',
              'download finished',
            ]
          );
          assert.equal(routedEvents[0].source, 'device');
          assert.equal(routedEvents[0].serialNumber, 'T8352P0000000940');
          assert.deepEqual(routedEvents[0].metadata, {videoCodec: 'H264'});
          assert.deepEqual(routedEvents[4].metadata, {videoCodec: 'H265'});

          onDlErr(cam, new Error('demux boom'), rec);
          assert.deepEqual(downloadFailures, ['sdk_media_wire:demux boom']);
          assert.equal(
            warnLogs.some((m) => m.includes('demux boom')),
            true
          );

          onPtz(cam, {moving: true});
          assert.equal(
            debugLogs.some((m) => m.includes('ptzNotify')),
            true
          );
        },
        {unload: [wiringPath]}
      );
    } finally {
      log.debug = origDebug;
      log.warn = origWarn;
    }
  });
});
