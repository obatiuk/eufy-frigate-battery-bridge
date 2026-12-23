// Verify: EufySdkPlatform contract compliance, capabilities, lifecycle, live/RTSP guards,
// telemetry refresh coalescing, event routing, spotlight, and PTZ delegation.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for EufySdkPlatform (src/adapters/eufy/eufy-sdk/index.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

require('../../../../helpers/test-env');
const {flushAsync} = require('../../../../helpers/async');
const {Camera} = require('../../../../../src/domain/camera');
const {EufyPlatform} = require('../../../../../src/adapters/eufy/contract');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../../../src/infra/upstream-health');
const {log} = require('../../../../../src/infra/logger');
const {EUFY_SDK_CAPABILITIES, EufySdkPlatform} = require('../../../../../src/adapters/eufy/eufy-sdk');

/**
 * Creates a Camera instance for EufySdkPlatform tests.
 *
 * @param {Record<string, unknown>} [overrides={}] - Raw camera config overrides.
 * @returns {Camera}
 */
function makeCamera(overrides = {}) {
  return new Camera({
    serial: 'SN0000000161',
    name: 'yard_sdk_cam',
    station_serial: 'SN0000000030',
    ...overrides,
  });
}

/**
 * Creates a minimal SessionAttempt stub with mutable currency.
 *
 * @param {boolean} [current=true] - Initial currency flag.
 */
function makeAttempt(current = true) {
  let active = current;
  return {
    isCurrent: () => active,
    cancel: () => {
      active = false;
    },
  };
}

/**
 * Creates a minimal fake EufySdkSession stub.
 */
function makeFakeSession() {
  /** @type {Array<{cmd: string, params?: Record<string, unknown>, opts?: {timeoutMs?: number}}>} */
  const calls = [];
  let connected = 0;
  let stopped = 0;
  let ready = false;
  let loaded = false;
  let loadedCount = 0;
  /** @type {(cmd: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} */
  let handler = async () => ({ok: true, response: {}});

  const session = {
    calls,
    get connected() {
      return connected;
    },
    get stopped() {
      return stopped;
    },
    get loadedCount() {
      return loadedCount;
    },
    setHandler(/** @type {(cmd: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>} */ fn) {
      handler = fn;
    },
    connect() {
      connected += 1;
      ready = true;
    },
    stop() {
      stopped += 1;
      ready = false;
    },
    isReady: () => ready,
    isInitialTelemetryLoaded: () => loaded,
    markInitialTelemetryLoaded() {
      if (!loaded) {
        loaded = true;
        loadedCount += 1;
      }
    },
    isSettledForEvents: (/** @type {number} */ now, /** @type {number} */ settleMs) => ready && now > settleMs,
    canRunStartupProbeNow: (/** @type {number} */ now, /** @type {number} */ delayMs) =>
      ready && loaded && now > delayMs,
    getHttpBaseUrl: () => 'http://127.0.0.1:3000',
    /** @type {() => Promise<import('../../../../../src/adapters/eufy/eufy-sdk/sdk-transport').SdkRecordingsResult>} */
    fetchRecordings: async () => ({ok: true, status: 200, records: []}),
    /**
     * @param {string} cmd - Command name.
     * @param {Record<string, unknown>} [params] - Optional parameters.
     * @param {{timeoutMs?: number}} [opts] - Optional call options.
     */
    async call(cmd, params, opts) {
      calls.push({cmd, params, opts});
      return handler(cmd, params);
    },
  };
  return session;
}

