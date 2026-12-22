// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-69: WAN-Outage Direct RTSP Continuity & HomeBase LAN Preservation
 * (docs/regression/RT-69-wan-outage-rtsp-and-homebase-lan-preservation.md).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {flushAsync} = require('../helpers/async');
const {FakeWebSocket, installDefaultFetchStub, resetFakeWebSocket} = require('../helpers/service-mocks');
const {Camera} = require('../../src/domain/camera');
const {stations} = require('../../src/domain/station');
const {log} = require('../../src/infra/logger');
const {syncStartupFrigateMasks} = require('../../src/app');
const {resetFrigateMaskSyncState, syncFrigateMotionMasks} = require('../../src/adapters/frigate/masks');
const {
  configureEufyClientHooks,
  defaultEufyWsPlatform,
  connectWs,
  fetchAllCameraTelemetry,
  isInitialTelemetryLoaded,
  isWsReady,
  stopWsClient,
} = require('../../src/adapters/eufy/eufy-ws');
const {eufySession} = require('../../src/adapters/eufy/eufy-ws/ws-transport');
const {
  configureOrchestratorPorts,
  initOrchestrator,
  onEvent,
  resetOrchestratorContext,
  runHousekeepingTick,
} = require('../../src/session');

installDefaultFetchStub();

