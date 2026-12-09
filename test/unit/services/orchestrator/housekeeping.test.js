// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for 500ms housekeeping ticks, idle backfill fast-paths, and view_max_secs session expiry
 * (src/services/orchestrator/housekeeping.js).
 */
'use strict';

const {describe, it, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {TEST_CACHE_DIR} = require('../../../helpers/test-env');
const {flushAsync} = require('../../../helpers/async');
const {FRAME, W, H} = require('../../../../src/config');
const {Camera} = require('../../../../src/domain/camera');
const {MASK_TRACKER_STATES} = require('../../../../src/domain/privacy-mask');
const {StreamSession} = require('../../../../src/domain/camera/stream-session');
const {stations} = require('../../../../src/domain/station');
const {log} = require('../../../../src/logger');
const {renderCameraCards} = require('../../../../src/overlay/card-renderer');
const {
  configureEufyClientHooks,
  connectWs,
  isWsReady,
  stopWsClient,
} = require('../../../../src/services/eufy/ws-transport');
const {resetFrigateMaskSyncState} = require('../../../../src/services/frigate-masks');
const {arbitrate} = require('../../../../src/services/orchestrator/arbitration');
const {processBackfillQueue} = require('../../../../src/services/orchestrator/backfill-queue');
const {wakeCameraExternal, stop} = require('../../../../src/services/orchestrator/wake');
const {runHousekeepingTick, startHousekeepingLoop} = require('../../../../src/services/orchestrator/housekeeping');
const orchestrator = require('../../../../src/services/stream-orchestrator');

describe('Stream Orchestrator Housekeeping Loop (src/services/orchestrator/housekeeping.js)', () => {
  afterEach(() => {
    orchestrator.initOrchestrator([], new Map(), () => false);
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it('runs idle arbitration, backfill queue, and housekeeping ticks safely when empty', async () => {
    // Verify arbitration, backfill-queue, and housekeeping execute cleanly with an empty camera set.
    orchestrator.initOrchestrator([], new Map(), () => false);
    arbitrate(1_000_000);
    await processBackfillQueue(1_000_000);
    runHousekeepingTick(1_000_000);
    assert.equal(typeof startHousekeepingLoop, 'function');
    assert.equal(typeof orchestrator.stopHousekeepingLoop, 'function');
    startHousekeepingLoop();
    orchestrator.stopHousekeepingLoop();
  });

  it('fast-paths idle 500ms housekeeping backfill scheduling when no BackfillJob is pending', async (t) => {
    // Verify: idle housekeeping skips station backfill collection until pending backfill work exists.
    class ReadyBackfillWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        ReadyBackfillWs.last = this;
      }
      send(/** @type {string} */ raw, /** @type {((err?: Error|null) => void)|undefined} */ cb) {
        const msg = JSON.parse(raw);
        if (cb) cb(null);
        setImmediate(() => {
          const result =
            msg.command === 'start_listening' ? {state: {driver: {connected: true}, stations: [], devices: []}} : {};
          this.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result}));
        });
      }
      close() {
        this.readyState = 3;
      }
    }
    /** @type {ReadyBackfillWs|null} */
    ReadyBackfillWs.last = null;

    const cam = new Camera({
      serial: 'SN0000000901',
      name: 'idle_bf_cam',
      mode: 'backfill',
      station_serial: 'T8030P0000000091',
      startup_snapshot: false,
    });
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    const collectSpy = t.mock.method(Camera, 'collectStationBackfillKeys');

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      configureEufyClientHooks({
        cams,
        bySerial,
        WebSocket: /** @type {import('../../../../src/services/eufy/ws-transport').WsSocketConstructor} */ (
          /** @type {unknown} */ (ReadyBackfillWs)
        ),
        isShuttingDown: () => false,
      });
      connectWs();
      const ws = /** @type {ReadyBackfillWs|null} */ (ReadyBackfillWs.last);
      assert.ok(ws);
      await ws.emit('message', JSON.stringify({type: 'version', serverVersion: '1.9.9', maxSchemaVersion: 21}));
      await flushAsync(6);

      collectSpy.mock.resetCalls();
      runHousekeepingTick(2_000_000);
      await flushAsync(4);
      await processBackfillQueue(2_000_500);
      assert.equal(collectSpy.mock.callCount(), 0, 'Idle ticks without pending backfill must skip station Set/filter');

      cam.queueEventBackfill(2_001_000, {
        eventName: 'motion detected',
        personName: '',
        reason: 'motion detected',
        evPriority: 100,
        recordingActive: false,
      });
      runHousekeepingTick(2_006_000);
      await flushAsync(4);
      assert.equal(collectSpy.mock.callCount() >= 1, true, 'Pending BackfillJob must schedule station backfill drain');
    } finally {
      cam.clearPendingBackfill();
      stopWsClient();
    }
  });

  it('routes wake.js stalled RTSP refresh and housekeeping.js view_max_secs expiry via Camera.getSession()', (t) => {
    // Verify: wake.js and housekeeping.js reach StreamSession directly via Camera.getSession().
    const t0 = 1_800_000_000_000;
    const origDateNow = Date.now;
    let fakeNow = t0;
    Date.now = () => fakeNow;

    const rtspCam = new Camera({
      serial: 'SN0000000903',
      name: 'stalled_rtsp_cam',
      mode: 'rtsp',
      hold_secs: 30,
      startup_snapshot: false,
    });
    const viewCam = new Camera({
      serial: 'SN0000000904',
      name: 'view_max_cam',
      mode: 'p2p',
      view_max_secs: 60,
      startup_snapshot: false,
    });
    const cams = [rtspCam, viewCam];
    const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    const getSessionSpy = t.mock.method(Camera.prototype, 'getSession');
    const resetStalledSpy = t.mock.method(StreamSession.prototype, 'resetStalledRtspWake');
    const viewMaxReasonSpy = t.mock.method(StreamSession.prototype, 'getViewMaxDurationReason');

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);

      rtspCam.beginSession('rtsp', t0, false);
      fakeNow = t0 + 15_000;
      const extRes = wakeCameraExternal(rtspCam, {
        durationMs: 30_000,
        reason: 'stalled-rtsp-refresh',
        createEvent: false,
      });
      assert.equal(extRes.status, 'extended');
      assert.equal(resetStalledSpy.mock.callCount(), 1);
      assert.equal(rtspCam.getSessionStartedAt(), fakeNow);
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});

      viewCam.beginSession('p2p', t0, true);
      viewCam.getSession().setGotVideo(true);
      viewCam.getSession().setViewUntil(t0 + 60_000);
      fakeNow = t0 + 60_000;
      const sessionCallsBeforeTick = getSessionSpy.mock.callCount();
      runHousekeepingTick(fakeNow);
      assert.equal(viewCam.isSessionActive(), false);
      assert.equal(viewMaxReasonSpy.mock.callCount() >= 1, true);
      assert.equal(getSessionSpy.mock.callCount() > sessionCallsBeforeTick, true);
      assert.equal(
        warnings.some((line) => line.includes('SLEEP') && line.includes('bridge-view-limit')),
        true
      );
    } finally {
      Date.now = origDateNow;
      log.warn = origWarn;
      stop(rtspCam, 'cleanup', {initiator: 'bridge'});
      stop(viewCam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('calls cam.shouldExtendFrigateEvent(extNow) without hardcoded LIVE_FPS during hold extension', async (t) => {
    // Verify: evaluateActiveHoldExtension delegates event duration checks to cam.shouldExtendFrigateEvent(extNow)
    // without passing a hardcoded LIVE_FPS override.
    const {FRAME} = require('../../../../src/config');
    const t0 = Date.now();
    const cam = new Camera({
      serial: 'SN0000000908',
      name: 'hold_ext_cam',
      mode: 'p2p',
      hold_secs: 30,
      startup_snapshot: false,
    });
    orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false);
    cam.beginSession('p2p', t0, true);
    cam.getSession().setGotVideo(true);
    cam.getSession().setMotionUntil(t0 + 30_000);
    const frameBuf = Buffer.alloc(FRAME, 0x33);
    cam.recordDecodedFrame(frameBuf, frameBuf, {now: t0 + 28_500, lastSeenHm: '03:00'});
    cam.tryUpgradeOrQueueFrigateEvent('person', '', t0);
    cam.getEventFiling().beginSnapshotWait();
    cam.getEventFiling().complete(t0, 5);

    const extendSpy = t.mock.method(cam, 'shouldExtendFrigateEvent');
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return [
                {id: 'ev-active', label: 'person', data: {type: 'object'}, start_time: t0 / 1000, end_time: null},
              ];
            },
          })
        )
    );

    try {
      runHousekeepingTick(t0 + 29_500);
      await flushAsync(6);
      assert.equal(extendSpy.mock.callCount(), 1);
      assert.equal(extendSpy.mock.calls[0].arguments.length, 1);
    } finally {
      global.fetch = origFetch;
      cam.getEventFiling().abort('test cleanup');
      stop(cam, 'cleanup', {initiator: 'bridge'});
    }
  });

  it('runs periodic Frigate mask sync for Eufy-only cameras even when Eufy WS is offline', async () => {
    // Verify: periodic mask drift check executes for Eufy-only configs while isWsReady() is false.
    stopWsClient();
    assert.equal(isWsReady(), false);
    resetFrigateMaskSyncState();

    const cam = new Camera({
      serial: 'SN0000000909',
      name: 'eufy_offline_mask_cam',
      mode: 'p2p',
      card_theme: 'glance',
      card_frigate_mask: true,
      startup_snapshot: false,
    });
    const cams = [cam];
    const bySerial = new Map([[cam.getSerial(), cam]]);
    /** @type {string[]} */
    const fetchedUrls = [];
    const origFetch = global.fetch;
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        fetchedUrls.push(String(url));
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            async json() {
              return {cameras: {eufy_offline_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
            },
            async text() {
              return '';
            },
          })
        );
      }
    );

    try {
      orchestrator.initOrchestrator(cams, bySerial, () => false);
      runHousekeepingTick(Math.max(Date.now(), 1_900_000_000_000) + 61_000);
      await flushAsync(6);
      assert.equal(
        fetchedUrls.some((u) => u.endsWith('/api/config')),
        true,
        'Expected periodic Frigate /api/config check while Eufy WS is offline'
      );
    } finally {
      global.fetch = origFetch;
      resetFrigateMaskSyncState();
    }
  });

  it(
    'pauses encoder after offline_grace_secs on sustained unreachable or flapping direct RTSP ' + 'and auto-recovers',
    async (t) => {
      // Verify: direct rtsp_url camera stops its encoder after offline_grace_secs of unreachable or flapping probes,
      // keeps passive 5s probes running while offline, recovers immediately on 404 standby, and recovers from flapping
      // only after >= 10s of sustained video.
      const {createScenarioDriver} = require('../../../acceptance/helpers/scenario-driver');
      const directCam = new Camera({
        name: 'nursery_direct',
        rtsp_url: 'rtsp://127.0.0.1:8554/nursery_direct',
        offline_grace_secs: 60,
      });
      const driver = await createScenarioDriver(t, [directCam], {now: 2_000_000, startEncoders: true});
      const directEncoders = () => driver.spawnedEncoders.filter((p) => p.cameraName === directCam.getName());

      // 1. Unreachable probes stay online during grace window, then stop encoder at 60s.
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.failRtspProbe(directCam, 'Connection refused');
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);

      await driver.advance(55_000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);

      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(driver.getEncoderStatus(directCam).running, false);

      // 2. Passive 5s probes continue while offline; 404 Not Found reachable standby immediately resumes encoder.
      const encCountBefore404 = directEncoders().length;
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(directCam.isSessionActive(), true);
      driver.failRtspProbe(directCam, 'Server returned 404 Not Found');
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);
      assert.equal(directEncoders().length > encCountBefore404, true);

      // 3. Flapping stream (brief 3s bursts < 10s then drop) still trips offline after 60s and only resumes after
      //    >= 10s of sustained video.
      for (let i = 0; i < 10; i++) {
        await driver.advance(5000, {stepMs: 5000, housekeeping: true});
        driver.pushDecodedFrame(directCam, 0x41);
        await driver.advance(3000, {stepMs: 1000, housekeeping: true});
        driver.failRtspProbe(directCam, 'Connection reset by peer');
      }
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);

      // A 1-frame decode followed by a 10.5s / 15.5s stall while offline must NOT clear offline or restart the
      // encoder, and must still drop as unstable when mid-stall hits 15s.
      const encCountWhileFlapping = directEncoders().length;
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x42);
      await driver.advance(10_500, {stepMs: 1500, housekeeping: true});
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      await driver.advance(5500, {stepMs: 1000, housekeeping: true});
      assert.equal(directCam.isSessionActive(), false);
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      // Sustaining continuous multi-frame video for >= 10s clears offline and immediately restarts the encoder.
      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x43);
      for (let elapsed = 2000; elapsed <= 8000; elapsed += 2000) {
        await driver.advance(2000, {stepMs: 1000, housekeeping: true});
        driver.pushDecodedFrame(directCam, 0x43);
      }
      assert.equal(directCam.isDeviceOffline(), true);
      assert.equal(directEncoders().length, encCountWhileFlapping);

      await driver.advance(2000, {stepMs: 1000, housekeeping: true});
      driver.pushDecodedFrame(directCam, 0x44);
      assert.equal(directCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(directCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(directCam).running, true);
      assert.equal(directEncoders().length > encCountWhileFlapping, true);
    }
  );

  it(
    'pauses encoder after offline_grace_secs on HomeBase disconnect, resumes on reconnect, ' + 'and ignores WS outage',
    async (t) => {
      // Verify: sustained HomeBase disconnect stops the encoder after offline_grace_secs and resumes on station
      // reconnect, while eufy-security-ws disconnects keep encoders running.
      const {createScenarioDriver} = require('../../../acceptance/helpers/scenario-driver');
      const eufyCam = new Camera({
        serial: 'T8161T0000000910',
        name: 'porch_hb_cam',
        mode: 'rtsp',
        station_serial: 'T8030P0000000910',
        startup_snapshot: false,
        offline_grace_secs: 60,
      });
      let stationDown = false;
      const driver = await createScenarioDriver(t, [eufyCam], {
        now: 3_000_000,
        startEncoders: true,
        onWsCommand: (rpc) => {
          if (!stationDown) {
            return null;
          }
          if (rpc.command === 'station.is_connected') {
            return {response: {success: true, result: {connected: false}}};
          }
          if (rpc.command === 'station.connect') {
            return {response: {success: false, errorCode: 'station_not_connected'}};
          }
          return null;
        },
      });
      const camEncoders = () => driver.spawnedEncoders.filter((p) => p.cameraName === eufyCam.getName());
      await driver.givenDeviceProperties(
        eufyCam,
        {stationSerialNumber: {value: 'T8030P0000000910'}, battery: {value: 90}, state: {value: 1}},
        false
      );

      // 1. eufy-security-ws outage past 60s keeps encoder running.
      driver.disconnectWs();
      await driver.advance(90_000, {stepMs: 15_000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);
      await driver.reconnectWs();

      // 2. HomeBase disconnect pauses encoder after 60s and resumes immediately on station connect.
      stationDown = true;
      driver.emitStationEvent('T8030P0000000910', 'close');
      await driver.advance(55_000, {stepMs: 5000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);

      await driver.advance(5000, {stepMs: 5000, housekeeping: true});
      assert.equal(eufyCam.isDeviceOffline(), true);
      assert.equal(driver.getEncoderStatus(eufyCam).paused_for_offline, true);
      assert.equal(driver.getEncoderStatus(eufyCam).running, false);

      const encCountBeforeReconnect = camEncoders().length;
      stationDown = false;
      driver.emitStationEvent('T8030P0000000910', 'connect');
      assert.equal(eufyCam.isDeviceOffline(), false);
      assert.equal(driver.getEncoderStatus(eufyCam).paused_for_offline, false);
      assert.equal(driver.getEncoderStatus(eufyCam).running, true);
      assert.equal(camEncoders().length > encCountBeforeReconnect, true);
    }
  );

  it('expires timed debug_overlay overrides and immediately re-renders sleeping cards', () => {
    // Verify: housekeeping calls tracker.expireDebugOverlay(now) and re-renders sleeping cards once the TTL expires.
    const baseFrame = Buffer.alloc(FRAME);
    baseFrame.fill(180, 0, W * H);
    baseFrame.fill(128, W * H);

    const cam = new Camera(
      {
        name: 'debug_ttl_cam',
        rtsp_url: 'rtsp://127.0.0.1:8554/debug_ttl',
        sleep_screen: 'snapshot',
        card_theme: 'none',
        privacy_masks: [
          {id: 'win', target: 'region', detector: 'static', approx_box: [0.4, 0.2, 0.3, 0.3], cover: 'none'},
        ],
      },
      {frame: baseFrame, lastSeen: '12:00'},
      renderCameraCards
    );
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);
    const cleanSleepingBuf = Buffer.from(cam.getCard().getAsleepBuffer());

    const t0 = Date.now();
    tracker.setDebugOverlayOverride('outline', 10_000, t0);
    renderCameraCards(cam);
    const debugSleepingBuf = Buffer.from(cam.getCard().getAsleepBuffer());
    assert.equal(
      Buffer.compare(cleanSleepingBuf, debugSleepingBuf) !== 0,
      true,
      'Active debug_overlay override must paint debug chrome onto sleeping card'
    );

    orchestrator.initOrchestrator([cam], new Map(), () => false);

    // Mid-TTL tick: override stays active and sleeping card keeps debug chrome
    runHousekeepingTick(t0 + 5_000);
    assert.equal(tracker.getEffectiveDebugOverlay(t0 + 5_000), 'outline');
    assert.equal(Buffer.compare(debugSleepingBuf, cam.getCard().getAsleepBuffer()), 0);

    // At expiry: override clears and sleeping card immediately re-renders without debug chrome
    runHousekeepingTick(t0 + 10_000);
    assert.equal(tracker.getEffectiveDebugOverlay(t0 + 10_000), 'off');
    assert.equal(
      Buffer.compare(cleanSleepingBuf, cam.getCard().getAsleepBuffer()),
      0,
      'Expired debug_overlay override must re-render sleeping card cleanly'
    );
  });

  it(
    'evaluates clean frames, dispatches non-overlapping async probes, refreshes sleeping cards, ' +
      'and triggers Frigate mask sync when tracked boxes change',
    async () => {
      // Verify: periodic housekeeping evaluates clean frames, prevents overlapping probes while one is in flight,
      // refreshes sleeping cards and syncs Frigate privacy masks on box changes, and tracks MOVING -> SETTLING pans.
      /**
       * Builds a high-contrast 1280x720 checkerboard YUV420p frame shifted horizontally by `shiftX` pixels.
       *
       * @param {number} shiftX - Horizontal pixel shift.
       * @returns {Buffer}
       */
      const createTexturedFrame = (shiftX) => {
        const buf = Buffer.alloc(FRAME);
        for (let y = 0; y < H; y++) {
          const rowOff = y * W;
          const by = Math.floor(y / 90) & 1;
          for (let x = 0; x < W; x++) {
            const bx = Math.floor((x + shiftX) / 128) & 1;
            buf[rowOff + x] = (bx ^ by) === 0 ? 50 : 210;
          }
        }
        buf.fill(128, W * H);
        return buf;
      };

      const sampleY = (/** @type {Uint8Array} */ buf, /** @type {number} */ nx, /** @type {number} */ ny) =>
        buf[Math.floor(ny * H) * W + Math.floor(nx * W)];

      let locateCalls = 0;
      let prewarmCalls = 0;
      /** @type {readonly [number, number, number, number]} */
      let nextBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
      /** @type {() => void} */
      let releaseFirstProbe = () => {};
      const firstProbeGate = new Promise((resolve) => {
        releaseFirstProbe = () => resolve(undefined);
      });

      const fakeOnnxLocator = {
        name: 'onnx',
        prewarm() {
          prewarmCalls += 1;
        },
        async locate() {
          locateCalls += 1;
          if (locateCalls === 1) {
            await firstProbeGate;
          }
          return Object.freeze({
            detector: 'onnx',
            detections: Object.freeze([{target: 'tv', box: nextBox, score: 0.91, detector: 'onnx'}]),
            durationMs: 6,
            ok: true,
          });
        },
      };

      const frame0 = createTexturedFrame(0);
      const cacheFile = path.join(TEST_CACHE_DIR, 'hk_mask_cam_privacy_masks.json');
      const cam = new Camera(
        {
          name: 'hk_mask_cam',
          rtsp_url: 'rtsp://127.0.0.1:8554/hk_mask',
          sleep_screen: 'snapshot',
          card_theme: 'none',
          card_frigate_mask: false,
          mask_tracking: {settle_secs: 2, probe_interval_secs: 5},
          privacy_masks: [
            {
              id: 'living_tv',
              target: 'tv',
              detector: 'onnx',
              cover: 'black',
              frigate_mask: 'motion',
              padding: 0,
            },
          ],
        },
        {
          frame: Buffer.from(frame0),
          lastSeen: '12:00',
          maskLocators: {get: (n) => (n === 'onnx' ? fakeOnnxLocator : undefined)},
        },
        renderCameraCards
      );
      const tracker = cam.getPrivacyMasks();
      assert.ok(tracker);

      /** @type {Array<{ url: string, method: string, body: string }>} */
      const fetchCalls = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url, init) => {
          const method = init && init.method ? String(init.method) : 'GET';
          const body = init && typeof init.body === 'string' ? init.body : '';
          fetchCalls.push({url: String(url), method, body});
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return {cameras: {hk_mask_cam: {motion: {mask: {}}, objects: {mask: {}}}}};
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        resetFrigateMaskSyncState();
        const t0 = 2_000_000;
        cam.beginSession('rtsp', t0, false);
        cam.recordDecodedFrame(frame0, frame0, {now: t0, lastSeenHm: '12:00'});
        orchestrator.initOrchestrator([cam], new Map(), () => false);

        // Tick 1 dispatches initial async probe; subsequent ticks while probe is in flight MUST NOT overlap
        runHousekeepingTick(t0);
        await flushAsync(4);
        assert.equal(locateCalls, 1);

        runHousekeepingTick(t0 + 500);
        runHousekeepingTick(t0 + 6_000);
        await flushAsync(4);
        assert.equal(locateCalls, 1, 'In-flight probe must prevent overlapping async probes');

        // Release probe #1 -> locks box, refreshes sleeping card with black cover, and syncs Frigate mask
        releaseFirstProbe();
        await flushAsync(8);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.STABLE);
        assert.equal(sampleY(cam.getCard().getAsleepBuffer(), 0.65, 0.35), 16);
        assert.equal(
          fetchCalls.some((c) => c.method === 'PUT' && c.body.includes('eufy_bridge_mask_living_tv')),
          true,
          'Changed privacy mask box must trigger Frigate mask sync'
        );

        // Pan camera horizontally -> MOVING (prewarms ONNX) -> SETTLING -> probe #2 after settle_secs
        const pannedFrame = createTexturedFrame(64);
        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 7_000, lastSeenHm: '12:01'});
        runHousekeepingTick(t0 + 7_000);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.MOVING);
        assert.equal(prewarmCalls, 1);

        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 7_500, lastSeenHm: '12:01'});
        runHousekeepingTick(t0 + 7_500);
        assert.equal(tracker.getState(), MASK_TRACKER_STATES.SETTLING);
        assert.equal(locateCalls, 1);

        nextBox = Object.freeze([0.1, 0.2, 0.3, 0.3]);
        cam.recordDecodedFrame(pannedFrame, pannedFrame, {now: t0 + 9_500, lastSeenHm: '12:01'});
        runHousekeepingTick(t0 + 9_500);
        await flushAsync(8);
        assert.equal(locateCalls, 2);
        assert.deepEqual(tracker.getActiveMasks()[0].box, [0.1, 0.2, 0.3, 0.3]);
        assert.equal(sampleY(cam.getCard().getAsleepBuffer(), 0.25, 0.35), 16);

        await tracker.waitForPendingSaves();
      } finally {
        global.fetch = origFetch;
        stop(cam, 'cleanup', {initiator: 'bridge'});
        resetFrigateMaskSyncState();
        fs.rmSync(cacheFile, {force: true});
      }
    }
  );

  it('avoids repeated probing on unchanged sleeping snapshots so idle ONNX workers can unload', async () => {
    // Verify: a sleeping camera with an unchanged cached snapshot runs at most one initial probe and does not
    // repeatedly re-probe every probe_interval_secs while asleep.
    let locateCalls = 0;
    /** @type {readonly [number, number, number, number]} */
    const sleepTvBox = Object.freeze([0.5, 0.2, 0.3, 0.3]);
    const fakeLocator = {
      name: 'onnx',
      async locate() {
        locateCalls += 1;
        return Object.freeze({
          detector: 'onnx',
          detections: Object.freeze([Object.freeze({target: 'tv', box: sleepTvBox, score: 0.9})]),
          durationMs: 3,
          ok: true,
        });
      },
    };
    const snapshot = Buffer.alloc(FRAME);
    snapshot.fill(150, 0, W * H);
    snapshot.fill(128, W * H);
    const cacheFile = path.join(TEST_CACHE_DIR, 'sleep_once_mask_cam_privacy_masks.json');

    const cam = new Camera(
      {
        serial: 'SN0000000911',
        name: 'sleep_once_mask_cam',
        mode: 'backfill',
        startup_snapshot: false,
        mask_tracking: {probe_interval_secs: 5},
        privacy_masks: [{id: 'tv', target: 'tv', detector: 'onnx', cover: 'black'}],
      },
      {frame: snapshot, lastSeen: '12:00', maskLocators: {get: (n) => (n === 'onnx' ? fakeLocator : undefined)}},
      renderCameraCards
    );
    const tracker = cam.getPrivacyMasks();
    assert.ok(tracker);

    try {
      orchestrator.initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false);
      const t0 = 3_000_000;
      runHousekeepingTick(t0);
      await flushAsync(6);
      assert.equal(locateCalls, 1);

      runHousekeepingTick(t0 + 6_000);
      runHousekeepingTick(t0 + 12_000);
      runHousekeepingTick(t0 + 60_000);
      await flushAsync(6);
      assert.equal(locateCalls, 1, 'Unchanged sleeping snapshot must not re-trigger probes every probe_interval_secs');
      await tracker.waitForPendingSaves();
    } finally {
      fs.rmSync(cacheFile, {force: true});
    }
  });
});
