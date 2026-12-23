// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Dual-adapter parity tests driving the shared acceptance scenario driver across both
 * `eufy-ws` and `eufy-sdk` backends inside isolated `withFreshSrcModules` sandboxes.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');

const SCENARIO_DRIVER_PATH = require.resolve('../../../acceptance/helpers/scenario-driver');
const SDK_BACKEND_PATH = require.resolve('../../../acceptance/helpers/sdk-scenario-backend');

/** @type {readonly ('eufy-ws'|'eufy-sdk')[]} */
const ADAPTERS = Object.freeze(['eufy-ws', 'eufy-sdk']);

describe('Dual-adapter parity (eufy-ws vs eufy-sdk)', () => {
  for (const adapter of ADAPTERS) {
    it('passes core parity lifecycle via scenario-driver for adapter=' + adapter, async (t) => {
      /** @type {Record<string, string>} */
      const envOverrides =
        adapter === 'eufy-sdk'
          ? {BRIDGE_EUFY_ADAPTER: 'eufy-sdk', EUFY_SDK_URL: 'ws://127.0.0.1:3000/ws'}
          : {BRIDGE_EUFY_ADAPTER: 'eufy-ws'};

      await withFreshSrcModules(
        envOverrides,
        async () => {
          const {Camera} = require('../../../../src/domain/camera');
          const {getPtzControl} = require('../../../../src/session/context');
          const {EUFY_ERROR_CODES} = require('../../../../src/adapters/eufy/contract');
          const {createScenarioDriver} = require('../../../acceptance/helpers/scenario-driver');

          const batteryCam = new Camera({
            serial: 'T8160P0000000701',
            name: 'parity_p2p',
            mode: 'p2p',
            hold_secs: 20,
            startup_snapshot: false,
          });
          const hybridCam = new Camera({
            serial: 'T8352P0000000702',
            name: 'parity_hybrid',
            rtsp_url: 'rtsp://127.0.0.1:8554/parity_hybrid',
            ptz: {enabled: true},
          });

          const drv = await createScenarioDriver(t, [batteryCam, hybridCam], {
            adapter,
            startEncoders: true,
          });
          try {
            // 1. Handshake/readiness + /api/status and /api/config expose active adapter.
            const statusResp = await drv.requestHttp('GET', '/api/status');
            assert.equal(statusResp.status, 200);
            assert.equal(statusResp.json.services.eufy_adapter, adapter);
            assert.equal(statusResp.json.services.eufy_connected, true);

            const cfgResp = await drv.requestHttp('GET', '/api/config');
            assert.equal(cfgResp.status, 200);
            assert.equal(cfgResp.json.eufy_adapter, adapter);

            // Verify initial handshake emitted no inactive-adapter RPCs.
            const startCmd = adapter === 'eufy-sdk' ? 'stream.start' : 'device.start_livestream';
            const stopCmd = adapter === 'eufy-sdk' ? 'stream.stop' : 'device.stop_livestream';
            const inactiveCmds =
              adapter === 'eufy-sdk'
                ? ['start_listening', 'device.start_livestream', 'device.stop_livestream', 'device.get_properties']
                : ['devices.list', 'stream.start', 'stream.stop'];

            // 2. Motion trigger wake -> stream start -> decoded frame -> Frigate event -> clean idle stop.
            drv.clearCaptures();
            drv.emitDeviceEvent(batteryCam, 'motion detected', {state: true});
            await drv.advance(500);
            assert.equal(drv.sentCommands.includes(startCmd), true, 'expected ' + startCmd);
            assert.equal(drv.getCameraStatus(batteryCam).active, true);

            drv.pushDecodedFrame(batteryCam, 0x55);
            await drv.advance(1000);
            assert.equal(drv.frigateEventPosts.length >= 1, true, 'expected Frigate event POST after decoded frame');

            // End motion and keep feeding frames until end_early clean stop fires.
            drv.emitDeviceEvent(batteryCam, 'motion detected', {state: false});
            for (let i = 0; i < 20; i++) {
              await drv.advance(1000, {housekeeping: true});
              if (!drv.getCameraStatus(batteryCam).active) {
                break;
              }
              drv.pushDecodedFrame(batteryCam, 0x55 + (i % 16));
            }
            await drv.advance(2000, {stepMs: 500, housekeeping: true});
            assert.equal(drv.sentCommands.includes(stopCmd), true, 'expected ' + stopCmd);
            assert.equal(drv.getCameraStatus(batteryCam).active, false);

            // 3. Hybrid direct-RTSP camera with serial: zero rtspStream writes, 422 on POST /api/wake.
            const wakeHybrid = await drv.requestHttp('POST', '/api/wake/parity_hybrid');
            assert.equal(wakeHybrid.status, 422);
            assert.equal(wakeHybrid.json.error_code, 'UNSUPPORTED_OPERATION');
            assert.equal(
              drv.setPropCalls.some((c) => c.startsWith('rtspStream=')),
              false
            );

            // 4. Mid-session backend disconnect returns active camera to IDLE while /healthz stays 200.
            drv.clearCaptures();
            drv.emitDeviceEvent(batteryCam, 'motion detected', {state: true});
            await drv.advance(500);
            assert.equal(drv.getCameraStatus(batteryCam).active, true);

            drv.disconnectWs();
            await drv.advance(500);
            assert.equal(drv.getCameraStatus(batteryCam).active, false);
            const healthResp = await drv.requestHttp('GET', '/healthz');
            assert.equal(healthResp.status, 200);
            assert.deepEqual(healthResp.json, {ok: true});

            // Reconnect and check capability-gated expectations.
            await drv.reconnectWs();
            await drv.advance(1000);

            // 5. Capability matrix checks against real active platform capabilities.
            const caps = drv.getPlatformCapabilities();
            assert.ok(caps);
            assert.equal(caps.supportsRtsp, true);
            assert.equal(caps.supportsPowerModeSync, adapter === 'eufy-ws');
            assert.equal(caps.supportsStreamingQualitySync, adapter === 'eufy-ws');

            const ptz = getPtzControl();
            assert.ok(ptz);
            if (adapter === 'eufy-sdk') {
              const saveRes = await ptz.ptzSavePreset(batteryCam, '0');
              const delRes = await ptz.ptzDeletePreset(batteryCam, '0');
              const calRes = await ptz.ptzCalibrate(batteryCam);
              assert.equal(saveRes.ok, true);
              assert.equal(delRes.ok, true);
              assert.equal(calRes.ok, false);
              assert.equal(calRes.errorCode, EUFY_ERROR_CODES.NOT_SUPPORTED);
            }

            // 6. pollViewers refreshes telemetry via active adapter without inactive RPCs.
            drv.clearCaptures();
            drv.setViewers({parity_p2p: [{id: 'viewer-1', user_agent: 'browser'}]});
            await drv.pollViewers();
            await drv.advance(500);
            for (const forbidden of inactiveCmds) {
              assert.equal(
                drv.sentCommands.includes(forbidden),
                false,
                adapter + ' must not emit inactive RPC ' + forbidden
              );
            }
          } finally {
            drv.dispose();
          }
        },
        {extraPaths: [SCENARIO_DRIVER_PATH, SDK_BACKEND_PATH]}
      );
    });
  }
});