describe('RT-69: WAN-Outage Direct RTSP Continuity & HomeBase LAN Preservation', () => {
  afterEach(() => {
    stopWsClient();
    resetFakeWebSocket();
    resetOrchestratorContext();
    resetFrigateMaskSyncState();
    stations.resetRecovery();
    stations.resetOrchestration();
  });

  it(
    'RT-69: syncs Frigate masks offline, preserves LAN HomeBase on WAN outage, ' +
      'and deduplicates cloud/push outage logs',
    async () => {
      // Regression RT-69: mixed direct RTSP + Eufy HomeBase setup continues functioning locally during WAN outages.
      const directCam = new Camera({
        serial: 'SN0000000961',
        name: 'porch_direct',
        mode: 'rtsp',
        rtsp_url: 'rtsp://192.0.2.10:554/live0',
        station_serial: 'T8030P0000000090',
        card_theme: 'glance',
        card_frigate_mask: true,
        startup_snapshot: false,
      });
      const hbRtspCam = new Camera({
        serial: 'SN0000000962',
        name: 'driveway_hb',
        mode: 'rtsp',
        station_serial: 'T8030P0000000090',
        card_theme: 'glance',
        card_frigate_mask: true,
        startup_snapshot: false,
      });
      const deadP2pCam = new Camera({
        serial: 'SN0000000963',
        name: 'doorbell_dead',
        mode: 'p2p',
        station_serial: 'T8030P0000000090',
        startup_snapshot: false,
      });
      deadP2pCam.beginSession('p2p', 1_000, false);
      deadP2pCam.terminateSession(20_000, 'watchdog', {
        preemptedByViewer: false,
        initiator: 'error/watchdog-timeout',
      });
      assert.equal(deadP2pCam.isDeviceOffline(), true);

      const cams = [directCam, hbRtspCam, deadP2pCam];
      const bySerial = new Map(cams.map((c) => [c.getSerial(), c]));

      /** @type {Record<string, {motion: {mask: Record<string, unknown>}, objects: {mask: Record<string, unknown>}}>} */
      const frigateConfig = {
        porch_direct: {motion: {mask: {}}, objects: {mask: {}}},
        driveway_hb: {motion: {mask: {}}, objects: {mask: {}}},
      };
      /** @type {string[]} */
      const fetchLog = [];
      /** @type {string[]} */
      const putTopics = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          const urlStr = String(url);
          fetchLog.push(urlStr);
          if (urlStr.endsWith('/api/config')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {cameras: frigateConfig};
                },
              })
            );
          }
          if (urlStr.includes('/api/config/set')) {
            const payload = JSON.parse(String(opts.body || ''));
            putTopics.push(payload.update_topic);
            for (const [camName, sections] of Object.entries(payload.config_data.cameras)) {
              if (sections.motion && sections.motion.mask && frigateConfig[camName]) {
                Object.assign(frigateConfig[camName].motion.mask, sections.motion.mask);
              }
            }
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async text() {
                  return '';
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [];
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      /** @type {string[]} */
      const sentCommands = [];
      /** @type {string[]} */
      const warns = [];
      /** @type {string[]} */
      const infos = [];
      const origWarn = log.warn;
      const origInfo = log.info;
      const origDateNow = Date.now;
      let fakeNow = 1_950_000_000_000;
      Date.now = () => fakeNow;
      log.warn = (_scope, ...args) => warns.push(args.join(' '));
      log.info = (_scope, ...args) => infos.push(args.join(' '));

      let stationConnected = false;
      let wanOnline = false;
      let deadCamRefreshed = false;

      FakeWebSocket.onSend = (sock, msg) => {
        sentCommands.push(msg.command + (msg.serialNumber ? ':' + msg.serialNumber : ''));
        if (msg.command === 'driver.connect' && !wanOnline) {
          // Hung cloud login during WAN outage: never reply.
          return;
        }
        if (msg.command === 'start_listening') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {
                state: {
                  driver: {connected: wanOnline},
                  stations: [{serialNumber: 'T8030P0000000090', connected: stationConnected}],
                  devices: [],
                },
              },
            })
          );
          return;
        }
        if (msg.command === 'station.connect') {
          stationConnected = true;
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          return;
        }
        if (msg.command === 'station.is_connected') {
          sock.emit(
            'message',
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {connected: stationConnected},
            })
          );
          return;
        }
        if (msg.command === 'driver.poll_refresh') {
          if (!wanOnline) {
            sock.emit(
              'message',
              JSON.stringify({
                type: 'result',
                messageId: msg.messageId,
                success: false,
                errorCode: 'driver_not_connected',
              })
            );
            return;
          }
          deadCamRefreshed = true;
          sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
          return;
        }
        if (msg.command === 'device.get_properties') {
          const props =
            msg.serialNumber === hbRtspCam.getSerial()
              ? {
                  stationSerialNumber: {value: 'T8030P0000000090'},
                  rtspStream: {value: true},
                  rtspStreamUrl: {value: 'rtsp://192.0.2.10/live0'},
                  battery: {value: 78},
                  state: {value: 1},
                }
              : deadCamRefreshed
                ? {
                    stationSerialNumber: {value: 'T8030P0000000090'},
                    battery: {value: 0},
                    state: {value: 0},
                  }
                : {
                    stationSerialNumber: {value: 'T8030P0000000090'},
                    battery: {value: 45},
                    state: {value: 1},
                  };
          sock.emit(
            'message',
            JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {properties: props}})
          );
          return;
        }
        sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
      };

      try {
        // 1. Before Eufy WS connects, startup and periodic Frigate mask sync run immediately without duplicates.
        assert.equal(isWsReady(), false);
        await syncStartupFrigateMasks(cams);
        assert.equal(putTopics.length, 4);
        await syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown: false});
        assert.equal(putTopics.length, 4, 'Follow-up mask sync must not re-PUT applied masks');

        initOrchestrator(
          [hbRtspCam],
          new Map([[hbRtspCam.getSerial(), hbRtspCam]]),
          () => false,
          buildRealSessionPorts()
        );
        fetchLog.length = 0;
        fakeNow += 61_000;
        runHousekeepingTick(fakeNow);
        await flushAsync(6);
        assert.equal(
          fetchLog.some((u) => u.endsWith('/api/config')),
          true,
          'Periodic mask sync must run for Eufy-only cameras while Eufy WS is offline'
        );

        // 2. Direct rtsp_url camera remains isolated from HomeBase station outage events.
        initOrchestrator(cams, bySerial, () => false, buildRealSessionPorts());
        configureOrchestratorPorts({eufyPlatform: defaultEufyWsPlatform});
        assert.equal(directCam.isOnStation('T8030P0000000090'), false);
        assert.equal(hbRtspCam.isOnStation('T8030P0000000090'), true);

        // 3. Eufy WS connects during WAN outage: LAN HomeBase connects immediately without awaiting driver.connect,
        // driver_not_connected keeps HomeBase connected (zero station.disconnect), cached telemetry loads for online
        // cameras only, and deadP2pCam stays offline.
        configureEufyClientHooks({
          cams,
          bySerial,
          WebSocket: FakeWebSocket,
          isShuttingDown: () => false,
          onEvent,
          onDeviceOnlineResume: () => {},
        });
        connectWs();
        assert.ok(FakeWebSocket.lastInstance);
        /** @type {ReturnType<typeof setTimeout>|undefined} */
        let handshakeTimer;
        let handshakeDone;
        try {
          handshakeDone = await Promise.race([
            Promise.resolve(
              FakeWebSocket.lastInstance.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}))
            )
              .then(() => flushAsync(6))
              .then(() => 'completed'),
            new Promise((resolve) => {
              handshakeTimer = setTimeout(() => resolve('timed_out'), 250);
            }),
          ]);
        } finally {
          clearTimeout(handshakeTimer);
        }
        assert.equal(handshakeDone, 'completed', 'Startup handshake must not stall on hung driver.connect');
        assert.equal(isInitialTelemetryLoaded(), true);
        assert.equal(eufySession.isCloudDriverOffline(), true);
        assert.equal(hbRtspCam.getRtspUrl(), 'rtsp://192.0.2.10/live0');
        assert.equal(hbRtspCam.getTelemetry().battery, 78);
        assert.equal(deadP2pCam.isDeviceOffline(), true, 'Offline camera must stay offline during WAN outage');
        assert.equal(
          sentCommands.includes('station.disconnect:T8030P0000000090'),
          false,
          'Connected HomeBase must not be disconnected on driver_not_connected'
        );

        // 4. Subsequent unforced telemetry polls skip driver.poll_refresh and still keep deadP2pCam offline.
        fakeNow += 3_700_000;
        sentCommands.length = 0;
        await fetchAllCameraTelemetry(false);
        assert.equal(sentCommands.includes('driver.poll_refresh'), false);
        assert.equal(deadP2pCam.isDeviceOffline(), true);

        // 5. Driver and push disconnect/connect events deduplicate outage warnings, and <60m WAN recovery
        // immediately dispatches driver.poll_refresh instead of reading stale cached state: 1.
        warns.length = 0;
        infos.length = 0;
        onEvent({source: 'driver', event: 'disconnect'});
        onEvent({source: 'driver', event: 'disconnect'});
        onEvent({source: 'driver', event: 'push disconnect'});
        onEvent({source: 'driver', event: 'push disconnect'});
        assert.equal(warns.filter((w) => w.includes('cloud driver disconnected')).length, 1);
        assert.equal(warns.filter((w) => w.includes('push notification channel disconnected')).length, 1);

        // Trigger a failed driver.poll_refresh during the outage so any burned 60m cooldown is fresh.
        await fetchAllCameraTelemetry(true);
        assert.equal(deadP2pCam.isDeviceOffline(), true);

        // Recover WAN only 5m later (< 60m cooldown): driver connect must immediately dispatch driver.poll_refresh.
        fakeNow += 300_000;
        wanOnline = true;
        deadCamRefreshed = false;
        sentCommands.length = 0;
        onEvent({source: 'driver', event: 'connect'});
        onEvent({source: 'driver', event: 'push connect'});
        onEvent({source: 'driver', event: 'push connect'});
        await fetchAllCameraTelemetry(false);
        assert.equal(eufySession.isCloudDriverOffline(), false);
        assert.equal(
          sentCommands.includes('driver.poll_refresh'),
          true,
          'WAN recovery within 60m must dispatch driver.poll_refresh immediately'
        );
        assert.equal(
          deadP2pCam.isDeviceOffline(),
          true,
          'Offline camera must remain offline when HomeBase reports state: 0 after fresh poll_refresh'
        );
        assert.equal(infos.filter((line) => line.includes('cloud driver connected')).length, 1);
        assert.equal(infos.filter((line) => line.includes('push notification channel reconnected')).length, 1);
      } finally {
        Date.now = origDateNow;
        global.fetch = origFetch;
        log.warn = origWarn;
        log.info = origInfo;
      }
    }
  );

  it('RT-69: ignores ws_closed during driver.poll_refresh when all Eufy cameras are offline', async () => {
    // Regression RT-69: WebSocket disconnect during in-flight driver.poll_refresh must not latch
    // cloudDriverOffline or mark initial telemetry loaded while disconnected.
    const offlineCam = new Camera({
      serial: 'SN0000000964',
      name: 'doorbell_ws_close',
      mode: 'p2p',
      station_serial: 'T8030P0000000090',
      startup_snapshot: false,
    });
    offlineCam.beginSession('p2p', 1_000, false);
    offlineCam.terminateSession(20_000, 'watchdog', {
      preemptedByViewer: false,
      initiator: 'error/watchdog-timeout',
    });
    assert.equal(offlineCam.isDeviceOffline(), true);

    let initialTelemetryLoadedCount = 0;
    /** @type {string[]} */
    const sentCommands = [];

    FakeWebSocket.onSend = (sock, msg) => {
      sentCommands.push(String(msg.command || ''));
      if (msg.command === 'start_listening') {
        sock.emit(
          'message',
          JSON.stringify({
            type: 'result',
            messageId: msg.messageId,
            success: true,
            result: {state: {driver: {connected: true}, stations: [], devices: []}},
          })
        );
        return;
      }
      if (msg.command === 'driver.poll_refresh') {
        return;
      }
      sock.emit('message', JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
    };

    configureEufyClientHooks({
      cams: [offlineCam],
      bySerial: new Map([[offlineCam.getSerial(), offlineCam]]),
      WebSocket: FakeWebSocket,
      isShuttingDown: () => false,
      onDeviceOnlineResume: () => {},
      onInitialTelemetryLoaded: () => {
        initialTelemetryLoadedCount += 1;
      },
    });
    connectWs();
    const sock = FakeWebSocket.lastInstance;
    assert.ok(sock);
    sock.emit('message', JSON.stringify({type: 'version', maxSchemaVersion: 21}));
    await flushAsync(4);
    assert.equal(sentCommands.includes('driver.poll_refresh'), true);

    sock.emit('close');
    await flushAsync(4);

    assert.equal(eufySession.isCloudDriverOffline(), false);
    assert.equal(isInitialTelemetryLoaded(), false);
    assert.equal(initialTelemetryLoadedCount, 0);
  });
});