describe('EufySdkPlatform (src/adapters/eufy/eufy-sdk/index.js)', () => {
  it('Verify: exports frozen EUFY_SDK_CAPABILITIES and satisfies EufyPlatform contract', () => {
    assert.equal(Object.isFrozen(EUFY_SDK_CAPABILITIES), true);
    assert.deepEqual(EUFY_SDK_CAPABILITIES, {
      supportsRtsp: true,
      supportsBackfillQuery: true,
      supportsSpotlightControl: true,
      supportsPowerModeSync: false,
      supportsStreamingQualitySync: false,
      supportsStationRecycle: false,
      supportsFaceRecognition: false,
      supportsVersionCheck: false,
      supportsPtzControl: true,
    });

    const cam = makeCamera();
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});
    assert.equal(platform instanceof EufyPlatform, true);
    assert.equal(platform.getCapabilities(), EUFY_SDK_CAPABILITIES);
    assert.equal(platform.getSession(), session);
  });

  it('Verify: delegates lifecycle, readiness, cloud-driver flags, and telemetry predicates', async () => {
    const cam = makeCamera();
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});

    assert.equal(platform.isReady(), false);
    assert.equal(platform.isInitialTelemetryLoaded(), false);
    assert.equal(platform.isCloudDriverOffline(), false);

    await platform.start();
    assert.equal(session.connected, 1);
    assert.equal(platform.isReady(), true);
    assert.equal(platform.isSettledForEvents(6_000, 5_000), true);
    assert.equal(platform.canRunStartupProbeNow(6_000, 5_000), false);

    session.markInitialTelemetryLoaded();
    assert.equal(platform.isInitialTelemetryLoaded(), true);
    assert.equal(platform.canRunStartupProbeNow(6_000, 5_000), true);

    platform.noteCloudDriverDisconnected();
    assert.equal(platform.isCloudDriverOffline(), true);
    platform.noteCloudDriverConnected();
    assert.equal(platform.isCloudDriverOffline(), false);

    assert.equal(platform.isTrackedPropertyEvent('battery'), true);
    assert.equal(platform.isTrackedPropertyEvent('unknownProp'), false);
    assert.equal(platform.resolvePropertyTriggerEvent('motion'), 'motion detected');
    assert.equal(platform.extractRecognizedPerson({personName: 'Alice'}), '');

    await platform.stop();
    assert.equal(session.stopped, 1);
    assert.equal(platform.isReady(), false);
  });

  it('Verify: startLiveStream/stopLiveStream enforce attempt currency and suppress benign stop errors', async () => {
    const cam = makeCamera();
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});

    const stale = makeAttempt(false);
    const staleRes = await platform.startLiveStream(cam, /** @type {any} */ (stale));
    assert.deepEqual(staleRes, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});
    assert.equal(session.calls.length, 0);

    // Preempted mid-flight while stream.start succeeds -> issues best-effort stream.stop.
    const preempted = makeAttempt(true);
    session.setHandler(async (cmd) => {
      if (cmd === 'stream.start') {
        preempted.cancel();
        return {ok: true, response: {}};
      }
      return {ok: true, response: {}};
    });
    const preemptedRes = await platform.startLiveStream(cam, /** @type {any} */ (preempted));
    assert.deepEqual(preemptedRes, {ok: false, errorCode: 'closed', detail: 'stopped_by_guard'});
    assert.deepEqual(
      session.calls.map((c) => c.cmd),
      ['stream.start', 'stream.stop']
    );

    const active = makeAttempt(true);
    let readyDuringRpc = false;
    session.setHandler(async () => {
      readyDuringRpc = cam.getSession().canIngestP2pPacket();
      return {ok: true, response: {}};
    });
    cam.beginSession('p2p', Date.now(), false);
    const okRes = await platform.startLiveStream(cam, /** @type {any} */ (active));
    assert.deepEqual(okRes, {ok: true});
    assert.equal(readyDuringRpc, true, 'startLiveStream must mark P2P stream ready before stream.start settles');

    await assert.doesNotReject(() => platform.prepareP2pRetry(cam, /** @type {any} */ (active)));

    session.setHandler(async () => ({ok: false, response: {error: 'not_running'}, error: 'not_running'}));
    /** @type {string[]} */
    const debugLogs = [];
    const origDebug = log.debug;
    log.debug = (_scope, ...args) => debugLogs.push(args.join(' '));
    try {
      const stopRes = await platform.stopLiveStream(cam, 'idle');
      assert.equal(stopRes.ok, false);
      assert.equal(
        debugLogs.some((line) => line.includes('not_running')),
        true
      );
    } finally {
      log.debug = origDebug;
    }
  });

  it('Verify: RTSP methods guard hybrid cameras, refresh missing URLs, and never disable rtspStream', async () => {
    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    const sdkCam = makeCamera({mode: 'rtsp'});
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({cams: [hybridCam, sdkCam], session: /** @type {any} */ (session)});
    const attempt = makeAttempt(true);

    const hybridStart = await platform.startRtspStream(hybridCam, /** @type {any} */ (attempt));
    assert.equal(hybridStart.ok, false);
    assert.equal(hybridStart.errorCode, 'not_supported');
    assert.equal(hybridStart.permanentRejection, true);

    const hybridSet = await platform.setRtspEnabled(hybridCam, true);
    assert.equal(hybridSet.ok, false);
    assert.equal(hybridSet.errorCode, 'not_supported');
    assert.equal(hybridSet.permanentRejection, true);

    await platform.prepareRtspWake(hybridCam, /** @type {any} */ (attempt));
    await platform.ensureRtspUrl(hybridCam, /** @type {any} */ (attempt));
    await platform.refreshMissingRtspUrl(hybridCam, /** @type {any} */ (attempt));
    assert.equal(session.calls.length, 0);

    // stopRtspStream never calls device.set or stream.stop.
    assert.deepEqual(await platform.stopRtspStream(sdkCam, 'idle'), {ok: true});
    assert.equal(session.calls.length, 0);

    // Missing URL on non-direct camera calls device.rtspUrl and fails cleanly when rtspUrl is null.
    session.setHandler(async (cmd) =>
      cmd === 'device.rtspUrl' ? {ok: true, response: {rtspUrl: null}} : {ok: true, response: {state: 1}}
    );
    const missingUrlRes = await platform.startRtspStream(sdkCam, /** @type {any} */ (attempt));
    assert.equal(missingUrlRes.ok, false);
    assert.equal(missingUrlRes.errorCode, 'failed');
    assert.deepEqual(session.calls[session.calls.length - 1], {
      cmd: 'device.rtspUrl',
      params: {sn: 'SN0000000161'},
      opts: {timeoutMs: 15000},
    });

    // Once device.rtspUrl returns an URL, startRtspStream applies it and subsequent calls short-circuit.
    session.setHandler(async (cmd) => {
      if (cmd === 'device.rtspUrl') {
        return {ok: true, response: {rtspUrl: 'rtsp://127.0.0.1:554/live0'}};
      }
      return {ok: true, response: {}};
    });
    const refreshedStart = await platform.startRtspStream(sdkCam, /** @type {any} */ (attempt));
    assert.deepEqual(refreshedStart, {ok: true});
    assert.equal(sdkCam.getRtspUrl(), 'rtsp://127.0.0.1:554/live0');

    const beforeCalls = session.calls.length;
    assert.deepEqual(await platform.startRtspStream(sdkCam, /** @type {any} */ (attempt)), {ok: true});
    await platform.prepareRtspWake(sdkCam, /** @type {any} */ (attempt));
    await platform.ensureRtspUrl(sdkCam, /** @type {any} */ (attempt));
    await platform.refreshMissingRtspUrl(sdkCam, /** @type {any} */ (attempt));
    assert.equal(session.calls.length, beforeCalls);

    const enabledRes = await platform.setRtspEnabled(sdkCam, true);
    assert.deepEqual(enabledRes, {ok: true});
    assert.deepEqual(session.calls[session.calls.length - 1], {
      cmd: 'device.set',
      params: {sn: 'SN0000000161', name: 'rtspStream', value: true},
      opts: undefined,
    });
  });

  it('Verify: refreshAllTelemetry coalesces concurrent calls and marks initial telemetry loaded', async () => {
    const cam = makeCamera();
    const session = makeFakeSession();
    let listCalls = 0;
    /** @type {(res: Record<string, unknown>) => void} */
    let finishList = () => {};
    session.setHandler((cmd) => {
      if (cmd === 'devices.list') {
        listCalls += 1;
        return new Promise((resolve) => {
          finishList = resolve;
        });
      }
      return Promise.resolve({ok: true, response: {battery: 81, state: 1}});
    });

    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});
    const p1 = platform.refreshAllTelemetry(false);
    const p2 = platform.refreshAllTelemetry(true);
    assert.equal(listCalls, 1);

    finishList({ok: true, response: {devices: [{sn: 'SN0000000161', battery: 73, state: 1}]}});
    await Promise.all([p1, p2]);

    assert.equal(cam.getTelemetry().getBatteryPct(), 73);
    assert.equal(session.loadedCount, 1);

    await platform.refreshCameraProperties(cam);
    assert.equal(cam.getTelemetry().getBatteryPct(), 81);
  });

  it('Verify: spotlight and PTZ methods delegate cleanly including save/delete and unsupported calibrate', async () => {
    const cam = makeCamera({serial: 'SN0000000352'});
    const session = makeFakeSession();
    session.setHandler(async (cmd) => {
      if (cmd === 'device.action') {
        return {ok: true, response: {presets: [{slot: 0, name: 'Crib'}]}};
      }
      return {ok: true, response: {}};
    });

    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});
    assert.deepEqual(await platform.setSpotlightEnabled(cam, true), {ok: true});
    assert.deepEqual(await platform.ptzMove(cam, 'left'), {ok: true});
    assert.deepEqual(await platform.ptzGotoPreset(cam, '0'), {ok: true});
    const calRes = await platform.ptzCalibrate(cam);
    assert.equal(calRes.ok, false);
    assert.equal(calRes.errorCode, 'not_supported');
    assert.equal(calRes.permanentRejection, true);
    const listRes = await platform.listPtzPresets(cam);
    assert.equal(listRes.ok, true);
    assert.deepEqual(listRes.presets, [{token: '0', name: 'Crib'}]);

    assert.deepEqual(await platform.ptzSavePreset(cam, '1'), {ok: true});
    assert.deepEqual(await platform.ptzDeletePreset(cam, '1'), {ok: true});
  });

  it('Verify: constructs default EufySdkSession and routes ready, property, battery, trigger, ptz, close', async () => {
    const cam = makeCamera({serial: 'SN0000000161'});
    /** @type {Array<{cam: Camera, trigger: string, payload: Record<string, unknown>}>} */
    const triggers = [];
    /** @type {Array<{cam: Camera, payload: Record<string, unknown>}>} */
    const ptzEvents = [];
    /** @type {number[]} */
    const closes = [];
    /** @type {string[]} */
    const errorLogs = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errorLogs.push(args.join(' '));

    class StubWs extends EventEmitter {
      /** @param {string} url - Target WS URL. */
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        StubWs.last = this;
      }
      /**
       * @param {string} raw - Serialized JSON command.
       * @param {(err?: Error|null) => void} [cb] - Optional send callback.
       */
      send(raw, cb) {
        const parsed = JSON.parse(raw);
        if (cb) cb(null);
        if (parsed.cmd === 'devices.list') {
          this.emit(
            'message',
            JSON.stringify({id: parsed.id, ok: true, devices: [{sn: 'SN0000000161', battery: 90, state: 1}]})
          );
        }
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    /** @type {StubWs|null} */
    StubWs.last = null;

    const platform = new EufySdkPlatform({
      wsUrl: 'ws://127.0.0.1:3000/ws',
      cams: [cam],
      WebSocket: /** @type {any} */ (StubWs),
      onTriggerEvent(c, trigger, payload) {
        triggers.push({cam: c, trigger, payload});
        if (trigger === 'rings') throw new Error('trigger callback boom');
      },
      onPtzNotify(c, payload) {
        ptzEvents.push({cam: c, payload});
      },
      onClose(retrySecs) {
        closes.push(retrySecs);
      },
    });

    configureUpstreamHealthHooks({onRenderCards: () => {}, onPushFrame: () => {}});
    try {
      await platform.start();
      const sock = /** @type {StubWs|null} */ (StubWs.last);
      assert.ok(sock);

      sock.emit('message', JSON.stringify({event: 'hello', schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ok'}}));
      await flushAsync(4);
      assert.equal(cam.getTelemetry().getBatteryPct(), 90);

      sock.emit('message', JSON.stringify({event: 'ready'}));
      await flushAsync(4);

      sock.emit('message', JSON.stringify({event: 'propertyChanged', sn: 'SN0000000161', name: 'battery', value: 84}));
      assert.equal(cam.getTelemetry().getBatteryPct(), 84);

      sock.emit('message', JSON.stringify({event: 'batteryLevel', sn: 'SN0000000161', level: 79}));
      assert.equal(cam.getTelemetry().getBatteryPct(), 79);

      sock.emit('message', JSON.stringify({event: 'ptzNotify', sn: 'SN0000000161', moving: true}));
      assert.equal(ptzEvents.length, 1);

      sock.emit('message', JSON.stringify({event: 'motion', sn: 'SN0000000161'}));
      sock.emit('message', JSON.stringify({event: 'doorbellPress', sn: 'SN0000000161'}));
      assert.equal(triggers.length, 2);
      assert.equal(triggers[0].trigger, 'motion detected');
      assert.equal(triggers[1].trigger, 'rings');
      assert.equal(
        errorLogs.some((line) => line.includes('trigger callback boom')),
        true
      );

      sock.emit('close');
      assert.equal(closes.length, 1);
    } finally {
      resetUpstreamHealthHooks();
      log.error = origError;
      await platform.stop();
    }
  });

  it('Verify: RecordingSource queries, parses synthetic events, streams downloads, and cancels cleanly', async () => {
    const cam = makeCamera({serial: 'SN0000000161'});
    const session = makeFakeSession();
    const record = {storagePath: 'clip-1.mp4', cipherId: 7, clipMs: 1766400000000};
    session.fetchRecordings = async () => ({ok: true, status: 200, records: [record]});

    /** @type {Array<Record<string, unknown>>} */
    const queryEvents = [];
    /** @type {Uint8Array[]} */
    const chunks = [];
    /** @type {string[]} */
    const finished = [];
    /** @type {unknown[]} */
    const errors = [];
    let cancelCount = 0;
    /** @type {Array<() => void>} */
    const releaseReads = [];

    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      fetch: /** @type {any} */ (
        async () => ({
          ok: true,
          status: 200,
          body: {
            getReader: () => {
              let emitted = false;
              return {
                read: () => {
                  if (!emitted) {
                    emitted = true;
                    return Promise.resolve({done: false, value: new Uint8Array([1, 2, 3])});
                  }
                  return new Promise((resolve) => {
                    releaseReads.push(() => resolve({done: true, value: undefined}));
                  });
                },
                cancel: async () => {
                  cancelCount += 1;
                  const done = releaseReads.shift();
                  if (done) done();
                },
                releaseLock() {},
              };
            },
          },
        })
      ),
      onDatabaseQueryResult: (ev) => queryEvents.push(ev),
      onDownloadChunk: (_c, chunk) => chunks.push(chunk),
      onDownloadFinished: (_c, rec) => finished.push(rec.storagePath),
      onDownloadError: (_c, err) => errors.push(err),
    });

    const qRes = await platform.queryRecordings(cam, {startDate: '20261221', endDate: '20261222'}, true);
    assert.deepEqual(qRes, {ok: true});
    assert.equal(queryEvents.length, 1);
    assert.equal(queryEvents[0].event, 'sdk_recordings');
    assert.equal(queryEvents[0].serialNumber, 'SN0000000161');
    assert.deepEqual(queryEvents[0].records, [record]);

    const parsed = platform.parseDatabaseQueryEvent(queryEvents[0]);
    assert.equal(Object.isFrozen(parsed), true);
    assert.equal(parsed.eventLog.includes('SN0000000161'), true);
    assert.deepEqual(parsed.matches, [{serialNumber: 'SN0000000161', record}]);
    assert.deepEqual(platform.parseDatabaseQueryEvent(null).matches, []);

    // Starting download #1 then starting download #2 cancels #1 and ignores stale completion.
    const d1 = await platform.startDownload(cam, record);
    assert.deepEqual(d1, {ok: true});
    await flushAsync(2);
    assert.equal(chunks.length, 1);

    const d2 = await platform.startDownload(cam, record);
    assert.deepEqual(d2, {ok: true});
    assert.equal(cancelCount, 1);
    await flushAsync(2);
    assert.equal(finished.length, 0);

    // Completing active download #2 fires onDownloadFinished once.
    const finishActive = releaseReads.shift();
    if (finishActive) finishActive();
    await flushAsync(4);
    assert.deepEqual(finished, ['clip-1.mp4']);
    assert.equal(errors.length, 0);

    // cancelDownload when idle returns ok: true; stop() cancels active download.
    assert.deepEqual(await platform.cancelDownload(cam), {ok: true});
    const d3 = await platform.startDownload(cam, record);
    assert.deepEqual(d3, {ok: true});
    await platform.stop();
    assert.equal(cancelCount, 2);

    // Failed queryRecordings returns error cleanly without invoking onDatabaseQueryResult.
    session.fetchRecordings = async () => ({
      ok: false,
      status: 503,
      error: 'driver offline',
      errorCode: 'driver_offline',
      records: [],
    });
    const failedQ = await platform.queryRecordings(cam, {startDate: '20261221', endDate: '20261222'}, false);
    assert.deepEqual(failedQ, {ok: false, errorCode: 'driver_offline', detail: 'driver offline'});
    assert.equal(queryEvents.length, 1);
  });

  it('Verify: deduplicates rtspStream auto-enables, clears on failure/stop, and syncs propertyChanged', async () => {
    const cam = makeCamera({mode: 'rtsp', serial: 'SN0000000161'});
    const session = makeFakeSession();
    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});

    // First rtspStream: false triggers one device.set(true); duplicate burst does not spam.
    platform.applyDeviceProperties(cam, {rtspStream: false, rtspUrl: 'rtsp://127.0.0.1:554/live0'}, {fullSync: true});
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: false});
    await flushAsync(2);
    assert.equal(session.calls.length, 1);
    assert.deepEqual(session.calls[0].params, {sn: 'SN0000000161', name: 'rtspStream', value: true});

    // propertyChanged reporting rtspStream: false resets cache so next auto-enable retries.
    platform.handleSdkEvent('propertyChanged', {sn: 'SN0000000161', name: 'rtspStream', value: false});
    await flushAsync(2);
    assert.equal(session.calls.length, 2);

    // Failure clears cached state so a subsequent retry can proceed.
    session.setHandler(async () => ({ok: false, response: {error: 'timeout'}, error: 'timeout', errorCode: 'timeout'}));
    platform.handleSdkEvent('propertyChanged', {sn: 'SN0000000161', name: 'rtspStream', value: false});
    await flushAsync(2);
    assert.equal(session.calls.length, 3);
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: false});
    await flushAsync(2);
    assert.equal(session.calls.length, 4);

    // stop() clears cached state; hybrid direct RTSP camera never writes rtspStream.
    session.setHandler(async () => ({ok: true, response: {}}));
    await platform.stop();
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: false});
    await flushAsync(2);
    assert.equal(session.calls.length, 5);

    const hybridCam = makeCamera({
      serial: 'SN0000000352',
      rtsp_url: 'rtsp://127.0.0.1:554/direct',
      ptz: {enabled: true},
    });
    platform.applyDeviceProperties(hybridCam, {rtspStream: false}, {fullSync: true});
    await flushAsync(2);
    assert.equal(session.calls.length, 5);
  });

  it('Verify: startLiveStream opens /stream and /audio, sniffs codec, and cancels on stop/close/EOF', async () => {
    const cam = makeCamera({serial: 'SN0000000161'});
    const session = makeFakeSession();
    /** @type {string[]} */
    const fetchedUrls = [];
    /** @type {Array<{chunk: Uint8Array, meta: {videoCodec: string}}>} */
    const videoChunks = [];
    /** @type {Uint8Array[]} */
    const audioChunks = [];
    let stoppedEvents = 0;
    /** @type {Map<string, {push: (chunk: Uint8Array) => void, close: () => void, cancels: number}>} */
    const streams = new Map();

    const makeControllableResponse = (/** @type {string} */ key) => {
      /** @type {ReadableStreamDefaultController<Uint8Array>|null} */
      let ctrl = null;
      const entry = {
        cancels: 0,
        push(/** @type {Uint8Array} */ chunk) {
          if (ctrl) ctrl.enqueue(chunk);
        },
        close() {
          if (ctrl) {
            ctrl.close();
            ctrl = null;
          }
        },
      };
      streams.set(key, entry);
      const body = new ReadableStream({
        start(controller) {
          ctrl = controller;
        },
        cancel() {
          entry.cancels += 1;
          ctrl = null;
        },
      });
      return {ok: true, status: 200, body};
    };

    const platform = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      audioEnabled: true,
      fetch: /** @type {any} */ (
        async (/** @type {string} */ url) => {
          fetchedUrls.push(url);
          if (url.endsWith('/audio/SN0000000161')) {
            return makeControllableResponse('audio-' + fetchedUrls.length);
          }
          return makeControllableResponse('video-' + fetchedUrls.length);
        }
      ),
      onVideoChunk: (_c, chunk, meta) => videoChunks.push({chunk, meta}),
      onAudioChunk: (_c, chunk) => audioChunks.push(chunk),
      onLivestreamStopped: () => {
        stoppedEvents += 1;
      },
    });

    const attempt = makeAttempt(true);
    cam.beginSession('p2p', Date.now(), false);
    const startRes = await platform.startLiveStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(startRes, {ok: true});
    assert.deepEqual(fetchedUrls, [
      'http://127.0.0.1:3000/stream/SN0000000161',
      'http://127.0.0.1:3000/audio/SN0000000161',
    ]);

    const v1 = streams.get('video-1');
    const a1 = streams.get('audio-2');
    assert.ok(v1 && a1);

    // Non-parameter slice arriving before codec sniff is dropped rather than mis-tagged H265.
    v1.push(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
    await flushAsync(2);
    assert.equal(videoChunks.length, 0);

    // H.264 SPS keyframe locks codec to H264 and forwards both keyframe and subsequent slices.
    const spsChunk = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f]);
    const pChunk = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]);
    const adtsChunk = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x01, 0x1f, 0xfc]);
    v1.push(spsChunk);
    v1.push(pChunk);
    a1.push(adtsChunk);
    await flushAsync(4);
    assert.equal(videoChunks.length, 2);
    assert.deepEqual(videoChunks[0].meta, {videoCodec: 'H264'});
    assert.deepEqual(videoChunks[1].meta, {videoCodec: 'H264'});
    assert.deepEqual(videoChunks[0].chunk, spsChunk);
    assert.deepEqual(audioChunks, [adtsChunk]);

    // stopLiveStream cancels both HTTP streams before stream.stop without firing onLivestreamStopped.
    await platform.stopLiveStream(cam, 'idle');
    assert.equal(v1.cancels, 1);
    assert.equal(a1.cancels, 1);
    assert.equal(stoppedEvents, 0);

    // Remote EOF on active /stream cancels /audio and notifies onLivestreamStopped once.
    fetchedUrls.length = 0;
    streams.clear();
    const startRes2 = await platform.startLiveStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(startRes2, {ok: true});
    const v2 = streams.get('video-1');
    const a2 = streams.get('audio-2');
    assert.ok(v2 && a2);
    v2.close();
    await flushAsync(4);
    assert.equal(a2.cancels, 1);
    assert.equal(stoppedEvents, 1);

    // WS disconnect (_invokeOnClose) cancels active live streams.
    fetchedUrls.length = 0;
    streams.clear();
    const startRes3 = await platform.startLiveStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(startRes3, {ok: true});
    const v3 = streams.get('video-1');
    const a3 = streams.get('audio-2');
    assert.ok(v3 && a3);
    Reflect.get(platform, '_invokeOnClose').call(platform, 10);
    assert.equal(v3.cancels, 1);
    assert.equal(a3.cancels, 1);
  });

  it('Verify: startLiveStream rolls back stream.start on /stream error and keeps video on audio 404', async () => {
    const cam = makeCamera({serial: 'SN0000000161'});
    const session = makeFakeSession();
    const platformFail = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      audioEnabled: true,
      fetch: /** @type {any} */ (async () => ({ok: false, status: 503, text: async () => 'stream unavailable'})),
      onVideoChunk: () => {},
      onAudioChunk: () => {},
    });
    const attempt = makeAttempt(true);
    cam.beginSession('p2p', Date.now(), false);
    const failRes = await platformFail.startLiveStream(cam, /** @type {any} */ (attempt));
    assert.equal(failRes.ok, false);
    assert.equal(failRes.errorCode, 'failed');
    assert.deepEqual(
      session.calls.map((c) => c.cmd),
      ['stream.start', 'stream.stop']
    );

    // Audio 404 must not abort an otherwise healthy live video stream.
    session.calls.length = 0;
    let videoCancelled = 0;
    const platformNoAudio = new EufySdkPlatform({
      cams: [cam],
      session: /** @type {any} */ (session),
      audioEnabled: true,
      fetch: /** @type {any} */ (
        async (/** @type {string} */ url) => {
          if (url.includes('/audio/')) {
            return {ok: false, status: 404, text: async () => 'no audio'};
          }
          return {
            ok: true,
            status: 200,
            body: new ReadableStream({
              cancel() {
                videoCancelled += 1;
              },
            }),
          };
        }
      ),
      onVideoChunk: () => {},
      onAudioChunk: () => {},
    });
    const okRes = await platformNoAudio.startLiveStream(cam, /** @type {any} */ (attempt));
    assert.deepEqual(okRes, {ok: true});
    assert.equal(videoCancelled, 0);
    assert.deepEqual(
      session.calls.map((c) => c.cmd),
      ['stream.start']
    );
    await platformNoAudio.stop();
    assert.equal(videoCancelled, 1);
  });

  it('Verify: demuxed MP4 backfill emits started, Annex-B/ADTS chunks, finished, error, and cancels', async (t) => {
    const {execFileSync} = require('node:child_process');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-sdk-idx-mp4-'));
    const mp4Path = path.join(tmpDir, 'clip.mp4');
    try {
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=0.4:size=160x120:rate=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=0.4',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-shortest',
        mp4Path,
      ]);
      const mp4Bytes = fs.readFileSync(mp4Path);
      const cam = makeCamera({serial: 'SN0000000181'});
      const session = makeFakeSession();
      const record = {storagePath: 'clip.mp4', cipherId: 5, clipMs: 1766400000000};
      /** @type {string[]} */
      const seenUrls = [];
      /** @type {string[]} */
      const events = [];
      /** @type {Uint8Array[]} */
      const vChunks = [];
      /** @type {Uint8Array[]} */
      const aChunks = [];
      /** @type {string[]} */
      const videoCodecs = [];
      /** @type {unknown[]} */
      const errors = [];
      /** @type {() => void} */
      let resolveDone = () => {};
      const donePromise = new Promise((resolve) => {
        resolveDone = () => resolve(undefined);
      });

      const platform = new EufySdkPlatform({
        cams: [cam],
        session: /** @type {any} */ (session),
        audioEnabled: true,
        fetch: /** @type {any} */ (
          async (/** @type {string} */ url) => {
            seenUrls.push(url);
            return {
              ok: true,
              status: 200,
              body: new ReadableStream({
                start(controller) {
                  controller.enqueue(mp4Bytes.subarray(0, Math.floor(mp4Bytes.length / 2)));
                  controller.enqueue(mp4Bytes.subarray(Math.floor(mp4Bytes.length / 2)));
                  controller.close();
                },
              }),
            };
          }
        ),
        onDownloadStarted: () => events.push('started'),
        onDownloadVideoChunk: (_c, chunk, _rec, meta) => {
          vChunks.push(chunk);
          videoCodecs.push(meta.videoCodec);
        },
        onDownloadAudioChunk: (_c, chunk) => aChunks.push(chunk),
        onDownloadChunk: () => events.push('raw'),
        onDownloadFinished: () => {
          events.push('finished');
          resolveDone();
        },
        onDownloadError: (_c, err) => {
          errors.push(err);
          resolveDone();
        },
      });

      const startRes = await platform.startDownload(cam, record);
      assert.deepEqual(startRes, {ok: true});
      await donePromise;
      assert.equal(
        seenUrls.some((u) => u.endsWith('/recording/SN0000000181/clip.mp4?cipher=5')),
        true
      );
      assert.equal(errors.length, 0);
      assert.deepEqual(events, ['started', 'finished']);
      assert.equal(vChunks.length > 0 && aChunks.length > 0, true);
      assert.equal(videoCodecs[0], 'H264');
      assert.equal(Buffer.concat(vChunks).indexOf(Buffer.from([0, 0, 0, 1])) >= 0, true);
      const aBuf = Buffer.concat(aChunks);
      assert.equal(aBuf[0] === 0xff && (aBuf[1] & 0xf0) === 0xf0, true);

      // Corrupt MP4 bytes trigger onDownloadError rather than onDownloadFinished.
      events.length = 0;
      errors.length = 0;
      /** @type {() => void} */
      let resolveErr = () => {};
      const errPromise = new Promise((resolve) => {
        resolveErr = () => resolve(undefined);
      });
      const badPlatform = new EufySdkPlatform({
        cams: [cam],
        session: /** @type {any} */ (session),
        audioEnabled: true,
        fetch: /** @type {any} */ (
          async () => ({
            ok: true,
            status: 200,
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
                controller.close();
              },
            }),
          })
        ),
        onDownloadStarted: () => events.push('started'),
        onDownloadVideoChunk: () => {},
        onDownloadFinished: () => {
          events.push('finished');
          resolveErr();
        },
        onDownloadError: (_c, err) => {
          errors.push(err);
          resolveErr();
        },
      });
      await badPlatform.startDownload(cam, record);
      await errPromise;
      assert.equal(events.includes('finished'), false);
      assert.equal(errors.length, 1);

      // Cancelling mid-download suppresses onDownloadFinished and cleans up spool dir.
      events.length = 0;
      errors.length = 0;
      const cancelTmpDir = fs.mkdtempSync(path.join(tmpDir, 'cancel-tmp-'));
      t.mock.method(os, 'tmpdir', () => cancelTmpDir);
      const cancelPlatform = new EufySdkPlatform({
        cams: [cam],
        session: /** @type {any} */ (session),
        audioEnabled: true,
        fetch: /** @type {any} */ (
          async () => ({
            ok: true,
            status: 200,
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(mp4Bytes.subarray(0, 64));
              },
            }),
          })
        ),
        onDownloadStarted: () => events.push('started'),
        onDownloadVideoChunk: () => {},
        onDownloadFinished: () => events.push('finished'),
        onDownloadError: (_c, err) => errors.push(err),
      });
      await cancelPlatform.startDownload(cam, record);
      await cancelPlatform.cancelDownload(cam);
      await flushAsync(6);
      assert.deepEqual(events, ['started']);
      assert.deepEqual(errors, []);
      const leftoverDirs = fs.readdirSync(cancelTmpDir).filter((n) => n.startsWith('eufy-sdk-rec-'));
      assert.deepEqual(leftoverDirs, []);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it('Verify: rtspStream sync retries transient failures but latches permanent rejections', async () => {
    const cam = makeCamera({mode: 'rtsp'});
    const session = makeFakeSession();
    let setCalls = 0;
    /** @type {'transient'|'permanent'} */
    let failMode = 'transient';
    session.setHandler(async (cmd) => {
      if (cmd === 'device.set') {
        setCalls += 1;
        if (failMode === 'transient') {
          return {ok: false, errorCode: 'timeout', error: 'timed out', response: {}};
        }
        return {ok: false, errorCode: 'not_supported', error: 'not supported', response: {}};
      }
      return {ok: true, response: {}};
    });

    const platform = new EufySdkPlatform({cams: [cam], session: /** @type {any} */ (session)});
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: true});
    await flushAsync(4);
    assert.equal(setCalls, 1);

    // Transient failure clears the dedup latch so the next sync retries.
    failMode = 'permanent';
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: true});
    await flushAsync(4);
    assert.equal(setCalls, 2);

    // Permanent rejection keeps the latch so subsequent polls stop spamming device.set.
    platform.applyDeviceProperties(cam, {rtspStream: false}, {fullSync: true});
    await flushAsync(4);
    assert.equal(setCalls, 2);
  });
});
